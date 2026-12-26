/**
 * auth.js —— token 鉴权 / 登录限流 / 旧口令兼容（v0.4.0）
 *
 * token 格式：base64url(JSON payload) + "." + base64url(HMAC-SHA256(secret, payload))
 * payload：{ v:1, n:'昵称', iat, exp, jti }
 * 传输：Authorization: Bearer / x-mw-token / ?token= / cookie mw_token（下载等不便带头的场景）
 * 校验：签名 timingSafeEqual + exp 检查 + 吊销名单（runtime/revoked.json）；昵称一律以 payload 为准。
 * 吊销：移除成员时 auth.revoke(name) 写入持久化名单，旧 token 立即 401 code='revoked'；
 *       队长重新邀请（team:add）时 unrevoke，恢复登录能力。
 * 旧兼容：MW_LEGACY_CODE_WS=1（局域网默认）时，仍接受 ?code= / x-mw-code / body.code 换临时身份。
 * 口令只用于换 token；token 状态只存吊销名单，不存会话表。
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const gueststore = require('./gueststore');
const guestpolicy = require('./guestpolicy');

const b64url = (buf) => Buffer.from(buf).toString('base64url');

module.exports = function createAuth({ config, store }) {
  const SECRET = Buffer.from(config.SECRET, 'hex');
  const TTL_MS = Math.round(config.TOKEN_TTL_HOURS * 3600 * 1000);
  const attempts = new Map(); // ip -> { times:number[], lockedUntil:number }

  /* ---------- token 吊销名单（P0：移除成员后旧 token 立即失效，持久化到 runtime/revoked.json） ---------- */
  const REVOKED_FILE = path.join(config.RUNTIME_DIR, 'revoked.json');
  const revoked = new Map(); // name -> { at, by }

  function loadRevoked() {
    try {
      if (!fs.existsSync(REVOKED_FILE)) return;
      const raw = JSON.parse(fs.readFileSync(REVOKED_FILE, 'utf8'));
      if (!raw || typeof raw !== 'object') return;
      // 契约格式 {"names":{昵称:{at,by}}}；同时兼容早期扁平 {昵称:{at,by}}
      const table = raw.names && typeof raw.names === 'object' ? raw.names : raw;
      for (const [name, v] of Object.entries(table)) {
        if (!name) continue;
        revoked.set(name, { at: (v && Number(v.at)) || 0, by: (v && v.by) || '' });
      }
    } catch (e) {
      console.error('[auth] revoked.json 读取失败（按空名单继续）:', e && e.message ? e.message : e);
    }
  }

  function saveRevoked() {
    try {
      fs.mkdirSync(config.RUNTIME_DIR, { recursive: true });
      const names = {};
      for (const [name, v] of revoked) names[name] = v;
      const tmp = `${REVOKED_FILE}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ names }), 'utf8');
      fs.renameSync(tmp, REVOKED_FILE);
    } catch (e) {
      console.error('[auth] revoked.json 写入失败:', e && e.message ? e.message : e);
    }
  }

  function isRevoked(name) {
    const n = safeName(name);
    return !!n && revoked.has(n);
  }

  /** 吊销昵称的全部 token（team:remove 调用）；幂等 */
  function revoke(name, by) {
    const n = safeName(name);
    if (!n) return false;
    if (revoked.has(n)) return true;
    revoked.set(n, { at: Date.now(), by: safeName(by) || '' });
    saveRevoked();
    return true;
  }

  /** 解除吊销（team:add 重新邀请）；返回是否确有记录被移除 */
  function unrevoke(name) {
    const n = safeName(name);
    if (!n || !revoked.has(n)) return false;
    revoked.delete(n);
    saveRevoked();
    return true;
  }

  function listRevoked() {
    return Array.from(revoked, ([name, v]) => ({ name, at: v.at, by: v.by }));
  }

  // 启动时载入持久化吊销名单（runtime/revoked.json）
  loadRevoked();

  /* ---------- 基础工具 ---------- */
  function safeEqualStr(a, b) {
    const ba = Buffer.from(String(a));
    const bb = Buffer.from(String(b));
    if (ba.length !== bb.length) return false;
    try { return crypto.timingSafeEqual(ba, bb); } catch { return false; }
  }

  /** 昵称清洗：去控制字符、去首尾空白、截断 20 字 */
  function safeName(raw) {
    return String(raw == null ? '' : raw)
      .replace(/[\x00-\x1f\x7f]/g, '')
      .trim()
      .slice(0, 20);
  }

  function codeMatches(code) {
    return typeof code === 'string' && code.trim() !== '' && safeEqualStr(code.trim(), config.SESSION_CODE);
  }

  function sign(body) {
    return crypto.createHmac('sha256', SECRET).update(body).digest('base64url');
  }

  /* ---------- token 签发 / 校验 ---------- */
  function issueToken(name, { invisible = false } = {}) {
    const now = Date.now();
    const payload = {
      v: 1,
      n: safeName(name),
      // 隐身属于单次登录，同名的其他设备不受影响。旧会话默认公开在线状态。
      ...(invisible ? { invisible: true } : {}),
      iat: now,
      exp: now + TTL_MS,
      jti: crypto.randomBytes(8).toString('hex'),
    };
    const body = b64url(JSON.stringify(payload));
    return { token: `${body}.${sign(body)}`, payload, expiresAt: payload.exp };
  }

  function verifyToken(token) {
    if (typeof token !== 'string' || !token) return { ok: false, reason: 'invalid' };
    const idx = token.indexOf('.');
    if (idx <= 0 || idx === token.length - 1) return { ok: false, reason: 'invalid' };
    const body = token.slice(0, idx);
    const sig = token.slice(idx + 1);
    // 先验签再解析，避免伪造 payload 被信任
    if (!safeEqualStr(sig, sign(body))) return { ok: false, reason: 'invalid' };
    let payload;
    try {
      payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    } catch {
      return { ok: false, reason: 'invalid' };
    }
    if (!payload || typeof payload !== 'object' || payload.v !== 1) return { ok: false, reason: 'invalid' };
    if (typeof payload.n !== 'string' || !payload.n) return { ok: false, reason: 'invalid' };
    if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) return { ok: false, reason: 'invalid' };
    if (payload.exp <= Date.now()) return { ok: false, reason: 'expired' };
    if (isRevoked(payload.n)) return { ok: false, reason: 'revoked' };
    return { ok: true, payload };
  }

  /* ---------- 用户查询 / 兜底建档 ---------- */
  function userOf(name) {
    const u = store.getUsers().find((x) => x.name === name);
    return u ? { name: u.name, color: u.color, role: u.role } : null;
  }
  /** token 有效但用户被移除过：自动补建（token 无状态，等价于旧版口令可重新登录） */
  function touchUser(name, invisible = false) {
    const n = safeName(name);
    if (!n) return null;
    const u = userOf(n);
    if (u) return u;
    const created = store.upsertUser(n, { invisible });
    return { name: created.name, color: created.color, role: created.role };
  }

  /* ---------- 访客（只读，不写成员库） ---------- */
  function guestUser(rid, name) {
    return { name: `访客·${name || '访客'}`, color: '#7f8c8d', role: 'guest', guest: true, guestId: rid };
  }

  /** 校验访客令牌：签名 + 决定文件必须为 approve（撤销/拒绝即时生效） */
  function verifyGuest(token) {
    const v = gueststore.verifyGuestToken(config.SECRET, token);
    if (!v.ok) return { ok: false, reason: 'invalid' };
    let decisions = {};
    try { decisions = gueststore.readDecisions(config.RUNTIME_DIR); } catch { /* ignore */ }
    const dec = decisions[v.rid];
    if (!dec || dec.action !== 'approve') return { ok: false, reason: 'guest-revoked' };
    let req = null;
    try { req = gueststore.findRequest(config.RUNTIME_DIR, v.rid); } catch { /* ignore */ }
    return { ok: true, rid: v.rid, name: req && req.name ? req.name : '访客' };
  }

  /* ---------- 凭据提取 ---------- */
  function parseCookies(req) {
    const out = {};
    const raw = req && req.headers ? req.headers.cookie : '';
    if (!raw || typeof raw !== 'string') return out;
    raw.split(';').forEach((part) => {
      const i = part.indexOf('=');
      if (i <= 0) return;
      const k = part.slice(0, i).trim();
      const v = part.slice(i + 1).trim();
      if (!k) return;
      try { out[decodeURIComponent(k)] = decodeURIComponent(v); } catch { out[k] = v; }
    });
    return out;
  }

  function extractToken(req) {
    if (!req) return '';
    const h = req.headers || {};
    const authHeader = h.authorization || h.Authorization;
    if (typeof authHeader === 'string') {
      const m = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
      if (m) return m[1].trim();
    }
    if (typeof h['x-mw-token'] === 'string' && h['x-mw-token']) return h['x-mw-token'].trim();
    const q = req.query || {};
    if (typeof q.token === 'string' && q.token) return q.token;
    const b = req.body || {};
    if (b && typeof b.token === 'string' && b.token) return b.token;
    const cookies = parseCookies(req);
    if (typeof cookies.mw_token === 'string' && cookies.mw_token) return cookies.mw_token;
    return '';
  }

  function extractCode(req) {
    if (!req) return '';
    const q = req.query || {};
    const b = req.body || {};
    const h = req.headers || {};
    const code = (typeof q.code === 'string' && q.code) ||
      (b && typeof b.code === 'string' && b.code) ||
      (typeof h['x-mw-code'] === 'string' && h['x-mw-code']) || '';
    return typeof code === 'string' ? code : '';
  }

  /* ---------- 登录限流（按 IP 的滑动窗口 + 锁定期） ---------- */
  function remainMs(ip) {
    const rec = attempts.get(ip);
    if (!rec) return 0;
    const now = Date.now();
    if (rec.lockedUntil && rec.lockedUntil > now) return rec.lockedUntil - now;
    if (rec.lockedUntil && rec.lockedUntil <= now) attempts.delete(ip); // 锁定到期即重置
    return 0;
  }

  const loginGuard = {
    check(ip) {
      const rem = remainMs(ip);
      return rem > 0
        ? { locked: true, retryAfter: Math.ceil(rem / 1000) }
        : { locked: false, retryAfter: 0 };
    },
    fail(ip) {
      const now = Date.now();
      let rec = attempts.get(ip);
      if (!rec) { rec = { times: [], lockedUntil: 0 }; attempts.set(ip, rec); }
      rec.times = (rec.times || []).filter((t) => now - t < config.LOGIN_WINDOW_MS);
      rec.times.push(now);
      if (rec.times.length >= config.LOGIN_MAX) {
        rec.lockedUntil = now + config.LOGIN_LOCK_MS;
        rec.times = [];
        return { locked: true, retryAfter: Math.ceil(config.LOGIN_LOCK_MS / 1000) };
      }
      return { locked: false, retryAfter: 0 };
    },
    success(ip) { attempts.delete(ip); },
    remainSec(ip) { return Math.ceil(remainMs(ip) / 1000); },
  };

  // 定期清理过期记录，避免长期运行内存增长
  const pruneTimer = setInterval(() => {
    const now = Date.now();
    for (const [ip, rec] of attempts) {
      const lockOver = !rec.lockedUntil || rec.lockedUntil <= now;
      const noRecent = !rec.times || rec.times.length === 0 ||
        now - rec.times[rec.times.length - 1] > config.LOGIN_WINDOW_MS;
      if (lockOver && noRecent) attempts.delete(ip);
    }
  }, 10 * 60 * 1000);
  if (pruneTimer.unref) pruneTimer.unref();

  /* ---------- 请求鉴权 ---------- */
  function authenticate(req) {
    const token = extractToken(req);
    if (token) {
      if (token.startsWith('g.')) {
        const g = verifyGuest(token);
        if (!g.ok) {
          if (g.reason === 'guest-revoked') {
            return { ok: false, reason: 'guest-revoked', code: 'guest-revoked', error: 'guest-revoked', msg: '访客资格已失效，请重新申请' };
          }
          return { ok: false, reason: 'invalid', code: 'unauthorized', error: 'unauthorized', msg: '访客凭据无效，请重新申请' };
        }
        return { ok: true, via: 'guest', user: guestUser(g.rid, g.name), payload: null };
      }
      const r = verifyToken(token);
      if (!r.ok) {
        const isRevokedName = r.reason === 'revoked';
        const code = isRevokedName ? 'revoked' : r.reason === 'expired' ? 'token_expired' : 'unauthorized';
        return {
          ok: false,
          reason: r.reason,
          code,
          error: code,
          msg: isRevokedName
            ? '账号已被移出队伍，请联系队长重新邀请'
            : r.reason === 'expired' ? '登录已过期，请重新登录' : '登录凭据无效，请重新登录',
        };
      }
      let user = null;
      try { user = touchUser(r.payload.n, r.payload.invisible === true); } catch { user = null; }
      if (!user) return { ok: false, reason: 'invalid', code: 'unauthorized', msg: '登录凭据无效，请重新登录' };
      return { ok: true, via: 'token', user, payload: r.payload };
    }
    // 旧兼容：仅当 MW_LEGACY_CODE_WS=1（局域网默认）才接受明文口令
    if (config.LEGACY_CODE_WS && codeMatches(extractCode(req))) {
      const nick = safeName(
        (req.query && req.query.nick) ||
        (req.body && req.body.nick) ||
        (req.headers && req.headers['x-mw-nick']) || '',
      );
      if (nick && isRevoked(nick)) {
        return { ok: false, reason: 'revoked', code: 'revoked', error: 'revoked', msg: '账号已被移出队伍，请联系队长重新邀请' };
      }
      const user = nick ? touchUser(nick) : { name: '', color: '#2980b9', role: 'member' };
      return { ok: true, via: 'legacy', user, payload: null };
    }
    return { ok: false, reason: 'none', code: 'unauthorized', error: 'unauthorized', msg: '未登录或登录已过期' };
  }

  /** Express 中间件：token（或局域网旧口令）鉴权失败一律 401 */
  function requireAuth(req, res, next) {
    const r = authenticate(req);
    if (!r.ok) {
      return res.status(401).json({ ok: false, code: r.code, error: r.code, msg: r.msg });
    }
    req.user = r.user;
    req.authVia = r.via;
    req.invisible = r.payload?.invisible === true;
    // 访客只读：显式 GET 白名单之外一律拒绝（写操作/隐藏页面）
    if (r.user.guest && !guestpolicy.isGuestHttpAllowed(req.method, req.path)) {
      return res.status(403).json({ ok: false, code: 'guest-readonly', error: 'guest-readonly', msg: '访客为只读模式' });
    }
    return next();
  }

  /**
   * WS 升级请求鉴权：/ws?token=...（或握手自动携带的 mw_token cookie），
   * 局域网模式兼容 /ws?code=...&nick=...
   * 浏览器 WebSocket 握手会自动带同源 cookie，作为 token 不便放 URL 时的兜底。
   */
  function verifyWs(url, req) {
    let token = url && url.searchParams ? (url.searchParams.get('token') || '') : '';
    if (!token && req && req.headers) {
      const h = req.headers;
      if (typeof h['x-mw-token'] === 'string' && h['x-mw-token']) token = h['x-mw-token'].trim();
      if (!token) {
        try { token = parseCookies(req).mw_token || ''; } catch { token = ''; }
      }
    }
    if (token) {
      if (token.startsWith('g.')) {
        const g = verifyGuest(token);
        if (!g.ok) return { ok: false, reason: g.reason };
        return { ok: true, via: 'guest', user: guestUser(g.rid, g.name), payload: null };
      }
      const r = verifyToken(token);
      if (!r.ok) return { ok: false, reason: r.reason };
      let user = null;
      try { user = touchUser(r.payload.n, r.payload.invisible === true); } catch { user = null; }
      if (!user) return { ok: false, reason: 'invalid' };
      return { ok: true, via: 'token', user, payload: r.payload };
    }
    const code = url && url.searchParams ? (url.searchParams.get('code') || '') : '';
    const nick = safeName(url && url.searchParams ? url.searchParams.get('nick') || '' : '');
    if (config.LEGACY_CODE_WS && codeMatches(code) && nick) {
      if (isRevoked(nick)) return { ok: false, reason: 'revoked' };
      let user = null;
      try { user = touchUser(nick); } catch { user = null; }
      if (user) return { ok: true, via: 'legacy', user, payload: null };
    }
    return { ok: false, reason: 'none' };
  }

  /* ---------- Cookie ---------- */
  function isSecure(req) {
    return !!(config.TLS ||
      /^https:\/\//i.test(config.PUBLIC_URL || '') ||
      (req && req.secure));
  }

  function appendCookie(res, value) {
    const prev = res.getHeader('Set-Cookie');
    res.setHeader('Set-Cookie', prev ? [].concat(prev, value) : value);
  }

  /** 登录成功下发 httpOnly cookie（浏览器直接下载文件时自动带凭据） */
  function setAuthCookie(res, token, req) {
    const maxAge = Math.max(1, Math.round(TTL_MS / 1000));
    const parts = [
      `mw_token=${encodeURIComponent(token)}`,
      'Path=/',
      'HttpOnly',
      'SameSite=Lax',
      `Max-Age=${maxAge}`,
    ];
    if (isSecure(req)) parts.push('Secure');
    appendCookie(res, parts.join('; '));
  }

  function clearAuthCookie(res) {
    appendCookie(res, 'mw_token=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
  }

  return {
    issueToken,
    verifyToken,
    authenticate,
    requireAuth,
    verifyWs,
    extractToken,
    extractCode,
    codeMatches,
    safeName,
    parseCookies,
    setAuthCookie,
    clearAuthCookie,
    loginGuard,
    revoke,
    unrevoke,
    isRevoked,
    listRevoked,
    revokedFile: REVOKED_FILE,
    clientIp: config.clientIp,
    legacyAllowed: config.LEGACY_CODE_WS,
    ttlMs: TTL_MS,
  };
};
