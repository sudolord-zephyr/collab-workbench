/**
 * cloudflared.js —— Cloudflare 快速隧道（每个公网工作台一条）
 *
 * - 二进制优先用 数据\control\bin\cloudflared.exe（首次从 exe 内嵌资源释放）
 * - 启动 `cloudflared tunnel --no-autoupdate --url http://127.0.0.1:<port>`
 * - 从 stdout/stderr 解析 https://[a-z0-9-]+\.trycloudflare\.com，连通性验证通过后才能接入工作台
 */
'use strict';

const fs = require('fs');
const path = require('path');
const childProcess = require('child_process');
const { createOrigin } = require('./tunnel-origin');

const URL_RE = /https:\/\/(?!api\.)([a-z0-9-]+)\.trycloudflare\.com(?=[\s/|]|$)/i;
const MIN_BINARY_BYTES = 10 * 1024 * 1024;

function candidatePaths(dataDir) {
  return [
    process.env.CLOUDFLARED_PATH,
    path.join(dataDir, 'control', 'bin', 'cloudflared.exe'),
    path.join(path.dirname(process.execPath), 'cloudflared.exe'),
    // pkg 快照内（打包时 tools\bin\cloudflared.exe 作为 assets 内嵌）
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

// A short-lived process can be a perfectly healthy client reporting an HTTP
// error. Re-extract only when the OS actually rejected the binary format.
function failure(output, code) {
  if (/(?:status(?: code)?|HTTP(?:\/[\d.]+)?|response code)\s*[:=]?\s*429\b|too many requests|rate limit(?:ed| exceeded)/i.test(output)) {
    const error = new Error('Cloudflare 暂时限制了新隧道申请（HTTP 429）。');
    error.code = 'tunnel_rate_limited';
    error.retryAfter = Number(output.match(/retry-after\s*[:=]\s*(\d+)/i)?.[1] || 0);
    return error;
  }
  if (/no such host|failed to resolve|lookup .*?(?:timeout|server misbehaving)/i.test(output)) {
    return new Error('无法解析 Cloudflare 地址，请检查 DNS 或网络连接。');
  }
  if (/timed? ?out|deadline exceeded|connection (?:reset|refused)|network is unreachable/i.test(output)) {
    return new Error('无法连接 Cloudflare，请检查网络后重试。');
  }
  const status = output.match(/status(?: code)?\s*[:=]?\s*([45]\d\d)\b/i)?.[1];
  if (status) return new Error('Cloudflare 拒绝了临时隧道申请（HTTP ' + status + '），请稍后重试。');
  return new Error('公网隧道意外结束（退出码 ' + code + '），可在「日志 → 隧道日志」查看详情。');
}

async function startTunnel(opts) {
  const origin = await createOrigin();
  try {
    let tunnel;
    try {
      tunnel = await provision(opts, origin);
    } catch (err) {
      if (err.code !== 'ENOEXEC' || opts.signal?.aborted) throw err;
      ensureBinary({ dataDir: opts.dataDir, force: true });
      tunnel = await provision(opts, origin);
    }
    try {
      await origin.verify(tunnel.url, tunnel.signal);
      if (!tunnel.alive) throw new Error('公网隧道在检查期间断开，请重试。');
      return tunnel;
    } catch (err) {
      tunnel.stop();
      throw err;
    }
  } catch (err) {
    origin.close();
    throw err;
  }
}

function provision({ dataDir, logPath, timeoutMs = 45000, signal }, origin) {
  signal?.throwIfAborted();
  const binary = ensureBinary({ dataDir });
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  try {
    if (fs.statSync(logPath).size > 2 * 1024 * 1024) fs.renameSync(logPath, logPath + '.1');
  } catch { /* log not present */ }
  const log = fs.createWriteStream(logPath, { flags: 'a' });
  log.on('error', () => {}); // a locked log must not terminate the supervisor
  log.write('\n=== ' + new Date().toISOString() + ' cloudflared tunnel -> 127.0.0.1:' + origin.port + ' ===\n');

  return new Promise((resolve, reject) => {
    const controller = new AbortController();
    let child;
    let ready = false;
    let output = '';
    const timer = setTimeout(() => fail(new Error('等待 Cloudflare 分配地址超时，请检查网络后重试。')), timeoutMs);
    const end = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      controller.abort();
      if (!log.writableEnded) log.end();
      if (ready) origin.close();
    };
    function stop() {
      if (controller.signal.aborted) return;
      end();
      if (child && child.exitCode == null && child.signalCode == null) {
        try { child.kill(); } catch { /* already closed */ }
      }
    }
    function fail(err) {
      stop();
      reject(err);
    }
    function cancel() { fail(new Error('正在关闭工作台，已取消公网连接。')); }
    function launchError(err) {
      const problem = new Error('无法启动 cloudflared，请检查程序文件和执行权限（' + (err.code || '未知错误') + '）。');
      problem.code = err.code;
      fail(problem);
    }
    try {
      child = childProcess.spawn(binary, ['tunnel', '--no-autoupdate', '--url', 'http://127.0.0.1:' + origin.port], {
        stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
      });
    } catch (err) { launchError(err); return; }
    signal?.addEventListener('abort', cancel, { once: true });
    const onData = buf => {
      if (controller.signal.aborted) return;
      const text = buf.toString('utf8');
      if (log.writable) log.write(text);
      if (ready) return;
      output = (output + text).slice(-16384);
      const match = output.match(URL_RE);
      if (!match) return;
      ready = true;
      clearTimeout(timer);
      resolve({
        url: match[0], proc: child, signal: controller.signal, stop,
        get alive() { return !controller.signal.aborted && child.exitCode == null && child.signalCode == null; },
        activate: origin.activate,
      });
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', launchError);
    // close follows stdout/stderr, so the last diagnostic is always available.
    child.once('close', code => {
      if (controller.signal.aborted) return;
      end();
      if (!ready) reject(failure(output, code));
    });
  });
}

module.exports = { ensureBinary, startTunnel, URL_RE, MIN_BINARY_BYTES };
