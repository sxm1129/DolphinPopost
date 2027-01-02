/** Single-file static HTML copy of a document (the code panel's "Download html" rules, current-contracts §5.4). */
import { defaultTreeAdapter, html, parse, serializeOuter } from 'parse5';
import type { DefaultTreeAdapterMap } from 'parse5';
import { cleanSrcset, isSrcsetAttr, isUnsafeUrl, isUrlAttr } from '../core/url-sanitize';

type Node = DefaultTreeAdapterMap['node'];
type Element = DefaultTreeAdapterMap['element'];

const REMOVED_TAGS = new Set(['script', 'noscript', 'object', 'embed', 'iframe', 'frame', 'base', 'form']);
const FORBIDDEN_HTTP_EQUIV = new Set(['content-security-policy', 'refresh']);

export const STATIC_CSP =
  "default-src 'none'; img-src data: blob: https: http:; style-src 'unsafe-inline'; font-src data: https: http:";

function attrName(a: { name: string; prefix?: string }): string {
  return a.prefix ? `${a.prefix}:${a.name}` : a.name;
}

function isForbiddenMeta(el: Element): boolean {
  return (
    el.tagName === 'meta' &&
    el.attrs.some((a) => a.name.toLowerCase() === 'http-equiv' && FORBIDDEN_HTTP_EQUIV.has(a.value.trim().toLowerCase()))
  );
}

function cleanAttrs(el: Element): void {
  const kept: typeof el.attrs = [];
  for (const a of el.attrs) {
    const name = attrName(a).toLowerCase();
    if (name.startsWith('on') || name === 'srcdoc') continue;
    if (isSrcsetAttr(name)) {
      const cleaned = cleanSrcset(a.value);
      if (!cleaned.changed) kept.push(a);
      else if (cleaned.value) kept.push({ ...a, value: cleaned.value });
      continue;
    }
    if (isUrlAttr(name) && isUnsafeUrl(a.value)) continue;
    kept.push(a);
  }
  el.attrs = kept;
}

function clean(node: Node): void {
  if (!defaultTreeAdapter.isElementNode(node)) return;
  cleanAttrs(node);
  const children = 'content' in node ? node.content.childNodes : node.childNodes;
  scrub(children);
}

function scrub(children: Node[]): void {
  for (let i = children.length - 1; i >= 0; i--) {
    const child = children[i] as Node;
    if (defaultTreeAdapter.isElementNode(child) && (REMOVED_TAGS.has(child.tagName) || isForbiddenMeta(child))) {
      children.splice(i, 1);
    } else clean(child);
  }
}

/**
 * Remove scripts, embeds, forms, handlers, forbidden meta directives, and unsafe URLs, and always
 * prepend our restrictive CSP meta so the downloaded file can never weaken policy or run injected code.
 */
export function makeStaticHtml(source: string): string {
  const doc = parse(source, { scriptingEnabled: false });
  const root = doc.childNodes.find((n): n is Element => defaultTreeAdapter.isElementNode(n) && n.tagName === 'html');
  if (!root) return source;
  cleanAttrs(root);
  scrub(root.childNodes);
  let head = root.childNodes.find((n): n is Element => defaultTreeAdapter.isElementNode(n) && n.tagName === 'head');
  if (!head) {
    head = defaultTreeAdapter.createElement('head', html.NS.HTML, []);
    const firstRootChild = root.childNodes[0];
    if (firstRootChild) defaultTreeAdapter.insertBefore(root, head, firstRootChild);
    else defaultTreeAdapter.appendChild(root, head);
  }
  const meta = defaultTreeAdapter.createElement('meta', html.NS.HTML, [
    { name: 'http-equiv', value: 'Content-Security-Policy' },
    { name: 'content', value: STATIC_CSP },
  ]);
  const first = head.childNodes[0];
  if (first) defaultTreeAdapter.insertBefore(head, meta, first);
  else defaultTreeAdapter.appendChild(head, meta);
  const hasDoctype = doc.childNodes.some((n) => defaultTreeAdapter.isDocumentTypeNode(n));
  return (hasDoctype ? '<!DOCTYPE html>\n' : '') + serializeOuter(root);
}

/** File name for the download: the document name with filesystem-hostile characters replaced, `.html` appended. */
export function exportFileName(name: string | null | undefined): string {
  const base = (name ?? '').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-').trim().replace(/\.html?$/i, '').trim();
  return `${base || 'index'}.html`;
}

/** Save text as a file through a Blob and a temporary anchor. */
export function downloadTextFile(fileName: string, text: string, mime = 'text/html;charset=utf-8'): void {
  const url = URL.createObjectURL(new Blob([text], { type: mime }));
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.style.display = 'none';
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 3000);
}
