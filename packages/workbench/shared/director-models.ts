import { assessDirectEdit, defaultVideoModel } from './portrait-model.ts';
import type { GroupedModels, JobModels, ModelCapabilityMeta } from './types.ts';

type Size = JobModels['videoResolution'];
type Choice = { id: string; size: Size; reason: string };

function supportsImage(meta: ModelCapabilityMeta) {
  return meta.supportsImageInput !== false &&
    (meta.inputModalities?.length ? meta.inputModalities.includes('image') : meta.supportsImageInput === true);
}

export function visionModels(models: GroupedModels, preferred?: string): string[] {
  return models.llm.filter(id => {
    const meta = models.meta?.[id];
    return meta?.available === true && meta.supportsJsonMode === true && supportsImage(meta) &&
      meta.outputModality?.split(/[,;+|/\s]+/).includes('text');
  }).sort((a, b) => Number(b === preferred) - Number(a === preferred));
}

function chooseSize(meta: ModelCapabilityMeta, saved?: Size): Size | undefined {
  // A pricing tier is only a hint when the provider has no explicit size list.
  const hasExplicit = Boolean(meta.supportedResolutions?.length);
  const sizes = hasExplicit ? meta.supportedResolutions! : meta.resolutions;
  if (!sizes?.length) return saved ?? '720P';
  if (saved && sizes.some(s => s.toUpperCase() === saved)) return saved;
  const matched = (['720P', '1080P', '480P'] as const).find(size => sizes.some(s => s.toUpperCase() === size));
  return matched ?? (hasExplicit ? undefined : (saved ?? '720P'));
}

export function directorChoices(models: GroupedModels, seconds: number, aspect?: string,
  saved?: Pick<JobModels,'video'|'videoResolution'>): Choice[] {
  if (!Number.isFinite(seconds) || seconds <= 0) return [];
  const candidates = models.video.flatMap(id => {
    const meta = models.meta?.[id];
    if (!meta?.available || !meta.outputModality || !supportsImage(meta) ||
        !(meta.supportsVideoInput || meta.inputModalities?.includes('video'))) return [];
    const size = chooseSize(meta, id === saved?.video ? saved.videoResolution : undefined);
    if (!size) return [];
    const assessment = assessDirectEdit(meta, size, seconds);
    if (assessment.status === 'blocked') return [];
    const prior = models.editHistory?.some(item => item.model === id && item.seconds === seconds &&
      item.resolution.toUpperCase() === size && (!!aspect && item.aspect === aspect));
    const reason = [
      prior && '本机同参数曾生成成功，质检结果需另行确认',
      assessment.status === 'unknown' && !assessment.direct ? '支持图像与视频输入，真人编辑能力待预检' : assessment.reason,
    ].filter(Boolean).join('。');
    return [{ id, size, reason, prior, edit: meta.supportsVideoEdit === true, real: meta.supportsRealPersonAssets === true }];
  });
  const ordinary = defaultVideoModel({ ...models, video: candidates.map(c => c.id) });
  return candidates.sort((a, b) => Number(b.id === saved?.video) - Number(a.id === saved?.video) ||
    Number(b.id === ordinary) - Number(a.id === ordinary) ||
    Number(!!b.prior) - Number(!!a.prior) || Number(b.edit) - Number(a.edit) || Number(b.real) - Number(a.real))
    .map(({ id, size, reason }) => ({ id, size, reason: id === ordinary ? '默认普通版 HappyWan。' + reason : reason }));
}

/**
 * Fallback candidates for standard OpenAI-compatible /v1/models gateways that omit
 * custom input/output capability metadata. Explicitly blocked models remain excluded.
 */
export function directorFallbackChoices(
  models: GroupedModels,
  seconds: number,
  saved?: Pick<JobModels, 'video' | 'videoResolution'>,
): Choice[] {
  if (!Number.isFinite(seconds) || seconds <= 0) return [];
  const candidates = models.video.flatMap((id) => {
    const meta = models.meta?.[id];
    const size = chooseSize(meta ?? {}, id === saved?.video ? saved.videoResolution : undefined);
    if (!size) return [];
    const assessment = assessDirectEdit(meta, size, seconds);
    if (assessment.status === 'blocked') return [];
    return [{ id, size }];
  });
  const ordinary = defaultVideoModel({ ...models, video: candidates.map((c) => c.id) });
  return candidates
    .sort((a, b) =>
      Number(b.id === saved?.video) - Number(a.id === saved?.video) ||
      Number(b.id === ordinary) - Number(a.id === ordinary),
    )
    .map(({ id, size }) => ({
      id,
      size,
      reason:
        (id === ordinary ? '默认普通版 HappyWan。' : '') +
        '网关未声明完整编辑能力元数据，生成前将核对兼容性与费用',
    }));
}

const SUPPORTED_ASPECTS: ReadonlyArray<{ label: '16:9' | '9:16' | '4:3' | '3:4' | '1:1'; ratio: number }> = [
  { label: '16:9', ratio: 16 / 9 },
  { label: '9:16', ratio: 9 / 16 },
  { label: '4:3', ratio: 4 / 3 },
  { label: '3:4', ratio: 3 / 4 },
  { label: '1:1', ratio: 1 },
];

export function nearestAspectRatio(width: number, height: number): '16:9' | '9:16' | '4:3' | '3:4' | '1:1' {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return '9:16';
  }
  const target = width / height;
  let best = SUPPORTED_ASPECTS[0]!;
  let bestDiff = Infinity;
  for (const candidate of SUPPORTED_ASPECTS) {
    const diff = Math.abs(Math.log(target / candidate.ratio));
    if (diff < bestDiff) {
      bestDiff = diff;
      best = candidate;
    }
  }
  return best.label;
}
