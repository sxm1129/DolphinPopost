import { useState } from 'react';
import type { JobEvent, JobRecord } from '../../../shared/types.ts';

interface Props {
  job: JobRecord | null;
  events: JobEvent[];
}

export function RightPreviewPanel({ job, events }: Props) {
  const [logsOpen, setLogsOpen] = useState(true);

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
  const anchorUrl = job.result?.anchorImageUrl;
  const outputUrl = job.result?.outputMp4Url;
  const reviewSheetUrl = job.result?.reviewSheetUrl;

  return (
    <aside className="wb-right">
      <div className="wb-preview-stage">
        <div className="wb-card-title">
          <span>实时预览画布</span>
          <span className="wb-muted">{job.id}</span>
        </div>

        {outputUrl && (
          <div className="wb-field">
            <span className="wb-label">最新成片 MP4</span>
            <video className="wb-media-frame" controls src={outputUrl} />
          </div>
        )}

        {anchorUrl && (
          <div className="wb-field">
            <span className="wb-label">当前人物定妆首帧</span>
            <img className="wb-media-frame" src={anchorUrl} alt="人物定妆照" />
          </div>
        )}

        {reviewSheetUrl && (
          <div className="wb-field">
            <span className="wb-label">成片抽帧质检图</span>
            <img className="wb-media-frame" src={reviewSheetUrl} alt="成片抽帧质检" />
          </div>
        )}

        {!outputUrl && !anchorUrl && refVideo && (
          <div className="wb-field">
            <span className="wb-label">已上传参考视频</span>
            <video className="wb-media-frame" controls src={refVideo.url} />
          </div>
        )}
      </div>

      <div className="wb-logs">
        <div className="wb-logs-head" onClick={() => setLogsOpen(!logsOpen)}>
          <span>实时执行日志 ({events.length})</span>
          <span>{logsOpen ? '▼ 收起' : '▲ 展开'}</span>
        </div>
        {logsOpen && (
          <div className="wb-logs-body">
            {events.length === 0 && <span className="wb-muted">暂无日志</span>}
            {events.map((ev) => (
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
                [{ev.stage}] {ev.message}
              </div>
            ))}
          </div>
        )}
      </div>
    </aside>
  );
}
