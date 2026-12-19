/**
 * guest.js —— 工作台侧访客功能
 *
 *  - 公开接口：POST /api/guest/apply、GET /api/guest/status/:rid
 *  - 访客接口：GET /api/guest/me（requireAuth）
 *  - 会话在线状态（guest-sessions.json，子进程唯一写者）
 *  - 连接注册/踢出（业务 WS 与协同 WS 共用）
 *  - 2 秒轮询：待审批过期、撤销/拒绝后断开在线访客
 *
 * 访客令牌校验在 auth.js（shared gueststore）；这里不写成员库。
 */
'use strict';

const crypto = require('crypto');
const gs = require('./gueststore');

const NAME_MAX = 20;
const NOTE_MAX = 200;
const PENDING_MAX = 30;
const APPLY_WINDOW_MS = 10 * 60 * 1000;
const APPLY_MAX = 5;
const DEDUPE_MS = 60 * 1000;
const STATUS_RID = { windowMs: 60 * 1000, max: 120 };
const STATUS_IP = { windowMs: 60 * 1000, max: 240 };
const POLL_MS = 2000;
const TOUCH_THROTTLE_MS = 5000;

function cleanText(v) {
  return String(v == null ? '' : v)
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function charLen(s) {
  return Array.from(s).length;
}

module.exports = function createGuest({ app, config, auth, audit }) {
  const RT = config.RUNTIME_DIR;
  const SECRET = config.SECRET;
  const applyHits = new Map();
  const statusRidHits = new Map();
  const statusIpHits = new Map();
  const conns = new Map(); // rid -> Set<ws>
  const touched = new Map(); // rid -> last write ms
  const noticed = new Set(); // 已记审计的拒绝/撤销 rid
  let timer = null;

  const ipOf = (req) => {
    try { return auth.clientIp(req) || 'unknown'; } catch { return 'unknown'; }
  };
  const auditWrite = (action, nick, req, detail) => {
    try {
      if (audit && typeof audit.write === 'function') {
        audit.write({ action, nick, ip: req ? ipOf(req) : '', detail });
      }
    } catch { /* 审计失败不影响业务 */ }
  };

  function rate(map, key, { windowMs, max }, now) {
    const arr = (map.get(key) || []).filter((t) => now - t < windowMs);
    if (arr.length >= max) {
      map.set(key, arr);
      return { ok: false, retryAfter: Math.max(1, Math.ceil((windowMs - (now - arr[0])) / 1000)) };
    }
    arr.push(now);
    map.set(key, arr);
    return { ok: true };
  }

  function nameOf(rid) {
    try {
      const r = gs.findRequest(RT, rid);
      return r && r.name ? r.name : '访客';
    } catch { return '访客'; }
  }

  /* ---------------- 会话文件 ---------------- */

  function patchSession(rid, patch) {
    try {
      const items = gs.readSessions(RT);
      const cur = items[rid] || { createdAt: Date.now(), lastSeenAt: Date.now(), online: false };
      Object.assign(cur, patch);
      items[rid] = cur;
      gs.writeSessions(RT, items);
    } catch (e) {
      console.error('[guest] 写入会话状态失败:', e && e.message ? e.message : e);
    }
  }

  function registerConn(ws, rid, kind) {
    if (!rid) return;
    let set = conns.get(rid);
    if (!set) { set = new Set(); conns.set(rid, set); }
    set.add(ws);
    ws._guestKind = kind || 'ws';
    patchSession(rid, { online: true, lastSeenAt: Date.now() });
    try {
      auditWrite('guest.enter', `访客·${nameOf(rid)}`, null, { rid, kind: kind || 'ws' });
    } catch { /* ignore */ }
    ws.once('close', () => {
      const s = conns.get(rid);
      if (s) {
        s.delete(ws);
        if (!s.size) conns.delete(rid);
      }
      patchSession(rid, { online: conns.has(rid), lastSeenAt: Date.now() });
    });
  }

  function touch(rid) {
    if (!rid) return;
    const now = Date.now();
    if (now - (touched.get(rid) || 0) < TOUCH_THROTTLE_MS) return;
    touched.set(rid, now);
    patchSession(rid, { lastSeenAt: now });
  }

  function kick(rid, reason = 'guest-revoked') {
    const set = conns.get(rid);
    if (set) {
      for (const ws of Array.from(set)) {
        try { ws.close(4003, reason); } catch { /* ignore */ }
      }
      conns.delete(rid);
    }
    patchSession(rid, { online: false, revokedAt: Date.now(), lastSeenAt: Date.now() });
    try {
      auditWrite('guest.revoked', `访客·${nameOf(rid)}`, null, { rid });
    } catch { /* ignore */ }
  }

  /* ---------------- 定时轮询 ---------------- */

  function tick() {
    const now = Date.now();
    try { gs.expirePending(RT, now); } catch { /* ignore */ }
    let decisions = {};
    try { decisions = gs.readDecisions(RT); } catch { /* ignore */ }
    for (const rid of Array.from(conns.keys())) {
      const d = decisions[rid];
      if (!d || d.action !== 'approve') kick(rid, 'guest-revoked');
    }
    // 拒绝/撤销但没有在线连接时，也记一次"已生效"审计
    try {
      for (const [rid, d] of Object.entries(decisions)) {
        if (d.action !== 'approve' && !noticed.has(rid)) {
          noticed.add(rid);
        }
      }
    } catch { /* ignore */ }
    for (const [k, arr] of Array.from(applyHits)) {
      const kept = arr.filter((t) => now - t < APPLY_WINDOW_MS);
      if (kept.length) applyHits.set(k, kept); else applyHits.delete(k);
    }
    for (const [k, arr] of Array.from(statusRidHits)) {
      const kept = arr.filter((t) => now - t < STATUS_RID.windowMs);
      if (kept.length) statusRidHits.set(k, kept); else statusRidHits.delete(k);
    }
    for (const [k, arr] of Array.from(statusIpHits)) {
      const kept = arr.filter((t) => now - t < STATUS_IP.windowMs);
      if (kept.length) statusIpHits.set(k, kept); else statusIpHits.delete(k);
    }
  }

  function start() {
    if (timer) return;
    timer = setInterval(tick, POLL_MS);
    if (timer.unref) timer.unref();
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  /* ---------------- 公开路由 ---------------- */

  // 访客申请（无需登录）
  app.post('/api/guest/apply', (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const name = cleanText(body.name);
    const note = cleanText(body.note);
    if (!name) return res.status(400).json({ ok: false, msg: '请填写称呼' });
    if (charLen(name) > NAME_MAX) return res.status(400).json({ ok: false, msg: `称呼不能超过 ${NAME_MAX} 个字` });
    if (charLen(note) > NOTE_MAX) return res.status(400).json({ ok: false, msg: `来意不能超过 ${NOTE_MAX} 个字` });

    const ip = ipOf(req);
    const now = Date.now();
    try {
      gs.expirePending(RT, now);
      const requests = gs.readRequests(RT);
      const decisions = gs.readDecisions(RT);
      const pending = requests.filter((r) => !decisions[r.id] && !r.expiredAt && charLen(r.name || '') > 0);
      // 同一 IP + 称呼 60 秒内且仍待审批：返回原申请（不消耗申请次数）
      const dup = pending.find((r) => r.ip === ip && r.name === name && now - Number(r.createdAt || 0) < DEDUPE_MS);
      if (dup) return res.json({ ok: true, requestId: dup.id, deduped: true });

      const rl = rate(applyHits, ip, { windowMs: APPLY_WINDOW_MS, max: APPLY_MAX }, now);
      if (!rl.ok) {
        return res.status(429).json({ ok: false, msg: `申请过于频繁，请 ${rl.retryAfter} 秒后再试`, retryAfter: rl.retryAfter });
      }
      if (pending.length >= PENDING_MAX) {
        return res.status(429).json({ ok: false, msg: '待审批的访客申请过多，请稍后再试' });
      }
      const rid = `r_${crypto.randomBytes(16).toString('hex')}`;
      gs.appendRequest(RT, { id: rid, name, note, ip, createdAt: now }, now);
      auditWrite('guest.apply', `访客·${name}`, req, { rid });
      return res.json({ ok: true, requestId: rid });
    } catch (e) {
      console.error('[guest] apply fail', e && e.stack ? e.stack : e);
      return res.status(500).json({ ok: false, msg: '提交申请失败，请稍后再试' });
    }
  });

  // 申请状态（申请人浏览器用 rid 轮询；rid 为 128bit 随机）
  app.get('/api/guest/status/:rid', (req, res) => {
    const rid = String(req.params.rid || '');
    if (!gs.RID_RE.test(rid)) return res.status(404).json({ ok: false, msg: '申请不存在' });
    const ip = ipOf(req);
    const now = Date.now();
    const byRid = rate(statusRidHits, rid, STATUS_RID, now);
    if (!byRid.ok) {
      return res.status(429).json({ ok: false, msg: `查询过于频繁，请 ${byRid.retryAfter} 秒后再试`, retryAfter: byRid.retryAfter });
    }
    const byIp = rate(statusIpHits, ip, STATUS_IP, now);
    if (!byIp.ok) {
      return res.status(429).json({ ok: false, msg: `查询过于频繁，请 ${byIp.retryAfter} 秒后再试`, retryAfter: byIp.retryAfter });
    }
    try {
      const reqRec = gs.findRequest(RT, rid);
      if (!reqRec) return res.status(404).json({ ok: false, msg: '申请不存在' });
      const dec = gs.readDecisions(RT)[rid];
      if (dec && dec.action === 'approve') {
        const items = gs.readSessions(RT);
        if (!items[rid]) {
          patchSession(rid, { createdAt: now, lastSeenAt: now, online: false });
          auditWrite('guest.approved', `访客·${reqRec.name}`, null, { rid });
        }
        return res.json({ ok: true, status: 'approved', name: reqRec.name, token: gs.guestToken(SECRET, rid) });
      }
      if (dec && dec.action === 'reject') {
        if (!noticed.has(rid)) { noticed.add(rid); auditWrite('guest.rejected', `访客·${reqRec.name}`, null, { rid }); }
        return res.json({ ok: true, status: 'rejected', name: reqRec.name });
      }
      if (dec && dec.action === 'revoke') {
        if (!noticed.has(rid)) { noticed.add(rid); auditWrite('guest.revoked', `访客·${reqRec.name}`, null, { rid }); }
        return res.json({ ok: true, status: 'revoked', name: reqRec.name });
      }
      if (reqRec.expiredAt || (Number.isFinite(Number(reqRec.createdAt)) && now - Number(reqRec.createdAt) > gs.PENDING_TTL_MS)) {
        return res.json({ ok: true, status: 'expired', name: reqRec.name });
      }
      return res.json({ ok: true, status: 'pending', name: reqRec.name });
    } catch (e) {
      console.error('[guest] status fail', e && e.stack ? e.stack : e);
      return res.status(500).json({ ok: false, msg: '查询申请状态失败，请稍后再试' });
    }
  });

  // 访客身份自检（访客令牌走 auth.requireAuth）
  app.get('/api/guest/me', auth.requireAuth, (req, res) => {
    const u = req.user || {};
    if (u.guest) {
      const r = gs.findRequest(RT, u.guestId);
      return res.json({ ok: true, guest: true, name: r ? r.name : '', createdAt: r ? r.createdAt : 0 });
    }
    return res.json({ ok: true, guest: false, name: u.name || '', createdAt: 0 });
  });

  return {
    start,
    stop,
    kick,
    touch,
    registerConn,
    onlineCount: () => Array.from(conns.values()).filter((s) => s.size > 0).length,
    _tick: tick,
  };
};
