/**
 * Runner.tsx —— 运行器（v0.4.0 P0）
 * 1) 运行策略：公网模式默认仅队长可运行，队员看到策略横幅与拒绝原因；
 * 2) 超时：按 run:start 的 deadline/timeoutMs 显示倒计时「超时将被自动终止」；
 * 3) run:end.timedOut → 终端尾部明确提示「已超时终止」；
 * 4) 运行记录仍全队可见（队员可查看队长运行输出）。
 */
import React, { useEffect, useRef, useState } from 'react';
import { biz, RunSession } from '../lib/ws';

interface Props { onOpen: (rel: string) => void; readOnly?: boolean }

function fmtMMSS(ms: number): string {
  if (ms <= 0) return '00:00';
  const total = Math.ceil(ms / 1000);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export default function Runner({ onOpen, readOnly }: Props) {
  const [, force] = React.useReducer((x) => x + 1, 0);
  // 只订阅运行记录/策略：聊天、看板等事件不再触发终端重渲染
  useEffect(() => biz.subscribe(() => force(), ['runs', 'me']), []);
  const [active, setActive] = useState<string | null>(null);
  const tailRef = useRef<HTMLDivElement>(null);
  const rafRef = useRef<number | null>(null);

  const s = biz.state;
  const runs: RunSession[] = s.runs;
  const current: RunSession | null = runs.find((r) => r.id === active) || runs[0] || null;

  // 自动滚到底：每帧最多一次，避免输出密集时反复强制布局
  useEffect(() => {
    const el = tailRef.current;
    if (!el || rafRef.current !== null) return;
    rafRef.current = window.requestAnimationFrame(() => {
      rafRef.current = null;
      el.scrollTop = el.scrollHeight;
    });
  });
  useEffect(() => () => {
    if (rafRef.current !== null) window.cancelAnimationFrame(rafRef.current);
  }, []);

  // 运行中每秒刷新一次，保证超时倒计时走字
  useEffect(() => {
    if (!current?.running) return;
    const id = setInterval(() => force(), 1000);
    return () => clearInterval(id);
  }, [current?.running, current?.id, force]);

  const isOwner = s.me?.role === 'owner';
  const onlyOwner = s.runPolicy === 'owner';
  const denied = s.runDenied;
  const notice = s.runNotice;
  const hasDeadline = !!(current?.running && current.deadline > 0);
  const remain = hasDeadline && current ? current.deadline - Date.now() : 0;

  return (
    <div className="view-runner">
      {readOnly && (
        <div className="mw-banner warn inline">
          <span className="banner-text">
            访客只读：可查看运行输出与历史，不能执行、停止脚本。
          </span>
        </div>
      )}
      {!readOnly && onlyOwner && !isOwner && (
        <div className="mw-banner warn inline">
          <span className="banner-text">
            运行策略：公网模式下仅队长可运行；你可以查看队友的运行输出，如需执行脚本请联系队长。
          </span>
        </div>
      )}
      {denied && (
        <div className="mw-banner warn inline">
          <span className="banner-text">
            运行被拒绝：{denied.msg}
            {denied.policy === 'owner' ? '（当前策略：仅队长可运行）' : ''}
          </span>
          <button className="mini" onClick={() => biz.clearRunNotice()}>知道了</button>
        </div>
      )}
      {notice && !denied && (
        <div className={`mw-banner ${notice.kind} inline`}>
          <span className="banner-text">{notice.msg}</span>
          <button className="mini" onClick={() => biz.clearRunNotice()}>知道了</button>
        </div>
      )}

      <div className="runner-head">
        <div className="runner-list">
          {runs.length === 0 && <span className="dim small">还没有运行记录——在编辑器打开 code/*.py 或 *.m 后点「▶ 运行」。</span>}
          {runs.map((r) => (
            <button key={r.id} className={`run-item ${current?.id === r.id ? 'on' : ''}`} onClick={() => setActive(r.id)}>
              <span className={`dot ${r.running ? 'ok' : ''}`} />
              <span className="run-rel" onClick={(e) => { e.stopPropagation(); onOpen(r.rel); }}>{r.rel}</span>
              {r.timedOut && <span className="run-tag warn">超时</span>}
              {r.truncated && <span className="run-tag">截断</span>}
              {!r.running && r.exitCode !== undefined && r.exitCode !== null && <span className="dim small">exit={r.exitCode}</span>}
            </button>
          ))}
        </div>
        <div className="spacer" />
        <span className={`run-policy ${onlyOwner ? 'owner' : ''}`} title="服务端运行的权限策略">
          {onlyOwner ? '仅队长可运行' : '所有人可运行'}
        </span>
        {current && (
          <>
            {current.running && (
              hasDeadline
                ? <span className={`run-countdown ${remain < 10_000 ? 'urgent' : ''}`} title="到点后服务端会自动终止该进程">
                    剩余 {fmtMMSS(remain)} · 超时将被自动终止
                  </span>
                : <span className="run-countdown dim" title="服务端会按运行时长上限自动终止">超时将被自动终止</span>
            )}
            <span className="dim small">{current.lines.length} 行</span>
            {!readOnly && (
              <button
                className="small-btn"
                disabled={!current.running}
                onClick={() => biz.send('run:kill', { id: current.id })}
              >停止</button>
            )}
          </>
        )}
      </div>
      <div className="term" ref={tailRef}>
        {current ? (
          current.lines.map((l, i) => (
            <div key={i} className={l.isErr ? 'term-err' : ''}>
              <span className="dim">{l.ts ? l.ts + ' ' : ''}</span>
              <span>{l.text}</span>
            </div>
          ))
        ) : (
          <div className="dim">控制台输出将实时出现在这里（全队可见）</div>
        )}
        {current?.timedOut && (
          <div className="term-note err">⏱ 已超时终止：本次运行达到服务端运行时长上限，进程已被自动结束。</div>
        )}
        {current?.truncated && (
          <div className="term-note warn">输出超过单会话上限，后续内容已截断。</div>
        )}
      </div>
    </div>
  );
}
