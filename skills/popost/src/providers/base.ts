/**
 * Image provider protocol (port of providers/base.py): capabilities, pricing, submission, status and materialization.
 * Local references are hashed; an ambiguous submission never retries automatically.
 */
import type { Runtime } from '../runtime';
import { networkReason } from '../core/error-text';
import { sha256File } from '../core/util';
import { msg } from '../i18n';
import { ImageProviderError } from './errors';
import { timeoutSignal } from './time';

export type JsonRecord = Record<string, unknown>;

export const isRecord = (value: unknown): value is JsonRecord => typeof value === 'object' && value !== null && !Array.isArray(value);
/** A JSON number (Python `isinstance(v, (int, float)) and not bool`). */
export const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
export const isInt = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value);

export interface Ref {
  kind: string;
  value: string;
  sha256: string | null;
}

/** One row of a live model list. `credits` is the unit price in the provider's own unit; `null` means unknown. */
export interface ModelRow {
  value: string;
  label: string;
  credits: number | string | null | undefined;
  known: boolean;
  free?: boolean;
  aspectRatios?: string[];
  maxReferenceImages?: number;
  maxImagesPerRequest?: number;
  isDefault?: boolean;
  description?: string;
}

/** Submission parameters bound by the caller (idempotency key, confirmed total); providers that do not know them ignore them. */
export interface SubmitOptions {
  idempotencyKey?: string;
  maxCredits?: string | null;
  /** popost: start the generation and return without waiting for it (`status` reads it later). */
  noWait?: boolean;
}

/** What `submit` takes besides the prompt; `aspect` defaults to `1:1` and `count` to 1. */
export interface SubmitRequest {
  aspect?: string;
  refs?: readonly unknown[] | null;
  model?: string | null;
  count?: number;
  options?: SubmitOptions;
}

export interface ProviderInit {
  config?: JsonRecord;
  dryRun?: boolean;
  mock?: boolean;
  mockDir?: string | null;
}

export type CheckResult = readonly [ok: boolean, measured: boolean, message: string];

const isUrl = (text: string) => text.startsWith('http://') || text.startsWith('https://');

/** Strings or `{kind, value, sha256}` objects as an ordered list of refs, keeping the given order. */
export const normalizeRefs = (refs: readonly unknown[] | null | undefined): Ref[] =>
  (refs ?? []).map((ref): Ref => {
    if (typeof ref === 'string') return { kind: isUrl(ref) ? 'url' : 'local', value: ref, sha256: null };
    if (isRecord(ref)) {
      const value = ref.value as string;
      const kind = (ref.kind as string | undefined) || (isUrl(String(ref.value ?? '')) ? 'url' : 'local');
      return { kind, value, sha256: (ref.sha256 as string | null | undefined) ?? null };
    }
    throw new ImageProviderError(msg(`invalid reference image entry: ${JSON.stringify(ref)}`, `非法参考图条目: ${JSON.stringify(ref)}`));
  });

const MAX_DOWNLOAD_BYTES = 64 * 1024 * 1024;

const readCappedBytes = async (response: Response, limit: number): Promise<Uint8Array> => {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > limit) {
    await response.body?.cancel().catch(() => undefined);
    throw new ImageProviderError(msg(`download exceeds ${limit} byte limit`, `下载文件超过 ${limit} 字节上限`));
  }
  const reader = response.body?.getReader();
  if (!reader) {
    const buf = new Uint8Array(await response.arrayBuffer());
    if (buf.byteLength > limit) throw new ImageProviderError(msg(`download exceeds ${limit} byte limit`, `下载文件超过 ${limit} 字节上限`));
    return buf;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      throw new ImageProviderError(msg(`download exceeds ${limit} byte limit`, `下载文件超过 ${limit} 字节上限`));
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
};

const MAX_DOWNLOAD_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const METADATA_HOSTS = new Set(['metadata.google.internal', 'metadata.goog']);

const normalizeHost = (host: string): string => host.trim().replace(/^\[|\]$/g, '').toLowerCase().replace(/\.+$/, '');

const parseIpv4Octets = (ip: string): [number, number, number, number] | null => {
  const m = /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/.exec(ip);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  if (parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return parts as [number, number, number, number];
};

const parseIpv4Part = (part: string): bigint | null => {
  if (/^0x[0-9a-f]+$/.test(part)) return BigInt(part);
  if (/^0[0-7]+$/.test(part)) return BigInt(`0o${part.slice(1)}`);
  if (/^(?:0|[1-9][0-9]*)$/.test(part)) return BigInt(part);
  return null;
};

const parseNonStandardIpv4Octets = (host: string): [number, number] | null => {
  const parts = host.split('.');
  if (parts.length < 1 || parts.length > 4) return null;
  const values: bigint[] = [];
  for (const part of parts) {
    const val = parseIpv4Part(part);
    if (val === null) return null;
    values.push(val);
  }
  const lastIdx = values.length - 1;
  for (let i = 0; i < lastIdx; i += 1) {
    if (values[i]! > 255n) return null;
  }
  const maxLast = 1n << BigInt(8 * (5 - values.length));
  const lastVal = values[lastIdx]!;
  if (lastVal >= maxLast) return null;
  let addr = lastVal;
  for (let i = 0; i < lastIdx; i += 1) {
    addr += values[i]! * 256n ** BigInt(3 - i);
  }
  return [Number((addr >> 24n) & 0xffn), Number((addr >> 16n) & 0xffn)];
};

const isPrivateOrMetadataIpv4 = (a: number, b: number): boolean => {
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a >= 224) return true;
  return false;
};

const expandIpv6Groups = (raw: string): number[] | null => {
  let addr = raw;
  const lastColon = addr.lastIndexOf(':');
  if (lastColon >= 0 && addr.slice(lastColon + 1).includes('.')) {
    const octets = parseIpv4Octets(addr.slice(lastColon + 1));
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = addr.split('::');
  if (halves.length > 2) return null;
  const parsePart = (part: string): number[] | null => {
    if (!part) return [];
    const tokens = part.split(':');
    const out: number[] = [];
    for (const token of tokens) {
      if (!/^[0-9a-f]{1,4}$/i.test(token)) return null;
      out.push(parseInt(token, 16));
    }
    return out;
  };
  const left = parsePart(halves[0] ?? '');
  if (!left) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const right = parsePart(halves[1] ?? '');
  if (!right) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...Array<number>(missing).fill(0), ...right];
};

export const isLoopbackHost = (host: string): boolean => {
  const bare = normalizeHost(host);
  if (bare === 'localhost' || (bare.endsWith('.localhost') && !bare.startsWith('.') && !bare.includes('..')) || bare === '::1') return true;
  const v4 = parseIpv4Octets(bare);
  if (v4) return v4[0] === 127;
  if (bare.includes(':')) {
    const g = expandIpv6Groups(bare);
    if (!g) return false;
    return g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0 && g[6] === 0 && g[7] === 1;
  }
  return false;
};

export const isMetadataHost = (host: string): boolean => {
  const bare = normalizeHost(host).split('%')[0] ?? '';
  if (!bare) return true;
  if (METADATA_HOSTS.has(bare)) return true;
  const v4 = parseIpv4Octets(bare);
  if (v4) return v4[0] === 169 && v4[1] === 254;
  if (bare.includes(':')) {
    const g = expandIpv6Groups(bare);
    if (!g) return false;
    // AWS IPv6 IMDS fd00:ec2::254
    if (g[0] === 0xfd00 && g[1] === 0x0ec2 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0 && g[6] === 0 && g[7] === 0x0254) {
      return true;
    }
    const allZeroPrefix = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0;
    const isNat64 = g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0;
    if ((allZeroPrefix && (g[5] === 0xffff || g[5] === 0)) || isNat64) {
      const a = (g[6]! >> 8) & 0xff;
      const b = g[6]! & 0xff;
      return a === 169 && b === 254;
    }
    return false;
  }
  const altV4 = parseNonStandardIpv4Octets(bare);
  if (altV4) return altV4[0] === 169 && altV4[1] === 254;
  return false;
};

export class RedirectGuardError extends Error {
  override name = 'RedirectGuardError';
  readonly kind: 'redirect' | 'validation' | 'network';
  readonly url: string;
  constructor(kind: 'redirect' | 'validation' | 'network', message: string, url: string, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.kind = kind;
    this.url = url;
  }
}

export interface RedirectGuardOptions {
  readonly headers?: HeadersInit;
  readonly signal?: AbortSignal;
  readonly maxRedirects?: number;
  readonly allowedLoopbackOrigin?: string;
  /** Validates initial and redirected URLs; may return a normalized URL/href or throw any validation error. */
  readonly validateUrl: (href: string) => URL | string;
}

/**
 * Shared manual redirect loop enforcing per-hop URL validation, https->http downgrade blocking,
 * loopback origin pinning, response-body cancellation on redirects, and optional `rt.safeFetch`.
 */
export const fetchWithRedirectGuard = async (
  rt: Runtime,
  initialUrl: string,
  options: RedirectGuardOptions,
): Promise<{ response: Response; finalUrl: string }> => {
  const maxRedirects = options.maxRedirects ?? MAX_DOWNLOAD_REDIRECTS;
  const doFetch = rt.safeFetch ?? rt.fetch;
  const toUrl = (raw: string): URL => {
    const out = options.validateUrl(raw);
    return out instanceof URL ? out : new URL(out);
  };
  let current: URL;
  try {
    current = toUrl(initialUrl);
  } catch (error) {
    throw new RedirectGuardError('validation', error instanceof Error ? error.message : String(error), initialUrl, error);
  }
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    let response: Response;
    try {
      response = await doFetch(current.href, {
        ...(options.headers ? { headers: options.headers } : {}),
        redirect: 'manual',
        ...(options.signal ? { signal: options.signal } : {}),
      });
    } catch (error) {
      throw new RedirectGuardError('network', error instanceof Error ? error.message : String(error), current.href, error);
    }
    if (!REDIRECT_STATUSES.has(response.status)) {
      return { response, finalUrl: current.href };
    }
    await response.body?.cancel().catch(() => undefined);
    const location = response.headers.get('location');
    if (!location || hop === maxRedirects) {
      throw new RedirectGuardError('redirect', 'too many or invalid redirects', current.href);
    }
    let nextHref: string;
    try {
      nextHref = new URL(location, current.href).href;
    } catch (error) {
      throw new RedirectGuardError('redirect', 'invalid redirect address', current.href, error);
    }
    let next: URL;
    try {
      next = toUrl(nextHref);
    } catch (error) {
      throw new RedirectGuardError('validation', error instanceof Error ? error.message : String(error), nextHref, error);
    }
    if (current.protocol === 'https:' && next.protocol === 'http:') {
      throw new RedirectGuardError('redirect', 'redirect from https to http refused', next.href);
    }
    if (
      isLoopbackHost(next.hostname) &&
      (options.allowedLoopbackOrigin === undefined || next.origin !== options.allowedLoopbackOrigin)
    ) {
      throw new RedirectGuardError('redirect', 'redirect to loopback refused', next.href);
    }
    current = next;
  }
  throw new RedirectGuardError('redirect', 'too many or invalid redirects', current.href);
};

export const isPrivateOrMetadataHost = (host: string): boolean => {
  const bare = normalizeHost(host).split('%')[0] ?? '';
  if (!bare) return true;
  if (bare === 'localhost' || bare.endsWith('.localhost') || METADATA_HOSTS.has(bare)) return true;
  const v4 = parseIpv4Octets(bare);
  if (v4) return isPrivateOrMetadataIpv4(v4[0], v4[1]);
  if (bare.includes(':')) {
    const g = expandIpv6Groups(bare);
    if (!g) return true;
    const allZeroPrefix = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0;
    // :: unspecified and ::1 loopback
    if (allZeroPrefix && g[5] === 0 && g[6] === 0 && (g[7] === 0 || g[7] === 1)) return true;
    // IPv4-mapped (::ffff:0:0/96) and IPv4-compatible (::/96)
    if (allZeroPrefix && (g[5] === 0xffff || g[5] === 0)) {
      const a = (g[6]! >> 8) & 0xff;
      const b = g[6]! & 0xff;
      return isPrivateOrMetadataIpv4(a, b);
    }
    // ::ffff:0:0:0/96 (IPv4-translated / SIIT)
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) return true;
    // 64:ff9b::/96 (NAT64 well-known prefix)
    if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) return true;
    // 64:ff9b:1::/48 (NAT64 local-use prefix)
    if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0x0001) return true;
    // 100::/64 (discard-only)
    if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true;
    // 2001:0000::/32 (Teredo)
    if (g[0] === 0x2001 && g[1] === 0x0000) return true;
    // 2002::/16 (6to4)
    if (g[0] === 0x2002) return true;
    // fc00::/7 ULA, fe80::/10 link-local, ff00::/8 multicast
    if ((g[0]! & 0xfe00) === 0xfc00 || (g[0]! & 0xffc0) === 0xfe80 || (g[0]! & 0xff00) === 0xff00) return true;
    return false;
  }
  const altV4 = parseNonStandardIpv4Octets(bare);
  if (altV4) return isPrivateOrMetadataIpv4(altV4[0], altV4[1]);
  return false;
};

const validateDownloadTarget = (rawUrl: string): URL => {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ImageProviderError(msg(`invalid download URL: ${rawUrl}`, `下载链接无效: ${rawUrl}`));
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    const scheme = parsed.protocol.replace(/:$/, '');
    throw new ImageProviderError(msg(`references with the scheme ${scheme} cannot be downloaded directly`, `不支持直接下载的引用协议: ${scheme}`));
  }
  const loopback = isLoopbackHost(parsed.hostname);
  if (parsed.protocol === 'http:' && !loopback) {
    throw new ImageProviderError(msg('download URL must use https (http is allowed only for loopback)', '下载链接必须使用 https（http 仅允许本机回环地址）'));
  }
  if (!loopback && isPrivateOrMetadataHost(parsed.hostname)) {
    throw new ImageProviderError(msg(`download URL host ${parsed.hostname} is not allowed`, `不允许下载私网或元数据地址: ${parsed.hostname}`));
  }
  return parsed;
};

/** https download (loopback http allowed) with safe manual redirects, SSRF host guards, and response size cap. */
export const downloadUrl = async (rt: Runtime, url: string, dest: string, timeoutSec = 120): Promise<void> => {
  const initial = validateDownloadTarget(url);
  const allowedLoopbackOrigin = isLoopbackHost(initial.hostname) ? initial.origin : undefined;
  const signal = timeoutSignal(rt, timeoutSec * 1000);
  let currentUrl = initial.href;
  let response: Response;
  try {
    const fetched = await fetchWithRedirectGuard(rt, initial.href, {
      headers: { 'User-Agent': 'social-post-studio/1.0' },
      signal,
      maxRedirects: MAX_DOWNLOAD_REDIRECTS,
      allowedLoopbackOrigin,
      validateUrl: validateDownloadTarget,
    });
    response = fetched.response;
    currentUrl = fetched.finalUrl;
  } catch (error) {
    if (error instanceof RedirectGuardError) {
      if (error.kind === 'validation' && error.cause instanceof ImageProviderError) throw error.cause;
      if (error.kind === 'redirect') {
        throw new ImageProviderError(msg(`download failed: ${error.message}`, `下载失败：${error.message}`));
      }
      const reason = networkReason(error.cause ?? error, error.url);
      throw new ImageProviderError(msg(`download failed: ${reason}`, `下载失败：${reason}`));
    }
    if (error instanceof ImageProviderError) throw error;
    const reason = networkReason(error, currentUrl);
    throw new ImageProviderError(msg(`download failed: ${reason}`, `下载失败：${reason}`));
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new ImageProviderError(msg(`download failed: HTTP ${response.status}`, `下载失败 HTTP ${response.status}`));
  }
  let bytes: Uint8Array;
  try {
    bytes = await readCappedBytes(response, MAX_DOWNLOAD_BYTES);
  } catch (error) {
    if (error instanceof ImageProviderError) throw error;
    const reason = networkReason(error, currentUrl);
    throw new ImageProviderError(msg(`download failed: ${reason}`, `下载失败：${reason}`));
  }
  await rt.fs.writeFile(dest, bytes);
};

export { sha256File };

/** Abstract image provider. Non-generative ones (manual, host) only implement `check` / `inventory`. */
export abstract class BaseImageProvider {
  abstract readonly name: string;
  readonly generative: boolean = true;
  defaultModel: string | null = null;
  readonly refLimit: number = 5;
  aspects: readonly string[] = ['1:1', '16:9', '9:16'];
  config: JsonRecord;
  dryRun: boolean;
  readonly mock: boolean;
  readonly mockDir: string | null;

  constructor(
    readonly rt: Runtime,
    init: ProviderInit = {},
  ) {
    this.config = init.config ?? {};
    this.dryRun = Boolean(init.dryRun);
    this.mock = Boolean(init.mock);
    this.mockDir = init.mockDir ?? null;
  }

  /** `[{value,label,credits,known}]`; prices are read live. */
  abstract models(): Promise<ModelRow[]>;
  /** Preflight: `[ok, measured, message]`, never prints credentials. */
  abstract check(): Promise<CheckResult>;

  async modelCredits(model: string): Promise<number | string> {
    const row = (await this.models()).find((r) => r.value === model);
    if (!row) throw new ImageProviderError(msg(`the model ${model} is not in the live list of ${this.name}`, `模型 ${model} 不在 ${this.name} 实时清单中`));
    if (row.credits === null || row.credits === undefined)
      throw new ImageProviderError(msg(`the price of the model ${model} is unknown (no live quote)`, `模型 ${model} 价格未知（无实时报价）`));
    return row.credits;
  }

  /**
   * The quote-time model gate: lets everything through by default; paid, locked channels override it with the same
   * allow-list the submission uses, so a quote that passes cannot be refused at confirm time.
   */
  async resolveQuotedModel(model: string | null | undefined): Promise<string | null> {
    return model || this.defaultModel;
  }

  async submit(_prompt: string, _request: SubmitRequest = {}): Promise<JsonRecord> {
    throw new ImageProviderError(msg(`${this.name} cannot submit`, `${this.name} 不支持提交`));
  }
  async status(_taskId: string): Promise<JsonRecord> {
    throw new ImageProviderError(msg(`${this.name} has no status query`, `${this.name} 不支持状态查询`));
  }
  async result(_taskId: string): Promise<string[]> {
    throw new ImageProviderError(msg(`${this.name} has no result query`, `${this.name} 不支持结果查询`));
  }
  async materialize(_taskId: string, _outDir: string, _filename?: string): Promise<JsonRecord[]> {
    throw new ImageProviderError(msg(`${this.name} cannot save results`, `${this.name} 不支持结果落地`));
  }
  /** Polls until the task completes or fails; only providers that submit asynchronously have it. */
  wait?(taskId: string, intervalSec: number, timeoutSec: number): Promise<JsonRecord>;

  /** Shared argument checks of the BYOK channel. */
  validateSubmitArgs(prompt: string, aspect: string, refs: readonly unknown[] | null | undefined, count: number | null | undefined) {
    if (!prompt || !prompt.trim()) throw new ImageProviderError(msg('the prompt is empty', 'prompt 为空'));
    if (!this.aspects.includes(aspect))
      throw new ImageProviderError(msg(`unsupported aspect ratio ${aspect} (choose from ${this.aspects.join('/')})`, `不支持的画幅 ${aspect}（可选 ${this.aspects.join('/')}）`));
    const list = normalizeRefs(refs);
    if (list.length > this.refLimit)
      throw new ImageProviderError(msg(`${list.length} reference images, more than the limit of ${this.refLimit}`, `参考图数量 ${list.length} 超过上限 ${this.refLimit}`));
    const n = Math.trunc(Number(count || 1));
    if (n < 1) throw new ImageProviderError(msg('count must be >= 1', 'count 必须 >=1'));
    return { refs: list, count: n };
  }
}
