import {
  type AigcBadgeConfig,
  type AigcBadgePosition,
  sanitizeAigcBadgeLabel,
  VALID_AIGC_BADGE_POSITIONS,
} from './compliance.ts';
import type { AnchorStrategy, EditBox, EditRect, EditTarget, JobAsset, JobRecord } from './types.ts';

export type ScenarioPreset =
  | 'portrait_swap'
  | 'product_swap'
  | 'portrait_and_product'
  | 'viral_remake'
  | 'overseas_dub'
  | 'custom';

export type LayerKind =
  | 'person_head'
  | 'person_full'
  | 'product_handheld'
  | 'product_static'
  | 'screen_billboard';

export type LayerStrategy = 'auto' | 'layered_mux' | 'joint_single_call';
export type ConflictPolicy = 'source_wins' | 'z_order';
export type AudioMixMode = 'keep_original' | 'replace_voice_keep_bgm' | 'full_narration_replace' | 'custom_bgm';
export type ShotPolicy = 'keep_original' | 'local_edit' | 'ai_reshoot' | 'user_broll_replace';

export const MAX_LAYER_REF_IMAGES = 3;
export const MAX_REPLACEMENT_LAYERS = 8;
export const MAX_LAYER_LABEL_LEN = 40;
export const MAX_LAYER_INSTRUCTION_LEN = 500;
export const MAX_LAYER_PROTECT_LEN = 300;
export const MAX_SHOT_PROMPT_OVERRIDE_LEN = 1000;
export const MAX_SHOT_HOOK_TEXT_LEN = 200;
export const SAFE_LAYER_ID_RE = /^[a-zA-Z0-9_-]{1,48}$/;

export const DEFAULT_LAYER_Z_ORDER: Readonly<Record<LayerKind, number>> = {
  product_handheld: 30,
  person_head: 20,
  person_full: 20,
  product_static: 15,
  screen_billboard: 10,
};

export const LAYER_KIND_LABELS: Readonly<Record<LayerKind, string>> = {
  person_head: '人物（仅换头/脸/眼镜）',
  person_full: '人物（整人含服装）',
  product_handheld: '手持商品 / 礼盒',
  product_static: '桌面静物 / 道具',
  screen_billboard: '大屏 / 广告牌贴片',
};

export const LAYER_COLORS = ['#3b82f6', '#f97316', '#10b981', '#a855f7', '#ec4899', '#eab308', '#06b6d4', '#ef4444'] as const;

export interface ReplacementLayerSpec {
  id: string;
  kind: LayerKind;
  label: string;
  zOrder: number;
  refAssetIds: string[];
  editBox?: EditBox;
  instruction: string;
  protectNote?: string;
}

export interface ReplicationRecipe {
  version: 1;
  preset: ScenarioPreset;
  multiLayerStrategy: LayerStrategy;
  conflictPolicy: ConflictPolicy;
  layers: ReplacementLayerSpec[];
  audioMix: {
    mode: AudioMixMode;
    separationEngine: 'auto' | 'local_demucs' | 'ffmpeg_duck' | 'off';
    bgmGainDb: number;
    lipSyncMode: 'auto' | 'off';
    customBgmAssetId?: string;
  };
  captionErase: {
    enabled: boolean;
    boxes: Array<{
      id: string;
      role: string;
      startFrame: number;
      endFrame: number;
      rect: EditRect;
      text: string;
      erase: boolean;
    }>;
    endCardCta?: {
      enabled: boolean;
      title: string;
      subtitle: string;
      imageAssetId?: string;
      durationSec: number;
    };
  };
  shotPolicies?: Array<{
    shotIndex: number;
    policy: ShotPolicy;
    activeLayerIds?: string[];
    brollAssetId?: string;
    promptOverride?: string;
    hookText?: string;
  }>;
  tailLockAfterShot?: number;
  aigcBadge?: AigcBadgeConfig;
}

export interface ScenarioPresetMeta {
  id: Exclude<ScenarioPreset, 'custom'>;
  title: string;
  shortTitle: string;
  badge: string;
  description: string;
  durationHint: string;
  defaultTitle: string;
  anchorStrategy: AnchorStrategy;
  editTarget: EditTarget;
}

/**
 * Wave 2 unlocks all 5 core entry cards across Welcome screen, Sidebar +New menu, and Step 1.
 */
export const SCENARIO_PRESETS: readonly ScenarioPresetMeta[] = [
  {
    id: 'portrait_swap',
    title: '一键换人',
    shortTitle: '一键换人',
    badge: '保原声原装',
    description: '自动锁定主角并替换脸、发型与眼镜，保留原服装、动作、原声与背景，支持逐镜精修复核。',
    durationHint: '4–60s',
    defaultTitle: '一键换人任务',
    anchorStrategy: 'source_edit',
    editTarget: 'person',
  },
  {
    id: 'product_swap',
    title: '一键换品',
    shortTitle: '一键换品',
    badge: '商品 / 大屏',
    description: '上传 1–3 张商品多角度图并框选原片商品或广告大屏，保留人物手部遮挡、透视与原声。',
    durationHint: '4–60s',
    defaultTitle: '一键换品任务',
    anchorStrategy: 'source_edit',
    editTarget: 'object',
  },
  {
    id: 'portrait_and_product',
    title: '同片换人 + 换品',
    shortTitle: '换人 + 换品',
    badge: '多主体分层',
    description: '同一段视频同时替换主角形象与手中商品/背景大屏，支持独立分层无损合成或单次联合编辑。',
    durationHint: '4–60s',
    defaultTitle: '换人+换品任务',
    anchorStrategy: 'source_edit',
    editTarget: 'person',
  },
  {
    id: 'viral_remake',
    title: '爆款口播二创',
    shortTitle: '爆款复刻',
    badge: '最长 60s',
    description: '拆解原片镜头、字幕与节奏，改写新主题文案、克隆配音旁白、生成定妆首帧与 B-roll 分屏。',
    durationHint: '最长 60s',
    defaultTitle: '新爆款视频复刻',
    anchorStrategy: 'faithful_bg',
    editTarget: 'auto',
  },
  {
    id: 'overseas_dub',
    title: '出海翻译换声',
    shortTitle: '出海换声',
    badge: '保 BGM · 擦字幕',
    description: '分离保留原片背景乐，自动擦除原硬字幕并叠加克隆配音（如需新语种花字，成片后可导出至剪映 / CapCut 或进 Studio 添加）；当前仅叠加配音，不驱动口型。',
    durationHint: '最长 60s',
    defaultTitle: '出海翻译换声任务',
    anchorStrategy: 'faithful_bg',
    editTarget: 'auto',
  },
] as const;

export function isPersonLayerKind(kind: LayerKind): boolean {
  return kind === 'person_head' || kind === 'person_full';
}

export function isProductLayerKind(kind: LayerKind): boolean {
  return kind === 'product_handheld' || kind === 'product_static' || kind === 'screen_billboard';
}

export function defaultLayerLabel(kind: LayerKind, index = 1): string {
  switch (kind) {
    case 'person_head':
      return index > 1 ? `人物 ${index}（换头）` : '主角人物';
    case 'person_full':
      return index > 1 ? `人物 ${index}（整人）` : '主角人物（含服装）';
    case 'product_handheld':
      return index > 1 ? `手持商品 ${index}` : '手持商品';
    case 'product_static':
      return index > 1 ? `静物道具 ${index}` : '替换商品';
    case 'screen_billboard':
      return index > 1 ? `广告大屏 ${index}` : '广告大屏 / 贴片';
  }
}

const DEFAULT_LAYER_LABEL_RE =
  /^(?:主角人物(?:（含服装）)?|人物 \d+（(?:换头|整人)）|手持商品(?: \d+)?|替换商品|静物道具 \d+|广告大屏 \/ 贴片|广告大屏 \d+)$/;

export function isDefaultLayerLabel(label: string): boolean {
  return DEFAULT_LAYER_LABEL_RE.test(label.trim());
}

export function createLayerSpec(kind: LayerKind, index = 1, id?: string): ReplacementLayerSpec {
  const safeId = id && SAFE_LAYER_ID_RE.test(id) ? id : `layer-${kind.split('_')[0]}-${index}`;
  return {
    id: safeId,
    kind,
    label: defaultLayerLabel(kind, index),
    zOrder: DEFAULT_LAYER_Z_ORDER[kind],
    refAssetIds: [],
    instruction: '',
  };
}

export function isSourceDub(strategy: AnchorStrategy, recipe?: ReplicationRecipe | null) {
  return strategy !== 'source_edit' && recipe?.preset === 'overseas_dub' && recipe.layers.length === 0;
}

export function requiresNarration(strategy: AnchorStrategy, recipe?: ReplicationRecipe | null) {
  const mode = recipe?.audioMix.mode;
  return isSourceDub(strategy, recipe) || mode === 'replace_voice_keep_bgm' || mode === 'custom_bgm' ||
    (mode === 'full_narration_replace' && (strategy === 'source_edit' || !!recipe?.audioMix.customBgmAssetId));
}

export function createRecipeForPreset(preset: ScenarioPreset): ReplicationRecipe {
  const base: ReplicationRecipe = {
    version: 1,
    preset,
    multiLayerStrategy: 'auto',
    conflictPolicy: 'z_order',
    layers: [],
    audioMix: {
      mode: 'keep_original',
      separationEngine: 'auto',
      bgmGainDb: -12,
      lipSyncMode: 'auto',
    },
    captionErase: {
      enabled: false,
      boxes: [],
    },
  };
  if (preset === 'portrait_swap') {
    base.layers = [createLayerSpec('person_head', 1, 'layer-person-1')];
  } else if (preset === 'product_swap') {
    base.layers = [createLayerSpec('product_handheld', 1, 'layer-product-1')];
  } else if (preset === 'portrait_and_product') {
    base.layers = [
      createLayerSpec('person_head', 1, 'layer-person-1'),
      createLayerSpec('product_handheld', 1, 'layer-product-1'),
    ];
  } else if (preset === 'viral_remake') {
    base.audioMix.mode = 'full_narration_replace';
  } else if (preset === 'overseas_dub') {
    base.audioMix.mode = 'replace_voice_keep_bgm';
    base.audioMix.separationEngine = 'auto';
    base.audioMix.lipSyncMode = 'auto';
    base.captionErase.enabled = true;
  }
  return base;
}

export function deriveRecipeFromLegacyJob(
  job: Pick<JobRecord, 'anchorStrategy' | 'editTarget' | 'editBox' | 'voiceMode' | 'topic'> & {
    recipe?: ReplicationRecipe | null;
    assets?: JobAsset[];
  },
): ReplicationRecipe {
  if (job.recipe && job.recipe.version === 1) {
    return job.recipe;
  }
  if (job.anchorStrategy !== 'source_edit') {
    const remake = createRecipeForPreset('viral_remake');
    remake.audioMix.mode = job.voiceMode === 'clone_narration' ? 'full_narration_replace' : 'keep_original';
    return remake;
  }
  const preset: ScenarioPreset = job.editTarget === 'object' ? 'product_swap' : 'portrait_swap';
  const recipe = createRecipeForPreset(preset);
  const layer = recipe.layers[0]!;
  const personAsset = job.assets?.find((a) => a.role === 'person_image');
  if (personAsset) {
    layer.refAssetIds = [personAsset.id];
  }
  if (job.editBox) {
    layer.editBox = job.editBox;
  }
  if (job.topic.trim()) {
    layer.instruction = job.topic.trim().slice(0, MAX_LAYER_INSTRUCTION_LEN);
  }
  return recipe;
}

export function legacyFieldsFromRecipe(recipe: ReplicationRecipe): {
  anchorStrategy: AnchorStrategy;
  editTarget: EditTarget;
  primaryLayer: ReplacementLayerSpec | null;
} {
  if (recipe.preset === 'viral_remake' && recipe.layers.length === 0) {
    return { anchorStrategy: 'faithful_bg', editTarget: 'auto', primaryLayer: null };
  }
  if (recipe.layers.length === 0) {
    return { anchorStrategy: 'faithful_bg', editTarget: 'auto', primaryLayer: null };
  }
  const personLayer = recipe.layers.find((l) => isPersonLayerKind(l.kind));
  const primary = personLayer ?? recipe.layers[0]!;
  const editTarget: EditTarget = isPersonLayerKind(primary.kind) ? 'person' : 'object';
  return { anchorStrategy: 'source_edit', editTarget, primaryLayer: primary };
}

export interface SlotCompatibilityResult {
  valid: boolean;
  resolvedStrategy: 'single' | 'layered_mux' | 'joint_single_call' | 'remake';
  notices: string[];
  warnings: string[];
  errors: string[];
}

export function evaluateSlotCompatibility(
  recipe: ReplicationRecipe,
  durationSec?: number | null,
  maxGatewayImages?: number | null,
): SlotCompatibilityResult {
  const notices: string[] = [];
  const warnings: string[] = [];
  const errors: string[] = [];

  if (recipe.layers.length === 0) {
    return {
      valid: true,
      resolvedStrategy: 'remake',
      notices: ['当前为爆款口播二创模式：拆解镜头与字幕，支持改文案、克隆旁白、定妆首帧与 B-roll 分屏。'],
      warnings,
      errors,
    };
  }

  if (recipe.layers.length > MAX_REPLACEMENT_LAYERS) {
    errors.push(`单次最多支持 ${MAX_REPLACEMENT_LAYERS} 个独立替换主体图层。`);
  }

  const totalRefImages = recipe.layers.reduce((sum, l) => sum + Math.max(1, l.refAssetIds.length), 0);
  let resolvedStrategy: 'single' | 'layered_mux' | 'joint_single_call' = 'single';

  if (recipe.layers.length === 1) {
    const only = recipe.layers[0]!;
    if (isPersonLayerKind(only.kind)) {
      notices.push(
        only.kind === 'person_head'
          ? '保留原服装、原声与非目标区域，仅替换主角脸部、发型与眼镜。'
          : '保留原声与非目标区域，整体替换主角形象与服装。',
      );
    } else {
      notices.push('保留原片人物、手部遮挡层次、原声与背景，支持 1–3 张商品多角度参考图。');
    }
  } else {
    const canJoint = typeof maxGatewayImages === 'number' ? maxGatewayImages >= totalRefImages : true;
    if (recipe.multiLayerStrategy === 'joint_single_call') {
      if (!canJoint) {
        warnings.push(
          `当前网关单次最多支持 ${maxGatewayImages} 张参考图，不足以承载 ${totalRefImages} 张联合参考图，已自动回退为「独立分层并行合成」。`,
        );
        resolvedStrategy = 'layered_mux';
      } else {
        resolvedStrategy = 'joint_single_call';
        notices.push('已选择「单次多图联合编辑」（仅需 1 份视频编辑费）；若成片出现主体串扰，可在步骤④一键转为分层重跑。');
      }
    } else {
      resolvedStrategy = 'layered_mux';
      notices.push(
        `检测到 ${recipe.layers.length} 个替换主体：默认走「独立分层并行合成」（每层从原片出发零二次衰减、支持单层重跑；重叠策略：${
          recipe.conflictPolicy === 'z_order' ? '前景 Z-Order 优先' : '重叠处保留原片'
        }）。`,
      );
    }
  }

  if (typeof durationSec === 'number' && Number.isFinite(durationSec) && durationSec > 0) {
    if (durationSec < 4) {
      errors.push('局部主体替换需要至少 4 秒的原视频片段，请调整裁切区间。');
    } else if (durationSec > 60) {
      errors.push('局部主体替换单次最多支持 60 秒原视频片段，请缩短裁切区间。');
    } else if (durationSec > 15) {
      warnings.push(
        recipe.layers.length > 1 && resolvedStrategy !== 'joint_single_call'
          ? '当前选段超过 15 秒（支持 4–60 秒）：提交分析后将按切点自动分段并执行多窗分层编辑（也可在步骤②切换为「单次多图联合编辑」）。'
          : '当前选段超过 15 秒（支持 4–60 秒）：提交分析后将在步骤②按切点自动分段混合编排。',
      );
    }
  }

  return { valid: errors.length === 0, resolvedStrategy, notices, warnings, errors };
}

const VALID_PRESETS = new Set<string>([
  'portrait_swap',
  'product_swap',
  'portrait_and_product',
  'viral_remake',
  'overseas_dub',
  'custom',
]);
const VALID_LAYER_KINDS = new Set<string>([
  'person_head',
  'person_full',
  'product_handheld',
  'product_static',
  'screen_billboard',
]);
const VALID_STRATEGIES = new Set<string>(['auto', 'layered_mux', 'joint_single_call']);
const VALID_CONFLICT_POLICIES = new Set<string>(['source_wins', 'z_order']);
const VALID_AUDIO_MODES = new Set<string>([
  'keep_original',
  'replace_voice_keep_bgm',
  'full_narration_replace',
  'custom_bgm',
]);
const VALID_SEP_ENGINES = new Set<string>(['auto', 'local_demucs', 'ffmpeg_duck', 'off']);

export function normalizeRecipe(raw: unknown): ReplicationRecipe | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.version !== undefined && obj.version !== 1) return null;
  const preset = typeof obj.preset === 'string' && VALID_PRESETS.has(obj.preset) ? (obj.preset as ScenarioPreset) : 'custom';
  const multiLayerStrategy =
    typeof obj.multiLayerStrategy === 'string' && VALID_STRATEGIES.has(obj.multiLayerStrategy)
      ? (obj.multiLayerStrategy as LayerStrategy)
      : 'auto';
  const conflictPolicy =
    typeof obj.conflictPolicy === 'string' && VALID_CONFLICT_POLICIES.has(obj.conflictPolicy)
      ? (obj.conflictPolicy as ConflictPolicy)
      : 'z_order';

  if (obj.layers !== undefined && !Array.isArray(obj.layers)) return null;
  const rawLayers = Array.isArray(obj.layers) ? obj.layers : [];
  if (rawLayers.length > MAX_REPLACEMENT_LAYERS) return null;
  const seenIds = new Set<string>();
  const layers: ReplacementLayerSpec[] = [];
  for (const item of rawLayers) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const l = item as Record<string, unknown>;
    const id = typeof l.id === 'string' ? l.id.trim() : '';
    if (!SAFE_LAYER_ID_RE.test(id) || seenIds.has(id)) return null;
    seenIds.add(id);
    if (typeof l.kind !== 'string' || !VALID_LAYER_KINDS.has(l.kind)) return null;
    const kind = l.kind as LayerKind;
    const label =
      typeof l.label === 'string' && l.label.trim()
        ? l.label.trim().slice(0, MAX_LAYER_LABEL_LEN)
        : defaultLayerLabel(kind, layers.length + 1);
    const zOrder =
      typeof l.zOrder === 'number' && Number.isFinite(l.zOrder)
        ? Math.max(0, Math.min(100, Math.round(l.zOrder)))
        : DEFAULT_LAYER_Z_ORDER[kind];
    const refAssetIds = Array.isArray(l.refAssetIds)
      ? l.refAssetIds
          .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
          .map((v) => v.trim())
          .filter((v, idx, arr) => arr.indexOf(v) === idx)
          .slice(0, MAX_LAYER_REF_IMAGES)
      : [];
    const instruction =
      typeof l.instruction === 'string' ? l.instruction.trim().slice(0, MAX_LAYER_INSTRUCTION_LEN) : '';
    const protectNote =
      typeof l.protectNote === 'string' && l.protectNote.trim()
        ? l.protectNote.trim().slice(0, MAX_LAYER_PROTECT_LEN)
        : undefined;
    layers.push({
      id,
      kind,
      label,
      zOrder,
      refAssetIds,
      ...(l.editBox && typeof l.editBox === 'object' && !Array.isArray(l.editBox) ? { editBox: l.editBox as EditBox } : {}),
      instruction,
      ...(protectNote ? { protectNote } : {}),
    });
  }

  const rawAudio = obj.audioMix && typeof obj.audioMix === 'object' && !Array.isArray(obj.audioMix)
    ? (obj.audioMix as Record<string, unknown>)
    : {};
  const audioMode =
    typeof rawAudio.mode === 'string' && VALID_AUDIO_MODES.has(rawAudio.mode)
      ? (rawAudio.mode as AudioMixMode)
      : 'keep_original';
  const separationEngine =
    typeof rawAudio.separationEngine === 'string' && VALID_SEP_ENGINES.has(rawAudio.separationEngine)
      ? (rawAudio.separationEngine as ReplicationRecipe['audioMix']['separationEngine'])
      : 'auto';
  const bgmGainDb =
    typeof rawAudio.bgmGainDb === 'number' && Number.isFinite(rawAudio.bgmGainDb)
      ? Math.max(-24, Math.min(6, rawAudio.bgmGainDb))
      : -12;
  const lipSyncMode = rawAudio.lipSyncMode === 'off' ? 'off' : 'auto';
  const customBgmAssetId =
    typeof rawAudio.customBgmAssetId === 'string' && rawAudio.customBgmAssetId.trim()
      ? rawAudio.customBgmAssetId.trim()
      : undefined;

  const rawCaption = obj.captionErase && typeof obj.captionErase === 'object' && !Array.isArray(obj.captionErase)
    ? (obj.captionErase as Record<string, unknown>)
    : {};
  const enabled = rawCaption.enabled === true;
  const boxes = Array.isArray(rawCaption.boxes)
    ? rawCaption.boxes
        .filter((b): b is Record<string, unknown> => Boolean(b && typeof b === 'object' && !Array.isArray(b)))
        .map((b, idx) => ({
          id: typeof b.id === 'string' && b.id.trim() ? b.id.trim().slice(0, 48) : `cap-${idx + 1}`,
          role: typeof b.role === 'string' ? b.role.slice(0, 32) : 'caption',
          startFrame: typeof b.startFrame === 'number' && Number.isFinite(b.startFrame) ? Math.max(0, Math.floor(b.startFrame)) : 0,
          endFrame: typeof b.endFrame === 'number' && Number.isFinite(b.endFrame) ? Math.max(0, Math.floor(b.endFrame)) : 0,
          rect: Array.isArray(b.rect) && b.rect.length === 4 && b.rect.every((n) => typeof n === 'number' && Number.isFinite(n))
            ? (b.rect as EditRect)
            : ([0, 0, 0, 0] as EditRect),
          text: typeof b.text === 'string' ? b.text.slice(0, 200) : '',
          erase: b.erase === true,
        }))
    : [];

  const rawCta =
    rawCaption.endCardCta && typeof rawCaption.endCardCta === 'object' && !Array.isArray(rawCaption.endCardCta)
      ? (rawCaption.endCardCta as Record<string, unknown>)
      : null;
  const endCardCta = rawCta
    ? {
        enabled: rawCta.enabled === true,
        title: typeof rawCta.title === 'string' ? rawCta.title.trim().slice(0, 80) : '',
        subtitle: typeof rawCta.subtitle === 'string' ? rawCta.subtitle.trim().slice(0, 120) : '',
        ...(typeof rawCta.imageAssetId === 'string' && rawCta.imageAssetId.trim()
          ? { imageAssetId: rawCta.imageAssetId.trim().slice(0, 80) }
          : {}),
        durationSec:
          typeof rawCta.durationSec === 'number' && Number.isFinite(rawCta.durationSec)
            ? Math.max(1, Math.min(5, Number(rawCta.durationSec.toFixed(1))))
            : 2,
      }
    : undefined;

  const VALID_SHOT_POLICIES: ReadonlySet<string> = new Set<ShotPolicy>([
    'keep_original',
    'local_edit',
    'ai_reshoot',
    'user_broll_replace',
  ]);
  const shotPolicies = Array.isArray(obj.shotPolicies)
    ? obj.shotPolicies
        .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === 'object' && !Array.isArray(s)))
        .slice(0, 100)
        .flatMap((s) => {
          if (typeof s.shotIndex !== 'number' || !Number.isInteger(s.shotIndex) || s.shotIndex < 0) return [];
          if (typeof s.policy !== 'string' || !VALID_SHOT_POLICIES.has(s.policy)) return [];
          const activeLayerIds = Array.isArray(s.activeLayerIds)
            ? s.activeLayerIds
                .filter((id): id is string => typeof id === 'string' && SAFE_LAYER_ID_RE.test(id.trim()))
                .map((id) => id.trim())
                .slice(0, MAX_REPLACEMENT_LAYERS)
            : undefined;
          const promptOverride =
            typeof s.promptOverride === 'string' && s.promptOverride.trim()
              ? s.promptOverride.trim().slice(0, MAX_SHOT_PROMPT_OVERRIDE_LEN)
              : undefined;
          const hookText =
            typeof s.hookText === 'string' && s.hookText.trim()
              ? s.hookText.trim().slice(0, MAX_SHOT_HOOK_TEXT_LEN)
              : undefined;
          return [
            {
              shotIndex: s.shotIndex,
              policy: s.policy as ShotPolicy,
              ...(activeLayerIds && activeLayerIds.length > 0 ? { activeLayerIds } : {}),
              ...(typeof s.brollAssetId === 'string' && s.brollAssetId.trim()
                ? { brollAssetId: s.brollAssetId.trim().slice(0, 80) }
                : {}),
              ...(promptOverride ? { promptOverride } : {}),
              ...(hookText ? { hookText } : {}),
            },
          ];
        })
    : undefined;

  const rawBadge =
    obj.aigcBadge && typeof obj.aigcBadge === 'object' && !Array.isArray(obj.aigcBadge)
      ? (obj.aigcBadge as Record<string, unknown>)
      : null;
  const aigcBadge: AigcBadgeConfig | undefined = rawBadge
    ? {
        enabled: rawBadge.enabled === true,
        label: sanitizeAigcBadgeLabel(rawBadge.label),
        position:
          typeof rawBadge.position === 'string' && VALID_AIGC_BADGE_POSITIONS.has(rawBadge.position)
            ? (rawBadge.position as AigcBadgePosition)
            : 'top_left',
      }
    : undefined;

  const tailLockAfterShot =
    typeof obj.tailLockAfterShot === 'number' &&
    Number.isInteger(obj.tailLockAfterShot) &&
    obj.tailLockAfterShot >= 0 &&
    obj.tailLockAfterShot < 100
      ? obj.tailLockAfterShot
      : undefined;

  return {
    version: 1,
    preset,
    multiLayerStrategy,
    conflictPolicy,
    layers,
    audioMix: {
      mode: audioMode,
      separationEngine,
      bgmGainDb,
      lipSyncMode,
      ...(customBgmAssetId ? { customBgmAssetId } : {}),
    },
    captionErase: {
      enabled,
      boxes,
      ...(endCardCta ? { endCardCta } : {}),
    },
    ...(shotPolicies && shotPolicies.length > 0 ? { shotPolicies } : {}),
    ...(tailLockAfterShot !== undefined ? { tailLockAfterShot } : {}),
    ...(aigcBadge ? { aigcBadge } : {}),
  };
}

/**
 * Returns true only when recipe changes require re-analyzing the source video
 * or discarding the current plan/result. Post-analysis tuning (caption boxes,
 * end-card CTA, BGM gain, separation engine, lip-sync toggle, custom BGM file)
 * stays intact without wiping ref/, template/, plan, or deliverables.
 */
export function hasStructuralRecipeChange(
  prev: ReplicationRecipe | null | undefined,
  next: ReplicationRecipe | null | undefined,
): boolean {
  if (!prev && !next) return false;
  if (!prev || !next) return true;
  const sig = (r: ReplicationRecipe) =>
    JSON.stringify([
      r.preset,
      r.multiLayerStrategy,
      r.conflictPolicy,
      r.layers.map((l) => [l.id, l.kind, l.zOrder, l.refAssetIds, l.editBox ?? null, l.instruction, l.protectNote ?? null]),
      r.audioMix.mode,
      r.captionErase.enabled,
    ]);
  return sig(prev) !== sig(next);
}
