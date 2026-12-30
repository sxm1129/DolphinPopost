import { useEffect, useId, useRef, useState } from 'react';
import {
  LAYER_COLORS,
  LAYER_KIND_LABELS,
  type ConflictPolicy,
  type LayerStrategy,
} from '../../../shared/recipe.ts';
import { selectionContext, type JobAsset, type JobPlan, type JobRecord } from '../../../shared/types.ts';
import { api } from '../api.ts';
import { useConfirmDialog } from './ConfirmDialog.tsx';
import { TrackReview } from './EditSelection.tsx';
import './ScenarioLauncher.css';

interface Props {
  job: JobRecord;
  plan: JobPlan;
  refClip?: JobAsset;
  disabled?: boolean;
  onJobUpdated: (job: JobRecord) => void;
  onError: (msg: string) => void;
}

/**
 * Step 2 multi-layer tracking & strategy review subcomponent.
 * Renders per-layer SAM 2 / box track previews, overlap threshold warnings, and
 * confirmed switching between z_order and source_wins (Decision #3) or layered/joint strategies.
 */
export function MultiLayerPlanReview({
  job,
  plan,
  refClip,
  disabled = false,
  onJobUpdated,
  onError,
}: Props) {
  const baseId = useId();
  const confirmDialog = useConfirmDialog();
  const mountedRef = useRef(true);
  const jobRef = useRef(job);
  const jobIdRef = useRef(job.id);
  const disabledRef = useRef(disabled);
  const updatingRef = useRef(false);
  const onJobUpdatedRef = useRef(onJobUpdated);
  const onErrorRef = useRef(onError);
  jobRef.current = job;
  jobIdRef.current = job.id;
  disabledRef.current = disabled;
  onJobUpdatedRef.current = onJobUpdated;
  onErrorRef.current = onError;
  const recipe = job.recipe;
  const [activeLayerId, setActiveLayerId] = useState<string>(recipe?.layers[0]?.id ?? '');
  const [updating, setUpdating] = useState(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  if (!recipe || recipe.layers.length < 2) return null;

  const layerTracks = plan.layerTracks ?? {};
  const activeLayer = recipe.layers.find((l) => l.id === activeLayerId) ?? recipe.layers[0]!;
  const activeTrack = layerTracks[activeLayer.id];
  const overlapRatio = plan.layerOverlapRatio ?? 0;
  const overlapPct = Math.round(overlapRatio * 100);
  const resolvedStrategy = plan.layerStrategyResolved ?? 'layered_mux';
  const currentPolicy: ConflictPolicy = plan.layerConflictPolicy ?? recipe.conflictPolicy;

  const updateRecipeOption = async (
    patch: { conflictPolicy?: ConflictPolicy; multiLayerStrategy?: LayerStrategy },
    actionLabel: string,
  ) => {
    if (disabledRef.current || updatingRef.current) return;
    const startJob = jobRef.current;
    const startRecipe = startJob.recipe;
    if (!startRecipe || startRecipe.layers.length < 2) return;
    const startJobId = startJob.id;
    const expectedContext = selectionContext(startJob);
    const expectedRecipeKey = JSON.stringify(startRecipe);
    const ok = await confirmDialog({
      title: `确认${actionLabel}？`,
      message: `${actionLabel}会清空当前分析方案、已生成分层缓存、成片与 Studio 精修，并返回步骤①重新分析。确定继续吗？`,
      confirmLabel: '确认切换并重分析',
      cancelLabel: '取消',
      danger: true,
    });
    if (!ok || !mountedRef.current || jobIdRef.current !== startJobId) return;
    if (disabledRef.current || updatingRef.current) return;
    const latestJob = jobRef.current;
    const latestRecipe = latestJob.recipe;
    if (
      selectionContext(latestJob) !== expectedContext ||
      !latestRecipe ||
      latestRecipe.layers.length < 2 ||
      JSON.stringify(latestRecipe) !== expectedRecipeKey
    ) {
      onErrorRef.current('任务已更新，请核对最新分层方案后重试。');
      return;
    }
    updatingRef.current = true;
    setUpdating(true);
    onErrorRef.current('');
    try {
      const nextRecipe = { ...latestRecipe, ...patch };
      const { job: updated } = await api.updateJob(startJobId, {
        recipe: nextRecipe,
        selectionContext: expectedContext,
      });
      if (!mountedRef.current || jobIdRef.current !== startJobId) return;
      jobRef.current = updated;
      onJobUpdatedRef.current(updated);
    } catch (err) {
      if (mountedRef.current && jobIdRef.current === startJobId) {
        onErrorRef.current(err instanceof Error ? err.message : String(err));
      }
    } finally {
      updatingRef.current = false;
      if (mountedRef.current) setUpdating(false);
    }
  };

  return (
    <section className="wb-field" aria-label="多主体分层跟踪与策略核对" style={{ gap: 10 }}>
      <div className="wb-row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
        <div className="wb-row" style={{ gap: 6, flexWrap: 'wrap' }}>
          <strong>多主体分层方案（{recipe.layers.length} 层）</strong>
          <span className="wb-badge wb-badge-accent">
            {resolvedStrategy === 'layered_mux' ? '独立分层并行合成' : '单次多图联合编辑'}
          </span>
          <span className={`wb-badge ${overlapRatio > 0.15 ? 'wb-badge-warn' : 'wb-badge-muted'}`}>
            主体平均重叠 {overlapPct}%
          </span>
        </div>
        <div className="wb-row" style={{ gap: 8, flexWrap: 'wrap' }}>
          <label className="wb-row" htmlFor={`${baseId}-conflict`} style={{ gap: 6, fontSize: 12 }}>
            <span className="wb-label">重叠遮挡规则（需重分析）</span>
            <select
              id={`${baseId}-conflict`}
              name="step2ConflictPolicy"
              className="wb-select"
              style={{ width: 'auto', minHeight: 30, padding: '2px 8px', fontSize: 12 }}
              disabled={disabled || updating}
              value={currentPolicy}
              onChange={(e) =>
                void updateRecipeOption(
                  { conflictPolicy: e.target.value as ConflictPolicy },
                  '切换重叠遮挡规则',
                )
              }
            >
              <option value="z_order">前景 Z-Order 优先（推荐）</option>
              <option value="source_wins">保守模式（重叠保留原片）</option>
            </select>
          </label>
          <button
            type="button"
            className="wb-btn wb-btn-sm"
            disabled={disabled || updating}
            onClick={() =>
              void updateRecipeOption(
                {
                  multiLayerStrategy: resolvedStrategy === 'layered_mux' ? 'joint_single_call' : 'layered_mux',
                },
                resolvedStrategy === 'layered_mux' ? '改为单次多图联合编辑' : '切回独立分层合成',
              )
            }
          >
            {resolvedStrategy === 'layered_mux' ? '改为单次联合编辑（需重分析）' : '切回独立分层合成（需重分析）'}
          </button>
        </div>
      </div>

      {overlapRatio > 0.08 && (
        <div className="wb-alert-warn" role="status">
          检测到多主体存在强接触重叠（约 {overlapPct}%）：默认启用「前景 Z-Order 优先」保持手持商品/人物自然遮挡；若交界出现轻微边缘过渡，可在上方切换保守模式或改为单次多图联合编辑（切换后需重新分析）。
        </div>
      )}

      <div className="wb-multi-target-tabs" role="tablist" aria-label="切换查看各图层跟踪轮廓">
        {recipe.layers.map((layer, idx) => {
          const color = LAYER_COLORS[idx % LAYER_COLORS.length]!;
          const active = layer.id === activeLayer.id;
          const hasTrack = Boolean(layerTracks[layer.id]);
          return (
            <button
              key={layer.id}
              type="button"
              role="tab"
              aria-selected={active}
              className={`wb-layer-pill${active ? ' active' : ''}`}
              style={{ ['--layer-color' as string]: color }}
              onClick={() => setActiveLayerId(layer.id)}
            >
              <span className="wb-layer-dot">#{idx + 1}</span>
              <span>{layer.label}</span>
              <span className="wb-muted">
                {LAYER_KIND_LABELS[layer.kind]} · Z={layer.zOrder} · {hasTrack ? '已跟踪' : '未框选'}
              </span>
            </button>
          );
        })}
      </div>

      {activeTrack && refClip ? (
        <TrackReview
          key={`${refClip.id}:${activeLayer.id}`}
          asset={refClip}
          track={activeTrack}
          duration={plan.referenceDurationSec}
        />
      ) : (
        <span className="wb-muted">当前图层未生成独立跟踪轮廓。</span>
      )}
    </section>
  );
}
