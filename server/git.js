/**
 * git.js —— 图形化 Git 版本管理（服务端，v0.4.0 内新增，零新增 npm 依赖）
 * ---------------------------------------------------------------------------
 * 设计（见 specs/001-graphical-git/plan.md、research.md、contracts/git-api.md）：
 *  - 通过 child_process.spawn('git', args) 调用部署机本地 Git，参数数组化、白名单子命令、`--` 分隔；
 *  - 所有版本操作走单条 Promise 串行队列（上限 config.GIT_QUEUE_MAX），超限返回 git_busy(429)；
 *  - 单条命令超时 config.GIT_TIMEOUT_MS、输出上限 config.GIT_CMD_MAX_BYTES；
 *  - 仓库根 config.WORKSPACE（默认 workspace/），只纳入 config.GIT_INCLUDE（默认 code,paper），
 *    workspace/.gitignore 忽略 data/ output/ refs/ trash/ .history/；
 *  - 路径统一经 validateRel 校验（data-model.md §9），拒绝绝对路径、..、反斜杠、冒号、隐藏段、
 *    纳入目录外路径与符号链接逃逸；
 *  - 写操作（init/commit/restore/revert/snapshot/tag/cleanup）写审计并广播 {t:'git:changed', payload:{reason, by}}。
 *
 * 覆盖范围：US1（改动/提交）、US2（历史/恢复/撤销）、US3（快照/策略/清理）、US4（里程碑/导出）。
 * 自动快照写入 refs/autosnap/* 独立引用（不移动 HEAD、不进入正式历史），由 index.js 在监听后调用
 * start() 按持久化策略启动定时器，shutdown 时 stop() 清理定时器与导出临时文件。
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

// 允许的 git 子命令白名单（纵深防御：所有调用均来自本模块内部，用户输入只出现在 `--` 之后）
const ALLOWED_SUBCOMMANDS = new Set([
  'version', 'init', 'status', 'add', 'commit', 'log', 'show', 'diff',
  'restore', 'reset', 'revert', 'rev-parse', 'rev-list', 'cat-file',
  'ls-files', 'ls-tree', 'read-tree', 'for-each-ref', 'branch', 'tag', 'archive', 'config',
  'write-tree', 'commit-tree', 'update-ref', 'count-objects', 'gc',
]);

// workspace/.gitignore（契约 §2 / FR-019）：版本库忽略数据、产物、引用、回收站与历史目录
const GITIGNORE_CONTENT = ['data/', 'output/', 'refs/', 'trash/', '.history/'].join('\n') + '\n';

module.exports = function setupGit({ app, config, auth, audit, broadcast }) {
  const workspaceDir = config.WORKSPACE;
  const gitDir = path.join(workspaceDir, '.git');
  const include = config.GIT_INCLUDE.slice();
  const includeLower = include.map((s) => s.toLowerCase());
  const cmdMaxBytes = config.GIT_CMD_MAX_BYTES || 2 * 1024 * 1024;
  const diffMaxBytes = config.GIT_DIFF_MAX_BYTES || config.GIT_DIFF_MAX_KB * 1024;
  const realRootCache = { at: 0, value: '' };
  const sizeCache = { at: 0, value: 0 };
  const availCache = { at: 0, value: { available: false, version: '' } };

  /* ---------- 错误与响应 ---------- */
  function err(code, status, msg, extra) {
    const e = new Error(msg || code);
    e.code = code;
    e.status = status;
    e.msg = msg || code;
    if (extra) Object.assign(e, extra);
    return e;
  }
  const badPath = () => err('git_path_invalid', 400, '路径非法或超出纳入目录');
  const notInit = () => err('git_not_init', 409, '版本库尚未初始化');
  const notFound = (m) => err('git_not_found', 404, m || '对象不存在');
  const unavailable = () => err('git_unavailable', 503, '未检测到可用的 Git，请先在部署机安装 Git for Windows');
  const gitTimeout = () => err('git_timeout', 504, 'Git 命令超时');
  const internal = (m) => err('git_internal', 500, m || '版本操作失败');
  const busy = () => err('git_busy', 429, '当前版本操作较多，请稍后再试', { retryAfterMs: 800 });

  function sanitize(text) {
    if (text == null) return '';
    let s = String(text);
    try { s = s.split(workspaceDir).join('workspace'); } catch { /* ignore */ }
    s = s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ').trim();
    return s.length > 400 ? s.slice(0, 400) + '…' : s;
  }

  function sendError(res, e) {
    const status = e && e.status ? e.status : 500;
    const body = { ok: false, error: (e && e.code) || 'git_internal', msg: (e && e.msg) || '版本操作失败，请稍后重试' };
    if (e && e.conflicts) body.conflicts = e.conflicts;
    if (e && e.retryAfterMs) body.retryAfterMs = e.retryAfterMs;
    if (!res.headersSent) res.status(status).json(body);
  }

  function auditGit(action, req, detail) {
    try {
      audit.write({
        action,
        nick: req.user ? req.user.name : '',
        ip: auth.clientIp(req),
        detail: detail || {},
      });
    } catch { /* 审计失败不影响版本操作 */ }
  }

  function notifyChanged(reason, req) {
    try {
      if (typeof broadcast === 'function') {
        broadcast({ t: 'git:changed', payload: { reason, by: req.user ? req.user.name : '' } });
      }
    } catch { /* 广播失败不影响版本操作 */ }
  }

  /** 统一路由包装：GitError → 契约错误码；未知异常 500 且不崩服务 */
  function handle(fn, failAction) {
    return async (req, res) => {
      try {
        await fn(req, res);
      } catch (e) {
        if (e && e.code && e.status) {
          if (failAction) auditGit(failAction, req, { error: e.code });
          return sendError(res, e);
        }
        const msg = sanitize(e && e.message ? e.message : e);
        console.error('[git] 未预期异常:', msg);
        if (failAction) auditGit(failAction, req, { error: 'git_internal' });
        return sendError(res, internal('版本操作失败，请稍后重试'));
      }
    };
  }

  /* ---------- 命令执行器 ---------- */
  function killTree(child) {
    if (!child || !child.pid) return;
    try {
      if (process.platform === 'win32') {
        spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      } else {
        child.kill('SIGKILL');
      }
    } catch {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }
  }

  /** 执行单条 git 命令（不做串行队列控制，调用方决定） */
  function execGit(args, opt) {
    const options = opt || {};
    const timeoutMs = Math.max(1000, Math.min(config.GIT_TIMEOUT_MS, options.timeoutMs || config.GIT_TIMEOUT_MS));
    return new Promise((resolve) => {
      const res = { code: -1, signal: null, timedOut: false, truncated: false, stdout: '', stderr: '', spawnErr: '' };
      const outChunks = [];
      const errChunks = [];
      let outLen = 0;
      let errLen = 0;
      let settled = false;
      let timer = null;
      let child = null;
      const finish = (code, signal) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        res.code = typeof code === 'number' ? code : res.code;
        res.signal = signal || null;
        res.stdout = Buffer.concat(outChunks).toString('utf8');
        res.stderr = Buffer.concat(errChunks).toString('utf8');
        resolve(res);
      };
      const env = {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0', // 禁止交互式凭据提示
        GIT_PAGER: 'cat',
        GIT_OPTIONAL_LOCKS: '0',
        GIT_ASKPASS: '',
        LC_ALL: 'C',
        LANG: 'C',
        ...(options.env || {}), // 快照用的临时 GIT_INDEX_FILE 等按需覆盖
      };
      try {
        child = spawn('git', args, {
          cwd: workspaceDir,
          windowsHide: true,
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (e) {
        res.spawnErr = e && e.message ? e.message : String(e);
        finish(-1, null);
        return;
      }
      timer = setTimeout(() => {
        res.timedOut = true;
        killTree(child);
        setTimeout(() => finish(-1, 'SIGKILL'), 1500);
      }, timeoutMs);
      child.stdout.on('data', (buf) => {
        outLen += buf.length;
        if (outLen > cmdMaxBytes) {
          // 输出超过上限：终止命令，避免内存被日志/大文件拖垮
          res.truncated = true;
          killTree(child);
          return;
        }
        outChunks.push(buf);
      });
      child.stderr.on('data', (buf) => {
        errLen += buf.length;
        if (errLen <= 64 * 1024) errChunks.push(buf);
      });
      child.on('error', (e) => {
        res.spawnErr = e && e.message ? e.message : String(e);
        finish(-1, null);
      });
      child.on('close', (code, signal) => finish(code, signal));
    });
  }

  /** 白名单校验：跳过全局选项（-c k=v / -C dir 等）后取子命令 */
  function assertAllowed(args) {
    const list = args.map((a) => String(a));
    let i = 0;
    while (i < list.length) {
      const a = list[i];
      if (a === '-c' || a === '-C' || a === '--git-dir' || a === '--work-tree' || a === '--namespace' || a === '--exec-path') {
        i += 2;
        continue;
      }
      if (a.startsWith('-')) { i += 1; continue; }
      break;
    }
    const sub = list[i];
    if (!sub || !ALLOWED_SUBCOMMANDS.has(sub)) throw internal('不允许的 git 子命令');
    return sub;
  }

  function mapGitFailure(r) {
    const text = sanitize((r && (r.stderr || r.stdout)) || '');
    if (/not a git repository|not a git repository \(or any of the parent directories\)/i.test(text)) return notInit();
    if (/could not lock|index\.lock|Permission denied|EBUSY|being used by another process|另一个程序/i.test(text)) {
      return err('git_dirty', 409, '文件正被占用或已锁定，请稍后重试');
    }
    if (/unknown revision|bad revision|not a valid object|invalid object name/i.test(text)) return notFound('提交不存在');
    return internal(text || 'Git 命令执行失败');
  }

  async function runGit(args, opt) {
    const options = opt || {};
    if (!options.skipWhitelist) assertAllowed(args);
    return execGit(args, options);
  }

  async function runGitOrThrow(args, opt) {
    const r = await runGit(args, opt);
    if (r.spawnErr) {
      if (/ENOENT|not recognized|not found/i.test(r.spawnErr)) throw unavailable();
      throw internal('Git 进程启动失败');
    }
    if (r.timedOut) throw gitTimeout();
    if (r.truncated) throw internal('Git 命令输出超过上限');
    if (r.code !== 0) throw mapGitFailure(r);
    return r.stdout;
  }

  /* ---------- 串行队列（FR-015） ---------- */
  let chain = Promise.resolve();
  let pending = 0;
  function enqueue(task) {
    if (pending >= (config.GIT_QUEUE_MAX || 20)) return Promise.reject(busy());
    pending += 1;
    const run = chain.then(() => task());
    chain = run.then(() => undefined, () => undefined);
    return run.finally(() => { pending -= 1; });
  }

  /* ---------- 配置/可用性探测 ---------- */
  function setAvail(available, version) {
    availCache.at = Date.now();
    availCache.value = { available: !!available, version: version || '' };
    return availCache.value;
  }

  /** git --version，60s 缓存（数据模型 §1） */
  function probeGit(force) {
    const now = Date.now();
    if (!force && now - availCache.at < 60000) return Promise.resolve(availCache.value);
    return execGit(['--version'], { timeoutMs: 10000 }).then((r) => {
      if (r.spawnErr || r.code !== 0 || r.timedOut) return setAvail(false, '');
      const line = (r.stdout || '').trim().split('\n')[0] || '';
      return setAvail(/^git version /i.test(line), line);
    });
  }

  function isInitialized() {
    try {
      return fs.existsSync(gitDir)
        && fs.statSync(gitDir).isDirectory()
        && fs.existsSync(path.join(gitDir, 'HEAD'));
    } catch {
      return false;
    }
  }

  /* ---------- 路径安全（data-model.md §9） ---------- */
  function safeRealpath(p) {
    try { return fs.realpathSync.native(p); } catch {
      try { return fs.realpathSync(p); } catch { return path.resolve(p); }
    }
  }

  function workspaceReal() {
    const now = Date.now();
    if (now - realRootCache.at > 60000) {
      realRootCache.at = now;
      realRootCache.value = safeRealpath(workspaceDir);
    }
    return realRootCache.value;
  }

  function isUnder(root, target) {
    const a = String(root).replace(/[\\/]+$/, '').toLowerCase();
    const b = String(target).replace(/[\\/]+$/, '').toLowerCase();
    return b === a || b.startsWith(a + path.sep.toLowerCase());
  }

  /**
   * 校验“相对仓库根的路径”：拒绝绝对路径、`..`、反斜杠、冒号、NUL、隐藏段、
   * 纳入目录外路径与符号链接逃逸。返回原始（规范化分隔符后）相对路径。
   */
  function validateRel(raw) {
    if (typeof raw !== 'string') throw badPath();
    const rel = raw;
    if (!rel || rel.length > 512) throw badPath();
    if (rel !== rel.trim()) throw badPath();
    if (/[\u0000-\u001f]/.test(rel)) throw badPath();
    if (rel.includes('\\') || rel.includes(':')) throw badPath();
    if (path.isAbsolute(rel) || /^[A-Za-z]:/.test(rel)) throw badPath();
    const segs = rel.split('/');
    if (segs.length === 0 || segs.length > 8) throw badPath();
    for (const seg of segs) {
      if (!seg || seg === '.' || seg === '..' || seg.startsWith('.')) throw badPath();
    }
    if (!includeLower.includes(segs[0].toLowerCase())) throw badPath();
    const abs = path.resolve(workspaceDir, rel);
    if (!isUnder(path.resolve(workspaceDir), abs)) throw badPath();
    // 最近已存在祖先目录 realpath 必须在工作区内（防符号链接目录逃逸）
    const rootReal = workspaceReal();
    let probe = path.dirname(abs);
    let guard = 0;
    while (!fs.existsSync(probe) && guard < 32) {
      const up = path.dirname(probe);
      if (up === probe) break;
      probe = up;
      guard += 1;
    }
    if (!isUnder(rootReal, safeRealpath(probe))) throw badPath();
    // 末级组件若为符号链接直接拒绝（避免借链接读写纳入目录之外）
    try {
      const st = fs.lstatSync(abs);
      if (st.isSymbolicLink()) throw badPath();
    } catch (e) {
      if (e && e.code !== 'ENOENT') throw e;
    }
    return rel;
  }

  function normalizeSha(raw) {
    const s = String(raw == null ? '' : raw).trim().toLowerCase();
    if (!/^[0-9a-f]{7,40}$/.test(s)) throw notFound('提交不存在');
    return s;
  }

  /* ---------- 小工具 ---------- */
  function authorCfg(nick) {
    const name = String(nick || '工作台');
    const email = name.replace(/[^\w.+-]/g, '_') + '@workbench.local';
    return ['-c', 'user.name=' + name, '-c', 'user.email=' + email];
  }

  async function headSha() {
    const r = await runGit(['rev-parse', 'HEAD']);
    return r.code === 0 ? (r.stdout || '').trim() : null;
  }

  async function commitCount() {
    const r = await runGit(['rev-list', '--count', 'HEAD']);
    if (r.code !== 0) return 0;
    const n = parseInt((r.stdout || '').trim(), 10);
    return Number.isFinite(n) ? n : 0;
  }

  async function branchName() {
    const r = await runGit(['branch', '--show-current']);
    if (r.code === 0 && (r.stdout || '').trim()) return r.stdout.trim();
    const r2 = await runGit(['rev-parse', '--abbrev-ref', 'HEAD']);
    if (r2.code === 0 && (r2.stdout || '').trim() && r2.stdout.trim() !== 'HEAD') return r2.stdout.trim();
    return 'main';
  }

  function dirSizeBytes(dir) {
    let total = 0;
    const stack = [dir];
    while (stack.length) {
      const cur = stack.pop();
      let entries = [];
      try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
      for (const entry of entries) {
        const p = path.join(cur, entry.name);
        if (entry.isDirectory()) stack.push(p);
        else if (entry.isFile()) {
          try { total += fs.statSync(p).size; } catch { /* 跳过瞬时删除 */ }
        }
      }
    }
    return total;
  }

  function repoSizeMb(force) {
    const now = Date.now();
    if (force || now - sizeCache.at > 60000) {
      sizeCache.at = now;
      sizeCache.value = dirSizeBytes(gitDir);
    }
    return Math.round((sizeCache.value / 1024 / 1024) * 10) / 10;
  }

  function isBinaryFile(abs, size) {
    const limit = 8000;
    try {
      const fd = fs.openSync(abs, 'r');
      try {
        const buf = Buffer.alloc(Math.max(1, Math.min(limit, size || limit)));
        const n = fs.readSync(fd, buf, 0, buf.length, 0);
        for (let i = 0; i < n; i += 1) if (buf[i] === 0) return true;
        return false;
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return false;
    }
  }

  async function oldSize(rel) {
    const r = await runGit(['cat-file', '-s', 'HEAD:' + rel], { timeoutMs: 15000 });
    if (r.code !== 0) return 0;
    const n = parseInt((r.stdout || '').trim(), 10);
    return Number.isFinite(n) ? n : 0;
  }

  async function oldBinary(rel) {
    const r = await runGit(['cat-file', 'blob', 'HEAD:' + rel], { timeoutMs: 15000 });
    if (r.code !== 0) return false;
    return (r.stdout || '').includes('\u0000');
  }

  /* ---------- 改动解析（porcelain v1 -z） ---------- */
  function parsePorcelain(out) {
    const parts = String(out || '').split('\u0000');
    const list = [];
    for (let i = 0; i < parts.length; i += 1) {
      const p = parts[i];
      if (!p || p.length < 3) continue;
      const xy = p.slice(0, 2);
      const rel = p.slice(3);
      let oldPath = null;
      if (/[RC]/.test(xy)) {
        oldPath = parts[i + 1] || null;
        i += 1;
      }
      if (rel) list.push({ xy, path: rel, oldPath });
    }
    return list;
  }

  function mapStatus(xy) {
    if (/[RC]/.test(xy)) return 'renamed';
    if (xy === '??' || /A/.test(xy)) return 'added';
    if (/D/.test(xy)) return 'deleted';
    return 'modified';
  }

  function summarize(items) {
    const out = { total: items.length, added: 0, modified: 0, deleted: 0, renamed: 0 };
    for (const item of items) out[item.status] = (out[item.status] || 0) + 1;
    return out;
  }

  async function collectChanges() {
    const out = await runGitOrThrow(['status', '--porcelain=v1', '-z', '--untracked-files=all']);
    const entries = parsePorcelain(out);
    const result = [];
    for (const entry of entries) {
      let rel;
      try { rel = validateRel(entry.path); } catch { continue; } // 纳入目录之外的改动一律忽略
      let oldPath = null;
      if (entry.oldPath) {
        try { oldPath = validateRel(entry.oldPath); } catch { oldPath = null; }
      }
      const status = mapStatus(entry.xy);
      const abs = path.join(workspaceDir, rel);
      let exists = false;
      let stat = null;
      try { stat = fs.lstatSync(abs); exists = stat.isFile(); } catch { exists = false; }
      let binary = false;
      let size = 0;
      if (exists) {
        size = stat.size;
        binary = isBinaryFile(abs, size);
      } else {
        size = await oldSize(oldPath || rel);
        if (size > 0 && size <= diffMaxBytes) binary = await oldBinary(oldPath || rel);
      }
      result.push({
        path: rel,
        status,
        oldPath: oldPath || null,
        binary,
        size,
        previewable: !binary && size <= diffMaxBytes,
      });
    }
    return result;
  }

  /* ---------- 差异 ---------- */
  function countDiffLines(text) {
    let added = 0;
    let removed = 0;
    for (const line of String(text || '').split('\n')) {
      if (line.startsWith('+++') || line.startsWith('---')) continue;
      if (line.startsWith('+')) added += 1;
      else if (line.startsWith('-')) removed += 1;
    }
    return { added, removed };
  }

  function synthNewFileDiff(text, rel) {
    const lines = String(text || '').split('\n');
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    const body = lines.map((l) => '+' + l).join('\n');
    return 'diff --git a/' + rel + ' b/' + rel + '\n'
      + 'new file mode 100644\n--- /dev/null\n+++ b/' + rel + '\n'
      + '@@ -0,0 +1,' + lines.length + ' @@\n' + body + (body ? '\n' : '');
  }

  const BINARY_RESULT = { binary: true, truncated: true, text: '', added: 0, removed: 0 };

  async function buildWorktreeDiff(rel) {
    const abs = path.join(workspaceDir, rel);
    const trackedR = await runGit(['ls-files', '--error-unmatch', '--', rel]);
    const tracked = trackedR.code === 0;
    const exists = fs.existsSync(abs) && fs.statSync(abs).isFile();
    if (!tracked && !exists) throw notFound('文件不存在');
    if (!tracked) {
      const st = fs.statSync(abs);
      if (st.size > diffMaxBytes) return BINARY_RESULT;
      const raw = fs.readFileSync(abs);
      if (raw.includes(0)) return BINARY_RESULT;
      const text = raw.toString('utf8');
      const diff = synthNewFileDiff(text, rel);
      const counts = countDiffLines(diff);
      return { binary: false, truncated: false, text: diff, added: counts.added, removed: counts.removed };
    }
    const headSize = await oldSize(rel);
    const workSize = exists ? fs.statSync(abs).size : headSize;
    if (Math.max(headSize, workSize) > diffMaxBytes) return BINARY_RESULT;
    let binary = exists ? isBinaryFile(abs, workSize) : false;
    if (!binary && headSize > 0) binary = await oldBinary(rel);
    if (binary) return BINARY_RESULT;
    const diffText = await runGitOrThrow(['diff', '--no-color', '--no-ext-diff', '--unified=3', '--', rel]);
    if (/^Binary files /m.test(diffText) || diffText.includes('\u0000')) return BINARY_RESULT;
    const counts = countDiffLines(diffText);
    return { binary: false, truncated: false, text: diffText, added: counts.added, removed: counts.removed };
  }

  async function buildCommitDiff(fullSha, rel) {
    // 先判断 blob 是否存在：删除类提交里文件不在该提交树中，需要回退到父提交判断大小/二进制
    let size = -1;
    const sizeR = await runGit(['cat-file', '-s', fullSha + ':' + rel], { timeoutMs: 15000 });
    if (sizeR.code === 0) {
      size = parseInt((sizeR.stdout || '').trim(), 10) || 0;
      if (size <= diffMaxBytes) {
        const blobR = await runGit(['cat-file', 'blob', fullSha + ':' + rel], { timeoutMs: 15000 });
        if (blobR.code === 0 && (blobR.stdout || '').includes('\u0000')) return BINARY_RESULT;
      }
    } else {
      const pSizeR = await runGit(['cat-file', '-s', fullSha + '^:' + rel], { timeoutMs: 15000 });
      if (pSizeR.code === 0) {
        size = parseInt((pSizeR.stdout || '').trim(), 10) || 0;
        if (size <= diffMaxBytes) {
          const pBlobR = await runGit(['cat-file', 'blob', fullSha + '^:' + rel], { timeoutMs: 15000 });
          if (pBlobR.code === 0 && (pBlobR.stdout || '').includes('\u0000')) return BINARY_RESULT;
        }
      }
    }
    if (size > diffMaxBytes) return BINARY_RESULT;
    const diffText = await runGitOrThrow(['show', '--no-color', '--no-ext-diff', '--unified=3', '--format=', fullSha, '--', rel]);
    if (!diffText.trim()) throw notFound('该提交未修改此文件');
    if (/^Binary files /m.test(diffText)) return BINARY_RESULT;
    const counts = countDiffLines(diffText);
    return { binary: false, truncated: false, text: diffText, added: counts.added, removed: counts.removed };
  }

  /* ---------- 提交解析 ---------- */
  function parseShortstat(text) {
    const m = /(\d+) files? changed(?:, (\d+) insertions?\(\+\))?(?:, (\d+) deletions?\(-\))?/.exec(String(text || ''));
    if (!m) return { filesChanged: 0, insertions: 0, deletions: 0 };
    return {
      filesChanged: Number(m[1]) || 0,
      insertions: Number(m[2]) || 0,
      deletions: Number(m[3]) || 0,
    };
  }

  function kindOf(message) {
    const msg = String(message || '');
    if (/^(Revert|Reapply) "/.test(msg)) return 'revert';
    if (msg === '初始化版本库') return 'init';
    return 'manual';
  }

  async function tagMap() {
    // 从 refs/tags 读取标签并合并到历史（annotated tag 的 %(*objectname) 为 peeled 提交，优先使用）
    const r = await runGit(['for-each-ref', '--format=%(refname:short)%00%(objectname)%00%(*objectname)', 'refs/tags']);
    const map = {};
    if (r.code !== 0) return map;
    for (const line of (r.stdout || '').split('\n')) {
      if (!line) continue;
      const cols = line.split('\u0000');
      const name = cols[0];
      const target = cols[2] || cols[1];
      if (!name || !target) continue;
      if (!map[target]) map[target] = [];
      map[target].push(name);
    }
    return map;
  }

  async function commitMeta(fullSha) {
    const out = await runGitOrThrow([
      'show', '-s', '--date=iso-strict',
      '--pretty=format:%H%x1f%an%x1f%aI%x1f%s', fullSha,
    ]);
    const cols = String(out || '').split('\x1f');
    const sha = (cols[0] || '').trim();
    const author = cols[1] || '';
    const date = cols[2] || '';
    const message = cols.slice(3).join('\x1f');
    const statOut = await runGit(['show', '--shortstat', '--format=', fullSha]);
    const stat = parseShortstat(statOut.code === 0 ? statOut.stdout : '');
    const tags = await tagMap();
    return {
      sha,
      author,
      date,
      message,
      filesChanged: stat.filesChanged,
      insertions: stat.insertions,
      deletions: stat.deletions,
      kind: kindOf(message),
      tags: tags[sha] || [],
    };
  }

  async function commitFiles(fullSha) {
    const nsOut = await runGitOrThrow(['show', '--name-status', '--format=', '--find-renames', fullSha]);
    const numOut = await runGitOrThrow(['show', '--numstat', '--format=', '--find-renames', fullSha]);
    const nsRows = String(nsOut || '').split('\n').filter(Boolean);
    const numRows = String(numOut || '').split('\n').filter(Boolean);
    const files = [];
    for (let i = 0; i < nsRows.length; i += 1) {
      const cols = nsRows[i].split('\t');
      const code = cols[0] || 'M';
      let rel = cols[1] || '';
      if (/^R/.test(code) && cols.length >= 3) rel = cols[2];
      if (!rel) continue;
      try { validateRel(rel); } catch { continue; }
      let insertions = 0;
      let deletions = 0;
      let binary = false;
      const num = numRows[i];
      if (num) {
        const nc = num.split('\t');
        if (nc.length >= 3) {
          binary = nc[0] === '-' || nc[1] === '-';
          insertions = binary ? 0 : (Number(nc[0]) || 0);
          deletions = binary ? 0 : (Number(nc[1]) || 0);
        }
      }
      const status = /^A/.test(code) ? 'added' : /^D/.test(code) ? 'deleted' : /^R/.test(code) ? 'renamed' : 'modified';
      files.push({ path: rel, status, insertions, deletions, binary });
    }
    return files;
  }

  async function readLog(skip, limit) {
    const total = await commitCount();
    if (total === 0) return { total: 0, items: [] };
    const out = await runGitOrThrow([
      'log',
      '--skip=' + skip,
      '--max-count=' + limit,
      '--date=iso-strict',
      '--pretty=format:__MWC__%H%x1f%an%x1f%aI%x1f%s%x1e',
      '--shortstat',
    ]);
    const tags = await tagMap();
    const chunks = String(out || '').split('__MWC__').slice(1);
    const items = [];
    for (const chunk of chunks) {
      const [head, ...rest] = chunk.split('\x1e');
      if (!head) continue;
      const cols = head.split('\x1f');
      const sha = (cols[0] || '').trim();
      if (!sha) continue;
      const author = cols[1] || '';
      const date = cols[2] || '';
      const message = cols.slice(3).join('\x1f');
      const stat = parseShortstat(rest.join(' '));
      items.push({
        sha,
        author,
        date,
        message,
        filesChanged: stat.filesChanged,
        insertions: stat.insertions,
        deletions: stat.deletions,
        kind: kindOf(message),
        tags: tags[sha] || [],
      });
    }
    return { total, items };
  }

  async function requireCommit(sha) {
    const checkR = await runGit(['cat-file', '-e', sha + '^{commit}']);
    if (checkR.code !== 0) throw notFound('提交不存在');
    const full = await runGit(['rev-parse', sha + '^{commit}']);
    if (full.code !== 0 || !(full.stdout || '').trim()) throw notFound('提交不存在');
    return (full.stdout || '').trim();
  }

  /* ---------- 权限/前置 ---------- */
  function requireEnabled() {
    if (!config.GIT_ENABLED) {
      throw err('git_unavailable', 503, '版本管理功能已关闭（MW_GIT_ENABLED=0），请在部署机开启后重启服务端');
    }
  }

  function requireOwner(req) {
    if (!req.user || req.user.role !== 'owner') {
      throw err('git_permission', 403, '仅队长可执行该版本操作');
    }
  }

  function requireInit() {
    if (!isInitialized()) throw notInit();
  }

  function parseConflicts(stderr) {
    const out = [];
    for (const line of String(stderr || '').split('\n')) {
      const m = /CONFLICT \([^)]+\): (?:Merge conflict in|.*? in) (.+)$/.exec(line.trim());
      if (m && m[1]) out.push(m[1].trim());
    }
    return out;
  }

  /** revert 被“本地改动会被覆盖”拦住时，找出与该提交改动路径重叠的脏文件（用于 409 conflicts） */
  async function overlapWithDirty(sha) {
    try {
      const showR = await runGit(['show', '--name-only', '--format=', sha], { timeoutMs: 15000 });
      if (showR.code !== 0) return [];
      const touched = String(showR.stdout || '').split('\n').filter(Boolean).filter((p) => {
        try { validateRel(p); return true; } catch { return false; }
      });
      if (!touched.length) return [];
      const dirty = new Set();
      for (const item of await collectChanges()) {
        dirty.add(item.path);
        if (item.oldPath) dirty.add(item.oldPath);
      }
      return touched.filter((p) => dirty.has(p));
    } catch {
      return [];
    }
  }

  /* ---------- 自动快照 / 策略 / 里程碑 / 导出（US3 + US4） ---------- */
  const policyFile = path.join(gitDir, 'mw-config.json');
  const snapshotState = { timer: null, nextAt: 0 };
  const exportTemps = new Set();

  function pad2(n) { return String(n).padStart(2, '0'); }

  function formatLocalIso(date) {
    const d = date instanceof Date ? date : new Date(date);
    const off = -d.getTimezoneOffset();
    const sign = off >= 0 ? '+' : '-';
    const oh = pad2(Math.floor(Math.abs(off) / 60));
    const om = pad2(Math.abs(off) % 60);
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate())
      + 'T' + pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds())
      + sign + oh + ':' + om;
  }

  /** 快照 ref 时间戳：YYYYMMDD-HHmmss（本地时间） */
  function formatStamp(date) {
    const d = date instanceof Date ? date : new Date(date);
    return '' + d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate())
      + '-' + pad2(d.getHours()) + pad2(d.getMinutes()) + pad2(d.getSeconds());
  }

  function stampToIso(name) {
    const m = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})$/.exec(String(name || ''));
    if (!m) return '';
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]), 0);
    return formatLocalIso(d);
  }

  function tempPath(prefix, ext) {
    return path.join(os.tmpdir(), prefix + crypto.randomBytes(8).toString('hex') + (ext || ''));
  }

  /** 生效的快照策略：环境变量默认值 + workspace/.git/mw-config.json 覆盖 */
  function defaultPolicy() {
    const envInterval = Number(config.GIT_SNAPSHOT_INTERVAL_MIN);
    const envKeep = Number(config.GIT_SNAPSHOT_KEEP);
    const interval = Number.isFinite(envInterval) && envInterval > 0 ? envInterval : 10;
    const keep = Number.isFinite(envKeep) && envKeep >= 1 ? envKeep : 200;
    return {
      enabled: envInterval !== 0,
      intervalMin: Math.max(1, Math.min(1440, interval)),
      keep: Math.max(1, Math.min(10000, keep)),
    };
  }

  function readPolicy() {
    const policy = defaultPolicy();
    if (!isInitialized()) return policy;
    try {
      const raw = JSON.parse(String(fs.readFileSync(policyFile, 'utf8') || '{}').replace(/^\uFEFF/, ''));
      if (typeof raw.enabled === 'boolean') policy.enabled = raw.enabled;
      if (Number.isInteger(raw.intervalMin) && raw.intervalMin >= 1 && raw.intervalMin <= 1440) policy.intervalMin = raw.intervalMin;
      if (Number.isInteger(raw.keep) && raw.keep >= 1 && raw.keep <= 10000) policy.keep = raw.keep;
      return policy;
    } catch {
      return policy;
    }
  }

  function writePolicy(policy, nick) {
    try {
      fs.mkdirSync(gitDir, { recursive: true });
      const payload = {
        enabled: !!policy.enabled,
        intervalMin: policy.intervalMin,
        keep: policy.keep,
        updatedAt: formatLocalIso(new Date()),
        updatedBy: nick || '',
      };
      fs.writeFileSync(policyFile, JSON.stringify(payload, null, 2) + '\n', 'utf8');
    } catch (e) {
      throw internal('保存快照策略失败: ' + sanitize(e && e.message ? e.message : e));
    }
  }

  function nextSnapshotInMs(policy) {
    if (!policy || !policy.enabled) return null;
    if (!snapshotState.timer) return null;
    if (!isInitialized()) return null;
    return Math.max(0, snapshotState.nextAt - Date.now());
  }

  /** 定时器回调：有改动才创建快照；失败只告警，不影响服务 */
  async function autoSnapshot() {
    try {
      if (!isInitialized()) return null;
      const policy = readPolicy();
      if (!policy.enabled) return null;
      return await enqueue(async () => {
        const changed = await collectChanges();
        if (!changed.length) return null;
        return createSnapshot({ by: '自动快照', auto: true });
      });
    } catch (e) {
      if (!(e && e.code === 'git_nothing_to_commit')) {
        console.warn('[git] 自动快照跳过:', e && e.code ? e.code : (e && e.message ? e.message : e));
      }
      return null;
    }
  }

  function rescheduleSnapshotTimer() {
    if (snapshotState.timer) {
      clearInterval(snapshotState.timer);
      snapshotState.timer = null;
    }
    snapshotState.nextAt = 0;
    const policy = readPolicy();
    if (!policy.enabled || policy.intervalMin < 1) return;
    const ms = Math.max(60000, policy.intervalMin * 60 * 1000); // 策略最小周期 1 分钟
    snapshotState.nextAt = Date.now() + ms;
    const timer = setInterval(() => {
      snapshotState.nextAt = Date.now() + ms;
      autoSnapshot().catch(() => { /* autoSnapshot 内部已兜底 */ });
    }, ms);
    if (typeof timer.unref === 'function') timer.unref();
    snapshotState.timer = timer;
  }

  /** 快照引用列表（默认按 ref 名升序=时间从旧到新；limit 时可按降序取最新） */
  async function listSnapshotRefs(limit, newestFirst) {
    const args = ['for-each-ref', '--sort=' + (newestFirst ? '-refname' : 'refname'), '--format=%(refname)%00%(objectname)'];
    if (limit && limit > 0) args.push('--count=' + limit);
    args.push('refs/autosnap/');
    const r = await runGit(args);
    if (r.code !== 0) return [];
    return String(r.stdout || '').split('\n').filter(Boolean).map((line) => {
      const cols = line.split('\u0000');
      return { ref: cols[0], sha: cols[1] || '' };
    }).filter((x) => x.ref && x.sha);
  }

  async function snapshotFilesChanged(sha) {
    const r = await runGit(['show', '--name-only', '--format=', sha], { timeoutMs: 15000 });
    if (r.code !== 0) return 0;
    return String(r.stdout || '').split('\n').filter(Boolean).length;
  }

  async function snapshotsList(limit) {
    const refs = await listSnapshotRefs(limit, true);
    const items = [];
    for (const item of refs) {
      const name = item.ref.slice('refs/autosnap/'.length);
      items.push({
        ref: item.ref,
        sha: item.sha,
        createdAt: stampToIso(name),
        filesChanged: await snapshotFilesChanged(item.sha),
      });
    }
    return items;
  }

  /** 删除最旧 refs/autosnap/*，使数量不超过 keep（绝不触碰手动提交与 refs/tags） */
  async function pruneSnapshots(keep) {
    const keepN = Math.max(1, Number(keep) || 1);
    const refs = await listSnapshotRefs(0, false);
    const excess = refs.length - keepN;
    const removed = [];
    for (let i = 0; i < excess; i += 1) {
      const r = await runGit(['update-ref', '-d', refs[i].ref]);
      if (r.code === 0) removed.push(refs[i].ref);
    }
    if (removed.length) sizeCache.at = 0;
    return removed;
  }

  /** 生成唯一的 refs/autosnap/<YYYYMMDD-HHmmss>（同一秒已被占用则等到下一秒） */
  async function uniqueSnapshotRef() {
    for (let i = 0; i < 5; i += 1) {
      const stamp = formatStamp(new Date());
      const ref = 'refs/autosnap/' + stamp;
      const r = await runGit(['rev-parse', '-q', '--verify', ref]);
      if (r.code !== 0) return { ref, stamp };
      const wait = 1000 - (Date.now() % 1000) + 20;
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
    throw err('git_dirty', 409, '同一秒内快照请求过多，请稍后重试');
  }

  /**
   * 创建快照（必须在串行队列内调用）：
   * 临时 GIT_INDEX_FILE → read-tree HEAD → add -A 纳入目录 → write-tree →
   * commit-tree（父 HEAD）→ update-ref refs/autosnap/<stamp>；不移动 HEAD、不写工作区。
   */
  async function createSnapshot(opts) {
    requireInit();
    const nick = (opts && opts.by) || '工作台';
    const changed = await collectChanges();
    if (!changed.length) throw err('git_nothing_to_commit', 400, '没有可快照的改动');
    const dirs = include.filter((d) => {
      try { return fs.statSync(path.join(workspaceDir, d)).isDirectory(); } catch { return false; }
    });
    if (!dirs.length) throw err('git_nothing_to_commit', 400, '没有可快照的改动');
    const indexFile = tempPath('mw-git-index-');
    const env = { GIT_INDEX_FILE: indexFile };
    try {
      const headR = await runGit(['rev-parse', 'HEAD']);
      const hasHead = headR.code === 0 && !!String(headR.stdout || '').trim();
      if (hasHead) await runGitOrThrow(['read-tree', 'HEAD'], { env });
      else await runGitOrThrow(['read-tree', '--empty'], { env });
      const addR = await runGit(['add', '-A', '--'].concat(dirs), { env, timeoutMs: 60000 });
      if (addR.code !== 0) {
        if (/did not match|pathspec/i.test(String(addR.stderr || ''))) throw err('git_nothing_to_commit', 400, '没有可快照的改动');
        throw mapGitFailure(addR);
      }
      const tree = String(await runGitOrThrow(['write-tree'], { env })).trim();
      if (hasHead) {
        const headTree = String(await runGitOrThrow(['rev-parse', 'HEAD^{tree}'])).trim();
        if (headTree === tree) throw err('git_nothing_to_commit', 400, '没有可快照的改动');
      }
      const { ref, stamp } = await uniqueSnapshotRef();
      const msg = '快照 ' + stamp.slice(0, 4) + '-' + stamp.slice(4, 6) + '-' + stamp.slice(6, 8)
        + ' ' + stamp.slice(9, 11) + ':' + stamp.slice(11, 13) + ':' + stamp.slice(13, 15);
      const commitArgs = authorCfg(nick).concat(['commit-tree', tree]);
      if (hasHead) commitArgs.push('-p', 'HEAD');
      commitArgs.push('-m', msg);
      const sha = String(await runGitOrThrow(commitArgs, { env })).trim();
      const refR = await runGit(['update-ref', ref, sha]);
      if (refR.code !== 0) throw mapGitFailure(refR);
      const files = await snapshotFilesChanged(sha);
      sizeCache.at = 0;
      await pruneSnapshots(readPolicy().keep);
      return { ref, sha, files };
    } finally {
      try { fs.unlinkSync(indexFile); } catch { /* 临时 index 可能未创建 */ }
    }
  }

  function validateTagName(raw) {
    const name = String(raw == null ? '' : raw).trim();
    if (!name || name.length > 30 || name.startsWith('-')) {
      throw err('git_path_invalid', 400, '里程碑名称需为 1~30 个中文字/字母/数字/-/_ 字符');
    }
    if (!/^[A-Za-z0-9_\-\u4e00-\u9fa5]+$/.test(name)) {
      throw err('git_path_invalid', 400, '里程碑名称仅允许中文字/字母/数字/-/_');
    }
    return name;
  }

  function cleanupExport(file) {
    if (!file) return;
    exportTemps.delete(file);
    try { fs.unlinkSync(file); } catch { /* 不存在/已删除 */ }
  }

  /* =====================================================================
   * 路由
   * ===================================================================== */

  // §1 能力探测（无需登录：只返回布尔/版本，不含敏感路径）
  app.get('/api/git/check', handle(async (req, res) => {
    const probe = await probeGit();
    res.json({
      ok: true,
      available: probe.available,
      version: probe.version || null,
      enabled: probe.available && !!config.GIT_ENABLED && isInitialized(),
      configEnabled: !!config.GIT_ENABLED,
      root: 'workspace',
      include,
    });
  }));

  // §3 状态
  app.get('/api/git/status', auth.requireAuth, handle(async (req, res) => {
    requireEnabled();
    const policy = readPolicy();
    if (!isInitialized()) {
      return res.json({
        ok: true,
        enabled: false,
        branch: 'main',
        commitCount: 0,
        sizeMb: 0,
        warning: null,
        changes: { total: 0, added: 0, modified: 0, deleted: 0, renamed: 0 },
        policy,
        nextSnapshotInMs: null,
      });
    }
    const probe = await probeGit();
    if (!probe.available) throw unavailable();
    const data = await enqueue(async () => {
      const branch = await branchName();
      const count = await commitCount();
      const sizeMb = repoSizeMb();
      let warning = null;
      if (sizeMb > config.GIT_REPO_MAX_MB) warning = 'repo_too_large';
      else if (count > config.GIT_HISTORY_MAX) warning = 'history_too_long';
      const items = await collectChanges();
      return { branch, count, sizeMb, warning, changes: summarize(items) };
    });
    return res.json({
      ok: true,
      enabled: true,
      branch: data.branch,
      commitCount: data.count,
      sizeMb: data.sizeMb,
      warning: data.warning,
      changes: data.changes,
      policy,
      nextSnapshotInMs: nextSnapshotInMs(policy),
    });
  }));

  // §3 改动列表
  app.get('/api/git/changes', auth.requireAuth, handle(async (req, res) => {
    requireEnabled();
    const filter = String(req.query.status || 'all');
    const items = await enqueue(async () => {
      requireInit();
      return collectChanges();
    });
    const wanted = filter === 'all' ? items : items.filter((i) => i.status === filter);
    res.json({ ok: true, items: wanted });
  }));

  // §4 工作区差异
  app.get('/api/git/diff', auth.requireAuth, handle(async (req, res) => {
    requireEnabled();
    const rel = validateRel(String(req.query.path || ''));
    const result = await enqueue(async () => {
      requireInit();
      return buildWorktreeDiff(rel);
    });
    res.json({ ok: true, path: rel, ...result });
  }));

  // §5 提交（全员）
  app.post('/api/git/commit', auth.requireAuth, handle(async (req, res) => {
    requireEnabled();
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const message = typeof body.message === 'string' ? body.message.trim() : '';
    if (!message || message.length > 200) throw err('git_path_invalid', 400, '提交说明需为 1~200 个字符');
    const rawPaths = Array.isArray(body.paths) ? body.paths : [];
    if (!rawPaths.length) throw err('git_nothing_to_commit', 400, '请选择要提交的文件');
    if (rawPaths.length > 500) throw err('git_path_invalid', 400, '一次提交的文件过多');
    const selected = [];
    for (const p of rawPaths) {
      const safe = validateRel(p);
      if (!selected.includes(safe)) selected.push(safe);
    }
    const nick = req.user.name;
    const result = await enqueue(async () => {
      requireInit();
      const before = await collectChanges();
      // 勾选重命名的新路径时，把旧路径一起纳入 add/commit，确保重命名被完整消费
      const expand = new Set(selected);
      for (const item of before) {
        if (selected.includes(item.path) && item.oldPath) expand.add(item.oldPath);
      }
      const paths = Array.from(expand);
      const addR = await runGit(['add', '-A', '--'].concat(paths));
      if (addR.code !== 0) throw mapGitFailure(addR);
      const staged = await runGitOrThrow(['diff', '--cached', '--name-only']);
      if (!staged.trim()) throw err('git_nothing_to_commit', 400, '没有可提交的改动');
      const rc = await runGit(authorCfg(nick).concat(['commit', '--no-verify', '-m', message, '--']).concat(paths));
      if (rc.code !== 0) {
        if (/nothing to commit|did not match any files|no changes added/i.test(rc.stderr)) {
          throw err('git_nothing_to_commit', 400, '没有可提交的改动');
        }
        throw mapGitFailure(rc);
      }
      const sha = (await runGitOrThrow(['rev-parse', 'HEAD'])).trim();
      const showOut = await runGit(['show', '--name-only', '--format=', 'HEAD']);
      const files = showOut.code === 0 ? String(showOut.stdout || '').split('\n').filter(Boolean).length : paths.length;
      // US1-5：提交完成后再次检测同路径是否有新改动
      const after = await collectChanges();
      const dirty = new Set();
      for (const item of after) {
        dirty.add(item.path);
        if (item.oldPath) dirty.add(item.oldPath);
      }
      let changedDuringCommit = false;
      for (const p of paths) {
        if (dirty.has(p)) { changedDuringCommit = true; break; }
      }
      return { sha, files, changedDuringCommit };
    });
    auditGit('git.commit', req, {
      sha: result.sha,
      files: result.files,
      changedDuringCommit: result.changedDuringCommit,
      message: message.slice(0, 100),
    });
    notifyChanged('commit', req);
    res.json({ ok: true, ...result });
  }, 'git.commit'));

  // §6 历史（分页）
  app.get('/api/git/log', auth.requireAuth, handle(async (req, res) => {
    requireEnabled();
    const skip = Math.max(0, Math.min(1000000000, parseInt(req.query.skip, 10) || 0));
    const limit = Math.max(1, Math.min(100, parseInt(req.query.limit, 10) || 50));
    const data = await enqueue(async () => {
      requireInit();
      return readLog(skip, limit);
    });
    res.json({ ok: true, total: data.total, items: data.items });
  }));

  // §6 提交详情
  app.get('/api/git/commit/:sha', auth.requireAuth, handle(async (req, res) => {
    requireEnabled();
    const sha = normalizeSha(req.params.sha);
    const data = await enqueue(async () => {
      requireInit();
      const full = await requireCommit(sha);
      const commit = await commitMeta(full);
      const files = await commitFiles(full);
      return { commit, files };
    });
    res.json({ ok: true, commit: data.commit, files: data.files });
  }));

  // §6 提交内单文件差异
  app.get('/api/git/commit/:sha/diff', auth.requireAuth, handle(async (req, res) => {
    requireEnabled();
    const sha = normalizeSha(req.params.sha);
    const rel = validateRel(String(req.query.path || ''));
    const result = await enqueue(async () => {
      requireInit();
      const full = await requireCommit(sha);
      return buildCommitDiff(full, rel);
    });
    res.json({ ok: true, path: rel, ...result });
  }));

  // §7 恢复单文件（owner）
  app.post('/api/git/restore', auth.requireAuth, handle(async (req, res) => {
    requireEnabled();
    requireOwner(req);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const sha = normalizeSha(body.sha);
    const rel = validateRel(body.path);
    const result = await enqueue(async () => {
      requireInit();
      const full = await requireCommit(sha);
      const existsR = await runGit(['cat-file', '-e', full + ':' + rel]);
      if (existsR.code !== 0) throw notFound('该提交中不存在此文件');
      const restoreR = await runGit(['restore', '--source=' + full, '--', rel]);
      if (restoreR.code !== 0) {
        if (/did not match|pathspec/i.test(restoreR.stderr)) throw notFound('该提交中不存在此文件');
        throw mapGitFailure(restoreR);
      }
      // 让结果表现为“未暂存改动”，避免污染后续提交
      const resetR = await runGit(['reset', '-q', '--', rel]);
      if (resetR.code !== 0) throw mapGitFailure(resetR);
      return { path: rel, restoredFrom: sha, restoredFromFull: full };
    });
    auditGit('git.restore', req, { sha: result.restoredFromFull, path: result.path });
    notifyChanged('restore', req);
    res.json({ ok: true, path: result.path, restoredFrom: result.restoredFrom });
  }, 'git.restore'));

  // §8 撤销提交（owner）
  app.post('/api/git/revert', auth.requireAuth, handle(async (req, res) => {
    requireEnabled();
    requireOwner(req);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const sha = normalizeSha(body.sha);
    const nick = req.user.name;
    const result = await enqueue(async () => {
      requireInit();
      const full = await requireCommit(sha);
      const rc = await runGit(authorCfg(nick).concat(['revert', '--no-edit', full]));
      if (rc.code === 0) {
        const newSha = (await runGitOrThrow(['rev-parse', 'HEAD'])).trim();
        return { newSha, reverted: sha, revertedFull: full };
      }
      // 失败即中止，保证工作区回到操作前状态（US2-4 / FR-010）
      await runGit(['revert', '--abort']);
      const conflicts = parseConflicts(rc.stderr);
      if (conflicts.length || /conflict/i.test(String(rc.stderr || ''))) {
        throw err('git_commit_conflict', 409, '撤销提交时发生冲突，已中止且工作区未改变', {
          conflicts,
          detail: sanitize(rc.stderr).slice(0, 300),
        });
      }
      if (/local changes|would be overwritten|uncommitted|Your local changes/i.test(String(rc.stderr || ''))) {
        // 工作区中同一批文件有未提交改动 → 按契约返回 git_commit_conflict，并给出涉及文件
        const overlap = await overlapWithDirty(full);
        if (overlap.length) {
          throw err('git_commit_conflict', 409, '工作区中这些文件有未提交改动，撤销该提交会产生冲突', { conflicts: overlap });
        }
        throw err('git_dirty', 409, '工作区存在未提交改动，无法撤销该提交');
      }
      throw mapGitFailure(rc);
    });
    auditGit('git.revert', req, { reverted: result.revertedFull, newSha: result.newSha });
    notifyChanged('revert', req);
    res.json({ ok: true, newSha: result.newSha, reverted: result.reverted });
  }, 'git.revert'));

  // §2 初始化（owner）
  app.post('/api/git/init', auth.requireAuth, handle(async (req, res) => {
    requireEnabled();
    requireOwner(req);
    const probe = await probeGit();
    if (!probe.available) throw unavailable();
    if (isInitialized()) {
      const sha = await headSha();
      return res.json({ ok: true, enabled: true, baseline: false, sha });
    }
    const result = await enqueue(async () => {
      let initR = await runGit(['init', '-b', 'main']);
      if (initR.code !== 0) initR = await runGit(['init']);
      if (initR.code !== 0) throw mapGitFailure(initR);
      fs.writeFileSync(path.join(workspaceDir, '.gitignore'), GITIGNORE_CONTENT, 'utf8');
      // 关闭 CRLF 自动转换并关闭路径转义，保证恢复/差异逐字节一致、中文文件名可读
      await runGit(['config', 'core.autocrlf', 'false']);
      await runGit(['config', 'core.safecrlf', 'false']);
      await runGit(['config', 'core.quotepath', 'false']);
      const dirs = include.filter((d) => {
        const abs = path.join(workspaceDir, d);
        try { return fs.statSync(abs).isDirectory(); } catch { return false; }
      });
      const targets = ['.gitignore'].concat(dirs);
      const addR = await runGit(['add', '-A', '--'].concat(targets));
      if (addR.code !== 0) throw mapGitFailure(addR);
      const staged = await runGit(['diff', '--cached', '--name-only']);
      let baseline = false;
      let sha = null;
      if (staged.code === 0 && String(staged.stdout || '').trim()) {
        const rc = await runGit(authorCfg('工作台').concat(['commit', '--no-verify', '-m', '初始化版本库']));
        if (rc.code === 0) {
          baseline = true;
          sha = (await runGitOrThrow(['rev-parse', 'HEAD'])).trim();
        } else if (!/nothing to commit|no changes added/i.test(String(rc.stderr || ''))) {
          throw mapGitFailure(rc);
        }
      }
      return { baseline, sha };
    });
    auditGit('git.init', req, { baseline: result.baseline, sha: result.sha, include });
    notifyChanged('init', req);
    res.json({ ok: true, enabled: true, baseline: result.baseline, sha: result.sha });
  }, 'git.init'));

  /* =====================================================================
   * US3：快照 / 策略 / 清理
   * ===================================================================== */

  // §9 立即快照（全员；不改 HEAD、不进入正式历史）
  app.post('/api/git/snapshot', auth.requireAuth, handle(async (req, res) => {
    requireEnabled();
    const result = await enqueue(async () => {
      requireInit();
      return createSnapshot({ by: req.user.name });
    });
    auditGit('git.snapshot', req, { ref: result.ref, sha: result.sha, files: result.files, source: 'manual' });
    notifyChanged('snapshot', req);
    res.json({ ok: true, ref: result.ref, sha: result.sha, files: result.files });
  }, 'git.snapshot'));

  // §9 快照列表（全员，按时间倒序）
  app.get('/api/git/snapshots', auth.requireAuth, handle(async (req, res) => {
    requireEnabled();
    let limit = parseInt(req.query.limit, 10);
    if (!Number.isFinite(limit)) limit = 20;
    limit = Math.max(1, Math.min(100, limit));
    const items = await enqueue(async () => {
      requireInit();
      return snapshotsList(limit);
    });
    res.json({ ok: true, items });
  }));

  // §9 快照策略（owner；持久化到 workspace/.git/mw-config.json 并即时重排定时器）
  app.post('/api/git/snapshot/policy', auth.requireAuth, handle(async (req, res) => {
    requireEnabled();
    requireOwner(req);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    if (typeof body.enabled !== 'boolean') throw err('git_path_invalid', 400, 'enabled 必须为布尔值');
    const intervalMin = Number(body.intervalMin);
    if (!Number.isInteger(intervalMin) || intervalMin < 1 || intervalMin > 1440) {
      throw err('git_path_invalid', 400, '快照周期需为 1~1440 分钟的整数');
    }
    const keep = Number(body.keep);
    if (!Number.isInteger(keep) || keep < 5 || keep > 5000) {
      throw err('git_path_invalid', 400, '快照保留条数需为 5~5000 的整数');
    }
    const policy = { enabled: body.enabled, intervalMin, keep };
    await enqueue(async () => {
      requireInit();
      writePolicy(policy, req.user.name);
    });
    rescheduleSnapshotTimer();
    auditGit('git.policy', req, { policy });
    res.json({ ok: true, policy });
  }, 'git.policy'));

  // §12 清理（owner）：按 keep 删最旧 refs/autosnap/*；gc=true 时 git gc --prune=now
  app.post('/api/git/cleanup', auth.requireAuth, handle(async (req, res) => {
    requireEnabled();
    requireOwner(req);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const prune = body.pruneSnapshots !== false;
    const gc = body.gc === true;
    const result = await enqueue(async () => {
      requireInit();
      let removedRefs = 0;
      if (prune) {
        const removed = await pruneSnapshots(readPolicy().keep);
        removedRefs = removed.length;
      }
      if (gc) {
        const g = await runGit(['gc', '--prune=now'], { timeoutMs: Math.max(config.GIT_TIMEOUT_MS, 120000) });
        if (g.code !== 0) throw mapGitFailure(g);
      }
      sizeCache.at = 0;
      return { removedRefs, sizeMb: repoSizeMb(true) };
    });
    auditGit('git.cleanup', req, result);
    notifyChanged('cleanup', req);
    res.json({ ok: true, removedRefs: result.removedRefs, sizeMb: result.sizeMb });
  }, 'git.cleanup'));

  /* =====================================================================
   * US4：里程碑标签 / 导出
   * ===================================================================== */

  // §10 创建里程碑（全员；annotated tag，tagger=昵称）
  app.post('/api/git/tag', auth.requireAuth, handle(async (req, res) => {
    requireEnabled();
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const name = validateTagName(body.name);
    const requested = normalizeSha(body.sha);
    const result = await enqueue(async () => {
      requireInit();
      const full = await requireCommit(requested);
      const existR = await runGit(['rev-parse', '-q', '--verify', 'refs/tags/' + name]);
      if (existR.code === 0) throw err('git_tag_exists', 409, '该里程碑名称已存在');
      const msg = '里程碑 ' + name + ' 由 ' + req.user.name + ' 创建';
      const r = await runGit(authorCfg(req.user.name).concat(['tag', '-a', name, '-m', msg, full]));
      if (r.code !== 0) {
        if (/already exists/i.test(String(r.stderr || ''))) throw err('git_tag_exists', 409, '该里程碑名称已存在');
        throw mapGitFailure(r);
      }
      return { name, sha: full };
    });
    auditGit('git.tag', req, { name: result.name, sha: result.sha, action: 'create' });
    notifyChanged('tag', req);
    res.json({ ok: true, name: result.name, sha: result.sha });
  }, 'git.tag'));

  // §10 删除里程碑（owner）
  app.delete('/api/git/tag', auth.requireAuth, handle(async (req, res) => {
    requireEnabled();
    requireOwner(req);
    const name = validateTagName(req.query.name);
    const result = await enqueue(async () => {
      requireInit();
      const existR = await runGit(['rev-parse', '-q', '--verify', 'refs/tags/' + name]);
      if (existR.code !== 0) throw notFound('标签不存在');
      const r = await runGit(['tag', '-d', name]);
      if (r.code !== 0) {
        if (/not found|does not exist/i.test(String(r.stderr || ''))) throw notFound('标签不存在');
        throw mapGitFailure(r);
      }
      return { deleted: name };
    });
    auditGit('git.tag', req, { name, action: 'delete' });
    notifyChanged('tag', req);
    res.json({ ok: true, deleted: result.deleted });
  }, 'git.tag'));

  // §11 导出（全员）：git archive --format=zip 到临时文件 → 流式下载 → 清理
  app.get('/api/git/export/:sha', auth.requireAuth, handle(async (req, res) => {
    requireEnabled();
    const raw = String(req.params.sha || '').trim().toLowerCase();
    if (!/^[0-9a-f]{7,40}$/.test(raw)) throw err('git_path_invalid', 400, '提交 sha 非法');
    const limitMb = Number(config.GIT_EXPORT_MAX_MB) || 0;
    const limitBytes = limitMb * 1024 * 1024;
    const meta = await enqueue(async () => {
      requireInit();
      const full = await requireCommit(raw);
      // 未压缩体积预检（zip 压缩比不可控，用树内文件总大小作为上限判定）
      const lsR = await runGit(['ls-tree', '-r', '-l', full], { timeoutMs: 60000 });
      if (lsR.code !== 0) throw mapGitFailure(lsR);
      let total = 0;
      for (const line of String(lsR.stdout || '').split('\n')) {
        if (!line) continue;
        const tab = line.indexOf('\t');
        const cols = line.slice(0, tab >= 0 ? tab : line.length).trim().split(/\s+/);
        const size = Number(cols[3]);
        if (Number.isFinite(size)) total += size;
      }
      if (limitBytes <= 0 || total > limitBytes) {
        throw err('git_limit', 413, '导出内容超过上限（' + limitMb + 'MB）', { limitMb });
      }
      const file = tempPath('mw-git-export-', '.zip');
      exportTemps.add(file);
      const r = await runGit(['archive', '--format=zip', '--output=' + file, full], { timeoutMs: Math.max(config.GIT_TIMEOUT_MS, 120000) });
      if (r.code !== 0) {
        cleanupExport(file);
        throw mapGitFailure(r);
      }
      let size = 0;
      try { size = fs.statSync(file).size; } catch { size = 0; }
      if (size > limitBytes) {
        cleanupExport(file);
        throw err('git_limit', 413, '导出文件超过上限（' + limitMb + 'MB）', { limitMb });
      }
      return { file, size, sha: full };
    });
    auditGit('git.export', req, { sha: meta.sha, size: meta.size });
    const cleanup = () => cleanupExport(meta.file);
    res.status(200);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', 'attachment; filename="workspace-' + meta.sha.slice(0, 7) + '.zip"');
    res.setHeader('Content-Length', String(meta.size));
    const stream = fs.createReadStream(meta.file);
    stream.on('error', () => {
      cleanup();
      try { res.destroy(); } catch { /* ignore */ }
    });
    res.on('close', cleanup);
    res.on('finish', cleanup);
    stream.pipe(res);
  }, 'git.export'));

  /* ---------- 生命周期 ---------- */
  return {
    /** 服务端监听后由 index.js 调用：按持久化策略注册自动快照定时器（未初始化时定时器空转） */
    start() {
      try {
        rescheduleSnapshotTimer();
      } catch (e) {
        console.warn('[git] 自动快照定时器启动失败:', sanitize(e && e.message ? e.message : e));
      }
    },
    /** 优雅退出：停止定时器并清理未完成的导出临时文件 */
    stop() {
      if (snapshotState.timer) {
        clearInterval(snapshotState.timer);
        snapshotState.timer = null;
      }
      snapshotState.nextAt = 0;
      for (const file of Array.from(exportTemps)) cleanupExport(file);
    },
    // 供测试/其他服务端模块复用的内部能力
    validateRel,
    isInitialized,
    probeGit,
  };
};