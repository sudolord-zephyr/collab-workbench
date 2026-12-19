/**
 * e2e-control.mjs —— 多工作台管家端到端测试（局域网模式，不依赖外网）
 *
 * 覆盖：管家启动 / 管理登录 / 新建（中文+空格名）/ 目录与口令 / 重复名 409 /
 *       停止 / 启动 / 改名（文件夹同步）/ 归档（zip 校验后删目录）/ 非法名称 400 /
 *       归档记录移除 / 关闭后子进程清理。
 *
 * 运行：node tests/e2e-control.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 18321;
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = path.join(os.tmpdir(), `mw-hub-e2e-${Date.now()}`);
const DATA = path.join(TMP, 'data');
const WSROOT = path.join(TMP, 'workspaces');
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

function reqPort(port, pathname) {
  return new Promise((resolve, reject) => {
    const r = http.get({ host: '127.0.0.1', port, path: pathname, timeout: 3000 }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(text); } catch { /* ignore */ }
        resolve({ status: res.statusCode, json, text });
      });
    });
    r.on('timeout', () => { r.destroy(); reject(new Error('timeout')); });
    r.on('error', reject);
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

async function waitFor(fn, timeoutMs = 20000, interval = 250) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await fn()) return true;
    await sleep(interval);
  }
  return false;
}

const supervisor = spawn(process.execPath, [
  path.join(ROOT, 'server', 'control', 'supervisor.js'),
  '--control-port', String(PORT),
  '--data', DATA,
  '--root', WSROOT,
  '--archive-dir', ARCHIVE,
  '--no-open',
], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });

let supervisorLog = '';
supervisor.stdout.on('data', (b) => { supervisorLog += b.toString(); });
supervisor.stderr.on('data', (b) => { supervisorLog += b.toString(); });

async function main() {
  console.log('== 多工作台管家 e2e ==');
  const up = await waitFor(async () => {
    try { const r = await req('/api/admin/ping'); return r.status === 200; } catch { return false; }
  }, 25000);
  ok('管家启动 /api/admin/ping', up, supervisorLog.slice(-400));
  if (!up) return;

  const codeFile = path.join(DATA, 'control', 'admin-code.txt');
  const code = fs.readFileSync(codeFile, 'utf8').trim();
  ok('管理口令已生成', /^\d{6}$/.test(code), code);

  const bad = await req('/api/admin/login', { method: 'POST', body: { code: '000000' } });
  ok('错误口令返回 401', bad.status === 401, String(bad.status));

  const login = await req('/api/admin/login', { method: 'POST', body: { code } });
  const cookie = String(login.headers['set-cookie'] || '').split(';')[0];
  ok('管理登录 200 且下发 cookie', login.status === 200 && !!cookie, String(login.status));

  const noAuth = await req('/api/admin/state');
  ok('未登录访问 state 返回 401', noAuth.status === 401, String(noAuth.status));

  const c1 = await req('/api/admin/workspaces', {
    method: 'POST', cookie, body: { name: '测试 工作台', mode: 'lan', code: '123456' },
  });
  ok('创建中文+空格名工作台', c1.status === 200 && c1.json?.ws?.name === '测试 工作台', c1.text.slice(0, 200));
  const ws = c1.json?.ws;
  ok('返回运行状态 running', ws?.status === 'running', ws?.status);
  ok('目录已创建且含 code.txt/workspace', !!ws && fs.existsSync(path.join(ws.dir, 'workspace', 'code')) && fs.existsSync(path.join(ws.dir, 'code.txt')));
  ok('子进程健康检查通过', !!ws && await httpGet(ws.port, '/healthz'));
  ok('工作台首页可访问', !!ws && await httpGet(ws.port, '/'));
  const info = await reqPort(ws.port, '/api/server/info');
  ok('server/info 携带 controlUrl', info.json?.controlUrl === `http://127.0.0.1:${PORT}`, JSON.stringify(info.json?.controlUrl));

  const dup = await req('/api/admin/workspaces', {
    method: 'POST', cookie, body: { name: '测试 工作台', mode: 'lan' },
  });
  ok('同名工作台返回 409', dup.status === 409, String(dup.status));

  const badName = await req('/api/admin/workspaces', {
    method: 'POST', cookie, body: { name: 'a/b', mode: 'lan' },
  });
  ok('非法名称返回 400', badName.status === 400, String(badName.status));

  const stop = await req(`/api/admin/workspaces/${ws.id}/stop`, { method: 'POST', cookie });
  ok('停止工作台', stop.status === 200 && stop.json?.ws?.status === 'stopped', JSON.stringify(stop.json?.ws?.status));
  ok('停止后端口关闭', !(await httpGet(ws.port, '/healthz')));

  const start = await req(`/api/admin/workspaces/${ws.id}/start`, { method: 'POST', cookie });
  ok('重新启动工作台', start.status === 200 && start.json?.ws?.status === 'running', String(start.status));
  ok('重启后端口恢复', await httpGet(ws.port, '/healthz'));

  const rename = await req(`/api/admin/workspaces/${ws.id}/rename`, {
    method: 'POST', cookie, body: { name: '测试 工作台2' },
  });
  ok('改名成功且文件夹同步', rename.status === 200 && fs.existsSync(path.join(WSROOT, '测试 工作台2')) && !fs.existsSync(path.join(WSROOT, '测试 工作台')), rename.text.slice(0, 200));
  const renamedDir = path.join(WSROOT, '测试 工作台2');

  const zipBefore = fs.existsSync(ARCHIVE) ? fs.readdirSync(ARCHIVE).length : 0;
  const arch = await req(`/api/admin/workspaces/${ws.id}/archive`, { method: 'POST', cookie });
  ok('归档返回成功并给出 zip 路径', arch.status === 200 && !!arch.json?.zipPath, arch.text.slice(0, 300));
  const zipPath = arch.json?.zipPath;
  ok('zip 已生成且非空', !!zipPath && fs.existsSync(zipPath) && fs.statSync(zipPath).size > 0);
  ok('归档后原文件夹已删除', !fs.existsSync(renamedDir));
  ok('归档列表出现该工作台', (await req('/api/admin/state', { cookie })).json?.archived?.some((w) => w.id === ws.id) === true);
  ok('归档后端口关闭', !(await httpGet(ws.port, '/healthz')));

  const forget = await req(`/api/admin/workspaces/${ws.id}/forget`, { method: 'POST', cookie });
  ok('移除归档记录', forget.status === 200);

  const state = await req('/api/admin/state', { cookie });
  ok('最终列表为空', Array.isArray(state.json?.workspaces) && state.json.workspaces.length === 0, String(state.json?.workspaces?.length));

  fs.rmSync(TMP, { recursive: true, force: true });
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