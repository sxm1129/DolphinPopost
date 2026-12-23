import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { ReferenceShot } from '../shared/types.ts';
import type { ChildRunner, ProbedMediaInfo } from './pipeline.ts';
import { MAX_SINGLE_CLIP_SEC } from './storyboard.ts';

// Same 16×16 luma grid as video/measure/signature. The reference stays local.
const PIXELS = 16 * 16;
export interface WindowMeasure {
  source?: { fps: number };
  signature?: { width: number; height: number; count: number; every: number; data: string };
  shots?: Array<{ start: number; end: number }>;
}

interface Input {
  measure: WindowMeasure;
  ref: ReferenceShot;
  info: ProbedMediaInfo;
  frames: number;
  fps: number;
  path: string;
  workDir: string;
  runner: ChildRunner;
  ffmpegBin: string;
  ffmpegEnv: NodeJS.ProcessEnv;
  signal: AbortSignal;
}

function referenceSamples({ measure, ref, fps }: Input, rate: number) {
  const sig = measure.signature, hz = measure.source?.fps;
  const shot = measure.shots?.[ref.shot - 1];
  if (!sig || sig.width !== 16 || sig.height !== 16 || typeof sig.data !== 'string' ||
    !Number.isInteger(sig.every) || sig.every < 1 || !Number.isInteger(sig.count) || sig.count < 1 || sig.count > 240 ||
    sig.data.length !== 4 * Math.ceil(sig.count * PIXELS / 3) || !hz || !Number.isFinite(hz) || hz < 1 || !shot ||
    Math.round(shot.start * fps / hz) !== Math.round(ref.fromSec * fps) ||
    Math.round(shot.end * fps / hz) !== Math.round(ref.toSec * fps)) return [];
  const pixels = Buffer.from(sig.data, 'base64');
  if (pixels.length !== sig.count * PIXELS) return [];
  const samples: Array<{ at: number; gray: Buffer }> = [];
  for (let k = 0; k < sig.count; k++) {
    const frame = k * sig.every;
    if (frame < shot.start || frame >= shot.end) continue;
    const at = Math.round((frame - shot.start) * rate / hz);
    if (at === samples.at(-1)?.at) continue;
    samples.push({ at, gray: pixels.subarray(k * PIXELS, (k + 1) * PIXELS) });
  }
  return samples;
}

// Prefer the original cut unless both appearance and temporal differences support moving it.
// These distances choose an in-point only. The rendered output still goes through video compare.
function align(samples: ReturnType<typeof referenceSamples>, footage: Buffer, last: number): number {
  const cost = (offset: number) => {
    let picture = 0, motion = 0;
    for (const [i, s] of samples.entries()) {
      const prev = samples[i - 1];
      const base = (offset + s.at) * PIXELS;
      const before = prev ? (offset + prev.at) * PIXELS : 0;
      for (let j = 0; j < PIXELS; j++) {
        const delta = footage[base + j]! - s.gray[j]!;
        picture += Math.abs(delta);
        if (prev) motion += Math.abs(delta - (footage[before + j]! - prev.gray[j]!));
      }
    }
    const size = samples.length * PIXELS;
    return { picture: picture / size, motion: motion / size, total: (picture + motion) / size };
  };
  const first = cost(0);
  let best = first, start = 0;
  for (let f = 1; f <= last; f++) {
    const next = cost(f);
    if (next.total < best.total && next.picture <= first.picture && next.motion <= first.motion) {
      best = next;
      start = f;
    }
  }
  // Ignore encoder noise and marginal wins on a visually unrelated shot.
  return first.total - best.total >= Math.max(3, first.total * 0.15) ? start : 0;
}

export async function selectSourceFrame(input: Input): Promise<number> {
  const { info, signal, workDir, frames, fps } = input;
  signal.throwIfAborted();
  const rate = info.fps;
  if (!rate || rate < 1 || rate > 120 || info.isVfr !== false || info.hasAudio !== false) return 0;
  const samples = referenceSamples(input, rate);
  if (samples.length < 4) return 0;
  let dir: string | undefined;
  try {
    dir = mkdtempSync(join(workDir, '.shot-'));
    const path = join(dir, 'frames.gray');
    const result = await input.runner(input.ffmpegBin, [
      '-nostdin', '-v', 'error', '-i', input.path, '-map', '0:v:0', '-an',
      '-vf', 'scale=16:16:flags=area,format=gray', '-fps_mode', 'passthrough',
      '-frames:v', String(Math.ceil(rate * MAX_SINGLE_CLIP_SEC)), '-f', 'rawvideo', path,
    ], { signal, cwd: workDir, env: input.ffmpegEnv });
    signal.throwIfAborted();
    if (result.code !== 0) return 0;
    const footage = readFileSync(path);
    // Reserve every source frame needed by template fill, including fractional frame rates.
    const used = Math.max(Math.ceil((frames - 1) * rate / fps), samples.at(-1)!.at);
    const last = footage.length / PIXELS - 1 - used;
    if (!Number.isInteger(last) || last < 1) return 0;
    return align(samples, footage, last);
  } catch {
    signal.throwIfAborted();
    return 0;
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}
