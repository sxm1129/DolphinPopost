import type { ConflictPolicy, LayerStrategy, ReplicationRecipe } from './recipe.ts';

export type JobStatus =
  | 'draft'
  | 'queued'
  | 'analyzing'
  | 'awaiting_confirm'
  | 'generating'
  | 'rendering'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type JobStage =
  | 'upload'
  | 'trim'
  | 'describe'
  | 'plan'
  | 'anchor'
  | 'video_gen'
  | 'speech_check'
  | 'fill'
  | 'render'
  | 'done';

export type VoiceMode = 'native_host' | 'clone_narration';

export type AnchorStrategy = 'faithful_bg' | 'creative' | 'raw_original' | 'source_edit';
export const EDIT_TARGETS = ['auto', 'person', 'object'] as const;
export type EditTarget = typeof EDIT_TARGETS[number];
export const EDIT_LABEL = { auto: '按指令识别', person: '只替换人物', object: '只替换物品' } as const;
export const EDIT_RULE = {
  auto: '',
  person: '只替换人物，使用图片1中人物的外观。保留原片物品及其颜色、形状和位置，不引入图片中的物品。遮挡后和切镜后仍是同一人物，保持面部、发型、衣着和肢体动作连贯，不残留原人物或多余肢体。',
  object: '只替换物品，使用图片1中物品的外观。保留原片人物及其服装、姿态和动作，不引入图片中的人物。遮挡后和切镜后仍是同一物品，保持部件数量、连接、比例和透视，随原动作转动，不拉伸或叠加旧物轮廓。',
} as const;

/** Selection time is absolute in the upload. Track times start at the trim. */
export const MAX_EDIT_MARKS = 12;
export type EditMark = { assetId: string; atSec: number; x: number; y: number; w: number; h: number };
/** The first mark stays readable by single-frame projects in edit_box_json. */
export type EditBox = EditMark & { additional?: EditMark[] };
export function editMarks(box?: EditBox): EditMark[] {
  if (!box) return [];
  const { additional = [], ...first } = box;
  return [first, ...additional];
}

export function packMarks(marks: EditMark[]): EditBox | undefined {
  const [first, ...additional] = [...marks].sort((a,b) => a.atSec - b.atSec);
  return first && (additional.length ? { ...first, additional } : first);
}
export type EditRect = [x: number, y: number, w: number, h: number];
export type EditTrack = {
  label: number;
  fps?: number;
  segmentation?: 'sam2' | 'grabcut';
  points: {
    t: number; box: EditRect | null; others: EditRect[];
    mask?: string; protected?: string; embedded?: number[]; cut?: boolean; reidentified?: number;
    manual?: true; automatic?: true; temporal?: boolean; contested?: number[]; parts?: number[]; recovered?: true;
  }[];
};

export function selectionContext(job: JobRecord) {
  return JSON.stringify([job.id, job.anchorStrategy, job.editTarget, job.trimStartSec, job.trimEndSec,
    job.assets?.find(a => a.role === 'ref_video')?.id, job.assets?.find(a => a.role === 'person_image')?.id,
    job.editBox, job.plan?.planVersion, job.updatedAt]);
}

export function trackAt(track: EditTrack, t: number): EditTrack['points'][number] | undefined {
  const i = track.points.findIndex(p => p.t >= t);
  const a = track.points[i < 0 ? track.points.length - 1 : Math.max(i - 1, 0)], b = track.points[i];
  if (!a || t < 0) return;
  // The detector serializes seconds to six decimals. Snap before checking gaps.
  if (b && Math.abs(t - b.t) <= 1e-6) return b;
  if (t - a.t > Math.max(.26, 1 / (track.fps ?? 8) + 1e-6)) return;
  if (!b || Math.abs(t - a.t) <= 1e-6) return a;
  if (b.cut) return { t, box: null, others: [] };
  const box = a.box && b.box ? a.box.map((v, k) =>
    v + (b.box![k]! - v) * (t - a.t) / (b.t - a.t)) as EditRect : null;
  // Protect both observations. Never interpolate across a lost target.
  return { t, box, others: [...a.others, ...b.others] };
}

/** The confirmation dialog and the provider must show/use the same immutable instruction. */
export function sourceEditPrompt(target: EditTarget = 'auto', prompt: string, track?: EditTrack): string {
  const timeline = track?.points ?? [];
  const starts = new Set(timeline.filter((p,i) => p.cut || !timeline[i-1]?.box ||
    (p.recovered && !timeline[i-1]?.recovered)));
  const points = timeline.filter(p => p.box);
  const guide = points.filter((p, i) => p.manual || p.automatic || p.reidentified !== undefined || starts.has(p) ||
    i % Math.ceil(points.length / 8) === 0 || i === points.length - 1)
    .map(p => `${p.t.toFixed(2)}秒[${p.box!.map(v => (v * 100).toFixed(1)).join(',')}]`).join('，');
  const focus = guide && `只跟踪并替换一个指定主体。位置按视频1左上角起的百分比[左,上,宽,高]，${guide}。其他人物与物品全部保持原样，遮挡时不换人、不换物，不要画框。保留切点、运动轨迹、接触位置和前后遮挡关系。被挡住的部分不可透出。`;
  return [EDIT_RULE[target], focus, prompt].filter(Boolean).join('\n');
}

export type AssetRole =
  | 'ref_video'
  | 'ref_clip'
  | 'person_image'
  | 'ref_audio'
  | 'cloned_preview'
  | 'dub_target'
  | 'voice_track'
  | 'anchor_image'
  | 'generated_clip'
  | 'final_mp4'
  | 'layer_ref_image'
  | 'broll_video'
  | 'bgm_audio'
  | 'cta_image'
  | 'layer_edited_clip'
  | 'window_edited_clip'
  | 'separated_vocals'
  | 'separated_bgm'
  | 'caption_erased_clip'
  | 'mixed_audio';

export interface JobModels {
  llm: string;
  image: string;
  video: string;
  videoResolution: '480P' | '720P' | '1080P';
  tts: string;
}

export interface ScriptBeat {
  index: number;
  startSec: number;
  endSec: number;
  originalText: string;
  newText: string;
  shown?: boolean;
  speech?: string;
  maxChars?: number;
  maxCjk?: number;
  maxLatin?: number;
}

export type ShotCompositionMode = 'overlay' | 'split_screen' | 'cutaway';

export interface PlannedShot {
  id: string;
  kind: 'host_talk' | 'broll' | 'split_screen';
  seconds: number;
  aspect: string;
  prompt: string;
  splitStartSec?: number;
  splitEndSec?: number;
  segmentIndex?: number;
  timelineStartSec?: number;
  timelineEndSec?: number;
  mode?: ShotCompositionMode;
  sourceClipId?: string;
  beatStartIndex?: number;
  beatEndIndex?: number;
  speakingOnCamera?: boolean;
}

export interface ReferenceShot {
  shot: number;
  fromSec: number;
  toSec: number;
  clipIds: string[];
  cue: string;
}

export const MAX_PLANNED_CLIPS = 50;

export interface DirectorScene {
  keyframes?: Array<{ atSec: number; reason: 'anchor' | 'motion' | 'recovery' | 'coverage' }>;
  startSec: number;
  endSec: number;
  sampleSec: number;
  action: string;
  preserve: string;
  risk: string;
}

export interface DirectorPlan {
  mode: 'local' | 'vision';
  model?: string;
  warning?: string;
  summary: string;
  scenes: DirectorScene[];
}

export interface JobPlan {
  director?: DirectorPlan;
  /** Server-bound fingerprint of the trimmed source and target image for one video edit. */
  editInputKey?: string;
  /** Server-measured shot cuts used by hybrid window orchestration on source_edit jobs. */
  editShotSpans?: Array<{ shotIndex: number; fromSec: number; toSec: number; speakingOnCamera?: boolean }>;
  portraitEdit?: true;
  editReference?: { width: number; height: number; sha256: string };
  editTrack?: EditTrack;
  /** Per-layer tracked masks and resolved strategy for multi-subject source edits. */
  layerTracks?: Record<string, EditTrack>;
  layerPrompts?: Record<string, string>;
  layerStrategyResolved?: Exclude<LayerStrategy, 'auto'>;
  layerConflictPolicy?: ConflictPolicy;
  layerOverlapRatio?: number;
  referenceShots?: ReferenceShot[];
  measuredSingleShot?: boolean;
  mappingWarning?: string;
  planVersion?: string;
  referenceDurationSec: number;
  canvasWidth?: number;
  canvasHeight?: number;
  aspect?: string;
  maxClipSec?: number;
  shotCount: number;
  hasSplitScreen: boolean;
  splitStartSec?: number;
  splitEndSec?: number;
  anchorPrompt: string;
  rewriteWarning?: string;
  partialRewrite?: boolean;
  detectedLanguage?: string;
  captionShowAll?: boolean;
  beats: ScriptBeat[];
  shots: PlannedShot[];
}

/** Only independent edits generate one full-length output per layer. */
export function sourceEditLayers(plan: JobPlan, recipe?: ReplicationRecipe | null) {
  return plan.layerStrategyResolved === 'layered_mux' && recipe && recipe.layers.length > 1 ? recipe.layers : [];
}

export interface CostEstimateItem {
  clipId?: string;
  label: string;
  model: string;
  detail: string;
  estimatedCny: number | null;
}

export interface CostEstimate {
  currency: 'CNY' | string | null;
  items: CostEstimateItem[];
  totalCny: number | null;
  omittedCosts?: string[];
  note?: string;
}

/** Include unpriced requests: switching models or voice mode also needs fresh confirmation. */
export function productionQuoteKey(job: Pick<JobRecord, 'models' | 'voiceMode' | 'estimate'> &
  Partial<Pick<JobRecord, 'topic' | 'anchorStrategy' | 'plan' | 'assets' | 'editTarget' | 'editBox' | 'recipe' | 'refAudioText'>>,
  config?: Pick<WorkbenchPublicConfig, 'defaults' | 'baseUrl'> | null): string {
  const { models, estimate, voiceMode } = job;
  const defaults = config?.defaults;
  const multiLayers = job.recipe && job.recipe.layers.length > 0
    ? [
        job.recipe.multiLayerStrategy,
        job.recipe.conflictPolicy,
        job.plan?.layerStrategyResolved,
        job.recipe.layers.map((l) => [l.id, l.kind, l.zOrder, l.refAssetIds, l.editBox, l.instruction, l.protectNote]),
      ]
    : [];
  const shotPoliciesKey =
    job.recipe?.shotPolicies && job.recipe.shotPolicies.length > 0
      ? [...job.recipe.shotPolicies]
          .sort((a, b) => a.shotIndex - b.shotIndex)
          .map((p) =>
            p.promptOverride || p.hookText
              ? [p.shotIndex, p.policy, p.brollAssetId ?? null, p.activeLayerIds ?? null, p.promptOverride ?? null, p.hookText ?? null]
              : [p.shotIndex, p.policy, p.brollAssetId ?? null, p.activeLayerIds ?? null],
          )
      : [];
  return JSON.stringify([
    ...(job.anchorStrategy === 'source_edit' ? ['source_edit', job.topic ?? '', job.plan?.editInputKey,
      ...(job.editTarget && job.editTarget !== 'auto' ? [job.editTarget, EDIT_RULE[job.editTarget]] : []),
      ...(job.editBox ? [job.editBox, sourceEditPrompt(job.editTarget, '', job.plan?.editTrack)] : []),
      ...multiLayers,
      ...(shotPoliciesKey.length > 0 ? [shotPoliciesKey] : []),
      ...(job.recipe?.tailLockAfterShot !== undefined ? [['tailLock', job.recipe.tailLockAfterShot]] : []),
      job.assets?.find(a => a.role === 'person_image')?.id, job.assets?.find(a => a.role === 'ref_clip')?.id] : []),
    config?.baseUrl,
    models.video || defaults?.video, models.videoResolution || defaults?.videoResolution,
    voiceMode, voiceMode === 'clone_narration' ? models.tts || defaults?.tts : null,
    ...(voiceMode === 'clone_narration' ? [job.assets?.find(a => a.role === 'ref_audio')?.id, job.refAudioText] : []),
    estimate?.currency, estimate?.totalCny, estimate?.omittedCosts,
    estimate?.items.map(item => [item.clipId, item.model, item.detail, item.estimatedCny]),
  ]);
}

// [minimum for manual review, minimum for automatic acceptance]. These apply to
// replication in the workbench, independently of the CLI's measurement weights.
export const FIDELITY_LIMITS = {
  composite: [0.70, 0.85], shot: [0.50, 0.72], picture: [0.40, 0.70], colour: [0.20, 0.55],
  motion: [0.35, 0.65], camera: [0.35, 0.65], transitions: [0.50, 0.75],
  rhythm: [0.45, 0.70], structure: [0.80, 0.90],
} as const;
export const QUALITY_POLICY_VERSION = 4;

// Cosine similarities of foreground crops and whole frames. Kept separate
// from the CLI composite, so a cut/colour match cannot mask a wrong subject.
export const VISUAL_LIMITS = { subject: [0.72, 0.84], semantic: [0.72, 0.87] } as const;
export const SCENE_LIMITS = { minCoverage: .60, maxOutside: .005, maxError: 4 } as const;

// Rounding to the limit must not make a failing measurement look compliant.
export function formatVisualMetric(value: number, limits: readonly number[], unit: '%' | '/255' = '%') {
  const scale = unit === '%' ? 100 : 1;
  const rounded = Number((value * scale).toFixed(2));
  const limit = rounded / scale;
  const sign = limits.includes(limit) && value !== limit ? (value < limit ? '<' : '>') : '';
  return `${sign}${rounded}${unit}`;
}

// Both scores must fall below this line on the same frame, with no subject override.
export const JOINT_VISUAL_MIN = 0.8;
export const MOTION_LABELS = {
  left: '向左', right: '向右', up: '向上', down: '向下', still: '静止', unknown: '方向不确定',
};
export interface RegionMatch {
  before?: number;
  after?: number;
  retention: number;
  floor: number;
  improved?: number;
  reverted?: boolean;
}

export interface EditRegions {
  person: RegionMatch;
  object: RegionMatch;
  masked: RegionMatch;
  samples: number;
  appearanceSamples?: number;
  paletteGain: number;
  displacement: number;
  direction: keyof typeof MOTION_LABELS;
  otherDirection: keyof typeof MOTION_LABELS;
  clock: { lag: number; jitter: number; backgroundError: number; interrupted: boolean } | null;
}

export interface InstanceEvidence {
  portrait?: { before: number; after: number; comparable: number; matched: number; conflicts: number; available: boolean; firstConflictSec?: number; firstConflictRefSec?: number };
  product?: { available: boolean; matchedRatio: number; missingKeywords: string[]; aspectDrift?: number };
  segmentation?: EditTrack['segmentation'];
  sceneStretched?: true;
  reidentified?: number;
  recovered?: number;
  identity?: {
    status: 'matched' | 'mismatch' | 'uncertain';
    usable: number;
    matched: number;
    conflicts: number;
    repeated: number;
    aliased?: number;
    stretched?: true;
  };
  attributed?: number;
  total: number;
  tracked: number;
  samples: number;
  targetFound: boolean;
  before: number;
  after: number;
  improved: number;
  changed: number;
  others: number;
  collateral: number | null;
  enclosed?: number | null;
  /** Counts across small-island rechecks, with the strongest remaining local observation. */
  localProtection?: {
    checked: number;
    cleared: number;
    at: number;
    pixels: number;
    changed: number;
    nativePixels: number;
    nativeChanged: number;
    neighbors: number;
    proofs?: Array<{ at: number; cells: number[] }>;
  };
  /** A scene peak was recorded without independent visibility in the track. */
  unverifiedProtection?: true;
  outside: number | null;
  interrupted: boolean;
}

export interface VisualCheck {
  clipId?: string;
  target: 'anchor' | 'reference';
  subject: number;
  /** Mean target similarity at the same five phases, independent of the worst frame. */
  editMatch?: { before: number; after: number };
  editTarget?: 'person' | 'object' | 'unknown';
  regions?: EditRegions;
  instance?: InstanceEvidence;
  semantic: number;
  /** Worst paired samples against the intended edit and its unchanged surroundings. */
  scopedScene?: {
    samples: 5 | 6;
    expected: number;
    background: number;
    coverage: number;
    outside: number;
    error: number;
  };
  direction: keyof typeof MOTION_LABELS;
  otherDirection: keyof typeof MOTION_LABELS;
  action?: string;
  otherAction?: string;
  reversed: boolean;
  temporal?: 'aligned' | 'frozen' | 'mirrored';
  /** Minimum over time of the higher of the two paired visual scores. */
  pairedFloor?: number;
  continuity?: number;
  atSec: number;
  outputAtSec: number;
  status: 'accepted' | 'needs_review' | 'needs_iteration';
}

export interface EventCounts {
  reference: number;
  other: number;
  matched: number;
}

export interface ShotQuality {
  shot: number;
  fromSec: number;
  toSec: number;
  atSec: number;
  /** Matching position in the output. Older reports use atSec for both players. */
  outputAtSec?: number;
  score: number;
  scores: Partial<Record<'motion' | 'picture' | 'colour' | 'camera' | 'transition', number>>;
  motionRatio?: number;
  continuousEdit?: boolean;
  cutIssue?: boolean;
  visual?: VisualCheck[];
  motionEvents?: EventCounts;
  status: 'accepted' | 'needs_review' | 'needs_iteration';
}

export interface PortraitRisk {
  /** Trimmed source clock, aligned to the final composite. */
  atSec: number;
  startSec?: number;
  endSec?: number;
  kind: 'rim' | 'occlusion';
  score: number;
  layerId?: string;
  layerLabel?: string;
}

export interface CrossWindowIdentitySegment {
  id: string;
  redoUnitId: string;
  fromSec: number;
  toSec: number;
  sfaceScore?: number;
  clipScore?: number;
  status: 'matched' | 'uncertain' | 'needs_review';
  reason?: string;
}

export interface CrossWindowIdentityReport {
  status: 'ok' | 'needs_review' | 'skipped';
  sfaceAvailable: boolean;
  clipAvailable: boolean;
  segments: CrossWindowIdentitySegment[];
  flaggedUnitIds: string[];
  reason?: string;
}

export interface QualityReport {
  policyVersion?: number;
  motionEvents?: EventCounts;
  shots?: ShotQuality[];
  basis?: {
    shotCount: number;
    referenceDurationSec: number;
    spoken: boolean;
    strict: boolean;
    ctaTailSec?: number;
    mainArtifactHash?: string;
    portraitFrames?: {
      adapted: number;
      total: number;
      fps?: number;
      artifactHash?: string;
      risks?: PortraitRisk[];
      crossWindowIdentity?: CrossWindowIdentityReport;
    };
  };
  source?: 'render' | 'studio';
  fileStamp?: string;
  visualStamp?: string;
  canApprove?: boolean;
  manual?: boolean;
  status: 'accepted' | 'needs_review' | 'needs_iteration';
  checkedAt: string;
  reasons: string[];
  composite?: number;
  dimensions?: Partial<Record<'structure' | 'transitions' | 'camera' | 'motion' | 'rhythm' | 'colour' | 'picture', number>>;
  cuts?: { matched: number; reference: number; actual: number };
  issues: Array<{
    provenance?: 'rim' | 'occlusion' | 'face' | 'sample' | 'product';
    layerId?: string;
    layerLabel?: string;
    suggestedRedoUnitId?: string;
    shot: number; fromSec: number; toSec: number; atSec?: number; outputAtSec?: number;
    reason: string; score?: number; repairs?: Record<string, string>;
  }>;
  artifactHash?: string;
}

export interface JobResult {
  quality?: QualityReport;
  renderedLayout?: string;
  outputMp4Url?: string;
  refClipMp4Url?: string;
  anchorImageUrl?: string;
  previewWavUrl?: string;
  dubTargetUrl?: string;
  clonedWavUrl?: string;
  reviewSheetUrl?: string;
  speechShare?: number;
  durationSec?: number;
  limitations?: string[];
  studioModifiedAt?: string;
  studioExportAvailable?: boolean;
  anchorPromptStale?: boolean;
  renderedVoiceMode?: VoiceMode;
  layerArtifacts?: Record<string, { label: string; clipUrl?: string; sha256?: string; status: 'done' | 'failed'; adapted?: number }>;
  audioMixReport?: {
    engine: 'local_demucs' | 'custom_cmd' | 'ffmpeg_duck' | 'custom_bgm' | 'off';
    bgmGainDb: number;
    duckApplied: boolean;
    fallbackReason?: string;
  };
  captionEraseApplied?: {
    engine: 'lama' | 'opencv_inpaint' | 'none';
    erasedCount: number;
    keyframesUsed: number;
    elapsedSec: number;
    fallbackReason?: string;
  };
  ctaTailSec?: number;
  aigcBadgeApplied?: {
    enabled: boolean;
    label: string;
    position: 'top_left' | 'top_right' | 'bottom_left' | 'bottom_right';
    method: 'pillow_overlay' | 'drawtext' | 'none';
    fallbackReason?: string;
  };
  orphanedBudgetCount?: number;
}

export interface JobAsset {
  id: string;
  jobId: string;
  role: AssetRole;
  filename: string;
  relPath: string;
  mime: string;
  sizeBytes: number;
  url: string;
  createdAt: string;
}

export interface JobEvent {
  id: number;
  jobId: string;
  level: 'info' | 'progress' | 'warn' | 'error';
  stage: JobStage;
  message: string;
  createdAt: string;
}

export interface JobRecord {
  id: string;
  title: string;
  status: JobStatus;
  stage: JobStage;
  autoRun: boolean;
  voiceMode: VoiceMode;
  topic: string;
  trimStartSec: number;
  trimEndSec: number;
  refVideoDurationSec: number | null;
  anchorStrategy: AnchorStrategy;
  editTarget?: EditTarget;
  editBox?: EditBox;
  recipe?: ReplicationRecipe | null;
  refAudioText: string;
  language?: string;
  models: JobModels;
  plan: JobPlan | null;
  estimate: CostEstimate | null;
  result: JobResult | null;
  errorMessage: string | null;
  workDir: string;
  createdAt: string;
  updatedAt: string;
  assets?: JobAsset[];
}

export interface PopostLinkAuthStatus {
  connected: boolean;
  source: 'env' | 'device' | 'credentials' | 'none';
  baseOrigin: string;
  cliBuilt: boolean;
}

export interface PopostLinkQuoteResult {
  ok: boolean;
  charged: false;
  linkParse?: {
    creditsPerLink?: number;
    balance?: number | null;
    sufficient?: boolean | null;
    currency?: string;
    [key: string]: unknown;
  };
  code?: string;
  error?: string;
  next?: string;
}

export interface PopostLinkParseResult {
  ok: true;
  sourceUrl: string;
  platform: string;
  title: string;
  kind: 'video' | 'image' | 'unknown';
  hasVideo: boolean;
  durationSec: number | null;
  asset?: JobAsset;
  job?: JobRecord;
  suggestedTopic?: string;
  note?: string;
  warning?: string;
  taskId?: string;
  chargedCredits?: number | null;
}

export interface HookVariantInput {
  label?: string;
  hookPrompt: string;
  hookText?: string;
}

export interface HookVariantSummary {
  job: JobRecord;
  sourceSha256: string;
  label: string;
  hookEndSec: number;
  tailMode: 'cached_hybrid' | 'keep_original';
  cachedTailUnits: number;
  hookPolicy: 'local_edit' | 'ai_reshoot';
}

export interface HookBatchDeriveResult {
  parentJobId: string;
  hookEndSec: number;
  variants: HookVariantSummary[];
}

export interface WorkbenchPublicConfig {
  baseUrl: string;
  hasApiKey: boolean;
  maskedApiKey: string;
  defaults: JobModels;
  budget?: BudgetLimits;
  budgetSummary?: BudgetSummary;
  popostLink?: PopostLinkAuthStatus;
  tools: {
    cliBuilt: boolean;
    ffmpeg: boolean;
    chrome?: boolean;
    asr: boolean;
    ocr: boolean;
    vision?: boolean;
    audioSep?: boolean;
    lama?: boolean;
    genAdapter: boolean;
    ttsAdapter: boolean;
  };
}

export interface ModelCapabilityMeta {
  isDefault?: boolean;
  inputModalities?: string[];
  supportsVideoInput?: boolean;
  supportsImageInput?: boolean;
  supportsVideoEdit?: boolean;
  available?: boolean;
  minDurationSec?: number;
  maxDurationSec?: number;
  supportedResolutions?: string[];
  outputModality?: string;
  supportsJsonMode?: boolean;
  supportsRealPersonAssets?: boolean;
  pricingUnit?: string;
  resolutions?: string[];
}

export interface EditPreflightLayerItem {
  layerId: string;
  label: string;
  mode: 'quoted' | 'legacy' | 'cached';
  currency?: string;
  estimated?: string;
  reserve?: string;
  warning?: string;
}

export interface EditPreflight {
  narrationModel?: string;
  ticket: string;
  mode: 'quoted' | 'legacy' | 'cached';
  strategy?: 'single' | 'layered_mux' | 'joint_single_call' | 'hybrid_windows';
  layers?: EditPreflightLayerItem[];
  currency?: string;
  estimated?: string;
  reserve?: string;
  expiresAt?: string;
  warning?: string;
  supportsReferenceAudios?: boolean;
  lipSyncRoute?: 'direct_voiceover' | 'audio_driven_edit' | 'prompt_user_choice';
  dubAudioReady?: boolean;
}

export interface EditSuccess {
  model: string;
  resolution: string;
  seconds: number;
  aspect: string;
  completedAt: string;
}

export interface VisionConsent {
  model: string;
  scope: string;
  asset: string;
  start: number;
  end: number;
  updatedAt: string;
}

export interface GroupedModels {
  directorScope?: string;
  editHistory?: EditSuccess[];
  llm: string[];
  image: string[];
  video: string[];
  tts: string[];
  all: string[];
  meta?: Record<string, ModelCapabilityMeta>;
}

export interface StudioSessionInfo {
  jobId: string;
  url: string;
  port: number;
}

export interface StudioExportReadyEvent {
  jobId: string;
  relPath: string;
  sizeBytes: number;
  mtimeMs: number;
  sourceHash: string | null;
}

export type BudgetReservationStatus = 'reserved' | 'committed' | 'released' | 'orphaned_unknown';

export interface BudgetLimits {
  maxDailyAmountByCurrency?: Record<string, number>;
  maxBillableUnitsPerJob?: number;
  maxDailyBillableUnits?: number;
}

export interface BudgetReservationRecord {
  id: string;
  jobId: string;
  unitId: string;
  quoteId: string | null;
  amount: number | null;
  currency: string | null;
  billableUnits: number;
  status: BudgetReservationStatus;
  createdAt: string;
  updatedAt: string;
}

export interface BudgetCurrencyUsage {
  currency: string;
  used: number;
  reserved: number;
  committed: number;
  orphanedUnknown: number;
  limit: number | null;
}

export interface BudgetSummary {
  dayUtc: string;
  limits: BudgetLimits;
  dailyBillableUnitsUsed: number;
  dailyBillableUnitsLimit: number | null;
  dailyByCurrency: BudgetCurrencyUsage[];
  orphanedCount: number;
  jobOrphanedCount?: number;
  jobBillableUnitsUsed?: number;
  jobBillableUnitsLimit?: number | null;
}

export type DraftExportTarget = 'jianying' | 'capcut';

export interface DraftTargetInfo {
  target: DraftExportTarget;
  label: string;
  supported: boolean;
  usable: boolean;
  appPath?: string;
  executable?: string;
  root?: string;
  running: boolean;
  error?: string;
}

export interface DraftCompanionItem {
  kind: 'voice_track' | 'separated_bgm' | 'end_card_cta';
  label: string;
  sourceRelPath?: string;
  copiedRelPath?: string;
  includedInDraft: boolean;
  note: string;
}

export interface DraftExportResult {
  version: 1;
  receiptId: string;
  target: DraftExportTarget;
  directory: string;
  root: string;
  name: string;
  sourceHash: string;
  clips: number;
  audio: number;
  captions: number;
  productLabel: string;
  productRunning: boolean;
  canOpen: boolean;
  open?: { ok: boolean; restarted: boolean; quitPending?: boolean; message?: string };
  companions?: {
    dirRelPath?: string;
    manifestRelPath?: string;
    readmeRelPath?: string;
    items: DraftCompanionItem[];
  };
}

export const MAX_TITLE_LEN = 120;
export const MAX_TOPIC_LEN = 500;
export const MAX_REF_AUDIO_TEXT_LEN = 1000;

export interface JobsPageResponse {
  jobs: JobRecord[];
  total: number;
  limit: number;
  offset: number;
}
