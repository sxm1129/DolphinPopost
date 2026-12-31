import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BudgetLimits, JobModels, WorkbenchPublicConfig } from '../shared/types.ts';

export class ConfigValidationError extends Error {
  readonly status = 400;
  constructor(message: string) {
    super(message);
    this.name = 'ConfigValidationError';
  }
}

export interface StoredWorkbenchConfig {
  baseUrl?: string;
  apiKey?: string;
  defaults?: Partial<JobModels>;
  budget?: BudgetLimits;
}

export interface ConfigUpdatePatch extends Omit<StoredWorkbenchConfig, 'budget'> {
  clearApiKey?: boolean;
  budget?: {
    maxDailyAmountByCurrency?: Record<string, number | null> | null;
    maxBillableUnitsPerJob?: number | null;
    maxDailyBillableUnits?: number | null;
  };
}

export interface ConfigUpdateResult extends WorkbenchPublicConfig {
  apiKeyCleared?: boolean;
}

export interface ResolvedToolPaths {
  repoRoot: string;
  cliPath: string;
  genAdapterPath: string;
  ttsAdapterPath: string;
  asrCmd: string | null;
  ocrCmd: string | null;
  vision?: { python: string; model: string };
  audioPython?: string | null;
  audioSepCmd?: string | null;
  lamaModelPath?: string | null;
  ffmpegBin: string;
  ffmpegAvailable: boolean;
  chromeAvailable?: boolean;
}

export interface ResolvedWorkbenchConfig {
  baseUrl: string;
  apiKey: string;
  defaults: JobModels;
  budget?: BudgetLimits;
  workbenchHome: string;
  configPath: string;
  dbPath: string;
  jobsDir: string;
  tools: ResolvedToolPaths;
}

function asTrimmedString(value: unknown): string | undefined {
  return typeof value === 'string' ? value.trim() : undefined;
}

function tryGetOrigin(rawUrl: string): string | null {
  if (!rawUrl.trim()) return null;
  try {
    return new URL(rawUrl).origin;
  } catch {
    return null;
  }
}

export function maskSecret(secret: string): string {
  const trimmed = secret.trim();
  if (!trimmed) return '';
  if (trimmed.length <= 12) return '****';
  return `${trimmed.slice(0, 4)}****${trimmed.slice(-4)}`;
}

function safeChmod(targetPath: string, mode: number): void {
  try {
    chmodSync(targetPath, mode);
  } catch {
    // ignore chmod failures on non-POSIX filesystems
  }
}

function stripTrailingV1(pathname: string): string {
  const noTrailing = pathname.replace(/\/+$/, '');
  const stripped = noTrailing.replace(/\/v1$/i, '').replace(/\/+$/, '');
  return stripped === '/' ? '' : stripped;
}

export function normalizeHttpUrl(raw: string): string {
  if (typeof raw !== 'string') {
    throw new ConfigValidationError('MAAS Base URL must be a string');
  }
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.includes('?') || trimmed.includes('#')) {
    throw new ConfigValidationError('MAAS Base URL must not contain query string or hash fragment');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ConfigValidationError('MAAS Base URL must be a valid http:// or https:// URL');
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
    throw new ConfigValidationError('MAAS Base URL must start with http:// or https://');
  }
  if (parsed.username || parsed.password) {
    throw new ConfigValidationError('MAAS Base URL must not contain credentials');
  }
  if (parsed.search || parsed.hash) {
    throw new ConfigValidationError('MAAS Base URL must not contain query string or hash fragment');
  }
  const cleanPath = stripTrailingV1(parsed.pathname);
  return `${parsed.origin}${cleanPath}`;
}

function normalizeEnvBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    return normalizeHttpUrl(trimmed);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`[workbench] Ignoring invalid MAAS Base URL (${msg}).`);
    return '';
  }
}

function fsyncDirBestEffort(dirPath: string): void {
  let fd: number | undefined;
  try {
    fd = openSync(dirPath, 'r');
    fsyncSync(fd);
  } catch {
    // Some filesystems (including Windows directories) do not support dir fsync
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

export function atomicWriteFsync(targetPath: string, content: string, mode = 0o600): void {
  const tmpPath = `${targetPath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  let fd: number | undefined;
  try {
    fd = openSync(tmpPath, 'w', mode);
    writeFileSync(fd, content, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    safeChmod(tmpPath, mode);
    renameSync(tmpPath, targetPath);
    fsyncDirBestEffort(dirname(targetPath));
  } catch (err) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // ignore
    }
    throw err;
  }
}

function detectCommand(cmd: string, args: string[]): boolean {
  try {
    execFileSync(cmd, args, { stdio: 'ignore', timeout: 5_000 });
    return true;
  } catch {
    return false;
  }
}

export function resolveRepoRoot(): string {
  const here = fileURLToPath(new URL('.', import.meta.url));
  return resolve(here, '../../..');
}

const posixQuote = (arg: string): string => `'${arg.replace(/'/g, `'\\''`)}'`;

const WIN_UNSAFE_PATH_RE = /[\s&|<>^()%!"\r\n\0;,=]/;
const WIN_CMD_META_RE = /[&|<>^()%;!]/;

/**
 * Runtime assertion helper for dynamic arguments forwarded through a Windows `cmd.exe /d /c`
 * wrapper via `%*`. Because `cmd.exe` interprets `& | < > ^ ( ) % ; !` in `%*` before the batch file's
 * `setlocal DisableDelayedExpansion` executes, callers must reject those metacharacters (plus
 * CR/LF/NUL and double quotes) before passing dynamic paths through `cmd.exe`.
 */
export function assertSafeWinWrapperArgs(args: readonly string[]): void {
  for (const arg of args) {
    if (/[\r\n\0]/.test(arg)) {
      throw new Error('Windows wrapper arguments must not contain CR/LF/NUL characters');
    }
    if (arg.includes('"')) {
      throw new Error('Windows wrapper arguments must not contain double-quote characters');
    }
    if (WIN_CMD_META_RE.test(arg)) {
      throw new Error('Windows wrapper arguments must not contain cmd.exe metacharacters (&|<>^()%;!)');
    }
  }
}

function getWindowsUserHash(): string {
  let identity = '';
  try {
    identity = userInfo().username;
  } catch {
    identity = '';
  }
  if (!identity) {
    identity = asTrimmedString(process.env.USERPROFILE) || asTrimmedString(process.env.USERNAME) || 'user';
  }
  return createHash('sha256').update(identity).digest('hex').slice(0, 10);
}

const winCmdQuote = (arg: string): string => {
  if (/[\r\n\0]/.test(arg)) {
    throw new Error('Windows wrapper arguments must not contain CR/LF/NUL characters');
  }
  if (arg.includes('"')) {
    throw new Error('Windows wrapper arguments must not contain double-quote characters');
  }
  return `"${arg.replace(/%/g, '%%')}"`;
};

export function formatWindowsCmdWrapper(argv: readonly string[]): string {
  // Note: `argv` entries are double-quoted (so e.g. `Program Files (x86)` stays literal), and
  // `winCmdQuote` rejects CR/LF/NUL/". However, `cmd.exe /d /c` parses caller-supplied `%*`
  // tokens BEFORE `DisableDelayedExpansion` executes inside the batch file, so callers passing
  // dynamic paths through `cmd.exe` must guard them with `assertSafeWinWrapperArgs()` first.
  return `@echo off\r\nsetlocal DisableDelayedExpansion\r\n${argv.map(winCmdQuote).join(' ')} %*\r\n`;
}

function ensurePrivatePosixDir(dirPath: string): void {
  const expectedUid = typeof process.getuid === 'function' ? process.getuid() : null;

  const verify = () => {
    const st = lstatSync(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`Refusing to use symlink or non-directory as wrapper root: "${dirPath}"`);
    }
    if (expectedUid !== null && st.uid !== expectedUid) {
      throw new Error(`Refusing to use wrapper directory owned by uid ${st.uid} (expected ${expectedUid}): "${dirPath}"`);
    }
  };

  let existed = false;
  try {
    verify();
    existed = true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw err;
    }
  }

  if (!existed) {
    mkdirSync(dirPath, { recursive: true, mode: 0o700 });
    verify();
  }
  chmodSync(dirPath, 0o700);
}

class WrapperDirRejectError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WrapperDirRejectError';
  }
}

export interface Win32WrapperDirDeps {
  runtimePlatform?: NodeJS.Platform;
  runCmd?: (file: string, args: string[], env?: NodeJS.ProcessEnv) => string;
}

export interface PrepareWin32WrapperDirOptions {
  label?: string;
  verifyAcl?: boolean;
  deps?: Win32WrapperDirDeps;
}

export function shouldVerifyWin32WrapperAcl(options: {
  linkRoot?: string;
  localAppData?: string;
  isFallback: boolean;
}): boolean {
  if (options.isFallback) return true;
  return !options.linkRoot && !options.localAppData;
}

const defaultWin32RunCmd = (file: string, args: string[], env?: NodeJS.ProcessEnv): string =>
  execFileSync(file, args, {
    encoding: 'utf8',
    timeout: 5_000,
    ...(env ? { env: { ...process.env, ...env } } : {}),
  });

function parseWhoamiUserSid(output: string): string {
  const trimmed = output.trim();
  if (!trimmed) return '';
  // `whoami /user /fo csv /nh` prints `"DOMAIN\\User","S-1-5-21-..."`; match only the final CSV column so
  // non-ASCII/OEM-corrupted usernames (or usernames containing quotes/commas/SID-like text) cannot interfere.
  const match = /(?:^|,)\s*"?(S-1-\d+(?:-\d+)+)"?\s*$/i.exec(trimmed);
  return match?.[1] ? match[1].toUpperCase() : '';
}

/**
 * Creates (if absent) and verifies a Windows wrapper root directory.
 * When `verifyAcl` is enabled on a Windows runtime, it immediately tightens newly created
 * directory ACEs (stripping inherited %SystemDrive%/shared %TEMP% write permissions), attempts
 * `/setowner *<userSid>`, and verifies via SID/elevation that the owner is either the current
 * user or `BUILTIN\Administrators`/`SYSTEM` under an elevated admin token, with no risky ACEs.
 * Any directory created by this call is removed best-effort if verification or setup fails.
 */
export function prepareSecureWin32WrapperDir(
  dirPath: string,
  opts: PrepareWin32WrapperDirOptions = {},
): void {
  const label = opts.label ?? 'wrapper root';
  const verifyAcl = opts.verifyAcl ?? false;
  const runtimePlatform = opts.deps?.runtimePlatform ?? process.platform;
  const runCmd = opts.deps?.runCmd ?? defaultWin32RunCmd;

  let createdDir = false;
  let accepted = false;
  const cleanupCreatedDir = () => {
    if (!createdDir) return;
    try {
      const cur = lstatSync(dirPath);
      if (!cur.isSymbolicLink() && cur.isDirectory()) {
        rmSync(dirPath, { recursive: true, force: true });
      }
    } catch {
      // best-effort cleanup so retries do not wedge on a weak-ACL empty dir
    }
  };

  try {
    let existed = false;
    try {
      const pre = lstatSync(dirPath);
      if (pre.isSymbolicLink() || !pre.isDirectory()) {
        throw new WrapperDirRejectError(`Refusing to use symlink or non-directory as ${label}: "${dirPath}"`);
      }
      existed = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw err;
      }
    }

    if (!existed) {
      const created = mkdirSync(dirPath, { recursive: true, mode: 0o700 });
      createdDir = created !== undefined;
    }

    const st = lstatSync(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new WrapperDirRejectError(`Refusing to use symlink or non-directory as ${label}: "${dirPath}"`);
    }

    if (verifyAcl && runtimePlatform === 'win32') {
      // Fail closed on multi-user Windows hosts when a directory under SystemDrive or shared tmpdir()
      // is owned by another principal or grants non-admin/non-owner write ACEs.
      const currentUserSid = parseWhoamiUserSid(runCmd('whoami', ['/user', '/fo', 'csv', '/nh']));
      if (createdDir && currentUserSid) {
        // Newly created dirs inherit parent ACEs (e.g. Authenticated Users Modify under %SystemDrive% or shared %TEMP%);
        // tighten immediately using the pure-ASCII SID so non-ASCII usernames cannot be corrupted by OEM code pages.
        // icacls consumes only one Sid:perm per /grant:r switch.
        runCmd('icacls', [
          dirPath,
          '/inheritance:r',
          '/grant:r',
          '*S-1-5-18:(OI)(CI)F',
          '/grant:r',
          '*S-1-5-32-544:(OI)(CI)F',
          '/grant:r',
          `*${currentUserSid}:(OI)(CI)F`,
        ]);
        try {
          runCmd('icacls', [dirPath, '/setowner', `*${currentUserSid}`]);
        } catch {
          // Best-effort: elevated admins may already own the dir as BUILTIN\Administrators;
          // the strict SID + enabled-admin-token check below decides fail-closed.
        }
      }

      // Pass dirPath via env var so Unicode curly quotes (\u2018-\u201b) or single quotes cannot break PowerShell parsing.
      // Check ACEs by SID allowlist (locale-independent) rather than English icacls group names.
      const ownerRaw = runCmd(
        'powershell',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          '$id=[System.Security.Principal.WindowsIdentity]::GetCurrent();$p=New-Object System.Security.Principal.WindowsPrincipal($id);$acl=Get-Acl -LiteralPath $env:POPOST_ACL_PATH;$ownerSid=$acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value;$sddl=$acl.GetSecurityDescriptorSddlForm([System.Security.AccessControl.AccessControlSections]::Access);$nullDacl=([string]::IsNullOrEmpty($sddl) -or $sddl -eq \'D:NO_ACCESS_CONTROL\' -or $sddl -eq \'D:\');$allowed=@(\'S-1-5-18\',\'S-1-5-32-544\',$id.User.Value);$riskyMask=0x520D0156;$riskyAces=@();foreach($ace in $acl.Access){if($ace.AccessControlType -eq [System.Security.AccessControl.AccessControlType]::Deny){continue};$rights=[int64]$ace.FileSystemRights;if(($rights -band $riskyMask) -eq 0){continue};$sid=$null;try{$sid=$ace.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value}catch{$sid=\'UNRESOLVED\'};if($allowed -notcontains $sid){$riskyAces+=[pscustomobject]@{sid=$sid;rights=$rights}}};[pscustomobject]@{owner=$acl.Owner;ownerSid=$ownerSid;userSid=$id.User.Value;isAdmin=[bool]$p.IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator);nullDacl=$nullDacl;riskyAces=@($riskyAces)}|ConvertTo-Json -Compress',
        ],
        { POPOST_ACL_PATH: dirPath },
      );

      let ownerInfo: {
        owner?: unknown;
        ownerSid?: unknown;
        userSid?: unknown;
        isAdmin?: unknown;
        nullDacl?: unknown;
        riskyAces?: unknown;
      };
      try {
        ownerInfo = JSON.parse(ownerRaw.trim()) as {
          owner?: unknown;
          ownerSid?: unknown;
          userSid?: unknown;
          isAdmin?: unknown;
          nullDacl?: unknown;
          riskyAces?: unknown;
        };
      } catch {
        throw new WrapperDirRejectError(`Refusing to reuse shared or untrusted ${label}: "${dirPath}"`);
      }
      if (!ownerInfo || typeof ownerInfo !== 'object' || Array.isArray(ownerInfo)) {
        throw new WrapperDirRejectError(`Refusing to reuse shared or untrusted ${label}: "${dirPath}"`);
      }

      const hasRiskyField = Object.prototype.hasOwnProperty.call(ownerInfo, 'riskyAces');
      const riskyAcesList = Array.isArray(ownerInfo.riskyAces)
        ? ownerInfo.riskyAces
        : ownerInfo.riskyAces && typeof ownerInfo.riskyAces === 'object'
          ? [ownerInfo.riskyAces]
          : null;
      const grantsUntrustedPrincipal =
        ownerInfo.nullDacl === true || !hasRiskyField || riskyAcesList === null || riskyAcesList.length > 0;

      const ownerLine = typeof ownerInfo.owner === 'string' ? ownerInfo.owner.trim().toLowerCase() : '';
      const ownerSid = typeof ownerInfo.ownerSid === 'string' ? ownerInfo.ownerSid.trim().toUpperCase() : '';
      const userSid = typeof ownerInfo.userSid === 'string' ? ownerInfo.userSid.trim().toUpperCase() : '';
      const isAdmin = ownerInfo.isAdmin === true;
      const ownerMatchesUser =
        ownerSid && userSid
          ? ownerSid === userSid
          : Boolean(ownerSid && currentUserSid && ownerSid === currentUserSid);
      const ownerIsAdminOrSystem = ownerSid
        ? ownerSid === 'S-1-5-32-544' || ownerSid === 'S-1-5-18'
        : ownerLine === 'builtin\\administrators' || ownerLine === 'nt authority\\system';
      const ownerTrusted = ownerMatchesUser || (isAdmin && ownerIsAdminOrSystem);

      if (!currentUserSid || !ownerTrusted || grantsUntrustedPrincipal) {
        throw new WrapperDirRejectError(`Refusing to reuse shared or untrusted ${label}: "${dirPath}"`);
      }
    }

    safeChmod(dirPath, 0o700);
    accepted = true;
  } finally {
    if (!accepted) {
      cleanupCreatedDir();
    }
  }
}

/**
 * Popost's `toolCommand()` splits `POPOST_*_CMD` on whitespace (`/\s+/`).
 * When any token in `argv` contains whitespace, generate a deterministic space-free wrapper
 * that `exec`s the real binary and real script path directly — preserving ESM `isMain`,
 * Python `abspath(__file__)/..`, and PEP 405 `pyvenv.cfg` discovery.
 */
export function ensureSpaceSafeCommand(
  argv: readonly string[],
  linkRoot?: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (argv.every((part) => !/\s/.test(part))) return argv.join(' ');
  const hash = createHash('sha256').update(JSON.stringify(argv)).digest('hex').slice(0, 16);

  if (platform === 'win32') {
    const localAppData = asTrimmedString(process.env.LOCALAPPDATA);
    const winUser = (asTrimmedString(process.env.USERNAME) || 'user').replace(/[^a-zA-Z0-9._-]/g, '_');
    const primaryRoot =
      linkRoot ||
      (localAppData ? join(localAppData, 'popost-wb-links') : join(tmpdir(), `popost-wb-links-${winUser}`));
    let candidateRoot = primaryRoot;
    let rootVerified = false;
    if (WIN_UNSAFE_PATH_RE.test(candidateRoot)) {
      if (!linkRoot) {
        const systemDrive = (asTrimmedString(process.env.SystemDrive) || 'C:').replace(/\\+$/, '');
        const fallbackRoot = `${systemDrive}\\popost-wb-links-${getWindowsUserHash()}`;
        let fallbackRejectReason: string | null = null;
        let fallbackErrorReason: string | null = null;
        if (!WIN_UNSAFE_PATH_RE.test(fallbackRoot)) {
          try {
            prepareSecureWin32WrapperDir(fallbackRoot, {
              label: 'fallback wrapper root',
              verifyAcl: shouldVerifyWin32WrapperAcl({ linkRoot, localAppData, isFallback: true }),
            });
            candidateRoot = fallbackRoot;
            rootVerified = true;
          } catch (err) {
            if (err instanceof WrapperDirRejectError) {
              fallbackRejectReason = err.message;
            } else {
              fallbackErrorReason = err instanceof Error ? err.message : String(err);
            }
          }
        }
        if (fallbackRejectReason) {
          throw new Error(fallbackRejectReason);
        }
        if (fallbackErrorReason) {
          throw new Error(
            `Cannot create space-free wrapper directory for POPOST_*_CMD: "${primaryRoot}" contains whitespace or cmd metacharacters, and fallback "${fallbackRoot}" failed: ${fallbackErrorReason}`,
          );
        }
      }
      if (WIN_UNSAFE_PATH_RE.test(candidateRoot)) {
        throw new Error(
          `Cannot create space-free wrapper directory for POPOST_*_CMD: "${primaryRoot}" contains whitespace or cmd metacharacters (and fallback directory was unavailable or unwritable).`,
        );
      }
    }
    if (!rootVerified) {
      prepareSecureWin32WrapperDir(candidateRoot, {
        label: !localAppData && !linkRoot ? 'Windows tmpdir wrapper root' : 'wrapper root',
        verifyAcl: shouldVerifyWin32WrapperAcl({ linkRoot, localAppData, isFallback: false }),
      });
    }
    const wrapperPath = join(candidateRoot, `cmd-${hash}.cmd`);
    if (WIN_UNSAFE_PATH_RE.test(wrapperPath)) {
      throw new Error(
        `Cannot create space-free wrapper path for POPOST_*_CMD: "${wrapperPath}" contains whitespace or cmd metacharacters`,
      );
    }
    assertSafeWinWrapperArgs([wrapperPath]);
    const script = formatWindowsCmdWrapper(argv);
    let reuseExisting = false;
    try {
      const st = lstatSync(wrapperPath);
      if (!st.isSymbolicLink() && st.isFile() && readFileSync(wrapperPath, 'utf8') === script) {
        reuseExisting = true;
      }
    } catch {
      // Missing or unreadable — write fresh atomically
    }
    if (!reuseExisting) {
      atomicWriteFsync(wrapperPath, script, 0o700);
    }
    return `cmd.exe /d /c ${wrapperPath}`;
  }

  const uidPart = typeof process.getuid === 'function' ? String(process.getuid()) : 'user';
  let candidateRoot = linkRoot || join(tmpdir(), `popost-wb-links-${uidPart}`);
  if (/\s/.test(candidateRoot) && !linkRoot) {
    candidateRoot = join('/tmp', `popost-wb-links-${uidPart}`);
  }
  if (/\s/.test(candidateRoot)) {
    throw new Error(`Cannot create space-free wrapper directory for POPOST_*_CMD: "${candidateRoot}" contains whitespace`);
  }
  ensurePrivatePosixDir(candidateRoot);

  const wrapperPath = join(candidateRoot, `cmd-${hash}.sh`);
  const script = `#!/bin/sh\nexec ${argv.map(posixQuote).join(' ')} "$@"\n`;

  let reuseExisting = false;
  try {
    const st = lstatSync(wrapperPath);
    const expectedUid = typeof process.getuid === 'function' ? process.getuid() : null;
    if (!st.isSymbolicLink() && st.isFile() && (expectedUid === null || st.uid === expectedUid)) {
      if (readFileSync(wrapperPath, 'utf8') === script) {
        chmodSync(wrapperPath, 0o700);
        reuseExisting = true;
      }
    }
  } catch {
    // Missing or unreadable — write fresh atomically
  }

  if (!reuseExisting) {
    atomicWriteFsync(wrapperPath, script, 0o700);
  }
  return wrapperPath;
}

const TOOLS_CACHE_TTL_MS = 60_000;
const TOOLS_CACHE_MAX_ENTRIES = 32;
const toolsCache = new Map<string, { expiresAt: number; value: ResolvedToolPaths }>();

export function clearDetectToolsCache(): void {
  toolsCache.clear();
  lamaDigestCache.clear();
}

function findVenvPython(home: string, toolDir: string, platform: NodeJS.Platform = process.platform): string | null {
  const candidates =
    platform === 'win32'
      ? [
          join(home, '.local/share', toolDir, 'venv/Scripts/python.exe'),
          join(home, '.local/share', toolDir, 'venv/bin/python'),
        ]
      : [join(home, '.local/share', toolDir, 'venv/bin/python')];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

const PLAYWRIGHT_CHROME_TAILS = [
  ['chrome-linux', 'chrome'],
  ['chrome-linux64', 'chrome'],
  ['chrome-headless-shell-linux64', 'chrome-headless-shell'],
  ['chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'],
  ['chrome-mac-arm64', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'],
  ['chrome-headless-shell-mac-arm64', 'chrome-headless-shell'],
  ['chrome-win', 'chrome.exe'],
  ['chrome-win64', 'chrome.exe'],
] as const;

const SYSTEM_BROWSERS = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/local/bin/chromium',
  '/snap/bin/chromium',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
] as const;

/**
 * Lightweight zero-dependency Chromium availability probe aligned with skills/popost/src/render/browser.ts.
 * When POPOST_CHROME or PLAYWRIGHT_CHROMIUM is explicitly set, only that path is checked (no system fallback).
 */
export const LAMA_MODEL_SIZE = 208044816;
export const LAMA_MODEL_SHA256 = '1faef5301d78db7dda502fe59966957ec4b79dd64e16f03ed96913c7a4eb68d6';
const LAMA_DIGEST_CACHE_MAX_ENTRIES = 16;
const LAMA_HASH_CHUNK_BYTES = 1024 * 1024;
const lamaDigestCache = new Map<string, { mtimeMs: number; size: number; sha256: string }>();

/**
 * Verifies local LaMa ONNX weights by exact size and SHA-256 (matching tools/neural_plate.py),
 * caching computed digests by (mtimeMs, size) to avoid re-hashing 208MB on every probe.
 */
export function verifyLamaModel(
  candidate: string,
  options?: {
    expectedSize?: number;
    expectedSha256?: string;
    cache?: Map<string, { mtimeMs: number; size: number; sha256: string }>;
  },
): string | null {
  const expectedSize = options?.expectedSize ?? LAMA_MODEL_SIZE;
  const expectedSha256 = options?.expectedSha256 ?? LAMA_MODEL_SHA256;
  const cache = options?.cache ?? lamaDigestCache;
  const cacheKey = resolve(candidate);

  let st;
  try {
    st = statSync(candidate);
  } catch {
    return null;
  }
  if (!st.isFile() || st.size !== expectedSize) {
    return null;
  }

  const cached = cache.get(cacheKey);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    cache.delete(cacheKey);
    cache.set(cacheKey, cached);
    return cached.sha256 === expectedSha256 ? candidate : null;
  }

  let fd: number | null = null;
  try {
    fd = openSync(candidate, 'r');
    const fst = fstatSync(fd);
    if (!fst.isFile() || fst.size !== expectedSize) {
      return null;
    }
    const hash = createHash('sha256');
    const buf = Buffer.allocUnsafe(LAMA_HASH_CHUNK_BYTES);
    let totalBytes = 0;
    while (true) {
      const bytesRead = readSync(fd, buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      totalBytes += bytesRead;
      if (totalBytes > expectedSize) return null;
      hash.update(buf.subarray(0, bytesRead));
    }
    if (totalBytes !== expectedSize) {
      return null;
    }
    const sha256 = hash.digest('hex');
    if (cache.has(cacheKey)) {
      cache.delete(cacheKey);
    } else if (cache.size >= LAMA_DIGEST_CACHE_MAX_ENTRIES) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey !== undefined) cache.delete(oldestKey);
    }
    cache.set(cacheKey, { mtimeMs: fst.mtimeMs, size: fst.size, sha256 });
    return sha256 === expectedSha256 ? candidate : null;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

export function detectChrome(
  env: NodeJS.ProcessEnv,
  home: string,
  systemBrowsers: readonly string[] = SYSTEM_BROWSERS,
): boolean {
  const explicit = asTrimmedString(env.POPOST_CHROME) || asTrimmedString(env.PLAYWRIGHT_CHROMIUM);
  if (explicit) {
    return existsSync(explicit);
  }
  for (const candidate of systemBrowsers) {
    if (existsSync(candidate)) return true;
  }
  const localAppData = asTrimmedString(env.LOCALAPPDATA);
  const roots = [
    join(home, '.cache', 'ms-playwright'),
    join(home, 'Library', 'Caches', 'ms-playwright'),
    join(home, 'AppData', 'Local', 'ms-playwright'),
    ...(localAppData ? [join(localAppData, 'ms-playwright')] : []),
  ];
  for (const root of new Set(roots)) {
    if (!existsSync(root)) continue;
    let entries: string[];
    try {
      entries = readdirSync(root).filter((d) => /^chromium/.test(d)).sort().reverse();
    } catch {
      continue;
    }
    for (const dir of entries) {
      for (const tail of PLAYWRIGHT_CHROME_TAILS) {
        if (existsSync(join(root, dir, ...tail))) return true;
      }
    }
  }
  return false;
}

export function detectTools(
  repoRoot: string,
  env: NodeJS.ProcessEnv = process.env,
  options?: { bypassCache?: boolean; ttlMs?: number },
): ResolvedToolPaths {
  const cacheKey = JSON.stringify([
    repoRoot,
    env.HOME ?? '',
    env.LOCALAPPDATA ?? '',
    env.POPOST_ASR_CMD ?? '',
    env.POPOST_OCR_CMD ?? '',
    env.POPOST_VISION_PYTHON ?? '',
    env.POPOST_VISION_MODEL ?? '',
    env.POPOST_AUDIO_PYTHON ?? '',
    env.POPOST_AUDIO_SEP_CMD ?? '',
    env.CONDA_PREFIX ?? '',
    env.HF_HOME ?? '',
    env.HF_HUB_CACHE ?? '',
    env.POPOST_FFMPEG ?? '',
    env.POPOST_CHROME ?? '',
    env.PLAYWRIGHT_CHROMIUM ?? '',
    env.PATH ?? '',
  ]);
  const now = Date.now();
  if (!options?.bypassCache) {
    const cached = toolsCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return { ...cached.value };
    }
  }

  const cliPath = join(repoRoot, 'skills/popost/dist/cli.js');
  const genAdapterPath = join(repoRoot, 'skills/popost/tools/video/gen-openai-compatible/gen.mjs');
  const ttsAdapterPath = join(repoRoot, 'skills/popost/tools/video/tts-openai-compatible/tts.mjs');

  const home = asTrimmedString(env.HOME) || homedir();
  const localPath = (path: string) => /^~([\\/]|$)/.test(path) ? resolve(home, path.slice(2)) : resolve(path);
  const defaultAsrPy = findVenvPython(home, 'popost-asr');
  const defaultAsrScript = join(repoRoot, 'skills/popost/tools/video/asr-faster-whisper/asr.py');
  const asrCmd =
    asTrimmedString(env.POPOST_ASR_CMD) ||
    (defaultAsrPy && existsSync(defaultAsrScript)
      ? ensureSpaceSafeCommand([defaultAsrPy, '-I', defaultAsrScript])
      : null);

  const defaultOcrPy = findVenvPython(home, 'popost-ocr');
  const defaultOcrScript = join(repoRoot, 'skills/popost/tools/video/ocr-rapidocr/ocr.py');
  const ocrCmd =
    asTrimmedString(env.POPOST_OCR_CMD) ||
    (defaultOcrPy && existsSync(defaultOcrScript)
      ? ensureSpaceSafeCommand([defaultOcrPy, '-I', defaultOcrScript])
      : null);

  const ffmpegBin = asTrimmedString(env.POPOST_FFMPEG) || 'ffmpeg';
  const model = asTrimmedString(env.POPOST_VISION_MODEL) || '';
  const cache = asTrimmedString(env.HF_HUB_CACHE) || join(asTrimmedString(env.HF_HOME) || join(home, '.cache/huggingface'), 'hub');
  const cached = existsSync(join(cache, 'models--sentence-transformers--clip-ViT-B-32/refs/main'));
  const conda = join(asTrimmedString(env.CONDA_PREFIX) || join(home, 'miniconda3'), process.platform === 'win32' ? 'python.exe' : 'bin/python');
  const python = asTrimmedString(env.POPOST_VISION_PYTHON) || findVenvPython(home, 'popost-vision') ||
    ((model || cached) && existsSync(conda) ? conda : null);
  const ffmpegAvailable = detectCommand(ffmpegBin, ['-version']);
  const chromeAvailable = detectChrome(env, home);

  const audioPythonRaw = asTrimmedString(env.POPOST_AUDIO_PYTHON) || findVenvPython(home, 'popost-audio');
  const audioPython = audioPythonRaw && /[\\/]/.test(audioPythonRaw) ? localPath(audioPythonRaw) : (audioPythonRaw || null);
  const audioSepCmd = asTrimmedString(env.POPOST_AUDIO_SEP_CMD) || null;
  const lamaCandidate = join(home, '.cache/popost/lama_fp32.onnx');
  const lamaModelPath = verifyLamaModel(lamaCandidate);

  const value: ResolvedToolPaths = {
    repoRoot,
    cliPath,
    genAdapterPath,
    ttsAdapterPath,
    asrCmd,
    ocrCmd,
    ...(python ? { vision: {
      python: /[\\/]/.test(python) ? localPath(python) : python,
      model: model ? localPath(model) : '',
    } } : {}),
    audioPython,
    audioSepCmd,
    lamaModelPath,
    ffmpegBin,
    ffmpegAvailable,
    chromeAvailable,
  };

  if (toolsCache.size >= TOOLS_CACHE_MAX_ENTRIES) {
    for (const [k, entry] of toolsCache.entries()) {
      if (entry.expiresAt <= now) toolsCache.delete(k);
    }
    if (toolsCache.size >= TOOLS_CACHE_MAX_ENTRIES) {
      const oldestKey = toolsCache.keys().next().value;
      if (oldestKey !== undefined) toolsCache.delete(oldestKey);
    }
  }
  const ttlMs = options?.ttlMs ?? TOOLS_CACHE_TTL_MS;
  if (ttlMs > 0) {
    toolsCache.set(cacheKey, { expiresAt: now + ttlMs, value });
  }
  return { ...value };
}

function validateDefaultsPatch(raw: unknown): Partial<JobModels> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new ConfigValidationError('defaults must be a plain object');
  }
  const obj = raw as Record<string, unknown>;
  const out: Partial<JobModels> = {};

  for (const field of ['llm', 'image', 'video', 'tts'] as const) {
    if (obj[field] !== undefined) {
      if (typeof obj[field] !== 'string') {
        throw new ConfigValidationError(`defaults.${field} must be a string`);
      }
      out[field] = obj[field].trim();
    }
  }

  if (obj.videoResolution !== undefined) {
    if (obj.videoResolution !== '480P' && obj.videoResolution !== '720P' && obj.videoResolution !== '1080P') {
      throw new ConfigValidationError('defaults.videoResolution must be one of 480P, 720P, 1080P');
    }
    out.videoResolution = obj.videoResolution;
  }

  return out;
}

const CURRENCY_CODE_RE = /^[A-Z][A-Z0-9_]{1,15}$/;

function validateBudgetPatch(
  raw: unknown,
  current?: BudgetLimits,
): BudgetLimits | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new ConfigValidationError('budget must be a plain object');
  }
  const obj = raw as Record<string, unknown>;
  const out: BudgetLimits = {};
  if (current?.maxBillableUnitsPerJob !== undefined) out.maxBillableUnitsPerJob = current.maxBillableUnitsPerJob;
  if (current?.maxDailyBillableUnits !== undefined) out.maxDailyBillableUnits = current.maxDailyBillableUnits;
  if (current?.maxDailyAmountByCurrency && Object.keys(current.maxDailyAmountByCurrency).length > 0) {
    out.maxDailyAmountByCurrency = { ...current.maxDailyAmountByCurrency };
  }

  for (const field of ['maxBillableUnitsPerJob', 'maxDailyBillableUnits'] as const) {
    if (!Object.hasOwn(obj, field)) continue;
    const val = obj[field];
    if (val === null) {
      delete out[field];
      continue;
    }
    if (typeof val !== 'number' || !Number.isInteger(val) || val < 0) {
      throw new ConfigValidationError(`budget.${field} must be a non-negative integer or null`);
    }
    out[field] = val;
  }

  if (Object.hasOwn(obj, 'maxDailyAmountByCurrency')) {
    const rawMap = obj.maxDailyAmountByCurrency;
    if (rawMap === null) {
      delete out.maxDailyAmountByCurrency;
    } else {
      if (typeof rawMap !== 'object' || Array.isArray(rawMap)) {
        throw new ConfigValidationError('budget.maxDailyAmountByCurrency must be a plain object or null');
      }
      const nextMap: Record<string, number> = { ...(out.maxDailyAmountByCurrency ?? {}) };
      for (const [rawKey, val] of Object.entries(rawMap as Record<string, unknown>)) {
        const key = rawKey.trim().toUpperCase();
        if (!CURRENCY_CODE_RE.test(key)) {
          throw new ConfigValidationError(`Invalid currency code in budget.maxDailyAmountByCurrency: ${rawKey}`);
        }
        if (val === null) {
          delete nextMap[key];
          continue;
        }
        if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) {
          throw new ConfigValidationError(`budget.maxDailyAmountByCurrency.${key} must be a non-negative finite number or null`);
        }
        nextMap[key] = val;
      }
      if (Object.keys(nextMap).length > 0) {
        out.maxDailyAmountByCurrency = nextMap;
      } else {
        delete out.maxDailyAmountByCurrency;
      }
    }
  }

  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeStoredBudget(raw: unknown): BudgetLimits | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const out: BudgetLimits = {};
  if (typeof obj.maxBillableUnitsPerJob === 'number' && Number.isInteger(obj.maxBillableUnitsPerJob) && obj.maxBillableUnitsPerJob >= 0) {
    out.maxBillableUnitsPerJob = obj.maxBillableUnitsPerJob;
  }
  if (typeof obj.maxDailyBillableUnits === 'number' && Number.isInteger(obj.maxDailyBillableUnits) && obj.maxDailyBillableUnits >= 0) {
    out.maxDailyBillableUnits = obj.maxDailyBillableUnits;
  }
  if (obj.maxDailyAmountByCurrency && typeof obj.maxDailyAmountByCurrency === 'object' && !Array.isArray(obj.maxDailyAmountByCurrency)) {
    const cleanMap: Record<string, number> = {};
    for (const [rawKey, val] of Object.entries(obj.maxDailyAmountByCurrency as Record<string, unknown>)) {
      const key = rawKey.trim().toUpperCase();
      if (CURRENCY_CODE_RE.test(key) && typeof val === 'number' && Number.isFinite(val) && val >= 0) {
        cleanMap[key] = val;
      }
    }
    if (Object.keys(cleanMap).length > 0) {
      out.maxDailyAmountByCurrency = cleanMap;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeStoredConfig(raw: unknown): StoredWorkbenchConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const obj = raw as Record<string, unknown>;
  const out: StoredWorkbenchConfig = {};

  if (typeof obj.baseUrl === 'string') {
    out.baseUrl = obj.baseUrl.trim();
  } else if (obj.baseUrl !== undefined) {
    out.baseUrl = '';
  }
  if (typeof obj.apiKey === 'string') {
    out.apiKey = obj.apiKey.trim();
  } else if (obj.apiKey !== undefined) {
    out.apiKey = '';
  }
  if (obj.defaults && typeof obj.defaults === 'object' && !Array.isArray(obj.defaults)) {
    const rawDefaults = obj.defaults as Record<string, unknown>;
    const defaults: Partial<JobModels> = {};
    for (const field of ['llm', 'image', 'video', 'tts'] as const) {
      if (typeof rawDefaults[field] === 'string') {
        defaults[field] = rawDefaults[field].trim();
      }
    }
    const res = asTrimmedString(rawDefaults.videoResolution);
    if (res === '480P' || res === '720P' || res === '1080P') {
      defaults.videoResolution = res;
    }
    if (Object.keys(defaults).length > 0) {
      out.defaults = defaults;
    }
  }
  const budget = sanitizeStoredBudget(obj.budget);
  if (budget) {
    out.budget = budget;
  }
  return out;
}

export class ConfigStore {
  readonly workbenchHome: string;
  readonly configPath: string;
  readonly dbPath: string;
  readonly jobsDir: string;
  private readonly repoRoot: string;
  private readonly env: NodeJS.ProcessEnv;

  constructor(options: { workbenchHome?: string; repoRoot?: string; env?: NodeJS.ProcessEnv } = {}) {
    this.env = options.env ?? process.env;
    const home = asTrimmedString(this.env.HOME) || homedir();
    this.workbenchHome = options.workbenchHome || asTrimmedString(this.env.POPOST_WORKBENCH_HOME) || join(home, '.popost/workbench');
    this.configPath = join(this.workbenchHome, 'config.json');
    this.dbPath = join(this.workbenchHome, 'workbench.db');
    this.jobsDir = join(this.workbenchHome, 'jobs');
    this.repoRoot = options.repoRoot || resolveRepoRoot();
    mkdirSync(this.workbenchHome, { recursive: true, mode: 0o700 });
    mkdirSync(this.jobsDir, { recursive: true, mode: 0o700 });
    safeChmod(this.workbenchHome, 0o700);
    safeChmod(this.jobsDir, 0o700);
  }

  private readStoredState(): { config: StoredWorkbenchConfig; corrupt: boolean } {
    if (!existsSync(this.configPath)) return { config: {}, corrupt: false };
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.configPath, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        console.warn(`[workbench] Config file "${this.configPath}" is not a JSON object; ignoring env credentials fallback.`);
        return { config: { baseUrl: '', apiKey: '' }, corrupt: true };
      }
      return { config: sanitizeStoredConfig(parsed), corrupt: false };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[workbench] Failed to parse config file "${this.configPath}" (${msg}); ignoring env credentials fallback.`);
      return { config: { baseUrl: '', apiKey: '' }, corrupt: true };
    }
  }

  private resolveCredentialsFromState(stored: StoredWorkbenchConfig): { baseUrl: string; apiKey: string } {
    const storedBaseUrl = asTrimmedString(stored.baseUrl);
    const envBaseUrl = asTrimmedString(this.env.MAAS_BASE_URL) ?? '';
    const baseUrl = normalizeEnvBaseUrl(storedBaseUrl !== undefined ? storedBaseUrl : envBaseUrl);

    const storedApiKey = asTrimmedString(stored.apiKey);
    const envApiKey = asTrimmedString(this.env.MAAS_API_KEY) ?? '';
    const apiKey = storedApiKey !== undefined ? storedApiKey : envApiKey;
    return { baseUrl, apiKey };
  }

  private resolveFromState(stored: StoredWorkbenchConfig): ResolvedWorkbenchConfig {
    const { baseUrl, apiKey } = this.resolveCredentialsFromState(stored);
    const rawDefaults = stored.defaults ?? {};
    const storedRes = asTrimmedString(rawDefaults.videoResolution);
    const resRaw = storedRes || asTrimmedString(this.env.MAAS_VIDEO_RESOLUTION) || '480P';
    const videoResolution: JobModels['videoResolution'] =
      resRaw === '720P' || resRaw === '1080P' ? resRaw : '480P';

    const storedLlm = asTrimmedString(rawDefaults.llm);
    const storedImage = asTrimmedString(rawDefaults.image);
    const storedVideo = asTrimmedString(rawDefaults.video);
    const storedTts = asTrimmedString(rawDefaults.tts);

    const defaults: JobModels = {
      llm: storedLlm !== undefined ? storedLlm : asTrimmedString(this.env.POPOST_LLM_MODEL) || '',
      image: storedImage !== undefined ? storedImage : asTrimmedString(this.env.MAAS_IMAGE_MODEL) || '',
      video: storedVideo !== undefined ? storedVideo : asTrimmedString(this.env.MAAS_VIDEO_MODEL) || '',
      videoResolution,
      tts: storedTts !== undefined ? storedTts : asTrimmedString(this.env.MAAS_TTS_MODEL) || '',
    };

    const resolveEnvNonNegInt = (rawVal: string | undefined): number | undefined => {
      if (!rawVal || !rawVal.trim()) return undefined;
      const n = Number(rawVal.trim());
      return Number.isInteger(n) && n >= 0 ? n : undefined;
    };
    const budget: BudgetLimits = {};
    const jobUnitCap =
      stored.budget?.maxBillableUnitsPerJob !== undefined
        ? stored.budget.maxBillableUnitsPerJob
        : resolveEnvNonNegInt(this.env.WORKBENCH_MAX_JOB_UNITS);
    if (jobUnitCap !== undefined) budget.maxBillableUnitsPerJob = jobUnitCap;
    const dailyUnitCap =
      stored.budget?.maxDailyBillableUnits !== undefined
        ? stored.budget.maxDailyBillableUnits
        : resolveEnvNonNegInt(this.env.WORKBENCH_MAX_DAILY_UNITS);
    if (dailyUnitCap !== undefined) budget.maxDailyBillableUnits = dailyUnitCap;
    const mergedDailyAmounts: Record<string, number> = {};
    if (this.env.WORKBENCH_MAX_DAILY_AMOUNT?.trim()) {
      try {
        const parsedEnvAmounts = sanitizeStoredBudget({ maxDailyAmountByCurrency: JSON.parse(this.env.WORKBENCH_MAX_DAILY_AMOUNT) });
        if (parsedEnvAmounts?.maxDailyAmountByCurrency) {
          Object.assign(mergedDailyAmounts, parsedEnvAmounts.maxDailyAmountByCurrency);
        }
      } catch {
        console.warn('[workbench] Ignoring invalid WORKBENCH_MAX_DAILY_AMOUNT JSON.');
      }
    }
    if (stored.budget?.maxDailyAmountByCurrency) {
      Object.assign(mergedDailyAmounts, stored.budget.maxDailyAmountByCurrency);
    }
    if (Object.keys(mergedDailyAmounts).length > 0) {
      budget.maxDailyAmountByCurrency = mergedDailyAmounts;
    }

    return {
      baseUrl,
      apiKey,
      defaults,
      ...(Object.keys(budget).length > 0 ? { budget } : {}),
      workbenchHome: this.workbenchHome,
      configPath: this.configPath,
      dbPath: this.dbPath,
      jobsDir: this.jobsDir,
      tools: detectTools(this.repoRoot, this.env),
    };
  }

  private toPublic(resolved: ResolvedWorkbenchConfig): WorkbenchPublicConfig {
    return {
      baseUrl: resolved.baseUrl,
      hasApiKey: resolved.apiKey.length > 0,
      maskedApiKey: maskSecret(resolved.apiKey),
      defaults: resolved.defaults,
      ...(resolved.budget ? { budget: resolved.budget } : {}),
      tools: {
        cliBuilt: existsSync(resolved.tools.cliPath),
        ffmpeg: resolved.tools.ffmpegAvailable,
        chrome: Boolean(resolved.tools.chromeAvailable),
        asr: Boolean(resolved.tools.asrCmd),
        ocr: Boolean(resolved.tools.ocrCmd),
        vision: Boolean(resolved.tools.vision),
        audioSep: Boolean(resolved.tools.audioSepCmd || resolved.tools.audioPython),
        lama: Boolean(resolved.tools.lamaModelPath),
        genAdapter: existsSync(resolved.tools.genAdapterPath),
        ttsAdapter: existsSync(resolved.tools.ttsAdapterPath),
      },
    };
  }

  getApiKeyForRedaction(): string {
    const { config: stored } = this.readStoredState();
    return this.resolveCredentialsFromState(stored).apiKey;
  }

  getEnv(): NodeJS.ProcessEnv {
    return { ...this.env };
  }

  getResolved(): ResolvedWorkbenchConfig {
    const { config: stored } = this.readStoredState();
    return this.resolveFromState(stored);
  }

  getPublic(): WorkbenchPublicConfig {
    return this.toPublic(this.getResolved());
  }

  update(patch: ConfigUpdatePatch): ConfigUpdateResult {
    if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) {
      throw new ConfigValidationError('Config payload must be a JSON object');
    }
    const raw = patch as Record<string, unknown>;
    if (raw.baseUrl !== undefined && typeof raw.baseUrl !== 'string') {
      throw new ConfigValidationError('baseUrl must be a string');
    }
    if (raw.apiKey !== undefined && typeof raw.apiKey !== 'string') {
      throw new ConfigValidationError('apiKey must be a string');
    }
    if (raw.clearApiKey !== undefined && typeof raw.clearApiKey !== 'boolean') {
      throw new ConfigValidationError('clearApiKey must be a boolean');
    }
    const validatedDefaults = raw.defaults !== undefined ? validateDefaultsPatch(raw.defaults) : undefined;

    const state = this.readStoredState();
    if (state.corrupt) {
      throw new ConfigValidationError(
        `Existing config file "${this.configPath}" is corrupted or unreadable; fix or remove it before updating.`,
      );
    }
    const current = state.config;
    const validatedBudget =
      raw.budget !== undefined ? validateBudgetPatch(raw.budget, current.budget) : current.budget;
    const prevCreds = this.resolveCredentialsFromState(current);
    const next: StoredWorkbenchConfig = {
      ...current,
      defaults: { ...current.defaults, ...validatedDefaults },
    };
    if (validatedBudget && Object.keys(validatedBudget).length > 0) {
      next.budget = validatedBudget;
    } else {
      delete next.budget;
    }

    let nextBaseUrl = prevCreds.baseUrl;
    if (raw.baseUrl !== undefined) {
      nextBaseUrl = raw.baseUrl.trim() ? normalizeHttpUrl(raw.baseUrl) : '';
      next.baseUrl = nextBaseUrl;
    }

    const prevOrigin = tryGetOrigin(prevCreds.baseUrl);
    const nextOrigin = tryGetOrigin(nextBaseUrl);
    const originChanged = Boolean(prevOrigin && prevOrigin !== nextOrigin);
    const envKeyReboundToNewOrigin =
      prevOrigin === null &&
      nextOrigin !== null &&
      current.apiKey === undefined &&
      Boolean(asTrimmedString(this.env.MAAS_API_KEY));
    const trimmedNewKey = typeof raw.apiKey === 'string' ? raw.apiKey.trim() : '';

    let apiKeyCleared = false;
    if (raw.clearApiKey === true) {
      next.apiKey = '';
      apiKeyCleared = true;
    } else if (trimmedNewKey) {
      next.apiKey = trimmedNewKey;
    } else if (originChanged || envKeyReboundToNewOrigin) {
      next.apiKey = '';
      apiKeyCleared = prevCreds.apiKey.length > 0;
    }

    mkdirSync(dirname(this.configPath), { recursive: true, mode: 0o700 });
    safeChmod(dirname(this.configPath), 0o700);
    atomicWriteFsync(this.configPath, JSON.stringify(next, null, 2), 0o600);

    const pub = this.toPublic(this.resolveFromState(next));
    return apiKeyCleared ? { ...pub, apiKeyCleared: true } : pub;
  }
}
