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
 * External `http(s):` / `//` URLs in `src`, `href`, `poster`, and CSS `url(...)` are intentionally preserved here so
 * `compileProject` can reject them with its external-resource error instead of silently dropping them.
 */
const FORBIDDEN = 'script,iframe,object,embed,applet,base,form,meta[http-equiv]';
const ACTIVE_ATTRS = new Set(['srcdoc', 'formaction', 'action']);
const URL_ATTRS = new Set(['href', 'src', 'xlink:href', 'poster']);
const EXTERNAL_CHECK_SKIP = new Set(['href', 'src', 'poster']);
const UNSAFE_PROTOCOL = /^(javascript|vbscript|data):/i;
const SAFE_DATA_IMAGE = /^data:image\/(?:png|jpeg|jpg|gif|webp);/i;
const SAFE_CSS_DATA_URL =
  /^data:(?:image\/(?:png|jpeg|jpg|gif|webp)|font\/(?:woff2?|ttf|otf|eot)|application\/(?:font-woff2?|x-font-(?:ttf|otf|woff)|vnd\.ms-fontobject));/i;
const EXTERNAL_URL = /^(https?:)?\/\//i;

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

const cleanCss = (css: string): string =>
  css
    .replace(/@import[^;]*;?/gi, '')
    .replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)/gi, (all, dq: string | undefined, sq: string | undefined, bare: string | undefined) =>
      isUnsafeCssUrl(dq ?? sq ?? bare ?? '') ? '' : all,
    )
    .replace(/expression\([^)]*\)|(?:javascript|vbscript):[^;]*/gi, '');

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
      const cleaned = cleanCss(raw);
      if (cleaned !== raw) element.textContent = cleaned;
    } else {
      for (const name of element.getAttributeNames()) {
        const lower = name.toLowerCase();
        const value = element.getAttribute(name) ?? '';
        if (lower.startsWith('on') || ACTIVE_ATTRS.has(lower)) {
          element.removeAttribute(name);
        } else if (lower === 'srcset') {
          const cleaned = cleanSrcset(value);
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
