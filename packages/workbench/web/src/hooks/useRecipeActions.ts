import { useCallback, useEffect, useRef, useState } from 'react';
import {
  createRecipeForPreset,
  deriveRecipeFromLegacyJob,
  legacyFieldsFromRecipe,
  type ReplicationRecipe,
} from '../../../shared/recipe.ts';
import { selectionContext, type EditBox, type JobRecord } from '../../../shared/types.ts';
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
  const [uploadingBgm, setUploadingBgm] = useState(false);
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

  const enqueue = useCallback(async <T,>(
    actionLabel: string,
    fn: (current: JobRecord, context: string) => Promise<T>,
  ): Promise<T | null> => {
    const current = jobRef.current;
    const context = selectionContext(current);
    if (needsDestructiveConfirm(current) && confirmSwitch) {
      const ok = await confirmSwitch(
        `${actionLabel}会清空当前已有分析计划、成片或定妆照（并关闭已打开的 Studio），确定继续吗？`,
      );
      if (!ok) return null;
    }
    // A dialog or an earlier write may outlive the selection that initiated this action.
    const run = inFlightRef.current.then(() => {
      if (!mountedRef.current || current.id !== jobRef.current.id) return null;
      if (context !== selectionContext(jobRef.current)) {
        onErrorRef.current('任务已更新，请核对替换方案后重试。');
        return null;
      }
      return fn(current, context);
    });
    inFlightRef.current = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }, [confirmSwitch]);

  const persistRecipe = useCallback(
    async (
      next: ReplicationRecipe,
      actionLabel = '修改替换方案',
      overrideVoiceMode?: 'native_host' | 'clone_narration',
    ): Promise<JobRecord | null> => {
      if (disabled) return null;
      return enqueue(actionLabel, async (current, context) => {
        const jobIdAtStart = current.id;
        setSavingRecipe(true);
        onErrorRef.current('');
        try {
          const clean = sanitizeRecipeRefs(next, current);
          const synced = legacyFieldsFromRecipe(clean);
          const isSourceEdit = synced.anchorStrategy === 'source_edit';
          const forceNativeHost = isSourceEdit && clean.audioMix.mode === 'keep_original';
          const patch = isSourceEdit
            ? {
                recipe: clean,
                anchorStrategy: 'source_edit' as const,
                editTarget: synced.editTarget,
                ...(forceNativeHost ? { voiceMode: 'native_host' as const } : overrideVoiceMode ? { voiceMode: overrideVoiceMode } : {}),
                editBox: synced.primaryLayer?.editBox ?? null,
                selectionContext: context,
              }
            : {
                recipe: clean,
                selectionContext: context,
                anchorStrategy: current.anchorStrategy !== 'source_edit' ? current.anchorStrategy : synced.anchorStrategy,
                ...(overrideVoiceMode ? { voiceMode: overrideVoiceMode } : {}),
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
    [disabled, enqueue],
  );

  const selectScenarioPreset = useCallback(
    async (preset: LauncherPresetId): Promise<void> => {
      if (disabled) return;
      const current = jobRef.current;
      if (current.recipe?.preset === preset) return;
      const next = createRecipeForPreset(preset);
      const existingPerson = current.assets?.find((a) => a.role === 'person_image');
      if (existingPerson && (preset === 'portrait_swap' || preset === 'portrait_and_product') && next.layers[0]) {
        next.layers[0].refAssetIds = [existingPerson.id];
      }
      const updated = await persistRecipe(
        next,
        '切换创作场景',
        preset === 'overseas_dub' ? 'clone_narration' : undefined,
      );
      if (updated && mountedRef.current && current.id === jobRef.current.id) {
        onSimpleChange(preset === 'portrait_swap');
      }
    },
    [disabled, onSimpleChange, persistRecipe],
  );

  const uploadLayerImage = useCallback(
    async (layerId: string, file: File): Promise<void> => {
      if (disabled) return;
      const preflight = computeUploadPreflight('person_image', file);
      if (preflight.error) {
        onErrorRef.current(preflight.error);
        return;
      }
      await enqueue('上传图层参考图', async (current) => {
        const jobIdAtStart = current.id;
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
    [disabled, enqueue],
  );

  const deleteLayerAsset = useCallback(
    async (assetId: string): Promise<void> => {
      if (disabled) return;
      await enqueue('移除图层参考图', async (current) => {
        const jobIdAtStart = current.id;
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
    [disabled, enqueue],
  );

  const saveLayerBox = useCallback(
    async (layerId: string, box: EditBox | null): Promise<boolean> => {
      const current = jobRef.current;
      const next = structuredClone(deriveRecipeFromLegacyJob(current));
      const target = next.layers.find((l) => l.id === layerId);
      if (!target) return false;
      if (box) target.editBox = box;
      else delete target.editBox;
      return Boolean(await persistRecipe(next, '更新多主体框选'));
    },
    [persistRecipe],
  );

  const uploadCustomBgm = useCallback(
    async (file: File): Promise<void> => {
      if (disabled) return;
      const preflight = computeUploadPreflight('ref_audio', file);
      if (preflight.error) {
        onErrorRef.current(preflight.error);
        return;
      }
      await enqueue('上传自定义 BGM', async (current) => {
        const jobIdAtStart = current.id;
        const ac = new AbortController();
        uploadAbortRef.current?.abort();
        uploadAbortRef.current = ac;
        setUploadingBgm(true);
        onErrorRef.current('');
        let uploadedAssetId: string | null = null;
        try {
          const { asset, job: afterUpload } = await api.uploadAsset(jobIdAtStart, 'bgm_audio', file, {
            revision: current.updatedAt,
            signal: ac.signal,
          });
          uploadedAssetId = asset.id;
          if (!mountedRef.current || ac.signal.aborted || jobRef.current.id !== jobIdAtStart) {
            void api.deleteAsset(jobIdAtStart, asset.id).catch(() => undefined);
            return;
          }
          const nextRecipe = structuredClone(deriveRecipeFromLegacyJob(afterUpload));
          nextRecipe.audioMix.customBgmAssetId = asset.id;
          nextRecipe.audioMix.mode = 'custom_bgm';
          const { job: updated } = await api.updateJob(jobIdAtStart, {
            recipe: nextRecipe,
            selectionContext: selectionContext(afterUpload),
            anchorStrategy: afterUpload.anchorStrategy,
          });
          if (!mountedRef.current || ac.signal.aborted || jobRef.current.id !== jobIdAtStart) return;
          uploadedAssetId = null;
          jobRef.current = updated;
          onJobUpdatedRef.current(updated);
        } catch (err) {
          if (uploadedAssetId) {
            void api.deleteAsset(jobIdAtStart, uploadedAssetId).catch(() => undefined);
          }
          if (!ac.signal.aborted && mountedRef.current && jobRef.current.id === jobIdAtStart) {
            onErrorRef.current(err instanceof Error ? err.message : String(err));
          }
        } finally {
          if (uploadAbortRef.current === ac) uploadAbortRef.current = null;
          if (mountedRef.current) setUploadingBgm(false);
        }
      });
    },
    [disabled, enqueue],
  );

  return {
    activeRecipe,
    uploadingLayerId,
    uploadingBgm,
    savingRecipe,
    isRecipeBusy: savingRecipe || Boolean(uploadingLayerId) || uploadingBgm,
    persistRecipe,
    selectScenarioPreset,
    uploadLayerImage,
    uploadCustomBgm,
    deleteLayerAsset,
    saveLayerBox,
  };
}
