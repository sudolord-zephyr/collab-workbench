/**
 * ServerConfig.tsx —— 管理页「配置服务器」
 *
 * 1) 服务器信息（只读）：版本/端口/目录/局域网地址/cloudflared 状态/工作台数量；
 * 2) 全局默认参数：保存到 数据/control/settings.json，作为新启动/重启工作台的默认环境；
 * 3) 修改管理口令（写入 数据/control/admin-code.txt）。
 */
import React from 'react';
import { api, fmtBytes, ServerInfo, ServerSettings, ServerSettingsResponse } from './api';

interface Props {
  notify: (kind: 'ok' | 'err', text: string) => void;
}

interface FormState {
  runPolicy: 'auto' | 'owner' | 'all';
  gitEnabled: 'auto' | 'on' | 'off';
  runTimeoutSec: string;
  runConcurrency: string;
  runMaxOutputMb: string;
  tokenTtlHours: string;
  maxUploadMb: string;
  chunkMb: string;
  trashDays: string;
  auditKeepDays: string;
}

const NUM_FIELDS: { key: keyof FormState; label: string; hint: string }[] = [
  { key: 'runTimeoutSec', label: '运行超时（秒）', hint: '单次脚本运行的最长时间，到点自动终止' },
  { key: 'runConcurrency', label: '并行运行数', hint: '同一工作台最多同时运行几个脚本（1~16）' },
  { key: 'runMaxOutputMb', label: '单次运行输出上限（MB）', hint: '超出后截断后续输出' },
  { key: 'tokenTtlHours', label: 'Token 有效期（小时）', hint: '成员登录后免密时长' },
  { key: 'maxUploadMb', label: '单文件上传上限（MB）', hint: '共享文件库单个文件最大值' },
  { key: 'chunkMb', label: '上传分片大小（MB）', hint: '1~8；弱网环境可调小' },
  { key: 'trashDays', label: '回收站保留（天）', hint: '到期自动清理' },
  { key: 'auditKeepDays', label: '审计日志保留（天）', hint: '到期自动清理' },
];

function emptyForm(): FormState {
  return {
    runPolicy: 'auto', gitEnabled: 'auto',
    runTimeoutSec: '', runConcurrency: '', runMaxOutputMb: '', tokenTtlHours: '',
    maxUploadMb: '', chunkMb: '', trashDays: '', auditKeepDays: '',
  };
}

function toForm(s: ServerSettings): FormState {
  const num = (v: number | null | undefined) => (v == null ? '' : String(v));
  return {
    runPolicy: s.runPolicy || 'auto',
    gitEnabled: s.gitEnabled || 'auto',
    runTimeoutSec: num(s.runTimeoutSec),
    runConcurrency: num(s.runConcurrency),
    runMaxOutputMb: num(s.runMaxOutputMb),
    tokenTtlHours: num(s.tokenTtlHours),
    maxUploadMb: num(s.maxUploadMb),
    chunkMb: num(s.chunkMb),
    trashDays: num(s.trashDays),
    auditKeepDays: num(s.auditKeepDays),
  };
}

function fromForm(f: FormState): { settings?: ServerSettings; error?: string } {
  const num = (v: string, label: string): { value?: number | null; error?: string } => {
    const t = String(v || '').trim();
    if (!t) return { value: null };
    const n = Number(t);
    if (!Number.isFinite(n)) return { error: `${label} 必须是数字` };
    return { value: n };
  };
  const out: ServerSettings = {
    runPolicy: f.runPolicy,
    gitEnabled: f.gitEnabled,
    runTimeoutSec: null, runConcurrency: null, runMaxOutputMb: null, tokenTtlHours: null,
    maxUploadMb: null, chunkMb: null, trashDays: null, auditKeepDays: null,
  };
  for (const fld of NUM_FIELDS) {
    const r = num(f[fld.key] as string, fld.label);
    if (r.error) return { error: r.error };
    (out as any)[fld.key] = r.value;
  }
  return { settings: out };
}

function fmtUptime(sec: number): string {
  const s = Math.max(0, Math.round(sec || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return `${h} 小时 ${m} 分钟`;
  return `${m} 分钟 ${s % 60} 秒`;
}

export default function ServerConfig({ notify }: Props) {
  const [data, setData] = React.useState<ServerSettingsResponse | null>(null);
  const [form, setForm] = React.useState<FormState>(() => emptyForm());
  const [loading, setLoading] = React.useState(true);
  const [err, setErr] = React.useState('');
  const [saving, setSaving] = React.useState(false);
  const [savedMsg, setSavedMsg] = React.useState('');
  const [code1, setCode1] = React.useState('');
  const [code2, setCode2] = React.useState('');
  const [codeBusy, setCodeBusy] = React.useState(false);
  const [codeMsg, setCodeMsg] = React.useState('');
  const [codeErr, setCodeErr] = React.useState('');

  const load = React.useCallback(async (quiet = false) => {
    if (!quiet) setLoading(true);
    try {
      const r = await api.settings();
      setData(r);
      setForm(toForm(r.settings));
      setErr('');
    } catch (e) {
      setErr(e instanceof Error ? e.message : '读取服务器配置失败');
    } finally {
      if (!quiet) setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    void load();
  }, [load]);

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return;
    setErr('');
    setSavedMsg('');
    const parsed = fromForm(form);
    if (!parsed.settings) {
      setErr(parsed.error || '设置有误');
      return;
    }
    setSaving(true);
    try {
      const r = await api.saveSettings(parsed.settings);
      setForm(toForm(r.settings));
      const msg = r.running > 0
        ? `已保存；有 ${r.running} 个工作台正在运行，重启工作台后生效`
        : '已保存；新建或下次启动工作台时生效';
      setSavedMsg(msg);
      notify('ok', '服务器默认参数已保存');
      await load(true);
    } catch (e) {
      const m = e instanceof Error ? e.message : '保存失败';
      setErr(m);
      notify('err', m);
    } finally {
      setSaving(false);
    }
  };

  const saveCode = async (e: React.FormEvent) => {
    e.preventDefault();
    if (codeBusy) return;
    setCodeErr('');
    setCodeMsg('');
    const a = code1.trim();
    const b = code2.trim();
    if (a.length < 4 || a.length > 64 || /\s/.test(a)) {
      setCodeErr('管理口令需为 4~64 位可见字符，且不能包含空格');
      return;
    }
    if (a !== b) {
      setCodeErr('两次输入的管理口令不一致');
      return;
    }
    setCodeBusy(true);
    try {
      await api.changeAdminCode(a);
      setCode1('');
      setCode2('');
      setCodeMsg('管理口令已修改（当前登录会话仍然有效，下次登录请使用新口令）');
      notify('ok', '管理口令已修改');
    } catch (e) {
      const m = e instanceof Error ? e.message : '修改管理口令失败';
      setCodeErr(m);
      notify('err', m);
    } finally {
      setCodeBusy(false);
    }
  };

  if (loading && !data) {
    return (
      <div className="hub-config">
        <div className="hub-hint">正在读取服务器配置…</div>
        {err && <div className="hub-card-error">{err}</div>}
      </div>
    );
  }
  if (!data) {
    return (
      <div className="hub-config">
        <div className="hub-card-error">{err || '读取服务器配置失败'}</div>
        <button className="hub-btn" onClick={() => { void load(); }}>重试</button>
      </div>
    );
  }

  const info: ServerInfo = data.info;
  const defaults = data.defaults || {};
  const ranges = data.ranges || {};

  return (
    <div className="hub-config">
      <div className="hub-section-head">
        <h2>配置服务器</h2>
        <div className="hub-head-actions">
          <span className="hub-hint">保存后对新建/重启的工作台生效</span>
          <button className="hub-btn small" onClick={() => { void load(); }} disabled={loading}>刷新</button>
        </div>
      </div>

      {info.rootFallback && (
        <div className="hub-banner warn" role="status">
          <span>默认根目录不可写，当前工作台临时放在 <code>{info.root}</code>；数据目录为 <code>{info.dataDir}</code>。</span>
        </div>
      )}

      <section className="hub-config-section">
        <h3>服务器信息</h3>
        <div className="hub-info-grid">
          <div><span>版本</span><b>v{info.version}</b></div>
          <div><span>管理端口</span><b>{info.controlPort}</b></div>
          <div><span>进程</span><b>PID {info.pid} · {info.platform} · Node {info.node}</b></div>
          <div><span>已运行</span><b>{fmtUptime(info.uptimeSec)}</b></div>
          <div className="wide"><span>工作台根目录</span><code>{info.root}</code></div>
          <div className="wide"><span>归档目录</span><code>{info.archiveDir}</code></div>
          {info.competitionRoot && (
            <div className="wide"><span>材料根目录</span><code>{info.competitionRoot}</code></div>
          )}
          <div className="wide"><span>管家数据目录</span><code>{info.dataDir}</code></div>
          <div className="wide"><span>管理口令文件</span><code>{info.adminCodeFile}</code></div>
          <div className="wide"><span>局域网地址</span><b>{info.lanIps && info.lanIps.length ? info.lanIps.join('、') : '—'}</b></div>
          <div className="wide">
            <span>cloudflared（公网隧道）</span>
            <b>
              {info.cloudflared.present
                ? `已就位${info.cloudflared.size ? `（${fmtBytes(info.cloudflared.size)}）` : ''}：${info.cloudflared.path || ''}`
                : '未就绪（首次公网模式启动时释放/下载）'}
            </b>
          </div>
          <div><span>工作台</span><b>运行中 {info.running} / 共 {info.workspaces} · 已归档 {info.archived}</b></div>
        </div>
      </section>

      <section className="hub-config-section">
        <h3>全局默认参数</h3>
        <div className="hub-hint">
          留空或选择「自动」表示不覆盖程序默认值；保存后只影响之后新建或重启的工作台。
        </div>
        <form className="hub-form" onSubmit={save}>
          <div className="hub-config-grid">
            <label className="hub-field">
              <span>代码运行权限</span>
              <select value={form.runPolicy} onChange={(e) => setForm({ ...form, runPolicy: e.target.value as FormState['runPolicy'] })}>
                <option value="auto">自动（公网仅队长 / 局域网全员）</option>
                <option value="all">全员可运行</option>
                <option value="owner">仅队长可运行</option>
              </select>
            </label>
            <label className="hub-field">
              <span>Git 版本管理</span>
              <select value={form.gitEnabled} onChange={(e) => setForm({ ...form, gitEnabled: e.target.value as FormState['gitEnabled'] })}>
                <option value="auto">自动（默认启用）</option>
                <option value="on">启用</option>
                <option value="off">禁用</option>
              </select>
            </label>
            {NUM_FIELDS.map((fld) => {
              const range = ranges[fld.key];
              const def = defaults[fld.key];
              return (
                <label className="hub-field" key={fld.key} title={fld.hint}>
                  <span>{fld.label}</span>
                  <input
                    inputMode="decimal"
                    value={String(form[fld.key] || '')}
                    placeholder={`默认 ${def ?? ''}${range && range.min != null ? `（${range.min}~${range.max}）` : ''}`}
                    onChange={(e) => setForm({ ...form, [fld.key]: e.target.value })}
                  />
                </label>
              );
            })}
          </div>
          {err && <div className="hub-error">{err}</div>}
          {savedMsg && <div className="hub-hint">{savedMsg}</div>}
          <div className="hub-modal-actions">
            <button
              type="button"
              className="hub-btn"
              disabled={saving}
              onClick={() => { setForm(emptyForm()); setErr(''); setSavedMsg(''); }}
            >清空覆盖项</button>
            <button type="submit" className="hub-btn primary" disabled={saving}>
              {saving ? '保存中…' : '保存默认参数'}
            </button>
          </div>
        </form>
      </section>

      <section className="hub-config-section">
        <h3>管理口令</h3>
        <div className="hub-hint">
          用于登录当前管理页（仅本机 127.0.0.1 可访问）。修改后当前登录不会退出，下次登录需使用新口令。
        </div>
        <form className="hub-form" onSubmit={saveCode}>
          <div className="hub-config-grid">
            <label className="hub-field">
              <span>新管理口令</span>
              <input
                type="password"
                autoComplete="new-password"
                value={code1}
                onChange={(e) => setCode1(e.target.value)}
                placeholder="4~64 位，不能含空格"
              />
            </label>
            <label className="hub-field">
              <span>确认新管理口令</span>
              <input
                type="password"
                autoComplete="new-password"
                value={code2}
                onChange={(e) => setCode2(e.target.value)}
                placeholder="再次输入"
              />
            </label>
          </div>
          {codeErr && <div className="hub-error">{codeErr}</div>}
          {codeMsg && <div className="hub-hint">{codeMsg}</div>}
          <div className="hub-modal-actions">
            <button type="submit" className="hub-btn primary" disabled={codeBusy}>
              {codeBusy ? '保存中…' : '修改管理口令'}
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}
