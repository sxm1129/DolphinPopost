import type { ReactNode } from 'react';
import type { DirectorScene, QualityReport } from '../../../shared/types.ts';
import { qualityBadge } from './QualityReview.tsx';
import './DirectorDelivery.css';

interface Props {
  report?: QualityReport;
  scenes: DirectorScene[];
  onSeek: (reference: number, output?: number) => void;
  comparison: ReactNode;
  download: ReactNode;
  actions?: ReactNode;
  notice?: ReactNode;
  children: ReactNode;
}

function timecode(seconds: number) {
  const ticks = Math.round(seconds * 100);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(Math.floor(ticks / 6000))}:${pad(Math.floor(ticks / 100) % 60)}.${pad(ticks % 100)}`;
}

function reviewAction(issue: QualityReport['issues'][number]) {
  switch (issue.provenance) {
    case 'face': return '首个冲突帧。对照前后的人脸，留意转头、背身或遮挡造成的误判。';
    case 'occlusion': return '检查遮挡物经过时是否出现重影，以及露出后的面部是否连贯。';
    case 'rim': return '对照发丝和背景交界处，检查亮边、旧轮廓和闪烁。';
    case 'product': return '商品文字或轮廓复核。对照原片与参考商品图，确认包装字迹、比例及手指遮挡自然。';
  }
  const prefix = issue.provenance === 'sample' ? '镜内抽样帧。' : '';
  return prefix + (issue.repairs && Object.keys(issue.repairs).length
    ? '对照前后画面，需要调整时可返回方案修改。' : '对照前后画面，确认差异是否影响观看。');
}

function reviewPoints(report: QualityReport) {
  const points = report.issues.map(issue => ({
    shot: issue.shot, at: issue.atSec ?? issue.fromSec, output: issue.outputAtSec, reason: issue.reason,
    action: reviewAction(issue),
    layerLabel: issue.layerLabel,
  }));
  for (const shot of report.shots ?? []) {
    if (shot.status === 'accepted' && !shot.cutIssue) continue;
    if (points.some(point => point.shot === shot.shot) && !shot.cutIssue) continue;
    points.push({
      shot: shot.shot, at: shot.atSec, output: shot.outputAtSec,
      reason: shot.cutIssue ? '原片与成片的切点未对齐' : '这段画面需要人工核对',
      action: shot.cutIssue ? '此处为镜内参考帧，请对照镜头前后的切换时刻。' : '检查人物、物品和动作是否连贯。',
      layerLabel: undefined,
    });
  }
  return points.sort((a, b) => (a.output ?? a.at) - (b.output ?? b.at));
}

export function DirectorDelivery({ report, scenes, onSeek, comparison, download, actions, notice, children }: Props) {
  const badge = qualityBadge(report);
  const points = report && report.status !== 'accepted' ? reviewPoints(report) : [];
  return <>
    <section className="wb-card wb-director-delivery">
      <div className="wb-card-title">
        <div className="wb-row" role="status">
          <span>原片与成片对比</span>
          <span className={`wb-badge ${badge.cls}`}>{badge.label}</span>
        </div>
        {download}
      </div>
      {comparison}
      {actions && (
        <div className="wb-director-actions" role="group" aria-label="成片处理操作">
          {actions}
        </div>
      )}
      {notice}
      {!report && <div className="wb-label">暂无质检报告。展开下方高级选项，重新进行本地质检。</div>}
      {report && report.status !== 'accepted' && !points.length && (
        <div className="wb-label">{report.reasons[0] || '请播放整片，核对画面和声音。'}</div>
      )}
      {points.length > 0 && (
        <section aria-label="重点复核" className="wb-director-checks">
          <div className="wb-card-title">
            <span>重点复核 · {points.length} 处</span>
            <span className="wb-label">点击成片时间，暂停并对照原片</span>
          </div>
          <ol>
            {points.map(({ shot, at, output, reason, action, layerLabel }, index) => (
              <li key={index}>
                <button type="button" className="wb-btn wb-btn-sm"
                  aria-label={`定位第 ${shot} 镜，成片 ${timecode(output ?? at)}，原片 ${timecode(at)}`}
                  onClick={() => onSeek(at, output)}>
                  {timecode(output ?? at)}
                </button>
                <div>
                  <strong>
                    {layerLabel ? `[${layerLabel}] ` : ''}第 {shot} 镜 · {reason}
                  </strong>
                  <div className="wb-label">{action}</div>
                </div>
              </li>
            ))}
          </ol>
        </section>
      )}
      {scenes.length > 0 && (
        <details aria-label="原片观察" className="wb-director-checks">
          <summary>原片观察 · 生成前记录的 {scenes.length} 个镜头</summary>
          <ol>
            {scenes.map(({ sampleSec, risk, preserve }, index) => (
              <li key={index}>
                <button type="button" className="wb-btn wb-btn-sm"
                  aria-label={`定位原片第 ${index + 1} 镜 ${timecode(sampleSec)}`}
                  onClick={() => onSeek(sampleSec)}>
                  {timecode(sampleSec)}
                </button>
                <div>
                  <strong>第 {index + 1} 镜 · {risk}</strong>
                  <div className="wb-label">{preserve}</div>
                </div>
              </li>
            ))}
          </ol>
        </details>
      )}
    </section>
    <details className="wb-director-advanced">
      <summary>高级选项 · 质检详情、修改与验收、Studio 精修</summary>
      {children}
    </details>
  </>;
}
