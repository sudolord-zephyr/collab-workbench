import React, { useEffect, useState } from 'react';
import { Icon } from './Icon';
import { biz, ChatMsg } from '../lib/ws';

export default function Chat({ readOnly, visible }: { readOnly?: boolean; visible: boolean }) {
  const [, force] = React.useReducer((x) => x + 1, 0);
  useEffect(() => biz.subscribe(() => force(), ['chat', 'conn', 'data']), []);
  const [text, setText] = useState('');
  const boxRef = React.useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (visible) boxRef.current?.scrollTo(0, boxRef.current.scrollHeight);
  }, [visible, biz.state.chat.length]);

  const send = () => {
    const t = text.trim();
    if (!t) return;
    if (biz.send('chat:send', { text: t })) setText('');
  };

  const render = (m: ChatMsg) => {
    const code = m.text.match(/```/g);
    if (code && code.length >= 2) {
      return <pre className="chat-code">{m.text}</pre>;
    }
    return <span>{m.text}</span>;
  };

  return (
    <div className="view-chat">
      <div className="chat-box" ref={boxRef}>
        {biz.state.chat.length === 0 && <div className="dim">暂无消息，所有人可见，来发第一条吧。</div>}
        {biz.state.chat.map((m) => (
          <div key={m.id} className="msg">
            <span className="wb-avatar" style={{ background: m.color }}>{Array.from(m.sender || '?')[0]}</span>
            <span className="msg-name">{m.sender}</span>
            <span className="dim msg-time">{m.time}</span>
            <div className="msg-text">{render(m)}</div>
          </div>
        ))}
      </div>
      {readOnly ? (
        <div className="dim small readonly-hint">访客只读：可查看聊天记录，不能发言。</div>
      ) : (
        <div className="chat-input-row">
          <textarea rows={2} aria-label="聊天草稿"
            value={text}
            placeholder={biz.state.connected ? "给团队发消息…" : "连接中，草稿已保留"}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(); } }}
          />
          <div className="wb-send"><small>Enter 发送 · Shift + Enter 换行</small>
            <button className="primary" onClick={send} aria-label="发送" disabled={!text.trim() || !biz.state.connected}><Icon name="send"/></button>
          </div>
        </div>
      )}
    </div>
  );
}
