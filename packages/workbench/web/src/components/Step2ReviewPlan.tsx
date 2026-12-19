import { useEffect, useState } from 'react';
import type { AnchorStrategy, GroupedModels, JobPlan, JobRecord } from '../../../shared/types.ts';
import { api } from '../api.ts';

interface Props {
  job: JobRecord;
  models: GroupedModels;
  onJobUpdated: (job: JobRecord) => void;
  onError: (msg: string) => void;
}

export function Step2ReviewPlan({ job, models, onJobUpdated, onError }: Props) {
  const [plan, setPlan] = useState<JobPlan | null>(job.plan);
  const [anchorStrategy, setAnchorStrategy] = useState<AnchorStrategy>(job.anchorStrategy);
  const [imageModel, setImageModel] = useState(job.models.image);
  const [saving, setSaving] = useState(false);
  const [regenLoading, setRegenLoading] = useState(false);
  const [producing, setProducing] = useState(false);
  const isLocked = ['queued', 'analyzing', 'generating', 'rendering'].includes(job.status);

  useEffect(() => {
    setPlan((prev) => prev ?? job.plan);
  }, [job.plan]);

  if (!plan) {
    return (
      <div className="wb-card">
        <div className="wb-muted">请先在「① 素材与声音」中完成视频拆解与脚本生成。</div>
      </div>
    );
  }

  const updateBeat = (idx: number, newText: string) => {
    setPlan({
      ...plan,
      beats: plan.beats.map((b) => (b.index === idx ? { ...b, newText } : b)),
    });
  };

  const handleSavePlan = async () => {
    setSaving(true);
    onError('');
    try {
      const res = await api.savePlan(job.id, plan, job.voiceMode);
      if (res.job) onJobUpdated(res.job);
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const handleRegenAnchor = async () => {
    setRegenLoading(true);
    onError('');
    try {
      const res = await api.regenerateAnchor(job.id, {
        prompt: plan.anchorPrompt,
        strategy: anchorStrategy,
        imageModel,
      });
      if (res.job) onJobUpdated(res.job);
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    } finally {
      setRegenLoading(false);
    }
  };

  const handleConfirmProduce = async () => {
    setProducing(true);
    onError('');
    try {
      await api.savePlan(job.id, plan, job.voiceMode);
      const res = await api.startProduce(job.id);
      if (res.job) onJobUpdated(res.job);
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    } finally {
      setProducing(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <div className="wb-card">
        <div className="wb-card-title">
          <span>逐句卡点新文案（共 {plan.beats.length} 句 · {plan.shotCount} 镜头）</span>
          <button className="wb-btn wb-btn-sm" onClick={handleSavePlan} disabled={saving || isLocked}>
            {saving ? '保存中...' : '保存修改'}
          </button>
        </div>
        <div className="wb-beat-table">
          {plan.beats.map((b) => (
            <div className="wb-beat-row" key={b.index}>
              <span className="wb-muted" style={{ fontFamily: 'var(--font-mono)' }}>
                {b.startSec.toFixed(1)}-{b.endSec.toFixed(1)}s
              </span>
              <span className="wb-muted" title={b.originalText}>{b.originalText}</span>
              <input
                className="wb-input"
                style={{ padding: '5px 8px' }}
                value={b.newText}
                onChange={(e) => updateBeat(b.index, e.target.value)}
              />
            </div>
          ))}
        </div>
      </div>

      <div className="wb-card">
        <div className="wb-card-title">
          <span>人物定妆照核对与重抽（确认满意后再生成视频）</span>
        </div>
        <div className="wb-grid-2">
          <div className="wb-field">
            <label className="wb-label">生图模型</label>
            <input
              className="wb-input"
              list="step2-image-models"
              value={imageModel}
              disabled={isLocked}
              onChange={(e) => setImageModel(e.target.value)}
              placeholder="从模型列表选择或输入生图模型 ID"
            />
            <datalist id="step2-image-models">
              {models.image.map((m) => <option key={m} value={m} />)}
            </datalist>
          </div>
          <div className="wb-field">
            <label className="wb-label">保真策略</label>
            <select
              className="wb-select"
              value={anchorStrategy}
              onChange={(e) => setAnchorStrategy(e.target.value as AnchorStrategy)}
            >
              <option value="faithful_bg">高保真换背景（锁五官/墨镜）</option>
              <option value="creative">创意重绘</option>
              <option value="raw_original">直接用原图当首帧</option>
            </select>
          </div>
        </div>

        <div className="wb-field">
          <label className="wb-label">定妆照提示词</label>
          <textarea
            className="wb-textarea"
            value={plan.anchorPrompt}
            onChange={(e) => setPlan({ ...plan, anchorPrompt: e.target.value })}
          />
        </div>

        <div className="wb-row" style={{ justifyContent: 'space-between' }}>
          <span className="wb-muted">可在右侧预览面板实时放大查看当前定妆照效果</span>
          <button className="wb-btn" onClick={handleRegenAnchor} disabled={regenLoading || isLocked}>
            {regenLoading ? '重抽定妆照中...' : '重新生成定妆照'}
          </button>
        </div>
      </div>

      {job.estimate && (
        <div className="wb-card">
          <div className="wb-card-title">
            <span>本次 MaaS 生视频预估费用</span>
            <span className="wb-badge wb-badge-warn">
              {job.estimate.totalCny !== null ? `预估合计 ¥${job.estimate.totalCny.toFixed(2)}` : '按平台实时单价计费'}
            </span>
          </div>
          {job.estimate.items.map((item, i) => (
            <div key={i} className="wb-row" style={{ justifyContent: 'space-between', fontSize: 12 }}>
              <span>{item.label} · {item.model} ({item.detail})</span>
              <span>{item.estimatedCny !== null ? `¥${item.estimatedCny.toFixed(2)}` : '待计费'}</span>
            </div>
          ))}
          {job.estimate.note && <div className="wb-muted">{job.estimate.note}</div>}

          <div className="wb-row" style={{ justifyContent: 'flex-end', marginTop: 6 }}>
            <button className="wb-btn wb-btn-primary" onClick={handleConfirmProduce} disabled={producing || isLocked}>
              {producing ? '提交中...' : '确认脚本与定妆照，一键生成成片'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
