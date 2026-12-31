import { useEffect, useRef, useState } from 'react';
import { SCENARIO_PRESETS } from '../../../shared/recipe.ts';
import type { JobRecord, JobStatus } from '../../../shared/types.ts';
import { qualityBadge } from './QualityReview.tsx';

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

export type CreateJobEntry =
  | 'remake'
  | 'portrait'
  | 'source_edit'
  | 'portrait_swap'
  | 'product_swap'
  | 'portrait_and_product'
  | 'viral_remake'
  | 'overseas_dub';

interface Props {
  jobs: JobRecord[];
  total?: number;
  loadingMore?: boolean;
  creatingJob?: boolean;
  activeJobId: string | null;
  onSelect: (jobId: string) => void;
  onCreate: (entry?: CreateJobEntry) => void;
  onDelete: (jobId: string) => void | Promise<void>;
  onLoadMore?: () => void;
}

export function SidebarJobs({
  jobs,
  total,
  loadingMore = false,
  creatingJob = false,
  activeJobId,
  onSelect,
  onCreate,
  onDelete,
  onLoadMore,
}: Props) {
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingIds, setDeletingIds] = useState<Record<string, true>>({});
  const [createMenuOpen, setCreateMenuOpen] = useState(false);
  const splitRef = useRef<HTMLDivElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const menuItemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const pointerInsideSplitRef = useRef(false);

  useEffect(() => {
    if (confirmDeleteId && !jobs.some((j) => j.id === confirmDeleteId)) {
      setConfirmDeleteId(null);
    }
  }, [jobs, confirmDeleteId]);

  useEffect(() => {
    if (!confirmDeleteId) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]')) return;
      if (e.key === 'Escape' && !deletingIds[confirmDeleteId]) {
        setConfirmDeleteId(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [confirmDeleteId, deletingIds]);

  useEffect(() => {
    if (creatingJob && createMenuOpen) setCreateMenuOpen(false);
  }, [creatingJob, createMenuOpen]);

  useEffect(() => {
    if (!createMenuOpen) return;
    menuItemRefs.current[0]?.focus();
    const onPointerDown = (e: PointerEvent) => {
      if (splitRef.current && !splitRef.current.contains(e.target as Node)) {
        pointerInsideSplitRef.current = false;
        setCreateMenuOpen(false);
      }
    };
    const clearPointerInside = () => {
      pointerInsideSplitRef.current = false;
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]')) return;
      if (e.key === 'Escape') {
        setCreateMenuOpen(false);
        toggleRef.current?.focus();
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('pointerup', clearPointerInside);
    window.addEventListener('pointercancel', clearPointerInside);
    window.addEventListener('mouseup', clearPointerInside);
    window.addEventListener('contextmenu', clearPointerInside, true);
    window.addEventListener('blur', clearPointerInside);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      pointerInsideSplitRef.current = false;
      document.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('pointerup', clearPointerInside);
      window.removeEventListener('pointercancel', clearPointerInside);
      window.removeEventListener('mouseup', clearPointerInside);
      window.removeEventListener('contextmenu', clearPointerInside, true);
      window.removeEventListener('blur', clearPointerInside);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [createMenuOpen]);

  const handleConfirmDelete = async (jobId: string) => {
    setDeletingIds((prev) => ({ ...prev, [jobId]: true }));
    try {
      await onDelete(jobId);
    } finally {
      setDeletingIds((prev) => {
        if (!prev[jobId]) return prev;
        const next = { ...prev };
        delete next[jobId];
        return next;
      });
      setConfirmDeleteId((prev) => (prev === jobId ? null : prev));
    }
  };

  const totalCount = typeof total === 'number' && total > jobs.length ? total : jobs.length;
  const hasMore = typeof total === 'number' && jobs.length < total && Boolean(onLoadMore);

  return (
    <aside className="wb-sidebar" aria-label="历史复刻任务">
      <div className="wb-sidebar-head">
        <span style={{ fontWeight: 600 }}>
          历史任务 ({totalCount > jobs.length ? `${jobs.length}/${totalCount}` : totalCount})
        </span>
        <div
          className="wb-split-btn"
          ref={splitRef}
          onPointerDown={(e) => {
            if (createMenuOpen && e.button === 0 && !e.ctrlKey) pointerInsideSplitRef.current = true;
          }}
          onMouseDown={(e) => {
            if (createMenuOpen && e.button === 0 && !e.ctrlKey) pointerInsideSplitRef.current = true;
          }}
          onBlur={(e) => {
            if (e.relatedTarget instanceof Node && splitRef.current?.contains(e.relatedTarget)) {
              return;
            }
            if (pointerInsideSplitRef.current) {
              return;
            }
            setCreateMenuOpen(false);
          }}
        >
          <button
            type="button"
            className="wb-btn wb-btn-primary wb-btn-sm wb-split-main"
            disabled={creatingJob}
            onMouseDown={(e) => {
              if (createMenuOpen) e.preventDefault();
            }}
            onClick={() => {
              setCreateMenuOpen(false);
              onCreate('remake');
            }}
          >
            {creatingJob ? '创建中...' : '+ 新建'}
          </button>
          <button
            ref={toggleRef}
            type="button"
            className="wb-btn wb-btn-primary wb-btn-sm wb-split-toggle"
            aria-label="选择新建任务类型"
            aria-haspopup="menu"
            aria-expanded={createMenuOpen}
            disabled={creatingJob}
            onMouseDown={(e) => {
              if (createMenuOpen) e.preventDefault();
            }}
            onClick={() => setCreateMenuOpen((prev) => !prev)}
          >
            ▾
          </button>
          {createMenuOpen && (
            <div
              className="wb-split-menu"
              role="menu"
              aria-label="新建任务类型"
              onMouseDown={(e) => e.preventDefault()}
              onKeyDown={(e) => {
                const items = menuItemRefs.current.filter((el): el is HTMLButtonElement => Boolean(el));
                if (items.length === 0) return;
                const cur = items.indexOf(document.activeElement as HTMLButtonElement);
                if (e.key === 'ArrowDown') {
                  e.preventDefault();
                  items[(cur + 1) % items.length]?.focus();
                } else if (e.key === 'ArrowUp') {
                  e.preventDefault();
                  items[(cur - 1 + items.length) % items.length]?.focus();
                } else if (e.key === 'Home') {
                  e.preventDefault();
                  items[0]?.focus();
                } else if (e.key === 'End') {
                  e.preventDefault();
                  items[items.length - 1]?.focus();
                }
              }}
            >
              {(
                [
                  {
                    entry: 'remake' as CreateJobEntry,
                    title: '按镜头爆款复刻',
                    desc: SCENARIO_PRESETS.find((p) => p.id === 'viral_remake')?.description ?? '改脚本 / 配音 / 分屏（≤60s）',
                  },
                  {
                    entry: 'portrait' as CreateJobEntry,
                    title: '一键换人（AI 导演）',
                    desc: SCENARIO_PRESETS.find((p) => p.id === 'portrait_swap')?.description ?? '锁主角换脸，保留原声（4–15s）',
                  },
                  {
                    entry: 'product_swap' as CreateJobEntry,
                    title: SCENARIO_PRESETS.find((p) => p.id === 'product_swap')?.title ?? '一键换品',
                    desc: SCENARIO_PRESETS.find((p) => p.id === 'product_swap')?.description ?? '多角度商品图换手持礼盒或广告屏（4–60s）',
                  },
                  {
                    entry: 'portrait_and_product' as CreateJobEntry,
                    title: SCENARIO_PRESETS.find((p) => p.id === 'portrait_and_product')?.title ?? '同片换人 + 换品',
                    desc: SCENARIO_PRESETS.find((p) => p.id === 'portrait_and_product')?.description ?? '多主体独立分层无损合成（4–60s）',
                  },
                  {
                    entry: 'overseas_dub' as CreateJobEntry,
                    title: SCENARIO_PRESETS.find((p) => p.id === 'overseas_dub')?.title ?? '出海翻译换声',
                    desc: SCENARIO_PRESETS.find((p) => p.id === 'overseas_dub')?.description ?? '保 BGM · 擦字幕 · 克隆换声',
                  },
                  {
                    entry: 'source_edit' as CreateJobEntry,
                    title: '原视频自由编辑',
                    desc: '自定义指令与参数，保留原声（4–15s）',
                  },
                ]
              ).map((item, idx) => (
                <button
                  key={item.entry}
                  ref={(el) => {
                    menuItemRefs.current[idx] = el;
                  }}
                  type="button"
                  role="menuitem"
                  disabled={creatingJob}
                  onClick={() => {
                    setCreateMenuOpen(false);
                    toggleRef.current?.focus();
                    onCreate(item.entry);
                  }}
                >
                  <strong>{item.title}</strong>
                  <span>{item.desc}</span>
                </button>
              ))}
            </div>
          )}
        </div>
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
          const isDeleting = Boolean(deletingIds[job.id]);
          const label = job.title || job.topic;
          const shortTime = formatShortTime(job.createdAt);
          const topicTip = job.topic && job.topic !== label ? job.topic : '';
          const titleTooltip = [label, topicTip, shortTime ? `(${shortTime})` : ''].filter(Boolean).join(' · ');
          const compactLabel = label.replace(/\s+/g, ' ').trim();
          const confirmLabel = compactLabel.length > 24 ? `${compactLabel.slice(0, 24)}…` : compactLabel;
          const modeTag =
            job.anchorStrategy === 'source_edit'
              ? job.recipe?.preset === 'portrait_and_product'
                ? '换人+品'
                : job.recipe?.preset === 'product_swap'
                  ? '换品'
                  : job.editTarget === 'person'
                    ? '换人'
                    : '编辑'
              : job.recipe?.preset === 'overseas_dub'
                ? '出海换声'
                : '复刻';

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
                  <div className="wb-job-title" title={titleTooltip}>
                    {label}
                  </div>
                  <div className="wb-job-meta">
                    <span className="wb-row" style={{ gap: 4 }}>
                      <span className={`wb-badge ${st.cls}`}>{st.label}</span>
                      <span className="wb-job-mode-tag">{modeTag}</span>
                    </span>
                    {shortTime && <span className="wb-job-time">{shortTime}</span>}
                  </div>
                </button>
                {!isConfirming && (
                  <button
                    type="button"
                    className="wb-btn wb-btn-sm wb-job-delete-btn"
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
                  <div className="wb-confirm-text" title={compactLabel}>
                    {isRunning
                      ? `警告：任务「${confirmLabel}」正在运行（${st.label}），删除将尝试中止当前可能计费的流水线并永久清理所有产物。确定删除吗？`
                      : `删除「${confirmLabel}」？将永久清理已生成的视频、音频和定妆照。`}
                  </div>
                  <div className="wb-row" style={{ justifyContent: 'flex-end', gap: 6 }}>
                    <button
                      type="button"
                      className="wb-btn wb-btn-sm"
                      disabled={isDeleting}
                      onClick={() => setConfirmDeleteId(null)}
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      className="wb-btn wb-btn-danger wb-btn-sm"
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
