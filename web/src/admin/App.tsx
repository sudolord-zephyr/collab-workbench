import { Orbit } from '../components/Orbit';
import { MotionSwitch } from '../components/MotionSwitch';
import React from 'react';
import { api, ApiError, fmtBytes, randomCode, statusText, GuestAdmin, HubState, Workspace, WsMode } from './api';
import { copyText } from '../lib/util';
import { Icon, Mark, Menu } from '../components/Icon';
import ServerConfig from './ServerConfig';

type ConfirmReq = {
  type: 'confirm';
  title: string;
  body: React.ReactNode;
  confirmText?: string;
  danger?: boolean;
  onConfirm: () => void;
};

type Modal =
  | { type: 'create' }
  | { type: 'rename'; ws: Workspace }
  | { type: 'archive'; ws: Workspace }
  | { type: 'logs'; ws: Workspace }
  | { type: 'guests'; ws: Workspace }
  | ConfirmReq
  | null;

// “进入”用本机地址。局域网成员和访客使用同一台主机，成员链接不带 /guest。
function memberAddress(ws: Workspace): string {
  if (ws.mode === 'public') return ws.publicUrl || '';
  if (!ws.guestLink) return '';
  try {
    const url = new URL(ws.guestLink);
    return url.hostname === '127.0.0.1' ? '' : url.origin + '/';
  } catch { return ''; }
}

function inviteText(ws: Workspace, address: string): string {
  const lines = [`【工作台】${ws.name}`];
  lines.push(`访问地址：${address}`);
  lines.push(`登录口令：${ws.code}`);
  return lines.join('\n');
}

/* ============================== 通用弹窗 ============================== */
/** 同一时刻只有一个弹窗，用栈保证 Escape 只关闭最上层 */
const modalStack: number[] = [];
let modalSeq = 0;

function ModalShell({
  title, titleExtra, wide, onClose, canClose = true, children,
}: {
  title: string;
  titleExtra?: React.ReactNode;
  wide?: boolean;
  onClose: () => void;
  canClose?: boolean;
  children: React.ReactNode;
}) {
  const uid = React.useRef(++modalSeq).current;
  const titleId = `hub-modal-title-${uid}`;
  const boxRef = React.useRef<HTMLDivElement>(null);
  const closeRef = React.useRef(onClose);
  const canCloseRef = React.useRef(canClose);
  closeRef.current = onClose;
  canCloseRef.current = canClose;

  React.useEffect(() => {
    const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    modalStack.push(uid);

    // 初始焦点：优先带 autofocus 的输入框，其次任意输入控件，最后任意按钮
    const box = boxRef.current;
    const target = box?.querySelector<HTMLElement>('[autofocus]')
      || box?.querySelector<HTMLElement>('input:not([type="hidden"]), textarea, select')
      || box?.querySelector<HTMLElement>('button');
    target?.focus();

    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (modalStack[modalStack.length - 1] !== uid) return;
      if (!canCloseRef.current) return;
      e.preventDefault();
      e.stopPropagation();
      closeRef.current();
    };
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      const i = modalStack.lastIndexOf(uid);
      if (i >= 0) modalStack.splice(i, 1);
      // 关闭后把焦点还给触发弹窗的按钮
      if (prevFocus && prevFocus.isConnected) {
        try { prevFocus.focus(); } catch { /* noop */ }
      }
    };
  }, [uid]);

  const onMaskDown = (e: React.MouseEvent) => {
    if (e.target !== e.currentTarget) return;
    if (!canCloseRef.current) return;
    closeRef.current();
  };

  return (
    <div className="hub-mask" onMouseDown={onMaskDown}>
      <div
        ref={boxRef}
        className={`hub-modal${wide ? ' wide' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
      >
        <div className="hub-modal-title" id={titleId}>
          <span>{title}</span>
          {titleExtra}
        </div>
        {children}
      </div>
    </div>
  );
}

/* ============================== 登录 ============================== */
function Login({ onLogin, notice }: { onLogin: (code: string) => Promise<void>; notice?: string }) {
  const [code, setCode] = React.useState('');
  const [error, setError] = React.useState('');
  const [busy, setBusy] = React.useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!code.trim() || busy) return;
    setBusy(true);
    setError('');
    try {
      await onLogin(code.trim());
    } catch (e) {
      setError(e instanceof Error ? e.message : '登录失败');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="hub-login">
      <Orbit/><MotionSwitch/>
      <form className="hub-login-card" onSubmit={submit}>
        <div className="hub-logo"><Mark/>工作台管理</div>
        <div className="hub-sub">仅限本机访问</div>
        {notice && <div className="hub-warn" role="status">{notice}</div>}
        <label className="hub-field">
          <span>管理口令</span>
          <input
            autoFocus
            type="password"
            inputMode="numeric"
            autoComplete="current-password"
            value={code}
            onChange={(e) => setCode(e.target.value)}
            placeholder="请输入管理口令"
          />
        </label>
        {error && <div className="hub-error">{error}</div>}
        <button className="hub-btn primary block" type="submit" disabled={busy}>
          {busy ? '登录中…' : '进入工作台管理'}
        </button>
        <div className="hub-hint">
          管理口令保存在 exe 同级「数据\control\admin-code.txt」；首次运行会自动生成。
        </div>
      </form>
    </div>
  );
}

/* ============================== 新建弹窗 ============================== */
function CreateModal({
  root, competitionRoot, onClose, onCreated, notify,
}: {
  root: string;
  competitionRoot?: string;
  onClose: () => void;
  onCreated: (ws: Workspace) => void;
  notify: (kind: 'ok' | 'err', text: string) => void;
}) {
  const [name, setName] = React.useState('');
  const [mode, setMode] = React.useState<WsMode>('public');
  const [code, setCode] = React.useState(() => randomCode());
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const [step, setStep] = React.useState('');
  const [competition, setCompetition] = React.useState(false);
  const [materials, setMaterials] = React.useState<File[]>([]);

  const baseDir = competition ? (competitionRoot || `${root.replace(/[\\/]+$/, '')}\\题`) : root;
  const previewDir = `${baseDir.replace(/[\\/]+$/, '')}\\${name.trim() || '工作台名称'}`;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (!name.trim()) { setError('请输入工作台名称'); return; }
    setBusy(true);
    setError('');
    setStep(mode === 'public' ? '正在创建目录并准备公网访问…' : '正在创建目录并启动服务…');
    try {
      const r = await api.create({ name: name.trim(), mode, code: code.trim(), competition });
      if (competition && materials.length) {
        setStep('正在上传赛题/材料到 workspace\\materials…');
        try {
          await api.uploadMaterials(r.ws.id, materials);
        } catch (e) {
          notify('err', '赛题上传失败：' + (e instanceof Error ? e.message : '未知错误'));
        }
      }
      if (r.ws.warning) notify('err', `工作台已创建。${r.ws.warning}`);
      else notify('ok', `工作台「${r.ws.name}」已创建${r.publicUrl ? '，公网地址已就绪' : ''}`);
      onCreated(r.ws);
    } catch (e) {
      setError(e instanceof Error ? e.message : '创建失败');
      setStep('');
    } finally {
      setBusy(false);
    }
  }

  return (
    <ModalShell title="新建工作台" onClose={onClose} canClose={!busy}>
      <form className="hub-form" onSubmit={submit}>
        <label className="hub-field">
          <span>工作台名称</span>
          <input
            autoFocus
            value={name}
            maxLength={40}
            onChange={(e) => setName(e.target.value)}
            placeholder="例如：美赛2026 / 校赛A题"
          />
        </label>
        <div className="hub-path-hint">文件夹将创建在：<code>{previewDir}</code></div>

        <label className="hub-field" style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
          <input type="checkbox" checked={competition} onChange={(e) => setCompetition(e.target.checked)} />
          <span>材料型工作台（落到「材料」目录，自动建 workspace\materials）</span>
        </label>
        {competition && (
          <label className="hub-field">
            <span>赛题文件（可选，创建后落到 workspace\materials）</span>
            <input type="file" multiple onChange={(e) => setMaterials(Array.from(e.target.files || []))} />
          </label>
        )}

        <div className="hub-field">
          <span>启动模式</span>
          <div className="hub-mode-row">
            <button
              type="button"
              className={`hub-mode ${mode === 'public' ? 'on' : ''}`}
              onClick={() => setMode('public')}
            >
              <b>公网（推荐）</b>
              <small>使用已配置的公网地址，未配置时自动建立 Cloudflare 隧道</small>
            </button>
            <button
              type="button"
              className={`hub-mode ${mode === 'lan' ? 'on' : ''}`}
              onClick={() => setMode('lan')}
            >
              <b>局域网</b>
              <small>只在本机 / 同一 Wi-Fi 内访问，不建隧道</small>
            </button>
          </div>
        </div>

        <label className="hub-field">
          <span>登录口令（队友进这个工作台时输入）</span>
          <div className="hub-code-row">
            <input value={code} maxLength={64} onChange={(e) => setCode(e.target.value)} />
            <button type="button" className="hub-btn small" onClick={() => setCode(randomCode())}>随机</button>
          </div>
        </label>

        {error && <div className="hub-error">{error}</div>}
        {step && <div className="hub-progress"><span className="spinner" />{step}</div>}

        <div className="hub-modal-actions">
          <button type="button" className="hub-btn" onClick={onClose} disabled={busy}>取消</button>
          <button type="submit" className="hub-btn primary" disabled={busy}>
            {busy ? '创建中…' : '创建工作台'}
          </button>
        </div>
      </form>
    </ModalShell>
  );
}

/* ============================== 改名 ============================== */
function RenameModal({ ws, onClose, onDone, notify }: {
  ws: Workspace;
  onClose: () => void;
  onDone: () => void;
  notify: (kind: 'ok' | 'err', text: string) => void;
}) {
  const [name, setName] = React.useState(ws.name);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const r = await api.rename(ws.id, name.trim());
      notify('ok', `已改名为「${r.ws.name}」，文件夹已同步`);
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : '改名失败');
    } finally {
      setBusy(false);
    }
  }

  return (
    <ModalShell title="重命名工作台" onClose={onClose} canClose={!busy}>
      <form className="hub-form" onSubmit={submit}>
        <div className="hub-hint">文件夹会同步改名；若正在运行会先停止、改名后自动重启（公网地址会变化）。</div>
        <label className="hub-field">
          <span>新名称</span>
          <input autoFocus value={name} maxLength={40} onChange={(e) => setName(e.target.value)} />
        </label>
        {error && <div className="hub-error">{error}</div>}
        <div className="hub-modal-actions">
          <button type="button" className="hub-btn" onClick={onClose} disabled={busy}>取消</button>
          <button type="submit" className="hub-btn primary" disabled={busy}>{busy ? '处理中…' : '确认改名'}</button>
        </div>
      </form>
    </ModalShell>
  );
}

/* ============================== 归档 ============================== */
function ArchiveModal({ ws, archiveDir, onClose, onDone, notify }: {
  ws: Workspace;
  archiveDir: string;
  onClose: () => void;
  onDone: () => void;
  notify: (kind: 'ok' | 'err', text: string) => void;
}) {
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const [step, setStep] = React.useState('');

  async function doArchive() {
    if (busy) return;
    setBusy(true);
    setError('');
    setStep('正在停止工作台…');
    try {
      const r = await api.archive(ws.id, archiveDir);
      notify('ok', `已归档到 ${r.zipPath}`);
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : '归档失败');
      setStep('');
    } finally {
      setBusy(false);
    }
  }

  return (
    <ModalShell title={`归档「${ws.name}」`} onClose={onClose} canClose={!busy}>
      <div className="hub-warn">
        归档会<strong>停止服务</strong>并压缩整个工作台目录，校验通过后<strong>删除原文件夹</strong>，
        只保留压缩包。操作不可撤销，请确认队友已保存工作。
      </div>
      <div className="hub-kv">
        <div><span>目标压缩包</span><code>{archiveDir}{/[\\/]$/.test(archiveDir) ? '' : archiveDir.includes('\\') ? '\\' : '/'}{ws.name}_归档_日期.zip</code></div>
        <div><span>工作台目录</span><code>{ws.dir}</code></div>
      </div>
      {error && <div className="hub-error">{error}</div>}
      {step && <div className="hub-progress"><span className="spinner" />{step}</div>}
      <div className="hub-modal-actions">
        <button type="button" className="hub-btn" onClick={onClose} disabled={busy}>取消</button>
        <button type="button" className="hub-btn danger" onClick={doArchive} disabled={busy}>
          {busy ? '归档中…' : '确认归档'}
        </button>
      </div>
    </ModalShell>
  );
}

/* ============================== 二次确认 ============================== */
function ConfirmModal({ req, onClose }: { req: ConfirmReq; onClose: () => void }) {
  return (
    <ModalShell title={req.title} onClose={onClose}>
      <div className="hub-warn">{req.body}</div>
      <div className="hub-modal-actions">
        <button type="button" className="hub-btn" onClick={onClose}>取消</button>
        <button
          type="button"
          className={`hub-btn ${req.danger ? 'danger' : 'primary'}`}
          onClick={() => { onClose(); req.onConfirm(); }}
        >
          {req.confirmText || '确认'}
        </button>
      </div>
    </ModalShell>
  );
}

/* ============================== 日志 ============================== */
function LogsModal({ ws, onClose }: { ws: Workspace; onClose: () => void }) {
  const [type, setType] = React.useState<'server' | 'tunnel'>('server');
  const [text, setText] = React.useState('');
  const [file, setFile] = React.useState('');
  const [loading, setLoading] = React.useState(true);

  const load = React.useCallback(async (t: 'server' | 'tunnel') => {
    setLoading(true);
    try {
      const r = await api.logs(ws.id, t);
      setText(r.text);
      setFile(r.file);
    } catch (e) {
      setText(e instanceof Error ? e.message : '读取日志失败');
    } finally {
      setLoading(false);
    }
  }, [ws.id]);

  React.useEffect(() => { load(type); }, [type, load]);

  return (
    <ModalShell
      title={`日志 · ${ws.name}`}
      wide
      onClose={onClose}
      titleExtra={<button className="hub-btn small" onClick={onClose} style={{ marginLeft: 'auto' }}>关闭</button>}
    >
      <div className="hub-tabs">
        <button className={type === 'server' ? 'on' : ''} onClick={() => setType('server')}>服务日志</button>
        <button className={type === 'tunnel' ? 'on' : ''} onClick={() => setType('tunnel')}>隧道日志</button>
        <button className="hub-btn small" onClick={() => load(type)} disabled={loading}>刷新</button>
      </div>
      <div className="hub-log-file">{file}</div>
      <pre className="hub-log">{loading ? '加载中…' : text}</pre>
    </ModalShell>
  );
}

/* ============================== 访客管理 ============================== */
function fmtGuestTime(ms: number): string {
  if (!ms) return '—';
  try { return new Date(ms).toLocaleString('zh-CN', { hour12: false }); } catch { return '—'; }
}

function GuestModal({ ws, onClose, notify }: {
  ws: Workspace;
  onClose: () => void;
  notify: (kind: 'ok' | 'err', text: string) => void;
}) {
  const [data, setData] = React.useState<GuestAdmin | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [err, setErr] = React.useState('');
  const [busy, setBusy] = React.useState('');
  const [copied, setCopied] = React.useState(false);

  const load = React.useCallback(async (quiet = false) => {
    if (!quiet) setLoading(true);
    try {
      const r = await api.guests(ws.id);
      setData(r);
      setErr('');
    } catch (e) {
      if (!quiet) setErr(e instanceof Error ? e.message : '读取访客列表失败');
    } finally {
      if (!quiet) setLoading(false);
    }
  }, [ws.id]);

  React.useEffect(() => {
    load();
    const id = setInterval(() => { void load(true); }, 2500);
    return () => clearInterval(id);
  }, [load]);

  const act = async (requestId: string, action: 'approve' | 'reject' | 'revoke', name: string) => {
    const label = action === 'approve' ? '通过' : action === 'reject' ? '拒绝' : '撤销';
    if (action !== 'approve' && !window.confirm(`确认${label}「${name}」的访客资格？`)) return;
    setBusy(requestId + action);
    try {
      await api.guestDecision(ws.id, requestId, action);
      notify('ok', `已${label}「${name}」`);
      await load(true);
    } catch (e) {
      notify('err', e instanceof Error ? e.message : `${label}失败`);
    } finally {
      setBusy('');
    }
  };

  const copyLink = async () => {
    if (!data?.guestLink) return;
    if (await copyText(data.guestLink)) {
      setCopied(true);
      notify('ok', '访客链接已复制');
      setTimeout(() => setCopied(false), 1500);
    } else {
      notify('err', '复制失败，请手动选择链接');
    }
  };

  return (
    <ModalShell
      title={`访客 · ${ws.name}`}
      wide
      onClose={onClose}
      titleExtra={<button className="hub-btn small" onClick={onClose} style={{ marginLeft: 'auto' }}>关闭</button>}
    >
      <div className="hub-guest">
        {data?.running && data.guestLink ? (
          <>
            <div className="hub-guest-linkrow">
              <code className="hub-guest-url">{data.guestLink}</code>
              <button className="hub-btn small" onClick={copyLink}>{copied ? '已复制' : '复制访客链接'}</button>
            </div>
            <div className="hub-hint">
              把这条链接单独发给老师：老师打开后填「称呼 + 来意」，你在这里通过后，对方只能只读查看，不会出现在成员在线里。
            </div>
          </>
        ) : (
          <div className="hub-hint">
            {data?.running
              ? '本机没有可用的公网/局域网地址，暂不能生成访客链接。'
              : '工作台未运行：启动后生成访客链接；审批仍可先处理。'}
          </div>
        )}

        {err && <div className="hub-card-error">{err}</div>}
        {loading && !data && <div className="hub-hint">正在读取访客列表…</div>}

        {data && (
          <>
            <div className="hub-guest-sec">待审批（{data.pending.length}）</div>
            {data.pending.length === 0 && <div className="hub-hint">暂无待审批申请。</div>}
            {data.pending.map((p) => (
              <div key={p.id} className="hub-guest-row">
                <div className="hub-guest-main">
                  <b>{p.name}</b>
                  {p.note && <span className="hub-guest-note">{p.note}</span>}
                  <span className="hub-hint">{p.ip} · {fmtGuestTime(p.createdAt)}</span>
                </div>
                <div className="hub-guest-ops">
                  <button
                    className="hub-btn small primary"
                    disabled={!!busy}
                    onClick={() => { void act(p.id, 'approve', p.name); }}
                  >{busy === p.id + 'approve' ? '处理中…' : '通过'}</button>
                  <button
                    className="hub-btn small"
                    disabled={!!busy}
                    onClick={() => { void act(p.id, 'reject', p.name); }}
                  >{busy === p.id + 'reject' ? '处理中…' : '拒绝'}</button>
                </div>
              </div>
            ))}

            <div className="hub-guest-sec">已通过（{data.approved.length}）</div>
            {data.approved.length === 0 && <div className="hub-hint">暂无已通过的访客。</div>}
            {data.approved.map((g) => (
              <div key={g.id} className="hub-guest-row">
                <div className="hub-guest-main">
                  <b>{g.name}</b>
                  <span className={`hub-guest-state ${g.online ? 'on' : ''}`}>{g.online ? '● 正在查看' : '○ 离线'}</span>
                  <span className="hub-hint">
                    通过于 {fmtGuestTime(g.decidedAt)}{g.lastSeenAt ? ` · 最近活动 ${fmtGuestTime(g.lastSeenAt)}` : ''}
                  </span>
                </div>
                <div className="hub-guest-ops">
                  <button
                    className="hub-btn small danger"
                    disabled={!!busy}
                    onClick={() => { void act(g.id, 'revoke', g.name); }}
                  >{busy === g.id + 'revoke' ? '处理中…' : '撤销'}</button>
                </div>
              </div>
            ))}

            {data.decided.length > 0 && (
              <>
                <div className="hub-guest-sec">最近处理</div>
                {data.decided.map((d) => (
                  <div key={d.id + d.action} className="hub-guest-row dim">
                    <div className="hub-guest-main">
                      <b>{d.name || '（未命名）'}</b>
                      <span className="hub-hint">
                        {d.action === 'reject' ? '已拒绝' : d.action === 'revoke' ? '已撤销' : '已过期'} · {fmtGuestTime(d.at)}
                      </span>
                    </div>
                  </div>
                ))}
              </>
            )}
          </>
        )}
      </div>
    </ModalShell>
  );
}

/* ============================== 卡片 ============================== */
interface CardProps {
  ws: Workspace;
  /** 该卡片是否正在执行操作（父层只传布尔，避免任一张卡忙碌就重渲染全部） */
  busy: boolean;
  onAction: (id: string, label: string, fn: () => Promise<any>) => void;
  onModal: (m: Modal) => void;
  onConfigure: () => void;
  notify: (kind: 'ok' | 'err', text: string) => void;
}

const WorkspaceCard = React.memo(function WorkspaceCard({
  ws, busy, onAction, onModal, onConfigure, notify,
}: CardProps) {
  const running = ws.status === 'running';
  const myBusy = busy || !!ws.connecting;
  const [retryIn, setRetryIn] = React.useState(ws.retryAfter || 0);
  React.useEffect(() => {
    const seconds = ws.retryAfter || 0;
    setRetryIn(seconds);
    if (!seconds) return;
    const until = Date.now() + seconds * 1000;
    const timer = window.setInterval(() => {
      const left = Math.max(0, Math.ceil((until - Date.now()) / 1000));
      setRetryIn(left);
      if (!left) window.clearInterval(timer);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [ws.retryAfter]);

  const copy = async (text: string, okText: string) => {
    if (await copyText(text)) notify('ok', okText);
    else notify('err', '复制失败，请手动选择地址');
  };

  const askStop = () => onModal({
    type: 'confirm',
    title: '停止工作台',
    body: <>停止「{ws.name}」后，队友将无法继续访问；正在编辑的内容会先保存到磁盘。确定停止吗？</>,
    confirmText: '确认停止',
    danger: true,
    onConfirm: () => { onAction(ws.id, '停止', () => api.stop(ws.id)); },
  });

  const nextMode: WsMode = ws.mode === 'public' ? 'lan' : 'public';
  const askSwitchMode = (target: WsMode) => onModal({
    type: 'confirm',
    title: target === 'lan' ? '切换到局域网模式' : '切换到公网模式',
    body: !running ? <>将保存访问方式，下次启动「{ws.name}」时生效。</>
      : target === 'lan'
        ? <>切换后公网地址会失效，队友需要与本机处于同一局域网才能访问「{ws.name}」。确定切换吗？</>
        : ws.quickTunnel
          ? <>先检查临时隧道，连接成功后工作台会短暂重启。若申请失败，当前服务继续运行。请先保存编辑内容。</>
          : <>切换后工作台会重启，并使用设置中的直连地址。请先保存编辑内容。</>,
    confirmText: '确认切换',
    onConfirm: () => { onAction(ws.id, '切换模式', () => api.setMode(ws.id, target)); },
  });

  const address = memberAddress(ws);
  const changing = ws.status === 'starting' || ws.status === 'stopping';
  return (
    <article className={`hub-card ${ws.status}`}>
      <div className="hub-identity">
        <span className="hub-symbol"><Icon name={ws.kind === 'competition' ? 'folder' : 'code'} size={21}/></span>
        <div>
          <b className="hub-card-name" title={ws.dir}>{ws.name}</b>
          <div className="hub-hint">{ws.kind === 'competition' && '材料 · '}{ws.migrated && '旧数据迁移 · '}
            {running && ws.port ? `端口 ${ws.port}` : changing ? '请稍候' : '启动后可访问'}</div>
        </div>
      </div>
      <span className={`hub-status ${ws.status}`}><span className="dot"/>{statusText(ws.status)}</span>
      <div className="hub-access">
        <span><Icon name={ws.mode === 'public' ? 'globe' : 'screen'}/> {ws.mode === 'public' ? '公网' : '局域网'}</span>
        {running && (address ? <button className="hub-url" title={'点击复制 ' + address}
          onClick={() => copy(address, '地址已复制')}>{address}</button> : <small>{ws.mode === 'lan' ? '未检测到局域网地址' : ws.connecting ? '正在连接…' : '公网已断开'}</small>)}
      </div>
      <div className="hub-card-actions">
        {running ? <>
          <button className="hub-btn small guest-link" title="只读访客申请与链接" onClick={() => onModal({ type: 'guests', ws })}>
            访客{ws.guestPending ? <span className="wb-count">{ws.guestPending}</span> : null}
            {ws.guestOnline ? ` · ${ws.guestOnline} 在线` : ''}
          </button>
          <button className="hub-btn small" disabled={myBusy || !address} title="复制成员邀请（地址和口令）"
            onClick={() => copy(inviteText(ws, address), '成员邀请已复制，包含登录口令')}>邀请</button>
          <a className="hub-btn small primary" href={ws.localUrl} target="_blank" rel="noreferrer">进入</a>
        </> : <button className="hub-btn small primary" disabled={myBusy || changing}
          onClick={() => onAction(ws.id, '启动', () => api.start(ws.id))}>{myBusy || changing ? '处理中…' : '启动'}</button>}
        <Menu label={'管理 ' + ws.name} compact>
          <button disabled={myBusy} onClick={() => onModal({ type: 'rename', ws })}><Icon name="doc"/>重命名</button>
          <button disabled={myBusy} onClick={() => onModal({ type: 'logs', ws })}><Icon name="console"/>日志</button>
          <button onClick={() => copy(ws.dir, '目录路径已复制')} title={ws.dir}><Icon name="folder"/>复制目录路径</button>
          {!running && <button onClick={() => onModal({ type: 'guests', ws })}><Icon name="people"/>访客管理</button>}
          <button disabled={myBusy || changing || (running && nextMode === 'public' && retryIn > 0)}
            onClick={() => askSwitchMode(nextMode)}><Icon name="globe"/>
            {ws.mode === 'public' ? '切到局域网' : running && retryIn ? `公网冷却 ${retryIn} 秒` : '切到公网'}</button>
          {running && <button disabled={myBusy} onClick={askStop}><Icon name="minus"/>停止工作台</button>}
          <button className="danger" disabled={myBusy || changing} onClick={() => onModal({ type: 'archive', ws })}>
            <Icon name="folder"/>归档</button>
        </Menu>
      </div>
      {ws.error && <div className="hub-card-error">{ws.error}</div>}
      {ws.connecting && <div className="hub-hint hub-notice" role="status">正在验证临时隧道，原服务仍可使用…</div>}
      {ws.warning && !ws.error && running && !ws.connecting && <div className="hub-notice tunnel-status">
        <span role="status">{ws.warning}</span>
        {!ws.publicUrl && <>
          <button className="hub-btn small" disabled={myBusy || retryIn > 0} onClick={() => askSwitchMode('public')}>
            <Icon name="sync"/>{retryIn ? `${retryIn} 秒后可重试` : '重试公网'}
          </button>
          <button className="hub-btn small" onClick={onConfigure}><Icon name="cloud"/>配置服务器</button>
        </>}
      </div>}
    </article>
  );
});
WorkspaceCard.displayName = 'WorkspaceCard';

/* ============================== 主界面 ============================== */
const POLL_MS = 5000;
const MAX_BACKOFF_MS = 30_000;

export default function App() {
  const [authed, setAuthed] = React.useState<boolean | null>(null);
  const [page, setPage] = React.useState<'workspaces' | 'server'>('workspaces');
  const [state, setState] = React.useState<HubState | null>(null);
  const [modal, setModal] = React.useState<Modal>(null);
  const [busy, setBusy] = React.useState('');
  const [toast, setToast] = React.useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [filter, setFilter] = React.useState('全部');
  const [query, setQuery] = React.useState('');
  const [showArchived, setShowArchived] = React.useState(false);
  const [offline, setOffline] = React.useState(false);
  const [loginNotice, setLoginNotice] = React.useState('');

  const toastTimer = React.useRef<number | null>(null);
  const stateJson = React.useRef('');
  const inFlight = React.useRef(false);
  const failCount = React.useRef(0);

  const notify = React.useCallback((kind: 'ok' | 'err', text: string) => {
    if (toastTimer.current) {
      window.clearTimeout(toastTimer.current);
      toastTimer.current = null;
    }
    setToast({ kind, text });
    toastTimer.current = window.setTimeout(() => {
      toastTimer.current = null;
      setToast(null);
    }, 4000);
  }, []);

  // 卸载时清掉 toast 定时器，避免卸载后 setState
  React.useEffect(() => () => {
    if (toastTimer.current) {
      window.clearTimeout(toastTimer.current);
      toastTimer.current = null;
    }
  }, []);

  /** 只有数据真的变化才 setState；未变化的条目复用旧对象，让 WorkspaceCard 的 memo 真正生效 */
  const applyState = React.useCallback((s: HubState) => {
    const json = JSON.stringify(s);
    if (json === stateJson.current) return;
    stateJson.current = json;
    setState((prev) => {
      if (!prev) return s;
      const merge = (next: Workspace[], old: Workspace[]): Workspace[] => next.map((n) => {
        const o = old.find((x) => x.id === n.id);
        return o && JSON.stringify(o) === JSON.stringify(n) ? o : n;
      });
      return {
        ...s,
        workspaces: merge(s.workspaces || [], prev.workspaces || []),
        archived: merge(s.archived || [], prev.archived || []),
      };
    });
  }, []);

  const refresh = React.useCallback(async (): Promise<boolean> => {
    if (inFlight.current) return true; // 已有请求在飞：本次跳过，不算失败
    inFlight.current = true;
    try {
      const s = await api.state();
      applyState(s);
      setAuthed(true);
      setOffline(false);
      failCount.current = 0;
      return true;
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) {
        setLoginNotice('管理会话已过期，请重新输入口令');
        setAuthed(false);
      } else {
        setOffline(true);
      }
      return false;
    } finally {
      inFlight.current = false;
    }
  }, [applyState]);

  // 首次挂载只探测一次（不再和轮询重复请求）
  React.useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const s = await api.state();
        if (!alive) return;
        applyState(s);
        setAuthed(true);
      } catch (e) {
        if (!alive) return;
        setAuthed(false);
        if (e instanceof ApiError && e.status === 401) setLoginNotice('');
        else setLoginNotice('无法连接管理服务，请确认程序仍在运行后重试');
      }
    })();
    return () => { alive = false; };
  }, [applyState]);

  // 5s 轮询：页面隐藏时暂停，失败指数退避（最长 30s），回到前台立即刷新一次
  React.useEffect(() => {
    if (authed !== true) return undefined;
    let cancelled = false;
    let timer: number | null = null;

    const schedule = (delay: number) => {
      if (cancelled) return;
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(tick, delay);
    };

    const tick = async () => {
      timer = null;
      if (cancelled) return;
      if (document.visibilityState === 'hidden') {
        // 后台标签页不轮询；可见性恢复时由 visibilitychange 立即刷新
        schedule(1000);
        return;
      }
      const ok = await refresh();
      if (cancelled) return;
      if (ok) {
        schedule(POLL_MS);
      } else {
        failCount.current = Math.min(failCount.current + 1, 8);
        schedule(Math.min(MAX_BACKOFF_MS, POLL_MS * 2 ** (failCount.current - 1)));
      }
    };

    const onVisible = () => {
      if (cancelled || document.visibilityState !== 'visible') return;
      failCount.current = 0;
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
      refresh().finally(() => { if (!cancelled) schedule(POLL_MS); });
    };

    schedule(POLL_MS);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [authed, refresh]);

  const configureServer = React.useCallback(() => { setPage('server'); window.scrollTo(0, 0); }, []);
  const closeModal = React.useCallback(() => setModal(null), []);

  const onLogin = React.useCallback(async (code: string) => {
    await api.login(code);
    setLoginNotice('');
    const ok = await refresh();
    if (!ok) throw new Error('登录成功，但读取工作台状态失败，请稍后重试');
  }, [refresh]);

  const onLogout = React.useCallback(async () => {
    try { await api.logout(); } catch { /* ignore */ }
    setAuthed(false);
    setState(null);
    stateJson.current = '';
    setLoginNotice('');
  }, []);

  const runAction = React.useCallback(async (id: string, label: string, fn: () => Promise<any>) => {
    setBusy(id);
    try {
      const r = await fn();
      if (r?.ws?.warning) notify('err', r.ws.warning);
      else if (label === '切换模式' && r?.ws?.status !== 'running') notify('ok', '已保存访问方式，下次启动时生效');
      else notify('ok', `${label}成功`);
      await refresh();
      return r;
    } catch (e) {
      notify('err', e instanceof Error ? e.message : `${label}失败`);
      await refresh();
      return null;
    } finally {
      setBusy('');
    }
  }, [notify, refresh]);

  /** 纳管根目录下已存在但未登记的工作台文件夹（数据目录丢失/换机拷贝后的恢复入口） */
  const adoptExisting = React.useCallback(async () => {
    setBusy('adopt');
    try {
      const r = await api.adopt();
      if (r.count > 0) notify('ok', `已纳管 ${r.count} 个文件夹${r.adopted.length ? `：${r.adopted.map((w) => w.name).join('、')}` : ''}`);
      else notify('ok', '没有发现未登记的工作台文件夹');
      await refresh();
    } catch (e) {
      notify('err', e instanceof Error ? e.message : '纳管失败');
    } finally {
      setBusy('');
    }
  }, [notify, refresh]);

  if (authed === null) {
    return <div className="hub-loading"><span className="spinner" />正在连接工作台管家…</div>;
  }
  if (!authed) return <Login onLogin={onLogin} notice={loginNotice} />;

  const workspaces: Workspace[] = state?.workspaces || [];
  const filtered = workspaces.filter(w => (filter === '全部' || statusText(w.status) === filter)
    && w.name.toLowerCase().includes(query.trim().toLowerCase()));
  const archived: Workspace[] = state?.archived || [];
  const disk = state?.disk || { free: 0, total: 0 };

  return (
    <div className={`hub-root${offline ? ' stale' : ''}`}>
      <header className="hub-top">
        <div className="hub-brand">
          <Mark/>
          <div>
            <b>工作台管理</b>
            <small>v{state?.version || ''}</small>
          </div>
        </div>
        <nav className="hub-nav" role="tablist" aria-label="管理页导航">
          <button
            type="button"
            role="tab"
            aria-selected={page === 'workspaces'}
            className={page === 'workspaces' ? 'on' : ''}
            onClick={() => setPage('workspaces')}
          >工作台</button>
          <button
            type="button"
            role="tab"
            aria-selected={page === 'server'}
            className={page === 'server' ? 'on' : ''}
            onClick={() => setPage('server')}
          >设置</button>
        </nav>
        <div className="hub-top-info">
          <MotionSwitch/>
          <span className="hub-pill" title="工作台根目录">根目录 {state?.root}</span>
          <span className="hub-pill" title="根目录剩余空间">剩余 {fmtBytes(disk.free)}</span>
          <button data-open-root className="hub-btn small" onClick={() => api.openFolder(undefined, 'root').catch(() => notify('err', '打开文件夹失败'))}>
            打开根目录
          </button>
          <button className="hub-btn small" onClick={() => { refresh(); }}>刷新</button>
          <button className="hub-btn small" onClick={onLogout}>退出</button>
        </div>
      </header>

      {offline && (
        <div className="hub-banner" role="alert">
          <span>与管理服务断开，正在重试…（当前显示的是断开前的数据，可能已过期）</span>
          <button className="hub-btn small" onClick={() => { refresh(); }}>重试</button>
        </div>
      )}

      {state?.rootFallback && (
        <div className="hub-banner warn" role="status">
          <span>
            默认根目录不可写，已临时把工作台放在 <code>{state.root}</code>；把程序挪到有写入权限的目录后重启即可恢复默认位置。
          </span>
        </div>
      )}

      <main className="hub-main">
        {page === 'server' ? (
          <ServerConfig notify={notify} workspaces={state?.workspaces ?? []}
            onArchiveSaved={({archiveDir,archiveFree}) => {
              stateJson.current = '';
              setState(prev => prev && { ...prev, archiveDir, archiveFree });
            }} />
        ) : (
          <>
        <div className="hub-section-head orbit-hero">
          <Orbit wide/>
          <h2>我的工作台 <span className="hub-count">{workspaces.filter(w => w.status === 'running').length} 个运行中 · 共 {workspaces.length} 个</span></h2>
          <div className="hub-head-actions">
            <button
              className="hub-btn"
              title="扫描根目录下已有但未登记的工作台文件夹（例如数据目录丢失后恢复）"
              onClick={() => setModal({
                type: 'confirm',
                title: '纳管已有文件夹',
                body: <>将扫描 <code>{state?.root}</code> 下同时包含 <code>workspace.json</code> 和 <code>workspace</code> 子目录的文件夹并加入列表（不会移动或删除任何文件）。确定扫描吗？</>,
                confirmText: '开始扫描',
                onConfirm: () => { adoptExisting(); },
              })}
            >
              纳管已有文件夹
            </button>
            <button className="hub-btn primary" onClick={() => setModal({ type: 'create' })}>＋ 新建工作台</button>
          </div>
        </div>

        {workspaces.length === 0 ? (
          <div className="hub-empty">
            <Icon name="grid" size={36}/>
            <div>还没有工作台</div>
            <div className="hub-hint">新建后会在 <code>{state?.root}</code> 下生成同名文件夹，并启动独立服务。</div>
            <button className="hub-btn primary" onClick={() => setModal({ type: 'create' })}>新建第一个工作台</button>
          </div>
        ) : (
          <>
          <div className="hub-filters">
            <div>{['全部','运行中','已停止'].map(label => (
              <button key={label} aria-pressed={filter === label} onClick={() => setFilter(label)}>{label}</button>
            ))}</div>
            <input type="search" placeholder="搜索工作台" aria-label="搜索工作台" value={query}
              onChange={e => setQuery(e.target.value)}/>
          </div>
          <div className="hub-grid">
            <div className="hub-columns"><span>工作台名称</span><span>状态</span><span>访问方式</span><span>操作</span></div>
            {!filtered.length && <div className="hub-none">没有符合条件的工作台</div>}
            {filtered.map((ws) => (
              <WorkspaceCard
                key={ws.id}
                ws={ws}
                busy={busy === ws.id}
                onAction={runAction}
                onModal={setModal}
                onConfigure={configureServer}
                notify={notify}
              />
            ))}
          </div>
          </>
        )}

        <div className="hub-section-head archived-head">
          <h2>
            <button className="hub-linkbtn" onClick={() => setShowArchived((v) => !v)}>
              {showArchived ? '▾' : '▸'} 已归档 <span className="hub-count">{archived.length}</span>
            </button>
          </h2>
        </div>
        {showArchived && (
          archived.length === 0 ? (
            <div className="hub-hint">暂无归档。归档的工作台会压缩到 {state?.archiveDir}。</div>
          ) : (
            <div className="hub-archive-list">
              {archived.map((ws) => (
                <div className="hub-archive-row" key={ws.id}>
                  <div>
                    <b>{ws.name}</b>
                    <div className="hub-hint">{ws.archivedAt ? new Date(ws.archivedAt).toLocaleString() : ''}</div>
                    {ws.archiveZip && <code>{ws.archiveZip}</code>}
                  </div>
                  <div className="hub-archive-actions">
                    <button className="hub-btn small" onClick={() => setModal({
                      type: 'confirm',
                      title: '移除归档记录',
                      body: <>确定从列表移除「{ws.name}」的归档记录吗？只移除记录，已归档的压缩包不会被删除。</>,
                      confirmText: '确认移除',
                      danger: true,
                      onConfirm: () => { runAction(ws.id, '移除记录', () => api.forget(ws.id)); },
                    })}>移除记录</button>
                  </div>
                </div>
              ))}
            </div>
          )
        )}

        <footer className="hub-foot">
          管理页仅本机可访问 · 每个工作台是独立进程与独立数据目录 · 关闭程序会停止所有工作台
        </footer>
          </>
        )}
      </main>

      {modal?.type === 'create' && (
        <CreateModal
          root={state?.root || 'D:\\Projects\\工作台\\工作区'}
          competitionRoot={state?.competitionRoot}
          onClose={closeModal}
          notify={notify}
          onCreated={(ws) => {
            closeModal();
            refresh();
            if (ws.localUrl) window.open(ws.localUrl, '_blank');
          }}
        />
      )}
      {modal?.type === 'rename' && (
        <RenameModal ws={modal.ws} onClose={closeModal} onDone={() => { closeModal(); refresh(); }} notify={notify} />
      )}
      {modal?.type === 'archive' && (
        <ArchiveModal
          ws={modal.ws}
          archiveDir={state?.archiveDir || ''}
          onClose={closeModal}
          onDone={() => { closeModal(); refresh(); }}
          notify={notify}
        />
      )}
      {modal?.type === 'logs' && <LogsModal ws={modal.ws} onClose={closeModal} />}
      {modal?.type === 'guests' && (
        <GuestModal ws={modal.ws} onClose={closeModal} notify={notify} />
      )}
      {modal?.type === 'confirm' && <ConfirmModal req={modal} onClose={closeModal} />}

      {toast && <div className={`hub-toast ${toast.kind}`} role="status" aria-live="polite">{toast.text}</div>}
    </div>
  );
}
