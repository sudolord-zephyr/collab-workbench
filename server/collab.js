/**
 * collab.js —— 自写轻量 Yjs 协同房间桥（v0.4.0：token 鉴权 + 断线重连幂等）
 *
 * 设计：每个 workspace 文件 = 一个房间（room=code/xxx.py），服务端持有 Y.Doc 缓存，
 *      负责 增量合并 → 广播他人 → 防抖落盘（真实文件为最终真相）。
 *
 * 协议（JSON 文本帧；Yjs 二进制 update 用 base64 传输）：
 *   C→S  {t:'init'}               打开房间（重连后重复发也是幂等的：只回全量 state，不重复挂监听）
 *   S→C  {t:'state', u}           全量状态 encodeStateAsUpdate
 *   S→C  {t:'peers', us:[b64..]}  当前全员 awareness 帧（init 后下发）
 *   C→S  {t:'u', u}               本地文本增量
 *   S→C  {t:'u', u, from}         他人增量广播
 *   C→S  {t:'a', u}               awareness 增量
 *   S→C  {t:'a', u}               awareness 增量转发
 *   S→C  {t:'peer-left'}          对端离开
 *
 * 鉴权：/collab?token=...&room=...（公网唯一方式）；局域网模式兼容旧 ?code=&nick=。
 * 关闭码：4001 无凭据/无效凭据（reason: invalid）/ 4002 token 过期或吊销（reason: token_expired|revoked）/ 4003 被移出 / 4004 单 IP 连接过多 / 1009 消息超限。
 * 落盘失败只 console.error，不得崩溃；文本 >2MB 仅告警。
 */
const fs = require('fs');
const path = require('path');
const Y = require('yjs');
const textfiles = require('./textfiles');

const b64ToU8 = (b64) => new Uint8Array(Buffer.from(b64, 'base64'));
const u8ToB64 = (u8) => Buffer.from(u8).toString('base64');
const TEXT_WARN_BYTES = 2 * 1024 * 1024;

module.exports = function setupCollab({ wss, WORKSPACE, config, auth, ipCounter, guest }) {
  /** room -> { doc, text, abs, saveTimer, warnedSize } */
  const docCache = new Map();
  /** room -> Set<ws> */
  const rooms = new Map();
  /** room -> 已挂广播标记 */
  const hooked = new Set();

  function safeRoom(room) {
    if (typeof room !== 'string') return null;
    const r = room.replace(/\\/g, '/');
    // 富文本文档房间：docs/<id>
    if (/^docs\/d_\d{10,}_[a-z0-9]{4,16}$/.test(r)) return r;
    // 文本房间：code/ 任意层级文本文件；paper/ 旧规则兼容
    const text = textfiles.safeCodeRel(r) || textfiles.safePaperRel(r);
    return text || null;
  }

  function getDoc(room) {
    if (docCache.has(room)) return docCache.get(room);

    // ---- 富文本文档房间：Yjs 二进制状态持久化 ----
    if (room.startsWith('docs/')) {
      const id = room.slice('docs/'.length);
      const dir = path.join(WORKSPACE, 'docs');
      fs.mkdirSync(dir, { recursive: true });
      const abs = path.join(dir, `${id}.ydoc`);
      const doc = new Y.Doc();
      try {
        if (fs.existsSync(abs)) {
          const raw = fs.readFileSync(abs);
          if (raw && raw.length) Y.applyUpdate(doc, new Uint8Array(raw));
        }
      } catch (e) {
        console.error('[collab] 读取富文本文档失败，按空文档处理', room, e.message);
      }
      const entry = { doc, kind: 'ydoc', abs, saveTimer: null };
      doc.on('update', () => {
        clearTimeout(entry.saveTimer);
        entry.saveTimer = setTimeout(() => {
          try {
            const buf = Buffer.from(Y.encodeStateAsUpdate(doc));
            if (buf.length > 20 * 1024 * 1024) {
              console.warn('[collab] 富文本文档超过 20MB（仅告警）:', room);
            }
            const tmp = `${abs}.tmp-${process.pid}`;
            fs.writeFileSync(tmp, buf);
            fs.renameSync(tmp, abs);
          } catch (e) {
            console.error('[collab] 保存富文本文档失败', room, e.message);
          }
        }, 500);
        if (entry.saveTimer.unref) entry.saveTimer.unref();
      });
      docCache.set(room, entry);
      return entry;
    }

    // ---- 文本房间：真实文件为最终真相 ----
    const doc = new Y.Doc();
    const text = doc.getText('code');
    const abs = path.join(WORKSPACE, room);
    // Y.Text 和 Monaco 都用 LF 计算字符偏移，保存时再还原文件的换行约定。
    let eol = '\n';
    try {
      if (fs.existsSync(abs)) {
        const raw = fs.readFileSync(abs, 'utf8');
        eol = raw.match(/\r\n?|\n/)?.[0] || '\n';
        if (raw) text.insert(0, raw.replace(/\r\n?/g, '\n'));
      }
    } catch (e) {
      console.error('[collab] 读取文件失败，按空文档处理', room, e.message);
    }
    // 防抖落盘（500ms）：崩溃最多丢 0.5s 键入；落盘失败只记日志
    const entry = { doc, text, kind: 'text', abs, saveTimer: null, warnedSize: false };
    doc.on('update', () => {
      clearTimeout(entry.saveTimer);
      entry.saveTimer = setTimeout(() => {
        try {
          const content = text.toString().replace(/\r\n?|\n/g, eol);
          if (!entry.warnedSize && Buffer.byteLength(content, 'utf8') > TEXT_WARN_BYTES) {
            entry.warnedSize = true;
            console.warn('[collab] 房间文本超过 2MB（仅告警，不限制）:', room);
          }
          fs.mkdirSync(path.dirname(abs), { recursive: true });
          fs.writeFileSync(abs, content, 'utf8');
        } catch (e) {
          console.error('[collab] save fail', room, e.message);
        }
      }, 500);
      if (entry.saveTimer.unref) entry.saveTimer.unref();
    });
    docCache.set(room, entry);
    return entry;
  }

  function ensureHooked(room) {
    if (hooked.has(room)) return;
    hooked.add(room);
    const { doc } = getDoc(room);
    doc.on('update', (update, origin) => {
      const set = rooms.get(room);
      if (!set) return;
      const payload = JSON.stringify({ t: 'u', u: u8ToB64(update), from: origin && origin._nick ? origin._nick : '' });
      for (const c of set) {
        if (c === origin || c.readyState !== 1) continue;
        try { c.send(payload); } catch { /* 连接已坏，忽略 */ }
      }
    });
  }

  function joinRoom(ws, room) {
    if (!rooms.has(room)) rooms.set(room, new Set());
    rooms.get(room).add(ws);
    ensureHooked(room);
  }

  function broadcast(room, msg, except) {
    const set = rooms.get(room);
    if (!set) return;
    const s = JSON.stringify(msg);
    for (const c of set) {
      if (c === except || c.readyState !== 1) continue;
      try { c.send(s); } catch { /* ignore */ }
    }
  }

  wss.on('connection', (ws, req) => {
    let url;
    try { url = new URL(req.url, 'http://localhost'); } catch { ws.close(4001, 'unauthorized'); return; }

    const room = safeRoom(url.searchParams.get('room') || '');
    if (!room) { ws.close(4001, 'unauthorized'); return; }

    const authRes = auth.verifyWs(url, req);
    if (!authRes.ok) {
      // 契约 11.4：无凭据/无效 → 4001 'invalid'；过期 → 4002 'token_expired'；吊销 → 4002 'revoked'
      const reasonMap = { revoked: 'revoked', expired: 'token_expired', invalid: 'invalid', 'guest-revoked': 'guest-revoked' };
      const reason = reasonMap[authRes.reason];
      if (reason) {
        try {
          ws.send(JSON.stringify({
            t: 'auth:error',
            payload: {
              code: reason,
              msg: reason === 'guest-revoked'
                ? '访客资格已失效，请重新申请'
                : (reason === 'revoked' ? '账号已被移出队伍' : '登录已失效，请重新登录'),
            },
          }));
        } catch { /* 忽略发送失败 */ }
        ws.close(reason === 'invalid' ? 4001 : 4002, reason);
      } else {
        ws.close(4001, 'invalid');
      }
      return;
    }

    const ip = auth.clientIp(req);
    if (ipCounter && !ipCounter.acquire(ip)) {
      ws.close(4004, 'too-many');
      return;
    }

    ws._nick = authRes.user.name || 'peer';
    const invisible = authRes.payload?.invisible === true;
    if (authRes.user.guest) {
      ws._guest = true;
      ws._guestId = authRes.user.guestId || '';
      if (guest) guest.registerConn(ws, ws._guestId, 'collab');
    }
    joinRoom(ws, room);

    ws.on('message', (raw) => {
      if (raw && raw.length > config.MAX_MSG_BYTES) {
        try { ws.close(1009, 'too-large'); } catch { /* ignore */ }
        return;
      }
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      if (!msg || typeof msg !== 'object') return;
      const { doc } = getDoc(room);

      if (msg.t === 'init') {
        // 幂等：每次 init 都回当前全量状态，客户端 Y.applyUpdate 合并（CRDT 幂等）
        try {
          ws.send(JSON.stringify({ t: 'state', u: u8ToB64(Y.encodeStateAsUpdate(doc)) }));
          const frames = [];
          const clientIds = [];
          for (const s of rooms.get(room) || []) {
            if (s !== ws && s._aware) {
              frames.push(s._aware);
              clientIds.push(s._awareId ?? null);
            }
          }
          ws.send(JSON.stringify({ t: 'peers', us: frames, clientIds }));
        } catch (e) {
          console.error('[collab] 发送 state 失败', e.message);
        }
      } else if (ws._guest) {
        // 访客只读：忽略 u / a（服务端强制）
        return;
      } else if (msg.t === 'u') {
        try {
          Y.applyUpdate(doc, b64ToU8(msg.u), ws);
        } catch (e) {
          console.error('[collab] applyUpdate fail', e.message);
        }
      } else if (msg.t === 'a') {
        // 仅隐藏实时光标和选区，仍正常收发文档更新与接收队友光标。
        if (invisible || typeof msg.u !== 'string') return;
        if (Number.isSafeInteger(msg.clientId) && msg.clientId >= 0) ws._awareId = msg.clientId;
        ws._aware = msg.u;
        broadcast(room, { t: 'a', u: msg.u, from: ws._nick }, ws);
      }
    });

    ws.on('close', () => {
      const set = rooms.get(room);
      if (set) {
        set.delete(ws);
        if (set.size === 0) rooms.delete(room);
      }
      if (ipCounter) ipCounter.release(ip);
      // 重连的新连接可能已经到达，旧连接迟到的 close 不能清掉新光标。
      if (invisible || ws._guest) return;
      if (ws._awareId != null && Array.from(set || []).some(s => s._awareId === ws._awareId)) return;
      broadcast(room, { t: 'peer-left', clientId: ws._awareId }, ws);
    });
    ws.on('error', () => {});
  });

  return {
    getDoc,
    /** 成员被移除：关闭其全部协同连接（close 4003 'removed'），返回关闭数量 */
    kickByName(name) {
      let n = 0;
      for (const c of wss.clients) {
        if (c.readyState === 1 && c._nick === name) {
          try {
            c.send(JSON.stringify({ t: 'auth:error', payload: { code: 'removed', msg: '你已被移出队伍' } }));
          } catch { /* ignore */ }
          try { c.close(4003, 'removed'); } catch { /* ignore */ }
          n += 1;
        }
      }
      return n;
    },
    /** 优雅退出 */
    stop() {
      for (const c of wss.clients) {
        try { c.close(1001, 'server-shutdown'); } catch { /* ignore */ }
      }
      try { wss.close(); } catch { /* ignore */ }
    },
    close() { this.stop(); },
  };
};
