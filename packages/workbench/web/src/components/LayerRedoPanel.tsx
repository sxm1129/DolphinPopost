import { useEffect, useRef, useState } from 'react';
import {
  buildHybridBillableUnits,
  buildHybridWindowPlan,
  isHybridLayeredMux,
  isHybridWindowJob,
  resolveHybridShotSpans,
  resolveHybridWindowLayerIds,
} from '../../../shared/hybrid-plan.ts';
import { LAYER_COLORS, LAYER_KIND_LABELS } from '../../../shared/recipe.ts';
import { productionQuoteKey, type JobRecord, type WorkbenchPublicConfig } from '../../../shared/types.ts';
import { api, type EditConfirmation, type TicketedEdit } from '../api.ts';
import { useConfirmDialog } from './ConfirmDialog.tsx';
import { EditPreflightReview } from './EditPreflightReview.tsx';
import './ScenarioLauncher.css';

interface Props {
  job: JobRecord;
  config?: WorkbenchPublicConfig | null;
  disabled?: boolean;
  onJobUpdated?: (job: JobRecord) => void;
  onGoStep?: (step: 1 | 2 | 3 | 4) => void;
  onError: (msg: string) => void;
}

export function LayerRedoPanel({
  job,
  config = null,
  disabled = false,
  onJobUpdated,
  onGoStep,
  onError,
}: Props) {
  const [redoLayerId, setRedoLayerId] = useState<string | null>(null);
  const [redoHybridUnitId, setRedoHybridUnitId] = useState<string | null>(null);
  const [redoAttempt, setRedoAttempt] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [preflightBusy, setPreflightBusy] = useState(false);
  const [submitError, setSubmitError] = useState('');
  const dialogRef = useRef<HTMLDialogElement>(null);
  const prevFocusRef = useRef<HTMLElement | null>(null);
  const backdropDownRef = useRef(false);
  const mountedRef = useRef(true);
  const jobIdRef = useRef(job.id);
  jobIdRef.current = job.id;
  const confirmDialog = useConfirmDialog();

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const recipe = job.recipe;
  const activeLayer =
    redoLayerId && recipe ? (recipe.layers.find((l) => l.id === redoLayerId) ?? null) : null;
  const hybrid = job.plan ? isHybridWindowJob(job, job.plan) : false;
  const isLayered = Boolean(job.plan && !hybrid && job.plan.layerStrategyResolved === 'layered_mux');
  const hybridPlan =
    hybrid && job.plan && recipe
      ? buildHybridWindowPlan(resolveHybridShotSpans(job.plan), recipe.shotPolicies, job.plan.referenceDurationSec, {
          tailLockAfterShot: recipe.tailLockAfterShot,
        })
      : null;
  const hybridUnits = (() => {
    if (!hybridPlan) return [];
    if (recipe && job.plan && isHybridLayeredMux(job, job.plan)) {
      const visibleLayerIdsByWindow: Record<string, string[]> = {};
      for (const group of hybridPlan.windowGroups) {
        visibleLayerIdsByWindow[group.id] = resolveHybridWindowLayerIds(
          group,
          hybridPlan.entries,
          recipe.layers,
          job.plan.layerTracks,
        );
      }
      return buildHybridBillableUnits(hybridPlan, { layers: recipe.layers, visibleLayerIdsByWindow });
    }
    return buildHybridBillableUnits(hybridPlan);
  })();
  const flaggedRedoUnitIds = new Set<string>([
    ...(job.result?.quality?.basis?.portraitFrames?.crossWindowIdentity?.flaggedUnitIds ?? []),
    ...(job.result?.quality?.issues ?? [])
      .map((i) => i.suggestedRedoUnitId)
      .filter((id): id is string => Boolean(id)),
  ]);
  const activeHybridUnit =
    hybrid && redoHybridUnitId ? (hybridUnits.find((u) => u.id === redoHybridUnitId) ?? null) : null;
  const isActiveHybridPortraitHeadOnly = (() => {
    if (!activeHybridUnit || activeHybridUnit.kind !== 'local_edit' || !recipe) return false;
    if (activeHybridUnit.layerId) {
      const targetLayer = recipe.layers.find((l) => l.id === activeHybridUnit.layerId);
      return targetLayer?.kind === 'person_head';
    }
    const group = hybridPlan?.windowGroups.find((g) => g.id === activeHybridUnit.id);
    const activeIds = group
      ? new Set(
          group.shotIndices.flatMap((idx) => recipe.shotPolicies?.find((p) => p.shotIndex === idx)?.activeLayerIds ?? []),
        )
      : new Set<string>();
    const effectiveLayers =
      activeIds.size > 0 ? recipe.layers.filter((l) => activeIds.has(l.id)) : recipe.layers;
    return effectiveLayers.length > 0 && effectiveLayers.every((l) => l.kind === 'person_head');
  })();
  const modalLayerKey = isLayered && activeLayer ? `layer:${activeLayer.id}` : activeHybridUnit ? `hybrid:${activeHybridUnit.id}` : null;

  useEffect(() => {
    if (redoLayerId && !isLayered) {
      setRedoLayerId(null);
      setSubmitError('');
    }
  }, [redoLayerId, isLayered]);

  useEffect(() => {
    if (redoHybridUnitId && (!hybrid || !activeHybridUnit)) {
      setRedoHybridUnitId(null);
      setSubmitError('');
    }
  }, [redoHybridUnitId, hybrid, activeHybridUnit]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (modalLayerKey) {
      prevFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      if (!dialog.open) {
        if (typeof dialog.showModal === 'function') {
          dialog.showModal();
        } else {
          dialog.setAttribute('open', '');
        }
      }
    } else {
      if (dialog.open) {
        if (typeof dialog.close === 'function') {
          dialog.close();
        } else {
          dialog.removeAttribute('open');
        }
      }
      prevFocusRef.current?.focus();
      prevFocusRef.current = null;
    }
  }, [modalLayerKey]);

  if (job.anchorStrategy !== 'source_edit' || !recipe || (recipe.layers.length < 2 && !hybrid) || !job.plan) {
    return null;
  }

  const artifacts = job.result?.layerArtifacts ?? {};
  const quoteKey = config ? productionQuoteKey(job, config) : '';

  const closeModal = () => {
    if (submitting) return;
    setRedoLayerId(null);
    setRedoHybridUnitId(null);
    setSubmitError('');
  };

  const confirmStudioOverwrite = async (): Promise<boolean> => {
    if (!job.result?.studioModifiedAt) return true;
    const ok = await confirmDialog({
      title: '覆盖 Studio 精修内容？',
      message: '当前成片包含 Studio 手动精修记录。重新生成并合成将覆盖既有精修，确定继续吗？',
      confirmLabel: '继续局部重跑',
      cancelLabel: '取消',
      danger: true,
    });
    return ok && mountedRef.current && jobIdRef.current === job.id;
  };

  const openLayerRedo = async (layerId: string) => {
    if (disabled || submitting || !config || !isLayered || hybrid) return;
    if (job.result?.studioModifiedAt) {
      if (!(await confirmStudioOverwrite())) return;
    }
    setSubmitError('');
    setRedoHybridUnitId(null);
    setRedoAttempt((n) => n + 1);
    setRedoLayerId(layerId);
  };

  const openHybridUnitRedo = async (unitId: string) => {
    if (disabled || submitting || !config || !hybrid) return;
    if (job.result?.studioModifiedAt) {
      if (!(await confirmStudioOverwrite())) return;
    }
    setSubmitError('');
    setRedoLayerId(null);
    setRedoAttempt((n) => n + 1);
    setRedoHybridUnitId(unitId);
  };

  const prepareLayerRedo = async (): Promise<EditConfirmation | null> => {
    const targetRedoId = isLayered ? activeLayer?.id : activeHybridUnit?.id;
    if (!job.plan || !targetRedoId || !config) return null;
    setSubmitError('');
    return {
      planVersion: job.plan.planVersion,
      confirmClips: true,
      confirmedPlan: job.plan,
      confirmedQuote: productionQuoteKey(job, config),
      confirmSourceEdit: true,
      redoLayerIds: [targetRedoId],
    };
  };

  const submitLayerRedo = async (confirmation: TicketedEdit) => {
    const startJobId = job.id;
    setSubmitting(true);
    setSubmitError('');
    onError('');
    try {
      const res = await api.startProduce(startJobId, confirmation);
      if (!mountedRef.current || jobIdRef.current !== startJobId) return;
      setRedoLayerId(null);
      setRedoHybridUnitId(null);
      onJobUpdated?.(res.job);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!mountedRef.current || jobIdRef.current !== startJobId) return;
      // Display error inside the modal and reset preflight attempt so expired/consumed tickets cannot be resubmitted.
      setSubmitError(msg);
      setRedoAttempt((n) => n + 1);
      onError(msg);
    } finally {
      if (mountedRef.current) setSubmitting(false);
    }
  };

  return (
    <section className="wb-card" aria-label="多主体图层复核与局部重跑">
      <div className="wb-card-title">
        <span>多主体分层交付明细（共 {recipe.layers.length} 层）</span>
        <span className="wb-badge wb-badge-accent">
          {hybrid ? '按镜头混合窗口编排' : isLayered ? '独立分层合成 · 支持单层重跑' : '单次多图联合编辑'}
        </span>
      </div>
      <div className="wb-slot-layer-list">
        {recipe.layers.map((layer, idx) => {
          const color = LAYER_COLORS[idx % LAYER_COLORS.length]!;
          const info = artifacts[layer.id];
          const statusLabel =
            info?.status === 'done'
              ? '已完成（可复用缓存）'
              : info?.status === 'failed'
                ? '生成失败'
                : '已参与成片';
          return (
            <div
              key={layer.id}
              className="wb-slot-layer"
              style={{ ['--layer-color' as string]: color }}
            >
              <div className="wb-slot-layer-head">
                <div className="wb-slot-layer-title">
                  <span className="wb-layer-dot">#{idx + 1}</span>
                  <span>{layer.label}</span>
                  <span className="wb-muted" style={{ fontSize: 12 }}>
                    {LAYER_KIND_LABELS[layer.kind]} · Z={layer.zOrder}
                  </span>
                </div>
                <div className="wb-row">
                  {!hybrid && (
                    <span className={`wb-badge ${info?.status === 'failed' ? 'wb-badge-err' : 'wb-badge-ok'}`}>
                      {statusLabel}
                    </span>
                  )}
                  {isLayered && (
                    <button
                      type="button"
                      className="wb-btn wb-btn-sm"
                      disabled={disabled || submitting || !config}
                      title={!config ? '正在加载服务配置…' : undefined}
                      onClick={() => void openLayerRedo(layer.id)}
                    >
                      仅重跑此图层
                    </button>
                  )}
                </div>
              </div>
            </div>
          );
        })}
      </div>

      {hybrid && (
        <div className="wb-field" style={{ gap: 8 }}>
          {hybridUnits.length === 0 ? (
            <span className="wb-muted">当前全部镜头为原样保留或实拍替换，无待重跑的付费分段。</span>
          ) : (
            <div className="wb-slot-layer-list">
              {hybridUnits.map((unit, idx) => {
                const flagged = flaggedRedoUnitIds.has(unit.id);
                return (
                <div
                  key={unit.id}
                  className="wb-slot-layer"
                  style={{
                    ['--layer-color' as string]: flagged ? '#d97706' : LAYER_COLORS[idx % LAYER_COLORS.length]!,
                    ...(flagged ? { borderColor: '#d97706' } : {}),
                  }}
                >
                  <div className="wb-slot-layer-head">
                    <div className="wb-slot-layer-title">
                      <span className="wb-layer-dot">#{idx + 1}</span>
                      <span>{unit.label}</span>
                      <span className="wb-muted" style={{ fontSize: 12 }}>
                        {unit.kind === 'local_edit' ? '局部替换窗口' : 'AI 重拍镜'} · {unit.seconds}s
                      </span>
                      {unit.oversize && <span className="wb-badge wb-badge-warn">超 15s</span>}
                      {flagged && <span className="wb-badge wb-badge-warn">跨镜异常 · 建议重跑</span>}
                    </div>
                    <div className="wb-row">
                      {artifacts[unit.id] && (
                        <span className={`wb-badge ${artifacts[unit.id]!.status === 'failed' ? 'wb-badge-err' : 'wb-badge-ok'}`}>
                          {artifacts[unit.id]!.status === 'done'
                            ? '已完成（可复用缓存）'
                            : '生成失败'}
                        </span>
                      )}
                      <button
                        type="button"
                        className="wb-btn wb-btn-sm"
                        disabled={disabled || submitting || !config}
                        title={!config ? '正在加载服务配置…' : undefined}
                        onClick={() => void openHybridUnitRedo(unit.id)}
                      >
                        重跑此分段
                      </button>
                    </div>
                  </div>
                </div>
                );
              })}
            </div>
          )}
          <div className="wb-alert-warn" role="status">
            <div>当前任务为按镜头混合窗口编排，可逐段（或逐窗逐层）重跑上述付费单元，其余单元自动复用缓存。</div>
            <details className="wb-tech-details">
              <summary>技术详情</summary>
              <code>当前编排：hybrid_windows · 多主体窗口采用 window::layer 复合单元 ID</code>
            </details>
          </div>
        </div>
      )}

      {!isLayered && !hybrid && onGoStep && (
        <div className="wb-alert-warn" role="status" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
          <span>若单次联合编辑出现人物与商品串扰，可返回修改策略切换为「独立分层并行合成」。</span>
          <button type="button" className="wb-btn wb-btn-sm" disabled={disabled} onClick={() => onGoStep(1)}>
            切换分层策略
          </button>
        </div>
      )}

      <dialog
        ref={dialogRef}
        className="wb-modal"
        aria-modal="true"
        aria-label={
          activeLayer
            ? `单层局部重跑：${activeLayer.label}`
            : activeHybridUnit
              ? `分段局部重跑：${activeHybridUnit.label}`
              : '局部重跑'
        }
        onCancel={(e) => {
          e.preventDefault();
          if (!submitting && !preflightBusy) closeModal();
        }}
        onPointerDown={(e) => {
          backdropDownRef.current = e.target === dialogRef.current;
        }}
        onClick={(e) => {
          if (e.target === dialogRef.current && backdropDownRef.current && !submitting && !preflightBusy) {
            closeModal();
          }
          backdropDownRef.current = false;
        }}
      >
        {((activeLayer && !hybrid && isLayered) || (activeHybridUnit && hybrid)) && (
          <>
            <div className="wb-modal-head">
              <strong>
                {activeLayer
                  ? `仅重跑图层「${activeLayer.label}」并重新本地合成`
                  : `重跑分段「${activeHybridUnit!.label}」并重新拼装`}
              </strong>
              <button
                type="button"
                className="wb-btn wb-btn-sm"
                aria-label="关闭弹窗"
                disabled={submitting}
                onClick={closeModal}
              >
                ×
              </button>
            </div>
            <EditPreflightReview
              key={JSON.stringify([job.id, activeLayer?.id ?? activeHybridUnit?.id, quoteKey, redoAttempt])}
              jobId={job.id}
              portrait={activeLayer ? activeLayer.kind === 'person_head' : isActiveHybridPortraitHeadOnly}
              disabled={disabled || submitting || !config}
              onBusyChange={setPreflightBusy}
              topNotices={
                submitError ? (
                  <div className="wb-alert-err" role="alert">
                    {submitError}
                  </div>
                ) : undefined
              }
              prepare={prepareLayerRedo}
              submit={(conf) => void submitLayerRedo(conf)}
              cancel={closeModal}
            >
              <div className="wb-field">
                <span className="wb-muted">
                  {activeLayer
                    ? `将重跑「${activeLayer.label}」。其余图层优先复用缓存或已有任务，无法复用时也会产生新请求。请在预检后核对本次费用。`
                    : `将重跑「${activeHybridUnit!.label}」。其余分段优先复用缓存，请在预检后核对本次费用。`}
                </span>
              </div>
            </EditPreflightReview>
          </>
        )}
      </dialog>
    </section>
  );
}
