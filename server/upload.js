/**
 * upload.js —— 共享文件库分片上传（断点续传，v0.4.0）
 *
 * 接口（统一前缀 /api/share/upload，全部 token 鉴权，允许 ?token=）：
 *   POST   /init      { dir, name, size, fingerprint } → { uploadId, offset, chunkSize, name, dir, resume }
 *   PUT    /chunk     ?uploadId=&offset=  原始字节（application/octet-stream）
 *   POST   /complete  { uploadId }  → 原子重命名落盘并广播 share:changed
 *   GET    /status    ?uploadId= 或 ?fingerprint=&dir=&name=&size=
 *   DELETE /abort     ?uploadId=
 *
 * 存储：<shareRoot>/.mw-uploads/<uploadId>.part + <uploadId>.json
 *   - .mw-uploads 在 list/info 中隐藏，且不可被下载/删除（share.js 负责过滤）
 *   - 启动时与每小时清理更新时间超过 24h 的残留
 * 安全：dir/name 复用 share.js 的清洗与 realpath 越界防护；size 在 init 阶段校验上限。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const STALE_MS = 24 * 3600 * 1000;
const CLEAN_INTERVAL_MS = 3600 * 1000;

function sha1(s) {
  return crypto.createHash('sha1').update(s, 'utf8').digest('hex');
}

function newUploadId() {
  return 'u_' + crypto.randomBytes(8).toString('hex');
}

module.exports = function setupUpload({ app, config, auth, share, broadcast, audit }) {
  const UP_DIR = path.join(share.rootReal, '.mw-uploads');
  const metaPath = (id) => path.join(UP_DIR, id + '.json');
  const partPath = (id) => path.join(UP_DIR, id + '.part');
  const busy = new Set();
  const auditWrite = (action, nick, ip, detail) => {
    try {
      if (audit && typeof audit.write === 'function') audit.write({ action, nick, ip, detail });
    } catch { /* 审计失败不影响上传 */ }
  };

  try {
    fs.mkdirSync(UP_DIR, { recursive: true });
  } catch (e) {
    console.error('[upload] 分片目录创建失败:', e.message);
  }

  const notify = (name, size) => {
    try { if (typeof broadcast === 'function') broadcast({ t: 'share:changed', payload: { name, size } }); } catch { /* 广播失败不影响落盘 */ }
  };

  /* ---------- 元数据读写 ---------- */
  const isUploadId = (id) => typeof id === 'string' && /^u_[0-9a-f]{16}$/.test(id);

  function readMeta(id) {
    if (!isUploadId(id)) return null;
    try {
      const j = JSON.parse(fs.readFileSync(metaPath(id), 'utf8'));
      if (j && j.uploadId === id && typeof j.size === 'number') return j;
    } catch { /* 不存在或损坏 */ }
    return null;
  }

  function writeMeta(meta) {
    const mp = metaPath(meta.uploadId);
    const tmp = mp + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(meta), 'utf8');
    try {
      fs.renameSync(tmp, mp);
    } catch {
      try { fs.unlinkSync(mp); } catch { /* ignore */ }
      fs.renameSync(tmp, mp);
    }
  }

  function deleteFiles(id) {
    try { fs.unlinkSync(partPath(id)); } catch { /* ignore */ }
    try { fs.unlinkSync(metaPath(id)); } catch { /* ignore */ }
  }

  function listMetas() {
    let names = [];
    try { names = fs.readdirSync(UP_DIR); } catch { return []; }
    const out = [];
    for (const f of names) {
      if (!f.endsWith('.json')) continue;
      const id = f.slice(0, -'.json'.length);
      const m = readMeta(id);
      if (m) out.push(m);
    }
    return out;
  }

  function findByKey(key) {
    let best = null;
    for (const m of listMetas()) {
      if (m.key !== key) continue;
      if (!m.offset || m.offset <= 0) continue;
      try {
        if (!fs.existsSync(partPath(m.uploadId))) continue;
        if (fs.statSync(partPath(m.uploadId)).size <= 0) continue;
      } catch { continue; }
      if (!best || (m.updatedAt || 0) > (best.updatedAt || 0)) best = m;
    }
    return best;
  }

  /* ---------- 文件名/目录 ---------- */
  function pickName(dirAbs, base) {
    let name = base;
    const dot = base.lastIndexOf('.');
    const stem = dot > 0 ? base.slice(0, dot) : base;
    const ext = dot > 0 ? base.slice(dot) : '';
    let n = 1;
    while (fs.existsSync(path.join(dirAbs, name))) {
      name = `${stem} (${n})${ext}`;
      n += 1;
      if (n > 999) break;
    }
    return name;
  }

  function readRaw(req, limit) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let total = 0;
      let done = false;
      const finish = (fn, arg) => {
        if (done) return;
        done = true;
        req.removeListener('data', onData);
        req.removeListener('end', onEnd);
        req.removeListener('error', onError);
        fn(arg);
      };
      const onData = (c) => {
        total += c.length;
        if (total > limit) {
          const err = new Error('分片过大');
          err.code = 'TOO_LARGE';
          finish(reject, err);
          try { req.resume(); } catch { /* 丢弃剩余请求体 */ }
          return;
        }
        chunks.push(c);
      };
      const onEnd = () => finish(resolve, Buffer.concat(chunks));
      const onError = (e) => finish(reject, e);
      req.on('data', onData);
      req.on('end', onEnd);
      req.on('error', onError);
    });
  }

  function badRequest(res, msg) {
    return res.status(400).json({ ok: false, msg });
  }

  /* ---------- POST /init ---------- */
  app.post('/api/share/upload/init', auth.requireAuth, (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const dir = share.sanitizeRel(String(body.dir == null ? '' : body.dir));
    if (dir === null || share.hasHidden(dir)) return badRequest(res, '非法目录');

    const name = share.sanitizeSeg(String(body.name || ''));
    if (!name || name.startsWith('.')) return badRequest(res, '非法文件名');

    const size = Number(body.size);
    if (!Number.isInteger(size) || size < 0) return badRequest(res, '非法文件大小');
    if (size > config.MAX_UPLOAD_BYTES) {
      return badRequest(res, `文件超过上限 ${config.MAX_UPLOAD_MB}MB`);
    }

    const dirAbs = share.resolveUnderRoot(dir);
    if (!dirAbs) return badRequest(res, '非法目录');
    try {
      fs.mkdirSync(dirAbs, { recursive: true });
    } catch (e) {
      return res.status(400).json({ ok: false, msg: '目标目录不可用: ' + e.message });
    }

    const fingerprint = String(body.fingerprint == null ? '' : body.fingerprint).slice(0, 200);
    const key = sha1(`${dir}|${name}|${size}|${fingerprint}`);

    // 断点续传：同 fingerprint 的未完成上传直接续传
    const found = findByKey(key);
    if (found) {
      let offset = found.offset || 0;
      try { offset = fs.statSync(partPath(found.uploadId)).size; } catch { /* 保持元数据 */ }
      return res.json({
        ok: true,
        uploadId: found.uploadId,
        offset,
        chunkSize: found.chunkSize || config.CHUNK_SIZE,
        name: found.name,
        dir: found.dir,
        resume: true,
        size: found.size,
      });
    }

    const finalName = pickName(dirAbs, name);
    const uploadId = newUploadId();
    try {
      fs.writeFileSync(partPath(uploadId), Buffer.alloc(0));
    } catch (e) {
      return res.status(500).json({ ok: false, msg: '创建分片文件失败: ' + e.message });
    }
    const meta = {
      uploadId,
      dir,
      name: finalName,
      baseName: name,
      size,
      fingerprint,
      key,
      offset: 0,
      chunkSize: config.CHUNK_SIZE,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    try {
      writeMeta(meta);
    } catch (e) {
      deleteFiles(uploadId);
      return res.status(500).json({ ok: false, msg: '写入分片元数据失败: ' + e.message });
    }
    return res.json({
      ok: true,
      uploadId,
      offset: 0,
      chunkSize: meta.chunkSize,
      name: finalName,
      dir,
      resume: false,
      size,
    });
  });

  /* ---------- PUT /chunk ---------- */
  app.put('/api/share/upload/chunk', auth.requireAuth, (req, res) => {
    const uploadId = String(req.query.uploadId || '');
    const meta = readMeta(uploadId);
    if (!meta) return res.status(404).json({ ok: false, msg: '上传不存在或已过期' });

    const offset = Number(req.query.offset);
    if (!Number.isInteger(offset) || offset < 0) return badRequest(res, '非法偏移');
    if (offset !== meta.offset) {
      return res.status(409).json({
        ok: false,
        offset: meta.offset,
        msg: '偏移不匹配，请从 offset 继续上传',
      });
    }
    if (offset > meta.size) return badRequest(res, '偏移超出文件大小');

    const contentLength = Number(req.headers['content-length']);
    if (Number.isFinite(contentLength) && contentLength > meta.chunkSize) {
      return res.status(413).json({ ok: false, msg: `单片大小超过 ${config.CHUNK_MB}MB` });
    }
    if (busy.has(uploadId)) {
      return res.status(409).json({ ok: false, msg: '该上传正在写入，请稍后重试' });
    }
    busy.add(uploadId);

    readRaw(req, meta.chunkSize)
      .then((buf) => {
        if (!buf || buf.length === 0) return badRequest(res, '空分片');
        if (offset + buf.length > meta.size) return badRequest(res, '分片超出文件大小');
        try {
          fs.appendFileSync(partPath(uploadId), buf);
        } catch (e) {
          return res.status(500).json({ ok: false, msg: '写入分片失败: ' + e.message });
        }
        meta.offset = offset + buf.length;
        meta.updatedAt = Date.now();
        try {
          writeMeta(meta);
        } catch (e) {
          return res.status(500).json({ ok: false, msg: '更新分片状态失败: ' + e.message });
        }
        return res.json({ ok: true, offset: meta.offset, received: buf.length });
      })
      .catch((e) => {
        if (e && e.code === 'TOO_LARGE') {
          return res.status(413).json({ ok: false, msg: `单片大小超过 ${config.CHUNK_MB}MB` });
        }
        if (!res.headersSent) return res.status(500).json({ ok: false, msg: '读取分片失败' });
        return undefined;
      })
      .finally(() => busy.delete(uploadId));
    return undefined;
  });

  /* ---------- POST /complete ---------- */
  app.post('/api/share/upload/complete', auth.requireAuth, (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const uploadId = String(body.uploadId || '');
    const meta = readMeta(uploadId);
    if (!meta) return res.status(404).json({ ok: false, msg: '上传不存在或已过期' });
    if (busy.has(uploadId)) return res.status(409).json({ ok: false, msg: '该上传正在写入，请稍后重试' });

    let offset = meta.offset || 0;
    try { offset = fs.statSync(partPath(uploadId)).size; } catch { /* 用元数据 */ }
    if (offset !== meta.size) {
      meta.offset = offset;
      try { writeMeta(meta); } catch { /* ignore */ }
      return res.status(400).json({ ok: false, offset, size: meta.size, msg: '上传尚未完成' });
    }

    const dirAbs = share.resolveUnderRoot(meta.dir);
    if (!dirAbs) return badRequest(res, '非法目录');
    try {
      fs.mkdirSync(dirAbs, { recursive: true });
    } catch (e) {
      return res.status(500).json({ ok: false, msg: '目标目录创建失败: ' + e.message });
    }

    const base = meta.baseName || meta.name;
    let finalName = '';
    let lastErr = null;
    for (let i = 0; i < 50 && !finalName; i += 1) {
      const name = pickName(dirAbs, base);
      const target = path.join(dirAbs, name);
      try {
        fs.renameSync(partPath(uploadId), target);
        finalName = name;
      } catch (e) {
        lastErr = e;
        if (e.code === 'EXDEV') {
          // 极少数跨卷场景：复制后删除
          try {
            fs.copyFileSync(partPath(uploadId), target);
            fs.unlinkSync(partPath(uploadId));
            finalName = name;
          } catch (e2) { lastErr = e2; break; }
        } else if (['EEXIST', 'EPERM', 'EACCES'].includes(e.code)) {
          continue; // 目标被并发创建，换名重试
        } else {
          break;
        }
      }
    }
    if (!finalName) {
      return res.status(500).json({ ok: false, msg: '落盘失败: ' + (lastErr ? lastErr.message : '未知错误') });
    }

    try { fs.unlinkSync(metaPath(uploadId)); } catch { /* ignore */ }
    const rel = meta.dir ? `${meta.dir}/${finalName}` : finalName;
    notify(rel, meta.size);
    auditWrite('share.upload', req.user.name, auth.clientIp(req), {
      path: rel, size: meta.size, mode: 'chunked', uploadId,
    });
    return res.json({ ok: true, path: rel, name: finalName, size: meta.size });
  });

  /* ---------- GET /status ---------- */
  app.get('/api/share/upload/status', auth.requireAuth, (req, res) => {
    let meta = null;
    const uploadId = String(req.query.uploadId || '');
    if (uploadId) {
      meta = readMeta(uploadId);
    } else {
      const dir = share.sanitizeRel(String(req.query.dir == null ? '' : req.query.dir));
      const name = share.sanitizeSeg(String(req.query.name || ''));
      const size = Number(req.query.size);
      const fingerprint = String(req.query.fingerprint == null ? '' : req.query.fingerprint).slice(0, 200);
      if (dir === null || !name || !Number.isInteger(size) || size < 0) {
        return badRequest(res, '缺少有效的 uploadId 或 fingerprint/dir/name/size');
      }
      meta = findByKey(sha1(`${dir}|${name}|${size}|${fingerprint}`));
    }
    if (!meta) return res.json({ ok: true, uploadId: null, offset: 0 });
    let offset = meta.offset || 0;
    try { offset = fs.statSync(partPath(meta.uploadId)).size; } catch { /* ignore */ }
    return res.json({
      ok: true,
      uploadId: meta.uploadId,
      offset,
      size: meta.size,
      name: meta.name,
      dir: meta.dir,
    });
  });

  /* ---------- DELETE /abort ---------- */
  app.delete('/api/share/upload/abort', auth.requireAuth, (req, res) => {
    const uploadId = String(req.query.uploadId || '');
    if (isUploadId(uploadId)) deleteFiles(uploadId);
    return res.json({ ok: true });
  });

  /* ---------- 残留清理（启动一次 + 每小时） ---------- */
  function cleanup() {
    const now = Date.now();
    for (const m of listMetas()) {
      if (now - (m.updatedAt || m.createdAt || 0) <= STALE_MS) continue;
      deleteFiles(m.uploadId);
    }
    // 清理没有元数据的孤儿 .part
    try {
      for (const f of fs.readdirSync(UP_DIR)) {
        if (!f.endsWith('.part')) continue;
        const abs = path.join(UP_DIR, f);
        try {
          if (now - fs.statSync(abs).mtimeMs > STALE_MS) fs.unlinkSync(abs);
        } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
  }
  cleanup();
  const cleanTimer = setInterval(cleanup, CLEAN_INTERVAL_MS);
  if (cleanTimer.unref) cleanTimer.unref();

  return {
    dir: UP_DIR,
    cleanup,
    stop() { clearInterval(cleanTimer); },
  };
};