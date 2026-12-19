import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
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

interface ManagedStudio {
  jobId: string;
  url: string;
  port: number;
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

function isProcessAlive(proc: ChildProcess): boolean {
  return proc.exitCode === null && proc.signalCode === null;
}

function signalProcess(proc: ChildProcess, sig: NodeJS.Signals): void {
  if (process.platform !== 'win32' && proc.pid) {
    try {
      process.kill(-proc.pid, sig);
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ESRCH') {
        // Group may not exist or already exited — still try direct kill below
      }
    }
  }
  try {
    proc.kill(sig);
  } catch {
    // ignore already exited
  }
}

function terminateChildAndWait(proc: ChildProcess, done: Promise<void>, timeoutMs: number): Promise<void> {
  if (!isProcessAlive(proc)) return done;

  const bounded = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 6000;
  const escalateAfter = Math.max(100, Math.min(3000, Math.floor(bounded * 0.55)));

  signalProcess(proc, 'SIGTERM');

  return new Promise<void>((resolve) => {
    let finished = false;
    const complete = () => {
      if (finished) return;
      finished = true;
      clearTimeout(escalateTimer);
      clearTimeout(totalTimer);
      resolve();
    };

    const escalateTimer = setTimeout(() => {
      if (isProcessAlive(proc)) {
        signalProcess(proc, 'SIGKILL');
      }
    }, escalateAfter);
    escalateTimer.unref();

    const totalTimer = setTimeout(complete, bounded);
    totalTimer.unref();

    void done.finally(complete);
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
  private readonly closing = new Map<string, Promise<void>>();
  private readonly sweeper: ReturnType<typeof setInterval>;
  private readonly idleTtlMs: number;
  private readonly startupTimeoutMs: number;
  private closed = false;

  constructor(idleTtlMs = 30 * 60 * 1000, startupTimeoutMs = 15_000) {
    this.idleTtlMs = idleTtlMs;
    this.startupTimeoutMs = startupTimeoutMs;
    this.sweeper = setInterval(() => this.sweepIdle(), 60_000);
    this.sweeper.unref();
  }

  async open(options: {
    jobId: string;
    cliPath: string;
    projectDir: string;
    referencePath?: string;
    env?: NodeJS.ProcessEnv;
  }): Promise<StudioSessionInfo> {
    if (this.closed) {
      throw new StudioPoolError(503, 'Studio process pool is closed');
    }

    while (this.closing.has(options.jobId)) {
      await this.closing.get(options.jobId);
      if (this.closed) {
        throw new StudioPoolError(503, 'Studio process pool is closed');
      }
    }

    const existing = this.sessions.get(options.jobId);
    if (existing && isProcessAlive(existing.proc) && !existing.proc.killed) {
      return touchSession(existing);
    }

    const inFlight = this.opening.get(options.jobId);
    const inFlightProc = this.openingProcs.get(options.jobId);
    if (inFlight && (!inFlightProc || !inFlightProc.cancelled)) return inFlight;

    const promise = this.spawnStudio(options).finally(() => {
      if (this.opening.get(options.jobId) === promise) {
        this.opening.delete(options.jobId);
      }
    });
    this.opening.set(options.jobId, promise);
    return promise;
  }

  private async spawnStudio(options: {
    jobId: string;
    cliPath: string;
    projectDir: string;
    referencePath?: string;
    env?: NodeJS.ProcessEnv;
  }): Promise<StudioSessionInfo> {
    if (this.closed) {
      throw new StudioPoolError(503, 'Studio process pool is closed');
    }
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

    const childEnv: NodeJS.ProcessEnv = { ...process.env, ...options.env };
    delete childEnv.MAAS_API_KEY;
    delete childEnv.POPOST_API_KEY;
    delete childEnv.POPOST_LLM_KEY;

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
          killPromise = this.trackClosing(options.jobId, terminateChildAndWait(proc, done, timeoutMs));
        }
        return killPromise;
      };

      const openingEntry: OpeningStudio = {
        proc,
        cancelled: false,
        done,
        cancel: (timeoutMs = 3500) => {
          openingEntry.cancelled = true;
          clearOpeningProc();
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            reject(new Error(`Studio launch cancelled for job ${options.jobId}`));
          }
          return killAndTrack(timeoutMs);
        },
      };
      this.openingProcs.set(options.jobId, openingEntry);

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        clearOpeningProc();
        void killAndTrack(3500);
        reject(new Error(`Studio failed to start within ${Math.round(this.startupTimeoutMs / 1000)}s: ${stderrBuf.slice(-300)}`));
      }, this.startupTimeoutMs);

      proc.on('error', (err) => {
        clearOpeningProc();
        if (this.sessions.get(options.jobId)?.proc === proc) {
          this.sessions.delete(options.jobId);
        }
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`Failed to spawn Studio: ${err.message}`));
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
              clearOpeningProc();
              void killAndTrack(3500);
              reject(
                new Error(
                  `Studio returned malformed URL "${parsed.url}": ${urlErr instanceof Error ? urlErr.message : String(urlErr)}`,
                ),
              );
              return;
            }

            if (openingEntry.cancelled || this.closed) {
              settled = true;
              clearTimeout(timer);
              clearOpeningProc();
              void killAndTrack(3500);
              reject(new Error(`Studio launch cancelled for job ${options.jobId}`));
              return;
            }

            settled = true;
            clearTimeout(timer);
            clearOpeningProc();
            stdoutBuf = '';
            const port = Number(parsedUrl.port) || (parsedUrl.protocol === 'https:' ? 443 : 80);
            const entry: ManagedStudio = {
              jobId: options.jobId,
              url: parsed.url,
              port,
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
            clearOpeningProc();
            void killAndTrack(3500);
            reject(new Error(parsed.error || 'Studio refused to start'));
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
        if (this.sessions.get(options.jobId)?.proc === proc) {
          this.sessions.delete(options.jobId);
        }
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`Studio exited early with code ${String(code)}: ${stderrBuf.slice(-300)}`));
        }
      });
    });
  }

  private trackClosing(jobId: string, wait: Promise<void>): Promise<void> {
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
    const openingEntry = this.openingProcs.get(jobId);
    if (openingEntry) {
      this.openingProcs.delete(jobId);
      this.opening.delete(jobId);
      void openingEntry.cancel(3500);
    }
    const entry = this.sessions.get(jobId);
    if (!entry) return;
    this.sessions.delete(jobId);
    void this.trackClosing(jobId, terminateChildAndWait(entry.proc, entry.done, 3500));
  }

  async closeJobAndWait(jobId: string, timeoutMs = 6000): Promise<void> {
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
      waits.push(this.trackClosing(jobId, terminateChildAndWait(entry.proc, entry.done, timeoutMs)));
    }

    if (waits.length > 0) {
      await Promise.all(waits);
    }
  }

  private sweepIdle(): void {
    const now = Date.now();
    for (const [jobId, entry] of this.sessions.entries()) {
      if (now - entry.lastUsedAt > this.idleTtlMs) {
        this.closeJob(jobId);
      }
    }
  }

  closeAll(): void {
    this.closed = true;
    clearInterval(this.sweeper);
    const ids = new Set<string>([...this.sessions.keys(), ...this.openingProcs.keys()]);
    for (const jobId of ids) {
      this.closeJob(jobId);
    }
  }

  async closeAllAndWait(timeoutMs = 6000): Promise<void> {
    this.closed = true;
    clearInterval(this.sweeper);
    const ids = [...new Set<string>([...this.sessions.keys(), ...this.openingProcs.keys(), ...this.closing.keys()])];
    if (ids.length > 0) {
      await Promise.all(ids.map((jobId) => this.closeJobAndWait(jobId, timeoutMs)));
    }
  }
}
