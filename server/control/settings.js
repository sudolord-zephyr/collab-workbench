/**
 * settings.js —— 管理页「配置服务器」的全局默认参数（保存于 数据/control/settings.json）
 *
 * 这些值作为子进程环境变量的默认覆盖，对**之后新启动/重启**的工作台生效；
 * 留空 / auto 表示不设置该环境变量，沿用程序默认（可能被启动环境变量覆盖）。
 */
'use strict';

const fs = require('fs');
const path = require('path');

const FILE_NAME = 'settings.json';

const FIELDS = {
  runPolicy: {
    type: 'enum', values: ['auto', 'owner', 'all'], default: 'auto',
    label: '代码运行权限',
  },
  runTimeoutSec: {
    type: 'number', min: 1, max: 86400, integer: true, default: 300,
    label: '运行超时（秒）',
  },
  runConcurrency: {
    type: 'number', min: 1, max: 16, integer: true, default: 1,
    label: '并行运行数',
  },
  runMaxOutputMb: {
    type: 'number', min: 1, max: 1024, integer: true, default: 10,
    label: '单次运行输出上限（MB）',
  },
  tokenTtlHours: {
    type: 'number', min: 1 / 60, max: 24 * 365, integer: false, default: 72,
    label: 'Token 有效期（小时）',
  },
  maxUploadMb: {
    type: 'number', min: 1, max: 1024 * 1024, integer: true, default: 4096,
    label: '单文件上传上限（MB）',
  },
  chunkMb: {
    type: 'number', min: 1, max: 8, integer: true, default: 4,
    label: '上传分片大小（MB）',
  },
  trashDays: {
    type: 'number', min: 1, max: 3650, integer: true, default: 30,
    label: '回收站保留（天）',
  },
  auditKeepDays: {
    type: 'number', min: 1, max: 3650, integer: true, default: 30,
    label: '审计日志保留（天）',
  },
  gitEnabled: {
    type: 'enum', values: ['auto', 'on', 'off'], default: 'auto',
    label: 'Git 版本管理',
  },
};

function blank() {
  const out = {};
  for (const [k, def] of Object.entries(FIELDS)) {
    out[k] = def.type === 'enum' ? 'auto' : null;
  }
  return out;
}

function defaults() {
  const out = {};
  for (const [k, def] of Object.entries(FIELDS)) out[k] = def.default;
  return out;
}

function ranges() {
  const out = {};
  for (const [k, def] of Object.entries(FIELDS)) {
    if (def.type === 'number') out[k] = { min: def.min, max: def.max, integer: !!def.integer, default: def.default };
    else out[k] = { values: def.values.slice(), default: def.default };
  }
  return out;
}

function filePath(dataDir) {
  return path.join(dataDir, 'control', FILE_NAME);
}

/** 校验并规范化（缺失/空值视为 auto / 默认） */
function normalize(input) {
  const src = input && typeof input === 'object' ? input : {};
  const out = {};
  for (const [k, def] of Object.entries(FIELDS)) {
    const v = src[k];
    if (def.type === 'enum') {
      if (v === undefined || v === null || v === '' || v === 'auto') {
        out[k] = 'auto';
      } else if (typeof v === 'string' && def.values.includes(v) && v !== 'auto') {
        out[k] = v;
      } else {
        throw new Error(`${def.label} 取值无效`);
      }
      continue;
    }
    if (v === undefined || v === null || v === '') {
      out[k] = null;
      continue;
    }
    const n = Number(v);
    if (!Number.isFinite(n)) throw new Error(`${def.label} 必须是数字`);
    if (def.integer && !Number.isInteger(n)) throw new Error(`${def.label} 必须是整数`);
    if (n < def.min || n > def.max) throw new Error(`${def.label} 需在 ${def.min}~${def.max} 之间`);
    out[k] = n;
  }
  return out;
}

function load(dataDir) {
  try {
    const file = filePath(dataDir);
    if (!fs.existsSync(file)) return blank();
    const obj = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!obj || typeof obj !== 'object') return blank();
    return normalize(obj.settings && typeof obj.settings === 'object' ? obj.settings : obj);
  } catch {
    return blank();
  }
}

function save(dataDir, settings) {
  const file = filePath(dataDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), settings }, null, 2), 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
}

/** 转成子进程环境变量覆盖；未设置/auto 的项不输出 */
function envFor(settings) {
  const s = settings || {};
  const env = {};
  if (s.runPolicy === 'owner' || s.runPolicy === 'all') env.MW_RUN_POLICY = s.runPolicy;
  if (s.runTimeoutSec != null) env.MW_RUN_TIMEOUT_MS = String(Math.round(Number(s.runTimeoutSec) * 1000));
  if (s.runConcurrency != null) env.MW_RUN_CONCURRENCY = String(s.runConcurrency);
  if (s.runMaxOutputMb != null) env.MW_RUN_MAX_OUTPUT_MB = String(s.runMaxOutputMb);
  if (s.tokenTtlHours != null) env.MW_TOKEN_TTL_HOURS = String(s.tokenTtlHours);
  if (s.maxUploadMb != null) env.MW_MAX_UPLOAD_MB = String(s.maxUploadMb);
  if (s.chunkMb != null) env.MW_CHUNK_MB = String(s.chunkMb);
  if (s.trashDays != null) env.MW_TRASH_DAYS = String(s.trashDays);
  if (s.auditKeepDays != null) env.MW_AUDIT_KEEP_DAYS = String(s.auditKeepDays);
  if (s.gitEnabled === 'on') env.MW_GIT_ENABLED = '1';
  else if (s.gitEnabled === 'off') env.MW_GIT_ENABLED = '0';
  return env;
}

module.exports = {
  FILE_NAME,
  FIELDS,
  defaults,
  ranges,
  normalize,
  load,
  save,
  envFor,
  filePath,
};
