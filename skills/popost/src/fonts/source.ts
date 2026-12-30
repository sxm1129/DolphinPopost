/**
 * Where a font library file comes from: the Skill's own `assets/fonts/` when it is there (a checkout, the web host), else
 * the download cache, else the public font bucket `<base>/<version>/<path>` (and then into the cache). A custom host
 * base uses its same-origin proxy's `@<version>` route. Downloads are
 * verified against the hashes in `palette.json` before anything is kept.
 */
import { networkReason } from '../core/error-text';
import { isFile, sha256, writeAtomic } from '../core/util';
import { msg } from '../i18n';
import { isLoopbackHost, isPrivateOrMetadataHost } from '../providers/base';
import { timeoutSignal } from '../providers/time';
import type { Runtime } from '../runtime';
import { FontError, type FontLibrary } from './palette';

export const DEFAULT_FONT_BASE_URL = 'https://static.popost.ai/fonts/popost';
export const FONT_DOWNLOAD_TIMEOUT_MS = 30_000;
export const MAX_FONT_ASSET_BYTES = 32 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export interface FontDownloadOptions {
  timeoutMs?: number;
  maxBytes?: number;
}

class ResponseTooLargeError extends Error {
  constructor(readonly limit: number) {
    super(`response exceeds ${limit} byte limit`);
  }
}

const abortErrorOf = (signal: AbortSignal): Error => {
  if (signal.reason instanceof Error) return signal.reason;
  const err = new Error('The operation was aborted.');
  err.name = 'AbortError';
  return err;
};

const readCappedWithSignal = async (response: Response, limit: number, signal: AbortSignal): Promise<Uint8Array> => {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > limit) {
    await response.body?.cancel().catch(() => undefined);
    throw new ResponseTooLargeError(limit);
  }
  if (signal.aborted) {
    await response.body?.cancel().catch(() => undefined);
    throw abortErrorOf(signal);
  }
  const reader = response.body?.getReader();
  if (!reader) {
    const buf = await new Promise<ArrayBuffer>((resolve, reject) => {
      const onAbort = () => reject(abortErrorOf(signal));
      signal.addEventListener('abort', onAbort, { once: true });
      response.arrayBuffer().then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
    });
    if (buf.byteLength > limit) throw new ResponseTooLargeError(limit);
    return new Uint8Array(buf);
  }
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => {
      reject(abortErrorOf(signal));
      void reader.cancel().catch(() => undefined);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
  aborted.catch(() => undefined);
  try {
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), aborted]);
      if (signal.aborted) throw abortErrorOf(signal);
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => undefined);
        throw new ResponseTooLargeError(limit);
      }
      chunks.push(value);
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
    try {
      reader.releaseLock();
    } catch {
      /* pending read/cancel still draining */
    }
  }
};

const cacheRoot = (rt: Runtime): string | null => {
  if (rt.env.POPOST_CACHE_DIR) return rt.env.POPOST_CACHE_DIR;
  const home = rt.env.HOME || rt.env.USERPROFILE;
  return home ? rt.path.join(home, '.cache', 'popost') : null;
};

const validateRelPath = (relPath: string): string[] => {
  const parts = relPath.split('/');
  if (!parts.length || parts.some((part) => !part || part === '.' || part === '..' || /[\\\0?#]/.test(part))) {
    throw new FontError(msg(`invalid font asset path: ${relPath}`, `非法的字体文件路径：${relPath}`));
  }
  return parts;
};

const validateFontUrl = (rawUrl: string, allowLoopbackHttp: boolean): URL => {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new FontError(msg(`invalid font URL: ${rawUrl}`, `字库地址无效：${rawUrl}`));
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new FontError(msg(`unsupported font URL scheme ${parsed.protocol} (only http/https allowed): ${rawUrl}`, `不支持的字库地址协议 ${parsed.protocol}（仅允许 http/https）：${rawUrl}`));
  }
  const loopback = isLoopbackHost(parsed.hostname);
  if (!loopback && isPrivateOrMetadataHost(parsed.hostname)) {
    throw new FontError(msg(`font URL host ${parsed.hostname} is not allowed (private or metadata host)`, `不允许访问私网或元数据地址：${parsed.hostname}`));
  }
  if (parsed.protocol === 'http:' && (!loopback || !allowLoopbackHttp)) {
    throw new FontError(msg(`font URL must use https (http is allowed only for loopback): ${rawUrl}`, `字库地址必须使用 https（http 仅允许本机回环地址）：${rawUrl}`));
  }
  return parsed;
};

const resolveFontBase = (rt: Runtime): string => {
  const raw = (rt.env.POPOST_FONT_BASE_URL?.trim() || DEFAULT_FONT_BASE_URL).replace(/\/+$/, '');
  const parsed = validateFontUrl(raw, true);
  if (parsed.search || parsed.hash) {
    throw new FontError(msg(`font base URL must not contain query or fragment: ${raw}`, `字库地址不能包含查询参数或锚点：${raw}`));
  }
  return parsed.href.replace(/\/+$/, '');
};

const cachePathFor = (rt: Runtime, lib: FontLibrary, base: string, parts: readonly string[]): string | null => {
  const root = cacheRoot(rt);
  if (!root) return null;
  const bucket = base === DEFAULT_FONT_BASE_URL ? lib.digest : `${lib.digest}-${sha256(base).slice(0, 12)}`;
  return rt.path.join(root, 'fonts', bucket, ...parts);
};

const download = async (
  rt: Runtime,
  lib: FontLibrary,
  base: string,
  relPath: string,
  parts: readonly string[],
  options: FontDownloadOptions = {},
): Promise<Uint8Array> => {
  // The public bucket stores version directories without the @ used by the web host's same-origin proxy.
  const version = base === DEFAULT_FONT_BASE_URL ? lib.digest : `@${lib.digest}`;
  const initial = validateFontUrl(`${base}/${version}/${parts.join('/')}`, true);
  const initialLoopback = isLoopbackHost(initial.hostname);
  const timeoutMs = options.timeoutMs ?? FONT_DOWNLOAD_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? MAX_FONT_ASSET_BYTES;
  const signal = timeoutSignal(rt, timeoutMs);
  let current = initial;
  let response: Response | undefined;
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      response = await rt.fetch(current.href, { redirect: 'manual', signal });
      if (!REDIRECT_STATUSES.has(response.status)) break;
      await response.body?.cancel().catch(() => undefined);
      const location = response.headers.get('location');
      if (!location || hop === MAX_REDIRECTS) {
        throw new FontError(
          msg(
            `cannot download font file ${relPath} (too many or invalid redirects): ${current.href}`,
            `无法下载字体文件 ${relPath}（重定向过多或无效）：${current.href}`,
          ),
        );
      }
      const next = validateFontUrl(new URL(location, current.href).href, initialLoopback);
      if (current.protocol === 'https:' && next.protocol === 'http:') {
        throw new FontError(
          msg(
            `cannot download font file ${relPath} (redirect from https to http is refused): ${next.href}`,
            `无法下载字体文件 ${relPath}（拒绝从 https 重定向到 http）：${next.href}`,
          ),
        );
      }
      if (!initialLoopback && isLoopbackHost(next.hostname)) {
        throw new FontError(
          msg(
            `cannot download font file ${relPath} (redirect to loopback host is refused): ${next.href}`,
            `无法下载字体文件 ${relPath}（拒绝重定向到本机回环地址）：${next.href}`,
          ),
        );
      }
      current = next;
    }
  } catch (error) {
    if (error instanceof FontError) throw error;
    const reason = networkReason(error, current.href);
    throw new FontError(msg(`cannot download font file ${relPath} (${current.href}): ${reason}`, `无法下载字体文件 ${relPath}（${current.href}）：${reason}`));
  }
  if (!response || !response.ok) {
    await response?.body?.cancel().catch(() => undefined);
    throw new FontError(msg(`cannot download font file ${relPath} (HTTP ${response?.status ?? 0}): ${current.href}`, `无法下载字体文件 ${relPath}（HTTP ${response?.status ?? 0}）：${current.href}`));
  }
  try {
    return await readCappedWithSignal(response, maxBytes, signal);
  } catch (error) {
    if (error instanceof FontError) throw error;
    if (error instanceof ResponseTooLargeError) {
      throw new FontError(
        msg(
          `cannot download font file ${relPath} (response exceeds ${maxBytes} byte limit): ${current.href}`,
          `无法下载字体文件 ${relPath}（响应超过 ${maxBytes} 字节上限）：${current.href}`,
        ),
      );
    }
    const reason = networkReason(error, current.href);
    throw new FontError(msg(`cannot download font file ${relPath} (${current.href}): ${reason}`, `无法下载字体文件 ${relPath}（${current.href}）：${reason}`));
  }
};

/** The bytes of `relPath` (relative to the font library root, forward slashes); `hash` is checked when given. */
export const readFontAsset = async (
  rt: Runtime,
  lib: FontLibrary,
  relPath: string,
  hash?: string,
  options?: FontDownloadOptions,
): Promise<Uint8Array> => {
  const parts = validateRelPath(relPath);
  const local = rt.path.join(lib.dir, ...parts);
  if (await isFile(rt, local)) {
    const data = await rt.fs.readFile(local);
    if (hash && sha256(data) !== hash) throw new FontError(msg(`font file ${relPath} does not match the library hash`, `字体文件 ${relPath} 与字库记录的哈希不一致`));
    return data;
  }
  const base = resolveFontBase(rt);
  const cached = cachePathFor(rt, lib, base, parts);
  if (cached && (await isFile(rt, cached))) {
    const data = await rt.fs.readFile(cached);
    if (!hash || sha256(data) === hash) return data;
  }
  const data = await download(rt, lib, base, relPath, parts, options);
  if (hash && sha256(data) !== hash) throw new FontError(msg(`font file ${relPath} does not match the library hash`, `字体文件 ${relPath} 与字库记录的哈希不一致`));
  if (cached) await writeAtomic(rt, cached, data).catch(() => undefined);
  return data;
};

/** `fn` over `items` with at most `limit` running at once; results keep the order of `items`. */
export const mapLimit = async <T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> => {
  const results: R[] = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    for (let i = next++; i < items.length; i = next++) results[i] = await fn(items[i]!);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
};
