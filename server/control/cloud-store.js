/**
 * cloud-store.js —— 云服务器 / 云同步配置（保存于 数据/control/cloud.json）
 *
 * 字段：
 *   publicBase        本机公网地址（云服务器上填 http://公网IP；公网模式工作台自动拼 :端口，不再走 Cloudflare 隧道）
 *   ssh.host/port/user/keyPath/adminPort   本机通过 SSH 连接云服务器管理页用的参数
 *   adminCode         云端管理页口令（用于 SSH 隧道内登录云端管理 API）
 *   sync.auto/intervalMin/conflictPolicy    自动同步与冲突策略
 */
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

const FILE_NAME = 'cloud.json';
const DEFAULT_SSH_PORT = 22;
const DEFAULT_ADMIN_PORT = 8080;
const DEFAULT_INTERVAL_MIN = 10;
const CONFLICT_POLICIES = ['newest', 'local', 'remote'];

function defaults() {
  return {
    publicBase: '',
    ssh: { host: '', port: DEFAULT_SSH_PORT, user: '', keyPath: '', adminPort: DEFAULT_ADMIN_PORT },
    adminCode: '',
    sync: { auto: false, intervalMin: DEFAULT_INTERVAL_MIN, conflictPolicy: 'newest' },
  };
}

function filePath(dataDir) {
  return path.join(dataDir, 'control', FILE_NAME);
}

/** 把本地路径里的 ~ 和 %VAR% 展开（仅用于本机 SSH 私钥路径） */
function expandLocalPath(p) {
  let s = String(p || '').trim();
  if (!s) return '';
  if (s === '~') return os.homedir();
  if (s.startsWith('~/') || s.startsWith('~\\')) s = path.join(os.homedir(), s.slice(2));
  s = s.replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (m, k) => process.env[k] || m);
  return s;
}

/** 校验并规范化公网地址；允许 http://IP 或 http://IP:{port}，留空=不启用 */
function normalizePublicBase(v) {
  let s = String(v == null ? '' : v).trim();
  if (!s) return '';
  s = s.replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(s)) throw new Error('公网地址需以 http:// 或 https:// 开头，例如 http://1.2.3.4');
  let u;
  try {
    u = new URL(s.replace(/\{port\}/g, '18000'));
  } catch {
    throw new Error('公网地址格式不正确，例如 http://1.2.3.4');
  }
  if (!u.hostname) throw new Error('公网地址缺少主机名/IP');
  if (u.username || u.password) throw new Error('公网地址不要包含用户名或密码');
  if (u.pathname && u.pathname !== '/' && u.pathname !== '') throw new Error('公网地址不要带路径');
  if (u.search || u.hash) throw new Error('公网地址不要带查询参数或 #');
  if (u.port && !s.includes('{port}')) {
    throw new Error('公网地址不要写死端口：直接写 http://IP，程序会自动拼工作台端口；如需自定义请用 {port} 占位');
  }
  if (s.length > 200) throw new Error('公网地址过长');
  return s;
}

/** 根据公网地址与工作台端口生成对外 URL */
function publicUrlFor(base, port) {
  const b = normalizePublicBase(base || '');
  if (!b) return '';
  if (b.includes('{port}')) return b.split('{port}').join(String(port));
  return `${b}:${port}`;
}

function normInt(v, label, min, max, fallback) {
  if (v === undefined || v === null || v === '') return fallback;
  const n = Number(v);
  if (!Number.isFinite(n) || !Number.isInteger(n)) throw new Error(`${label} 必须是整数`);
  if (n < min || n > max) throw new Error(`${label} 需在 ${min}~${max} 之间`);
  return n;
}

function normalize(input, prev) {
  const base = prev && typeof prev === 'object' ? prev : defaults();
  const src = input && typeof input === 'object' ? input : {};
  const out = defaults();

  // publicBase
  out.publicBase = src.publicBase !== undefined ? normalizePublicBase(src.publicBase) : normalizePublicBase(base.publicBase);

  // ssh
  const oldSsh = base.ssh || {};
  const sshSrc = src.ssh && typeof src.ssh === 'object' ? src.ssh : src;
  const pick = (k) => (sshSrc[k] !== undefined ? sshSrc[k] : oldSsh[k]);
  const host = String(pick('host') == null ? '' : pick('host')).trim();
  if (host && !/^[A-Za-z0-9_.:\-\[\]]+$/.test(host)) throw new Error('SSH 主机填 IP 或域名即可（不含用户名/空格）');
  const user = String(pick('user') == null ? '' : pick('user')).trim();
  if (user && !/^[A-Za-z0-9_.\-]+$/.test(user)) throw new Error('SSH 用户名格式不正确');
  out.ssh = {
    host,
    port: normInt(pick('port'), 'SSH 端口', 1, 65535, DEFAULT_SSH_PORT),
    user,
    keyPath: String(pick('keyPath') == null ? '' : pick('keyPath')).trim(),
    adminPort: normInt(pick('adminPort'), '云端管理端口', 1, 65535, DEFAULT_ADMIN_PORT),
  };

  // adminCode：留空表示保持原值；clearAdminCode 可清除
  if (src.clearAdminCode) out.adminCode = '';
  else if (src.adminCode !== undefined && String(src.adminCode).trim() !== '') {
    const code = String(src.adminCode).trim();
    if (!/^[\x21-\x7e]{4,64}$/.test(code)) throw new Error('云端管理口令需为 4~64 位字母/数字/符号且不含空格');
    out.adminCode = code;
  } else {
    out.adminCode = String(base.adminCode || '');
  }

  // sync
  const oldSync = base.sync || {};
  const syncSrc = src.sync && typeof src.sync === 'object' ? src.sync : src;
  const spick = (k) => (syncSrc[k] !== undefined ? syncSrc[k] : oldSync[k]);
  const cp = String(spick('conflictPolicy') || 'newest');
  if (!CONFLICT_POLICIES.includes(cp)) throw new Error('冲突策略取值无效');
  out.sync = {
    auto: spick('auto') === true || spick('auto') === 'true' || spick('auto') === 1 || spick('auto') === '1',
    intervalMin: normInt(spick('intervalMin'), '自动同步间隔（分钟）', 1, 1440, DEFAULT_INTERVAL_MIN),
    conflictPolicy: cp,
  };
  return out;
}

function load(dataDir) {
  try {
    const f = filePath(dataDir);
    if (!fs.existsSync(f)) return defaults();
    const raw = JSON.parse(fs.readFileSync(f, 'utf8'));
    return normalize(raw && raw.cloud ? raw.cloud : raw, defaults());
  } catch {
    return defaults();
  }
}

function save(dataDir, cloud) {
  const f = filePath(dataDir);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const tmp = `${f}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), cloud }, null, 2), 'utf8');
  try { fs.renameSync(tmp, f); } catch (e) { try { fs.unlinkSync(tmp); } catch { /* ignore */ } throw e; }
}

/** 返回给管理页的配置：不泄露云端管理口令明文 */
function mask(cloud) {
  const c = cloud || defaults();
  return {
    publicBase: c.publicBase || '',
    ssh: { ...(c.ssh || {}) },
    adminCode: '',
    hasAdminCode: !!(c.adminCode && String(c.adminCode).length > 0),
    sync: { ...(c.sync || {}) },
  };
}

module.exports = {
  FILE_NAME,
  CONFLICT_POLICIES,
  defaults,
  normalize,
  normalizePublicBase,
  publicUrlFor,
  expandLocalPath,
  load,
  save,
  mask,
  filePath,
};
