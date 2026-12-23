/**
 * Docs.tsx —— 文档区列表（富文本文档）
 *
 * 列表 / 新建 / 改名 / 导出 docx / 删除（仅队长）/ 从 docx 导入。
 * 打开某篇文档后交给 RichDoc（Tiptap + Yjs 协同编辑）。
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { getSession } from '../lib/session';
import {
  createDoc, deleteDoc, downloadBlob, exportDocx, getDocHtml, importDocxFile,
  listDocs, renameDoc, type DocMeta,
} from '../lib/docs';
import { fmtBytes } from '../lib/util';
import type { UserLite } from '../App';
import '../docs.css';

// 编辑器（Tiptap + yjs）单独懒加载：只看列表时不下载富文本栈
const RichDoc = React.lazy(() => import('./RichDoc'));

interface Props {
  user: UserLite;
  readOnly?: boolean;
}

interface OpenDoc {
  id: string;
  title: string;
  initialHtml?: string;
}

function fmtTime(iso: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  try {
    return d.toLocaleString('zh-CN', { hour12: false });
  } catch {
    return d.toISOString().replace('T', ' ').slice(0, 19);
  }
}

export default function Docs({ user, readOnly }: Props) {
  const [docs, setDocs] = useState<DocMeta[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadErr, setLoadErr] = useState('');
  const [err, setErr] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState('');
  const [newTitle, setNewTitle] = useState('未命名文档');
  const [open, setOpen] = useState<OpenDoc | null>(null);
  const [rename, setRename] = useState<{ doc: DocMeta; value: string } | null>(null);
  const [renameErr, setRenameErr] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);

  // 角色以会话 / App 传入为准：删除按钮仅队长可见（服务端另有 403 兜底）
  const role = user.role || getSession()?.user.role || 'member';
  const isOwner = role === 'owner';

  const load = useCallback(async () => {
    setLoading(true);
    setLoadErr('');
    try {
      const list = await listDocs();
      setDocs(list);
    } catch (e: any) {
      setLoadErr(e?.message || '加载文档列表失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const create = async () => {
    if (busy) return;
    const title = newTitle.trim() || '未命名文档';
    if (title.length > 80) {
      setErr('标题不能超过 80 个字符');
      return;
    }
    setErr('');
    setNote('');
    setBusy('正在创建文档…');
    try {
      const doc = await createDoc(title);
      setNewTitle('未命名文档');
      setDocs((prev) => [doc, ...prev.filter((x) => x.id !== doc.id)]);
      setOpen({ id: doc.id, title: doc.title });
    } catch (e: any) {
      setErr(e?.message || '创建文档失败');
    } finally {
      setBusy('');
    }
  };

  const pickDocx = () => {
    if (busy) return;
    fileRef.current?.click();
  };

  const onDocxFile = async (file?: File) => {
    if (!file || busy) return;
    setErr('');
    setNote('');
    setBusy('正在解析 docx…');
    try {
      const imported = await importDocxFile(file, '导入文档');
      setBusy('正在创建文档…');
      const doc = await createDoc(imported.title || '导入文档');
      setDocs((prev) => [doc, ...prev.filter((x) => x.id !== doc.id)]);
      setOpen({ id: doc.id, title: doc.title, initialHtml: imported.html });
      if (imported.warnings.length) {
        setNote(`已导入，部分 Word 样式已简化：${imported.warnings.join('；')}`);
      }
    } catch (e: any) {
      setErr(e?.message || '导入 docx 失败');
    } finally {
      setBusy('');
    }
  };

  const doRename = async () => {
    if (!rename || busy) return;
    const value = rename.value.trim();
    if (!value) {
      setRenameErr('标题不能为空');
      return;
    }
    if (value.length > 80) {
      setRenameErr('标题不能超过 80 个字符');
      return;
    }
    setRenameErr('');
    setBusy('正在改名…');
    try {
      const doc = await renameDoc(rename.doc.id, value);
      setDocs((prev) => prev.map((x) => (x.id === rename.doc.id
        ? { ...x, title: doc?.title || value }
        : x)));
      setRename(null);
    } catch (e: any) {
      setRenameErr(e?.message || '改名失败');
    } finally {
      setBusy('');
    }
  };

  const remove = async (d: DocMeta) => {
    if (busy) return;
    if (!window.confirm(`确认删除文档「${d.title}」？删除后可在工作区 trash/ 中找回。`)) return;
    setErr('');
    setNote('');
    setBusy('正在删除文档…');
    try {
      await deleteDoc(d.id);
      setDocs((prev) => prev.filter((x) => x.id !== d.id));
      if (open?.id === d.id) setOpen(null);
    } catch (e: any) {
      setErr(e?.message || '删除文档失败');
    } finally {
      setBusy('');
    }
  };

  const exportOne = async (d: DocMeta) => {
    if (busy) return;
    setErr('');
    setNote('');
    setBusy('正在导出 docx…');
    try {
      const html = await getDocHtml(d.id);
      if (!html.trim()) throw new Error('该文档还没有保存过快照，请先打开文档编辑后再导出');
      const { blob, filename } = await exportDocx(d.id, html, d.title);
      downloadBlob(blob, filename);
      setNote('docx 已开始下载');
    } catch (e: any) {
      setErr(e?.message || '导出失败');
    } finally {
      setBusy('');
    }
  };

  /* ---------------- 打开文档后：全屏编辑器 ---------------- */
  if (open) {
    return (
      <div className="wb-doc-layout">
        <aside className="wb-doc-list">
          <b>项目文档</b>
          {docs.map(doc => <button key={doc.id} className={doc.id === open.id ? 'on' : ''}
            title={doc.title} onClick={() => {
              if (doc.id !== open.id) setOpen({ id: doc.id, title: doc.title });
            }}>{doc.title}</button>)}
          <button onClick={() => { setOpen(null); void load(); }}>全部文档</button>
        </aside>
        <div className="wb-doc-body">
      <React.Suspense fallback={(
        <div className="mw-empty">
          <p className="dim">正在加载富文本编辑器…</p>
        </div>
      )}>
        <RichDoc
          key={open.id}
          docId={open.id}
          title={open.title}
          user={user}
          readOnly={readOnly}
          initialHtml={open.initialHtml}
          onBack={() => {
            setOpen(null);
            setNote('');
            void load();
          }}
        />
      </React.Suspense>
        </div>
      </div>
    );
  }

  return (
    <div className="docs-view">
      <div className="docs-head">
        <div className="docs-title">文档</div>
        <span className="dim small">{docs.length ? `共 ${docs.length} 篇` : ''}</span>
        <div className="spacer" />
        <button type="button" className="small-btn" onClick={() => { void load(); }} disabled={loading}>
          {loading ? '刷新中…' : '刷新'}
        </button>
      </div>

      {readOnly ? (
        <div className="dim small readonly-hint">访客只读：可查看文档内容，不能新建、导入、改名、导出或删除。</div>
      ) : (
        <div className="docs-actions">
          <input
            className="docs-new-input"
            value={newTitle}
            maxLength={80}
            placeholder="新文档标题"
            onChange={(e) => setNewTitle(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) void create(); }}
            aria-label="新文档标题"
          />
          <button type="button" className="primary" onClick={() => { void create(); }} disabled={!!busy}>＋ 新建文档</button>
          <button type="button" className="small-btn" onClick={pickDocx} disabled={!!busy}>⬆ 导入 docx</button>
          <input
            ref={fileRef}
            type="file"
            accept=".docx"
            style={{ display: 'none' }}
            onChange={(e) => {
              const f = e.target.files && e.target.files[0];
              void onDocxFile(f || undefined);
              e.target.value = '';
            }}
          />
        </div>
      )}

      {busy && (
        <div className="docs-busy">
          <span className="dot pending" />
          {busy}
        </div>
      )}
      {note && (
        <div className="docs-note">
          <span>{note}</span>
          <button type="button" className="mini" onClick={() => setNote('')}>关闭</button>
        </div>
      )}
      {err && (
        <div className="docs-err" role="alert">
          <span>{err}</span>
          <button type="button" className="mini" onClick={() => setErr('')}>关闭</button>
        </div>
      )}

      {loadErr && (
        <div className="docs-err" role="alert">
          <span>加载文档列表失败：{loadErr}</span>
          <button type="button" className="mini" onClick={() => { void load(); }}>重试</button>
        </div>
      )}

      {loading && !docs.length && <div className="docs-empty dim">正在加载文档列表…</div>}

      {!loading && !loadErr && !docs.length && (
        <div className="docs-empty">
          <p>还没有文档。</p>
          <p className="dim small">{readOnly ? '当前还没有文档。' : '点击「新建文档」创建，或「导入 docx」把 Word 文档转成可协同编辑的富文本。'}</p>
        </div>
      )}

      <div className="docs-list">
        {docs.map((d) => (
          <div className="docs-item" key={d.id}>
            <button
              type="button"
              className="docs-open"
              onClick={() => { setErr(''); setNote(''); setOpen({ id: d.id, title: d.title }); }}
              title="打开文档（多人实时协同编辑）"
            >
              <span className="docs-ico">DOC</span>
              <span className="docs-info">
                <span className="docs-name">{d.title}</span>
                <span className="docs-meta">更新于 {fmtTime(d.updatedAt)} · {fmtBytes(d.size)}</span>
              </span>
            </button>
            {!readOnly && (
              <div className="docs-ops">
                <button type="button" className="small-btn" onClick={() => { setRenameErr(''); setRename({ doc: d, value: d.title }); }}>改名</button>
                <button type="button" className="small-btn" onClick={() => { void exportOne(d); }} disabled={!!busy}>导出</button>
                {isOwner && (
                  <button type="button" className="small-btn danger" onClick={() => { void remove(d); }} disabled={!!busy}>删除</button>
                )}
              </div>
            )}
          </div>
        ))}
      </div>

      {rename && (
        <div className="docs-mask" onClick={() => { if (!busy) setRename(null); }}>
          <div className="docs-modal" onClick={(e) => e.stopPropagation()}>
            <div className="docs-modal-title">重命名文档</div>
            <input
              autoFocus
              value={rename.value}
              maxLength={80}
              onChange={(e) => setRename({ ...rename, value: e.target.value })}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return;
                if (e.key === 'Enter') void doRename();
                if (e.key === 'Escape') setRename(null);
              }}
              aria-label="文档标题"
            />
            {renameErr && <div className="err">{renameErr}</div>}
            <div className="docs-modal-actions">
              <button type="button" className="small-btn" onClick={() => setRename(null)} disabled={!!busy}>取消</button>
              <button type="button" className="primary" onClick={() => { void doRename(); }} disabled={!!busy}>确定</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
