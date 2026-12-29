# 工作台 · Collab Workbench

> 面向 3~8 人小团队的通用多人实时协作工作台：**代码 + 富文本文档**实时协同、共享运行输出、聊天/看板/计时/剪贴板、共享文件库、图形化 Git，以及 **只读访客模式**；管理页「设置」可配置服务器与云同步，只读目录文本也能在编辑器里只读查看。自托管、局域网/公网/云服务器都可用，支持打包成 Windows 单文件 exe。

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-blue.svg)](LICENSE)

**English (short):** Collab Workbench is a self-hosted, real-time collaboration workspace for small teams. It combines code/text co-editing (Monaco + Yjs), rich-text documents (Tiptap + Yjs, `.docx` import/export), shared script execution, chat/kanban/timer/pasteboard, a resumable shared file library, a graphical Git panel, and a read-only guest mode for observers (e.g. teachers). It runs over LAN or a public Cloudflare tunnel and can be packaged as a single Windows executable.

---

**想让队友在你关机后继续协作？** 从「设置 → 配置服务器」开始，按[服务器部署指南](docs/服务器部署指南.md)把一个项目部署到自己的域名下。[下载 9 页 PDF](https://github.com/sudolord-zephyr/collab-workbench/releases/download/v2.8.3/Server-Deployment.zh-CN.pdf)

## 功能特性

- **v2.8.5 多人彩色光标** 打开同一份代码即可看到队友的彩色光标、昵称与选区。隐身成员仍可查看队友的光标。[下载 Windows 版](https://github.com/sudolord-zephyr/collab-workbench/releases/latest) · [更新说明](docs/更新说明-v2.8.5.md)
- **v2.8.4 隐身登录** 成员登录时可隐藏在线状态，仍能正常收发消息、编辑和保存。[更新说明](docs/更新说明-v2.8.4.md)
- **v2.8.3 公网切换** 切换前会验证临时隧道。Cloudflare 返回 HTTP 429 时保留局域网连接，倒计时结束后可手动重试。[更新说明](docs/更新说明-v2.8.3.md)
- **v2.8.2 归档文件夹** 在「设置 → 归档文件夹」浏览管理主机上的目录，或粘贴完整路径。保存后下次归档生效，原有压缩包留在原处。详见[更新说明](docs/更新说明-v2.8.2.md)。
- **v2.8.1 Fluids** 流体主题使用 Pavel Dobryakov 的 WebGL Fluid Simulation 及 rocksdanister 的 Lively 适配版。移动鼠标即可搅动彩色光带。详见[更新说明](docs/更新说明-v2.8.1.md)和[第三方 MIT 授权](web/public/licenses/Fluids.txt)。
- **v2.8.0 流体** 深色背景上，粉紫和橙红的光带会随指针翻卷。长按画面聚光，松手后向外扩散。也可以用画笔按钮切换到星环。详见[更新说明](docs/更新说明-v2.8.0.md)。
- **v2.7.2 融墨** 朱砂、米白与浓墨在同一片墨流里交织，鼠标划过时颜色随涡旋混合。详见[更新说明](docs/更新说明-v2.7.2.md)。
- **v2.7.1 漩墨** 画面里只保留流动的墨。移动鼠标带动两侧回流，按住拖动可以加深漩涡，松手后余波逐渐消散。详见[更新说明](docs/更新说明-v2.7.1.md)。
- **v2.7.0 实时流墨** 登录页、管理页横幅和聊天栏里的墨流可以拖动。按住聚墨，松开泼墨。支持手势和按键，缺少实时渲染能力时可播放内置循环视频。详见[更新说明](docs/更新说明-v2.7.0.md)。
- **v2.6.0 墨金流光** 默认使用水墨山海画面，右上角画笔可切换至星环。按钮和日轮会响应点击、触摸及键盘操作。详见[更新说明](docs/更新说明-v2.6.0.md)。
- **v2.5.0 配置服务器** 通过管理页「设置 → 配置服务器」把一个工作台和所选文件部署到自有域名下的 Linux 云服务器。运行环境检测、安装确认、域名检查和限制见[云端安装向导](docs/云端安装向导.md)。

- **v2.4.1 聊天背景** 侧栏播放 8 秒星环循环动画，在关闭动效或系统使用减少动态效果时显示静态图。详见[更新说明](docs/更新说明-v2.4.1.md)。

- **v2.4.0 极光轨道** 以 Canvas 绘制星环山谷，使用 Web Animations 和 CSS 实现按压、回弹和流光轨迹。右上角的星光按钮控制动效，并尊重系统的减少动态效果设置。详见[更新说明](docs/更新说明-v2.4.0.md)。

- **v2.3.0 工作区** 支持多标签、底部运行输出与历史、可收起的团队聊天和专注模式。管理页可搜索、按运行状态筛选。切换步骤和云同步接口变化见[更新说明](docs/更新说明-v2.3.0.md)。

- **实时代码 / 文本协同**：`code/` 下多级目录，Markdown、纯文本、Python、MATLAB、LaTeX、JSON、CSV、YAML、HTML、JS/TS、Java、C/C++、Go、Rust、SQL 等常见文本；Monaco 高亮、Python/MATLAB 一键运行、Markdown 预览。
- **富文本文档**：Tiptap + Yjs，像 Word 一样编辑标题/加粗/斜体/下划线/高亮/列表/任务清单/表格/图片/链接/对齐/代码块；支持 **导入 .docx**（浏览器端 mammoth）与 **导出 .docx**（服务端 html-to-docx）；正文以 Yjs 状态为权威，自动保存 HTML 快照。
- **访客模式（只读旁观）**：独立访客链接 `/guest` → 访客填称呼/来意申请 → 管理员在 exe 管理页「访客」弹窗通过 → 只读查看（编辑器/文档/运行/聊天/看板/计时/剪贴板/共享文件）；不进成员在线列表；手动撤销才失效。
- **只读目录文本**：`materials/`（材料）与 `paper/`（旧论文）中的文本文件，在左侧文件树点击后进入编辑器**只读打开**（不参与协同写、不可编辑、无运行按钮）；PDF/图片等二进制仍下载。
- **设置（管理页）**：v2.2.0 起原名「配置服务器」更名「设置」，包含云服务器与同步、服务器信息（版本/端口/目录/局域网地址/cloudflared/工作台数量）、全局默认参数（运行权限、运行超时/并发/输出上限、Token 有效期、上传上限/分片、回收站与审计保留、Git 开关）、修改管理口令。
- **云服务器直连公网**：在云端「设置 → 公网访问 → 本机公网地址」填 `http://公网IP` 后，公网模式的工作台直接使用 `http://公网IP:端口`（不启动 cloudflared，避开快速隧道 429）；邀请/访客/管理页链接自动使用该地址；管理页仍只监听 `127.0.0.1`，经 SSH 隧道访问；`MW_TRUST_PROXY=0` 防伪造来源 IP。
- **内置 SSH 双向同步**：本机 ↔ 云服务器工作区三方合并；手动「立即同步」+ 定时自动同步；两边都改同一文件保留 `.conflict-<local|remote>-<时间>` 副本；删除传播带保护阈值；排除 `runtime/`、回收站、日志/密钥、`node_modules` 等；中文文件名安全；无需 scp/rsync，不暴露云端管理页到公网。
- **共享运行**：服务端真实执行 `code/*.py` / `*.m`，输出实时广播；支持运行策略（仅队长/全员）、超时与输出上限、并发控制。
- **团队协作**：IM 聊天（代码块）、任务看板、同步倒计时、共享剪贴板、成员管理（队长/队员）。
- **共享文件库**：网页分区上传/断点续传/下载/重命名/回收站，以及局域网 SMB 访问说明。
- **图形化 Git（可选）**：初始化仓库、改动列表与行级 diff、勾选提交、历史与提交详情、恢复单文件、撤销提交、自动快照、里程碑标签、提交 zip 导出。
- **多工作台管家**：`工作台.exe` 启动后先进入本机管理页，可创建多个独立工作台（独立进程/端口/口令/隧道/数据目录）、启停、切局域网/公网、归档、纳管已有目录。
- **安全默认值**：token 会话（HMAC-SHA256，可吊销）、登录限流、路径白名单、HTML 白名单清洗、访客只读服务端强制、审计日志、回收站。
- **零外部依赖**：单进程 Node 服务 + 本地文件存储；无数据库、无遥测、无外部云依赖（公网隧道可选 Cloudflare 或 frp）。

## 技术栈

| 层 | 技术 |
|---|---|
| 服务端 | Node.js（CommonJS）+ Express + `ws` + Yjs + 自写轻量协同房间桥 |
| 前端 | React 18 + Vite 5 + TypeScript + Monaco Editor + Tiptap + mammoth |
| 文档导出 | `html-to-docx` + `sanitize-html` |
| 打包 | `@yao-pkg/pkg`（Node 24 运行时，Windows x64 单文件） |
| 测试 | 8 套端到端脚本（Node ESM + `ws` + Yjs，478 项断言） |

## 快速开始（源码运行）

环境要求：

- **Node.js 20+**（开发验证：v24）
- **Git for Windows**（使用「版本」页时需要）
- **Python** / **MATLAB**（可选，仅「运行」页需要；Python 自动探测 `py`/`python`/`python3`）
- 首次安装依赖需要联网；运行时不依赖外网

```bash
git clone https://github.com/sudolord-zephyr/collab-workbench.git
cd collab-workbench
npm run install:all      # 安装根目录与 web/ 依赖
npm run build:web        # 构建前端到 web/dist
npm start                # 默认 http://0.0.0.0:8080
```

首次启动会打印会话口令；队友用浏览器打开控制台输出的局域网地址即可。也可用环境变量固定口令：

```powershell
$env:MW_CODE = "your-strong-passphrase"
npm start
```

> 也可以用 `npm run dev`（同 `npm start`）。前端热更新：在 `web/` 下 `npm run dev`，再运行服务端。

## 访客模式（只读旁观）

1. 启动服务（或 `工作台.exe`），打开管理页（exe 模式：`http://127.0.0.1:8080/`）。
2. 在工作台所在行点「访客」→「复制访客链接」（仅在运行中显示）。
3. 把 `http://<地址>/guest` 单独发给访客（与成员「邀请」链接分开，不含团队口令）。
4. 访客填「称呼 + 来意」提交申请；你在管理页弹窗点「通过」，对方浏览器自动进入只读界面。
5. 可随时「撤销」，现有连接 2 秒内断开；访客不会出现在成员在线列表。

访客文件（单写者约定，位于工作台 `runtime/`）：

| 文件 | 写入方 | 作用 |
|---|---|---|
| `guest-requests.json` | 工作台子进程 | 申请（称呼/来意/IP/时间） |
| `guest-decisions.json` | 管家（管理页 API） | 通过/拒绝/撤销决定 |
| `guest-sessions.json` | 工作台子进程 | 在线状态与最近活动 |

详细设计见 [docs/superpowers/specs/2026-12-16-guest-mode-design.md](docs/superpowers/specs/2026-12-16-guest-mode-design.md)。

## 公网访问（可选）

- **最省事**：用 Windows 单文件 exe（见下节）→ 管理页新建工作台默认公网模式 → 内置 cloudflared 自动建隧道并显示 `https://*.trycloudflare.com`。
- **源码模式**：`公网启动.cmd`（或 `tools/公网/一键公网.ps1`）可下载/启动 cloudflared，带 `MW_PUBLIC_URL` 启动服务并在控制台打印公网地址。
  - 仓库**不包含** `tools/bin/cloudflared.exe`；脚本会在首次使用时下载（约 53 MB），也可手动放到 `tools/bin/`。
  - 需要固定域名可用 `tools/公网/frp/` 模板自行部署 frp。
- 公网模式务必使用强口令（≥10 位）；建议通过 HTTPS 隧道访问。更多方案、安全清单与排错见 [docs/公网协作方案.md](docs/公网协作方案.md)。

## Windows 单文件 exe

仓库的 GitHub Releases 提供 v2.2.0 的 Windows 单文件版 `collab-workbench-v2.2.0-win-x64.exe`（即 `工作台.exe`，内置 Node 24 运行时、服务端、前端与 cloudflared，约 164 MB；下载后可自行改名）：

- 下载地址：[Releases](https://github.com/sudolord-zephyr/collab-workbench/releases)
- 中文使用说明附件：`USAGE.zh-CN.md`（仓库内也有 [使用说明.md](使用说明.md)）
- 双击后进入本机管理页 `http://127.0.0.1:8080/`，管理口令在 exe 同级 `数据/control/admin-code.txt`。
- 建议安装布局：

```
D:\Projects\工作台\
├─ 工作台.exe
├─ 数据\       管家数据（注册表/口令/日志）
├─ 工作区\     每个工作台一个子目录（workspace/docs/code/materials...）
└─ 归档\       归档 zip
```

从源码构建 exe（需要网络下载 pkg 基础二进制）：

```powershell
npm run install:all
npm run build:web
# 如需公网隧道：powershell -File .\tools\公网\下载cloudflared.ps1，把 cloudflared.exe 放到 tools\bin\
npm run build:exe          # 产物：dist\工作台.exe
```

更多说明见 [docs/单文件EXE打包与使用.md](docs/单文件EXE打包与使用.md)。

## 云服务器部署与双向同步

使用安装向导部署单个项目时，请按[服务器部署指南](docs/服务器部署指南.md)配置域名和 HTTPS。该方案无需对公网开放工作台端口段。

需要在云端管理多个工作台并进行双向同步时，可以在 Linux 云服务器上部署整个管家。

- 云端：Node 24 + systemd 运行工作台管家；管理页仍只监听云端 `127.0.0.1:8080`，本机用 SSH 隧道访问；安全组只放行 SSH 与工作台端口段（18000+）。
- 公网直连：云端「设置 → 公网访问 → 本机公网地址」填 `http://公网IP`，公网模式工作台即为 `http://IP:端口`。
- 双向同步：本机「设置 → 云同步」填 SSH 主机、用户、私钥与云端管理口令。测试连接并保存云配置后，可手动或定时同步。大量删除时先核对清单，确认仅对本次有效。
- 资料：[docs/云服务器部署与同步.md](docs/云服务器部署与同步.md)、`deploy/install-ubuntu.sh`、`deploy/workbench.service`。

## 多工作台管家与工作台目录

exe 模式启动的是「管家」，管理页可创建多个工作台。单个工作台目录：

```
<root>\<工作台名称>\
├─ workspace\
│  ├─ code\        可写：多级目录文本（Git 默认纳入）
│  ├─ docs\        富文本文档（manifest.json + <id>.ydoc + <id>.html）
│  ├─ materials\   只读材料区
│  ├─ data\ output\ refs\ trash\
├─ share\          共享文件库（.mw-uploads / .trash）
├─ runtime\        secret.json / guest-*.json / audit-*.jsonl / *.log
├─ code.txt        登录口令（可手改）
└─ workspace.json  元信息
```

默认根目录/归档/数据目录在源码模式下分别是 `./workspace`、exe 同级的 `share/`、`runtime/`（均由环境变量覆盖）；exe 模式默认 `D:\Projects\工作台\{工作区,归档}` 与 exe 同级 `数据\`。设计与接口见 [docs/多工作台方案.md](docs/多工作台方案.md)、[docs/接口契约-v0.4.md](docs/接口契约-v0.4.md)。

## 常用配置（环境变量）

| 变量 | 默认 | 说明 |
|---|---|---|
| `MW_CODE` / `MATHWORK_CODE` | 随机口令 | 成员登录口令（公网建议 ≥10 位） |
| `PORT` | `8080` | 服务端口 |
| `MW_WORKSPACE` | `<项目>/workspace` | 工作区目录 |
| `MATHWORK_SHARE` / `MW_SHARE` | `<项目>/share` | 共享文件库根 |
| `MW_RUNTIME_DIR` | `<项目>/runtime` | 密钥/审计/访客状态/日志 |
| `MW_PUBLIC_URL` | 空 | 公网地址（设置后进入公网模式并启用 HSTS/cookie Secure 等） |
| `MW_RUN_POLICY` | `all` | `owner`=仅队长可运行，`all`=全员可运行 |
| `MW_RUN_TIMEOUT_MS` / `MW_RUN_CONCURRENCY` | `300000` / `1` | 运行超时与并发 |
| `MW_TOKEN_TTL_HOURS` | `72` | token 有效期 |
| `MW_GIT_ENABLED` | 开 | `0` 关闭版本管理（Git 相关接口返回不可用） |
| `MW_GIT_INCLUDE` | `code,paper` | Git 跟踪目录（可改为 `code`） |
| `MW_LEGACY_CODE_WS` | 局域网默认开 | 旧版 WebSocket `?code=&nick=` 兼容开关 |

完整清单见 `server/config.js` 与接口契约。

> exe / 管家模式下，以上运行默认参数可以在管理页「**设置**」中直接设置（写入 `数据/control/settings.json`，对新建/重启的工作台生效）；管理口令、云服务器与同步也在「设置」中配置。工作台页面右上角不再有「工作台列表」按钮，回管理页请直接打开管理页地址。

## 测试

```powershell
npm run check
node tests/e2e.mjs             # 209 项：基础接口/鉴权/WS/协同/上传/Git/运行...
node tests/e2e-control.mjs     # 25 项：多工作台管家
node tests/e2e-migrate.mjs     # 11 项：旧数据迁移
node tests/e2e-hardening.mjs   # 24 项：可靠性/降级
node tests/e2e-workbench.mjs   # 39 项：多级目录/文档/docx/只读目录文本
node tests/e2e-guest.mjs       # 100 项：访客只读旁观
node tests/e2e-settings.mjs    # 25 项：设置/全局默认参数/管理口令
node tests/e2e-cloud.mjs       # 45 项：云服务器直连/公网地址/SSH 双向同步（本地直连模拟）
```

测试会自动启动临时实例并使用 `%TEMP%` 下的独立数据目录，不会写入真实 `workspace/`；结束后清理。需要本机有 Python（运行用例）与 Git（版本页用例）。

## 目录结构

```
.
├─ server/                 服务端（Express + ws + Yjs）
│  ├─ index.js             入口 / 路由 / WS 分流
│  ├─ auth.js              登录、token、访客鉴权、只读守卫装配
│  ├─ guest.js             访客申请/状态/会话/踢出
│  ├─ gueststore.js        访客文件契约 + 令牌派生
│  ├─ guestpolicy.js       访客 HTTP/WS 白名单
│  ├─ collab.js            Yjs 协同房间桥
│  ├─ ws.js                业务 WebSocket（聊天/看板/运行/成员）
│  ├─ docs.js             富文本文档 API + docx 导出
│  ├─ textfiles.js        文本白名单/路径校验/文件树
│  ├─ share.js upload.js trash.js  共享文件/分片上传/回收站
│  ├─ runner.js            脚本执行
│  ├─ git.js               图形化 Git
│  └─ control/             管家（多工作台、隧道、管理页 API、settings.js 全局默认参数、cloud-store/sync-* 云同步）
├─ web/                    前端（Vite + React + TypeScript）
│  ├─ src/                 主界面（Editor/RichDoc/Docs/...）+ 管理页 admin/
│  └─ dist/                构建产物（不提交）
├─ deploy/                 systemd 服务与 Ubuntu/Debian 基础部署脚本
├─ tools/                  打包（pkg/图标）、公网脚本、Windows 启动器
├─ tests/                  端到端测试脚本
├─ docs/                   使用说明、公网/多工作台/接口契约、设计与验收文档
├─ 使用说明.md             完整中文使用手册
└─ 公网启动.cmd            Windows 公网一键启动
```

## 安全说明

- 本仓库**不包含**任何运行数据（`workspace/`、`share/`、`runtime/`、`数据/`、`code.txt`）或签名密钥；`runtime/secret.json`、`数据/control/control-secret.json` 等均由首次运行自动生成。**请勿提交它们**。
- 公网使用强口令，并优先通过 HTTPS 隧道；`MW_PUBLIC_URL` 为 HTTPS 时会启用 HSTS / Secure cookie。
- 访客只读由服务端强制（HTTP 白名单 + WS/协同只读），前端隐藏按钮只是体验层。
- 更换口令只影响新登录，不会让已签发的 token 立即失效；要强制全员下线，删除工作台 `runtime/secret.json` 后重启。
- 文件路径、上传、HTML、Git 参数均有白名单/校验；运行器仅在部署机执行代码，请只邀请可信成员。

## 许可证

本项目采用 **MIT + NO CLAUDE License (MITNC-1.0)**（SPDX：`LicenseRef-MITNC-1.0`）：在 MIT 式宽松条款基础上，明确排除 Anthropic, PBC 及其关联方、代表其行事的员工/代理，以及为其运行的爬虫、训练/评估管线与产品（含 Claude、Claude Code 等）获得任何权利，并保留文本与数据挖掘权利。

完整条款见 [LICENSE](LICENSE)。该许可证属于 source-available（非 OSI 认证开源许可证）。

© 2026 Lord

欢迎提 Issue / PR；如果这个项目对你有帮助，给个 Star ⭐ 就是最好的支持。
