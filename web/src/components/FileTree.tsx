/**
 * FileTree.tsx —— 通用工作区文件树（code 可写；materials / paper 只读）
 *
 * 结构来自 GET /api/tree 的 groups：
 *   { dir, label, writable, dirs: DirNode[], files: FileNode[] }
 * 目录支持无限层级（服务端最多 8 层），默认全部展开。
 */
import React, { useMemo, useState } from 'react';
import { Icon } from './Icon';
import { langOf, extLabel } from '../lib/util';
import { api, withLegacyAuth, withAuthQuery } from '../lib/session';

export interface FileMeta { type?: 'file'; name: string; rel: string; size: number; text?: boolean }
export interface DirNode {
  type: 'dir';
  name: string;
  rel: string;
  children: { dirs: DirNode[]; files: FileMeta[] };
}
export interface TreeGroup {
  dir: string;
  label: string;
  writable: boolean;
  dirs: DirNode[];
  files: FileMeta[];
}

interface Props {
  onHide: () => void;
  tree: TreeGroup[];
  current: string;
  onSelect: (rel: string) => void;
  refreshTree: (select?: string) => Promise<void>;
  readOnly?: boolean;
}

const EXT_OPTIONS = [
  { v: '.md', label: 'Markdown' },
  { v: '.txt', label: '纯文本' },
  { v: '.py', label: 'Python' },
  { v: '.m', label: 'MATLAB' },
  { v: '.tex', label: 'LaTeX' },
  { v: '.json', label: 'JSON' },
  { v: '.csv', label: 'CSV' },
  { v: '.yml', label: 'YAML' },
  { v: '.html', label: 'HTML' },
];

/** 文件名里是否已带扩展名（带则不再拼下拉里的扩展名） */
function hasExtension(name: string): boolean {
  return /\.[A-Za-z0-9]{1,12}$/.test(name);
}

function FileRow({
  file,
  depth,
  readonly,
  current,
  onSelect,
}: {
  file: FileMeta;
  depth: number;
  readonly: boolean;
  current: string;
  onSelect: (rel: string) => void;
}) {
  const pad = { paddingLeft: 8 + depth * 14 };
  if (readonly) {
    if (file.text) {
      return (
        <button
          type="button"
          className={`ftree-file ro-file ${current === file.rel ? 'on' : ''}`}
          style={pad}
          onClick={() => onSelect(file.rel)}
          title={`只读查看：${file.rel}`}
        >
          <span className={`lang-tag lang-${langOf(file.rel)}`}>{extLabel(file.rel)}</span>
          <span className="ftree-name">{file.name}</span>
        </button>
      );
    }
    return (
      <a
        className="ftree-file"
        style={pad}
        href={withAuthQuery('/api/material', { rel: file.rel })}
        download={file.name}
        title={`下载 / 预览（只读）：${file.rel}`}
      >
        <span className={`lang-tag lang-${langOf(file.rel)}`}>{extLabel(file.rel)}</span>
        <span className="ftree-name">{file.name}</span>
      </a>
    );
  }
  return (
    <button
      type="button"
      className={`ftree-file ${current === file.rel ? 'on' : ''}`}
      style={pad}
      onClick={() => onSelect(file.rel)}
      title={file.rel}
    >
      <span className={`lang-tag lang-${langOf(file.rel)}`}>{extLabel(file.rel)}</span>
      <span className="ftree-name">{file.name}</span>
    </button>
  );
}

function DirView({
  node,
  depth,
  readonly,
  current,
  onSelect,
  collapsed,
  onToggle,
}: {
  node: DirNode;
  depth: number;
  readonly: boolean;
  current: string;
  onSelect: (rel: string) => void;
  collapsed: Set<string>;
  onToggle: (rel: string) => void;
}) {
  const open = !collapsed.has(node.rel);
  return (
    <div className="ftree-dir">
      <button
        type="button"
        className="ftree-dirname"
        style={{ paddingLeft: 4 + depth * 14 }}
        onClick={() => onToggle(node.rel)}
        title={open ? `折叠 ${node.rel}` : `展开 ${node.rel}`}
        aria-expanded={open}
      >
        <span className="ftree-caret">{open ? '▾' : '▸'}</span>
        <span className="ftree-name">{node.name}/</span>
      </button>
      {open && node.children.dirs.map((d) => (
        <DirView
          key={d.rel}
          node={d}
          depth={depth + 1}
          readonly={readonly}
          current={current}
          onSelect={onSelect}
          collapsed={collapsed}
          onToggle={onToggle}
        />
      ))}
      {open && node.children.files.map((f) => (
        <FileRow
          key={f.rel}
          file={f}
          depth={depth + 1}
          readonly={readonly}
          current={current}
          onSelect={onSelect}
        />
      ))}
    </div>
  );
}

export default function FileTree({ tree, current, onSelect, onHide, refreshTree, readOnly }: Props) {
  const [mode, setMode] = useState<'' | 'file' | 'folder'>('');
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [dir, setDir] = useState('code');
  const [name, setName] = useState('');
  const [ext, setExt] = useState('.md');
  const [folder, setFolder] = useState('');
  const [err, setErr] = useState('');
  const [folderErr, setFolderErr] = useState('');
  const [busy, setBusy] = useState<'' | 'file' | 'folder'>('');

  const groups = useMemo(() => (Array.isArray(tree) ? tree : []), [tree]);

  const toggle = (rel: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(rel)) next.delete(rel);
      else next.add(rel);
      return next;
    });
  };

  const createFile = async () => {
    if (busy) return;
    setErr('');
    const dirRel = dir.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    const raw = name.trim();
    if (!dirRel) { setErr('请输入目录，例如 code 或 code/子目录'); return; }
    if (!/^code(\/|$)/.test(dirRel)) { setErr('目录必须以 code 开头，例如 code 或 code/sub'); return; }
    if (dirRel.split('/').some((s) => !s || s === '.' || s === '..')) { setErr('目录不合法'); return; }
    if (!raw) { setErr('请输入文件名'); return; }
    if (/[\\/]/.test(raw)) { setErr('文件名不能包含 / 或 \\'); return; }
    if (/[<>:"|?*\x00-\x1f]/.test(raw) || /[ .]$/.test(raw)) { setErr('文件名包含非法字符'); return; }
    // 用户自己写了扩展名就不再拼下拉的扩展名
    const fileName = hasExtension(raw) ? raw : `${raw}${ext}`;
    const rel = `${dirRel}/${fileName}`;
    setBusy('file');
    try {
      const j = await api<{ ok: boolean; rel?: string; msg?: string }>(withLegacyAuth('/api/file'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rel }),
        timeoutMs: 10_000,
      });
      if (!j.ok) { setErr(j.msg || '创建失败'); return; }
      setName('');
      const created = j.rel || rel;
      await refreshTree(created);
      setMode(''); setCollapsed(new Set());
      onSelect(created);
    } catch (e: any) {
      setErr(e?.message || '创建文件失败');
    } finally {
      setBusy('');
    }
  };

  const createFolder = async () => {
    if (busy) return;
    setFolderErr('');
    let path = folder.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!path) { setFolderErr('请输入文件夹名称或路径'); return; }
    if (path !== 'code' && !path.startsWith('code/')) path = `code/${path}`;
    if (path === 'code') { setFolderErr('不能在 code 根目录本身新建文件夹'); return; }
    if (path.split('/').some((s) => !s || s === '.' || s === '..')) { setFolderErr('路径不合法'); return; }
    setBusy('folder');
    try {
      const j = await api<{ ok: boolean; rel?: string; msg?: string }>(withLegacyAuth('/api/folder'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rel: path }),
        timeoutMs: 10_000,
      });
      if (!j.ok) { setFolderErr(j.msg || '创建文件夹失败'); return; }
      setFolder('');
      // 不能用 refreshTree(rel)（那会把 rel 当文件选中）
      await refreshTree();
      setMode(''); setCollapsed(new Set());
    } catch (e: any) {
      setFolderErr(e?.message || '创建文件夹失败');
    } finally {
      setBusy('');
    }
  };

  return (
    <div className="ftree">
      <div className="wb-head"><b>项目文件</b><div className="spacer"/>
        <button className="wb-icon" title="刷新文件树" onClick={() => void refreshTree()}><Icon name="refresh" size={15}/></button>
        {!readOnly && <button className="wb-icon" title="新建文件或文件夹" aria-expanded={!!mode}
          onClick={() => setMode(mode ? '' : 'file')}><Icon name={mode ? 'close' : 'plus'}/></button>}
        <button className="wb-icon" title="收起文件栏" onClick={onHide}><Icon name="panel"/></button>
      </div>
      {!readOnly && mode && <div className="wb-create">
        <div className="wb-types">
          <button aria-pressed={mode === 'file'} disabled={!!busy} onClick={() => setMode('file')}>文件</button>
          <button aria-pressed={mode === 'folder'} disabled={!!busy} onClick={() => setMode('folder')}>文件夹</button>
        </div>
      {mode === 'file' && (
      <div className="ftree-new">
        <div className="ftree-new-title">新建文本文件</div>
        <input
          value={dir}
          placeholder="目录，如 code 或 code/子目录"
          onChange={(e) => { setDir(e.target.value); setErr(''); }}
          aria-label="新建文件的目录"
        />
        <div className="ftree-new-row">
          <input
            value={name}
            placeholder="文件名（可不写扩展名）"
            onChange={(e) => { setName(e.target.value); setErr(''); }}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) void createFile(); }}
            aria-label="文件名"
          />
          <select value={ext} onChange={(e) => setExt(e.target.value)} aria-label="扩展名">
            {EXT_OPTIONS.map((o) => <option key={o.v} value={o.v}>{o.v}</option>)}
          </select>
        </div>
        <button type="button" className="small-btn" onClick={() => { void createFile(); }} disabled={!!busy}>
          {busy === 'file' ? '创建中…' : '新建文件'}
        </button>
        {err && <div className="err small">{err}</div>}
      </div>
      )}

      {mode === 'folder' && (
      <div className="ftree-new">
        <div className="ftree-new-title">新建文件夹（仅 code/）</div>
        <div className="ftree-new-row">
          <input
            value={folder}
            placeholder="如 results 或 code/figures"
            onChange={(e) => { setFolder(e.target.value); setFolderErr(''); }}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) void createFolder(); }}
            aria-label="新建文件夹路径"
          />
        </div>
        <button type="button" className="small-btn" onClick={() => { void createFolder(); }} disabled={!!busy}>
          {busy === 'folder' ? '创建中…' : '新建文件夹'}
        </button>
        {folderErr && <div className="err small">{folderErr}</div>}
      </div>
      )}
      </div>}
      {groups.length === 0 && <div className="dim small">暂无文件</div>}

      {groups.map((g) => (
        <section className="ftree-group" key={g.dir}>
          <button className="ftree-grouplabel" title={g.dir} onClick={() => toggle(g.dir)} aria-expanded={!collapsed.has(g.dir)}>
            <Icon name={collapsed.has(g.dir) ? 'right' : 'down'} size={13}/><Icon name="folder" size={15}/>
            <span className="ftree-name">{(g.label || g.dir).replace('（只读）', '')}</span>
            <span className={`ftree-ro ${g.writable && !readOnly ? 'rw' : ''}`}>{g.writable && !readOnly ? '可写' : '只读'}</span>
          </button>
          {!collapsed.has(g.dir) && <>
          {g.dirs.map((d) => (
            <DirView
              key={d.rel}
              node={d}
              depth={0}
              readonly={!g.writable}
              current={current}
              onSelect={onSelect}
              collapsed={collapsed}
              onToggle={toggle}
            />
          ))}
          {g.files.map((f) => (
            <FileRow
              key={f.rel}
              file={f}
              depth={0}
              readonly={!g.writable}
              current={current}
              onSelect={onSelect}
            />
          ))}
          {!g.dirs.length && !g.files.length && <div className="dim small ftree-empty">（空）</div>}
          </>}
        </section>
      ))}

    </div>
  );
}
