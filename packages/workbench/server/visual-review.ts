import { MOTION_LABELS, VISUAL_LIMITS, type JobRecord, type QualityReport, type VisualCheck } from '../shared/types.ts';
import type { FidelityComparison } from './fidelity.ts';
import { isActiveSecondaryShot } from './storyboard.ts';
import { CUT_ROUNDING_SEC, readEvidence, subjectAnchor, visibleParts, type Evidence, type VisionReader } from './vision.ts';

type Shot = FidelityComparison['shots'][number];
type Findings = { failures: string[]; missing: string[]; review: string[] };
const time = (span: Shot['reference'], phase: number) => span.from + phase * (span.to - span.from);

// Split on the same clip boundaries used for generation. The mapped reference
// and the CLI's measured window may differ by a fraction of a template frame.
function intervals(s: Shot, plan: JobRecord['plan']) {
  const ref = plan?.referenceShots?.find(r => r.shot === s.shot);
  const hosts = plan?.shots.filter(c => c.kind === 'host_talk' &&
    (ref ? ref.clipIds.includes(c.id) : plan.shotCount === 1)) ?? [];
  const start = ref?.fromSec ?? s.reference.from;
  const end = ref?.toSec ?? s.reference.to;
  const other = s.other;
  if (!other || other.to <= other.from || end <= start) return [];
  const edges = [start, ...hosts.slice(1).map(c => c.timelineStartSec ?? NaN), end];
  if (edges.some((e, i) => i > 0 && !(e > edges[i - 1]!))) return [];
  // A legacy plan can put an exact layer edge at the rounded CLI cut.
  const layerEdge = (t: number) => !plan?.referenceShots && !!plan?.shots.some(c => isActiveSecondaryShot(c, plan.hasSplitScreen) &&
    (t === (c.splitStartSec ?? plan.splitStartSec ?? 1.5) || t === (c.splitEndSec ?? plan.splitEndSec ?? 5.2)));
  const project = (span: Shot['reference'], t: number) => {
    if (t === start) return span.from;
    if (t === end) return span.to;
    if (Math.abs(start - span.from) <= CUT_ROUNDING_SEC && Math.abs(end - span.to) <= CUT_ROUNDING_SEC) return t;
    return time(span, (t - start) / (end - start));
  };
  return edges.slice(1).flatMap((edge, i) => {
    const host = hosts[i];
    return visibleParts(plan, host, edges[i]!, edge).map(part => {
      return {
        clipId: part.clip?.id, mixed: part.mixed, host: part.clip === host && !part.mixed,
        obscured: part.clip !== host || part.mixed ? host?.id : undefined,
        exactStart: part.start !== start || layerEdge(start),
        exactEnd: part.end !== end || layerEdge(end),
        reference: { from: project(s.reference, part.start), to: project(s.reference, part.end) },
        other: { from: project(other, part.start), to: project(other, part.end) },
      };
    });
  });
}

function verdict(row: Evidence, anchored: boolean) {
  const failures: string[] = [], review: string[] = [], hints: string[] = [];
  for (const key of ['subject', 'semantic'] as const) {
    const [min, auto] = VISUAL_LIMITS[key];
    const score = row[key];
    if (score >= auto) continue;
    const label = key === 'subject' ? '主体外观' : '场景语义';
    (score < min ? failures : review).push(`${label}相似度 ${Math.round(score * 100)}%，低于${score < min ? '最低要求' : '自动通过线'} ${Math.round((score < min ? min : auto) * 100)}%`);
    if (key === 'subject') hints.push(anchored ? '按指定人物图还原主体外观、发型与服装，全段避免人物变化'
      : `保持${row.subjectLabel ?? '主体'}的外形、配色与画面占比，避免中途更换主体`);
    else hints.push(`还原参考镜头的语义，保持${row.action ?? '主体与场景的交互'}的起始状态、过程和结果`);
  }
  const a = row.direction, b = row.otherDirection;
  if (row.reversed) {
    failures.push('语义顺序相反，起始和结果画面倒置');
    hints.push('严格按参考镜头的先后顺序呈现动作，保留起始状态与完成结果，不要倒放');
  }
  if (row.continuity !== undefined && row.continuity < VISUAL_LIMITS.subject[1]) {
    (row.continuity < VISUAL_LIMITS.subject[0] ? failures : review).push('原片重复出镜的主体在成片中外观不连贯');
    hints.push('沿用前一处相同主体的轮廓、材质与配色，不要更换角色');
  }
  if (a === 'unknown' || b === 'unknown') review.push('主体动作方向不确定，请对照起止画面');
  else if (a !== b) {
    const reason = `动作方向不符，参考${MOTION_LABELS[a]}，成片${MOTION_LABELS[b]}`;
    (a === 'still' ? review : failures).push(reason);
    hints.push(a === 'still' ? '保持主体位置稳定' : `主体按观众视角${MOTION_LABELS[a]}运动，保持起止位置与动作方向，不要镜像`);
  }
  if (row.action && row.otherAction && row.action !== row.otherAction) {
    const reason = `动作语义不一致，参考为${row.action}，成片为${row.otherAction}`;
    (row.semantic < VISUAL_LIMITS.semantic[1] ? failures : review).push(reason);
    hints.push(`镜头围绕${row.action}展开，保持动作对象和因果顺序`);
  }
  const status = failures.length ? 'needs_iteration' : review.length ? 'needs_review' : 'accepted';
  return { status, reason: [...failures, ...review].join('，'), hints } as const;
}

export async function inspectVisual(job: JobRecord, comparison: FidelityComparison, report: QualityReport,
  findings: Findings, reader: VisionReader | null, signal: AbortSignal) {
  const shots = report.shots!;
  const windows = comparison.shots.map(s => intervals(s, job.plan));
  const pairs = windows.flat();
  const anchor = subjectAnchor(job);
  const requests = pairs.map(({ reference, other, host, mixed, exactStart, exactEnd }) =>
    ({ reference, other, mixed, exactStart, exactEnd, useAnchor: !!anchor && host }));
  const rows = reader && pairs.length ? await readEvidence(reader, requests, signal,
    pairs.some(p => p.host) ? anchor?.relPath : undefined) : undefined;
  let index = 0, missing = 0, failed = 0, pending = 0;
  for (const [i, group] of windows.entries()) {
    const shot = shots[i]!;
    // Existing CLI advice applies to the whole shot. Do not send it to a
    // hidden host when the failing pixels could belong to an insert.
    if (!group.length && visibleParts(job.plan, undefined, shot.fromSec, shot.toSec).some(p => p.clip || p.mixed)) {
      for (const issue of report.issues) if (issue.shot === shot.shot) delete issue.repairs;
    }
    for (const { obscured } of group) {
      if (!obscured) continue;
      for (const issue of report.issues) {
        if (issue.shot === shot.shot && issue.repairs) delete issue.repairs[obscured];
      }
    }
    const checks: VisualCheck[] = [];
    shot.visual = checks;
    for (const span of group) {
      const row = rows?.[index++];
      if (!row) continue;
      const anchored = !!anchor && span.host;
      const { status, hints, reason } = span.mixed
        ? { status: 'needs_review' as const, hints: [], reason: '画面有多层素材，请分别核对主轨和副轨，无法自动指定重做素材' }
        : verdict(row, anchored);
      const atSec = row.atSec ?? time(span.reference, row.phase);
      const outputAtSec = row.outputAtSec ?? time(span.other, row.phase);
      const { direction, otherDirection, action, otherAction, subject, semantic, reversed, continuity } = row;
      checks.push({ clipId: span.clipId, target: anchored ? 'anchor' : 'reference', status, subject, semantic, direction,
        otherDirection, action, otherAction, reversed, continuity, atSec, outputAtSec });
      if (status === 'accepted') continue;
      if (status === 'needs_iteration') failed++;
      else pending++;
      if (shot.status === 'accepted' || (status === 'needs_iteration' && shot.status === 'needs_review')) {
        Object.assign(shot, { status, atSec, outputAtSec });
      }
      const repairs = span.clipId && hints.length ? { [span.clipId]: '本次修正：' + hints.join('。') + '。' } : undefined;
      report.issues.push({ shot: shot.shot, fromSec: span.reference.from, toSec: span.reference.to,
        reason, atSec, outputAtSec, repairs });
    }
    if (!checks.length || checks.length !== group.length) {
      missing++;
      if (shot.status === 'accepted') shot.status = 'needs_review';
    }
  }
  if (failed) findings.failures.push(`${failed} 段主体、方向或语义未通过，请查看分镜诊断。`);
  if (pending) findings.review.push(`${pending} 段视觉判断存在不确定性，请核对实际画面。`);
  if (missing) findings.missing.push(reader
    ? `${missing} 镜缺少完整视觉证据，请检查本地视觉模型、素材和逐镜时间后重新质检。`
    : '未配置本地视觉分析，主体、动作方向和语义尚未验证。请设置 POPOST_VISION_PYTHON 后重新质检。');
}
