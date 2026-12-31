import type { AnchorStrategy, GroupedModels, JobRecord } from '../../../shared/types.ts';
import type { PlanWithMeta } from '../api.ts';
import { ModelPicker } from './SettingsDrawer.tsx';
import { ShotStrategyMatrix } from './ShotStrategyMatrix.tsx';
import {
  MAX_ANCHOR_PROMPT_LEN,
  resolveShotStrategyMatrixShots,
  type ConfirmBlockersResult,
} from './step2-validation.ts';

export interface Step2StrategySectionProps {
  plan: PlanWithMeta;
  models: GroupedModels;
  gate: ConfirmBlockersResult;
  hasPersonImage: boolean;
  imageModel: string;
  anchorStrategy: AnchorStrategy;
  anchorPreviewSrc: string | undefined;
  editDisabled: boolean;
  regenLoading: boolean;
  saving: boolean;
  producing: boolean;
  isLocked: boolean;
  onImageModelChange: (nextValue: string) => void;
  onAnchorStrategyChange: (nextStrategy: AnchorStrategy) => void;
  onAnchorPromptChange: (nextVal: string) => void;
  onRegenAnchor: () => void;
}

export function Step2StrategySection({
  plan,
  models,
  gate,
  hasPersonImage,
  imageModel,
  anchorStrategy,
  anchorPreviewSrc,
  editDisabled,
  regenLoading,
  saving,
  producing,
  isLocked,
  onImageModelChange,
  onAnchorStrategyChange,
  onAnchorPromptChange,
  onRegenAnchor,
}: Step2StrategySectionProps) {
  return (
    <div className="wb-card">
      <div className="wb-card-title">
        <span>人物首帧 · 核对定妆照</span>
        {!hasPersonImage && <span className="wb-badge wb-badge-muted">未上传人物图</span>}
        {gate.missingAnchor && <span className="wb-badge wb-badge-err">待生成定妆照</span>}
        {gate.anchorPromptStale && <span className="wb-badge wb-badge-warn">定妆提示词已修改，待重抽</span>}
      </div>
      <div className="wb-grid-2">
        <div className="wb-field">
          <label className="wb-label" htmlFor="step2-image-model">
            生图模型
          </label>
          <ModelPicker
            id="step2-image-model"
            value={imageModel}
            primaryOptions={models.image}
            allOptions={models.all}
            disabled={editDisabled}
            onChange={onImageModelChange}
          />
        </div>
        <div className="wb-field">
          <label className="wb-label" htmlFor="step2-anchor-strategy">
            保真策略
          </label>
          <select
            id="step2-anchor-strategy"
            name="anchorStrategy"
            className="wb-select"
            value={anchorStrategy}
            disabled={editDisabled}
            onChange={(e) => onAnchorStrategyChange(e.target.value as AnchorStrategy)}
          >
            <option value="faithful_bg">高保真换背景（锁定人物五官与服饰）</option>
            <option value="creative">创意重绘</option>
            <option value="raw_original">直接用原图当首帧</option>
          </select>
        </div>
      </div>

      <div className="wb-field">
        <div className="wb-row" style={{ justifyContent: 'space-between' }}>
          <label className="wb-label" htmlFor="step2-anchor-prompt">
            定妆照提示词
          </label>
          <span
            className={
              plan.anchorPrompt.length > MAX_ANCHOR_PROMPT_LEN ? 'wb-char-over' : 'wb-muted'
            }
            style={{ fontSize: 11, fontFamily: 'var(--font-mono)' }}
          >
            {plan.anchorPrompt.length} / {MAX_ANCHOR_PROMPT_LEN}
          </span>
        </div>
        <textarea
          id="step2-anchor-prompt"
          name="anchorPrompt"
          className={`wb-textarea ${plan.anchorPrompt.length > MAX_ANCHOR_PROMPT_LEN ? 'wb-input-err' : ''}`}
          maxLength={MAX_ANCHOR_PROMPT_LEN}
          value={plan.anchorPrompt}
          disabled={editDisabled}
          onChange={(e) => onAnchorPromptChange(e.target.value)}
        />
      </div>

      {anchorPreviewSrc && (
        <div className="wb-field">
          <span className="wb-label">当前定妆照预览</span>
          <img className="wb-thumb-preview" src={anchorPreviewSrc} alt="当前人物定妆照" />
        </div>
      )}

      <div className="wb-row" style={{ justifyContent: 'space-between' }}>
        <span className="wb-muted">
          {hasPersonImage
            ? anchorStrategy === 'raw_original' ? '直接使用上传的原图，不调用生图模型。'
              : '定妆照单独计费，生成后请核对人物，再确认视频费用。'
            : '未上传人物参考图，无法重抽定妆照（请先在步骤①上传人物图）'}
        </span>
        <button
          type="button"
          className="wb-btn"
          onClick={onRegenAnchor}
          disabled={!hasPersonImage || regenLoading || saving || producing || isLocked}
          title={!hasPersonImage ? '请先在第一步上传人物参考图后再生成定妆照' : undefined}
        >
          {regenLoading ? '处理中…' : anchorStrategy === 'raw_original' ? '使用原图（本地）'
            : gate.missingAnchor ? '生成定妆照（需确认费用）' : '重新生成定妆照'}
        </button>
      </div>
    </div>
  );
}

export interface Step2ShotStrategySectionProps {
  job: JobRecord;
  plan: PlanWithMeta;
  isLocked: boolean;
  saving: boolean;
  producing: boolean;
  onBusyChange: (busy: boolean) => void;
  onJobUpdated: (job: JobRecord) => void;
  onError: (msg: string) => void;
}

export function Step2ShotStrategySection({
  job,
  plan,
  isLocked,
  saving,
  producing,
  onBusyChange,
  onJobUpdated,
  onError,
}: Step2ShotStrategySectionProps) {
  const matrixShots = resolveShotStrategyMatrixShots(plan, job.result?.quality?.shots ?? []);
  if (matrixShots.length === 0) return null;
  const layeredMuxBlocked = plan.layerStrategyResolved === 'layered_mux';
  return (
    <>
      {layeredMuxBlocked && (
        <div className="wb-alert-warn" role="status">
          <div>当前方案为「独立分层并行合成」，暂不支持直接按镜头改写编排策略；如需按镜头混编，请返回第 1 步切换为「单次多图联合编辑」后重新分析。</div>
          <details className="wb-tech-details">
            <summary>技术详情</summary>
            <code>layerStrategyResolved: layered_mux</code>
          </details>
        </div>
      )}
      <ShotStrategyMatrix
        job={job}
        shots={matrixShots}
        sourceDurationSec={plan.referenceDurationSec}
        disabled={isLocked || saving || producing || layeredMuxBlocked}
        onBusyChange={onBusyChange}
        onJobUpdated={onJobUpdated}
        onError={onError}
      />
    </>
  );
}
