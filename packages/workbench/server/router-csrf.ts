import type { IncomingMessage } from 'node:http';

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const ALLOWED_FETCH_SITES = new Set(['same-origin', 'none']);
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function normalizeLoopbackHostHeader(rawHost: string): string | null {
  const host = rawHost.trim().toLowerCase();
  if (!host) return null;
  if (host === '::1') return '[::1]';
  if (host.startsWith('[')) {
    const match = /^\[::1\](?::(\d+))?$/.exec(host);
    if (!match) return null;
    if (match[1] !== undefined) {
      const port = Number(match[1]);
      if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
      return `[::1]:${port}`;
    }
    return '[::1]';
  }
  const match = /^([^:\s/@?#]+)(?::(\d+))?$/.exec(host);
  if (!match) return null;
  const hostname = match[1] ?? '';
  if (hostname !== '127.0.0.1' && hostname !== 'localhost') return null;
  if (match[2] !== undefined) {
    const port = Number(match[2]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return `${hostname}:${port}`;
  }
  return hostname;
}

export function checkHeaderOriginMatchesHost(
  headerName: 'Origin' | 'Referer',
  headerValue: string,
  normalizedHost: string,
): { ok: true } | { ok: false; reason: string } {
  try {
    const parsed = new URL(headerValue);
    const protoOk = parsed.protocol === 'http:';
    const hostOk = LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
    if (!protoOk || !hostOk) {
      return { ok: false, reason: `Cross-origin request blocked (${headerName}: ${headerValue})` };
    }
    const expectedHost = new URL(`http://${normalizedHost}`).host.toLowerCase();
    if (parsed.host.toLowerCase() !== expectedHost) {
      return { ok: false, reason: `Cross-origin request blocked (${headerName}: ${headerValue} != Host: ${normalizedHost})` };
    }
    return { ok: true };
  } catch {
    return { ok: false, reason: `Cross-origin request blocked (invalid ${headerName} header)` };
  }
}

/**
 * Defense-in-depth DNS rebinding + strict same-origin CSRF guard for the local loopback workbench API:
 * - Validates `Host` against the loopback allowlist on ALL HTTP methods (including GET/HEAD)
 *   to defeat DNS rebinding (and rejects missing `Host`).
 * - Blocks cross-site / cross-port / scheme-mismatched browser mutations carrying foreign Sec-Fetch-Site,
 *   Origin, or Referer headers while permitting same-origin UI requests (including Vite dev proxy with
 *   changeOrigin: false) and headerless local CLI/curl calls.
 */
export function checkLoopbackCsrf(
  method: string,
  headers: IncomingMessage['headers'],
  pathname?: string,
): { ok: true } | { ok: false; reason: string } {
  const rawHost = headers.host;
  const normalizedHost = typeof rawHost === 'string' ? normalizeLoopbackHostHeader(rawHost) : null;
  if (!normalizedHost) {
    return {
      ok: false,
      reason:
        rawHost === undefined || rawHost === ''
          ? 'Missing Host header blocked'
          : `Non-loopback Host header blocked (Host: ${String(rawHost)})`,
    };
  }

  const isMutating = MUTATING_METHODS.has(method.toUpperCase());
  const isApiPath = pathname === '/api' || Boolean(pathname?.startsWith('/api/'));
  if (!isMutating && !isApiPath) return { ok: true };

  const fetchSite = typeof headers['sec-fetch-site'] === 'string' ? headers['sec-fetch-site'].trim().toLowerCase() : '';
  if (fetchSite && !ALLOWED_FETCH_SITES.has(fetchSite)) {
    return { ok: false, reason: `Cross-site request blocked (Sec-Fetch-Site: ${fetchSite})` };
  }

  const origin = typeof headers.origin === 'string' ? headers.origin.trim() : '';
  if (origin) {
    return checkHeaderOriginMatchesHost('Origin', origin, normalizedHost);
  }
  const referer = typeof headers.referer === 'string' ? headers.referer.trim() : '';
  if (referer) {
    return checkHeaderOriginMatchesHost('Referer', referer, normalizedHost);
  }

  return { ok: true };
}
