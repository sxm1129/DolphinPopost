/**
 * The HTML sanitizer of the local editor server (port of `server._San` and `preview_html`). Everything the editor saves
 * and everything it previews goes through it: scripts, frames, `on*` handlers, external and script URLs and external CSS
 * are dropped; doctype and comments are not re-emitted (the editor adds its own doctype when it compiles a page).
 */
import { Parser } from 'htmlparser2';
import { msg } from '../i18n';

const BLOCKED = new Set(['script', 'iframe', 'object', 'embed', 'applet', 'form']);
const VOID = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);
const UNSAFE_PROTOCOL = /^(javascript|vbscript|data):/i;
const SAFE_DATA_IMAGE = /^data:image\/(?:png|jpeg|jpg|gif|webp);/i;
const SAFE_CSS_DATA_URL =
  /^data:(?:image\/(?:png|jpeg|jpg|gif|webp)|font\/(?:woff2?|ttf|otf|eot)|application\/(?:font-woff2?|x-font-(?:ttf|otf|woff)|vnd\.ms-fontobject));/i;
const EXTERNAL_URL = /^(?:https?:|[\\/]{2})/i;
const ACTIVE_ATTRS = new Set(['srcdoc', 'formaction', 'action']);
const URL_ATTRS = new Set(['src', 'href', 'xlink:href', 'poster', 'background']);

const normalizeUrl = (raw: string): string => raw.replace(/[\u0000-\u0020\u007f]+/g, '');
const isUnsafeUrl = (raw: string): boolean => {
  const norm = normalizeUrl(raw);
  if (!norm) return false;
  if (EXTERNAL_URL.test(norm)) return true;
  return UNSAFE_PROTOCOL.test(norm) && !SAFE_DATA_IMAGE.test(norm);
};
const isUnsafeCssUrl = (raw: string): boolean => {
  const norm = normalizeUrl(raw);
  if (!norm) return false;
  if (EXTERNAL_URL.test(norm)) return true;
  return UNSAFE_PROTOCOL.test(norm) && !SAFE_CSS_DATA_URL.test(norm);
};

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

const stripCssComments = (css: string): string => {
  let out = '';
  let quote = '';
  for (let i = 0; i < css.length; i++) {
    const ch = css[i]!;
    if (ch === '\\' && i + 1 < css.length) {
      if (css[i + 1] === '\r' && css[i + 2] === '\n') {
        out += '\\\r\n';
        i += 2;
      } else {
        out += ch + css[i + 1]!;
        i++;
      }
      continue;
    }
    if (quote) {
      if (ch === quote || ch === '\n' || ch === '\r' || ch === '\f') quote = '';
      out += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      if (end === -1) break;
      i = end + 1;
      continue;
    }
    out += ch;
  }
  return out;
};

const readCssString = (css: string, start: number): { raw: string; end: number } => {
  const quote = css[start];
  let i = start + 1;
  while (i < css.length) {
    const ch = css[i]!;
    if (ch === '\\' && i + 1 < css.length) {
      i += css[i + 1] === '\r' && css[i + 2] === '\n' ? 3 : 2;
      continue;
    }
    if (ch === '\n' || ch === '\r' || ch === '\f') return { raw: css.slice(start + 1, i), end: i };
    if (ch === quote) return { raw: css.slice(start + 1, i), end: i + 1 };
    i++;
  }
  return { raw: css.slice(start + 1), end: css.length };
};

const readCssIdent = (css: string, start: number): { value: string; end: number } => {
  let i = start;
  let value = '';
  while (i < css.length) {
    const ch = css[i]!;
    if (ch === '\\') {
      if (i + 1 >= css.length || css[i + 1] === '\n' || css[i + 1] === '\r' || css[i + 1] === '\f') break;
      const hex = /^\\([0-9a-fA-F]{1,6})(?:\r\n|[ \t\r\n\f])?/.exec(css.slice(i));
      if (hex) {
        const code = parseInt(hex[1]!, 16);
        value += code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) ? '\ufffd' : String.fromCodePoint(code);
        i += hex[0].length;
        continue;
      }
      value += css[i + 1]!;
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
    const ch = css[i]!;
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

const findDeclEnd = (css: string, start: number, consumeSemicolon: boolean): number => {
  let depth = 0;
  let i = start;
  while (i < css.length) {
    const ch = css[i]!;
    if (ch === '\\' && i + 1 < css.length) {
      i += css[i + 1] === '\r' && css[i + 2] === '\n' ? 3 : 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      i = readCssString(css, i).end;
      continue;
    }
    if (ch === '(' || ch === '[') depth++;
    else if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
    else if (depth === 0 && ch === ';') return consumeSemicolon ? i + 1 : i;
    else if (depth === 0 && ch === '}') return i;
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
    const ch = css[j]!;
    if (ch === '\\' && j + 1 < css.length) {
      j += css[j + 1] === '\r' && css[j + 2] === '\n' ? 3 : 2;
      continue;
    }
    if (ch === ')') return { rawInner: css.slice(i, j), end: j + 1 };
    j++;
  }
  return { rawInner: css.slice(i), end: css.length };
};

const splitTopLevelCommas = (input: string): string[] => {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  let i = 0;
  while (i < input.length) {
    const ch = input[i]!;
    if (ch === '\\' && i + 1 < input.length) {
      i += input[i + 1] === '\r' && input[i + 2] === '\n' ? 3 : 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      i = readCssString(input, i).end;
      continue;
    }
    if (ch === '(' || ch === '[') depth++;
    else if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) {
      parts.push(input.slice(start, i));
      start = i + 1;
    }
    i++;
  }
  parts.push(input.slice(start));
  return parts;
};

const MAX_CSS_FUNC_DEPTH = 32;

const cleanImageSet = (
  fn: string,
  rawFn: string,
  css: string,
  start: number,
  openParen: number,
  nestDepth = 0,
): { text: string; end: number } => {
  const end = findMatchingParen(css, openParen);
  if (nestDepth >= MAX_CSS_FUNC_DEPTH) return { text: '', end };
  const closeIdx = end > openParen + 1 && css[end - 1] === ')' ? end - 1 : end;
  const inner = css.slice(openParen + 1, closeIdx);
  const kept: string[] = [];
  let changed = rawFn.toLowerCase() !== fn;

  for (const part of splitTopLevelCommas(inner)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    let out = '';
    let depth = 0;
    let dropOption = false;
    let i = 0;
    while (i < trimmed.length) {
      const ch = trimmed[i]!;
      if (ch === '"' || ch === "'") {
        const str = readCssString(trimmed, i);
        if (isUnsafeCssUrl(decodeCssEscapes(str.raw))) {
          dropOption = true;
          break;
        }
        out += trimmed.slice(i, str.end);
        i = str.end;
        continue;
      }
      if (ch === '\\' && (i + 1 >= trimmed.length || trimmed[i + 1] === '\n' || trimmed[i + 1] === '\r' || trimmed[i + 1] === '\f')) {
        out += ch;
        i++;
        continue;
      }
      if (ch === '\\' || isCssIdentChar(ch)) {
        const ident = readCssIdent(trimmed, i);
        const lower = ident.value.toLowerCase();
        if (trimmed[ident.end] === '(') {
          if (lower === 'url') {
            const call = parseUrlCall(trimmed, ident.end);
            if (isUnsafeCssUrl(decodeCssEscapes(call.rawInner))) {
              if (depth === 0) {
                dropOption = true;
                break;
              }
              changed = true;
            } else {
              out += trimmed.slice(i, call.end);
            }
            i = call.end;
            continue;
          }
          if (lower === 'image-set' || lower === '-webkit-image-set') {
            const nested = cleanImageSet(lower, ident.value, trimmed, i, ident.end, nestDepth + 1);
            if (!nested.text && depth === 0) {
              dropOption = true;
              break;
            }
            if (nested.text !== trimmed.slice(i, nested.end)) changed = true;
            out += nested.text;
            i = nested.end;
            continue;
          }
          if (lower === 'expression') {
            changed = true;
            i = findMatchingParen(trimmed, ident.end);
            continue;
          }
          depth++;
          out += trimmed.slice(i, ident.end + 1);
          i = ident.end + 1;
          continue;
        }
        out += trimmed.slice(i, ident.end);
        i = ident.end;
        continue;
      }
      if (ch === '(') depth++;
      else if (ch === ')' && depth > 0) depth--;
      out += ch;
      i++;
    }
    if (dropOption) {
      changed = true;
      continue;
    }
    if (out.trim()) kept.push(out.trim());
  }

  if (!kept.length) return { text: '', end };
  if (!changed) return { text: css.slice(start, end), end };
  return { text: `${fn}(${kept.join(', ')})`, end };
};

const splitSrcset = (raw: string): string[] => {
  const out: string[] = [];
  let i = 0;
  while (i < raw.length) {
    while (i < raw.length && /[\s,]/.test(raw[i]!)) i++;
    if (i >= raw.length) break;
    const start = i;
    let seenDataComma = false;
    let urlEnd = start;
    while (urlEnd < raw.length && !/\s/.test(raw[urlEnd]!)) {
      if (raw[urlEnd] === ',') {
        if (/^data:/i.test(raw.slice(start, urlEnd)) && !seenDataComma) {
          seenDataComma = true;
          urlEnd++;
          continue;
        }
        break;
      }
      urlEnd++;
    }
    if (seenDataComma && (urlEnd === raw.length || /\s/.test(raw[urlEnd]!)) && raw[urlEnd - 1] === ',') {
      i = urlEnd;
      continue;
    }
    let end = urlEnd;
    while (end < raw.length && raw[end] !== ',') end++;
    out.push(raw.slice(start, end).trim());
    i = end + 1;
  }
  return out;
};

const cleanSrcset = (raw: string): string => {
  const kept: string[] = [];
  for (const part of splitSrcset(raw)) {
    const match = part.match(/^(\S+)([\s\S]*)$/);
    if (!match) continue;
    const candidateUrl = match[1]!;
    if (/[\u0000-\u001f\u007f]/.test(candidateUrl) || isUnsafeUrl(candidateUrl)) continue;
    kept.push(part);
  }
  return kept.join(', ');
};

/** Drop `@import`, unsafe/external `url()` and `image-set()`, `expression()`, `javascript:` and `vbscript:` from CSS text. */
export const cleanCss = (input: string): string => {
  const css = stripCssComments(input);
  let out = '';
  let i = 0;
  while (i < css.length) {
    const ch = css[i]!;
    if (ch === '"' || ch === "'") {
      const str = readCssString(css, i);
      out += css.slice(i, str.end);
      i = str.end;
      continue;
    }
    if (ch === '@') {
      const ident = readCssIdent(css, i + 1);
      if (ident.value.toLowerCase() === 'import') {
        i = findDeclEnd(css, ident.end, true);
        continue;
      }
      out += css.slice(i, ident.end);
      i = ident.end;
      continue;
    }
    if (ch === '\\' && (i + 1 >= css.length || css[i + 1] === '\n' || css[i + 1] === '\r' || css[i + 1] === '\f')) {
      out += ch;
      i++;
      continue;
    }
    if (ch === '\\' || isCssIdentChar(ch)) {
      const ident = readCssIdent(css, i);
      const lower = ident.value.toLowerCase();
      if (css[ident.end] === '(') {
        if (lower === 'url') {
          const call = parseUrlCall(css, ident.end);
          if (!isUnsafeCssUrl(decodeCssEscapes(call.rawInner))) out += css.slice(i, call.end);
          i = call.end;
          continue;
        }
        if (lower === 'image-set' || lower === '-webkit-image-set') {
          const cleaned = cleanImageSet(lower, ident.value, css, i, ident.end);
          out += cleaned.text;
          i = cleaned.end;
          continue;
        }
        if (lower === 'expression') {
          i = findMatchingParen(css, ident.end);
          continue;
        }
      }
      if (lower === 'javascript' || lower === 'vbscript') {
        let j = ident.end;
        while (j < css.length && isCssWs(css[j])) j++;
        if (css[j] === ':') {
          i = findDeclEnd(css, j + 1, false);
          continue;
        }
      }
      out += css.slice(i, ident.end);
      i = ident.end;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
};

const escapeAttr = (value: string): string => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
const escapeText = (value: string): string => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const attributes = (attribs: Record<string, string>): string => {
  let out = '';
  for (const [name, raw] of Object.entries(attribs)) {
    const lower = name.toLowerCase();
    if (lower.startsWith('on') || ACTIVE_ATTRS.has(lower)) continue;
    if (lower === 'srcset' || lower === 'imagesrcset') {
      const cleaned = cleanSrcset(raw);
      if (cleaned) out += ` ${name}="${escapeAttr(cleaned)}"`;
      continue;
    }
    if (lower === 'ping') {
      const kept = raw.split(/[\t\n\f\r ]+/).filter((part) => part && !isUnsafeUrl(part));
      if (kept.length) out += ` ${name}="${escapeAttr(kept.join(' '))}"`;
      continue;
    }
    const isUrl = URL_ATTRS.has(lower);
    const value = lower === 'style' ? cleanCss(raw) : raw;
    if (isUrl && value && isUnsafeUrl(value)) continue;
    out += ` ${name}="${escapeAttr(value)}"`;
  }
  return out;
};

const styleAttributes = (attribs: Record<string, string>): string =>
  Object.entries(attribs)
    .filter(([name]) => name === 'id' || name === 'type' || name === 'media' || name.startsWith('data-'))
    .map(([name, value]) => ` ${name}="${escapeAttr(value)}"`)
    .join('');

interface SanitizeOptions {
  /** Preview only: retained for compatibility; `<base>` and `<meta http-equiv>` are always dropped. */
  readonly preview?: boolean;
  /** Preview only: an inline `<script nonce=N>` with this nonce (and no `src`) is kept. */
  readonly nonce?: string | null;
}

const SVG_HTML_INTEGRATION = new Set(['foreignobject', 'desc', 'title']);
const MATH_TEXT_INTEGRATION = new Set(['mi', 'mo', 'mn', 'ms', 'mtext']);

const isMathHtmlIntegration = (lower: string, attribs: Record<string, string>): boolean => {
  if (MATH_TEXT_INTEGRATION.has(lower)) return true;
  if (lower !== 'annotation-xml') return false;
  const encoding = Object.entries(attribs).find(([k]) => k.toLowerCase() === 'encoding')?.[1]?.toLowerCase();
  return encoding === 'text/html' || encoding === 'application/xhtml+xml';
};

const sanitizeWithBase = (html: string, options: SanitizeOptions, injectBase: string | null): string => {
  const nonce = options.nonce ?? null;
  const out: string[] = [];
  const foreignStack: Array<{ tag: string; kind: 'svg' | 'math' | 'html' }> = [];
  let skipping = 0;
  let trustedScript = false;
  let style: string[] | null = null;
  let styleDepth = 0;
  let baseInserted = false;

  const inForeign = (): boolean => {
    const top = foreignStack[foreignStack.length - 1];
    return top !== undefined && top.kind !== 'html';
  };

  const open = (name: string, attribs: Record<string, string>) => {
    if (name === 'script' && nonce && !skipping && attribs.nonce === nonce && !('src' in attribs)) {
      trustedScript = true;
      out.push(`<script nonce="${nonce}">`);
      return;
    }
    if (BLOCKED.has(name)) {
      skipping++;
      return;
    }
    if (skipping) return;
    if (name === 'base' || (name === 'meta' && 'http-equiv' in attribs)) return;
    if (name === 'style') {
      if (styleDepth === 0) {
        style = [];
        out.push(`<style${styleAttributes(attribs)}>`);
      }
      styleDepth++;
      return;
    }
    const lower = name.toLowerCase();
    const top = foreignStack[foreignStack.length - 1];
    if (lower === 'svg' || lower === 'math') foreignStack.push({ tag: lower, kind: lower });
    else if (top?.kind === 'svg' && SVG_HTML_INTEGRATION.has(lower)) foreignStack.push({ tag: lower, kind: 'html' });
    else if (top?.kind === 'math' && isMathHtmlIntegration(lower, attribs)) foreignStack.push({ tag: lower, kind: 'html' });
    if (styleDepth === 0) {
      out.push(`<${name}${attributes(attribs)}${VOID.has(name) ? '/>' : '>'}`);
      if (injectBase && !baseInserted && name === 'head') {
        baseInserted = true;
        out.push(injectBase);
      }
    }
  };

  const close = (name: string) => {
    if (name === 'script' && trustedScript) {
      trustedScript = false;
      out.push('</script>');
    } else if (BLOCKED.has(name)) skipping = Math.max(0, skipping - 1);
    else if (skipping || VOID.has(name)) return;
    else if (name === 'style') {
      if (styleDepth === 0) return;
      styleDepth--;
      if (styleDepth === 0) {
        const cleaned = cleanCss((style ?? []).join(''));
        out.push(inForeign() ? escapeText(cleaned) : cleaned.replace(/<\/(?=style(?=[\s/>]|$))/gi, '<\\/'), '</style>');
        style = null;
      }
    } else {
      const lower = name.toLowerCase();
      if (foreignStack.length > 0 && foreignStack[foreignStack.length - 1]!.tag === lower) foreignStack.pop();
      if (styleDepth === 0) out.push(`</${name}>`);
    }
  };

  const text = (data: string) => {
    if (skipping) return;
    if (trustedScript) out.push(data);
    else if (styleDepth > 0) style!.push(data);
    else out.push(escapeText(data));
  };

  // `recognizeSelfClosing`: `<path/>` and `<div/>` close at once, as in the Python parser (and in SVG).
  const parser = new Parser({ onopentag: open, onclosetag: close, ontext: text }, { recognizeSelfClosing: true });
  parser.write(html);
  parser.end();
  const result = out.join('');
  return injectBase && !baseInserted ? injectBase + result : result;
};

export const sanitizeHtml = (html: string, options: SanitizeOptions = {}): string =>
  sanitizeWithBase(html, options, null);

/** A document for the editor's preview frame, and the `Content-Security-Policy` it must be served with. */
export const previewHtml = (content: string, nonce: string | null): { body: string; csp: string } => {
  if (nonce !== null && !/^[a-f0-9]{32}$/.test(nonce)) throw new Error(msg('invalid preview nonce', '预览 nonce 无效'));
  const base = '<base href="/pages/">';
  const body = sanitizeWithBase(content, { preview: true, nonce }, base);
  const scripts = nonce ? `'nonce-${nonce}'` : "'none'";
  const csp =
    `default-src 'none'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; ` +
    `script-src ${scripts}; connect-src 'none'; form-action 'none'; base-uri 'self'`;
  return { body, csp };
};
