export type WsMode = 'public' | 'lan';
export type WsStatus = 'stopped' | 'starting' | 'running' | 'stopping' | 'error' | 'archived';

export interface Workspace {
  id: string;
  name: string;
  dir: string;
  mode: WsMode;
  code: string;
  port: number | null;
  publicUrl: string;
  status: WsStatus;
  error: string;
  warning?: string;
  connecting?: boolean;
  retryAfter?: number;
  quickTunnel?: boolean;
  pid: number | null;
  startedAt: number | null;
  createdAt: string;
  archivedAt: string | null;
  archiveZip?: string;
  migrated?: boolean;
  kind?: string;
  competition?: boolean;
  materialsDir?: string;
  localUrl: string;
  guestPending?: number;
  guestOnline?: number;
  guestLink?: string;
}

export interface GuestRequest {
  id: string;
  name: string;
  note: string;
  ip: string;
  createdAt: number;
}

export interface GuestApproved extends GuestRequest {
  decidedAt: number;
  online: boolean;
  lastSeenAt: number;
}

export interface GuestDecided extends GuestRequest {
  action: 'reject' | 'revoke' | 'expired';
  at: number;
}

export interface GuestAdmin {
  ok: boolean;
  guestLink: string;
  running: boolean;
  pending: GuestRequest[];
  approved: GuestApproved[];
  decided: GuestDecided[];
}

export interface ServerSettings {
  runPolicy: 'auto' | 'owner' | 'all';
  runTimeoutSec: number | null;
  runConcurrency: number | null;
  runMaxOutputMb: number | null;
  tokenTtlHours: number | null;
  maxUploadMb: number | null;
  chunkMb: number | null;
  trashDays: number | null;
  auditKeepDays: number | null;
  gitEnabled: 'auto' | 'on' | 'off';
}

export interface ArchiveLocation {
  archiveDir: string;
  archiveFree: number;
}

export interface ServerInfo extends ArchiveLocation {
  version: string;
  controlPort: number;
  adminCodeFile: string;
  dataDir: string;
  root: string;
  defaultArchiveDir: string;
  competitionRoot?: string;
  rootFallback?: boolean;
  node: string;
  platform: string;
  pid: number;
  uptimeSec: number;
  lanIps: string[];
  cloudflared: { present: boolean; path?: string; size?: number };
  workspaces: number;
  archived: number;
  running: number;
}

export interface ServerSettingsResponse {
  ok: boolean;
  info: ServerInfo;
  settings: ServerSettings;
  defaults: Record<string, string | number>;
  ranges: Record<string, any>;
}

export interface CloudSsh {
  host: string;
  port: number;
  user: string;
  keyPath: string;
  adminPort: number;
}

export interface CloudSyncConfig {
  auto: boolean;
  intervalMin: number;
  conflictPolicy: 'newest' | 'local' | 'remote';
}

export type DeployTarget = { host: string; domain: string; user: string; port: number };
export type DeployAuth = { type: 'password'; password: string } | { type: 'key'; privateKey: string; passphrase?: string };
export type DeployMode = 'standalone' | 'proxy';
export interface DeployCheck {
  id: string;
  name: string;
  files: string[];
  skipped: string[];
  bytes: number;
  facts: {
    os: string; arch?: string; docker?: string; web: string; sites: string[];
    addresses?: string[]; matched?: boolean; dedicated?: boolean; canInstall?: boolean; reason?: string; free?: number;
  };
}
export interface DeployRecord {
  instance: string; app: string; mode: DeployMode; domain: string; host: string;
  username: string; port: number; workspace: string; volume: string; verifiedAt?: number; createdAt: number;
  backendPort?: number;
}
export interface DeployState {
  job: {
    running: boolean; instance: string; domain: string; mode: DeployMode; message: string;
    percent: number; error?: string; installed?: boolean; volume?: string;
  } | null;
  records: DeployRecord[];
}

export interface CloudConfig {
  publicBase: string;
  ssh: CloudSsh;
  adminCode: string;
  hasAdminCode?: boolean;
  sync: CloudSyncConfig;
}

export interface CloudSyncResult {
  ok: boolean;
  at?: number;
  durationMs?: number;
  error?: string;
  code?: string;
  blocked?: { reviewId?: string; local?: number; remote?: number; deletes?: number; baseCount?: number; msg?: string } | null;
  uploaded?: number;
  downloaded?: number;
  deletedLocal?: number;
  deletedRemote?: number;
  conflicts?: number;
  restored?: number;
  localRoot?: string;
  remoteRoot?: string;
  localFiles?: number;
  remoteFiles?: number;
}

export interface CloudStatus {
  running: boolean;
  lastAttemptAt?: number;
  lastSyncAt?: number;
  lastResult?: CloudSyncResult | null;
  logs?: string[];
  directMode?: boolean;
}

export interface CloudResponse {
  ok: boolean;
  config: CloudConfig;
  status: CloudStatus;
}

export interface CloudTestResponse {
  ok: boolean;
  remote?: { version?: string; root?: string; workspaces?: number; running?: number; archived?: number };
  elapsedMs?: number;
}

export interface HubState {
  ok: boolean;
  version: string;
  controlPort: number;
  adminCodeFile: string;
  root: string;
  /** 默认根目录不可写时，是否临时降级到数据目录下 */
  rootFallback?: boolean;
  competitionRoot?: string;
  archiveDir: string;
  workspaces: Workspace[];
  archived: Workspace[];
  disk: { free: number; total: number };
  archiveFree: number;
}

export class ApiError extends Error {
  status: number;
  code: string;
  constructor(message: string, status = 0, code = '') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** 读接口 / 轮询默认 8s：服务异常时尽快暴露「与服务断开」，避免请求堆积 */
export const REQUEST_TIMEOUT_MS = 8000;
/** 启动 / 停止 / 切模式 / 改名：要等子进程与隧道就绪 */
const ACTION_TIMEOUT_MS = 150_000;
/** 新建工作台：公网隧道首次约 10~30s */
const CREATE_TIMEOUT_MS = 180_000;
/** 归档：停止服务 + 压缩整个目录，大目录可能较久 */
const ARCHIVE_TIMEOUT_MS = 300_000;

async function request<T>(
  path: string,
  init: RequestInit = {},
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<T> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => {
    try { ctrl.abort(); } catch { /* noop */ }
  }, timeoutMs);

  const headers = new Headers(init.headers || {});
  if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');

  let res: Response;
  try {
    res = await fetch(`/api/admin${path}`, {
      credentials: 'include',
      cache: 'no-store',
      ...init,
      headers,
      signal: ctrl.signal,
    });
  } catch (e: any) {
    clearTimeout(timer);
    const aborted = e?.name === 'AbortError' || e?.name === 'TimeoutError';
    throw new ApiError(
      aborted
        ? `请求超时（${Math.round(timeoutMs / 1000)} 秒），请检查管理服务是否在运行`
        : '无法连接管理服务，请确认程序仍在运行',
      0,
      aborted ? 'timeout' : 'network',
    );
  }

  let data: any = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) {
    throw new ApiError(data?.msg || `请求失败（HTTP ${res.status}）`, res.status, data?.code || '');
  }
  return data as T;
}

export const api = {
  deployment: () => request<DeployState>('/deploy'),
  fingerprint: (target: DeployTarget) => request<{ fingerprint: string }>('/deploy/fingerprint',
    { method: 'POST', body: JSON.stringify(target) }, 23_000),
  inspectServer: (body: DeployTarget & { auth: DeployAuth; fingerprint: string; workspaceId: string }) =>
    request<DeployCheck>('/deploy/inspect', { method: 'POST', body: JSON.stringify(body) }, 180_000),
  installServer: (body: { auth: DeployAuth; planId: string; mode: DeployMode; code: string; installDocker: boolean; confirm: boolean; externalDns: boolean }) =>
    request<DeployState>('/deploy/start', { method: 'POST', body: JSON.stringify(body) }, 20_000),
  verifyServer: (instance: string) => request<{ domain: string; version: string }>('/deploy/verify',
    { method: 'POST', body: JSON.stringify({ instance }) }, 23_000),
  ping: () => request<{ ok: boolean; version: string }>('/ping'),
  login: (code: string) => request<{ ok: boolean; adminCodeFile: string }>('/login', { method: 'POST', body: JSON.stringify({ code }) }),
  logout: () => request<{ ok: boolean }>('/logout', { method: 'POST' }),
  state: () => request<HubState>('/state'),
  create: (body: { name: string; mode: WsMode; code?: string; competition?: boolean }) =>
    request<{ ok: boolean; ws: Workspace; publicUrl: string }>(
      '/workspaces',
      { method: 'POST', body: JSON.stringify(body) },
      CREATE_TIMEOUT_MS,
    ),
  uploadMaterials: async (id: string, files: File[]) => {
    const fd = new FormData();
    for (const f of files) fd.append('files', f, f.name);
    const res = await fetch(`/api/admin/workspaces/${id}/materials`, { method: 'POST', credentials: 'include', body: fd });
    let data: any = null;
    try { data = await res.json(); } catch { /* ignore */ }
    if (!res.ok) throw new ApiError(data?.msg || `上传失败（HTTP ${res.status}）`, res.status, data?.code || '');
    return data as { ok: boolean; dir: string; saved: string[] };
  },
  start: (id: string) =>
    request<{ ok: boolean; ws: Workspace }>(`/workspaces/${id}/start`, { method: 'POST' }, ACTION_TIMEOUT_MS),
  stop: (id: string) =>
    request<{ ok: boolean; ws: Workspace }>(`/workspaces/${id}/stop`, { method: 'POST' }, ACTION_TIMEOUT_MS),
  setMode: (id: string, mode: WsMode) =>
    request<{ ok: boolean; ws: Workspace }>(
      `/workspaces/${id}/mode`,
      { method: 'POST', body: JSON.stringify({ mode }) },
      ACTION_TIMEOUT_MS,
    ),
  rename: (id: string, name: string) =>
    request<{ ok: boolean; ws: Workspace }>(
      `/workspaces/${id}/rename`,
      { method: 'POST', body: JSON.stringify({ name }) },
      ACTION_TIMEOUT_MS,
    ),
  archive: (id: string, archiveDir: string) =>
    request<{ ok: boolean; ws: Workspace; zipPath: string }>(
      `/workspaces/${id}/archive`,
      { method: 'POST', body: JSON.stringify({ archiveDir }) },
      ARCHIVE_TIMEOUT_MS,
    ),
  forget: (id: string) => request<{ ok: boolean }>(`/workspaces/${id}/forget`, { method: 'POST' }, ACTION_TIMEOUT_MS),
  adopt: () =>
    request<{ ok: boolean; count: number; adopted: { id: string; name: string }[] }>(
      '/workspaces/adopt',
      { method: 'POST' },
      ACTION_TIMEOUT_MS,
    ),
  logs: (id: string, type: 'server' | 'tunnel') =>
    request<{ ok: boolean; file: string; text: string }>(`/workspaces/${id}/logs?type=${type}&tail=300`),
  openFolder: (id?: string, which: 'workspace' | 'root' = 'workspace') =>
    request<{ ok: boolean; dir: string }>('/open-folder', { method: 'POST', body: JSON.stringify({ id, which }) }),
  guests: (id: string) => request<GuestAdmin>(`/workspaces/${id}/guests`),
  guestDecision: (id: string, requestId: string, action: 'approve' | 'reject' | 'revoke') =>
    request<{ ok: boolean; action: string; rid: string }>(
      `/workspaces/${id}/guests/decision`,
      { method: 'POST', body: JSON.stringify({ requestId, action }) },
    ),
  settings: () => request<ServerSettingsResponse>('/settings'),
  browseArchive: (dir: string | null) =>
    request<{ dir: string; parent: string | null; folders: {name:string;path:string}[] }>(
      '/settings/archive/browse', { method: 'POST', body: JSON.stringify({ dir }) }, 15_000),
  saveArchiveDir: (archiveDir: string) =>
    request<ArchiveLocation>('/settings/archive', { method: 'POST', body: JSON.stringify({ archiveDir }) }, 30_000),
  saveSettings: (settings: ServerSettings) =>
    request<{ ok: boolean; settings: ServerSettings; running: number; msg?: string }>(
      '/settings',
      { method: 'POST', body: JSON.stringify({ settings }) },
      30_000,
    ),
  changeAdminCode: (code: string) =>
    request<{ ok: boolean; changed: boolean; adminCodeFile?: string }>(
      '/admin-code',
      { method: 'POST', body: JSON.stringify({ code }) },
      30_000,
    ),
  cloud: () => request<CloudResponse>('/cloud'),
  saveCloud: (cloud: Partial<CloudConfig>) =>
    request<CloudResponse>('/cloud', { method: 'POST', body: JSON.stringify({ cloud }) }, 20_000),
  testCloud: (cloud: CloudConfig) =>
    request<CloudTestResponse>('/cloud/test', { method: 'POST', body: JSON.stringify({ cloud }) }, 45_000),
  cloudReview: (id: string) =>
    request<{ id: string; files: { side: 'local' | 'remote'; path: string }[] }>(`/cloud/review/${encodeURIComponent(id)}`),
  syncCloud: (reviewId?: string) =>
    request<{ ok: boolean; started: boolean; status: CloudStatus }>(
      '/cloud/sync',
      { method: 'POST', body: JSON.stringify({ force: !!reviewId, reviewId }) },
      20_000,
    ),
  cloudStatus: () => request<CloudResponse>('/cloud/status', {}, 10_000),
};

export function fmtBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '未知';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(v >= 10 || i === 0 ? 0 : 1)} ${units[i]}`;
}

export function randomCode(len = 6): string {
  const digits = '0123456789';
  let s = '';
  for (let i = 0; i < len; i++) s += digits[Math.floor(Math.random() * 10)];
  return s;
}

export function statusText(s: WsStatus): string {
  switch (s) {
    case 'running': return '运行中';
    case 'starting': return '启动中';
    case 'stopping': return '停止中';
    case 'error': return '异常';
    case 'archived': return '已归档';
    default: return '已停止';
  }
}
