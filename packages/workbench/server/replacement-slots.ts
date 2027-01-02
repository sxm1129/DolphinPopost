import { randomUUID } from 'node:crypto';
import {
  deriveRecipeFromLegacyJob,
  legacyFieldsFromRecipe,
  MAX_LAYER_REF_IMAGES,
  normalizeRecipe,
  SAFE_LAYER_ID_RE,
  type ReplicationRecipe,
} from '../shared/recipe.ts';
import type { AnchorStrategy, EditBox, EditTarget, JobAsset, JobRecord } from '../shared/types.ts';
import { selectedBox } from './instance-track.ts';

export class RecipeValidationError extends Error {
  readonly status = 400;
}

export const MULTI_SLOT_UPLOAD_ROLES = new Set<string>(['layer_ref_image', 'broll_video', 'bgm_audio']);
export const CTA_IMAGE_ROLES = new Set<string>(['cta_image', 'person_image', 'layer_ref_image', 'anchor_image']);
export const DELETABLE_ASSET_ROLES = new Set<string>([...MULTI_SLOT_UPLOAD_ROLES, 'cta_image', 'ref_audio']);

export function resolveUploadRelPath(role: string, ext: string, layerIdRaw?: string | null): string {
  if (!MULTI_SLOT_UPLOAD_ROLES.has(role)) {
    return `inputs/${role}${ext}`;
  }
  const suffix = randomUUID().slice(0, 8);
  if (role === 'layer_ref_image') {
    const safeLayer = layerIdRaw && SAFE_LAYER_ID_RE.test(layerIdRaw.trim()) ? layerIdRaw.trim() : 'layer';
    return `inputs/layers/${safeLayer}-${suffix}${ext}`;
  }
  if (role === 'broll_video') {
    return `inputs/broll/${suffix}${ext}`;
  }
  return `inputs/bgm/${suffix}${ext}`;
}

export function validateRecipeForJob(
  raw: unknown,
  jobContext: Pick<JobRecord, 'trimStartSec' | 'trimEndSec' | 'anchorStrategy' | 'assets'> & {
    refVideoDurationSec?: number | null;
  },
  options: { allowUnuploaded?: boolean } = {},
): ReplicationRecipe {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const rawLayers = (raw as Record<string, unknown>).layers;
    if (Array.isArray(rawLayers)) {
      for (const item of rawLayers) {
        if (item && typeof item === 'object' && !Array.isArray(item)) {
          const refs = (item as Record<string, unknown>).refAssetIds;
          if (Array.isArray(refs)) {
            const uniqueValid = new Set(
              refs.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).map((v) => v.trim()),
            );
            if (uniqueValid.size > MAX_LAYER_REF_IMAGES) {
              const lbl =
                typeof (item as Record<string, unknown>).label === 'string' &&
                ((item as Record<string, unknown>).label as string).trim()
                  ? ((item as Record<string, unknown>).label as string).trim()
                  : '主体图层';
              throw new RecipeValidationError(`图层「${lbl}」最多支持 ${MAX_LAYER_REF_IMAGES} 张参考图。`);
            }
          }
        }
      }
    }
  }
  const normalized = normalizeRecipe(raw);
  if (!normalized) {
    throw new RecipeValidationError('替换方案 recipe 格式无效，请检查图层数量、标识与参数范围。');
  }
  const knownAssets = new Map<string, JobAsset>();
  for (const a of jobContext.assets ?? []) {
    knownAssets.set(a.id, a);
  }
  if (!options.allowUnuploaded && normalized.audioMix.customBgmAssetId) {
    const bgmAsset = knownAssets.get(normalized.audioMix.customBgmAssetId);
    if (!bgmAsset || bgmAsset.role !== 'bgm_audio') {
      throw new RecipeValidationError('背景音乐引用不存在或资产类型不匹配。');
    }
  }
  if (!options.allowUnuploaded && normalized.captionErase.endCardCta?.imageAssetId) {
    const ctaAsset = knownAssets.get(normalized.captionErase.endCardCta.imageAssetId);
    if (!ctaAsset || !CTA_IMAGE_ROLES.has(ctaAsset.role)) {
      throw new RecipeValidationError('片尾 CTA 配图引用不存在或资产类型不匹配。');
    }
  }
  const validatedLayers = normalized.layers.map((layer) => {
    if (layer.refAssetIds.length > MAX_LAYER_REF_IMAGES) {
      throw new RecipeValidationError(`图层「${layer.label}」最多支持 ${MAX_LAYER_REF_IMAGES} 张参考图。`);
    }
    if (!options.allowUnuploaded) {
      for (const assetId of layer.refAssetIds) {
        const asset = knownAssets.get(assetId);
        if (!asset || (asset.role !== 'layer_ref_image' && asset.role !== 'person_image')) {
          throw new RecipeValidationError(`图层「${layer.label}」引用的参考图不存在或类型不匹配。`);
        }
      }
    }
    let validatedBox: EditBox | undefined;
    if (layer.editBox) {
      const targetForLayer: EditTarget =
        layer.kind === 'person_head' || layer.kind === 'person_full' ? 'person' : 'object';
      const checked = selectedBox(layer.editBox, {
        trimStartSec: jobContext.trimStartSec,
        trimEndSec: jobContext.trimEndSec,
        refVideoDurationSec: jobContext.refVideoDurationSec ?? null,
        anchorStrategy: 'source_edit',
        editTarget: targetForLayer,
        assets: jobContext.assets,
      });
      if (!checked) {
        throw new RecipeValidationError(`图层「${layer.label}」的框选坐标越界或与当前原片裁切区间不符。`);
      }
      validatedBox = checked;
    }
    return {
      ...layer,
      ...(validatedBox ? { editBox: validatedBox } : {}),
    };
  });
  return {
    ...normalized,
    layers: validatedLayers,
  };
}

export function assertLayerRefCapacity(job: JobRecord, layerIdRaw: string | null): void {
  const recipe = deriveRecipeFromLegacyJob(job);
  const layerId = layerIdRaw?.trim() || '';
  const targetLayer = layerId ? recipe.layers.find((l) => l.id === layerId) : recipe.layers[0];
  if (!targetLayer) {
    throw new RecipeValidationError(
      layerId
        ? `未找到目标图层「${layerId}」，请刷新页面后重试。`
        : '请先启用至少一个替换主体图层，再上传图层参考图。',
    );
  }
  if (targetLayer.refAssetIds.length >= MAX_LAYER_REF_IMAGES) {
    throw new RecipeValidationError(`图层「${targetLayer.label}」最多支持 ${MAX_LAYER_REF_IMAGES} 张参考图，请先移除旧图。`);
  }
}

export function attachUploadedLayerAsset(
  job: JobRecord,
  asset: JobAsset,
  layerIdRaw: string | null,
): ReplicationRecipe | null {
  if (asset.role !== 'layer_ref_image') return null;
  const recipe = structuredClone(deriveRecipeFromLegacyJob(job));
  const layerId = layerIdRaw?.trim() || '';
  const targetLayer = layerId ? recipe.layers.find((l) => l.id === layerId) : recipe.layers[0];
  if (!targetLayer) {
    throw new RecipeValidationError(
      layerId
        ? `未找到目标图层「${layerId}」，请刷新页面后重试。`
        : '请先启用至少一个替换主体图层，再上传图层参考图。',
    );
  }
  const nextIds = targetLayer.refAssetIds.filter((id) => id !== asset.id);
  if (nextIds.length >= MAX_LAYER_REF_IMAGES) {
    throw new RecipeValidationError(`图层「${targetLayer.label}」最多支持 ${MAX_LAYER_REF_IMAGES} 张参考图，请先移除旧图。`);
  }
  nextIds.push(asset.id);
  targetLayer.refAssetIds = nextIds;
  return recipe;
}

export function attachUploadedCtaImageAsset(
  job: JobRecord,
  asset: JobAsset,
): ReplicationRecipe | null {
  if (asset.role !== 'cta_image') return null;
  const recipe = structuredClone(deriveRecipeFromLegacyJob(job));
  const prevCta = recipe.captionErase.endCardCta;
  recipe.captionErase.endCardCta = {
    enabled: prevCta?.enabled ?? true,
    title: prevCta?.title ?? '',
    subtitle: prevCta?.subtitle ?? '',
    durationSec: prevCta?.durationSec ?? 2,
    imageAssetId: asset.id,
  };
  return recipe;
}

export function detachDeletedAssetFromRecipe(job: JobRecord, assetId: string): ReplicationRecipe | null {
  if (!job.recipe) return null;
  let changed = false;
  const next = structuredClone(job.recipe);
  for (const layer of next.layers) {
    const filtered = layer.refAssetIds.filter((id) => id !== assetId);
    if (filtered.length !== layer.refAssetIds.length) {
      layer.refAssetIds = filtered;
      changed = true;
    }
  }
  if (next.audioMix.customBgmAssetId === assetId) {
    delete next.audioMix.customBgmAssetId;
    changed = true;
  }
  if (next.captionErase.endCardCta?.imageAssetId === assetId) {
    delete next.captionErase.endCardCta.imageAssetId;
    changed = true;
  }
  if (next.shotPolicies?.length) {
    for (const sp of next.shotPolicies) {
      if (sp.brollAssetId === assetId) {
        delete sp.brollAssetId;
        changed = true;
      }
    }
  }
  return changed ? next : null;
}

export function clearRecipeBoxes(
  recipe: ReplicationRecipe | null | undefined,
  options: { clearShotPolicies?: boolean } = {},
): ReplicationRecipe | undefined {
  if (!recipe) return undefined;
  let changed = false;
  const next = structuredClone(recipe);
  if (next.captionErase.boxes.length) {
    next.captionErase.boxes = [];
    changed = true;
  }
  for (const layer of next.layers) {
    if (layer.editBox) {
      delete layer.editBox;
      changed = true;
    }
  }
  if (options.clearShotPolicies && next.shotPolicies?.length) {
    delete next.shotPolicies;
    changed = true;
  }
  return changed ? next : recipe;
}

export function syncLegacyFromRecipe(recipe: ReplicationRecipe): {
  anchorStrategy: AnchorStrategy;
  editTarget: EditTarget;
  editBox: EditBox | null;
} {
  const { anchorStrategy, editTarget, primaryLayer } = legacyFieldsFromRecipe(recipe);
  return {
    anchorStrategy,
    editTarget,
    editBox: anchorStrategy === 'source_edit' ? (primaryLayer?.editBox ?? null) : null,
  };
}
