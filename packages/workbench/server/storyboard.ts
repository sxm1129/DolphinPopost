import { MAX_PLANNED_CLIPS, type JobPlan, type PlannedShot, type ScriptBeat, type ShotCompositionMode } from '../shared/types.ts';

export const MAX_SINGLE_CLIP_SEC = 15;
export const MAX_TOTAL_DURATION_SEC = 60;
export const MAX_HOST_SEGMENTS = 6;
export const MAX_BROLL_CLIPS = 5;
export const MAX_GEN_CONCURRENCY = 2;

export interface HostSegmentSpec {
  segmentIndex: number;
  startSec: number;
  endSec: number;
  seconds: number;
  beatStartIndex?: number;
  beatEndIndex?: number;
  beats: ScriptBeat[];
}

export interface SecondaryWindowSpec {
  startSec: number;
  endSec: number;
  mode: ShotCompositionMode;
  aspect?: string;
  prompt?: string;
}

export interface BuildPlanShotsInput {
  spanSec: number;
  targetAspect: string;
  orientationDesc: string;
  beats: readonly ScriptBeat[];
  hasSplitScreen: boolean;
  splitStartSec?: number;
  splitEndSec?: number;
  brollPrompt: string;
  brollAspect?: string;
  extraWindows?: readonly SecondaryWindowSpec[];
}

function round2(n: number): number {
  return Number(n.toFixed(2));
}

function clampShotSeconds(rawSec: number): number {
  return Math.max(4, Math.min(MAX_SINGLE_CLIP_SEC, Math.ceil(rawSec)));
}

function sanitizeShotStem(shotId: string): string {
  return shotId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40);
}

const RESERVED_SECONDARY_STEMS = new Set(['host-talk', 'host-talk-composite', 'voice']);
const RESERVED_HOST_SEG_RE = /^host-seg-\d+$/i;

function isContiguousBeatIndices(beats: readonly ScriptBeat[]): boolean {
  if (beats.length === 0) return false;
  for (let i = 1; i < beats.length; i++) {
    if (beats[i]!.index !== beats[i - 1]!.index + 1) return false;
  }
  return true;
}

function hasDisjointBeatIndexRanges(segments: readonly { beats: ScriptBeat[] }[]): boolean {
  const ranges: Array<[number, number]> = [];
  for (const seg of segments) {
    if (seg.beats.length === 0) continue;
    const minIdx = Math.min(...seg.beats.map((b) => b.index));
    const maxIdx = Math.max(...seg.beats.map((b) => b.index));
    if (!isContiguousBeatIndices([...seg.beats].sort((a, b) => a.index - b.index))) return false;
    ranges.push([minIdx, maxIdx]);
  }
  ranges.sort((a, b) => a[0] - b[0]);
  for (let i = 1; i < ranges.length; i++) {
    if (ranges[i]![0] <= ranges[i - 1]![1]) return false;
  }
  return true;
}

function normalizeEvenSegments(totalDurationSec: number, beats: readonly ScriptBeat[]): HostSegmentSpec[] {
  const safeTotal = Math.max(4, Math.min(MAX_TOTAL_DURATION_SEC, totalDurationSec));
  const segCount = Math.min(MAX_HOST_SEGMENTS, Math.max(2, Math.ceil(safeTotal / MAX_SINGLE_CLIP_SEC)));
  const segSpan = safeTotal / segCount;
  const rawDurations: number[] = [];
  const rawRanges: Array<{ startSec: number; endSec: number }> = [];

  for (let i = 0; i < segCount; i++) {
    const startSec = round2(i * segSpan);
    const endSec = i === segCount - 1 ? round2(safeTotal) : round2((i + 1) * segSpan);
    rawRanges.push({ startSec, endSec });
    rawDurations.push(clampShotSeconds(endSec - startSec));
  }

  // Keep sum of integer clip seconds <= MAX_TOTAL_DURATION_SEC when rounding pushes it slightly above.
  let sum = rawDurations.reduce((a, b) => a + b, 0);
  for (let i = rawDurations.length - 1; i >= 0 && sum > MAX_TOTAL_DURATION_SEC; i--) {
    const reducible = rawDurations[i]! - Math.max(4, Math.floor(rawRanges[i]!.endSec - rawRanges[i]!.startSec));
    if (reducible > 0) {
      const cut = Math.min(reducible, sum - MAX_TOTAL_DURATION_SEC);
      rawDurations[i] = rawDurations[i]! - cut;
      sum -= cut;
    }
  }

  const assignedBeats: ScriptBeat[][] = Array.from({ length: segCount }, () => []);
  for (const beat of beats) {
    const mid = (beat.startSec + beat.endSec) / 2;
    let targetIdx = segCount - 1;
    for (let i = 0; i < segCount; i++) {
      if (mid < rawRanges[i]!.endSec || i === segCount - 1) {
        targetIdx = i;
        break;
      }
    }
    assignedBeats[targetIdx]!.push(beat);
  }

  const segRecords = rawRanges.map((range, i) => ({
    segmentIndex: i,
    startSec: range.startSec,
    endSec: range.endSec,
    seconds: rawDurations[i]!,
    beats: assignedBeats[i]!,
  }));
  const attachBeatIdx = hasDisjointBeatIndexRanges(segRecords);
  return segRecords.map((seg) => ({
    ...seg,
    ...(attachBeatIdx && seg.beats.length > 0
      ? {
          beatStartIndex: Math.min(...seg.beats.map((b) => b.index)),
          beatEndIndex: Math.max(...seg.beats.map((b) => b.index)),
        }
      : {}),
  }));
}

/**
 * Splits a clip duration up to MAX_TOTAL_DURATION_SEC into <=15s host_talk segments.
 * Durations <= MAX_SINGLE_CLIP_SEC always stay a single legacy segment.
 */
export function partitionBeatsIntoSegments(
  beats: readonly ScriptBeat[],
  totalDurationSec: number,
): HostSegmentSpec[] {
  const safeTotal = Math.max(0, totalDurationSec);
  if (safeTotal <= MAX_SINGLE_CLIP_SEC) {
    const singleBeats = [...beats];
    return [
      {
        segmentIndex: 0,
        startSec: 0,
        endSec: round2(Math.max(safeTotal, 0)),
        seconds: clampShotSeconds(Math.max(3, safeTotal)),
        ...(singleBeats.length > 0
          ? {
              beatStartIndex: singleBeats[0]!.index,
              beatEndIndex: singleBeats[singleBeats.length - 1]!.index,
            }
          : {}),
        beats: singleBeats,
      },
    ];
  }

  const boundedTotal = Math.min(MAX_TOTAL_DURATION_SEC, safeTotal);
  const sortedBeats = [...beats].sort((a, b) => a.startSec - b.startSec || a.index - b.index);
  if (sortedBeats.length < 2) {
    return normalizeEvenSegments(boundedTotal, sortedBeats);
  }

  // Greedy beat-boundary packing: never cut mid-beat when beats fit inside 15s buckets.
  const buckets: ScriptBeat[][] = [];
  let current: ScriptBeat[] = [];
  let bucketStart = 0;

  for (let i = 0; i < sortedBeats.length; i++) {
    const beat = sortedBeats[i]!;
    const beatEnd = Math.min(boundedTotal, Math.max(beat.endSec, beat.startSec));
    if (current.length === 0) {
      current.push(beat);
      continue;
    }
    const candidateSpan = beatEnd - bucketStart;
    const isLastBeat = i === sortedBeats.length - 1;
    const spanToTimelineEnd = isLastBeat ? boundedTotal - bucketStart : candidateSpan;
    if (candidateSpan <= MAX_SINGLE_CLIP_SEC && spanToTimelineEnd <= MAX_SINGLE_CLIP_SEC) {
      current.push(beat);
      continue;
    }
    const splitPoint = Math.max(current[current.length - 1]!.endSec, (current[current.length - 1]!.endSec + beat.startSec) / 2);
    buckets.push(current);
    bucketStart = Math.max(bucketStart, Math.min(boundedTotal, splitPoint));
    current = [beat];
  }
  if (current.length > 0) {
    buckets.push(current);
  }

  if (buckets.length < 2 || buckets.length > MAX_HOST_SEGMENTS) {
    return normalizeEvenSegments(boundedTotal, sortedBeats);
  }

  const segments: HostSegmentSpec[] = [];
  let cursor = 0;
  for (let i = 0; i < buckets.length; i++) {
    const segBeats = buckets[i]!;
    const isLast = i === buckets.length - 1;
    const nextFirstStart = !isLast ? buckets[i + 1]![0]!.startSec : boundedTotal;
    const lastEnd = segBeats[segBeats.length - 1]!.endSec;
    const endSec = isLast
      ? round2(boundedTotal)
      : round2(Math.max(lastEnd, Math.min(boundedTotal, (lastEnd + nextFirstStart) / 2)));
    const span = endSec - cursor;
    if (span <= 0 || span > MAX_SINGLE_CLIP_SEC + 0.01) {
      return normalizeEvenSegments(boundedTotal, sortedBeats);
    }
    segments.push({
      segmentIndex: i,
      startSec: round2(cursor),
      endSec,
      seconds: clampShotSeconds(span),
      beats: segBeats,
    });
    cursor = endSec;
  }

  const attachBeatIdx = hasDisjointBeatIndexRanges(segments);
  if (attachBeatIdx) {
    for (const seg of segments) {
      if (seg.beats.length > 0) {
        seg.beatStartIndex = Math.min(...seg.beats.map((b) => b.index));
        seg.beatEndIndex = Math.max(...seg.beats.map((b) => b.index));
      }
    }
  }

  let totalSecs = segments.reduce((acc, s) => acc + s.seconds, 0);
  for (let i = segments.length - 1; i >= 0 && totalSecs > MAX_TOTAL_DURATION_SEC; i--) {
    const rawFloor = Math.max(4, Math.floor(segments[i]!.endSec - segments[i]!.startSec));
    const reducible = segments[i]!.seconds - rawFloor;
    if (reducible > 0) {
      const cut = Math.min(reducible, totalSecs - MAX_TOTAL_DURATION_SEC);
      segments[i]!.seconds -= cut;
      totalSecs -= cut;
    }
  }
  if (totalSecs > MAX_TOTAL_DURATION_SEC) {
    return normalizeEvenSegments(boundedTotal, sortedBeats);
  }

  return segments;
}

export function isHostShot(shot: PlannedShot): boolean {
  return shot.kind === 'host_talk';
}

export function isSecondaryShot(shot: PlannedShot): boolean {
  return shot.kind === 'broll' || shot.kind === 'split_screen';
}

export function resolveShotMode(shot: PlannedShot): ShotCompositionMode {
  if (shot.mode === 'overlay' || shot.mode === 'split_screen' || shot.mode === 'cutaway') {
    return shot.mode;
  }
  // Legacy broll shots without an explicit mode historically rendered as split-screen.
  return 'split_screen';
}

export function getSecondaryClipDuration(startSec: number, endSec: number): number {
  return Math.max(4, Math.min(MAX_SINGLE_CLIP_SEC, Math.ceil(Math.max(0.5, endSec - startSec)) + 1));
}

export function buildPlanShots(input: BuildPlanShotsInput): PlannedShot[] {
  const segments = partitionBeatsIntoSegments(input.beats, input.spanSec);
  const shots: PlannedShot[] = [];

  if (segments.length === 1) {
    shots.push({
      id: 'host-talk',
      kind: 'host_talk',
      seconds: segments[0]!.seconds,
      aspect: input.targetAspect,
      prompt: `室内温暖书房灯光下，人物保持与首帧一致的外貌与服装，${input.orientationDesc}中近景构图，面对镜头自然亲切地做手势口播，声音清晰自然，无字幕无水印。`,
    });
  } else {
    for (const seg of segments) {
      const segNum = String(seg.segmentIndex + 1).padStart(2, '0');
      shots.push({
        id: `host-seg-${segNum}`,
        kind: 'host_talk',
        seconds: seg.seconds,
        aspect: input.targetAspect,
        prompt: `室内温暖书房灯光下，人物保持与首帧一致的外貌与服装，${input.orientationDesc}中近景构图，第 ${seg.segmentIndex + 1}/${segments.length} 段连贯出镜口播，动作自然流畅，无字幕无水印。`,
        segmentIndex: seg.segmentIndex,
        timelineStartSec: seg.startSec,
        timelineEndSec: seg.endSec,
        ...(seg.beatStartIndex !== undefined ? { beatStartIndex: seg.beatStartIndex } : {}),
        ...(seg.beatEndIndex !== undefined ? { beatEndIndex: seg.beatEndIndex } : {}),
      });
    }
  }

  const boundedTotal = Math.max(4, Math.min(MAX_TOTAL_DURATION_SEC, input.spanSec));
  if (input.extraWindows && input.extraWindows.length > 0) {
    const sorted = [...input.extraWindows]
      .filter((w) => Number.isFinite(w.startSec) && Number.isFinite(w.endSec) && w.endSec > w.startSec)
      .sort((a, b) => a.startSec - b.startSec);
    let lastEnd = 0;
    let added = 0;
    for (const w of sorted) {
      if (added >= MAX_BROLL_CLIPS) break;
      const startSec = round2(Math.max(lastEnd, Math.max(0, w.startSec)));
      const endSec = round2(Math.min(boundedTotal, w.endSec));
      if (endSec - startSec < 0.5) continue;
      added += 1;
      const idxLabel = String(added).padStart(2, '0');
      const isSplit = w.mode === 'split_screen';
      const kind: PlannedShot['kind'] = isSplit ? 'split_screen' : 'broll';
      const prefix = w.mode === 'cutaway' ? 'cutaway' : isSplit ? 'split' : 'broll';
      shots.push({
        id: sorted.length === 1 && !isSplit && w.mode !== 'cutaway' ? 'broll' : `${prefix}-${idxLabel}`,
        kind,
        mode: w.mode,
        seconds: getSecondaryClipDuration(startSec, endSec),
        aspect: w.aspect || input.brollAspect || input.targetAspect,
        prompt: w.prompt || input.brollPrompt,
        splitStartSec: startSec,
        splitEndSec: endSec,
      });
      lastEnd = endSec;
    }
  } else if (input.hasSplitScreen) {
    const rawStart = input.splitStartSec ?? 1.5;
    const splitStart = round2(Math.max(0, Math.min(boundedTotal - 0.5, rawStart)));
    const maxSplitEnd = Math.min(boundedTotal, splitStart + MAX_SINGLE_CLIP_SEC);
    const rawEnd = input.splitEndSec ?? Math.min(maxSplitEnd, Math.max(splitStart + 1, 5.2));
    const splitEnd = round2(Math.min(maxSplitEnd, Math.max(splitStart + 0.5, rawEnd)));
    shots.push({
      id: 'broll',
      kind: 'broll',
      seconds: Math.max(4, Math.min(8, Math.ceil(splitEnd - splitStart) + 1)),
      aspect: input.brollAspect || input.targetAspect,
      prompt: input.brollPrompt,
      splitStartSec: splitStart,
      splitEndSec: splitEnd,
    });
  }

  return shots;
}

export function resolveSegmentBeats(beats: readonly ScriptBeat[], shot: PlannedShot, totalHostCount: number): ScriptBeat[] {
  if (totalHostCount <= 1) return [...beats];
  if (
    typeof shot.beatStartIndex === 'number' &&
    typeof shot.beatEndIndex === 'number' &&
    shot.beatEndIndex >= shot.beatStartIndex
  ) {
    return beats.filter((b) => b.index >= shot.beatStartIndex! && b.index <= shot.beatEndIndex!);
  }
  if (
    typeof shot.timelineStartSec === 'number' &&
    typeof shot.timelineEndSec === 'number' &&
    shot.timelineEndSec > shot.timelineStartSec
  ) {
    const isLast = typeof shot.segmentIndex === 'number' && shot.segmentIndex >= totalHostCount - 1;
    return beats.filter((b) => {
      const mid = (b.startSec + b.endSec) / 2;
      return mid >= shot.timelineStartSec! && (isLast ? mid <= shot.timelineEndSec! : mid < shot.timelineEndSec!);
    });
  }
  return [];
}

export function isActiveSecondaryShot(
  shot: PlannedShot,
  hasSplitScreen: boolean | undefined,
): boolean {
  if (!isSecondaryShot(shot)) return false;
  return Boolean(hasSplitScreen) || shot.kind === 'split_screen' || shot.mode !== undefined;
}

export function validateStoryboardConstraints(
  plan: Pick<JobPlan, 'shots' | 'referenceDurationSec' | 'splitStartSec' | 'splitEndSec' | 'referenceShots'> & {
    hasSplitScreen?: boolean;
  },
  options?: { hybridSourceEdit?: boolean },
): { ok: true; totalHostDurationSec: number } | { ok: false; error: string } {
  const hostShots = plan.shots.filter(isHostShot);
  const secondaryShots = plan.shots.filter((s) => isActiveSecondaryShot(s, plan.hasSplitScreen));

  if (hostShots.length === 0) {
    return { ok: false, error: '计划中缺少主视频分镜 (host_talk)' };
  }
  if (plan.shots.length > MAX_PLANNED_CLIPS) {
    return { ok: false, error: `生成素材超过上限 (${MAX_PLANNED_CLIPS})` };
  }
  if (!plan.referenceShots && hostShots.length > MAX_HOST_SEGMENTS) {
    return { ok: false, error: `主口播分段数量 (${hostShots.length}) 超过上限 (${MAX_HOST_SEGMENTS})` };
  }
  if (secondaryShots.length > MAX_BROLL_CLIPS) {
    return { ok: false, error: `B-roll / 分屏 / 切镜数量 (${secondaryShots.length}) 超过上限 (${MAX_BROLL_CLIPS})` };
  }

  // Enforce unique raw IDs, sanitized stem uniqueness, and reserved stem protection across all shots.
  const seenIds = new Set<string>();
  const seenSecondaryStems = new Set<string>();
  for (const s of plan.shots) {
    if (seenIds.has(s.id)) {
      return { ok: false, error: `分镜 ID 重复 (${s.id})，每个分镜必须有唯一 ID` };
    }
    seenIds.add(s.id);
    if (isSecondaryShot(s)) {
      const stem = sanitizeShotStem(s.id);
      if (RESERVED_SECONDARY_STEMS.has(stem.toLowerCase()) || RESERVED_HOST_SEG_RE.test(stem)) {
        return { ok: false, error: `副轨分镜 ID (${s.id}) 与系统保留文件名冲突` };
      }
      if (!stem) {
        return { ok: false, error: `副轨分镜 ID (${s.id}) 须至少包含一个字母、数字、下划线或连字符` };
      }
      if (seenSecondaryStems.has(stem.toLowerCase())) {
        return { ok: false, error: `副轨分镜 ID (${s.id}) 归一化后与其他分镜文件名冲突` };
      }
      seenSecondaryStems.add(stem.toLowerCase());
    }
  }

  let totalHostDurationSec = 0;
  let totalHostTimelineSpan = 0;
  let hasTimelineSpan = false;
  for (const s of hostShots) {
    const maxHostSec = options?.hybridSourceEdit && s.id === 'source-edit' ? MAX_TOTAL_DURATION_SEC : MAX_SINGLE_CLIP_SEC;
    if (!Number.isFinite(s.seconds) || s.seconds <= 0 || s.seconds > maxHostSec) {
      return {
        ok: false,
        error: `主视频分镜 ${s.id} 时长 ${s.seconds}s 超过单段生成上限 (${maxHostSec}s)`,
      };
    }
    if (s.timelineStartSec !== undefined || s.timelineEndSec !== undefined) {
      if (
        typeof s.timelineStartSec !== 'number' ||
        typeof s.timelineEndSec !== 'number' ||
        !Number.isFinite(s.timelineStartSec) ||
        !Number.isFinite(s.timelineEndSec) ||
        s.timelineStartSec < 0 ||
        s.timelineEndSec > MAX_TOTAL_DURATION_SEC ||
        s.timelineEndSec <= s.timelineStartSec
      ) {
        return {
          ok: false,
          error: `主视频分镜 ${s.id} 时间轴区间非法，须在 0-${MAX_TOTAL_DURATION_SEC}s 内且结束大于开始`,
        };
      }
      const span = s.timelineEndSec - s.timelineStartSec;
      if (span > maxHostSec + 0.5) {
        return {
          ok: false,
          error: `主视频分镜 ${s.id} 时间轴跨度 ${span.toFixed(1)}s 超过单段上限 (${maxHostSec}s)`,
        };
      }
      totalHostTimelineSpan += span;
      hasTimelineSpan = true;
    } else {
      totalHostTimelineSpan += s.seconds;
    }
    if (
      typeof s.beatStartIndex === 'number' &&
      typeof s.beatEndIndex === 'number' &&
      s.beatEndIndex < s.beatStartIndex
    ) {
      return { ok: false, error: `主视频分镜 ${s.id} beatEndIndex 必须 >= beatStartIndex` };
    }
    totalHostDurationSec += s.seconds;
  }

  if (
    Number.isFinite(plan.referenceDurationSec) &&
    plan.referenceDurationSec > MAX_TOTAL_DURATION_SEC
  ) {
    return {
      ok: false,
      error: `当前片段总时长 ${plan.referenceDurationSec.toFixed(1)}s 超过上限 (${MAX_TOTAL_DURATION_SEC}s)`,
    };
  }
  // Short reference shots incur a provider minimum. The mapped clock, not the sum of purchases, bounds the film.
  if ((!plan.referenceShots && totalHostDurationSec > MAX_TOTAL_DURATION_SEC) ||
      (hasTimelineSpan && totalHostTimelineSpan > MAX_TOTAL_DURATION_SEC + 0.5)) {
    return {
      ok: false,
      error: `主视频分镜总时长 ${Math.max(totalHostDurationSec, totalHostTimelineSpan).toFixed(1)}s 超过上限 (${MAX_TOTAL_DURATION_SEC}s)`,
    };
  }

  const timelineLimit = Math.max(
    hasTimelineSpan ? totalHostTimelineSpan : totalHostDurationSec,
    Number.isFinite(plan.referenceDurationSec) && plan.referenceDurationSec > 0 ? plan.referenceDurationSec : 0,
  );

  const windows: Array<{ id: string; start: number; end: number }> = [];
  for (const s of secondaryShots) {
    if (!Number.isFinite(s.seconds) || s.seconds <= 0 || s.seconds > MAX_SINGLE_CLIP_SEC) {
      return {
        ok: false,
        error: `B-roll / 副轨分镜 ${s.id} 时长 ${s.seconds}s 超过单段生成上限 (${MAX_SINGLE_CLIP_SEC}s)`,
      };
    }
    const start = s.splitStartSec ?? plan.splitStartSec;
    const end = s.splitEndSec ?? plan.splitEndSec;
    if (start !== undefined || end !== undefined) {
      const resolvedStart = start ?? 1.5;
      const resolvedEnd = end ?? 5.2;
      if (!Number.isFinite(resolvedStart) || !Number.isFinite(resolvedEnd) || resolvedEnd <= resolvedStart) {
        return {
          ok: false,
          error: `分镜 ${s.id} 时间窗非法 (${resolvedStart}s - ${resolvedEnd}s)，结束时间必须大于开始时间`,
        };
      }
      if (resolvedEnd - resolvedStart > MAX_SINGLE_CLIP_SEC) {
        return {
          ok: false,
          error: `分镜 ${s.id} 时间窗跨度 ${(resolvedEnd - resolvedStart).toFixed(1)}s 超过单段上限 (${MAX_SINGLE_CLIP_SEC}s)`,
        };
      }
      if (resolvedStart < 0 || resolvedEnd > timelineLimit + 0.5) {
        return {
          ok: false,
          error: `分镜 ${s.id} 时间窗 (${resolvedStart.toFixed(1)}-${resolvedEnd.toFixed(1)}s) 超出总时长范围 (${timelineLimit.toFixed(1)}s)`,
        };
      }
      windows.push({ id: s.id, start: resolvedStart, end: resolvedEnd });
    }
  }

  windows.sort((a, b) => a.start - b.start || a.end - b.end);
  for (let i = 1; i < windows.length; i++) {
    const prev = windows[i - 1]!;
    const curr = windows[i]!;
    if (curr.start < prev.end - 1e-6) {
      return {
        ok: false,
        error: `副轨分镜时间窗重叠：${prev.id} (${prev.start.toFixed(1)}-${prev.end.toFixed(1)}s) 与 ${curr.id} (${curr.start.toFixed(1)}-${curr.end.toFixed(1)}s)`,
      };
    }
  }

  return { ok: true, totalHostDurationSec };
}

export async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  const maxWorkers = Math.max(1, Math.min(items.length, Math.floor(limit)));
  let nextIdx = 0;
  let firstErr: unknown = null;
  let hasErr = false;

  const runners = Array.from({ length: maxWorkers }, async () => {
    while (true) {
      if (hasErr) return;
      const idx = nextIdx++;
      if (idx >= items.length) return;
      try {
        await worker(items[idx]!, idx);
      } catch (err) {
        if (!hasErr) {
          hasErr = true;
          firstErr = err;
        }
        return;
      }
    }
  });

  await Promise.allSettled(runners);
  if (hasErr) throw firstErr;
}
