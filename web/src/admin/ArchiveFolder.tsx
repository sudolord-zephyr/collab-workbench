import React from 'react';
import { Icon } from '../components/Icon';
import { api, fmtBytes, type ArchiveLocation, type ServerInfo } from './api';

interface PickerProps {
  start: string;
  windows: boolean;
  onClose: () => void;
  onPick: (dir: string) => void;
}

function FolderPicker({start, windows, onClose, onPick}: PickerProps) {
  const dialog = React.useRef<HTMLDialogElement>(null);
  const list = React.useRef<HTMLDivElement>(null);
  const [target, setTarget] = React.useState<string | null>(
    windows && !/^[a-z]:[\\/]/i.test(start) ? null : start || null,
  );
  const [view, setView] = React.useState<Awaited<ReturnType<typeof api.browseArchive>>>();
  const [error, setError] = React.useState('');
  const [busy, setBusy] = React.useState(true);
  const [query, setQuery] = React.useState('');
  const top = windows ? '此电脑' : '根目录';

  React.useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);

  React.useEffect(() => {
    let active = true;
    setBusy(true);
    setError('');
    setQuery('');
    api.browseArchive(target).then(next => {
      if (!active) return;
      setView(next);
      if (list.current) list.current.scrollTop = 0;
    }).catch(e => {
      if (active) setError(e instanceof Error ? e.message : '读取文件夹失败');
    }).finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, [target]);

  const shown = view?.folders.filter(item => item.name.toLowerCase().includes(query.trim().toLowerCase())) || [];
  return <dialog className="review-dialog archive-picker" ref={dialog}
    aria-labelledby="archive-picker-title" onCancel={onClose}>
    <div className="hub-section-head">
      <h3 id="archive-picker-title">选择归档文件夹</h3>
      <button type="button" className="hub-btn small" aria-label="关闭选择器" onClick={onClose}><Icon name="close"/></button>
    </div>
    <div className="archive-toolbar">
      <button type="button" className="hub-btn small" disabled={busy || target === null}
        onClick={() => setTarget(null)}><Icon name="server"/>{top}</button>
      <button type="button" className="hub-btn small" disabled={busy || !view?.dir || (!view.parent && !windows)}
        onClick={() => setTarget(view!.parent)}><Icon name="up"/>上一级</button>
      <div className="hub-field">
        <input type="search" placeholder="筛选文件夹" aria-label="筛选文件夹"
          value={query} onChange={e => setQuery(e.target.value)}/>
      </div>
    </div>
    <code className="archive-address">{view?.dir || (view ? top : target || top)}</code>
    {error && <div className="hub-error" role="alert">{error}</div>}
    <div className="archive-list" aria-busy={busy} ref={list}>
      {busy ? <p className="hub-hint" role="status">正在读取文件夹…</p>
        : shown.length ? shown.map(item =>
          <button type="button" key={item.path} onClick={() => setTarget(item.path)}>
            <Icon name={view?.dir ? 'folder' : 'server'}/><span>{item.name}</span><Icon name="right" size={14}/>
          </button>)
        : <p className="hub-hint">{query ? '没有匹配的文件夹' : error ? '请换一个位置或手动填写路径。' : '没有子文件夹，可以直接选择当前位置。'}</p>}
    </div>
    <div className="hub-modal-actions">
      <button type="button" className="hub-btn" onClick={onClose}>取消</button>
      <button type="button" className="hub-btn primary" disabled={busy || !view?.dir || !!error}
        onClick={() => onPick(view!.dir)}>选择此文件夹</button>
    </div>
  </dialog>;
}

interface Props {
  info: ServerInfo;
  onSaved: (next: ArchiveLocation) => void;
}

export default function ArchiveFolder({info, onSaved}: Props) {
  const [dir, setDir] = React.useState(info.archiveDir);
  const [picking, setPicking] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState('');
  const dirty = dir.trim() !== info.archiveDir;
  const pathInput = React.useRef<HTMLInputElement>(null);
  React.useLayoutEffect(() => {
    // After a pick, keep the selected folder name visible on narrow screens.
    const input = pathInput.current;
    if (input && document.activeElement !== input) input.scrollLeft = input.scrollWidth;
  }, [dir]);
  const update = (path: string) => { setDir(path); setError(''); };
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving || !dirty || !dir.trim()) return;
    setSaving(true);
    setError('');
    try {
      const result = await api.saveArchiveDir(dir.trim());
      update(result.archiveDir);
      onSaved(result);
    } catch (e) {
      setError(e instanceof Error ? e.message : '保存归档位置失败');
    } finally { setSaving(false); }
  };

  return <section className="hub-config-section archive-settings">
    <div className="archive-current">
      <span className="hub-symbol"><Icon name="folder" size={23}/></span>
      <div>
        <h3>当前归档位置</h3>
        <code>{info.archiveDir}</code>
      </div>
      <span className="archive-space">{info.archiveFree < 0 ? '目录不可用' : '可用 ' + fmtBytes(info.archiveFree)}</span>
    </div>
    <form className="hub-form" onSubmit={save}>
      <div className="hub-field">
        <label htmlFor="archive-location">压缩包保存到</label>
        <div className="archive-path">
          <input id="archive-location" ref={pathInput} value={dir} disabled={saving} spellCheck={false}
            aria-describedby="archive-help" onChange={e => update(e.target.value)}
            placeholder="输入管理主机上的完整文件夹路径" autoComplete="off"/>
          <button type="button" className="hub-btn" disabled={saving} onClick={() => setPicking(true)}>
            <Icon name="folder"/>选择文件夹
          </button>
        </div>
        <div className="hub-hint" id="archive-help">可直接粘贴完整路径。保存时会创建缺少的文件夹，并检查写入权限。</div>
      </div>
      {error && <div className="hub-error" role="alert">{error}</div>}
      <div className="archive-note">
        <Icon name="stack" size={17}/>
        <span>保存后，新的归档 ZIP 会存到这里。已有压缩包留在原处，可在「工作台 → 已归档」查看路径。</span>
      </div>
      <div className="hub-modal-actions">
        <button type="button" className="hub-btn" aria-label="恢复默认" title={info.defaultArchiveDir}
          onClick={() => update(info.defaultArchiveDir)} disabled={saving || dir === info.defaultArchiveDir}>恢复默认</button>
        <button type="submit" className="hub-btn primary" disabled={saving || !dirty || !dir.trim()}>
          {saving ? '正在保存…' : '保存归档位置'}
        </button>
      </div>
    </form>
    {picking && <FolderPicker start={dir.trim() || info.archiveDir} windows={info.platform === 'win32'}
      onClose={() => setPicking(false)} onPick={folder => {update(folder);setPicking(false);}}/>}
  </section>;
}
