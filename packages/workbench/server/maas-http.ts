import { promises as dnsPromises } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { Readable } from 'node:stream';

export const MAX_JSON_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const PRE_CONNECT_ERROR_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN']);

function combineSignals(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildCaseInsensitivePctRegex(encoded: string): RegExp {
  const parts = encoded.split(/(%[0-9A-Fa-f]{2})/g);
  const pattern = parts
    .map((part) => {
      if (/^%[0-9A-Fa-f]{2}$/.test(part)) {
        const hex = part.slice(1);
        const chars = [...hex].map((ch) => (/[A-Fa-f]/.test(ch) ? `[${ch.toLowerCase()}${ch.toUpperCase()}]` : ch));
        return `%${chars.join('')}`;
      }
      return escapeRegExp(part);
    })
    .join('');
  return new RegExp(pattern, 'g');
}

export function redactSecret(text: string, secret?: string): string {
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

export function normalizeMaasBaseUrl(raw: string): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) return '';
  if (trimmed.includes('?') || trimmed.includes('#')) {
    throw new Error('MaaS base URL must not contain query parameters or hash');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('MaaS base URL must be a valid http:// or https:// URL');
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
    throw new Error('MaaS base URL must use http:// or https://');
  }
  if (parsed.username || parsed.password) {
    throw new Error('MaaS base URL must not contain userinfo credentials');
  }
  if (parsed.search || parsed.hash) {
    throw new Error('MaaS base URL must not contain query parameters or hash');
  }
  const normalizedPath = parsed.pathname.replace(/\/+$/, '').replace(/\/v1$/i, '').replace(/\/+$/, '');
  return `${parsed.origin}${normalizedPath}`;
}

function isPrivateIpv4Octets(a: number, b: number): boolean {
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

function normalizeHostForIpCheck(rawHost: string): string {
  const stripped = rawHost
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  return (stripped.split('%')[0] ?? '').replace(/\.+$/, '');
}

function parseNonStandardIpv4Octets(host: string): [number, number] | null {
  const parts = host.split('.');
  if (parts.length < 1 || parts.length > 4) return null;
  const values: bigint[] = [];
  for (const part of parts) {
    let val: bigint | null = null;
    if (/^0x[0-9a-f]+$/.test(part)) val = BigInt(part);
    else if (/^0[0-7]+$/.test(part)) val = BigInt(`0o${part.slice(1)}`);
    else if (/^(?:0|[1-9][0-9]*)$/.test(part)) val = BigInt(part);
    if (val === null) return null;
    values.push(val);
  }
  const lastIdx = values.length - 1;
  for (let i = 0; i < lastIdx; i += 1) {
    if (values[i]! > 255n) return null;
  }
  const maxLast = 1n << BigInt(8 * (5 - values.length));
  if (values[lastIdx]! >= maxLast) return null;
  let addr = values[lastIdx]!;
  for (let i = 0; i < lastIdx; i += 1) {
    addr += values[i]! * 256n ** BigInt(3 - i);
  }
  return [Number((addr >> 24n) & 0xffn), Number((addr >> 16n) & 0xffn)];
}

function expandIpv6Groups(host: string): number[] | null {
  let normalized = host;
  let ipv4Tail: number[] | null = null;
  const lastColon = normalized.lastIndexOf(':');
  if (lastColon !== -1 && normalized.slice(lastColon + 1).includes('.')) {
    const tailParts = normalized
      .slice(lastColon + 1)
      .split('.')
      .map(Number);
    if (tailParts.length !== 4 || tailParts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    ipv4Tail = [(tailParts[0]! << 8) | tailParts[1]!, (tailParts[2]! << 8) | tailParts[3]!];
    normalized =
      lastColon > 0 && normalized[lastColon - 1] === ':'
        ? normalized.slice(0, lastColon + 1)
        : normalized.slice(0, lastColon);
  }
  const halves = normalized.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : [];
  const fill = 8 - left.length - right.length - (ipv4Tail ? 2 : 0);
  if (halves.length === 2 ? fill < 0 : fill !== 0) return null;
  const groups = [
    ...left.map((seg) => parseInt(seg, 16)),
    ...(halves.length === 2 ? new Array<number>(fill).fill(0) : []),
    ...right.map((seg) => parseInt(seg, 16)),
    ...(ipv4Tail ?? []),
  ];
  return groups.length === 8 && groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? groups : null;
}

function isPrivateOrMetadataHost(rawHost: string): boolean {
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
    return isPrivateIpv4Octets(a!, b!);
  }
  if (ipVersion === 6) {
    const g = expandIpv6Groups(host);
    if (!g) return true;
    const allZeroPrefix = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0;
    if (allZeroPrefix && g[5] === 0 && g[6] === 0 && (g[7] === 0 || g[7] === 1)) return true;
    if (allZeroPrefix && (g[5] === 0xffff || g[5] === 0)) {
      return isPrivateIpv4Octets((g[6]! >> 8) & 0xff, g[6]! & 0xff);
    }
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) return true;
    if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) return true;
    if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0x0001) return true;
    if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true;
    if (g[0] === 0x2001 && g[1] === 0x0000) return true;
    if (g[0] === 0x2002) return true;
    if ((g[0]! & 0xfe00) === 0xfc00 || (g[0]! & 0xffc0) === 0xfe80 || (g[0]! & 0xff00) === 0xff00) return true;
    return false;
  }
  const altIpv4 = parseNonStandardIpv4Octets(host);
  return altIpv4 ? isPrivateIpv4Octets(altIpv4[0], altIpv4[1]) : false;
}

function isSameHttpOrigin(targetUrl: string, baseUrl: string): boolean {
  try {
    const target = new URL(targetUrl);
    const base = new URL(baseUrl);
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

export function isPreConnectNetworkError(err: unknown): boolean {
  let cur: unknown = err;
  for (let depth = 0; cur && typeof cur === 'object' && depth < 4; depth += 1) {
    const rec = cur as { name?: unknown; code?: unknown; cause?: unknown };
    if (rec.name === 'AbortError' || rec.name === 'TimeoutError') return false;
    if (typeof rec.code === 'string' && PRE_CONNECT_ERROR_CODES.has(rec.code)) return true;
    cur = rec.cause;
  }
  return false;
}

export function createCancelledError(): Error {
  const err = new Error('Task cancelled by user');
  err.name = 'AbortError';
  return err;
}

export async function readResponseTextLimited(res: Response, maxBytes = MAX_JSON_BYTES): Promise<string> {
  const rawLen = res.headers?.get?.('content-length');
  if (rawLen !== null && rawLen !== undefined && rawLen.trim() !== '') {
    const declared = Number(rawLen.trim());
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel?.().catch(() => {});
      throw new Error(`Response body exceeds maximum allowed size (${declared} > ${maxBytes} bytes)`);
    }
  }
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = value instanceof Uint8Array ? value : Buffer.from(value);
        total += chunk.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error(`Response body exceeds maximum allowed size (${total} > ${maxBytes} bytes)`);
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
    return Buffer.concat(chunks, total).toString('utf8');
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > maxBytes) {
    throw new Error(`Response body exceeds maximum allowed size (${buf.length} > ${maxBytes} bytes)`);
  }
  return buf.toString('utf8');
}

function pinnedCrossOriginFetch(
  rawUrl: string,
  method: string,
  headers: Headers,
  validatedRecords: Array<{ address: string; family: 4 | 6 }>,
  signal: AbortSignal,
): Promise<Response> {
  const parsed = new URL(rawUrl);
  const isHttps = parsed.protocol === 'https:';
  const transport = isHttps ? https : http;
  const bareHost = normalizeHostForIpCheck(parsed.hostname);
  const headerObj: Record<string, string> = {};
  headers.forEach((value, key) => {
    headerObj[key] = value;
  });

  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    let req: http.ClientRequest | null = null;
    let activeIncoming: http.IncomingMessage | null = null;
    const cleanup = () => {
      signal.removeEventListener('abort', onAbort);
    };
    const fail = (err: unknown) => {
      cleanup();
      if (activeIncoming && !activeIncoming.destroyed) activeIncoming.destroy(err instanceof Error ? err : undefined);
      req?.destroy(err instanceof Error ? err : undefined);
      if (settled) return;
      settled = true;
      rejectPromise(err);
    };
    const onAbort = () => {
      const reason = signal.reason;
      fail(reason instanceof Error ? reason : Object.assign(new Error('Request aborted'), { name: 'AbortError' }));
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });

    const pinnedLookup = (
      _hostname: string,
      options: { all?: boolean; family?: number } | number,
      callback: (err: NodeJS.ErrnoException | null, address: string | Array<{ address: string; family: number }>, family?: number) => void,
    ) => {
      const wantAll = typeof options === 'object' && options !== null && Boolean(options.all);
      const wantFamily =
        typeof options === 'object' && options !== null && (options.family === 4 || options.family === 6)
          ? options.family
          : 0;
      const matches = wantFamily ? validatedRecords.filter((rec) => rec.family === wantFamily) : validatedRecords;
      if (matches.length === 0) {
        const err = Object.assign(new Error(`No validated IP record for host ${bareHost}`), { code: 'ENOTFOUND' });
        callback(err, '');
        return;
      }
      if (wantAll) {
        callback(null, matches.map((rec) => ({ address: rec.address, family: rec.family })));
      } else {
        callback(null, matches[0]!.address, matches[0]!.family);
      }
    };

    try {
      req = transport.request(
        parsed,
        {
          method,
          headers: headerObj,
          agent: false,
          lookup: pinnedLookup as never,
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
            fail(new Error(`Invalid HTTP status code: ${status}`));
            return;
          }
          const noBody = status === 204 || status === 205 || status === 304 || method === 'HEAD';
          const resHeaders = new Headers();
          for (const [k, v] of Object.entries(incoming.headers)) {
            if (v === undefined) continue;
            if (Array.isArray(v)) {
              for (const item of v) resHeaders.append(k, item);
            } else {
              resHeaders.append(k, v);
            }
          }
          const response = new Response(noBody ? null : (Readable.toWeb(incoming) as unknown as ReadableStream<Uint8Array>), {
            status,
            statusText: incoming.statusMessage || '',
            headers: resHeaders,
          });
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
      req.end();
    } catch (err) {
      fail(err);
    }
  });
}

export async function safeMaasFetch(
  fetchImpl: typeof fetch,
  rawUrl: string,
  baseUrl: string,
  init: RequestInit,
  timeoutMs: number,
  externalSignal?: AbortSignal,
): Promise<Response> {
  const method = String(init.method || 'GET').toUpperCase();
  const baseHeaders = new Headers(init.headers);
  let currentUrl = rawUrl;
  let staySameOrigin = isSameHttpOrigin(currentUrl, baseUrl);
  const deadlineSignal = combineSignals(externalSignal, timeoutMs);

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const hopSameOrigin = isSameHttpOrigin(currentUrl, baseUrl);
    staySameOrigin = staySameOrigin && hopSameOrigin;
    let validatedRecords: Array<{ address: string; family: 4 | 6 }> | null = null;
    if (!staySameOrigin) {
      const host = new URL(currentUrl).hostname;
      if (isPrivateOrMetadataHost(host)) {
        throw new Error(`Blocked cross-origin redirect to private or local host: ${host}`);
      }
      const bareHost = normalizeHostForIpCheck(host);
      if (isIP(bareHost) === 0 && fetchImpl === globalThis.fetch) {
        const records = await dnsPromises.lookup(bareHost, { all: true, verbatim: true });
        const list = Array.isArray(records) ? records : [];
        validatedRecords = [];
        for (const rec of list) {
          if (!rec?.address) continue;
          if (isPrivateOrMetadataHost(rec.address)) {
            throw new Error(`Blocked cross-origin redirect to host ${host} resolving to private IP: ${rec.address}`);
          }
          const family = isIP(rec.address);
          if (family === 4 || family === 6) validatedRecords.push({ address: rec.address, family });
        }
        if (validatedRecords.length === 0) {
          throw new Error(`Blocked cross-origin redirect to host ${host}: no safe IP resolved`);
        }
      }
    }

    const reqHeaders = new Headers(baseHeaders);
    if (!staySameOrigin) {
      reqHeaders.delete('Authorization');
    }

    const res =
      validatedRecords && fetchImpl === globalThis.fetch
        ? await pinnedCrossOriginFetch(currentUrl, method, reqHeaders, validatedRecords, deadlineSignal)
        : await fetchImpl(currentUrl, {
            ...init,
            method,
            headers: reqHeaders,
            redirect: 'manual',
            signal: deadlineSignal,
          });

    if (!REDIRECT_STATUSES.has(res.status)) return res;
    const location = res.headers?.get?.('location');
    if (!location) return res;
    await res.body?.cancel?.().catch(() => {});

    let nextUrl: string;
    try {
      const parsedNext = new URL(location.trim(), currentUrl);
      if (parsedNext.protocol !== 'http:' && parsedNext.protocol !== 'https:') {
        throw new Error(`Unsupported redirect URL scheme: ${parsedNext.protocol}`);
      }
      if (parsedNext.username || parsedNext.password) {
        throw new Error('Refusing redirect URL with userinfo credentials');
      }
      nextUrl = parsedNext.toString();
    } catch (err) {
      throw err instanceof Error ? err : new Error('Invalid redirect URL');
    }

    if (method !== 'GET' && method !== 'HEAD') {
      throw new Error(`Refusing HTTP ${res.status} redirect on ${method}; update MAAS_BASE_URL to the canonical endpoint`);
    }
    if (hop >= MAX_REDIRECTS) {
      throw new Error(`Exceeded maximum redirect limit (${MAX_REDIRECTS})`);
    }
    currentUrl = nextUrl;
  }
  throw new Error(`Exceeded maximum redirect limit (${MAX_REDIRECTS})`);
}
