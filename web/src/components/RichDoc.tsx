/**
 * RichDoc.tsx —— 富文本文档协同编辑器（Tiptap + Yjs）
 *
 * 与 server/collab.js 配对：房间 `docs/<id>`，正文是 Yjs XML 片段（y-prosemirror）。
 * - 连接/同步状态与代码编辑器一致（同步中 / 已同步 / 离线重连）
 * - 自动保存：本地改动 500ms 防抖后 POST /api/docs/:id/snapshot（仅同步完成后）
 * - 页面卸载前用 keepalive fetch 兜底 flush 一次
 * - 导出 docx：editor.getHTML() → 后端 html-to-docx → blob 下载
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import Collaboration from '@tiptap/extension-collaboration';
import CollaborationCursor from '@tiptap/extension-collaboration-cursor';
import Underline from '@tiptap/extension-underline';
import Link from '@tiptap/extension-link';
import Image from '@tiptap/extension-image';
import Table from '@tiptap/extension-table';
import TableRow from '@tiptap/extension-table-row';
import TableCell from '@tiptap/extension-table-cell';
import TableHeader from '@tiptap/extension-table-header';
import TextAlign from '@tiptap/extension-text-align';
import Highlight from '@tiptap/extension-highlight';
import TaskList from '@tiptap/extension-task-list';
import TaskItem from '@tiptap/extension-task-item';
import Placeholder from '@tiptap/extension-placeholder';
import { CollabConn, type CollabStatus } from '../lib/yroom';
import { downloadBlob, exportDocx, snapshotBeacon, snapshotDoc } from '../lib/docs';
import type { UserLite } from '../App';

interface Props {
  docId: string;
  title: string;
  user: UserLite;
  /** 从 docx 导入时作为首次内容（仅在协同文档为空时插入） */
  initialHtml?: string;
  onBack: () => void;
  readOnly?: boolean;
}

const MAX_IMAGE_BYTES = 2 * 1024 * 1024;

function syncView(st: CollabStatus): { cls: string; text: string; title: string } {
  switch (st) {
    case 'open':
      return { cls: 'ok', text: '已同步', title: '协同编辑已连接，改动实时同步给队友' };
    case 'syncing':
      return { cls: 'busy', text: '同步中…', title: '正在获取最新内容' };
    case 'connecting':
      return { cls: 'busy', text: '连接中…', title: '正在连接协同服务' };
    case 'offline':
      return { cls: 'warn', text: '离线重连中', title: '网络中断：编辑内容暂存本地，恢复后自动同步' };
    case 'error':
      return { cls: 'err', text: '同步已停止', title: '登录失效或鉴权失败，请重新登录' };
    default:
      return { cls: '', text: '已断开', title: '协同连接已关闭' };
  }
}

type SaveState = 'idle' | 'saving' | 'saved' | 'error';

function TB({
  title,
  active,
  disabled,
  onClick,
  children,
  wide,
}: {
  title: string;
  active?: boolean;
  disabled?: boolean;
  onClick: () => void;
  children: React.ReactNode;
  wide?: boolean;
}) {
  return (
    <button
      type="button"
      className={`rd-btn${active ? ' on' : ''}${wide ? ' wide' : ''}`}
      title={title}
      aria-label={title}
      aria-pressed={active ? 'true' : 'false'}
      disabled={disabled}
      onMouseDown={(e) => e.preventDefault()}
      onClick={onClick}
    >
      {children}
    </button>
  );
}

export default function RichDoc({ docId, title, user, initialHtml, onBack, readOnly }: Props) {
  const hostRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<Editor | null>(null);
  const connRef = useRef<CollabConn | null>(null);
  const saveTimerRef = useRef<number | null>(null);
  const lastSavedRef = useRef('');
  const seededRef = useRef(false);
  const initialHtmlRef = useRef(initialHtml || '');
  const imageInputRef = useRef<HTMLInputElement>(null);
  const [sync, setSync] = useState<CollabStatus>('connecting');
  const [ready, setReady] = useState(false);
  const [saveState, setSaveState] = useState<SaveState>('idle');
  const [savedAt, setSavedAt] = useState('');
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState('');
  const [, force] = React.useReducer((x) => x + 1, 0);

  const doSave = useCallback(
    async (html: string) => {
      if (!html || html === lastSavedRef.current) return;
      setSaveState('saving');
      try {
        await snapshotDoc(docId, html);
        lastSavedRef.current = html;
        setSaveState('saved');
        setSavedAt(new Date().toLocaleTimeString('zh-CN', { hour12: false }));
      } catch {
        // 只提示，不弹窗打断编辑
        setSaveState('error');
      }
    },
    [docId],
  );

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return undefined;
    setSync('connecting');
    setReady(false);
    lastSavedRef.current = '';
    seededRef.current = false;

    const conn = new CollabConn(`docs/${docId}`, { name: user.name, color: user.color });
    connRef.current = conn;

    const editor = new Editor({
      element: host,
      editable: !readOnly,
      extensions: [
        StarterKit.configure({ history: false }),
        Collaboration.configure({ document: conn.ydoc }),
        CollaborationCursor.configure({
          provider: { awareness: conn.awareness },
          user: { name: user.name, color: user.color },
        }),
        Underline,
        Link.configure({
          openOnClick: false,
          autolink: true,
          linkOnPaste: true,
          HTMLAttributes: { rel: 'noopener noreferrer', target: '_blank' },
        }),
        Image.configure({ inline: false, allowBase64: true }),
        Table.configure({ resizable: false }),
        TableRow,
        TableCell,
        TableHeader,
        TextAlign.configure({ types: ['heading', 'paragraph'] }),
        Highlight,
        TaskList,
        TaskItem.configure({ nested: true }),
        Placeholder.configure({ placeholder: '开始撰写文档…' }),
      ],
      editorProps: {
        attributes: { class: 'rd-prose', spellcheck: 'false' },
      },
      onTransaction: () => force(),
      onUpdate: () => {
        if (readOnly) return;
        // 未完成首次全量同步前不写快照：避免把空内容覆盖到服务端
        if (!conn.synced) return;
        const html = editor.getHTML();
        if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = window.setTimeout(() => {
          saveTimerRef.current = null;
          void doSave(html);
        }, 500);
      },
    });
    editorRef.current = editor;
    setReady(true);

    /** 导入的 docx：等首次同步完成后，仅在文档为空时灌入初始内容 */
    const seed = () => {
      if (readOnly) return;
      const html = initialHtmlRef.current;
      if (!html || seededRef.current) return;
      seededRef.current = true;
      if (!editor.isEmpty) return; // 队友已经写了内容，不覆盖
      try {
        editor.commands.setContent(html, true);
      } catch {
        setMsg('导入内容插入失败，请尝试重新导入');
      }
    };

    conn.onStatus = (st) => {
      setSync(st);
      if (st === 'open') seed();
    };
    conn.onSynced = () => {
      setSync('open');
      seed();
    };
    conn.connect();

    // 页面卸载 / 切到后台：用 keepalive fetch 兜底保存（失败可忽略）
    let beaconed = false;
    const onUnload = () => {
      if (readOnly) return;
      if (beaconed) return;
      const ed = editorRef.current;
      if (!ed) return;
      const html = ed.getHTML();
      if (!html || html === lastSavedRef.current) return;
      beaconed = true;
      snapshotBeacon(docId, html);
    };
    window.addEventListener('beforeunload', onUnload);
    window.addEventListener('pagehide', onUnload);

    return () => {
      window.removeEventListener('beforeunload', onUnload);
      window.removeEventListener('pagehide', onUnload);

      // 组件卸载（返回列表）：把未落盘的防抖内容再保存一次
      if (!readOnly && saveTimerRef.current) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
        const ed = editorRef.current;
        if (ed && conn.synced) {
          const html = ed.getHTML();
          if (html && html !== lastSavedRef.current) {
            void snapshotDoc(docId, html).catch(() => { /* 失败可忽略 */ });
          }
        }
      }

      conn.onStatus = undefined;
      conn.onSynced = undefined;
      try { editor.destroy(); } catch { /* noop */ }
      try { conn.destroy(); } catch { /* noop */ }
      editorRef.current = null;
      connRef.current = null;
    };
    // user 只在文档打开时确定（切换身份会重新挂载文档视图）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docId, doSave, readOnly]);

  /* ---------------- 工具栏动作 ---------------- */

  const ed = editorRef.current;
  const chain = () => ed!.chain().focus();

  const setLink = () => {
    if (!ed) return;
    const prev = String(ed.getAttributes('link').href || '');
    const input = window.prompt('请输入链接地址（留空则移除链接）', prev || 'https://');
    if (input === null) return;
    const v = input.trim();
    if (!v) {
      ed.chain().focus().extendMarkRange('link').unsetLink().run();
      return;
    }
    const href = /^(https?:\/\/|mailto:|#|\/)/i.test(v) ? v : `https://${v}`;
    ed.chain().focus().extendMarkRange('link').setLink({ href }).run();
  };

  const pickImage = () => {
    setMsg('');
    imageInputRef.current?.click();
  };

  const onImageFile = (file?: File) => {
    if (!file) return;
    setMsg('');
    if (!/^image\//i.test(file.type)) {
      setMsg('请选择图片文件（png / jpg / gif / webp）');
      return;
    }
    if (file.size > MAX_IMAGE_BYTES) {
      setMsg('图片超过 2MB，请压缩后再插入');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const src = String(reader.result || '');
      if (!/^data:image\//i.test(src)) {
        setMsg('图片读取失败，请重试');
        return;
      }
      ed?.chain().focus().setImage({ src }).run();
    };
    reader.onerror = () => setMsg('图片读取失败，请重试');
    reader.readAsDataURL(file);
  };

  const doExport = async () => {
    if (!ed || busy) return;
    setMsg('');
    setBusy('正在生成 docx…');
    try {
      const { blob, filename } = await exportDocx(docId, ed.getHTML(), title);
      downloadBlob(blob, filename);
    } catch (e: any) {
      setMsg(e?.message || '导出失败，请稍后重试');
    } finally {
      setBusy('');
    }
  };

  const onBackClick = () => {
    // 离开前尽快落一次盘（组件卸载里还有兜底）
    if (ed && !readOnly) {
      const html = ed.getHTML();
      if (html && html !== lastSavedRef.current) void snapshotDoc(docId, html).catch(() => {});
    }
    onBack();
  };

  const sv = syncView(sync);
  const saveText =
    saveState === 'saving' ? '保存中…'
      : saveState === 'saved' ? `已保存${savedAt ? ` ${savedAt}` : ''}`
        : saveState === 'error' ? '快照保存失败（正文仍在协同文档中）'
          : '';

  return (
    <div className="rd-wrap">
      <div className="rd-head">
        <button type="button" className="small-btn" onClick={onBackClick} title="返回文档列表">← 返回列表</button>
        <span className="rd-title" title={title}>{title}</span>
        <span className={`sync-tag ${sv.cls}`} title={sv.title}>
          <span className={`dot ${sync === 'open' ? 'ok' : sync === 'offline' ? 'pending' : ''}`} />
          {sv.text}
        </span>
        {saveText && (
          <span className={`rd-save ${saveState === 'error' ? 'err' : 'dim'}`} title="自动保存状态">{saveText}</span>
        )}
        <div className="spacer" />
        {busy && <span className="dim small">{busy}</span>}
        {!readOnly && (
          <button
            type="button"
            className="small-btn"
            onClick={doExport}
            disabled={!ready || !!busy}
            title="导出为 Word 文档（docx）"
          >⬇ 导出 docx</button>
        )}
      </div>

      {msg && (
        <div className="rd-msg" role="alert">
          <span>{msg}</span>
          <button type="button" className="mini" onClick={() => setMsg('')}>关闭</button>
        </div>
      )}

      {readOnly ? (
        <div className="dim small readonly-hint">访客只读：可查看文档内容，不能编辑、插入或导出。</div>
      ) : ed && ready ? (
        <div className="rd-toolbar" role="toolbar" aria-label="文档工具栏">
          <TB title="撤销（Ctrl+Z）" disabled={!ed.can().undo()} onClick={() => chain().undo().run()}>↶</TB>
          <TB title="重做（Ctrl+Y）" disabled={!ed.can().redo()} onClick={() => chain().redo().run()}>↷</TB>
          <span className="rd-sep" />
          <TB title="一级标题" active={ed.isActive('heading', { level: 1 })} onClick={() => chain().toggleHeading({ level: 1 }).run()}>H1</TB>
          <TB title="二级标题" active={ed.isActive('heading', { level: 2 })} onClick={() => chain().toggleHeading({ level: 2 }).run()}>H2</TB>
          <TB title="三级标题" active={ed.isActive('heading', { level: 3 })} onClick={() => chain().toggleHeading({ level: 3 }).run()}>H3</TB>
          <TB title="正文段落" active={ed.isActive('paragraph')} onClick={() => chain().setParagraph().run()}>正文</TB>
          <span className="rd-sep" />
          <TB title="加粗（Ctrl+B）" active={ed.isActive('bold')} onClick={() => chain().toggleBold().run()}><b>B</b></TB>
          <TB title="斜体（Ctrl+I）" active={ed.isActive('italic')} onClick={() => chain().toggleItalic().run()}><i>I</i></TB>
          <TB title="下划线（Ctrl+U）" active={ed.isActive('underline')} onClick={() => chain().toggleUnderline().run()}><u>U</u></TB>
          <TB title="删除线" active={ed.isActive('strike')} onClick={() => chain().toggleStrike().run()}><s>S</s></TB>
          <TB title="高亮" active={ed.isActive('highlight')} onClick={() => chain().toggleHighlight().run()}>🖍</TB>
          <span className="rd-sep" />
          <TB title="无序列表" active={ed.isActive('bulletList')} onClick={() => chain().toggleBulletList().run()}>• 列表</TB>
          <TB title="有序列表" active={ed.isActive('orderedList')} onClick={() => chain().toggleOrderedList().run()}>1. 列表</TB>
          <TB title="任务清单" active={ed.isActive('taskList')} onClick={() => chain().toggleTaskList().run()}>☑ 任务</TB>
          <TB title="引用" active={ed.isActive('blockquote')} onClick={() => chain().toggleBlockquote().run()}>❝ 引用</TB>
          <TB title="代码块" active={ed.isActive('codeBlock')} onClick={() => chain().toggleCodeBlock().run()}>{'</>'}</TB>
          <span className="rd-sep" />
          <TB title="插入 3×3 表格" onClick={() => chain().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run()}>⊞ 表格</TB>
          <TB title="在下方增加一行" disabled={!ed.isActive('table')} onClick={() => chain().addRowAfter().run()}>＋行</TB>
          <TB title="在右侧增加一列" disabled={!ed.isActive('table')} onClick={() => chain().addColumnAfter().run()}>＋列</TB>
          <TB title="删除当前行" disabled={!ed.isActive('table')} onClick={() => chain().deleteRow().run()}>－行</TB>
          <TB title="删除当前列" disabled={!ed.isActive('table')} onClick={() => chain().deleteColumn().run()}>－列</TB>
          <TB title="删除整个表格" disabled={!ed.isActive('table')} onClick={() => chain().deleteTable().run()}>删表</TB>
          <span className="rd-sep" />
          <TB title="插入 / 编辑链接" active={ed.isActive('link')} onClick={setLink}>🔗 链接</TB>
          <TB title="插入本地图片（≤2MB）" onClick={pickImage}>🖼 图片</TB>
          <span className="rd-sep" />
          <TB title="左对齐" active={ed.isActive({ textAlign: 'left' })} onClick={() => chain().setTextAlign('left').run()}>左</TB>
          <TB title="居中" active={ed.isActive({ textAlign: 'center' })} onClick={() => chain().setTextAlign('center').run()}>中</TB>
          <TB title="右对齐" active={ed.isActive({ textAlign: 'right' })} onClick={() => chain().setTextAlign('right').run()}>右</TB>
          <TB title="两端对齐" active={ed.isActive({ textAlign: 'justify' })} onClick={() => chain().setTextAlign('justify').run()}>两端</TB>
          <span className="rd-sep" />
          <TB title="清除格式（标记与块级样式）" onClick={() => chain().unsetAllMarks().clearNodes().run()}>清格式</TB>
          <input
            ref={imageInputRef}
            type="file"
            accept="image/png,image/jpeg,image/gif,image/webp"
            style={{ display: 'none' }}
            onChange={(e) => {
              const f = e.target.files?.[0] || undefined;
              onImageFile(f);
              e.target.value = '';
            }}
          />
        </div>
      ) : (
        <div className="rd-toolbar rd-toolbar-loading dim">正在加载编辑器…</div>
      )}

      <div className="rd-scroll">
        <div ref={hostRef} className="rd-host" />
      </div>
    </div>
  );
}
