import React, { useEffect, useState } from 'react';
import { api, DeployAuth, DeployCheck, DeployMode, DeployRecord, DeployState, fmtBytes, Workspace } from './api';
import { Icon } from '../components/Icon';
import { copyText } from '../lib/util';

type Props = { workspaces: Workspace[]; notify: (kind: 'ok' | 'err', message: string) => void };
const steps = ['连接服务器', '检查环境', '安装工作台', '检查访问'];
const makeCode = () => crypto.randomUUID().replace(/-/g, '').slice(0, 20);

function ProxyHelp({ record }: { record: DeployRecord }) {
  const dest = '127.0.0.1:' + record.backendPort;
  const nginx = [
    'location / {', '  proxy_pass http://' + dest + ';', '  proxy_http_version 1.1;',
    '  proxy_set_header Host $host;', '  proxy_set_header X-Real-IP $remote_addr;',
    '  proxy_set_header X-Forwarded-For $remote_addr;', '  proxy_set_header X-Forwarded-Proto $scheme;',
    '  proxy_set_header Upgrade $http_upgrade;', '  proxy_set_header Connection "upgrade";',
    '  proxy_read_timeout 3600s;', '  client_max_body_size 16m;', '}',
  ].join('\n');
  return <details className="deploy-guide" open={!record.verifiedAt}>
    <summary>接入已有网站</summary>
    <p>为 <bdi>{record.domain}</bdi> 单独建站，开启 HTTPS 和 WebSocket，反向代理到 <code>http://{dest}</code>。已有站点保持原样。</p>
    <p>以下配置适用于直接运行在这台服务器上的代理。若代理也在容器中，请联系管理员配置容器网络。</p>
    <details><summary>Nginx 独立站点内的转发规则</summary><pre>{nginx}</pre></details>
    <details><summary>Caddy 独立站点示例</summary><pre>{record.domain + ' {\n  reverse_proxy ' + dest + '\n}'}</pre></details>
  </details>;
}

function CloudSetup({ workspaces, notify }: Props) {
  const [target, setTarget] = useState({ domain: '', host: '', user: '', port: '22' });
  const [fingerprint, setFingerprint] = useState('');
  const [trusted, setTrusted] = useState(false);
  const [method, setMethod] = useState<'password' | 'key'>('password');
  const [password, setPassword] = useState('');
  const [key, setKey] = useState<File | null>(null);
  const [workspaceId, setWorkspaceId] = useState('');
  const [check, setCheck] = useState<DeployCheck | null>(null);
  const [mode, setMode] = useState<DeployMode>('proxy');
  const [code, setCode] = useState(makeCode);
  const [show, setShow] = useState(false);
  const [installDocker, setInstallDocker] = useState(false);
  const [externalDns, setExternalDns] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [step, setStep] = useState(0);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [status, setStatus] = useState<DeployState>({ job: null, records: [] });
  const [selected, setSelected] = useState('');
  const [verified, setVerified] = useState('');
  const [loading, setLoading] = useState(true);
  const job = status.job;
  const record = status.records.find(r => r.instance === selected);
  const progressStep = step === 3 && !record ? 2 : step;
  const ws = workspaces.find(w => w.id === workspaceId);
  const mustStop = !!workspaceId && ws?.status !== 'stopped';
  const facts = check?.facts;
  const address = { ...target, port: Number(target.port || 22) };
  const lock = !!busy || !!job?.running;
  function goto(n: number) {
    setStep(n); setError(''); setConfirmed(false); setVerified(''); setShow(false);
    window.scrollTo({ top: 0 });
  }
  function reset() {
    goto(0); setSelected(''); setCheck(null); setFingerprint(''); setTrusted(false);
    setKey(null); setPassword(''); setCode(makeCode()); setInstallDocker(false); setExternalDns(false);
  }
  useEffect(() => {
    let active = true;
    api.deployment().then(s => {
      if (!active) return;
      setStatus(s);
      if (s.job?.running || s.job?.error) { setSelected(s.job.instance); setStep(3); }
      else if (s.records.length) { setSelected(s.records[0].instance); setStep(3); }
    }).catch(e => active && setError(e.message)).finally(() => active && setLoading(false));
    return () => { active = false; };
  }, []);
  useEffect(() => {
    if (!job?.running) return;
    let live = true;
    let polling = false;
    const timer = window.setInterval(async () => {
      if (polling) return;
      polling = true;
      try {
        const state = await api.deployment();
        if (live) { setStatus(state); setError(''); }
      } catch { if (live) setError('暂时无法读取进度，正在重试。请勿重复安装。'); }
      finally { polling = false; }
    }, 1800);
    return () => { live = false; window.clearInterval(timer); };
  }, [job?.running]);
  async function perform(name: string, fn: () => Promise<void>) {
    if (lock) return;
    setBusy(name); setError('');
    try { await fn(); } catch (e) { setError(e instanceof Error ? e.message : '操作失败，请重试'); }
    finally { setBusy(''); }
  }
  async function auth(): Promise<DeployAuth> {
    if (method === 'password') return { type: method, password };
    if (!key || key.size > 65536) throw Error('请选择小于 64 KB 的 SSH 私钥文件');
    return { type: 'key', privateKey: await key.text(), passphrase: password };
  }
  function inspect() {
    return perform('inspect', async () => {
      const report = await api.inspectServer({ ...address, fingerprint, workspaceId, auth: await auth() });
      setCheck(report); setMode(report.facts.dedicated ? 'standalone' : 'proxy');
      setExternalDns(false); setInstallDocker(false); goto(1);
    });
  }
  function start() {
    if (!check || !confirmed) return;
    return perform('start', async () => {
      const result = await api.installServer({ planId: check.id, mode, code, installDocker, externalDns, confirm: confirmed, auth: await auth() });
      setStatus(result); setSelected(result.job!.instance); setPassword(''); setKey(null); goto(3);
    });
  }
  function verify() {
    return perform('verify', async () => {
      setVerified('');
      const r = await api.verifyServer(selected);
      setVerified(r.version);
      setStatus(await api.deployment());
    });
  }
  async function copy(value: string) {
    if (await copyText(value)) notify('ok','已复制');
    else notify('err','无法访问剪贴板，请手动复制');
  }
  if (loading) return <div role="status" className="hub-hint">正在读取云端记录…</div>;

  return <div className="deploy">
    <section className="hub-config-section deploy-hero">
      <div className="deploy-intro">
        <span className="deploy-badge"><Icon name="server" size={25}/></span>
        <div><h3>把工作台放到云端</h3>
          <p>队友通过你的域名访问。电脑关机后，云端继续运行，无需 Cloudflare。</p></div>
      </div>
      <ol aria-label="部署进度">{steps.map((label, n) =>
        <li key={label} aria-current={progressStep === n ? 'step' : undefined} className={progressStep > n ? 'done' : ''}>
          <b>{progressStep > n ? <Icon name="ok" size={14}/> : n + 1}</b>{label}
        </li>)}</ol>
    </section>
    {step === 0 && <form className="hub-config-section" onSubmit={e => {
      e.preventDefault();
      if (fingerprint) { if (trusted && !mustStop) void inspect(); }
      else void perform('identity', async () => {
        const r = await api.fingerprint(address); setFingerprint(r.fingerprint); setTrusted(false);
      });
    }}>
      <div className="deploy-row"><h3>服务器与域名</h3>
        {fingerprint && <button type="button" className="hub-btn small" disabled={lock} onClick={() => {
          setFingerprint(''); setTrusted(false); setPassword(''); setKey(null); setError('');
        }}>修改地址</button>}</div>
      <fieldset className="hub-config-grid" disabled={lock || !!fingerprint}>
        <label className="hub-field"><span>工作台专用域名</span>
          <input value={target.domain} placeholder="team.example.com" required autoCapitalize="none" spellCheck={false}
            onChange={e => setTarget({ ...target, domain: e.target.value })}/></label>
        <label className="hub-field"><span>云服务器公网 IP 或主机名</span>
          <input value={target.host} required placeholder="例如 203.0.113.10" autoCapitalize="none" spellCheck={false}
            onChange={e => setTarget({ ...target, host: e.target.value })}/></label>
        <label className="hub-field"><span>服务器登录账号</span>
          <input value={target.user} required placeholder="例如 ubuntu 或 root" autoComplete="username" autoCapitalize="none"
            onChange={e => setTarget({ ...target, user: e.target.value })}/></label>
        <label className="hub-field"><span>SSH 登录端口</span>
          <input value={target.port} type="number" min="1" max="65535" required inputMode="numeric"
            onChange={e => setTarget({ ...target, port: e.target.value })}/></label>
      </fieldset>
      {!fingerprint ? <>
        <div className="deploy-help"><Icon name="info"/><span>从云服务商控制台查找公网 IP 和登录账号。如果已有网站，请给工作台单独准备一个子域名。第一步只读取服务器身份。</span></div>
        <div className="hub-modal-actions">
          <button className="hub-btn primary" type="submit" disabled={lock}>{busy ? '正在连接…' : '连接服务器'}<Icon name="right"/></button>
        </div>
      </> : <>
        <div className="deploy-help deploy-id"><span>服务器身份指纹</span><code>{fingerprint}</code>
          <details><summary>如何核对</summary>
            <p>从云服务商控制台登录 Linux 服务器，运行下方命令。确认其中一个 SHA256 指纹与上方完全一致。Windows 可请管理员提供 SSH 主机指纹。</p>
            <code>for k in /etc/ssh/ssh_host_*_key.pub; do ssh-keygen -lf "$k"; done</code>
          </details>
          <label className="hub-check"><input type="checkbox" checked={trusted} disabled={lock} onChange={e => setTrusted(e.target.checked)}/>
            已与云控制台或管理员核对指纹，确认是我的服务器</label></div>
        <fieldset className="hub-config-grid" disabled={lock || !trusted}>
          <label className="hub-field"><span>登录方式</span>
            <select value={method} onChange={e => { setMethod(e.target.value as typeof method); setPassword(''); setKey(null); }}>
              <option value="password">服务器密码</option><option value="key">SSH 密钥文件</option>
            </select></label>
          {method === 'key' && <label className="hub-field"><span>本机密钥文件</span>
            <input type="file" required onChange={e => setKey(e.target.files?.[0] || null)}/></label>}
          <label className="hub-field"><span>{method === 'key' ? '密钥解锁密码（可留空）' : '服务器登录密码'}</span>
            <input type="password" autoComplete="off" required={method === 'password'} value={password}
              onChange={e => setPassword(e.target.value)}/></label>
          <label className="hub-field"><span>准备放到云端的项目</span>
            <select value={workspaceId} onChange={e => setWorkspaceId(e.target.value)}>
              <option value="">创建空白工作台</option>
              {workspaces.map(w => <option key={w.id} value={w.id}>{w.name}{w.status !== 'stopped' ? '（需先停止）' : ''}</option>)}
            </select></label>
        </fieldset>
        <div className="hub-hint">{mustStop ? '请先让队友保存工作，再从工作台列表停止选中的项目。' :
          '检查系统、域名、网站占用和项目清单。此步不安装程序或上传项目。登录凭据仅用于本次操作。'}</div>
        <div className="hub-modal-actions"><button className="hub-btn primary" type="submit"
          disabled={!trusted || lock || mustStop}>{busy ? '正在检查…' : '检查服务器'}<Icon name="right"/></button></div>
      </>}
    </form>}
    {step === 1 && facts && check && <section className="hub-config-section">
      <h3>检查结果 · {target.host}</h3>
      <div className="deploy-grid">
        {[
          ['服务器系统', [facts.os, facts.arch].filter(Boolean).join(' · ')],
          ['可用磁盘', facts.free ? fmtBytes(facts.free) : '未能确认'],
          ['运行环境', facts.canInstall ? '需要安装 Docker' : ['user','sudo'].includes(facts.docker || '') ? 'Docker 已就绪' : '需手动准备'],
          ['域名指向', facts.matched ? '与服务器匹配' : facts.addresses?.join('、') || '无法确认'],
          ['网站端口', facts.web === 'unknown' ? '无法确认' : facts.web ? facts.web + ' 已占用' : '80 和 443 空闲'],
          ['网站服务', facts.sites.join('、') || '未识别到已有站点配置'],
        ].map(([k,v]) => <div key={k}><span>{k}</span><b>{v}</b></div>)}
      </div>
      {facts.reason ? <div className="hub-error" role="alert">{facts.reason}</div> : <>
        <h3>选择网站接入方式</h3>
        {facts.dedicated && <label className="deploy-choice"><input type="radio" checked={mode === 'standalone'}
          onChange={() => setMode('standalone')}/><span><b>使用独立域名</b>
          <small>新建 HTTPS 入口，使用 80 和 443 端口。请确认这两个端口可从公网访问。</small></span></label>}
        <label className="deploy-choice"><input type="radio" checked={mode === 'proxy'} onChange={() => setMode('proxy')}/>
          <span><b>接入已有网站服务</b><small>工作台只在服务器内部监听。完成后会显示接入地址和网站配置示例，原站点不变。</small></span></label>
        {!facts.dedicated && <div className="hub-hint">网站端口已占用，或无法确认域名与站点状态。向导已跳过独占端口的方案。</div>}
        {!facts.matched && <label className="hub-check"><input type="checkbox" checked={externalDns} onChange={e => setExternalDns(e.target.checked)}/>
          域名和服务器地址不同，我会通过现有网站代理接入</label>}
        {facts.canInstall && <label className="hub-check"><input type="checkbox" checked={installDocker} onChange={e => setInstallDocker(e.target.checked)}/>
          同意安装 Docker 并启用开机启动。这会更新软件包索引，Docker 可能调整服务器网络规则。</label>}
      </>}
      <div className="hub-modal-actions">
        <button className="hub-btn" onClick={() => goto(0)}>返回修改</button>
        <button className="hub-btn" disabled={lock} onClick={() => void inspect()}>{busy ? '检查中…' : '重新检查'}</button>
        <button className="hub-btn primary" disabled={lock || !!facts.reason || (!!facts.canInstall && !installDocker) || (!facts.matched && !externalDns)}
          onClick={() => goto(2)}>核对安装内容<Icon name="right"/></button>
      </div>
    </section>}
    {step === 2 && check && <section className="hub-config-section">
      <h3>{check.name} → {target.domain}</h3>
      <p>在 {target.host} 新建工作台容器和独立数据卷。{installDocker && '同时安装 Docker。'}
        {mode === 'standalone' ? '使用 Caddy 自动申请证书。' : '保留现有网站，安装后需接入网站代理。'}</p>
      <details className="deploy-guide">
        <summary>复制 {check.files.length} 个文件 · {fmtBytes(check.bytes)} · 跳过 {check.skipped.length} 项</summary>
        <p>只执行一次复制。原项目留在电脑上，之后的编辑保存在云端。请检查代码和共享文件中有没有不应上传的内容。</p>
        <pre>{check.files.join('\n') || '新工作台，无本地文件'}</pre>
        {!!check.skipped.length && <><strong>已排除</strong><pre>{check.skipped.join('\n')}</pre></>}
      </details>
      <label className="hub-field"><span>新的云端工作台口令（请先保存，供队友登录）</span>
        <input autoComplete="new-password" type={show ? 'text' : 'password'} value={code} minLength={12} maxLength={64}
          disabled={lock} onChange={e => { setCode(e.target.value); setConfirmed(false); }}/></label>
      <div className="hub-modal-actions">
        <button className="hub-btn small" onClick={() => setShow(!show)}>{show ? '隐藏' : '显示'}</button>
        <button className="hub-btn small" disabled={lock} onClick={() => { setCode(makeCode()); setConfirmed(false); }}>重新生成</button>
        <button className="hub-btn small" onClick={() => void copy(code)}>复制口令</button>
      </div>
      <div className="hub-hint">每个域名运行一个项目。迁移工作区和共享文件，排除 Git 历史、回收站、常见密钥和本机运行记录。请核对上方清单。</div>
      <label className="hub-check"><input type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)}/>
        我已保存新口令，确认目标服务器、文件清单和安装内容</label>
      <div className="hub-hint">安装期间请保持本机工作台运行。访问检查通过后即可关闭电脑。</div>
      {(!/^[!-~]{12,64}$/.test(code) || new Set(code).size < 5) && <div className="hub-error">请填写 12 至 64 位不含空格的口令，至少使用 5 种字符。</div>}
      <div className="hub-modal-actions">
        <button className="hub-btn" disabled={lock} onClick={() => goto(1)}>返回</button>
        <button className="hub-btn primary" disabled={!confirmed || !/^[!-~]{12,64}$/.test(code) || new Set(code).size < 5 || lock} onClick={() => void start()}>
          {busy ? '正在提交…' : '安装到云服务器'}</button>
      </div>
    </section>}
    {step === 3 && <section className="hub-config-section">
      {job && selected === job.instance && !record && <>
        <h3>{job.domain} · {job.error ? '安装未完成' : job.message}</h3>
        <progress value={job.percent} max={100} aria-label="安装进度"/>
        {job.volume && <div className="hub-hint">数据卷 {job.volume}</div>}
        {job.error ? <div role="alert" className="hub-error">{job.error}。请先检查已创建的资源，避免重复安装。</div>
          : <p>请保持电脑和本机工作台运行，等待上传、安装和启动完成。</p>}
      </>}
      {record && <>
        <div className="deploy-row"><h3>{record.workspace} · {record.domain}</h3>
          <span className="hub-hint">{verified ? '已通过检查' : record.verifiedAt ? '上次通过 ' + new Date(record.verifiedAt).toLocaleString() : '等待访问检查'}</span></div>
        <p>云端工作台已启动，文件保存在服务器上。检查会核对 HTTPS、工作台身份和两条实时协作通道。</p>
        {record.backendPort && <ProxyHelp key={record.instance} record={record}/>}
        <div className="hub-hint">服务 {record.app} · 数据卷 {record.volume}</div>
        {verified && <div className="deploy-help" role="status"><Icon name="ok"/>云端 v{verified} 已连通。现在可以关闭电脑，队友使用新口令登录。</div>}
        <div className="hub-modal-actions">
          {verified && <><button className="hub-btn" onClick={() => void copy('https://' + record.domain)}>复制网址</button>
            <a className="hub-btn" href={'https://' + record.domain} target="_blank" rel="noreferrer">进入云端工作台</a></>}
          <button className="hub-btn primary" disabled={lock} onClick={() => void verify()}>{busy ? '检查中…' : '检查外网访问'}</button>
        </div>
      </>}
      {!job?.running && <div className="deploy-row"><button className="hub-btn" onClick={reset} disabled={lock}>配置另一台服务器</button></div>}
    </section>}
    {error && <div className="hub-error" role="alert">{error}</div>}
    {!job?.running && status.records.length > 0 && <details className="hub-config-section deploy-guide">
      <summary>已部署的域名 · {status.records.length}</summary>
      {status.records.map(r => <div key={r.instance} className="deploy-row">
        <span>{r.workspace} · <bdi>{r.domain}</bdi></span>
        <button className="hub-btn small" disabled={lock} onClick={() => {
          setPassword(''); setKey(null); setSelected(r.instance); goto(3);
        }}>查看状态</button></div>)}
    </details>}
  </div>;
}
export default CloudSetup;
