/** The editor's HTML sanitizer, the preview document and saving pages into a project (ports of test_editor_delivery.py). */
import { describe, expect, it, vi } from 'vitest';
import { sha256 } from '../src/core/util';
import { Project } from '../src/core/project';
import { cleanCss, previewHtml, sanitizeHtml } from '../src/editor/sanitize';
import { savePayload } from '../src/editor/save';
import { editorFixture } from './editor-helpers';

describe('sanitizeHtml', () => {
  it('drops scripts, frames, handlers, script URLs and external references', () => {
    const html = sanitizeHtml(
      '<div onclick="bad()" class="a"><script>bad()</script><iframe src="x">inner</iframe><object>o</object>' +
        '<img src="https://example.invalid/a.png" alt="x"><a href="javascript:bad()">l</a><a href="//cdn.example/x">m</a>' +
        '<link rel="stylesheet" href="http://e.test/a.css"><p style="background:url(https://e.test/b.png);color:red">t</p></div>',
    );
    expect(html).not.toMatch(/bad\(|onclick|example|e\.test|inner|<script|<iframe|<object/);
    expect(html).toContain('<div class="a">');
    expect(html).toContain('color:red');
    expect(html).toContain('alt="x"');
  });

  it('keeps data:image URLs and local references, drops other data: URLs', () => {
    const html = sanitizeHtml('<img src="data:image/png;base64,AAAA"><img src="../assets/a.png"><a href="data:text/html;base64,AAAA">x</a>');
    expect(html).toContain('src="data:image/png;base64,AAAA"');
    expect(html).toContain('src="../assets/a.png"');
    expect(html).not.toContain('data:text/html');
  });

  it('cleans CSS text of imports, external urls and expressions', () => {
    expect(cleanCss('@import url(https://x.test/a.css); .a{background:url("https://x.test/b.png");width:expression(1)}')).toBe(
      ' .a{background:;width:}',
    );
    const html = sanitizeHtml('<style data-x="1" onload="bad()">@import "a.css";.a{background:url(//x/y.png)}.b{color:red}</style>');
    expect(html).toBe('<style data-x="1">.a{background:}.b{color:red}</style>');
  });

  it('[Batch 7a] blocks obfuscated CSS escapes, comments, image-set(), SVG data URIs, and expressions without over-decoding \\\\68', () => {
    expect(cleanCss('@\\69 mport "https://evil.test/a.css"; .ok{color:red}')).toBe(' .ok{color:red}');
    expect(cleanCss('@im/**/port "a;b.css"; .ok{color:red}')).toBe(' .ok{color:red}');
    expect(cleanCss('.a{background:u\\72l("\\68 ttps://evil.test/x")}')).toBe('.a{background:}');
    expect(cleanCss('.a{background:u/**/rl("https://evil.test/x")}')).toBe('.a{background:}');
    expect(cleanCss('.a{background:url("  data:image/svg+xml,<svg/>")}')).toBe('.a{background:}');
    expect(cleanCss('.a{background:url("  data:text/html,<script>")}')).toBe('.a{background:}');
    expect(cleanCss('.a{background:url("  javascript:alert(1)")}')).toBe('.a{background:}');
    expect(cleanCss('.a{background:url("  \\6a avascript:alert(1)")}')).toBe('.a{background:}');
    expect(cleanCss('.a{background:url("  vb\\73 cript:msgbox(1)")}')).toBe('.a{background:}');
    expect(cleanCss('.a{background:j\\61vascript:alert(1);color:red}')).toBe('.a{background:;color:red}');
    expect(cleanCss('.a{background:vb/**/script:msgbox(1)}')).toBe('.a{background:}');
    expect(cleanCss('.a{background:image-set("https://evil.test/a.png" 1x)}')).toBe('.a{background:}');
    expect(cleanCss('.a{background:-webkit-image-set(u\\72l("\\68 ttps://evil.test/a.png") 1x, "data:image/svg+xml,<svg/>" 2x, "../img/ok.png" 3x)}')).toBe(
      '.a{background:-webkit-image-set("../img/ok.png" 3x)}',
    );
    expect(cleanCss('.a{background:image-\\73 et("https://evil.test/a.png" 1x, "data:image/png;base64,AA" 2x)}')).toBe(
      '.a{background:image-set("data:image/png;base64,AA" 2x)}',
    );
    expect(cleanCss('.a{width:expr\\65ssion(foo(bar));color:red}')).toBe('.a{width:;color:red}');
    expect(cleanCss('.a{color:red}/* unclosed @import "https://evil.test/a.css"')).toBe('.a{color:red}');

    // Single-pass CSS escape decoding: \\68 becomes literal \68, NOT h.
    expect(cleanCss('.a{content:"\\\\68"}')).toBe('.a{content:"\\\\68"}');
    expect(cleanCss('.a{background:url("\\\\68 ttps://evil.test/x")}')).toBe('.a{background:url("\\\\68 ttps://evil.test/x")}');
    expect(cleanCss('.a{background:url("\\\\6a avascript:alert(1)")}')).toBe('.a{background:url("\\\\6a avascript:alert(1)")}');

    // Safe data URLs (image & font) and relative paths are preserved.
    expect(cleanCss('.a{background:url("data:image/png;base64,AA");src:url("data:font/woff2;base64,BB");b:url("../img/a.png")}')).toBe(
      '.a{background:url("data:image/png;base64,AA");src:url("data:font/woff2;base64,BB");b:url("../img/a.png")}',
    );
    expect(cleanCss('.a::after{content:"/* @import url(https://evil.test/x) */"}')).toBe(
      '.a::after{content:"/* @import url(https://evil.test/x) */"}',
    );

    // htmlparser2 decodes HTML entities in attributes before cleanCss / isUnsafeUrl run.
    const fromEntities = sanitizeHtml(
      '<img src="&#106;avascript:alert(1)"><div style="background:u&#x72;l(&#x22;  https://evil.test/x &#x22;)"></div>',
    );
    expect(fromEntities).not.toMatch(/javascript|evil\.test|alert\(/i);
  });

  it('escapes text, closes void elements and keeps SVG self-closing tags', () => {
    expect(sanitizeHtml('<p>a &amp; b &lt; c</p><br><svg><path d="M0"/></svg>')).toBe('<p>a &amp; b &lt; c</p><br/><svg><path d="M0"></path></svg>');
  });

  it('[Batch 8a] strips all validateSource-forbidden tags and active attrs (form, applet, base, meta[http-equiv], srcdoc, formaction, action)', () => {
    const dirty =
      '<div class="slide">' +
      '<form action="/submit"><input name="x"><button>go</button></form>' +
      '<form/><applet code="Evil.class">fallback</applet>' +
      '<embed src="x.swf"><object data="x.swf">obj</object><iframe src="x.html">fr</iframe><script>1</script>' +
      '<base href="/"><meta http-equiv="Refresh" content="0"><meta http-equiv="content-security-policy" content="default-src *">' +
      '<div srcdoc="<script>1</script>" ONCLICK="bad()" action="/local" formaction="/local">kept</div>' +
      '<p SRCDOC="">empty-attr</p><p srcdoc>bool-attr</p>' +
      '<a href="javascript:x()" poster="data:text/html,hi">link</a>' +
      '<svg><a xlink:href="vbscript:x()"><text>ok</text></a></svg>' +
      '</div>';
    const clean = sanitizeHtml(dirty);
    expect(clean).not.toMatch(/<\/?(?:script|iframe|object|embed|applet|base|form)\b|http-equiv|\bsrcdoc\b|\bformaction\b|\baction\b|\bonclick\b|javascript:|vbscript:|data:text\/html/i);
    expect(clean).toContain('<div>kept</div>');
    expect(clean).toContain('<p>empty-attr</p>');
    expect(clean).toContain('<p>bool-attr</p>');
    expect(clean).toContain('<a>link</a>');
    expect(clean).toContain('<text>ok</text>');

    // An unclosed <form> closes at its parent container without swallowing following siblings.
    const unclosed = sanitizeHtml('<div><form><input name="a"><p>inside</p></div><p>after</p>');
    expect(unclosed).toBe('<div></div><p>after</p>');
  });

  it('[Batch 10a] blocks style-tag breakout, foreign SVG/MathML style CDATA XSS, bad-string newlines, deep image-set DoS, nested var() quoted URLs, and missing URL attrs', () => {
    // P1-1: comment removal must not create a live </style> breakout while comment obfuscation stays stripped.
    const breakout = sanitizeHtml('<style>x{}</s/**/tyle><script>alert(1)</script></style>');
    expect(breakout).toBe('<style>x{}<\\/style><script>alert(1)</script></style>');
    const breakoutVariants = sanitizeHtml('<style>x{}</s/**/TYLE/><script>1</script></s/**/tyle\t><script>2</script></style>');
    expect(breakoutVariants.slice('<style>'.length, -'</style>'.length)).not.toMatch(/<\/style(?=[/>\s]|$)/i);
    expect(breakoutVariants).toBe('<style>x{}<\\/sTYLE/><script>1</script><\\/style\t><script>2</script></style>');
    expect(cleanCss('.a{background:u/**/rl("https://evil.test/x");b:vb/**/script:alert(1)} @im/**/port "x.css"; .ok{color:red}')).toBe(
      '.a{background:;b:}  .ok{color:red}',
    );

    // P1-2: escape <, >, & inside foreign <svg>/<math> <style>, preserving HTML5/XML semantics and integration points.
    const svgCdata = sanitizeHtml('<svg><style><![CDATA[<img src=x onerror=alert(1)>]]></style></svg>');
    expect(svgCdata).toBe('<svg><style>&lt;img src=x onerror=alert(1)&gt;</style></svg>');
    expect(svgCdata).not.toMatch(/<(?:img|script)\b/i);
    const svgScriptCdata = sanitizeHtml('<svg><style><![CDATA[</style><script>alert(1)</script>]]></style></svg>');
    expect(svgScriptCdata).toBe('<svg><style>&lt;/style&gt;&lt;script&gt;alert(1)&lt;/script&gt;</style></svg>');
    const mathCdata = sanitizeHtml('<math><style><![CDATA[<img src=x onerror=alert(1)>]]></style></math>');
    expect(mathCdata).toBe('<math><style>&lt;img src=x onerror=alert(1)&gt;</style></math>');
    const svgMedia = sanitizeHtml('<svg><style><![CDATA[@media (width < 600px){.a{content:"a & b > c"}}]]></style></svg>');
    expect(svgMedia).toBe('<svg><style>@media (width &lt; 600px){.a{content:"a &amp; b &gt; c"}}</style></svg>');
    // Self-closing <svg/> pops immediately so following HTML <style> is not escaped as foreign XML.
    expect(sanitizeHtml('<svg/><style>@media (width < 600px){.a{color:red}}</style>')).toBe(
      '<svg></svg><style>@media (width < 600px){.a{color:red}}</style>',
    );
    // HTML integration point (<foreignObject>) switches back to rawtext HTML <style>, while nested <svg> re-enters foreign mode.
    expect(sanitizeHtml('<svg><foreignObject><style>@media (width < 600px){}</s/**/tyle><script>1</script></style></foreignObject></svg>')).toBe(
      '<svg><foreignObject><style>@media (width < 600px){}<\\/style><script>1</script></style></foreignObject></svg>',
    );
    expect(sanitizeHtml('<svg><foreignObject><svg><style><![CDATA[<img src=x onerror=alert(1)>]]></style></svg></foreignObject><style><![CDATA[<script>1</script>]]></style></svg>')).toBe(
      '<svg><foreignObject><svg><style>&lt;img src=x onerror=alert(1)&gt;</style></svg></foreignObject><style>&lt;script&gt;1&lt;/script&gt;</style></svg>',
    );
    // <annotation-xml> without HTML/XHTML encoding stays foreign; with text/html it is an HTML integration point.
    expect(sanitizeHtml('<math><annotation-xml><style>@media (width < 600px){}</style></annotation-xml></math>')).toBe(
      '<math><annotation-xml><style>@media (width &lt; 600px){}</style></annotation-xml></math>',
    );
    expect(sanitizeHtml('<math><annotation-xml encoding="text/html"><style>@media (width < 600px){}</style></annotation-xml></math>')).toBe(
      '<math><annotation-xml encoding="text/html"><style>@media (width < 600px){}</style></annotation-xml></math>',
    );

    // P1-3: unescaped \n, \r, \f terminate CSS strings (while backslash-newline continuations stay inside strings).
    expect(cleanCss('.a{content:"x\n;background:u/**/rl("https://evil.test/x");}')).toBe('.a{content:"x\n;background:;}');
    expect(cleanCss('.a{content:"x\r;background:u/**/rl(https://evil.test/x);}')).toBe('.a{content:"x\r;background:;}');
    expect(cleanCss('.a{content:"x\f;background:u/**/rl(https://evil.test/x);}')).toBe('.a{content:"x\f;background:;}');
    expect(cleanCss('.a{content:"line1\\\nline2/*kept*/";color:red}')).toBe('.a{content:"line1\\\nline2/*kept*/";color:red}');

    // P2-1: deeply nested image-set() drops cleanly without throwing RangeError.
    const deep = `.a{background:${'image-set('.repeat(5000)}"../a.png"${')'.repeat(5000)}}`;
    expect(() => cleanCss(deep)).not.toThrow();
    expect(cleanCss(deep)).toBe('.a{background:}');
    expect(cleanCss(`.a{background:image-set(${'image-set('.repeat(33)}"../a.png"${')'.repeat(33)}, "../ok.png" 1x)}`)).toBe(
      '.a{background:image-set("../ok.png" 1x)}',
    );

    // P2-2: quoted unsafe URLs inside nested var() within image-set() are dropped without breaking type("image/png").
    expect(cleanCss('.a{background:image-set(var(--x, "javascript:alert(1)") 1x)}')).toBe('.a{background:}');
    expect(cleanCss('.a{background:image-set(var(--x, "https://evil.test/x.png") 1x, "../ok.png" 2x type("image/png"))}')).toBe(
      '.a{background:image-set("../ok.png" 2x type("image/png"))}',
    );

    // P2-3: imagesrcset, background, and ping URL filtering.
    const urlAttrs = sanitizeHtml(
      '<link rel="preload" as="image" imageSrcSet="data:image/png;base64,AA 1x, https://evil.test/2x.png 2x, ../assets/ok.png 3x">' +
        '<link rel="preload" as="image" imagesrcset="javascript:alert(1) 1x, //evil.test/a.png 2x">' +
        '<body background="https://evil.test/bg.png"></body>' +
        '<table background="javascript:alert(1)"><tr><td BACKGROUND="../assets/bg.png">ok</td></tr></table>' +
        '<a href="/go" ping="https://evil.test/t /local/p\t../assets/p\njavascript:alert(1)\rdata:text/html,hi">go</a>' +
        '<a href="/go2" PING="https://evil.test/t //evil.test/t2">go2</a>',
    );
    expect(urlAttrs).toBe(
      '<link rel="preload" as="image" imagesrcset="data:image/png;base64,AA 1x, ../assets/ok.png 3x"/>' +
        '<link rel="preload" as="image"/>' +
        '<body></body>' +
        '<table><tr><td background="../assets/bg.png">ok</td></tr></table>' +
        '<a href="/go" ping="/local/p ../assets/p">go</a>' +
        '<a href="/go2">go2</a>',
    );
    expect(urlAttrs).not.toMatch(/evil\.test|javascript:|data:text\/html/i);
  });

  it('[Batch 11a] rejects backslash/schemeless external URLs and preserves foreignStack + CSS cleaning across nested <style> tags', () => {
    // P1-3: backslash/mixed-slash protocol-relative and authority-less http:/https: URLs across all URL contexts.
    const backslashAttrs = sanitizeHtml(
      '<img src="\\\\evil.test/a.png">' +
        '<a href="/\\evil.test/b">b</a>' +
        '<a href="\\/evil.test/c">c</a>' +
        '<svg><use xlink:href="https:\\evil.test/d.svg"></use></svg>' +
        '<video poster="https:evil.test/e.jpg"></video>' +
        '<table background="\\\\evil.test/bg.png"><tr><td background="https:evil.test/bg2.png">ok</td></tr></table>' +
        '<a href="/ok" ping="\\\\evil.test/p1 /\\evil.test/p2 \\/evil.test/p3 https:\\evil.test/p4 https:evil.test/p5 ../local/p">p</a>' +
        '<img srcset="\\\\evil.test/1.png 1x, /\\evil.test/2.png 2x, \\/evil.test/3.png 3x, https:\\evil.test/4.png 4x, https:evil.test/5.png 5x, ../assets/ok.png 6x">' +
        '<link rel="preload" as="image" imagesrcset="\\\\evil.test/1.png 1x, /\\evil.test/2.png 2x, \\/evil.test/3.png 3x, https:\\evil.test/4.png 4x, https:evil.test/5.png 5x, data:image/png;base64,AA 6x">' +
        '<div style="background:url(&quot;\\\\\\\\evil.test/u1.png&quot;);color:red">s</div>',
    );
    expect(backslashAttrs).not.toMatch(/evil\.test/i);
    expect(backslashAttrs).toBe(
      '<img/>' +
        '<a>b</a>' +
        '<a>c</a>' +
        '<svg><use></use></svg>' +
        '<video></video>' +
        '<table><tr><td>ok</td></tr></table>' +
        '<a href="/ok" ping="../local/p">p</a>' +
        '<img srcset="../assets/ok.png 6x"/>' +
        '<link rel="preload" as="image" imagesrcset="data:image/png;base64,AA 6x"/>' +
        '<div style="background:;color:red">s</div>',
    );
    expect(cleanCss('.a{background:url("\\\\\\\\evil.test/a.png")}')).toBe('.a{background:}');
    expect(cleanCss('.a{background:url("/\\\\evil.test/a.png")}')).toBe('.a{background:}');
    expect(cleanCss('.a{background:url("\\\\/evil.test/a.png")}')).toBe('.a{background:}');
    expect(cleanCss('.a{background:url("https:\\\\evil.test/a.png")}')).toBe('.a{background:}');
    expect(cleanCss('.a{background:url("https:evil.test/a.png")}')).toBe('.a{background:}');
    expect(cleanCss('.a{background:url("http:evil.test/a.png")}')).toBe('.a{background:}');
    expect(cleanCss('.a{background:image-set("\\\\\\\\evil.test/a.png" 1x, "https:evil.test/b.png" 2x, "../ok.png" 3x)}')).toBe(
      '.a{background:image-set("../ok.png" 3x)}',
    );
    // Single-slash relative URLs remain allowed.
    expect(cleanCss('.a{background:url("/local/a.png")}')).toBe('.a{background:url("/local/a.png")}');

    // P1-4: nested <svg>/<math> inside <style> must not pop outer foreign context and expose raw CDATA markup.
    const svgNested = sanitizeHtml('<svg><style><svg><style></style></svg></style><style><![CDATA[<img src=x onerror=alert(1)>]]></style></svg>');
    expect(svgNested).toBe('<svg><style></style><style>&lt;img src=x onerror=alert(1)&gt;</style></svg>');
    expect(svgNested).not.toMatch(/<(?:img|script)\b/i);
    const svgNestedScript = sanitizeHtml('<svg><style><svg><style></style></svg></style><style><![CDATA[<script>alert(1)</script>]]></style></svg>');
    expect(svgNestedScript).toBe('<svg><style></style><style>&lt;script&gt;alert(1)&lt;/script&gt;</style></svg>');
    expect(svgNestedScript).not.toMatch(/<(?:img|script)\b/i);

    const mathNested = sanitizeHtml('<math><style><math><style></style></math></style><style><![CDATA[<img src=x onerror=alert(1)>]]></style></math>');
    expect(mathNested).toBe('<math><style></style><style>&lt;img src=x onerror=alert(1)&gt;</style></math>');
    expect(mathNested).not.toMatch(/<(?:img|script)\b/i);
    const mathNestedScript = sanitizeHtml('<math><style><math><style></style></math></style><style><![CDATA[<script>alert(1)</script>]]></style></math>');
    expect(mathNestedScript).toBe('<math><style></style><style>&lt;script&gt;alert(1)&lt;/script&gt;</style></math>');
    expect(mathNestedScript).not.toMatch(/<(?:img|script)\b/i);

    // <foreignObject><style> stays an HTML integration point (rawtext, not XML-escaped).
    expect(sanitizeHtml('<svg><foreignObject><style>@media (width < 600px){.a{color:red}}</style></foreignObject></svg>')).toBe(
      '<svg><foreignObject><style>@media (width < 600px){.a{color:red}}</style></foreignObject></svg>',
    );

    // Nested <head> inside <style> does not receive preview <base>.
    expect(previewHtml('<svg><style><head></head></style></svg>', null).body).toBe(
      '<base href="/pages/"><svg><style></style></svg>',
    );

    // P1-5: nested/self-closing <style> must not reset the style buffer or bypass cleanCss() for trailing CSS.
    expect(sanitizeHtml('<svg><style><style/>@import "https://evil.test/x.css";</style></svg>')).toBe('<svg><style></style></svg>');
    expect(sanitizeHtml('<svg><style><style>a{}</style>x{background:url(https://evil.test/x)}</style></svg>')).toBe(
      '<svg><style>a{}x{background:}</style></svg>',
    );
    expect(
      sanitizeHtml('<svg><style id="outer"><style id="inner">a{}</style>x{width:expression(1);background:javascript:alert(1);color:red}</style></svg>'),
    ).toBe('<svg><style id="outer">a{}x{width:;background:;color:red}</style></svg>');
    expect(sanitizeHtml('<p>a</p></style><p>b</p>')).toBe('<p>a</p><p>b</p>');
  });
});

describe('previewHtml', () => {
  const nonce = 'a'.repeat(32);

  it('keeps only the nonce editor script and sets a strict policy', () => {
    const { body, csp } = previewHtml(
      '<html><head></head><body onload="bad()"><script>bad()</script>' +
        `<script nonce="${nonce}">window.previewReady=true</script>` +
        `<script nonce="${nonce}" src="https://example.invalid/x.js"></script></body></html>`,
      nonce,
    );
    expect(body).not.toContain('bad()');
    expect(body).not.toContain('example.invalid');
    expect(body).toContain('window.previewReady=true');
    expect(body).toContain('<base href="/pages/">');
    expect(csp).toContain("connect-src 'none'");
    expect(csp).toContain(`script-src 'nonce-${nonce}'`);
  });

  it('allows no script at all without a nonce, and rejects an unsafe nonce', () => {
    expect(previewHtml('<head></head><script>x()</script>', null).csp).toContain("script-src 'none'");
    expect(() => previewHtml('<html></html>', 'unsafe nonce')).toThrow('invalid preview nonce');
  });

  it('drops <base> and meta http-equiv from the document being previewed', () => {
    const { body } = previewHtml('<head><base href="https://evil.test/"><meta http-equiv="refresh" content="0"></head>', null);
    expect(body).not.toContain('evil.test');
    expect(body).not.toContain('refresh');
  });

  it('[Batch 3 regression] sanitizes extended URL attrs, srcset, obfuscated schemes, SVG data URIs, always strips base/http-equiv, and injects base via parser', () => {
    const dirty =
      '<base href="https://evil.test/"><meta http-equiv="refresh" content="0;url=https://evil.test/">' +
      '<svg><use xlink:href="javascript:alert(1)"></use><use xlink:href="#local"></use></svg>' +
      '<form action="https://evil.test/f"><button formaction="java\tscript:alert(1)">ok</button></form>' +
      '<video poster="vbscript:msgbox(1)"></video>' +
      '<img src="data:image/svg+xml;base64,PHN2Zz4=">' +
      '<img srcset="data:image/png;base64,AAAA 1x, https://evil.test/2x.png 2x, data:image/svg+xml;base64,PHN2Zz4= 3x, ../assets/ok.png 4x">' +
      '<img src="  java\tscript:alert(1)">';
    const clean = sanitizeHtml(dirty);
    expect(clean).not.toMatch(/<base|http-equiv|evil\.test|javascript|vbscript|svg\+xml|alert\(|msgbox/i);
    expect(clean).toContain('xlink:href="#local"');
    expect(clean).toContain('srcset="data:image/png;base64,AAAA 1x, ../assets/ok.png 4x"');

    // Trailing-comma data: URLs must not swallow subsequent external candidates.
    expect(sanitizeHtml('<img srcset="data:image/png;base64, https://evil.test/2x.png 2x">')).not.toMatch(/evil\.test/i);
    expect(sanitizeHtml('<img srcset="data:image/png;,&#x09;https://evil.test/2x.png 2x">')).not.toMatch(/evil\.test/i);

    // previewHtml injects <base href="/pages/"> at the real <head> tag, not inside a <style> literal string.
    const { body } = previewHtml('<html><style>.x::after{content:"<head>"}</style><head lang="en"><title>t</title></head><body>ok</body></html>', null);
    expect(body).toContain('<head lang="en"><base href="/pages/"><title>t</title></head>');
    expect(body).not.toContain('content:"<head><base href="/pages/">"');
  });
});

const page = (id: string, html = `<div class="post">${id}</div>`, extra: Record<string, unknown> = {}) => ({
  id,
  name: id.toUpperCase(),
  width: 300,
  height: 400,
  html,
  ...extra,
});

describe('savePayload', () => {
  it('writes sanitized pages, replaces the page list and bumps the revision', async () => {
    const { project, rt } = await editorFixture();
    const saved = await savePayload(project, { pages: [page('p1', '<div class="post" onclick="x()">one<script>y()</script></div>'), page('cover', '<div class="post">c</div>', { role: 'cover' })] });
    expect(saved.map((s) => s.id)).toEqual(['p1', 'cover']);
    const reloaded = await Project.load(rt, project.root);
    expect(reloaded.manifest.pages.map((p) => [p.id, p.htmlPath, p.role])).toEqual([
      ['p1', 'pages/p1.html', 'content'],
      ['cover', 'pages/cover.html', 'cover'],
    ]);
    const html = await reloaded.readPageHtml('p1');
    expect(html).toBe('<div class="post">one</div>');
    expect(saved[0]!.sha256).toBe(sha256(html));
    expect(reloaded.manifest.revision).toBe(1);
  });

  it('accepts the whole manifest payload the editor sends and integer-like sizes', async () => {
    const { project } = await editorFixture();
    await savePayload(project, { manifest: { pages: [page('p1', '<div class="post">x</div>', { width: '320', height: 480 })] } });
    expect(project.manifest.pages[0]).toMatchObject({ width: 320, height: 480 });
  });

  it.each([
    ['an unsafe page id', { pages: [page('../x')] }, 'invalid or duplicate page id'],
    ['a duplicate page id', { pages: [page('a'), page('a')] }, 'invalid or duplicate page id'],
    ['no pages', { pages: [] }, 'project needs at least one page'],
    ['a canvas size of 0', { pages: [page('a', 'x', { width: 0 })] }, 'invalid canvas size'],
    ['a canvas size over the limit', { pages: [page('a', 'x', { height: 16385 })] }, 'invalid canvas size'],
    ['a size that is not a number', { pages: [page('a', 'x', { width: 'wide' })] }, 'invalid canvas size'],
    ['an unknown mode', { mode: 'wild', pages: [page('a')] }, 'invalid project mode'],
    ['html that is not text', { pages: [{ id: 'a', html: 5 }] }, 'page html must be a string'],
  ])('rejects %s before writing anything', async (_name, payload, message) => {
    const { project, rt } = await editorFixture();
    const before = await project.readPageHtml('p1');
    await expect(savePayload(project, payload)).rejects.toMatchObject({ name: 'ValueError', message });
    expect(await rt.fs.readText(project.abs('pages/p1.html'))).toBe(before);
    expect(project.manifest.revision).toBe(0);
  });

  it('links the CSS of installed fonts unless the page embeds the family', async () => {
    const { project } = await editorFixture();
    project.manifest.fonts = [
      { id: 'a', cssFamily: 'Family A', cssPath: 'css/a.css' },
      { id: 'b', cssFamily: 'Family B', cssPath: 'css/b.css' },
    ];
    await savePayload(project, {
      pages: [page('p1', "<html><head><style>@font-face { font-family: 'Family B'; src: url(data:font/woff2;base64,AA) }</style><link rel=\"stylesheet\" href=\"../css/old.css\"></head><body></body></html>")],
    });
    const html = await project.readPageHtml('p1');
    expect(html).toContain('<link rel="stylesheet" href="../css/a.css"></head>');
    expect(html).not.toContain('css/b.css');
    expect(html).not.toContain('css/old.css');
  });

  it('drops the series review when the page list changes, keeps it when only the content changes', async () => {
    const { project } = await editorFixture();
    project.manifest.seriesReview = { reviewer: 'agent' };
    await savePayload(project, { pages: [page('p1', '<div class="post">changed</div>')] });
    expect(project.manifest.seriesReview).toBeUndefined(); // new HTML always invalidates reviews (writePageHtml)
    project.manifest.seriesReview = { reviewer: 'agent' };
    await savePayload(project, { pages: [page('p1', '<div class="post">changed</div>')] });
    expect(project.manifest.seriesReview).toEqual({ reviewer: 'agent' });
    await savePayload(project, { pages: [page('p1', '<div class="post">changed</div>'), page('p2')] });
    expect(project.manifest.seriesReview).toBeUndefined();
  });

  it('rolls the project back when a write fails half way', async () => {
    const { project, rt } = await editorFixture();
    const before = await project.readPageHtml('p1');
    const write = rt.fs.writeFile.bind(rt.fs);
    const spy = vi.spyOn(rt.fs, 'writeFile').mockImplementation((path, data) => {
      if (/p2\.html\.[^/\\]+\.tmp$/.test(path)) return Promise.reject(new Error('disk full'));
      return write(path, data);
    });
    await expect(savePayload(project, { pages: [page('p1', '<div class="post">new</div>'), page('p2')] })).rejects.toThrow('disk full');
    spy.mockRestore();
    expect(await rt.fs.readText(project.abs('pages/p1.html'))).toBe(before);
    expect(await rt.fs.stat(project.abs('pages/p2.html'))).toBeNull();
    const reloaded = await Project.load(rt, project.root);
    expect(reloaded.manifest.pages.map((p) => p.id)).toEqual(['p1']);
  });
});
