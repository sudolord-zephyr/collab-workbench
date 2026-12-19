/**
 * cloudflared.js —— Cloudflare 快速隧道（每个公网工作台一条）
 *
 * - 二进制优先用 数据\control\bin\cloudflared.exe（首次从 exe 内嵌资源释放）
 * - 启动 `cloudflared tunnel --no-autoupdate --url http://127.0.0.1:<port>`
 * - 从 stdout/stderr 解析 https://[a-z0-9-]+\.trycloudflare\.com（最多等 60s）
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const URL_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/;
const MIN_BINARY_BYTES = 10 * 1024 * 1024;

function candidatePaths(dataDir) {
  return [
    process.env.CLOUDFLARED_PATH,
    path.join(dataDir, 'control', 'bin', 'cloudflared.exe'),
    path.join(path.dirname(process.execPath), 'cloudflared.exe'),
    // pkg 快照内（打包时 tools\bin\cloudflared.exe 作为 assets 内嵌）
    path.join(__dirname, '..', '..', 'tools', 'bin', 'cloudflared.exe'),
    // 开发模式：项目内
    path.join(__dirname, '..', '..', 'tools', 'bin', 'cloudflared.exe'),
  ].filter(Boolean);
}

/** 保证有一个可执行的 cloudflared，返回路径（找不到时回退 PATH 中的 cloudflared）
 *  释放过程原子化：先写 .tmp 校验大小再 rename，避免半截文件永久污染。 */
function ensureBinary({ dataDir, force = false } = {}) {
  const local = path.join(dataDir, 'control', 'bin', 'cloudflared.exe');
  const tmp = `${local}.tmp`;
  if (force) {
    for (const f of [local, tmp]) { try { fs.rmSync(f, { force: true }); } catch { /* ignore */ } }
  }
  try {
    if (fs.existsSync(local) && fs.statSync(local).size > MIN_BINARY_BYTES) return local;
  } catch { /* ignore */ }

  const seen = new Set();
  for (const c of candidatePaths(dataDir)) {
    if (seen.has(c)) continue;
    seen.add(c);
    try {
      if (!fs.existsSync(c)) continue;
      const st = fs.statSync(c);
      if (st.size < MIN_BINARY_BYTES) continue;
      fs.mkdirSync(path.dirname(local), { recursive: true });
      if (path.resolve(c) !== path.resolve(local)) {
        // 不能直接从 pkg 快照执行 exe，统一释放到数据目录；分两步避免半截文件
        fs.copyFileSync(c, tmp);
        const written = fs.statSync(tmp).size;
        if (written !== st.size) throw new Error(`释放大小不一致（${written}/${st.size}）`);
        fs.renameSync(tmp, local);
      }
      if (fs.statSync(local).size <= MIN_BINARY_BYTES) throw new Error('释放后文件大小异常');
      console.log(`[cloudflared] 已就绪：${local}（${(fs.statSync(local).size / 1024 / 1024).toFixed(1)} MB）`);
      return local;
    } catch (e) {
      console.warn(`[cloudflared] 释放失败（${c}）：${e.code || e.message}`);
      try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    }
  }
  return 'cloudflared'; // 交给 PATH
}

/**
 * 启动隧道并等待公网地址。
 * @returns {Promise<{url:string, proc:ChildProcess, stop:()=>void}>}
 */
function startTunnel(opts = {}) {
  return startTunnelOnce(opts).catch(async (e) => {
    // 本地 cloudflared 可能是半截/被隔离的文件：清掉重放一次（自愈）
    if (e && e.code === 'CLOUDFLARED_SUSPECT' && opts.dataDir) {
      console.warn('[cloudflared] 疑似本地二进制损坏，重新释放后重试一次');
      ensureBinary({ dataDir: opts.dataDir, force: true });
      return startTunnelOnce(opts);
    }
    throw e;
  });
}

function startTunnelOnce({ dataDir, port, logPath, timeoutMs = 60000 }) {
  const binary = ensureBinary({ dataDir });
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  try {
    if (fs.statSync(logPath).size > 2 * 1024 * 1024) fs.renameSync(logPath, `${logPath}.1`);
  } catch { /* ignore */ }
  const logStream = fs.createWriteStream(logPath, { flags: 'a' });
  logStream.write(`\n=== ${new Date().toISOString()} cloudflared tunnel -> 127.0.0.1:${port} ===\n`);

  return new Promise((resolve, reject) => {
    let settled = false;
    let child;
    let stopped = false;
    const startedAt = Date.now();
    const stop = () => {
      if (stopped) return;
      stopped = true;
      try { child && child.kill && child.kill(); } catch { /* ignore */ }
      // 必须关掉日志句柄，否则 Windows 上目录改名/删除会 EPERM
      try { logStream.end(); } catch { /* ignore */ }
    };
    try {
      child = spawn(binary, ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${port}`], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (e) {
      try { logStream.end(); } catch { /* ignore */ }
      reject(new Error(`无法启动 cloudflared：${e.message}`));
      return;
    }

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      stop();
      try { logStream.end(); } catch { /* ignore */ }
      reject(new Error('等待 Cloudflare 地址超时（60 秒）。可能是网络无法访问 api.trycloudflare.com，可改用局域网模式或 frp。'));
    }, timeoutMs);

    const onData = (buf) => {
      const s = buf.toString('utf8');
      try { logStream.write(s); } catch { /* ignore */ }
      if (settled) return;
      const m = s.match(URL_RE);
      if (m) {
        settled = true;
        clearTimeout(timer);
        resolve({ url: m[0], proc: child, stop });
      }
    };
    child.stdout && child.stdout.on('data', onData);
    child.stderr && child.stderr.on('data', onData);
    child.on('error', (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { logStream.end(); } catch { /* ignore */ }
      const err = new Error(`cloudflared 启动失败：${e.code || e.message}`);
      err.code = 'CLOUDFLARED_SUSPECT';
      reject(err);
    });
    child.on('exit', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { logStream.end(); } catch { /* ignore */ }
      const err = new Error(`cloudflared 提前退出（code=${code}），详见 cloudflared.log`);
      if (Date.now() - startedAt < 8000) err.code = 'CLOUDFLARED_SUSPECT';
      reject(err);
    });
  });
}

module.exports = { ensureBinary, startTunnel, URL_RE, MIN_BINARY_BYTES };