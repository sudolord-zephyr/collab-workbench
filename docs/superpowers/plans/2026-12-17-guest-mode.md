# 访客模式（只读旁观）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
> 本仓库无 git（不执行 commit 步骤）；完成每一步后用对应命令验证。

**Goal:** 为工作台增加独立访客链接 `/guest`：老师提交申请 → 管理员在 exe 管理页审批 → 只读旁观实时进展；访客不入成员在线、不显示在成员端；手动撤销才失效。

**Architecture:** 文件对接式（方案 A）：工作台子进程与管家通过 `<工作台目录>\runtime\guest-{requests,decisions,sessions}.json` 的单写者约定协作；访客令牌为 `g.<rid>.<HMAC>`，鉴权时读决定文件即时生效；只读由服务端显式 GET 白名单 + WS/协同消息过滤强制；前端 `/guest` 路由使用独立会话存储。

**Tech Stack:** Node 24 CommonJS + Express 4 + ws 8 + Yjs（服务端）；React 18 + Vite 5 + TypeScript（前端）；现有测试框架（ESM 端到端脚本）。

**Spec:** `docs/superpowers/specs/2026-12-16-guest-mode-design.md`

## Global Constraints

- 不新增 npm 依赖；不改 `package.json` 依赖区。
- 版本号升 `2.1.0`；打包产物仍为 `dist\工作台.exe`。
- 访客绝不写入成员库（`store`）；不改变成员登录/邀请/在线语义。
- 所有访客文件写入必须原子（tmp+rename）；`version: 1`；单写者：`guest-requests.json`/`guest-sessions.json` 仅子进程写，`guest-decisions.json` 仅管家写。
- 已通过且未撤销的申请/决定永不自动裁剪；待审批 24 小时过期。
- 文案中文；服务端错误统一 `{ok:false, msg}`（只读拒绝另带 `code:'guest-readonly'`）。
- 现有 209+25+11+24+36 项测试必须保持全绿。

## Review Focus

- **访客打开 `接入`/`版本` 或直接调 `/api/net/info`、`/api/git/*`、`/api/share/trash/*`**：期望 403，不能泄露团队口令/成员/历史；`/api/tree` 的 `users` 对访客为空。
- **两名老师同时等待（同 IP NAT）**：status 轮询不能误触 429；apply 限流仍生效。
- **访客在同一浏览器与成员登录共存**：`/guest` 会话使用独立键，不能清掉成员 token；访客被撤销也不能清成员会话。
- **工作台在审批后重启**：已通过访客仍可用（决定文件持久化）；已连接访客被撤销 2 秒内断开。
- **访客在运行中途进入**：能看到进行中的运行与后续输出，而不是空页面。

---

## File Structure (新建/修改一览)

新建：

- `server/gueststore.js` — 访客文件契约 + 令牌派生/校验 + 纯函数（子进程/管家共用）
- `server/guestpolicy.js` — 访客 HTTP GET 白名单 + WS 消息白名单
- `server/guest.js` — 工作台侧访客路由（申请/状态/me）、限流、会话在线状态、连接注册/踢出、撤销/过期轮询
- `web/src/components/GuestApply.tsx` — 访客申请/等待/进入界面
- `web/src/admin/GuestModal.tsx` — 管理页访客弹窗
- `tests/e2e-guest.mjs` — 访客端到端测试（工作台层 + 管家层）

修改：

- `server/auth.js`（访客令牌鉴权 + `requireAuth` 只读守卫 + `verifyWs`）
- `server/index.js`（装配 guest；tree/team 对访客脱敏；shutdown）
- `server/runner.js`（`recent()` 摘要）
- `server/ws.js`（访客连接/消息限制/在线与 presence 排除/快照 `runs`）
- `server/collab.js`（访客只读、只收不发、注册踢出）
- `server/control/hub.js`（`state()` 增加 `guestPending/guestOnline/guestLink`；`guestAdmin()`/`decideGuest()`；局域网 IP）
- `server/control/admin-api.js`（`GET/POST .../guests` 接口）
- `web/src/lib/session.ts`（访客会话/待审批存储、`getSession`/`getToken`/`withAuthQuery`/`request` 适配）
- `web/src/lib/ws.ts`（guest 模式关闭码处理、快照 `runs`）
- `web/src/App.tsx`（`/guest` 分支、访客导航/标识、只读 props、跳过被禁 API）
- `web/src/components/{Editor,RichDoc,Docs,Chat,Kanban,Timer,Paste,Runner,Share,FileTree}.tsx`（`readOnly` 支持）
- `web/src/admin/App.tsx`、`web/src/admin/api.ts`、`web/src/admin/admin.css`（访客按钮/弹窗/角标）
- `web/src/app.css` / 新建 `web/src/guest.css`（访客申请页样式）
- `package.json`（version 2.1.0）
- 文档：`使用说明.md`、`docs\单文件EXE打包与使用.md`、`docs\v2.0.0-验收报告.md`→新增 v2.1 验收说明、`docs\更新说明-v2.1.0.md`

---

### Task 1: 文件契约与纯函数（gueststore / guestpolicy）

**Files:** Create `server/gueststore.js`, `server/guestpolicy.js`; Test: `tests/e2e-guest.mjs`（第一部分：纯函数）

**Interfaces:**
- `gueststore`：
  - `VERSION = 1`
  - `readRequests(runtimeDir): {id,name,note,ip,createdAt}[]`
  - `appendRequest(runtimeDir, {id,name,note,ip,createdAt}, now): void`（超 200 裁最旧已过期/已决；pending 24h 过期标记由 `expirePending(runtimeDir, now)` 处理，返回过期数）
  - `findRequest(runtimeDir, rid): req|null`
  - `readDecisions(runtimeDir): {[rid]: {action,at}}`
  - `writeDecision(runtimeDir, rid, action, now): void`（原子；action ∈ approve/reject/revoke）
  - `readSessions(runtimeDir): {[rid]: {createdAt,lastSeenAt,online}}`
  - `writeSessions(runtimeDir, items): void`
  - `guestToken(secretHex, rid): string` → `g.<rid>.<b64url(HMAC-SHA256(secret,"guest:"+rid))>`
  - `parseGuestToken(token): rid|null`（只做格式/前缀，验签另调 `verifyGuestToken`）
  - `verifyGuestToken(secretHex, token): {ok, rid?, reason?:'malformed'|'bad-signature'}`（timingSafeEqual）
  - `atomicWriteJson(abs, obj): void`
  - `pruneAll(runtimeDir, now): void`（实现 Global Constraints 的保留规则）
- `guestpolicy`：
  - `isGuestHttpAllowed(method, path): boolean`（§9.1 白名单）
  - `isGuestWsAllowed(type): boolean`（`client:hello`,`ping`,`pong`,`run:history`）
  - `GUEST_HTTP_GET` 正则数组（导出供测试/文档）

- [ ] **Step 1: 写失败测试（tests/e2e-guest.mjs 纯函数段）**

```js
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const gs = require('../server/gueststore');
const gp = require('../server/guestpolicy');
// 临时目录 t；写入请求 → readRequests 读回；decision 写入/读回；sessions 读写
// guestToken('ab'.repeat(32), rid) 三段式；verifyGuestToken 成功；篡改签名失败；parse 非法返回 null
// isGuestHttpAllowed('GET','/api/tree') === true；('POST','/api/tree') === false；('GET','/api/git/status') === false
// prune：approved 的 decision 永不被删；revoked >30 天可删；pending >24h 被 expirePending 标记
```
断言名称：`gueststore: 请求读写`、`gueststore: 决定读写`、`gueststore: 会话读写`、`gueststore: 令牌派生与校验`、`gueststore: 审批不被裁剪`、`guestpolicy: HTTP 白名单`、`guestpolicy: WS 白名单`。

- [ ] **Step 2: 运行测试确认失败**

Run: `node tests/e2e-guest.mjs`  
Expected: 因模块不存在/函数缺失而 FAIL。

- [ ] **Step 3: 实现 gueststore.js / guestpolicy.js**

实现要点：
- 读文件缺失/损坏返回默认；损坏文件重命名 `.bad-<ts>`；所有写 `tmp-<pid>-<ts>` + rename。
- `appendRequest` 先读→push→裁剪（保留 approved 相关请求？requests 不记状态，按 decisions 判断：无决定且超 24h 可过期删除；rejected/revoked 且 >30 天删除；approved 永不删）；pending 上限判断由调用方做，`appendRequest` 仅按上述裁剪。
- `writeDecision` 覆盖同 rid；`pruneDecisions`：approve 保留；reject/revoke >30 天且总条目 >500 时删最旧。
- `guestpolicy.isGuestHttpAllowed`：GET/HEAD 且 path 匹配：
  `/^\/api\/tree$/`、`/^\/api\/file$/`、`/^\/api\/material$/`、`/^\/api\/docs$/`、`/^\/api\/docs\/[^/]+\/html$/`、`/^\/api\/share\/(list|info|download)$/`、`/^\/api\/team$/`、`/^\/api\/guest\/me$/`；其余 false。
- 令牌：`b64url(Buffer)`；`verifyGuestToken` 用长度+timingSafeEqual。

- [ ] **Step 4: 运行测试确认通过**

Run: `node tests/e2e-guest.mjs`；Expected: 纯函数段 PASS（HTTP 段暂跳过/后续任务补）。

---

### Task 2: 工作台侧访客 HTTP（申请/状态/me + 鉴权 + 只读守卫）

**Files:** Create `server/guest.js`; Modify `server/auth.js`, `server/index.js`; Test: `tests/e2e-guest.mjs`（HTTP 段，起裸子进程）

**Interfaces:**
- `guest.js`：`module.exports = ({ app, config, auth, audit }) => ({ start(), stop(), kick(rid, reason), registerConn(ws, rid, kind), touch(rid), onlineCount() })`
  - 路由：`POST /api/guest/apply`、`GET /api/guest/status/:rid`、`GET /api/guest/me`（`auth.requireAuth`）
  - `start()` 启动 2s 轮询（撤销踢出、待审批过期）；`stop()` 清理定时器。
- `auth` 新增导出：`guestUser(rid, name)`（`{name:"访客·"+name, color:'#7f8c8d', role:'guest', guest:true, guestId:rid}`）、`verifyGuestToken(token)`。
- `auth.authenticate` / `verifyWs`：`token.startsWith('g.')` 走访客校验；成功 → `{ok:true, via:'guest', user:guestUser, payload:null}`；签名无效 → `{ok:false, reason:'invalid'}`；有签名但决定非 approve → `{ok:false, reason:'guest-revoked'}`。
- `auth.requireAuth`：`req.user.guest && !isGuestHttpAllowed(req.method, req.path)` → 403 `{ok:false, code:'guest-readonly', msg:'访客为只读模式'}`。
- `index.js`：`const guestApi = require('./guest')({ app, config, auth, audit })` 在 `/api` 路由前装配；`/api/tree` 的 `users: req.user.guest ? [] : ...`；`/api/team` 对访客 `{ok:true, users:[]}`；shutdown 调 `guestApi.stop()`；listen 回调调 `guestApi.start()`。

请求/响应：
- `POST /api/guest/apply`：`{name, note}`；`name` 去控制字符后 1–20 字；`note` ≤200 字；限流 5 次/10 分钟/IP（429 带 retryAfter）；pending 上限 30（429/409 中文）；同 IP+name 60 秒内 pending 去重；返回 `{ok:true, requestId}`；`audit.write('guest.apply')`。
- `GET /api/guest/status/:rid`：非法/不存在 404；`{ok:true, status, name?, token?}`；pending/approved/rejected/revoked/expired；approved 时返回 `guestToken(config.SECRET, rid)` 并确保 sessions 条目（新增/更新），首次创建记 `audit.write('guest.approved')`。
- `GET /api/guest/me`：`{ok:true, name, createdAt}`（name 来自 requests 且不含“访客·”前缀）。
- 限流：status 同 rid 120/min、同 IP 240/min；apply 同 IP 5/10min；用 Map + 定时清理（unref）。

- [ ] **Step 1: 在 e2e-guest 加 HTTP 段**

spawn `node server/index.js`（temp `MW_WORKSPACE/MW_SHARE/MW_RUNTIME_DIR/MW_CODE=guest-e2e-code`, `PORT` 临时，如 18640）；等 `/healthz`；断言：
- `GET /guest` 返回 200 且 HTML（SPA fallback）；
- `POST /api/guest/apply {name:'王老师',note:'观摩'}` → 200 + `requestId`；
- 重复 60s 内同 IP+name → 同一 requestId（仅 pending 去重，测试用两次同名）；
- 非法 name/超长/超 5 次 → 400/429；
- `GET /api/guest/status/:rid` → pending；
- 用 `gs.writeDecision(runtimeDir, rid, 'approve', Date.now())`（模拟管家）→ status 返回 approved + token；
- 访客 token 访问 `/api/guest/me` 200；`/api/tree` 200 且 `users.length===0`；`/api/file`/`/api/docs`/`/api/share/list` 200；
- 访客写：`POST /api/file`、`POST /api/folder`、`POST /api/docs`、`POST /api/docs/:id/snapshot`、`POST /api/share/mkdir`、`POST /api/git/init` → 全部 403 且 `code==='guest-readonly'`；
- 访客隐藏 GET：`/api/git/status`、`/api/net/info`、`/api/share/trash/list` → 403；
- 伪造：`g.` + 错签名 → 401；未批准 rid 的令牌（自行用 `gs.guestToken` 生成）→ 401 `code:'guest-revoked'`；
- 成员 token 仍能正常 `POST /api/file`（回归）。

- [ ] **Step 2: 运行确认失败**（`node tests/e2e-guest.mjs`），Expected: HTTP 段 FAIL/缺路由。
- [ ] **Step 3: 实现 `guest.js` + `auth.js` 改动 + `index.js` 装配**（含 `/api/tree`、`/api/team` 脱敏）。
- [ ] **Step 4: 运行测试通过**（`node tests/e2e-guest.mjs`），Expected: 全部 PASS。
- [ ] **Step 5: 回归** `node tests/e2e.mjs`（或先跑 check）。

---

### Task 3: 业务 WS / 协同 WS 只读 + 在线排除 + 运行快照

**Files:** Modify `server/ws.js`, `server/collab.js`, `server/runner.js`, `server/index.js`（把 `guest` 传入）；Test: `tests/e2e-guest.mjs`（WS 段）

**Interfaces:**
- `runner.recent(): {id,rel,nick,done,startedAt,code,timedOut,killed}[]`（sessions Map 顺序，最多 50）；`finish()` 保存 `s.code`。
- `ws.js` 额外参数 `guest`；连接时：`user.guest` → `peer.guest=true`，`guest.registerConn(ws, rid, 'biz')`；snapshot 对访客：`users: []` + `runs: runner.recent()`；连接/断开更新 `guest` 在线状态；`guest` 的 `client:hello` 不广播 presence。
- `onlineInfo()` 跳过 `p.guest`；`broadcast()` 若 `msg.t==='presence'` 跳过访客目标；`broadcastPresence` 同理。
- WS 消息守卫：`me.guest && !isGuestWsAllowed(msg.t)` → `send(ws,'guest:denied',{type:msg.t})` 并忽略。
- `collab.js` 额外参数 `guest`：`authRes.user.guest` → `ws._guest=true`、`guest.registerConn(ws, rid, 'collab')`；`u`/`a` 分支前 `if (ws._guest) return`（`init` 仍处理，`peers` 只含成员 awareness）；`peer-left` 照常。
- WS 鉴权失败 `reason === 'guest-revoked'` → close(4002,'guest-revoked')（两处 reasonMap 增加）。

- [ ] **Step 1: 写 WS 测试（用 ws 包）**

- 成员登录拿 token；访客批准拿 guest token；
- 访客连 `/ws?token=g...`：收到 snapshot 且 `users` 为 `[]`、`me.role==='guest'`、`runs` 为数组；
- 发 `{t:'chat:send',payload:{text:'x'}}` → 收到 `guest:denied`，成员端不新增 chat；
- 发 `{t:'run:exec',payload:{rel:'code/x.py'}}` → `guest:denied`，无进程启动；
- 发 `{t:'run:history',payload:{id:'nope'}}` → 收到 `run:history`（允许）；
- 成员 WS 连接后，访客端收不到 `presence`（监听 1.5s 无 presence 帧），成员端 presence 的 users 不含访客；
- 访客连 `/collab?room=code/a.md&token=g...`：init 收到 state/peers；发送 `{t:'u', u:<某 Yjs 更新>}` 后，成员端/磁盘文件不变（1s 后读取文件内容仍原样）；
- 协同房间内成员发送更新，访客收到 `u`；
- 运行中途进入：成员 `run:exec` 一个慢脚本（或先启动后立即让访客连接），访客 snapshot `runs` 含该 id，随后能收到 `run:out`（可用简单 `python -c "import time;print('a');time.sleep(2);print('b')"` 但 runner 只允许 code/*.py；在临时 workspace 写入 `code/slow.py`）；验收：访客通过 `run:history` 拿到已有输出。
- 撤销：`writeDecision(rid,'revoke')` → ≤2.5s 访客 WS 关闭码 4003 且 reason 含 `guest-revoked`；访客 HTTP 变为 401。
- 成员连接/在线行为不变（`/api/team` 的成员 online 仍正常）。

- [ ] **Step 2: 运行确认失败**；**Step 3: 实现**；**Step 4: 运行通过**。

---

### Task 4: 管家侧管理接口与状态（`guestAdmin` / `decideGuest` / guestLink）

**Files:** Modify `server/control/hub.js`, `server/control/admin-api.js`; Test: `tests/e2e-guest.mjs`（管家段）

**Interfaces:**
- `hub.guestAdmin(id)` → `{ok:true, guestLink, running, pending:[{id,name,note,ip,createdAt}], approved:[{id,name,ip,createdAt,decidedAt,online,lastSeenAt}], decided:[{id,name,note,ip,createdAt,action,at}]}`；按 `decisions` 合并；`pending` 为无决定且未过期；`approved` 为 decision approve 且 session 可选（`online` 取 sessions[rid].online）；`decided` 最近 20 条（reject/revoke）。
- `hub.decideGuest(id, rid, action)` → `{ok:true, action, rid}`；校验：ws 存在；rid 存在于 requests；`approve`：无决定；`reject`：无决定；`revoke`：决定为 approve；否则 `HubError(409/400, 中文)`；写 decisions（原子，管家唯一写者）；console.log。
- `hub.guestLinkFor(ws, rt)`：仅 `running` 时：`publicUrl` 优先（`rt.publicUrl||ws.publicUrl`）；否则 `http://<lanIpv4>:<ws.port>/guest`；无 port 返回 ''。`lanIpv4()` 用 `os.networkInterfaces`，优先 192.168/10/172.16-31，排除 internal/127。
- `hub.state().active/archived` 每项新增 `guestPending`、`guestOnline`、`guestLink`（读 ws.dir/runtime 文件计算；缺失 0/''）。
- `admin-api`：`GET /workspaces/:id/guests` → `hub.guestAdmin(id)`；`POST /workspaces/:id/guests/decision` `{requestId, action}` → `hub.decideGuest`；都走 `requireAdmin`；错误映射 `HubError.status`。

- [ ] **Step 1: 写管家段测试**（spawn supervisor，创建 lan 工作台；管理员 cookie；读取 state 含新字段；`GET guests` 初始；`POST decision` approve；不存在的 id/rid/非法 action → 4xx；未登录 401；`guestLink` 运行中形如 `http://<lan>:<port>/guest`；停止后 `guestAdmin` 仍可读、可撤销）。
- [ ] **Step 2: 运行失败**；**Step 3: 实现**；**Step 4: 通过**。
- [ ] **Step 5: 回归** `node tests/e2e-control.mjs`（state 字段新增不应破坏既有断言）。

---

### Task 5: 前端访客入口与会话（session.ts / GuestApply / App 分支）

**Files:** Modify `web/src/lib/session.ts`, `web/src/lib/ws.ts`, `web/src/App.tsx`; Create `web/src/components/GuestApply.tsx`, `web/src/guest.css`

**Interfaces:**
- `session.ts`：
  - `K_GUEST_SESSION='mw_guest_session'`, `K_GUEST_PENDING='mw_guest_pending'`
  - `isGuestPath(): boolean`（`/^\/guest(\/|$)/.test(location.pathname)`）
  - `interface GuestSession {token:string; rid:string; name:string; createdAt:number}`
  - `getGuestSession(): GuestSession|null`；`setGuestSession(...)`；`clearGuestSession()`
  - `interface GuestPending {rid:string; name:string; note:string; createdAt:number}`
  - `getGuestPending()` / `setGuestPending()` / `clearGuestPending()`
  - `getSession()`：`isGuestPath()` 且存在访客会话 → 返回 `{mode:'token', token, user:{name:"访客·"+name,color:'#7f8c8d',role:'guest'}, expiresAt:0, code:''}`；否则原逻辑。
  - `getToken()` / `isTokenMode()` 使用 effective session。
  - `request()`：`const guest = isGuestPath() && getGuestSession();`；401 时若 guest → `clearGuestSession()` + emit `MW_SESSION_EXPIRED` detail `{reason: guestCode}`（body code `guest-revoked` → 'guest-revoked'，否则 'guest'）；不得 `clearSession()`；否则原逻辑。
- `App.tsx`：`/guest` 时跳过成员 boot；`GuestApply` 负责申请/等待/进入；guest 模式：
  - 用户对象 `{name:"访客·"+name,color:'#7f8c8d',role:'guest',guest:true,guestName:name}`
  - 导航仅 `editor,docs,run,chat,kanban,timer,paste,share`
  - 顶栏只显示「访客（只读）· 称呼」+ 退出，不显示在线成员/工作台列表
  - 跳过 `/api/net/info` 与 `/api/git/status` 轮询；不渲染 Git/Network/Members/Audit
  - 透传 `readOnly` 给组件；断线文案改为只读版本
- `GuestApply.tsx`：
  - 读取 `getGuestPending()`：有则 `GET /api/guest/status/:rid`（`auth:false`）→ approved 显示「管理员已通过，点击进入」；pending 显示等待并 2.5s 轮询；rejected/revoked/expired 显示提示并允许重新申请（清 pending）
  - 提交 `POST /api/guest/apply` → 存 pending → 等待轮询 → approved 自动进入
  - 进入：`setGuestSession({token,rid,name,createdAt})` 后回调 `onEnter`
  - 表单中文、移动端可用；不显示成员登录/口令
- `ws.ts`：`handleClose` 4001/4002/4003 若 `isGuestPath() && getGuestSession()` → `clearGuestSession()` + `sessionExpired/expireReason`，绝不 `clearSession()`；snapshot 若 `p.runs` 数组：映射为 `RunSession[]`（running=!done，startedAt 用数值或 Date.now()），并 `this.send('run:history',{id})` 回填；`normRole` 可保留（guest→member 不影响 App guest 分支）。
- `guest.css`：申请页居中卡片、输入、等待态、提示、只读说明；引用到 GuestApply（或 app.css）。

- [ ] **Step 1: 实现 session.ts 访客存储与 401 分支**（tsc 校验）
- [ ] **Step 2: 实现 GuestApply + App 分支 + ws.ts 适配**（tsc 校验）
- [ ] **Step 3: `cd web && node_modules\.bin\tsc -p tsconfig.json --noEmit` 通过**
- [ ] **Step 4: `npm run build` 通过**（记录 chunk 体积；`/guest` 不新增首屏大包）

---

### Task 6: 只读组件适配

**Files:** Modify `web/src/components/Editor.tsx`, `RichDoc.tsx`, `Docs.tsx`, `Chat.tsx`, `Kanban.tsx`, `Timer.tsx`, `Paste.tsx`, `Runner.tsx`, `Share.tsx`, `FileTree.tsx`; `web/src/App.tsx` 传参

**Interfaces:** 每个组件新增可选 `readOnly?: boolean`（默认 false）；`Docs`/`RichDoc` 也接收 `readOnly` 并传给内部；`FileTree` 新增 `readOnly`。

行为表（按设计 §10.2）：
- Editor：Monaco `readOnly: true`；隐藏保存/运行；`CollabConn` 不发送本地更新（服务端已丢弃兜底）。实现：Monaco `options.readOnly`；若编辑器使用 `onDidChangeModelContent` 转发 Yjs，readOnly 时不绑定或断开 binding。
- FileTree：`readOnly` 时隐藏新建文件/文件夹表单（仍可展开/选中/下载只读组）。
- RichDoc：`editable:false`；隐藏工具栏、导出；不启动 snapshot 保存；不发送本地 Yjs 更新（Tiptap collaboration 只读不会产生）。
- Docs：`readOnly` 隐藏新建/导入/改名/删除/导出，只可打开/返回。
- Chat：隐藏输入框与发送；仍渲染消息。
- Kanban：隐藏添加/删除；禁用拖动与移动按钮。
- Timer：隐藏设置/清空。
- Paste：隐藏输入/清空。
- Runner：隐藏运行/终止按钮/打开文件按钮? 保留输出与历史；只读提示。
- Share：隐藏上传/新建目录/重命名/删除/恢复/清空；保留下载与展开。
- App：`readOnly={guestMode}` 全部传入；`EmptyHint` 访客文案；不渲染 git 徽标。

- [ ] **Step 1: 逐组件加 readOnly（先 Editor/FileTree/Chat/Runner，后 Docs/RichDoc/Share/Kanban/Timer/Paste）**
- [ ] **Step 2: tsc + build 通过**
- [ ] **Step 3: 无头浏览器手工联调**（见 Task 7）

---

### Task 7: 浏览器联调 + 全量回归

**Files:** 无（验证）；可能修 bug；新增 `tests/e2e-guest.mjs` 完整版

- [ ] **Step 1: 全量回旧**
  `npm run check`；`node tests/e2e.mjs`（209）；`node tests/e2e-control.mjs`（25）；`node tests/e2e-migrate.mjs`（11）；`node tests/e2e-hardening.mjs`（24）；`node tests/e2e-workbench.mjs`（36）；`node tests/e2e-guest.mjs`（新增）。
- [ ] **Step 2: CDP 无头浏览器联调**（临时 workspace + 手工 `writeDecision` 或起 supervisor）：
  - 打开 `/guest` → 表单可见、无成员口令框；提交 → 等待页；
  - 写决定 approve → 自动进入；导航只有 8 项；顶栏显示「访客（只读）」；无「队员/审计/版本/接入」；
  - 打开文件/文档只读；聊天无输入框；共享文件无上传；运行无运行按钮；看板无添加；
  - 成员端在线列表不含访客；
  - 撤销 → 访客页面回到申请/提示；成员端不受影响；
  - 页面无未捕获 JS 异常。
- [ ] **Step 3: 修复发现的问题并重跑直至全绿。**

---

### Task 8: 版本、文档、打包与安装验收

**Files:** `package.json`、`使用说明.md`、`docs\单文件EXE打包与使用.md`、`docs\v2.0.0-验收报告.md`（或新增 `docs\v2.1.0-访客模式验收报告.md`）、`docs\更新说明-v2.1.0.md`、重新打包

- [ ] **Step 1: `package.json` version → `2.1.0`；核对 web/dist 最新；`npm run build:web`**
- [ ] **Step 2: `node tools/pack/build.mjs`**（记录新体积/sha256）；`node tests\e2e-guest.mjs` 通过。
- [ ] **Step 3: 打包二进制冒烟**：`MW_ROLE=child` 起 exe，走「申请→写决定（或起管家）→访客进入→只读→撤销」；另测管家模式默认布局不被破坏。
- [ ] **Step 4: 覆盖安装到 `D:\Projects\工作台`**（保留 `数据\`、`工作区\`）；旧安装 `D:\Mathmodel\应用\数模工作台v1.exe` 不动。
- [ ] **Step 5: 更新文档**：使用说明（导航/访客链接/管理页访客弹窗/升级说明/FAQ）；EXE 文档（体积、哈希、访客文件、打包说明）；新增 v2.1.0 验收报告（测试输出、CDP、打包冒烟、已知限制）；更新说明-v2.1.0。
- [ ] **Step 6: 最终全量回归并报告**（贴真实命令输出摘要）。

---

## 自检记录

- **Spec coverage**：§5 可见范围→T6/T5；§6 文件契约→T1；§7 链接/流程→T2/T5；§8 身份→T1/T2；§9 只读→T2/T3；§10 前端→T5/T6；§11 管理页→T4；§12 审计→T2；§13 安全→T2/T4；§14 兼容→T8 回归；§15 测试→T2/T3/T4/T7；§16 待确认项→已定（版本隐藏、浏览器本地恢复、多访客）。
- **类型/命名一致性**：`guestToken/verifyGuestToken`、`registerConn/kick/touch`、`guestAdmin/decideGuest/guestLinkFor`、`isGuestHttpAllowed/isGuestWsAllowed`、`readOnly` props 全文统一。
- **未决项**：无；实现中的具体样式/轮询细节由实现者决定。

---

*计划由 `writing-plans` 生成（2026-12-17）。*
