/**
 * What the update mechanism remembers, in `<popost home>/update/` (the popost home is the directory of the stored key,
 * credentials.ts; a host without one remembers nothing and never checks):
 *
 * - `check.json`: the latest published version and when it was learnt (asked once a day; a failed request is tried
 *   again after an hour).
 * - `attempt.json`: the last automatic update: its target, when it started, how it ended, whether that was reported.
 * - `settings.json`: `{"auto": false}` after `popost update --auto off`.
 * - `npm-root.json`: where npm keeps global packages, when npm had to be asked (update/install-kind.ts).
 * - `update.lock`: held by the one process that is updating. `update.log`: what the background update printed.
 * - `running/<pid>.json`: one file per popost process that is running, so an update never starts under another one.
 *
 * Every file is small JSON written through a temporary file and a rename. Reads never throw: a missing or damaged file
 * is the same as no file, and a write that fails (a read-only home) is ignored, since no command may fail over this.
 */
import { credentialsDir } from '../credentials';
import type { Runtime } from '../runtime';

export const UPDATE_DIR = 'update';
export const HOUR_MS = 3_600_000;
export const DAY_MS = 24 * HOUR_MS;
/** A lock or a started attempt older than this belongs to a process that died. */
export const STALE_MS = 30 * 60_000;

export interface CheckState {
  /** The version the registry's `latest` tag named. */
  readonly latest?: string;
  /** The registry marks `latest` as deprecated: it is announced, and never installed automatically. */
  readonly deprecated?: boolean;
  /** ISO time of the last answer. */
  readonly checkedAt?: string;
  /** ISO time of the last request, answered or not: a failed one is retried after an hour, not on every command. */
  readonly triedAt?: string;
  /** Whether the registry has the version that was running (`false`: a build that was never published is left alone). */
  readonly running?: { readonly version: string; readonly published: boolean };
  /** The notice last shown, so one version is announced once a day and not by every command. */
  readonly noticed?: { readonly version: string; readonly at: string };
}

export type AttemptStatus = 'started' | 'ok' | 'skill-failed' | 'failed';

export interface AttemptState {
  /** The version the update was to install. */
  readonly version: string;
  /** The version that started it. */
  readonly from: string;
  readonly startedAt: string;
  readonly finishedAt?: string;
  /** `skill-failed`: the command line was updated, the agents' Skill copies were not. */
  readonly status: AttemptStatus;
  readonly reason?: string;
  /** The outcome was told to the user once. */
  readonly reported?: boolean;
}

export interface SettingsState {
  readonly auto?: boolean;
}

export interface LockState {
  readonly pid: number;
  readonly at: string;
  readonly token?: string;
  readonly mode?: 'background' | 'foreground';
  readonly version?: string;
}

export interface UpdatePaths {
  readonly dir: string;
  readonly check: string;
  readonly attempt: string;
  readonly settings: string;
  readonly lock: string;
  readonly log: string;
  readonly running: string;
}

/** `undefined` when this host has no persistent popost home. */
export const updatePaths = (rt: Runtime): UpdatePaths | undefined => {
  const home = credentialsDir(rt);
  if (home === undefined) return undefined;
  const dir = rt.path.join(home, UPDATE_DIR);
  const at = (name: string) => rt.path.join(dir, name);
  return { dir, check: at('check.json'), attempt: at('attempt.json'), settings: at('settings.json'), lock: at('update.lock'), log: at('update.log'), running: at('running') };
};

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

export const readState = async <T extends object>(rt: Runtime, file: string): Promise<T | null> => {
  try {
    if (!(await rt.fs.stat(file))) return null;
    const data: unknown = JSON.parse(await rt.fs.readText(file));
    return isObject(data) ? (data as T) : null;
  } catch {
    return null;
  }
};

/** True when the file was written. */
export const writeState = async (rt: Runtime, file: string, value: object): Promise<boolean> => {
  const tmp = `${file}.${rt.randomUUID().slice(0, 8)}.tmp`;
  try {
    await rt.fs.writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`);
    await rt.fs.rename(tmp, file);
    return true;
  } catch {
    await rt.fs.rm(tmp).catch(() => undefined);
    return false;
  }
};

export const removeState = async (rt: Runtime, file: string): Promise<void> => {
  await rt.fs.rm(file).catch(() => undefined);
};

/** Milliseconds since an ISO time; infinite when there is none or it cannot be read (so "long ago"). */
export const since = (rt: Runtime, iso: string | undefined): number => {
  const then = iso ? Date.parse(iso) : Number.NaN;
  return Number.isNaN(then) ? Number.POSITIVE_INFINITY : rt.now().getTime() - then;
};

/** An environment switch that is on: set to anything but nothing, `0`, `false`, `no` or `off`. */
export const switchedOn = (value: string | undefined): boolean => !['', '0', 'false', 'no', 'off'].includes((value ?? '').trim().toLowerCase());

const MAX_LOCK_ATTEMPTS = 8;
const heldTokens = new WeakMap<object, Map<string, string>>();
const activeReclaims = new Set<string>();

const getHeldToken = (install: object, lockFile: string): string | undefined => heldTokens.get(install)?.get(lockFile);

const setHeldToken = (install: object, lockFile: string, token: string): void => {
  let map = heldTokens.get(install);
  if (!map) {
    map = new Map<string, string>();
    heldTokens.set(install, map);
  }
  map.set(lockFile, token);
};

const clearHeldToken = (install: object, lockFile: string, token?: string): void => {
  const map = heldTokens.get(install);
  if (!map) return;
  if (token === undefined || map.get(lockFile) === token) map.delete(lockFile);
};

const wait = (rt: Runtime, ms: number): Promise<void> =>
  rt.sleep ? rt.sleep(ms) : new Promise((resolve) => setTimeout(resolve, ms));

const reclaimPathOf = (paths: UpdatePaths): string => `${paths.lock}.reclaim`;

const isLockLive = (rt: Runtime, held: LockState | null): boolean =>
  held !== null && typeof held.pid === 'number' && rt.install?.isAlive(held.pid) === true && since(rt, held.at) < STALE_MS;

const matchesToken = async (rt: Runtime, file: string, pid: number, token: string): Promise<boolean> => {
  const held = await readState<LockState>(rt, file);
  return held !== null && held.pid === pid && held.token === token;
};

const releaseIfMatches = async (rt: Runtime, file: string, pid: number, token: string): Promise<void> => {
  if (await matchesToken(rt, file, pid, token)) await removeState(rt, file);
};

const textOf = async (rt: Runtime, file: string): Promise<string | null> => rt.fs.readText(file).catch(() => null);

const parseLockState = (text: string): LockState | null => {
  try {
    const data: unknown = JSON.parse(text);
    return isObject(data) ? (data as unknown as LockState) : null;
  } catch {
    return null;
  }
};

/**
 * Moves a stale lock file aside under a unique name, verifies its content still matches what was judged stale,
 * and restores it only if another live process replaced it in between. Returns true only when the stale file was removed.
 */
const removeIfUnchanged = async (rt: Runtime, file: string, expected: string): Promise<boolean> => {
  const install = rt.install;
  if (!install) return false;
  const moved = `${file}.stale-${rt.randomUUID().slice(0, 8)}`;
  const renamed = await rt.fs.rename(file, moved).then(() => true, () => false);
  if (!renamed) return false;
  try {
    const taken = await textOf(rt, moved);
    if (taken === expected) return true;
    if (taken !== null && isLockLive(rt, parseLockState(taken))) {
      // Another live process replaced `file` before rename ran; restore it without overwriting anything newer.
      let restored = false;
      for (let retry = 0; retry < 5; retry += 1) {
        if (await install.createExclusive(file, taken).catch(() => false)) {
          restored = true;
          break;
        }
        if ((await textOf(rt, file)) === taken) {
          restored = true;
          break;
        }
        await wait(rt, 5 * (retry + 1));
      }
      if (!restored && (await textOf(rt, file)) === null) {
        await install.createExclusive(file, taken).catch(() => false);
      }
    }
    return false;
  } finally {
    await removeState(rt, moved);
  }
};

/**
 * The update lock: one process updates at a time. Taken by creating the file exclusively with a unique owner token,
 * serialized through the sibling `.reclaim` mutex so contenders cannot race an uncoordinated fast-path lock creation
 * against stale-lock reclamation (which previously could restore an abandoned token) or both claim ownership.
 */
export const takeLock = async (
  rt: Runtime,
  paths: UpdatePaths,
  meta?: { readonly mode?: 'background' | 'foreground'; readonly version?: string },
): Promise<boolean> => {
  const install = rt.install;
  if (!install) return false;
  const token = rt.randomUUID();
  const mine = JSON.stringify({
    pid: install.pid,
    at: rt.now().toISOString(),
    token,
    ...(meta?.mode !== undefined ? { mode: meta.mode } : {}),
    ...(meta?.version !== undefined ? { version: meta.version } : {}),
  } satisfies LockState);
  const reclaimPath = reclaimPathOf(paths);
  const alreadyMine = getHeldToken(install, paths.lock);
  const isAlreadyMineLive = async (): Promise<boolean> => {
    if (alreadyMine === undefined) return false;
    const held = await readState<LockState>(rt, paths.lock);
    return held !== null && held.pid === install.pid && held.token === alreadyMine && since(rt, held.at) < STALE_MS;
  };
  try {
    for (let attempt = 0; attempt < MAX_LOCK_ATTEMPTS; attempt += 1) {
      if (await isAlreadyMineLive()) return false;
      if (await lockHolder(rt, paths)) return false;

      const reclaimToken = rt.randomUUID();
      const reclaimMine = JSON.stringify({ pid: install.pid, at: rt.now().toISOString(), token: reclaimToken } satisfies LockState);
      activeReclaims.add(reclaimToken);
      let gotReclaim = false;
      try {
        gotReclaim = await install.createExclusive(reclaimPath, reclaimMine);
        if (!gotReclaim) {
          activeReclaims.delete(reclaimToken);
          const reclaimHeld = await readState<LockState>(rt, reclaimPath);
          if (reclaimHeld === null && (await textOf(rt, reclaimPath)) === null) continue;
          const reclaimActive =
            isLockLive(rt, reclaimHeld) ||
            (reclaimHeld?.token !== undefined && activeReclaims.has(reclaimHeld.token) && since(rt, reclaimHeld.at) < STALE_MS);
          if (!reclaimActive) {
            const staleReclaim = await textOf(rt, reclaimPath);
            if (staleReclaim !== null) await removeIfUnchanged(rt, reclaimPath, staleReclaim);
            continue;
          }
          await wait(rt, 10 * (attempt + 1));
          continue;
        }
        if (!(await matchesToken(rt, reclaimPath, install.pid, reclaimToken))) {
          await wait(rt, 10 * (attempt + 1));
          continue;
        }
        if (await isAlreadyMineLive()) return false;
        const stale = await textOf(rt, paths.lock);
        if (stale !== null) {
          if (await lockHolder(rt, paths)) return false;
          if (!(await removeIfUnchanged(rt, paths.lock, stale))) {
            if (await lockHolder(rt, paths)) return false;
            continue;
          }
        }
        if (await install.createExclusive(paths.lock, mine)) {
          if (await matchesToken(rt, paths.lock, install.pid, token)) {
            setHeldToken(install, paths.lock, token);
            return true;
          }
          await releaseIfMatches(rt, paths.lock, install.pid, token);
          return false;
        }
        if (await lockHolder(rt, paths)) return false;
      } finally {
        if (gotReclaim) await releaseIfMatches(rt, reclaimPath, install.pid, reclaimToken);
        activeReclaims.delete(reclaimToken);
      }
      await wait(rt, 10 * (attempt + 1));
    }
    return false;
  } catch {
    return false;
  }
};

/** The lock file names this process and still carries the owner token acquired by this runtime. */
export const ownsLock = async (rt: Runtime, paths: UpdatePaths): Promise<boolean> => {
  const install = rt.install;
  if (!install) return false;
  const token = getHeldToken(install, paths.lock);
  if (token === undefined) return false;
  return matchesToken(rt, paths.lock, install.pid, token);
};

/** The live process that holds the lock, or null (no lock, or a leftover). */
export const lockHolder = async (rt: Runtime, paths: UpdatePaths): Promise<LockState | null> => {
  const held = await readState<LockState>(rt, paths.lock);
  return held && isLockLive(rt, held) ? held : null;
};

export const releaseLock = async (rt: Runtime, paths: UpdatePaths): Promise<void> => {
  const install = rt.install;
  if (!install) return;
  const token = getHeldToken(install, paths.lock);
  if (token === undefined) return;
  try {
    await releaseIfMatches(rt, paths.lock, install.pid, token);
  } finally {
    clearHeldToken(install, paths.lock, token);
  }
};

export interface RunningState {
  readonly pid: number;
  /** The package directory the process runs from: only processes of the same installation count. */
  readonly root: string;
  readonly command: string;
  readonly at: string;
}

const runningFile = (rt: Runtime, paths: UpdatePaths, pid: number): string => rt.path.join(paths.running, `${pid}.json`);

/** Notes that this process is running a command, until `unregisterRunning`. A process that dies leaves a file that is cleared later. */
export const registerRunning = async (rt: Runtime, paths: UpdatePaths, command: string): Promise<void> => {
  const install = rt.install;
  if (!install) return;
  await writeState(rt, runningFile(rt, paths, install.pid), { pid: install.pid, root: install.packageRoot, command, at: rt.now().toISOString() } satisfies RunningState);
};

export const unregisterRunning = async (rt: Runtime, paths: UpdatePaths): Promise<void> => {
  if (rt.install) await removeState(rt, runningFile(rt, paths, rt.install.pid));
};

/** The other live popost processes of this installation (a long render, an editor or Studio service); clears leftovers. */
export const othersRunning = async (rt: Runtime, paths: UpdatePaths): Promise<RunningState[]> => {
  const install = rt.install;
  if (!install) return [];
  let names: string[];
  try {
    names = (await rt.fs.stat(paths.running)) ? await rt.fs.readdir(paths.running) : [];
  } catch {
    return [];
  }
  const others: RunningState[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const file = rt.path.join(paths.running, name);
    const entry = await readState<RunningState>(rt, file);
    if (!entry || typeof entry.pid !== 'number' || !install.isAlive(entry.pid)) await removeState(rt, file);
    else if (entry.pid !== install.pid && entry.root === install.packageRoot) others.push(entry);
  }
  return others;
};
