/**
 * node --test tests/e2e-tunnel.mjs
 * No real Quick Tunnels. The actual child server binds only to loopback.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { Hub } = require('../server/control/hub');
const { startTunnel, MIN_BINARY_BYTES } = require('../server/control/cloudflared');
const realFetch = globalThis.fetch;
const url = 'https://simulated-workbench.trycloudflare.com';
const limited = 'quick tunnel provisioning failed with status 429';

function setup(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-quick-'));
  const hub = new Hub({
    dataDir: path.join(tmp, 'data'), root: path.join(tmp, 'workspaces'),
    archiveDir: path.join(tmp, 'archive'), competitionRoot: path.join(tmp, 'materials'),
  });
  hub.init();
  const envFor = hub._envFor.bind(hub);
  hub._envFor = (...args) => ({ ...envFor(...args), MW_HOST: '127.0.0.1' });
  const options = { dataDir: hub.dataDir, logPath: path.join(tmp, 'cloudflared.log') };
  const binary = path.join(hub.dataDir, 'control', 'bin', 'cloudflared.exe');
  fs.mkdirSync(path.dirname(binary), { recursive: true });
  fs.writeFileSync(binary, 'test-double');
  fs.truncateSync(binary, MIN_BINARY_BYTES + 1);
  const calls = [];
  const responses = [];
  t.mock.method(childProcess, 'spawn', (command, args) => {
    assert.equal(command, binary);
    const origin = args.at(-1);
    assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
    const proc = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null,
      kill() { this.exit(0); },
      exit(code) {
        if (this.exitCode !== null) return;
        this.exitCode = code;
        this.emit('exit', code);
        this.emit('close', code);
      },
    });
    calls.push({ proc, origin });
    const response = responses.shift();
    queueMicrotask(() => {
      if (response === 'success') {
        proc.stderr.write('Visit https://simulated-work');
        proc.stderr.write('bench.trycloudflare.com |\n');
      } else if (response && response !== 'hang') {
        proc.stderr.write(response);
        proc.exit(1);
      }
    });
    return proc;
  });
  t.mock.method(globalThis, 'fetch', async (endpoint, init) => {
    // Map only the synthetic public URL to the isolated local probe.
    assert.equal(endpoint, url + '/healthz');
    assert.equal(init.method, 'HEAD');
    return realFetch(calls.at(-1).origin + '/healthz', init);
  });
  t.after(async () => {
    await hub.shutdown();
    for (const {proc} of calls) proc.kill();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 12, retryDelay: 100 });
  });
  return { hub, calls, responses, options, binary };
}

test('429 preserves a running LAN child, its port and its existing files', async t => {
  const { hub, calls, responses, binary } = setup(t);
  const { ws } = await hub.create({ name: '切换测试', mode: 'lan' });
  const marker = path.join(ws.dir, 'workspace', 'code', 'keep.txt');
  fs.writeFileSync(marker, 'still here');
  responses.push(limited);
  await assert.rejects(hub.setMode(ws.id, 'public'), { status: 429, code: 'tunnel_rate_limited' });
  const after = hub.state().workspaces[0];
  assert.equal(after.mode, 'lan');
  assert.equal(after.status, 'running');
  assert.equal(after.pid, ws.pid);
  assert.equal(after.port, ws.port);
  assert.equal(after.publicUrl, '');
  assert.match(after.warning, /429/);
  assert.ok(after.retryAfter > 0 && after.retryAfter <= 60);
  assert.equal(fs.readFileSync(marker, 'utf8'), 'still here');
  assert.equal((await realFetch(after.localUrl + 'healthz')).status, 200);
  assert.equal(calls.length, 1);
  assert.equal(fs.statSync(binary).size, MIN_BINARY_BYTES + 1);
  await assert.rejects(hub.setMode(ws.id, 'public'), {status: 429});
  assert.equal(calls.length, 1);
  hub.tunnelRetryAt = 0; // simulate expiry without making requests to a provider
  responses.push(limited);
  await assert.rejects(hub.setMode(ws.id, 'public'), {status: 429});
  assert.equal(hub.tunnelDelay, 120);
  const second = await hub.create({name: '第二台', mode: 'public'});
  assert.equal(second.ws.mode, 'lan');
  assert.match(second.ws.warning, /429/);
  assert.equal(calls.length, 2);
  hub.updateCloudConfig({ publicBase: 'http://203.0.113.10' });
  const direct = await hub.setMode(ws.id, 'public');
  assert.equal(direct.ws.publicUrl, 'http://203.0.113.10:' + ws.port);
  assert.equal(direct.ws.retryAfter, 0);
  assert.equal(calls.length, 2);
});

test('readiness gate isolates the LAN child, handles a split URL and disconnects stale links', async t => {
  const { hub, calls, responses } = setup(t);
  const { ws } = await hub.create({ name: '临时访问', mode: 'lan' });
  const initial = hub.runtime.get(ws.id);
  responses.push('success');
  let checked = false;
  const launch = hub._launchService.bind(hub);
  hub._launchService = async (...args) => {
    const blocked = await realFetch(calls[0].origin + '/api/server/info');
    assert.equal(blocked.status, 204);
    assert.equal(await blocked.text(), '');
    checked = true;
    return launch(...args);
  };
  const visiting = hub.setMode(ws.id, 'public');
  assert.equal(initial.connecting, true);
  await assert.rejects(hub.setMode(ws.id,'public'), { code: 'busy' });
  const ready = await visiting;
  assert.equal(checked, true);
  assert.equal(ready.ws.mode, 'public');
  assert.equal(ready.ws.publicUrl, url);
  assert.equal(ready.ws.guestLink, url + '/guest');
  assert.equal(ready.ws.port, ws.port);
  assert.equal(calls.length, 1);
  const info = await (await realFetch(calls[0].origin + '/api/server/info')).json();
  assert.equal(info.mode, 'wan');
  assert.equal(info.publicUrl, url);
  calls[0].proc.exit(1);
  const stale = hub.state().workspaces[0];
  assert.equal(stale.publicUrl, '');
  assert.equal(stale.guestLink, '');
  assert.match(stale.warning, /断开/);
  assert.equal(fs.existsSync(path.join(ws.dir,'runtime','public-url.txt')), false);
  hub._launchService = launch;
  responses.push('success');
  assert.equal((await hub.setMode(ws.id,'public')).ws.publicUrl, url);
  assert.equal(calls.length, 2);
  const back = await hub.setMode(ws.id, 'lan');
  assert.equal(back.ws.mode, 'lan');
  assert.equal(back.ws.publicUrl, '');
  assert.equal(back.ws.warning, '');
  assert.equal(calls[1].proc.exitCode, 0);
});

test('a fast HTTP failure never triggers binary re-extraction or automatic retries', async t => {
  const { options, calls, responses } = setup(t);
  responses.push('quick tunnel provisioning failed with status 503');
  await assert.rejects(startTunnel(options), /503/);
  responses.push('lookup api.trycloudflare.com: no such host');
  await assert.rejects(startTunnel(options), /DNS/);
  responses.push('HTTP/2 429 Too Many Requests\nRetry-After: 180');
  await assert.rejects(startTunnel(options), {code: 'tunnel_rate_limited', retryAfter: 180});
  assert.equal(calls.length, 3);
});

test('timeout and cancellation terminate the probing process without an extra launch', async t => {
  const { options, calls, responses } = setup(t);
  responses.push('hang','hang');
  await assert.rejects(startTunnel({ ...options, timeoutMs: 40 }), /超时/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].proc.exitCode, 0);
  const controller = new AbortController();
  const attempt = startTunnel({ ...options, signal: controller.signal });
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  await assert.rejects(attempt);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].proc.exitCode, 0);
});

test('failure starting a WAN child restores LAN and closes the prepared tunnel', async t => {
  const { hub, calls, responses } = setup(t);
  const { ws } = await hub.create({ name: '恢复测试', mode: 'lan' });
  responses.push('success');
  const launch = hub._launchService.bind(hub);
  hub._launchService = (...args) => {
    if (args[2]) throw Error('simulated WAN startup failure');
    return launch(...args);
  };
  await assert.rejects(hub.setMode(ws.id, 'public'), { code: 'public_start_failed' });
  const restored = hub.state().workspaces[0];
  assert.equal(restored.mode, 'lan');
  assert.equal(restored.status, 'running');
  assert.equal(restored.port, ws.port);
  assert.equal(calls[0].proc.exitCode, 0);
  assert.equal((await realFetch(restored.localUrl + 'healthz')).status, 200);
});
