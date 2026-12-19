/**
 * docs.js —— 富文本文档（文档区）
 *
 * 存储（每个工作台）：
 *   docs/manifest.json   文档列表（原子写入）
 *   docs/<id>.ydoc       Yjs 二进制状态（协同权威内容，由 collab.js 读写）
 *   docs/<id>.html       最近一次客户端 HTML 快照（预览/导出/抢救用）
 *
 * 导出 docx 时：HTML → sanitize-html 白名单清洗 → html-to-docx → 附件下载。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const sanitizeHtml = require('sanitize-html');
const htmlToDocx = require('html-to-docx');

const DOC_ID_RE = /^d_\d{10,}_[a-z0-9]{4,16}$/;
const MAX_TITLE = 80;
const MAX_HTML_BYTES = 10 * 1024 * 1024;
const EXPORT_MIN_INTERVAL_MS = 1500;

const ALLOWED_TAGS = [
  'p', 'br', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'strong', 'b', 'em', 'i', 'u', 's', 'strike', 'del', 'mark', 'sub', 'sup',
  'ul', 'ol', 'li', 'blockquote', 'pre', 'code',
  'table', 'thead', 'tbody', 'tr', 'th', 'td', 'colgroup', 'col',
  'a', 'img', 'span', 'div', 'label', 'input', 'figure', 'figcaption',
];

const ALLOWED_ATTRS = {
  a: ['href', 'target', 'rel'],
  img: ['src', 'alt', 'title', 'width', 'height'],
  th: ['colspan', 'rowspan', 'colwidth', 'style'],
  td: ['colspan', 'rowspan', 'colwidth', 'style'],
  col: ['span', 'width'],
  p: ['style'],
  h1: ['style'], h2: ['style'], h3: ['style'], h4: ['style'], h5: ['style'], h6: ['style'],
  span: ['style'], div: ['style'], mark: ['style'], label: ['style'],
  ul: ['data-type'], ol: ['data-type'], li: ['data-type', 'data-checked'],
  input: ['type', 'checked', 'disabled'],
  code: ['class'], pre: ['class'],
};

/** 清洗 HTML：只留安全标签/属性；图片只允许 data:image */
function cleanHtml(html) {
  const raw = typeof html === 'string' ? html : '';
  const cleaned = sanitizeHtml(raw, {
    allowedTags: ALLOWED_TAGS,
    allowedAttributes: ALLOWED_ATTRS,
    allowedSchemes: ['http', 'https', 'mailto'],
    allowedSchemesByTag: { img: ['data'] },
    allowedStyles: {
      '*': {
        'text-align': [/^(left|right|center|justify)$/],
        'font-weight': [/^(bold|normal|[1-9]00)$/],
        'font-style': [/^(italic|normal)$/],
        'text-decoration': [/^(underline|line-through|none)$/],
        'background-color': [/^#[0-9a-f]{3,8}$/i, /^rgb\(/],
        color: [/^#[0-9a-f]{3,8}$/i, /^rgb\(/],
      },
    },
    transformTags: {
      a: (tagName, attribs) => ({
        tagName,
        attribs: { ...attribs, target: '_blank', rel: 'noopener noreferrer' },
      }),
    },
    disallowedTagsMode: 'discard',
  });
  // 图片只允许内嵌 data:image（png/jpeg/gif/webp），其余 img 丢弃 src
  return cleaned.replace(/<img\b([^>]*)>/gi, (m, attrs) => {
    const srcMatch = attrs.match(/src\s*=\s*"([^"]*)"/i);
    if (!srcMatch || !/^data:image\/(png|jpe?g|gif|webp);base64,[a-z0-9+/=]+$/i.test(srcMatch[1])) {
      return '<span></span>';
    }
    return `<img${attrs}>`;
  }).replace(/<span>\s*<\/span>/gi, '');
}

function ensureDirs(workspaceRoot) {
  const docsDir = path.join(workspaceRoot, 'docs');
  fs.mkdirSync(docsDir, { recursive: true });
  return docsDir;
}

function manifestPath(workspaceRoot) {
  return path.join(ensureDirs(workspaceRoot), 'manifest.json');
}

function readManifest(workspaceRoot) {
  const p = manifestPath(workspaceRoot);
  try {
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    return { docs: Array.isArray(j.docs) ? j.docs : [] };
  } catch {
    return { docs: [] };
  }
}

function atomicWriteFile(abs, data) {
  const tmp = `${abs}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, data);
  try {
    fs.renameSync(tmp, abs);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw e;
  }
}

function saveManifest(workspaceRoot, manifest) {
  const p = manifestPath(workspaceRoot);
  atomicWriteFile(p, JSON.stringify({ docs: manifest.docs }, null, 2));
}

function docFile(workspaceRoot, id, ext) {
  return path.join(ensureDirs(workspaceRoot), `${id}.${ext}`);
}

function docExists(workspaceRoot, id) {
  return readManifest(workspaceRoot).docs.some((d) => d.id === id);
}

function makeId() {
  return `d_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
}

function normalizeTitle(title) {
  const t = String(title == null ? '' : title).trim();
  if (!t) return null;
  if (t.length > MAX_TITLE) return null;
  if (/[\x00-\x1f<>]/.test(t)) return null;
  return t;
}

module.exports = function createDocsApi({ app, config, auth, audit, broadcast }) {
  const workspaceRoot = config.WORKSPACE;
  ensureDirs(workspaceRoot);
  let manifest = readManifest(workspaceRoot);
  const exportTimes = new Map();

  function persist() {
    saveManifest(workspaceRoot, manifest);
  }

  function list() {
    const byId = new Map(manifest.docs.map((d) => [d.id, d]));
    const out = [];
    // 同时兼容磁盘存在但 manifest 丢失的文档（可恢复）
    let files = [];
    try { files = fs.readdirSync(path.join(workspaceRoot, 'docs')); } catch { /* ignore */ }
    const diskIds = new Set(files.filter((f) => f.endsWith('.ydoc')).map((f) => f.slice(0, -5)));
    for (const id of diskIds) {
      if (!byId.has(id)) {
        byId.set(id, {
          id,
          title: '（未登记文档）',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          size: 0,
          source: 'recovered',
        });
      }
    }
    for (const d of byId.values()) {
      const htmlPath = docFile(workspaceRoot, d.id, 'html');
      let size = Number(d.size) || 0;
      try { size = fs.statSync(htmlPath).size; } catch { /* keep */ }
      const yPath = docFile(workspaceRoot, d.id, 'ydoc');
      if (!fs.existsSync(yPath) && !fs.existsSync(htmlPath)) continue;
      out.push({ ...d, size });
    }
    out.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    return out;
  }

  function find(id) {
    return manifest.docs.find((d) => d.id === id) || null;
  }

  function touch(id, patch) {
    const d = find(id);
    if (!d) return null;
    Object.assign(d, patch, { updatedAt: new Date().toISOString() });
    persist();
    return d;
  }

  function verify(rel) {
    if (!DOC_ID_RE.test(String(rel || ''))) return null;
    if (!find(rel) && !fs.existsSync(docFile(workspaceRoot, rel, 'ydoc')) && !fs.existsSync(docFile(workspaceRoot, rel, 'html'))) {
      return null;
    }
    return rel;
  }

  /* ---------------- 路由 ---------------- */

  app.get('/api/docs', auth.requireAuth, (req, res) => {
    res.json({ ok: true, docs: list() });
  });

  app.post('/api/docs', auth.requireAuth, (req, res) => {
    const title = normalizeTitle(req.body && req.body.title) || '未命名文档';
    const id = makeId();
    const now = new Date().toISOString();
    const doc = { id, title, createdAt: now, updatedAt: now, size: 0, source: 'blank' };
    manifest.docs.push(doc);
    persist();
    // 先落一个空 ydoc，避免两个客户端同时首次打开时各自播种
    fs.writeFileSync(docFile(workspaceRoot, id, 'ydoc'), Buffer.alloc(0));
    audit.write({ action: 'doc.create', nick: req.user.name, ip: auth.clientIp(req), detail: { id, title } });
    res.json({ ok: true, doc });
  });

  app.post('/api/docs/:id/snapshot', auth.requireAuth, (req, res) => {
    const id = verify(req.params.id);
    if (!id) return res.status(404).json({ ok: false, msg: '文档不存在' });
    const html = req.body && req.body.html;
    if (typeof html !== 'string') return res.status(400).json({ ok: false, msg: '缺少内容' });
    if (Buffer.byteLength(html, 'utf8') > MAX_HTML_BYTES) {
      return res.status(413).json({ ok: false, msg: '文档内容超过 10MB，已拒绝保存快照' });
    }
    const cleaned = cleanHtml(html);
    atomicWriteFile(docFile(workspaceRoot, id, 'html'), cleaned);
    touch(id, { size: Buffer.byteLength(cleaned, 'utf8') });
    res.json({ ok: true, size: Buffer.byteLength(cleaned, 'utf8') });
  });

  app.get('/api/docs/:id/html', auth.requireAuth, (req, res) => {
    const id = verify(req.params.id);
    if (!id) return res.status(404).json({ ok: false, msg: '文档不存在' });
    try {
      const html = fs.readFileSync(docFile(workspaceRoot, id, 'html'), 'utf8');
      return res.json({ ok: true, html });
    } catch {
      return res.json({ ok: true, html: '' });
    }
  });

  app.post('/api/docs/:id/rename', auth.requireAuth, (req, res) => {
    const id = verify(req.params.id);
    if (!id) return res.status(404).json({ ok: false, msg: '文档不存在' });
    const title = normalizeTitle(req.body && req.body.title);
    if (!title) return res.status(400).json({ ok: false, msg: '标题不能为空且不超过 80 字符' });
    const doc = touch(id, { title });
    audit.write({ action: 'doc.rename', nick: req.user.name, ip: auth.clientIp(req), detail: { id, title } });
    res.json({ ok: true, doc });
  });

  app.post('/api/docs/:id/export', auth.requireAuth, async (req, res) => {
    const id = verify(req.params.id);
    if (!id) return res.status(404).json({ ok: false, msg: '文档不存在' });
    const now = Date.now();
    const last = exportTimes.get(req.user.name) || 0;
    if (now - last < EXPORT_MIN_INTERVAL_MS) {
      return res.status(429).json({ ok: false, msg: '导出太频繁，请稍候再试' });
    }
    exportTimes.set(req.user.name, now);
    const html = req.body && req.body.html;
    if (typeof html !== 'string' || !html.trim()) {
      return res.status(400).json({ ok: false, msg: '文档内容为空' });
    }
    if (Buffer.byteLength(html, 'utf8') > MAX_HTML_BYTES) {
      return res.status(413).json({ ok: false, msg: '文档内容超过 10MB，无法导出' });
    }
    const doc = find(id) || { title: '文档' };
    const cleaned = cleanHtml(html);
    try {
      atomicWriteFile(docFile(workspaceRoot, id, 'html'), cleaned);
      touch(id, { size: Buffer.byteLength(cleaned, 'utf8') });
    } catch { /* 快照失败不阻塞导出 */ }
    try {
      const buf = await htmlToDocx(
        `<div>${cleaned}</div>`,
        null,
        { title: doc.title, font: 'Microsoft YaHei', fontSize: 22 },
        null,
      );
      const body = Buffer.isBuffer(buf) ? buf : Buffer.from(await buf.arrayBuffer());
      const filename = `${String(doc.title || '文档').replace(/[\\/:*?"<>|]/g, '_').slice(0, 60)}.docx`;
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
      res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`);
      res.setHeader('Content-Length', String(body.length));
      audit.write({ action: 'doc.export', nick: req.user.name, ip: auth.clientIp(req), detail: { id, title: doc.title } });
      return res.end(body);
    } catch (e) {
      console.error('[docs] export fail', id, e && e.stack ? e.stack : e);
      return res.status(500).json({ ok: false, msg: '生成 docx 失败，请稍后重试' });
    }
  });

  app.post('/api/docs/:id/delete', auth.requireAuth, (req, res) => {
    const id = verify(req.params.id);
    if (!id) return res.status(404).json({ ok: false, msg: '文档不存在' });
    if (!req.user || req.user.role !== 'owner') {
      return res.status(403).json({ ok: false, msg: '仅队长可以删除文档' });
    }
    const trashDir = path.join(workspaceRoot, 'trash', `doc-${id}-${Date.now()}`);
    try {
      fs.mkdirSync(trashDir, { recursive: true });
      for (const ext of ['ydoc', 'html']) {
        const src = docFile(workspaceRoot, id, ext);
        if (fs.existsSync(src)) fs.renameSync(src, path.join(trashDir, `${id}.${ext}`));
      }
    } catch (e) {
      return res.status(500).json({ ok: false, msg: `移入回收站失败：${e.code || e.message}` });
    }
    manifest.docs = manifest.docs.filter((d) => d.id !== id);
    persist();
    audit.write({ action: 'doc.delete', nick: req.user.name, ip: auth.clientIp(req), detail: { id } });
    res.json({ ok: true, trashDir });
  });

  /* 供测试/其它模块复用 */
  return {
    list,
    find,
    manifestPath: () => manifestPath(workspaceRoot),
    docFile: (id, ext) => docFile(workspaceRoot, id, ext),
    cleanHtml,
    DOC_ID_RE,
    _test: { readManifest: () => readManifest(workspaceRoot) },
  };
};

module.exports.cleanHtml = cleanHtml;
module.exports.DOC_ID_RE = DOC_ID_RE;
