import { useCallback, useEffect, useRef, type Dispatch, type RefObject, type SetStateAction } from 'react';
import {
  productionQuoteKey,
  selectionContext,
  type AnchorStrategy,
  type GroupedModels,
  type JobModels,
  type JobRecord,
  type PlannedShot,
  type VoiceMode,
  type WorkbenchPublicConfig,
} from '../../../shared/types.ts';
import { hasStructuralRecipeChange, isSourceDub, requiresNarration, type ReplicationRecipe } from '../../../shared/recipe.ts';
import { pickSupportedVideoResolution } from '../../../shared/portrait-model.ts';
import {
  api,
  formatEstimatePrice,
  type PlanWithMeta,
  type TicketedEdit,
} from '../api.ts';
import { getAnchorStrategyBoundaryConfirmMessage } from '../hooks/useJobDraft.ts';
import { isActiveClip } from './ClipReview.tsx';
import type { useConfirmDialog } from './ConfirmDialog.tsx';
import { getPlanFingerprint, MAX_ANCHOR_PROMPT_LEN } from './step2-validation.ts';

type ConfirmDialogFn = ReturnType<typeof useConfirmDialog>;

export interface UseStep2ActionsOptions {
  job: JobRecord;
  config: WorkbenchPublicConfig | null;
  sourceEdit: boolean;
  editQuote: string | null;
  isLocked: boolean;
  saving: boolean;
  regenLoading: boolean;
  producing: boolean;
  hasPersonImage: boolean;
  voiceMode: VoiceMode;
  anchorStrategy: AnchorStrategy;
  imageModel: string;
  redoSelection: string[];
  confirmBlocked: boolean;
  needsCostConfirmModal: boolean;
  requiresStudioOverwriteConfirm: boolean;
  onJobUpdated: (job: JobRecord) => void;
  onError: (msg: string) => void;
  registerBeforeLeave?: (fn: (() => Promise<boolean | 'busy'>) | null) => void;
  registerDiscardChanges?: (fn: (() => void) | null) => void;
  confirmDialog: ConfirmDialogFn;
  syncMetaDirty: () => void;
  setPlan: Dispatch<SetStateAction<PlanWithMeta | null>>;
  setIsDirty: Dispatch<SetStateAction<boolean>>;
  setMetaDirty: Dispatch<SetStateAction<boolean>>;
  setVoiceModeDirty: Dispatch<SetStateAction<boolean>>;
  setVoiceMode: Dispatch<SetStateAction<VoiceMode>>;
  setAnchorStrategy: Dispatch<SetStateAction<AnchorStrategy>>;
  setImageModel: Dispatch<SetStateAction<string>>;
  setVideoModel: Dispatch<SetStateAction<string>>;
  setVideoResolution: Dispatch<SetStateAction<JobModels['videoResolution']>>;
  setRewriteWarningAcked: Dispatch<SetStateAction<boolean>>;
  setSaving: Dispatch<SetStateAction<boolean>>;
  setSavingCaptions: Dispatch<SetStateAction<boolean>>;
  setRegenLoading: Dispatch<SetStateAction<boolean>>;
  setProducing: Dispatch<SetStateAction<boolean>>;
  setShowCostConfirm: Dispatch<SetStateAction<boolean>>;
  setGapsAccepted: Dispatch<SetStateAction<boolean>>;
  setRedoSelection: Dispatch<SetStateAction<string[]>>;
  setSecondaryTimeDrafts: Dispatch<SetStateAction<Record<string, string>>>;
  lastServerFpRef: RefObject<string>;
  anchorStrategyDirtyRef: RefObject<boolean>;
  confirmedAnchorStrategyCrossRef: RefObject<AnchorStrategy | null>;
  imageModelDirtyRef: RefObject<boolean>;
  videoModelDirtyRef: RefObject<boolean>;
  videoResolutionDirtyRef: RefObject<boolean>;
  voiceModeDirtyRef: RefObject<boolean>;
  lastSavedVoiceModeRef: RefObject<VoiceMode>;
  pendingSaveCountRef: RefObject<number>;
  pendingVoiceModeSavesRef: RefObject<number>;
  inFlightRef: RefObject<Promise<boolean>>;
  planRef: RefObject<PlanWithMeta | null>;
  isDirtyRef: RefObject<boolean>;
  voiceModeRef: RefObject<VoiceMode>;
  anchorStrategyRef: RefObject<AnchorStrategy>;
  imageModelRef: RefObject<string>;
  videoModelRef: RefObject<string>;
  videoResolutionRef: RefObject<JobModels['videoResolution']>;
  recommendedVideoRef: RefObject<string>;
  modelsMetaRef: RefObject<GroupedModels['meta']>;
  isLockedRef: RefObject<boolean>;
  regenLoadingRef: RefObject<boolean>;
  regenConfirmingRef: RefObject<boolean>;
  regenConfirmSeqRef: RefObject<number>;
  strategySelectSeqRef: RefObject<number>;
  producingRef: RefObject<boolean>;
  jobRef: RefObject<JobRecord>;
  jobIdRef: RefObject<string>;
  mountedRef: RefObject<boolean>;
  onJobUpdatedRef: RefObject<(job: JobRecord) => void>;
  onErrorRef: RefObject<(msg: string) => void>;
}

export function useStep2Actions(opts: UseStep2ActionsOptions) {
  const {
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
  } = opts;

  const savePlanInternal = useCallback(
    async (
      overrideVoiceMode?: VoiceMode,
      pass = 0,
      saveOpts?: { allowDuringProduce?: boolean; confirmedQuote?: string | null },
    ): Promise<boolean> => {
      const outerJobIdAtStart = jobIdRef.current;
      const next = inFlightRef.current
        .catch(() => true)
        .then(async (): Promise<boolean> => {
          const currentPlan = planRef.current;
          const jobIdAtStart = jobIdRef.current;
          if (!mountedRef.current || !currentPlan || isLockedRef.current) return true;
          if (regenLoadingRef.current || (!saveOpts?.allowDuringProduce && producingRef.current)) {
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
            Boolean(saveOpts?.allowDuringProduce) &&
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
                return saveOpts?.allowDuringProduce ? false : true;
              }
              if (regenLoadingRef.current || (!saveOpts?.allowDuringProduce && producingRef.current)) {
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
            if (saveOpts?.allowDuringProduce) {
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
            if (saveOpts?.allowDuringProduce && res.job?.result?.anchorPromptStale) {
              onErrorRef.current('定妆策略、生图模型或定妆提示词已变更，请先点击「重新生成定妆照」后再提交生成。');
              return false;
            }
            if (saveOpts?.confirmedQuote !== undefined && res.job && saveOpts.confirmedQuote !== productionQuoteKey(res.job, config)) {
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
        return savePlanInternal(undefined, pass + 1, saveOpts);
      }
      if (overrideVoiceMode === undefined) {
        if (!saveOpts?.allowDuringProduce && (!mountedRef.current || jobIdRef.current !== outerJobIdAtStart)) {
          return true;
        }
        return ok && (isLockedRef.current || !stillDirty);
      }
      return ok;
    },
    [
      config,
      syncMetaDirty,
      confirmDialog,
      anchorStrategyDirtyRef,
      anchorStrategyRef,
      confirmedAnchorStrategyCrossRef,
      imageModelDirtyRef,
      imageModelRef,
      inFlightRef,
      isDirtyRef,
      isLockedRef,
      jobIdRef,
      jobRef,
      lastSavedVoiceModeRef,
      lastServerFpRef,
      modelsMetaRef,
      mountedRef,
      onErrorRef,
      onJobUpdatedRef,
      pendingSaveCountRef,
      pendingVoiceModeSavesRef,
      planRef,
      producingRef,
      recommendedVideoRef,
      regenLoadingRef,
      setAnchorStrategy,
      setIsDirty,
      setPlan,
      setSaving,
      setVideoModel,
      setVideoResolution,
      setVoiceModeDirty,
      videoModelDirtyRef,
      videoModelRef,
      videoResolutionDirtyRef,
      videoResolutionRef,
      voiceModeDirtyRef,
      voiceModeRef,
    ],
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
  }, [
    registerBeforeLeave,
    savePlanInternal,
    anchorStrategyDirtyRef,
    imageModelDirtyRef,
    inFlightRef,
    isDirtyRef,
    isLockedRef,
    onErrorRef,
    pendingSaveCountRef,
    planRef,
    producingRef,
    regenLoadingRef,
    videoModelDirtyRef,
    videoResolutionDirtyRef,
    voiceModeDirtyRef,
  ]);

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
  }, [
    registerDiscardChanges,
    anchorStrategyDirtyRef,
    anchorStrategyRef,
    confirmedAnchorStrategyCrossRef,
    imageModelDirtyRef,
    imageModelRef,
    isDirtyRef,
    jobRef,
    lastSavedVoiceModeRef,
    lastServerFpRef,
    planRef,
    setAnchorStrategy,
    setImageModel,
    setIsDirty,
    setMetaDirty,
    setPlan,
    setRedoSelection,
    setRewriteWarningAcked,
    setSecondaryTimeDrafts,
    setShowCostConfirm,
    setVideoModel,
    setVideoResolution,
    setVoiceMode,
    setVoiceModeDirty,
    videoModelDirtyRef,
    videoModelRef,
    videoResolutionDirtyRef,
    videoResolutionRef,
    voiceModeDirtyRef,
    voiceModeRef,
  ]);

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
    const imageModelAtStart = imageModel;
    const submittedImageModel = imageModelAtStart.trim() || config?.defaults.image || '';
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
      if (imageModelRef.current === imageModelAtStart) {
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
    if (requiresStudioOverwriteConfirm) {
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

  const handleImageModelChange = (nextValue: string) => {
    if (isLockedRef.current || producingRef.current) return;
    imageModelDirtyRef.current = true;
    imageModelRef.current = nextValue;
    setImageModel(nextValue);
    syncMetaDirty();
  };

  const handleAnchorStrategyChange = (nextStrategy: AnchorStrategy) => {
    if (isLockedRef.current || producingRef.current) return;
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
  };

  const captionSaveCountRef = useRef(0);

  const handleCaptionEraseChange = (next: ReplicationRecipe) => {
    if (!mountedRef.current || isLockedRef.current || producingRef.current) return;
    const jobIdAtStart = jobRef.current.id;
    const context = selectionContext(jobRef.current);
    captionSaveCountRef.current += 1;
    pendingSaveCountRef.current += 1;
    setSavingCaptions(true);
    setSaving(true);
    const run = inFlightRef.current
      .catch(() => false)
      .then(async () => {
        try {
          if (!mountedRef.current || jobIdRef.current !== jobIdAtStart || isLockedRef.current || producingRef.current) {
            return false;
          }
          const current = jobRef.current;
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
            if (
              !ok ||
              !mountedRef.current ||
              jobIdRef.current !== jobIdAtStart ||
              isLockedRef.current ||
              producingRef.current
            ) {
              return false;
            }
          }
          const latest = jobRef.current;
          if (
            !mountedRef.current ||
            latest.id !== jobIdAtStart ||
            isLockedRef.current ||
            producingRef.current
          ) {
            return false;
          }
          if (isDirtyRef.current || context !== selectionContext(latest)) {
            onErrorRef.current('任务已更新，请核对字幕设置后重试。');
            return false;
          }
          const { job: updated } = await api.updateJob(jobIdAtStart, {
            recipe: next,
            anchorStrategy: latest.anchorStrategy,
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
          captionSaveCountRef.current = Math.max(0, captionSaveCountRef.current - 1);
          pendingSaveCountRef.current = Math.max(0, pendingSaveCountRef.current - 1);
          if (mountedRef.current) {
            setSavingCaptions(captionSaveCountRef.current > 0);
            if (pendingSaveCountRef.current === 0) {
              setSaving(false);
            }
          }
        }
      });
    inFlightRef.current = run;
  };

  const handleShotStrategyBusyChange = (busy: boolean) => {
    if (busy) {
      pendingSaveCountRef.current += 1;
      setSaving(true);
    } else {
      pendingSaveCountRef.current = Math.max(0, pendingSaveCountRef.current - 1);
      if (mountedRef.current && pendingSaveCountRef.current === 0) {
        setSaving(false);
      }
    }
  };

  return {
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
  };
}
