/**
 * What is checked before an update replaces the installation (update/perform.ts), for `popost update` and for the
 * automatic update alike. A check that fails, or that cannot be made, ends the update with the installation untouched.
 *
 * 1. Integrity. The registry's entry for the exact version (`npm view popost@<version>`, so npm's own registry, proxy
 *    and sign-in settings apply) must name a sha512 `dist.integrity`. The package is downloaded as one file
 *    (`npm pack`), that file is hashed here, and the hash must be the registry's. npm then installs from that very file.
 * 2. Registry signature. The registry signs `popost@<version>:<integrity>` (`dist.signatures`), and publishes its keys
 *    at `<registry>/-/npm/v1/keys`. The signature is verified here, with Node's own ECDSA, against those keys. With the
 *    official registry a version without a valid signature is refused; when its key list cannot be fetched from this
 *    process (a proxy only npm knows), the keys below, published by npm, are used. A registry of the user's own choice
 *    (a mirror, a company registry) that has no key list is trusted as the user set it up, and only the integrity is
 *    checked; one that has a key list must have signed the version.
 *
 * `npm audit signatures` is not used: it needs a project with a lockfile around the package, which a global
 * installation is not, and npm 9 fails it for every package signed with a registry key that has since expired.
 */
import { createHash, createPublicKey, verify } from 'node:crypto';
import { msg } from '../i18n';
import type { Runtime } from '../runtime';
import { DEFAULT_REGISTRY, httpUrl, rawConfiguredRegistry, registryGet, registryUrl, stripQuotes } from './check';
import { PACKAGE_NAME } from './install-kind';
import { NPM_QUERY_TIMEOUT_MS } from './npm';
import { parseVersion } from './semver';

export interface RegistryKey {
  readonly keyid: string;
  /** The public key: base64 of the DER SubjectPublicKeyInfo (ECDSA P-256). */
  readonly key: string;
}

/** The signing keys of registry.npmjs.org, as it publishes them at /-/npm/v1/keys (read 2026-12-02). */
export const NPM_REGISTRY_KEYS: readonly RegistryKey[] = [
  { keyid: 'SHA256:jl3bwswu80PjjokCgh0o2w5c2U4LhQAE57gj9cz1kzA', key: 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE1Olb3zMAFFxXKHiIkQO5cJ3Yhl5i6UPp+IhuteBJbuHcA5UogKo0EWtlWwW6KSaKoTNEYL7JlCQiVnkhBktUgg==' },
  { keyid: 'SHA256:DhQ8wR5APBvFHLF/+Tc+AYvPOdTpcIDqOhxsBHRwC7U', key: 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEY6Ya7W++7aUPzvMTrezH6Ycx3c+HOKYCcNGybJZSCJq/fd7Qa8uuAKtdIkUQtQiEKERhAmE5lMMJhP8OkDOa2g==' },
];

export interface Release {
  readonly version: string;
  /** `sha512-<base64>`; undefined when the registry names none. */
  readonly integrity?: string;
  readonly signatures: readonly { readonly keyid: string; readonly sig: string }[];
  readonly deprecated: boolean;
}

const INTEGRITY = /^sha512-[A-Za-z0-9+/]{86}==$/;

/** The registry's entry for one version, from what `npm view popost@<spec> name version deprecated dist --json` printed. */
export const readRelease = (stdout: Uint8Array): Release | null => {
  try {
    const data = JSON.parse(new TextDecoder().decode(stdout)) as { name?: unknown; version?: unknown; deprecated?: unknown; dist?: { integrity?: unknown; signatures?: unknown } };
    if (data?.name !== PACKAGE_NAME || !parseVersion(data.version)) return null;
    const integrity = typeof data.dist?.integrity === 'string' && INTEGRITY.test(data.dist.integrity) ? data.dist.integrity : undefined;
    const signatures = (Array.isArray(data.dist?.signatures) ? data.dist.signatures : [])
      .filter((entry): entry is { keyid: string; sig: string } => typeof entry?.keyid === 'string' && typeof entry?.sig === 'string');
    return { version: data.version as string, ...(integrity ? { integrity } : {}), signatures, deprecated: typeof data.deprecated === 'string' ? data.deprecated.trim() !== '' : data.deprecated === true };
  } catch {
    return null;
  }
};

/** The sha512 integrity of a file, as the registry writes it. */
export const fileIntegrity = async (rt: Runtime, file: string): Promise<string> => `sha512-${createHash('sha512').update(await rt.fs.readFile(file)).digest('base64')}`;

/** The registry npm uses, from npm itself (`npm config get registry`); what the check works out when npm does not say. */
export const npmRegistry = async (rt: Runtime, npm: readonly string[], cwd: string): Promise<string> => {
  try {
    const result = await rt.programs!.run([...npm, 'config', 'get', 'registry'], { cwd, timeoutMs: NPM_QUERY_TIMEOUT_MS });
    const raw = stripQuotes(new TextDecoder().decode(result.stdout));
    const said = httpUrl(raw);
    if (result.code === 0 && said) return said;
    // Keep an explicit plaintext remote http:// registry so callers fail closed instead of substituting DEFAULT_REGISTRY.
    if (result.code === 0 && /^http:\/\//i.test(raw)) return raw;
  } catch {
    // npm did not say: check configured env/.npmrc before falling back
  }
  const configured = await rawConfiguredRegistry(rt);
  if (configured && /^http:\/\//i.test(configured) && !httpUrl(configured)) return configured;
  return registryUrl(rt);
};

const isOfficial = (registry: string): boolean => registry.replace(/\/+$/, '') === DEFAULT_REGISTRY;

/** The registry's key list: the keys, `none` when it explicitly lacks a key list, `unreachable` on transient/invalid responses. */
const registryKeys = async (rt: Runtime, registry: string): Promise<readonly RegistryKey[] | 'none' | 'unreachable'> => {
  let response: Response;
  try {
    response = await registryGet(rt, `${registry}/-/npm/v1/keys`, undefined, 15_000);
  } catch {
    return 'unreachable';
  }
  if (response.status === 404 || response.status === 405 || response.status === 410 || response.status === 501) return 'none';
  if (response.status >= 500 || response.status === 408 || response.status === 429) return 'unreachable';
  if (!response.ok) return 'unreachable';
  try {
    const data = (await response.json()) as { keys?: unknown };
    if (!Array.isArray(data?.keys)) return 'unreachable';
    if (data.keys.length === 0) return 'none';
    const keys = data.keys.filter((entry): entry is RegistryKey => typeof entry?.keyid === 'string' && typeof entry?.key === 'string');
    return keys.length ? keys : 'unreachable';
  } catch {
    return 'unreachable';
  }
};

const signedBy = (keys: readonly RegistryKey[], release: Release): boolean => {
  const message = Buffer.from(`${PACKAGE_NAME}@${release.version}:${release.integrity}`);
  return release.signatures.some(({ keyid, sig }) => {
    const known = keys.find((key) => key.keyid === keyid);
    if (!known) return false;
    try {
      return verify('sha256', message, createPublicKey({ key: Buffer.from(known.key, 'base64'), format: 'der', type: 'spki' }), Buffer.from(sig, 'base64'));
    } catch {
      return false;
    }
  });
};

export type SignatureCheck = { readonly ok: true; readonly checked: 'integrity+signature' | 'integrity' } | { readonly ok: false; readonly reason: string };

/** Step 2 above, for a release whose integrity was already matched against the downloaded file. */
export const checkSignature = async (rt: Runtime, registry: string, release: Release): Promise<SignatureCheck> => {
  const safeRegistry = httpUrl(registry);
  if (!safeRegistry) {
    return {
      ok: false,
      reason: msg(
        `the registry ${registry} must use https (plain http is allowed only for loopback)`,
        `registry ${registry} 必须使用 https（明文 http 仅允许本机回环地址）`,
      ),
    };
  }
  const official = isOfficial(safeRegistry);
  const listed = await registryKeys(rt, safeRegistry);
  const keys = Array.isArray(listed) ? listed : official && listed === 'unreachable' ? NPM_REGISTRY_KEYS : undefined;
  if (!keys) {
    if (!official && listed === 'none') return { ok: true, checked: 'integrity' }; // the user's own HTTPS registry, without a key list
    return { ok: false, reason: msg(`the signing keys of ${safeRegistry} could not be read, so the signature of popost ${release.version} cannot be checked`, `无法读取 ${safeRegistry} 的签名公钥，所以不能校验 popost ${release.version} 的签名`) };
  }
  if (!release.signatures.length)
    return { ok: false, reason: msg(`${safeRegistry} gives no registry signature for popost ${release.version}`, `${safeRegistry} 没有给出 popost ${release.version} 的 registry 签名`) };
  if (!signedBy(keys, release))
    return { ok: false, reason: msg(`the registry signature of popost ${release.version} is not valid for the keys of ${safeRegistry}`, `popost ${release.version} 的 registry 签名与 ${safeRegistry} 的公钥不符`) };
  return { ok: true, checked: 'integrity+signature' };
};
