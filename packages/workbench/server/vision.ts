import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { MOTION_LABELS, type JobPlan, type JobRecord, type PlannedShot, type QualityReport, type VisualCheck } from '../shared/types.ts';
import { isActiveSecondaryShot, resolveShotMode } from './storyboard.ts';
import type { ResolvedToolPaths } from './config.ts';
import type { ChildRunner } from './pipeline.ts';
import { editIntent, type EditIntent } from './edit-intent.ts';
import { validInstance, validRegions } from './edit-review.ts';
import { effectiveSourceClipRel, resolveEditTargetAssets } from './source-edit.ts';
import { decodePlane } from '../shared/subject-mask.ts';

type Span = { from: number; to: number };
export type WindowPair = {
  reference: Span; other?: Span; useAnchor?: boolean; mixed?: boolean;
  exactStart?: boolean; exactEnd?: boolean; sourceEdit?: boolean;
  edit?: EditIntent;
  portrait?: boolean;
  track?: JobPlan['editTrack'] | null;
};
export const CUT_ROUNDING_SEC = .005001;
export type VisionReader = (windows: WindowPair[], anchor?: string) => Promise<unknown>;
type Direction = VisualCheck['direction'];

export const subjectAnchor = (job: JobRecord) =>
  job.anchorStrategy === 'source_edit'
    ? resolveEditTargetAssets(job)[0]
    : (job.assets?.find(a => a.role === 'anchor_image') ?? job.assets?.find(a => a.role === 'person_image'));

// Only rendering changes which layer owns the pixels in the final file.
export function layoutStamp(plan: JobRecord['plan']) {
  const layers = plan?.shots.flatMap(c => {
    if (c.kind === 'host_talk') return [[c.id, c.kind, c.timelineStartSec, c.timelineEndSec]];
    if (!isActiveSecondaryShot(c, plan.hasSplitScreen)) return [];
    return [[c.id, resolveShotMode(c), c.splitStartSec ?? plan.splitStartSec ?? 1.5, c.splitEndSec ?? plan.splitEndSec ?? 5.2]];
  });
  return createHash('sha256').update(JSON.stringify(layers ?? [])).digest('hex');
}

export function layoutChanged(job: JobRecord) {
  return !!job.result?.renderedLayout && job.result.renderedLayout !== layoutStamp(job.plan);
}

export const DEFAULT_SOURCE_CLIP_REL = 'inputs/ref-clip.mp4';
export const CLEAN_SOURCE_CLIP_REL = 'inputs/ref-clip-clean.mp4';
export type SourceClipRel = typeof DEFAULT_SOURCE_CLIP_REL | typeof CLEAN_SOURCE_CLIP_REL;
const ALLOWED_SOURCE_CLIP_RELS: ReadonlySet<string> = new Set([
  DEFAULT_SOURCE_CLIP_REL,
  CLEAN_SOURCE_CLIP_REL,
]);

export function resolveAllowedSourceClipRel(sourceClipRel: string): SourceClipRel {
  if (!ALLOWED_SOURCE_CLIP_RELS.has(sourceClipRel)) {
    throw new Error(`不允许的参考视频路径：${sourceClipRel}`);
  }
  return sourceClipRel as SourceClipRel;
}

// Prompt edits alone must not invalidate the evidence used to apply a correction.
export function visualStamp(job: JobRecord) {
  const anchor = subjectAnchor(job);
  const sourceClip = resolveAllowedSourceClipRel(effectiveSourceClipRel(job));
  const targetAssets = job.anchorStrategy === 'source_edit' ? resolveEditTargetAssets(job) : [];
  const stamp = (file: string) => {
    try {
      const s = statSync(join(job.workDir, file));
      return [s.size, s.mtimeMs, s.ctimeMs];
    } catch { return null; }
  };
  return createHash('sha256').update(JSON.stringify([
    [sourceClip, stamp(sourceClip)], anchor && [anchor.id, stamp(anchor.relPath)],
    layoutStamp(job.plan),
    ...(job.anchorStrategy === 'source_edit'
      ? [
          'edit-regions-v3',
          job.editTarget ?? 'auto',
          editIntent(job),
          ...(targetAssets.length > 1 ? [targetAssets.map((a) => [a.id, stamp(a.relPath)])] : []),
          ...(job.recipe?.layers.length
            ? [job.recipe.layers.map((l) => [l.id, l.kind, l.refAssetIds])]
            : []),
          ...(job.plan?.layerTracks ? [job.plan.layerTracks] : []),
        ]
      : []),
    ...(job.plan?.portraitEdit ? ['portrait-v1'] : []),
    ...(job.editBox ? ['identity-v5', job.editBox, job.plan?.editTrack] : []),
  ])).digest('hex');
}

export const LAYOUT_CHANGED = '分镜布局与当前成片不一致，请恢复原布局或重新渲染后再质检。';

export function expireVisual(report: QualityReport, reason = '视觉参考已变更，请重新质检后再确认。'): QualityReport {
  const { policyVersion, basis, checkedAt, source, fileStamp } = report;
  return { policyVersion, basis, checkedAt, source, fileStamp, status: 'needs_review', issues: [],
    reasons: [reason] };
}
type Cue = { direction: Direction; action?: string; subjectLabel?: string };
export type Evidence = Cue & Pick<VisualCheck, 'otherDirection' | 'otherAction' | 'subject' | 'semantic' |
  'reversed' | 'continuity' | 'temporal' | 'pairedFloor' | 'editMatch' | 'editTarget' | 'regions' | 'instance'>
  & { phase: number; occluded?: boolean; atSec?: number; outputAtSec?: number; pairedAtSec?: number; pairedOutputAtSec?: number;
    /** null means supplied but unusable. Keep raw evidence, including hard failures. */
    scopedScene?: VisualCheck['scopedScene'] | null };

// The adapter receives local times, never captions, topic, prompt text or credentials.
export function localVision(
  tools: ResolvedToolPaths,
  cwd: string,
  runner: ChildRunner,
  signal: AbortSignal,
  reviewMain = false,
  sourceClipRel?: string,
): VisionReader | null {
  const sourceClip = sourceClipRel === undefined ? undefined : resolveAllowedSourceClipRel(sourceClipRel);
  const config = tools.vision;
  if (!config) return null;
  return async (windows, anchor) => {
    const script = join(tools.repoRoot, 'packages/workbench/tools/vision.py');
    const { PATH, HOME, SystemRoot, USERPROFILE, TMPDIR, TEMP, HF_HOME, HF_HUB_CACHE } = process.env;
    const track = windows.find(w => w.track)?.track;
    const request = {
      ...(reviewMain && { reviewMain }),
      ...(sourceClip !== undefined && { sourceClip }),
      windows: windows.map(({ track: _, ...window }) => window),
      anchor,
      track,
    };
    const payload = JSON.stringify(request);
    const pipe = !!track?.segmentation || Buffer.byteLength(payload) > 24000;
    const result = await runner(config.python, ['-I', script, pipe ? '-' : payload], {
      ...(pipe && { stdinText: payload }),
      cwd, signal: AbortSignal.any([signal, AbortSignal.timeout(180_000)]),
      env: { PATH, HOME, SystemRoot, USERPROFILE, TMPDIR, TEMP, HF_HOME, HF_HUB_CACHE,
        HF_HUB_OFFLINE: '1', HF_HUB_DISABLE_TELEMETRY: '1', POPOST_VISION_MODEL: config.model },
    });
    signal.throwIfAborted();
    return result.code === 0 ? JSON.parse(result.stdout) : null;
  };
}

function isDirection(value: unknown): value is Direction {
  return typeof value === 'string' && Object.hasOwn(MOTION_LABELS, value);
}
function similarity(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
}
function label(value: unknown) {
  return typeof value === 'string' && /^[\u4e00-\u9fff]{1,16}$/u.test(value) ? value : undefined;
}
function cue(row: Record<string, unknown>): Cue | undefined {
  if (!isDirection(row.direction)) return;
  return { direction: row.direction, action: label(row.action), subjectLabel: label(row.subjectLabel) };
}
function sceneScores(value: unknown, phase: number) {
  if (!value || typeof value !== 'object') return null;
  const { samples, expected, background, coverage, outside, error } = value as Record<string, unknown>;
  // The five regular phases plus any outlier found by the trajectory check.
  if (samples !== 6 && !(samples === 5 && [.08, .29, .5, .71, .92].includes(phase))) return null;
  if (!similarity(expected) || !similarity(background) || !similarity(coverage) || !similarity(outside) ||
      typeof error !== 'number' || !Number.isFinite(error) || error < 0 || error > 255) return null;
  return { samples, expected, background, coverage, outside, error } as const;
}

function evidence(row: Record<string, unknown>, window: WindowPair, anchor?: string): Evidence | undefined {
  const reference = cue(row);
  const within = (t: unknown, span?: Span): t is number => !!span && typeof t === 'number' && Number.isFinite(t) &&
    t >= 0 && t >= span.from - (window.exactStart ? 1e-6 : CUT_ROUNDING_SEC) &&
    t < span.to + (window.exactEnd ? 0 : CUT_ROUNDING_SEC);
  let times;
  if (row.atSec !== undefined || row.outputAtSec !== undefined) {
    if (!within(row.atSec, window.reference) || !within(row.outputAtSec, window.other)) return;
    times = { atSec: row.atSec, outputAtSec: row.outputAtSec };
  }
  let pairedTimes;
  if (row.pairedAtSec !== undefined || row.pairedOutputAtSec !== undefined) {
    if (!within(row.pairedAtSec, window.reference) || !within(row.pairedOutputAtSec, window.other)) return;
    pairedTimes = { pairedAtSec: row.pairedAtSec, pairedOutputAtSec: row.pairedOutputAtSec };
  }
  if (!reference || !isDirection(row.otherDirection) || !similarity(row.subject) || !similarity(row.semantic) ||
      !similarity(row.phase) || row.phase >= 1 || typeof row.reversed !== 'boolean' ||
      (row.temporal !== undefined && row.temporal !== 'aligned' && row.temporal !== 'frozen' && row.temporal !== 'mirrored') ||
      (row.pairedFloor !== undefined && (!similarity(row.pairedFloor) || row.pairedFloor < Math.max(row.subject, row.semantic))) ||
      (row.continuity !== undefined && !similarity(row.continuity))) return;
  let editMatch;
  if (window.sourceEdit) {
    const pair = row.editMatch;
    if (!pair || typeof pair !== 'object' || !('before' in pair) || !('after' in pair) ||
        !similarity(pair.before) || !similarity(pair.after) || pair.after < row.subject) return;
    editMatch = { before: pair.before, after: pair.after };
  }
  const boxed = window.track !== undefined;
  if (boxed && (!window.track || !validInstance(row.instance))) return;
  const instance = boxed && validInstance(row.instance) ? row.instance : undefined;
  if (window.track?.segmentation !== instance?.segmentation) return;
  if (!!window.portrait !== !!instance?.portrait ||
      (window.portrait && (window.edit?.target !== 'person' || window.track?.label !== 0))) return;
  const firstConflict = instance?.portrait?.firstConflictSec;
  if (firstConflict !== undefined && !within(firstConflict, window.other)) return;
  let scopedScene: Evidence['scopedScene'] = row.scopedScene === undefined ? undefined : null;
  if (window.track?.segmentation) {
    // Match the decoder's half-open CFR window after CLI cut rounding.
    const fps = window.track.fps;
    const boundary = (t: number, exact?: boolean) => {
      const snapped = fps && !exact ? Math.round(t * fps) / fps : t;
      return Math.abs(t - snapped) <= .005001 ? snapped : t;
    };
    const start = boundary(window.reference.from, window.exactStart);
    const end = boundary(window.reference.to, window.exactEnd);
    const local = instance?.localProtection;
    if (local && ((!row.reversed && row.temporal !== 'aligned') || !window.edit?.protect || !window.other ||
        local.at < start-1e-6 || local.at >= end-1e-6 ||
        Math.abs(start - boundary(window.other.from, window.exactStart)) > 1e-6 ||
        Math.abs(end - boundary(window.other.to, window.exactEnd)) > 1e-6)) return;
    const points = window.track.points.filter(p =>
      p.t >= start - 1e-6 && p.t < end - 1e-6);
    const sourceConflict = instance?.portrait?.firstConflictRefSec;
    if (sourceConflict !== undefined) {
      if (firstConflict === undefined || !window.other || end <= start ||
          !within(sourceConflict, window.reference) ||
          !points.some(p => p.box && Math.abs(p.t - sourceConflict) <= 1e-5)) return;
      // Enforce the same temporal tolerance as inspect_track after decoding
      // the requested target on the output's own frame grid.
      const left = boundary(window.other.from, window.exactStart);
      const right = boundary(window.other.to, window.exactEnd);
      const expected = left + (sourceConflict - start) * (right - left) / (end - start);
      if (Math.abs(firstConflict - expected) > .025001) return;
    }
    if (local && local.checked === local.cleared) {
      if (!fps || !local.proofs) return;
      for (const { at, cells } of local.proofs) {
        const left = points.findLastIndex(p => p.t <= at-1/fps+1e-6);
        const right = points.findIndex(p => p.t >= at+1/fps-1e-6);
        if (left < 0 || right <= left || at-1/fps < start-1e-6 || at+1/fps >= end-1e-6) return;
        for (let i = left; i <= right; i++) {
          const p = points[i]!;
          const plane = decodePlane(p.protected);
          if (!p.box || !plane || p.cut || p.recovered || p.reidentified !== undefined ||
              (i > left && p.t - points[i-1]!.t > .26) || !cells.every(cell => plane[cell])) return;
        }
      }
    }
    if (instance?.total !== points.length || instance.tracked > points.filter(p => p.box).length ||
        instance.reidentified !== points.filter(p => p.reidentified !== undefined).length ||
        (instance.recovered ?? 0) !== points.filter(p => p.recovered).length ||
        (instance.recovered !== undefined && instance.targetFound && instance.samples && !instance.identity) ||
        (instance.attributed ?? 0) > points.reduce((n,p) => n + (p.parts?.length ?? 0), 0)) return;
    if (row.scopedScene !== undefined && anchor && window.useAnchor && window.sourceEdit && !window.mixed &&
        window.edit?.protect && window.edit.target === (window.track.label === 0 ? 'person' : 'object') &&
        window.track.segmentation === 'sam2' && points.every(p => p.box && p.mask && !p.cut) &&
        instance.others === Math.max(...points.map(p => p.others.length)) &&
        window.other && Math.abs(start - boundary(window.other.from, window.exactStart)) <= 1e-6 &&
        Math.abs(end - boundary(window.other.to, window.exactEnd)) <= 1e-6 &&
        times && Math.abs(times.atSec - times.outputAtSec) <= 1e-5 &&
        pairedTimes && Math.abs(pairedTimes.pairedAtSec - pairedTimes.pairedOutputAtSec) <= 1e-5) {
      scopedScene = sceneScores(row.scopedScene, row.phase);
    }
  }
  const occluded = !!window.edit && row.regions === 'occluded';
  const regions = window.edit && !boxed && !occluded && row.regions != null ? row.regions : undefined;
  if (regions !== undefined && !validRegions(regions)) return;
  const tracked = window.edit?.target !== 'unknown' && regions;
  const editTarget = window.edit?.target;
  return { ...reference, ...times, ...pairedTimes, editMatch, editTarget, regions, occluded, instance, scopedScene,
    direction: tracked && reference.direction === 'unknown' ? tracked.direction : reference.direction,
    otherDirection: tracked && row.otherDirection === 'unknown' ? tracked.otherDirection : row.otherDirection,
    otherAction: label(row.otherAction),
    temporal: row.temporal, pairedFloor: row.pairedFloor,
    subject: row.subject, semantic: row.semantic, phase: row.phase, reversed: row.reversed, continuity: row.continuity };
}

async function readVisual<T>(reader: VisionReader, windows: WindowPair[], signal: AbortSignal,
  parse: (row: Record<string, unknown>, window: WindowPair) => T | undefined, anchor?: string) {
  signal.throwIfAborted();
  try {
    const rows = await reader(windows, anchor);
    signal.throwIfAborted();
    if (!Array.isArray(rows) || rows.length !== windows.length) return;
    return windows.map((window, i) => rows[i]?.index === i ? parse(rows[i], window) : undefined);
  } catch {
    signal.throwIfAborted();
    return;
  }
}
export const readEvidence = (reader: VisionReader, windows: WindowPair[], signal: AbortSignal, anchor?: string) =>
  readVisual(reader, windows, signal, (row, window) => evidence(row, window, anchor), anchor);

// Intersect with the same enabled layers and defaults used by composeMasterClip.
// A composite view has no single safe target for a paid redo.
export function visibleParts(plan: JobPlan | null, host: PlannedShot | undefined, from: number, to: number) {
  const layers = plan?.shots.filter(s => isActiveSecondaryShot(s, plan.hasSplitScreen)).map(clip => ({
    clip, start: Math.max(from, clip.splitStartSec ?? plan.splitStartSec ?? 1.5),
    end: Math.min(to, clip.splitEndSec ?? plan.splitEndSec ?? 5.2),
  })).filter(s => s.end - s.start > CUT_ROUNDING_SEC) ?? [];
  const edges = [...new Set([from, to, ...layers.flatMap(s => [s.start, s.end])])].sort((a, b) => a - b);
  return edges.slice(1).map((end, i) => {
    const start = edges[i]!;
    const active = layers.filter(s => s.start < end && s.end > start);
    const mixed = active.length > 1 || (active.length === 1 && resolveShotMode(active[0]!.clip) !== 'cutaway');
    return { start, end, mixed, clip: mixed ? undefined : active[0]?.clip ?? host };
  }).filter(part => part.end - part.start > CUT_ROUNDING_SEC);
}

// Add these during analysis only, before editing and cost confirmation. An old
// plan or a paid retry keeps its original prompt and generation fingerprint.
export async function stageSubjects(plan: JobPlan, reader: VisionReader, anchored: boolean, signal: AbortSignal) {
  const clips = plan.shots.filter(c => c.kind === 'host_talk');
  if (!clips.length) return false;
  const parts = clips.flatMap(c => visibleParts(plan, c, c.timelineStartSec ?? 0,
    c.timelineEndSec ?? plan.referenceDurationSec)).filter(p => p.clip);
  if (!parts.length) return false;
  const windows = parts.map(p => ({ reference: { from: p.start, to: p.end } }));
  const rows = await readVisual(reader, windows, signal, cue);
  if (!rows) return false;
  for (const [i, part] of parts.entries()) {
    const c = part.clip!;
    const row = rows[i];
    if (!row) continue;
    const subject = anchored && c.kind === 'host_talk' ? '以指定人物图为准，保持发型、服装和配饰一致'
      : `保留原镜${row.subjectLabel ?? '主体'}的构图与角色关系，同一主体跨镜保持外观一致`;
    const motion = row.direction !== 'unknown' && row.direction !== 'still'
      ? `主体按观众视角${MOTION_LABELS[row.direction]}运动，不要镜像反转` : '';
    const intent = row.action ? `按新主题还原原镜的${row.action}动作与结果` : '';
    const origin = c.kind === 'host_talk' ? c.timelineStartSec ?? 0 : c.splitStartSec ?? plan.splitStartSec ?? 1.5;
    const timing = parts.some(p => p !== part && p.clip === c)
      ? `本段 ${(part.start - origin).toFixed(2)}–${(part.end - origin).toFixed(2)} 秒，` : '';
    const suffix = timing + [subject, motion, intent].filter(Boolean).join('。') + '。';
    if (c.prompt.length + suffix.length <= 2000 && !c.prompt.endsWith(suffix)) c.prompt += suffix;
  }
  return rows.every(Boolean);
}
