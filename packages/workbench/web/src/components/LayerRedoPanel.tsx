import { useEffect, useRef, useState } from 'react';
import { isHybridWindowJob } from '../../../shared/hybrid-plan.ts';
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
  const modalLayerKey = isLayered && activeLayer ? activeLayer.id : null;

  useEffect(() => {
    if (redoLayerId && !isLayered) {
      setRedoLayerId(null);
      setSubmitError('');
    }
  }, [redoLayerId, isLayered]);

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

  if (job.anchorStrategy !== 'source_edit' || !recipe || recipe.layers.length < 2 || !job.plan) {
    return null;
  }

  const artifacts = job.result?.layerArtifacts ?? {};
  const quoteKey = config ? productionQuoteKey(job, config) : '';

  const closeModal = () => {
    if (submitting) return;
    setRedoLayerId(null);
    setSubmitError('');
  };

  const openLayerRedo = async (layerId: string) => {
    if (disabled || submitting || !config || !isLayered || hybrid) return;
    if (job.result?.studioModifiedAt) {
      const ok = await confirmDialog({
        title: '覆盖 Studio 精修内容？',
        message: '当前成片包含 Studio 手动精修记录。重新生成图层并合成将覆盖既有精修，确定继续吗？',
        confirmLabel: '继续局部重跑',
        cancelLabel: '取消',
        danger: true,
      });
      if (!ok || !mountedRef.current || jobIdRef.current !== job.id) return;
    }
    setSubmitError('');
    setRedoAttempt((n) => n + 1);
    setRedoLayerId(layerId);
  };

  const prepareLayerRedo = async (): Promise<EditConfirmation | null> => {
    if (!job.plan || !activeLayer || !config) return null;
    setSubmitError('');
    return {
      planVersion: job.plan.planVersion,
      confirmClips: true,
      confirmedPlan: job.plan,
      confirmedQuote: productionQuoteKey(job, config),
      confirmSourceEdit: true,
      redoLayerIds: [activeLayer.id],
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
                  <span className={`wb-badge ${info?.status === 'failed' ? 'wb-badge-err' : 'wb-badge-ok'}`}>
                    {statusLabel}
                  </span>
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
        <div className="wb-alert-warn" role="status">
          <div>当前任务为按镜头混合窗口编排，不支持独立分层单层重跑。如需重做特定分段，请调整镜头策略后重新生成。</div>
          <details className="wb-tech-details">
            <summary>技术详情</summary>
            <code>当前编排：hybrid_windows · 单层重跑仅支持 layered_mux</code>
          </details>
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
        aria-label={activeLayer ? `单层局部重跑：${activeLayer.label}` : '单层局部重跑'}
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
        {activeLayer && !hybrid && isLayered && (
          <>
            <div className="wb-modal-head">
              <strong>仅重跑图层「{activeLayer.label}」并重新本地合成</strong>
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
              key={JSON.stringify([job.id, activeLayer.id, quoteKey, redoAttempt])}
              jobId={job.id}
              portrait={activeLayer.kind === 'person_head'}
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
                  将重跑「{activeLayer.label}」。其余图层优先复用缓存或已有任务，无法复用时也会产生新请求。请在预检后核对本次费用。
                </span>
              </div>
            </EditPreflightReview>
          </>
        )}
      </dialog>
    </section>
  );
}
