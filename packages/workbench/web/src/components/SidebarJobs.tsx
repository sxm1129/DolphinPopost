import { useEffect, useState } from 'react';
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
  cancelled: { label: '已取消', cls: 'wb-badge-warn' },
};

interface Props {
  jobs: JobRecord[];
  activeJobId: string | null;
  onSelect: (jobId: string) => void;
  onCreate: () => void;
  onDelete: (jobId: string) => void | Promise<void>;
}

export function SidebarJobs({ jobs, activeJobId, onSelect, onCreate, onDelete }: Props) {
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  useEffect(() => {
    if (confirmDeleteId && !jobs.some((j) => j.id === confirmDeleteId)) {
      setConfirmDeleteId(null);
    }
  }, [jobs, confirmDeleteId]);

  const handleConfirmDelete = async (jobId: string) => {
    setDeletingId(jobId);
    try {
      await onDelete(jobId);
    } finally {
      setDeletingId((prev) => (prev === jobId ? null : prev));
      setConfirmDeleteId((prev) => (prev === jobId ? null : prev));
    }
  };

  return (
    <aside className="wb-sidebar">
      <div className="wb-sidebar-head">
        <span style={{ fontWeight: 600 }}>历史复刻任务 ({jobs.length})</span>
        <button type="button" className="wb-btn wb-btn-primary wb-btn-sm" onClick={onCreate}>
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
          const isConfirming = confirmDeleteId === job.id;
          const isDeleting = deletingId === job.id;
          const label = job.topic || job.title;

          return (
            <div
              key={job.id}
              className={`wb-job-item ${job.id === activeJobId ? 'active' : ''}`}
            >
              <div className="wb-job-item-row">
                <button
                  type="button"
                  className="wb-job-select-btn"
                  aria-current={job.id === activeJobId ? 'true' : undefined}
                  onClick={() => onSelect(job.id)}
                >
                  <div className="wb-job-title" title={label}>
                    {label}
                  </div>
                  <div className="wb-job-meta">
                    <span className={`wb-badge ${st.cls}`}>{st.label}</span>
                  </div>
                </button>
                {!isConfirming && (
                  <button
                    type="button"
                    className="wb-btn wb-btn-sm wb-job-delete-btn"
                    style={{ padding: '2px 6px', fontSize: 11 }}
                    disabled={isDeleting}
                    onClick={() => setConfirmDeleteId(job.id)}
                    title="删除任务"
                  >
                    删除
                  </button>
                )}
              </div>

              {isConfirming && (
                <div className="wb-confirm-box">
                  <div className="wb-confirm-text">
                    删除「{label}」？将永久清理已生成的视频、音频和定妆照。
                  </div>
                  <div className="wb-row" style={{ justifyContent: 'flex-end', gap: 6 }}>
                    <button
                      type="button"
                      className="wb-btn wb-btn-sm"
                      style={{ padding: '2px 8px', fontSize: 11 }}
                      disabled={isDeleting}
                      onClick={() => setConfirmDeleteId(null)}
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      className="wb-btn wb-btn-danger wb-btn-sm"
                      style={{ padding: '2px 8px', fontSize: 11 }}
                      disabled={isDeleting}
                      onClick={() => void handleConfirmDelete(job.id)}
                    >
                      {isDeleting ? '删除中...' : '确认删除'}
                    </button>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </aside>
  );
}
