/**
 * The HTML sanitizer of the local editor server (port of `server._San` and `preview_html`). Everything the editor saves
 * and everything it previews goes through it: scripts, frames, `on*` handlers, external and script URLs and external CSS
 * are dropped; doctype and comments are not re-emitted (the editor adds its own doctype when it compiles a page).
 */
import { Parser } from 'htmlparser2';
import { msg } from '../i18n';

const BLOCKED = new Set(['script', 'iframe', 'object', 'embed']);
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
const EXTERNAL_URL = /^(https?:)?\/\//i;
const URL_ATTRS = new Set(['src', 'href', 'xlink:href', 'formaction', 'action', 'poster']);

const normalizeUrl = (raw: string): string => raw.replace(/[\u0000-\u0020\u007f]+/g, '');
const isUnsafeUrl = (raw: string): boolean => {
  const norm = normalizeUrl(raw);
  if (!norm) return false;
  if (EXTERNAL_URL.test(norm)) return true;
  return UNSAFE_PROTOCOL.test(norm) && !SAFE_DATA_IMAGE.test(norm);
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

/** Drop `@import`, external `url()`, `expression()` and `javascript:` from CSS text. */
export const cleanCss = (css: string): string =>
  css
    .replace(/@import[^;]*;?/gi, '')
    .replace(/url\(\s*['"]?(?:https?:)?\/\/[^)]*\)/gi, '')
    .replace(/expression\([^)]*\)|javascript:[^;]*/gi, '');

const escapeAttr = (value: string): string => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
const escapeText = (value: string): string => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const attributes = (attribs: Record<string, string>): string => {
  let out = '';
  for (const [name, raw] of Object.entries(attribs)) {
    const lower = name.toLowerCase();
    if (lower.startsWith('on')) continue;
    if (lower === 'srcset') {
      const cleaned = cleanSrcset(raw);
      if (cleaned) out += ` ${name}="${escapeAttr(cleaned)}"`;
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

const sanitizeWithBase = (html: string, options: SanitizeOptions, injectBase: string | null): string => {
  const nonce = options.nonce ?? null;
  const out: string[] = [];
  let skipping = 0;
  let trustedScript = false;
  let style: string[] | null = null;
  let baseInserted = false;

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
      style = [];
      out.push(`<style${styleAttributes(attribs)}>`);
      return;
    }
    out.push(`<${name}${attributes(attribs)}${VOID.has(name) ? '/>' : '>'}`);
    if (injectBase && !baseInserted && name === 'head') {
      baseInserted = true;
      out.push(injectBase);
    }
  };

  const close = (name: string) => {
    if (name === 'script' && trustedScript) {
      trustedScript = false;
      out.push('</script>');
    } else if (BLOCKED.has(name)) skipping = Math.max(0, skipping - 1);
    else if (skipping || VOID.has(name)) return;
    else if (name === 'style') {
      out.push(cleanCss((style ?? []).join('')), '</style>');
      style = null;
    } else out.push(`</${name}>`);
  };

  const text = (data: string) => {
    if (skipping) return;
    if (trustedScript) out.push(data);
    else if (style) style.push(data);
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
