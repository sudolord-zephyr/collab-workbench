import React, { useState } from 'react';
import { biz, MemberInfo } from '../lib/ws';

/** 队员管理页：列表 / 在线状态 / 角色标识；owner 可添加、移除、普通队员只读 */
export default function Members() {
  const [, force] = React.useReducer((x) => x + 1, 0);
  React.useEffect(() => biz.subscribe(() => force()), []);

  const [addName, setAddName] = useState('');
  const s = biz.state;
  const users: MemberInfo[] = s.users;
  const meName = s.me?.nick || '';
  const me = users.find((u) => u.name === meName);
  const isOwner = me?.role === 'owner';
  const hasOwner = users.some((u) => u.role === 'owner');
  const ack = s.teamMsg;

  const add = () => {
    const n = addName.trim();
    if (!n) return;
    biz.send('team:add', { name: n });
    setAddName('');
  };

  const remove = (u: MemberInfo) => {
    const online = u.online ? '\n该成员当前在线：移除后其协同连接会被立即断开。' : '';
    if (!window.confirm(
      `确认将「${u.name}」移出队伍？\n`
      + '将立即吊销其登录票据并断开协同连接（旧票据随即失效）；'
      + '该成员需要重新登录，且须由队长重新添加才能回到工作台。'
      + online,
    )) return;
    biz.send('team:remove', { name: u.name });
  };

  const claim = () => {
    if (!window.confirm('当前队伍还没有队长。确认由你认领队长？首个认领生效，认领后即为队伍唯一队长。')) return;
    biz.send('team:claim', {});
  };

  const fmtLast = (t: number) => {
    if (!t) return '从未在线';
    const d = Date.now() - t;
    if (d < 60_000) return '刚刚';
    if (d < 3600_000) return `${Math.floor(d / 60_000)} 分钟前`;
    if (d < 86400_000) return `${Math.floor(d / 3600_000)} 小时前`;
    const dt = new Date(t);
    return `${dt.getMonth() + 1}月${dt.getDate()}日`;
  };

  return (
    <div className="view-members">
      <div className="share-head">
        <div className="share-title">队员管理</div>
        <span className="dim small">{users.length} 人 · 在线 {users.filter((u) => u.online).length} 人</span>
        <div className="spacer" />
        <span className={`dot ${s.connected ? 'ok' : ''}`} />
      </div>

      {ack && (
        <div className={`team-ack ${ack.ok ? 'ok' : 'err'}`} key={ack.ts}>
          {ack.msg}
        </div>
      )}

      {!hasOwner && (
        <div className="team-banner warn">
          <span>当前队伍还没有队长（历史成员自动按普通队员兼容）。任意在线成员可认领队长，首个认领生效。</span>
          <button className="small-btn" onClick={claim}>认领队长</button>
        </div>
      )}

      {isOwner && (
        <div className="team-add">
          <input
            value={addName}
            placeholder="输入新队员昵称后回车"
            maxLength={20}
            onChange={(e) => setAddName(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) add(); }}
          />
          <button className="primary" onClick={add} disabled={!addName.trim()}>添加队员</button>
        </div>
      )}

      <div className="team-hint dim small">
        提示：移除成员会立即吊销其登录票据并断开协同连接；被移除的成员可由队长重新添加恢复访问（恢复后需重新登录）。
      </div>

      <div className="team-list">
        {users.length === 0 && <div className="dim small">暂无队员，等待第一位成员登录后自动创建。</div>}
        {users.map((u) => (
          <div key={u.name} className={`team-row ${u.online ? 'on' : ''}`}>
            <span className={`dot ${u.online ? 'ok' : ''}`} title={u.online ? '在线' : '离线'} />
            <span className="team-avatar" style={{ background: u.color }}>{u.name.slice(0, 1)}</span>
            <div className="team-info">
              <div className="team-name">
                {u.name}
                {u.name === meName && <span className="dim small">（我）</span>}
                {u.role === 'owner' && <span className="team-tag owner">队长</span>}
              </div>
              <div className="team-sub dim small">
                {u.online ? '在线' : '离线'} · 最后活跃 {fmtLast(u.lastSeen)}
              </div>
            </div>
            <div className="spacer" />
            {isOwner && u.role !== 'owner' && (
              <button className="small-btn danger" onClick={() => remove(u)}>移除</button>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
