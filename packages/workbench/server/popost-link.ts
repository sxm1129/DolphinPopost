import { execFile } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isIP } from 'node:net';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { PopostLinkAuthStatus } from '../shared/types.ts';
import { ALLOWED_UPLOAD_EXTS } from './router-files.ts';

const DEFAULT_ORIGIN = 'https://popost.ai';
const MAX_AUTH_FILE_BYTES = 64 * 1024;
const MAX_BUNDLE_JSON_BYTES = 2 * 1024 * 1024;
const MAX_SOCIAL_URL_LEN = 2048;
const SAFE_PROFILE_RE = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/;

function parseStrictIpv4Octets(host: string): [number, number, number, number] | null {
  if (isIP(host) !== 4) return null;
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  const octets = parts.map((p) => (/^(?:0|[1-9][0-9]*)$/.test(p) ? Number(p) : -1));
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return octets as [number, number, number, number];
}

function normalizeHostForFilter(hostname: string): string {
  const stripped = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return (stripped.split('%')[0] ?? '').replace(/\.+$/, '');
}

function isPrivateIpv4Octets(a: number, b: number): boolean {
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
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

function isLoopbackHost(hostname: string): boolean {
  const raw = normalizeHostForFilter(hostname);
  if (!raw) return false;
  if (raw === 'localhost' || (raw.endsWith('.localhost') && !raw.startsWith('.') && !raw.includes('..'))) {
    return true;
  }
  const v4 = parseStrictIpv4Octets(raw);
  if (v4) return v4[0] === 127;
  if (isIP(raw) === 6) {
    const g = expandIpv6Groups(raw);
    if (!g) return false;
    const allZeroPrefix = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0;
    if (allZeroPrefix && g[5] === 0 && g[6] === 0 && g[7] === 1) return true;
    if (allZeroPrefix && g[5] === 0xffff) return ((g[6]! >> 8) & 0xff) === 127;
  }
  return false;
}

function isDisallowedPrivateHost(hostname: string): boolean {
  const raw = normalizeHostForFilter(hostname);
  if (!raw) return true;
  if (
    raw === 'localhost' ||
    raw.endsWith('.localhost') ||
    raw.endsWith('.local') ||
    raw.endsWith('.internal') ||
    raw === 'metadata.google.internal' ||
    raw === 'metadata.goog'
  ) {
    return true;
  }
  const ipVer = isIP(raw);
  if (ipVer === 4) {
    const parts = raw.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    const [a, b] = parts as [number, number, number, number];
    return isPrivateIpv4Octets(a, b);
  }
  if (ipVer === 6) {
    const g = expandIpv6Groups(raw);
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
  const altIpv4 = parseNonStandardIpv4Octets(raw);
  return altIpv4 ? isPrivateIpv4Octets(altIpv4[0], altIpv4[1]) : false;
}

export function safeOrigin(raw: string | undefined): string {
  const trimmed = raw?.trim();
  if (!trimmed) return DEFAULT_ORIGIN;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' && !isDisallowedPrivateHost(parsed.hostname)) return parsed.origin;
    if (parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname)) return parsed.origin;
    return DEFAULT_ORIGIN;
  } catch {
    return DEFAULT_ORIGIN;
  }
}

export function normalizePopostAuthEnv(env: NodeJS.ProcessEnv, baseDir: string = process.cwd()): NodeJS.ProcessEnv {
  const rawHome = env.POPOST_HOME?.trim();
  if (!rawHome || isAbsolute(rawHome)) return { ...env };
  return { ...env, POPOST_HOME: resolve(baseDir, rawHome) };
}

function resolvePopostHomeDir(env: NodeJS.ProcessEnv, cwd: string): string | undefined {
  const override = env.POPOST_HOME?.trim();
  if (override) return resolve(cwd, override);
  const home = env.HOME?.trim() || env.USERPROFILE?.trim();
  return home ? join(home, '.popost') : undefined;
}

function resolveDeviceProfile(env: NodeJS.ProcessEnv): string | null {
  const configured = env.POPOST_AGENT_PROFILE?.trim();
  if (configured) return SAFE_PROFILE_RE.test(configured) ? configured : null;
  if (env.CLAUDECODE || env.CLAUDE_CODE_ENTRYPOINT) return 'claude-code';
  if (env.CODEX_THREAD_ID || env.CODEX_CI) return 'codex';
  return 'terminal';
}

function readSmallJsonObject(filePath: string): Record<string, unknown> | null {
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile() || st.size <= 0 || st.size > MAX_AUTH_FILE_BYTES) return null;
    const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * Strictly read-only detection of optional popost.ai authentication (POPOST_API_KEY,
 * device grant, or ~/.popost/credentials.json). Never returns or logs secrets or local paths.
 */
export function detectPopostLinkAuth(
  env: NodeJS.ProcessEnv,
  cliPath: string,
  cwd: string = process.cwd(),
): PopostLinkAuthStatus {
  const cliBuilt = existsSync(cliPath);
  if (env.POPOST_API_KEY?.trim()) {
    return {
      connected: true,
      source: 'env',
      baseOrigin: safeOrigin(env.POPOST_BASE_URL),
      cliBuilt,
    };
  }
  const dir = resolvePopostHomeDir(env, cwd);
  if (dir) {
    const profile = resolveDeviceProfile(env);
    if (profile) {
      const site = encodeURIComponent(env.POPOST_DISTRIBUTION_SITE || 'default');
      const devicePath = join(dir, 'connections', site, `${profile}.json`);
      const grant = readSmallJsonObject(devicePath);
      if (
        grant &&
        typeof grant.baseUrl === 'string' && grant.baseUrl.trim() &&
        typeof grant.privateKey === 'string' && grant.privateKey.trim() &&
        typeof grant.publicKey === 'string' && grant.publicKey.trim() &&
        typeof grant.deviceCode === 'string' && grant.deviceCode.trim()
      ) {
        return {
          connected: true,
          source: 'device',
          baseOrigin: safeOrigin(grant.baseUrl),
          cliBuilt,
        };
      }
    }
    const creds = readSmallJsonObject(join(dir, 'credentials.json'));
    if (creds && typeof creds.apiKey === 'string' && creds.apiKey.trim()) {
      const baseUrl =
        env.POPOST_BASE_URL?.trim() || (typeof creds.baseUrl === 'string' ? creds.baseUrl.trim() : undefined);
      return {
        connected: true,
        source: 'credentials',
        baseOrigin: safeOrigin(baseUrl),
        cliBuilt,
      };
    }
  }
  return {
    connected: false,
    source: 'none',
    baseOrigin: safeOrigin(env.POPOST_BASE_URL),
    cliBuilt,
  };
}

export function collectPopostLinkSecrets(env: NodeJS.ProcessEnv, cwd: string = process.cwd()): string[] {
  const out = new Set<string>();
  const add = (val: unknown) => {
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (trimmed.length >= 4) out.add(trimmed);
    }
  };
  add(env.POPOST_API_KEY);
  add(env.MAAS_API_KEY);
  add(env.POPOST_LLM_KEY);
  const dir = resolvePopostHomeDir(env, cwd);
  if (dir) {
    const creds = readSmallJsonObject(join(dir, 'credentials.json'));
    if (creds) add(creds.apiKey);
    const profile = resolveDeviceProfile(env);
    if (profile) {
      const site = encodeURIComponent(env.POPOST_DISTRIBUTION_SITE || 'default');
      const grant = readSmallJsonObject(join(dir, 'connections', site, `${profile}.json`));
      if (grant) {
        add(grant.privateKey);
        add(grant.deviceCode);
      }
    }
  }
  return [...out];
}

export function buildPopostLinkEnv(env: NodeJS.ProcessEnv, ffmpegBin?: string): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = {};
  const blocked = new Set(['MAAS_API_KEY', 'POPOST_LLM_KEY', 'POPOST_LLM_URL']);
  for (const [k, v] of Object.entries(env)) {
    if (blocked.has(k.toUpperCase())) continue;
    next[k] = v;
  }
  if (ffmpegBin) next.POPOST_FFMPEG = ffmpegBin;
  return next;
}

export function scrubLinkSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  const variants = new Set<string>();
  for (const secret of secrets) {
    if (!secret || secret.length < 4) continue;
    variants.add(secret);
    const jsonEscaped = JSON.stringify(secret).slice(1, -1);
    if (jsonEscaped && jsonEscaped.length >= 4) variants.add(jsonEscaped);
    const urlEncoded = encodeURIComponent(secret);
    if (urlEncoded && urlEncoded.length >= 4) variants.add(urlEncoded);
  }
  for (const variant of [...variants].sort((a, b) => b.length - a.length)) {
    out = out.split(variant).join('[REDACTED]');
  }
  out = out
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, '[REDACTED]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:sk|pp|pat)_[A-Za-z0-9._-]{8,}\b/gi, '[REDACTED]')
    .replace(/\bsk-[A-Za-z0-9._-]{8,}\b/g, '[REDACTED]');
  return out;
}

export function extractAndValidateSocialUrl(raw: string): { ok: true; url: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, error: '请先粘贴社媒帖子链接。' };
  if (trimmed.startsWith('-')) return { ok: false, error: '链接格式不合法（不得以 - 开头）。' };
  const normalized = trimmed.replace(/(https?)\\:(?=\/\/)/gi, '$1:');
  const extracted =
    /https?:\/\/[^\s<>"'`()[\]，。；：！？、（）【】《》「」『』“”‘’…]+/i.exec(normalized)?.[0]
      ?.replace(/[.,;:!?)\]}'"]+$/, '')
      .replace(/\\&/g, '&') ?? trimmed;
  if (extracted.startsWith('-') || extracted.length > MAX_SOCIAL_URL_LEN) {
    return { ok: false, error: '链接格式不合法或长度超出限制（≤ 2048 字符）。' };
  }
  let parsed: URL;
  try {
    parsed = new URL(extracted);
  } catch {
    return { ok: false, error: '请输入有效的 http:// 或 https:// 社媒帖子链接。' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: '仅支持 http:// 或 https:// 开头的公开帖子链接。' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: '链接不得包含内嵌账号或密码。' };
  }
  if (isDisallowedPrivateHost(parsed.hostname)) {
    return { ok: false, error: '不支持解析本机回环或内网地址，请使用公开社媒链接。' };
  }
  return { ok: true, url: parsed.toString() };
}

export function resolveParsedVideoFile(
  workDir: string,
  parseOutDir: string,
  rawVideoPath: unknown,
  maxBytes: number,
): { absPath: string; ext: string; sizeBytes: number } | null {
  if (typeof rawVideoPath !== 'string' || !rawVideoPath.trim()) return null;
  const candidate = isAbsolute(rawVideoPath.trim())
    ? resolve(rawVideoPath.trim())
    : resolve(workDir, rawVideoPath.trim());
  try {
    const outReal = realpathSync(parseOutDir);
    const lst = lstatSync(candidate);
    if (lst.isSymbolicLink() || !lst.isFile() || lst.size <= 0 || lst.size > maxBytes) return null;
    const realTarget = realpathSync(candidate);
    const rel = relative(outReal, realTarget);
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
    const ext = extname(realTarget).toLowerCase();
    const safeExt = ALLOWED_UPLOAD_EXTS.ref_video.has(ext) ? ext : '.mp4';
    return { absPath: realTarget, ext: safeExt, sizeBytes: lst.size };
  } catch {
    return null;
  }
}

export function extractPostBundleTopic(parseOutDir: string, maxLen: number): string | undefined {
  const bundleAbs = join(parseOutDir, 'postbundle.json');
  try {
    const outReal = realpathSync(parseOutDir);
    const lst = lstatSync(bundleAbs);
    if (lst.isSymbolicLink() || !lst.isFile() || lst.size <= 0 || lst.size > MAX_BUNDLE_JSON_BYTES) return undefined;
    const realTarget = realpathSync(bundleAbs);
    const rel = relative(outReal, realTarget);
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined;
    const parsed = JSON.parse(readFileSync(realTarget, 'utf8')) as Record<string, unknown>;
    const post = parsed.post && typeof parsed.post === 'object' && !Array.isArray(parsed.post)
      ? (parsed.post as Record<string, unknown>)
      : parsed;
    const title = typeof post.title === 'string' ? post.title.trim() : '';
    const body =
      typeof post.text === 'string'
        ? post.text.trim()
        : typeof post.caption === 'string'
          ? post.caption.trim()
          : typeof post.description === 'string'
            ? post.description.trim()
            : '';
    const combined = [title, body && body !== title ? body : ''].filter(Boolean).join('\n');
    return combined ? combined.slice(0, maxLen) : undefined;
  } catch {
    return undefined;
  }
}

export function runPopostLinkCli(params: {
  cliPath: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  ffmpegBin?: string;
  signal: AbortSignal;
  timeoutMs: number;
}): Promise<{ code: number; stdout: string; stderr: string; timedOut: boolean; aborted: boolean }> {
  const { cliPath, args, cwd, env, ffmpegBin, signal, timeoutMs } = params;
  const secrets = collectPopostLinkSecrets(env, cwd);
  return new Promise((resolveRun) => {
    if (signal.aborted) {
      resolveRun({ code: -1, stdout: '', stderr: '', timedOut: false, aborted: true });
      return;
    }
    const childEnv = buildPopostLinkEnv(env, ffmpegBin);
    const timeoutSig = AbortSignal.timeout(timeoutMs);
    const merged = AbortSignal.any([signal, timeoutSig]);
    execFile(
      process.execPath,
      [cliPath, ...args],
      {
        cwd,
        env: childEnv,
        signal: merged,
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
        maxBuffer: 2 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        const codeField = err && (err as { code?: unknown }).code;
        const killed = Boolean(err && (err as { killed?: unknown }).killed);
        const timedOut = timeoutSig.aborted || (killed && !signal.aborted);
        const aborted = signal.aborted && !timedOut;
        const exitCode = typeof codeField === 'number' ? codeField : err ? 1 : 0;
        resolveRun({
          code: exitCode,
          stdout: scrubLinkSecrets(typeof stdout === 'string' ? stdout : String(stdout ?? ''), secrets),
          stderr: scrubLinkSecrets(typeof stderr === 'string' ? stderr : String(stderr ?? ''), secrets),
          timedOut,
          aborted,
        });
      },
    );
  });
}
