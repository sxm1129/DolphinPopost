import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConflictError } from './contracts';
import type { CloudAdapter, CloudStatus, HostParams, Notice } from './contracts';
import { createEditorController } from './app';
import { DOC, FakeFrame, FakeStore, flush } from './app/fakes';
import { createIdSource } from './core/ids';
import { parseIndex } from './core/source';
import { createFrameController } from './frame';
import { resetDoc } from './frame/test-dom';
import { blobPreview } from './storage/library';
import { App } from './ui/App';
import { CloudButton } from './ui/CloudButton';
import { I18nProvider } from './ui/i18n';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PARAMS: HostParams = { popost: true, file: 'p1.html', ratio: null, lang: 'en', name: null, embedded: true, theme: null, store: 'browser' };

async function setupController(opts: { mode?: 'browser' | 'local' } = {}) {
  const store = new FakeStore(DOC);
  if (opts.mode) store.mode = opts.mode;
  const frame = new FakeFrame();
  const c = createEditorController({
    store,
    frame,
    params: PARAMS,
    schedule: (fn) => queueMicrotask(fn),
  });
  const notices: Notice[] = [];
  c.onNotice((n) => notices.push(n));
  await c.start();
  c.attachFrame(document.createElement('iframe'));
  await flush();
  return { c, store, frame, notices };
}

function fakeIframe(doc: Document | null, hold = false) {
  const target = new EventTarget();
  const f = Object.assign(target, {
    contentDocument: doc,
    srcs: [] as string[],
    fire: () => target.dispatchEvent(new Event('load')),
  });
  Object.defineProperty(f, 'src', {
    set(v: string) {
      f.srcs.push(v);
      if (!hold) queueMicrotask(() => target.dispatchEvent(new Event('load')));
    },
  });
  return f as unknown as HTMLIFrameElement & { srcs: string[]; fire: () => void };
}

const makeIndex = () => parseIndex(DOC, createIdSource());

describe('EDC-P2-03: App restore-draft postMessage guard', () => {
  const origParent = window.parent;
  const origParams = window.__POPOST_PARAMS__;
  const hostWin = {} as Window;
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    (window as unknown as { happyDOM: { setURL(u: string): void } }).happyDOM.setURL('http://localhost/editor.html');
    Object.defineProperty(window, 'parent', { configurable: true, value: hostWin });
    delete window.__POPOST_PARAMS__;
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    Object.defineProperty(window, 'parent', { configurable: true, value: origParent });
    if (origParams === undefined) delete window.__POPOST_PARAMS__;
    else window.__POPOST_PARAMS__ = origParams;
  });

  const dispatchDraft = (id: unknown, html: string) => {
    window.dispatchEvent(
      new MessageEvent('message', {
        source: hostWin,
        origin: window.location.origin,
        data: { source: 'popost-workspace', type: 'restore-draft', id, html },
      }),
    );
  };

  it('rejects null===null when hostProject() is null and accepts only matching project id', async () => {
    const { c } = await setupController();
    const injected = DOC.replace('Hello', 'InjectedDraft');
    await act(async () => {
      root.render(createElement(App, { controller: c, lang: 'en' }));
    });

    await act(async () => {
      dispatchDraft(null, injected);
    });
    expect(c.index().source).toBe(DOC);

    window.__POPOST_PARAMS__ = '?tools=1&store=host&file=p1.html';
    await act(async () => {
      dispatchDraft(null, injected);
      dispatchDraft('other-project', injected);
    });
    expect(c.index().source).toBe(DOC);

    await act(async () => {
      dispatchDraft('p1', injected);
    });
    expect(c.index().source).toBe(injected);
    c.dispose();
  });
});

describe('EDC-P2-04: resetToInitial serialization and staleness guards', () => {
  it('serializes behind save and bails when save transitions to conflict', async () => {
    const { c, store, notices } = await setupController({ mode: 'local' });
    let releaseSave!: () => void;
    store.saveGate = new Promise((r) => (releaseSave = r));
    store.saveError = new ConflictError('stale');
    const initialSpy = vi.spyOn(store, 'initial');
    const titleId = c.index().order.find((id) => c.index().elements.get(id)?.tag === 'h1')!;
    c.apply({ kind: 'setStyle', id: titleId, props: { color: 'blue' } });
    const modified = c.index().source;

    const saveP = c.save();
    const resetP = c.resetToInitial();
    await flush();
    expect(initialSpy).not.toHaveBeenCalled();

    releaseSave();
    await Promise.all([saveP, resetP]);
    expect(c.getSnapshot().conflict).toBe(true);
    expect(initialSpy).not.toHaveBeenCalled();
    expect(c.index().source).toBe(modified);
    expect(notices.some((n) => n.key === 'resetDone')).toBe(false);

    // Calling resetToInitial while already in conflict also bails immediately.
    await c.resetToInitial();
    expect(initialSpy).not.toHaveBeenCalled();
    c.dispose();
  });

  it('bails when loadGen advances or editor is disposed while store.initial() is pending', async () => {
    // 1. reload() is serialized behind resetToInitial().
    const env0 = await setupController();
    let resolveSerialized!: () => void;
    const loadSpy = vi.spyOn(env0.store, 'load');
    env0.store.initial = () =>
      new Promise((res) => {
        resolveSerialized = () => res({ content: DOC, available: true, reliable: true, source: 'test', createdAt: '' });
      });
    const resetQueued = env0.c.resetToInitial();
    await flush();
    const reloadQueued = env0.c.reload();
    await flush();
    expect(loadSpy).not.toHaveBeenCalled();
    resolveSerialized();
    await Promise.all([resetQueued, reloadQueued]);
    expect(loadSpy).toHaveBeenCalledTimes(1);
    env0.c.dispose();

    // 2. Concurrent start() advances loadGen while store.initial() is in flight: reset must bail.
    const env1 = await setupController();
    const freshDoc = DOC.replace('Hello', 'Reloaded');
    let resolveInitial!: () => void;
    env1.store.initial = () =>
      new Promise((res) => {
        resolveInitial = () => res({ content: DOC, available: true, reliable: true, source: 'test', createdAt: '' });
      });
    const resetP = env1.c.resetToInitial();
    await flush();
    env1.store.content = freshDoc;
    await env1.c.start();
    resolveInitial();
    await resetP;
    expect(env1.c.index().source).toBe(freshDoc);
    expect(env1.notices.some((n) => n.key === 'resetDone')).toBe(false);
    env1.c.dispose();

    // 3. Rejected store.initial() after dispose emits no notice.
    const env2 = await setupController();
    let rejectInitial!: (err: Error) => void;
    env2.store.initial = () =>
      new Promise((_res, rej) => {
        rejectInitial = rej;
      });
    const resetErrP = env2.c.resetToInitial();
    await flush();
    env2.c.dispose();
    rejectInitial(new Error('late failure'));
    await resetErrP;
    expect(env2.notices).toHaveLength(0);
  });
});

describe('EDC-P2-05: preview blob URL revocation and timer cleanup', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    (window as unknown as { happyDOM: { setURL(u: string): void } }).happyDOM.setURL('http://localhost/frame');
    resetDoc(`<section class="slide" data-pp-id="n1"><p data-pp-id="n2" data-pp-sel="text">x</p></section>`);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('revokes superseded URLs across 50 mounts, revokes active URL on dispose, and clears all TTL timers', async () => {
    let seq = 0;
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:test-${++seq}`);
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const fc = createFrameController({ store: { preview: blobPreview } });
    const idx = makeIndex();
    const iframe = fakeIframe(document);

    for (let i = 1; i <= 50; i++) {
      await fc.mount(iframe, idx, { currentPageId: null });
      expect(revoke).toHaveBeenCalledTimes(i - 1);
      if (i > 1) expect(revoke).toHaveBeenLastCalledWith(`blob:test-${i - 1}`);
    }

    expect(revoke).not.toHaveBeenCalledWith('blob:test-50');
    fc.dispose();
    expect(revoke).toHaveBeenCalledTimes(50);
    expect(revoke).toHaveBeenLastCalledWith('blob:test-50');

    vi.advanceTimersByTime(600_000);
    expect(revoke).toHaveBeenCalledTimes(50);
  });

  it('revokes late-resolving superseded preview URLs and URLs whose frame doc is inaccessible', async () => {
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    let resolveFirst!: (url: string) => void;
    let call = 0;
    const preview = vi.fn(() => {
      call += 1;
      if (call === 1) return new Promise<string>((r) => (resolveFirst = r));
      return Promise.resolve(`blob:call-${call}`);
    });
    const fc = createFrameController({ store: { preview } });
    const idx = makeIndex();

    const p1 = fc.mount(fakeIframe(document), idx, { currentPageId: null });
    await Promise.resolve();
    const p2 = fc.mount(fakeIframe(document), idx, { currentPageId: null });
    await p2;
    resolveFirst('blob:stale-1');
    await p1;
    expect(revoke).toHaveBeenCalledWith('blob:stale-1');
    expect(revoke).not.toHaveBeenCalledWith('blob:call-2');

    await expect(fc.mount(fakeIframe(null), idx, { currentPageId: null })).rejects.toThrow(/same-origin/);
    expect(revoke).toHaveBeenCalledWith('blob:call-2');
    expect(revoke).toHaveBeenCalledWith('blob:call-3');
    fc.dispose();
  });
});

describe('EDC-P2-07: CloudButton synchronous double-click guard', () => {
  const LINK = 'https://popost.ai/workspace/device?code=CCCC-3333';
  const CONNECT = { authorizeUrl: LINK, userCode: 'CCCC-3333', expiresAt: '2026-12-02T12:10:00Z' };
  const base: CloudStatus = { ok: true, mode: 'anonymous', state: 'idle', dirty: true };
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    vi.useFakeTimers();
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    vi.stubGlobal('open', vi.fn(() => ({ location: { href: '' }, opener: 'x', close: vi.fn() })));
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('prevents duplicate tabs and requests on rapid double-click for start() and push(), while keeping LOGIN_REQUIRED handoff working', async () => {
    let releaseStart!: () => void;
    const saveLocal = vi.fn(async () => true);
    const anonCloud: CloudAdapter = {
      mode: 'anonymous',
      status: async () => base,
      start: vi.fn(async () => {
        await new Promise<void>((r) => (releaseStart = r));
        return { connected: false as const, ...CONNECT };
      }),
      push: vi.fn(async () => base),
    };
    await act(async () => {
      root.render(createElement(I18nProvider, { lang: 'en', children: createElement(CloudButton, { cloud: anonCloud, saveState: 'saved', saveLocal }) }));
    });
    const saveBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Save to Cloud'))!;
    await act(async () => {
      saveBtn.click();
      saveBtn.click();
    });
    expect(window.open).toHaveBeenCalledTimes(1);
    expect(saveLocal).toHaveBeenCalledTimes(1);
    expect(anonCloud.start).toHaveBeenCalledTimes(1);
    await act(async () => {
      releaseStart();
    });

    // Keyed push double-click + LOGIN_REQUIRED handoff to start()
    let releasePush!: () => void;
    const keyedSave = vi.fn(async () => true);
    const keyedCloud: CloudAdapter = {
      mode: 'keyed',
      status: async () => ({ ...base, mode: 'keyed' }),
      start: vi.fn(async () => ({ connected: false as const, ...CONNECT })),
      push: vi.fn(async () => {
        await new Promise<void>((r) => (releasePush = r));
        return { ...base, ok: false, error: { code: 'LOGIN_REQUIRED', message: 'login' } };
      }),
    };
    await act(async () => {
      root.render(createElement(I18nProvider, { lang: 'en', children: createElement(CloudButton, { cloud: keyedCloud, saveState: 'dirty', saveLocal: keyedSave }) }));
    });
    const syncBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Sync now'))!;
    await act(async () => {
      syncBtn.click();
      syncBtn.click();
    });
    expect(keyedSave).toHaveBeenCalledTimes(1);
    expect(keyedCloud.push).toHaveBeenCalledTimes(1);
    await act(async () => {
      releasePush();
    });
    expect(keyedCloud.start).toHaveBeenCalledTimes(1);
  });
});

describe('EDC-P2-08: publish-editor.mjs rollback and cleanup', () => {
  it('cleans temp dir on copy failure, restores backup on swap/verify failure, and preserves backup if rollback fails', async () => {
    const fsMod = (await import(/* @vite-ignore */ 'node:' + 'fs')) as {
      mkdtempSync(prefix: string): string;
      mkdirSync(path: string, opts?: { recursive?: boolean }): void;
      writeFileSync(file: string, data: string | Uint8Array): void;
      readFileSync(file: string, enc?: string): string | Uint8Array;
      existsSync(file: string): boolean;
      renameSync(oldPath: string, newPath: string): void;
      rmSync(file: string, opts?: { recursive?: boolean; force?: boolean }): void;
      readdirSync(dir: string): string[];
    };
    const osMod = (await import(/* @vite-ignore */ 'node:' + 'os')) as { tmpdir(): string };
    const pathMod = (await import(/* @vite-ignore */ 'node:' + 'path')) as {
      join(...parts: string[]): string;
      resolve(...parts: string[]): string;
    };
    const urlMod = (await import(/* @vite-ignore */ 'node:' + 'url')) as { pathToFileURL(p: string): URL };
    const cwd = (globalThis as { process?: { cwd(): string } }).process?.cwd() ?? '';
    const candidate = [
      pathMod.resolve(cwd, 'scripts/publish-editor.mjs'),
      pathMod.resolve(cwd, '../../scripts/publish-editor.mjs'),
    ].find((p) => fsMod.existsSync(p));
    if (!candidate) throw new Error(`scripts/publish-editor.mjs not found from cwd=${cwd}`);
    const scriptUrl = urlMod.pathToFileURL(candidate).href;
    const { publishFiles } = (await import(/* @vite-ignore */ scriptUrl)) as {
      publishFiles(target: string, fileMap: Map<string, Uint8Array>, fsImpl?: typeof fsMod): void;
    };

    const makeCase = () => {
      const dir = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), 'popost-pub-test-'));
      const target = pathMod.join(dir, 'canvas');
      fsMod.mkdirSync(target, { recursive: true });
      fsMod.writeFileSync(pathMod.join(target, 'index.html'), 'old-v1');
      const files = new Map<string, Uint8Array>([
        ['index.html', new TextEncoder().encode('new-v2')],
        ['app.js', new TextEncoder().encode('console.log(2);')],
      ]);
      return { dir, target, files };
    };

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      // 1. Copy failure cleans tmp and leaves target intact.
      const c1 = makeCase();
      try {
        let writes = 0;
        const copyFailFs = {
          ...fsMod,
          writeFileSync(file: string, data: string | Uint8Array) {
            if (++writes === 2) throw new Error('disk full');
            fsMod.writeFileSync(file, data);
          },
        };
        expect(() => publishFiles(c1.target, c1.files, copyFailFs)).toThrow('disk full');
        expect(fsMod.readFileSync(pathMod.join(c1.target, 'index.html'), 'utf8')).toBe('old-v1');
        expect(fsMod.readdirSync(c1.dir)).toEqual(['canvas']);
      } finally {
        fsMod.rmSync(c1.dir, { recursive: true, force: true });
      }

      // 2. Swap renameSync(tmp, target) failure restores old -> target and removes tmp.
      const c2 = makeCase();
      try {
        let renames = 0;
        const swapFailFs = {
          ...fsMod,
          renameSync(oldPath: string, newPath: string) {
            if (++renames === 2) throw new Error('swap failed');
            fsMod.renameSync(oldPath, newPath);
          },
        };
        expect(() => publishFiles(c2.target, c2.files, swapFailFs)).toThrow('swap failed');
        expect(fsMod.readFileSync(pathMod.join(c2.target, 'index.html'), 'utf8')).toBe('old-v1');
        expect(fsMod.readdirSync(c2.dir)).toEqual(['canvas']);
      } finally {
        fsMod.rmSync(c2.dir, { recursive: true, force: true });
      }

      // 3. Swap failure + rollback failure preserves old backup rather than deleting it.
      const c3 = makeCase();
      try {
        let renames = 0;
        const bothFailFs = {
          ...fsMod,
          renameSync(oldPath: string, newPath: string) {
            renames += 1;
            if (renames === 2) throw new Error('swap failed');
            if (renames === 3) throw new Error('restore failed');
            fsMod.renameSync(oldPath, newPath);
          },
        };
        expect(() => publishFiles(c3.target, c3.files, bothFailFs)).toThrow('swap failed');
        const entries = fsMod.readdirSync(c3.dir);
        const backup = entries.find((e) => e.startsWith('canvas.old-'));
        expect(backup).toBeDefined();
        expect(entries.some((e) => e.startsWith('canvas.tmp-'))).toBe(false);
        expect(fsMod.readFileSync(pathMod.join(c3.dir, backup!, 'index.html'), 'utf8')).toBe('old-v1');
      } finally {
        fsMod.rmSync(c3.dir, { recursive: true, force: true });
      }

      // 4. Post-rename hash mismatch rolls back target to old-v1 and cleans tmp.
      const c4 = makeCase();
      try {
        let reads = 0;
        const verifyFailFs = {
          ...fsMod,
          readFileSync(file: string, enc?: string) {
            const out = fsMod.readFileSync(file, enc);
            reads += 1;
            // First 2 reads verify tmp writes; 3rd read is post-rename verification on target.
            if (reads === 3) return new TextEncoder().encode('corrupted');
            return out;
          },
        };
        expect(() => publishFiles(c4.target, c4.files, verifyFailFs)).toThrow(/post-rename verification failed/);
        expect(fsMod.readFileSync(pathMod.join(c4.target, 'index.html'), 'utf8')).toBe('old-v1');
        expect(fsMod.readdirSync(c4.dir)).toEqual(['canvas']);
      } finally {
        fsMod.rmSync(c4.dir, { recursive: true, force: true });
      }

      // 5. Happy path publishes new files and leaves no tmp or old directories.
      const c5 = makeCase();
      try {
        publishFiles(c5.target, c5.files, fsMod);
        expect(fsMod.readFileSync(pathMod.join(c5.target, 'index.html'), 'utf8')).toBe('new-v2');
        expect(fsMod.readFileSync(pathMod.join(c5.target, 'app.js'), 'utf8')).toBe('console.log(2);');
        expect(fsMod.readdirSync(c5.dir)).toEqual(['canvas']);
      } finally {
        fsMod.rmSync(c5.dir, { recursive: true, force: true });
      }
    } finally {
      errSpy.mockRestore();
    }
  });
});
