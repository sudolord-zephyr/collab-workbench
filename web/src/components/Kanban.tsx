import React, { useEffect, useState } from 'react';
import { biz, KanbanCard } from '../lib/ws';

const COLS = [
  { key: 'todo', label: '待办', color: 'var(--board-todo, #7f8c8d)' },
  { key: 'doing', label: '进行中', color: 'var(--board-doing, #2980b9)' },
  { key: 'review', label: '待验', color: 'var(--board-review, #f39c12)' },
  { key: 'done', label: '完成', color: 'var(--board-done, #27ae60)' },
];

export default function Kanban({ readOnly }: { readOnly?: boolean }) {
  const [, force] = React.useReducer((x) => x + 1, 0);
  useEffect(() => biz.subscribe(() => force()), []);
  const [title, setTitle] = useState('');
  const [tag, setTag] = useState('');
  const [owner, setOwner] = useState('');

  useEffect(() => {
    if (!owner && biz.state.me) setOwner(biz.state.me.nick);
  }, [biz.state.me, owner]);

  const add = () => {
    const t = title.trim();
    if (!t) return;
    biz.send('kanban:add', { title: t, owner, tag });
    setTitle('');
  };

  const move = (c: KanbanCard, step: number) => {
    const i = COLS.findIndex((x) => x.key === c.col);
    const ni = i + step;
    if (ni < 0 || ni >= COLS.length) return;
    biz.send('kanban:move', { id: c.id, col: COLS[ni].key });
  };

  return (
    <div className="view-kanban">
      {readOnly ? (
        <div className="dim small readonly-hint">访客只读：可查看任务看板，不能添加、移动或删除卡片。</div>
      ) : (
        <div className="kanban-add">
          <input value={title} placeholder="任务内容（谁负责什么）" onChange={(e) => setTitle(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && add()} />
          <input className="tag" value={tag} placeholder="标签（可选）" onChange={(e) => setTag(e.target.value)} />
          <select value={owner} onChange={(e) => setOwner(e.target.value)}>
            <option value="">指派…</option>
            {/* 成员含 role/online：指派下拉在线优先，离线成员标注（仍是有效队员，可指派） */}
            {biz.state.users.slice().sort((a, b) => Number(b.online) - Number(a.online))
              .map((u) => <option key={u.name} value={u.name}>{u.name}{u.online ? '' : '（离线）'}</option>)}
          </select>
          <button className="primary" onClick={add}>加卡片</button>
        </div>
      )}
      <div className="kanban-cols">
        {COLS.map((col) => {
          const cards = biz.state.kanban.filter((c) => c.col === col.key);
          return (
            <div key={col.key} className="kb-col">
              <div className="kb-colhead" style={{ borderColor: col.color }}>
                <span style={{ color: col.color }}>{col.label}</span>
                <span className="dim">{cards.length}</span>
              </div>
              {cards.map((c) => (
                <div key={c.id} className="kb-card">
                  <div className="kb-title">{c.title}</div>
                  <div className="kb-meta">
                    {c.tag && <span className="tag-chip">{c.tag}</span>}
                    {c.owner && <span className="dim small">{c.owner}</span>}
                  </div>
                  {!readOnly && (
                    <div className="kb-ops">
                      {col.key !== 'todo' && <button className="mini" onClick={() => move(c, -1)}>←</button>}
                      {col.key !== 'done' && <button className="mini" onClick={() => move(c, 1)}>→</button>}
                      <button className="mini danger" onClick={() => biz.send('kanban:del', { id: c.id })}>删</button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          );
        })}
      </div>
    </div>
  );
}
