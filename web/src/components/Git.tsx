/**
 * Git.tsx —— 版本页（specs/001-graphical-git T009/T012~T015/T022）
 *
 * 结构：三栏（改动列表 / 差异 / 历史），<900px 用 Segmented 在改动/历史间切换、差异全屏。
 * 状态机：loading / no-git / not-init / ready（含空态与脏态）/ error + busy（操作进行中）。
 * 交互：勾选与全选、差异加载、提交（说明 1~200 字）、立即快照、历史分页与详情、
 *      owner 恢复单文件 / 撤销提交（二次确认，默认焦点在“取消”）、导出 zip。
 * 实时：订阅 WS git:changed（由 lib/ws.ts 自增 gitVersion），300ms 防抖后刷新。
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import DiffView from './DiffView';
import { biz } from '../lib/ws';
import {
  fetchExportZip, fmtGitTime, GIT_STATUS_LABEL, GIT_STATUS_LETTER, GIT_WARNING_MSG, gitApi, nextSnapText,
  normChanges, normCheck, normCommitDetail, normDiff, normLog, normSnapshots, normStatus, notifyGitStatus,
  sha7, shortMsg, snapLabel, validateTagName,
  type GitChange, type GitChangeStatus, type GitCheck, type GitCommit, type GitCommitDetail,
  type GitCommitFile, type GitDiff, type GitSnapshot, type GitStatus,
} from '../lib/git';

type PageState = 'loading' | 'no-git' | 'not-init' | 'ready' | 'error';
type Filter = 'all' | GitChangeStatus;
type MobileTab = 'changes' | 'history';
type ToastKind = 'ok' | 'err' | 'warn';

interface ConfirmReq {
  title: string;
  body: React.ReactNode;
  okText: string;
  danger?: boolean;
  run: () => Promise<void> | void;
}

const PAGE_SIZE = 50;
const MAX_MSG = 200;

/** 窄屏（<900px）监听，用于切换移动端布局 */
function useNarrow(maxWidth = 900): boolean {
  const query = `(max-width:${maxWidth}px)`;
  const [narrow, setNarrow] = useState<boolean>(() => (
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia(query).matches
      : false
  ));
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia(query);
    const on = () => setNarrow(mq.matches);
    on();
    // 旧 Safari 只有 addListener
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', on);
      return () => mq.removeEventListener('change', on);
    }
    (mq as any).addListener(on);
    return () => (mq as any).removeListener(on);
  }, [query]);
  return narrow;
}

export default function Git() {
  const [, force] = React.useReducer((x) => x + 1, 0);
  useEffect(() => biz.subscribe(() => force()), []);
  const isOwner = biz.state.me?.role === 'owner';
  const narrow = useNarrow();

  const [pageState, setPageState] = useState<PageState>('loading');
  const [check, setCheck] = useState<GitCheck | null>(null);
  const [status, setStatus] = useState<GitStatus | null>(null);
  const [changes, setChanges] = useState<GitChange[]>([]);
  const [filter, setFilter] = useState<Filter>('all');
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  const [toast, setToast] = useState<{ kind: ToastKind; text: string } | null>(null);

  const [activePath, setActivePath] = useState('');
  const [diffSha, setDiffSha] = useState('');
  const [diff, setDiff] = useState<GitDiff | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffErr, setDiffErr] = useState('');
  const [diffOpen, setDiffOpen] = useState(false);

  const [history, setHistory] = useState<GitCommit[]>([]);
  const [logTotal, setLogTotal] = useState(0);
  const [logLoading, setLogLoading] = useState(false);
  const [openSha, setOpenSha] = useState('');
  const [detail, setDetail] = useState<GitCommitDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);

  const [confirmReq, setConfirmReq] = useState<ConfirmReq | null>(null);
  const [exportOpen, setExportOpen] = useState(false);
  const [exportSha, setExportSha] = useState('');
  const [exporting, setExporting] = useState(false);

  /* ---- US3：自动快照列表 / 策略 / 清理 ---- */
  const [snapshots, setSnapshots] = useState<GitSnapshot[]>([]);
  const [snapErr, setSnapErr] = useState('');
  const [snapOpen, setSnapOpen] = useState(false);
  const [policyOpen, setPolicyOpen] = useState(false);
  const [policyDraft, setPolicyDraft] = useState({ enabled: true, intervalMin: '10', keep: '200' });
  const [policyErr, setPolicyErr] = useState('');
  const [policySaving, setPolicySaving] = useState(false);
  const [cleaning, setCleaning] = useState(false);

  /* ---- US4：里程碑标签 / 筛选 ---- */
  const [tagTarget, setTagTarget] = useState<GitCommit | null>(null);
  const [tagName, setTagName] = useState('');
  const [tagErr, setTagErr] = useState('');
  const [tagSaving, setTagSaving] = useState(false);
  const [tagFilter, setTagFilter] = useState('');

  const [mobileTab, setMobileTab] = useState<MobileTab>('changes');

  const selKnown = useRef<Set<string>>(new Set());
  const firstLoad = useRef(true);
  const diffSeq = useRef(0);
  const detailSeq = useRef(0);

  /* ---------------- Toast 自动消失 ---------------- */
  useEffect(() => {
    if (!toast) return;
    const id = setTimeout(() => setToast(null), 4500);
    return () => clearTimeout(id);
  }, [toast]);

  /* ---------------- 加载：check → status/changes/log ---------------- */
  const loadSeq = useRef(0);
  const loadAll = useCallback(async (quiet = false): Promise<void> => {
    // 提交/恢复后自身刷新与 WS 广播刷新可能并发；只允许最后一次请求落盘，避免旧响应覆盖新状态
    const seq = ++loadSeq.current;
    const alive = () => seq === loadSeq.current;
    if (!quiet) setPageState('loading');
    setErr('');
    try {
      const c = await gitApi.check();
      if (!alive()) return;
      if (!c.ok) {
        if (c.status === 404) {
          setErr('当前服务端未提供版本管理接口（/api/git），请确认服务端已升级并重启。');
          setPageState('error');
          return;
        }
        if (c.code === 'network') {
          setErr(c.msg || '无法连接服务端，请检查网络后重试。');
          setPageState('error');
          return;
        }
        setCheck(null);
        setPageState('no-git');
        return;
      }
      const nc = normCheck(c.data);
      setCheck(nc);
      if (!nc.available) {
        setPageState('no-git');
        return;
      }
      if (!nc.enabled) {
        setPageState('not-init');
        return;
      }

      const [stRes, chRes, lgRes, snRes] = await Promise.all([
        gitApi.status(),
        gitApi.changes(filter),
        gitApi.log(0, PAGE_SIZE),
        gitApi.snapshots(20),
      ]);
      if (!alive()) return;
      if (!stRes.ok && !chRes.ok) {
        setErr(stRes.msg || chRes.msg || '版本状态读取失败。');
        setPageState('error');
        return;
      }
      if (stRes.ok) {
        const ns = normStatus(stRes.data);
        setStatus(ns);
        notifyGitStatus(ns.changes.total);
      }
      if (chRes.ok) {
        const items = normChanges(chRes.data);
        setChanges(items);
        setSel((prev) => {
          const paths = new Set(items.map((i) => i.path));
          const next = new Set<string>();
          prev.forEach((p) => { if (paths.has(p)) next.add(p); });
          if (selKnown.current.size === 0) {
            // 首次加载默认全选
            items.forEach((i) => next.add(i.path));
          } else {
            // 刷新时新出现的改动默认勾选，用户取消过的保持不勾选
            items.forEach((i) => { if (!selKnown.current.has(i.path)) next.add(i.path); });
          }
          selKnown.current = paths;
          return next;
        });
      }
      if (lgRes.ok) {
        const page = normLog(lgRes.data);
        setHistory(page.items);
        setLogTotal(page.total);
      }
      // 自动快照列表：失败不影响主流程，只在折叠区里提示
      if (snRes.ok) {
        setSnapshots(normSnapshots(snRes.data));
        setSnapErr('');
      } else {
        setSnapErr(snRes.msg || '自动快照列表加载失败。');
      }
      if (!stRes.ok) setErr(stRes.msg);
      if (!alive()) return;
      setPageState('ready');
    } catch {
      if (!alive()) return;
      setErr('加载版本信息失败，请检查网络后重试。');
      setPageState('error');
    }
  }, [filter]);

  // 首次进入 + 切换状态筛选时加载（切换筛选不清空当前视图，静默刷新）
  useEffect(() => {
    loadAll(!firstLoad.current).finally(() => { firstLoad.current = false; });
  }, [loadAll]);

  /* ---------------- WS git:changed → 300ms 防抖刷新 ---------------- */
  const refreshRef = useRef<() => void>(() => {});
  refreshRef.current = () => {
    if (pageState === 'ready') loadAll(true);
  };
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let last = biz.state.gitVersion;
    const un = biz.subscribe(() => {
      const v = biz.state.gitVersion;
      if (v === last) return;
      last = v;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        refreshRef.current();
      }, 300);
    });
    return () => {
      un();
      if (timer) clearTimeout(timer);
    };
  }, []);

  /* ---------------- 差异 ---------------- */
  const openDiff = async (path: string, sha?: string) => {
    const seq = ++diffSeq.current;
    setActivePath(path);
    setDiffSha(sha || '');
    setDiff(null);
    setDiffErr('');
    setDiffLoading(true);
    if (narrow) setDiffOpen(true);
    const r = await gitApi.diff(path, sha);
    if (seq !== diffSeq.current) return;
    setDiffLoading(false);
    if (!r.ok) {
      setDiffErr(r.msg);
      return;
    }
    setDiff(normDiff(r.data));
  };

  /* ---------------- 勾选 ---------------- */
  const toggleOne = (path: string) => {
    setSel((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };
  const allSel = changes.length > 0 && changes.every((c) => sel.has(c.path));
  const toggleAll = () => {
    setSel(() => {
      const next = new Set<string>();
      if (!allSel) changes.forEach((c) => next.add(c.path));
      return next;
    });
  };

  /* ---------------- 提交 ---------------- */
  const commitDisabled = !!busy || sel.size === 0 || !msg.trim();
  const doCommit = async () => {
    if (commitDisabled) return;
    const paths = Array.from(sel);
    setBusy('提交中…');
    const r = await gitApi.commit(msg.trim(), paths);
    setBusy('');
    if (!r.ok) {
      setToast({ kind: 'err', text: r.msg });
      if (r.code === 'git_nothing_to_commit' || r.code === 'git_dirty') await loadAll(true);
      return;
    }
    setMsg('');
    setActivePath('');
    setDiff(null);
    setDiffSha('');
    setToast({
      kind: 'ok',
      text: r.data.changedDuringCommit
        ? '已提交，但部分文件在提交期间又被修改'
        : `已提交 ${sha7(r.data.sha)}`,
    });
    await loadAll(true);
  };

  /* ---------------- 立即快照 ---------------- */
  const askSnapshot = () => {
    const n = status?.changes.total ?? changes.length;
    if (!n) {
      setToast({ kind: 'warn', text: '当前没有未提交的改动，无需快照。' });
      return;
    }
    setConfirmReq({
      title: '立即快照',
      body: `将提交全部 ${n} 个改动，继续？`,
      okText: '确认',
      run: async () => {
        setBusy('快照中…');
        const r = await gitApi.snapshot();
        setBusy('');
        if (!r.ok) {
          setToast({ kind: 'err', text: r.msg });
          return;
        }
        setToast({ kind: 'ok', text: `已创建快照：${snapLabel(r.data.ref)}` });
        setSnapOpen(true);
        await loadAll(true);
      },
    });
  };

  /* ---------------- 自动快照策略 / 清理（US3，owner 可改；member 只读） ---------------- */
  const openPolicy = () => {
    const p = status?.policy;
    setPolicyDraft({
      enabled: p?.enabled !== false,
      intervalMin: String(p?.intervalMin || 10),
      keep: String(p?.keep || 200),
    });
    setPolicyErr('');
    setPolicyOpen(true);
  };

  const savePolicy = async () => {
    if (!isOwner || policySaving) return;
    const intervalMin = Number(policyDraft.intervalMin);
    const keep = Number(policyDraft.keep);
    if (!Number.isInteger(intervalMin) || intervalMin < 1 || intervalMin > 1440) {
      setPolicyErr('快照周期需为 1~1440 的整数（分钟）。');
      return;
    }
    if (!Number.isInteger(keep) || keep < 5 || keep > 5000) {
      setPolicyErr('保留条数需为 5~5000 的整数。');
      return;
    }
    setPolicySaving(true);
    setPolicyErr('');
    const r = await gitApi.snapshotPolicy({ enabled: policyDraft.enabled, intervalMin, keep });
    setPolicySaving(false);
    if (!r.ok) { setPolicyErr(r.msg); return; }
    setToast({ kind: 'ok', text: '自动快照策略已保存' });
    setPolicyOpen(false);
    await loadAll(true);
  };

  const askCleanup = () => {
    if (!isOwner) return;
    setConfirmReq({
      title: '立即清理',
      body: '将按保留条数删除最旧的自动快照，手动提交与里程碑不会被清理。继续？',
      okText: '确认',
      danger: true,
      run: async () => {
        setCleaning(true);
        setBusy('清理中…');
        const r = await gitApi.cleanup(true, false);
        setBusy('');
        setCleaning(false);
        if (!r.ok) { setToast({ kind: 'err', text: r.msg }); return; }
        setToast({ kind: 'ok', text: `已清理 ${r.data.removedRefs} 条自动快照，当前体积 ${r.data.sizeMb} MB` });
        await loadAll(true);
      },
    });
  };

  /* ---------------- 里程碑标签（US4；新增全员可用，删除仅 owner） ---------------- */
  const openTag = (c: GitCommit) => {
    setTagTarget(c);
    setTagName('');
    setTagErr('');
  };

  const saveTag = async () => {
    if (!tagTarget || tagSaving) return;
    const name = tagName.trim();
    const vErr = validateTagName(name);
    if (vErr) { setTagErr(vErr); return; }
    setTagSaving(true);
    setTagErr('');
    const r = await gitApi.tag(tagTarget.sha, name);
    setTagSaving(false);
    if (!r.ok) {
      // 409 重名：契约固定错误码 git_tag_exists
      setTagErr(r.code === 'git_tag_exists' ? '标签已存在。' : r.msg);
      return;
    }
    setToast({ kind: 'ok', text: `已添加标签「${name}」` });
    setTagTarget(null);
    await loadAll(true);
  };

  const askDelTag = (c: GitCommit, name: string) => {
    if (!isOwner) return;
    setConfirmReq({
      title: '删除标签',
      body: `删除标签「${name}」？删除后历史中的该标签将不再显示。`,
      okText: '确认',
      danger: true,
      run: async () => {
        setBusy('删除标签中…');
        const r = await gitApi.delTag(name);
        setBusy('');
        if (!r.ok) { setToast({ kind: 'err', text: r.msg }); return; }
        if (tagFilter === name) setTagFilter('');
        setToast({ kind: 'ok', text: `已删除标签「${name}」` });
        await loadAll(true);
      },
    });
  };

  const toggleTagFilter = (name: string) => {
    setTagFilter((prev) => (prev === name ? '' : name));
  };

  /* ---------------- 启用版本管理（owner） ---------------- */
  const doInit = async () => {
    if (busy) return;
    setBusy('正在启用版本管理…');
    const r = await gitApi.init();
    setBusy('');
    if (!r.ok) {
      setToast({ kind: 'err', text: r.msg });
      return;
    }
    setToast({ kind: 'ok', text: r.data.baseline ? '已启用版本管理，并创建了基线提交' : '已启用版本管理' });
    await loadAll();
  };

  /* ---------------- 历史 ---------------- */
  const openCommit = async (sha: string) => {
    if (openSha === sha) {
      setOpenSha('');
      setDetail(null);
      return;
    }
    const seq = ++detailSeq.current;
    setOpenSha(sha);
    setDetail(null);
    setDetailLoading(true);
    const r = await gitApi.commitDetail(sha);
    if (seq !== detailSeq.current) return;
    setDetailLoading(false);
    if (!r.ok) {
      setToast({ kind: 'err', text: r.msg });
      setOpenSha('');
      return;
    }
    setDetail(normCommitDetail(r.data));
  };

  const loadMore = async () => {
    if (logLoading) return;
    setLogLoading(true);
    const r = await gitApi.log(history.length, PAGE_SIZE);
    setLogLoading(false);
    if (!r.ok) {
      setToast({ kind: 'err', text: r.msg });
      return;
    }
    const page = normLog(r.data);
    setLogTotal(page.total);
    setHistory((prev) => {
      const seen = new Set(prev.map((c) => c.sha));
      return [...prev, ...page.items.filter((c) => !seen.has(c.sha))];
    });
  };

  /* ---------------- 恢复单文件（owner） ---------------- */
  const askRestore = (c: GitCommit, f: GitCommitFile) => {
    setConfirmReq({
      title: '恢复文件',
      body: (
        <span>
          将用 <code>{sha7(c.sha)}</code> 的版本覆盖 <code>{f.path}</code>，当前内容会变成未提交改动。
        </span>
      ),
      okText: '确认',
      run: async () => {
        setBusy('恢复文件中…');
        const r = await gitApi.restore(c.sha, f.path);
        setBusy('');
        if (!r.ok) {
          setToast({ kind: 'err', text: r.msg });
          return;
        }
        setToast({ kind: 'ok', text: '文件已恢复，若正在编辑请重新打开' });
        await loadAll(true);
      },
    });
  };

  /* ---------------- 撤销提交（owner） ---------------- */
  const askRevert = (c: GitCommit) => {
    setConfirmReq({
      title: '撤销此提交',
      body: (
        <span>
          将撤销提交 <code>{sha7(c.sha)}</code>（{shortMsg(c.message, 40)}），并生成一条反向提交。
          此操作会修改工作区文件，继续？
        </span>
      ),
      okText: '确认',
      danger: true,
      run: async () => {
        setBusy('撤销中…');
        const r = await gitApi.revert(c.sha);
        setBusy('');
        if (!r.ok) {
          const conflicts: string[] = Array.isArray(r.data?.conflicts) ? r.data.conflicts : [];
          setToast({
            kind: 'err',
            text: conflicts.length ? `${r.msg} 冲突文件：${conflicts.join('、')}` : r.msg,
          });
          return;
        }
        setToast({ kind: 'ok', text: `已生成反向提交 ${sha7(r.data.newSha)}` });
        setOpenSha('');
        setDetail(null);
        await loadAll(true);
      },
    });
  };

  /* ---------------- 导出（US4） ---------------- */
  /** fetch 拿到 zip 再落盘，便于把 404/413 等错误提示成 Toast */
  const doExport = async (sha: string) => {
    if (!sha || exporting) return;
    setExportOpen(false);
    setExporting(true);
    setBusy('正在打包下载…');
    const r = await fetchExportZip(sha);
    setBusy('');
    setExporting(false);
    if (!r.ok) {
      setToast({ kind: 'err', text: r.msg });
      return;
    }
    const url = URL.createObjectURL(r.data.blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = r.data.filename;
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    setToast({ kind: 'ok', text: `已下载 ${r.data.filename}` });
  };
  const openExport = () => {
    if (!history.length) {
      setToast({ kind: 'warn', text: '还没有可导出的提交。' });
      return;
    }
    setExportSha(history[0].sha);
    setExportOpen(true);
  };

  /* ---------------- 二次确认执行 ---------------- */
  const runConfirm = async () => {
    const req = confirmReq;
    setConfirmReq(null);
    if (req) await req.run();
  };

  /* ================================ 渲染 ================================ */

  const includeText = (check?.include?.length ? check.include : ['code', 'paper'])
    .map((s) => `${s}/`)
    .join(' 与 ');
  const diffTitle = activePath
    ? (diffSha ? `${activePath} @ ${sha7(diffSha)}` : activePath)
    : '选择文件';
  const canSnapshot = pageState === 'ready' && (status?.changes.total ?? 0) > 0;
  const policyText = status
    ? (status.policy.enabled
      ? `自动快照 ${status.policy.intervalMin} 分钟 · 保留 ${status.policy.keep} 条`
      : '自动快照已关闭')
    : '';
  const nextText = status ? nextSnapText(status.nextSnapshotInMs) : '';
  const visibleHistory = tagFilter ? history.filter((c) => c.tags.includes(tagFilter)) : history;

  return (
    <div className="view-git">
      <div className="git-head">
        <div className="git-title">版本管理</div>
        {status && <span className="git-chip">分支 {status.branch}</span>}
        {status && <span className="git-chip dim">历史 {status.commitCount} 次</span>}
        {status && <span className="git-chip dim">{status.sizeMb} MB</span>}
        <div className="spacer" />
        {pageState === 'ready' && (
          <span className="git-chip changes">改动 {status?.changes.total ?? changes.length}</span>
        )}
        {status && <span className="git-chip dim" title={policyText}>{policyText}</span>}
        {nextText && <span className="git-chip dim">{nextText}</span>}
        <button className="small-btn" disabled={!!busy || pageState === 'loading'} onClick={() => loadAll(true)}>
          刷新
        </button>
        {pageState === 'ready' && (
          <button className="small-btn" disabled={!!busy} onClick={openPolicy} title="自动快照与保留策略">
            自动快照
          </button>
        )}
        {pageState === 'ready' && (
          <button
            className="small-btn"
            disabled={!!busy || !canSnapshot}
            title={canSnapshot ? '提交全部未提交改动' : '没有未提交的改动'}
            onClick={askSnapshot}
          >
            立即快照
          </button>
        )}
        {pageState === 'ready' && (
          <button className="small-btn" disabled={!!busy || exporting || !history.length} onClick={openExport}>
            导出
          </button>
        )}
      </div>

      {status?.warning && (
        <div className="mw-banner warn inline git-warn">
          <span className="banner-text">{GIT_WARNING_MSG[status.warning] || '版本库体积或历史条数接近上限，请及时清理。'}</span>
        </div>
      )}
      {err && pageState !== 'error' && <div className="err">{err}</div>}
      {busy && <div className="git-busy" role="status">{busy}</div>}

      {pageState === 'loading' && (
        <div className="git-skeleton" aria-label="加载中">
          <div className="git-skeleton-col" />
          <div className="git-skeleton-col" />
          <div className="git-skeleton-col" />
        </div>
      )}

      {pageState === 'error' && (
        <div className="git-card">
          <div className="git-card-title">版本信息加载失败</div>
          <div className="git-card-body">{err || '请稍后重试。'}</div>
          <div className="git-card-actions">
            <button className="primary" disabled={!!busy} onClick={() => loadAll()}>重试</button>
          </div>
        </div>
      )}

      {pageState === 'no-git' && (
        <div className="git-card">
          <div className="git-card-title">{check?.configEnabled === false ? '版本管理已关闭' : '未检测到 Git'}</div>
          <div className="git-card-body">
            {check?.configEnabled === false
              ? '部署机已关闭版本管理（MW_GIT_ENABLED=0）。如需使用，请让部署人改为 1 后重启服务端。'
              : '未检测到 Git。请先在部署机安装 Git for Windows，安装后重启服务端。'}
          </div>
          <div className="git-card-actions">
            <button className="small-btn" disabled={!!busy} onClick={() => loadAll()}>重试</button>
          </div>
        </div>
      )}

      {pageState === 'not-init' && (
        <div className="git-card">
          <div className="git-card-title">尚未启用版本管理</div>
          <div className="git-card-body">
            尚未启用版本管理。启用后会将 {includeText} 纳入版本管理。
          </div>
          <div className="git-card-actions">
            {isOwner ? (
              <button className="primary" disabled={!!busy} onClick={doInit}>启用版本管理</button>
            ) : (
              <span className="dim small">请队长启用版本管理</span>
            )}
          </div>
        </div>
      )}

      {pageState === 'ready' && (
        <>
          {narrow && (
            <div className="git-seg" role="tablist" aria-label="改动与历史切换">
              <button
                role="tab"
                aria-selected={mobileTab === 'changes'}
                className={mobileTab === 'changes' ? 'on' : ''}
                onClick={() => setMobileTab('changes')}
              >改动 ({changes.length})</button>
              <button
                role="tab"
                aria-selected={mobileTab === 'history'}
                className={mobileTab === 'history' ? 'on' : ''}
                onClick={() => setMobileTab('history')}
              >历史 ({logTotal})</button>
            </div>
          )}

          <div className="git-cols">
            {(!narrow || mobileTab === 'changes') && (
              <section className="git-col git-col-changes" aria-label="改动列表">
                <div className="git-col-head">
                  <span>改动 ({changes.length})</span>
                  <div className="spacer" />
                  <select
                    className="git-filter"
                    value={filter}
                    title="按状态筛选改动"
                    onChange={(e) => setFilter(e.target.value as Filter)}
                  >
                    <option value="all">全部</option>
                    <option value="added">新增</option>
                    <option value="modified">修改</option>
                    <option value="deleted">删除</option>
                    <option value="renamed">重命名</option>
                  </select>
                </div>

                <div className="git-changes">
                  {changes.length === 0 && (
                    <div className="git-empty">
                      {filter === 'all'
                        ? '工作区干净，没有未提交的改动。'
                        : `没有「${GIT_STATUS_LABEL[filter as GitChangeStatus]}」状态的改动。`}
                    </div>
                  )}
                  {changes.map((c) => (
                    <div
                      key={c.path}
                      className={`git-change ${activePath === c.path && !diffSha ? 'on' : ''}`}
                      role="button"
                      tabIndex={0}
                      aria-pressed={sel.has(c.path)}
                      aria-label={`${c.path}（${GIT_STATUS_LABEL[c.status]}）`}
                      onClick={() => openDiff(c.path)}
                      onKeyDown={(e) => {
                        if (e.target !== e.currentTarget) return;
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          openDiff(c.path);
                        } else if (e.key === ' ') {
                          e.preventDefault();
                          toggleOne(c.path);
                        }
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={sel.has(c.path)}
                        aria-label={`选择 ${c.path}`}
                        onClick={(e) => e.stopPropagation()}
                        onChange={() => toggleOne(c.path)}
                      />
                      <span className={`git-st ${c.status}`} title={GIT_STATUS_LABEL[c.status]}>
                        {GIT_STATUS_LETTER[c.status]}
                      </span>
                      <span className="git-path" title={c.oldPath ? `${c.oldPath} → ${c.path}` : c.path}>
                        {c.path}
                      </span>
                      {c.oldPath && <span className="git-oldpath" title={`原路径 ${c.oldPath}`}>← {c.oldPath}</span>}
                      {c.binary && <span className="git-bin">二进制</span>}
                    </div>
                  ))}
                </div>

                {changes.length > 0 && (
                  <div className="git-commit-box">
                    <div className="git-selectall">
                      <label>
                        <input type="checkbox" checked={allSel} onChange={toggleAll} />
                        全选
                      </label>
                      <span className="dim small">已选 {sel.size} / {changes.length}</span>
                    </div>
                    <textarea
                      className="git-msg"
                      maxLength={MAX_MSG}
                      value={msg}
                      disabled={!!busy}
                      placeholder="提交说明（必填，1~200 字）"
                      onChange={(e) => setMsg(e.target.value)}
                    />
                    <div className="git-commit-foot">
                      <span className={`git-count ${msg.length > MAX_MSG ? 'over' : ''}`}>{msg.length}/{MAX_MSG}</span>
                      <div className="spacer" />
                      <button className="primary" disabled={commitDisabled} onClick={doCommit}>
                        {`提交选中 (${sel.size})`}
                      </button>
                    </div>
                    {sel.size === 0 && <div className="dim small">请选择要提交的文件</div>}
                    {sel.size > 0 && !msg.trim() && <div className="dim small">请填写提交说明（1~200 字）</div>}
                  </div>
                )}
              </section>
            )}

            {!narrow && (
              <section className="git-col git-col-diff" aria-label="差异">
                <div className="git-col-head">
                  <span className="git-diff-title" title={diffTitle}>差异：{diffTitle}</span>
                </div>
                <DiffView diff={diff} loading={diffLoading} error={diffErr} emptyText="选择左侧文件查看差异" />
              </section>
            )}

            {(!narrow || mobileTab === 'history') && (
              <section className="git-col git-col-history" aria-label="提交历史">
                <div className="git-col-head">
                  <span>历史</span>
                  <div className="spacer" />
                  <span className="dim small">{logTotal} 次提交</span>
                </div>
                {tagFilter && (
                  <div className="git-tag-filter">
                    <span className="dim small">按标签筛选：</span>
                    <span className="git-tag on">{tagFilter}</span>
                    <div className="spacer" />
                    <button className="mini" onClick={() => setTagFilter('')}>清除筛选</button>
                  </div>
                )}
                <div className="git-history">
                  {visibleHistory.length === 0 && (
                    <div className="git-empty">
                      {tagFilter
                        ? '当前已加载的提交中没有该标签，可点击“加载更多”后继续查找。'
                        : '还没有提交记录，完成一次提交后会显示在这里。'}
                    </div>
                  )}
                  {visibleHistory.map((c) => (
                    <div key={c.sha} className={`git-commit ${openSha === c.sha ? 'on' : ''}`}>
                      <div
                        className="git-commit-row"
                        role="button"
                        tabIndex={0}
                        aria-expanded={openSha === c.sha}
                        onClick={() => openCommit(c.sha)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            openCommit(c.sha);
                          }
                        }}
                      >
                        <span className="git-sha">{sha7(c.sha)}</span>
                        <span className="git-author">{c.author || '-'}</span>
                        <span className="git-time">{fmtGitTime(c.date)}</span>
                        <span className="git-cmsg" title={c.message}>{shortMsg(c.message)}</span>
                        {c.kind === 'revert' && <span className="git-kind">反向</span>}
                        {c.kind === 'init' && <span className="git-kind">初始化</span>}
                        {c.tags.map((t) => (
                          <span
                            key={t}
                            className={`git-tag clickable ${tagFilter === t ? 'on' : ''}`}
                            role="button"
                            tabIndex={0}
                            title={`按标签 ${t} 筛选`}
                            onClick={(e) => { e.stopPropagation(); toggleTagFilter(t); }}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault();
                                e.stopPropagation();
                                toggleTagFilter(t);
                              }
                            }}
                          >{t}</span>
                        ))}
                        <span className="git-stat">+{c.insertions} -{c.deletions}</span>
                        <span className="git-files">{c.filesChanged} 文件</span>
                      </div>

                      {openSha === c.sha && (
                        <div className="git-detail">
                          {detailLoading && <div className="dim small">提交详情加载中…</div>}
                          {!detailLoading && detail && (
                            <>
                              {detail.files.map((f) => (
                                <div key={f.path} className="git-file-row">
                                  <button
                                    className="git-file-main"
                                    title={`查看 ${f.path} 在该提交中的差异`}
                                    onClick={() => openDiff(f.path, c.sha)}
                                  >
                                    <span className={`git-st ${f.status}`}>{GIT_STATUS_LETTER[f.status]}</span>
                                    <span className="git-file-path">{f.path}</span>
                                    <span className="git-stat">+{f.insertions} -{f.deletions}</span>
                                    {f.binary && <span className="git-bin">二进制</span>}
                                  </button>
                                  {isOwner && (
                                    <button className="mini" disabled={!!busy} onClick={() => askRestore(c, f)}>恢复</button>
                                  )}
                                </div>
                              ))}
                              {detail.files.length === 0 && <div className="dim small">该提交没有文件清单可显示。</div>}
                              <div className="git-detail-tags">
                                <span className="dim small">标签：</span>
                                {c.tags.length === 0 && <span className="dim small">未添加</span>}
                                {c.tags.map((t) => (
                                  <span key={t} className="git-tag">
                                    {t}
                                    {isOwner && (
                                      <button
                                        className="git-tag-x"
                                        title={`删除标签 ${t}`}
                                        disabled={!!busy}
                                        onClick={() => askDelTag(c, t)}
                                      >×</button>
                                    )}
                                  </span>
                                ))}
                              </div>
                              <div className="git-detail-actions">
                                <button className="mini" disabled={!!busy} onClick={() => openTag(c)}>打标签</button>
                                <button className="mini" disabled={!!busy || exporting} onClick={() => doExport(c.sha)}>导出该提交</button>
                                {isOwner ? (
                                  <button className="mini danger" disabled={!!busy} onClick={() => askRevert(c)}>撤销此提交</button>
                                ) : (
                                  <span className="dim small">撤销仅队长可操作</span>
                                )}
                              </div>
                            </>
                          )}
                        </div>
                      )}
                    </div>
                  ))}
                  {history.length < logTotal && (
                    <div className="git-loadmore">
                      <button className="small-btn" disabled={logLoading} onClick={loadMore}>
                        {logLoading ? '加载中…' : '加载更多'}
                      </button>
                    </div>
                  )}
                </div>

                <div className={`git-snap ${snapOpen ? 'open' : ''}`}>
                  <button
                    className="git-snap-head"
                    aria-expanded={snapOpen}
                    onClick={() => setSnapOpen((v) => !v)}
                  >
                    <span>自动快照</span>
                    <span className="dim small">{snapshots.length} 条</span>
                    <div className="spacer" />
                    <span className="dim small">{snapOpen ? '收起' : '展开'}</span>
                  </button>
                  {snapOpen && (
                    <div className="git-snap-list">
                      {snapErr && <div className="git-snap-err">{snapErr}</div>}
                      {!snapErr && snapshots.length === 0 && <div className="git-empty">暂无自动快照</div>}
                      {snapshots.map((s) => (
                        <div key={s.ref} className="git-snap-row" title={s.ref}>
                          <span className="git-snap-ref">{snapLabel(s.ref)}</span>
                          <span className="git-time">{fmtGitTime(s.createdAt)}</span>
                          <span className="git-files">{s.filesChanged} 文件</span>
                          <div className="spacer" />
                          <button
                            className="mini"
                            disabled={!!busy || exporting}
                            title={`导出快照 ${snapLabel(s.ref)}`}
                            onClick={() => doExport(s.sha)}
                          >导出</button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </section>
            )}
          </div>

          {narrow && diffOpen && (
            <div className="git-diff-overlay" role="dialog" aria-modal="true" aria-label="差异内容">
              <div className="git-diff-overlay-head">
                <button className="small-btn" onClick={() => setDiffOpen(false)}>← 返回</button>
                <span className="git-diff-title" title={diffTitle}>{diffTitle}</span>
              </div>
              <DiffView diff={diff} loading={diffLoading} error={diffErr} emptyText="选择文件查看差异" />
            </div>
          )}
        </>
      )}

      {toast && <div className={`git-toast ${toast.kind}`} role="status">{toast.text}</div>}

      {confirmReq && (
        <div className="git-modal-mask">
          <div className="git-modal" role="dialog" aria-modal="true" aria-label={confirmReq.title}>
            <div className="git-modal-title">{confirmReq.title}</div>
            <div className="git-modal-body">{confirmReq.body}</div>
            <div className="git-modal-actions">
              <button className="small-btn" autoFocus onClick={() => setConfirmReq(null)}>取消</button>
              <button className={`small-btn${confirmReq.danger ? ' danger' : ''}`} onClick={runConfirm}>
                {confirmReq.okText}
              </button>
            </div>
          </div>
        </div>
      )}

      {exportOpen && (
        <div className="git-modal-mask">
          <div className="git-modal" role="dialog" aria-modal="true" aria-label="导出提交">
            <div className="git-modal-title">导出提交</div>
            <div className="git-modal-body">
              <select value={exportSha} onChange={(e) => setExportSha(e.target.value)} aria-label="选择要导出的提交">
                {history.slice(0, 20).map((c, i) => (
                  <option key={c.sha} value={c.sha}>
                    {i === 0 ? '当前 HEAD · ' : ''}{sha7(c.sha)} {shortMsg(c.message, 30)}
                  </option>
                ))}
              </select>
              <div className="dim small" style={{ marginTop: 8 }}>
                下载包含该提交全部纳入版本管理文件的 zip 压缩包。
              </div>
            </div>
            <div className="git-modal-actions">
              <button className="small-btn" autoFocus onClick={() => setExportOpen(false)}>取消</button>
              <button className="primary" disabled={exporting} onClick={() => doExport(exportSha)}>
                {exporting ? '正在打包…' : '下载 zip'}
              </button>
            </div>
          </div>
        </div>
      )}

      {policyOpen && (
        <div className="git-modal-mask">
          <div className="git-modal git-policy-modal" role="dialog" aria-modal="true" aria-label="自动快照设置">
            <div className="git-modal-title">自动快照设置</div>
            <div className="git-modal-body">
              {isOwner ? (
                <div className="git-policy-form">
                  <label className="git-policy-row">
                    <span>自动快照</span>
                    <input
                      type="checkbox"
                      checked={policyDraft.enabled}
                      disabled={policySaving}
                      onChange={(e) => setPolicyDraft((p) => ({ ...p, enabled: e.target.checked }))}
                    />
                    <span className="dim small">{policyDraft.enabled ? '已开启' : '已关闭'}</span>
                  </label>
                  <label className="git-policy-row">
                    <span>周期（分钟）</span>
                    <input
                      className="git-policy-input"
                      type="number"
                      min={1}
                      max={1440}
                      step={1}
                      value={policyDraft.intervalMin}
                      disabled={policySaving}
                      onChange={(e) => setPolicyDraft((p) => ({ ...p, intervalMin: e.target.value }))}
                    />
                  </label>
                  <label className="git-policy-row">
                    <span>保留条数</span>
                    <input
                      className="git-policy-input"
                      type="number"
                      min={5}
                      max={5000}
                      step={1}
                      value={policyDraft.keep}
                      disabled={policySaving}
                      onChange={(e) => setPolicyDraft((p) => ({ ...p, keep: e.target.value }))}
                    />
                  </label>
                  <div className="dim small git-policy-tip">
                    周期范围 1~1440 分钟，保留 5~5000 条；关闭后不再自动生成快照，手动提交与里程碑不受影响。
                  </div>
                  {policyErr && <div className="git-form-err">{policyErr}</div>}
                </div>
              ) : (
                <div className="git-policy-read">
                  <div>
                    自动快照：{status?.policy.enabled ? '已开启' : '已关闭'}；周期 {status?.policy.intervalMin || 10} 分钟；
                    保留 {status?.policy.keep || 200} 条。
                  </div>
                  <div className="dim small git-policy-tip">仅队长可修改自动快照设置。</div>
                </div>
              )}
            </div>
            <div className="git-modal-actions">
              <button className="small-btn" autoFocus onClick={() => setPolicyOpen(false)}>
                {isOwner ? '取消' : '关闭'}
              </button>
              {isOwner && (
                <button
                  className="small-btn danger"
                  disabled={policySaving || cleaning || !!busy}
                  onClick={askCleanup}
                >
                  {cleaning ? '清理中…' : '立即清理'}
                </button>
              )}
              {isOwner && (
                <button className="primary" disabled={policySaving || !!busy} onClick={savePolicy}>
                  {policySaving ? '保存中…' : '保存'}
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {tagTarget && (
        <div className="git-modal-mask">
          <div className="git-modal" role="dialog" aria-modal="true" aria-label="添加里程碑">
            <div className="git-modal-title">添加里程碑</div>
            <div className="git-modal-body">
              <div className="dim small git-tag-tip">
                为提交 <code>{sha7(tagTarget.sha)}</code> 添加标签（1~30 字，中文/字母/数字/-/_/.）。
              </div>
              <input
                className={`git-tag-input${tagErr ? ' bad' : ''}`}
                type="text"
                autoFocus
                maxLength={30}
                placeholder="例如：终稿"
                value={tagName}
                disabled={tagSaving}
                onChange={(e) => { setTagName(e.target.value); if (tagErr) setTagErr(''); }}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing) return;
                  if (e.key === 'Enter') { e.preventDefault(); saveTag(); }
                  if (e.key === 'Escape') setTagTarget(null);
                }}
              />
              {tagErr && <div className="git-form-err">{tagErr}</div>}
            </div>
            <div className="git-modal-actions">
              <button className="small-btn" onClick={() => setTagTarget(null)}>取消</button>
              <button className="primary" disabled={tagSaving} onClick={saveTag}>
                {tagSaving ? '保存中…' : '保存'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}