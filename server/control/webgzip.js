/**
 * webgzip.js —— 静态资源即时 gzip（零依赖）
 *
 * 目的：公网隧道/弱网下首次加载的 JS/CSS 从数 MB 降到数百 KB。
 * 只处理 .js/.css/.svg/.json（体积大、压缩收益高），按 mtime+size 缓存压缩结果。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const COMPRESSIBLE = /\.(?:js|mjs|css|svg|json|map|txt)$/i;
const CACHE_MAX = 40;

function gzipStatic(rootDir, { level = 6, minBytes = 1024, cacheControl = null } = {}) {
  const cache = new Map(); // file -> { key, gz }

  return function gzipMiddleware(req, res, next) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    if (!COMPRESSIBLE.test(req.path)) return next();
    const accept = String(req.headers['accept-encoding'] || '');
    if (!/\bgzip\b/i.test(accept)) return next();

    // 防目录穿越：只允许 rootDir 内的文件
    const rel = decodeURIComponent(req.path).replace(/^\/+/, '');
    const file = path.resolve(rootDir, rel);
    if (!file.startsWith(path.resolve(rootDir) + path.sep)) return next();

    let st;
    try { st = fs.statSync(file); } catch { return next(); }
    if (!st.isFile() || st.size < minBytes) return next();

    const key = `${st.mtimeMs}:${st.size}`;
    try {
      const cc = cacheControl ? cacheControl(req) : 'public, max-age=86400';
      const hit = cache.get(file);
      if (hit && hit.key === key) return send(res, hit.gz, req.method, cc);
      const raw = fs.readFileSync(file);
      const gz = zlib.gzipSync(raw, { level });
      if (cache.size >= CACHE_MAX) cache.clear();
      cache.set(file, { key, gz });
      return send(res, gz, req.method, cc);
    } catch {
      return next();
    }
  };

  function send(res, buf, method, cc) {
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Vary', 'Accept-Encoding');
    res.setHeader('Content-Type', contentType(res));
    res.setHeader('Content-Length', String(buf.length));
    if (cc && !res.getHeader('Cache-Control')) res.setHeader('Cache-Control', cc);
    if (method === 'HEAD') return res.end();
    return res.end(buf);
  }
}

function contentType(res) {
  // express 的静态中间件还没跑到，这里按 URL 后缀给类型
  const p = String(res.req && res.req.path || '').toLowerCase();
  if (p.endsWith('.js') || p.endsWith('.mjs')) return 'text/javascript; charset=utf-8';
  if (p.endsWith('.css')) return 'text/css; charset=utf-8';
  if (p.endsWith('.svg')) return 'image/svg+xml';
  if (p.endsWith('.json') || p.endsWith('.map')) return 'application/json; charset=utf-8';
  return 'text/plain; charset=utf-8';
}

module.exports = { gzipStatic };