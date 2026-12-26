import { Orbit } from './Orbit';
import { MotionSwitch } from './MotionSwitch';
import { Icon, Mark } from './Icon';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { fetchServerInfo, modeLabel, ServerInfo } from '../lib/net';
import type { LoginResult } from '../lib/session';
import { copyText } from '../lib/util';

interface Props {
  onLogin: (r: LoginResult) => Promise<void>;
  /** 例如「登录已过期，请重新登录」 */
  notice?: string;
  /** 会话仍在后台校验时的轻提示，例如「会话校验中…」 */
  hint?: string;
}

const CODE_HINT = '向启动服务的主机索取口令';

export default function Login({ onLogin, notice, hint }: Props) {
  const [nick, setNick] = useState(() => {
    try { return localStorage.getItem('mw_nick') || ''; } catch { return ''; }
  });
  const [code, setCode] = useState(() => {
    try { return localStorage.getItem('mw_code') || ''; } catch { return ''; }
  });
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [invisible, setInvisible] = useState(false);
  const [info, setInfo] = useState<ServerInfo | null>(null);
  const [checking, setChecking] = useState(true);
  const [lockLeft, setLockLeft] = useState(0);
  const [copied, setCopied] = useState('');
  const lockTimer = useRef<ReturnType<typeof setInterval> | null>(null);

  const clearLockTimer = useCallback(() => {
    if (lockTimer.current) {
      clearInterval(lockTimer.current);
      lockTimer.current = null;
    }
  }, []);

  const startLock = useCallback((sec: number) => {
    clearLockTimer();
    setLockLeft(sec);
    lockTimer.current = setInterval(() => {
      setLockLeft((v) => {
        if (v <= 1) {
          clearLockTimer();
          return 0;
        }
        return v - 1;
      });
    }, 1000);
  }, [clearLockTimer]);

  // 组件卸载时务必清掉倒计时定时器
  useEffect(() => () => clearLockTimer(), [clearLockTimer]);

  const loadInfo = useCallback(() => {
    setChecking(true);
    fetchServerInfo().then((i) => {
      setInfo(i);
      setChecking(false);
    });
  }, []);

  useEffect(() => { loadInfo(); }, [loadInfo]);

  const copy = async (t: string) => {
    const ok = await copyText(t);
    if (ok) {
      setCopied(t);
      setTimeout(() => setCopied(''), 1500);
    }
  };

  const submit = async () => {
    if (busy || lockLeft > 0) return;
    setErr('');
    const n = nick.trim();
    const c = code.trim();
    if (!n) { setErr('请输入昵称'); return; }
    if (!c) { setErr('请输入会话口令'); return; }
    setBusy(true);
    try {
      const res = await fetch('/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ nick: n, code: c, invisible }),
      });
      let j: any = null;
      try { j = await res.json(); } catch { j = null; }

      // 429：登录限流，按服务端 retryAfter 倒计时
      if (res.status === 429) {
        const ra = Number(j?.retryAfter || res.headers.get('Retry-After') || 60);
        startLock(Math.max(1, Math.min(3600, Math.round(ra))));
        setErr(j?.msg || '尝试次数过多，请稍后再试');
        return;
      }
      if (!res.ok || !j?.ok) {
        setErr(j?.msg || `登录失败（HTTP ${res.status}）`);
        return;
      }

      // 旧服务器可能忽略新字段。隐身未获确认时，不能继续建立公开连接。
      if (invisible && (!j.token || j.invisible !== true)) {
        setErr('服务器未确认隐身状态，请刷新页面后重试。');
        return;
      }
      const user = {
        name: String(j.user?.name || n),
        color: String(j.user?.color || '#2980b9'),
        role: String(j.user?.role || 'member'),
      };
      const token = String(j.token || '');
      const expiresAt = Number(j.expiresAt) || (token ? Date.now() + 72 * 3600 * 1000 : 0);
      // 记住昵称/颜色（旧键，兼容旧版本页面）
      try {
        localStorage.setItem('mw_nick', user.name);
        localStorage.setItem('mw_color', user.color);
      } catch { /* noop */ }
      await onLogin({ user, token, expiresAt, code: c });
    } catch (e: any) {
      setErr(e?.message || '登录失败，请检查网络');
    } finally {
      setBusy(false);
    }
  };

  const degraded = !!info?.degraded;
  const isWan = info?.mode === 'wan';

  return (
    <div className="login-wrap">
      <Orbit/><MotionSwitch/>
      <div className="login-card">
        <h1><Mark/>工作台</h1>
        <p className="dim">实时协作 · {isWan ? '公网协作' : '局域网共享'}会话</p>

        {/* 服务器信息：先取 /api/server/info，失败也不阻塞登录 */}
        <div className={`srv-card ${degraded ? 'warn' : ''}`}>
          {checking ? (
            <span className="dim small">正在检测服务器…</span>
          ) : degraded ? (
            <>
              <div className="srv-row">
                <span className="dot" />
                <b>服务端信息暂时不可用</b>
              </div>
              <div className="dim small">
                可能服务端正在启动或网络不通；仍可尝试输入口令登录。
                {info?.error ? `（${info.error}）` : ''}
              </div>
              <button className="mini" onClick={loadInfo}>重新检测</button>
            </>
          ) : (
            <>
              <div className="srv-row">
                <span className={`mode-chip ${info?.mode || 'lan'}`}>{modeLabel(info?.mode || 'lan')}</span>
                <span className="dim small">v{info?.version}</span>
                <span className="dim small">{info?.tls ? 'HTTPS/WSS 已启用' : 'HTTP/WS'}</span>
              </div>
              {info?.publicUrl && (
                <div className="srv-row">
                  <span className="dim small">公网地址</span>
                  <code className="srv-url">{info.publicUrl}</code>
                  <button className="mini" onClick={() => copy(info.publicUrl)}>
                    {copied === info.publicUrl ? '已复制' : '复制'}
                  </button>
                </div>
              )}
              <div className="dim small">
                {isWan
                  ? '公网地址由隧道提供，重启服务后可能变化；队友只需浏览器，无需安装任何客户端。'
                  : ['127.0.0.1','localhost','[::1]'].includes(location.hostname)
                    ? '队友可通过管理页「邀请」中的局域网地址加入。'
                    : `队友在同一局域网用浏览器打开 ${location.origin} 即可加入。`}
              </div>
            </>
          )}
        </div>

        {notice && <p className="login-notice">{notice}</p>}
        {hint && <p className="dim small login-hint">{hint}</p>}

        <label htmlFor="wb-nick">昵称</label>
        <input
          id="wb-nick" value={nick}
          placeholder="例如：队长 / 小林"
          maxLength={20}
          autoComplete="nickname"
          onChange={(e) => setNick(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) submit(); }}
          autoFocus
        />
        <label htmlFor="wb-pass">会话口令</label>
        <input
          id="wb-pass" value={code}
          placeholder={CODE_HINT}
          autoComplete="current-password"
          onChange={(e) => setCode(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) submit(); }}
        />
        {info?.features.includes('invisible-presence') && (
          <button type="button" role="switch" className="login-invisible"
            aria-label="隐身登录" aria-describedby="wb-invisible-hint"
            aria-checked={invisible} disabled={busy} onClick={() => setInvisible(v => !v)}>
            <Icon name="hidden" size={19}/>
            <span>隐身登录<small id="wb-invisible-hint">不计入在线人数，发言仍显示昵称</small></span>
            <i aria-hidden="true"/>
          </button>
        )}
        {err && (
          <p className="err">
            {err}
            {lockLeft > 0 && <span className="dim">（{lockLeft} 秒后可重试）</span>}
          </p>
        )}
        <button className="primary" disabled={busy || lockLeft > 0} onClick={submit}>
          {busy ? '连接中…' : lockLeft > 0 ? `${lockLeft} 秒后可重试` : invisible ? '隐身进入工作台' : '进入工作台'}
        </button>
        <div className="dim small login-hint">
          口令只用于换取会话票据；连续输错会触发临时锁定（默认 10 次 / 10 分钟）。
        </div>
      </div>
    </div>
  );
}
