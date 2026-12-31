import { beforeAll, describe, expect, it } from 'vitest';
import { compileProject, cssURLs, relative, scopedCSS, selectorList, splitProject } from './compile';
import type { CompileEnv, ManifestPage } from './compile';

const ORIGIN = 'http://127.0.0.1:9';

beforeAll(() => {
  // Parsed documents must not try to load their <link rel=stylesheet> over the network.
  const happy = (window as unknown as { happyDOM?: { settings: { disableCSSFileLoading: boolean } } }).happyDOM;
  if (happy) happy.settings.disableCSSFileLoading = true;
});
const env: CompileEnv = {
  origin: ORIGIN,
  fetchStylesheet: async (url) => {
    if (url.pathname === '/css/x.css') return '.t{background:url(../assets/bg.png)}';
    throw new Error('样式文件无法读取：' + url.pathname);
  },
};

function page(overrides: Partial<ManifestPage> & { html: string }): ManifestPage {
  return { id: 'p1', name: 'One', width: 1080, height: 1350, htmlPath: 'pages/p1.html', ...overrides };
}

describe('url rewriting', () => {
  const base = ORIGIN + '/pages/p1.html';

  it('rewrites to ../ root-relative paths and keeps query and hash', () => {
    expect(relative('../assets/a.png?x=1#h', base, ORIGIN)).toBe('../assets/a.png?x=1#h');
    expect(relative('a.png', base, ORIGIN)).toBe('../pages/a.png');
    expect(relative('/fonts/f.woff2', base, ORIGIN)).toBe('../fonts/f.woff2');
  });

  it('leaves data:, blob:, # and empty untouched, rejects other origins', () => {
    for (const u of ['data:image/png;base64,AA', 'blob:x', '#a', '']) expect(relative(u, base, ORIGIN)).toBe(u);
    expect(() => relative('https://cdn.example/a.png', base, ORIGIN)).toThrow('本地工程不能依赖站外资源，请先导入图片和字体。');
  });

  it('rewrites every css url()', () => {
    expect(cssURLs("a{b:url('../x.png')} c{d:url( ../y.png )} e{f:url(data:image/png;base64,AA)}", base, ORIGIN)).toBe(
      'a{b:url("../x.png")} c{d:url("../y.png")} e{f:url("data:image/png;base64,AA")}',
    );
  });

  it('[Batch 7a] rejects escaped, commented, padded, @import, and image-set external CSS URLs while rewriting safe image-set', () => {
    const extErr = '本地工程不能依赖站外资源，请先导入图片和字体。';
    expect(() => cssURLs('a{b:u\\72l(\\68 ttps://evil.test/x.png)}', base, ORIGIN)).toThrow(extErr);
    expect(() => cssURLs('a{b:url(" https://evil.test/x ")}', base, ORIGIN)).toThrow(extErr);
    expect(() => cssURLs('a{b:u/**/rl("https://evil.test/x")}', base, ORIGIN)).toThrow(extErr);
    expect(() => cssURLs('a{b:image-set("https://evil.test/a.png" 1x, "img/b.png" 2x)}', base, ORIGIN)).toThrow(extErr);
    expect(() => cssURLs('a{b:-webkit-image-set(u\\72l("\\68 ttps://evil.test/a.png") 1x)}', base, ORIGIN)).toThrow(extErr);
    expect(() => cssURLs('a{b:image-\\73 et("  \\68 ttps://evil.test/a.png" 1x)}', base, ORIGIN)).toThrow(extErr);
    expect(() => cssURLs('@\\69 mport "\\68 ttps://evil.test/a.css";', base, ORIGIN)).toThrow(extErr);
    expect(() => cssURLs('@im/**/port "https://evil.test/a.css";', base, ORIGIN)).toThrow(extErr);

    expect(cssURLs('a{b:image-set("img/a.png" 1x, url(../assets/b.png) 2x, "img/c.png" type("image/png") 3x)}', base, ORIGIN)).toBe(
      'a{b:image-set("../pages/img/a.png" 1x, url("../assets/b.png") 2x, "../pages/img/c.png" type("image/png") 3x)}',
    );
    expect(cssURLs('a{b:-webkit-image-set("data:image/png;base64,AA" 1x, "img/b.png" 2x)}', base, ORIGIN)).toBe(
      'a{b:-webkit-image-set("data:image/png;base64,AA" 1x, "../pages/img/b.png" 2x)}',
    );
    // Literal escaped backslash must not over-decode into an external scheme; comments keep harmless CSS intact.
    expect(cssURLs('a{margin:1px/*c*/2px;b:url("\\\\68 ttps://evil.test/x")}', base, ORIGIN)).toContain('margin:1px/*c*/2px');
    expect(cssURLs('/* url(https://evil.test/ignored.png) */ .ok{color:red}', base, ORIGIN)).toBe('/* url(https://evil.test/ignored.png) */ .ok{color:red}');
    // Escaped spaces and parens inside unquoted url() stay intact as one URL.
    expect(cssURLs('a{b:url(../img/my\\ photo.png)}', base, ORIGIN)).toBe('a{b:url("../img/my%20photo.png")}');
    expect(() => cssURLs('a{b:url(https://evil.test/a\\)b.png)}', base, ORIGIN)).toThrow(extErr);
  });

  it('[Batch 10a] handles comment token separation, bad-string newlines, deep image-set nesting, and nested var() fallbacks', () => {
    const extErr = '本地工程不能依赖站外资源，请先导入图片和字体。';

    // P1-4: comment separates adjacent tokens instead of merging them into an unrecognized identifier.
    expect(() => cssURLs('a{b:red/**/url("https://evil.test/x.png")}', base, ORIGIN)).toThrow(extErr);
    expect(() => cssURLs('a{b:#fff/**/url("https://evil.test/x.png")}', base, ORIGIN)).toThrow(extErr);
    expect(() => cssURLs('a{b:0/**/url("https://evil.test/x.png")}', base, ORIGIN)).toThrow(extErr);
    expect(() => cssURLs('a{b:10px/**/url("https://evil.test/x.png")}', base, ORIGIN)).toThrow(extErr);
    expect(() => cssURLs('a{b:red/**/image-set("https://evil.test/x.png" 1x)}', base, ORIGIN)).toThrow(extErr);
    expect(() => cssURLs('@import/**/url("https://evil.test/a.css");', base, ORIGIN)).toThrow(extErr);
    expect(cssURLs('a{b:red/**/url("img/a.png")}', base, ORIGIN)).toBe('a{b:red/**/url("../pages/img/a.png")}');
    // Zero-gap defense in depth still catches comment-split keywords.
    expect(() => cssURLs('a{b:u/**/rl("https://evil.test/x.png")}', base, ORIGIN)).toThrow(extErr);
    expect(() => cssURLs('@im/**/port "https://evil.test/a.css";', base, ORIGIN)).toThrow(extErr);
    expect(() => cssURLs('a{b:image-/**/set("https://evil.test/x.png" 1x)}', base, ORIGIN)).toThrow(extErr);

    // P1-3: unescaped newlines terminate bad strings while escaped continuations keep strings open.
    for (const nl of ['\n', '\r', '\f']) {
      expect(() => cssURLs(`a{content:"unclosed${nl}background:url("https://evil.test/x.png")}`, base, ORIGIN)).toThrow(extErr);
      expect(() => cssURLs(`a{content:"unclosed\\\\${nl}background:url("https://evil.test/x.png")}`, base, ORIGIN)).toThrow(extErr);
      expect(() => cssURLs(`a{content:"unclosed${nl}/*c*/background:url("https://evil.test/x.png")}`, base, ORIGIN)).toThrow(extErr);
      const continued = `a{content:"open\\${nl}url(https://evil.test/x.png)"}`;
      expect(cssURLs(continued, base, ORIGIN)).toBe(continued);
    }

    // P2-1: deeply nested image-set() rejects cleanly without throwing RangeError.
    const deep = 'image-set('.repeat(5000) + '"img/a.png" 1x' + ')'.repeat(5000);
    expect(() => cssURLs(`a{b:${deep}}`, base, ORIGIN)).toThrow('CSS 嵌套层级过深。');
    try {
      cssURLs(`a{b:${deep}}`, base, ORIGIN);
    } catch (error) {
      expect(error).not.toBeInstanceOf(RangeError);
    }

    // P2-2: quoted fallback strings inside var() inside image-set() are checked while type() and non-URL strings stay untouched.
    expect(() => cssURLs('a{b:image-set(var(--x, "https://evil.test/x.png") 1x)}', base, ORIGIN)).toThrow(extErr);
    expect(() => cssURLs('a{b:image-set(var(--x, "javascript:alert(1)") 1x)}', base, ORIGIN)).toThrow(extErr);
    expect(() => cssURLs('a{b:image-set(var(--x, "  \\68 ttps://evil.test/x.png") 1x)}', base, ORIGIN)).toThrow(extErr);
    expect(() => cssURLs('a{b:image-set(var(--x, "java\\09 script:alert(1)") 1x)}', base, ORIGIN)).toThrow(extErr);
    expect(() => cssURLs('a{b:image-set(var(--x, "//evil.test/x.png") 1x)}', base, ORIGIN)).toThrow(extErr);
    expect(() => cssURLs('a{b:image-set(var(--x, "\\\\\\\\evil.test/x.png") 1x)}', base, ORIGIN)).toThrow(extErr);
    expect(cssURLs('a{b:image-set("img/c.png" type("image/png") 3x, var(--y, "fallback") 1x)}', base, ORIGIN)).toBe(
      'a{b:image-set("../pages/img/c.png" type("image/png") 3x, var(--y, "fallback") 1x)}',
    );
    expect(cssURLs('a{b:image-set(var(--x, "\\\\68 ttps://evil.test/x") 1x)}', base, ORIGIN)).toBe(
      'a{b:image-set(var(--x, "\\\\68 ttps://evil.test/x") 1x)}',
    );
  });
});

describe('selectorList', () => {
  it('splits top-level commas only', () => {
    expect(selectorList('a, b:is(c, d), [x="1,2"], .e\\,f')).toEqual(['a', ' b:is(c, d)', ' [x="1,2"]', ' .e\\,f']);
  });
});

describe('scopedCSS', () => {
  it('hoists @font-face and wraps the rest in @scope', () => {
    const root = document.createElement('div');
    const out = scopedCSS('@font-face{font-family:F;src:url(x.woff2)} .a{color:red}', root);
    expect(out.startsWith('@font-face')).toBe(true);
    expect(out).toContain('\n@scope {\n');
    expect(out).toContain('.a{');
    expect(out.indexOf('@font-face')).toBeLessThan(out.indexOf('@scope'));
  });
});

describe('compileProject', () => {
  it('compiles an unconverted page: scoped style inside the root, urls rewritten, root stamped', async () => {
    const html =
      '<!doctype html><html><head><link rel="stylesheet" href="../css/x.css"><style>.t{color:red}</style></head>' +
      '<body><div class="post" style="background:url(../assets/a.png)"><img src="../assets/i.png"><p class="t">x</p></div></body></html>';
    const out = await compileProject({ pages: [page({ html })] }, env);
    const doc = new DOMParser().parseFromString(out, 'text/html');
    const root = doc.querySelector('.slide') as HTMLElement;
    expect(out.startsWith('<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;padding:0}.slide{box-sizing:border-box}</style></head><body>')).toBe(true);
    expect(root.classList.contains('post')).toBe(true);
    expect(root.dataset.popostPage).toBe('p1');
    expect(root.dataset.popostWidth).toBe('1080');
    expect(root.dataset.popostName).toBe('One');
    expect(root.style.width).toBe('1080px');
    expect(root.style.position).toBe('relative');
    expect(root.style.overflow).toBe('hidden');
    expect(root.firstElementChild?.tagName).toBe('STYLE');
    expect(root.querySelectorAll('style').length).toBe(1);
    expect(root.querySelector('style')?.textContent).toContain('url("../assets/bg.png")');
    expect(root.querySelector('img')?.getAttribute('src')).toBe('../assets/i.png');
  });

  it('keeps an already converted page, appending head styles', async () => {
    const html =
      '<!doctype html><html><head><style>.k{color:red}</style></head><body style="margin:0">' +
      '<div class="slide" data-popost-page="p1" style="width:1080px;height:1350px"><style data-popost-style>.o{}</style><style data-popost-head-style>.old{}</style></div></body></html>';
    const out = await compileProject({ pages: [page({ html })] }, env);
    const root = new DOMParser().parseFromString(out, 'text/html').querySelector('.slide') as HTMLElement;
    expect(root.querySelectorAll('style[data-popost-style]').length).toBe(1);
    const heads = root.querySelectorAll('style[data-popost-head-style]');
    expect(heads.length).toBe(1);
    expect(heads[0]?.textContent).toContain('.k');
    expect(heads[0]?.textContent).not.toContain('.old');
  });

  it('throws for pages without a canvas root and for external styles', async () => {
    await expect(compileProject({ pages: [page({ html: '<p>x</p>' })] }, env)).rejects.toThrow('页面 p1 缺少 .post/.page 画布根节点');
    const external = '<html><head><link rel="stylesheet" href="https://cdn.example/a.css"></head><body><div class="post"></div></body></html>';
    await expect(compileProject({ pages: [page({ html: external })] }, env)).rejects.toThrow('请先将字体和样式保存到工程内');
  });

  it('joins pages with newlines in manifest order', async () => {
    const mk = (id: string): ManifestPage => page({ id, htmlPath: `pages/${id}.html`, html: '<html><head></head><body><div class="post"></div></body></html>' });
    const out = await compileProject({ pages: [mk('a'), mk('b')] }, env);
    expect(out.indexOf('data-popost-page="a"')).toBeLessThan(out.indexOf('data-popost-page="b"'));
    expect(out).toContain('</div>\n<div');
  });
});

describe('splitProject', () => {
  const ctx = { previousPages: [{ id: 'p1', width: 800, height: 900, role: 'cover' }], defaultSize: { width: 1080, height: 1350 }, newPageId: () => 'p-new' };

  it('splits top-level slides, reusing sizes and roles of known pages', () => {
    const content =
      '<!doctype html><html><head><style>.a{}</style><script>x()</script><meta http-equiv="refresh" content="1"></head><body>' +
      '<div class="slide" data-popost-page="p1"><div class="slide" data-popost-page="inner"></div></div>' +
      '<div class="slide" data-popost-page="p1" data-popost-name="Dup" data-popost-width="500"></div>' +
      '<div class="slide" data-popost-page="bad id!"></div></body></html>';
    const pages = splitProject(content, ctx);
    expect(pages.map((p) => [p.id, p.name, p.width, p.height, p.role])).toEqual([
      ['p1', 'Page 1', 800, 900, 'cover'],
      ['p-new', 'Dup', 500, 1350, 'content'],
      ['p-new', 'Page 3', 1080, 1350, 'content'],
    ]);
    const first = pages[0]!;
    expect(first.html.startsWith('<!doctype html><html><head><meta charset="utf-8"><style>.a{}</style></head><body style="margin:0"><div class="slide"')).toBe(true);
    expect(first.html).not.toContain('<script');
    expect(first.html).not.toContain('http-equiv');
    expect(first.html).toContain('width: 800px; height: 900px');
  });

  it('requires at least one slide', () => {
    expect(() => splitProject('<p>x</p>', ctx)).toThrow('请至少保留一页图文');
  });

  it('removes duplicate @font-face blocks within a page', () => {
    const face = '@font-face{ font-family:F; src:url(a.woff2)}';
    const content = `<html><head><style>${face}</style><style>@font-face{\n font-family:F;\n src:url(a.woff2)}</style></head><body><div class="slide"></div></body></html>`;
    const html = splitProject(content, ctx)[0]!.html;
    expect(html.match(/@font-face/g)?.length).toBe(1);
  });

  it('generates p-<12 hex> ids by default', () => {
    const id = splitProject('<div class="slide"></div>', { ...ctx, newPageId: undefined })[0]!.id;
    expect(id).toMatch(/^p-[0-9a-f]{12}$/);
  });

  it('falls back cleanly when page dimensions are NaN, non-finite, zero, negative, or blank', () => {
    const content =
      '<div class="slide" data-popost-page="p1" data-popost-width="abc" data-popost-height="-100"></div>' +
      '<div class="slide" data-popost-page="p2" data-popost-width="Infinity" data-popost-height="0"></div>' +
      '<div class="slide" data-popost-page="p3" data-popost-width="   " data-popost-height="-Infinity"></div>' +
      '<div class="slide" data-popost-page="p4" data-popost-width="NaN" data-popost-height="200.5"></div>';
    const pages = splitProject(content, {
      ...ctx,
      previousPages: [
        { id: 'p1', width: 800, height: 900 },
        { id: 'p2', width: Number.NaN, height: 0 },
      ],
    });
    expect(pages.map((p) => [p.id, p.width, p.height])).toEqual([
      ['p1', 800, 900],
      ['p2', 1080, 1350],
      ['p3', 1080, 1350],
      ['p4', 1080, 200.5],
    ]);
    expect(pages[0]!.html).toContain('data-popost-width="800"');
    expect(pages[0]!.html).toContain('data-popost-height="900"');
    expect(pages[0]!.html).toContain('width: 800px; height: 900px');
    expect(pages[1]!.html).toContain('data-popost-width="1080"');
    expect(pages[1]!.html).toContain('data-popost-height="1350"');
  });

  it('throws when no positive finite width or height can be resolved', () => {
    expect(() => splitProject('<div class="slide" data-popost-width="abc"></div>', { previousPages: [], defaultSize: { width: Number.NaN, height: 1350 } })).toThrow('无效的页面宽度');
    expect(() => splitProject('<div class="slide"></div>', { previousPages: [], defaultSize: { width: 1080, height: 0 } })).toThrow('无效的页面高度');
    expect(() => splitProject('<div class="slide" data-popost-height="-5"></div>', { previousPages: [], defaultSize: { width: 1080, height: Number.POSITIVE_INFINITY } })).toThrow('无效的页面高度');
  });
});
