import type { ReplacementLayerSpec, ReplicationRecipe, ShotPolicy } from './recipe.ts';
import { MASK_HEIGHT, MASK_WIDTH, pixelMaskAt } from './subject-mask.ts';
import { trackAt, type EditTrack, type JobPlan, type JobRecord } from './types.ts';

export const MIN_EDIT_WINDOW_SEC = 4;
export const MAX_EDIT_WINDOW_SEC = 15;
export const MAX_HYBRID_TOTAL_SEC = 60;

export function hybridUnitFileSlug(unitId: string): string {
  return unitId.replaceAll('::', '__');
}

export function isHybridLayeredMux(
  job: Pick<JobRecord, 'anchorStrategy' | 'recipe'>,
  plan: Pick<JobPlan, 'layerStrategyResolved'>,
): boolean {
  return Boolean(
    job.anchorStrategy === 'source_edit' &&
      job.recipe &&
      job.recipe.layers.length > 1 &&
      plan.layerStrategyResolved === 'layered_mux',
  );
}

export function hasNonDefaultShotPolicies(recipe?: Pick<ReplicationRecipe, 'shotPolicies'> | null): boolean {
  return Boolean(recipe?.shotPolicies?.some((p) => p && p.policy !== 'local_edit'));
}

export function isHybridWindowJob(
  job: Pick<JobRecord, 'anchorStrategy' | 'recipe'>,
  plan?: Pick<JobPlan, 'referenceDurationSec'> | null,
  durationSec?: number,
): boolean {
  if (job.anchorStrategy !== 'source_edit') return false;
  const span = durationSec ?? plan?.referenceDurationSec ?? 0;
  return (Boolean(job.recipe) && Number.isFinite(span) && span > MAX_EDIT_WINDOW_SEC + 1e-6) || hasNonDefaultShotPolicies(job.recipe);
}

export function resolveHybridShotSpans(plan: Pick<JobPlan, 'editShotSpans' | 'referenceShots' | 'director' | 'referenceDurationSec' | 'shots'>): ShotSpanInput[] {
  if (plan.editShotSpans && plan.editShotSpans.length > 0) {
    return plan.editShotSpans.map((s) => ({
      shotIndex: s.shotIndex,
      fromSec: s.fromSec,
      toSec: s.toSec,
      ...(s.speakingOnCamera ? { speakingOnCamera: true } : {}),
    }));
  }
  if (plan.referenceShots && plan.referenceShots.length > 0) {
    return plan.referenceShots.map((s, idx) => ({
      shotIndex: idx,
      fromSec: s.fromSec,
      toSec: s.toSec,
      cue: s.cue,
      speakingOnCamera: plan.shots[0]?.speakingOnCamera,
    }));
  }
  if (plan.director?.scenes && plan.director.scenes.length > 0) {
    return plan.director.scenes.map((sc, idx) => ({
      shotIndex: idx,
      fromSec: sc.startSec,
      toSec: sc.endSec,
      speakingOnCamera: plan.shots[0]?.speakingOnCamera,
    }));
  }
  const total = Number.isFinite(plan.referenceDurationSec) && plan.referenceDurationSec > 0
    ? plan.referenceDurationSec
    : 0;
  return total > 0 ? [{ shotIndex: 0, fromSec: 0, toSec: total, speakingOnCamera: plan.shots[0]?.speakingOnCamera }] : [];
}

export interface HybridBillableUnit {
  id: string;
  label: string;
  kind: 'local_edit' | 'ai_reshoot';
  seconds: number;
  windowId?: string;
  layerId?: string;
  oversize?: boolean;
}

export interface HybridUnitLayerContext {
  layers: ReadonlyArray<Pick<ReplacementLayerSpec, 'id' | 'label' | 'kind'>>;
  visibleLayerIdsByWindow?: Record<string, string[]>;
}

function hasContentEditablePixels(track: EditTrack, contentFromSec: number, contentToSec: number): boolean {
  const fps = track.fps ?? 8;
  if (!Number.isFinite(fps) || fps < 1 || fps > 120) return false;
  const start = Math.max(0, Math.floor(contentFromSec * fps));
  const end = Math.ceil(contentToSec * fps);
  for (let i = start; i < end; i++) {
    const t = i / fps;
    if (track.segmentation) {
      const mask = pixelMaskAt(track, t);
      if (mask?.some((b) => b !== 0)) return true;
      continue;
    }
    const point = trackAt(track, t);
    if (!point?.box) continue;
    const [x, y, w, h] = point.box;
    const l = Math.ceil(x * MASK_WIDTH);
    const r = Math.floor((x + w) * MASK_WIDTH);
    const top = Math.ceil(y * MASK_HEIGHT);
    const b = Math.floor((y + h) * MASK_HEIGHT);
    if (r <= l || b <= top) continue;
    if (point.others.some(([u, v, a, d]) => u * MASK_WIDTH <= l && (u + a) * MASK_WIDTH >= r && v * MASK_HEIGHT <= top && (v + d) * MASK_HEIGHT >= b)) {
      continue;
    }
    return true;
  }
  return false;
}

/**
 * Resolves active & tracked visible layers inside a WindowGroup's content span.
 * Restricts by activeLayerIds only when every shot in the merged window sets it;
 * if any constituent shot is unrestricted, all layers remain candidates.
 */
export function resolveHybridWindowLayerIds(
  group: HybridWindowGroup,
  entries: ReadonlyArray<HybridTimelineEntry>,
  layers: ReadonlyArray<Pick<ReplacementLayerSpec, 'id' | 'label' | 'kind'>>,
  layerTracks?: Record<string, EditTrack>,
): string[] {
  const groupEntries = entries.filter((e) => e.windowGroupId === group.id);
  const allRestricted =
    groupEntries.length > 0 && groupEntries.every((e) => (e.activeLayerIds?.length ?? 0) > 0);
  const explicitIds = allRestricted
    ? new Set(groupEntries.flatMap((e) => e.activeLayerIds ?? []))
    : null;
  const candidateLayers = explicitIds
    ? layers.filter((l) => explicitIds.has(l.id))
    : layers;
  if (!layerTracks) return candidateLayers.map((l) => l.id);
  return candidateLayers
    .filter((layer) => {
      const track = layerTracks[layer.id];
      if (!track) return false;
      const contentBoxes = track.points.filter(
        (p) => p.box !== null && p.t >= group.contentFromSec - 1e-6 && p.t <= group.contentToSec + 1e-6,
      );
      return contentBoxes.length >= 3 && hasContentEditablePixels(track, group.contentFromSec, group.contentToSec);
    })
    .map((l) => l.id);
}

export function buildHybridBillableUnits(
  plan: HybridWindowPlan,
  layerContext?: HybridUnitLayerContext,
): HybridBillableUnit[] {
  const units: HybridBillableUnit[] = [];
  for (const group of plan.windowGroups) {
    const label =
      group.shotIndices.length === 1
        ? `局部编辑 第 ${group.shotIndices[0]! + 1} 镜`
        : `局部编辑 ${group.id}（第 ${group.shotIndices.map((i) => i + 1).join('、')} 镜）`;
    const rawSec = Math.ceil(group.editDurationSec);
    const seconds = Math.max(MIN_EDIT_WINDOW_SEC, Math.min(MAX_EDIT_WINDOW_SEC, rawSec));
    if (layerContext && layerContext.layers.length > 1) {
      const visibleIds =
        layerContext.visibleLayerIdsByWindow?.[group.id] ??
        layerContext.layers.map((l) => l.id);
      const layerById = new Map(layerContext.layers.map((l) => [l.id, l]));
      for (const layerId of visibleIds) {
        const layer = layerById.get(layerId);
        if (!layer) continue;
        units.push({
          id: `${group.id}::${layer.id}`,
          label: `${label} · ${layer.label}`,
          kind: 'local_edit',
          seconds,
          windowId: group.id,
          layerId: layer.id,
          ...(group.oversize ? { oversize: true } : {}),
        });
      }
      continue;
    }
    units.push({
      id: group.id,
      label,
      kind: 'local_edit',
      seconds,
      windowId: group.id,
      ...(group.oversize ? { oversize: true } : {}),
    });
  }
  for (const entry of plan.entries) {
    if (entry.policy !== 'ai_reshoot') continue;
    const rawSec = Math.ceil(entry.durationSec);
    const oversize = entry.durationSec > MAX_EDIT_WINDOW_SEC + 1e-6;
    units.push({
      id: `reshoot-${entry.shotIndex}`,
      label: `AI 重拍 第 ${entry.shotIndex + 1} 镜`,
      kind: 'ai_reshoot',
      seconds: Math.max(MIN_EDIT_WINDOW_SEC, Math.min(MAX_EDIT_WINDOW_SEC, rawSec)),
      ...(oversize ? { oversize: true } : {}),
    });
  }
  return units;
}

export interface ShotSpanInput {
  shotIndex: number;
  fromSec: number;
  toSec: number;
  speakingOnCamera?: boolean;
  cue?: string;
}

export interface HybridWindowGroup {
  id: string;
  shotIndices: number[];
  contentFromSec: number;
  contentToSec: number;
  contentDurationSec: number;
  editFromSec: number;
  editToSec: number;
  editDurationSec: number;
  padBeforeSec: number;
  padAfterSec: number;
  protectedRanges: Array<{ fromSec: number; toSec: number }>;
  paddingNote?: string;
  oversize: boolean;
}

export interface HybridTimelineEntry {
  shotIndex: number;
  policy: ShotPolicy;
  fromSec: number;
  toSec: number;
  durationSec: number;
  windowGroupId?: string;
  brollAssetId?: string;
  activeLayerIds?: string[];
  speakingOnCamera?: boolean;
}

export interface HybridWindowPlan {
  sourceDurationSec: number;
  entries: HybridTimelineEntry[];
  windowGroups: HybridWindowGroup[];
  oversizeShots: number[];
  estimatedLocalEditCalls: number;
  zeroFeeShotCount: number;
  aiReshootShotCount: number;
  consistencyHint?: string;
  warnings: string[];
}

const round3 = (n: number): number => Number(n.toFixed(3));

/**
 * Computes cut-aligned WindowGroups (4-15s) for shot-level hybrid replication:
 * - Never splits a single shot mid-shot.
 * - Greedily clusters consecutive local_edit shots while span <= 15s.
 * - For isolated <4s local_edit groups, symmetrically borrows context frames from
 *   [0, sourceDurationSec] up to 4.0s and records protectedRanges + paddingNote
 *   so local compositing can trim strictly back to [contentFromSec, contentToSec].
 */
export function buildHybridWindowPlan(
  shots: ReadonlyArray<ShotSpanInput>,
  shotPolicies: ReplicationRecipe['shotPolicies'],
  sourceDurationSec: number,
  options?: { tailLockAfterShot?: number },
): HybridWindowPlan {
  const safeTotal = Number.isFinite(sourceDurationSec) && sourceDurationSec > 0 ? round3(sourceDurationSec) : 0;
  const policyByShot = new Map<number, NonNullable<ReplicationRecipe['shotPolicies']>[number]>();
  for (const p of shotPolicies ?? []) {
    if (p && Number.isInteger(p.shotIndex) && p.shotIndex >= 0) {
      policyByShot.set(p.shotIndex, p);
    }
  }

  const ordered = [...shots]
    .filter((s) => Number.isFinite(s.fromSec) && Number.isFinite(s.toSec) && s.toSec > s.fromSec)
    .sort((a, b) => a.fromSec - b.fromSec || a.shotIndex - b.shotIndex);

  const entries: HybridTimelineEntry[] = [];
  const windowGroups: HybridWindowGroup[] = [];
  const oversizeShots: number[] = [];
  const warnings: string[] = [];

  if (safeTotal > MAX_HYBRID_TOTAL_SEC) {
    warnings.push(`原片时长 ${safeTotal.toFixed(1)}s 超过混合编排上限 ${MAX_HYBRID_TOTAL_SEC}s，请先裁切至 60s 以内。`);
  }

  let currentBatch: HybridTimelineEntry[] = [];
  let batchMaxEnd = 0;

  const flushBatch = () => {
    if (currentBatch.length === 0) return;
    const contentFromSec = round3(Math.max(0, currentBatch[0]!.fromSec));
    const contentToSec = round3(
      safeTotal > 0 ? Math.min(safeTotal, batchMaxEnd) : batchMaxEnd,
    );
    const contentDurationSec = round3(Math.max(0, contentToSec - contentFromSec));
    const id = `win-${windowGroups.length + 1}`;
    let editFromSec = contentFromSec;
    let editToSec = contentToSec;
    let padBeforeSec = 0;
    let padAfterSec = 0;
    const protectedRanges: Array<{ fromSec: number; toSec: number }> = [];
    let paddingNote: string | undefined;
    const oversize = contentDurationSec > MAX_EDIT_WINDOW_SEC + 1e-6;

    if (oversize) {
      for (const item of currentBatch) {
        if (!oversizeShots.includes(item.shotIndex)) oversizeShots.push(item.shotIndex);
      }
      warnings.push(
        `第 ${currentBatch.map((i) => i.shotIndex + 1).join('、')} 镜连续时长 ${contentDurationSec.toFixed(2)}s 超过 ${MAX_EDIT_WINDOW_SEC}s；建议改选「AI 重拍」或先在静音点拆分。`,
      );
    } else if (contentDurationSec < MIN_EDIT_WINDOW_SEC - 1e-6) {
      if (safeTotal >= MIN_EDIT_WINDOW_SEC - 1e-6) {
        const deficit = MIN_EDIT_WINDOW_SEC - contentDurationSec;
        const maxBefore = contentFromSec;
        const maxAfter = Math.max(0, safeTotal - contentToSec);
        const half = deficit / 2;
        padBeforeSec = Math.min(maxBefore, half);
        padAfterSec = Math.min(maxAfter, deficit - padBeforeSec);
        const remaining = deficit - padBeforeSec - padAfterSec;
        if (remaining > 1e-6) {
          const extraBefore = Math.min(maxBefore - padBeforeSec, remaining);
          padBeforeSec += extraBefore;
          padAfterSec = Math.min(maxAfter, padAfterSec + (remaining - extraBefore));
        }
        padBeforeSec = round3(padBeforeSec);
        padAfterSec = round3(padAfterSec);
        editFromSec = round3(Math.max(0, contentFromSec - padBeforeSec));
        editToSec = round3(Math.min(safeTotal, contentToSec + padAfterSec));
        if (editFromSec < contentFromSec) {
          protectedRanges.push({ fromSec: editFromSec, toSec: contentFromSec });
        }
        if (editToSec > contentToSec) {
          protectedRanges.push({ fromSec: contentToSec, toSec: editToSec });
        }
        const totalPad = round3(padBeforeSec + padAfterSec);
        const shotLabel =
          currentBatch.length === 1
            ? `本镜 ${contentDurationSec.toFixed(2)}s`
            : `第 ${currentBatch.map((i) => i.shotIndex + 1).join('、')} 镜共 ${contentDurationSec.toFixed(2)}s`;
        paddingNote = `${shotLabel} 已自动借用原片 ${totalPad.toFixed(2)}s 上下文凑足模型最低 ${MIN_EDIT_WINDOW_SEC}s 时长，回片后自动裁回 ${contentDurationSec.toFixed(2)}s。`;
      } else {
        warnings.push(
          `原片总长 ${safeTotal.toFixed(2)}s 不足 ${MIN_EDIT_WINDOW_SEC}s，无法自动补齐局部编辑窗口；建议改选「保留原镜」或「AI 重拍」。`,
        );
      }
    }

    for (const item of currentBatch) {
      item.windowGroupId = id;
    }

    windowGroups.push({
      id,
      shotIndices: currentBatch.map((i) => i.shotIndex),
      contentFromSec,
      contentToSec,
      contentDurationSec,
      editFromSec,
      editToSec,
      editDurationSec: round3(editToSec - editFromSec),
      padBeforeSec,
      padAfterSec,
      protectedRanges,
      ...(paddingNote ? { paddingNote } : {}),
      oversize,
    });
    currentBatch = [];
    batchMaxEnd = 0;
  };

  const tailLockAfterShot =
    typeof options?.tailLockAfterShot === 'number' &&
    Number.isInteger(options.tailLockAfterShot) &&
    options.tailLockAfterShot >= 0
      ? options.tailLockAfterShot
      : undefined;

  for (const shot of ordered) {
    const saved = policyByShot.get(shot.shotIndex);
    const defaultPolicy: ShotPolicy =
      tailLockAfterShot !== undefined && shot.shotIndex > tailLockAfterShot
        ? 'keep_original'
        : 'local_edit';
    const policy: ShotPolicy = saved?.policy ?? defaultPolicy;
    const clampedFrom = round3(Math.max(0, shot.fromSec));
    const clampedTo = round3(Math.max(clampedFrom, shot.toSec));
    const entry: HybridTimelineEntry = {
      shotIndex: shot.shotIndex,
      policy,
      fromSec: clampedFrom,
      toSec: clampedTo,
      durationSec: round3(clampedTo - clampedFrom),
      ...(saved?.brollAssetId ? { brollAssetId: saved.brollAssetId } : {}),
      ...(saved?.activeLayerIds?.length ? { activeLayerIds: saved.activeLayerIds } : {}),
      ...(shot.speakingOnCamera ? { speakingOnCamera: true } : {}),
    };
    entries.push(entry);

    if (policy !== 'local_edit') {
      flushBatch();
      continue;
    }
    if (currentBatch.length > 0) {
      const candidateSpan = Math.max(batchMaxEnd, entry.toSec) - currentBatch[0]!.fromSec;
      const gap = entry.fromSec - batchMaxEnd;
      if (gap > 0.05 || candidateSpan > MAX_EDIT_WINDOW_SEC + 1e-6) {
        flushBatch();
      }
    }
    currentBatch.push(entry);
    batchMaxEnd = Math.max(batchMaxEnd, entry.toSec);
  }
  flushBatch();

  const zeroFeeShotCount = entries.filter(
    (e) => e.policy === 'keep_original' || e.policy === 'user_broll_replace',
  ).length;
  const aiReshootShotCount = entries.filter((e) => e.policy === 'ai_reshoot').length;
  const consistencyHint =
    windowGroups.length > 1
      ? `跨段一致性锁定：本片共 ${windowGroups.length} 个局部编辑段，全部窗口共享同一套参考图、光影与主体外观约束。`
      : undefined;

  return {
    sourceDurationSec: safeTotal,
    entries,
    windowGroups,
    oversizeShots,
    estimatedLocalEditCalls: windowGroups.length,
    zeroFeeShotCount,
    aiReshootShotCount,
    ...(consistencyHint ? { consistencyHint } : {}),
    warnings,
  };
}
