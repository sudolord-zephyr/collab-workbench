import React, { useEffect, useState } from 'react';
import { biz } from '../lib/ws';

export default function Paste({ readOnly }: { readOnly?: boolean }) {
  const [, force] = React.useReducer((x) => x + 1, 0);
  useEffect(() => biz.subscribe(() => force()), []);
  const [text, setText] = useState('');
  const [tip, setTip] = useState('');

  const push = () => {
    const t = text.trim();
    if (!t) { return; }
    biz.send('paste:push', { kind: 'text', text: t });
    setText('');
  };

  const copy = async (txt: string) => {
    try {
      await navigator.clipboard.writeText(txt);
      setTip('已复制到剪贴板');
      setTimeout(() => setTip(''), 1500);
    } catch {
      setTip('复制失败，请手动选择');
      setTimeout(() => setTip(''), 1500);
    }
  };

  return (
    <div className="view-paste">
      {readOnly ? (
        <div className="dim small readonly-hint">访客只读：可查看并复制，不能推送或删除。</div>
      ) : (
        <div className="paste-input">
          <textarea value={text} rows={4} placeholder="把需要共享给队友的文本贴进来（公式、报错、网摘…）"
            onChange={(e) => setText(e.target.value)} />
          <button className="primary" onClick={push}>推送到全员</button>
          <span className="dim small">每个成员可点击条目复制走</span>
        </div>
      )}
      {tip && <div className="tip">{tip}</div>}
      <div className="paste-list">
        {biz.state.paste.length === 0 && <div className="dim">暂无共享内容。</div>}
        {biz.state.paste.map((p) => (
          <div key={p.id} className="paste-item">
            <div className="paste-meta">
              <span className="msg-name" style={{ color: p.color }}>{p.sender}</span>
              <span className="dim small">{p.time}</span>
              <div className="spacer" />
              <button className="mini" onClick={() => copy(p.text)}>复制</button>
              {!readOnly && <button className="mini danger" onClick={() => biz.send('paste:clear', { id: p.id })}>删除</button>}
            </div>
            <pre className="paste-body">{p.text}</pre>
          </div>
        ))}
      </div>
    </div>
  );
}
