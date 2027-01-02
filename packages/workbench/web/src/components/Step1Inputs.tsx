import { useCallback, useEffect, useRef, useState } from 'react';
import { isPersonLayerKind } from '../../../shared/recipe.ts';
import {
  type AnchorStrategy,
  EDIT_LABEL,
  EDIT_RULE,
  EDIT_TARGETS,
  type GroupedModels,
  type JobRecord,
  MAX_REF_AUDIO_TEXT_LEN,
  MAX_TITLE_LEN,
  MAX_TOPIC_LEN,
  type VoiceMode,
  type WorkbenchPublicConfig,
} from '../../../shared/types.ts';
import { defaultVideoModel, pickSupportedVideoResolution, resolveVideoModel } from '../../../shared/portrait-model.ts';
import { api, type PlanWithMeta, withCacheBuster } from '../api.ts';
import { useConfirmDialog } from './ConfirmDialog.tsx';
import {
  getTrimInvalidationWarning,
  hasJobDeliverables,
  useJobDraft,
} from '../hooks/useJobDraft.ts';
import { PortraitModel, portraitChoice } from './PortraitModel.tsx';
import { DirectorStart } from './DirectorStart.tsx';
import { ModelPicker } from './SettingsDrawer.tsx';
import { EditSelection } from './EditSelection.tsx';
import { ScenarioLauncher } from './ScenarioLauncher.tsx';
import { ReplacementSlotChecklist } from './ReplacementSlotChecklist.tsx';
import { MultiTargetSelection } from './MultiTargetSelection.tsx';
import { AudioMixCard } from './AudioMixCard.tsx';
import { CaptionEraseControl } from './CaptionEraseControl.tsx';
import { AigcBadgeControl, ConsentManifestCard } from './CompliancePanel.tsx';
import { useRecipeActions } from '../hooks/useRecipeActions.ts';
import {
  AUDIO_ACCEPT,
  buildAssetReplaceConfirmMessage,
  computeStep1TrimBounds,
  getAssetReplaceConfirmMessage,
  getStep1ActionBusyMessage,
  getStep1PreflightErrors,
  isStep1JobLocked,
} from './step1-helpers.ts';
import { useStep1Uploads } from './useStep1Uploads.ts';
import { useStep1Actions } from './useStep1Actions.ts';
import { Step1SourceCard } from './Step1SourceCard.tsx';

export { buildAssetReplaceConfirmMessage, getAssetReplaceConfirmMessage };

interface Props {
  directorDefault?: boolean;
  job: JobRecord;
  config?: WorkbenchPublicConfig | null;
  models: GroupedModels;
  onJobUpdated: (job: JobRecord) => void;
  onError: (msg: string) => void;
  registerBeforeLeave?: (fn: (() => Promise<boolean | 'busy'>) | null) => void;
  registerDiscardChanges?: (fn: (() => void) | null) => void;
}

export function Step1Inputs({
  directorDefault = false,
  job,
  config = null,
  models,
  onJobUpdated,
  onError,
  registerBeforeLeave,
  registerDiscardChanges,
}: Props) {
  const [simple, setSimple] = useState(directorDefault);
  const personRef = useRef<HTMLInputElement>(null);
  const audioRef = useRef<HTMLInputElement>(null);
  const previewSeqRef = useRef(0);
  const jobRef = useRef(job);
  const jobIdRef = useRef(job.id);
  const refAudioIdRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const onJobUpdatedRef = useRef(onJobUpdated);
  const onErrorRef = useRef(onError);
  const uploadingRef = useRef<string | null>(null);
  const uploadingLayerIdRef = useRef<string | null>(null);
  const uploadingBgmRef = useRef(false);
  const uploadingCtaImageRef = useRef(false);
  const linkBusyRef = useRef(false);
  const [linkBusy, setLinkBusy] = useState(false);
  const pendingRecipeSaveCountRef = useRef(0);
  const savingRecipeStateRef = useRef(false);
  const savingRecipeRef = useRef(false);
  const cloningRef = useRef(false);
  const deletingRefAudioRef = useRef(false);
  const deleteRefAudioSeqRef = useRef(0);
  const draftRefAudioTextRef = useRef(job.refAudioText);
  const [deletingRefAudio, setDeletingRefAudio] = useState(false);
  const startingRef = useRef(false);
  const switchingModeRef = useRef(false);
  const confirmingAnalyzeRef = useRef(false);
  const trimDirtyRef = useRef(false);
  const isLockedRef = useRef(false);
  const editErrorRef = useRef<string | null>(null);
  const clearPreviewResultRef = useRef<() => void>(() => undefined);
  const isActionBusyRef = () =>
    Boolean(
      uploadingRef.current ||
        uploadingLayerIdRef.current ||
        uploadingBgmRef.current ||
        uploadingCtaImageRef.current ||
        linkBusyRef.current ||
        savingRecipeRef.current ||
        cloningRef.current ||
        deletingRefAudioRef.current ||
        startingRef.current ||
        switchingModeRef.current,
    );
  const getActionBusyMessage = () =>
    deletingRefAudioRef.current
      ? '正在移除参考声音，请稍后再离开当前步骤'
      : getStep1ActionBusyMessage({
          uploading: Boolean(
            uploadingRef.current || uploadingLayerIdRef.current || uploadingBgmRef.current || uploadingCtaImageRef.current || linkBusyRef.current,
          ),
          cloning: cloningRef.current,
          savingRecipe: savingRecipeRef.current,
          switchingMode: switchingModeRef.current,
        });
  const confirmDialog = useConfirmDialog();

  const refVideo = job.assets?.find((a) => a.role === 'ref_video');
  const personImage = job.assets?.find((a) => a.role === 'person_image');
  const refAudio = job.assets?.find((a) => a.role === 'ref_audio');
  const clonedPreviewAsset = job.assets?.find((a) => a.role === 'cloned_preview');
  const refAudioId = refAudio?.id ?? null;

  jobRef.current = job;
  jobIdRef.current = job.id;
  refAudioIdRef.current = refAudioId;
  onJobUpdatedRef.current = onJobUpdated;
  onErrorRef.current = onError;

  const handleJobUpdatedSync = useCallback((nextJob: JobRecord) => {
    jobRef.current = nextJob;
    onJobUpdatedRef.current(nextJob);
  }, []);

  const isLocked = isStep1JobLocked(job.status);
  isLockedRef.current = isLocked;
  const sourceEdit = job.anchorStrategy === 'source_edit';
  const hasExistingPlanOrResult = Boolean(job.plan || hasJobDeliverables(job));

  const {
    draft,
    isDirty,
    trimDirty,
    savingDraft,
    setTextField,
    setLanguage,
    setModelField,
    setVideoResolution,
    setTrimRange,
    beginTrimDrag,
    endTrimDrag,
    onFieldFocus,
    onFieldBlur,
    commitImmediate,
    discardDraft,
    prepareForVideoReplace,
    resetTrimFromJob,
    resetTrimFromCurrentJob,
    flushDraft,
  } = useJobDraft({
    job,
    isLocked,
    deferTrimCommit: hasExistingPlanOrResult,
    onJobUpdated: handleJobUpdatedSync,
    onError,
  });
  trimDirtyRef.current = trimDirty;
  draftRefAudioTextRef.current = draft.refAudioText;

  const serverClonedAudioUrl = clonedPreviewAsset
    ? withCacheBuster(clonedPreviewAsset.url, clonedPreviewAsset.createdAt)
    : withCacheBuster(job.result?.previewWavUrl, job.updatedAt);

  const {
    uploading,
    uploadProgress,
    dragOverRole,
    handleUpload,
    flushPendingUpload,
    clearPendingUpload,
    abortUpload,
    handleCancelUpload,
    uploadDropHandlers,
  } = useStep1Uploads({
    simple,
    mountedRef,
    jobRef,
    jobIdRef,
    isLockedRef,
    trimDirtyRef,
    previewSeqRef,
    uploadingRef,
    uploadingLayerIdRef,
    uploadingBgmRef,
    uploadingCtaImageRef,
    savingRecipeRef,
    cloningRef,
    startingRef,
    switchingModeRef,
    onErrorRef,
    onJobUpdatedSync: handleJobUpdatedSync,
    onClearPreviewResult: () => clearPreviewResultRef.current(),
    prepareForVideoReplace,
    commitImmediate,
    resetTrimFromJob,
    confirmDialog,
  });

  const uploadBusy = Boolean(uploading);
  const {
    cloning,
    starting,
    switchingMode,
    controlsDisabled,
    setRewriteApproval,
    rewriteModel,
    rewriteKey,
    useRewrite,
    previewText,
    setPreviewText,
    setPreviewResultUrl,
    effectiveClonedAudioUrl,
    handleConfirmApplyTrim,
    handleClonePreview,
    switchEditMode,
    selectEntryMode,
    changeTarget,
    changeBox,
    changeAnchorStrategy,
    handleStartAnalyze,
  } = useStep1Actions({
    job,
    config,
    models,
    refAudioId,
    serverClonedAudioUrl,
    sourceEdit,
    simple,
    setSimple,
    isLocked,
    uploadBusy,
    isDirty,
    trimDirty,
    savingDraft,
    hasExistingPlanOrResult,
    draft,
    mountedRef,
    jobRef,
    jobIdRef,
    refAudioIdRef,
    isLockedRef,
    trimDirtyRef,
    previewSeqRef,
    cloningRef,
    startingRef,
    switchingModeRef,
    confirmingAnalyzeRef,
    editErrorRef,
    onErrorRef,
    isActionBusyRef,
    clearPendingUpload,
    flushDraft,
    commitImmediate,
    resetTrimFromJob,
    resetTrimFromCurrentJob,
    onJobUpdatedSync: handleJobUpdatedSync,
    onError,
    confirmDialog,
  });
  clearPreviewResultRef.current = () => setPreviewResultUrl(null);

  useEffect(() => {
    deleteRefAudioSeqRef.current += 1;
    deletingRefAudioRef.current = false;
    setDeletingRefAudio(false);
  }, [job.id]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      previewSeqRef.current += 1;
      deleteRefAudioSeqRef.current += 1;
      deletingRefAudioRef.current = false;
      abortUpload();
    };
  }, [abortUpload]);

  useEffect(() => {
    if (!registerBeforeLeave) return;
    registerBeforeLeave(async () => {
      if (isActionBusyRef()) {
        onErrorRef.current(getActionBusyMessage());
        return 'busy';
      }
      if (trimDirty && hasExistingPlanOrResult) {
        const jobIdAtStart = jobRef.current.id;
        const warning = getTrimInvalidationWarning(jobRef.current, draft.trimStartSec, draft.trimEndSec);
        if (warning) {
          const confirmed = await confirmDialog({
            title: '确认应用新裁切区间？',
            message: warning,
            confirmLabel: '应用新区间',
            cancelLabel: '恢复原区间',
            danger: true,
          });
          if (!mountedRef.current || jobIdRef.current !== jobIdAtStart || isLockedRef.current) {
            return true;
          }
          if (isActionBusyRef()) {
            onErrorRef.current(getActionBusyMessage());
            return 'busy';
          }
          if (!confirmed) {
            resetTrimFromCurrentJob();
            return flushDraft(0, { includeTrim: false });
          }
        }
      }
      return flushDraft();
    });
    return () => registerBeforeLeave(null);
  }, [
    registerBeforeLeave,
    flushDraft,
    trimDirty,
    hasExistingPlanOrResult,
    draft.trimStartSec,
    draft.trimEndSec,
    resetTrimFromCurrentJob,
    confirmDialog,
  ]);

  useEffect(() => {
    if (!registerDiscardChanges) return;
    registerDiscardChanges(discardDraft);
    return () => registerDiscardChanges(null);
  }, [registerDiscardChanges, discardDraft]);

  const preflightErrors = getStep1PreflightErrors(config);
  const trimBounds = computeStep1TrimBounds(job, draft.trimStartSec, draft.trimEndSec);
  const { maxDur, minGap, startMax, clampedStart, endMin, clampedEnd, clipSec } = trimBounds;

  const planMeta = job.plan as PlanWithMeta | null;
  const maxClipSec = planMeta?.maxClipSec ?? 15;
  const maxTotalSec = sourceEdit ? (job.recipe ? 60 : maxClipSec) : 60;
  const willAutoSegment = !sourceEdit && clipSec > maxClipSec && clipSec <= maxTotalSec;
  const exceedsMaxClip = clipSec > maxTotalSec;
  const missingCloneAudio = job.voiceMode === 'clone_narration' && !refAudio;
  const editRangeInvalid = sourceEdit && (clipSec < 4 || exceedsMaxClip);
  const {
    activeRecipe,
    uploadingLayerId,
    uploadingBgm,
    uploadingCtaImage,
    savingRecipe,
    persistRecipe,
    selectScenarioPreset,
    uploadLayerImage,
    uploadCustomBgm,
    uploadCtaImage,
    deleteCtaImage,
    deleteLayerAsset,
    saveLayerBox,
  } = useRecipeActions({
    job,
    disabled: controlsDisabled || savingDraft,
    onJobUpdated: handleJobUpdatedSync,
    onError,
    onSimpleChange: setSimple,
    confirmSwitch: (message) =>
      confirmDialog({
        title: '确认修改替换方案？',
        message,
        confirmLabel: '确认继续',
        cancelLabel: '取消',
        danger: true,
      }),
  });
  uploadingLayerIdRef.current = uploadingLayerId;
  uploadingBgmRef.current = uploadingBgm;
  uploadingCtaImageRef.current = uploadingCtaImage;
  savingRecipeStateRef.current = savingRecipe;
  savingRecipeRef.current = savingRecipeStateRef.current || pendingRecipeSaveCountRef.current > 0;
  useEffect(() => {
    flushPendingUpload();
  }, [
    uploading,
    isLocked,
    cloning,
    starting,
    switchingMode,
    savingRecipe,
    uploadingLayerId,
    uploadingBgm,
    uploadingCtaImage,
    flushPendingUpload,
  ]);
  const trackRecipeSave = useCallback(
    async <T,>(run: () => Promise<T>): Promise<T> => {
      pendingRecipeSaveCountRef.current += 1;
      savingRecipeRef.current = true;
      try {
        return await run();
      } finally {
        pendingRecipeSaveCountRef.current = Math.max(0, pendingRecipeSaveCountRef.current - 1);
        savingRecipeRef.current = pendingRecipeSaveCountRef.current > 0;
        if (isLockedRef.current || (!savingRecipeRef.current && !savingRecipeStateRef.current)) {
          flushPendingUpload();
        }
      }
    },
    [flushPendingUpload],
  );
  const handlePersistRecipe = useCallback(
    (...args: Parameters<typeof persistRecipe>) => trackRecipeSave(() => persistRecipe(...args)),
    [persistRecipe, trackRecipeSave],
  );
  const handleSelectScenarioPreset = useCallback(
    (...args: Parameters<typeof selectScenarioPreset>) => trackRecipeSave(() => selectScenarioPreset(...args)),
    [selectScenarioPreset, trackRecipeSave],
  );
  const handleDeleteLayerAsset = useCallback(
    (...args: Parameters<typeof deleteLayerAsset>) => trackRecipeSave(() => deleteLayerAsset(...args)),
    [deleteLayerAsset, trackRecipeSave],
  );
  const handleSaveLayerBox = useCallback(
    (...args: Parameters<typeof saveLayerBox>) => trackRecipeSave(() => saveLayerBox(...args)),
    [saveLayerBox, trackRecipeSave],
  );
  const handleUploadLayerImage = useCallback(
    (...args: Parameters<typeof uploadLayerImage>) => trackRecipeSave(() => uploadLayerImage(...args)),
    [uploadLayerImage, trackRecipeSave],
  );
  const handleUploadCustomBgm = useCallback(
    (...args: Parameters<typeof uploadCustomBgm>) => trackRecipeSave(() => uploadCustomBgm(...args)),
    [uploadCustomBgm, trackRecipeSave],
  );
  const handleUploadCtaImage = useCallback(
    (...args: Parameters<typeof uploadCtaImage>) => trackRecipeSave(() => uploadCtaImage(...args)),
    [uploadCtaImage, trackRecipeSave],
  );
  const handleDeleteCtaImage = useCallback(
    (...args: Parameters<typeof deleteCtaImage>) => trackRecipeSave(() => deleteCtaImage(...args)),
    [deleteCtaImage, trackRecipeSave],
  );
  const liveRefAssetIds = new Set(
    (job.assets ?? [])
      .filter((a) => a.role === 'layer_ref_image' || a.role === 'person_image')
      .map((a) => a.id),
  );
  const missingLayerRefs =
    sourceEdit && activeRecipe.layers.length > 0
      ? activeRecipe.layers.filter(
          (l) =>
            !l.refAssetIds.some((id) => liveRefAssetIds.has(id)) &&
            !(activeRecipe.layers.length === 1 && l.refAssetIds.length === 0 && personImage),
        )
      : [];
  const hasAnyEditRef =
    Boolean(personImage) ||
    activeRecipe.layers.some((l) => l.refAssetIds.some((id) => liveRefAssetIds.has(id)));
  const missingLayeredBoxes =
    sourceEdit &&
    activeRecipe.layers.length > 1 &&
    activeRecipe.multiLayerStrategy !== 'joint_single_call'
      ? activeRecipe.layers.filter((l) => !l.editBox && !isPersonLayerKind(l.kind))
      : [];
  const editError = editRangeInvalid
    ? `原视频编辑仅支持 4–${maxTotalSec} 秒${job.recipe ? '（超过 15 秒将自动按切点分段）' : ''}，请调整裁切区间`
    : sourceEdit && missingLayerRefs.length > 0
      ? `请先为「${missingLayerRefs.map((l) => l.label).join('、')}」上传目标参考图`
      : sourceEdit && !hasAnyEditRef
        ? '请上传人物或商品目标图'
        : null;
  editErrorRef.current = editError;
  const analyzeBlocked = preflightErrors.length > 0 || !refVideo || missingCloneAudio ||
    exceedsMaxClip || controlsDisabled || deletingRefAudio || savingRecipe || Boolean(uploadingLayerId) || uploadingBgm || uploadingCtaImage || Boolean(editError);
  const recommendedVideo = defaultVideoModel(models);
  const effectiveVideo = resolveVideoModel(draft.models.video, config?.defaults.video, models);
  const canPortrait =
    sourceEdit &&
    job.editTarget !== 'object' &&
    activeRecipe.layers.length <= 1 &&
    !activeRecipe.layers.some((l) => !isPersonLayerKind(l.kind));
  const hasExplicitRecipeLayers = Boolean(job.recipe && job.recipe.layers.length > 0);
  const hasMultiRecipeLayers = Boolean(job.recipe && job.recipe.layers.length > 1);
  const showAudioCard = !sourceEdit || activeRecipe.audioMix.mode !== 'keep_original';
  const portrait = canPortrait && Boolean(refVideo) ? portraitChoice(models, effectiveVideo,
    draft.models.videoResolution, Math.ceil(clipSec), job.plan?.aspect) : null;
  const videoMeta = models.meta?.[effectiveVideo];
  const videoTiers = videoMeta?.supportedResolutions?.length
    ? videoMeta.supportedResolutions
    : videoMeta?.resolutions;
  const resolutionMismatch = Boolean(
    videoTiers &&
      videoTiers.length > 0 &&
      !videoTiers.some((t) => t.toUpperCase() === draft.models.videoResolution.toUpperCase()),
  );
  const customOverrideCount = [
    draft.models.video,
    ...(!sourceEdit ? [draft.models.llm, draft.models.image, draft.models.tts] : []),
  ].filter((v) => v.trim().length > 0).length;
  const portraitAttention = Boolean(
    portrait && (portrait.current.status === 'blocked' || portrait.current.status === 'unknown'),
  );
  const hasPostProcessEnabled =
    activeRecipe.captionErase.enabled === true ||
    activeRecipe.captionErase.endCardCta?.enabled === true ||
    activeRecipe.aigcBadge?.enabled === true ||
    activeRecipe.audioMix.mode !== 'keep_original';
  const shouldForcePostProcessOpen =
    hasPostProcessEnabled || activeRecipe.preset === 'overseas_dub';
  const [postProcessOpen, setPostProcessOpen] = useState(false);
  useEffect(() => {
    setPostProcessOpen(false);
  }, [job.id]);
  const [modelsOpen, setModelsOpen] = useState(
    () => customOverrideCount > 0 || resolutionMismatch || portraitAttention,
  );
  const prevModelAttentionKeyRef = useRef(
    `${resolutionMismatch}:${portraitAttention}`,
  );
  useEffect(() => {
    const nextKey = `${resolutionMismatch}:${portraitAttention}`;
    if (nextKey !== prevModelAttentionKeyRef.current) {
      prevModelAttentionKeyRef.current = nextKey;
      if (resolutionMismatch || portraitAttention) {
        setModelsOpen(true);
      }
    }
  }, [resolutionMismatch, portraitAttention]);
  const recipeUploadBusy = Boolean(uploadingLayerId) || uploadingBgm || uploadingCtaImage;
  const videoUploadDisabled = controlsDisabled || linkBusy || recipeUploadBusy || deletingRefAudio;
  const personUploadDisabled = controlsDisabled || linkBusy || recipeUploadBusy || deletingRefAudio;
  const audioUploadDisabled = controlsDisabled || linkBusy || recipeUploadBusy || deletingRefAudio;
  const canRemoveRefAudio = Boolean(
    refAudio &&
      !isLocked &&
      !uploadBusy &&
      !cloning &&
      !starting &&
      !switchingMode &&
      !linkBusy &&
      !recipeUploadBusy &&
      !savingRecipe &&
      !savingDraft &&
      !deletingRefAudio,
  );
  const handleRemoveRefAudio = async () => {
    const current = jobRef.current;
    const currentAudio = current.assets?.find((a) => a.role === 'ref_audio');
    if (
      !currentAudio ||
      isLockedRef.current ||
      isActionBusyRef() ||
      deletingRefAudioRef.current
    ) {
      return;
    }
    const jobIdAtStart = current.id;
    const assetIdAtStart = currentAudio.id;
    const refAudioTextDirty = draftRefAudioTextRef.current !== current.refAudioText;
    const hasVoiceTrack = Boolean(current.assets?.some((a) => a.role === 'voice_track'));
    const hasDeliverables = hasJobDeliverables(current);
    if (hasDeliverables || hasVoiceTrack || current.status === 'completed') {
      const resetHint =
        current.status === 'completed'
          ? current.plan
            ? '，任务状态将回退至步骤②待确认方案'
            : '，任务状态将回退至草稿'
          : '';
      const ok = await confirmDialog({
        title: '移除参考声音确认',
        message: `移除参考干声将清除参考声音原话、旧的克隆试听音频与克隆音轨，并永久删除 final.mp4、project/.studio/exports 与 project/out.mp4（含 Studio 精修导出）${resetHint}。确定继续移除吗？`,
        confirmLabel: '确认移除',
        cancelLabel: '取消',
        danger: true,
      });
      if (
        !ok ||
        !mountedRef.current ||
        jobIdRef.current !== jobIdAtStart ||
        refAudioIdRef.current !== assetIdAtStart ||
        isLockedRef.current ||
        isActionBusyRef() ||
        deletingRefAudioRef.current
      ) {
        return;
      }
    }
    const seq = ++deleteRefAudioSeqRef.current;
    deletingRefAudioRef.current = true;
    setDeletingRefAudio(true);
    onErrorRef.current('');
    try {
      const res = await api.deleteAsset(jobIdAtStart, assetIdAtStart);
      if (
        !mountedRef.current ||
        seq !== deleteRefAudioSeqRef.current ||
        jobIdRef.current !== jobIdAtStart
      ) {
        return;
      }
      previewSeqRef.current += 1;
      clearPreviewResultRef.current();
      if (refAudioTextDirty && draftRefAudioTextRef.current !== '') {
        setTextField('refAudioText', '');
      }
      handleJobUpdatedSync(res.job);
    } catch (e) {
      if (
        mountedRef.current &&
        seq === deleteRefAudioSeqRef.current &&
        jobIdRef.current === jobIdAtStart
      ) {
        onErrorRef.current(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (seq === deleteRefAudioSeqRef.current) {
        deletingRefAudioRef.current = false;
      }
      if (mountedRef.current && seq === deleteRefAudioSeqRef.current) {
        setDeletingRefAudio(false);
      }
    }
  };
  const personThumbSrc = personImage ? withCacheBuster(personImage.url, personImage.createdAt) : undefined;
  const refAudioSrc = refAudio ? withCacheBuster(refAudio.url, refAudio.createdAt) : undefined;
  const trimPendingConfirm = trimDirty && hasExistingPlanOrResult;
  const activeScenarioPreset = simple
    ? 'portrait_swap'
    : !sourceEdit
      ? job.recipe?.preset === 'overseas_dub'
        ? 'overseas_dub'
        : 'viral_remake'
      : job.recipe?.preset === 'product_swap' || job.recipe?.preset === 'portrait_and_product'
        ? job.recipe.preset
        : undefined;
  const freeEditActive = !simple && sourceEdit && activeScenarioPreset === undefined;
  const entryCards = (
    <ScenarioLauncher
      variant="selector"
      activePreset={activeScenarioPreset}
      freeEditActive={freeEditActive}
      disabled={controlsDisabled || savingDraft || savingRecipe || recipeUploadBusy}
      onSelect={(preset) => {
        if (preset === 'viral_remake') {
          void selectEntryMode('remake');
        } else if (preset === 'portrait_swap') {
          void selectEntryMode('portrait');
        } else {
          void handleSelectScenarioPreset(preset);
        }
      }}
      onFreeEdit={() => {
        if (simple) {
          if (!jobRef.current.recipe) {
            setSimple(false);
            return;
          }
          void switchEditMode(true, { editTarget: 'auto', recipe: null }).then((ok) => {
            if (ok && mountedRef.current) setSimple(false);
          });
          return;
        }
        void switchEditMode(true, jobRef.current.recipe ? { editTarget: 'auto', recipe: null } : undefined);
      }}
    />
  );
  if (simple) {
    const errors = [...preflightErrors];
    if (config?.tools.vision === false) errors.push('自动定位需要本地视觉环境，请在模型与密钥设置中检查，或切换「按镜头爆款复刻」继续。');
    const maxEditSec = job.recipe ? 60 : 15;
    if (refVideo && (clipSec < 4 || clipSec > maxEditSec)) {
      errors.push(
        job.recipe
          ? '原视频编辑需要 4–60 秒（超过 15 秒将在步骤②按切点自动分段混合编排），请在下方直接拖动选段至 4–60 秒。'
          : '一键换人需要 4–15 秒，请在下方直接拖动选段至 4–15 秒。',
      );
    }
    const showDirectorTrim = Boolean(
      refVideo && (trimDirty || clipSec < 4 || clipSec > maxEditSec || (job.refVideoDurationSec && job.refVideoDurationSec > 15)),
    );
    const directorTrimControls = showDirectorTrim ? (
      <div className="wb-dir-trim">
        <div className="wb-card-title">
          <span>{job.recipe ? '快速裁切选段（目标 4–60 秒，超过 15s 自动分段）' : '快速裁切选段（目标 4–15 秒）'}</span>
          <span className={clipSec < 4 || clipSec > maxEditSec ? 'wb-badge wb-badge-err' : 'wb-badge wb-badge-ok'}>
            当前 {clipSec.toFixed(1)}s
          </span>
        </div>
        <div className="wb-grid-2">
          <div className="wb-field">
            <label className="wb-label" htmlFor="dir-trim-start">
              起始时间：{clampedStart.toFixed(1)}s
            </label>
            <input
              id="dir-trim-start"
              name="dirTrimStartSec"
              type="range"
              min={0}
              max={startMax}
              step={0.1}
              value={clampedStart}
              disabled={controlsDisabled}
              onFocus={() => onFieldFocus('trimStartSec')}
              onBlur={() => {
                endTrimDrag();
                onFieldBlur('trimStartSec');
              }}
              onPointerDown={beginTrimDrag}
              onPointerUp={endTrimDrag}
              onPointerCancel={endTrimDrag}
              onTouchStart={beginTrimDrag}
              onTouchEnd={endTrimDrag}
              onTouchCancel={endTrimDrag}
              onChange={(e) => {
                const start = Math.max(0, Math.min(Number(e.target.value), startMax));
                const end = Math.min(maxDur, Math.max(Number((start + minGap).toFixed(1)), clampedEnd));
                setTrimRange(start, end);
              }}
            />
          </div>
          <div className="wb-field">
            <label className="wb-label" htmlFor="dir-trim-end">
              结束时间：{clampedEnd.toFixed(1)}s
            </label>
            <input
              id="dir-trim-end"
              name="dirTrimEndSec"
              type="range"
              min={endMin}
              max={maxDur}
              step={0.1}
              value={clampedEnd}
              disabled={controlsDisabled}
              onFocus={() => onFieldFocus('trimEndSec')}
              onBlur={() => {
                endTrimDrag();
                onFieldBlur('trimEndSec');
              }}
              onPointerDown={beginTrimDrag}
              onPointerUp={endTrimDrag}
              onPointerCancel={endTrimDrag}
              onTouchStart={beginTrimDrag}
              onTouchEnd={endTrimDrag}
              onTouchCancel={endTrimDrag}
              onChange={(e) => {
                const end = Math.max(endMin, Math.min(Number(e.target.value), maxDur));
                setTrimRange(clampedStart, end);
              }}
            />
          </div>
        </div>
        {trimPendingConfirm && (
          <div className="wb-alert-warn wb-alert-dismissible" role="status">
            <span>修改裁切区间将清空已有方案与旧产物，是否应用？</span>
            <div className="wb-row">
              <button type="button" className="wb-btn wb-btn-sm" disabled={controlsDisabled} onClick={resetTrimFromCurrentJob}>
                恢复原区间
              </button>
              <button type="button" className="wb-btn wb-btn-sm wb-btn-primary" disabled={controlsDisabled} onClick={() => void handleConfirmApplyTrim()}>
                确认应用新区间
              </button>
            </div>
          </div>
        )}
      </div>
    ) : undefined;
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        {entryCards}
        <DirectorStart key={JSON.stringify([models.directorScope, refVideo?.id])}
          job={job} models={models} blocked={controlsDisabled || savingDraft} errors={errors}
          uploading={uploading} progress={uploadProgress} starting={starting} trimControls={directorTrimControls}
          trimPending={trimDirty}
          onCancel={handleCancelUpload} onUpload={handleUpload} onAdvanced={() => setSimple(false)}
          onStart={direction => void handleStartAnalyze(true, direction)}>
          {refVideo && sourceEdit && job.editTarget === 'person' &&
            <EditSelection
              key={JSON.stringify([job.id, refVideo.id, job.editTarget, job.trimStartSec, job.trimEndSec, job.editBox, isLocked])}
              asset={refVideo} target="person" start={job.trimStartSec} end={job.trimEndSec}
              saved={job.editBox} disabled={controlsDisabled || savingDraft} trimDirty={trimDirty}
              rangeInvalid={editRangeInvalid} onSave={changeBox} />}
        </DirectorStart>
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      {entryCards}
      {preflightErrors.length > 0 && (
        <div className="wb-alert-err" role="alert">
          <strong>环境预检未通过：</strong>
          {preflightErrors.join('；')}
        </div>
      )}

      {config && !effectiveVideo && (
        <div className="wb-alert-warn wb-single-line-guide" role="status">
          <span>尚未配置默认视频模型，请先在右上角「模型与密钥」设置默认模型，或展开下方覆写面板单独指定。</span>
          <button
            type="button"
            className="wb-btn wb-btn-sm"
            onClick={() => setModelsOpen(true)}
          >
            展开选择
          </button>
        </div>
      )}

      {!sourceEdit && config && (!config.tools.genAdapter || !config.tools.ttsAdapter) && (
        <div className="wb-alert-warn" role="status">
          <div>
            <strong>适配器提醒：</strong>
            检测到 {!config.tools.genAdapter ? '生图/视频适配器' : ''}
            {!config.tools.genAdapter && !config.tools.ttsAdapter ? ' 与 ' : ''}
            {!config.tools.ttsAdapter ? 'TTS 适配器' : ''} 缺失，请检查本地适配器目录。
          </div>
          <details className="wb-tech-details">
            <summary>技术详情</summary>
            <code>请检查 skills/popost/tools/video/ 目录下的适配器脚本是否完整。</code>
          </details>
        </div>
      )}

      <Step1SourceCard
        job={job}
        activeScenarioPreset={activeScenarioPreset}
        sourceEdit={sourceEdit}
        refVideo={refVideo}
        savingDraft={savingDraft}
        isDirty={isDirty}
        trimPendingConfirm={trimPendingConfirm}
        uploading={uploading}
        uploadProgress={uploadProgress}
        dragOverRole={dragOverRole}
        videoUploadDisabled={videoUploadDisabled}
        controlsDisabled={controlsDisabled}
        trimBounds={trimBounds}
        maxClipSec={maxClipSec}
        maxTotalSec={maxTotalSec}
        editRangeInvalid={editRangeInvalid}
        editError={editError}
        exceedsMaxClip={exceedsMaxClip}
        willAutoSegment={willAutoSegment}
        config={config}
        onUpload={handleUpload}
        onCancelUpload={handleCancelUpload}
        uploadDropHandlers={uploadDropHandlers}
        onFieldFocus={onFieldFocus}
        onFieldBlur={onFieldBlur}
        setTrimRange={setTrimRange}
        beginTrimDrag={beginTrimDrag}
        endTrimDrag={endTrimDrag}
        onResetTrim={resetTrimFromCurrentJob}
        onConfirmApplyTrim={handleConfirmApplyTrim}
        onJobUpdated={handleJobUpdatedSync}
        onLinkBusyChange={(b) => {
          linkBusyRef.current = b;
          setLinkBusy(b);
        }}
        onBeforeVideoImport={async () => {
          const cur = jobRef.current;
          if (cur.assets?.some((a) => a.role === 'ref_video') || cur.plan || hasJobDeliverables(cur) || trimDirtyRef.current) {
            const msg = buildAssetReplaceConfirmMessage(cur, 'ref_video', trimDirtyRef.current);
            if (msg) {
              const ok = await confirmDialog({
                title: '若链接含视频，将替换当前参考视频',
                message: `解析前无法预知链接是否包含视频。${msg}（若链接仅含图文或未取回视频，将保留当前视频与产物不变。）`,
                confirmLabel: '继续解析',
                cancelLabel: '取消',
                danger: Boolean(cur.plan || hasJobDeliverables(cur)),
              });
              if (!ok) return false;
            }
          }
          const flushed = await prepareForVideoReplace({ includeTrim: false });
          return flushed;
        }}
        onVideoImported={(nextJob) => {
          resetTrimFromJob(nextJob);
          handleJobUpdatedSync(nextJob);
        }}
        onApplyReferenceText={(text) => setTextField('topic', text.slice(0, MAX_TOPIC_LEN))}
        onError={onError}
      />

      {sourceEdit && (
        <>
          <ReplacementSlotChecklist
            recipe={activeRecipe}
            assets={job.assets ?? []}
            durationSec={clipSec}
            disabled={controlsDisabled || savingDraft || uploadingBgm || uploadingCtaImage}
            saving={savingRecipe}
            uploadingLayerId={uploadingLayerId}
            onChange={(next) => void handlePersistRecipe(next)}
            onUploadLayerImage={(layerId, file) => void handleUploadLayerImage(layerId, file)}
            onDeleteAsset={(assetId) => void handleDeleteLayerAsset(assetId)}
          />
          {refVideo && activeRecipe.layers.length > 1 && (
            <MultiTargetSelection
              jobId={job.id}
              asset={refVideo}
              layers={activeRecipe.layers}
              start={job.trimStartSec}
              end={job.trimEndSec}
              disabled={controlsDisabled || savingDraft || savingRecipe || recipeUploadBusy}
              isLocked={isLocked}
              trimDirty={trimDirty}
              rangeInvalid={editRangeInvalid}
              onSaveLayerBox={handleSaveLayerBox}
            />
          )}
          {refVideo && missingLayeredBoxes.length > 0 && (
            <div className="wb-alert-warn" role="status">
              独立分层合成需要为「{missingLayeredBoxes.map((l) => l.label).join('、')}」框选目标区域后再分析（上方「多主体框选」可逐层框选）。
            </div>
          )}
        </>
      )}

      <details
        className="wb-card wb-postprocess-details"
        data-forced-open={shouldForcePostProcessOpen ? 'true' : 'false'}
        open={shouldForcePostProcessOpen ? true : postProcessOpen}
        onToggle={(e) => {
          if (shouldForcePostProcessOpen) {
            if (!e.currentTarget.open) e.currentTarget.open = true;
            return;
          }
          setPostProcessOpen(e.currentTarget.open);
        }}
      >
        <summary
          className={`wb-advanced-summary${shouldForcePostProcessOpen ? ' wb-postprocess-locked' : ''}`}
          aria-disabled={shouldForcePostProcessOpen ? 'true' : undefined}
          tabIndex={shouldForcePostProcessOpen ? -1 : undefined}
          onClick={(e) => {
            if (shouldForcePostProcessOpen) e.preventDefault();
          }}
        >
          <span className={shouldForcePostProcessOpen ? 'wb-postprocess-title-locked' : 'wb-advanced-title'}>
            高级音画后处理（BGM 分离 / 擦原片字幕 / 片尾 CTA）
          </span>
          <span className={`wb-badge ${hasPostProcessEnabled ? 'wb-badge-accent' : 'wb-badge-muted'}`}>
            {hasPostProcessEnabled ? '已启用后处理' : shouldForcePostProcessOpen ? '出海换声已展开' : '未启用'}
          </span>
        </summary>
        <div className="wb-advanced-body wb-postprocess-body">
          <AudioMixCard
            recipe={activeRecipe}
            assets={job.assets ?? []}
            config={config ?? null}
            disabled={controlsDisabled || savingDraft || savingRecipe || Boolean(uploadingLayerId) || uploadingBgm || uploadingCtaImage}
            uploadingBgm={uploadingBgm}
            onChange={(next) => void handlePersistRecipe(next)}
            onUploadBgm={(file) => void handleUploadCustomBgm(file)}
            onDeleteAsset={(assetId) => void handleDeleteLayerAsset(assetId)}
          />

          <CaptionEraseControl
            recipe={activeRecipe}
            assets={job.assets ?? []}
            config={config ?? null}
            disabled={controlsDisabled || savingDraft || savingRecipe || Boolean(uploadingLayerId) || uploadingBgm || uploadingCtaImage}
            uploadingCtaImage={uploadingCtaImage}
            onChange={(next) => void handlePersistRecipe(next)}
            onUploadCtaImage={(file) => void handleUploadCtaImage(file)}
            onDeleteAsset={(assetId) => void handleDeleteCtaImage(assetId)}
          />

          <AigcBadgeControl
            recipe={activeRecipe}
            disabled={controlsDisabled || savingDraft || savingRecipe || Boolean(uploadingLayerId) || uploadingBgm || uploadingCtaImage}
            onChange={(next) => void handlePersistRecipe(next)}
          />

          <details className="wb-tech-details">
            <summary>事前登记肖像 / 声音授权声明（consent-manifest.json，可选）</summary>
            <div style={{ marginTop: 8 }}>
              <ConsentManifestCard job={job} disabled={controlsDisabled} onError={onError} />
            </div>
          </details>
        </div>
      </details>

      <div className="wb-card">
        <div className="wb-card-title">
          <span>
            {sourceEdit
              ? hasExplicitRecipeLayers
                ? '2. 全局补充指令（可选）'
                : '2. 替换指令与目标图'
              : '2. 复刻新主题 & 人物参考图'}
          </span>
          {!hasExplicitRecipeLayers && personImage && <span className="wb-badge wb-badge-ok">已上传 · {personImage.filename}</span>}
        </div>
        {sourceEdit && !hasMultiRecipeLayers && <div className="wb-field">
          {!hasExplicitRecipeLayers && (
            <>
              <span className="wb-label" id="step1-edit-target">替换对象</span>
              <div className="wb-radio-group" role="radiogroup" aria-labelledby="step1-edit-target"
                style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 136px), 1fr))' }}>
                {EDIT_TARGETS.map(role => <label key={role} className={(job.editTarget ?? 'auto') === role ? 'wb-radio-card active' : 'wb-radio-card'}>
                  <input id={`step1-edit-target-${role}`} type="radio" name="edit-target" value={role} checked={(job.editTarget ?? 'auto') === role}
                    disabled={controlsDisabled} onChange={() => void changeTarget(role)} />
                  {EDIT_LABEL[role]}
                </label>)}
              </div>
              <span className="wb-muted">{EDIT_RULE[job.editTarget ?? 'auto'] ||
                '根据指令识别要替换的主体。如需框选，请先选择「只替换人物」或「只替换物品」。'}</span>
            </>
          )}
          {refVideo && (job.editTarget === 'person' || job.editTarget === 'object') &&
            <EditSelection key={JSON.stringify([job.id, refVideo.id, job.editTarget, job.trimStartSec, job.trimEndSec, job.editBox, isLocked])}
              asset={refVideo} target={job.editTarget} start={job.trimStartSec} end={job.trimEndSec}
              saved={job.editBox} disabled={controlsDisabled || savingDraft}
              trimDirty={trimDirty} rangeInvalid={editRangeInvalid}
              onSave={(box) =>
                hasExplicitRecipeLayers && activeRecipe.layers[0]
                  ? handleSaveLayerBox(activeRecipe.layers[0].id, box)
                  : changeBox(box)
              } />}
        </div>}
        <div className={sourceEdit ? 'wb-field' : 'wb-grid-2'}>
          <div className="wb-field">
            <div className="wb-row" style={{ justifyContent: 'space-between' }}>
              <label className="wb-label" htmlFor="step1-topic">
                {sourceEdit ? '替换指令（在步骤②可修改）' : '改编主题或产品卖点'}
              </label>
              <span
                className={draft.topic.length > MAX_TOPIC_LEN ? 'wb-char-over' : 'wb-muted'}
                style={{ fontSize: 11, fontFamily: 'var(--font-mono)' }}
              >
                {draft.topic.length} / {MAX_TOPIC_LEN}
              </span>
            </div>
            <textarea
              id="step1-topic"
              name="topic"
              className={`wb-textarea wb-textarea-auto ${draft.topic.length > MAX_TOPIC_LEN ? 'wb-input-err' : ''}`}
              rows={2}
              maxLength={MAX_TOPIC_LEN}
              value={draft.topic}
              disabled={controlsDisabled}
              onFocus={() => onFieldFocus('topic')}
              onBlur={() => onFieldBlur('topic')}
              onChange={(e) => setTextField('topic', e.target.value)}
              placeholder={sourceEdit ? job.editTarget === 'person' ? '画面左侧的骑手，保持原来的骑行姿势' :
                '把左侧的水杯换为目标图里的保温瓶' : '例如：新能源家庭 SUV / 家用全自动咖啡机 / AI 智能眼镜'}
            />
            {draft.topic.trim().length > MAX_TITLE_LEN && (
              <span className="wb-muted" style={{ fontSize: 11 }}>
                任务标题自动取自主题前 {MAX_TITLE_LEN} 字，主题正文完整保留（上限 {MAX_TOPIC_LEN} 字）。
              </span>
            )}
          </div>
          {!sourceEdit && <div className="wb-field">
            <label className="wb-label" htmlFor="step1-language">
              目标口播语言（可选）
            </label>
            <select
              id="step1-language"
              name="language"
              className="wb-select"
              value={draft.language}
              disabled={controlsDisabled}
              onFocus={() => onFieldFocus('language')}
              onBlur={() => onFieldBlur('language')}
              onChange={(e) => setLanguage(e.target.value)}
            >
              <option value="">自动检测</option>
              <option value="zh">中文 (zh)</option>
              <option value="en">English (en)</option>
              <option value="ja">日本語 (ja)</option>
              <option value="other">其他</option>
            </select>
          </div>}
        </div>

        {!(sourceEdit && hasExplicitRecipeLayers) && (
        <div className={sourceEdit ? 'wb-field' : 'wb-grid-2'}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <input
              id="step1-upload-person"
              name="personImageFile"
              ref={personRef}
              type="file"
              accept=".png,.jpg,.jpeg,.webp,image/png,image/jpeg,image/webp"
              disabled={personUploadDisabled}
              style={{ display: 'none' }}
              onChange={(e) => {
                void handleUpload('person_image', e.target.files?.[0]);
                e.target.value = '';
              }}
            />
            <button
              type="button"
              className={`wb-upload-box${personUploadDisabled ? ' disabled' : ''}${dragOverRole === 'person_image' ? ' wb-upload-dragover' : ''}`}
              disabled={personUploadDisabled}
              {...uploadDropHandlers('person_image', personUploadDisabled)}
              onClick={() => personRef.current?.click()}
            >
              <strong>
                {uploading === 'person_image'
                  ? `正在上传${sourceEdit ? '目标图' : '人物图'} (${uploadProgress}%)...`
                  : personImage
                    ? `${sourceEdit ? '目标图' : '人物图'}：${personImage.filename}`
                    : sourceEdit ? '上传人物或商品目标图（必填，PNG/JPG/WebP，≤ 500 MB）'
                      : '上传出镜人物参考图（可选，PNG/JPG/WebP，≤ 500 MB）'}
              </strong>
              <span className="wb-muted">{sourceEdit ? '请选用有权使用的人物或商品图片。更换目标图后需重新分析。' : '用于人物首帧，生成后请核对长相和穿搭'}</span>
            </button>
            {personThumbSrc && (
              <div className="wb-field">
                <span className="wb-label">{sourceEdit ? '目标图预览' : '人物参考图预览'}</span>
                <img className="wb-thumb-preview" src={personThumbSrc} alt={sourceEdit ? '目标图' : '出镜人物参考图'} />
              </div>
            )}
          </div>

          {!sourceEdit && <div className="wb-field">
            <label className="wb-label" htmlFor="step1-anchor-strategy">
              定妆照保真策略
            </label>
            <select
              id="step1-anchor-strategy"
              name="anchorStrategy"
              className="wb-select"
              value={job.anchorStrategy}
              disabled={controlsDisabled}
              onChange={(e) => changeAnchorStrategy(e.target.value as AnchorStrategy)}
            >
              <option value="faithful_bg">保留人物特征，更换背景</option>
              <option value="creative">创意重绘（自由适配场景光影与造型）</option>
              <option value="raw_original">直接使用原图作首帧（跳过生图）</option>
            </select>
          </div>}
        </div>
        )}
      </div>

      {showAudioCard && <div className="wb-card">
        <div className="wb-card-title">
          <span>3. 参考声音上传 &amp; 实时克隆试听</span>
          {refAudio && (
            <span className="wb-row" style={{ gap: 8, alignItems: 'center' }}>
              <span className="wb-badge wb-badge-ok">已上传 · {refAudio.filename}</span>
              {canRemoveRefAudio && (
                <button
                  type="button"
                  className="wb-btn wb-btn-sm"
                  aria-label="移除参考声音"
                  onClick={() => void handleRemoveRefAudio()}
                >
                  移除参考声音
                </button>
              )}
            </span>
          )}
        </div>

        <div className="wb-grid-2">
          <div>
            <input
              id="step1-upload-audio"
              name="refAudioFile"
              ref={audioRef}
              type="file"
              accept={AUDIO_ACCEPT}
              disabled={audioUploadDisabled}
              style={{ display: 'none' }}
              onChange={(e) => {
                void handleUpload('ref_audio', e.target.files?.[0]);
                e.target.value = '';
              }}
            />
            <button
              type="button"
              className={`wb-upload-box${audioUploadDisabled ? ' disabled' : ''}${dragOverRole === 'ref_audio' ? ' wb-upload-dragover' : ''}`}
              disabled={audioUploadDisabled}
              {...uploadDropHandlers('ref_audio', audioUploadDisabled)}
              onClick={() => audioRef.current?.click()}
            >
              <strong>
                {uploading === 'ref_audio'
                  ? `正在上传参考干声 (${uploadProgress}%)...`
                  : cloning
                    ? '克隆试听中，暂不可替换干声'
                    : refAudio
                      ? `参考干声：${refAudio.filename}`
                      : '上传 5–15 秒参考人声 (WAV/MP3/M4A/OGG/FLAC/AAC)'}
              </strong>
              <span className="wb-muted">用于零样本声音克隆试听、克隆旁白配音或视频模型参考音色</span>
            </button>
          </div>

          <div className="wb-field">
            <label className="wb-label" htmlFor="step1-voice-mode">
              声音生效模式
            </label>
            <select
              id="step1-voice-mode"
              name="voiceMode"
              className="wb-select"
              value={job.voiceMode}
              disabled={controlsDisabled || deletingRefAudio}
              onChange={(e) => void commitImmediate({ voiceMode: e.target.value as VoiceMode })}
            >
              <option value="native_host">真人口播模式（视频模型原生音画同步）</option>
              <option value="clone_narration">克隆旁白模式（全程用克隆声音配音）</option>
            </select>
          </div>
        </div>

        {missingCloneAudio && (
          <div className="wb-alert-warn" role="status">
            已选择「克隆旁白模式」，必须先上传 5–15 秒参考人声文件，才可启动拆解与克隆配音。
          </div>
        )}

        {refAudio && job.voiceMode === 'native_host' && (
          <div className="wb-alert-warn wb-alert-dismissible" role="status">
            <span>
              提示：当前为「真人口播模式」，已上传的参考干声仍会作为音频参考发送给视频模型（若网关支持），不会单独混入本地克隆音轨。
            </span>
            <button
              type="button"
              className="wb-btn wb-btn-sm"
              disabled={controlsDisabled || deletingRefAudio}
              onClick={() => void commitImmediate({ voiceMode: 'clone_narration' })}
            >
              切换为克隆旁白模式
            </button>
          </div>
        )}

        {refAudio && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, paddingTop: 4 }}>
            {refAudioSrc && (
              <div className="wb-field">
                <span className="wb-label">已上传参考干声回放</span>
                <audio controls src={refAudioSrc} style={{ width: '100%', height: 36 }} />
              </div>
            )}
            <div className="wb-field">
              <div className="wb-row" style={{ justifyContent: 'space-between' }}>
                <label className="wb-label" htmlFor="step1-ref-audio-text">
                  参考干声对应的原话（可选，填写后走 prompt_audio + prompt_text 还原度更高）
                </label>
                <span
                  className={draft.refAudioText.length > MAX_REF_AUDIO_TEXT_LEN ? 'wb-char-over' : 'wb-muted'}
                  style={{ fontSize: 11, fontFamily: 'var(--font-mono)' }}
                >
                  {draft.refAudioText.length} / {MAX_REF_AUDIO_TEXT_LEN}
                </span>
              </div>
              <input
                id="step1-ref-audio-text"
                name="refAudioText"
                className={`wb-input ${draft.refAudioText.length > MAX_REF_AUDIO_TEXT_LEN ? 'wb-input-err' : ''}`}
                maxLength={MAX_REF_AUDIO_TEXT_LEN}
                value={draft.refAudioText}
                disabled={controlsDisabled || deletingRefAudio}
                onFocus={() => onFieldFocus('refAudioText')}
                onBlur={() => onFieldBlur('refAudioText')}
                onChange={(e) => setTextField('refAudioText', e.target.value)}
                placeholder="留空则直接用 ref_audio 零样本克隆"
              />
            </div>
            <div className="wb-row">
              <input
                id="step1-clone-preview-text"
                name="clonePreviewText"
                className="wb-input"
                aria-label="克隆试听文本"
                style={{ flex: 1 }}
                value={previewText}
                disabled={controlsDisabled || deletingRefAudio}
                onChange={(e) => setPreviewText(e.target.value)}
                placeholder="请输入自定义试听文本（留空无法发起试听）"
              />
              <button
                type="button"
                className="wb-btn wb-btn-primary"
                onClick={() => void handleClonePreview()}
                disabled={
                  cloning ||
                  isLocked ||
                  uploadBusy ||
                  starting ||
                  deletingRefAudio ||
                  switchingMode ||
                  savingRecipe ||
                  recipeUploadBusy ||
                  !previewText.trim()
                }
                title={
                  !previewText.trim()
                    ? '请先输入试听文本'
                    : switchingMode
                      ? '正在切换模式，请稍候'
                      : savingRecipe || recipeUploadBusy
                        ? '正在保存配方或上传素材，请稍候'
                        : undefined
                }
              >
                {cloning ? '克隆中...' : '试听克隆效果（可能计费）'}
              </button>
            </div>
            {!previewText.trim() && (
              <span className="wb-muted">试听文本已清空：为避免误用无关默认文案，请填写后再点击「试听克隆效果」。</span>
            )}
            {effectiveClonedAudioUrl && (
              <div className="wb-field">
                <span className="wb-label">克隆试听结果（未混入成片）</span>
                <audio controls src={effectiveClonedAudioUrl} style={{ width: '100%', height: 36 }} />
              </div>
            )}
          </div>
        )}
      </div>}

      {(() => {
        const summaryLabel = [
          draft.models.videoResolution,
          effectiveVideo ? effectiveVideo : '未指定视频模型',
          customOverrideCount > 0 ? `自定义 ${customOverrideCount} 项` : '沿用全局默认',
        ].join(' · ');
        return (
          <details
            className="wb-card wb-advanced-details"
            open={modelsOpen}
            onToggle={(e) => setModelsOpen(e.currentTarget.open)}
          >
            <summary className="wb-advanced-summary">
              <span className="wb-advanced-title">
                {sourceEdit
                  ? showAudioCard
                    ? '4. 视频模型与分辨率（可选覆盖）'
                    : '3. 视频模型与分辨率（可选覆盖）'
                  : '4. 单任务模型与分辨率（可选覆盖）'}
              </span>
              <span className={`wb-badge ${resolutionMismatch || !effectiveVideo ? 'wb-badge-warn' : 'wb-badge-muted'}`}>
                {summaryLabel}
              </span>
            </summary>
            <div className="wb-grid-2 wb-advanced-body">
              <div className="wb-field">
                <label className="wb-label" htmlFor="step1-model-video">
                  视频生成模型
                </label>
                <ModelPicker
                  id="step1-model-video"
                  value={draft.models.video}
                  primaryOptions={portrait ? portrait.candidates.map(row => row.id) : models.video}
                  primaryLabel={portrait ? '换人候选' : undefined}
                  allOptions={portrait ? [...models.video, ...models.all] : models.all}
                  meta={models.meta}
                  capabilityKind="video"
                  placeholder={
                    config?.defaults.video.trim()
                      ? `沿用默认 (${config.defaults.video.trim()})`
                      : recommendedVideo
                        ? `平台默认 (${recommendedVideo})`
                        : '-- 请选择模型 --'
                  }
                  disabled={controlsDisabled}
                  onFocus={() => onFieldFocus('models.video')}
                  onBlur={() => onFieldBlur('models.video')}
                  onChange={(nextValue) => setModelField('video', nextValue)}
                />
                {!draft.models.video.trim() && !config?.defaults.video.trim() && recommendedVideo && (
                  <span className="wb-muted" style={{ fontSize: 11 }}>
                    未单独指定时，启动后默认使用平台声明的默认视频模型（{recommendedVideo}）。
                  </span>
                )}
              </div>
              <div className="wb-field">
                <label className="wb-label" htmlFor="step1-video-resolution">
                  视频分辨率
                </label>
                <select
                  id="step1-video-resolution"
                  name="videoResolution"
                  className="wb-select"
                  value={draft.models.videoResolution}
                  disabled={controlsDisabled}
                  onChange={(e) =>
                    setVideoResolution(e.target.value as JobRecord['models']['videoResolution'])
                  }
                >
                  <option value="480P">480P（快速低成本）</option>
                  <option value="720P">720P（标准高清）</option>
                  <option value="1080P">1080P（超清）</option>
                </select>
                {(() => {
                  if (!videoTiers || videoTiers.length === 0 || !resolutionMismatch) return null;
                  const suggested = pickSupportedVideoResolution(videoMeta, draft.models.videoResolution);
                  return (
                    <div className="wb-row" style={{ gap: 8, flexWrap: 'wrap' }}>
                      <span className="wb-muted" style={{ fontSize: 11, color: 'var(--warn)' }}>
                        当前视频模型仅声明支持：{videoTiers.join(' / ')}，所选 {draft.models.videoResolution} 可能不被接受。
                      </span>
                      {suggested !== draft.models.videoResolution && (
                        <button
                          type="button"
                          className="wb-btn wb-btn-sm"
                          disabled={controlsDisabled}
                          onClick={() => setVideoResolution(suggested)}
                        >
                          切换为 {suggested}
                        </button>
                      )}
                    </div>
                  );
                })()}
              </div>
              {!sourceEdit && <>
              <div className="wb-field">
                <label className="wb-label" htmlFor="step1-model-llm">
                  剧本改编 LLM / VLM 模型
                </label>
                <ModelPicker
                  id="step1-model-llm"
                  value={draft.models.llm}
                  primaryOptions={models.llm}
                  allOptions={models.all}
                  meta={models.meta}
                  capabilityKind="llm"
                  disabled={controlsDisabled}
                  onFocus={() => onFieldFocus('models.llm')}
                  onBlur={() => onFieldBlur('models.llm')}
                  onChange={(nextValue) => setModelField('llm', nextValue)}
                />
              </div>
              <div className="wb-field">
                <label className="wb-label" htmlFor="step1-model-image">
                  定妆照生图模型
                </label>
                <ModelPicker
                  id="step1-model-image"
                  value={draft.models.image}
                  primaryOptions={models.image}
                  allOptions={models.all}
                  meta={models.meta}
                  capabilityKind="image"
                  disabled={controlsDisabled}
                  onFocus={() => onFieldFocus('models.image')}
                  onBlur={() => onFieldBlur('models.image')}
                  onChange={(nextValue) => setModelField('image', nextValue)}
                />
              </div>
              <div className="wb-field">
                <label className="wb-label" htmlFor="step1-model-tts">
                  声音克隆 / TTS 模型
                </label>
                <ModelPicker
                  id="step1-model-tts"
                  value={draft.models.tts}
                  primaryOptions={models.tts}
                  allOptions={models.all}
                  meta={models.meta}
                  capabilityKind="tts"
                  disabled={controlsDisabled}
                  onFocus={() => onFieldFocus('models.tts')}
                  onBlur={() => onFieldBlur('models.tts')}
                  onChange={(nextValue) => setModelField('tts', nextValue)}
                />
              </div>
              </>}
            </div>
          </details>
        );
      })()}

      {portrait && (
        <div className="wb-card">
          <PortraitModel choice={portrait} disabled={controlsDisabled || savingDraft}
            onApply={(id, size) => {
              setModelField('video', id);
              setVideoResolution(size);
            }} />
        </div>
      )}

      <div className="wb-step-sticky-bar">
        <div className="wb-row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
          {sourceEdit ? (
            <div className="wb-muted" style={{ flex: 1, minWidth: 220 }}>
              <div>步骤②征得同意后，预检会按需向已配置的模型服务上传裁切原片（含原声）、目标图和编辑指令。确认费用后才会启动付费生成。</div>
              <details className="wb-tech-details">
                <summary>技术详情</summary>
                <span>上传目标为右上角配置的 MaaS 服务地址，仅用于预检报价与授权生成。</span>
              </details>
            </div>
          ) : (
            <div className="wb-field" style={{ flex: 1, minWidth: 220 }}>
              <span className="wb-muted">本地拆解不会生成定妆照或视频。下一步可编辑脚本并确认费用。</span>
              {config?.hasApiKey && config.baseUrl && rewriteModel && (
                <label className="wb-row">
                  <input id="step1-use-rewrite" name="useRewrite" type="checkbox" disabled={controlsDisabled} checked={useRewrite}
                    onChange={e => setRewriteApproval(e.target.checked ? rewriteKey : '')} />
                  同意将主题和识别文案交给 {rewriteModel} 改写，按服务商规则计费
                </label>
              )}
            </div>
          )}

          <div className="wb-row" style={{ marginLeft: 'auto', maxWidth: '100%' }}>
            {canPortrait && (
              <div className="wb-field">
                <span className="wb-muted" style={{ maxWidth: 280 }}>
                  {job.editBox ? '沿用已选人物' : '自动定位前景主角，多人难分时请先框选'}。只换脸、发型和眼镜，保留原服装。
                </span>
                <button type="button" className="wb-btn wb-btn-primary"
                  disabled={analyzeBlocked || savingDraft || portrait?.current.status === 'blocked'}
                  title={
                    !refVideo
                      ? '请先上传原视频'
                      : editError ? editError
                      : portrait?.current.status === 'blocked'
                        ? portrait.current.reason
                        : uploadBusy
                          ? '请等待素材上传完成后再启动'
                          : savingDraft
                            ? '正在保存草稿，请稍候'
                            : preflightErrors[0] || undefined
                  }
                  onClick={() => void handleStartAnalyze(true)}>
                  {starting ? '准备中…' : '一键换人 · 先核对人物'}
                </button>
              </div>
            )}
            <button
              type="button"
              className={canPortrait ? 'wb-btn' : 'wb-btn wb-btn-primary'}
              disabled={analyzeBlocked}
              title={
                !refVideo
                  ? '请先上传参考视频'
                  : editError ? editError
                  : uploadBusy
                    ? '请等待素材上传完成后再启动'
                    : cloning
                      ? '请等待声音克隆试听完成后再启动'
                      : missingCloneAudio
                        ? '克隆旁白模式需要先上传参考人声文件'
                        : exceedsMaxClip
                          ? `成片时长上限为 ${maxTotalSec}s，请缩短区间`
                          : undefined
              }
              onClick={() => void handleStartAnalyze()}
            >
              {starting ? '启动中...' : sourceEdit ? '分析原视频' : useRewrite ? '拆解并调用模型改写' : '开始本地拆解'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
