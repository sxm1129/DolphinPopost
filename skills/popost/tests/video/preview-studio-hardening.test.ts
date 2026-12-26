// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createActions, createStore, NO_EDIT } from '../../src/video/preview/shell/app';
import { createEditActions } from '../../src/video/preview/shell/edit/controller';
import { openExport } from '../../src/video/preview/shell/studio/export';
import { scriptPanel } from '../../src/video/preview/shell/studio/sidebar';
import { applySavedLayout, persistLayout, readStorage, request, writeStorage } from '../../src/video/preview/shell/studio/ui';
import type { PreviewState } from '../../src/video/preview/protocol';

const baseState = (): PreviewState => ({
  generation: 1,
  project: { dir: '/tmp/studio-test', name: 'Demo' },
  problems: [],
  resolved: {
    canvas: { width: 1080, height: 1920, fps: 30 },
    frames: 90,
    segments: [{ id: 's1', start: 0, end: 90, base: { color: '#000' } }],
    items: [],
    audio: [],
  } as unknown as PreviewState['resolved'],
  measure: null,
  referenceMeasure: null,
  score: null,
  notes: null,
  reference: null,
  messages: [],
  source: { tracks: [{ id: 'c1', type: 'caption', cues: [{ text: 'Hello line 1' }] }] },
  edit: { undo: 0, redo: 0, backup: false, render: { state: 'idle' } },
});

afterEach(() => {
  document.body.innerHTML = '';
  document.documentElement.style.cssText = '';
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Video Studio shell hardening', () => {
  it('keeps setRender monotonic so lagging HTTP running response cannot overwrite SSE done', async () => {
    const store = createStore({
      state: baseState(), frame: 0, playing: false, speed: 1, lang: 'zh', pinned: null, compare: false,
      muted: false, timeline: { layers: false, snapping: true }, overlays: { boxes: false, events: false, safe: false },
      connected: true, pageError: null, edit: NO_EDIT,
    });
    const actions = createActions(store);
    const edit = createEditActions(store, actions);

    edit.setRender({ state: 'done', frames: 90, seconds: 3, file: 'out.mp4', url: '/out.mp4', finished: 2000 });
    edit.setRender({ state: 'running', frame: 0, total: 90, started: 1500 });
    expect(store.get().edit.render?.state).toBe('done');

    // Toolbar edit.render() must also go through monotonic setRender.
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true, render: { state: 'running', frame: 0, total: 90, started: 1500 } }), { headers: { 'content-type': 'application/json' } })));
    await edit.render();
    expect(store.get().edit.render?.state).toBe('done');
  });

  it('guards video export against double-submit and sets aria-label on close button', async () => {
    const store = createStore({
      state: baseState(), frame: 0, playing: false, speed: 1, lang: 'zh', pinned: null, compare: false,
      muted: false, timeline: { layers: false, snapping: true }, overlays: { boxes: false, events: false, safe: false },
      connected: true, pageError: null, edit: NO_EDIT,
    });
    const actions = createActions(store);
    const edit = createEditActions(store, actions);

    let resolveRender!: (r: Response) => void;
    let renderCalls = 0;
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if (url === '/api/render') {
        renderCalls += 1;
        return new Promise<Response>((res) => { resolveRender = res; });
      }
      if (url === '/api/studio/draft-targets') {
        return Promise.resolve(new Response(JSON.stringify({ ok: true, result: { applications: [] } }), { headers: { 'content-type': 'application/json' } }));
      }
      return Promise.resolve(new Response(JSON.stringify({ ok: true, mode: 'paid' }), { headers: { 'content-type': 'application/json' } }));
    }));

    openExport(store, edit);
    const dialog = document.getElementById('studio-export')!;
    const closeBtn = dialog.querySelector<HTMLButtonElement>('.studio-export-header button')!;
    expect(closeBtn.getAttribute('aria-label')).toBe('关闭面板');

    const submitBtn = dialog.querySelector<HTMLButtonElement>('button.primary')!;
    submitBtn.click();
    submitBtn.click();
    expect(renderCalls).toBe(1);
    expect(submitBtn.disabled).toBe(true);

    resolveRender(new Response(JSON.stringify({ ok: true, render: { state: 'done', frames: 90, seconds: 3, file: 'out.mp4', url: '/out.mp4', finished: 3000 } }), { headers: { 'content-type': 'application/json' } }));
    await new Promise((r) => setTimeout(r, 20));
    expect(submitBtn.disabled).toBe(false);
    closeBtn.click();
    expect(document.getElementById('studio-export')).toBeNull();
  });

  it('shows scriptCopied toast instead of sourceChanged and handles non-JSON errors + narrow layout safely', async () => {
    const msgEl = document.createElement('div');
    msgEl.id = 'studio-message';
    document.body.append(msgEl);

    const store = createStore({
      state: baseState(), frame: 0, playing: false, speed: 1, lang: 'zh', pinned: null, compare: false,
      muted: false, timeline: { layers: false, snapping: true }, overlays: { boxes: false, events: false, safe: false },
      connected: true, pageError: null, edit: NO_EDIT,
    });
    const actions = createActions(store);
    const edit = createEditActions(store, actions);

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const panel = scriptPanel({ store, actions, edit, meta: { hash: '', slots: [], versions: [], comments: [] }, refresh: () => undefined });
    const copyBtn = Array.from(panel.querySelectorAll('button')).find((b) => b.textContent?.includes('复制修改后的文稿'))!;
    copyBtn.click();
    await new Promise((r) => setTimeout(r, 10));
    expect(writeText).toHaveBeenCalledWith('Hello line 1');
    expect(msgEl.textContent).toBe('文稿已复制');

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('Bad Gateway', { status: 502 })));
    await expect(request('/api/render', {})).rejects.toThrow('Request failed: 502');

    const mem = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: string) => { mem.set(k, v); },
      removeItem: (k: string) => { mem.delete(k); },
    });
    document.documentElement.style.setProperty('--left-width', '320px');
    document.documentElement.style.setProperty('--right-width', '280px');
    document.documentElement.style.setProperty('--timeline-height', '220px');
    persistLayout();
    applySavedLayout(true);
    expect(document.documentElement.style.getPropertyValue('--left-width')).toBe('');
    expect(document.documentElement.style.getPropertyValue('--right-width')).toBe('');
    expect(document.documentElement.style.getPropertyValue('--timeline-height')).toBe('220px');
    // Resizing timeline in narrow mode must NOT clobber saved wide panel widths.
    document.documentElement.style.setProperty('--timeline-height', '200px');
    persistLayout();
    applySavedLayout(false);
    expect(document.documentElement.style.getPropertyValue('--left-width')).toBe('320px');
    expect(document.documentElement.style.getPropertyValue('--right-width')).toBe('280px');
    expect(document.documentElement.style.getPropertyValue('--timeline-height')).toBe('200px');

    vi.stubGlobal('localStorage', {
      getItem: () => { throw new DOMException('blocked', 'SecurityError'); },
      setItem: () => { throw new DOMException('blocked', 'SecurityError'); },
    });
    expect(readStorage('k')).toBeNull();
    expect(() => writeStorage('k', 'v')).not.toThrow();
    vi.unstubAllGlobals();
  });
});
