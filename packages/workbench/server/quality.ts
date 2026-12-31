import { createHash } from 'node:crypto';
import { createReadStream, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { complete, inspectComparison, type FidelityComparison } from './fidelity.ts';
import { inspectVisual, measureVisual, portraitSpan } from './visual-review.ts';
import type { VisionReader } from './vision.ts';
import { QUALITY_POLICY_VERSION, type JobRecord, type PortraitRisk, type QualityReport } from '../shared/types.ts';
import { parseLastJsonObject, stripApiSecrets } from './child-output.ts';
import type { ChildRunner, ChildRunResult } from './pipeline.ts';
import { effectiveSourceClipRel } from './source-edit.ts';

const OUTPUT = 'project/out/final.mp4';
export const CUT_ANALYSIS_PREFIX = 'cuts-v2:';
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
  vision: VisionReader | null;
  runner: ChildRunner;
  cliPath: string;
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  durationSec: number | null;
  templateFps?: number;
  hasAudio?: boolean;
  speechShare?: number;
  basis?: QualityReport['basis'];
  portraitFrames?: NonNullable<QualityReport['basis']>['portraitFrames'];
  render?: Verdict & { gate?: { problem?: string }; qualityStatus?: string };
  studio?: boolean;
  artifactRel?: string;
}

type Comparison = Verdict & FidelityComparison;

const score = (v: number) => Number.isFinite(v) && v >= 0 && v <= 1;

function inspectPortraitPeaks(risks: PortraitRisk[], comparison: FidelityComparison,
  report: QualityReport, review: string[]) {
  const seen = new Set<string>();
  const fps = report.basis?.portraitFrames?.fps;
  const spans = comparison.shots.map(s => ({
    reference: portraitSpan(s.reference, fps), other: s.other && portraitSpan(s.other, fps),
  }));
  for (const risk of [...risks].sort((a, b) => a.atSec - b.atSec)) {
    const { atSec, kind } = risk;
    if (!Number.isFinite(atSec) || atSec < 0 || !score(risk.score) || !risk.score ||
        (kind !== 'rim' && kind !== 'occlusion')) continue;
    const key = `${risk.layerId ?? ''}/${kind}/${atSec}`;
    if (seen.has(key)) continue;
    // Compositing peaks are on the trimmed input clock, unlike detected
    // face conflicts. A frame on a cut belongs to the following shot.
    const i = spans.findIndex(s => atSec >= s.reference.from - 1e-6 && atSec < s.reference.to - 1e-6);
    const span = spans[i], shot = report.shots?.[i];
    if (!shot || !span) continue;
    seen.add(key);
    const { reference, other } = span;
    const phase = Math.max(0, atSec - reference.from) / (reference.to - reference.from);
    // A CFR compositor peak already names the rendered frame. A detected
    // cut drift must not retime it. Preserve projection for older reports.
    const outputAtSec = !fps && other && other.to > other.from ? other.from + phase * (other.to - other.from) : atSec;
    const { startSec, endSec } = risk;
    const interval = startSec !== undefined && endSec !== undefined && startSec >= 0 &&
      startSec <= atSec && endSec >= atSec && endSec < spans.at(-1)!.reference.to && endSec > startSec
      ? ` · 原片 ${startSec.toFixed(2)}–${endSec.toFixed(2)} 秒` : '';
    const reason = kind === 'rim' ? '发际线附近可能有残留边缘' : '快速遮挡，建议核对前后层次';
    report.issues.push({
      shot: shot.shot,
      fromSec: reference.from,
      toSec: reference.to,
      atSec,
      outputAtSec,
      provenance: kind,
      ...(risk.layerId ? { layerId: risk.layerId } : {}),
      ...(risk.layerLabel ? { layerLabel: risk.layerLabel } : {}),
      reason: reason + interval,
    });
    if (shot.status === 'accepted') Object.assign(shot, { status: 'needs_review', atSec, outputAtSec });
  }
  if (seen.size) review.push(`合成时标记了 ${seen.size} 处轮廓或遮挡风险，请逐帧复核。`);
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

export async function assessQuality(input: Input): Promise<{ quality: QualityReport; lookStdout: string }> {
  const { job, signal, durationSec, render } = input;
  const { workDir, plan } = job;
  const outputRel = input.artifactRel || OUTPUT;
  const file = join(workDir, outputRel);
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
  const previous = input.basis?.portraitFrames;
  const coverage = input.portraitFrames ? { ...input.portraitFrames, artifactHash: before }
    : before && previous?.artifactHash === before ? previous : undefined;
  if (plan?.portraitEdit && (!coverage || coverage.adapted < coverage.total)) {
    review.push(coverage ? `人物轮廓匹配 ${coverage.adapted}/${coverage.total} 帧，其余帧保留原画面，请核对身份和遮挡。`
      : '缺少换人轮廓覆盖记录，请核对身份和遮挡。');
  }
  const basis = {
    ...(coverage && { portraitFrames: coverage }),
    shotCount: input.basis?.shotCount ?? plan?.shotCount ?? 0,
    referenceDurationSec: input.basis?.referenceDurationSec ?? plan?.referenceDurationSec ?? 0,
    spoken: input.basis?.spoken ?? (input.speechShare !== undefined || !!plan?.beats.some(b => b.newText.trim())),
    strict: !!input.basis?.strict || existsSync(join(workDir, 'project/replication.json')) || render?.qualityStatus !== undefined,
  };
  const quality: QualityReport = { policyVersion: QUALITY_POLICY_VERSION, status: 'needs_review', checkedAt: new Date().toISOString(), reasons: [], issues: [], basis };

  const marker = join(workDir, 'ref/.describe-key');
  const sourceClipRel = effectiveSourceClipRel(job);
  const remeasure = existsSync(marker) ? !readFileSync(marker, 'utf8').startsWith(CUT_ANALYSIS_PREFIX)
    : existsSync(join(workDir, sourceClipRel));
  const comparison = await run<Comparison>('compare', remeasure ? sourceClipRel : 'ref/measure.json', outputRel);
  const compared = comparison.ok && comparison.body && complete(comparison.body, basis.shotCount) ? comparison.body : null;
  if (compared) {
    const visual = await measureVisual(job, compared, input.vision, signal, {
      ocrCmd: env.POPOST_OCR_CMD?.trim() || undefined,
      ffmpegBin: env.POPOST_FFMPEG?.trim() || 'ffmpeg',
      runner: input.runner,
      env,
      artifactRel: outputRel,
    });
    inspectComparison(compared, quality, { failures, review, missing }, plan, input.templateFps, visual.verified);
    inspectVisual(job, quality, { failures, review, missing }, visual);
    if (coverage?.risks?.length) inspectPortraitPeaks(coverage.risks, compared, quality, review);
  }
  else missing.push(remeasure ? '旧版分镜与当前测量未能对齐，请重新拆解参考片后再验收。'
    : '未取得完整的逐镜对比结果，请检查参考片测量文件后重新验收。');

  const crossWindow = coverage?.crossWindowIdentity;
  if (crossWindow?.status === 'needs_review' && crossWindow.flaggedUnitIds.length > 0) {
    const spans = compared?.shots ?? [];
    for (const seg of crossWindow.segments) {
      if (seg.status !== 'needs_review') continue;
      const overlappingIndices = spans
        .map((s, i) => (seg.fromSec < s.reference.to - 1e-6 && seg.toSec > s.reference.from + 1e-6 ? i : -1))
        .filter((i) => i >= 0);
      const firstIdx = overlappingIndices[0] ?? -1;
      const firstShot = firstIdx >= 0 ? quality.shots?.[firstIdx] : undefined;
      const metrics = [
        seg.sfaceScore !== undefined ? `SFace ${seg.sfaceScore.toFixed(2)}` : '',
        seg.clipScore !== undefined ? `CLIP ${seg.clipScore.toFixed(2)}` : '',
      ].filter(Boolean).join(' / ');
      quality.issues.push({
        shot: firstShot?.shot ?? Math.max(1, firstIdx + 1),
        fromSec: seg.fromSec,
        toSec: seg.toSec,
        atSec: seg.fromSec,
        outputAtSec: seg.fromSec,
        provenance: 'face',
        suggestedRedoUnitId: seg.redoUnitId,
        reason: `跨镜身份或外观一致性异常${metrics ? `（${metrics}）` : ''}，建议重跑分段：${seg.redoUnitId}`,
      });
      for (const idx of overlappingIndices) {
        const shotRow = quality.shots?.[idx];
        if (shotRow && shotRow.status === 'accepted') {
          Object.assign(shotRow, { status: 'needs_review' });
        }
      }
    }
    review.push(`跨镜身份/外观一致性异常，建议重跑分段：${crossWindow.flaggedUnitIds.join('、')}。`);
  }

  // Always keep the overview. Ask the CLI for extra samples only when the overview missed a required unit.
  const look = await run<Verdict & { pictures?: unknown[] }>('look', outputRel, '--out', 'review/shots');
  let last: Verdict | null = look.ok ? look.body : null;
  if (!last) missing.push('复检图生成失败 (look exit ' + (look.code ?? 'unknown') + ')，请重新验收。');
  if (last?.review?.unseen?.length) {
    const more = await run<Verdict>('look', outputRel, '--unseen', '--out', 'review/unseen');
    last = more.ok ? more.body : null;
  }
  const worst = last?.review?.worstUnseen;
  if (compared && Array.isArray(worst) && worst.length) {
    const seconds = new Set(worst.map(w => {
      const s = compared.shots[w?.shot - 1];
      return s?.change?.other?.from ?? s?.at?.other;
    }).filter(t => typeof t === 'number' && Number.isFinite(t) && t >= 0));
    if (seconds.size) {
      const more = await run<Verdict>('look', outputRel, '--at', [...seconds].join(','), '--out', 'review/differences');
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
        'readback', 'project', outputRel, ...(hasAsr ? [] : ['--no-speech']));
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
        const speech = await run<{ errors?: number; lines?: number }>('speech-check', 'project', '--final', outputRel);
        if (speech.body?.errors) failures.push('成片口播与脚本不符，请检查缺词或重复。');
        else if (!speech.ok || !speech.body?.lines) missing.push('未取得成片语音核对结果。');
      }
    }
    if (input.hasAudio && !hasAsr) review.push('未配置本地 ASR，请试听成片并核对口播。');
  }

  if (basis.strict) {
    const strict = await run<{ requirementsMet?: boolean; qualityStatus?: string; artifact?: { fingerprint: string } }>(
      'replication', 'check', 'project', '--reference', sourceClipRel, '--artifact', outputRel);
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
      quality: { policyVersion: QUALITY_POLICY_VERSION, status: 'needs_review', checkedAt: quality.checkedAt,
        basis, issues: [], reasons: ['成片已变更或无法读取，请重新验收。'] },
      lookStdout: '',
    };
  }
  quality.artifactHash = after;
  quality.status = failures.length ? 'needs_iteration' : missing.length || review.length ? 'needs_review' : 'accepted';
  quality.reasons = [...failures, ...missing, ...review];
  if (!failures.length && !missing.length && review.length) quality.canApprove = true;
  return { quality, lookStdout: look.stdout };
}
