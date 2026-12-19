/**
 * e2e-guest.mjs —— 访客模式端到端测试
 *
 * 分层：
 *   A. gueststore / guestpolicy 纯函数（本文件先跑）
 *   B. 工作台子进程：申请 → 批准 → 只读 HTTP/WS/协同 → 撤销
 *   C. 管家：管理接口 + 访客链接 + 状态角标
 *
 * 运行：node tests/e2e-guest.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import WebSocket from 'ws';
import * as Y from 'yjs';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const gs = require('../server/gueststore');
const gp = require('../server/guestpolicy');

let pass = 0;
let fail = 0;
function ok(name, cond, extra = '') {
  if (cond) { pass++; console.log(`  PASS  ${name}`); } else { fail++; console.log(`  FAIL  ${name}${extra ? `  ${extra}` : ''}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TMP = path.join(os.tmpdir(), `mw-guest-e2e-${Date.now()}`);

function req(port, p, { method = 'GET', body, token, headers } = {}) {
  return new Promise((resolve, reject) => {
    const data = body == null ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const r = http.request({
      host: '127.0.0.1', port, path: p, method,
      headers: {
        ...(data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(headers || {}),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        let json = null;
        try { json = JSON.parse(buf.toString('utf8')); } catch { /* ignore */ }
        resolve({ status: res.statusCode, headers: res.headers, json, buf, text: buf.toString('utf8') });
      });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

async function waitHealth(port, timeoutMs = 25000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const r = await req(port, '/healthz');
      if (r.status === 200) return true;
    } catch { /* retry */ }
    await sleep(250);
  }
  return false;
}

function wsConnect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const conn = { ws, msgs: [], closeInfo: null };
    ws.on('open', () => resolve(conn));
    ws.on('message', (raw) => {
      try { conn.msgs.push(JSON.parse(raw.toString())); } catch { /* ignore */ }
    });
    ws.on('close', (code, reason) => { conn.closeInfo = { code, reason: String(reason || '') }; });
    ws.on('error', (e) => { if (!conn.closeInfo) reject(e); });
  });
}

async function waitMsg(conn, pred, timeoutMs = 6000, from = 0) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    for (let i = from; i < conn.msgs.length; i += 1) {
      if (pred(conn.msgs[i])) return conn.msgs[i];
    }
    await sleep(60);
  }
  throw new Error('waitMsg timeout');
}

async function waitClose(conn, timeoutMs = 5000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (conn.closeInfo) return conn.closeInfo;
    await sleep(60);
  }
  return null;
}

/* ============================== A. 纯函数 ============================== */

async function testStore() {
  console.log('-- gueststore / guestpolicy --');
  const dir = path.join(TMP, 'unit-runtime');
  fs.rmSync(dir, { recursive: true, force: true });
  const rid = 'r_0123456789abcdef0123456789abcdef';
  const now = Date.now();

  gs.appendRequest(dir, { id: rid, name: '王老师', note: '观摩', ip: '127.0.0.1', createdAt: now }, now);
  const reqs = gs.readRequests(dir);
  ok('gueststore: 请求读写', reqs.length === 1 && reqs[0].id === rid && reqs[0].name === '王老师', JSON.stringify(reqs));

  ok('gueststore: 无决定时代码', gs.readDecisions(dir)[rid] === undefined);
  gs.writeDecision(dir, rid, 'approve', now);
  ok('gueststore: 决定读写', gs.readDecisions(dir)[rid]?.action === 'approve');
  ok('gueststore: findRequest', gs.findRequest(dir, rid)?.name === '王老师');

  gs.writeSessions(dir, { [rid]: { createdAt: now, lastSeenAt: now, online: true } });
  const ses = gs.readSessions(dir);
  ok('gueststore: 会话读写', ses[rid]?.online === true);

  const secret = 'ab'.repeat(32);
  const token = gs.guestToken(secret, rid);
  ok('gueststore: 令牌派生与校验',
    /^g\.r_[a-f0-9]{32}\.[A-Za-z0-9_-]+$/.test(token)
    && gs.parseGuestToken(token) === rid
    && gs.verifyGuestToken(secret, token).ok === true
    && gs.verifyGuestToken(secret, token).rid === rid
    && gs.verifyGuestToken('cd'.repeat(32), token).ok === false
    && gs.verifyGuestToken(secret, token.slice(0, -2) + 'xx').ok === false
    && gs.parseGuestToken('g.bad.sig') === null
    && gs.parseGuestToken('abc') === null);

  // 审批不被裁剪：approved 永不删；revoked 超过 30 天可删
  const future = now + 40 * 24 * 3600 * 1000;
  const rid2 = 'r_ffffffffffffffffffffffffffffffff';
  gs.appendRequest(dir, { id: rid2, name: '李老师', note: '', ip: '127.0.0.1', createdAt: now }, now);
  gs.writeDecision(dir, rid2, 'reject', now);
  gs.pruneRequests(dir, future);
  gs.pruneDecisions(dir, future);
  const decAfter = gs.readDecisions(dir);
  const reqAfter = gs.readRequests(dir);
  ok('gueststore: 审批不被裁剪',
    decAfter[rid]?.action === 'approve' && reqAfter.some((x) => x.id === rid)
    && decAfter[rid2] === undefined && !reqAfter.some((x) => x.id === rid2),
    JSON.stringify({ decAfter, ids: reqAfter.map((x) => x.id) }));

  // 待审批 24h 过期
  const rid3 = 'r_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  gs.appendRequest(dir, { id: rid3, name: '赵老师', note: '', ip: '127.0.0.1', createdAt: now }, now);
  const expiredCount = gs.expirePending(dir, now + 25 * 3600 * 1000);
  ok('gueststore: 待审批 24h 过期', expiredCount === 1 && !!gs.findRequest(dir, rid3)?.expiredAt, String(expiredCount));

  ok('guestpolicy: HTTP 白名单',
    gp.isGuestHttpAllowed('GET', '/api/tree') === true
    && gp.isGuestHttpAllowed('GET', '/api/team') === true
    && gp.isGuestHttpAllowed('GET', '/api/docs/d_1797150886138_11211dc2/html') === true
    && gp.isGuestHttpAllowed('HEAD', '/api/file') === true
    && gp.isGuestHttpAllowed('POST', '/api/tree') === false
    && gp.isGuestHttpAllowed('GET', '/api/git/status') === false
    && gp.isGuestHttpAllowed('GET', '/api/net/info') === false
    && gp.isGuestHttpAllowed('GET', '/api/share/trash/list') === false
    && gp.isGuestHttpAllowed('GET', '/api/guest/apply') === false
    && gp.isGuestHttpAllowed('GET', '/api/audit') === false);

  ok('guestpolicy: WS 白名单',
    gp.isGuestWsAllowed('client:hello') === true
    && gp.isGuestWsAllowed('ping') === true
    && gp.isGuestWsAllowed('pong') === true
    && gp.isGuestWsAllowed('run:history') === true
    && gp.isGuestWsAllowed('chat:send') === false
    && gp.isGuestWsAllowed('run:exec') === false
    && gp.isGuestWsAllowed('team:claim') === false
    && gp.isGuestWsAllowed('kanban:add') === false);
}

/* ============================== B. 工作台 HTTP ============================== */

async function testHttp() {
  console.log('-- 工作台 HTTP（申请/审批/只读） --');
  const PORT = 18641;
  const dir = path.join(TMP, 'child');
  const WS_DIR = path.join(dir, 'ws');
  const SHARE_DIR = path.join(dir, 'share');
  const RT_DIR = path.join(dir, 'rt');
  const CODE = 'guest-e2e-code-123';
  const child = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(PORT),
      MW_WORKSPACE: WS_DIR,
      MATHWORK_SHARE: SHARE_DIR,
      MW_RUNTIME_DIR: RT_DIR,
      MW_CODE: CODE,
      MW_RUN_POLICY: 'all',
      MW_PUBLIC_URL: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let log = '';
  child.stdout.on('data', (b) => { log += b.toString(); });
  child.stderr.on('data', (b) => { log += b.toString(); });
  try {
    const up = await waitHealth(PORT);
    ok('子进程启动', up, log.slice(-300));
    if (!up) return;

    fs.mkdirSync(SHARE_DIR, { recursive: true });
    fs.writeFileSync(path.join(SHARE_DIR, '共享说明.txt'), 'share-hello', 'utf8');
    fs.mkdirSync(path.join(WS_DIR, 'materials'), { recursive: true });
    fs.writeFileSync(path.join(WS_DIR, 'materials', '题面.txt'), 'material-hello', 'utf8');

    const guestPage = await req(PORT, '/guest');
    ok('/guest 返回前端页面', guestPage.status === 200 && /<html/i.test(guestPage.text), String(guestPage.status));

    const login = await req(PORT, '/api/login', { method: 'POST', body: { nick: '队长', code: CODE } });
    const member = login.json && login.json.token;
    ok('成员登录', !!member, login.text.slice(0, 100));

    const nf = await req(PORT, '/api/file', { method: 'POST', token: member, body: { rel: 'code/访客测试.md' } });
    ok('成员可创建文件', nf.status === 200, nf.text.slice(0, 120));
    const doc = await req(PORT, '/api/docs', { method: 'POST', token: member, body: { title: '访客测试文档' } });
    const docId = doc.json && doc.json.doc && doc.json.doc.id;
    const docHtml = '<p>访客可读</p>';
    await req(PORT, `/api/docs/${docId}/snapshot`, { method: 'POST', token: member, body: { html: docHtml } });
    ok('成员可创建文档', !!docId, doc.text.slice(0, 120));

    const secret = JSON.parse(fs.readFileSync(path.join(RT_DIR, 'secret.json'), 'utf8')).secret;

    // 申请（5 次/10 分钟/IP；同名去重不消耗次数）
    const a1 = await req(PORT, '/api/guest/apply', { method: 'POST', body: { name: '王老师', note: '观摩学习' } });
    const ridA = a1.json && a1.json.requestId;
    ok('访客申请成功', a1.status === 200 && /^r_[0-9a-f]{32}$/.test(ridA || ''), a1.text.slice(0, 160));
    const aDup = await req(PORT, '/api/guest/apply', { method: 'POST', body: { name: '王老师', note: '观摩学习' } });
    ok('同名待审批去重', aDup.status === 200 && aDup.json.requestId === ridA && aDup.json.deduped === true, aDup.text.slice(0, 160));
    const aB = await req(PORT, '/api/guest/apply', { method: 'POST', body: { name: '李老师', note: '' } });
    const ridB = aB.json && aB.json.requestId;
    const aC = await req(PORT, '/api/guest/apply', { method: 'POST', body: { name: '赵老师', note: '看看代码' } });
    const ridC = aC.json && aC.json.requestId;
    const aD = await req(PORT, '/api/guest/apply', { method: 'POST', body: { name: '钱老师', note: '' } });
    const aE = await req(PORT, '/api/guest/apply', { method: 'POST', body: { name: '孙老师', note: '' } });
    ok('前 5 次申请成功', !!ridB && !!ridC && aD.status === 200 && aE.status === 200);
    const a6 = await req(PORT, '/api/guest/apply', { method: 'POST', body: { name: '周老师', note: '' } });
    ok('第 6 次申请 429', a6.status === 429 && a6.json && !!a6.json.retryAfter, a6.text.slice(0, 120));
    const badName = await req(PORT, '/api/guest/apply', { method: 'POST', body: { name: '', note: '' } });
    ok('空称呼 400', badName.status === 400);

    // 状态
    const stA = await req(PORT, `/api/guest/status/${ridA}`);
    ok('审批前状态 pending', stA.status === 200 && stA.json.status === 'pending', stA.text.slice(0, 120));
    ok('非法 rid 404', (await req(PORT, '/api/guest/status/r_bad')).status === 404);
    ok('不存在的 rid 404', (await req(PORT, '/api/guest/status/r_00000000000000000000000000000000')).status === 404);

    // 未批准令牌（自签，决定不存在）→ 401 guest-revoked
    const pendingToken = gs.guestToken(secret, ridA);
    const pre = await req(PORT, '/api/tree', { token: pendingToken });
    ok('未批准令牌 401', pre.status === 401 && pre.json && pre.json.code === 'guest-revoked', pre.text.slice(0, 120));

    // 管家写决定（真实场景由管理页 API 写；Task 4 起走接口）
    gs.writeDecision(RT_DIR, ridA, 'approve', Date.now());
    gs.writeDecision(RT_DIR, ridB, 'reject', Date.now());
    gs.writeDecision(RT_DIR, ridC, 'approve', Date.now());
    const stA2 = await req(PORT, `/api/guest/status/${ridA}`);
    const guestToken = stA2.json && stA2.json.token;
    ok('批准后状态 approved 且返回令牌', stA2.status === 200 && stA2.json.status === 'approved' && /^g\.r_[0-9a-f]{32}\./.test(guestToken || ''), stA2.text.slice(0, 140));
    ok('令牌与本地派生一致', guestToken === gs.guestToken(secret, ridA));
    ok('拒绝后状态 rejected', (await req(PORT, `/api/guest/status/${ridB}`)).json?.status === 'rejected');
    const preB = await req(PORT, '/api/tree', { token: gs.guestToken(secret, ridB) });
    ok('被拒绝令牌 401', preB.status === 401 && preB.json?.code === 'guest-revoked');

    // 访客可读
    const me = await req(PORT, '/api/guest/me', { token: guestToken });
    ok('访客 me', me.status === 200 && me.json.name === '王老师' && me.json.guest === true, me.text.slice(0, 120));
    const tree = await req(PORT, '/api/tree', { token: guestToken });
    ok('访客读文件树且无在线成员', tree.status === 200 && Array.isArray(tree.json.users) && tree.json.users.length === 0, tree.text.slice(0, 140));
    const team = await req(PORT, '/api/team', { token: guestToken });
    ok('访客 team 为空', team.status === 200 && Array.isArray(team.json.users) && team.json.users.length === 0);
    const fileG = await req(PORT, '/api/file?rel=' + encodeURIComponent('code/访客测试.md'), { token: guestToken });
    ok('访客读文件', fileG.status === 200 && typeof fileG.json.content === 'string');
    const matG = await req(PORT, '/api/material?rel=' + encodeURIComponent('materials/题面.txt'), { token: guestToken });
    ok('访客读材料', matG.status === 200 && matG.buf.toString().includes('material-hello'));
    const docsG = await req(PORT, '/api/docs', { token: guestToken });
    ok('访客读文档列表', docsG.status === 200 && docsG.json.docs.some((d) => d.id === docId));
    const docHtmlG = await req(PORT, `/api/docs/${docId}/html`, { token: guestToken });
    ok('访客读文档快照', docHtmlG.status === 200 && String(docHtmlG.json.html).includes('访客可读'));
    const shareList = await req(PORT, '/api/share/list?dir=', { token: guestToken });
    ok('访客读共享列表', shareList.status === 200 && Array.isArray(shareList.json.files ?? shareList.json.entries ?? []), shareList.text.slice(0, 160));
    const shareDl = await req(PORT, '/api/share/download?path=' + encodeURIComponent('共享说明.txt'), { token: guestToken });
    ok('访客下载共享文件', shareDl.status === 200 && shareDl.buf.toString().includes('share-hello'));

    // 写操作与隐藏 GET 一律拒绝
    const writes = [
      ['创建文件', '/api/file', { rel: 'code/访客写.md' }],
      ['创建文件夹', '/api/folder', { rel: 'code/访客目录' }],
      ['创建文档', '/api/docs', { title: 'x' }],
      ['改名为文档', `/api/docs/${docId}/rename`, { title: 'x' }],
      ['文档快照', `/api/docs/${docId}/snapshot`, { html: '<p>x</p>' }],
      ['文档导出', `/api/docs/${docId}/export`, { html: '<p>x</p>' }],
      ['文档删除', `/api/docs/${docId}/delete`, {}],
      ['共享新建目录', '/api/share/mkdir', { path: 'x' }],
      ['共享上传', '/api/share/upload', {}],
      ['共享删除', '/api/share/delete', { path: '共享说明.txt' }, 'DELETE'],
      ['Git 初始化', '/api/git/init', {}],
      ['Git 提交', '/api/git/commit', {}],
    ];
    let allBlocked = true;
    const blockedDetail = [];
    for (const [label, p, body, method] of writes) {
      const r = await req(PORT, p, { method: method || 'POST', token: guestToken, body });
      if (!(r.status === 403 && r.json && r.json.code === 'guest-readonly')) {
        allBlocked = false;
        blockedDetail.push(`${label}:${r.status}:${r.code || ''}`);
      }
    }
    ok('访客写操作全部 403', allBlocked, blockedDetail.join(' | '));
    const hiddenGets = ['/api/git/status', '/api/net/info', '/api/share/trash/list', '/api/audit', '/api/session'];
    let hiddenBlocked = true;
    const hiddenDetail = [];
    for (const p of hiddenGets) {
      const r = await req(PORT, p, { token: guestToken });
      if (!(r.status === 403 && r.json && r.json.code === 'guest-readonly')) {
        hiddenBlocked = false;
        hiddenDetail.push(`${p}:${r.status}`);
      }
    }
    ok('访客隐藏 GET 全部 403', hiddenBlocked, hiddenDetail.join(' | '));

    // 伪造/篡改令牌
    const forged = `g.${ridA}.${'x'.repeat(43)}`;
    const forgedR = await req(PORT, '/api/tree', { token: forged });
    ok('伪造签名 401', forgedR.status === 401, String(forgedR.status));

    // 成员不受影响
    const memberWrite = await req(PORT, '/api/file', { method: 'POST', token: member, body: { rel: 'code/成员仍可写.md' } });
    ok('成员写操作不受影响', memberWrite.status === 200);
    const memberTeam = await req(PORT, '/api/team', { token: member });
    ok('成员 team 正常', memberTeam.status === 200 && Array.isArray(memberTeam.json.users) && memberTeam.json.users.length >= 1);
  } finally {
    try { child.kill(); } catch { /* ignore */ }
    await sleep(500);
  }
}

/* ============================== C. WS / 协同 / 撤销 ============================== */

async function testWs() {
  console.log('-- 业务 WS / 协同 / 撤销 --');
  const PORT = 18642;
  const dir = path.join(TMP, 'child-ws');
  const WS_DIR = path.join(dir, 'ws');
  const SHARE_DIR = path.join(dir, 'share');
  const RT_DIR = path.join(dir, 'rt');
  const CODE = 'guest-ws-code-123';
  const child = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(PORT),
      MW_WORKSPACE: WS_DIR,
      MATHWORK_SHARE: SHARE_DIR,
      MW_RUNTIME_DIR: RT_DIR,
      MW_CODE: CODE,
      MW_RUN_POLICY: 'all',
      MW_PUBLIC_URL: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let log = '';
  child.stdout.on('data', (b) => { log += b.toString(); });
  child.stderr.on('data', (b) => { log += b.toString(); });
  const sockets = [];
  try {
    const up = await waitHealth(PORT);
    ok('WS 子进程启动', up, log.slice(-300));
    if (!up) return;

    const login = await req(PORT, '/api/login', { method: 'POST', body: { nick: '队长', code: CODE } });
    const member = login.json && login.json.token;
    ok('WS 成员登录', !!member);
    await req(PORT, '/api/file', { method: 'POST', token: member, body: { rel: 'code/访客协作.md' } });
    fs.mkdirSync(path.join(WS_DIR, 'code'), { recursive: true });
    fs.writeFileSync(path.join(WS_DIR, 'code', 'slow.py'), "import time\nprint('first', flush=True)\ntime.sleep(3)\nprint('second', flush=True)\n", 'utf8');

    const apply = await req(PORT, '/api/guest/apply', { method: 'POST', body: { name: '王老师', note: 'WS 测试' } });
    const rid = apply.json && apply.json.requestId;
    ok('WS 阶段申请', !!rid);
    gs.writeDecision(RT_DIR, rid, 'approve', Date.now());
    const st = await req(PORT, `/api/guest/status/${rid}`);
    const guestToken = st.json && st.json.token;
    ok('WS 阶段拿到访客令牌', /^g\./.test(guestToken || ''), st.text.slice(0, 120));

    /* ---- 业务 WS ---- */
    const memberWs = await wsConnect(`ws://127.0.0.1:${PORT}/ws?token=${encodeURIComponent(member)}`);
    sockets.push(memberWs);
    await waitMsg(memberWs, (m) => m.t === 'snapshot');
    const guestWs = await wsConnect(`ws://127.0.0.1:${PORT}/ws?token=${encodeURIComponent(guestToken)}`);
    sockets.push(guestWs);
    const gSnap = await waitMsg(guestWs, (m) => m.t === 'snapshot');
    ok('访客快照：无成员在线 / me=guest / runs 数组',
      Array.isArray(gSnap.payload.users) && gSnap.payload.users.length === 0
      && gSnap.payload.me && gSnap.payload.me.role === 'guest'
      && Array.isArray(gSnap.payload.runs),
      JSON.stringify({ users: gSnap.payload.users, me: gSnap.payload.me, runs: Array.isArray(gSnap.payload.runs) }));

    const gPresenceBefore = guestWs.msgs.filter((m) => m.t === 'presence').length;
    memberWs.ws.send(JSON.stringify({ t: 'client:hello', payload: { device: 'test' } }));
    const presence = await waitMsg(memberWs, (m) => m.t === 'presence');
    await sleep(400);
    ok('成员 presence 不含访客',
      Array.isArray(presence.payload.users)
      && presence.payload.users.every((u) => !String(u.name || '').startsWith('访客·'))
      && presence.payload.users.some((u) => u.online === true));
    ok('访客收不到 presence', guestWs.msgs.filter((m) => m.t === 'presence').length === gPresenceBefore);

    guestWs.ws.send(JSON.stringify({ t: 'chat:send', payload: { text: '访客不该发出' } }));
    const denyChat = await waitMsg(guestWs, (m) => m.t === 'guest:denied' && m.payload && m.payload.type === 'chat:send');
    ok('访客 chat:send 被拒', !!denyChat);
    guestWs.ws.send(JSON.stringify({ t: 'run:exec', payload: { id: 'guest-run-x', rel: 'code/slow.py' } }));
    const denyRun = await waitMsg(guestWs, (m) => m.t === 'guest:denied' && m.payload && m.payload.type === 'run:exec');
    ok('访客 run:exec 被拒', !!denyRun);
    guestWs.ws.send(JSON.stringify({ t: 'run:history', payload: { id: 'nope' } }));
    const hist = await waitMsg(guestWs, (m) => m.t === 'run:history');
    ok('访客 run:history 允许', hist.payload && hist.payload.id === 'nope' && Array.isArray(hist.payload.buf));
    memberWs.ws.send(JSON.stringify({ t: 'chat:send', payload: { text: '成员发言' } }));
    const gChat = await waitMsg(guestWs, (m) => m.t === 'chat:new' && m.payload && m.payload.text === '成员发言');
    ok('访客可收到聊天广播', !!gChat);

    /* ---- 运行中途进入 ---- */
    memberWs.ws.send(JSON.stringify({ t: 'run:exec', payload: { id: 'g-run-1', rel: 'code/slow.py' } }));
    const runStart = await waitMsg(memberWs, (m) => m.t === 'run:start' && m.payload && m.payload.id === 'g-run-1', 10000);
    ok('成员启动运行', !!runStart);
    const guestWs2 = await wsConnect(`ws://127.0.0.1:${PORT}/ws?token=${encodeURIComponent(guestToken)}`);
    sockets.push(guestWs2);
    const g2Snap = await waitMsg(guestWs2, (m) => m.t === 'snapshot');
    const runInSnap = Array.isArray(g2Snap.payload.runs) ? g2Snap.payload.runs.find((r) => r.id === 'g-run-1') : null;
    ok('访客中途进入：快照含进行中运行', !!runInSnap && runInSnap.done === false, JSON.stringify(g2Snap.payload.runs));
    guestWs2.ws.send(JSON.stringify({ t: 'run:history', payload: { id: 'g-run-1' } }));
    const gHist = await waitMsg(guestWs2, (m) => m.t === 'run:history' && m.payload && m.payload.id === 'g-run-1');
    ok('访客可取运行历史', Array.isArray(gHist.payload.buf));
    const gOut2 = await waitMsg(guestWs2, (m) => m.t === 'run:out' && m.payload && m.payload.id === 'g-run-1', 8000);
    ok('访客中途进入：收到后续输出', !!gOut2);

    /* ---- 协同 WS ---- */
    const room = 'code/访客协作.md';
    const collabMember = await wsConnect(`ws://127.0.0.1:${PORT}/collab?room=${encodeURIComponent(room)}&token=${encodeURIComponent(member)}`);
    sockets.push(collabMember);
    collabMember.ws.send(JSON.stringify({ t: 'init' }));
    const mState = await waitMsg(collabMember, (m) => m.t === 'state');
    collabMember.ws.send(JSON.stringify({ t: 'a', u: 'AAAA' }));
    await sleep(150);
    const collabGuest = await wsConnect(`ws://127.0.0.1:${PORT}/collab?room=${encodeURIComponent(room)}&token=${encodeURIComponent(guestToken)}`);
    sockets.push(collabGuest);
    collabGuest.ws.send(JSON.stringify({ t: 'init' }));
    await waitMsg(collabGuest, (m) => m.t === 'state');
    const peersM = await waitMsg(collabGuest, (m) => m.t === 'peers');
    ok('访客协同：init 收到成员光标', Array.isArray(peersM.us) && peersM.us.includes('AAAA'), JSON.stringify(peersM.us));

    // 成员写入
    const ydocM = new Y.Doc();
    Y.applyUpdate(ydocM, Buffer.from(mState.u, 'base64'));
    ydocM.getText('code').insert(0, '成员写入');
    collabMember.ws.send(JSON.stringify({ t: 'u', u: Buffer.from(Y.encodeStateAsUpdate(ydocM)).toString('base64') }));
    await waitMsg(collabGuest, (m) => m.t === 'u');
    await sleep(900);
    const fileAfterMember = fs.readFileSync(path.join(WS_DIR, 'code', '访客协作.md'), 'utf8');
    ok('成员协同写入落盘', fileAfterMember.includes('成员写入'), fileAfterMember.slice(0, 80));

    // 访客写入（应被忽略）
    const ydocG = new Y.Doc();
    ydocG.getText('code').insert(0, '访客篡改');
    collabGuest.ws.send(JSON.stringify({ t: 'u', u: Buffer.from(Y.encodeStateAsUpdate(ydocG)).toString('base64') }));
    await sleep(1200);
    const fileAfterGuest = fs.readFileSync(path.join(WS_DIR, 'code', '访客协作.md'), 'utf8');
    ok('访客协同写入被忽略', !fileAfterGuest.includes('访客篡改'), fileAfterGuest.slice(0, 120));

    // 访客 awareness 不应出现
    collabGuest.ws.send(JSON.stringify({ t: 'a', u: 'BBBB' }));
    await sleep(150);
    const collabMember2 = await wsConnect(`ws://127.0.0.1:${PORT}/collab?room=${encodeURIComponent(room)}&token=${encodeURIComponent(member)}`);
    sockets.push(collabMember2);
    collabMember2.ws.send(JSON.stringify({ t: 'init' }));
    const peersM2 = await waitMsg(collabMember2, (m) => m.t === 'peers');
    ok('访客 awareness 不下发', Array.isArray(peersM2.us) && !peersM2.us.includes('BBBB'), JSON.stringify(peersM2.us));

    /* ---- 撤销 ---- */
    gs.writeDecision(RT_DIR, rid, 'revoke', Date.now());
    const closeGuest = await waitClose(guestWs, 4000);
    const closeGuest2 = await waitClose(guestWs2, 4000);
    const closeGuestCollab = await waitClose(collabGuest, 4000);
    ok('撤销后业务 WS 断开 4003', closeGuest && closeGuest.code === 4003 && /guest-revoked/.test(closeGuest.reason), JSON.stringify(closeGuest));
    ok('撤销后第二个连接断开', closeGuest2 && closeGuest2.code === 4003, JSON.stringify(closeGuest2));
    ok('撤销后协同 WS 断开 4003', closeGuestCollab && closeGuestCollab.code === 4003, JSON.stringify(closeGuestCollab));
    const afterRevoke = await req(PORT, '/api/tree', { token: guestToken });
    ok('撤销后 HTTP 401', afterRevoke.status === 401 && afterRevoke.json && afterRevoke.json.code === 'guest-revoked', afterRevoke.text.slice(0, 120));
    ok('撤销后状态 revoked', (await req(PORT, `/api/guest/status/${rid}`)).json?.status === 'revoked');
    ok('成员 WS 仍在线', memberWs.ws.readyState === 1);
  } finally {
    for (const c of sockets) { try { c.ws.close(); } catch { /* ignore */ } }
    try { child.kill(); } catch { /* ignore */ }
    await sleep(500);
  }
}

/* ============================== D. 管家管理接口 ============================== */

async function testHub() {
  console.log('-- 管家：访客审批/链接/状态 --');
  const PORT = 18643;
  const dir = path.join(TMP, 'hub');
  const DATA = path.join(dir, 'data');
  const WSROOT = path.join(dir, 'workspaces');
  const ARCHIVE = path.join(dir, 'archive');
  const supervisor = spawn(process.execPath, [
    path.join(ROOT, 'server', 'control', 'supervisor.js'),
    '--control-port', String(PORT),
    '--data', DATA,
    '--root', WSROOT,
    '--archive-dir', ARCHIVE,
    '--no-open',
  ], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let log = '';
  supervisor.stdout.on('data', (b) => { log += b.toString(); });
  supervisor.stderr.on('data', (b) => { log += b.toString(); });
  try {
    let up = false;
    const end = Date.now() + 25000;
    while (Date.now() < end) {
      try {
        const r = await req(PORT, '/api/admin/ping');
        if (r.status === 200) { up = true; break; }
      } catch { /* retry */ }
      await sleep(250);
    }
    ok('管家启动', up, log.slice(-300));
    if (!up) return;
    const code = fs.readFileSync(path.join(DATA, 'control', 'admin-code.txt'), 'utf8').trim();
    const login = await req(PORT, '/api/admin/login', { method: 'POST', body: { code } });
    const cookie = String(login.headers['set-cookie'] || '').split(';')[0];
    ok('管理登录', login.status === 200 && !!cookie);

    const created = await req(PORT, '/api/admin/workspaces', {
      method: 'POST', headers: { Cookie: cookie },
      body: { name: '访客测试台', mode: 'lan', code: 'hub-guest-code-123' },
    });
    const ws = created.json && created.json.ws;
    ok('管理页创建工作台', created.status === 200 && ws && ws.status === 'running', created.text.slice(0, 200));
    if (!ws) return;
    const wsId = ws.id;
    const wsPort = ws.port;
    const H = { Cookie: cookie };
    const admin = (p, opt = {}) => req(PORT, p, { ...opt, headers: { ...(opt.headers || {}), Cookie: cookie } });

    ok('未登录访问访客接口 401', (await req(PORT, `/api/admin/workspaces/${wsId}/guests`)).status === 401);

    const state1 = await admin('/api/admin/state');
    const s1 = state1.json.workspaces.find((w) => w.id === wsId);
    ok('state 含访客字段', s1 && s1.guestPending === 0 && s1.guestOnline === 0 && typeof s1.guestLink === 'string', JSON.stringify(s1 && { p: s1.guestPending, o: s1.guestOnline, l: s1.guestLink }));
    ok('运行中给出访客链接', /\/guest$/.test(s1.guestLink || '') && s1.guestLink.includes(`:${wsPort}`), s1.guestLink);

    const g0 = await admin(`/api/admin/workspaces/${wsId}/guests`);
    ok('初始访客列表为空', g0.status === 200 && Array.isArray(g0.json.pending) && g0.json.pending.length === 0 && g0.json.running === true);

    // 成员登录（工作台端口）
    const mlogin = await req(wsPort, '/api/login', { method: 'POST', body: { nick: '队长', code: 'hub-guest-code-123' } });
    ok('工作台成员登录', !!mlogin.json?.token);

    const ap1 = await req(wsPort, '/api/guest/apply', { method: 'POST', body: { name: '甲老师', note: '听课' } });
    const ap2 = await req(wsPort, '/api/guest/apply', { method: 'POST', body: { name: '乙老师', note: '' } });
    const ap3 = await req(wsPort, '/api/guest/apply', { method: 'POST', body: { name: '丙老师', note: '看文档' } });
    const rid1 = ap1.json?.requestId;
    const rid2 = ap2.json?.requestId;
    const rid3 = ap3.json?.requestId;
    ok('三位访客提交申请', !!rid1 && !!rid2 && !!rid3);
    const g1 = await admin(`/api/admin/workspaces/${wsId}/guests`);
    ok('管理页看到 3 条待审批', g1.json.pending.length === 3 && g1.json.pending.some((p) => p.name === '甲老师' && p.note === '听课'));

    const appr1 = await admin(`/api/admin/workspaces/${wsId}/guests/decision`, { method: 'POST', body: { requestId: rid1, action: 'approve' } });
    ok('通过申请', appr1.status === 200 && appr1.json.ok === true, appr1.text.slice(0, 120));
    ok('重复通过 409', (await admin(`/api/admin/workspaces/${wsId}/guests/decision`, { method: 'POST', body: { requestId: rid1, action: 'approve' } })).status === 409);
    ok('非法动作 400', (await admin(`/api/admin/workspaces/${wsId}/guests/decision`, { method: 'POST', body: { requestId: rid1, action: 'delete' } })).status === 400);
    ok('未知申请 404', (await admin(`/api/admin/workspaces/${wsId}/guests/decision`, { method: 'POST', body: { requestId: 'r_00000000000000000000000000000000', action: 'approve' } })).status === 404);
    ok('未知工作台 404', (await admin('/api/admin/workspaces/nope/guests')).status === 404);
    const rej2 = await admin(`/api/admin/workspaces/${wsId}/guests/decision`, { method: 'POST', body: { requestId: rid2, action: 'reject' } });
    ok('拒绝申请', rej2.status === 200);
    const appr3 = await admin(`/api/admin/workspaces/${wsId}/guests/decision`, { method: 'POST', body: { requestId: rid3, action: 'approve' } });
    ok('通过第三位访客', appr3.status === 200);

    const g2 = await admin(`/api/admin/workspaces/${wsId}/guests`);
    ok('列表：2 通过 / 1 拒绝 / 无待审批',
      g2.json.pending.length === 0 && g2.json.approved.length === 2
      && g2.json.decided.some((d) => d.id === rid2 && d.action === 'reject'),
      JSON.stringify({ p: g2.json.pending.length, a: g2.json.approved.length, d: g2.json.decided.map((x) => x.action) }));
    ok('state 角标 guestPending 归零', (await admin('/api/admin/state')).json.workspaces.find((w) => w.id === wsId).guestPending === 0);

    // 访客令牌（工作台端口）
    const st1 = await req(wsPort, `/api/guest/status/${rid1}`);
    const token1 = st1.json?.token;
    const st3 = await req(wsPort, `/api/guest/status/${rid3}`);
    const token3 = st3.json?.token;
    ok('两位访客拿到令牌', /^g\./.test(token1 || '') && /^g\./.test(token3 || ''));
    ok('访客可读工作台', (await req(wsPort, '/api/tree', { token: token1 })).status === 200);

    // 在线状态
    const gws = await wsConnect(`ws://127.0.0.1:${wsPort}/ws?token=${encodeURIComponent(token1)}`);
    await waitMsg(gws, (m) => m.t === 'snapshot');
    await sleep(300);
    const gOn = await admin(`/api/admin/workspaces/${wsId}/guests`);
    ok('管理页显示访客在线', gOn.json.approved.find((a) => a.id === rid1)?.online === true, JSON.stringify(gOn.json.approved));
    ok('state 角标 guestOnline', (await admin('/api/admin/state')).json.workspaces.find((w) => w.id === wsId).guestOnline === 1);
    gws.ws.close();
    await sleep(500);
    const gOff = await admin(`/api/admin/workspaces/${wsId}/guests`);
    ok('访客断开后 online=false', gOff.json.approved.find((a) => a.id === rid1)?.online === false);

    // 停机仍可读/审批，链接清空
    const stop = await admin(`/api/admin/workspaces/${wsId}/stop`, { method: 'POST' });
    ok('停止工作台', stop.status === 200);
    const gStop = await admin(`/api/admin/workspaces/${wsId}/guests`);
    ok('停机时仍可查看访客且不显示链接', gStop.status === 200 && gStop.json.running === false && gStop.json.guestLink === '' && gStop.json.approved.length === 2);
    const stStop = (await admin('/api/admin/state')).json.workspaces.find((w) => w.id === wsId);
    ok('停机时 state guestLink 为空', stStop.guestLink === '');

    // 重启后已通过访客仍可用（决定持久化）
    const start = await admin(`/api/admin/workspaces/${wsId}/start`, { method: 'POST' });
    ok('重新启动工作台', start.status === 200);
    const afterRestart = await req(wsPort, '/api/tree', { token: token3 });
    ok('重启后已通过访客仍可读', afterRestart.status === 200, afterRestart.text.slice(0, 100));

    // 撤销
    const rev3 = await admin(`/api/admin/workspaces/${wsId}/guests/decision`, { method: 'POST', body: { requestId: rid3, action: 'revoke' } });
    ok('撤销已通过访客', rev3.status === 200);
    const afterRevoke = await req(wsPort, '/api/tree', { token: token3 });
    ok('撤销后访客 401', afterRevoke.status === 401 && afterRevoke.json?.code === 'guest-revoked', afterRevoke.text.slice(0, 100));
    const g3 = await admin(`/api/admin/workspaces/${wsId}/guests`);
    ok('撤销后移出已通过列表', g3.json.approved.length === 1 && g3.json.decided.some((d) => d.id === rid3 && d.action === 'revoke'));
    ok('撤销未通过申请 409', (await admin(`/api/admin/workspaces/${wsId}/guests/decision`, { method: 'POST', body: { requestId: rid2, action: 'revoke' } })).status === 409);
  } finally {
    try { supervisor.kill(); } catch { /* ignore */ }
    await sleep(800);
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

/* ============================== 主流程 ============================== */

async function main() {
  console.log('== 访客模式 e2e ==');
  fs.mkdirSync(TMP, { recursive: true });
  await testStore();
  await testHttp();
  await testWs();
  await testHub();
}

try {
  await main();
} catch (e) {
  fail++;
  console.error('  ERROR ', e && e.stack ? e.stack : e);
} finally {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
  console.log(`\n== 结果：PASS ${pass} / FAIL ${fail} ==`);
  process.exit(fail ? 1 : 0);
}
