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
  MAX_EDIT_WINDOW_SEC,
  MAX_HYBRID_TOTAL_SEC,
  MIN_EDIT_WINDOW_SEC,
  resolveHybridShotSpans,
  type HybridTimelineEntry,
  type HybridWindowGroup,
  type HybridWindowPlan,
} from '../shared/hybrid-plan.ts';
import { sourceEditPrompt, type BudgetLimits, type EditTrack, type JobPlan, type JobRecord, type JobResult } from '../shared/types.ts';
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
import { sha256File } from './file-hash.ts';
import { normalizeMaasBaseUrl } from './maas-client.ts';
import type { ChildRunner } from './pipeline.ts';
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

function reshootGeneratorReqHash(
  model: string,
  resolution: string,
  payload: { prompt: string; seconds: number; aspect: string; audio: boolean; firstFrame?: string },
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
    audios: null,
  }).slice(0, 16);
}

function encodeFirstFrameBody(model: string, resolution: string, payload: {
  prompt: string;
  seconds: number;
  aspect: string;
  audio: boolean;
  firstFrame?: string;
}, previewOnly: boolean): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: model.trim(),
    prompt: payload.prompt,
    duration: payload.seconds,
    resolution: resolution.trim() || '720P',
    generate_audio: payload.audio !== false,
    ...(payload.aspect && payload.aspect !== 'adaptive' ? { ratio: payload.aspect } : {}),
  };
  if (payload.firstFrame) {
    if (previewOnly) {
      body.first_frame_image = 'preview';
    } else {
      const env = process.env;
      const limit = (raw: string | undefined, fallback: number) =>
        Number.isFinite(Number(raw)) && Number(raw) > 0 ? Math.floor(Number(raw)) : fallback;
      const single = limit(env.POPOST_MEDIA_MAX_UPLOAD_BYTES, 100 * 1024 * 1024);
      const total = limit(env.POPOST_MEDIA_MAX_TOTAL_UPLOAD_BYTES, 120 * 1024 * 1024);
      const mime = IMAGE_MIME.get(extname(payload.firstFrame).toLowerCase());
      if (!mime) throw new Error('AI 重拍首帧图格式不支持，请上传 JPG/PNG/WebP。');
      const size = statSync(payload.firstFrame).size;
      if (size > single) throw new Error('AI 重拍首帧图超过上传限制，请压缩后重新预检。');
      const prefix = `data:${mime};base64,`;
      if (prefix.length + 4 * Math.ceil(size / 3) > total) {
        throw new Error('AI 重拍首帧图编码后超过上传限制，请压缩后重新预检。');
      }
      body.first_frame_image = prefix + readFileSync(payload.firstFrame, 'base64');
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
  entry?: HybridTimelineEntry;
  srcWindowPath?: string;
  edit?: EditPayload;
  reshoot?: {
    prompt: string;
    seconds: number;
    aspect: string;
    audio: boolean;
    firstFrame?: string;
  };
}

export interface HybridExecutionPlan {
  hybridPlan: HybridWindowPlan;
  refClipAbs: string;
  units: HybridExecutionUnit[];
  brollPathByShot: Record<number, string>;
  maxGatewayImages: number | null;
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
    return {
      model,
      prompt: unit.edit.prompt,
      duration: unit.edit.seconds,
      resolution,
      generate_audio: unit.edit.audio !== false,
      ...(unit.edit.aspect && unit.edit.aspect !== 'adaptive' ? { ratio: unit.edit.aspect } : {}),
      reference_images: unit.edit.images.map(() => 'preview'),
      reference_videos: unit.edit.videos.map(() => 'preview'),
    };
  }
  if (unit.kind === 'ai_reshoot' && unit.reshoot) {
    return encodeFirstFrameBody(model, resolution, unit.reshoot, true);
  }
  throw new Error(`未知混合编辑单元: ${unit.id}`);
}

export function buildHybridEstimateOptions(job: JobRecord, plan: JobPlan): {
  sourceEdit: true;
  editNarration: true;
  editWindows: ReturnType<typeof buildHybridBillableUnits>;
} {
  const spans = resolveHybridShotSpans(plan);
  const hybridPlan = buildHybridWindowPlan(spans, job.recipe?.shotPolicies, plan.referenceDurationSec);
  return {
    sourceEdit: true,
    editNarration: true,
    editWindows: buildHybridBillableUnits(hybridPlan),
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
): { hybridPlan: HybridWindowPlan; refClipAbs: string; brollPathByShot: Record<number, string> } {
  validateSourceEditInputBinding(job, plan, { allowHybridDuration: true });
  if (job.recipe && job.recipe.layers.length > 1 && plan.layerStrategyResolved === 'layered_mux') {
    throw new Error('多窗口混合编排暂不支持独立分层合成（layered_mux），请改选「单次多图联合编辑」或缩短至 15s 以内。');
  }
  const refClipAbs = resolveValidatedFileInside(job.workDir, effectiveSourceClipRel(job));
  if (!refClipAbs) {
    throw new Error('缺少可用的裁切原片，请重新分析。');
  }
  const spans = resolveHybridShotSpans(plan);
  const hybridPlan = buildHybridWindowPlan(spans, job.recipe?.shotPolicies, plan.referenceDurationSec);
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
    spec: 'hybrid-win-v2',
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

function sliceEditTrackForWindow(track: EditTrack | undefined, group: HybridWindowGroup): EditTrack | undefined {
  if (!track) return undefined;
  const shifted = track.points
    .filter((p) => p.t >= group.editFromSec - 1e-6 && p.t <= group.editToSec + 1e-6)
    .map((p) => ({
      ...p,
      t: Number(Math.max(0, p.t - group.editFromSec).toFixed(6)),
    }));
  return shifted.length > 0 ? { ...track, points: shifted } : undefined;
}

export async function buildHybridExecutionPlan(params: {
  job: JobRecord;
  plan: JobPlan;
  config: ResolvedWorkbenchConfig;
  maxGatewayImages?: number | null;
  redoUnitIds?: readonly string[];
  fps?: number;
  ffmpegBin: string;
  runner: ChildRunner;
  options: Parameters<typeof clipWindowRange>[0]['options'];
}): Promise<HybridExecutionPlan> {
  const { job, plan, config, ffmpegBin, runner, options } = params;
  const clipFps = safeFpsFromProbe(params.fps ?? resolveHybridTemplateFps(job.workDir));
  const maxGatewayImages = params.maxGatewayImages ?? null;
  const redoIds = new Set(params.redoUnitIds ?? []);
  const { hybridPlan, refClipAbs, brollPathByShot } = validateHybridPlanConstraints(job, plan);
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
  const preparedImages = await prepareLayerReferenceImages({
    imagePaths: rawImagePaths,
    maxGatewayImages: isJointMultiLayer ? null : maxGatewayImages,
    ...(isJointMultiLayer ? { maxImages: rawImagePaths.length } : {}),
    workDir: job.workDir,
    ffmpeg: ffmpegBin,
    runner,
    options,
  });

  const billableTotal =
    hybridPlan.windowGroups.length + hybridPlan.entries.filter((e) => e.policy === 'ai_reshoot').length;
  const spanCueByShot = new Map<number, string>();
  for (const s of resolveHybridShotSpans(plan)) {
    if (s.cue) spanCueByShot.set(s.shotIndex, s.cue);
  }

  const units: HybridExecutionUnit[] = [];
  for (const group of hybridPlan.windowGroups) {
    const srcWindowPath = await ensureWindowClip({
      refClipAbs,
      refClipSha256,
      outAbs: join(hybridDir, `src-${group.id}.mp4`),
      fromSec: group.editFromSec,
      toSec: group.editToSec,
      fps: clipFps,
      ffmpegBin,
      runner,
      options,
    });
    const windowPromptBase = isJointMultiLayer
      ? basePrompt
      : sourceEditPrompt(job.editTarget, basePrompt, sliceEditTrackForWindow(plan.editTrack, group));
    const prompt = applyCrossWindowConsistencyPrompt(windowPromptBase, group, billableTotal);
    const seconds = Math.max(MIN_EDIT_WINDOW_SEC, Math.min(MAX_EDIT_WINDOW_SEC, Math.ceil(group.editDurationSec)));
    const edit: EditPayload = {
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
    const fp = sha256Json({
      baseUrl: config.baseUrl,
      model,
      resolution,
      voiceMode: job.voiceMode,
      kind: 'local_edit_window',
      editInputKey: plan.editInputKey,
      srcWindowSha256: sha256File(srcWindowPath),
      images: edit.images.map(fingerprintMedia),
      prompt: edit.prompt,
      seconds: edit.seconds,
      aspect: edit.aspect,
      audio: false,
    }).slice(0, 16);
    const reqHash = editGeneratorReqHash(model, resolution, edit, config);
    const cache = classifyUnitCache({ outPath, fpFile, fp, reqHash, redoIds, unitId: group.id });
    const label =
      group.shotIndices.length === 1
        ? `局部编辑 第 ${group.shotIndices[0]! + 1} 镜`
        : `局部编辑 ${group.id}（第 ${group.shotIndices.map((i) => i + 1).join('、')} 镜）`;
    units.push({
      id: group.id,
      label,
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
    const prompt = buildReshootPrompt(job.topic, basePrompt, entry, spanCueByShot.get(entry.shotIndex), billableTotal, job.voiceMode);
    const audio = job.voiceMode !== 'clone_narration';
    const reshoot = {
      prompt,
      seconds,
      aspect,
      audio,
      ...(reshootFirstFrame ? { firstFrame: reshootFirstFrame } : {}),
    };
    const outPath = join(hybridDir, `out-${id}.mp4`);
    const fpFile = `${outPath}.workbench-req.sha256`;
    const reqPath = join(inputsDir, `req-hybrid-${id}.json`);
    const fp = sha256Json({
      baseUrl: config.baseUrl,
      model,
      resolution,
      voiceMode: job.voiceMode,
      kind: 'ai_reshoot',
      editInputKey: plan.editInputKey,
      firstFrame: reshootFirstFrame ? fingerprintMedia(reshootFirstFrame) : null,
      prompt: reshoot.prompt,
      seconds: reshoot.seconds,
      aspect: reshoot.aspect,
      audio: reshoot.audio,
    }).slice(0, 16);
    const reqHash = reshootGeneratorReqHash(model, resolution, reshoot, config);
    const cache = classifyUnitCache({ outPath, fpFile, fp, reqHash, redoIds, unitId: id });
    units.push({
      id,
      label: `AI 重拍 第 ${entry.shotIndex + 1} 镜`,
      kind: 'ai_reshoot',
      outPath,
      reqPath,
      fpFile,
      fp,
      ...cache,
      entry,
      reshoot,
    });
  }

  return { hybridPlan, refClipAbs, units, brollPathByShot, maxGatewayImages };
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
    ffmpegBin,
    runner,
    options: { cwd: job.workDir, env: ffmpegEnv, signal, redact: config.apiKey },
  });

  if (plan.portraitEdit && execPlan.hybridPlan.windowGroups.length > 0) {
    onLog?.('warn', 'video_gen', '混合多窗口模式已保留原声与编辑轨迹提示，逐窗人像轮廓重合成（muxEdit）暂未启用，请在成片中重点核对人物边缘。');
  }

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
              audio: false,
              videos: unit.edit.videos,
              images: unit.edit.images,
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
            db.settleBudgetReservation(reservation.id, 'orphaned_unknown');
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

  try {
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
        segments.push({ shotIndex: entry.shotIndex, policy: 'ai_reshoot', path: unit.outPath, targetDurationSec: entry.durationSec });
      } else {
        const unit = entry.windowGroupId ? unitById.get(entry.windowGroupId) : undefined;
        const group = unit?.windowGroup;
        if (!unit || !group || !existsSync(unit.outPath)) {
          throw new Error(`第 ${entry.shotIndex + 1} 镜局部编辑结果缺失`);
        }
        const offsetSec = group.padBeforeSec + Math.max(0, entry.fromSec - group.contentFromSec);
        const trimmedPath = join(hybridDir, `seg-${entry.shotIndex}-${randomUUID().slice(0, 8)}.mp4`);
        tempFiles.push(trimmedPath);
        const trimmed = await trimWindowBackToContent({
          editedAbs: unit.outPath,
          outAbs: trimmedPath,
          offsetSec,
          durationSec: entry.durationSec,
          width,
          height,
          fps: clipFps,
          ...(job.voiceMode === 'native_host'
            ? { audioFromAbs: execPlan.refClipAbs, audioFromSec: entry.fromSec }
            : { muteAudio: true }),
          ffmpegBin,
          runner,
          options: ffmpegOpts,
        });
        if (!trimmed.ok) throw new Error(`裁剪第 ${entry.shotIndex + 1} 镜回片失败: ${trimmed.error || '未知错误'}`);
        segments.push({ shotIndex: entry.shotIndex, policy: 'local_edit', path: trimmedPath, targetDurationSec: entry.durationSec });
      }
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
    return {
      totalDurationSec,
      windowCount: execPlan.hybridPlan.windowGroups.length,
      reshootCount: execPlan.hybridPlan.aiReshootShotCount,
      zeroFeeCount: execPlan.hybridPlan.zeroFeeShotCount,
      deletedMidGen: false,
      artifacts,
    };
  } finally {
    for (const file of tempFiles) rmSync(file, { force: true });
  }
}
