/**
 * net.ts —— 服务器公开信息 / 网络信息（接入页数据源）
 *
 * 设计原则：**任何失败都不能让登录页白屏**。
 * - fetchServerInfo() 永不抛错，失败时返回 degraded 数据（登录框照常可用）；
 * - fetchNetInfo() 需要 token，抛错由接入页自行降级展示缓存。
 */
import { api, ApiError, K_NET, request } from './session';

export type NetMode = 'lan' | 'wan';

export interface ServerInfo {
  ok: boolean;
  version: string;
  mode: NetMode;
  publicUrl: string;
  joinUrl: string;
  /** 多工作台：管理页地址（由管家注入；普通 npm start 时为空） */
  controlUrl?: string;
  tls: boolean;
  needsLogin: boolean;
  features: string[];
  serverTime: number;
  /** true = 请求失败（服务端未就绪 / 网络不通），页面按降级信息展示 */
  degraded: boolean;
  error?: string;
}

export interface ShareSMB {
  enabled: boolean;
  paths: string[];
}

export interface UploadCaps {
  maxFileMb: number;
  chunkMb: number;
  resumable: boolean;
}

/** P0：运行策略。owner=仅队长可运行（公网默认），all=所有人可运行（局域网默认） */
export type RunPolicy = 'all' | 'owner';

export interface RunCaps {
  policy: RunPolicy;
  /** 单次运行超时（ms），0 表示未知/未限制 */
  timeoutMs: number;
  /** 单会话输出上限（MB），0 表示未知 */
  maxOutputMb: number;
}

export function normRunPolicy(v: any): RunPolicy {
  return v === 'owner' ? 'owner' : 'all';
}

export const DEFAULT_RUN: RunCaps = { policy: 'all', timeoutMs: 0, maxOutputMb: 0 };

export interface NetInfo {
  ok: boolean;
  version: string;
  mode: NetMode;
  publicUrl: string;
  joinUrl: string;
  lanUrls: string[];
  port: number;
  tls: boolean;
  serverTime: number;
  uptimeSec: number;
  share: { root: string; smb: ShareSMB };
  upload: UploadCaps;
  /** P0：运行策略（服务端未实现时默认 all） */
  run: RunCaps;
  /** P0：回收站保留天数（0=未知） */
  trashDays: number;
  /** 服务端能力列表（含 trash/audit/run-policy 等） */
  features: string[];
  limits: { maxWsPerIp: number; loginLockedFor: number };
  /** 来自本地缓存或请求失败时为 true */
  degraded?: boolean;
  error?: string;
}

export const DEFAULT_UPLOAD: UploadCaps = { maxFileMb: 4096, chunkMb: 4, resumable: true };

export function guessMode(): NetMode {
  try {
    return location.protocol === 'https:' ? 'wan' : 'lan';
  } catch {
    return 'lan';
  }
}

export function normMode(v: any): NetMode {
  return v === 'wan' ? 'wan' : v === 'lan' ? 'lan' : guessMode();
}

export function normalizeServerInfo(j: any): ServerInfo {
  return {
    ok: j?.ok !== false,
    version: String(j?.version ?? '未知'),
    mode: normMode(j?.mode),
    publicUrl: String(j?.publicUrl || ''),
    joinUrl: String(j?.joinUrl || j?.publicUrl || ''),
    controlUrl: String(j?.controlUrl || ''),
    tls: typeof j?.tls === 'boolean' ? j.tls : location.protocol === 'https:',
    needsLogin: j?.needsLogin !== false,
    features: Array.isArray(j?.features) ? j.features.map((x: any) => String(x)) : [],
    serverTime: Number(j?.serverTime) || Date.now(),
    degraded: false,
  };
}

/** 服务端未就绪时的降级信息：登录框仍然可用 */
export function degradedServerInfo(reason: string): ServerInfo {
  let origin = '';
  try { origin = location.origin; } catch { /* noop */ }
  return {
    ok: false,
    version: '未知',
    mode: guessMode(),
    publicUrl: '',
    joinUrl: origin,
    tls: guessMode() === 'wan',
    needsLogin: true,
    features: [],
    serverTime: Date.now(),
    degraded: true,
    error: reason,
  };
}

/** 拉取公开服务器信息；失败返回降级对象（不抛错） */
export async function fetchServerInfo(): Promise<ServerInfo> {
  try {
    const res = await request('/api/server/info', { auth: false, timeoutMs: 6000, cache: 'no-store' });
    if (!res.ok) throw new ApiError(res.status, `HTTP ${res.status}`);
    const j = await res.json();
    return normalizeServerInfo(j);
  } catch (e: any) {
    return degradedServerInfo(e?.message || '无法获取服务器信息');
  }
}

export function normalizeNetInfo(j: any): NetInfo {
  const share = j?.share || {};
  const smb = share?.smb || {};
  const upload = j?.upload || {};
  const run = j?.run || {};
  return {
    ok: j?.ok !== false,
    version: String(j?.version ?? '未知'),
    mode: normMode(j?.mode),
    publicUrl: String(j?.publicUrl || ''),
    joinUrl: String(j?.joinUrl || j?.publicUrl || ''),
    lanUrls: Array.isArray(j?.lanUrls) ? j.lanUrls.map((x: any) => String(x)) : [],
    port: Number(j?.port) || Number(location.port) || (location.protocol === 'https:' ? 443 : 80),
    tls: typeof j?.tls === 'boolean' ? j.tls : location.protocol === 'https:',
    serverTime: Number(j?.serverTime) || Date.now(),
    uptimeSec: Number(j?.uptimeSec) || 0,
    share: {
      root: String(share?.root || ''),
      smb: {
        enabled: !!smb?.enabled,
        paths: Array.isArray(smb?.paths) ? smb.paths.map((x: any) => String(x)) : [],
      },
    },
    upload: {
      maxFileMb: Number(upload?.maxFileMb) || DEFAULT_UPLOAD.maxFileMb,
      chunkMb: Number(upload?.chunkMb) || DEFAULT_UPLOAD.chunkMb,
      resumable: upload?.resumable !== false,
    },
    run: {
      // 兼容两种位置：顶层 runPolicy/runTimeoutMs，或 run:{policy,timeoutMs}
      policy: normRunPolicy(j?.runPolicy ?? run?.policy),
      timeoutMs: Number(j?.runTimeoutMs ?? run?.timeoutMs) || 0,
      maxOutputMb: Number(j?.runMaxOutputMb ?? run?.maxOutputMb) || 0,
    },
    trashDays: Number(j?.trashDays ?? run?.trashDays) || 0,
    features: Array.isArray(j?.features) ? j.features.map((x: any) => String(x)) : [],
    limits: {
      maxWsPerIp: Number(j?.limits?.maxWsPerIp) || 20,
      loginLockedFor: Number(j?.limits?.loginLockedFor) || 0,
    },
  };
}

/** 拉取网络信息（需 token）；失败抛 ApiError，由调用方降级 */
export async function fetchNetInfo(): Promise<NetInfo> {
  const j = await api<any>('/api/net/info', { timeoutMs: 8000, cache: 'no-store' });
  const info = normalizeNetInfo(j);
  saveNetCache(info);
  return info;
}

export function saveNetCache(info: NetInfo): void {
  try { localStorage.setItem(K_NET, JSON.stringify(info)); } catch { /* noop */ }
}

export function readNetCache(): NetInfo | null {
  try {
    const raw = localStorage.getItem(K_NET);
    if (!raw) return null;
    const o = JSON.parse(raw);
    if (!o || typeof o !== 'object') return null;
    return { ...normalizeNetInfo(o), degraded: true };
  } catch {
    return null;
  }
}

/** 对外地址（优先公网，其次局域网，最后当前 origin） */
export function bestJoinUrl(info: NetInfo | null): string {
  if (info?.publicUrl) return info.publicUrl;
  if (info?.lanUrls?.length) return info.lanUrls[0];
  try { return location.origin; } catch { return ''; }
}

export function modeLabel(mode: NetMode): string {
  return mode === 'wan' ? '公网模式' : '局域网模式';
}