import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { StudioSessionInfo } from '../shared/types.ts';

export class StudioPoolError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'StudioPoolError';
    this.status = status;
  }
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const STRIPPED_ENV_KEYS = new Set(['MAAS_API_KEY', 'POPOST_API_KEY', 'POPOST_LLM_KEY', 'POPOST_BASE_URL', 'POPOST_HOME']);
const DEFAULT_MAX_SESSIONS = 4;
const DEFAULT_MIN_ACTIVE_PROTECT_MS = 2 * 60_000;
const DEFAULT_EXPORT_ACTIVE_STALE_MS = 15 * 60_000;

interface ManagedStudio {
  jobId: string;
  url: string;
  port: number;
  workDir?: string;
  proc: ChildProcess;
  lastUsedAt: number;
  done: Promise<void>;
}

interface OpeningStudio {
  proc: ChildProcess;
  cancelled: boolean;
  done: Promise<void>;
  cancel: (timeoutMs?: number) => Promise<void>;
}

interface PendingOpen {
  cancelled: boolean;
}

function isProcessAlive(proc: ChildProcess): boolean {
  return proc.exitCode === null && proc.signalCode === null;
}

function isProcessGroupAlive(pid: number): boolean {
  if (process.platform === 'win32' || !pid || pid <= 0) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

function signalProcessGroup(pid: number, sig: NodeJS.Signals): boolean {
  if (process.platform === 'win32' || !pid || pid <= 0) return false;
  try {
    process.kill(-pid, sig);
    return true;
  } catch {
    return false;
  }
}

export type TerminatePlan = 'win32-taskkill-tree' | 'posix-sigterm-group';

export function getInitialTerminatePlan(platform: NodeJS.Platform = process.platform): TerminatePlan {
  return platform === 'win32' ? 'win32-taskkill-tree' : 'posix-sigterm-group';
}

export interface TerminateChildDeps {
  platform?: NodeJS.Platform;
  runTaskkill?: (pid: number, timeoutMs: number) => Promise<boolean>;
  isProcessGroupAlive?: (pid: number) => boolean;
  signalProcessGroup?: (pid: number, sig: NodeJS.Signals) => boolean;
}

function runWindowsTaskkill(pid: number, timeoutMs = 3000): Promise<boolean> {
  if (process.platform !== 'win32' || !pid || pid <= 0) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      resolve(ok);
    };
    try {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.once('error', () => finish(false));
      killer.once('close', (code) => finish(code === 0));
      killer.unref();
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        killTimer = setTimeout(() => {
          try {
            killer.kill();
          } catch {
            // ignore
          }
          finish(false);
        }, timeoutMs);
        killTimer.unref();
      }
    } catch {
      finish(false);
    }
  });
}

export interface TerminateChildSyncDeps {
  platform?: NodeJS.Platform;
  runTaskkillSync?: (pid: number, timeoutMs: number) => boolean;
  signalProcessGroup?: (pid: number, sig: NodeJS.Signals) => boolean;
}

function runWindowsTaskkillSync(pid: number, timeoutMs = 2000): boolean {
  if (process.platform !== 'win32' || !pid || pid <= 0) return false;
  try {
    execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
      timeout: timeoutMs,
    });
    return true;
  } catch {
    return false;
  }
}

export function terminateChildSync(proc: ChildProcess, deps?: TerminateChildSyncDeps): void {
  const platform = deps?.platform ?? process.platform;
  const plan = getInitialTerminatePlan(platform);
  if (plan === 'win32-taskkill-tree') {
    const pid = proc.pid;
    const runTaskkillSync = deps?.runTaskkillSync ?? runWindowsTaskkillSync;
    let ok = false;
    if (pid && pid > 0) {
      try {
        ok = runTaskkillSync(pid, 2000);
      } catch {
        ok = false;
      }
    }
    if (!ok && isProcessAlive(proc)) {
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore already exited
      }
    }
    return;
  }
  signalPosixProcess(proc, 'SIGTERM', deps?.signalProcessGroup ?? signalProcessGroup);
}

// POSIX-only; win32 terminates the full process tree via taskkill /PID <pid> /T /F in terminateChildAndWait / terminateChildSync.
function signalPosixProcess(
  proc: ChildProcess,
  sig: NodeJS.Signals,
  sendGroupSignal: (pid: number, sig: NodeJS.Signals) => boolean = signalProcessGroup,
): void {
  if (proc.pid && sendGroupSignal(proc.pid, sig)) {
    return;
  }
  try {
    proc.kill(sig);
  } catch {
    // ignore already exited
  }
}

function resolveIsolatedPopostHome(projectDir: string, workDir?: string): string {
  const root = workDir || (basename(projectDir) === 'project' ? dirname(projectDir) : projectDir);
  const popostHome = join(root, '.popost-home');
  mkdirSync(popostHome, { recursive: true, mode: 0o700 });
  return popostHome;
}

function buildStudioChildEnv(
  baseEnv: NodeJS.ProcessEnv,
  overrides: NodeJS.ProcessEnv | undefined,
  popostHome: string,
): NodeJS.ProcessEnv {
  const childEnv: NodeJS.ProcessEnv = { ...baseEnv, ...overrides };
  for (const key of Object.keys(childEnv)) {
    if (STRIPPED_ENV_KEYS.has(key.toUpperCase())) {
      delete childEnv[key];
    }
  }
  childEnv.POPOST_HOME = popostHome;
  return childEnv;
}

export function terminateChildAndWait(
  proc: ChildProcess,
  done: Promise<void>,
  timeoutMs: number,
  deps?: TerminateChildDeps,
): Promise<void> {
  const platform = deps?.platform ?? process.platform;
  const plan = getInitialTerminatePlan(platform);
  const pid = proc.pid;
  const checkGroupAlive = deps?.isProcessGroupAlive ?? isProcessGroupAlive;
  const sendGroupSignal = deps?.signalProcessGroup ?? signalProcessGroup;
  const runTaskkill = deps?.runTaskkill ?? runWindowsTaskkill;
  const groupAlive = () => (plan !== 'win32-taskkill-tree' && pid ? checkGroupAlive(pid) : false);
  if (!isProcessAlive(proc) && !groupAlive()) return done;

  const bounded = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 6000;
  const escalateAfter = Math.max(100, Math.min(3000, Math.floor(bounded * 0.55)));

  const killLeaderSigkill = () => {
    if (!isProcessAlive(proc)) return;
    try {
      proc.kill('SIGKILL');
    } catch {
      // ignore already exited
    }
  };

  if (plan === 'win32-taskkill-tree') {
    // Never call proc.kill('SIGTERM') first on Win32: it terminates only the leader immediately
    // and would orphan child processes (Chrome/ffmpeg) before taskkill /T /F can run.
    const taskkillTimeoutMs = Math.max(50, Math.min(bounded, Math.max(escalateAfter, Math.floor(bounded * 0.8))));
    return new Promise<void>((resolve) => {
      let finished = false;
      let taskkillSettled = !pid || pid <= 0;
      let doneSettled = false;

      const complete = () => {
        if (finished) return;
        finished = true;
        clearTimeout(escalateTimer);
        clearTimeout(totalTimer);
        resolve();
      };

      const escalateTimer = setTimeout(() => {
        if (taskkillSettled && isProcessAlive(proc)) {
          killLeaderSigkill();
        }
      }, escalateAfter);
      escalateTimer.unref();

      const totalTimer = setTimeout(() => {
        if (isProcessAlive(proc)) {
          killLeaderSigkill();
        }
        complete();
      }, bounded);
      totalTimer.unref();

      if (pid && pid > 0) {
        void Promise.resolve()
          .then(() => runTaskkill(pid, taskkillTimeoutMs))
          .then(
            (ok) => {
              taskkillSettled = true;
              if (!ok && isProcessAlive(proc)) {
                killLeaderSigkill();
              }
              if (doneSettled) {
                complete();
              }
            },
            () => {
              taskkillSettled = true;
              if (isProcessAlive(proc)) {
                killLeaderSigkill();
              }
              if (doneSettled) {
                complete();
              }
            },
          );
      } else {
        killLeaderSigkill();
      }

      void done.finally(() => {
        if (finished) return;
        doneSettled = true;
        if (taskkillSettled) {
          complete();
        }
      });
    });
  }

  signalPosixProcess(proc, 'SIGTERM', sendGroupSignal);

  return new Promise<void>((resolve) => {
    let finished = false;
    let groupPollTimer: ReturnType<typeof setInterval> | null = null;
    const startedAt = Date.now();
    const complete = () => {
      if (finished) return;
      finished = true;
      clearTimeout(escalateTimer);
      clearTimeout(totalTimer);
      if (groupPollTimer) {
        clearInterval(groupPollTimer);
        groupPollTimer = null;
      }
      resolve();
    };

    const forceKillAll = () => {
      if (pid && checkGroupAlive(pid)) {
        sendGroupSignal(pid, 'SIGKILL');
      }
      killLeaderSigkill();
    };

    const escalateTimer = setTimeout(() => {
      if (isProcessAlive(proc) || groupAlive()) {
        forceKillAll();
      }
    }, escalateAfter);
    escalateTimer.unref();

    const totalTimer = setTimeout(() => {
      if (isProcessAlive(proc) || groupAlive()) {
        forceKillAll();
      }
      complete();
    }, bounded);
    totalTimer.unref();

    void done.finally(() => {
      if (finished) return;
      if (!groupAlive()) {
        complete();
        return;
      }
      // Leader exited on SIGTERM while grandchild processes (Chrome/ffmpeg) still hold the process group.
      // Give grandchildren a brief grace window to exit on the initial SIGTERM, then SIGKILL -pid.
      const graceMs = Math.max(50, Math.min(250, escalateAfter - (Date.now() - startedAt)));
      const killDeadline = Date.now() + Math.max(50, graceMs);
      groupPollTimer = setInterval(() => {
        if (!groupAlive()) {
          complete();
          return;
        }
        if (Date.now() >= killDeadline) {
          forceKillAll();
          complete();
        }
      }, 25);
      groupPollTimer.unref();
    });
  });
}

function touchSession(entry: ManagedStudio): StudioSessionInfo {
  entry.lastUsedAt = Date.now();
  return { jobId: entry.jobId, url: entry.url, port: entry.port };
}

export class StudioProcessPool {
  private readonly sessions = new Map<string, ManagedStudio>();
  private readonly opening = new Map<string, Promise<StudioSessionInfo>>();
  private readonly openingProcs = new Map<string, OpeningStudio>();
  private readonly pendingOpens = new Map<string, Set<PendingOpen>>();
  private readonly closing = new Map<string, Promise<void>>();
  private readonly closingProcs = new Set<ChildProcess>();
  private readonly sweeper: ReturnType<typeof setInterval>;
  private readonly idleTtlMs: number;
  private readonly startupTimeoutMs: number;
  private readonly maxSessions: number;
  private readonly minActiveProtectMs: number;
  private readonly exportActiveStaleMs: number;
  private closed = false;

  constructor(
    idleTtlMs = 30 * 60 * 1000,
    startupTimeoutMs = 15_000,
    maxSessions = DEFAULT_MAX_SESSIONS,
    minActiveProtectMs = DEFAULT_MIN_ACTIVE_PROTECT_MS,
    exportActiveStaleMs = DEFAULT_EXPORT_ACTIVE_STALE_MS,
  ) {
    this.idleTtlMs = idleTtlMs;
    this.startupTimeoutMs = startupTimeoutMs;
    this.maxSessions =
      Number.isFinite(maxSessions) && maxSessions >= 1 ? Math.floor(maxSessions) : DEFAULT_MAX_SESSIONS;
    this.minActiveProtectMs =
      Number.isFinite(minActiveProtectMs) && minActiveProtectMs >= 0
        ? minActiveProtectMs
        : DEFAULT_MIN_ACTIVE_PROTECT_MS;
    this.exportActiveStaleMs =
      Number.isFinite(exportActiveStaleMs) && exportActiveStaleMs >= 0
        ? exportActiveStaleMs
        : DEFAULT_EXPORT_ACTIVE_STALE_MS;
    this.sweeper = setInterval(() => this.evictIdleSessions(), 60_000);
    this.sweeper.unref();
  }

  touch(jobId: string): boolean {
    if (this.closing.has(jobId)) return false;
    const entry = this.sessions.get(jobId);
    if (entry && isProcessAlive(entry.proc) && !entry.proc.killed) {
      entry.lastUsedAt = Date.now();
      return true;
    }
    const opening = this.openingProcs.get(jobId);
    if (opening && !opening.cancelled) {
      return true;
    }
    return false;
  }

  private hasRecentPartialMp4(dirPath: string, now: number, maxDepth: number): boolean {
    let dirStat;
    try {
      dirStat = lstatSync(dirPath);
    } catch {
      return false;
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return false;
    let names: string[];
    try {
      names = readdirSync(dirPath);
    } catch {
      return false;
    }
    for (const name of names) {
      const full = join(dirPath, name);
      try {
        const st = lstatSync(full);
        if (st.isSymbolicLink()) continue;
        if (st.isFile() && name.toLowerCase().endsWith('.partial.mp4')) {
          if (now - st.mtimeMs <= this.exportActiveStaleMs) return true;
        } else if (st.isDirectory() && maxDepth > 0) {
          if (this.hasRecentPartialMp4(full, now, maxDepth - 1)) return true;
        }
      } catch {
        continue;
      }
    }
    return false;
  }

  private isExporting(session: ManagedStudio): boolean {
    if (!session.workDir) return false;
    const now = Date.now();
    const outPartial = join(session.workDir, 'project/out.mp4.partial.mp4');
    try {
      const outStat = lstatSync(outPartial);
      if (!outStat.isSymbolicLink() && outStat.isFile() && now - outStat.mtimeMs <= this.exportActiveStaleMs) {
        return true;
      }
    } catch {
      // no top-level quick-render partial
    }
    // Check both direct exports (*.partial.mp4), uncached chunk dirs (*.partial.mp4.chunks/*.partial.mp4),
    // and cached chunk renders (project/.cache/render-chunks/<settings>/<chunk>.mp4.partial.mp4).
    return (
      this.hasRecentPartialMp4(join(session.workDir, 'project/.studio/exports'), now, 1) ||
      this.hasRecentPartialMp4(join(session.workDir, 'project/out.mp4.partial.mp4.chunks'), now, 0) ||
      this.hasRecentPartialMp4(join(session.workDir, 'project/.cache/render-chunks'), now, 1)
    );
  }

  private countActiveSlots(excludingJobId?: string): number {
    const ids = new Set<string>();
    for (const id of this.sessions.keys()) ids.add(id);
    for (const [id, op] of this.openingProcs.entries()) {
      if (!op.cancelled) ids.add(id);
    }
    if (excludingJobId !== undefined) ids.delete(excludingJobId);
    return ids.size;
  }

  private pickLruEvictionCandidate(excludingJobId: string): string | null {
    const now = Date.now();
    let oldestId: string | null = null;
    let oldestTs = Infinity;
    for (const [id, entry] of this.sessions.entries()) {
      if (id === excludingJobId) continue;
      if (this.openingProcs.has(id) || this.closing.has(id)) continue;
      if (this.isExporting(entry)) continue;
      if (now - entry.lastUsedAt < this.minActiveProtectMs) continue;
      if (entry.lastUsedAt < oldestTs) {
        oldestTs = entry.lastUsedAt;
        oldestId = id;
      }
    }
    return oldestId;
  }

  private registerPendingOpen(jobId: string): PendingOpen {
    const token: PendingOpen = { cancelled: false };
    let bucket = this.pendingOpens.get(jobId);
    if (!bucket) {
      bucket = new Set();
      this.pendingOpens.set(jobId, bucket);
    }
    bucket.add(token);
    return token;
  }

  private unregisterPendingOpen(jobId: string, token: PendingOpen): void {
    const bucket = this.pendingOpens.get(jobId);
    if (!bucket) return;
    bucket.delete(token);
    if (bucket.size === 0) {
      this.pendingOpens.delete(jobId);
    }
  }

  private cancelPendingOpens(jobId?: string): void {
    if (jobId !== undefined) {
      const bucket = this.pendingOpens.get(jobId);
      if (!bucket) return;
      for (const token of bucket) token.cancelled = true;
      return;
    }
    for (const bucket of this.pendingOpens.values()) {
      for (const token of bucket) token.cancelled = true;
    }
  }

  private assertOpenActive(jobId: string, token: PendingOpen, signal?: AbortSignal): void {
    if (this.closed) {
      throw new StudioPoolError(503, 'Studio process pool is closed');
    }
    if (token.cancelled || signal?.aborted) {
      throw new StudioPoolError(409, `Studio launch cancelled for job ${jobId}`);
    }
  }

  async open(options: {
    jobId: string;
    cliPath: string;
    projectDir: string;
    workDir?: string;
    referencePath?: string;
    env?: NodeJS.ProcessEnv;
    signal?: AbortSignal;
    beforeSpawn?: () => void;
  }): Promise<StudioSessionInfo> {
    if (this.closed) {
      throw new StudioPoolError(503, 'Studio process pool is closed');
    }
    if (options.signal?.aborted) {
      throw new StudioPoolError(409, `Studio launch cancelled for job ${options.jobId}`);
    }

    const openToken = this.registerPendingOpen(options.jobId);
    try {
      while (this.closing.has(options.jobId)) {
        await this.closing.get(options.jobId);
        this.assertOpenActive(options.jobId, openToken, options.signal);
      }

      const existing = this.sessions.get(options.jobId);
      if (existing && isProcessAlive(existing.proc) && !existing.proc.killed) {
        return touchSession(existing);
      }

      const inFlight = this.opening.get(options.jobId);
      const inFlightProc = this.openingProcs.get(options.jobId);
      if (inFlight && (!inFlightProc || !inFlightProc.cancelled)) return await inFlight;

      while (this.countActiveSlots(options.jobId) >= this.maxSessions) {
        const victimId = this.pickLruEvictionCandidate(options.jobId);
        if (!victimId) {
          throw new StudioPoolError(
            429,
            '所有 Studio 会话均处于活跃或导出状态，请先关闭其中一个再打开新会话',
          );
        }
        await this.closeJobAndWait(victimId, 3500);
        this.assertOpenActive(options.jobId, openToken, options.signal);
        while (this.closing.has(options.jobId)) {
          await this.closing.get(options.jobId);
          this.assertOpenActive(options.jobId, openToken, options.signal);
        }
        const reopened = this.sessions.get(options.jobId);
        if (reopened && isProcessAlive(reopened.proc) && !reopened.proc.killed) {
          return touchSession(reopened);
        }
        const concurrent = this.opening.get(options.jobId);
        const concurrentProc = this.openingProcs.get(options.jobId);
        if (concurrent && (!concurrentProc || !concurrentProc.cancelled)) return await concurrent;
      }

      this.assertOpenActive(options.jobId, openToken, options.signal);
      options.beforeSpawn?.();
      this.assertOpenActive(options.jobId, openToken, options.signal);

      const promise = this.spawnStudio(options, openToken).finally(() => {
        if (this.opening.get(options.jobId) === promise) {
          this.opening.delete(options.jobId);
        }
      });
      this.opening.set(options.jobId, promise);
      return await promise;
    } finally {
      this.unregisterPendingOpen(options.jobId, openToken);
    }
  }

  private async spawnStudio(
    options: {
      jobId: string;
      cliPath: string;
      projectDir: string;
      workDir?: string;
      referencePath?: string;
      env?: NodeJS.ProcessEnv;
      signal?: AbortSignal;
      beforeSpawn?: () => void;
    },
    openToken: PendingOpen,
  ): Promise<StudioSessionInfo> {
    this.assertOpenActive(options.jobId, openToken, options.signal);
    if (!existsSync(options.cliPath)) {
      throw new StudioPoolError(400, `Popost CLI not found at ${options.cliPath}. Run "npm run build:skill" first.`);
    }

    const args = [
      options.cliPath,
      'video',
      'preview',
      options.projectDir,
      '--edit',
      '--cloud',
      'off',
      '--port',
      '0',
    ];
    if (options.referencePath && existsSync(options.referencePath)) {
      args.push('--reference', options.referencePath);
    }

    const popostHome = resolveIsolatedPopostHome(options.projectDir, options.workDir);
    const childEnv = buildStudioChildEnv(process.env, options.env, popostHome);

    return await new Promise<StudioSessionInfo>((resolve, reject) => {
      const proc = spawn(process.execPath, args, {
        env: childEnv,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      let resolveDone!: () => void;
      const done = new Promise<void>((r) => {
        resolveDone = r;
      });
      const markDone = () => resolveDone();
      proc.once('exit', markDone);
      proc.once('error', markDone);

      let stdoutBuf = '';
      let stderrBuf = '';
      let settled = false;
      let killPromise: Promise<void> | null = null;

      const clearOpeningProc = () => {
        if (this.openingProcs.get(options.jobId) === openingEntry) {
          this.openingProcs.delete(options.jobId);
        }
      };

      const killAndTrack = (timeoutMs = 3500): Promise<void> => {
        if (!killPromise) {
          killPromise = this.trackClosing(options.jobId, terminateChildAndWait(proc, done, timeoutMs), proc);
        }
        return killPromise;
      };

      let timer: ReturnType<typeof setTimeout> | undefined;
      let detachAbort = () => {};
      const openingEntry: OpeningStudio = {
        proc,
        cancelled: false,
        done,
        cancel: (timeoutMs = 3500) => {
          openingEntry.cancelled = true;
          clearOpeningProc();
          detachAbort();
          if (!settled) {
            settled = true;
            if (timer !== undefined) {
              clearTimeout(timer);
              timer = undefined;
            }
            reject(new StudioPoolError(409, `Studio launch cancelled for job ${options.jobId}`));
          }
          return killAndTrack(timeoutMs);
        },
      };
      this.openingProcs.set(options.jobId, openingEntry);

      const onAbort = () => {
        void openingEntry.cancel(3500);
      };
      if (options.signal?.aborted) {
        onAbort();
        return;
      }
      if (options.signal) {
        const signal = options.signal;
        let detached = false;
        detachAbort = () => {
          if (detached) return;
          detached = true;
          signal.removeEventListener('abort', onAbort);
          proc.removeListener('exit', detachAbort);
          proc.removeListener('error', detachAbort);
        };
        signal.addEventListener('abort', onAbort, { once: true });
        proc.once('exit', detachAbort);
        proc.once('error', detachAbort);
      }

      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        detachAbort();
        clearOpeningProc();
        void killAndTrack(3500);
        const waitLabel =
          this.startupTimeoutMs < 1000
            ? `${this.startupTimeoutMs}ms`
            : `${Math.round(this.startupTimeoutMs / 1000)}s`;
        reject(
          new StudioPoolError(
            504,
            `Studio failed to start within ${waitLabel}: ${stderrBuf.slice(-300)}`,
          ),
        );
      }, this.startupTimeoutMs);

      proc.on('error', (err) => {
        clearOpeningProc();
        detachAbort();
        if (this.sessions.get(options.jobId)?.proc === proc) {
          this.sessions.delete(options.jobId);
        }
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new StudioPoolError(502, `Failed to spawn Studio: ${err.message}`));
        }
      });

      proc.stdout.setEncoding('utf8');
      proc.stdout.on('data', (chunk: string) => {
        if (settled) return;
        stdoutBuf += chunk;
        if (stdoutBuf.length > 65_536) {
          stdoutBuf = stdoutBuf.slice(-65_536);
        }
        for (const line of stdoutBuf.split('\n')) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('{')) continue;
          let parsed: { ok?: boolean; url?: string; error?: string };
          try {
            parsed = JSON.parse(trimmed) as { ok?: boolean; url?: string; error?: string };
          } catch {
            // wait for complete JSON line
            continue;
          }

          if (parsed.ok && typeof parsed.url === 'string' && parsed.url.trim()) {
            // Validate and parse URL BEFORE marking settled = true and clearing startup timeout
            let parsedUrl: URL;
            try {
              parsedUrl = new URL(parsed.url);
              if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
                throw new Error(`Unsupported Studio URL protocol: ${parsedUrl.protocol}`);
              }
              if (parsedUrl.username || parsedUrl.password) {
                throw new Error('Studio URL must not contain credentials');
              }
              if (!LOOPBACK_HOSTS.has(parsedUrl.hostname.toLowerCase())) {
                throw new Error(`Non-loopback Studio URL host blocked: ${parsedUrl.hostname}`);
              }
            } catch (urlErr) {
              settled = true;
              clearTimeout(timer);
              detachAbort();
              clearOpeningProc();
              void killAndTrack(3500);
              reject(
                new StudioPoolError(
                  502,
                  `Studio returned malformed URL "${parsed.url}": ${urlErr instanceof Error ? urlErr.message : String(urlErr)}`,
                ),
              );
              return;
            }

            if (openingEntry.cancelled || openToken.cancelled || this.closed) {
              settled = true;
              clearTimeout(timer);
              detachAbort();
              clearOpeningProc();
              void killAndTrack(3500);
              reject(
                new StudioPoolError(
                  this.closed ? 503 : 409,
                  `Studio launch cancelled for job ${options.jobId}`,
                ),
              );
              return;
            }

            settled = true;
            clearTimeout(timer);
            detachAbort();
            clearOpeningProc();
            stdoutBuf = '';
            const port = Number(parsedUrl.port) || (parsedUrl.protocol === 'https:' ? 443 : 80);
            const resolvedWorkDir =
              options.workDir || (basename(options.projectDir) === 'project' ? dirname(options.projectDir) : undefined);
            const entry: ManagedStudio = {
              jobId: options.jobId,
              url: parsed.url,
              port,
              workDir: resolvedWorkDir,
              proc,
              lastUsedAt: Date.now(),
              done,
            };
            this.sessions.set(options.jobId, entry);
            resolve({ jobId: entry.jobId, url: entry.url, port: entry.port });
            return;
          }

          if (parsed.ok === false) {
            settled = true;
            clearTimeout(timer);
            detachAbort();
            clearOpeningProc();
            void killAndTrack(3500);
            reject(new StudioPoolError(502, parsed.error || 'Studio refused to start'));
            return;
          }
        }
      });

      proc.stderr.setEncoding('utf8');
      proc.stderr.on('data', (chunk: string) => {
        stderrBuf = (stderrBuf + chunk).slice(-2000);
      });

      proc.on('exit', (code) => {
        clearOpeningProc();
        detachAbort();
        if (this.sessions.get(options.jobId)?.proc === proc) {
          this.sessions.delete(options.jobId);
        }
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new StudioPoolError(502, `Studio exited early with code ${String(code)}: ${stderrBuf.slice(-300)}`));
        }
      });
    });
  }

  private trackClosing(jobId: string, wait: Promise<void>, proc?: ChildProcess): Promise<void> {
    if (proc) {
      this.closingProcs.add(proc);
      void wait.finally(() => {
        this.closingProcs.delete(proc);
      });
    }
    const prev = this.closing.get(jobId);
    const combined = prev ? Promise.all([prev, wait]).then(() => undefined) : wait;
    this.closing.set(jobId, combined);
    void combined.finally(() => {
      if (this.closing.get(jobId) === combined) {
        this.closing.delete(jobId);
      }
    });
    return combined;
  }

  closeJob(jobId: string): void {
    this.cancelPendingOpens(jobId);
    const openingEntry = this.openingProcs.get(jobId);
    if (openingEntry) {
      this.openingProcs.delete(jobId);
      this.opening.delete(jobId);
      void openingEntry.cancel(3500);
    }
    const entry = this.sessions.get(jobId);
    if (!entry) return;
    this.sessions.delete(jobId);
    void this.trackClosing(jobId, terminateChildAndWait(entry.proc, entry.done, 3500), entry.proc);
  }

  async closeJobAndWait(jobId: string, timeoutMs = 6000): Promise<void> {
    this.cancelPendingOpens(jobId);
    const waits: Array<Promise<void>> = [];

    const existingClose = this.closing.get(jobId);
    if (existingClose) {
      waits.push(existingClose);
    }

    const openingEntry = this.openingProcs.get(jobId);
    if (openingEntry) {
      this.openingProcs.delete(jobId);
      this.opening.delete(jobId);
      waits.push(openingEntry.cancel(timeoutMs));
    }

    const entry = this.sessions.get(jobId);
    if (entry) {
      this.sessions.delete(jobId);
      waits.push(this.trackClosing(jobId, terminateChildAndWait(entry.proc, entry.done, timeoutMs), entry.proc));
    }

    if (waits.length > 0) {
      await Promise.all(waits);
    }
  }

  evictIdleSessions(): void {
    const now = Date.now();
    for (const [jobId, entry] of this.sessions.entries()) {
      if (this.isExporting(entry)) continue;
      if (now - entry.lastUsedAt > this.idleTtlMs) {
        this.closeJob(jobId);
      }
    }
  }

  closeAll(): void {
    this.closed = true;
    this.cancelPendingOpens();
    clearInterval(this.sweeper);
    const ids = new Set<string>([...this.sessions.keys(), ...this.openingProcs.keys()]);
    for (const jobId of ids) {
      this.closeJob(jobId);
    }
  }

  closeAllSync(deps?: TerminateChildSyncDeps): void {
    this.closed = true;
    this.cancelPendingOpens();
    clearInterval(this.sweeper);
    for (const [jobId, openingEntry] of this.openingProcs.entries()) {
      this.openingProcs.delete(jobId);
      this.opening.delete(jobId);
      openingEntry.cancelled = true;
      terminateChildSync(openingEntry.proc, deps);
    }
    for (const [jobId, entry] of this.sessions.entries()) {
      this.sessions.delete(jobId);
      terminateChildSync(entry.proc, deps);
    }
    for (const proc of [...this.closingProcs]) {
      this.closingProcs.delete(proc);
      terminateChildSync(proc, deps);
    }
  }

  async closeAllAndWait(timeoutMs = 6000): Promise<void> {
    this.closed = true;
    this.cancelPendingOpens();
    clearInterval(this.sweeper);
    const ids = [...new Set<string>([...this.sessions.keys(), ...this.openingProcs.keys(), ...this.closing.keys()])];
    if (ids.length > 0) {
      await Promise.all(ids.map((jobId) => this.closeJobAndWait(jobId, timeoutMs)));
    }
  }
}
