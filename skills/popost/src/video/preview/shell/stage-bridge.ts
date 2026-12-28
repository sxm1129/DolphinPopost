/**
 * Strict cross-origin postMessage bridge between the privileged Studio shell and the isolated /page stage origin.
 * Every incoming message must match both iframe.contentWindow and the server-assigned stageOrigin.
 */
import type { SlotBox } from './studio/scene-selection';

export interface StageBridge {
  readonly stageOrigin: string;
  post(msg: Record<string, unknown>): void;
  reset(generation: number): void;
  setSlots(frame: number, slots: SlotBox[]): void;
  getSlots(frame?: number): SlotBox[];
  getSlotFrames(segmentId: string): Map<string, number> | undefined;
  handleSlotFrames(reqId: number, segmentId: string, frames: Map<string, number> | null): boolean;
  requestSlotFrames(segmentId: string, restoreFrame: number): void;
  previewMove(ids: string[], box: [number, number, number, number]): void;
  previewRestore(): void;
  requestFitText(params: {
    trackId: string;
    text: string;
    width: number;
    height: number;
    maxFontSize: number;
    letterSpacing: number;
  }): Promise<number | null>;
  handleFitResult(reqId: number, fittedSize: number | null): void;
}

const bridges = new WeakMap<HTMLIFrameElement, StageBridge>();

const isFiniteNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

export const parseSlotBoxes = (raw: unknown): SlotBox[] => {
  if (!Array.isArray(raw)) return [];
  const out: SlotBox[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const sel = rec.selection as Record<string, unknown> | undefined;
    const box = rec.box;
    if (
      !sel ||
      sel.kind !== 'slot' ||
      typeof sel.id !== 'string' ||
      typeof sel.name !== 'string' ||
      !Array.isArray(box) ||
      box.length !== 4 ||
      !box.every(isFiniteNum) ||
      typeof rec.value !== 'string' ||
      typeof rec.image !== 'boolean'
    ) {
      continue;
    }
    out.push({
      selection: { kind: 'slot', id: sel.id, name: sel.name },
      box: [box[0]!, box[1]!, box[2]!, box[3]!],
      value: rec.value,
      image: rec.image,
    });
  }
  return out;
};

export const getStageBridge = (iframe: HTMLIFrameElement | null): StageBridge | undefined =>
  iframe ? bridges.get(iframe) : undefined;

export const createStageBridge = (iframe: HTMLIFrameElement, stageOrigin: string): StageBridge => {
  let generation = -1;
  let lastFrame = -1;
  let slots: SlotBox[] = [];
  let slotFrames = new Map<string, Map<string, number>>();
  let pendingScans = new Map<string, number>();
  let nextReqId = 1;
  const pendingFits = new Map<number, (size: number | null) => void>();

  const post = (msg: Record<string, unknown>): void => {
    iframe.contentWindow?.postMessage(msg, stageOrigin);
  };

  const clearFits = (): void => {
    for (const resolve of pendingFits.values()) resolve(null);
    pendingFits.clear();
  };

  const bridge: StageBridge = {
    stageOrigin,
    post,
    reset: (g) => {
      generation = g;
      lastFrame = -1;
      slots = [];
      slotFrames = new Map();
      pendingScans = new Map();
      clearFits();
    },
    setSlots: (frame, next) => {
      lastFrame = frame;
      slots = next;
    },
    getSlots: (frame) => (frame === undefined || frame === lastFrame ? slots : []),
    getSlotFrames: (segmentId) => slotFrames.get(segmentId),
    handleSlotFrames: (reqId, segmentId, frames) => {
      if (pendingScans.get(segmentId) !== reqId) return false;
      pendingScans.delete(segmentId);
      if (frames === null) return false;
      slotFrames.set(segmentId, frames);
      return true;
    },
    requestSlotFrames: (segmentId, restoreFrame) => {
      if (slotFrames.has(segmentId) || pendingScans.has(segmentId)) return;
      const reqId = nextReqId++;
      pendingScans.set(segmentId, reqId);
      post({ type: 'popost:scan-slot-frames', reqId, generation, segmentId, restoreFrame });
    },
    previewMove: (ids, box) => {
      post({ type: 'popost:preview-move', ids, box });
    },
    previewRestore: () => {
      post({ type: 'popost:preview-restore' });
    },
    requestFitText: (params) => {
      if (!iframe.contentWindow) return Promise.resolve(null);
      const reqId = nextReqId++;
      return new Promise<number | null>((resolve) => {
        const timer = setTimeout(() => {
          pendingFits.delete(reqId);
          resolve(null);
        }, 1500);
        pendingFits.set(reqId, (size) => {
          clearTimeout(timer);
          resolve(size);
        });
        post({ type: 'popost:fit-text', reqId, ...params });
      });
    },
    handleFitResult: (reqId, fittedSize) => {
      const done = pendingFits.get(reqId);
      if (!done) return;
      pendingFits.delete(reqId);
      done(fittedSize);
    },
  };
  bridges.set(iframe, bridge);
  return bridge;
};
