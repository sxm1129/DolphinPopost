import { beforeAll, describe, expect, it } from 'vitest';
import { makeStaticHtml } from './app/static-html';
import { applyOp } from './core/edits';
import { createIdSource } from './core/ids';
import { buildPreview, previewFragment } from './core/preview';
import { findByTag, parseIndex, scanStartTagAttrs } from './core/source';
import { cleanSrcset, hasUnsafeSrcset, isUnsafeUrl } from './core/url-sanitize';
import { NO_SLIDE_MESSAGE, UNSAFE_MESSAGE, validateDeck, validateSource } from './core/validate';
import { cleanHTML } from './frame/clean';
import { applyLiveUpdates } from './frame/live';
import { compileProject, scopedCSS } from './storage/compile';
import type { CompileEnv, ManifestPage } from './storage/compile';

const ORIGIN = 'http://127.0.0.1:9';
const OPTS = { frameCSS: '.ed-cur{display:block}' };
const wrap = (body: string, head = ''): string => `<!doctype html><html><head>${head}</head><body>${body}</body></html>`;
const idx = (src: string) => parseIndex(src, createIdSource());

beforeAll(() => {
  const happy = (window as unknown as { happyDOM?: { settings: { disableCSSFileLoading: boolean } } }).happyDOM;
  if (happy) happy.settings.disableCSSFileLoading = true;
});

function page(overrides: Partial<ManifestPage> & { html: string }): ManifestPage {
  return { id: 'p1', name: 'One', width: 1080, height: 1350, htmlPath: 'pages/p1.html', ...overrides };
}

describe('EDC-P1-01: noscript removal and rejection', () => {
  it('rejects noscript in validateDeck and validateSource', () => {
    for (const html of [
      wrap('<div class="slide"></div><noscript><p>fallback</p></noscript>'),
      wrap('<div class="slide"></div><noscript><img src=x onerror=alert(1)></noscript>'),
      wrap('<div class="slide"></div><noscript><p></noscript><img src=x onerror=alert(1)></noscript>'),
    ]) {
      expect(() => validateDeck(html), html).toThrow(UNSAFE_MESSAGE);
      expect(validateSource(html), html).toEqual({ ok: false, code: 'unsafe' });
    }
  });

  it('removes noscript completely in buildPreview, previewFragment, and cleanHTML', () => {
    const src = wrap('<div class="slide"><noscript><img src=x onerror=alert(1)></noscript><p>ok</p></div>');
    const out = buildPreview(idx(src), OPTS);
    expect(out.toLowerCase()).not.toContain('noscript');
    expect(out.toLowerCase()).not.toContain('onerror');
    expect(out).toContain('<p data-pp-id=');

    const parsed = idx(src);
    const ns = findByTag(parsed, 'noscript')[0]!;
    expect(previewFragment(parsed, ns.id)).toBe('');

    const cleaned = cleanHTML(document, '<p>a</p><noscript><img src=x onerror=alert(1)></noscript><template><noscript>b</noscript></template>');
    expect(cleaned).toBe('<p>a</p><template></template>');
  });
});

describe('EDC-P1-02: shared URL and srcset/imagesrcset sanitization', () => {
  it('blocks dangerous schemes and non-media data: URIs while keeping safe media data: URIs', () => {
    for (const bad of [
      'javascript:alert(1)',
      'java\tscript:alert(1)',
      '&#106;ava&#x09;script&colon;alert(1)',
      'vbscript:msgbox(1)',
      'data:text/html,<script>1</script>',
      'data: text/html;charset=utf-8,<script>1</script>',
      'data&#58;text/html,hi',
      'data:application/xhtml+xml,<html/>',
      'data:text/javascript,alert(1)',
      'data:application/javascript,alert(1)',
      'data:text/plain,hi',
      'data:,',
      'data:,hello',
    ]) {
      expect(isUnsafeUrl(bad), bad).toBe(true);
    }

    for (const ok of [
      'https://example.com/a.png',
      'http://example.com/a.png',
      '../assets/img.png',
      '#anchor',
      'data:image/png;base64,AAAA',
      'data:image/svg+xml;base64,PHN2Zz4=',
      'data:font/woff2;base64,AAAA',
      'data:audio/mpeg;base64,AAAA',
      'data:video/mp4;base64,AAAA',
    ]) {
      expect(isUnsafeUrl(ok), ok).toBe(false);
    }

    expect(hasUnsafeSrcset('javascript:alert(1) 1x')).toBe(true);
    expect(hasUnsafeSrcset('data:, 1x')).toBe(true);
    expect(cleanSrcset('data:image/png;base64,AA 1x, javascript:alert(1) 2x, data:text/html,x 3x')).toEqual({
      changed: true,
      value: 'data:image/png;base64,AA 1x',
    });
    expect(cleanSrcset('data:, javascript:alert(1) 2x')).toEqual({
      changed: true,
      value: '',
    });
    expect(cleanSrcset('data:, 1x')).toEqual({
      changed: true,
      value: '',
    });
    expect(cleanSrcset('data:, 1x, ok.png 2x')).toEqual({
      changed: true,
      value: 'ok.png 2x',
    });
    expect(cleanSrcset('data:, javascript:alert(1) 2x, ok.png 3x')).toEqual({
      changed: true,
      value: 'ok.png 3x',
    });
  });

  it('hardens frame/live.ts applyLiveUpdates and core/edits.ts applyOp via shared url-sanitize', () => {
    const doc = document.implementation.createHTMLDocument('live');
    doc.body.innerHTML = '<img data-pp-id="n1" src="ok.png"><a data-pp-id="n2" href="ok.html"></a>';
    applyLiveUpdates(doc, [
      { kind: 'attr', id: 'n1', name: 'srcdoc', value: '<script>1</script>' },
      { kind: 'attr', id: 'n1', name: 'src', value: '&#106;avascript:alert(1)' },
      { kind: 'attr', id: 'n1', name: 'src', value: 'vbscript:msgbox(1)' },
      { kind: 'attr', id: 'n1', name: 'src', value: 'data:text/html,<script>1</script>' },
      { kind: 'attr', id: 'n1', name: 'src', value: 'data:application/xhtml+xml,<x/>' },
      { kind: 'attr', id: 'n1', name: 'srcset', value: 'data:, 1x' },
      { kind: 'attr', id: 'n1', name: 'srcset', value: 'data:, 1x, ok.png 2x' },
      { kind: 'attr', id: 'n1', name: 'imagesrcset', value: 'data:text/html,x 1x, data:image/png;base64,AA 2x' },
      { kind: 'attr', id: 'n2', name: 'href', value: 'data:text/plain,hi' },
    ]);
    const img = doc.querySelector('img')!;
    const a = doc.querySelector('a')!;
    expect(img.getAttribute('srcdoc')).toBeNull();
    expect(img.getAttribute('src')).toBe('ok.png');
    expect(img.getAttribute('srcset')).toBe('ok.png 2x');
    expect(img.getAttribute('imagesrcset')).toBe('data:image/png;base64,AA 2x');
    expect(a.getAttribute('href')).toBe('ok.html');

    const ids = createIdSource();
    const ctx = { newId: () => ids.newId(), randomHex: (len: number) => 'a'.repeat(len) };
    const parsed = parseIndex('<div class="slide"><img src="ok.png"><link rel="preload" as="image"></div>', ids);
    const imgId = findByTag(parsed, 'img')[0]!.id;
    const linkId = findByTag(parsed, 'link')[0]!.id;

    for (const op of [
      { kind: 'setAttr' as const, id: imgId, name: 'src', value: 'data:application/xhtml+xml,<x/>' },
      { kind: 'setAttr' as const, id: imgId, name: 'src', value: 'data:text/plain,hi' },
      { kind: 'setAttr' as const, id: imgId, name: 'srcset', value: 'data:, 1x' },
      { kind: 'setAttr' as const, id: linkId, name: 'imagesrcset', value: 'javascript:alert(1) 1x' },
      { kind: 'setAttr' as const, id: linkId, name: 'imagesrcset', value: 'data:text/html,x 1x' },
    ]) {
      expect(() => applyOp(parsed, op, ctx), JSON.stringify(op)).toThrow();
    }

    const okImg = applyOp(parsed, { kind: 'setAttr', id: imgId, name: 'src', value: 'data:image/png;base64,AA' }, ctx);
    expect(okImg.index.source).toContain('src="data:image/png;base64,AA"');
    const okLink = applyOp(
      okImg.index,
      { kind: 'setAttr', id: linkId, name: 'imagesrcset', value: 'data:image/webp;base64,BB 1x' },
      ctx,
    );
    expect(okLink.index.source).toContain('imagesrcset="data:image/webp;base64,BB 1x"');
  });

  it('validates srcset, imagesrcset, and non-media data: URIs in validateDeck/validateSource', () => {
    for (const bad of [
      wrap('<div class="slide"><img srcset="javascript:alert(1) 1x"></div>'),
      wrap('<div class="slide"><img srcset="data:image/png;base64,AA 1x, vbscript:x 2x"></div>'),
      wrap('<div class="slide"><link rel="preload" as="image" imagesrcset="data:text/html,x 1x"></div>'),
      wrap('<div class="slide"><img srcset="data:, 1x"></div>'),
      wrap('<div class="slide"><a href="data:application/xhtml+xml,<x/>">a</a></div>'),
      wrap('<div class="slide"><video poster="vbscript:x"></video></div>'),
      wrap('<div class="slide" srcdoc="<script>1</script>"></div>'),
    ]) {
      expect(() => validateDeck(bad), bad).toThrow(UNSAFE_MESSAGE);
      expect(validateSource(bad), bad).toEqual({ ok: false, code: 'unsafe' });
    }

    const safe = wrap(
      '<div class="slide">' +
        '<img src="data:image/png;base64,AA" srcset="data:image/png;base64,AA 1x, ../a.png 2x">' +
        '<link rel="preload" as="image" imagesrcset="data:image/webp;base64,BB 1x">' +
        '<audio src="data:audio/mpeg;base64,CC"></audio>' +
        '<video src="data:video/mp4;base64,DD" poster="data:image/jpeg;base64,EE"></video>' +
        '<style>@font-face{font-family:F;src:url(data:font/woff2;base64,FF)}</style>' +
        '</div>',
    );
    expect(validateDeck(safe)).toBe(1);
    expect(validateSource(safe)).toEqual({ ok: true, slides: 1 });
  });

  it('sanitizes poster, srcdoc, form, vbscript:, data:text/html, non-media data:, srcset, and imagesrcset in buildPreview', () => {
    const src = wrap(
      '<div class="slide" srcdoc="<script>1</script>">' +
        '<form action="https://evil.example"><input></form>' +
        '<video poster="javascript:alert(1)" src="data:video/mp4;base64,AA"></video>' +
        '<a href="vbscript:msgbox(1)">v</a>' +
        '<a href="data:text/html,<script>1</script>">d</a>' +
        '<a href="data:application/xhtml+xml,<x/>">x</a>' +
        '<img srcset="javascript:alert(1) 1x">' +
        '<img srcset="data:image/png;base64,AA 1x, a.png?x=1&amp;y=2 2x, javascript:alert(1) 3x">' +
        '<link rel="preload" as="image" imagesrcset="data:text/html,x 1x, data:image/png;base64,BB 2x">' +
        '</div>',
    );
    const out = buildPreview(idx(src), OPTS);
    expect(out.toLowerCase()).not.toContain('srcdoc');
    expect(out.toLowerCase()).not.toContain('<form');
    expect(out.toLowerCase()).not.toContain('poster=');
    expect(out.toLowerCase()).not.toContain('vbscript:');
    expect(out.toLowerCase()).not.toContain('data:text/html');
    expect(out.toLowerCase()).not.toContain('xhtml+xml');
    expect(out.toLowerCase()).not.toContain('javascript:');
    expect(out).toContain('src="data:video/mp4;base64,AA"');
    expect(out).toContain('srcset="data:image/png;base64,AA 1x, a.png?x=1&amp;y=2 2x"');
    expect(out).toContain('imagesrcset="data:image/png;base64,BB 2x"');
  });

  it('sanitizes srcset, imagesrcset, and non-media data: URIs in makeStaticHtml and cleanHTML', () => {
    const html =
      wrap(
        '<div class="slide">' +
          '<img srcset="javascript:alert(1) 1x">' +
          '<img srcset="data:image/png;base64,AA 1x, data:text/html,x 2x">' +
          '<link rel="preload" as="image" imagesrcset="vbscript:x 1x, data:image/png;base64,BB 2x">' +
          '<a href="data:text/plain,hello">t</a>' +
          '<audio src="data:audio/mpeg;base64,CC"></audio>' +
          '</div>',
      );
    const staticOut = makeStaticHtml(html);
    expect(staticOut.toLowerCase()).not.toContain('javascript:');
    expect(staticOut.toLowerCase()).not.toContain('vbscript:');
    expect(staticOut.toLowerCase()).not.toContain('data:text/html');
    expect(staticOut.toLowerCase()).not.toContain('data:text/plain');
    expect(staticOut).toContain('srcset="data:image/png;base64,AA 1x"');
    expect(staticOut).toContain('imagesrcset="data:image/png;base64,BB 2x"');
    expect(staticOut).toContain('src="data:audio/mpeg;base64,CC"');

    const cleaned = cleanHTML(
      document,
      '<link rel="preload" as="image" imagesrcset="data:text/html,x 1x, data:image/png;base64,BB 2x">' +
        '<a href="data:text/plain,hello">t</a>',
    );
    expect(cleaned).not.toContain('data:text/html');
    expect(cleaned).not.toContain('data:text/plain');
    expect(cleaned).toContain('imagesrcset="data:image/png;base64,BB 2x"');
  });
});

describe('EDC-P2-01: duplicate-attribute bypass protection', () => {
  it('scans all raw start-tag attributes including duplicates and odd separators', () => {
    const src = `<img src="x"onerror="alert(1)" / ONERROR='alert(2)' title="onerror=fake" hidden>`;
    const parsed = idx(src);
    const img = findByTag(parsed, 'img')[0]!;
    const attrs = scanStartTagAttrs(src, img);
    expect(attrs.map((a) => [a.name, a.value])).toEqual([
      ['src', 'x'],
      ['onerror', 'alert(1)'],
      ['ONERROR', 'alert(2)'],
      ['title', 'onerror=fake'],
      ['hidden', ''],
    ]);
  });

  it('strips all duplicate dangerous attributes in buildPreview and previewFragment while marking only the first class', () => {
    const src = wrap(
      '<div class="slide" class="dup" data-pp-id="s1" data-pp-id="s2" data-pp-sel="a" data-pp-sel="b" title="onerror=safe">' +
        '<img src="x" onerror="alert(1)" onerror="alert(2)" ONERROR=alert(3)>' +
        '<img src="ok.png" src="javascript:alert(1)">' +
        '<img srcset="ok.png 1x" srcset="javascript:alert(1) 2x">' +
        '<div srcdoc="a" srcdoc="b"></div>' +
        '<svg><use xlink:href="#ok" xlink:href="javascript:alert(1)"/></svg>' +
        '</div>',
    );
    const parsed = idx(src);
    const slide = findByTag(parsed, 'div')[0]!;
    const out = buildPreview(parsed, { ...OPTS, currentPageId: slide.id });
    expect(out.toLowerCase()).not.toContain('alert(');
    expect(out.toLowerCase()).not.toContain('srcdoc');
    expect(out).not.toContain('"s1"');
    expect(out).not.toContain('"s2"');
    expect(out).not.toContain('data-pp-sel="a"');
    expect(out).not.toContain('data-pp-sel="b"');
    expect(out).toContain('title="onerror=safe"');
    expect(out).toContain('src="ok.png"');
    expect(out).toContain('srcset="ok.png 1x"');
    expect(out).toContain('xlink:href="#ok"');
    expect(out).toContain('class="slide ed-cur"');
    expect(out).toContain('class="dup"');

    const img = findByTag(parsed, 'img')[0]!;
    const frag = previewFragment(parsed, img.id);
    expect(frag.toLowerCase()).not.toContain('onerror');
    expect(frag.toLowerCase()).not.toContain('alert(');
  });
});

describe('EDC-P2-02: template content scanning in validate.ts', () => {
  it('flags unsafe markup inside templates (including nested and SVG templates)', () => {
    for (const html of [
      wrap('<div class="slide"></div><template><script>1</script></template>'),
      wrap('<div class="slide"></div><template><img src=x onerror=1></template>'),
      wrap('<div class="slide"></div><template><a href="javascript:1">a</a></template>'),
      wrap('<div class="slide"></div><template><noscript>x</noscript></template>'),
      wrap('<div class="slide"></div><template><template><script>1</script></template></template>'),
      wrap('<div class="slide"></div><svg><template><script>1</script></template></svg>'),
    ]) {
      expect(() => validateDeck(html), html).toThrow(UNSAFE_MESSAGE);
      expect(validateSource(html), html).toEqual({ ok: false, code: 'unsafe' });
    }
  });

  it('does not count an inert .slide inside <template> as a real slide', () => {
    const html = wrap('<template><div class="slide"></div></template>');
    expect(() => validateDeck(html)).toThrow(NO_SLIDE_MESSAGE);
    expect(validateSource(html)).toEqual({ ok: false, code: 'no-slide' });
  });
});

describe('EDC-P2-06: compile.ts rel token match, xlink:href rewrite, and @import rejection', () => {
  const env: CompileEnv = {
    origin: ORIGIN,
    fetchStylesheet: async (url) => {
      if (url.pathname === '/css/a.css') return '.a{color:blue}';
      if (url.pathname === '/css/b.css') return '.b{color:green}';
      if (url.pathname === '/css/imp.css') return '@import "a.css"; .c{color:red}';
      throw new Error('missing ' + url.pathname);
    },
  };

  it('matches link[rel~="stylesheet" i] tokens in unconverted and converted pages', async () => {
    const unconverted =
      '<!doctype html><html><head>' +
      '<link rel="stylesheet " href="../css/a.css">' +
      '<link rel="alternate Stylesheet" href="../css/b.css">' +
      '<link rel="preload" as="image" href="../img/p.png">' +
      '</head><body><div class="post"><link rel="stylesheet " href="../css/a.css"><p class="a b">x</p></div></body></html>';
    const out = await compileProject({ pages: [page({ html: unconverted })] }, env);
    const root = new DOMParser().parseFromString(out, 'text/html').querySelector('.slide') as HTMLElement;
    const css = root.querySelector('style[data-popost-style]')?.textContent ?? '';
    expect(css).toContain('blue');
    expect(css).toContain('green');
    expect(root.querySelector('link[rel~="stylesheet" i]')).toBeNull();

    const converted =
      '<!doctype html><html><head>' +
      '<link rel="stylesheet " href="../css/a.css">' +
      '<link rel="alternate Stylesheet" href="../css/b.css">' +
      '</head><body><div class="slide" data-popost-page="p1" style="width:1080px;height:1350px"></div></body></html>';
    const convertedOut = await compileProject({ pages: [page({ html: converted })] }, env);
    const cRoot = new DOMParser().parseFromString(convertedOut, 'text/html').querySelector('.slide') as HTMLElement;
    const headCss = cRoot.querySelector('style[data-popost-head-style]')?.textContent ?? '';
    expect(headCss).toContain('blue');
    expect(headCss).toContain('green');
  });

  it('rewrites local xlink:href and rejects external xlink:href', async () => {
    const localHtml =
      '<html><head></head><body><div class="post"><svg><use xlink:href="icons.svg#a"/><image xlink:href="../assets/p.png"/></svg></div></body></html>';
    const out = await compileProject({ pages: [page({ html: localHtml })] }, env);
    const root = new DOMParser().parseFromString(out, 'text/html').querySelector('.slide') as HTMLElement;
    expect(root.querySelector('use')?.getAttribute('xlink:href')).toBe('../pages/icons.svg#a');
    expect(root.querySelector('image')?.getAttribute('xlink:href')).toBe('../assets/p.png');

    const externalHtml =
      '<html><head></head><body><div class="post"><svg><use xlink:href="https://evil.test/icons.svg#a"/></svg></div></body></html>';
    await expect(compileProject({ pages: [page({ html: externalHtml })] }, env)).rejects.toThrow(
      '本地工程不能依赖站外资源，请先导入图片和字体。',
    );
  });

  it('rejects CSS @import rules before CSSStyleSheet.replaceSync without rejecting comments, strings, or @important', async () => {
    const root = document.createElement('div');
    for (const css of [
      '@import "a.css"; .x{color:red}',
      '@import url("a.css");',
      '@IMPORT url(a.css) screen;',
      '@\\69 mport "a.css";',
      '@im/**/port "a.css";',
    ]) {
      expect(() => scopedCSS(css, root), css).toThrow('@import');
    }

    const fromLink =
      '<html><head><link rel="stylesheet" href="../css/imp.css"></head><body><div class="post"></div></body></html>';
    await expect(compileProject({ pages: [page({ html: fromLink })] }, env)).rejects.toThrow('@import');

    const safe = scopedCSS('/* @import "ignored.css"; */ .a{content:"@import \'x.css\'"; color:red}', root);
    expect(safe).toContain('@scope {');
    expect(safe).toContain('.a{');
  });
});
