import { randomUUID } from 'node:crypto';
import { createWriteStream, mkdirSync, rmSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { resolve } from 'node:path';

export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export const DEFAULT_MAX_UPLOAD_BYTES = 500 * 1024 * 1024;
export const SAFE_LANGUAGE_RE = /^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/;

export function parseOptionalLanguage(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') {
    throw new HttpError(400, 'language must be a string');
  }
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.toLowerCase() === 'other') return 'other';
  if (trimmed.length > 24 || !SAFE_LANGUAGE_RE.test(trimmed)) {
    throw new HttpError(400, 'language must be a valid BCP-47 tag (<= 24 chars, e.g. zh-CN, en)');
  }
  return trimmed;
}

export function parsePaginationParam(raw: string | null, fallback: number, min: number, max: number): number {
  if (raw === null || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

export function formatMaxBytes(bytes: number): string {
  if (bytes >= 1024 * 1024 && bytes % (1024 * 1024) === 0) {
    return `${bytes / (1024 * 1024)} MB`;
  }
  if (bytes >= 1024 && bytes % 1024 === 0) {
    return `${bytes / 1024} KB`;
  }
  return `${bytes} bytes`;
}

export function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
  onFinished?: () => void,
): void {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...extraHeaders,
  });
  res.end(JSON.stringify(body), onFinished);
}

export function sendPayloadTooLarge(req: IncomingMessage, res: ServerResponse, message: string): void {
  req.pause();
  sendJson(res, 413, { error: message }, { connection: 'close' }, () => {
    if (!req.destroyed) req.destroy();
  });
}

export function parseContentLengthHeader(req: IncomingMessage): number | null {
  const raw = req.headers['content-length'];
  if (raw === undefined) return null;
  const str = Array.isArray(raw) ? raw[0] : raw;
  if (typeof str !== 'string' || !/^\d+$/.test(str.trim())) return null;
  const n = Number(str.trim());
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

export function isJsonContentType(req: IncomingMessage): boolean {
  const raw = req.headers['content-type'];
  if (typeof raw !== 'string') return false;
  return /^application\/json(?:\s*;|$)/i.test(raw.trim());
}

export function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new HttpError(400, 'Malformed URI component');
  }
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function readJsonBody<T>(
  req: IncomingMessage,
  maxBytes = 2 * 1024 * 1024,
  signal?: AbortSignal,
): Promise<T> {
  const makeAbortError = (): Error => {
    const err = new Error('Request cancelled');
    err.name = 'AbortError';
    return err;
  };
  if (signal?.aborted) {
    req.on('error', () => {});
    req.pause();
    req.destroy();
    throw makeAbortError();
  }
  const contentLength = parseContentLengthHeader(req);
  const hasTransferEncoding = req.headers['transfer-encoding'] !== undefined;
  const jsonCt = isJsonContentType(req);

  if (contentLength !== null && contentLength > maxBytes) {
    throw new HttpError(413, `Request body exceeds ${formatMaxBytes(maxBytes)} limit`);
  }
  if (((contentLength !== null && contentLength > 0) || hasTransferEncoding) && !jsonCt) {
    throw new HttpError(415, 'Content-Type must be application/json');
  }

  const chunks = await new Promise<Buffer[]>((resolveChunks, rejectChunks) => {
    const bufChunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const swallowLateError = () => {};
    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
      req.removeListener('close', onClose);
      // Keep a no-op error listener so late RSTs (e.g. after 413 pause or abort) cannot crash the process.
      req.on('error', swallowLateError);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectChunks(err);
    };

    const onAbort = () => {
      fail(makeAbortError());
      req.pause();
      req.destroy();
    };

    const onData = (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        req.pause();
        fail(new HttpError(413, `Request body exceeds ${formatMaxBytes(maxBytes)} limit`));
        return;
      }
      bufChunks.push(buf);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolveChunks(bufChunks);
    };

    const onError = (err: Error) => {
      fail(err);
    };

    const onClose = () => {
      if (!settled && !req.complete) {
        fail(signal?.aborted ? makeAbortError() : new HttpError(499, 'Request closed prematurely'));
      }
    };

    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('close', onClose);
  });

  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  if (total > 0 && !jsonCt) {
    throw new HttpError(415, 'Content-Type must be application/json');
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {} as T;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HttpError(400, 'Invalid JSON request body');
  }
  if (!isPlainObject(parsed)) {
    throw new HttpError(400, 'Request body must be a JSON object');
  }
  return parsed as T;
}

export async function streamUploadToTempFile(
  req: IncomingMessage,
  targetPath: string,
  maxBytes = DEFAULT_MAX_UPLOAD_BYTES,
  signal?: AbortSignal,
): Promise<{ tmpPath: string; sizeBytes: number }> {
  mkdirSync(resolve(targetPath, '..'), { recursive: true });
  const tmpPath = `${targetPath}.upload-${randomUUID()}.tmp`;
  return await new Promise<{ tmpPath: string; sizeBytes: number }>((resolveDone, reject) => {
    const ws = createWriteStream(tmpPath, { flags: 'wx', mode: 0o600 });
    let total = 0;
    let settled = false;
    let finished = false;

    const removeTmp = () => {
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        // ignore
      }
    };

    const makeAbortError = () => {
      const err = new Error('Upload cancelled');
      err.name = 'AbortError';
      return err;
    };

    const onAbort = () => {
      cleanupAndReject(makeAbortError());
    };

    const cleanupListeners = () => {
      signal?.removeEventListener('abort', onAbort);
    };

    const cleanupAndReject = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      req.unpipe(ws);
      if (err instanceof HttpError && err.status === 413) {
        req.pause();
      } else {
        req.resume();
      }
      const finishCleanup = () => {
        removeTmp();
        reject(err);
      };
      if (ws.closed) {
        finishCleanup();
      } else {
        ws.once('close', finishCleanup);
        ws.destroy();
      }
    };

    if (signal?.aborted) {
      cleanupAndReject(makeAbortError());
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });

    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        cleanupAndReject(new HttpError(413, `Uploaded file exceeds ${formatMaxBytes(maxBytes)} limit`));
      }
    });
    req.on('aborted', () => cleanupAndReject(new HttpError(499, 'Upload aborted by client')));
    req.on('close', () => {
      if (!req.complete) cleanupAndReject(new HttpError(499, 'Upload closed prematurely'));
    });
    req.on('error', (err) => cleanupAndReject(err));
    ws.on('error', (err) => cleanupAndReject(err));
    ws.on('finish', () => {
      finished = true;
    });
    ws.on('close', () => {
      if (settled || !finished) return;
      settled = true;
      cleanupListeners();
      if (signal?.aborted) {
        removeTmp();
        reject(makeAbortError());
        return;
      }
      if (total === 0) {
        removeTmp();
        reject(new HttpError(400, '上传的文件为空（0 字节），请选择有效文件'));
        return;
      }
      resolveDone({ tmpPath, sizeBytes: total });
    });
    req.pipe(ws);
  });
}

export function waitWithTimeout(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  return new Promise<boolean>((resolveWait) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolveWait(false);
    }, timeoutMs);
    timer.unref();
    void promise.finally(() => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      resolveWait(true);
    });
  });
}
