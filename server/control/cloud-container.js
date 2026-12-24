'use strict';
const crypto = require('node:crypto');
const https = require('node:https');
const WebSocket = require('ws');
const ssh = require('./deploy-ssh');
const bundle = require('./cloud-bundle');

function appName(domain) {
  return 'wb-' + crypto.createHash('sha256').update(domain).digest('hex').slice(0, 12);
}
function checkPlan(facts, mode, installDocker, bytes) {
  if (facts.reason) throw Error(facts.reason);
  if (!['standalone','proxy'].includes(mode)) throw Error('请选择域名接入方式');
  if (mode === 'standalone' && !facts.dedicated) throw Error('无法确认网站端口空闲或域名匹配，请重新检查并选择已有网站接入');
  if (facts.canInstall && !installDocker) throw Error('请确认是否安装 Docker，再继续');
  if (facts.free && facts.free < bytes + 1024 ** 3) throw Error('服务器可用空间不足，请预留项目大小和至少 1 GB 安装空间');
}
async function install({ client, target, instance, mode, snapshot, code, installDocker, progress }) {
  const domain = ssh.hostName(target.domain, true);
  if (!/^[a-f0-9]{24}$/.test(instance)) throw Error('无效的安装编号');
  progress('再次检查网站占用和服务器权限', 10);
  const facts = await ssh.inspect(client, target);
  checkPlan(facts, mode, installDocker, snapshot.bytes);
  let docker = facts.docker === 'sudo' ? 'sudo -n docker' : 'docker';
  if (facts.canInstall) {
    progress('安装并启动 Docker', 16);
    const sudo = facts.rights === 'sudo' ? 'sudo -n ' : '';
    await ssh.command(client, sudo + 'apt-get update -q && ' + sudo +
      'env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends --no-remove docker.io && ' +
      sudo + 'systemctl enable --now docker', { timeout: 600000, reason: '安装 Docker 失败，请让服务器管理员完成安装后重新检测' });
    docker = sudo + 'docker';
  }
  const app = appName(domain);
  const tag = app + '-' + instance.slice(0,10);
  const data = tag + '-data';
  const run = (args, reason, input, timeout = 45000) => ssh.command(client, docker + ' ' + args, { input, timeout, reason });
  const exists = await run('ps -a --format "{{.Names}}" --filter name=^/' + app + '$', '请确认 Docker 可以使用');
  if (exists.split(/\r?\n/).includes(app)) throw Error('该域名已有工作台，已保留原服务和数据。请先检查原地址或换用其他子域名');
  progress('上传程序并在云端构建，首次可能需要几分钟', 25);
  await run('build --pull -t ' + tag + ' -', '镜像构建失败，请检查服务器磁盘及 Docker、npm 软件源的连通性', bundle.application(), 1200000);
  if (mode === 'standalone') {
    progress('准备 HTTPS 服务', 47);
    await run('pull caddy:2-alpine', '无法获取 HTTPS 服务镜像，请检查镜像源', undefined, 300000);
    await run('network create ' + tag, '无法创建工作台专用网络');
  }
  progress('创建独立数据卷并复制所选工作文件', 56, { volume: data });
  await run('volume create ' + data, '无法创建工作台数据卷');
  // 仅向新建的空卷写入。应用镜像的 Dockerfile 不接触任何项目文件或口令。
  await run('run --rm -i --network none --user 0 -v ' + data + ':/data ' + tag +
    ' sh -ec \'test -z "$(ls -A /data)" && tar --no-same-owner -xzf - -C /data && chown -R node:node /data\'',
    '复制项目失败。请检查可用磁盘、网络和本地文件状态', bundle.workspace(snapshot, code), 3600000);
  progress('启动云端工作台并检查服务', 74);
  const transport = mode === 'standalone' ? '--network ' + tag : '-p 127.0.0.1::18000';
  await run('run -d --name ' + app + ' --init --restart unless-stopped --security-opt no-new-privileges --cap-drop ALL ' +
    '--pids-limit 512 ' + transport + ' -v ' + data + ':/data -e MW_DEPLOY_ID=' + instance +
    ' -e MW_PUBLIC_URL=https://' + domain + ' ' + tag, '工作台未能启动，请检查容器名称冲突和 Docker 状态');
  const health = 'exec ' + app + ' node -e \'(async()=>{for(let i=0;i<35;i++){try{if((await fetch("http://127.0.0.1:18000/healthz")).ok)return}catch{}await new Promise(r=>setTimeout(r,500))}process.exit(1)})()\'';
  await run(health, '云端工作台启动后未通过内部检查，请查看容器日志');
  if (mode === 'proxy') {
    const out = await run('port ' + app + ' 18000/tcp', '无法读取本机接入端口');
    const port = Number(out.match(/^127\.0\.0\.1:(\d+)$/m)?.[1]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('未找到绑定在服务器本机的工作台端口');
    return { app, backendPort: port, volume: data };
  }
  progress('为独立域名启用 HTTPS', 87);
  const current = await ssh.inspect(client, target);
  if (!current.dedicated) throw Error('网站端口占用或域名指向有变化，已保留云端容器，未启动新的 HTTPS 入口。请核对后手动接入');
  await run('run -d --name ' + app + '-https --restart unless-stopped --network ' + tag +
    ' -p 80:80 -p 443:443 -v ' + tag + '-tls:/data -v ' + tag + '-config:/config caddy:2-alpine ' +
    'caddy reverse-proxy --from https://' + domain + ' --to http://' + app + ':18000',
    '工作台已启动，但 HTTPS 入口启动失败。检查 80 和 443 端口，原有网站未被停止');
  return { app, volume: data };
}

function info(domain) {
  return new Promise((resolve, reject) => {
    const req = https.get({ hostname: domain, path: '/api/server/info', agent: false, timeout: 8000 }, res => {
      let json = '';
      res.on('data', b => { json += b; if (json.length > 65536) res.destroy(); });
      res.on('error', reject);
      res.on('end', () => {
        try { if (res.statusCode !== 200) throw Error(); resolve(JSON.parse(json)); }
        catch { reject(Error('该域名尚未接入工作台，请检查网站转发规则')); }
      });
    });
    const timer = setTimeout(() => req.destroy(), 10000);
    req.on('close', () => clearTimeout(timer));
    req.on('timeout', () => req.destroy());
    req.on('error', () => reject(Error('HTTPS 暂未就绪，请检查域名、证书及 80 和 443 端口。证书签发可能需要几分钟')));
  });
}
function checkSocket(domain, path) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket('wss://' + domain + path, { handshakeTimeout: 6500 });
    ws.once('open', () => { resolve(); ws.terminate(); });
    ws.on('error', () => reject(Error('网页可以访问，但实时协作通道未连通。请检查网站的 WebSocket 转发')));
  });
}
async function verify(record) {
  const domain = ssh.hostName(record.domain, true);
  const remote = await info(domain);
  if (!remote?.ok || remote.deploymentId !== record.instance || remote.publicUrl !== 'https://' + domain) {
    throw Error('该域名连接到了其他网站或工作台，请核对域名和转发目标');
  }
  await Promise.all(['/ws','/collab'].map(p => checkSocket(domain, p)));
  return remote.version;
}
module.exports = { appName, install, verify, checkPlan };
