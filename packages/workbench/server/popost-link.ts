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

function unwrapIpv4MappedIpv6(host: string): string {
  const tryHexPair = (hiStr: string, loStr: string): string | null => {
    const hi = Number.parseInt(hiStr, 16);
    const lo = Number.parseInt(loStr, 16);
    if (!Number.isFinite(hi) || !Number.isFinite(lo)) return null;
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  };
  const dottedMapped = /^(?:::ffff:(?:0:)?|::|64:ff9b::)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(host);
  if (dottedMapped && isIP(dottedMapped[1]!) === 4) return dottedMapped[1]!;
  const hexMapped = /^(?:::ffff:(?:0:)?|::|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (hexMapped) {
    const ipv4 = tryHexPair(hexMapped[1]!, hexMapped[2]!);
    if (ipv4) return ipv4;
  }
  return host;
}

function normalizeHostForFilter(hostname: string): string {
  return hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.+$/, '');
}

function isLoopbackHost(hostname: string): boolean {
  const raw = normalizeHostForFilter(hostname);
  if (raw === 'localhost' || raw.endsWith('.localhost') || raw === '::1') return true;
  const host = unwrapIpv4MappedIpv6(raw);
  return host.startsWith('127.');
}

function isDisallowedPrivateHost(hostname: string): boolean {
  const raw = normalizeHostForFilter(hostname);
  if (!raw) return true;
  if (raw === 'localhost' || raw.endsWith('.localhost') || raw.endsWith('.local') || raw.endsWith('.internal')) return true;
  const host = unwrapIpv4MappedIpv6(raw);
  const ipVer = isIP(host);
  if (ipVer === 4) {
    const parts = host.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    const [a, b] = parts as [number, number, number, number];
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (ipVer === 6) {
    if (host === '::' || host === '::1') return true;
    if (host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe8') || host.startsWith('fe9') || host.startsWith('fea') || host.startsWith('feb')) {
      return true;
    }
    return false;
  }
  return false;
}

function safeOrigin(raw: string | undefined): string {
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
