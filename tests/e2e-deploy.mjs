/** 本机模拟云端。真实 SSH 握手和上传，命令只匹配、记录，不在机器上执行。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
const require = createRequire(import.meta.url);
const { Server, utils } = require('ssh2');
const tar = require('tar-stream');
const express = require('express');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(),'workbench-cloud-test-'));
process.env.MW_RUNTIME_DIR = path.join(tmp,'runtime');
const { Hub } = require('../server/control/hub');
const { createAdminApi } = require('../server/control/admin-api');
const { VERSION } = require('../server/config');
const container = require('../server/control/cloud-container');
const ssh = require('../server/control/deploy-ssh');
const { canCopy } = require('../server/control/cloud-bundle');
const random = () => crypto.randomBytes(22).toString('hex');
const pass = random(), code = random();
let busyWeb = false, windows = false;
const history = [], archives = [];
const hostKey = utils.generateKeyPairSync('ed25519');
const userKey = utils.generateKeyPairSync('ed25519');
const linux = 'os=Ubuntu 24.04 LTS\ndistro=ubuntu\ncpu=x86_64\nrights=root\ndocker=user\nspace=9999999\n';
const sshd = new Server({ hostKeys: [hostKey.private] }, client => {
  client.on('error', () => {});
  client.on('authentication', ctx => {
    if (ctx.method === 'password' && ctx.password === pass) return ctx.accept();
    if (ctx.method === 'publickey' && ctx.key.data.equals(utils.parseKey(userKey.public).getPublicSSH())) return ctx.accept();
    ctx.reject();
  }).on('ready', () => client.on('session', accept => {
    accept().on('exec', (accept, reject, info) => {
      const ch = accept();
      const cmd = info.command;
      history.push(cmd);
      let out = '';
      if (cmd === 'uname -s') out = windows ? 'unknown' : 'Linux';
      else if (cmd === 'cmd.exe /d /c ver') out = 'Microsoft Windows';
      else if (cmd === ssh.INSPECT) out = linux + (busyWeb ? 'site=nginx\nweb=80,443' : 'web=');
      else if (cmd.includes('docker port ')) out='127.0.0.1:19188';
      else if (!cmd.startsWith('docker ')) { ch.exit(1); ch.end(); return; }
      const pieces = [];
      ch.on('data', b => pieces.push(b));
      ch.on('end', () => {
        if (pieces.length) archives.push(Buffer.concat(pieces));
        if (out) ch.write(out);
        ch.exit(0); ch.end();
      });
    });
  }));
});
const origLookup = dns.lookup;
dns.lookup = (name, options) => name === 'team.test'
  ? Promise.resolve([{ address:'127.0.0.1',family:4 }]) : origLookup(name,options);
const hub = new Hub({ dataDir: path.join(tmp,'data'),root: path.join(tmp,'local'),archiveDir:path.join(tmp,'old') });
fs.mkdirSync(hub.root);
hub.init();
const dir=path.join(hub.root,'星环示例');
const save = (rel, text) => { const p=path.join(dir,rel); fs.mkdirSync(path.dirname(p),{recursive:true}); fs.writeFileSync(p,text); };
save('workspace.json','{}'); save('workspace/code/包含中文名.py','print(7)');
save('workspace/data/db.json','{}'); save('share/example.txt','example');
for (const f of ['workspace/code/.env','workspace/code/.ssh/id_rsa','workspace/code/.git/config','runtime/secret.json','workspace/trash/test.txt','code.txt']) save(f,random());
hub.adoptExisting();
const workspaceId=hub.registry.active()[0].id;
const app=express();
const server=http.createServer(app);
const admin=createAdminApi({ hub, dataDir:hub.dataDir,controlPort:()=>server.address().port,version:VERSION });
app.use(express.json({limit:'2mb'}));
app.use('/api/admin',admin.router);
app.use(express.static(path.join(root,'web','dist'),{index:'admin.html'}));
const auth={ type:'password', password:pass };
let base,cookie,target;
async function request(endpoint, body, status=200, logged=true) {
  const res=await fetch(base+'/api/admin/'+endpoint,{method:body?'POST':'GET',headers:{'content-type':'application/json',cookie:logged?cookie:''},body:body?JSON.stringify(body):undefined});
  const json=await res.json();
  if(endpoint==='login')cookie=res.headers.get('set-cookie').split(';')[0];
  assert.equal(res.status,status,endpoint+' '+(json.msg||res.status));
  assert(!JSON.stringify(json).includes(pass));
  return json;
}
async function contents(compressed) {
  const entries = new Map();
  const ext=tar.extract();
  ext.on('entry',(h,s,next)=>{const b=[];s.on('data',c=>b.push(c));s.on('end',()=>{entries.set(h.name,Buffer.concat(b));next();});});
  const done=once(ext,'finish'); ext.end(zlib.gunzipSync(compressed)); await done;
  return entries;
}
const working = async () => {
  let state;
  for(let i=0;i<220;i++){
    state=await request('deploy');
    if(!state.job.running)break;
    await sleep(100);
  }
  return state;
};
try {
  await new Promise((resolve,reject)=>sshd.listen(0,'127.0.0.1',resolve).once('error',reject));
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  base='http://127.0.0.1:'+server.address().port;
  target={host:'127.0.0.1',user:'ubuntu',domain:'team.test',port:sshd.address().port};
  {
    await request('deploy',null,401,false);
    await request('login',{code:admin.adminCode},200,false);
    assert.throws(()=>ssh.destination({...target,domain:'bad.test;invalid'}));
    assert.throws(()=>ssh.destination({...target,port:0-1}));
    assert.throws(()=>ssh.destination({...target,user:'root -p 80'}));
    assert.throws(()=>container.checkPlan({dedicated:false},'standalone',false,0));
    assert.throws(()=>container.checkPlan({canInstall:true},'proxy',false,0));
    assert.equal(ssh.parseReport(linux.replace('docker=user','docker=missing\napt=yes')).canInstall,true);
    assert.equal(ssh.parseReport(linux.replace('x86_64','aarch64')).reason,'');
    assert(ssh.parseReport(linux.replace('x86_64','unknown')).reason);
    assert(!canCopy('workspace/code/.env.local') && !canCopy('share/.trash/foo'));
    console.log('PASS authentication, target validation, platforms and safeguards');
    const {fingerprint}=await request('deploy/fingerprint',target);
    const params={...target,fingerprint,auth,workspaceId};
    await request('deploy/inspect',{...params,fingerprint:'SHA256:'+'A'.repeat(43)},400);
    await request('deploy/inspect',{...params,auth:{type:'password',password:random()}},400);
    windows=true;
    const windowsCheck=await request('deploy/inspect',params);
    assert.match(windowsCheck.facts.os,/Windows/);assert(windowsCheck.facts.reason);windows=false;
    hub.runtime.set(workspaceId,{status:'running'});
    await request('deploy/inspect',params,400);
    hub.runtime.clear();
    busyWeb=true;
    const prep=await request('deploy/inspect',{...params,auth:{type:'key',privateKey:userKey.private}});
    assert.equal(prep.facts.dedicated,false);assert.equal(prep.files.length,3);
    assert(!history.some(c=>c.includes('docker run ')));
    console.log('PASS pinned SSH identity, password, key, read-only checks and existing website');
    const start={mode:'proxy',planId:prep.id,auth,code,confirm:true};
    await request('deploy/start',{...start,mode:'standalone'},400);
    await request('deploy/start',{...start,confirm:false},400);
    save('share/example.txt','changed');
    await request('deploy/start',start);
    assert.match((await working()).job.error,/文件清单/);
    const again=await request('deploy/inspect',params);
    await request('deploy/start',{...start,planId:again.id});
    const result=await working();
    assert(result.job.installed,result.job.error||result.job.message);assert.equal(result.records[0].backendPort,19188);
    assert(history.some(c=>c.includes('127.0.0.1::18000')));
    assert(!history.some(c=>c.includes('80:80')||c.includes('443:443')));
    assert.equal(archives.length,2);
    const appEntries=await contents(archives[0]), dataEntries=await contents(archives[1]);
    assert(appEntries.has('web/dist/index.html')&&appEntries.has('server/index.js')&&appEntries.has('boot.cjs'));
    assert(!appEntries.has('code.txt')&&!appEntries.has('web/dist/admin.html'));
    assert.equal(dataEntries.get('code.txt').toString(),code);
    assert.equal(dataEntries.get('share/example.txt').toString(),'changed');
    assert(![...dataEntries.keys()].some(f=>/secret|\.git|\.env|id_rsa|trash/.test(f)));
    assert(!JSON.stringify(result).includes(code)&&!history.join('').includes(code));
    await request('deploy/start',{...start,planId:again.id},400);
    console.log('PASS consent, changed manifest, private volume, no server password in API or command, one-use plan');
    busyWeb=false;
    const plain=await request('deploy/inspect',{...params,workspaceId:''});
    assert.equal(plain.facts.dedicated,true);
    await request('deploy/start',{...start,planId:plain.id,mode:'standalone'});
    const standalone = await working();
    assert(standalone.job.installed,standalone.job.error);
    assert(history.some(c=>c.includes('caddy reverse-proxy') && c.includes('--from https://team.test')));
    assert(!history.some(c=>c.includes('cloudflare')));
    console.log('PASS isolated domain, empty project, HTTPS plan');
  }
} finally {
  dns.lookup=origLookup;server.close();sshd.close();await hub.shutdown();
  if (tmp.startsWith(path.join(os.tmpdir(),'workbench-cloud-test-'))) fs.rmSync(tmp,{recursive:true,force:true});
}
