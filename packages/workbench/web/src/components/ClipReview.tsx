import type { CostEstimate, JobPlan, PlannedShot, QualityReport } from '../../../shared/types.ts';
import { formatEstimatePrice } from '../api.ts';

export function isActiveClip(plan: JobPlan, clip: PlannedShot): boolean {
  return clip.kind !== 'broll' || plan.hasSplitScreen || clip.mode !== undefined;
}

const seconds = (n: number) => `${Number(n.toFixed(2))}s`;

function usedDuration(plan: JobPlan, clip: PlannedShot): number | undefined {
  const host = clip.kind === 'host_talk';
  const start = host ? clip.timelineStartSec : clip.splitStartSec ?? plan.splitStartSec;
  const end = host ? clip.timelineEndSec : clip.splitEndSec ?? plan.splitEndSec;
  return start !== undefined && end !== undefined ? end - start : undefined;
}

export function ClipReference({ plan, clip, quality }: {
  plan: JobPlan;
  clip: PlannedShot;
  quality?: QualityReport;
}) {
  const shots = plan.referenceShots?.filter((s) => s.clipIds.includes(clip.id));
  if (!shots?.length) return null;
  return (
    <div className="wb-field">
      {shots.map((shot) => {
        const issues = quality?.issues.filter((issue) => issue.shot === shot.shot);
        return (
          <div key={shot.shot} className="wb-field">
            <div className="wb-row">
              <strong>参考镜头 {shot.shot}</strong>
              <span className="wb-label">{seconds(shot.fromSec)} – {seconds(shot.toSec)}</span>
              {shot.clipIds.length > 1 && (
                <span className="wb-badge wb-badge-accent">
                  第 {shot.clipIds.indexOf(clip.id) + 1}/{shot.clipIds.length} 段
                </span>
              )}
            </div>
            {shot.cue && <span className="wb-label">{shot.cue}</span>}
            {issues?.length ? (
              <div className="wb-alert-warn">上次质检 · {issues.map((issue) => issue.reason).join('；')}</div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

export function ClipCostReview({ plan, activeClips, estimate, redoClipIds }: {
  plan: JobPlan;
  activeClips: PlannedShot[];
  estimate: CostEstimate | null;
  redoClipIds: string[];
}) {
  const redo = redoClipIds.length > 0;
  const clips = redo ? activeClips.filter((clip) => redoClipIds.includes(clip.id)) : activeClips;
  const prices = clips.map((clip) => estimate?.items.find((item) => item.clipId === clip.id)?.estimatedCny);
  const subtotal = prices.every((p) => typeof p === 'number') ? prices.reduce<number>((a, b) => a + (b ?? 0), 0) : null;
  const total = redo ? subtotal : estimate?.totalCny;
  return (
    <>
      <div className="wb-row">
        <strong>{clips.length} 段 · 请求 {seconds(clips.reduce((acc, clip) => acc + clip.seconds, 0))}</strong>
        <span className="wb-muted">成片目标 {seconds(plan.referenceDurationSec)}</span>
      </div>
      <div className="wb-muted">
        {redo
          ? '仅付费重做下列视频。其余素材如缺少缓存或参数不一致，会停止提交。配音等费用可能另计。'
          : '按请求时长预估，合成时按时间轴裁切。最多同时生成 2 段，已缓存且参数一致的素材会复用。'}
      </div>
      {clips.map((clip, i) => {
        const used = usedDuration(plan, clip);
        return (
          <div key={clip.id} className="wb-row wb-label" style={{ justifyContent: 'space-between' }}>
            <span>{clip.id} · 请求 {seconds(clip.seconds)}{used !== undefined && ` · 使用 ${seconds(used)}`} · {clip.aspect}</span>
            <span>{formatEstimatePrice(prices[i] ?? null, estimate?.currency, '按平台账单计费')}</span>
          </div>
        );
      })}
      {!redo && estimate?.items.filter((item) => !item.clipId).map((item, i) => (
        <div key={i} className="wb-row wb-label" style={{ justifyContent: 'space-between' }}>
          <span>{item.label} · {item.detail}</span>
          <span>{formatEstimatePrice(item.estimatedCny, estimate.currency, '未计价')}</span>
        </div>
      ))}
      {typeof total === 'number' ? (
        <div className="wb-row" style={{ justifyContent: 'space-between' }}>
          <strong>{redo ? '所选视频预估小计' : '全案预估合计'}</strong>
          <strong>{formatEstimatePrice(total, estimate?.currency)}</strong>
        </div>
      ) : (
        <div className="wb-alert-warn" role="status">报价不完整，实际费用以平台账单为准。</div>
      )}
      {!redo && estimate?.omittedCosts?.length ? (
        <div className="wb-muted">未计入项 · {estimate.omittedCosts.join('、')}</div>
      ) : null}
    </>
  );
}
