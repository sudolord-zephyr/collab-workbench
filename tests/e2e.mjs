#!/usr/bin/env node
/**
 * 工作台 v2.8.3 · 独立验收 E2E 测试
 * ---------------------------------------------------------------------------
 * 运行：node tests/e2e.mjs          （项目根目录）
 * 退出码：0 = 全部通过；1 = 存在 FAIL 或测试执行异常
 *
 * 依赖：Node.js >= 18（fetch / AbortSignal.timeout / spawn）+ 项目已安装的 ws、yjs。
 * 不依赖 8080 上正在运行的旧实例；测试自己 spawn 服务端，端口在运行时动态申请（避免与他人实例冲突）。
 *
 * 隔离策略（重要）：
 *   - MW_WORKSPACE 指向系统 TEMP 下的临时工作区（避免污染真实 workspace/data/db.json、
 *     workspace/code 等业务数据；测试结束后校验真实 db.json 的 sha256 与 mtime 未变）。
 *   - MATHWORK_SHARE / MW_RUNTIME_DIR 同样指向临时目录；测试结束 kill 所有子进程并整目录删除。
 *
 * 覆盖：契约第 9 节全部断言 + 鉴权（token/旧 code/过期/篡改）、心跳存活与超时断开、
 *       协同落盘、分片上传（409/Range/?token=/续传/abort/.mw-uploads 隐藏）、
 *       LAN/WAN 兼容、安全头、静态首页、路径穿越、登录限流；
 *       P0 安全加固（契约 §11）：运行策略/超时/并发拒绝、token 吊销与 4001/4002/4003
 *       关闭码、回收站 list/restore/purge 权限、审计 200/403 与字段事件、静态一致性核对。
 * 登录限流放在主实例最后执行，避免把测试自身 IP 锁死后影响其余用例。
 */
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import * as Y from 'yjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CODE = '246810';
const MB = 1024 * 1024;
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'mathwork-e2e-'));
const results = [];
let currentGroup = '';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

/** 向系统申请一个空闲端口（避免与 Lead/其他并行工作的实例抢占固定端口） */
async function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

function log(s) { process.stdout.write(s + '\n'); }
function group(name) { currentGroup = name; log(`\n【${name}】`); }

async function test(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    results.push({ group: currentGroup, name, ok: true, ms: Date.now() - t0 });
    log(`  PASS  ${name}  (${Date.now() - t0}ms)`);
  } catch (e) {
    const msg = e && e.message ? e.message : String(e);
    results.push({ group: currentGroup, name, ok: false, ms: Date.now() - t0, err: msg });
    log(`  FAIL  ${name}  (${Date.now() - t0}ms)`);
    msg.split('\n').forEach((line) => log(`        ! ${line}`));
  }
}

function assert(cond, msg) { if (!cond) throw new Error(msg || '断言失败'); }
function eq(actual, expected, label) {
  if (actual !== expected) throw new Error(`${label}: 期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);
}
function notEq(actual, expected, label) {
  if (actual === expected) throw new Error(`${label}: 不应等于 ${JSON.stringify(expected)}`);
}

/* ========================= 服务端进程管理 ========================= */

class TestServer {
  constructor(name, port, opt = {}) {
    this.name = name;
    this.port = port;
    this.base = `http://127.0.0.1:${port}`;
    this.publicUrl = opt.publicUrl || '';
    this.extraEnv = opt.extraEnv || {};
    this.dir = path.join(TMP_ROOT, name);
    this.workDir = path.join(this.dir, 'workspace');
    this.shareDir = path.join(this.dir, 'share');
    this.runtimeDir = path.join(this.dir, 'runtime');
    for (const d of [this.workDir, this.shareDir, this.runtimeDir]) fs.mkdirSync(d, { recursive: true });
    this.logs = [];
    this.child = null;
    this.exitInfo = null;
    this.exited = false;
  }

  buildEnv() {
    const env = { ...process.env };
    // 清掉可能从父进程继承的干扰变量，保证实例行为完全由本测试决定
    for (const k of [
      'PORT', 'MW_HOST', 'MW_CODE', 'MATHWORK_CODE', 'MATHWORK_SHARE', 'MW_SHARE',
      'MW_PUBLIC_URL', 'MW_TRUST_PROXY', 'MW_TLS_CERT', 'MW_TLS_KEY', 'MW_LEGACY_CODE_WS',
      'MW_WORKSPACE', 'MW_RUNTIME_DIR', 'MW_LOGIN_MAX', 'MW_LOGIN_WINDOW_MS', 'MW_LOGIN_LOCK_MS',
      'MW_PING_MS', 'MW_DEAD_MS', 'MW_CHUNK_MB', 'MW_MAX_UPLOAD_MB', 'MW_CSP', 'MW_MAX_WS_PER_IP',
      'MW_MAX_MSG_BYTES', 'MW_TOKEN_TTL_HOURS',
      // P0 安全加固（§11）：运行策略 / 超时 / 并发 / 回收站 / 审计
      'MW_RUN_POLICY', 'MW_RUN_TIMEOUT_MS', 'MW_RUN_CONCURRENCY', 'MW_RUN_MAX_OUTPUT_MB',
      'MW_TRASH_DAYS', 'MW_AUDIT_KEEP_DAYS', 'MW_AUDIT_MAX_MB',
      // 图形化 Git（specs/001-graphical-git）
      'MW_GIT_ENABLED', 'MW_GIT_INCLUDE', 'MW_GIT_SNAPSHOT_INTERVAL_MIN', 'MW_GIT_SNAPSHOT_KEEP',
      'MW_GIT_DIFF_MAX_KB', 'MW_GIT_TIMEOUT_MS', 'MW_GIT_EXPORT_MAX_MB', 'MW_GIT_REPO_MAX_MB', 'MW_GIT_HISTORY_MAX',
    ]) delete env[k];
    Object.assign(env, {
      PORT: String(this.port),
      MW_HOST: '127.0.0.1',
      MW_CODE: CODE,
      MW_WORKSPACE: this.workDir,
      MATHWORK_SHARE: this.shareDir,
      MW_RUNTIME_DIR: this.runtimeDir,
      MW_LOGIN_MAX: '5',
      MW_LOGIN_WINDOW_MS: '60000',
      MW_LOGIN_LOCK_MS: '5000',
      MW_PING_MS: '500',
      MW_DEAD_MS: '2000',
      MW_CHUNK_MB: '1',
      MW_PUBLIC_URL: this.publicUrl,
      NODE_ENV: 'test',
    }, this.extraEnv);
    return env;
  }

  async start() {
    // 支持同一实例 stop → start（复用同一 MW_WORKSPACE，用于验证策略持久化）
    this.exited = false;
    this.child = spawn(process.execPath, ['server/index.js'], {
      cwd: ROOT,
      env: this.buildEnv(),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.child.stdout.on('data', (d) => this.logs.push(d.toString()));
    this.child.stderr.on('data', (d) => this.logs.push(d.toString()));
    // Windows 下被 kill 的进程 code=null、signal='SIGTERM'，不能只看 exitCode
    this.exitInfo = new Promise((resolve) => this.child.on('exit', (code, signal) => {
      this.exited = true;
      resolve({ code, signal });
    }));
  }

  tailLogs(n = 30) {
    return this.logs.join('').split(/\r?\n/).slice(-n).join('\n');
  }

  async waitReady(timeoutMs = 30000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.exited) {
        throw new Error(`服务端(${this.port})提前退出 code=${this.child.exitCode} signal=${this.child.signalCode}\n${this.tailLogs(30)}`);
      }
      try {
        const r = await fetch(`${this.base}/healthz`, { signal: AbortSignal.timeout(1000) });
        if (r.ok) return;
      } catch { /* 尚未监听，继续等 */ }
      await sleep(120);
    }
    throw new Error(`服务端(${this.port}) ${timeoutMs}ms 内未就绪\n${this.tailLogs(30)}`);
  }

  async stop() {
    if (!this.child) return;
    try { this.child.kill(); } catch { /* ignore */ }
    await Promise.race([this.exitInfo, sleep(3000)]);
    if (!this.exited) {
      try { this.child.kill('SIGKILL'); } catch { /* ignore */ }
      await Promise.race([this.exitInfo, sleep(1000)]);
    }
  }
}

/* ========================= HTTP / WS 辅助 ========================= */

async function req(base, method, p, opt = {}) {
  const headers = { ...(opt.headers || {}) };
  if (opt.token) headers.Authorization = `Bearer ${opt.token}`;
  if (opt.cookie) headers.Cookie = `mw_token=${opt.cookie}`;
  let body = opt.body;
  if (opt.json !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(opt.json);
  }
  const res = await fetch(base + p, { method, headers, body, redirect: 'manual' });
  const buf = Buffer.from(await res.arrayBuffer());
  const text = buf.toString('utf8');
  let data = null;
  try { data = JSON.parse(text); } catch { /* 非 JSON */ }
  let setCookie = '';
  try {
    setCookie = typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie().join('; ')
      : (res.headers.get('set-cookie') || '');
  } catch { /* ignore */ }
  return { status: res.status, headers: res.headers, buf, text, data, setCookie };
}

function wsConnect(url, opt = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const state = {
      ws,
      url,
      messages: [],
      pings: 0,
      closed: false,
      closeCode: null,
      closeReason: '',
      error: null,
      waiters: [],
      closeHandlers: [],
      autoPong: !!opt.autoPong,
      settled: false,
    };
    const settle = (fn, arg) => {
      if (state.settled) return;
      state.settled = true;
      fn(arg);
    };
    ws.on('open', () => settle(resolve, state));
    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      state.messages.push(msg);
      if (msg && msg.t === 'ping') {
        state.pings += 1;
        if (state.autoPong) {
          try { ws.send(JSON.stringify({ t: 'pong', payload: { ts: msg.payload && msg.payload.ts } })); } catch { /* ignore */ }
        }
      }
      for (const w of state.waiters.slice()) {
        let hit = false;
        try { hit = w.pred(msg); } catch { hit = false; }
        if (hit) {
          clearTimeout(w.timer);
          state.waiters = state.waiters.filter((x) => x !== w);
          w.resolve(msg);
        }
      }
    });
    ws.on('close', (code, reason) => {
      state.closed = true;
      state.closeCode = code;
      state.closeReason = String(reason || '');
      for (const w of state.waiters.slice()) {
        clearTimeout(w.timer);
        w.reject(new Error(`连接已关闭 code=${code}，未等到目标消息`));
      }
      state.waiters = [];
      for (const h of state.closeHandlers.splice(0)) h({ code, reason: state.closeReason });
      settle(reject, new Error(`WS 在 open 前关闭 code=${code}`));
    });
    ws.on('error', (e) => { state.error = e; });
  });
}

function wsSend(state, obj) {
  state.ws.send(JSON.stringify(obj));
}

function waitMsg(state, pred, timeoutMs = 4000, label = '消息') {
  const found = state.messages.find(pred);
  if (found) return Promise.resolve(found);
  if (state.closed) return Promise.reject(new Error(`连接已关闭 code=${state.closeCode}，未收到 ${label}`));
  return new Promise((resolve, reject) => {
    const w = { pred, resolve, reject, timer: null };
    w.timer = setTimeout(() => {
      state.waiters = state.waiters.filter((x) => x !== w);
      reject(new Error(`等待 ${label} 超时(${timeoutMs}ms)，closeCode=${state.closeCode}`));
    }, timeoutMs);
    state.waiters.push(w);
  });
}

function waitClose(state, timeoutMs = 8000) {
  if (state.closed) return Promise.resolve({ code: state.closeCode, reason: state.closeReason });
  return new Promise((resolve, reject) => {
    const h = (info) => { clearTimeout(timer); resolve(info); };
    const timer = setTimeout(() => {
      state.closeHandlers = state.closeHandlers.filter((x) => x !== h);
      reject(new Error(`等待连接关闭超时(${timeoutMs}ms)`));
    }, timeoutMs);
    state.closeHandlers.push(h);
  });
}

function wsCloseQuiet(state) {
  try { if (state && state.ws) state.ws.close(); } catch { /* ignore */ }
}

/**
 * 连接一个「预期会被服务端立即关闭」的 WS（鉴权失败/吊销等），返回 close code/reason。
 * 与 wsConnect 不同：不做 open/close 竞态假设（握手成功后服务端可能立刻 close）。
 */
function wsClosed(url, timeoutMs = 6000) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try { ws.terminate(); } catch { /* ignore */ }
      reject(new Error(`等待关闭超时(${timeoutMs}ms)`));
    }, timeoutMs);
    ws.on('close', (code, reason) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, reason: String(reason || '') });
    });
    ws.on('error', () => { /* 预期内：close 会紧随其后，由超时兜底 */ });
  });
}

async function portAlive(port) {
  try {
    await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(700) });
    return true;
  } catch {
    return false;
  }
}

function readSecret(srv) {
  const file = path.join(srv.runtimeDir, 'secret.json');
  const j = JSON.parse(fs.readFileSync(file, 'utf8'));
  return j.secret;
}

/** 按 server/auth.js 的算法自签 token（用于构造「过期 token」用例） */
function signToken(secretHex, payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', Buffer.from(secretHex, 'hex')).update(body).digest('base64url');
  return `${body}.${sig}`;
}

function snapshotDb() {
  const f = path.join(ROOT, 'workspace', 'data', 'db.json');
  if (!fs.existsSync(f)) return { exists: false };
  const st = fs.statSync(f);
  return { exists: true, mtimeMs: st.mtimeMs, size: st.size, hash: sha256(fs.readFileSync(f)) };
}

/* ========================= 各阶段测试 ========================= */

async function runBasicTests(srv) {
  group('1. 基础接口、静态资源与安全响应头');

  await test('/healthz 返回 200 text/plain ok', async () => {
    const r = await req(srv.base, 'GET', '/healthz');
    eq(r.status, 200, 'status');
    eq(r.text.trim(), 'ok', 'body');
    assert(/text\/plain/.test(r.headers.get('content-type') || ''), `content-type=${r.headers.get('content-type')}`);
  });

  await test('/api/server/info version=2.8.3 / needsLogin / features', async () => {
    const r = await req(srv.base, 'GET', '/api/server/info');
    eq(r.status, 200, 'status');
    assert(r.data && r.data.ok === true, 'ok 应为 true');
    eq(r.data.version, '2.8.3', 'version');
    eq(r.data.needsLogin, true, 'needsLogin');
    eq(r.data.mode, 'lan', 'mode（未设置 MW_PUBLIC_URL）');
    eq(r.data.tls, false, 'tls');
    assert(Array.isArray(r.data.features), 'features 应为数组');
    for (const f of ['token', 'ws-heartbeat', 'chunk-upload']) assert(r.data.features.includes(f), `features 缺少 ${f}`);
    assert(typeof r.data.joinUrl === 'string' && r.data.joinUrl.length > 0, 'joinUrl 应非空');
  });

  await test('安全响应头（nosniff / SAMEORIGIN / no-referrer / Permissions-Policy）', async () => {
    const r = await req(srv.base, 'GET', '/api/server/info');
    eq(r.headers.get('x-content-type-options'), 'nosniff', 'x-content-type-options');
    eq(r.headers.get('x-frame-options'), 'SAMEORIGIN', 'x-frame-options');
    eq(r.headers.get('referrer-policy'), 'no-referrer', 'referrer-policy');
    assert(/camera=\(\)/.test(r.headers.get('permissions-policy') || ''), `permissions-policy=${r.headers.get('permissions-policy')}`);
    eq(r.headers.get('x-powered-by'), null, 'x-powered-by 应被禁用');
  });

  await test('/api/* 响应 Cache-Control: no-store', async () => {
    const r = await req(srv.base, 'GET', '/api/server/info');
    assert(/no-store/.test(r.headers.get('cache-control') || ''), `cache-control=${r.headers.get('cache-control')}`);
  });

  await test('LAN 模式不下发 HSTS（避免强制 HTTPS 打不开局域网）', async () => {
    const r = await req(srv.base, 'GET', '/healthz');
    eq(r.headers.get('strict-transport-security'), null, 'strict-transport-security');
  });

  await test('GET / 返回构建后的 index.html', async () => {
    const r = await req(srv.base, 'GET', '/');
    eq(r.status, 200, 'status');
    assert(/text\/html/.test(r.headers.get('content-type') || ''), `content-type=${r.headers.get('content-type')}`);
    assert(/<div id="root"/.test(r.text), '应包含 React 挂载点 <div id="root">');
    assert(/\/assets\/index-[^"']+\.js/.test(r.text), '应引用构建产物 /assets/index-*.js（需先 npm run build）');
  });

  await test('未知 /api/* 返回 JSON 404（不被 SPA 回退吞掉）', async () => {
    const r = await req(srv.base, 'GET', '/api/not-exist-e2e');
    eq(r.status, 404, 'status');
    assert(r.data && r.data.ok === false, '应为 JSON {ok:false}');
  });
}

async function runAuthTests(srv, ctx) {
  group('2. 登录、token 会话与防篡改');

  await test('错口令登录返回 401 {ok:false,msg:口令错误}', async () => {
    const r = await req(srv.base, 'POST', '/api/login', { json: { nick: '验收A', code: '000000' } });
    eq(r.status, 401, 'status');
    assert(r.data && r.data.ok === false && /口令错误/.test(r.data.msg || ''), `body=${JSON.stringify(r.data)}`);
  });

  await test('口令正确但昵称为空返回 400', async () => {
    const r = await req(srv.base, 'POST', '/api/login', { json: { nick: '   ', code: CODE } });
    eq(r.status, 400, 'status');
  });

  await test('正确口令登录返回 token/user/expiresAt 并下发 HttpOnly cookie', async () => {
    const r = await req(srv.base, 'POST', '/api/login', { json: { nick: '验收A', code: CODE } });
    eq(r.status, 200, 'status');
    assert(r.data && r.data.ok === true, 'ok 应为 true');
    assert(r.data.user && r.data.user.name === '验收A', `user=${JSON.stringify(r.data.user)}`);
    assert(typeof r.data.token === 'string' && /\w+\.\w+/.test(r.data.token), 'token 格式应为 payload.sig');
    assert(typeof r.data.expiresAt === 'number' && r.data.expiresAt > Date.now(), 'expiresAt 应在未来');
    assert(/mw_token=/.test(r.setCookie), 'Set-Cookie 应包含 mw_token');
    assert(/HttpOnly/i.test(r.setCookie), `cookie 应为 HttpOnly: ${r.setCookie}`);
    assert(/SameSite=Lax/i.test(r.setCookie), `cookie 应为 SameSite=Lax: ${r.setCookie}`);
    ctx.tokenA = r.data.token;
    ctx.userA = r.data.user;
  });

  await test('无 token 访问 /api/session 返回 401', async () => {
    const r = await req(srv.base, 'GET', '/api/session');
    eq(r.status, 401, 'status');
    assert(r.data && r.data.ok === false, '应为 {ok:false}');
  });

  await test('Bearer token 访问 /api/session 返回 200 与 user/net', async () => {
    const r = await req(srv.base, 'GET', '/api/session', { token: ctx.tokenA });
    eq(r.status, 200, 'status');
    eq(r.data.user.name, '验收A', 'user.name');
    eq(r.data.net.mode, 'lan', 'net.mode');
    eq(r.data.net.version, '2.8.3', 'net.version');
  });

  await test('x-mw-token 头亦可鉴权', async () => {
    const r = await req(srv.base, 'GET', '/api/session', { headers: { 'x-mw-token': ctx.tokenA } });
    eq(r.status, 200, 'status');
  });

  await test('cookie(mw_token) 亦可鉴权（浏览器直接下载场景）', async () => {
    const r = await req(srv.base, 'GET', '/api/session', { cookie: ctx.tokenA });
    eq(r.status, 200, 'status');
  });

  await test('篡改 token 1 字节返回 401', async () => {
    const t = ctx.tokenA;
    const last = t[t.length - 1];
    const tampered = t.slice(0, -1) + (last === 'A' ? 'B' : 'A');
    const r = await req(srv.base, 'GET', '/api/session', { token: tampered });
    eq(r.status, 401, 'status');
    assert(r.data && r.data.code === 'unauthorized', `code=${r.data && r.data.code}`);
  });

  await test('已过期 token 返回 401 code=token_expired（自签过期 token）', async () => {
    const secret = readSecret(srv);
    const expired = signToken(secret, {
      v: 1, n: '验收过期', iat: Date.now() - 100000, exp: Date.now() - 1000, jti: '0'.repeat(16),
    });
    const r = await req(srv.base, 'GET', '/api/session', { token: expired });
    eq(r.status, 401, 'status');
    assert(r.data && r.data.code === 'token_expired', `code=${r.data && r.data.code}`);
  });

  await test('/api/logout 返回 200 且清 cookie（token 无状态仍有效）', async () => {
    const r = await req(srv.base, 'POST', '/api/logout', { token: ctx.tokenA });
    eq(r.status, 200, 'status');
    assert(/Max-Age=0/i.test(r.setCookie), `应下发清除 cookie: ${r.setCookie}`);
    const s = await req(srv.base, 'GET', '/api/session', { token: ctx.tokenA });
    eq(s.status, 200, '无状态 token 登出后仍有效（契约 3.2）');
  });

  return undefined;
}

async function runNetAndShareSecurityTests(srv, ctx) {
  group('3. 网络信息、工作区与共享文件安全');

  await test('/api/net/info 无 token 返回 401', async () => {
    const r = await req(srv.base, 'GET', '/api/net/info');
    eq(r.status, 401, 'status');
  });

  await test('/api/net/info 字段完整（mode/lanUrls/upload.chunkMb/share.smb/limits）', async () => {
    const r = await req(srv.base, 'GET', '/api/net/info', { token: ctx.tokenA });
    eq(r.status, 200, 'status');
    eq(r.data.version, '2.8.3', 'version');
    eq(r.data.mode, 'lan', 'mode');
    assert(Array.isArray(r.data.lanUrls), 'lanUrls 应为数组');
    eq(r.data.upload.chunkMb, 1, 'upload.chunkMb（MW_CHUNK_MB=1）');
    eq(r.data.upload.maxFileMb, 4096, 'upload.maxFileMb');
    eq(r.data.upload.resumable, true, 'upload.resumable');
    assert(r.data.share && typeof r.data.share.root === 'string', 'share.root');
    assert(r.data.share.smb && typeof r.data.share.smb.paths === 'object', 'share.smb.paths');
    assert(typeof r.data.limits.maxWsPerIp === 'number', 'limits.maxWsPerIp');
    assert(typeof r.data.uptimeSec === 'number', 'uptimeSec');
  });

  await test('/api/tree 带 token 正常（tree/users）', async () => {
    const r = await req(srv.base, 'GET', '/api/tree', { token: ctx.tokenA });
    eq(r.status, 200, 'status');
    assert(Array.isArray(r.data.tree), 'tree 应为数组');
    assert(Array.isArray(r.data.users), 'users 应为数组');
  });

  await test('/api/team 带 token 正常', async () => {
    const r = await req(srv.base, 'GET', '/api/team', { token: ctx.tokenA });
    eq(r.status, 200, 'status');
    assert(Array.isArray(r.data.users), 'users 应为数组');
  });

  await test('未登录访问 /api/share/list 返回 401', async () => {
    const r = await req(srv.base, 'GET', '/api/share/list');
    eq(r.status, 401, 'status');
  });

  await test('路径穿越 /api/share/download?path=../secret 返回 400', async () => {
    const r = await req(srv.base, 'GET', '/api/share/download?path=../secret', { token: ctx.tokenA });
    eq(r.status, 400, 'status');
  });

  await test('路径穿越 /api/share/list?dir=../ 返回 400', async () => {
    const r = await req(srv.base, 'GET', '/api/share/list?dir=../', { token: ctx.tokenA });
    eq(r.status, 400, 'status');
  });

  await test('.mw-uploads 不可列出（list?dir=.mw-uploads → 400）', async () => {
    const r = await req(srv.base, 'GET', '/api/share/list?dir=.mw-uploads', { token: ctx.tokenA });
    eq(r.status, 400, 'status');
  });

  await test('.mw-uploads 内文件不可下载（400）', async () => {
    const r = await req(srv.base, 'GET', '/api/share/download?path=.mw-uploads%2Fu_x.part', { token: ctx.tokenA });
    eq(r.status, 400, 'status');
  });

  await test('/api/share/info 含 wan/upload 字段（契约 6.1）', async () => {
    const r = await req(srv.base, 'GET', '/api/share/info', { token: ctx.tokenA });
    eq(r.status, 200, 'status');
    assert(r.data.wan && typeof r.data.wan.enabled === 'boolean', 'wan.enabled');
    eq(r.data.upload.chunkMb, 1, 'upload.chunkMb');
    eq(r.data.upload.resumable, true, 'upload.resumable');
    assert(Array.isArray(r.data.hostIps), 'hostIps 应为数组');
  });
}

async function runWsTests(srv, ctx) {
  group('4. WebSocket 鉴权、心跳与业务消息');

  await test('无效 token 的 /ws 关闭码 4001', async () => {
    const st = await wsConnect(`ws://127.0.0.1:${srv.port}/ws?token=not-a-valid-token`);
    const c = await waitClose(st, 5000);
    eq(c.code, 4001, 'close code');
  });

  await test('过期 token 的 /ws 关闭码 4002', async () => {
    const secret = readSecret(srv);
    const expired = signToken(secret, {
      v: 1, n: '验收过期', iat: Date.now() - 100000, exp: Date.now() - 1000, jti: '1'.repeat(16),
    });
    const st = await wsConnect(`ws://127.0.0.1:${srv.port}/ws?token=${encodeURIComponent(expired)}`);
    const c = await waitClose(st, 5000);
    eq(c.code, 4002, 'close code');
  });

  let A = null;
  await test('有效 token：先收 snapshot 再收 hello', async () => {
    A = await wsConnect(`ws://127.0.0.1:${srv.port}/ws?token=${encodeURIComponent(ctx.tokenA)}`, { autoPong: true });
    const snap = await waitMsg(A, (m) => m.t === 'snapshot', 4000, 'snapshot');
    const hello = await waitMsg(A, (m) => m.t === 'hello', 4000, 'hello');
    const order = A.messages.map((m) => m.t).filter((t) => t === 'snapshot' || t === 'hello');
    eq(order[0], 'snapshot', '首个业务帧应为 snapshot');
    eq(order[1], 'hello', '第二个业务帧应为 hello');
    assert(snap.payload, 'snapshot.payload 应存在');
    assert(hello.payload && hello.payload.version === '2.8.3', `hello.version=${hello.payload && hello.payload.version}`);
  });

  await test('snapshot 含旧字段 chat/kanban/timer/paste/users/me 与 server 元信息', async () => {
    const snap = A.messages.find((m) => m.t === 'snapshot');
    const p = snap.payload;
    for (const k of ['chat', 'kanban', 'timer', 'paste', 'users', 'me', 'server']) assert(k in p, `snapshot 缺少 ${k}`);
    eq(p.me.nick, '验收A', 'me.nick（以 token 为准）');
    eq(p.server.version, '2.8.3', 'server.version');
    eq(p.server.mode, 'lan', 'server.mode');
    assert(typeof p.server.clientIP === 'string' && p.server.clientIP.length > 0, 'server.clientIP');
  });

  await test('心跳：回 pong 后 ≥3 个周期(>1.5s)连接不断', async () => {
    const before = A.pings;
    await sleep(2200);
    assert(!A.closed, `连接被误杀 closeCode=${A.closeCode}`);
    const got = A.pings - before;
    assert(got >= 3, `2.2s 内仅收到 ${got} 个 ping（MW_PING_MS=500，期望 ≥3）`);
    assert(A.ws.readyState === WebSocket.OPEN, '连接应仍为 OPEN');
  });

  await test('client:hello 设备信息出现在 /api/tree 在线用户中', async () => {
    wsSend(A, { t: 'client:hello', payload: { device: 'E2E-试验设备', ua: 'node-e2e', tz: 'Asia/Shanghai', screen: '1x1' } });
    let found = null;
    for (let i = 0; i < 20 && !found; i += 1) {
      await sleep(100);
      const r = await req(srv.base, 'GET', '/api/tree', { token: ctx.tokenA });
      found = (r.data.users || []).find((u) => u.name === '验收A' && u.online === true && u.device === 'E2E-试验设备');
    }
    assert(found, '在线用户应带 device=E2E-试验设备');
  });

  let B = null;
  await test('第二个连接上线：presence 中两人均在线', async () => {
    const loginB = await req(srv.base, 'POST', '/api/login', { json: { nick: '验收B', code: CODE } });
    eq(loginB.status, 200, '登录 B');
    ctx.tokenB = loginB.data.token;
    ctx.userB = loginB.data.user;
    B = await wsConnect(`ws://127.0.0.1:${srv.port}/ws?token=${encodeURIComponent(ctx.tokenB)}`, { autoPong: true });
    await waitMsg(B, (m) => m.t === 'snapshot', 4000, 'B snapshot');
    const pres = await waitMsg(A, (m) => {
      if (m.t !== 'presence') return false;
      const users = (m.payload && m.payload.users) || [];
      const a = users.find((u) => u.name === '验收A');
      const b = users.find((u) => u.name === '验收B');
      return !!(a && a.online && b && b.online);
    }, 5000, 'presence(两人在线)');
    assert(pres, '未收到两人在线的 presence');
  });

  await test('聊天消息 A→B 与 B→A 均实时互达', async () => {
    const textA = `E2E-CHAT-A2B-${Date.now()}`;
    wsSend(A, { t: 'chat:send', payload: { text: textA } });
    await waitMsg(B, (m) => m.t === 'chat:new' && m.payload && m.payload.text === textA, 4000, `chat(A→B) ${textA}`);
    const textB = `E2E-CHAT-B2A-${Date.now()}`;
    wsSend(B, { t: 'chat:send', payload: { text: textB } });
    await waitMsg(A, (m) => m.t === 'chat:new' && m.payload && m.payload.text === textB, 4000, `chat(B→A) ${textB}`);
  });

  await test('看板卡片新增/移动/删除广播到对端', async () => {
    const title = `E2E-卡片-${Date.now()}`;
    wsSend(A, { t: 'kanban:add', payload: { title, col: 'todo', owner: '验收A', tag: 'e2e' } });
    const created = await waitMsg(B, (m) => m.t === 'kanban:new' && m.payload && m.payload.title === title, 4000, 'kanban:new');
    const id = created.payload.id;
    assert(id, 'kanban:new 应带 id');
    wsSend(A, { t: 'kanban:move', payload: { id, col: 'doing' } });
    const moved = await waitMsg(B, (m) => m.t === 'kanban:move' && m.payload && m.payload.id === id, 4000, 'kanban:move');
    eq(moved.payload.col, 'doing', '移动后列');
    wsSend(A, { t: 'kanban:del', payload: { id } });
    const deleted = await waitMsg(B, (m) => m.t === 'kanban:del' && m.payload && m.payload.id === id, 4000, 'kanban:del');
    eq(deleted.payload.id, id, '删除 id');
  });

  await test('不回 pong 的连接约 MW_DEAD_MS(2s) 后被服务端断开，且不影响正常连接', async () => {
    const t0 = Date.now();
    const C = await wsConnect(`ws://127.0.0.1:${srv.port}/ws?token=${encodeURIComponent(ctx.tokenA)}`, { autoPong: false });
    const c = await waitClose(C, 8000);
    const elapsed = Date.now() - t0;
    assert(elapsed >= 1200, `断开过早(${elapsed}ms)，可能误杀`);
    assert(c.code === 1006 || c.code === 1005, `token 模式超时应 terminate（期望 1006/1005），实际 ${c.code}`);
    assert(!A.closed, '正常回 pong 的连接不应被断开');
    const h = await req(srv.base, 'GET', '/healthz');
    eq(h.status, 200, '服务端应仍健康');
  });

  ctx.wsA = A;
  ctx.wsB = B;
  return undefined;
}

async function runCollabTests(srv, ctx) {
  group('5. 协同编辑（Yjs）与落盘');

  const roomFile = `e2e_sync_${Date.now()}.py`;
  const room = `code/${roomFile}`;
  const docA = new Y.Doc();
  const docB = new Y.Doc();
  let cA = null;
  let cB = null;

  await test('两个 /collab 连接收到全量 state', async () => {
    cA = await wsConnect(`ws://127.0.0.1:${srv.port}/collab?room=${encodeURIComponent(room)}&token=${encodeURIComponent(ctx.tokenA)}`);
    wsSend(cA, { t: 'init' });
    const stA = await waitMsg(cA, (m) => m.t === 'state', 5000, 'collab state(A)');
    Y.applyUpdate(docA, Buffer.from(stA.u, 'base64'));

    cB = await wsConnect(`ws://127.0.0.1:${srv.port}/collab?room=${encodeURIComponent(room)}&token=${encodeURIComponent(ctx.tokenB)}`);
    wsSend(cB, { t: 'init' });
    const stB = await waitMsg(cB, (m) => m.t === 'state', 5000, 'collab state(B)');
    Y.applyUpdate(docB, Buffer.from(stB.u, 'base64'));
  });

  await test('A 发送 Yjs 文本增量 → B 文本一致', async () => {
    docA.getText('code').insert(0, '# E2E 协同标记\n');
    wsSend(cA, { t: 'u', u: Buffer.from(Y.encodeStateAsUpdate(docA)).toString('base64') });
    const upd = await waitMsg(cB, (m) => m.t === 'u', 5000, 'collab update(B)');
    Y.applyUpdate(docB, Buffer.from(upd.u, 'base64'));
    eq(docB.getText('code').toString(), docA.getText('code').toString(), 'B 文本应与 A 一致');
  });

  await test('awareness 帧转发到对端', async () => {
    wsSend(cA, { t: 'a', u: 'aware-e2e' });
    const m = await waitMsg(cB, (x) => x.t === 'a' && x.u === 'aware-e2e', 4000, 'awareness');
    eq(m.u, 'aware-e2e', 'awareness 内容');
  });

  await test('B 增量回传 → A 文本一致', async () => {
    docB.getText('code').insert(docB.getText('code').length, '\n# E2E 尾部标记\n');
    wsSend(cB, { t: 'u', u: Buffer.from(Y.encodeStateAsUpdate(docB)).toString('base64') });
    const upd = await waitMsg(cA, (m) => m.t === 'u', 5000, 'collab update(A)');
    Y.applyUpdate(docA, Buffer.from(upd.u, 'base64'));
    eq(docA.getText('code').toString(), docB.getText('code').toString(), 'A 文本应与 B 一致');
  });

  await test('500ms 防抖后临时 workspace 文件落盘内容一致', async () => {
    await sleep(1000);
    const file = path.join(srv.workDir, 'code', roomFile);
    assert(fs.existsSync(file), `文件未落盘: ${file}`);
    const content = fs.readFileSync(file, 'utf8');
    eq(content, docB.getText('code').toString(), '落盘内容应与协同文本一致');
    assert(content.includes('E2E 协同标记') && content.includes('E2E 尾部标记'), '落盘应含双方标记');
  });

  wsCloseQuiet(cA);
  wsCloseQuiet(cB);
  await sleep(300);
}

async function chunkPut(srv, token, uploadId, offset, buf) {
  return req(srv.base, 'PUT', `/api/share/upload/chunk?uploadId=${encodeURIComponent(uploadId)}&offset=${offset}`, {
    token,
    headers: { 'Content-Type': 'application/octet-stream' },
    body: buf,
  });
}

async function initUpload(srv, token, body) {
  return req(srv.base, 'POST', '/api/share/upload/init', { token, json: body });
}

async function uploadSmall(srv, token, name, data, dir = 'e2e-sub', fingerprint = `e2e-help-${name}`) {
  const init = await initUpload(srv, token, { dir, name, size: data.length, fingerprint });
  eq(init.status, 200, `init(${name})`);
  const id = init.data.uploadId;
  const cs = init.data.chunkSize || MB;
  for (let off = 0; off < data.length; off += cs) {
    const part = data.subarray(off, Math.min(data.length, off + cs));
    const r = await chunkPut(srv, token, id, off, part);
    eq(r.status, 200, `chunk(${name}@${off})`);
  }
  const done = await req(srv.base, 'POST', '/api/share/upload/complete', { token, json: { uploadId: id } });
  eq(done.status, 200, `complete(${name})`);
  return done.data;
}

async function runUploadTests(srv, ctx) {
  group('6. 分片上传与断点续传');

  const dir = 'e2e-sub';
  const bigSize = 2.5 * MB; // 2621440 = 1MB + 1MB + 0.5MB
  const bigData = crypto.randomBytes(bigSize);
  let bigId = '';

  await test('init：uploadId / offset=0 / chunkSize=1MB / dir/name', async () => {
    const r = await initUpload(srv, ctx.tokenA, { dir, name: 'e2e-big.bin', size: bigSize, fingerprint: 'e2e-fp-big' });
    eq(r.status, 200, 'status');
    assert(/^u_[0-9a-f]{16}$/.test(r.data.uploadId || ''), `uploadId=${r.data.uploadId}`);
    eq(r.data.offset, 0, 'offset');
    eq(r.data.chunkSize, MB, 'chunkSize（MW_CHUNK_MB=1）');
    eq(r.data.dir, dir, 'dir');
    eq(r.data.name, 'e2e-big.bin', 'name');
    eq(r.data.resume, false, 'resume');
    bigId = r.data.uploadId;
  });

  await test('上传 3 个分片 + 错误 offset 返回 409 并带服务端 offset', async () => {
    let r = await chunkPut(srv, ctx.tokenA, bigId, 0, bigData.subarray(0, MB));
    eq(r.status, 200, 'chunk1 status');
    eq(r.data.offset, MB, 'chunk1 offset');

    const bad = await chunkPut(srv, ctx.tokenA, bigId, 0, bigData.subarray(0, MB));
    eq(bad.status, 409, '错误 offset 应 409');
    eq(bad.data.offset, MB, '409 应返回服务端当前 offset');

    r = await chunkPut(srv, ctx.tokenA, bigId, MB, bigData.subarray(MB, 2 * MB));
    eq(r.status, 200, 'chunk2 status');
    eq(r.data.offset, 2 * MB, 'chunk2 offset');

    r = await chunkPut(srv, ctx.tokenA, bigId, 2 * MB, bigData.subarray(2 * MB));
    eq(r.status, 200, 'chunk3 status');
    eq(r.data.offset, bigSize, 'chunk3 offset');
  });

  await test('status 查询 offset=文件大小', async () => {
    const r = await req(srv.base, 'GET', `/api/share/upload/status?uploadId=${encodeURIComponent(bigId)}`, { token: ctx.tokenA });
    eq(r.status, 200, 'status');
    eq(r.data.offset, bigSize, 'offset');
    eq(r.data.size, bigSize, 'size');
    eq(r.data.name, 'e2e-big.bin', 'name');
    eq(r.data.dir, dir, 'dir');
  });

  await test('complete 落盘字节一致，并广播 share:changed 到在线 WS', async () => {
    const bcast = waitMsg(ctx.wsA, (m) => m.t === 'share:changed' && String((m.payload && m.payload.name) || '').includes('e2e-big.bin'), 5000, 'share:changed');
    const r = await req(srv.base, 'POST', '/api/share/upload/complete', { token: ctx.tokenA, json: { uploadId: bigId } });
    eq(r.status, 200, 'status');
    eq(r.data.path, `${dir}/e2e-big.bin`, 'path');
    eq(r.data.size, bigSize, 'size');
    const abs = path.join(srv.shareDir, dir, 'e2e-big.bin');
    assert(fs.existsSync(abs), `文件未落盘: ${abs}`);
    eq(sha256(fs.readFileSync(abs)), sha256(bigData), '落盘 sha256');
    await bcast;
  });

  await test('list 可见上传文件，且 .mw-uploads / 隐藏项不出现', async () => {
    const r = await req(srv.base, 'GET', `/api/share/list?dir=${dir}`, { token: ctx.tokenA });
    eq(r.status, 200, 'status');
    assert((r.data.files || []).some((f) => f.name === 'e2e-big.bin'), 'list 应包含 e2e-big.bin');
    const root = await req(srv.base, 'GET', '/api/share/list', { token: ctx.tokenA });
    eq(root.status, 200, 'root status');
    const names = [...(root.data.files || []), ...(root.data.dirs || [])].map((x) => x.name);
    assert(!names.some((n) => n.startsWith('.')), `根目录不应列出隐藏项: ${names.join(',')}`);
    assert(!names.includes('.mw-uploads'), '.mw-uploads 不应出现在 list');
  });

  await test('Range 下载返回 206 且内容正确', async () => {
    const p = `/api/share/download?path=${encodeURIComponent(`${dir}/e2e-big.bin`)}`;
    const r = await req(srv.base, 'GET', p, { token: ctx.tokenA, headers: { Range: 'bytes=100-199' } });
    eq(r.status, 206, 'status');
    eq(r.headers.get('content-range'), `bytes 100-199/${bigSize}`, 'content-range');
    eq(r.buf.length, 100, 'body 长度');
    assert(r.buf.equals(bigData.subarray(100, 200)), 'Range 内容应与源文件一致');
  });

  await test('?token= 下载 200 且内容一致；cookie 下载同样可用', async () => {
    const p = `/api/share/download?path=${encodeURIComponent(`${dir}/e2e-big.bin`)}`;
    const r1 = await req(srv.base, 'GET', `${p}&token=${encodeURIComponent(ctx.tokenA)}`);
    eq(r1.status, 200, '?token= status');
    eq(r1.buf.length, bigSize, '?token= 长度');
    eq(sha256(r1.buf), sha256(bigData), '?token= sha256');

    const r2 = await req(srv.base, 'GET', p, { cookie: ctx.tokenA });
    eq(r2.status, 200, 'cookie status');
    eq(sha256(r2.buf), sha256(bigData), 'cookie sha256');
  });

  await test('同 fingerprint 重新 init 命中续传（offset>0）并完成', async () => {
    const resumeSize = 1.5 * MB; // 1572864 = 1MB + 0.5MB
    const resumeData = crypto.randomBytes(resumeSize);
    const fp = 'e2e-fp-resume';
    const init1 = await initUpload(srv, ctx.tokenA, { dir, name: 'e2e-resume.bin', size: resumeSize, fingerprint: fp });
    eq(init1.status, 200, 'init1');
    const rid = init1.data.uploadId;
    let r = await chunkPut(srv, ctx.tokenA, rid, 0, resumeData.subarray(0, MB));
    eq(r.status, 200, 'chunk1');

    const st = await req(srv.base, 'GET', `/api/share/upload/status?fingerprint=${fp}&dir=${dir}&name=e2e-resume.bin&size=${resumeSize}`, { token: ctx.tokenA });
    eq(st.status, 200, 'status by fingerprint');
    eq(st.data.uploadId, rid, 'fingerprint 应命中同一 uploadId');
    eq(st.data.offset, MB, '指纹查询 offset');

    const init2 = await initUpload(srv, ctx.tokenA, { dir, name: 'e2e-resume.bin', size: resumeSize, fingerprint: fp });
    eq(init2.status, 200, 'init2');
    eq(init2.data.uploadId, rid, '续传应复用 uploadId');
    eq(init2.data.offset, MB, '续传 offset');
    eq(init2.data.resume, true, 'resume=true');

    r = await chunkPut(srv, ctx.tokenA, rid, MB, resumeData.subarray(MB));
    eq(r.status, 200, 'chunk2');
    const done = await req(srv.base, 'POST', '/api/share/upload/complete', { token: ctx.tokenA, json: { uploadId: rid } });
    eq(done.status, 200, 'complete');
    const abs = path.join(srv.shareDir, dir, 'e2e-resume.bin');
    assert(fs.existsSync(abs), '续传文件未落盘');
    eq(sha256(fs.readFileSync(abs)), sha256(resumeData), '续传文件 sha256');
  });

  await test('abort 删除 .part 与元数据', async () => {
    const init = await initUpload(srv, ctx.tokenA, { dir, name: 'e2e-abort.bin', size: MB, fingerprint: 'e2e-fp-abort' });
    eq(init.status, 200, 'init');
    const id = init.data.uploadId;
    const part = path.join(srv.shareDir, '.mw-uploads', `${id}.part`);
    const meta = path.join(srv.shareDir, '.mw-uploads', `${id}.json`);
    const r = await chunkPut(srv, ctx.tokenA, id, 0, Buffer.alloc(512 * 1024, 7));
    eq(r.status, 200, 'chunk');
    assert(fs.existsSync(part) && fs.existsSync(meta), '分片与元数据应存在');
    const abort = await req(srv.base, 'DELETE', `/api/share/upload/abort?uploadId=${encodeURIComponent(id)}`, { token: ctx.tokenA });
    eq(abort.status, 200, 'abort status');
    assert(!fs.existsSync(part), '.part 应被删除');
    assert(!fs.existsSync(meta), '.json 元数据应被删除');
    const st = await req(srv.base, 'GET', `/api/share/upload/status?uploadId=${encodeURIComponent(id)}`, { token: ctx.tokenA });
    eq(st.status, 200, 'status');
    eq(st.data.uploadId, null, 'abort 后 status 应无记录');
    eq(st.data.offset, 0, 'abort 后 offset');
  });

  await test('分片接口未登录返回 401', async () => {
    const r = await req(srv.base, 'PUT', '/api/share/upload/chunk?uploadId=u_0000000000000000&offset=0', {
      headers: { 'Content-Type': 'application/octet-stream' },
      body: Buffer.from('x'),
    });
    eq(r.status, 401, 'status');
  });

  await test('非法 init 参数（dir/name 穿越、超大 size）返回 400', async () => {
    const cases = [
      { dir: '../x', name: 'a.txt', size: 1, fingerprint: 'x1' },
      { dir, name: '..', size: 1, fingerprint: 'x2' },
      { dir, name: '.hidden', size: 1, fingerprint: 'x3' },
      { dir, name: 'a.bin', size: 4097 * MB, fingerprint: 'x4' },
    ];
    for (const c of cases) {
      const r = await initUpload(srv, ctx.tokenA, c);
      eq(r.status, 400, `init(${JSON.stringify(c.name || c.dir)}) 应 400，实际 ${r.status}`);
    }
  });

  await test('单片超 chunkSize 返回 413', async () => {
    const init = await initUpload(srv, ctx.tokenA, { dir, name: 'e2e-toolarge.bin', size: 2 * MB, fingerprint: 'e2e-fp-toolarge' });
    eq(init.status, 200, 'init');
    const id = init.data.uploadId;
    let r;
    try {
      r = await chunkPut(srv, ctx.tokenA, id, 0, crypto.randomBytes(1.5 * MB));
    } finally {
      await req(srv.base, 'DELETE', `/api/share/upload/abort?uploadId=${encodeURIComponent(id)}`, { token: ctx.tokenA });
    }
    eq(r.status, 413, `超大分片应 413，实际 ${r.status}`);
  });

  // ---- v0.4.1 sanitizeSeg 修复后的回归用例：合法名称必须继续可用 ----
  await test('合法中文文件名可正常分片上传并落盘', async () => {
    const data = Buffer.from('中文文件内容 v0.4.0 验收');
    const done = await uploadSmall(srv, ctx.tokenA, '验收 报告.bin', data, dir, 'e2e-fp-cn');
    eq(done.path, `${dir}/验收 报告.bin`, 'path');
    const abs = path.join(srv.shareDir, dir, '验收 报告.bin');
    assert(fs.existsSync(abs), `中文文件名未落盘: ${abs}`);
    eq(fs.readFileSync(abs, 'utf8'), data.toString('utf8'), '落盘内容');
  });

  await test('合法中文名 rename 成功', async () => {
    const data = Buffer.from('rename-cn');
    await uploadSmall(srv, ctx.tokenA, '验收 原名.bin', data, dir, 'e2e-fp-cn-ren');
    const r = await req(srv.base, 'POST', '/api/share/rename', {
      token: ctx.tokenA,
      json: { path: `${dir}/验收 原名.bin`, name: '验收 新名.bin' },
    });
    eq(r.status, 200, 'status');
    eq(r.data.path, `${dir}/验收 新名.bin`, 'path');
    assert(fs.existsSync(path.join(srv.shareDir, dir, '验收 新名.bin')), '中文新名未落盘');
  });

  await test('安全：Windows 归一化名称（".. " / "a. " / "CON.txt" / "LPT1"）被拒绝 400', async () => {
    for (const name of ['.. ', 'a. ', 'CON.txt', 'LPT1', 'nul.bin', 'aux']) {
      const r = await initUpload(srv, ctx.tokenA, { dir, name, size: 1, fingerprint: `e2e-fp-reserved-${name}` });
      eq(r.status, 400, `name=${JSON.stringify(name)} 应 400，实际 ${r.status}`);
    }
  });

  await test('旧 multer 单文件上传正常（中文文件名，落盘在共享根内）', async () => {
    const fname = '验收 小文件.txt';
    const fd = new FormData();
    fd.append('file', new File([Buffer.from('legacy-ok')], fname), fname);
    const res = await fetch(`${srv.base}/api/share/upload?dir=${encodeURIComponent(dir)}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ctx.tokenA}` },
      body: fd,
    });
    const body = await res.json();
    eq(res.status, 200, 'status');
    assert(body && body.ok === true, `body=${JSON.stringify(body)}`);
    const abs = path.join(srv.shareDir, dir, body.name);
    assert(abs.startsWith(path.join(srv.shareDir, dir)), `必须位于共享根内: ${abs}`);
    assert(fs.existsSync(abs), `旧上传文件未落盘: ${abs}`);
    eq(fs.readFileSync(abs, 'utf8'), 'legacy-ok', '内容');
  });

  await test('安全：分片 name 反斜杠穿越必须被拒绝（期望 400）', async () => {
    const escapeName = `a\\..\\..\\..\\e2e-escape-${Date.now()}.txt`;
    const expectedEscape = path.join(srv.shareDir, dir, escapeName); // 规范化后应落在共享根之外
    const r = await initUpload(srv, ctx.tokenA, { dir, name: escapeName, size: 9, fingerprint: 'e2e-fp-escape' });
    if (r.status === 400) {
      assert(!fs.existsSync(expectedEscape), '拒绝后不应产生越界文件');
      return;
    }
    let detail = `init 返回 ${r.status}，未拒绝 name=${JSON.stringify(escapeName)}`;
    if (r.data && r.data.ok && r.data.uploadId) {
      const id = r.data.uploadId;
      const c = await chunkPut(srv, ctx.tokenA, id, 0, Buffer.from('PWNED-E2E'));
      const done = await req(srv.base, 'POST', '/api/share/upload/complete', { token: ctx.tokenA, json: { uploadId: id } });
      if (fs.existsSync(expectedEscape)) {
        detail += `；越界落盘成功 ${expectedEscape}（内容=${JSON.stringify(fs.readFileSync(expectedEscape, 'utf8'))}，chunk=${c.status}，complete=${done.status}）`;
        try { fs.unlinkSync(expectedEscape); } catch { /* ignore */ }
      } else {
        detail += `；chunk=${c.status}，complete=${done.status}，未在预期越界路径找到文件`;
      }
    }
    throw new Error(`分片上传文件名未拦截反斜杠路径穿越：${detail}`);
  });

  await test('安全：rename 反斜杠穿越必须被拒绝（期望 400）', async () => {
    await uploadSmall(srv, ctx.tokenA, 'e2e-ren-src.txt', Buffer.from('rename-src'), dir, 'e2e-fp-ren-src');
    const escapeName = `b\\..\\..\\..\\e2e-ren-escape-${Date.now()}.txt`;
    const expectedEscape = path.join(srv.shareDir, dir, escapeName);
    const r = await req(srv.base, 'POST', '/api/share/rename', {
      token: ctx.tokenA,
      json: { path: `${dir}/e2e-ren-src.txt`, name: escapeName },
    });
    if (r.status === 400) {
      assert(!fs.existsSync(expectedEscape), '拒绝后不应产生越界文件');
      return;
    }
    let detail = `rename 返回 ${r.status}，未拒绝 name=${JSON.stringify(escapeName)}`;
    if (fs.existsSync(expectedEscape)) {
      detail += `；越界移动成功 ${expectedEscape}`;
      try { fs.unlinkSync(expectedEscape); } catch { /* ignore */ }
    }
    throw new Error(`rename 文件名未拦截反斜杠路径穿越：${detail}`);
  });
}

async function runLanTests(srv) {
  group('7. 局域网模式兼容（PORT=18086，无 MW_PUBLIC_URL）');

  await test('LAN 实例 /api/server/info mode=lan', async () => {
    const r = await req(srv.base, 'GET', '/api/server/info');
    eq(r.status, 200, 'status');
    eq(r.data.mode, 'lan', 'mode');
    eq(r.data.version, '2.8.3', 'version');
  });

  let ws = null;
  await test('旧鉴权 ?code=&nick= 连 /ws 正常收到 snapshot（不被 4001 拒绝）', async () => {
    ws = await wsConnect(`ws://127.0.0.1:${srv.port}/ws?code=${CODE}&nick=${encodeURIComponent('局域网验证')}`);
    await waitMsg(ws, (m) => m.t === 'snapshot', 4000, 'LAN snapshot');
    assert(!ws.closed, `LAN 旧 code 连接不应被关闭 closeCode=${ws.closeCode}`);
  });

  await test('legacy 连接不回 pong 也不会被心跳踢（契约：旧客户端不强制踢）', async () => {
    await sleep(2200);
    assert(!ws.closed, `legacy 连接被误杀 closeCode=${ws.closeCode}`);
    assert(ws.pings >= 2, `legacy 连接应收到心跳 ping，实际 ${ws.pings}`);
  });

  await test('旧 ?code= HTTP 鉴权兼容（/api/share/list 200）', async () => {
    const r = await req(srv.base, 'GET', `/api/share/list?code=${CODE}&nick=${encodeURIComponent('局域网验证')}`);
    eq(r.status, 200, 'status');
    assert(r.data && r.data.ok === true, 'ok 应为 true');
  });

  wsCloseQuiet(ws);
  await sleep(200);
}

async function runWanTests(srv) {
  group('8. 公网模式（PORT=18087，MW_PUBLIC_URL=https://example.test）');

  await test('WAN 实例 /api/server/info mode=wan/publicUrl 且下发 HSTS', async () => {
    const r = await req(srv.base, 'GET', '/api/server/info');
    eq(r.status, 200, 'status');
    eq(r.data.mode, 'wan', 'mode');
    eq(r.data.publicUrl, 'https://example.test', 'publicUrl');
    eq(r.data.tls, false, 'tls（隧道场景不启用本地 TLS）');
    assert(/max-age=15552000/.test(r.headers.get('strict-transport-security') || ''), `HSTS=${r.headers.get('strict-transport-security')}`);
  });

  await test('WAN 模式拒绝 ?code= 旧鉴权（WS close 4001）', async () => {
    const ws = await wsConnect(`ws://127.0.0.1:${srv.port}/ws?code=${CODE}&nick=${encodeURIComponent('公网验证')}`, { autoPong: true });
    const c = await waitClose(ws, 6000);
    eq(c.code, 4001, 'close code');
  });

  await test('WAN 模式 token 登录可正常连接并收 snapshot，cookie 带 Secure', async () => {
    const login = await req(srv.base, 'POST', '/api/login', { json: { nick: '公网验证', code: CODE } });
    eq(login.status, 200, 'login');
    assert(/Secure/i.test(login.setCookie), `WAN cookie 应带 Secure: ${login.setCookie}`);
    const ws = await wsConnect(`ws://127.0.0.1:${srv.port}/ws?token=${encodeURIComponent(login.data.token)}`, { autoPong: true });
    const snap = await waitMsg(ws, (m) => m.t === 'snapshot', 5000, 'WAN snapshot');
    eq(snap.payload.server.mode, 'wan', 'snapshot.server.mode');
    wsCloseQuiet(ws);
    await sleep(150);
  });
}

async function runRateLimitTests(srv) {
  group('9. 登录限流（主实例最后执行，避免锁死测试自身 IP）');

  await test('连续错 5 次：前 4 次 401，第 5 次 429 且 retryAfter/Retry-After > 0', async () => {
    const statuses = [];
    for (let i = 0; i < 5; i += 1) {
      const r = await req(srv.base, 'POST', '/api/login', { json: { nick: '限流验证', code: '000000' } });
      statuses.push(r.status);
      if (i < 4) {
        eq(r.status, 401, `第 ${i + 1} 次失败应为 401（statuses=${statuses.join(',')}）`);
      } else {
        eq(r.status, 429, `第 5 次失败应为 429（statuses=${statuses.join(',')}）`);
        assert(r.data && r.data.retryAfter > 0, `retryAfter=${r.data && r.data.retryAfter}`);
        assert(Number(r.headers.get('retry-after')) > 0, `Retry-After=${r.headers.get('retry-after')}`);
      }
    }
  });

  await test('锁定期内即使口令正确也返回 429', async () => {
    const r = await req(srv.base, 'POST', '/api/login', { json: { nick: '限流验证', code: CODE } });
    eq(r.status, 429, 'status');
    assert(r.data && r.data.retryAfter > 0, `retryAfter=${r.data && r.data.retryAfter}`);
  });

  await test('锁定期（5s）到期后可重新登录成功', async () => {
    await sleep(5400);
    const r = await req(srv.base, 'POST', '/api/login', { json: { nick: '限流验证', code: CODE } });
    eq(r.status, 200, 'status');
    assert(r.data && typeof r.data.token === 'string' && r.data.token.length > 10, '应返回新 token');
  });

  await test('限流测试后服务仍健康', async () => {
    const h = await req(srv.base, 'GET', '/healthz');
    eq(h.status, 200, 'healthz status');
  });
}

/* ========================= P0 安全加固（契约 §11） ========================= */

/** 登录并返回 {token,user}（P0 用例统一入口；失败直接抛断言） */
async function loginAs(srv, nick, code = CODE) {
  const r = await req(srv.base, 'POST', '/api/login', { json: { nick, code } });
  eq(r.status, 200, `登录(${nick})`);
  assert(r.data && typeof r.data.token === 'string' && r.data.token.length > 0, `${nick} 未获得 token`);
  return r.data;
}

/** P0 运行策略与资源限制：owner 专属运行、超时终止、并发拒绝 */
async function runP0RunPolicyTests(srv, ctx) {
  group('11. P0 运行策略与资源限制（MW_RUN_POLICY=owner / 超时 2s / 并发 1）');
  ctx.ownerNick = 'P0队长';
  ctx.memberNick = 'P0成员';

  await test('队长认领成功，member 以普通成员上线', async () => {
    const owner = await loginAs(srv, ctx.ownerNick);
    ctx.ownerToken = owner.token;
    ctx.ownerWs = await wsConnect(`ws://127.0.0.1:${srv.port}/ws?token=${encodeURIComponent(owner.token)}`, { autoPong: true });
    await waitMsg(ctx.ownerWs, (m) => m.t === 'snapshot', 4000, 'owner snapshot');
    wsSend(ctx.ownerWs, { t: 'team:claim', payload: {} });
    const ack = await waitMsg(ctx.ownerWs, (m) => m.t === 'team:ack', 4000, 'team:ack(claim)');
    eq(ack.payload.ok, true, 'team:claim 应成功');
    const member = await loginAs(srv, ctx.memberNick);
    ctx.memberToken = member.token;
    eq(member.user.role, 'member', 'member 角色');
    ctx.memberWs = await wsConnect(`ws://127.0.0.1:${srv.port}/ws?token=${encodeURIComponent(member.token)}`, { autoPong: true });
    await waitMsg(ctx.memberWs, (m) => m.t === 'snapshot', 4000, 'member snapshot');
  });

  await test('/api/net/info 增补 runPolicy=owner / runTimeoutMs=2000 / trashDays=30 / features', async () => {
    const r = await req(srv.base, 'GET', '/api/net/info', { token: ctx.ownerToken });
    eq(r.status, 200, 'status');
    eq(r.data.runPolicy, 'owner', 'runPolicy');
    eq(r.data.runTimeoutMs, 2000, 'runTimeoutMs');
    eq(r.data.trashDays, 30, 'trashDays');
    for (const f of ['trash', 'audit', 'run-policy']) assert(r.data.features.includes(f), `features 缺少 ${f}`);
  });

  await test('准备运行用脚本（code/p0_run.py、code/p0_sleep.py）', async () => {
    const dir = path.join(srv.workDir, 'code');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'p0_run.py'), 'print("p0-ok")\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'p0_sleep.py'), [
      'import os, time',
      'print("sleep-start", flush=True)',
      'time.sleep(6)',
      'marker = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "data", "p0_survived.txt")',
      'open(marker, "w", encoding="utf-8").write("alive")',
      'print("sleep-done", flush=True)',
    ].join('\n'), 'utf8');
    assert(fs.existsSync(path.join(dir, 'p0_run.py')) && fs.existsSync(path.join(dir, 'p0_sleep.py')), '运行脚本未创建');
  });

  await test('member 发 run:exec → run:denied（payload.msg 存在、policy=owner）', async () => {
    wsSend(ctx.memberWs, { t: 'run:exec', payload: { id: 'p0-deny-1', rel: 'code/p0_run.py' } });
    const d = await waitMsg(ctx.memberWs, (m) => m.t === 'run:denied', 5000, 'run:denied');
    assert(d.payload && typeof d.payload.msg === 'string' && d.payload.msg.length > 0, 'payload.msg 应存在');
    eq(d.payload.policy, 'owner', 'payload.policy');
  });

  await test('被拒绝的 member 未触发 run:start/run:out（不启动进程）', async () => {
    await sleep(700);
    const hit = [...ctx.memberWs.messages, ...ctx.ownerWs.messages].filter((m) =>
      (m.t === 'run:start' || m.t === 'run:out') && m.payload && m.payload.id === 'p0-deny-1');
    eq(hit.length, 0, '被拒请求不应产生运行消息');
  });

  await test('owner 发 run:exec → run:start（timeoutMs/deadline）→ run:end（未超时）', async () => {
    wsSend(ctx.ownerWs, { t: 'run:exec', payload: { id: 'p0-ok-1', rel: 'code/p0_run.py' } });
    const st = await waitMsg(ctx.ownerWs, (m) => m.t === 'run:start' && m.payload && m.payload.id === 'p0-ok-1', 6000, 'run:start(ok)');
    eq(st.payload.timeoutMs, 2000, 'timeoutMs');
    assert(typeof st.payload.deadline === 'number' && st.payload.deadline > 0, 'deadline 应为数字');
    assert(st.payload.deadline > Date.now() - 5000, 'deadline 应接近当前时间');
    eq(st.payload.by, ctx.ownerNick, 'payload.by');
    const end = await waitMsg(ctx.ownerWs, (m) => m.t === 'run:end' && m.payload && m.payload.id === 'p0-ok-1', 9000, 'run:end(ok)');
    eq(end.payload.code, 0, 'code');
    eq(end.payload.timedOut, false, 'timedOut');
  });

  await test('超时脚本：2s 到点 run:end timedOut=true', async () => {
    wsSend(ctx.ownerWs, { t: 'run:exec', payload: { id: 'p0-timeout-1', rel: 'code/p0_sleep.py' } });
    await waitMsg(ctx.ownerWs, (m) => m.t === 'run:start' && m.payload && m.payload.id === 'p0-timeout-1', 6000, 'run:start(timeout)');
    const t0 = Date.now();
    const end = await waitMsg(ctx.ownerWs, (m) => m.t === 'run:end' && m.payload && m.payload.id === 'p0-timeout-1', 10000, 'run:end(timeout)');
    eq(end.payload.timedOut, true, 'timedOut');
    const elapsed = Date.now() - t0;
    assert(elapsed >= 1200 && elapsed <= 6500, `超时终止耗时异常: ${elapsed}ms`);
  });

  await test('超时后进程树确实被 kill（脚本 6s 后写标记文件未生成）', async () => {
    await sleep(4500);
    const marker = path.join(srv.workDir, 'data', 'p0_survived.txt');
    assert(!fs.existsSync(marker), `标记文件已生成，说明超时进程未被 kill: ${marker}`);
  });

  await test('并发两次 run:exec：仅一次启动，另一次 run:denied（并发超限）', async () => {
    const from = ctx.ownerWs.messages.length;
    wsSend(ctx.ownerWs, { t: 'run:exec', payload: { id: 'p0-c1', rel: 'code/p0_sleep.py' } });
    wsSend(ctx.ownerWs, { t: 'run:exec', payload: { id: 'p0-c2', rel: 'code/p0_sleep.py' } });
    let started = null;
    let denied = null;
    for (let i = 0; i < 30 && !(started && denied); i += 1) {
      await sleep(120);
      const msgs = ctx.ownerWs.messages.slice(from);
      started = started || msgs.find((m) => m.t === 'run:start' && m.payload && (m.payload.id === 'p0-c1' || m.payload.id === 'p0-c2'));
      denied = denied || msgs.find((m) => m.t === 'run:denied');
    }
    assert(started, '应有一次运行启动');
    assert(denied, '应有并发拒绝');
    assert(/已有运行任务/.test((denied.payload && denied.payload.msg) || ''), `denied.msg=${denied.payload && denied.payload.msg}`);
    eq(denied.payload.policy, 'owner', 'denied.policy');
    const startedId = started.payload.id;
    const otherId = startedId === 'p0-c1' ? 'p0-c2' : 'p0-c1';
    assert(!ctx.ownerWs.messages.some((m) => m.t === 'run:start' && m.payload && m.payload.id === otherId), '被拒 id 不应启动');
    wsSend(ctx.ownerWs, { t: 'run:kill', payload: { id: startedId } });
    await waitMsg(ctx.ownerWs, (m) => m.t === 'run:end' && m.payload && m.payload.id === startedId, 9000, 'run:end(kill)');
    await sleep(400);
    assert(!ctx.ownerWs.messages.some((m) => m.t === 'run:start' && m.payload && m.payload.id === otherId), '被拒 id 之后也不应启动');
  });

  await test('运行测试后服务仍健康', async () => {
    const h = await req(srv.base, 'GET', '/healthz');
    eq(h.status, 200, 'status');
  });
}

/** P0 回收站：删除入回收站、列表字段、恢复、owner 专属 purge */
async function runP0TrashTests(srv, ctx) {
  group('12. P0 共享文件回收站（list / restore / purge 权限）');
  const dir = 'p0-trash';
  const name = 'p0-trash.txt';
  const rel = `${dir}/${name}`;
  const data = Buffer.from(`P0-TRASH-CONTENT-${Date.now()}`, 'utf8');
  let trashId = '';

  await test('上传文件成功且出现在共享列表', async () => {
    await uploadSmall(srv, ctx.ownerToken, name, data, dir, `p0-trash-fp-${Date.now()}`);
    const l = await req(srv.base, 'GET', `/api/share/list?dir=${dir}`, { token: ctx.ownerToken });
    eq(l.status, 200, 'list status');
    assert((l.data.files || []).some((f) => f.name === name), 'list 应包含上传文件');
  });

  await test('DELETE /api/share/delete → trashed:true 且返回 id', async () => {
    const r = await req(srv.base, 'DELETE', `/api/share/delete?path=${encodeURIComponent(rel)}`, { token: ctx.ownerToken });
    eq(r.status, 200, 'status');
    eq(r.data.trashed, true, 'trashed');
    assert(typeof r.data.id === 'string' && r.data.id.length > 0, 'id 应存在');
    trashId = r.data.id;
  });

  await test('删除后共享列表不含该文件，下载返回 404', async () => {
    const l = await req(srv.base, 'GET', `/api/share/list?dir=${dir}`, { token: ctx.ownerToken });
    assert(!(l.data.files || []).some((f) => f.name === name), '已删除文件不应出现在列表');
    const d = await req(srv.base, 'GET', `/api/share/download?path=${encodeURIComponent(rel)}`, { token: ctx.ownerToken });
    eq(d.status, 404, 'download status');
  });

  await test('trash/list 条目字段齐全（id/path/name/size/deletedBy/deletedAt）', async () => {
    const r = await req(srv.base, 'GET', '/api/share/trash/list', { token: ctx.ownerToken });
    eq(r.status, 200, 'status');
    const it = (r.data.items || []).find((x) => x.id === trashId);
    assert(it, '未找到回收站条目');
    eq(it.path, rel, 'path');
    eq(it.name, name, 'name');
    eq(it.size, data.length, 'size');
    eq(it.deletedBy, ctx.ownerNick, 'deletedBy');
    assert(typeof it.deletedAt === 'number' && it.deletedAt > 0, 'deletedAt');
  });

  await test('.trash 不出现在共享根列表', async () => {
    const r = await req(srv.base, 'GET', '/api/share/list', { token: ctx.ownerToken });
    const names = [...(r.data.files || []), ...(r.data.dirs || [])].map((x) => x.name);
    assert(!names.includes('.trash'), '.trash 不应出现在列表');
  });

  await test('restore 恢复文件且内容一致', async () => {
    const r = await req(srv.base, 'POST', '/api/share/trash/restore', { token: ctx.ownerToken, json: { id: trashId } });
    eq(r.status, 200, 'status');
    eq(r.data.path, rel, 'path');
    const d = await req(srv.base, 'GET', `/api/share/download?path=${encodeURIComponent(rel)}`, { token: ctx.ownerToken });
    eq(d.status, 200, 'download status');
    assert(d.buf.equals(data), '恢复后内容应与上传一致');
  });

  await test('再次删除后 member 执行 purge 返回 403', async () => {
    const del = await req(srv.base, 'DELETE', `/api/share/delete?path=${encodeURIComponent(rel)}`, { token: ctx.ownerToken });
    eq(del.status, 200, 'delete status');
    trashId = del.data.id;
    const p = await req(srv.base, 'POST', '/api/share/trash/purge', { token: ctx.memberToken, json: { id: trashId } });
    eq(p.status, 403, 'status');
  });

  await test('owner purge 指定 id 成功，条目消失', async () => {
    const p = await req(srv.base, 'POST', '/api/share/trash/purge', { token: ctx.ownerToken, json: { id: trashId } });
    eq(p.status, 200, 'status');
    eq(p.data.removed, 1, 'removed');
    const l = await req(srv.base, 'GET', '/api/share/trash/list', { token: ctx.ownerToken });
    assert(!(l.data.items || []).some((x) => x.id === trashId), '条目应已清除');
  });

  await test('owner purge 空 body 清空回收站（removed>=1）', async () => {
    const data2 = Buffer.from('P0-TRASH-SECOND', 'utf8');
    await uploadSmall(srv, ctx.ownerToken, 'p0-trash-2.txt', data2, dir, `p0-trash-fp2-${Date.now()}`);
    const del = await req(srv.base, 'DELETE', `/api/share/delete?path=${encodeURIComponent(`${dir}/p0-trash-2.txt`)}`, { token: ctx.ownerToken });
    eq(del.status, 200, 'delete2 status');
    const p = await req(srv.base, 'POST', '/api/share/trash/purge', { token: ctx.ownerToken, json: {} });
    eq(p.status, 200, 'purge status');
    assert(typeof p.data.removed === 'number' && p.data.removed >= 1, `removed=${p.data.removed}`);
    const l = await req(srv.base, 'GET', '/api/share/trash/list', { token: ctx.ownerToken });
    eq((l.data.items || []).length, 0, '回收站应为空');
  });
}

/** P0 token 吊销与成员移除：在线 4003、重连 4002 revoked、unrevoke 恢复 */
async function runP0RevocationTests(srv, ctx) {
  group('13. P0 token 吊销与成员移除（4003 removed / 4002 revoked / unrevoke）');

  await test('移除前 member 的 /collab 连接正常（收到 state）', async () => {
    ctx.memberCollab = await wsConnect(`ws://127.0.0.1:${srv.port}/collab?room=${encodeURIComponent('code/p0_collab.py')}&token=${encodeURIComponent(ctx.memberToken)}`);
    wsSend(ctx.memberCollab, { t: 'init' });
    await waitMsg(ctx.memberCollab, (m) => m.t === 'state', 5000, 'member collab state');
  });

  await test('owner 移除 member：team:ack ok', async () => {
    wsSend(ctx.ownerWs, { t: 'team:remove', payload: { name: ctx.memberNick } });
    const ack = await waitMsg(ctx.ownerWs, (m) => m.t === 'team:ack' && /已移除|移除/.test((m.payload && m.payload.msg) || ''), 5000, 'team:ack(remove)');
    eq(ack.payload.ok, true, 'ok');
  });

  await test('在线 member 的 /ws 被 close 4003 removed', async () => {
    const c = await waitClose(ctx.memberWs, 6000);
    eq(c.code, 4003, 'close code');
    assert(c.reason.includes('removed'), `reason=${c.reason}`);
  });

  await test('在线 member 的 /collab 被 close 4003 removed', async () => {
    const c = await waitClose(ctx.memberCollab, 6000);
    eq(c.code, 4003, 'close code');
    assert(c.reason.includes('removed'), `reason=${c.reason}`);
  });

  await test('旧 token 访问 /api/session 返回 401 error/code=revoked', async () => {
    const r = await req(srv.base, 'GET', '/api/session', { token: ctx.memberToken });
    eq(r.status, 401, 'status');
    eq(r.data.error, 'revoked', 'error');
    eq(r.data.code, 'revoked', 'code');
  });

  await test('旧 token 重连 /ws → close 4002 reason revoked', async () => {
    const c = await wsClosed(`ws://127.0.0.1:${srv.port}/ws?token=${encodeURIComponent(ctx.memberToken)}`);
    eq(c.code, 4002, 'close code');
    eq(c.reason, 'revoked', 'reason');
  });

  await test('旧 token 重连 /collab → close 4002 reason revoked', async () => {
    const c = await wsClosed(`ws://127.0.0.1:${srv.port}/collab?room=${encodeURIComponent('code/p0_collab.py')}&token=${encodeURIComponent(ctx.memberToken)}`);
    eq(c.code, 4002, 'close code');
    eq(c.reason, 'revoked', 'reason');
  });

  await test('吊销名单持久化 runtime/revoked.json（names[昵称]={at,by}）', async () => {
    const f = path.join(srv.runtimeDir, 'revoked.json');
    assert(fs.existsSync(f), 'revoked.json 应存在');
    const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    const rec = j && j.names && j.names[ctx.memberNick];
    assert(rec && typeof rec.at === 'number' && rec.by === ctx.ownerNick, `revoked=${JSON.stringify(j)}`);
  });

  await test('team:add 重新邀请 → 自动 unrevoke，重新登录成功', async () => {
    wsSend(ctx.ownerWs, { t: 'team:add', payload: { name: ctx.memberNick } });
    const ack = await waitMsg(ctx.ownerWs, (m) => m.t === 'team:ack' && /添加队员/.test((m.payload && m.payload.msg) || ''), 5000, 'team:ack(add)');
    eq(ack.payload.ok, true, 'ok');
    assert(/解除吊销/.test(ack.payload.msg || ''), `msg=${ack.payload.msg}`);
    const again = await loginAs(srv, ctx.memberNick);
    ctx.memberToken2 = again.token;
    const s = await req(srv.base, 'GET', '/api/session', { token: ctx.memberToken2 });
    eq(s.status, 200, '新 token 应可用');
  });

  await test('unrevoke 后旧 token 也恢复可用，吊销名单已移除该昵称', async () => {
    const r = await req(srv.base, 'GET', '/api/session', { token: ctx.memberToken });
    eq(r.status, 200, '旧 token 应解除吊销');
    const f = path.join(srv.runtimeDir, 'revoked.json');
    const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    assert(!(j.names && j.names[ctx.memberNick]), '撤销后名单不应再含该昵称');
  });
}

/** P0 审计日志：仅 owner、字段完整、倒序、关键事件、lines 限制 */
async function runP0AuditTests(srv, ctx) {
  group('14. P0 审计日志（/api/audit 仅 owner、字段、倒序、事件）');
  let lines = [];

  await test('owner GET /api/audit?lines=200 → 200 且 lines 数组（≤200）', async () => {
    const r = await req(srv.base, 'GET', '/api/audit?lines=200', { token: ctx.ownerToken });
    eq(r.status, 200, 'status');
    eq(r.data.ok, true, 'ok');
    assert(Array.isArray(r.data.lines), 'lines 应为数组');
    assert(r.data.lines.length > 0 && r.data.lines.length <= 200, `lines=${r.data.lines.length}`);
    lines = r.data.lines;
  });

  await test('审计按时间倒序（ts 非递增）', async () => {
    assert(lines.length > 0, '无审计记录');
    for (let i = 1; i < lines.length; i += 1) {
      assert(lines[i - 1].ts >= lines[i].ts, `第 ${i} 条时间乱序: ${lines[i - 1].ts} < ${lines[i].ts}`);
    }
  });

  await test('审计字段完整（ts/iso/ip/nick/action/detail）', async () => {
    for (const rec of lines.slice(0, 50)) {
      assert(typeof rec.ts === 'number' && rec.ts > 0, 'ts');
      assert(typeof rec.iso === 'string' && !Number.isNaN(Date.parse(rec.iso)), `iso=${rec.iso}`);
      assert(typeof rec.ip === 'string', 'ip');
      assert(typeof rec.nick === 'string', 'nick');
      assert(typeof rec.action === 'string' && rec.action.length > 0, 'action');
      assert(rec.detail && typeof rec.detail === 'object', 'detail');
    }
  });

  await test('包含 run/denied/trash/team 关键事件', async () => {
    const actions = new Set(lines.map((x) => x.action));
    for (const a of ['login.success', 'ws.connect', 'run.start', 'run.denied', 'run.timeout',
      'share.upload', 'share.delete', 'share.restore', 'share.purge', 'team.remove', 'team.add']) {
      assert(actions.has(a), `缺少事件 ${a}；现有: ${[...actions].join(',')}`);
    }
  });

  await test('lines=1 仅返回 1 条；lines=9999 被限制为 ≤1000', async () => {
    const one = await req(srv.base, 'GET', '/api/audit?lines=1', { token: ctx.ownerToken });
    eq(one.status, 200, 'status');
    eq(one.data.lines.length, 1, 'lines=1');
    const many = await req(srv.base, 'GET', '/api/audit?lines=9999', { token: ctx.ownerToken });
    eq(many.status, 200, 'status');
    assert(many.data.lines.length <= 1000, `lines=${many.data.lines.length}`);
  });

  await test('member 访问 /api/audit 返回 403', async () => {
    const r = await req(srv.base, 'GET', '/api/audit', { token: ctx.memberToken2 });
    eq(r.status, 403, 'status');
  });

  await test('审计落盘 runtime/audit-YYYYMMDD.jsonl 且每行合法 JSON', async () => {
    const now = new Date();
    const day = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
    const f = path.join(srv.runtimeDir, `audit-${day}.jsonl`);
    assert(fs.existsSync(f), `审计文件不存在: ${f}`);
    const rows = fs.readFileSync(f, 'utf8').split('\n').filter(Boolean);
    assert(rows.length > 0, '审计文件为空');
    for (const row of rows.slice(-20)) {
      const o = JSON.parse(row);
      assert(o.action && typeof o.ts === 'number', '审计行缺少 action/ts');
    }
  });
}

/** P0 关闭码语义回归：4001 invalid / 4002 token_expired（/ws 与 /collab 各覆盖） */
async function runP0CloseCodeTests(srv, ctx) {
  group('15. P0 WS 关闭码语义回归（4001 invalid / 4002 token_expired）');
  const room = 'code/p0_collab.py';

  await test('/ws 无效 token → close 4001 reason invalid', async () => {
    const c = await wsClosed(`ws://127.0.0.1:${srv.port}/ws?token=not-valid-token`);
    eq(c.code, 4001, 'close code');
    eq(c.reason, 'invalid', 'reason');
  });

  await test('/ws 过期 token → close 4002 reason token_expired', async () => {
    const secret = readSecret(srv);
    const expired = signToken(secret, { v: 1, n: 'P0过期', iat: Date.now() - 100000, exp: Date.now() - 1000, jti: '3'.repeat(16) });
    const c = await wsClosed(`ws://127.0.0.1:${srv.port}/ws?token=${encodeURIComponent(expired)}`);
    eq(c.code, 4002, 'close code');
    eq(c.reason, 'token_expired', 'reason');
  });

  await test('/collab 无效 token → close 4001 reason invalid', async () => {
    const c = await wsClosed(`ws://127.0.0.1:${srv.port}/collab?room=${encodeURIComponent(room)}&token=not-valid-token`);
    eq(c.code, 4001, 'close code');
    eq(c.reason, 'invalid', 'reason');
  });

  await test('/collab 过期 token → close 4002 reason token_expired', async () => {
    const secret = readSecret(srv);
    const expired = signToken(secret, { v: 1, n: 'P0过期', iat: Date.now() - 100000, exp: Date.now() - 1000, jti: '4'.repeat(16) });
    const c = await wsClosed(`ws://127.0.0.1:${srv.port}/collab?room=${encodeURIComponent(room)}&token=${encodeURIComponent(expired)}`);
    eq(c.code, 4002, 'close code');
    eq(c.reason, 'token_expired', 'reason');
  });
}

/** P0 静态核对：契约 §11 字段与实现一致（不启动服务端，仅只读源码/package.json） */
async function runP0StaticChecks() {
  group('16. P0 静态核对（契约 §11 字段与实现一致性）');
  const readServer = (f) => fs.readFileSync(path.join(ROOT, 'server', f), 'utf8');
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

  await test('server/audit.js、server/trash.js 存在且 npm run check 覆盖', async () => {
    for (const f of ['audit.js', 'trash.js']) assert(fs.existsSync(path.join(ROOT, 'server', f)), `${f} 不存在`);
    const chk = (pkg.scripts && pkg.scripts.check) || '';
    for (const f of ['server/audit.js', 'server/trash.js']) assert(chk.includes(f), `check 未覆盖 ${f}`);
  });

  await test('契约 11.2：net/info 增补 runPolicy/runTimeoutMs/trashDays/features', async () => {
    const src = readServer('net.js');
    for (const k of ['runPolicy: config.RUN_POLICY', 'runTimeoutMs: config.RUN_TIMEOUT_MS', 'trashDays: config.TRASH_DAYS']) {
      assert(src.includes(k), `net.js 缺少 ${k}`);
    }
    for (const f of ["'trash'", "'audit'", "'run-policy'"]) assert(src.includes(f), `features 缺少 ${f}`);
  });

  await test('契约 11.3：run:denied 含 msg/policy；run:start 含 timeoutMs/deadline', async () => {
    const ws = readServer('ws.js');
    assert(ws.includes('run:denied'), 'ws.js 未发送 run:denied');
    assert(ws.includes('policy'), 'run:denied 缺少 policy');
    const runner = readServer('runner.js');
    assert(runner.includes("t: 'run:start'") && runner.includes('timeoutMs: TIMEOUT_MS') && runner.includes('deadline'), 'run:start 字段不完整');
    assert(runner.includes('timedOut') && runner.includes('truncated'), 'run:end 缺少 timedOut/truncated');
  });

  await test('契约 11.4：4001/4002 reason 映射与 4003 removed（ws.js/collab.js）', async () => {
    for (const f of ['ws.js', 'collab.js']) {
      const src = readServer(f);
      assert(src.includes("revoked: 'revoked'"), `${f} 缺少 revoked 映射`);
      assert(src.includes("expired: 'token_expired'"), `${f} 缺少 token_expired 映射`);
      assert(src.includes('4001'), `${f} 缺少 4001`);
      assert(src.includes("close(4003, 'removed')") || src.includes('close(4003, \'removed\')'), `${f} 缺少 4003 removed`);
    }
    assert(readServer('auth.js').includes('revoked.json'), 'auth.js 未持久化吊销名单');
    assert(readServer('auth.js').includes('unrevoke'), 'auth.js 缺少 unrevoke');
  });

  await test('契约 11.5：trash/list 字段 id/path/name/size/deletedBy/deletedAt', async () => {
    const src = readServer('trash.js');
    for (const k of ['id:', 'path:', 'name:', 'size:', 'deletedBy:', 'deletedAt:']) assert(src.includes(k), `trash.js 缺少字段 ${k}`);
    assert(src.includes('/api/share/trash/list') && src.includes('/api/share/trash/restore') && src.includes('/api/share/trash/purge'), '回收站路由不完整');
    assert(src.includes("role !== 'owner'"), 'purge 未限制 owner');
  });

  await test('契约 11.6：/api/audit 仅 owner、lines 上限 1000、JSONL 落盘', async () => {
    const idx = readServer('index.js');
    assert(idx.includes("'/api/audit'"), 'index.js 缺少 /api/audit');
    assert(idx.includes('Math.min(1000'), '/api/audit 未限制 lines 上限 1000');
    assert(idx.includes("role !== 'owner'"), '/api/audit 未限制 owner');
    const audit = readServer('audit.js');
    assert(audit.includes('audit-${day}.jsonl'), 'audit.js 未按天落盘 JSONL');
    assert(audit.includes('appendFileSync'), 'audit.js 未追加写入');
  });
}

/* ========================= 图形化 Git（specs/001-graphical-git） ========================= */

const GIT_INCLUDE = ['code', 'paper'];

/** 同步执行 git 命令（测试夹具准备用，不经过被测实现） */
function gitRun(wsDir, args, timeoutMs = 20000) {
  const r = spawnSync('git', ['-C', wsDir, ...args], { encoding: 'utf8', timeout: timeoutMs, windowsHide: true });
  return { status: r.status, stdout: (r.stdout || '').trim(), stderr: (r.stderr || '').trim(), error: r.error };
}

function writeGitFile(srv, rel, content) {
  const abs = path.join(srv.workDir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
  return abs;
}

function readGitFile(srv, rel) {
  return fs.readFileSync(path.join(srv.workDir, rel), 'utf8');
}

/** 读取文本文件并归一化行尾（Git for Windows 可能开启 core.autocrlf=true） */
function readGitFileNorm(srv, rel) {
  return readGitFile(srv, rel).replace(/\r\n/g, '\n');
}

async function gitPost(srv, token, p, body) {
  return req(srv.base, 'POST', p, { token, json: body });
}

/* 17. 能力探测与初始化 */
async function runGitCapabilityTests(srv, ctx) {
  group('17. Git 能力探测与初始化（check / init / 权限）');

  await test('准备基线文件并完成队长认领 + member 登录', async () => {
    writeGitFile(srv, 'code/q1.py', 'def answer():\n    return 41\n');
    writeGitFile(srv, 'code/old.py', 'OLD = True\n');
    writeGitFile(srv, 'paper/main.tex', '\\documentclass{article}\n\\begin{document}\nbaseline\n\\end{document}\n');
    const owner = await loginAs(srv, 'Git队长');
    ctx.ownerToken = owner.token;
    ctx.ownerNick = 'Git队长';
    ctx.ws = await wsConnect(`ws://127.0.0.1:${srv.port}/ws?token=${encodeURIComponent(owner.token)}`, { autoPong: true });
    await waitMsg(ctx.ws, (m) => m.t === 'snapshot', 4000, 'git owner snapshot');
    wsSend(ctx.ws, { t: 'team:claim', payload: {} });
    const ack = await waitMsg(ctx.ws, (m) => m.t === 'team:ack', 4000, 'git claim ack');
    eq(ack.payload.ok, true, 'team:claim 应成功');
    const member = await loginAs(srv, 'Git成员');
    ctx.memberToken = member.token;
    ctx.memberNick = 'Git成员';
    eq(member.user.role, 'member', 'member 角色');
  });

  await test('未登录 GET /api/git/status 返回 401', async () => {
    const r = await req(srv.base, 'GET', '/api/git/status');
    eq(r.status, 401, 'status');
    assert(r.data && r.data.ok === false, '应为 {ok:false}');
  });

  await test('GET /api/git/check 未登录可访问，字段完整且不泄露绝对路径', async () => {
    const r = await req(srv.base, 'GET', '/api/git/check');
    eq(r.status, 200, 'status');
    eq(r.data.ok, true, 'ok');
    eq(r.data.available, true, 'available（本机 git 2.45.1）');
    assert(/git version/.test(r.data.version || ''), `version=${r.data.version}`);
    eq(r.data.enabled, false, 'init 前 enabled=false');
    eq(r.data.root, 'workspace', 'root');
    assert(Array.isArray(r.data.include), 'include 应为数组');
    eq(r.data.include.join(','), 'code,paper', 'include 默认 code,paper');
    assert(!/[A-Za-z]:[\\/]/.test(r.text), `check 响应不应含 Windows 绝对路径: ${r.text}`);
    assert(!r.text.includes(srv.workDir), 'check 响应不应含工作区绝对路径');
  });

  await test('member POST /api/git/init → 403 git_permission', async () => {
    const r = await gitPost(srv, ctx.memberToken, '/api/git/init', {});
    eq(r.status, 403, 'status');
    eq(r.data.error, 'git_permission', 'error');
  });

  await test('owner POST /api/git/init → enabled/baseline/sha，且 .git 存在', async () => {
    const r = await gitPost(srv, ctx.ownerToken, '/api/git/init', {});
    if (r.status !== 200) {
      const tail = (srv.logs || []).join('').split(/\r?\n/).slice(-30).join('\n');
      throw new Error(`init 失败 status=${r.status} body=${r.text}\n--- 实例日志尾部 ---\n${tail}`);
    }
    eq(r.data.ok, true, 'ok');
    eq(r.data.enabled, true, 'enabled');
    eq(r.data.baseline, true, 'baseline（存在已有文件）');
    assert(/^[0-9a-f]{7,40}$/.test(r.data.sha || ''), `sha=${r.data.sha}`);
    ctx.initSha = r.data.sha;
    assert(fs.existsSync(path.join(srv.workDir, '.git')), 'workspace/.git 应存在');
  });

  await test('重复 init 幂等（200，不报 500）', async () => {
    const r = await gitPost(srv, ctx.ownerToken, '/api/git/init', {});
    eq(r.status, 200, 'status');
    eq(r.data.ok, true, 'ok');
    eq(r.data.enabled, true, 'enabled');
  });

  await test('workspace/.gitignore 含 data/ output/ refs/ trash/ .history/', async () => {
    const f = path.join(srv.workDir, '.gitignore');
    assert(fs.existsSync(f), '.gitignore 未创建');
    const text = fs.readFileSync(f, 'utf8');
    for (const t of ['data/', 'output/', 'refs/', 'trash/', '.history/']) assert(text.includes(t), `.gitignore 缺少 ${t}: ${text}`);
  });

  await test('初始化后 status：enabled/branch/commitCount≥1/changes.total=0/warning=null', async () => {
    const r = await req(srv.base, 'GET', '/api/git/status', { token: ctx.ownerToken });
    eq(r.status, 200, 'status');
    eq(r.data.enabled, true, 'enabled');
    assert(typeof r.data.branch === 'string' && r.data.branch.length > 0, `branch=${r.data.branch}`);
    assert(r.data.commitCount >= 1, `commitCount=${r.data.commitCount}`);
    eq(r.data.warning, null, 'warning');
    eq(r.data.changes.total, 0, 'changes.total（基线提交后应干净）');
    assert(r.data.policy && typeof r.data.policy.enabled === 'boolean', 'policy');
  });
}

/* 18. 改动列表 */
async function runGitChangesTests(srv, ctx) {
  group('18. Git 改动列表与 status 汇总（modified/added/deleted/renamed）');

  await test('构造四类改动：modified / added / deleted / renamed(git mv)', async () => {
    writeGitFile(srv, 'code/q1.py', 'def answer():\n    return 42\n\n# modified for git e2e\n');
    writeGitFile(srv, 'code/new.py', 'NEW = True\n');
    fs.unlinkSync(path.join(srv.workDir, 'paper/main.tex'));
    const mv = gitRun(srv.workDir, ['mv', 'code/old.py', 'code/renamed.py']);
    eq(mv.status, 0, `git mv 失败: ${mv.stderr}`);
  });

  await test('GET /api/git/changes 返回 4 项且字段完整', async () => {
    const r = await req(srv.base, 'GET', '/api/git/changes', { token: ctx.memberToken });
    eq(r.status, 200, 'status');
    assert(Array.isArray(r.data.items), 'items 应为数组');
    eq(r.data.items.length, 4, `items 数量（实际: ${r.data.items.map((x) => `${x.path}:${x.status}`).join(', ')}）`);
    for (const it of r.data.items) {
      assert(typeof it.path === 'string' && it.path.length > 0, 'path');
      assert(['added', 'modified', 'deleted', 'renamed'].includes(it.status), `status=${it.status}`);
      assert('oldPath' in it, 'oldPath 字段应存在');
      assert(typeof it.binary === 'boolean', 'binary');
      assert(typeof it.size === 'number', 'size');
      assert(typeof it.previewable === 'boolean', 'previewable');
    }
    const byStatus = (s) => r.data.items.filter((x) => x.status === s);
    eq(byStatus('modified').length, 1, 'modified 数量');
    eq(byStatus('added').length, 1, 'added 数量');
    eq(byStatus('deleted').length, 1, 'deleted 数量');
    eq(byStatus('renamed').length, 1, 'renamed 数量');
    const ren = byStatus('renamed')[0];
    eq(ren.path, 'code/renamed.py', 'renamed.path');
    eq(ren.oldPath, 'code/old.py', 'renamed.oldPath');
    ctx.changes = r.data.items;
  });

  await test('status 汇总 changes 各项计数与 commitCount/branch/warning', async () => {
    const r = await req(srv.base, 'GET', '/api/git/status', { token: ctx.memberToken });
    eq(r.status, 200, 'status');
    eq(r.data.changes.total, 4, 'changes.total');
    eq(r.data.changes.added, 1, 'changes.added');
    eq(r.data.changes.modified, 1, 'changes.modified');
    eq(r.data.changes.deleted, 1, 'changes.deleted');
    eq(r.data.changes.renamed, 1, 'changes.renamed');
    assert(r.data.commitCount >= 1, 'commitCount');
    eq(typeof r.data.branch, 'string', 'branch');
    eq(r.data.warning, null, 'warning');
  });

  await test('changes?status=modified 仅返回 modified 项', async () => {
    const r = await req(srv.base, 'GET', '/api/git/changes?status=modified', { token: ctx.memberToken });
    eq(r.status, 200, 'status');
    assert(r.data.items.length === 1 && r.data.items[0].status === 'modified', `items=${JSON.stringify(r.data.items)}`);
  });

  await test('changes 只含 include 目录内路径（不泄露 data/.git）', async () => {
    const r = await req(srv.base, 'GET', '/api/git/changes', { token: ctx.memberToken });
    for (const it of r.data.items) assert(/^(code|paper)\//.test(it.path), `越界路径: ${it.path}`);
  });

  await test('重置暂存区（避免 git mv 的 staged 状态影响后续提交/撤销用例）', async () => {
    const r = gitRun(srv.workDir, ['reset', '-q']);
    eq(r.status, 0, `git reset 失败: ${r.stderr}`);
  });
}

/* 19. 差异 */
async function runGitDiffTests(srv, ctx) {
  group('19. Git 差异（diff / 非法路径 / 二进制）');

  await test('修改文件 diff 含 @@ 且 added/removed>0', async () => {
    const r = await req(srv.base, 'GET', `/api/git/diff?path=${encodeURIComponent('code/q1.py')}`, { token: ctx.memberToken });
    eq(r.status, 200, 'status');
    eq(r.data.ok, true, 'ok');
    assert(typeof r.data.text === 'string' && r.data.text.includes('@@'), `text 应含 @@: ${String(r.data.text).slice(0, 120)}`);
    assert(r.data.added > 0, `added=${r.data.added}`);
    assert(r.data.removed > 0, `removed=${r.data.removed}`);
    eq(r.data.binary, false, 'binary');
  });

  await test('未跟踪文件 diff 表现为全新增', async () => {
    const r = await req(srv.base, 'GET', `/api/git/diff?path=${encodeURIComponent('code/new.py')}`, { token: ctx.memberToken });
    eq(r.status, 200, 'status');
    assert(r.data.added > 0, `added=${r.data.added}`);
    eq(r.data.removed, 0, 'removed');
    assert(String(r.data.text).includes('+NEW'), `text 应含新增行: ${String(r.data.text).slice(0, 120)}`);
  });

  await test('二进制文件（PNG 头字节）diff → binary=true / text 空 / truncated=true', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]);
    fs.writeFileSync(path.join(srv.workDir, 'code/blob.bin'), png);
    const r = await req(srv.base, 'GET', `/api/git/diff?path=${encodeURIComponent('code/blob.bin')}`, { token: ctx.memberToken });
    eq(r.status, 200, 'status');
    eq(r.data.binary, true, 'binary');
    eq(r.data.text, '', 'text');
    eq(r.data.truncated, true, 'truncated');
  });

  await test('非法路径 ../etc/passwd → 400 git_path_invalid', async () => {
    const r = await req(srv.base, 'GET', `/api/git/diff?path=${encodeURIComponent('../etc/passwd')}`, { token: ctx.memberToken });
    eq(r.status, 400, 'status');
    eq(r.data.error, 'git_path_invalid', 'error');
  });

  await test('绝对路径 C:/Windows/win.ini → 400 git_path_invalid', async () => {
    const r = await req(srv.base, 'GET', `/api/git/diff?path=${encodeURIComponent('C:/Windows/win.ini')}`, { token: ctx.memberToken });
    eq(r.status, 400, 'status');
    eq(r.data.error, 'git_path_invalid', 'error');
  });

  await test('.git/config → 400 git_path_invalid', async () => {
    const r = await req(srv.base, 'GET', `/api/git/diff?path=${encodeURIComponent('.git/config')}`, { token: ctx.memberToken });
    eq(r.status, 400, 'status');
    eq(r.data.error, 'git_path_invalid', 'error');
  });

  await test('不存在文件 code/nope.py → 404 git_not_found', async () => {
    const r = await req(srv.base, 'GET', `/api/git/diff?path=${encodeURIComponent('code/nope.py')}`, { token: ctx.memberToken });
    eq(r.status, 404, 'status');
    eq(r.data.error, 'git_not_found', 'error');
  });
}

/* 20. 提交 */
async function runGitCommitTests(srv, ctx) {
  group('20. Git 提交（commit / 参数校验 / kind）');
  let totalBefore = 0;

  await test('空 message → 400', async () => {
    const r = await gitPost(srv, ctx.ownerToken, '/api/git/commit', { message: '   ', paths: ['code/q1.py'] });
    eq(r.status, 400, 'status');
    eq(r.data.ok, false, 'ok');
  });

  await test('message 超 200 字 → 400', async () => {
    const r = await gitPost(srv, ctx.ownerToken, '/api/git/commit', { message: 'x'.repeat(201), paths: ['code/q1.py'] });
    eq(r.status, 400, 'status');
  });

  await test('空 paths → 400', async () => {
    const r = await gitPost(srv, ctx.ownerToken, '/api/git/commit', { message: '无路径', paths: [] });
    eq(r.status, 400, 'status');
  });

  await test('选中 2 个路径提交 → sha/files=2/changedDuringCommit=false', async () => {
    const before = await req(srv.base, 'GET', '/api/git/log?limit=1', { token: ctx.ownerToken });
    totalBefore = before.data.total;
    const beforeChanges = await req(srv.base, 'GET', '/api/git/changes', { token: ctx.ownerToken });
    ctx.beforeCommitChanges = (beforeChanges.data.items || []).length;
    const r = await gitPost(srv, ctx.ownerToken, '/api/git/commit', {
      message: '完成问题一模型', paths: ['code/q1.py', 'code/new.py'],
    });
    eq(r.status, 200, `status（body=${r.text}）`);
    eq(r.data.ok, true, 'ok');
    assert(/^[0-9a-f]{40}$/.test(r.data.sha || ''), `sha=${r.data.sha}`);
    eq(r.data.files, 2, 'files');
    eq(r.data.changedDuringCommit, false, 'changedDuringCommit');
    ctx.commitSha = r.data.sha;
  });

  await test('提交后 changes 减少且已提交路径不再出现', async () => {
    const r = await req(srv.base, 'GET', '/api/git/changes', { token: ctx.memberToken });
    const paths = (r.data.items || []).map((x) => x.path);
    assert(!paths.includes('code/q1.py'), 'q1.py 应已提交');
    assert(!paths.includes('code/new.py'), 'new.py 应已提交');
    eq(r.data.items.length, ctx.beforeCommitChanges - 2, '提交 2 个路径后剩余改动应减少 2');
  });

  await test('再次提交相同路径（无改动）→ 400 git_nothing_to_commit', async () => {
    const r = await gitPost(srv, ctx.ownerToken, '/api/git/commit', { message: '再次提交', paths: ['code/q1.py', 'code/new.py'] });
    eq(r.status, 400, 'status');
    eq(r.data.error, 'git_nothing_to_commit', 'error');
  });

  await test('log total+1，最新提交 kind=manual 且说明/作者正确', async () => {
    const r = await req(srv.base, 'GET', '/api/git/log?limit=1', { token: ctx.memberToken });
    eq(r.status, 200, 'status');
    eq(r.data.total, totalBefore + 1, 'total');
    const it = r.data.items[0];
    eq(it.sha, ctx.commitSha, '最新 sha');
    eq(it.message, '完成问题一模型', 'message');
    eq(it.kind, 'manual', 'kind');
    assert(typeof it.author === 'string' && it.author.length > 0, 'author');
    eq(it.filesChanged, 2, 'filesChanged');
  });

  await test('member 可提交（权限矩阵：commit 全员可用）', async () => {
    writeGitFile(srv, 'code/member_commit.py', 'MEMBER = True\n');
    const r = await gitPost(srv, ctx.memberToken, '/api/git/commit', { message: '成员提交测试', paths: ['code/member_commit.py'] });
    eq(r.status, 200, `status（body=${r.text}）`);
    eq(r.data.files, 1, 'files');
    const ch = await req(srv.base, 'GET', '/api/git/changes', { token: ctx.memberToken });
    assert(!(ch.data.items || []).some((x) => x.path === 'code/member_commit.py'), 'member_commit.py 应已提交');
  });
}

/* 21. 并发提交 */
async function runGitConcurrencyTests(srv, ctx) {
  group('21. Git 并发提交（无交叉 / 429 git_busy 可重试）');

  await test('准备 cc1.py/cc2.py 已跟踪后再次修改', async () => {
    writeGitFile(srv, 'code/cc1.py', 'V = 1\n');
    writeGitFile(srv, 'code/cc2.py', 'V = 1\n');
    const c = await gitPost(srv, ctx.ownerToken, '/api/git/commit', { message: '准备并发用例文件', paths: ['code/cc1.py', 'code/cc2.py'] });
    eq(c.status, 200, `准备提交（body=${c.text}）`);
    writeGitFile(srv, 'code/cc1.py', 'V = 2\n# concurrent 1\n');
    writeGitFile(srv, 'code/cc2.py', 'V = 2\n# concurrent 2\n');
  });

  await test('同时两个 commit：无交叉，成功者 files=1（或一个 429 git_busy）', async () => {
    const [a, b] = await Promise.all([
      gitPost(srv, ctx.ownerToken, '/api/git/commit', { message: '并发提交 A', paths: ['code/cc1.py'] }),
      gitPost(srv, ctx.ownerToken, '/api/git/commit', { message: '并发提交 B', paths: ['code/cc2.py'] }),
    ]);
    const oks = [a, b].filter((r) => r.status === 200);
    const busies = [a, b].filter((r) => r.status === 429);
    assert(oks.length + busies.length === 2, `并发结果异常: ${a.status}/${b.status} body=${a.text} / ${b.text}`);
    if (busies.length) eq(busies[0].data.error, 'git_busy', 'busy error');
    else assert(oks.length === 2, '无 429 时应两个都成功（串行成功）');
    for (const r of oks) eq(r.data.files, 1, '成功提交 files 必须为 1（不交叉）');
    ctx.busyRetry = busies.length
      ? (busies[0] === a
        ? { message: '并发提交 A', paths: ['code/cc1.py'] }
        : { message: '并发提交 B', paths: ['code/cc2.py'] })
      : null;
    ctx.concurrentOks = oks.length;
  });

  await test('被 429 的一方重试成功，最终两文件都不再有改动', async () => {
    if (ctx.busyRetry) {
      const r = await gitPost(srv, ctx.ownerToken, '/api/git/commit', { message: ctx.busyRetry.message, paths: ctx.busyRetry.paths });
      eq(r.status, 200, `重试 status（body=${r.text}）`);
      eq(r.data.files, 1, '重试 files');
    }
    const ch = await req(srv.base, 'GET', '/api/git/changes', { token: ctx.ownerToken });
    const cc = (ch.data.items || []).filter((x) => x.path === 'code/cc1.py' || x.path === 'code/cc2.py');
    eq(cc.length, 0, `cc 文件应已全部提交: ${JSON.stringify(cc)}`);
  });
}

/* 22. 历史与提交详情 */
async function runGitLogTests(srv, ctx) {
  group('22. Git 历史与提交详情（log 分页 / commit/:sha）');

  await test('log?limit=1 取 1 条且 total 正确', async () => {
    const r = await req(srv.base, 'GET', '/api/git/log?limit=1', { token: ctx.memberToken });
    eq(r.status, 200, 'status');
    eq(r.data.ok, true, 'ok');
    eq(r.data.items.length, 1, 'items 长度');
    assert(typeof r.data.total === 'number' && r.data.total >= 1, `total=${r.data.total}`);
    const it = r.data.items[0];
    for (const k of ['sha', 'author', 'date', 'message', 'filesChanged', 'insertions', 'deletions', 'kind']) {
      assert(k in it, `缺少字段 ${k}`);
    }
    assert(['manual', 'revert', 'init'].includes(it.kind), `kind=${it.kind}`);
  });

  await test('log skip 生效（skip=1 取到上一条不同提交）', async () => {
    const a = await req(srv.base, 'GET', '/api/git/log?limit=1', { token: ctx.memberToken });
    const b = await req(srv.base, 'GET', '/api/git/log?skip=1&limit=1', { token: ctx.memberToken });
    eq(b.status, 200, 'skip status');
    eq(b.data.items.length, 1, 'skip items 长度');
    assert(a.data.items[0].sha !== b.data.items[0].sha, 'skip 未生效');
  });

  await test('log 默认字段完整（tags 数组 / insertions/deletions 数字）', async () => {
    const r = await req(srv.base, 'GET', '/api/git/log?limit=5', { token: ctx.memberToken });
    eq(r.status, 200, 'status');
    assert(r.data.items.length <= 5, 'limit');
    for (const it of r.data.items) {
      assert(Array.isArray(it.tags), 'tags 应为数组');
      assert(typeof it.insertions === 'number' && typeof it.deletions === 'number', 'insertions/deletions');
    }
  });

  await test('commit/:sha 返回 commit + files[]（含 insertions/deletions/binary）', async () => {
    const r = await req(srv.base, 'GET', `/api/git/commit/${ctx.commitSha}`, { token: ctx.memberToken });
    eq(r.status, 200, 'status');
    assert(r.data.commit && r.data.commit.sha === ctx.commitSha, 'commit.sha');
    assert(Array.isArray(r.data.files), 'files 应为数组');
    eq(r.data.files.length, 2, 'files.length');
    for (const f of r.data.files) {
      for (const k of ['path', 'status', 'insertions', 'deletions', 'binary']) assert(k in f, `files 缺少 ${k}`);
    }
    const q1 = r.data.files.find((f) => f.path === 'code/q1.py');
    assert(q1 && q1.insertions > 0 && q1.deletions > 0, `q1 files 行数: ${JSON.stringify(q1)}`);
  });

  await test('commit/:sha/diff?path= 返回该提交与父提交差异', async () => {
    const r = await req(srv.base, 'GET', `/api/git/commit/${ctx.commitSha}/diff?path=${encodeURIComponent('code/q1.py')}`, { token: ctx.memberToken });
    eq(r.status, 200, 'status');
    assert(String(r.data.text).includes('@@'), 'text 应含 @@');
    assert(r.data.added > 0, `added=${r.data.added}`);
  });

  await test('不存在的 commit sha → 404 git_not_found', async () => {
    const r = await req(srv.base, 'GET', '/api/git/commit/0000000000000000000000000000000000000000', { token: ctx.memberToken });
    eq(r.status, 404, 'status');
    eq(r.data.error, 'git_not_found', 'error');
  });
}

/* 23. 恢复单文件 */
async function runGitRestoreTests(srv, ctx) {
  group('23. Git 恢复单文件（restore / 权限 / 错误）');

  await test('准备历史：paper_v1.py v1→提交→v2→提交→改为 v3（未提交）', async () => {
    writeGitFile(srv, 'code/paper_v1.py', 'VERSION = 1\n');
    const c1 = await gitPost(srv, ctx.ownerToken, '/api/git/commit', { message: '创建 paper_v1', paths: ['code/paper_v1.py'] });
    eq(c1.status, 200, `C1 status（body=${c1.text}）`);
    ctx.restoreC1 = c1.data.sha;
    assert(/^[0-9a-f]{40}$/.test(c1.data.sha || ''), `C1 sha=${c1.data.sha}`);
    writeGitFile(srv, 'code/paper_v1.py', 'VERSION = 2\n');
    const c2 = await gitPost(srv, ctx.ownerToken, '/api/git/commit', { message: '更新 paper_v1', paths: ['code/paper_v1.py'] });
    eq(c2.status, 200, `C2 status（body=${c2.text}）`);
    ctx.restoreC2 = c2.data.sha;
    writeGitFile(srv, 'code/paper_v1.py', 'VERSION = 3\n# uncommitted\n');
  });

  await test('owner restore 到 C1 → 内容一致且 changes 中 status=modified', async () => {
    const r = await gitPost(srv, ctx.ownerToken, '/api/git/restore', { sha: ctx.restoreC1, path: 'code/paper_v1.py' });
    eq(r.status, 200, `status（body=${r.text}）`);
    eq(r.data.ok, true, 'ok');
    eq(r.data.path, 'code/paper_v1.py', 'path');
    eq(r.data.restoredFrom, ctx.restoreC1, 'restoredFrom');
    eq(readGitFileNorm(srv, 'code/paper_v1.py'), 'VERSION = 1\n', '文件内容应恢复为 C1');
    const ch = await req(srv.base, 'GET', '/api/git/changes', { token: ctx.memberToken });
    const it = (ch.data.items || []).find((x) => x.path === 'code/paper_v1.py');
    assert(it && it.status === 'modified', `changes 应含 modified: ${JSON.stringify(it)}`);
  });

  await test('member POST /api/git/restore → 403 git_permission', async () => {
    const r = await gitPost(srv, ctx.memberToken, '/api/git/restore', { sha: ctx.restoreC1, path: 'code/paper_v1.py' });
    eq(r.status, 403, 'status');
    eq(r.data.error, 'git_permission', 'error');
  });

  await test('不存在的 sha restore → 404 git_not_found', async () => {
    const r = await gitPost(srv, ctx.ownerToken, '/api/git/restore', { sha: '0000000000000000000000000000000000000000', path: 'code/paper_v1.py' });
    eq(r.status, 404, 'status');
    eq(r.data.error, 'git_not_found', 'error');
  });

  await test('非法 path restore → 400 git_path_invalid', async () => {
    const r = await gitPost(srv, ctx.ownerToken, '/api/git/restore', { sha: ctx.restoreC1, path: '../etc/passwd' });
    eq(r.status, 400, 'status');
    eq(r.data.error, 'git_path_invalid', 'error');
  });
}

/* 24. 撤销提交 */
async function runGitRevertTests(srv, ctx) {
  group('24. Git 撤销提交（revert / 再 revert SC-005 / 权限）');

  await test('准备 revert 历史：revert_v.py v1→提交→v2→提交', async () => {
    writeGitFile(srv, 'code/revert_v.py', 'V = 1\n');
    const r1 = await gitPost(srv, ctx.ownerToken, '/api/git/commit', { message: 'revert 用例 v1', paths: ['code/revert_v.py'] });
    eq(r1.status, 200, `R1 status（body=${r1.text}）`);
    writeGitFile(srv, 'code/revert_v.py', 'V = 2\n');
    const r2 = await gitPost(srv, ctx.ownerToken, '/api/git/commit', { message: 'revert 用例 v2', paths: ['code/revert_v.py'] });
    eq(r2.status, 200, `R2 status（body=${r2.text}）`);
    ctx.revertTarget = r2.data.sha;
    eq(readGitFileNorm(srv, 'code/revert_v.py'), 'V = 2\n', 'R2 后内容应为 v2');
  });

  await test('owner revert R2 → 产生新提交且内容回退到 v1', async () => {
    const r = await gitPost(srv, ctx.ownerToken, '/api/git/revert', { sha: ctx.revertTarget });
    eq(r.status, 200, `status（body=${r.text}）`);
    eq(r.data.ok, true, 'ok');
    eq(r.data.reverted, ctx.revertTarget, 'reverted');
    assert(/^[0-9a-f]{40}$/.test(r.data.newSha || ''), `newSha=${r.data.newSha}`);
    ctx.revertSha = r.data.newSha;
    eq(readGitFileNorm(srv, 'code/revert_v.py'), 'V = 1\n', 'revert 后内容应为 v1');
  });

  await test('再 revert revert 提交 → 内容恢复为 v2（SC-005）', async () => {
    const r = await gitPost(srv, ctx.ownerToken, '/api/git/revert', { sha: ctx.revertSha });
    eq(r.status, 200, `status（body=${r.text}）`);
    ctx.revertSha2 = r.data.newSha;
    eq(readGitFileNorm(srv, 'code/revert_v.py'), 'V = 2\n', '再次 revert 后内容应恢复为 v2');
  });

  await test('log：首次 revert 与“再 revert（Reapply）”的 kind 均为 revert', async () => {
    const r = await req(srv.base, 'GET', '/api/git/log?limit=2', { token: ctx.memberToken });
    eq(r.status, 200, 'status');
    eq(r.data.items.length, 2, 'items 数量');
    eq(r.data.items[0].sha, ctx.revertSha2, '最新 sha');
    // git 对“revert 的 revert”生成说明 `Reapply "..."`；实现已把 Revert 与 Reapply 都判为 revert
    // （data-model §2：撤销操作在历史里应可识别；契约 §6 的 kind 判定已同步扩展）。
    assert(/^Reapply "/.test(r.data.items[0].message || ''), `最新 message=${r.data.items[0].message}`);
    eq(r.data.items[0].kind, 'revert', 'Reapply 提交 kind 应为 revert');
    eq(r.data.items[1].sha, ctx.revertSha, '上一条为首次 revert');
    eq(r.data.items[1].kind, 'revert', '首次 revert kind');
    assert(/^Revert "/.test(r.data.items[1].message || ''), `首次 revert message=${r.data.items[1].message}`);
  });

  await test('member POST /api/git/revert → 403 git_permission', async () => {
    const r = await gitPost(srv, ctx.memberToken, '/api/git/revert', { sha: ctx.revertTarget });
    eq(r.status, 403, 'status');
    eq(r.data.error, 'git_permission', 'error');
  });

  await test('不存在的 sha revert → 404 git_not_found', async () => {
    const r = await gitPost(srv, ctx.ownerToken, '/api/git/revert', { sha: '0000000000000000000000000000000000000000' });
    eq(r.status, 404, 'status');
    eq(r.data.error, 'git_not_found', 'error');
  });
}

/* 25. WS git:changed 广播 */
async function runGitWsEventTests(srv, ctx) {
  group('25. Git WS 广播（git:changed reason/by）');

  await test('写入操作触发 git:changed 且 reason 覆盖 init/commit/restore/revert', async () => {
    const events = (ctx.ws.messages || []).filter((m) => m.t === 'git:changed');
    const reasons = new Set(events.map((m) => m.payload && m.payload.reason));
    for (const r of ['init', 'commit', 'restore', 'revert']) {
      assert(reasons.has(r), `缺少 git:changed reason=${r}；实际: ${[...reasons].join(',')}`);
    }
    for (const e of events) {
      assert(typeof (e.payload && e.payload.by) === 'string', 'git:changed 缺少 by');
    }
  });
}

/* 26. MW_GIT_ENABLED=0 边界 */
async function runGitDisabledTests(srv, ctx) {
  group('26. Git 关闭边界（MW_GIT_ENABLED=0 → git_unavailable）');

  await test('关闭实例：登录 + 认领队长（准备 token）', async () => {
    const owner = await loginAs(srv, 'Git关闭队长');
    ctx.ownerToken = owner.token;
    ctx.ws = await wsConnect(`ws://127.0.0.1:${srv.port}/ws?token=${encodeURIComponent(owner.token)}`, { autoPong: true });
    await waitMsg(ctx.ws, (m) => m.t === 'snapshot', 4000, 'disabled snapshot');
    wsSend(ctx.ws, { t: 'team:claim', payload: {} });
    const ack = await waitMsg(ctx.ws, (m) => m.t === 'team:ack', 4000, 'disabled claim');
    eq(ack.payload.ok, true, 'team:claim');
  });

  await test('GET /api/git/check 返回 enabled=false（不泄露绝对路径）', async () => {
    const r = await req(srv.base, 'GET', '/api/git/check');
    eq(r.status, 200, 'status');
    eq(r.data.ok, true, 'ok');
    eq(r.data.enabled, false, 'enabled');
    assert(!r.text.includes(srv.workDir), 'check 不应含工作区绝对路径');
  });

  await test('GET /api/git/status 带 token → 503 git_unavailable', async () => {
    const r = await req(srv.base, 'GET', '/api/git/status', { token: ctx.ownerToken });
    eq(r.status, 503, 'status');
    eq(r.data.error, 'git_unavailable', 'error');
  });

  await test('POST /api/git/init 带 owner token → 503 git_unavailable', async () => {
    const r = await gitPost(srv, ctx.ownerToken, '/api/git/init', {});
    eq(r.status, 503, 'status');
    eq(r.data.error, 'git_unavailable', 'error');
  });
}

/* ========================= Git US3 + US4（快照/策略/清理/标签/导出） ========================= */

/** 解压 zip 到临时目录（Windows 自带 tar 支持 zip；失败则用 PowerShell Expand-Archive） */
function extractZip(buf, label = 'zip') {
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, `${label}-`));
  const zipPath = path.join(dir, 'export.zip');
  fs.writeFileSync(zipPath, buf);
  const out = path.join(dir, 'out');
  fs.mkdirSync(out, { recursive: true });
  let r = spawnSync('tar', ['-xf', zipPath, '-C', out], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
  if (r.status !== 0) {
    r = spawnSync('powershell', ['-NoProfile', '-Command', `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${out.replace(/'/g, "''")}' -Force`], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
  }
  return { dir, out, status: r.status, stderr: (r.stderr || '').trim() };
}

/** 读取文本文件并统一换行（Windows core.autocrlf 可能把 blob 签出为 CRLF） */
function readFileNorm(abs) {
  return fs.readFileSync(abs, 'utf8').replace(/\r\n/g, '\n');
}

function findExtracted(out, rel) {
  const direct = path.join(out, rel);
  if (fs.existsSync(direct)) return direct;
  const segs = rel.split('/');
  const walk = (dir, depth) => {
    if (depth > 6) return null;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
    for (const e of entries) {
      const abs = path.join(dir, e.name);
      if (e.isFile() && e.name === segs[segs.length - 1]) return abs;
      if (e.isDirectory()) {
        const hit = walk(abs, depth + 1);
        if (hit) return hit;
      }
    }
    return null;
  };
  return walk(out, 0);
}

/** 测试夹具：把当前工作区全部改动提交，得到干净工作区（不经过被测提交接口，避免污染用例） */
function fixtureCommitAll(srv, message) {
  gitRun(srv.workDir, ['add', '-A']);
  return gitRun(srv.workDir, ['-c', 'user.name=US3测试', '-c', 'user.email=us3@test.local', 'commit', '-q', '-m', message]);
}

async function runGitUs3SnapshotTests(srv, ctx) {
  group('27. Git 快照创建（snapshot / HEAD 不变 / 无改动 400）');

  await test('准备干净仓库（夹具提交全部改动）并连接 WS', async () => {
    const r = fixtureCommitAll(srv, 'US3 准备基线');
    eq(r.status, 0, `夹具提交失败: ${r.stderr}`);
    ctx.headBeforeSnap = gitRun(srv.workDir, ['rev-parse', 'HEAD']).stdout;
    ctx.countBeforeSnap = Number(gitRun(srv.workDir, ['rev-list', '--count', 'HEAD']).stdout);
    assert(/^[0-9a-f]{40}$/.test(ctx.headBeforeSnap), `HEAD=${ctx.headBeforeSnap}`);
    ctx.wsUs = await wsConnect(`ws://127.0.0.1:${srv.port}/ws?token=${encodeURIComponent(ctx.ownerToken)}`, { autoPong: true });
    await waitMsg(ctx.wsUs, (m) => m.t === 'snapshot', 4000, 'US3 snapshot');
  });

  await test('有改动时 POST /api/git/snapshot → {ref,sha,files}，HEAD/提交数不变', async () => {
    writeGitFile(srv, 'code/q1.py', readGitFile(srv, 'code/q1.py') + '\n# us3 snapshot 1\n');
    writeGitFile(srv, 'code/snap_extra.py', 'SNAP = 1\n');
    const r = await gitPost(srv, ctx.ownerToken, '/api/git/snapshot', {});
    eq(r.status, 200, `status（body=${r.text}）`);
    eq(r.data.ok, true, 'ok');
    assert(/^refs\/autosnap\/\d{8}-\d{6}$/.test(r.data.ref || ''), `ref=${r.data.ref}`);
    assert(/^[0-9a-f]{40}$/.test(r.data.sha || ''), `sha=${r.data.sha}`);
    assert(Number(r.data.files) >= 2, `files=${r.data.files}`);
    ctx.snapshotRef1 = r.data.ref;
    ctx.snapshotSha1 = r.data.sha;
    eq(gitRun(srv.workDir, ['rev-parse', 'HEAD']).stdout, ctx.headBeforeSnap, 'HEAD 不应因快照变化');
    eq(Number(gitRun(srv.workDir, ['rev-list', '--count', 'HEAD']).stdout), ctx.countBeforeSnap, '提交数不应因快照变化');
    eq(gitRun(srv.workDir, ['rev-parse', r.data.ref]).stdout, r.data.sha, 'ref 应指向快照 sha');
  });

  await test('再次修改后第二个快照：ref 不同、时间序更新', async () => {
    writeGitFile(srv, 'code/q1.py', readGitFile(srv, 'code/q1.py') + '\n# us3 snapshot 2\n');
    await sleep(1200); // autosnap ref 精确到秒，避免同秒冲突
    const r = await gitPost(srv, ctx.ownerToken, '/api/git/snapshot', {});
    eq(r.status, 200, `status（body=${r.text}）`);
    assert(r.data.ref !== ctx.snapshotRef1, '第二个快照 ref 应不同');
    ctx.snapshotRef2 = r.data.ref;
    ctx.snapshotSha2 = r.data.sha;
    const list = await req(srv.base, 'GET', '/api/git/snapshots', { token: ctx.memberToken });
    eq(list.status, 200, 'snapshots status');
    assert(list.data.items.length >= 2, `snapshots=${list.data.items.length}`);
    eq(list.data.items[0].ref, ctx.snapshotRef2, '列表应按时间倒序');
  });

  await test('工作区无改动时 snapshot → 400 git_nothing_to_commit', async () => {
    gitRun(srv.workDir, ['checkout', '--', 'code/q1.py']);
    try { fs.unlinkSync(path.join(srv.workDir, 'code/snap_extra.py')); } catch { /* ignore */ }
    // 确认工作区确已干净
    eq(gitRun(srv.workDir, ['status', '--porcelain']).stdout, '', '工作区应为空');
    const r = await gitPost(srv, ctx.ownerToken, '/api/git/snapshot', {});
    eq(r.status, 400, 'status');
    eq(r.data.error, 'git_nothing_to_commit', 'error');
  });

  await test('member 也可创建快照（契约 §14：snapshot POST 全员可用）', async () => {
    writeGitFile(srv, 'code/q1.py', readGitFile(srv, 'code/q1.py') + '\n# member snapshot\n');
    const r = await gitPost(srv, ctx.memberToken, '/api/git/snapshot', {});
    eq(r.status, 200, `status（body=${r.text}）`);
    assert(/^refs\/autosnap\//.test(r.data.ref || ''), `ref=${r.data.ref}`);
    gitRun(srv.workDir, ['checkout', '--', 'code/q1.py']);
  });

  await test('未登录 POST /api/git/snapshot → 401', async () => {
    const r = await req(srv.base, 'POST', '/api/git/snapshot', { json: {} });
    eq(r.status, 401, 'status');
  });
}

async function runGitUs3SnapshotsListTests(srv, ctx) {
  group('28. Git 快照列表（GET /api/git/snapshots 字段 / limit）');

  await test('快照列表字段完整：ref/sha/createdAt/filesChanged', async () => {
    const r = await req(srv.base, 'GET', '/api/git/snapshots', { token: ctx.memberToken });
    eq(r.status, 200, 'status');
    eq(r.data.ok, true, 'ok');
    assert(Array.isArray(r.data.items), 'items 应为数组');
    assert(r.data.items.length >= 2, `items=${r.data.items.length}`);
    for (const it of r.data.items) {
      assert(/^refs\/autosnap\/\d{8}-\d{6}$/.test(it.ref || ''), `ref=${it.ref}`);
      assert(/^[0-9a-f]{40}$/.test(it.sha || ''), `sha=${it.sha}`);
      assert(typeof it.createdAt === 'string' && !Number.isNaN(Date.parse(it.createdAt)), `createdAt=${it.createdAt}`);
      assert(typeof it.filesChanged === 'number' && it.filesChanged >= 1, `filesChanged=${it.filesChanged}`);
    }
    const refs = r.data.items.map((x) => x.ref);
    assert(refs.includes(ctx.snapshotRef1) && refs.includes(ctx.snapshotRef2), `缺少已有 ref: ${refs.join(',')}`);
  });

  await test('limit=1 仅返回 1 条', async () => {
    const r = await req(srv.base, 'GET', '/api/git/snapshots?limit=1', { token: ctx.memberToken });
    eq(r.status, 200, 'status');
    eq(r.data.items.length, 1, 'limit=1');
  });

  await test('未登录 GET /api/git/snapshots → 401', async () => {
    const r = await req(srv.base, 'GET', '/api/git/snapshots');
    eq(r.status, 401, 'status');
  });
}

async function runGitUs3PolicyTests(srv, ctx) {
  group('29. Git 快照策略（policy 持久化 / 越界 / 权限）');

  await test('owner 设置 {enabled:true,intervalMin:1,keep:5} → policy 回读一致', async () => {
    const r = await gitPost(srv, ctx.ownerToken, '/api/git/snapshot/policy', { enabled: true, intervalMin: 1, keep: 5 });
    eq(r.status, 200, `status（body=${r.text}）`);
    eq(r.data.ok, true, 'ok');
    eq(r.data.policy.enabled, true, 'enabled');
    eq(r.data.policy.intervalMin, 1, 'intervalMin');
    eq(r.data.policy.keep, 5, 'keep');
    const st = await req(srv.base, 'GET', '/api/git/status', { token: ctx.ownerToken });
    eq(st.status, 200, 'status status');
    eq(st.data.policy.enabled, true, 'status.policy.enabled');
    eq(st.data.policy.intervalMin, 1, 'status.policy.intervalMin');
    eq(st.data.policy.keep, 5, 'status.policy.keep');
  });

  await test('intervalMin 越界（0 / 1441）→ 400 git_path_invalid', async () => {
    for (const intervalMin of [0, 1441]) {
      const r = await gitPost(srv, ctx.ownerToken, '/api/git/snapshot/policy', { enabled: true, intervalMin, keep: 5 });
      eq(r.status, 400, `intervalMin=${intervalMin} status`);
      eq(r.data.error, 'git_path_invalid', `intervalMin=${intervalMin} error`);
    }
  });

  await test('keep 越界（0 / 5001）→ 400 git_path_invalid', async () => {
    for (const keep of [0, 5001]) {
      const r = await gitPost(srv, ctx.ownerToken, '/api/git/snapshot/policy', { enabled: true, intervalMin: 1, keep });
      eq(r.status, 400, `keep=${keep} status`);
      eq(r.data.error, 'git_path_invalid', `keep=${keep} error`);
    }
    // 契约 data-model §6：keep 最小 1；任务说明写 keep=1 越界，两者冲突，记录实际行为（不判失败）
    const one = await gitPost(srv, ctx.ownerToken, '/api/git/snapshot/policy', { enabled: true, intervalMin: 1, keep: 1 });
    ctx.keep1Status = one.status;
    assert([200, 400].includes(one.status), `keep=1 状态异常: ${one.status} ${one.text}`);
    // 恢复影响：若 keep=1 生效，重置回 5 供后续用例
    await gitPost(srv, ctx.ownerToken, '/api/git/snapshot/policy', { enabled: true, intervalMin: 1, keep: 5 });
  });

  await test('member POST /api/git/snapshot/policy → 403 git_permission', async () => {
    const r = await gitPost(srv, ctx.memberToken, '/api/git/snapshot/policy', { enabled: true, intervalMin: 1, keep: 5 });
    eq(r.status, 403, 'status');
    eq(r.data.error, 'git_permission', 'error');
  });
}

async function runGitUs3CleanupTests(srv, ctx) {
  group('30. Git 快照清理（cleanup / retention / 权限）');
  const snapshots = [];

  await test('创建 7 个快照（创建时 keep=50，随后把 keep 调回 5）', async () => {
    // 快照创建时会按当前 keep 自动清理；先把 keep 放大，才能制造“超出保留数”的场景
    const off = await gitPost(srv, ctx.ownerToken, '/api/git/snapshot/policy', { enabled: false, intervalMin: 1, keep: 50 });
    eq(off.status, 200, `设置 keep=50（body=${off.text}）`);
    for (let i = 0; i < 7; i += 1) {
      writeGitFile(srv, 'code/q1.py', readGitFile(srv, 'code/q1.py') + `\n# retention ${i}\n`);
      await sleep(1100); // ref 精确到秒，保证时间序唯一
      const r = await gitPost(srv, ctx.ownerToken, '/api/git/snapshot', {});
      eq(r.status, 200, `第 ${i + 1} 个快照 status（body=${r.text}）`);
      snapshots.push(r.data.ref);
    }
    const list = await req(srv.base, 'GET', '/api/git/snapshots?limit=100', { token: ctx.ownerToken });
    assert(list.data.items.length >= 7, `快照数=${list.data.items.length}`);
    const lower = await gitPost(srv, ctx.ownerToken, '/api/git/snapshot/policy', { enabled: false, intervalMin: 1, keep: 5 });
    eq(lower.status, 200, `设置 keep=5（body=${lower.text}）`);
  });

  await test('owner cleanup {pruneSnapshots:true} → removedRefs>0，剩余 ≤ keep', async () => {
    const before = await req(srv.base, 'GET', '/api/git/snapshots?limit=100', { token: ctx.ownerToken });
    const beforeCount = before.data.items.length;
    const r = await gitPost(srv, ctx.ownerToken, '/api/git/cleanup', { pruneSnapshots: true, gc: false });
    eq(r.status, 200, `status（body=${r.text}）`);
    eq(r.data.ok, true, 'ok');
    assert(Number(r.data.removedRefs) > 0, `removedRefs=${r.data.removedRefs}（清理前 ${beforeCount} 个）`);
    assert(typeof r.data.sizeMb === 'number', 'sizeMb');
    const list = await req(srv.base, 'GET', '/api/git/snapshots?limit=100', { token: ctx.ownerToken });
    assert(list.data.items.length <= 5, `剩余快照=${list.data.items.length}`);
    ctx.remainingSnapshots = list.data.items.map((x) => x.ref);
    // 最旧的已被删除，最新应保留
    assert(!ctx.remainingSnapshots.includes(snapshots[0]), '最旧快照应被清理');
    assert(ctx.remainingSnapshots.includes(snapshots[snapshots.length - 1]), '最新快照应保留');
  });

  await test('member POST /api/git/cleanup → 403 git_permission', async () => {
    const r = await gitPost(srv, ctx.memberToken, '/api/git/cleanup', { pruneSnapshots: true });
    eq(r.status, 403, 'status');
    eq(r.data.error, 'git_permission', 'error');
  });

  await test('恢复策略 {enabled:true,intervalMin:1,keep:5}（供持久化用例）', async () => {
    const r = await gitPost(srv, ctx.ownerToken, '/api/git/snapshot/policy', { enabled: true, intervalMin: 1, keep: 5 });
    eq(r.status, 200, `status（body=${r.text}）`);
    eq(r.data.policy.keep, 5, 'keep');
  });
}

async function runGitUs4TagTests(srv, ctx) {
  group('31. Git 里程碑标签（tag 创建/重名/非法/删除权限）');

  await test('owner 给提交打标签「初稿」→ 200，commit 详情 tags 含初稿', async () => {
    const r = await gitPost(srv, ctx.ownerToken, '/api/git/tag', { sha: ctx.commitSha, name: '初稿' });
    eq(r.status, 200, `status（body=${r.text}）`);
    eq(r.data.ok, true, 'ok');
    eq(r.data.name, '初稿', 'name');
    eq(r.data.sha, ctx.commitSha, 'sha');
    const detail = await req(srv.base, 'GET', `/api/git/commit/${ctx.commitSha}`, { token: ctx.memberToken });
    eq(detail.status, 200, 'commit detail status');
    assert(Array.isArray(detail.data.commit.tags) && detail.data.commit.tags.includes('初稿'), `tags=${JSON.stringify(detail.data.commit.tags)}`);
  });

  await test('标签重名 → 409 git_tag_exists', async () => {
    const r = await gitPost(srv, ctx.ownerToken, '/api/git/tag', { sha: ctx.commitSha, name: '初稿' });
    eq(r.status, 409, 'status');
    eq(r.data.error, 'git_tag_exists', 'error');
  });

  await test('非法标签名（空/含空格/含 ../ 超 50 字/以 - 开头）→ 400', async () => {
    const bads = ['', 'has space', 'a..b', 'x'.repeat(51), '-leading'];
    for (const name of bads) {
      const r = await gitPost(srv, ctx.ownerToken, '/api/git/tag', { sha: ctx.commitSha, name });
      eq(r.status, 400, `name=${JSON.stringify(name)} status`);
      assert(['git_path_invalid', 'git_tag_invalid'].includes(r.data.error), `name=${JSON.stringify(name)} error=${r.data.error}`);
    }
  });

  await test('member 也可创建标签（契约 §14：tag POST 全员可用）', async () => {
    const r = await gitPost(srv, ctx.memberToken, '/api/git/tag', { sha: ctx.commitSha, name: '成员标签' });
    eq(r.status, 200, `status（body=${r.text}）`);
    eq(r.data.name, '成员标签', 'name');
  });

  await test('owner DELETE /api/git/tag?name=初稿 → 200 且 log 不再含该标签', async () => {
    const r = await req(srv.base, 'DELETE', `/api/git/tag?name=${encodeURIComponent('初稿')}`, { token: ctx.ownerToken });
    eq(r.status, 200, `status（body=${r.text}）`);
    eq(r.data.deleted, '初稿', 'deleted');
    const detail = await req(srv.base, 'GET', `/api/git/commit/${ctx.commitSha}`, { token: ctx.memberToken });
    assert(!(detail.data.commit.tags || []).includes('初稿'), `tags=${JSON.stringify(detail.data.commit.tags)}`);
  });

  await test('member DELETE 标签 → 403 git_permission', async () => {
    const r = await req(srv.base, 'DELETE', `/api/git/tag?name=${encodeURIComponent('成员标签')}`, { token: ctx.memberToken });
    eq(r.status, 403, 'status');
    eq(r.data.error, 'git_permission', 'error');
  });

  await test('删除不存在的标签 → 404 git_not_found', async () => {
    const r = await req(srv.base, 'DELETE', `/api/git/tag?name=${encodeURIComponent('不存在的标签')}`, { token: ctx.ownerToken });
    eq(r.status, 404, 'status');
    eq(r.data.error, 'git_not_found', 'error');
  });

  await test('不存在的 sha 打标签 → 404 git_not_found', async () => {
    const r = await gitPost(srv, ctx.ownerToken, '/api/git/tag', { sha: '0000000000000000000000000000000000000000', name: '幽灵' });
    eq(r.status, 404, 'status');
    eq(r.data.error, 'git_not_found', 'error');
  });
}

async function runGitUs4ExportTests(srv, ctx) {
  group('32. Git 导出（export zip / 内容一致 / 错误）');

  await test('GET /api/git/export/<sha> → zip 响应头与 PK 文件体', async () => {
    const r = await req(srv.base, 'GET', `/api/git/export/${ctx.commitSha}`, { token: ctx.ownerToken });
    eq(r.status, 200, `status（body=${r.text.slice(0, 200)}）`);
    assert(/zip/i.test(r.headers.get('content-type') || ''), `content-type=${r.headers.get('content-type')}`);
    const cd = r.headers.get('content-disposition') || '';
    assert(cd.includes(`filename="workspace-${ctx.commitSha.slice(0, 7)}.zip"`), `content-disposition=${cd}`);
    assert(r.buf.length > 0 && r.buf.slice(0, 2).toString() === 'PK', `zip 头=${r.buf.slice(0, 2).toString('hex')}`);
    ctx.exportBuf = r.buf;
  });

  await test('导出 zip 可解压，文件内容与该提交一致', async () => {
    const ext = extractZip(ctx.exportBuf, 'export-main');
    eq(ext.status, 0, `解压失败: ${ext.stderr}`);
    const q1 = findExtracted(ext.out, 'code/q1.py');
    const nw = findExtracted(ext.out, 'code/new.py');
    assert(q1, 'zip 中缺少 code/q1.py');
    assert(nw, 'zip 中缺少 code/new.py');
    eq(readFileNorm(q1), 'def answer():\n    return 42\n\n# modified for git e2e\n', 'code/q1.py 内容应与提交一致');
    eq(readFileNorm(nw), 'NEW = True\n', 'code/new.py 内容应与提交一致');
  });

  await test('非法 sha → 400/404，且不返回 zip', async () => {
    for (const sha of ['notasha', '0000000000000000000000000000000000000000']) {
      const r = await req(srv.base, 'GET', `/api/git/export/${encodeURIComponent(sha)}`, { token: ctx.ownerToken });
      assert([400, 404].includes(r.status), `sha=${sha} status=${r.status} body=${r.text.slice(0, 120)}`);
      assert(!(r.buf.length > 0 && r.buf.slice(0, 2).toString() === 'PK'), `sha=${sha} 不应返回 zip`);
    }
  });

  await test('未登录 GET /api/git/export/<sha> → 401', async () => {
    const r = await req(srv.base, 'GET', `/api/git/export/${ctx.commitSha}`);
    eq(r.status, 401, 'status');
  });
}

async function runGitUs3AuditWsTests(srv, ctx) {
  group('33. US3/US4 审计与 WS 广播');

  await test('WS git:changed 覆盖 reason=snapshot 与 tag', async () => {
    await sleep(300); // 广播异步到达
    const events = (ctx.wsUs.messages || []).filter((m) => m.t === 'git:changed');
    const reasons = new Set(events.map((m) => m.payload && m.payload.reason));
    assert(reasons.has('snapshot'), `缺少 reason=snapshot；实际=${[...reasons].join(',')}`);
    assert(reasons.has('tag'), `缺少 reason=tag；实际=${[...reasons].join(',')}`);
    for (const e of events) assert(typeof (e.payload && e.payload.by) === 'string', 'git:changed 缺少 by');
  });

  await test('owner /api/audit 含 git.snapshot / git.tag / git.export / git.cleanup', async () => {
    const r = await req(srv.base, 'GET', '/api/audit?lines=500', { token: ctx.ownerToken });
    eq(r.status, 200, 'status');
    eq(r.data.ok, true, 'ok');
    const actions = new Set((r.data.lines || []).map((x) => x.action));
    for (const a of ['git.snapshot', 'git.tag', 'git.export', 'git.cleanup']) {
      assert(actions.has(a), `审计缺少 ${a}；实际 git.*=${[...actions].filter((x) => String(x).startsWith('git.')).join(',')}`);
    }
  });
}

async function runGitUs3PolicyPersistTests(srv, ctx) {
  group('34. Git 策略持久化（重启实例复用同一 workspace）');

  await test('重启后 status.policy 读回 {enabled:true,intervalMin:1,keep:5}，旧 token 仍有效', async () => {
    await srv.stop();
    await sleep(600);
    try {
      await srv.start();
      await srv.waitReady(20000);
    } catch (e) {
      // 端口可能与旧进程释放存在竞争（Windows），稍等后重试一次
      await sleep(1200);
      await srv.start();
      await srv.waitReady(20000);
    }
    const st = await req(srv.base, 'GET', '/api/git/status', { token: ctx.ownerToken });
    eq(st.status, 200, '重启后 status（token 应随 secret 持久化继续有效）');
    eq(st.data.policy.enabled, true, 'policy.enabled');
    eq(st.data.policy.intervalMin, 1, 'policy.intervalMin');
    eq(st.data.policy.keep, 5, 'policy.keep');
  });

  await test('重启后快照引用仍存在（refs/autosnap 持久化）', async () => {
    const list = await req(srv.base, 'GET', '/api/git/snapshots?limit=50', { token: ctx.ownerToken });
    eq(list.status, 200, 'status');
    assert(list.data.items.length >= 1, `重启后快照数=${list.data.items.length}`);
    for (const it of list.data.items) assert(/^[0-9a-f]{40}$/.test(it.sha || ''), `sha=${it.sha}`);
  });
}

async function runGitUs4ExportLimitTests(srv, ctx) {
  group('35. Git 导出上限（MW_GIT_EXPORT_MAX_MB=1 → 413 git_limit）');
  let bigSha = '';

  await test('准备：登录/认领队长/写 2MB 不可压缩文件并初始化', async () => {
    const owner = await loginAs(srv, 'Git导出队长');
    ctx.ownerToken = owner.token;
    ctx.ws = await wsConnect(`ws://127.0.0.1:${srv.port}/ws?token=${encodeURIComponent(owner.token)}`, { autoPong: true });
    await waitMsg(ctx.ws, (m) => m.t === 'snapshot', 4000, 'export-limit snapshot');
    wsSend(ctx.ws, { t: 'team:claim', payload: {} });
    const ack = await waitMsg(ctx.ws, (m) => m.t === 'team:ack', 4000, 'export-limit claim');
    eq(ack.payload.ok, true, 'team:claim');
    fs.mkdirSync(path.join(srv.workDir, 'code'), { recursive: true });
    fs.writeFileSync(path.join(srv.workDir, 'code/big.bin'), crypto.randomBytes(2 * MB));
    const init = await gitPost(srv, ctx.ownerToken, '/api/git/init', {});
    eq(init.status, 200, `init status（body=${init.text}）`);
    eq(init.data.enabled, true, 'enabled');
    ctx.initSha = init.data.sha;
    const log = await req(srv.base, 'GET', '/api/git/log?limit=1', { token: ctx.ownerToken });
    bigSha = log.data.items[0].sha;
    assert(/^[0-9a-f]{40}$/.test(bigSha), `bigSha=${bigSha}`);
  });

  await test('导出超过 1MB 的提交 → 413 git_limit', async () => {
    const r = await req(srv.base, 'GET', `/api/git/export/${bigSha}`, { token: ctx.ownerToken });
    eq(r.status, 413, `status（body=${r.text.slice(0, 200)}）`);
    eq(r.data.error, 'git_limit', 'error');
  });
}

/* ========================= 主流程 ========================= */

function printSummary(failCount) {
  const pass = results.filter((r) => r.ok).length;
  const fail = results.filter((r) => !r.ok).length;
  const lines = [];
  lines.push('');
  lines.push('='.repeat(78));
  lines.push(`结果汇总：PASS ${pass} / FAIL ${fail}`);
  lines.push('='.repeat(78));
  let g = '';
  for (const r of results) {
    if (r.group !== g) { g = r.group; lines.push(`\n[${g}]`); }
    lines.push(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.name}`);
    if (!r.ok) lines.push(`        ! ${String(r.err || '').split('\n').join('\n        ! ')}`);
  }
  const failed = results.filter((r) => !r.ok);
  if (failed.length) {
    lines.push('\n失败项明细：');
    failed.forEach((r, i) => lines.push(`  ${i + 1}) [${r.group}] ${r.name}\n     ${String(r.err || '').split('\n').join('\n     ')}`));
  }
  lines.push('');
  lines.push(failCount === 0 ? '结论：全部通过 ✔' : `结论：存在 ${failCount} 项失败 ✘`);
  lines.push('');
  const text = lines.join('\n');
  // stdout 在管道下可能是异步写，退出前用 writeSync 保证汇总不丢
  try { fs.writeSync(1, text); } catch { process.stdout.write(text); }
}

async function main() {
  log('工作台 v2.8.3 独立验收 E2E 测试');
  log(`项目根: ${ROOT}`);
  log(`临时目录: ${TMP_ROOT}`);
  log(`Node: ${process.version} / ${process.platform}`);

  const initialDb = snapshotDb();
  // 端口动态申请：避免与 Lead 8080、其他并行成员的自测实例（18092/18094/18095/18096…）冲突
  const portMain = await freePort();
  const portLan = await freePort();
  const portWan = await freePort();
  const portP0 = await freePort();
  const portGit = await freePort();
  const portGitOff = await freePort();
  const mainSrv = new TestServer('main', portMain);
  const lanSrv = new TestServer('lan', portLan);
  const wanSrv = new TestServer('wan', portWan, { publicUrl: 'https://example.test' });
  // P0 安全加固专用实例：owner 专属运行 + 2s 超时 + 并发 1 + 30 天回收站/审计
  const p0Srv = new TestServer('p0', portP0, {
    extraEnv: {
      MW_RUN_POLICY: 'owner',
      MW_RUN_TIMEOUT_MS: '2000',
      MW_RUN_CONCURRENCY: '1',
      MW_TRASH_DAYS: '30',
      MW_AUDIT_KEEP_DAYS: '30',
    },
  });
  const ctx = {};
  const ctxP0 = {};
  const ctxGit = {};
  const ctxGitOff = {};
  // 图形化 Git 专用实例（临时隔离 workspace，MW_GIT_INCLUDE 默认 code,paper）
  const gitSrv = new TestServer('git', portGit, {
    extraEnv: { MW_GIT_INCLUDE: 'code,paper' },
  });
  // Git 功能关闭实例：/api/git/* 应返回 git_unavailable(503)
  const gitOffSrv = new TestServer('gitoff', portGitOff, {
    extraEnv: { MW_GIT_ENABLED: '0' },
  });
  const portGitLim = await freePort();
  const ctxGitLim = {};
  // Git 导出上限实例：MW_GIT_EXPORT_MAX_MB=1，用于验证 413 git_limit
  const gitLimSrv = new TestServer('gitlim', portGitLim, {
    extraEnv: { MW_GIT_INCLUDE: 'code,paper', MW_GIT_EXPORT_MAX_MB: '1' },
  });
  log(`实例端口: main=${portMain} lan=${portLan} wan=${portWan} p0=${portP0} git=${portGit} gitoff=${portGitOff} gitlim=${portGitLim}`);

  try {
    // 启动主实例（LAN 模式）
    await mainSrv.start();
    await mainSrv.waitReady(30000);
    const banner = mainSrv.logs.join('').split(/\r?\n/)
      .filter((l) => /MATHWORK|模式|Token|分片上传|共享目录|运行时|旧版兼容|弱口令/.test(l))
      .map((l) => l.trim())
      .filter(Boolean);
    log(`\n启动日志节选（主实例 port=${mainSrv.port}）:`);
    banner.forEach((l) => log(`  | ${l}`));

    await runBasicTests(mainSrv);
    await runAuthTests(mainSrv, ctx);
    await runNetAndShareSecurityTests(mainSrv, ctx);
    await runWsTests(mainSrv, ctx);
    await runCollabTests(mainSrv, ctx);
    await runUploadTests(mainSrv, ctx);

    // P0 安全加固（契约 §11）：独立实例，避免运行策略/吊销影响主实例用例
    await p0Srv.start();
    await p0Srv.waitReady(15000);
    await runP0RunPolicyTests(p0Srv, ctxP0);
    await runP0TrashTests(p0Srv, ctxP0);
    await runP0RevocationTests(p0Srv, ctxP0);
    await runP0AuditTests(p0Srv, ctxP0);
    await runP0CloseCodeTests(p0Srv, ctxP0);
    await runP0StaticChecks();

    // 图形化 Git（specs/001-graphical-git）：独立临时实例，不影响主实例
    await gitSrv.start();
    await gitSrv.waitReady(20000);
    await runGitCapabilityTests(gitSrv, ctxGit);
    await runGitChangesTests(gitSrv, ctxGit);
    await runGitDiffTests(gitSrv, ctxGit);
    await runGitCommitTests(gitSrv, ctxGit);
    await runGitConcurrencyTests(gitSrv, ctxGit);
    await runGitLogTests(gitSrv, ctxGit);
    await runGitRestoreTests(gitSrv, ctxGit);
    await runGitRevertTests(gitSrv, ctxGit);
    await runGitWsEventTests(gitSrv, ctxGit);
    wsCloseQuiet(ctxGit.ws);

    // Git US3（快照/策略/清理）与 US4（标签/导出）
    await runGitUs3SnapshotTests(gitSrv, ctxGit);
    await runGitUs3SnapshotsListTests(gitSrv, ctxGit);
    await runGitUs3PolicyTests(gitSrv, ctxGit);
    await runGitUs3CleanupTests(gitSrv, ctxGit);
    await runGitUs4TagTests(gitSrv, ctxGit);
    await runGitUs4ExportTests(gitSrv, ctxGit);
    await runGitUs3AuditWsTests(gitSrv, ctxGit);
    await runGitUs3PolicyPersistTests(gitSrv, ctxGit);
    wsCloseQuiet(ctxGit.wsUs);

    // Git 导出上限（独立实例，MW_GIT_EXPORT_MAX_MB=1）
    await gitLimSrv.start();
    await gitLimSrv.waitReady(20000);
    await runGitUs4ExportLimitTests(gitLimSrv, ctxGitLim);
    wsCloseQuiet(ctxGitLim.ws);
    await gitLimSrv.stop();

    await gitOffSrv.start();
    await gitOffSrv.waitReady(15000);
    await runGitDisabledTests(gitOffSrv, ctxGitOff);
    wsCloseQuiet(ctxGitOff.ws);

    // LAN 兼容实例
    await lanSrv.start();
    await lanSrv.waitReady(15000);
    await runLanTests(lanSrv);

    // WAN 实例
    await wanSrv.start();
    await wanSrv.waitReady(15000);
    await runWanTests(wanSrv);

    // 限流放最后（主实例）
    await runRateLimitTests(mainSrv);

    wsCloseQuiet(ctx.wsA);
    wsCloseQuiet(ctx.wsB);
    await sleep(200);
  } catch (e) {
    results.push({ group: '基础设施', name: '测试执行异常中断', ok: false, err: (e && e.stack) || String(e) });
    log(`\n[测试执行异常] ${(e && e.stack) || e}`);
  } finally {
    await mainSrv.stop();
    await lanSrv.stop();
    await wanSrv.stop();
    await p0Srv.stop();
    await gitSrv.stop();
    await gitOffSrv.stop();
    await gitLimSrv.stop();
    await sleep(500);
  }

  // 环境卫生校验
  group('10. 环境卫生与清理（不污染真实 workspace、端口释放、临时目录清理）');

  await test('真实 workspace/data/db.json 的 sha256 与 mtime 未被改动', async () => {
    const now = snapshotDb();
    eq(now.exists, initialDb.exists, 'db.json 存在性');
    if (initialDb.exists) {
      eq(now.hash, initialDb.hash, 'db.json sha256');
      eq(now.mtimeMs, initialDb.mtimeMs, 'db.json mtime');
    }
  });

  await test('全部测试实例端口无监听（子进程已退出）', async () => {
    for (const s of [mainSrv, lanSrv, wanSrv, p0Srv, gitSrv, gitOffSrv, gitLimSrv]) {
      assert(!(await portAlive(s.port)), `端口 ${s.port}（${s.name}）仍在监听`);
      assert(s.exited, `子进程 ${s.name} 未退出`);
    }
  });

  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
  await test('临时目录（share/runtime/workspace）已删除', async () => {
    assert(!fs.existsSync(TMP_ROOT), `临时目录仍存在: ${TMP_ROOT}`);
  });

  const failCount = results.filter((r) => !r.ok).length;
  printSummary(failCount);
  process.exit(failCount === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('FATAL', e);
  process.exit(1);
});