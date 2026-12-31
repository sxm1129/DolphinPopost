import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import path from 'node:path';
const mocks = vi.hoisted(() => ({ launch: vi.fn(), launchServer: vi.fn(), connect: vi.fn(), paths: new Set<string>(), unreadableRoots: new Set<string>(), readDirs: [] as string[], homedirThrows: false }));
vi.mock('node:fs', async importOriginal => ({
  ...await importOriginal<typeof import('node:fs')>(),
  existsSync: (p: string) => mocks.paths.has(p),
  readdirSync: (p: string) => {
    mocks.readDirs.push(p);
    if (mocks.unreadableRoots.has(p)) throw new Error('EACCES');
    return ['chromium-9999'];
  },
}));
vi.mock('node:os', async importOriginal => ({
  ...await importOriginal<typeof import('node:os')>(),
  homedir: () => {
    if (mocks.homedirThrows) throw new Error('homedir unavailable');
    return '/test-home';
  },
}));
vi.mock('playwright-core', () => ({ chromium: { launch: mocks.launch, launchServer: mocks.launchServer, connect: mocks.connect } }));
import { chromiumCandidates, closeOwnedBrowser, launchChromium } from '../src/render/browser';
const system = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const root = '/test-home/.cache/ms-playwright';
const cached = root + '/chromium-9999/chrome-headless-shell-linux64/chrome-headless-shell';
const makeProc = (pid = 4242) => {
  const emitter = new EventEmitter();
  return Object.assign(emitter, {
    pid,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    kill: vi.fn(() => true),
  });
};
beforeEach(() => { vi.resetAllMocks(); mocks.paths.clear(); mocks.unreadableRoots.clear(); mocks.readDirs.length = 0; mocks.homedirThrows = false; for (const p of [system, root, cached]) mocks.paths.add(p); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
describe('installed renderer recovery', () => {
  it('uses another installed browser after a broken system browser without changing the pipeline', async () => {
    const server = { wsEndpoint: () => 'ws://cached', close: vi.fn().mockResolvedValue(undefined), kill: vi.fn().mockResolvedValue(undefined) };
    const browser = { close: vi.fn() };
    mocks.launchServer.mockRejectedValueOnce(new Error('Library load denied')).mockResolvedValueOnce(server);
    mocks.connect.mockResolvedValueOnce(browser);
    expect(await launchChromium({})).toBe(browser);
    expect(mocks.launch).not.toHaveBeenCalled();
    expect(mocks.launchServer.mock.calls.map(c => c[0].executablePath)).toEqual([system, cached]);
    expect(mocks.launchServer.mock.calls[1]![0]).toMatchObject({ host: '127.0.0.1', timeout: 30_000 });
    await browser.close();
    expect(server.close).toHaveBeenCalledTimes(1);
    expect(server.kill).not.toHaveBeenCalled();
  });
  it('preserves an explicit executable instead of silently choosing another', async () => {
    mocks.launchServer.mockRejectedValue(new Error('EPERM'));
    await expect(launchChromium({ POPOST_CHROME: system })).rejects.toThrow('launch/runtime restriction');
    expect(mocks.launchServer).toHaveBeenCalledTimes(1);
  });
  it('ignores whitespace-only POPOST_CHROME / PLAYWRIGHT_CHROMIUM and trims padded explicit paths', () => {
    const pw = '/custom/pw-chromium';
    mocks.paths.add(pw);
    expect(chromiumCandidates({ POPOST_CHROME: '   ', PLAYWRIGHT_CHROMIUM: pw })).toEqual([pw]);
    expect(chromiumCandidates({ POPOST_CHROME: '   ', PLAYWRIGHT_CHROMIUM: '/missing-pw' })).toEqual([]);
    expect(chromiumCandidates({ POPOST_CHROME: ' \t ', PLAYWRIGHT_CHROMIUM: '   ' })).toEqual([system, cached]);
    expect(chromiumCandidates({ POPOST_CHROME: `  ${pw}  ` })).toEqual([pw]);
  });
  it('checks LOCALAPPDATA ms-playwright cache, deduplicates roots, and skips unreadable cache directories', () => {
    const localAppData = '/win-local-app-data';
    const winRoot = path.join(localAppData, 'ms-playwright');
    const winCached = path.join(winRoot, 'chromium-9999', 'chrome-win64', 'chrome.exe');
    const homeWinRoot = path.join('/test-home', 'AppData', 'Local', 'ms-playwright');
    const homeWinCached = path.join(homeWinRoot, 'chromium-9999', 'chrome-win64', 'chrome.exe');
    mocks.paths.clear();
    mocks.paths.add(winRoot);
    mocks.paths.add(winCached);
    expect(chromiumCandidates({ LOCALAPPDATA: `  ${localAppData}  ` })).toEqual([winCached]);
    expect(chromiumCandidates({ LOCALAPPDATA: '   ' })).toEqual([]);
    const explicit = '/custom/chrome';
    mocks.paths.add(explicit);
    expect(chromiumCandidates({ POPOST_CHROME: explicit, LOCALAPPDATA: localAppData })).toEqual([explicit]);
    mocks.paths.add(homeWinRoot);
    mocks.paths.add(homeWinCached);
    mocks.readDirs.length = 0;
    expect(chromiumCandidates({ LOCALAPPDATA: path.join('/test-home', 'AppData', 'Local') })).toEqual([homeWinCached]);
    expect(mocks.readDirs.filter((d) => d === homeWinRoot)).toHaveLength(1);
    mocks.unreadableRoots.add(homeWinRoot);
    expect(chromiumCandidates({ LOCALAPPDATA: localAppData })).toEqual([winCached]);
  });
  it('handles homedir() failures and ignores relative LOCALAPPDATA values', () => {
    const localAppData = '/win-local-app-data';
    const winRoot = path.join(localAppData, 'ms-playwright');
    const winCached = path.join(winRoot, 'chromium-9999', 'chrome-win64', 'chrome.exe');
    const relRoot = path.join('relative-cache', 'ms-playwright');
    const relCached = path.join(relRoot, 'chromium-9999', 'chrome-win64', 'chrome.exe');
    mocks.paths.clear();
    mocks.paths.add(system);
    mocks.paths.add(winRoot);
    mocks.paths.add(winCached);
    mocks.paths.add(relRoot);
    mocks.paths.add(relCached);
    mocks.homedirThrows = true;

    expect(chromiumCandidates({ LOCALAPPDATA: 'relative-cache' })).toEqual([system]);
    expect(chromiumCandidates({ LOCALAPPDATA: localAppData })).toEqual([system, winCached]);
    expect(mocks.readDirs).not.toContain(relRoot);
  });
  it('kills an owned frame browser when connecting fails before trying the next installed candidate', async () => {
    const first = { wsEndpoint: () => 'ws://first', kill: vi.fn().mockResolvedValue(undefined) };
    const second = { wsEndpoint: () => 'ws://second', close: vi.fn().mockResolvedValue(undefined), kill: vi.fn() };
    const browser = { close: vi.fn() };
    mocks.launchServer.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    mocks.connect.mockRejectedValueOnce(new Error('connect failed')).mockResolvedValueOnce(browser);
    expect(await launchChromium({}, 'frames')).toBe(browser);
    expect(first.kill).toHaveBeenCalledTimes(1);
    await browser.close();
    expect(second.close).toHaveBeenCalledTimes(1);
  });
  it('times out a hung pages launchServer and kills the server if it resolves late', async () => {
    vi.useFakeTimers();
    let resolveLate!: (s: { wsEndpoint: () => string; close: () => Promise<void>; kill: () => Promise<void> }) => void;
    const lateServer = { wsEndpoint: () => 'ws://late', close: vi.fn().mockResolvedValue(undefined), kill: vi.fn().mockResolvedValue(undefined) };
    mocks.launchServer.mockImplementationOnce(() => new Promise(resolve => { resolveLate = resolve; }));
    const launch = launchChromium({ POPOST_CHROME: system }, 'pages');
    const rejection = expect(launch).rejects.toThrow('Browser launch timed out after 30000ms');
    await vi.advanceTimersByTimeAsync(30_000);
    await rejection;
    resolveLate(lateServer);
    await vi.waitFor(() => expect(lateServer.kill).toHaveBeenCalledTimes(1));
  });
  it('times out a hung pages connect and kills the owned server before trying the next candidate', async () => {
    vi.useFakeTimers();
    const first = { wsEndpoint: () => 'ws://first', close: vi.fn().mockResolvedValue(undefined), kill: vi.fn().mockResolvedValue(undefined) };
    const second = { wsEndpoint: () => 'ws://second', close: vi.fn().mockResolvedValue(undefined), kill: vi.fn().mockResolvedValue(undefined) };
    const browser = { close: vi.fn() };
    mocks.launchServer.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    mocks.connect.mockImplementationOnce(() => new Promise(() => undefined)).mockResolvedValueOnce(browser);
    const run = launchChromium({}, 'pages', { launchTimeoutMs: 50, closeGraceMs: 10 });
    await vi.advanceTimersByTimeAsync(50);
    expect(await run).toBe(browser);
    expect(first.kill).toHaveBeenCalledTimes(1);
    expect(mocks.launchServer.mock.calls.map(c => c[0].executablePath)).toEqual([system, cached]);
  });
  it('escalates hung pages browser.close from graceful close to SIGTERM then server.kill', async () => {
    vi.useFakeTimers();
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const proc = makeProc(4242);
    const server = {
      wsEndpoint: () => 'ws://pages',
      process: () => proc,
      close: vi.fn(() => new Promise<void>(() => undefined)),
      kill: vi.fn().mockResolvedValue(undefined),
    };
    mocks.launchServer.mockResolvedValueOnce(server);
    mocks.connect.mockResolvedValueOnce({ close: vi.fn() });
    const browser = await launchChromium({ POPOST_CHROME: system }, 'pages', { closeGraceMs: 100 });
    let done = false;
    const closing = browser.close().then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(100);
    expect(done).toBe(false);
    expect(server.kill).not.toHaveBeenCalled();
    if (process.platform !== 'win32') expect(killSpy).toHaveBeenCalledWith(-4242, 'SIGTERM');
    else expect(proc.kill).toHaveBeenCalledWith('SIGTERM');
    await vi.advanceTimersByTimeAsync(100);
    await closing;
    expect(done).toBe(true);
    expect(server.kill).toHaveBeenCalledTimes(1);
  });
  it('stops cleanly when SIGTERM allows graceful close to complete cleanup', async () => {
    vi.useFakeTimers();
    const proc = makeProc(4343);
    let resolveClose!: () => void;
    const server = {
      process: () => proc,
      close: vi.fn(() => new Promise<void>(resolve => { resolveClose = resolve; })),
      kill: vi.fn().mockResolvedValue(undefined),
    };
    vi.spyOn(process, 'kill').mockImplementation(() => {
      queueMicrotask(() => {
        proc.signalCode = 'SIGTERM';
        proc.emit('exit');
        resolveClose();
      });
      return true;
    });
    const closing = closeOwnedBrowser(server, 200);
    await vi.advanceTimersByTimeAsync(200);
    await closing;
    expect(server.kill).not.toHaveBeenCalled();
  });
  it('bounds a hung server.kill so closeOwnedBrowser still completes deterministically', async () => {
    vi.useFakeTimers();
    const server = {
      close: vi.fn(() => new Promise<void>(() => undefined)),
      kill: vi.fn(() => new Promise<void>(() => undefined)),
    };
    const closing = closeOwnedBrowser(server, 20);
    await vi.advanceTimersByTimeAsync(40);
    await closing;
    expect(server.kill).toHaveBeenCalledTimes(1);
  });
  it('escalates immediately to SIGTERM then server.kill when close rejects while the process is still alive', async () => {
    vi.useFakeTimers();
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const proc = makeProc(4444);
    const server = {
      process: () => proc,
      close: vi.fn().mockRejectedValue(new Error('CDP transport dead')),
      kill: vi.fn().mockResolvedValue(undefined),
    };
    const closing = closeOwnedBrowser(server, 100);
    await vi.advanceTimersByTimeAsync(0);
    if (process.platform !== 'win32') expect(killSpy).toHaveBeenCalledWith(-4444, 'SIGTERM');
    else expect(proc.kill).toHaveBeenCalledWith('SIGTERM');
    await vi.advanceTimersByTimeAsync(100);
    await closing;
    expect(server.kill).toHaveBeenCalledTimes(1);
  });
});
