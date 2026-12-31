import { useCallback, useRef, useState } from 'react';
import { selectionContext, type JobRecord } from '../../../shared/types.ts';
import { api, isAbortError } from '../api.ts';
import {
  computeUploadPreflight,
  hasJobDeliverables,
  type useJobDraft,
} from '../hooks/useJobDraft.ts';
import type { useConfirmDialog } from './ConfirmDialog.tsx';
import {
  buildAssetReplaceConfirmMessage,
  type Step1UploadRole,
} from './step1-helpers.ts';

type JobDraftResult = ReturnType<typeof useJobDraft>;
type ConfirmDialogFn = ReturnType<typeof useConfirmDialog>;

export interface Step1UploadDropHandlers {
  onDragOver: (e: React.DragEvent<HTMLButtonElement>) => void;
  onDragLeave: (e: React.DragEvent<HTMLButtonElement>) => void;
  onDrop: (e: React.DragEvent<HTMLButtonElement>) => void;
}

export interface UseStep1UploadsOptions {
  simple: boolean;
  mountedRef: React.RefObject<boolean>;
  jobRef: React.RefObject<JobRecord>;
  jobIdRef: React.RefObject<string>;
  isLockedRef: React.RefObject<boolean>;
  trimDirtyRef: React.RefObject<boolean>;
  previewSeqRef: React.RefObject<number>;
  uploadingRef: React.RefObject<string | null>;
  uploadingLayerIdRef: React.RefObject<string | null>;
  uploadingBgmRef: React.RefObject<boolean>;
  uploadingCtaImageRef: React.RefObject<boolean>;
  savingRecipeRef: React.RefObject<boolean>;
  cloningRef: React.RefObject<boolean>;
  startingRef: React.RefObject<boolean>;
  switchingModeRef: React.RefObject<boolean>;
  onErrorRef: React.RefObject<(msg: string) => void>;
  onJobUpdatedSync: (job: JobRecord) => void;
  onClearPreviewResult: () => void;
  prepareForVideoReplace: JobDraftResult['prepareForVideoReplace'];
  commitImmediate: JobDraftResult['commitImmediate'];
  resetTrimFromJob: JobDraftResult['resetTrimFromJob'];
  confirmDialog: ConfirmDialogFn;
}

export function useStep1Uploads({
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
  onJobUpdatedSync,
  onClearPreviewResult,
  prepareForVideoReplace,
  commitImmediate,
  resetTrimFromJob,
  confirmDialog,
}: UseStep1UploadsOptions) {
  const uploadAbortRef = useRef<AbortController | null>(null);
  const [uploading, setUploading] = useState<string | null>(null);
  const [uploadProgress, setUploadProgress] = useState<number>(0);
  const [dragOverRole, setDragOverRole] = useState<Step1UploadRole | null>(null);
  const pendingUploadRef = useRef<{
    role: Step1UploadRole;
    file: File;
    jobId: string;
  } | null>(null);
  const handleUploadLatestRef = useRef<
    (role: Step1UploadRole, file: File | undefined) => Promise<void>
  >(async () => undefined);

  const handleUpload = async (role: Step1UploadRole, file: File | undefined) => {
    if (
      !file ||
      isLockedRef.current ||
      uploadingLayerIdRef.current ||
      uploadingBgmRef.current ||
      uploadingCtaImageRef.current ||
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
    const replaceWarning = buildAssetReplaceConfirmMessage(
      jobRef.current,
      role,
      trimDirtyRef.current,
    );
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
        uploadingCtaImageRef.current ||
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
      const latestReplaceWarning = buildAssetReplaceConfirmMessage(
        jobRef.current,
        role,
        trimDirtyRef.current,
      );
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
      const hadPlanOrDeliverables = Boolean(
        jobRef.current.plan || hasJobDeliverables(jobRef.current),
      );
      const flushed = await prepareForVideoReplace({
        includeTrim: role !== 'ref_video' && !hadPlanOrDeliverables,
      });
      if (!mountedRef.current || controller.signal.aborted || jobIdRef.current !== jobIdAtStart) {
        return;
      }
      if (!flushed) return;
      if (role === 'ref_audio') {
        previewSeqRef.current += 1;
        onClearPreviewResult();
      }

      const latestJob = jobRef.current;
      let revision = simple ? latestJob.updatedAt : undefined;
      if (
        simple &&
        (latestJob.anchorStrategy !== 'source_edit' || latestJob.editTarget !== 'person')
      ) {
        const updated = await commitImmediate({
          anchorStrategy: 'source_edit',
          editTarget: 'person',
          voiceMode: 'native_host',
          selectionContext: selectionContext(latestJob),
        });
        if (
          !updated ||
          !mountedRef.current ||
          controller.signal.aborted ||
          jobIdRef.current !== jobIdAtStart
        ) {
          return;
        }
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
        if (
          role === 'ref_video' ||
          (role === 'person_image' &&
            hadPlanOrDeliverables &&
            jobRef.current.anchorStrategy === 'source_edit')
        ) {
          resetTrimFromJob(res.job);
        }
        onJobUpdatedSync(res.job);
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
      uploadingBgmRef.current ||
      uploadingCtaImageRef.current
    ) {
      return;
    }
    const queued = pendingUploadRef.current;
    if (!queued) return;
    pendingUploadRef.current = null;
    if (queued.jobId !== jobIdRef.current) return;
    void handleUploadLatestRef.current(queued.role, queued.file);
  }, [
    isLockedRef,
    mountedRef,
    uploadingRef,
    cloningRef,
    startingRef,
    switchingModeRef,
    savingRecipeRef,
    uploadingLayerIdRef,
    uploadingBgmRef,
    uploadingCtaImageRef,
    jobIdRef,
  ]);

  const clearPendingUpload = useCallback(() => {
    pendingUploadRef.current = null;
  }, []);

  const abortUpload = useCallback(() => {
    uploadAbortRef.current?.abort();
    uploadAbortRef.current = null;
  }, []);

  const handleCancelUpload = () => {
    uploadAbortRef.current?.abort();
  };

  const uploadDropHandlers = (
    role: Step1UploadRole,
    disabled: boolean,
  ): Step1UploadDropHandlers => ({
    onDragOver: (e) => {
      if (!Array.from(e.dataTransfer?.types ?? []).includes('Files')) return;
      e.preventDefault();
      if (!disabled && dragOverRole !== role) setDragOverRole(role);
    },
    onDragLeave: (e) => {
      if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
      if (dragOverRole === role) setDragOverRole(null);
    },
    onDrop: (e) => {
      if (!Array.from(e.dataTransfer?.types ?? []).includes('Files')) return;
      e.preventDefault();
      setDragOverRole(null);
      if (disabled) return;
      const file = e.dataTransfer?.files?.[0];
      if (file) void handleUpload(role, file);
    },
  });

  return {
    uploading,
    uploadProgress,
    dragOverRole,
    handleUpload,
    flushPendingUpload,
    clearPendingUpload,
    abortUpload,
    handleCancelUpload,
    uploadDropHandlers,
  };
}
