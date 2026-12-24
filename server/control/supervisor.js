/**
 * supervisor.js —— 管家进程入口（多工作台）
 *
 * 启动后：
 *   - 只监听 127.0.0.1:<管理端口>，提供管理页与 /api/admin/*
 *   - 工作台子进程各自监听 0.0.0.0:18000+，公网模式各自一条 Cloudflare 隧道
 *
 * 用法：
 *   工作台.exe [--control-port 8080] [--root D:\Projects\工作台\工作区]
 *                    [--data <管家数据目录>] [--archive-dir <归档目录>] [--no-open]
 */
'use strict';

const path = require('path');
const fs = require('fs');
const http = require('http');
const express = require('express');
const { spawn } = require('child_process');

const paths = require('./paths');
const { Hub, HubError } = require('./hub');
const { createAdminApi } = require('./admin-api');
const { gzipStatic } = require('./webgzip');
const { pidMatchesImage, selfImageName, isAlive } = require('./child');
const { VERSION } = require('../config');

const IMAGE_NAME = selfImageName();

/* ------------------------------ 参数 ------------------------------ */
function parseArgs(argv) {
  const out = {
    controlPort: Number(process.env.MW_CONTROL_PORT) || 8080,
    data: process.env.MW_DATA_DIR || '',
    root: process.env.MW_WORKSPACE_ROOT || '',
    archiveDir: process.env.MW_ARCHIVE_DIR || '',
    open: true,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--no-open') out.open = false;
    else if (a === '--control-port') out.controlPort = Number(argv[++i]) || out.controlPort;
    else if (a.startsWith('--control-port=')) out.controlPort = Number(a.split('=')[1]) || out.controlPort;
    else if (a === '--data') out.data = argv[++i] || '';
    else if (a.startsWith('--data=')) out.data = a.slice(7);
    else if (a === '--root') out.root = argv[++i] || '';
    else if (a.startsWith('--root=')) out.root = a.slice(7);
    else if (a === '--archive-dir') out.archiveDir = argv[++i] || '';
    else if (a.startsWith('--archive-dir=')) out.archiveDir = a.slice(14);
    else if (a === '--internal-server') { /* 由 launcher 处理 */ }
  }
  return out;
}

function printHelp() {
  console.log(`
工作台 v${VERSION} · 工作台管家

用法：工作台.exe [选项]

选项：
  --control-port <端口>   管理页端口（默认 8080，仅本机 127.0.0.1）
  --root <目录>           工作台根目录（默认 D:\\Projects\\工作台\\工作区）
  --data <目录>           管家数据目录（默认 exe 同级的「数据」）
  --archive-dir <目录>    归档默认目录，设置页可更改（默认 D:\\Projects\\工作台\\归档）
  --no-open               不自动打开浏览器
  -h, --help              显示帮助

说明：
  管理页用于创建/启动/停止工作台；每个工作台是独立服务进程（端口 18000+），
  公网模式下各自一条 Cloudflare 隧道、各自一个 https 地址。
`);
}

function openBrowser(url) {
  try {
    if (process.platform === 'win32') {
      spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    }
  } catch { /* ignore */ }
}

function probe(port, pathname) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: pathname, timeout: 900 }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { if (body.length < 4096) body += c; });
      res.on('end', () => resolve({ ok: res.statusCode === 200, body }));
    });
    req.on('timeout', () => { req.destroy(); resolve({ ok: false }); });
    req.on('error', () => resolve({ ok: false }));
  });
}

function listenOn(app, port, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const server = app.listen(port, host, () => resolve(server));
    server.once('error', reject);
  });
}

/* ------------------------------ 单实例锁 ------------------------------ */
function lockPath(dataDir) {
  return path.join(dataDir, 'control', 'hub.lock');
}

/** 取得单实例锁；已被同映像的存活进程持有时返回 {running:true, port} */
function acquireHubLock(file) {
  const payload = {
    pid: process.pid,
    image: IMAGE_NAME,
    exe: process.execPath,
    port: 0,
    startedAt: new Date().toISOString(),
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(file, JSON.stringify(payload), { flag: 'wx' });
      return { ok: true };
    } catch (e) {
      if (e.code !== 'EEXIST') return { ok: false, error: e };
    }
    let cur = null;
    try { cur = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* 损坏当作陈旧锁 */ }
    if (cur && cur.pid && isAlive(cur.pid) && (!cur.image || pidMatchesImage(cur.pid, cur.image))) {
      return { ok: false, running: true, port: Number(cur.port) || 0 };
    }
    // 陈旧锁（进程已退出 / PID 被复用成别的程序）→ 清掉重试
    try { fs.rmSync(file, { force: true }); } catch { /* ignore */ }
  }
  return { ok: false, error: new Error('无法创建单实例锁') };
}

function updateHubLockPort(file, port) {
  try {
    const cur = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (cur && cur.pid === process.pid) {
      cur.port = port;
      fs.writeFileSync(file, JSON.stringify(cur), 'utf8');
    }
  } catch { /* ignore */ }
}

function releaseHubLock(file) {
  try {
    const cur = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (cur && cur.pid === process.pid) fs.rmSync(file, { force: true });
  } catch { /* ignore */ }
}

/* ------------------------------ 主流程 ------------------------------ */
async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) { printHelp(); return; }

  process.title = '工作台 v2 · 管家';

  /* 管家数据目录 */
  let dataDir = paths.resolveDataDir(args.data || '');
  let w = paths.ensureWritableDir(dataDir);
  if (!w.ok) {
    const fallback = path.join(process.env.LOCALAPPDATA || path.join(require('os').homedir(), 'AppData', 'Local'), 'Workbench');
    console.warn(`[提示] ${w.msg}，改用 ${fallback}`);
    dataDir = fallback;
    w = paths.ensureWritableDir(dataDir);
    if (!w.ok) {
      console.error(`[错误] 管家数据目录不可写：${w.msg}`);
      holdAndExit(1);
      return;
    }
  }

  /* 工作台根目录（默认 D:\\Projects\\工作台\\工作区；不可写时本次临时降级到「数据\\工作台」） */
  let root = paths.resolveRoot(args.root || '');
  let rootWrite = null;
  try {
    fs.mkdirSync(root, { recursive: true });
    rootWrite = paths.ensureWritableDir(root);
  } catch (e) {
    rootWrite = { ok: false, msg: `目录不可用：${e.code || e.message}` };
  }
  let rootFallback = false;
  if (!rootWrite.ok) {
    const fb = path.join(dataDir, '工作台');
    const fbWrite = paths.ensureWritableDir(fb);
    if (!fbWrite.ok) {
      console.error(`[错误] 工作台根目录不可用：${root}（${rootWrite.msg}）`);
      console.error(`       临时目录也不可写：${fb}（${fbWrite.msg}）`);
      console.error('       可用 --root 指定其他目录，例如 --root D:\\Projects\\工作台\\工作区');
      holdAndExit(1);
      return;
    }
    console.warn(`[提示] 工作台根目录不可写：${root}（${rootWrite.msg}）`);
    console.warn(`       本次临时使用：${fb}（关闭程序后不保留该设置）`);
    root = fb;
    rootFallback = true;
  }

  const archiveDir = paths.resolveArchiveDir(args.archiveDir);

  /* 单实例锁：避免两份管家共用注册表/工作台目录（第二份只负责打开管理页） */
  const lockFile = lockPath(dataDir);
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  const lock = acquireHubLock(lockFile);
  if (!lock.ok) {
    if (lock.running) {
      const p = lock.port || args.controlPort;
      const url = `http://127.0.0.1:${p}/`;
      console.log(`[提示] 已有管家在运行：${url}（本次不重复启动）`);
      if (args.open) openBrowser(url);
      return;
    }
    console.error(`[错误] 无法取得单实例锁：${lock.error && lock.error.message}（${lockFile}）`);
    holdAndExit(1);
    return;
  }
  process.on('exit', () => releaseHubLock(lockFile));

  /* 已有管家在跑？直接打开（兼容没有锁文件的旧版本） */
  const preferredPort = args.controlPort;
  const existing = await probe(preferredPort, '/api/admin/ping');
  if (existing.ok && /"app"\s*:/.test(existing.body)) {
    const url = `http://127.0.0.1:${preferredPort}/`;
    console.log(`[提示] 检测到管理页已在运行：${url}`);
    releaseHubLock(lockFile);
    if (args.open) openBrowser(url);
    return;
  }

  /* 管家实例 */
  const hub = new Hub({ dataDir, root, archiveDir, controlUrl: `http://127.0.0.1:${preferredPort}`, competitionRoot: paths.resolveCompetitionRoot() });
  /* 归档目录（默认 D:\\Projects\\工作台\\归档；不可写时本次临时降级到「数据\\归档」） */
  if (hub.archiveDir === archiveDir && !paths.ensureWritableDir(archiveDir).ok) {
    const fb = path.join(dataDir, '归档');
    if (paths.ensureWritableDir(fb).ok) {
      console.warn(`[提示] 归档目录不可写：${archiveDir}，本次临时使用：${fb}`);
      hub.archiveDir = fb;
    } else {
      console.warn(`[提示] 归档目录不可写：${archiveDir}，归档功能可能失败`);
    }
  }

  hub.rootFallback = rootFallback;
  const initResult = hub.init();
  if (rootFallback) {
    // 临时降级不写进注册表，下次正常环境仍使用 --root/默认值
    try { hub.registry.data.root = ''; hub.registry.save(); } catch { /* ignore */ }
  }
  if (initResult.migration && initResult.migration.ok) {
    console.log(`[迁移] 旧数据已转为「${initResult.migration.ws.name}」：${initResult.migration.ws.dir}`);
  } else if (initResult.migration && initResult.migration.msg) {
    console.warn(`[迁移] ${initResult.migration.msg}`);
  }

  /* Express */
  const app = express();
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    if (req.path.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');
    next();
  });
  app.use(express.json({ limit: '2mb' }));

  const api = createAdminApi({ hub, dataDir, controlPort: () => port, version: VERSION });
  app.use('/api/admin', api.router);
  app.get('/healthz', (req, res) => res.type('text/plain').send('ok'));
  app.use('/api', (req, res) => res.status(404).json({ ok: false, msg: '接口不存在' }));

  const WEB_DIST = path.join(__dirname, '..', '..', 'web', 'dist');
  const cachePolicy = (req) => (/^\/assets\//.test(req.path)
    ? 'public, max-age=31536000, immutable'
    : 'public, max-age=3600');
  app.use(gzipStatic(WEB_DIST, { cacheControl: cachePolicy }));
  app.use(express.static(WEB_DIST, {
    index: false,
    maxAge: '1h',
    setHeaders(res, filePath) {
      if (/[\\/]assets[\\/]/.test(filePath)) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    },
  }));
  app.get('*', (req, res) => {
    if (req.path.startsWith('/api')) return res.status(404).json({ ok: false, msg: '接口不存在' });
    const idx = path.join(WEB_DIST, 'admin.html');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    if (fs.existsSync(idx)) return res.sendFile(idx);
    return res.status(200).type('html').send(
      '<h3>管理页尚未构建</h3><p>请在 web/ 目录执行 <code>npm run build</code>。</p>',
    );
  });
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (err instanceof HubError) {
      return res.status(err.status).json({ ok: false, msg: err.message, code: err.code });
    }
    console.error('[admin] 未捕获异常', req.method, req.originalUrl, err && err.stack ? err.stack : err);
    return res.status(500).json({ ok: false, msg: '服务器内部错误' });
  });

  /* 监听（端口被占时顺延） */
  let server = null;
  let port = preferredPort;
  for (let p = preferredPort; p <= Math.min(preferredPort + 20, 65535); p++) {
    try {
      server = await listenOn(app, p);
      port = p;
      break;
    } catch (e) {
      if (e && e.code !== 'EADDRINUSE') {
        console.error('[错误] 管理端口监听失败：', e.message);
        holdAndExit(1);
        return;
      }
    }
  }
  if (!server) {
    console.error(`[错误] ${preferredPort}~${preferredPort + 20} 端口都被占用`);
    holdAndExit(1);
    return;
  }
  hub.controlUrl = `http://127.0.0.1:${port}`;
  updateHubLockPort(lockFile, port);

  const url = `http://127.0.0.1:${port}/`;
  const wsCount = hub.state().workspaces.length;

  console.log('');
  console.log('  ┌────────────────────────────────────────────┐');
  console.log('  │   工作台 v' + VERSION + ' · 工作台管家              │');
  console.log('  └────────────────────────────────────────────┘');
  console.log(`  管理页   → ${url}  （仅本机可访问）`);
  console.log(`  管理口令 → ${api.adminCode}   （${api.adminCodeFile}）`);
  console.log(`  工作台根 → ${root}`);
  console.log(`  管家数据 → ${dataDir}`);
  console.log(`  归档目录 → ${hub.archiveDir}`);
  console.log(`  已有工作台 → ${wsCount} 个（不自动启动，在管理页点「启动」）`);
  console.log('');
  console.log('  关闭本窗口即停止所有工作台服务；各工作台数据在各自的文件夹里。');
  console.log('');

  if (args.open) openBrowser(url);

  let shuttingDown = false;
  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n  收到 ${signal}，正在停止所有工作台…`);
    try { await hub.shutdown(); } catch { /* ignore */ }
    releaseHubLock(lockFile);
    try { server.close(() => process.exit(0)); } catch { process.exit(0); }
    // 兜底：并行停止一般 5~15s 内完成，给足 25s，避免 2s 抢跑留下子进程/隧道
    setTimeout(() => process.exit(0), 25000).unref();
  }
  process.on('SIGINT', () => { shutdown('SIGINT'); });
  process.on('SIGTERM', () => { shutdown('SIGTERM'); });
  process.on('SIGBREAK', () => { shutdown('SIGBREAK'); });
  process.on('uncaughtException', (e) => console.error('[uncaughtException]', e && e.stack ? e.stack : e));
  process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', e && e.stack ? e.stack : e));
}

function holdAndExit(code) {
  if (process.stdout.isTTY) {
    console.log('按回车键退出…');
    try {
      const buf = Buffer.alloc(1);
      fs.readSync(0, buf, 0, 1, null);
    } catch { /* ignore */ }
  }
  process.exit(code);
}

main().catch((e) => {
  console.error('[错误] 管家启动失败：', e && e.stack ? e.stack : e);
  holdAndExit(1);
});

module.exports = { VERSION };