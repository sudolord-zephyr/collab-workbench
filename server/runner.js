/**
 * runner.js —— 共享运行器（P0 安全加固：超时 / 并发 / 输出上限）
 *
 * 运行策略（谁能运行）在 ws.js 判定；本模块负责资源限制与执行：
 *  - 并发：MW_RUN_CONCURRENCY（默认 1），已有任务运行中再发起 → 直接拒绝（不排队，契约 11.3）；
 *  - 超时：MW_RUN_TIMEOUT_MS（默认 300000）到点 kill 整个进程树，run:end 带 timedOut:true；
 *  - 输出：单会话累计超过 MW_RUN_MAX_OUTPUT_MB（默认 10MB）截断，run:end 带 truncated:true；
 *  - 每次运行/超时/拒绝写审计（run.start / run.end / run.timeout / run.denied）。
 *
 * 事件由本模块直接产出契约消息（ws.js 只负责广播）：
 *   {t:'run:start', payload:{id, rel, by, timeoutMs, deadline}}
 *   {t:'run:out',   payload:{id, isErr, text, nick}}
 *   {t:'run:end',   payload:{id, code, timedOut, truncated}}
 * 会话缓冲最近 100 条，供 run:history 回放。
 */
const { spawn, execFile } = require('child_process');
const path = require('path');
const fs = require('fs');

module.exports = function createRunner({ WORKSPACE, config, audit }) {
  const TIMEOUT_MS = (config && config.RUN_TIMEOUT_MS) || 300000;
  const CONCURRENCY = Math.max(1, (config && config.RUN_CONCURRENCY) || 1);
  const MAX_OUT = (config && config.RUN_MAX_OUTPUT_BYTES) || 10 * 1024 * 1024;
  const MAX_OUT_MB = (config && config.RUN_MAX_OUTPUT_MB) || 10;
  const BUFS = 100; // 每会话保留的输出片段数

  const sessions = new Map(); // id -> session（运行中 + 已结束，供 history）
  const active = new Map(); // id -> session（正在运行）
  let seq = 0;
  let emit = () => {};

  const stamp = () => new Date().toLocaleTimeString('zh-CN', { hour12: false });
  const auditWrite = (action, nick, detail) => {
    try {
      if (audit && typeof audit.write === 'function') audit.write({ action, nick, detail });
    } catch { /* 审计失败不影响运行 */ }
  };

  /* ---------- 探测解释器 ---------- */
  function detectPython() {
    return new Promise((resolve) => {
      const tryList = process.platform === 'win32' ? ['py', 'python'] : ['python3', 'python'];
      (function next(i) {
        if (i >= tryList.length) return resolve(null);
        const cmd = tryList[i];
        let settled = false;
        const p = spawn(cmd, ['--version'], { windowsHide: true });
        p.on('error', () => { if (!settled) { settled = true; next(i + 1); } });
        p.on('exit', (code) => {
          if (settled) return;
          settled = true;
          if (code === 0) resolve(cmd); else next(i + 1);
        });
      })(0);
    });
  }

  function detectMatlab() {
    return new Promise((resolve) => {
      let settled = false;
      const p = spawn('matlab', ['-help'], { windowsHide: true });
      p.on('error', () => { if (!settled) { settled = true; resolve(false); } });
      p.on('exit', (code) => { if (!settled) { settled = true; resolve(code === 0); } });
    });
  }

  /* ---------- 进程树清理（Windows 上 python 可能再拉起子进程） ---------- */
  function killTree(child) {
    if (!child || !child.pid) return;
    try {
      if (process.platform === 'win32') {
        execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, () => { /* 忽略结果 */ });
      } else {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
      }
    } catch {
      try { child.kill(); } catch { /* 已退出 */ }
    }
  }

  function pushBuf(s, text, isErr) {
    try {
      s.buf.push({ text, isErr, ts: stamp() });
      if (s.buf.length > BUFS) s.buf.splice(0, s.buf.length - BUFS);
    } catch { /* ignore */ }
  }

  /** 输出统一入口：累计字节数，超上限截断并提示一次（run:end.truncated=true） */
  function onOutput(s, text, isErr) {
    if (!text || s.truncated) return;
    let chunk = text;
    const bytes = Buffer.byteLength(chunk, 'utf8');
    if (s.outBytes + bytes > MAX_OUT) {
      const remain = Math.max(0, MAX_OUT - s.outBytes);
      chunk = Buffer.from(chunk, 'utf8').subarray(0, remain).toString('utf8');
      if (chunk) {
        s.outBytes += Buffer.byteLength(chunk, 'utf8');
        pushBuf(s, chunk, isErr);
        emit({ t: 'run:out', payload: { id: s.id, isErr, text: chunk, nick: s.nick } });
      }
      s.truncated = true;
      const note = `\n[工作台] 输出超过 ${MAX_OUT_MB}MB 上限，后续输出已截断。\n`;
      pushBuf(s, note, true);
      emit({ t: 'run:out', payload: { id: s.id, isErr: true, text: note, nick: s.nick } });
      return;
    }
    s.outBytes += bytes;
    pushBuf(s, chunk, isErr);
    emit({ t: 'run:out', payload: { id: s.id, isErr, text: chunk, nick: s.nick } });
  }

  /** 结束会话（幂等）：广播 run:end + 审计，然后清理旧会话 */
  function finish(s, code) {
    if (!s || s.done) return;
    s.done = true;
    s.code = code === undefined ? null : code;
    if (s.timer) { clearTimeout(s.timer); s.timer = null; }
    if (s.killFallback) { clearTimeout(s.killFallback); s.killFallback = null; }
    active.delete(s.id);
    emit({
      t: 'run:end',
      payload: {
        id: s.id,
        code: code === undefined ? null : code,
        timedOut: !!s.timedOut,
        truncated: !!s.truncated,
      },
    });
    auditWrite('run.end', s.nick, {
      id: s.id, rel: s.rel, code: code === undefined ? null : code, timedOut: !!s.timedOut, truncated: !!s.truncated, killed: !!s.killed,
    });
    // 会话只保留最近 50 个，避免长期运行内存增长
    if (sessions.size > 50) {
      for (const [id, x] of sessions) {
        if (sessions.size <= 50) break;
        if (x.done) sessions.delete(id);
      }
    }
  }

  /** 启动会话（解释器已探测好） */
  function start(s) {
    const cwd = path.dirname(s.abs);
    let child;
    try {
      child = s.isMatlab
        ? spawn('matlab', ['-batch', `run('${path.basename(s.abs)}')`], { cwd, windowsHide: true })
        : spawn(s.launcher, [s.abs], { cwd, windowsHide: true });
    } catch (e) {
      onOutput(s, `[启动失败] ${e && e.message ? e.message : e}\n`, true);
      finish(s, -1);
      return;
    }
    s.child = child;
    s.startedAt = Date.now();
    active.set(s.id, s);
    const deadline = s.startedAt + TIMEOUT_MS;
    emit({ t: 'run:start', payload: { id: s.id, rel: s.rel, by: s.nick, timeoutMs: TIMEOUT_MS, deadline } });
    auditWrite('run.start', s.nick, { id: s.id, rel: s.rel, launcher: s.isMatlab ? 'matlab' : s.launcher, timeoutMs: TIMEOUT_MS });

    // 超时保护：到点杀整棵进程树，run:end.timedOut=true
    s.timer = setTimeout(() => {
      if (s.done) return;
      s.timedOut = true;
      auditWrite('run.timeout', s.nick, { id: s.id, rel: s.rel, timeoutMs: TIMEOUT_MS });
      killTree(child);
      // 兜底：Windows 上偶发拿不到 exit 事件，2.5s 后强制收尾
      s.killFallback = setTimeout(() => finish(s, null), 2500);
      if (s.killFallback.unref) s.killFallback.unref();
    }, TIMEOUT_MS);
    if (s.timer.unref) s.timer.unref();

    if (child.stdout) child.stdout.setEncoding('utf8');
    if (child.stderr) child.stderr.setEncoding('utf8');
    if (child.stdout) child.stdout.on('data', (d) => onOutput(s, d, false));
    if (child.stderr) child.stderr.on('data', (d) => onOutput(s, d, true));
    child.on('error', (e) => {
      onOutput(s, `[启动失败] ${e && e.message ? e.message : e}\n`, true);
      finish(s, -1);
    });
    child.on('exit', (code, signal) => {
      onOutput(s, `\n[进程结束 exit=${code == null ? signal : code}] ${stamp()}\n`, false);
      finish(s, code);
    });
    child.on('close', () => finish(s, null)); // exit 后 close 可能重复触发，finish 幂等
  }

  /**
   * 运行 code/ 下 .py/.m。
   * 返回：{ok:true, id} / {ok:false, msg} / {ok:false, busy:true, msg}
   * clientId：前端 run:exec 自带的关联 id（可选，用于 run:start/run:end 对应）
   */
  async function runFile(rel, nick, clientId) {
    if (!/^(code)\/[^/]+\.(py|m)$/.test(rel)) return { ok: false, msg: '仅支持 code/ 下 .py/.m 文件' };
    const abs = path.join(WORKSPACE, rel);
    if (!fs.existsSync(abs)) return { ok: false, msg: '文件不存在: ' + rel };

    // 并发上限：已有任务运行中直接拒绝（契约 11.3：不排队）
    if (active.size >= CONCURRENCY) {
      auditWrite('run.denied', nick, { rel, reason: 'busy', concurrency: CONCURRENCY });
      return { ok: false, busy: true, msg: '已有运行任务，请稍后再试' };
    }

    const isMatlab = rel.endsWith('.m');
    let launcher = null;
    if (isMatlab) {
      const hasM = await detectMatlab();
      if (!hasM) return { ok: false, msg: 'MATLAB 未安装或不在 PATH' };
      launcher = 'matlab';
    } else {
      launcher = await detectPython();
      if (!launcher) return { ok: false, msg: '未检测到 Python（尝试 py / python / python3）' };
    }

    // 再查一次并发（解释器探测是异步的，期间可能已有任务启动）
    if (active.size >= CONCURRENCY) {
      auditWrite('run.denied', nick, { rel, reason: 'busy', concurrency: CONCURRENCY });
      return { ok: false, busy: true, msg: '已有运行任务，请稍后再试' };
    }

    let id = typeof clientId === 'string' && /^[\w:.-]{1,64}$/.test(clientId) ? clientId : '';
    if (!id || sessions.has(id)) id = `run${Date.now()}_${++seq}`;
    const s = {
      id, rel, nick, abs, isMatlab, launcher,
      buf: [], child: null, outBytes: 0, truncated: false, timedOut: false, killed: false,
      done: false, startedAt: 0, timer: null, killFallback: null,
    };
    sessions.set(id, s);
    start(s);
    return { ok: true, id };
  }

  function history(id) {
    const s = sessions.get(id);
    return s ? s.buf : [];
  }

  /** 最近/进行中的运行摘要（访客握手快照回填用；不改成员行为） */
  function recent() {
    const out = [];
    for (const s of sessions.values()) {
      out.push({
        id: s.id,
        rel: s.rel,
        nick: s.nick,
        done: !!s.done,
        startedAt: Number(s.startedAt) || 0,
        code: s.code == null ? null : s.code,
        timedOut: !!s.timedOut,
        killed: !!s.killed,
        outBytes: Number(s.outBytes) || 0,
      });
    }
    return out.slice(-50);
  }

  /** 手动终止：杀进程树（run:end 会带 killed 语义，前端按 code 展示即可） */
  function kill(id) {
    const s = sessions.get(id);
    if (!s || s.done) return false;
    if (s.child) {
      s.killed = true;
      killTree(s.child);
      if (!s.killFallback) {
        s.killFallback = setTimeout(() => finish(s, null), 2500);
        if (s.killFallback.unref) s.killFallback.unref();
      }
      return true;
    }
    return false;
  }

  function setEmitter(fn) { emit = typeof fn === 'function' ? fn : () => {}; }

  /** 优雅退出：终止所有活动进程 */
  function stop() {
    for (const s of active.values()) {
      s.killed = true;
      killTree(s.child);
      finish(s, null);
    }
  }

  return { runFile, history, recent, kill, setEmitter, stop };
};
