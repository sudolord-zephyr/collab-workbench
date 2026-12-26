/**
 * ws.js —— 业务 WebSocket 路由（v0.4.0：token 鉴权 + 心跳保活 + 设备信息）
 * 协议：C→S {t, payload}；S→C {t, payload} 与广播 {t, payload}
 * 连接即发送 snapshot 全量（chat/kanban/timer/paste/users/me + server 元信息），之后靠增量广播。
 *
 * 鉴权：
 *  - /ws?token=...     公网唯一方式（token 由 /api/login 换取）
 *  - /ws?code=&nick=   旧版口令，仅当 MW_LEGACY_CODE_WS=1（局域网默认）才接受
 *  - 关闭码：4001 无凭据/无效凭据（reason: invalid）/ 4002 token 过期或吊销（reason: token_expired|revoked）/ 4003 被移出队伍 / 4004 单 IP 连接过多 / 1009 消息超限
 *  - 运行策略（P0）：MW_RUN_POLICY=owner|all；非 owner 在 owner 策略下 run:exec → run:denied，不启动进程。
 * 心跳：服务端每 MW_PING_MS 发 {t:'ping',payload:{ts}}；客户端必须回 {t:'pong',payload:{ts}}；
 *       now - lastPong > MW_DEAD_MS → terminate()。旧 code 客户端不强制踢（避免旧前端兼容性回归）。
 *
 * 队员管理（角色/在线语义，沿用旧版）：
 *  - users 为队员数据源（store），role=owner|member；
 *  - “在线”仅聚合公开的成员连接。隐身连接仍接收广播、接受移除和连接限制；
 *  - 管理操作（认领队长/添加/移除）只能由“当前活跃连接中且 role=owner”的连接发起，
 *    操作者身份取 token 里的昵称（不信任请求体字段），权限实时查库；
 *  - 被移除者若在线 → close(4003, 'removed')，客户端收到后停止自动重连并退回登录页。
 */
const guestpolicy = require('./guestpolicy');

module.exports = function setupBizWs({ wss, store, runner, config, auth, ipCounter, audit, collab, guest }) {
  const peers = new Map(); // ws -> {nick,color,ip,device,rtt,lastPong,replyTimes,via}
  const auditWrite = (action, nick, ip, detail) => {
    try {
      if (audit && typeof audit.write === 'function') audit.write({ action, nick, ip, detail });
    } catch { /* 审计失败不影响业务 */ }
  };

  /** 在线连接聚合：同一昵称可能多设备在线（手机+电脑），合并设备/RTT 信息 */
  const onlineInfo = () => {
    const m = new Map();
    for (const [c, p] of peers) {
      if (c.readyState !== 1) continue;
      if (p.guest || p.invisible) continue;
      const cur = m.get(p.nick);
      if (!cur) {
        m.set(p.nick, { device: p.device || '', rtt: typeof p.rtt === 'number' ? p.rtt : null });
      } else {
        if (!cur.device && p.device) cur.device = p.device;
        if (typeof p.rtt === 'number') cur.rtt = cur.rtt == null ? p.rtt : Math.min(cur.rtt, p.rtt);
      }
    }
    return m;
  };

  /** 队员全量（store）+ 在线标记（在线者可附设备/RTT） */
  const usersWithOnline = () => {
    const on = onlineInfo();
    return store.getUsers().map((u) => {
      const p = on.get(u.name);
      const extra = p ? { device: p.device, rtt: p.rtt } : {};
      return { ...u, online: !!p, ...extra };
    });
  };
  const roleOf = (name) => {
    const u = store.getUsers().find((x) => x.name === name);
    return u ? u.role : null;
  };

  const rawSend = (ws, s) => {
    try { if (ws.readyState === 1) ws.send(s); } catch { /* 连接已坏，忽略 */ }
  };
  const send = (ws, t, payload) => rawSend(ws, JSON.stringify({ t, payload }));
  const broadcast = (msg, except) => {
    const s = JSON.stringify(msg);
    const skipGuests = !!(msg && msg.t === 'presence');
    for (const [c, p] of peers) {
      if (c === except || c.readyState !== 1) continue;
      if (skipGuests && p.guest) continue; // 访客不接收在线名单
      rawSend(c, s);
    }
  };
  const broadcastPresence = () => {
    broadcast({ t: 'presence', payload: { users: usersWithOnline() } });
  };

  // 运行器事件 → 全员广播（runner 已产出契约消息 {t,payload}）
  runner.setEmitter((ev) => {
    broadcast(ev);
  });

  /* ---------- 心跳：定时 ping + 超时踢连接 ---------- */
  const pingTimer = setInterval(() => {
    const now = Date.now();
    for (const [ws, peer] of Array.from(peers)) {
      if (ws.readyState !== 1) {
        // 只摘除死连接；配额统一在 ws.on('close') 里释放一次，避免 terminate 时重复扣减
        peers.delete(ws);
        continue;
      }
      if (!peer.legacy && now - peer.lastPong > config.DEAD_MS) {
        try { ws.terminate(); } catch { /* ignore */ }
        continue;
      }
      send(ws, 'ping', { ts: now });
    }
  }, config.PING_MS);
  if (pingTimer.unref) pingTimer.unref();

  wss.on('connection', (ws, req) => {
    let url;
    try { url = new URL(req.url, 'http://localhost'); } catch { ws.close(4001, 'unauthorized'); return; }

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

    const user = authRes.user;
    const peer = {
      nick: user.name,
      color: user.color,
      ip,
      device: '',
      rtt: null,
      lastPong: Date.now(),
      replyTimes: [],
      via: authRes.via,
      legacy: authRes.via !== 'token',
      guest: !!user.guest,
      invisible: authRes.payload?.invisible === true,
      guestId: user.guestId || '',
      released: false,
    };
    peers.set(ws, peer);
    auditWrite('ws.connect', user.name, ip, { via: authRes.via });
    if (guest && user.guest) guest.registerConn(ws, user.guestId, 'biz');

    // 新连接：先发全量快照（旧字段全保留，额外带 server 元信息），再发 hello
    send(ws, 'snapshot', {
      chat: store.getChat(),
      kanban: store.getKanban(),
      timer: store.getTimer(),
      paste: store.getPaste(),
      users: user.guest ? [] : usersWithOnline(),
      me: { nick: user.name, color: user.color, role: user.role, invisible: peer.invisible },
      ...(user.guest ? { runs: typeof runner.recent === 'function' ? runner.recent() : [] } : {}),
      server: {
        version: config.VERSION, workspaceName: process.env.MW_WORKSPACE_NAME || '',
        mode: config.MODE,
        clientIP: ip,
        serverTime: Date.now(),
        runPolicy: config.RUN_POLICY,
        runTimeoutMs: config.RUN_TIMEOUT_MS,
        trashDays: config.TRASH_DAYS,
      },
    });
    send(ws, 'hello', {
      version: config.VERSION, workspaceName: process.env.MW_WORKSPACE_NAME || '',
      mode: config.MODE,
      serverTime: Date.now(),
      clientIP: ip,
    });
    if (!user.guest) broadcastPresence();

    ws.on('message', (raw) => {
      if (raw && raw.length > config.MAX_MSG_BYTES) {
        try { ws.close(1009, 'too-large'); } catch { /* ignore */ }
        return;
      }
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      if (!msg || typeof msg !== 'object') return;
      // 前端统一发送 {t, payload}；展开 payload 到顶层便于分支读取
      if (msg.payload && typeof msg.payload === 'object') msg = { ...msg.payload, t: msg.t };
      const me = peers.get(ws);
      if (!me) return;
      const now = Date.now();

      // 访客只读：仅允许只读消息（心跳/hello/run:history）
      if (me.guest && !guestpolicy.isGuestWsAllowed(msg.t)) {
        send(ws, 'guest:denied', { type: msg.t });
        return;
      }

      // 操作者身份 = 当前活跃连接昵称（token 内），队长权限实时查库（防 role 过期/伪造）
      const actorRole = () => (me.nick ? roleOf(me.nick) : null);

      switch (msg.t) {
        case 'pong': {
          me.lastPong = now;
          if (typeof msg.rtt === 'number' && Number.isFinite(msg.rtt)) me.rtt = Math.max(0, Math.round(msg.rtt));
          if (me.guest && me.guestId && guest) guest.touch(me.guestId);
          break;
        }
        case 'ping': {
          // 兼容客户端主动 ping
          send(ws, 'pong', { ts: msg.ts == null ? now : msg.ts });
          break;
        }
        case 'client:hello': {
          me.device = String(msg.device || '').slice(0, 60);
          me.ua = String(msg.ua || '').slice(0, 200);
          me.tz = String(msg.tz || '').slice(0, 60);
          me.screen = String(msg.screen || '').slice(0, 40);
          if (typeof msg.rtt === 'number' && Number.isFinite(msg.rtt)) me.rtt = Math.max(0, Math.round(msg.rtt));
          if (!me.guest && !me.invisible) broadcastPresence();
          break;
        }
        case 'chat:send': {
          // 连接级限流：10 秒内超过 20 条丢弃并提示
          me.replyTimes = (me.replyTimes || []).filter((t) => now - t < 10000);
          if (me.replyTimes.length >= 20) {
            send(ws, 'ack', { ok: false, msg: '发言过于频繁' });
            return;
          }
          me.replyTimes.push(now);
          const text = String(msg.text || '').slice(0, 5000);
          if (!text.trim()) return;
          const m = store.pushChat({
            sender: me.nick, color: me.color, time: new Date().toLocaleTimeString('zh-CN', { hour12: false }), text: text.trim(),
          });
          broadcast({ t: 'chat:new', payload: m });
          break;
        }
        case 'kanban:add': {
          const c = store.addCard({
            title: String(msg.title || '任务').slice(0, 80),
            owner: msg.owner || '', col: msg.col || 'todo', tag: msg.tag || '',
          });
          broadcast({ t: 'kanban:new', payload: c });
          break;
        }
        case 'kanban:move': {
          const c = store.moveCard(String(msg.id), String(msg.col));
          if (c) broadcast({ t: 'kanban:move', payload: c });
          break;
        }
        case 'kanban:del': {
          if (store.delCard(String(msg.id))) broadcast({ t: 'kanban:del', payload: { id: String(msg.id) } });
          break;
        }
        case 'timer:set': {
          const deadline = Number(msg.deadline);
          if (!deadline || deadline < now) return;
          const timer = store.setTimer({ deadline, label: String(msg.label || '倒计时').slice(0, 40), setBy: me.nick, setAt: now });
          broadcast({ t: 'timer:set', payload: timer });
          break;
        }
        case 'timer:clear': {
          store.setTimer(null);
          broadcast({ t: 'timer:clear', payload: {} });
          break;
        }
        case 'paste:push': {
          const p = store.pushPaste({
            kind: msg.kind === 'img' ? 'img' : 'text',
            text: String(msg.text || '').slice(0, 20000),
            sender: me.nick, color: me.color,
            time: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
          });
          broadcast({ t: 'paste:new', payload: p });
          break;
        }
        case 'paste:clear': {
          store.clearPaste(String(msg.id));
          broadcast({ t: 'paste:del', payload: { id: String(msg.id) } });
          break;
        }

        /* ---------- 队员管理（仅活跃连接中的 owner 可执行） ---------- */
        case 'team:claim': {
          // 认领队长：库中无 owner 时首个生效；任意成员都可发起
          const ok = store.claimOwner(me.nick);
          broadcastPresence();
          auditWrite('team.claim', me.nick, me.ip, { ok });
          send(ws, 'team:ack', {
            ok: true,
            msg: ok ? `认领成功：${me.nick} 现在是队长` : '认领失败：队伍已有队长，首个认领生效',
          });
          break;
        }
        case 'team:add': {
          if (actorRole() !== 'owner') {
            send(ws, 'team:ack', { ok: false, msg: '只有队长可以添加队员' });
            break;
          }
          const name = String(msg.name || '').trim().slice(0, 20);
          if (!name) { send(ws, 'team:ack', { ok: false, msg: '昵称不能为空' }); break; }
          if (store.addMember(name)) {
            // 契约 11.4：重新邀请同名成员时自动解除吊销
            const unrevoked = auth.unrevoke(name);
            broadcastPresence();
            auditWrite('team.add', me.nick, me.ip, { name, unrevoked });
            send(ws, 'team:ack', { ok: true, msg: `已添加队员 ${name}${unrevoked ? '（已解除吊销）' : ''}` });
          } else {
            send(ws, 'team:ack', { ok: false, msg: `${name} 已是队伍成员` });
          }
          break;
        }
        case 'team:remove': {
          if (actorRole() !== 'owner') {
            send(ws, 'team:ack', { ok: false, msg: '只有队长可以移除队员' });
            break;
          }
          const name = String(msg.name || '').trim().slice(0, 20);
          if (!name) { send(ws, 'team:ack', { ok: false, msg: '昵称不能为空' }); break; }
          if (name === me.nick) { send(ws, 'team:ack', { ok: false, msg: '队长不能移除自己' }); break; }
          const r = store.removeMember(name);
          if (r === 'notfound') { send(ws, 'team:ack', { ok: false, msg: `${name} 不在队伍中` }); break; }
          if (r === 'owner') { send(ws, 'team:ack', { ok: false, msg: '不能移除队长' }); break; }
          // P0：先吊销 token（旧 token 立即失效），再断开其业务连接与协同连接（close 4003）
          auth.revoke(name, me.nick);
          let collabKicked = 0;
          try { if (collab && typeof collab.kickByName === 'function') collabKicked = collab.kickByName(name); } catch { /* 协同未启用 */ }
          const wasOnline = onlineInfo().has(name);
          let kicked = false;
          for (const [c, p] of Array.from(peers)) {
            if (p.nick === name && c !== ws && c.readyState === 1) { c.close(4003, 'removed'); kicked = true; }
          }
          broadcastPresence();
          auditWrite('team.remove', me.nick, me.ip, { name, revoked: true, wsKicked: kicked, collabKicked });
          send(ws, 'team:ack', { ok: true, msg: wasOnline ? `已移除 ${name}（在线，已断开其连接）` : `已移除 ${name}（离线）` });
          break;
        }
        case 'run:exec': {
          const rel = String(msg.rel || '');
          const policy = config.RUN_POLICY;
          // P0 运行策略：wan 默认 owner；非 owner 直接拒绝，不启动进程
          if (policy === 'owner' && roleOf(me.nick) !== 'owner') {
            auditWrite('run.denied', me.nick, me.ip, { rel, policy, reason: 'not-owner' });
            send(ws, 'run:denied', { msg: '当前为队长专属运行模式，仅队长可运行代码', policy });
            break;
          }
          runner.runFile(rel, me.nick, msg.id).then((r) => {
            if (r && r.ok) {
              send(ws, 'run:ack', { ok: true, id: r.id });
              return;
            }
            if (r && r.busy) {
              auditWrite('run.denied', me.nick, me.ip, { rel, policy, reason: 'busy' });
              send(ws, 'run:denied', { msg: r.msg || '已有运行任务，请稍后再试', policy });
              return;
            }
            send(ws, 'run:ack', { ok: false, msg: (r && r.msg) || '运行失败' });
          }).catch((e) => {
            send(ws, 'run:ack', { ok: false, msg: '运行失败: ' + (e && e.message ? e.message : e) });
          });
          break;
        }
        case 'run:history': {
          const buf = runner.history(String(msg.id));
          send(ws, 'run:history', { id: String(msg.id), buf });
          break;
        }
        case 'run:kill': {
          runner.kill(String(msg.id));
          break;
        }
        default: break;
      }
    });

    ws.on('close', () => {
      peers.delete(ws);
      // 幂等释放：terminate/心跳摘除后 close 仍会触发，released 标记保证只扣一次配额
      if (ipCounter && !peer.released) {
        peer.released = true;
        ipCounter.release(ip);
      }
      auditWrite('ws.disconnect', peer.nick, ip, { via: peer.via });
      if (!peer.guest && !peer.invisible) broadcastPresence();
    });
    ws.on('error', () => {});
  });

  return {
    /** 供 REST 只读接口读取（队员 + 在线） */
    getTeam() { return { users: usersWithOnline() }; },
    /** 优雅退出：通知所有连接后关闭 */
    stop() {
      clearInterval(pingTimer);
      for (const c of wss.clients) {
        try { c.close(1001, 'server-shutdown'); } catch { /* ignore */ }
      }
    },
  };
};
