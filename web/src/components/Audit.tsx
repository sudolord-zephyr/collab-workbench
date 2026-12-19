/**
 * Audit.tsx —— 审计日志页（P0）
 * 仅队长可见：登录/运行/文件/共享/队伍等关键操作由服务端写入审计日志（runtime/audit-*.jsonl）。
 * GET /api/audit?lines=200 → { ok, lines:[{ts, iso, ip, nick, action, detail}] }
 * 非队长（403）、会话失效（401）、服务端未启用（404）均友好提示，不白屏。
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { biz } from '../lib/ws';
import { apiOr } from '../lib/session';

export interface AuditLine {
  ts: number;
  iso: string;
  ip: string;
  nick: string;
  action: string;
  detail: string;
}

function num(v: any): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function fmtClock(ms: number): string {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '';
  const p = (x: number) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** 统一按本地时区展示：优先毫秒时间戳，iso 仅为兜底（服务端 iso 是 UTC，直接截断会显示成 UTC 时间） */
function fmtTime(ts: number, iso: string): string {
  if (ts > 0) { const s = fmtClock(ts); if (s) return s; }
  if (iso) { const s = fmtClock(new Date(iso).getTime()); if (s) return s; }
  return iso || '-';
}

function detailOf(x: any): string {
  const d = x?.detail ?? x?.details ?? x?.msg ?? x?.message ?? '';
  if (d === '' || d === null || d === undefined) return '';
  if (typeof d === 'string') return d;
  try { return JSON.stringify(d); } catch { return String(d); }
}

/** 宽容解析审计行（服务端字段缺失/扩展都不影响展示） */
export function normAuditLines(j: any): AuditLine[] {
  const arr: any[] = Array.isArray(j?.lines) ? j.lines
    : Array.isArray(j?.entries) ? j.entries
      : Array.isArray(j?.items) ? j.items
        : Array.isArray(j?.records) ? j.records
          : Array.isArray(j) ? j : [];
  const list = arr.map((x: any) => ({
    ts: num(x?.ts ?? x?.time ?? x?.at),
    iso: String(x?.iso ?? x?.isoTime ?? x?.datetime ?? ''),
    ip: String(x?.ip ?? x?.clientIP ?? ''),
    nick: String(x?.nick ?? x?.user ?? x?.actor ?? x?.name ?? ''),
    action: String(x?.action ?? x?.act ?? x?.event ?? ''),
    detail: detailOf(x),
  }));
  // 服务端已倒序；本地再稳一次，避免旧服务端顺序不同
  list.sort((a, b) => (b.ts || 0) - (a.ts || 0));
  return list;
}

function actClass(action: string): string {
  const head = action.split('.')[0].toLowerCase();
  return `audit-act ${head}`;
}

export default function Audit() {
  const [, force] = React.useReducer((x) => x + 1, 0);
  useEffect(() => biz.subscribe(() => force()), []);

  const isOwner = biz.state.me?.role === 'owner';
  const [lines, setLines] = useState<AuditLine[]>([]);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState('');
  const [hint, setHint] = useState('');
  const [lastAt, setLastAt] = useState(0);
  const [auto, setAuto] = useState(true);
  const [limit, setLimit] = useState(200);
  const inflight = useRef(false);

  const load = useCallback(async (n = limit) => {
    if (inflight.current) return;
    inflight.current = true;
    setLoading(true);
    const r = await apiOr<any>(`/api/audit?lines=${n}`, { timeoutMs: 15_000 });
    inflight.current = false;
    setLoading(false);
    if (!r.ok) {
      if (r.status === 401) setErr('登录已失效，请重新登录');
      else if (r.status === 403) setErr('仅队长可查看审计日志');
      else if (r.status === 404) setErr('当前服务端未启用审计日志（请升级服务端）');
      else setErr(r.msg || '审计日志读取失败');
      setHint('');
      return;
    }
    setErr('');
    setLines(normAuditLines(r.data));
    setLastAt(Date.now());
    const j = r.data || {};
    if (j.truncated) setHint('日志过多，仅显示最近的记录');
    else setHint('');
  }, [limit]);

  // 首次进入 / 角色变为队长后加载
  useEffect(() => {
    if (isOwner) load().catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOwner]);

  // 自动刷新（30s）
  useEffect(() => {
    if (!isOwner || !auto) return;
    const id = setInterval(() => { load().catch(() => {}); }, 30_000);
    return () => clearInterval(id);
  }, [isOwner, auto, load]);

  if (!isOwner) {
    return (
      <div className="view-audit">
        <div className="audit-sec">
          <div className="net-card-title">审计日志</div>
          <div className="dim small" style={{ marginTop: 8, lineHeight: 1.7 }}>
            仅队长可查看审计日志。审计记录包含登录、运行、文件与队伍管理等关键操作，用于公网协作时的追溯。
            如需排查问题，请联系队长导出或查看。
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="view-audit">
      <div className="audit-head">
        <div>
          <div className="share-title">审计日志</div>
          <div className="dim small">关键操作留痕（登录 / 运行 / 文件 / 共享 / 队伍），仅队长可见</div>
        </div>
        <div className="spacer" />
        <span className="audit-count">{lines.length} 条{lastAt ? ` · 更新于 ${fmtTime(lastAt, '')}` : ''}</span>
        <select value={limit} onChange={(e) => { const n = Number(e.target.value) || 200; setLimit(n); load(n).catch(() => {}); }}
          title="显示条数" style={{ padding: '4px 8px', borderRadius: 6 }}>
          <option value={100}>最近 100 条</option>
          <option value={200}>最近 200 条</option>
          <option value={500}>最近 500 条</option>
        </select>
        <label className="dim small" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          <input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} style={{ width: 'auto' }} />
          自动刷新
        </label>
        <button className="small-btn" disabled={loading} onClick={() => load()}>{loading ? '刷新中…' : '刷新'}</button>
      </div>

      {err && <div className="err">{err}</div>}
      {hint && <div className="mw-banner info inline"><span className="banner-text">{hint}</span></div>}

      <div className="audit-wrap">
        <table className="audit-table">
          <thead>
            <tr>
              <th style={{ width: 168 }}>时间</th>
              <th style={{ width: 110 }}>操作人</th>
              <th style={{ width: 150 }}>动作</th>
              <th>详情</th>
            </tr>
          </thead>
          <tbody>
            {lines.map((l, i) => (
              <tr key={`${l.ts}-${i}`}>
                <td className="audit-time">{fmtTime(l.ts, l.iso)}</td>
                <td className="audit-nick" title={l.ip ? `IP ${l.ip}` : ''}>{l.nick || '-'}</td>
                <td><span className={actClass(l.action)}>{l.action || '-'}</span></td>
                <td className="audit-detail" title={l.detail}>{l.detail || '-'}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {lines.length === 0 && !loading && !err && (
          <div className="audit-empty">暂无审计记录：登录、运行、文件与队伍操作会自动写入。</div>
        )}
        {loading && lines.length === 0 && <div className="audit-empty">正在读取审计日志…</div>}
      </div>
    </div>
  );
}