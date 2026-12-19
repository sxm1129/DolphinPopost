import type { JobRecord, JobStatus } from '../../../shared/types.ts';

const STATUS_META: Record<JobStatus, { label: string; cls: string }> = {
  draft: { label: '草稿', cls: 'wb-badge-muted' },
  queued: { label: '排队中', cls: 'wb-badge-accent' },
  analyzing: { label: '拆解中', cls: 'wb-badge-accent' },
  awaiting_confirm: { label: '待确认', cls: 'wb-badge-warn' },
  generating: { label: '生视频中', cls: 'wb-badge-accent' },
  rendering: { label: '渲染中', cls: 'wb-badge-accent' },
  completed: { label: '已完成', cls: 'wb-badge-ok' },
  failed: { label: '失败', cls: 'wb-badge-err' },
  cancelled: { label: '已取消', cls: 'wb-badge-muted' },
};

interface Props {
  jobs: JobRecord[];
  activeJobId: string | null;
  onSelect: (jobId: string) => void;
  onCreate: () => void;
  onDelete: (jobId: string) => void;
}

export function SidebarJobs({ jobs, activeJobId, onSelect, onCreate, onDelete }: Props) {
  return (
    <aside className="wb-sidebar">
      <div className="wb-sidebar-head">
        <span style={{ fontWeight: 600 }}>历史复刻任务 ({jobs.length})</span>
        <button className="wb-btn wb-btn-primary wb-btn-sm" onClick={onCreate}>
          + 新建
        </button>
      </div>
      <div className="wb-job-list">
        {jobs.length === 0 && (
          <div className="wb-muted" style={{ padding: 12, textAlign: 'center' }}>
            暂无任务，点击右上角「+ 新建」开始爆款复刻
          </div>
        )}
        {jobs.map((job) => {
          const st = STATUS_META[job.status] ?? STATUS_META.draft;
          return (
            <div
              key={job.id}
              className={`wb-job-item ${job.id === activeJobId ? 'active' : ''}`}
              onClick={() => onSelect(job.id)}
            >
              <div className="wb-job-title">{job.topic || job.title}</div>
              <div className="wb-job-meta">
                <span className={`wb-badge ${st.cls}`}>{st.label}</span>
                <button
                  className="wb-btn wb-btn-sm"
                  style={{ padding: '2px 6px', fontSize: 11 }}
                  onClick={(e) => {
                    e.stopPropagation();
                    onDelete(job.id);
                  }}
                  title="删除任务"
                >
                  删除
                </button>
              </div>
            </div>
          );
        })}
      </div>
    </aside>
  );
}
