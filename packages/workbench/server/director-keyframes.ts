import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { trackAt, type DirectorScene, type EditRect, type JobPlan } from '../shared/types.ts';
import { stripApiSecrets } from './child-output.ts';
import type { ChildRunner } from './pipeline.ts';

type Input = { runner: ChildRunner; signal: AbortSignal; workDir: string; clip: string; plan: JobPlan; ffmpeg: string };
type Keyframe = NonNullable<DirectorScene['keyframes']>[number];
const width = 192, height = 108, pixels = width * height, rate = 12, limit = 8;

// A single bounded grayscale pass stays local. Never send the scan itself, even
// if decoding fails. Track recovery and temporally diverse samples still work.
async function scan({ runner, signal, workDir, clip, ffmpeg, plan }: Input) {
  if (!lstatSync(clip, { throwIfNoEntry: false })?.isFile()) return;
  const file = join(workDir, randomUUID() + '.gray');
  const count = Math.ceil(plan.referenceDurationSec * rate);
  if (!Number.isSafeInteger(count) || count < 3 || count * pixels > 8 * 1024 * 1024) return;
  try {
    const result = await runner(ffmpeg, ['-nostdin','-v','error','-xerror','-i',clip,'-map','0:v:0','-an','-sn','-dn',
      '-vf', 'fps=' + rate + ':round=up,scale=' + width + ':' + height + ',format=gray',
      '-frames:v',String(count),'-f','rawvideo',file], {
      cwd: workDir, signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
      env: stripApiSecrets(process.env, { includePopostHome: true }),
    });
    signal.throwIfAborted();
    const stat = lstatSync(file);
    if (!result.code && !result.stderr.trim() && stat.isFile() && stat.size <= count * pixels &&
        stat.size % pixels === 0) return readFileSync(file);
  } catch {
    signal.throwIfAborted();
  } finally {
    rmSync(file, { force:true });
  }
}

// Require a change on both sides of a moment in the same shot. Compensate
// for pans and flashes by subtracting the full-frame change from the upper
// body and its immediate sides, where a hand may enter or leave the face.
function motion(data: Buffer, frame: number, [x,y,w,h]: EditRect): number {
  const left = Math.max(0, Math.floor((x - w * .1) * width));
  const right = Math.min(width, Math.ceil((x + w * 1.1) * width));
  const top = Math.max(0, Math.floor(y * height));
  const bottom = Math.min(height, Math.ceil((y + h * .5) * height));
  const area = (bottom - top) * (right - left);
  if (area < 16) return 0;
  const change = (step: number) => {
    let total = 0, local = 0;
    for (let i = 0; i < pixels; i++) {
      const k = frame * pixels + i;
      const delta = Math.abs(data[k]! - data[k + step]!);
      total += delta;
      if (i >= top * width && i < bottom * width && i % width >= left && i % width < right) local += delta;
    }
    return local / area - total / pixels;
  };
  return Math.min(change(-pixels), change(pixels));
}

export async function selectKeyframes(input: Input, scenes: DirectorScene[]) {
  const indices = scenes.length <= limit ? scenes.map((_, i) => i)
    : Array.from({ length:limit }, (_, i) => Math.round(i * (scenes.length - 1) / (limit - 1)));
  const track = input.plan.editTrack;
  let budget = Math.min(limit, indices.reduce((n, i) => {
    const s = scenes[i]!;
    return n + Math.ceil((s.endSec - s.startSec) / 2);
  }, 0));
  const data = track?.fps && indices.length < limit ? await scan(input) : undefined;
  input.signal.throwIfAborted();
  for (const s of scenes) s.keyframes = [];
  const groups = indices.map(i => {
    const s = scenes[i]!;
    const frames = s.keyframes!;
    frames.push({ atSec:s.sampleSec, reason:'anchor' });
    const points = track?.points.filter(p => p.t >= s.startSec && p.t < s.endSec) ?? [];
    const candidates = points.flatMap((p,k) => {
      if (!p.box || p.cut || p.t - s.startSec < .1 || s.endSec - p.t < .1) return [];
      const recovery = !!p.recovered || p.reidentified !== undefined || k > 0 && !points[k-1]!.box;
      return [{ atSec:p.t, recovery, score:0 }];
    });
    if (data && track?.fps) {
      // The source-edit trim is CFR. fps:round=up samples the last source
      // frame at or before each scan tick. Score and send that exact frame,
      // not a nearby track sample. Round up to the browser's microsecond clock.
      const fps = track.fps;
      const time = (n: number) => Math.ceil(Math.floor(n * fps / rate) / fps * 1e6) / 1e6;
      for (let n = 1; n < data.length / pixels - 1; n++) {
        const atSec = time(n);
        if (time(n-1) < s.startSec || time(n+1) >= s.endSec ||
            atSec - s.startSec < .1 || s.endSec - atSec < .1) continue;
        const point = trackAt(track, atSec);
        if (!point?.box || point.cut) continue;
        const score = motion(data, n, point.box);
        if (score > 3) candidates.push({ atSec, recovery:false, score });
      }
    }
    // A burst in a short shot can require a second frame even if its
    // duration alone would only warrant a single representative image.
    const long = s.endSec - s.startSec > 2;
    if (!long && data && track?.fps && candidates.some(c => c.score > 3 || c.recovery)) {
      budget = Math.min(limit, budget + 1);
    }
    return { frames, candidates, long };
  });

  // Share the remaining budget across shots. Prefer distinct local peaks
  // and resumptions, then fill temporal gaps. Permit a close pair during
  // an intense short motion so the model also sees its approach or release.
  for (let remaining = budget - indices.length; remaining > 0; remaining--) {
    let best: { frames: Keyframe[]; key: Keyframe; priority: number; extra: boolean } | undefined;
    for (const { frames, candidates, long } of groups) {
      for (const { atSec, recovery, score } of candidates) {
        const distance = Math.min(...frames.map(f => Math.abs(f.atSec - atSec)));
        const active = score > 3;
        const pair = active && frames.length < 3 && frames.find(f => f.reason === 'motion' &&
          Math.abs(f.atSec - atSec) <= .4);
        if (distance < (pair ? .2 : .5)) continue;
        // If a later anchor shows the release, prefer the onset and vice versa.
        const bracket = pair && (pair.atSec - atSec) * (frames[0]!.atSec - pair.atSec) > 0;
        const priority = (recovery ? 10 : active ? score : 0) / frames.length +
          Math.min(3, distance) + (bracket ? 2 : 0);
        const extra = frames.length > 1 || !(long || recovery || active);
        if (!best || (extra !== best.extra ? !extra : priority > best.priority)) {
          best = { frames, key:{ atSec, reason:recovery ? 'recovery' : active ? 'motion' : 'coverage' }, priority, extra };
        }
      }
    }
    if (!best) break;
    best.frames.push(best.key);
  }
  for (const { frames } of groups) frames.sort((a,b) => a.atSec - b.atSec);
  return indices;
}
