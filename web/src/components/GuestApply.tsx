import { Orbit } from './Orbit';
import { MotionSwitch } from './MotionSwitch';
import { Mark } from './Icon';
/**
 * GuestApply.tsx —— 访客入口（/guest）：申请、等待审批、进入只读模式
 *
 * 访客用独立 localStorage 键（mw_guest_pending / mw_guest_session），不会影响成员会话。
 * 审批在 exe 的工作台管理页完成；老师这边只轮询状态。
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  apiOr, clearGuestPending, getGuestPending, setGuestPending, setGuestSession,
  type GuestPending,
} from '../lib/session';
import '../guest.css';

interface Props {
  /** App 传入的提示（例如被撤销/失效后返回） */
  notice?: string;
  onEnter: (s: { token: string; rid: string; name: string }) => void;
}

type Phase = 'loading' | 'form' | 'submitting' | 'pending' | 'ready' | 'rejected' | 'revoked' | 'expired' | 'error';

interface StatusData {
  ok?: boolean;
  status?: string;
  name?: string;
  token?: string;
}

const POLL_MS = 2500;

function statusApi(rid: string) {
  return apiOr<StatusData>(`/api/guest/status/${encodeURIComponent(rid)}`, { auth: false, timeoutMs: 12000 });
}

function applyApi(name: string, note: string) {
  return apiOr<{ ok: boolean; requestId?: string }>('/api/guest/apply', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, note }),
    auth: false,
    timeoutMs: 15000,
  });
}

function charLen(s: string): number {
  return Array.from(s).length;
}

function fmtTime(ms: number): string {
  if (!ms) return '—';
  try { return new Date(ms).toLocaleString('zh-CN', { hour12: false }); } catch { return '—'; }
}

export default function GuestApply({ notice, onEnter }: Props) {
  const [phase, setPhase] = useState<Phase>('loading');
  const [pending, setPending] = useState<GuestPending | null>(null);
  const [token, setToken] = useState('');
  const [name, setName] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  const enteredRef = useRef(false);
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => { aliveRef.current = false; };
  }, []);

  const enter = useCallback((t: string, rid: string, guestName: string) => {
    if (enteredRef.current || !t || !rid) return;
    enteredRef.current = true;
    setGuestSession({ token: t, rid, name: guestName || '访客', createdAt: Date.now() });
    onEnter({ token: t, rid, name: guestName || '访客' });
  }, [onEnter]);

  const applyStatus = useCallback((d: StatusData, p: GuestPending, autoEnter: boolean) => {
    const st = String(d.status || '');
    if (st === 'approved' && d.token) {
      setToken(d.token);
      const guestName = p.name || d.name || '访客';
      if (autoEnter) {
        enter(d.token, p.rid, guestName);
      } else {
        setPhase('ready');
        setMsg('管理员已通过你的申请，点击下方按钮进入只读查看。');
      }
      return;
    }
    if (st === 'pending') {
      setPhase('pending');
      setMsg('');
      return;
    }
    if (st === 'rejected') {
      clearGuestPending();
      setPending(null);
      setPhase('rejected');
      setMsg('管理员未通过本次申请，可修改称呼/来意后重新申请。');
      return;
    }
    if (st === 'revoked') {
      clearGuestPending();
      setPending(null);
      setPhase('revoked');
      setMsg('你的访客资格已被管理员撤销，可重新提交申请。');
      return;
    }
    if (st === 'expired') {
      clearGuestPending();
      setPending(null);
      setPhase('expired');
      setMsg('申请已超过 24 小时未处理，已自动过期，请重新申请。');
      return;
    }
    setPhase('error');
    setMsg('服务端返回了无法识别的状态');
  }, [enter]);

  // 首次进入：恢复待审批/已通过的 rid
  useEffect(() => {
    const p = getGuestPending();
    if (!p) { setPhase('form'); return; }
    setPending(p);
    setName(p.name || '');
    setNote(p.note || '');
    (async () => {
      const r = await statusApi(p.rid);
      if (!aliveRef.current) return;
      if (!r.ok) {
        if (r.status === 404) {
          clearGuestPending();
          setPending(null);
          setPhase('form');
          setMsg('原申请已失效，请重新申请。');
        } else {
          setPhase('error');
          setMsg(r.msg || '查询申请状态失败');
        }
        return;
      }
      applyStatus(r.data || {}, p, false);
    })();
  }, [applyStatus]);

  // 等待审批：轮询；通过后自动进入
  useEffect(() => {
    if (phase !== 'pending' || !pending) return undefined;
    let alive = true;
    const tick = async () => {
      const r = await statusApi(pending.rid);
      if (!alive) return;
      if (!r.ok) {
        if (r.status === 404) {
          clearGuestPending();
          setPending(null);
          setPhase('form');
          setMsg('申请不存在或已失效，请重新申请。');
        } else if (r.status === 429) {
          setMsg('查询过于频繁，请稍候…');
        }
        return;
      }
      applyStatus(r.data || {}, pending, true);
    };
    const id = window.setInterval(tick, POLL_MS);
    tick();
    return () => { alive = false; window.clearInterval(id); };
  }, [phase, pending, applyStatus]);

  const submit = async () => {
    if (busy) return;
    const n = name.replace(/\s+/g, ' ').trim();
    const nt = note.replace(/\s+/g, ' ').trim();
    if (!n) { setErr('请填写称呼'); return; }
    if (charLen(n) > 20) { setErr('称呼不能超过 20 个字'); return; }
    if (charLen(nt) > 200) { setErr('来意不能超过 200 个字'); return; }
    setErr('');
    setMsg('');
    setBusy(true);
    setPhase('submitting');
    try {
      const r = await applyApi(n, nt);
      if (!r.ok) {
        setErr(r.msg || '提交申请失败');
        setPhase('form');
        return;
      }
      const rid = String(r.data?.requestId || '');
      if (!rid) {
        setErr('服务端未返回申请编号');
        setPhase('form');
        return;
      }
      const p = setGuestPending({ rid, name: n, note: nt, createdAt: Date.now() });
      setPending(p);
      setPhase('pending');
    } finally {
      setBusy(false);
    }
  };

  const resetToForm = () => {
    clearGuestPending();
    setPending(null);
    setToken('');
    setMsg('');
    setErr('');
    setPhase('form');
  };

  const noteText = notice || msg;

  return (
    <div className="login-wrap guest-wrap">
      <Orbit/><MotionSwitch/>
      <div className="login-card guest-card">
        <h1><Mark/>工作台</h1>
        <p className="dim">访客申请 · 只读旁观</p>

        {noteText && <p className="guest-notice">{noteText}</p>}

        {phase === 'loading' && (
          <div className="guest-box">
            <p className="dim">正在校验访客会话…</p>
          </div>
        )}

        {phase === 'error' && (
          <div className="guest-box">
            <p className="err">{msg || '加载失败'}</p>
            <div className="guest-actions">
              <button className="primary" onClick={() => window.location.reload()}>重新加载</button>
              <button className="small-btn" onClick={resetToForm}>重新申请</button>
            </div>
          </div>
        )}

        {(phase === 'form' || phase === 'submitting') && (
          <div className="guest-box">
            <p className="guest-desc">
              填写称呼与来意提交给管理员；管理员在管理页通过后，将自动进入<strong>只读</strong>查看界面。
              只能查看，不能修改、运行、上传或删除；不会出现在成员在线列表里。
            </p>
            <label>称呼（必填，≤20 字）</label>
            <input
              value={name}
              placeholder="例如：王老师"
              maxLength={20}
              autoComplete="name"
              autoFocus
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) void submit(); }}
            />
            <label>来意（选填，≤200 字）</label>
            <textarea
              value={note}
              placeholder="例如：观摩小组的建模与写作过程"
              maxLength={200}
              rows={3}
              onChange={(e) => setNote(e.target.value)}
            />
            {err && <p className="err">{err}</p>}
            <div className="guest-actions">
              <button className="primary" disabled={busy} onClick={() => void submit()}>
                {busy ? '提交中…' : '提交申请'}
              </button>
            </div>
            <p className="dim small guest-foot">
              审批入口在管理员/队长的「工作台管理页 → 访客」。本页面只用于访客申请，不显示团队口令与成员信息。
            </p>
          </div>
        )}

        {phase === 'pending' && pending && (
          <div className="guest-box">
            <p className="guest-desc">
              申请已提交，<strong>等待管理员审批</strong>。通过后本页面会自动进入只读查看。
            </p>
            <ul className="guest-meta">
              <li><span className="dim">称呼</span><b>{pending.name}</b></li>
              {pending.note && <li><span className="dim">来意</span><b>{pending.note}</b></li>}
              <li><span className="dim">提交时间</span><b>{fmtTime(pending.createdAt)}</b></li>
            </ul>
            <p className="dim small">
              保持此页面打开即可；刷新或稍后重新打开同一链接，仍会继续等待/进入。
            </p>
            <div className="guest-actions">
              <button className="small-btn" onClick={resetToForm}>重新填写申请</button>
            </div>
          </div>
        )}

        {phase === 'ready' && pending && (
          <div className="guest-box">
            <p className="guest-desc">
              管理员已通过 <strong>{pending.name}</strong> 的访客申请，可以进入只读查看。
            </p>
            <div className="guest-actions">
              <button className="primary" onClick={() => enter(token, pending.rid, pending.name)}>进入只读查看</button>
              <button className="small-btn" onClick={resetToForm}>重新申请</button>
            </div>
            <p className="dim small guest-foot">
              退出页面后再次打开同一链接，若资格仍有效可直接恢复；被撤销后需重新申请。
            </p>
          </div>
        )}

        {(phase === 'rejected' || phase === 'revoked' || phase === 'expired') && (
          <div className="guest-box">
            <p className="err">{msg}</p>
            <div className="guest-actions">
              <button className="primary" onClick={resetToForm}>重新申请</button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
