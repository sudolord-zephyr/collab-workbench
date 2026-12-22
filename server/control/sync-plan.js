/**
 * sync-plan.js —— 云同步三方合并计划（纯函数，便于测试）
 *
 * 输入 local / remote / base 三个清单（[{path,size,mtimeMs,sha256}] 或 Map），
 * 依据上次同步基线 base 计算双向操作：
 *   - 只有一边变化 → 传到另一边
 *   - 两边都改同一文件 → 按策略选主文件，另一份保存为 .conflict-<side>-<stamp> 副本并同步到两边
 *   - 删除：只在一端删除且另一端未改 → 同步删除；另一端也改过 → 保留并恢复（不丢数据）
 *   - 删除保护：一次要删的文件数超过 max(5, 基线数/2) 且未 force → 中止（防误删/挂载丢失）
 */
'use strict';

const syncScope = require('./sync-scope');

const MAX_DELETE_MIN = 5;
const DELETE_RATIO = 0.5;

function toMap(files) {
  const m = new Map();
  if (files instanceof Map) {
    for (const [k, v] of files) m.set(k, v);
    return m;
  }
  if (files && !Array.isArray(files) && typeof files === 'object') {
    // 基线状态文件里的 { path: {sha256,size,mtimeMs} }
    for (const [k, v] of Object.entries(files)) {
      if (v && typeof v === 'object') m.set(k, { path: k, ...v });
    }
    return m;
  }
  for (const f of files || []) {
    if (f && f.path) m.set(f.path, f);
  }
  return m;
}

function moveName(path, used, loser, stamp) {
  let name = syncScope.conflictName(path, loser, stamp);
  if (!used.has(name)) { used.add(name); return name; }
  for (let i = 2; i < 1000; i++) {
    const cand = syncScope.conflictName(path, `${loser}${i}`, stamp);
    if (!used.has(cand)) { used.add(cand); return cand; }
  }
  throw new Error(`无法为 ${path} 生成不冲突的副本名`);
}

function planSync({ local, remote, base, policy = 'newest', force = false, stamp } = {}) {
  const L = toMap(local);
  const R = toMap(remote);
  const B = toMap(base);
  const stampStr = stamp || syncScope.stamp();
  const all = Array.from(new Set([...L.keys(), ...R.keys()])).sort();
  const used = new Set(all);
  const ops = [];
  const conflicts = [];
  const notes = [];
  const stats = { uploads: 0, downloads: 0, deletesLocal: 0, deletesRemote: 0, conflicts: 0, restored: 0 };

  for (const p of all) {
    if (syncScope.isIgnored(p)) continue;
    const l = L.get(p);
    const r = R.get(p);
    const b = B.get(p);
    const bHash = b ? b.sha256 : null;

    if (l && r) {
      if (l.sha256 === r.sha256) continue; // 已一致
      const lChanged = bHash == null ? true : l.sha256 !== bHash;
      const rChanged = bHash == null ? true : r.sha256 !== bHash;
      if (bHash != null && !lChanged && rChanged) {
        ops.push({ type: 'download', path: p });
        stats.downloads += 1;
        continue;
      }
      if (bHash != null && lChanged && !rChanged) {
        ops.push({ type: 'upload', path: p });
        stats.uploads += 1;
        continue;
      }
      // 两边都改（或没有基线且两边不同）：冲突
      let winner;
      if (policy === 'local') winner = 'local';
      else if (policy === 'remote') winner = 'remote';
      else winner = (l.mtimeMs || 0) >= (r.mtimeMs || 0) ? 'local' : 'remote';
      const loser = winner === 'local' ? 'remote' : 'local';
      const conflictPath = moveName(p, used, loser, stampStr);
      conflicts.push({ path: p, winner, loser, conflictPath });
      stats.conflicts += 1;
      continue;
    }

    if (l && !r) {
      if (bHash != null) {
        if (l.sha256 === bHash) {
          // 云端删除，本地未改 → 跟随删除本地
          ops.push({ type: 'delete-local', path: p });
          stats.deletesLocal += 1;
        } else {
          // 云端删除但本地改过 → 保留本地并恢复到云端
          ops.push({ type: 'upload', path: p });
          stats.uploads += 1;
          stats.restored += 1;
          notes.push({ path: p, kind: 'remote-deleted-local-changed', action: 'upload' });
        }
      } else {
        ops.push({ type: 'upload', path: p });
        stats.uploads += 1;
      }
      continue;
    }

    if (!l && r) {
      if (bHash != null) {
        if (r.sha256 === bHash) {
          // 本地删除，云端未改 → 删除云端
          ops.push({ type: 'delete-remote', path: p });
          stats.deletesRemote += 1;
        } else {
          // 本地删除但云端改过 → 保留云端并恢复到本地
          ops.push({ type: 'download', path: p });
          stats.downloads += 1;
          stats.restored += 1;
          notes.push({ path: p, kind: 'local-deleted-remote-changed', action: 'download' });
        }
      } else {
        ops.push({ type: 'download', path: p });
        stats.downloads += 1;
      }
    }
    // 两边都不存在（仅基线有）→ 无需操作
  }

  // 删除保护
  const deleteCount = stats.deletesLocal + stats.deletesRemote;
  const baseCount = B.size;
  let blocked = null;
  if (!force && deleteCount > Math.max(MAX_DELETE_MIN, Math.ceil(baseCount * DELETE_RATIO))) {
    blocked = {
      deletes: deleteCount,
      baseCount,
      msg: `本次将删除 ${deleteCount} 个文件（上次同步记录 ${baseCount} 个），超过删除保护阈值；已中止，未改动任何文件。确认是正常删除后请点「强制同步」。`,
    };
  }

  return { ops, conflicts, notes, stats, blocked, baseCount, stamp: stampStr };
}

module.exports = { planSync, MAX_DELETE_MIN, DELETE_RATIO };
