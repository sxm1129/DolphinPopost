import { JOINT_VISUAL_MIN, MOTION_LABELS, SCENE_LIMITS, VISUAL_LIMITS, formatVisualMetric, type JobRecord, type QualityReport, type VisualCheck } from '../shared/types.ts';
import type { FidelityComparison } from './fidelity.ts';
import { isActiveSecondaryShot } from './storyboard.ts';
import { editIntent } from './edit-intent.ts';
import { checkEdit, checkInstance } from './edit-review.ts';
import { validTrack } from './instance-track.ts';
import { evaluateProductLayersOcr, type MeasureVisualOptions } from './product-ocr.ts';
import { CUT_ROUNDING_SEC, readEvidence, subjectAnchor, visibleParts, type Evidence, type VisionReader } from './vision.ts';

type Shot = FidelityComparison['shots'][number];
type Findings = { failures: string[]; missing: string[]; review: string[] };
const time = (span: Shot['reference'], phase: number) => span.from + phase * (span.to - span.from);

// The CLI reports cuts to centiseconds. Recover the actual frame boundary
// only if it is consistent with that rounding and the span stays positive.
export function portraitSpan(span: Shot['reference'], fps?: number, exactStart = false, exactEnd = false) {
  if (!fps || fps < 1 || fps > 120) return span;
  const boundary = (t: number) => {
    const frame = Math.round(t * fps) / fps;
    return Math.abs(t - frame) <= CUT_ROUNDING_SEC ? frame : t;
  };
  const from = exactStart ? span.from : boundary(span.from);
  const to = exactEnd ? span.to : boundary(span.to);
  return to > from ? { from, to } : span;
}

// Split on the same clip boundaries used for generation. The mapped reference
// and the CLI's measured window may differ by a fraction of a template frame.
function intervals(s: Shot, plan: JobRecord['plan']) {
  const ref = plan?.referenceShots?.find(r => r.shot === s.shot);
  const hosts = plan?.shots.filter(c => c.kind === 'host_talk' &&
    (ref ? ref.clipIds.includes(c.id) : plan.shotCount === 1 || !!plan.editInputKey)) ?? [];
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

export function visualVerdict(row: Evidence, anchored: boolean, sourceEdit = false, protect = false) {
  const failures: string[] = [], review: string[] = [], hints: string[] = [];
  const target = sourceEdit && anchored ? row.editTarget : undefined;
  let faceReason: string | undefined;
  const productReasons: string[] = [];
  const scoped = !!target && (target === 'unknown' || protect || row.occluded || !!row.regions || !!row.instance);
  if (target === 'unknown') review.push('替换指令不明确，请指定仅替换人物或物品');
  else if (target && row.instance) faceReason = checkInstance(row.instance, failures, review, productReasons);
  else if (target && row.occluded) review.push('人物遮挡过多，可对比的物品区域不足 15%，请核对替换和保留效果');
  else if (target && row.regions) checkEdit(target, row.regions, failures, review, hints);
  else if (scoped) review.push('无法分别定位人物和物品，请检查遮挡和本地模型 ~/.cache/popost/object_detection_yolox_2022nov.onnx');
  const { instance, scopedScene } = row;
  const eligible = scopedScene && target && protect && !row.occluded && !failures.length && !review.length &&
    row.temporal === 'aligned' && !row.reversed && instance?.segmentation === 'sam2' &&
    instance.recovered === 0 && instance.reidentified === 0 && instance.samples === Math.min(10, instance.tracked) &&
    instance.identity?.status === 'matched' && instance.identity.matched === instance.samples &&
    scopedScene.coverage >= SCENE_LIMITS.minCoverage && scopedScene.outside <= SCENE_LIMITS.maxOutside &&
    scopedScene.error <= SCENE_LIMITS.maxError;
  if (scopedScene !== undefined && !eligible) review.push('替换场景对照证据不足，请核对目标跟踪与背景变化');
  // Review guards can block acceptance but cannot erase a measured failure.
  const scene = scopedScene && (eligible || Math.min(scopedScene.expected, scopedScene.background) < VISUAL_LIMITS.semantic[0])
    ? scopedScene : undefined;
  for (const key of ['subject', 'semantic'] as const) {
    if (scoped && key === 'subject') continue;
    const [min, auto] = VISUAL_LIMITS[key];
    // The original hard floor is unconditional. For a verified replacement
    // both independent comparisons must clear the same semantic thresholds.
    const compareEdit = key === 'semantic' && scene && row.semantic >= min;
    const score = compareEdit ? Math.min(scene.expected, scene.background) : row[key];
    if (score >= auto) continue;
    const label = compareEdit ? (scene.expected <= scene.background ? '预期替换场景' : '目标外背景')
      : key === 'subject' ? '主体外观' : '场景语义';
    (score < min ? failures : review).push(`${label}相似度 ${formatVisualMetric(score, VISUAL_LIMITS[key])}，低于${score < min ? '最低要求' : '自动通过线'} ${Math.round((score < min ? min : auto) * 100)}%`);
    if (key === 'subject') hints.push(sourceEdit ? '将指定主体替换成目标图中的人物或物品，保持外形、材质和颜色一致'
      : anchored ? '按指定人物图还原主体外观、发型与服装，全段避免人物变化'
      : `保持${row.subjectLabel ?? '主体'}的外形、配色与画面占比，避免中途更换主体`);
    else hints.push(`还原参考镜头的语义，保持${row.action ?? '主体与场景的交互'}的起始状态、过程和结果`);
  }
  if (!scoped && sourceEdit && anchored && row.editMatch) {
    // A close match can already exist in the original. Allow small codec fluctuations.
    const gain = Math.round((row.editMatch.after - row.editMatch.before) * 10_000);
    if (gain <= 100) review.push('目标图平均匹配度提升不超过 1 个百分点，请核实是否完成指定替换');
  }
  const a = row.direction, b = row.otherDirection;
  const joint = !anchored && !failures.length && row.pairedFloor !== undefined && row.pairedFloor < JOINT_VISUAL_MIN;
  if (joint) {
    failures.push(`同一帧的主体外观和场景语义均低于 ${JOINT_VISUAL_MIN * 100}%`);
  }
  if (row.reversed) {
    failures.push('语义顺序相反，起始和结果画面倒置');
    hints.push('严格按参考镜头的先后顺序呈现动作，保留起始状态与完成结果，不要倒放');
  }
  if (row.continuity !== undefined && row.continuity < VISUAL_LIMITS.subject[1]) {
    (row.continuity < VISUAL_LIMITS.subject[0] ? failures : review).push('原片重复出镜的主体在成片中外观不连贯');
    hints.push('沿用前一处相同主体的轮廓、材质与配色，不要更换角色');
  }
  if (row.temporal === 'mirrored') {
    failures.push('成片的运动轨迹与参考画面水平镜像');
    hints.push('按原片保留主体左右位置、移动方向和构图，不要水平镜像');
  } else if (row.temporal === 'frozen') {
    failures.push('参考片持续变化，成片定格');
    hints.push('按原片的动作节奏连续推进，避免中途定格或用静帧代替动作');
  } else if (a === 'unknown' || b === 'unknown') {
    if (row.temporal !== 'aligned' || a === 'still' || b === 'still') review.push('主体动作方向不确定，请对照起止画面');
  } else if (a !== b) {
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
  const reasons = [...failures, ...review];
  const productSet = new Set(productReasons);
  return { status, reason: reasons.join('，'), hints, joint, faceReason, productReasons,
    nonProductReason: reasons.filter(message => !productSet.has(message)).join('，'),
    sampleReason: reasons.filter(message => message !== faceReason && !productSet.has(message)).join('，') } as const;
}

export async function measureVisual(job: JobRecord, comparison: FidelityComparison,
  reader: VisionReader | null, signal: AbortSignal, options?: MeasureVisualOptions) {
  const windows = comparison.shots.map(s => intervals(s, job.plan));
  const pairs = windows.flat();
  const anchor = subjectAnchor(job);
  const editing = job.anchorStrategy === 'source_edit';
  const edit = editing ? editIntent(job) : undefined;
  const requests = pairs.map(({ reference, other, host, mixed, exactStart, exactEnd }) =>
    ({ reference, other, mixed, exactStart, exactEnd, useAnchor: !!anchor && host, sourceEdit: editing && host,
      ...(edit && host ? { edit } : {}),
      ...(edit?.target === 'person' && host && job.editBox && job.plan?.portraitEdit ? { portrait: true } : {}),
      ...(edit && host && job.editBox ? { track: job.plan?.editTrack ?? null } : {}) }));
  const rows = reader && pairs.length && (!editing || anchor) ? await readEvidence(reader, requests, signal,
    pairs.some(p => p.host) ? anchor?.relPath : undefined) : undefined;
  const bound = !rows?.some(row => row?.scopedScene) || validTrack(job.plan?.editTrack, job);
  const productOverrides = editing && !!anchor && rows
    ? await evaluateProductLayersOcr(job, pairs, rows, signal, options)
    : undefined;
  let next = 0;
  const evidence = windows.map(group => group.map(span => {
    const idx = next++;
    const rawRow = rows?.[idx];
    if (!rawRow) return;
    const product = productOverrides?.get(idx);
    const row = product && rawRow.instance
      ? { ...rawRow, instance: { ...rawRow.instance, product } }
      : rawRow;
    if (row.scopedScene && !bound) row.scopedScene = null;
    const verdict = visualVerdict(row, !!anchor && span.host, editing, edit?.protect);
    return { row, verdict };
  }));
  const verified = evidence.map((group, i) => editing && !!anchor && group.length === 1 &&
    windows[i]?.[0]?.host === true && !!(group[0]?.row.regions || group[0]?.row.instance) &&
    group[0].verdict.status === 'accepted');
  return { evidence, verified, windows, editing, anchor, reader };
}

export function inspectVisual(job: JobRecord, report: QualityReport, findings: Findings,
  { evidence, windows, editing, anchor, reader }: Awaited<ReturnType<typeof measureVisual>>) {
  const shots = report.shots!;
  let missing = 0, failed = 0, pending = 0;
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
    for (const [j, span] of group.entries()) {
      const result = evidence[i]![j];
      if (!result) continue;
      const { row, verdict } = result;
      const anchored = !!anchor && span.host;
      const { status, hints, reason, joint } = span.mixed
        ? { status: 'needs_review' as const, hints: [], joint: false, reason: '画面有多层素材，请分别核对主轨和副轨，无法自动指定重做素材' }
        : verdict;
      const atSec = (joint ? row.pairedAtSec : undefined) ?? row.atSec ?? time(span.reference, row.phase);
      const outputAtSec = (joint ? row.pairedOutputAtSec : undefined) ?? row.outputAtSec ?? time(span.other, row.phase);
      const { direction, otherDirection, action, otherAction, subject, semantic, reversed, continuity, temporal, pairedFloor } = row;
      checks.push({ clipId: span.clipId, target: anchored ? 'anchor' : 'reference', status, subject, semantic, direction,
        otherDirection, action, otherAction, reversed, continuity, temporal, pairedFloor, editMatch: row.editMatch,
        editTarget: row.editTarget, regions: row.regions, instance: row.instance, scopedScene: row.scopedScene ?? undefined,
        atSec, outputAtSec });
      if (status === 'accepted') continue;
      if (status === 'needs_iteration') failed++;
      else pending++;
      const range = { shot: shot.shot, fromSec: span.reference.from, toSec: span.reference.to };
      // Preserve the actual pair. Inverting output time after decoder frame
      // rounding is lossy, so only estimate it for legacy evidence.
      const conflict = row.instance?.portrait?.firstConflictSec;
      const fps = job.plan?.editTrack?.fps;
      const other = portraitSpan(span.other, fps, span.exactStart, span.exactEnd);
      const reference = portraitSpan(span.reference, fps, span.exactStart, span.exactEnd);
      const face = !span.mixed && verdict.faceReason && conflict !== undefined &&
        conflict >= other.from - 1e-6 && conflict < other.to ? {
          atSec: row.instance?.portrait?.firstConflictRefSec ??
            time(reference, Math.max(0, conflict - other.from) / (other.to - other.from)),
          outputAtSec: conflict, reason: verdict.faceReason,
        } : undefined;
      if (face) report.issues.push({ ...range, ...face, provenance: 'face' });
      if (shot.status === 'accepted' || (status === 'needs_iteration' && shot.status === 'needs_review')) {
        Object.assign(shot, { status, atSec: face?.atSec ?? atSec, outputAtSec: face?.outputAtSec ?? outputAtSec });
      }
      const separateProduct = !span.mixed && verdict.productReasons.length > 0;
      const sampleReason = face ? verdict.sampleReason : separateProduct ? verdict.nonProductReason : reason;
      if (sampleReason) {
        const scope = editing ? `第${shot.shot}镜（${span.reference.from}–${span.reference.to} 秒）` : '';
        const repairs = span.clipId && hints.length ? { [span.clipId]: scope + '本次修正：' + hints.join('。') + '。' } : undefined;
        report.issues.push({
          ...range,
          reason: sampleReason,
          atSec,
          outputAtSec,
          repairs,
          provenance: 'sample',
        });
      }
      if (separateProduct) {
        report.issues.push({
          ...range,
          reason: verdict.productReasons.join('，'),
          atSec,
          outputAtSec,
          provenance: 'product',
        });
      }
    }
    if (!checks.length || checks.length !== group.length) {
      missing++;
      if (shot.status === 'accepted') shot.status = 'needs_review';
    }
  }
  if (failed) findings.failures.push(`${failed} 段主体、方向或语义未通过，请查看分镜诊断。`);
  if (pending) findings.review.push(`${pending} 段视觉判断存在不确定性，请核对实际画面。`);
  if (missing) findings.missing.push(editing && !anchor ? '缺少编辑目标图，请重新上传并拆解后验收。' : reader
    ? `${missing} 镜缺少完整视觉证据，请检查本地视觉模型、素材和逐镜时间后重新质检。`
    : '未配置本地视觉分析，主体、动作方向和语义尚未验证。请设置 POPOST_VISION_PYTHON 后重新质检。');
}
