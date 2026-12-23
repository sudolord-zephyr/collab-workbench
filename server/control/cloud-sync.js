/**
 * cloud-sync.js —— 内置 SSH 双向同步（本机 ↔ 云服务器）
 *
 * 传输：本机用 OpenSSH 客户端建立 `ssh -N -L 本地随机端口:127.0.0.1:云端管理端口` 隧道，
 *       再通过云端管理 API（/api/admin/sync/*）读写文件 —— 不依赖 scp/rsync/远程 shell 引号，
 *       文件名按 UTF-8 JSON/URL 传递，中文路径安全。
 * 合并：sync-plan.js 三方合并（上次基线 + 本地清单 + 云端清单）；
 *       两边都改 → 较新/策略指定者为主文件，另一份保存为 .conflict-<side>-<stamp> 副本并同步两边。
 * 安全：只在「设置」里保存 SSH 主机/用户/私钥路径与云端管理口令；不保存 SSH 密码；
 *       同步根为工作台根目录（不含 runtime/日志/密钥/归档/控制数据）；删除保护默认开启。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const net = require('net');
const crypto = require('crypto');
const { spawn } = require('child_process');

const cloudStore = require('./cloud-store');
const syncScope = require('./sync-scope');
const { planSync } = require('./sync-plan');

const TUNNEL_READY_TIMEOUT_MS = 20000;
// 自动同步检查周期；可用环境变量缩短（仅测试/调试用）
const AUTO_TICK_MS = Math.max(200, Number(process.env.MW_CLOUD_SYNC_TICK_MS) || 10000);
const MAX_LOGS = 120;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowIso = () => new Date().toISOString();

function mapByPath(files) {
  const m = new Map();
  for (const f of files || []) m.set(f.path, f);
  return m;
}

function safeRename(from, to) {
  try {
    fs.renameSync(from, to);
  } catch (e) {
    if (process.platform === 'win32') {
      try { fs.rmSync(to, { force: true }); } catch { /* ignore */ }
      fs.renameSync(from, to);
    } else {
      throw e;
    }
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.unref();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

function httpJson(baseUrl, pathname, { method = 'GET', body = null, cookie = '', timeoutMs = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(baseUrl + pathname); } catch (e) { reject(new Error(`云端地址无效：${baseUrl}`)); return; }
    const data = body == null ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const req = http.request({
      hostname: u.hostname, port: u.port || 80, path: u.pathname + u.search, method,
      headers: {
        ...(data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}),
        ...(cookie ? { Cookie: cookie } : {}),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* ignore */ }
        resolve({ status: res.statusCode, headers: res.headers, json, text });
      });
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('请求云端超时')));
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

function httpUpload(baseUrl, pathname, { filePath, mtimeMs, cookie, timeoutMs = 10 * 60 * 1000 } = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(baseUrl + pathname); } catch (e) { reject(new Error(`云端地址无效：${baseUrl}`)); return; }
    let st;
    try { st = fs.statSync(filePath); } catch (e) { reject(new Error(`本地文件不存在：${filePath}`)); return; }
    const req = http.request({
      hostname: u.hostname, port: u.port || 80, path: u.pathname + u.search, method: 'PUT',
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': st.size,
        'X-Sync-Mtime': String(Math.round(mtimeMs || st.mtimeMs)),
        ...(cookie ? { Cookie: cookie } : {}),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* ignore */ }
        resolve({ status: res.statusCode, json, text });
      });
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('上传超时')));
    req.on('error', reject);
    const rs = fs.createReadStream(filePath);
    rs.on('error', (e) => { try { req.destroy(e); } catch { /* ignore */ } });
    rs.pipe(req);
  });
}

function httpDownload(baseUrl, pathname, { destPath, expectedSha, cookie, timeoutMs = 10 * 60 * 1000 } = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(baseUrl + pathname); } catch (e) { reject(new Error(`云端地址无效：${baseUrl}`)); return; }
    const req = http.request({
      hostname: u.hostname, port: u.port || 80, path: u.pathname + u.search, method: 'GET',
      headers: { ...(cookie ? { Cookie: cookie } : {}) },
    }, (res) => {
      if (res.statusCode !== 200) {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          let msg = `下载失败（HTTP ${res.statusCode}）`;
          try { const j = JSON.parse(Buffer.concat(chunks).toString('utf8')); if (j && j.msg) msg = j.msg; } catch { /* ignore */ }
          reject(new Error(msg));
        });
        return;
      }
      const dir = path.dirname(destPath);
      const tmp = path.join(dir, `.workbench-sync-tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`);
      try { fs.mkdirSync(dir, { recursive: true }); } catch (e) { reject(new Error(`无法创建目录 ${dir}：${e.message}`)); return; }
      const ws = fs.createWriteStream(tmp);
      const hash = crypto.createHash('sha256');
      let size = 0;
      const cleanup = () => { try { ws.destroy(); } catch { /* ignore */ } try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ } };
      res.on('data', (c) => { size += c.length; hash.update(c); });
      res.on('error', (e) => { cleanup(); reject(e); });
      ws.on('error', (e) => { cleanup(); reject(new Error(`写入本地文件失败：${e.message}`)); });
      ws.on('finish', () => {
        const sha = hash.digest('hex');
        if (expectedSha && sha !== expectedSha) {
          cleanup();
          reject(new Error(`下载校验不一致：${destPath}`));
          return;
        }
        try {
          const mt = Number(res.headers['x-sync-mtime']);
          if (Number.isFinite(mt) && mt > 0) { const d = new Date(mt); try { fs.utimesSync(tmp, d, d); } catch { /* ignore */ } }
          safeRename(tmp, destPath);
          resolve({ status: 200, sha256: sha, size, mtimeMs: Number.isFinite(mt) && mt > 0 ? mt : Date.now() });
        } catch (e) {
          cleanup();
          reject(new Error(`写入本地文件失败：${e.message}`));
        }
      });
      res.pipe(ws);
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('下载超时')));
    req.on('error', reject);
    req.end();
  });
}

function createCloudSync({ hub, dataDir }) {
  const stateFile = path.join(dataDir, 'control', 'cloud-sync-state.json');
  const logFile = path.join(dataDir, 'control', 'cloud-sync.log');
  const directUrl = String(process.env.MW_CLOUD_SYNC_DIRECT_URL || '').trim().replace(/\/+$/, '');

  const logs = [];
  let running = false;
  let lastResult = null;
  let lastAttemptAt = Date.now();
  let lastSyncAt = 0;
  let timer = null;

  function log(msg, level = 'info') {
    const line = `[${nowIso()}] ${level === 'error' ? 'ERROR ' : ''}${msg}`;
    logs.push(line);
    while (logs.length > MAX_LOGS) logs.shift();
    try {
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
      try {
        if (fs.existsSync(logFile) && fs.statSync(logFile).size > 2 * 1024 * 1024) {
          fs.writeFileSync(logFile, '', 'utf8');
        }
      } catch { /* ignore */ }
      fs.appendFileSync(logFile, line + '\n', 'utf8');
    } catch { /* ignore */ }
  }

  function remoteKey(cfg) {
    if (directUrl) return `direct:${directUrl}`;
    return `${cfg.ssh.user}@${cfg.ssh.host}:${cfg.ssh.port}`;
  }

  function loadBase(cfg, remoteRoot, localRoot) {
    try {
      const s = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      if (!s || s.localRoot !== localRoot || s.remoteRoot !== remoteRoot || s.remoteKey !== remoteKey(cfg)) {
        return { files: {}, stale: true };
      }
      return { files: s.files && typeof s.files === 'object' ? s.files : {} };
    } catch {
      return { files: {} };
    }
  }

  function saveBase(cfg, remoteRoot, localRoot, filesMap) {
    const data = {
      version: 1,
      savedAt: Date.now(),
      localRoot,
      remoteRoot,
      remoteKey: remoteKey(cfg),
      files: filesMap,
    };
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    const tmp = `${stateFile}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(data), 'utf8');
    try { safeRename(tmp, stateFile); } catch (e) { try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ } throw e; }
  }

  function loadLastSyncAt() {
    try {
      const s = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      lastSyncAt = Number(s.savedAt) || 0;
      if (lastSyncAt > 0) lastAttemptAt = lastSyncAt;
    } catch { /* ignore */ }
  }
  loadLastSyncAt();

  function requireSyncConfig(cfg) {
    const miss = [];
    if (!cfg.adminCode) miss.push('云端管理口令');
    if (!directUrl) {
      if (!cfg.ssh.host) miss.push('云服务器 IP/域名');
      if (!cfg.ssh.user) miss.push('SSH 用户名');
    }
    if (miss.length) throw new Error(`请先在「设置 → 云服务器与同步」填写：${miss.join('、')}`);
  }

  async function loginRemote(baseUrl, code) {
    const r = await httpJson(baseUrl, '/api/admin/login', { method: 'POST', body: { code }, timeoutMs: 20000 });
    if (r.status !== 200 || !r.json || !r.json.ok) {
      if (r.status === 401) throw new Error('云端管理口令错误（请填云服务器的管理口令，不是工作台登录口令）');
      if (r.status === 429) throw new Error((r.json && r.json.msg) || '云端管理页登录尝试过多，请稍后再试');
      throw new Error(`云端管理页登录失败：HTTP ${r.status}`);
    }
    const sc = r.headers['set-cookie'];
    const raw = Array.isArray(sc) ? sc[0] : sc;
    const cookie = String(raw || '').split(';')[0];
    if (!cookie) throw new Error('云端管理页未返回会话 cookie');
    return cookie;
  }

  async function openTunnel(cfg) {
    requireSyncConfig(cfg);
    if (directUrl) {
      return { baseUrl: directUrl, close: async () => {}, direct: true };
    }
    const key = cloudStore.expandLocalPath(cfg.ssh.keyPath);
    if (key && !fs.existsSync(key)) throw new Error(`SSH 私钥文件不存在：${key}`);
    const localPort = await freePort();
    const args = [];
    if (key) args.push('-i', key);
    args.push(
      '-p', String(cfg.ssh.port),
      '-o', 'BatchMode=yes',
      '-o', 'ConnectTimeout=10',
      '-o', 'ExitOnForwardFailure=yes',
      '-o', 'StrictHostKeyChecking=accept-new',
      '-o', 'ServerAliveInterval=15',
      '-o', 'ServerAliveCountMax=3',
      '-N',
      '-L', `127.0.0.1:${localPort}:127.0.0.1:${cfg.ssh.adminPort}`,
      `${cfg.ssh.user}@${cfg.ssh.host}`,
    );
    let child;
    try {
      child = spawn('ssh', args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    } catch (e) {
      throw new Error(`无法启动 ssh：${e.message}`);
    }
    let errText = '';
    let exited = false;
    let exitInfo = '';
    child.stderr.on('data', (b) => { errText += b.toString('utf8'); if (errText.length > 6000) errText = errText.slice(-6000); });
    child.on('error', (e) => { exited = true; exitInfo = e.code === 'ENOENT' ? '未找到 ssh 命令，请安装 Windows OpenSSH 客户端或 Git for Windows' : e.message; });
    child.on('exit', (code, signal) => { exited = true; if (!exitInfo) exitInfo = `ssh 退出（code=${code}${signal ? `，signal=${signal}` : ''}）`; });
    const baseUrl = `http://127.0.0.1:${localPort}`;
    const started = Date.now();
    let ready = false;
    while (Date.now() - started < TUNNEL_READY_TIMEOUT_MS) {
      if (exited) break;
      try {
        const r = await httpJson(baseUrl, '/api/admin/ping', { timeoutMs: 1500 });
        if (r.status === 200) { ready = true; break; }
      } catch { /* retry */ }
      await sleep(300);
    }
    if (!ready) {
      try { child.kill(); } catch { /* ignore */ }
      const tail = errText.trim().split(/\r?\n/).filter(Boolean).slice(-3).join(' | ');
      throw new Error(`SSH 隧道建立失败${exitInfo ? `（${exitInfo}）` : ''}${tail ? `：${tail}` : ''}。请确认服务器已加入公钥、SSH 主机/端口/用户名正确`);
    }
    const close = async () => { try { child.kill(); } catch { /* ignore */ } };
    return { baseUrl, close, direct: false };
  }

  async function withRemote(cfg, fn) {
    const tunnel = await openTunnel(cfg);
    try {
      const cookie = await loginRemote(tunnel.baseUrl, cfg.adminCode);
      return await fn({ baseUrl: tunnel.baseUrl, cookie, tunnel });
    } finally {
      try { await tunnel.close(); } catch { /* ignore */ }
    }
  }

  async function testConnection(input) {
    let cfg;
    if (input && typeof input === 'object') {
      try { cfg = cloudStore.normalize(input, hub.getCloudConfig()); } catch (e) { throw new Error(e.message || '云服务器配置无效'); }
    } else {
      cfg = hub.getCloudConfig();
    }
    requireSyncConfig(cfg);
    const started = Date.now();
    const res = await withRemote(cfg, async ({ baseUrl, cookie }) => {
      const st = await httpJson(baseUrl, '/api/admin/state', { cookie, timeoutMs: 20000 });
      if (st.status !== 200 || !st.json || !st.json.ok) throw new Error(`读取云端状态失败：HTTP ${st.status}`);
      return {
        version: st.json.version || '',
        root: st.json.root || '',
        workspaces: Array.isArray(st.json.workspaces) ? st.json.workspaces.length : 0,
        running: Array.isArray(st.json.workspaces) ? st.json.workspaces.filter((w) => w.status === 'running').length : 0,
        archived: Array.isArray(st.json.archived) ? st.json.archived.length : 0,
      };
    });
    log(`连接测试成功：${cfg.ssh.user || 'direct'}@${cfg.ssh.host || directUrl}（云端 v${res.version}${res.root ? `，根目录 ${res.root}` : ''}）`);
    return { ok: true, remote: res, elapsedMs: Date.now() - started };
  }

  // 审核只存于当前管家进程。轮询只返回摘要，打开确认框后才读取文件列表。
  let pendingReview = null;
  function getReview(id) {
    if (!pendingReview || pendingReview.id !== id) return null;
    return { id, files: pendingReview.files };
  }

  async function performSync(cfg, { review = null, auto = false } = {}) {
    const localRoot = path.resolve(hub.root);
    const started = Date.now();
    return withRemote(cfg, async ({ baseUrl, cookie }) => {
      log(`开始${auto ? '自动' : ''}同步：本地 ${localRoot} ↔ 云端 ${cfg.ssh.user || 'direct'}@${cfg.ssh.host || directUrl}`);
      const mf = await httpJson(baseUrl, '/api/admin/sync/manifest', { cookie, timeoutMs: 5 * 60 * 1000 });
      if (mf.status !== 200 || !mf.json || !mf.json.ok) throw new Error(`读取云端文件清单失败：${mf.status === 401 ? '云端管理会话失效' : `HTTP ${mf.status}`}`);
      const remoteRoot = String(mf.json.root || '');
      const remoteFiles = Array.isArray(mf.json.files) ? mf.json.files : [];
      if (!remoteRoot) throw new Error('云端未返回工作台根目录');

      const localScan = await syncScope.scan(localRoot);
      const localFiles = localScan.files;
      const baseInfo = loadBase(cfg, remoteRoot, localRoot);
      if (baseInfo.stale) log('检测到云服务器/目录变化，忽略旧同步基线，本次按首次同步合并（两边都不同的文件会保留冲突副本）');
      const plan = planSync({
        local: localFiles, remote: remoteFiles, base: baseInfo.files,
        policy: cfg.sync.conflictPolicy || 'newest', stamp: syncScope.stamp(),
      });
      const lm = mapByPath(localFiles);
      const rm = mapByPath(remoteFiles);
      if (plan.blocked || review) {
        // 即使重试时数量降至阈值以内，也不能把确认套用到变化后的清单。
        const files = plan.ops.filter(op => op.type === 'delete-local' || op.type === 'delete-remote')
          .map(op => ({ side: op.type === 'delete-local' ? 'local' : 'remote', path: op.path }))
          .sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
        const signature = JSON.stringify([remoteKey(cfg), cfg.ssh.adminPort, localRoot, remoteRoot,
          files.map(f => [f.side, f.path, (f.side === 'local' ? lm : rm).get(f.path).sha256])]);
        if (!review || review.signature !== signature) {
          const err = new Error(review ? '待删除文件或同步目标已变化，本次未执行，请重新核对。' : plan.blocked.msg);
          err.code = 'plan_changed';
          if (plan.blocked) {
            const id = crypto.randomUUID();
            pendingReview = { id, signature, files };
            err.code = 'delete_guard';
            err.details = { ...plan.blocked, reviewId: id,
              local: plan.stats.deletesLocal, remote: plan.stats.deletesRemote };
          }
          throw err;
        }
      }
      log(`清单：本地 ${localFiles.length} 个，云端 ${remoteFiles.length} 个。上传 ${plan.stats.uploads}、下载 ${plan.stats.downloads}、删本地 ${plan.stats.deletesLocal}、删云端 ${plan.stats.deletesRemote}、冲突 ${plan.stats.conflicts}、恢复 ${plan.stats.restored}`);

      const localAbs = (rel) => path.join(localRoot, ...rel.split('/'));
      const enc = (rel) => `/api/admin/sync/file?path=${encodeURIComponent(rel)}`;
      let uploaded = 0, downloaded = 0, deletedLocal = 0, deletedRemote = 0, conflictsDone = 0;

      async function verifyLocalHash(rel) {
        const cur = await syncScope.hashFile(localAbs(rel));
        return cur;
      }

      async function uploadOne(rel, { label = '' } = {}) {
        const abs = localAbs(rel);
        let st;
        try { st = fs.statSync(abs); } catch { throw new Error(`本地文件不存在：${rel}`); }
        const sha = await syncScope.hashFile(abs);
        const r = await httpUpload(baseUrl, enc(rel), { filePath: abs, mtimeMs: Math.round(st.mtimeMs), cookie });
        if (r.status !== 200 || !r.json || !r.json.ok) {
          throw new Error(`上传失败：${rel}（${r.json && r.json.msg ? r.json.msg : `HTTP ${r.status}`}）`);
        }
        if (r.json.sha256 && r.json.sha256 !== sha) throw new Error(`上传校验不一致：${rel}`);
        uploaded += 1;
        if (label) log(label);
      }

      async function downloadOne(rel, targetRel = rel, { label = '', count = true } = {}) {
        const want = rm.get(rel);
        const expected = want ? want.sha256 : undefined;
        const dest = localAbs(targetRel);
        const r = await httpDownload(baseUrl, enc(rel), { destPath: dest, expectedSha: expected, cookie });
        if (count) downloaded += 1;
        if (label) log(label);
        return r;
      }

      async function deleteLocalOne(rel) {
        try { fs.rmSync(localAbs(rel), { force: true }); } catch (e) { throw new Error(`删除本地文件失败：${rel}（${e.message}）`); }
        deletedLocal += 1;
        log(`删除本地：${rel}`);
      }

      async function deleteRemoteOne(rel) {
        const r = await httpJson(baseUrl, '/api/admin/sync/delete', { method: 'POST', body: { path: rel }, cookie, timeoutMs: 30000 });
        if (r.status !== 200 || !r.json || !r.json.ok) throw new Error(`删除云端文件失败：${rel}（${r.json && r.json.msg ? r.json.msg : `HTTP ${r.status}`}）`);
        deletedRemote += 1;
        log(`删除云端：${rel}`);
      }

      // 1) 普通上传/下载/删除
      for (const op of plan.ops) {
        if (op.type === 'upload') {
          const expected = lm.get(op.path);
          if (expected) {
            const cur = await verifyLocalHash(op.path);
            if (cur !== expected.sha256) throw new Error(`文件在同步期间被修改：${op.path}，请重新同步`);
          }
          await uploadOne(op.path, { label: `上传：${op.path}` });
        } else if (op.type === 'download') {
          await downloadOne(op.path, op.path, { label: `下载：${op.path}` });
        } else if (op.type === 'delete-local') {
          await deleteLocalOne(op.path);
        } else if (op.type === 'delete-remote') {
          await deleteRemoteOne(op.path);
        }
      }

      // 2) 冲突：保存失败方副本到两边，再把主文件同步到两边
      for (const c of plan.conflicts) {
        log(`冲突：${c.path} → 以${c.winner === 'local' ? '本地' : '云端'}为准，另一份保存为 ${c.conflictPath}`);
        if (c.loser === 'local') {
          // 本地旧内容保存为副本：本地复制 + 上传副本
          const src = localAbs(c.path);
          const dst = localAbs(c.conflictPath);
          try { fs.mkdirSync(path.dirname(dst), { recursive: true }); fs.copyFileSync(src, dst); } catch (e) { throw new Error(`创建冲突副本失败：${c.conflictPath}（${e.message}）`); }
          await uploadOne(c.conflictPath, { label: `上传冲突副本：${c.conflictPath}` });
        } else {
          // 云端旧内容保存为副本：下载到本地副本 + 上传副本到云端
          await downloadOne(c.path, c.conflictPath, { label: `下载冲突副本：${c.conflictPath}`, count: false });
          await uploadOne(c.conflictPath, { label: `上传冲突副本：${c.conflictPath}` });
        }
        if (c.winner === 'local') {
          await uploadOne(c.path, { label: `上传主文件：${c.path}` });
        } else {
          await downloadOne(c.path, c.path, { label: `下载主文件：${c.path}` });
        }
        conflictsDone += 1;
      }

      // 3) 成功后以本地最终清单作为下次基线
      const finalScan = await syncScope.scan(localRoot);
      const filesMap = {};
      for (const f of finalScan.files) filesMap[f.path] = { sha256: f.sha256, size: f.size, mtimeMs: f.mtimeMs };
      saveBase(cfg, remoteRoot, localRoot, filesMap);
      lastSyncAt = Date.now();
      const result = {
        ok: true,
        at: lastSyncAt,
        durationMs: Date.now() - started,
        localRoot,
        remoteRoot,
        uploaded,
        downloaded,
        deletedLocal,
        deletedRemote,
        conflicts: conflictsDone,
        restored: plan.stats.restored || 0,
        localFiles: finalScan.files.length,
        remoteFiles: remoteFiles.length,
        skipped: [...(localScan.skipped || []), ...(mf.json.skipped || [])].slice(0, 20),
      };
      log(`同步完成：上传 ${uploaded}、下载 ${downloaded}、删本地 ${deletedLocal}、删云端 ${deletedRemote}、冲突 ${conflictsDone}，耗时 ${(result.durationMs / 1000).toFixed(1)}s`);
      return result;
    });
  }

  function startSync({ force = false, reviewId, config = null, auto = false } = {}) {
    if (running) { const e = new Error('同步正在进行中，请稍候'); e.code = 'sync_busy'; throw e; }
    if (force && (auto || config || !pendingReview || pendingReview.id !== reviewId)) {
      const e = new Error('本次确认已过期，请重新同步并核对删除范围');
      e.code = 'review_expired';
      throw e;
    }
    const review = force ? pendingReview : null;
    if (config && typeof config === 'object') {
      try { hub.updateCloudConfig(config); } catch (e) { throw new Error(e.message || '云服务器配置无效'); }
    }
    const cfg = hub.getCloudConfig();
    requireSyncConfig(cfg);
    pendingReview = null;
    running = true;
    lastAttemptAt = Date.now();
    lastResult = null;
    const p = (async () => {
      try {
        const r = await performSync(cfg, { review, auto });
        lastResult = { ok: true, ...r };
      } catch (e) {
        lastResult = {
          ok: false,
          at: Date.now(),
          error: e && e.message ? e.message : String(e),
          code: e && e.code ? e.code : '',
          blocked: e && e.details ? e.details : null,
        };
        log(`同步失败：${lastResult.error}`, 'error');
      } finally {
        running = false;
      }
    })();
    p.catch(() => {});
    return { started: true };
  }

  function getStatus() {
    return {
      running,
      lastAttemptAt,
      lastSyncAt,
      lastResult,
      logs: logs.slice(-80),
      directMode: !!directUrl,
    };
  }

  function autoTick() {
    if (running) return;
    let cfg;
    try { cfg = hub.getCloudConfig(); } catch { return; }
    if (!cfg.sync || !cfg.sync.auto || !cfg.adminCode) return;
    if (!directUrl && (!cfg.ssh.host || !cfg.ssh.user)) return;
    const intervalMs = Number(process.env.MW_CLOUD_SYNC_INTERVAL_MS) || Math.max(1, Number(cfg.sync.intervalMin) || 10) * 60000;
    if (Date.now() - lastAttemptAt < intervalMs) return;
    try { startSync({ auto: true }); } catch (e) { if (e && e.code !== 'sync_busy') log(`自动同步未启动：${e.message}`, 'error'); }
  }

  timer = setInterval(autoTick, AUTO_TICK_MS);
  if (timer && typeof timer.unref === 'function') timer.unref();

  function stop() {
    if (timer) { clearInterval(timer); timer = null; }
  }

  return { testConnection, startSync, getStatus, getReview, stop, _performSyncForTest: performSync };
}

module.exports = { createCloudSync };
