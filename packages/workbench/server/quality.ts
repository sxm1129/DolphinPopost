import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { join } from 'node:path';
import type { JobRecord, QualityReport } from '../shared/types.ts';
import { parseLastJsonObject, stripApiSecrets } from './child-output.ts';
import type { ChildRunner, ChildRunResult } from './pipeline.ts';

const OUTPUT = 'project/out/final.mp4';
const DIMENSIONS = ['structure', 'transitions', 'camera', 'motion', 'rhythm', 'colour', 'picture'] as const;
const MIN_SPEECH_SHARE = 0.7;

interface Verdict {
  deliverable?: boolean;
  draft?: boolean;
  review?: {
    unseen?: unknown[];
    worstUnseen?: { shot: number }[];
    compared?: boolean;
    unplaced?: string[];
    lengthFailed?: boolean;
  };
  problems?: { level?: string; message?: string }[];
}

interface Input {
  job: JobRecord;
  runner: ChildRunner;
  cliPath: string;
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  durationSec: number | null;
  hasAudio?: boolean;
  speechShare?: number;
  basis?: QualityReport['basis'];
  render?: Verdict & { gate?: { problem?: string }; qualityStatus?: string };
  studio?: boolean;
}

interface Comparison extends Verdict {
  composite: number;
  dimensions: Record<string, { score: number; n: number; detail?: { paired: number; reference: number; other: number; offset?: number } }>;
  shots: {
    shot: number;
    score: number;
    paired: 'cuts' | 'share';
    reference: { from: number; to: number };
    at: { other: number };
    change?: { other: { from: number; to: number } };
  }[];
  stillShots?: { shots: { shot: number }[] };
}

const count = (v: number) => Number.isSafeInteger(v) && v >= 0;
const score = (v: number) => Number.isFinite(v) && v >= 0 && v <= 1;

/** A truncated compare or a result for only a subset of the plan cannot establish a pass. */
function complete(c: Comparison, expected: number): boolean {
  const cuts = c.dimensions?.structure?.detail;
  return !!cuts && count(cuts.reference) && count(cuts.other) && count(cuts.paired) &&
    cuts.paired <= Math.min(cuts.reference, cuts.other) && Number.isFinite(cuts.offset ?? 0) &&
    score(c.composite) && DIMENSIONS.every(key => {
      const part = c.dimensions[key];
      return part && score(part.score) && count(part.n);
    }) && Array.isArray(c.shots) && c.shots.length === expected && expected > 0 &&
    c.shots.every((s, i) => s?.shot === i + 1 && score(s.score) &&
      (s.paired === 'cuts' || s.paired === 'share') && Number.isFinite(s.reference?.from) &&
      Number.isFinite(s.reference.to) && s.reference.from >= 0 && s.reference.to > s.reference.from) &&
    (!c.stillShots || Array.isArray(c.stillShots.shots) && c.stillShots.shots.every(s => count(s?.shot) && s.shot > 0 && s.shot <= expected));
}

export async function artifactHash(file: string, signal?: AbortSignal): Promise<string | undefined> {
  try {
    const digest = createHash('sha256');
    const stream = createReadStream(file, { signal });
    for await (const chunk of stream) digest.update(chunk);
    return stream.bytesRead ? digest.digest('hex') : undefined;
  } catch {
    signal?.throwIfAborted();
    return undefined;
  }
}

interface Findings {
  failures: string[];
  review: string[];
}

function inspectComparison(c: Comparison, quality: QualityReport, { failures, review }: Findings) {
  const { paired, reference, other, offset } = c.dimensions.structure!.detail!;
  quality.composite = c.composite;
  quality.cuts = { matched: paired, reference, actual: other };
  quality.dimensions = {};
  for (const key of DIMENSIONS) {
    const part = c.dimensions[key]!;
    if (part.n) quality.dimensions[key] = part.score;
  }

  // The CLI can match boundaries after shifting the whole video. Such a shift exceeds its two-frame tolerance.
  const misaligned = paired !== reference || paired !== other || !!offset;
  if (misaligned) failures.push(offset
    ? '切点整体偏移 ' + Math.abs(offset).toFixed(2) + ' 秒，请按参考片校准时间轴。'
    : '切点未对齐，参考片 ' + reference + ' 处，成片 ' + other + ' 处，匹配 ' + paired + ' 处。');

  const still = new Set(c.stillShots?.shots.map(s => s.shot));
  if (still.size) failures.push('参考镜头持续运动，成片出现长时间静止，请补足动作。');
  const unpaired = c.shots.some(s => s.paired === 'share');
  for (const s of c.shots) {
    const reason = still.has(s.shot) ? '画面静止，检查动作是否持续'
      : misaligned && (s.paired === 'share' || !unpaired || offset) ? '对照参考片核准切镜时刻'
      : s.score < 0.4 ? '画面差异较大，核对构图和动作' : undefined;
    if (reason) quality.issues.push({ shot: s.shot, fromSec: s.reference.from, toSec: s.reference.to, reason, score: s.score });
  }
  // Similarity guides human inspection only. A changed subject or palette can legitimately score low.
  if (c.composite < 0.6 || c.shots.some(s => s.score < 0.4)) review.push('相似度偏低，请对照参考片确认画面差异是否符合改编意图。');
}

export async function assessQuality(input: Input): Promise<{ quality: QualityReport; lookStdout: string }> {
  const { job, signal, durationSec, render } = input;
  const { workDir, plan } = job;
  const file = join(workDir, OUTPUT);
  signal.throwIfAborted();
  const before = await artifactHash(file, signal);
  const env: NodeJS.ProcessEnv = { ...stripApiSecrets(input.env, { includePopostHome: true }), POPOST_HOME: join(workDir, '.popost-home') };
  const run = async <T extends object>(...args: string[]) => {
    signal.throwIfAborted();
    let result: ChildRunResult;
    try {
      result = await input.runner(process.execPath, [input.cliPath, 'video', ...args], { cwd: workDir, env, signal });
    } catch {
      signal.throwIfAborted();
      return { body: null, ok: false, code: null, stdout: '' };
    }
    signal.throwIfAborted();
    const body = parseLastJsonObject<T & { ok?: boolean }>(result.stdout);
    return { body, ok: result.code === 0 && body?.ok === true, code: result.code, stdout: result.stdout };
  };
  const failures: string[] = [], missing: string[] = [], review: string[] = [];
  const basis = {
    shotCount: input.basis?.shotCount ?? plan?.shotCount ?? 0,
    referenceDurationSec: input.basis?.referenceDurationSec ?? plan?.referenceDurationSec ?? 0,
    spoken: input.basis?.spoken ?? (input.speechShare !== undefined || !!plan?.beats.some(b => b.newText.trim())),
    strict: !!input.basis?.strict || existsSync(join(workDir, 'project/replication.json')) || render?.qualityStatus !== undefined,
  };
  const quality: QualityReport = { status: 'needs_review', checkedAt: new Date().toISOString(), reasons: [], issues: [], basis };

  const comparison = await run<Comparison>('compare', 'ref/measure.json', OUTPUT);
  const compared = comparison.ok && comparison.body && complete(comparison.body, basis.shotCount) ? comparison.body : null;
  if (compared) inspectComparison(compared, quality, { failures, review });
  else missing.push('未取得完整的逐镜对比结果，请检查参考片测量文件后重新验收。');

  // Always keep the overview. Ask the CLI for extra samples only when the overview missed a required unit.
  const look = await run<Verdict & { pictures?: unknown[] }>('look', OUTPUT, '--out', 'review/shots');
  let last: Verdict | null = look.ok ? look.body : null;
  if (!last) missing.push('复检图生成失败 (look exit ' + (look.code ?? 'unknown') + ')，请重新验收。');
  if (last?.review?.unseen?.length) {
    const more = await run<Verdict>('look', OUTPUT, '--unseen', '--out', 'review/unseen');
    last = more.ok ? more.body : null;
  }
  const worst = last?.review?.worstUnseen;
  if (compared && Array.isArray(worst) && worst.length) {
    const seconds = new Set(worst.map(w => {
      const s = compared.shots[w?.shot - 1];
      return s?.change?.other?.from ?? s?.at?.other;
    }).filter(t => typeof t === 'number' && Number.isFinite(t) && t >= 0));
    if (seconds.size) {
      const more = await run<Verdict>('look', OUTPUT, '--at', [...seconds].join(','), '--out', 'review/differences');
      last = more.ok ? more.body : null;
    }
  }
  if ([render, compared, look.body, last].some(v => v?.draft || v?.review?.lengthFailed || v?.review?.unplaced?.length) ||
      render?.gate?.problem || (Array.isArray(render?.problems) && render.problems.some(p => p?.level === 'error'))) {
    failures.push('渲染检查未通过，请检查草稿、人物位置、时长和渲染日志。');
  }
  const pictures = look.body?.pictures;
  if (input.studio && look.ok && Array.isArray(pictures) && pictures.length && last && last.deliverable === undefined && !last.review) {
    review.push('Studio 导出缺少渲染复检记录，请逐镜核对。');
  } else if (compared?.review?.compared !== true || last?.deliverable !== true || last.review?.compared !== true ||
    !Array.isArray(last.review.unseen) || last.review.unseen.length ||
    !Array.isArray(last.review.worstUnseen) || last.review.worstUnseen.length) {
    missing.push('逐镜复检尚未通过，请查看复检图并重新验收。');
  }

  const expected = compared?.shots.at(-1)?.reference.to ?? basis.referenceDurationSec;
  if (!expected || !Number.isFinite(expected) || expected < 0 || !durationSec || !Number.isFinite(durationSec) || durationSec < 0) {
    missing.push('未能核实成片与参考片时长。');
  } else if (Math.abs(durationSec / expected - 1) > 0.1 + 1e-9) {
    failures.push('成片时长与参考片相差超过 10%，请检查剪辑和配音时长。');
  }

  if (basis.spoken) {
    if (input.hasAudio === false) failures.push('成片缺少口播或旁白音轨。');
    else if (input.hasAudio !== true) missing.push('无法确认成片音轨，请重新验收。');
    if (input.speechShare !== undefined && input.speechShare < MIN_SPEECH_SHARE) failures.push('口播覆盖率低于 70%，请检查台词和音轨。');
    const hasAsr = input.hasAudio === true && !!env.POPOST_ASR_CMD?.trim();
    if (env.POPOST_OCR_CMD?.trim()) {
      const read = await run<Verdict & { errors?: number; texts?: number; legible?: number; heard?: number; soundtrack?: unknown }>(
        'readback', 'project', OUTPUT, ...(hasAsr ? [] : ['--no-speech']));
      if (read.body?.errors || read.body?.deliverable === false) failures.push('成片字幕或语音回读未通过，请检查可读性和配音。');
      else if (!read.ok || !read.body?.texts || read.body.legible === undefined || !score(read.body.legible)) missing.push('未取得有效字幕回读结果。');
      else {
        if (read.body.legible < 1) review.push('部分字幕识别率偏低，请检查字幕可读性。');
        const heard = read.body.heard;
        if (heard !== undefined && heard < MIN_SPEECH_SHARE) failures.push('成片语音回读覆盖率低于 70%，请检查配音。');
        else if (hasAsr && !read.body.soundtrack && (heard === undefined || !score(heard))) missing.push('未取得成片语音核对结果。');
      }
    } else {
      review.push('未配置本地 OCR，请人工核对字幕内容和可读性。');
      if (hasAsr) {
        const speech = await run<{ errors?: number; lines?: number }>('speech-check', 'project', '--final', OUTPUT);
        if (speech.body?.errors) failures.push('成片口播与脚本不符，请检查缺词或重复。');
        else if (!speech.ok || !speech.body?.lines) missing.push('未取得成片语音核对结果。');
      }
    }
    if (input.hasAudio && !hasAsr) review.push('未配置本地 ASR，请试听成片并核对口播。');
  }

  if (basis.strict) {
    const strict = await run<{ requirementsMet?: boolean; qualityStatus?: string; artifact?: { fingerprint: string } }>(
      'replication', 'check', 'project', '--reference', 'inputs/ref-clip.mp4', '--artifact', OUTPUT);
    const status = strict.body?.qualityStatus;
    if (status === 'needs_iteration' || status === 'failed') failures.push('严格复刻验收未通过，请修复后重新验收。');
    else if (!strict.ok || status !== 'accepted' || strict.body?.requirementsMet !== true || strict.body?.artifact?.fingerprint !== before) {
      missing.push('严格复刻验收缺少有效证据，请完成对当前成片的严格复核。');
    }
  }
  const after = await artifactHash(file, signal);
  signal.throwIfAborted();
  if (!before || before !== after) {
    return {
      quality: { status: 'needs_review', checkedAt: quality.checkedAt, issues: [], reasons: ['成片已变更或无法读取，请重新验收。'] },
      lookStdout: '',
    };
  }
  quality.artifactHash = after;
  quality.status = failures.length ? 'needs_iteration' : missing.length || review.length ? 'needs_review' : 'accepted';
  quality.reasons = [...failures, ...missing, ...review];
  if (!failures.length && !missing.length && review.length) quality.canApprove = true;
  return { quality, lookStdout: look.stdout };
}
