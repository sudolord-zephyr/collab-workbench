/**
 * ServerConfig.tsx —— 管理页「设置」
 *
 * 1) 云服务器与同步：本机公网地址（云服务器直连）、SSH 连接、云端双向同步、冲突策略、状态/日志；
 * 2) 服务器信息（只读）：版本/端口/目录/局域网地址/cloudflared 状态/工作台数量；
 * 3) 全局默认参数：保存到 数据/control/settings.json，作为新启动/重启工作台的默认环境；
 * 4) 修改管理口令（写入 数据/control/admin-code.txt）。
 */
import { Icon, type Glyph } from '../components/Icon';
import React from 'react';
import CloudSetup from './CloudSetup';
import ArchiveFolder from './ArchiveFolder';
import {
  api, fmtBytes, ArchiveLocation, Workspace, CloudConfig, CloudStatus, CloudTestResponse, ServerInfo, ServerSettings, ServerSettingsResponse,
} from './api';

interface Props {
  workspaces: Workspace[];
  onArchiveSaved: (next: ArchiveLocation) => void;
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

interface CloudForm {
  publicBase: string;
  host: string;
  port: string;
  user: string;
  keyPath: string;
  adminPort: string;
  adminCode: string;
  auto: boolean;
  intervalMin: string;
  conflictPolicy: 'newest' | 'local' | 'remote';
}

function emptyCloudForm(): CloudForm {
  return {
    publicBase: '', host: '', port: '22', user: '', keyPath: '', adminPort: '8080', adminCode: '',
    auto: false, intervalMin: '10', conflictPolicy: 'newest',
  };
}

function toCloudForm(c: CloudConfig | null | undefined): CloudForm {
  if (!c) return emptyCloudForm();
  return {
    publicBase: c.publicBase || '',
    host: c.ssh?.host || '',
    port: String(c.ssh?.port || 22),
    user: c.ssh?.user || '',
    keyPath: c.ssh?.keyPath || '',
    adminPort: String(c.ssh?.adminPort || 8080),
    adminCode: '',
    auto: !!c.sync?.auto,
    intervalMin: String(c.sync?.intervalMin || 10),
    conflictPolicy: (c.sync?.conflictPolicy || 'newest') as CloudForm['conflictPolicy'],
  };
}

function fromCloudForm(f: CloudForm): { cloud?: CloudConfig; error?: string } {
  const int = (v: string, label: string, fallback: number): { value?: number; error?: string } => {
    const t = String(v || '').trim();
    if (!t) return { value: fallback };
    const n = Number(t);
    if (!Number.isFinite(n) || !Number.isInteger(n)) return { error: `${label} 必须是整数` };
    return { value: n };
  };
  const port = int(f.port, 'SSH 端口', 22);
  if (port.error) return { error: port.error };
  const adminPort = int(f.adminPort, '云端管理端口', 8080);
  if (adminPort.error) return { error: adminPort.error };
  const intervalMin = int(f.intervalMin, '自动同步间隔', 10);
  if (intervalMin.error) return { error: intervalMin.error };
  return {
    cloud: {
      publicBase: f.publicBase.trim(),
      ssh: {
        host: f.host.trim(),
        port: port.value ?? 22,
        user: f.user.trim(),
        keyPath: f.keyPath.trim(),
        adminPort: adminPort.value ?? 8080,
      },
      adminCode: f.adminCode.trim(),
      sync: {
        auto: f.auto,
        intervalMin: intervalMin.value ?? 10,
        conflictPolicy: f.conflictPolicy,
      },
    },
  };
}

function fmtTime(ms?: number): string {
  if (!ms) return '—';
  try { return new Date(ms).toLocaleString(); } catch { return String(ms); }
}

const sections: { title: string; icon: Glyph }[] = [
  { title: '配置服务器', icon: 'cloud' },
  { title: '云同步', icon: 'sync' }, { title: '公网访问', icon: 'globe' },
  { title: '服务器信息', icon: 'server' }, { title: '归档文件夹', icon: 'folder' },
  { title: '全局默认参数', icon: 'settings' },
  { title: '管理口令', icon: 'lock' },
];

export default function ServerConfig({ notify, workspaces, onArchiveSaved }: Props) {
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
  const [cloud, setCloud] = React.useState<CloudConfig | null>(null);
  const [cloudForm, setCloudForm] = React.useState<CloudForm>(() => emptyCloudForm());
  const [cloudStatus, setCloudStatus] = React.useState<CloudStatus | null>(null);
  const [cloudErr, setCloudErr] = React.useState('');
  const [cloudMsg, setCloudMsg] = React.useState('');
  const [cloudBusy, setCloudBusy] = React.useState<'' | 'save' | 'test' | 'sync'>('');
  const [section, setSection] = React.useState(0);
  const [review, setReview] = React.useState<Awaited<ReturnType<typeof api.cloudReview>> | null>(null);
  const [reviewBusy, setReviewBusy] = React.useState(false);
  const [connectionOpen, setConnectionOpen] = React.useState(false);
  const reviewBox = React.useRef<HTMLDialogElement>(null);
  React.useEffect(() => {
    if (review) reviewBox.current?.showModal();
  }, [review]);
  React.useEffect(() => { setTestInfo(null); }, [cloudForm]);
  const changeSection = (next: number) => {
    setSection(next); setCloudMsg(''); setCloudErr(''); setReview(null);
    window.scrollTo(0, 0);
  };
  const [testInfo, setTestInfo] = React.useState<CloudTestResponse | null>(null);

  const load = React.useCallback(async (quiet = false) => {
    if (!quiet) setLoading(true);
    try {
      const [r, cr] = await Promise.all([api.settings(), api.cloud()]);
      setData(r);
      setForm(toForm(r.settings));
      setCloud(cr.config);
      setCloudForm(toCloudForm(cr.config));
      setConnectionOpen(!cr.config.hasAdminCode);
      setReview(null);
      setCloudStatus(cr.status);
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

  // 同步状态轮询（设置页打开时每 2.5 秒刷新一次；即使非同步中也用于显示自动同步结果）
  React.useEffect(() => {
    let alive = true;
    const t = window.setInterval(async () => {
      try {
        const r = await api.cloudStatus();
        if (!alive) return;
        setCloudStatus(r.status);
        setCloud((c) => (c ? { ...c, hasAdminCode: r.config.hasAdminCode } : c));
      } catch { /* 忽略轮询失败 */ }
    }, 2500);
    return () => { alive = false; window.clearInterval(t); };
  }, []);

  const cloudPayload = (): CloudConfig | null => {
    const p = fromCloudForm({ ...cloudForm, publicBase: cloud?.publicBase || '' });
    if (!p.cloud) {
      setCloudErr(p.error || '云服务器配置格式不正确');
      return null;
    }
    return p.cloud;
  };

  const saveCloudConfig = async (): Promise<CloudConfig> => {
    // 两个设置区独立保存，不能把另一区未提交的值一起写入。
    const publishing = section === 2;
    const payload = publishing ? { publicBase: cloudForm.publicBase.trim() } : cloudPayload();
    if (!payload) throw new Error('请检查连接与同步参数');
    const r = await api.saveCloud(publishing ? payload : { ...payload, publicBase: undefined });
    setCloud(r.config);
    setCloudForm(f => publishing ? { ...f, publicBase: r.config.publicBase || '' }
      : { ...toCloudForm(r.config), publicBase: f.publicBase });
    setCloudStatus(r.status);
    return r.config;
  };

  const handleSaveCloud = async (e: React.FormEvent) => {
    e.preventDefault();
    if (cloudBusy) return;
    setCloudErr('');
    setCloudMsg('');
    setCloudBusy('save');
    try {
      await saveCloudConfig();
      const msg = section === 2
        ? '云服务器配置已保存；公网地址对之后新建/重启的工作台生效'
        : '云服务器配置已保存';
      setCloudMsg(msg);
      notify('ok', '云服务器配置已保存');
    } catch (e2) {
      const m = e2 instanceof Error ? e2.message : '保存云服务器配置失败';
      setCloudErr(m);
      notify('err', m);
    } finally {
      setCloudBusy('');
    }
  };

  const handleTestCloud = async () => {
    if (cloudBusy) return;
    setCloudErr('');
    setCloudMsg('');
    setTestInfo(null);
    const payload = cloudPayload();
    if (!payload) return;
    setCloudBusy('test');
    try {
      const r = await api.testCloud(payload);
      setTestInfo(r);
      notify('ok', 'SSH 连接成功');
    } catch (e2) {
      const m = e2 instanceof Error ? e2.message : '连接测试失败';
      setCloudErr(m);
      notify('err', m);
    } finally {
      setCloudBusy('');
    }
  };

  const loadReview = async (id: string) => {
    setReviewBusy(true);
    try {
      setReview(await api.cloudReview(id));
    } catch (e) {
      notify('err', e instanceof Error ? e.message : '读取删除清单失败');
    } finally {
      setReviewBusy(false);
    }
  };

  const handleSync = async (reviewId?: string) => {
    if (cloudBusy || cloudStatus?.running) return;
    setCloudErr(''); setCloudMsg(''); setReview(null);
    setCloudBusy('sync');
    try {
      const r = await api.syncCloud(reviewId);
      setCloudStatus(r.status);
      notify('ok', '已开始同步');
    } catch (e) {
      const message = e instanceof Error ? e.message : '启动同步失败';
      setCloudErr(message);
      notify('err', message);
    } finally {
      setCloudBusy('');
    }
  };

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
      setData(prev => prev && { ...prev, settings: r.settings });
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
  const cLast = cloudStatus?.lastResult || null;
  const cLogs = (cloudStatus?.logs || []).slice(-12);

  const blocked = cLast?.blocked;
  const saved = toCloudForm(cloud);
  const dirty = Object.keys(saved).some(k => k !== 'publicBase' &&
    saved[k as keyof CloudForm] !== cloudForm[k as keyof CloudForm]);
  const canSync = !cloudBusy && !cloudStatus?.running && !dirty && !!cloud?.hasAdminCode;
  const stale = review && review.id !== blocked?.reviewId;
  return (
    <div className="settings-layout">
      <nav className="settings-nav" aria-label="设置分类">
        <h2>设置</h2>
        {sections.map(({ title, icon }, i) =>
          <button key={title} disabled={!!cloudBusy || reviewBusy} aria-pressed={section === i}
            onClick={() => changeSection(i)}><Icon name={icon}/>{title}</button>)}
      </nav>
      <select className="settings-select" aria-label="设置分类" value={section}
        disabled={!!cloudBusy || reviewBusy} onChange={e => changeSection(Number(e.target.value))}>
        {sections.map(({ title }, i) => <option key={title} value={i}>设置 / {title}</option>)}
      </select>
      <div className="hub-config">
        <div className="hub-section-head">
          <h2>{sections[section].title}</h2>
          {section !== 0 && <button className="hub-btn small" onClick={() => { void load(); }} disabled={loading || !!cloudBusy}>刷新</button>}
        </div>
      {info.rootFallback && (
        <div className="hub-banner warn" role="status">
          <span>默认根目录不可写，当前工作台临时放在 <code>{info.root}</code>；数据目录为 <code>{info.dataDir}</code>。</span>
        </div>
      )}


        {section === 0 && <CloudSetup workspaces={workspaces} notify={notify} />}
        {section === 1 && <>
          <section className="hub-config-section" aria-live="polite">
            <div className="hub-sync-head">
              <span className={'hub-symbol ' + (cLast && !cLast.ok ? 'warn' : 'success')}>
                <Icon name={cLast && !cLast.ok ? 'warn' : 'cloud'} size={21}/>
              </span>
              <div className="sync-summary">
                <h3>{cloudStatus?.running ? '同步中…' : blocked ? '删除保护已拦截' :
                  cLast && !cLast.ok ? '上次同步失败' : cloudStatus?.lastSyncAt ? '上次同步成功' : '尚未同步'}</h3>
                <div className="hub-hint">上次成功 {fmtTime(cloudStatus?.lastSyncAt)}
                  {cloud?.ssh.host && ' · ' + cloud.ssh.host}</div>
              </div>
              <button className="hub-btn primary" disabled={!canSync}
                onClick={() => void handleSync()}><Icon name="sync"/>立即同步</button>
            </div>
            {dirty && <div className="hub-hint">请先保存下方配置，再发起同步。</div>}
            {!cloud?.hasAdminCode && <div className="hub-hint">请先填写连接设置，测试连接并保存。</div>}
            {cLast?.ok && <div className="sync-numbers">
              <span>上传 <b>{cLast.uploaded ?? 0}</b></span><span>下载 <b>{cLast.downloaded ?? 0}</b></span>
              <span>删除本地 <b>{cLast.deletedLocal ?? 0}</b></span><span>删除云端 <b>{cLast.deletedRemote ?? 0}</b></span>
              <span>冲突 <b>{cLast.conflicts ?? 0}</b></span><span>恢复 <b>{cLast.restored ?? 0}</b></span>
              <span>用时 {((cLast.durationMs || 0) / 1000).toFixed(1)} 秒</span>
            </div>}
            {cLast && !cLast.ok && <div className="hub-error">{cLast.error}</div>}
            {blocked?.reviewId && <div className="hub-sync-head">
              <span>预计删除本地 {blocked.local} 个、云端 {blocked.remote} 个文件</span>
              <button className="hub-btn" disabled={!canSync || reviewBusy} onClick={() => void loadReview(blocked.reviewId!)}>
                核对删除范围</button>
            </div>}
          </section>
          <form className="hub-form hub-config-section" onSubmit={handleSaveCloud}>
          <label className="hub-check">
            <input
              type="checkbox"
              checked={cloudForm.auto}
              onChange={(e) => setCloudForm({ ...cloudForm, auto: e.target.checked })}
            />
            定时双向同步
          </label>
          <div className="hub-config-grid">
            <label className="hub-field">
              <span>自动同步间隔（分钟）</span>
              <input
                inputMode="numeric"
                value={cloudForm.intervalMin}
                onChange={(e) => setCloudForm({ ...cloudForm, intervalMin: e.target.value })}
                placeholder="10"
              />
            </label>
            <label className="hub-field">
              <span>双边冲突策略</span>
              <select
                value={cloudForm.conflictPolicy}
                onChange={(e) => setCloudForm({ ...cloudForm, conflictPolicy: e.target.value as CloudForm['conflictPolicy'] })}
              >
                <option value="newest">较新者为主，另一份加 .conflict 副本（推荐）</option>
                <option value="local">本地为主，云端旧版加 .conflict 副本</option>
                <option value="remote">云端为主，本地旧版加 .conflict 副本</option>
              </select>
            </label>
          </div>
            <details className="config-fold" open={connectionOpen}
              onToggle={e => setConnectionOpen(e.currentTarget.open)}>
              <summary>连接设置 · SSH</summary>
              <div className="hub-config-grid">
            <label className="hub-field">
              <span>云服务器 IP / 域名</span>
              <input
                value={cloudForm.host}
                onChange={(e) => setCloudForm({ ...cloudForm, host: e.target.value })}
                placeholder="例如 1.2.3.4"
              />
            </label>
            <label className="hub-field">
              <span>SSH 端口</span>
              <input
                inputMode="numeric"
                value={cloudForm.port}
                onChange={(e) => setCloudForm({ ...cloudForm, port: e.target.value })}
                placeholder="22"
              />
            </label>
            <label className="hub-field">
              <span>SSH 用户名</span>
              <input
                value={cloudForm.user}
                onChange={(e) => setCloudForm({ ...cloudForm, user: e.target.value })}
                placeholder="root / ubuntu"
              />
            </label>
            <label className="hub-field">
              <span>SSH 私钥路径（留空用 ssh-agent/默认密钥）</span>
              <input
                value={cloudForm.keyPath}
                onChange={(e) => setCloudForm({ ...cloudForm, keyPath: e.target.value })}
                placeholder="%USERPROFILE%\.ssh\id_ed25519_wb_cloud"
              />
            </label>
            <label className="hub-field">
              <span>云端管理端口</span>
              <input
                inputMode="numeric"
                value={cloudForm.adminPort}
                onChange={(e) => setCloudForm({ ...cloudForm, adminPort: e.target.value })}
                placeholder="8080"
              />
            </label>
            <label className="hub-field">
              <span>云端管理口令（不是工作台口令）</span>
              <input
                type="password"
                autoComplete="new-password"
                value={cloudForm.adminCode}
                onChange={(e) => setCloudForm({ ...cloudForm, adminCode: e.target.value })}
                placeholder={cloud?.hasAdminCode ? '已保存（留空不修改）' : '云服务器的管理口令'}
              />
            </label>
              </div>
            </details>
            {testInfo && <div className="hub-hint">测试成功 · 云端 v{testInfo.remote?.version} · {testInfo.remote?.root}
              · 工作台 {testInfo.remote?.workspaces} 个 · 用时 {testInfo.elapsedMs} ms</div>}
            <div className="hub-modal-actions">
              <button type="button" className="hub-btn" onClick={() => void handleTestCloud()} disabled={!!cloudBusy}>
                {cloudBusy === 'test' ? '测试中…' : '测试连接'}</button>
              <button className="hub-btn primary" disabled={!!cloudBusy || !!cloudStatus?.running} type="submit">
                {cloudBusy === 'save' ? '保存中…' : '保存云配置'}</button>
            </div>
          </form>
          <details className="config-fold hub-config-section">
            <summary>同步范围与日志</summary>
            <div className="hub-hint">本机与云端双向同步工作区、共享文件、工作台口令文件和 workspace.json。
              排除 runtime、回收站、node_modules 等。两端同时修改会保留冲突副本。大量删除会先暂停并要求复核。</div>
            <pre className="hub-sync-log">{cLogs.join('\n') || '暂无同步日志'}</pre>
          </details>
          {review && <dialog ref={reviewBox} className="review-dialog" onClose={() => setReview(null)} aria-label="核对本次删除">
            <h3>核对本次删除</h3>
            <p>以下 {review.files.length} 个文件将在标注的一侧删除。确认只对本次清单生效。</p>
            <ul>{review.files.map(f => <li key={f.path}><b>{f.side === 'local' ? '本地' : '云端'}</b> <bdi>{f.path}</bdi></li>)}</ul>
            {stale && <p className="hub-error">清单已改变，请取消并重新核对。</p>}
            <div className="hub-modal-actions">
              <button className="hub-btn" autoFocus onClick={() => setReview(null)}>取消</button>
              <button className="hub-btn danger" disabled={!!stale || !canSync}
                onClick={() => void handleSync(review.id)}>仅本次允许删除</button>
            </div>
          </dialog>}
        </>}
        {section === 2 && <form className="hub-form hub-config-section" onSubmit={handleSaveCloud}>
          <div className="hub-hint">此处仅配置当前机器的直连地址。要让电脑关机后队友仍能访问，请使用「配置服务器」。留空时本机的公网工作台会使用 Cloudflare 隧道。
            直连 HTTP 为明文，工作台重启后应用新地址。</div>
            <label className="hub-field wide" title="云服务器上填 http://公网IP；每个工作台自动拼 :端口">
              <span>本机公网地址（云服务器上填写）</span>
              <input
                value={cloudForm.publicBase}
                onChange={(e) => setCloudForm({ ...cloudForm, publicBase: e.target.value })}
                placeholder="例如 http://1.2.3.4（留空 = 公网模式仍走 Cloudflare 隧道）"
              />
            </label>
          <div className="hub-modal-actions">
            <button className="hub-btn primary" disabled={!!cloudBusy} type="submit">保存公网地址</button>
          </div>
        </form>}
        {cloudErr && <div role="alert" className="hub-error">{cloudErr}</div>}
        {cloudMsg && <div className="hub-hint">{cloudMsg}</div>}
      <section className="hub-config-section" hidden={section !== 3}>
        <div className="hub-info-grid">
          <div><span>版本</span><b>v{info.version}</b></div>
          <div><span>管理端口</span><b>{info.controlPort}</b></div>
          <div><span>进程</span><b>PID {info.pid} · {info.platform} · Node {info.node}</b></div>
          <div><span>已运行</span><b>{fmtUptime(info.uptimeSec)}</b></div>
          <div className="wide"><span>工作台根目录</span><code>{info.root}</code></div>
          <div className="wide">
            <span>归档目录<button className="archive-edit" onClick={() => changeSection(4)}>更改</button></span>
            <code>{info.archiveDir}</code>
          </div>
          {info.competitionRoot && (
            <div className="wide"><span>材料根目录</span><code>{info.competitionRoot}</code></div>
          )}
          <div className="wide"><span>管家数据目录</span><code>{info.dataDir}</code></div>
          <div className="wide"><span>管理口令文件</span><code>{info.adminCodeFile}</code></div>
          <div className="wide"><span>本机公网地址</span><b>{cloud?.publicBase || '未设置（公网模式走 Cloudflare 隧道）'}</b></div>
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

      {section === 4 && <ArchiveFolder key={info.archiveDir} info={info} onSaved={next => {
        setData(prev => prev && { ...prev, info: { ...prev.info, ...next } });
        onArchiveSaved(next);
        notify('ok', '归档位置已保存，下次归档生效');
      }}/>}
      <section className="hub-config-section" hidden={section !== 5}>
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

      <section className="hub-config-section" hidden={section !== 6}>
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
    </div>
  );
}
