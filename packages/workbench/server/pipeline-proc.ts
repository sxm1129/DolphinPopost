import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { assertSafeWinWrapperArgs } from './config.ts';
import { redactSecret } from './maas-client.ts';

const MAX_STDOUT_CHARS = 2 * 1024 * 1024;
const STDERR_SOFT_LINE_LIMIT = 65_536;
const WIN_WRAPPER_ENV_KEYS = ['POPOST_GEN_CMD', 'POPOST_TTS_CMD', 'POPOST_ASR_CMD', 'POPOST_OCR_CMD'] as const;

export interface ChildRunOptions {
  stdinText?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  redact?: string;
  onStderrLine?: (line: string) => void;
}

export interface ChildRunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type ChildRunner = (cmd: string, args: readonly string[], opts?: ChildRunOptions) => Promise<ChildRunResult>;

export const redact = (text: string, secret?: string): string => redactSecret(text, secret);

export function createCancelledError(): Error {
  const err = new Error('Task cancelled by user');
  err.name = 'AbortError';
  return err;
}

export function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw createCancelledError();
  }
}

interface ActivePipelineProcess {
  proc: ChildProcess;
  useGroup: boolean;
}

const activePipelineProcesses = new Set<ActivePipelineProcess>();

export function killActivePipelineProcessesSync(): number {
  let killed = 0;
  for (const entry of [...activePipelineProcesses]) {
    activePipelineProcesses.delete(entry);
    const { proc, useGroup } = entry;
    const pid = proc.pid;
    if (!pid) continue;
    if (process.platform === 'win32') {
      try {
        execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
          timeout: 2000,
        });
        killed += 1;
        continue;
      } catch {
        // fallback to direct kill
      }
      try {
        proc.kill('SIGKILL');
        killed += 1;
      } catch {
        // already exited
      }
    } else {
      let groupKilled = false;
      if (useGroup) {
        try {
          process.kill(-pid, 'SIGKILL');
          groupKilled = true;
          killed += 1;
        } catch {
          // group may already be gone; fall back to direct kill
        }
      }
      if (!groupKilled && proc.exitCode === null && proc.signalCode === null) {
        try {
          proc.kill('SIGKILL');
          killed += 1;
        } catch {
          // already exited
        }
      }
    }
  }
  return killed;
}

export const defaultChildRunner: ChildRunner = (cmd, args, opts = {}) =>
  new Promise((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(createCancelledError());
      return;
    }

    if (opts.env) {
      const hasWinCmdWrapper = WIN_WRAPPER_ENV_KEYS.some((key) => {
        const val = opts.env?.[key];
        return typeof val === 'string' && val.startsWith('cmd.exe /d /c ');
      });
      if (hasWinCmdWrapper) {
        try {
          assertSafeWinWrapperArgs([...args, ...(opts.cwd ? [opts.cwd] : [])]);
        } catch (err) {
          reject(err instanceof Error ? err : new Error(String(err)));
          return;
        }
      }
    }

    const useGroup = process.platform !== 'win32';
    const options = {
      cwd: opts.cwd,
      env: opts.env,
      detached: useGroup,
    };
    const proc = opts.stdinText === undefined
      ? spawn(cmd, [...args], { ...options, stdio: ['ignore', 'pipe', 'pipe'] })
      : spawn(cmd, [...args], { ...options, stdio: 'pipe' });
    const activeEntry: ActivePipelineProcess = { proc, useGroup };
    activePipelineProcesses.add(activeEntry);
    const unregisterActive = () => {
      activePipelineProcesses.delete(activeEntry);
    };
    if (!useGroup && process.platform !== 'win32') {
      proc.once('exit', unregisterActive);
    }
    let settled = false;
    let stdout = '';
    let stderr = '';
    let stderrPending = '';
    let killTimer: ReturnType<typeof setTimeout> | null = null;
    const secret = opts.redact;
    const holdTail = Math.max(
      256,
      secret
        ? Math.max(
            secret.length,
            encodeURIComponent(secret).length,
            Buffer.byteLength(secret, 'utf8') * 3,
            JSON.stringify(secret).length,
          ) + 32
        : 0,
    );

    const emitSafeStderr = (rawText: string, emitLines: boolean) => {
      if (!rawText) return;
      const safe = redact(rawText, opts.redact);
      stderr = (stderr + safe).slice(-8000);
      if (emitLines && opts.onStderrLine) {
        for (const line of safe.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (trimmed) opts.onStderrLine(trimmed);
        }
      }
    };

    const killTree = (sig: NodeJS.Signals) => {
      try {
        if (process.platform === 'win32' && proc.pid) {
          const killer = spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], {
            stdio: 'ignore',
            windowsHide: true,
          });
          killer.on('error', () => {
            try {
              proc.kill('SIGKILL');
            } catch {
              // already exited
            }
          });
          killer.unref();
          return;
        }
        if (useGroup && proc.pid) {
          process.kill(-proc.pid, sig);
        } else {
          proc.kill(sig);
        }
      } catch {
        // already exited
      }
    };

    const onAbort = () => {
      if (process.platform === 'win32') {
        // Never kill only the Win32 leader with SIGTERM first — it would orphan child trees before taskkill /T /F runs.
        killTree('SIGKILL');
        killTimer = setTimeout(() => {
          try {
            proc.kill('SIGKILL');
          } catch {
            // already exited
          }
        }, 3_000);
        killTimer.unref();
        return;
      }
      killTree('SIGTERM');
      killTimer = setTimeout(() => killTree('SIGKILL'), 3_000);
      killTimer.unref();
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    const clearAbort = () => {
      opts.signal?.removeEventListener('abort', onAbort);
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
    };

    const settleResolve = (value: { code: number; stdout: string; stderr: string }) => {
      if (settled) return;
      settled = true;
      unregisterActive();
      clearAbort();
      resolve(value);
    };

    const settleReject = (err: unknown) => {
      if (settled) return;
      settled = true;
      unregisterActive();
      clearAbort();
      reject(err);
    };

    if (proc.stdin) {
      // A child that exits early can close the pipe during cancellation.
      proc.stdin.on('error', err => {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'EPIPE' && code !== 'ECONNRESET' && code !== 'EOF') settleReject(err);
      });
      proc.stdin.end(opts.stdinText);
    }

    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk: string) => {
      stdout += chunk;
      if (stdout.length > MAX_STDOUT_CHARS * 2) {
        stdout = redact(stdout, opts.redact).slice(-MAX_STDOUT_CHARS);
      }
    });

    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (chunk: string) => {
      stderrPending += chunk;
      const lastNl = stderrPending.lastIndexOf('\n');
      if (lastNl >= 0) {
        const completeBlock = stderrPending.slice(0, lastNl + 1);
        stderrPending = stderrPending.slice(lastNl + 1);
        emitSafeStderr(completeBlock, true);
      } else if (stderrPending.length > Math.max(holdTail * 4, STDERR_SOFT_LINE_LIMIT)) {
        // Bound memory on pathological newline-free streams while keeping holdTail across flush boundaries.
        const safe = redact(stderrPending, opts.redact);
        const keep = Math.min(holdTail, safe.length);
        stderr = (stderr + safe.slice(0, safe.length - keep)).slice(-8000);
        stderrPending = safe.slice(safe.length - keep);
      }
    });

    proc.on('error', (err) => {
      settleReject(new Error(redact(err.message, opts.redact)));
    });

    const isGroupAlive = (pid: number): boolean => {
      try {
        process.kill(-pid, 0);
        return true;
      } catch (err) {
        return (err as NodeJS.ErrnoException)?.code === 'EPERM';
      }
    };

    const ensureAbortedGroupReaped = async () => {
      if (!useGroup || !proc.pid) return;
      const pid = proc.pid;
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline && isGroupAlive(pid)) {
        await new Promise((r) => {
          const t = setTimeout(r, 50);
          t.unref();
        });
      }
      if (isGroupAlive(pid)) {
        killTree('SIGKILL');
      }
    };

    proc.on('close', (code) => {
      unregisterActive();
      clearAbort();
      if (stderrPending) {
        const rest = stderrPending;
        stderrPending = '';
        emitSafeStderr(rest, true);
      }
      const exitCode = code ?? 1;
      const finalStdout = redact(stdout, opts.redact).slice(-MAX_STDOUT_CHARS);
      const finalize = () => {
        // Preserve exit code 0 even if abort fired right as the child exited so callers persist request fingerprints.
        if (exitCode === 0) {
          settleResolve({ code: 0, stdout: finalStdout, stderr });
          return;
        }
        if (opts.signal?.aborted) {
          settleReject(createCancelledError());
          return;
        }
        settleResolve({ code: exitCode, stdout: finalStdout, stderr });
      };
      if (opts.signal?.aborted && useGroup && proc.pid && isGroupAlive(proc.pid)) {
        void ensureAbortedGroupReaped().finally(finalize);
        return;
      }
      finalize();
    });
  });
