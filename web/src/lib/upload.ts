/**
 * upload.ts —— 共享文件分片断点续传上传器（v0.4.0）
 *
 * 契约（docs/接口契约-v0.4.md 第 6.2 节）：
 *   POST   /api/share/upload/init    { dir, name, size, fingerprint } -> { ok, uploadId, offset, chunkSize, name, dir, resume }
 *   PUT    /api/share/upload/chunk?uploadId=&offset=  原始字节 -> { ok, offset, received }；offset 不一致返回 409 { offset }
 *   POST   /api/share/upload/complete { uploadId }      -> { ok, path, name, size }
 *   GET    /api/share/upload/status  ?uploadId= 或 ?fingerprint=&dir=&name=&size=
 *   DELETE /api/share/upload/abort   ?uploadId=
 *
 * 特性：进度回调、取消、单分片 3 次重试（指数退避）、409 按服务端 offset 续传。
 * 降级：服务端尚未实现分片接口（404/405/501）时自动退回旧的 multer 单次上传，旧服务端上传不受影响。
 */
import { api, ApiError, getSession, request, withAuthQuery } from './session';

export type UploadPhase = 'init' | 'uploading' | 'complete' | 'done' | 'fallback';

export interface UploadProgress {
  phase: UploadPhase;
  loaded: number;
  total: number;
  percent: number;
  /** 是否命中断点续传（服务端已有部分分片） */
  resumed: boolean;
  chunkIndex: number;
  chunkCount: number;
  uploadId?: string;
}

export interface UploadResult {
  ok: true;
  name: string;
  path: string;
  size: number;
  resumed: boolean;
  /** true = 走了旧的整体上传接口（服务端不支持分片） */
  legacy: boolean;
  uploadId?: string;
}

export interface UploadOptions {
  dir?: string;
  signal?: AbortSignal;
  onProgress?: (p: UploadProgress) => void;
  /** 默认 size-lastModified-name */
  fingerprint?: string;
  /** 服务端未返回 chunkSize 时的兜底分片大小（MB），默认 4 */
  chunkMb?: number;
}

export class UploadCancelled extends Error {
  constructor() { super('已取消上传'); this.name = 'UploadCancelled'; }
}

export class UploadError extends Error {
  readonly status: number;
  constructor(message: string, status = 0) {
    super(message);
    this.name = 'UploadError';
    this.status = status;
  }
}

interface InitResp {
  ok?: boolean;
  uploadId?: string;
  offset?: number;
  chunkSize?: number;
  name?: string;
  dir?: string;
  resume?: boolean;
  msg?: string;
}

interface StatusResp {
  ok?: boolean;
  uploadId?: string | null;
  offset?: number;
  size?: number;
  name?: string;
  dir?: string;
  msg?: string;
}

const MB = 1024 * 1024;
const DEFAULT_CHUNK = 4 * MB;
const MIN_CHUNK = 256 * 1024;
const MAX_CHUNK = 16 * MB;
const MAX_CHUNK_CORRECTIONS = 8;

export function fingerprintOf(file: File): string {
  return `${file.size}-${file.lastModified || 0}-${file.name}`;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new UploadCancelled()); return; }
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      signal?.removeEventListener('abort', onAbort);
      reject(new UploadCancelled());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new UploadCancelled();
}

function clampChunk(n: number): number {
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_CHUNK;
  return Math.max(MIN_CHUNK, Math.min(MAX_CHUNK, Math.floor(n)));
}

async function safeJson(res: Response): Promise<any> {
  try { return await res.json(); } catch { return null; }
}

function toUploadError(e: unknown, fallback: string): UploadError {
  if (e instanceof UploadCancelled) return e as any;
  if (e instanceof UploadError) return e;
  if (e instanceof ApiError) return new UploadError(e.message || fallback, e.status);
  const msg = (e as any)?.message;
  return new UploadError(String(msg || fallback));
}

/** 服务端没有分片上传接口（旧版本）时判定为可降级 */
function isUnsupported(e: unknown): boolean {
  if (e instanceof ApiError) {
    if ([404, 405, 501, 502].includes(e.status)) return true;
    if (e.status === 400 && /not found|not implemented|unsupported|未知接口|不支持|未实现/i.test(e.message)) return true;
  }
  return false;
}

function joinPath(dir: string, name: string): string {
  return dir ? `${dir}/${name}` : name;
}

/**
 * 上传单个文件（分片断点续传，失败自动降级为旧接口）
 * @throws UploadCancelled / UploadError
 */
export async function uploadFile(file: File, opts: UploadOptions = {}): Promise<UploadResult> {
  const total = file.size;
  const dir = (opts.dir || '').replace(/^\/+|\/+$/g, '');
  const fingerprint = opts.fingerprint || fingerprintOf(file);
  throwIfAborted(opts.signal);

  const fallbackChunk = clampChunk((opts.chunkMb || 4) * MB);
  const emit = (phase: UploadPhase, loaded: number, extra: Partial<UploadProgress> = {}) => {
    const safeLoaded = Math.max(0, Math.min(total || 1, loaded));
    opts.onProgress?.({
      phase,
      loaded: safeLoaded,
      total,
      percent: total > 0 ? Math.round((safeLoaded / total) * 100) : 100,
      resumed: false,
      chunkIndex: 0,
      chunkCount: 0,
      ...extra,
    });
  };

  emit('init', 0);

  let init: InitResp | null = null;
  try {
    init = await api<InitResp>('/api/share/upload/init', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dir, name: file.name, size: total, fingerprint }),
      timeoutMs: 20_000,
      signal: opts.signal,
    });
  } catch (e) {
    if (e instanceof UploadCancelled || opts.signal?.aborted) throw new UploadCancelled();
    if (isUnsupported(e)) return legacyUpload(file, opts, dir, emit);
    throw toUploadError(e, '初始化上传失败');
  }

  // 服务端返回了非 JSON（例如旧版本把未知接口当静态资源返回 index.html）→ 降级
  if (!init || typeof init !== 'object' || !init.uploadId) {
    return legacyUpload(file, opts, dir, emit);
  }

  const uploadId = String(init.uploadId);
  const chunkSize = clampChunk(Number(init.chunkSize) || fallbackChunk);
  const finalName = String(init.name || file.name);
  const chunkCount = Math.max(1, Math.ceil(total / Math.max(1, chunkSize)));
  let offset = Math.max(0, Math.min(total, Number(init.offset) || 0));
  const resumed = offset > 0 || !!init.resume;
  let corrections = 0;

  emit('uploading', offset, { resumed, chunkCount, uploadId, chunkIndex: Math.floor(offset / chunkSize) });

  try {
    while (offset < total) {
      throwIfAborted(opts.signal);
      const end = Math.min(total, offset + chunkSize);
      const chunk = file.slice(offset, end);
      const url = `/api/share/upload/chunk?uploadId=${encodeURIComponent(uploadId)}&offset=${offset}`;
      let advanced = false;
      let lastErr: unknown = null;

      for (let attempt = 0; attempt < 3 && !advanced; attempt++) {
        if (attempt > 0) await sleep(300 * 2 ** (attempt - 1) + Math.random() * 200, opts.signal);
        throwIfAborted(opts.signal);

        let res: Response;
        try {
          res = await request(url, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/octet-stream' },
            body: chunk,
            timeoutMs: 120_000,
            signal: opts.signal,
          });
        } catch (e) {
          if (e instanceof UploadCancelled || opts.signal?.aborted) throw new UploadCancelled();
          lastErr = e;
          continue; // 网络错误重试
        }

        // 409：服务端已收字节数与我们不一致 → 按服务端 offset 续传（不消耗重试次数，回到外层重新切片）
        if (res.status === 409) {
          const j = await safeJson(res);
          const serverOffset = Number(j?.offset);
          if (!Number.isFinite(serverOffset) || serverOffset < 0) {
            throw new UploadError('分片偏移不一致，且服务端未返回 offset', 409);
          }
          if (++corrections > MAX_CHUNK_CORRECTIONS) {
            throw new UploadError('断点续传偏移反复不一致，请稍后重试或取消后重新上传', 409);
          }
          offset = Math.min(total, serverOffset);
          emit('uploading', offset, {
            resumed: true, chunkCount, uploadId, chunkIndex: Math.floor(offset / chunkSize),
          });
          advanced = true; // 外层 while 重新按新 offset 切片
          break;
        }

        if (!res.ok) {
          const j = await safeJson(res);
          const msg = (j && (j.msg || j.message)) || `上传分片失败（HTTP ${res.status}）`;
          const err = new UploadError(String(msg), res.status);
          if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) throw err;
          lastErr = err;
          continue; // 5xx/408/429 重试
        }

        const j = await safeJson(res);
        const next = Number(j?.offset);
        offset = Number.isFinite(next) && next > offset ? Math.min(total, next) : end;
        advanced = true;
        emit('uploading', offset, {
          resumed, chunkCount, uploadId, chunkIndex: Math.min(chunkCount, Math.floor(offset / chunkSize)),
        });
      }

      if (!advanced) throw toUploadError(lastErr, '上传分片失败（已重试 3 次）');
    }

    emit('complete', total, { resumed, chunkCount, uploadId, chunkIndex: chunkCount });
    const fin = await api<any>('/api/share/upload/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uploadId }),
      timeoutMs: 60_000,
      signal: opts.signal,
    });
    const name = String(fin?.name || finalName);
    const path = String(fin?.path || joinPath(init.dir ?? dir, name));
    emit('done', total, { resumed, chunkCount, uploadId, chunkIndex: chunkCount });
    return {
      ok: true,
      name,
      path,
      size: Number(fin?.size) || total,
      resumed,
      legacy: false,
      uploadId,
    };
  } catch (e) {
    if (e instanceof UploadCancelled || opts.signal?.aborted) {
      abortUpload(uploadId).catch(() => { /* noop */ });
      throw new UploadCancelled();
    }
    if (e instanceof ApiError && e.status === 401) throw e;
    throw toUploadError(e, '上传失败');
  }
}

/** 旧接口兜底上传（multer 整体上传），用 XHR 以便拿到进度 */
function legacyUpload(
  file: File,
  opts: UploadOptions,
  dir: string,
  emit: (phase: UploadPhase, loaded: number, extra?: Partial<UploadProgress>) => void,
): Promise<UploadResult> {
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) { reject(new UploadCancelled()); return; }
    const url = withAuthQuery('/api/share/upload', dir ? { dir } : undefined);
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url, true);
    const s = getSession();
    if (s?.token) xhr.setRequestHeader('Authorization', `Bearer ${s.token}`);

    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) emit('fallback', e.loaded, { chunkCount: 1 });
    };
    xhr.onload = () => {
      let j: any = null;
      try { j = JSON.parse(xhr.responseText); } catch { /* noop */ }
      if (xhr.status >= 200 && xhr.status < 300 && j?.ok) {
        const name = String(j.name || file.name);
        emit('done', file.size, { chunkCount: 1 });
        resolve({
          ok: true,
          name,
          path: String(j.path || joinPath(dir, name)),
          size: Number(j.size) || file.size,
          resumed: false,
          legacy: true,
        });
      } else {
        reject(new UploadError(String(j?.msg || `上传失败（HTTP ${xhr.status}）`), xhr.status));
      }
    };
    xhr.onerror = () => reject(new UploadError('网络错误，上传中断'));
    xhr.onabort = () => reject(new UploadCancelled());

    if (opts.signal) {
      opts.signal.addEventListener('abort', () => { try { xhr.abort(); } catch { /* noop */ } }, { once: true });
    }

    const fd = new FormData();
    fd.append('file', file);
    xhr.send(fd);
  });
}

/** 主动放弃某个分片上传（删除服务端 .part 与元数据）；尽力而为，不抛错 */
export async function abortUpload(uploadId: string): Promise<void> {
  if (!uploadId) return;
  try {
    await request(`/api/share/upload/abort?uploadId=${encodeURIComponent(uploadId)}`, {
      method: 'DELETE',
      timeoutMs: 8000,
    });
  } catch { /* 后台清理会兜底 */ }
}

/** 查询断点状态（续传前展示「已有 37% 可续传」时使用） */
export async function queryUploadStatus(input: {
  uploadId?: string;
  fingerprint?: string;
  dir?: string;
  name?: string;
  size?: number;
}): Promise<StatusResp | null> {
  try {
    const params: Record<string, string | number | undefined> = {
      uploadId: input.uploadId,
      fingerprint: input.fingerprint,
      dir: input.dir,
      name: input.name,
      size: input.size,
    };
    return await api<StatusResp>(withAuthQuery('/api/share/upload/status', params), { timeoutMs: 8000 });
  } catch {
    return null;
  }
}