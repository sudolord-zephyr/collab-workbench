'use strict';
const { Client } = require('ssh2');
const crypto = require('node:crypto');
const dns = require('node:dns').promises;
const net = require('node:net');
const { pipeline } = require('node:stream/promises');

function hostName(raw, asDomain = false) {
  const name = String(raw || '').trim().toLowerCase().replace(/^https:\/\//, '').replace(/\/$/, '');
  if (!asDomain && net.isIP(name) && !name.includes('%')) return name;
  if (name.length > 253 || !name.includes('.') || /^[0-9.]+$/.test(name) ||
      !name.split('.').every(s => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(s))) {
    throw Error(asDomain ? '请填写独立域名，不带端口或路径' : '请填写有效的服务器 IP 或完整域名');
  }
  return name;
}

function destination(input) {
  const domain = hostName(input.domain, true);
  const port = Number(input.port || 22);
  const username = String(input.user || '').trim();
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('SSH 端口必须在 1 至 65535 之间');
  if (!/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}$/.test(username)) throw Error('请填写登录服务器时使用的账号');
  return { host: hostName(input.host || domain), domain, port, username };
}
function fingerprint(key) {
  return 'SHA256:' + crypto.createHash('sha256').update(key).digest('base64').replace(/=+$/, '');
}
async function addresses(host) {
  if (net.isIP(host)) return [host];
  return [...new Set((await dns.lookup(host, { all: true, verbatim: true })).map(r => r.address))];
}

// 第一次仅交换服务器公钥。必须确认指纹之后才能发送登录凭据。
function connect(target, auth, expectedKey) {
  const c = new Client();
  return new Promise((resolve, reject) => {
    let changed = false;
    function fail(reason) { reject(Error(reason)); c.destroy(); }
    c.on('error', e => {
      if (changed) fail('服务器身份已变化，已阻止连接。请在云控制台核对指纹后重新检查');
      else if (e.level === 'client-authentication') fail('登录失败，请检查登录账号、密码或密钥以及服务器允许的登录方式');
      else if (e.code === 'ENOTFOUND') fail('无法解析服务器地址');
      else if (e.code === 'ECONNREFUSED') fail('服务器拒绝连接，请核对 SSH 登录端口');
      else fail('连接失败，请核对服务器地址、登录端口及密钥格式，确认允许本机登录');
    });
    c.once('close', () => reject(Error('SSH 连接已关闭，请重新检查服务器')));
    c.once('ready', () => resolve(c));
    const login = {};
    if (expectedKey) {
      if (auth?.type === 'key' && auth.privateKey && auth.privateKey.length <= 65536) {
        login.privateKey = auth.privateKey;
        if (auth.passphrase) login.passphrase = auth.passphrase;
      } else if (auth?.type === 'password' && auth.password) login.password = auth.password;
      else return fail('请在本机填写密码或选择密钥文件');
    }
    try {
      c.connect({
        host: target.host, port: target.port, username: target.username, ...login,
        readyTimeout: 16000, keepaliveInterval: 15000, keepaliveCountMax: 3,
        hostVerifier(key) {
          const fp = fingerprint(key);
          if (!expectedKey) { resolve(fp); return false; }
          changed = fp !== expectedKey;
          return !changed;
        },
      });
    } catch { fail('无法初始化登录，请检查密钥文件及其解锁密码'); }
  });
}

// 只供下方固定的检测和安装操作使用。用户输入和远端输出不作为 shell 命令执行。
function command(client, cmd, { input, timeout = 18000, allowFailure = false, reason = '服务器检查失败' } = {}) {
  return new Promise((resolve, reject) => {
    let stream, settled = false, output = '', done = !input, closed = false, code;
    const timer = setTimeout(() => fail(reason + '。操作超时，请检查网络或服务器日志'), timeout);
    function fail(msg) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      input?.destroy();
      stream?.close();
      reject(Error(msg));
    }
    function finish() {
      if (!closed || !done || settled) return;
      if (code !== 0 && !allowFailure) return fail(reason);
      settled = true;
      clearTimeout(timer);
      resolve(output.trim());
    }
    if (input) input.once('error', () => fail('准备文件失败，请确认本机项目未被修改后重新检测'));
    client.exec(cmd, (err, ch) => {
      if (err || settled) { ch?.close(); return fail(reason); }
      stream = ch;
      ch.on('error', () => fail(reason));
      ch.on('data', data => { if (output.length < 16384) output += data.toString('utf8'); });
      ch.stderr.resume(); // 不回显远端日志，避免凭据和路径出现在浏览器。
      ch.on('close', status => { closed = true; code = status; finish(); });
      if (input) pipeline(input, ch).then(() => { done = true; finish(); }, () => fail(reason));
      else ch.end();
    });
  });
}

const INSPECT = [
  'export LC_ALL=C',
  'os=Linux; distro=unknown; test ! -r /etc/os-release || { os=$(sed -n \x27s/^PRETTY_NAME=//p\x27 /etc/os-release | tr -d \x27"\x27 | head -1); distro=$(sed -n \x27s/^ID=//p\x27 /etc/os-release | tr -d \x27"\x27 | head -1); }',
  'echo "os=$os"; echo "distro=$distro"; echo "cpu=$(uname -m)"',
  'if [ "$(id -u)" = 0 ]; then echo rights=root; elif command -v sudo >/dev/null && sudo -n true 2>/dev/null; then echo rights=sudo; else echo rights=user; fi',
  'if command -v docker >/dev/null; then if docker info --format "{{.OSType}}" 2>/dev/null | grep -qx linux; then echo docker=user; elif sudo -n docker info --format "{{.OSType}}" 2>/dev/null | grep -qx linux; then echo docker=sudo; else echo docker=blocked; fi; else echo docker=missing; fi',
  'if command -v ss >/dev/null && ss -ltn >/dev/null 2>&1; then echo "web=$(ss -ltn | awk \x27$4 ~ /:(80|443)$/ {sub(/^.*:/,"",$4);print $4}\x27 | sort -u | paste -sd, -)"; elif [ -r /proc/net/tcp ] && [ -r /proc/net/tcp6 ]; then echo "web=$(awk \x27$4=="0A" {if ($2 ~ /:0050$/)print 80;if ($2 ~ /:01BB$/)print 443}\x27 /proc/net/tcp /proc/net/tcp6 | sort -u | paste -sd, -)"; else echo web=unknown; fi',
  'for name in nginx apache2 httpd caddy; do if [ -d "/etc/$name" ] || command -v "$name" >/dev/null; then echo "site=$name"; fi; done',
  'echo "space=$(df -Pk / | awk \x27END {print $4}\x27)"',
  'if command -v apt-get >/dev/null && [ -d /run/systemd/system ] && ! command -v podman >/dev/null && ! command -v containerd >/dev/null; then echo apt=yes; fi',
].join('\n');
function parseReport(str) {
  const facts = new Map(str.split(/\r?\n/).filter(s => s.includes('=')).map(s => [s.slice(0,s.indexOf('=')), s.slice(s.indexOf('=')+1)]));
  const sites = str.split(/\r?\n/).filter(s => /^site=(nginx|apache2|httpd|caddy)$/.test(s)).map(s => s.slice(5));
  const docker = facts.get('docker');
  const rights = facts.get('rights');
  const canInstall = docker === 'missing' && facts.get('apt') === 'yes' &&
    ['ubuntu','debian'].includes(facts.get('distro')) && ['root','sudo'].includes(rights);
  const arch = facts.get('cpu');
  const supported = ['x86_64','aarch64','arm64'].includes(arch);
  const freeKb = Number(facts.get('space'));
  const reason = !supported ? '当前架构未通过自动安装验证，请使用 64 位 x86 或 ARM Linux 服务器' :
    docker === 'blocked' ? 'Docker 未启动或当前账号没有权限。请让服务器管理员启用 Docker 并授权后重试' :
    !canInstall && !['user','sudo'].includes(docker) ? '请先在服务器上安装并启动 Docker Engine，再重新检查' : '';
  return {
    os: (facts.get('os') || 'Linux').slice(0,100), arch, docker, rights, canInstall,
    web: facts.has('web') ? facts.get('web') : 'unknown', sites, free: freeKb > 0 ? freeKb * 1024 : 0, reason,
  };
}

async function inspect(client, target) {
  const uname = await command(client, 'uname -s', { allowFailure: true });
  if (!uname.endsWith('Linux')) {
    const ver = await command(client, 'cmd.exe /d /c ver', { allowFailure: true });
    const win = /Windows/i.test(ver);
    return { os: win ? 'Windows Server / Windows' : uname.slice(0,60) || '未知系统', web: 'unknown', sites: [],
      reason: win ? '识别到 Windows。请在服务器上运行 Windows 版工作台，或使用 Linux 虚拟机后重新检查' : '当前系统无法自动安装，请选用 Linux 服务器' };
  }
  const facts = parseReport(await command(client, INSPECT));
  // 有些容器使用内核端口转发，单查 ss 看不到这些监听。
  if (['user','sudo'].includes(facts.docker)) {
    const ports = await command(client, (facts.docker === 'sudo' ? 'sudo -n ' : '') +
      'docker ps --format "{{.Ports}}"');
    const http = [...ports.matchAll(/:(80|443)->/g)].map(m => m[1]);
    if (http.length) facts.web = [...new Set([...facts.web.split(',').filter(Boolean), ...http])].join(',');
  }
  const [a, b] = await Promise.all([addresses(target.host).catch(() => []), addresses(target.domain).catch(() => [])]);
  facts.addresses = b;
  facts.matched = b.length > 0 && b.every(ip => a.includes(ip));
  if (!b.length) facts.reason ||= '暂时无法解析域名，请先在域名控制台添加指向服务器的记录';
  facts.dedicated = facts.web === '' && !facts.sites.length && facts.matched;
  return facts;
}
module.exports = { hostName, destination, connect, command, parseReport, inspect, INSPECT };
