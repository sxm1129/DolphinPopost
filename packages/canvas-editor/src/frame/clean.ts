/** Cleaning of inline-edited HTML before it is committed to the source. */

const FORBIDDEN_TAGS = new Set(['script', 'iframe', 'object', 'embed', 'base', 'form']);
const URL_ATTRS = new Set(['href', 'src', 'action', 'formaction', 'poster', 'xlink:href']);
const STATIC_CSP =
  "default-src 'none'; img-src data: blob: https: http:; style-src 'unsafe-inline'; font-src data: https: http:";

const isEditorAttr = (name: string): boolean =>
  name === 'contenteditable' || name === 'spellcheck' || name.startsWith('data-pp-');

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

function isUnsafeUrl(value: string): boolean {
  const normalized = decodeEntitiesForCheck(value).replace(/[\u0000-\u0020\u007f]+/g, '');
  return /^(?:javascript|vbscript):/i.test(normalized) || /^data:text\/html\b/i.test(normalized);
}

function splitSrcset(raw: string): string[] {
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
}

function cleanSrcset(raw: string): { changed: boolean; value: string } {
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

function isUnsafeMeta(el: Element): boolean {
  if (el.tagName.toLowerCase() !== 'meta') return false;
  const httpEquiv = el.getAttribute('http-equiv')?.trim().toLowerCase();
  if (httpEquiv === 'refresh') return true;
  if (httpEquiv === 'content-security-policy') {
    const content = el.getAttribute('content')?.trim();
    return content !== STATIC_CSP;
  }
  return false;
}

function fullAttrName(attr: Attr): string {
  const name = attr.name.toLowerCase();
  if (name.includes(':') || !attr.prefix) return name;
  return `${attr.prefix.toLowerCase()}:${name}`;
}

/** Remove one element's editor-only attributes. */
export function stripEditorAttrs(el: Element): void {
  for (const attr of Array.from(el.attributes)) {
    if (isEditorAttr(attr.name.toLowerCase())) el.removeAttribute(attr.name);
  }
}

function stripUnsafeAttrs(el: Element): void {
  for (const attr of Array.from(el.attributes)) {
    const name = fullAttrName(attr);
    if (name.startsWith('on') || name === 'srcdoc') {
      el.removeAttributeNode(attr);
      continue;
    }
    if (name === 'srcset') {
      const cleaned = cleanSrcset(attr.value);
      if (cleaned.changed) {
        if (cleaned.value) el.setAttribute(attr.name, cleaned.value);
        else el.removeAttributeNode(attr);
      }
      continue;
    }
    if (URL_ATTRS.has(name) && isUnsafeUrl(attr.value)) {
      el.removeAttributeNode(attr);
    }
  }
}

function cleanParent(parent: ParentNode): void {
  for (const node of Array.from(parent.childNodes)) {
    if (node.nodeType !== 1) continue;
    const el = node as Element;
    const tag = el.tagName.toLowerCase();
    if (FORBIDDEN_TAGS.has(tag) || isUnsafeMeta(el)) {
      el.remove();
      continue;
    }
    stripEditorAttrs(el);
    stripUnsafeAttrs(el);
    if (tag === 'template') {
      const content = (el as HTMLTemplateElement).content;
      if (content) cleanParent(content);
    } else {
      cleanParent(el);
    }
  }
}

/** `html` re-serialised without editor-only attributes or active/unsafe HTML matching `core/validate.ts`. */
export function cleanHTML(doc: Document, html: string): string {
  // <template> content is inert: no image loads or script runs while cleaning.
  const tpl = doc.createElement('template');
  tpl.innerHTML = html;
  cleanParent(tpl.content ?? tpl);
  return tpl.innerHTML;
}
