/**
 * git.ts —— 图形化 Git 版本管理 REST 客户端（specs/001-graphical-git）
 *
 * - 复用 session.ts 的鉴权约定：token 模式走 Authorization 头，旧服务端走 ?code=；
 * - 请求超时默认 20s（session.request 内部用 AbortController 实现）；
 * - 错误码 → 固定中文文案（contracts/git-api.md + data-model.md §10）；
 * - 统一返回 GitResult，组件层自行决定 Toast / 错误条，不抛异常。
 */
import { ApiError, request, withAuthQuery, withLegacyAuth } from './session';

/* ============================== 类型（契约字段） ============================== */

export interface GitCheck {
  available: boolean;
  version: string;
  enabled: boolean;
  root: string;
  include: string[];
  /** 服务端 MW_GIT_ENABLED=1 时为 true；false 表示部署机关闭了版本管理（与“未装 Git”区分） */
  configEnabled?: boolean;
}

export type GitChangeStatus = 'added' | 'modified' | 'deleted' | 'renamed';

export interface GitChange {
  path: string;
  status: GitChangeStatus;
  oldPath: string | null;
  binary: boolean;
  size: number;
  previewable: boolean;
}

export type GitWarning = 'repo_too_large' | 'history_too_long' | null;

export interface GitStatus {
  enabled: boolean;
  branch: string;
  commitCount: number;
  sizeMb: number;
  warning: GitWarning;
  changes: { total: number; added: number; modified: number; deleted: number; renamed: number };
  policy: { enabled: boolean; intervalMin: number; keep: number };
  nextSnapshotInMs: number;
}

export interface GitDiff {
  path: string;
  binary: boolean;
  truncated: boolean;
  text: string;
  added: number;
  removed: number;
}

export interface GitCommitFile {
  path: string;
  status: GitChangeStatus;
  insertions: number;
  deletions: number;
  binary: boolean;
}

export interface GitCommit {
  sha: string;
  author: string;
  date: string;
  message: string;
  filesChanged: number;
  insertions: number;
  deletions: number;
  kind: 'manual' | 'revert' | 'init';
  tags: string[];
}

export interface GitLogPage {
  total: number;
  items: GitCommit[];
}

export interface GitCommitDetail {
  commit: GitCommit;
  files: GitCommitFile[];
}

export interface GitSnapshot {
  ref: string;
  sha: string;
  createdAt: string;
  filesChanged: number;
  kind: 'snapshot';
}

export interface GitSnapshotPolicy {
  enabled: boolean;
  intervalMin: number;
  keep: number;
}

export interface GitCommitResult {
  sha: string;
  files: number;
  changedDuringCommit: boolean;
}

export interface GitInitResult {
  enabled: boolean;
  baseline: boolean;
  sha: string;
}

export interface GitRestoreResult {
  path: string;
  restoredFrom: string;
}

export interface GitRevertResult {
  newSha: string;
  reverted: string;
}

export interface GitTagResult {
  name: string;
  sha: string;
}

export interface GitCleanupResult {
  removedRefs: number;
  sizeMb: number;
}

/* ============================== 错误码 → 中文文案 ============================== */

/** 契约 data-model.md §10：错误码固定文案 */
export const GIT_ERR_MSG: Record<string, string> = {
  git_unavailable: '未检测到 Git。请先在部署机安装 Git for Windows，安装后重启服务端。',
  git_not_init: '尚未启用版本管理，请先启用后再操作。',
  git_busy: '正在执行其他版本操作，请稍后重试。',
  git_timeout: '版本操作超时，请稍后重试。',
  git_path_invalid: '文件路径不合法，或不在版本管理的纳入目录内。',
  git_nothing_to_commit: '没有可提交的改动。',
  git_commit_conflict: '操作存在冲突，已中止，工作区未被修改。',
  git_not_found: '找不到对应的提交、文件或里程碑。',
  git_dirty: '工作区状态不允许该操作（文件可能被占用或被再次修改）。',
  git_permission: '权限不足：该操作仅队长可执行。',
  git_tag_exists: '同名里程碑已存在。',
  git_limit: '文件或导出体积超过上限，请清理历史或分批导出。',
};

/** 体积/条数告警文案（FR-023） */
export const GIT_WARNING_MSG: Record<string, string> = {
  repo_too_large: '版本库体积接近上限：建议先导出备份，再由队长清理历史或重建仓库。',
  history_too_long: '历史提交数接近上限：建议先导出备份，再由队长清理自动快照或重建仓库。',
};

/** 把错误码翻译为可读文案；retryAfterMs 用于 git_busy 的等待提示 */
export function gitErrMsg(code: any, fallback?: string, retryAfterMs?: number): string {
  const c = String(code || '');
  const base = GIT_ERR_MSG[c] || String(fallback || '').trim() || (c ? `操作失败（${c}）` : '操作失败，请稍后重试。');
  if (c === 'git_busy' && Number(retryAfterMs) > 0) {
    return `${base}（约 ${Math.max(1, Math.round(Number(retryAfterMs) / 1000))} 秒后可重试）`;
  }
  return base;
}

/* ============================== 统一返回结构 ============================== */

export interface GitFailure {
  status: number;
  code: string;
  msg: string;
  data: any;
}

export type GitResult<T> = { ok: true; data: T } | ({ ok: false } & GitFailure);

const DEFAULT_TIMEOUT = 20_000;

async function readJson(res: Response): Promise<any> {
  const ct = res.headers.get('content-type') || '';
  try {
    if (ct.includes('application/json')) return await res.json();
    const text = await res.text();
    if (!text) return null;
    try { return JSON.parse(text); } catch { return null; }
  } catch { return null; }
}

async function call<T>(path: string, init: RequestInit = {}, timeoutMs = DEFAULT_TIMEOUT): Promise<GitResult<T>> {
  try {
    const res = await request(withLegacyAuth(path), { ...init, timeoutMs });
    const body = await readJson(res);
    if (res.ok && (!body || body.ok !== false)) {
      return { ok: true, data: (body || {}) as T };
    }
    if (!body) {
      // 空响应体：多为服务端尚未实现该路由（如 US3/US4 功能）或网关错误
      const msg = res.status === 404 || res.status === 405
        ? '当前服务端未提供该版本功能，请升级服务端后重试。'
        : res.status >= 500
          ? '服务端暂时不可用，请稍后重试。'
          : `请求失败（HTTP ${res.status}）。`;
      return { ok: false, status: res.status, code: '', msg, data: null };
    }
    const code = String(body?.error || body?.code || '');
    const retry = Number(body?.retryAfterMs) || 0;
    return {
      ok: false,
      status: res.status,
      code,
      msg: gitErrMsg(code, body?.msg, retry),
      data: body,
    };
  } catch (e: any) {
    const isApi = e instanceof ApiError;
    const timeout = isApi && e.status === 0 && /超时/.test(String(e.message || ''));
    return {
      ok: false,
      status: isApi ? e.status : 0,
      code: timeout ? 'git_timeout' : 'network',
      msg: timeout ? GIT_ERR_MSG.git_timeout : (e?.message || '网络错误，请检查连接后重试。'),
      data: null,
    };
  }
}

const JSON_HEADERS = { 'Content-Type': 'application/json' };

/* ============================== 宽容解析（字段缺失不崩） ============================== */

const num = (v: any): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

function str(v: any): string {
  return v == null ? '' : String(v);
}

export function normChangeStatus(v: any): GitChangeStatus {
  const s = String(v || '').toLowerCase();
  if (s === 'added' || s === 'modified' || s === 'deleted' || s === 'renamed') return s;
  return 'modified';
}

export function normCheck(j: any): GitCheck {
  return {
    available: !!j?.available,
    version: str(j?.version),
    enabled: !!j?.enabled,
    root: str(j?.root),
    include: Array.isArray(j?.include) ? j.include.map((x: any) => str(x)).filter(Boolean) : [],
    configEnabled: j?.configEnabled === undefined ? true : !!j.configEnabled,
  };
}

export function normStatus(j: any): GitStatus {
  const c = j?.changes || {};
  const p = j?.policy || {};
  const warning = j?.warning === 'repo_too_large' || j?.warning === 'history_too_long' ? j.warning : null;
  return {
    enabled: !!j?.enabled,
    branch: str(j?.branch) || 'main',
    commitCount: num(j?.commitCount),
    sizeMb: num(j?.sizeMb),
    warning,
    changes: {
      total: num(c.total),
      added: num(c.added),
      modified: num(c.modified),
      deleted: num(c.deleted),
      renamed: num(c.renamed),
    },
    policy: {
      enabled: p.enabled !== false,
      intervalMin: num(p.intervalMin) || 10,
      keep: num(p.keep) || 200,
    },
    nextSnapshotInMs: num(j?.nextSnapshotInMs),
  };
}

export function normChanges(j: any): GitChange[] {
  const arr: any[] = Array.isArray(j?.items) ? j.items
    : Array.isArray(j?.changes) ? j.changes
      : Array.isArray(j) ? j : [];
  return arr
    .map((x: any) => ({
      path: str(x?.path),
      status: normChangeStatus(x?.status),
      oldPath: x?.oldPath ? str(x.oldPath) : null,
      binary: !!x?.binary,
      size: num(x?.size),
      previewable: x?.previewable !== false,
    }))
    .filter((x) => !!x.path);
}

export function normDiff(j: any): GitDiff {
  return {
    path: str(j?.path),
    binary: !!j?.binary,
    truncated: !!j?.truncated,
    text: str(j?.text),
    added: num(j?.added),
    removed: num(j?.removed),
  };
}

function normCommit(x: any): GitCommit {
  const kind = x?.kind === 'revert' || x?.kind === 'init' ? x.kind : 'manual';
  return {
    sha: str(x?.sha),
    author: str(x?.author),
    date: str(x?.date),
    message: str(x?.message),
    filesChanged: num(x?.filesChanged),
    insertions: num(x?.insertions),
    deletions: num(x?.deletions),
    kind,
    tags: Array.isArray(x?.tags) ? x.tags.map((t: any) => str(t)).filter(Boolean) : [],
  };
}

export function normLog(j: any): GitLogPage {
  const arr: any[] = Array.isArray(j?.items) ? j.items : Array.isArray(j) ? j : [];
  return {
    total: num(j?.total),
    items: arr.map(normCommit),
  };
}

/** 后端若把 log 的 commit 对象直接放 items 里（同字段），复用 normCommit */
export function normCommitDetail(j: any): GitCommitDetail {
  const files: any[] = Array.isArray(j?.files) ? j.files : [];
  return {
    commit: normCommit(j?.commit || j),
    files: files.map((f: any) => ({
      path: str(f?.path),
      status: normChangeStatus(f?.status),
      insertions: num(f?.insertions),
      deletions: num(f?.deletions),
      binary: !!f?.binary,
    })),
  };
}

export function normSnapshots(j: any): GitSnapshot[] {
  const arr: any[] = Array.isArray(j?.items) ? j.items : Array.isArray(j) ? j : [];
  return arr.map((x: any) => ({
    ref: str(x?.ref),
    sha: str(x?.sha),
    createdAt: str(x?.createdAt),
    filesChanged: num(x?.filesChanged),
    kind: 'snapshot',
  }));
}

/* ============================== REST 方法 ============================== */

export const gitApi = {
  /** 能力探测（不鉴权也可访问） */
  check: () => call<GitCheck>('/api/git/check', {}, 10_000),

  /** 初始化仓库（owner） */
  init: () => call<GitInitResult>('/api/git/init', { method: 'POST', headers: JSON_HEADERS, body: '{}' }),

  status: () => call<GitStatus>('/api/git/status'),

  changes: (status: string = 'all') => call<{ items: GitChange[] }>(
    `/api/git/changes${status && status !== 'all' ? `?status=${encodeURIComponent(status)}` : ''}`,
  ),

  /** 未提交改动差异 */
  diff: (path: string, sha?: string) => call<GitDiff>(
    sha
      ? `/api/git/commit/${encodeURIComponent(sha)}/diff?path=${encodeURIComponent(path)}`
      : `/api/git/diff?path=${encodeURIComponent(path)}`,
  ),

  commit: (message: string, paths: string[]) => call<GitCommitResult>('/api/git/commit', {
    method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ message, paths }),
  }),

  log: (skip = 0, limit = 50) => call<GitLogPage>(
    `/api/git/log?skip=${Math.max(0, Math.floor(skip))}&limit=${Math.max(1, Math.floor(limit))}`,
  ),

  commitDetail: (sha: string) => call<GitCommitDetail>(`/api/git/commit/${encodeURIComponent(sha)}`),

  restore: (sha: string, path: string) => call<GitRestoreResult>('/api/git/restore', {
    method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ sha, path }),
  }),

  revert: (sha: string) => call<GitRevertResult>('/api/git/revert', {
    method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ sha }),
  }),

  snapshot: () => call<{ ref: string; sha: string; files: number }>('/api/git/snapshot', {
    method: 'POST', headers: JSON_HEADERS, body: '{}',
  }),

  snapshots: (limit = 20) => call<{ items: GitSnapshot[] }>(`/api/git/snapshots?limit=${Math.max(1, Math.floor(limit))}`),

  snapshotPolicy: (policy: Partial<GitSnapshotPolicy>) => call<{ policy: GitSnapshotPolicy }>('/api/git/snapshot/policy', {
    method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(policy),
  }),

  tag: (sha: string, name: string) => call<GitTagResult>('/api/git/tag', {
    method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ sha, name }),
  }),

  delTag: (name: string) => call<{ deleted: string }>(`/api/git/tag?name=${encodeURIComponent(name)}`, { method: 'DELETE' }),

  cleanup: (pruneSnapshots = true, gc = false) => call<GitCleanupResult>('/api/git/cleanup', {
    method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ pruneSnapshots, gc }),
  }),

  /** 导出下载地址（下载场景不好带 Authorization 头，token 放查询串） */
  exportUrl: (sha: string) => withAuthQuery(`/api/git/export/${encodeURIComponent(sha)}`),
};

/**
 * 导出某次提交的 zip：先 fetch 再落盘，以便把 404/413 等错误变成 Toast。
 * 注意：GET /api/git/export/:sha 走 withAuthQuery 鉴权（与共享下载一致）。
 */
export async function fetchExportZip(sha: string): Promise<GitResult<{ blob: Blob; filename: string }>> {
  try {
    const res = await fetch(withAuthQuery(`/api/git/export/${encodeURIComponent(sha)}`), {
      credentials: 'same-origin',
    });
    if (!res.ok) {
      const body = await readJson(res);
      const code = String(body?.error || body?.code || '');
      const msg = gitErrMsg(code, body?.msg);
      return { ok: false, status: res.status, code, msg, data: body };
    }
    const blob = await res.blob();
    const cd = res.headers.get('content-disposition') || '';
    const m = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(cd);
    let filename = m ? m[1].trim() : '';
    try { filename = decodeURIComponent(filename); } catch { /* 保留原值 */ }
    if (!filename) filename = `workspace-${str(sha).slice(0, 7)}.zip`;
    return { ok: true, data: { blob, filename } };
  } catch (e: any) {
    return { ok: false, status: 0, code: 'network', msg: '导出下载失败，请检查网络后重试。', data: null };
  }
}

/* ============================== 快照 / 里程碑展示辅助 ============================== */

/** refs/autosnap/20261119-103500 → 20261119-103500 */
export function snapLabel(ref: string): string {
  const s = str(ref);
  const i = s.lastIndexOf('/');
  return i >= 0 ? s.slice(i + 1) : s;
}

/** status.nextSnapshotInMs → 「下次约 N 分钟」；≤0 返回空串（不展示） */
export function nextSnapText(ms: number): string {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return '';
  const min = Math.max(1, Math.round(n / 60000));
  return `下次约 ${min} 分钟`;
}

/** 里程碑名称校验（前端先拦，服务端仍二次校验）：1~30 字，中文/字母/数字/-/_/.，且不以 - 开头 */
export function validateTagName(raw: string): string {
  const name = str(raw).trim();
  if (!name) return '请输入标签名称。';
  if (name.length > 30) return '标签名称最多 30 个字。';
  if (name.startsWith('-')) return '标签名称不能以 - 开头。';
  if (!/^[\w.\-\u4e00-\u9fa5]+$/.test(name)) return '标签只能包含中文、字母、数字、-、_ 和 .。';
  return '';
}

/* ============================== 展示辅助 ============================== */

export const GIT_STATUS_LABEL: Record<GitChangeStatus, string> = {
  added: '新增',
  modified: '修改',
  deleted: '删除',
  renamed: '重命名',
};

/** 状态短标签（契约布局里的 M/A/D/R） */
export const GIT_STATUS_LETTER: Record<GitChangeStatus, string> = {
  added: 'A',
  modified: 'M',
  deleted: 'D',
  renamed: 'R',
};

export function sha7(sha: string): string {
  return str(sha).slice(0, 7);
}

/** ISO 时间 → 本地时区「2026-11-19 10:30」；解析失败原样返回 */
export function fmtGitTime(iso: string): string {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 把 <span title> 用到的提交说明截断 */
export function shortMsg(msg: string, max = 60): string {
  const m = str(msg).replace(/\s+/g, ' ').trim();
  return m.length > max ? `${m.slice(0, max)}…` : m;
}

/* ============================== 页面 ↔ 导航联动 ============================== */

/** 版本页每次拿到 status 时派发，导航徽标据此立即同步（避免等 30s 轮询） */
export const GIT_STATUS_EVENT = 'mw:git-status';

export function notifyGitStatus(total: number): void {
  try {
    const n = Number(total);
    window.dispatchEvent(new CustomEvent(GIT_STATUS_EVENT, {
      detail: { total: Number.isFinite(n) && n > 0 ? Math.round(n) : 0 },
    }));
  } catch { /* 非浏览器环境忽略 */ }
}