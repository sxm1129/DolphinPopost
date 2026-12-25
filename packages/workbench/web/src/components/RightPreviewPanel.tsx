import { useEffect, useRef, useState } from 'react';
import type { JobEvent, JobRecord } from '../../../shared/types.ts';
import { deliveryPreviewUrls, withCacheBuster } from '../api.ts';

interface Props {
  job: JobRecord | null;
  events: JobEvent[];
  trimming?: boolean;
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

export function RightPreviewPanel({ job, events, trimming }: Props) {
  const [logsOpen, setLogsOpen] = useState(true);
  const [mediaTab, setMediaTab] = useState<'anchor' | 'ref'>('anchor');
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
    }
    if (logsOpen && stickToBottomRef.current && logsBodyRef.current) {
      logsBodyRef.current.scrollTop = logsBodyRef.current.scrollHeight;
    }
  }, [lastEventId, logsOpen, job?.id]);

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
    return (
      <aside className="wb-right">
        <div className="wb-preview-stage">
          <div className="wb-muted">选择或新建一个任务以查看实时预览与日志</div>
        </div>
      </aside>
    );
  }

  const refVideo = job.assets?.find((a) => a.role === 'ref_video');
  const reference = job.assets?.find(a => a.role === 'person_image');
  const anchorAsset = job.assets?.find((a) => a.role === 'anchor_image');
  const { outputUrl, reviewSheetUrl } = deliveryPreviewUrls(job);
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

  return (
    <aside className="wb-right" aria-label="预览与执行日志">
      <div className="wb-preview-stage">
        <div className="wb-card-title">
          <span>{trimming ? '素材核对' : '预览与对照'}</span>
          <span className="wb-muted">{job.anchorStrategy === 'source_edit' ? '原视频编辑' : '按镜头复刻'}</span>
        </div>

        {trimming && !outputUrl && !anchorUrl && (
          <div className="wb-field">
            {reference ? <>
              <span className="wb-label">{job.anchorStrategy === 'source_edit' ? '替换目标图' : '人物参考图'}</span>
              <img className="wb-media-frame" src={withCacheBuster(reference.url, reference.createdAt)} alt="上传的参考图" />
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
            <span className="wb-label">最新成片 MP4</span>
            {failedUrls[outputUrl] ? (
              renderMediaError(outputUrl, '成片预览')
            ) : (
              <video
                className="wb-media-frame"
                controls
                src={outputUrl}
                onError={() => markMediaFailed(outputUrl)}
              />
            )}
          </div>
        )}

        {showRefAndAnchorTabs ? (
          <div className="wb-field">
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
            {activeTab === 'anchor' && anchorUrl && (
              failedUrls[anchorUrl] ? (
                renderMediaError(anchorUrl, '定妆首帧')
              ) : (
                <img
                  className="wb-media-frame"
                  src={anchorUrl}
                  alt="人物定妆照"
                  onError={() => markMediaFailed(anchorUrl)}
                />
              )
            )}
            {activeTab === 'ref' && refVideoUrl && (
              failedUrls[refVideoUrl] ? (
                renderMediaError(refVideoUrl, '参考视频')
              ) : (
                <video
                  className="wb-media-frame"
                  controls
                  src={refVideoUrl}
                  onError={() => markMediaFailed(refVideoUrl)}
                />
              )
            )}
          </div>
        ) : (
          <>
            {anchorUrl && (
              <div className="wb-field">
                <span className="wb-label">当前人物定妆首帧</span>
                {failedUrls[anchorUrl] ? (
                  renderMediaError(anchorUrl, '定妆首帧')
                ) : (
                  <img
                    className="wb-media-frame"
                    src={anchorUrl}
                    alt="人物定妆照"
                    onError={() => markMediaFailed(anchorUrl)}
                  />
                )}
              </div>
            )}

            {!outputUrl && !anchorUrl && refVideoUrl && (
              <div className="wb-field">
                <span className="wb-label">已上传参考视频</span>
                {failedUrls[refVideoUrl] ? (
                  renderMediaError(refVideoUrl, '参考视频')
                ) : (
                  <video
                    className="wb-media-frame"
                    controls
                    src={refVideoUrl}
                    onError={() => markMediaFailed(refVideoUrl)}
                  />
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

      <div className="wb-logs">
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
          <div id="wb-logs-body" className="wb-logs-body" ref={logsBodyRef} onScroll={handleLogsScroll}>
            {events.length === 0 && <span className="wb-muted">暂无日志</span>}
            {events.map((ev) => {
              const ts = formatLogTime(ev.createdAt);
              return (
                <div
                  key={ev.id}
                  style={{
                    color:
                      ev.level === 'error'
                        ? 'var(--err)'
                        : ev.level === 'warn'
                          ? 'var(--warn)'
                          : ev.level === 'progress'
                            ? 'var(--accent)'
                            : 'var(--text-1)',
                  }}
                >
                  {ts && <span className="wb-log-time">{ts} </span>}[{ev.stage}] {ev.message}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </aside>
  );
}
