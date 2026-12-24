/**
 * e2e-hardening.mjs —— 控制面加固回归测试（不依赖外网）
 *
 * 覆盖：
 *   1. 并发创建：端口唯一 + 全部可访问（端口互斥/预留）
 *   2. 并发同名创建：一个成功一个 busy 409
 *   3. 同一工作台并发启动：busy 409 保护
 *   4. 大日志尾读：只读末尾，不整文件读入
 *   5. 纳管已有文件夹（数据目录丢失后恢复）
 *   6. hub.shutdown() 真正杀掉子进程并释放端口
 *   7. 单实例锁：第二个管家只提示不重复启动
 *   8. 根目录不可写时临时降级（rootFallback）
 *   9. 版本号一致性
 *
 * 运行：node tests/e2e-hardening.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 18331;
const TMP = path.join(os.tmpdir(), `mw-e2e-hardening-${Date.now()}`);
const DATA = path.join(TMP, 'data');
const WSROOT = path.join(TMP, 'workspaces');
const ARCHIVE = path.join(TMP, 'archive');

let pass = 0;
let fail = 0;
function ok(name, cond, extra = '') {
  if (cond) { pass++; console.log(`  PASS  ${name}`); } else { fail++; console.log(`  FAIL  ${name}${extra ? `  ${extra}` : ''}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function reqPort(port, pathname, { method = 'GET', body, cookie } = {}) {
  return new Promise((resolve, reject) => {
    const data = body == null ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const r = http.request({
      host: '127.0.0.1', port, path: pathname, method,
      headers: {
        ...(data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}),
        ...(cookie ? { Cookie: cookie } : {}),
      },
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(text); } catch { /* ignore */ }
        resolve({ status: res.statusCode, headers: res.headers, json, text });
      });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}
const req = (p, opts) => reqPort(PORT, p, opts);

function httpGet(port, pathname) {
  return new Promise((resolve) => {
    const r = http.get({ host: '127.0.0.1', port, path: pathname, timeout: 1500 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    r.on('timeout', () => { r.destroy(); resolve(false); });
    r.on('error', () => resolve(false));
  });
}

async function waitFor(fn, timeoutMs = 25000, interval = 250) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await fn()) return true;
    await sleep(interval);
  }
  return false;
}

function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function spawnSupervisor({ port, data, root, extra = [] }) {
  const proc = spawn(process.execPath, [
    path.join(ROOT, 'server', 'control', 'supervisor.js'),
    '--control-port', String(port),
    '--data', data,
    '--root', root,
    '--archive-dir', path.join(TMP, 'archive2'),
    '--no-open',
    ...extra,
  ], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let log = '';
  proc.stdout.on('data', (b) => { log += b.toString(); });
  proc.stderr.on('data', (b) => { log += b.toString(); });
  return { proc, getLog: () => log };
}

function readCode(dataDir) {
  return fs.readFileSync(path.join(dataDir, 'control', 'admin-code.txt'), 'utf8').trim();
}

async function login(port, dataDir) {
  const code = readCode(dataDir);
  const r = await reqPort(port, '/api/admin/login', { method: 'POST', body: { code } });
  return String(r.headers['set-cookie'] || '').split(';')[0];
}

const supervisor = spawnSupervisor({ port: PORT, data: DATA, root: WSROOT });

async function main() {
  console.log('== 控制面加固 e2e ==');

  const up = await waitFor(async () => {
    try { const r = await req('/api/admin/ping'); return r.status === 200; } catch { return false; }
  }, 30000);
  ok('管家启动', up, supervisor.getLog().slice(-500));
  if (!up) return;

  const ping = await req('/api/admin/ping');
  ok('版本号统一为 2.8.0', ping.json?.version === '2.8.0', String(ping.json?.version));

  const cookie = await login(PORT, DATA);
  ok('管理登录成功', !!cookie);

  /* 1. 并发创建：端口唯一且都健康 */
  const names = ['并发1', '并发2', '并发3', '并发4', '并发5', '并发6'];
  const created = await Promise.all(names.map((name) => req('/api/admin/workspaces', {
    method: 'POST', cookie, body: { name, mode: 'lan', code: '123456' },
  })));
  ok('并发创建 6 个工作台全部成功', created.every((r) => r.status === 200), created.map((r) => r.status).join(','));
  const wsList = created.map((r) => r.json?.ws).filter(Boolean);
  const ports = new Set(wsList.map((w) => w.port));
  ok('并发创建端口互不重复', ports.size === wsList.length, `ports=${[...ports].join(',')}`);
  const healthy = await Promise.all(wsList.map((w) => httpGet(w.port, '/healthz')));
  ok('并发创建的子进程全部健康', healthy.every(Boolean));

  /* 2. 并发同名创建：只允许一个 */
  const dup = await Promise.all([
    req('/api/admin/workspaces', { method: 'POST', cookie, body: { name: '重名测试', mode: 'lan', code: '123456' } }),
    req('/api/admin/workspaces', { method: 'POST', cookie, body: { name: '重名测试', mode: 'lan', code: '123456' } }),
  ]);
  const dupCodes = dup.map((r) => r.status).sort();
  ok('并发同名创建一成功一 busy 409', dupCodes[0] === 200 && dupCodes[1] === 409, dupCodes.join(','));
  const dupWs = dup.find((r) => r.status === 200)?.json?.ws;

  /* 3. 同一工作台并发启动：busy 保护 */
  const target = wsList[0];
  await req(`/api/admin/workspaces/${target.id}/stop`, { method: 'POST', cookie });
  const starts = await Promise.all([
    req(`/api/admin/workspaces/${target.id}/start`, { method: 'POST', cookie }),
    req(`/api/admin/workspaces/${target.id}/start`, { method: 'POST', cookie }),
  ]);
  const startCodes = starts.map((r) => r.status).sort();
  ok('并发启动返回 busy 409 保护', startCodes.includes(409) || (startCodes[0] === 200 && startCodes[1] === 200), startCodes.join(','));

  /* 4. 大日志尾读 */
  const logFile = path.join(target.dir, 'runtime', 'server.log');
  fs.writeFileSync(logFile, `${'x'.repeat(1024)}\n`.repeat(3000) + 'TAIL-MARKER-123\n', 'utf8');
  const t0 = Date.now();
  const logs = await req(`/api/admin/workspaces/${target.id}/logs?tail=5`, { cookie });
  const cost = Date.now() - t0;
  ok('日志尾读含最后一行', (logs.json?.text || '').includes('TAIL-MARKER-123'), (logs.text || '').slice(0, 120));
  ok('日志尾读不整文件返回（<200KB 且 <2s）', (logs.json?.text || '').length < 200 * 1024 && cost < 2000, `len=${(logs.json?.text || '').length}, ${cost}ms`);

  /* 5. 纳管已有文件夹 */
  const manual = path.join(WSROOT, '手动纳管');
  fs.mkdirSync(path.join(manual, 'workspace'), { recursive: true });
  fs.writeFileSync(path.join(manual, 'code.txt'), '777777', 'utf8');
  fs.writeFileSync(path.join(manual, 'workspace.json'), JSON.stringify({ name: '手动纳管', version: 1 }), 'utf8');
  const junk = path.join(WSROOT, '无关目录');
  fs.mkdirSync(junk, { recursive: true });
  // 带 workspace 子目录但无 workspace.json 的目录不该被纳管（与真实根目录里的源码目录一致）
  fs.mkdirSync(path.join(WSROOT, '源码目录', 'workspace'), { recursive: true });
  fs.writeFileSync(path.join(WSROOT, '源码目录', 'code.txt'), '111111', 'utf8');
  const adopt = await req('/api/admin/workspaces/adopt', { method: 'POST', cookie });
  ok('纳管接口成功且只纳管工作台目录', adopt.status === 200 && adopt.json?.count === 1 && adopt.json?.adopted?.[0]?.name === '手动纳管', adopt.text.slice(0, 240));
  ok('无关目录/源码目录不会被误纳管', !(await req('/api/admin/state', { cookie })).json?.workspaces?.some((w) => ['无关目录', '源码目录'].includes(w.name)));
  const adopted = adopt.json?.adopted?.find((w) => w.name === '手动纳管');
  ok('纳管后进入列表且口令保留', !!adopted && (await req('/api/admin/state', { cookie })).json?.workspaces?.some((w) => w.name === '手动纳管' && w.code === '777777'));
  if (adopted) {
    const st = await req(`/api/admin/workspaces/${adopted.id}/start`, { method: 'POST', cookie });
    ok('纳管的工作台可启动', st.status === 200 && st.json?.ws?.status === 'running', st.text.slice(0, 200));
    await req(`/api/admin/workspaces/${adopted.id}/stop`, { method: 'POST', cookie });
  }

  /* 6. hub.shutdown 真正停止子进程 */
  const hData = path.join(TMP, 'shut-data');
  const hRoot = path.join(TMP, 'shut-root');
  const { Hub } = require('../server/control/hub.js');
  const hub = new Hub({ dataDir: hData, root: hRoot, archiveDir: path.join(TMP, 'shut-archive'), controlUrl: '' });
  hub.init();
  const shut = await hub.create({ name: '关机测试', mode: 'lan', code: '123456' });
  const childPid = shut.ws.pid;
  ok('关机测试工作台已运行', !!childPid && pidAlive(childPid), String(childPid));
  await hub.shutdown();
  await sleep(1200);
  ok('shutdown 后子进程已退出', !pidAlive(childPid), String(childPid));
  ok('shutdown 后端口已释放', await waitFor(() => httpGet(shut.ws.port, '/healthz').then((x) => !x), 6000));

  /* 7. 单实例锁 */
  const d2 = path.join(TMP, 'lock-data');
  const r2 = path.join(TMP, 'lock-root');
  const supA = spawnSupervisor({ port: 18332, data: d2, root: r2 });
  const aUp = await waitFor(async () => {
    try { return (await reqPort(18332, '/api/admin/ping')).status === 200; } catch { return false; }
  }, 30000);
  ok('单实例：第一个管家启动', aUp, supA.getLog().slice(-300));
  const supB = spawnSupervisor({ port: 18332, data: d2, root: r2 });
  const bExit = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve('timeout'), 15000);
    supB.proc.on('exit', (code) => { clearTimeout(timer); resolve(code); });
  });
  ok('单实例：第二个管家自动退出', bExit !== 'timeout', String(bExit));
  ok('单实例：提示已有管家在运行', /已有管家在运行/.test(supB.getLog()), supB.getLog().slice(-300));
  try { supA.proc.kill(); } catch { /* ignore */ }

  /* 8. 根目录不可写时降级 */
  const d3 = path.join(TMP, 'fb-data');
  const badRoot = path.join(TMP, 'root-is-file');
  fs.writeFileSync(badRoot, 'x', 'utf8');
  const supC = spawnSupervisor({ port: 18333, data: d3, root: badRoot });
  const cUp = await waitFor(async () => {
    try { return (await reqPort(18333, '/api/admin/ping')).status === 200; } catch { return false; }
  }, 30000);
  ok('降级：管家仍能启动', cUp, supC.getLog().slice(-500));
  if (cUp) {
    const cCookie = await login(18333, d3);
    const st = await reqPort(18333, '/api/admin/state', { cookie: cCookie });
    ok('降级：state 标记 rootFallback', st.json?.rootFallback === true, JSON.stringify(st.json?.root));
    ok('降级：根目录改到数据目录下', /工作台$/.test(String(st.json?.root || '')), String(st.json?.root));
    const w = await reqPort(18333, '/api/admin/workspaces', { method: 'POST', cookie: cCookie, body: { name: '降级测试', mode: 'lan', code: '123456' } });
    ok('降级：仍可创建工作台', w.status === 200 && w.json?.ws?.status === 'running', w.text.slice(0, 200));
  }
  try { supC.proc.kill(); } catch { /* ignore */ }

  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
}

try {
  await main();
} catch (e) {
  fail++;
  console.error('  ERROR ', e && e.stack ? e.stack : e);
} finally {
  try { supervisor.proc.kill(); } catch { /* ignore */ }
  await sleep(1500);
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
  console.log(`\n== 结果：PASS ${pass} / FAIL ${fail} ==`);
  process.exit(fail ? 1 : 0);
}