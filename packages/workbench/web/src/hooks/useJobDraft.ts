import { useCallback, useEffect, useRef, useState } from 'react';
import type { JobModels, JobRecord } from '../../../shared/types.ts';
import { api } from '../api.ts';

export type DraftField =
  | 'topic'
  | 'refAudioText'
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
  trimStartSec: number;
  trimEndSec: number;
  models: JobModels;
}

type UpdateJobPatch = Parameters<typeof api.updateJob>[1];

function draftFromJob(job: JobRecord): JobDraftState {
  return {
    topic: job.topic,
    refAudioText: job.refAudioText,
    trimStartSec: job.trimStartSec,
    trimEndSec: job.trimEndSec,
    models: { ...job.models },
  };
}

interface UseJobDraftOptions {
  job: JobRecord;
  isLocked: boolean;
  onJobUpdated: (job: JobRecord) => void;
  onError: (msg: string) => void;
}

export function useJobDraft({ job, isLocked, onJobUpdated, onError }: UseJobDraftOptions) {
  const [draft, setDraft] = useState<JobDraftState>(() => draftFromJob(job));
  const [isDirty, setIsDirty] = useState(false);
  const [savingDraft, setSavingDraft] = useState(false);

  const draftRef = useRef<JobDraftState>(draft);
  const jobRef = useRef<JobRecord>(job);
  const isLockedRef = useRef<boolean>(isLocked);
  const onJobUpdatedRef = useRef(onJobUpdated);
  const onErrorRef = useRef(onError);

  const prevJobIdRef = useRef<string>(job.id);
  const dirtyFieldsRef = useRef<Set<DraftField>>(new Set());
  const focusedFieldRef = useRef<DraftField | null>(null);
  const draggingTrimRef = useRef<boolean>(false);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const debounceTimerRef = useRef<number | null>(null);
  const inFlightRef = useRef<Promise<void>>(Promise.resolve());

  jobRef.current = job;
  isLockedRef.current = isLocked;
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

  // Sync incoming server job updates without clobbering dirty, focused, or actively dragged fields
  useEffect(() => {
    if (job.id !== prevJobIdRef.current) {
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
  }, [job, clearDebounce, detachDragListeners]);

  useEffect(() => {
    return () => {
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

  const flushDraft = useCallback(async (pass = 0): Promise<boolean> => {
    clearDebounce();
    let ok = true;

    await enqueueMutation(async () => {
      if (isLockedRef.current) return;
      const dirty = dirtyFieldsRef.current;
      if (dirty.size === 0) return;

      const currentJob = jobRef.current;
      const snap = draftRef.current;
      const fieldsToSend = new Set(dirty);
      const patch: UpdateJobPatch = {};

      if (fieldsToSend.has('topic')) {
        patch.topic = snap.topic;
        patch.title = snap.topic.trim() || currentJob.title;
      }
      if (fieldsToSend.has('refAudioText')) {
        patch.refAudioText = snap.refAudioText;
      }
      if (fieldsToSend.has('trimStartSec') || fieldsToSend.has('trimEndSec')) {
        patch.trimStartSec = snap.trimStartSec;
        patch.trimEndSec = snap.trimEndSec;
      }
      if (
        fieldsToSend.has('models.llm') ||
        fieldsToSend.has('models.image') ||
        fieldsToSend.has('models.video') ||
        fieldsToSend.has('models.videoResolution') ||
        fieldsToSend.has('models.tts')
      ) {
        patch.models = { ...snap.models };
      }

      if (Object.keys(patch).length === 0) return;

      setSavingDraft(true);
      try {
        const res = await api.updateJob(currentJob.id, patch);
        // Only clear dirty flags for fields whose local value still matches what was sent
        const latest = draftRef.current;
        if (fieldsToSend.has('topic') && latest.topic === snap.topic) {
          dirty.delete('topic');
        }
        if (fieldsToSend.has('refAudioText') && latest.refAudioText === snap.refAudioText) {
          dirty.delete('refAudioText');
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
        setIsDirty(dirty.size > 0);
        if (res.job) {
          onJobUpdatedRef.current(res.job);
        }
      } catch (e) {
        ok = false;
        onErrorRef.current(e instanceof Error ? e.message : String(e));
      } finally {
        setSavingDraft(false);
      }
    });

    // If user modified a field again while the previous PATCH was in flight, flush with bounded retries
    if (ok && pass < 2 && dirtyFieldsRef.current.size > 0 && !isLockedRef.current && !draggingTrimRef.current) {
      return flushDraft(pass + 1);
    }
    return ok && (isLockedRef.current || dirtyFieldsRef.current.size === 0);
  }, [clearDebounce, enqueueMutation]);

  const scheduleCommit = useCallback(
    (delayMs: number) => {
      clearDebounce();
      debounceTimerRef.current = window.setTimeout(() => {
        debounceTimerRef.current = null;
        void flushDraft();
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
    setIsDirty(dirtyFieldsRef.current.size > 0);
  }, [clearDebounce, detachDragListeners]);

  const prepareForVideoReplace = useCallback(async (): Promise<void> => {
    cancelPendingTrim();
    await inFlightRef.current.catch(() => undefined);
    if (dirtyFieldsRef.current.size > 0 && !isLockedRef.current) {
      await flushDraft();
    }
  }, [cancelPendingTrim, flushDraft]);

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
    setIsDirty(dirtyFieldsRef.current.size > 0);
  }, [detachDragListeners]);

  const setTextField = useCallback(
    (field: 'topic' | 'refAudioText', value: string) => {
      dirtyFieldsRef.current.add(field);
      setIsDirty(true);
      const next: JobDraftState = { ...draftRef.current, [field]: value };
      draftRef.current = next;
      setDraft(next);
      scheduleCommit(500);
    },
    [scheduleCommit],
  );

  const setModelField = useCallback(
    (key: 'llm' | 'image' | 'video' | 'tts', value: string) => {
      dirtyFieldsRef.current.add(`models.${key}` as DraftField);
      setIsDirty(true);
      const next: JobDraftState = {
        ...draftRef.current,
        models: { ...draftRef.current.models, [key]: value },
      };
      draftRef.current = next;
      setDraft(next);
      scheduleCommit(500);
    },
    [scheduleCommit],
  );

  const setVideoResolution = useCallback(
    (videoResolution: JobModels['videoResolution']) => {
      dirtyFieldsRef.current.add('models.videoResolution');
      setIsDirty(true);
      const next: JobDraftState = {
        ...draftRef.current,
        models: { ...draftRef.current.models, videoResolution },
      };
      draftRef.current = next;
      setDraft(next);
      void flushDraft();
    },
    [flushDraft],
  );

  const setTrimRange = useCallback(
    (trimStartSec: number, trimEndSec: number) => {
      dirtyFieldsRef.current.add('trimStartSec');
      dirtyFieldsRef.current.add('trimEndSec');
      setIsDirty(true);
      const next: JobDraftState = {
        ...draftRef.current,
        trimStartSec,
        trimEndSec,
      };
      draftRef.current = next;
      setDraft(next);
      scheduleCommit(300);
    },
    [scheduleCommit],
  );

  const beginTrimDrag = useCallback(() => {
    draggingTrimRef.current = true;
    if (dragCleanupRef.current) return;
    const handleGlobalEnd = () => {
      if (!draggingTrimRef.current) return;
      draggingTrimRef.current = false;
      detachDragListeners();
      if (dirtyFieldsRef.current.has('trimStartSec') || dirtyFieldsRef.current.has('trimEndSec')) {
        void flushDraft();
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
    if (dirtyFieldsRef.current.has('trimStartSec') || dirtyFieldsRef.current.has('trimEndSec')) {
      void flushDraft();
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
        void flushDraft();
      }
    },
    [flushDraft],
  );

  const commitImmediate = useCallback(
    async (patch: UpdateJobPatch): Promise<JobRecord | null> => {
      let updated: JobRecord | null = null;
      await enqueueMutation(async () => {
        if (isLockedRef.current) return;
        setSavingDraft(true);
        try {
          const res = await api.updateJob(jobRef.current.id, patch);
          if (res.job) {
            updated = res.job;
            onJobUpdatedRef.current(res.job);
          }
        } catch (e) {
          onErrorRef.current(e instanceof Error ? e.message : String(e));
        } finally {
          setSavingDraft(false);
        }
      });
      return updated;
    },
    [enqueueMutation],
  );

  const resetTrimFromJob = useCallback((nextJob: JobRecord) => {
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
    setIsDirty(dirtyFieldsRef.current.size > 0);
  }, [detachDragListeners]);

  return {
    draft,
    isDirty,
    savingDraft,
    setTextField,
    setModelField,
    setVideoResolution,
    setTrimRange,
    beginTrimDrag,
    endTrimDrag,
    onFieldFocus,
    onFieldBlur,
    commitImmediate,
    cancelPendingTrim,
    prepareForVideoReplace,
    resetTrimFromJob,
    resetTrimFromCurrentJob,
    flushDraft,
  };
}
