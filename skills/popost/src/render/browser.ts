/**
 * A headless Chromium for rendering pages. The npm package does not download a browser: it uses the one named by
 * `POPOST_CHROME` (or `PLAYWRIGHT_CHROMIUM`), else an installed Chrome / Edge / Chromium, else a Playwright cache.
 */
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { chromium, type Browser, type BrowserServer } from 'playwright-core';
import { msg } from '../i18n';
import type { BrowserProfile } from '../runtime';

export class BrowserUnavailableError extends Error {
  override name = 'BrowserUnavailableError';
}

const playwrightCaches = (env: Readonly<Record<string, string | undefined>>): string[] => {
  const localAppData = env.LOCALAPPDATA?.trim();
  let home: string | undefined;
  try {
    home = homedir() || undefined;
  } catch {
    home = undefined;
  }
  const roots = [
    ...(home
      ? [
          path.join(home, '.cache', 'ms-playwright'),
          path.join(home, 'Library', 'Caches', 'ms-playwright'),
          path.join(home, 'AppData', 'Local', 'ms-playwright'),
        ]
      : []),
    ...(localAppData && path.isAbsolute(localAppData) ? [path.join(localAppData, 'ms-playwright')] : []),
  ];
  const tails = [
    ['chrome-linux', 'chrome'],
    ['chrome-linux64', 'chrome'],
    ['chrome-headless-shell-linux64', 'chrome-headless-shell'],
    ['chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'],
    ['chrome-mac-arm64', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'],
    ['chrome-headless-shell-mac-arm64', 'chrome-headless-shell'],
    ['chrome-win', 'chrome.exe'],
    ['chrome-win64', 'chrome.exe'],
  ];
  const out: string[] = [];
  for (const root of new Set(roots)) {
    if (!existsSync(root)) continue;
    let dirs: string[];
    try {
      dirs = readdirSync(root).filter((d) => /^chromium/.test(d)).sort().reverse();
    } catch {
      continue;
    }
    for (const dir of dirs)
      for (const tail of tails) out.push(path.join(root, dir, ...tail));
  }
  return out;
};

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
];

/** Existing browser candidates, preserving an explicit executable selection. */
export const chromiumCandidates = (env: Readonly<Record<string, string | undefined>>): string[] => {
  const explicit = env.POPOST_CHROME?.trim() || env.PLAYWRIGHT_CHROMIUM?.trim();
  return [...new Set(explicit ? [explicit] : [...SYSTEM_BROWSERS, ...playwrightCaches(env)])].filter(p => existsSync(p));
};

/** The first discovered executable; launch also verifies it and can try another installed browser. */
export const findChromium = (env: Readonly<Record<string, string | undefined>>): string | null => chromiumCandidates(env)[0] ?? null;

/**
 * `MAP * ~NOTFOUND`: no host name resolves. Pages are served by request interception (`offline.ts`), which never needs
 * DNS; this also closes what interception cannot see (`<link rel="preconnect">`, `dns-prefetch`).
 */
const OFFLINE = '--host-resolver-rules=MAP * ~NOTFOUND';
const LAUNCH_ARGS = ['--disable-gpu', '--font-render-hinting=none', OFFLINE];

/**
 * Video frames: the same pixels on every run. Software raster, sRGB, images decoded before they are drawn (never a
 * placeholder first), and every compositor stage finished before a screenshot.
 */
const FRAME_ARGS = [
  '--disable-gpu',
  '--font-render-hinting=none',
  '--force-color-profile=srgb',
  '--hide-scrollbars',
  '--mute-audio',
  '--disable-checker-imaging',
  '--disable-partial-raster',
  '--run-all-compositor-stages-before-draw',
  '--disable-gpu-vsync',
];

const ARGS: Readonly<Record<BrowserProfile, readonly string[]>> = {
  pages: LAUNCH_ARGS,
  frames: [...FRAME_ARGS, OFFLINE],
  // Unlimited frame scheduling can starve screenshot commits when CSS or a scene library keeps a ticker alive.
  // Both profiles keep Chrome's normal cadence; video time is still set explicitly by the engine.
  web: FRAME_ARGS,
};

/** Chrome's own limit on raster threads. */
const MAX_RASTER_THREADS = 4;

/**
 * The arguments of a launch. rasterThreads: for video frames, Chrome's raster threads from the CPU budget (1 to 4).
 * Chrome sizes its pools by the machine's processor count; under a CPU quota of one processor on 8, the render of the
 * showcase cost 33 s of Chrome's CPU and took 75 to 78 s with Chrome's own count, and 28.6 s and 61 s with one raster
 * thread. Pinned to one processor it makes no difference (51 s either way).
 */
export const chromiumArgs = (profile: BrowserProfile, o: { rasterThreads?: number } = {}): string[] => [
  ...ARGS[profile],
  ...(profile === 'frames' && o.rasterThreads !== undefined ? ['--num-raster-threads=' + Math.max(1, Math.min(MAX_RASTER_THREADS, Math.floor(o.rasterThreads)))] : []),
];

const DEFAULT_LAUNCH_TIMEOUT_MS = 30_000;
const DEFAULT_CLOSE_GRACE_MS = 1_000;

export interface LaunchChromiumOptions {
  rasterThreads?: number;
  /** Maximum time (ms) to launch and connect to each browser candidate. Defaults to 30 s. */
  launchTimeoutMs?: number;
  /** Grace period (ms) before escalating a stalled browser close to SIGTERM / SIGKILL. Defaults to 1 s. */
  closeGraceMs?: number;
}

interface OwnedBrowserProcess {
  readonly pid?: number;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  kill: (signal?: NodeJS.Signals | number) => boolean;
  once?: (event: 'exit' | 'close', listener: () => void) => unknown;
  removeListener?: (event: 'exit' | 'close', listener: () => void) => unknown;
}

export type OwnedBrowserServer = Pick<BrowserServer, 'close' | 'kill'> & {
  process?: () => OwnedBrowserProcess | null | undefined;
};

const safeCall = (fn: () => Promise<void>): Promise<boolean> => {
  try {
    return Promise.resolve(fn()).then(() => true, () => false);
  } catch {
    return Promise.resolve(false);
  }
};

const waitWithTimeout = async <T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((resolve) => { timer = setTimeout(() => resolve(fallback), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

const withDeadline = async <T>(promise: Promise<T>, ms: number, message: string, onTimeout?: () => void): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          onTimeout?.();
          reject(new Error(message));
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

const killOwnedServer = async (server: Pick<BrowserServer, 'kill'>, timeoutMs: number): Promise<void> => {
  await waitWithTimeout(safeCall(() => server.kill()), timeoutMs, false);
};

const sendSigterm = (proc: OwnedBrowserProcess): void => {
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  if (process.platform !== 'win32' && typeof proc.pid === 'number' && proc.pid > 0) {
    try {
      process.kill(-proc.pid, 'SIGTERM');
      return;
    } catch {
      // Fall back to ChildProcess.kill if the handle is not a process group leader or already exited.
    }
  }
  try {
    proc.kill('SIGTERM');
  } catch {
    // Already exited.
  }
};

const waitForCloseOrExit = (
  closeAttempt: Promise<boolean>,
  proc: OwnedBrowserProcess,
  ms: number,
  alreadyRejected: boolean,
): Promise<boolean> => {
  if (proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    let finished = false;
    let exited = false;
    let rejected = alreadyRejected;
    const finish = (closedCleanly: boolean): void => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      proc.removeListener?.('exit', onExit);
      proc.removeListener?.('close', onExit);
      resolve(closedCleanly);
    };
    const onExit = (): void => {
      exited = true;
      if (rejected) finish(false);
    };
    const timer = setTimeout(() => finish(false), ms);
    if (typeof proc.once === 'function') {
      proc.once('exit', onExit);
      proc.once('close', onExit);
    }
    if (!alreadyRejected) {
      void closeAttempt.then((ok) => {
        if (ok) finish(true);
        else {
          rejected = true;
          if (exited) finish(false);
        }
      });
    }
  });
};

/**
 * Owned browsers must not outlive their command: give graceful CDP close a grace period, escalate to SIGTERM on a live
 * process handle, and finally invoke `server.kill()` (bounded) so Playwright reaps the process tree and temp profile.
 */
export const closeOwnedBrowser = async (
  server: OwnedBrowserServer,
  graceMs = DEFAULT_CLOSE_GRACE_MS,
  killTimeoutMs = graceMs,
): Promise<void> => {
  let closeRejected = false;
  const closeAttempt = safeCall(() => server.close()).then((ok) => {
    if (!ok) closeRejected = true;
    return ok;
  });
  if (await waitWithTimeout(closeAttempt, graceMs, false)) return;
  const proc = server.process?.() ?? null;
  if (proc && proc.exitCode === null && proc.signalCode === null) {
    sendSigterm(proc);
    const sigtermGraceMs = Math.min(graceMs, 500);
    if (await waitForCloseOrExit(closeAttempt, proc, sigtermGraceMs, closeRejected)) return;
  }
  await killOwnedServer(server, killTimeoutMs);
};

export const launchChromium = async (
  env: Readonly<Record<string, string | undefined>>,
  profile: BrowserProfile = 'pages',
  o: LaunchChromiumOptions = {},
): Promise<Browser> => {
  const candidates = chromiumCandidates(env);
  if (!candidates.length)
    throw new BrowserUnavailableError(
      msg(
        'No Chrome, Edge or Chromium found. Install Google Chrome, or set POPOST_CHROME to a Chromium executable.',
        '没有找到 Chrome、Edge 或 Chromium。请安装 Google Chrome，或把 POPOST_CHROME 设为某个 Chromium 可执行文件。',
      ),
    );
  const launchTimeoutMs = o.launchTimeoutMs ?? DEFAULT_LAUNCH_TIMEOUT_MS;
  const closeGraceMs = o.closeGraceMs ?? DEFAULT_CLOSE_GRACE_MS;
  const failures: string[] = [];
  for (const executablePath of candidates) {
    let server: BrowserServer | undefined;
    try {
      const options = { executablePath, headless: true, args: chromiumArgs(profile, o) };
      const deadline = Date.now() + launchTimeoutMs;
      let launchTimedOut = false;
      const launchPromise = chromium.launchServer({ ...options, host: '127.0.0.1', timeout: launchTimeoutMs });
      // Kill a server that finishes launching after the deadline already rejected so it cannot orphan Chromium.
      launchPromise.then(
        (late) => {
          if (launchTimedOut) void killOwnedServer(late, closeGraceMs);
        },
        () => undefined,
      );
      server = await withDeadline(
        launchPromise,
        launchTimeoutMs,
        `Browser launch timed out after ${launchTimeoutMs}ms`,
        () => { launchTimedOut = true; },
      );

      const remainingMs = Math.max(1, deadline - Date.now());
      let connectTimedOut = false;
      const connectPromise = chromium.connect(server.wsEndpoint(), { timeout: remainingMs });
      connectPromise.then(
        (lateBrowser) => {
          if (connectTimedOut) void safeCall(() => lateBrowser.close());
        },
        () => undefined,
      );
      const browser = await withDeadline(
        connectPromise,
        remainingMs,
        `Browser connect timed out after ${launchTimeoutMs}ms`,
        () => { connectTimedOut = true; },
      );

      const ownedServer = server;
      let closing: Promise<void> | undefined;
      browser.close = () => (closing ??= closeOwnedBrowser(ownedServer, closeGraceMs));
      return browser;
    } catch (e) {
      if (server) await killOwnedServer(server, closeGraceMs);
      failures.push(executablePath + ': ' + (e instanceof Error ? e.message : String(e)).slice(0, 1500));
    }
  }
  throw new BrowserUnavailableError('Installed browsers could not start. This is a launch/runtime restriction, not proof that Chrome is missing. Install or select a compatible Chrome/Chromium using POPOST_CHROME and verify doctor plus a minimal render; keep the Popost production route. ' + failures.join('\n'));
};
