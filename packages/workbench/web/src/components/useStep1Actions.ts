import { useEffect, useRef, useState } from 'react';
import {
  type AnchorStrategy,
  type EditBox,
  type EditTarget,
  type GroupedModels,
  type JobRecord,
  selectionContext,
  type WorkbenchPublicConfig,
} from '../../../shared/types.ts';
import {
  defaultVideoModel,
  pickSupportedVideoResolution,
} from '../../../shared/portrait-model.ts';
import { api } from '../api.ts';
import {
  EDIT_RESET_WARNING,
  getAnchorStrategyBoundaryConfirmMessage,
  getReanalyzeWarning,
  getTrimInvalidationWarning,
  hasJobAnchorAsset,
  hasJobDeliverables,
  type JobDraftState,
  type useJobDraft,
} from '../hooks/useJobDraft.ts';
import type { useConfirmDialog } from './ConfirmDialog.tsx';
import type { Direction } from './DirectorStart.tsx';
import { DEFAULT_PREVIEW_TEXT, hasNonSinglePortraitRecipe } from './step1-helpers.ts';

type JobDraftResult = ReturnType<typeof useJobDraft>;
type ConfirmDialogFn = ReturnType<typeof useConfirmDialog>;

export interface UseStep1ActionsOptions {
  job: JobRecord;
  config: WorkbenchPublicConfig | null;
  models: GroupedModels;
  refAudioId: string | null;
  serverClonedAudioUrl: string | undefined;
  sourceEdit: boolean;
  simple: boolean;
  setSimple: (next: boolean) => void;
  isLocked: boolean;
  uploadBusy: boolean;
  isDirty: boolean;
  trimDirty: boolean;
  savingDraft: boolean;
  hasExistingPlanOrResult: boolean;
  draft: JobDraftState;
  mountedRef: React.RefObject<boolean>;
  jobRef: React.RefObject<JobRecord>;
  jobIdRef: React.RefObject<string>;
  refAudioIdRef: React.RefObject<string | null>;
  isLockedRef: React.RefObject<boolean>;
  trimDirtyRef: React.RefObject<boolean>;
  previewSeqRef: React.RefObject<number>;
  cloningRef: React.RefObject<boolean>;
  startingRef: React.RefObject<boolean>;
  switchingModeRef: React.RefObject<boolean>;
  confirmingAnalyzeRef: React.RefObject<boolean>;
  editErrorRef: React.RefObject<string | null>;
  onErrorRef: React.RefObject<(msg: string) => void>;
  isActionBusyRef: () => boolean;
  clearPendingUpload: () => void;
  flushDraft: JobDraftResult['flushDraft'];
  commitImmediate: JobDraftResult['commitImmediate'];
  resetTrimFromJob: JobDraftResult['resetTrimFromJob'];
  resetTrimFromCurrentJob: JobDraftResult['resetTrimFromCurrentJob'];
  onJobUpdatedSync: (job: JobRecord) => void;
  onError: (msg: string) => void;
  confirmDialog: ConfirmDialogFn;
}

export function useStep1Actions({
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
  onJobUpdatedSync,
  onError,
  confirmDialog,
}: UseStep1ActionsOptions) {
  const analyzeSeqRef = useRef(0);
  const modeSeqRef = useRef(0);
  const strategySelectSeqRef = useRef(0);

  const [cloning, setCloning] = useState(false);
  const [starting, setStarting] = useState(false);
  const [switchingMode, setSwitchingMode] = useState(false);
  const [rewriteApproval, setRewriteApproval] = useState('');
  const [previewText, setPreviewText] = useState(DEFAULT_PREVIEW_TEXT);
  const [previewResultUrl, setPreviewResultUrl] = useState<string | null>(null);

  useEffect(() => {
    previewSeqRef.current += 1;
    cloningRef.current = false;
    setCloning(false);
    setPreviewResultUrl(null);
  }, [job.id, refAudioId, previewSeqRef, cloningRef]);

  useEffect(() => {
    analyzeSeqRef.current += 1;
    modeSeqRef.current += 1;
    strategySelectSeqRef.current += 1;
    confirmingAnalyzeRef.current = false;
    startingRef.current = false;
    switchingModeRef.current = false;
    clearPendingUpload();
    setStarting(false);
    setSwitchingMode(false);
  }, [job.id, confirmingAnalyzeRef, startingRef, switchingModeRef, clearPendingUpload]);

  useEffect(() => {
    setPreviewResultUrl(null);
  }, [serverClonedAudioUrl]);

  const effectiveClonedAudioUrl = previewResultUrl ?? serverClonedAudioUrl ?? null;
  const controlsDisabled = isLocked || uploadBusy || cloning || starting || switchingMode;

  const handleConfirmApplyTrim = async () => {
    if (controlsDisabled || isActionBusyRef()) return;
    const jobIdAtStart = jobRef.current.id;
    const warning = getTrimInvalidationWarning(
      jobRef.current,
      draft.trimStartSec,
      draft.trimEndSec,
    );
    if (warning) {
      const ok = await confirmDialog({
        title: '确认修改裁切区间？',
        message: warning,
        confirmLabel: '确认应用',
        cancelLabel: '取消',
        danger: true,
      });
      if (
        !ok ||
        !mountedRef.current ||
        jobIdRef.current !== jobIdAtStart ||
        isLockedRef.current ||
        isActionBusyRef()
      ) {
        return;
      }
    }
    await flushDraft(0, { includeTrim: true });
  };

  const handleClonePreview = async () => {
    if (isLocked || isActionBusyRef() || !refAudioId) return;
    const trimmedPreview = previewText.trim();
    if (!trimmedPreview) {
      onError('请输入自定义试听文本后再发起克隆试听。');
      return;
    }
    const seq = ++previewSeqRef.current;
    const audioIdAtStart = refAudioId;
    const jobIdAtStart = job.id;
    cloningRef.current = true;
    setCloning(true);
    onError('');
    try {
      const flushed = await flushDraft(0, { includeTrim: !hasExistingPlanOrResult });
      if (
        !mountedRef.current ||
        seq !== previewSeqRef.current ||
        refAudioIdRef.current !== audioIdAtStart ||
        jobIdRef.current !== jobIdAtStart
      ) {
        return;
      }
      if (!flushed) return;
      const res = await api.previewVoiceClone(jobIdAtStart, {
        previewText: trimmedPreview,
        refAudioText: draft.refAudioText,
        ttsModel: draft.models.tts,
      });
      if (
        !mountedRef.current ||
        seq !== previewSeqRef.current ||
        refAudioIdRef.current !== audioIdAtStart ||
        jobIdRef.current !== jobIdAtStart
      ) {
        return;
      }
      setPreviewResultUrl(res.url);
    } catch (e) {
      if (
        mountedRef.current &&
        seq === previewSeqRef.current &&
        refAudioIdRef.current === audioIdAtStart &&
        jobIdRef.current === jobIdAtStart
      ) {
        onErrorRef.current(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (seq === previewSeqRef.current) {
        cloningRef.current = false;
      }
      if (mountedRef.current && seq === previewSeqRef.current) {
        setCloning(false);
      }
    }
  };

  const switchEditMode = async (
    enable: boolean,
    extra?: { editTarget?: EditTarget; preserveTrim?: boolean; recipe?: null },
  ): Promise<boolean> => {
    if (controlsDisabled || isActionBusyRef()) return false;
    const current = jobRef.current;
    const jobIdAtStart = current.id;
    const anchorWarning = hasJobAnchorAsset(current) ? '现有定妆照也会永久删除。' : '';
    const hasPlanOrResult = Boolean(current.plan || hasJobDeliverables(current));
    if (hasPlanOrResult || anchorWarning) {
      const ok = await confirmDialog({
        title: '切换编辑模式？',
        message: '切换原视频编辑模式' + EDIT_RESET_WARNING + anchorWarning + '确定继续吗？',
        confirmLabel: '确认切换',
        cancelLabel: '取消',
        danger: true,
      });
      if (
        !ok ||
        !mountedRef.current ||
        jobIdRef.current !== jobIdAtStart ||
        isLockedRef.current ||
        isActionBusyRef()
      ) {
        return false;
      }
    }
    const modeSeq = ++modeSeqRef.current;
    switchingModeRef.current = true;
    setSwitchingMode(true);
    try {
      const updated = await commitImmediate(
        enable
          ? {
              anchorStrategy: 'source_edit',
              voiceMode: 'native_host',
              ...(extra?.editTarget ? { editTarget: extra.editTarget } : {}),
              ...(extra?.recipe !== undefined ? { recipe: extra.recipe } : {}),
            }
          : {
              anchorStrategy: 'faithful_bg',
              ...(extra?.recipe !== undefined ? { recipe: extra.recipe } : {}),
            },
      );
      if (updated && hasPlanOrResult && !extra?.preserveTrim) {
        resetTrimFromJob(updated);
      }
      return Boolean(updated);
    } finally {
      if (modeSeqRef.current === modeSeq) {
        switchingModeRef.current = false;
      }
      if (mountedRef.current && modeSeqRef.current === modeSeq) setSwitchingMode(false);
    }
  };

  const selectEntryMode = async (mode: 'remake' | 'portrait') => {
    if (controlsDisabled || isActionBusyRef() || savingDraft) return;
    if (mode === 'remake') {
      if (jobRef.current.anchorStrategy === 'source_edit' || jobRef.current.recipe) {
        const ok = await switchEditMode(false, jobRef.current.recipe ? { recipe: null } : undefined);
        if (ok) setSimple(false);
        return;
      }
      setSimple(false);
      return;
    }
    if (simple) return;
    const current = jobRef.current;
    const alreadyPortrait =
      current.anchorStrategy === 'source_edit' &&
      current.editTarget === 'person' &&
      !hasNonSinglePortraitRecipe(current);
    if (alreadyPortrait) {
      const jobIdAtStart = current.id;
      if (trimDirty && hasExistingPlanOrResult) {
        const warning = getTrimInvalidationWarning(current, draft.trimStartSec, draft.trimEndSec);
        if (warning) {
          const ok = await confirmDialog({
            title: '确认修改裁切区间？',
            message: warning,
            confirmLabel: '确认修改',
            cancelLabel: '恢复原区间',
            danger: true,
          });
          if (
            !mountedRef.current ||
            jobIdRef.current !== jobIdAtStart ||
            isLockedRef.current ||
            isActionBusyRef()
          ) {
            return;
          }
          if (!ok) {
            resetTrimFromCurrentJob();
            return;
          }
        }
      }
      if (isDirty || trimDirty) {
        const flushed = await flushDraft(0, { includeTrim: true });
        if (!flushed || !mountedRef.current) return;
      }
      setSimple(true);
      return;
    }
    if (isDirty || (!hasExistingPlanOrResult && trimDirty)) {
      const flushed = await flushDraft(0, { includeTrim: !hasExistingPlanOrResult });
      if (!flushed || !mountedRef.current) return;
    }
    const ok = await switchEditMode(true, {
      editTarget: 'person',
      preserveTrim: true,
      ...(current.recipe ? { recipe: null } : {}),
    });
    if (!ok || !mountedRef.current) return;
    if (trimDirtyRef.current) {
      const flushedTrim = await flushDraft(0, { includeTrim: true });
      if (!flushedTrim || !mountedRef.current) return;
    }
    setSimple(true);
  };

  const changeTarget = async (editTarget: EditTarget) => {
    if (
      controlsDisabled ||
      isActionBusyRef() ||
      editTarget === (jobRef.current.editTarget ?? 'auto')
    ) {
      return;
    }
    const current = jobRef.current;
    const jobIdAtStart = current.id;
    const hasPlanOrResult = Boolean(current.plan || hasJobDeliverables(current));
    if (hasPlanOrResult) {
      const ok = await confirmDialog({
        title: '更改替换对象？',
        message: '更改替换对象' + EDIT_RESET_WARNING + '确定继续吗？',
        confirmLabel: '确认更改',
        cancelLabel: '取消',
        danger: true,
      });
      if (
        !ok ||
        !mountedRef.current ||
        jobIdRef.current !== jobIdAtStart ||
        isLockedRef.current ||
        isActionBusyRef()
      ) {
        return;
      }
    }
    const modeSeq = ++modeSeqRef.current;
    switchingModeRef.current = true;
    setSwitchingMode(true);
    try {
      const updated = await commitImmediate({ editTarget });
      if (updated && hasPlanOrResult) {
        resetTrimFromJob(updated);
      }
    } finally {
      if (modeSeqRef.current === modeSeq) {
        switchingModeRef.current = false;
      }
      if (mountedRef.current && modeSeqRef.current === modeSeq) setSwitchingMode(false);
    }
  };

  const changeBox = async (editBox: EditBox | null) => {
    if (controlsDisabled || isActionBusyRef() || savingDraft || trimDirty) return;
    const current = jobRef.current;
    const jobIdAtStart = current.id;
    const expectedContext = selectionContext(current);
    if (current.plan || hasJobDeliverables(current)) {
      const ok = await confirmDialog({
        title: editBox ? '保存框选？' : '清除框选？',
        message: (editBox ? '保存框选' : '清除框选') + EDIT_RESET_WARNING + '确定继续吗？',
        confirmLabel: editBox ? '保存框选' : '清除框选',
        cancelLabel: '取消',
        danger: true,
      });
      if (
        !ok ||
        !mountedRef.current ||
        jobIdRef.current !== jobIdAtStart ||
        isLockedRef.current ||
        isActionBusyRef()
      ) {
        return;
      }
      if (selectionContext(jobRef.current) !== expectedContext) {
        onErrorRef.current('选段或编辑状态已变更，请重新框选后再保存。');
        return false;
      }
    }
    const modeSeq = ++modeSeqRef.current;
    switchingModeRef.current = true;
    setSwitchingMode(true);
    try {
      return Boolean(await commitImmediate({ editBox, selectionContext: expectedContext }));
    } finally {
      if (modeSeqRef.current === modeSeq) {
        switchingModeRef.current = false;
      }
      if (mountedRef.current && modeSeqRef.current === modeSeq) setSwitchingMode(false);
    }
  };

  const changeAnchorStrategy = (nextStrategy: AnchorStrategy) => {
    const jobIdAtStart = jobRef.current.id;
    const seq = ++strategySelectSeqRef.current;
    const warning = getAnchorStrategyBoundaryConfirmMessage(
      jobRef.current.anchorStrategy,
      nextStrategy,
      jobRef.current,
    );
    void (async () => {
      if (warning) {
        const ok = await confirmDialog({
          title: '切换定妆照保真策略？',
          message: warning,
          confirmLabel: '确认切换',
          cancelLabel: '取消',
          danger: true,
        });
        if (
          !ok ||
          seq !== strategySelectSeqRef.current ||
          !mountedRef.current ||
          jobIdRef.current !== jobIdAtStart ||
          isLockedRef.current ||
          isActionBusyRef() ||
          jobRef.current.anchorStrategy === 'source_edit'
        ) {
          return;
        }
      } else if (
        seq !== strategySelectSeqRef.current ||
        !mountedRef.current ||
        jobIdRef.current !== jobIdAtStart ||
        isLockedRef.current ||
        isActionBusyRef() ||
        jobRef.current.anchorStrategy === 'source_edit'
      ) {
        return;
      }
      await commitImmediate({ anchorStrategy: nextStrategy });
    })();
  };

  const rewriteModel = draft.models.llm.trim() || config?.defaults.llm || '';
  const rewriteKey = JSON.stringify([job.id, config?.baseUrl, rewriteModel]);
  const useRewrite =
    !sourceEdit &&
    !!config?.hasApiKey &&
    !!config.baseUrl &&
    !!rewriteModel &&
    rewriteApproval === rewriteKey;

  const handleStartAnalyze = async (portraitEdit = false, direction?: Direction) => {
    if (controlsDisabled || isActionBusyRef() || confirmingAnalyzeRef.current || editErrorRef.current) {
      return;
    }
    const current = jobRef.current;
    const jobIdAtStart = current.id;
    if (
      direction?.vision &&
      (trimDirtyRef.current ||
        direction.vision.start !== current.trimStartSec ||
        direction.vision.end !== current.trimEndSec)
    ) {
      onError('选段已变化，请先确认新选段并重新勾选付费视觉分析后再启动。');
      return;
    }
    const hasPlanOrResult = Boolean(current.plan || hasJobDeliverables(current));
    const trimWarning = trimDirtyRef.current
      ? getTrimInvalidationWarning(current, draft.trimStartSec, draft.trimEndSec)
      : null;
    const changingTarget = portraitEdit && current.editTarget !== 'person' && hasPlanOrResult;
    const warning = changingTarget
      ? '一键换人会更改替换对象，' + EDIT_RESET_WARNING + '确定继续吗？'
      : trimWarning ?? getReanalyzeWarning(current);
    const analyzeSeq = ++analyzeSeqRef.current;
    if (warning) {
      confirmingAnalyzeRef.current = true;
      let ok = false;
      try {
        ok = await confirmDialog({
          title: '确认重新分析？',
          message: warning,
          confirmLabel: '确认继续',
          cancelLabel: '取消',
          danger: true,
        });
      } finally {
        if (analyzeSeqRef.current === analyzeSeq) {
          confirmingAnalyzeRef.current = false;
        }
      }
      if (
        !ok ||
        analyzeSeqRef.current !== analyzeSeq ||
        !mountedRef.current ||
        jobIdRef.current !== jobIdAtStart ||
        isLockedRef.current ||
        isActionBusyRef()
      ) {
        return;
      }
      if (
        direction?.vision &&
        (trimDirtyRef.current ||
          direction.vision.start !== jobRef.current.trimStartSec ||
          direction.vision.end !== jobRef.current.trimEndSec)
      ) {
        onErrorRef.current('选段已变化，请先确认新选段并重新勾选付费视觉分析后再启动。');
        return;
      }
    }
    startingRef.current = true;
    setStarting(true);
    onError('');
    try {
      const flushed = await flushDraft(0, { includeTrim: true });
      if (!mountedRef.current || jobIdRef.current !== jobIdAtStart) return;
      if (!flushed) return;
      const latestJob = jobRef.current;
      if (direction) {
        const saved = await commitImmediate({
          anchorStrategy: 'source_edit',
          voiceMode: 'native_host',
          selectionContext: selectionContext(latestJob),
          editTarget: 'person',
          ...(direction.video && { models: direction.video }),
        });
        if (!saved || !mountedRef.current || jobIdRef.current !== jobIdAtStart) return;
        if (
          direction.vision &&
          (direction.vision.start !== saved.trimStartSec ||
            direction.vision.end !== saved.trimEndSec)
        ) {
          onError('选段已变化，请重新确认付费视觉分析后再启动。');
          return;
        }
        const result = await api.startAnalyze(jobIdAtStart, undefined, true, {
          context: selectionContext(saved),
          confirmVision: direction.vision && { ...direction.vision, updatedAt: saved.updatedAt },
        });
        if (mountedRef.current && jobIdRef.current === jobIdAtStart) {
          onJobUpdatedSync(result.job);
        }
        return;
      }
      const recommendedVideo = defaultVideoModel(models);
      const needsDefaultVideo =
        !draft.models.video.trim() && !config?.defaults.video.trim() && Boolean(recommendedVideo);
      if (needsDefaultVideo || (portraitEdit && latestJob.editTarget !== 'person')) {
        const nextRes = recommendedVideo
          ? pickSupportedVideoResolution(
              models.meta?.[recommendedVideo],
              draft.models.videoResolution,
            )
          : draft.models.videoResolution;
        const updated = await commitImmediate({
          ...(portraitEdit && latestJob.editTarget !== 'person'
            ? { editTarget: 'person' as const }
            : {}),
          ...(needsDefaultVideo && recommendedVideo
            ? {
                models: {
                  video: recommendedVideo,
                  ...(nextRes !== draft.models.videoResolution ? { videoResolution: nextRes } : {}),
                },
              }
            : {}),
        });
        if (!updated || !mountedRef.current || jobIdRef.current !== jobIdAtStart) return;
      }
      const res = await api.startAnalyze(
        jobIdAtStart,
        useRewrite ? rewriteModel : undefined,
        portraitEdit || undefined,
      );
      setRewriteApproval('');
      if (!mountedRef.current || jobIdRef.current !== jobIdAtStart) return;
      if (res.job) onJobUpdatedSync(res.job);
    } catch (e) {
      if (mountedRef.current && jobIdRef.current === jobIdAtStart) {
        onErrorRef.current(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (analyzeSeqRef.current === analyzeSeq) {
        startingRef.current = false;
      }
      if (
        mountedRef.current &&
        jobIdRef.current === jobIdAtStart &&
        analyzeSeqRef.current === analyzeSeq
      ) {
        setStarting(false);
      }
    }
  };

  return {
    cloning,
    starting,
    switchingMode,
    controlsDisabled,
    rewriteApproval,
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
  };
}
