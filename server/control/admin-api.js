/**
 * admin-api.js —— 工作台管理端 HTTP API（仅绑定 127.0.0.1）
 *
 * 安全：
 *   - 管理口令：数据\control\admin-code.txt（首次随机生成）
 *   - 会话：HMAC 签名 cookie（HttpOnly / SameSite=Strict），默认 12 小时
 *   - 写操作校验 Origin 必须为管理页本机地址
 *   - 登录失败限流：单 IP 5 分钟内最多 8 次
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const express = require('express');
const multer = require('multer');
const serverSettings = require('./settings');
const archiveFolders = require('./archive-dir');
const syncScope = require('./sync-scope');
const cloudStore = require('./cloud-store');
const { createCloudSync } = require('./cloud-sync');

const COOKIE = 'mwadmin';
const SESSION_HOURS = 12;

function lanIpList() {
  try {
    const list = [];
    for (const entries of Object.values(os.networkInterfaces())) {
      for (const a of entries || []) {
        if (!a || a.family !== 'IPv4' || a.internal) continue;
        if (/^127\./.test(a.address) || /^169\.254\./.test(a.address)) continue;
        list.push(a.address);
      }
    }
    const score = (ip) => (/^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip) ? 0 : 1);
    list.sort((a, b) => score(a) - score(b));
    return Array.from(new Set(list));
  } catch {
    return [];
  }
}

function cloudflaredStatus(dataDir) {
  const candidates = [
    path.join(dataDir, 'control', 'bin', 'cloudflared.exe'),
    path.join(path.dirname(process.execPath), 'cloudflared.exe'),
    path.join(__dirname, '..', '..', 'tools', 'bin', 'cloudflared.exe'),
  ];
  for (const p of candidates) {
    try {
      if (fs.existsSync(p) && fs.statSync(p).isFile()) {
        return { present: true, path: p, size: fs.statSync(p).size };
      }
    } catch { /* ignore */ }
  }
  return { present: false };
}

function ensureAdminCode(dataDir) {
  const dir = path.join(dataDir, 'control');
  const file = path.join(dir, 'admin-code.txt');
  fs.mkdirSync(dir, { recursive: true });
  if (fs.existsSync(file)) {
    const code = fs.readFileSync(file, 'utf8').trim();
    if (code) return code;
  }
  const code = String(Math.floor(100000 + Math.random() * 900000));
  fs.writeFileSync(file, code, 'utf8');
  return code;
}

function loadSecret(dataDir) {
  const file = path.join(dataDir, 'control', 'control-secret.json');
  try {
    if (fs.existsSync(file)) {
      const j = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (j && /^[0-9a-f]{64}$/i.test(j.secret || '')) return j.secret;
    }
  } catch { /* ignore */ }
  const secret = crypto.randomBytes(32).toString('hex');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ secret, createdAt: Date.now() }, null, 2), 'utf8');
  return secret;
}

function parseCookies(header) {
  const out = {};
  String(header || '').split(';').forEach((part) => {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  });
  return out;
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  try { return crypto.timingSafeEqual(ba, bb); } catch { return false; }
}

function createAdminApi({ hub, dataDir, controlPort, version }) {
  let adminCode = ensureAdminCode(dataDir);
  const secret = loadSecret(dataDir);
  const adminCodeFile = path.join(dataDir, 'control', 'admin-code.txt');
  const attempts = new Map();
  const cloudSync = createCloudSync({ hub, dataDir });
  // 赛题/材料上传：内存暂存，随后由 hub.saveMaterials 写入 workspace\materials
  const memUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 64 * 1024 * 1024 } });
  // controlPort 在监听前无法确定（8080 被占会顺延），因此允许传函数延迟取值
  const portNow = () => {
    const p = typeof controlPort === 'function' ? Number(controlPort()) : Number(controlPort);
    return Number.isFinite(p) && p > 0 ? p : 0;
  };

  const sign = (exp) => crypto.createHmac('sha256', secret).update(String(exp)).digest('base64url');
  function issueToken() {
    const exp = Date.now() + SESSION_HOURS * 3600 * 1000;
    return `${exp}.${sign(exp)}`;
  }
  function verifyToken(token) {
    if (!token || typeof token !== 'string') return false;
    const [expStr, sig] = token.split('.');
    const exp = Number(expStr);
    if (!Number.isFinite(exp) || exp < Date.now() || !sig) return false;
    return safeEqual(sig, sign(exp));
  }

  function requireAdmin(req, res, next) {
    const cookies = parseCookies(req.headers.cookie);
    if (!verifyToken(cookies[COOKIE])) {
      return res.status(401).json({ ok: false, msg: '管理会话已失效，请重新登录', code: 'auth_required' });
    }
    // 写操作同源校验（端口可能因 8080 被占而顺延，按实际端口 + Host 双重匹配）
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const origin = req.headers.origin;
      if (origin) {
        const p = portNow();
        const host = String(req.headers.host || '');
        const allowed = new Set([
          `http://127.0.0.1:${p}`,
          `http://localhost:${p}`,
        ]);
        if (host) allowed.add(`http://${host}`);
        if (!allowed.has(origin)) {
          return res.status(403).json({ ok: false, msg: '来源不被允许', code: 'bad_origin' });
        }
      }
    }
    req.admin = true;
    next();
  }

  const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

  const router = express.Router();
  require('./cloud-deploy').mount(router, requireAdmin, { hub, dataDir });

  /* ---------------- 探活（不需要登录） ---------------- */
  router.get('/ping', (req, res) => {
    res.json({ ok: true, app: '工作台', version, needsLogin: true, controlPort: portNow() });
  });

  /* ---------------- 登录 ---------------- */
  router.post('/login', (req, res) => {
    const ip = String(req.socket && req.socket.remoteAddress || '').replace(/^::ffff:/, '');
    const now = Date.now();
    const rec = attempts.get(ip);
    if (rec && rec.resetAt > now && rec.count >= 8) {
      const sec = Math.ceil((rec.resetAt - now) / 1000);
      return res.status(429).json({ ok: false, msg: `尝试次数过多，请 ${sec} 秒后再试`, retryAfter: sec });
    }
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    if (!safeEqual(body.code || '', adminCode)) {
      const cur = attempts.get(ip);
      if (cur && cur.resetAt > now) cur.count += 1;
      else attempts.set(ip, { count: 1, resetAt: now + 5 * 60 * 1000 });
      return res.status(401).json({ ok: false, msg: '管理口令错误' });
    }
    const token = issueToken();
    res.setHeader('Set-Cookie', `${COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_HOURS * 3600}`);
    return res.json({ ok: true, adminCodeFile });
  });

  router.post('/logout', requireAdmin, (req, res) => {
    res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`);
    res.json({ ok: true });
  });

  /* ---------------- 状态 ---------------- */
  router.get('/state', requireAdmin, (req, res) => {
    res.json({ ok: true, version, controlPort: portNow(), adminCodeFile, ...hub.state() });
  });

  /* ---------------- 配置服务器（全局默认参数 / 管理口令） ---------------- */
  router.get('/settings', requireAdmin, (req, res) => {
    const st = hub.state();
    const running = st.workspaces.filter((w) => w.status === 'running').length;
    res.json({
      ok: true,
      info: {
        version,
        controlPort: portNow(),
        adminCodeFile,
        dataDir,
        root: hub.root,
        archiveDir: hub.archiveDir,
        defaultArchiveDir: hub.defaultArchiveDir,
        archiveFree: st.archiveFree,
        competitionRoot: hub.competitionRoot,
        rootFallback: !!st.rootFallback,
        node: process.version,
        platform: process.platform,
        pid: process.pid,
        uptimeSec: Math.round(process.uptime()),
        lanIps: lanIpList(),
        cloudflared: cloudflaredStatus(dataDir),
        workspaces: st.workspaces.length,
        archived: st.archived.length,
        running,
      },
      settings: hub.getServerSettings(),
      defaults: serverSettings.defaults(),
      ranges: serverSettings.ranges(),
    });
  });

  router.post('/settings/archive/browse', requireAdmin, ah(async (req, res) => {
    try {
      const listing = await archiveFolders.browse(req.body?.dir);
      res.json({ ok: true, ...listing });
    } catch (e) {
      res.status(400).json({ ok: false, msg: e.message });
    }
  }));

  router.post('/settings/archive', requireAdmin, (req, res) => {
    try {
      const result = hub.setArchiveDir(req.body?.archiveDir);
      res.json({ ok: true, ...result });
    } catch (e) {
      res.status(400).json({ ok: false, msg: e.message });
    }
  });

  router.post('/settings', requireAdmin, (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const input = body.settings && typeof body.settings === 'object' ? body.settings : body;
    let next;
    try {
      next = hub.updateServerSettings(input);
    } catch (e) {
      return res.status(400).json({ ok: false, msg: e && e.message ? e.message : '设置无效' });
    }
    const st = hub.state();
    return res.json({
      ok: true,
      settings: next,
      running: st.workspaces.filter((w) => w.status === 'running').length,
      msg: '已保存；重启工作台后生效',
    });
  });

  router.post('/admin-code', requireAdmin, (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const code = String(body.code == null ? '' : body.code).trim();
    if (!/^[\x21-\x7e]{4,64}$/.test(code)) {
      return res.status(400).json({ ok: false, msg: '管理口令需为 4~64 位字母/数字/符号，且不能包含空格' });
    }
    try {
      fs.mkdirSync(path.dirname(adminCodeFile), { recursive: true });
      fs.writeFileSync(adminCodeFile, code, 'utf8');
    } catch (e) {
      return res.status(500).json({ ok: false, msg: `保存管理口令失败：${e.code || e.message}` });
    }
    adminCode = code;
    return res.json({ ok: true, changed: true, adminCodeFile });
  });

  /* ---------------- 云服务器 / 云同步 ---------------- */
  router.get('/cloud', requireAdmin, (req, res) => {
    res.json({ ok: true, config: cloudStore.mask(hub.getCloudConfig()), status: cloudSync.getStatus() });
  });

  router.post('/cloud', requireAdmin, (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const input = body.cloud && typeof body.cloud === 'object' ? body.cloud : body;
    try {
      const next = hub.updateCloudConfig(input);
      res.json({ ok: true, config: cloudStore.mask(next), status: cloudSync.getStatus() });
    } catch (e) {
      res.status(400).json({ ok: false, msg: e.message || '云服务器配置无效' });
    }
  });

  router.post('/cloud/test', requireAdmin, ah(async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const input = body.cloud && typeof body.cloud === 'object' ? body.cloud : null;
    try {
      const r = await cloudSync.testConnection(input);
      res.json(r);
    } catch (e) {
      res.status(400).json({ ok: false, msg: e.message || '连接测试失败' });
    }
  }));

  router.get('/cloud/review/:id', requireAdmin, (req, res) => {
    const review = cloudSync.getReview(req.params.id);
    if (!review) return res.status(409).json({ ok: false, msg: '删除清单已变化，请刷新状态后重试' });
    res.json({ ok: true, ...review });
  });

  router.post('/cloud/sync', requireAdmin, ah(async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const config = body.cloud && typeof body.cloud === 'object' ? body.cloud : null;
    try {
      const r = cloudSync.startSync({ force: !!body.force, reviewId: body.reviewId, config });
      res.json({ ok: true, ...r, status: cloudSync.getStatus() });
    } catch (e) {
      res.status(e && e.code === 'sync_busy' ? 409 : 400).json({ ok: false, msg: e.message || '无法启动同步', code: e && e.code ? e.code : '' });
    }
  }));

  router.get('/cloud/status', requireAdmin, (req, res) => {
    res.json({ ok: true, config: cloudStore.mask(hub.getCloudConfig()), status: cloudSync.getStatus() });
  });

  /* ---------------- 访客（只读旁观）管理 ---------------- */
  router.get('/workspaces/:id/guests', requireAdmin, (req, res) => {
    res.json(hub.guestAdmin(req.params.id));
  });

  router.post('/workspaces/:id/guests/decision', requireAdmin, ah(async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    res.json(hub.decideGuest(req.params.id, body.requestId, body.action));
  }));

  /* ---------------- 工作台操作 ---------------- */
  router.post('/workspaces', requireAdmin, ah(async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const created = await hub.create({ name: body.name, mode: body.mode, code: body.code, competition: !!body.competition });
    res.json({ ok: true, ...created });
  }));

  // 上传赛题/材料到比赛型工作台的 workspace\materials（multipart 字段名：files）
  router.post('/workspaces/:id/materials', requireAdmin, memUpload.array('files', 30), (req, res) => {
    const r = hub.saveMaterials(req.params.id, req.files);
    res.json({ ok: true, ...r });
  });

  router.post('/workspaces/adopt', requireAdmin, (req, res) => {
    const r = hub.adoptExisting();
    res.json({ ok: true, ...r });
  });

  router.post('/workspaces/:id/start', requireAdmin, ah(async (req, res) => {
    const r = await hub.start(req.params.id);
    res.json({ ok: true, ...r });
  }));

  router.post('/workspaces/:id/stop', requireAdmin, ah(async (req, res) => {
    const r = await hub.stop(req.params.id);
    res.json({ ok: true, ...r });
  }));

  router.post('/workspaces/:id/mode', requireAdmin, ah(async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const r = await hub.setMode(req.params.id, body.mode);
    res.json({ ok: true, ...r });
  }));

  router.post('/workspaces/:id/rename', requireAdmin, ah(async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const r = await hub.rename(req.params.id, body.name);
    res.json({ ok: true, ...r });
  }));

  router.post('/workspaces/:id/archive', requireAdmin, ah(async (req, res) => {
    const r = await hub.archive(req.params.id, req.body?.archiveDir);
    res.json({ ok: true, ...r });
  }));

  router.post('/workspaces/:id/forget', requireAdmin, (req, res) => {
    const r = hub.forget(req.params.id);
    res.json({ ok: true, ...r });
  });

  router.get('/workspaces/:id/logs', requireAdmin, (req, res) => {
    const type = String(req.query.type || 'server');
    const tail = Number(req.query.tail) || 200;
    const r = hub.logs(req.params.id, type === 'tunnel' ? 'tunnel' : 'server', tail);
    res.json({ ok: true, ...r });
  });

  router.post('/open-folder', requireAdmin, (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const r = hub.openFolder(body.id, body.which === 'root' ? 'root' : 'workspace');
    res.json({ ok: true, ...r });
  });

  /* ---------------- 云同步（云端文件接口；只经 SSH 隧道/本机访问） ---------------- */
  router.get('/sync/manifest', requireAdmin, ah(async (req, res) => {
    const r = await syncScope.scan(hub.root);
    res.json({ ok: true, root: hub.root, generatedAt: new Date().toISOString(), files: r.files, skipped: r.skipped });
  }));

  router.get('/sync/file', requireAdmin, (req, res) => {
    const hit = syncScope.resolveInside(hub.root, String(req.query.path || ''));
    if (!hit) return res.status(400).json({ ok: false, msg: '同步路径非法或不在同步范围内' });
    let st;
    try { st = fs.statSync(hit.abs); } catch { return res.status(404).json({ ok: false, msg: '文件不存在' }); }
    if (!st.isFile()) return res.status(400).json({ ok: false, msg: '不是普通文件' });
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Length', String(st.size));
    res.setHeader('X-Sync-Mtime', String(Math.round(st.mtimeMs)));
    const stream = fs.createReadStream(hit.abs);
    stream.on('error', () => { try { res.destroy(); } catch { /* ignore */ } });
    stream.pipe(res);
  });

  router.put('/sync/file', requireAdmin, (req, res) => {
    const hit = syncScope.resolveInside(hub.root, String(req.query.path || ''));
    if (!hit) {
      req.resume();
      return res.status(400).json({ ok: false, msg: '同步路径非法或不在同步范围内' });
    }
    const dir = path.dirname(hit.abs);
    const tmp = path.join(dir, `.workbench-sync-tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`);
    let finished = false;
    let size = 0;
    const hash = crypto.createHash('sha256');
    let ws;
    const fail = (status, msg) => {
      if (finished) return;
      finished = true;
      try { ws && ws.destroy(); } catch { /* ignore */ }
      try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
      if (!res.headersSent) res.status(status).json({ ok: false, msg });
    };
    try {
      fs.mkdirSync(dir, { recursive: true });
      ws = fs.createWriteStream(tmp);
    } catch (e) {
      return res.status(500).json({ ok: false, msg: `无法创建目标文件：${e.message}` });
    }
    req.on('data', (c) => { size += c.length; hash.update(c); });
    req.on('aborted', () => fail(499, '上传中断'));
    req.on('error', (e) => fail(500, `上传失败：${e.message || e}`));
    ws.on('error', (e) => fail(500, `写入失败：${e.message || e}`));
    ws.on('finish', () => {
      if (finished) return;
      try {
        fs.renameSync(tmp, hit.abs);
        const mt = Number(req.headers['x-sync-mtime']);
        if (Number.isFinite(mt) && mt > 0) {
          try { const d = new Date(mt); fs.utimesSync(hit.abs, d, d); } catch { /* ignore */ }
        }
        finished = true;
        res.json({ ok: true, path: hit.rel, size, sha256: hash.digest('hex') });
      } catch (e) {
        fail(500, `写入失败：${e.message || e}`);
      }
    });
    req.pipe(ws);
  });

  router.post('/sync/delete', requireAdmin, (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const hit = syncScope.resolveInside(hub.root, String(body.path || ''));
    if (!hit) return res.status(400).json({ ok: false, msg: '同步路径非法或不在同步范围内' });
    try {
      fs.rmSync(hit.abs, { force: true });
    } catch (e) {
      return res.status(500).json({ ok: false, msg: `删除失败：${e.code || e.message}` });
    }
    return res.json({ ok: true, path: hit.rel });
  });

  return { router, adminCode, adminCodeFile };
}

module.exports = { createAdminApi, ensureAdminCode, COOKIE };
