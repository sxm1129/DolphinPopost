import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { ReplicationRecipe } from '../shared/recipe.ts';
import type { EditRect, JobResult } from '../shared/types.ts';
import type { ResolvedToolPaths } from './config.ts';
import { probeMediaDetails, probeMediaSummary } from './audio-separation.ts';
import { parseLastJsonObject } from './child-output.ts';
import { sha256File } from './file-hash.ts';
import type { ChildRunOptions, ChildRunner } from './pipeline.ts';

export type CaptionEraseBox = ReplicationRecipe['captionErase']['boxes'][number];

const MAX_ERASE_PAYLOAD_BYTES = 4 * 1024 * 1024;
const ERASE_FILE_LOADER = [
  'import runpy, sys',
  'sp, pf = sys.argv[1], sys.argv[2]',
  "with open(pf, 'r', encoding='utf-8') as f: payload = f.read()",
  'sys.argv = [sp, payload]',
  "runpy.run_path(sp, run_name='__main__')",
].join('\n');

function safeRm(path: string): void {
  try {
    rmSync(path, { force: true });
  } catch {
    // Best-effort cleanup so remaining temp files are still removed.
  }
}

function withBoundedSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(Math.max(1000, timeoutMs));
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function runWithTimeout(
  runner: ChildRunner,
  cmd: string,
  args: readonly string[],
  options: ChildRunOptions | undefined,
  timeoutMs: number,
): Promise<{ code: number; stdout: string; stderr: string; timedOut?: boolean }> {
  try {
    return await runner(cmd, args, { ...options, signal: withBoundedSignal(options?.signal, timeoutMs) });
  } catch (err) {
    if (options?.signal?.aborted) throw err;
    return { code: 1, stdout: '', stderr: err instanceof Error ? err.message : 'timeout', timedOut: true };
  }
}

function lamaModelStamp(lamaModelPath: string | null | undefined, homeDir?: string): string {
  const target = lamaModelPath || join(homeDir || homedir(), '.cache/popost/lama_fp32.onnx');
  try {
    if (!existsSync(target)) return 'absent';
    const st = statSync(target);
    return `${target}:${st.ino}:${st.size}:${Math.trunc(st.mtimeMs)}:${Math.trunc(st.ctimeMs)}`;
  } catch {
    return 'unreadable';
  }
}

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
  const keyFile = join(workDir, 'inputs/ref-clip-clean.key');
  const runId = randomUUID().slice(0, 8);
  const payloadFileAbs = resolve(join(workDir, `inputs/ref-clip-clean.req-${runId}.tmp`));
  const rawVideoAbs = resolve(join(workDir, `inputs/ref-clip-clean.raw-${runId}.tmp`));
  const rawPyTmpAbs = resolve(join(workDir, `inputs/ref-clip-clean.raw-${runId}.tmp.mp4`));
  const tmpOut = `${outAbs}.${runId}.tmp`;
  const tmpKey = `${keyFile}.${runId}.tmp`;
  const payloadJson = JSON.stringify({
    input: inputClipAbs,
    output: rawVideoAbs,
    boxes: activeBoxes.map((b) => ({ startFrame: b.startFrame, endFrame: b.endFrame, rect: b.rect })),
    maxInferences,
    maxSec,
    preferLama,
  });
  if (Buffer.byteLength(payloadJson, 'utf8') > MAX_ERASE_PAYLOAD_BYTES) {
    return {
      ok: false,
      report: {
        engine: 'none',
        erasedCount: 0,
        keyframesUsed: 0,
        elapsedSec: 0,
        fallbackReason: '硬字幕擦除区域配置过大，已拒绝执行并回退原画面。',
      },
    };
  }

  const cacheKey = createHash('sha256')
    .update(JSON.stringify({
      version: 3,
      sha: sha256File(inputClipAbs),
      activeBoxes,
      preferLama,
      maxInferences,
      maxSec,
      lama: lamaModelStamp(tools.lamaModelPath, options.env?.HOME),
    }))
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
  const pyTimeoutMs = Math.ceil((Math.max(maxSec + 30, maxSec * 1.5) + 30) * 1000);
  try {
    writeFileSync(payloadFileAbs, payloadJson, { encoding: 'utf8', mode: 0o600 });
    const pyRes = await runWithTimeout(
      runner,
      tools.vision.python,
      ['-I', '-c', ERASE_FILE_LOADER, resolve(scriptPath), payloadFileAbs],
      options,
      pyTimeoutMs,
    );
    const parsed = parseLastJsonObject<{
      ok?: boolean;
      engine?: 'lama' | 'opencv_inpaint';
      keyframesUsed?: number;
      elapsedSec?: number;
      fallbackReason?: string;
      error?: string;
    }>(pyRes.stdout);

    if (pyRes.code !== 0 || !parsed?.ok || !existsSync(rawVideoAbs) || statSync(rawVideoAbs).size === 0) {
      return {
        ok: false,
        report: {
          engine: 'none',
          erasedCount: 0,
          keyframesUsed: 0,
          elapsedSec: 0,
          fallbackReason:
            pyRes.timedOut || parsed?.error === 'timeout'
              ? '本地硬字幕擦除超时，已回退原画面继续流程。'
              : '本地硬字幕擦除失败，已回退原画面继续流程。',
        },
      };
    }

    // Re-encode mp4v output to H.264 yuv420p and remux the original audio stream intact.
    // Never use bare -shortest here: a shorter audio stream (e.g. 1s audio on a 3s clip) would truncate video frames.
    // Apply -t as an input option on inputClipAbs so only excess trailing audio is trimmed without capping video frames.
    const probeRunner: ChildRunner = (cmd, args, opts) =>
      runWithTimeout(runner, cmd, args, opts, 15_000).then((r) => ({ code: r.code, stdout: r.stdout, stderr: r.stderr }));
    const rawProbe = await probeMediaSummary(rawVideoAbs, tools.ffmpegBin, probeRunner, options);
    const srcProbe = await probeMediaSummary(inputClipAbs, tools.ffmpegBin, probeRunner, options);
    const inputAudioLimit =
      rawProbe.ok &&
      srcProbe.ok &&
      srcProbe.hasAudio &&
      rawProbe.durationSec !== null &&
      srcProbe.durationSec !== null &&
      rawProbe.durationSec > 0 &&
      srcProbe.durationSec > rawProbe.durationSec + 0.05
        ? ['-t', (rawProbe.durationSec + 0.001).toFixed(3)]
        : [];
    const muxRes = await runWithTimeout(
      runner,
      tools.ffmpegBin,
      [
        '-y',
        '-loglevel',
        'error',
        '-i',
        rawVideoAbs,
        ...inputAudioLimit,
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
        '-f',
        'mp4',
        tmpOut,
      ],
      options,
      60_000,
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
      writeFileSync(tmpKey, JSON.stringify({ key: cacheKey, report }), { mode: 0o600 });
      renameSync(tmpKey, keyFile);
      return { ok: true, outputPath: outAbs, report };
    }
    return {
      ok: false,
      report: { engine: 'none', erasedCount: 0, keyframesUsed: 0, elapsedSec: 0, fallbackReason: '擦除结果 H.264 重封装失败，已回退原画面。' },
    };
  } finally {
    safeRm(payloadFileAbs);
    safeRm(rawVideoAbs);
    safeRm(rawPyTmpAbs);
    safeRm(tmpOut);
    safeRm(tmpKey);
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
  const probeRunner: ChildRunner = (cmd, args, opts) =>
    runWithTimeout(runner, cmd, args, opts, 15_000).then((r) => ({ code: r.code, stdout: r.stdout, stderr: r.stderr }));
  const probe = await probeMediaDetails(mainMp4Abs, tools.ffmpegBin, probeRunner, options);
  const resolvedW = probe.ok && probe.width ? probe.width : width;
  const resolvedH = probe.ok && probe.height ? probe.height : height;
  const safeW = Math.max(320, Math.round(resolvedW / 2) * 2);
  const safeH = Math.max(240, Math.round(resolvedH / 2) * 2);
  const probedFps = probe.ok && probe.fps ? probe.fps : fps;
  const mainHasAudio = probe.ok ? probe.hasAudio : true;
  const mainDuration = probe.ok && probe.durationSec ? probe.durationSec : 0;
  const safeFps = Math.max(12, Math.min(60, Number.isFinite(probedFps) ? probedFps : 25));
  const scriptPath = join(tools.repoRoot, 'packages/workbench/tools/render_cta_card.py');
  const pythonBin = tools.vision?.python;
  if (!pythonBin || !existsSync(scriptPath)) {
    return { ok: false, ctaTailSec: 0 };
  }

  const ctaRunId = randomUUID().slice(0, 8);
  const cardPng = join(workDir, `project/out/cta-card-${ctaRunId}.tmp`);
  const tailMp4 = join(workDir, `project/out/cta-tail-${ctaRunId}.tmp`);
  const tmpFinal = `${finalMp4Abs}.cta-${ctaRunId}.tmp`;
  mkdirSync(dirname(cardPng), { recursive: true });
  try {
    const pngRes = await runWithTimeout(
      runner,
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
      30_000,
    );
    const pngParsed = parseLastJsonObject<{ ok?: boolean }>(pngRes.stdout);
    if (pngRes.code !== 0 || !pngParsed?.ok || !existsSync(cardPng)) {
      return { ok: false, ctaTailSec: 0 };
    }

    const tailRes = await runWithTimeout(
      runner,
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
        '-f',
        'mp4',
        tailMp4,
      ],
      options,
      30_000,
    );
    if (tailRes.code !== 0 || !existsSync(tailMp4)) {
      return { ok: false, ctaTailSec: 0 };
    }

    // Re-encode concat filter with explicit 48kHz stereo audio guarantees exact A/V sync across main + CTA.
    // Synthesize silent stereo audio for video-only main.mp4 only when mainDuration is valid; never fabricate a 1s tail.
    if (!mainHasAudio && mainDuration <= 0) {
      return { ok: false, ctaTailSec: 0 };
    }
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
          '-f', 'lavfi', '-t', String(mainDuration),
          '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000',
          '-filter_complex',
          `[0:v]scale=${safeW}:${safeH},fps=${safeFps},format=yuv420p,setsar=1[v0];[1:v]scale=${safeW}:${safeH},fps=${safeFps},format=yuv420p,setsar=1[v1];[2:a]aformat=sample_rates=48000:channel_layouts=stereo[a0];[1:a]aresample=48000,aformat=sample_rates=48000:channel_layouts=stereo[a1];[v0][a0][v1][a1]concat=n=2:v=1:a=1[v][a]`,
        ];
    const concatRes = await runWithTimeout(
      runner,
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
        '-f', 'mp4',
        tmpFinal,
      ],
      options,
      60_000,
    );
    if (concatRes.code === 0 && existsSync(tmpFinal) && statSync(tmpFinal).size > 0) {
      renameSync(tmpFinal, finalMp4Abs);
      return { ok: true, ctaTailSec: durationSec };
    }
    return { ok: false, ctaTailSec: 0 };
  } finally {
    safeRm(tmpFinal);
    safeRm(tailMp4);
    safeRm(cardPng);
  }
}
