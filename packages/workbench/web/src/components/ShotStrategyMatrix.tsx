import { useEffect, useId, useRef, useState } from 'react';
import {
  buildHybridWindowPlan,
  type ShotSpanInput,
} from '../../../shared/hybrid-plan.ts';
import {
  deriveRecipeFromLegacyJob,
  type ReplicationRecipe,
  type ShotPolicy,
} from '../../../shared/recipe.ts';
import type { JobRecord } from '../../../shared/types.ts';
import { api, isAbortError } from '../api.ts';
import { computeUploadPreflight } from '../hooks/useJobDraft.ts';
import './ScenarioLauncher.css';

interface Props {
  job: JobRecord;
  shots: ShotSpanInput[];
  sourceDurationSec: number;
  disabled?: boolean;
  onJobUpdated: (job: JobRecord) => void;
  onError: (msg: string) => void;
  onBusyChange?: (busy: boolean) => void;
}

const SHOT_POLICY_OPTIONS: ReadonlyArray<{ value: ShotPolicy; label: string }> = [
  { value: 'local_edit', label: '局部替换（按窗口计费）' },
  { value: 'keep_original', label: '原样保留（0 费）' },
  { value: 'user_broll_replace', label: '替换实拍素材（0 费）' },
  { value: 'ai_reshoot', label: 'AI 重拍（改景/改口播）' },
];

const VIDEO_ACCEPT = '.mp4,.mov,.webm,.mkv,.m4v,video/*';

function validateBrollFile(file: File): { ok: boolean; error?: string } {
  const preflight = computeUploadPreflight('ref_video', file);
  if (!preflight.ok) return preflight;
  const mime = typeof file.type === 'string' ? file.type.trim().toLowerCase() : '';
  if (mime && !mime.startsWith('video/') && mime !== 'application/octet-stream') {
    return { ok: false, error: `不支持的视频 MIME 类型「${file.type}」，请选择视频文件。` };
  }
  return { ok: true };
}

function fmtSec(n: number): string {
  return `${n.toFixed(1)}s`;
}

export function ShotStrategyMatrix({
  job,
  shots,
  sourceDurationSec,
  disabled = false,
  onJobUpdated,
  onError,
  onBusyChange,
}: Props) {
  const baseId = useId();
  const [busyShot, setBusyShot] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);
  const jobRef = useRef(job);
  jobRef.current = job;
  const mountedRef = useRef(true);
  const jobIdRef = useRef(job.id);
  jobIdRef.current = job.id;
  const sessionRef = useRef(0);
  const uploadAbortRef = useRef<AbortController | null>(null);
  const queueRef = useRef<Promise<void>>(Promise.resolve());
  const pendingRef = useRef(0);
  const reportedBusyRef = useRef(false);
  const onBusyChangeRef = useRef(onBusyChange);
  onBusyChangeRef.current = onBusyChange;

  useEffect(() => {
    mountedRef.current = true;
    setSaving(false);
    setBusyShot(null);
    return () => {
      mountedRef.current = false;
      sessionRef.current += 1;
      uploadAbortRef.current?.abort();
      uploadAbortRef.current = null;
      pendingRef.current = 0;
      if (reportedBusyRef.current) {
        reportedBusyRef.current = false;
        onBusyChangeRef.current?.(false);
      }
    };
  }, [job.id]);

  const recipe: ReplicationRecipe = deriveRecipeFromLegacyJob(job);
  const hybridPlan = buildHybridWindowPlan(shots, recipe.shotPolicies, sourceDurationSec, {
    tailLockAfterShot: recipe.tailLockAfterShot,
  });
  const brollAssets = (job.assets ?? []).filter((a) => a.role === 'broll_video');
  const assetById = new Map(brollAssets.map((a) => [a.id, a]));
  const groupById = new Map(hybridPlan.windowGroups.map((g) => [g.id, g]));

  const enqueueTask = (fn: (startJobId: string, startSession: number) => Promise<void>) => {
    const startJobId = jobRef.current.id;
    const startSession = sessionRef.current;
    const run = queueRef.current.then(async () => {
      if (!mountedRef.current || jobIdRef.current !== startJobId || sessionRef.current !== startSession) return;
      pendingRef.current += 1;
      setSaving(true);
      if (!reportedBusyRef.current) {
        reportedBusyRef.current = true;
        onBusyChangeRef.current?.(true);
      }
      try {
        await fn(startJobId, startSession);
      } finally {
        if (jobIdRef.current === startJobId && sessionRef.current === startSession) {
          pendingRef.current = Math.max(0, pendingRef.current - 1);
          if (mountedRef.current && pendingRef.current === 0) {
            setSaving(false);
            if (reportedBusyRef.current) {
              reportedBusyRef.current = false;
              onBusyChangeRef.current?.(false);
            }
          }
        }
      }
    });
    queueRef.current = run;
  };

  const enqueueRecipeSave = (mutator: (draft: ReplicationRecipe) => void) => {
    enqueueTask(async (startJobId) => {
      try {
        const latest = jobRef.current;
        const next = structuredClone(deriveRecipeFromLegacyJob(latest));
        mutator(next);
        const { job: updated } = await api.updateJob(startJobId, {
          recipe: next,
          anchorStrategy: latest.anchorStrategy,
        });
        if (mountedRef.current && jobIdRef.current === startJobId) {
          jobRef.current = updated;
          onJobUpdated(updated);
        }
      } catch (err) {
        if (mountedRef.current && jobIdRef.current === startJobId) {
          onError(err instanceof Error ? err.message : String(err));
        }
      }
    });
  };

  const setShotPolicy = (shotIndex: number, policy: ShotPolicy) => {
    enqueueRecipeSave((draft) => {
      const list = [...(draft.shotPolicies ?? [])];
      const existingIdx = list.findIndex((p) => p.shotIndex === shotIndex);
      const prev = existingIdx >= 0 ? list[existingIdx]! : undefined;
      const updated = {
        shotIndex,
        policy,
        ...(prev?.activeLayerIds?.length ? { activeLayerIds: prev.activeLayerIds } : {}),
        ...(policy === 'user_broll_replace' && prev?.brollAssetId ? { brollAssetId: prev.brollAssetId } : {}),
        ...(prev?.promptOverride ? { promptOverride: prev.promptOverride } : {}),
        ...(prev?.hookText ? { hookText: prev.hookText } : {}),
      };
      if (existingIdx >= 0) list[existingIdx] = updated;
      else list.push(updated);
      list.sort((a, b) => a.shotIndex - b.shotIndex);
      draft.shotPolicies = list;
    });
  };

  const handleUploadBroll = (shotIndex: number, file: File) => {
    if (disabled) return;
    const preflight = validateBrollFile(file);
    if (!preflight.ok) {
      onError(preflight.error ?? '无效的视频文件，请重新选择。');
      return;
    }
    enqueueTask(async (startJobId, startSession) => {
      const startJob = jobRef.current;
      const prevPolicy = startJob.recipe?.shotPolicies?.find((p) => p.shotIndex === shotIndex);
      const prevBrollAssetId = prevPolicy?.brollAssetId;
      const controller = new AbortController();
      uploadAbortRef.current = controller;
      setBusyShot(shotIndex);
      onError('');
      let uploadedAssetId: string | null = null;
      try {
        const { asset, job: afterUpload } = await api.uploadAsset(startJobId, 'broll_video', file, {
          revision: startJob.updatedAt,
          signal: controller.signal,
        });
        uploadedAssetId = asset.id;
        if (!mountedRef.current || controller.signal.aborted || jobIdRef.current !== startJobId || sessionRef.current !== startSession) {
          void api.deleteAsset(startJobId, asset.id).catch(() => undefined);
          return;
        }
        const next = structuredClone(deriveRecipeFromLegacyJob(afterUpload));
        const list = [...(next.shotPolicies ?? [])];
        const existingIdx = list.findIndex((p) => p.shotIndex === shotIndex);
        const existing = existingIdx >= 0 ? list[existingIdx]! : undefined;
        const row = {
          shotIndex,
          policy: 'user_broll_replace' as const,
          ...(existing?.activeLayerIds?.length ? { activeLayerIds: existing.activeLayerIds } : {}),
          brollAssetId: asset.id,
          ...(existing?.promptOverride ? { promptOverride: existing.promptOverride } : {}),
          ...(existing?.hookText ? { hookText: existing.hookText } : {}),
        };
        if (existingIdx >= 0) list[existingIdx] = row;
        else list.push(row);
        list.sort((a, b) => a.shotIndex - b.shotIndex);
        next.shotPolicies = list;
        const { job: updated } = await api.updateJob(startJobId, {
          recipe: next,
          anchorStrategy: afterUpload.anchorStrategy,
        });
        uploadedAssetId = null;
        let finalJob = updated;
        const stillUsed = (updated.recipe?.shotPolicies ?? []).some(
          (p) => p.shotIndex !== shotIndex && p.brollAssetId === prevBrollAssetId,
        );
        if (prevBrollAssetId && prevBrollAssetId !== asset.id && !stillUsed) {
          try {
            const deleted = await api.deleteAsset(startJobId, prevBrollAssetId);
            finalJob = deleted.job;
          } catch {
            // Non-blocking cleanup of superseded B-roll asset
          }
        }
        if (mountedRef.current && jobIdRef.current === startJobId && sessionRef.current === startSession) {
          jobRef.current = finalJob;
          onJobUpdated(finalJob);
        }
      } catch (err) {
        if (uploadedAssetId) {
          void api.deleteAsset(startJobId, uploadedAssetId).catch(() => undefined);
        }
        if (isAbortError(err) || controller.signal.aborted) {
          return;
        }
        if (mountedRef.current && jobIdRef.current === startJobId && sessionRef.current === startSession) {
          onError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (uploadAbortRef.current === controller) {
          uploadAbortRef.current = null;
        }
        if (mountedRef.current && jobIdRef.current === startJobId && sessionRef.current === startSession) {
          setBusyShot(null);
        }
      }
    });
  };

  const handleClearBroll = (shotIndex: number, assetId: string) => {
    enqueueTask(async (startJobId, startSession) => {
      setBusyShot(shotIndex);
      onError('');
      try {
        const { job: afterDelete } = await api.deleteAsset(startJobId, assetId);
        if (!mountedRef.current || jobIdRef.current !== startJobId || sessionRef.current !== startSession) return;
        // Apply deletion result immediately so a subsequent PATCH error never leaves a ghost asset.
        jobRef.current = afterDelete;
        onJobUpdated(afterDelete);
        const next = structuredClone(deriveRecipeFromLegacyJob(afterDelete));
        next.shotPolicies = (next.shotPolicies ?? []).map((p) =>
          p.shotIndex === shotIndex
            ? {
                shotIndex: p.shotIndex,
                policy: p.policy,
                ...(p.activeLayerIds?.length ? { activeLayerIds: p.activeLayerIds } : {}),
                ...(p.promptOverride ? { promptOverride: p.promptOverride } : {}),
                ...(p.hookText ? { hookText: p.hookText } : {}),
              }
            : p,
        );
        const { job: updated } = await api.updateJob(startJobId, {
          recipe: next,
          anchorStrategy: afterDelete.anchorStrategy,
        });
        if (mountedRef.current && jobIdRef.current === startJobId && sessionRef.current === startSession) {
          jobRef.current = updated;
          onJobUpdated(updated);
        }
      } catch (err) {
        if (mountedRef.current && jobIdRef.current === startJobId && sessionRef.current === startSession) {
          onError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (mountedRef.current && jobIdRef.current === startJobId && sessionRef.current === startSession) {
          setBusyShot(null);
        }
      }
    });
  };

  if (shots.length === 0) return null;
  const controlsDisabled = disabled || saving || busyShot !== null;

  return (
    <section
      className="wb-card"
      aria-label="按镜头混合编排策略"
      style={{ display: 'flex', flexDirection: 'column', gap: 10 }}
    >
      <div className="wb-row" style={{ justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
        <strong>按镜头混合编排（突破 15s 切点分段）</strong>
        <div className="wb-row" style={{ gap: 6, flexWrap: 'wrap' }}>
          <span className="wb-badge wb-badge-accent">
            局部编辑窗口 {hybridPlan.estimatedLocalEditCalls} 段
          </span>
          {hybridPlan.zeroFeeShotCount > 0 && (
            <span className="wb-badge wb-badge-ok">
              零编辑费 {hybridPlan.zeroFeeShotCount} 镜
            </span>
          )}
        </div>
      </div>

      {hybridPlan.consistencyHint && (
        <div className="wb-muted" style={{ fontSize: 12 }}>
          {hybridPlan.consistencyHint}
        </div>
      )}

      {hybridPlan.warnings.map((w) => (
        <div key={w} className="wb-alert-warn" role="status">
          {w}
        </div>
      ))}

      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {hybridPlan.entries.map((entry) => {
          const group = entry.windowGroupId ? groupById.get(entry.windowGroupId) : undefined;
          const brollAsset = entry.brollAssetId ? assetById.get(entry.brollAssetId) : undefined;
          const shotPolicySpec = recipe.shotPolicies?.find((p) => p.shotIndex === entry.shotIndex);
          const hookOverrideLabel = shotPolicySpec?.hookText || shotPolicySpec?.promptOverride;
          const selectId = `${baseId}-shot-${entry.shotIndex}-policy`;
          const fileId = `${baseId}-shot-${entry.shotIndex}-broll`;
          return (
            <div
              key={entry.shotIndex}
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: 6,
                padding: '10px 12px',
                borderRadius: 8,
                border: '1px solid var(--border)',
                background: 'var(--bg-2)',
              }}
            >
              <div className="wb-row" style={{ justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                <div className="wb-row" style={{ gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                  <strong style={{ fontSize: 13 }}>
                    镜 {entry.shotIndex + 1} · {fmtSec(entry.fromSec)}–{fmtSec(entry.toSec)}（{fmtSec(entry.durationSec)}）
                  </strong>
                  {entry.speakingOnCamera && <span className="wb-badge wb-badge-warn">正面口播</span>}
                  {group && <span className="wb-badge wb-badge-muted">编辑段 {group.id}</span>}
                  {hookOverrideLabel && (
                    <span className="wb-badge wb-badge-accent" title={shotPolicySpec?.promptOverride || shotPolicySpec?.hookText}>
                      钩子覆盖：{hookOverrideLabel.slice(0, 24)}{hookOverrideLabel.length > 24 ? '…' : ''}
                    </span>
                  )}
                </div>
                <label className="wb-row" style={{ gap: 6, alignItems: 'center' }} htmlFor={selectId}>
                  <span className="wb-muted" style={{ fontSize: 12 }}>策略</span>
                  <select
                    id={selectId}
                    name={`shotPolicy-${entry.shotIndex}`}
                    className="wb-select"
                    value={entry.policy}
                    disabled={controlsDisabled}
                    onChange={(e) => setShotPolicy(entry.shotIndex, e.target.value as ShotPolicy)}
                  >
                    {SHOT_POLICY_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              {group?.paddingNote && group.shotIndices[0] === entry.shotIndex && (
                <div className="wb-muted" style={{ fontSize: 12 }}>
                  自动上下文补齐：{group.paddingNote}
                </div>
              )}

              {entry.policy === 'user_broll_replace' && (
                <div className="wb-row" style={{ gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                  <span className="wb-file-btn-wrap">
                    <input
                      id={fileId}
                      name={`brollVideo-${entry.shotIndex}`}
                      type="file"
                      accept={VIDEO_ACCEPT}
                      disabled={controlsDisabled}
                      style={{
                        position: 'absolute',
                        width: 1,
                        height: 1,
                        opacity: 0,
                        overflow: 'hidden',
                        pointerEvents: 'none',
                      }}
                      onChange={(e) => {
                        const file = e.target.files?.[0];
                        e.target.value = '';
                        if (file) handleUploadBroll(entry.shotIndex, file);
                      }}
                    />
                    <label
                      htmlFor={fileId}
                      aria-disabled={controlsDisabled}
                      className={`wb-btn wb-btn-sm${controlsDisabled ? ' disabled' : ''}`}
                      style={{ cursor: controlsDisabled ? 'not-allowed' : 'pointer' }}
                    >
                      {busyShot === entry.shotIndex
                        ? '上传校验中...'
                        : brollAsset
                          ? '更换实拍素材'
                          : '+ 上传实拍视频（0 费）'}
                    </label>
                  </span>
                  {brollAsset && (
                    <span className="wb-badge wb-badge-muted" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                      {brollAsset.filename}
                      <button
                        type="button"
                        className="wb-alert-close"
                        aria-label={`移除实拍素材 ${brollAsset.filename}`}
                        disabled={controlsDisabled}
                        onClick={() => handleClearBroll(entry.shotIndex, brollAsset.id)}
                      >
                        ×
                      </button>
                    </span>
                  )}
                  {!brollAsset && (
                    <span className="wb-muted" style={{ fontSize: 12 }}>
                      上传后将按本镜 {fmtSec(entry.durationSec)} 时长与画幅裁剪对齐。
                    </span>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>

      <p className="wb-muted" style={{ margin: 0, fontSize: 12 }}>
        说明：按镜头混合策略与实拍 B-roll 素材会持久化保存至任务配方；超过 15 秒的原片将按切点自动聚类为多段窗口并在步骤②逐段核价与提交。
      </p>
    </section>
  );
}
