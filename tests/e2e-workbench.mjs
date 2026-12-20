/**
 * e2e-workbench.mjs —— 通用工作台新增能力测试（不依赖外网）
 *
 * 覆盖：
 *   1. 多级目录：新建嵌套文本文件、递归文件树、读取内容
 *   2. 路径安全：..、绝对路径、二进制扩展名、非法字符 400
 *   3. 新建文件夹、重名 409、超大文件 413
 *   4. materials 只读访问
 *   5. 文档区：创建/列表/快照/HTML 清洗（XSS）/改名/导出 docx/权限删除
 *   6. 文档协同房间：Yjs 状态持久化与重连恢复；非法房间被拒
 *
 * 运行：node tests/e2e-workbench.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import * as Y from 'yjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 18510;
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = path.join(os.tmpdir(), `mw-e2e-workbench-${Date.now()}`);
const WSROOT = path.join(TMP, 'workspace');
const SHARE = path.join(TMP, 'share');
const RUNTIME = path.join(TMP, 'runtime');
const CODE = 'wb-test-code-123';

let pass = 0;
let fail = 0;
function ok(name, cond, extra = '') {
  if (cond) { pass++; console.log(`  PASS  ${name}`); } else { fail++; console.log(`  FAIL  ${name}${extra ? `  ${extra}` : ''}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function req(p, { method = 'GET', body, token } = {}) {
  return new Promise((resolve, reject) => {
    const data = body == null ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const r = http.request({
      host: '127.0.0.1', port: PORT, path: p, method,
      headers: {
        ...(data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        let json = null;
        try { json = JSON.parse(buf.toString('utf8')); } catch { /* ignore */ }
        resolve({ status: res.statusCode, headers: res.headers, json, buf, text: buf.toString('utf8') });
      });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

async function waitFor(fn, timeoutMs = 20000, interval = 200) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await fn()) return true;
    await sleep(interval);
  }
  return false;
}

function claimOwner(token) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws?token=${encodeURIComponent(token)}`);
    const timer = setTimeout(() => { try { ws.close(); } catch { /* ignore */ } resolve(false); }, 6000);
    ws.on('open', () => ws.send(JSON.stringify({ t: 'team:claim', payload: {} })));
    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      if (msg.t === 'team:ack') {
        clearTimeout(timer);
        try { ws.close(); } catch { /* ignore */ }
        resolve(!!msg.payload?.ok);
      }
    });
    ws.on('error', () => { clearTimeout(timer); resolve(false); });
  });
}

function connectCollab(room, token) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/collab?room=${encodeURIComponent(room)}&token=${encodeURIComponent(token)}`);
    const timer = setTimeout(() => { try { ws.close(); } catch { /* ignore */ } reject(new Error('ws timeout')); }, 8000);
    ws.on('open', () => { ws.send(JSON.stringify({ t: 'init' })); });
    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      if (msg.t === 'state') {
        clearTimeout(timer);
        resolve({ ws, state: msg.u });
      }
    });
    ws.on('close', (code) => { clearTimeout(timer); reject(Object.assign(new Error('closed'), { code })); });
    ws.on('error', () => { /* close 会触发 */ });
  });
}

const server = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
  cwd: ROOT,
  env: {
    ...process.env,
    PORT: String(PORT),
    MW_WORKSPACE: WSROOT,
    MW_SHARE: SHARE,
    MW_RUNTIME_DIR: RUNTIME,
    MW_CODE: CODE,
    MW_RUN_POLICY: 'owner',
    MW_PUBLIC_URL: '',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
});
let serverLog = '';
server.stdout.on('data', (b) => { serverLog += b.toString(); });
server.stderr.on('data', (b) => { serverLog += b.toString(); });

async function main() {
  console.log('== 通用工作台 e2e ==');
  const up = await waitFor(async () => {
    try { const r = await req('/healthz'); return r.status === 200; } catch { return false; }
  }, 25000);
  ok('服务端启动', up, serverLog.slice(-500));
  if (!up) return;

  const owner = await req('/api/login', { method: 'POST', body: { nick: '队长', code: CODE } });
  ok('队长登录', owner.status === 200 && !!owner.json?.token, owner.text.slice(0, 160));
  const token = owner.json.token;
  const member = await req('/api/login', { method: 'POST', body: { nick: '队员', code: CODE } });
  ok('队员登录', member.status === 200 && !!member.json?.token);
  const mtoken = member.json.token;
  ok('队长认领成功', await claimOwner(token));

  /* 1. 文本：多级目录 */
  const nested = await req('/api/file', { method: 'POST', token, body: { rel: 'code/项目/需求/说明.md' } });
  ok('新建多级目录下的 md', nested.status === 200 && nested.json?.rel === 'code/项目/需求/说明.md', nested.text.slice(0, 200));
  const f = await req('/api/file?rel=' + encodeURIComponent('code/项目/需求/说明.md'), { token });
  ok('读取嵌套文件', f.status === 200 && typeof f.json?.content === 'string', f.text.slice(0, 120));

  fs.writeFileSync(path.join(WSROOT, 'code', '项目', '需求', 'a.txt'), 'hello', 'utf8');
  const tree = await req('/api/tree', { token });
  const code = tree.json?.tree?.find((g) => g.dir === 'code');
  const flat = JSON.stringify(code || {});
  ok('文件树递归包含嵌套文件', flat.includes('code/项目/需求/a.txt') && flat.includes('code/项目/需求/说明.md'));
  ok('文件树返回文本白名单', Array.isArray(tree.json?.textExts) && tree.json.textExts.includes('md'));

  const folder = await req('/api/folder', { method: 'POST', token, body: { dir: 'code/项目/需求', name: '素材' } });
  ok('新建子文件夹', folder.status === 200 && fs.existsSync(path.join(WSROOT, 'code', '项目', '需求', '素材')), folder.text.slice(0, 160));
  ok('同名文件夹 409', (await req('/api/folder', { method: 'POST', token, body: { rel: 'code/项目/需求/素材' } })).status === 409);

  /* 2. 路径安全 */
  ok('.. 路径 400', (await req('/api/file', { method: 'POST', token, body: { rel: 'code/../evil.md' } })).status === 400);
  ok('绝对路径 400', (await req('/api/file', { method: 'POST', token, body: { rel: 'C:/evil.md' } })).status === 400);
  ok('二进制扩展名 400', (await req('/api/file', { method: 'POST', token, body: { rel: 'code/a.exe' } })).status === 400);
  ok('非法字符 400', (await req('/api/file', { method: 'POST', token, body: { rel: 'code/a|b.md' } })).status === 400);
  ok('重名文件 409', (await req('/api/file', { method: 'POST', token, body: { rel: 'code/项目/需求/说明.md' } })).status === 409);

  /* 3. 超大文件 */
  const big = Buffer.alloc(3 * 1024 * 1024, 0x61);
  fs.mkdirSync(path.join(WSROOT, 'code'), { recursive: true });
  fs.writeFileSync(path.join(WSROOT, 'code', 'big.txt'), big);
  ok('超大文本 413', (await req('/api/file?rel=' + encodeURIComponent('code/big.txt'), { token })).status === 413);

  /* 4. materials 只读 */
  fs.mkdirSync(path.join(WSROOT, 'materials'), { recursive: true });
  fs.writeFileSync(path.join(WSROOT, 'materials', '题.pdf'), Buffer.from('%PDF-1.4 test'));
  const mat = await req('/api/material?rel=' + encodeURIComponent('materials/题.pdf'), { token });
  ok('materials 下载', mat.status === 200 && mat.buf.length > 0);
  ok('materials 穿越 400', (await req('/api/material?rel=' + encodeURIComponent('materials/../code/big.txt'), { token })).status === 400);
  fs.writeFileSync(path.join(WSROOT, 'materials', '题解.md'), '# 题解\n\n只读文本\n', 'utf8');
  const matText = await req('/api/file?rel=' + encodeURIComponent('materials/题解.md'), { token });
  ok('materials 文本可读且标记只读', matText.status === 200 && String(matText.json?.content || '').includes('只读文本') && matText.json?.readOnly === true, matText.text.slice(100, 220));
  ok('materials 二进制不走文本接口', (await req('/api/file?rel=' + encodeURIComponent('materials/题.pdf'), { token })).status === 400);
  const treeMat = await req('/api/tree', { token });
  const matGroup = treeMat.json?.tree?.find((g) => g.dir === 'materials');
  const matFiles = Array.isArray(matGroup?.files) ? matGroup.files : [];
  const mdNode = matFiles.find((f) => f.name === '题解.md');
  const pdfNode = matFiles.find((f) => f.name === '题.pdf');
  ok('文件树标注文本文件（md=true / pdf=false）', !!mdNode && mdNode.text === true && !!pdfNode && pdfNode.text === false, JSON.stringify(matFiles.map((f) => ({ n: f.name, t: f.text }))));

  /* 5. 文档区 */
  const created = await req('/api/docs', { method: 'POST', token, body: { title: '项目方案' } });
  ok('新建文档', created.status === 200 && /^d_\d+_[a-z0-9]+$/.test(created.json?.doc?.id || ''), created.text.slice(0, 160));
  const docId = created.json.doc.id;

  const list1 = await req('/api/docs', { token });
  ok('文档列表包含新文档', (list1.json?.docs || []).some((d) => d.id === docId && d.title === '项目方案'));

  const xss = '<h1>标题</h1><p>正文 <strong>重点</strong></p><script>alert(1)</script><img src="https://evil.example/x.png" onerror="alert(2)"/><p style="color:red">红色</p>';
  const snap = await req(`/api/docs/${docId}/snapshot`, { method: 'POST', token, body: { html: xss } });
  ok('保存快照', snap.status === 200, snap.text.slice(0, 200));
  const got = await req(`/api/docs/${docId}/html`, { token });
  const html = got.json?.html || '';
  ok('快照清理 script', !html.includes('<script') && !html.includes('onerror'));
  ok('快照清理远程图片', !html.includes('https://evil.example/x.png'));
  ok('快照保留标题与加粗', html.includes('标题') && html.includes('<strong>'));

  ok('非队长不能删除', (await req(`/api/docs/${docId}/delete`, { method: 'POST', token: mtoken })).status === 403);

  const renamed = await req(`/api/docs/${docId}/rename`, { method: 'POST', token, body: { title: '项目方案 v2' } });
  ok('文档改名', renamed.status === 200 && renamed.json?.doc?.title === '项目方案 v2');

  const exp = await req(`/api/docs/${docId}/export`, { method: 'POST', token, body: { html } });
  ok('导出 docx 200', exp.status === 200 && exp.buf.length > 1000, String(exp.status));
  ok('导出 docx Content-Type 正确', /officedocument\.wordprocessingml\.document/.test(exp.headers['content-type'] || ''));
  if (exp.status === 200) {
    const docxPath = path.join(TMP, 'export.docx');
    fs.writeFileSync(docxPath, exp.buf);
    const listOut = spawnSync('tar', ['-tf', docxPath], { encoding: 'latin1', windowsHide: true });
    ok('导出 docx 可解包且含 document.xml', listOut.status === 0 && String(listOut.stdout).includes('word/document.xml'));
    const docXml = spawnSync('tar', ['-xOf', docxPath, 'word/document.xml'], { windowsHide: true, maxBuffer: 20 * 1024 * 1024 });
    ok('docx 正文含标题文本（UTF-8）', docXml.status === 0 && Buffer.from(docXml.stdout).toString('utf8').includes('标题'), String(docXml.status));
  }

  /* 6. 文档协同状态持久化 */
  const room = `docs/${docId}`;
  let conn;
  try {
    conn = await connectCollab(room, token);
    ok('文档房间可连接', !!conn.ws);
    const local = new Y.Doc();
    local.getText('code').insert(0, '协同内容abc');
    conn.ws.send(JSON.stringify({ t: 'u', u: Buffer.from(Y.encodeStateAsUpdate(local)).toString('base64') }));
  } catch (e) {
    ok('文档房间可连接', false, String(e.code || e.message));
  }
  await sleep(1200);
  try {
    const again = await connectCollab(room, token);
    const fresh = new Y.Doc();
    Y.applyUpdate(fresh, Buffer.from(again.state, 'base64'));
    ok('文档状态持久化并可重连恢复', fresh.getText('code').toString().includes('协同内容abc'));
    again.ws.close();
    conn.ws.close();
  } catch (e) {
    ok('文档状态持久化并可重连恢复', false, String(e.code || e.message));
  }

  /* 非法房间 */
  const bad = await new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/collab?room=${encodeURIComponent('code/a.exe')}&token=${encodeURIComponent(token)}`);
    ws.on('close', (code) => resolve(code));
    ws.on('error', () => { /* close 会触发 */ });
  });
  ok('二进制房间被拒（4001）', bad === 4001, String(bad));

  /* 删除（队长） */
  const del = await req(`/api/docs/${docId}/delete`, { method: 'POST', token });
  ok('队长删除文档', del.status === 200, `${del.status} ${del.text.slice(0, 300)}`);
  ok('删除后列表不再出现', !((await req('/api/docs', { token })).json?.docs || []).some((d) => d.id === docId));
  ok('删除进入回收站', del.json?.trashDir && fs.existsSync(del.json.trashDir));
}

try {
  await main();
} catch (e) {
  fail++;
  console.error('  ERROR ', e && e.stack ? e.stack : e);
} finally {
  try { server.kill(); } catch { /* ignore */ }
  await sleep(800);
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
  console.log(`\n== 结果：PASS ${pass} / FAIL ${fail} ==`);
  process.exit(fail ? 1 : 0);
}
