import { existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ShotCompositionMode } from '../shared/types.ts';

export interface ComposerRunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export type ComposerRunner = (
  cmd: string,
  args: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv; signal?: AbortSignal; redact?: string },
) => Promise<ComposerRunResult>;

export interface HostClipInput {
  path: string;
  targetDurationSec: number;
  hasAudio: boolean;
}

export interface SecondaryClipInput {
  id: string;
  path: string;
  mode: ShotCompositionMode;
  startSec: number;
  endSec: number;
}

export interface ComposeMasterClipInput {
  workDir: string;
  ffmpegBin: string;
  ffmpegEnv: NodeJS.ProcessEnv;
  runner: ComposerRunner;
  width: number;
  height: number;
  fps: number;
  stripHostAudio: boolean;
  hostClips: readonly HostClipInput[];
  secondaryClips: readonly SecondaryClipInput[];
  outPath: string;
  targetTotalDurationSec?: number;
  templateClock?: { fps: number; frames: number; lastShotFrames: number };
  signal?: AbortSignal;
  redact?: string;
}

function roundDim(val: number): number {
  const n = Math.max(2, Math.round(val));
  return n % 2 === 0 ? n : n - 1;
}

function fmtSec(n: number): string {
  return Number(Math.max(0, n).toFixed(3)).toString();
}

export function buildSecondaryCompositeFilter(
  width: number,
  height: number,
  secondaryClips: readonly SecondaryClipInput[],
): string {
  const w = roundDim(width);
  const h = roundDim(height);
  const parts: string[] = ['[0:v]setsar=1[base0]'];
  let prevLabel = 'base0';

  const sorted = [...secondaryClips].sort((a, b) => a.startSec - b.startSec || a.endSec - b.endSec);
  for (let i = 0; i < sorted.length; i++) {
    const clip = sorted[i]!;
    const inputIdx = i + 1;
    const winStart = Math.max(0, clip.startSec);
    const winEnd = Math.max(winStart + 0.05, clip.endSec);
    const winDur = winEnd - winStart;
    const startExpr = fmtSec(winStart);
    const endExpr = fmtSec(winEnd);
    const durExpr = fmtSec(winDur);
    const nextLabel = i === sorted.length - 1 ? 'vout' : `base${i + 1}`;

    if (clip.mode === 'cutaway') {
      parts.push(
        `[${inputIdx}:v]trim=duration=${durExpr},setpts=PTS-STARTPTS+${startExpr}/TB,` +
          `scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h},setsar=1[sec${i}]`,
      );
      parts.push(
        `[${prevLabel}][sec${i}]overlay=0:0:enable='between(t,${startExpr},${endExpr})':eof_action=pass[${nextLabel}]`,
      );
    } else if (clip.mode === 'overlay') {
      const pipW = roundDim(w > h ? w * 0.34 : w * 0.42);
      const pipH = roundDim(w > h ? h * 0.42 : h * 0.28);
      const margin = Math.max(12, roundDim(Math.min(w, h) * 0.04));
      const posX = Math.max(0, w - pipW - margin);
      const posY = Math.max(0, h - pipH - margin);
      parts.push(
        `[${inputIdx}:v]trim=duration=${durExpr},setpts=PTS-STARTPTS+${startExpr}/TB,` +
          `scale=${pipW}:${pipH}:force_original_aspect_ratio=increase,crop=${pipW}:${pipH},setsar=1[sec${i}]`,
      );
      parts.push(
        `[${prevLabel}][sec${i}]overlay=${posX}:${posY}:enable='between(t,${startExpr},${endExpr})':eof_action=pass[${nextLabel}]`,
      );
    } else {
      // split_screen: landscape left/right, portrait top/bottom
      if (w > h) {
        const leftW = roundDim(w * 0.54);
        const rightW = roundDim(w - leftW);
        parts.push(`[${prevLabel}]split=2[main${i}][src${i}]`);
        parts.push(`[src${i}]scale=${leftW}:${h}:force_original_aspect_ratio=increase,crop=${leftW}:${h}[left${i}]`);
        parts.push(
          `[${inputIdx}:v]trim=duration=${durExpr},setpts=PTS-STARTPTS+${startExpr}/TB,` +
            `scale=${rightW}:${h}:force_original_aspect_ratio=increase,crop=${rightW}:${h}[right${i}]`,
        );
        parts.push(`[left${i}][right${i}]hstack=inputs=2,setsar=1[split${i}]`);
        parts.push(
          `[main${i}][split${i}]overlay=0:0:enable='between(t,${startExpr},${endExpr})':eof_action=pass[${nextLabel}]`,
        );
      } else {
        const topH = roundDim(h * 0.54);
        const botH = roundDim(h - topH);
        const topCropY = Math.max(0, Math.round((h - topH) * 0.2));
        parts.push(`[${prevLabel}]split=2[main${i}][src${i}]`);
        parts.push(
          `[src${i}]scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${topH}:0:${topCropY}[top${i}]`,
        );
        parts.push(
          `[${inputIdx}:v]trim=duration=${durExpr},setpts=PTS-STARTPTS+${startExpr}/TB,` +
            `scale=${w}:${botH}:force_original_aspect_ratio=increase,crop=${w}:${botH}[bot${i}]`,
        );
        parts.push(`[top${i}][bot${i}]vstack=inputs=2,setsar=1[split${i}]`);
        parts.push(
          `[main${i}][split${i}]overlay=0:0:enable='between(t,${startExpr},${endExpr})':eof_action=pass[${nextLabel}]`,
        );
      }
    }
    prevLabel = nextLabel;
  }

  return `${parts.join(';')}`;
}

function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    const err = new Error('Task cancelled by user');
    err.name = 'AbortError';
    throw err;
  }
}

async function normalizeClip(
  input: {
    workDir: string;
    ffmpegBin: string;
    ffmpegEnv: NodeJS.ProcessEnv;
    runner: ComposerRunner;
    srcPath: string;
    destPath: string;
    width: number;
    height: number;
    fps: number;
    targetDurationSec?: number;
    stripAudio: boolean;
    loopInput?: boolean;
    signal?: AbortSignal;
    redact?: string;
    label: string;
  },
): Promise<void> {
  assertNotAborted(input.signal);
  const w = roundDim(input.width);
  const h = roundDim(input.height);
  const dur =
    typeof input.targetDurationSec === 'number' && Number.isFinite(input.targetDurationSec) && input.targetDurationSec > 0
      ? input.targetDurationSec
      : undefined;
  const vfParts = [
    'setpts=PTS-STARTPTS',
    `scale=${w}:${h}:force_original_aspect_ratio=increase`,
    `crop=${w}:${h}`,
    `fps=${input.fps}`,
    'setsar=1',
    'format=yuv420p',
  ];
  if (dur !== undefined) {
    vfParts.push(`tpad=stop_mode=clone:stop_duration=${fmtSec(dur)}`);
  }

  const args = [
    '-y',
    '-loglevel',
    'error',
    ...(input.loopInput ? ['-stream_loop', '-1'] : []),
    '-i',
    input.srcPath,
    '-vf',
    vfParts.join(','),
    ...(dur !== undefined ? ['-t', fmtSec(dur)] : []),
    '-c:v',
    'libx264',
    '-crf',
    '18',
    '-pix_fmt',
    'yuv420p',
  ];

  if (input.stripAudio) {
    args.push('-an');
  } else {
    args.push('-map', '0:v:0', '-map', '0:a:0', '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2');
    if (dur !== undefined) {
      args.push('-af', `asetpts=PTS-STARTPTS,apad=pad_dur=${fmtSec(dur)},atrim=duration=${fmtSec(dur)}`);
    } else {
      args.push('-af', 'asetpts=PTS-STARTPTS');
    }
  }

  args.push('-movflags', '+faststart', '-f', 'mp4', input.destPath);

  const res = await input.runner(input.ffmpegBin, args, {
    cwd: input.workDir,
    env: input.ffmpegEnv,
    signal: input.signal,
    redact: input.redact,
  });
  assertNotAborted(input.signal);
  if (res.code !== 0 || !existsSync(input.destPath)) {
    throw new Error(`视频片段归一化失败 (${input.label}): ${res.stderr.trim() || `ffmpeg exit ${res.code}`}`);
  }
}

export async function composeMasterClip(input: ComposeMasterClipInput): Promise<void> {
  if (input.hostClips.length === 0) {
    throw new Error('缺少主视频片段，无法合成成片');
  }
  if (!input.stripHostAudio) {
    for (let i = 0; i < input.hostClips.length; i++) {
      if (!input.hostClips[i]!.hasAudio) {
        throw new Error(`主口播第 ${i + 1} 段无有效音轨，请检查视频模型是否支持有声生成或切换克隆旁白模式`);
      }
    }
  }

  const tmpDir = join(dirname(input.outPath), '.compose-tmp');
  const finalTmp = `${input.outPath}.tmp`;
  rmSync(tmpDir, { recursive: true, force: true });
  rmSync(finalTmp, { force: true });
  mkdirSync(tmpDir, { recursive: true });

  const w = roundDim(input.width);
  const h = roundDim(input.height);
  const fps = Math.max(1, Math.round(input.fps));
  const hostExpectedTotalSec = input.hostClips.reduce(
    (sum, c) => sum + (Number.isFinite(c.targetDurationSec) && c.targetDurationSec > 0 ? c.targetDurationSec : 0),
    0,
  );
  const clock = input.templateClock;
  const requestedSec = clock ? clock.frames / clock.fps : input.targetTotalDurationSec;
  const targetSec =
    typeof requestedSec === 'number' && Number.isFinite(requestedSec) && requestedSec > 0
      ? requestedSec
      : hostExpectedTotalSec;

  try {
    // 1. Normalize each host segment (strict duration trim/pad + strip stray audio in clone_narration).
    const normHosts: string[] = [];
    for (let i = 0; i < input.hostClips.length; i++) {
      const hc = input.hostClips[i]!;
      const dest = join(tmpDir, `host-${String(i + 1).padStart(2, '0')}.mp4`);
      await normalizeClip({
        workDir: input.workDir,
        ffmpegBin: input.ffmpegBin,
        ffmpegEnv: input.ffmpegEnv,
        runner: input.runner,
        srcPath: hc.path,
        destPath: dest,
        width: w,
        height: h,
        fps,
        targetDurationSec: hc.targetDurationSec,
        stripAudio: input.stripHostAudio,
        signal: input.signal,
        redact: input.redact,
        label: `host-${i + 1}`,
      });
      normHosts.push(dest);
    }

    // 2. Concat multiple host segments into one unified base track.
    let hostMasterPath = normHosts[0]!;
    if (normHosts.length > 1) {
      hostMasterPath = join(tmpDir, 'host-concat.mp4');
      const concatArgs = ['-y', '-loglevel', 'error'];
      for (const p of normHosts) {
        concatArgs.push('-i', p);
      }
      const n = normHosts.length;
      const concatStreams = Array.from({ length: n }, (_, idx) =>
        input.stripHostAudio ? `[${idx}:v:0]` : `[${idx}:v:0][${idx}:a:0]`,
      ).join('');
      // Each segment's -t is rounded separately. Enforce the full timeline in frames during
      // the existing concat encode so the last template frame still has a source sample.
      let frames = Math.ceil(targetSec * fps);
      if (clock) {
        // A "continue" shot starts at a rounded source frame. Fill rounds the remaining
        // span separately, so the last sample can fall just beyond the duration ceiling.
        const start = Math.round(((clock.frames - clock.lastShotFrames) * fps) / clock.fps);
        const lastOffset = Math.round(((clock.lastShotFrames - 1) * fps) / clock.fps);
        frames = Math.max(Math.ceil((clock.frames * fps) / clock.fps), start + lastOffset + 1);
      }
      const concat = input.stripHostAudio
        ? `${concatStreams}concat=n=${n}:v=1:a=0[video]`
        : `${concatStreams}concat=n=${n}:v=1:a=1[video][audio];[audio]apad,atrim=duration=${fmtSec(targetSec)}[aout]`;
      const filterGraph = `${concat};[video]fps=${fps},tpad=stop_mode=clone:stop=${frames},trim=end_frame=${frames}[vout]`;
      concatArgs.push('-filter_complex', filterGraph, '-map', '[vout]');
      if (!input.stripHostAudio) {
        concatArgs.push('-map', '[aout]', '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2');
      } else {
        concatArgs.push('-an');
      }
      concatArgs.push(
        '-r',
        String(fps),
        '-pix_fmt',
        'yuv420p',
        '-c:v',
        'libx264',
        '-crf',
        '18',
        '-movflags',
        '+faststart',
        '-f',
        'mp4',
        hostMasterPath,
      );
      const concatRes = await input.runner(input.ffmpegBin, concatArgs, {
        cwd: input.workDir,
        env: input.ffmpegEnv,
        signal: input.signal,
        redact: input.redact,
      });
      assertNotAborted(input.signal);
      if (concatRes.code !== 0 || !existsSync(hostMasterPath)) {
        throw new Error(`主视频多段拼接失败: ${concatRes.stderr.trim() || `ffmpeg exit ${concatRes.code}`}`);
      }
    }

    const needsFinalTrim = normHosts.length === 1 && Math.abs(hostExpectedTotalSec - targetSec) >= 0.05;

    // 3. Ensure master track alone is emitted if there are no secondary windows.
    const validSecondary = input.secondaryClips.filter((c) => existsSync(c.path) && c.endSec > c.startSec);
    if (validSecondary.length === 0) {
      if (needsFinalTrim) {
        await normalizeClip({
          workDir: input.workDir,
          ffmpegBin: input.ffmpegBin,
          ffmpegEnv: input.ffmpegEnv,
          runner: input.runner,
          srcPath: hostMasterPath,
          destPath: finalTmp,
          width: w,
          height: h,
          fps,
          targetDurationSec: input.targetTotalDurationSec,
          stripAudio: input.stripHostAudio,
          signal: input.signal,
          redact: input.redact,
          label: 'host-final',
        });
        renameSync(finalTmp, input.outPath);
      } else {
        renameSync(hostMasterPath, input.outPath);
      }
      return;
    }

    // 4. Normalize all secondary clips (always strip stray audio; loop if shorter than target window).
    const sortedSec = [...validSecondary].sort((a, b) => a.startSec - b.startSec || a.endSec - b.endSec);
    const normSecPaths: string[] = [];
    for (let i = 0; i < sortedSec.length; i++) {
      const sc = sortedSec[i]!;
      const winDur = Math.max(0.2, sc.endSec - sc.startSec);
      const dest = join(tmpDir, `sec-${String(i + 1).padStart(2, '0')}.mp4`);
      await normalizeClip({
        workDir: input.workDir,
        ffmpegBin: input.ffmpegBin,
        ffmpegEnv: input.ffmpegEnv,
        runner: input.runner,
        srcPath: sc.path,
        destPath: dest,
        width: w,
        height: h,
        fps,
        targetDurationSec: winDur,
        stripAudio: true,
        loopInput: true,
        signal: input.signal,
        redact: input.redact,
        label: sc.id,
      });
      normSecPaths.push(dest);
    }

    // 5. Composite all secondary windows sequentially on top of the master track.
    const filterComplex = buildSecondaryCompositeFilter(w, h, sortedSec);
    const compArgs = ['-y', '-loglevel', 'error', '-i', hostMasterPath];
    for (const p of normSecPaths) {
      compArgs.push('-i', p);
    }
    compArgs.push('-filter_complex', filterComplex, '-map', '[vout]');
    if (input.stripHostAudio) {
      compArgs.push('-an');
    } else {
      compArgs.push('-map', '0:a:0?', '-c:a', 'copy');
    }
    const compOutPath = needsFinalTrim
      ? join(tmpDir, 'composited-pre-trim.mp4')
      : finalTmp;
    compArgs.push(
      '-r',
      String(fps),
      '-pix_fmt',
      'yuv420p',
      '-c:v',
      'libx264',
      '-crf',
      '18',
      '-movflags',
      '+faststart',
      '-f',
      'mp4',
      compOutPath,
    );
    const compRes = await input.runner(input.ffmpegBin, compArgs, {
      cwd: input.workDir,
      env: input.ffmpegEnv,
      signal: input.signal,
      redact: input.redact,
    });
    assertNotAborted(input.signal);
    if (compRes.code !== 0 || !existsSync(compOutPath)) {
      throw new Error(`多窗分屏/B-roll 合成失败: ${compRes.stderr.trim() || `ffmpeg exit ${compRes.code}`}`);
    }
    if (needsFinalTrim) {
      await normalizeClip({
        workDir: input.workDir,
        ffmpegBin: input.ffmpegBin,
        ffmpegEnv: input.ffmpegEnv,
        runner: input.runner,
        srcPath: compOutPath,
        destPath: finalTmp,
        width: w,
        height: h,
        fps,
        targetDurationSec: input.targetTotalDurationSec,
        stripAudio: input.stripHostAudio,
        signal: input.signal,
        redact: input.redact,
        label: 'composite-final',
      });
    }
    renameSync(finalTmp, input.outPath);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
    rmSync(finalTmp, { force: true });
  }
}
