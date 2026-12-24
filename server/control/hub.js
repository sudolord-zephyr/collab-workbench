/**
 * hub.js —— 工作台管家核心（多工作台：每台一个子进程 + 可选一条 Cloudflare 隧道）
 *
 * 职责：
 *   - 工作台生命周期：create / start / stop / setMode / rename / archive / forget
 *   - 目录约定：<root>\<名称>\{workspace,share,runtime,code.txt,workspace.json}
 *   - 旧单工作台数据一次性迁移为「默认工作台」
 *   - 端口池 18000+、PID 自愈、日志读取、磁盘检查
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { spawn } = require('child_process');

const { Registry, nowIso } = require('./registry');
const { startTunnel } = require('./cloudflared');
const gueststore = require('../gueststore');
const serverSettings = require('./settings');
const archiveFolders = require('./archive-dir');
const cloudStore = require('./cloud-store');
const {
  spawnChild, killTree, isAlive, pidMatchesImage, selfImageName, waitSpawn,
  waitHealth, canListen, waitExit,
} = require('./child');

const PORT_START = 18000;
const PORT_END = 18999;
const NAME_MAX = 40;
const RESERVED_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const ILLEGAL_CHARS = /[\\/:*?"<>|\x00-\x1f]/;

/** 本机局域网 IPv4（优先 192.168/10/172.16-31；排除回环/链路本地） */
function lanIpv4() {
  try {
    const cands = [];
    for (const list of Object.values(os.networkInterfaces())) {
      for (const a of list || []) {
        if (!a || a.family !== 'IPv4' || a.internal) continue;
        if (/^127\./.test(a.address) || /^169\.254\./.test(a.address)) continue;
        cands.push(a.address);
      }
    }
    const score = (ip) => (/^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip) ? 0 : 1);
    cands.sort((a, b) => score(a) - score(b));
    return cands[0] || '';
  } catch {
    return '';
  }
}

async function renameWithRetry(from, to, { tries = 12, delayMs = 200 } = {}) {
  let lastErr = null;
  for (let i = 0; i < tries; i++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (e) {
      lastErr = e;
      if (!['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY'].includes(e.code)) break;
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  throw lastErr;
}

class HubError extends Error {
  constructor(msg, status = 400, code = '') {
    super(msg);
    this.status = status;
    this.code = code;
  }
}

function makeId() {
  return `ws_${crypto.randomBytes(4).toString('hex')}`;
}

function randomCode() {
  return String(Math.floor(100000 + Math.random() * 900000));
}

function dirExists(p) {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

function sizeOfDir(dir) {
  let total = 0;
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    let entries;
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const p = path.join(cur, e.name);
      try {
        if (e.isDirectory()) stack.push(p);
        else if (e.isFile()) total += fs.statSync(p).size;
      } catch { /* 跳过占用/权限问题 */ }
    }
  }
  return total;
}

/** 异步目录大小（避免归档时阻塞事件循环） */
async function sizeOfDirAsync(dir, { yieldEvery = 200 } = {}) {
  let total = 0;
  let count = 0;
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    let entries;
    try { entries = await fs.promises.readdir(cur, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const p = path.join(cur, e.name);
      try {
        if (e.isDirectory()) stack.push(p);
        else if (e.isFile()) total += (await fs.promises.stat(p)).size;
      } catch { /* 跳过占用/权限问题 */ }
      if (++count % yieldEvery === 0) await new Promise((r) => setImmediate(r));
    }
  }
  return total;
}

/** 异步执行外部命令（替代 spawnSync，避免阻塞管家事件循环） */
function runCmd(command, args, { timeoutMs = 30 * 60 * 1000, captureStdout = false } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, {
        stdio: ['ignore', captureStdout ? 'pipe' : 'ignore', 'ignore'],
        windowsHide: true,
      });
    } catch (e) {
      resolve({ status: -1, error: e, stdout: '' });
      return;
    }
    let out = '';
    if (captureStdout && child.stdout) {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (c) => { if (out.length < 4 * 1024 * 1024) out += c; });
    }
    let done = false;
    const finish = (status, error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ status, error: error || null, stdout: out });
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      finish(-1, new Error('命令执行超时'));
    }, timeoutMs);
    child.on('error', (e) => finish(-1, e));
    child.on('exit', (code) => finish(code == null ? -1 : code, null));
  });
}

function diskFreeBytes(p) {
  try {
    const st = fs.statfsSync(p);
    return Number(st.bavail) * Number(st.bsize);
  } catch {
    return -1;
  }
}

/** 同盘 rename；跨盘时 copy+delete */
function movePath(src, dst) {
  try {
    fs.renameSync(src, dst);
    return;
  } catch (e) {
    if (e.code !== 'EXDEV') throw e;
  }
  fs.cpSync(src, dst, { recursive: true, force: true });
  fs.rmSync(src, { recursive: true, force: true });
}

class Hub {
  constructor({ dataDir, root, archiveDir, controlUrl = '', competitionRoot = '' }) {
    this.dataDir = dataDir;
    this.root = root;
    this.defaultArchiveDir = archiveDir;
    this.archiveDir = archiveFolders.load(dataDir) || archiveDir;
    this.controlUrl = controlUrl;
    // 比赛型工作台根（默认与默认工作台根同级的「题」目录）
    this.competitionRoot = competitionRoot ? path.resolve(competitionRoot) : path.join(path.dirname(root), '题');
    this.rootFallback = false;
    this.registry = new Registry({
      file: path.join(dataDir, 'control', 'workspaces.json'),
      root,
    });
    /** id -> 运行态（不落盘） */
    this.runtime = new Map();
    this.shuttingDown = false;
    this.tunnelRetryAt = 0;
    this.tunnelDelay = 0;
    this.openingTunnel = null;
    this.pidFile = path.join(dataDir, 'control', 'run', 'pids.json');
    /** 端口分配互斥 + 已预留端口（避免并发创建抢同一端口） */
    this._ports = new Set();
    this._portQueue = Promise.resolve();
    /** 单个工作台的生命周期互斥（start/stop/rename/archive 不允许重叠） */
    this._busy = new Map();
    /** 正在创建的工作台名称（并发同名创建互斥） */
    this._creating = new Set();
    /** 管理页「配置服务器」全局默认参数（settings.json） */
    this.serverSettings = serverSettings.load(this.dataDir);
    /** 云服务器 / 公网地址 / 云同步配置（cloud.json） */
    this.cloud = cloudStore.load(this.dataDir);
  }

  setArchiveDir(value) {
    const dir = archiveFolders.prepare(this, value, true);
    archiveFolders.save(this.dataDir, dir === this.defaultArchiveDir ? '' : dir);
    this.archiveDir = dir;
    return { archiveDir: dir, archiveFree: diskFreeBytes(dir) };
  }

  getServerSettings() {
    return { ...this.serverSettings };
  }

  updateServerSettings(input) {
    const next = serverSettings.normalize(input);
    serverSettings.save(this.dataDir, next);
    this.serverSettings = next;
    return this.getServerSettings();
  }

  getCloudConfig() {
    return {
      ...this.cloud,
      ssh: { ...(this.cloud.ssh || {}) },
      sync: { ...(this.cloud.sync || {}) },
    };
  }

  updateCloudConfig(input) {
    const next = cloudStore.normalize(input, this.cloud);
    cloudStore.save(this.dataDir, next);
    this.cloud = next;
    return this.getCloudConfig();
  }

  /** 同一工作台同一时刻只允许一个生命周期操作 */
  async _withBusy(id, label, fn) {
    const cur = this._busy.get(id);
    if (cur) throw new HubError(`该工作台正在执行「${cur}」，请稍后再试`, 409, 'busy');
    this._busy.set(id, label);
    try {
      return await fn();
    } finally {
      this._busy.delete(id);
    }
  }

  /* ------------------------------ 初始化 ------------------------------ */
  init() {
    fs.mkdirSync(path.join(this.dataDir, 'control'), { recursive: true });
    fs.mkdirSync(path.join(this.dataDir, 'control', 'run'), { recursive: true });
    const migration = this._migrateLegacy();
    this._cleanupOrphans();
    return { migration };
  }

  /** 旧版单工作台数据 → 「默认工作台」 */
  _migrateLegacy() {
    if (this.registry.all.length > 0) return null;
    const legacyWs = path.join(this.dataDir, 'workspace');
    const legacyShare = path.join(this.dataDir, 'share');
    if (!dirExists(legacyWs) && !dirExists(legacyShare)) return null;

    const name = '默认工作台';
    const target = path.join(this.root, name);
    if (dirExists(target)) {
      return { ok: false, msg: `目标目录已存在，未迁移：${target}` };
    }
    try {
      fs.mkdirSync(target, { recursive: true });
      const moves = [
        [legacyWs, path.join(target, 'workspace')],
        [legacyShare, path.join(target, 'share')],
        [path.join(this.dataDir, 'runtime'), path.join(target, 'runtime')],
      ];
      for (const [src, dst] of moves) {
        if (dirExists(src)) movePath(src, dst);
      }
      let code = '';
      const legacyCode = path.join(this.dataDir, 'code.txt');
      if (fs.existsSync(legacyCode)) {
        code = fs.readFileSync(legacyCode, 'utf8').trim();
        try { fs.copyFileSync(legacyCode, path.join(target, 'code.txt')); } catch { /* ignore */ }
      }
      if (!code) {
        code = randomCode();
        fs.writeFileSync(path.join(target, 'code.txt'), code, 'utf8');
      }
      fs.mkdirSync(path.join(target, 'workspace', 'code'), { recursive: true });
      fs.mkdirSync(path.join(target, 'workspace', 'docs'), { recursive: true });
      fs.mkdirSync(path.join(target, 'workspace', 'materials'), { recursive: true });
      fs.mkdirSync(path.join(target, 'share'), { recursive: true });
      fs.mkdirSync(path.join(target, 'runtime'), { recursive: true });
      const ws = {
        id: makeId(),
        name,
        dir: target,
        mode: 'lan',
        code,
        port: this._nextPort(),
        publicUrl: '',
        createdAt: nowIso(),
        archivedAt: null,
        migrated: true,
      };
      fs.writeFileSync(path.join(target, 'workspace.json'),
        JSON.stringify({ name, createdAt: ws.createdAt, version: 1 }, null, 2), 'utf8');
      this.registry.add(ws);
      return { ok: true, ws };
    } catch (e) {
      return { ok: false, msg: `旧数据迁移失败：${e.message}（原数据未移动，请手工处理）` };
    }
  }

  /** 上次异常退出遗留的子进程/隧道（先校验映像名，避免 PID 复用误杀无关进程） */
  _cleanupOrphans() {
    try {
      if (!fs.existsSync(this.pidFile)) return;
      const list = JSON.parse(fs.readFileSync(this.pidFile, 'utf8'));
      const self = selfImageName();
      for (const item of Array.isArray(list) ? list : []) {
        if (!item || !item.pid || !isAlive(item.pid)) continue;
        const image = item.image || (item.role === 'tunnel' ? 'cloudflared.exe' : self);
        if (!pidMatchesImage(item.pid, image)) {
          console.warn(`[hub] 跳过 PID ${item.pid}（映像不是 ${image}，可能已被复用）`);
          continue;
        }
        killTree(item.pid, { force: true, imageName: image });
        console.log(`[hub] 清理残留进程 ${item.pid}（${item.role || ''}）`);
      }
    } catch { /* ignore */ }
    try { fs.writeFileSync(this.pidFile, '[]', 'utf8'); } catch { /* ignore */ }
  }

  _persistPids() {
    const list = [];
    const self = selfImageName();
    for (const [id, rt] of this.runtime) {
      if (rt.pid && isAlive(rt.pid)) list.push({ pid: rt.pid, wsId: id, role: 'server', image: self });
      if (rt.tunnelPid && isAlive(rt.tunnelPid)) list.push({ pid: rt.tunnelPid, wsId: id, role: 'tunnel', image: 'cloudflared.exe' });
    }
    try {
      fs.mkdirSync(path.dirname(this.pidFile), { recursive: true });
      fs.writeFileSync(this.pidFile, JSON.stringify(list), 'utf8');
    } catch { /* ignore */ }
  }

  /* ------------------------------ 校验 ------------------------------ */
  validateName(raw, baseRoot = this.root) {
    const name = String(raw == null ? '' : raw).trim();
    if (!name) throw new HubError('工作台名称不能为空', 400, 'invalid_name');
    if (name.length > NAME_MAX) throw new HubError(`名称最长 ${NAME_MAX} 个字符`, 400, 'invalid_name');
    if (ILLEGAL_CHARS.test(name)) throw new HubError('名称不能包含 \\ / : * ? " < > | 等字符', 400, 'invalid_name');
    if (/[ .]$/.test(name)) throw new HubError('名称不能以空格或英文句点结尾', 400, 'invalid_name');
    if (name === '.' || name === '..') throw new HubError('名称不合法', 400, 'invalid_name');
    if (RESERVED_NAMES.test(name)) throw new HubError('该名称是 Windows 保留名，请换一个', 400, 'invalid_name');
    if (this.registry.findByName(name)) throw new HubError(`已存在同名工作台：${name}`, 409, 'name_exists');
    const target = path.join(baseRoot, name);
    if (fs.existsSync(target)) throw new HubError(`目录已存在：${target}，请换一个名称`, 409, 'dir_exists');
    return name;
  }

  validateCode(raw) {
    const code = String(raw == null ? '' : raw).trim();
    if (!code) return randomCode();
    if (code.length < 4 || code.length > 64) throw new HubError('口令长度需在 4~64 位之间', 400, 'invalid_code');
    if (/\s/.test(code)) throw new HubError('口令不能包含空白字符', 400, 'invalid_code');
    return code;
  }

  /* ------------------------------ 查询 ------------------------------ */
  _baseWsInfo(ws) {
    const rt = this.runtime.get(ws.id) || {};
    const guests = this._guestCounts(ws);
    return {
      id: ws.id,
      name: ws.name,
      dir: ws.dir,
      mode: ws.mode,
      code: ws.code,
      port: ws.port || null,
      publicUrl: rt.status === 'running' ? (rt.publicUrl || '') : '',
      connecting: !!rt.connecting,
      quickTunnel: !this.cloud.publicBase,
      retryAfter: this.cloud.publicBase || rt.publicUrl ? 0 : this._retrySeconds(),
      status: ws.archivedAt ? 'archived' : (rt.status || 'stopped'),
      error: rt.error || '',
      warning: rt.warning || '',
      pid: rt.pid || null,
      startedAt: rt.startedAt || null,
      createdAt: ws.createdAt,
      archivedAt: ws.archivedAt || null,
      archiveZip: ws.archiveZip || '',
      migrated: !!ws.migrated,
      kind: ws.kind || 'workbench',
      competition: !!ws.competition,
      materialsDir: ws.materialsDir || path.join(ws.dir, 'workspace', 'materials'),
      localUrl: rt.status === 'running' && rt.localUrl ? rt.localUrl : (ws.port ? `http://127.0.0.1:${ws.port}/` : ''),
      guestPending: guests.pending,
      guestOnline: guests.online,
      guestLink: rt.status === 'running' ? this._guestLink(ws, rt) : '',
    };
  }

  /* ------------------------------ 访客（文件对接） ------------------------------ */

  _guestRuntime(ws) {
    return path.join(ws.dir, 'runtime');
  }

  _guestCounts(ws) {
    try {
      const dir = this._guestRuntime(ws);
      const requests = gueststore.readRequests(dir);
      const decisions = gueststore.readDecisions(dir);
      const sessions = gueststore.readSessions(dir);
      const now = Date.now();
      const pending = requests.filter((r) => !decisions[r.id] && !r.expiredAt
        && now - Number(r.createdAt || 0) <= gueststore.PENDING_TTL_MS).length;
      const online = Object.values(sessions).filter((s) => s && s.online).length;
      return { pending, online };
    } catch {
      return { pending: 0, online: 0 };
    }
  }

  /** 访客链接：仅运行中可用；publicUrl 优先，否则局域网 IP + 端口（不能用 127.0.0.1 给老师） */
  _guestLink(ws, rt) {
    if (!ws.port) return '';
    const pub = rt.publicUrl || '';
    if (ws.mode === 'public' && !pub) return '';
    if (pub) return `${String(pub).replace(/\/+$/, '')}/guest`;
    const ip = lanIpv4();
    if (!ip) return '';
    return `http://${ip}:${ws.port}/guest`;
  }

  /** 管理页访客弹窗数据（合并 requests/decisions/sessions） */
  guestAdmin(id) {
    const ws = this.registry.get(id);
    if (!ws) throw new HubError('工作台不存在', 404, 'not_found');
    const dir = this._guestRuntime(ws);
    const now = Date.now();
    const requests = gueststore.readRequests(dir);
    const decisions = gueststore.readDecisions(dir);
    const sessions = gueststore.readSessions(dir);
    const rt = this.runtime.get(id) || {};
    const running = rt.status === 'running';
    const pending = [];
    const approved = [];
    const decided = [];
    for (const r of requests) {
      const d = decisions[r.id];
      const brief = {
        id: r.id, name: r.name, note: r.note || '', ip: r.ip || '', createdAt: r.createdAt,
      };
      if (!d) {
        if (!r.expiredAt && now - Number(r.createdAt || 0) <= gueststore.PENDING_TTL_MS) {
          pending.push(brief);
        } else {
          decided.push({ ...brief, action: 'expired', at: r.expiredAt || Number(r.createdAt || 0) });
        }
        continue;
      }
      if (d.action === 'approve') {
        const s = sessions[r.id] || {};
        approved.push({
          ...brief,
          decidedAt: d.at,
          online: !!s.online,
          lastSeenAt: Number(s.lastSeenAt) || 0,
        });
      } else {
        decided.push({ ...brief, action: d.action, at: d.at });
      }
    }
    pending.sort((a, b) => Number(b.createdAt) - Number(a.createdAt));
    approved.sort((a, b) => Number(b.decidedAt) - Number(a.decidedAt));
    decided.sort((a, b) => Number(b.at) - Number(a.at));
    return {
      ok: true,
      guestLink: running ? this._guestLink(ws, rt) : '',
      running,
      pending,
      approved,
      decided: decided.slice(0, 20),
    };
  }

  /** 管理页写审批/撤销（唯一写者：管家） */
  decideGuest(id, rid, action) {
    const ws = this.registry.get(id);
    if (!ws) throw new HubError('工作台不存在', 404, 'not_found');
    if (!gueststore.RID_RE.test(String(rid || ''))) throw new HubError('申请不存在', 404, 'not_found');
    if (!['approve', 'reject', 'revoke'].includes(action)) throw new HubError('无效操作', 400, 'invalid_action');
    const dir = this._guestRuntime(ws);
    if (!gueststore.findRequest(dir, rid)) throw new HubError('申请不存在', 404, 'not_found');
    const cur = gueststore.readDecisions(dir)[rid];
    if (action === 'approve') {
      if (cur) throw new HubError(cur.action === 'approve' ? '该申请已通过' : '该申请已处理，请让访客重新申请', 409, 'already_decided');
    } else if (action === 'reject') {
      if (cur) throw new HubError('该申请已处理', 409, 'already_decided');
    } else if (!cur || cur.action !== 'approve') {
      throw new HubError('只能撤销已通过的访客', 409, 'not_approved');
    }
    gueststore.writeDecision(dir, rid, action, Date.now());
    console.log(`[guest] ${action} ${ws.name} ${rid}`);
    return { ok: true, action, rid };
  }

  state() {
    const active = this.registry.active().map((w) => this._baseWsInfo(w));
    const archived = this.registry.archived().map((w) => this._baseWsInfo(w));
    let free = 0;
    let total = 0;
    try {
      const st = fs.statfsSync(this.root);
      free = Number(st.bavail) * Number(st.bsize);
      total = Number(st.blocks) * Number(st.bsize);
    } catch { /* ignore */ }
    return {
      root: this.root,
      rootFallback: !!this.rootFallback,
      competitionRoot: this.competitionRoot,
      archiveDir: this.archiveDir,
      workspaces: active,
      archived,
      disk: { free, total },
      archiveFree: fs.existsSync(this.archiveDir) ? diskFreeBytes(this.archiveDir) : -1,
      adminCodeFile: path.join(this.dataDir, 'control', 'admin-code.txt'),
    };
  }

  logs(id, type = 'server', tail = 200) {
    const ws = this.registry.get(id);
    if (!ws) throw new HubError('工作台不存在', 404, 'not_found');
    const file = path.join(ws.dir, 'runtime', type === 'tunnel' ? 'cloudflared.log' : 'server.log');
    if (!fs.existsSync(file)) return { file, text: '（暂无日志）' };
    const n = Math.max(1, Math.min(2000, Number(tail) || 200));
    // 只读末尾一段，避免大日志整文件读入阻塞事件循环
    let raw = '';
    try {
      const size = fs.statSync(file).size;
      const maxBytes = 256 * 1024;
      if (size <= maxBytes) {
        raw = fs.readFileSync(file, 'utf8');
      } else {
        const fd = fs.openSync(file, 'r');
        try {
          const buf = Buffer.alloc(maxBytes);
          fs.readSync(fd, buf, 0, maxBytes, size - maxBytes);
          raw = buf.toString('utf8');
          const nl = raw.indexOf('\n');
          if (nl >= 0) raw = raw.slice(nl + 1);
        } finally {
          fs.closeSync(fd);
        }
      }
    } catch (e) {
      return { file, text: `（日志读取失败：${e.code || e.message}）` };
    }
    const lines = raw.split(/\r?\n/);
    return { file, text: lines.slice(-n).join('\n') };
  }

  /** 读取日志末尾若干行（用于把启动失败的真实原因带给用户） */
  _tailLog(id, type = 'server', lines = 3) {
    try {
      const r = this.logs(id, type, lines);
      return String(r.text || '').split(/\r?\n/).filter(Boolean).slice(-lines).join(' | ');
    } catch {
      return '';
    }
  }

  /* ------------------------------ 端口 ------------------------------ */
  _nextPort() {
    const used = new Set(this.registry.all.map((w) => w.port).filter(Boolean));
    for (const p of this._ports) used.add(p);
    for (let p = PORT_START; p <= PORT_END; p++) {
      if (!used.has(p)) return p;
    }
    return PORT_START;
  }

  /** 串行分配端口（互斥 + 预留），避免并发创建抢到同一端口 */
  _allocPort(ws) {
    const run = async () => {
      // 本工作台自己的旧端口不算冲突：重启时优先沿用，队友收藏的地址不会变
      const used = new Set(this.registry.all
        .filter((w) => !ws || w.id !== ws.id)
        .map((w) => w.port).filter(Boolean));
      for (const p of this._ports) used.add(p);
      const tryPort = async (p) => {
        if (used.has(p) || this._ports.has(p)) return false;
        if (await canListen(p)) {
          this._ports.add(p);
          return true;
        }
        return false;
      };
      const preferred = ws && ws.port;
      if (preferred && !used.has(preferred) && await tryPort(preferred)) return preferred;
      for (let p = PORT_START; p <= PORT_END; p++) {
        if (await tryPort(p)) return p;
      }
      throw new HubError(`端口池 ${PORT_START}-${PORT_END} 已耗尽，请先停止不用的工作台`, 500, 'no_port');
    };
    const p = this._portQueue.then(run, run);
    this._portQueue = p.then(() => {}, () => {});
    return p;
  }

  _releasePort(port) {
    if (port) this._ports.delete(port);
  }

  /* ------------------------------ 子进程 ------------------------------ */
  _envFor(ws, port, publicUrl, { direct = false } = {}) {
    const env = {
      ...process.env,
      ...serverSettings.envFor(this.serverSettings),
      MW_ROLE: 'child',
      PORT: String(port),
      MW_HOST: '0.0.0.0',
      MW_WORKSPACE_NAME: ws.name,
      MW_WORKSPACE: path.join(ws.dir, 'workspace'),
      MATHWORK_SHARE: path.join(ws.dir, 'share'),
      MW_RUNTIME_DIR: path.join(ws.dir, 'runtime'),
      MW_CODE: ws.code,
      MATHWORK_CODE: ws.code,
      MW_CONTROL_URL: this.controlUrl || '',
    };
    if (publicUrl) {
      env.MW_PUBLIC_URL = publicUrl;
      // 隧道/反代后面才信任 X-Forwarded-For；云服务器直连 IP:端口时必须为 0，防伪造来源 IP
      env.MW_TRUST_PROXY = direct ? '0' : '1';
    } else {
      delete env.MW_PUBLIC_URL;
      delete env.MW_TRUST_PROXY;
    }
    return env;
  }

  _retrySeconds() {
    return Math.max(0, Math.ceil((this.tunnelRetryAt - Date.now()) / 1000));
  }

  async _openTunnel(ws) {
    const limited = () => new HubError(
      'Cloudflare 临时隧道申请被限流（HTTP 429）。工作台将在 ' + this._retrySeconds() + ' 秒后允许重试。',
      429, 'tunnel_rate_limited'
    );
    if (this._retrySeconds()) throw limited();
    if (this.openingTunnel) throw new HubError('正在为另一个工作台申请临时隧道，请稍后再试。', 409, 'tunnel_busy');
    const controller = new AbortController();
    this.openingTunnel = controller;
    try {
      const tunnel = await startTunnel({
        dataDir: this.dataDir, logPath: path.join(ws.dir, 'runtime', 'cloudflared.log'),
        signal: controller.signal,
      });
      this.tunnelDelay = 0;
      this.tunnelRetryAt = 0;
      return tunnel;
    } catch (err) {
      if (err.code === 'tunnel_rate_limited') {
        // All quick tunnels use the same outbound IP. Never keep retrying in
        // the background or try to work around the provider's rate limit.
        this.tunnelDelay = Math.min(900, Math.max(60, this.tunnelDelay * 2));
        const seconds = Math.max(this.tunnelDelay, err.retryAfter || 0);
        this.tunnelRetryAt = Date.now() + seconds * 1000;
        throw limited();
      }
      throw new HubError(err.message || '无法建立临时隧道。', 502, 'tunnel_unavailable');
    } finally {
      this.openingTunnel = null;
    }
  }

  _attachTunnel(ws, rt, tunnel) {
    const file = path.join(ws.dir, 'runtime', 'public-url.txt');
    tunnel.activate(ws.port);
    try { fs.writeFileSync(file, tunnel.url, 'utf8'); } catch { /* optional */ }
    tunnel.signal.addEventListener('abort', () => {
      if (this.runtime.get(ws.id) !== rt || rt.tunnelStop !== tunnel.stop) return;
      rt.tunnelPid = null;
      rt.tunnelStop = null;
      rt.publicUrl = '';
      try { fs.rmSync(file, { force: true }); } catch { /* optional */ }
      if (rt.status === 'running' && !this.shuttingDown) {
        rt.warning = '临时隧道已断开。请重新连接公网，或切回局域网。';
        this._persistPids();
      }
    }, { once: true });
  }

  async _startChild(ws, prepared = null) {
    const rt = this.runtime.get(ws.id) || {};
    this.runtime.set(ws.id, rt);
    rt.status = 'starting';
    rt.error = '';
    rt.warning = '';
    rt.startedAt = Date.now();
    let publicUrl = '';
    let directPublic = false;
    let tunnel = prepared;
    if (ws.mode === 'public') {
      const base = this.cloud.publicBase;
      if (base && !prepared) {
        publicUrl = cloudStore.publicUrlFor(base, ws.port);
        directPublic = true;
      } else {
        try {
          tunnel = prepared || await this._openTunnel(ws);
          if (!tunnel.alive) throw new HubError('临时隧道已断开。', 502, 'tunnel_closed');
          rt.tunnelStop = tunnel.stop;
          rt.tunnelPid = tunnel.proc.pid;
          publicUrl = tunnel.url;
        } catch (err) {
          if (this.shuttingDown || prepared) throw err;
          // A new or previously stopped workspace still needs a usable LAN service.
          rt.warning = this._lanWarning(err);
          this.registry.update(ws.id, { mode: 'lan', publicUrl: '' });
          tunnel = null;
        }
      }
    }
    if (this.shuttingDown) throw new HubError('工作台正在退出。', 503, 'shutting_down');

    try {
      await this._launchService(ws, rt, publicUrl, directPublic);
      if (tunnel) {
        if (!tunnel.alive) throw new HubError('临时隧道已断开，请重试。', 502, 'tunnel_closed');
        this._attachTunnel(ws, rt, tunnel);
      }
      rt.publicUrl = publicUrl;
      return publicUrl;
    } catch (err) {
      tunnel?.stop();
      if (rt.status === 'running') await this._stopRuntime(ws);
      throw err;
    }
  }

  async _launchService(ws, rt, publicUrl, directPublic) {
    const env = this._envFor(ws, ws.port, publicUrl, { direct: directPublic });
    const logPath = path.join(ws.dir, 'runtime', 'server.log');
    let child;
    try {
      child = spawnChild({ env, logPath });
    } catch (e) {
      rt.status = 'error';
      rt.error = `无法启动子进程：${e.message}`;
      this._persistPids();
      throw new HubError(rt.error, 500, 'spawn_failed');
    }
    rt.child = child;
    rt.pid = child.pid;
    rt.localUrl = `http://127.0.0.1:${ws.port}/`;
    this._persistPids();

    // 等 spawn 事件（替代盲等 250ms），失败信息更准确
    const spawnErr = await waitSpawn(child);
    if (spawnErr) {
      rt.status = 'error';
      rt.error = `工作台进程启动失败：${spawnErr.code || ''} ${spawnErr.message || ''}`.trim();
      this._persistPids();
      throw new HubError(rt.error, 500, 'child_spawn_failed');
    }

    const ok = await waitHealth(ws.port);
    if (!ok) {
      try { child.kill(); } catch { /* ignore */ }
      killTree(child.pid, { force: true, imageName: selfImageName() });
      rt.status = 'error';
      const reason = this._tailLog(ws.id, 'server', 3);
      rt.error = `服务启动超时（端口 ${ws.port} 未响应 /healthz）${reason ? `：${reason}` : '，详见日志'}`;
      this._persistPids();
      throw new HubError(rt.error, 500, 'health_timeout');
    }
    rt.status = 'running';
    rt.startedAt = Date.now();
    child.on('exit', (code) => {
      const cur = this.runtime.get(ws.id);
      if (cur !== rt || cur.child !== child || this.shuttingDown) return;
      if (cur.status === 'stopping' || cur.status === 'stopped') return;
      // 子进程意外退出：隧道必须一起收掉，否则公网地址会指向死服务
      if (cur.tunnelStop) { try { cur.tunnelStop(); } catch { /* ignore */ } }
      cur.tunnelStop = null;
      cur.tunnelPid = null;
      cur.publicUrl = '';
      cur.status = 'error';
      cur.error = `服务意外退出（code=${code}）`;
      cur.pid = null;
      this._releasePort(ws.port);
      this._persistPids();
    });
    this._persistPids();
  }

  async _stopRuntime(ws) {
    const rt = this.runtime.get(ws.id);
    if (!rt) return;
    rt.status = 'stopping';
    if (rt.tunnelStop) {
      try { rt.tunnelStop(); } catch { /* ignore */ }
      rt.tunnelStop = null;
      rt.tunnelPid = null;
    }
    const child = rt.child;
    // 句柄 kill 最可靠（Windows 下等价 TerminateProcess），不依赖 exe 名编码/映像校验
    if (child) { try { child.kill(); } catch { /* ignore */ } }
    if (rt.pid) killTree(rt.pid, { force: true, imageName: selfImageName() });
    if (child) await waitExit(child, 6000);
    rt.pid = null;
    rt.child = null;
    rt.publicUrl = '';
    rt.status = 'stopped';
    this._releasePort(ws.port);
    try { fs.rmSync(path.join(ws.dir, 'runtime', 'public-url.txt'), { force: true }); } catch { /* ignore */ }
    this._persistPids();
    // 等端口释放（最多 5s）
    for (let i = 0; i < 20; i++) {
      if (await canListen(ws.port)) break;
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  /* ------------------------------ 生命周期 API ------------------------------ */
  async create({ name, mode, code, competition } = {}) {
    const isComp = !!competition;
    const baseRoot = isComp ? this.competitionRoot : this.root;
    const kind = isComp ? 'competition' : 'workbench';
    const cleanName = this.validateName(name, baseRoot);
    if (this._creating.has(cleanName)) throw new HubError(`正在创建同名工作台：${cleanName}，请稍候`, 409, 'busy');
    const cleanMode = mode === 'lan' ? 'lan' : 'public';
    const cleanCode = this.validateCode(code);
    const dir = path.join(baseRoot, cleanName);
    this._creating.add(cleanName);

    try {
      fs.mkdirSync(path.join(dir, 'workspace', 'code'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'workspace', 'docs'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'workspace', 'materials'), { recursive: true });
      if (isComp) fs.mkdirSync(path.join(dir, 'workspace', 'materials'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'share'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'runtime'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'code.txt'), cleanCode, 'utf8');
      fs.writeFileSync(path.join(dir, 'workspace.json'),
        JSON.stringify({ name: cleanName, createdAt: nowIso(), version: 1, kind, competition: isComp }, null, 2), 'utf8');

      const ws = {
        id: makeId(),
        name: cleanName,
        dir,
        mode: cleanMode,
        code: cleanCode,
        port: this._nextPort(),
        publicUrl: '',
        createdAt: nowIso(),
        archivedAt: null,
        kind,
      };
      if (isComp) {
        ws.competition = true;
        ws.materialsDir = path.join(dir, 'workspace', 'materials');
      }
      this.runtime.set(ws.id, { status: 'starting', error: '', publicUrl: '' });
      try {
        ws.port = await this._allocPort(ws);
        this.registry.add(ws);
        const publicUrl = await this._startChild(ws);
        return { ws: this._baseWsInfo(ws), publicUrl };
      } catch (e) {
        // 回滚：杀进程/隧道、删目录、撤注册表、释放端口
        try { await this._stopRuntime(ws); } catch { /* ignore */ }
        this.runtime.delete(ws.id);
        this._releasePort(ws.port);
        try { if (this.registry.get(ws.id)) this.registry.remove(ws.id); } catch { /* ignore */ }
        if (process.env.MW_DEBUG_KEEP) {
          console.error('[debug] 创建失败，保留目录用于排查：', dir);
        } else {
          try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
        }
        throw e;
      }
    } finally {
      this._creating.delete(cleanName);
    }
  }

  /** 把上传的赛题/材料写入工作台的 workspace\materials（比赛型）。返回保存的文件名。 */
  saveMaterials(id, files) {
    const ws = this.registry.get(id);
    if (!ws) throw new HubError('工作台不存在', 404, 'not_found');
    const dir = path.join(ws.dir, 'workspace', 'materials');
    fs.mkdirSync(dir, { recursive: true });
    const saved = [];
    for (const f of files || []) {
      if (!f || !f.buffer) continue;
      let base = path.basename(String(f.originalname || 'file'))
        .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim();
      if (!base || base === '.' || base === '..') base = 'file';
      let target = path.join(dir, base);
      let i = 1;
      while (fs.existsSync(target)) {
        const ext = path.extname(base);
        const stem = base.slice(0, base.length - ext.length);
        target = path.join(dir, `${stem}_${i}${ext}`);
        i++;
      }
      fs.writeFileSync(target, f.buffer);
      saved.push(path.basename(target));
    }
    return { dir, saved };
  }

  async start(id) {
    const ws = this.registry.get(id);
    if (!ws) throw new HubError('工作台不存在', 404, 'not_found');
    if (ws.archivedAt) throw new HubError('工作台已归档，无法启动', 409, 'archived');
    if (!dirExists(ws.dir)) throw new HubError(`工作台目录不存在：${ws.dir}`, 409, 'dir_missing');
    return this._withBusy(id, '启动', async () => {
      const rt = this.runtime.get(id);
      if (rt && (rt.status === 'running' || rt.status === 'starting')) {
        return { ws: this._baseWsInfo(ws) };
      }
      ws.port = await this._allocPort(ws);
      this.registry.update(id, { port: ws.port });
      this.runtime.set(id, { status: 'starting', error: '', publicUrl: '' });
      try {
        await this._startChild(ws);
      } catch (e) {
        this._releasePort(ws.port);
        throw e;
      }
      return { ws: this._baseWsInfo(ws) };
    });
  }

  async stop(id) {
    const ws = this.registry.get(id);
    if (!ws) throw new HubError('工作台不存在', 404, 'not_found');
    return this._withBusy(id, '停止', async () => {
      await this._stopRuntime(ws);
      return { ws: this._baseWsInfo(ws) };
    });
  }

  _lanWarning(err) {
    return (err.code === 'tunnel_rate_limited' ? 'Cloudflare 临时隧道申请被限流（HTTP 429）。' : err.message) +
      '局域网仍可使用。';
  }

  async setMode(id, mode) {
    const ws = this.registry.get(id);
    if (!ws) throw new HubError('工作台不存在', 404, 'not_found');
    if (ws.archivedAt) throw new HubError('工作台已归档', 409, 'archived');
    const target = mode === 'lan' ? 'lan' : 'public';
    return this._withBusy(id, '切换模式', async () => {
      const rt = this.runtime.get(id);
      if (rt?.status !== 'running') {
        this.registry.update(id, { mode: target, publicUrl: '' });
        if (rt) rt.warning = '';
        return { ws: this._baseWsInfo(ws) };
      }
      if (ws.mode === target && (target === 'lan' || rt.publicUrl)) {
        return { ws: this._baseWsInfo(ws) };
      }

      let prepared = null;
      if (target === 'public' && !this.cloud.publicBase) {
        // Verify the isolated origin first, while the existing LAN server
        // and its WebSockets continue serving the original workspace.
        rt.connecting = true;
        rt.warning = '';
        try {
          prepared = await this._openTunnel(ws);
          if (this.shuttingDown || rt.status !== 'running' || !prepared.alive) {
            prepared.stop();
            throw new HubError('连接状态已变化，请重新检查工作台。', 409, 'tunnel_closed');
          }
        } catch (err) {
          rt.warning = ws.mode === 'lan' ? this._lanWarning(err)
            : err.code === 'tunnel_rate_limited' ? 'Cloudflare 暂时限制了公网重连（HTTP 429）。' : '公网重连失败。' + err.message;
          throw err;
        } finally {
          rt.connecting = false;
        }
      }

      const restart = async (next, tunnel = null) => {
        if (this.shuttingDown) throw new HubError('工作台正在退出。', 503, 'shutting_down');
        ws.port = await this._allocPort(ws);
        this.registry.update(id, { mode: next, publicUrl: '', port: ws.port });
        this.runtime.set(id, { status: 'starting', error: '', publicUrl: '' });
        await this._startChild(ws, tunnel);
      };
      try {
        await this._stopRuntime(ws);
        await restart(target, prepared);
      } catch (err) {
        prepared?.stop();
        await this._stopRuntime(ws);
        if (this.shuttingDown || target !== 'public') throw err;
        // The new child may fail even after a successful tunnel handshake.
        try {
          await restart('lan');
          this.runtime.get(id).warning = '公网服务启动失败，已恢复局域网。';
        } catch (rollback) {
          this._releasePort(ws.port);
          throw rollback;
        }
        throw new HubError('公网服务启动失败，已恢复局域网。' + err.message, 502, 'public_start_failed');
      }
      return { ws: this._baseWsInfo(ws) };
    });
  }

  async rename(id, rawName) {
    const ws = this.registry.get(id);
    if (!ws) throw new HubError('工作台不存在', 404, 'not_found');
    if (ws.archivedAt) throw new HubError('已归档工作台不能改名', 409, 'archived');
    const cleanName = this.validateName(rawName);
    if (cleanName === ws.name) return { ws: this._baseWsInfo(ws) };
    const target = path.join(this.root, cleanName);
    if (fs.existsSync(target)) throw new HubError(`目录已存在：${target}`, 409, 'dir_exists');
    return this._withBusy(id, '改名', async () => {
      const wasRunning = this.runtime.get(id)?.status === 'running';
      if (wasRunning) await this._stopRuntime(ws);
      try {
        await renameWithRetry(ws.dir, target);
      } catch (e) {
        if (wasRunning) { this.runtime.set(id, { status: 'stopped' }); await this._startChild(ws); }
        throw new HubError(`文件夹改名失败：${e.message}（可能有文件被占用）`, 500, 'rename_failed');
      }
      const oldDir = ws.dir;
      ws.name = cleanName;
      ws.dir = target;
      ws.publicUrl = '';
      this.registry.update(id, { name: cleanName, dir: target, publicUrl: '' });
      try {
        const meta = path.join(target, 'workspace.json');
        const j = fs.existsSync(meta) ? JSON.parse(fs.readFileSync(meta, 'utf8')) : {};
        j.name = cleanName;
        fs.writeFileSync(meta, JSON.stringify({ ...j, version: 1 }, null, 2), 'utf8');
      } catch { /* ignore */ }
      if (wasRunning) {
        ws.port = await this._allocPort(ws);
        this.registry.update(id, { port: ws.port });
        this.runtime.set(id, { status: 'stopped' });
        await this._startChild(ws);
      }
      console.log(`[hub] 工作台改名：${oldDir} -> ${target}`);
      return { ws: this._baseWsInfo(ws) };
    });
  }

  /** 归档：停服 → 文件夹加 _归档 → zip 到归档目录 → 校验 → 删除文件夹 */
  async archive(id, expectedDir) {
    const ws = this.registry.get(id);
    if (!ws) throw new HubError('工作台不存在', 404, 'not_found');
    if (ws.archivedAt) throw new HubError('工作台已归档', 409, 'archived');
    return this._withBusy(id, '归档', async () => {
      // Snapshot the destination before any await. Refuse stale confirmations
      // and check that the disk is still present before stopping a live service.
      const archiveDir = this.archiveDir;
      if (expectedDir != null && expectedDir !== archiveDir) {
        throw new HubError('归档位置已更改，请关闭后重新确认归档。', 409, 'archive_changed');
      }
      try {
        archiveFolders.prepare(this, archiveDir, archiveDir === this.defaultArchiveDir);
      } catch (e) {
        throw new HubError(`归档目录不可用：${archiveDir}（${e.code || e.message}）`, 500, 'archive_unavailable');
      }

      const archivedName = `${ws.name}_归档`;
      const target = path.join(this.root, archivedName);
      if (fs.existsSync(target)) {
        throw new HubError(`归档目标已存在：${target}，请先手工处理旧归档`, 409, 'archive_exists');
      }

      // 空间检查（zip 预估按 1.2 倍）；目录大小异步统计，避免阻塞管理页
      const size = await sizeOfDirAsync(ws.dir);
      const need = Math.ceil(size * 1.2);
      const free = diskFreeBytes(archiveDir);
      if (free >= 0 && free < need) {
        throw new HubError(`归档盘空间不足：需要约 ${(need / 1024 / 1024).toFixed(0)} MB，剩余 ${(free / 1024 / 1024).toFixed(0)} MB`, 500, 'no_space');
      }

      const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 13);
      const zipPath = path.join(archiveDir, `${archivedName}_${stamp}.zip`);

      if (fs.existsSync(zipPath)) {
        throw new HubError('目标压缩包已存在，请稍后重试或选择其他归档文件夹。', 409, 'archive_exists');
      }
      if (this.runtime.get(id)?.status === 'running') await this._stopRuntime(ws);
      await renameWithRetry(ws.dir, target);

      const restore = async () => {
        try {
          if (dirExists(target) && !dirExists(ws.dir)) await renameWithRetry(target, ws.dir);
        } catch (e) {
          console.error(`[hub] 归档回滚失败，请手工把 ${target} 改回 ${ws.dir}：`, e.message);
        }
      };

      try {
        let zipped = false;
        let zipErr = '';
        // 优先用 Windows 自带 tar（bsdtar 支持 -a 自动按扩展名压缩），异步执行不阻塞管理页
        const r = await runCmd('tar', ['-a', '-c', '-f', zipPath, '-C', this.root, archivedName], { timeoutMs: 30 * 60 * 1000 });
        if (r.status === 0 && fs.existsSync(zipPath) && fs.statSync(zipPath).size > 0) {
          zipped = true;
        } else {
          zipErr = r.error ? r.error.message : `tar 退出码 ${r.status}`;
        }
        if (!zipped) {
          // 回退 PowerShell Compress-Archive
          const ps = await runCmd('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
            `Compress-Archive -LiteralPath '${target.replace(/'/g, "''")}' -DestinationPath '${zipPath.replace(/'/g, "''")}' -Force`], { timeoutMs: 30 * 60 * 1000 });
          if (ps.status === 0 && fs.existsSync(zipPath) && fs.statSync(zipPath).size > 0) zipped = true;
          else zipErr += `；Compress-Archive 失败（${ps.status}）`;
        }
        if (!zipped) throw new HubError(`压缩失败：${zipErr}`, 500, 'zip_failed');

        // 校验 zip 内含关键数据
        const list = await runCmd('tar', ['-tf', zipPath], { timeoutMs: 120000, captureStdout: true });
        // 注意：tar 输出的中文文件名在 Windows 上可能是 OEM 编码，只校验 ASCII 关键文件
        const listing = list.stdout || '';
        const hasCode = listing.includes('code.txt');
        const hasWs = listing.includes('workspace.json') || listing.includes('workspace/data');
        if (!hasCode || !hasWs) {
          throw new HubError('压缩包校验失败（缺少 code.txt / workspace 数据），已保留原数据', 500, 'zip_verify_failed');
        }

        // 删除原文件夹（此时它叫 _归档）
        try {
          fs.rmSync(target, { recursive: true, force: true });
        } catch (e) {
          throw new HubError(`压缩已完成，但删除归档文件夹失败：${e.code || e.message}。zip 已保留，可手工删除 ${target}`, 500, 'cleanup_failed');
        }
        this._releasePort(ws.port);
        this.runtime.delete(id);
        this.registry.update(id, {
          archivedAt: nowIso(),
          archiveZip: zipPath,
          mode: 'lan',
          publicUrl: '',
        });
        return { ws: this._baseWsInfo(ws), zipPath };
      } catch (e) {
        await restore();
        throw e;
      }
    });
  }

  /** 纳管根目录下已存在但未登记的工作台文件夹（例如数据目录丢失/换机拷贝） */
  adoptExisting() {
    const adopted = [];
    let entries = [];
    try { entries = fs.readdirSync(this.root, { withFileTypes: true }); } catch (e) {
      throw new HubError(`工作台根目录不可读：${this.root}（${e.code || e.message}）`, 500, 'root_unreadable');
    }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const name = ent.name;
      if (name.startsWith('.') || name.endsWith('_归档')) continue;
      const dir = path.join(this.root, name);
      if (this.registry.findByName(name)) continue;
      if (this.registry.all.some((w) => path.resolve(w.dir) === path.resolve(dir))) continue;
      try {
        if (ILLEGAL_CHARS.test(name) || /[ .]$/.test(name) || RESERVED_NAMES.test(name)) continue;
        if (name.length > NAME_MAX) continue;
        // 只纳管"看起来像工作台"的目录：必须有 workspace.json + workspace 子目录。
        // 不能只看 code.txt——本仓库根目录也残留过开发用的 code.txt，会被误纳管。
        const hasMeta = fs.existsSync(path.join(dir, 'workspace.json')) && dirExists(path.join(dir, 'workspace'));
        if (!hasMeta) continue;
        let code = '';
        try { code = fs.readFileSync(path.join(dir, 'code.txt'), 'utf8').trim(); } catch { /* ignore */ }
        if (!code) code = randomCode();
        const ws = {
          id: makeId(),
          name,
          dir,
          mode: 'lan',
          code,
          port: this._nextPort(),
          publicUrl: '',
          createdAt: nowIso(),
          archivedAt: null,
          adopted: true,
        };
        this.registry.add(ws);
        adopted.push({ id: ws.id, name });
      } catch (e) {
        console.warn(`[hub] 纳管 ${name} 失败：`, e.message);
      }
    }
    return { adopted, count: adopted.length };
  }

  /** 删除已归档记录（不动 zip 文件） */
  forget(id) {
    const ws = this.registry.get(id);
    if (!ws) throw new HubError('工作台不存在', 404, 'not_found');
    if (!ws.archivedAt) throw new HubError('只能移除已归档的记录', 409, 'not_archived');
    this.registry.remove(id);
    return { ok: true };
  }

  openFolder(id, which = 'workspace') {
    const ws = this.registry.get(id);
    if (!ws) throw new HubError('工作台不存在', 404, 'not_found');
    const dir = which === 'root' ? this.root : ws.dir;
    const explorer = process.platform === 'win32' ? 'explorer.exe' : 'xdg-open';
    try {
      const { spawn } = require('child_process');
      spawn(explorer, [dir], { detached: true, stdio: 'ignore' }).unref();
    } catch (e) {
      throw new HubError(`无法打开文件夹：${e.message}`, 500, 'open_failed');
    }
    return { ok: true, dir };
  }

  async shutdown() {
    this.shuttingDown = true;
    this.openingTunnel?.abort();
    // 并行停止（原实现串行，窗口关闭时 2s 兜底会抢跑，留下子进程和公网隧道）
    const tasks = [];
    for (const [id, rt] of this.runtime) {
      const ws = this.registry.get(id);
      if (ws) tasks.push(this._stopRuntime(ws));
      else if (rt && rt.tunnelStop) { try { rt.tunnelStop(); } catch { /* ignore */ } }
    }
    await Promise.allSettled(tasks);
    try { fs.writeFileSync(this.pidFile, '[]', 'utf8'); } catch { /* ignore */ }
  }
}

module.exports = { Hub, HubError, PORT_START, PORT_END, NAME_MAX };
