/** Shared browser export for the local Skill and the web workbench. */
import { defaultTreeAdapter, html as p5Html, parse, serializeOuter } from 'parse5';
import type { DefaultTreeAdapterMap } from 'parse5';
import { STATIC_CSP } from './app/static-html';

type P5Node = DefaultTreeAdapterMap['node'];
type P5Element = DefaultTreeAdapterMap['element'];

export const EXPORT_FORMATS = ['png', 'jpg', 'svg', 'psd', 'html', 'pdf'] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];
export interface ExportOptions {
  html: string;
  name: string;
  pages: number[];
  format: ExportFormat;
  scale: number;
}

const STAGE_STYLE = 'position:fixed;left:-20000px;top:0;width:4000px;height:4000px;border:0;';

export const topLevelSlides = (doc: ParentNode): HTMLElement[] =>
  [...doc.querySelectorAll<HTMLElement>('.slide')].filter((element) => !element.parentElement?.closest('.slide'));

const safeName = (name: string): string => name.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').trim() || 'deck';

const downloadBlob = (blob: Blob, filename: string): void => {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
};

const LOCAL_EXPORT_CSP =
  "default-src 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; base-uri 'self'";

const stripCspMetas = (children: P5Node[]): void => {
  for (let i = children.length - 1; i >= 0; i--) {
    const child = children[i];
    if (!child || !defaultTreeAdapter.isElementNode(child)) continue;
    const isCspMeta =
      child.tagName === 'meta' &&
      child.attrs.some((a) => a.name.toLowerCase() === 'http-equiv' && a.value.trim().toLowerCase() === 'content-security-policy');
    if (isCspMeta) {
      children.splice(i, 1);
      continue;
    }
    const nested = 'content' in child ? child.content.childNodes : child.childNodes;
    stripCspMetas(nested);
  }
};

/** Prepare a static-HTML deck for local iframe staging: replace prior CSP metas so same-origin CSS can load. */
export const prepareLocalStageHtml = (source: string, origin: string): string => {
  const doc = parse(source, { scriptingEnabled: false });
  const root = doc.childNodes.find((n): n is P5Element => defaultTreeAdapter.isElementNode(n) && n.tagName === 'html');
  if (!root) return source;
  stripCspMetas(root.childNodes);
  let head = root.childNodes.find((n): n is P5Element => defaultTreeAdapter.isElementNode(n) && n.tagName === 'head');
  if (!head) {
    head = defaultTreeAdapter.createElement('head', p5Html.NS.HTML, []);
    const first = root.childNodes[0];
    if (first) defaultTreeAdapter.insertBefore(root, head, first);
    else defaultTreeAdapter.appendChild(root, head);
  }
  const baseEl = defaultTreeAdapter.createElement('base', p5Html.NS.HTML, [{ name: 'href', value: `${origin}/pages/` }]);
  const cspEl = defaultTreeAdapter.createElement('meta', p5Html.NS.HTML, [
    { name: 'data-pp-export-csp', value: '1' },
    { name: 'http-equiv', value: 'Content-Security-Policy' },
    { name: 'content', value: LOCAL_EXPORT_CSP },
  ]);
  const firstHeadChild = head.childNodes[0];
  if (firstHeadChild) {
    defaultTreeAdapter.insertBefore(head, baseEl, firstHeadChild);
    defaultTreeAdapter.insertBefore(head, cspEl, firstHeadChild);
  } else {
    defaultTreeAdapter.appendChild(head, baseEl);
    defaultTreeAdapter.appendChild(head, cspEl);
  }
  const hasDoctype = doc.childNodes.some((n) => defaultTreeAdapter.isDocumentTypeNode(n));
  return (hasDoctype ? '<!DOCTYPE html>\n' : '') + serializeOuter(root);
};

export const EXPORT_STAGE_TIMEOUT_MS = 30_000;

export const loadExportStage = async (
  html: string,
  local = false,
  timeoutMs = EXPORT_STAGE_TIMEOUT_MS,
): Promise<{ frame: HTMLIFrameElement; doc: Document }> => {
  const frame = document.createElement('iframe');
  frame.setAttribute('sandbox', 'allow-same-origin');
  frame.setAttribute('aria-hidden', 'true');
  frame.tabIndex = -1;
  frame.style.cssText = STAGE_STYLE;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let settled = false;
  let ready = false;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error('Export stage timed out'));
    }, timeoutMs);
  });
  try {
    const loaded = new Promise<void>((resolve, reject) => {
      frame.onload = () => {
        if (!settled) resolve();
      };
      frame.onerror = () => {
        if (!settled) reject(new Error('Export stage failed to load'));
      };
    });
    const prepare = async (): Promise<{ frame: HTMLIFrameElement; doc: Document }> => {
      frame.srcdoc = local ? prepareLocalStageHtml(html, location.origin) : html;
      document.body.append(frame);
      await loaded;
      if (settled) throw new Error('Export stage timed out');
      const doc = frame.contentDocument;
      if (!doc) throw new Error('stage unavailable');
      if (doc.fonts?.ready) await doc.fonts.ready;
      if (settled) throw new Error('Export stage timed out');
      await Promise.all([...doc.images].map((image) => image.decode().catch(() => undefined)));
      if (settled) throw new Error('Export stage timed out');
      return { frame, doc };
    };
    const prepared = prepare();
    // Avoid unhandled rejection if timeout settles the race before `prepare()` rejects.
    void prepared.catch(() => undefined);
    const stage = await Promise.race([prepared, timeout]);
    ready = true;
    return stage;
  } finally {
    settled = true;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    frame.onload = null;
    frame.onerror = null;
    if (!ready) frame.remove();
  }
};

const MAX_RENDER_PIXELS = 64_000_000;

export type ExportProgress = (completed: number, total: number, fraction: number) => void;

const dataFromUrl = async (url: string, fetcher: typeof fetch = fetch): Promise<string> => {
  const response = await fetcher(url);
  if (!response.ok) throw new Error('Export resource unavailable');
  const blob = await response.blob();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
};

const isLocalResourceRef = (raw: string, local: boolean): boolean => {
  const value = raw.trim();
  if (!value || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(value)) return false;
  return local ? /^(?:\.\.\/|\/)(?:assets|fonts|css)\//.test(value) : /^\/(?:api\/assets|fonts)\//.test(value);
};

const CSS_URL_RE = /url\(\s*(['"]?)([^'")]+)\1\s*\)/gi;

const resolveSameOriginAsset = (raw: string, baseHref: string, local: boolean): string | null => {
  const value = raw.trim();
  if (!value || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(value)) return null;
  let resolved: URL;
  let base: URL;
  try {
    base = new URL(baseHref);
    resolved = new URL(value, base);
  } catch {
    return null;
  }
  if (resolved.origin !== base.origin) return null;
  const allowedPath = local ? /^\/(?:assets|fonts|css)\// : /^\/(?:api\/assets|fonts)\//;
  return allowedPath.test(resolved.pathname) ? resolved.href : null;
};

const inlineCssUrls = async (
  cssText: string,
  baseHref: string,
  local: boolean,
  dataCache: Map<string, Promise<string>>,
  fetcher: typeof fetch,
): Promise<string> => {
  const matches = [...cssText.matchAll(CSS_URL_RE)];
  if (!matches.length) return cssText;
  const replacements = await Promise.all(
    matches.map(async (m) => {
      const rawUrl = m[2] ?? '';
      const resolvedHref = resolveSameOriginAsset(rawUrl, baseHref, local);
      if (!resolvedHref) return m[0];
      let pending = dataCache.get(resolvedHref);
      if (!pending) {
        pending = dataFromUrl(resolvedHref, fetcher);
        dataCache.set(resolvedHref, pending);
      }
      const dataUri = await pending;
      return `url("${dataUri}")`;
    }),
  );
  let out = '';
  let lastIndex = 0;
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i]!;
    const idx = m.index ?? 0;
    out += cssText.slice(lastIndex, idx) + replacements[i]!;
    lastIndex = idx + m[0].length;
  }
  return out + cssText.slice(lastIndex);
};

/** Inline local stylesheets as `<style>` (compatible with STATIC_CSP) and data-encode only relative/same-origin assets. */
export const inlineStandaloneDocument = async (
  clone: HTMLElement,
  baseHref: string,
  local: boolean,
  fetcher: typeof fetch = fetch,
): Promise<string> => {
  const dataCache = new Map<string, Promise<string>>();
  const getDataUri = (href: string): Promise<string> => {
    let pending = dataCache.get(href);
    if (!pending) {
      pending = dataFromUrl(href, fetcher);
      dataCache.set(href, pending);
    }
    return pending;
  };

  // Capture existing <style> elements before Step 1 replaces <link> tags with already-inlined <style> tags.
  const existingStyleEls = [...clone.querySelectorAll<HTMLStyleElement>('style')];

  // 1. Convert local <link rel="stylesheet"> to inline <style> so STATIC_CSP (`style-src 'unsafe-inline'`) allows them.
  const links = [...clone.querySelectorAll<HTMLLinkElement>('link[rel~="stylesheet"][href]')];
  await Promise.all(
    links.map(async (link) => {
      const rawHref = link.getAttribute('href') ?? '';
      if (!isLocalResourceRef(rawHref, local)) return;
      const resolvedHref = resolveSameOriginAsset(rawHref, baseHref, local);
      if (!resolvedHref) return;
      const response = await fetcher(resolvedHref);
      if (!response.ok) throw new Error('Export resource unavailable');
      const css = await inlineCssUrls(await response.text(), resolvedHref, local, dataCache, fetcher);
      const styleEl = clone.ownerDocument.createElement('style');
      const media = link.getAttribute('media');
      if (media) styleEl.setAttribute('media', media);
      styleEl.textContent = css.replace(/<\/style/gi, '<\\/style');
      link.replaceWith(styleEl);
    }),
  );

  // 2. Rewrite local url(...) inside pre-existing <style> blocks and inline style attributes.
  await Promise.all(
    existingStyleEls.map(async (styleEl) => {
      if (!styleEl.textContent) return;
      styleEl.textContent = (await inlineCssUrls(styleEl.textContent, baseHref, local, dataCache, fetcher)).replace(/<\/style/gi, '<\\/style');
    }),
  );
  const inlineStyled = [...clone.querySelectorAll<HTMLElement>('[style]')];
  await Promise.all(
    inlineStyled.map(async (el) => {
      const value = el.getAttribute('style');
      if (!value || !value.toLowerCase().includes('url(')) return;
      el.setAttribute('style', await inlineCssUrls(value, baseHref, local, dataCache, fetcher));
    }),
  );

  // 3. Rewrite local asset attributes without ever touching absolute external URLs.
  // Select `image` by tag name so SVG `<image xlink:href>` matches even when xlink:href is namespaced in HTML5 browsers.
  const attrTargets = [...clone.querySelectorAll<Element>('[src], [poster], image')];
  await Promise.all(
    attrTargets.map(async (el) => {
      for (const attr of ['src', 'poster', 'href', 'xlink:href'] as const) {
        if (attr === 'href' && el.localName !== 'image') continue;
        const raw = el.getAttribute(attr);
        if (!raw || !isLocalResourceRef(raw, local)) continue;
        const resolvedHref = resolveSameOriginAsset(raw, baseHref, local);
        if (!resolvedHref) continue;
        el.setAttribute(attr, await getDataUri(resolvedHref));
      }
    }),
  );

  return `<!doctype html>${clone.outerHTML}`;
};

export const exportDeck = async (options: ExportOptions, progress: ExportProgress = () => {}, local = false): Promise<void> => {
  const [{ toCanvas, toSvg }, { default: JSZip }] = await Promise.all([import('html-to-image'), import('jszip')]);
  const { frame, doc } = await loadExportStage(options.html, local);
  try {
    const slides = topLevelSlides(doc);
    const indices = [...new Set(options.pages)].sort((a, b) => a - b);
    if (!indices.length || indices.some((index) => !slides[index])) throw new Error('Invalid export pages');
    const base = safeName(options.name);
    const zip = new JSZip();
    const pdf = options.format === 'pdf' ? await (await import('pdf-lib')).PDFDocument.create() : null;
    const psd = options.format === 'psd' ? await import('ag-psd') : null;
    for (const [i, index] of indices.entries()) {
      const slide = slides[index]!;
      const file = `${base}-${index + 1}.${options.format}`;
      const width = slide.offsetWidth;
      const height = slide.offsetHeight;
      if (options.format === 'html') {
        const clone = doc.documentElement.cloneNode(true) as HTMLElement;
        clone.querySelector('base')?.remove();
        const exportCsp = clone.querySelector('meta[data-pp-export-csp]');
        if (exportCsp) {
          exportCsp.removeAttribute('data-pp-export-csp');
          exportCsp.setAttribute('content', STATIC_CSP);
        } else {
          for (const meta of clone.querySelectorAll('meta[http-equiv]')) {
            if (meta.getAttribute('http-equiv')?.trim().toLowerCase() === 'content-security-policy') {
              meta.remove();
            }
          }
          let head = clone.querySelector('head');
          if (!head) {
            head = clone.ownerDocument.createElement('head');
            clone.prepend(head);
          }
          const cspMeta = clone.ownerDocument.createElement('meta');
          cspMeta.setAttribute('http-equiv', 'Content-Security-Policy');
          cspMeta.setAttribute('content', STATIC_CSP);
          head.prepend(cspMeta);
        }
        topLevelSlides(clone).forEach((page, at) => {
          if (index !== at) page.remove();
        });
        const baseHref = local ? `${location.origin}/pages/` : `${location.origin}/`;
        zip.file(file, await inlineStandaloneDocument(clone, baseHref, local));
      } else {
        if (!width || !height || width * height * options.scale ** 2 > MAX_RENDER_PIXELS)
          throw new Error('Export dimensions exceed the browser limit');
        const render = {
          pixelRatio: options.scale,
          skipAutoScale: true,
          cacheBust: false,
          style: { margin: '0' },
          width,
          height,
        };
        if (options.format === 'svg') {
          const svg = await toSvg(slide, render);
          const comma = svg.indexOf(',');
          const payload = comma >= 0 ? svg.slice(comma + 1) : svg;
          let markup: string;
          try {
            markup = decodeURIComponent(payload);
          } catch {
            markup = payload;
          }
          const svgDocument = new DOMParser().parseFromString(markup, 'image/svg+xml');
          const root = svgDocument.documentElement;
          if (root.localName !== 'svg') throw new Error('Invalid SVG export');
          root.setAttribute('width', String(width * options.scale));
          root.setAttribute('height', String(height * options.scale));
          root.setAttribute('viewBox', `0 0 ${width} ${height}`);
          zip.file(file, new XMLSerializer().serializeToString(root));
        } else {
          const canvas = await toCanvas(
            slide,
            options.format === 'jpg' || pdf ? { ...render, backgroundColor: '#ffffff' } : render,
          );
          if (canvas.width !== width * options.scale || canvas.height !== height * options.scale)
            throw new Error('Unexpected export resolution');
          if (psd) {
            const imageData = canvas.getContext('2d')?.getImageData(0, 0, canvas.width, canvas.height);
            if (!imageData) throw new Error('Could not read canvas pixels');
            zip.file(
              file,
              psd.writePsd({
                width: canvas.width,
                height: canvas.height,
                imageData,
                children: [{ name: 'Artwork', imageData, opacity: 1 }],
              }),
            );
          } else {
            const jpg = options.format === 'jpg' || pdf !== null;
            const data = canvas.toDataURL(jpg ? 'image/jpeg' : 'image/png', 0.95);
            if (pdf) {
              const image = await pdf.embedJpg(data);
              const page = pdf.addPage([width * 0.75, height * 0.75]);
              page.drawImage(image, { x: 0, y: 0, width: page.getWidth(), height: page.getHeight() });
            } else zip.file(file, data.slice(data.indexOf(',') + 1), { base64: true });
          }
        }
      }
      progress(i + 1, indices.length, ((i + 1) / indices.length) * 0.9);
    }
    if (pdf) zip.file(`${base}.pdf`, await pdf.save());
    downloadBlob(
      await zip.generateAsync({ type: 'blob' }, ({ percent }) =>
        progress(indices.length, indices.length, 0.9 + percent / 1000),
      ),
      `${base}.zip`,
    );
  } finally {
    frame.remove();
  }
};
