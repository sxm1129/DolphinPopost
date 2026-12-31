import { useEffect, useMemo, useRef, useState } from 'react';
import { inferCanvasSize, type SafeAreaPresetId } from '../../../shared/safe-area.ts';
import type { JobEvent, JobRecord } from '../../../shared/types.ts';
import { deliveryPreviewUrls, withCacheBuster } from '../api.ts';
import { SafeAreaFrame, SafeAreaToolbar } from './SafeAreaOverlay.tsx';

interface Props {
  job: JobRecord | null;
  events: JobEvent[];
  trimming?: boolean;
  step?: 1 | 2 | 3 | 4;
  collapsed?: boolean;
  onToggleCollapse?: () => void;
}

type LogFilter = 'all' | 'progress' | 'issues';

function isRunStartEvent(ev: JobEvent): boolean {
  const msg = ev.message;
  return (
    ev.stage === 'trim' &&
    /^(正在裁切参考片段|复用已裁切的参考片段)/.test(msg)
  ) || (
    ev.stage === 'video_gen' &&
    /^(提交.+生成|提交切镜视频|复用参数与素材哈希一致的已生成)/.test(msg)
  );
}

function isTerminalRunEvent(ev: JobEvent): boolean {
  return (
    ev.level === 'error' ||
    ev.stage === 'done' ||
    /^(任务|流水线)?(已取消|已中止)/.test(ev.message)
  );
}

function formatLogTime(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

export function RightPreviewPanel({ job, events, trimming, step, collapsed = false, onToggleCollapse }: Props) {
  const [logsOpen, setLogsOpen] = useState(true);
  const [logFilter, setLogFilter] = useState<LogFilter>('all');
  const [mediaTab, setMediaTab] = useState<'anchor' | 'ref'>('anchor');
  const [safeAreaPreset, setSafeAreaPreset] = useState<SafeAreaPresetId>('off');
  const [failedUrls, setFailedUrls] = useState<Record<string, true>>({});
  const logsBodyRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);
  const prevJobIdRef = useRef<string | null>(job?.id ?? null);

  const lastEventId = events[events.length - 1]?.id ?? null;

  useEffect(() => {
    const currentId = job?.id ?? null;
    if (currentId !== prevJobIdRef.current) {
      prevJobIdRef.current = currentId;
      stickToBottomRef.current = true;
      setFailedUrls({});
      setMediaTab('anchor');
      setLogFilter('all');
    }
    if (!collapsed && logsOpen && stickToBottomRef.current && logsBodyRef.current) {
      logsBodyRef.current.scrollTop = logsBodyRef.current.scrollHeight;
    }
  }, [lastEventId, logsOpen, job?.id, logFilter, collapsed]);

  const { annotatedEvents, issueCount, progressCount } = useMemo(() => {
    let lastRunStartIdx = -1;
    let issues = 0;
    let progress = 0;
    const runBreaks = new Set<number>();
    let sawTerminalOrError = false;
    for (let i = 0; i < events.length; i += 1) {
      const ev = events[i]!;
      if (ev.level === 'error' || ev.level === 'warn') issues += 1;
      if (ev.level === 'progress') progress += 1;
      if (i > 0 && sawTerminalOrError && isRunStartEvent(ev)) {
        runBreaks.add(i);
        lastRunStartIdx = i;
        sawTerminalOrError = false;
      }
      if (isTerminalRunEvent(ev)) {
        sawTerminalOrError = true;
      }
    }
    const items = events.map((ev, index) => ({
      ev,
      isRunBreak: runBreaks.has(index),
      isStale: lastRunStartIdx > 0 && index < lastRunStartIdx,
    }));
    return { annotatedEvents: items, issueCount: issues, progressCount: progress };
  }, [events]);

  const visibleEvents = useMemo(() => {
    if (logFilter === 'progress') {
      return annotatedEvents.filter((item) => item.ev.level === 'progress' || item.isRunBreak);
    }
    if (logFilter === 'issues') {
      return annotatedEvents.filter((item) => item.ev.level === 'error' || item.ev.level === 'warn');
    }
    return annotatedEvents;
  }, [annotatedEvents, logFilter]);

  const markMediaFailed = (url: string) => {
    setFailedUrls((prev) => (prev[url] ? prev : { ...prev, [url]: true }));
  };

  const retryMedia = (url: string) => {
    setFailedUrls((prev) => {
      if (!prev[url]) return prev;
      const next = { ...prev };
      delete next[url];
      return next;
    });
  };

  const renderMediaError = (url: string, label: string) => (
    <div className="wb-alert-warn wb-alert-dismissible" role="status">
      <span>{label}加载失败，请确认文件可用或重试。</span>
      <button type="button" className="wb-btn wb-btn-sm" onClick={() => retryMedia(url)}>
        重试
      </button>
    </div>
  );

  const handleLogsScroll = () => {
    const el = logsBodyRef.current;
    if (!el) return;
    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    stickToBottomRef.current = distFromBottom <= 36;
  };

  if (!job) {
    return null;
  }

  if (collapsed && onToggleCollapse) {
    return (
      <aside className="wb-right wb-right-collapsed" aria-label="预览与执行日志">
        <button
          type="button"
          className="wb-right-rail-btn"
          aria-expanded={false}
          title="展开预览与执行日志"
          onClick={onToggleCollapse}
        >
          <span className="wb-right-rail-icon" aria-hidden="true">◂</span>
          <span className="wb-right-rail-label">预览与日志</span>
          {events.length > 0 && (
            <span className={`wb-badge ${issueCount > 0 ? 'wb-badge-warn' : 'wb-badge-accent'}`}>
              {events.length}
            </span>
          )}
        </button>
      </aside>
    );
  }

  const refVideo = job.assets?.find((a) => a.role === 'ref_video');
  const reference = job.assets?.find(a => a.role === 'person_image');
  const anchorAsset = job.assets?.find((a) => a.role === 'anchor_image');
  const { outputUrl, reviewSheetUrl } = deliveryPreviewUrls(job);
  const collapseMediaForDelivery = step === 4 && Boolean(outputUrl);
  const anchorUrl = withCacheBuster(
    job.result?.anchorImageUrl ?? anchorAsset?.url,
    anchorAsset?.createdAt,
  );
  const refVideoUrl = !trimming && refVideo ? withCacheBuster(refVideo.url, refVideo.createdAt) : undefined;
  const limitations = job.result?.limitations ?? [];
  const foldZeroCaptions = Boolean(job.plan?.director) || job.anchorStrategy === 'source_edit';
  const zeroCaptionNotes = foldZeroCaptions
    ? limitations.filter((note) => /^The (fill|plan) has 0 caption lines;/.test(note))
    : [];
  const otherLimitations = limitations.filter((note) => !zeroCaptionNotes.includes(note));
  const showRefAndAnchorTabs = Boolean(refVideoUrl && (anchorUrl || outputUrl));
  const activeTab = showRefAndAnchorTabs ? (mediaTab === 'anchor' && !anchorUrl ? 'ref' : mediaTab) : 'anchor';
  const referenceUrl = reference ? withCacheBuster(reference.url, reference.createdAt) : undefined;
  const hasPreviewMedia = Boolean(outputUrl || anchorUrl || refVideoUrl || reviewSheetUrl || (trimming && referenceUrl));
  const expandLogs = collapseMediaForDelivery || !hasPreviewMedia;
  const presetLabelMap: Record<string, string> = {
    overseas_dub: '出海换声',
    portrait_and_product: '换人 + 换品',
    product_swap: '一键换品',
    portrait_swap: '一键换人',
    viral_remake: '按镜头复刻',
  };
  const modeBadgeLabel =
    (job.recipe?.preset && presetLabelMap[job.recipe.preset]) ||
    (job.anchorStrategy === 'source_edit' ? '原视频编辑' : '按镜头复刻');
  const previewCanvas = inferCanvasSize(job.plan);

  return (
    <aside className="wb-right" aria-label="预览与执行日志">
      {collapseMediaForDelivery ? (
        <div className="wb-preview-stage wb-preview-stage-compact">
          <div className="wb-card-title">
            <span>执行日志视图</span>
            <div className="wb-row" style={{ gap: 6 }}>
              <span className="wb-muted">{modeBadgeLabel}</span>
              {onToggleCollapse && (
                <button
                  type="button"
                  className="wb-btn wb-btn-sm wb-right-collapse-btn"
                  aria-expanded={true}
                  title="收起预览与执行日志栏"
                  onClick={onToggleCollapse}
                >
                  收起 ▸
                </button>
              )}
            </div>
          </div>
          <span className="wb-muted">成片对比、质检与下载操作已在左侧主视图展开，此处保留运行日志便于排查。</span>
        </div>
      ) : (
        <div className={`wb-preview-stage${!hasPreviewMedia ? ' wb-preview-stage-compact' : ''}`}>
          <div className="wb-card-title">
            <span>{trimming ? '素材核对' : '预览与对照'}</span>
            <div className="wb-row" style={{ gap: 6 }}>
              <span className="wb-muted">{modeBadgeLabel}</span>
              {onToggleCollapse && (
                <button
                  type="button"
                  className="wb-btn wb-btn-sm wb-right-collapse-btn"
                  aria-expanded={true}
                  title="收起预览与执行日志栏"
                  onClick={onToggleCollapse}
                >
                  收起 ▸
                </button>
              )}
            </div>
          </div>

          {trimming && !outputUrl && !anchorUrl && (
            <div className="wb-field">
              {referenceUrl ? <>
                <span className="wb-label">{job.anchorStrategy === 'source_edit' ? '替换目标图' : '人物参考图'}</span>
                {failedUrls[referenceUrl] ? (
                  renderMediaError(referenceUrl, '参考图')
                ) : (
                  <img
                    className="wb-media-frame"
                    src={referenceUrl}
                    alt="上传的参考图"
                    onError={() => markMediaFailed(referenceUrl)}
                  />
                )}
              </> : <span className="wb-muted">上传参考图后，可以在这里与选段对照。</span>}
              {refVideo && <span className="wb-muted">请在选段预览中核对起止时间。{job.anchorStrategy === 'source_edit' &&
                '多人同框时请只框选一个人，切镜和遮挡之后要再次核对。'}</span>}
            </div>
          )}
          {otherLimitations.length > 0 && (
            <div className="wb-alert-warn" role="status">
              <strong>质检说明：</strong>
              {otherLimitations.join('；')}
            </div>
          )}
          {zeroCaptionNotes.length > 0 && (
            <details className="wb-modal-details">
              <summary>未叠加新字幕（沿用原片画面）</summary>
              <div className="wb-label">{zeroCaptionNotes.join(' ')}</div>
            </details>
          )}

          {outputUrl && (
            <div className="wb-field">
              <div className="wb-row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                <span className="wb-label">最新成片 MP4</span>
                <SafeAreaToolbar value={safeAreaPreset} onChange={setSafeAreaPreset} compact />
              </div>
              {failedUrls[outputUrl] ? (
                renderMediaError(outputUrl, '成片预览')
              ) : (
                <SafeAreaFrame preset={safeAreaPreset} canvas={previewCanvas}>
                  <video
                    className="wb-media-frame"
                    controls
                    src={outputUrl}
                    onError={() => markMediaFailed(outputUrl)}
                  />
                </SafeAreaFrame>
              )}
            </div>
          )}

          {showRefAndAnchorTabs ? (
            <div className="wb-field">
              <div className="wb-row" style={{ justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
                <div className="wb-media-tabs" role="tablist" aria-label="预览素材切换">
                  {anchorUrl && (
                    <button
                      type="button"
                      role="tab"
                      aria-selected={activeTab === 'anchor'}
                      className={`wb-media-tab ${activeTab === 'anchor' ? 'active' : ''}`}
                      onClick={() => setMediaTab('anchor')}
                    >
                      定妆首帧
                    </button>
                  )}
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeTab === 'ref'}
                    className={`wb-media-tab ${activeTab === 'ref' ? 'active' : ''}`}
                    onClick={() => setMediaTab('ref')}
                  >
                    参考视频
                  </button>
                </div>
                {!outputUrl && <SafeAreaToolbar value={safeAreaPreset} onChange={setSafeAreaPreset} compact />}
              </div>
              {activeTab === 'anchor' && anchorUrl && (
                failedUrls[anchorUrl] ? (
                  renderMediaError(anchorUrl, '定妆首帧')
                ) : (
                  <SafeAreaFrame preset={safeAreaPreset} canvas={previewCanvas}>
                    <img
                      className="wb-media-frame"
                      src={anchorUrl}
                      alt="人物定妆照"
                      onError={() => markMediaFailed(anchorUrl)}
                    />
                  </SafeAreaFrame>
                )
              )}
              {activeTab === 'ref' && refVideoUrl && (
                failedUrls[refVideoUrl] ? (
                  renderMediaError(refVideoUrl, '参考视频')
                ) : (
                  <SafeAreaFrame preset={safeAreaPreset} canvas={previewCanvas}>
                    <video
                      className="wb-media-frame"
                      controls
                      src={refVideoUrl}
                      onError={() => markMediaFailed(refVideoUrl)}
                    />
                  </SafeAreaFrame>
                )
              )}
            </div>
          ) : (
            <>
              {anchorUrl && (
                <div className="wb-field">
                  <div className="wb-row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                    <span className="wb-label">当前人物定妆首帧</span>
                    {!outputUrl && <SafeAreaToolbar value={safeAreaPreset} onChange={setSafeAreaPreset} compact />}
                  </div>
                  {failedUrls[anchorUrl] ? (
                    renderMediaError(anchorUrl, '定妆首帧')
                  ) : (
                    <SafeAreaFrame preset={safeAreaPreset} canvas={previewCanvas}>
                      <img
                        className="wb-media-frame"
                        src={anchorUrl}
                        alt="人物定妆照"
                        onError={() => markMediaFailed(anchorUrl)}
                      />
                    </SafeAreaFrame>
                  )}
                </div>
              )}

              {!outputUrl && !anchorUrl && refVideoUrl && (
                <div className="wb-field">
                  <div className="wb-row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                    <span className="wb-label">已上传参考视频</span>
                    <SafeAreaToolbar value={safeAreaPreset} onChange={setSafeAreaPreset} compact />
                  </div>
                  {failedUrls[refVideoUrl] ? (
                    renderMediaError(refVideoUrl, '参考视频')
                  ) : (
                    <SafeAreaFrame preset={safeAreaPreset} canvas={previewCanvas}>
                      <video
                        className="wb-media-frame"
                        controls
                        src={refVideoUrl}
                        onError={() => markMediaFailed(refVideoUrl)}
                      />
                    </SafeAreaFrame>
                  )}
                </div>
              )}
            </>
          )}

          {reviewSheetUrl && (
            <div className="wb-field">
              <span className="wb-label">成片抽帧质检图</span>
              {failedUrls[reviewSheetUrl] ? (
                renderMediaError(reviewSheetUrl, '质检图')
              ) : (
                <img
                  className="wb-media-frame"
                  src={reviewSheetUrl}
                  alt="成片抽帧质检"
                  onError={() => markMediaFailed(reviewSheetUrl)}
                />
              )}
            </div>
          )}
        </div>
      )}

      <div className={`wb-logs${expandLogs ? ' wb-logs-expanded' : ''}`}>
        <button
          type="button"
          className="wb-logs-head"
          aria-expanded={logsOpen}
          aria-controls="wb-logs-body"
          onClick={() => setLogsOpen(!logsOpen)}
        >
          <span>实时执行日志 ({events.length})</span>
          <span>{logsOpen ? '▼ 收起' : '▲ 展开'}</span>
        </button>
        {logsOpen && (
          <>
            {events.length > 0 && (
              <div className="wb-logs-filters" role="group" aria-label="日志筛选">
                {([
                  ['all', `全部 ${events.length}`],
                  ['progress', `进度 ${progressCount}`],
                  ['issues', `警报 ${issueCount}`],
                ] as const).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    aria-pressed={logFilter === key}
                    className={`wb-log-filter-btn${logFilter === key ? ' active' : ''}`}
                    onClick={() => setLogFilter(key)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            )}
            <div
              id="wb-logs-body"
              className="wb-logs-body"
              role="log"
              aria-live="polite"
              ref={logsBodyRef}
              onScroll={handleLogsScroll}
            >
              {visibleEvents.length === 0 && (
                <span className="wb-muted">{events.length === 0 ? '暂无日志' : '当前筛选下无日志'}</span>
              )}
              {visibleEvents.map(({ ev, isRunBreak, isStale }) => {
                const ts = formatLogTime(ev.createdAt);
                const levelTag = ev.level === 'error' ? '[错误] ' : ev.level === 'warn' ? '[警告] ' : '';
                return (
                  <div key={ev.id}>
                    {isRunBreak && (
                      <div className="wb-log-divider" role="separator">新一轮运行</div>
                    )}
                    <div
                      className={`wb-log-${ev.level === 'error' ? 'error' : ev.level === 'warn' ? 'warn' : ev.level === 'progress' ? 'progress' : 'info'}${isStale ? ' wb-log-stale' : ''}`}
                    >
                      {ts && <span className="wb-log-time">{ts} </span>}
                      {levelTag}
                      [{ev.stage}] {ev.message}
                    </div>
                  </div>
                );
              })}
            </div>
          </>
        )}
      </div>
    </aside>
  );
}
