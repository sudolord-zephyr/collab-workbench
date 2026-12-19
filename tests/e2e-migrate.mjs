/**
 * e2e-migrate.mjs —— 旧单工作台数据 → 「默认工作台」迁移测试（不依赖外网）
 *
 * 构造旧版 数据\{workspace,share,runtime,code.txt}，启动管家，断言：
 *   - 数据被移动到 <root>\默认工作台\ 且原位置清空
 *   - 注册表出现「默认工作台」、模式 lan、口令沿用旧 code.txt
 *   - 工作台可启动并可登录（用旧口令）
 *
 * 运行：node tests/e2e-migrate.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 18322;
const TMP = path.join(os.tmpdir(), `mw-hub-migrate-${Date.now()}`);
const DATA = path.join(TMP, 'data');
const WSROOT = path.join(TMP, 'root');
const ARCHIVE = path.join(TMP, 'archive');

let pass = 0;
let fail = 0;
function ok(name, cond, extra = '') {
  if (cond) { pass++; console.log(`  PASS  ${name}`); } else { fail++; console.log(`  FAIL  ${name}${extra ? `  ${extra}` : ''}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function req(pathname, { method = 'GET', body, cookie } = {}) {
  return new Promise((resolve, reject) => {
    const data = body == null ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const r = http.request({
      host: '127.0.0.1', port: PORT, path: pathname, method,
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

function postJson(port, pathname, body) {
  return new Promise((resolve) => {
    const data = Buffer.from(JSON.stringify(body), 'utf8');
    const r = http.request({
      host: '127.0.0.1', port, path: pathname, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': data.length },
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(text); } catch { /* ignore */ }
        resolve({ status: res.statusCode, json, text });
      });
    });
    r.on('error', () => resolve({ status: 0 }));
    r.write(data);
    r.end();
  });
}

/* 构造旧版数据 */
fs.mkdirSync(path.join(DATA, 'workspace', 'code'), { recursive: true });
fs.mkdirSync(path.join(DATA, 'workspace', 'paper'), { recursive: true });
fs.mkdirSync(path.join(DATA, 'workspace', 'data'), { recursive: true });
fs.mkdirSync(path.join(DATA, 'share'), { recursive: true });
fs.mkdirSync(path.join(DATA, 'runtime'), { recursive: true });
fs.writeFileSync(path.join(DATA, 'workspace', 'code', 'main.py'), 'print("old")\n', 'utf8');
fs.writeFileSync(path.join(DATA, 'workspace', 'data', 'db.json'), JSON.stringify({ users: [{ name: '老队员' }] }), 'utf8');
fs.writeFileSync(path.join(DATA, 'share', 'old.txt'), 'old share\n', 'utf8');
fs.writeFileSync(path.join(DATA, 'code.txt'), '888888', 'utf8');

const supervisor = spawn(process.execPath, [
  path.join(ROOT, 'server', 'control', 'supervisor.js'),
  '--control-port', String(PORT),
  '--data', DATA,
  '--root', WSROOT,
  '--archive-dir', ARCHIVE,
  '--no-open',
], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });

let log = '';
supervisor.stdout.on('data', (b) => { log += b.toString(); });
supervisor.stderr.on('data', (b) => { log += b.toString(); });

async function main() {
  console.log('== 旧数据迁移 e2e ==');
  const end = Date.now() + 25000;
  let up = false;
  while (Date.now() < end) {
    try { const r = await req('/api/admin/ping'); if (r.status === 200) { up = true; break; } } catch { /* retry */ }
    await sleep(250);
  }
  ok('管家启动', up, log.slice(-400));
  if (!up) return;

  const code = fs.readFileSync(path.join(DATA, 'control', 'admin-code.txt'), 'utf8').trim();
  const login = await req('/api/admin/login', { method: 'POST', body: { code } });
  const cookie = String(login.headers['set-cookie'] || '').split(';')[0];
  ok('管理登录', login.status === 200);

  const st = await req('/api/admin/state', { cookie });
  const ws = st.json?.workspaces?.find((w) => w.name === '默认工作台');
  ok('注册表出现「默认工作台」', !!ws, JSON.stringify(st.json?.workspaces?.map((w) => w.name)));
  ok('模式为局域网', ws?.mode === 'lan', ws?.mode);
  ok('口令沿用旧 code.txt', ws?.code === '888888', ws?.code);
  ok('旧 workspace 已移动', !fs.existsSync(path.join(DATA, 'workspace')) && fs.existsSync(path.join(WSROOT, '默认工作台', 'workspace', 'code', 'main.py')));
  ok('旧 share 已移动', fs.existsSync(path.join(WSROOT, '默认工作台', 'share', 'old.txt')));
  ok('旧 db.json 保留', fs.existsSync(path.join(WSROOT, '默认工作台', 'workspace', 'data', 'db.json')));

  const start = await req(`/api/admin/workspaces/${ws.id}/start`, { method: 'POST', cookie });
  ok('默认工作台可启动', start.status === 200 && start.json?.ws?.status === 'running', start.text.slice(0, 200));
  ok('服务 /healthz 正常', start.json?.ws?.port ? await httpGet(start.json.ws.port, '/healthz') : false);

  const loginOld = start.json?.ws?.port ? await postJson(start.json.ws.port, '/api/login', { nick: '老队员', code: '888888' }) : { status: 0 };
  ok('用旧口令可登录', loginOld.status === 200, String(loginOld.status));

  // 先停掉工作台（子进程/日志句柄释放）再删临时目录，Windows 上否则会 EPERM
  await req(`/api/admin/workspaces/${ws.id}/stop`, { method: 'POST', cookie });
  for (let i = 0; i < 10; i++) {
    try { fs.rmSync(TMP, { recursive: true, force: true }); break; } catch { await sleep(400); }
  }
}

try {
  await main();
} catch (e) {
  fail++;
  console.error('  ERROR ', e && e.stack ? e.stack : e);
} finally {
  try { supervisor.kill(); } catch { /* ignore */ }
  await sleep(1200);
  console.log(`\n== 结果：PASS ${pass} / FAIL ${fail} ==`);
  process.exit(fail ? 1 : 0);
}