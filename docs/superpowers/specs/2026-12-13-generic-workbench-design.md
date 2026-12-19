# 通用协作工作台（Workbench）改造设计

日期：2026-12-13
状态：待用户确认（确认后才进入 writing-plans）

## 1. 意图与为什么

把现有「数模工作台」从数学建模专用工具改造为一个**通用的多人实时协作工作台**，独立安装在
`D:\Projects\工作台`，面向「代码 + 文档混合」的项目仓库与说明文档场景：

- 名字里去掉「数模」，界面/标题/exe/默认目录统一为「工作台」；
- 文件区可共同编辑**各种文本格式**（md/txt/csv/json/yml/… 及代码文件），支持多级目录；
- 新增**富文本文档**区，用所见即所得编辑器（Tiptap）多人实时协同，支持 **docx 导入/导出**，
  像 Word 一样一起写方案书/说明文档；
- 原有的多工作台管理、公网隧道、聊天/看板/计时/共享文件/版本(Git)/运行代码等能力保留；
- 老「数模工作台」安装（`D:\Mathmodel\应用`）**保持原样不动**，新老两套互不影响。

为什么现在做：这套工具已经能稳定跑公网协作，用户希望把它复用到非数模项目（通用项目仓库 +
文档协作），并补上 docx 这类办公文档的协同短板。

## 2. 目标 / 非目标

### 目标

1. 新安装位置 `D:\Projects\工作台`，双击 `工作台.exe` 启动，管理页/工作台页面均无「数模」字样。
2. 文本协同范围：`code/` 下任意常见文本文件（支持多级目录），新建文件时可填文件名与扩展名。
3. 富文本文档：新建/导入 docx/编辑/导出的完整闭环，多人实时协同（在线光标、断线重连后合并）。
4. docx 导入保真到「标题/段落/加粗斜体下划线/列表/表格/链接/图片」级别；导出 docx 可被 Word 正常打开。
5. 现有安全与可靠性不回退：token 鉴权、路径校验、审计、公网/局域网、归档、改名、单实例等。
6. 全部测试更新并通过：旧 e2e 回归 + 新增文本/文档/打包测试。

### 非目标

- 不做 docx 原文件「原地二进制编辑」：Word 批注、修订痕迹、复杂页眉页脚/样式不被保留（导入导出会简化）。
- 不做 PDF 导出、共享链接只读页、评论/建议模式（future）。
- 不自动迁移老数模版的工作台数据；需要时手工把文件夹拷到 `工作区\` 后用「纳管已有文件夹」登记。
- 不改公网隧道方案（仍用 Cloudflare quick tunnel）。
- 不做账号体系/云端存储：仍是一台机器上的自托管服务。

### 反目标（即使技术上成功也算失败）

- 协同编辑器卡顿/丢字，或两人同时编辑后内容互相覆盖（必须走 CRDT）。
- 导入 docx 后排版大面积错乱到不可用，或导出 docx 打不开。
- 为了富文本把首屏包体重新撑到 MB 级（编辑器必须懒加载）。
- 把老数模版的数据搞坏或两个安装互相抢注册表/端口。

## 3. 约束

- 运行环境：Windows 10/11，单文件 exe（pkg + node24），离线可用；不能用需要联网的 CDN/字体。
- 依赖必须 MIT/BSD 类许可、可打包进 exe；新增 Node 依赖会进入 exe（体积预算 +5MB 内）。
- 前端 React 18 + Vite 5 + TS；服务端 Express 4 + ws + Yjs 13；不引入数据库。
- 现有文本协同协议（JSON 帧 + Yjs update base64）与安全模型保持不变，房间类型做向后兼容扩展。
- 老 e2e（209/25/11/24 条）能改断言，但不能删能力。

## 4. 方案（已选：docx 用富文本编辑器）

用户已确认：**富文本编辑器（Tiptap + Yjs），像 Word**。下面记录候选与取舍。

### 4.1 docx 协同的三条路线

| 路线 | 做法 | 优点 | 代价 |
|---|---|---|---|
| A. 预览 + 转 Markdown 协同 | docx→HTML 预览，另生成 md 协同 | 最稳、可逆 | 不是所见即所得，格式简化 |
| B. docx 自动回写 | 后台 md 协同，保存回写 docx | 体验顺 | 每次回写可能丢格式/损坏，风险高 |
| C. 富文本编辑器（选中） | Tiptap/ProseMirror + Yjs 协同，docx 导入/导出 | 所见即所得，真正像 Word 协同 | 工作量与包体最大 |

选择 C：用户要的是「像 Word 一样共同编辑」，A 的 Markdown 中间态不符合预期，B 对原文件风险不可接受。
C 的代价用工程手段控制：编辑器懒加载（只在文档页加载）、docx 转换放服务端/客户端各取所长、
格式支持限定在常用集合。

### 4.2 文本范围方案

| 方案 | 做法 | 取舍 |
|---|---|---|
| 只扩扩展名 | 白名单加 md/txt/csv… | 不能满足「各种文本」与多级目录 |
| **扩扩展名 + 多级目录 + 二进制只读（选中）** | `code/` 允许子目录与常见文本扩展名；二进制走只读预览/下载 | 满足需求，风险可控 |
| 全开放读写 | 任意文件都可编辑 | docx/图片会被当文本写坏，不做 |

## 5. 详细设计

### 5.1 品牌与安装布局

**名称**

- 产品名：**工作台**（英文代号 `workbench`，日志/包名可用 workbench 前缀）。
- exe：`工作台.exe`；进程标题 `工作台 v2 · 管家`；管理页标题 `工作台管理`；
  工作台登录页标题 `工作台 · 多人实时协作`。
- 界面里删除 `数模`、`MATHWORK` 字样；`MW` 标记改为 `WB`；版本号升到 **2.0.0**，exe 资源版本 2.0.0.0。
- 为兼容既有部署，**环境变量名与内部目录名不改**（`MATHWORK_*`、`MW_*`、`数据\control\...`）。

**默认布局（新安装）**

```
D:\Projects\工作台\
  工作台.exe                     ← 单文件程序
  数据\                          ← 管家数据（口令/注册表/隧道二进制/日志）
  工作区\                        ← 各工作台文件夹（默认工作台根目录）
  归档\                          ← 归档 zip（默认归档目录）
```

- `paths.js` 默认值：workspace root `D:\Projects\工作台\工作区`、archive `D:\Projects\工作台\归档`、
  data = exe 同级 `数据`；仍支持 `--root/--data/--archive-dir` 覆盖。
- 旧安装 `D:\Mathmodel\应用` 不动；文档里说明两套可并存（不同数据目录）。
- 提供打包脚本生成新 exe，并写一份新的使用说明/打包说明；不自动创建桌面快捷方式（由用户决定）。

### 5.2 界面分区

导航（新增「文档」）：

`编辑器`（代码/文本） · **文档**（富文本） · 版本 · 运行 · 聊天 · 看板 · 计时 · 剪贴板 · 共享文件 · 接入 · 队员 · 审计

- **编辑器**：文件树按组展示
  - `代码与文本`：`code/` 递归目录（新建文件/新建文件夹/上传可选）；
  - `材料`：`materials/` 只读（任意格式，点击预览/下载）；
  - `旧论文文件`：`paper/` 若存在则只读展示（兼容旧工作台），新建工作台不再创建。
- **文档**：富文本文档列表（标题、更新时间、操作：打开/改名/导出 docx/删除），
  顶部「新建文档」「导入 docx」。
- 其余页面保留，仅换文案与品牌。

### 5.3 文本文件协同（编辑器）

**路径与白名单**

- 房间/路径规则：`code/<任意层级>/<文件名>`；每级不空、不含 `..`、不含 Windows 非法字符，
  层级 ≤ 8，总路径 ≤ 300 字符；`paper/` 保持旧规则（只读展示，不做新建）。
- 文本扩展名白名单（服务端与前端共用一份常量，前端从服务端 `/api/tree` 的 meta 或构建期共享）：
  `md, txt, csv, tsv, json, jsonc, yml, yaml, toml, ini, conf, env, log, html, htm, css, scss, js, mjs, cjs,
  ts, tsx, jsx, vue, svelte, py, m, r, jl, c, h, cpp, hpp, cs, java, go, rs, rb, php, sh, ps1, bat, sql,
  tex, bib, xml, svg, mmd, dot, gnuplot`
  以及无扩展名的常见文件（`Dockerfile`、`Makefile`、`LICENSE`、`README` 等，按文件名判断）。
- 二进制/超限文件：编辑器只读预览提示 + 下载；`.docx/.pdf/.png/.zip/...` 不进协同房间。
- 单文件编辑上限 2MB（超过只读，提示用下载/本地编辑）；读取预览上限 20MB。

**创建**

- `POST /api/file` 扩展：`{ rel }`（可含子目录）或 `{ dir, name }`；服务端校验白名单、目录存在/创建、
  重名 409；模板按扩展名给最小内容（md → `# 标题`，py → 打印，txt → 空等）。
- 新增 `POST /api/folder` 创建子目录（同样路径校验）。
- 文件树接口 `GET /api/tree`：递归返回 `code/`（含目录节点）与 `materials/` 文件；目录深度/数量上限，
  防止超大目录拖慢首屏。

**协同**

- `collab.js` 的 `safeRoom` 改为按「文本房间 / 文档房间」两类校验，文本房间支持上述多级路径与白名单；
  落盘仍写真实文件（防抖 500ms），逻辑不变。
- `yroom.ts/Editor.tsx` 前端房间路径直接用 rel，无需改协议。

### 5.4 富文本文档（文档区）

**数据模型（每个工作台）**

```
<工作台>\docs\
  manifest.json          # 文档列表：[{id,title,createdAt,updatedAt,size,source}]，原子写入
  <id>.ydoc              # 权威内容：Yjs 二进制状态（Y.Doc 的 encodeStateAsUpdate）
  <id>.html              # 可选快照：最后一次客户端保存的 HTML（预览/抢救用，导出优先用它）
```

- `id = d_<时间戳>_<随机>`；标题只用于显示，不参与路径（改名不动文件）。
- 打开文档：客户端以房间 `docs/<id>` 连 collab；服务端按 `.ydoc` 加载 Y.Doc；更新防抖 500ms 原子写回。
- 首屏文档列表来自 `manifest.json`，`size` 为最近一次快照字节数，用于展示与限额提示。

**编辑器（前端）**

- Tiptap **v2.27.3**（全部 MIT）：`@tiptap/react`、`@tiptap/starter-kit`（关闭内置 history，
  撤销走 Yjs）、`extension-collaboration`、`extension-collaboration-cursor`、`underline`、`link`、
  `image`、`table(+row/cell/header)`、`text-align`、`highlight`、`task-list/task-item`、`placeholder`。
- 协同复用现有 `CollabConn`（Y.Doc + awareness），用户昵称/颜色用于光标。
- 工具栏：标题级别、粗/斜/下划线/删除线、颜色高亮、有序/无序/任务列表、引用、代码块、表格增删行列、
  链接、图片、对齐、撤销/重做、字数。快捷键沿用 Tiptap 默认。
- 自动保存：内容变化 → 300ms 防抖把 HTML 快照 POST 到服务端（`/api/docs/:id/snapshot`），
  服务端原子写 `<id>.html` 并更新 manifest；CRDT 状态由 collab 层持久化，二者互不阻塞。
- 编辑器整体 `React.lazy` + Vite manualChunk `docs`，只在「文档」页加载，首屏不增加 Tiptap 体积。

**docx 导入（客户端解析）**

- 「导入 docx」→ 选择文件（≤20MB）→ 浏览器内 `mammoth` 转 HTML（懒加载 chunk）→
  前端白名单清洗（只留允许标签/属性，去掉脚本、样式、远程图片）→ 创建文档（先 `POST /api/docs`）
  → 打开编辑器 `insertContent(html)` → 协同状态落盘。
- 图片：mammoth 输出的 data URI 保留为内嵌图片（单图 ≤2MB，超限提示压缩/移除）；不做远程图片。
- 失败（加密/损坏/超大）给中文错误，不产生半成品文档（先解析成功后再创建）。

**docx 导出（服务端生成）**

- 「导出 docx」→ 前端取编辑器 HTML → `POST /api/docs/:id/export` `{html, title}` →
  服务端 `sanitize-html` 清洗（只允许安全标签/属性，仅 data: 图片）→ `html-to-docx` 生成 buffer →
  以附件下载；同时把 HTML 快照写盘，docx 不落工作台目录（避免二进制进 Git/协同区）。
- 另提供「导出 HTML」（同样走清洗后直接下载），方便无 Word 环境查看。

**权限与审计**

- 所有已登录成员可新建/编辑文档；删除仅限队长（与现有项目管理一致），删除时同时删 manifest 记录、
  `.ydoc/.html`（移到 `trash/` 而真正删除留给后续版本）。
- 审计记录：`doc.create`、`doc.import`、`doc.export`、`doc.rename`、`doc.delete`。

### 5.5 服务端新增模块与接口

新增 `server/docs.js`（挂在 index.js）：

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/docs` | 文档列表（manifest） |
| POST | `/api/docs` | 新建空文档 `{title}` → `{id,title}` |
| POST | `/api/docs/:id/snapshot` | 保存 HTML 快照（≤10MB，清洗后落盘） |
| POST | `/api/docs/:id/rename` | 改名 `{title}`（≤80 字符） |
| POST | `/api/docs/:id/export` | 导出 docx（`{html}` → 附件） |
| GET | `/api/docs/:id/html` | 取 HTML 快照（预览/恢复用） |
| POST | `/api/docs/:id/delete` | 队长删除（移入 trash） |

`server/index.js` 同时扩展：`/api/tree`（递归）、`/api/file`（嵌套路径+白名单+大小限制）、
`/api/folder`、`/api/material`（materials 与只读二进制预览，`Content-Type` 白名单、
`Content-Disposition` 处理中文名）。

### 5.6 协同服务端改造（collab.js）

- 房间类型判定：
  - `docs/<id>`（`id` 满足 `d_[0-9]+_[a-z0-9]+`）→ 文档房间；
  - `code/<多级路径>`（白名单扩展名）或 `paper/...`（旧规则）→ 文本房间。
- 文本房间：现有逻辑（读文本初始化、写文本落盘）。
- 文档房间：初始化时若有 `<id>.ydoc` 则 `Y.applyUpdate(doc, buf)`；更新后防抖写回
  `Y.encodeStateAsUpdate(doc)`（临时文件 + rename 原子替换）；`manifest` 不在此处更新。
- 日志与 2MB 告警沿用；文档房间额外告警 >5MB。

### 5.7 品牌/配置改动清单

- `server/control/paths.js`：新默认路径（见 5.1）。
- `server/control/supervisor.js`：标题、帮助文案、横幅、`process.title`、exe 名提示。
- `server/control/admin-api.js`：`/ping` 的 `app` 字段、管理页文案数据。
- `server/index.js` / `server/config.js`：启动横幅、环境变量提示文案、普通文件 API。
- `web/index.html`、`web/admin.html`：title/description/theme 文案与 logo 文案。
- `web/src/App.tsx`、`Login.tsx`、各组件：`MATHWORK`→`工作台`，`MW`→`WB` 标记，导航新增「文档」。
- `web/src/admin/*`：标题与文案；根目录/归档默认值展示跟随服务端。
- `tools/pack/apply-icon.mjs`：产品名/文件名/版本 2.0.0；图标文字若为 MW 改为 WB。
- `package.json`：version 2.0.0；pkg 输出文件名改为 `工作台.exe`；构建脚本做旧名清理。
- 文档：`docs/单文件EXE打包与使用.md`、`docs/多工作台方案.md`、根 `使用说明.md`、新交付说明。

### 5.8 依赖与打包

- 服务端新增：`mammoth`（仅前端？——导入放浏览器，服务端不需要）、`html-to-docx`、`sanitize-html`。
  实际：mammoth 放 web 依赖（浏览器解析）；`html-to-docx` + `sanitize-html` 放根依赖（服务端导出/清洗）。
- 前端新增：Tiptap 系列 + mammoth（懒加载 chunk）。
- exe 体积预算：服务端依赖 + 前端 dist 增量，目标 ≤ +8MB；包体超过 170MB 要说明原因。
- `pkg.assets` 无需新增（依赖走 require 图；`html-to-docx` 若运行期读模板文件需核查并显式加入）。

### 5.9 安全

- 路径：所有读写路径 `path.resolve` 后必须落在允许根内；拒绝 `..`、绝对路径、非法字符、符号链接逃逸
  （`fs.realpath` 校验父目录）。
- docx 导出输入：`sanitize-html` 白名单（标签/属性/src 限 data:image）；限制 HTML ≤10MB，图片 ≤2MB/张。
- docx 导入：文件 ≤20MB；mammoth 在浏览器执行，不落服务端临时文件；清洗后再进编辑器。
- XSS：文档快照 HTML 在服务端再清洗一次才可用于导出/预览页；预览页用 `sandbox` iframe。
- 协同：房间 id 与文档 id 校验；文档 id 只能访问本工作台 `docs/` 内文件。
- 限流：导出接口按用户 1 次/2s（简单内存令牌桶），避免被刷 CPU。

### 5.10 兼容与迁移

- 老工作台数据（若有）可在新安装里手工登记：拷到 `D:\Projects\工作台\工作区\<名称>` → 管理页「纳管已有文件夹」。
- `paper/` 旧文件继续只读可见；`code/` 旧文件可继续协同（房间规则向后兼容）。
- 旧 exe/安装不动；两套可同时运行（不同端口会自动顺延，管理端口 8080 冲突会提示）。
- Git 纳入目录默认改为 `code`（旧工作台保留 `MW_GIT_INCLUDE` 可覆盖）；文档区是 Yjs 二进制，不进 Git。

## 6. 测试计划

1. **服务端文本**：递归文件树、嵌套新建、非法路径、二进制拒绝、2MB 限制、房间白名单。
2. **文档区**：创建/改名/删除（权限）/快照/列表；manifest 原子性；重启后内容从 `.ydoc` 恢复。
3. **docx 导出**：用固定 HTML 导出，解压 zip 校验 `word/document.xml` 含标题/表格；中文标题正常；
   XSS 输入（`<script>`、`onerror`、远程 img）被清洗。
4. **前端 CDP**：文档列表渲染、新建文档、输入文字、刷新后内容保留、导出触发下载（拦截请求校验 200/内容类型）；
   docx 导入用构造的最小 docx 文件在页面内触发（校验创建了新文档）。
5. **回归**：`tests/e2e.mjs`（文本 API 断言按新白名单更新）、`e2e-control`、`e2e-migrate`、`e2e-hardening` 全绿。
6. **打包冒烟**：新 exe 安装到 `D:\Projects\工作台`，启动 → 建工作台 → 建嵌套文本文件 → 建文档并输入 →
   导出 docx 用 `tar -tf`/unzip 校验 → 停止清理。

## 7. 工作拆分（初估）

| 阶段 | 内容 | 估计 |
|---|---|---|
| P1 | 品牌/路径/版本/安装布局 + 构建改名 | 0.5 天 |
| P2 | 文本泛化（树/白名单/新建/房间）+ 服务端测试 | 1 天 |
| P3 | 文档后端（manifest/持久化/导出清洗）+ 测试 | 1 天 |
| P4 | 文档前端（Tiptap/工具栏/docx 导入导出/列表） | 2 天 |
| P5 | CDP/回归/打包/安装/文档 | 1 天 |

合计约 **5–6 个工作日**（按每天 6–8 小时）；实际按子任务并行可压缩。

## 8. 留给实现者的自由

- 编辑器具体按钮布局、颜色主题细节、文档列表排序/搜索（默认按更新时间）。
- 文本白名单的最终增删（按实际用到再补，服务端与前端同源常量）。
- 导出 docx 的默认字体/字号（跟随 Word 默认即可）。
- 树形控件的展开状态持久化方式。

## 9. 待确认的产品问题（用户）

1. 安装布局是否就按 `D:\Projects\工作台\{工作台.exe, 数据, 工作区, 归档}`？
2. 产品名「工作台」是否合适（或「协作工作台」）？
3. 是否需要把老数模版里的某些工作台数据搬过来（默认不自动迁移）？
4. 文档删除权限：仅队长，还是所有成员可删（默认仅队长，移入回收站）？
