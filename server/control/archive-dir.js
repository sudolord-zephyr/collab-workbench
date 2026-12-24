'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const windows = process.platform === 'win32';
const file = dataDir => path.join(dataDir, 'control', 'archive.json');

function absolute(value) {
  const input = typeof value === 'string' ? value.trim() : '';
  if (!input || /[\x00-\x1f]/.test(input) || !path.isAbsolute(input) ||
      (windows && !/^[a-z]:[\\/]/i.test(input))) {
    throw new Error(windows ? '请填写带盘符的完整文件夹路径，例如 D:\\工作台备份' : '请填写以 / 开头的完整文件夹路径');
  }
  return path.resolve(input);
}

// Separate from child process defaults: saving one settings page must never
// reset another. An empty override restores the launcher's default.
function load(dataDir) {
  try {
    const { archiveDir } = JSON.parse(fs.readFileSync(file(dataDir), 'utf8'));
    return archiveDir ? absolute(archiveDir) : '';
  } catch (e) {
    if (e.code !== 'ENOENT') console.warn('[归档] 无法读取归档设置，使用启动目录。');
    return '';
  }
}

function save(dataDir, archiveDir) {
  const target = file(dataDir);
  const tmp = target + '.tmp-' + crypto.randomUUID();
  fs.mkdirSync(path.dirname(target), { recursive: true });
  try {
    fs.writeFileSync(tmp, JSON.stringify({ archiveDir }, null, 2), { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, target);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* nothing written */ }
    throw new Error('归档设置写入失败，请检查管理数据目录权限（' + err.code + '）');
  }
}

function inside(parent, child) {
  const rel = path.relative(parent, child);
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
}

// Resolve the existing prefix before creating a subfolder. A Windows junction
// must not lead into a workspace that may be synced or deleted on archive.
function physical(dir) {
  let prefix = dir;
  while (!fs.existsSync(prefix)) {
    const parent = path.dirname(prefix);
    if (parent === prefix) break;
    prefix = parent;
  }
  return path.resolve(fs.realpathSync.native(prefix), path.relative(prefix, dir));
}

function checkLocation(hub, dir) {
  const target = physical(dir);
  const roots = [hub.root, hub.competitionRoot, path.join(hub.dataDir, 'control')];
  // The registry can contain adopted workspaces outside the current roots.
  for (const ws of hub.registry.active()) {
    if (!roots.some(root => inside(root, ws.dir)) && fs.existsSync(ws.dir)) roots.push(ws.dir);
  }
  for (const root of roots) {
    if (inside(root, dir) || (fs.existsSync(root) && inside(physical(root), target))) {
      throw new Error('请在工作区、材料目录和管理数据 control 目录之外选择归档文件夹。');
    }
  }
}

function prepare(hub, value, create) {
  // An existing --archive-dir can be a UNC share. Only honor that exact
  // resolved startup path. New Windows locations require a drive letter.
  const dir = value && value === hub.defaultArchiveDir ? value : absolute(value);
  try {
    checkLocation(hub, dir);
    if (create) fs.mkdirSync(dir, { recursive: true });
    if (!fs.statSync(dir).isDirectory()) throw new Error('该路径是文件，请选择文件夹。');
    if (create) checkLocation(hub, dir);
    const probe = path.join(dir, '.mw-archive-' + crypto.randomUUID());
    fs.writeFileSync(probe, '', { flag: 'wx', mode: 0o600 });
    fs.unlinkSync(probe);
    return dir;
  } catch (e) {
    if (!e.code) throw e;
    if (e.code === 'EEXIST' || e.code === 'ENOTDIR') throw new Error('该路径包含普通文件，请选择文件夹。');
    if (e.code === 'ENOENT') throw new Error('找不到归档文件夹，请检查磁盘连接或重新选择。');
    throw new Error('归档文件夹不可写，请检查路径和权限（' + e.code + '）');
  }
}

// Only directory names, one level at a time. Never run a system shell or
// transmit files from the browser to the management host.
async function browse(value) {
  if (value === null && windows) {
    const drives = Array.from('ABCDEFGHIJKLMNOPQRSTUVWXYZ', c => c + ':\\');
    const entries = await Promise.all(drives.map(async dir => {
      try { if ((await fs.promises.stat(dir)).isDirectory()) return { name: dir, path: dir }; }
      catch { /* absent or unmounted */ }
    }));
    return { dir: '', parent: null, folders: entries.filter(Boolean) };
  }
  const dir = value === null ? '/' : absolute(value);
  const parent = path.dirname(dir);
  let entries;
  try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); }
  catch { throw new Error('无法打开这个文件夹，请检查路径和读取权限。'); }
  const folders = entries
    .filter(entry => entry.isDirectory() && !entry.name.startsWith('.') &&
      !(windows && /^(?:\$RECYCLE\.BIN|System Volume Information)$/i.test(entry.name)))
    .map(entry => ({ name: entry.name, path: path.join(dir, entry.name) }));
  const order = new Intl.Collator('zh-CN', { numeric: true });
  folders.sort((a, b) => order.compare(a.name, b.name));
  return { dir, parent: dir === parent ? null : parent, folders };
}

module.exports = { load, save, prepare, browse };
