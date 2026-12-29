import { ChatOrbit } from './components/ChatOrbit';
import { MotionSwitch } from './components/MotionSwitch';
import React, { useCallback, useEffect, useState } from 'react';
import type { editor } from 'monaco-editor/esm/vs/editor/editor.api';
import { Icon, Mark, Menu, type Glyph } from './components/Icon';
import Login from './components/Login';
import FileTree, { type DirNode, type FileMeta, type TreeGroup } from './components/FileTree';
import Runner from './components/Runner';
import Chat from './components/Chat';
import Kanban from './components/Kanban';
import Timer from './components/Timer';
import Paste from './components/Paste';
import Share from './components/Share';
import Members from './components/Members';
import Network from './components/Network';
import Audit from './components/Audit';
import Git from './components/Git';
import GuestApply from './components/GuestApply';
import { biz } from './lib/ws';
import { fetchServerInfo, normalizeNetInfo, ServerInfo } from './lib/net';
import { gitApi, normStatus, GIT_STATUS_EVENT } from './lib/git';
import { fmtBytes } from './lib/util';
import {
  apiOr, clearGuestSession, clearSession, getGuestSession,
  getSession, isGuestPath, logout, MW_SESSION_EXPIRED, normUser, setSession,
  withAuthQuery, type LoginResult,
} from './lib/session';

// 编辑器（Monaco + Yjs）动态加载：首屏 entry 不再包含 Monaco
const Editor = React.lazy(() => import('./components/Editor'));
// 文档区（Tiptap + mammoth）动态加载：首屏 entry 不含富文本栈
const Docs = React.lazy(() => import('./components/Docs'));

/** 登录成功后空闲时预取编辑器 chunk（失败不影响后续按需加载） */
function prefetchEditor(): void {
  import('./components/Editor').catch(() => { /* 预取失败可忽略 */ });
}

export interface UserLite {
  name: string; color: string; role?: string;
  guest?: boolean; guestName?: string; guestId?: string;
}
export type View = 'editor' | 'docs' | 'git' | 'run' | 'chat' | 'kanban' | 'timer' | 'paste' | 'share' | 'network' | 'members' | 'audit';

const primary = [
  ['editor', '代码', 'code'], ['docs', '文档', 'doc'], ['kanban', '看板', 'board'], ['share', '共享文件', 'folder'],
] as const;
const tools = [
  ['git', '版本管理', 'git'], ['run', '运行记录', 'console'], ['timer', '计时', 'clock'],
  ['paste', '剪贴板', 'doc'], ['network', '接入', 'globe'], ['members', '队员', 'people'], ['audit', '审计', 'lock'],
] as const;

function useNarrow(query: string) {
  const [matches, setMatches] = useState(() => matchMedia(query).matches);
  useEffect(() => {
    const media = matchMedia(query);
    const update = () => setMatches(media.matches);
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, [query]);
  return matches;
}

const AUTH_FAIL = /口令|拒绝|过期|移出|会话|访客/;
const GUEST_VIEWS = new Set<View>(['editor', 'docs', 'run', 'chat', 'kanban', 'timer', 'paste', 'share']);

export default function App() {
  const guestMode = isGuestPath();
  const [booting, setBooting] = useState(true);
  const [guestChecking, setGuestChecking] = useState(guestMode);
  const [guestNotice, setGuestNotice] = useState('');
  const [user, setUser] = useState<UserLite | null>(null);
  const [view, setView] = useState<View>('editor');
  const [tree, setTree] = useState<TreeGroup[]>([]);
  const [rel, setRel] = useState<string>('');
  const [loginMsg, setLoginMsg] = useState('');
  const phone = useNarrow('(max-width: 760px)');
  const overlayChat = useNarrow('(max-width: 970px)');
  const compact = useNarrow('(max-width: 550px)');
  const [sideOpen, setSideOpen] = useState(!phone);
  const [chatOpen, setChatOpen] = useState(!overlayChat);
  const [focus, setFocus] = useState(false);
  const [tabs, setTabs] = useState<string[]>([]);
  const [runView, setRunView] = useState<'output' | 'history' | 'closed'>('output');
  const [runId, setRunId] = useState('');
  const [large, setLarge] = useState(false);
  const [docsLoaded, setDocsLoaded] = useState(false);
  const activeTab = React.useRef<HTMLButtonElement>(null);
  // 标签仅保存光标和滚动位置。离线有未发送改动时继续保留房间，直到恢复同步。
  const positions = React.useRef(new Map<string, editor.ICodeEditorViewState>());
  const pending = React.useRef(new Set<string>());
  const trackPending = useCallback((path: string, waiting: boolean) => {
    if (waiting) pending.current.add(path);
    else if (pending.current.delete(path)) force();
  }, []);
  useEffect(() => { setSideOpen(!phone); }, [phone]);
  useEffect(() => { setChatOpen(!overlayChat); }, [overlayChat]);
  useEffect(() => {
    if (!user) {
      setTabs([]); setTree([]); setRel(''); setView('editor');
      setRunView('output'); setRunId(''); setDocsLoaded(false);
      setLarge(false); setFocus(false);
      pending.current.clear();
      positions.current.clear();
    }
  }, [user]);
  useEffect(() => {
    if (!rel) return;
    setTabs(old => old.includes(rel) ? old : [...old, rel]);
    if (view === 'editor') activeTab.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [rel, view]);
  useEffect(() => {
    function dismiss(e: KeyboardEvent) {
      if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing) return;
      if (overlayChat && chatOpen) setChatOpen(false);
      else if (phone && sideOpen) setSideOpen(false);
      else setFocus(false);
    }
    window.addEventListener('keydown', dismiss);
    return () => window.removeEventListener('keydown', dismiss);
  }, [phone, sideOpen, overlayChat, chatOpen]);
  useEffect(() => {
    if (!tabs.length) { positions.current.clear(); return; }
    const open = new Set(tabs);
    for (const key of positions.current.keys()) if (!open.has(key)) positions.current.delete(key);
  }, [tabs]);
  const [info, setInfo] = useState<ServerInfo | null>(null);
  const [features, setFeatures] = useState<string[]>([]);
  const [gitTotal, setGitTotal] = useState(0);
  const [treeErr, setTreeErr] = useState('');
  /** 启动超过 3s 时先展示登录页，并提示会话仍在后台校验 */
  const [verifying, setVerifying] = useState(false);
  const [, force] = React.useReducer((x) => x + 1, 0);
  const meRole = biz.state.me?.role;
  const gitVersion = biz.state.gitVersion;
  // 契约 §11.7：服务端未提供 audit 能力时不显示「审计」导航
  const auditEnabled = features.includes('audit');

  // ---------- 服务器公开信息（公网/局域网判定；失败只降级，不影响使用） ----------
  useEffect(() => {
    let alive = true;
    const tick = () => {
      fetchServerInfo().then((i) => {
        if (!alive) return;
        setInfo(i);
        if (i.features.length) setFeatures((prev) => Array.from(new Set([...prev, ...i.features])));
      });
    };
    tick();
    const id = setInterval(tick, 120_000);
    return () => { alive = false; clearInterval(id); };
  }, []);

  // ---------- biz 订阅：只关心壳层相关事件（连接/成员/角色/会话/版本），不跟 run:out ----------
  useEffect(() => biz.subscribe(() => {
    const s = biz.state;
    if (s.kicked) {
      s.kicked = false;
      if (isGuestPath()) {
        clearGuestSession();
        setUser(null);
        setGuestNotice('访客资格已失效，请重新申请。');
      } else {
        clearSession(true);
        setUser(null);
        setLoginMsg('你已被移出队伍，如需继续请重新登录');
      }
    }
    if (s.sessionExpired) {
      s.sessionExpired = false;
      const reason = s.expireReason;
      s.expireReason = '';
      if (isGuestPath()) {
        clearGuestSession();
        setUser(null);
        setGuestNotice(reason === 'revoked' || reason === 'guest-revoked'
          ? '访客资格已被撤销，请重新申请。'
          : '访客会话已失效，请重新申请。');
      } else {
        clearSession();
        setUser(null);
        setLoginMsg(reason === 'revoked'
          ? '账号已被移出，请联系队长'
          : '登录已过期，请重新登录');
      }
    }
    force();
  }, ['conn', 'session', 'me', 'users', 'git']), []);

  // ---------- 会话失效事件（任意 API 401 / WS 4001/4002） ----------
  useEffect(() => {
    const onExpired = (ev: Event) => {
      const reason = (ev as CustomEvent)?.detail?.reason;
      biz.disconnect();
      if (isGuestPath()) {
        clearGuestSession();
        setUser(null);
        setGuestNotice(reason === 'guest-revoked' || reason === 'revoked'
          ? '访客资格已被撤销，请重新申请。'
          : '访客会话已失效，请重新申请。');
        return;
      }
      setUser(null);
      setLoginMsg(reason === 'revoked'
        ? '账号已被移出，请联系队长'
        : '会话已失效，请重新登录');
    };
    window.addEventListener(MW_SESSION_EXPIRED, onExpired as EventListener);
    return () => window.removeEventListener(MW_SESSION_EXPIRED, onExpired as EventListener);
  }, []);

  // ---------- P0：运行策略（net/info 顶层 runPolicy/runTimeoutMs） ----------
  useEffect(() => {
    if (!user || guestMode) return;
    let alive = true;
    apiOr<any>('/api/net/info', { timeoutMs: 8000 })
      .then((r) => {
        if (!alive || !r.ok || !r.data) return;
        const ni = normalizeNetInfo(r.data);
        biz.setRunPolicy(ni.run.policy, ni.run.timeoutMs);
        if (ni.features.length) setFeatures((prev) => Array.from(new Set([...prev, ...ni.features])));
      })
      .catch(() => { /* 旧服务端：保持默认 all */ });
    return () => { alive = false; };
  }, [user, guestMode]);

  // 审计页仅队长可见（且服务端具备 audit 能力）：角色变化/直接访问时回退到编辑器
  useEffect(() => {
    if (view === 'audit' && (meRole !== 'owner' || !auditEnabled)) setView('editor');
  }, [view, meRole, auditEnabled]);

  // 访客只允许 8 个只读页面
  useEffect(() => {
    if (guestMode && !GUEST_VIEWS.has(view)) setView('editor');
  }, [view, guestMode]);

  // ---------- 启动时恢复会话（token → /api/session 校验；旧服务端 → legacy 口令） ----------
  // 最多阻塞 3s：超时先渲染登录页并提示「会话校验中…」，后台校验成功后再自动进入工作台
  useEffect(() => {
    if (isGuestPath()) return undefined;
    let alive = true;
    const s = getSession();
    if (!s) {
      setBooting(false);
      return undefined;
    }

    const slow = window.setTimeout(() => {
      if (!alive) return;
      setBooting(false);
      setVerifying(true);
    }, 3000);

    const finish = () => {
      window.clearTimeout(slow);
      if (!alive) return;
      setBooting(false);
      setVerifying(false);
    };

    (async () => {
      if (s.mode === 'token') {
        const r = await apiOr<any>('/api/session', { timeoutMs: 8000 });
        if (!alive) return;
        // 期间用户已用新票据手动登录：放弃旧会话的校验结果（会话被清空则继续走下面的 401 处理）
        const cur = getSession();
        if (cur && cur.token !== s.token) { finish(); return; }
        if (r.ok && r.data?.ok !== false) {
          const u = normUser(r.data?.user || s.user);
          setSession({ token: s.token, user: u, expiresAt: s.expiresAt });
          setUser({ name: u.name, color: u.color, role: u.role });
          connectBiz({ token: s.token, code: '', nick: u.name });
        } else if (!r.ok && r.status === 401) {
          clearSession();
          setLoginMsg('登录已过期，请重新登录');
        } else if (r.ok) {
          // 服务端明确返回 ok:false：票据不可用
          clearSession();
          setLoginMsg('登录状态已失效，请重新登录');
        } else {
          // 网络异常：先用本地缓存会话进入工作台，交给 WS 自动重连
          setUser({ name: s.user.name, color: s.user.color, role: s.user.role });
          connectBiz({ token: s.token, code: '', nick: s.user.name });
        }
      } else {
        setUser({ name: s.user.name, color: s.user.color, role: s.user.role });
        connectBiz({ token: '', code: s.code, nick: s.user.name });
      }
      finish();
    })();
    return () => {
      alive = false;
      window.clearTimeout(slow);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ---------- 访客入口：恢复访客会话（独立存储，不影响成员会话） ----------
  useEffect(() => {
    if (!guestMode) return undefined;
    let alive = true;
    const g = getGuestSession();
    if (!g) {
      setGuestChecking(false);
      setBooting(false);
      return undefined;
    }
    (async () => {
      const r = await apiOr<any>('/api/guest/me', { timeoutMs: 8000 });
      if (!alive) return;
      if (r.ok && r.data?.ok) {
        const gn = String(r.data.name || g.name || '访客');
        const u: UserLite = {
          name: `访客·${gn}`, color: '#7f8c8d', role: 'guest',
          guest: true, guestName: gn, guestId: g.rid,
        };
        setUser(u);
        setGuestChecking(false);
        setBooting(false);
        connectBiz({ token: g.token, code: '', nick: u.name });
      } else {
        clearGuestSession();
        setGuestNotice('访客会话已失效，请重新申请。');
        setGuestChecking(false);
        setBooting(false);
      }
    })();
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [guestMode]);

  // ---------- 登录后空闲预取编辑器 chunk（Monaco 只在需要时才下载） ----------
  useEffect(() => {
    if (!user) return undefined;
    let cancelled = false;
    const run = () => { if (!cancelled) prefetchEditor(); };
    const w = window as any;
    let idleId: number | undefined;
    let timer: number | undefined;
    if (typeof w.requestIdleCallback === 'function') {
      idleId = w.requestIdleCallback(run, { timeout: 3000 });
    } else {
      timer = window.setTimeout(run, 1200);
    }
    return () => {
      cancelled = true;
      if (idleId !== undefined && typeof w.cancelIdleCallback === 'function') w.cancelIdleCallback(idleId);
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [user]);

  function connectBiz(auth: { token: string; code: string; nick: string }) {
    biz.connect(auth, auth.nick).catch((e: any) => {
      const msg = String(e?.message || '连接失败');
      if (AUTH_FAIL.test(msg)) {
        setUser(null);
        setLoginMsg(msg);
      }
      // 网络类失败：保留工作台，顶部横幅提示 + 后台自动重连
    });
  }

  const refreshTree = useCallback(async (select?: string) => {
    const r = await apiOr<{ ok: boolean; tree: TreeGroup[] }>('/api/tree', { timeoutMs: 15_000 });
    if (!r.ok || !r.data?.ok) {
      // 失败保留现有树，并把错误交给界面：空目录提示只在「请求成功且确实为空」时出现
      setTreeErr(r.ok ? '服务端返回异常' : (r.msg || '网络错误'));
      return;
    }
    setTreeErr('');
    const list = r.data.tree || [];
    setTree(list);
    if (select) { setRel(select); return; }
    setRel((prev) => prev || firstFile(list));
  }, []);

  useEffect(() => {
    if (user) refreshTree().catch(() => {});
  }, [user, refreshTree]);

  // ---------- 版本页徽标：status.changes.total（30s 轮询 + WS git:changed 立即刷新） ----------
  useEffect(() => {
    if (!user || guestMode) return;
    let alive = true;
    const tick = async () => {
      const r = await gitApi.status();
      if (!alive || !r.ok) return;
      setGitTotal(normStatus(r.data).changes.total);
    };
    tick();
    const id = setInterval(tick, 30_000);
    return () => { alive = false; clearInterval(id); };
  }, [user, gitVersion, guestMode]);

  // ---------- 版本页刷新后立即同步徽标（同源 status，避免等下一轮轮询） ----------
  useEffect(() => {
    const onGitStatus = (ev: Event) => {
      const total = Number((ev as CustomEvent)?.detail?.total);
      if (Number.isFinite(total) && total >= 0) setGitTotal(Math.round(total));
    };
    window.addEventListener(GIT_STATUS_EVENT, onGitStatus as EventListener);
    return () => window.removeEventListener(GIT_STATUS_EVENT, onGitStatus as EventListener);
  }, []);

  const onLogin = async (r: LoginResult) => {
    const s = setSession({ token: r.token, user: normUser(r.user), expiresAt: r.expiresAt, code: r.code });
    setLoginMsg('');
    setVerifying(false);
    setBooting(false);
    setUser({ name: s.user.name, color: s.user.color, role: s.user.role });
    try {
      await biz.connect({ token: s.token, code: s.code, nick: s.user.name }, s.user.name);
    } catch (e: any) {
      const msg = String(e?.message || '连接失败');
      if (AUTH_FAIL.test(msg)) {
        clearSession();
        setUser(null);
        throw e;
      }
      // 服务端暂时不可达：保留工作台与本地会话，等待自动重连
    }
  };

  const onGuestEnter = useCallback(async (g: { token: string; rid: string; name: string }) => {
    setGuestNotice('');
    setBooting(false);
    setGuestChecking(false);
    setView('editor');
    const u: UserLite = {
      name: `访客·${g.name}`, color: '#7f8c8d', role: 'guest',
      guest: true, guestName: g.name, guestId: g.rid,
    };
    setUser(u);
    try {
      await biz.connect({ token: g.token, code: '', nick: u.name }, u.name);
    } catch (e: any) {
      const msg = String(e?.message || '连接失败');
      if (AUTH_FAIL.test(msg)) {
        clearGuestSession();
        setUser(null);
        setGuestNotice(msg);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const onLogout = async () => {
    if (pending.current.size && !window.confirm('有文件尚未完成同步，退出可能丢失本地改动。仍要退出吗？')) return;
    if (isGuestPath()) {
      if (!window.confirm('退出访客模式？（不会影响你的成员登录）')) return;
      biz.disconnect();
      clearGuestSession();
      setUser(null);
      setTree([]);
      setRel('');
      setView('editor');
      setSideOpen(false);
      setGuestNotice('已退出访客模式。');
      return;
    }
    if (!pending.current.size && !window.confirm('确认退出登录？')) return;
    biz.disconnect();
    await logout();
    setUser(null);
    setTree([]);
    setRel('');
    setView('editor');
    setSideOpen(false);
    setLoginMsg('已退出登录');
  };

  // ---------- 启动中 ----------
  if (booting || (guestMode && guestChecking)) {
    return (
      <div className="mw-root plain">
        <div className="boot-splash">
          <div className="boot-logo">工作台</div>
          <div className="dim">正在恢复会话…</div>
        </div>
      </div>
    );
  }

  // ---------- 未登录 ----------
  if (!user) {
    if (guestMode) {
      return (
        <div className="mw-root plain">
          <GuestApply notice={guestNotice} onEnter={(g) => { void onGuestEnter(g); }} />
        </div>
      );
    }
    return (
      <div className="mw-root plain">
        <Login onLogin={onLogin} notice={loginMsg} hint={verifying ? '会话校验中…' : ''} />
      </div>
    );
  }

  const s = biz.state;
  const isOwner = s.me?.role === 'owner';
  const main = primary.slice(0, compact ? 2 : phone ? 3 : 4);
  const secondary = [...primary.slice(main.length), ...tools].filter(([key]) => guestMode
    ? GUEST_VIEWS.has(key) : key !== 'audit' || (isOwner && auditEnabled));
  const title = s.server?.workspaceName || '工作台';
  const paths = rel && !tabs.includes(rel) ? [...tabs, rel] : tabs;
  const showTree = view === 'editor' && sideOpen && !focus;
  const showChat = chatOpen && !focus;
  const closeTab = (path: string) => {
    if (pending.current.has(path) && !window.confirm('当前文件尚未完成同步，关闭可能丢失本地改动。仍要关闭吗？')) return;
    const next = paths.filter(p => p !== path);
    setTabs(next);
    positions.current.delete(path);
    if (path === rel) setRel(next[Math.max(0, paths.indexOf(path) - 1)] || '');
  };
  const choose = (key: View) => {
    if (key === 'run') { setRunView('history'); setFocus(false); }
    if (key === 'docs') setDocsLoaded(true);
    setView(key === 'run' ? 'editor' : key);
    if (phone) setSideOpen(false);
    if (overlayChat) setChatOpen(false);
  };
  const openFile = (path: string) => {
    setRel(path);
    choose('editor');
  };
  const showFiles = () => {
    setFocus(false); setSideOpen(true);
    if (overlayChat) setChatOpen(false);
  };
  const navButton = ([key, label, glyph]: readonly [View, string, Glyph]) => (
    <button key={key} className={view === key ? 'selected' : ''} onClick={() => choose(key)}
      aria-current={view === key ? 'page' : undefined}>
      <Icon name={glyph}/>{label}
      {key === 'git' && gitTotal > 0 && <span className="wb-count">{gitTotal}</span>}
    </button>
  );
  // 顶栏徽标语义：仅展示“当前活跃连接”的在线成员（历史登录成员不再混入）
  const onlineNames = s.users.filter((u) => u.online).map((u) => u.name);
  const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
  const insecureWan = info?.mode === 'wan' && !info.degraded && location.protocol !== 'https:';

  let banner: { kind: 'info' | 'warn' | 'err'; text: string; retry?: boolean } | null = null;
  if (offline) {
    banner = { kind: 'err', text: guestMode ? '网络已断开，正在等待恢复…' : '网络已断开：编辑内容暂存本地，网络恢复后会自动重连并同步' };
  } else if (!s.connected) {
    banner = s.connecting && s.reconnectAttempt === 0
      ? { kind: 'info', text: guestMode ? '正在连接协作服务器…' : '正在连接协作服务器…' }
      : {
          kind: 'warn',
          text: guestMode
            ? `与服务器连接中断，正在自动重连${s.reconnectAttempt ? `（第 ${s.reconnectAttempt} 次）` : ''}`
            : `与服务器连接中断，正在自动重连${s.reconnectAttempt ? `（第 ${s.reconnectAttempt} 次）` : ''}，期间编辑内容会暂存本地`,
          retry: true,
        };
  } else if (insecureWan) {
    banner = { kind: 'warn', text: '当前使用 HTTP 明文访问；公网协作建议改用 HTTPS 隧道地址，避免口令与内容被窃听' };
  }

  return (
    <div className="wb" data-focus={focus} data-view={view}>
      <header className="wb-top">
        <div className="wb-brand" title={title}><Mark/><b>{title}</b></div>
        <nav aria-label="主要功能">
          {main.map(navButton)}
          <Menu label={secondary.find(([k]) => k === view)?.[1] || '更多'} selected={secondary.some(([k]) => k === view)}>
            {secondary.map(navButton)}
            {phone && <MotionSwitch compact/>}
            <button onClick={onLogout}><Icon name="exit"/>{guestMode ? '退出访客' : '退出登录'}</button>
          </Menu>
        </nav>
        <div className="spacer"/>
        {!guestMode && !phone && (
          <button className="wb-people" title={onlineNames.length ? '在线 ' + onlineNames.join('、') : '暂无在线队员'} aria-label="查看在线队员" onClick={() => choose('members')}>
            {onlineNames.length === 0 && <Icon name="people"/>}
            {s.users.filter(u => u.online).slice(0, 4).map(u =>
              <span key={u.name} style={{ background: u.color }}>{Array.from(u.name)[0]}</span>)}
            {onlineNames.length > 4 && <small>+{onlineNames.length - 4}</small>}
          </button>
        )}
        {!phone && <MotionSwitch/>}
        <button className={'wb-chat-btn' + (showChat ? ' on' : '')} aria-label="团队聊天"
          aria-expanded={showChat} onClick={() => {
            setFocus(false); setChatOpen(!showChat);
            if (phone) setSideOpen(false);
          }}><Icon name="chat"/>{!compact && '聊天'}</button>
        {!phone && <button className="wb-icon" title={focus ? '退出专注模式' : '专注模式'} aria-pressed={focus}
          onClick={() => setFocus(!focus)}><Icon name="expand"/></button>}
      </header>
      {banner && <div className={`mw-banner ${banner.kind}`} role="status">
        <span className="banner-text">{banner.text}</span>
        {banner.retry && <button className="mini" onClick={() => biz.reconnectNow()}>立即重连</button>}
      </div>}
      <div className="wb-layout">
        {((showChat && overlayChat) || (showTree && phone)) &&
          <button className="wb-curtain" aria-label="关闭侧栏" onClick={() => {
            if (phone) setSideOpen(false);
            if (overlayChat) setChatOpen(false);
          }}/>}
        <aside className="wb-tree" hidden={!showTree}>
          <FileTree tree={tree} current={rel} readOnly={guestMode} onSelect={openFile}
            onHide={() => setSideOpen(false)} refreshTree={refreshTree}/>
          {!guestMode && <button className="wb-git" onClick={() => choose('git')}>
            <Icon name="git"/>版本管理<div className="spacer"/>
            {gitTotal > 0 && <span className="wb-count">{gitTotal}</span>}
          </button>}
        </aside>
        <main className="wb-main">
          <section className="wb-code" hidden={view !== 'editor'}>
            <div className="wb-tabs">
              {!showTree && <button className="wb-icon" title="项目文件" onClick={showFiles}><Icon name="panel"/></button>}
              <div className="wb-files">
                {paths.map(path => (
                  <div key={path} className={'wb-tab' + (path === rel ? ' current' : '')}>
                    <button title={path} onClick={() => openFile(path)} ref={path === rel ? activeTab : null}
                      aria-pressed={path === rel}><Icon name={path.startsWith('code/') ? 'code' : 'lock'} size={15}/>
                      <span>{paths.some(p => p !== path && p.split('/').pop() === path.split('/').pop()) ? path : path.split('/').pop()}</span>
                    </button>
                    <button className="wb-icon" title={'关闭 ' + path} onClick={() => closeTab(path)}><Icon name="close" size={13}/></button>
                  </div>
                ))}
              </div>
              {!paths.length && <span className="dim small">项目文件</span>}
            </div>
            <div className="wb-editors">
              {paths.map(path => {
                if (path !== rel && !pending.current.has(path)) return null;
                const file = findFile(tree, path);
                const plain = !path.startsWith('code/');
                return <div className="wb-editor" key={path} hidden={path !== rel}>
                  {!file ? <TreeError msg={treeErr || '未找到文件，请刷新文件树'} onRetry={() => { void refreshTree(); }}/> :
                    file.size > 2 * 1024 * 1024 ? <OversizeFile file={file}/> :
                    <React.Suspense fallback={<EditorLoading/>}>
                      <Editor positions={positions.current} rel={path} user={user} active={view === 'editor' && path === rel}
                        readOnly={guestMode || plain} plainReadOnly={plain}
                        onPending={trackPending} onGoRun={id => {
                          setRunId(id); setFocus(false); setRunView('output'); setLarge(false);
                        }}/>
                    </React.Suspense>}
                </div>;
              })}
              {!paths.length && (treeErr ? <TreeError msg={treeErr} onRetry={() => { void refreshTree(); }}/> :
                <EmptyHint readOnly={guestMode} onNew={showFiles}/>)}
            </div>
            {!focus && <div className={'wb-run ' + (runView === 'closed' ? 'closed' : large ? 'large' : '')}>
              <div className="wb-runbar">
                <button className={runView === 'output' ? 'selected' : ''} onClick={() => setRunView('output')}>
                  <Icon name="console"/>运行输出</button>
                <button className={runView === 'history' ? 'selected' : ''} onClick={() => setRunView('history')}>历史记录</button>
                <div className="spacer"/>
                {runView !== 'closed' && <button className="wb-icon" title={large ? '恢复高度' : '放大面板'} onClick={() => setLarge(!large)}>
                  <Icon name={large ? 'minus' : 'expand'} size={15}/></button>}
                <button className="wb-icon" title={runView === 'closed' ? '展开输出' : '收起输出'}
                  onClick={() => setRunView(runView === 'closed' ? 'output' : 'closed')}>
                  <Icon name={runView === 'closed' ? 'up' : 'down'}/></button>
              </div>
              {runView !== 'closed' && <Runner readOnly={guestMode} history={runView === 'history'} active={runId}
                onOpen={(path,id) => {
                  setRunId(id); setRunView('output'); setLarge(false); openFile(path);
                  if (!findFile(tree, path)) void refreshTree();
                }}/>}
            </div>}
          </section>
          {docsLoaded && <section className="wb-docs" hidden={view !== 'docs'}>
            <React.Suspense fallback={<DocsLoading/>}>
              <Docs user={{ ...user, role: meRole || user.role }} readOnly={guestMode}/>
            </React.Suspense>
          </section>}
          {!guestMode && view === 'git' && <Git/>}
          {view === 'kanban' && <Kanban readOnly={guestMode}/>}
          {view === 'timer' && <Timer readOnly={guestMode}/>}
          {view === 'paste' && <Paste readOnly={guestMode}/>}
          {view === 'share' && <Share readOnly={guestMode}/>}
          {!guestMode && view === 'network' && <Network onLogout={onLogout}/>}
          {!guestMode && view === 'members' && <Members/>}
          {!guestMode && view === 'audit' && isOwner && auditEnabled && <Audit/>}
        </main>
        <aside className="wb-chat" hidden={!showChat}>
          <ChatOrbit visible={showChat}/>
          <div className="wb-head"><Icon name="chat"/><b>团队聊天</b><div className="spacer"/>
            <button className="wb-icon" title="关闭聊天" onClick={() => setChatOpen(false)}><Icon name="close"/></button>
          </div>
          <Chat readOnly={guestMode} visible={showChat}/>
        </aside>
      </div>
      <footer className="wb-status">
        <span title={info?.publicUrl || location.host}><span className={'dot' + (s.connected ? ' ok' : '')}/>
          {!s.connected ? '连接中' : info?.degraded || !info ? '已连接' : info.mode === 'wan' ? '公网' : '局域网'}
        </span>
        <span title={onlineNames.join('、')}>{onlineNames.length} 人在线</span>
        {s.me?.invisible && <span className="wb-invisible" title="本次登录不显示在线状态，退出后可重新选择"><Icon name="hidden" size={14}/>隐身</span>}
        {!phone && <span>{location.host}{s.rtt > 0 && ` · ${s.rtt} ms`}</span>}
        <div className="spacer"/>
        <b>{guestMode ? '访客（只读）' : isOwner ? '队长' : '队员'} · {user.guestName || user.name}</b>
        {!phone && <button className="wb-icon" onClick={onLogout} title="退出登录"><Icon name="exit" size={14}/></button>}
      </footer>
    </div>
  );
}

function EmptyHint({ onNew, readOnly }: { onNew: () => void; readOnly?: boolean }) {
  return (
    <div className="mw-empty">
      <p>{readOnly ? '请选择文件查看。' : '选择文件开始编辑，也可点击文件区的 ＋ 新建。'}</p>
      <button className="small-btn" onClick={onNew}>项目文件</button>
    </div>
  );
}

/** 编辑器 chunk 加载中的占位（与空状态同样的居中样式） */
function EditorLoading() {
  return (
    <div className="mw-empty">
      <p className="dim">正在加载编辑器…</p>
    </div>
  );
}

/** 文档区 chunk 加载中的占位（Tiptap / mammoth 均为独立 chunk） */
function DocsLoading() {
  return (
    <div className="mw-empty">
      <p className="dim">正在加载文档区…</p>
    </div>
  );
}

/** 超大文本文件（>2MB）：与 GET /api/file 的 413 文案一致，改为提示下载 */
function OversizeFile({ file }: { file: FileMeta }) {
  return (
    <div className="mw-empty">
      <p className="err">文件超过 2MB，暂不支持在线查看/编辑，请下载后本地处理</p>
      <p className="dim small">{file.rel} · {fmtBytes(file.size)}</p>
      <a
        className="small-btn"
        href={withAuthQuery('/api/material', { rel: file.rel })}
        download={file.name}
      >下载文件</a>
    </div>
  );
}

/** 文件树请求失败：给出原因与重试，不再误显示「工作区暂无文件」 */
function TreeError({ msg, onRetry }: { msg: string; onRetry: () => void }) {
  return (
    <div className="mw-empty">
      <p className="err">文件树加载失败：{msg}</p>
      <button onClick={onRetry}>重试</button>
    </div>
  );
}

/** 在（多级）文件树里按 rel 找文件节点 */
function findInGroup(g: TreeGroup, rel: string): FileMeta | undefined {
  for (const f of g.files) if (f.rel === rel) return f;
  const stack: DirNode[] = [...g.dirs];
  while (stack.length) {
    const d = stack.pop() as DirNode;
    for (const f of d.children.files) if (f.rel === rel) return f;
    for (const sub of d.children.dirs) stack.push(sub);
  }
  return undefined;
}

export function findFile(tree: TreeGroup[], rel: string): FileMeta | undefined {
  if (!rel) return undefined;
  for (const g of tree) {
    const f = findInGroup(g, rel);
    if (f) return f;
  }
  return undefined;
}

/** 默认选中第一个可写组（code/）里的第一个文本文件（广度优先，顶层优先） */
export function firstFile(tree: TreeGroup[]): string {
  const group = tree.find((t) => t.dir === 'code') || tree.find((t) => t.writable);
  if (!group) return '';
  if (group.files.length) return group.files[0].rel;
  const stack: DirNode[] = [...group.dirs];
  while (stack.length) {
    const d = stack.shift() as DirNode;
    if (d.children.files.length) return d.children.files[0].rel;
    for (const sub of d.children.dirs) stack.push(sub);
  }
  return '';
}
