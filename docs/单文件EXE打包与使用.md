# 工作台 v2.4.1 · 单文件 EXE 打包与使用

产物：`工作台.exe`（Windows x64，约 168 MB）

建议安装位置：`D:\Projects\工作台\工作台.exe`；
管家数据 `D:\Projects\工作台\数据\`，工作台根目录 `D:\Projects\工作台\工作区`，归档 `D:\Projects\工作台\归档`。
（不强制安装位置：放桌面/U 盘也可，但 exe 所在目录要可写，且建议不要指向被其他程序占用的目录。）

- 内置 Node.js 24 运行时、Express/WS 服务端、`web/dist` 前端（含工作台管理页）与 `cloudflared.exe`；
- 目标机**不需要安装 Node.js / npm**；要使用「更多 → 版本管理」页的图形化 Git 需另装 Git for Windows；
- 版本信息：产品名「工作台」、文件版本 2.4.1.0（由 `package.json.version` 自动写入）；多尺寸 ICO 图标（16~256）；
- v2.0.0 起与「数学建模」解耦：通用文本协同（多级目录、常见文本类型）+ 富文本文档（Tiptap + Yjs，docx 导入/导出）。
- v2.1.0 起新增**访客模式**：独立 `/guest` 访客链接、管理页审批/撤销、只读旁观；访客文件在 `runtime\guest-*.json`。
- v2.1.1 起：管理页新增「**配置服务器**」页（全局默认参数保存在 `数据\control\settings.json`、可修改管理口令）；`materials/`、`paper/` 文本可在编辑器中只读打开；工作台页面右上角不再显示「工作台列表」。
- v2.2.0 起：「配置服务器」页改名「**设置**」并新增**云服务器与同步**（本机公网地址直连、内置 SSH 双向同步、冲突策略、状态/日志）；云服务器部署见 `docs\云服务器部署与同步.md`。

- v2.3.0 支持多标签编辑、底部运行记录、侧边聊天、工作台列表筛选与单次删除确认。
- v2.4.0 新增极光轨道主题，v2.4.1 为聊天侧栏加入无缝循环星环。与旧版共存时先等待所有编辑、运行和同步结束，在控制台按 Ctrl+C 退出旧版，再打开同目录的 `工作台-v2.4.1.exe`。

> exe 是**工作台管家**：启动后先打开管理页，在网页里创建多个工作台（每个工作台独立进程、独立端口、独立公网隧道、独立数据目录）。

---

## 1. 首次启动

1. 双击 `D:\Projects\工作台\工作台.exe`（或自定义位置的 exe）。
   若要换机器：把 exe 放到**可写目录**（桌面、U 盘、`D:\Projects\工作台\`；不要放 `C:\Program Files`）。
2. 双击运行，控制台会打印并自动打开管理页 `http://127.0.0.1:8080/`（被占用则顺延 8081~8099）。
3. 用**管理口令**登录管理页：
   - 首次启动随机生成，保存在 exe 同级 `数据\control\admin-code.txt`，控制台也会打印；
   - 该口令只用于管理页；各工作台的登录口令是另一套（创建时设置）。
4. 管理页右上角显示工作台根目录（默认 `D:\Projects\工作台\工作区`）、剩余空间；`打开根目录` 可直接在资源管理器打开。
5. **关闭控制台窗口 = 停止管家与所有工作台**。

### 数据目录（exe 同级 `数据\`，默认 `D:\Projects\工作台\数据\`）

```
数据\
  control\
    admin-code.txt       管理口令
    control-secret.json  管理页会话签名密钥
    workspaces.json      工作台注册表
    bin\cloudflared.exe  隧道客户端（首次公网时从 exe 内原子释放，约 53MB）
    hub.lock             单实例锁（记录管家 PID/端口；异常退出后自动判陈旧并接替）
    run\pids.json        运行中的子进程/隧道（异常退出后自愈清理）
```

工作台数据不在 `数据\`，而在 `D:\Projects\工作台\工作区\<工作台名称>\`（见第 3 节）。

## 2. 管理页操作

工作台列表可以按名称搜索、按运行状态筛选。点行末的「…」可以重命名、查看日志、复制目录路径、切换模式、停止或归档。

| 操作 | 说明 |
|---|---|
| 新建工作台 | 填名称（= 文件夹名，支持中文/空格；重名或目录已存在会拒绝）、模式（默认**公网**）、登录口令；创建时自动建目录（`code/ docs/ materials/`）→ 分配端口 → （公网）建隧道 → 启动服务。公网隧道就绪检查放到后台，创建请求不再干等 20 秒 |
| 进入 | 打开该工作台页面（本机地址；队友用公网地址或局域网地址） |
| 启动 / 停止 | 使用快速隧道时，重启后要重新复制邀请。停止时同时关闭工作台进程和对应隧道 |
| 切到公网 / 切到局域网 | 切换会重启运行中的工作台。局域网模式下队友需在同一局域网访问 |
| 邀请 | 复制当前访问地址和登录口令。局域网模式使用主机的局域网地址。只复制地址时点地址文字 |
| 改名 | 停止 → 文件夹同步改名 → 重新启动（公网地址会变） |
| 日志 | 查看服务端 `server.log` / 隧道 `cloudflared.log` |
| 归档 | 停服 → 文件夹名加 `_归档` → 压缩到 `D:\Projects\工作台\归档\<名称>_归档_<时间>.zip` → 校验 zip（含 code.txt/workspace）通过后**删除原文件夹**（只留 zip）；压缩在后台异步执行，不会卡住管理页 |
| 纳管已有文件夹 | 扫描根目录下已有但注册表里没有的工作台文件夹（含 `workspace.json` 且带 `workspace` 子目录）并加入列表，不移动/删除文件；用于 `数据\` 丢失或换机拷贝后的恢复 |
| 材料型工作台 | 勾选后落到 `D:\Projects\工作台\材料\<名称>\`，自动建 `workspace\materials`，可在创建时上传赛题/参考资料 |
| 访客 | 运行中点所在行「访客」，已停止时点「… → 访客管理」。可以复制访客链接（**仅运行中**可复制）、审批/拒绝、查看在线与最近活动、撤销；停机时仍可先审批。访客只读，且不进成员在线列表 |
| 设置 | 分为云同步、公网访问、服务器信息、全局默认参数、管理口令。公网地址和默认参数对新建或重启的工作台生效 |

**公网模式** 配置了「公网访问 → 本机公网地址」时使用直连地址，留空时使用 Cloudflare 隧道。两种工作台模式均监听 `0.0.0.0`。

## 3. 工作台目录（根目录默认 `D:\Projects\工作台\工作区`）

```
D:\Projects\工作台\工作区\<工作台名称>\
  workspace\            团队数据
    code\               可写：任意子目录的文本文件（协同编辑；Git 默认纳入）
    docs\               可写：富文本文档（manifest.json + <id>.ydoc + <id>.html）
    materials\          只读：材料/赛题/参考资料
    data\ output\ refs\ trash\
  share\                共享文件库（.mw-uploads / .trash）
  runtime\              secret.json / guest-requests.json / guest-decisions.json / guest-sessions.json / audit-*.jsonl / server.log / cloudflared.log / public-url.txt
  code.txt              该工作台的登录口令（可手改，重启生效）
  workspace.json        元数据快照（名称/创建时间/版本/类型）
```

- 端口池：子进程 `18000~18999`，注册表记录每个工作台的端口，冲突自动顺延；
- 管家只监听 `127.0.0.1`，不对局域网/公网暴露；工作台页面通过各自端口访问；
- 工作台重启会**优先沿用原端口**（队友收藏的地址不变，端口被占才顺延）；
- 同一时间只允许一个管家（`数据\control\hub.lock`）；重复双击 exe 只会打开已有管理页，不会产生第二套注册表；
- 工作台页面右上角不再显示「工作台列表」按钮；需要回管理页时直接打开管理页地址（默认 `http://127.0.0.1:8080/`）。

## 4. 旧数据迁移（一次性）

首次运行新版时，如果 `数据\workspace` / `数据\share` / `数据\runtime` / `数据\code.txt` 还在，会自动：

1. 建 `<root>\默认工作台\`；
2. 把上述目录**移动**进去（同盘秒级；失败则不动原数据并提示）；
3. 注册为「默认工作台」（模式局域网，口令沿用旧 `code.txt`）。

之后在管理页点「启动」即可继续用，旧成员/文件/口令都不丢。
**从旧版 `数模工作台v1.exe` 升级不会自动搬移旧安装目录**：把旧工作台文件夹拷到 `D:\Projects\工作台\工作区\` 后用「纳管已有文件夹」即可（`workspace/paper` 仍只读兼容）。

## 5. 命令行参数

| 参数 | 说明 |
|---|---|
| `--control-port 8080` | 管理页端口（默认 8080，仅本机） |
| `--root D:\Projects\工作台\工作区` | 工作台根目录（默认 `D:\Projects\工作台\工作区`） |
| `--data <目录>` | 管家数据目录（默认 exe 同级 `数据\`） |
| `--archive-dir <目录>` | 归档 zip 目录（默认 `D:\Projects\工作台\归档`） |
| `--no-open` | 不自动打开浏览器 |
| `--help` | 帮助 |

示例：

```powershell
.\工作台.exe --root D:\Projects\工作台\工作区 --control-port 8090
.\工作台.exe --data D:\mw-data --no-open
```

> 旧参数 `--port` / `--public` / `--lan` / `--reset-code` 已不再使用（工作台各自决定模式，端口由管家分配）。

## 6. 打包方法（维护者）

```powershell
Set-Location -LiteralPath D:\Projects\collab-workbench
npm run build:web          # 构建 web/dist（index.html + admin.html 两个入口）
npm run build:exe          # pkg 打包 + 写图标/版本信息
```

- 入口：`tools\pack\launcher.js`
  - 普通启动 → `server/control/supervisor.js`（管家）
  - `--internal-server` 或 `MW_ROLE=child` → `server/index.js`（单个工作台子进程）
- pkg：`@yao-pkg/pkg`，target `node24-win-x64`，**不使用 `--compress`**：压缩快照首次读资源要解压到 `%USERPROFILE%\.cache\pkg`，受限环境会 `EPERM` 导致静态资源请求挂起；不压缩直接从 exe 读，体积约 163.6MB 但任何机器秒开。
- `pkg.assets` 必须包含：`web/dist/**/*`、`node_modules/lib0/dist/**`、`node_modules/yjs/dist/**`、`node_modules/isomorphic.js/**`、`tools/bin/cloudflared.exe`（不收 `*.map`/`*.ts`）。
- 静态资源由 `server/control/webgzip.js` 即时 gzip（只压 JS/CSS/SVG/JSON，按 mtime 缓存）；`/assets/*` 带哈希的文件返回 `Cache-Control: immutable`。
- 图标/版本信息由 `tools\pack\apply-icon.mjs`（resedit）写入，版本号读 `package.json.version`；图标由 `tools\pack\make-icon.py` 生成。
- `build.mjs` 会检查 `web/src` 是否比 `web/dist` 新：前端改完忘了 `npm run build:web` 时**直接拒绝打包**。
- v2.0.0 新增依赖 `html-to-docx`（服务端 docx 导出）、`sanitize-html`（HTML 白名单清洗）、`mammoth`（浏览器端 docx 导入，打进懒加载 `docs` chunk）；pkg 会自动打包含 `jszip`/`xmlbuilder2` 等间接依赖。

## 7. 端口 / 防火墙

- 管理页 8080：仅本机，无需防火墙放行；
- 工作台 18000~18999：局域网队友访问时需要放行（首次弹窗选「允许」即可）；
- 公网模式只依赖出站 443 到 `api.trycloudflare.com`，不需要入站端口映射。

## 8. 已知限制

- 未做代码签名：SmartScreen 提示「更多信息 → 仍要运行」；部分杀软可能误报（pkg 打包常见）。
- Cloudflare 快速隧道：地址每次启动变化、有限速、不承诺 SLA；同时在线工作台建议 ≤3 个，否则可能被限流。长期固定地址请用 `公网启动.cmd` 的 frp 模式。
- 归档目录默认 `D:\Projects\工作台\归档`：不可用/空间不足会拒绝归档（先保留原数据）。
- 图形化 Git 需要目标机安装 Git for Windows。
- 富文本文档的 docx 导入在**浏览器端**解析（mammoth），复杂 Word 版式会简化；导出在**服务端**生成（html-to-docx），表格/图片/标题可保留，页眉页脚等高级版式不保证。
- 文档正文以 Yjs `.ydoc` 为权威；HTML 快照用于预览/导出/抢救，二者由客户端自动保存（500ms 防抖）。
- 关闭管家窗口会停止所有工作台。先确认队员已保存、完成同步，并等待正在运行的任务结束。
- 访客只读范围：编辑器、文档、运行输出、聊天、看板、计时、剪贴板、共享文件下载；Git/接入/队员/审计/管理页对访客不可见。访客只有管理页手动撤销才失效。
- 公网模式下访客链接随每次启动变化（publicUrl 会变），请在运行中复制；工作台未运行时不显示可复制链接。

## 9. 复现与校验

```powershell
Set-Location -LiteralPath D:\Projects\collab-workbench
node tools\pack\build.mjs            # 等价 npm run build:exe
Get-FileHash dist\工作台.exe -Algorithm SHA256
```

本次 Windows 构建的校验值见 [v2.4.1 更新说明](更新说明-v2.4.1.md)。

v2.2.0 历史构建产物：**171,791,146 字节（163.8 MB）**，sha256 `1AEE7DBCE8B49F791E5D5D5A5FE94B258FAF4FE52661FE0A2B53113BDB2C5CE6`（v2.2.0 最终产物哈希）。

## 10. 排错

| 现象 | 处理 |
|---|---|
| 管理页打不开 | 看控制台端口提示；8080 被占会自动换 8081，按控制台打印的地址打开 |
| 新建公网工作台一直转圈 | 检查能否访问 `api.trycloudflare.com:443`；失败会自动回退局域网并提示 |
| 工作台启动后页面 404 | 重新 `npm run build:web` 后重新打包（缺 admin.html/静态资源） |
| 文档导出失败 | 看工作台日志 `runtime\server.log` 中 `[docs] export fail`；确认文档不是空、图片内嵌不超过 10MB |
| 管理页没有访客链接 | 工作台未运行时只显示提示；启动后再打开「访客」复制（公网模式地址每次启动变化） |
| 访客审批后仍进不去 | 让老师刷新/重开同一 `/guest` 链接；若显示已拒绝/已撤销，需重新申请 |
| 访客撤销后仍在线 | 撤销后 2 秒内服务端会断开其连接；检查是否连到了另一个工作台/旧地址 |
| 导入 docx 报错 | 用 Word 另存为 `.docx`（不要 `.doc`）；超大图片会提示超限 |
| 归档失败「压缩包校验失败」 | 保留原文件夹，检查磁盘空间/杀软；可手工压缩后删除 |
| 改名提示文件夹被占用 | 关闭资源管理器/编辑器里打开的该目录文件后重试 |
| 双击 exe 没反应/只弹管理页 | 已有管家在运行（单实例锁）；要彻底重启请先关掉原控制台窗口，或结束 `工作台.exe` 进程 |
| 管理页提示「与管理服务断开」 | 管家进程已退出或端口被占；看控制台报错，重启 exe 即可（工作台数据不会丢） |
| 旧数据没迁移 | `默认工作台` 已存在时不会覆盖；手工合并或换目录名 |
