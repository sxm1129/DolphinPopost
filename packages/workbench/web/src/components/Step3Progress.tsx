import type { JobRecord, JobStage } from '../../../shared/types.ts';
import { api } from '../api.ts';

const STAGES: Array<{ id: JobStage; label: string }> = [
  { id: 'trim', label: '区间裁切' },
  { id: 'describe', label: '本地拆解 (OCR + ASR)' },
  { id: 'plan', label: 'LLM 改编脚本' },
  { id: 'anchor', label: '人物定妆照' },
  { id: 'video_gen', label: 'MaaS 并行生视频' },
  { id: 'speech_check', label: '分屏合成 & 口播质检' },
  { id: 'fill', label: '时间轴与字幕卡点' },
  { id: 'render', label: '渲染最终 MP4' },
];

interface Props {
  job: JobRecord;
  onJobUpdated: (job: JobRecord) => void;
  onError: (msg: string) => void;
}

export function Step3Progress({ job, onJobUpdated, onError }: Props) {
  const activeIdx = STAGES.findIndex((s) => s.id === job.stage);
  const isRunning = ['queued', 'analyzing', 'generating', 'rendering'].includes(job.status);

  const handleCancel = async () => {
    try {
      await api.cancelJob(job.id);
      const res = await api.getJob(job.id);
      onJobUpdated(res.job);
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    }
  };

  const handleRetry = async () => {
    try {
      const inStage2 = ['video_gen', 'speech_check', 'fill', 'render'].includes(job.stage);
      const hasPerson = Boolean(job.assets?.some((a) => a.role === 'person_image'));
      const hasAnchor = Boolean(job.assets?.some((a) => a.role === 'anchor_image'));
      const readyForProduce = inStage2 || (Boolean(job.plan) && (!hasPerson || hasAnchor));
      const res = readyForProduce ? await api.startProduce(job.id) : await api.startAnalyze(job.id);
      if (res.job) onJobUpdated(res.job);
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <div className="wb-card">
      <div className="wb-card-title">
        <span>流水线执行进度（状态：{job.status}）</span>
        <div className="wb-row">
          {isRunning && (
            <button className="wb-btn wb-btn-danger wb-btn-sm" onClick={handleCancel}>
              取消任务
            </button>
          )}
          {(job.status === 'failed' || job.status === 'cancelled') && (
            <button className="wb-btn wb-btn-primary wb-btn-sm" onClick={handleRetry}>
              断点续跑（不重复扣费）
            </button>
          )}
        </div>
      </div>

      {job.errorMessage && <div className="wb-alert-err">{job.errorMessage}</div>}

      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {STAGES.map((st, idx) => {
          const done = job.stage === 'done' || (activeIdx >= 0 && idx < activeIdx);
          const current = st.id === job.stage && isRunning;
          return (
            <div
              key={st.id}
              className="wb-row"
              style={{
                justifyContent: 'space-between',
                padding: '8px 10px',
                borderRadius: 7,
                background: 'var(--bg-0)',
                border: `1px solid ${current ? 'var(--accent)' : 'var(--border)'}`,
              }}
            >
              <span>
                {done ? '✓' : current ? '●' : '○'} {st.label}
              </span>
              <span className={`wb-badge ${done ? 'wb-badge-ok' : current ? 'wb-badge-accent' : 'wb-badge-muted'}`}>
                {done ? '已完成' : current ? '执行中' : '等待'}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
