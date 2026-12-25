import { useCallback, useEffect, useRef, useState } from 'react';
import {
  type AnchorStrategy,
  MAX_TITLE_LEN,
  type JobModels,
  type JobRecord,
} from '../../../shared/types.ts';
import { api, DEFAULT_JOB_TITLE } from '../api.ts';

export type DraftField =
  | 'topic'
  | 'refAudioText'
  | 'language'
  | 'trimStartSec'
  | 'trimEndSec'
  | 'models.llm'
  | 'models.image'
  | 'models.video'
  | 'models.videoResolution'
  | 'models.tts';

export interface JobDraftState {
  topic: string;
  refAudioText: string;
  language: string;
  trimStartSec: number;
  trimEndSec: number;
  models: JobModels;
}

export const MAX_UPLOAD_BYTES = 500 * 1024 * 1024;

const ALLOWED_EXTENSIONS: Record<'ref_video' | 'person_image' | 'ref_audio', readonly string[]> = {
  ref_video: ['.mp4', '.mov', '.webm', '.mkv', '.m4v'],
  person_image: ['.png', '.jpg', '.jpeg', '.webp'],
  ref_audio: ['.wav', '.mp3', '.m4a', '.ogg', '.flac', '.aac'],
};

export function shouldApplyServerJob(prev: JobRecord | null | undefined, incoming: JobRecord): boolean {
  if (!prev) return true;
  if (prev.id !== incoming.id) return true;
  const prevMs = Date.parse(prev.updatedAt);
  const nextMs = Date.parse(incoming.updatedAt);
  if (Number.isFinite(prevMs) && Number.isFinite(nextMs)) {
    return nextMs >= prevMs;
  }
  return incoming.updatedAt >= prev.updatedAt;
}

export function hasJobDeliverables(
  job: Pick<JobRecord, 'status' | 'result'> & Partial<Pick<JobRecord, 'assets'>>,
): boolean {
  const hasFinalAsset = Boolean(job.assets?.some((a) => a.role === 'final_mp4'));
  return Boolean(
    job.status === 'completed' ||
      job.result?.outputMp4Url ||
      job.result?.studioExportAvailable ||
      job.result?.studioModifiedAt ||
      hasFinalAsset,
  );
}

export function hasJobAnchorAsset(
  job: Pick<JobRecord, 'result'> & Partial<Pick<JobRecord, 'assets'>>,
): boolean {
  return Boolean(
    job.assets?.some((a) => a.role === 'anchor_image') || job.result?.anchorImageUrl,
  );
}

export function wouldCrossRawOriginalWithAnchor(
  prevStrategy: AnchorStrategy,
  nextStrategy: AnchorStrategy,
  job: Pick<JobRecord, 'result'> & Partial<Pick<JobRecord, 'assets'>>,
): boolean {
  if (prevStrategy === nextStrategy) return false;
  const crossesRaw = (prevStrategy === 'raw_original') !== (nextStrategy === 'raw_original');
  if (!crossesRaw) return false;
  return hasJobAnchorAsset(job);
}

export function getAnchorStrategyBoundaryConfirmMessage(
  prevStrategy: AnchorStrategy,
  nextStrategy: AnchorStrategy,
  job: Pick<JobRecord, 'result'> & Partial<Pick<JobRecord, 'assets'>>,
): string | null {
  if (!wouldCrossRawOriginalWithAnchor(prevStrategy, nextStrategy, job)) {
    return null;
  }
  const direction =
    nextStrategy === 'raw_original'
      ? '切换为「直接使用原图作首帧」'
      : '从「直接使用原图作首帧」切回生成定妆照策略';
  return `${direction}会立即关闭当前任务正在运行的 Popost Video Studio 会话，并永久删除已付费生成的定妆照（host-anchor.png、相关标记文件与定妆照记录）。确定继续切换吗？`;
}

export const EDIT_RESET_WARNING = '将清空当前方案和费用预估，关闭 Studio 并永久删除已有成片及工程（含 Studio 精修导出）。请重新分析素材后再生成。';

export function getReanalyzeWarning(job: Pick<JobRecord, 'plan' | 'status' | 'result' | 'assets'>): string | null {
  if (job.plan?.editInputKey) {
    return '重新分析将关闭 Studio，替换编辑方案和费用预估。分析成功后旧成片、质检和精修入口将不可用，请先下载要保留的版本。确定继续吗？';
  }
  if (job.result?.studioModifiedAt) {
    return '检测到该任务已在 Popost Video Studio 中手动修改过，重新拆解规划将清空当前脚本方案、定妆照与已有成片，并覆盖 Studio 的手动修改。确定继续吗？';
  }
  if (hasJobDeliverables(job)) {
    return '重新拆解规划将覆盖当前脚本方案和预估费用，重新生成时会覆盖已有成片与 Studio 工程。确定继续吗？';
  }
  return job.plan
    ? '重新拆解规划将清空当前的脚本方案、预估费用与已生成的定妆照，并从阶段一重新执行拆解。确定继续吗？'
    : null;
}

export function getTrimInvalidationWarning(
  job: Pick<JobRecord, 'trimStartSec' | 'trimEndSec' | 'plan' | 'status' | 'result'> &
    Partial<Pick<JobRecord, 'assets' | 'anchorStrategy'>>,
  nextStartSec: number,
  nextEndSec: number,
): string | null {
  const sourceEdit = job.anchorStrategy === 'source_edit';
  const tolerance = sourceEdit ? 0 : 0.01;
  const changed =
    Math.abs(nextStartSec - job.trimStartSec) > tolerance ||
    Math.abs(nextEndSec - job.trimEndSec) > tolerance;
  if (!changed) return null;
  const hasDeliverables = hasJobDeliverables(job);
  if (sourceEdit && (hasDeliverables || job.plan)) return '修改裁切区间' + EDIT_RESET_WARNING + '确定继续吗？';
  const hasAnchor = hasJobAnchorAsset(job);
  if (hasDeliverables) {
    const anchorClause = hasAnchor
      ? '定妆照（project/assets/host-anchor.png 与定妆提示词文件）、'
      : '定妆照（若已存入 project/）、';
    return `修改裁切区间将关闭 Studio 会话，清空当前拆解结果、脚本方案与预估费用，并永久删除 ${anchorClause}final.mp4、project/.studio/exports 与 project/out.mp4（含整个 project/ 工程目录、ref/、template/、generated/、inputs/ref-clip.* 与 Studio 精修导出），任务状态将回退至草稿，需重新拆解与生成成片。确定继续应用新裁切区间吗？`;
  }
  if (job.plan) {
    const anchorClause = hasAnchor
      ? '、定妆照（project/assets/host-anchor.png 与定妆提示词文件）'
      : '及已生成的定妆照（若在 project/ 内）';
    return `修改裁切区间将关闭 Studio 会话，清空当前已拆解的脚本方案与预估费用${anchorClause}，并永久删除整个 project/ 工程目录（含 ref/、template/、generated/、inputs/ref-clip.*），任务状态将回退至草稿，需要重新执行拆解。确定继续应用新裁切区间吗？`;
  }
  return null;
}

export function computeUploadPreflight(
  role: 'ref_video' | 'person_image' | 'ref_audio',
  file: { name: string; size: number },
  maxBytes = MAX_UPLOAD_BYTES,
): { ok: boolean; error?: string } {
  if (!file || typeof file.size !== 'number' || file.size <= 0) {
    return { ok: false, error: '所选文件为空，请重新选择有效素材。' };
  }
  if (file.size > maxBytes) {
    const limitMb = Math.round(maxBytes / (1024 * 1024));
    return {
      ok: false,
      error: `文件过大（${(file.size / (1024 * 1024)).toFixed(1)} MB），超过上限 ${limitMb} MB，请压缩后再上传。`,
    };
  }
  const lowerName = file.name.toLowerCase();
  const dotIdx = lowerName.lastIndexOf('.');
  const ext = dotIdx >= 0 ? lowerName.slice(dotIdx) : '';
  const allowed = ALLOWED_EXTENSIONS[role];
  if (!ext || !allowed.includes(ext)) {
    return {
      ok: false,
      error: `不支持的文件格式「${ext || '无扩展名'}」，仅支持：${allowed.join(' / ')}。`,
    };
  }
  return { ok: true };
}

type UpdateJobPatch = Parameters<typeof api.updateJob>[1];

function draftFromJob(job: JobRecord): JobDraftState {
  return {
    topic: job.topic,
    refAudioText: job.refAudioText,
    language: job.language ?? '',
    trimStartSec: job.trimStartSec,
    trimEndSec: job.trimEndSec,
    models: { ...job.models },
  };
}

interface UseJobDraftOptions {
  job: JobRecord;
  isLocked: boolean;
  deferTrimCommit?: boolean;
  onJobUpdated: (job: JobRecord) => void;
  onError: (msg: string) => void;
}

export function useJobDraft({
  job,
  isLocked,
  deferTrimCommit = false,
  onJobUpdated,
  onError,
}: UseJobDraftOptions) {
  const [draft, setDraft] = useState<JobDraftState>(() => draftFromJob(job));
  const [isDirty, setIsDirty] = useState(false);
  const [trimDirty, setTrimDirty] = useState(false);
  const [savingDraft, setSavingDraft] = useState(false);

  const draftRef = useRef<JobDraftState>(draft);
  const jobRef = useRef<JobRecord>(job);
  const jobIdRef = useRef<string>(job.id);
  const isLockedRef = useRef<boolean>(isLocked);
  const prevIsLockedRef = useRef<boolean>(isLocked);
  const deferTrimCommitRef = useRef<boolean>(deferTrimCommit);
  const onJobUpdatedRef = useRef(onJobUpdated);
  const onErrorRef = useRef(onError);

  const prevJobIdRef = useRef<string>(job.id);
  const dirtyFieldsRef = useRef<Set<DraftField>>(new Set());
  const focusedFieldRef = useRef<DraftField | null>(null);
  const draggingTrimRef = useRef<boolean>(false);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const debounceTimerRef = useRef<number | null>(null);
  const inFlightRef = useRef<Promise<void>>(Promise.resolve());
  const mountedRef = useRef<boolean>(true);

  jobRef.current = job;
  jobIdRef.current = job.id;
  isLockedRef.current = isLocked;
  deferTrimCommitRef.current = deferTrimCommit;
  onJobUpdatedRef.current = onJobUpdated;
  onErrorRef.current = onError;

  const clearDebounce = useCallback(() => {
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
  }, []);

  const detachDragListeners = useCallback(() => {
    if (dragCleanupRef.current) {
      dragCleanupRef.current();
      dragCleanupRef.current = null;
    }
  }, []);

  const syncDirtyFlags = useCallback(() => {
    if (!mountedRef.current) return;
    const dirty = dirtyFieldsRef.current;
    setIsDirty(dirty.size > 0);
    setTrimDirty(dirty.has('trimStartSec') || dirty.has('trimEndSec'));
  }, []);

  // Sync incoming server job updates without clobbering dirty, focused, or actively dragged fields.
  // Clear dirty indicators when job transitions into a locked running status via SSE.
  useEffect(() => {
    const lockedNow = isLocked && !prevIsLockedRef.current;
    prevIsLockedRef.current = isLocked;

    if (job.id !== prevJobIdRef.current || lockedNow) {
      clearDebounce();
      detachDragListeners();
      prevJobIdRef.current = job.id;
      dirtyFieldsRef.current.clear();
      focusedFieldRef.current = null;
      draggingTrimRef.current = false;
      const next = draftFromJob(job);
      draftRef.current = next;
      setDraft(next);
      setIsDirty(false);
      setTrimDirty(false);
      return;
    }

    const dirty = dirtyFieldsRef.current;
    const focused = focusedFieldRef.current;
    const dragging = draggingTrimRef.current;

    setDraft((prev) => {
      const nextModels: JobModels = {
        llm:
          dirty.has('models.llm') || focused === 'models.llm'
            ? prev.models.llm
            : job.models.llm,
        image:
          dirty.has('models.image') || focused === 'models.image'
            ? prev.models.image
            : job.models.image,
        video:
          dirty.has('models.video') || focused === 'models.video'
            ? prev.models.video
            : job.models.video,
        videoResolution:
          dirty.has('models.videoResolution') || focused === 'models.videoResolution'
            ? prev.models.videoResolution
            : job.models.videoResolution,
        tts:
          dirty.has('models.tts') || focused === 'models.tts'
            ? prev.models.tts
            : job.models.tts,
      };

      const next: JobDraftState = {
        topic: dirty.has('topic') || focused === 'topic' ? prev.topic : job.topic,
        refAudioText:
          dirty.has('refAudioText') || focused === 'refAudioText'
            ? prev.refAudioText
            : job.refAudioText,
        language:
          dirty.has('language') || focused === 'language'
            ? prev.language
            : (job.language ?? ''),
        trimStartSec:
          dragging || dirty.has('trimStartSec') || focused === 'trimStartSec'
            ? prev.trimStartSec
            : job.trimStartSec,
        trimEndSec:
          dragging || dirty.has('trimEndSec') || focused === 'trimEndSec'
            ? prev.trimEndSec
            : job.trimEndSec,
        models: nextModels,
      };

      const unchanged =
        next.topic === prev.topic &&
        next.refAudioText === prev.refAudioText &&
        next.language === prev.language &&
        next.trimStartSec === prev.trimStartSec &&
        next.trimEndSec === prev.trimEndSec &&
        next.models.llm === prev.models.llm &&
        next.models.image === prev.models.image &&
        next.models.video === prev.models.video &&
        next.models.videoResolution === prev.models.videoResolution &&
        next.models.tts === prev.models.tts;

      if (unchanged) return prev;
      draftRef.current = next;
      return next;
    });
  }, [job, isLocked, clearDebounce, detachDragListeners]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearDebounce();
      detachDragListeners();
    };
  }, [clearDebounce, detachDragListeners]);

  useEffect(() => {
    if (!isDirty || isLocked) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [isDirty, isLocked]);

  const enqueueMutation = useCallback((task: () => Promise<void>): Promise<void> => {
    const next = inFlightRef.current.catch(() => undefined).then(task);
    inFlightRef.current = next;
    return next;
  }, []);

  const flushDraft = useCallback(
    async (pass = 0, options?: { includeTrim?: boolean }): Promise<boolean> => {
      clearDebounce();
      const includeTrim = options?.includeTrim ?? true;
      let ok = true;

      await enqueueMutation(async () => {
        if (!mountedRef.current || isLockedRef.current) return;
        const dirty = dirtyFieldsRef.current;
        if (dirty.size === 0) return;

        const currentJob = jobRef.current;
        const jobIdAtStart = currentJob.id;
        const snap = draftRef.current;
        const fieldsToSend = new Set(dirty);
        if (!includeTrim) {
          fieldsToSend.delete('trimStartSec');
          fieldsToSend.delete('trimEndSec');
        }
        const patch: UpdateJobPatch = {};

        if (fieldsToSend.has('topic')) {
          patch.topic = snap.topic;
          patch.title = snap.topic.trim().slice(0, MAX_TITLE_LEN) || DEFAULT_JOB_TITLE;
        }
        if (fieldsToSend.has('refAudioText')) {
          patch.refAudioText = snap.refAudioText;
        }
        if (fieldsToSend.has('language')) {
          patch.language = snap.language;
        }
        if (fieldsToSend.has('trimStartSec') || fieldsToSend.has('trimEndSec')) {
          patch.trimStartSec = snap.trimStartSec;
          patch.trimEndSec = snap.trimEndSec;
        }
        const modelPatch: Partial<JobModels> = {};
        if (fieldsToSend.has('models.llm')) {
          modelPatch.llm = snap.models.llm;
        }
        if (fieldsToSend.has('models.image')) {
          modelPatch.image = snap.models.image;
        }
        if (fieldsToSend.has('models.video')) {
          modelPatch.video = snap.models.video;
        }
        if (fieldsToSend.has('models.videoResolution')) {
          modelPatch.videoResolution = snap.models.videoResolution;
        }
        if (fieldsToSend.has('models.tts')) {
          modelPatch.tts = snap.models.tts;
        }
        if (Object.keys(modelPatch).length > 0) {
          patch.models = modelPatch;
        }

        if (Object.keys(patch).length === 0) return;

        setSavingDraft(true);
        try {
          const res = await api.updateJob(jobIdAtStart, patch);
          if (jobIdRef.current !== jobIdAtStart) return;
          // Only clear dirty flags for fields whose local value still matches what was sent
          const latest = draftRef.current;
          if (fieldsToSend.has('topic') && latest.topic === snap.topic) {
            dirty.delete('topic');
          }
          if (fieldsToSend.has('refAudioText') && latest.refAudioText === snap.refAudioText) {
            dirty.delete('refAudioText');
          }
          if (fieldsToSend.has('language') && latest.language === snap.language) {
            dirty.delete('language');
          }
          if (fieldsToSend.has('trimStartSec') && latest.trimStartSec === snap.trimStartSec) {
            dirty.delete('trimStartSec');
          }
          if (fieldsToSend.has('trimEndSec') && latest.trimEndSec === snap.trimEndSec) {
            dirty.delete('trimEndSec');
          }
          if (fieldsToSend.has('models.llm') && latest.models.llm === snap.models.llm) {
            dirty.delete('models.llm');
          }
          if (fieldsToSend.has('models.image') && latest.models.image === snap.models.image) {
            dirty.delete('models.image');
          }
          if (fieldsToSend.has('models.video') && latest.models.video === snap.models.video) {
            dirty.delete('models.video');
          }
          if (
            fieldsToSend.has('models.videoResolution') &&
            latest.models.videoResolution === snap.models.videoResolution
          ) {
            dirty.delete('models.videoResolution');
          }
          if (fieldsToSend.has('models.tts') && latest.models.tts === snap.models.tts) {
            dirty.delete('models.tts');
          }
          syncDirtyFlags();
          if (res.job && mountedRef.current) {
            onJobUpdatedRef.current(res.job);
          }
        } catch (e) {
          ok = false;
          if (mountedRef.current && jobIdRef.current === jobIdAtStart) {
            onErrorRef.current(e instanceof Error ? e.message : String(e));
          }
        } finally {
          if (mountedRef.current) {
            setSavingDraft(false);
          }
        }
      });

      const remainingNonTrim = Array.from(dirtyFieldsRef.current).some(
        (f) => includeTrim || (f !== 'trimStartSec' && f !== 'trimEndSec'),
      );
      if (ok && pass < 2 && mountedRef.current && remainingNonTrim && !isLockedRef.current && !draggingTrimRef.current) {
        return flushDraft(pass + 1, options);
      }
      return ok && (isLockedRef.current || !remainingNonTrim);
    },
    [clearDebounce, enqueueMutation, syncDirtyFlags],
  );

  const scheduleCommit = useCallback(
    (delayMs: number, options?: { includeTrim?: boolean }) => {
      clearDebounce();
      debounceTimerRef.current = window.setTimeout(() => {
        debounceTimerRef.current = null;
        void flushDraft(0, options);
      }, delayMs);
    },
    [clearDebounce, flushDraft],
  );

  const cancelPendingTrim = useCallback(() => {
    clearDebounce();
    dirtyFieldsRef.current.delete('trimStartSec');
    dirtyFieldsRef.current.delete('trimEndSec');
    draggingTrimRef.current = false;
    detachDragListeners();
    syncDirtyFlags();
  }, [clearDebounce, detachDragListeners, syncDirtyFlags]);

  const discardDraft = useCallback(() => {
    clearDebounce();
    detachDragListeners();
    dirtyFieldsRef.current.clear();
    focusedFieldRef.current = null;
    draggingTrimRef.current = false;
    const next = draftFromJob(jobRef.current);
    draftRef.current = next;
    setDraft(next);
    setIsDirty(false);
    setTrimDirty(false);
  }, [clearDebounce, detachDragListeners]);

  const prepareForVideoReplace = useCallback(async (opts?: { includeTrim?: boolean }): Promise<boolean> => {
    clearDebounce();
    draggingTrimRef.current = false;
    detachDragListeners();
    await inFlightRef.current.catch(() => undefined);
    if (!mountedRef.current || isLockedRef.current) return false;
    const includeTrim = opts?.includeTrim ?? false;
    if (dirtyFieldsRef.current.size > 0) {
      return flushDraft(0, { includeTrim });
    }
    return true;
  }, [clearDebounce, detachDragListeners, flushDraft]);

  const prevDeferTrimRef = useRef(deferTrimCommit);
  useEffect(() => {
    const wasDeferred = prevDeferTrimRef.current;
    prevDeferTrimRef.current = deferTrimCommit;
    if (
      wasDeferred &&
      !deferTrimCommit &&
      !draggingTrimRef.current &&
      (dirtyFieldsRef.current.has('trimStartSec') || dirtyFieldsRef.current.has('trimEndSec'))
    ) {
      scheduleCommit(300, { includeTrim: true });
    }
  }, [deferTrimCommit, scheduleCommit]);

  const resetTrimFromCurrentJob = useCallback(() => {
    const current = jobRef.current;
    dirtyFieldsRef.current.delete('trimStartSec');
    dirtyFieldsRef.current.delete('trimEndSec');
    draggingTrimRef.current = false;
    detachDragListeners();
    const next: JobDraftState = {
      ...draftRef.current,
      trimStartSec: current.trimStartSec,
      trimEndSec: current.trimEndSec,
    };
    draftRef.current = next;
    setDraft(next);
    syncDirtyFlags();
  }, [detachDragListeners, syncDirtyFlags]);

  const setTextField = useCallback(
    (field: 'topic' | 'refAudioText', value: string) => {
      dirtyFieldsRef.current.add(field);
      syncDirtyFlags();
      const next: JobDraftState = { ...draftRef.current, [field]: value };
      draftRef.current = next;
      setDraft(next);
      scheduleCommit(500, { includeTrim: !deferTrimCommitRef.current });
    },
    [scheduleCommit, syncDirtyFlags],
  );

  const setLanguage = useCallback(
    (value: string) => {
      dirtyFieldsRef.current.add('language');
      syncDirtyFlags();
      const next: JobDraftState = { ...draftRef.current, language: value };
      draftRef.current = next;
      setDraft(next);
      void flushDraft(0, { includeTrim: !deferTrimCommitRef.current });
    },
    [flushDraft, syncDirtyFlags],
  );

  const setModelField = useCallback(
    (key: 'llm' | 'image' | 'video' | 'tts', value: string) => {
      dirtyFieldsRef.current.add(`models.${key}` as DraftField);
      syncDirtyFlags();
      const next: JobDraftState = {
        ...draftRef.current,
        models: { ...draftRef.current.models, [key]: value },
      };
      draftRef.current = next;
      setDraft(next);
      scheduleCommit(500, { includeTrim: !deferTrimCommitRef.current });
    },
    [scheduleCommit, syncDirtyFlags],
  );

  const setVideoResolution = useCallback(
    (videoResolution: JobModels['videoResolution']) => {
      dirtyFieldsRef.current.add('models.videoResolution');
      syncDirtyFlags();
      const next: JobDraftState = {
        ...draftRef.current,
        models: { ...draftRef.current.models, videoResolution },
      };
      draftRef.current = next;
      setDraft(next);
      void flushDraft(0, { includeTrim: !deferTrimCommitRef.current });
    },
    [flushDraft, syncDirtyFlags],
  );

  const setTrimRange = useCallback(
    (trimStartSec: number, trimEndSec: number) => {
      dirtyFieldsRef.current.add('trimStartSec');
      dirtyFieldsRef.current.add('trimEndSec');
      syncDirtyFlags();
      const next: JobDraftState = {
        ...draftRef.current,
        trimStartSec,
        trimEndSec,
      };
      draftRef.current = next;
      setDraft(next);
      if (!deferTrimCommitRef.current) {
        scheduleCommit(300, { includeTrim: true });
      }
    },
    [scheduleCommit, syncDirtyFlags],
  );

  const beginTrimDrag = useCallback(() => {
    draggingTrimRef.current = true;
    if (dragCleanupRef.current) return;
    const handleGlobalEnd = () => {
      if (!draggingTrimRef.current) return;
      draggingTrimRef.current = false;
      detachDragListeners();
      if (
        !deferTrimCommitRef.current &&
        (dirtyFieldsRef.current.has('trimStartSec') || dirtyFieldsRef.current.has('trimEndSec'))
      ) {
        void flushDraft(0, { includeTrim: true });
      }
    };
    window.addEventListener('pointerup', handleGlobalEnd);
    window.addEventListener('pointercancel', handleGlobalEnd);
    window.addEventListener('touchend', handleGlobalEnd);
    window.addEventListener('touchcancel', handleGlobalEnd);
    dragCleanupRef.current = () => {
      window.removeEventListener('pointerup', handleGlobalEnd);
      window.removeEventListener('pointercancel', handleGlobalEnd);
      window.removeEventListener('touchend', handleGlobalEnd);
      window.removeEventListener('touchcancel', handleGlobalEnd);
    };
  }, [detachDragListeners, flushDraft]);

  const endTrimDrag = useCallback(() => {
    draggingTrimRef.current = false;
    detachDragListeners();
    if (
      !deferTrimCommitRef.current &&
      (dirtyFieldsRef.current.has('trimStartSec') || dirtyFieldsRef.current.has('trimEndSec'))
    ) {
      void flushDraft(0, { includeTrim: true });
    }
  }, [detachDragListeners, flushDraft]);

  const onFieldFocus = useCallback((field: DraftField) => {
    focusedFieldRef.current = field;
  }, []);

  const onFieldBlur = useCallback(
    (field: DraftField) => {
      if (focusedFieldRef.current === field) {
        focusedFieldRef.current = null;
      }
      if (dirtyFieldsRef.current.size > 0) {
        void flushDraft(0, { includeTrim: !deferTrimCommitRef.current });
      }
    },
    [flushDraft],
  );

  const commitImmediate = useCallback(
    async (patch: UpdateJobPatch): Promise<JobRecord | null> => {
      let updated: JobRecord | null = null;
      await enqueueMutation(async () => {
        if (!mountedRef.current || isLockedRef.current) return;
        const jobIdAtStart = jobRef.current.id;
        setSavingDraft(true);
        try {
          const res = await api.updateJob(jobIdAtStart, patch);
          if (!mountedRef.current || jobIdRef.current !== jobIdAtStart) return;
          if (res.job) {
            updated = res.job;
            onJobUpdatedRef.current(res.job);
          }
        } catch (e) {
          if (mountedRef.current && jobIdRef.current === jobIdAtStart) {
            onErrorRef.current(e instanceof Error ? e.message : String(e));
          }
        } finally {
          if (mountedRef.current) {
            setSavingDraft(false);
          }
        }
      });
      return updated;
    },
    [enqueueMutation],
  );

  const resetTrimFromJob = useCallback(
    (nextJob: JobRecord) => {
      dirtyFieldsRef.current.delete('trimStartSec');
      dirtyFieldsRef.current.delete('trimEndSec');
      draggingTrimRef.current = false;
      detachDragListeners();
      const next: JobDraftState = {
        ...draftRef.current,
        trimStartSec: nextJob.trimStartSec,
        trimEndSec: nextJob.trimEndSec,
      };
      draftRef.current = next;
      setDraft(next);
      syncDirtyFlags();
    },
    [detachDragListeners, syncDirtyFlags],
  );

  return {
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
    cancelPendingTrim,
    discardDraft,
    prepareForVideoReplace,
    resetTrimFromJob,
    resetTrimFromCurrentJob,
    flushDraft,
  };
}
