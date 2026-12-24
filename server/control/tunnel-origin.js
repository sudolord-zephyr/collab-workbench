'use strict';

const net = require('node:net');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');

// Only the isolated probe can be reached until the WAN child is healthy.
// Never point a new tunnel at a running LAN child, even briefly.
async function createOrigin() {
  const nonce = randomUUID();
  const sockets = new Set();
  let target = null;
  const track = socket => {
    sockets.add(socket);
    socket.on('error', () => socket.destroy());
    socket.once('close', () => sockets.delete(socket));
    return socket;
  };
  const server = net.createServer(incoming => {
    track(incoming);
    if (!target) {
      incoming.setTimeout(5000, () => incoming.destroy());
      incoming.once('data', () => incoming.end(
        'HTTP/1.1 204 No Content\r\nConnection: close\r\nCache-Control: no-store\r\nX-Workbench-Probe: ' + nonce + '\r\n\r\n'
      ));
      return;
    }
    // Transparent byte stream also carries WebSocket upgrades and file transfers.
    const upstream = track(net.connect(target, '127.0.0.1'));
    incoming.once('close', () => upstream.destroy());
    upstream.once('close', () => incoming.destroy());
    incoming.pipe(upstream).pipe(incoming);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const close = () => {
    target = null;
    server.close();
    for (const socket of sockets) socket.destroy();
  };
  return {
    port: server.address().port,
    async verify(url, signal) {
      const timeout = AbortSignal.timeout(22000);
      const stop = AbortSignal.any([signal, timeout]);
      while (!stop.aborted) {
        try {
          const res = await fetch(url + '/healthz', {
            method: 'HEAD', redirect: 'error', cache: 'no-store',
            signal: AbortSignal.any([stop, AbortSignal.timeout(4000)]),
          });
          if (res.status === 204 && res.headers.get('x-workbench-probe') === nonce) return;
        } catch { /* DNS and edge routes often need several seconds to propagate. */ }
        if (!stop.aborted) await delay(1500, undefined, { signal: stop }).catch(() => {});
      }
      throw new Error('已获得临时地址，但公网连通检查未通过。请检查网络或使用「设置 → 配置服务器」。');
    },
    activate(port) {
      if (!server.listening) throw new Error('临时隧道已关闭');
      target = port;
    },
    close,
  };
}

module.exports = { createOrigin };
