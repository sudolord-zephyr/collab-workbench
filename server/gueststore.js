/**
 * gueststore.js —— 访客模式文件契约（工作台子进程 / 管家共用纯函数）
 *
 * 三个文件，单写者约定：
 *   guest-requests.json   子进程写（申请）
 *   guest-decisions.json  管家写（通过/拒绝/撤销）
 *   guest-sessions.json   子进程写（在线状态/最近活动）
 *
 * 访客 id = 申请 id = `r_` + 32 位小写十六进制（128 bit）。
 * 访客令牌 = `g.<rid>.<base64url(HMAC-SHA256(secret, "guest:"+rid))>`。
 *
 * 保留规则（不破坏「手动撤销才失效」）：
 *   - 已通过（approve）的申请与决定永不自动裁剪；
 *   - 已拒绝/已撤销/已过期的条目保留 30 天（供管理页追溯），数量上限 500；
 *   - 待审批申请 24 小时未处理自动过期（在请求条目上写 expiredAt，子进程写）。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const VERSION = 1;
const REQ_FILE = 'guest-requests.json';
const DEC_FILE = 'guest-decisions.json';
const SES_FILE = 'guest-sessions.json';
const RID_RE = /^r_[0-9a-f]{32}$/;
const ACTIONS = new Set(['approve', 'reject', 'revoke']);
const PENDING_TTL_MS = 24 * 3600 * 1000;
const KEEP_DECIDED_MS = 30 * 24 * 3600 * 1000;
const KEEP_DECIDED_MAX = 500;

function fileOf(dir, name) {
  return path.join(dir, name);
}

/** 宽容读取；损坏文件改名留档并按默认值处理 */
function readJson(dir, name, fallback) {
  const p = fileOf(dir, name);
  let raw;
  try {
    if (!fs.existsSync(p)) return fallback;
    raw = fs.readFileSync(p, 'utf8').trim();
    if (!raw) return fallback;
  } catch {
    return fallback;
  }
  try {
    const o = JSON.parse(raw);
    if (!o || typeof o !== 'object' || o.version !== VERSION) return fallback;
    return o;
  } catch {
    try { fs.renameSync(p, `${p}.bad-${Date.now()}`); } catch { /* ignore */ }
    return fallback;
  }
}

function atomicWriteJson(abs, obj) {
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const tmp = `${abs}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(obj), 'utf8');
  try {
    fs.renameSync(tmp, abs);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
}

/* ---------------- 请求 ---------------- */

function readRequests(dir) {
  const o = readJson(dir, REQ_FILE, { version: VERSION, requests: [] });
  return Array.isArray(o.requests) ? o.requests.filter((r) => r && typeof r.id === 'string') : [];
}

function findRequest(dir, rid) {
  return readRequests(dir).find((r) => r.id === rid) || null;
}

function computeKeptRequests(requests, decisions, now) {
  const keepIds = new Set();
  const others = [];
  for (const r of requests) {
    const d = decisions[r.id];
    if (d && d.action === 'approve') { keepIds.add(r.id); continue; }
    if (d) {
      if (now - Number(d.at || 0) <= KEEP_DECIDED_MS) { keepIds.add(r.id); others.push(r); }
      continue;
    }
    if (r.expiredAt) {
      if (now - Number(r.expiredAt) <= KEEP_DECIDED_MS) { keepIds.add(r.id); others.push(r); }
      continue;
    }
    keepIds.add(r.id);
    others.push(r);
  }
  if (others.length > KEEP_DECIDED_MAX) {
    for (const r of others.slice(0, others.length - KEEP_DECIDED_MAX)) keepIds.delete(r.id);
  }
  return requests.filter((r) => keepIds.has(r.id));
}

/** 把超过 24 小时仍无决定的申请标记为过期；返回标记数量 */
function expirePending(dir, now = Date.now()) {
  const requests = readRequests(dir);
  const decisions = readDecisions(dir);
  let changed = 0;
  for (const r of requests) {
    if (decisions[r.id]) continue;
    if (r.expiredAt) continue;
    if (Number.isFinite(Number(r.createdAt)) && now - Number(r.createdAt) > PENDING_TTL_MS) {
      r.expiredAt = now;
      changed += 1;
    }
  }
  if (changed) atomicWriteJson(fileOf(dir, REQ_FILE), { version: VERSION, requests });
  return changed;
}

function pruneRequests(dir, now = Date.now()) {
  const requests = readRequests(dir);
  const decisions = readDecisions(dir);
  const kept = computeKeptRequests(requests, decisions, now);
  if (kept.length !== requests.length) {
    atomicWriteJson(fileOf(dir, REQ_FILE), { version: VERSION, requests: kept });
  }
  return kept.length;
}

function appendRequest(dir, req, now = Date.now()) {
  expirePending(dir, now);
  const requests = readRequests(dir);
  const decisions = readDecisions(dir);
  requests.push(req);
  const kept = computeKeptRequests(requests, decisions, now);
  atomicWriteJson(fileOf(dir, REQ_FILE), { version: VERSION, requests: kept });
}

/* ---------------- 决定（管家写） ---------------- */

function readDecisions(dir) {
  const o = readJson(dir, DEC_FILE, { version: VERSION, items: {} });
  const items = o.items && typeof o.items === 'object' ? o.items : {};
  const out = {};
  for (const [rid, d] of Object.entries(items)) {
    if (d && ACTIONS.has(d.action)) out[rid] = { action: d.action, at: Number(d.at) || 0 };
  }
  return out;
}

function pruneDecisions(dir, now = Date.now()) {
  const items = readDecisions(dir);
  const before = Object.keys(items).length;
  const keep = {};
  const others = [];
  for (const [rid, d] of Object.entries(items)) {
    if (d.action === 'approve') { keep[rid] = d; continue; }
    if (now - d.at <= KEEP_DECIDED_MS) { keep[rid] = d; others.push(rid); }
  }
  if (others.length > KEEP_DECIDED_MAX) {
    others.sort((a, b) => items[a].at - items[b].at);
    for (const rid of others.slice(0, others.length - KEEP_DECIDED_MAX)) delete keep[rid];
  }
  if (Object.keys(keep).length !== before) {
    atomicWriteJson(fileOf(dir, DEC_FILE), { version: VERSION, items: keep });
  }
  return Object.keys(keep).length;
}

function writeDecision(dir, rid, action, now = Date.now()) {
  if (!RID_RE.test(String(rid || ''))) throw new Error('invalid request id');
  if (!ACTIONS.has(action)) throw new Error('invalid action');
  const items = readDecisions(dir);
  items[rid] = { action, at: now };
  atomicWriteJson(fileOf(dir, DEC_FILE), { version: VERSION, items });
  pruneDecisions(dir, now);
}

/* ---------------- 会话（子进程写） ---------------- */

function readSessions(dir) {
  const o = readJson(dir, SES_FILE, { version: VERSION, items: {} });
  return o.items && typeof o.items === 'object' ? o.items : {};
}

function writeSessions(dir, items) {
  atomicWriteJson(fileOf(dir, SES_FILE), { version: VERSION, items: items || {} });
}

/* ---------------- 令牌 ---------------- */

function keyOf(secretHex) {
  const s = String(secretHex || '');
  return /^[0-9a-f]+$/i.test(s) && s.length % 2 === 0 ? Buffer.from(s, 'hex') : Buffer.from(s, 'utf8');
}

function signGuest(secretHex, rid) {
  return crypto.createHmac('sha256', keyOf(secretHex)).update('guest:' + rid).digest('base64url');
}

function guestToken(secretHex, rid) {
  if (!RID_RE.test(String(rid || ''))) throw new Error('invalid request id');
  return `g.${rid}.${signGuest(secretHex, rid)}`;
}

function parseGuestToken(token) {
  if (typeof token !== 'string' || !token.startsWith('g.')) return null;
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'g' || !RID_RE.test(parts[1]) || !parts[2]) return null;
  return parts[1];
}

function verifyGuestToken(secretHex, token) {
  const rid = parseGuestToken(token);
  if (!rid) return { ok: false, reason: 'malformed' };
  const sig = token.split('.')[2];
  const want = signGuest(secretHex, rid);
  const a = Buffer.from(sig);
  const b = Buffer.from(want);
  if (a.length !== b.length) return { ok: false, reason: 'bad-signature' };
  try {
    if (!crypto.timingSafeEqual(a, b)) return { ok: false, reason: 'bad-signature' };
  } catch {
    return { ok: false, reason: 'bad-signature' };
  }
  return { ok: true, rid };
}

module.exports = {
  VERSION,
  REQ_FILE,
  DEC_FILE,
  SES_FILE,
  RID_RE,
  ACTIONS,
  PENDING_TTL_MS,
  KEEP_DECIDED_MS,
  KEEP_DECIDED_MAX,
  readJson,
  atomicWriteJson,
  readRequests,
  findRequest,
  appendRequest,
  expirePending,
  pruneRequests,
  readDecisions,
  writeDecision,
  pruneDecisions,
  readSessions,
  writeSessions,
  guestToken,
  parseGuestToken,
  verifyGuestToken,
};
