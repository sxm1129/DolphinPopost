import { describe, expect, it } from 'vitest';
import { cleanHTML, stripEditorAttrs } from './clean';

describe('cleanHTML', () => {
  it('removes contenteditable, spellcheck and data-pp-* everywhere', () => {
    const html = 'a <b data-pp-id="n1" contenteditable="true" class="x">b</b><span spellcheck="false" data-pp-sel="text" data-keep="1">c<i data-pp-hl>d</i></span>';
    expect(cleanHTML(document, html)).toBe('a <b class="x">b</b><span data-keep="1">c<i>d</i></span>');
  });

  it('leaves plain content untouched', () => {
    expect(cleanHTML(document, 'x &amp; y<br>z')).toBe('x &amp; y<br>z');
  });

  it('does not load resources while cleaning', () => {
    expect(cleanHTML(document, '<img src="http://invalid.invalid/x.png" data-pp-id="n1">')).toBe('<img src="http://invalid.invalid/x.png">');
  });

  it('strips one element', () => {
    const el = document.createElement('p');
    el.setAttribute('contenteditable', 'true');
    el.setAttribute('data-pp-id', 'n1');
    el.setAttribute('id', 'keep');
    stripEditorAttrs(el);
    expect(el.outerHTML).toBe('<p id="keep"></p>');
  });

  it('removes forbidden tags, unsafe meta, event handlers, srcdoc, and unsafe URLs (including nested templates)', () => {
    const html =
      '<p onclick="evil()" ONLOAD="x" srcdoc="y">ok</p>' +
      '<script>alert(1)</script><iframe src="https://evil.example"></iframe>' +
      '<object data="x"></object><embed src="y"><base href="https://evil.example/"><form action="https://evil.example"><input></form>' +
      '<meta http-equiv="refresh" content="0;url=https://evil.example">' +
      '<meta http-equiv="Content-Security-Policy" content="default-src *">' +
      '<template><script>t()</script><img src="x" onerror="t()"></template>';
    expect(cleanHTML(document, html)).toBe('<p>ok</p><template><img src="x"></template>');
  });

  it('strips obfuscated javascript:, vbscript:, and data:text/html across URL attrs and srcset while keeping safe URLs', () => {
    const html =
      '<a href="&#106;ava&#x09;script&colon;alert(1)">a</a>' +
      '<a href="vb\tscript:msgbox(1)">b</a>' +
      '<a href="data: text/html,<script>1</script>">c</a>' +
      '<button formaction="javascript:alert(1)" action="data&#58;text/html,hi">d</button>' +
      '<video poster="\u0001javascript:alert(1)"></video>' +
      '<svg><a xlink:href="javascript:alert(1)"><text>t</text></a></svg>' +
      '<img src="data:image/png;base64,AAAA" srcset="data:image/png;base64,AAAA 1x, javascript:alert(1) 2x, data:text/html,x 3x">' +
      '<img src="data:image/png;base64,BBBB" srcset="data: text/html,x 1x">' +
      '<img src="ok.png" srcset="vbscript:x 1x">';
    const cleaned = cleanHTML(document, html);
    expect(cleaned).not.toMatch(/javascript|vbscript|text\/html|formaction|action=|poster=|xlink:href/i);
    expect(cleaned).toContain('<img src="data:image/png;base64,AAAA" srcset="data:image/png;base64,AAAA 1x">');
    expect(cleaned).not.toContain('data: text/html');
    expect(cleaned).toContain('<img src="ok.png">');
  });

  it('keeps Popost exact static CSP meta untouched', () => {
    const csp =
      '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data: blob: https: http:; style-src \'unsafe-inline\'; font-src data: https: http:">';
    expect(cleanHTML(document, csp)).toBe(csp);
  });
});
