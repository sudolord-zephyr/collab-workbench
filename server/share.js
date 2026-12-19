/**
 * share.js —— 共享文件夹模块（v0.4.0：token 鉴权 + 分片上传 + 运行时目录隐藏）
 * 存储目录：MATHWORK_SHARE / MW_SHARE，默认 <项目>/share（旧版为 D:\work，可用环境变量覆盖）
 * 接口（均需 token；局域网模式 MW_LEGACY_CODE_WS=1 时兼容旧 ?code=）：
 *   GET    /api/share/info      共享信息 + 主机局域网 IP + SMB 入口 + 公网/分片上传能力
 *   GET    /api/share/list      ?dir=相对子目录（可空）→ 目录内容（files + dirs；隐藏 . 开头项）
 *   POST   /api/share/upload    ?dir=相对子目录，字段名 file（旧版小文件上传，同名自动改名）
 *   GET    /api/share/download  ?path=文件相对路径（兼容 ?name= 根目录文件名；支持 Range）
 *   DELETE /api/share/delete    ?path=文件或空子目录相对路径 → 移入回收站（P0：不再物理删除）
 *   POST   /api/share/rename    body {path, name} 重命名文件/目录（同级）
 *   回收站：见 trash.js（/api/share/trash/list|restore|purge）
 *   分片上传：见 upload.js（/api/share/upload/init|chunk|complete|status|abort）
 * 安全：相对路径逐段白名单清洗 + realpath 越界防护；.mw-uploads、.trash 与 . 开头项不可列出/下载/删除。
 */
const path = require('path');
const fs = require('fs');
const multer = require('multer');

module.exports = function setupShare({ app, shareDir, auth, config, broadcast, hostIps = [], audit }) {
  try {
    fs.mkdirSync(shareDir, { recursive: true });
  } catch (e) {
    console.error('[share] 共享目录创建失败:', e.message);
  }
  // 共享根真实路径（用于越界校验）
  let rootReal = shareDir;
  try { rootReal = fs.realpathSync(shareDir); } catch { /* 保持原样 */ }
  const rootPre = rootReal.endsWith(path.sep) ? rootReal : rootReal + path.sep;

  function notify(msg) {
    try { if (typeof broadcast === 'function') broadcast(msg); } catch { /* 广播失败不影响主流程 */ }
  }

  // 鉴权：token（Authorization / x-mw-token / ?token= / cookie）；局域网旧口令在 auth 内兼容
  const requireAuth = auth.requireAuth;

  /** 单段名称清洗：拒绝路径穿越/非法字符
   * 安全要点（v0.4.0 安全修复）：Windows 会把 "a\\..\\..\\x" 里的反斜杠当目录分隔符，
   * 仅过滤 <>:"|?* 不足以防越界。文件名一律不允许 "/" 与 "\\"（目录层级只能由 sanitizeRel 产生）；
   * 同时拒绝 Windows 会静默归一化的「结尾点/空格」（".. " 会被当作 ".."）与保留设备名。
   */
  function sanitizeSeg(raw) {
    if (typeof raw !== 'string') return null;
    if (raw.includes('/') || raw.includes('\\')) return null;
    let seg = raw.replace(/[\x00-\x1f\x7f<>:"|?*]/g, '_').trim();
    if (!seg || seg === '.' || seg === '..') return null;
    if (/[.\s]$/.test(seg)) return null;
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(seg)) return null;
    if (seg.length > 120) seg = seg.slice(0, 120);
    return seg;
  }

  /** 相对路径清洗（允许多层子目录），失败返回 null */
  function sanitizeRel(raw) {
    if (typeof raw !== 'string') return null;
    const parts = String(raw).replace(/\\/g, '/').split('/');
    const segs = [];
    for (const p of parts) {
      if (!p) continue;                 // 容忍 //、首尾 /
      const seg = sanitizeSeg(p);
      if (!seg) return null;
      segs.push(seg);
    }
    return segs.join('/');
  }

  /** 隐藏路径判定：.mw-uploads（分片临时目录）与其他 . 开头项一律不可访问 */
  function hasHidden(rel) {
    if (typeof rel !== 'string') return true;
    return rel.split('/').some((s) => s.startsWith('.'));
  }

  /** 相对路径 → 绝对路径（realpath 越界防护） */
  function resolveUnderRoot(rel) {
    if (typeof rel !== 'string') return null;
    const abs = path.resolve(rootReal, rel);
    const absLow = abs.toLowerCase();
    if (absLow !== rootReal.toLowerCase() && !absLow.startsWith(rootPre.toLowerCase())) return null;
    return abs;
  }

  function statInfo(abs, displayName) {
    const st = fs.statSync(abs);
    return {
      name: displayName || path.basename(abs),
      size: st.isFile() ? st.size : 0,
      mtime: st.mtimeMs,
      isDir: st.isDirectory(),
    };
  }

  const auditWrite = (action, nick, ip, detail) => {
    try {
      if (audit && typeof audit.write === 'function') audit.write({ action, nick, ip, detail });
    } catch { /* 审计失败不影响主流程 */ }
  };

  // 回收站：DELETE 改为移动；/api/share/trash/* 三个接口在此挂载
  const trashApi = require('./trash')({
    app,
    config,
    auth,
    audit,
    notify,
    share: { sanitizeSeg, sanitizeRel, resolveUnderRoot, hasHidden, rootReal, shareDir },
  });

  // 旧版小文件上传（multer 动态目录：dir 参数指定子目录；保留以兼容旧前端）
  const upload = multer({
    storage: multer.diskStorage({
      destination: (req, file, cb) => {
        const relDir = sanitizeRel(String((req.query && req.query.dir) || ''));
        const abs = resolveUnderRoot(relDir || '');
        if (!abs || hasHidden(relDir || '')) return cb(new Error('非法目录'));
        try {
          fs.mkdirSync(abs, { recursive: true });
          cb(null, abs);
        } catch (e) {
          cb(e);
        }
      },
      filename: (req, file, cb) => {
        // 部分客户端（旧 IE/手机壳）会带 "C:\\fakepath\\xxx" 或完整路径：先取 basename，
        // 再走严格单段清洗；任何分隔符都无法进入最终文件名。
        const rawName = String((file && file.originalname) || '').replace(/\\/g, '/');
        const base = sanitizeSeg(path.basename(rawName));
        if (!base || base.startsWith('.')) return cb(new Error('非法文件名'));
        // 同名不覆盖：自动追加 (n)
        const relDir = sanitizeRel(String((req.query && req.query.dir) || ''));
        const absDir = resolveUnderRoot(relDir || '');
        if (!absDir) return cb(new Error('非法目录'));
        let name = base;
        const dot = base.lastIndexOf('.');
        const stem = dot > 0 ? base.slice(0, dot) : base;
        const ext = dot > 0 ? base.slice(dot) : '';
        let n = 1;
        while (fs.existsSync(path.join(absDir, name))) {
          name = `${stem} (${n})${ext}`;
          n += 1;
        }
        cb(null, name);
      },
    }),
    limits: { fileSize: 500 * 1024 * 1024 }, // 单文件上限 500MB
  });

  // 共享信息 + SMB 指引（主机 IP 由服务端探测）+ 公网/分片上传能力
  app.get('/api/share/info', requireAuth, (req, res) => {
    res.json({
      ok: true,
      root: shareDir,
      hostIps,
      smb: hostIps.map((ip) => `\\\\${ip}\\work`),
      wan: {
        enabled: !!config.PUBLIC_URL,
        publicUrl: config.PUBLIC_URL,
      },
      upload: {
        chunkMb: config.CHUNK_MB,
        maxFileMb: config.MAX_UPLOAD_MB,
        resumable: true,
      },
    });
  });

  // 列出共享目录（dir 相对子目录，可空=根；. 开头项隐藏）
  app.get('/api/share/list', requireAuth, (req, res) => {
    const dir = sanitizeRel(String(req.query.dir || ''));
    if (dir === null || hasHidden(dir)) return res.status(400).json({ ok: false, msg: '非法目录' });
    const abs = resolveUnderRoot(dir || '');
    if (!abs) return res.status(400).json({ ok: false, msg: '非法目录' });
    let ents;
    try {
      if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
        return res.status(404).json({ ok: false, msg: '目录不存在' });
      }
      ents = fs.readdirSync(abs, { withFileTypes: true });
    } catch (e) {
      return res.status(500).json({ ok: false, msg: '目录不可读: ' + e.message });
    }
    const files = [];
    const dirs = [];
    for (const e of ents) {
      if (e.name.startsWith('.')) continue; // 隐藏 .mw-uploads 等运行时/隐藏项
      const rel = dir ? `${dir}/${e.name}` : e.name;
      if (e.isDirectory()) {
        dirs.push({ name: e.name, path: rel });
      } else if (e.isFile()) {
        try {
          const st = fs.statSync(path.join(abs, e.name));
          files.push({ name: e.name, path: rel, size: st.size, mtime: st.mtimeMs });
        } catch { /* 忽略瞬时文件 */ }
      }
    }
    files.sort((a, b) => a.name.localeCompare(b.name));
    dirs.sort((a, b) => a.name.localeCompare(b.name));
    res.json({ ok: true, root: shareDir, dir, files, dirs });
  });

  // 上传文件到指定子目录（字段名 file；旧版兼容）
  app.post('/api/share/upload', requireAuth, (req, res) => {
    upload.single('file')(req, res, (err) => {
      if (err) {
        const msg = err.code === 'LIMIT_FILE_SIZE' ? '文件超过 500MB 上限' : (err.message || '上传失败');
        return res.status(400).json({ ok: false, msg });
      }
      if (!req.file) return res.status(400).json({ ok: false, msg: '缺少文件字段 file' });
      const dir = sanitizeRel(String((req.query && req.query.dir) || '')) || '';
      notify({ t: 'share:changed', payload: { name: dir ? `${dir}/${req.file.filename}` : req.file.filename } });
      auditWrite('share.upload', req.user.name, auth.clientIp(req), {
        name: req.file.filename, size: req.file.size, dir, mode: 'single',
      });
      return res.json({ ok: true, name: req.file.filename, size: req.file.size, dir });
    });
  });

  // 下载共享文件（支持 Range；中文名用 res.download 默认 Content-Disposition）
  app.get('/api/share/download', requireAuth, (req, res) => {
    // 兼容旧参数 ?name=（仅根目录文件）与新增 ?path=（相对路径）
    const rel = sanitizeRel(String(req.query.path != null ? req.query.path : req.query.name || ''));
    if (!rel || hasHidden(rel)) return res.status(400).json({ ok: false, msg: '非法路径' });
    const abs = resolveUnderRoot(rel);
    if (!abs) return res.status(400).json({ ok: false, msg: '非法路径' });
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      return res.status(404).json({ ok: false, msg: '文件不存在' });
    }
    return res.download(abs, path.basename(abs));
  });

  // 删除文件或空子目录（P0：移入回收站，不再物理删除；非空目录拒绝，避免误删整树）
  app.delete('/api/share/delete', requireAuth, (req, res) => {
    const rel = sanitizeRel(String(req.query.path || ''));
    if (!rel || hasHidden(rel)) return res.status(400).json({ ok: false, msg: '非法路径' });
    const abs = resolveUnderRoot(rel);
    if (!abs) return res.status(400).json({ ok: false, msg: '非法路径' });
    if (!fs.existsSync(abs)) return res.status(404).json({ ok: false, msg: '路径不存在' });
    try {
      const st = fs.statSync(abs);
      if (st.isDirectory() && fs.readdirSync(abs).length > 0) {
        return res.status(400).json({ ok: false, msg: '目录非空，请先清空目录内容' });
      }
      const meta = trashApi.moveToTrash(rel, abs, req.user.name);
      notify({ t: 'share:changed', payload: { deleted: rel, trashed: true, id: meta.id } });
      auditWrite('share.delete', req.user.name, auth.clientIp(req), { path: rel, trashId: meta.id, isDir: !!meta.isDir });
      return res.json({ ok: true, trashed: true, id: meta.id });
    } catch (e) {
      return res.status(500).json({ ok: false, msg: '删除失败: ' + e.message });
    }
  });

  // 重命名文件/目录（同级重命名；name 为单段新名称）
  app.post('/api/share/rename', requireAuth, (req, res) => {
    const rel = sanitizeRel(String((req.body && req.body.path) || ''));
    const name = sanitizeSeg(String((req.body && req.body.name) || ''));
    if (!rel || !name || hasHidden(rel) || name.startsWith('.')) {
      return res.status(400).json({ ok: false, msg: '非法路径或名称' });
    }
    const abs = resolveUnderRoot(rel);
    if (!abs) return res.status(400).json({ ok: false, msg: '非法路径' });
    if (!fs.existsSync(abs)) return res.status(404).json({ ok: false, msg: '路径不存在' });
    const next = path.join(path.dirname(abs), name);
    if (fs.existsSync(next)) return res.status(409).json({ ok: false, msg: '已存在同名文件/目录' });
    try {
      fs.renameSync(abs, next);
    } catch (e) {
      return res.status(500).json({ ok: false, msg: '重命名失败: ' + e.message });
    }
    const parentRel = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '';
    const newRel = parentRel ? `${parentRel}/${name}` : name;
    notify({ t: 'share:changed', payload: { renamed: rel, to: newRel } });
    return res.json({ ok: true, path: newRel });
  });

  // 新建文件夹（在 dir 子目录下创建单段名称的目录；同名已存在报 409）
  app.post('/api/share/mkdir', requireAuth, (req, res) => {
    const dir = sanitizeRel(String((req.body && req.body.dir) || ''));
    const name = sanitizeSeg(String((req.body && req.body.name) || ''));
    if (dir === null || !name || hasHidden(dir) || name.startsWith('.')) {
      return res.status(400).json({ ok: false, msg: '非法目录或名称' });
    }
    const absDir = resolveUnderRoot(dir || '');
    if (!absDir) return res.status(400).json({ ok: false, msg: '非法目录' });
    if (!fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) {
      return res.status(404).json({ ok: false, msg: '父目录不存在' });
    }
    const target = path.join(absDir, name);
    if (fs.existsSync(target)) return res.status(409).json({ ok: false, msg: '已存在同名文件/目录' });
    try {
      fs.mkdirSync(target, { recursive: true });
    } catch (e) {
      return res.status(500).json({ ok: false, msg: '新建文件夹失败: ' + e.message });
    }
    const newRel = dir ? `${dir}/${name}` : name;
    notify({ t: 'share:changed', payload: { created: newRel, dir: true } });
    auditWrite('share.mkdir', req.user.name, auth.clientIp(req), { path: newRel });
    return res.json({ ok: true, path: newRel });
  });

  // 分片上传（断点续传）挂载：/api/share/upload/init|chunk|complete|status|abort
  const uploadApi = require('./upload')({
    app,
    config,
    auth,
    audit,
    share: { sanitizeSeg, sanitizeRel, resolveUnderRoot, hasHidden, rootReal, shareDir },
    broadcast,
  });

  return {
    sanitizeSeg,
    sanitizeRel,
    resolveUnderRoot,
    hasHidden,
    statInfo,
    rootReal,
    shareDir,
    trashApi,
    uploadApi,
  };
};