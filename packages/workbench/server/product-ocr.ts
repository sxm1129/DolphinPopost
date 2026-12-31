import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { isPersonLayerKind, MAX_LAYER_REF_IMAGES } from '../shared/recipe.ts';
import type { EditRect, EditTrack, InstanceEvidence, JobRecord } from '../shared/types.ts';
import { stripApiSecrets } from './child-output.ts';
import { assertSafeWinWrapperArgs } from './config.ts';
import type { ChildRunner } from './pipeline-proc.ts';
import { evaluateProductTextPreservation } from './product-edit.ts';
import type { Evidence, WindowPair } from './vision.ts';

const OCR_TIMEOUT_MS = 60_000;
const CROP_TIMEOUT_MS = 15_000;
const MIN_REF_OCR_CONFIDENCE = 0.6;
const MIN_OUT_OCR_CONFIDENCE = 0.5;
const MIN_BOX_DIM = 0.01;
const ROI_PAD_RATIO = 0.04;

export interface MeasureVisualOptions {
  ocrCmd?: string;
  ffmpegBin?: string;
  runner?: ChildRunner;
  env?: NodeJS.ProcessEnv;
  artifactRel?: string;
}

export interface SelectedProductFrame {
  t: number;
  outTime: number;
  box: EditRect;
  boxArea: number;
  centerVelocity: number;
  score: number;
}

interface ProductLayerTarget {
  id: string;
  refPaths: string[];
  track: EditTrack | undefined;
}

interface OcrLineRow {
  text?: unknown;
  confidence?: unknown;
}

interface OcrFrameRow {
  frame?: unknown;
  lines?: unknown;
}

function resolveValidatedFileInside(workDir: string, relPath: string): string | null {
  if (!workDir || !relPath || isAbsolute(relPath)) return null;
  const candidate = join(workDir, relPath);
  const lst = lstatSync(candidate, { throwIfNoEntry: false });
  if (!lst || lst.isSymbolicLink() || !lst.isFile() || lst.size <= 0) return null;
  try {
    const realRoot = realpathSync(workDir);
    const realTarget = realpathSync(candidate);
    const rel = relative(realRoot, realTarget);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null;
    return realTarget;
  } catch {
    return null;
  }
}

function splitCommandString(cmd: string): string[] {
  const parts: string[] = [];
  const win = process.platform === 'win32';
  const re = win ? /"([^"]*)"|'([^']*)'|(\S+)/g : /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(cmd)) !== null) {
    if (m[1] !== undefined) parts.push(win ? m[1] : m[1].replace(/\\(.)/g, '$1'));
    else if (m[2] !== undefined) parts.push(m[2]);
    else if (m[3] !== undefined) parts.push(m[3]);
  }
  return parts;
}

function isWinCmdWrapper(cmdWords: readonly string[]): boolean {
  return (
    cmdWords.length >= 3 &&
    /(?:^|[\\/])cmd(?:\.exe)?$/i.test(cmdWords[0]!) &&
    cmdWords[1]!.toLowerCase() === '/d' &&
    cmdWords[2]!.toLowerCase() === '/c'
  );
}

function isValidBox(box: EditRect | null | undefined): box is EditRect {
  return (
    Array.isArray(box) &&
    box.length === 4 &&
    box.every(Number.isFinite) &&
    box[2] > MIN_BOX_DIM &&
    box[3] > MIN_BOX_DIM &&
    box[0] >= 0 &&
    box[1] >= 0 &&
    box[0] + box[2] <= 1.0001 &&
    box[1] + box[3] <= 1.0001
  );
}

/**
 * Selects up to Top-2 sharpest product-ROI frames within [reference.from, reference.to)
 * ranked by `score = boxArea / (1 + centerVelocity)`.
 */
export function selectTopStableProductFrames(
  track: EditTrack | undefined,
  span: Pick<WindowPair, 'reference' | 'other'>,
  limit = 2,
): SelectedProductFrame[] {
  if (!track || !Array.isArray(track.points) || track.points.length === 0 || limit <= 0) return [];
  const refStart = span.reference.from;
  const refEnd = span.reference.to;
  const otherSpan = span.other ?? span.reference;
  if (!(refEnd > refStart) || !(otherSpan.to > otherSpan.from)) return [];

  const points = track.points;
  const candidates: SelectedProductFrame[] = [];
  for (let i = 0; i < points.length; i++) {
    const p = points[i]!;
    if (!Number.isFinite(p.t) || p.t < refStart - 1e-6 || p.t >= refEnd - 1e-6) continue;
    if (!isValidBox(p.box)) continue;
    const [x, y, w, h] = p.box;
    const cx = x + w / 2;
    const cy = y + h / 2;
    const velocities: number[] = [];
    const prev = i > 0 ? points[i - 1] : undefined;
    if (prev && !p.cut && isValidBox(prev.box) && Number.isFinite(prev.t)) {
      const dt = Math.abs(p.t - prev.t);
      if (dt > 1e-6) {
        velocities.push(Math.hypot(cx - (prev.box[0] + prev.box[2] / 2), cy - (prev.box[1] + prev.box[3] / 2)) / dt);
      }
    }
    const next = i + 1 < points.length ? points[i + 1] : undefined;
    if (next && !next.cut && isValidBox(next.box) && Number.isFinite(next.t)) {
      const dt = Math.abs(next.t - p.t);
      if (dt > 1e-6) {
        velocities.push(Math.hypot((next.box[0] + next.box[2] / 2) - cx, (next.box[1] + next.box[3] / 2) - cy) / dt);
      }
    }
    const centerVelocity = velocities.length ? Math.max(...velocities) : 0;
    const boxArea = w * h;
    const score = boxArea / (1 + centerVelocity);
    const ratio = (p.t - refStart) / (refEnd - refStart);
    const rawOutTime = otherSpan.from + ratio * (otherSpan.to - otherSpan.from);
    const outTime = Math.min(Math.max(otherSpan.from, rawOutTime), Math.max(otherSpan.from, otherSpan.to - 1e-3));
    candidates.push({ t: p.t, outTime, box: p.box, boxArea, centerVelocity, score });
  }
  candidates.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.t - b.t));
  return candidates.slice(0, limit);
}

function resolveProductLayers(job: JobRecord): ProductLayerTarget[] {
  const recipeLayers = job.recipe?.layers;
  if (recipeLayers && recipeLayers.length > 0) {
    const hasPerson = recipeLayers.some((l) => isPersonLayerKind(l.kind));
    const nonPerson = recipeLayers.filter((l) => !isPersonLayerKind(l.kind));
    if (nonPerson.length === 0) return [];
    const allowLegacyFallback = recipeLayers.length === 1 && !hasPerson;
    const assetsById = new Map((job.assets ?? []).map((a) => [a.id, a]));
    const layerTracks = job.plan?.layerTracks;
    return nonPerson.map((layer) => {
      const seen = new Set<string>();
      const refPaths: string[] = [];
      for (const id of layer.refAssetIds) {
        if (seen.has(id)) continue;
        seen.add(id);
        const asset = assetsById.get(id);
        const abs = asset ? resolveValidatedFileInside(job.workDir, asset.relPath) : null;
        if (abs) refPaths.push(abs);
        if (refPaths.length >= MAX_LAYER_REF_IMAGES) break;
      }
      if (refPaths.length === 0 && allowLegacyFallback && layer.refAssetIds.length === 0) {
        const legacy = job.assets?.find((a) => a.role === 'person_image');
        const abs = legacy ? resolveValidatedFileInside(job.workDir, legacy.relPath) : null;
        if (abs) refPaths.push(abs);
      }
      const mappedTrack = layerTracks && Object.hasOwn(layerTracks, layer.id) ? layerTracks[layer.id] : undefined;
      const fallbackTrack = nonPerson.length === 1 && job.plan?.editTrack && job.plan.editTrack.label !== 0
        ? job.plan.editTrack
        : undefined;
      return { id: layer.id, refPaths, track: mappedTrack ?? fallbackTrack };
    });
  }
  if (job.editTarget !== 'object') return [];
  const legacy = job.assets?.find((a) => a.role === 'person_image');
  const abs = legacy ? resolveValidatedFileInside(job.workDir, legacy.relPath) : null;
  const track = job.plan?.editTrack && job.plan.editTrack.label !== 0 ? job.plan.editTrack : undefined;
  return [{ id: '__legacy_object__', refPaths: abs ? [abs] : [], track }];
}

function buildCropFilter(box: EditRect): string {
  const [x, y, w, h] = box;
  const padX = w * ROI_PAD_RATIO;
  const padY = h * ROI_PAD_RATIO;
  const cx0 = Math.max(0, x - padX);
  const cy0 = Math.max(0, y - padY);
  const cx1 = Math.min(1, x + w + padX);
  const cy1 = Math.min(1, y + h + padY);
  const cw = Math.max(MIN_BOX_DIM, cx1 - cx0);
  const ch = Math.max(MIN_BOX_DIM, cy1 - cy0);
  return `crop=min(max(2\\,trunc(iw*${cw.toFixed(6)}))\\,iw-min(max(0\\,iw-2)\\,trunc(iw*${cx0.toFixed(6)}))):min(max(2\\,trunc(ih*${ch.toFixed(6)}))\\,ih-min(max(0\\,ih-2)\\,trunc(ih*${cy0.toFixed(6)}))):min(max(0\\,iw-2)\\,trunc(iw*${cx0.toFixed(6)})):min(max(0\\,ih-2)\\,trunc(ih*${cy0.toFixed(6)}))`;
}

function extractLines(rowsByFrame: Map<number, OcrLineRow[]>, frameId: number, minConfidence: number): string[] {
  const lines = rowsByFrame.get(frameId);
  if (!lines) return [];
  const out: string[] = [];
  for (const line of lines) {
    if (typeof line?.text !== 'string') continue;
    const text = line.text.trim();
    if (!text) continue;
    if (line.confidence !== undefined) {
      if (typeof line.confidence !== 'number' || !Number.isFinite(line.confidence) || line.confidence < minConfidence) {
        continue;
      }
    }
    out.push(text);
  }
  return out;
}

function unavailableProduct(existing?: InstanceEvidence['product']): NonNullable<InstanceEvidence['product']> {
  return {
    ...(existing ?? {}),
    available: false,
    matchedRatio: 0,
    missingKeywords: [],
  };
}

/**
 * Runs local product-ROI OCR (via POPOST_OCR_CMD) across all non-person layers for each
 * host window that carries `row.instance`, keeping `aspectDrift` and failing closed to
 * `available: false` on missing OCR, subprocess failure/timeout, or textless references.
 */
export async function evaluateProductLayersOcr(
  job: JobRecord,
  pairs: ReadonlyArray<Pick<WindowPair, 'reference' | 'other'> & { host?: boolean }>,
  rows: ReadonlyArray<Evidence | undefined>,
  signal: AbortSignal,
  options?: MeasureVisualOptions,
): Promise<Map<number, NonNullable<InstanceEvidence['product']>>> {
  const overrides = new Map<number, NonNullable<InstanceEvidence['product']>>();
  const productLayers = resolveProductLayers(job);
  if (productLayers.length === 0) return overrides;

  const targetIndices: number[] = [];
  for (let i = 0; i < pairs.length; i++) {
    if (pairs[i]?.host && rows[i]?.instance) targetIndices.push(i);
  }
  if (targetIndices.length === 0) return overrides;

  const ocrCmd = options?.ocrCmd?.trim();
  const cmdWords = ocrCmd ? splitCommandString(ocrCmd) : [];
  const runner = options?.runner;
  const videoAbs = resolveValidatedFileInside(job.workDir, options?.artifactRel || 'project/out/final.mp4');
  if (!cmdWords.length || !runner || !videoAbs) {
    for (const idx of targetIndices) overrides.set(idx, unavailableProduct(rows[idx]!.instance!.product));
    return overrides;
  }

  const ffmpegBin = options?.ffmpegBin?.trim() || 'ffmpeg';
  const rawEnv = options?.env ?? process.env;
  const baseEnv = stripApiSecrets(rawEnv, { includePopostHome: true });
  for (const key of ['PATH', 'HOME', 'TMPDIR', 'TEMP', 'TMP', 'SystemRoot', 'USERPROFILE', 'PATHEXT'] as const) {
    if (baseEnv[key] === undefined && process.env[key] !== undefined) {
      baseEnv[key] = process.env[key];
    }
  }
  delete baseEnv.POPOST_GEN_CMD;
  delete baseEnv.POPOST_TTS_CMD;
  delete baseEnv.POPOST_ASR_CMD;
  delete baseEnv.POPOST_OCR_CMD;
  const ocrEnv: NodeJS.ProcessEnv = {
    ...baseEnv,
    POPOST_TOOL_THREADS: baseEnv.POPOST_TOOL_THREADS?.trim() || '2',
  };
  ocrEnv.OMP_NUM_THREADS ??= ocrEnv.POPOST_TOOL_THREADS;
  ocrEnv.OPENBLAS_NUM_THREADS ??= ocrEnv.POPOST_TOOL_THREADS;
  ocrEnv.MKL_NUM_THREADS ??= ocrEnv.POPOST_TOOL_THREADS;

  signal.throwIfAborted();
  const tmpDir = mkdtempSync(join(tmpdir(), 'popost-prod-ocr-'));
  try {
    const entries: Array<{ frame: number; file: string }> = [];
    const refFrameByPath = new Map<string, number>();
    const layerCropFrames = new Map<string, number[]>();
    let nextFrameId = 0;

    for (const [layerIdx, layer] of productLayers.entries()) {
      if (layer.refPaths.length === 0 || !layer.track) continue;
      for (const idx of targetIndices) {
        const selected = selectTopStableProductFrames(layer.track, pairs[idx]!, 2);
        if (selected.length === 0) continue;
        const cropIds: number[] = [];
        for (const [k, sample] of selected.entries()) {
          const cropPath = join(tmpDir, `crop-${idx}-${layerIdx}-${k}.png`);
          const cropRes = await runner(
            ffmpegBin,
            ['-y', '-loglevel', 'error', '-ss', sample.outTime.toFixed(4), '-i', videoAbs, '-frames:v', '1', '-vf', buildCropFilter(sample.box), cropPath],
            { cwd: tmpDir, env: baseEnv, signal: AbortSignal.any([signal, AbortSignal.timeout(CROP_TIMEOUT_MS)]) },
          ).catch((err) => {
            signal.throwIfAborted();
            return { code: 1, stdout: '', stderr: String(err) };
          });
          signal.throwIfAborted();
          if (cropRes.code === 0 && existsSync(cropPath) && statSync(cropPath).size > 0) {
            const id = nextFrameId++;
            entries.push({ frame: id, file: cropPath });
            cropIds.push(id);
          }
        }
        if (cropIds.length > 0) {
          layerCropFrames.set(`${idx}::${layer.id}`, cropIds);
          for (const refPath of layer.refPaths) {
            if (!refFrameByPath.has(refPath)) {
              const id = nextFrameId++;
              refFrameByPath.set(refPath, id);
              entries.push({ frame: id, file: refPath });
            }
          }
        }
      }
    }

    if (layerCropFrames.size === 0 || entries.length === 0) {
      for (const idx of targetIndices) overrides.set(idx, unavailableProduct(rows[idx]!.instance!.product));
      return overrides;
    }

    const listPath = join(tmpDir, 'list.json');
    const outPath = join(tmpDir, 'out.json');
    writeFileSync(listPath, JSON.stringify(entries), 'utf8');
    if (isWinCmdWrapper(cmdWords)) {
      try {
        assertSafeWinWrapperArgs([listPath, outPath, tmpDir]);
      } catch {
        signal.throwIfAborted();
        for (const idx of targetIndices) overrides.set(idx, unavailableProduct(rows[idx]!.instance!.product));
        return overrides;
      }
    }
    const ocrRes = await runner(
      cmdWords[0]!,
      [...cmdWords.slice(1), listPath, outPath],
      { cwd: tmpDir, env: ocrEnv, signal: AbortSignal.any([signal, AbortSignal.timeout(OCR_TIMEOUT_MS)]) },
    ).catch((err) => {
      signal.throwIfAborted();
      return { code: 1, stdout: '', stderr: String(err) };
    });
    signal.throwIfAborted();

    let rowsByFrame: Map<number, OcrLineRow[]> | null = null;
    if (ocrRes.code === 0 && existsSync(outPath)) {
      try {
        const parsed = JSON.parse(readFileSync(outPath, 'utf8')) as unknown;
        if (Array.isArray(parsed)) {
          rowsByFrame = new Map();
          for (const item of parsed as OcrFrameRow[]) {
            if (typeof item?.frame === 'number' && Number.isInteger(item.frame) && Array.isArray(item.lines)) {
              rowsByFrame.set(item.frame, item.lines as OcrLineRow[]);
            }
          }
        }
      } catch {
        rowsByFrame = null;
      }
    }

    if (!rowsByFrame) {
      for (const idx of targetIndices) overrides.set(idx, unavailableProduct(rows[idx]!.instance!.product));
      return overrides;
    }

    for (const idx of targetIndices) {
      const existing = rows[idx]!.instance!.product;
      const availableEvidences: Array<{ matchedRatio: number; missingKeywords: string[] }> = [];
      for (const layer of productLayers) {
        const cropIds = layerCropFrames.get(`${idx}::${layer.id}`);
        if (!cropIds || cropIds.length === 0) continue;
        const refIds = layer.refPaths.map((p) => refFrameByPath.get(p)).filter((id): id is number => id !== undefined);
        const readableRefIds = refIds.filter((id) => rowsByFrame!.has(id));
        const readableCropIds = cropIds.filter((id) => rowsByFrame!.has(id));
        if (readableRefIds.length === 0 || readableCropIds.length === 0) continue;
        const refLines = Array.from(new Set(readableRefIds.flatMap((id) => extractLines(rowsByFrame!, id, MIN_REF_OCR_CONFIDENCE))));
        const outLines = Array.from(new Set(readableCropIds.flatMap((id) => extractLines(rowsByFrame!, id, MIN_OUT_OCR_CONFIDENCE))));
        const ev = evaluateProductTextPreservation(refLines, outLines);
        if (ev.available) {
          availableEvidences.push({
            matchedRatio: Math.max(0, Math.min(1, ev.matchedRatio)),
            missingKeywords: ev.missingKeywords,
          });
        }
      }
      if (availableEvidences.length === 0) {
        overrides.set(idx, unavailableProduct(existing));
      } else {
        overrides.set(idx, {
          ...(existing ?? {}),
          available: true,
          matchedRatio: Math.min(...availableEvidences.map((e) => e.matchedRatio)),
          missingKeywords: Array.from(new Set(availableEvidences.flatMap((e) => e.missingKeywords))),
        });
      }
    }
    return overrides;
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}
