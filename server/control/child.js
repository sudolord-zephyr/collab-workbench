/**
 * child.js —— 工作台子进程管理
 *
 * 子进程就是本程序自己：
 *   - pkg 打包后： <exe> --internal-server
 *   - 开发模式：   node server/index.js
 * 两者都只依赖环境变量（MW_WORKSPACE / MATHWORK_SHARE / MW_RUNTIME_DIR / MW_CODE / PORT / MW_PUBLIC_URL）。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');

function launchTarget() {
  if (process.pkg) {
    // 重要：pkg 运行时会把 argv[1] 当作「要执行的脚本」。
    // 如果传 --internal-server 作为第一个参数，pkg 会尝试加载名为 "--internal-server" 的模块并崩溃。
    // 因此打包后不传任何参数，改用环境变量 MW_ROLE=child 让 launcher.js 进入服务端角色。
    return { command: process.execPath, args: [] };
  }
  return { command: process.execPath, args: [path.join(ROOT, 'server', 'index.js')] };
}

/** 日志超过 2MB 时轮转成 .1（避免长期运行无限增长） */
function rotateLog(logPath, maxBytes = 2 * 1024 * 1024) {
  try {
    const st = fs.statSync(logPath);
    if (st.size > maxBytes) fs.renameSync(logPath, `${logPath}.1`);
  } catch { /* 文件不存在可忽略 */ }
}

/** 启动子进程；stdout/stderr 追加到日志文件 */
function spawnChild({ env, logPath }) {
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  rotateLog(logPath);
  const fd = fs.openSync(logPath, 'a');
  fs.writeSync(fd, `\n=== ${new Date().toISOString()} 启动工作台子进程 ===\n`);
  const { command, args } = launchTarget();
  // 注意：pkg 打包后 ROOT 是快照虚拟路径（可能不存在），cwd 必须用真实目录，
  // 否则 Windows 上 spawn 会直接 ENOENT。
  const cwd = path.dirname(logPath);
  const proc = spawn(command, args, {
    env,
    cwd,
    stdio: ['ignore', fd, fd],
    windowsHide: true,
  });
  proc.on('error', (e) => {
    proc.spawnError = e;
    try { fs.writeSync(fd, `[spawn-error] ${e && e.code} ${e && e.message}\n`); } catch { /* ignore */ }
    try { fs.closeSync(fd); } catch { /* ignore */ }
  });
  proc.on('exit', () => { try { fs.closeSync(fd); } catch { /* ignore */ } });
  return proc;
}

/** 结束整棵进程树（Windows 用 taskkill /T；其它平台回退 SIGTERM）
 *  传 imageName 时先校验 PID 映像名，防止 PID 复用误杀无关进程。 */
function killTree(pid, { force = true, imageName = '' } = {}) {
  if (!pid) return false;
  if (imageName && !pidMatchesImage(pid, imageName)) return false;
  if (process.platform === 'win32') {
    const args = ['/PID', String(pid), '/T'];
    if (force) args.push('/F');
    try { spawnSync('taskkill', args, { stdio: 'ignore', windowsHide: true, timeout: 8000 }); } catch { /* ignore */ }
  } else {
    try { process.kill(pid, force ? 'SIGKILL' : 'SIGTERM'); } catch { /* ignore */ }
  }
  return true;
}

/** 本进程的映像名（pkg 下是 exe 名，开发模式是 node.exe） */
function selfImageName() {
  try { return path.basename(process.execPath || '') || ''; } catch { return ''; }
}

function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** 用 tasklist 校验 PID 的映像名，避免 PID 复用后误杀无关进程。
 *  注意：tasklist 输出使用系统 OEM 代码页，中文 exe 名解码后必然乱码，
 *  因此改用「按映像名过滤 + 检查输出里是否含该 PID」而不是解析名称字符串。 */
function pidMatchesImage(pid, imageName) {
  if (!pid || !imageName) return false;
  if (process.platform !== 'win32') return true;
  try {
    const r = spawnSync('tasklist', [
      '/FI', `IMAGENAME eq ${imageName}`,
      '/FI', `PID eq ${Number(pid)}`,
      '/FO', 'CSV', '/NH',
    ], { encoding: 'latin1', windowsHide: true, timeout: 4000 });
    if (!r || r.status !== 0 || !r.stdout) return false;
    // CSV 行形如 "工作台.exe","1234","Console","1","12,345 K"
    return r.stdout.includes(`"${Number(pid)}"`);
  } catch {
    return false;
  }
}

/** 等 spawn 结果（避免盲等 250ms）；返回 null 表示成功，否则返回错误对象 */
function waitSpawn(proc, timeoutMs = 5000) {
  if (!proc) return Promise.resolve(null);
  if (proc.spawnError) return Promise.resolve(proc.spawnError);
  if (proc.pid) return Promise.resolve(null);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), timeoutMs);
    proc.once('spawn', () => { clearTimeout(timer); resolve(null); });
    proc.once('error', (e) => { clearTimeout(timer); resolve(e); });
  });
}

function httpOk(port, pathname, timeoutMs = 800) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: pathname, timeout: timeoutMs }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { if (body.length < 2048) body += c; });
      res.on('end', () => resolve({ ok: res.statusCode === 200, body }));
    });
    req.on('timeout', () => { req.destroy(); resolve({ ok: false }); });
    req.on('error', () => resolve({ ok: false }));
  });
}

/** 轮询 /healthz，直到子进程就绪或超时 */
async function waitHealth(port, { timeoutMs = 25000, intervalMs = 250 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = await httpOk(port, '/healthz');
    if (r.ok) return true;
    await new Promise((res) => setTimeout(res, intervalMs));
  }
  return false;
}

/** 等待子进程退出（用于停止后释放目录/日志句柄） */
function waitExit(proc, timeoutMs = 6000) {
  if (!proc || proc.exitCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    proc.once('exit', () => { clearTimeout(timer); resolve(true); });
  });
}

/** 探测端口能否监听（不会长期占用） */
function canListen(port) {
  return new Promise((resolve) => {
    const net = require('net');
    const srv = net.createServer();
    srv.unref();
    srv.once('error', () => resolve(false));
    srv.listen(port, '0.0.0.0', () => srv.close(() => resolve(true)));
  });
}

module.exports = {
  ROOT, launchTarget, spawnChild, killTree, isAlive, pidMatchesImage, waitSpawn,
  waitHealth, canListen, httpOk, waitExit, rotateLog, selfImageName,
};