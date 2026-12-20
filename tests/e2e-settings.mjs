/**
 * e2e-settings.mjs —— 管理页「配置服务器」API 与全局默认参数测试
 *
 * 覆盖：GET/POST /api/admin/settings、参数校验、settings.json 持久化、
 *       子进程 env 注入（runPolicy / runTimeoutMs / upload / trash / git）、
 *       修改管理口令后旧口令失效、新口令可登录。
 *
 * 运行：node tests/e2e-settings.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 18645;
const TMP = path.join(os.tmpdir(), `mw-settings-e2e-${Date.now()}`);
const DATA = path.join(TMP, 'data');
const WSROOT = path.join(TMP, 'workspaces');
const ARCHIVE = path.join(TMP, 'archive');
let pass = 0;
let fail = 0;
function ok(name, cond, extra = '') {
  if (cond) { pass++; console.log(`  PASS  ${name}`); } else { fail++; console.log(`  FAIL  ${name}${extra ? `  ${extra}` : ''}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function req(pathname, { method = 'GET', body, cookie, token, port = PORT } = {}) {
  return new Promise((resolve, reject) => {
    const data = body == null ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const r = http.request({
      host: '127.0.0.1', port, path: pathname, method,
      headers: {
        ...(data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}),
        ...(cookie ? { Cookie: cookie } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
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
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

function startSupervisor() {
  const p = spawn(process.execPath, [
    path.join(ROOT, 'server', 'control', 'supervisor.js'),
    '--control-port', String(PORT),
    '--data', DATA,
    '--root', WSROOT,
    '--archive-dir', ARCHIVE,
    '--no-open',
  ], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  p._log = '';
  p.stdout.on('data', (b) => { p._log += b.toString(); });
  p.stderr.on('data', (b) => { p._log += b.toString(); });
  return p;
}

async function waitUp(timeoutMs = 25000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try { const r = await req('/api/admin/ping'); if (r.status === 200) return true; } catch { /* retry */ }
    await sleep(250);
  }
  return false;
}

let supervisor = null;
async function main() {
  console.log('== 配置服务器 e2e ==');
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(TMP, { recursive: true });
  try {
    supervisor = startSupervisor();
    ok('管家启动', await waitUp(), supervisor._log.slice(-300));
    const codeFile = path.join(DATA, 'control', 'admin-code.txt');
    const adminCode = fs.readFileSync(codeFile, 'utf8').trim();
    const login = await req('/api/admin/login', { method: 'POST', body: { code: adminCode } });
    const cookie = String(login.headers['set-cookie'] || '').split(';')[0];
    ok('管理登录', login.status === 200 && !!cookie);

    const s0 = await req('/api/admin/settings', { cookie });
    ok('GET settings 成功且含信息/默认/范围',
      s0.status === 200 && s0.json?.ok && !!s0.json.info && !!s0.json.settings
      && !!s0.json.defaults && !!s0.json.ranges,
      s0.text.slice(0, 200));
    ok('初始设置为 auto/空', s0.json?.settings?.runPolicy === 'auto' && s0.json?.settings?.runTimeoutSec === null
      && s0.json?.settings?.gitEnabled === 'auto');
    ok('服务器信息含根目录/归档/数据/cloudflared',
      !!s0.json?.info?.root && !!s0.json?.info?.archiveDir && !!s0.json?.info?.dataDir
      && typeof s0.json?.info?.cloudflared?.present === 'boolean'
      && Array.isArray(s0.json?.info?.lanIps));
    ok('非法范围 400', (await req('/api/admin/settings', { method: 'POST', cookie, body: { settings: { runTimeoutSec: 0 } } })).status === 400);
    ok('非法枚举 400', (await req('/api/admin/settings', { method: 'POST', cookie, body: { settings: { runPolicy: 'everyone' } } })).status === 400);
    ok('非法数字 400', (await req('/api/admin/settings', { method: 'POST', cookie, body: { settings: { runConcurrency: 'abc' } } })).status === 400);

    const wanted = {
      runPolicy: 'owner', runTimeoutSec: 7, runConcurrency: 2, runMaxOutputMb: 5,
      tokenTtlHours: 12, maxUploadMb: 123, chunkMb: 2, trashDays: 9, auditKeepDays: 8, gitEnabled: 'off',
    };
    const save = await req('/api/admin/settings', { method: 'POST', cookie, body: { settings: wanted } });
    ok('POST settings 保存成功', save.status === 200 && save.json?.ok === true, save.text.slice(0, 200));
    const s1 = await req('/api/admin/settings', { cookie });
    const got = s1.json?.settings || {};
    ok('设置持久化到内存/文件', Object.keys(wanted).every((k) => String(got[k]) === String(wanted[k])), JSON.stringify(got));
    ok('settings.json 已写入', fs.existsSync(path.join(DATA, 'control', 'settings.json')));

    // 新建工作台应继承设置
    const created = await req('/api/admin/workspaces', { method: 'POST', cookie, body: { name: '配置测试台', mode: 'lan', code: 'settings-code-123' } });
    const ws = created.json?.ws;
    ok('按设置创建工作台', created.status === 200 && !!ws && ws.status === 'running', created.text.slice(0, 200));
    if (ws) {
      const mlogin = await req('/api/login', { port: ws.port, method: 'POST', body: { nick: '队长', code: 'settings-code-123' } });
      const mtoken = mlogin.json?.token;
      ok('成员登录', !!mtoken);
      const ni = await req('/api/net/info', { port: ws.port, token: mtoken });
      ok('子进程 runPolicy=owner', ni.json?.runPolicy === 'owner', String(ni.json?.runPolicy));
      ok('子进程 runTimeoutMs=7000', ni.json?.runTimeoutMs === 7000, String(ni.json?.runTimeoutMs));
      ok('子进程 trash/upload/chunk 生效',
        ni.json?.trashDays === 9 && ni.json?.upload?.maxFileMb === 123 && ni.json?.upload?.chunkMb === 2,
        JSON.stringify({ t: ni.json?.trashDays, u: ni.json?.upload }));
      ok('子进程 Git 已关闭', !(ni.json?.features || []).includes('git'), JSON.stringify(ni.json?.features));
      if (mtoken) {
        try {
          const p = JSON.parse(Buffer.from(mtoken.split('.')[0], 'base64url').toString('utf8'));
          ok('Token 有效期=12 小时', Math.round((p.exp - p.iat) / 3600000) === 12, String(p.exp - p.iat));
        } catch { ok('Token 有效期=12 小时', false); }
      }
      await req(`/api/admin/workspaces/${ws.id}/stop`, { method: 'POST', cookie });
    }

    // 修改管理口令
    const newAdmin = '654321';
    const ch = await req('/api/admin/admin-code', { method: 'POST', cookie, body: { code: newAdmin } });
    ok('修改管理口令成功', ch.status === 200);
    ok('非法管理口令 400', (await req('/api/admin/admin-code', { method: 'POST', cookie, body: { code: 'ab' } })).status === 400);
    ok('旧管理口令登录失败', (await req('/api/admin/login', { method: 'POST', body: { code: adminCode } })).status === 401);
    const nlogin = await req('/api/admin/login', { method: 'POST', body: { code: newAdmin } });
    ok('新管理口令登录成功', nlogin.status === 200);
    const cookie2 = String(nlogin.headers['set-cookie'] || '').split(';')[0];

    // 重启管家后设置仍生效
    try { supervisor.kill(); } catch { /* ignore */ }
    await sleep(900);
    supervisor = startSupervisor();
    ok('重启后管家启动', await waitUp(), supervisor._log.slice(-300));
    const relogin = await req('/api/admin/login', { method: 'POST', body: { code: newAdmin } });
    const cookie3 = String(relogin.headers['set-cookie'] || '').split(';')[0];
    ok('重启后用新管理口令登录', relogin.status === 200);
    const s2 = await req('/api/admin/settings', { cookie: cookie3 });
    const got2 = s2.json?.settings || {};
    ok('重启后设置仍在', Object.keys(wanted).every((k) => String(got2[k]) === String(wanted[k])), JSON.stringify(got2));
    void cookie2;
  } finally {
    try { supervisor && supervisor.kill(); } catch { /* ignore */ }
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
