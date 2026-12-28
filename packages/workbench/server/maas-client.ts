import { promises as dnsPromises } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { Readable } from 'node:stream';
import type {
  AnchorStrategy,
  CostEstimate,
  CostEstimateItem,
  GroupedModels,
  JobModels,
  ModelCapabilityMeta,
  PlannedShot,
  ScriptBeat,
  VoiceMode,
} from '../shared/types.ts';

export interface ModelListEntry {
  id?: string;
  model_name?: string;
  [key: string]: unknown;
}

interface ModelListResponse {
  data?: Array<string | ModelListEntry>;
  models?: Array<string | ModelListEntry>;
}

interface ModelPricingTier {
  cny_per_sec?: number | string | null;
  unit_price?: number | string | null;
  video_token_price_1m?: string | number | null;
  currency?: string;
}

interface ModelDetailResponse {
  currency?: string;
  data?: {
    currency?: string;
    price_model?: {
      currency?: string;
    };
    unit_price?: string | number | null;
    image_price?: string | number | null;
    output_price_per_m?: string | number | null;
    pricing_unit?: string;
    pricing_tiers?: Record<string, ModelPricingTier>;
  };
}

export interface EstimateCostOptions {
  includeAnchorImage?: boolean;
  sourceEdit?: boolean;
  editNarration?: boolean;
  reuseSourceVideo?: boolean;
  editLayers?: readonly { label: string }[];
  editWindows?: readonly { id: string; label: string; seconds: number; kind?: 'local_edit' | 'ai_reshoot'; oversize?: boolean }[];
  ttsText?: string;
}

type ModelGroup = 'llm' | 'image' | 'video' | 'tts';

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

export const WIDE_CHAR_RE =
  /[\u{1100}-\u{115f}\u{2e80}-\u{303f}\u{3040}-\u{30ff}\u{3100}-\u{9fff}\u{ac00}-\u{d7af}\u{f900}-\u{faff}\u{fe30}-\u{fe4f}\u{ff00}-\u{ff60}\u{ffe0}-\u{ffe6}\u{1f300}-\u{1faff}\u{20000}-\u{3134f}]/u;

/** Matches skills/popost/src/video/retarget/marks.ts:unmark — paired *highlight* runs are neither drawn nor counted. */
export function unmarkCaptionText(line: string): string {
  const chars = Array.from(line.trim());
  const runs: [number, number][] = [];
  chars.forEach((c, i) => {
    if (c !== '*') return;
    const last = runs[runs.length - 1];
    if (last && last[1] === i) last[1] = i + 1;
    else runs.push([i, i + 1]);
  });
  const paired = runs.slice(0, runs.length - (runs.length % 2));
  if (paired.length === 0) return chars.join('');
  const drop = new Set<number>();
  for (const [a, b] of paired) {
    for (let j = a; j < b; j++) drop.add(j);
  }
  return chars
    .filter((_c, i) => !drop.has(i))
    .join('')
    .trim();
}

/** Matches skills/popost/src/video/template/capacity.ts:usageOf for mixed CJK + Latin caption lines. */
export function captionUsageOf(text: string, cap: { cjk: number; latin: number }): number {
  const chars = Array.from(unmarkCaptionText(text));
  let wide = 0;
  for (const ch of chars) {
    if (WIDE_CHAR_RE.test(ch)) wide += 1;
  }
  const narrow = chars.length - wide;
  return (wide ? wide / Math.max(cap.cjk, 1e-9) : 0) + (narrow ? narrow / Math.max(cap.latin, 1e-9) : 0);
}

/** Counts visible TTS characters by Unicode codepoints after stripping paired *highlight* markup. */
export function countTtsChars(text: string): number {
  return Array.from(unmarkCaptionText(text)).length;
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

const MAX_JSON_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const PRE_CONNECT_ERROR_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN']);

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

function isPreConnectNetworkError(err: unknown): boolean {
  let cur: unknown = err;
  for (let depth = 0; cur && typeof cur === 'object' && depth < 4; depth += 1) {
    const rec = cur as { name?: unknown; code?: unknown; cause?: unknown };
    if (rec.name === 'AbortError' || rec.name === 'TimeoutError') return false;
    if (typeof rec.code === 'string' && PRE_CONNECT_ERROR_CODES.has(rec.code)) return true;
    cur = rec.cause;
  }
  return false;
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

async function safeMaasFetch(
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

function createCancelledError(): Error {
  const err = new Error('Task cancelled by user');
  err.name = 'AbortError';
  return err;
}

function collectTokens(value: unknown, out: string[]): void {
  if (typeof value === 'string') {
    for (const part of value.split(/[,;]+/)) {
      const trimmed = part.trim().toLowerCase();
      if (trimmed) out.push(trimmed);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === 'string') {
        collectTokens(item, out);
      } else if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>;
        for (const key of ['type', 'name', 'id', 'modality', 'task', 'endpoint']) {
          if (typeof rec[key] === 'string') collectTokens(rec[key], out);
        }
      }
    }
    return;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === true || (typeof v === 'number' && v > 0)) {
        out.push(k.trim().toLowerCase());
      } else if (typeof v === 'string') {
        const lv = v.trim().toLowerCase();
        if (lv && lv !== 'false' && lv !== 'none' && lv !== '0' && lv !== 'no') {
          out.push(k.trim().toLowerCase());
          collectTokens(lv, out);
        }
      }
    }
  }
}

function extractOutputModalitiesFromArrow(raw: string): string[] {
  const idx = raw.lastIndexOf('->');
  if (idx < 0) return [];
  const rhs = raw.slice(idx + 2).trim().toLowerCase();
  if (!rhs) return [];
  return rhs
    .split(/[,;+]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

const EXCLUDED_META_TOKEN_RE =
  /(?:^|[^a-z])(?:embedding|embeddings|embed|rerank|reranker|moderation|ocr|asr|stt|transcrib(?:e|ed|ing|er)?|transcription|translations|3d|upscal(?:e|ed|er|ing)?)(?:$|[^a-z])|speech[-_ ]?to[-_ ]?text|audio[-_ ]?to[-_ ]?text|audio\/transcriptions|audio\/translations/;

const UTILITY_MODEL_ID_RE =
  /(?:^|[^a-z])(?:vsr|upscal(?:e|ed|er|ing)?|lip[-_ ]?sync|ocr|asr|stt|rerank(?:er)?|embedding(?:s)?)(?:$|[^a-z])/;

function explicitRawModalities(meta: Record<string, unknown>, side: 'input' | 'output'): string[] {
  const result: string[] = [];
  const read = (obj: Record<string, unknown>) => {
    collectTokens(obj[side + '_modality'], result);
    collectTokens(obj[side + '_modalities'], result);
  };
  const arrow = (value: unknown) => {
    if (typeof value !== 'string' || !value.includes('->')) return;
    if (side === 'output') result.push(...extractOutputModalitiesFromArrow(value));
    else collectTokens(value.slice(0, value.indexOf('->')), result);
  };
  read(meta);
  arrow(meta.modality);
  const arch = meta.architecture;
  if (arch && typeof arch === 'object' && !Array.isArray(arch)) {
    read(arch as Record<string, unknown>);
    arrow((arch as Record<string, unknown>).modality);
  } else arrow(arch);
  if (meta.modalities && typeof meta.modalities === 'object' && !Array.isArray(meta.modalities)) {
    const nested = meta.modalities as Record<string, unknown>;
    read(nested);
    collectTokens(nested[side], result);
  }
  return result;
}

function explicitModalities(meta: Record<string, unknown>, side: 'input' | 'output'): string[] {
  const raw = explicitRawModalities(meta, side);
  const entries = side === 'output' ? raw.filter((t) => !EXCLUDED_META_TOKEN_RE.test(t)) : raw;
  return entries
    .flatMap((t) => t.split(/[+|/\s]+/))
    .filter((t) => Boolean(t) && (side !== 'output' || !EXCLUDED_META_TOKEN_RE.test(t)))
    .map((t) => t.replace(/^(video|image)s$/, '$1'));
}

function hasStrictDefaultTag(field: unknown): boolean {
  if (typeof field === 'string') {
    return field
      .split(/[,;]+/)
      .map((part) => part.trim().toLowerCase())
      .some((part) => part === 'default' || part === 'recommended');
  }
  if (Array.isArray(field)) {
    return field.some((item) => {
      if (typeof item === 'string') {
        const norm = item.trim().toLowerCase();
        return norm === 'default' || norm === 'recommended';
      }
      if (item && typeof item === 'object') {
        const obj = item as Record<string, unknown>;
        for (const k of ['name', 'id']) {
          if (typeof obj[k] === 'string') {
            const norm = (obj[k] as string).trim().toLowerCase();
            if (norm === 'default' || norm === 'recommended') return true;
          }
        }
      }
      return false;
    });
  }
  if (field && typeof field === 'object') {
    const obj = field as Record<string, unknown>;
    return obj.is_default === true || obj.default === true || obj.recommended === true;
  }
  return false;
}

function extractModelCapabilityMeta(meta: Record<string, unknown>): ModelCapabilityMeta | undefined {
  const out: ModelCapabilityMeta = {};
  const tokens = (...fields: unknown[]) => {
    const values: string[] = [];
    for (const field of fields) collectTokens(field, values);
    return values.flatMap(value => value.split(/[+|/\s]+/)).filter(Boolean);
  };
  const inputs = explicitModalities(meta, 'input');
  const outputs = explicitModalities(meta, 'output');
  if (inputs.length) out.inputModalities = inputs;
  if (outputs.length) out.outputModality = outputs.join(',');
  if (typeof meta.supports_video === 'boolean') out.supportsVideoInput = meta.supports_video;
  if (typeof meta.supports_vision === 'boolean') out.supportsImageInput = meta.supports_vision;
  const caps = meta.capabilities as Record<string, unknown> | undefined;
  const flags = [meta.supports_video_edit, caps?.video_edit, caps?.supports_video_edit];
  if (flags.includes(false)) out.supportsVideoEdit = false;
  else if (flags.includes(true) || tokens(meta.task, meta.tasks, meta.capabilities).includes('video_edit'))
    out.supportsVideoEdit = true;
  const availability = tokens(meta.status, meta.availability);
  if (meta.available === false || meta.availability === false ||
      availability.some(s => ['disabled', 'unavailable', 'inactive', 'offline', 'suspended'].includes(s))) {
    out.available = false;
  } else if (meta.available === true || availability.some(s => ['available', 'active'].includes(s))) {
    out.available = true;
  }
  const explicitDefaultFlag =
    typeof meta.is_default === 'boolean'
      ? meta.is_default
      : typeof meta.default === 'boolean'
        ? meta.default
        : undefined;
  const isDefault =
    explicitDefaultFlag !== undefined
      ? explicitDefaultFlag
      : meta.recommended === true ||
        (meta.recommended !== false &&
          (hasStrictDefaultTag(meta.tags) || hasStrictDefaultTag(meta.labels)));
  if (isDefault) out.isDefault = true;
  const min = parsePositiveNumber(meta.min_duration_sec ?? meta.min_duration_seconds ?? meta.min_duration);
  const max = parsePositiveNumber(meta.max_duration_sec ?? meta.max_duration_seconds ?? meta.max_duration);
  if (min) out.minDurationSec = min;
  if (max) out.maxDurationSec = max;
  const sizes = tokens(meta.supported_resolutions);
  if (sizes.length) out.supportedResolutions = sizes.map(s => s.toUpperCase());
  if (typeof meta.supports_json_mode === 'boolean') {
    out.supportsJsonMode = meta.supports_json_mode;
  }
  if (typeof meta.supports_real_person_assets === 'boolean') {
    out.supportsRealPersonAssets = meta.supports_real_person_assets;
  }
  if (typeof meta.pricing_unit === 'string' && meta.pricing_unit.trim()) {
    out.pricingUnit = meta.pricing_unit.trim().toLowerCase();
  }
  if (meta.pricing_tiers && typeof meta.pricing_tiers === 'object' && !Array.isArray(meta.pricing_tiers)) {
    const tiers = Object.keys(meta.pricing_tiers as Record<string, unknown>)
      .map((k) => k.trim())
      .filter(Boolean);
    if (tiers.length > 0) {
      out.resolutions = tiers;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function matchGroupsFromMetadata(
  id: string,
  meta: Record<string, unknown>,
): {
  groups: Set<ModelGroup>;
  hasMetadataSignal: boolean;
} {
  const groups = new Set<ModelGroup>();
  let hasMetadataSignal = false;

  // 1. Explicit output modalities (singular or plural; never treat input_modalities as generation outputs)
  const rawOutputModalities = explicitRawModalities(meta, 'output');
  if (rawOutputModalities.length > 0) {
    hasMetadataSignal = true;
    const lowerId = id.toLowerCase();
    if (UTILITY_MODEL_ID_RE.test(lowerId) || EXCLUDED_ID_RE.test(lowerId)) {
      return { groups: new Set(), hasMetadataSignal: true };
    }
    for (const field of ['type', 'category', 'model_type', 'task', 'tasks', 'pricing_unit']) {
      if (meta[field] === undefined) continue;
      const pToks: string[] = [];
      collectTokens(meta[field], pToks);
      if (pToks.some((t) => EXCLUDED_META_TOKEN_RE.test(t))) {
        return { groups: new Set(), hasMetadataSignal: true };
      }
    }
    for (const rawEntry of rawOutputModalities) {
      if (EXCLUDED_META_TOKEN_RE.test(rawEntry)) continue;
      for (const mod of rawEntry.split(/[+|/\s]+/).filter(Boolean)) {
        if (EXCLUDED_META_TOKEN_RE.test(mod)) continue;
        if (mod === 'video' || /video/.test(mod)) groups.add('video');
        if (mod === 'image' || mod === 'images' || /image/.test(mod)) groups.add('image');
        if (mod === 'audio' || mod === 'speech' || mod === 'tts' || mod === 'voice') groups.add('tts');
        if (mod === 'text' || mod === 'chat' || mod === 'llm') groups.add('llm');
      }
    }
    return { groups, hasMetadataSignal };
  }

  let hasExplicitGenSignal = false;
  if (meta.supports_video_edit === true) {
    const lowerId = id.toLowerCase();
    if (UTILITY_MODEL_ID_RE.test(lowerId) || EXCLUDED_ID_RE.test(lowerId)) {
      return { groups: new Set(), hasMetadataSignal: true };
    }
    groups.add('video');
    hasMetadataSignal = true;
    hasExplicitGenSignal = true;
  }

  // 2. General metadata fields (type, category, model_type, capabilities, tags, task, tasks, pricing_unit, endpoints)
  const primaryTokens: string[] = [];
  for (const field of ['type', 'category', 'model_type', 'task', 'tasks', 'pricing_unit']) {
    if (meta[field] !== undefined) {
      collectTokens(meta[field], primaryTokens);
    }
  }
  const secondaryTokens: string[] = [];
  for (const field of ['tags', 'capabilities', 'endpoints']) {
    if (meta[field] !== undefined) {
      collectTokens(meta[field], secondaryTokens);
    }
  }
  if (
    rawOutputModalities.length === 0 &&
    meta.modalities !== undefined &&
    (Array.isArray(meta.modalities) || typeof meta.modalities === 'string')
  ) {
    collectTokens(meta.modalities, secondaryTokens);
  }

  for (const tok of primaryTokens) {
    if (EXCLUDED_META_TOKEN_RE.test(tok)) {
      return { groups: new Set(), hasMetadataSignal: true };
    }
  }

  const tokenEntries: Array<{ tok: string; isSecondary: boolean }> = [
    ...primaryTokens.map((tok) => ({ tok, isSecondary: false })),
    ...secondaryTokens.map((tok) => ({ tok, isSecondary: true })),
  ];
  let hasSecondaryExclusion = false;
  let hasSecondaryBareAudio = false;

  for (const { tok, isSecondary } of tokenEntries) {
    if (EXCLUDED_META_TOKEN_RE.test(tok)) {
      hasMetadataSignal = true;
      hasSecondaryExclusion = true;
      continue;
    }

    const isVideoToText =
      /(?:video[-_ ]?(?:text[-_ ]?)?to[-_ ]?text|video[-_ ]?understand|video[-_ ]?(?:v?qa|caption(?:ing)?))/.test(tok);
    const isImageToText =
      /(?:image[-_ ]?(?:text[-_ ]?)?to[-_ ]?text|image[-_ ]?understand|image[-_ ]?(?:v?qa|caption(?:ing)?))/.test(tok);
    const isImageToVideo = /image[-_ ]?to[-_ ]?video|image2video|img2vid|i2v/.test(tok);
    const isTextToVideo = /text[-_ ]?to[-_ ]?video|text2video|t2v/.test(tok);
    const isVideoToVideo = /video[-_ ]?to[-_ ]?video/.test(tok);
    const isTextToImage = /text[-_ ]?to[-_ ]?image|t2i/.test(tok);
    const isImageToImage = /image[-_ ]?to[-_ ]?image/.test(tok);
    const isImageEditing = /image[-_ ]?editing/.test(tok);
    const isTextToSpeech = /text[-_ ]?to[-_ ]?speech/.test(tok);
    const isTextToAudio = /text[-_ ]?to[-_ ]?audio/.test(tok);
    const isBareModality =
      tok === 'text' ||
      tok === 'image' ||
      tok === 'images' ||
      tok === 'video' ||
      tok === 'videos' ||
      tok === 'audio' ||
      tok === 'speech' ||
      tok === 'voice';

    if (
      !isVideoToText &&
      (tok === 'video' ||
        tok === 'videos' ||
        isTextToVideo ||
        isImageToVideo ||
        isVideoToVideo ||
        /(?:^|[^a-z])(?:r2v|v2v|video[-_ ]?(?:gen|generation|edit|editing|second)|videos\/generations)(?:$|[^a-z])|\/videos(?:\/|$)/.test(
          tok,
        ))
    ) {
      groups.add('video');
      hasMetadataSignal = true;
      if (!isBareModality) hasExplicitGenSignal = true;
    }

    if (
      !isImageToVideo &&
      !isImageToText &&
      (tok === 'image' ||
        tok === 'images' ||
        isTextToImage ||
        isImageToImage ||
        isImageEditing ||
        /(?:^|[^a-z])(?:i2i|per[-_ ]?image|image[-_ ]?(?:gen|generation|edit|price|count)|images\/generations|images\/edits|paint|draw)(?:$|[^a-z])|\/images(?:\/|$)/.test(
          tok,
        ))
    ) {
      groups.add('image');
      hasMetadataSignal = true;
      if (!isBareModality) hasExplicitGenSignal = true;
    }

    if (isSecondary && tok === 'audio') {
      hasSecondaryBareAudio = true;
    } else if (
      tok === 'audio' ||
      tok === 'speech' ||
      tok === 'tts' ||
      tok === 'voice' ||
      isTextToSpeech ||
      isTextToAudio ||
      /(?:^|[^a-z])(?:tts|voice[-_ ]?clone|voice[-_ ]?cloning|voice[-_ ]?synth|speech[-_ ]?(?:gen|synthesis|second|char)|audio[-_ ]?(?:gen|second|char)|audio\/speech|per[-_ ]?(?:1k|1m|1000|1000000)[-_ ]?chars?|(?:1k|1m|1000|1000000)[-_ ]?chars?|char[-_ ]?(?:1k|1m)|per[-_ ]?char)(?:$|[^a-z])/.test(
        tok,
      )
    ) {
      groups.add('tts');
      hasMetadataSignal = true;
      if (!isBareModality) hasExplicitGenSignal = true;
    }

    if (
      !isTextToVideo &&
      !isTextToImage &&
      !isTextToSpeech &&
      !isTextToAudio &&
      (tok === 'chat' ||
        tok === 'llm' ||
        tok === 'text' ||
        tok === 'completion' ||
        tok === 'completions' ||
        isImageToText ||
        isVideoToText ||
        /(?:^|[^a-z])(?:chat|llm|completion|completions|chat\/completions|text[-_ ]?gen|text[-_ ]?generation|instruct|coder|reasoner|reasoning)(?:$|[^a-z])/.test(
          tok,
        ))
    ) {
      groups.add('llm');
      hasMetadataSignal = true;
      if (!isBareModality) hasExplicitGenSignal = true;
    }
  }

  if (hasSecondaryExclusion && !hasExplicitGenSignal) {
    return { groups: new Set(), hasMetadataSignal: true };
  }

  if (hasSecondaryBareAudio && !groups.has('video')) {
    if (!classifyByIdFallback(id).includes('video')) {
      groups.add('tts');
      hasMetadataSignal = true;
    }
  }

  return { groups, hasMetadataSignal };
}

const EXCLUDED_ID_RE =
  /(?:^|[^a-z])(?:embedding|embeddings|embed|rerank|reranker|ocr|asr|stt|transcrib(?:e|ed|ing|er)?|transcription|3d|upscal(?:e|ed|er|ing)?|moderation|sync)(?:$|[^a-z])|speech[-_ ]?to[-_ ]?text|lip[-_ ]?sync/;

function classifyByIdFallback(id: string): ModelGroup[] {
  const lower = id.toLowerCase();
  if (EXCLUDED_ID_RE.test(lower)) {
    return [];
  }

  if (
    /(?:image[-_ ]?(?:text[-_ ]?)?to[-_ ]?text|video[-_ ]?(?:text[-_ ]?)?to[-_ ]?text)/.test(lower) ||
    /(?:^|[^a-z])(?:(?:video|image)[-_ ]?(?:v?qa|caption(?:ing)?|understand(?:ing)?|describe|description)|vqa)(?:$|[^a-z])/.test(
      lower,
    )
  ) {
    return ['llm'];
  }

  const isExplicitLlm =
    /(?:^|[^a-z])(?:chat|instruct|coder|reasoner|llm|qa|caption|captioning)(?:$|[^a-z])/.test(lower);

  // Prioritize i2v/image-to-video/image2video/img2vid before image checks so they classify as video.
  const isI2V = /(?:(?:^|[^a-z])i2v(?:$|[^a-z0-9])|image[-_ ]?to[-_ ]?video|image2video|img2vid)/.test(lower);
  if (isI2V && !isExplicitLlm) return ['video'];

  const isVideo =
    /(?:video|(?:^|[^a-z])(?:t2v|r2v|v2v|vid)(?:$|[^a-z]))/.test(lower) &&
    !/(?:tts|image|img|t2i|i2i)/.test(lower) &&
    !isExplicitLlm;
  if (isVideo) return ['video'];

  const isImage =
    /(?:image|(?:^|[^a-z])(?:t2i|i2i|paint|draw|img)(?:$|[^a-z]))/.test(lower) &&
    !/(?:tts)/.test(lower) &&
    !isExplicitLlm;
  if (isImage) return ['image'];

  const isTts =
    /(?:tts|speech|voice(?:clone|box|gen|synth)|(?:^|[^a-z])(?:voice|clone)(?:$|[^a-z])|(?:^|[^a-z])audio[-_ ]?(?:gen|synth|tts|clone|speech)(?:$|[^a-z]))/.test(
      lower,
    ) && !isExplicitLlm;
  if (isTts) return ['tts'];

  return ['llm'];
}

export function classifyModels(entries: readonly (string | Record<string, unknown>)[]): GroupedModels {
  const byId = new Map<string, Record<string, unknown> | null>();
  for (const entry of entries) {
    if (typeof entry === 'string') {
      const id = entry.trim();
      if (id && !byId.has(id)) byId.set(id, null);
    } else if (entry && typeof entry === 'object') {
      const rawId = entry.id ?? entry.model_name;
      const id = typeof rawId === 'string' || typeof rawId === 'number' ? String(rawId).trim() : '';
      if (!id) continue;
      const existing = byId.get(id);
      if (!existing || Object.keys(entry).length > Object.keys(existing).length) {
        byId.set(id, entry);
      }
    }
  }

  const unique = [...byId.keys()].sort();
  const image: string[] = [];
  const video: string[] = [];
  const tts: string[] = [];
  const llm: string[] = [];
  const capabilityMeta: Record<string, ModelCapabilityMeta> = {};

  for (const id of unique) {
    const meta = byId.get(id);
    if (meta) {
      const cap = extractModelCapabilityMeta(meta);
      if (cap) capabilityMeta[id] = cap;
      const { groups, hasMetadataSignal } = matchGroupsFromMetadata(id, meta);
      if (hasMetadataSignal) {
        if (groups.has('llm')) llm.push(id);
        if (groups.has('image')) image.push(id);
        if (groups.has('video')) video.push(id);
        if (groups.has('tts')) tts.push(id);
        continue;
      }
    }
    const fallbackGroups = classifyByIdFallback(id);
    for (const g of fallbackGroups) {
      if (g === 'llm') llm.push(id);
      else if (g === 'image') image.push(id);
      else if (g === 'video') video.push(id);
      else if (g === 'tts') tts.push(id);
    }
  }

  return {
    llm,
    image,
    video,
    tts,
    all: unique,
    ...(Object.keys(capabilityMeta).length > 0 ? { meta: capabilityMeta } : {}),
  };
}

export async function listGroupedModels(
  baseUrl: string,
  apiKey: string,
  fetchImpl: typeof fetch = globalThis.fetch,
  signal?: AbortSignal,
): Promise<GroupedModels> {
  const normalizedBase = normalizeMaasBaseUrl(baseUrl);
  if (!normalizedBase || !apiKey) return { llm: [], image: [], video: [], tts: [], all: [] };
  if (signal?.aborted) throw createCancelledError();
  try {
    const res = await safeMaasFetch(
      fetchImpl,
      `${normalizedBase}/v1/models`,
      normalizedBase,
      { headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' } },
      20_000,
      signal,
    );
    if (!res.ok) {
      const rawBody = (await readResponseTextLimited(res, MAX_JSON_BYTES).catch(() => '')).trim();
      const snippet = redactSecret(rawBody, apiKey).slice(0, 200);
      throw new Error(`GET /v1/models failed with HTTP ${res.status}${snippet ? `: ${snippet}` : ''}`);
    }
    const text = await readResponseTextLimited(res, MAX_JSON_BYTES);
    const raw = JSON.parse(text) as Array<string | ModelListEntry> | ModelListResponse;
    const entries = Array.isArray(raw) ? raw : Array.isArray(raw?.data) ? raw.data : Array.isArray(raw?.models) ? raw.models : [];
    return classifyModels(entries);
  } catch (err) {
    if (signal?.aborted) throw createCancelledError();
    throw new Error(redactSecret(err instanceof Error ? err.message : String(err), apiKey));
  }
}

interface NormalizedModelDetail {
  currency?: string;
  data: NonNullable<ModelDetailResponse['data']>;
}

async function fetchModelDetail(
  baseUrl: string,
  apiKey: string,
  modelId: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<NormalizedModelDetail | null> {
  if (!baseUrl || !apiKey || !modelId) return null;
  if (signal?.aborted) throw createCancelledError();
  try {
    const res = await safeMaasFetch(
      fetchImpl,
      `${baseUrl}/v1/models/${encodeURIComponent(modelId)}`,
      baseUrl,
      { headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' } },
      10_000,
      signal,
    );
    if (!res.ok) return null;
    const text = await readResponseTextLimited(res, MAX_JSON_BYTES);
    const json = JSON.parse(text) as ModelDetailResponse;
    if (!json?.data || typeof json.data !== 'object') return null;
    return { currency: json.currency, data: json.data };
  } catch (err) {
    if (signal?.aborted) throw createCancelledError();
    void err;
    return null;
  }
}

function parsePositiveNumber(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? value : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const n = Number(trimmed);
    return Number.isFinite(n) && n > 0 ? n : null;
  }
  return null;
}

function normalizeCurrency(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const upper = raw.trim().toUpperCase();
  if (!upper) return null;
  if (upper === 'CNY' || upper === 'RMB' || upper === '¥' || upper === '￥') return 'CNY';
  return upper;
}

function findPricingTier(
  tiers: Record<string, ModelPricingTier> | undefined,
  resolution: JobModels['videoResolution'],
): ModelPricingTier | undefined {
  if (!tiers || typeof tiers !== 'object') return undefined;
  const target = resolution.toLowerCase();
  for (const [k, v] of Object.entries(tiers)) {
    if (k.trim().toLowerCase() === target) return v;
  }
  return undefined;
}

interface PricedResult {
  amountCny: number | null;
  currency: string | null;
  reason?: 'currency_unknown' | 'currency_mismatch' | 'unit_unknown' | 'unpriced';
}

function estimateVideoClipPrice(
  detail: NormalizedModelDetail | null,
  seconds: number,
  resolution: JobModels['videoResolution'],
): PricedResult {
  if (!detail) return { amountCny: null, currency: null, reason: 'unpriced' };
  const tier = findPricingTier(detail.data.pricing_tiers, resolution);
  const declaredCurrency = normalizeCurrency(
    tier?.currency ?? detail.data.currency ?? detail.data.price_model?.currency ?? detail.currency,
  );

  const cnyPerSec = parsePositiveNumber(tier?.cny_per_sec);
  if (cnyPerSec !== null) {
    if (declaredCurrency && declaredCurrency !== 'CNY') {
      return { amountCny: null, currency: declaredCurrency, reason: 'currency_mismatch' };
    }
    return { amountCny: Number((cnyPerSec * seconds).toFixed(2)), currency: 'CNY' };
  }

  const unit = typeof detail.data.pricing_unit === 'string' ? detail.data.pricing_unit.trim().toLowerCase() : '';
  if (unit === 'video_second' || unit === 'per_video_second' || unit === 'per_second') {
    const perSec = parsePositiveNumber(tier?.unit_price ?? detail.data.unit_price);
    if (perSec !== null) {
      if (declaredCurrency === 'CNY') {
        return { amountCny: Number((perSec * seconds).toFixed(2)), currency: 'CNY' };
      }
      return {
        amountCny: null,
        currency: declaredCurrency,
        reason: declaredCurrency ? 'currency_mismatch' : 'currency_unknown',
      };
    }
  }

  // Do NOT invent guessed token/sec fallback from output_price_per_m.
  return { amountCny: null, currency: declaredCurrency, reason: 'unpriced' };
}

const KNOWN_IMAGE_UNITS = new Set(['per_image', 'image', '1_image', 'per_request', 'request']);

function estimateImagePrice(detail: NormalizedModelDetail | null): PricedResult {
  if (!detail) return { amountCny: null, currency: null, reason: 'unpriced' };
  const declaredCurrency = normalizeCurrency(
    detail.data.currency ?? detail.data.price_model?.currency ?? detail.currency,
  );
  const unit = (detail.data.pricing_unit ?? '').trim().toLowerCase();
  const imagePrice = parsePositiveNumber(detail.data.image_price);
  const unitPrice = parsePositiveNumber(detail.data.unit_price);

  let chosen: number | null = null;
  if (imagePrice !== null && (unit === '' || KNOWN_IMAGE_UNITS.has(unit))) {
    chosen = imagePrice;
  } else if (unitPrice !== null && KNOWN_IMAGE_UNITS.has(unit)) {
    chosen = unitPrice;
  }

  if (chosen === null) {
    return { amountCny: null, currency: declaredCurrency, reason: unit ? 'unit_unknown' : 'unpriced' };
  }
  if (declaredCurrency === 'CNY') {
    return { amountCny: Number(chosen.toFixed(2)), currency: 'CNY' };
  }
  return {
    amountCny: null,
    currency: declaredCurrency,
    reason: declaredCurrency ? 'currency_mismatch' : 'currency_unknown',
  };
}

function estimateTtsPrice(
  detail: NormalizedModelDetail | null,
  effectiveChars: number,
  hostShotSeconds: number | null,
): { priced: PricedResult; detailText: string } {
  const baseDetail = `约 ${effectiveChars} 字`;
  if (!detail) return { priced: { amountCny: null, currency: null, reason: 'unpriced' }, detailText: baseDetail };
  const declaredCurrency = normalizeCurrency(
    detail.data.currency ?? detail.data.price_model?.currency ?? detail.currency,
  );
  const unit = (detail.data.pricing_unit ?? '').trim().toLowerCase();
  const unitPrice = parsePositiveNumber(detail.data.unit_price);
  if (unitPrice === null) {
    return { priced: { amountCny: null, currency: declaredCurrency, reason: 'unpriced' }, detailText: baseDetail };
  }

  let rawAmount: number | null = null;
  let detailText = baseDetail;
  if (
    unit === 'character' ||
    unit === 'per_character' ||
    unit === 'char' ||
    unit === 'chars'
  ) {
    rawAmount = Math.max(effectiveChars, 0) * unitPrice;
  } else if (
    unit === 'per_1k_chars' ||
    unit === '1k_chars' ||
    unit === 'per_1000_chars' ||
    unit === '1000_chars' ||
    unit === 'char_1k'
  ) {
    rawAmount = (Math.max(effectiveChars, 0) / 1000) * unitPrice;
  } else if (
    unit === 'per_1m_chars' ||
    unit === '1m_chars' ||
    unit === 'per_1000000_chars' ||
    unit === '1000000_chars' ||
    unit === 'char_1m'
  ) {
    rawAmount = (Math.max(effectiveChars, 0) / 1_000_000) * unitPrice;
  } else if (unit === 'audio_second' || unit === 'per_second' || unit === 'second') {
    if (hostShotSeconds !== null && hostShotSeconds > 0) {
      rawAmount = hostShotSeconds * unitPrice;
      detailText = `约 ${hostShotSeconds}s（${effectiveChars} 字）`;
    } else {
      return {
        priced: { amountCny: null, currency: declaredCurrency, reason: 'unpriced' },
        detailText: baseDetail,
      };
    }
  } else if (unit === 'per_request' || unit === 'request') {
    rawAmount = unitPrice;
    detailText = `按次计费（${effectiveChars} 字）`;
  } else {
    return {
      priced: { amountCny: null, currency: declaredCurrency, reason: 'unit_unknown' },
      detailText: baseDetail,
    };
  }

  if (declaredCurrency === 'CNY') {
    return { priced: { amountCny: Number(rawAmount.toFixed(3)), currency: 'CNY' }, detailText };
  }
  return {
    priced: {
      amountCny: null,
      currency: declaredCurrency,
      reason: declaredCurrency ? 'currency_mismatch' : 'currency_unknown',
    },
    detailText,
  };
}

export async function estimateProductionCost(
  baseUrl: string,
  apiKey: string,
  models: JobModels,
  shots: readonly PlannedShot[],
  voiceMode: VoiceMode,
  totalChars: number,
  fetchImpl: typeof fetch = globalThis.fetch,
  signal?: AbortSignal,
  options?: EstimateCostOptions,
): Promise<CostEstimate> {
  if (signal?.aborted) throw createCancelledError();
  const normalizedBase = normalizeMaasBaseUrl(baseUrl);
  const sourceEdit = options?.sourceEdit === true;
  const reuseSource = !sourceEdit && options?.reuseSourceVideo;
  const includeAnchorImage = !reuseSource && !sourceEdit && options?.includeAnchorImage === true;
  const includeNarration = voiceMode === 'clone_narration' && (!sourceEdit || options?.editNarration === true);
  const [videoDetail, ttsDetail, imageDetail] = await Promise.all([
    reuseSource ? Promise.resolve(null) : fetchModelDetail(normalizedBase, apiKey, models.video, fetchImpl, signal),
    includeNarration
      ? fetchModelDetail(normalizedBase, apiKey, models.tts, fetchImpl, signal)
      : Promise.resolve(null),
    includeAnchorImage && models.image
      ? fetchModelDetail(normalizedBase, apiKey, models.image, fetchImpl, signal)
      : Promise.resolve(null),
  ]);
  if (signal?.aborted) throw createCancelledError();

  const items: CostEstimateItem[] = [];
  const omittedCosts: string[] = sourceEdit ? ['原视频输入'] : ['LLM 文案改写'];
  const noteParts: string[] = [
    '预估费用基于 MaaS 平台公开模型单价估算，实际扣费以平台账单为准；本地拆解、OCR、ASR 与渲染均为免费。',
  ];
  if (sourceEdit) noteParts.push(includeNarration ? '视频输出与配音分别估算，未含原视频输入费用。' : '仅估算视频输出费用，未含原视频输入费用。');
  if (sourceEdit && options?.editWindows?.some((w) => w.oversize)) {
    noteParts.push('存在超过 15s 的连续镜头（当前按 15s 暂估），正式提交前请先拆分或改选 AI 重拍。');
  }
  const seenCurrencies = new Set<string>();
  let sawUnknownCurrency = false;
  let sawNonCny = false;
  let sawUnknownUnit = false;

  const trackPricing = (label: string, priced: PricedResult) => {
    if (priced.currency) {
      seenCurrencies.add(priced.currency);
      if (priced.currency !== 'CNY') sawNonCny = true;
    }
    if (priced.reason === 'currency_unknown') sawUnknownCurrency = true;
    if (priced.reason === 'unit_unknown') sawUnknownUnit = true;
    if (priced.amountCny === null && !omittedCosts.includes(label)) {
      omittedCosts.push(label);
    }
  };

  if (includeAnchorImage) {
    const label = '人物定妆照';
    const priced = estimateImagePrice(imageDetail);
    trackPricing(label, priced);
    items.push({
      label,
      model: models.image || '(未选择)',
      detail: '1 张',
      estimatedCny: priced.amountCny,
    });
  }

  const layers = sourceEdit ? options?.editLayers : undefined;
  const editWindows = sourceEdit ? options?.editWindows : undefined;
  let videoShots = reuseSource ? [] : shots;
  if (sourceEdit && editWindows !== undefined) {
    videoShots = editWindows.map((w) => ({
      id: w.id,
      kind: 'host_talk' as const,
      seconds: w.seconds,
      aspect: shots[0]?.aspect ?? '9:16',
      prompt: w.label,
    }));
  } else if (sourceEdit) {
    const clip = shots.find(s => s.id === 'source-edit' && s.kind === 'host_talk');
    videoShots = clip ? Array.from({ length: layers?.length || 1 }, () => clip) : [];
  }
  const hostShotsCount = videoShots.filter((s) => s.kind === 'host_talk').length;
  let hostSeen = 0;
  let secondarySeen = 0;
  for (const [index, shot] of videoShots.entries()) {
    let label: string;
    if (sourceEdit && editWindows !== undefined) {
      label = editWindows[index]?.label ?? `混合段 #${index + 1}`;
    } else if (sourceEdit) {
      label = layers?.length ? `图层 ${index + 1} · ${layers[index]!.label} · 视频输出` : '原视频编辑输出';
    } else if (shot.kind === 'host_talk') {
      hostSeen += 1;
      label = hostShotsCount > 1 ? `主口播 第 ${hostSeen} 段` : '主口播/主体视频';
    } else {
      secondarySeen += 1;
      if (shot.mode === 'cutaway') {
        label = `切镜 B-roll #${secondarySeen}`;
      } else if (shot.kind === 'split_screen' || shot.mode === 'split_screen') {
        label = `分屏画面 #${secondarySeen}`;
      } else {
        label = shots.filter((s) => s.kind !== 'host_talk').length > 1 ? `B-roll 视频素材 #${secondarySeen}` : 'B-roll 视频素材';
      }
    }
    const priced = estimateVideoClipPrice(videoDetail, shot.seconds, models.videoResolution);
    trackPricing(label, priced);
    items.push({
      clipId: shot.id,
      label,
      model: models.video || '(未选择)',
      detail: `${shot.seconds}s · ${models.videoResolution} · ${shot.aspect}`,
      estimatedCny: priced.amountCny,
    });
  }

  if (includeNarration) {
    const label = '声音克隆旁白';
    const effectiveChars = options?.ttsText !== undefined ? countTtsChars(options.ttsText) : Math.max(0, Math.floor(totalChars));
    // Voice covers the edited timeline, independent of each generated clip's minimum charge.
    const hostShotSeconds = Number(shots.filter((s) => s.kind === 'host_talk').reduce((sum, s) => {
      const span = (s.timelineEndSec ?? NaN) - (s.timelineStartSec ?? NaN);
      if (Number.isFinite(span) && span > 0) return sum + span;
      return sum + (Number.isFinite(s.seconds) && s.seconds > 0 ? s.seconds : 0);
    }, 0).toFixed(3)) || null;
    const { priced, detailText } = estimateTtsPrice(ttsDetail, effectiveChars, hostShotSeconds);
    trackPricing(label, priced);
    items.push({
      label,
      model: models.tts || '(未选择)',
      detail: detailText,
      estimatedCny: priced.amountCny,
    });
  }

  let currency: 'CNY' | string | null = null;
  if (seenCurrencies.size === 1 && seenCurrencies.has('CNY') && !sawUnknownCurrency && !sawNonCny) {
    currency = 'CNY';
  } else if (seenCurrencies.size === 1 && !sawUnknownCurrency) {
    currency = [...seenCurrencies][0]!;
  } else {
    currency = null;
  }

  if (sawNonCny) {
    noteParts.push(`部分模型返回了非 CNY 计价币种 (${[...seenCurrencies].join('/')})，未换算为人民币总额。`);
  } else if (sawUnknownCurrency) {
    noteParts.push('部分模型未声明计价币种，未计入人民币总额。');
  }
  if (sawUnknownUnit) {
    noteParts.push('部分模型计价单位未知，已跳过估算。');
  }

  const known = items.map((i) => i.estimatedCny).filter((v): v is number => typeof v === 'number');
  const totalCny =
    !sourceEdit && currency === 'CNY' && known.length === items.length && items.length > 0
      ? Number(known.reduce((sum, v) => sum + v, 0).toFixed(2))
      : null;

  return {
    currency,
    items,
    totalCny,
    omittedCosts,
    note: noteParts.join(' '),
  };
}

export interface RewriteScriptInput {
  topic: string;
  beats: readonly ScriptBeat[];
  hasSplitScreen: boolean;
  anchorStrategy: AnchorStrategy;
  hasPersonImage: boolean;
  aspect?: string;
  language?: string;
  signal?: AbortSignal;
}

export interface RewriteScriptOutput {
  beats: ScriptBeat[];
  anchorPrompt: string;
  brollPrompt: string;
  partialRewrite?: boolean;
  fallbackReason?: string;
}

function describeOrientation(aspect?: string): string {
  if (aspect === '16:9' || aspect === '4:3') return `横屏 ${aspect}`;
  if (aspect === '1:1') return '方屏 1:1';
  return `竖屏 ${aspect || '9:16'}`;
}

function buildFallbackRewrite(input: RewriteScriptInput): RewriteScriptOutput {
  const topic = input.topic.trim() || '新产品体验';
  const orientation = describeOrientation(input.aspect);
  const beats = input.beats.map((b) => ({
    ...b,
    newText: b.originalText,
  }));
  const anchorPrompt =
    input.anchorStrategy === 'faithful_bg'
      ? `严格保持参考图中人物的真实面部轮廓、五官、发型、配饰（如眼镜/墨镜）与服装完全一致，仅将背景替换为契合「${topic}」主题的真实自然场景，${orientation}中近景口播构图，柔和自然光，写实风格，无文字，无水印。`
      : `以参考图中的人物为主角，自然融入契合「${topic}」主题的真实拍摄场景，面对镜头自然表达准备口播，${orientation}写实摄影质感，无文字，无水印。`;
  const brollPrompt = `白天城市真实场景，高质量展示与「${topic}」相关的现代产品与使用画面，流畅自然运镜，高清写实，无文字，无水印。`;
  return { beats, anchorPrompt, brollPrompt };
}

function stripReasoning(raw: string): string {
  return raw
    .replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, '')
    .replace(/<think\b[\s\S]*$/gi, '')
    .trim();
}

function collectFenceCandidates(withoutThink: string): string[] {
  const jsonFences: string[] = [];
  const otherFences: string[] = [];
  const fenceRe = /```(?:([a-z0-9_-]+)(?=\s))?\s*([\s\S]*?)```/gi;
  let match: RegExpExecArray | null;
  while ((match = fenceRe.exec(withoutThink)) !== null) {
    const lang = (match[1] ?? '').toLowerCase();
    const body = (match[2] ?? '').trim();
    if (!body) continue;
    if (lang === 'json') jsonFences.push(body);
    else otherFences.push(body);
  }
  return [...jsonFences, ...otherFences];
}

function collectBalancedJsonObjects(text: string): Record<string, unknown>[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  const results: Record<string, unknown>[] = [];
  try {
    const direct = JSON.parse(trimmed) as unknown;
    if (direct && typeof direct === 'object' && !Array.isArray(direct)) {
      return [direct as Record<string, unknown>];
    }
  } catch {
    // scan for balanced JSON objects inside surrounding prose
  }

  // Pass 1: single O(N) string-aware stack scan collects matched [start, end] spans,
  // then parses outer-first with bounded parse attempts and slice bytes.
  const spans: Array<[number, number]> = [];
  const openStack: number[] = [];
  let inString = false;
  let escaped = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      if (openStack.length > 0) inString = true;
    } else if (ch === '{') {
      openStack.push(i);
    } else if (ch === '}' && openStack.length > 0) {
      const start = openStack.pop()!;
      spans.push([start, i]);
    }
  }

  spans.sort((a, b) => a[0] - b[0] || b[1] - a[1]);

  let parseAttempts = 0;
  let sliceBytesUsed = 0;
  let coveredUntil = -1;
  const MAX_PARSE_ATTEMPTS = 200;
  const MAX_SLICE_BYTES = 4 * MAX_JSON_BYTES;
  const tryParseSpan = (start: number, end: number): Record<string, unknown> | null => {
    const spanLen = end - start + 1;
    if (parseAttempts >= MAX_PARSE_ATTEMPTS || sliceBytesUsed + spanLen > MAX_SLICE_BYTES) return null;
    parseAttempts += 1;
    sliceBytesUsed += spanLen;
    try {
      const parsed = JSON.parse(trimmed.slice(start, end + 1)) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // ignore invalid candidate span
    }
    return null;
  };

  for (const [start, end] of spans) {
    if (start <= coveredUntil) continue;
    const parsed = tryParseSpan(start, end);
    if (parsed) {
      results.push(parsed);
      coveredUntil = Math.max(coveredUntil, end);
    }
  }

  // Pass 2 (only if Pass 1 hit an unclosed '{'/stray quote and found no object with `beats`):
  // retry strictly from `{"` / `{ "` starts after the first unclosed '{', with bounded scan budget.
  const hasBeats = results.some((obj) => Array.isArray(obj.beats));
  if (!hasBeats && (inString || openStack.length > 0)) {
    const objectStartRe = /\{\s*"/g;
    let scannedBytes = 0;
    let match: RegExpExecArray | null;
    let fallbackTries = 0;
    while ((match = objectStartRe.exec(trimmed)) !== null) {
      if (fallbackTries >= 50 || scannedBytes >= MAX_SLICE_BYTES) break;
      const start = match.index;
      if (start <= coveredUntil) continue;
      fallbackTries += 1;
      let depth = 0;
      let sInStr = false;
      let sEsc = false;
      let matchedEnd = -1;
      for (let i = start; i < trimmed.length; i++) {
        scannedBytes += 1;
        if (scannedBytes > MAX_SLICE_BYTES) break;
        const ch = trimmed[i];
        if (sInStr) {
          if (sEsc) sEsc = false;
          else if (ch === '\\') sEsc = true;
          else if (ch === '"') sInStr = false;
          continue;
        }
        if (ch === '"') sInStr = true;
        else if (ch === '{') depth += 1;
        else if (ch === '}') {
          depth -= 1;
          if (depth === 0) {
            matchedEnd = i;
            break;
          }
        }
      }
      if (matchedEnd !== -1) {
        const parsed = tryParseSpan(start, matchedEnd);
        if (parsed) {
          results.push(parsed);
          coveredUntil = Math.max(coveredUntil, matchedEnd);
          objectStartRe.lastIndex = matchedEnd + 1;
          if (Array.isArray(parsed.beats)) break;
        }
      }
    }
  }
  return results;
}

function parseJsonObjectFromText(text: string): Record<string, unknown> | null {
  const objects = collectBalancedJsonObjects(text);
  if (objects.length === 0) return null;
  return objects.find((obj) => Array.isArray(obj.beats)) ?? objects[0]!;
}

function extractFirstJsonObject(raw: string): Record<string, unknown> | null {
  const withoutThink = stripReasoning(raw);
  const candidates: Record<string, unknown>[] = [];
  for (const fenceBody of collectFenceCandidates(withoutThink)) {
    const parsed = parseJsonObjectFromText(fenceBody);
    if (parsed) {
      if (Array.isArray(parsed.beats)) return parsed;
      candidates.push(parsed);
    }
  }
  const proseParsed = parseJsonObjectFromText(withoutThink);
  if (proseParsed) {
    if (Array.isArray(proseParsed.beats)) return proseParsed;
    candidates.push(proseParsed);
  }
  return candidates[0] ?? null;
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(createCancelledError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(createCancelledError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function parseRetryAfterMs(headerVal: string | null | undefined): number | null {
  if (!headerVal) return null;
  const trimmed = headerVal.trim();
  if (!trimmed || trimmed.startsWith('-')) return null;
  const sec = Number(trimmed);
  if (Number.isFinite(sec) && sec >= 0) {
    return Math.min(Math.round(sec * 1000), 5_000);
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.min(Math.max(0, dateMs - Date.now()), 5_000);
  }
  return null;
}

const CJK_SCRIPT_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
const JA_KANA_RE = /[\u3040-\u30ff]/;

export function normalizeLanguageTag(raw: string | undefined | null): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed === 'auto') return undefined;
  if (trimmed === 'unknown' || trimmed === 'other') return 'unknown';
  if (trimmed === 'zh' || trimmed.startsWith('zh-')) return 'zh';
  return trimmed.split('-')[0] ?? trimmed;
}

export function detectScriptLanguage(
  explicitLang: string | undefined,
  beats: readonly Pick<ScriptBeat, 'originalText' | 'newText'>[],
  transcriptLang?: string | null,
): string {
  const explicit = normalizeLanguageTag(explicitLang);
  if (explicit) return explicit;

  const normalizedTranscript = normalizeLanguageTag(transcriptLang);
  if (normalizedTranscript && normalizedTranscript !== 'unknown') return normalizedTranscript;

  const joined = beats
    .map((b) => (b.originalText || b.newText || '').trim())
    .join('')
    .replace(/[\s\p{P}\p{S}]/gu, '');
  const chars = Array.from(joined);
  if (chars.length === 0) return 'unknown';
  const kana = chars.filter((c) => JA_KANA_RE.test(c)).length;
  const cjk = chars.filter((c) => CJK_SCRIPT_RE.test(c)).length;
  if (kana > 0 && (cjk === 0 || kana / (kana + cjk) >= 0.15)) return 'ja';
  return cjk / chars.length >= 0.3 ? 'zh' : 'unknown';
}

function findOverCapacityBeats(beats: readonly ScriptBeat[]): Array<{ index: number; detail: string }> {
  const violations: Array<{ index: number; detail: string }> = [];
  for (const beat of beats) {
    const rawText = beat.newText.trim();
    if (!rawText) continue;
    const unmarked = unmarkCaptionText(rawText);
    const charLen = Array.from(unmarked).length;
    const hasDualCap =
      typeof beat.maxCjk === 'number' &&
      Number.isFinite(beat.maxCjk) &&
      beat.maxCjk > 0 &&
      typeof beat.maxLatin === 'number' &&
      Number.isFinite(beat.maxLatin) &&
      beat.maxLatin > 0;
    if (hasDualCap) {
      const usage = captionUsageOf(unmarked, { cjk: beat.maxCjk!, latin: beat.maxLatin! });
      if (usage > 1 + 1e-9) {
        violations.push({
          index: beat.index,
          detail: `beat ${beat.index} 占用容量 ${Math.round(usage * 100)}%（当前 ${charLen} 字符，上限 中文${Math.floor(beat.maxCjk!)}/拉丁${Math.floor(beat.maxLatin!)}）`,
        });
      }
      continue;
    }
    if (typeof beat.maxChars === 'number' && Number.isFinite(beat.maxChars) && beat.maxChars > 0) {
      const limit = Math.floor(beat.maxChars);
      if (charLen > limit) {
        violations.push({
          index: beat.index,
          detail: `beat ${beat.index} 当前 ${charLen} 字符，超过上限 ${limit}`,
        });
      }
    }
  }
  return violations;
}

type ChatMessage = { role: 'system' | 'user' | 'assistant'; content: string };

export async function rewriteScriptWithLlm(
  baseUrl: string,
  apiKey: string,
  model: string,
  input: RewriteScriptInput,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<RewriteScriptOutput> {
  if (input.signal?.aborted) throw createCancelledError();

  const fallback = buildFallbackRewrite(input);
  if (input.beats.length === 0) return fallback;
  const normalizedBase = normalizeMaasBaseUrl(baseUrl);
  if (!normalizedBase || !apiKey || !model) {
    return { ...fallback, fallbackReason: '未配置 MaaS 地址、API Key 或文本改写模型' };
  }

  const promptLang = detectScriptLanguage(input.language, input.beats);
  const beatLines = input.beats
    .map((b) => {
      const unmarkedLen = countTtsChars(b.originalText);
      const hasDual =
        typeof b.maxCjk === 'number' && b.maxCjk > 0 && typeof b.maxLatin === 'number' && b.maxLatin > 0;
      const capHint = hasDual
        ? `, maxCjk=${Math.floor(b.maxCjk!)}, maxLatin=${Math.floor(b.maxLatin!)}`
        : typeof b.maxChars === 'number' && b.maxChars > 0
          ? `, maxChars=${Math.floor(b.maxChars)}`
          : '';
      return `- beat ${b.index} (${b.startSec.toFixed(2)}s-${b.endSec.toFixed(2)}s, unmarkedLen=${unmarkedLen}${capHint}): "${b.originalText}"`;
    })
    .join('\n');

  const systemPrompt =
    promptLang === 'zh'
      ? '你是资深短视频爆款复刻编剧。请根据原视频逐句节拍与字数，将文案改写成用户指定的新主题。严格保持每一句的字数与原句接近（误差不超过±2字，且绝对不超过每句上限：若有 maxCjk/maxLatin 双上限，按 CJK/拉丁权重合计不超过 100%；否则不超过 maxChars；*高亮* 标记不计入字数），语气自然口语化适合中文短视频口播。同时输出定妆照中文提示词(anchorPrompt)和分屏/B-roll视频中文提示词(brollPrompt)。只返回 JSON：{"beats":[{"index":0,"newText":"..."}],"anchorPrompt":"...","brollPrompt":"..."}'
      : promptLang === 'unknown'
        ? 'You are a senior short-video script rewriter. Rewrite every beat for the requested new topic while keeping the SAME language as each original beat. Match each beat\'s spoken duration and unmarked length closely without exceeding its cap (if maxCjk/maxLatin are provided, combined CJK/Latin width usage must stay <= 100%; otherwise stay <= maxChars; *highlight* markers do not count toward length). Also output concise descriptive anchorPrompt and brollPrompt. Return JSON only: {"beats":[{"index":0,"newText":"..."}],"anchorPrompt":"...","brollPrompt":"..."}'
        : `You are a senior short-video script rewriter. Rewrite every beat in language "${promptLang}" for the requested new topic. Match each beat's spoken duration and unmarked length closely without exceeding its cap (if maxCjk/maxLatin are provided, combined CJK/Latin width usage must stay <= 100%; otherwise stay <= maxChars; *highlight* markers do not count toward length). Also output concise descriptive anchorPrompt and brollPrompt. Return JSON only: {"beats":[{"index":0,"newText":"..."}],"anchorPrompt":"...","brollPrompt":"..."}`;

  const topicLabel = input.topic.trim() || '当前主题';
  const strategyHint =
    input.anchorStrategy === 'faithful_bg'
      ? `定妆照必须严格保留参考图人物的真实五官、配饰（不要摘掉墨镜/眼镜）和服装，仅将背景替换为契合新主题「${topicLabel}」的真实自然拍摄场景。`
      : `定妆照以参考图人物为基础，自然融入契合新主题「${topicLabel}」的真实拍摄场景。`;

  const userPrompt = `新主题：${input.topic}\n目标画幅：${describeOrientation(input.aspect)}\n目标语言：${promptLang}\n${strategyHint}\n是否有分屏B-roll：${input.hasSplitScreen ? '是' : '否'}\n原视频逐句节拍：\n${beatLines}`;

  type TokenLimitParam = 'max_tokens' | 'max_completion_tokens' | 'none';
  const MAX_TRANSIENT_RETRIES = 2;
  let activeJsonMode = true;
  let activeTokenParam: TokenLimitParam = 'max_tokens';

  const callChatOnce = async (
    messages: ChatMessage[],
    jsonMode: boolean,
    tokenParam: TokenLimitParam,
  ): Promise<
    | { ok: true; content: string; finishReason?: string }
    | { ok: false; status: number; detail: string; retryAfterMs: number | null; transient: boolean }
    | { ok: false; networkError: unknown; preConnect: boolean }
  > => {
    if (input.signal?.aborted) throw createCancelledError();
    let res: Response;
    try {
      res = await safeMaasFetch(
        fetchImpl,
        `${normalizedBase}/v1/chat/completions`,
        normalizedBase,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify({
            model,
            temperature: 0.4,
            ...(tokenParam === 'max_tokens'
              ? { max_tokens: 4096 }
              : tokenParam === 'max_completion_tokens'
                ? { max_completion_tokens: 4096 }
                : {}),
            ...(jsonMode ? { response_format: { type: 'json_object' } } : {}),
            messages,
          }),
        },
        90_000,
        input.signal,
      );
    } catch (err) {
      if (input.signal?.aborted) throw createCancelledError();
      return { ok: false, networkError: err, preConnect: isPreConnectNetworkError(err) };
    }
    if (!res.ok) {
      const rawDetail = (await readResponseTextLimited(res, MAX_JSON_BYTES).catch(() => '')).trim();
      const detail = redactSecret(rawDetail, apiKey).slice(0, 200);
      // Only 429 guarantees rejection before upstream billing on a non-idempotent POST without Idempotency-Key.
      const transient = res.status === 429;
      return {
        ok: false,
        status: res.status,
        detail,
        retryAfterMs: parseRetryAfterMs(res.headers?.get?.('retry-after')),
        transient,
      };
    }
    let rawText: string;
    try {
      rawText = await readResponseTextLimited(res, MAX_JSON_BYTES);
    } catch (err) {
      if (input.signal?.aborted) throw createCancelledError();
      return {
        ok: false,
        status: res.status,
        detail: redactSecret(err instanceof Error ? err.message : String(err), apiKey).slice(0, 200),
        retryAfterMs: null,
        transient: false,
      };
    }
    let data: unknown;
    try {
      data = JSON.parse(rawText);
    } catch {
      return {
        ok: false,
        status: res.status,
        detail: `Invalid JSON response (not retried to avoid duplicate billing): ${redactSecret(rawText, apiKey).slice(0, 120)}`,
        retryAfterMs: null,
        transient: false,
      };
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return {
        ok: false,
        status: res.status,
        detail: 'Malformed chat completion envelope (not retried to avoid duplicate billing)',
        retryAfterMs: null,
        transient: false,
      };
    }
    const choices = (data as {
      choices?: Array<{ finish_reason?: string | null; message?: { content?: string | Array<{ text?: string }> } }>;
    }).choices;
    const choice = Array.isArray(choices) ? choices[0] : undefined;
    const rawContent = choice?.message?.content;
    const content =
      typeof rawContent === 'string'
        ? rawContent
        : Array.isArray(rawContent)
          ? rawContent.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('')
          : '';
    return {
      ok: true,
      content,
      ...(typeof choice?.finish_reason === 'string' ? { finishReason: choice.finish_reason } : {}),
    };
  };

  const callChatWithRetries = async (
    messages: ChatMessage[],
  ): Promise<
    | { ok: true; content: string; finishReason?: string }
    | { ok: false; status: number; detail: string }
  > => {
    let transientAttempt = 0;
    let triedWithoutJsonMode = false;
    let triedMaxCompletion = false;
    let triedWithoutTokenLimit = false;
    while (true) {
      const res = await callChatOnce(messages, activeJsonMode, activeTokenParam);
      if (res.ok) return res;
      if ('networkError' in res) {
        if (input.signal?.aborted) throw createCancelledError();
        // Only retry strictly pre-connect failures; timeouts and mid-flight disconnects may already be billed.
        if (res.preConnect && transientAttempt < MAX_TRANSIENT_RETRIES) {
          const delayMs = 200 * 2 ** transientAttempt + Math.floor(Math.random() * 100);
          transientAttempt += 1;
          await sleepWithSignal(delayMs, input.signal);
          continue;
        }
        throw res.networkError;
      }
      if (res.status === 400 || res.status === 422) {
        const mentionsMaxTokens = /\bmax_tokens\b/i.test(res.detail);
        const mentionsMaxCompletion = /\bmax_completion_tokens\b/i.test(res.detail);
        if (!triedMaxCompletion && activeTokenParam === 'max_tokens' && (mentionsMaxTokens || mentionsMaxCompletion)) {
          triedMaxCompletion = true;
          activeTokenParam = 'max_completion_tokens';
          continue;
        }
        if (!triedWithoutTokenLimit && activeTokenParam === 'max_completion_tokens' && mentionsMaxCompletion) {
          triedWithoutTokenLimit = true;
          activeTokenParam = 'none';
          continue;
        }
        const mentionsJsonMode = /response_format|json_object|json mode|structured/i.test(res.detail);
        if (!triedWithoutJsonMode && activeJsonMode && mentionsJsonMode) {
          triedWithoutJsonMode = true;
          activeJsonMode = false;
          continue;
        }
      }
      if (res.transient && transientAttempt < MAX_TRANSIENT_RETRIES) {
        const delayMs = res.retryAfterMs ?? 200 * 2 ** transientAttempt + Math.floor(Math.random() * 100);
        transientAttempt += 1;
        await sleepWithSignal(delayMs, input.signal);
        continue;
      }
      return { ok: false, status: res.status, detail: res.detail };
    }
  };

  const parseRewriteResponse = (
    chatRes: { ok: true; content: string; finishReason?: string },
  ):
    | {
        ok: true;
        beats: ScriptBeat[];
        anchorPrompt: string;
        brollPrompt: string;
        missing: number[];
        duplicates: number[];
        overCap: Array<{ index: number; detail: string }>;
      }
    | { ok: false; reason: string } => {
    if (chatRes.finishReason === 'length') {
      return {
        ok: false,
        reason: 'LLM 改写输出被长度限制截断 (finish_reason=length)，请减少节拍数或更换输出上限更高的模型',
      };
    }
    if (!chatRes.content.trim()) {
      return { ok: false, reason: 'LLM 改写返回了空响应' };
    }

    const parsed = extractFirstJsonObject(chatRes.content);
    if (!parsed) {
      return { ok: false, reason: 'LLM 改写响应无法解析为有效 JSON' };
    }

    const rawBeats = Array.isArray(parsed.beats) ? parsed.beats : [];
    const byIndex = new Map<number, string>();
    const duplicates: number[] = [];
    for (const item of rawBeats) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as { index?: unknown; newText?: unknown };
      const idx =
        typeof rec.index === 'number'
          ? rec.index
          : typeof rec.index === 'string' && rec.index.trim() !== ''
            ? Number(rec.index.trim())
            : NaN;
      if (Number.isInteger(idx) && typeof rec.newText === 'string' && rec.newText.trim()) {
        if (byIndex.has(idx)) {
          if (!duplicates.includes(idx)) duplicates.push(idx);
          continue;
        }
        byIndex.set(idx, rec.newText.trim());
      }
    }

    if (byIndex.size === 0 || !input.beats.some((b) => byIndex.has(b.index))) {
      return { ok: false, reason: 'LLM 改写响应缺少与原节拍索引匹配的改写文案' };
    }

    const missing = input.beats.filter((b) => !byIndex.has(b.index)).map((b) => b.index);
    const beats = input.beats.map((b) => ({
      ...b,
      newText: byIndex.get(b.index) ?? b.originalText,
    }));

    return {
      ok: true,
      beats,
      anchorPrompt:
        typeof parsed.anchorPrompt === 'string' && parsed.anchorPrompt.trim()
          ? parsed.anchorPrompt.trim()
          : fallback.anchorPrompt,
      brollPrompt:
        typeof parsed.brollPrompt === 'string' && parsed.brollPrompt.trim()
          ? parsed.brollPrompt.trim()
          : fallback.brollPrompt,
      missing,
      duplicates,
      overCap: findOverCapacityBeats(beats),
    };
  };

  try {
    const baseMessages: ChatMessage[] = [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ];
    const chatRes = await callChatWithRetries(baseMessages);
    if (input.signal?.aborted) throw createCancelledError();
    if (!chatRes.ok) {
      const safeDetail = redactSecret(chatRes.detail, apiKey);
      return {
        ...fallback,
        fallbackReason: `LLM 改写接口返回 HTTP ${chatRes.status}${safeDetail ? `: ${safeDetail}` : ''}`,
      };
    }

    let parsedResult = parseRewriteResponse(chatRes);
    if (!parsedResult.ok) {
      return { ...fallback, fallbackReason: parsedResult.reason };
    }

    // One repair retry when every beat matched but one or more exceed template capacity.
    if (parsedResult.missing.length === 0 && parsedResult.overCap.length > 0) {
      const repairPrompt =
        `以下节拍文案超过了容量上限，请仅精简超限节拍并重新返回完整 JSON（保持索引与其余节拍不变）：\n` +
        parsedResult.overCap.map((v) => `- ${v.detail}`).join('\n');
      try {
        const repairRes = await callChatWithRetries([
          ...baseMessages,
          { role: 'assistant', content: chatRes.content },
          { role: 'user', content: repairPrompt },
        ]);
        if (input.signal?.aborted) throw createCancelledError();
        if (repairRes.ok) {
          const repaired = parseRewriteResponse(repairRes);
          if (repaired.ok && repaired.missing.length === 0 && repaired.overCap.length <= parsedResult.overCap.length) {
            parsedResult = repaired;
          }
        }
      } catch (err) {
        if (input.signal?.aborted) throw createCancelledError();
        void err;
      }
    }

    const warnings: string[] = [];
    if (parsedResult.missing.length > 0) {
      warnings.push(`LLM 改写仅返回部分节拍，缺失索引: ${parsedResult.missing.join(', ')}（已暂停自动生视频，请核对）`);
    }
    if (parsedResult.duplicates.length > 0) {
      warnings.push(`LLM 改写包含重复节拍索引: ${parsedResult.duplicates.join(', ')}（已保留首次出现）`);
    }
    if (parsedResult.overCap.length > 0) {
      warnings.push(`LLM 改写仍有节拍超出容量上限: ${parsedResult.overCap.map((v) => v.detail).join('；')}`);
    }

    return {
      beats: parsedResult.beats,
      anchorPrompt: parsedResult.anchorPrompt,
      brollPrompt: parsedResult.brollPrompt,
      ...(parsedResult.missing.length > 0 ? { partialRewrite: true } : {}),
      ...(warnings.length > 0 ? { fallbackReason: warnings.join('；') } : {}),
    };
  } catch (err) {
    if (input.signal?.aborted) throw createCancelledError();
    const safeMsg = redactSecret(err instanceof Error ? err.message : String(err), apiKey);
    return {
      ...fallback,
      fallbackReason: `LLM 改写调用异常: ${safeMsg}`,
    };
  }
}
