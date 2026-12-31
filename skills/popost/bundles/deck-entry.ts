/**
 * The in-page half of `popost deck export|import`: the editor's own `compileProject` / `splitProject`, bundled into one
 * script (`bundles/build-deck.mjs` writes it to `src/deck/compile-bundle.ts`) and run in a Chromium page that holds nothing
 * else. The editor code needs a real DOM and CSSOM (`DOMParser`, `CSSStyleSheet`), which is why it runs in a browser.
 *
 * Project HTML only ever goes through `DOMParser`: parsed documents have no browsing context, so nothing in them runs.
 * Stylesheets come from the host (`__popostReadStylesheet`, answered from the project's files), never from the network.
 * This file is not part of the TypeScript program of `src/`: it imports the editor package, which has its own settings.
 */
import { compileProject, splitProject } from '../../../packages/canvas-editor/src/storage/compile';
import type { ManifestPage, PreviousPage, SplitPage } from '../../../packages/canvas-editor/src/storage/compile';

type Outcome<T> = { ok: true; value: T } | { ok: false; error: string };
type Size = { width: number; height: number };

interface HostWindow {
  /** Provided by the host page (`page.exposeFunction`): the text of a project stylesheet, or a rejection. */
  __popostReadStylesheet(href: string): Promise<string>;
  __popostDeck: unknown;
}

const host = window as unknown as HostWindow;

const attempt = async <T>(fn: () => T | Promise<T>): Promise<Outcome<T>> => {
  try {
    return { ok: true, value: await fn() };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
};

const parse = (html: string): Document => new DOMParser().parseFromString(html, 'text/html');

/**
 * Elements and attributes refused by `validateDeck` / `editor/sanitize.ts`; pages are exported without them.
 * External `http(s):` / `//` / `\\` / `/\` / `\/` URLs in `src`, `href`, `poster`, and CSS `url(...)` are intentionally preserved
 * here so `compileProject` can reject them with its external-resource error instead of silently dropping them.
 */
const FORBIDDEN = 'script,iframe,object,embed,applet,base,form,meta[http-equiv]';
const ACTIVE_ATTRS = new Set(['srcdoc', 'formaction', 'action']);
const URL_ATTRS = new Set(['href', 'src', 'xlink:href', 'poster', 'background']);
const EXTERNAL_CHECK_SKIP = new Set(['href', 'src', 'poster']);
const UNSAFE_PROTOCOL = /^(javascript|vbscript|data):/i;
const SAFE_DATA_IMAGE = /^data:image\/(?:png|jpeg|jpg|gif|webp);/i;
const SAFE_CSS_DATA_URL =
  /^data:(?:image\/(?:png|jpeg|jpg|gif|webp)|font\/(?:woff2?|ttf|otf|eot)|application\/(?:font-woff2?|x-font-(?:ttf|otf|woff)|vnd\.ms-fontobject));/i;
const EXTERNAL_URL = /^(?:https?:|[\\/]{2})/i;

const decodeHtmlEntities = (raw: string): string =>
  raw.replace(/&#x([0-9a-f]+);?|&#(\d+);?|&(colon|tab|newline|amp);/gi, (match, hex: string | undefined, dec: string | undefined, named: string | undefined) => {
    if (hex !== undefined || dec !== undefined) {
      const code = parseInt(hex ?? dec!, hex !== undefined ? 16 : 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    }
    const key = named!.toLowerCase();
    if (key === 'colon') return ':';
    if (key === 'tab') return '\t';
    if (key === 'newline') return '\n';
    if (key === 'amp') return '&';
    return match;
  });

const normalizeUrl = (raw: string): string => decodeHtmlEntities(raw).replace(/[\u0000-\u0020\u007f]+/g, '');

const isUnsafeUrl = (raw: string, rejectExternal: boolean): boolean => {
  const norm = normalizeUrl(raw);
  if (!norm) return false;
  if (rejectExternal && EXTERNAL_URL.test(norm)) return true;
  return UNSAFE_PROTOCOL.test(norm) && !SAFE_DATA_IMAGE.test(norm);
};

const isUnsafeCssUrl = (raw: string): boolean => {
  const norm = normalizeUrl(raw);
  if (!norm) return false;
  return UNSAFE_PROTOCOL.test(norm) && !SAFE_CSS_DATA_URL.test(norm);
};

const isExternalCssUrl = (raw: string): boolean => {
  const norm = normalizeUrl(raw);
  return norm ? EXTERNAL_URL.test(norm) : false;
};

const isCssWs = (ch: string): boolean => ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f';
const isCssIdentChar = (ch: string): boolean => {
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

const stripCssComments = (css: string): string => stripCommentsMapped(css, true).text;

const spanHasComment = (map: number[], start: number, end: number): boolean =>
  end > start && map[end - 1]! - map[start]! !== end - start - 1;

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

const findDeclEnd = (css: string, start: number, consumeSemicolon: boolean): number => {
  let depth = 0;
  let i = start;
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

const splitTopLevelCommas = (input: string): string[] => {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  let i = 0;
  while (i < input.length) {
    const ch = input[i];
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

const neutralizeStyleClose = (css: string): string => css.replace(/<\/(?=style(?=[\s/>]|$))/gi, '<\\/');

const cleanImageSet = (
  fn: string,
  rawFn: string,
  css: string,
  start: number,
  openParen: number,
  nestingDepth = 0,
): { text: string; end: number } => {
  const end = findMatchingParen(css, openParen);
  if (nestingDepth >= MAX_CSS_FUNC_DEPTH) return { text: '', end };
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
      const ch = trimmed[i];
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
            const nested = cleanImageSet(lower, ident.value, trimmed, i, ident.end, nestingDepth + 1);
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
    if (/[\u0000-\u001f\u007f]/.test(candidateUrl) || isUnsafeUrl(candidateUrl, true)) continue;
    kept.push(part);
  }
  return kept.join(', ');
};

const cleanPing = (raw: string): string =>
  raw
    .split(/[\t\n\f\r ]+/)
    .filter((part) => part && !/[\u0000-\u001f\u007f]/.test(part) && !isUnsafeUrl(part, true))
    .join(' ');

const imageSetHasExternal = (css: string, openParen: number, nestingDepth = 0): boolean => {
  if (nestingDepth >= MAX_CSS_FUNC_DEPTH) return false;
  const end = findMatchingParen(css, openParen);
  const closeIdx = end > openParen + 1 && css[end - 1] === ')' ? end - 1 : end;
  const inner = css.slice(openParen + 1, closeIdx);
  let i = 0;
  while (i < inner.length) {
    const ch = inner[i];
    if (ch === '"' || ch === "'") {
      const str = readCssString(inner, i);
      if (isExternalCssUrl(decodeCssEscapes(str.raw))) return true;
      i = str.end;
      continue;
    }
    if (ch === '\\' && (i + 1 >= inner.length || inner[i + 1] === '\n' || inner[i + 1] === '\r' || inner[i + 1] === '\f')) {
      i++;
      continue;
    }
    if (ch === '\\' || isCssIdentChar(ch)) {
      const ident = readCssIdent(inner, i);
      const lower = ident.value.toLowerCase();
      if (inner[ident.end] === '(') {
        if (lower === 'url') {
          const call = parseUrlCall(inner, ident.end);
          if (isExternalCssUrl(decodeCssEscapes(call.rawInner))) return true;
          i = call.end;
          continue;
        }
        if (lower === 'image-set' || lower === '-webkit-image-set') {
          if (imageSetHasExternal(inner, ident.end, nestingDepth + 1)) return true;
          i = findMatchingParen(inner, ident.end);
          continue;
        }
      }
      i = ident.end;
      continue;
    }
    i++;
  }
  return false;
};

const collectZeroGapEdits = (input: string): Array<{ start: number; end: number; replacement: string }> => {
  const { text, map } = stripCommentsMapped(input, false);
  const edits: Array<{ start: number; end: number; replacement: string }> = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      i = readCssString(text, i).end;
      continue;
    }
    if (ch === '@') {
      const ident = readCssIdent(text, i + 1);
      if (ident.value.toLowerCase() === 'import' && spanHasComment(map, i, ident.end)) {
        const end = findDeclEnd(text, ident.end, true);
        edits.push({ start: map[i]!, end: map[end - 1]! + 1, replacement: '' });
        i = end;
        continue;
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
          if (spanHasComment(map, i, ident.end + 1)) {
            const decoded = decodeCssEscapes(call.rawInner);
            const origStart = map[i]!;
            const origEnd = map[call.end - 1]! + 1;
            if (isUnsafeCssUrl(decoded)) {
              edits.push({ start: origStart, end: origEnd, replacement: '' });
            } else if (isExternalCssUrl(decoded)) {
              edits.push({ start: origStart, end: origEnd, replacement: input.slice(origStart, origEnd) });
            }
          }
          i = call.end;
          continue;
        }
        if (lower === 'image-set' || lower === '-webkit-image-set') {
          if (spanHasComment(map, i, ident.end + 1)) {
            const cleaned = cleanImageSet(lower, ident.value, text, i, ident.end);
            const origStart = map[i]!;
            const origEnd = map[cleaned.end - 1]! + 1;
            if (!cleaned.text) {
              edits.push({ start: origStart, end: origEnd, replacement: '' });
            } else if (cleaned.text !== text.slice(i, cleaned.end)) {
              edits.push({
                start: origStart,
                end: origEnd,
                replacement: imageSetHasExternal(cleaned.text, lower.length) ? cleaned.text : '',
              });
            } else if (imageSetHasExternal(text, ident.end)) {
              edits.push({ start: origStart, end: origEnd, replacement: input.slice(origStart, origEnd) });
            }
            i = cleaned.end;
            continue;
          }
          i = ident.end + 1;
          continue;
        }
        if (lower === 'expression') {
          if (spanHasComment(map, i, ident.end + 1)) {
            const end = findMatchingParen(text, ident.end);
            edits.push({ start: map[i]!, end: map[end - 1]! + 1, replacement: '' });
            i = end;
            continue;
          }
          i = findMatchingParen(text, ident.end);
          continue;
        }
      }
      if (lower === 'javascript' || lower === 'vbscript') {
        let j = ident.end;
        while (j < text.length && isCssWs(text[j])) j++;
        if (text[j] === ':' && spanHasComment(map, i, j + 1)) {
          const end = findDeclEnd(text, j + 1, false);
          edits.push({ start: map[i]!, end: map[end - 1]! + 1, replacement: '' });
          i = end;
          continue;
        }
      }
      i = ident.end;
      continue;
    }
    i++;
  }
  return edits;
};

const cleanCssTokens = (css: string): string => {
  let out = '';
  let i = 0;
  while (i < css.length) {
    const ch = css[i];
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

const cleanCss = (input: string): string => {
  if (!input.includes('/*')) return cleanCssTokens(input);
  const edits = collectZeroGapEdits(input);
  if (!edits.length) return cleanCssTokens(stripCssComments(input));
  let out = '';
  let cursor = 0;
  for (const edit of edits) {
    if (edit.start > cursor) {
      out += cleanCssTokens(stripCssComments(input.slice(cursor, edit.start)));
    }
    out += edit.replacement;
    cursor = edit.end;
  }
  if (cursor < input.length) {
    out += cleanCssTokens(stripCssComments(input.slice(cursor)));
  }
  return out;
};

const sanitizeRoot = (root: ParentNode): void => {
  root.querySelectorAll(FORBIDDEN).forEach((node) => node.remove());
  for (const element of root.querySelectorAll('*')) {
    const tag = element.tagName.toLowerCase();
    if (tag === 'style') {
      for (const name of element.getAttributeNames()) {
        const lower = name.toLowerCase();
        if (lower !== 'id' && lower !== 'type' && lower !== 'media' && !lower.startsWith('data-')) {
          element.removeAttribute(name);
        }
      }
      const raw = element.textContent ?? '';
      const cleaned = neutralizeStyleClose(cleanCss(raw));
      if (cleaned !== raw) element.textContent = cleaned;
    } else {
      for (const name of element.getAttributeNames()) {
        const lower = name.toLowerCase();
        const value = element.getAttribute(name) ?? '';
        if (lower.startsWith('on') || ACTIVE_ATTRS.has(lower)) {
          element.removeAttribute(name);
        } else if (lower === 'srcset' || lower === 'imagesrcset') {
          const cleaned = cleanSrcset(value);
          if (cleaned) element.setAttribute(name, cleaned);
          else element.removeAttribute(name);
        } else if (lower === 'ping') {
          const cleaned = cleanPing(value);
          if (cleaned) element.setAttribute(name, cleaned);
          else element.removeAttribute(name);
        } else if (lower === 'style') {
          const cleaned = cleanCss(value);
          if (cleaned !== value) element.setAttribute(name, cleaned);
        } else if (URL_ATTRS.has(lower) && isUnsafeUrl(value, !EXTERNAL_CHECK_SKIP.has(lower))) {
          element.removeAttribute(name);
        }
      }
    }
    if (tag === 'template') {
      const content = (element as HTMLTemplateElement).content;
      if (content) sanitizeRoot(content);
    }
  }
};

/** The page without active content: what the editor accepts as a deck. */
const stripActive = (html: string): string => {
  const doc = parse(html);
  sanitizeRoot(doc);
  return '<!doctype html>' + doc.documentElement.outerHTML;
};

const compile = (pages: readonly ManifestPage[], origin: string): Promise<string> =>
  compileProject(
    { pages: pages.map((page) => ({ ...page, html: stripActive(page.html) })) },
    { origin, fetchStylesheet: (url) => host.__popostReadStylesheet(url.href) },
  );

/** Top-level `.slide` elements, selected exactly as `splitProject` does. */
const topSlides = (doc: Document): HTMLElement[] =>
  [...doc.querySelectorAll<HTMLElement>('.slide')].filter((node) => !node.parentElement?.closest('.slide'));

/** A slide as comparable text. The name is left out: it lives in the manifest and `compileProject` stamps it from there. */
const signature = (node: HTMLElement): string => {
  const copy = node.cloneNode(true) as HTMLElement;
  copy.removeAttribute('data-popost-name');
  return copy.outerHTML;
};

const randomPageId = (): string => {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return 'p-' + [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
};

const split = (content: string, previousPages: readonly PreviousPage[], defaultSize: Size) =>
  attempt(() => ({
    pages: splitProject(content, { previousPages, defaultSize, newPageId: randomPageId }) as SplitPage[],
    signatures: topSlides(parse(content)).map(signature),
  }));

/**
 * The forms a page's slide may have in a document that has not been edited. Compiling a page that came from the editor adds
 * a `style[data-popost-head-style]` (its head's reset CSS, scoped) to the slide, which the document the page came from does
 * not have; so the slide is also given without it. Anything else different is an edit.
 */
const acceptable = (slide: HTMLElement): string[] => {
  const bare = slide.cloneNode(true) as HTMLElement;
  bare.querySelectorAll('style[data-popost-head-style]').forEach((node) => node.remove());
  return [...new Set([signature(slide), signature(bare)])];
};

/** What each page looks like in the editor document right now (its acceptable forms), or `null` when it does not compile. */
const baseline = (pages: readonly ManifestPage[], origin: string) =>
  attempt(async () => {
    const out: Record<string, string[] | null> = {};
    for (const page of pages) {
      try {
        const [slide] = topSlides(parse(await compile([page], origin)));
        out[page.id] = slide ? acceptable(slide) : null;
      } catch {
        out[page.id] = null;
      }
    }
    return out;
  });

host.__popostDeck = {
  compile: (pages: ManifestPage[], origin: string) => attempt(() => compile(pages, origin)),
  split,
  baseline,
};
