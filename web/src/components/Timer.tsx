import React, { useEffect, useRef, useState } from 'react';
import { biz } from '../lib/ws';
import { fmtClock } from '../lib/util';

const PRESETS = [
  { min: 25, label: '番茄钟 25min' },
  { min: 90, label: '90min 专注' },
];

export default function Timer({ readOnly }: { readOnly?: boolean }) {
  const [, force] = React.useReducer((x) => x + 1, 0);
  useEffect(() => biz.subscribe(() => force()), []);
  const [custom, setCustom] = useState('60');
  const [, setNow] = useState(Date.now());
  const ringRef = useRef<HTMLAudioElement | null>(null);

  // 每秒刷新剩余时间
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  // 到点提醒（全员各自本地触发一次）
  const timer = biz.state.timer;
  const remain = timer ? timer.deadline - Date.now() : 0;
  const prevRef = useRef<number>(remain);
  useEffect(() => {
    if (timer && prevRef.current > 0 && remain <= 0) {
      try {
        const ctx = new (window.AudioContext || (window as any).webkitAudioContext)();
        const play = () => {
          const o = ctx.createOscillator();
          const g = ctx.createGain();
          o.connect(g); g.connect(ctx.destination);
          o.frequency.value = 880; o.type = 'sine';
          g.gain.setValueAtTime(0.15, ctx.currentTime);
          g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.8);
          o.start(); o.stop(ctx.currentTime + 0.8);
        };
        play(); setTimeout(play, 250); setTimeout(play, 500);
        setTimeout(() => ctx.close(), 2000);
      } catch { /* noop */ }
      alert('⏰ 倒计时结束：' + timer.label);
    }
    prevRef.current = remain;
  }, [remain, timer]);

  const setByMin = (min: number, label: string) => {
    biz.send('timer:set', { deadline: Date.now() + min * 60 * 1000, label });
  };

  const setCustomMin = () => {
    const m = Math.max(1, Math.min(480, Number(custom) || 60));
    setByMin(m, `自定义 ${m} 分钟`);
  };

  return (
    <div className="view-timer">
      {!timer && <div className="dim">当前无倒计时。赛前可设置一个全队可见的结束倒计时。</div>}
      {timer && (
        <>
          <div className="timer-big">{fmtClock(Math.max(0, remain))}</div>
          <div className="timer-label">
            {timer.label} <span className="dim">· {timer.setBy} 设置</span>
            {remain <= 0 && <span className="warn">已到点</span>}
          </div>
        </>
      )}
      {readOnly ? (
        <div className="dim small readonly-hint">访客只读：可查看当前倒计时，不能设置或清除。</div>
      ) : (
        <div className="timer-ctrl">
          {PRESETS.map((p) => (
            <button key={p.min} className="small-btn" onClick={() => setByMin(p.min, p.label)}>{p.label}</button>
          ))}
          <input value={custom} className="num" onChange={(e) => setCustom(e.target.value)} />
          <button className="small-btn" onClick={setCustomMin}>分钟</button>
          {timer && <button className="small-btn danger" onClick={() => biz.send('timer:clear', {})}>清除</button>}
        </div>
      )}
    </div>
  );
}
