import { useCallback, useEffect, useRef, useState } from 'react';
import { EDIT_RULE, productionQuoteKey, sourceEditLayers } from '../../../shared/types.ts';
import { isSourceDub, requiresNarration } from '../../../shared/recipe.ts';
import { defaultVideoModel, pickSupportedVideoResolution, resolveVideoModel } from '../../../shared/portrait-model.ts';
import type {
  AnchorStrategy,
  GroupedModels,
  JobModels,
  JobRecord,
  VoiceMode,
  WorkbenchPublicConfig,
} from '../../../shared/types.ts';
import {
  api,
  formatEstimatePrice,
  type PlanWithMeta,
  withCacheBuster,
} from '../api.ts';
import { computeUploadPreflight } from '../hooks/useJobDraft.ts';
import { PortraitModel, portraitChoice } from './PortraitModel.tsx';
import { ModelPicker } from './SettingsDrawer.tsx';
import { ClipCostReview, ClipReference, LayerInstructions, SourceEditCostReview, isActiveClip } from './ClipReview.tsx';
import { DirectorReview } from './DirectorPlan.tsx';
import { EditPreflightReview } from './EditPreflightReview.tsx';
import { useConfirmDialog } from './ConfirmDialog.tsx';
import { TrackReview } from './EditSelection.tsx';
import { MultiLayerPlanReview } from './MultiLayerPlanReview.tsx';
import { CaptionEraseControl } from './CaptionEraseControl.tsx';
import {
  computeConfirmBlockers,
  computeEditTrackGaps,
  computeSecondaryShotDuration,
  extractCaptionHighlightChips,
  getBeatCapacityStatus,
  getPlanFingerprint,
  MAX_ANCHOR_PROMPT_LEN,
  MAX_BROLL_CLIPS,
  MAX_HOST_SEGMENTS,
  MAX_TOTAL_DURATION_SEC,
  requiresMultiShotCostConfirm,
  validateSecondaryWindows,
  type ConfirmBlockersInput,
} from './step2-validation.ts';
import { useStep2Actions } from './useStep2Actions.ts';
import { Step2BeatsEditor } from './Step2BeatsEditor.tsx';
import { Step2ShotStrategySection, Step2StrategySection } from './Step2StrategySection.tsx';

export {
  computeConfirmBlockers,
  computeSecondaryShotDuration,
  extractCaptionHighlightChips,
  getBeatCapacityStatus,
  MAX_ANCHOR_PROMPT_LEN,
  MAX_BROLL_CLIPS,
  MAX_HOST_SEGMENTS,
  MAX_TOTAL_DURATION_SEC,
  requiresMultiShotCostConfirm,
  validateSecondaryWindows,
};
export type { ConfirmBlockersInput };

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
  const [uploadingCtaImage, setUploadingCtaImage] = useState(false);
  const [regenLoading, setRegenLoading] = useState(false);
  const [producing, setProducing] = useState(false);
  const [showCostConfirm, setShowCostConfirm] = useState(false);
  const [preflightBusy, setPreflightBusy] = useState(false);
  const [dubPrepBusy, setDubPrepBusy] = useState(false);
  const [dubPrepNotice, setDubPrepNotice] = useState('');
  const [dubPrepAudioUrl, setDubPrepAudioUrl] = useState('');
  const [staleServerPlan, setStaleServerPlan] = useState<PlanWithMeta | null>(null);
  const activeJobIdRef = useRef(job.id);
  activeJobIdRef.current = job.id;
  const dubPrepSeqRef = useRef(0);
  const dubPrepBusyRef = useRef(false);
  const selfDubSyncRef = useRef<string | null>(null);
  const prevDubSourceSigRef = useRef<string>('');
  const [gapsAccepted, setGapsAccepted] = useState(false);
  const [redoSelection, setRedoSelection] = useState<string[]>([]);
  const [secondaryTimeDrafts, setSecondaryTimeDrafts] = useState<Record<string, string>>({});
  const costDialogRef = useRef<HTMLDialogElement>(null);
  const costPrevFocusRef = useRef<HTMLElement | null>(null);
  const confirmDialog = useConfirmDialog();

  const isLocked = ['queued', 'analyzing', 'generating', 'rendering'].includes(job.status);
  const editDisabled = isLocked || savingCaptions || uploadingCtaImage || producing || showCostConfirm || (sourceEdit && saving);
  const hasPersonImage = Boolean(job.assets?.some((a) => a.role === 'person_image'));
  const liveRefIds = new Set(
    (job.assets ?? [])
      .filter((a) => a.role === 'person_image' || a.role === 'layer_ref_image')
      .map((a) => a.id),
  );
  const hasEditTargetImage = sourceEdit
    ? job.recipe && job.recipe.layers.length > 0
      ? job.recipe.layers.every((l) => l.refAssetIds.some((id) => liveRefIds.has(id))) ||
        (job.recipe.layers.length === 1 &&
          job.recipe.layers[0]!.refAssetIds.length === 0 &&
          hasPersonImage)
      : hasPersonImage || Boolean(job.assets?.some((a) => a.role === 'layer_ref_image'))
    : hasPersonImage;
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
  const ctaAbortRef = useRef<AbortController | null>(null);
  const onJobUpdatedRef = useRef(onJobUpdated);
  const onErrorRef = useRef(onError);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      ctaAbortRef.current?.abort();
      ctaAbortRef.current = null;
    };
  }, []);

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
    setStaleServerPlan(null);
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

  const dubAssetId = job.assets?.find((a) => a.role === 'dub_target')?.id ?? '';
  const refAudioId = job.assets?.find((a) => a.role === 'ref_audio')?.id ?? '';
  const dubBeatsKey = (plan?.beats ?? []).map((b) => `${b.index}:${b.newText}`).join('|');
  const dubSourceSig = [
    job.id,
    refAudioId,
    job.refAudioText,
    job.models.tts,
    job.recipe?.audioMix.lipSyncMode ?? 'auto',
    dubBeatsKey,
  ].join('::');
  const dubInputSig = [
    dubSourceSig,
    dubAssetId,
    job.result?.dubTargetUrl ?? '',
  ].join('::');

  useEffect(() => {
    const sourceUnchanged = prevDubSourceSigRef.current === dubSourceSig;
    prevDubSourceSigRef.current = dubSourceSig;
    if (sourceUnchanged && selfDubSyncRef.current === job.id) {
      selfDubSyncRef.current = null;
      if (job.result?.dubTargetUrl || dubAssetId) {
        setDubPrepAudioUrl('');
      }
      return;
    }
    selfDubSyncRef.current = null;
    dubPrepSeqRef.current += 1;
    dubPrepBusyRef.current = false;
    setDubPrepNotice('');
    setDubPrepAudioUrl('');
    setDubPrepBusy(false);
  }, [dubInputSig, dubSourceSig, job.id, job.result?.dubTargetUrl, dubAssetId]);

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
      setStaleServerPlan(null);
      setRedoSelection([]);
      setSecondaryTimeDrafts({});
    }
  }, [isLocked]);

  // Sync whenever a NEW server plan arrives (e.g. after re-analyze or ref_video replacement),
  // while preserving unsaved local edits when unrelated updates (like anchor regen) arrive.
  useEffect(() => {
    const nextFp = getPlanFingerprint(serverPlan);
    if (nextFp !== lastServerFpRef.current) {
      const sameEditInput =
        Boolean(serverPlan?.editInputKey) &&
        serverPlan?.editInputKey === planRef.current?.editInputKey;
      const versionOrInputChanged =
        (serverPlan?.editInputKey ?? '') !== (planRef.current?.editInputKey ?? '') ||
        (serverPlan?.planVersion ?? '') !== (planRef.current?.planVersion ?? '');
      if (isDirtyRef.current && pendingSaveCountRef.current === 0 && versionOrInputChanged) {
        setShowCostConfirm(false);
        setStaleServerPlan(serverPlan);
        return;
      }
      if (
        sameEditInput &&
        isDirtyRef.current &&
        serverPlan?.shots[0]?.prompt !== planRef.current?.shots[0]?.prompt
      ) {
        setShowCostConfirm(false);
        onErrorRef.current('编辑指令已在其他窗口更新。请复制保留本地修改，刷新后重新核对。');
        return;
      }
      // The plan event can beat the PATCH response. Keep a matching prompt in review.
      const ownSave =
        pendingSaveCountRef.current > 0 &&
        sameEditInput &&
        serverPlan?.shots[0]?.prompt === planRef.current?.shots[0]?.prompt;
      lastServerFpRef.current = nextFp;
      planRef.current = serverPlan;
      setPlan(serverPlan);
      setStaleServerPlan(null);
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
      const otherOpenDialog = Array.from(document.querySelectorAll('dialog[open]')).some(
        (el) => el !== costDialogRef.current,
      );
      if (otherOpenDialog) return;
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

  const maxClipSec = plan?.maxClipSec ?? 15;
  const hostShots = plan ? plan.shots.filter((s) => s.kind === 'host_talk') : [];
  const hostShot = hostShots[0];
  const canRedo = !dub && !sourceEdit && Boolean(job.result?.outputMp4Url);
  const activeClips = plan ? plan.shots.filter((s) => isActiveClip(plan, s)) : [];
  const redoClipIds = canRedo ? activeClips.filter((s) => redoSelection.includes(s.id)).map((s) => s.id) : [];
  const hasAnchorAsset = Boolean(anchorAsset);
  const effectiveImageModel = imageModel.trim() || config?.defaults.image?.trim() || '';
  const savedEffectiveImageModel = job.models.image.trim() || config?.defaults.image?.trim() || '';
  const anchorPromptStale =
    Boolean(plan) &&
    hasPersonImage &&
    hasAnchorAsset &&
    anchorStrategy !== 'raw_original' &&
    job.anchorStrategy !== 'raw_original' &&
    (Boolean(job.result?.anchorPromptStale) ||
      (plan?.anchorPrompt.trim() ?? '') !== (serverPlan?.anchorPrompt?.trim() ?? '') ||
      anchorStrategy !== job.anchorStrategy ||
      effectiveImageModel !== savedEffectiveImageModel);
  const gate = plan
    ? computeConfirmBlockers({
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
      })
    : null;
  const confirmBlocked = gate ? gate.blockers.length > 0 : true;
  const needsCostConfirmModal = plan
    ? sourceEdit || requiresMultiShotCostConfirm(plan) || redoClipIds.length > 0
    : false;
  const requiresStudioOverwriteConfirm = gate
    ? gate.requiresStudioOverwriteConfirm
    : Boolean(job.result?.studioModifiedAt);

  const {
    savePlanInternal,
    applyPlanUpdate,
    updateBeat,
    updateShotPrompt,
    updateShotPatch,
    handleVoiceModeChange,
    handleRegenAnchor,
    prepareConfirmation,
    executeProduce,
    handleConfirmProduce,
    handleImageModelChange,
    handleAnchorStrategyChange,
    handleCaptionEraseChange,
    handleShotStrategyBusyChange,
  } = useStep2Actions({
    job,
    config,
    sourceEdit,
    editQuote,
    isLocked,
    saving,
    regenLoading,
    producing,
    hasPersonImage,
    voiceMode,
    anchorStrategy,
    imageModel,
    redoSelection,
    confirmBlocked,
    needsCostConfirmModal,
    requiresStudioOverwriteConfirm,
    onJobUpdated,
    onError,
    registerBeforeLeave,
    registerDiscardChanges,
    confirmDialog,
    syncMetaDirty,
    setPlan,
    setIsDirty,
    setMetaDirty,
    setVoiceModeDirty,
    setVoiceMode,
    setAnchorStrategy,
    setImageModel,
    setVideoModel,
    setVideoResolution,
    setRewriteWarningAcked,
    setSaving,
    setSavingCaptions,
    setRegenLoading,
    setProducing,
    setShowCostConfirm,
    setGapsAccepted,
    setRedoSelection,
    setSecondaryTimeDrafts,
    lastServerFpRef,
    anchorStrategyDirtyRef,
    confirmedAnchorStrategyCrossRef,
    imageModelDirtyRef,
    videoModelDirtyRef,
    videoResolutionDirtyRef,
    voiceModeDirtyRef,
    lastSavedVoiceModeRef,
    pendingSaveCountRef,
    pendingVoiceModeSavesRef,
    inFlightRef,
    planRef,
    isDirtyRef,
    voiceModeRef,
    anchorStrategyRef,
    imageModelRef,
    videoModelRef,
    videoResolutionRef,
    recommendedVideoRef,
    modelsMetaRef,
    isLockedRef,
    regenLoadingRef,
    regenConfirmingRef,
    regenConfirmSeqRef,
    strategySelectSeqRef,
    producingRef,
    jobRef,
    jobIdRef,
    mountedRef,
    onJobUpdatedRef,
    onErrorRef,
  });

  if (!plan || !gate) {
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

  const hasMultiLayers = Boolean(job.recipe && job.recipe.layers.length > 1);
  const layeredMux = plan.layerStrategyResolved === 'layered_mux';
  const layerCount = sourceEditLayers(plan, job.recipe).length;
  const staleLayerQuote = layerCount > 0 && job.estimate && job.estimate.items.filter(i => i.clipId === 'source-edit').length !== layerCount;
  const narrationRequired = requiresNarration(anchorStrategy, job.recipe);
  const nativeHostHintId = `step2-voice-mode-native-hint-${job.id}`;
  const editModel = resolveVideoModel(videoModel, config?.defaults.video, models);
  const portrait = plan.portraitEdit ? portraitChoice(models, editModel,
    videoResolution, Math.ceil(plan.referenceDurationSec), plan.aspect) : null;
  const gaps = computeEditTrackGaps(plan);
  const gapWarning = gaps.length > 0 && (
    <div className="wb-alert-warn" role="alert">
      <strong>部分区间未跟踪到目标</strong>
      <div>选段内约 {gaps.join('、')} 会保留原画面，模型仍按整段计费。如果目标仍在画面中，请返回第 1 步重新框选或缩短选段。</div>
    </div>
  );
  const confirmBlockedTitle = gate.blockers[0];
  const reviewDisabled = producing || saving || uploadingCtaImage || regenLoading || isLocked || confirmBlocked || (gaps.length > 0 && !gapsAccepted);
  const handleUploadCtaImage = (file: File) => {
    if (editDisabled || saving || pendingDraft || uploadingCtaImage) return;
    const preflight = computeUploadPreflight('person_image', file);
    if (preflight.error) {
      onErrorRef.current(preflight.error);
      return;
    }
    const startJobId = jobRef.current.id;
    const run = inFlightRef.current.then(async () => {
      if (!mountedRef.current || jobIdRef.current !== startJobId || isLockedRef.current || producingRef.current) return false;
      const ac = new AbortController();
      ctaAbortRef.current?.abort();
      ctaAbortRef.current = ac;
      pendingSaveCountRef.current += 1;
      setUploadingCtaImage(true);
      onErrorRef.current('');
      try {
        const { job: updated } = await api.uploadAsset(startJobId, 'cta_image', file, {
          revision: jobRef.current.updatedAt,
          signal: ac.signal,
        });
        if (!mountedRef.current || ac.signal.aborted || jobIdRef.current !== startJobId) return false;
        jobRef.current = updated;
        onJobUpdatedRef.current(updated);
        return true;
      } catch (err) {
        if (!ac.signal.aborted && mountedRef.current && jobIdRef.current === startJobId) {
          onErrorRef.current(err instanceof Error ? err.message : String(err));
        }
        return false;
      } finally {
        pendingSaveCountRef.current = Math.max(0, pendingSaveCountRef.current - 1);
        if (ctaAbortRef.current === ac) ctaAbortRef.current = null;
        if (mountedRef.current && jobIdRef.current === startJobId) {
          setUploadingCtaImage(false);
        }
      }
    });
    inFlightRef.current = run.then(
      (ok) => ok,
      () => false,
    );
  };

  const handleDeleteCtaImage = (assetId: string) => {
    if (editDisabled || saving || pendingDraft || uploadingCtaImage) return;
    const startJobId = jobRef.current.id;
    const run = inFlightRef.current.then(async () => {
      if (!mountedRef.current || jobIdRef.current !== startJobId || isLockedRef.current || producingRef.current) return false;
      const ac = new AbortController();
      ctaAbortRef.current?.abort();
      ctaAbortRef.current = ac;
      pendingSaveCountRef.current += 1;
      setUploadingCtaImage(true);
      onErrorRef.current('');
      try {
        const { job: updated } = await api.deleteAsset(startJobId, assetId);
        if (!mountedRef.current || ac.signal.aborted || jobIdRef.current !== startJobId) return false;
        jobRef.current = updated;
        onJobUpdatedRef.current(updated);
        return true;
      } catch (err) {
        if (!ac.signal.aborted && mountedRef.current && jobIdRef.current === startJobId) {
          onErrorRef.current(err instanceof Error ? err.message : String(err));
        }
        return false;
      } finally {
        pendingSaveCountRef.current = Math.max(0, pendingSaveCountRef.current - 1);
        if (ctaAbortRef.current === ac) ctaAbortRef.current = null;
        if (mountedRef.current && jobIdRef.current === startJobId) {
          setUploadingCtaImage(false);
        }
      }
    });
    inFlightRef.current = run.then(
      (ok) => ok,
      () => false,
    );
  };

  const handleLoadLatestServerPlan = () => {
    const latest = (jobRef.current.plan as PlanWithMeta | null) ?? staleServerPlan;
    lastServerFpRef.current = getPlanFingerprint(latest);
    planRef.current = latest;
    setPlan(latest);
    setStaleServerPlan(null);
    isDirtyRef.current = false;
    setIsDirty(false);
    setRewriteWarningAcked(false);
    setShowCostConfirm(false);
    setRedoSelection([]);
    setSecondaryTimeDrafts({});
  };

  const handleKeepLocalDraft = () => {
    setStaleServerPlan(null);
  };

  const editableShots = plan.shots;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      {staleServerPlan && !isLocked && (
        <div className="wb-alert-warn" role="alert" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <span>
            检测到最新服务端方案
            {staleServerPlan.planVersion ? `（版本 ${staleServerPlan.planVersion}）` : ''}
            已更新，当前未保存的本地草稿已为你保留。请选择加载最新方案或保留当前草稿继续编辑。
          </span>
          <div className="wb-row" style={{ gap: 8, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="wb-btn wb-btn-sm wb-btn-primary"
              onClick={handleLoadLatestServerPlan}
            >
              加载最新方案（放弃未保存修改）
            </button>
            <button
              type="button"
              className="wb-btn wb-btn-sm"
              onClick={handleKeepLocalDraft}
            >
              保留当前草稿
            </button>
          </div>
        </div>
      )}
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
      <Step2BeatsEditor
        job={job}
        plan={plan}
        gate={gate}
        maxClipSec={maxClipSec}
        hostShots={hostShots}
        hostShot={hostShot}
        activeClips={activeClips}
        editableShots={editableShots}
        canRedo={canRedo}
        redoClipIds={redoClipIds}
        isDirty={isDirty}
        metaDirty={metaDirty}
        saving={saving}
        regenLoading={regenLoading}
        producing={producing}
        isLocked={isLocked}
        editDisabled={editDisabled}
        secondaryTimeDrafts={secondaryTimeDrafts}
        setSecondaryTimeDrafts={setSecondaryTimeDrafts}
        setRedoSelection={setRedoSelection}
        onSavePlan={() => void savePlanInternal()}
        onUpdateBeat={updateBeat}
        onUpdateShotPrompt={updateShotPrompt}
        onUpdateShotPatch={updateShotPatch}
      />

      <Step2StrategySection
        plan={plan}
        models={models}
        gate={gate}
        hasPersonImage={hasPersonImage}
        imageModel={imageModel}
        anchorStrategy={anchorStrategy}
        anchorPreviewSrc={anchorPreviewSrc}
        editDisabled={editDisabled}
        regenLoading={regenLoading}
        saving={saving}
        producing={producing}
        isLocked={isLocked}
        onImageModelChange={handleImageModelChange}
        onAnchorStrategyChange={handleAnchorStrategyChange}
        onAnchorPromptChange={(nextVal) => applyPlanUpdate((prev) => ({ ...prev, anchorPrompt: nextVal }))}
        onRegenAnchor={() => void handleRegenAnchor()}
      />
      </>}

      {job.recipe &&
        (job.recipe.captionErase.enabled ||
          job.recipe.captionErase.boxes.length > 0 ||
          Boolean(job.recipe.captionErase.endCardCta?.enabled)) && (
          <>
          {pendingDraft && <div role="status" className="wb-muted">请先保存计划修改，再调整字幕和片尾设置。</div>}
          <CaptionEraseControl
            recipe={job.recipe}
            assets={job.assets ?? []}
            config={config ?? null}
            disabled={editDisabled || saving || pendingDraft || uploadingCtaImage}
            uploadingCtaImage={uploadingCtaImage}
            onChange={handleCaptionEraseChange}
            onUploadCtaImage={(file) => handleUploadCtaImage(file)}
            onDeleteAsset={(assetId) => handleDeleteCtaImage(assetId)}
          />
          </>
        )}

      {sourceEdit && (
        <Step2ShotStrategySection
          job={job}
          plan={plan}
          isLocked={isLocked}
          saving={saving}
          producing={producing}
          onBusyChange={handleShotStrategyBusyChange}
          onJobUpdated={onJobUpdated}
          onError={onError}
        />
      )}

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
          (plan.shots.some((s) => s.speakingOnCamera) || Boolean(plan.editShotSpans?.some((s) => s.speakingOnCamera))) && (() => {
            const dubAsset = job.assets?.find((a) => a.role === 'dub_target');
            const dubUrl = dubPrepAudioUrl || withCacheBuster(job.result?.dubTargetUrl ?? dubAsset?.url, dubAsset?.createdAt);
            const hasUnsavedDubChanges = isDirty || voiceModeDirty || metaDirty;
            const canPrepDub = sourceEdit && voiceMode === 'clone_narration' && job.recipe.audioMix.lipSyncMode === 'auto' && hasRefAudio && plan.beats.some((b) => b.newText.trim().length > 0);
            const ttsModelLabel = job.models.tts || config?.defaults.tts || '默认声音克隆模型';
            const handlePrepareDub = async () => {
              if (dubPrepBusyRef.current) return;
              if (hasUnsavedDubChanges) {
                onError('请先保存当前台词、配音模式或模型修改，再合成目标配音。');
                return;
              }
              const targetJobId = job.id;
              const seq = ++dubPrepSeqRef.current;
              dubPrepBusyRef.current = true;
              try {
                const ok = await confirmDialog({
                  title: '合成目标配音试听（可能计费）？',
                  message: `将调用语音合成模型（${ttsModelLabel}）合成目标配音供试听确认，本次调用可能产生计费。确定继续吗？`,
                  confirmLabel: '确认合成',
                  cancelLabel: '取消',
                });
                if (
                  !ok ||
                  !mountedRef.current ||
                  activeJobIdRef.current !== targetJobId ||
                  dubPrepSeqRef.current !== seq ||
                  isLockedRef.current ||
                  producingRef.current
                ) {
                  return;
                }
                const unsavedNow =
                  isDirtyRef.current ||
                  voiceModeDirtyRef.current ||
                  anchorStrategyDirtyRef.current ||
                  imageModelDirtyRef.current ||
                  videoModelDirtyRef.current ||
                  videoResolutionDirtyRef.current;
                if (unsavedNow) {
                  onErrorRef.current('请先保存当前台词、配音模式或模型修改，再合成目标配音。');
                  return;
                }
                setDubPrepBusy(true);
                setDubPrepNotice('');
                const res = await api.prepareDubAudio(targetJobId);
                if (!mountedRef.current || activeJobIdRef.current !== targetJobId || dubPrepSeqRef.current !== seq) return;
                if (res.skipped) {
                  setDubPrepNotice(res.reason || '当前配置未启用音驱口型，将按纯配音叠混处理。');
                } else if (res.url) {
                  setDubPrepAudioUrl(res.url);
                  setDubPrepNotice(res.cached ? '已复用目标配音缓存，请试听确认后再发起预检。' : '目标配音已合成，请试听确认后再发起预检。');
                  const fallbackJob: JobRecord = {
                    ...jobRef.current,
                    result: { ...(jobRef.current.result ?? {}), dubTargetUrl: res.url },
                  };
                  let syncedJob: JobRecord = fallbackJob;
                  try {
                    const detail = await api.getJob(targetJobId);
                    if (!mountedRef.current || activeJobIdRef.current !== targetJobId || dubPrepSeqRef.current !== seq) return;
                    if (detail?.job) {
                      syncedJob =
                        detail.job.result?.dubTargetUrl || detail.job.assets?.some((a) => a.role === 'dub_target')
                          ? detail.job
                          : { ...detail.job, result: { ...(detail.job.result ?? {}), dubTargetUrl: res.url } };
                    }
                  } catch {
                    if (!mountedRef.current || activeJobIdRef.current !== targetJobId || dubPrepSeqRef.current !== seq) return;
                    syncedJob = fallbackJob;
                  }
                  const prevDubUrl = jobRef.current.result?.dubTargetUrl ?? '';
                  const prevDubAssetId = jobRef.current.assets?.find((a) => a.role === 'dub_target')?.id ?? '';
                  const nextDubUrl = syncedJob.result?.dubTargetUrl ?? '';
                  const nextDubAssetId = syncedJob.assets?.find((a) => a.role === 'dub_target')?.id ?? '';
                  jobRef.current = syncedJob;
                  selfDubSyncRef.current =
                    nextDubUrl !== prevDubUrl || nextDubAssetId !== prevDubAssetId ? targetJobId : null;
                  onJobUpdatedRef.current(syncedJob);
                }
              } catch (err) {
                if (!mountedRef.current || activeJobIdRef.current !== targetJobId || dubPrepSeqRef.current !== seq) return;
                onError(err instanceof Error ? err.message : String(err));
              } finally {
                if (dubPrepSeqRef.current === seq) dubPrepBusyRef.current = false;
                if (mountedRef.current && activeJobIdRef.current === targetJobId && dubPrepSeqRef.current === seq) {
                  setDubPrepBusy(false);
                }
              }
            };
            return (
              <div className="wb-alert-warn" role="status" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <span>
                  检测到正面口播镜头。若当前模型支持音频参考，可先合成目标配音并试听确认，再经预检启用真音驱口型；否则将安全降级为配音叠混。
                </span>
                {canPrepDub && (
                  <div className="wb-row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                    <button
                      type="button"
                      className="wb-btn wb-btn-sm"
                      disabled={isLocked || saving || regenLoading || producing || dubPrepBusy || hasUnsavedDubChanges}
                      title={hasUnsavedDubChanges ? '请先保存修改后再合成目标配音' : undefined}
                      onClick={() => void handlePrepareDub()}
                    >
                      {dubPrepBusy ? '合成目标配音中…' : dubUrl ? '刷新目标配音试听（可能计费）' : '合成目标配音试听（可能计费）'}
                    </button>
                    {hasUnsavedDubChanges && (
                      <span className="wb-muted" style={{ fontSize: 12 }}>有未保存修改，请先保存后再合成试听。</span>
                    )}
                    {dubPrepNotice && <span className="wb-muted" style={{ fontSize: 12 }}>{dubPrepNotice}</span>}
                  </div>
                )}
                {canPrepDub && dubUrl && (
                  <audio controls preload="metadata" src={dubUrl} style={{ width: '100%', height: 32 }} />
                )}
              </div>
            );
          })()}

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
