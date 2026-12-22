/**
 * sync-scope.js —— 云同步的范围、路径安全、文件清单与冲突命名
 *
 * 同步根 = 工作台根目录（默认 D:\Projects\工作台\工作区 ↔ 云端 --root 目录）。
 * 排除：每个工作台的 runtime/、workspace/trash/、workspace/.history/、share/.trash/、share/.mw-uploads/、
 *       __pycache__/、node_modules/、*.lock、*.tmp、系统缩略文件等。
 * 云端控制数据（数据/control、管理口令、注册表、归档）本来就不在工作台根里，不会同步。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MAX_REL_LEN = 900;
const MAX_SCAN_FILES = 50000;

/** 统一为 POSIX 风格相对路径 */
function normalizeRel(rel) {
  return String(rel == null ? '' : rel).replace(/\\/g, '/').replace(/^\.\//, '');
}

/** 是否属于同步范围之外（按相对工作台根目录的路径判断） */
function isIgnored(rel) {
  const r = normalizeRel(rel);
  if (!r) return true;
  const parts = r.split('/');
  if (parts.length >= 2) {
    // <工作台>/runtime/*
    if (parts[1] === 'runtime') return true;
    // <工作台>/workspace/trash、.history
    if (parts[1] === 'workspace' && (parts[2] === 'trash' || parts[2] === '.history')) return true;
    // <工作台>/workspace/code/.../.git/*.lock（下面按文件名统一处理）
    // <工作台>/share/.trash、.mw-uploads
    if (parts[1] === 'share' && (parts[2] === '.trash' || parts[2] === '.mw-uploads')) return true;
  }
  for (const seg of parts) {
    if (seg === 'node_modules' || seg === '__pycache__' || seg === '.DS_Store' || seg === 'Thumbs.db') return true;
  }
  const base = parts[parts.length - 1];
  if (base === '.DS_Store' || base === 'Thumbs.db' || base === 'desktop.ini') return true;
  if (base.startsWith('.workbench-sync-tmp-')) return true;
  if (base.endsWith('.lock') || base.endsWith('.tmp') || base.endsWith('.swp')) return true;
  // 浏览器/Office 临时文件
  if (base.startsWith('~$') || base.startsWith('.~lock.')) return true;
  return false;
}

/**
 * 校验同步相对路径；合法返回规范化后的 rel，否则返回 null。
 * 拒绝绝对路径、盘符、..、空段、控制字符、Windows 非法字符、被排除路径。
 */
function validateSyncRel(rel) {
  let r = normalizeRel(rel).trim();
  if (!r || r.length > MAX_REL_LEN) return null;
  if (r.startsWith('/') || /^[a-zA-Z]:/.test(r)) return null;
  if (r.includes('\0')) return null;
  const parts = r.split('/');
  for (const seg of parts) {
    if (!seg || seg === '.' || seg === '..') return null;
    if (/[<>:"|?*\x00-\x1f]/.test(seg)) return null;
    if (/[ .]$/.test(seg)) return null;
  }
  r = parts.join('/');
  if (isIgnored(r)) return null;
  return r;
}

/** 把相对路径解析到 root 内，并拒绝符号链接/越界；返回 { rel, abs } 或 null */
function resolveInside(root, rel) {
  const safe = validateSyncRel(rel);
  if (!safe) return null;
  const rootAbs = path.resolve(root);
  const abs = path.resolve(rootAbs, ...safe.split('/'));
  if (abs !== rootAbs && !abs.startsWith(rootAbs + path.sep)) return null;
  // 沿途已存在的段不能是符号链接（防逃逸）
  let cur = rootAbs;
  for (const seg of safe.split('/')) {
    cur = path.join(cur, seg);
    try {
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink()) return null;
    } catch {
      break; // 尚未创建
    }
  }
  return { rel: safe, abs };
}

function hashFile(abs) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const s = fs.createReadStream(abs);
    s.on('data', (c) => h.update(c));
    s.on('error', reject);
    s.on('end', () => resolve(h.digest('hex')));
  });
}

/**
 * 扫描 root 下参与同步的文件，返回排序后的 [{path,size,mtimeMs,sha256}]。
 * 不跟随符号链接；忽略 isIgnored 命中的目录/文件。
 */
async function scan(root, { maxFiles = MAX_SCAN_FILES } = {}) {
  const rootAbs = path.resolve(root);
  let rootStat;
  try {
    rootStat = await fs.promises.stat(rootAbs);
  } catch {
    throw new Error(`同步目录不存在：${rootAbs}`);
  }
  if (!rootStat.isDirectory()) throw new Error(`同步路径不是目录：${rootAbs}`);
  const out = [];
  const skipped = [];
  async function walk(dirAbs, relPrefix) {
    let ents;
    try {
      ents = await fs.promises.readdir(dirAbs, { withFileTypes: true });
    } catch (err) {
      if (err && err.code === 'ENOENT' && dirAbs !== rootAbs) return;
      throw new Error(`无法读取目录 ${dirAbs}：${err.code || err.message}`);
    }
    ents.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of ents) {
      if (out.length >= maxFiles) throw new Error(`同步文件数超过 ${maxFiles}，请先清理工作区或缩小范围`);
      const name = e.name;
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      if (isIgnored(rel)) continue;
      const abs = path.join(dirAbs, name);
      if (e.isSymbolicLink()) { skipped.push(rel); continue; }
      if (e.isDirectory()) { await walk(abs, rel); continue; }
      if (!e.isFile()) continue;
      try {
        const st = await fs.promises.stat(abs);
        if (!st.isFile()) continue;
        const sha256 = await hashFile(abs);
        out.push({ path: rel, size: st.size, mtimeMs: Math.round(st.mtimeMs), sha256 });
      } catch (err) {
        if (err && (err.code === 'ENOENT' || err.code === 'EACCES')) { skipped.push(rel); continue; }
        throw err;
      }
    }
  }
  await walk(rootAbs, '');
  out.sort((a, b) => a.path.localeCompare(b.path));
  return { root: rootAbs, files: out, skipped };
}

/** 生成冲突副本路径：code/a.md → code/a.conflict-<side>-<stamp>.md */
function conflictName(rel, side, stamp) {
  const parts = normalizeRel(rel).split('/');
  const name = parts.pop();
  if (!name) return `${rel}.conflict-${side}-${stamp}`;
  const ext = path.posix.extname(name);
  const base = ext ? name.slice(0, -ext.length) : name;
  const newName = `${base}.conflict-${side}-${stamp}${ext}`;
  return parts.length ? `${parts.join('/')}/${newName}` : newName;
}

/** 本地时间戳 YYYYMMDD-HHMMSS（冲突副本名） */
function stamp(date = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
}

module.exports = {
  MAX_SCAN_FILES,
  normalizeRel,
  isIgnored,
  validateSyncRel,
  resolveInside,
  hashFile,
  scan,
  conflictName,
  stamp,
};
