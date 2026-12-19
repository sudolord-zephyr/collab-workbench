/**
 * audit.js —— 安全审计日志（P0 安全加固）
 *
 * 落盘：<RUNTIME_DIR>/audit-YYYYMMDD.jsonl（本地日期，JSONL，每行一条记录）
 *   记录格式：{ ts, iso, ip, nick, action, detail }
 *   覆盖：login.*、ws.connect/disconnect、run.*、file.create、share.*、team.*
 * 轮转：单日文件超过 MW_AUDIT_MAX_MB（默认 20MB）→ 重命名 .jsonl.1（只保留上一份）
 * 保留：MW_AUDIT_RETENTION_DAYS（默认 30 天），启动时与每 6 小时清理一次
 * 读取：read({lines}) 返回最近 N 条（倒序，最新在前），供 GET /api/audit（仅 owner）
 *
 * 原则：审计写入失败只 console.error，绝不影响主流程/不崩溃。
 */
const fs = require('fs');
const path = require('path');

/** 本地日期键：YYYYMMDD */
function dayKey(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}${m}${day}`;
}

/** 由审计文件名解析日期（毫秒），非法返回 null */
function fileDayMs(name) {
  const m = /^audit-(\d{4})(\d{2})(\d{2})\.jsonl(?:\.(\d+))?$/.exec(name);
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isFinite(d.getTime()) ? d.getTime() : null;
}

module.exports = function createAudit({ config }) {
  const DIR = config.RUNTIME_DIR;
  const MAX_BYTES = config.AUDIT_MAX_BYTES || 20 * 1024 * 1024;
  const RETENTION_DAYS = config.AUDIT_KEEP_DAYS || 30;
  try { fs.mkdirSync(DIR, { recursive: true }); } catch { /* 由主流程兜底 */ }

  const state = { day: '', file: '', size: 0 };

  /** 当前应写入的文件（跨天/首次写入时重置大小缓存） */
  function current() {
    const day = dayKey();
    if (state.day !== day) {
      state.day = day;
      state.file = path.join(DIR, `audit-${day}.jsonl`);
      try { state.size = fs.statSync(state.file).size; } catch { state.size = 0; }
    }
    return state;
  }

  /** 写一条审计记录（同步追加，失败仅告警） */
  function write(evt) {
    try {
      const now = Date.now();
      const rec = {
        ts: now,
        iso: new Date(now).toISOString(),
        ip: evt && evt.ip ? String(evt.ip) : '',
        nick: evt && evt.nick ? String(evt.nick) : '',
        action: evt && evt.action ? String(evt.action) : 'unknown',
        detail: evt && evt.detail !== undefined ? evt.detail : {},
      };
      const line = JSON.stringify(rec) + '\n';
      const st = current();
      const bytes = Buffer.byteLength(line, 'utf8');
      // 单文件超限 → 轮转为 .1（覆盖旧 .1，避免无限增长）
      if (st.size > 0 && st.size + bytes > MAX_BYTES) {
        try { fs.renameSync(st.file, `${st.file}.1`); } catch { /* 并发/占用时忽略 */ }
        st.size = 0;
      }
      fs.appendFileSync(st.file, line, 'utf8');
      st.size += bytes;
    } catch (e) {
      console.error('[audit] 写入失败:', e && e.message ? e.message : e);
    }
  }

  /** 列出审计文件：[{ path, dayMs, rotated }]（按天 + 轮转序） */
  function listFiles() {
    let names = [];
    try { names = fs.readdirSync(DIR); } catch { return []; }
    const out = [];
    for (const n of names) {
      const ms = fileDayMs(n);
      if (ms == null) continue;
      out.push({ path: path.join(DIR, n), name: n, dayMs: ms, rotated: /\.jsonl\.\d+$/.test(n) });
    }
    return out;
  }

  /** 保留清理：删除超过保留天数的文件（含轮转文件） */
  function cleanup() {
    const cutoff = Date.now() - RETENTION_DAYS * 86400000;
    for (const f of listFiles()) {
      if (f.dayMs < cutoff) {
        try { fs.unlinkSync(f.path); } catch { /* ignore */ }
      }
    }
  }

  /**
   * 读取最近 N 条（跨天向前回溯），最新在前。
   * 按「日期倒序 + 当日 .jsonl 在 .1 之后返回」排序，保证时间线正确。
   */
  function read({ lines = 200 } = {}) {
    const limit = Math.max(1, Math.min(1000, Number(lines) || 200));
    const files = listFiles().sort((a, b) => {
      if (a.dayMs !== b.dayMs) return b.dayMs - a.dayMs;
      if (a.rotated !== b.rotated) return a.rotated ? 1 : -1; // 当日基础文件比 .1 新
      return b.name.localeCompare(a.name);
    });
    const out = [];
    for (const f of files) {
      if (out.length >= limit) break;
      let text = '';
      try { text = fs.readFileSync(f.path, 'utf8'); } catch { continue; }
      const arr = text.split('\n');
      for (let i = arr.length - 1; i >= 0 && out.length < limit; i -= 1) {
        const s = arr[i].trim();
        if (!s) continue;
        try { out.push(JSON.parse(s)); } catch { /* 跳过损坏行 */ }
      }
    }
    return out;
  }

  cleanup();
  const cleanTimer = setInterval(cleanup, 6 * 3600 * 1000);
  if (cleanTimer.unref) cleanTimer.unref();

  return {
    dir: DIR,
    write,
    read,
    cleanup,
    /** 仅测试/运维用：当前写入文件路径 */
    currentFile: () => current().file,
    stop() { clearInterval(cleanTimer); },
  };
};