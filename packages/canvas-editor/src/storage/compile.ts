/**
 * Compile a multi-page skill project into one editor document, and split it back (port of the product's
 * local-api.mjs; behaviour identical, see current-contracts.md §4.6). Pure functions: everything fetched
 * from the server is passed in. Native scoped CSS keeps independently authored pages from restyling each other.
 */

import { splitSrcset } from '../core/url-sanitize';

export interface ManifestPage {
  id: string;
  name?: string;
  width: number;
  height: number;
  role?: string;
  /** Page file path relative to the project root, e.g. `pages/p1.html`. */
  htmlPath: string;
  html: string;
}

export interface ProjectManifest {
  pages: ManifestPage[];
}

export interface CompileEnv {
  /** Origin of the editor page; URLs on any other origin are rejected. */
  origin: string;
  /** Raw text of a same-origin stylesheet; must throw when it cannot be read. */
  fetchStylesheet: (url: URL) => Promise<string>;
}

export interface PreviousPage {
  id: string;
  width: number;
  height: number;
  role?: string;
}

export interface SplitContext {
  previousPages: readonly PreviousPage[];
  /** Size used for pages that have no size anywhere else (`__POPOST_LOCAL__` width/height). */
  defaultSize: { width: number; height: number };
  /** Random page id; defaults to `p-` + 12 hex chars. */
  newPageId?: () => string;
}

export interface SplitPage {
  id: string;
  name: string;
  width: number;
  height: number;
  role: string;
  html: string;
}

const parse = (html: string): Document => new DOMParser().parseFromString(html, 'text/html');

/* ------------------------------------------------------------------------------------------ */
/* URL rewriting                                                                              */
/* ------------------------------------------------------------------------------------------ */

/** Rewrite a URL to the root-relative-from-`/pages/` form (`../<path>`). */
export function relative(url: string, base: string, origin: string): string {
  if (!url || /^(data:|blob:|#)/i.test(url)) return url;
  const resolved = new URL(url, base);
  if (resolved.origin !== origin) throw new Error('本地工程不能依赖站外资源，请先导入图片和字体。');
  return '../' + resolved.pathname.slice(1) + resolved.search + resolved.hash;
}

const isCssWs = (ch: string | undefined): boolean => ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f';
const isCssIdentChar = (ch: string | undefined): boolean => {
  if (ch === undefined) return false;
  const code = ch.charCodeAt(0);
  return (
    code >= 0x80 ||
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    ch === '_' ||
    ch === '-'
  );
};

const decodeCssEscapes = (input: string): string =>
  input.replace(
    /\\(?:([0-9a-fA-F]{1,6})(?:\r\n|[ \t\r\n\f])?|(\r\n|[\n\r\f])|([\s\S]))/g,
    (_all, hex: string | undefined, newline: string | undefined, ch: string | undefined) => {
      if (hex !== undefined) {
        const code = parseInt(hex, 16);
        return code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) ? '\ufffd' : String.fromCodePoint(code);
      }
      if (newline !== undefined) return '';
      return ch ?? '';
    },
  );

const escapeCssDoubleQuoted = (value: string): string =>
  value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r/g, '\\d ').replace(/\n/g, '\\a ').replace(/\f/g, '\\c ');

const stripCommentsMapped = (css: string, replaceCommentWithSpace: boolean): { text: string; map: number[] } => {
  let text = '';
  const map: number[] = [];
  let quote = '';
  for (let i = 0; i < css.length; i++) {
    const ch = css[i];
    if (ch === '\\' && i + 1 < css.length) {
      if (css[i + 1] === '\r' && css[i + 2] === '\n') {
        text += '\\\r\n';
        map.push(i, i + 1, i + 2);
        i += 2;
      } else {
        text += ch + css[i + 1];
        map.push(i, i + 1);
        i++;
      }
      continue;
    }
    if (quote) {
      if (ch === quote || ch === '\n' || ch === '\r' || ch === '\f') quote = '';
      text += ch;
      map.push(i);
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      text += ch;
      map.push(i);
      continue;
    }
    if (ch === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      if (end === -1) break;
      if (replaceCommentWithSpace) {
        text += ' ';
        map.push(i);
      }
      i = end + 1;
      continue;
    }
    text += ch;
    map.push(i);
  }
  return { text, map };
};

const readCssString = (css: string, start: number): { raw: string; end: number } => {
  const quote = css[start];
  let i = start + 1;
  while (i < css.length) {
    const ch = css[i];
    if (ch === '\\' && i + 1 < css.length) {
      i += css[i + 1] === '\r' && css[i + 2] === '\n' ? 3 : 2;
      continue;
    }
    if (ch === quote) return { raw: css.slice(start + 1, i), end: i + 1 };
    if (ch === '\n' || ch === '\r' || ch === '\f') return { raw: css.slice(start + 1, i), end: i };
    i++;
  }
  return { raw: css.slice(start + 1), end: css.length };
};

const readCssIdent = (css: string, start: number): { value: string; end: number } => {
  let i = start;
  let value = '';
  while (i < css.length) {
    const ch = css[i];
    if (ch === '\\') {
      if (i + 1 >= css.length || css[i + 1] === '\n' || css[i + 1] === '\r' || css[i + 1] === '\f') break;
      const hex = /^\\([0-9a-fA-F]{1,6})(?:\r\n|[ \t\r\n\f])?/.exec(css.slice(i));
      if (hex) {
        const code = parseInt(hex[1], 16);
        value += code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) ? '\ufffd' : String.fromCodePoint(code);
        i += hex[0].length;
        continue;
      }
      value += css[i + 1];
      i += 2;
      continue;
    }
    if (!isCssIdentChar(ch)) break;
    value += ch;
    i++;
  }
  return { value, end: i };
};

const findMatchingParen = (css: string, openParen: number): number => {
  let depth = 0;
  let i = openParen;
  while (i < css.length) {
    const ch = css[i];
    if (ch === '\\' && i + 1 < css.length) {
      i += css[i + 1] === '\r' && css[i + 2] === '\n' ? 3 : 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      i = readCssString(css, i).end;
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return i + 1;
    }
    i++;
  }
  return css.length;
};

const parseUrlCall = (css: string, openParen: number): { rawInner: string; end: number } => {
  let i = openParen + 1;
  while (i < css.length && isCssWs(css[i])) i++;
  if (i < css.length && (css[i] === '"' || css[i] === "'")) {
    const str = readCssString(css, i);
    let end = str.end;
    while (end < css.length && isCssWs(css[end])) end++;
    if (end < css.length && css[end] === ')') return { rawInner: str.raw, end: end + 1 };
    return { rawInner: str.raw, end: findMatchingParen(css, openParen) };
  }
  let j = i;
  while (j < css.length) {
    const ch = css[j];
    if (ch === '\\' && j + 1 < css.length) {
      j += css[j + 1] === '\r' && css[j + 2] === '\n' ? 3 : 2;
      continue;
    }
    if (ch === ')') return { rawInner: css.slice(i, j), end: j + 1 };
    j++;
  }
  return { rawInner: css.slice(i), end: css.length };
};

const MAX_CSS_FUNC_DEPTH = 32;
const URL_SCHEME_OR_PROTOCOL_RELATIVE = /^(?:[a-z][a-z0-9+.-]*:|[/\\]{2})/i;

const inspectImageSetQuotedFallback = (raw: string, base: string, origin: string): void => {
  const normalized = decodeCssEscapes(raw).replace(/[\u0000-\u0020\u007f]+/g, '');
  if (URL_SCHEME_OR_PROTOCOL_RELATIVE.test(normalized)) {
    relative(normalized, base, origin);
  }
};

const rewriteCssImageSet = (
  fn: string,
  css: string,
  openParen: number,
  base: string,
  origin: string,
  nestingDepth = 0,
): { text: string; end: number } => {
  if (nestingDepth >= MAX_CSS_FUNC_DEPTH) throw new Error('CSS 嵌套层级过深。');
  const end = findMatchingParen(css, openParen);
  const closeIdx = end > openParen + 1 && css[end - 1] === ')' ? end - 1 : end;
  const inner = css.slice(openParen + 1, closeIdx);
  let out = '';
  let depth = 0;
  let i = 0;
  while (i < inner.length) {
    const ch = inner[i];
    if (ch === '"' || ch === "'") {
      const str = readCssString(inner, i);
      if (depth === 0) {
        const rewritten = relative(decodeCssEscapes(str.raw).trim(), base, origin);
        out += `"${escapeCssDoubleQuoted(rewritten)}"`;
      } else {
        inspectImageSetQuotedFallback(str.raw, base, origin);
        out += inner.slice(i, str.end);
      }
      i = str.end;
      continue;
    }
    if (ch === '\\' && (i + 1 >= inner.length || inner[i + 1] === '\n' || inner[i + 1] === '\r' || inner[i + 1] === '\f')) {
      out += ch;
      i++;
      continue;
    }
    if (ch === '\\' || isCssIdentChar(ch)) {
      const ident = readCssIdent(inner, i);
      const lower = ident.value.toLowerCase();
      if (inner[ident.end] === '(') {
        if (lower === 'url') {
          const call = parseUrlCall(inner, ident.end);
          const rewritten = relative(decodeCssEscapes(call.rawInner).trim(), base, origin);
          out += `url("${escapeCssDoubleQuoted(rewritten)}")`;
          i = call.end;
          continue;
        }
        if (lower === 'image-set' || lower === '-webkit-image-set') {
          const nested = rewriteCssImageSet(lower, inner, ident.end, base, origin, nestingDepth + 1);
          out += nested.text;
          i = nested.end;
          continue;
        }
        depth++;
        out += inner.slice(i, ident.end + 1);
        i = ident.end + 1;
        continue;
      }
      out += inner.slice(i, ident.end);
      i = ident.end;
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')' && depth > 0) depth--;
    out += ch;
    i++;
  }
  return { text: `${fn}(${out}${closeIdx < end ? ')' : ''}`, end };
};

const scanCssURLs = (css: string, base: string, origin: string, replaceCommentWithSpace: boolean): string => {
  const { text, map } = stripCommentsMapped(css, replaceCommentWithSpace);
  if (!text.length) return css;
  let out = '';
  let origCursor = 0;
  let i = 0;
  const emitReplacement = (start: number, end: number, replacement: string) => {
    if (!replaceCommentWithSpace) return;
    const origStart = map[start]!;
    const origEnd = map[end - 1]! + 1;
    out += css.slice(origCursor, origStart) + replacement;
    origCursor = origEnd;
  };
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      i = readCssString(text, i).end;
      continue;
    }
    if (ch === '@') {
      const ident = readCssIdent(text, i + 1);
      if (ident.value.toLowerCase() === 'import') {
        let j = ident.end;
        while (j < text.length && isCssWs(text[j])) j++;
        if (j < text.length && (text[j] === '"' || text[j] === "'")) {
          const str = readCssString(text, j);
          const rewritten = relative(decodeCssEscapes(str.raw).trim(), base, origin);
          emitReplacement(i, str.end, `@import "${escapeCssDoubleQuoted(rewritten)}"`);
          i = str.end;
          continue;
        }
      }
      i = ident.end;
      continue;
    }
    if (ch === '\\' && (i + 1 >= text.length || text[i + 1] === '\n' || text[i + 1] === '\r' || text[i + 1] === '\f')) {
      i++;
      continue;
    }
    if (ch === '\\' || isCssIdentChar(ch)) {
      const ident = readCssIdent(text, i);
      const lower = ident.value.toLowerCase();
      if (text[ident.end] === '(') {
        if (lower === 'url') {
          const call = parseUrlCall(text, ident.end);
          const rewritten = relative(decodeCssEscapes(call.rawInner).trim(), base, origin);
          emitReplacement(i, call.end, `url("${escapeCssDoubleQuoted(rewritten)}")`);
          i = call.end;
          continue;
        }
        if (lower === 'image-set' || lower === '-webkit-image-set') {
          const rewritten = rewriteCssImageSet(lower, text, ident.end, base, origin);
          emitReplacement(i, rewritten.end, rewritten.text);
          i = rewritten.end;
          continue;
        }
      }
      i = ident.end;
      continue;
    }
    i++;
  }
  return replaceCommentWithSpace ? out + css.slice(origCursor) : css;
};

/** Rewrite every `url(...)`, `image-set(...)`, `-webkit-image-set(...)` and `@import "..."` of a CSS text with `relative()`. */
export function cssURLs(css: string, base: string, origin: string): string {
  const rewritten = scanCssURLs(css, base, origin, true);
  // Defense in depth: also reject external URLs hidden inside comment-split keywords (e.g. u/**/rl, @im/**/port, image-/**/set).
  if (css.includes('/*')) scanCssURLs(css, base, origin, false);
  return rewritten;
}

/* ------------------------------------------------------------------------------------------ */
/* Scoped CSS                                                                                 */
/* ------------------------------------------------------------------------------------------ */

const INHERITED =
  /^(--|background(?:-|$)|color$|font(?:-|$)|line-height$|letter-spacing$|word-spacing$|text-(?:align|transform|indent|rendering)$|direction$|writing-mode$|white-space$|visibility$)/;

/** Split a selector list at top-level commas (quotes, brackets and escapes respected). */
export function selectorList(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote = '';
  let escaped = false;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (c === '\\') {
      escaped = true;
      continue;
    }
    if (quote) {
      if (c === quote) quote = '';
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      continue;
    }
    if (c === '(' || c === '[') depth++;
    else if (c === ')' || c === ']') depth--;
    else if (c === ',' && !depth) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

function declarationText(style: CSSStyleDeclaration, keep: (property: string) => boolean): string {
  return [...style]
    .filter(keep)
    .map((p) => `${p}:${style.getPropertyValue(p)}${style.getPropertyPriority(p) ? '!important' : ''}`)
    .join(';');
}

function scopeSelector(selector: string, style: CSSStyleDeclaration, rootNode: Element): string {
  if (/^\s*(?::root|html|body)\s*$/.test(selector)) return `:scope{${declarationText(style, (p) => INHERITED.test(p))}}`;
  const stripped = selector.trim().replace(/^(?:(?:html|body|:root)\s+)+/, '');
  const first = stripped.match(/^[^\s>+~]+/)?.[0];
  let targets = stripped;
  try {
    if (first && rootNode.matches(first)) targets += ',' + ':scope' + stripped.slice(first.length);
  } catch {
    /* selector the browser cannot match against the root: no extra :scope variant */
  }
  return `${targets}{${style.cssText}}`;
}

const neutralizeStyleClose = (css: string): string => css.replace(/<\/(?=style(?=[\s/>]|$))/gi, '<\\/');

const scanForCssImport = (css: string, replaceCommentWithSpace: boolean): boolean => {
  const { text } = stripCommentsMapped(css, replaceCommentWithSpace);
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      i = readCssString(text, i).end;
      continue;
    }
    if (ch === '@') {
      const ident = readCssIdent(text, i + 1);
      if (ident.value.toLowerCase() === 'import') return true;
      i = Math.max(ident.end, i + 1);
      continue;
    }
    if (ch === '\\' && (i + 1 >= text.length || text[i + 1] === '\n' || text[i + 1] === '\r' || text[i + 1] === '\f')) {
      i++;
      continue;
    }
    if (ch === '\\' || isCssIdentChar(ch)) {
      const ident = readCssIdent(text, i);
      if (ident.value.toLowerCase() === 'url' && text[ident.end] === '(') {
        i = parseUrlCall(text, ident.end).end;
        continue;
      }
      i = Math.max(ident.end, i + 1);
      continue;
    }
    i++;
  }
  return false;
};

const hasCssImportRule = (css: string): boolean =>
  scanForCssImport(css, true) || (css.includes('/*') && scanForCssImport(css, false));

/**
 * Transform page CSS: `@font-face` rules are hoisted (document-wide) and emitted first, everything else is
 * wrapped in one native `@scope { ... }` block whose scope root is the page root. Needs `CSSStyleSheet`.
 */
export function scopedCSS(css: string, rootNode: Element): string {
  // CSSStyleSheet.replaceSync() silently discards @import rules; reject them explicitly instead.
  if (hasCssImportRule(css)) {
    throw new Error('暂不支持 CSS @import 规则，请使用 <link rel="stylesheet"> 或内联样式。');
  }
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(css);
  const fontFaces: string[] = [];
  function rules(list: CSSRuleList): string {
    return [...list]
      .map((rule) => {
        // Font faces are document-wide registrations; inside @scope the editor would silently fall back.
        if (rule.type === CSSRule.FONT_FACE_RULE) {
          fontFaces.push(rule.cssText);
          return '';
        }
        if (rule.type === CSSRule.STYLE_RULE) {
          const styleRule = rule as CSSStyleRule;
          return selectorList(styleRule.selectorText)
            .map((selector) => scopeSelector(selector, styleRule.style, rootNode))
            .join('\n');
        }
        const nested = (rule as CSSGroupingRule).cssRules as CSSRuleList | undefined;
        if (nested && !/^@(?:font-face|keyframes)/i.test(rule.cssText)) {
          return rule.cssText.slice(0, rule.cssText.indexOf('{') + 1) + rules(nested) + '}';
        }
        return rule.cssText;
      })
      .join('\n');
  }
  const scoped = rules(sheet.cssRules);
  return neutralizeStyleClose(fontFaces.join('\n') + '\n@scope {\n' + scoped + '\n}');
}

/* ------------------------------------------------------------------------------------------ */
/* Compile                                                                                    */
/* ------------------------------------------------------------------------------------------ */

type StylesheetCache = Map<string, Promise<string>>;

function loadStylesheet(url: URL, cache: StylesheetCache, env: CompileEnv): Promise<string> {
  let entry = cache.get(url.href);
  if (!entry) {
    entry = env.fetchStylesheet(url).then((text) => cssURLs(text, url.href, env.origin));
    cache.set(url.href, entry);
  }
  return entry;
}

/** CSS of the given `style` / `link[rel=stylesheet]` nodes, `url()`s rewritten; external links throw `externalMessage`. */
async function collectCSS(nodes: Iterable<Element>, base: string, externalMessage: string, cache: StylesheetCache, env: CompileEnv): Promise<string> {
  let css = '';
  for (const node of nodes) {
    if (node.tagName.toUpperCase() === 'STYLE') {
      css += cssURLs(node.textContent ?? '', base, env.origin) + '\n';
    } else {
      const url = new URL(node.getAttribute('href') ?? '', base);
      if (url.origin !== env.origin) throw new Error(externalMessage);
      css += (await loadStylesheet(url, cache, env)) + '\n';
    }
  }
  return css;
}

function newStyle(doc: Document, dataFlag: 'popostStyle' | 'popostHeadStyle', css: string): HTMLStyleElement {
  const style = doc.createElement('style');
  style.dataset[dataFlag] = '';
  style.textContent = css;
  return style;
}

async function scopeUnconverted(doc: Document, root: Element, base: string, cache: StylesheetCache, env: CompileEnv): Promise<void> {
  const css = await collectCSS(doc.querySelectorAll('style,link[rel~="stylesheet" i]'), base, '请先将字体和样式保存到工程内', cache, env);
  // Styles live inside their own root; duplicating a page duplicates its style scope too.
  root.querySelectorAll('style,link[rel~="stylesheet" i]').forEach((n) => n.remove());
  root.prepend(newStyle(doc, 'popostStyle', scopedCSS(css, root)));
}

async function scopeConverted(doc: Document, root: Element, base: string, cache: StylesheetCache, env: CompileEnv): Promise<void> {
  const css = await collectCSS(doc.head.querySelectorAll('style,link[rel~="stylesheet" i]'), base, '本地样式文件不可指向站外', cache, env);
  root.querySelectorAll('style[data-popost-head-style]').forEach((n) => n.remove());
  if (css.trim()) root.append(newStyle(doc, 'popostHeadStyle', scopedCSS(css, root)));
}

const SRCSET_DESCRIPTOR_RE = /^\s*(?:\d+(?:\.\d+)?(?:e[+-]?\d+)?x|\d+w)\s*$/i;

function rewriteSrcset(raw: string, base: string, origin: string): string {
  const out: string[] = [];
  for (const part of splitSrcset(raw)) {
    const match = part.match(/^(\S+)([\s\S]*)$/);
    if (!match) continue;
    const url = match[1]!;
    const rest = match[2]!;
    if (/^data:[^,\s]*,$/i.test(url) && rest.trim() && !SRCSET_DESCRIPTOR_RE.test(rest)) {
      out.push(url + ' ' + rewriteSrcset(rest.trimStart(), base, origin));
      continue;
    }
    out.push(relative(url, base, origin) + rest);
  }
  return out.join(', ');
}

function rewriteResourceUrls(root: Element, base: string, origin: string): void {
  for (const node of [root, ...root.querySelectorAll('*')]) {
    for (const attr of ['src', 'href', 'poster', 'xlink:href']) {
      if (node.hasAttribute(attr)) node.setAttribute(attr, relative(node.getAttribute(attr) ?? '', base, origin));
    }
    for (const attr of ['srcset', 'imagesrcset']) {
      if (node.hasAttribute(attr)) node.setAttribute(attr, rewriteSrcset(node.getAttribute(attr) ?? '', base, origin));
    }
    if (node.hasAttribute('style')) node.setAttribute('style', cssURLs(node.getAttribute('style') ?? '', base, origin));
  }
}

function stampRoot(root: HTMLElement, page: ManifestPage): void {
  root.classList.add('slide');
  root.dataset.popostPage = page.id;
  root.dataset.popostWidth = String(page.width);
  root.dataset.popostHeight = String(page.height);
  root.dataset.popostName = page.name || page.id;
  root.style.width = page.width + 'px';
  root.style.height = page.height + 'px';
  if (!root.style.position) root.style.position = 'relative';
  if (!root.style.overflow) root.style.overflow = 'hidden';
}

async function pageNode(page: ManifestPage, cache: StylesheetCache, env: CompileEnv): Promise<string> {
  const doc = parse(page.html);
  const root = doc.querySelector<HTMLElement>('.slide[data-popost-page],.post,.page');
  if (!root) throw new Error(`页面 ${page.id} 缺少 .post/.page 画布根节点`);
  const base = new URL(page.htmlPath, env.origin + '/').href;
  if (root.hasAttribute('data-popost-page')) await scopeConverted(doc, root, base, cache, env);
  else await scopeUnconverted(doc, root, base, cache, env);
  rewriteResourceUrls(root, base, env.origin);
  stampRoot(root, page);
  return root.outerHTML;
}

const COMPILED_HEAD = '<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;padding:0}.slide{box-sizing:border-box}</style></head><body>';

export async function compileProject(manifest: ProjectManifest, env: CompileEnv): Promise<string> {
  const cache: StylesheetCache = new Map();
  const pages = await Promise.all(manifest.pages.map((page) => pageNode(page, cache, env)));
  return COMPILED_HEAD + pages.join('\n') + '</body></html>';
}

/* ------------------------------------------------------------------------------------------ */
/* Split                                                                                      */
/* ------------------------------------------------------------------------------------------ */

function randomPageId(): string {
  return 'p-' + crypto.randomUUID().replace(/-/g, '').slice(0, 12);
}

function uniquePageId(node: HTMLElement, used: Set<string>, newPageId: () => string): string {
  let id = node.dataset.popostPage;
  if (!id || !/^[\w-]{1,64}$/.test(id) || used.has(id)) id = newPageId();
  used.add(id);
  node.dataset.popostPage = id;
  return id;
}

/** Deduplicate `@font-face` blocks (whitespace-normalised equality) inside one page file. */
function dedupeFontFaces(html: string): string {
  const faces = new Set<string>();
  return html.replace(/@font-face\s*\{[^{}]*\}/gi, (rule) => {
    const key = rule.replace(/\s+/g, ' ').trim();
    if (faces.has(key)) return '';
    faces.add(key);
    return rule;
  });
}

function pageDocument(doc: Document, node: HTMLElement): string {
  // Code-panel head styles are kept with each page; original scoped styles remain local.
  const head = doc.head.cloneNode(true) as HTMLHeadElement;
  head.querySelectorAll('script,base,meta[http-equiv]').forEach((n) => n.remove());
  const html = '<!doctype html><html><head><meta charset="utf-8">' + head.innerHTML + '</head><body style="margin:0">' + node.outerHTML + '</body></html>';
  return dedupeFontFaces(html);
}

function parsePositiveFinite(value: unknown): number | undefined {
  if (typeof value === 'string') {
    if (value.trim() === '') return undefined;
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : undefined;
  }
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function resolveDimension(raw: string | undefined, previous: number | undefined, fallback: number, label: string): number {
  const resolved = parsePositiveFinite(raw) ?? parsePositiveFinite(previous) ?? parsePositiveFinite(fallback);
  if (resolved === undefined) throw new Error(`无效的页面${label}`);
  return resolved;
}

/** Top-level `.slide` elements (not nested in another `.slide`) become the pages of the project. */
export function splitProject(content: string, ctx: SplitContext): SplitPage[] {
  const doc = parse(content);
  const slides = [...doc.querySelectorAll<HTMLElement>('.slide')].filter((n) => !n.parentElement?.closest('.slide'));
  if (!slides.length) throw new Error('请至少保留一页图文');
  const used = new Set<string>();
  const newPageId = ctx.newPageId ?? randomPageId;
  return slides.map((node, i) => {
    const id = uniquePageId(node, used, newPageId);
    const previous = ctx.previousPages.find((p) => p.id === id);
    const width = resolveDimension(node.dataset.popostWidth, previous?.width, ctx.defaultSize.width, '宽度');
    const height = resolveDimension(node.dataset.popostHeight, previous?.height, ctx.defaultSize.height, '高度');
    if (node.dataset.popostWidth !== undefined && parsePositiveFinite(node.dataset.popostWidth) === undefined) {
      node.dataset.popostWidth = String(width);
    }
    if (node.dataset.popostHeight !== undefined && parsePositiveFinite(node.dataset.popostHeight) === undefined) {
      node.dataset.popostHeight = String(height);
    }
    node.style.width = width + 'px';
    node.style.height = height + 'px';
    return { id, name: node.dataset.popostName || `Page ${i + 1}`, width, height, role: previous?.role || 'content', html: pageDocument(doc, node) };
  });
}
