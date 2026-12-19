import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import type { StudioSessionInfo } from '../shared/types.ts';

interface ManagedStudio {
  jobId: string;
  url: string;
  port: number;
  proc: ChildProcess;
  lastUsedAt: number;
}

export class StudioProcessPool {
  private readonly sessions = new Map<string, ManagedStudio>();
  private readonly opening = new Map<string, Promise<StudioSessionInfo>>();
  private readonly sweeper: ReturnType<typeof setInterval>;
  private readonly idleTtlMs: number;

  constructor(idleTtlMs = 30 * 60 * 1000) {
    this.idleTtlMs = idleTtlMs;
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
    const existing = this.sessions.get(options.jobId);
    if (existing && existing.proc.exitCode === null && !existing.proc.killed) {
      existing.lastUsedAt = Date.now();
      return { jobId: existing.jobId, url: existing.url, port: existing.port };
    }

    const inFlight = this.opening.get(options.jobId);
    if (inFlight) return inFlight;

    const promise = this.spawnStudio(options).finally(() => {
      this.opening.delete(options.jobId);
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
    if (!existsSync(options.cliPath)) {
      throw new Error(`Popost CLI not found at ${options.cliPath}. Run "npm run build:skill" first.`);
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

    return await new Promise<StudioSessionInfo>((resolve, reject) => {
      const proc = spawn(process.execPath, args, {
        env: { ...process.env, ...options.env },
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      let stdoutBuf = '';
      let stderrBuf = '';
      let settled = false;

      const killProc = () => {
        try {
          proc.kill('SIGTERM');
        } catch {
          // ignore
        }
      };

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        killProc();
        reject(new Error(`Studio failed to start within 15s: ${stderrBuf.slice(-300)}`));
      }, 15_000);

      proc.on('error', (err) => {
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
        for (const line of stdoutBuf.split('\n')) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('{')) continue;
          try {
            const parsed = JSON.parse(trimmed) as { ok?: boolean; url?: string; error?: string };
            if (parsed.ok && parsed.url) {
              settled = true;
              clearTimeout(timer);
              stdoutBuf = '';
              const port = Number(new URL(parsed.url).port) || 80;
              const entry: ManagedStudio = {
                jobId: options.jobId,
                url: parsed.url,
                port,
                proc,
                lastUsedAt: Date.now(),
              };
              this.sessions.set(options.jobId, entry);
              resolve({ jobId: entry.jobId, url: entry.url, port: entry.port });
              return;
            }
            if (parsed.ok === false) {
              settled = true;
              clearTimeout(timer);
              killProc();
              reject(new Error(parsed.error || 'Studio refused to start'));
              return;
            }
          } catch {
            // wait for complete JSON line
          }
        }
      });

      proc.stderr.setEncoding('utf8');
      proc.stderr.on('data', (chunk: string) => {
        stderrBuf = (stderrBuf + chunk).slice(-2000);
      });

      proc.on('exit', (code) => {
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

  closeJob(jobId: string): void {
    const entry = this.sessions.get(jobId);
    if (!entry) return;
    this.sessions.delete(jobId);
    try {
      entry.proc.kill('SIGTERM');
    } catch {
      // ignore already exited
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
    clearInterval(this.sweeper);
    for (const jobId of [...this.sessions.keys()]) {
      this.closeJob(jobId);
    }
  }
}
