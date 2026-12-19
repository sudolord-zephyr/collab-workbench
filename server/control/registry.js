/**
 * registry.js —— 工作台注册表（唯一真相源）
 * 文件：数据\control\workspaces.json（原子写入：先写 .tmp 再 rename）
 */
'use strict';

const fs = require('fs');
const path = require('path');

const SCHEMA = 1;

function nowIso() {
  return new Date().toISOString();
}

function emptyRegistry(root) {
  return { schema: SCHEMA, root, workspaces: [], createdAt: nowIso(), updatedAt: nowIso() };
}

class Registry {
  constructor({ file, root }) {
    this.file = file;
    this.root = root;
    this.data = this._load();
  }

  _load() {
    try {
      if (fs.existsSync(this.file)) {
        const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
        if (raw && Array.isArray(raw.workspaces)) {
          return {
            schema: raw.schema || SCHEMA,
            root: raw.root || this.root,
            workspaces: raw.workspaces
              .filter((w) => w && w.id && w.name && w.dir)
              .map((w) => Object.assign({ kind: 'workbench' }, w)),
            createdAt: raw.createdAt || nowIso(),
            updatedAt: raw.updatedAt || nowIso(),
          };
        }
      }
    } catch (e) {
      // 注册表损坏时备份后重建，避免整个程序起不来
      try {
        fs.copyFileSync(this.file, `${this.file}.broken-${Date.now()}`);
        console.error('[registry] 注册表解析失败，已备份并重建：', e.message);
      } catch { /* ignore */ }
    }
    return emptyRegistry(this.root);
  }

  /** 原子保存：写 .tmp → fsync → 重命名（Windows 上被杀软/索引占用时重试），
   *  失败只记录日志并保留内存态，避免一次瞬时占用把生命周期操作整体打断。 */
  save() {
    this.data.updatedAt = nowIso();
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      const fd = fs.openSync(tmp, 'w');
      try {
        fs.writeFileSync(fd, JSON.stringify(this.data));
        try { fs.fsyncSync(fd); } catch { /* ignore */ }
      } finally {
        fs.closeSync(fd);
      }
      let lastErr = null;
      for (let i = 0; i < 8; i++) {
        try {
          fs.renameSync(tmp, this.file);
          return true;
        } catch (e) {
          lastErr = e;
          if (!['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) break;
          const t = Date.now();
          while (Date.now() - t < 100) { /* 短暂同步等待，重试窗口很小 */ }
        }
      }
      console.error('[registry] 保存失败（内存态仍有效）：', lastErr && (lastErr.code || lastErr.message));
      return false;
    } catch (e) {
      console.error('[registry] 保存失败（内存态仍有效）：', e && (e.code || e.message));
      return false;
    }
  }

  get all() {
    return this.data.workspaces;
  }

  get root_() {
    return this.data.root || this.root;
  }

  get(id) {
    return this.data.workspaces.find((w) => w.id === id) || null;
  }

  findByName(name) {
    const low = String(name || '').trim().toLowerCase();
    return this.data.workspaces.find((w) => String(w.name).toLowerCase() === low) || null;
  }

  /** 未归档的工作台（默认列表） */
  active() {
    return this.data.workspaces.filter((w) => !w.archivedAt);
  }

  archived() {
    return this.data.workspaces.filter((w) => !!w.archivedAt);
  }

  add(ws) {
    this.data.workspaces.push(ws);
    this.save();
    return ws;
  }

  update(id, patch) {
    const ws = this.get(id);
    if (!ws) return null;
    Object.assign(ws, patch, { updatedAt: nowIso() });
    this.save();
    return ws;
  }

  remove(id) {
    const i = this.data.workspaces.findIndex((w) => w.id === id);
    if (i < 0) return false;
    this.data.workspaces.splice(i, 1);
    this.save();
    return true;
  }
}

module.exports = { Registry, nowIso, SCHEMA };