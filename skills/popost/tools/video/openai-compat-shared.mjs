/**
 * Shared pure-ESM helpers for the OpenAI-compatible video/image generator and TTS adapters.
 * Uses only Node.js standard library modules (no external dependencies, no vendor-specific config).
 */
import { constants as bufferConstants } from 'node:buffer';
import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  linkSync,
  lstatSync,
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
import { promises as dnsPromises } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { dirname, extname, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

export const DEFAULT_MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
export const DEFAULT_MAX_TOTAL_UPLOAD_BYTES = 120 * 1024 * 1024;
export const DEFAULT_MAX_DOWNLOAD_BYTES = 500 * 1024 * 1024;
export const DEFAULT_MAX_JSON_BYTES = 2 * 1024 * 1024;
export const MAX_SAFE_TEXT_BYTES = bufferConstants.MAX_STRING_LENGTH - 1024;
export const DEFAULT_404_GRACE_MS = 30_000;
export const DEFAULT_MAX_404_GRACE_MS = 300_000;
export const MAX_TIMEOUT_MS = 2_147_483_647;
export const DEFAULT_LOCK_STALE_MS = 30 * 60 * 1000;
export const DEFAULT_MAX_REDIRECTS = 5;

export const TERMINAL_SUCCESS_STATES = new Set(['succeeded', 'completed', 'done', 'success']);
export const TERMINAL_FAIL_STATES = new Set([
  'failed',
  'error',
  'cancelled',
  'canceled',
  'expired',
  'timeout',
  'timed_out',
  'rejected',
  'aborted',
  'content_filtered',
  'blocked',
]);

const CONTENT_REJECTED_RE =
  /\b(content[_\s-]?filter(?:ed)?|content[_\s-]?rejected|content[_\s-]?policy|moderation|nsfw|safety[_\s-]?filter|safety[_\s-]?block|policy[_\s-]?violation|sensitive[_\s-]?content|prohibited[_\s-]?content|harmful[_\s-]?content)\b/i;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const activeTempFiles = new Set();
const activeLockCleanups = new Set();
let signalCleanupRegistered = false;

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

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildCaseInsensitivePctRegex(encoded) {
  const parts = encoded.split(/(%[0-9A-Fa-f]{2})/g);
  const pattern = parts
    .map((part) => {
      if (/^%[0-9A-Fa-f]{2}$/.test(part)) {
        const hex = part.slice(1);
        const chars = [...hex].map((ch) =>
          /[A-Fa-f]/.test(ch) ? `[${ch.toLowerCase()}${ch.toUpperCase()}]` : ch,
        );
        return `%${chars.join('')}`;
      }
      return escapeRegExp(part);
    })
    .join('');
  return new RegExp(pattern, 'g');
}

export function redactSecret(text, secret) {
  const s = String(text);
  if (!secret || secret.length < 4) return s;
  let out = s.split(secret).join('[REDACTED]');
  const encoded = encodeURIComponent(secret);
  if (encoded && encoded !== secret) {
    out = out.replace(buildCaseInsensitivePctRegex(encoded), '[REDACTED]');
  }
  const jsonEscaped = JSON.stringify(secret).slice(1, -1);
  if (jsonEscaped && jsonEscaped !== secret) {
    out = out.split(jsonEscaped).join('[REDACTED]');
  }
  if (jsonEscaped && jsonEscaped.includes('/')) {
    const slashEscaped = jsonEscaped.replace(/\//g, '\\/');
    if (slashEscaped !== jsonEscaped && slashEscaped !== secret) {
      out = out.split(slashEscaped).join('[REDACTED]');
    }
  }
  return out;
}

export function safeSnippet(text, maxLen, secret) {
  return redactSecret(text, secret).slice(0, maxLen);
}

/**
 * Decode a bounded UTF-8 prefix large enough that secrets straddling `maxLen` bytes/chars are
 * fully present during redaction before truncating the returned snippet.
 */
export function safeSnippetFromBuffer(buf, maxLen, secret = '') {
  if (!buf || buf.length === 0) return '';
  const secretStr = typeof secret === 'string' ? secret : '';
  const extraPad = secretStr ? Buffer.byteLength(secretStr, 'utf8') * 3 : 0;
  const prefixLen = Math.min(buf.length, Math.max(4096, maxLen * 4) + extraPad);
  const raw = buf.subarray(0, prefixLen).toString('utf8');
  return safeSnippet(raw, maxLen, secretStr);
}

export function normalizeBaseUrl(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return null;
  if (trimmed.includes('?') || trimmed.includes('#')) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
    const cleanPath = parsed.pathname.replace(/\/+$/, '').replace(/\/v1$/i, '').replace(/\/+$/, '');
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

export function resolve404GraceMs(raw) {
  return Math.min(DEFAULT_MAX_404_GRACE_MS, nonNegativeInt(raw, DEFAULT_404_GRACE_MS));
}

export function resolveDownloadUrl(rawUrl, baseUrl) {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!trimmed) {
    const err = new Error('Media URL is empty');
    err.name = 'InvalidMediaUrlError';
    err.code = 'INVALID_MEDIA_URL';
    err.retryable = false;
    throw err;
  }
  let parsed;
  try {
    parsed = baseUrl ? new URL(trimmed, `${String(baseUrl).replace(/\/+$/, '')}/`) : new URL(trimmed);
  } catch {
    const err = new Error(`Invalid media URL: ${trimmed.slice(0, 120)}`);
    err.name = 'InvalidMediaUrlError';
    err.code = 'INVALID_MEDIA_URL';
    err.retryable = false;
    throw err;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    const err = new Error(`Unsupported media URL scheme: ${parsed.protocol}`);
    err.name = 'InvalidMediaUrlError';
    err.code = 'INVALID_MEDIA_URL';
    err.retryable = false;
    throw err;
  }
  return parsed.toString();
}

function isPrivateIpv4Octets(a, b) {
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT / metadata)
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function normalizeHostForIpCheck(rawHost) {
  return String(rawHost || '')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .split('%')[0]
    .replace(/\.+$/, '');
}

function parseIpv4Part(part) {
  if (/^0x[0-9a-f]+$/.test(part)) return BigInt(part);
  if (/^0[0-7]+$/.test(part)) return BigInt(`0o${part.slice(1)}`);
  if (/^(?:0|[1-9][0-9]*)$/.test(part)) return BigInt(part);
  return null;
}

function parseNonStandardIpv4Octets(host) {
  const parts = host.split('.');
  if (parts.length < 1 || parts.length > 4) return null;
  const values = [];
  for (const part of parts) {
    const val = parseIpv4Part(part);
    if (val === null) return null;
    values.push(val);
  }
  const lastIdx = values.length - 1;
  for (let i = 0; i < lastIdx; i += 1) {
    if (values[i] > 255n) return null;
  }
  const maxLast = 1n << BigInt(8 * (5 - values.length));
  if (values[lastIdx] >= maxLast) return null;
  let addr = values[lastIdx];
  for (let i = 0; i < lastIdx; i += 1) {
    addr += values[i] * 256n ** BigInt(3 - i);
  }
  return [Number((addr >> 24n) & 0xffn), Number((addr >> 16n) & 0xffn)];
}

function expandIpv6Groups(host) {
  let normalized = host;
  let ipv4Tail = null;
  const lastColon = normalized.lastIndexOf(':');
  if (lastColon !== -1 && normalized.slice(lastColon + 1).includes('.')) {
    const tailParts = normalized.slice(lastColon + 1).split('.').map(Number);
    if (tailParts.length !== 4 || tailParts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return null;
    }
    ipv4Tail = [(tailParts[0] << 8) | tailParts[1], (tailParts[2] << 8) | tailParts[3]];
    normalized =
      lastColon > 0 && normalized[lastColon - 1] === ':'
        ? normalized.slice(0, lastColon + 1)
        : normalized.slice(0, lastColon);
  }
  const halves = normalized.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : [];
  const tailLen = ipv4Tail ? 2 : 0;
  const fill = 8 - left.length - right.length - tailLen;
  if (halves.length === 2 ? fill < 0 : fill !== 0) return null;
  const toInt = (seg) => parseInt(seg, 16);
  const groups = [
    ...left.map(toInt),
    ...(halves.length === 2 ? new Array(fill).fill(0) : []),
    ...right.map(toInt),
    ...(ipv4Tail || []),
  ];
  return groups.length === 8 && groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? groups : null;
}

export function isPrivateOrMetadataHost(rawHost) {
  const host = normalizeHostForIpCheck(rawHost);
  if (!host) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === 'metadata.google.internal' ||
    host === 'metadata.goog'
  ) {
    return true;
  }
  const ipVersion = isIP(host);
  if (ipVersion === 4) {
    const [a, b] = host.split('.').map(Number);
    return isPrivateIpv4Octets(a, b);
  }
  if (ipVersion === 6) {
    const g = expandIpv6Groups(host);
    if (!g) return true;
    const allZeroPrefix = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0;
    if (allZeroPrefix && g[5] === 0 && g[6] === 0 && (g[7] === 0 || g[7] === 1)) {
      return true; // :: or ::1
    }
    if (allZeroPrefix && (g[5] === 0xffff || g[5] === 0)) {
      const a = (g[6] >> 8) & 0xff;
      const b = g[6] & 0xff;
      return isPrivateIpv4Octets(a, b); // ::ffff:a.b.c.d or ::a.b.c.d
    }
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) {
      return true; // ::ffff:0:0:0/96 (IPv4-translated / SIIT)
    }
    if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
      return true; // 64:ff9b::/96 (NAT64 well-known prefix)
    }
    if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0x0001) {
      return true; // 64:ff9b:1::/48 (NAT64 local-use prefix)
    }
    if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) {
      return true; // 100::/64 (discard-only)
    }
    if (g[0] === 0x2001 && g[1] === 0x0000) {
      return true; // 2001::/32 (Teredo)
    }
    if (g[0] === 0x2002) {
      return true; // 2002::/16 (6to4)
    }
    if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7
    if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10
    if ((g[0] & 0xff00) === 0xff00) return true; // ff00::/8
    return false;
  }
  const altIpv4 = parseNonStandardIpv4Octets(host);
  if (altIpv4) {
    return isPrivateIpv4Octets(altIpv4[0], altIpv4[1]);
  }
  return false;
}

export function clampTimeoutMs(timeoutMs, deadline, nowImpl = () => Date.now()) {
  const base = Math.min(positiveInt(timeoutMs, 60_000), MAX_TIMEOUT_MS);
  if (typeof deadline === 'number' && Number.isFinite(deadline)) {
    const remaining = deadline - nowImpl();
    if (remaining <= 0) {
      const err = new Error('Operation deadline exceeded');
      err.name = 'TimeoutError';
      err.code = 'ETIMEDOUT';
      err.retryable = false;
      throw err;
    }
    return Math.max(1, Math.min(base, Math.floor(remaining), MAX_TIMEOUT_MS));
  }
  return base;
}

function makeUnsafeUrlError(code, message) {
  const err = new Error(message);
  err.name = 'UnsafeUrlError';
  err.code = code;
  err.retryable = false;
  return err;
}

function lookupWithTimeout(lookupFn, host, timeoutMs) {
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`DNS lookup timed out after ${timeoutMs}ms for host: ${host}`);
      err.code = 'TIMEOUT';
      err.retryable = true;
      reject(err);
    }, timeoutMs);
    timer.unref?.();
  });
  return Promise.race([Promise.resolve().then(() => lookupFn(host)), timeoutPromise]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
}

function normalizeRequestBodyBytes(body) {
  if (body === undefined || body === null) return null;
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  throw makeUnsafeUrlError(
    'UNSUPPORTED_BODY',
    'Unsupported request body type for DNS-pinned cross-origin request',
  );
}

function pinnedHttpFetch(rawUrl, method, headers, body, validatedRecords, timeoutMs, externalSignal) {
  const parsed = new URL(rawUrl);
  const isHttps = parsed.protocol === 'https:';
  const transport = isHttps ? https : http;
  const bareHost = normalizeHostForIpCheck(parsed.hostname);
  const bodyBytes = normalizeRequestBodyBytes(body);
  const headerObj = {};
  headers.forEach((value, key) => {
    headerObj[key] = value;
  });
  if (bodyBytes && !headers.has('content-length')) {
    headerObj['content-length'] = String(bodyBytes.byteLength);
  }

  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    let req = null;
    let activeIncoming = null;
    let timer = null;
    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      externalSignal?.removeEventListener('abort', onAbort);
    };
    const fail = (err) => {
      cleanup();
      if (activeIncoming && !activeIncoming.destroyed) {
        activeIncoming.destroy(err);
      }
      req?.destroy(err);
      if (settled) return;
      settled = true;
      rejectPromise(err);
    };
    const onAbort = () => {
      const reason = externalSignal?.reason;
      fail(reason instanceof Error ? reason : Object.assign(new Error('Request aborted'), { name: 'AbortError' }));
    };

    if (externalSignal?.aborted) {
      onAbort();
      return;
    }
    externalSignal?.addEventListener('abort', onAbort, { once: true });

    timer = setTimeout(() => {
      const err = new Error(`Request timed out after ${timeoutMs}ms`);
      err.name = 'TimeoutError';
      err.code = 'TIMEOUT';
      fail(err);
    }, timeoutMs);
    timer.unref?.();

    const pinnedLookup = (_hostname, options, callback) => {
      const wantAll = Boolean(options && typeof options === 'object' && options.all);
      const wantFamily =
        options && typeof options === 'object' && (options.family === 4 || options.family === 6)
          ? options.family
          : 0;
      const matches = wantFamily
        ? validatedRecords.filter((rec) => rec.family === wantFamily)
        : validatedRecords;
      if (matches.length === 0) {
        const err = new Error(`No validated IP record for host ${bareHost}`);
        err.code = 'ENOTFOUND';
        callback(err);
        return;
      }
      if (wantAll) {
        callback(
          null,
          matches.map((rec) => ({ address: rec.address, family: rec.family })),
        );
      } else {
        callback(null, matches[0].address, matches[0].family);
      }
    };

    try {
      req = transport.request(
        parsed,
        {
          method,
          headers: headerObj,
          agent: false,
          lookup: pinnedLookup,
          ...(isHttps && isIP(bareHost) === 0 ? { servername: bareHost } : {}),
        },
        (incoming) => {
          if (settled) {
            incoming.once('error', () => {});
            incoming.resume();
            return;
          }
          activeIncoming = incoming;
          incoming.once('error', cleanup);
          const status = incoming.statusCode ?? 0;
          if (!Number.isInteger(status) || status < 200 || status > 599) {
            incoming.resume();
            const err = new Error(`Invalid HTTP status code: ${status}`);
            err.code = 'INVALID_HTTP_STATUS';
            err.retryable = false;
            fail(err);
            return;
          }
          const noBody = status === 204 || status === 205 || status === 304 || method === 'HEAD';
          let response;
          try {
            const resHeaders = new Headers();
            for (const [k, v] of Object.entries(incoming.headers)) {
              if (v === undefined) continue;
              if (Array.isArray(v)) {
                for (const item of v) resHeaders.append(k, item);
              } else {
                resHeaders.append(k, v);
              }
            }
            response = new Response(noBody ? null : Readable.toWeb(incoming), {
              status,
              statusText: incoming.statusMessage || '',
              headers: resHeaders,
            });
          } catch (err) {
            incoming.resume();
            fail(err);
            return;
          }
          settled = true;
          if (noBody) {
            incoming.resume();
            cleanup();
          } else {
            incoming.once('end', cleanup);
            incoming.once('close', cleanup);
          }
          resolvePromise(response);
        },
      );

      req.on('error', fail);
      if (bodyBytes) {
        req.write(bodyBytes);
      }
      req.end();
    } catch (err) {
      fail(err);
    }
  });
}

function isLikelyFakeIp(ip) {
  const bare = normalizeHostForIpCheck(ip);
  if (isIP(bare) !== 6) return false;
  const g = expandIpv6Groups(bare);
  return Boolean(g && (g[0] & 0xfe00) === 0xfc00);
}

function formatPrivateIpError(host, ip) {
  const base = `Blocked cross-origin request to host ${host} resolving to private or local IP: ${ip}`;
  if (isLikelyFakeIp(ip)) {
    return `${base} (hint: looks like a local proxy/TUN Fake-IP DNS address; add "${host}" to your proxy fake-ip-filter or bypass Fake-IP — SSRF protection was NOT bypassed)`;
  }
  return base;
}

/**
 * Perform HTTP fetch with `redirect: 'manual'`, clamped AbortSignal.timeout, strict same-origin
 * Authorization handling, and cross-origin private/loopback/metadata IP blocking (while keeping the
 * user-configured `baseUrl` origin itself allowed even on loopback/LAN).
 */
export async function fetchWithSafeRedirects(fetchImpl, rawUrl, init = {}, opts = {}) {
  const baseUrl = opts.baseUrl;
  const apiKey = typeof opts.apiKey === 'string' ? opts.apiKey : '';
  const timeoutMs = positiveInt(opts.timeoutMs, 60_000);
  const deadline = opts.deadline;
  const nowImpl = opts.nowImpl || (() => Date.now());
  const maxRedirects = nonNegativeInt(opts.maxRedirects, DEFAULT_MAX_REDIRECTS);
  const method = String(init.method || 'GET').toUpperCase();

  let currentUrl = resolveDownloadUrl(rawUrl, baseUrl);
  const baseHeaders = new Headers(init.headers || undefined);
  let staySameOrigin = Boolean(baseUrl && isSameOrigin(currentUrl, baseUrl));

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const hopSameOrigin = Boolean(baseUrl && isSameOrigin(currentUrl, baseUrl));
    staySameOrigin = staySameOrigin && hopSameOrigin;
    let validatedRecords = null;
    if (!staySameOrigin) {
      const host = new URL(currentUrl).hostname;
      if (isPrivateOrMetadataHost(host)) {
        throw makeUnsafeUrlError(
          'UNSAFE_MEDIA_URL',
          `Blocked cross-origin request to private or local host: ${host}`,
        );
      }
      const bareHost = normalizeHostForIpCheck(host);
      const shouldResolveDns =
        isIP(bareHost) === 0 &&
        (typeof opts.lookupImpl === 'function' ||
          (opts.resolveDns !== false && fetchImpl === globalThis.fetch));
      if (shouldResolveDns) {
        const lookupFn =
          opts.lookupImpl || ((h) => dnsPromises.lookup(h, { all: true, verbatim: true }));
        const dnsTimeoutMs = clampTimeoutMs(timeoutMs, deadline, nowImpl);
        const records = await lookupWithTimeout(lookupFn, bareHost, dnsTimeoutMs);
        const addresses = Array.isArray(records) ? records : records ? [records] : [];
        validatedRecords = [];
        for (const entry of addresses) {
          const ip = typeof entry === 'string' ? entry : entry?.address;
          if (!ip) continue;
          if (isPrivateOrMetadataHost(ip)) {
            throw makeUnsafeUrlError('UNSAFE_MEDIA_URL', formatPrivateIpError(host, ip));
          }
          const family = isIP(ip);
          if (family === 4 || family === 6) {
            validatedRecords.push({ address: ip, family });
          }
        }
        if (validatedRecords.length === 0) {
          throw makeUnsafeUrlError(
            'UNSAFE_MEDIA_URL',
            `Blocked cross-origin request to host ${host}: no safe IP addresses resolved`,
          );
        }
      }
    }

    const reqHeaders = new Headers(baseHeaders);
    if (opts.isDownload) {
      if (staySameOrigin && apiKey) {
        reqHeaders.set('Authorization', `Bearer ${apiKey}`);
      } else {
        reqHeaders.delete('Authorization');
      }
    } else if (!staySameOrigin) {
      reqHeaders.delete('Authorization');
    }

    const attemptTimeout = clampTimeoutMs(timeoutMs, deadline, nowImpl);
    const timeoutSignal = AbortSignal.timeout(attemptTimeout);
    const mergedSignal = init.signal ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal;
    const res =
      validatedRecords && fetchImpl === globalThis.fetch
        ? await pinnedHttpFetch(
            currentUrl,
            method,
            reqHeaders,
            init.body,
            validatedRecords,
            attemptTimeout,
            init.signal,
          )
        : await fetchImpl(currentUrl, {
            ...init,
            method,
            headers: reqHeaders,
            redirect: 'manual',
            signal: mergedSignal,
          });

    if (!REDIRECT_STATUSES.has(res.status)) {
      return res;
    }

    const location = res.headers?.get?.('location');
    if (!location) {
      return res;
    }

    try {
      await res.body?.cancel?.();
    } catch {
      // best-effort cancel before redirect
    }

    let nextUrl;
    try {
      const parsedNext = new URL(String(location).trim(), currentUrl);
      if (parsedNext.protocol !== 'http:' && parsedNext.protocol !== 'https:') {
        throw makeUnsafeUrlError(
          'INVALID_MEDIA_URL',
          `Unsupported redirect URL scheme: ${parsedNext.protocol}`,
        );
      }
      nextUrl = parsedNext.toString();
    } catch (err) {
      if (err && typeof err === 'object' && err.code === 'INVALID_MEDIA_URL') throw err;
      throw makeUnsafeUrlError(
        'INVALID_MEDIA_URL',
        `Invalid redirect URL: ${String(location).trim().slice(0, 120)}`,
      );
    }
    if (method !== 'GET' && method !== 'HEAD') {
      if (res.status === 307 || res.status === 308) {
        if (!staySameOrigin || !baseUrl || !isSameOrigin(nextUrl, baseUrl)) {
          throw makeUnsafeUrlError(
            'UNSAFE_REDIRECT',
            `Refusing cross-origin HTTP ${res.status} redirect on ${method}`,
          );
        }
      } else {
        throw makeUnsafeUrlError(
          'UNSUPPORTED_REDIRECT',
          `${method} received HTTP ${res.status} redirect; update MAAS_BASE_URL to the canonical endpoint`,
        );
      }
    }

    if (hop >= maxRedirects) {
      throw makeUnsafeUrlError('TOO_MANY_REDIRECTS', `Exceeded maximum redirect limit (${maxRedirects})`);
    }
    currentUrl = nextUrl;
  }

  throw makeUnsafeUrlError('TOO_MANY_REDIRECTS', `Exceeded maximum redirect limit (${maxRedirects})`);
}

export function extractJobId(obj) {
  const candidates = [
    obj?.job_id,
    obj?.task_id,
    obj?.id,
    obj?.data?.job_id,
    obj?.data?.task_id,
    obj?.data?.id,
  ];
  for (const v of candidates) {
    if (typeof v === 'string' && v.trim() !== '') return v.trim();
    if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) return String(v);
  }
  return '';
}

export function extractMediaUrl(obj, primaryKey) {
  const dataFirst = Array.isArray(obj?.data) ? obj.data[0] : null;
  const candidates = [
    obj?.[primaryKey],
    obj?.content?.[primaryKey],
    obj?.output?.[primaryKey],
    obj?.result?.[primaryKey],
    obj?.url,
    obj?.output?.url,
    obj?.result?.url,
    dataFirst?.[primaryKey],
    dataFirst?.url,
  ];
  for (const v of candidates) {
    if (typeof v === 'string' && v.trim() !== '') return v.trim();
  }
  return '';
}

export function extractBase64(obj) {
  const dataFirst = Array.isArray(obj?.data) ? obj.data[0] : null;
  const candidates = [
    obj?.b64_json,
    obj?.content?.b64_json,
    obj?.output?.b64_json,
    obj?.result?.b64_json,
    dataFirst?.b64_json,
  ];
  for (const v of candidates) {
    if (typeof v === 'string' && v.length > 0) return v;
  }
  return '';
}

export function extractCredits(obj) {
  for (const v of [obj?.credits, obj?.usage?.credits]) {
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return v;
  }
  return undefined;
}

export function isContentRejected(rawStatus, message) {
  if (rawStatus === 'content_filtered' || rawStatus === 'blocked') return true;
  return typeof message === 'string' && CONTENT_REJECTED_RE.test(message);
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
  const jitterRatio = typeof opts.jitterRatio === 'number' && opts.jitterRatio > 0 ? opts.jitterRatio : 0;
  const randomImpl = opts.randomImpl || Math.random;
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
      if (typeof err?.retryAfterMs === 'number' && Number.isFinite(err.retryAfterMs) && err.retryAfterMs >= 0) {
        delayMs = Math.min(maxDelayMs, Math.max(delayMs, Math.floor(err.retryAfterMs)));
      }
      if (jitterRatio > 0 && delayMs > 0) {
        delayMs = Math.min(maxDelayMs, Math.round(delayMs * (1 + randomImpl() * jitterRatio)));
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

export function makeMediaTooLargeError(actualBytes, maxBytes, direction) {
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

export async function readResponseTextLimited(res, maxBytes = DEFAULT_MAX_JSON_BYTES) {
  const limit = Math.min(positiveInt(maxBytes, DEFAULT_MAX_JSON_BYTES), MAX_SAFE_TEXT_BYTES);
  const buf = await readResponseBytesLimited(res, limit);
  return buf.toString('utf8');
}

export function decodeBase64MediaLimited(rawB64, maxBytes = DEFAULT_MAX_DOWNLOAD_BYTES) {
  const limit = positiveInt(maxBytes, DEFAULT_MAX_DOWNLOAD_BYTES);
  const raw = String(rawB64 ?? '');
  const maxRawChars = Math.ceil((limit * 4) / 3);
  if (raw.length > limit * 2 + 65_536) {
    throw makeMediaTooLargeError(Math.floor((raw.length * 3) / 4), limit, 'download');
  }
  const cleaned = stripDataUriBase64(raw);
  if (!cleaned) return Buffer.alloc(0);
  const pad = cleaned.endsWith('==') ? 2 : cleaned.endsWith('=') ? 1 : 0;
  const unpaddedLen = cleaned.length - pad;
  if (unpaddedLen > maxRawChars) {
    throw makeMediaTooLargeError(Math.floor((unpaddedLen * 3) / 4), limit, 'download');
  }
  const buf = Buffer.from(cleaned, 'base64');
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

const VIDEO_ATOMS = new Set(['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip', 'pnot', 'moof', 'styp']);
const AUDIO_ATOMS = new Set(['ftyp', 'moov', 'mdat', 'styp']);
const IMAGE_FTYP_BRANDS = new Set(['avif', 'avis', 'heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1', 'miaf']);

function hasMediaMagic(buf, kind) {
  if (kind === 'image') {
    if (
      buf.length >= 8 &&
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47 &&
      buf[4] === 0x0d &&
      buf[5] === 0x0a &&
      buf[6] === 0x1a &&
      buf[7] === 0x0a
    ) {
      return true; // PNG
    }
    if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true; // JPEG
    if (buf.length >= 6 && (startsWithAscii(buf, 'GIF87a') || startsWithAscii(buf, 'GIF89a'))) return true; // GIF
    if (buf.length >= 12 && startsWithAscii(buf, 'RIFF') && startsWithAscii(buf, 'WEBP', 8)) return true; // WebP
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
    if (
      buf.length >= 12 &&
      startsWithAscii(buf, 'ftyp', 4) &&
      IMAGE_FTYP_BRANDS.has(buf.subarray(8, 12).toString('ascii').toLowerCase())
    ) {
      return true; // AVIF / HEIC
    }
    return false;
  }

  if (kind === 'video') {
    if (buf.length >= 8 && VIDEO_ATOMS.has(buf.subarray(4, 8).toString('ascii'))) return true; // MP4 / MOV
    if (buf.length >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return true; // EBML
    if (buf.length >= 12 && startsWithAscii(buf, 'RIFF') && startsWithAscii(buf, 'AVI ', 8)) return true; // AVI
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
    if (buf.length >= 189 && buf[0] === 0x47 && buf[188] === 0x47) return true; // MPEG-TS
    if (buf.length >= 4 && startsWithAscii(buf, 'OggS')) return true; // Ogg
    return false;
  }

  if (kind === 'audio') {
    if (buf.length >= 12 && startsWithAscii(buf, 'RIFF') && startsWithAscii(buf, 'WAVE', 8)) return true; // WAV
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

const JSON_OBJECT_ERROR_PREFIX_RE =
  /^\{\s*"(?:error|errors|message|msg|detail|details|code|status|type|reason|err)"\s*:/i;
const JSON_ARRAY_ERROR_PREFIX_RE =
  /^\[\s*\{\s*"(?:error|errors|message|msg|detail|details|code|status|type|reason|err)"\s*:/i;
const JSON_ERROR_KEYS = ['error', 'errors', 'message', 'msg', 'detail', 'details', 'code', 'status', 'reason', 'err'];

function sniffTextErrorPayload(buf, mime = '') {
  const head = buf
    .subarray(0, Math.min(buf.length, 512))
    .toString('utf8')
    .replace(/^\uFEFF/, '')
    .trimStart();
  if (!head) return null;

  const lower = head.toLowerCase();
  if (
    lower.startsWith('<!doctype html') ||
    lower.startsWith('<html') ||
    lower.startsWith('<head') ||
    lower.startsWith('<body') ||
    lower.startsWith('<h1')
  ) {
    return 'HTML';
  }
  if (lower.startsWith('<svg')) {
    return 'SVG';
  }
  if (lower.startsWith('<?xml') || lower.startsWith('<error')) {
    return 'XML';
  }
  const isMediaMime =
    mime.startsWith('image/') ||
    mime.startsWith('video/') ||
    mime.startsWith('audio/') ||
    mime === 'application/octet-stream' ||
    mime === 'binary/octet-stream';

  if (head.startsWith('{')) {
    if (buf.length <= 65_536) {
      try {
        const parsed = JSON.parse(buf.toString('utf8'));
        if (parsed && typeof parsed === 'object') return 'JSON';
      } catch {
        // not valid JSON
      }
    }
    if (JSON_OBJECT_ERROR_PREFIX_RE.test(head)) {
      return 'JSON';
    }
    if (mime && !isMediaMime) {
      return 'JSON';
    }
  }
  if (head.startsWith('[')) {
    if (buf.length <= 65_536) {
      try {
        const parsed = JSON.parse(buf.toString('utf8'));
        if (
          Array.isArray(parsed) &&
          parsed.some((item) => item && typeof item === 'object' && JSON_ERROR_KEYS.some((k) => k in item))
        ) {
          return 'JSON';
        }
      } catch {
        // not valid JSON
      }
    }
    if (JSON_ARRAY_ERROR_PREFIX_RE.test(head)) {
      return 'JSON';
    }
  }
  return null;
}

/**
 * Reject empty/whitespace-only payloads, gzip payloads, HTTP 200 text/HTML/JSON/XML/JS/SVG responses,
 * payloads whose leading bytes sniff as HTML/XML/SVG/JSON error bodies, and payloads lacking valid
 * media magic bytes for known `image`/`video`/`audio` kinds.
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
    const snippet = safeSnippetFromBuffer(buf, 200, secret);
    throw makeMediaValidationError(
      `Unexpected ${kind} response (HTTP ${status}, content-type ${mime}): ${snippet}`,
    );
  }

  if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
    throw makeMediaValidationError(
      `Unexpected ${kind} response (HTTP ${status}, compressed gzip payload)`,
    );
  }

  const sniffed = sniffTextErrorPayload(buf, mime);
  if (sniffed) {
    const snippet = safeSnippetFromBuffer(buf, 200, secret);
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
    } else if (!hasMediaMagic(buf, kind)) {
      const snippet = safeSnippetFromBuffer(buf, 200, secret);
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

function sleepSyncMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function registerSignalCleanup() {
  if (signalCleanupRegistered) return;
  signalCleanupRegistered = true;
  const cleanup = (exitCode) => {
    for (const tmp of [...activeTempFiles]) {
      removeIfExists(tmp);
      activeTempFiles.delete(tmp);
    }
    for (const release of [...activeLockCleanups]) {
      try {
        release();
      } catch {
        // best-effort cleanup
      }
    }
    process.exit(exitCode);
  };
  process.once('SIGINT', () => cleanup(130));
  process.once('SIGTERM', () => cleanup(143));
}

/**
 * Acquire an exclusive sidecar lockfile using `O_CREAT | O_EXCL` (`'wx'`), recovering stale locks
 * older than `staleAgeMs` (default 30m) or owned by a dead PID on POSIX.
 */
export function acquireJobLock(lockPath, opts = {}) {
  const staleAgeMs = positiveInt(opts.staleAgeMs, DEFAULT_LOCK_STALE_MS);
  const nowImpl = opts.nowImpl || (() => Date.now());
  mkdirSync(dirname(lockPath), { recursive: true });
  const token = randomBytes(8).toString('hex');
  const reclaimPath = `${lockPath}.reclaim`;
  const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  const tryReclaimStaleReclaim = () => {
    try {
      const rSt = statSync(reclaimPath);
      if (nowImpl() - rSt.mtimeMs <= 10_000) return false;
      let rHolder = null;
      try {
        rHolder = JSON.parse(readFileSync(reclaimPath, 'utf8'));
      } catch {
        rHolder = null;
      }
      const rStAfter = statSync(reclaimPath);
      if (rStAfter.ino !== rSt.ino || rStAfter.dev !== rSt.dev || nowImpl() - rStAfter.mtimeMs <= 10_000) {
        return false;
      }
      let curRHolder = null;
      try {
        curRHolder = JSON.parse(readFileSync(reclaimPath, 'utf8'));
      } catch {
        curRHolder = null;
      }
      const sameReclaimToken =
        isObj(rHolder) &&
        isObj(curRHolder) &&
        typeof rHolder.token === 'string' &&
        rHolder.token.length > 0 &&
        curRHolder.token === rHolder.token;
      const sameLegacyReclaim =
        isObj(rHolder) &&
        isObj(curRHolder) &&
        rHolder.token === undefined &&
        curRHolder.token === undefined &&
        typeof rHolder.pid === 'number' &&
        typeof rHolder.createdAt === 'number' &&
        rHolder.pid === curRHolder.pid &&
        rHolder.createdAt === curRHolder.createdAt;
      const rPid =
        isObj(rHolder) && typeof rHolder.pid === 'number' && Number.isInteger(rHolder.pid)
          ? rHolder.pid
          : null;
      const rAliveOnPosix =
        process.platform !== 'win32' && rPid !== null && rPid !== process.pid && isPidAlive(rPid);
      if (rAliveOnPosix || (!sameReclaimToken && !sameLegacyReclaim && !(rHolder === null && curRHolder === null))) {
        return false;
      }
      // Rename aside before unlinking so two racing reclaimers cannot unlink a newer live .reclaim file.
      const staleTmp = `${reclaimPath}.stale-${process.pid}-${randomBytes(4).toString('hex')}`;
      try {
        renameSync(reclaimPath, staleTmp);
        let movedHolder = null;
        let movedSameInode = false;
        try {
          const movedSt = statSync(staleTmp);
          movedSameInode = movedSt.ino === rSt.ino && movedSt.dev === rSt.dev;
          movedHolder = JSON.parse(readFileSync(staleTmp, 'utf8'));
        } catch {
          movedHolder = null;
        }
        const sameMovedToken =
          isObj(rHolder) &&
          isObj(movedHolder) &&
          typeof rHolder.token === 'string' &&
          rHolder.token.length > 0 &&
          movedHolder.token === rHolder.token;
        const sameMovedLegacy =
          isObj(rHolder) &&
          isObj(movedHolder) &&
          rHolder.token === undefined &&
          movedHolder.token === undefined &&
          typeof rHolder.pid === 'number' &&
          typeof rHolder.createdAt === 'number' &&
          movedHolder.pid === rHolder.pid &&
          movedHolder.createdAt === rHolder.createdAt;
        const sameMovedNull = rHolder === null && movedHolder === null && movedSameInode;
        if (!sameMovedToken && !sameMovedLegacy && !sameMovedNull) {
          try {
            linkSync(staleTmp, reclaimPath);
          } catch {
            // a newer .reclaim already occupies reclaimPath
          }
          return false;
        }
        return true;
      } catch {
        // already moved/removed by another reclaimer
        return false;
      } finally {
        removeIfExists(staleTmp);
      }
    } catch {
      return false;
    }
  };

  for (let attempt = 0; attempt < 3; attempt += 1) {
    let fd;
    try {
      fd = openSync(lockPath, 'wx');
      const payload = JSON.stringify({ pid: process.pid, token, createdAt: nowImpl() });
      writeFileSync(fd, payload, 'utf8');
      closeSync(fd);
      fd = undefined;

      let released = false;
      const releaseReclaimIfToken = (expectedToken) => {
        try {
          if (existsSync(reclaimPath)) {
            const curR = JSON.parse(readFileSync(reclaimPath, 'utf8'));
            if (curR?.token === expectedToken) removeIfExists(reclaimPath);
          }
        } catch {
          // ignore
        }
      };
      const heartbeatMs = Math.min(
        MAX_TIMEOUT_MS,
        staleAgeMs >= 30_000
          ? Math.max(10_000, Math.floor(staleAgeMs / 3))
          : Math.max(1, Math.min(staleAgeMs - 1 || 1, Math.max(50, Math.floor(staleAgeMs / 3)))),
      );
      const heartbeatTimer =
        opts.heartbeat === false
          ? null
          : setInterval(() => {
              if (released) return;
              const hbReclaimToken = randomBytes(8).toString('hex');
              let hbReclaimFd;
              let ownsHbReclaim = false;
              let wroteHbToken = false;
              try {
                // Guard heartbeat writes with .reclaim so a paused holder can never clobber a newly reclaimed lock.
                hbReclaimFd = openSync(reclaimPath, 'wx');
                ownsHbReclaim = true;
                writeFileSync(
                  hbReclaimFd,
                  JSON.stringify({ pid: process.pid, token: hbReclaimToken, createdAt: nowImpl() }),
                  'utf8',
                );
                wroteHbToken = true;
                closeSync(hbReclaimFd);
                hbReclaimFd = undefined;

                const cur = JSON.parse(readFileSync(lockPath, 'utf8'));
                const curRefAt =
                  typeof cur?.updatedAt === 'number' && Number.isFinite(cur.updatedAt)
                    ? cur.updatedAt
                    : typeof cur?.createdAt === 'number' && Number.isFinite(cur.createdAt)
                      ? cur.createdAt
                      : null;
                const nowMs = nowImpl();
                if (cur?.token === token && curRefAt !== null && nowMs - curRefAt <= staleAgeMs) {
                  writeFileAtomic(
                    lockPath,
                    Buffer.from(JSON.stringify({ ...cur, updatedAt: nowMs }), 'utf8'),
                  );
                } else if (heartbeatTimer !== null) {
                  clearInterval(heartbeatTimer);
                }
              } catch (hbErr) {
                if (hbReclaimFd !== undefined) {
                  try {
                    closeSync(hbReclaimFd);
                  } catch {
                    // ignore
                  }
                  if (!wroteHbToken) {
                    try {
                      unlinkSync(reclaimPath);
                    } catch {
                      // best-effort cleanup on write failure
                    }
                  }
                }
                if (hbErr?.code === 'EEXIST') {
                  // A reclaim is currently active; skip this tick rather than racing the reclaimer.
                  return;
                }
                // ignore transient lock read/write errors while alive
              } finally {
                if (ownsHbReclaim) {
                  releaseReclaimIfToken(hbReclaimToken);
                }
              }
            }, heartbeatMs);
      heartbeatTimer?.unref?.();

      const release = () => {
        if (released) return;
        released = true;
        if (heartbeatTimer !== null) {
          clearInterval(heartbeatTimer);
        }
        activeLockCleanups.delete(release);
        const deadline = Date.now() + 1_000;
        let delayMs = 5;
        let staleReclaimCount = 0;
        for (;;) {
          const relReclaimToken = randomBytes(8).toString('hex');
          let relReclaimFd;
          let ownsRelReclaim = false;
          let wroteRelToken = false;
          try {
            // Guard release token-check-and-unlink with .reclaim so a paused holder can never unlink another active owner's lock.
            relReclaimFd = openSync(reclaimPath, 'wx');
            ownsRelReclaim = true;
            writeFileSync(
              relReclaimFd,
              JSON.stringify({ pid: process.pid, token: relReclaimToken, createdAt: nowImpl() }),
              'utf8',
            );
            wroteRelToken = true;
            closeSync(relReclaimFd);
            relReclaimFd = undefined;

            if (existsSync(lockPath)) {
              const cur = JSON.parse(readFileSync(lockPath, 'utf8'));
              if (cur?.token === token) {
                unlinkSync(lockPath);
              }
            }
            return;
          } catch (relErr) {
            if (relReclaimFd !== undefined) {
              try {
                closeSync(relReclaimFd);
              } catch {
                // ignore
              }
              if (!wroteRelToken) {
                try {
                  unlinkSync(reclaimPath);
                } catch {
                  // best-effort cleanup on write failure
                }
              }
            }
            if (relErr?.code === 'EEXIST' && !ownsRelReclaim) {
              if (deadline - Date.now() <= 0) return;
              if (staleReclaimCount < 3 && tryReclaimStaleReclaim()) {
                staleReclaimCount += 1;
                continue;
              }
              const remainingMs = deadline - Date.now();
              if (remainingMs <= 0) return;
              sleepSyncMs(Math.min(delayMs, remainingMs));
              delayMs = Math.min(100, delayMs * 2);
              continue;
            }
            // best-effort cleanup
            return;
          } finally {
            if (ownsRelReclaim) {
              releaseReclaimIfToken(relReclaimToken);
            }
          }
        }
      };
      activeLockCleanups.add(release);
      return release;
    } catch (err) {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // ignore
        }
        try {
          unlinkSync(lockPath);
        } catch {
          // best-effort cleanup on write failure (e.g. ENOSPC) so no 0-byte orphan lock blocks retries
        }
      }
      if (err?.code !== 'EEXIST') throw err;

      let holder = null;
      let origIno = null;
      let origDev = null;
      let fileAgeMs = 0;
      try {
        const st = statSync(lockPath);
        origIno = st.ino;
        origDev = st.dev;
        fileAgeMs = nowImpl() - st.mtimeMs;
        holder = JSON.parse(readFileSync(lockPath, 'utf8'));
      } catch {
        holder = null;
      }

      const holderRefAt =
        typeof holder?.updatedAt === 'number' && Number.isFinite(holder.updatedAt)
          ? holder.updatedAt
          : typeof holder?.createdAt === 'number' && Number.isFinite(holder.createdAt)
            ? holder.createdAt
            : null;
      const ageMs = holderRefAt !== null ? nowImpl() - holderRefAt : fileAgeMs;
      const holderPid = typeof holder?.pid === 'number' && Number.isInteger(holder.pid) ? holder.pid : null;
      const deadOnPosix =
        process.platform !== 'win32' && holderPid !== null && holderPid !== process.pid && !isPidAlive(holderPid);
      const isStale = ageMs > staleAgeMs || deadOnPosix || (holder === null && fileAgeMs > 5_000);

      if (isStale && attempt < 2) {
        const reclaimToken = randomBytes(8).toString('hex');
        let reclaimFd;
        let ownsReclaim = false;
        try {
          reclaimFd = openSync(reclaimPath, 'wx');
          ownsReclaim = true;
          writeFileSync(
            reclaimFd,
            JSON.stringify({ pid: process.pid, token: reclaimToken, createdAt: nowImpl() }),
            'utf8',
          );
          closeSync(reclaimFd);
          reclaimFd = undefined;
          // Re-verify inside the reclaim lock so two reclaimers cannot unlink a newly acquired live lock.
          let curHolder = null;
          let curIno = null;
          let curDev = null;
          let curAgeMs = 0;
          let exists = false;
          try {
            const curSt = statSync(lockPath);
            exists = true;
            curIno = curSt.ino;
            curDev = curSt.dev;
            curAgeMs = nowImpl() - curSt.mtimeMs;
            curHolder = JSON.parse(readFileSync(lockPath, 'utf8'));
          } catch {
            curHolder = null;
          }
          if (exists) {
            const sameToken =
              isObj(holder) &&
              isObj(curHolder) &&
              typeof holder.token === 'string' &&
              holder.token.length > 0 &&
              curHolder.token === holder.token;
            const sameLegacyLock =
              isObj(holder) &&
              isObj(curHolder) &&
              holder.token === undefined &&
              curHolder.token === undefined &&
              typeof holder.pid === 'number' &&
              typeof holder.createdAt === 'number' &&
              holder.pid === curHolder.pid &&
              holder.createdAt === curHolder.createdAt &&
              origIno !== null &&
              curIno === origIno &&
              curDev === origDev;
            const sameUnreadable =
              holder === null &&
              curHolder === null &&
              origIno !== null &&
              curIno === origIno &&
              curDev === origDev &&
              curAgeMs > 5_000;
            if (sameToken || sameLegacyLock || sameUnreadable) {
              removeIfExists(lockPath);
            }
          }
        } catch (reclaimErr) {
          if (reclaimFd !== undefined) {
            try {
              closeSync(reclaimFd);
            } catch {
              // ignore
            }
            reclaimFd = undefined;
          }
          if (reclaimErr?.code === 'EEXIST') {
            tryReclaimStaleReclaim();
          }
        } finally {
          if (ownsReclaim) {
            try {
              if (existsSync(reclaimPath)) {
                const curR = JSON.parse(readFileSync(reclaimPath, 'utf8'));
                if (curR?.token === reclaimToken) removeIfExists(reclaimPath);
              }
            } catch {
              // ignore
            }
          }
        }
        continue;
      }
      const lockErr = new Error(
        `Job sidecar is locked by another process${holderPid ? ` (pid ${holderPid})` : ''}: ${lockPath}`,
      );
      lockErr.name = 'JobLockedError';
      lockErr.code = 'JOB_LOCKED';
      lockErr.retryable = false;
      throw lockErr;
    }
  }

  const lockErr = new Error(`Unable to acquire job sidecar lock: ${lockPath}`);
  lockErr.name = 'JobLockedError';
  lockErr.code = 'JOB_LOCKED';
  lockErr.retryable = false;
  throw lockErr;
}

const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const errDetail = (err) => {
  const message = err instanceof Error ? err.message : String(err);
  const code = err && typeof err === 'object' && typeof err.code === 'string' && err.code.trim() ? err.code.trim() : '';
  return code && !message.includes(code) ? `${code}: ${message}` : message;
};

/**
 * Inspect an existing adapter sidecar fail-closed.
 * - Rejects directories, symlinks, and other non-regular files (prevents EISDIR/symlink bypasses).
 * - Preserves `submitting` sentinels (blocks automatic re-billing unless `allowForceRetry` is explicitly enabled).
 * - Resumes `ready_to_download` receipts for identical `reqHash` without re-submitting.
 * - Fails closed on mismatched `reqHash` or `quoteHash` rather than overwriting an existing receipt.
 */
export function inspectSidecar(sidecarPath, reqHash, opts = {}) {
  const { quoteHash = null, allowForceRetry = false } = opts;
  const st = lstatSync(sidecarPath, { throwIfNoEntry: false });
  if (!st) return { state: 'missing' };
  if (!st.isFile()) {
    return {
      state: 'invalid',
      reason: `Existing job sidecar ${sidecarPath} is not a regular file (check upstream history or remove it explicitly before retrying)`,
    };
  }
  let saved;
  try {
    saved = JSON.parse(readFileSync(sidecarPath, 'utf8'));
  } catch (err) {
    return {
      state: 'corrupt',
      reason: `Existing job sidecar ${sidecarPath} is unreadable or corrupted (check upstream history or remove it explicitly before retrying): ${errDetail(err)}`,
    };
  }
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) {
    return {
      state: 'corrupt',
      reason: `Existing job sidecar ${sidecarPath} is not a valid JSON object (check upstream history or remove it explicitly before retrying)`,
    };
  }
  if (saved.state === 'submitting') {
    if (allowForceRetry) return { state: 'missing', forced: true };
    return {
      state: 'submitting',
      saved,
      reason: `Existing job sidecar ${sidecarPath} marks an in-flight/ambiguous submission (OUTCOME_UNKNOWN: check upstream history before removing it or retrying with MAAS_FORCE_RETRY=1)`,
    };
  }
  if (saved.state === 'ready_to_download') {
    const savedJobId = extractJobId({ job_id: saved.jobId });
    const hasMediaUrl = typeof saved.mediaUrl === 'string' && saved.mediaUrl.length > 0;
    if (typeof saved.reqHash !== 'string' || !saved.reqHash || (!hasMediaUrl && !savedJobId)) {
      return {
        state: 'corrupt',
        reason: `Existing download sidecar ${sidecarPath} is missing valid mediaUrl/jobId or reqHash fields (check upstream history or remove it explicitly before retrying)`,
      };
    }
    if (saved.reqHash !== reqHash) {
      return {
        state: 'mismatch',
        saved,
        reason: `Existing download sidecar ${sidecarPath} belongs to a different request (check upstream history or remove it explicitly before retrying)`,
      };
    }
    return { state: 'ready_to_download', saved, jobId: savedJobId || null };
  }
  const savedJobId = extractJobId({ job_id: saved.jobId });
  if (typeof saved.reqHash !== 'string' || !saved.reqHash || !savedJobId) {
    return {
      state: 'corrupt',
      reason: `Existing job sidecar ${sidecarPath} is missing valid jobId/reqHash fields (check upstream history or remove it explicitly before retrying)`,
    };
  }
  if (saved.quoteHash !== undefined && (typeof saved.quoteHash !== 'string' || !SHA256_HEX_RE.test(saved.quoteHash))) {
    return {
      state: 'corrupt',
      reason: `Existing job sidecar ${sidecarPath} has an invalid quoteHash field (check upstream history or remove it explicitly before retrying)`,
    };
  }
  if ((quoteHash && saved.quoteHash !== quoteHash) || (saved.quoteHash && saved.reqHash !== reqHash)) {
    return {
      state: 'mismatch',
      saved,
      reason: `Existing job sidecar ${sidecarPath} does not match this quote or input (check upstream history or remove it explicitly before retrying)`,
    };
  }
  if (saved.reqHash !== reqHash) {
    return {
      state: 'mismatch',
      saved,
      reason: `Existing job sidecar ${sidecarPath} belongs to a different request (check upstream history or remove it explicitly before retrying)`,
    };
  }
  return { state: 'resume', saved, jobId: savedJobId };
}

export function writeFileAtomic(destPath, buf) {
  mkdirSync(dirname(destPath), { recursive: true });
  const tmp = `${destPath}.tmp-${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`;
  activeTempFiles.add(tmp);
  try {
    writeFileSync(tmp, buf);
    const maxRenameAttempts = process.platform === 'win32' ? 5 : 1;
    for (let attempt = 1; attempt <= maxRenameAttempts; attempt += 1) {
      try {
        renameSync(tmp, destPath);
        break;
      } catch (err) {
        if (
          process.platform === 'win32' &&
          (err?.code === 'EPERM' || err?.code === 'EBUSY') &&
          attempt < maxRenameAttempts
        ) {
          sleepSyncMs(25 * attempt);
          continue;
        }
        throw err;
      }
    }
  } catch (err) {
    removeIfExists(tmp);
    throw err;
  } finally {
    activeTempFiles.delete(tmp);
  }
}
