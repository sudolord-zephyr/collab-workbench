/**
 * trash.js —— 共享文件回收站（P0 安全加固）
 *
 * 目录：<shareRoot>/.trash/<id>/{原文件名, meta.json}
 *   meta.json：{ id, path, name, size, isDir, deletedBy, deletedAt, deletedAtIso }
 *   删除 = 移动到回收站（不再物理删除）；.trash 本身是隐藏项，不出现在 /api/share/list、
 *   不能下载/删除/重命名（share.js 的 hasHidden 已统一拦截）。
 * 接口（均需 token）：
 *   GET  /api/share/trash/list              回收站列表（全员）
 *   POST /api/share/trash/restore {id}      恢复（全员；原位置同名冲突自动改名）
 *   POST /api/share/trash/purge  {id?}      彻底删除/清空（仅 owner）
 * 保留：MW_TRASH_DAYS（默认 30 天），每小时清理一次；删除/恢复/清空写审计。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

module.exports = function setupTrash({ app, config, auth, share, audit, notify }) {
  const { sanitizeSeg, resolveUnderRoot } = share;
  const shareDir = share.shareDir;
  const trashDir = config.TRASH_DIR || path.join(shareDir, '.trash');

  try { fs.mkdirSync(trashDir, { recursive: true }); } catch (e) {
    console.error('[trash] 回收站目录创建失败:', e && e.message ? e.message : e);
  }

  const auditWrite = (action, nick, ip, detail) => {
    try {
      if (audit && typeof audit.write === 'function') audit.write({ action, nick, ip, detail });
    } catch { /* 审计失败不影响主流程 */ }
  };
  const notifySafe = (msg) => {
    try { if (typeof notify === 'function') notify(msg); } catch { /* ignore */ }
  };

  function newId() {
    return `${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
  }

  /** id 白名单：只允许回收站自己生成的安全字符，防路径穿越 */
  function itemDir(id) {
    if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,80}$/i.test(id)) return null;
    const abs = path.join(trashDir, id);
    const base = trashDir.endsWith(path.sep) ? trashDir : trashDir + path.sep;
    if (!abs.toLowerCase().startsWith(base.toLowerCase())) return null;
    return abs;
  }

  function readMeta(id) {
    const dir = itemDir(id);
    if (!dir) return null;
    try {
      // 容忍 BOM（运维手工编辑 meta.json 时可能被编辑器写入）
      const raw = fs.readFileSync(path.join(dir, 'meta.json'), 'utf8').replace(/^\uFEFF/, '');
      const m = JSON.parse(raw);
      if (!m || typeof m !== 'object' || !m.id || !m.name) return null;
      return m;
    } catch { return null; }
  }

  function listDirSafe() {
    try {
      return fs.readdirSync(trashDir, { withFileTypes: true }).filter((d) => d.isDirectory());
    } catch { return []; }
  }

  /** 同名冲突自动改名：a.py → a (1).py */
  function uniqueRel(parentRel, name) {
    const dot = name.lastIndexOf('.');
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : '';
    let candidate = name;
    let n = 1;
    while (fs.existsSync(resolveUnderRoot(parentRel ? `${parentRel}/${candidate}` : candidate) || '\0')) {
      candidate = sanitizeSeg(`${stem} (${n})${ext}`) || `${stem} (${n})${ext}`;
      n += 1;
      if (n > 999) break;
    }
    return parentRel ? `${parentRel}/${candidate}` : candidate;
  }

  /**
   * 把 shareRoot 下已校验过的文件/空目录移动到回收站。
   * 由 share.js 的 DELETE /api/share/delete 调用；返回 meta。
   */
  function moveToTrash(rel, abs, nick) {
    const st = fs.statSync(abs);
    const id = newId();
    const dir = itemDir(id);
    const name = path.basename(abs);
    // 先重命名到临时路径，再放进 <id>/ 容器：Windows 下 rename 不能覆盖已存在目录，
    // 两步走可同时安全处理文件与目录。
    const stage = path.join(trashDir, `${id}.stage`);
    try {
      fs.renameSync(abs, stage);
    } catch (e) {
      throw e;
    }
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.renameSync(stage, path.join(dir, name));
    } catch (e) {
      // 回滚：尽量把文件放回原处
      try {
        if (fs.existsSync(stage)) fs.renameSync(stage, abs);
        else if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
      } catch { /* 回滚失败只能依赖人工处理 */ }
      throw e;
    }
    const meta = {
      id,
      path: rel,
      name,
      size: st.isFile() ? st.size : 0,
      isDir: st.isDirectory(),
      deletedBy: nick || '',
      deletedAt: Date.now(),
      deletedAtIso: new Date().toISOString(),
    };
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta), 'utf8');
    return meta;
  }

  /* ---------- 接口 ---------- */
  app.get('/api/share/trash/list', auth.requireAuth, (req, res) => {
    const items = [];
    for (const d of listDirSafe()) {
      const m = readMeta(d.name);
      if (!m) continue;
      items.push({
        id: m.id,
        path: m.path,
        name: m.name,
        size: m.size || 0,
        isDir: !!m.isDir,
        deletedBy: m.deletedBy || '',
        deletedAt: m.deletedAt || 0,
      });
    }
    items.sort((a, b) => b.deletedAt - a.deletedAt);
    res.json({ ok: true, items });
  });

  app.post('/api/share/trash/restore', auth.requireAuth, (req, res) => {
    const id = String((req.body && req.body.id) || '');
    const meta = readMeta(id);
    if (!meta) return res.status(404).json({ ok: false, msg: '回收站记录不存在' });
    const dir = itemDir(id);
    const src = path.join(dir, meta.name);
    if (!fs.existsSync(src)) return res.status(404).json({ ok: false, msg: '回收站文件已丢失' });

    // 原相对路径优先；同名冲突自动改名（契约 11.5）
    const origRel = typeof meta.path === 'string' && meta.path ? meta.path : meta.name;
    const parentRel = origRel.includes('/') ? origRel.slice(0, origRel.lastIndexOf('/')) : '';
    let targetRel;
    const origAbs = resolveUnderRoot(origRel);
    if (origAbs && !fs.existsSync(origAbs)) {
      targetRel = origRel;
    } else {
      targetRel = uniqueRel(parentRel, meta.name);
    }
    const targetAbs = resolveUnderRoot(targetRel);
    if (!targetAbs) return res.status(400).json({ ok: false, msg: '恢复目标路径非法' });
    try {
      fs.mkdirSync(path.dirname(targetAbs), { recursive: true });
      fs.renameSync(src, targetAbs);
    } catch (e) {
      return res.status(500).json({ ok: false, msg: '恢复失败: ' + e.message });
    }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 残留目录不影响恢复 */ }
    notifySafe({ t: 'share:changed', payload: { restored: targetRel } });
    auditWrite('share.restore', req.user.name, auth.clientIp(req), { id, path: targetRel, renamed: targetRel !== origRel });
    return res.json({ ok: true, path: targetRel });
  });

  app.post('/api/share/trash/purge', auth.requireAuth, (req, res) => {
    // 彻底删除仅 owner（契约 11.5）
    if (!req.user || req.user.role !== 'owner') {
      return res.status(403).json({ ok: false, code: 'forbidden', msg: '仅队长可彻底删除回收站文件' });
    }
    const id = String((req.body && req.body.id) || '');
    let removed = 0;
    if (id) {
      const meta = readMeta(id);
      if (!meta) return res.status(404).json({ ok: false, msg: '回收站记录不存在' });
      try { fs.rmSync(itemDir(id), { recursive: true, force: true }); } catch (e) {
        return res.status(500).json({ ok: false, msg: '删除失败: ' + e.message });
      }
      removed = 1;
    } else {
      for (const d of listDirSafe()) {
        try { fs.rmSync(path.join(trashDir, d.name), { recursive: true, force: true }); removed += 1; } catch { /* 跳过占用项 */ }
      }
    }
    notifySafe({ t: 'share:changed', payload: { purged: removed } });
    auditWrite('share.purge', req.user.name, auth.clientIp(req), { id: id || '*', removed });
    return res.json({ ok: true, removed });
  });

  /* ---------- 过期清理（MW_TRASH_DAYS） ---------- */
  function cleanup() {
    const cutoff = Date.now() - config.TRASH_DAYS * 86400000;
    let removed = 0;
    for (const d of listDirSafe()) {
      const m = readMeta(d.name);
      if (!m || !m.deletedAt) continue;
      if (m.deletedAt < cutoff) {
        try { fs.rmSync(path.join(trashDir, d.name), { recursive: true, force: true }); removed += 1; } catch { /* ignore */ }
      }
    }
    if (removed > 0) {
      console.log(`[trash] 已清理 ${removed} 个超过 ${config.TRASH_DAYS} 天的回收站条目`);
      auditWrite('share.purge', 'system', '', { reason: 'expired', removed });
    }
    return removed;
  }
  cleanup();
  const cleanTimer = setInterval(cleanup, 3600 * 1000);
  if (cleanTimer.unref) cleanTimer.unref();

  return {
    trashDir,
    moveToTrash,
    readMeta,
    cleanup,
    stop() { clearInterval(cleanTimer); },
  };
};