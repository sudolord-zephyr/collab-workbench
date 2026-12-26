/**
 * config.js —— 运行配置中心（v0.4.0 公网协作版）
 * 职责：集中解析环境变量、版本号、运行时目录、token 密钥、局域网地址与网络模式。
 * 约定：其余模块只读本文件导出的配置；启动横幅/监听在 index.js。
 * 环境变量清单见 docs/接口契约-v0.4.md 第 2 节，未设置的项一律走安全默认值。
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');

const VERSION = '2.8.4';
const ROOT = path.resolve(__dirname, '..');
// 打包后 exe 同级目录（数据/运行时/共享默认落在这里；快照内路径只用于内嵌 web/dist 资源）
const APP_ROOT = process.pkg ? path.dirname(process.execPath) : ROOT;
// 工作区默认 <项目>/workspace；自动化测试可用 MW_WORKSPACE 指向临时目录，避免污染真实
// db.json / code / paper（契约未列，但用于测试隔离与多工作区部署）
const WORKSPACE = path.resolve(process.env.MW_WORKSPACE || path.join(ROOT, 'workspace'));
const WEB_DIST = path.join(ROOT, 'web', 'dist');

/* ---------- 环境变量解析小工具 ---------- */
const RAW = process.env;
const envStr = (key, def = '') => {
  const v = RAW[key];
  return v == null || v === '' ? def : String(v);
};
const envBool = (key, def) => {
  const v = RAW[key];
  if (v == null || v === '') return def;
  const s = String(v).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(s)) return true;
  if (['0', 'false', 'no', 'off'].includes(s)) return false;
  return def;
};
const envInt = (key, def, min, max) => {
  const v = RAW[key];
  if (v == null || v === '') return def;
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.max(min, Math.min(max, Math.floor(n)));
};
const envNum = (key, def, min, max) => {
  const v = RAW[key];
  if (v == null || v === '') return def;
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.max(min, Math.min(max, n));
};

/* ---------- 基础路径与端口 ---------- */
const PORT = envInt('PORT', 8080, 1, 65535);
const HOST = envStr('MW_HOST', '0.0.0.0');
const RUNTIME_DIR = path.resolve(envStr('MW_RUNTIME_DIR', path.join(APP_ROOT, 'runtime')));
// 共享文件库默认改为项目内 share/（旧版硬编码 D:\work，换机器/换盘符会失效）
const SHARE_DIR = path.resolve(
  envStr('MATHWORK_SHARE', envStr('MW_SHARE', path.join(APP_ROOT, 'share'))),
);
// 共享文件回收站（隐藏在共享根下，不可列出/下载；删文件先移入这里）
const TRASH_DIR = path.join(SHARE_DIR, '.trash');

/* ---------- 安全与限流参数 ---------- */
const TOKEN_TTL_HOURS = envNum('MW_TOKEN_TTL_HOURS', 72, 1 / 60, 24 * 365);
const PING_MS = envInt('MW_PING_MS', 25000, 200, 600000);
const DEAD_MS = envInt('MW_DEAD_MS', 75000, 1000, 24 * 3600 * 1000);
const MAX_WS_PER_IP = envInt('MW_MAX_WS_PER_IP', 20, 1, 10000);
const MAX_MSG_BYTES = envInt('MW_MAX_MSG_BYTES', 262144, 1024, 100 * 1024 * 1024);
const CHUNK_MB = envInt('MW_CHUNK_MB', 4, 1, 8);
const CHUNK_SIZE = CHUNK_MB * 1024 * 1024;
const MAX_UPLOAD_MB = envInt('MW_MAX_UPLOAD_MB', 4096, 1, 1024 * 1024);
const MAX_UPLOAD_BYTES = MAX_UPLOAD_MB * 1024 * 1024;
const LOGIN_MAX = envInt('MW_LOGIN_MAX', 10, 1, 10000);
const LOGIN_WINDOW_MS = envInt('MW_LOGIN_WINDOW_MS', 600000, 1000, 24 * 3600 * 1000);
const LOGIN_LOCK_MS = envInt('MW_LOGIN_LOCK_MS', 300000, 1000, 24 * 3600 * 1000);
const CSP = envBool('MW_CSP', false);

/* ---------- 运行策略与资源限制（P0 安全加固，契约增补 §11） ---------- */
// 谁可以运行代码：wan（公网）默认仅 owner，lan 默认全员；显式 MW_RUN_POLICY 优先（默认值在 MODE 之后确定）
const RUN_POLICY_ENV = (() => {
  const v = envStr('MW_RUN_POLICY').trim().toLowerCase();
  return v === 'owner' || v === 'all' ? v : '';
})();
const RUN_TIMEOUT_MS = envInt('MW_RUN_TIMEOUT_MS', 300000, 200, 24 * 3600 * 1000);
const RUN_CONCURRENCY = envInt('MW_RUN_CONCURRENCY', 1, 1, 16);
const RUN_MAX_OUTPUT_MB = envInt('MW_RUN_MAX_OUTPUT_MB', 10, 1, 1024);
const RUN_MAX_OUTPUT_BYTES = RUN_MAX_OUTPUT_MB * 1024 * 1024;

/* ---------- 回收站与审计（P0 安全加固） ---------- */
const TRASH_DAYS = envInt('MW_TRASH_DAYS', 30, 1, 3650);
const AUDIT_KEEP_DAYS = envInt('MW_AUDIT_KEEP_DAYS', 30, 1, 3650);
const AUDIT_MAX_BYTES = envInt('MW_AUDIT_MAX_MB', 20, 1, 1024) * 1024 * 1024;

/* ---------- 图形化 Git（specs/001-graphical-git，接口契约 §15） ---------- */
// 功能总开关：关闭后 /api/git/* 返回 git_unavailable（check 仍可访问以便前端提示）
const GIT_ENABLED = envBool('MW_GIT_ENABLED', true);
// 默认忽略目录（写进 workspace/.gitignore；同时禁止被 MW_GIT_INCLUDE 纳入）
const GIT_IGNORED_DIRS = ['data', 'output', 'refs', 'trash'];
// 纳入目录：逗号分隔单段目录名，每项 ^[A-Za-z0-9_-]+$ 且不得为默认忽略目录
const GIT_INCLUDE = (() => {
  const raw = envStr('MW_GIT_INCLUDE', 'code,paper').split(',');
  const out = [];
  for (const item of raw) {
    const name = item.trim();
    if (!name) continue;
    if (!/^[A-Za-z0-9_-]+$/.test(name) || GIT_IGNORED_DIRS.includes(name.toLowerCase())) {
      console.warn(`[config] MW_GIT_INCLUDE 含非法目录名 "${item}"，已回退为默认 code,paper`);
      return ['code', 'paper'];
    }
    if (!out.includes(name)) out.push(name);
  }
  return out.length ? out : ['code', 'paper'];
})();
// 自动快照（US3：0 = 默认关闭自动快照；周期/保留条数由 policy 持久化覆盖）
const GIT_SNAPSHOT_INTERVAL_MIN = envInt('MW_GIT_SNAPSHOT_INTERVAL_MIN', 10, 0, 24 * 60);
const GIT_SNAPSHOT_KEEP = envInt('MW_GIT_SNAPSHOT_KEEP', 200, 1, 10000);
// 差异与命令限制
const GIT_DIFF_MAX_KB = envInt('MW_GIT_DIFF_MAX_KB', 200, 1, 1024 * 1024);
const GIT_DIFF_MAX_BYTES = GIT_DIFF_MAX_KB * 1024;
const GIT_TIMEOUT_MS = envInt('MW_GIT_TIMEOUT_MS', 30000, 1000, 600000);
const GIT_CMD_MAX_BYTES = 2 * 1024 * 1024; // 单条 git 命令输出上限（2MB）
const GIT_QUEUE_MAX = 20; // 串行队列上限，超限返回 git_busy(429)
// 仓库体积/历史/导出上限
const GIT_EXPORT_MAX_MB = envInt('MW_GIT_EXPORT_MAX_MB', 200, 0, 1024 * 1024); // 0 = 禁止导出（便于构造 413 用例）
const GIT_REPO_MAX_MB = envInt('MW_GIT_REPO_MAX_MB', 500, 1, 1024 * 1024);
const GIT_HISTORY_MAX = envInt('MW_GIT_HISTORY_MAX', 2000, 1, 1000000);

/* ---------- URL / 网络模式 ---------- */
const PUBLIC_URL = envStr('MW_PUBLIC_URL').trim().replace(/\/+$/, '');
const TLS_CERT = envStr('MW_TLS_CERT');
const TLS_KEY = envStr('MW_TLS_KEY');
const TLS_WANTED = !!(TLS_CERT && TLS_KEY);
let TLS = false;
let TLS_ERROR = '';
if (TLS_WANTED) {
  try {
    if (!fs.existsSync(TLS_CERT)) TLS_ERROR = `证书文件不存在: ${TLS_CERT}`;
    else if (!fs.existsSync(TLS_KEY)) TLS_ERROR = `私钥文件不存在: ${TLS_KEY}`;
    else TLS = true;
  } catch (e) {
    TLS_ERROR = e && e.message ? e.message : String(e);
  }
}
// 有公网地址或配置了 TLS 证书 → 公网模式；否则局域网模式（契约 4.3）
const MODE = PUBLIC_URL || TLS_WANTED ? 'wan' : 'lan';
// 运行策略：显式配置优先；未配置时公网默认仅队长可运行，局域网默认全员
const RUN_POLICY = RUN_POLICY_ENV || (MODE === 'wan' ? 'owner' : 'all');

function getLanIps() {
  const out = [];
  const seen = new Set();
  try {
    for (const list of Object.values(os.networkInterfaces())) {
      for (const i of list || []) {
        if (i.family !== 'IPv4' && i.family !== 4) continue;
        if (i.internal) continue;
        const ip = String(i.address || '');
        if (!ip || ip.startsWith('127.') || seen.has(ip)) continue;
        seen.add(ip);
        out.push(ip);
      }
    }
  } catch { /* 忽略网卡枚举失败 */ }
  return out;
}

const LAN_IPS = getLanIps();
const SCHEME = TLS ? 'https' : 'http';
const LAN_URLS = LAN_IPS.map((ip) => `${SCHEME}://${ip}:${PORT}`);
const LOCAL_URL = `${SCHEME}://127.0.0.1:${PORT}`;
// 邀请地址：公网模式优先公网地址，否则取第一个局域网地址
const JOIN_URL = PUBLIC_URL || LAN_URLS[0] || LOCAL_URL;

/* ---------- trust proxy（隧道/反向代理后取真实 IP） ---------- */
function parseTrustProxy(raw, fallback) {
  if (raw == null || raw === '') return fallback;
  const s = String(raw).trim().toLowerCase();
  if (['0', 'false', 'no', 'off'].includes(s)) return false;
  if (['1', 'true', 'yes', 'on'].includes(s)) return 1;
  if (/^\d+$/.test(s)) return Number(s);
  return raw; // 交给 express 自行解析（如 loopback）
}
const TRUST_PROXY = parseTrustProxy(envStr('MW_TRUST_PROXY'), PUBLIC_URL ? 1 : false);

/* ---------- 会话口令（沿旧版：环境变量优先，否则随机 6 位） ---------- */
const SESSION_CODE = envStr('MATHWORK_CODE', envStr('MW_CODE', '')) ||
  String(Math.floor(100000 + Math.random() * 900000));

// 弱口令提示（公网模式建议 ≥10 位随机口令）
const WEAK_CODE_LIST = new Set([
  '123456', '000000', '111111', '222222', '333333', '888888', '999999',
  '123123', '12345678', '654321', '666666', 'admin', 'password', 'mathwork',
]);
const CODE_WEAK = SESSION_CODE.length < 10 || WEAK_CODE_LIST.has(SESSION_CODE) || /^(\d)\1+$/.test(SESSION_CODE);
const CODE_WEAK_REASON = WEAK_CODE_LIST.has(SESSION_CODE) || /^(\d)\1+$/.test(SESSION_CODE)
  ? '口令过于常见/连续'
  : SESSION_CODE.length < 10
    ? '口令长度不足 10 位'
    : '';

/* ---------- 运行时目录与 token 密钥（runtime/secret.json） ---------- */
let RUNTIME_OK = true;
// 管家进程（pkg 且非 child）不提供服务，不需要运行时目录，也不应在外层创建
const SHOULD_INIT_RUNTIME = !process.pkg || process.env.MW_ROLE === 'child';
if (SHOULD_INIT_RUNTIME) {
  try {
    fs.mkdirSync(RUNTIME_DIR, { recursive: true });
  } catch (e) {
    RUNTIME_OK = false;
    console.error('[config] 运行时目录不可用，token 密钥将仅存内存:', e.message);
  }
} else {
  RUNTIME_OK = false;
}

function loadOrCreateSecret(dir) {
  const file = path.join(dir, 'secret.json');
  try {
    if (fs.existsSync(file)) {
      const j = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (j && typeof j.secret === 'string' && /^[0-9a-f]{64}$/i.test(j.secret)) {
        return { secret: j.secret.toLowerCase(), persist: true };
      }
    }
  } catch (e) {
    console.error('[config] 读取 secret.json 失败，将重新生成:', e.message);
  }
  const secret = crypto.randomBytes(32).toString('hex');
  try {
    fs.writeFileSync(file, JSON.stringify({ secret, createdAt: Date.now() }, null, 2), 'utf8');
    try { fs.chmodSync(file, 0o600); } catch { /* Windows 下尽力而为 */ }
    return { secret, persist: true };
  } catch (e) {
    console.error('[config] 写入 secret.json 失败（重启后 token 会失效）:', e.message);
    return { secret, persist: false };
  }
}

const secretInfo = RUNTIME_OK
  ? loadOrCreateSecret(RUNTIME_DIR)
  : { secret: crypto.randomBytes(32).toString('hex'), persist: false };
const SECRET = secretInfo.secret;
const SECRET_PERSIST = secretInfo.persist;

/* ---------- 旧版 ?code= WS 兼容开关：局域网默认开、公网默认关 ---------- */
const LEGACY_CODE_WS = envBool('MW_LEGACY_CODE_WS', MODE === 'lan');

/* ---------- 客户端 IP 归一化 ---------- */
function normalizeIp(ip) {
  let s = String(ip == null ? '' : ip).trim();
  if (s.startsWith('::ffff:')) s = s.slice(7);
  if (s === '::1') s = '127.0.0.1';
  return s || '127.0.0.1';
}

/** 从 express req 或升级请求 req 中取客户端 IP（trust proxy 时读 X-Forwarded-For） */
function clientIp(req) {
  if (!req) return '127.0.0.1';
  try {
    if (TRUST_PROXY) {
      if (typeof req.ip === 'string' && req.ip) return normalizeIp(req.ip);
      const xf = req.headers && req.headers['x-forwarded-for'];
      const first = (Array.isArray(xf) ? xf[0] : String(xf || '')).split(',')[0].trim();
      if (first) return normalizeIp(first);
    }
    const sock = (req.socket && req.socket.remoteAddress) ||
      (req.connection && req.connection.remoteAddress);
    return normalizeIp(sock);
  } catch {
    return '127.0.0.1';
  }
}

/** 单 IP 并发 WS 计数器（业务 /ws 与协同 /collab 共用一个配额） */
function createIpCounter() {
  const counts = new Map();
  return {
    limit: MAX_WS_PER_IP,
    acquire(ip) {
      const key = normalizeIp(ip);
      const n = counts.get(key) || 0;
      if (n >= MAX_WS_PER_IP) return false;
      counts.set(key, n + 1);
      return true;
    },
    release(ip) {
      const key = normalizeIp(ip);
      const n = counts.get(key) || 0;
      if (n <= 1) counts.delete(key);
      else counts.set(key, n - 1);
    },
    count(ip) {
      return counts.get(normalizeIp(ip)) || 0;
    },
  };
}

module.exports = {
  VERSION,
  ROOT,
  WORKSPACE,
  WEB_DIST,
  RUNTIME_DIR,
  SHARE_DIR,
  PORT,
  HOST,
  SESSION_CODE,
  CODE_WEAK,
  CODE_WEAK_REASON,
  PUBLIC_URL,
  MODE,
  TRUST_PROXY,
  TLS,
  TLS_WANTED,
  TLS_ERROR,
  TLS_CERT,
  TLS_KEY,
  TOKEN_TTL_HOURS,
  PING_MS,
  DEAD_MS,
  MAX_WS_PER_IP,
  MAX_MSG_BYTES,
  CHUNK_MB,
  CHUNK_SIZE,
  MAX_UPLOAD_MB,
  MAX_UPLOAD_BYTES,
  LOGIN_MAX,
  LOGIN_WINDOW_MS,
  LOGIN_LOCK_MS,
  CSP,
  LEGACY_CODE_WS,
  RUN_POLICY,
  RUN_TIMEOUT_MS,
  RUN_CONCURRENCY,
  RUN_MAX_OUTPUT_MB,
  RUN_MAX_OUTPUT_BYTES,
  TRASH_DAYS,
  TRASH_DIR,
  AUDIT_KEEP_DAYS,
  AUDIT_MAX_BYTES,
  GIT_ENABLED,
  GIT_INCLUDE,
  GIT_IGNORED_DIRS,
  GIT_SNAPSHOT_INTERVAL_MIN,
  GIT_SNAPSHOT_KEEP,
  GIT_DIFF_MAX_KB,
  GIT_DIFF_MAX_BYTES,
  GIT_TIMEOUT_MS,
  GIT_CMD_MAX_BYTES,
  GIT_QUEUE_MAX,
  GIT_EXPORT_MAX_MB,
  GIT_REPO_MAX_MB,
  GIT_HISTORY_MAX,
  SECRET,
  SECRET_PERSIST,
  LAN_IPS,
  LAN_URLS,
  LOCAL_URL,
  JOIN_URL,
  SCHEME,
  STARTED_AT: Date.now(),
  getLanIps,
  clientIp,
  normalizeIp,
  createIpCounter,
};