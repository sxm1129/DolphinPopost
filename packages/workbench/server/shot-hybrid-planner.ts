import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  buildHybridWindowPlan,
  type HybridWindowGroup,
  type HybridWindowPlan,
  type ShotSpanInput,
} from '../shared/hybrid-plan.ts';
import type { ShotPolicy } from '../shared/recipe.ts';
import type { ChildRunOptions, ChildRunner } from './pipeline.ts';
import { safeFpsFromProbe } from './pipeline-media-probe.ts';

export { buildHybridWindowPlan, type HybridWindowGroup, type HybridWindowPlan, type ShotSpanInput };

function roundEven(n: number): number {
  const v = Math.max(2, Math.round(n));
  return v % 2 === 0 ? v : v - 1;
}

function fmtSec(n: number): string {
  return Math.max(0, n).toFixed(4);
}

/**
 * Adds a deterministic cross-window subject/lighting consistency constraint whenever
 * a >15s video is split into multiple WindowGroups.
 */
export function applyCrossWindowConsistencyPrompt(
  basePrompt: string,
  group: HybridWindowGroup,
  totalGroups: number,
  sharedSubjectNote?: string,
): string {
  const clean = basePrompt.trim();
  if (totalGroups <= 1) return clean;
  const segTag = `【跨段一致性约束 · 编辑段 ${group.id}（共 ${totalGroups} 段）】`;
  const parts = [
    segTag,
    clean,
    sharedSubjectNote?.trim() || '保持与其余分段完全一致的人物脸型/发型/眼镜、服装配色、商品包装文字与色温光影。',
  ];
  if (group.protectedRanges.length > 0) {
    parts.push('首尾借用的上下文补齐帧保持原画面不变，仅在目标镜头区间生效。');
  }
  return parts.join('\n');
}

async function probeHasAudio(
  fileAbs: string,
  ffmpegBin: string,
  runner: ChildRunner,
  options: ChildRunOptions,
): Promise<{ ok: true; hasAudio: boolean } | { ok: false; error: string }> {
  try {
    // Use ffmpeg -i directly (no ffprobe binary assumption or filename regex).
    const res = await runner(ffmpegBin, ['-hide_banner', '-i', fileAbs], options);
    const info = `${res.stderr}\n${res.stdout}`;
    if (!/Input #0/i.test(info)) {
      return { ok: false, error: res.stderr.trim() || `无法探测媒体信息 (exit ${res.code})` };
    }
    return { ok: true, hasAudio: /Stream #\d+:\d+[^\n]*Audio:/i.test(info) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Cuts a CFR-normalized sub-window [fromSec, toSec] from source clip for WindowGroup editing.
 */
export async function clipWindowRange(params: {
  srcClipAbs: string;
  outAbs: string;
  fromSec: number;
  toSec: number;
  fps: number;
  targetFrames?: number;
  ffmpegBin: string;
  runner: ChildRunner;
  options: ChildRunOptions;
}): Promise<{ ok: boolean; error?: string }> {
  const { srcClipAbs, outAbs, fromSec, toSec, fps, targetFrames, ffmpegBin, runner, options } = params;
  const duration = Math.max(0.04, toSec - fromSec);
  if (!existsSync(srcClipAbs)) return { ok: false, error: '原片文件缺失' };
  if (!Number.isFinite(fps) || fps < 1 || fps > 120) {
    return { ok: false, error: '无效的帧率参数 (fps)' };
  }
  const hasExactFrames = typeof targetFrames === 'number' && Number.isSafeInteger(targetFrames) && targetFrames >= 1;
  const vf = hasExactFrames
    ? `fps=${fps},setpts=PTS-STARTPTS,tpad=stop_mode=clone:stop=1,trim=end_frame=${targetFrames}`
    : `fps=${fps},setpts=PTS-STARTPTS`;
  mkdirSync(dirname(outAbs), { recursive: true });
  const tmpOut = `${outAbs}.${randomUUID().slice(0, 8)}.tmp.mp4`;
  try {
    const res = await runner(
      ffmpegBin,
      [
        '-y',
        '-loglevel',
        'error',
        '-ss',
        fmtSec(fromSec),
        '-t',
        fmtSec(duration),
        '-i',
        srcClipAbs,
        '-vf',
        vf,
        '-map',
        '0:v:0',
        '-map',
        '0:a:0?',
        '-c:v',
        'libx264',
        '-crf',
        '16',
        '-preset',
        'fast',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-ar',
        '48000',
        '-ac',
        '2',
        '-movflags',
        '+faststart',
        tmpOut,
      ],
      options,
    );
    if (res.code !== 0 || !existsSync(tmpOut) || statSync(tmpOut).size === 0) {
      return { ok: false, error: res.stderr.trim() || `ffmpeg exit ${res.code}` };
    }
    renameSync(tmpOut, outAbs);
    return { ok: true };
  } finally {
    rmSync(tmpOut, { force: true });
  }
}

/**
 * Trims an edited (possibly context-padded) window back to the exact content span
 * [offsetSec, offsetSec + durationSec] normalized to target canvas size & fps.
 */
export async function trimWindowBackToContent(params: {
  editedAbs: string;
  outAbs: string;
  offsetSec: number;
  durationSec: number;
  width: number;
  height: number;
  fps: number;
  audioFromAbs?: string;
  audioFromSec?: number;
  muteAudio?: boolean;
  ffmpegBin: string;
  runner: ChildRunner;
  options: ChildRunOptions;
}): Promise<{ ok: boolean; error?: string }> {
  const { editedAbs, outAbs, offsetSec, durationSec, width, height, fps, audioFromAbs, audioFromSec, muteAudio, ffmpegBin, runner, options } = params;
  if (!existsSync(editedAbs)) return { ok: false, error: '待裁剪窗口文件缺失' };
  const safeW = roundEven(width);
  const safeH = roundEven(height);
  const safeFps = safeFpsFromProbe(fps);
  const safeDur = Math.max(0.04, durationSec);
  const useExternalAudio = Boolean(!muteAudio && audioFromAbs && existsSync(audioFromAbs));
  const audioProbeTarget = muteAudio ? null : (useExternalAudio ? audioFromAbs! : editedAbs);
  let hasAudio = false;
  if (audioProbeTarget) {
    const audioProbe = await probeHasAudio(audioProbeTarget, ffmpegBin, runner, options);
    if (!audioProbe.ok) return { ok: false, error: audioProbe.error };
    hasAudio = audioProbe.hasAudio;
  }
  mkdirSync(dirname(outAbs), { recursive: true });
  const tmpOut = `${outAbs}.${randomUUID().slice(0, 8)}.tmp.mp4`;
  try {
    const args =
      hasAudio && useExternalAudio
        ? [
            '-y', '-loglevel', 'error',
            '-ss', fmtSec(offsetSec),
            '-t', fmtSec(safeDur),
            '-i', editedAbs,
            '-ss', fmtSec(audioFromSec ?? 0),
            '-t', fmtSec(safeDur),
            '-i', audioFromAbs!,
            '-map', '0:v:0', '-map', '1:a:0',
            '-vf', `scale=${safeW}:${safeH}:force_original_aspect_ratio=increase,crop=${safeW}:${safeH},fps=${safeFps},format=yuv420p,setsar=1`,
            '-af', `aresample=48000,aformat=sample_rates=48000:channel_layouts=stereo,apad=whole_dur=${fmtSec(safeDur)},atrim=duration=${fmtSec(safeDur)},asetpts=PTS-STARTPTS`,
            '-c:v', 'libx264', '-crf', '18', '-preset', 'fast', '-pix_fmt', 'yuv420p',
            '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2',
            '-movflags', '+faststart',
            tmpOut,
          ]
        : hasAudio
          ? [
              '-y', '-loglevel', 'error',
              '-ss', fmtSec(offsetSec),
              '-t', fmtSec(safeDur),
              '-i', editedAbs,
              '-map', '0:v:0', '-map', '0:a:0',
              '-vf', `scale=${safeW}:${safeH}:force_original_aspect_ratio=increase,crop=${safeW}:${safeH},fps=${safeFps},format=yuv420p,setsar=1`,
              '-af', 'aresample=48000,aformat=sample_rates=48000:channel_layouts=stereo',
              '-c:v', 'libx264', '-crf', '18', '-preset', 'fast', '-pix_fmt', 'yuv420p',
              '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2',
              '-movflags', '+faststart',
              tmpOut,
            ]
          : [
              '-y', '-loglevel', 'error',
              '-ss', fmtSec(offsetSec),
              '-t', fmtSec(safeDur),
              '-i', editedAbs,
              '-f', 'lavfi', '-t', fmtSec(safeDur), '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000',
              '-vf', `scale=${safeW}:${safeH}:force_original_aspect_ratio=increase,crop=${safeW}:${safeH},fps=${safeFps},format=yuv420p,setsar=1`,
              '-map', '0:v:0', '-map', '1:a:0',
              '-c:v', 'libx264', '-crf', '18', '-preset', 'fast', '-pix_fmt', 'yuv420p',
              '-c:a', 'aac', '-b:a', '128k', '-ar', '48000', '-ac', '2',
              '-shortest', '-movflags', '+faststart',
              tmpOut,
            ];
    const res = await runner(ffmpegBin, args, options);
    if (res.code !== 0 || !existsSync(tmpOut) || statSync(tmpOut).size === 0) {
      return { ok: false, error: res.stderr.trim() || `ffmpeg exit ${res.code}` };
    }
    renameSync(tmpOut, outAbs);
    return { ok: true };
  } finally {
    rmSync(tmpOut, { force: true });
  }
}

export interface HybridSegmentInput {
  shotIndex: number;
  policy: ShotPolicy;
  path: string;
  targetDurationSec: number;
}

/**
 * Assembles heterogeneous per-shot clips (keep_original / local_edit / ai_reshoot /
 * user_broll_replace) into one CFR, 48kHz-stereo master timeline with <=1 frame drift.
 * Video-only broll_video clips automatically receive matching silent stereo audio.
 */
export async function assembleHybridTimeline(params: {
  segments: ReadonlyArray<HybridSegmentInput>;
  outAbs: string;
  width: number;
  height: number;
  fps: number;
  ffmpegBin: string;
  runner: ChildRunner;
  options: ChildRunOptions;
}): Promise<{ ok: boolean; totalDurationSec?: number; error?: string }> {
  const { segments, outAbs, width, height, fps, ffmpegBin, runner, options } = params;
  if (segments.length === 0) return { ok: false, error: '没有可拼接的分镜片段' };
  const safeW = roundEven(width);
  const safeH = roundEven(height);
  const safeFps = safeFpsFromProbe(fps);

  const tmpOut = `${outAbs}.${randomUUID().slice(0, 8)}.tmp.mp4`;
  try {
    const inputArgs: string[] = [];
    const filterParts: string[] = [];
    const concatLabels: string[] = [];
    let audioCursor = segments.length;

    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]!;
      if (!existsSync(seg.path)) {
        return { ok: false, error: `第 ${seg.shotIndex + 1} 镜素材文件缺失` };
      }
      inputArgs.push('-i', seg.path);
    }

    const audioProbes = await Promise.all(
      segments.map((seg) => probeHasAudio(seg.path, ffmpegBin, runner, options)),
    );
    const failedProbe = audioProbes.find((p) => !p.ok);
    if (failedProbe && !failedProbe.ok) {
      return { ok: false, error: failedProbe.error };
    }
    const audioFlags = audioProbes.map((p) => p.ok && p.hasAudio);

    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]!;
      const dur = Math.max(0.04, seg.targetDurationSec);
      const durStr = fmtSec(dur);
      const vLabel = `v${i}`;
      const aLabel = `a${i}`;
      filterParts.push(
        `[${i}:v]scale=${safeW}:${safeH}:force_original_aspect_ratio=increase,crop=${safeW}:${safeH},fps=${safeFps},format=yuv420p,setsar=1,tpad=stop_mode=clone:stop_duration=${durStr},trim=duration=${durStr},setpts=PTS-STARTPTS[${vLabel}]`,
      );
      if (audioFlags[i]) {
        filterParts.push(
          `[${i}:a]aresample=48000,aformat=sample_rates=48000:channel_layouts=stereo,apad=whole_dur=${durStr},atrim=duration=${durStr},asetpts=PTS-STARTPTS[${aLabel}]`,
        );
      } else {
        inputArgs.push('-f', 'lavfi', '-t', durStr, '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000');
        filterParts.push(
          `[${audioCursor}:a]aformat=sample_rates=48000:channel_layouts=stereo,atrim=duration=${durStr},asetpts=PTS-STARTPTS[${aLabel}]`,
        );
        audioCursor += 1;
      }
      concatLabels.push(`[${vLabel}][${aLabel}]`);
    }

    filterParts.push(`${concatLabels.join('')}concat=n=${segments.length}:v=1:a=1[v][a]`);
    mkdirSync(dirname(outAbs), { recursive: true });
    const res = await runner(
      ffmpegBin,
      [
        '-y', '-loglevel', 'error',
        ...inputArgs,
        '-filter_complex', filterParts.join(';'),
        '-map', '[v]', '-map', '[a]',
        '-c:v', 'libx264', '-crf', '18', '-preset', 'fast', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2',
        '-movflags', '+faststart',
        tmpOut,
      ],
      options,
    );
    if (res.code !== 0 || !existsSync(tmpOut) || statSync(tmpOut).size === 0) {
      return { ok: false, error: res.stderr.trim() || `ffmpeg exit ${res.code}` };
    }
    renameSync(tmpOut, outAbs);
    const totalDurationSec = Number(segments.reduce((s, seg) => s + Math.max(0.04, seg.targetDurationSec), 0).toFixed(2));
    return { ok: true, totalDurationSec };
  } finally {
    rmSync(tmpOut, { force: true });
  }
}
