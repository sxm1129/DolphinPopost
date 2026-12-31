import type { GroupedModels, JobModels, ModelCapabilityMeta } from './types.ts';

export interface PortraitAssessment {
  status: 'edit' | 'candidate' | 'unknown' | 'blocked';
  reason: string;
  direct?: true;
}

const blocked = (reason: string): PortraitAssessment => ({ status: 'blocked', reason });

const hasVideoOutput = (output: string) => output.split(/[,;+|/\s]+/).includes('video');

export function defaultVideoModel(models: GroupedModels) {
  return models.video.find(id => {
    const meta = models.meta?.[id];
    return meta?.isDefault === true && meta?.available !== false &&
      (!meta?.outputModality || hasVideoOutput(meta.outputModality));
  });
}

export function defaultGroupModel(
  models: GroupedModels,
  group: 'llm' | 'image' | 'video' | 'tts',
): string | undefined {
  if (group === 'video') return defaultVideoModel(models);
  const candidates = models[group];
  if (!candidates.length) return undefined;
  const available = candidates.filter((id) => models.meta?.[id]?.available !== false);
  const declared = available.find((id) => models.meta?.[id]?.isDefault === true);
  if (declared) return declared;
  return available.length === 1 ? available[0] : undefined;
}

export function resolveVideoModel(
  jobVideo: string | undefined,
  configDefaultVideo: string | undefined,
  models?: GroupedModels,
): string {
  return jobVideo?.trim() || configDefaultVideo?.trim() || (models ? defaultVideoModel(models) : '') || '';
}

export function pickSupportedVideoResolution(
  meta: ModelCapabilityMeta | undefined,
  current: JobModels['videoResolution'],
): JobModels['videoResolution'] {
  const tiers = meta?.supportedResolutions?.length ? meta.supportedResolutions : meta?.resolutions;
  if (!tiers?.length) return current;
  if (tiers.some((t) => t.toUpperCase() === current.toUpperCase())) return current;
  return (['720P', '480P', '1080P'] as const).find((size) =>
    tiers.some((t) => t.toUpperCase() === size),
  ) ?? current;
}

/** Input modalities alone do not guarantee a provider's reference-edit contract. */
export function assessPortraitModel(meta: ModelCapabilityMeta | undefined, resolution: string,
  seconds: number): PortraitAssessment {
  const inputs = meta?.inputModalities;
  if (meta?.available === false) return blocked('模型目前不可用');
  if (meta?.outputModality && !hasVideoOutput(meta.outputModality))
    return blocked('模型未提供视频输出');
  if (meta?.supportsRealPersonAssets === false) return blocked('模型不支持真人素材');
  if (meta?.supportsVideoEdit === false) return blocked('模型不支持原视频编辑');
  if (meta?.supportsVideoInput === false || (inputs?.length && !inputs.includes('video')))
    return blocked('模型不支持原视频输入');
  if (meta?.supportsImageInput === false || (inputs?.length && !inputs.includes('image')))
    return blocked('模型不支持人物图输入');
  if (meta?.minDurationSec && seconds < meta.minDurationSec)
    return blocked(`模型最少需要 ${meta.minDurationSec} 秒`);
  if (meta?.maxDurationSec && seconds > meta.maxDurationSec)
    return blocked(`模型最长支持 ${meta.maxDurationSec} 秒`);
  if (resolution && meta?.supportedResolutions?.length && !meta.supportedResolutions.includes(resolution.toUpperCase()))
    return blocked(`模型不支持 ${resolution} 输出`);
  if (meta?.supportsRealPersonAssets && (inputs?.includes('image') || meta.supportsImageInput) &&
      (inputs?.includes('video') || meta.supportsVideoInput)) {
    if (meta.supportsVideoEdit) return { status: 'edit', reason: '已声明原视频编辑及真人图像、视频输入能力' };
    return { status: 'candidate', reason: '支持真人素材、图像和视频输入，未声明原视频编辑能力' };
  }
  return { status: 'unknown', reason: '模型能力声明不完整，请向服务商确认支持真人图像和原视频编辑' };
}

/** Direct uploads require provider preflight. This does not grant asset-library access. */
export function assessDirectEdit(meta: ModelCapabilityMeta | undefined, resolution: string,
  seconds: number): PortraitAssessment {
  if (meta?.supportsRealPersonAssets !== false || !meta.outputModality || !hasVideoOutput(meta.outputModality) ||
      !(meta.inputModalities?.includes('video') || meta.supportsVideoInput) ||
      !(meta.inputModalities?.includes('image') || meta.supportsImageInput)) {
    return assessPortraitModel(meta, resolution, seconds);
  }
  const check = assessPortraitModel({ ...meta, supportsRealPersonAssets: undefined }, resolution, seconds);
  if (check.status === 'blocked') return check;
  return { status: 'unknown', direct: true, reason: '仅可预检直传图片与视频，未开放真人资产库，出片以服务商审核为准' };
}

const priority = { edit: 0, candidate: 1, unknown: 2, blocked: 3 };

export function rankPortraitModels(models: GroupedModels, selected: string, resolution: string, seconds: number,
  assess = assessPortraitModel) {
  const ids = new Set(models.video);
  if (selected) ids.add(selected);
  const quoted = (id: string) => Number(models.meta?.[id]?.resolutions?.some(r =>
    r.toUpperCase() === resolution.toUpperCase()) ?? false);
  return [...ids].map(id => ({ id, ...assess(models.meta?.[id], resolution, seconds) }))
    .sort((a,b) => priority[a.status] - priority[b.status] ||
      Number(b.id === selected) - Number(a.id === selected) || quoted(b.id) - quoted(a.id));
}
