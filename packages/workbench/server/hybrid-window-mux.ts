import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  resolveHybridWindowLayerIds,
  type HybridTimelineEntry,
  type HybridWindowGroup,
} from '../shared/hybrid-plan.ts';
import type { ConflictPolicy, ReplacementLayerSpec } from '../shared/recipe.ts';
import type { EditTrack, PortraitRisk } from '../shared/types.ts';
import type { ResolvedToolPaths } from './config.ts';
import { sha256File } from './file-hash.ts';
import { muxEdit } from './instance-guard.ts';
import { validWindowTrack } from './instance-track.ts';
import { muxLayers } from './layer-edit.ts';
import type { ChildRunner, ChildRunOptions } from './pipeline.ts';

/**
 * Slices a full-clip validated EditTrack onto a WindowGroup's local clock
 * [group.editFromSec, group.editToSec] (including context-padding intervals).
 * Points outside [editFromSec, editToSec] are excluded, and manual/automatic
 * seed flags are removed outside [contentFromSec, contentToSec] (or always
 * when stripSeedFlags is true so 'manual' in p is false for muxLayers).
 */
export function sliceEditTrackForWindow(
  track: EditTrack | undefined,
  group: Pick<HybridWindowGroup, 'editFromSec' | 'editToSec' | 'contentFromSec' | 'contentToSec'>,
  options?: { stripSeedFlags?: boolean; maxFrames?: number },
): EditTrack | undefined {
  if (!track) return undefined;
  const fps = track.fps;
  const gap = fps !== undefined && Number.isFinite(fps) && fps >= 1 ? Math.max(0.26, 1 / fps + 1e-6) : 0.26;
  const seenFrames = new Set<number>();
  const shifted: EditTrack['points'] = [];

  for (const p of track.points) {
    if (p.t < group.editFromSec - 1e-6 || p.t > group.editToSec + 1e-6) continue;
    const rawRel = Math.max(0, p.t - group.editFromSec);
    let t = Number(rawRel.toFixed(6));

    if (fps !== undefined && Number.isFinite(fps) && fps >= 1) {
      let frameIdx = Math.round(rawRel * fps);
      if (
        options?.maxFrames !== undefined &&
        seenFrames.size === 0 &&
        frameIdx > 0 &&
        rawRel <= 1 / fps + 1e-6
      ) {
        frameIdx = 0;
      }
      if (options?.maxFrames !== undefined && frameIdx >= options.maxFrames) continue;
      if (seenFrames.has(frameIdx)) continue;
      seenFrames.add(frameIdx);
      t = Number((frameIdx / fps).toFixed(6));
    }

    const outsideContent =
      p.t < group.contentFromSec - 1e-6 || p.t > group.contentToSec + 1e-6;
    if (options?.stripSeedFlags || outsideContent) {
      const { manual: _manual, automatic: _automatic, ...rest } = p;
      shifted.push({ ...rest, t });
    } else {
      shifted.push({ ...p, t });
    }
  }

  // On 24/25/30fps CFR clips with 8fps-sparse tracks, editFromSec may fall >1/fps
  // past the preceding sample. Backfill frame 0 from the nearest same-shot prior
  // sample within gap so validWindowTrack sees t===0 and trackAt(0) never NaNs.
  if (
    options?.maxFrames !== undefined &&
    shifted.length > 0 &&
    shifted[0]!.t > 0 &&
    fps !== undefined &&
    Number.isFinite(fps) &&
    fps >= 1
  ) {
    const priorIdx = track.points.findLastIndex((p) => p.t < group.editFromSec - 1e-6);
    const prior = priorIdx >= 0 ? track.points[priorIdx] : undefined;
    const firstInWindow = track.points[priorIdx + 1];
    const hasCutBetween = Boolean(firstInWindow?.cut);
    if (prior && !hasCutBetween && group.editFromSec - prior.t <= gap && shifted[0]!.t <= gap) {
      const { manual: _m, automatic: _a, temporal: _tmp, parts: _pts, ...rest } = prior;
      shifted.unshift({ ...rest, t: 0 });
    }
  }

  if (shifted.length === 0) return undefined;

  // Strip boundary temporal (and dependent parts) flags whose neighbors were sliced off
  // or separated by a cut / null box so validWindowTrack does not drop a valid layer.
  const cleaned = shifted.map((p, i) => {
    const invalidTemporal =
      i === 0 ||
      i === shifted.length - 1 ||
      Boolean(p.cut) ||
      Boolean(shifted[i + 1]?.cut) ||
      !shifted[i - 1]?.box ||
      !shifted[i + 1]?.box;
    if (invalidTemporal && (p.temporal !== undefined || p.parts !== undefined)) {
      const { temporal: _tmp, parts: _pts, ...rest } = p;
      return rest;
    }
    return p;
  });

  return { ...track, points: cleaned };
}

/**
 * Resolves layers that are both allowed by shotPolicies.activeLayerIds and
 * have editable pixels inside the WindowGroup (and >=3 boxes inside the
 * untrimmed content span so borrowed context padding never triggers paid edits).
 * Requires track.fps === fps so incompatible tracks fail preflight instead of
 * throwing inside muxLayers after paid generation.
 */
export function resolveWindowVisibleLayers(params: {
  group: HybridWindowGroup;
  entries: ReadonlyArray<HybridTimelineEntry>;
  layers: ReadonlyArray<ReplacementLayerSpec>;
  layerTracks?: Record<string, EditTrack>;
  fps: number;
}): ReplacementLayerSpec[] {
  const { group, entries, layers, layerTracks, fps } = params;
  const candidateIds = resolveHybridWindowLayerIds(group, entries, layers, layerTracks);
  if (!layerTracks) return layers.filter((l) => candidateIds.includes(l.id));
  const windowFrames = Math.max(3, Math.round(group.editDurationSec * fps));
  const layerById = new Map(layers.map((l) => [l.id, l]));
  const visible: ReplacementLayerSpec[] = [];
  for (const id of candidateIds) {
    const layer = layerById.get(id);
    if (!layer) continue;
    const rawTrack = layerTracks[id];
    if (!rawTrack || rawTrack.fps !== fps) continue;
    const sliced = sliceEditTrackForWindow(rawTrack, group, {
      stripSeedFlags: true,
      maxFrames: windowFrames,
    });
    if (!sliced || !validWindowTrack(sliced, { frames: windowFrames, fps })) continue;
    visible.push(layer);
  }
  return visible;
}

/**
 * Maps compositor PortraitRisk timestamps from a WindowGroup's local padded
 * clock [0, editDurationSec) back onto the master trimmed timeline.
 * Risks falling strictly inside borrowed padBeforeSec/padAfterSec context are
 * discarded because those frames are trimmed out before final assembly.
 * Note: editFromSec === contentFromSec - padBeforeSec, so a frame inside kept
 * content at window time t sits at master time t + editFromSec (i.e. after
 * subtracting padBeforeSec from t to measure offset from contentFromSec).
 */
export function mapWindowRisksToMaster(
  risks: ReadonlyArray<PortraitRisk> | undefined,
  group: Pick<HybridWindowGroup, 'editFromSec' | 'contentFromSec' | 'contentToSec' | 'padBeforeSec' | 'contentDurationSec'>,
  meta?: { layerId?: string; layerLabel?: string },
): PortraitRisk[] {
  if (!risks || risks.length === 0) return [];
  const keptStart = group.padBeforeSec;
  const keptEnd = group.padBeforeSec + group.contentDurationSec;
  const out: PortraitRisk[] = [];
  for (const risk of risks) {
    if (!Number.isFinite(risk.atSec)) continue;
    if (risk.atSec < keptStart - 1e-6 || risk.atSec >= keptEnd - 1e-6) continue;
    const contentRel = Math.max(0, Math.min(group.contentDurationSec - 1e-4, risk.atSec - group.padBeforeSec));
    const atSec = Number((group.contentFromSec + contentRel).toFixed(4));
    let startSec: number | undefined;
    let endSec: number | undefined;
    if (
      risk.startSec !== undefined &&
      risk.endSec !== undefined &&
      Number.isFinite(risk.startSec) &&
      Number.isFinite(risk.endSec)
    ) {
      const s = Number(Math.max(group.contentFromSec, risk.startSec + group.editFromSec).toFixed(4));
      const e = Number(Math.min(group.contentToSec, risk.endSec + group.editFromSec).toFixed(4));
      if (e > s && s <= atSec && e >= atSec) {
        startSec = s;
        endSec = e;
      }
    }
    out.push({
      atSec,
      ...(startSec !== undefined && endSec !== undefined ? { startSec, endSec } : {}),
      kind: risk.kind,
      score: risk.score,
      ...(meta?.layerId ? { layerId: meta.layerId } : risk.layerId ? { layerId: risk.layerId } : {}),
      ...(meta?.layerLabel ? { layerLabel: meta.layerLabel } : risk.layerLabel ? { layerLabel: risk.layerLabel } : {}),
    });
  }
  return out;
}

export interface WindowLayerInput {
  unitId: string;
  layerId: string;
  label: string;
  editedAbs: string;
  track: EditTrack;
  zOrder: number;
  portraitEdit: boolean;
  preferEditedAudio?: boolean;
}

export async function compositeHybridWindow(params: {
  group: HybridWindowGroup;
  srcWindowAbs: string;
  outAbs: string;
  width: number;
  height: number;
  fps: number;
  conflictPolicy: ConflictPolicy;
  tools: ResolvedToolPaths;
  ffmpegBin: string;
  runner: ChildRunner;
  options: ChildRunOptions;
  layers: ReadonlyArray<WindowLayerInput>;
  keepEditedAudio?: boolean;
  audioInputAbs?: string;
  onLog?: (level: 'info' | 'warn' | 'error', stage: 'video_gen' | 'render', message: string) => void;
}): Promise<{
  windowPath: string;
  adaptedByUnitId: Record<string, number>;
  adaptedFrames: number;
  windowFrames: number;
  risks: PortraitRisk[];
  fellBackToOriginal: boolean;
}> {
  const { group, srcWindowAbs, outAbs, width, height, fps, conflictPolicy, tools, ffmpegBin, runner, options, layers, keepEditedAudio, audioInputAbs, onLog } = params;
  const windowFrames = Math.max(3, Math.round(group.editDurationSec * fps));

  // 0 visible layers -> straight original window passthrough (zero cost, zero mux).
  if (layers.length === 0) {
    return {
      windowPath: srcWindowAbs,
      adaptedByUnitId: {},
      adaptedFrames: windowFrames,
      windowFrames,
      risks: [],
      fellBackToOriginal: true,
    };
  }

  mkdirSync(dirname(outAbs), { recursive: true });
  const tmpOut = `${outAbs}.${randomUUID().slice(0, 8)}.tmp.mp4`;

  // 1 visible layer -> automatic degradation to single-layer muxEdit.
  if (layers.length === 1) {
    const only = layers[0]!;
    const canPortrait = Boolean(only.portraitEdit && tools.vision && only.track.segmentation && only.track.label === 0);
    try {
      const stats = await muxEdit({
        cwd: dirname(outAbs),
        input: srcWindowAbs,
        edited: only.editedAbs,
        out: tmpOut,
        width,
        height,
        fps,
        frames: windowFrames,
        track: only.track,
        portraitEdit: canPortrait,
        keepEditedAudio: Boolean(keepEditedAudio && only.preferEditedAudio),
        audioInputAbs,
        allowZeroAdapted: true,
        tools,
        ffmpeg: ffmpegBin,
        runner,
        options,
      });
      if (canPortrait && (!stats || stats.adapted === 0)) {
        onLog?.(
          'warn',
          'render',
          `分段 ${group.id} 未匹配到可替换人物轮廓（可能为偶发背身/遮挡），已优雅回退保留原窗画面。`,
        );
        return {
          windowPath: srcWindowAbs,
          adaptedByUnitId: { [only.unitId]: 0 },
          adaptedFrames: 0,
          windowFrames,
          risks: [],
          fellBackToOriginal: true,
        };
      }
      if (!existsSync(tmpOut)) {
        throw new Error(`分段 ${group.id} 合成输出缺失。`);
      }
      renameSync(tmpOut, outAbs);
      return {
        windowPath: outAbs,
        adaptedByUnitId: { [only.unitId]: stats?.adapted ?? windowFrames },
        adaptedFrames: stats?.adapted ?? windowFrames,
        windowFrames,
        risks: mapWindowRisksToMaster(stats?.risks, group, {
          layerId: only.layerId,
          layerLabel: only.label,
        }),
        fellBackToOriginal: false,
      };
    } finally {
      rmSync(tmpOut, { force: true });
    }
  }

  // >= 2 visible layers -> prevalidated window muxLayers with soft matte + Z-Order.
  const sourceSha256 = sha256File(srcWindowAbs);
  const metaByLayerId = new Map(layers.map((l) => [l.layerId, l]));
  try {
    const receipt = await muxLayers({
      cwd: dirname(outAbs),
      input: srcWindowAbs,
      out: tmpOut,
      width,
      height,
      fps,
      frames: windowFrames,
      ffmpeg: ffmpegBin,
      runner,
      tools,
      options,
      conflictPolicy,
      softMatte: true,
      prevalidatedWindow: true,
      keepEditedAudio,
      audioInputAbs,
      layers: layers.map((l) => ({
        id: l.layerId,
        edited: l.editedAbs,
        sourceSha256,
        track: l.track,
        zOrder: l.zOrder,
        portraitEdit: Boolean(l.portraitEdit && tools.vision && l.track.segmentation && l.track.label === 0),
        preferEditedAudio: Boolean(l.preferEditedAudio),
      })),
    });
    renameSync(tmpOut, outAbs);
    const adaptedByUnitId: Record<string, number> = {};
    const risks: PortraitRisk[] = [];
    let portraitAdapted: number | undefined;
    for (const info of receipt.layers) {
      const meta = metaByLayerId.get(info.id);
      if (meta) {
        adaptedByUnitId[meta.unitId] = info.adapted;
        if (meta.portraitEdit) {
          portraitAdapted = info.adapted;
          if (info.adapted === 0) {
            onLog?.(
              'warn',
              'render',
              `分段 ${group.id} 图层「${meta.label}」未匹配到人物轮廓（可能为偶发背身/遮挡），该层已回退保留原窗像素。`,
            );
          }
        }
        risks.push(
          ...mapWindowRisksToMaster(info.risks, group, {
            layerId: meta.layerId,
            layerLabel: meta.label,
          }),
        );
      }
    }
    return {
      windowPath: outAbs,
      adaptedByUnitId,
      adaptedFrames: portraitAdapted ?? windowFrames,
      windowFrames,
      risks,
      fellBackToOriginal: receipt.outputSha256 === sourceSha256,
    };
  } finally {
    rmSync(tmpOut, { force: true });
  }
}
