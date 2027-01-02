/** Shared URL and srcset/imagesrcset sanitization for deck validation, preview, static export, and inline editing. */

export const URL_ATTRS = new Set(['href', 'src', 'action', 'formaction', 'poster', 'xlink:href']);
export const SRCSET_ATTRS = new Set(['srcset', 'imagesrcset']);

export const isUrlAttr = (name: string): boolean => URL_ATTRS.has(name.toLowerCase());
export const isSrcsetAttr = (name: string): boolean => SRCSET_ATTRS.has(name.toLowerCase());

const SAFE_DATA_MEDIA_RE = /^data:(?:image|font|audio|video)\/[a-z0-9.+-]+(?:[;,]|$)/i;

function decodeEntitiesForCheck(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);?/g, (_, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&colon;/gi, ':')
    .replace(/&tab;/gi, '\t')
    .replace(/&newline;/gi, '\n');
}

function normalizeUrlForCheck(value: string): string {
  return decodeEntitiesForCheck(value).replace(/[\u0000-\u0020\u007f]+/g, '');
}

/**
 * True for `javascript:`, `vbscript:`, `data:text/html`, and other non-media `data:` URLs
 * (after entity decoding and stripping ASCII control/whitespace bytes the way browsers normalize schemes).
 * Safe `data:image/*`, `data:font/*`, `data:audio/*`, and `data:video/*` payloads are preserved.
 */
export function isUnsafeUrl(value: string): boolean {
  const normalized = normalizeUrlForCheck(value);
  if (/^(?:javascript|vbscript):/i.test(normalized)) return true;
  if (/^data:/i.test(normalized)) return !SAFE_DATA_MEDIA_RE.test(normalized);
  return false;
}

export function splitSrcset(raw: string): string[] {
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
        if (/^data:/i.test(normalizeUrlForCheck(raw.slice(start, urlEnd))) && !seenDataComma) {
          seenDataComma = true;
          urlEnd++;
          continue;
        }
        break;
      }
      urlEnd++;
    }
    let end = urlEnd;
    while (end < raw.length && raw[end] !== ',') end++;
    out.push(raw.slice(start, end).trim());
    i = end + 1;
  }
  return out;
}

export function cleanSrcset(raw: string): { changed: boolean; value: string } {
  const parts = splitSrcset(raw);
  const kept: string[] = [];
  let changed = false;
  for (const part of parts) {
    const match = part.match(/^(\S+)([\s\S]*)$/);
    if (!match) {
      changed = true;
      continue;
    }
    const candidateUrl = match[1]!;
    if (/[\u0000-\u001f\u007f]/.test(candidateUrl) || isUnsafeUrl(candidateUrl) || isUnsafeUrl(part)) {
      changed = true;
      continue;
    }
    kept.push(part);
  }
  return { changed, value: kept.join(', ') };
}

export function hasUnsafeSrcset(raw: string): boolean {
  return cleanSrcset(raw).changed;
}
