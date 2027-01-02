import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { STATIC_CSP } from './app/static-html';
import { cleanSrcset } from './core/url-sanitize';
import { compileProject, scopedCSS } from './storage/compile';
import type { CompileEnv } from './storage/compile';

const mockState = vi.hoisted(() => ({
  toSvg: vi.fn<() => Promise<string>>(),
  files: new Map<string, string>(),
}));

vi.mock('html-to-image', () => ({
  toSvg: () => mockState.toSvg(),
  toCanvas: vi.fn(),
}));

vi.mock('jszip', () => ({
  default: class FakeZip {
    file(name: string, content: string): void {
      mockState.files.set(name, content);
    }
    async generateAsync(): Promise<Blob> {
      return new Blob(['zip'], { type: 'application/zip' });
    }
  },
}));

import { exportDeck } from './export-deck';

const ORIGIN = 'http://127.0.0.1:9';

describe('r4 export-deck hardening (EDC-OPT-03)', () => {
  const origCreateObjectURL = URL.createObjectURL;
  const origRevokeObjectURL = URL.revokeObjectURL;
  const origOffsetWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth');
  const origOffsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight');

  beforeEach(() => {
    mockState.files.clear();
    mockState.toSvg.mockReset();
    Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 100 });
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => 100 });
    URL.createObjectURL = vi.fn(() => 'blob:mock-export');
    URL.revokeObjectURL = vi.fn();

    const origCreate = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation((tagName: string, options?: ElementCreationOptions) => {
      const el = origCreate(tagName, options);
      if (tagName.toLowerCase() === 'iframe') {
        const frame = el as HTMLIFrameElement;
        let parsed: Document | null = null;
        Object.defineProperty(frame, 'contentDocument', {
          configurable: true,
          get: () => {
            if (!parsed) {
              parsed = new DOMParser().parseFromString(frame.srcdoc, 'text/html');
              Object.defineProperty(parsed, 'images', { configurable: true, value: [] });
              Object.defineProperty(parsed, 'fonts', { configurable: true, value: { ready: Promise.resolve() } });
            }
            return parsed;
          },
        });
      }
      return el;
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    if (origOffsetWidth) Object.defineProperty(HTMLElement.prototype, 'offsetWidth', origOffsetWidth);
    else delete (HTMLElement.prototype as { offsetWidth?: number }).offsetWidth;
    if (origOffsetHeight) Object.defineProperty(HTMLElement.prototype, 'offsetHeight', origOffsetHeight);
    else delete (HTMLElement.prototype as { offsetHeight?: number }).offsetHeight;
    URL.createObjectURL = origCreateObjectURL;
    URL.revokeObjectURL = origRevokeObjectURL;
    document.querySelectorAll('iframe').forEach((el) => el.remove());
  });

  it('revokes download blob URL after 60s rather than 3s and injects STATIC_CSP when local=false', async () => {
    vi.useFakeTimers();
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const html =
      '<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src *"></head>' +
      '<body><div class="slide">Hello</div></body></html>';

    const run = exportDeck({ html, name: 'demo', pages: [0], format: 'html', scale: 1 }, () => {}, false);
    await vi.runAllTicks();
    await vi.advanceTimersByTimeAsync(0);
    await run;

    const exported = mockState.files.get('demo-1.html') ?? '';
    expect(exported).toContain(STATIC_CSP);
    expect(exported).not.toContain('default-src *');
    expect(exported.match(/http-equiv="Content-Security-Policy"/gi)).toHaveLength(1);
    expect(clickSpy).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(3_000);
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(56_999);
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:mock-export');
  });

  it('handles malformed percent-encoding in SVG data URIs without throwing URIError', async () => {
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const html = '<!doctype html><html><head></head><body><div class="slide">Hi</div></body></html>';

    mockState.toSvg.mockResolvedValueOnce('data:image/svg+xml;charset=utf-8,<svg xmlns="http://www.w3.org/2000/svg"><text>100%</text></svg>');
    await exportDeck({ html, name: 'pct', pages: [0], format: 'svg', scale: 2 }, () => {}, false);
    const svgOut = mockState.files.get('pct-1.svg') ?? '';
    expect(svgOut).toContain('100%');
    expect(svgOut).toContain('width="200"');
    expect(svgOut).toContain('height="200"');

    mockState.toSvg.mockResolvedValueOnce('data:image/svg+xml;charset=utf-8,%ZZ');
    await expect(exportDeck({ html, name: 'bad', pages: [0], format: 'svg', scale: 1 }, () => {}, false)).rejects.toThrow(
      'Invalid SVG export',
    );
  });
});

describe('r4 browser-storage sticky failure (EDC-OPT-04)', () => {
  beforeEach(() => {
    globalThis.indexedDB = new IDBFactory();
    localStorage.clear();
  });

  it('does not clear an earlier key write failure when an unrelated key succeeds', async () => {
    vi.resetModules();
    const s = await import('./storage/browser-storage');
    await s.initStorage();

    const spy = vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementationOnce(() => {
      throw new Error('disk full');
    });
    s.writeStored('keyA', 1);
    await expect(s.flushStorage()).rejects.toThrow('disk full');
    spy.mockRestore();

    // Unrelated key succeeds, but keyA's failure must remain sticky.
    s.writeStored('keyB', 2);
    await expect(s.flushStorage()).rejects.toThrow('disk full');

    // Retrying the failed key clears its failure state.
    s.writeStored('keyA', 3);
    await expect(s.flushStorage()).resolves.toBeUndefined();
  });
});

describe('r4 compile splitSrcset reuse', () => {
  it('keeps data:, 1x intact while rewriting subsequent local candidates and rejecting external URLs', async () => {
    const env: CompileEnv = {
      origin: ORIGIN,
      fetchStylesheet: async () => {
        throw new Error('unexpected stylesheet fetch');
      },
    };
    const html =
      '<html><head></head><body><div class="post"><img srcset="data:, 1x, a.png 2x"></div></body></html>';
    const out = await compileProject(
      { pages: [{ id: 'p1', width: 1080, height: 1350, htmlPath: 'pages/p1.html', html }] },
      env,
    );
    const img = new DOMParser().parseFromString(out, 'text/html').querySelector('img');
    expect(img?.getAttribute('srcset')).toBe('data:, 1x, ../pages/a.png 2x');

    const evilHtml =
      '<html><head></head><body><div class="post"><img srcset="data:, https://evil.test/x.png 2x"></div></body></html>';
    await expect(
      compileProject({ pages: [{ id: 'p1', width: 1080, height: 1350, htmlPath: 'pages/p1.html', html: evilHtml }] }, env),
    ).rejects.toThrow('本地工程不能依赖站外资源，请先导入图片和字体。');
  });
});

describe('r5 audit closure (P2-3, P2-9)', () => {
  it('P2-3: skips unquoted url(...) arguments in scanForCssImport while still rejecting real @import rules', () => {
    const root = document.createElement('div');
    for (const safeCss of [
      'div { background-image: url(../assets/@import.png); }',
      'div { background-image: URL( ../assets/@import.png ); }',
      'div { background-image: url(../assets/a\\)@import.png); }',
      'div { background-image: url(../assets/a/*@import*/.png); }',
      'div { background-image: u\\72 l(../assets/@import.png); }',
    ]) {
      const out = scopedCSS(safeCss, root);
      expect(out, safeCss).toContain('@scope {');
    }

    for (const badCss of [
      'div { background-image: url(../assets/@import.png); } @import "a.css";',
      'div { background-image: url(../assets/@import.png); } @\\69 mport "a.css";',
      'div { background-image: url(../assets/@import.png); } @im/**/port "a.css";',
      'div { background-image: url("a.png"); } @import "b.css";',
      '@import url(../assets/@import.png);',
    ]) {
      expect(() => scopedCSS(badCss, root), badCss).toThrow('暂不支持 CSS @import 规则');
    }
  });

  it('P2-9: decodes HTML entities and strips control/whitespace chars before data: detection in splitSrcset', () => {
    for (const bad of [
      'data&#58;text/html,<script>alert(1)</script> 1x',
      'data&#x3a;text/html,<script>alert(1)</script> 1x',
      'data&colon;text/html,<script>alert(1)</script> 1x',
      'd&#x09;ata&#58;text/html,<script>alert(1)</script> 1x',
      '\x01data&#58;text/html,<script>alert(1)</script> 1x',
      '&#x20;data&#58;text/html,<script>alert(1)</script> 1x',
      'data&#58text/html,<script>alert(1)</script> 1x',
    ]) {
      expect(cleanSrcset(bad), bad).toEqual({ changed: true, value: '' });
    }

    expect(cleanSrcset('data&#58;text/html,<script>alert(1)</script> 1x, ok.png 2x')).toEqual({
      changed: true,
      value: 'ok.png 2x',
    });
    expect(cleanSrcset('data:image/png;base64,AA 1x, data&#58;text/html,<script>1</script> 2x, ok.png 3x')).toEqual({
      changed: true,
      value: 'data:image/png;base64,AA 1x, ok.png 3x',
    });
  });
});
