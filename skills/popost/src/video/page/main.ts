/**
 * Entry of the page runtime (bundled by compile/page.ts). Reads the embedded timeline, builds the DOM once and
 * exposes window.__popostVideo. No timers, no animation frames, no CSS animations: a frame is set only by applyFrame.
 */
import { applyFrame } from './apply';
import type { PageData, PopostVideoPage } from './contract';
import { buildStage, placeFocus, type StageNodes } from './dom';
import { sceneFacts } from './fit';
import { layoutOf } from './layout';
import { prepareScene, SceneLoadError, type SceneNode } from './scene';
import { clampFrame, segmentsAt } from '../timeline/frame';
import { nativeFootage } from '../preview/shell/footage';

const readData = (): PageData => {
  const el = document.getElementById('popost-data');
  if (!el?.textContent) throw new Error('popost video page: the <script id="popost-data"> element with the timeline is missing. Build the page with compilePage.');
  return JSON.parse(el.textContent) as PageData;
};

/** The CSS font shorthand of every text item (and of its spoken weight, when it follows the words), without repeats. */
const fontsOf = (data: PageData): string[] => [
  ...new Set(data.resolved.items.flatMap((item) => {
    const s = item.style;
    if (item.type !== 'text' || !s) return [];
    const weights = [s.weight, ...(item.words && s.spoken?.weight ? [s.spoken.weight] : [])];
    return weights.map((w) => (s.italic ? 'italic ' : '') + w + ' ' + Math.round(s.size * data.resolved.canvas.height) + 'px ' + s.font);
  })),
];

const unquote = (family: string): string => family.replace(/^["']|["']$/g, '');

/**
 * Loads every face the page declares for a font material; rejects naming the first that fails. The faces come from
 * the @font-face rules dom.ts wrote, which the document lists in document.fonts.
 */
const loadDeclaredFonts = async (data: PageData): Promise<void> => {
  const declared = data.resolved.fonts ?? [];
  if (declared.length === 0) return;
  const faces: FontFace[] = [];
  document.fonts.forEach((f) => { faces.push(f); });
  await Promise.all(declared.map(async (font) => {
    const mine = faces.filter((f) => unquote(f.family) === font.family);
    const fail = (): Error => new Error('Font "' + font.family + '" (' + font.src + ') could not be loaded. Check that the file exists in the project directory and is a WOFF2, WOFF, TTF or OTF font.');
    if (mine.length === 0) throw fail();
    await Promise.all(mine.map((f) => f.load())).catch(() => { throw fail(); });
  }));
};

const checkFootage = (data: PageData): void => {
  const missing = Object.entries(data.resolved.footage ?? {}).filter(([, f]) => f.dir === undefined).map(([id]) => '"' + id + '"');
  if (missing.length > 0 && !data.nativeFootage)
    throw new Error('Video material ' + missing.join(', ') + ' has no extracted frames: the page was compiled from resolve() alone. Build it with buildPage, which extracts them into the project\'s .cache directory.');
};

const prepareFonts = async (data: PageData): Promise<void> => {
  await loadDeclaredFonts(data);
  const texts = data.resolved.items.map((i) => i.text ?? '').join('');
  // Fonts are matched while text is laid out; asking for each text font with the text makes the browser load them now.
  await Promise.all(fontsOf(data).map((font) => document.fonts.load(font, texts).catch(() => [])));
  await document.fonts.ready;
};

const prepareScenes = async (scenes: readonly SceneNode[]): Promise<void> => {
  // Every scene is waited for, so that the failures of all of them are reported together, each at its own segment.
  const results = await Promise.allSettled(scenes.map(prepareScene));
  const failures = results.flatMap((r) => (r.status === 'rejected' && r.reason instanceof SceneLoadError ? r.reason.failures : []));
  if (failures.length > 0) throw new SceneLoadError(failures);
  const other = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (other) throw other.reason;
};

/** The video pictures of the last applyFrame call, and settle(), which waits until they are decoded. */
const createPictures = () => {
  let shown: HTMLImageElement[] = [];
  const settle = async (): Promise<void> => {
    const mine = shown;
    const results = await Promise.allSettled(mine.map((img) => img.decode()));
    // A newer applyFrame replaced the pictures meanwhile (the preview while playing): wait for those instead.
    if (mine !== shown) return settle();
    const bad = results.findIndex((x) => x.status === 'rejected');
    if (bad >= 0)
      throw new Error('The video frame picture "' + (mine[bad]?.getAttribute('src') ?? '') + '" could not be loaded. Build the page again: buildPage extracts the frames into the project\'s .cache directory.');
  };
  return { settle, set: (imgs: HTMLImageElement[]): void => { shown = imgs; } };
};

/** The pictures of image bases and image items, each with the frames it is shown on. */
const pictureSpans = (nodes: StageNodes, r: PageData['resolved']): { img: HTMLImageElement; start: number; end: number }[] => [
  ...r.segments.flatMap((s, k) => { const img = nodes.segments[k]?.img; return s.base.kind === 'image' && img ? [{ img, start: s.start, end: s.end }] : []; }),
  ...r.items.flatMap((it, i) => { const img = nodes.items[i]?.img; return it.type === 'image' && img ? [{ img, start: it.start, end: it.end }] : []; }),
];

/** The frames of the segments shown at frame n and of the segment on either side of them. */
const nearFrames = (r: PageData['resolved'], n: number): [number, number] => {
  const shown = segmentsAt(r, clampFrame(r, n)).layers.map((layer) => layer.index);
  const first = r.segments[Math.max(0, Math.min(...shown) - 1)], last = r.segments[Math.min(r.segments.length - 1, Math.max(...shown) + 1)];
  return [first?.start ?? 0, last?.end ?? r.frames];
};

/** After the first frame, in the browser's idle time; a page without requestIdleCallback waits a moment instead. */
const whenIdle = (fn: () => void): void => {
  if (typeof requestIdleCallback === 'function') requestIdleCallback(fn, { timeout: 2000 });
  else setTimeout(fn, 50);
};

/**
 * What a frame needs before it is shown. A render (all) has every picture decoded first, as it always had. The preview
 * (frame) decodes only the pictures of the shown segments and their neighbours: a project of many full-size pictures
 * waited for all of them before its first frame. The others are decoded one by one when the browser is idle.
 */
const createPreparation = (nodes: StageNodes, data: PageData) => {
  const r = data.resolved;
  let fonts: Promise<void> | undefined;
  const shared = () => fonts ??= prepareFonts(data);
  const scenes = nodes.segments.flatMap((s) => s.scene ? [s.scene] : []);
  const pictures = pictureSpans(nodes, r);
  const decoded = new Map<HTMLImageElement, Promise<void>>();
  const decode = (img: HTMLImageElement): Promise<void> => {
    const known = decoded.get(img);
    if (known) return known;
    const done = img.decode().catch(() => {
      throw new Error('Image "' + (img.getAttribute('src') ?? '') + '" could not be loaded. Check that the file exists in the project directory and is a PNG, JPEG or WebP picture.');
    })
      // A picture's focus needs its size, known once it is decoded (a clip's was known when the page was built).
      .then(() => placeFocus(nodes));
    decoded.set(img, done);
    return done;
  };
  let rest: HTMLImageElement[] | undefined;
  const decodeRest = (): void => {
    if (rest) return;
    rest = pictures.map((p) => p.img);
    const next = (): void => {
      const img = rest?.shift();
      if (!img) return;
      if (decoded.has(img)) return next();
      whenIdle(() => void decode(img).catch(() => undefined).then(next));
    };
    next();
  };
  return {
    all: async () => {
      checkFootage(data);
      await Promise.all(nodes.images.map(decode));
      await shared();
      await prepareScenes(scenes);
    },
    frame: async (n: number) => {
      checkFootage(data);
      const [from, to] = nearFrames(r, n);
      await Promise.all(pictures.filter((p) => p.start < to && p.end > from).map((p) => decode(p.img)));
      await shared();
      decodeRest();
      const active = segmentsAt(r, clampFrame(r, n)).layers.map((layer) => layer.index);
      await prepareScenes(scenes.filter((scene) => active.includes(scene.segment)));
    },
  };
};

/**
 * The stage's markup without what is not drawn: an HTML element hidden by its own display: none goes with what is in
 * it (SVG keeps its hidden parts, which a drawn element may name). Two frames with the same markup look the same.
 */
const drawnMarkup = (stage: HTMLElement): string => {
  const copy = stage.cloneNode(true) as HTMLElement;
  copy.querySelectorAll<HTMLElement>('*').forEach((el) => { if (el instanceof HTMLElement && el.style.display === 'none') el.remove(); });
  return copy.innerHTML;
};

const readShellOrigin = (): string | null => {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="popost-shell-origin"]');
  const value = meta?.content?.trim() ?? '';
  if (!value) return null;
  try {
    const parsed = new URL(value);
    return parsed.origin === value && (parsed.protocol === 'http:' || parsed.protocol === 'https:') ? value : null;
  } catch {
    return null;
  }
};

const collectVisibleSlots = (r: PageData['resolved'], frame: number) => {
  const segment = r.segments.find((s) => frame >= s.start && frame < s.end);
  if (!segment) return [];
  const out: { selection: { kind: 'slot'; id: string; name: string }; box: [number, number, number, number]; value: string; image: boolean }[] = [];
  for (const scene of Array.from(document.querySelectorAll<HTMLIFrameElement>('iframe'))) {
    const doc = scene.contentDocument, win = scene.contentWindow;
    if (!doc || !win) continue;
    if (scene.parentElement?.dataset.segment !== segment.id) continue;
    const outer = scene.getBoundingClientRect();
    if (!outer.width || !outer.height) continue;
    if (win.getComputedStyle(scene).visibility === 'hidden') continue;
    for (const node of Array.from(doc.querySelectorAll<HTMLElement>('[data-slot]'))) {
      let visible = true, opacity = 1;
      for (let el: Element | null = node; el; el = el.parentElement) {
        const style = win.getComputedStyle(el);
        opacity *= Number(style.opacity);
        if (style.display === 'none' || style.visibility === 'hidden') visible = false;
      }
      const rect = node.getBoundingClientRect();
      if (!visible || opacity < 0.1 || !rect.width || !rect.height || rect.right <= 0 || rect.bottom <= 0 || rect.left >= scene.clientWidth || rect.top >= scene.clientHeight) continue;
      const name = node.dataset.slot;
      if (!name) continue;
      out.push({
        selection: { kind: 'slot', id: segment.id, name },
        box: [
          (outer.left + rect.left * outer.width / (scene.clientWidth || r.canvas.width)) / r.canvas.width,
          (outer.top + rect.top * outer.height / (scene.clientHeight || r.canvas.height)) / r.canvas.height,
          rect.width / r.canvas.width,
          rect.height / r.canvas.height,
        ],
        value: node.tagName === 'IMG' ? node.getAttribute('src') ?? '' : node.textContent ?? '',
        image: node.tagName === 'IMG',
      });
    }
  }
  return out;
};

const attachShellBridge = (page: PopostVideoPage, data: PageData, shellOrigin: string): void => {
  const r = data.resolved;
  const post = (msg: Record<string, unknown>): void => window.parent.postMessage(msg, shellOrigin);
  let footage: ReturnType<typeof nativeFootage> | undefined;
  let savedPreviewStyles = new Map<HTMLElement, string>();
  let latestApplyReqId = 0;
  const restorePreview = (): void => {
    savedPreviewStyles.forEach((css, el) => { el.style.cssText = css; });
    savedPreviewStyles = new Map();
  };
  const fitText = (req: Record<string, unknown>): number | null => {
    const trackId = typeof req.trackId === 'string' ? req.trackId : '';
    const text = typeof req.text === 'string' ? req.text : '';
    const width = Number(req.width), height = Number(req.height), maximum = Number(req.maxFontSize), letterSpacing = Number(req.letterSpacing);
    if (!trackId || !Number.isFinite(width) || !Number.isFinite(height) || !Number.isFinite(maximum)) return null;
    const original = document.querySelector<HTMLElement>('[data-item="' + CSS.escape(trackId) + '"] > div');
    if (!original) return null;
    const probe = original.cloneNode(false) as HTMLElement;
    probe.textContent = text;
    Object.assign(probe.style, { position: 'fixed', left: '0', top: '0', width: width + 'px', height: 'auto', visibility: 'hidden', transform: 'none' });
    document.body.append(probe);
    const fits = (size: number): boolean => {
      probe.style.fontSize = size + 'px';
      probe.style.letterSpacing = (Number.isFinite(letterSpacing) ? letterSpacing : 0) * size + 'px';
      return probe.scrollHeight <= height + 0.5 && probe.scrollWidth <= width + 0.5;
    };
    try {
      if (fits(maximum)) return null;
      let low = 1, high = maximum;
      for (let i = 0; i < 16; i++) {
        const mid = (low + high) / 2;
        if (fits(mid)) low = mid;
        else high = mid;
      }
      return Math.floor(low * 100) / 100 / r.canvas.height;
    } finally {
      probe.remove();
    }
  };
  window.addEventListener('message', (event) => {
    if (event.source !== window.parent || event.origin !== shellOrigin) return;
    const msg = event.data as Record<string, unknown> | null;
    if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return;
    const reqId = typeof msg.reqId === 'number' ? msg.reqId : 0;
    if (msg.type === 'popost:prepare') {
      const frame = typeof msg.frame === 'number' ? msg.frame : 0;
      const run = page.preparePreview?.(frame) ?? page.prepare();
      void run.then(() => null, (e: unknown) => (e instanceof Error ? e.message : String(e))).then((error) => {
        if (!footage) footage = nativeFootage(document, r, (file) => post({ type: 'popost:footage-error', file }));
        post({ type: 'popost:prepared', reqId, error });
      });
    } else if (msg.type === 'popost:apply') {
      if (reqId < latestApplyReqId) return;
      latestApplyReqId = reqId;
      const frame = typeof msg.frame === 'number' ? msg.frame : 0;
      const playing = msg.playing === true;
      const speed = typeof msg.speed === 'number' && Number.isFinite(msg.speed) ? msg.speed : 1;
      const run = page.preparePreview?.(frame) ?? Promise.resolve();
      void run.then(async () => {
        if (reqId !== latestApplyReqId) return;
        if (playing && page.previewFrame && footage && !footage.needsPictures()) page.previewFrame(frame);
        else page.applyFrame(frame);
        footage?.sync(frame, playing, speed);
        await page.settle();
      }).then(() => null, (e: unknown) => (e instanceof Error ? e.message : String(e))).then((error) => {
        if (reqId !== latestApplyReqId) return;
        post({ type: 'popost:applied', reqId, frame, error, slots: collectVisibleSlots(r, frame) });
      });
    } else if (msg.type === 'popost:scan-slot-frames') {
      const segmentId = typeof msg.segmentId === 'string' ? msg.segmentId : '';
      const restoreFrame = typeof msg.restoreFrame === 'number' ? msg.restoreFrame : 0;
      const segment = r.segments.find((s) => s.id === segmentId);
      if (!segment || segment.base.kind !== 'scene') {
        post({ type: 'popost:slot-frames', reqId, segmentId, frames: [] });
        return;
      }
      const sceneDoc = document.querySelector<HTMLIFrameElement>('[data-segment="' + CSS.escape(segmentId) + '"] > iframe')?.contentDocument;
      if (!sceneDoc || sceneDoc.URL === 'about:blank' || sceneDoc.readyState !== 'complete') {
        post({ type: 'popost:slot-frames', reqId, segmentId, frames: null });
        return;
      }
      const frames = new Map<string, number>();
      try {
        for (let i = 0; i <= 32; i++) {
          const sample = Math.min(segment.end - 1, segment.start + Math.floor((segment.end - segment.start) * i / 33));
          page.applyFrame(sample);
          for (const slot of collectVisibleSlots(r, sample)) {
            if (!frames.has(slot.selection.name)) frames.set(slot.selection.name, sample);
          }
        }
      } finally {
        page.applyFrame(restoreFrame);
      }
      post({ type: 'popost:slot-frames', reqId, segmentId, frames: [...frames.entries()] });
    } else if (msg.type === 'popost:preview-move') {
      const ids = Array.isArray(msg.ids) ? msg.ids.filter((id): id is string => typeof id === 'string') : [];
      const box = msg.box;
      if (!Array.isArray(box) || box.length !== 4 || !box.every((n) => typeof n === 'number' && Number.isFinite(n))) return;
      const [x, y, w, h] = box as [number, number, number, number];
      for (const id of ids) {
        const el = document.querySelector<HTMLElement>('[data-item="' + CSS.escape(id) + '"]');
        if (!el) continue;
        if (!savedPreviewStyles.has(el)) savedPreviewStyles.set(el, el.style.cssText);
        Object.assign(el.style, { left: x * r.canvas.width + 'px', top: y * r.canvas.height + 'px', width: w * r.canvas.width + 'px', height: h * r.canvas.height + 'px' });
      }
    } else if (msg.type === 'popost:preview-restore') {
      restorePreview();
    } else if (msg.type === 'popost:fit-text') {
      post({ type: 'popost:text-fitted', reqId, fittedSize: fitText(msg) });
    }
  });
  window.addEventListener('beforeunload', () => footage?.dispose());
  post({ type: 'popost:ready', ok: true });
};

const start = (): void => {
  const data = readData();
  const r = data.resolved;
  const nodes = buildStage(document, document.body, r, data.scale);
  const pictures = createPictures();
  const preparation = createPreparation(nodes, data);
  let markup: string | undefined;
  const page: PopostVideoPage = {
    frames: r.frames,
    fps: r.canvas.fps,
    width: r.canvas.width,
    height: r.canvas.height,
    scale: data.scale,
    prepare: async () => {
      await preparation.all();
      await pictures.settle();
    },
    preparePreview: preparation.frame,
    applyFrame: (n: number) => pictures.set(applyFrame(nodes, r, n)),
    previewFrame: (n: number) => pictures.set(applyFrame(nodes, r, n, false)),
    settle: () => pictures.settle(),
    layout: () => layoutOf(nodes, r, data.scale),
    scenes: (segment?: number) => sceneFacts(nodes, segment),
    state: (n) => {
      if (n !== undefined) pictures.set(applyFrame(nodes, r, n, true, false));
      return { markup: drawnMarkup(nodes.stage), scenes: nodes.shown.map((s) => ({ ...s })) };
    },
    changed: () => {
      const now = nodes.stage.innerHTML;
      const same = now === markup;
      markup = now;
      // A scene draws inside its own document, which the stage's markup does not show.
      return !same || nodes.live;
    },
  };
  page.applyFrame(0);
  window.__popostVideo = page;
  const shellOrigin = readShellOrigin();
  if (shellOrigin && window.parent !== window) attachShellBridge(page, data, shellOrigin);
};

start();
