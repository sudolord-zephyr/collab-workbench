/**
 * Share.tsx —— 共享文件库（v0.4.0 P0：回收站）
 * 1) 网页模式：目录浏览、分片断点续传上传（进度/续传/取消）、拖拽、下载（token）、重命名、放入回收站；
 * 2) 回收站：列表（原路径/大小/删除人/时间）、恢复、彻底删除、清空（清空仅队长）；
 * 3) Windows 局域网共享(SMB)：局域网模式展示 \\\\<主机IP>\\work 入口；公网模式明确提示不可用。
 * 鉴权：token（Bearer 或下载链接 ?token=）；旧服务端自动退化为 ?code=。
 * 后端未实现分片/回收站接口时自动降级（旧上传方式、友好报错），功能不中断。
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { biz } from '../lib/ws';
import { apiOr, withAuthQuery, withLegacyAuth } from '../lib/session';
import { uploadFile, UploadCancelled, type UploadPhase } from '../lib/upload';
import { copyText } from '../lib/util';

export interface ShareFile { name: string; path: string; size: number; mtime: number }
export interface ShareDir { name: string; path: string }
export interface ShareInfo {
  root: string;
  hostIps: string[];
  smb: string[];
  wan?: { enabled: boolean; publicUrl: string };
  upload?: { chunkMb: number; maxFileMb: number; resumable: boolean };
}

/** 回收站条目（兼容服务端 items/files/entries 多种命名） */
export interface TrashItem {
  id: string;
  path: string;
  name: string;
  size: number;
  deletedBy: string;
  deletedAt: number;
  dir?: boolean;
}

type TaskStatus = 'running' | 'done' | 'error' | 'cancelled';

interface UploadTask {
  id: string;
  name: string;
  size: number;
  loaded: number;
  percent: number;
  phase: UploadPhase;
  resumed: boolean;
  legacy: boolean;
  status: TaskStatus;
  error?: string;
  controller: AbortController;
}

function fmtSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function fmtTime(ms: number): string {
  const d = new Date(ms);
  const p = (x: number) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function extOf(name: string): string {
  const i = name.lastIndexOf('.');
  if (i <= 0 || i === name.length - 1) return 'file';
  return name.slice(i + 1).toUpperCase().slice(0, 8);
}

function baseName(p: string): string {
  const s = String(p || '');
  const i = s.lastIndexOf('/');
  return i >= 0 ? s.slice(i + 1) : s;
}

function num(v: any): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/** 宽容解析回收站条目 */
export function normTrash(j: any): TrashItem[] {
  const arr: any[] = Array.isArray(j?.items) ? j.items
    : Array.isArray(j?.files) ? j.files
      : Array.isArray(j?.entries) ? j.entries
        : Array.isArray(j?.trash) ? j.trash
          : Array.isArray(j) ? j : [];
  return arr.map((x: any, i: number) => {
    const path = String(x?.path ?? x?.rel ?? x?.originalPath ?? x?.name ?? '');
    return {
      id: String(x?.id ?? x?.key ?? path ?? i),
      path,
      name: String(x?.name ?? baseName(path)),
      size: num(x?.size),
      deletedBy: String(x?.deletedBy ?? x?.by ?? x?.user ?? x?.nick ?? '未知'),
      deletedAt: num(x?.deletedAt ?? x?.deleted_at ?? x?.time ?? x?.ts ?? x?.mtime),
      dir: !!(x?.dir || x?.isDir || x?.directory),
    };
  });
}

/** 统一错误文案（401/403/404 友好提示，旧服务端不白屏） */
function opErr(r: { ok: boolean; status?: number; msg?: string }): string {
  if (r.ok) return '';
  if (r.status === 401) return '登录已失效，请重新登录';
  if (r.status === 403) return '没有权限执行该操作（清空/彻底删除仅队长可操作）';
  if (r.status === 404) return '服务端未启用该功能，请升级服务端版本';
  return r.msg || '操作失败';
}

export default function Share({ readOnly }: { readOnly?: boolean }) {
  const [tab, setTab] = useState<'files' | 'trash'>('files');
  const [cwd, setCwd] = useState('');           // 相对路径（'' = 根）
  const [files, setFiles] = useState<ShareFile[]>([]);
  const [dirs, setDirs] = useState<ShareDir[]>([]);
  const [root, setRoot] = useState('');
  const [info, setInfo] = useState<ShareInfo | null>(null);
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  const [copied, setCopied] = useState('');
  const [tasks, setTasks] = useState<UploadTask[]>([]);
  const [dragging, setDragging] = useState(false);
  const [loading, setLoading] = useState(false);

  // ---- 回收站 ----
  const [trash, setTrash] = useState<TrashItem[]>([]);
  const [trashLoading, setTrashLoading] = useState(false);
  const [trashErr, setTrashErr] = useState('');
  const [trashDays, setTrashDays] = useState(0);
  const [busyId, setBusyId] = useState('');
  /** 服务端是否支持回收站（features 缺 trash 或接口 404 → false，删除按钮回退旧文案） */
  const [trashSupported, setTrashSupported] = useState(true);

  const inputRef = useRef<HTMLInputElement>(null);
  const version = biz.state.shareVersion;
  const isOwner = biz.state.me?.role === 'owner';

  const load = useCallback(async (dir: string) => {
    setLoading(true);
    const r = await apiOr<any>(
      withLegacyAuth(`/api/share/list${dir ? `?dir=${encodeURIComponent(dir)}` : ''}`),
      { timeoutMs: 15_000 },
    );
    setLoading(false);
    if (!r.ok) { setErr(opErr(r)); return; }
    const j = r.data || {};
    setFiles(j.files || []);
    setDirs(j.dirs || []);
    if (j.root) setRoot(j.root);
    setErr('');
  }, []);

  const loadTrash = useCallback(async () => {
    setTrashLoading(true);
    const r = await apiOr<any>(withLegacyAuth('/api/share/trash/list'), { timeoutMs: 15_000 });
    setTrashLoading(false);
    if (!r.ok) {
      if (r.status === 404) { setTrashSupported(false); setTrashErr('服务端未启用回收站，删除为直接删除'); return; }
      setTrashErr(opErr(r));
      return;
    }
    setTrash(normTrash(r.data));
    setTrashErr('');
  }, []);

  // 目录切换 / 标签切换 / 共享内容变化（share:changed）时刷新
  useEffect(() => {
    if (tab === 'files') load(cwd).catch(() => {});
    else if (trashSupported) loadTrash().catch(() => {});
  }, [tab, cwd, version, load, loadTrash, trashSupported]);

  // 回收站不可用（旧服务端）时回到文件页
  useEffect(() => {
    if (!trashSupported && tab === 'trash') setTab('files');
  }, [trashSupported, tab]);

  // 共享能力（上传分片 / 回收站保留天数 / 能力探测）
  useEffect(() => {
    (async () => {
      const r = await apiOr<any>(withLegacyAuth('/api/share/info'), { timeoutMs: 10_000 });
      if (r.ok && r.data?.ok) {
        const j = r.data;
        setInfo({
          root: String(j.root || ''),
          hostIps: Array.isArray(j.hostIps) ? j.hostIps : [],
          smb: Array.isArray(j.smb) ? j.smb : [],
          wan: j.wan ? { enabled: !!j.wan.enabled, publicUrl: String(j.wan.publicUrl || '') } : undefined,
          upload: j.upload
            ? {
                chunkMb: Number(j.upload.chunkMb) || 4,
                maxFileMb: Number(j.upload.maxFileMb) || 4096,
                resumable: j.upload.resumable !== false,
              }
            : undefined,
        });
        if (j.root) setRoot(String(j.root));
        if (num(j.trashDays) > 0) setTrashDays(num(j.trashDays));
      }
      // 保留天数以 net/info 为准（share/info 可能不含）；同时做回收站能力探测。
      // 契约 §11.7：P0 服务端会在 features 里声明 trash；旧服务端（无 features）按不支持处理，
      // 删除按钮回退旧文案「删除」，不显示回收站标签。
      const rn = await apiOr<any>('/api/net/info', { timeoutMs: 8000 });
      if (rn.ok && rn.data) {
        if (num(rn.data.trashDays) > 0) setTrashDays(num(rn.data.trashDays));
        const feats = Array.isArray(rn.data.features) ? rn.data.features.map((x: any) => String(x)) : [];
        setTrashSupported(feats.includes('trash'));
      }
    })().catch(() => {});
  }, []);

  const patchTask = (id: string, patch: Partial<UploadTask>) => {
    setTasks((prev) => prev.map((t) => (t.id === id ? { ...t, ...patch } : t)));
  };

  const cancelTask = (id: string) => {
    setTasks((prev) => prev.map((t) => {
      if (t.id !== id || t.status !== 'running') return t;
      try { t.controller.abort(); } catch { /* noop */ }
      return { ...t, status: 'cancelled' };
    }));
  };

  // 分片断点续传上传（多个文件顺序上传，避免弱网争抢带宽）
  const startUpload = async (list: File[]) => {
    if (!list.length) return;
    if (tab !== 'files') setTab('files');
    setMsg('');
    setErr('');
    let okCount = 0;
    let failCount = 0;
    let legacyCount = 0;
    let cancelled = 0;

    for (const file of list) {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const controller = new AbortController();
      setTasks((prev) => [...prev, {
        id,
        name: file.name,
        size: file.size,
        loaded: 0,
        percent: 0,
        phase: 'init',
        resumed: false,
        legacy: false,
        status: 'running',
        controller,
      }]);

      try {
        const res = await uploadFile(file, {
          dir: cwd,
          signal: controller.signal,
          onProgress: (p) => patchTask(id, {
            loaded: p.loaded,
            percent: p.percent,
            phase: p.phase,
            resumed: p.resumed,
          }),
        });
        if (res.legacy) legacyCount++;
        patchTask(id, {
          status: 'done',
          percent: 100,
          loaded: file.size,
          legacy: res.legacy,
          name: res.name,
          resumed: res.resumed || false,
        });
        okCount++;
      } catch (e: any) {
        if (e instanceof UploadCancelled) {
          patchTask(id, { status: 'cancelled' });
          cancelled++;
        } else {
          failCount++;
          patchTask(id, { status: 'error', error: e?.message || '上传失败' });
        }
      }
    }

    const parts: string[] = [];
    if (okCount) parts.push(`成功 ${okCount} 个`);
    if (legacyCount) parts.push('服务端未启用分片上传，已按普通上传完成');
    if (failCount) parts.push(`失败 ${failCount} 个`);
    if (cancelled) parts.push(`已取消 ${cancelled} 个`);
    setMsg(parts.length ? `上传结束：${parts.join('，')}` : '上传结束');
    load(cwd).catch(() => {});
  };

  const onPick = (e: React.ChangeEvent<HTMLInputElement>) => {
    const list = Array.from(e.target.files || []);
    e.target.value = '';
    startUpload(list).catch(() => {});
  };

  const onDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setDragging(false);
    const list = Array.from(e.dataTransfer?.files || []);
    if (list.length) startUpload(list).catch(() => {});
  };

  const download = (path: string) => {
    // 下载走 ?token=（浏览器直接打开链接无法加 Authorization 头）；旧服务端自动用 ?code=
    window.open(withAuthQuery('/api/share/download', { path }), '_blank');
  };

  const rename = async (p: string, oldName: string) => {
    const name = window.prompt('输入新名称（仅同级改名，不支持移动）', oldName);
    if (!name || name === oldName) return;
    const r = await apiOr<any>(withLegacyAuth('/api/share/rename'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: p, name }),
      timeoutMs: 15_000,
    });
    setMsg(r.ok && r.data?.ok ? `已重命名为 ${name}` : `重命名失败：${opErr(r)}`);
    load(cwd).catch(() => {});
  };

  const mkdir = async () => {
    const raw = window.prompt('新建文件夹名称', '新建文件夹');
    if (raw === null) return;
    const name = raw.trim();
    if (!name) return;
    const r = await apiOr<any>(withLegacyAuth('/api/share/mkdir'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dir: cwd, name }),
      timeoutMs: 15_000,
    });
    if (r.ok && r.data?.ok) {
      setErr('');
      setMsg(`已新建文件夹：${name}`);
      load(cwd).catch(() => {});
    } else {
      setMsg('');
      setErr(`新建文件夹失败：${opErr(r)}`);
    }
  };

  const remove = async (p: string, name: string, isDir: boolean) => {
    // P0：删除改为「放入回收站」，二次确认后仍可恢复；旧服务端（无回收站）保持旧文案
    const ok = window.confirm(trashSupported
      ? `确认将「${name}」放入回收站？\n${isDir ? '仅支持删除空目录（目录内有文件请先逐个处理）；' : ''}回收站中的内容可恢复；彻底删除或清空回收站仅队长可操作。`
      : `确认删除「${name}」？\n${isDir ? '仅可删除空目录，目录内有文件请先逐个删除。' : '此操作会直接删除文件，不可恢复。'}`);
    if (!ok) return;
    const r = await apiOr<any>(withLegacyAuth(`/api/share/delete?path=${encodeURIComponent(p)}`), {
      method: 'DELETE',
      timeoutMs: 15_000,
    });
    if (!r.ok) { setMsg(''); setErr(`删除失败：${opErr(r)}`); return; }
    setErr('');
    setMsg(r.data?.trashed === true ? `已放入回收站：${name}（可在「回收站」恢复）` : `已删除：${name}`);
    load(cwd).catch(() => {});
    if (tab === 'trash') loadTrash().catch(() => {});
  };

  const restore = async (t: TrashItem) => {
    setBusyId(t.id);
    const r = await apiOr<any>(withLegacyAuth('/api/share/trash/restore'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: t.id }),
      timeoutMs: 15_000,
    });
    setBusyId('');
    if (!r.ok) { setMsg(''); setTrashErr(opErr(r)); return; }
    setTrashErr('');
    const j = r.data || {};
    const renamed = j.renamedTo || j.path;
    setMsg(`已恢复：${t.path || t.name}${renamed && renamed !== t.path ? `（同名冲突，已改名为 ${renamed}）` : ''}`);
    await Promise.all([loadTrash().catch(() => {}), load(cwd).catch(() => {})]);
  };

  const purgeOne = async (t: TrashItem) => {
    if (!window.confirm(`彻底删除「${t.path || t.name}」？\n此操作不可恢复（仅队长可操作）。`)) return;
    setBusyId(t.id);
    const r = await apiOr<any>(withLegacyAuth('/api/share/trash/purge'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: t.id }),
      timeoutMs: 15_000,
    });
    setBusyId('');
    if (!r.ok) { setMsg(''); setTrashErr(opErr(r)); return; }
    setTrashErr('');
    setMsg(`已彻底删除：${t.path || t.name}`);
    loadTrash().catch(() => {});
  };

  const purgeAll = async () => {
    if (!trash.length) return;
    if (!window.confirm(`清空回收站（${trash.length} 项）？\n所有内容将被彻底删除，不可恢复。`)) return;
    setBusyId('__all__');
    const r = await apiOr<any>(withLegacyAuth('/api/share/trash/purge'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
      timeoutMs: 20_000,
    });
    setBusyId('');
    if (!r.ok) { setMsg(''); setTrashErr(opErr(r)); return; }
    setTrashErr('');
    const n = num(r.data?.removed ?? r.data?.count);
    setMsg(`已清空回收站${n ? `（${n} 项）` : ''}`);
    loadTrash().catch(() => {});
  };

  const copy = async (t: string) => {
    const ok = await copyText(t);
    if (ok) {
      setCopied(t);
      setTimeout(() => setCopied(''), 1500);
    } else {
      window.prompt('复制下面的地址', t);
    }
  };

  const switchTab = (t: 'files' | 'trash') => {
    setTab(t);
    setMsg('');
    setErr('');
    setTrashErr('');
  };

  // 面包屑导航
  const crumbs: { name: string; path: string }[] = cwd
    ? [{ name: '根目录', path: '' }, ...cwd.split('/').map((seg, i, arr) => ({
        name: seg,
        path: arr.slice(0, i + 1).join('/'),
      }))]
    : [{ name: '根目录', path: '' }];

  const isWan = !!info?.wan?.enabled;
  const chunkHint = info?.upload
    ? info.upload.resumable
      ? `支持大文件分片断点续传（${info.upload.chunkMb} MB/片，单文件 ≤ ${info.upload.maxFileMb} MB）`
      : '服务端未启用分片上传，将按普通方式上传'
    : '正在读取上传能力…';

  const finishedCount = tasks.filter((t) => t.status !== 'running').length;
  const runningCount = tasks.filter((t) => t.status === 'running').length;
  const trashHint = `删除的内容会先进入回收站，可恢复；${trashDays > 0 ? `保留 ${trashDays} 天后自动清理；` : '保留一段时间后自动清理；'}彻底删除与清空仅队长可操作。`;

  return (
    <div
      className={`view-share ${dragging ? 'dragging' : ''}`}
      onDragOver={(e) => { e.preventDefault(); if (!readOnly && !dragging) setDragging(true); }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
      }}
      onDrop={readOnly ? undefined : onDrop}
    >
      <div className="share-head">
        <div>
          <div className="share-title">共享文件库</div>
          <div className="dim small">
            网页存储目录 {root || '（读取中）'} · 全体成员可见 · {chunkHint}
          </div>
        </div>
        <div className="spacer" />
        <div className="share-tabs">
          <button className={`share-tab ${tab === 'files' ? 'on' : ''}`} onClick={() => switchTab('files')}>文件</button>
          {trashSupported && !readOnly && (
            <button className={`share-tab ${tab === 'trash' ? 'on' : ''}`} onClick={() => switchTab('trash')}>
              回收站{trash.length ? ` (${trash.length})` : ''}
            </button>
          )}
        </div>
        <div className="share-actions">
          {tab === 'files' ? (
            <>
              {!readOnly && (
                <>
                  <button className="primary" onClick={() => inputRef.current?.click()}>
                    {cwd ? '上传到当前目录' : '上传文件'}
                  </button>
                  <input ref={inputRef} type="file" multiple hidden onChange={onPick} />
                  <button className="small-btn" onClick={mkdir}>新建文件夹</button>
                </>
              )}
              <button className="small-btn" disabled={loading} onClick={() => load(cwd)}>{loading ? '刷新中…' : '刷新'}</button>
            </>
          ) : (
            <>
              <button className="small-btn" disabled={trashLoading} onClick={() => loadTrash()}>
                {trashLoading ? '读取中…' : '刷新'}
              </button>
              {isOwner && (
                <button className="small-btn danger" disabled={!trash.length || busyId === '__all__'} onClick={purgeAll}>
                  {busyId === '__all__' ? '清空中…' : '清空回收站'}
                </button>
              )}
            </>
          )}
        </div>
      </div>

      {isWan && tab === 'files' && (
        <div className="mw-banner info inline">
          <span className="banner-text">
            公网模式：Windows 共享（SMB）不可用，请用网页上传/下载；大文件支持断点续传，下载链接带会话票据，请勿外传。
          </span>
        </div>
      )}

      {dragging && (
        <div className="drop-overlay">
          <div>松开鼠标，上传到「{cwd || '根目录'}」</div>
        </div>
      )}

      {!isWan && tab === 'files' && info?.smb?.length ? (
        <div className="smb-box">
          <div className="smb-title">Windows 局域网共享（SMB）访问</div>
          <div className="smb-desc">在主机开启共享目录后，队员可在文件资源管理器地址栏直接访问：</div>
          {info.smb.map((t) => (
            <div key={t} className="smb-row">
              <code>{t}</code>
              <button className="mini" onClick={() => copy(t)}>
                {copied === t ? '已复制' : '复制'}
              </button>
            </div>
          ))}
          <div className="smb-tip dim small">提示：主机共享未开启时此地址不可访问；网页共享不受影响，两种模式可并存使用。</div>
        </div>
      ) : null}

      {tasks.length > 0 && (
        <div className="up-panel">
          <div className="up-head">
            <span className="up-title">上传队列</span>
            <span className="dim small">
              {runningCount > 0 ? `${runningCount} 个进行中` : `已完成 ${finishedCount} 个`}
            </span>
            <div className="spacer" />
            {finishedCount > 0 && (
              <button
                className="mini"
                onClick={() => setTasks((prev) => prev.filter((t) => t.status === 'running'))}
              >
                清理已完成
              </button>
            )}
          </div>
          {tasks.map((t) => (
            <div key={t.id} className={`up-item ${t.status}`}>
              <div className="up-row">
                <span className="up-name" title={t.name}>{t.name}</span>
                <span className="dim small">{fmtSize(t.loaded)} / {fmtSize(t.size)}</span>
                <span className="up-pct">{t.percent}%</span>
                {t.status === 'running' && (
                  <button className="mini danger" onClick={() => cancelTask(t.id)}>取消</button>
                )}
                {t.status === 'done' && <span className="tip small">完成{t.legacy ? '（普通上传）' : ''}</span>}
                {t.status === 'cancelled' && <span className="dim small">已取消</span>}
                {t.status === 'error' && <span className="err small" title={t.error}>{t.error || '上传失败'}</span>}
              </div>
              <div className="up-bar">
                <div className={`up-fill ${t.status}`} style={{ width: `${Math.max(2, t.percent)}%` }} />
              </div>
              {t.resumed && t.status === 'running' && (
                <div className="dim small">检测到未完成的上传，正在从断点续传…</div>
              )}
            </div>
          ))}
        </div>
      )}

      {msg && <div className="tip">{msg}</div>}
      {err && <div className="err">{err}</div>}

      {tab === 'files' ? (
        <>
          <div className="crumb-bar">
            {crumbs.map((c, i) => (
              <span key={c.path + i}>
                {i > 0 && <span className="crumb-sep">/</span>}
                {i === crumbs.length - 1
                  ? <span className="crumb-cur">{c.name}</span>
                  : <button className="crumb-link" onClick={() => setCwd(c.path)}>{c.name}</button>}
              </span>
            ))}
            <div className="spacer" />
            <span className="dim small">{dirs.length} 目录 · {files.length} 文件</span>
          </div>

          <div className="share-list">
            {dirs.map((d) => (
              <div key={d.path} className="share-item folder">
                <span className="share-ico folder-ico">DIR</span>
                <button className="share-info share-folder-open" title={`进入 ${d.name}`} onClick={() => setCwd(d.path)}>
                  <span className="share-name">{d.name}</span>
                  <span className="dim small">目录</span>
                </button>
                <div className="spacer" />
                {!readOnly && <button className="small-btn" onClick={() => rename(d.path, d.name)}>重命名</button>}
                {!readOnly && <button className="small-btn danger" onClick={() => remove(d.path, d.name, true)}>{trashSupported ? '放入回收站' : '删除'}</button>}
              </div>
            ))}
            {files.map((f) => (
              <div key={f.path} className="share-item">
                <span className="share-ico">{extOf(f.name)}</span>
                <div className="share-info">
                  <div className="share-name" title={f.name}>{f.name}</div>
                  <div className="dim small">{fmtSize(f.size)} · {fmtTime(f.mtime)}</div>
                </div>
                <div className="spacer" />
                {!readOnly && <button className="small-btn" onClick={() => rename(f.path, f.name)}>重命名</button>}
                {!readOnly && <button className="small-btn danger" onClick={() => remove(f.path, f.name, false)}>{trashSupported ? '放入回收站' : '删除'}</button>}
                <button className="small-btn" onClick={() => download(f.path)}>下载</button>
              </div>
            ))}
            {files.length === 0 && dirs.length === 0 && !err && (
              <div className="dim">{readOnly ? '当前目录为空。' : '当前目录为空：点击「上传文件」或把文件拖进本页即可存入。'}</div>
            )}
          </div>
        </>
      ) : (
        <>
          <div className="trash-hint dim small">{trashHint}</div>
          {trashErr && <div className="err">{trashErr}</div>}
          <div className="share-list">
            {trashLoading && trash.length === 0 && <div className="dim">正在读取回收站…</div>}
            {!trashLoading && trash.length === 0 && !trashErr && (
              <div className="dim">回收站为空：删除的文件会先放进这里，可恢复或彻底删除。</div>
            )}
            {trash.map((t) => (
              <div key={t.id} className="share-item trash-item">
                <span className="share-ico trash-ico">TRASH</span>
                <div className="share-info">
                  <div className="share-name" title={t.path}>{t.name || baseName(t.path)}</div>
                  <div className="dim small trash-meta">
                    <span className="trash-path" title={`原路径：${t.path}`}>原路径 {t.path}{t.dir ? '（目录）' : ''}</span>
                    <span> · {fmtSize(t.size)}</span>
                    <span> · 删除人 {t.deletedBy}</span>
                    <span> · {t.deletedAt ? fmtTime(t.deletedAt) : '时间未知'}</span>
                  </div>
                </div>
                <div className="spacer" />
                <button className="small-btn" disabled={busyId === t.id} onClick={() => restore(t)}>
                  {busyId === t.id ? '处理中…' : '恢复'}
                </button>
                {isOwner && (
                  <button className="small-btn danger" disabled={busyId === t.id} onClick={() => purgeOne(t)}>彻底删除</button>
                )}
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
