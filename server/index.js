/**
 * 工作台 · 服务端入口（v2.0.0 通用协作版）
 * 技术：Express + ws + Yjs（自写轻量协同房间桥），不新增运行时依赖
 * 启动：npm start（默认局域网）；配合隧道/证书时通过 MW_PUBLIC_URL、MW_TLS_* 切到公网模式
 * 配置：见 server/config.js 与 docs/接口契约-v0.4.md 第 2 节
 */
const path = require('path');
const fs = require('fs');
const http = require('http');
const https = require('https');
const express = require('express');
const { WebSocketServer } = require('ws');
const config = require('./config');
const { gzipStatic } = require('./control/webgzip');

// 工作区骨架
['code', 'docs', 'materials', 'data', 'output', 'refs', 'trash'].forEach((d) =>
  fs.mkdirSync(path.join(config.WORKSPACE, d), { recursive: true })
);

const store = require('./store')(path.join(config.WORKSPACE, 'data', 'db.json'));
const audit = require('./audit')({ config });
const runner = require('./runner')({ WORKSPACE: config.WORKSPACE, config, audit });
const auth = require('./auth')({ config, store });
const net = require('./net');
const textfiles = require('./textfiles');
const createDocsApi = require('./docs');

/* ---------- Express 基础 ---------- */
const app = express();
app.disable('x-powered-by');
if (config.TRUST_PROXY) app.set('trust proxy', config.TRUST_PROXY);
// 安全响应头最先挂载（含静态资源与错误响应），再解析 JSON
app.use(net.securityHeaders(config));
app.use(express.json({ limit: '20mb' }));
net.setupNet({ app, config, auth, store, audit, hostIps: config.LAN_IPS, startedAt: config.STARTED_AT });

/* ---------- HTTP / HTTPS Server ---------- */
let tlsActive = false;
let server;
if (config.TLS) {
  try {
    server = https.createServer({
      cert: fs.readFileSync(config.TLS_CERT),
      key: fs.readFileSync(config.TLS_KEY),
    }, app);
    tlsActive = true;
  } catch (e) {
    console.error('[tls] HTTPS 启动失败，回退 HTTP:', e.message);
    server = http.createServer(app);
  }
} else {
  server = http.createServer(app);
  if (config.TLS_WANTED) console.warn('[tls] 已配置 MW_TLS_* 但证书不可用，回退 HTTP:', config.TLS_ERROR);
}

/* ---------- WebSocket（noServer 手动分流，避免多 server 挂载导致 1006） ---------- */
const ipCounter = config.createIpCounter();
// 访客模式：公开申请/状态路由 + 会话/连接管理（须在 /api 路由与 WS 之前装配）
const guestApi = require('./guest')({ app, config, auth, audit });

const bizWs = new WebSocketServer({ noServer: true, maxPayload: config.MAX_MSG_BYTES });
const collabWs = new WebSocketServer({ noServer: true, maxPayload: config.MAX_MSG_BYTES });
const collabApi = require('./collab')({ wss: collabWs, WORKSPACE: config.WORKSPACE, config, auth, ipCounter, guest: guestApi });
// 业务 WS 需要 collab 实例：team:remove 时联动关闭被移除者的协同连接
const bizWsApi = require('./ws')({ wss: bizWs, store, runner, config, auth, ipCounter, audit, collab: collabApi, guest: guestApi });

/* ---------- 共享文件库（含分片上传挂载） ---------- */
function broadcastBiz(msg) {
  const s = JSON.stringify(msg);
  for (const c of bizWs.clients) {
    if (c.readyState !== 1) continue;
    try { c.send(s); } catch { /* ignore */ }
  }
}
const shareApi = require('./share')({
  app,
  shareDir: config.SHARE_DIR,
  auth,
  config,
  audit,
  broadcast: broadcastBiz,
  hostIps: config.LAN_IPS,
});

/* ---------- 图形化 Git（specs/001-graphical-git；写操作广播 git:changed） ---------- */
// TODO(US3)：自动快照定时器在此模块内部创建与清理；本轮只提供 US1+US2 服务端能力
const gitApi = require('./git')({
  app,
  config,
  auth,
  audit,
  broadcast: broadcastBiz,
});

/* ---------- 富文本文档（文档区；docx 导入在浏览器、导出在服务端） ---------- */
const docsApi = createDocsApi({ app, config, auth, audit, broadcast: broadcastBiz });

/* ---------- 工作区 REST API（token 鉴权；局域网旧口令由 auth 兼容） ---------- */
app.get('/api/tree', auth.requireAuth, (req, res) => {
  // 通用工作台：code/ 多级可写、materials/ 只读、paper/ 兼容只读
  const tree = textfiles.listTree(config.WORKSPACE);
  // users 含 online/role/lastSeen（在线者附 device/rtt）；访客不得看到成员在线信息
  res.json({ ok: true, tree, users: req.user.guest ? [] : bizWsApi.getTeam().users, textExts: [...textfiles.TEXT_EXTS] });
});

// 新建代码/论文文件
app.post('/api/file', auth.requireAuth, (req, res) => {
  const body = req.body || {};
  const rawRel = body.rel != null
    ? String(body.rel)
    : (body.dir != null && body.name != null ? `${String(body.dir).replace(/\/+$/, '')}/${String(body.name)}` : '');
  const safe = textfiles.safeCodeRel(rawRel);
  if (!safe) return res.status(400).json({ ok: false, msg: '文件名或路径不合法（仅支持文本/代码文件）' });
  const abs = path.join(config.WORKSPACE, safe);
  if (fs.existsSync(abs)) return res.status(409).json({ ok: false, msg: '文件已存在' });
  try {
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, textfiles.templateFor(safe), 'utf8');
  } catch (e) {
    return res.status(500).json({ ok: false, msg: `创建失败：${e.code || e.message}` });
  }
  audit.write({ action: 'file.create', nick: req.user.name, ip: auth.clientIp(req), detail: { rel: safe } });
  return res.json({ ok: true, rel: safe });
});

// 新建子目录（只允许 code/ 下）
app.post('/api/folder', auth.requireAuth, (req, res) => {
  const body = req.body || {};
  const raw = body.rel != null
    ? String(body.rel)
    : (body.dir != null && body.name != null ? `${String(body.dir).replace(/\/+$/, '')}/${String(body.name)}` : '');
  const safe = textfiles.safeCodeDir(raw);
  if (!safe) return res.status(400).json({ ok: false, msg: '文件夹名或路径不合法' });
  const abs = path.join(config.WORKSPACE, safe);
  if (fs.existsSync(abs)) return res.status(409).json({ ok: false, msg: '文件夹已存在' });
  try {
    fs.mkdirSync(abs, { recursive: false });
  } catch (e) {
    return res.status(500).json({ ok: false, msg: `创建失败：${e.code || e.message}` });
  }
  audit.write({ action: 'file.mkdir', nick: req.user.name, ip: auth.clientIp(req), detail: { rel: safe } });
  return res.json({ ok: true, rel: safe });
});

// 读取单文件（编辑器首帧 + 降级用）
app.get('/api/file', auth.requireAuth, (req, res) => {
  const safe = textfiles.safeReadRel(String(req.query.rel || ''));
  if (!safe) return res.status(400).json({ ok: false, msg: '非法路径' });
  const abs = path.join(config.WORKSPACE, safe);
  if (!fs.existsSync(abs)) return res.status(404).json({ ok: false, msg: '文件不存在' });
  let size = 0;
  try { size = fs.statSync(abs).size; } catch { /* ignore */ }
  if (size > textfiles.MAX_EDIT_BYTES) {
    return res.status(413).json({ ok: false, msg: '文件超过 2MB，暂不支持在线查看/编辑，请下载后本地处理', size });
  }
  return res.json({
    ok: true, rel: safe, size, readOnly: !safe.startsWith('code/'),
    content: fs.readFileSync(abs, 'utf8'),
  });
});

// 只读下载/预览：materials 下的赛题、材料（任意扩展名），也兼容 code/paper 文本件
app.get('/api/material', auth.requireAuth, (req, res) => {
  const rel = String(req.query.rel || '');
  const safe = textfiles.safeMaterialRel(rel) || textfiles.safeReadRel(rel);
  if (!safe) return res.status(400).json({ ok: false, msg: '非法路径' });
  const abs = path.join(config.WORKSPACE, safe);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
    return res.status(404).json({ ok: false, msg: '文件不存在' });
  }
  const name = path.basename(abs);
  res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(name)}`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  return res.sendFile(abs);
});

/* 路径与模板规则统一在 server/textfiles.js */

// 队员列表（只读，含在线状态与角色；管理操作走 WebSocket，操作者身份取自活跃连接）
app.get('/api/team', auth.requireAuth, (req, res) => {
  if (req.user.guest) return res.json({ ok: true, users: [] });
  return res.json({ ok: true, ...bizWsApi.getTeam() });
});

// 审计日志（P0）：仅 owner；?lines=200（上限 1000），倒序返回
app.get('/api/audit', auth.requireAuth, (req, res) => {
  if (!req.user || req.user.role !== 'owner') {
    return res.status(403).json({ ok: false, code: 'forbidden', msg: '仅队长可查看审计日志' });
  }
  const lines = Math.max(1, Math.min(1000, Number(req.query.lines) || 200));
  return res.json({ ok: true, lines: audit.read({ lines }) });
});

// 未命中的 /api/* 一律 JSON 404，避免被 SPA fallback 吞掉
app.use('/api', (req, res) => {
  res.status(404).json({ ok: false, msg: '接口不存在' });
});

/* ---------- 静态资源与 SPA 回退 ---------- */
// 即时 gzip（弱网/公网隧道下首屏 JS/CSS 体积降一个量级）+ 哈希资源长缓存
app.use(gzipStatic(config.WEB_DIST, {
  cacheControl: (req) => (/^\/assets\//.test(req.path)
    ? 'public, max-age=31536000, immutable'
    : 'public, max-age=3600'),
}));
app.use(express.static(config.WEB_DIST, {
  index: false,
  maxAge: '1h',
  setHeaders(res, filePath) {
    if (/[\\/]assets[\\/]/.test(filePath)) {
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    }
    if (/index\.html$/i.test(filePath)) {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    }
  },
}));

app.get('*', (req, res) => {
  if (req.path.startsWith('/api')) return res.status(404).json({ ok: false, msg: '接口不存在' });
  const idx = path.join(config.WEB_DIST, 'index.html');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  if (fs.existsSync(idx)) return res.sendFile(idx);
  return res.status(200).type('html').send(
    '<h3>工作台前端尚未构建</h3><p>在 web/ 目录执行 <code>npm run build</code>，或开发模式运行 <code>npm run dev</code>（Vite :5173）。</p>',
  );
});

/* ---------- 统一错误处理：客户端脏数据只回 4xx，服务端不崩 ---------- */
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  const status = err && (err.status || err.statusCode);
  if (status >= 400 && status < 500) {
    return res.status(status).json({ ok: false, msg: '请求格式错误' });
  }
  console.error('[http] 未捕获异常', req.method, req.originalUrl, err && err.stack ? err.stack : err);
  return res.status(500).json({ ok: false, msg: '服务器内部错误' });
});

/* ---------- WebSocket 升级路由 ---------- */
server.on('upgrade', (req, socket, head) => {
  let pathname = '/';
  try { pathname = new URL(req.url, 'http://localhost').pathname; } catch { /* ignore */ }
  const target = pathname === '/ws' ? bizWs : pathname === '/collab' ? collabWs : null;
  if (!target) { socket.destroy(); return; }
  target.handleUpgrade(req, socket, head, (ws) => target.emit('connection', ws, req));
});

/* ---------- 启动横幅 ---------- */
function printBanner() {
  console.log('');
  console.log('  ╔══════════════════════════════════════════╗');
  console.log('  ║   工作台 · 多人实时协作 · v' + config.VERSION.padEnd(23) + '║');
  console.log('  ╚══════════════════════════════════════════╝');
  console.log(`  模式     → ${config.MODE === 'wan' ? '公网（WAN）' : '局域网（LAN）'}`);
  if (config.PUBLIC_URL) console.log(`  公网地址 → ${config.PUBLIC_URL}`);
  config.LAN_URLS.forEach((u) => console.log(`  局域网   → ${u}`));
  console.log(`  本机     → ${config.LOCAL_URL}`);
  console.log(`  TLS      → ${tlsActive ? '已启用（HTTPS / WSS）' : '未启用（HTTP / WS，可配合隧道）'}`);
  console.log('');
  if (!process.env.MW_DEPLOY_ID) console.log(`  会话口令: ${config.SESSION_CODE}   （队友首次访问需输入；口令只用于换 token）`);
  console.log(`  Token    → 有效期 ${config.TOKEN_TTL_HOURS} 小时；密钥${config.SECRET_PERSIST ? '已持久化（重启后会话仍有效）' : '仅存内存（重启后需重新登录）'}`);
  console.log(`  分片上传 → 分片 ${config.CHUNK_MB}MB / 单文件上限 ${config.MAX_UPLOAD_MB}MB / 支持断点续传`);
  console.log(`  运行策略 → ${config.RUN_POLICY === 'owner' ? '仅队长可运行（owner）' : '全员可运行（all）'} / 超时 ${Math.round(config.RUN_TIMEOUT_MS / 1000)}s / 并发 ${config.RUN_CONCURRENCY}`);
  console.log(`  回收站   → ${config.TRASH_DIR}（保留 ${config.TRASH_DAYS} 天）`);
  console.log(`  审计日志 → ${audit.dir}（保留 ${config.AUDIT_KEEP_DAYS} 天，JSONL）`);
  console.log(`  共享目录 → ${config.SHARE_DIR}`);
  console.log(`  运行时   → ${config.RUNTIME_DIR}`);
  if (config.LEGACY_CODE_WS) console.log('  旧版兼容 → 已开启 ?code= WebSocket 鉴权（局域网模式）');
  if (config.CODE_WEAK) {
    console.log('');
    console.log(`  ⚠ 弱口令警告：${config.CODE_WEAK_REASON}，公网模式建议 ≥10 位随机口令（设置 MATHWORK_CODE / MW_CODE）`);
  }
  if (config.TLS_ERROR) console.log(`  ⚠ TLS 配置无效：${config.TLS_ERROR}`);
  console.log('');
  console.log('  按 Ctrl+C 停止服务。代码/文档实时落盘于 workspace/');
}

/* ---------- 监听与优雅退出 ---------- */
server.on('error', (e) => {
  if (e && e.code === 'EADDRINUSE') {
    console.error(`[启动失败] 端口 ${config.PORT} 已被占用（可设置 PORT 换端口）`);
    process.exit(1);
    return;
  }
  console.error('[server] 监听错误:', e && e.message ? e.message : e);
});

server.listen(config.PORT, config.HOST, () => {
  printBanner();
  // 服务启动后再注册自动快照定时器（按 workspace/.git/mw-config.json 的策略，未初始化时为空转）
  try { gitApi.start(); } catch (e) { console.warn('[git] 自动快照启动失败:', e && e.message ? e.message : e); }
  try { guestApi.start(); } catch (e) { console.warn('[guest] 访客轮询启动失败:', e && e.message ? e.message : e); }
});

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n  收到 ${signal}，正在停止服务…`);
  try { bizWsApi.stop(); } catch { /* ignore */ }
  try { runner.stop(); } catch { /* ignore */ }
  try { collabApi.stop(); } catch { /* ignore */ }
  try { if (shareApi && shareApi.trashApi) shareApi.trashApi.stop(); } catch { /* ignore */ }
  try { if (shareApi && shareApi.uploadApi) shareApi.uploadApi.stop(); } catch { /* ignore */ }
  try { gitApi.stop(); } catch { /* ignore */ }
  try { guestApi.stop(); } catch { /* ignore */ }
  try { audit.stop(); } catch { /* ignore */ }
  try {
    server.close(() => process.exit(0));
  } catch {
    process.exit(0);
  }
  setTimeout(() => process.exit(0), 1500).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
// 服务端不得因客户端脏数据/异步异常崩溃
process.on('uncaughtException', (e) => {
  console.error('[uncaughtException]', e && e.stack ? e.stack : e);
});
process.on('unhandledRejection', (e) => {
  console.error('[unhandledRejection]', e && e.stack ? e.stack : e);
});
