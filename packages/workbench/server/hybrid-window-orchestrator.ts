import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, extname, isAbsolute, join, relative } from 'node:path';
import {
  buildHybridBillableUnits,
  buildHybridWindowPlan,
  hybridUnitFileSlug,
  isHybridLayeredMux,
  MAX_EDIT_WINDOW_SEC,
  MAX_HYBRID_TOTAL_SEC,
  MIN_EDIT_WINDOW_SEC,
  resolveHybridShotSpans,
  type HybridTimelineEntry,
  type HybridWindowGroup,
  type HybridWindowPlan,
} from '../shared/hybrid-plan.ts';
import { isPersonLayerKind, type ReplacementLayerSpec } from '../shared/recipe.ts';
import {
  sourceEditPrompt,
  type BudgetLimits,
  type CrossWindowIdentityReport,
  type EditTrack,
  type JobPlan,
  type JobRecord,
  type JobResult,
  type PortraitRisk,
} from '../shared/types.ts';
import { atomicWriteFsync, type ResolvedWorkbenchConfig } from './config.ts';
import type { WorkbenchDb } from './db.ts';
import {
  editGeneratorReqHash,
  editWireBody,
  inspectEditSidecar,
  type BoundQuote,
  type EditApproval,
  type EditPayload,
} from './edit-contract.ts';
import { sliceDubAudioForWindow } from './dub-audio.ts';
import { probeMediaSummary } from './audio-separation.ts';
import { sha256File } from './file-hash.ts';
import { runCrossWindowIdentityLock, type CrossWindowSegmentProbe } from './hybrid-identity-lock.ts';
import {
  compositeHybridWindow,
  resolveWindowVisibleLayers,
  sliceEditTrackForWindow,
  type WindowLayerInput,
} from './hybrid-window-mux.ts';
import { supportsAudioDrivenFieldGuards } from './lip-sync-policy.ts';
import { normalizeMaasBaseUrl } from './maas-client.ts';
import { resolveLayerImagePaths } from './multi-layer-orchestrator.ts';
import type { ChildRunner } from './pipeline.ts';
import { isDefiniteNoChargeFailure } from './pipeline-env.ts';
import { safeFpsFromProbe } from './pipeline-media-probe.ts';
import { prepareLayerReferenceImages } from './product-edit.ts';
import {
  applyCrossWindowConsistencyPrompt,
  assembleHybridTimeline,
  clipWindowRange,
  trimWindowBackToContent,
  type HybridSegmentInput,
} from './shot-hybrid-planner.ts';
import {
  effectiveSourceClipRel,
  resolveEditTargetAssets,
  validateSourceEditInputBinding,
} from './source-edit.ts';

export { sliceEditTrackForWindow };

const MAX_HYBRID_CONCURRENCY = 2;

const sha256Json = (value: unknown): string =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

const IMAGE_MIME = new Map<string, string>([
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.png', 'image/png'],
  ['.webp', 'image/webp'],
]);

function resolveValidatedFileInside(workDir: string, relPath: string): string | null {
  if (!relPath || isAbsolute(relPath)) return null;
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

function fingerprintMedia(file: string): string {
  const trimmed = file.trim();
  if (!trimmed) return '';
  if (!existsSync(trimmed)) return `missing:${trimmed}`;
  return `file:${extname(trimmed).toLowerCase()}:${sha256File(trimmed)}`;
}

export function applyShotHookOverride(
  basePrompt: string,
  override: { promptOverride?: string; hookText?: string } | undefined,
): string {
  if (!override) return basePrompt;
  const promptOverride = override.promptOverride?.trim();
  const hookText = override.hookText?.trim();
  if (!promptOverride && !hookText) return basePrompt;
  const base = promptOverride || basePrompt;
  if (!hookText) return base;
  return `${base}\n开场口播/钩子台词：${hookText}`;
}

export function resolveGroupShotOverride(
  group: HybridWindowGroup,
  shotPolicies: NonNullable<JobRecord['recipe']>['shotPolicies'],
): { promptOverride?: string; hookText?: string } | undefined {
  if (!shotPolicies || group.shotIndices.length === 0) return undefined;
  const matches = group.shotIndices
    .map((idx) => shotPolicies.find((p) => p.shotIndex === idx))
    .filter((p): p is NonNullable<typeof p> => Boolean(p && (p.promptOverride?.trim() || p.hookText?.trim())));
  if (matches.length === 0) return undefined;
  if (group.shotIndices.length === 1) {
    const match = matches[0]!;
    return {
      ...(match.promptOverride?.trim() ? { promptOverride: match.promptOverride.trim() } : {}),
      ...(match.hookText?.trim() ? { hookText: match.hookText.trim() } : {}),
    };
  }
  const promptLines = matches
    .filter((m) => m.promptOverride?.trim())
    .map((m) => `第 ${m.shotIndex + 1} 镜画面/钩子覆盖：${m.promptOverride!.trim()}`);
  const hookLines = matches
    .filter((m) => m.hookText?.trim())
    .map((m) => `第 ${m.shotIndex + 1} 镜：${m.hookText!.trim()}`);
  return {
    ...(promptLines.length > 0 ? { promptOverride: promptLines.join('\n') } : {}),
    ...(hookLines.length > 0 ? { hookText: hookLines.join('；') } : {}),
  };
}

export function computeHybridUnitFp(params: {
  baseUrl: string;
  model: string;
  resolution: string;
  voiceMode: JobRecord['voiceMode'];
  kind: 'local_edit_window' | 'ai_reshoot';
  layerId?: string;
  editInputKey?: string;
  srcWindowSha256?: string;
  firstFrame?: string | null;
  images?: readonly string[];
  prompt: string;
  seconds: number;
  aspect: string;
  audio: boolean;
  audios?: readonly string[];
}): string {
  const payload =
    params.kind === 'local_edit_window'
      ? {
          baseUrl: params.baseUrl,
          model: params.model,
          resolution: params.resolution,
          voiceMode: params.voiceMode,
          kind: 'local_edit_window' as const,
          ...(params.layerId ? { layerId: params.layerId } : {}),
          editInputKey: params.editInputKey,
          srcWindowSha256: params.srcWindowSha256,
          images: (params.images ?? []).map(fingerprintMedia),
          prompt: params.prompt,
          seconds: params.seconds,
          aspect: params.aspect,
          audio: params.audio,
          ...(params.audios && params.audios.length > 0 ? { audios: params.audios.map(fingerprintMedia) } : {}),
        }
      : {
          baseUrl: params.baseUrl,
          model: params.model,
          resolution: params.resolution,
          voiceMode: params.voiceMode,
          kind: 'ai_reshoot' as const,
          editInputKey: params.editInputKey,
          firstFrame: params.firstFrame ? fingerprintMedia(params.firstFrame) : null,
          prompt: params.prompt,
          seconds: params.seconds,
          aspect: params.aspect,
          audio: params.audio,
          ...(params.audios && params.audios.length > 0 ? { audios: params.audios.map(fingerprintMedia) } : {}),
        };
  return sha256Json(payload).slice(0, 16);
}

function reshootGeneratorReqHash(
  model: string,
  resolution: string,
  payload: { prompt: string; seconds: number; aspect: string; audio: boolean; firstFrame?: string; audios?: string[] },
  config: ResolvedWorkbenchConfig,
): string {
  const env = process.env;
  const duration = Number.isFinite(payload.seconds) && payload.seconds > 0 ? Math.max(1, Math.round(payload.seconds)) : 5;
  const ratio = payload.aspect && payload.aspect !== 'adaptive' ? payload.aspect : null;
  return sha256Json({
    baseUrl: normalizeMaasBaseUrl(config.baseUrl),
    model: model.trim(),
    prompt: payload.prompt,
    duration,
    resolution: resolution.trim() || '720P',
    generateAudio: payload.audio !== false,
    ratio,
    refImagesField: (env.MAAS_VIDEO_REF_IMAGES_FIELD || 'reference_images').trim(),
    refVideosField: (env.MAAS_VIDEO_REF_VIDEOS_FIELD || 'reference_videos').trim(),
    refAudiosField: (env.MAAS_VIDEO_REF_AUDIOS_FIELD || 'reference_audios').trim(),
    firstFrame: payload.firstFrame ? fingerprintMedia(payload.firstFrame) : null,
    lastFrame: null,
    images: null,
    videos: null,
    audios: payload.audios && payload.audios.length > 0 ? payload.audios.map(fingerprintMedia) : null,
  }).slice(0, 16);
}

const AUDIO_MIME = new Map<string, string>([
  ['.wav', 'audio/wav'],
  ['.mp3', 'audio/mpeg'],
  ['.m4a', 'audio/mp4'],
  ['.ogg', 'audio/ogg'],
  ['.flac', 'audio/flac'],
  ['.aac', 'audio/aac'],
]);

function encodeFirstFrameBody(model: string, resolution: string, payload: {
  prompt: string;
  seconds: number;
  aspect: string;
  audio: boolean;
  firstFrame?: string;
  audios?: string[];
}, previewOnly: boolean): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: model.trim(),
    prompt: payload.prompt,
    duration: payload.seconds,
    resolution: resolution.trim() || '720P',
    generate_audio: payload.audio !== false,
    ...(payload.aspect && payload.aspect !== 'adaptive' ? { ratio: payload.aspect } : {}),
  };
  const env = process.env;
  const limit = (raw: string | undefined, fallback: number) =>
    Number.isFinite(Number(raw)) && Number(raw) > 0 ? Math.floor(Number(raw)) : fallback;
  const single = limit(env.POPOST_MEDIA_MAX_UPLOAD_BYTES, 100 * 1024 * 1024);
  const total = limit(env.POPOST_MEDIA_MAX_TOTAL_UPLOAD_BYTES, 120 * 1024 * 1024);
  let encodedBytes = 0;
  if (payload.firstFrame) {
    if (previewOnly) {
      body.first_frame_image = 'preview';
    } else {
      const mime = IMAGE_MIME.get(extname(payload.firstFrame).toLowerCase());
      if (!mime) throw new Error('AI 重拍首帧图格式不支持，请上传 JPG/PNG/WebP。');
      const size = statSync(payload.firstFrame).size;
      if (size > single) throw new Error('AI 重拍首帧图超过上传限制，请压缩后重新预检。');
      const prefix = `data:${mime};base64,`;
      encodedBytes += prefix.length + 4 * Math.ceil(size / 3);
      if (encodedBytes > total) {
        throw new Error('AI 重拍首帧图编码后超过上传限制，请压缩后重新预检。');
      }
      body.first_frame_image = prefix + readFileSync(payload.firstFrame, 'base64');
    }
  }
  if (!payload.firstFrame && payload.audios && payload.audios.length > 0) {
    if (previewOnly) {
      body.reference_audios = payload.audios.map(() => 'preview');
    } else {
      if ((env.MAAS_VIDEO_REF_AUDIOS_FIELD || 'reference_audios').trim() !== 'reference_audios') {
        throw new Error('当前模型预检不支持自定义音频字段，请恢复标准 reference_audios。');
      }
      const encodedAudios: string[] = [];
      for (const file of payload.audios) {
        const mime = AUDIO_MIME.get(extname(file).toLowerCase());
        if (!mime) throw new Error('不支持的参考音频格式。');
        const size = statSync(file).size;
        if (size > single) throw new Error('参考音频超过上传限制，请压缩后重新预检。');
        const prefix = `data:${mime};base64,`;
        encodedBytes += prefix.length + 4 * Math.ceil(size / 3);
        if (encodedBytes > total) throw new Error('素材编码后总量超过上传限制，请压缩后重新预检。');
        encodedAudios.push(prefix + readFileSync(file, 'base64'));
      }
      body.reference_audios = encodedAudios;
    }
  }
  return body;
}

export interface HybridExecutionUnit {
  id: string;
  label: string;
  kind: 'local_edit_window' | 'ai_reshoot';
  outPath: string;
  reqPath: string;
  fpFile: string;
  fp: string;
  stagingPath: string;
  resumeTargetPath?: string;
  cacheState: 'disk' | 'resumable_sidecar' | 'generate';
  staleNotice?: string;
  windowGroup?: HybridWindowGroup;
  windowId?: string;
  layerId?: string;
  layerSpec?: ReplacementLayerSpec;
  slicedTrack?: EditTrack;
  entry?: HybridTimelineEntry;
  srcWindowPath?: string;
  edit?: EditPayload;
  reshoot?: {
    prompt: string;
    seconds: number;
    aspect: string;
    audio: boolean;
    firstFrame?: string;
    audios?: string[];
  };
}

export interface HybridExecutionPlan {
  hybridPlan: HybridWindowPlan;
  refClipAbs: string;
  units: HybridExecutionUnit[];
  srcWindowPathByGroupId: Record<string, string>;
  dubWindowPathByGroupId: Record<string, string>;
  dubReshootPathByShot: Record<number, string>;
  brollPathByShot: Record<number, string>;
  maxGatewayImages: number | null;
  isLayeredMultiWindow: boolean;
}

export function buildHybridUnitWireBody(model: string, resolution: string, unit: HybridExecutionUnit): Record<string, unknown> {
  if (unit.kind === 'local_edit_window' && unit.edit) {
    return editWireBody(model, resolution, unit.edit);
  }
  if (unit.kind === 'ai_reshoot' && unit.reshoot) {
    return encodeFirstFrameBody(model, resolution, unit.reshoot, false);
  }
  throw new Error(`未知混合编辑单元: ${unit.id}`);
}

export function buildHybridUnitPreviewShape(model: string, resolution: string, unit: HybridExecutionUnit): Record<string, unknown> {
  if (unit.kind === 'local_edit_window' && unit.edit) {
    const audios = unit.edit.audios ?? [];
    return {
      model,
      prompt: unit.edit.prompt,
      duration: unit.edit.seconds,
      resolution,
      generate_audio: unit.edit.audio !== false,
      ...(unit.edit.aspect && unit.edit.aspect !== 'adaptive' ? { ratio: unit.edit.aspect } : {}),
      reference_images: unit.edit.images.map(() => 'preview'),
      reference_videos: unit.edit.videos.map(() => 'preview'),
      ...(audios.length > 0 ? { reference_audios: audios.map(() => 'preview') } : {}),
    };
  }
  if (unit.kind === 'ai_reshoot' && unit.reshoot) {
    return encodeFirstFrameBody(model, resolution, unit.reshoot, true);
  }
  throw new Error(`未知混合编辑单元: ${unit.id}`);
}

export function resolveHybridBillableUnits(
  job: Pick<JobRecord, 'anchorStrategy' | 'recipe' | 'workDir'>,
  plan: Pick<JobPlan, 'editShotSpans' | 'referenceShots' | 'director' | 'referenceDurationSec' | 'shots' | 'layerStrategyResolved' | 'layerTracks'>,
  fps?: number,
) {
  const spans = resolveHybridShotSpans(plan);
  const hybridPlan = buildHybridWindowPlan(spans, job.recipe?.shotPolicies, plan.referenceDurationSec, {
    tailLockAfterShot: job.recipe?.tailLockAfterShot,
  });
  if (!isHybridLayeredMux(job, plan) || !job.recipe) {
    return buildHybridBillableUnits(hybridPlan);
  }
  const clipFps = safeFpsFromProbe(fps ?? resolveHybridTemplateFps(job.workDir));
  const visibleLayerIdsByWindow: Record<string, string[]> = {};
  for (const group of hybridPlan.windowGroups) {
    visibleLayerIdsByWindow[group.id] = resolveWindowVisibleLayers({
      group,
      entries: hybridPlan.entries,
      layers: job.recipe.layers,
      layerTracks: plan.layerTracks,
      fps: clipFps,
    }).map((l) => l.id);
  }
  return buildHybridBillableUnits(hybridPlan, {
    layers: job.recipe.layers,
    visibleLayerIdsByWindow,
  });
}

export function buildHybridEstimateOptions(job: JobRecord, plan: JobPlan): {
  sourceEdit: true;
  editNarration: true;
  editWindows: ReturnType<typeof buildHybridBillableUnits>;
} {
  return {
    sourceEdit: true,
    editNarration: true,
    editWindows: resolveHybridBillableUnits(job, plan),
  };
}

function buildReshootPrompt(
  topic: string,
  basePrompt: string,
  entry: HybridTimelineEntry,
  cue: string | undefined,
  totalUnits: number,
  voiceMode: JobRecord['voiceMode'],
): string {
  const segTag = totalUnits > 1 ? `【AI 重拍 · 第 ${entry.shotIndex + 1} 镜】` : '';
  const cleanedSourcePrompt = basePrompt
    .replace(/^编辑视频\d+[，,。:：\s]*/gm, '')
    .replace(/将指定人物或物品替换成图片\d+中的主体[。，,\s]*/g, '')
    .replace(/各镜保持目标外观一致，保留原视频的构图、切点、运镜、动作方向、遮挡关系和时长。只改变指定主体，不添加字幕或水印。/g, '')
    .trim();
  const body = cleanedSourcePrompt || topic.trim() || '根据首帧参考图自然生成镜头画面。';
  const parts = [
    segTag,
    body,
    cue?.trim() ? `镜头动作参考：${cue.trim()}` : '',
    totalUnits > 1 ? '保持与其余分段完全一致的人物脸型/发型/眼镜、服装配色、商品包装文字与色温光影。' : '',
    voiceMode === 'clone_narration' ? '无口播台词，无字幕，无水印。' : '无字幕，无水印。',
  ].filter(Boolean);
  return parts.join('\n');
}

export function validateHybridPlanConstraints(
  job: JobRecord,
  plan: JobPlan,
  fps?: number,
): { hybridPlan: HybridWindowPlan; refClipAbs: string; brollPathByShot: Record<number, string> } {
  validateSourceEditInputBinding(job, plan, { allowHybridDuration: true });
  if (isHybridLayeredMux(job, plan) && job.recipe) {
    const clipFps = safeFpsFromProbe(fps ?? resolveHybridTemplateFps(job.workDir));
    const missingTrack = job.recipe.layers.find((l) => !plan.layerTracks?.[l.id]);
    if (missingTrack) {
      throw new Error(`图层「${missingTrack.label}」缺少跟踪轨迹，请返回步骤①框选并重新分析（或切换为「单次多图联合编辑」）。`);
    }
    const fpsMismatch = job.recipe.layers.find((l) => plan.layerTracks?.[l.id]?.fps !== clipFps);
    if (fpsMismatch) {
      throw new Error(`图层「${fpsMismatch.label}」跟踪帧率与成片帧率（${clipFps}fps）不一致，请返回步骤①重新分析。`);
    }
  }
  const refClipAbs = resolveValidatedFileInside(job.workDir, effectiveSourceClipRel(job));
  if (!refClipAbs) {
    throw new Error('缺少可用的裁切原片，请重新分析。');
  }
  const spans = resolveHybridShotSpans(plan);
  const hybridPlan = buildHybridWindowPlan(spans, job.recipe?.shotPolicies, plan.referenceDurationSec, {
    tailLockAfterShot: job.recipe?.tailLockAfterShot,
  });
  if (hybridPlan.sourceDurationSec > MAX_HYBRID_TOTAL_SEC + 1e-6) {
    throw new Error(`原片时长 ${hybridPlan.sourceDurationSec.toFixed(1)}s 超过混合编排上限 ${MAX_HYBRID_TOTAL_SEC}s，请先裁切至 60s 以内。`);
  }
  if (hybridPlan.entries.length === 0) {
    throw new Error('未检测到可用镜头区间，请重新分析后再生成。');
  }
  if (hybridPlan.oversizeShots.length > 0) {
    throw new Error(
      `第 ${hybridPlan.oversizeShots.map((i) => i + 1).join('、')} 镜连续局部编辑时长超过 ${MAX_EDIT_WINDOW_SEC}s；请改选「AI 重拍」或先拆分片段。`,
    );
  }
  for (const group of hybridPlan.windowGroups) {
    if (group.editDurationSec < MIN_EDIT_WINDOW_SEC - 1e-6 || group.editDurationSec > MAX_EDIT_WINDOW_SEC + 1e-6) {
      throw new Error(
        `局部编辑段 ${group.id}（${group.editDurationSec.toFixed(2)}s）不在模型要求的 ${MIN_EDIT_WINDOW_SEC}–${MAX_EDIT_WINDOW_SEC}s 范围内，请调整镜头策略或时长。`,
      );
    }
  }
  const brollPathByShot: Record<number, string> = {};
  const assetById = new Map((job.assets ?? []).map((a) => [a.id, a]));
  for (const entry of hybridPlan.entries) {
    if (entry.policy === 'ai_reshoot' && entry.durationSec > MAX_EDIT_WINDOW_SEC + 1e-6) {
      throw new Error(
        `第 ${entry.shotIndex + 1} 镜时长 ${entry.durationSec.toFixed(2)}s 超过 AI 重拍单段上限 ${MAX_EDIT_WINDOW_SEC}s，请先拆分片段。`,
      );
    }
    if (entry.policy === 'user_broll_replace') {
      const asset = entry.brollAssetId ? assetById.get(entry.brollAssetId) : undefined;
      if (!asset || asset.role !== 'broll_video') {
        throw new Error(`第 ${entry.shotIndex + 1} 镜设为「替换实拍素材」，但尚未上传或关联有效的 B-roll 视频。`);
      }
      const abs = resolveValidatedFileInside(job.workDir, asset.relPath);
      if (!abs) {
        throw new Error(`第 ${entry.shotIndex + 1} 镜关联的实拍素材文件缺失或非法，请重新上传。`);
      }
      brollPathByShot[entry.shotIndex] = abs;
    }
  }
  return { hybridPlan, refClipAbs, brollPathByShot };
}

function classifyUnitCache(params: {
  outPath: string;
  fpFile: string;
  fp: string;
  reqHash: string;
  redoIds: ReadonlySet<string>;
  unitId: string;
}): Pick<HybridExecutionUnit, 'cacheState' | 'resumeTargetPath' | 'staleNotice' | 'stagingPath'> {
  const { outPath, fpFile, fp, reqHash, redoIds, unitId } = params;
  const stagingPath = `${outPath}.redo-${fp}.mp4`;
  const stagingState = inspectEditSidecar(`${stagingPath}.maas-job.json`, reqHash);
  const mainState = inspectEditSidecar(`${outPath}.maas-job.json`, reqHash);
  if (stagingState === 'corrupt' || stagingState === 'mismatched') {
    throw new Error(`分段「${unitId}」的未完结回执损坏或状态不明，已阻止重复扣费。请先核对平台账单或清理回执后重试。`);
  }
  if (mainState === 'corrupt') {
    throw new Error(`分段「${unitId}」的历史回执损坏或状态不明，已阻止重复扣费。请先核对平台账单或清理回执后重试。`);
  }
  if (stagingState === 'matching') {
    return { cacheState: 'resumable_sidecar', resumeTargetPath: stagingPath, stagingPath };
  }
  if (mainState === 'matching') {
    return { cacheState: 'resumable_sidecar', resumeTargetPath: outPath, stagingPath };
  }
  const diskHit =
    !redoIds.has(unitId) &&
    existsSync(outPath) &&
    statSync(outPath).size > 0 &&
    existsSync(fpFile) &&
    readFileSync(fpFile, 'utf8').trim() === fp;
  if (diskHit) {
    return { cacheState: 'disk', stagingPath };
  }
  const staleNotice =
    mainState === 'mismatched'
      ? `分段「${unitId}」检测到不同参数的旧回执，继续将单独提交并保留旧回执，请留意平台账单。`
      : undefined;
  return { cacheState: 'generate', stagingPath, ...(staleNotice ? { staleNotice } : {}) };
}

export function resolveHybridTemplateFps(workDir: string): number {
  try {
    const raw = JSON.parse(readFileSync(join(workDir, 'template/template.json'), 'utf8')) as {
      canvas?: { fps?: number };
    };
    return safeFpsFromProbe(raw?.canvas?.fps);
  } catch {
    return safeFpsFromProbe(undefined);
  }
}

async function ensureWindowClip(params: {
  refClipAbs: string;
  refClipSha256: string;
  outAbs: string;
  fromSec: number;
  toSec: number;
  fps: number;
  targetFrames: number;
  ffmpegBin: string;
  runner: ChildRunner;
  options: Parameters<typeof clipWindowRange>[0]['options'];
}): Promise<string> {
  const keyFile = `${params.outAbs}.key`;
  const key = sha256Json({
    refClipSha256: params.refClipSha256,
    fromSec: params.fromSec,
    toSec: params.toSec,
    fps: params.fps,
    targetFrames: params.targetFrames,
    spec: 'hybrid-win-v3',
  });
  if (
    existsSync(params.outAbs) &&
    statSync(params.outAbs).size > 0 &&
    existsSync(keyFile) &&
    readFileSync(keyFile, 'utf8').trim() === key
  ) {
    return params.outAbs;
  }
  const cut = await clipWindowRange({
    srcClipAbs: params.refClipAbs,
    outAbs: params.outAbs,
    fromSec: params.fromSec,
    toSec: params.toSec,
    fps: params.fps,
    targetFrames: params.targetFrames,
    ffmpegBin: params.ffmpegBin,
    runner: params.runner,
    options: params.options,
  });
  if (!cut.ok) {
    throw new Error(`切分编辑窗口失败: ${cut.error || '未知错误'}`);
  }
  mkdirSync(dirname(keyFile), { recursive: true });
  writeFileSync(keyFile, key, { mode: 0o600 });
  return params.outAbs;
}

export async function buildHybridExecutionPlan(params: {
  job: JobRecord;
  plan: JobPlan;
  config: ResolvedWorkbenchConfig;
  maxGatewayImages?: number | null;
  redoUnitIds?: readonly string[];
  fps?: number;
  dubAudioAbs?: string;
  dubAudioSha256?: string;
  ffmpegBin: string;
  runner: ChildRunner;
  options: Parameters<typeof clipWindowRange>[0]['options'];
}): Promise<HybridExecutionPlan> {
  const { job, plan, config, ffmpegBin, runner, options } = params;
  const clipFps = safeFpsFromProbe(params.fps ?? resolveHybridTemplateFps(job.workDir));
  const maxGatewayImages = params.maxGatewayImages ?? null;
  const redoIds = new Set(params.redoUnitIds ?? []);
  const useDubAudio = Boolean(
    params.dubAudioAbs &&
      existsSync(params.dubAudioAbs) &&
      supportsAudioDrivenFieldGuards() &&
      job.voiceMode === 'clone_narration' &&
      job.recipe?.audioMix.mode !== 'keep_original' &&
      job.recipe?.audioMix.lipSyncMode !== 'off',
  );
  const dubAudioSha256 =
    useDubAudio && params.dubAudioAbs ? params.dubAudioSha256 ?? sha256File(params.dubAudioAbs) : undefined;
  const { hybridPlan, refClipAbs, brollPathByShot } = validateHybridPlanConstraints(job, plan, clipFps);
  const refClipSha256 = sha256File(refClipAbs);
  const basePrompt = plan.shots[0]?.prompt?.trim() || job.topic.trim();
  const aspect = plan.aspect || plan.shots[0]?.aspect || '9:16';
  const model = job.models.video || config.defaults.video;
  const resolution = job.models.videoResolution || config.defaults.videoResolution;
  const hybridDir = join(job.workDir, 'project/assets/hybrid');
  const inputsDir = join(job.workDir, 'inputs');
  mkdirSync(hybridDir, { recursive: true });
  mkdirSync(inputsDir, { recursive: true });

  const targetAssets = resolveEditTargetAssets(job);
  const rawImagePaths = targetAssets.map((a) => resolveValidatedFileInside(job.workDir, a.relPath)).filter((p): p is string => Boolean(p));
  if (rawImagePaths.length !== targetAssets.length || rawImagePaths.length === 0) {
    throw new Error('目标参考图文件缺失或非法，请重新上传。');
  }
  const isJointMultiLayer = Boolean(
    job.recipe && job.recipe.layers.length > 1 && plan.layerStrategyResolved === 'joint_single_call',
  );
  const isLayeredMultiWindow = isHybridLayeredMux(job, plan);
  const preparedImages = !isLayeredMultiWindow
    ? await prepareLayerReferenceImages({
        imagePaths: rawImagePaths,
        maxGatewayImages: isJointMultiLayer ? null : maxGatewayImages,
        ...(isJointMultiLayer ? { maxImages: rawImagePaths.length } : {}),
        workDir: job.workDir,
        ffmpeg: ffmpegBin,
        runner,
        options,
      })
    : { images: [rawImagePaths[0]!], stitched: false };

  const billableTotal =
    hybridPlan.windowGroups.length + hybridPlan.entries.filter((e) => e.policy === 'ai_reshoot').length;
  const spanCueByShot = new Map<number, string>();
  for (const s of resolveHybridShotSpans(plan)) {
    if (s.cue) spanCueByShot.set(s.shotIndex, s.cue);
  }

  const units: HybridExecutionUnit[] = [];
  const srcWindowPathByGroupId: Record<string, string> = {};
  const dubWindowPathByGroupId: Record<string, string> = {};
  const dubReshootPathByShot: Record<number, string> = {};
  const preparedByLayerId = new Map<string, string[]>();
  if (isLayeredMultiWindow && job.recipe) {
    for (const layer of job.recipe.layers) {
      const layerRaw = resolveLayerImagePaths(job, layer);
      const validRaw = layerRaw.filter((p) => existsSync(p));
      if (validRaw.length === 0) {
        throw new Error(`图层「${layer.label}」参考图缺失或非法，请重新上传。`);
      }
      const prep = await prepareLayerReferenceImages({
        imagePaths: validRaw,
        maxGatewayImages,
        workDir: job.workDir,
        ffmpeg: ffmpegBin,
        runner,
        options,
      });
      preparedByLayerId.set(layer.id, prep.images);
    }
  }

  for (const group of hybridPlan.windowGroups) {
    const windowFrames = Math.max(3, Math.round(group.editDurationSec * clipFps));
    const srcWindowPath = await ensureWindowClip({
      refClipAbs,
      refClipSha256,
      outAbs: join(hybridDir, `src-${group.id}.mp4`),
      fromSec: group.editFromSec,
      toSec: group.editToSec,
      fps: clipFps,
      targetFrames: windowFrames,
      ffmpegBin,
      runner,
      options,
    });
    srcWindowPathByGroupId[group.id] = srcWindowPath;
    const groupHasSpeaking = hybridPlan.entries.some(
      (e) => group.shotIndices.includes(e.shotIndex) && e.speakingOnCamera,
    );
    let windowDubAudioAbs: string | undefined;
    if (useDubAudio && groupHasSpeaking && params.dubAudioAbs && dubAudioSha256) {
      windowDubAudioAbs = await sliceDubAudioForWindow({
        dubAudioAbs: params.dubAudioAbs,
        dubAudioSha256,
        outAbs: join(hybridDir, `dub-${group.id}.wav`),
        fromSec: group.editFromSec,
        toSec: group.editToSec,
        ffmpegBin,
        runner,
        options,
      });
      dubWindowPathByGroupId[group.id] = windowDubAudioAbs;
    }
    const seconds = Math.max(MIN_EDIT_WINDOW_SEC, Math.min(MAX_EDIT_WINDOW_SEC, Math.ceil(group.editDurationSec)));
    const groupLabel =
      group.shotIndices.length === 1
        ? `局部编辑 第 ${group.shotIndices[0]! + 1} 镜`
        : `局部编辑 ${group.id}（第 ${group.shotIndices.map((i) => i + 1).join('、')} 镜）`;

    if (isLayeredMultiWindow && job.recipe) {
      const visibleLayers = resolveWindowVisibleLayers({
        group,
        entries: hybridPlan.entries,
        layers: job.recipe.layers,
        layerTracks: plan.layerTracks,
        fps: clipFps,
      });
      // 0 visible layers -> straight original window passthrough (no paid unit emitted).
      for (const layer of visibleLayers) {
        const unitId = `${group.id}::${layer.id}`;
        const fileSlug = hybridUnitFileSlug(unitId);
        const promptTrack = sliceEditTrackForWindow(plan.layerTracks?.[layer.id], group);
        const slicedTrack = sliceEditTrackForWindow(plan.layerTracks?.[layer.id], group, {
          stripSeedFlags: true,
          maxFrames: windowFrames,
        });
        const layerBase = applyShotHookOverride(
          plan.layerPrompts?.[layer.id] ?? basePrompt,
          resolveGroupShotOverride(group, job.recipe?.shotPolicies),
        );
        const targetKind = isPersonLayerKind(layer.kind) ? 'person' : 'object';
        const windowPromptBase = sourceEditPrompt(targetKind, layerBase, promptTrack);
        const prompt = applyCrossWindowConsistencyPrompt(windowPromptBase, group, billableTotal);
        const layerImages = preparedByLayerId.get(layer.id) ?? preparedImages.images;
        const layerAudioDrive = Boolean(windowDubAudioAbs && isPersonLayerKind(layer.kind));
        const edit: EditPayload = layerAudioDrive && windowDubAudioAbs
          ? {
              prompt,
              seconds,
              aspect,
              audio: true,
              videos: [srcWindowPath],
              images: layerImages,
              audios: [windowDubAudioAbs],
            }
          : {
              prompt,
              seconds,
              aspect,
              audio: false,
              videos: [srcWindowPath],
              images: layerImages,
            };
        const outPath = join(hybridDir, `out-${fileSlug}.mp4`);
        const fpFile = `${outPath}.workbench-req.sha256`;
        const reqPath = join(inputsDir, `req-hybrid-${fileSlug}.json`);
        const fp = computeHybridUnitFp({
          baseUrl: config.baseUrl,
          model,
          resolution,
          voiceMode: job.voiceMode,
          kind: 'local_edit_window',
          layerId: layer.id,
          editInputKey: plan.editInputKey,
          srcWindowSha256: sha256File(srcWindowPath),
          images: edit.images,
          prompt: edit.prompt,
          seconds: edit.seconds,
          aspect: edit.aspect,
          audio: edit.audio,
          audios: edit.audios,
        });
        const reqHash = editGeneratorReqHash(model, resolution, edit, config);
        const cache = classifyUnitCache({ outPath, fpFile, fp, reqHash, redoIds, unitId });
        units.push({
          id: unitId,
          windowId: group.id,
          layerId: layer.id,
          layerSpec: layer,
          ...(slicedTrack ? { slicedTrack } : {}),
          label: `${groupLabel} · ${layer.label}`,
          kind: 'local_edit_window',
          outPath,
          reqPath,
          fpFile,
          fp,
          ...cache,
          windowGroup: group,
          srcWindowPath,
          edit,
        });
      }
      continue;
    }

    const effectiveBasePrompt = applyShotHookOverride(
      basePrompt,
      resolveGroupShotOverride(group, job.recipe?.shotPolicies),
    );
    const windowPromptBase = isJointMultiLayer
      ? effectiveBasePrompt
      : sourceEditPrompt(job.editTarget, effectiveBasePrompt, sliceEditTrackForWindow(plan.editTrack, group));
    const prompt = applyCrossWindowConsistencyPrompt(windowPromptBase, group, billableTotal);
    const slicedTrack = !isJointMultiLayer
      ? sliceEditTrackForWindow(plan.editTrack, group, { stripSeedFlags: true, maxFrames: windowFrames })
      : undefined;
    const edit: EditPayload = windowDubAudioAbs
      ? {
          prompt,
          seconds,
          aspect,
          audio: true,
          videos: [srcWindowPath],
          images: preparedImages.images,
          audios: [windowDubAudioAbs],
        }
      : {
          prompt,
          seconds,
          aspect,
          audio: false,
          videos: [srcWindowPath],
          images: preparedImages.images,
        };
    const outPath = join(hybridDir, `out-${group.id}.mp4`);
    const fpFile = `${outPath}.workbench-req.sha256`;
    const reqPath = join(inputsDir, `req-hybrid-${group.id}.json`);
    const fp = computeHybridUnitFp({
      baseUrl: config.baseUrl,
      model,
      resolution,
      voiceMode: job.voiceMode,
      kind: 'local_edit_window',
      editInputKey: plan.editInputKey,
      srcWindowSha256: sha256File(srcWindowPath),
      images: edit.images,
      prompt: edit.prompt,
      seconds: edit.seconds,
      aspect: edit.aspect,
      audio: edit.audio,
      audios: edit.audios,
    });
    const reqHash = editGeneratorReqHash(model, resolution, edit, config);
    const cache = classifyUnitCache({ outPath, fpFile, fp, reqHash, redoIds, unitId: group.id });
    units.push({
      id: group.id,
      windowId: group.id,
      ...(slicedTrack ? { slicedTrack } : {}),
      label: groupLabel,
      kind: 'local_edit_window',
      outPath,
      reqPath,
      fpFile,
      fp,
      ...cache,
      windowGroup: group,
      srcWindowPath,
      edit,
    });
  }

  const reshootFirstFrame = preparedImages.images[0];
  for (const entry of hybridPlan.entries) {
    if (entry.policy !== 'ai_reshoot') continue;
    if (isJointMultiLayer && rawImagePaths.length > 1) {
      throw new Error(`第 ${entry.shotIndex + 1} 镜「AI 重拍」仅支持单张首帧图，多图联合编辑请改选「局部编辑」或只保留 1 张参考图。`);
    }
    const id = `reshoot-${entry.shotIndex}`;
    const seconds = Math.max(MIN_EDIT_WINDOW_SEC, Math.min(MAX_EDIT_WINDOW_SEC, Math.ceil(entry.durationSec)));
    const shotPolicyForReshoot = job.recipe?.shotPolicies?.find((p) => p.shotIndex === entry.shotIndex);
    const reshootBasePrompt = applyShotHookOverride(basePrompt, shotPolicyForReshoot);
    const prompt = buildReshootPrompt(
      job.topic,
      reshootBasePrompt,
      entry,
      spanCueByShot.get(entry.shotIndex),
      billableTotal,
      job.voiceMode,
    );
    let reshootDubAudioAbs: string | undefined;
    let reshootFallbackDubAbs: string | undefined;
    if (useDubAudio && entry.speakingOnCamera && params.dubAudioAbs && dubAudioSha256) {
      const slicedReshootDub = await sliceDubAudioForWindow({
        dubAudioAbs: params.dubAudioAbs,
        dubAudioSha256,
        outAbs: join(hybridDir, `dub-${id}.wav`),
        fromSec: entry.fromSec,
        toSec: entry.toSec,
        ffmpegBin,
        runner,
        options,
      });
      if (!reshootFirstFrame) {
        reshootDubAudioAbs = slicedReshootDub;
      } else {
        // gen.mjs forbids combining firstFrame with reference_audios; attach aligned dub audio post-generation.
        reshootFallbackDubAbs = slicedReshootDub;
        dubReshootPathByShot[entry.shotIndex] = slicedReshootDub;
      }
    }
    const audio = reshootDubAudioAbs ? true : job.voiceMode !== 'clone_narration';
    const reshoot = {
      prompt,
      seconds,
      aspect,
      audio,
      ...(reshootFirstFrame ? { firstFrame: reshootFirstFrame } : {}),
      ...(reshootDubAudioAbs ? { audios: [reshootDubAudioAbs] } : {}),
    };
    const outPath = join(hybridDir, `out-${id}.mp4`);
    const fpFile = `${outPath}.workbench-req.sha256`;
    const reqPath = join(inputsDir, `req-hybrid-${id}.json`);
    const fp = computeHybridUnitFp({
      baseUrl: config.baseUrl,
      model,
      resolution,
      voiceMode: job.voiceMode,
      kind: 'ai_reshoot',
      editInputKey: plan.editInputKey,
      firstFrame: reshootFirstFrame ?? null,
      prompt: reshoot.prompt,
      seconds: reshoot.seconds,
      aspect: reshoot.aspect,
      audio: reshoot.audio,
      audios: reshoot.audios,
    });
    const reqHash = reshootGeneratorReqHash(model, resolution, reshoot, config);
    const cache = classifyUnitCache({ outPath, fpFile, fp, reqHash, redoIds, unitId: id });
    const reshootNotice = reshootFallbackDubAbs
      ? [cache.staleNotice, `第 ${entry.shotIndex + 1} 镜含首帧图，不支持直传 reference_audios，将合入对齐目标配音音轨。`]
          .filter(Boolean)
          .join(' ')
      : cache.staleNotice;
    units.push({
      id,
      label: `AI 重拍 第 ${entry.shotIndex + 1} 镜`,
      kind: 'ai_reshoot',
      outPath,
      reqPath,
      fpFile,
      fp,
      ...cache,
      ...(reshootNotice ? { staleNotice: reshootNotice } : {}),
      entry,
      reshoot,
    });
  }

  return { hybridPlan, refClipAbs, units, srcWindowPathByGroupId, dubWindowPathByGroupId, dubReshootPathByShot, brollPathByShot, maxGatewayImages, isLayeredMultiWindow };
}

async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let nextIdx = 0;
  let firstError: unknown;
  const runWorker = async () => {
    while (nextIdx < items.length && firstError === undefined) {
      const idx = nextIdx++;
      try {
        await worker(items[idx]!);
      } catch (err) {
        if (firstError === undefined) firstError = err;
      }
    }
  };
  const workers = Array.from({ length: Math.min(limit, items.length) }, () => runWorker());
  await Promise.all(workers);
  if (firstError !== undefined) throw firstError;
}

export async function executeHybridWindows(params: {
  job: JobRecord;
  plan: JobPlan;
  config: ResolvedWorkbenchConfig;
  approval?: EditApproval;
  redoUnitIds?: readonly string[];
  outAbs: string;
  width: number;
  height: number;
  fps: number;
  ffmpegBin: string;
  runner: ChildRunner;
  genEnv: NodeJS.ProcessEnv;
  ffmpegEnv: NodeJS.ProcessEnv;
  signal: AbortSignal;
  checkJobAlive?: () => boolean;
  onRenderStart?: () => void;
  onLog?: (level: 'info' | 'warn' | 'error', stage: 'video_gen' | 'render', message: string) => void;
  db?: WorkbenchDb;
  budgetLimits?: BudgetLimits;
}): Promise<{
  totalDurationSec: number;
  windowCount: number;
  reshootCount: number;
  zeroFeeCount: number;
  deletedMidGen: boolean;
  artifacts: NonNullable<JobResult['layerArtifacts']>;
  portraitFrames?: {
    adapted: number;
    total: number;
    fps: number;
    risks?: PortraitRisk[];
    crossWindowIdentity?: CrossWindowIdentityReport;
  };
}> {
  const { job, plan, config, approval, redoUnitIds, outAbs, width, height, fps, ffmpegBin, runner, genEnv, ffmpegEnv, signal, checkJobAlive, onRenderStart, onLog, db, budgetLimits } = params;
  const clipFps = safeFpsFromProbe(fps);
  const execPlan = await buildHybridExecutionPlan({
    job,
    plan,
    config,
    maxGatewayImages: approval?.maxGatewayImages,
    redoUnitIds,
    fps: clipFps,
    ...(approval?.lipSyncRoute === 'audio_driven_edit' && approval.dubAudioAbs
      ? { dubAudioAbs: approval.dubAudioAbs, dubAudioSha256: approval.dubAudioSha256 }
      : {}),
    ffmpegBin,
    runner,
    options: { cwd: job.workDir, env: ffmpegEnv, signal, redact: config.apiKey },
  });

  const artifacts: NonNullable<JobResult['layerArtifacts']> = {};
  const toRun = execPlan.units.filter((u) => u.cacheState !== 'disk');
  for (const u of execPlan.units) {
    if (u.cacheState === 'disk') {
      artifacts[u.id] = { label: u.label, sha256: existsSync(u.outPath) ? sha256File(u.outPath) : undefined, status: 'done' };
      onLog?.('info', 'video_gen', `「${u.label}」命中本地缓存，跳过重复生成。`);
    }
  }

  // Validate quotes upfront before dispatching any concurrent paid worker.
  for (const unit of toRun) {
    const isResumeOnly = unit.cacheState === 'resumable_sidecar' || approval?.mode === 'cached';
    if (!isResumeOnly && approval?.mode === 'quoted' && !approval.layerQuotes?.[unit.id]) {
      throw new Error(`「${unit.label}」缺少已确认的模型报价，请重新预检。`);
    }
  }

  const genAc = new AbortController();
  const onOuterAbort = () => genAc.abort();
  signal.throwIfAborted();
  signal.addEventListener('abort', onOuterAbort, { once: true });
  let deletedMidGen = false;

  try {
    await runWithConcurrency(toRun, MAX_HYBRID_CONCURRENCY, async (unit) => {
      signal.throwIfAborted();
      if (checkJobAlive && !checkJobAlive()) {
        deletedMidGen = true;
        genAc.abort();
        throw new Error('任务已删除，中止混合窗口生成。');
      }
      const isResumeOnly = unit.cacheState === 'resumable_sidecar' || approval?.mode === 'cached';
      const quote: BoundQuote | undefined =
        !isResumeOnly && approval?.mode === 'quoted' ? approval.layerQuotes?.[unit.id] : undefined;
      if (!isResumeOnly && approval?.mode === 'quoted' && !quote) {
        throw new Error(`「${unit.label}」缺少已确认的模型报价，请重新预检。`);
      }
      const payload: Record<string, unknown> =
        unit.kind === 'local_edit_window' && unit.edit
          ? {
              prompt: unit.edit.prompt,
              seconds: unit.edit.seconds,
              aspect: unit.edit.aspect,
              audio: unit.edit.audio === true,
              videos: unit.edit.videos,
              images: unit.edit.images,
              ...(unit.edit.audios?.length ? { audios: unit.edit.audios } : {}),
              ...(isResumeOnly ? { resumeOnly: true } : {}),
              ...(quote ? { maasQuote: quote } : {}),
            }
          : unit.reshoot
            ? {
                prompt: unit.reshoot.prompt,
                seconds: unit.reshoot.seconds,
                aspect: unit.reshoot.aspect,
                audio: unit.reshoot.audio,
                ...(unit.reshoot.firstFrame ? { firstFrame: unit.reshoot.firstFrame } : {}),
                ...(unit.reshoot.audios?.length ? { audios: unit.reshoot.audios } : {}),
                ...(isResumeOnly ? { resumeOnly: true } : {}),
                ...(quote ? { maasQuote: quote } : {}),
              }
            : (() => {
                throw new Error(`未知混合编辑单元: ${unit.id}`);
              })();

      mkdirSync(dirname(unit.reqPath), { recursive: true });
      writeFileSync(unit.reqPath, JSON.stringify(payload, null, 2), { mode: 0o600 });
      const dest =
        unit.cacheState === 'resumable_sidecar' && unit.resumeTargetPath
          ? unit.resumeTargetPath
          : existsSync(unit.outPath) || unit.staleNotice
            ? unit.stagingPath
            : unit.outPath;

      onLog?.(
        'info',
        'video_gen',
        isResumeOnly ? `续取「${unit.label}」已有远端任务...` : `提交「${unit.label}」生成...`,
      );
      const quoteMeta = !isResumeOnly
        ? approval?.budgetQuotes?.find((q) => q.unitId === `hybrid:${unit.id}`)
        : undefined;
      const reservation =
        !isResumeOnly && db
          ? db.reserveBudgetBatch(
              [
                {
                  jobId: job.id,
                  unitId: `hybrid:${unit.id}`,
                  quoteId: quoteMeta?.quoteId ?? quote?.id ?? null,
                  amount: quoteMeta ? quoteMeta.amount : null,
                  currency: quoteMeta ? quoteMeta.currency : null,
                  billableUnits: 1,
                },
              ],
              budgetLimits,
            )[0]
          : undefined;
      let settled = false;
      try {
        const res = await runner(
          process.execPath,
          [config.tools.genAdapterPath, 'video', unit.reqPath, dest],
          { cwd: job.workDir, env: genEnv, signal: genAc.signal, redact: config.apiKey },
        );
        const produced = res.code === 0 && existsSync(dest) && statSync(dest).size > 0;
        if (produced) {
          if (dest !== unit.outPath) renameSync(dest, unit.outPath);
          atomicWriteFsync(unit.fpFile, unit.fp, 0o600);
          if (reservation && db) {
            db.settleBudgetReservation(reservation.id, 'committed');
            settled = true;
          }
          artifacts[unit.id] = { label: unit.label, sha256: sha256File(unit.outPath), status: 'done' };
        }
        genAc.signal.throwIfAborted();
        if (!produced) {
          if (reservation && db && !settled) {
            const definiteNoCharge = res.code !== 0 && isDefiniteNoChargeFailure(res);
            db.settleBudgetReservation(reservation.id, definiteNoCharge ? 'released' : 'orphaned_unknown');
            settled = true;
          }
          artifacts[unit.id] = { label: unit.label, status: 'failed' };
          throw new Error(`「${unit.label}」生成失败: ${res.stderr || res.stdout.slice(-300)}`);
        }
        onLog?.('info', 'video_gen', `「${unit.label}」生成完成。`);
      } catch (err) {
        if (reservation && db && !settled) {
          db.settleBudgetReservation(reservation.id, 'orphaned_unknown');
          settled = true;
        }
        throw err;
      } finally {
        if (dest !== unit.outPath) rmSync(dest, { force: true });
      }
    });
  } catch (err) {
    if (deletedMidGen) {
      db?.releaseJobReservedBudget(job.id);
      return {
        totalDurationSec: 0,
        windowCount: execPlan.hybridPlan.windowGroups.length,
        reshootCount: execPlan.hybridPlan.aiReshootShotCount,
        zeroFeeCount: execPlan.hybridPlan.zeroFeeShotCount,
        deletedMidGen: true,
        artifacts,
      };
    }
    throw err;
  } finally {
    signal.removeEventListener('abort', onOuterAbort);
  }

  signal.throwIfAborted();
  onRenderStart?.();

  const hybridDir = join(job.workDir, 'project/assets/hybrid');
  mkdirSync(hybridDir, { recursive: true });
  const unitById = new Map(execPlan.units.map((u) => [u.id, u]));
  const ffmpegOpts = { cwd: job.workDir, env: ffmpegEnv, signal, redact: config.apiKey };
  const segments: HybridSegmentInput[] = [];
  const tempFiles: string[] = [];
  const windowOutputByGroupId = new Map<string, string>();
  const windowFellBackByGroupId = new Map<string, boolean>();
  const allRisks: PortraitRisk[] = [];
  let totalPortraitAdapted = 0;
  let totalPortraitFrames = 0;
  let sawPortraitWindow = false;
  const identityProbes: CrossWindowSegmentProbe[] = [];
  const windowProbeMetaByGroupId = new Map<string, { redoUnitId: string; hasPerson: boolean }>();

  try {
    // 1. Per-window local compositing (0 layers passthrough / 1 layer muxEdit / >=2 layers muxLayers)
    for (const group of execPlan.hybridPlan.windowGroups) {
      signal.throwIfAborted();
      const srcWindowAbs = execPlan.srcWindowPathByGroupId[group.id];
      if (!srcWindowAbs || !existsSync(srcWindowAbs)) {
        throw new Error(`局部编辑窗口 ${group.id} 原片缺失。`);
      }
      const groupUnits = execPlan.units.filter((u) => u.kind === 'local_edit_window' && u.windowId === group.id);
      const windowDubAudioAbs = execPlan.dubWindowPathByGroupId[group.id];
      const muxOutAbs = join(hybridDir, `mux-${group.id}-${randomUUID().slice(0, 8)}.mp4`);

      if (execPlan.isLayeredMultiWindow) {
        const presentUnits = groupUnits.filter((u) => u.layerId && u.layerSpec && u.slicedTrack && existsSync(u.outPath));
        const layerInputs: WindowLayerInput[] = presentUnits.map((u) => ({
          unitId: u.id,
          layerId: u.layerId!,
          label: u.layerSpec!.label,
          editedAbs: u.outPath,
          track: u.slicedTrack!,
          zOrder: u.layerSpec!.zOrder,
          portraitEdit: Boolean(
            u.layerSpec!.kind === 'person_head' &&
              config.tools.vision &&
              u.slicedTrack?.segmentation &&
              u.slicedTrack.label === 0,
          ),
          preferEditedAudio: isPersonLayerKind(u.layerSpec!.kind),
        }));
        if (layerInputs.length > 0) tempFiles.push(muxOutAbs);
        const muxRes = await compositeHybridWindow({
          group,
          srcWindowAbs,
          outAbs: muxOutAbs,
          width,
          height,
          fps: clipFps,
          conflictPolicy: job.recipe?.conflictPolicy ?? 'source_wins',
          tools: config.tools,
          ffmpegBin,
          runner,
          options: ffmpegOpts,
          layers: layerInputs,
          ...(windowDubAudioAbs ? { keepEditedAudio: true, audioInputAbs: windowDubAudioAbs } : {}),
          onLog,
        });
        windowOutputByGroupId.set(group.id, muxRes.windowPath);
        windowFellBackByGroupId.set(group.id, muxRes.fellBackToOriginal);
        for (const [uId, adapted] of Object.entries(muxRes.adaptedByUnitId)) {
          if (artifacts[uId]) artifacts[uId]!.adapted = adapted;
        }
        allRisks.push(...muxRes.risks);
        const portraitMuxLayers = layerInputs.filter((l) => l.portraitEdit);
        if (portraitMuxLayers.length > 0) {
          sawPortraitWindow = true;
          for (const pl of portraitMuxLayers) {
            totalPortraitAdapted += muxRes.adaptedByUnitId[pl.unitId] ?? 0;
            totalPortraitFrames += muxRes.windowFrames;
          }
        }
        if (muxRes.windowPath !== srcWindowAbs) {
          const identityPersonUnit = presentUnits.find((u) => isPersonLayerKind(u.layerSpec!.kind));
          const probeUnit = identityPersonUnit ?? presentUnits[0]!;
          windowProbeMetaByGroupId.set(group.id, {
            redoUnitId: probeUnit.id,
            hasPerson: Boolean(identityPersonUnit),
          });
        }
      } else {
        const unit = groupUnits[0];
        if (!unit || !existsSync(unit.outPath)) {
          windowOutputByGroupId.set(group.id, srcWindowAbs);
          windowFellBackByGroupId.set(group.id, true);
          continue;
        }
        const isJointMulti = Boolean(
          job.recipe && job.recipe.layers.length > 1 && plan.layerStrategyResolved === 'joint_single_call',
        );
        const wantsPortraitMux = Boolean(
          plan.portraitEdit &&
            !isJointMulti &&
            unit.slicedTrack &&
            config.tools.vision &&
            unit.slicedTrack.segmentation &&
            unit.slicedTrack.label === 0,
        );
        if (wantsPortraitMux && unit.slicedTrack) {
          tempFiles.push(muxOutAbs);
          const muxRes = await compositeHybridWindow({
            group,
            srcWindowAbs,
            outAbs: muxOutAbs,
            width,
            height,
            fps: clipFps,
            conflictPolicy: 'source_wins',
            tools: config.tools,
            ffmpegBin,
            runner,
            options: ffmpegOpts,
            layers: [
              {
                unitId: unit.id,
                layerId: unit.id,
                label: unit.label,
                editedAbs: unit.outPath,
                track: unit.slicedTrack,
                zOrder: 20,
                portraitEdit: true,
                preferEditedAudio: true,
              },
            ],
            ...(windowDubAudioAbs ? { keepEditedAudio: true, audioInputAbs: windowDubAudioAbs } : {}),
            onLog,
          });
          windowOutputByGroupId.set(group.id, muxRes.windowPath);
          windowFellBackByGroupId.set(group.id, muxRes.fellBackToOriginal);
          if (artifacts[unit.id]) artifacts[unit.id]!.adapted = muxRes.adaptedFrames;
          sawPortraitWindow = true;
          totalPortraitAdapted += muxRes.adaptedFrames;
          totalPortraitFrames += muxRes.windowFrames;
          allRisks.push(...muxRes.risks);
          windowProbeMetaByGroupId.set(group.id, {
            redoUnitId: unit.id,
            hasPerson: true,
          });
        } else {
          windowOutputByGroupId.set(group.id, unit.outPath);
          const hasAnyPerson = job.recipe?.layers.length
            ? job.recipe.layers.some((l) => isPersonLayerKind(l.kind))
            : job.editTarget === 'person';
          windowProbeMetaByGroupId.set(group.id, {
            redoUnitId: unit.id,
            hasPerson: hasAnyPerson,
          });
        }
      }
    }

    // 2. Build timeline segments (trimming padded windows back to content span)
    const groupById = new Map(execPlan.hybridPlan.windowGroups.map((g) => [g.id, g]));
    for (const entry of execPlan.hybridPlan.entries) {
      signal.throwIfAborted();
      if (entry.policy === 'keep_original') {
        const keepPath = join(hybridDir, `keep-${entry.shotIndex}-${randomUUID().slice(0, 8)}.mp4`);
        tempFiles.push(keepPath);
        const cut = await clipWindowRange({
          srcClipAbs: execPlan.refClipAbs,
          outAbs: keepPath,
          fromSec: entry.fromSec,
          toSec: entry.toSec,
          fps: clipFps,
          ffmpegBin,
          runner,
          options: ffmpegOpts,
        });
        if (!cut.ok) throw new Error(`截取第 ${entry.shotIndex + 1} 镜原画面失败: ${cut.error || '未知错误'}`);
        segments.push({ shotIndex: entry.shotIndex, policy: 'keep_original', path: keepPath, targetDurationSec: entry.durationSec });
      } else if (entry.policy === 'user_broll_replace') {
        const brollAbs = execPlan.brollPathByShot[entry.shotIndex];
        if (!brollAbs) throw new Error(`第 ${entry.shotIndex + 1} 镜实拍素材缺失`);
        segments.push({ shotIndex: entry.shotIndex, policy: 'user_broll_replace', path: brollAbs, targetDurationSec: entry.durationSec });
      } else if (entry.policy === 'ai_reshoot') {
        const unit = unitById.get(`reshoot-${entry.shotIndex}`);
        if (!unit || !existsSync(unit.outPath)) throw new Error(`第 ${entry.shotIndex + 1} 镜 AI 重拍结果缺失`);
        const reshootDubAbs = execPlan.dubReshootPathByShot[entry.shotIndex];
        let segPath = unit.outPath;
        if (reshootDubAbs) {
          const muxedReshootPath = join(hybridDir, `seg-reshoot-${entry.shotIndex}-${randomUUID().slice(0, 8)}.mp4`);
          tempFiles.push(muxedReshootPath);
          const muxed = await trimWindowBackToContent({
            editedAbs: unit.outPath,
            outAbs: muxedReshootPath,
            offsetSec: 0,
            durationSec: entry.durationSec,
            width,
            height,
            fps: clipFps,
            muteAudio: false,
            audioFromAbs: reshootDubAbs,
            audioFromSec: 0,
            ffmpegBin,
            runner,
            options: ffmpegOpts,
          });
          if (!muxed.ok) throw new Error(`合入第 ${entry.shotIndex + 1} 镜 AI 重拍目标配音失败: ${muxed.error || '未知错误'}`);
          segPath = muxedReshootPath;
        }
        segments.push({ shotIndex: entry.shotIndex, policy: 'ai_reshoot', path: segPath, targetDurationSec: entry.durationSec });
        identityProbes.push({
          id: unit.id,
          redoUnitId: unit.id,
          pathAbs: segPath,
          fromSec: entry.fromSec,
          toSec: entry.toSec,
          hasPerson: job.recipe?.layers.length
            ? job.recipe.layers.some((l) => isPersonLayerKind(l.kind))
            : job.editTarget === 'person',
        });
      } else {
        const group = entry.windowGroupId ? groupById.get(entry.windowGroupId) : undefined;
        const windowOutPath = group ? windowOutputByGroupId.get(group.id) : undefined;
        if (!group || !windowOutPath || !existsSync(windowOutPath)) {
          throw new Error(`第 ${entry.shotIndex + 1} 镜局部编辑结果缺失`);
        }
        const offsetSec = group.padBeforeSec + Math.max(0, entry.fromSec - group.contentFromSec);
        const trimmedPath = join(hybridDir, `seg-${entry.shotIndex}-${randomUUID().slice(0, 8)}.mp4`);
        const windowDubAudioAbs = execPlan.dubWindowPathByGroupId[group.id];
        let audioOpts: { muteAudio?: boolean; audioFromAbs?: string; audioFromSec?: number };
        if (windowDubAudioAbs) {
          const fellBack = Boolean(windowFellBackByGroupId.get(group.id));
          const winAudio = fellBack
            ? { ok: true, hasAudio: false }
            : await probeMediaSummary(windowOutPath, ffmpegBin, runner, ffmpegOpts);
          audioOpts = winAudio.ok && winAudio.hasAudio
            ? { muteAudio: false }
            : { muteAudio: false, audioFromAbs: windowDubAudioAbs, audioFromSec: offsetSec };
        } else if (job.voiceMode === 'native_host') {
          audioOpts = { audioFromAbs: execPlan.refClipAbs, audioFromSec: entry.fromSec };
        } else {
          audioOpts = { muteAudio: true };
        }
        tempFiles.push(trimmedPath);
        const trimmed = await trimWindowBackToContent({
          editedAbs: windowOutPath,
          outAbs: trimmedPath,
          offsetSec,
          durationSec: entry.durationSec,
          width,
          height,
          fps: clipFps,
          ...audioOpts,
          ffmpegBin,
          runner,
          options: ffmpegOpts,
        });
        if (!trimmed.ok) throw new Error(`裁剪第 ${entry.shotIndex + 1} 镜回片失败: ${trimmed.error || '未知错误'}`);
        segments.push({ shotIndex: entry.shotIndex, policy: 'local_edit', path: trimmedPath, targetDurationSec: entry.durationSec });
        // Probe the trimmed content clip (never padded neighbor frames!).
        const meta = windowProbeMetaByGroupId.get(group.id);
        if (meta) {
          identityProbes.push({
            id: `${group.id}-s${entry.shotIndex}`,
            redoUnitId: meta.redoUnitId,
            pathAbs: trimmedPath,
            fromSec: entry.fromSec,
            toSec: entry.toSec,
            hasPerson: meta.hasPerson,
          });
        }
      }
    }

    // 3. Cross-window scalar cosine identity lock (SFace + CLIP; never writes embeddings or crops).
    const personLayerSpec = job.recipe?.layers.find((l) => isPersonLayerKind(l.kind));
    const assetById = new Map((job.assets ?? []).map((a) => [a.id, a]));
    const personAssetRel = personLayerSpec
      ? personLayerSpec.refAssetIds.map((id) => assetById.get(id)?.relPath).find(Boolean)
        ?? job.assets?.find((a) => a.role === 'person_image')?.relPath
      : resolveEditTargetAssets(job)[0]?.relPath;
    const personAnchor = personAssetRel
      ? resolveValidatedFileInside(job.workDir, personAssetRel) ?? undefined
      : undefined;
    const crossWindowIdentity = await runCrossWindowIdentityLock({
      workDir: job.workDir,
      anchorAbs: personAnchor ?? null,
      probes: identityProbes,
      tools: config.tools,
      runner,
      signal,
    });
    if (crossWindowIdentity.status === 'needs_review' && crossWindowIdentity.flaggedUnitIds.length > 0) {
      onLog?.(
        'warn',
        'render',
        `跨镜身份/外观一致性异常，已标记需复核，建议重跑分段：${crossWindowIdentity.flaggedUnitIds.join('、')}。`,
      );
    }

    const assembled = await assembleHybridTimeline({
      segments,
      outAbs,
      width,
      height,
      fps: clipFps,
      ffmpegBin,
      runner,
      options: ffmpegOpts,
    });
    if (!assembled.ok) throw new Error(`混合时间轴拼接失败: ${assembled.error || '未知错误'}`);
    const totalDurationSec = assembled.totalDurationSec ?? execPlan.hybridPlan.sourceDurationSec;
    onLog?.(
      'info',
      'render',
      `混合多窗口合成完成（局部编辑 ${execPlan.hybridPlan.windowGroups.length} 段 · AI 重拍 ${execPlan.hybridPlan.aiReshootShotCount} 镜 · 零费镜头 ${execPlan.hybridPlan.zeroFeeShotCount} 镜 · 共 ${totalDurationSec.toFixed(2)}s）。`,
    );
    const shouldEmitPortraitFrames =
      sawPortraitWindow || allRisks.length > 0 || crossWindowIdentity.status === 'needs_review' || crossWindowIdentity.status === 'ok';
    return {
      totalDurationSec,
      windowCount: execPlan.hybridPlan.windowGroups.length,
      reshootCount: execPlan.hybridPlan.aiReshootShotCount,
      zeroFeeCount: execPlan.hybridPlan.zeroFeeShotCount,
      deletedMidGen: false,
      artifacts,
      ...(shouldEmitPortraitFrames
        ? {
            portraitFrames: {
              adapted: sawPortraitWindow ? totalPortraitAdapted : Math.round(totalDurationSec * clipFps),
              total: sawPortraitWindow ? totalPortraitFrames : Math.round(totalDurationSec * clipFps),
              fps: clipFps,
              ...(allRisks.length > 0 ? { risks: allRisks } : {}),
              crossWindowIdentity,
            },
          }
        : {}),
    };
  } finally {
    for (const file of tempFiles) rmSync(file, { force: true });
  }
}
