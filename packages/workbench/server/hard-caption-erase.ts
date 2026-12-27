import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ReplicationRecipe } from '../shared/recipe.ts';
import type { EditRect, JobResult } from '../shared/types.ts';
import type { ResolvedToolPaths } from './config.ts';
import { parseLastJsonObject } from './child-output.ts';
import { sha256File } from './file-hash.ts';
import type { ChildRunOptions, ChildRunner } from './pipeline.ts';

export type CaptionEraseBox = ReplicationRecipe['captionErase']['boxes'][number];

interface RawTextCue {
  text?: string;
  start?: number;
  end?: number;
  box?: number[];
  role?: string;
}

/**
 * Directly reads skills/popost's ref/text.json (already containing role classification:
 * caption | title | label | watermark | in-picture) and maps cues into erase boxes.
 * Defaults erase = (role !== 'in-picture') so signage & product packaging stay untouched.
 */
export function loadTextCuesAsEraseBoxes(workDir: string): CaptionEraseBox[] {
  const textJsonPath = join(workDir, 'ref/text.json');
  if (!existsSync(textJsonPath)) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(textJsonPath, 'utf8'));
  } catch {
    return [];
  }
  const rawCues = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as { cues?: unknown[] }).cues)
      ? (parsed as { cues: unknown[] }).cues
      : [];
  const boxes: CaptionEraseBox[] = [];
  for (let i = 0; i < rawCues.length; i++) {
    const cue = rawCues[i] as RawTextCue;
    if (!cue || typeof cue !== 'object') continue;
    const box = cue.box;
    if (!Array.isArray(box) || box.length !== 4 || box.some((v) => typeof v !== 'number' || !Number.isFinite(v))) {
      continue;
    }
    const [x, y, w, h] = box as [number, number, number, number];
    if (w <= 0 || h <= 0 || x < 0 || y < 0 || x >= 1 || y >= 1) continue;
    const startFrame = typeof cue.start === 'number' && Number.isFinite(cue.start) ? Math.max(0, Math.floor(cue.start)) : 0;
    const endFrame = typeof cue.end === 'number' && Number.isFinite(cue.end) ? Math.max(startFrame, Math.floor(cue.end)) : startFrame;
    const role = typeof cue.role === 'string' && cue.role.trim() ? cue.role.trim() : 'label';
    const text = typeof cue.text === 'string' ? cue.text.trim().slice(0, 120) : '';
    const rect: EditRect = [
      Math.max(0, Math.min(0.995, x)),
      Math.max(0, Math.min(0.995, y)),
      Math.max(0.005, Math.min(1 - x, w)),
      Math.max(0.005, Math.min(1 - y, h)),
    ];
    boxes.push({
      id: `cue-${i}-${startFrame}-${endFrame}`,
      role,
      startFrame,
      endFrame,
      rect,
      text,
      erase: role !== 'in-picture',
    });
  }
  return boxes;
}

export interface CaptionEraseOutcome {
  ok: boolean;
  outputPath?: string;
  report: NonNullable<JobResult['captionEraseApplied']>;
}

/**
 * Runs budget-bounded ROI keyframe LaMa erasure (<=24 inferences / <=60s CPU) with
 * automatic OpenCV inpaint fallback and content-hashed caching so identical runs skip compute.
 */
export async function runHardCaptionErase(params: {
  inputClipAbs: string;
  workDir: string;
  boxes: readonly CaptionEraseBox[];
  preferLama?: boolean;
  maxInferences?: number;
  maxSec?: number;
  tools: ResolvedToolPaths;
  runner: ChildRunner;
  options: ChildRunOptions;
}): Promise<CaptionEraseOutcome> {
  const {
    inputClipAbs,
    workDir,
    boxes,
    preferLama = true,
    maxInferences = 24,
    maxSec = 60,
    tools,
    runner,
    options,
  } = params;
  const activeBoxes = boxes.filter((b) => b.erase);
  if (activeBoxes.length === 0 || !existsSync(inputClipAbs)) {
    return {
      ok: false,
      report: { engine: 'none', erasedCount: 0, keyframesUsed: 0, elapsedSec: 0 },
    };
  }
  if (!tools.vision?.python) {
    return {
      ok: false,
      report: {
        engine: 'none',
        erasedCount: 0,
        keyframesUsed: 0,
        elapsedSec: 0,
        fallbackReason: '未检测到本地视觉 Python 环境，已跳过硬字幕擦除。',
      },
    };
  }
  const scriptPath = join(tools.repoRoot, 'packages/workbench/tools/erase_captions.py');
  if (!existsSync(scriptPath)) {
    return {
      ok: false,
      report: { engine: 'none', erasedCount: 0, keyframesUsed: 0, elapsedSec: 0, fallbackReason: '缺少 erase_captions.py 脚本。' },
    };
  }

  const outAbs = join(workDir, 'inputs/ref-clip-clean.mp4');
  const rawVideoAbs = join(workDir, 'inputs/ref-clip-clean.raw.mp4');
  const keyFile = join(workDir, 'inputs/ref-clip-clean.key');
  const cacheKey = createHash('sha256')
    .update(JSON.stringify({ version: 2, sha: sha256File(inputClipAbs), activeBoxes, preferLama, maxInferences, maxSec, lama: Boolean(tools.lamaModelPath) }))
    .digest('hex')
    .slice(0, 20);
  if (existsSync(outAbs) && statSync(outAbs).size > 0 && existsSync(keyFile)) {
    try {
      const saved = JSON.parse(readFileSync(keyFile, 'utf8')) as {
        key?: string;
        report?: NonNullable<JobResult['captionEraseApplied']>;
      };
      if (saved.key === cacheKey && saved.report) {
        return { ok: true, outputPath: outAbs, report: saved.report };
      }
    } catch {
      // Legacy plain-text or corrupted key file -> regenerate cleanly.
    }
  }

  mkdirSync(dirname(outAbs), { recursive: true });
  const pyRes = await runner(
    tools.vision.python,
    [
      '-I',
      scriptPath,
      JSON.stringify({
        input: inputClipAbs,
        output: rawVideoAbs,
        boxes: activeBoxes.map((b) => ({ startFrame: b.startFrame, endFrame: b.endFrame, rect: b.rect })),
        maxInferences,
        maxSec,
        preferLama,
      }),
    ],
    options,
  );
  const parsed = parseLastJsonObject<{
    ok?: boolean;
    engine?: 'lama' | 'opencv_inpaint';
    keyframesUsed?: number;
    elapsedSec?: number;
    fallbackReason?: string;
  }>(pyRes.stdout);

  if (pyRes.code !== 0 || !parsed?.ok || !existsSync(rawVideoAbs) || statSync(rawVideoAbs).size === 0) {
    rmSync(rawVideoAbs, { force: true });
    return {
      ok: false,
      report: {
        engine: 'none',
        erasedCount: 0,
        keyframesUsed: 0,
        elapsedSec: 0,
        fallbackReason: '本地硬字幕擦除失败，已回退原画面继续流程。',
      },
    };
  }

  // Re-encode mp4v output to H.264 yuv420p and remux the original audio stream intact.
  const tmpOut = `${outAbs}.tmp-${randomUUID().slice(0, 8)}.mp4`;
  try {
    const muxRes = await runner(
      tools.ffmpegBin,
      [
        '-y',
        '-loglevel',
        'error',
        '-i',
        rawVideoAbs,
        '-i',
        inputClipAbs,
        '-map',
        '0:v:0',
        '-map',
        '1:a:0?',
        '-c:v',
        'libx264',
        '-crf',
        '18',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'copy',
        '-movflags',
        '+faststart',
        tmpOut,
      ],
      options,
    );
    if (muxRes.code === 0 && existsSync(tmpOut) && statSync(tmpOut).size > 0) {
      renameSync(tmpOut, outAbs);
      const report: NonNullable<JobResult['captionEraseApplied']> = {
        engine: parsed.engine ?? 'opencv_inpaint',
        erasedCount: activeBoxes.length,
        keyframesUsed: parsed.keyframesUsed ?? 0,
        elapsedSec: parsed.elapsedSec ?? 0,
        ...(parsed.fallbackReason ? { fallbackReason: parsed.fallbackReason } : {}),
      };
      const tmpKey = `${keyFile}.tmp-${randomUUID().slice(0, 8)}`;
      writeFileSync(tmpKey, JSON.stringify({ key: cacheKey, report }), { mode: 0o600 });
      renameSync(tmpKey, keyFile);
      return { ok: true, outputPath: outAbs, report };
    }
    return {
      ok: false,
      report: { engine: 'none', erasedCount: 0, keyframesUsed: 0, elapsedSec: 0, fallbackReason: '擦除结果 H.264 重封装失败，已回退原画面。' },
    };
  } finally {
    rmSync(rawVideoAbs, { force: true });
    rmSync(tmpOut, { force: true });
  }
}

/**
 * Post-QC lossless end-card CTA append:
 * Main video MUST be quality-checked at exact reference duration first, then concatenated
 * with the generated CTA tail so fidelity.ts cut/duration checks never false-fail.
 */
export async function appendEndCardCtaTail(params: {
  mainMp4Abs: string;
  finalMp4Abs: string;
  workDir: string;
  width: number;
  height: number;
  fps: number;
  cta: NonNullable<ReplicationRecipe['captionErase']['endCardCta']>;
  imageAbs?: string;
  tools: ResolvedToolPaths;
  runner: ChildRunner;
  options: ChildRunOptions;
}): Promise<{ ok: boolean; ctaTailSec: number }> {
  const { mainMp4Abs, finalMp4Abs, workDir, width, height, fps, cta, imageAbs, tools, runner, options } = params;
  if (!cta.enabled || !existsSync(mainMp4Abs)) return { ok: false, ctaTailSec: 0 };
  const durationSec = Math.max(1, Math.min(5, Number.isFinite(cta.durationSec) ? cta.durationSec : 2));
  const safeW = Math.max(320, Math.round(width / 2) * 2);
  const safeH = Math.max(240, Math.round(height / 2) * 2);
  const ffprobeBin = tools.ffmpegBin === 'ffmpeg' ? 'ffprobe' : tools.ffmpegBin.replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1');
  const probeRes = await runner(
    ffprobeBin,
    ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,r_frame_rate', '-of', 'json', mainMp4Abs],
    options,
  );
  let probedFps = fps;
  let mainHasAudio = true;
  let mainDuration = 0;
  if (probeRes.code === 0 && probeRes.stdout.trim()) {
    try {
      const info = JSON.parse(probeRes.stdout) as {
        format?: { duration?: string };
        streams?: Array<{ codec_type?: string; r_frame_rate?: string }>;
      };
      const dur = Number(info.format?.duration ?? 0);
      if (Number.isFinite(dur) && dur > 0) mainDuration = dur;
      const streams = info.streams ?? [];
      mainHasAudio = streams.some((s) => s.codec_type === 'audio');
      const vStream = streams.find((s) => s.codec_type === 'video');
      if (vStream?.r_frame_rate) {
        const [num, den] = vStream.r_frame_rate.split('/').map(Number);
        if (num && den && Number.isFinite(num / den) && num / den > 0) {
          probedFps = num / den;
        }
      }
    } catch {
      // keep caller fallback values
    }
  }
  const safeFps = Math.max(12, Math.min(60, Number.isFinite(probedFps) ? probedFps : 25));
  const scriptPath = join(tools.repoRoot, 'packages/workbench/tools/render_cta_card.py');
  const pythonBin = tools.vision?.python;
  if (!pythonBin || !existsSync(scriptPath)) {
    return { ok: false, ctaTailSec: 0 };
  }

  const cardPng = join(workDir, 'project/out/cta-card.png');
  const tailMp4 = join(workDir, 'project/out/cta-tail.mp4');
  const tmpFinal = `${finalMp4Abs}.cta-${randomUUID().slice(0, 8)}.mp4`;
  mkdirSync(dirname(cardPng), { recursive: true });
  try {
    const pngRes = await runner(
      pythonBin,
      [
        '-I',
        scriptPath,
        JSON.stringify({
          width: safeW,
          height: safeH,
          output: cardPng,
          title: cta.title || '了解更多',
          subtitle: cta.subtitle || '',
          ...(imageAbs && existsSync(imageAbs) ? { imagePath: imageAbs } : {}),
        }),
      ],
      options,
    );
    const pngParsed = parseLastJsonObject<{ ok?: boolean }>(pngRes.stdout);
    if (pngRes.code !== 0 || !pngParsed?.ok || !existsSync(cardPng)) {
      return { ok: false, ctaTailSec: 0 };
    }

    const tailRes = await runner(
      tools.ffmpegBin,
      [
        '-y',
        '-loglevel',
        'error',
        '-loop',
        '1',
        '-t',
        String(durationSec),
        '-i',
        cardPng,
        '-f',
        'lavfi',
        '-t',
        String(durationSec),
        '-i',
        'anullsrc=channel_layout=stereo:sample_rate=48000',
        '-vf',
        `scale=${safeW}:${safeH},fps=${safeFps},format=yuv420p,fade=t=in:st=0:d=0.25`,
        '-c:v',
        'libx264',
        '-crf',
        '18',
        '-c:a',
        'aac',
        '-b:a',
        '128k',
        '-ar',
        '48000',
        '-ac',
        '2',
        '-shortest',
        tailMp4,
      ],
      options,
    );
    if (tailRes.code !== 0 || !existsSync(tailMp4)) {
      return { ok: false, ctaTailSec: 0 };
    }

    // Re-encode concat filter with explicit 48kHz stereo audio guarantees exact A/V sync across main + CTA.
    // Synthesize silent stereo audio for video-only main.mp4 so concat never fails on missing [0:a].
    const concatArgs = mainHasAudio
      ? [
          '-y', '-loglevel', 'error',
          '-i', mainMp4Abs,
          '-i', tailMp4,
          '-filter_complex',
          `[0:v]scale=${safeW}:${safeH},fps=${safeFps},format=yuv420p,setsar=1[v0];[1:v]scale=${safeW}:${safeH},fps=${safeFps},format=yuv420p,setsar=1[v1];[0:a]aresample=48000,aformat=sample_rates=48000:channel_layouts=stereo[a0];[1:a]aresample=48000,aformat=sample_rates=48000:channel_layouts=stereo[a1];[v0][a0][v1][a1]concat=n=2:v=1:a=1[v][a]`,
        ]
      : [
          '-y', '-loglevel', 'error',
          '-i', mainMp4Abs,
          '-i', tailMp4,
          '-f', 'lavfi', '-t', String(mainDuration > 0 ? mainDuration : 1),
          '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000',
          '-filter_complex',
          `[0:v]scale=${safeW}:${safeH},fps=${safeFps},format=yuv420p,setsar=1[v0];[1:v]scale=${safeW}:${safeH},fps=${safeFps},format=yuv420p,setsar=1[v1];[2:a]aformat=sample_rates=48000:channel_layouts=stereo[a0];[1:a]aresample=48000,aformat=sample_rates=48000:channel_layouts=stereo[a1];[v0][a0][v1][a1]concat=n=2:v=1:a=1[v][a]`,
        ];
    const concatRes = await runner(
      tools.ffmpegBin,
      [
        ...concatArgs,
        '-map', '[v]',
        '-map', '[a]',
        '-c:v', 'libx264',
        '-crf', '18',
        '-pix_fmt', 'yuv420p',
        '-c:a', 'aac',
        '-b:a', '192k',
        '-movflags', '+faststart',
        tmpFinal,
      ],
      options,
    );
    if (concatRes.code === 0 && existsSync(tmpFinal) && statSync(tmpFinal).size > 0) {
      renameSync(tmpFinal, finalMp4Abs);
      return { ok: true, ctaTailSec: durationSec };
    }
    return { ok: false, ctaTailSec: 0 };
  } finally {
    rmSync(tmpFinal, { force: true });
    rmSync(tailMp4, { force: true });
  }
}
