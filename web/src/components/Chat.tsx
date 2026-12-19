import React, { useEffect, useState } from 'react';
import { biz, ChatMsg } from '../lib/ws';

export default function Chat({ readOnly }: { readOnly?: boolean }) {
  const [, force] = React.useReducer((x) => x + 1, 0);
  useEffect(() => biz.subscribe(() => force()), []);
  const [text, setText] = useState('');
  const boxRef = React.useRef<HTMLDivElement>(null);

  useEffect(() => {
    boxRef.current?.scrollTo(0, boxRef.current.scrollHeight);
  }, [biz.state.chat.length]);

  const send = () => {
    const t = text.trim();
    if (!t) return;
    biz.send('chat:send', { text: t });
    setText('');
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
            <span className="msg-name" style={{ color: m.color }}>{m.sender}</span>
            <span className="dim msg-time">{m.time}</span>
            <div className="msg-text">{render(m)}</div>
          </div>
        ))}
      </div>
      {readOnly ? (
        <div className="dim small readonly-hint">访客只读：可查看聊天记录，不能发言。</div>
      ) : (
        <div className="chat-input-row">
          <input
            value={text}
            placeholder="Enter 发送；支持粘贴 ``` 代码块"
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && send()}
          />
          <button className="primary" onClick={send}>发送</button>
        </div>
      )}
    </div>
  );
}
