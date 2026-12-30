import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeStaticHtml, STATIC_CSP } from './app/static-html';
import { EXPORT_STAGE_TIMEOUT_MS, inlineStandaloneDocument, loadExportStage, prepareLocalStageHtml } from './export-deck';

describe('prepareLocalStageHtml', () => {
  it('replaces STATIC_CSP injected by makeStaticHtml with a single local export CSP allowing style-src self', () => {
    const input = makeStaticHtml(
      '<!DOCTYPE html><html><head><link rel="stylesheet" href="../css/custom.css"></head><body><div class="slide">Hi</div></body></html>',
    );
    expect(input).toContain(STATIC_CSP);

    const staged = prepareLocalStageHtml(input, 'http://127.0.0.1:4173');
    const cspMatches = staged.match(/http-equiv="Content-Security-Policy"/gi) ?? [];
    expect(cspMatches).toHaveLength(1);
    expect(staged).toContain('data-pp-export-csp="1"');
    expect(staged).toContain("style-src 'self' 'unsafe-inline'");
    expect(staged).not.toContain(STATIC_CSP);
    expect(staged).toContain('<base href="http://127.0.0.1:4173/pages/">');
    expect(staged).toContain('href="../css/custom.css"');
  });

  it('preserves DOCTYPE before html/head even when input omits <head>', () => {
    const staged = prepareLocalStageHtml(
      '<!DOCTYPE html><div class="slide">No head</div>',
      'http://127.0.0.1:4173',
    );
    expect(staged.startsWith('<!DOCTYPE html>\n<html><head>')).toBe(true);
    expect(staged).toContain('<base href="http://127.0.0.1:4173/pages/">');
    expect(staged).toContain('data-pp-export-csp="1"');
  });
});

describe('inlineStandaloneDocument', () => {
  it('inlines local stylesheets into <style> (CSP-safe) and never rewrites absolute external URLs', async () => {
    const doc = new DOMParser().parseFromString(
      `<!doctype html><html><head>
        <meta http-equiv="Content-Security-Policy" content="${STATIC_CSP}">
        <link rel="stylesheet" href="../css/theme.css">
      </head><body>
        <div class="slide" style="background-image:url('../assets/bg.png')">
          <img id="local" src="../assets/hero.png">
          <svg><image xlink:href="../assets/hero.png" width="10" height="10"></image></svg>
          <img id="remote" src="https://cdn.example.com/assets/logo.png">
        </div>
      </body></html>`,
      'text/html',
    );
    const requested: string[] = [];
    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input);
      requested.push(url);
      if (url === 'http://127.0.0.1:4173/css/theme.css') {
        return new Response("@font-face{src:url('../fonts/demo.woff2');}.slide{color:red}", {
          headers: { 'content-type': 'text/css' },
        });
      }
      if (url === 'http://127.0.0.1:4173/fonts/demo.woff2') {
        return new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'font/woff2' } });
      }
      if (url === 'http://127.0.0.1:4173/assets/bg.png' || url === 'http://127.0.0.1:4173/assets/hero.png') {
        return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), { headers: { 'content-type': 'image/png' } });
      }
      return new Response('Not found', { status: 404 });
    };

    const html = await inlineStandaloneDocument(doc.documentElement, 'http://127.0.0.1:4173/pages/', true, fakeFetch);
    expect(html).not.toContain('<link');
    expect(html).not.toContain('data:text/css');
    expect(html).toContain('<style>');
    expect(html).toContain('data:font/woff2;base64,');
    expect(html).toContain('src="https://cdn.example.com/assets/logo.png"');
    expect(html).not.toContain('../assets/hero.png');
    expect(requested.some((u) => u.includes('logo.png'))).toBe(false);
  });
});

describe('loadExportStage', () => {
  afterEach(() => {
    vi.useRealTimers();
    document.querySelectorAll('iframe').forEach((el) => el.remove());
  });

  it('times out a hung iframe and removes it from the DOM', async () => {
    vi.useFakeTimers();
    const pending = loadExportStage('<!doctype html><html><body><div class="slide">Hang</div></body></html>');
    const assertion = expect(pending).rejects.toThrow(/timed out/i);
    const frame = document.querySelector('iframe');
    expect(frame).not.toBeNull();
    // Neutralize happy-dom's async srcdoc load so the iframe truly hangs.
    if (frame) frame.onload = null;
    await vi.advanceTimersByTimeAsync(EXPORT_STAGE_TIMEOUT_MS);
    await assertion;
    expect(document.querySelectorAll('iframe')).toHaveLength(0);
  });

  it('removes the iframe when frame.onerror fires', async () => {
    const pending = loadExportStage('<!doctype html><html><body><div class="slide">Error</div></body></html>');
    const frame = document.querySelector('iframe');
    expect(frame).not.toBeNull();
    frame?.onerror?.(new Event('error'));
    await expect(pending).rejects.toThrow(/failed to load/i);
    expect(document.querySelectorAll('iframe')).toHaveLength(0);
  });

  it('removes the iframe when post-load fonts.ready rejects', async () => {
    const origCreate = document.createElement.bind(document);
    const createSpy = vi.spyOn(document, 'createElement').mockImplementation((tagName: string, options?: ElementCreationOptions) => {
      const el = origCreate(tagName, options);
      if (tagName.toLowerCase() === 'iframe') {
        Object.defineProperty(el, 'contentDocument', {
          configurable: true,
          get: () => ({
            fonts: { ready: Promise.reject(new Error('font load failed')) },
            images: [],
          }),
        });
      }
      return el;
    });
    try {
      const pending = loadExportStage('<!doctype html><html><body><div class="slide">Fonts</div></body></html>');
      const frame = document.querySelector('iframe');
      expect(frame).not.toBeNull();
      frame?.onload?.(new Event('load'));
      await expect(pending).rejects.toThrow('font load failed');
      expect(document.querySelectorAll('iframe')).toHaveLength(0);
    } finally {
      createSpy.mockRestore();
    }
  });
});
