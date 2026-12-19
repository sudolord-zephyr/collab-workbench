/**
 * docs.ts —— 富文本文档区 API 封装（列表 / 新建 / 改名 / 删除 / 快照 / 导出）
 *
 * 与 server/docs.js 对应：
 *   GET  /api/docs                    列表
 *   POST /api/docs                    新建 { title }
 *   POST /api/docs/:id/rename         改名 { title }
 *   POST /api/docs/:id/snapshot       自动保存 { html }
 *   GET  /api/docs/:id/html           最近一次快照
 *   POST /api/docs/:id/export         docx 二进制（回退名字在 Content-Disposition）
 *   POST /api/docs/:id/delete         删除（仅队长；回收站）
 *
 * docx 导入在浏览器完成（mammoth 懒加载 + DOMParser 白名单清洗），导出走后端。
 */
import { api, getSession, request, withLegacyAuth } from './session';
import { fmtBytes } from './util';

export interface DocMeta {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  size: number;
  source?: string;
}

/** 单张图片上限 2MB、清洗后总 HTML 上限 8MB（与需求一致） */
export const MAX_IMPORT_IMAGE_BYTES = 2 * 1024 * 1024;
export const MAX_IMPORT_HTML_BYTES = 8 * 1024 * 1024;

/** docx 导入中的可展示错误（中文文案，直接呈现给用户） */
export class DocxImportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DocxImportError';
  }
}

/* ------------------------------------------------------------------ */
/* 基础 API                                                            */
/* ------------------------------------------------------------------ */

export async function listDocs(): Promise<DocMeta[]> {
  const j = await api<{ ok: boolean; docs?: DocMeta[] }>('/api/docs', { timeoutMs: 15_000 });
  return Array.isArray(j?.docs) ? j.docs : [];
}

export async function createDoc(title: string): Promise<DocMeta> {
  const j = await api<{ ok: boolean; doc?: DocMeta }>('/api/docs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: String(title || '').trim() || '未命名文档' }),
    timeoutMs: 15_000,
  });
  if (!j?.doc?.id) throw new Error('服务端未返回新文档信息');
  return j.doc;
}

export async function renameDoc(id: string, title: string): Promise<DocMeta | null> {
  const j = await api<{ ok: boolean; doc?: DocMeta }>(`/api/docs/${encodeURIComponent(id)}/rename`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: String(title || '').trim() }),
    timeoutMs: 15_000,
  });
  return j?.doc || null;
}

export async function deleteDoc(id: string): Promise<void> {
  await api(`/api/docs/${encodeURIComponent(id)}/delete`, { method: 'POST', timeoutMs: 20_000 });
}

export async function getDocHtml(id: string): Promise<string> {
  const j = await api<{ ok: boolean; html?: string }>(`/api/docs/${encodeURIComponent(id)}/html`, {
    timeoutMs: 20_000,
  });
  return typeof j?.html === 'string' ? j.html : '';
}

/** 自动保存快照；失败由调用方降级提示（不打断编辑） */
export async function snapshotDoc(id: string, html: string): Promise<number> {
  const j = await api<{ ok: boolean; size?: number }>(`/api/docs/${encodeURIComponent(id)}/snapshot`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ html }),
    timeoutMs: 20_000,
  });
  return Number(j?.size) || 0;
}

/**
 * 页面卸载前的兜底快照：keepalive fetch（sendBeacon 无法携带 Authorization 头）。
 * 失败静默忽略——正文仍在 Yjs 里，下一轮自动保存会补。
 */
export function snapshotBeacon(id: string, html: string): void {
  if (!html) return;
  const body = JSON.stringify({ html });
  // Chrome 对 keepalive 请求体上限约 64KB，超限直接放弃（避免静默失败刷控制台）
  if (body.length > 60_000) return;
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const s = getSession();
  if (s?.mode === 'token' && s.token) headers.Authorization = `Bearer ${s.token}`;
  try {
    void fetch(withLegacyAuth(`/api/docs/${encodeURIComponent(id)}/snapshot`), {
      method: 'POST',
      headers,
      body,
      keepalive: true,
    }).catch(() => { /* 卸载阶段失败可忽略 */ });
  } catch { /* 忽略 */ }
}

/* ------------------------------------------------------------------ */
/* 导出 docx                                                           */
/* ------------------------------------------------------------------ */

/** 解析附件文件名（优先 RFC 5987 的 filename*） */
export function filenameFromDisposition(cd: string | null, fallback: string): string {
  if (cd) {
    const star = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(cd);
    if (star) {
      try { return decodeURIComponent(star[1].trim().replace(/^"|"$/g, '')); } catch { /* 继续 */ }
    }
    const plain = /filename\s*=\s*"?([^";]+)"?/i.exec(cd);
    if (plain) {
      const n = plain[1].trim();
      if (n) return n;
    }
  }
  const base = String(fallback || '文档').replace(/[\\/:*?"<>|]/g, '_').slice(0, 60) || '文档';
  return base.toLowerCase().endsWith('.docx') ? base : `${base}.docx`;
}

/** 调用后端生成 docx，返回 blob 与建议文件名 */
export async function exportDocx(
  id: string,
  html: string,
  title: string,
): Promise<{ blob: Blob; filename: string }> {
  const res = await request(`/api/docs/${encodeURIComponent(id)}/export`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ html }),
    timeoutMs: 180_000,
  });
  if (!res.ok) {
    let msg = `导出失败（HTTP ${res.status}）`;
    try {
      const j: any = await res.json();
      if (j?.msg) msg = String(j.msg);
    } catch { /* 非 JSON 保留默认文案 */ }
    throw new Error(msg);
  }
  const blob = await res.blob();
  if (!blob.size) throw new Error('导出失败：服务端返回了空文件');
  return { blob, filename: filenameFromDisposition(res.headers.get('Content-Disposition'), title) };
}

/** 触发浏览器下载 */
export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  try {
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
  } finally {
    // 给浏览器留出读取 blob 的时间
    window.setTimeout(() => URL.revokeObjectURL(url), 4000);
  }
}

/* ------------------------------------------------------------------ */
/* docx 导入                                                           */
/* ------------------------------------------------------------------ */

let mammothPromise: Promise<any> | null = null;

/**
 * 懒加载 mammoth（Vite 会把 Node 入口的 fs/path 映射到 package.json browser 字段，
 * 只解析 docx 需要的 unzip / files 两个浏览器实现）。
 */
export function loadMammoth(): Promise<any> {
  if (!mammothPromise) {
    // CJS 互操作：命名导出 / default 两种形态都兜住
    mammothPromise = import('mammoth').then((mod: any) => (
      mod && typeof mod.convertToHtml === 'function' ? mod : (mod?.default ?? mod)
    ));
  }
  return mammothPromise;
}

const ALLOWED_TAGS = new Set([
  'P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
  'STRONG', 'EM', 'U', 'S', 'UL', 'OL', 'LI', 'BLOCKQUOTE', 'PRE', 'CODE',
  'TABLE', 'THEAD', 'TBODY', 'TR', 'TH', 'TD', 'A', 'IMG', 'BR', 'HR', 'MARK', 'SPAN',
]);

/** 整体丢弃（连内容一起），其余未知标签只拆壳保留子节点 */
const DROP_TAGS = new Set([
  'SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'FORM', 'INPUT', 'BUTTON',
  'SELECT', 'TEXTAREA', 'LINK', 'META', 'TITLE', 'BASE', 'SVG', 'MATH', 'AUDIO', 'VIDEO',
]);

const ALLOWED_ATTRS: Record<string, string[]> = {
  A: ['href', 'title'],
  IMG: ['src', 'alt', 'title', 'width', 'height'],
  TH: ['colspan', 'rowspan'],
  TD: ['colspan', 'rowspan'],
  OL: ['start'],
  LI: ['value'],
  CODE: ['class'],
  PRE: ['class'],
};

const DATA_IMAGE_RE = /^data:image\/(png|jpe?g|gif|webp);base64,[a-z0-9+/=\s]+$/i;

/** data URI 的实际字节数（base64 解码后，忽略 padding） */
export function dataUrlBytes(src: string): number {
  const comma = src.indexOf(',');
  if (comma < 0) return 0;
  const b64 = src.slice(comma + 1).replace(/\s+/g, '');
  if (!b64) return 0;
  const pad = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((b64.length * 3) / 4) - pad);
}

function sanitizeNode(el: Element): void {
  // children 是实时集合，先快照再增删
  for (const child of Array.from(el.children)) {
    const tag = child.tagName;
    if (DROP_TAGS.has(tag)) {
      child.remove();
      continue;
    }
    if (!ALLOWED_TAGS.has(tag)) {
      // 拆壳：先递归清洗子节点，再把子节点提到父级
      sanitizeNode(child);
      while (child.firstChild) el.insertBefore(child.firstChild, child);
      child.remove();
      continue;
    }
    const allow = ALLOWED_ATTRS[tag] || [];
    for (const attr of Array.from(child.attributes)) {
      const name = attr.name.toLowerCase();
      // 事件属性（on*）一律移除；其余按白名单过滤
      if (name.startsWith('on') || allow.indexOf(name) < 0) {
        child.removeAttribute(attr.name);
      }
    }
    if (tag === 'IMG') {
      const src = child.getAttribute('src') || '';
      if (!DATA_IMAGE_RE.test(src)) {
        child.remove();
        continue;
      }
      if (dataUrlBytes(src) > MAX_IMPORT_IMAGE_BYTES) {
        throw new DocxImportError('文档中单张图片超过 2MB，无法导入；请压缩图片后重新导出 docx');
      }
    }
    if (tag === 'A') {
      const href = (child.getAttribute('href') || '').trim();
      if (!/^(https?:\/\/|mailto:|#|\/)/i.test(href)) child.removeAttribute('href');
      child.setAttribute('rel', 'noopener noreferrer');
      child.setAttribute('target', '_blank');
    }
    sanitizeNode(child);
  }
}

/** 白名单清洗 mammoth 产出的 HTML（去 script/style/事件属性，图片仅允许 data:image） */
export function sanitizeImportedHtml(html: string): string {
  if (!html || !html.trim()) throw new DocxImportError('docx 中没有可导入的正文内容');
  const doc = new DOMParser().parseFromString(html, 'text/html');
  sanitizeNode(doc.body);
  const cleaned = doc.body.innerHTML.trim();
  if (!cleaned) throw new DocxImportError('docx 中没有可导入的正文内容');
  const bytes = new TextEncoder().encode(cleaned).length;
  if (bytes > MAX_IMPORT_HTML_BYTES) {
    throw new DocxImportError(
      `导入内容过大（${fmtBytes(bytes)}），超过 8MB 上限；请压缩图片或拆分文档`,
    );
  }
  return cleaned;
}

export interface ImportedDocx {
  html: string;
  title: string;
  warnings: string[];
}

/**
 * docx 文件 → 清洗后的 HTML。
 * @param file         用户选择的 .docx
 * @param fallbackTitle 无文件名时使用的标题
 */
export async function importDocxFile(file: File, fallbackTitle = '导入文档'): Promise<ImportedDocx> {
  if (!file) throw new DocxImportError('请选择要导入的 docx 文件');
  if (!/\.docx$/i.test(file.name)) throw new DocxImportError('只支持 .docx 格式（Word 2007 及以上）');
  if (file.size > 60 * 1024 * 1024) throw new DocxImportError('docx 文件超过 60MB，请拆分后再导入');

  let arrayBuffer: ArrayBuffer;
  try {
    arrayBuffer = await file.arrayBuffer();
  } catch {
    throw new DocxImportError('读取文件失败，请重试');
  }

  const mammoth = await loadMammoth();
  if (!mammoth || typeof mammoth.convertToHtml !== 'function') {
    throw new DocxImportError('docx 解析组件加载失败，请刷新页面后重试');
  }

  let result: { value?: string; messages?: { type?: string; message?: string }[] };
  try {
    result = await mammoth.convertToHtml({ arrayBuffer }, {
      // 图片内联为 data URI，便于直接放进协同文档
      convertImage: mammoth.images.imgElement((image: any) =>
        image.read('base64').then((data: string) => ({ src: `data:${image.contentType};base64,${data}` })),
      ),
    });
  } catch (e: any) {
    const detail = String(e?.message || e || '').slice(0, 120);
    throw new DocxImportError(`docx 解析失败${detail ? `：${detail}` : '，请确认文件未损坏'}`);
  }

  const html = sanitizeImportedHtml(String(result?.value || ''));
  const warnings = (result?.messages || [])
    .filter((m) => m && m.message)
    .slice(0, 5)
    .map((m) => String(m.message));
  const name = String(file.name || '').replace(/\.docx$/i, '').trim();
  const title = (name || fallbackTitle).slice(0, 80);
  return { html, title, warnings };
}
