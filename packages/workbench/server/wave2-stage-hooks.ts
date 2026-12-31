import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, lstatSync, readFileSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs';
import { extname, isAbsolute, join, relative, resolve } from 'node:path';
import type { ReplicationRecipe } from '../shared/recipe.ts';
import type { JobPlan, JobRecord, JobResult } from '../shared/types.ts';
import {
  mixNarrationWithBgm,
  mixVideoAudioWithBgm,
  probeMediaSummary,
  resolveEffectiveAudioMix,
  optionalMediaRunner,
  separateSourceAudio,
} from './audio-separation.ts';
import { parseLastJsonObject } from './child-output.ts';
import type { ResolvedToolPaths } from './config.ts';
import { appendEndCardCtaTail, loadTextCuesAsEraseBoxes, runHardCaptionErase } from './hard-caption-erase.ts';
import type { ChildRunOptions, ChildRunner } from './pipeline.ts';
import { artifactHash } from './quality.ts';
import { CTA_IMAGE_ROLES } from './replacement-slots.ts';

const ALLOWED_CTA_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp']);

export function readSpeechSegments(workDir: string): Array<{ start: number; end: number }> {
  const path = join(workDir, 'ref/transcript.json');
  if (!existsSync(path)) return [];
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    // skills/popost Transcript stores { language, words: [{ start, end }], fps } using frame indices.
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const obj = parsed as { fps?: unknown; words?: unknown[]; segments?: unknown[] };
      if (Array.isArray(obj.words) && obj.words.length > 0) {
        const fps = typeof obj.fps === 'number' && Number.isFinite(obj.fps) && obj.fps > 0 ? obj.fps : 25;
        const out: Array<{ start: number; end: number }> = [];
        for (const w of obj.words) {
          if (!w || typeof w !== 'object') continue;
          const word = w as { start?: number; end?: number };
          if (
            typeof word.start === 'number' &&
            typeof word.end === 'number' &&
            Number.isFinite(word.start) &&
            Number.isFinite(word.end) &&
            word.end > word.start
          ) {
            out.push({ start: word.start / fps, end: word.end / fps });
          }
        }
        if (out.length > 0) return out;
      }
    }
    const raw = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray((parsed as { segments?: unknown[] }).segments)
        ? (parsed as { segments: unknown[] }).segments
        : [];
    const out: Array<{ start: number; end: number }> = [];
    for (const seg of raw) {
      if (!seg || typeof seg !== 'object') continue;
      const s = seg as { start?: number; end?: number; from?: number; to?: number };
      const start = typeof s.start === 'number' ? s.start : typeof s.from === 'number' ? s.from : NaN;
      const end = typeof s.end === 'number' ? s.end : typeof s.to === 'number' ? s.to : NaN;
      if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
        out.push({ start, end });
      }
    }
    return out;
  } catch {
    return [];
  }
}

export async function detectShotSpeakingOnCamera(params: {
  clipAbs: string;
  workDir: string;
  shotRanges: ReadonlyArray<{ fromSec: number; toSec: number }>;
  tools: ResolvedToolPaths;
  runner: ChildRunner;
  options: ChildRunOptions;
}): Promise<Record<number, boolean>> {
  const { clipAbs, workDir, shotRanges, tools, runner, options } = params;
  if (!tools.vision?.python || shotRanges.length === 0 || !existsSync(clipAbs)) return {};
  const speech = readSpeechSegments(workDir);
  if (speech.length === 0) return {};
  const scriptPath = join(tools.repoRoot, 'packages/workbench/tools/speaking_check.py');
  if (!existsSync(scriptPath)) return {};
  const res = await optionalMediaRunner(runner)(
    tools.vision.python,
    ['-I', scriptPath, JSON.stringify({ clip: clipAbs, shots: shotRanges, speech })],
    options,
  );
  const parsed = parseLastJsonObject<{
    ok?: boolean;
    shots?: Array<{ shotIndex: number; speakingOnCamera: boolean }>;
  }>(res.stdout);
  if (res.code !== 0 || !parsed?.ok || !Array.isArray(parsed.shots)) return {};
  const out: Record<number, boolean> = {};
  for (const row of parsed.shots) {
    if (typeof row?.shotIndex === 'number' && typeof row.speakingOnCamera === 'boolean') {
      out[row.shotIndex] = row.speakingOnCamera;
    }
  }
  return out;
}

function removeCleanClipArtifacts(workDir: string): void {
  for (const rel of [
    'inputs/ref-clip-clean.mp4',
    'inputs/ref-clip-clean.mp4.model.mp4',
    'inputs/ref-clip-clean.raw.mp4',
    'inputs/ref-clip-clean.key',
  ]) {
    rmSync(join(workDir, rel), { force: true });
  }
}

export async function prepareWave2AnalyzeAssets(params: {
  job: JobRecord;
  recipe: ReplicationRecipe | null | undefined;
  clipAbs: string;
  tools: ResolvedToolPaths;
  runner: ChildRunner;
  options: ChildRunOptions;
  onLog?: (level: 'info' | 'warn', stage: 'describe' | 'plan', message: string) => void;
}): Promise<{
  updatedRecipe?: ReplicationRecipe;
  captionEraseApplied?: JobResult['captionEraseApplied'];
  cleanClipPath?: string;
}> {
  const { job, recipe, clipAbs, tools, options, onLog } = params;
  const runner = optionalMediaRunner(params.runner);
  if (!recipe) return {};
  const out: Awaited<ReturnType<typeof prepareWave2AnalyzeAssets>> = {};
  let nextRecipe: ReplicationRecipe | undefined;

  if (recipe.captionErase.enabled) {
    let boxes = recipe.captionErase.boxes;
    if (boxes.length === 0) {
      const detected = loadTextCuesAsEraseBoxes(job.workDir);
      if (detected.length > 0) {
        nextRecipe = structuredClone(nextRecipe ?? recipe);
        nextRecipe.captionErase.boxes = detected;
        boxes = detected;
        onLog?.(
          'info',
          'describe',
          `已从 ref/text.json 导入 ${detected.length} 条文字框（默认保留画面内广告/包装字，擦除字幕/角标）。`,
        );
      }
    }
    if (boxes.some((b) => b.erase)) {
      const erased = await runHardCaptionErase({
        inputClipAbs: clipAbs,
        workDir: job.workDir,
        boxes,
        tools,
        runner,
        options,
      });
      out.captionEraseApplied = erased.report;
      if (erased.ok && erased.outputPath) {
        out.cleanClipPath = erased.outputPath;
        onLog?.(
          'info',
          'plan',
          `硬字幕擦除完成（${erased.report.engine}，关键帧 ${erased.report.keyframesUsed} 次，耗时 ${erased.report.elapsedSec}s）。`,
        );
      } else {
        removeCleanClipArtifacts(job.workDir);
      }
      if (erased.report.fallbackReason) {
        onLog?.('warn', 'plan', erased.report.fallbackReason);
      }
    } else {
      removeCleanClipArtifacts(job.workDir);
    }
  } else {
    removeCleanClipArtifacts(job.workDir);
  }

  // Separate once at delivery, after any changes to the input, engine or BGM.
  if (nextRecipe) out.updatedRecipe = nextRecipe;
  return out;
}

// Keep post-processing off the public path. Only publish a result built from the
// exact render reviewed by the CLI, and never overwrite a concurrent edit.
export async function processReviewedDelivery<T>(
  file: string, reviewedHash: string | undefined, signal: AbortSignal,
  processCopy: (path: string) => Promise<T>,
) {
  const staged = file + '.' + randomUUID() + '.mp4';
  const changed = () => new Error('交付处理期间主片已更改，请重新生成。');
  try {
    copyFileSync(file, staged);
    if (!reviewedHash || await artifactHash(staged, signal) !== reviewedHash) throw changed();
    const result = await processCopy(staged);
    const digest = await artifactHash(staged, signal);
    const stamp = () => {
      const st = statSync(file);
      return [st.size, st.mtimeMs, st.ctimeMs].join('/');
    };
    const before = stamp();
    if (!digest || await artifactHash(file, signal) !== reviewedHash || before !== stamp()) throw changed();
    signal.throwIfAborted();
    if (digest !== reviewedHash) renameSync(staged, file);
    return { result, digest, fileStamp: stamp() };
  } finally {
    rmSync(staged, { force: true });
  }
}

export async function mixWave2AudioPostRender(params: {
  job: JobRecord;
  recipe: ReplicationRecipe | null | undefined;
  finalAbs: string;
  voiceAbs: string | null;
  preserveVideoAudio?: boolean;
  tools: ResolvedToolPaths;
  runner: ChildRunner;
  options: ChildRunOptions;
  onLog?: (level: 'info' | 'warn', stage: 'render', message: string) => void;
}): Promise<JobResult['audioMixReport'] | undefined> {
  const { job, recipe, finalAbs, voiceAbs, preserveVideoAudio = false, tools, options, onLog } = params;
  const runner = optionalMediaRunner(params.runner);
  if (!recipe || recipe.audioMix.mode === 'keep_original') return undefined;
  const audioPlan = resolveEffectiveAudioMix(recipe, job, tools);
  if (!audioPlan.enabled) {
    return audioPlan.fallbackReason
      ? { engine: 'off', bgmGainDb: audioPlan.bgmGainDb, duckApplied: false, fallbackReason: audioPlan.fallbackReason }
      : undefined;
  }
  const canKeepVideoAudio = preserveVideoAudio;
  if (!canKeepVideoAudio && (!voiceAbs || !existsSync(voiceAbs))) {
    return { engine: 'off', bgmGainDb: audioPlan.bgmGainDb, duckApplied: false, fallbackReason: '未产出独立配音音轨，保留渲染原音。' };
  }
  const sep = await separateSourceAudio({ inputClipAbs: join(job.workDir, 'inputs/ref-clip.mp4'),
    workDir: job.workDir, plan: audioPlan, tools, runner, options });
  const { bgmPath, engine, fallbackReason } = sep;
  if (!sep.ok || !bgmPath) {
    return { engine: 'off', bgmGainDb: audioPlan.bgmGainDb, duckApplied: false, fallbackReason };
  }
  const mixed = canKeepVideoAudio
    ? await mixVideoAudioWithBgm({
        videoAbs: finalAbs,
        bgmAbs: bgmPath,
        outAbs: finalAbs,
        bgmGainDb: audioPlan.bgmGainDb,
        ffmpegBin: tools.ffmpegBin,
        runner,
        options,
      }).then((res) =>
        !res.ok && voiceAbs && existsSync(voiceAbs)
          ? mixNarrationWithBgm({
              videoAbs: finalAbs,
              voiceAbs,
              bgmAbs: bgmPath,
              outAbs: finalAbs,
              bgmGainDb: audioPlan.bgmGainDb,
              ffmpegBin: tools.ffmpegBin,
              runner,
              options,
            })
          : res,
      )
    : await mixNarrationWithBgm({
        videoAbs: finalAbs,
        voiceAbs: voiceAbs!,
        bgmAbs: bgmPath,
        outAbs: finalAbs,
        bgmGainDb: audioPlan.bgmGainDb,
        ffmpegBin: tools.ffmpegBin,
        runner,
        options,
      });
  if (mixed.ok) {
    onLog?.('info', 'render', `已完成无损双轨混音（${engine}，BGM ${audioPlan.bgmGainDb}dB，自动闪避）。`);
  } else {
    onLog?.('warn', 'render', '双轨混音失败，已保留渲染原音轨。');
  }
  return {
    engine: mixed.ok ? engine : 'off',
    bgmGainDb: audioPlan.bgmGainDb,
    duckApplied: mixed.duckApplied,
    fallbackReason: mixed.ok ? fallbackReason : '双轨混音失败，已保留渲染原音轨。',
  };
}

function resolveCtaImageInside(workDir: string, relPath: string): string | undefined {
  if (!relPath || isAbsolute(relPath)) return undefined;
  if (!ALLOWED_CTA_IMAGE_EXTS.has(extname(relPath).toLowerCase())) return undefined;
  const root = resolve(workDir);
  const abs = resolve(root, relPath);
  const rel = relative(root, abs);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return undefined;
  try {
    const st = lstatSync(abs);
    if (st.isSymbolicLink() || !st.isFile()) return undefined;
    const realRoot = realpathSync(root);
    const realAbs = realpathSync(abs);
    const realRel = relative(realRoot, realAbs);
    if (!realRel || realRel.startsWith('..') || isAbsolute(realRel)) return undefined;
    return realAbs;
  } catch {
    return undefined;
  }
}

export async function appendWave2CtaPostQc(params: {
  preserveMain?: boolean;
  job: JobRecord;
  plan: JobPlan;
  recipe: ReplicationRecipe | null | undefined;
  finalAbs: string;
  tools: ResolvedToolPaths;
  runner: ChildRunner;
  options: ChildRunOptions;
  onLog?: (level: 'info' | 'warn', stage: 'render', message: string) => void;
}): Promise<{ ctaTailSec: number; mainArtifactHash?: string; finalDurationSec?: number }> {
  const { job, plan, recipe, finalAbs, tools, options, onLog } = params;
  const runner = optionalMediaRunner(params.runner);
  const cta = recipe?.captionErase.endCardCta;
  const mainBackup = join(job.workDir, 'project/out/main.mp4');
  if (!cta?.enabled || !existsSync(finalAbs) || statSync(finalAbs).size === 0) {
    if (!params.preserveMain) rmSync(mainBackup, { force: true });
    return { ctaTailSec: 0 };
  }
  const scriptPath = join(tools.repoRoot, 'packages/workbench/tools/render_cta_card.py');
  const pythonBin = tools.vision?.python;
  if (!pythonBin || !existsSync(scriptPath)) {
    if (!params.preserveMain) rmSync(mainBackup, { force: true });
    onLog?.('warn', 'render', '本地视觉环境或 CTA 渲染脚本不可用，已保留质检通过的主片。');
    return { ctaTailSec: 0 };
  }
  if (!params.preserveMain) copyFileSync(finalAbs, mainBackup);
  const mainArtifactHash = await artifactHash(mainBackup, options.signal);
  const imgAsset = cta.imageAssetId
    ? (job.assets ?? []).find((a) => a.id === cta.imageAssetId && CTA_IMAGE_ROLES.has(a.role))
    : undefined;
  const imageAbs = imgAsset ? resolveCtaImageInside(job.workDir, imgAsset.relPath) : undefined;
  const res = await appendEndCardCtaTail({
    mainMp4Abs: params.preserveMain ? finalAbs : mainBackup,
    finalMp4Abs: finalAbs,
    workDir: job.workDir,
    width: plan.canvasWidth ?? 1280,
    height: plan.canvasHeight ?? 720,
    fps: plan.editTrack?.fps ?? 25,
    cta,
    imageAbs,
    tools,
    runner,
    options,
  });
  if (res.ok) {
    let finalDurationSec: number | undefined;
    const probe = await probeMediaSummary(finalAbs, tools.ffmpegBin, runner, options);
    if (probe.ok && probe.durationSec !== null) {
      finalDurationSec = Number(probe.durationSec.toFixed(2));
    }
    onLog?.('info', 'render', `已在主片质检后拼接 ${res.ctaTailSec}s 品牌尾帧 CTA。`);
    return {
      ctaTailSec: res.ctaTailSec,
      ...(mainArtifactHash ? { mainArtifactHash } : {}),
      ...(finalDurationSec !== undefined ? { finalDurationSec } : {}),
    };
  }
  if (!params.preserveMain) rmSync(mainBackup, { force: true });
  onLog?.('warn', 'render', '尾帧 CTA 渲染/拼接失败，已保留质检通过的主片。');
  return { ctaTailSec: 0 };
}
