import { useEffect, useMemo, useState } from 'react';
import type { JobRecord, JobStatus } from '../../../shared/types.ts';
import { qualityBadge } from './QualityReview.tsx';
import { DEFAULT_JOB_TITLE } from '../api.ts';

const STATUS_META: Record<JobStatus, { label: string; cls: string }> = {
  draft: { label: '草稿', cls: 'wb-badge-muted' },
  queued: { label: '排队中', cls: 'wb-badge-accent' },
  analyzing: { label: '拆解中', cls: 'wb-badge-accent' },
  awaiting_confirm: { label: '待确认', cls: 'wb-badge-warn' },
  generating: { label: '生视频中', cls: 'wb-badge-accent' },
  rendering: { label: '渲染中', cls: 'wb-badge-accent' },
  completed: { label: '生成完成', cls: 'wb-badge-muted' },
  failed: { label: '失败', cls: 'wb-badge-err' },
  cancelled: { label: '已取消', cls: 'wb-badge-warn' },
};

const RUNNING_STATUSES: ReadonlySet<JobStatus> = new Set([
  'queued',
  'analyzing',
  'generating',
  'rendering',
]);

function formatShortTime(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  const d = new Date(ms);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${mi}`;
}

interface Props {
  jobs: JobRecord[];
  total?: number;
  loadingMore?: boolean;
  activeJobId: string | null;
  onSelect: (jobId: string) => void;
  onCreate: () => void;
  onDelete: (jobId: string) => void | Promise<void>;
  onLoadMore?: () => void;
}

export function SidebarJobs({
  jobs,
  total,
  loadingMore = false,
  activeJobId,
  onSelect,
  onCreate,
  onDelete,
  onLoadMore,
}: Props) {
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  useEffect(() => {
    if (confirmDeleteId && !jobs.some((j) => j.id === confirmDeleteId)) {
      setConfirmDeleteId(null);
    }
  }, [jobs, confirmDeleteId]);

  const labelCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const job of jobs) {
      const label = job.topic || job.title;
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }
    return counts;
  }, [jobs]);

  const handleConfirmDelete = async (jobId: string) => {
    setDeletingId(jobId);
    try {
      await onDelete(jobId);
    } finally {
      setDeletingId((prev) => (prev === jobId ? null : prev));
      setConfirmDeleteId((prev) => (prev === jobId ? null : prev));
    }
  };

  const totalCount = typeof total === 'number' && total > jobs.length ? total : jobs.length;
  const hasMore = typeof total === 'number' && jobs.length < total && Boolean(onLoadMore);

  return (
    <aside className="wb-sidebar">
      <div className="wb-sidebar-head">
        <span style={{ fontWeight: 600 }}>
          历史复刻任务 ({totalCount > jobs.length ? `${jobs.length}/${totalCount}` : totalCount})
        </span>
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
          const st = job.status === 'completed' && job.result?.outputMp4Url
            ? qualityBadge(job.result.quality)
            : STATUS_META[job.status] ?? STATUS_META.draft;
          const isRunning = RUNNING_STATUSES.has(job.status);
          const isConfirming = confirmDeleteId === job.id;
          const isDeleting = deletingId === job.id;
          const label = job.topic || job.title;
          const showShortTime = label === DEFAULT_JOB_TITLE || (labelCounts.get(label) ?? 0) > 1;
          const shortTime = showShortTime ? formatShortTime(job.createdAt) : '';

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
                  <div className="wb-job-title" title={shortTime ? `${label} (${shortTime})` : label}>
                    {label}
                  </div>
                  <div className="wb-job-meta">
                    <span className={`wb-badge ${st.cls}`}>{st.label}</span>
                    {shortTime && <span className="wb-job-time">{shortTime}</span>}
                  </div>
                </button>
                {!isConfirming && (
                  <button
                    type="button"
                    className="wb-btn wb-btn-sm wb-job-delete-btn"
                    style={{ padding: '2px 6px', fontSize: 11 }}
                    aria-label={`删除任务 ${label}`}
                    disabled={isDeleting}
                    onClick={() => setConfirmDeleteId(job.id)}
                    title={`删除任务：${label}`}
                  >
                    删除
                  </button>
                )}
              </div>

              {isConfirming && (
                <div className="wb-confirm-box">
                  <div className="wb-confirm-text">
                    {isRunning
                      ? `警告：任务「${label}」正在运行（${st.label}），删除将尝试中止当前可能计费的流水线并永久清理所有产物。确定删除吗？`
                      : `删除「${label}」？将永久清理已生成的视频、音频和定妆照。`}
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
        {hasMore && (
          <div className="wb-sidebar-footer">
            <button
              type="button"
              className="wb-btn wb-btn-sm"
              style={{ width: '100%' }}
              disabled={loadingMore}
              onClick={onLoadMore}
            >
              {loadingMore ? '加载中...' : `加载更多（剩余 ${totalCount - jobs.length}）`}
            </button>
          </div>
        )}
      </div>
    </aside>
  );
}
