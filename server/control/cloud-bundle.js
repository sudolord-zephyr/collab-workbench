'use strict';
// 两个独立数据流：应用进入镜像，用户文件只写入新数据卷，绝不进入镜像层。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { pipeline } = require('node:stream/promises');
const { PassThrough, Transform } = require('node:stream');
const tar = require('tar-stream');
const scope = require('./sync-scope');
const ROOT = path.resolve(__dirname, '../..');
const BUNDLE = path.join(ROOT, 'tools', 'bin', 'cloud-app.tgz');

const dockerfile = [
  'FROM node:24-bookworm-slim',
  'WORKDIR /app',
  'COPY package*.json ./',
  'RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force',
  'RUN apt-get update && apt-get install -y --no-install-recommends git python3 && apt-get clean',
  'COPY server ./server',
  'COPY web/dist ./web/dist',
  'COPY boot.cjs ./boot.cjs',
  'ENV NODE_ENV=production MW_HOST=0.0.0.0 PORT=18000 MW_TRUST_PROXY=1 MW_RUN_POLICY=owner MW_WORKSPACE=/data/workspace MATHWORK_SHARE=/data/share MW_RUNTIME_DIR=/data/runtime',
  'USER node',
  'CMD ["node","boot.cjs"]',
  '',
].join('\n');
const bootstrap = [
  "const fs = require('node:fs');",
  "process.env.MW_CODE = fs.readFileSync('/data/code.txt', 'utf8').trim();",
  "if (!process.env.MW_CODE) throw Error('Missing workspace code');",
  "require('./server/index.js');",
].join('\n');

function archive(write) {
  const pack = tar.pack(), out = new PassThrough();
  pipeline(pack, zlib.createGzip({ level: 3 }), out).catch(err => out.destroy(err));
  Promise.resolve().then(() => write(pack)).then(() => pack.finalize(), err => pack.destroy(err));
  return out;
}
function literal(pack, name, text) {
  return new Promise((resolve, reject) => pack.entry({ name, mode: name === 'boot.cjs' ? 0o644 : 0o600 }, text, e => e ? reject(e) : resolve()));
}
async function addFile(pack, file, name, expected) {
  const handle = await fs.promises.open(file, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || (expected && stat.size !== expected.size)) throw Error('待上传文件已变化，请重新检查');
    const hash = crypto.createHash('sha256');
    const meter = new Transform({ transform(chunk, _, done) { hash.update(chunk); done(null, chunk); } });
    await pipeline(handle.createReadStream({ autoClose: false }), meter,
      pack.entry({ name, size: stat.size, mtime: stat.mtime, mode: expected ? 0o600 : 0o644 }));
    if (expected && hash.digest('hex') !== expected.sha256) throw Error('文件内容有变化，已取消上传');
  } finally { await handle.close(); }
}

function application() {
  if (process.pkg) return fs.createReadStream(BUNDLE);
  return archive(async pack => {
    if (!fs.existsSync(path.join(ROOT, 'web/dist/index.html'))) throw Error('请先构建前端');
    await literal(pack, 'Dockerfile', dockerfile);
    await literal(pack, 'boot.cjs', bootstrap);
    for (const file of ['package.json','package-lock.json','server/control/webgzip.js']) {
      await addFile(pack, path.join(ROOT, file), file);
    }
    for (const dir of ['server','web/dist','web/dist/assets']) {
      for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
        if (!e.isFile() || e.name.startsWith('.') || (dir === 'server' && !e.name.endsWith('.js'))) continue;
        if (/^admin(?:-|\.)/.test(e.name)) continue;
        if (dir !== 'server' && !/\.(?:html|js|css|png|gif|mp4|svg|woff2?|ico)$/i.test(e.name)) continue;
        const rel = dir + '/' + e.name;
        await addFile(pack, path.join(ROOT, rel), rel);
      }
    }
  });
}

function canCopy(rel) {
  if (!/^(workspace|share)\//.test(rel) || scope.validateSyncRel('project/' + rel) !== 'project/' + rel) return false;
  return !rel.split('/').some(n => /^(\.git|\.ssh|\.aws|\.azure|\.gnupg|\.env(?:\..*)?|\.npmrc|\.netrc|id_(?:rsa|ed25519|ecdsa|dsa)|.*\.(?:pem|key|p12|pfx|ppk))$/i.test(n));
}

async function selection(hub, id) {
  const ws = id ? hub.registry.get(id) : null;
  if (id) {
    if (!ws || ws.archivedAt || fs.lstatSync(ws.dir).isSymbolicLink()) throw Error('请选择有效的本机工作台');
    const state = hub.runtime.get(id);
    if (state && !['stopped','error'].includes(state.status)) throw Error('请先保存并停止选中的工作台，避免复制不完整');
  }
  const files = [], skipped = [];
  let bytes = 0;
  async function walk(rel) {
    const inside = scope.resolveInside(ws.dir, rel);
    if (!inside) { skipped.push(rel); return; }
    if (!fs.existsSync(inside.abs)) return;
    for (const e of await fs.promises.readdir(inside.abs, { withFileTypes: true })) {
      const name = rel + '/' + e.name;
      if (e.isSymbolicLink() || !canCopy(name)) { skipped.push(name); continue; }
      if (e.isDirectory()) { await walk(name); continue; }
      if (!e.isFile()) { skipped.push(name); continue; }
      const ab = scope.resolveInside(ws.dir, name)?.abs;
      if (!ab || fs.lstatSync(ab).nlink !== 1) { skipped.push(name); continue; }
      if (files.length >= scope.MAX_SCAN_FILES) throw Error('文件过多，请先精简项目');
      const size = fs.statSync(ab).size;
      const sha256 = await scope.hashFile(ab);
      files.push({ path: name, size, sha256 });
      bytes += size;
    }
  }
  if (ws) { await walk('workspace'); await walk('share'); }
  files.sort((a,b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const digest = crypto.createHash('sha256').update(JSON.stringify([id, files])).digest('hex');
  return { root: ws?.dir, name: ws?.name || '空白工作台', files, skipped, bytes, digest };
}

function workspace(snapshot, code) {
  return archive(async pack => {
    for (const name of ['workspace','share','runtime']) pack.entry({ name, type: 'directory', mode: 0o700 });
    await literal(pack, 'code.txt', code);
    for (const f of snapshot.files) {
      const safe = scope.resolveInside(snapshot.root, f.path);
      if (!safe || !canCopy(f.path) || fs.lstatSync(safe.abs).nlink !== 1) throw Error('文件已变化，请重新检查');
      await addFile(pack, safe.abs, f.path, f);
    }
  });
}
if (require.main === module) {
  fs.mkdirSync(path.dirname(BUNDLE), { recursive: true });
  pipeline(application(), fs.createWriteStream(BUNDLE)).catch(e => { console.error(e.message); process.exitCode = 1; });
}
module.exports = { application, workspace, selection, canCopy };
