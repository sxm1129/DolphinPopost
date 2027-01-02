/** Cleaning of inline-edited HTML before it is committed to the source. */
import { cleanSrcset, isSrcsetAttr, isUnsafeUrl, isUrlAttr } from '../core/url-sanitize';

const FORBIDDEN_TAGS = new Set(['script', 'noscript', 'iframe', 'object', 'embed', 'base', 'form']);
const STATIC_CSP =
  "default-src 'none'; img-src data: blob: https: http:; style-src 'unsafe-inline'; font-src data: https: http:";

const isEditorAttr = (name: string): boolean =>
  name === 'contenteditable' || name === 'spellcheck' || name.startsWith('data-pp-');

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
    if (isSrcsetAttr(name)) {
      const cleaned = cleanSrcset(attr.value);
      if (cleaned.changed) {
        if (cleaned.value) el.setAttribute(attr.name, cleaned.value);
        else el.removeAttributeNode(attr);
      }
      continue;
    }
    if (isUrlAttr(name) && isUnsafeUrl(attr.value)) {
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
