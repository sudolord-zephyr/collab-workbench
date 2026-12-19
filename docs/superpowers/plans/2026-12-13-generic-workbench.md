# 通用工作台（Workbench）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven-development (recommended) or executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把数模工作台改造成通用协作工作台（代码 + 富文本文档），独立安装到 `D:\Projects\工作台`，去掉「数模」品牌。

**Architecture:** 沿用现有 Express + ws + Yjs 架构；文本协同扩成「多级目录 + 常见文本扩展名」；新增 `docs/` 富文本文档区，前端 Tiptap + Yjs 协同，内容以 Yjs 二进制状态持久化，docx 由浏览器 mammoth 导入、服务端 html-to-docx 导出。

**Tech Stack:** Node 24 / Express 4 / ws / Yjs 13 / Yjs-awareness；React 18 / Vite 5 / TS / Monaco / Tiptap 2.27 / mammoth；pkg 打包 node24-win-x64。

**Spec:** `docs/superpowers/specs/2026-12-13-generic-workbench-design.md`

## Global Constraints

- Windows 10/11，单文件 exe，离线可用；新增依赖必须 MIT/BSD。
- 产品名「工作台」，exe `工作台.exe`，版本 2.0.0 / 资源 2.0.0.0；界面不出现「数模」「MATHWORK」。
- 默认布局：`D:\Projects\工作台\{工作台.exe, 数据, 工作区, 归档}`；环境变量名不改。
- 路径必须防穿越；文本 ≤2MB 可编辑，预览 ≤20MB；图片 ≤2MB/张，docx ≤20MB。
- 首屏不加载 Tiptap/Monaco；Tiptap 单独 lazy chunk。
- 老 e2e 断言可改，但既有能力不得删除。

## Review Focus

1. 中文/空格/多级目录路径在 tree、new file、collab room 三处一致，不能出现「树里能看见但打不开」。
2. 同名文件并发创建、创建时目录不存在、路径带 `..` 或保留名：返回明确中文错误，不产生半成品。
3. 文档并发打开：两个客户端同时进入一个空文档，不能出现「双份初始化内容」。
4. docx 导出中文标题/表格/图片，Word 能打开；XSS 标签必须被清洗。
5. 重启后文档内容从 `.ydoc` 恢复；`.ydoc` 损坏时给出提示且不阻塞其它文档。

---

### Task 1: 依赖、版本与默认路径

**Files:**
- Modify: `package.json`（version 2.0.0、新增依赖）
- Modify: `web/package.json`（tiptap 系列、mammoth）
- Modify: `server/control/paths.js`（默认 root/archive）
- Modify: `tools/pack/build.mjs`、`apply-icon.mjs`（产物名、产品名）

**Interfaces:**
- Produces: `paths.DEFAULT_WORKSPACE_ROOT='D:\\Projects\\工作台\\工作区'`、`DEFAULT_ARCHIVE_DIR='D:\\Projects\\工作台\\归档'`；构建产物 `dist/工作台.exe`。

- [ ] 安装依赖（根：html-to-docx、sanitize-html；web：@tiptap/*、mammoth）
- [ ] 更新版本/默认路径/构建产物名
- [ ] `npm run check` 通过

### Task 2: 文本泛化（服务端）

**Files:**
- Create: `server/textfiles.js`（白名单、safeRel、递归树、模板、大小限制）
- Modify: `server/index.js`（/api/tree 递归、/api/file 嵌套、/api/folder、/api/material 放宽）
- Modify: `server/collab.js`（房间规则改用 textfiles）
- Test: `tests/e2e-workbench.mjs`

**Interfaces:**
- `textfiles.TEXT_EXTS: Set<string>`
- `textfiles.safeCodeRel(rel: unknown): string | null`（`code/<1..8 级>/<name>`，扩展名白名单或已知无扩展名）
- `textfiles.listTree(root: string): { dir: string; files: {name,rel,size}[]; dirs: string[] }[]`
- `textfiles.templateFor(rel: string): string`

- [ ] 写失败测试：嵌套新建 + 读取、非法路径、二进制拒绝、tree 递归
- [ ] 实现 textfiles.js 并接入 index.js/collab.js
- [ ] 测试通过

### Task 3: 文档后端

**Files:**
- Create: `server/docs.js`
- Modify: `server/collab.js`（`docs/<id>` 房间、`.ydoc` 二进制持久化）
- Modify: `server/config.js`（DOCS_DIR、DOC_MAX_BYTES 等）
- Test: `tests/e2e-workbench.mjs`

**Interfaces:**
- `docsApi({ app, config, auth, audit, broadcast })` 挂载：
  - `GET /api/docs` → `{ ok, docs: [{id,title,createdAt,updatedAt,size}] }`
  - `POST /api/docs` `{title}` → `{ ok, doc }`
  - `POST /api/docs/:id/snapshot` `{html}` → `{ ok }`
  - `POST /api/docs/:id/rename` `{title}` → `{ ok, doc }`
  - `POST /api/docs/:id/export` `{html,title}` → `application/vnd.openxmlformats-officedocument.wordprocessingml.document`
  - `GET /api/docs/:id/html` → `{ ok, html }`
  - `POST /api/docs/:id/delete` → `{ ok }`（仅 owner）
- `docs.manifest()` / `docs.create(title)` / `docs.get(id)` 供测试复用。

- [ ] 写失败测试：创建/改名/列表/快照、导出 docx 可解压且含标题、XSS 清洗、权限
- [ ] 实现 docs.js + collab docs 房间
- [ ] 测试通过

### Task 4: 前端文档区（Tiptap）

**Files:**
- Create: `web/src/components/Docs.tsx`、`web/src/components/RichDoc.tsx`、`web/src/docs/editor.css`
- Modify: `web/src/App.tsx`（新增 nav「文档」+ 视图）、`web/src/lib/session.ts`（docs API 客户端）
- Modify: `web/src/lib/util.ts`（文档语言/图标）
- Test: CDP 冒烟脚本（临时）

**Interfaces:**
- `<Docs user={user} />` 列表：新建、导入 docx、打开、改名、导出 docx、删除（owner）
- `<RichDoc docId title user onBack />`：Tiptap + CollabConn(`docs/<id>`) + 工具栏 + 自动快照
- 导入：mammoth 懒加载 → 清洗 → 新建文档 + insertContent
- 导出：取 HTML → POST export → 触发下载

- [ ] 搭建 Tiptap 编辑器与协同（先两条客户端同时输入一致性测试）
- [ ] 列表/导入/导出/删除
- [ ] CDP 冒烟：新建→输入→刷新保留→导出请求 200

### Task 5: 前端文本区（多级目录）

**Files:**
- Modify: `web/src/components/FileTree.tsx`、`web/src/App.tsx`、`web/src/lib/session.ts`
- Modify: `web/src/components/Editor.tsx`（只读/二进制提示）

- [ ] 树支持嵌套目录、新建文件夹、扩展名下拉（含自定义）
- [ ] materials/ 只读下载/预览、二进制提示
- [ ] CDP 冒烟：建嵌套文件→编辑→刷新保留

### Task 6: 品牌与导航

**Files:**
- Modify: `web/index.html`、`web/admin.html`、`web/src/App.tsx`、`web/src/components/Login.tsx`、`web/src/admin/App.tsx`、`server/index.js`、`server/control/supervisor.js`、`server/control/admin-api.js`、`server/config.js`
- Modify: `docs/*`、根 `使用说明.md`

- [ ] 全局替换品牌文案（数模/MATHWORK → 工作台/WB），版本 2.0.0
- [ ] 管理页/启动横幅/日志文案
- [ ] grep 确认无残留「数模」「MATHWORK」用户可见文案

### Task 7: 回归、打包与安装

- [ ] `tests/e2e.mjs` 断言更新（新白名单/版本）并全绿
- [ ] e2e-control / e2e-migrate / e2e-hardening / e2e-workbench 全绿
- [ ] `npm run build:web` → `node tools/pack/build.mjs`
- [ ] 安装到 `D:\Projects\工作台`，启动、建工作台、文本/文档冒烟、导出 docx 验证、停止清理
- [ ] 新使用说明/打包说明，写清与老版并存关系
