import { useCallback, useEffect, useRef, useState } from 'react';
import {
  createRecipeForPreset,
  deriveRecipeFromLegacyJob,
  legacyFieldsFromRecipe,
  type ReplicationRecipe,
} from '../../../shared/recipe.ts';
import type { EditBox, JobRecord } from '../../../shared/types.ts';
import { api } from '../api.ts';
import type { LauncherPresetId } from '../components/ScenarioLauncher.tsx';
import { computeUploadPreflight, hasJobAnchorAsset, hasJobDeliverables } from './useJobDraft.ts';

interface UseRecipeActionsParams {
  job: JobRecord;
  disabled: boolean;
  onJobUpdated: (job: JobRecord) => void;
  onError: (msg: string) => void;
  onSimpleChange: (simple: boolean) => void;
  confirmSwitch?: (message: string) => Promise<boolean>;
}

function sanitizeRecipeRefs(recipe: ReplicationRecipe, job: JobRecord): ReplicationRecipe {
  const validIds = new Set(
    (job.assets ?? [])
      .filter((a) => a.role === 'layer_ref_image' || a.role === 'person_image')
      .map((a) => a.id),
  );
  const next = structuredClone(recipe);
  for (const layer of next.layers) {
    layer.refAssetIds = layer.refAssetIds.filter((id) => validIds.has(id));
  }
  return next;
}

function needsDestructiveConfirm(job: JobRecord): boolean {
  return Boolean(job.plan || hasJobDeliverables(job) || hasJobAnchorAsset(job));
}

export function useRecipeActions({
  job,
  disabled,
  onJobUpdated,
  onError,
  onSimpleChange,
  confirmSwitch,
}: UseRecipeActionsParams) {
  const [uploadingLayerId, setUploadingLayerId] = useState<string | null>(null);
  const [savingRecipe, setSavingRecipe] = useState(false);

  const jobRef = useRef(job);
  jobRef.current = job;
  const mountedRef = useRef(true);
  const inFlightRef = useRef<Promise<unknown>>(Promise.resolve());
  const uploadAbortRef = useRef<AbortController | null>(null);
  const onJobUpdatedRef = useRef(onJobUpdated);
  onJobUpdatedRef.current = onJobUpdated;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      uploadAbortRef.current?.abort();
      uploadAbortRef.current = null;
    };
  }, []);

  const activeRecipe: ReplicationRecipe = deriveRecipeFromLegacyJob(job);

  const enqueue = useCallback(<T,>(fn: () => Promise<T>): Promise<T> => {
    const run = inFlightRef.current.then(fn, fn);
    inFlightRef.current = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }, []);

  const confirmDestructiveIfNeeded = useCallback(
    async (actionLabel: string): Promise<boolean> => {
      const current = jobRef.current;
      if (!needsDestructiveConfirm(current) || !confirmSwitch) return true;
      const startJobId = current.id;
      const ok = await confirmSwitch(
        `${actionLabel}会清空当前已有分析计划、成片或定妆照（并关闭已打开的 Studio），确定继续吗？`,
      );
      if (!ok || !mountedRef.current || jobRef.current.id !== startJobId) return false;
      return true;
    },
    [confirmSwitch],
  );

  const persistRecipe = useCallback(
    async (next: ReplicationRecipe, opts?: { skipConfirm?: boolean; actionLabel?: string }): Promise<JobRecord | null> => {
      if (disabled) return null;
      if (!opts?.skipConfirm) {
        const ok = await confirmDestructiveIfNeeded(opts?.actionLabel ?? '修改替换方案');
        if (!ok) return null;
      }
      return enqueue(async () => {
        const current = jobRef.current;
        const jobIdAtStart = current.id;
        if (!mountedRef.current) return null;
        setSavingRecipe(true);
        onErrorRef.current('');
        try {
          const clean = sanitizeRecipeRefs(next, current);
          const synced = legacyFieldsFromRecipe(clean);
          const isSourceEdit = synced.anchorStrategy === 'source_edit';
          const patch = isSourceEdit
            ? {
                recipe: clean,
                anchorStrategy: 'source_edit' as const,
                editTarget: synced.editTarget,
                voiceMode: 'native_host' as const,
                editBox: synced.primaryLayer?.editBox ?? null,
              }
            : {
                recipe: clean,
                anchorStrategy: synced.anchorStrategy,
              };
          const { job: updated } = await api.updateJob(jobIdAtStart, patch);
          if (!mountedRef.current || jobRef.current.id !== jobIdAtStart) return null;
          jobRef.current = updated;
          onJobUpdatedRef.current(updated);
          return updated;
        } catch (err) {
          if (mountedRef.current && jobRef.current.id === jobIdAtStart) {
            onErrorRef.current(err instanceof Error ? err.message : String(err));
          }
          return null;
        } finally {
          if (mountedRef.current) setSavingRecipe(false);
        }
      });
    },
    [confirmDestructiveIfNeeded, disabled, enqueue],
  );

  const selectScenarioPreset = useCallback(
    async (preset: LauncherPresetId): Promise<void> => {
      if (disabled) return;
      const current = jobRef.current;
      if (current.recipe?.preset === preset) return;
      if (needsDestructiveConfirm(current)) {
        const ok = await confirmDestructiveIfNeeded('切换创作场景');
        if (!ok) return;
      }
      const latest = jobRef.current;
      const next = createRecipeForPreset(preset);
      const existingPerson = latest.assets?.find((a) => a.role === 'person_image');
      if (existingPerson && (preset === 'portrait_swap' || preset === 'portrait_and_product') && next.layers[0]) {
        next.layers[0].refAssetIds = [existingPerson.id];
      }
      const updated = await persistRecipe(next, { skipConfirm: true });
      if (updated && mountedRef.current) {
        onSimpleChange(preset === 'portrait_swap');
      }
    },
    [confirmDestructiveIfNeeded, disabled, onSimpleChange, persistRecipe],
  );

  const uploadLayerImage = useCallback(
    async (layerId: string, file: File): Promise<void> => {
      if (disabled) return;
      const preflight = computeUploadPreflight('person_image', file);
      if (preflight.error) {
        onErrorRef.current(preflight.error);
        return;
      }
      const ok = await confirmDestructiveIfNeeded('上传图层参考图');
      if (!ok) return;
      await enqueue(async () => {
        const current = jobRef.current;
        const jobIdAtStart = current.id;
        if (!mountedRef.current) return;
        const ac = new AbortController();
        uploadAbortRef.current?.abort();
        uploadAbortRef.current = ac;
        setUploadingLayerId(layerId);
        onErrorRef.current('');
        try {
          const { job: updated } = await api.uploadAsset(jobIdAtStart, 'layer_ref_image', file, {
            layerId,
            revision: current.updatedAt,
            signal: ac.signal,
          });
          if (!mountedRef.current || ac.signal.aborted || jobRef.current.id !== jobIdAtStart) return;
          jobRef.current = updated;
          onJobUpdatedRef.current(updated);
        } catch (err) {
          if (!ac.signal.aborted && mountedRef.current && jobRef.current.id === jobIdAtStart) {
            onErrorRef.current(err instanceof Error ? err.message : String(err));
          }
        } finally {
          if (uploadAbortRef.current === ac) uploadAbortRef.current = null;
          if (mountedRef.current) setUploadingLayerId(null);
        }
      });
    },
    [confirmDestructiveIfNeeded, disabled, enqueue],
  );

  const deleteLayerAsset = useCallback(
    async (assetId: string): Promise<void> => {
      if (disabled) return;
      const ok = await confirmDestructiveIfNeeded('移除图层参考图');
      if (!ok) return;
      await enqueue(async () => {
        const current = jobRef.current;
        const jobIdAtStart = current.id;
        if (!mountedRef.current) return;
        setSavingRecipe(true);
        onErrorRef.current('');
        try {
          const { job: updated } = await api.deleteAsset(jobIdAtStart, assetId);
          if (!mountedRef.current || jobRef.current.id !== jobIdAtStart) return;
          jobRef.current = updated;
          onJobUpdatedRef.current(updated);
        } catch (err) {
          if (mountedRef.current && jobRef.current.id === jobIdAtStart) {
            onErrorRef.current(err instanceof Error ? err.message : String(err));
          }
        } finally {
          if (mountedRef.current) setSavingRecipe(false);
        }
      });
    },
    [confirmDestructiveIfNeeded, disabled, enqueue],
  );

  const saveLayerBox = useCallback(
    async (layerId: string, box: EditBox | null): Promise<boolean> => {
      const ok = await confirmDestructiveIfNeeded('更新多主体框选');
      if (!ok) return false;
      const current = jobRef.current;
      const next = structuredClone(deriveRecipeFromLegacyJob(current));
      const target = next.layers.find((l) => l.id === layerId);
      if (!target) return false;
      if (box) target.editBox = box;
      else delete target.editBox;
      return Boolean(await persistRecipe(next, { skipConfirm: true }));
    },
    [confirmDestructiveIfNeeded, persistRecipe],
  );

  return {
    activeRecipe,
    uploadingLayerId,
    savingRecipe,
    isRecipeBusy: savingRecipe || Boolean(uploadingLayerId),
    persistRecipe,
    selectScenarioPreset,
    uploadLayerImage,
    deleteLayerAsset,
    saveLayerBox,
  };
}
