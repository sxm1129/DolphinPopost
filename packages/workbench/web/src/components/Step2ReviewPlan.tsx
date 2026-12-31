import { useCallback, useEffect, useRef, useState } from 'react';
import { EDIT_RULE, MAX_PLANNED_CLIPS, productionQuoteKey, selectionContext, sourceEditLayers } from '../../../shared/types.ts';
import { isHybridWindowJob, resolveHybridShotSpans } from '../../../shared/hybrid-plan.ts';
import { hasStructuralRecipeChange, isSourceDub, requiresNarration, type ReplicationRecipe } from '../../../shared/recipe.ts';
import { defaultVideoModel, pickSupportedVideoResolution, resolveVideoModel } from '../../../shared/portrait-model.ts';
import type {
  AnchorStrategy,
  GroupedModels,
  JobModels,
  JobPlan,
  JobRecord,
  PlannedShot,
  ShotCompositionMode,
  VoiceMode,
  WorkbenchPublicConfig,
} from '../../../shared/types.ts';
import {
  api,
  formatEstimatePrice,
  type BeatWithMeta,
  type PlanWithMeta,
  type TicketedEdit,
  withCacheBuster,
} from '../api.ts';
import { getAnchorStrategyBoundaryConfirmMessage } from '../hooks/useJobDraft.ts';
import { PortraitModel, portraitChoice } from './PortraitModel.tsx';
import { ModelPicker } from './SettingsDrawer.tsx';
import { ClipCostReview, ClipReference, LayerInstructions, SourceEditCostReview, isActiveClip } from './ClipReview.tsx';
import { DirectorReview } from './DirectorPlan.tsx';
import { EditPreflightReview } from './EditPreflightReview.tsx';
import { useConfirmDialog } from './ConfirmDialog.tsx';
import { TrackReview } from './EditSelection.tsx';
import { MultiLayerPlanReview } from './MultiLayerPlanReview.tsx';
import { CaptionEraseControl } from './CaptionEraseControl.tsx';
import { ShotStrategyMatrix } from './ShotStrategyMatrix.tsx';

export const MAX_ANCHOR_PROMPT_LEN = 2000;

const WIDE_CHAR_RE =
  /[\u{1100}-\u{115f}\u{2e80}-\u{303f}\u{3040}-\u{30ff}\u{3100}-\u{9fff}\u{ac00}-\u{d7af}\u{f900}-\u{faff}\u{fe30}-\u{fe4f}\u{ff00}-\u{ff60}\u{ffe0}-\u{ffe6}\u{1f300}-\u{1faff}\u{20000}-\u{3134f}]/u;

function findPairedStarRuns(chars: string[]): [number, number][] {
  const runs: [number, number][] = [];
  chars.forEach((c, i) => {
    if (c !== '*') return;
    const last = runs[runs.length - 1];
    if (last && last[1] === i) last[1] = i + 1;
    else runs.push([i, i + 1]);
  });
  return runs.slice(0, runs.length - (runs.length % 2));
}

function unmarkCaptionText(line: string): string {
  const chars = Array.from(line.trim());
  const paired = findPairedStarRuns(chars);
  if (paired.length === 0) return chars.join('');
  const drop = new Set<number>();
  for (const [a, b] of paired) {
    for (let j = a; j < b; j++) drop.add(j);
  }
  return chars
    .filter((_c, i) => !drop.has(i))
    .join('')
    .trim();
}

export function extractCaptionHighlightChips(line: string): string[] {
  const chars = Array.from(line.trim());
  const paired = findPairedStarRuns(chars);
  const chips: string[] = [];
  for (let k = 0; k < paired.length; k += 2) {
    const open = paired[k]!;
    const close = paired[k + 1]!;
    const phrase = chars.slice(open[1], close[0]).join('').trim();
    if (phrase) chips.push(phrase);
  }
  return chips;
}

export function getBeatCapacityStatus(beat: BeatWithMeta): { charCount: number; isOver: boolean; summary: string } {
  const visible = unmarkCaptionText(beat.newText);
  const chars = Array.from(visible);
  const charCount = chars.length;

  const hasDual =
    typeof beat.maxCjk === 'number' &&
    beat.maxCjk > 0 &&
    typeof beat.maxLatin === 'number' &&
    beat.maxLatin > 0;

  if (hasDual) {
    let wide = 0;
    for (const ch of chars) {
      if (WIDE_CHAR_RE.test(ch)) wide += 1;
    }
    const narrow = charCount - wide;
    const usage = (wide ? wide / beat.maxCjk! : 0) + (narrow ? narrow / beat.maxLatin! : 0);
    const pct = Math.round(usage * 100);
    const isOver = charCount > 0 && usage > 1 + 1e-9;
    return {
      charCount,
      isOver,
      summary: `${charCount} 字 · 占宽 ${pct}%（中文上限 ${beat.maxCjk} / 拉丁上限 ${beat.maxLatin}${isOver ? '，已超容' : ''}）`,
    };
  }

  const hasMax = typeof beat.maxChars === 'number' && beat.maxChars > 0;
  const isOver = hasMax && charCount > (beat.maxChars as number);
  return {
    charCount,
    isOver,
    summary: hasMax
      ? `${charCount} / ${beat.maxChars} 字${isOver ? `（超出 ${charCount - (beat.maxChars as number)} 字）` : ''}`
      : `${charCount} 字`,
  };
}

export interface ConfirmBlockersInput {
  hasPersonImage: boolean;
  hasRefClip?: boolean;
  hasAnchorAsset: boolean;
  anchorStrategy: AnchorStrategy;
  savedAnchorStrategy?: AnchorStrategy;
  recipe?: ReplicationRecipe | null;
  voiceMode: VoiceMode;
  hasRefAudio: boolean;
  plan: PlanWithMeta;
  rewriteWarningAcked: boolean;
  config?: WorkbenchPublicConfig | null;
  videoModel: string;
  fallbackVideoModel?: string;
  ttsModel: string;
  studioModifiedAt?: string | null;
  anchorPromptStale?: boolean;
}

export const MAX_TOTAL_DURATION_SEC = 60;
export const MAX_HOST_SEGMENTS = 6;
export const MAX_BROLL_CLIPS = 5;

export function requiresMultiShotCostConfirm(plan: JobPlan): boolean {
  return plan.shots.some((s) => s.kind === 'host_talk' || isActiveClip(plan, s));
}

export function computeSecondaryShotDuration(startSec: number, endSec: number, maxClipSec = 15): number {
  return Math.max(4, Math.min(maxClipSec, Math.ceil(Math.max(0.5, endSec - startSec)) + 1));
}

export function validateSecondaryWindows(plan: JobPlan): string[] {
  const errs: string[] = [];
  const maxClipSec = plan.maxClipSec ?? 15;
  const hostTotal = plan.shots
    .filter((s) => s.kind === 'host_talk')
    .reduce((acc, s) => acc + (Number.isFinite(s.seconds) && s.seconds > 0 ? s.seconds : 0), 0);
  const timelineLimit = plan.referenceShots?.length ? plan.referenceDurationSec : Math.max(
    hostTotal,
    Number.isFinite(plan.referenceDurationSec) && plan.referenceDurationSec > 0 ? plan.referenceDurationSec : 0,
  );
  const activeSecondary = plan.shots.filter(
    (s) =>
      (s.kind === 'broll' || s.kind === 'split_screen') &&
      (plan.hasSplitScreen || s.kind === 'split_screen' || s.mode !== undefined),
  );
  if (activeSecondary.length > MAX_BROLL_CLIPS) {
    errs.push(`副轨 B-roll / 分屏 / 切镜数量 (${activeSecondary.length}) 超过上限 (${MAX_BROLL_CLIPS})`);
  }
  const windows: Array<{ id: string; start: number; end: number }> = [];
  for (const s of activeSecondary) {
    const start = s.splitStartSec ?? plan.splitStartSec;
    const end = s.splitEndSec ?? plan.splitEndSec;
    if (start !== undefined || end !== undefined) {
      const rs = start ?? 1.5;
      const re = end ?? 5.2;
      if (!Number.isFinite(rs) || !Number.isFinite(re) || re <= rs) {
        errs.push(`分镜 ${s.id} 时间窗非法（结束时间必须大于开始时间）`);
        continue;
      }
      if (re - rs > maxClipSec) {
        errs.push(`分镜 ${s.id} 时间窗跨度 ${(re - rs).toFixed(1)}s 超过单段上限 (${maxClipSec}s)`);
        continue;
      }
      if (rs < 0 || re > timelineLimit + 0.5) {
        errs.push(`分镜 ${s.id} 时间窗 (${rs.toFixed(1)}-${re.toFixed(1)}s) 超出总时长 ${timelineLimit.toFixed(1)}s`);
        continue;
      }
      windows.push({ id: s.id, start: rs, end: re });
    }
  }
  windows.sort((a, b) => a.start - b.start || a.end - b.end);
  for (let i = 1; i < windows.length; i++) {
    const prev = windows[i - 1]!;
    const curr = windows[i]!;
    if (curr.start < prev.end - 1e-6) {
      errs.push(`副轨时间窗重叠：${prev.id} (${prev.start.toFixed(1)}-${prev.end.toFixed(1)}s) 与 ${curr.id} (${curr.start.toFixed(1)}-${curr.end.toFixed(1)}s)`);
    }
  }
  return errs;
}

export function computeConfirmBlockers(input: ConfirmBlockersInput): {
  blockers: string[];
  overLimitBeats: BeatWithMeta[];
  planExceedsMaxClip: boolean;
  missingHostShot: boolean;
  emptyCloneBeats: boolean;
  missingCloneAudio: boolean;
  missingAnchor: boolean;
  anchorPromptStale: boolean;
  requiresStudioOverwriteConfirm: boolean;
} {
  const blockers: string[] = [];
  const sourceEdit = input.anchorStrategy === 'source_edit';
  const dub = isSourceDub(input.anchorStrategy, input.recipe);
  if (requiresNarration(input.anchorStrategy, input.recipe) && input.voiceMode !== 'clone_narration') {
    blockers.push('当前音轨策略需要克隆旁白，请选择克隆旁白并上传参考声音');
  }
  const maxClipSec = input.plan.maxClipSec ?? 15;
  const hostShots = input.plan.shots.filter((s) => s.kind === 'host_talk');
  const hostTotalSec = hostShots.reduce(
    (sum, s) => sum + (Number.isFinite(s.seconds) && s.seconds > 0 ? s.seconds : 0),
    0,
  );
  const hybridSourceEdit = isHybridWindowJob(
    { anchorStrategy: input.anchorStrategy, recipe: input.recipe },
    input.plan,
  );
  const singleShotOver = input.plan.shots.some(
    (s) =>
      !Number.isFinite(s.seconds) ||
      s.seconds <= 0 ||
      s.seconds > (hybridSourceEdit && s.id === 'source-edit' ? MAX_TOTAL_DURATION_SEC : maxClipSec),
  );
  const missingHostShot = hostShots.length === 0;
  const mapped = Boolean(input.plan.referenceShots?.length);
  const planExceedsMaxClip =
    singleShotOver ||
    (mapped
      ? input.plan.shots.length > MAX_PLANNED_CLIPS
      : hostShots.length > MAX_HOST_SEGMENTS || hostTotalSec > MAX_TOTAL_DURATION_SEC) ||
    (Number.isFinite(input.plan.referenceDurationSec) && input.plan.referenceDurationSec > MAX_TOTAL_DURATION_SEC);
  const secondaryWindowErrs = validateSecondaryWindows(input.plan);
  const missingCloneAudio = input.voiceMode === 'clone_narration' && !input.hasRefAudio;
  const emptyCloneBeats =
    input.voiceMode === 'clone_narration' && !input.plan.beats.some((b) => b.newText.trim().length > 0);
  const overLimitBeats = input.plan.beats.filter((b) => getBeatCapacityStatus(b).isOver);
  const switchingFromRawOriginal =
    input.savedAnchorStrategy === 'raw_original' && input.anchorStrategy !== 'raw_original';
  const missingAnchor =
    !sourceEdit && !dub &&
    input.hasPersonImage &&
    input.anchorStrategy !== 'raw_original' &&
    (!input.hasAnchorAsset || switchingFromRawOriginal);
  const anchorPromptStale =
    !sourceEdit && !dub &&
    input.hasPersonImage &&
    input.hasAnchorAsset &&
    !switchingFromRawOriginal &&
    input.anchorStrategy !== 'raw_original' &&
    Boolean(input.anchorPromptStale);

  if (sourceEdit) {
    const shot = hostShots[0];
    const allowVoiceReplace = Boolean(input.recipe && input.recipe.audioMix.mode !== 'keep_original');
    if (!input.hasPersonImage || !input.hasRefClip || !input.plan.editInputKey ||
      !input.plan.planVersion || (input.voiceMode !== 'native_host' && !allowVoiceReplace) ||
      input.plan.shots.length !== 1 || shot?.id !== 'source-edit' ||
      input.plan.referenceShots || input.plan.hasSplitScreen || (!allowVoiceReplace && input.plan.beats.length) ||
      shot.seconds !== Math.ceil(input.plan.referenceDurationSec) ||
      input.plan.referenceDurationSec < 4 ||
      input.plan.referenceDurationSec > (hybridSourceEdit ? MAX_TOTAL_DURATION_SEC : maxClipSec)) {
      blockers.push('请返回步骤①检查原视频与目标图，重新分析后再编辑');
    } else if (!shot.prompt.trim() || shot.prompt.length > MAX_ANCHOR_PROMPT_LEN) {
      blockers.push(`请填写 1–${MAX_ANCHOR_PROMPT_LEN} 字的整段编辑指令`);
    }
  }
  if (missingAnchor) {
    blockers.push('请先生成定妆照，或选择原图直出');
  }
  if (anchorPromptStale) {
    blockers.push('定妆提示词已修改，请先点击「重新生成定妆照」或恢复原提示词');
  }
  if (input.plan.rewriteWarning && !input.rewriteWarningAcked) {
    blockers.push('请先确认已核对脚本和画面');
  }
  if (input.plan.anchorPrompt.length > MAX_ANCHOR_PROMPT_LEN) {
    blockers.push(
      `定妆照提示词超过 ${MAX_ANCHOR_PROMPT_LEN} 字符上限（当前 ${input.plan.anchorPrompt.length}）`,
    );
  }
  if (input.config) {
    const effectiveVideo =
      input.videoModel.trim() ||
      input.config.defaults.video.trim() ||
      input.fallbackVideoModel?.trim() ||
      '';
    const effectiveTts = input.ttsModel.trim() || input.config.defaults.tts.trim();
    if (!input.config.baseUrl.trim() || !input.config.hasApiKey) {
      blockers.push('尚未配置 MaaS Base URL 或 API Key，请先在右上角完成设置');
    }
    if (!dub && !effectiveVideo) {
      blockers.push('尚未配置视频生成模型');
    }
    if (input.voiceMode === 'clone_narration' && !effectiveTts) {
      blockers.push('克隆旁白模式需要先配置声音克隆 / TTS 模型');
    }
  }
  if (missingCloneAudio) {
    blockers.push('克隆旁白模式需先上传参考人声');
  }
  if (hostShots.length === 0) {
    blockers.push('计划中缺少主口播分镜 (host_talk)，请返回第 1 步重新拆解');
  } else if (planExceedsMaxClip) {
    blockers.push(`分镜时长或段数超过上限（单段 ≤ ${maxClipSec}s，最多 ${mapped ? MAX_PLANNED_CLIPS : MAX_HOST_SEGMENTS} 段，成片 ≤ ${MAX_TOTAL_DURATION_SEC}s），请返回第 1 步调整后重新拆解`);
  }
  for (const wErr of secondaryWindowErrs) {
    blockers.push(wErr);
  }
  if (emptyCloneBeats) {
    blockers.push('克隆旁白模式至少需要 1 条非空字幕台词');
  }
  if (overLimitBeats.length > 0) {
    blockers.push(`有 ${overLimitBeats.length} 句文案超出字数上限，请先精简标红句子`);
  }

  return {
    blockers,
    overLimitBeats,
    planExceedsMaxClip,
    missingHostShot,
    emptyCloneBeats,
    missingCloneAudio,
    missingAnchor,
    anchorPromptStale,
    requiresStudioOverwriteConfirm: Boolean(input.studioModifiedAt),
  };
}

interface Props {
  job: JobRecord;
  config?: WorkbenchPublicConfig | null;
  models: GroupedModels;
  onJobUpdated: (job: JobRecord) => void;
  onError: (msg: string) => void;
  onGoStep?: (step: 1 | 2 | 3 | 4) => void;
  registerBeforeLeave?: (fn: (() => Promise<boolean | 'busy'>) | null) => void;
  registerDiscardChanges?: (fn: (() => void) | null) => void;
}

function getPlanFingerprint(plan: PlanWithMeta | null): string {
  if (!plan) return '';
  if (plan.planVersion) return `v:${plan.planVersion}`;
  // Exclude anchorPrompt from fallback fingerprint so regenerateAnchor (which only updates anchorPrompt)
  // never clobbers unsaved local beat edits when planVersion is absent.
  return `json:${JSON.stringify({
    referenceDurationSec: plan.referenceDurationSec,
    shotCount: plan.shotCount,
    hasSplitScreen: plan.hasSplitScreen,
    splitStartSec: plan.splitStartSec ?? null,
    splitEndSec: plan.splitEndSec ?? null,
    canvasWidth: plan.canvasWidth ?? null,
    canvasHeight: plan.canvasHeight ?? null,
    aspect: plan.aspect ?? null,
    maxClipSec: plan.maxClipSec ?? null,
    editTrack: plan.editTrack,
    editInputKey: plan.editInputKey,
    rewriteWarning: plan.rewriteWarning ?? null,
    partialRewrite: plan.partialRewrite ?? null,
    detectedLanguage: plan.detectedLanguage ?? null,
    captionShowAll: plan.captionShowAll ?? null,
    beats: plan.beats.map((b) => [
      b.index,
      b.startSec,
      b.endSec,
      b.originalText,
      b.newText,
      b.shown ?? null,
      b.maxChars ?? null,
      b.maxCjk ?? null,
      b.maxLatin ?? null,
    ]),
    shots: plan.shots.map((s) => [
      s.id,
      s.kind,
      s.seconds,
      s.aspect,
      s.prompt,
      s.splitStartSec ?? null,
      s.splitEndSec ?? null,
      s.mode ?? null,
      s.segmentIndex ?? null,
      s.timelineStartSec ?? null,
      s.timelineEndSec ?? null,
    ]),
  })}`;
}

export function Step2ReviewPlan({
  job,
  config = null,
  models,
  onJobUpdated,
  onError,
  onGoStep,
  registerBeforeLeave,
  registerDiscardChanges,
}: Props) {
  const serverPlan = job.plan as PlanWithMeta | null;
  const sourceEdit = job.anchorStrategy === 'source_edit';
  const dub = isSourceDub(job.anchorStrategy, job.recipe);
  const refClip = job.assets?.find(a => a.role === 'ref_clip');
  const editQuote = sourceEdit ? productionQuoteKey(job, config) : null;

  const [plan, setPlan] = useState<PlanWithMeta | null>(serverPlan);
  const [isDirty, setIsDirty] = useState(false);
  const [metaDirty, setMetaDirty] = useState(false);
  const [voiceModeDirty, setVoiceModeDirty] = useState(false);
  const [voiceMode, setVoiceMode] = useState<VoiceMode>(job.voiceMode);
  const [anchorStrategy, setAnchorStrategy] = useState<AnchorStrategy>(job.anchorStrategy);
  const [imageModel, setImageModel] = useState(job.models.image);
  const [videoModel, setVideoModel] = useState(job.models.video);
  const [videoResolution, setVideoResolution] = useState<JobModels['videoResolution']>(job.models.videoResolution);
  const [rewriteWarningAcked, setRewriteWarningAcked] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savingCaptions, setSavingCaptions] = useState(false);
  const [regenLoading, setRegenLoading] = useState(false);
  const [producing, setProducing] = useState(false);
  const [showCostConfirm, setShowCostConfirm] = useState(false);
  const [preflightBusy, setPreflightBusy] = useState(false);
  const [gapsAccepted, setGapsAccepted] = useState(false);
  const [redoSelection, setRedoSelection] = useState<string[]>([]);
  const [secondaryTimeDrafts, setSecondaryTimeDrafts] = useState<Record<string, string>>({});
  const costDialogRef = useRef<HTMLDialogElement>(null);
  const costPrevFocusRef = useRef<HTMLElement | null>(null);
  const confirmDialog = useConfirmDialog();

  const isLocked = ['queued', 'analyzing', 'generating', 'rendering'].includes(job.status);
  const editDisabled = isLocked || savingCaptions || producing || showCostConfirm || (sourceEdit && saving);
  const hasPersonImage = Boolean(job.assets?.some((a) => a.role === 'person_image'));
  const liveRefIds = new Set(
    (job.assets ?? [])
      .filter((a) => a.role === 'person_image' || a.role === 'layer_ref_image')
      .map((a) => a.id),
  );
  const hasEditTargetImage =
    hasPersonImage ||
    (sourceEdit &&
      (job.recipe && job.recipe.layers.length > 0
        ? job.recipe.layers.every((l) => l.refAssetIds.some((id) => liveRefIds.has(id)))
        : Boolean(job.assets?.some((a) => a.role === 'layer_ref_image'))));
  const hasRefAudio = Boolean(job.assets?.some((a) => a.role === 'ref_audio'));
  const anchorAsset = job.assets?.find((a) => a.role === 'anchor_image');
  const anchorPreviewSrc = withCacheBuster(
    job.result?.anchorImageUrl ?? anchorAsset?.url,
    anchorAsset?.createdAt,
  );

  const lastServerFpRef = useRef<string>(getPlanFingerprint(serverPlan));
  const anchorStrategyDirtyRef = useRef(false);
  const confirmedAnchorStrategyCrossRef = useRef<AnchorStrategy | null>(null);
  const imageModelDirtyRef = useRef(false);
  const videoModelDirtyRef = useRef(false);
  const videoResolutionDirtyRef = useRef(false);
  const voiceModeDirtyRef = useRef(false);
  const lastSavedVoiceModeRef = useRef<VoiceMode>(job.voiceMode);
  const pendingSaveCountRef = useRef(0);
  const pendingVoiceModeSavesRef = useRef(0);
  const inFlightRef = useRef<Promise<boolean>>(Promise.resolve(true));
  const planRef = useRef<PlanWithMeta | null>(plan);
  const isDirtyRef = useRef(isDirty);
  const voiceModeRef = useRef<VoiceMode>(voiceMode);
  const anchorStrategyRef = useRef<AnchorStrategy>(anchorStrategy);
  const imageModelRef = useRef<string>(imageModel);
  const videoModelRef = useRef<string>(videoModel);
  const videoResolutionRef = useRef<JobModels['videoResolution']>(videoResolution);
  const recommendedVideo = defaultVideoModel(models) ?? '';
  const recommendedVideoRef = useRef(recommendedVideo);
  const modelsMetaRef = useRef(models.meta);
  const isLockedRef = useRef(isLocked);
  const prevIsLockedRef = useRef(isLocked);
  const regenLoadingRef = useRef(regenLoading);
  const regenConfirmingRef = useRef(false);
  const regenConfirmSeqRef = useRef(0);
  const strategySelectSeqRef = useRef(0);
  const producingRef = useRef(producing);
  const jobRef = useRef(job);
  const jobIdRef = useRef(job.id);
  const mountedRef = useRef(true);
  const onJobUpdatedRef = useRef(onJobUpdated);
  const onErrorRef = useRef(onError);

  planRef.current = plan;
  isDirtyRef.current = isDirty;
  voiceModeRef.current = voiceMode;
  anchorStrategyRef.current = anchorStrategy;
  imageModelRef.current = imageModel;
  videoModelRef.current = videoModel;
  videoResolutionRef.current = videoResolution;
  recommendedVideoRef.current = recommendedVideo;
  modelsMetaRef.current = models.meta;
  isLockedRef.current = isLocked;
  producingRef.current = producing;
  jobRef.current = job;
  jobIdRef.current = job.id;
  onJobUpdatedRef.current = onJobUpdated;
  onErrorRef.current = onError;

  useEffect(() => {
    regenConfirmSeqRef.current += 1;
    strategySelectSeqRef.current += 1;
    regenConfirmingRef.current = false;
  }, [job.id]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const syncMetaDirty = useCallback(() => {
    if (!mountedRef.current) return;
    setMetaDirty(
      anchorStrategyDirtyRef.current ||
        imageModelDirtyRef.current ||
        videoModelDirtyRef.current ||
        videoResolutionDirtyRef.current,
    );
  }, []);

  // Reset dirty flags when job transitions into locked running status
  useEffect(() => {
    const lockedNow = isLocked && !prevIsLockedRef.current;
    prevIsLockedRef.current = isLocked;
    if (lockedNow) {
      isDirtyRef.current = false;
      setIsDirty(false);
      anchorStrategyDirtyRef.current = false;
      confirmedAnchorStrategyCrossRef.current = null;
      imageModelDirtyRef.current = false;
      videoModelDirtyRef.current = false;
      videoResolutionDirtyRef.current = false;
      voiceModeDirtyRef.current = false;
      setMetaDirty(false);
      setVoiceModeDirty(false);
      setShowCostConfirm(false);
      setRedoSelection([]);
      setSecondaryTimeDrafts({});
    }
  }, [isLocked]);

  // Sync whenever a NEW server plan arrives (e.g. after re-analyze or ref_video replacement),
  // while preserving unsaved local edits when unrelated updates (like anchor regen) arrive.
  useEffect(() => {
    const nextFp = getPlanFingerprint(serverPlan);
    if (nextFp !== lastServerFpRef.current) {
      if (serverPlan?.editInputKey && serverPlan.editInputKey === planRef.current?.editInputKey &&
          isDirtyRef.current && serverPlan.shots[0]?.prompt !== planRef.current.shots[0]?.prompt) {
        setShowCostConfirm(false);
        onErrorRef.current('编辑指令已在其他窗口更新。请复制保留本地修改，刷新后重新核对。');
        return;
      }
      // The plan event can beat the PATCH response. Keep a matching prompt in review.
      const ownSave = pendingSaveCountRef.current > 0 && serverPlan?.editInputKey &&
        serverPlan.editInputKey === planRef.current?.editInputKey &&
        serverPlan.shots[0]?.prompt === planRef.current.shots[0]?.prompt;
      lastServerFpRef.current = nextFp;
      planRef.current = serverPlan;
      setPlan(serverPlan);
      isDirtyRef.current = false;
      setIsDirty(false);
      setRewriteWarningAcked(false);
      if (!ownSave) setShowCostConfirm(false);
      setRedoSelection([]);
      setSecondaryTimeDrafts({});
    }
  }, [serverPlan]);

  useEffect(() => {
    setShowCostConfirm(false);
  }, [editQuote]);

  // Modal a11y: native dialog top-layer, focus-in, Escape dismiss, Tab trap, and focus restore
  useEffect(() => {
    if (!showCostConfirm) return;
    const dialogEl = costDialogRef.current;
    if (dialogEl) {
      if (typeof dialogEl.showModal === 'function') {
        if (!dialogEl.open) dialogEl.showModal();
      } else {
        dialogEl.setAttribute('open', '');
      }
    }
    costPrevFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const focusTimer = window.setTimeout(() => costDialogRef.current?.focus(), 0);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setShowCostConfirm(false);
        return;
      }
      if (e.key === 'Tab' && costDialogRef.current) {
        const focusables = [...costDialogRef.current.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        )];
        if (focusables.length === 0) {
          e.preventDefault();
          return;
        }
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        const active = document.activeElement as HTMLElement | null;
        const inside = active !== null && costDialogRef.current.contains(active);
        if (e.shiftKey && (!inside || active === first || active === costDialogRef.current)) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && (!inside || active === last)) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.clearTimeout(focusTimer);
      window.removeEventListener('keydown', onKeyDown);
      if (dialogEl) {
        if (typeof dialogEl.close === 'function' && dialogEl.open) dialogEl.close();
        else dialogEl.removeAttribute('open');
      }
      costPrevFocusRef.current?.focus?.();
    };
  }, [showCostConfirm]);

  useEffect(() => {
    lastSavedVoiceModeRef.current = job.voiceMode;
    if (!voiceModeDirtyRef.current && pendingVoiceModeSavesRef.current === 0) {
      setVoiceMode(job.voiceMode);
    }
  }, [job.voiceMode]);

  useEffect(() => {
    confirmedAnchorStrategyCrossRef.current = null;
  }, [job.id]);

  useEffect(() => {
    if (!anchorStrategyDirtyRef.current) {
      confirmedAnchorStrategyCrossRef.current = null;
      setAnchorStrategy(job.anchorStrategy);
    }
  }, [job.anchorStrategy]);

  useEffect(() => {
    if (!imageModelDirtyRef.current) {
      setImageModel(job.models.image);
    }
  }, [job.models.image]);

  useEffect(() => {
    if (!videoModelDirtyRef.current) {
      setVideoModel(job.models.video);
    }
  }, [job.models.video]);

  useEffect(() => {
    if (!videoResolutionDirtyRef.current) {
      setVideoResolution(job.models.videoResolution);
    }
  }, [job.models.videoResolution]);

  const anyDirty = isDirty || metaDirty || voiceModeDirty;
  const pendingDraft = anyDirty || Object.keys(secondaryTimeDrafts).length > 0;

  useEffect(() => {
    if (!anyDirty || isLocked) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [anyDirty, isLocked]);

  const savePlanInternal = useCallback(
    async (
      overrideVoiceMode?: VoiceMode,
      pass = 0,
      opts?: { allowDuringProduce?: boolean; confirmedQuote?: string | null },
    ): Promise<boolean> => {
      const outerJobIdAtStart = jobIdRef.current;
      const next = inFlightRef.current
        .catch(() => true)
        .then(async (): Promise<boolean> => {
          const currentPlan = planRef.current;
          const jobIdAtStart = jobIdRef.current;
          if (!mountedRef.current || !currentPlan || isLockedRef.current) return true;
          if (regenLoadingRef.current || (!opts?.allowDuringProduce && producingRef.current)) {
            if (mountedRef.current && jobIdRef.current === jobIdAtStart) {
              onErrorRef.current('正在重抽定妆照或提交生成，请稍后再保存');
            }
            return false;
          }
          const nextVoiceMode = overrideVoiceMode ?? voiceModeRef.current;
          const isVoiceModeSave = overrideVoiceMode !== undefined;
          let sendAnchorStrategy = anchorStrategyDirtyRef.current;
          const sendImageModel = imageModelDirtyRef.current;
          const sendVideoModel = videoModelDirtyRef.current;
          const sendVideoResolution = videoResolutionDirtyRef.current;
          const submittedStrategy = anchorStrategyRef.current;
          const submittedImageModel = imageModelRef.current;
          const submittedVideoModel = videoModelRef.current;
          const submittedVideoResolution = videoResolutionRef.current;
          const fallbackVideo = recommendedVideoRef.current;
          const autoBindVideo =
            Boolean(opts?.allowDuringProduce) &&
            !submittedVideoModel.trim() &&
            !config?.defaults.video.trim() &&
            Boolean(fallbackVideo);

          let strategyCrossCancelled = false;
          if (sendAnchorStrategy) {
            const serverJob = jobRef.current;
            const warning = getAnchorStrategyBoundaryConfirmMessage(
              serverJob.anchorStrategy,
              submittedStrategy,
              serverJob,
            );
            if (warning && confirmedAnchorStrategyCrossRef.current !== submittedStrategy) {
              const ok = await confirmDialog({
                title: '切换定妆策略？',
                message: warning,
                confirmLabel: '确认切换',
                cancelLabel: '取消',
                danger: true,
              });
              if (!mountedRef.current || jobIdRef.current !== jobIdAtStart || isLockedRef.current) {
                return opts?.allowDuringProduce ? false : true;
              }
              if (regenLoadingRef.current || (!opts?.allowDuringProduce && producingRef.current)) {
                onErrorRef.current('正在重抽定妆照或提交生成，请稍后再保存');
                return false;
              }
              if (planRef.current !== currentPlan) {
                if (!ok) {
                  const latestServerJob = jobRef.current;
                  anchorStrategyDirtyRef.current = false;
                  confirmedAnchorStrategyCrossRef.current = null;
                  anchorStrategyRef.current = latestServerJob.anchorStrategy;
                  setAnchorStrategy(latestServerJob.anchorStrategy);
                  syncMetaDirty();
                  onErrorRef.current('已取消策略切换；规划方案已更新，请核对后重新保存');
                } else {
                  onErrorRef.current('规划方案已更新，请核对后重新保存');
                }
                return false;
              }
              if (!ok) {
                const latestServerJob = jobRef.current;
                anchorStrategyDirtyRef.current = false;
                confirmedAnchorStrategyCrossRef.current = null;
                anchorStrategyRef.current = latestServerJob.anchorStrategy;
                setAnchorStrategy(latestServerJob.anchorStrategy);
                syncMetaDirty();
                sendAnchorStrategy = false;
                strategyCrossCancelled = true;
              } else {
                confirmedAnchorStrategyCrossRef.current = submittedStrategy;
              }
            }
          }
          if (strategyCrossCancelled) {
            if (opts?.allowDuringProduce) {
              return false;
            }
            if (
              overrideVoiceMode === undefined &&
              !isDirtyRef.current &&
              !sendImageModel &&
              !sendVideoModel &&
              !sendVideoResolution &&
              !voiceModeDirtyRef.current
            ) {
              return true;
            }
          }

          pendingSaveCountRef.current += 1;
          if (isVoiceModeSave) pendingVoiceModeSavesRef.current += 1;
          setSaving(true);
          if (mountedRef.current && jobIdRef.current === jobIdAtStart) onErrorRef.current('');
          let metaCommitted = false;
          const metaLabels: string[] = [];
          try {
            // Persist anchorStrategy / model edits via updateJob so they are never silently dropped
            if (sendAnchorStrategy || sendImageModel || sendVideoModel || sendVideoResolution || autoBindVideo) {
              const metaPatch: Parameters<typeof api.updateJob>[1] = {};
              if (sendAnchorStrategy) {
                metaPatch.anchorStrategy = submittedStrategy;
                metaLabels.push('定妆策略');
              }
              const modelsPatch: Partial<JobModels> = {};
              if (sendImageModel) {
                modelsPatch.image = submittedImageModel;
                metaLabels.push('生图模型');
              }
              if (autoBindVideo) {
                modelsPatch.video = fallbackVideo;
                metaLabels.push('视频模型');
              } else if (sendVideoModel) {
                modelsPatch.video = submittedVideoModel;
                metaLabels.push('视频模型');
              }
              if (sendVideoResolution) {
                modelsPatch.videoResolution = submittedVideoResolution;
                metaLabels.push('视频分辨率');
              } else if (autoBindVideo) {
                const autoRes = pickSupportedVideoResolution(
                  modelsMetaRef.current?.[fallbackVideo],
                  submittedVideoResolution,
                );
                if (autoRes !== submittedVideoResolution) {
                  modelsPatch.videoResolution = autoRes;
                  metaLabels.push('视频分辨率');
                }
              }
              if (Object.keys(modelsPatch).length > 0) metaPatch.models = modelsPatch;
              const metaRes = await api.updateJob(jobIdAtStart, metaPatch);
              if (!mountedRef.current || jobIdRef.current !== jobIdAtStart) return false;
              metaCommitted = true;
              if (sendAnchorStrategy && anchorStrategyRef.current === submittedStrategy) {
                anchorStrategyDirtyRef.current = false;
                confirmedAnchorStrategyCrossRef.current = null;
              }
              if (sendImageModel && imageModelRef.current === submittedImageModel) {
                imageModelDirtyRef.current = false;
              }
              if ((sendVideoModel || autoBindVideo) && videoModelRef.current === submittedVideoModel) {
                videoModelDirtyRef.current = false;
                if (autoBindVideo && modelsPatch.video) {
                  videoModelRef.current = modelsPatch.video;
                  setVideoModel(modelsPatch.video);
                }
              }
              if (sendVideoResolution && videoResolutionRef.current === submittedVideoResolution) {
                videoResolutionDirtyRef.current = false;
              } else if (
                autoBindVideo &&
                modelsPatch.videoResolution &&
                videoResolutionRef.current === submittedVideoResolution
              ) {
                videoResolutionRef.current = modelsPatch.videoResolution;
                setVideoResolution(modelsPatch.videoResolution);
              }
              syncMetaDirty();
              if (metaRes.job) onJobUpdatedRef.current(metaRes.job);
            }

            const res = await api.savePlan(jobIdAtStart, currentPlan, nextVoiceMode);
            if (!mountedRef.current || jobIdRef.current !== jobIdAtStart) return false;
            const savedPlan = (res.job?.plan ?? currentPlan) as PlanWithMeta;
            lastServerFpRef.current = getPlanFingerprint(savedPlan);
            lastSavedVoiceModeRef.current = res.job?.voiceMode ?? nextVoiceMode;
            if (planRef.current === currentPlan) {
              planRef.current = savedPlan;
              setPlan(savedPlan);
              isDirtyRef.current = false;
              setIsDirty(false);
            }
            if (voiceModeRef.current === nextVoiceMode) {
              voiceModeDirtyRef.current = false;
              setVoiceModeDirty(false);
            }
            if (res.job) onJobUpdatedRef.current(res.job);
            if (opts?.allowDuringProduce && res.job?.result?.anchorPromptStale) {
              onErrorRef.current('定妆策略、生图模型或定妆提示词已变更，请先点击「重新生成定妆照」后再提交生成。');
              return false;
            }
            if (opts?.confirmedQuote !== undefined && res.job && opts.confirmedQuote !== productionQuoteKey(res.job, config)) {
              onErrorRef.current(res.job.anchorStrategy === 'source_edit'
                ? '素材、模型或费用预估已更新，请重新确认。尚未提交视频生成。'
                : '费用预估已更新，请核对新报价后重新确认。尚未提交视频生成。');
              return false;
            }
            return true;
          } catch (e) {
            if (mountedRef.current && jobIdRef.current === jobIdAtStart) {
              const rawMsg = e instanceof Error ? e.message : String(e);
              const savedSummary = metaLabels.length > 0 ? metaLabels.join('/') : '任务模型配置';
              const targetLabel = jobRef.current.anchorStrategy === 'source_edit' ? '编辑指令' : '脚本';
              onErrorRef.current(
                metaCommitted ? `${savedSummary}已保存，但${targetLabel}保存失败：${rawMsg}` : rawMsg,
              );
            }
            return false;
          } finally {
            pendingSaveCountRef.current = Math.max(0, pendingSaveCountRef.current - 1);
            if (isVoiceModeSave) {
              pendingVoiceModeSavesRef.current = Math.max(0, pendingVoiceModeSavesRef.current - 1);
            }
            if (mountedRef.current) {
              setSaving(pendingSaveCountRef.current > 0);
            }
          }
        });
      inFlightRef.current = next;
      const ok = await next;
      const stillDirty =
        isDirtyRef.current ||
        anchorStrategyDirtyRef.current ||
        imageModelDirtyRef.current ||
        videoModelDirtyRef.current ||
        videoResolutionDirtyRef.current;
      if (overrideVoiceMode === undefined && ok && pass < 2 && mountedRef.current && stillDirty && !isLockedRef.current) {
        return savePlanInternal(undefined, pass + 1, opts);
      }
      if (overrideVoiceMode === undefined) {
        if (!opts?.allowDuringProduce && (!mountedRef.current || jobIdRef.current !== outerJobIdAtStart)) {
          return true;
        }
        return ok && (isLockedRef.current || !stillDirty);
      }
      return ok;
    },
    [config, syncMetaDirty, confirmDialog],
  );

  // Auto-save dirty plan/meta edits before switching steps or jobs so edits are never silently discarded
  useEffect(() => {
    if (!registerBeforeLeave) return;
    registerBeforeLeave(async () => {
      if (isLockedRef.current || !planRef.current) return true;
      if (regenLoadingRef.current || producingRef.current) {
        onErrorRef.current('正在重抽定妆照或提交生成，请稍后再切换步骤');
        return 'busy';
      }
      const hasMetaDirty =
        anchorStrategyDirtyRef.current ||
        imageModelDirtyRef.current ||
        videoModelDirtyRef.current ||
        videoResolutionDirtyRef.current;
      if (
        !isDirtyRef.current &&
        !voiceModeDirtyRef.current &&
        !hasMetaDirty &&
        pendingSaveCountRef.current === 0
      ) {
        return true;
      }
      if (pendingSaveCountRef.current > 0 && !isDirtyRef.current && !hasMetaDirty) {
        return inFlightRef.current.catch(() => false);
      }
      return savePlanInternal();
    });
    return () => registerBeforeLeave(null);
  }, [registerBeforeLeave, savePlanInternal]);

  useEffect(() => {
    if (!registerDiscardChanges) return;
    registerDiscardChanges(() => {
      const latestJob = jobRef.current;
      const latestPlan = latestJob.plan as PlanWithMeta | null;
      const nextFp = getPlanFingerprint(latestPlan);
      const planChanged = nextFp !== lastServerFpRef.current || planRef.current !== latestPlan;
      lastServerFpRef.current = nextFp;
      planRef.current = latestPlan;
      setPlan(latestPlan);
      anchorStrategyRef.current = latestJob.anchorStrategy;
      setAnchorStrategy(latestJob.anchorStrategy);
      imageModelRef.current = latestJob.models.image;
      setImageModel(latestJob.models.image);
      videoModelRef.current = latestJob.models.video;
      setVideoModel(latestJob.models.video);
      videoResolutionRef.current = latestJob.models.videoResolution;
      setVideoResolution(latestJob.models.videoResolution);
      voiceModeRef.current = latestJob.voiceMode;
      setVoiceMode(latestJob.voiceMode);
      lastSavedVoiceModeRef.current = latestJob.voiceMode;
      isDirtyRef.current = false;
      setIsDirty(false);
      anchorStrategyDirtyRef.current = false;
      confirmedAnchorStrategyCrossRef.current = null;
      imageModelDirtyRef.current = false;
      videoModelDirtyRef.current = false;
      videoResolutionDirtyRef.current = false;
      voiceModeDirtyRef.current = false;
      setMetaDirty(false);
      setVoiceModeDirty(false);
      setRedoSelection([]);
      setSecondaryTimeDrafts({});
      if (planChanged) {
        setRewriteWarningAcked(false);
        setShowCostConfirm(false);
      }
    });
    return () => registerDiscardChanges(null);
  }, [registerDiscardChanges]);

  if (!plan) {
    return (
      <div className="wb-card wb-empty-state">
        <strong className="wb-empty-title">
          {sourceEdit ? '尚未完成原视频分析' : '尚未生成复刻拆解方案'}
        </strong>
        <p className="wb-muted" style={{ margin: 0 }}>
          {sourceEdit
            ? '请先在步骤 ① 上传原视频与目标图并运行分析，随后回到此处核对编辑指令与预估费用。'
            : '请先在「① 素材与克隆试听」上传参考视频并完成本地拆解，随后在此调整台词、分镜与定妆首帧。'}
        </p>
        {onGoStep && (
          <div className="wb-row" style={{ marginTop: 4 }}>
            {isLocked ? (
              <>
                <button
                  type="button"
                  className="wb-btn wb-btn-primary"
                  onClick={() => onGoStep(3)}
                >
                  查看当前制作进度 →
                </button>
                <button
                  type="button"
                  className="wb-btn"
                  onClick={() => onGoStep(1)}
                >
                  返回步骤 ①
                </button>
              </>
            ) : (
              <button
                type="button"
                className="wb-btn wb-btn-primary"
                onClick={() => onGoStep(1)}
              >
                ← 返回步骤 ① 上传素材
              </button>
            )}
          </div>
        )}
      </div>
    );
  }

  const applyPlanUpdate = (updater: (prev: PlanWithMeta) => PlanWithMeta) => {
    if (isLockedRef.current || producingRef.current) return;
    const prev = planRef.current;
    if (!prev) return;
    const next = updater(prev);
    planRef.current = next;
    isDirtyRef.current = true;
    setPlan(next);
    setIsDirty(true);
  };

  const updateBeat = (idx: number, newText: string) => {
    applyPlanUpdate((prev) => ({
      ...prev,
      beats: prev.beats.map((b) => (b.index === idx ? { ...b, newText } : b)),
    }));
  };

  const updateShotPrompt = (shotId: string, prompt: string) => {
    applyPlanUpdate((prev) => ({
      ...prev,
      shots: prev.shots.map((s) => (s.id === shotId ? { ...s, prompt } : s)),
    }));
  };

  const updateShotPatch = (shotId: string, patch: Partial<PlannedShot>) => {
    applyPlanUpdate((prev) => ({
      ...prev,
      shots: prev.shots.map((s) => (s.id === shotId ? { ...s, ...patch } : s)),
    }));
  };

  const handleVoiceModeChange = async (nextMode: VoiceMode) => {
    if (isLocked || saving || regenLoading || producing || nextMode === voiceMode) return;
    if (nextMode === 'native_host' && requiresNarration(anchorStrategyRef.current, jobRef.current.recipe)) {
      return;
    }
    const prevMode = lastSavedVoiceModeRef.current;
    voiceModeDirtyRef.current = true;
    setVoiceModeDirty(true);
    voiceModeRef.current = nextMode;
    setVoiceMode(nextMode);
    const ok = await savePlanInternal(nextMode);
    if (!mountedRef.current) return;
    if (!ok && voiceModeRef.current === nextMode) {
      voiceModeDirtyRef.current = false;
      setVoiceModeDirty(false);
      voiceModeRef.current = prevMode;
      setVoiceMode(prevMode);
    }
  };

  const handleRegenAnchor = async () => {
    if (
      !hasPersonImage ||
      regenLoadingRef.current ||
      regenConfirmingRef.current ||
      producingRef.current ||
      pendingSaveCountRef.current > 0 ||
      saving ||
      isLockedRef.current
    ) {
      return;
    }
    const currentPlan = planRef.current;
    if (!currentPlan) return;
    if (currentPlan.anchorPrompt.length > MAX_ANCHOR_PROMPT_LEN) {
      onError(`定妆照提示词超过 ${MAX_ANCHOR_PROMPT_LEN} 字符上限，请精简后再重新生成。`);
      return;
    }
    const jobIdAtStart = jobRef.current.id;
    const personAssetIdAtStart = jobRef.current.assets?.find((a) => a.role === 'person_image')?.id ?? null;
    const planVersionAtStart = currentPlan.planVersion;
    const submittedStrategy = anchorStrategy;
    const submittedImageModel = imageModel.trim() || config?.defaults.image || '';
    const confirmImage = submittedStrategy !== 'raw_original';
    if (confirmImage) {
      if (!submittedImageModel) {
        onError('请先选择生图模型，或切换为原图直出。');
        return;
      }
      const item = jobRef.current.estimate?.items.find(i => i.label === '人物定妆照' && i.model === submittedImageModel);
      const cost = item?.estimatedCny != null
        ? '预估 ' + formatEstimatePrice(item.estimatedCny, jobRef.current.estimate?.currency) : '单价未知，按服务商实际用量计费';
      const confirmSeq = ++regenConfirmSeqRef.current;
      regenConfirmingRef.current = true;
      let ok = false;
      try {
        ok = await confirmDialog({
          title: '确认生成人物定妆照？',
          message: '将人物图与提示词发送给 ' + submittedImageModel + '，生成 1 张定妆照。' +
            cost + '。每次重新生成都可能收费，本次不生成视频。确认继续？',
          confirmLabel: '确认生成',
          cancelLabel: '取消',
        });
      } finally {
        if (regenConfirmSeqRef.current === confirmSeq) {
          regenConfirmingRef.current = false;
        }
      }
      if (
        !ok ||
        regenConfirmSeqRef.current !== confirmSeq ||
        !mountedRef.current ||
        jobIdRef.current !== jobIdAtStart ||
        isLockedRef.current ||
        regenLoadingRef.current ||
        producingRef.current ||
        pendingSaveCountRef.current > 0
      ) {
        return;
      }
      const latestPersonAssetId = jobRef.current.assets?.find((a) => a.role === 'person_image')?.id ?? null;
      if (latestPersonAssetId !== personAssetIdAtStart || planRef.current?.planVersion !== planVersionAtStart) {
        onErrorRef.current('人物图或规划方案已变更，请核对后重新生成定妆照。');
        return;
      }
    }
    regenLoadingRef.current = true;
    setRegenLoading(true);
    onError('');
    try {
      const res = await api.regenerateAnchor(jobIdAtStart, {
        prompt: currentPlan.anchorPrompt,
        strategy: submittedStrategy,
        imageModel: submittedImageModel,
        confirmImage,
      });
      if (!mountedRef.current || jobIdRef.current !== jobIdAtStart) return;
      if (anchorStrategyRef.current === submittedStrategy) {
        anchorStrategyDirtyRef.current = false;
        confirmedAnchorStrategyCrossRef.current = null;
      }
      if (imageModelRef.current === imageModel) {
        imageModelDirtyRef.current = false;
      }
      if (res.job?.plan && planRef.current) {
        const localPlan = planRef.current;
        const nextServerPlan = res.job.plan;
        const onlyPromptSynced =
          localPlan.anchorPrompt === currentPlan.anchorPrompt &&
          localPlan.anchorPrompt.trim() === nextServerPlan.anchorPrompt.trim() &&
          localPlan.hasSplitScreen === nextServerPlan.hasSplitScreen &&
          JSON.stringify(localPlan.beats) === JSON.stringify(nextServerPlan.beats) &&
          JSON.stringify(localPlan.shots) === JSON.stringify(nextServerPlan.shots);
        if (onlyPromptSynced) {
          planRef.current = nextServerPlan;
          setPlan(nextServerPlan);
          isDirtyRef.current = false;
          setIsDirty(false);
        }
      }
      syncMetaDirty();
      if (res.job) onJobUpdatedRef.current(res.job);
    } catch (e) {
      if (mountedRef.current && jobIdRef.current === jobIdAtStart) {
        onErrorRef.current(e instanceof Error ? e.message : String(e));
      }
    } finally {
      regenLoadingRef.current = false;
      if (mountedRef.current) {
        setRegenLoading(false);
      }
    }
  };

  const maxClipSec = plan.maxClipSec ?? 15;
  const hasMultiLayers = Boolean(job.recipe && job.recipe.layers.length > 1);
  const hostShots = plan.shots.filter((s) => s.kind === 'host_talk');
  const hostShot = hostShots[0];
  const layeredMux = plan.layerStrategyResolved === 'layered_mux';
  const layerCount = sourceEditLayers(plan, job.recipe).length;
  const staleLayerQuote = layerCount > 0 && job.estimate && job.estimate.items.filter(i => i.clipId === 'source-edit').length !== layerCount;
  const canRedo = !dub && !sourceEdit && Boolean(job.result?.outputMp4Url);
  const activeClips = plan.shots.filter((s) => isActiveClip(plan, s));
  const redoClipIds = canRedo ? activeClips.filter((s) => redoSelection.includes(s.id)).map((s) => s.id) : [];
  const needsCostConfirmModal = sourceEdit || requiresMultiShotCostConfirm(plan) || redoClipIds.length > 0;
  const hasAnchorAsset = Boolean(anchorAsset);
  const effectiveImageModel = imageModel.trim() || config?.defaults.image?.trim() || '';
  const savedEffectiveImageModel = job.models.image.trim() || config?.defaults.image?.trim() || '';
  const anchorPromptStale =
    hasPersonImage &&
    hasAnchorAsset &&
    anchorStrategy !== 'raw_original' &&
    job.anchorStrategy !== 'raw_original' &&
    (Boolean(job.result?.anchorPromptStale) ||
      plan.anchorPrompt.trim() !== (serverPlan?.anchorPrompt?.trim() ?? '') ||
      anchorStrategy !== job.anchorStrategy ||
      effectiveImageModel !== savedEffectiveImageModel);
  const narrationRequired = requiresNarration(anchorStrategy, job.recipe);
  const nativeHostHintId = `step2-voice-mode-native-hint-${job.id}`;
  const gate = computeConfirmBlockers({
    hasPersonImage: sourceEdit ? hasEditTargetImage : hasPersonImage,
    hasRefClip: Boolean(job.assets?.some((a) => a.role === 'ref_clip')),
    hasAnchorAsset,
    anchorStrategy,
    savedAnchorStrategy: job.anchorStrategy,
    recipe: job.recipe,
    voiceMode,
    hasRefAudio,
    plan,
    rewriteWarningAcked,
    config,
    videoModel,
    fallbackVideoModel: recommendedVideo,
    ttsModel: job.models.tts,
    studioModifiedAt: job.result?.studioModifiedAt,
    anchorPromptStale,
  });
  const editModel = resolveVideoModel(videoModel, config?.defaults.video, models);
  const portrait = plan.portraitEdit ? portraitChoice(models, editModel,
    videoResolution, Math.ceil(plan.referenceDurationSec), plan.aspect) : null;
  const gaps: string[] = [];
  let missingSince: number | undefined;
  for (const point of plan.editTrack?.points ?? []) {
    if (!point.box) missingSince ??= point.t;
    else if (missingSince !== undefined) {
      gaps.push(missingSince.toFixed(2) + '–' + point.t.toFixed(2) + ' 秒');
      missingSince = undefined;
    }
  }
  if (missingSince !== undefined) gaps.push(missingSince.toFixed(2) + '–' + plan.referenceDurationSec.toFixed(2) + ' 秒');
  const gapWarning = gaps.length > 0 && (
    <div className="wb-alert-warn" role="alert">
      <strong>部分区间未跟踪到目标</strong>
      <div>选段内约 {gaps.join('、')} 会保留原画面，模型仍按整段计费。如果目标仍在画面中，请返回第 1 步重新框选或缩短选段。</div>
    </div>
  );
  const confirmBlocked = gate.blockers.length > 0;
  const confirmBlockedTitle = gate.blockers[0];
  const reviewDisabled = producing || saving || regenLoading || isLocked || confirmBlocked || (gaps.length > 0 && !gapsAccepted);
  const editableShots = plan.shots;

  const prepareConfirmation = async () => {
    const jobIdAtStart = jobIdRef.current;
    const confirmedQuote = productionQuoteKey({ ...jobRef.current, voiceMode: voiceModeRef.current }, config);
    const saved = await savePlanInternal(undefined, 0, { allowDuringProduce: true, confirmedQuote });
    if (!mountedRef.current || jobIdRef.current !== jobIdAtStart || isLockedRef.current) return null;
    if (!saved) {
      setShowCostConfirm(false);
      return null;
    }
    const latestPlan = planRef.current;
    if (!latestPlan) {
      setShowCostConfirm(false);
      return null;
    }
    const planVersion = latestPlan.planVersion;
    const currentJob = jobRef.current;
    const latestRedoClipIds =
      !isSourceDub(currentJob.anchorStrategy, currentJob.recipe) &&
      currentJob.anchorStrategy !== 'source_edit' &&
      Boolean(currentJob.result?.outputMp4Url)
        ? latestPlan.shots
            .filter((s) => isActiveClip(latestPlan, s) && redoSelection.includes(s.id))
            .map((s) => s.id)
        : [];
    return {
      planVersion,
      confirmClips: true as const,
      confirmedPlan: latestPlan,
      confirmedQuote,
      ...(latestRedoClipIds.length ? { redoClipIds: latestRedoClipIds } : {}),
    };
  };

  const executeProduce = async (edit?: TicketedEdit) => {
    if (sourceEdit !== Boolean(edit)) return;
    if (edit && (edit.planVersion !== planRef.current?.planVersion || edit.confirmedQuote !== editQuote)) {
      setShowCostConfirm(false);
      onError('编辑方案或费用已变化，请重新预检。');
      return;
    }
    if (confirmBlocked || isLockedRef.current || saving || regenLoadingRef.current || producingRef.current) return;
    const jobIdAtStart = jobIdRef.current;
    setShowCostConfirm(false);
    producingRef.current = true;
    setProducing(true);
    onError('');
    try {
      const confirmation = edit ?? await prepareConfirmation();
      if (!confirmation) return;
      const res = await api.startProduce(jobIdAtStart, confirmation);
      if (!mountedRef.current || jobIdRef.current !== jobIdAtStart) return;
      if (res.job) onJobUpdatedRef.current(res.job);
    } catch (e) {
      if (mountedRef.current && jobIdRef.current === jobIdAtStart) {
        onErrorRef.current(e instanceof Error ? e.message : String(e));
      }
    } finally {
      producingRef.current = false;
      if (mountedRef.current) {
        setProducing(false);
      }
    }
  };

  const handleConfirmProduce = async () => {
    if (confirmBlocked || isLocked || saving || regenLoadingRef.current || producingRef.current) return;
    if (gate.requiresStudioOverwriteConfirm) {
      const jobIdAtStart = jobRef.current.id;
      const ok = await confirmDialog({
        title: '覆盖 Studio 修改？',
        message: '检测到该任务已在 Popost Video Studio 中手动修改过，重新生成成片将覆盖 Studio 的手动修改。确定继续吗？',
        confirmLabel: '继续生成',
        cancelLabel: '取消',
        danger: true,
      });
      if (!ok || !mountedRef.current || jobIdRef.current !== jobIdAtStart || isLockedRef.current || regenLoadingRef.current || producingRef.current) {
        return;
      }
    }
    if (needsCostConfirmModal) {
      setGapsAccepted(false);
      setShowCostConfirm(true);
      return;
    }
    await executeProduce();
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      {plan.rewriteWarning && (
        <div className="wb-alert-warn" role="alert">
          <div style={{ marginBottom: 8 }}>
            <strong>生成前请核对{plan.partialRewrite ? '（部分句子沿用原文）' : ''} · </strong>
            {plan.rewriteWarning}
          </div>
          <label className="wb-row" style={{ cursor: editDisabled ? 'not-allowed' : 'pointer' }}>
            <input
              id="step2-rewrite-ack"
              name="rewriteWarningAcked"
              type="checkbox"
              checked={rewriteWarningAcked}
              disabled={editDisabled}
              onChange={(e) => {
                if (isLockedRef.current || producingRef.current) return;
                setRewriteWarningAcked(e.target.checked);
              }}
            />
            <span>我已核对脚本和画面，继续查看费用</span>
          </label>
        </div>
      )}

      {(isDirty || metaDirty) && !isLocked && (
        <div className="wb-alert-warn wb-alert-dismissible">
          <span>{sourceEdit ? '编辑指令尚未保存，切换步骤时将自动保存。' : '当前文案、提示词或定妆配置存在未保存修改（切换步骤时将自动保存，也可手动点击「保存修改」）。'}</span>
          <button
            type="button"
            className="wb-btn wb-btn-sm"
            onClick={() => void savePlanInternal()}
            disabled={saving || regenLoading || producing}
          >
            {saving ? '保存中...' : '立即保存'}
          </button>
        </div>
      )}

      {sourceEdit ? (
        <div className="wb-card">
        <div className="wb-card-title">
          <span>整段编辑 · 原片 {plan.shotCount} 镜 · {plan.referenceDurationSec.toFixed(1)}s</span>
          {(!layeredMux || metaDirty) && <button type="button" className="wb-btn wb-btn-sm"
            onClick={() => void savePlanInternal()} disabled={saving || editDisabled}>
            {saving ? '保存中...' : '保存修改'}
          </button>}
        </div>
          {plan.director && <DirectorReview key={plan.planVersion} plan={plan.director} track={plan.editTrack} clip={refClip} />}
          {gapWarning}
          <details className="dir-plan" open={!plan.director || undefined}>
          <summary>查看跟踪视频与编辑指令</summary>
          <div className="wb-field">
          {!layeredMux && <div className="wb-muted">{EDIT_RULE[job.editTarget ?? 'auto'] || '按指令识别替换对象。'} 如需更改替换对象，请返回步骤①。</div>}
          {plan.portraitEdit && (
            <strong>
              {hasMultiLayers
                ? '多主体替换 · 请核对各图层跟踪区域。确认后将按各层策略编辑并逐镜质检。'
                : '一键换人 · 请核对各镜中的目标。确认后自动修整头部轮廓、保留原服装并逐镜质检。'}
            </strong>
          )}
          {plan.editReference && <span className="wb-muted">模型输入 {plan.editReference.width}×{plan.editReference.height} · 本地合成 {plan.canvasWidth}×{plan.canvasHeight}</span>}
          {job.recipe && job.recipe.layers.length > 1 ? (
            <MultiLayerPlanReview
              job={job}
              plan={plan}
              refClip={refClip}
              disabled={editDisabled}
              onJobUpdated={onJobUpdated}
              onError={onError}
            />
          ) : (
            plan.editTrack && refClip && <TrackReview key={refClip.id} asset={refClip}
              track={plan.editTrack} duration={plan.referenceDurationSec} />
          )}
          {layeredMux ? <LayerInstructions job={job} plan={plan} /> : <>
            <label className="wb-label" htmlFor="step2-edit-prompt">整段编辑指令</label>
            {hostShot && <textarea id="step2-edit-prompt" name="editPrompt" className="wb-textarea" rows={5}
              value={hostShot.prompt} maxLength={MAX_ANCHOR_PROMPT_LEN} disabled={editDisabled}
              onChange={(e) => updateShotPrompt(hostShot.id, e.target.value)} />}
            {hostShot && <ClipReference plan={plan} clip={hostShot} quality={job.result?.quality}
              disabled={editDisabled} maxLength={MAX_ANCHOR_PROMPT_LEN}
              onEdit={(prompt) => updateShotPrompt(hostShot.id, prompt)} />}
            <span className="wb-muted">保留原声和台词，全部镜头一次编辑。如需切换模式或更换目标图，请回到步骤①重新分析。</span>
          </>}
          </div>
          </details>
        </div>
      ) : <>
      <div className="wb-card">
        <div className="wb-card-title">
          <div className="wb-row">
            <span>逐句卡点新文案（共 {plan.beats.length} 句 · {plan.shotCount} 镜头）</span>
            {plan.canvasWidth && plan.canvasHeight && (
              <span className="wb-badge wb-badge-muted">
                {plan.canvasWidth}×{plan.canvasHeight}
                {plan.aspect ? ` (${plan.aspect})` : ''}
              </span>
            )}
            {plan.detectedLanguage && (
              <span className="wb-badge wb-badge-muted">检测语言: {plan.detectedLanguage}</span>
            )}
            {plan.captionShowAll && (
              <span className="wb-badge wb-badge-accent">全量字幕显示（含 ASR 无烧录句）</span>
            )}
            {(isDirty || metaDirty) && <span className="wb-badge wb-badge-warn">未保存</span>}
          </div>
          <button
            type="button"
            className="wb-btn wb-btn-sm"
            onClick={() => void savePlanInternal()}
            disabled={saving || regenLoading || producing || isLocked}
          >
            {saving ? '保存中...' : '保存修改'}
          </button>
        </div>

        <div className="wb-muted" style={{ fontSize: 11 }}>
          容量说明：成对包裹的 <code>*重点词*</code> 仅用于高亮、不计入可见字数；中/日/韩及全角符号按「中文上限」计，英文/数字/半角符号按「拉丁上限」计。
        </div>

        {gate.overLimitBeats.length > 0 && (
          <div className="wb-alert-err" role="alert">
            有 {gate.overLimitBeats.length} 句新文案超出单句字数上限，服务端将拦截付费生视频，请先精简标红句子。
          </div>
        )}
        {gate.missingHostShot && (
          <div className="wb-alert-err" role="alert">
            <div>计划中缺少主口播分镜，请返回「① 素材与克隆试听」重新拆解。</div>
            <details className="wb-tech-details">
              <summary>技术详情</summary>
              <code>缺失分镜类型枚举：host_talk</code>
            </details>
          </div>
        )}
        {gate.planExceedsMaxClip && (
          <div className="wb-alert-err" role="alert">
            当前方案分镜时长或段数超出上限（单段 ≤ {maxClipSec}s，最多 {plan.referenceShots?.length ? MAX_PLANNED_CLIPS : MAX_HOST_SEGMENTS} 段，成片 ≤ {MAX_TOTAL_DURATION_SEC}s，当前参考 {plan.referenceDurationSec.toFixed(1)}s / 首段 {hostShot?.seconds.toFixed(1) ?? '0.0'}s），请返回「① 素材与克隆试听」缩短裁切区间后重新拆解。
          </div>
        )}
        {gate.emptyCloneBeats && (
          <div className="wb-alert-err" role="alert">
            克隆旁白模式至少需要 1 条非空字幕台词，请补充文案后再提交生成。
          </div>
        )}

        <div className="wb-beat-table">
          {plan.beats.length === 0 ? (
            <div className="wb-alert-warn" role="status">
              未识别到字幕或台词（可能是纯音乐/无口播视频，或本地 OCR/ASR 未检出文字）。若需配音或字幕，可先在步骤①检查工具健康度后重新拆解。
            </div>
          ) : (
            plan.beats.map((b) => {
              const capStatus = getBeatCapacityStatus(b);
              const isOver = capStatus.isOver;
              const highlightChips = extractCaptionHighlightChips(b.newText);

              return (
                <div className="wb-beat-row" key={b.index}>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                    <span className="wb-muted" style={{ fontFamily: 'var(--font-mono)' }}>
                      {b.startSec.toFixed(1)}-{b.endSec.toFixed(1)}s
                    </span>
                    {b.shown === false && (
                      <span className="wb-badge wb-badge-warn" style={{ alignSelf: 'flex-start' }}>
                        无原烧录字幕 (ASR)
                      </span>
                    )}
                  </div>
                  <span className="wb-muted" title={b.originalText}>
                    {b.originalText}
                  </span>
                  <div className="wb-beat-edit-col" style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                    <textarea
                      id={`step2-beat-${b.index}`}
                      name={`beat_${b.index}`}
                      className={`wb-textarea wb-beat-textarea ${isOver ? 'wb-input-err' : ''}`}
                      aria-label={`第 ${b.index + 1} 句新文案（${b.startSec.toFixed(1)}-${b.endSec.toFixed(1)}s）`}
                      rows={2}
                      value={b.newText}
                      disabled={editDisabled}
                      onChange={(e) => updateBeat(b.index, e.target.value)}
                    />
                    {highlightChips.length > 0 && (
                      <div className="wb-highlight-chips" role="group" aria-label={`第 ${b.index + 1} 句高亮重点词预览`}>
                        <span className="wb-muted" style={{ fontSize: 11 }}>高亮预览</span>
                        {highlightChips.map((chip, chipIdx) => (
                          <span key={`${chipIdx}-${chip}`} className="wb-badge wb-badge-accent wb-highlight-chip">
                            {chip}
                          </span>
                        ))}
                      </div>
                    )}
                    <div className="wb-char-meta">
                      <span className={isOver ? 'wb-char-over' : 'wb-muted'}>{capStatus.summary}</span>
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>

      {editableShots.length > 0 && (
        <div className="wb-card">
          <div className="wb-card-title">
            <span>分镜画面提示词 · {activeClips.length} 段素材</span>
            {plan.referenceShots?.length ? (
              <span className="wb-badge wb-badge-accent">逐镜复刻 · {plan.referenceShots.length} 个参考镜头</span>
            ) : null}
          </div>
          {plan.mappingWarning && <div className="wb-alert-warn" role="status">{plan.mappingWarning}</div>}
          {canRedo && (
            <div className="wb-muted">
              勾选要重做的素材，其他素材沿用缓存。未勾选时仅生成缺失或参数变化的素材。
            </div>
          )}
          {editableShots.map((shot) => {
            const isSecondary = shot.kind === 'broll' || shot.kind === 'split_screen';
            const isActiveSecondary = isSecondary && isActiveClip(plan, shot);
            const shotMode: ShotCompositionMode =
              shot.mode === 'overlay' || shot.mode === 'cutaway' || shot.mode === 'split_screen'
                ? shot.mode
                : 'split_screen';
            const shotLabel =
              shot.kind === 'host_talk'
                ? hostShots.length > 1 && typeof shot.segmentIndex === 'number'
                  ? `主视频第 ${shot.segmentIndex + 1} 段`
                  : '主视频镜头'
                : !isActiveSecondary
                  ? 'B-roll 占位（未启用）'
                  : shotMode === 'cutaway'
                    ? '全屏切镜'
                    : shotMode === 'overlay'
                      ? '画中画 B-roll'
                      : '分屏镜头';
            const timelineRange =
              shot.kind === 'host_talk' &&
              typeof shot.timelineStartSec === 'number' &&
              typeof shot.timelineEndSec === 'number'
                ? ` · 时间轴 ${shot.timelineStartSec.toFixed(1)}-${shot.timelineEndSec.toFixed(1)}s`
                : '';
            const splitRange =
              isSecondary &&
              typeof shot.splitStartSec === 'number' &&
              Number.isFinite(shot.splitStartSec) &&
              typeof shot.splitEndSec === 'number' &&
              Number.isFinite(shot.splitEndSec)
                ? ` · 窗口 ${shot.splitStartSec.toFixed(1)}-${shot.splitEndSec.toFixed(1)}s`
                : '';
            const inputId = `step2-shot-${shot.id}`;
            return (
              <div className="wb-field" key={shot.id} style={{ gap: 6 }}>
                <ClipReference plan={plan} clip={shot} quality={job.result?.quality}
                  disabled={editDisabled} maxLength={MAX_ANCHOR_PROMPT_LEN}
                  onEdit={(prompt) => updateShotPrompt(shot.id, prompt)} />
                <label className="wb-label" htmlFor={inputId}>
                  {shot.id} · {shotLabel} · 请求 {shot.seconds.toFixed(1)}s · {shot.aspect}
                  {timelineRange}
                  {splitRange}
                </label>
                {canRedo && (!isSecondary || isActiveSecondary) && (
                  <label className="wb-row wb-label">
                    <input
                      id={`step2-redo-${shot.id}`}
                      name={`redo_${shot.id}`}
                      type="checkbox" aria-label={`重做 ${shot.id}`}
                      disabled={editDisabled}
                      checked={redoClipIds.includes(shot.id)}
                      onChange={(e) => {
                        const selected = e.target.checked;
                        setRedoSelection((ids) => selected ? [...ids, shot.id] : ids.filter((id) => id !== shot.id));
                      }}
                    />
                    付费重做本段
                  </label>
                )}
                {isSecondary && (
                  <div className="wb-row" style={{ gap: 8, flexWrap: 'wrap' }}>
                    <select
                      id={`step2-mode-${shot.id}`}
                      name={`mode_${shot.id}`}
                      className="wb-select"
                      aria-label={`${shot.id} 合成模式`}
                      style={{ width: 'auto' }}
                      value={isActiveSecondary ? shotMode : ''}
                      disabled={editDisabled}
                      onChange={(e) => {
                        const raw = e.target.value;
                        if (!raw) return;
                        const nextMode = raw as ShotCompositionMode;
                        updateShotPatch(shot.id, {
                          mode: nextMode,
                          kind: nextMode === 'split_screen' ? 'split_screen' : 'broll',
                        });
                      }}
                    >
                      {!isActiveSecondary && <option value="">未启用（选择模式以启用）</option>}
                      <option value="split_screen">分屏</option>
                      <option value="overlay">画中画</option>
                      <option value="cutaway">全屏切镜</option>
                    </select>
                    <label className="wb-muted" style={{ fontSize: 12 }}>
                      开始(s)
                      <input
                        id={`step2-start-${shot.id}`}
                        name={`splitStart_${shot.id}`}
                        type="number"
                        step="0.1"
                        min={0}
                        max={MAX_TOTAL_DURATION_SEC}
                        aria-label={`${shot.id} 开始时间（秒）`}
                        className="wb-input wb-price-num"
                        style={{ width: 76, marginLeft: 4 }}
                        value={secondaryTimeDrafts[`${shot.id}:start`] ?? String(shot.splitStartSec ?? plan.splitStartSec ?? 1.5)}
                        disabled={editDisabled}
                        onChange={(e) => {
                          const raw = e.target.value;
                          setSecondaryTimeDrafts((prev) => ({ ...prev, [`${shot.id}:start`]: raw }));
                          if (raw.trim() === '') return;
                          const v = Number(raw);
                          if (!Number.isFinite(v)) return;
                          const endVal = shot.splitEndSec ?? plan.splitEndSec ?? 5.2;
                          updateShotPatch(shot.id, {
                            splitStartSec: v,
                            seconds: computeSecondaryShotDuration(v, endVal, maxClipSec),
                          });
                        }}
                        onBlur={() => {
                          setSecondaryTimeDrafts((prev) => {
                            if (!(`${shot.id}:start` in prev)) return prev;
                            const next = { ...prev };
                            delete next[`${shot.id}:start`];
                            return next;
                          });
                        }}
                      />
                    </label>
                    <label className="wb-muted" style={{ fontSize: 12 }}>
                      结束(s)
                      <input
                        id={`step2-end-${shot.id}`}
                        name={`splitEnd_${shot.id}`}
                        type="number"
                        step="0.1"
                        min={0.1}
                        max={MAX_TOTAL_DURATION_SEC}
                        aria-label={`${shot.id} 结束时间（秒）`}
                        className="wb-input wb-price-num"
                        style={{ width: 76, marginLeft: 4 }}
                        value={secondaryTimeDrafts[`${shot.id}:end`] ?? String(shot.splitEndSec ?? plan.splitEndSec ?? 5.2)}
                        disabled={editDisabled}
                        onChange={(e) => {
                          const raw = e.target.value;
                          setSecondaryTimeDrafts((prev) => ({ ...prev, [`${shot.id}:end`]: raw }));
                          if (raw.trim() === '') return;
                          const v = Number(raw);
                          if (!Number.isFinite(v)) return;
                          const startVal = shot.splitStartSec ?? plan.splitStartSec ?? 1.5;
                          updateShotPatch(shot.id, {
                            splitEndSec: v,
                            seconds: computeSecondaryShotDuration(startVal, v, maxClipSec),
                          });
                        }}
                        onBlur={() => {
                          setSecondaryTimeDrafts((prev) => {
                            if (!(`${shot.id}:end` in prev)) return prev;
                            const next = { ...prev };
                            delete next[`${shot.id}:end`];
                            return next;
                          });
                        }}
                      />
                    </label>
                  </div>
                )}
                {isSecondary && (
                  <details className="wb-tech-details">
                    <summary>技术详情</summary>
                    <code>当前合成模式枚举：{isActiveSecondary ? shotMode : '未启用'}（split_screen / overlay / cutaway）</code>
                  </details>
                )}
                <textarea
                  id={inputId}
                  name={inputId}
                  className="wb-textarea"
                  value={shot.prompt}
                  maxLength={MAX_ANCHOR_PROMPT_LEN}
                  disabled={editDisabled}
                  onChange={(e) => updateShotPrompt(shot.id, e.target.value)}
                  placeholder={`编辑该${shotLabel}的画面生成提示词`}
                />
              </div>
            );
          })}
        </div>
      )}

      <div className="wb-card">
        <div className="wb-card-title">
          <span>人物首帧 · 核对定妆照</span>
          {!hasPersonImage && <span className="wb-badge wb-badge-muted">未上传人物图</span>}
          {gate.missingAnchor && <span className="wb-badge wb-badge-err">待生成定妆照</span>}
          {gate.anchorPromptStale && <span className="wb-badge wb-badge-warn">定妆提示词已修改，待重抽</span>}
        </div>
        <div className="wb-grid-2">
          <div className="wb-field">
            <label className="wb-label" htmlFor="step2-image-model">
              生图模型
            </label>
            <ModelPicker
              id="step2-image-model"
              value={imageModel}
              primaryOptions={models.image}
              allOptions={models.all}
              disabled={editDisabled}
              onChange={(nextValue) => {
                if (isLockedRef.current || producingRef.current) return;
                imageModelDirtyRef.current = true;
                imageModelRef.current = nextValue;
                setImageModel(nextValue);
                syncMetaDirty();
              }}
            />
          </div>
          <div className="wb-field">
            <label className="wb-label" htmlFor="step2-anchor-strategy">
              保真策略
            </label>
            <select
              id="step2-anchor-strategy"
              name="anchorStrategy"
              className="wb-select"
              value={anchorStrategy}
              disabled={editDisabled}
              onChange={(e) => {
                if (isLockedRef.current || producingRef.current) return;
                const nextStrategy = e.target.value as AnchorStrategy;
                const jobIdAtStart = jobRef.current.id;
                const seq = ++strategySelectSeqRef.current;
                const serverJob = jobRef.current;
                const warning = getAnchorStrategyBoundaryConfirmMessage(
                  serverJob.anchorStrategy,
                  nextStrategy,
                  serverJob,
                );
                void (async () => {
                  if (warning) {
                    const ok = await confirmDialog({
                      title: '切换定妆策略？',
                      message: warning,
                      confirmLabel: '确认切换',
                      cancelLabel: '取消',
                      danger: true,
                    });
                    if (!ok || seq !== strategySelectSeqRef.current || !mountedRef.current || jobIdRef.current !== jobIdAtStart || isLockedRef.current || producingRef.current) {
                      return;
                    }
                    confirmedAnchorStrategyCrossRef.current = nextStrategy;
                  } else {
                    if (seq !== strategySelectSeqRef.current || !mountedRef.current || jobIdRef.current !== jobIdAtStart || isLockedRef.current || producingRef.current) {
                      return;
                    }
                    confirmedAnchorStrategyCrossRef.current = null;
                  }
                  anchorStrategyDirtyRef.current = true;
                  anchorStrategyRef.current = nextStrategy;
                  setAnchorStrategy(nextStrategy);
                  syncMetaDirty();
                })();
              }}
            >
              <option value="faithful_bg">高保真换背景（锁定人物五官与服饰）</option>
              <option value="creative">创意重绘</option>
              <option value="raw_original">直接用原图当首帧</option>
            </select>
          </div>
        </div>

        <div className="wb-field">
          <div className="wb-row" style={{ justifyContent: 'space-between' }}>
            <label className="wb-label" htmlFor="step2-anchor-prompt">
              定妆照提示词
            </label>
            <span
              className={
                plan.anchorPrompt.length > MAX_ANCHOR_PROMPT_LEN ? 'wb-char-over' : 'wb-muted'
              }
              style={{ fontSize: 11, fontFamily: 'var(--font-mono)' }}
            >
              {plan.anchorPrompt.length} / {MAX_ANCHOR_PROMPT_LEN}
            </span>
          </div>
          <textarea
            id="step2-anchor-prompt"
            name="anchorPrompt"
            className={`wb-textarea ${plan.anchorPrompt.length > MAX_ANCHOR_PROMPT_LEN ? 'wb-input-err' : ''}`}
            maxLength={MAX_ANCHOR_PROMPT_LEN}
            value={plan.anchorPrompt}
            disabled={editDisabled}
            onChange={(e) => {
              const nextVal = e.target.value;
              applyPlanUpdate((prev) => ({ ...prev, anchorPrompt: nextVal }));
            }}
          />
        </div>

        {anchorPreviewSrc && (
          <div className="wb-field">
            <span className="wb-label">当前定妆照预览</span>
            <img className="wb-thumb-preview" src={anchorPreviewSrc} alt="当前人物定妆照" />
          </div>
        )}

        <div className="wb-row" style={{ justifyContent: 'space-between' }}>
          <span className="wb-muted">
            {hasPersonImage
              ? anchorStrategy === 'raw_original' ? '直接使用上传的原图，不调用生图模型。'
                : '定妆照单独计费，生成后请核对人物，再确认视频费用。'
              : '未上传人物参考图，无法重抽定妆照（请先在步骤①上传人物图）'}
          </span>
          <button
            type="button"
            className="wb-btn"
            onClick={() => void handleRegenAnchor()}
            disabled={!hasPersonImage || regenLoading || saving || producing || isLocked}
            title={!hasPersonImage ? '请先在第一步上传人物参考图后再生成定妆照' : undefined}
          >
            {regenLoading ? '处理中…' : anchorStrategy === 'raw_original' ? '使用原图（本地）'
              : gate.missingAnchor ? '生成定妆照（需确认费用）' : '重新生成定妆照'}
          </button>
        </div>
      </div>
      </>}

      {job.recipe &&
        (job.recipe.captionErase.enabled ||
          job.recipe.captionErase.boxes.length > 0 ||
          Boolean(job.recipe.captionErase.endCardCta?.enabled)) && (
          <>
          {pendingDraft && <div role="status" className="wb-muted">请先保存计划修改，再调整字幕和片尾设置。</div>}
          <CaptionEraseControl
            recipe={job.recipe}
            config={config ?? null}
            disabled={editDisabled || saving || pendingDraft}
            onChange={(next) => {
              const current = job;
              const context = selectionContext(current);
              const jobIdAtStart = current.id;
              const run = inFlightRef.current.then(async () => {
                if (!mountedRef.current || isLockedRef.current || producingRef.current) return false;
                const structural = hasStructuralRecipeChange(current.recipe, next);
                const hasArtifacts = Boolean(
                  current.plan || current.result?.outputMp4Url || current.result?.anchorImageUrl,
                );
                if (structural && hasArtifacts) {
                  const ok = await confirmDialog({
                    title: '确认修改字幕擦除设置？',
                    message: '修改硬字幕擦除开关会清空当前已有分析计划、定妆照或成片（并关闭已打开的 Studio），确定继续吗？',
                    confirmLabel: '确认继续',
                    cancelLabel: '取消',
                    danger: true,
                  });
                  if (!ok || !mountedRef.current || jobIdRef.current !== jobIdAtStart || isLockedRef.current) {
                    return false;
                  }
                }
                if (isDirtyRef.current || context !== selectionContext(jobRef.current)) {
                  onErrorRef.current('任务已更新，请核对字幕设置后重试。');
                  return false;
                }
                pendingSaveCountRef.current += 1;
                setSavingCaptions(true);
                setSaving(true);
                try {
                  const { job: updated } = await api.updateJob(jobIdAtStart, {
                    recipe: next,
                    anchorStrategy: current.anchorStrategy,
                    selectionContext: context,
                  });
                  if (mountedRef.current && jobIdRef.current === jobIdAtStart) {
                    jobRef.current = updated;
                    onJobUpdatedRef.current(updated);
                  }
                  return true;
                } catch (err) {
                  if (mountedRef.current && jobIdRef.current === jobIdAtStart) {
                    onErrorRef.current(err instanceof Error ? err.message : String(err));
                  }
                  return false;
                } finally {
                  if (mountedRef.current) setSavingCaptions(false);
                  pendingSaveCountRef.current = Math.max(0, pendingSaveCountRef.current - 1);
                  if (mountedRef.current && pendingSaveCountRef.current === 0) {
                    setSaving(false);
                  }
                }
              });
              inFlightRef.current = run;
            }}
          />
          </>
        )}

      {(() => {
        if (!sourceEdit) return null;
        const editShotSpans = plan.editShotSpans ?? [];
        const refShots = plan.referenceShots ?? [];
        const directorScenes = plan.director?.scenes ?? [];
        const qualityShots = job.result?.quality?.shots ?? [];
        const matrixShots =
          editShotSpans.length > 0
            ? resolveHybridShotSpans(plan)
            : refShots.length > 0
            ? refShots.map((rs, idx) => ({
                shotIndex: idx,
                fromSec: rs.fromSec,
                toSec: rs.toSec,
                cue: rs.cue,
                speakingOnCamera: plan.shots.some((ps) => {
                  if (!ps.speakingOnCamera) return false;
                  const start = ps.splitStartSec ?? ps.timelineStartSec ?? 0;
                  const end = ps.splitEndSec ?? ps.timelineEndSec ?? start + ps.seconds;
                  return end > rs.fromSec && start < rs.toSec;
                }),
              }))
            : plan.shots.length > 1
              ? plan.shots.map((ps, idx) => {
                  const start =
                    ps.kind === 'broll' || ps.kind === 'split_screen'
                      ? (ps.splitStartSec ?? ps.timelineStartSec ?? 0)
                      : (ps.timelineStartSec ?? 0);
                  const end =
                    ps.kind === 'broll' || ps.kind === 'split_screen'
                      ? (ps.splitEndSec ?? ps.timelineEndSec ?? start + ps.seconds)
                      : (ps.timelineEndSec ?? start + ps.seconds);
                  return {
                    shotIndex: idx,
                    fromSec: start,
                    toSec: end,
                    speakingOnCamera: ps.speakingOnCamera,
                  };
                })
              : directorScenes.length > 1
                ? directorScenes.map((sc, idx) => ({
                    shotIndex: idx,
                    fromSec: sc.startSec,
                    toSec: sc.endSec,
                    speakingOnCamera: plan.shots[0]?.speakingOnCamera,
                  }))
                : qualityShots.length > 1
                  ? qualityShots.map((qs, idx) => ({
                      shotIndex: idx,
                      fromSec: qs.fromSec,
                      toSec: qs.toSec,
                      speakingOnCamera: plan.shots[0]?.speakingOnCamera,
                    }))
                  : [];
        if (matrixShots.length === 0) return null;
        const layeredMuxBlocked = plan.layerStrategyResolved === 'layered_mux';
        return (
          <>
            {layeredMuxBlocked && (
              <div className="wb-alert-warn" role="status">
                <div>当前方案为「独立分层并行合成」，暂不支持直接按镜头改写编排策略；如需按镜头混编，请返回第 1 步切换为「单次多图联合编辑」后重新分析。</div>
                <details className="wb-tech-details">
                  <summary>技术详情</summary>
                  <code>layerStrategyResolved: layered_mux</code>
                </details>
              </div>
            )}
            <ShotStrategyMatrix
              job={job}
              shots={matrixShots}
              sourceDurationSec={plan.referenceDurationSec}
              disabled={isLocked || saving || producing || layeredMuxBlocked}
              onBusyChange={(busy) => {
                if (busy) {
                  pendingSaveCountRef.current += 1;
                  setSaving(true);
                } else {
                  pendingSaveCountRef.current = Math.max(0, pendingSaveCountRef.current - 1);
                  if (mountedRef.current && pendingSaveCountRef.current === 0) {
                    setSaving(false);
                  }
                }
              }}
              onJobUpdated={onJobUpdated}
              onError={onError}
            />
          </>
        );
      })()}

      <div className="wb-card">
        <div className="wb-card-title">
          <span>{dub ? '出海换声 · 配音预估费用' : sourceEdit ? 'MaaS 整段编辑预估费用' : '配音模式 & MaaS 生视频预估费用'}</span>
          {job.estimate && !staleLayerQuote && (
            <span className="wb-badge wb-badge-warn">
              {job.estimate.totalCny !== null
                ? `全案预估 ${formatEstimatePrice(job.estimate.totalCny, job.estimate.currency)}`
                : '按平台实时单价计费'}
            </span>
          )}
        </div>

        {dub ? <p>沿用裁切原片画面，不生成付费视频。配音单独计费，不驱动口型。</p> : <div className="wb-grid-2">
          <div className="wb-field">
            <label className="wb-label" htmlFor="step2-model-video">
              视频生成模型
            </label>
            <ModelPicker
              id="step2-model-video"
              value={videoModel}
              primaryOptions={models.video}
              allOptions={models.all}
              meta={models.meta}
              capabilityKind="video"
              placeholder={
                config?.defaults.video.trim()
                  ? `沿用默认 (${config.defaults.video.trim()})`
                  : recommendedVideo
                    ? `平台默认 (${recommendedVideo})`
                    : '-- 请选择模型 --'
              }
              disabled={editDisabled}
              onChange={(nextValue) => {
                if (isLockedRef.current || producingRef.current) return;
                videoModelDirtyRef.current = true;
                videoModelRef.current = nextValue;
                setVideoModel(nextValue);
                syncMetaDirty();
              }}
            />
            {!videoModel.trim() && !config?.defaults.video.trim() && recommendedVideo && (
              <div className="wb-row" style={{ gap: 8, flexWrap: 'wrap', marginTop: 2 }}>
                <span className="wb-muted" style={{ fontSize: 11 }}>
                  未显式配置视频模型，确认生成将默认使用 {recommendedVideo}。
                </span>
                <button
                  type="button"
                  className="wb-btn wb-btn-sm"
                  disabled={editDisabled || saving}
                  onClick={() => {
                    if (isLockedRef.current || producingRef.current) return;
                    const nextRes = pickSupportedVideoResolution(
                      models.meta?.[recommendedVideo],
                      videoResolution,
                    );
                    videoModelDirtyRef.current = true;
                    videoModelRef.current = recommendedVideo;
                    setVideoModel(recommendedVideo);
                    if (nextRes !== videoResolution) {
                      videoResolutionDirtyRef.current = true;
                      videoResolutionRef.current = nextRes;
                      setVideoResolution(nextRes);
                    }
                    syncMetaDirty();
                    void savePlanInternal();
                  }}
                >
                  应用 {recommendedVideo} 并刷新报价
                </button>
              </div>
            )}
          </div>
          <div className="wb-field">
            <label className="wb-label" htmlFor="step2-video-resolution">
              视频分辨率
            </label>
            <select
              id="step2-video-resolution"
              name="videoResolution"
              className="wb-select"
              value={videoResolution}
              disabled={editDisabled}
              onChange={(e) => {
                if (isLockedRef.current || producingRef.current) return;
                const nextRes = e.target.value as JobModels['videoResolution'];
                videoResolutionDirtyRef.current = true;
                videoResolutionRef.current = nextRes;
                setVideoResolution(nextRes);
                syncMetaDirty();
              }}
            >
              <option value="480P">480P（快速低成本）</option>
              <option value="720P">720P（标准高清）</option>
              <option value="1080P">1080P（超清）</option>
            </select>
            {(() => {
              const meta = models.meta?.[editModel];
              const tiers = meta?.supportedResolutions?.length ? meta.supportedResolutions : meta?.resolutions;
              if (!tiers || tiers.length === 0) return null;
              const matched = tiers.some((t) => t.toUpperCase() === videoResolution.toUpperCase());
              if (matched) return null;
              const suggested = pickSupportedVideoResolution(meta, videoResolution);
              return (
                <div className="wb-row" style={{ gap: 8, flexWrap: 'wrap' }}>
                  <span className="wb-muted" style={{ fontSize: 11, color: 'var(--warn)' }}>
                    当前模型仅声明支持：{tiers.join(' / ')}，所选 {videoResolution} 可能不被接受。
                  </span>
                  {suggested !== videoResolution && (
                    <button
                      type="button"
                      className="wb-btn wb-btn-sm"
                      disabled={editDisabled}
                      onClick={() => {
                        if (isLockedRef.current || producingRef.current) return;
                        videoResolutionDirtyRef.current = true;
                        videoResolutionRef.current = suggested;
                        setVideoResolution(suggested);
                        syncMetaDirty();
                      }}
                    >
                      切换为 {suggested}
                    </button>
                  )}
                </div>
              );
            })()}
          </div>
        </div>}

        {(!sourceEdit || Boolean(job.recipe && job.recipe.audioMix.mode !== 'keep_original')) && (
          <>
            <div className="wb-radio-group">
              <label
                className={`wb-radio-card ${voiceMode === 'native_host' ? 'active' : ''}`}
                style={narrationRequired ? { opacity: 0.6, cursor: 'not-allowed' } : undefined}
                title={narrationRequired ? '当前音轨策略需要克隆旁白，已禁用真人口播模式' : undefined}
              >
                <input
                  id={`step2-voice-mode-native-${job.id}`}
                  type="radio"
                  name={`voice-mode-${job.id}`}
                  value="native_host"
                  checked={voiceMode === 'native_host'}
                  disabled={isLocked || saving || regenLoading || producing || narrationRequired}
                  aria-describedby={narrationRequired ? nativeHostHintId : undefined}
                  onChange={() => void handleVoiceModeChange('native_host')}
                />
                <span>真人口播模式（视频模型原生音画同步）</span>
              </label>
              <label className={`wb-radio-card ${voiceMode === 'clone_narration' ? 'active' : ''}`}>
                <input
                  id={`step2-voice-mode-clone-${job.id}`}
                  type="radio"
                  name={`voice-mode-${job.id}`}
                  value="clone_narration"
                  checked={voiceMode === 'clone_narration'}
                  disabled={isLocked || saving || regenLoading || producing}
                  onChange={() => void handleVoiceModeChange('clone_narration')}
                />
                <span>克隆旁白模式（全程用克隆声音配音）</span>
              </label>
            </div>
            {narrationRequired && (
              <div id={nativeHostHintId} className="wb-muted" role="note" style={{ fontSize: 12 }}>
                当前音轨策略需要克隆旁白，已禁用「真人口播模式」；如需使用原声口播，请返回步骤 ① 调整音轨策略。
              </div>
            )}
          </>
        )}

        {job.recipe &&
          job.recipe.audioMix.mode !== 'keep_original' &&
          plan.shots.some((s) => s.speakingOnCamera) && (
            <div className="wb-alert-warn" role="status">
              检测到正面口播镜头。当前仅叠加新配音，即使模型支持音频参考也不会驱动口型，声音可能与画面不一致。
            </div>
          )}

        {gate.missingCloneAudio && (
          <div className="wb-alert-warn">
            克隆旁白模式需要参考人声文件，请先回到「① 素材与克隆试听」上传参考干声后再启动生视频。
          </div>
        )}

        {staleLayerQuote && <div className="wb-muted">旧报价未覆盖当前图层，请以预检为准。</div>}
        {job.estimate && !staleLayerQuote && (
          <>
            {job.estimate.items.map((item, i) => (
              <div key={i} className="wb-row" style={{ justifyContent: 'space-between', fontSize: 12 }}>
                <span>
                  {item.label} · {item.model} ({item.detail})
                  {item.label === '人物定妆照' && (gate.missingAnchor ? ' · 单独确认' : ' · 已有首帧，本次不重复生成')}
                </span>
                <span>{formatEstimatePrice(item.estimatedCny, job.estimate?.currency, '待计费')}</span>
              </div>
            ))}
            {job.estimate.omittedCosts && job.estimate.omittedCosts.length > 0 && (
              <div className="wb-alert-warn" role="status">
                <strong>未计入项：</strong>
                {job.estimate.omittedCosts.join('、')}
              </div>
            )}
            {job.estimate.note && <div className="wb-muted">{job.estimate.note}</div>}
          </>
        )}

        {gate.blockers.length > 0 && !isLocked && (
          <div className="wb-alert-err" role="alert">
            <strong>暂无法提交付费生成：</strong>
            <ul style={{ margin: '4px 0 0 18px', padding: 0 }}>
              {gate.blockers.map((reason) => (
                <li key={reason}>{reason}</li>
              ))}
            </ul>
          </div>
        )}

        <div className="wb-row" style={{ justifyContent: 'flex-end', marginTop: 6 }}>
          <button
            type="button"
            className="wb-btn wb-btn-primary"
            onClick={() => void handleConfirmProduce()}
            disabled={producing || saving || regenLoading || isLocked || confirmBlocked}
            title={confirmBlockedTitle}
          >
            {producing ? '提交中...' : plan.portraitEdit ? (hasMultiLayers ? '核对多主体编辑费用' : '核对换人费用') : sourceEdit ? '确认整段编辑与费用' : redoClipIds.length ? `重做所选 ${redoClipIds.length} 段并生成成片` : '确认脚本与定妆照，一键生成成片'}
          </button>
        </div>
      </div>

      {showCostConfirm && (() => {
        const modalNotices = (
          <>
            {(isDirty || metaDirty || voiceModeDirty) && (
              <div className="wb-alert-warn" role="status">
                当前有未保存的修改，下方预估为保存前报价。若保存后报价变化，需要再次确认。
              </div>
            )}
            {gapWarning}
            {gapWarning && <label className="wb-row">
              <input id="step2-gaps-accepted" name="gapsAccepted" type="checkbox" checked={gapsAccepted} onChange={e => setGapsAccepted(e.target.checked)} />
              我已检查未跟踪区间，接受这些位置保留原画面
            </label>}
            {portrait && (
              <PortraitModel
                choice={portrait}
                disabled={isLocked || producing || saving || preflightBusy}
                onApply={(id, size) => {
                  if (isLockedRef.current || producingRef.current || preflightBusy) return;
                  videoModelDirtyRef.current = true;
                  videoModelRef.current = id;
                  setVideoModel(id);
                  videoResolutionDirtyRef.current = true;
                  videoResolutionRef.current = size;
                  setVideoResolution(size);
                  syncMetaDirty();
                  setShowCostConfirm(false);
                  void savePlanInternal();
                }}
              />
            )}
          </>
        );
        const isBackdropPointer = (e: React.MouseEvent<HTMLDialogElement> | React.PointerEvent<HTMLDialogElement>) => {
          if (e.target !== e.currentTarget) return false;
          const rect = e.currentTarget.getBoundingClientRect();
          return (
            e.clientX < rect.left ||
            e.clientX > rect.right ||
            e.clientY < rect.top ||
            e.clientY > rect.bottom
          );
        };
        return (
          <dialog
            ref={costDialogRef}
            tabIndex={-1}
            className="wb-modal"
            role="dialog"
            aria-modal="true"
            aria-label={sourceEdit ? '原视频编辑费用确认' : redoClipIds.length ? '指定重做费用确认' : '生成费用确认'}
            onCancel={(e) => {
              e.preventDefault();
              setShowCostConfirm(false);
            }}
            onPointerDown={(e) => {
              e.currentTarget.dataset.backdropDown = e.button === 0 && isBackdropPointer(e) ? '1' : '0';
            }}
            onPointerCancel={(e) => {
              e.currentTarget.dataset.backdropDown = '0';
            }}
            onClick={(e) => {
              const startedOnBackdrop = e.currentTarget.dataset.backdropDown === '1';
              e.currentTarget.dataset.backdropDown = '0';
              if (startedOnBackdrop && isBackdropPointer(e)) setShowCostConfirm(false);
            }}
          >
              <div className="wb-modal-head">
                <span>{sourceEdit ? '原视频编辑费用确认' : redoClipIds.length ? '指定重做费用确认' : '生成费用确认'}</span>
                <button type="button" className="wb-btn wb-btn-sm" onClick={() => setShowCostConfirm(false)}>
                  取消
                </button>
              </div>
              {sourceEdit ? (
                <EditPreflightReview
                  key={JSON.stringify([job.id, editQuote, job.trimStartSec, job.trimEndSec, models.meta?.[editModel]])}
                  jobId={job.id}
                  portrait={Boolean(plan.portraitEdit)}
                  disabled={reviewDisabled}
                  topNotices={modalNotices}
                  onBusyChange={setPreflightBusy}
                  cancel={() => setShowCostConfirm(false)}
                  prepare={async () => {
                    onError('');
                    const confirmation = await prepareConfirmation();
                    return confirmation && { ...confirmation, confirmSourceEdit: true };
                  }}
                  submit={edit => void executeProduce(edit)}
                >
                  <SourceEditCostReview job={job} plan={plan} model={editModel} resolution={videoResolution} />
                </EditPreflightReview>
              ) : (
                <>
                  <div className="wb-modal-body">
                    {modalNotices}
                    {dub ? <strong>沿用原片画面，仅合成付费旁白 · {job.models.tts || config?.defaults.tts}</strong> : <ClipCostReview plan={plan} activeClips={activeClips} estimate={job.estimate} redoClipIds={redoClipIds} />}
                  </div>
                  <div className="wb-modal-foot">
                    <div className="wb-row" style={{ justifyContent: 'flex-end', gap: 8 }}>
                      <button type="button" className="wb-btn" onClick={() => setShowCostConfirm(false)}>
                        返回修改
                      </button>
                      <button
                        type="button"
                        className="wb-btn wb-btn-primary"
                        disabled={reviewDisabled}
                        onClick={() => void executeProduce()}
                      >
                        确认并开始付费生成
                      </button>
                    </div>
                  </div>
                </>
              )}
          </dialog>
        );
      })()}
    </div>
  );
}
