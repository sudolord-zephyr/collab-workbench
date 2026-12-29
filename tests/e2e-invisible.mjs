// node --test tests/e2e-invisible.mjs
// 独立的回环服务和临时项目。所有断言均从真实 HTTP / WebSocket 客户端观察。
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, realpathSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import * as Y from 'yjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const host = '127.0.0.1';
async function until(read, label) {
  const end = Date.now() + 8000;
  do {
    const value = await read();
    if (value) return value;
    await delay(20);
  } while (Date.now() < end);
  assert.fail('等待超时 ' + label);
}

test('隐身不计在线，保留协作权限，按登录会话独立处理', { timeout: 40000 }, async t => {
  const temp = realpathSync(tmpdir());
  const dir = mkdtempSync(join(temp, 'wb-invisible-'));
  const windowsFile = join(dir, 'workspace', 'code', 'windows.txt');
  mkdirSync(dirname(windowsFile), { recursive: true });
  writeFileSync(windowsFile, '第一行\r\nsecond\r\nthird');
  const portServer = createServer().listen(0, host);
  await once(portServer, 'listening');
  const port = portServer.address().port;
  await new Promise(resolve => portServer.close(resolve));
  const base = 'http://' + host + ':' + port;
  const code = 'example-local-only';
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: root, windowsHide: true, stdio: 'ignore',
    env: { ...process.env, MW_HOST: host, PORT: String(port), MATHWORK_CODE: code,
      MW_WORKSPACE: join(dir, 'workspace'), MW_RUNTIME_DIR: join(dir, 'runtime'),
      MATHWORK_SHARE: join(dir, 'share'), MW_GIT_ENABLED: 'false', MW_PUBLIC_URL: '' },
  });
  const closed = once(child, 'exit');
  const sockets = [];
  t.after(async () => {
    for (const c of sockets) c.terminate();
    if (child.exitCode === null && !child.signalCode) child.kill();
    await closed;
    assert.equal(dirname(realpathSync(dir)), temp);
    rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
  });
  await until(() => fetch(base + '/healthz').then(r => r.ok, () => false), '服务启动');
  async function get(route, auth) {
    const response = await fetch(base + route, { headers: auth ? { Authorization: 'Bearer ' + auth.token } : {} });
    assert.equal(response.status, 200, route);
    return response.json();
  }
  async function login(nick, invisible) {
    const result = await fetch(base + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nick, code, invisible }) });
    assert.equal(result.status, 200);
    const auth = await result.json();
    assert.equal(auth.invisible, invisible === true);
    return auth;
  }
  async function joinAs(auth, room = '') {
    const url = new URL(room ? '/collab' : '/ws', base);
    url.protocol = 'ws:';
    url.searchParams.set('token', auth.token);
    if (room) url.searchParams.set('room', room);
    const socket = new WebSocket(url);
    sockets.push(socket);
    const messages = [];
    socket.on('message', raw => messages.push(JSON.parse(raw.toString())));
    const send = data => socket.send(JSON.stringify(data));
    const next = (type, condition = () => true) => until(() => {
      const i = messages.findIndex(m => m.t === type && condition(m.payload ?? m));
      if (i < 0) return;
      const m = messages.splice(i, 1)[0];
      return m.payload ?? m;
    }, type);
    await once(socket, 'open');
    if (room) send({ t: 'init' });
    const snapshot = await next(room ? 'peers' : 'snapshot');
    return { socket, send, next, snapshot, messages };
  }
  const online = users => users.filter(u => u.online).map(u => u.name).sort();
  const find = users => users.find(u => u.name === '小林');
  const onlyObserver = users => {
    assert.deepEqual(online(users), ['观察员']);
    const u = find(users);
    assert.equal(u.online, false);
    for (const k of ['invisible', 'device', 'rtt']) assert.ok(!(k in u));
  };
  assert.ok((await get('/api/server/info')).features.includes('invisible-presence'));
  const standard = await login('观察员');
  const observer = await joinAs(standard);
  const hidden = await login('小林', true);
  assert.equal((await get('/api/session', hidden)).invisible, true);
  const quiet = await joinAs(hidden);
  assert.equal(quiet.snapshot.me.invisible, true);
  assert.equal(quiet.snapshot.me.role, 'member');
  onlyObserver(quiet.snapshot.users);
  assert.equal(find(quiet.snapshot.users).lastSeen, 0);
  quiet.send({ t: 'client:hello', device: '测试手机', rtt: 2 });
  quiet.send({ t: 'chat:send', text: '协作正常' });
  const message = await observer.next('chat:new');
  assert.equal(message.sender, '小林');
  assert.equal(message.text, '协作正常');
  for (const event of observer.messages.filter(m => m.t === 'presence')) {
    assert.deepEqual(online(event.payload.users), ['观察员'], '隐身登录不应短暂上线');
  }
  onlyObserver((await get('/api/team', standard)).users);
  onlyObserver((await get('/api/tree', hidden)).users);
  observer.send({ t: 'kanban:add', title: '测试卡片' });
  assert.equal((await quiet.next('kanban:new')).title, '测试卡片');

  const room = 'code/example.txt';
  const editor = await joinAs(standard, room);
  const second = await joinAs(hidden, room);
  second.send({ t: 'a', clientId: 50, u: 'private-cursor' });
  const y = new Y.Doc();
  y.getText('code').insert(0, '编辑正常');
  second.send({ t: 'u', u: Buffer.from(Y.encodeStateAsUpdate(y)).toString('base64') });
  const copy = new Y.Doc();
  Y.applyUpdate(copy, Buffer.from((await editor.next('u')).u, 'base64'));
  assert.equal(copy.getText('code').toString(), '编辑正常');
  assert.equal(editor.messages.some(m => m.t === 'a'), false);
  editor.send({ t: 'a', clientId: 51, u: 'public-cursor' });
  assert.equal((await second.next('a')).u, 'public-cursor');
  editor.send({ t: 'init' });
  assert.deepEqual((await editor.next('peers')).us, []);
  copy.destroy(); y.destroy();

  // 新成员收到已有光标。重连先于旧连接关闭时，其他成员不应看到光标消失。
  const resumed = await joinAs(standard, room);
  assert.deepEqual(resumed.snapshot.clientIds, [51]);
  assert.deepEqual(resumed.snapshot.us, ['public-cursor']);
  resumed.send({ t: 'a', clientId: 51, u: 'after-reconnect' });
  assert.equal((await second.next('a')).u, 'after-reconnect');
  editor.socket.close();
  await once(editor.socket, 'close');
  second.send({ t: 'init' });
  const refreshed = await second.next('peers');
  assert.deepEqual(refreshed.clientIds, [51]);
  assert.deepEqual(refreshed.us, ['after-reconnect']);
  assert.equal(second.messages.some(m => m.t === 'peer-left'), false);
  resumed.socket.close();
  assert.equal((await second.next('peer-left')).clientId, 51);

  // 共享文本统一使用 LF，Windows 文件写回后仍然保留 CRLF。
  const windows = await joinAs(standard, 'code/windows.txt');
  const doc = new Y.Doc();
  Y.applyUpdate(doc, Buffer.from((await windows.next('state')).u, 'base64'));
  const text = doc.getText('code');
  assert.equal(text.toString(), '第一行\nsecond\nthird');
  const state = Y.encodeStateVector(doc);
  text.insert(text.toString().indexOf('third'), '插入\n');
  windows.send({ t: 'u', u: Buffer.from(Y.encodeStateAsUpdate(doc, state)).toString('base64') });
  await until(() => readFileSync(windowsFile, 'utf8') === '第一行\r\nsecond\r\n插入\r\nthird', 'Windows 文件保存');
  doc.destroy();
  windows.socket.close();

  const normal = await login('小林', false);
  const other = await joinAs(normal);
  other.send({ t: 'client:hello', device: '测试电脑', rtt: 34 });
  const seen = await observer.next('presence', p => find(p.users)?.device === '测试电脑');
  assert.deepEqual(online(seen.users), ['小林', '观察员']);
  assert.equal(find(seen.users).rtt, 34);
  const last = find(seen.users).lastSeen;
  assert.ok(last > 0);
  other.socket.close();
  onlyObserver((await observer.next('presence', p => find(p.users)?.lastSeen === last && !find(p.users)?.online)).users);
  quiet.socket.close();
  const again = await joinAs(hidden);
  assert.equal(again.snapshot.me.invisible, true);
  onlyObserver(again.snapshot.users);
  await login('小林', true);
  assert.equal(find((await get('/api/team', standard)).users).lastSeen, last);
  again.send({ t: 'team:claim' });
  assert.ok((await again.next('team:ack')).ok);
  const result = await observer.next('presence', p => find(p.users)?.role === 'owner');
  onlyObserver(result.users);
  assert.equal((await get('/api/session', hidden)).user.role, 'owner');
});
