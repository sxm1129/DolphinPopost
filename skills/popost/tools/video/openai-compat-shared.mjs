/**
 * Shared pure-ESM helpers for the OpenAI-compatible video/image generator and TTS adapters.
 * Uses only Node.js standard library modules (no external dependencies, no vendor-specific config).
 */
import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
export const DEFAULT_MAX_DOWNLOAD_BYTES = 500 * 1024 * 1024;

export const MIME_BY_EXT = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.flac': 'audio/flac',
  '.ogg': 'audio/ogg',
  '.webm': 'audio/webm',
  '.aac': 'audio/aac',
  '.opus': 'audio/opus',
});

const TRANSIENT_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

const TRANSIENT_NETWORK_CODES = new Set([
  'ECONNRESET',
  'ETIMEDOUT',
  'ECONNREFUSED',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EAI_AGAIN',
  'ABORT_ERR',
]);

const REJECTED_MEDIA_MIMES = new Set([
  'text/html',
  'text/plain',
  'application/javascript',
  'application/json',
  'application/problem+json',
  'application/xml',
  'text/xml',
  'application/xhtml+xml',
]);

export function redactSecret(text, secret) {
  const s = String(text);
  if (!secret || secret.length < 4) return s;
  let out = s.split(secret).join('[REDACTED]');
  const encoded = encodeURIComponent(secret);
  if (encoded && encoded !== secret) {
    out = out.split(encoded).join('[REDACTED]');
  }
  return out;
}

export function safeSnippet(text, maxLen, secret) {
  return redactSecret(text, secret).slice(0, maxLen);
}

export function normalizeBaseUrl(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return null;
  if (trimmed.includes('?') || trimmed.includes('#')) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
    const cleanPath = parsed.pathname.replace(/\/+$/, '').replace(/\/v1$/, '').replace(/\/+$/, '');
    return `${parsed.origin}${cleanPath}`;
  } catch {
    return null;
  }
}

export function positiveInt(raw, fallback) {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

export function nonNegativeInt(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

export function removeIfExists(filePath) {
  try {
    if (existsSync(filePath)) unlinkSync(filePath);
  } catch {
    // best-effort cleanup
  }
}

/**
 * Strict origin comparison (scheme + host + port). Rejects prefix lookalikes such as
 * `https://maas.example.evil.com/...` against `https://maas.example`, as well as scheme/port mismatches.
 */
export function isSameOrigin(targetUrl, baseUrl) {
  if (typeof targetUrl !== 'string' || typeof baseUrl !== 'string') return false;
  const targetStr = targetUrl.trim();
  const baseStr = baseUrl.trim();
  if (!targetStr || !baseStr) return false;
  try {
    const target = new URL(targetStr);
    const base = new URL(baseStr);
    if (
      (target.protocol !== 'http:' && target.protocol !== 'https:') ||
      (base.protocol !== 'http:' && base.protocol !== 'https:')
    ) {
      return false;
    }
    return target.origin === base.origin;
  } catch {
    return false;
  }
}

export function isTransientHttpStatus(status) {
  const code = Number(status);
  return Number.isInteger(code) && TRANSIENT_HTTP_STATUSES.has(code);
}

export function isTransientNetworkError(err) {
  if (!err || typeof err !== 'object') return false;
  if (err.retryable === false) return false;
  if (typeof err.status === 'number') return false;

  let cur = err;
  for (let depth = 0; cur && typeof cur === 'object' && depth < 4; depth += 1) {
    const name = typeof cur.name === 'string' ? cur.name : '';
    if (name === 'AbortError' || name === 'TimeoutError') return true;

    const code = typeof cur.code === 'string' ? cur.code : '';
    if (TRANSIENT_NETWORK_CODES.has(code) || code.startsWith('UND_ERR_')) return true;

    const msg = typeof cur.message === 'string' ? cur.message.toLowerCase() : '';
    if (
      cur instanceof TypeError &&
      (msg.includes('fetch failed') ||
        msg.includes('network') ||
        msg.includes('socket') ||
        msg.includes('terminated'))
    ) {
      return true;
    }
    if (
      msg.includes('econnreset') ||
      msg.includes('etimedout') ||
      msg.includes('socket hang up') ||
      msg.includes('network timeout')
    ) {
      return true;
    }
    cur = cur.cause;
  }
  return false;
}

export function parseRetryAfterMs(headerValue, nowMs = Date.now()) {
  if (headerValue === null || headerValue === undefined) return null;
  const trimmed = String(headerValue).trim();
  if (!trimmed || trimmed.startsWith('-')) return null;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000);
  }
  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    return Math.max(0, parsedDate - nowMs);
  }
  return null;
}

export function createHttpError(status, message, retryAfterMs = null) {
  const err = new Error(message);
  err.name = 'HttpError';
  err.status = status;
  err.code = `HTTP_${status}`;
  err.retryable = isTransientHttpStatus(status);
  if (typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs >= 0) {
    err.retryAfterMs = retryAfterMs;
  }
  return err;
}

/**
 * Bounded exponential backoff retry for idempotent poll/download operations.
 * Never retries non-transient HTTP statuses (400/401/403/404/410/422) or explicit retryable=false errors.
 */
export async function withTransientRetry(fn, opts = {}) {
  const maxAttempts = positiveInt(opts.maxAttempts, 4);
  const baseDelayMs = nonNegativeInt(opts.baseDelayMs, 500);
  const maxDelayMs = nonNegativeInt(opts.maxDelayMs, 10_000);
  const sleepImpl = opts.sleepImpl || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const nowImpl = opts.nowImpl || (() => Date.now());
  const deadline = typeof opts.deadline === 'number' && Number.isFinite(opts.deadline) ? opts.deadline : undefined;

  const shouldRetry =
    opts.shouldRetry ||
    ((err) => {
      if (!err || typeof err !== 'object') return false;
      if (err.retryable === false) return false;
      if (typeof err.status === 'number') return isTransientHttpStatus(err.status);
      if (err.retryable === true) return true;
      return isTransientNetworkError(err);
    });

  let lastErr;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await fn(attempt);
    } catch (err) {
      lastErr = err;
      if (attempt >= maxAttempts || !shouldRetry(err, attempt)) {
        throw err;
      }
      let delayMs = baseDelayMs === 0 ? 0 : Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
      if (baseDelayMs > 0 && typeof err?.retryAfterMs === 'number' && Number.isFinite(err.retryAfterMs)) {
        delayMs = Math.min(maxDelayMs, Math.max(delayMs, Math.floor(err.retryAfterMs)));
      }
      if (deadline !== undefined) {
        const remaining = deadline - nowImpl();
        if (remaining <= 0) {
          throw err;
        }
        delayMs = Math.min(delayMs, remaining);
      }
      if (delayMs > 0) {
        await sleepImpl(delayMs);
      }
    }
  }
  throw lastErr;
}

function makeMediaTooLargeError(actualBytes, maxBytes, direction) {
  const err = new Error(
    `Media ${direction} exceeds maximum allowed size (${actualBytes} > ${maxBytes} bytes)`,
  );
  err.name = 'MediaTooLargeError';
  err.code = 'MEDIA_TOO_LARGE';
  err.retryable = false;
  return err;
}

function makeInvalidBase64Error(message) {
  const err = new Error(message);
  err.name = 'InvalidBase64Error';
  err.code = 'INVALID_BASE64';
  err.retryable = false;
  return err;
}

export function isMainModule(importMetaUrl, argv1 = process.argv[1]) {
  if (!importMetaUrl || !argv1) return false;
  const normalizePath = (p) => {
    const abs = resolve(p);
    let real = abs;
    try {
      real = realpathSync(abs);
    } catch {
      real = abs;
    }
    return process.platform === 'win32' && /^[A-Za-z]:/.test(real)
      ? `${real[0].toLowerCase()}${real.slice(1)}`
      : real;
  };
  try {
    return normalizePath(argv1) === normalizePath(fileURLToPath(importMetaUrl));
  } catch {
    return false;
  }
}

export function toDataUri(filePath, fallbackMime = 'application/octet-stream', opts = {}) {
  const raw = String(filePath);
  const trimmed = raw.trim();
  if (/^https?:\/\//i.test(trimmed) || /^data:/i.test(trimmed)) return trimmed;
  const resolvedFallback = typeof fallbackMime === 'string' ? fallbackMime : 'application/octet-stream';
  const resolvedOpts = typeof fallbackMime === 'object' && fallbackMime !== null ? fallbackMime : opts;
  const maxBytes = positiveInt(
    resolvedOpts?.maxBytes ?? process.env.POPOST_MEDIA_MAX_UPLOAD_BYTES,
    DEFAULT_MAX_UPLOAD_BYTES,
  );
  const pathToRead = existsSync(raw) ? raw : trimmed;
  const size = statSync(pathToRead).size;
  if (size > maxBytes) {
    throw makeMediaTooLargeError(size, maxBytes, 'upload');
  }
  const mime = MIME_BY_EXT[extname(pathToRead).toLowerCase()] || resolvedFallback;
  return `data:${mime};base64,${readFileSync(pathToRead).toString('base64')}`;
}

export async function readResponseBytesLimited(
  res,
  maxBytes = positiveInt(process.env.POPOST_MEDIA_MAX_DOWNLOAD_BYTES, DEFAULT_MAX_DOWNLOAD_BYTES),
) {
  const limit = positiveInt(maxBytes, DEFAULT_MAX_DOWNLOAD_BYTES);
  const rawLen = res?.headers?.get?.('content-length');
  if (rawLen !== null && rawLen !== undefined && String(rawLen).trim() !== '') {
    const declared = Number(String(rawLen).trim());
    if (Number.isFinite(declared) && declared > limit) {
      try {
        await res.body?.cancel?.();
      } catch {
        // best-effort stream cancel
      }
      throw makeMediaTooLargeError(declared, limit, 'download');
    }
  }

  if (res?.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      let reading = true;
      while (reading) {
        const { done, value } = await reader.read();
        if (done) {
          reading = false;
          break;
        }
        const chunk = value instanceof Uint8Array ? value : Buffer.from(value);
        total += chunk.byteLength;
        if (total > limit) {
          try {
            await reader.cancel();
          } catch {
            // best-effort stream cancel
          }
          throw makeMediaTooLargeError(total, limit, 'download');
        }
        chunks.push(chunk);
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // ignore if already released
      }
    }
    return Buffer.concat(chunks, total);
  }

  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > limit) {
    throw makeMediaTooLargeError(buf.length, limit, 'download');
  }
  return buf;
}

export function stripDataUriBase64(b64) {
  const raw = String(b64 ?? '').trim();
  let payload = raw;
  if (/^data:/i.test(raw)) {
    const commaIdx = raw.indexOf(',');
    if (commaIdx === -1) {
      throw makeInvalidBase64Error('Invalid data URI: missing comma separator');
    }
    const meta = raw.slice(0, commaIdx);
    if (!/;base64$/i.test(meta.trim())) {
      throw makeInvalidBase64Error('Invalid data URI: missing ;base64, marker');
    }
    payload = raw.slice(commaIdx + 1);
  }
  const cleaned = payload.replace(/\s+/g, '');
  if (!cleaned) return '';
  if (!/^[A-Za-z0-9+/=]+$/.test(cleaned)) {
    throw makeInvalidBase64Error('Invalid base64 payload: contains non-base64 characters');
  }
  if (cleaned.length % 4 === 1) {
    throw makeInvalidBase64Error('Invalid base64 payload: invalid length');
  }
  if (cleaned.includes('=')) {
    if (cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={1,2}$/.test(cleaned)) {
      throw makeInvalidBase64Error('Invalid base64 payload: invalid padding');
    }
  }
  return cleaned;
}

function makeMediaValidationError(message) {
  const err = new Error(message);
  err.name = 'InvalidMediaResponseError';
  err.code = 'INVALID_MEDIA_RESPONSE';
  err.retryable = false;
  return err;
}

function startsWithAscii(buf, text, offset = 0) {
  if (buf.length < offset + text.length) return false;
  for (let i = 0; i < text.length; i += 1) {
    if (buf[offset + i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

function isWhitespaceOnly(buf) {
  let i = 0;
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    i = 3;
  }
  for (; i < buf.length; i += 1) {
    const b = buf[i];
    if (b !== 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d && b !== 0x0b && b !== 0x0c) {
      return false;
    }
  }
  return true;
}

function isLikelyAsciiText(buf) {
  const len = Math.min(buf.length, 512);
  let i = 0;
  if (len >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    i = 3;
  }
  if (i >= len) return true;
  for (; i < len; i += 1) {
    const b = buf[i];
    const isAsciiTextByte = (b >= 0x20 && b <= 0x7e) || b === 0x09 || b === 0x0a || b === 0x0d;
    if (!isAsciiTextByte) return false;
  }
  return true;
}

const VIDEO_ATOMS = new Set(['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip', 'pnot', 'moof', 'styp']);
const AUDIO_ATOMS = new Set(['ftyp', 'moov', 'mdat', 'styp']);

function hasMediaMagic(buf, kind) {
  if (kind === 'image') {
    if (buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return true; // PNG
    if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true; // JPEG
    if (buf.length >= 6 && (startsWithAscii(buf, 'GIF87a') || startsWithAscii(buf, 'GIF89a'))) return true; // GIF
    if (buf.length >= 4 && startsWithAscii(buf, 'RIFF')) {
      return buf.length < 12 || startsWithAscii(buf, 'WEBP', 8); // WebP / short RIFF
    }
    if (
      buf.length >= 14 &&
      buf[0] === 0x42 &&
      buf[1] === 0x4d &&
      buf[6] === 0x00 &&
      buf[7] === 0x00 &&
      buf[8] === 0x00 &&
      buf[9] === 0x00
    ) {
      return true; // BMP
    }
    if (
      buf.length >= 4 &&
      ((buf[0] === 0x49 && buf[1] === 0x49 && buf[2] === 0x2a && buf[3] === 0x00) ||
        (buf[0] === 0x4d && buf[1] === 0x4d && buf[2] === 0x00 && buf[3] === 0x2a))
    ) {
      return true; // TIFF
    }
    if (buf.length >= 4 && buf[0] === 0x00 && buf[1] === 0x00 && buf[2] === 0x01 && buf[3] === 0x00) return true; // ICO
    if (buf.length >= 8 && startsWithAscii(buf, 'ftyp', 4)) return true; // AVIF / HEIC
    return false;
  }

  if (kind === 'video') {
    if (buf.length >= 8 && VIDEO_ATOMS.has(buf.subarray(4, 8).toString('ascii'))) return true; // MP4 / MOV
    if (buf.length >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return true; // EBML
    if (buf.length >= 4 && startsWithAscii(buf, 'RIFF')) {
      return buf.length < 12 || startsWithAscii(buf, 'AVI ', 8); // AVI / short RIFF
    }
    if (buf.length >= 4 && buf[0] === 0x46 && buf[1] === 0x4c && buf[2] === 0x56 && buf[3] === 0x01) return true; // FLV
    if (
      buf.length >= 8 &&
      buf[0] === 0x30 &&
      buf[1] === 0x26 &&
      buf[2] === 0xb2 &&
      buf[3] === 0x75 &&
      buf[4] === 0x8e &&
      buf[5] === 0x66 &&
      buf[6] === 0xcf &&
      buf[7] === 0x11
    ) {
      return true; // ASF / WMV
    }
    if (buf.length >= 4 && buf[0] === 0x00 && buf[1] === 0x00 && buf[2] === 0x01 && (buf[3] === 0xba || buf[3] === 0xb3)) {
      return true; // MPEG-PS
    }
    if (buf.length >= 1 && buf[0] === 0x47 && (buf.length < 189 || buf[188] === 0x47)) return true; // MPEG-TS
    if (buf.length >= 4 && startsWithAscii(buf, 'OggS')) return true; // Ogg
    return false;
  }

  if (kind === 'audio') {
    if (buf.length >= 4 && startsWithAscii(buf, 'RIFF')) {
      return buf.length < 12 || startsWithAscii(buf, 'WAVE', 8); // WAV / short RIFF
    }
    if (buf.length >= 3 && startsWithAscii(buf, 'ID3') && (buf.length < 5 || (buf[3] <= 0x04 && buf[4] === 0x00))) {
      return true; // ID3v2
    }
    if (buf.length >= 2 && buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) return true; // MP3 / ADTS AAC sync
    if (buf.length >= 4 && startsWithAscii(buf, 'fLaC')) return true; // FLAC
    if (buf.length >= 4 && startsWithAscii(buf, 'OggS')) return true; // Ogg
    if (buf.length >= 8 && startsWithAscii(buf, 'OpusHead')) return true; // Opus
    if (buf.length >= 8 && AUDIO_ATOMS.has(buf.subarray(4, 8).toString('ascii'))) return true; // M4A / MP4 audio
    if (buf.length >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return true; // EBML
    if (buf.length >= 12 && startsWithAscii(buf, 'FORM') && (startsWithAscii(buf, 'AIFF', 8) || startsWithAscii(buf, 'AIFC', 8))) {
      return true; // AIFF
    }
    if (buf.length >= 4 && startsWithAscii(buf, 'MThd')) return true; // MIDI
    if (buf.length >= 4 && startsWithAscii(buf, '.snd')) return true; // AU
    if (buf.length >= 4 && startsWithAscii(buf, 'wvpk')) return true; // WavPack
    if (buf.length >= 4 && startsWithAscii(buf, 'ADIF')) return true; // AAC ADIF
    return false;
  }

  return true;
}

function sniffTextErrorPayload(buf, mime = '') {
  const head = buf
    .subarray(0, Math.min(buf.length, 512))
    .toString('utf8')
    .replace(/^\uFEFF/, '')
    .trimStart();
  if (!head) return null;

  const lower = head.toLowerCase();
  if (lower.startsWith('<!doctype html') || lower.startsWith('<html')) {
    return 'HTML';
  }
  if (lower.startsWith('<?xml') || lower.startsWith('<error')) {
    return 'XML';
  }
  if (head.startsWith('{')) {
    if (buf.length <= 65_536) {
      try {
        const parsed = JSON.parse(buf.toString('utf8'));
        if (parsed && typeof parsed === 'object') return 'JSON';
      } catch {
        // not valid JSON
      }
    }
    const isMediaMime =
      mime.startsWith('image/') ||
      mime.startsWith('video/') ||
      mime.startsWith('audio/') ||
      mime === 'application/octet-stream' ||
      mime === 'binary/octet-stream';
    if (mime && !isMediaMime) {
      return 'JSON';
    }
  }
  return null;
}

/**
 * Reject empty/whitespace-only payloads, HTTP 200 text/HTML/JSON/XML/JS responses, payloads whose leading
 * bytes sniff as HTML/XML/JSON error bodies, and obvious ASCII prose masquerading as media bytes.
 */
export function validateMediaResponse(res, buf, kind = 'media', secret = '') {
  const status = typeof res?.status === 'number' ? res.status : 200;
  if (!buf || buf.length === 0) {
    throw makeMediaValidationError(`Downloaded ${kind} payload is empty (HTTP ${status})`);
  }
  if (isWhitespaceOnly(buf)) {
    throw makeMediaValidationError(`Downloaded ${kind} payload is whitespace-only (HTTP ${status})`);
  }

  const rawContentType = String(res?.headers?.get?.('content-type') || '').trim();
  const mime = rawContentType.split(';')[0].trim().toLowerCase();
  if (
    mime &&
    (mime.startsWith('text/') ||
      REJECTED_MEDIA_MIMES.has(mime) ||
      mime.endsWith('+json') ||
      mime.endsWith('+xml'))
  ) {
    const snippet = safeSnippet(buf.subarray(0, 300).toString('utf8'), 200, secret);
    throw makeMediaValidationError(
      `Unexpected ${kind} response (HTTP ${status}, content-type ${mime}): ${snippet}`,
    );
  }

  const sniffed = sniffTextErrorPayload(buf, mime);
  if (sniffed) {
    const snippet = safeSnippet(buf.subarray(0, 300).toString('utf8'), 200, secret);
    throw makeMediaValidationError(
      `Unexpected ${kind} response (HTTP ${status}, sniffed ${sniffed}): ${snippet}`,
    );
  }

  if (kind === 'image' || kind === 'video' || kind === 'audio') {
    if (buf.length >= 12 && startsWithAscii(buf, 'RIFF')) {
      const fourcc = buf.subarray(8, 12).toString('ascii');
      const expected = kind === 'image' ? 'WEBP' : kind === 'video' ? 'AVI ' : 'WAVE';
      if (fourcc !== expected) {
        throw makeMediaValidationError(
          `Unexpected ${kind} response (HTTP ${status}, RIFF subtype ${fourcc})`,
        );
      }
    } else if (!hasMediaMagic(buf, kind) && isLikelyAsciiText(buf)) {
      const snippet = safeSnippet(buf.subarray(0, 300).toString('utf8'), 200, secret);
      throw makeMediaValidationError(
        `Unexpected ${kind} response (HTTP ${status}, invalid magic bytes): ${snippet}`,
      );
    }
  }
}

export function sha256File(filePath) {
  const hash = createHash('sha256');
  const fd = openSync(filePath, 'r');
  const chunk = Buffer.allocUnsafe(64 * 1024);
  try {
    let bytesRead = 0;
    while ((bytesRead = readSync(fd, chunk, 0, chunk.length, null)) > 0) {
      hash.update(bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest('hex');
}

export function fingerprintMediaRef(ref) {
  const raw = String(ref ?? '');
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) {
    return `url:${createHash('sha256').update(trimmed).digest('hex')}`;
  }
  if (trimmed.startsWith('data:')) {
    return `data:${createHash('sha256').update(trimmed).digest('hex')}`;
  }
  const pathToRead = existsSync(raw) ? raw : trimmed;
  if (!existsSync(pathToRead)) {
    return `missing:${pathToRead}`;
  }
  return `file:${extname(pathToRead).toLowerCase()}:${sha256File(pathToRead)}`;
}

export function writeFileAtomic(destPath, buf) {
  mkdirSync(dirname(destPath), { recursive: true });
  const tmp = `${destPath}.tmp-${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`;
  try {
    writeFileSync(tmp, buf);
    renameSync(tmp, destPath);
  } catch (err) {
    removeIfExists(tmp);
    throw err;
  }
}
