import type { QualityReport } from '../../../shared/types.ts';

export function qualityBadge(report?: QualityReport) {
  if (report?.status === 'accepted') {
    return { label: report.manual ? '人工验收通过' : '质检通过', cls: 'wb-badge-ok' };
  }
  if (report?.status === 'needs_iteration') return { label: '需修改', cls: 'wb-badge-err' };
  return { label: '待复核', cls: 'wb-badge-warn' };
}

const dimensions = {
  structure: '结构', transitions: '转场', camera: '运镜', motion: '运动',
  rhythm: '节奏', colour: '色彩', picture: '画面',
} satisfies Record<keyof NonNullable<QualityReport['dimensions']>, string>;

const pct = (score: number) => `${Number((score * 100).toFixed(1))}%`;

interface Props {
  report?: QualityReport;
  disabled: boolean;
  pending: 'recheck' | 'approve' | null;
  onCheck: (action: 'recheck' | 'approve') => void;
  onSeek: (at: number) => void;
  onEdit?: () => void;
}

export function QualityReview({ report, disabled, pending, onCheck, onSeek, onEdit }: Props) {
  const badge = qualityBadge(report);
  const cuts = report?.cuts;
  return (
    <section className="wb-card wb-quality" aria-label="成片质检" aria-busy={Boolean(pending)}>
      <div className="wb-card-title">
        <div className="wb-row" role="status">
          <span>成片质检</span>
          <span className={`wb-badge ${badge.cls}`}>{badge.label}</span>
          {report && <time className="wb-muted" dateTime={report.checkedAt}>{new Date(report.checkedAt).toLocaleString()}</time>}
        </div>
        <button type="button" className="wb-btn wb-btn-sm" disabled={disabled}
          onClick={() => onCheck('recheck')}>
          {pending === 'recheck' ? '质检中…' : '重新质检（本地）'}
        </button>
      </div>
      {!report && <span className="wb-muted">这份成片暂无质检报告。可在本地对比参考片，不会调用付费生成。</span>}
      {report && (
        <>
          <div className="wb-row">
            {typeof report.composite === 'number' && <strong>综合相似度 {pct(report.composite)}</strong>}
            {cuts && (
              <span className="wb-label">
                {cuts.reference ? `切点命中 ${cuts.matched}/${cuts.reference}` : '参考片无切点'} · 成片 {cuts.actual} 个切点
              </span>
            )}
          </div>
          {report.dimensions && (
            <div className="wb-quality-metrics">
              {(Object.keys(dimensions) as (keyof typeof dimensions)[]).map((key) => {
                const score = report.dimensions?.[key];
                if (typeof score !== 'number') return null;
                return (
                  <div key={key} className="wb-field">
                    <span className="wb-label">{dimensions[key]}</span>
                    <strong>{pct(score)}</strong>
                  </div>
                );
              })}
            </div>
          )}
          {report.reasons.length > 0 && (
            <ul className="wb-quality-reasons">
              {report.reasons.map((reason, i) => <li key={i}>{reason}</li>)}
            </ul>
          )}
          {report.issues.length > 0 && (
            <div className="wb-quality-issues">
              {report.issues.map((issue, i) => (
                <div key={i} className="wb-row">
                  <button type="button" className="wb-btn wb-btn-sm" onClick={() => onSeek(issue.fromSec)}>
                    定位镜头 {issue.shot} · {Number(issue.fromSec.toFixed(2))}–{Number(issue.toSec.toFixed(2))}s
                  </button>
                  <span>{issue.reason}{typeof issue.score === 'number' && ` · ${pct(issue.score)}`}</span>
                </div>
              ))}
            </div>
          )}
        </>
      )}
      <div className="wb-row">
        {onEdit && <button type="button" className="wb-btn wb-btn-sm" disabled={disabled} onClick={onEdit}>
          返回②修改分镜或指定重做
        </button>}
        {report?.status === 'needs_review' && report.canApprove && report.artifactHash && (
          <button type="button" className="wb-btn wb-btn-sm wb-btn-primary" disabled={disabled}
            onClick={() => onCheck('approve')}>
            {pending === 'approve' ? '提交中…' : '人工验收通过'}
          </button>
        )}
      </div>
    </section>
  );
}
