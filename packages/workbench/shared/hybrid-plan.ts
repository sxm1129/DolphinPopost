import type { ReplicationRecipe, ShotPolicy } from './recipe.ts';

export const MIN_EDIT_WINDOW_SEC = 4;
export const MAX_EDIT_WINDOW_SEC = 15;
export const MAX_HYBRID_TOTAL_SEC = 60;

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

  for (const shot of ordered) {
    const saved = policyByShot.get(shot.shotIndex);
    const policy: ShotPolicy = saved?.policy ?? 'local_edit';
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
