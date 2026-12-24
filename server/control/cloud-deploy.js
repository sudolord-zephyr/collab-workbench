'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const ssh = require('./deploy-ssh');
const bundle = require('./cloud-bundle');
const container = require('./cloud-container');

function createDeployer({ hub, dataDir }) {
  const history = path.join(dataDir, 'control', 'cloud-deployments.json');
  let records = [];
  try {
    const data = JSON.parse(fs.readFileSync(history, 'utf8'));
    if (Array.isArray(data)) records = data;
  } catch (e) { if (e.code !== 'ENOENT') console.warn('[deploy] 无法读取云端记录'); }
  let plan, job = null, busy = false;
  const record = r => {
    records = [r, ...records.filter(x => x.domain !== r.domain)].slice(0, 100);
    const tmp = history + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(records, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, history);
  };
  const state = () => ({ job, records });
  async function exclusive(fn) {
    if (busy || job?.running) throw Error('正在处理服务器请求，请稍后重试');
    busy = true;
    try { return await fn(); } finally { busy = false; }
  }
  async function fingerprint(input) {
    return exclusive(async () => {
      const target = ssh.destination(input);
      const key = await ssh.connect(target);
      const previous = records.find(r => r.host === target.host && r.port === target.port);
      if (previous?.fingerprint && previous.fingerprint !== key) throw Error('服务器身份与已保存记录不一致，请核对主机地址和服务器身份');
      return { fingerprint: key };
    });
  }
  async function inspect(input) {
    return exclusive(async () => {
      plan = null;
      const target = ssh.destination(input);
      if (!/^SHA256:[a-zA-Z0-9/+]{43}$/.test(input.fingerprint)) throw Error('请先核对服务器身份');
      const pinned = records.find(r => r.host === target.host && r.port === target.port);
      if (pinned && pinned.fingerprint !== input.fingerprint) throw Error('服务器身份与保存记录不匹配');
      const client = await ssh.connect(target, input.auth, input.fingerprint);
      let facts;
      try {
        facts = await ssh.inspect(client, target);
        if (['sudo','user'].includes(facts.docker)) {
          const app = container.appName(target.domain);
          const existing = await ssh.command(client, (facts.docker === 'sudo' ? 'sudo -n ' : '') +
            'docker ps -a --format "{{.Names}}" --filter name=^/' + app + '$');
          if (existing.split(/\r?\n/).includes(app)) facts.reason = '该域名已有工作台，已保护现有数据，请检查已部署的地址或使用其他子域名';
        }
      } finally { client.end(); }
      const wsId = String(input.workspaceId || '');
      const snapshot = await bundle.selection(hub, wsId);
      if (facts.free && facts.free < snapshot.bytes + 1024 ** 3) facts.reason ||= '可用磁盘不足，请至少预留项目大小加 1 GB 的空间';
      const id = crypto.randomUUID();
      plan = { target, id, digest: snapshot.digest, wsId, facts, fingerprint: input.fingerprint,
        name: snapshot.name, bytes: snapshot.bytes, expires: Date.now() + 15 * 60000 };
      return { id, facts, name: snapshot.name, bytes: snapshot.bytes,
        files: snapshot.files.map(f => f.path), skipped: snapshot.skipped };
    });
  }
  async function verify(instance) {
    const r = records.find(x => x.instance === instance);
    if (!r) throw Error('找不到本机部署记录');
    const version = await container.verify(r);
    r.verifiedAt = Date.now();
    record(r);
    return { domain: r.domain, version };
  }
  function start(input) {
    if (busy || job?.running) throw Error('已有操作进行中，请稍候');
    const p = plan;
    if (!p || p.id !== input.planId || Date.now() > p.expires) throw Error('检查结果已过期，请重新检查服务器');
    if (input.confirm !== true) throw Error('请核对云端变更和文件清单');
    if (input.mode === 'proxy' && !p.facts.matched && input.externalDns !== true) throw Error('域名与服务器不一致，请先确认网站接入方式');
    const code = String(input.code || '');
    if (!/^[\x21-\x7e]{12,64}$/.test(code) || new Set(code).size < 5) {
      throw Error('请设置 12 至 64 位不含空格的工作台口令，建议使用自动生成的口令');
    }
    const mode = input.mode, installDocker = input.installDocker === true;
    container.checkPlan(p.facts, mode, installDocker, p.bytes);
    const instance = crypto.randomBytes(12).toString('hex');
    plan = null;
    job = { instance, running: true, domain: p.target.domain, mode, message: '正在复核文件', percent: 3 };
    const update = (message, percent, extra = {}) => Object.assign(job, extra, { message, percent });
    const run = async () => {
      const snapshot = await bundle.selection(hub, p.wsId);
      if (snapshot.digest !== p.digest) throw Error('文件清单已变化，请返回重新检查');
      const client = await ssh.connect(p.target, input.auth, p.fingerprint);
      try {
        const result = await container.install({ client, target: p.target, instance, mode, snapshot, code, installDocker, progress: update });
        const saved = { ...p.target, ...result, mode, instance, workspace: snapshot.name, fingerprint: p.fingerprint, createdAt: Date.now() };
        record(saved);
        update(mode === 'proxy' ? '云端程序已启动，等待接入现有网站' : '云端程序已启动，请检查域名', 100, { installed: true });
      } finally { client.end(); }
    };
    const task = p.wsId ? hub._withBusy(p.wsId, '复制项目到云端', run) : run();
    task.catch(e => { job.error = e.message || '安装未完成'; }).finally(() => { job.running = false; });
    return state();
  }
  return { state, fingerprint, inspect, start, verify };
}
function mount(router, requireAdmin, options) {
  const service = createDeployer(options);
  const handle = fn => async (req, res) => {
    try { res.json({ ok: true, ...await fn(req.body || {}) }); }
    catch (e) { res.status(400).json({ ok: false, msg: e.message || '操作失败，请检查服务器设置' }); }
  };
  router.get('/deploy', requireAdmin, handle(service.state));
  router.post('/deploy/fingerprint', requireAdmin, handle(service.fingerprint));
  router.post('/deploy/inspect', requireAdmin, handle(service.inspect));
  router.post('/deploy/start', requireAdmin, handle(service.start));
  router.post('/deploy/verify', requireAdmin, handle(body => service.verify(body.instance)));
}
module.exports = { createDeployer, mount };
