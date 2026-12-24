#!/usr/bin/env node
/**
 * 工作台 · 打包脚本
 *
 * 产物：dist\工作台.exe（单文件，内嵌 Node 运行时 + 服务端代码 + 前端 dist）
 *
 * 用法：
 *   node tools/pack/build.mjs                 # 完整打包（假定 web/dist 已构建）
 *   node tools/pack/build.mjs --with-web      # 先构建前端再打包
 *   node tools/pack/build.mjs --no-icon       # 不写入图标
 *
 * 说明：
 * - 打包目标 node24-win-x64，与开发机 Node 24 一致；如换机器先确认 pkg 支持该 target。
 * - 前端静态资源通过 package.json 的 pkg.assets 打进快照，运行时由 express.static 直接读。
 * - 运行时数据（workspace/share/runtime/code.txt）不在 exe 内，放在 exe 同级「数据」目录。
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const ROOT = path.resolve(new URL('.', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'), '..', '..');
const ARGS = process.argv.slice(2);
const WITH_WEB = ARGS.includes('--with-web');
const WITH_ICON = !ARGS.includes('--no-icon');
const OUT_NAME = '工作台.exe';
const OUT_PATH = path.join(ROOT, 'dist', OUT_NAME);
const ICON = path.join(ROOT, 'tools', 'pack', 'icon.ico');

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { stdio: 'inherit', cwd: ROOT, env: process.env, ...opts });
  if (r.status !== 0) {
    console.error(`[失败] ${cmd} ${args.join(' ')} 退出码 ${r.status}`);
    process.exit(r.status || 1);
  }
}

function step(msg) {
  console.log(`\n==> ${msg}`);
}

step('检查环境');
if (!fs.existsSync(path.join(ROOT, 'node_modules', '@yao-pkg', 'pkg', 'lib-es5', 'bin.js'))) {
  console.error('[失败] 未安装 @yao-pkg/pkg，请先执行：npm install');
  process.exit(1);
}

if (WITH_WEB) {
  step('构建前端（web/dist）');
  run('npm', ['run', 'build:web']);
}
if (!fs.existsSync(path.join(ROOT, 'web', 'dist', 'index.html')) || !fs.existsSync(path.join(ROOT, 'web', 'dist', 'admin.html'))) {
  console.error('[失败] web/dist/index.html 或 admin.html 不存在，请先 npm run build:web 或加 --with-web');
  process.exit(1);
}
// 防止把旧前端打进 exe：web/src 比 dist 新就拒绝打包
if (!WITH_WEB) {
  const distIndex = path.join(ROOT, 'web', 'dist', 'index.html');
  const distTime = fs.statSync(distIndex).mtimeMs;
  const newest = (dir) => {
    let max = 0;
    const walk = (p) => {
      let ents = [];
      try { ents = fs.readdirSync(p, { withFileTypes: true }); } catch { return; }
      for (const e of ents) {
        if (e.name === 'node_modules' || e.name === 'dist') continue;
        const f = path.join(p, e.name);
        if (e.isDirectory()) walk(f);
        else { try { max = Math.max(max, fs.statSync(f).mtimeMs); } catch { /* ignore */ } }
      }
    };
    walk(dir);
    return max;
  };
  const srcNewest = Math.max(
    newest(path.join(ROOT, 'web', 'src')),
    (() => { try { return fs.statSync(path.join(ROOT, 'web', 'index.html')).mtimeMs; } catch { return 0; } })(),
    (() => { try { return fs.statSync(path.join(ROOT, 'web', 'admin.html')).mtimeMs; } catch { return 0; } })(),
    (() => { try { return fs.statSync(path.join(ROOT, 'web', 'vite.config.ts')).mtimeMs; } catch { return 0; } })(),
  );
  if (srcNewest > distTime + 1000) {
    console.error('[失败] web/dist 比 web/src 旧，前端改动不会进 exe。请加 --with-web 或先执行 npm run build:web');
    process.exit(1);
  }
}
console.log('    前端 dist 就绪：', path.join(ROOT, 'web', 'dist'));

step('生成云端安装包');
run(process.execPath, ['server/control/cloud-bundle.js']);

step('清理旧产物');
fs.mkdirSync(path.join(ROOT, 'dist'), { recursive: true });
for (const f of fs.readdirSync(path.join(ROOT, 'dist'))) {
  if (f.endsWith('.exe')) fs.rmSync(path.join(ROOT, 'dist', f), { force: true });
}

step('pkg 打包（node24-win-x64，可能需下载/缓存基础二进制）');
const pkgBin = path.join(ROOT, 'node_modules', '@yao-pkg', 'pkg', 'lib-es5', 'bin.js');
// 注意：不使用 --compress（GZip/Brotli）。压缩快照在首次读取内嵌资源时需要把文件解压到
// %USERPROFILE%\.cache\pkg 临时目录，遇到杀软/受限环境会 EPERM 导致静态资源卡住；
// 不压缩时 pkg 直接从 exe 内读取，启动更快、更稳，代价是体积略大。
const pkgArgs = [pkgBin, '.', '--targets', 'node24-win-x64', '--output', OUT_PATH];
if (WITH_ICON && fs.existsSync(ICON)) {
  // pkg 本身不处理 Windows 图标，先打包，随后由 resedit 写入
  console.log('    图标将在打包后写入：', ICON);
}
run(process.execPath, pkgArgs);

if (!fs.existsSync(OUT_PATH)) {
  console.error('[失败] 未生成 exe：', OUT_PATH);
  process.exit(1);
}

if (WITH_ICON && fs.existsSync(ICON)) {
  step('写入图标与版本信息');
  const script = path.join(ROOT, 'tools', 'pack', 'apply-icon.mjs');
  const r = spawnSync(process.execPath, [script, OUT_PATH, ICON], { stdio: 'inherit', cwd: ROOT });
  if (r.status !== 0) console.warn('[警告] 图标写入失败（exe 仍可用），可忽略或安装 resedit 后重试');
}

step('完成');
const st = fs.statSync(OUT_PATH);
const sha = crypto.createHash('sha256').update(fs.readFileSync(OUT_PATH)).digest('hex').toUpperCase();
console.log(`    产物：${OUT_PATH}`);
console.log(`    体积：${st.size} 字节（${(st.size / 1024 / 1024).toFixed(1)} MB）`);
console.log(`    校验：sha256:${sha}`);