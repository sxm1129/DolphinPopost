import { useCallback, useEffect, useRef, useState } from 'react';
import { isPersonLayerKind } from '../../../shared/recipe.ts';
import {
  type AnchorStrategy,
  type EditBox,
  EDIT_LABEL,
  selectionContext,
  EDIT_RULE,
  EDIT_TARGETS,
  type EditTarget,
  type GroupedModels,
  type JobRecord,
  MAX_REF_AUDIO_TEXT_LEN,
  MAX_TITLE_LEN,
  MAX_TOPIC_LEN,
  type VoiceMode,
  type WorkbenchPublicConfig,
} from '../../../shared/types.ts';
import { defaultVideoModel, pickSupportedVideoResolution, resolveVideoModel } from '../../../shared/portrait-model.ts';
import { api, isAbortError, type PlanWithMeta, withCacheBuster } from '../api.ts';
import { useConfirmDialog } from './ConfirmDialog.tsx';
import {
  computeUploadPreflight,
  EDIT_RESET_WARNING,
  getAnchorStrategyBoundaryConfirmMessage,
  getReanalyzeWarning,
  getTrimInvalidationWarning,
  hasJobAnchorAsset,
  hasJobDeliverables,
  useJobDraft,
} from '../hooks/useJobDraft.ts';
import { PortraitModel, portraitChoice } from './PortraitModel.tsx';
import { DirectorStart, type Direction } from './DirectorStart.tsx';
import { ModelPicker } from './SettingsDrawer.tsx';
import { EditSelection } from './EditSelection.tsx';
import { ScenarioLauncher } from './ScenarioLauncher.tsx';
import { ReplacementSlotChecklist } from './ReplacementSlotChecklist.tsx';
import { MultiTargetSelection } from './MultiTargetSelection.tsx';
import { AudioMixCard } from './AudioMixCard.tsx';
import { CaptionEraseControl } from './CaptionEraseControl.tsx';
import { useRecipeActions } from '../hooks/useRecipeActions.ts';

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

const VIDEO_ACCEPT =
  '.mp4,.mov,.webm,.mkv,.m4v,video/mp4,video/quicktime,video/webm,video/x-matroska,video/x-m4v';
const AUDIO_ACCEPT =
  '.wav,.mp3,.m4a,.ogg,.flac,.aac,audio/wav,audio/mpeg,audio/mp4,audio/ogg,audio/flac,audio/aac';
const DEFAULT_PREVIEW_TEXT = '你好，这是一段声音克隆效果试听文本，用于确认音色和语速是否自然。';

export function getAssetReplaceConfirmMessage(
  job: JobRecord,
  role: 'ref_video' | 'person_image' | 'ref_audio',
): string | null {
  const refVideo = job.assets?.find((a) => a.role === 'ref_video');
  const personImage = job.assets?.find((a) => a.role === 'person_image');
  const refAudio = job.assets?.find((a) => a.role === 'ref_audio');
  const hasAnchor = Boolean(job.assets?.some((a) => a.role === 'anchor_image'));
  const hasVoiceTrack = Boolean(job.assets?.some((a) => a.role === 'voice_track'));
  const hasDeliverables = hasJobDeliverables(job);
  const hasExistingPlanOrResult = Boolean(
    job.plan || job.status === 'completed' || job.result?.outputMp4Url || hasDeliverables,
  );
  const hasAudioDeriv = Boolean(
    job.assets?.some((a) => a.role === 'cloned_preview' || a.role === 'voice_track') ||
      job.result?.previewWavUrl ||
      job.result?.clonedWavUrl,
  );

  if (job.anchorStrategy === 'source_edit' && role !== 'ref_audio' && hasExistingPlanOrResult) {
    return (role === 'ref_video' ? '替换原视频' : '更换目标图') + EDIT_RESET_WARNING + '确定继续吗？';
  }
  if (role === 'ref_video' && refVideo && hasExistingPlanOrResult) {
    if (hasDeliverables) {
      return '替换参考视频将清空当前的拆解结果、脚本方案、预估费用、定妆照，并永久删除 final.mp4、project/.studio/exports 与 project/out.mp4（含整个 project/ 工程目录与 Studio 精修导出），任务状态将回退至草稿，需重新执行拆解。确定继续替换吗？';
    }
    return '替换参考视频将清空当前的拆解结果、脚本方案、预估费用、定妆照及已有成片，任务状态将回退至草稿，需重新执行拆解。确定继续替换吗？';
  }
  if (role === 'person_image' && (hasDeliverables || (personImage && (hasExistingPlanOrResult || hasAnchor)))) {
    const action = personImage ? '替换' : '添加';
    if (hasDeliverables) {
      const resetHint =
        job.status === 'completed'
          ? job.plan
            ? '，任务状态将回退至步骤②待确认定妆照'
            : '，任务状态将回退至草稿'
          : '';
      const anchorClause = personImage || hasAnchor ? '清除已生成的旧定妆照，并' : '';
      return `${action}人物参考图将${anchorClause}永久删除 final.mp4、project/.studio/exports 与 project/out.mp4（含 Studio 精修导出）${resetHint}；若要继续生成视频，需在步骤②重新生成定妆照或切换为「原图直出」。确定继续${action}吗？`;
    }
    return '替换人物参考图将清除已生成的旧定妆照；若要继续生成视频，需在步骤②重新生成定妆照或切换为「原图直出」。确定继续替换吗？';
  }
  if (role === 'ref_audio' && (hasDeliverables || hasVoiceTrack || (refAudio && (hasExistingPlanOrResult || hasAudioDeriv)))) {
    const action = refAudio ? '替换' : '添加';
    if (hasDeliverables || hasVoiceTrack) {
      const resetHint =
        job.status === 'completed'
          ? job.plan
            ? '，任务状态将回退至步骤②待确认方案'
            : '，任务状态将回退至草稿'
          : '';
      const audioClause = refAudio || hasAudioDeriv ? '清除旧的克隆试听音频与克隆音轨，并' : '';
      return `${action}参考干声将${audioClause}永久删除 final.mp4、project/.studio/exports 与 project/out.mp4（含 Studio 精修导出）${resetHint}；建议重新试听后再生成成片。确定继续${action}吗？`;
    }
    return '替换参考干声将清除旧的克隆试听音频或克隆音轨，建议重新试听后再生成成片。确定继续替换吗？';
  }
  return null;
}

export function buildAssetReplaceConfirmMessage(
  job: JobRecord,
  role: 'ref_video' | 'person_image' | 'ref_audio',
  trimDirty: boolean,
): string | null {
  const baseReplaceWarning = getAssetReplaceConfirmMessage(job, role);
  if (!baseReplaceWarning || !trimDirty) return baseReplaceWarning;
  const hasDeliverables = hasJobDeliverables(job);
  if (role === 'ref_video') {
    return `${baseReplaceWarning}\n\n当前未提交的裁切修改将被新视频的默认区间覆盖。`;
  }
  if (hasDeliverables) {
    return `${baseReplaceWarning}\n\n当前未提交的裁切修改不会随本次上传保存。`;
  }
  return baseReplaceWarning;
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
  const videoRef = useRef<HTMLInputElement>(null);
  const personRef = useRef<HTMLInputElement>(null);
  const audioRef = useRef<HTMLInputElement>(null);
  const previewSeqRef = useRef(0);
  const jobRef = useRef(job);
  const jobIdRef = useRef(job.id);
  const refAudioIdRef = useRef<string | null>(null);
  const uploadAbortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const onJobUpdatedRef = useRef(onJobUpdated);
  const onErrorRef = useRef(onError);
  const uploadingRef = useRef<string | null>(null);
  const uploadingLayerIdRef = useRef<string | null>(null);
  const uploadingBgmRef = useRef(false);
  const pendingRecipeSaveCountRef = useRef(0);
  const savingRecipeStateRef = useRef(false);
  const savingRecipeRef = useRef(false);
  const cloningRef = useRef(false);
  const startingRef = useRef(false);
  const switchingModeRef = useRef(false);
  const confirmingAnalyzeRef = useRef(false);
  const analyzeSeqRef = useRef(0);
  const modeSeqRef = useRef(0);
  const strategySelectSeqRef = useRef(0);
  const trimDirtyRef = useRef(false);
  const isLockedRef = useRef(false);
  const isActionBusyRef = () =>
    Boolean(
      uploadingRef.current ||
        uploadingLayerIdRef.current ||
        uploadingBgmRef.current ||
        savingRecipeRef.current ||
        cloningRef.current ||
        startingRef.current ||
        switchingModeRef.current,
    );
  const getActionBusyMessage = () =>
    uploadingRef.current || uploadingLayerIdRef.current || uploadingBgmRef.current
      ? '素材正在上传中，请等待上传完成或先点击「取消上传」后再离开当前步骤'
      : cloningRef.current
        ? '正在生成声音克隆试听，请稍后再离开当前步骤'
        : savingRecipeRef.current
          ? '正在保存替换方案或字幕设置，请稍后再离开当前步骤'
          : switchingModeRef.current
            ? '正在切换编辑模式或保存选区，请稍后再离开当前步骤'
            : '正在启动视频拆解任务，请稍后再离开当前步骤';
  const confirmDialog = useConfirmDialog();

  const [uploading, setUploading] = useState<string | null>(null);
  const [uploadProgress, setUploadProgress] = useState<number>(0);
  const [dragOverRole, setDragOverRole] = useState<'ref_video' | 'person_image' | 'ref_audio' | null>(null);
  const [trimNumDrafts, setTrimNumDrafts] = useState<{ start?: string; end?: string }>({});
  const pendingUploadRef = useRef<{
    role: 'ref_video' | 'person_image' | 'ref_audio';
    file: File;
    jobId: string;
  } | null>(null);
  const handleUploadLatestRef = useRef<(role: 'ref_video' | 'person_image' | 'ref_audio', file: File | undefined) => Promise<void>>(async () => undefined);
  const [cloning, setCloning] = useState(false);
  const [starting, setStarting] = useState(false);
  const [rewriteApproval, setRewriteApproval] = useState('');
  const trimPlayer = useRef<HTMLVideoElement>(null);
  const [switchingMode, setSwitchingMode] = useState(false);
  const [previewText, setPreviewText] = useState(DEFAULT_PREVIEW_TEXT);
  const [previewResultUrl, setPreviewResultUrl] = useState<string | null>(null);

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

  const isLocked = ['queued', 'analyzing', 'generating', 'rendering'].includes(job.status);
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

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      previewSeqRef.current += 1;
      uploadAbortRef.current?.abort();
      uploadAbortRef.current = null;
    };
  }, []);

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

  const serverClonedAudioUrl = clonedPreviewAsset
    ? withCacheBuster(clonedPreviewAsset.url, clonedPreviewAsset.createdAt)
    : withCacheBuster(job.result?.previewWavUrl, job.updatedAt);

  useEffect(() => {
    previewSeqRef.current += 1;
    cloningRef.current = false;
    setCloning(false);
    setPreviewResultUrl(null);
  }, [job.id, refAudioId]);

  useEffect(() => {
    analyzeSeqRef.current += 1;
    modeSeqRef.current += 1;
    strategySelectSeqRef.current += 1;
    confirmingAnalyzeRef.current = false;
    startingRef.current = false;
    switchingModeRef.current = false;
    pendingUploadRef.current = null;
    setStarting(false);
    setSwitchingMode(false);
  }, [job.id]);

  useEffect(() => {
    setPreviewResultUrl(null);
  }, [serverClonedAudioUrl]);

  const effectiveClonedAudioUrl = previewResultUrl ?? serverClonedAudioUrl ?? null;

  const handleUpload = async (role: 'ref_video' | 'person_image' | 'ref_audio', file: File | undefined) => {
    if (
      !file ||
      isLockedRef.current ||
      uploadingLayerIdRef.current ||
      uploadingBgmRef.current ||
      cloningRef.current ||
      startingRef.current ||
      switchingModeRef.current
    ) {
      return;
    }
    if (uploadingRef.current) {
      if (uploadingRef.current !== role) {
        pendingUploadRef.current = { role, file, jobId: jobIdRef.current };
      }
      return;
    }

    const preflight = computeUploadPreflight(role, file);
    if (!preflight.ok) {
      onErrorRef.current(preflight.error || '文件校验未通过');
      return;
    }
    if (savingRecipeRef.current) {
      pendingUploadRef.current = { role, file, jobId: jobIdRef.current };
      return;
    }

    const confirmJobId = jobRef.current.id;
    const replaceWarning = buildAssetReplaceConfirmMessage(jobRef.current, role, trimDirtyRef.current);
    if (replaceWarning) {
      const ok = await confirmDialog({
        title: '替换素材确认',
        message: replaceWarning,
        confirmLabel: '确认替换',
        cancelLabel: '取消',
        danger: true,
      });
      if (
        !ok ||
        !mountedRef.current ||
        jobIdRef.current !== confirmJobId ||
        isLockedRef.current ||
        uploadingLayerIdRef.current ||
        uploadingBgmRef.current ||
        cloningRef.current ||
        startingRef.current ||
        switchingModeRef.current
      ) {
        return;
      }
      if (uploadingRef.current) {
        if (uploadingRef.current !== role) {
          pendingUploadRef.current = { role, file, jobId: confirmJobId };
        }
        return;
      }
      if (savingRecipeRef.current) {
        pendingUploadRef.current = { role, file, jobId: confirmJobId };
        return;
      }
      const latestReplaceWarning = buildAssetReplaceConfirmMessage(jobRef.current, role, trimDirtyRef.current);
      if (latestReplaceWarning && latestReplaceWarning !== replaceWarning) {
        onErrorRef.current('任务状态已变更，请重新确认素材替换。');
        return;
      }
    }

    const jobIdAtStart = jobRef.current.id;
    const controller = new AbortController();
    uploadAbortRef.current = controller;
    uploadingRef.current = role;
    setUploading(role);
    setUploadProgress(0);
    onErrorRef.current('');

    try {
      const hadPlanOrDeliverables = Boolean(jobRef.current.plan || hasJobDeliverables(jobRef.current));
      const flushed = await prepareForVideoReplace({
        includeTrim: role !== 'ref_video' && !hadPlanOrDeliverables,
      });
      if (!mountedRef.current || controller.signal.aborted || jobIdRef.current !== jobIdAtStart) return;
      if (!flushed) return;
      if (role === 'ref_audio') {
        previewSeqRef.current += 1;
        setPreviewResultUrl(null);
      }

      const latestJob = jobRef.current;
      let revision = simple ? latestJob.updatedAt : undefined;
      if (simple && (latestJob.anchorStrategy !== 'source_edit' || latestJob.editTarget !== 'person')) {
        const updated = await commitImmediate({
          anchorStrategy: 'source_edit',
          editTarget: 'person',
          voiceMode: 'native_host',
          selectionContext: selectionContext(latestJob),
        });
        if (!updated || !mountedRef.current || controller.signal.aborted || jobIdRef.current !== jobIdAtStart) return;
        revision = updated.updatedAt;
      }
      const res = await api.uploadAsset(jobIdAtStart, role, file, {
        revision,
        onProgress: (pct) => {
          if (mountedRef.current && jobIdRef.current === jobIdAtStart) {
            setUploadProgress(pct);
          }
        },
        signal: controller.signal,
      });
      if (!mountedRef.current || jobIdRef.current !== jobIdAtStart) return;
      if (res.job) {
        if (role === 'ref_video' || (role === 'person_image' && hadPlanOrDeliverables && jobRef.current.anchorStrategy === 'source_edit')) {
          resetTrimFromJob(res.job);
        }
        handleJobUpdatedSync(res.job);
      }
    } catch (e) {
      if (!mountedRef.current || jobIdRef.current !== jobIdAtStart) return;
      if (isAbortError(e)) {
        onErrorRef.current('');
      } else {
        // Do NOT wipe unsaved local trim edits when upload fails
        onErrorRef.current(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (uploadAbortRef.current === controller) {
        uploadAbortRef.current = null;
      }
      if (mountedRef.current && jobIdRef.current === jobIdAtStart) {
        uploadingRef.current = null;
        setUploading(null);
        setUploadProgress(0);
        if (controller.signal.aborted) {
          pendingUploadRef.current = null;
        }
      }
    }
  };
  handleUploadLatestRef.current = handleUpload;

  const flushPendingUpload = useCallback(() => {
    if (isLockedRef.current) {
      pendingUploadRef.current = null;
      return;
    }
    if (
      !mountedRef.current ||
      uploadingRef.current ||
      cloningRef.current ||
      startingRef.current ||
      switchingModeRef.current ||
      savingRecipeRef.current ||
      uploadingLayerIdRef.current ||
      uploadingBgmRef.current
    ) {
      return;
    }
    const queued = pendingUploadRef.current;
    if (!queued) return;
    pendingUploadRef.current = null;
    if (queued.jobId !== jobIdRef.current) return;
    void handleUploadLatestRef.current(queued.role, queued.file);
  }, []);

  const handleCancelUpload = () => {
    uploadAbortRef.current?.abort();
  };

  const handleConfirmApplyTrim = async () => {
    if (controlsDisabled || isActionBusyRef()) return;
    const jobIdAtStart = jobRef.current.id;
    const warning = getTrimInvalidationWarning(jobRef.current, draft.trimStartSec, draft.trimEndSec);
    if (warning) {
      const ok = await confirmDialog({
        title: '确认修改裁切区间？',
        message: warning,
        confirmLabel: '确认应用',
        cancelLabel: '取消',
        danger: true,
      });
      if (!ok || !mountedRef.current || jobIdRef.current !== jobIdAtStart || isLockedRef.current || isActionBusyRef()) return;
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
      if (!mountedRef.current || seq !== previewSeqRef.current || refAudioIdRef.current !== audioIdAtStart || jobIdRef.current !== jobIdAtStart) {
        return;
      }
      if (!flushed) return;
      const res = await api.previewVoiceClone(jobIdAtStart, {
        previewText: trimmedPreview,
        refAudioText: draft.refAudioText,
        ttsModel: draft.models.tts,
      });
      if (!mountedRef.current || seq !== previewSeqRef.current || refAudioIdRef.current !== audioIdAtStart || jobIdRef.current !== jobIdAtStart) {
        return;
      }
      setPreviewResultUrl(res.url);
    } catch (e) {
      if (mountedRef.current && seq === previewSeqRef.current && refAudioIdRef.current === audioIdAtStart && jobIdRef.current === jobIdAtStart) {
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
      if (!ok || !mountedRef.current || jobIdRef.current !== jobIdAtStart || isLockedRef.current || isActionBusyRef()) return false;
    }
    const modeSeq = ++modeSeqRef.current;
    switchingModeRef.current = true;
    setSwitchingMode(true);
    try {
      const updated = await commitImmediate(enable
        ? {
            anchorStrategy: 'source_edit',
            voiceMode: 'native_host',
            ...(extra?.editTarget ? { editTarget: extra.editTarget } : {}),
            ...(extra?.recipe !== undefined ? { recipe: extra.recipe } : {}),
          }
        : {
            anchorStrategy: 'faithful_bg',
            ...(extra?.recipe !== undefined ? { recipe: extra.recipe } : {}),
          });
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
    const hasNonSinglePortraitRecipe = Boolean(
      current.recipe &&
        (current.recipe.layers.length !== 1 ||
          current.recipe.layers[0]?.kind !== 'person_head' ||
          Boolean(current.recipe.layers[0]?.instruction) ||
          Boolean(current.recipe.layers[0]?.protectNote) ||
          current.assets?.some((a) => a.role === 'layer_ref_image')),
    );
    const alreadyPortrait =
      current.anchorStrategy === 'source_edit' &&
      current.editTarget === 'person' &&
      !hasNonSinglePortraitRecipe;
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
          if (!mountedRef.current || jobIdRef.current !== jobIdAtStart || isLockedRef.current || isActionBusyRef()) return;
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
    if (controlsDisabled || isActionBusyRef() || editTarget === (jobRef.current.editTarget ?? 'auto')) return;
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
      if (!ok || !mountedRef.current || jobIdRef.current !== jobIdAtStart || isLockedRef.current || isActionBusyRef()) return;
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
      if (!ok || !mountedRef.current || jobIdRef.current !== jobIdAtStart || isLockedRef.current || isActionBusyRef()) return;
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

  const rewriteModel = draft.models.llm.trim() || config?.defaults.llm || '';
  const rewriteKey = JSON.stringify([job.id, config?.baseUrl, rewriteModel]);
  const useRewrite = !sourceEdit && !!config?.hasApiKey && !!config.baseUrl && !!rewriteModel && rewriteApproval === rewriteKey;
  const handleStartAnalyze = async (portraitEdit = false, direction?: Direction) => {
    if (controlsDisabled || isActionBusyRef() || confirmingAnalyzeRef.current || editError) return;
    const current = jobRef.current;
    const jobIdAtStart = current.id;
    if (direction?.vision && (
      trimDirtyRef.current ||
      direction.vision.start !== current.trimStartSec ||
      direction.vision.end !== current.trimEndSec
    )) {
      onError('选段已变化，请先确认新选段并重新勾选付费视觉分析后再启动。');
      return;
    }
    const hasPlanOrResult = Boolean(current.plan || hasJobDeliverables(current));
    const trimWarning = trimDirtyRef.current ? getTrimInvalidationWarning(current, draft.trimStartSec, draft.trimEndSec) : null;
    const changingTarget = portraitEdit && current.editTarget !== 'person' && hasPlanOrResult;
    const warning = changingTarget ? '一键换人会更改替换对象，' + EDIT_RESET_WARNING + '确定继续吗？'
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
      if (!ok || analyzeSeqRef.current !== analyzeSeq || !mountedRef.current || jobIdRef.current !== jobIdAtStart || isLockedRef.current || isActionBusyRef()) return;
      if (direction?.vision && (
        trimDirtyRef.current ||
        direction.vision.start !== jobRef.current.trimStartSec ||
        direction.vision.end !== jobRef.current.trimEndSec
      )) {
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
        if (direction.vision && (direction.vision.start !== saved.trimStartSec || direction.vision.end !== saved.trimEndSec)) {
          onError('选段已变化，请重新确认付费视觉分析后再启动。');
          return;
        }
        const result = await api.startAnalyze(jobIdAtStart, undefined, true, {
          context: selectionContext(saved),
          confirmVision: direction.vision && { ...direction.vision, updatedAt: saved.updatedAt },
        });
        if (mountedRef.current && jobIdRef.current === jobIdAtStart) handleJobUpdatedSync(result.job);
        return;
      }
      const recommendedVideo = defaultVideoModel(models);
      const needsDefaultVideo =
        !draft.models.video.trim() && !config?.defaults.video.trim() && Boolean(recommendedVideo);
      if (needsDefaultVideo || (portraitEdit && latestJob.editTarget !== 'person')) {
        const nextRes = recommendedVideo
          ? pickSupportedVideoResolution(models.meta?.[recommendedVideo], draft.models.videoResolution)
          : draft.models.videoResolution;
        const updated = await commitImmediate({
          ...(portraitEdit && latestJob.editTarget !== 'person' ? { editTarget: 'person' as const } : {}),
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
      const res = await api.startAnalyze(jobIdAtStart, useRewrite ? rewriteModel : undefined, portraitEdit || undefined);
      setRewriteApproval('');
      if (!mountedRef.current || jobIdRef.current !== jobIdAtStart) return;
      if (res.job) handleJobUpdatedSync(res.job);
    } catch (e) {
      if (mountedRef.current && jobIdRef.current === jobIdAtStart) {
        onErrorRef.current(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (analyzeSeqRef.current === analyzeSeq) {
        startingRef.current = false;
      }
      if (mountedRef.current && jobIdRef.current === jobIdAtStart && analyzeSeqRef.current === analyzeSeq) {
        setStarting(false);
      }
    }
  };

  const preflightErrors: string[] = [];
  if (config) {
    if (!config.tools.cliBuilt) {
      preflightErrors.push('Popost CLI 未构建（请先在仓库根目录执行 npm run build:skill）');
    }
    if (!config.tools.ffmpeg) {
      preflightErrors.push('未检测到 FFmpeg（请安装 FFmpeg 并加入 PATH）');
    }
  }

  const maxDur = job.refVideoDurationSec && job.refVideoDurationSec > 0 ? job.refVideoDurationSec : 60;
  const isShortVideo = job.refVideoDurationSec !== null && job.refVideoDurationSec > 0 && job.refVideoDurationSec < 3;
  const minGap = maxDur >= 3 ? 3 : Math.max(0.5, Number((maxDur / 2).toFixed(1)));
  const startMax = Math.max(0, Number((maxDur - minGap).toFixed(1)));
  const clampedStart = Math.max(0, Math.min(draft.trimStartSec, startMax));
  const endMin = Math.min(maxDur, Number((clampedStart + minGap).toFixed(1)));
  const clampedEnd = Math.max(endMin, Math.min(draft.trimEndSec, maxDur));
  const clipSec = Number(Math.max(0, clampedEnd - clampedStart).toFixed(6));

  const planMeta = job.plan as PlanWithMeta | null;
  const maxClipSec = planMeta?.maxClipSec ?? 15;
  const maxTotalSec = sourceEdit ? (job.recipe ? 60 : maxClipSec) : 60;
  const willAutoSegment = !sourceEdit && clipSec > maxClipSec && clipSec <= maxTotalSec;
  const exceedsMaxClip = clipSec > maxTotalSec;
  const missingCloneAudio = job.voiceMode === 'clone_narration' && !refAudio;
  const editRangeInvalid = sourceEdit && (clipSec < 4 || exceedsMaxClip);
  const uploadBusy = Boolean(uploading);
  const controlsDisabled = isLocked || uploadBusy || cloning || starting || switchingMode;
  const {
    activeRecipe,
    uploadingLayerId,
    uploadingBgm,
    savingRecipe,
    persistRecipe,
    selectScenarioPreset,
    uploadLayerImage,
    uploadCustomBgm,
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
            !(activeRecipe.layers.length === 1 && personImage),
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
  const analyzeBlocked = preflightErrors.length > 0 || !refVideo || missingCloneAudio ||
    exceedsMaxClip || controlsDisabled || savingRecipe || Boolean(uploadingLayerId) || uploadingBgm || Boolean(editError);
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
  const videoUploadDisabled = controlsDisabled;
  const personUploadDisabled = controlsDisabled;
  const audioUploadDisabled = controlsDisabled || Boolean(uploadingLayerId) || uploadingBgm;
  const personThumbSrc = personImage ? withCacheBuster(personImage.url, personImage.createdAt) : undefined;
  const refAudioSrc = refAudio ? withCacheBuster(refAudio.url, refAudio.createdAt) : undefined;
  const uploadDropHandlers = (role: 'ref_video' | 'person_image' | 'ref_audio', disabled: boolean) => ({
    onDragOver: (e: React.DragEvent<HTMLButtonElement>) => {
      if (!Array.from(e.dataTransfer?.types ?? []).includes('Files')) return;
      e.preventDefault();
      if (!disabled && dragOverRole !== role) setDragOverRole(role);
    },
    onDragLeave: (e: React.DragEvent<HTMLButtonElement>) => {
      if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
      if (dragOverRole === role) setDragOverRole(null);
    },
    onDrop: (e: React.DragEvent<HTMLButtonElement>) => {
      if (!Array.from(e.dataTransfer?.types ?? []).includes('Files')) return;
      e.preventDefault();
      setDragOverRole(null);
      if (disabled) return;
      const file = e.dataTransfer?.files?.[0];
      if (file) void handleUpload(role, file);
    },
  });
  const setStartFromPlayer = () => {
    const t = trimPlayer.current?.currentTime;
    if (typeof t !== 'number' || !Number.isFinite(t)) return;
    const start = Math.max(0, Math.min(Number(t.toFixed(1)), startMax));
    const end = Math.min(maxDur, Math.max(Number((start + minGap).toFixed(1)), clampedEnd));
    setTrimRange(start, end);
  };
  const setEndFromPlayer = () => {
    const t = trimPlayer.current?.currentTime;
    if (typeof t !== 'number' || !Number.isFinite(t)) return;
    const end = Math.max(endMin, Math.min(Number(t.toFixed(1)), maxDur));
    setTrimRange(clampedStart, end);
  };
  const seekTrim = (time: number) => {
    const player = trimPlayer.current;
    if (!player) return;
    player.pause();
    player.currentTime = time;
  };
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
      disabled={controlsDisabled || savingDraft || savingRecipe || Boolean(uploadingLayerId) || uploadingBgm}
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
        <DirectorStart key={JSON.stringify([models.directorScope, refVideo?.id, job.trimStartSec, job.trimEndSec])}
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

      <div className="wb-card">
        <div className="wb-card-title">
          <span>
            {activeScenarioPreset === 'overseas_dub'
              ? '1. 上传原视频 & 选择翻译换声区间'
              : sourceEdit
                ? '1. 上传原视频，选择编辑区间'
                : '1. 上传爆款参考视频 & 选择复刻区间'}
          </span>
          <div className="wb-row">
            {(savingDraft || isDirty) && (
              <span className="wb-badge wb-badge-muted">
                {savingDraft ? '保存中...' : trimPendingConfirm ? '裁切待确认' : '草稿待同步'}
              </span>
            )}
            {refVideo && <span className="wb-badge wb-badge-ok">已上传 · {refVideo.filename}</span>}
          </div>
        </div>
        {config && (!config.hasApiKey || !config.baseUrl) &&
          <span className="wb-muted">可先本地拆解。生成前请在右上角配置模型与密钥。</span>}
        <input
          id="step1-upload-video"
          name="refVideoFile"
          ref={videoRef}
          type="file"
          accept={VIDEO_ACCEPT}
          disabled={videoUploadDisabled}
          style={{ display: 'none' }}
          onChange={(e) => {
            void handleUpload('ref_video', e.target.files?.[0]);
            e.target.value = '';
          }}
        />
        <button
          type="button"
          className={`wb-upload-box${videoUploadDisabled ? ' disabled' : ''}${dragOverRole === 'ref_video' ? ' wb-upload-dragover' : ''}`}
          disabled={videoUploadDisabled}
          {...uploadDropHandlers('ref_video', videoUploadDisabled)}
          onClick={() => videoRef.current?.click()}
        >
          <strong>
            {uploading === 'ref_video'
              ? `正在上传参考视频 (${uploadProgress}%)...`
              : refVideo
                ? `点击替换：${refVideo.filename}`
                : sourceEdit
                  ? '点击或拖拽选择要编辑的原视频 (MP4/MOV/WebM/MKV/M4V，≤ 500 MB)'
                  : '点击或拖拽选择本地爆款参考视频 (MP4/MOV/WebM/MKV/M4V，≤ 500 MB)'}
          </strong>
          <span className="wb-muted">
            {job.refVideoDurationSec
              ? `视频总长 ${job.refVideoDurationSec.toFixed(1)} 秒，单段 ≤ ${maxClipSec} 秒，成片上限 ${maxTotalSec} 秒`
              : sourceEdit
                ? job.recipe
                  ? '支持 4–60 秒原视频编辑（超过 15 秒在步骤②自动分段），保留原声与背景，本地预分析免费'
                  : '支持 4–15 秒原视频整段直编，保留原声与背景，本地预分析免费'
                : '支持本地拆解与字幕/口播识别，全在本地免费完成，确认方案与费用后再生成'}
          </span>
        </button>

        {uploading && (
          <div className="wb-row" style={{ gap: 10 }}>
            <div className="wb-progress-track" style={{ flex: 1 }} aria-label="上传进度">
              <div className="wb-progress-fill" style={{ width: `${uploadProgress}%` }} />
            </div>
            <span className="wb-muted" style={{ fontFamily: 'var(--font-mono)', minWidth: 38, textAlign: 'right' }}>
              {uploading === 'ref_video' && uploadProgress === 100 ? '校验视频中…' : uploadProgress + '%'}
            </span>
            <button type="button" className="wb-btn wb-btn-sm wb-btn-danger" onClick={handleCancelUpload}>
              取消上传
            </button>
          </div>
        )}

        {refVideo && <>
          <div className="wb-trim-player">
            <video key={refVideo.id} ref={trimPlayer} controls playsInline preload="metadata"
              aria-label="裁切区间预览" src={withCacheBuster(refVideo.url, refVideo.createdAt)}
              onLoadedMetadata={e => { e.currentTarget.currentTime = clampedStart; }}
              onPlay={e => {
                const player = e.currentTarget;
                if (player.currentTime < clampedStart || player.currentTime >= clampedEnd) player.currentTime = clampedStart;
              }}
              onTimeUpdate={e => {
                const player = e.currentTarget;
                if (!player.paused && player.currentTime >= clampedEnd) player.pause();
              }} />
            <div className="wb-row">
              <strong>{clampedStart.toFixed(1)} – {clampedEnd.toFixed(1)} 秒</strong>
              <span className="wb-muted">原片 {job.refVideoDurationSec?.toFixed(1) ?? '未知'} 秒</span>
              <button type="button" className="wb-btn wb-btn-sm" onClick={() => {
                seekTrim(clampedStart);
                void trimPlayer.current?.play().catch(() => onError('浏览器无法播放该片段，请使用兼容的 MP4 文件。'));
              }}>预览选段</button>
              <button type="button" className="wb-btn wb-btn-sm" disabled={controlsDisabled} onClick={setStartFromPlayer}>
                设为起点
              </button>
              <button type="button" className="wb-btn wb-btn-sm" disabled={controlsDisabled} onClick={setEndFromPlayer}>
                设为终点
              </button>
              {!!job.refVideoDurationSec && maxDur <= maxTotalSec && (
                <button type="button" className="wb-btn wb-btn-sm" disabled={controlsDisabled}
                  onClick={() => { setTrimRange(0, maxDur); seekTrim(0); }}>选择整段</button>
              )}
            </div>
          </div>
        <div className="wb-grid-2">
          <div className="wb-field">
            <div className="wb-row" style={{ justifyContent: 'space-between' }}>
              <label className="wb-label" htmlFor="step1-trim-start">
                起始时间（秒）
              </label>
              <input
                id="step1-trim-start-num"
                name="trimStartSecNum"
                type="number"
                className="wb-input wb-trim-num"
                aria-label="起始时间数值"
                min={0}
                max={startMax}
                step={0.1}
                value={trimNumDrafts.start ?? String(Number(clampedStart.toFixed(1)))}
                disabled={controlsDisabled}
                onFocus={() => onFieldFocus('trimStartSec')}
                onChange={(e) => {
                  const raw = e.target.value;
                  setTrimNumDrafts((prev) => ({ ...prev, start: raw }));
                }}
                onBlur={(e) => {
                  const hadDraft = trimNumDrafts.start !== undefined;
                  const raw = e.target.value;
                  setTrimNumDrafts((prev) => ({ ...prev, start: undefined }));
                  if (hadDraft && raw.trim() !== '') {
                    const val = Number(raw);
                    if (Number.isFinite(val)) {
                      const start = Math.max(0, Math.min(val, startMax));
                      const end = Math.min(maxDur, Math.max(Number((start + minGap).toFixed(1)), clampedEnd));
                      if (Math.abs(start - clampedStart) > 0.001 || Math.abs(end - clampedEnd) > 0.001) {
                        setTrimRange(start, end);
                      }
                    }
                  }
                  onFieldBlur('trimStartSec');
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    e.currentTarget.blur();
                  }
                }}
              />
            </div>
            <input
              id="step1-trim-start"
              name="trimStartSec"
              type="range"
              min={0}
              max={maxDur}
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
                seekTrim(start);
              }}
            />
          </div>
          <div className="wb-field">
            <div className="wb-row" style={{ justifyContent: 'space-between' }}>
              <label className="wb-label" htmlFor="step1-trim-end">
                结束时间（秒 · 片段 {clipSec.toFixed(1)}s）
              </label>
              <input
                id="step1-trim-end-num"
                name="trimEndSecNum"
                type="number"
                className="wb-input wb-trim-num"
                aria-label="结束时间数值"
                min={endMin}
                max={maxDur}
                step={0.1}
                value={trimNumDrafts.end ?? String(Number(clampedEnd.toFixed(1)))}
                disabled={controlsDisabled}
                onFocus={() => onFieldFocus('trimEndSec')}
                onChange={(e) => {
                  const raw = e.target.value;
                  setTrimNumDrafts((prev) => ({ ...prev, end: raw }));
                }}
                onBlur={(e) => {
                  const hadDraft = trimNumDrafts.end !== undefined;
                  const raw = e.target.value;
                  setTrimNumDrafts((prev) => ({ ...prev, end: undefined }));
                  if (hadDraft && raw.trim() !== '') {
                    const val = Number(raw);
                    if (Number.isFinite(val)) {
                      const end = Math.max(endMin, Math.min(val, maxDur));
                      if (Math.abs(end - clampedEnd) > 0.001) {
                        setTrimRange(clampedStart, end);
                      }
                    }
                  }
                  onFieldBlur('trimEndSec');
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    e.currentTarget.blur();
                  }
                }}
              />
            </div>
            <input
              id="step1-trim-end"
              name="trimEndSec"
              type="range"
              min={0}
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
                seekTrim(Math.max(clampedStart, end - 0.04));
              }}
            />
          </div>
        </div>

        </>}
        {!sourceEdit && isShortVideo && (
          <div className="wb-alert-warn" role="status">
            当前视频时长 {job.refVideoDurationSec!.toFixed(1)}s，最小裁切长度 3.0s，后端将自动扩展。
          </div>
        )}

        {trimPendingConfirm && (
          <div className="wb-alert-warn wb-alert-dismissible" role="status">
            <div style={{ flex: 1, minWidth: 220 }}>
              <span>
                {sourceEdit ? '修改裁切区间' + EDIT_RESET_WARNING : hasJobDeliverables(job)
                  ? '当前任务已有成片或 Studio 导出，修改裁切区间将关闭 Studio、清空方案与预估费用，并永久删除定妆照、成片及工程文件，任务回退至草稿并需重新拆解。'
                  : `当前任务已有拆解方案${hasJobAnchorAsset(job) ? '与定妆照' : ''}，修改裁切区间将关闭 Studio、清空方案与预估费用，并永久删除已有工程文件，任务回退至草稿并需重新拆解。`}
              </span>
              {!sourceEdit && (
                <details className="wb-tech-details">
                  <summary>技术详情</summary>
                  <code>
                    {hasJobDeliverables(job)
                      ? '清理范围：final.mp4、project/.studio/exports、project/out.mp4、project/（含 ref/、template/、generated/）及 inputs/ref-clip.*'
                      : '清理范围：project/（含定妆照、ref/、template/、generated/）及 inputs/ref-clip.*'}
                  </code>
                </details>
              )}
            </div>
            <div className="wb-row">
              <button
                type="button"
                className="wb-btn wb-btn-sm"
                disabled={controlsDisabled}
                onClick={resetTrimFromCurrentJob}
              >
                恢复原区间
              </button>
              <button
                type="button"
                className="wb-btn wb-btn-sm wb-btn-primary"
                disabled={controlsDisabled}
                onClick={() => void handleConfirmApplyTrim()}
              >
                确认应用新区间
              </button>
            </div>
          </div>
        )}

        {!refVideo ? null : sourceEdit ? (
          <div className={editRangeInvalid ? 'wb-alert-err' : 'wb-muted'} role="status">
            已选 {clipSec.toFixed(1)}s。{editRangeInvalid ? editError : job.recipe ? '支持 4–60 秒（超过 15 秒在步骤②按切点自动分段混合编排）。独立分层时每层各发一次请求。' : '支持 4–15 秒，按整段编辑。独立分层时每层各发一次请求。'}
          </div>
        ) : exceedsMaxClip ? (
          <div className="wb-alert-err" role="alert">
            当前选取片段长达 {clipSec.toFixed(1)}s，超过成片时长上限 {maxTotalSec}s，请缩短区间。
          </div>
        ) : willAutoSegment ? (
          <div className="wb-alert-warn" role="status">
            当前选取片段 {clipSec.toFixed(1)}s，将拆为多段素材（每段 ≤ {maxClipSec}s）。生成前请在步骤②核对各段费用。
            {job.voiceMode === 'native_host' && ' 提示：长视频建议优先使用克隆旁白模式以保持音色一致。'}
          </div>
        ) : (
          <div className="wb-muted">
            当前 {clipSec.toFixed(1)}s。识别到多个镜头时将逐镜生成，素材请求时长之和可能超过成片时长。
          </div>
        )}
      </div>

      {sourceEdit && (
        <>
          <ReplacementSlotChecklist
            recipe={activeRecipe}
            assets={job.assets ?? []}
            durationSec={clipSec}
            disabled={controlsDisabled || savingDraft || uploadingBgm}
            saving={savingRecipe}
            uploadingLayerId={uploadingLayerId}
            onChange={(next) => void handlePersistRecipe(next)}
            onUploadLayerImage={(layerId, file) => void uploadLayerImage(layerId, file)}
            onDeleteAsset={(assetId) => void handleDeleteLayerAsset(assetId)}
          />
          {refVideo && activeRecipe.layers.length > 1 && (
            <MultiTargetSelection
              jobId={job.id}
              asset={refVideo}
              layers={activeRecipe.layers}
              start={job.trimStartSec}
              end={job.trimEndSec}
              disabled={controlsDisabled || savingDraft || savingRecipe || Boolean(uploadingLayerId) || uploadingBgm}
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
            disabled={controlsDisabled || savingDraft || savingRecipe || Boolean(uploadingLayerId) || uploadingBgm}
            uploadingBgm={uploadingBgm}
            onChange={(next) => void handlePersistRecipe(next)}
            onUploadBgm={(file) => void uploadCustomBgm(file)}
            onDeleteAsset={(assetId) => void handleDeleteLayerAsset(assetId)}
          />

          <CaptionEraseControl
            recipe={activeRecipe}
            config={config ?? null}
            disabled={controlsDisabled || savingDraft || savingRecipe || Boolean(uploadingLayerId) || uploadingBgm}
            onChange={(next) => void handlePersistRecipe(next)}
          />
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
              onChange={(e) => {
                const nextStrategy = e.target.value as AnchorStrategy;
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
                    if (!ok || seq !== strategySelectSeqRef.current || !mountedRef.current || jobIdRef.current !== jobIdAtStart || isLockedRef.current || isActionBusyRef() || jobRef.current.anchorStrategy === 'source_edit') return;
                  } else if (seq !== strategySelectSeqRef.current || !mountedRef.current || jobIdRef.current !== jobIdAtStart || isLockedRef.current || isActionBusyRef() || jobRef.current.anchorStrategy === 'source_edit') {
                    return;
                  }
                  await commitImmediate({ anchorStrategy: nextStrategy });
                })();
              }}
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
          {refAudio && <span className="wb-badge wb-badge-ok">已上传 · {refAudio.filename}</span>}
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
              disabled={controlsDisabled}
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
              disabled={controlsDisabled}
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
                disabled={controlsDisabled}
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
                disabled={controlsDisabled}
                onChange={(e) => setPreviewText(e.target.value)}
                placeholder="请输入自定义试听文本（留空无法发起试听）"
              />
              <button
                type="button"
                className="wb-btn wb-btn-primary"
                onClick={() => void handleClonePreview()}
                disabled={cloning || isLocked || uploadBusy || starting || !previewText.trim()}
                title={!previewText.trim() ? '请先输入试听文本' : undefined}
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
