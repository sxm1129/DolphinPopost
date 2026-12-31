import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ScriptBeat } from '../shared/types.ts';
import { WIDE_CHAR_RE } from './maas-client.ts';
import type { ShotTemplate } from './reference-shots.ts';
import type { SecondaryWindowSpec } from './storyboard.ts';

function parseTimelineShots(md: string): Array<{ num: number; start: number; end: number }> {
  const shots: Array<{ num: number; start: number; end: number }> = [];
  const shotRe = /^#(\d+)\s+(\d+(?:\.\d+)?)-(\d+(?:\.\d+)?)/gm;
  let m: RegExpExecArray | null;
  while ((m = shotRe.exec(md)) !== null) {
    shots.push({ num: Number(m[1]), start: Number(m[2]), end: Number(m[3]) });
  }
  return shots;
}

/**
 * Parses Popost ref/timeline.md beat lines.
 * Note: skills/popost/src/video/describe/index.ts:90 replaces `"` with `'` and does NOT escape backslashes,
 * so backslashes inside quoted beat text must be preserved verbatim.
 */
export function parseTimelineMd(md: string): {
  beats: ScriptBeat[];
  shotCount: number;
  hasSplitScreen: boolean;
  splitStartSec?: number;
  splitEndSec?: number;
} {
  const beats: ScriptBeat[] = [];
  const beatRe = /^(\d+)\s+(\d+(?:\.\d+)?)-(\d+(?:\.\d+)?)\s+((?:(?:spoken only|on camera)\s+)*)"(.*)"(?:\s+\(unsure\))?\s*$/gm;
  let m: RegExpExecArray | null;
  while ((m = beatRe.exec(md)) !== null) {
    const flags = m[4] ?? '';
    const text = m[5] ?? '';
    const shown = !flags.includes('spoken only');
    const speech = flags.includes('on camera') ? 'on-camera' : undefined;
    beats.push({
      index: Number(m[1]),
      startSec: Number(m[2]),
      endSec: Number(m[3]),
      originalText: text,
      newText: text,
      shown,
      ...(speech ? { speech } : {}),
    });
  }

  const shots = parseTimelineShots(md);
  return {
    beats,
    shotCount: Math.max(shots.length, 1),
    hasSplitScreen: false,
  };
}

export interface RawCapacity {
  cjk?: number;
  latin?: number;
  lines?: number;
}

export interface RawSlotLine {
  beat?: [number, number];
  seconds?: number;
  max?: RawCapacity;
  maxChars?: number;
  example?: { text?: string; chars?: number };
}

export interface RawSlotsJson {
  shots?: Array<{ frames?: number; seconds?: number; footage?: { frames?: number } }>;
  captions?: {
    capacity?: RawCapacity;
    lines?: RawSlotLine[];
  };
}

export interface RawTemplateBeat {
  index?: number;
  start?: number;
  end?: number;
  startSec?: number;
  endSec?: number;
  text?: string;
  originalText?: string;
  maxChars?: number;
  shown?: boolean;
  speech?: string;
}

export interface RawTemplateJson extends ShotTemplate {
  canvas?: { width?: number; height?: number; fps?: number };
  captions?:
    | RawTemplateBeat[]
    | {
        script?: 'cjk' | 'latin';
        beats?: RawTemplateBeat[];
      };
  inset?: unknown;
}

export interface RawMeasureJson {
  source?: {
    width?: number;
    height?: number;
    fps?: number;
    frames?: number;
    duration?: number;
  };
  shots?: Array<{ index?: number; start?: number; end?: number }>;
}

export interface StructuredAnalysis {
  shotRanges?: { startSec: number; endSec: number }[];
  beats: ScriptBeat[];
  shotCount: number;
  fps: number;
  extraWindows?: SecondaryWindowSpec[];
  canvasWidth?: number;
  canvasHeight?: number;
  durationSec?: number;
  hasSplitScreen: boolean;
  splitStartSec?: number;
  splitEndSec?: number;
  insetBox?: [number, number, number, number];
  captionCapacity?: RawCapacity;
}

function isMostlyLatin(text: string, fallbackScript?: 'cjk' | 'latin'): boolean {
  const chars = Array.from(text.trim()).filter((c) => !/\s/.test(c));
  if (chars.length === 0) return fallbackScript === 'latin';
  const wide = chars.filter((c) => WIDE_CHAR_RE.test(c)).length;
  return wide === 0 || wide < chars.length - wide;
}

export function resolveMaxCharsFromCap(
  cap: RawCapacity | undefined,
  sampleText: string,
  fallbackScript?: 'cjk' | 'latin',
): number | undefined {
  if (!cap) return undefined;
  const preferLatin = isMostlyLatin(sampleText, fallbackScript);
  const chosen = preferLatin ? cap.latin ?? cap.cjk : cap.cjk ?? cap.latin;
  return typeof chosen === 'number' && Number.isFinite(chosen) && chosen > 0 ? Math.floor(chosen) : undefined;
}

export function readOptionalJson<T>(filePath: string): T | null {
  if (!existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, 'utf8')) as T;
  } catch {
    return null;
  }
}

export function readTranscriptLanguage(workDir: string): string | undefined {
  const transcript = readOptionalJson<{ language?: unknown }>(join(workDir, 'ref/transcript.json'));
  return typeof transcript?.language === 'string' ? transcript.language : undefined;
}

/**
 * Detects explicit split-screen / B-roll inset metadata.
 * Note: Popost's real describe/inset.ts only emits `kind: 'bars' | 'frame'` (letterbox bars or static decorative frames),
 * which are intentionally rejected here. Split-screen B-roll is enabled only when explicit split metadata exists.
 */
function detectInsetRegion(raw: unknown): {
  hasInset: boolean;
  startSec?: number;
  endSec?: number;
  box?: [number, number, number, number];
  extraWindows?: SecondaryWindowSpec[];
} {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { hasInset: false };
  }
  const obj = raw as Record<string, unknown>;
  if (
    obj.hasInset === false ||
    obj.enabled === false ||
    obj.kind === 'none' ||
    obj.kind === 'bars' ||
    obj.kind === 'frame'
  ) {
    return { hasInset: false };
  }

  let hasRegion = false;
  let box: [number, number, number, number] | undefined;
  const extraWindows: SecondaryWindowSpec[] = [];
  const parseWindowList = (list: unknown[]) => {
    for (const entry of list) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const rec = entry as Record<string, unknown>;
      const s =
        typeof rec.startSec === 'number' && Number.isFinite(rec.startSec)
          ? rec.startSec
          : Array.isArray(rec.span) && typeof rec.span[0] === 'number' && Number.isFinite(rec.span[0])
            ? rec.span[0]
            : undefined;
      const e =
        typeof rec.endSec === 'number' && Number.isFinite(rec.endSec)
          ? rec.endSec
          : Array.isArray(rec.span) && typeof rec.span[1] === 'number' && Number.isFinite(rec.span[1])
            ? rec.span[1]
            : undefined;
      if (s === undefined || e === undefined || e <= s) continue;
      const rawMode = rec.mode;
      const mode: SecondaryWindowSpec['mode'] =
        rawMode === 'overlay' || rawMode === 'cutaway' || rawMode === 'split_screen'
          ? rawMode
          : 'split_screen';
      extraWindows.push({
        startSec: Math.max(0, s),
        endSec: e,
        mode,
        ...(typeof rec.prompt === 'string' && rec.prompt.trim() ? { prompt: rec.prompt.trim() } : {}),
      });
    }
  };
  if (
    Array.isArray(obj.box) &&
    obj.box.length === 4 &&
    obj.box.every((v) => typeof v === 'number' && Number.isFinite(v)) &&
    (obj.box[2] as number) > 0 &&
    (obj.box[3] as number) > 0
  ) {
    hasRegion = true;
    box = [obj.box[0] as number, obj.box[1] as number, obj.box[2] as number, obj.box[3] as number];
  } else if (Array.isArray(obj.regions) && obj.regions.length > 0) {
    hasRegion = true;
    parseWindowList(obj.regions);
  } else if (Array.isArray(obj.insets) && obj.insets.length > 0) {
    hasRegion = true;
    parseWindowList(obj.insets);
  } else if (obj.hasInset === true) {
    hasRegion = true;
  }

  if (!hasRegion) return { hasInset: false };

  const startSec =
    typeof obj.startSec === 'number' && Number.isFinite(obj.startSec)
      ? obj.startSec
      : Array.isArray(obj.span) && typeof obj.span[0] === 'number' && Number.isFinite(obj.span[0])
        ? obj.span[0]
        : extraWindows[0]?.startSec;
  const endSec =
    typeof obj.endSec === 'number' && Number.isFinite(obj.endSec)
      ? obj.endSec
      : Array.isArray(obj.span) && typeof obj.span[1] === 'number' && Number.isFinite(obj.span[1])
        ? obj.span[1]
        : extraWindows[0]?.endSec;

  return {
    hasInset: true,
    ...(box ? { box } : {}),
    ...(extraWindows.length > 0 ? { extraWindows } : {}),
    ...(startSec !== undefined && endSec !== undefined && endSec > startSec ? { startSec, endSec } : {}),
  };
}

export function readStructuredAnalysis(workDir: string): StructuredAnalysis {
  const template = readOptionalJson<RawTemplateJson>(join(workDir, 'template/template.json'));
  const slots = readOptionalJson<RawSlotsJson>(join(workDir, 'template/slots.json'));
  const measure = readOptionalJson<RawMeasureJson>(join(workDir, 'ref/measure.json'));
  const insetRaw = readOptionalJson<unknown>(join(workDir, 'ref/inset.json')) ?? template?.inset ?? null;

  const timelinePath = join(workDir, 'ref/timeline.md');
  const timelineMd = existsSync(timelinePath) ? readFileSync(timelinePath, 'utf8') : '';
  const timelineParsed = timelineMd ? parseTimelineMd(timelineMd) : { beats: [], shotCount: 1, hasSplitScreen: false };
  const timelineShots = timelineMd ? parseTimelineShots(timelineMd) : [];
  const timelineBeatByIndex = new Map<number, ScriptBeat>(timelineParsed.beats.map((b) => [b.index, b]));

  const rawFps = template?.canvas?.fps ?? measure?.source?.fps;
  const fps = typeof rawFps === 'number' && Number.isFinite(rawFps) && rawFps > 0 ? rawFps : 30;

  const rawWidth = template?.canvas?.width ?? measure?.source?.width;
  const rawHeight = template?.canvas?.height ?? measure?.source?.height;
  const canvasWidth =
    typeof rawWidth === 'number' && Number.isFinite(rawWidth) && rawWidth > 0 ? Math.round(rawWidth) : undefined;
  const canvasHeight =
    typeof rawHeight === 'number' && Number.isFinite(rawHeight) && rawHeight > 0 ? Math.round(rawHeight) : undefined;

  const durationSec =
    typeof measure?.source?.duration === 'number' &&
    Number.isFinite(measure.source.duration) &&
    measure.source.duration > 0
      ? Number(measure.source.duration.toFixed(2))
      : typeof template?.frames === 'number' && Number.isFinite(template.frames) && template.frames > 0
        ? Number((template.frames / fps).toFixed(2))
        : undefined;

  // Build shot ranges in seconds for shotCount and inset split window fallback
  const shotRanges: Array<{ startSec: number; endSec: number }> = [];
  if (Array.isArray(template?.shots) && template.shots.length > 0) {
    let cursorFrames = 0;
    for (const s of template.shots) {
      const f = typeof s?.frames === 'number' && Number.isFinite(s.frames) && s.frames > 0 ? s.frames : 1;
      shotRanges.push({
        startSec: Number((cursorFrames / fps).toFixed(6)),
        endSec: Number(((cursorFrames + f) / fps).toFixed(6)),
      });
      cursorFrames += f;
    }
  } else if (Array.isArray(measure?.shots) && measure.shots.length > 0) {
    const mFps =
      typeof measure.source?.fps === 'number' && Number.isFinite(measure.source.fps) && measure.source.fps > 0
        ? measure.source.fps
        : fps;
    for (const s of measure.shots) {
      if (typeof s?.start === 'number' && typeof s?.end === 'number') {
        shotRanges.push({
          startSec: Number((s.start / mFps).toFixed(6)),
          endSec: Number((s.end / mFps).toFixed(6)),
        });
      }
    }
  } else if (timelineShots.length > 0) {
    for (const s of timelineShots) {
      shotRanges.push({ startSec: s.start, endSec: s.end });
    }
  }

  const templateShotCount = Array.isArray(template?.shots) && template.shots.length > 0 ? template.shots.length : 0;
  const fallbackShotCount = Math.max(
    Array.isArray(slots?.shots) ? slots.shots.length : 0,
    Array.isArray(measure?.shots) ? measure.shots.length : 0,
    timelineParsed.shotCount,
    1,
  );
  const shotCount = templateShotCount > 0 ? templateShotCount : fallbackShotCount;

  const defaultCap = slots?.captions?.capacity;
  const slotLines = Array.isArray(slots?.captions?.lines) ? slots.captions.lines : [];
  const templateScript =
    template?.captions && !Array.isArray(template.captions) ? template.captions.script : undefined;
  const templateBeats: RawTemplateBeat[] = Array.isArray(template?.captions)
    ? template.captions
    : Array.isArray(template?.captions?.beats)
      ? template.captions.beats
      : [];

  let beats: ScriptBeat[] = [];
  if (templateBeats.length > 0) {
    beats = templateBeats.map((b, i) => {
      const idx = typeof b.index === 'number' && Number.isInteger(b.index) ? b.index : i;
      const slotLine = slotLines[i];
      const tlBeat = timelineBeatByIndex.get(idx);

      const startSec =
        typeof b.startSec === 'number' && Number.isFinite(b.startSec)
          ? b.startSec
          : typeof b.start === 'number' && Number.isFinite(b.start)
            ? Number((b.start / fps).toFixed(2))
            : Array.isArray(slotLine?.beat) && typeof slotLine.beat[0] === 'number'
              ? Number((slotLine.beat[0] / fps).toFixed(2))
              : tlBeat?.startSec ?? 0;

      const endSec =
        typeof b.endSec === 'number' && Number.isFinite(b.endSec)
          ? b.endSec
          : typeof b.end === 'number' && Number.isFinite(b.end)
            ? Number((b.end / fps).toFixed(2))
            : Array.isArray(slotLine?.beat) && typeof slotLine.beat[1] === 'number'
              ? Number((slotLine.beat[1] / fps).toFixed(2))
              : tlBeat?.endSec ?? startSec;

      const text =
        (typeof b.text === 'string' && b.text.trim()) ||
        (typeof b.originalText === 'string' && b.originalText.trim()) ||
        (typeof slotLine?.example?.text === 'string' && slotLine.example.text.trim()) ||
        tlBeat?.originalText ||
        '';

      const cap = slotLine?.max ?? defaultCap;
      const maxCjk = typeof cap?.cjk === 'number' && Number.isFinite(cap.cjk) && cap.cjk > 0 ? Math.floor(cap.cjk) : undefined;
      const maxLatin =
        typeof cap?.latin === 'number' && Number.isFinite(cap.latin) && cap.latin > 0 ? Math.floor(cap.latin) : undefined;
      const maxChars =
        (typeof slotLine?.maxChars === 'number' && slotLine.maxChars > 0 ? Math.floor(slotLine.maxChars) : undefined) ??
        (typeof b.maxChars === 'number' && b.maxChars > 0 ? Math.floor(b.maxChars) : undefined) ??
        resolveMaxCharsFromCap(cap, text, templateScript);

      const shown =
        typeof b.shown === 'boolean' ? b.shown : typeof tlBeat?.shown === 'boolean' ? tlBeat.shown : undefined;
      const speech =
        typeof b.speech === 'string' && b.speech.trim()
          ? b.speech.trim()
          : typeof tlBeat?.speech === 'string' && tlBeat.speech.trim()
            ? tlBeat.speech.trim()
            : undefined;

      return {
        index: idx,
        startSec,
        endSec,
        originalText: text,
        newText: text,
        ...(shown !== undefined ? { shown } : {}),
        ...(speech !== undefined ? { speech } : {}),
        ...(maxChars !== undefined ? { maxChars } : {}),
        ...(maxCjk !== undefined ? { maxCjk } : {}),
        ...(maxLatin !== undefined ? { maxLatin } : {}),
      };
    });
  } else if (slotLines.length > 0) {
    beats = slotLines.map((slotLine, i) => {
      const tlBeat = timelineBeatByIndex.get(i);
      const startSec =
        Array.isArray(slotLine.beat) && typeof slotLine.beat[0] === 'number'
          ? Number((slotLine.beat[0] / fps).toFixed(2))
          : tlBeat?.startSec ?? 0;
      const endSec =
        Array.isArray(slotLine.beat) && typeof slotLine.beat[1] === 'number'
          ? Number((slotLine.beat[1] / fps).toFixed(2))
          : tlBeat?.endSec ?? startSec;
      const text =
        (typeof slotLine.example?.text === 'string' && slotLine.example.text.trim()) || tlBeat?.originalText || '';
      const cap = slotLine.max ?? defaultCap;
      const maxCjk = typeof cap?.cjk === 'number' && Number.isFinite(cap.cjk) && cap.cjk > 0 ? Math.floor(cap.cjk) : undefined;
      const maxLatin =
        typeof cap?.latin === 'number' && Number.isFinite(cap.latin) && cap.latin > 0 ? Math.floor(cap.latin) : undefined;
      const maxChars =
        (typeof slotLine.maxChars === 'number' && slotLine.maxChars > 0 ? Math.floor(slotLine.maxChars) : undefined) ??
        resolveMaxCharsFromCap(cap, text, templateScript);

      return {
        index: i,
        startSec,
        endSec,
        originalText: text,
        newText: text,
        ...(typeof tlBeat?.shown === 'boolean' ? { shown: tlBeat.shown } : {}),
        ...(typeof tlBeat?.speech === 'string' && tlBeat.speech.trim() ? { speech: tlBeat.speech.trim() } : {}),
        ...(maxChars !== undefined ? { maxChars } : {}),
        ...(maxCjk !== undefined ? { maxCjk } : {}),
        ...(maxLatin !== undefined ? { maxLatin } : {}),
      };
    });
  } else {
    beats = timelineParsed.beats.map((b, i) => {
      const cap = slotLines[i]?.max ?? defaultCap;
      const maxCjk = typeof cap?.cjk === 'number' && Number.isFinite(cap.cjk) && cap.cjk > 0 ? Math.floor(cap.cjk) : undefined;
      const maxLatin =
        typeof cap?.latin === 'number' && Number.isFinite(cap.latin) && cap.latin > 0 ? Math.floor(cap.latin) : undefined;
      const maxChars = resolveMaxCharsFromCap(cap, b.originalText, templateScript);
      return {
        ...b,
        ...(maxChars !== undefined ? { maxChars } : {}),
        ...(maxCjk !== undefined ? { maxCjk } : {}),
        ...(maxLatin !== undefined ? { maxLatin } : {}),
      };
    });
  }

  const inset = detectInsetRegion(insetRaw);
  const secondShot = shotRanges[1] && { startSec: Number(shotRanges[1].startSec.toFixed(2)),
    endSec: Number(shotRanges[1].endSec.toFixed(2)) };
  const fallbackEnd = durationSec ? Math.min(durationSec, Math.max(2.5, Number((durationSec * 0.7).toFixed(2)))) : 5.2;
  const fallbackStart = durationSec ? Math.min(1.5, Number((durationSec * 0.2).toFixed(2))) : 1.5;

  return {
    beats,
    shotCount,
    shotRanges,
    fps,
    ...(canvasWidth !== undefined ? { canvasWidth } : {}),
    ...(canvasHeight !== undefined ? { canvasHeight } : {}),
    ...(durationSec !== undefined ? { durationSec } : {}),
    hasSplitScreen: inset.hasInset,
    ...(inset.hasInset
      ? {
          splitStartSec: inset.startSec ?? secondShot?.startSec ?? fallbackStart,
          splitEndSec: inset.endSec ?? secondShot?.endSec ?? fallbackEnd,
          ...(inset.box ? { insetBox: inset.box } : {}),
          ...(inset.extraWindows && inset.extraWindows.length > 0 ? { extraWindows: inset.extraWindows } : {}),
        }
      : {}),
    ...(defaultCap ? { captionCapacity: defaultCap } : {}),
  };
}
