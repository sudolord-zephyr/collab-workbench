/**
 * net.js —— 网络/鉴权相关 REST 接口 + 安全响应头（v0.4.0）
 *
 * 公开接口（无需 token）：
 *   GET  /healthz            隧道健康检查，纯文本 ok（不含版本/信息）
 *   GET  /api/server/info    服务器版本/模式/公网地址等（登录页用）
 *   POST /api/login          口令换 token（带 IP 登录限流）
 * 需要 token：
 *   POST /api/logout         清 cookie
 *   GET  /api/session        { ok, user, net }
 *   GET  /api/net/info       接入页信息（公网/局域网地址、SMB、上传限制等）
 */
const CSP_POLICY = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' 'unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self' ws: wss:",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'self'",
].join('; ');

/** 安全响应头中间件（所有响应，包括静态资源） */
function securityHeaders(config) {
  return function (req, res, next) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-XSS-Protection', '0');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    // API 响应含 token/会话信息，禁止缓存
    if (req.path && req.path.startsWith('/api/')) {
      res.setHeader('Cache-Control', 'no-store');
    }
    // 仅 HTTPS（含公网 https 隧道）下发 HSTS，避免纯 HTTP 局域网环境被浏览器强制跳转
    if (config.TLS || /^https:\/\//i.test(config.PUBLIC_URL || '')) {
      res.setHeader('Strict-Transport-Security', 'max-age=15552000');
    }
    if (config.CSP) res.setHeader('Content-Security-Policy', CSP_POLICY);
    next();
  };
}

function setupNet({ app, config, auth, store, audit, hostIps = [], startedAt }) {
  const START = startedAt || config.STARTED_AT;
  const FEATURES = ['token', 'ws-heartbeat', 'chunk-upload', 'trash', 'audit', 'run-policy', 'invisible-presence']
    .concat(config.GIT_ENABLED ? ['git'] : []);
  const auditWrite = (action, nick, ip, detail) => {
    try {
      if (audit && typeof audit.write === 'function') audit.write({ action, nick, ip, detail });
    } catch { /* 审计失败不影响登录 */ }
  };

  function lockedResponse(res, retryAfter) {
    const sec = Math.max(1, Math.round(retryAfter));
    return res.status(429)
      .set('Retry-After', String(sec))
      .json({ ok: false, msg: `尝试次数过多，请 ${sec} 秒后再试`, retryAfter: sec });
  }

  /* ---------- 公开接口 ---------- */
  app.get('/healthz', (req, res) => {
    res.type('text/plain').send('ok');
  });

  app.get('/api/server/info', (req, res) => {
    res.json({
      ok: true,
      version: config.VERSION,
      mode: config.MODE,
      publicUrl: config.PUBLIC_URL,
      ...(process.env.MW_DEPLOY_ID ? { deploymentId: process.env.MW_DEPLOY_ID } : {}),
      joinUrl: config.JOIN_URL,
      controlUrl: String(process.env.MW_CONTROL_URL || ''),
      tls: config.TLS,
      needsLogin: true,
      features: FEATURES,
      runPolicy: config.RUN_POLICY,
      runTimeoutMs: config.RUN_TIMEOUT_MS,
      trashDays: config.TRASH_DAYS,
      serverTime: Date.now(),
    });
  });

  // 登录：昵称 + 口令 → token（口令只用于换 token）
  app.post('/api/login', (req, res) => {
    const ip = auth.clientIp(req);
    const guard = auth.loginGuard.check(ip);
    if (guard.locked) {
      auditWrite('login.locked', '', ip, { retryAfter: guard.retryAfter });
      return lockedResponse(res, guard.retryAfter);
    }

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const { nick, code } = body;

    if (!auth.codeMatches(code)) {
      const r = auth.loginGuard.fail(ip);
      auditWrite('login.fail', auth.safeName(nick), ip, { reason: 'bad-code' });
      if (r.locked) {
        auditWrite('login.locked', auth.safeName(nick), ip, { retryAfter: r.retryAfter });
        return lockedResponse(res, r.retryAfter);
      }
      return res.status(401).json({ ok: false, msg: '口令错误' });
    }
    auth.loginGuard.success(ip);

    const name = auth.safeName(nick);
    if (!name) return res.status(400).json({ ok: false, msg: '昵称不能为空' });

    // P0：被队长移除的昵称不能再登录，直到队长重新邀请（team:add 自动 unrevoke）
    if (auth.isRevoked(name)) {
      auditWrite('login.fail', name, ip, { reason: 'revoked' });
      return res.status(401).json({ ok: false, error: 'revoked', code: 'revoked', msg: '账号已被移出队伍，请联系队长重新邀请' });
    }

    const invisible = body.invisible === true;
    const user = store.upsertUser(name, { invisible });
    const issued = auth.issueToken(name, { invisible });
    auth.setAuthCookie(res, issued.token, req);
    auditWrite('login.success', name, ip, { role: user.role });
    return res.json({
      ok: true,
      user: { name: user.name, color: user.color, role: user.role },
      invisible,
      token: issued.token,
      expiresAt: issued.expiresAt,
    });
  });

  /* ---------- 需要 token ---------- */
  app.post('/api/logout', (req, res) => {
    // token 无状态：这里只清浏览器 cookie，不维护黑名单
    auth.clearAuthCookie(res);
    res.json({ ok: true });
  });

  app.get('/api/session', auth.requireAuth, (req, res) => {
    res.json({
      ok: true,
      user: req.user,
      invisible: req.invisible,
      net: { mode: config.MODE, version: config.VERSION, publicUrl: config.PUBLIC_URL },
    });
  });

  app.get('/api/net/info', auth.requireAuth, (req, res) => {
    const lan = config.MODE === 'lan';
    const smbPaths = lan ? hostIps.map((ip) => `\\\\${ip}\\work`) : [];
    res.json({
      ok: true,
      version: config.VERSION,
      mode: config.MODE,
      publicUrl: config.PUBLIC_URL,
      joinUrl: config.JOIN_URL,
      lanUrls: config.LAN_URLS,
      port: config.PORT,
      tls: config.TLS,
      runPolicy: config.RUN_POLICY,
      runTimeoutMs: config.RUN_TIMEOUT_MS,
      trashDays: config.TRASH_DAYS,
      features: FEATURES,
      serverTime: Date.now(),
      uptimeSec: Math.max(0, Math.floor((Date.now() - START) / 1000)),
      share: {
        root: config.SHARE_DIR,
        smb: { enabled: lan && hostIps.length > 0, paths: smbPaths },
      },
      upload: {
        maxFileMb: config.MAX_UPLOAD_MB,
        chunkMb: config.CHUNK_MB,
        resumable: true,
      },
      limits: {
        maxWsPerIp: config.MAX_WS_PER_IP,
        loginLockedFor: auth.loginGuard.remainSec(auth.clientIp(req)),
      },
    });
  });

  return {};
}

module.exports = { securityHeaders, setupNet };
