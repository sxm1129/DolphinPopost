import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ReplicationRecipe } from '../shared/recipe.ts';
import type { JobRecord, JobResult } from '../shared/types.ts';
import type { ResolvedToolPaths } from './config.ts';
import { parseLastJsonObject } from './child-output.ts';
import { resolveInsideRegularFile } from './dub-audio.ts';
import type { ChildRunOptions, ChildRunner } from './pipeline.ts';

export type ResolvedAudioEngine = NonNullable<JobResult['audioMixReport']>['engine'];

export interface AudioMixPlan {
  enabled: boolean;
  engine: ResolvedAudioEngine;
  bgmGainDb: number;
  customBgmPath?: string;
  fallbackReason?: string;
}

export interface AudioSeparationOutcome {
  ok: boolean;
  engine: ResolvedAudioEngine;
  bgmPath?: string;
  vocalsPath?: string;
  fallbackReason?: string;
}

/**
 * Resolves the effective audio separation / mix plan shared by UI diagnostics and pipeline.
 */
export function resolveEffectiveAudioMix(
  recipe: ReplicationRecipe | null | undefined,
  job: Pick<JobRecord, 'workDir' | 'assets' | 'voiceMode'>,
  tools: Pick<ResolvedToolPaths, 'audioPython' | 'audioSepCmd'>,
): AudioMixPlan {
  if (!recipe || recipe.audioMix.mode === 'keep_original') {
    return { enabled: false, engine: 'off', bgmGainDb: recipe?.audioMix.bgmGainDb ?? -12 };
  }
  const bgmGainDb = Math.max(-24, Math.min(6, Number.isFinite(recipe.audioMix.bgmGainDb) ? recipe.audioMix.bgmGainDb : -12));
  if (recipe.audioMix.mode === 'full_narration_replace' && !recipe.audioMix.customBgmAssetId) {
    return { enabled: false, engine: 'off', bgmGainDb };
  }
  if (recipe.audioMix.mode === 'custom_bgm' || recipe.audioMix.mode === 'full_narration_replace') {
    if (recipe.audioMix.customBgmAssetId) {
      const asset = (job.assets ?? []).find((a) => a.id === recipe.audioMix.customBgmAssetId && a.role === 'bgm_audio');
      if (asset) {
        const safe = resolveInsideRegularFile(job.workDir, asset.relPath);
        if (safe) {
          return { enabled: true, engine: 'custom_bgm', bgmGainDb, customBgmPath: safe.absPath };
        }
      }
      return {
        enabled: false,
        engine: 'off',
        bgmGainDb,
        fallbackReason: '未找到已上传的自定义 BGM 文件，已回退纯配音。',
      };
    } else if (recipe.audioMix.mode === 'custom_bgm') {
      return {
        enabled: false,
        engine: 'off',
        bgmGainDb,
        fallbackReason: '尚未上传自定义 BGM 文件，已回退纯配音。',
      };
    }
  }
  const preferred = recipe.audioMix.separationEngine;
  if (preferred === 'off') {
    return { enabled: false, engine: 'off', bgmGainDb };
  }
  if (preferred === 'ffmpeg_duck') {
    return {
      enabled: true,
      engine: 'ffmpeg_duck',
      bgmGainDb,
      fallbackReason: '已按配置使用 FFmpeg 侧链闪避模式保留原底音。',
    };
  }
  if (tools.audioPython) return { enabled: true, engine: 'local_demucs', bgmGainDb };
  if (tools.audioSepCmd) return { enabled: true, engine: 'custom_cmd', bgmGainDb };
  return {
    enabled: true,
    engine: 'ffmpeg_duck',
    bgmGainDb,
    fallbackReason: '未检测到本地音频分离环境（popost-audio venv / POPOST_AUDIO_SEP_CMD），已平滑降级为 FFmpeg 侧链闪避模式。',
  };
}

export const AUDIO_PROBE_TIMEOUT_MS = 30_000;
export const AUDIO_SEPARATION_TIMEOUT_MS = 300_000;
export const AUDIO_FFMPEG_TIMEOUT_MS = 120_000;

async function runWithBoundedTimeout(
  runner: ChildRunner,
  cmd: string,
  args: readonly string[],
  options: ChildRunOptions,
  timeoutMs: number,
): Promise<{ code: number; stdout: string; stderr: string; timedOut?: boolean }> {
  const callerSignal = options.signal;
  callerSignal?.throwIfAborted();
  const timeoutSignal = AbortSignal.timeout(Math.max(1000, timeoutMs));
  const combinedSignal = callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal;
  try {
    const result = await runner(cmd, args, { ...options, signal: combinedSignal });
    callerSignal?.throwIfAborted();
    return result;
  } catch (err) {
    if (callerSignal?.aborted) throw err;
    const timedOut = timeoutSignal.aborted || (err instanceof Error && err.name === 'TimeoutError');
    return {
      code: 1,
      stdout: '',
      stderr: timedOut ? `音频处理超时（>${Math.round(timeoutMs / 1000)}s）` : '本地媒体工具启动失败',
      ...(timedOut ? { timedOut: true } : {}),
    };
  }
}

// Optional local tools can disappear between discovery and spawn.
export function optionalMediaRunner(run: ChildRunner): ChildRunner {
  return async (cmd, args, options) => {
    options?.signal?.throwIfAborted();
    try {
      const result = await run(cmd, args, options);
      options?.signal?.throwIfAborted();
      return result;
    } catch {
      options?.signal?.throwIfAborted();
      return { code: 1, stdout: '', stderr: '本地媒体工具启动失败' };
    }
  };
}

function splitCommandString(cmd: string): string[] {
  const parts: string[] = [];
  const re = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(cmd)) !== null) {
    if (m[1] !== undefined) parts.push(m[1].replace(/\\(.)/g, '$1'));
    else if (m[2] !== undefined) parts.push(m[2]);
    else if (m[3] !== undefined) parts.push(m[3]);
  }
  return parts;
}

export async function probeMediaDetails(
  inputPath: string,
  ffmpegBin: string,
  runner: ChildRunner,
  options: ChildRunOptions,
): Promise<{
  ok: boolean;
  hasAudio: boolean;
  durationSec: number | null;
  fps: number | null;
  width: number | null;
  height: number | null;
}> {
  const res = await runWithBoundedTimeout(runner, ffmpegBin, ['-hide_banner', '-i', inputPath], options, AUDIO_PROBE_TIMEOUT_MS);
  const info = `${res.stderr}\n${res.stdout}`;
  if (!/Input #0/i.test(info)) {
    return { ok: false, hasAudio: false, durationSec: null, fps: null, width: null, height: null };
  }
  const hasAudio = /Stream #\d+:\d+[^\n]*Audio:/i.test(info);
  let durationSec: number | null = null;
  const durMatch = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/i.exec(info);
  if (durMatch) {
    const secs = Number(durMatch[1]) * 3600 + Number(durMatch[2]) * 60 + Number(durMatch[3]);
    if (Number.isFinite(secs) && secs > 0) durationSec = secs;
  }
  let fps: number | null = null;
  let width: number | null = null;
  let height: number | null = null;
  const videoLines = info.match(/Stream #\d+:\d+[^\n]*Video:[^\n]*/gi) ?? [];
  const videoLine = videoLines.find((line) => !/\(attached pic\)/i.test(line)) ?? videoLines[0] ?? '';
  const dimMatch = /\b(\d{2,5})x(\d{2,5})\b/.exec(videoLine);
  if (dimMatch) {
    const parsedW = Number(dimMatch[1]);
    const parsedH = Number(dimMatch[2]);
    if (Number.isFinite(parsedW) && parsedW > 0 && Number.isFinite(parsedH) && parsedH > 0) {
      width = parsedW;
      height = parsedH;
    }
  }
  const fpsMatch = /(\d+(?:\.\d+)?)\s*fps\b/i.exec(videoLine) ?? /(\d+(?:\.\d+)?)\s*tbr\b/i.exec(videoLine);
  if (fpsMatch) {
    const parsedFps = Number(fpsMatch[1]);
    if (Number.isFinite(parsedFps) && parsedFps > 0) fps = parsedFps;
  }
  return { ok: true, hasAudio, durationSec, fps, width, height };
}

export async function probeMediaSummary(
  inputPath: string,
  ffmpegBin: string,
  runner: ChildRunner,
  options: ChildRunOptions,
): Promise<{ ok: boolean; hasAudio: boolean; durationSec: number | null; fps: number | null }> {
  const { ok, hasAudio, durationSec, fps } = await probeMediaDetails(inputPath, ffmpegBin, runner, options);
  return { ok, hasAudio, durationSec, fps };
}

async function hasAudioStream(
  inputPath: string,
  ffmpegBin: string,
  runner: ChildRunner,
  options: ChildRunOptions,
): Promise<boolean> {
  const summary = await probeMediaSummary(inputPath, ffmpegBin, runner, options);
  return summary.ok && summary.hasAudio;
}

async function runFfmpegCenterAttenuation(
  inputPath: string,
  bgmOut: string,
  ffmpegBin: string,
  runner: ChildRunner,
  options: ChildRunOptions,
): Promise<boolean> {
  mkdirSync(dirname(bgmOut), { recursive: true });
  const tmpOut = `${bgmOut}.tmp-${randomUUID().slice(0, 8)}.wav`;
  try {
    // Stereo mid-cancel softly suppresses centered vocal while preserving stereo music bed.
    // Apply a light lowpass + bed floor gain so mono-like clips never drop to harsh artifacts.
    const res = await runWithBoundedTimeout(
      runner,
      ffmpegBin,
      [
        '-y',
        '-loglevel',
        'error',
        '-i',
        inputPath,
        '-vn',
        '-af',
        'stereotools=mlev=0.35:slev=1.15,loudnorm=I=-22:TP=-2:LRA=11',
        '-ar',
        '48000',
        '-ac',
        '2',
        '-c:a',
        'pcm_s16le',
        tmpOut,
      ],
      options,
      AUDIO_FFMPEG_TIMEOUT_MS,
    );
    if (res.code === 0 && existsSync(tmpOut) && statSync(tmpOut).size > 44) {
      renameSync(tmpOut, bgmOut);
      return true;
    }
    if (res.timedOut) {
      return false;
    }
    rmSync(tmpOut, { force: true });
    // Fallback for mono inputs where stereotools fails: extract clean attenuated bed.
    const monoRes = await runWithBoundedTimeout(
      runner,
      ffmpegBin,
      [
        '-y',
        '-loglevel',
        'error',
        '-i',
        inputPath,
        '-vn',
        '-af',
        'volume=0.35,lowpass=f=4500',
        '-ar',
        '48000',
        '-ac',
        '2',
        '-c:a',
        'pcm_s16le',
        tmpOut,
      ],
      options,
      AUDIO_FFMPEG_TIMEOUT_MS,
    );
    if (monoRes.code === 0 && existsSync(tmpOut) && statSync(tmpOut).size > 44) {
      renameSync(tmpOut, bgmOut);
      return true;
    }
    return false;
  } finally {
    rmSync(tmpOut, { force: true });
  }
}

/**
 * Tier 1 (local Demucs) -> Tier 2 (POPOST_AUDIO_SEP_CMD) -> Tier 3 (FFmpeg mid-cut + sidechain bed).
 */
export async function separateSourceAudio(params: {
  inputClipAbs: string;
  workDir: string;
  plan: AudioMixPlan;
  tools: ResolvedToolPaths;
  runner: ChildRunner;
  options: ChildRunOptions;
}): Promise<AudioSeparationOutcome> {
  const { inputClipAbs, workDir, plan, tools, runner, options } = params;
  if (!plan.enabled || plan.engine === 'off') {
    return { ok: false, engine: 'off', fallbackReason: plan.fallbackReason };
  }
  if (plan.engine === 'custom_bgm' && plan.customBgmPath) {
    return { ok: true, engine: 'custom_bgm', bgmPath: plan.customBgmPath };
  }
  if (!existsSync(inputClipAbs)) {
    return { ok: false, engine: 'off', fallbackReason: '参考片段不存在，已跳过音频分离。' };
  }
  if (!(await hasAudioStream(inputClipAbs, tools.ffmpegBin, runner, options))) {
    return { ok: false, engine: 'off', fallbackReason: '原视频无音轨，无需分离背景乐。' };
  }

  const vocalsOut = join(workDir, 'inputs/vocals.wav');
  const bgmOut = join(workDir, 'inputs/bgm.wav');
  mkdirSync(dirname(bgmOut), { recursive: true });

  // Never treat stems left by a different engine or source as this run's output.
  rmSync(bgmOut, { force: true });
  rmSync(vocalsOut, { force: true });

  // Tier 2: user-supplied custom separation command (env already secret-stripped)
  if (plan.engine === 'custom_cmd' && tools.audioSepCmd) {
    const argv = splitCommandString(tools.audioSepCmd);
    let customTimedOut = false;
    if (argv.length > 0) {
      const cmdRes = await runWithBoundedTimeout(
        runner,
        argv[0]!,
        [...argv.slice(1), inputClipAbs, vocalsOut, bgmOut],
        options,
        AUDIO_SEPARATION_TIMEOUT_MS,
      );
      if (cmdRes.code === 0 && existsSync(bgmOut) && statSync(bgmOut).size > 44) {
        return {
          ok: true,
          engine: 'custom_cmd',
          bgmPath: bgmOut,
          ...(existsSync(vocalsOut) ? { vocalsPath: vocalsOut } : {}),
        };
      }
      customTimedOut = Boolean(cmdRes.timedOut);
      rmSync(bgmOut, { force: true });
      rmSync(vocalsOut, { force: true });
    }
    const okFallback = await runFfmpegCenterAttenuation(inputClipAbs, bgmOut, tools.ffmpegBin, runner, options);
    return okFallback
      ? {
          ok: true,
          engine: 'ffmpeg_duck',
          bgmPath: bgmOut,
          fallbackReason: customTimedOut
            ? '自定义音频分离命令超时，已降级为 FFmpeg 侧链闪避。'
            : '自定义音频分离命令失败，已降级为 FFmpeg 侧链闪避。',
        }
      : { ok: false, engine: 'off', fallbackReason: '音频分离与 FFmpeg 降级均失败，已保留纯配音。' };
  }

  // Tier 1: offline Demucs venv
  if (plan.engine === 'local_demucs' && tools.audioPython) {
    const scriptPath = join(tools.repoRoot, 'packages/workbench/tools/separate_audio.py');
    let demucsTimedOut = false;
    if (existsSync(scriptPath)) {
      const pyRes = await runWithBoundedTimeout(
        runner,
        tools.audioPython,
        ['-I', scriptPath, JSON.stringify({ input: inputClipAbs, vocals: vocalsOut, bgm: bgmOut })],
        options,
        AUDIO_SEPARATION_TIMEOUT_MS,
      );
      const parsed = parseLastJsonObject<{ ok?: boolean; error?: string }>(pyRes.stdout);
      if (pyRes.code === 0 && parsed?.ok && existsSync(bgmOut) && statSync(bgmOut).size > 44) {
        return {
          ok: true,
          engine: 'local_demucs',
          bgmPath: bgmOut,
          ...(existsSync(vocalsOut) ? { vocalsPath: vocalsOut } : {}),
        };
      }
      demucsTimedOut = Boolean(pyRes.timedOut);
      rmSync(bgmOut, { force: true });
      rmSync(vocalsOut, { force: true });
    }
    if (tools.audioSepCmd) {
      return separateSourceAudio({ ...params, plan: { ...plan, engine: 'custom_cmd' } });
    }
    const okFallback = await runFfmpegCenterAttenuation(inputClipAbs, bgmOut, tools.ffmpegBin, runner, options);
    return okFallback
      ? {
          ok: true,
          engine: 'ffmpeg_duck',
          bgmPath: bgmOut,
          fallbackReason: demucsTimedOut
            ? '本地 Demucs 分离超时，已平滑降级为 FFmpeg 侧链闪避模式。'
            : '本地 Demucs 分离不可用或未缓存权重，已平滑降级为 FFmpeg 侧链闪避模式。',
        }
      : { ok: false, engine: 'off', fallbackReason: '音频分离与 FFmpeg 降级均失败，已保留纯配音。' };
  }

  // Tier 3: zero-dependency FFmpeg bed extraction
  const okFallback = await runFfmpegCenterAttenuation(inputClipAbs, bgmOut, tools.ffmpegBin, runner, options);
  return okFallback
    ? { ok: true, engine: 'ffmpeg_duck', bgmPath: bgmOut, fallbackReason: plan.fallbackReason }
    : { ok: false, engine: 'off', fallbackReason: 'FFmpeg 闪避底音提取失败，已保留纯配音。' };
}

/**
 * Lossless video (-c:v copy) post-render dual-track mux keeping the rendered video's
 * own lip-synced voice track [0:a] and mixing only separated BGM [1:a] with gentle sidechain ducking.
 */
export async function mixVideoAudioWithBgm(params: {
  videoAbs: string;
  bgmAbs: string;
  outAbs: string;
  bgmGainDb: number;
  duckRatio?: number;
  ffmpegBin: string;
  runner: ChildRunner;
  options: ChildRunOptions;
}): Promise<{ ok: boolean; duckApplied: boolean }> {
  const { videoAbs, bgmAbs, outAbs, bgmGainDb, duckRatio = 4, ffmpegBin, runner, options } = params;
  if (!existsSync(videoAbs) || !existsSync(bgmAbs)) {
    return { ok: false, duckApplied: false };
  }
  if (!(await hasAudioStream(videoAbs, ffmpegBin, runner, options))) {
    return { ok: false, duckApplied: false };
  }
  const safeGain = Math.max(-24, Math.min(6, Number.isFinite(bgmGainDb) ? bgmGainDb : -12));
  const safeRatio = Math.max(1, Math.min(20, Number.isFinite(duckRatio) ? duckRatio : 4));
  const tmpOut = `${outAbs}.mix-bgm-${randomUUID().slice(0, 8)}.mp4`;
  const filter = [
    `[0:a]aformat=sample_rates=48000:channel_layouts=stereo,loudnorm=I=-16:TP=-1.5:LRA=11,apad,asplit=2[voice][sc]`,
    `[1:a]aformat=sample_rates=48000:channel_layouts=stereo,volume=${safeGain}dB,aloop=loop=-1:size=2e+09[bgm]`,
    `[bgm][sc]sidechaincompress=threshold=0.04:ratio=${safeRatio}:attack=25:release=250[ducked]`,
    `[voice][ducked]amix=inputs=2:duration=first:dropout_transition=2:normalize=0[aout]`,
  ].join(';');

  try {
    const res = await runWithBoundedTimeout(
      runner,
      ffmpegBin,
      [
        '-y',
        '-loglevel',
        'error',
        '-i',
        videoAbs,
        '-i',
        bgmAbs,
        '-filter_complex',
        filter,
        '-map',
        '0:V:0',
        '-map',
        '[aout]',
        '-c:v',
        'copy',
        '-c:a',
        'aac',
        '-b:a',
        '192k',
        '-ar',
        '48000',
        '-ac',
        '2',
        '-shortest',
        '-movflags',
        '+faststart',
        tmpOut,
      ],
      options,
      AUDIO_FFMPEG_TIMEOUT_MS,
    );
    if (res.code === 0 && existsSync(tmpOut) && statSync(tmpOut).size > 0) {
      renameSync(tmpOut, outAbs);
      return { ok: true, duckApplied: true };
    }
    return { ok: false, duckApplied: false };
  } finally {
    rmSync(tmpOut, { force: true });
  }
}

/**
 * Lossless video (-c:v copy) post-render dual-track mux:
 * voice (-16 LUFS) + BGM (bgmGainDb + gentle sidechain duck during speech) -> 48kHz stereo AAC.
 */
export async function mixNarrationWithBgm(params: {
  videoAbs: string;
  voiceAbs: string;
  bgmAbs: string;
  outAbs: string;
  bgmGainDb: number;
  duckRatio?: number;
  ffmpegBin: string;
  runner: ChildRunner;
  options: ChildRunOptions;
}): Promise<{ ok: boolean; duckApplied: boolean }> {
  const { videoAbs, voiceAbs, bgmAbs, outAbs, bgmGainDb, duckRatio = 4, ffmpegBin, runner, options } = params;
  if (!existsSync(videoAbs) || !existsSync(voiceAbs) || !existsSync(bgmAbs)) {
    return { ok: false, duckApplied: false };
  }
  const safeGain = Math.max(-24, Math.min(6, Number.isFinite(bgmGainDb) ? bgmGainDb : -12));
  const safeRatio = Math.max(1, Math.min(20, Number.isFinite(duckRatio) ? duckRatio : 4));
  const tmpOut = `${outAbs}.mix-${randomUUID().slice(0, 8)}.mp4`;
  // Pad narration with silence (apad) so amix duration=first + -shortest always stops at video end.
  const filter = [
    `[1:a]aformat=sample_rates=48000:channel_layouts=stereo,loudnorm=I=-16:TP=-1.5:LRA=11,apad,asplit=2[voice][sc]`,
    `[2:a]aformat=sample_rates=48000:channel_layouts=stereo,volume=${safeGain}dB,aloop=loop=-1:size=2e+09[bgm]`,
    `[bgm][sc]sidechaincompress=threshold=0.04:ratio=${safeRatio}:attack=25:release=250[ducked]`,
    `[voice][ducked]amix=inputs=2:duration=first:dropout_transition=2:normalize=0[aout]`,
  ].join(';');

  try {
    const res = await runWithBoundedTimeout(
      runner,
      ffmpegBin,
      [
        '-y',
        '-loglevel',
        'error',
        '-i',
        videoAbs,
        '-i',
        voiceAbs,
        '-i',
        bgmAbs,
        '-filter_complex',
        filter,
        '-map',
        '0:V:0',
        '-map',
        '[aout]',
        '-c:v',
        'copy',
        '-c:a',
        'aac',
        '-b:a',
        '192k',
        '-ar',
        '48000',
        '-ac',
        '2',
        '-shortest',
        '-movflags',
        '+faststart',
        tmpOut,
      ],
      options,
      AUDIO_FFMPEG_TIMEOUT_MS,
    );
    if (res.code === 0 && existsSync(tmpOut) && statSync(tmpOut).size > 0) {
      renameSync(tmpOut, outAbs);
      return { ok: true, duckApplied: true };
    }
    return { ok: false, duckApplied: false };
  } finally {
    rmSync(tmpOut, { force: true });
  }
}
