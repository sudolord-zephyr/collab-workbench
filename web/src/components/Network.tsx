/**
 * Network.tsx —— 「接入」页（v0.4.0）
 * 展示公网/局域网地址、邀请文案、连接质量、服务器信息、SMB 可用性与队友设备。
 * 数据来自 /api/net/info（token）；失败时回落到本地缓存并明确提示，不影响其他页面。
 */
import React, { useCallback, useEffect, useState } from 'react';
import { biz, deviceInfo } from '../lib/ws';
import {
  bestJoinUrl, fetchNetInfo, modeLabel, readNetCache, type NetInfo,
} from '../lib/net';
import { getSession } from '../lib/session';
import { copyText, fmtDuration } from '../lib/util';

interface Props {
  onLogout: () => void;
}

function qualityOf(connected: boolean, rtt: number): { level: string; label: string } {
  if (!connected) return { level: 'off', label: '未连接' };
  if (rtt <= 0) return { level: 'off', label: '测量中' };
  if (rtt < 80) return { level: 'good', label: '优秀' };
  if (rtt < 200) return { level: 'ok', label: '良好' };
  if (rtt < 500) return { level: 'warn', label: '一般' };
  return { level: 'bad', label: '较差' };
}

function fmtServerTime(ts?: number): string {
  if (!ts) return '—';
  try {
    return new Date(ts).toLocaleString('zh-CN', { hour12: false });
  } catch {
    return '—';
  }
}

/** 邀请文案：不包含口令（口令由队长单独告知） */
function inviteText(info: NetInfo | null): string {
  const lines: string[] = ['【工作台 · 多人实时协作】'];
  const publicUrl = info?.publicUrl || '';
  const lan = info?.lanUrls || [];
  if (publicUrl) lines.push(`公网地址（推荐，手机/异地均可用）：${publicUrl}`);
  if (lan.length) lines.push(`局域网地址：${lan.join(' 或 ')}`);
  if (!publicUrl && !lan.length) {
    try { lines.push(`访问地址：${location.origin}`); } catch { /* noop */ }
  }
  lines.push('登录方式：浏览器打开上面的地址 → 输入昵称 + 会话口令（向队长索取）');
  lines.push('队友只需浏览器，无需安装任何客户端；手机、平板、异地电脑都可以。');
  lines.push('提示：公网地址由临时隧道提供，服务重启后可能变化，以队长发布的最新地址为准。');
  return lines.join('\n');
}

export default function Network({ onLogout }: Props) {
  const [, force] = React.useReducer((x) => x + 1, 0);
  React.useEffect(() => biz.subscribe(() => force()), []);

  const [info, setInfo] = useState<NetInfo | null>(() => readNetCache());
  const [err, setErr] = useState('');
  const [loading, setLoading] = useState(false);
  const [copied, setCopied] = useState('');
  const [now, setNow] = useState(Date.now());

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const i = await fetchNetInfo();
      setInfo(i);
      setErr('');
    } catch (e: any) {
      setErr(e?.message || '无法获取网络信息');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load().catch(() => {}); }, [load]);

  // 每秒刷新令牌剩余时间
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  const copy = async (t: string) => {
    const ok = await copyText(t);
    if (ok) {
      setCopied(t);
      setTimeout(() => setCopied(''), 1500);
    }
  };

  const s = biz.state;
  const session = getSession();
  const joinUrl = bestJoinUrl(info);
  const invite = inviteText(info);
  const lanUrls = info?.lanUrls || [];
  const publicUrl = info?.publicUrl || '';
  const quality = qualityOf(s.connected, s.rtt);
  const expiresIn = session?.expiresAt ? Math.max(0, session.expiresAt - now) : 0;
  const me = session?.user.name || s.me?.nick || '我';
  const myDevice = deviceInfo();
  const others = s.users
    .filter((u) => u.name !== me)
    .sort((a, b) => Number(b.online) - Number(a.online));

  return (
    <div className="view-net">
      <div className="share-head">
        <div>
          <div className="share-title">接入与邀请</div>
          <div className="dim small">把下面的地址发给队友：手机、平板、异地电脑用浏览器即可加入，无需安装客户端</div>
        </div>
        <div className="spacer" />
        <button className="small-btn" disabled={loading} onClick={() => load()}>
          {loading ? '刷新中…' : '刷新'}
        </button>
      </div>

      {err && (
        <div className="mw-banner warn inline">
          <span className="banner-text">{err}（下方为本地缓存信息，可能不是最新）</span>
        </div>
      )}

      <section className="net-card">
        <div className="net-card-head">
          <span className="net-card-title">访问地址</span>
          <span className={`mode-chip ${info?.mode || 'lan'}`}>{modeLabel(info?.mode || 'lan')}</span>
          <span className="dim small">v{info?.version || '未知'}</span>
          {info?.tls ? <span className="dim small">HTTPS/WSS</span> : <span className="warn small">HTTP 明文</span>}
          {info?.degraded && <span className="warn small">缓存信息</span>}
        </div>
        <div className="net-row">
          <span className="net-label">公网地址</span>
          {publicUrl ? (
            <>
              <code className="net-url">{publicUrl}</code>
              <button className="mini" onClick={() => copy(publicUrl)}>{copied === publicUrl ? '已复制' : '复制'}</button>
              <a className="mini" href={publicUrl} target="_blank" rel="noreferrer">打开</a>
            </>
          ) : (
            <span className="dim small">
              未配置公网地址。需要异地协作时，用「公网启动.cmd」或 tools/公网/一键公网.ps1 启动隧道，然后刷新本页。
            </span>
          )}
        </div>
        <div className="net-row">
          <span className="net-label">局域网地址</span>
          {lanUrls.length ? lanUrls.map((u) => (
            <span key={u} className="net-chip">
              <code>{u}</code>
              <button className="mini" onClick={() => copy(u)}>{copied === u ? '已复制' : '复制'}</button>
            </span>
          )) : <span className="dim small">暂未探测到局域网地址</span>}
        </div>
        {joinUrl && (
          <div className="net-row">
            <span className="net-label">推荐入口</span>
            <code className="net-url">{joinUrl}</code>
            <button className="mini" onClick={() => copy(joinUrl)}>{copied === joinUrl ? '已复制' : '复制'}</button>
          </div>
        )}
      </section>

      <section className="net-card">
        <div className="net-card-head">
          <span className="net-card-title">邀请文案</span>
          <button className="mini" onClick={() => copy(invite)}>{copied === invite ? '已复制' : '复制全部'}</button>
        </div>
        <pre className="invite-box">{invite}</pre>
      </section>

      <section className="net-card">
        <div className="net-card-head">
          <span className="net-card-title">连接质量</span>
          <span className={`quality ${quality.level}`}>{quality.label}</span>
        </div>
        <div className="net-grid">
          <div><span className="dim small">连接状态</span><div>{s.connected ? '已连接' : s.connecting ? '连接中' : '未连接'}</div></div>
          <div><span className="dim small">心跳往返</span><div>{s.rtt > 0 ? `${s.rtt} ms` : '—'}</div></div>
          <div><span className="dim small">心跳间隔</span><div>{s.pingMs ? `${(s.pingMs / 1000).toFixed(0)} 秒` : '—'}</div></div>
          <div><span className="dim small">自动重连</span><div>{s.reconnectAttempt} 次</div></div>
          <div><span className="dim small">服务器时间</span><div>{fmtServerTime(info?.serverTime)}</div></div>
          <div><span className="dim small">已运行</span><div>{info ? fmtDuration(info.uptimeSec) : '—'}</div></div>
        </div>
      </section>

      <section className="net-card">
        <div className="net-card-head">
          <span className="net-card-title">服务器信息</span>
          <span className="dim small">
            {session?.expiresAt
              ? `登录票据剩余 ${fmtDuration(expiresIn / 1000)}`
              : '旧协议模式（口令直连，无到期时间）'}
          </span>
        </div>
        <div className="net-grid">
          <div><span className="dim small">模式</span><div>{modeLabel(info?.mode || 'lan')}</div></div>
          <div><span className="dim small">端口</span><div>{info?.port || '—'}</div></div>
          <div><span className="dim small">TLS</span><div>{info?.tls ? '已启用' : '未启用'}</div></div>
          <div><span className="dim small">单 IP 连接上限</span><div>{info?.limits.maxWsPerIp ?? '—'}</div></div>
          <div className="span-2"><span className="dim small">共享目录</span><div className="net-break">{info?.share.root || '—'}</div></div>
          <div className="span-2">
            <span className="dim small">分片上传</span>
            <div>
              {info
                ? `${info.upload.chunkMb} MB/片 · 单文件 ≤ ${info.upload.maxFileMb} MB${info.upload.resumable ? ' · 支持断点续传' : ''}`
                : '—'}
            </div>
          </div>
        </div>
      </section>

      <section className="net-card">
        <div className="net-card-head">
          <span className="net-card-title">Windows 局域网共享（SMB）</span>
        </div>
        {info?.mode === 'wan' ? (
          <div className="dim small">
            公网模式下 SMB 不可用（Windows 文件共享只在局域网内有效）。请使用「共享文件」页通过网页上传/下载，支持分片断点续传。
          </div>
        ) : info?.share.smb.enabled && info.share.smb.paths.length ? (
          <div className="net-rows">
            {info.share.smb.paths.map((p) => (
              <div key={p} className="net-row">
                <code className="net-url">{p}</code>
                <button className="mini" onClick={() => copy(p)}>{copied === p ? '已复制' : '复制'}</button>
              </div>
            ))}
          </div>
        ) : (
          <div className="dim small">主机未开启共享目录或尚未探测到 SMB 路径；网页文件库不受影响，两种方式可并存。</div>
        )}
      </section>

      <section className="net-card">
        <div className="net-card-head">
          <span className="net-card-title">队友与本机设备</span>
          <span className="dim small">{s.users.filter((u) => u.online).length} 人在线</span>
        </div>
        <div className="net-rows">
          <div className="net-row">
            <span className={`dot ${s.connected ? 'ok' : ''}`} />
            <b>{me}</b>
            <span className="dim small">本机 · {myDevice.device} · {myDevice.screen}{myDevice.tz ? ` · ${myDevice.tz}` : ''}</span>
          </div>
          {others.map((u) => (
            <div key={u.name} className="net-row">
              <span className={`dot ${u.online ? 'ok' : ''}`} />
              <b>{u.name}</b>
              <span className="dim small">
                {u.role === 'owner' ? '队长' : '队员'} · {u.device || '设备未知'} · {u.online ? '在线' : '离线'}
              </span>
            </div>
          ))}
          {others.length === 0 && <div className="dim small">还没有其他队员连接。把邀请文案发出去吧。</div>}
        </div>
      </section>

      <section className="net-card">
        <div className="net-card-head"><span className="net-card-title">安全与提示</span></div>
        <ul className="net-tips">
          <li>公网地址由隧道提供，重启服务后可能变化；队友只需浏览器，无需安装任何客户端。</li>
          <li>登录票据默认 72 小时有效，过期需重新输入口令；口令连续输错会被临时锁定。</li>
          <li>公网协作请使用 HTTPS/WSS 地址；SMB 仅限局域网，切勿把 445 端口映射到公网。</li>
          <li>登录票据默认 72 小时有效；换口令只影响新登录，旧票据到期前仍有效，要强制全员立即下线请删除主机 runtime/secret.json 后重启服务。</li>
        </ul>
        <div className="net-actions">
          <button className="small-btn danger" onClick={onLogout}>退出登录</button>
        </div>
      </section>
    </div>
  );
}