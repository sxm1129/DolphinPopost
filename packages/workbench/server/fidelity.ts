import { FIDELITY_LIMITS, type EventCounts, type JobPlan, type QualityReport, type ShotQuality } from '../shared/types.ts';
import { templateInterval } from './reference-shot-cues.ts';

const DIMENSIONS = ['structure', 'transitions', 'camera', 'motion', 'rhythm', 'colour', 'picture'] as const;
const LABELS = {
  composite: '综合相似度', shot: '单镜相似度', structure: '结构', transitions: '转场', camera: '运镜',
  motion: '运动事件', rhythm: '节奏', colour: '色彩', picture: '画面',
};
const percent = (n: number) => Number((n * 100).toFixed(1)) + '%';
const count = (n: number) => Number.isSafeInteger(n) && n >= 0;
const score = (v: number) => Number.isFinite(v) && v >= 0 && v <= 1;
type Metric = keyof typeof FIDELITY_LIMITS;
type Span = { from: number; to: number };
interface MissedEvent {
  fromSec: number;
  toSec: number;
  kind: string;
  how?: string;
  direction?: string;
  box?: number[];
}

interface Shot {
  shot: number;
  score: number;
  paired: 'cuts' | 'share';
  reference: Span;
  other?: Span;
  at?: { reference?: number; other: number };
  change?: { other: Span };
  scores?: ShotQuality['scores'];
  cameraScore?: number;
  motionAmount?: { reference: number; other: number; ratio: number };
  motionEvents?: EventCounts & { missed: MissedEvent[] };
}

export interface FidelityComparison {
  composite: number;
  dimensions: Record<typeof DIMENSIONS[number], {
    score: number; n: number;
    detail?: { paired: number; reference: number; other: number; offset?: number };
  }>;
  shots: Shot[];
  stillShots?: { shots: { shot: number }[] };
}

interface Findings {
  failures: string[];
  review: string[];
  missing: string[];
}

/** Reject an incomplete compare before using any of its timestamps or scores. */
export function complete(c: FidelityComparison, expected: number): boolean {
  const cuts = c.dimensions?.structure?.detail;
  return !!cuts && count(cuts.reference) && count(cuts.other) && count(cuts.paired) &&
    cuts.paired <= Math.min(cuts.reference, cuts.other) && Number.isFinite(cuts.offset ?? 0) &&
    score(c.composite) && DIMENSIONS.every(key => {
      const part = c.dimensions[key];
      return part && score(part.score) && count(part.n);
    }) && Array.isArray(c.shots) && c.shots.length === expected && expected > 0 &&
    c.shots.every((s, i) => s?.shot === i + 1 && score(s.score) &&
      (s.paired === 'cuts' || s.paired === 'share') && Number.isFinite(s.reference?.from) &&
      Number.isFinite(s.reference.to) && s.reference.from >= 0 && s.reference.to > s.reference.from &&
      (s.at === undefined || (Number.isFinite(s.at?.other) && s.at.other >= 0 &&
        (s.at.reference === undefined || (Number.isFinite(s.at.reference) && s.at.reference >= 0)))) &&
      (s.other === undefined || (Number.isFinite(s.other?.from) && Number.isFinite(s.other.to) &&
        s.other.from >= 0 && s.other.to >= s.other.from)) &&
      (s.change === undefined || Number.isFinite(s.change?.other?.from)) &&
      (s.cameraScore === undefined || score(s.cameraScore)) &&
      (!s.scores || Object.values(s.scores).every(score)) &&
      (s.motionAmount === undefined || [s.motionAmount?.reference, s.motionAmount?.other, s.motionAmount?.ratio]
        .every(v => Number.isFinite(v) && v >= 0))) &&
    (!c.stillShots || Array.isArray(c.stillShots.shots) && c.stillShots.shots.every(s => count(s?.shot) && s.shot > 0 && s.shot <= expected));
}

function validEvents(events: Shot['motionEvents']): events is NonNullable<Shot['motionEvents']> {
  return !!events && count(events.reference) && count(events.other) && count(events.matched) &&
    events.matched <= Math.min(events.reference, events.other) &&
    Array.isArray(events.missed) && events.missed.length === events.reference - events.matched &&
    events.missed.every(e => Number.isFinite(e?.fromSec) && Number.isFinite(e?.toSec) &&
      e.fromSec >= 0 && e.toSec > e.fromSec && ['appear', 'disappear', 'change'].includes(e.kind));
}

function grade(key: Metric, value: number, finding: Findings, label = LABELS[key]) {
  const [minimum, auto] = FIDELITY_LIMITS[key];
  if (value >= auto) return;
  const hard = value < minimum;
  const line = hard ? '最低要求 ' + percent(minimum) : '自动通过线 ' + percent(auto);
  (hard ? finding.failures : finding.review).push(`${label} ${percent(value)}，低于${line}`);
}

const ACTIONS = new Map([['appear', '出现'], ['disappear', '消失'], ['change', '变化']]);
const EFFECTS = new Map([['instant', '瞬时'], ['fade', '渐变'], ['slide', '滑动'], ['scale', '缩放'], ['wipe', '擦除']]);
const DIRECTIONS = new Map([['left', '向左'], ['right', '向右'], ['up', '向上'], ['down', '向下']]);

function describeEvent(e: MissedEvent, start: number, end: number) {
  const box = e.box;
  const where = Array.isArray(box) && box.length === 4 && box.every(score)
    ? `画面左起${percent(box[0]!)}、上起${percent(box[1]!)}，宽${percent(box[2]!)}、高${percent(box[3]!)}的区域` : '对应区域';
  const effect = EFFECTS.get(e.how ?? '');
  const motion = [DIRECTIONS.get(e.direction ?? ''), effect, e.kind === 'change' && effect === '渐变' ? '' : ACTIONS.get(e.kind)].filter(Boolean).join('');
  return `本段 ${Math.max(0, e.fromSec - start).toFixed(2)}–${(Math.min(end, e.toSec) - start).toFixed(2)} 秒，在${where}完成${motion}`;
}

// Repair hints are optional edits. A long shot may contain multiple separately billed clips.
function clipRepairs(plan: JobPlan | null, s: Shot, actions: string[], missed: MissedEvent[], fps?: number) {
  const ref = plan?.referenceShots?.find(r => r.shot === s.shot);
  if (!plan || (!ref && plan.shotCount !== 1 && !plan.editInputKey)) return;
  // The single-shot speech planner can split between frames. Quantize both
  // the split and the events on the template clock, just like the original cues.
  const rate = fps && Number.isFinite(fps) && fps >= 1 && fps <= 120 ? fps : undefined;
  const boundary = (seconds: number) => rate ? Math.round(seconds * rate) / rate : seconds;
  const timed = rate ? missed.flatMap(e => {
    const span = templateInterval(e.fromSec * rate, e.toSec * rate,
      Math.round((ref?.fromSec ?? s.reference.from) * rate), Math.round((ref?.toSec ?? s.reference.to) * rate));
    return span ? [{ ...e, fromSec: span.start / rate, toSec: span.end / rate }] : [];
  }) : missed;
  const repairs: Record<string, string> = {};
  for (const clip of plan.shots) {
    if (clip.kind !== 'host_talk' || (ref && !ref.clipIds.includes(clip.id))) continue;
    const start = boundary(clip.timelineStartSec ?? ref?.fromSec ?? s.reference.from);
    const end = boundary(clip.timelineEndSec ?? ref?.toSec ?? s.reference.to);
    if (end <= start) continue;
    const events = timed.filter(e => e.toSec > start && e.fromSec < end).slice(0, 3);
    const hints = [...events.map(e => describeEvent(e, start, end)), ...actions];
    const scope = plan.editInputKey ? `第${s.shot}镜（${s.reference.from}–${s.reference.to} 秒）` : '';
    if (hints.length) repairs[clip.id] = scope + '本次修正：' + hints.join('。') + '。';
  }
  return Object.keys(repairs).length ? repairs : undefined;
}

// A small, low-contrast event can disappear from the detector after re-encoding.
// Flag the ambiguity for side-by-side inspection without relaxing acceptance.
function possibleMiss(shot: Shot) {
  const ratio = shot.motionAmount?.ratio;
  if (!validEvents(shot.motionEvents) || !shot.motionEvents.missed.length ||
      ratio === undefined || ratio < .9 || ratio > 1.1) return false;
  const { picture = 0, colour = 0 } = shot.scores ?? {};
  if (picture >= .98 && colour >= .95) return true;
  // A transcode can shift the palette even when the motion is unchanged.
  // Only suppress retry prompts for small changes, never appearances or exits.
  return picture >= .99 && colour >= .9 && ratio >= .95 && ratio <= 1.05 &&
    shot.motionEvents.missed.every(({ kind, box }) => kind === 'change' && Array.isArray(box) &&
      box.length === 4 && box.every(score) && box[2]! > 0 && box[3]! > 0 && box[2]! * box[3]! <= .02);
}

function checkMotionTotals(c: FidelityComparison, report: QualityReport, findings: Findings) {
  const { n, detail } = c.dimensions.motion;
  const totals = { reference: 0, other: 0, matched: 0 };
  const consistent = c.shots.every(({ motionEvents: events }) => {
    if (!validEvents(events)) return false;
    totals.reference += events.reference;
    totals.other += events.other;
    totals.matched += events.matched;
    return true;
  });
  // n counts the union of events, with each matched pair counted once.
  if (!consistent || totals.reference !== detail?.reference || totals.other !== detail.other ||
      totals.reference + totals.other - totals.matched !== n) {
    findings.missing.push('逐镜运动事件证据缺失或与总数不符，请更新本地 CLI 后重新质检。');
    // If every row was present but the totals disagree, no individual row can vouch for the count.
    return consistent ? 'mismatch' : 'incomplete';
  }
  report.motionEvents = totals;
  if (totals.matched < totals.reference) {
    const hint = c.shots.some(possibleMiss)
      ? '部分镜头画面高度接近，转码可能导致漏检。请先逐帧对照，再决定是否重做。'
      : '请对照参考片补齐缺失的局部动作。';
    findings.failures.push(`运动事件只命中 ${totals.matched}/${totals.reference}，${hint}`);
  }
  return 'verified';
}

function seekTimes(s: Shot, missed?: MissedEvent) {
  // A missed event has no matching frame. Map its phase within this shot,
  // rather than borrowing the worst picture's time or scaling the whole film.
  const atSec = missed?.fromSec ?? s.at?.reference ?? s.at?.other ?? s.reference.from;
  if (!missed && s.at) return { atSec, outputAtSec: s.at.other };
  const phase = Math.min(1, Math.max(0, (atSec - s.reference.from) / (s.reference.to - s.reference.from)));
  const outputAtSec = s.other ? s.other.from + phase * (s.other.to - s.other.from) : atSec;
  return { atSec, outputAtSec };
}

interface ShotChecks {
  still: boolean;
  cutIssue: boolean;
  eventMismatch: boolean;
  cameraMismatch: boolean;
  editAligned: boolean;
}

function evidenceProblem(scores: ShotQuality['scores'], events: EventCounts | undefined, checks: Pick<ShotChecks, 'eventMismatch' | 'cameraMismatch'>) {
  const missing: string[] = [];
  if (!events || checks.eventMismatch) missing.push('运动事件');
  if (scores.picture === undefined) missing.push('画面');
  if (scores.colour === undefined) missing.push('色彩');
  if (checks.cameraMismatch) missing.push('运镜');
  return missing.length ? `${missing.join('、')}证据缺失或不一致，请重新质检` : undefined;
}

// Earlier reports only blocked the whole film. Correct their misleading shot
// badges on read, keeping the saved verdict and artifact evidence untouched.
export function reviewStoredShots(report: QualityReport): QualityReport {
  if (!report.shots?.length || report.shots.every(s => s.outputAtSec !== undefined)) return report;
  const eventMismatch = !report.motionEvents && report.shots.every(s => s.motionEvents);
  const cameraMismatch = report.dimensions?.camera !== undefined && !report.shots.some(s => s.scores?.camera !== undefined);
  const issues = [...report.issues];
  const shots = report.shots.map(s => {
    if (s.status !== 'accepted') return s;
    const reason = evidenceProblem(s.scores ?? {}, s.motionEvents, { eventMismatch, cameraMismatch });
    if (!reason) return s;
    issues.push({ shot: s.shot, fromSec: s.fromSec, toSec: s.toSec, atSec: s.atSec, score: s.score, reason });
    return { ...s, status: 'needs_review' as const };
  });
  if (issues.length === report.issues.length) return report;
  return { ...report, shots, issues, manual: false, canApprove: false,
    status: report.status === 'needs_iteration' ? 'needs_iteration' : 'needs_review' };
}

function inspectShot(s: Shot, checks: ShotChecks, plan: JobPlan | null, report: QualityReport, fps?: number): ShotQuality {
  const { from, to } = s.reference;
  const scores = { ...s.scores, ...(s.cameraScore === undefined ? {} : { camera: s.cameraScore }) };
  const events = validEvents(s.motionEvents) ? s.motionEvents : undefined;
  const missed = events?.missed ?? [];
  const local: Findings = { failures: [], review: [], missing: [] };
  const actions: string[] = [];
  const missing = evidenceProblem(scores, events, checks);
  if (missing) local.review.push(missing);
  // A recognisable edit can still miss the delivery cut. Keep that failure
  // on the film and report the affected boundary alongside the local result.
  const amount = s.motionAmount;
  const localEdit = checks.editAligned && !missing && !checks.still && !!events && !events.reference &&
    !!amount && Math.min(amount.reference, amount.other) >= 2 && amount.ratio >= .8 && amount.ratio <= 1.25 &&
    Math.abs(amount.other / amount.reference - amount.ratio) <= .02;
  if (checks.cutIssue && !localEdit) local.failures.push('对照参考片核准切镜时刻');
  if (checks.still) {
    local.failures.push('画面静止，检查动作是否持续');
    actions.push('保持主体动作贯穿全镜，动作结束前不要停帧');
  }
  const uncertain = possibleMiss(s);
  if (missed.length) local.failures.push(`${missed.length} 个运动事件未匹配，首个在 ${missed[0]!.fromSec.toFixed(2)} 秒` +
    (uncertain ? '，画面高度接近，请先对照局部动作以排除漏检' : ''));
  if (!localEdit && events && events.other > events.matched) {
    local.review.push('出现参考片未匹配的动作');
    actions.push('减少额外的局部变化、闪烁和突然入画的元素');
  }
  // The same noise floor and range as popost video compare's motionAmount.less/more.
  if (amount && Math.max(amount.reference, amount.other) >= 2 && (amount.ratio < 0.5 || amount.ratio > 2)) {
    local.failures.push(`运动量为参考片的 ${amount.ratio} 倍，超出 0.5–2 倍范围`);
    actions.push(amount.ratio < 0.5 ? '增加主体动作的幅度与持续时间，避免空等' : '减小主体动作幅度，减少不必要的快速运镜');
  }
  // A deliberate replacement changes pixels. Only independent region and
  // trajectory evidence may resolve soft picture/shot warnings. Keep hard floors.
  if (!localEdit || s.score < FIDELITY_LIMITS.shot[0]) grade('shot', s.score, local);
  const details = [
    ['picture', 'picture', '还原主体在画面中的占比、位置、轮廓和明暗分布'],
    ['colour', 'colour', '严格保持指定背景色、主色占比与明暗对比，不添加额外滤镜'],
    ['motion', 'motion', '按指定节拍完成动作的起势、推进与收尾'],
    ['camera', 'camera', '按参考运镜的方向和速度移动，保持主体相对位置'],
    ['transition', 'transitions', '为既定转场保持出入镜构图稳定，不在素材内自行切镜'],
  ] as const;
  for (const [part, key, hint] of details) {
    const value = scores[part];
    if (value === undefined || value >= FIDELITY_LIMITS[key][1]) continue;
    if (localEdit && (part === 'motion' || part === 'picture') && value >= FIDELITY_LIMITS[key][0]) continue;
    grade(key, value, local, part === 'motion' ? '镜内运动' : LABELS[key]);
    if (part !== 'motion' || !uncertain) actions.push(hint);
  }
  const status = local.failures.length ? 'needs_iteration' : local.review.length ? 'needs_review' : 'accepted';
  const times = seekTimes(s, missed[0]);
  if (status !== 'accepted') {
    const repairs = clipRepairs(plan, s, actions, uncertain ? [] : missed, fps);
    report.issues.push({ shot: s.shot, fromSec: from, toSec: to, ...times, score: s.score,
      reason: [...local.failures, ...local.review].join('，'), ...(repairs ? { repairs } : {}) });
  }
  return {
    shot: s.shot, fromSec: from, toSec: to, ...times, score: s.score, scores, status,
    ...(localEdit ? { continuousEdit: true, cutIssue: checks.cutIssue } : {}),
    ...(amount ? { motionRatio: amount.ratio } : {}),
    ...(events ? { motionEvents: { reference: events.reference, other: events.other, matched: events.matched } } : {}),
  };
}

export function inspectComparison(c: FidelityComparison, report: QualityReport, findings: Findings, plan: JobPlan | null,
  fps?: number, verified: boolean[] = []) {
  const { paired, reference, other, offset } = c.dimensions.structure.detail!;
  report.composite = c.composite;
  report.cuts = { matched: paired, reference, actual: other };
  report.dimensions = {};
  grade('composite', c.composite, findings);
  const motion = checkMotionTotals(c, report, findings);
  const noEvents = !!plan?.editInputKey && motion === 'verified' && report.motionEvents?.reference === 0;
  for (const key of DIMENSIONS) {
    const part = c.dimensions[key];
    if (!part.n) continue;
    if (key === 'motion' && noEvents && verified.length === c.shots.length && verified.every(Boolean)) {
      findings.review.push('参考片无离散运动事件，请核对成片新增的局部变化。连续运动见逐镜轨迹。');
      continue;
    }
    report.dimensions[key] = part.score;
    grade(key, part.score, findings);
  }
  const eventMismatch = motion === 'mismatch';
  const cameraDelta = c.dimensions.camera.n - c.shots.filter(s => s.cameraScore !== undefined).length;
  if (!c.dimensions.picture.n || !c.dimensions.colour.n || !c.dimensions.structure.n ||
      (reference && !c.dimensions.transitions.n) ||
      c.shots.some(s => !s.scores || s.scores.picture === undefined || s.scores.colour === undefined) ||
      cameraDelta !== 0) {
    findings.missing.push('缺少画面、运镜或切点对比证据，请重新测量后质检。');
  }
  const misaligned = paired !== reference || paired !== other || !!offset;
  if (misaligned) findings.failures.push(offset
    ? '切点整体偏移 ' + Math.abs(offset).toFixed(2) + ' 秒，请按参考片校准时间轴。'
    : '切点未对齐，参考片 ' + reference + ' 处，成片 ' + other + ' 处，匹配 ' + paired + ' 处。');
  const still = new Set(c.stillShots?.shots.map(s => s.shot));
  if (still.size) findings.failures.push('参考镜头持续运动，成片出现长时间静止，请补足动作。');
  const unpaired = c.shots.some(s => s.paired === 'share');
  report.shots = c.shots.map((s, i) => inspectShot(s, {
    editAligned: noEvents && !!verified[i] && reference === other &&
      s.paired === 'cuts' && !!s.other && Math.max(Math.abs(s.reference.from - s.other.from),
        Math.abs(s.reference.to - s.other.to)) <= .25,
    still: still.has(s.shot),
    cutIssue: misaligned && (s.paired === 'share' || !unpaired || !!offset),
    eventMismatch,
    cameraMismatch: s.cameraScore === undefined ? cameraDelta > 0 : cameraDelta < 0,
  }, plan, report, fps));
  const blocked = report.shots.filter(s => s.status === 'needs_iteration').length;
  if (blocked) findings.failures.push(`${blocked} 个镜头未达到最低要求，请按逐镜提示修改。`);
  else if (report.issues.length) findings.review.push('部分镜头未达到自动通过线，请结合改编目标复核。');
}
