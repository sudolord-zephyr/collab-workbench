/**
 * e2e-cloud.mjs —— 云服务器直连公网 + SSH 双向同步（本机直连模拟云端管理 API）测试
 *
 * 覆盖：
 *   - 公网地址 publicBase：校验、管理页保存、工作台公网模式直连（不启动 cloudflared）、邀请/访客链接公网 URL
 *   - 云同步配置：保存/脱敏/校验、测试连接、错误口令
 *   - 双向同步：首次上传/下载、冲突副本、忽略 runtime/trash/node_modules、二次同步幂等
 *   - 增量：单边修改、双边冲突（按新→主 + 冲突副本）、删除传播、一边删除另一边修改（恢复）
 *   - 自动同步（测试用短周期环境变量）
 *   - 删除保护（超过阈值中止；force 放行）
 *
 * 说明：本测试通过 MW_CLOUD_SYNC_DIRECT_URL 让「本机」hub 直连「云端」hub 的管理 API，
 *       跳过真实 SSH 隧道；SSH 隧道在云服务器可用后另行实测。
 *
 * 运行：node tests/e2e-cloud.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LOCAL_PORT = 18671;
const REMOTE_PORT = 18672;
const TMP = path.join(os.tmpdir(), `mw-cloud-e2e-${Date.now()}`);
const LDATA = path.join(TMP, 'local-data');
const LROOT = path.join(TMP, 'local-root');
const LARCH = path.join(TMP, 'local-archive');
const RDATA = path.join(TMP, 'remote-data');
const RROOT = path.join(TMP, 'remote-root');
const RARCH = path.join(TMP, 'remote-archive');

let pass = 0;
let fail = 0;
function ok(name, cond, extra = '') {
  if (cond) { pass++; console.log(`  PASS  ${name}`); } else { fail++; console.log(`  FAIL  ${name}${extra ? `  ${extra}` : ''}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function req(port, pathname, { method = 'GET', body, cookie, token, headers = {}, timeoutMs = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const data = body == null ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const r = http.request({
      host: '127.0.0.1', port, path: pathname, method,
      headers: {
        ...(data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}),
        ...(cookie ? { Cookie: cookie } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        let json = null;
        try { json = JSON.parse(buf.toString('utf8')); } catch { /* ignore */ }
        resolve({ status: res.statusCode, headers: res.headers, json, text: buf.toString('utf8') });
      });
    });
    r.setTimeout(timeoutMs, () => r.destroy(new Error('request timeout')));
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

function startSupervisor(controlPort, data, root, archive, extraEnv = {}) {
  const p = spawn(process.execPath, [
    path.join(ROOT, 'server', 'control', 'supervisor.js'),
    '--control-port', String(controlPort),
    '--data', data, '--root', root, '--archive-dir', archive, '--no-open',
  ], { cwd: ROOT, env: { ...process.env, ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  p._log = '';
  p.stdout.on('data', (b) => { p._log += b.toString(); });
  p.stderr.on('data', (b) => { p._log += b.toString(); });
  return p;
}

async function waitUp(port, timeoutMs = 25000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try { const r = await req(port, '/api/admin/ping', { timeoutMs: 1500 }); if (r.status === 200) return true; } catch { /* retry */ }
    await sleep(250);
  }
  return false;
}

async function login(port, code) {
  const r = await req(port, '/api/admin/login', { method: 'POST', body: { code } });
  const cookie = String(r.headers['set-cookie'] || '').split(';')[0];
  return { ok: r.status === 200 && !!cookie, cookie, r };
}

async function waitSyncDone(port, cookie, timeoutMs = 30000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const st = await req(port, '/api/admin/cloud/status', { cookie, timeoutMs: 5000 });
      if (st.json && st.json.status && !st.json.status.running && st.json.status.lastResult) return st.json.status;
    } catch { /* retry */ }
    await sleep(250);
  }
  throw new Error('等待同步完成超时');
}

function writeFile(root, rel, content, mtime) {
  const abs = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
  if (mtime) { try { fs.utimesSync(abs, mtime, mtime); } catch { /* ignore */ } }
}
function readFile(root, rel) {
  return fs.readFileSync(path.join(root, ...rel.split('/')));
}
function exists(root, rel) {
  return fs.existsSync(path.join(root, ...rel.split('/')));
}

let localSup = null;
let remoteSup = null;

async function main() {
  console.log('== 云服务器直连 + 双向同步 e2e ==');
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(TMP, { recursive: true });
  try {
    localSup = startSupervisor(LOCAL_PORT, LDATA, LROOT, LARCH, {
      MW_CLOUD_SYNC_DIRECT_URL: `http://127.0.0.1:${REMOTE_PORT}`,
      MW_CLOUD_SYNC_TICK_MS: '500',
      MW_CLOUD_SYNC_INTERVAL_MS: '1500',
    });
    remoteSup = startSupervisor(REMOTE_PORT, RDATA, RROOT, RARCH);
    ok('本机/云端管家启动', (await waitUp(LOCAL_PORT)) && (await waitUp(REMOTE_PORT)), (localSup._log + remoteSup._log).slice(-300));
    const localCode = fs.readFileSync(path.join(LDATA, 'control', 'admin-code.txt'), 'utf8').trim();
    const remoteCode = fs.readFileSync(path.join(RDATA, 'control', 'admin-code.txt'), 'utf8').trim();
    const ll = await login(LOCAL_PORT, localCode);
    const rl = await login(REMOTE_PORT, remoteCode);
    ok('管理登录', ll.ok && rl.ok);
    const lc = ll.cookie;
    const rc = rl.cookie;

    /* ---------- 1. 公网地址 publicBase ---------- */
    ok('publicBase 非法协议 400', (await req(REMOTE_PORT, '/api/admin/cloud', { method: 'POST', cookie: rc, body: { cloud: { publicBase: 'ftp://1.2.3.4' } } })).status === 400);
    ok('publicBase 写死端口 400', (await req(REMOTE_PORT, '/api/admin/cloud', { method: 'POST', cookie: rc, body: { cloud: { publicBase: 'http://1.2.3.4:8080' } } })).status === 400);
    ok('publicBase 带路径 400', (await req(REMOTE_PORT, '/api/admin/cloud', { method: 'POST', cookie: rc, body: { cloud: { publicBase: 'http://1.2.3.4/wb' } } })).status === 400);
    const savePb = await req(REMOTE_PORT, '/api/admin/cloud', { method: 'POST', cookie: rc, body: { cloud: { publicBase: 'http://203.0.113.10' } } });
    ok('云端保存 publicBase', savePb.status === 200 && savePb.json?.config?.publicBase === 'http://203.0.113.10', savePb.text.slice(0, 120));

    const created = await req(REMOTE_PORT, '/api/admin/workspaces', { method: 'POST', cookie: rc, body: { name: '云上测试', mode: 'public', code: 'cloud-code-12345' } });
    const cws = created.json?.ws;
    ok('公网模式直连创建工作台（无隧道）', created.status === 200 && cws?.status === 'running' && String(cws?.publicUrl || '').startsWith('http://203.0.113.10:'), created.text.slice(0, 180));
    if (cws) {
      ok('未启动 cloudflared（无隧道日志）', !fs.existsSync(path.join(RROOT, '云上测试', 'runtime', 'cloudflared.log')));
      const mlogin = await req(cws.port, '/api/login', { method: 'POST', body: { nick: '队长', code: 'cloud-code-12345' } });
      const mtoken = mlogin.json?.token;
      const ni = await req(cws.port, '/api/net/info', { token: mtoken });
      ok('工作台 net/info 公网地址为直连地址', ni.json?.publicUrl === cws.publicUrl && ni.json?.mode === 'wan', JSON.stringify({ p: ni.json?.publicUrl, m: ni.json?.mode }));
      const st = await req(REMOTE_PORT, '/api/admin/state', { cookie: rc });
      const stateWs = (st.json?.workspaces || []).find((w) => w.name === '云上测试');
      ok('管理页状态显示公网地址', stateWs?.publicUrl === cws.publicUrl);
      // 直连公网模式必须是 MW_TRUST_PROXY=0：伪造不同 X-Forwarded-For 仍应按同一来源 IP 计数，10 次失败后锁 429
      let locked = false;
      for (let i = 0; i < 11; i++) {
        const bad = await req(cws.port, '/api/login', { method: 'POST', body: { nick: `x${i}`, code: 'wrong-pass' }, headers: { 'X-Forwarded-For': `10.9.8.${i + 1}` } });
        if (bad.status === 429) { locked = true; break; }
      }
      ok('直连公网不信任伪造 X-Forwarded-For（防绕过登录限流）', locked);
      await req(REMOTE_PORT, `/api/admin/workspaces/${cws.id}/stop`, { method: 'POST', cookie: rc });
      fs.rmSync(path.join(RROOT, '云上测试'), { recursive: true, force: true });
    }

    /* ---------- 2. 云同步配置 ---------- */
    const baseCfg = {
      publicBase: '',
      ssh: { host: 'test-host', user: 'root', port: 22, keyPath: '', adminPort: REMOTE_PORT },
      adminCode: remoteCode,
      sync: { auto: false, intervalMin: 1, conflictPolicy: 'newest' },
    };
    ok('非法冲突策略 400', (await req(LOCAL_PORT, '/api/admin/cloud', { method: 'POST', cookie: lc, body: { cloud: { ...baseCfg, sync: { auto: false, intervalMin: 1, conflictPolicy: 'weird' } } } })).status === 400);
    const saveCfg = await req(LOCAL_PORT, '/api/admin/cloud', { method: 'POST', cookie: lc, body: { cloud: baseCfg } });
    ok('本机保存云配置', saveCfg.status === 200 && saveCfg.json?.config?.ssh?.host === 'test-host' && saveCfg.json?.config?.hasAdminCode === true);
    ok('配置接口不回显管理口令', saveCfg.json?.config?.adminCode === '' && !JSON.stringify(saveCfg.json).includes(remoteCode));
    const getCfg = await req(LOCAL_PORT, '/api/admin/cloud', { cookie: lc });
    ok('GET cloud 脱敏且含状态', getCfg.status === 200 && getCfg.json?.config?.hasAdminCode === true && getCfg.json?.config?.adminCode === '' && !!getCfg.json?.status);
    const test = await req(LOCAL_PORT, '/api/admin/cloud/test', { method: 'POST', cookie: lc, body: { cloud: { ...baseCfg, adminCode: '' } } });
    ok('测试连接成功（空白口令沿用已存）', test.status === 200 && test.json?.ok === true && test.json?.remote?.root === RROOT, test.text.slice(0, 200));
    const badTest = await req(LOCAL_PORT, '/api/admin/cloud/test', { method: 'POST', cookie: lc, body: { cloud: { ...baseCfg, adminCode: 'wrongpass' } } });
    ok('错误云端管理口令被拒', badTest.status === 400 && /口令/.test(String(badTest.json?.msg || '')), badTest.text.slice(0, 160));

    /* ---------- 3. 首次双向同步 ---------- */
    const oldTime = new Date('2025-01-01T00:00:00Z');
    const newTime = new Date('2026-12-23T00:00:00Z');
    writeFile(LROOT, 'sync-test/workspace/code/a.py', 'print(1)\n', oldTime);
    writeFile(LROOT, 'sync-test/workspace/code/same.txt', 'same', oldTime);
    writeFile(LROOT, 'sync-test/workspace/code/conflict.txt', 'local-v1', newTime);
    writeFile(LROOT, 'sync-test/workspace/code/only-local.txt', 'local only', oldTime);
    writeFile(LROOT, 'sync-test/workspace/code/sub/b.txt', 'b', oldTime);
    writeFile(LROOT, 'sync-test/workspace/docs/doc.ydoc', Buffer.from([0, 1, 2, 3, 255]));
    writeFile(LROOT, 'sync-test/workspace/materials/题.md', '# 题目\n', oldTime);
    writeFile(LROOT, 'sync-test/workspace/materials/图.png', Buffer.from([137, 80, 78, 71, 1, 2, 3]));
    writeFile(LROOT, 'sync-test/share/notes.md', 'share v1', oldTime);
    writeFile(LROOT, 'sync-test/code.txt', 'pw', oldTime);
    writeFile(LROOT, 'sync-test/workspace/data/db.json', '{"x":1}', oldTime);
    writeFile(LROOT, 'sync-test/runtime/secret.json', 'SECRET', oldTime);
    writeFile(LROOT, 'sync-test/workspace/trash/old.txt', 'trash', oldTime);
    writeFile(LROOT, 'sync-test/share/.trash/x.txt', 'share-trash', oldTime);
    writeFile(LROOT, 'sync-test/workspace/code/node_modules/pkg/index.js', 'ignored', oldTime);

    writeFile(RROOT, 'sync-test/workspace/code/conflict.txt', 'remote-v1', oldTime);
    writeFile(RROOT, 'sync-test/workspace/code/remote-only.txt', 'cloud only', oldTime);
    writeFile(RROOT, 'sync-test/workspace/code/remote-del.txt', 'remote to delete', oldTime);
    writeFile(RROOT, 'sync-test/workspace/code/same.txt', 'same', oldTime);
    writeFile(RROOT, 'sync-test/workspace/code/sub/remote-b.txt', 'remote b', oldTime);
    writeFile(RROOT, 'sync-test/workspace/data/remote-data.json', '{}', oldTime);

    let r = await req(LOCAL_PORT, '/api/admin/cloud/sync', { method: 'POST', cookie: lc, body: { force: false } });
    ok('启动首次同步', r.status === 200 && r.json?.started === true, r.text.slice(0, 160));
    let st = await waitSyncDone(LOCAL_PORT, lc, 30000);
    ok('首次同步成功', st.lastResult?.ok === true, JSON.stringify(st.lastResult));
    ok('首次同步识别 1 个冲突', st.lastResult?.conflicts === 1, JSON.stringify(st.lastResult));
    ok('本地新增上传到云端', readFile(RROOT, 'sync-test/workspace/code/a.py').toString() === 'print(1)\n'
      && readFile(RROOT, 'sync-test/workspace/code/only-local.txt').toString() === 'local only'
      && readFile(RROOT, 'sync-test/workspace/code/sub/b.txt').toString() === 'b'
      && readFile(RROOT, 'sync-test/code.txt').toString() === 'pw');
    ok('中文/二进制/共享文件上传', readFile(RROOT, 'sync-test/workspace/materials/题.md').toString() === '# 题目\n'
      && Buffer.compare(readFile(RROOT, 'sync-test/workspace/materials/图.png'), Buffer.from([137, 80, 78, 71, 1, 2, 3])) === 0
      && readFile(RROOT, 'sync-test/share/notes.md').toString() === 'share v1'
      && Buffer.compare(readFile(RROOT, 'sync-test/workspace/docs/doc.ydoc'), Buffer.from([0, 1, 2, 3, 255])) === 0);
    ok('云端新增下载到本地', readFile(LROOT, 'sync-test/workspace/code/remote-only.txt').toString() === 'cloud only'
      && readFile(LROOT, 'sync-test/workspace/code/remote-del.txt').toString() === 'remote to delete'
      && readFile(LROOT, 'sync-test/workspace/code/sub/remote-b.txt').toString() === 'remote b'
      && readFile(LROOT, 'sync-test/workspace/data/remote-data.json').toString() === '{}');
    ok('忽略 runtime/trash/node_modules 不上云', !exists(RROOT, 'sync-test/runtime/secret.json')
      && !exists(RROOT, 'sync-test/workspace/trash/old.txt')
      && !exists(RROOT, 'sync-test/share/.trash/x.txt')
      && !exists(RROOT, 'sync-test/workspace/code/node_modules/pkg/index.js'));
    ok('冲突主文件取较新（本地）并在两边一致', readFile(LROOT, 'sync-test/workspace/code/conflict.txt').toString() === 'local-v1'
      && readFile(RROOT, 'sync-test/workspace/code/conflict.txt').toString() === 'local-v1');
    const cLocal = fs.readdirSync(path.join(LROOT, 'sync-test', 'workspace', 'code')).filter((n) => n.startsWith('conflict.conflict-remote-'));
    const cRemote = fs.readdirSync(path.join(RROOT, 'sync-test', 'workspace', 'code')).filter((n) => n.startsWith('conflict.conflict-remote-'));
    ok('冲突副本本地/云端都有且内容为旧版', cLocal.length === 1 && cRemote.length === 1
      && readFile(LROOT, `sync-test/workspace/code/${cLocal[0]}`).toString() === 'remote-v1'
      && readFile(RROOT, `sync-test/workspace/code/${cRemote[0]}`).toString() === 'remote-v1', JSON.stringify({ cLocal, cRemote }));

    r = await req(LOCAL_PORT, '/api/admin/cloud/sync', { method: 'POST', cookie: lc, body: { force: false } });
    st = await waitSyncDone(LOCAL_PORT, lc, 20000);
    ok('二次同步幂等（无上传/下载/删除/冲突）', st.lastResult?.ok === true && st.lastResult?.uploaded === 0
      && st.lastResult?.downloaded === 0 && st.lastResult?.deletedLocal === 0 && st.lastResult?.deletedRemote === 0
      && st.lastResult?.conflicts === 0, JSON.stringify(st.lastResult));
    ok('同步基线已保存', fs.existsSync(path.join(LDATA, 'control', 'cloud-sync-state.json')));
    ok('同步日志已写入', fs.existsSync(path.join(LDATA, 'control', 'cloud-sync.log')));

    /* ---------- 4. 自动同步 ---------- */
    await req(LOCAL_PORT, '/api/admin/cloud', { method: 'POST', cookie: lc, body: { cloud: { ...baseCfg, sync: { auto: true, intervalMin: 1, conflictPolicy: 'newest' } } } });
    writeFile(LROOT, 'sync-test/workspace/code/a.py', 'print(2)\n');
    let autoOk = false;
    for (let i = 0; i < 30; i++) {
      await sleep(300);
      if (exists(RROOT, 'sync-test/workspace/code/a.py') && readFile(RROOT, 'sync-test/workspace/code/a.py').toString() === 'print(2)\n') { autoOk = true; break; }
    }
    ok('自动同步把本地修改传到云端', autoOk);
    await req(LOCAL_PORT, '/api/admin/cloud', { method: 'POST', cookie: lc, body: { cloud: { ...baseCfg, sync: { auto: false, intervalMin: 1, conflictPolicy: 'newest' } } } });
    // 等可能正在进行的自动同步收尾
    for (let i = 0; i < 20; i++) {
      const s = await req(LOCAL_PORT, '/api/admin/cloud/status', { cookie: lc });
      if (s.json?.status && !s.json.status.running) break;
      await sleep(200);
    }

    /* ---------- 5. 增量：单边修改 / 双边冲突 / 删除传播 / 恢复 ---------- */
    writeFile(LROOT, 'sync-test/workspace/code/a.py', 'print(3)\n');
    r = await req(LOCAL_PORT, '/api/admin/cloud/sync', { method: 'POST', cookie: lc, body: { force: false } });
    st = await waitSyncDone(LOCAL_PORT, lc, 20000);
    ok('本地单边修改 → 云端', st.lastResult?.ok === true && readFile(RROOT, 'sync-test/workspace/code/a.py').toString() === 'print(3)\n');

    writeFile(RROOT, 'sync-test/share/notes.md', 'share v2 from cloud');
    r = await req(LOCAL_PORT, '/api/admin/cloud/sync', { method: 'POST', cookie: lc, body: { force: false } });
    st = await waitSyncDone(LOCAL_PORT, lc, 20000);
    ok('云端单边修改 → 本地', st.lastResult?.ok === true && readFile(LROOT, 'sync-test/share/notes.md').toString() === 'share v2 from cloud');

    // 双边改 same.txt：云端 mtime 更新 → 云端为主，本地旧内容保存为副本
    writeFile(LROOT, 'sync-test/workspace/code/same.txt', 'same-local', oldTime);
    writeFile(RROOT, 'sync-test/workspace/code/same.txt', 'same-remote', newTime);
    r = await req(LOCAL_PORT, '/api/admin/cloud/sync', { method: 'POST', cookie: lc, body: { force: false } });
    st = await waitSyncDone(LOCAL_PORT, lc, 20000);
    ok('双边冲突按较新（云端）为主', st.lastResult?.ok === true && st.lastResult?.conflicts === 1
      && readFile(LROOT, 'sync-test/workspace/code/same.txt').toString() === 'same-remote'
      && readFile(RROOT, 'sync-test/workspace/code/same.txt').toString() === 'same-remote', JSON.stringify(st.lastResult));
    const sLocalCopy = fs.readdirSync(path.join(LROOT, 'sync-test', 'workspace', 'code')).filter((n) => n.startsWith('same.conflict-local-'));
    const sRemoteCopy = fs.readdirSync(path.join(RROOT, 'sync-test', 'workspace', 'code')).filter((n) => n.startsWith('same.conflict-local-'));
    ok('双边冲突副本保留本地旧版', sLocalCopy.length === 1 && sRemoteCopy.length === 1
      && readFile(LROOT, `sync-test/workspace/code/${sLocalCopy[0]}`).toString() === 'same-local'
      && readFile(RROOT, `sync-test/workspace/code/${sRemoteCopy[0]}`).toString() === 'same-local');

    // 本地删除 tracked 文件 → 云端同步删除
    fs.rmSync(path.join(LROOT, 'sync-test', 'workspace', 'code', 'sub', 'b.txt'));
    // 云端删除 tracked 文件 → 本地同步删除
    fs.rmSync(path.join(RROOT, 'sync-test', 'workspace', 'data', 'db.json'));
    r = await req(LOCAL_PORT, '/api/admin/cloud/sync', { method: 'POST', cookie: lc, body: { force: false } });
    st = await waitSyncDone(LOCAL_PORT, lc, 20000);
    ok('删除传播：本地删→云端删、云端删→本地删', st.lastResult?.ok === true && st.lastResult?.deletedRemote === 1 && st.lastResult?.deletedLocal === 1
      && !exists(RROOT, 'sync-test/workspace/code/sub/b.txt') && !exists(LROOT, 'sync-test/workspace/data/db.json'), JSON.stringify(st.lastResult));

    // 云端删除 code.txt，本地修改 code.txt → 保留并恢复到云端
    fs.rmSync(path.join(RROOT, 'sync-test', 'code.txt'));
    writeFile(LROOT, 'sync-test/code.txt', 'pw-new', newTime);
    r = await req(LOCAL_PORT, '/api/admin/cloud/sync', { method: 'POST', cookie: lc, body: { force: false } });
    st = await waitSyncDone(LOCAL_PORT, lc, 20000);
    ok('一边删除一边修改 → 恢复被删一侧（不丢数据）', st.lastResult?.ok === true && st.lastResult?.restored >= 1
      && readFile(RROOT, 'sync-test/code.txt').toString() === 'pw-new'
      && readFile(LROOT, 'sync-test/code.txt').toString() === 'pw-new', JSON.stringify(st.lastResult));

    /* ---------- 6. 删除保护 ---------- */
    for (let i = 1; i <= 30; i++) writeFile(LROOT, `sync-test/guard/f${i}.txt`, `guard ${i}\n`, oldTime);
    r = await req(LOCAL_PORT, '/api/admin/cloud/sync', { method: 'POST', cookie: lc, body: { force: false } });
    st = await waitSyncDone(LOCAL_PORT, lc, 20000);
    ok('准备删除保护数据（30 个文件已同步）', st.lastResult?.ok === true && exists(RROOT, 'sync-test/guard/f30.txt'), JSON.stringify(st.lastResult));
    for (let i = 1; i <= 30; i++) fs.rmSync(path.join(LROOT, 'sync-test', 'guard', `f${i}.txt`));
    r = await req(LOCAL_PORT, '/api/admin/cloud/sync', { method: 'POST', cookie: lc, body: { force: false } });
    st = await waitSyncDone(LOCAL_PORT, lc, 20000);
    ok('删除过多时被保护拦截', st.lastResult?.ok === false && st.lastResult?.code === 'delete_guard'
      && exists(RROOT, 'sync-test/guard/f30.txt'), JSON.stringify(st.lastResult));
    const reviewId = st.lastResult?.blocked?.reviewId;
    const review = await req(LOCAL_PORT, '/api/admin/cloud/review/' + reviewId, { cookie: lc });
    ok('复核清单给出方向与文件名', review.json?.files?.length === 30 &&
      review.json.files.every(f => f.side === 'remote' && f.path.startsWith('sync-test/guard/')));
    const confirm = id => req(LOCAL_PORT, '/api/admin/cloud/sync', { method: 'POST', cookie: lc, body: { force: true, reviewId: id } });
    ok('没有本次确认不能强制同步', (await confirm()).status === 400);
    writeFile(LROOT, 'sync-test/guard/f30.txt', 'guard 30\n', oldTime);
    await confirm(reviewId);
    st = await waitSyncDone(LOCAL_PORT, lc, 20000);
    ok('清单变化中止，未删除文件', st.lastResult?.blocked?.deletes === 29 && exists(RROOT, 'sync-test/guard/f1.txt'));
    ok('已消费的确认不能重放', (await confirm(reviewId)).status === 400);
    fs.rmSync(path.join(LROOT, 'sync-test/guard/f30.txt'));
    await req(LOCAL_PORT, '/api/admin/cloud/sync', { method: 'POST', cookie: lc, body: {} });
    st = await waitSyncDone(LOCAL_PORT, lc, 20000);
    const currentId = st.lastResult?.blocked?.reviewId;
    r = await confirm(currentId);
    st = await waitSyncDone(LOCAL_PORT, lc, 20000);
    ok('强制同步后删除云端 30 个文件', st.lastResult?.ok === true && st.lastResult?.deletedRemote === 30
      && !exists(RROOT, 'sync-test/guard/f30.txt'), JSON.stringify(st.lastResult));

    ok('成功后清单失效', (await confirm(currentId)).status === 400);
    ok('日志包含同步摘要', (st.logs || []).some((l) => /同步完成/.test(l)));
  } finally {
    try { localSup && localSup.kill(); } catch { /* ignore */ }
    try { remoteSup && remoteSup.kill(); } catch { /* ignore */ }
    await sleep(900);
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

try {
  await main();
} catch (e) {
  fail++;
  console.error('  ERROR ', e && e.stack ? e.stack : e);
} finally {
  console.log(`\n== 结果：PASS ${pass} / FAIL ${fail} ==`);
  process.exit(fail ? 1 : 0);
}
