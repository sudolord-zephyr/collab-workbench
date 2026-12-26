/**
 * ws.ts —— 业务 WebSocket 客户端（IM / 看板 / 倒计时 / 剪贴板 / 运行器 / 队员管理）
 *
 * v0.4.0：
 * - 使用 token 连接（/ws?token=...）；旧服务端仍可退化为 /ws?code=...&nick=...（legacy）
 * - 心跳：服务端 ping → 客户端 pong，估算 RTT（「信号 Nms」）；静默超时主动断开重连
 * - 重连：指数退避 + 抖动，网络恢复/页面可见时立即重试
 * - close 语义：4001 无效 token / 4002 过期 → 清会话回登录页不再重连；4003 被移出队伍 → 清会话；
 *   4004 单 IP 超限 → 拉长退避继续重试；1009 消息超限 → 正常重连
 * - 重连成功后 snapshot 全量覆盖本地状态，避免重复消息
 * 全局单例 biz：维护一份响应式 state，组件订阅刷新。
 */
import { clearGuestSession, clearSession, getGuestSession, isGuestPath, MW_SESSION_EXPIRED, type AuthInfo } from './session';
import { normRunPolicy, type RunPolicy } from './net';
import { wsBase } from './util';

export interface ChatMsg { id: string; sender: string; color: string; time: string; text: string }
export interface KanbanCard { id: string; title: string; owner: string; col: string; tag: string }
export interface PasteItem { id: string; kind: 'text' | 'img'; text: string; sender: string; color: string; time: string }
export interface RunLine { text: string; isErr: boolean; ts: string }
export interface RunSession {
  id: string; rel: string; lines: RunLine[]; running: boolean; exitCode?: number | null;
  /** 客户端收到 run:start 的本地时间 */
  startedAt: number;
  /** 本次运行超时上限（ms），0=未知/不限 */
  timeoutMs: number;
  /** 预计终止时间戳（0=未知） */
  deadline: number;
  /** 服务端因超时终止 */
  timedOut?: boolean;
  /** 输出超过上限被截断 */
  truncated?: boolean;
}
export interface TimerInfo { deadline: number; label: string; setBy: string; setAt: number }
export type TeamRole = 'owner' | 'member';

/**
 * 事件类别：订阅方可用 `biz.subscribe(fn, kinds)` 只接收自己关心的类别。
 * run:out 属于 'runs'，默认 50ms 合并一次，避免逐行输出驱动整棵组件树重渲染。
 */
export type BizEventKind =
  | 'conn'      // 连接 / 重连 / RTT / 离线状态
  | 'session'   // 登录会话失效 / 被移出队伍
  | 'me'        // 自己的角色 / 运行策略
  | 'users'     // 在线成员
  | 'chat'
  | 'kanban'
  | 'timer'
  | 'paste'
  | 'share'
  | 'git'
  | 'runs'      // 运行记录与输出
  | 'data';     // 其它整包数据（snapshot / team:ack 等）
export interface MemberInfo {
  name: string; color: string; role: TeamRole; lastSeen: number; online: boolean;
  /** v0.4.0 服务端透传的设备描述（手机/平板/桌面），可能为空 */
  device?: string;
}
export interface TeamAck { ok: boolean; msg: string; ts: number }

export type ServerMode = 'lan' | 'wan';

export interface ServerState {
  workspaceName?: string;
  version: string;
  mode: ServerMode;
  clientIP?: string;
  serverTime: number;
}

export interface BizState {
  /** WebSocket 已连接 */
  connected: boolean;
  /** 正在建立连接（首次或重连） */
  connecting: boolean;
  /** 被队长移出队伍（close 4003） */
  kicked: boolean;
  /** token 失效（close 4001/4002 或 HTTP 401） */
  sessionExpired: boolean;
  /** 浏览器离线 */
  offline: boolean;
  /** 已重连尝试次数 */
  reconnectAttempt: number;
  /** 下次重连时间戳（0 表示无计划） */
  nextRetryAt: number;
  /** 最近一次心跳估算的往返时延（ms） */
  rtt: number;
  /** 服务端心跳间隔（ms），从 ping 间隔观测 */
  pingMs: number;
  lastMsgAt: number;
  server: ServerState | null;
  hello: ServerState | null;
  me: { nick: string; color: string; role: TeamRole; invisible?: boolean } | null;
  users: MemberInfo[];
  chat: ChatMsg[];
  kanban: KanbanCard[];
  timer: TimerInfo | null;
  paste: PasteItem[];
  runs: RunSession[];
  shareVersion: number;
  /** 版本页：每次收到 git:changed 自增，驱动徽标与页面刷新（不新开连接） */
  gitVersion: number;
  teamMsg: TeamAck | null;
  /** P0：运行策略（owner=公网模式仅队长可运行；缺省 all） */
  runPolicy: RunPolicy;
  /** P0：运行超时上限（ms），0=未知 */
  runTimeoutMs: number;
  /** P0：最近一次 run:denied（前端展示原因，下一次运行开始时清除） */
  runDenied: { msg: string; policy: RunPolicy; ts: number } | null;
  /** P0：运行提示（排队/输出截断等） */
  runNotice: { msg: string; kind: 'info' | 'warn' | 'err'; ts: number } | null;
  /** 会话失效原因：revoked=票据被吊销（被移出/口令更换等） */
  expireReason: 'expired' | 'revoked' | 'guest' | 'guest-revoked' | '';
}

const initial: BizState = {
  connected: false,
  connecting: false,
  kicked: false,
  sessionExpired: false,
  offline: false,
  reconnectAttempt: 0,
  nextRetryAt: 0,
  rtt: 0,
  pingMs: 25_000,
  lastMsgAt: 0,
  server: null,
  hello: null,
  me: null,
  users: [],
  chat: [],
  kanban: [],
  timer: null,
  paste: [],
  runs: [],
  shareVersion: 0,
  gitVersion: 0,
  teamMsg: null,
  runPolicy: 'all',
  runTimeoutMs: 0,
  runDenied: null,
  runNotice: null,
  expireReason: '',
};

const MAX_BACKOFF_MS = 15_000;
const WATCHDOG_MIN_GAP = 45_000;
/** run:out 输出行合并窗口（毫秒）：约 20fps，终端仍保持顺滑 */
const RUN_OUT_COALESCE_MS = 50;

function normRole(r: any): TeamRole { return r === 'owner' ? 'owner' : 'member'; }

/** 从 run:start / net-info 里宽容读取超时上限（ms） */
function runTimeoutOf(p: any): number {
  const ms = Number(p?.timeoutMs ?? p?.timeout ?? p?.limitMs ?? p?.runTimeoutMs);
  if (Number.isFinite(ms) && ms > 0) return Math.round(ms);
  const sec = Number(p?.timeoutSec ?? p?.timeoutS);
  if (Number.isFinite(sec) && sec > 0) return Math.round(sec * 1000);
  return 0;
}

function fmtRunLimit(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '运行时长';
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec} 秒`;
  return `${Math.round(sec / 60)} 分钟`;
}

function normUsers(list: any[]): MemberInfo[] {
  return (list || []).map((u: any) => ({
    name: String(u?.name || ''),
    color: String(u?.color || '#2980b9'),
    role: normRole(u?.role),
    lastSeen: Number(u?.lastSeen || 0),
    online: !!u?.online,
    device: u?.device ? String(u.device) : undefined,
  }));
}

function normServer(p: any): ServerState {
  const mode: ServerMode = p?.mode === 'wan' ? 'wan' : 'lan';
  return {
    version: String(p?.version || ''),
    workspaceName: String(p?.workspaceName || ''),
    mode,
    clientIP: p?.clientIP ? String(p.clientIP) : undefined,
    serverTime: Number(p?.serverTime) || Date.now(),
  };
}

/** 设备信息（手机/平板/桌面），用于 client:hello 与接入页「队友设备」 */
export function deviceInfo(): { device: string; ua: string; tz: string; screen: string } {
  let ua = '';
  let screen = '';
  let tz = '';
  try { ua = navigator.userAgent || ''; } catch { /* noop */ }
  try { screen = `${window.screen.width}x${window.screen.height}`; } catch { /* noop */ }
  try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch { /* noop */ }
  let device = '桌面';
  if (/iPad|Tablet/i.test(ua) || (/Android/i.test(ua) && !/Mobile/i.test(ua))) device = '平板';
  else if (/Mobi|iPhone|Android|HarmonyOS/i.test(ua)) device = '手机';
  return { device, ua: ua.slice(0, 180), tz, screen };
}

class Biz {
  state: BizState = { ...initial, users: [], chat: [], kanban: [], paste: [], runs: [] };
  private ws?: WebSocket;
  private listeners = new Set<{ fn: () => void; kinds?: Set<BizEventKind> }>();
  private auth: AuthInfo = { token: '', code: '', nick: '' };
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private watchdog: ReturnType<typeof setInterval> | null = null;
  private manualClose = false;
  private first: { resolve: () => void; reject: (e: Error) => void } | null = null;
  private clockSkew = 0;
  private lastPingAt = 0;
  private bound = false;
  /** 每次运行的可变输出缓冲：逐行 append，emit 时再 slice 成快照（避免每行复制 500 条） */
  private runBufs = new Map<string, RunLine[]>();
  private runOutTimer: ReturnType<typeof setTimeout> | null = null;
  private runsDirty = false;

  constructor() {
    this.bindNetwork();
  }

  /**
   * 订阅状态变化。kinds 省略 = 订阅全部事件；
   * 传入类别数组可避免无关事件（尤其 run:out）触发重渲染。
   */
  subscribe(fn: () => void, kinds?: BizEventKind[]): () => void {
    const rec = { fn, kinds: kinds ? new Set(kinds) : undefined };
    this.listeners.add(rec);
    return () => { this.listeners.delete(rec); };
  }

  /** 连接（token 优先；无 token 时走旧 code 协议）。首次连接失败会 reject，后续断线静默重连 */
  connect(auth: AuthInfo | { token?: string; code?: string; nick?: string }, nick?: string): Promise<void> {
    // 若上一次连接还在等首个结果，先让它 reject，避免 Promise 悬挂
    if (this.first) {
      const old = this.first;
      this.first = null;
      old.reject(new Error('连接被新的登录请求取代'));
    }
    this.auth = {
      token: String((auth as any)?.token || ''),
      code: String((auth as any)?.code || ''),
      nick: String((auth as any)?.nick || (auth as any)?.user?.name || nick || ''),
    };
    this.manualClose = false;
    this.clearTimers();
    // 换人登录时不沿用上个会话的消息和运行记录。自动重连走 open()。
    this.state = { ...initial, users: [], chat: [], kanban: [], paste: [], runs: [] };
    this.runBufs.clear();
    this.runsDirty = false;
    // 新一轮登录：清空失效标记，避免旧状态影响 UI
    this.state.sessionExpired = false;
    this.state.reconnectAttempt = 0;
    this.state.nextRetryAt = 0;
    return new Promise((resolve, reject) => {
      this.first = { resolve, reject };
      this.open();
    });
  }

  /** 主动登出：断开且不再自动重连 */
  disconnect(): void {
    this.manualClose = true;
    this.clearTimers();
    if (this.first) {
      const old = this.first;
      this.first = null;
      old.reject(new Error('连接已取消'));
    }
    const old = this.ws;
    this.ws = undefined;
    if (old) {
      old.onopen = null;
      old.onmessage = null;
      old.onclose = null;
      old.onerror = null;
      try { old.close(); } catch { /* noop */ }
    }
    this.state.connected = false;
    this.state.connecting = false;
    this.state.reconnectAttempt = 0;
    this.state.nextRetryAt = 0;
    this.emit('conn');
  }

  /** 立即重连（离线横幅上的「立即重连」按钮） */
  reconnectNow(): void {
    if (this.manualClose || !this.hasAuth()) return;
    this.clearRetry();
    this.state.reconnectAttempt = 0;
    this.state.connecting = true;
    this.emit('conn');
    this.open();
  }

  send(t: string, payload?: any): boolean {
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    try {
      this.ws.send(JSON.stringify({ t, payload }));
      return true;
    } catch {
      return false;
    }
  }

  private hasAuth(): boolean {
    return !!this.auth.token || !!this.auth.code;
  }

  /** P0：注入运行策略（来自 /api/net/info）；policy 非法时保留现有值 */
  setRunPolicy(policy: any, timeoutMs?: number): void {
    let changed = false;
    if (policy === 'owner' || policy === 'all') {
      if (this.state.runPolicy !== policy) { this.state.runPolicy = policy; changed = true; }
    }
    const ms = Number(timeoutMs);
    if (Number.isFinite(ms) && ms > 0 && this.state.runTimeoutMs !== ms) {
      this.state.runTimeoutMs = Math.round(ms);
      changed = true;
    }
    if (changed) this.emit('me');
  }

  /** 关闭运行提示/拒绝横幅（用户点「知道了」） */
  clearRunNotice(): void {
    if (!this.state.runDenied && !this.state.runNotice) return;
    this.state.runDenied = null;
    this.state.runNotice = null;
    this.emit('runs');
  }

  private url(): string {
    const q = new URLSearchParams();
    if (this.auth.token) {
      q.set('token', this.auth.token);
    } else {
      q.set('code', this.auth.code);
      if (this.auth.nick) q.set('nick', this.auth.nick);
    }
    return `${wsBase()}/ws?${q.toString()}`;
  }

  private open(): void {
    if (!this.hasAuth()) {
      this.state.sessionExpired = true;
      this.emit('session');
      return;
    }
    if (this.manualClose) return;
    this.clearRetry();

    let ws: WebSocket;
    try {
      ws = new WebSocket(this.url());
    } catch {
      this.state.connecting = false;
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    this.state.connecting = true;
    this.emit('conn');

    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.state.connected = true;
      this.state.connecting = false;
      this.state.kicked = false;
      this.state.sessionExpired = false;
      this.state.reconnectAttempt = 0;
      this.state.nextRetryAt = 0;
      this.state.lastMsgAt = Date.now();
      this.emit('conn');
      this.startWatchdog();
      this.sendDeviceHello();
      const first = this.first;
      this.first = null;
      first?.resolve();
    };

    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      this.state.lastMsgAt = Date.now();
      let msg: any;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (!msg || typeof msg.t !== 'string') return;
      this.handle(msg.t, msg.payload);
    };

    ws.onerror = () => { try { ws.close(); } catch { /* noop */ } };

    ws.onclose = (ev) => { this.handleClose(ev?.code || 0, ws, String((ev as any)?.reason || '')); };
  }

  private handleClose(code: number, ws: WebSocket, reason = ''): void {
    if (this.ws !== ws) return; // 已被新连接取代，忽略
    this.ws = undefined;
    this.stopWatchdog();
    this.state.connected = false;
    this.state.connecting = false;
    const first = this.first;
    if (this.manualClose) {
      this.emit('conn');
      return;
    }

    // 4003：被移出队伍（旧服务端语义）
    if (code === 4003) {
      this.state.kicked = true;
      this.state.nextRetryAt = 0;
      this.auth = { token: '', code: '', nick: '' }; // 不再自动重连
      if (isGuestPath() && getGuestSession()) clearGuestSession();
      else clearSession(true);
      this.emit('session');
      this.first = null;
      first?.reject(new Error(isGuestPath() ? '访客资格已失效' : '你已被移出队伍'));
      return;
    }

    // 4001 无效 token / 4002 token 过期或吊销：清会话回登录页，不自动重连
    if (code === 4001 || code === 4002) {
      // 服务端吊销票据（被移出/口令更换/主动吊销）时 close reason 会带 revoked/吊销
      const guest = isGuestPath() && !!getGuestSession();
      const revoked = /revok|吊销|guest-revoked/i.test(reason);
      this.state.sessionExpired = true;
      this.state.expireReason = guest ? (revoked ? 'guest-revoked' : 'guest') : (revoked ? 'revoked' : 'expired');
      this.state.nextRetryAt = 0;
      this.auth = { token: '', code: '', nick: '' }; // 不再自动重连，等用户重新登录
      if (guest) clearGuestSession();
      else clearSession();
      try {
        window.dispatchEvent(new CustomEvent(MW_SESSION_EXPIRED, { detail: { reason: revoked ? 'revoked' : 'expired', code } }));
      } catch { /* noop */ }
      this.emit('session');
      this.first = null;
      first?.reject(new Error(guest
        ? (revoked ? '访客资格已失效，请重新申请' : '访客会话已失效，请重新申请')
        : (revoked
          ? '登录票据已被吊销，请重新登录'
          : code === 4002 ? '登录已过期，请重新登录' : '连接被拒绝，请重新登录')));
      return;
    }

    if (first) {
      this.first = null;
      first.reject(new Error(code === 4004 ? '同一网络的连接数过多，请稍后重试' : '无法连接协作服务器'));
    }

    this.scheduleReconnect(code === 4004 ? 5_000 : 0);
    this.emit('conn');
  }

  private scheduleReconnect(extraDelay = 0): void {
    if (this.retryTimer || !this.hasAuth() || this.manualClose) return;
    const attempt = this.state.reconnectAttempt;
    const base = Math.min(MAX_BACKOFF_MS, 800 * 2 ** Math.min(attempt, 5));
    const jitter = 0.6 + Math.random() * 0.8; // 抖动 0.6~1.4 倍，避免全队同时重连
    let delay = Math.round(base * jitter) + extraDelay;
    if (this.state.offline) delay = Math.max(delay, 5_000);
    this.state.reconnectAttempt = attempt + 1;
    this.state.nextRetryAt = Date.now() + delay;
    this.state.connecting = true;
    this.emit('conn');
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.state.connecting = false;
      this.open();
    }, delay);
  }

  private startWatchdog(): void {
    this.stopWatchdog();
    this.watchdog = setInterval(() => this.checkSilence(), 2_000);
  }

  private stopWatchdog(): void {
    if (this.watchdog) {
      clearInterval(this.watchdog);
      this.watchdog = null;
    }
  }

  /** 心跳静默检测：超过 max(3*pingMs, 45s)（后台标签页放宽 2 倍）未收到任何消息则主动断开重连 */
  private checkSilence(): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    if (!this.state.lastMsgAt) return;
    let hidden = false;
    try { hidden = document.visibilityState === 'hidden'; } catch { /* noop */ }
    const limit = Math.max(3 * this.state.pingMs, WATCHDOG_MIN_GAP) * (hidden ? 2 : 1);
    if (Date.now() - this.state.lastMsgAt > limit) {
      try { this.ws.close(); } catch { /* noop */ }
    }
  }

  private bindNetwork(): void {
    if (this.bound || typeof window === 'undefined') return;
    this.bound = true;
    window.addEventListener('offline', () => {
      this.state.offline = true;
      this.emit('conn');
    });
    window.addEventListener('online', () => {
      this.state.offline = false;
      this.emit('conn');
      if (!this.state.connected && this.hasAuth() && !this.manualClose) this.reconnectNow();
    });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') this.checkSilence();
    });
  }

  private sendDeviceHello(): void {
    try {
      this.send('client:hello', deviceInfo());
    } catch { /* noop */ }
  }

  private clearRetry(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private clearTimers(): void {
    this.clearRetry();
    this.stopWatchdog();
    if (this.runOutTimer) {
      clearTimeout(this.runOutTimer);
      this.runOutTimer = null;
    }
  }

  private handle(t: string, p: any): void {
    const s = this.state;
    let kinds: BizEventKind[] = ['data'];
    switch (t) {
      case 'ping': {
        const ts = p?.ts;
        if (typeof ts === 'number' && Number.isFinite(ts)) {
          // 用 hello 估算的时钟偏差校正单程时延，RTT≈2×单程
          const oneWay = Date.now() - ts - this.clockSkew;
          const rtt = Math.max(0, Math.min(60_000, oneWay * 2));
          s.rtt = s.rtt ? Math.round(s.rtt * 0.6 + rtt * 0.4) : Math.round(rtt);
          const now = Date.now();
          if (this.lastPingAt > 0) {
            const gap = now - this.lastPingAt;
            if (gap > 500 && gap < 180_000) s.pingMs = Math.round(gap);
          }
          this.lastPingAt = now;
        }
        this.send('pong', { ts });
        kinds = ['conn'];
        break;
      }
      case 'hello': {
        const hello = normServer(p);
        s.hello = hello;
        s.server = hello;
        if (Number.isFinite(hello.serverTime) && hello.serverTime > 0) {
          this.clockSkew = hello.serverTime - Date.now();
        }
        const pingMs = Number((p as any)?.pingMs);
        if (Number.isFinite(pingMs) && pingMs >= 500) s.pingMs = pingMs;
        // P0：运行策略可能随 hello 下发
        this.setRunPolicy((p as any)?.runPolicy ?? (p as any)?.run?.policy, runTimeoutOf(p));
        kinds = ['conn'];
        break;
      }
      case 'snapshot': {
        // 重连后全量覆盖，避免重复/丢失
        s.chat = Array.isArray(p?.chat) ? p.chat : [];
        s.kanban = Array.isArray(p?.kanban) ? p.kanban : [];
        s.timer = p?.timer || null;
        s.paste = Array.isArray(p?.paste) ? p.paste : [];
        s.users = normUsers(p?.users);
        // 访客中途进入：用服务端运行摘要回填（成员快照不含 runs，行为不变）
        if (Array.isArray(p?.runs)) {
          const nowRuns = Date.now();
          s.runs = p.runs.slice().reverse().slice(0, 8).map((r: any) => ({
            id: String(r?.id || ''),
            rel: String(r?.rel || ''),
            lines: [],
            running: r?.done === false,
            exitCode: r?.code ?? undefined,
            startedAt: Number(r?.startedAt) || nowRuns,
            timeoutMs: 0,
            deadline: 0,
            timedOut: !!r?.timedOut,
            truncated: false,
          }));
          for (const r of s.runs) if (r.id) this.send('run:history', { id: r.id });
          kinds = ['data', 'users', 'me', 'runs'];
        }
        if (p?.server) s.server = normServer(p.server);
        s.me = p?.me
          ? { nick: String(p.me.nick || this.auth.nick), color: String(p.me.color || '#2980b9'), role: normRole(p.me.role), invisible: p.me.invisible === true }
          : { nick: this.auth.nick, color: '#2980b9', role: 'member' };
        // P0：运行策略随 snapshot 下发（可能嵌在 server 或 run 对象里）
        this.setRunPolicy(
          p?.runPolicy ?? p?.server?.runPolicy ?? p?.run?.policy,
          runTimeoutOf(p?.runTimeoutMs ? p : p?.run ? p.run : p?.server),
        );
        s.runDenied = null;
        s.runNotice = null;
        kinds = Array.isArray(p?.runs) ? ['data', 'users', 'me', 'runs'] : ['data', 'users', 'me'];
        break;
      }
      case 'chat:new': s.chat = [...s.chat, p]; kinds = ['chat']; break;
      case 'kanban:new': s.kanban = [...s.kanban, p]; kinds = ['kanban']; break;
      case 'kanban:move':
        s.kanban = s.kanban.map((c) => (c.id === p?.id ? { ...c, col: p.col } : c));
        kinds = ['kanban'];
        break;
      case 'kanban:del': s.kanban = s.kanban.filter((c) => c.id !== p?.id); kinds = ['kanban']; break;
      case 'timer:set': s.timer = p; kinds = ['timer']; break;
      case 'timer:clear': s.timer = null; kinds = ['timer']; break;
      case 'paste:new': s.paste = [p, ...s.paste].slice(0, 50); kinds = ['paste']; break;
      case 'paste:del': s.paste = s.paste.filter((x) => x.id !== p?.id); kinds = ['paste']; break;
      case 'presence': s.users = normUsers(p?.users); kinds = ['users']; break;
      case 'team:ack':
        s.teamMsg = { ok: !!p?.ok, msg: String(p?.msg || ''), ts: Date.now() };
        break;
      case 'run:start': {
        const now = Date.now();
        const timeoutMs = runTimeoutOf(p) || s.runTimeoutMs;
        const deadline = Number(p?.deadline) > 0 ? Number(p.deadline) : (timeoutMs > 0 ? now + timeoutMs : 0);
        const id = String(p?.id ?? '');
        this.runBufs.set(id, []);
        s.runs = [{
          id,
          rel: String(p?.rel || p?.file || p?.path || ''),
          lines: [],
          running: true,
          startedAt: now,
          timeoutMs,
          deadline,
        }, ...s.runs].slice(0, 8);
        this.pruneRunBufs();
        s.runDenied = null;
        s.runNotice = null;
        kinds = ['runs'];
        break;
      }
      case 'run:out': {
        // 逐行 append 到可变缓冲（不再每行 spread 500 条），UI 通知由 50ms 合并定时器触发
        const id = String(p?.id ?? '');
        const run = s.runs.find((r) => r.id === id);
        if (run) {
          let buf = this.runBufs.get(id);
          if (!buf) {
            buf = Array.isArray(run.lines) ? run.lines.slice(-500) : [];
            this.runBufs.set(id, buf);
          }
          buf.push({ text: String(p?.text ?? ''), isErr: !!p?.isErr, ts: p?.ts ? String(p.ts) : '' });
          if (buf.length > 500) buf.splice(0, buf.length - 500);
        }
        if (p?.truncated) {
          s.runNotice = { msg: '输出超过服务端上限，后续内容已截断', kind: 'warn', ts: Date.now() };
        }
        this.scheduleRunEmit();
        return;
      }
      case 'run:end': {
        const timedOut = !!(p?.timedOut || p?.timeout || p?.reason === 'timeout' || p?.reason === 'timed_out' || p?.killedBy === 'timeout');
        const id = String(p?.id ?? '');
        s.runs = s.runs.map((r) => {
          if (r.id !== id) return r;
          const buf = this.runBufs.get(id);
          const base = (buf || r.lines || []).slice(-500);
          const limit = r.timeoutMs || s.runTimeoutMs;
          const lines = timedOut
            ? [...base, { text: `—— 已超时终止（超过${fmtRunLimit(limit)}上限，已自动结束）——`, isErr: true, ts: '' }].slice(-500)
            : base;
          return {
            ...r,
            running: false,
            exitCode: p?.code ?? p?.exitCode ?? r.exitCode,
            timedOut,
            truncated: !!p?.truncated || r.truncated,
            lines,
          };
        });
        // 结束后的行已在 state 快照里，缓冲可以丢弃
        this.runBufs.delete(id);
        if (timedOut) s.runNotice = { msg: '运行已超时，服务端已自动终止', kind: 'warn', ts: Date.now() };
        kinds = ['runs'];
        break;
      }
      case 'run:denied':
      case 'run:reject': {
        s.runDenied = {
          msg: String(p?.msg || '运行被拒绝'),
          policy: normRunPolicy(p?.policy ?? s.runPolicy),
          ts: Date.now(),
        };
        kinds = ['runs'];
        break;
      }
      case 'run:queued':
      case 'run:notice': {
        const fallback = t === 'run:queued' ? '已有运行任务在执行，本次运行已排队' : '运行提示';
        s.runNotice = { msg: String(p?.msg || fallback), kind: t === 'run:queued' ? 'info' : (p?.isErr ? 'err' : 'info'), ts: Date.now() };
        kinds = ['runs'];
        break;
      }
      case 'run:ack':
        if (!p?.ok) {
          const id = String(p?.id || 'err');
          this.runBufs.delete(id);
          s.runs = [{
            id,
            rel: '',
            lines: [{ text: (p?.msg || '运行失败') + '\n', isErr: true, ts: '' }],
            running: false,
            startedAt: Date.now(),
            timeoutMs: 0,
            deadline: 0,
          }, ...s.runs].slice(0, 8);
          this.pruneRunBufs();
          s.runDenied = { msg: String(p?.msg || '运行失败'), policy: s.runPolicy, ts: Date.now() };
        }
        kinds = ['runs'];
        break;
      case 'run:history': {
        const id = String(p?.id ?? '');
        const lines = Array.isArray(p?.buf) ? p.buf.slice(-500) : [];
        this.runBufs.set(id, lines.slice());
        s.runs = s.runs.map((r) => r.id === id ? { ...r, lines: lines.slice() } : r);
        kinds = ['runs'];
        break;
      }
      case 'share:changed':
        s.shareVersion++;
        kinds = ['share'];
        break;
      case 'git:changed':
        // 版本模块写操作广播：仅自增版本号，由 App/Git 页各自延迟刷新（契约 git-api §13）
        s.gitVersion++;
        kinds = ['git'];
        break;
      default:
        return;
    }
    this.emit(kinds);
  }

  /** 丢掉已不在列表中的运行缓冲（run:start/run:ack 裁剪后调用） */
  private pruneRunBufs(): void {
    const keep = new Set(this.state.runs.map((r) => r.id));
    for (const key of this.runBufs.keys()) {
      if (!keep.has(key)) this.runBufs.delete(key);
    }
  }

  /** run:out 合并通知：50ms 内的多行输出只触发一次 UI 刷新 */
  private scheduleRunEmit(): void {
    this.runsDirty = true;
    if (this.runOutTimer) return;
    this.runOutTimer = setTimeout(() => {
      this.runOutTimer = null;
      this.emit('runs');
    }, RUN_OUT_COALESCE_MS);
  }

  /** 把可变输出缓冲切片写入 state（仅在有脏数据时执行） */
  private materializeRuns(): void {
    if (!this.runsDirty) return;
    this.runsDirty = false;
    for (const r of this.state.runs) {
      const buf = this.runBufs.get(r.id);
      if (buf) r.lines = buf.slice(-500);
    }
  }

  private emit(kind: BizEventKind | BizEventKind[]): void {
    this.materializeRuns();
    const kinds = Array.isArray(kind) ? kind : [kind];
    this.listeners.forEach((l) => {
      if (l.kinds && !kinds.some((k) => l.kinds!.has(k))) return;
      try { l.fn(); } catch (e) { console.error('[ws] listener fail', e); }
    });
  }
}

export const biz = new Biz();
