/**
 * session.ts —— 会话持久化（token / 用户 / 网络缓存）与带鉴权的请求封装
 *
 * v0.4.0 起：登录成功服务端下发 token，本地保存
 *   mw_token   会话 token（Bearer）
 *   mw_user    用户 JSON（name / color / role）
 *   mw_expires token 过期时间戳（毫秒）
 *   mw_net     最近一次网络信息缓存（接入页离线也能看）
 * 兼容旧键 mw_nick / mw_color / mw_code：旧服务端（登录响应无 token）进入 legacy 模式，
 * 仍用 ?code= 旧协议，功能不中断。
 */

export type AuthMode = 'token' | 'legacy';

export interface SessionUser {
  name: string;
  color: string;
  role: string;
}

export interface Session {
  mode: AuthMode;
  token: string;
  user: SessionUser;
  expiresAt: number;
  /** 仅 legacy 模式使用（旧服务端 ?code= 鉴权） */
  code: string;
}

export interface LoginResult {
  user: SessionUser;
  token: string;
  expiresAt: number;
  code: string;
}

export interface AuthInfo {
  token: string;
  code: string;
  nick: string;
}

/** 会话失效（token 过期 / 401）时派发的 window 事件 */
export const MW_SESSION_EXPIRED = 'mw:session-expired';
export const DEF_COLOR = '#2980b9';
export const GUEST_COLOR = '#7f8c8d';

const K_TOKEN = 'mw_token';
const K_USER = 'mw_user';
const K_EXPIRES = 'mw_expires';
const K_CODE = 'mw_code'; // 旧键
const K_NICK = 'mw_nick'; // 旧键
const K_COLOR = 'mw_color'; // 旧键
export const K_NET = 'mw_net';
const K_GUEST_SESSION = 'mw_guest_session';
const K_GUEST_PENDING = 'mw_guest_pending';

const ls = (k: string): string => {
  try { return localStorage.getItem(k) || ''; } catch { return ''; }
};
const lsSet = (k: string, v: string): void => {
  try { localStorage.setItem(k, v); } catch { /* 隐私模式忽略 */ }
};
const lsDel = (k: string): void => {
  try { localStorage.removeItem(k); } catch { /* noop */ }
};

export function normUser(u: any): SessionUser {
  return {
    name: String(u?.name ?? u?.nick ?? '').trim(),
    color: String(u?.color || DEF_COLOR),
    role: u?.role === 'owner' ? 'owner' : 'member',
  };
}

/* ---------- 访客（独立存储，不影响成员会话） ---------- */

export interface GuestSession {
  token: string;
  rid: string;
  name: string;
  createdAt: number;
}

export interface GuestPending {
  rid: string;
  name: string;
  note: string;
  createdAt: number;
}

/** 当前页面是否是访客入口（/guest 或 /guest/...） */
export function isGuestPath(): boolean {
  try {
    return typeof location !== 'undefined' && /^\/guest(\/|$)/.test(location.pathname);
  } catch {
    return false;
  }
}

export function getGuestSession(): GuestSession | null {
  const raw = ls(K_GUEST_SESSION);
  if (!raw) return null;
  try {
    const o = JSON.parse(raw);
    if (o && typeof o.token === 'string' && o.token && typeof o.rid === 'string' && o.rid) {
      return {
        token: o.token,
        rid: o.rid,
        name: String(o.name || '访客'),
        createdAt: Number(o.createdAt) || 0,
      };
    }
  } catch { /* 损坏按无会话处理 */ }
  return null;
}

export function setGuestSession(input: { token: string; rid: string; name: string; createdAt?: number }): GuestSession {
  const g: GuestSession = {
    token: String(input.token || ''),
    rid: String(input.rid || ''),
    name: String(input.name || '访客'),
    createdAt: Number(input.createdAt) || Date.now(),
  };
  lsSet(K_GUEST_SESSION, JSON.stringify(g));
  return g;
}

export function clearGuestSession(): void {
  lsDel(K_GUEST_SESSION);
}

export function getGuestPending(): GuestPending | null {
  const raw = ls(K_GUEST_PENDING);
  if (!raw) return null;
  try {
    const o = JSON.parse(raw);
    if (o && typeof o.rid === 'string' && o.rid) {
      return {
        rid: o.rid,
        name: String(o.name || ''),
        note: String(o.note || ''),
        createdAt: Number(o.createdAt) || 0,
      };
    }
  } catch { /* ignore */ }
  return null;
}

export function setGuestPending(input: GuestPending): GuestPending {
  const p: GuestPending = {
    rid: String(input.rid || ''),
    name: String(input.name || ''),
    note: String(input.note || ''),
    createdAt: Number(input.createdAt) || Date.now(),
  };
  lsSet(K_GUEST_PENDING, JSON.stringify(p));
  return p;
}

export function clearGuestPending(): void {
  lsDel(K_GUEST_PENDING);
}

/** 读取本地会话；过期或信息不全返回 null（触发重新登录） */
export function getSession(now = Date.now()): Session | null {
  // 访客入口：使用独立访客会话（不清/不覆盖成员会话）
  if (isGuestPath()) {
    const g = getGuestSession();
    if (g) {
      return {
        mode: 'token',
        token: g.token,
        user: { name: `访客·${g.name}`, color: GUEST_COLOR, role: 'guest' },
        expiresAt: 0,
        code: '',
      };
    }
  }
  const token = ls(K_TOKEN);
  let user: SessionUser | null = null;

  const raw = ls(K_USER);
  if (raw) {
    try {
      const o = JSON.parse(raw);
      if (o && (o.name || o.nick)) user = normUser(o);
    } catch { /* 损坏则忽略 */ }
  }
  if (!user) {
    const n = ls(K_NICK); // 旧键兼容
    if (n) user = { name: n, color: ls(K_COLOR) || DEF_COLOR, role: 'member' };
  }
  if (!user || !user.name) return null;

  const code = ls(K_CODE);
  const expiresAt = Number(ls(K_EXPIRES)) || 0;

  if (token) {
    // 提前 30 秒视为过期，避免恰好在边界上被服务端拒绝
    if (expiresAt && expiresAt <= now + 30_000) return null;
    return { mode: 'token', token, user, expiresAt, code: '' };
  }
  if (!code) return null; // 旧协议必须有口令
  return { mode: 'legacy', token: '', user, expiresAt: 0, code };
}

/** 写入会话；无 token 时按旧协议（legacy）落盘口令，保证旧服务端可用 */
export function setSession(input: { token?: string; user: SessionUser; expiresAt?: number; code?: string }): Session {
  const user = normUser(input.user);
  if (!user.name) throw new Error('昵称为空');
  lsSet(K_USER, JSON.stringify(user));
  lsSet(K_NICK, user.name); // 双写旧键，旧版本页面/兼容读取一致
  lsSet(K_COLOR, user.color);

  const token = String(input.token || '');
  if (token) {
    lsSet(K_TOKEN, token);
    lsSet(K_EXPIRES, String(Number(input.expiresAt) || 0));
    lsDel(K_CODE); // token 模式不再保留口令
    return { mode: 'token', token, user, expiresAt: Number(input.expiresAt) || 0, code: '' };
  }

  const code = String(input.code || '');
  if (code) lsSet(K_CODE, code);
  lsDel(K_TOKEN);
  lsDel(K_EXPIRES);
  return { mode: 'legacy', token: '', user, expiresAt: 0, code };
}

/** 清理会话。purgeIdentity=true 时连昵称/颜色/口令一起清（被移出队伍时使用） */
export function clearSession(purgeIdentity = false): void {
  lsDel(K_TOKEN);
  lsDel(K_EXPIRES);
  lsDel(K_USER);
  if (purgeIdentity) {
    lsDel(K_NICK);
    lsDel(K_COLOR);
    lsDel(K_CODE);
  }
}

export function updateSessionUser(user: SessionUser): void {
  if (isGuestPath()) return;
  const s = getSession();
  if (!s) return;
  const u = normUser(user);
  lsSet(K_USER, JSON.stringify(u));
  lsSet(K_NICK, u.name);
  lsSet(K_COLOR, u.color);
}

export function getToken(): string {
  const s = getSession();
  return s ? s.token : '';
}

export function isTokenMode(): boolean {
  return !!getToken();
}

/** 把会话规整成 WebSocket 连接所需的鉴权信息 */
export function authOf(session: Session | null): AuthInfo {
  if (!session) return { token: '', code: '', nick: '' };
  return { token: session.token, code: session.code, nick: session.user.name };
}

/** 给 URL 追加鉴权查询串：token 模式带 token，legacy 模式带 code（下载/上传等不便带头的场景） */
export function withAuthQuery(path: string, params?: Record<string, string | number | boolean | undefined>): string {
  const p = new URLSearchParams();
  const s = getSession();
  if (s?.mode === 'token') p.set('token', s.token);
  else if (s?.mode === 'legacy') {
    p.set('code', s.code);
    p.set('nick', s.user.name);
  }
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      if (v === undefined || v === null || v === false) continue;
      p.set(k, String(v));
    }
  }
  const q = p.toString();
  if (!q) return path;
  return `${path}${path.includes('?') ? '&' : '?'}${q}`;
}

/** legacy 模式下给普通请求 URL 补 code（token 模式靠 Authorization 头，无需处理） */
export function withLegacyAuth(path: string): string {
  const s = getSession();
  if (s?.mode !== 'legacy') return path;
  return withAuthQuery(path);
}

export class ApiError extends Error {
  readonly status: number;
  readonly body: any;
  constructor(status: number, message: string, body: any = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.body = body;
  }
}

export function isAuthError(e: unknown): boolean {
  return e instanceof ApiError && (e.status === 401 || e.status === 403);
}

export interface RequestOpts extends RequestInit {
  /** 超时毫秒数，默认 30s；传 0 表示不超时 */
  timeoutMs?: number;
  /** 是否自动带 token，默认 true（登录、server/info 等公开接口传 false） */
  auth?: boolean;
}

function emitSessionExpired(reason: string): void {
  try {
    window.dispatchEvent(new CustomEvent(MW_SESSION_EXPIRED, { detail: { reason } }));
  } catch { /* 非浏览器环境忽略 */ }
}

async function readBody(res: Response): Promise<any> {
  const ct = res.headers.get('content-type') || '';
  try {
    if (ct.includes('application/json')) return await res.json();
    const text = await res.text();
    if (!text) return null;
    try { return JSON.parse(text); } catch { return text; }
  } catch { return null; }
}

function msgOf(body: any, fallback: string): string {
  if (body && typeof body === 'object') {
    const m = body.msg ?? body.message ?? body.error;
    if (m) return String(m);
  }
  if (typeof body === 'string' && body && !/^\s*</.test(body)) return body.slice(0, 200);
  return fallback;
}

/**
 * 底层请求：带 token、超时、401 自动清会话并派发事件；网络错误统一抛 ApiError(0)。
 * 返回原始 Response（调用方自行处理 409 等状态码）。
 */
export async function request(path: string, opts: RequestOpts = {}): Promise<Response> {
  const { timeoutMs = 30_000, auth = true, headers, signal, ...rest } = opts;
  const h = new Headers(headers || {});
  const guestMode = isGuestPath() && !!getGuestSession();
  const s = getSession();
  if (auth && s?.mode === 'token' && !h.has('Authorization')) {
    h.set('Authorization', `Bearer ${s.token}`);
  }

  let ctrl: AbortController | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let sig = signal;
  if (!sig && timeoutMs > 0) {
    ctrl = new AbortController();
    sig = ctrl.signal;
    timer = setTimeout(() => { try { ctrl?.abort(); } catch { /* noop */ } }, timeoutMs);
  }

  let res: Response;
  try {
    res = await fetch(path, { ...rest, headers: h, signal: sig });
  } catch (e: any) {
    if (timer) clearTimeout(timer);
    const aborted = e?.name === 'AbortError';
    throw new ApiError(0, aborted ? '请求超时，请检查网络或服务端是否已启动' : (e?.message || '网络错误'), null);
  }
  if (timer) clearTimeout(timer);

  // token 模式下一次 401 即视为会话失效：清会话 + 通知 App 回登录页
  if (res.status === 401 && auth && s?.mode === 'token') {
    // 契约 §11.4：被吊销时 401 body 为 {ok:false,error:'revoked'}，与普通过期区分提示
    let reason = 'expired';
    try {
      const body: any = await res.clone().json();
      if (body && (body.error === 'revoked' || body.code === 'revoked')) reason = 'revoked';
      if (guestMode) {
        const guestCode = body && (body.code || body.error);
        reason = guestCode === 'guest-revoked' ? 'guest-revoked' : 'guest';
      }
    } catch { /* 非 JSON（网关错误等）按过期处理 */ }
    if (guestMode) {
      clearGuestSession();
    } else {
      clearSession();
    }
    emitSessionExpired(reason);
  }
  return res;
}

/** 带鉴权的 JSON 请求；非 2xx 抛 ApiError */
export async function api<T = any>(path: string, opts: RequestOpts = {}): Promise<T> {
  const res = await request(path, opts);
  const data = await readBody(res);
  if (!res.ok) {
    throw new ApiError(res.status, msgOf(data, `HTTP ${res.status}`), data);
  }
  if (data && typeof data === 'object' && data.ok === false) {
    throw new ApiError(res.status, msgOf(data, `HTTP ${res.status}`), data);
  }
  return data as T;
}

export type ApiResult<T> = { ok: true; data: T } | { ok: false; status: number; msg: string };

/** 不抛异常的 api：组件里做优雅降级更方便 */
export async function apiOr<T = any>(path: string, opts: RequestOpts = {}): Promise<ApiResult<T>> {
  try {
    const data = await api<T>(path, opts);
    return { ok: true, data };
  } catch (e: any) {
    return {
      ok: false,
      status: e instanceof ApiError ? e.status : 0,
      msg: e?.message || '请求失败',
    };
  }
}

/** 登出：清 cookie + 本地会话（失败也继续清本地） */
export async function logout(): Promise<void> {
  try {
    await api('/api/logout', { method: 'POST', timeoutMs: 5000 });
  } catch { /* 忽略：本地清除即可 */ }
  clearSession();
}
