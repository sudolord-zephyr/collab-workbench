/**
 * yroom.ts —— 轻量 Yjs 房间客户端（与服务端 server/collab.js 配对）
 *
 * v0.4.0：
 * - token 鉴权（/collab?token=...&room=...），旧服务端退化为 ?code=...&nick=...
 * - 断线指数退避 + 抖动重连；重连成功后重新发 init，服务端回全量 state，
 *   Y.applyUpdate 幂等合并（CRDT），随后重播本地 awareness 并补发离线期间的本地增量。
 * - 状态外露：connecting / syncing / open / offline / error / closed，供编辑器提示。
 */
import * as Y from 'yjs';
import { Awareness, encodeAwarenessUpdate, applyAwarenessUpdate, removeAwarenessStates } from 'y-protocols/awareness';
import { getSession } from './session';
import { wsBase } from './util';

export interface PeerUser { name: string; color: string }

export type CollabStatus = 'connecting' | 'syncing' | 'open' | 'offline' | 'error' | 'closed';

const b64ToU8 = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
const u8ToB64 = (u8: Uint8Array) => {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < u8.length; i += chunk) {
    bin += String.fromCharCode(...u8.subarray(i, i + chunk));
  }
  return btoa(bin);
};

export class CollabConn {
  readonly ydoc = new Y.Doc();
  readonly awareness: Awareness;
  status: CollabStatus = 'connecting';
  /** 是否已完成一次全量同步（可安全展示「已同步」） */
  synced = false;
  lastError = '';
  /** 状态变化回调（组件据此刷新提示） */
  onStatus?: (s: CollabStatus) => void;
  /** 收到远端 state/update 后触发（用于首次打开时标记已同步） */
  onSynced?: () => void;

  private ws?: WebSocket;
  private destroyed = false;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private attempt = 0;
  /** 未连接（或尚未同步）期间的本地增量，连上后补发 */
  private pending: Uint8Array[] = [];
  /** 离线增量过多时折叠为「同步后发一次全量状态」 */
  private pendingFull = false;

  constructor(
    public readonly room: string,
    public readonly user: PeerUser,
  ) {
    this.awareness = new Awareness(this.ydoc);
    this.awareness.setLocalStateField('user', user);

    // 本地文本增量 → 发送（离线/未同步时先入队，重连后补发）
    this.ydoc.on('update', (update: Uint8Array, origin: any) => {
      if (origin === 'remote') return;
      if (this.ws?.readyState !== WebSocket.OPEN || !this.synced) {
        // 离线长时间编辑：增量过多时折叠成一次全量状态，避免内存膨胀
        if (this.pending.length >= 500) {
          this.pending = [];
          this.pendingFull = true;
        } else {
          this.pending.push(update);
        }
        return;
      }
      this.send({ t: 'u', u: u8ToB64(update) });
    });

    // 只发送本机状态，不能用其他成员的超时通知覆盖本机在服务端缓存的光标。
    this.awareness.on('update', (_, origin) => {
      if (origin === 'local' && this.synced) this.broadcastAwareness();
    });
  }

  connect(): void {
    if (this.destroyed) return;
    this.setStatus(this.synced ? 'connecting' : 'connecting');

    let url: string;
    try {
      url = this.url();
    } catch {
      this.lastError = '无法读取会话，请重新登录';
      this.setStatus('error');
      return;
    }

    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch {
      this.setStatus('offline');
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;

    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.attempt = 0;
      this.synced = false;
      this.lastError = '';
      // 连接成功先发 init（服务端回全量 state），同步完成后再补发离线增量与 awareness
      this.setStatus('syncing');
      this.send({ t: 'init' });
    };

    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      this.onMessage(ev.data);
    };

    ws.onerror = () => { try { ws.close(); } catch { /* noop */ } };

    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.ws = undefined;
      this.synced = false;
      if (this.destroyed) {
        this.setStatus('closed');
        return;
      }
      const code = ev?.code || 0;
      // 鉴权失败：重连没有意义，提示用户重新登录
      if (code === 4001 || code === 4002) {
        this.lastError = code === 4002 ? '登录已过期，实时同步已停止' : '协同鉴权失败，实时同步已停止';
        this.setStatus('error');
        return;
      }
      this.setStatus('offline');
      this.scheduleReconnect();
    };
  }

  destroy(): void {
    this.destroyed = true;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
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
    try { this.awareness.destroy(); } catch { /* noop */ }
    try { this.ydoc.destroy(); } catch { /* noop */ }
  }

  private url(): string {
    const s = getSession();
    const q = new URLSearchParams({ room: this.room });
    if (s?.mode === 'token') {
      q.set('token', s.token);
    } else {
      // 旧服务端兼容：code + nick
      q.set('code', s?.code || '');
      q.set('nick', this.user.name);
    }
    return `${wsBase()}/collab?${q.toString()}`;
  }

  private onMessage(data: any): void {
    let msg: any;
    try { msg = JSON.parse(data); } catch { return; }
    try {
      if (msg.t === 'state') {
        // 全量状态幂等合并（重连时也走这里）
        Y.applyUpdate(this.ydoc, b64ToU8(msg.u), 'remote');
        this.synced = true;
        this.flushPending();
        // 重连时递增时钟，让刚清除过旧光标的客户端也能立即接收同一位置。
        this.awareness.setLocalState(this.awareness.getLocalState());
        this.setStatus('open');
        this.onSynced?.();
      } else if (msg.t === 'peers') {
        // 本机断线期间可能错过队友离开。兼容没有 ID 的旧服务器及旧客户端。
        if (Array.isArray(msg.clientIds) && msg.clientIds.every(Number.isSafeInteger)) {
          const live = new Set(msg.clientIds);
          const gone = [...this.awareness.getStates().keys()].filter(id => id !== this.awareness.clientID && !live.has(id));
          if (gone.length) removeAwarenessStates(this.awareness, gone, 'remote');
        }
        (msg.us || []).forEach((f: string) => applyAwarenessUpdate(this.awareness, b64ToU8(f), 'remote'));
      } else if (msg.t === 'peer-left' && Number.isSafeInteger(msg.clientId) && msg.clientId !== this.awareness.clientID) {
        removeAwarenessStates(this.awareness, [msg.clientId], 'remote');
      } else if (msg.t === 'u') {
        Y.applyUpdate(this.ydoc, b64ToU8(msg.u), 'remote');
      } else if (msg.t === 'a') {
        applyAwarenessUpdate(this.awareness, b64ToU8(msg.u), 'remote');
      }
    } catch (e) {
      console.error('[collab] apply fail', e);
    }
  }

  /** 补发离线期间累积的本地增量 */
  private flushPending(): void {
    if (this.pendingFull) {
      this.pending = [];
      this.pendingFull = false;
      try {
        this.send({ t: 'u', u: u8ToB64(Y.encodeStateAsUpdate(this.ydoc)) });
      } catch (e) {
        console.error('[collab] full state flush fail', e);
      }
      return;
    }
    if (!this.pending.length) return;
    const list = this.pending;
    this.pending = [];
    for (const u of list) this.send({ t: 'u', u: u8ToB64(u) });
  }

  /** 重连成功后重播本地 awareness（让队友重新看到我的光标/选区） */
  private broadcastAwareness(): void {
    try {
      const clientId = this.awareness.clientID;
      this.send({ t: 'a', clientId, u: u8ToB64(encodeAwarenessUpdate(this.awareness, [clientId])) });
    } catch (e) {
      console.error('[collab] awareness broadcast fail', e);
    }
  }

  private scheduleReconnect(): void {
    if (this.retryTimer || this.destroyed) return;
    const base = Math.min(15_000, 800 * 2 ** Math.min(this.attempt, 5));
    const delay = Math.round(base * (0.6 + Math.random() * 0.8));
    this.attempt++;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.connect();
    }, delay);
  }

  private send(obj: any): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      try { this.ws.send(JSON.stringify(obj)); } catch { /* noop */ }
    }
  }

  private setStatus(s: CollabStatus): void {
    if (this.status === s) return;
    this.status = s;
    try { this.onStatus?.(s); } catch { /* noop */ }
  }
}
