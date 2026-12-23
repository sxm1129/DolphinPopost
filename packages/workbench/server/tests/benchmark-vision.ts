// Local calibration with DAVIS 2017 TrainVal (480p), using the installed offline model.
// node --experimental-strip-types packages/workbench/server/tests/benchmark-vision.ts /path/to/DAVIS train
// Freeze the policy before using val. Each case is a controlled edit of filmed material.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { QUALITY_POLICY_VERSION } from '../../shared/types.ts';
import { stripApiSecrets } from '../child-output.ts';
import { detectTools } from '../config.ts';
import { defaultChildRunner } from '../pipeline.ts';
import { localVision, readEvidence } from '../vision.ts';
import { visualVerdict } from '../visual-review.ts';

const [root, split] = process.argv.slice(2);
if (!root || (split !== 'train' && split !== 'val')) throw Error('Expected DAVIS directory and train or val');
const tools = detectTools(resolve(import.meta.dirname, '../../../..'));
if (!tools.ffmpegAvailable || !tools.vision) throw Error('FFmpeg and local vision are required');
const ids = (await readFile(join(root, 'ImageSets/2017', split + '.txt'), 'utf8')).trim().split(/\s+/).sort();
if (ids.length !== (split === 'train' ? 60 : 30) || new Set(ids).size !== ids.length ||
    ids.some(id => !/^[a-z0-9-]+$/.test(id))) throw Error('Invalid DAVIS 2017 split');

const sequences = await Promise.all(ids.map(async id => {
  const folder = join(root, 'JPEGImages/480p', id);
  const files = (await readdir(folder)).filter(f => /^\d+\.jpg$/.test(f)).sort();
  if (files.length < 2) throw Error('Missing video frames for ' + id);
  const offset = Math.max(0, Math.floor((files.length - 40) / 2));
  return Array.from({ length: 40 }, (_, i) => join(folder, files[offset + Math.floor(i * Math.min(files.length, 40) / 40)]!));
}));

const positive = ['grade', 'shift'] as const;
const negative = ['reverse', 'freeze', 'different', 'insert', 'flash', 'mirror'] as const;
type Variant = typeof positive[number] | typeof negative[number] | 'source';
const partner = (i: number) => (i + ids.length / 2 - 1) % ids.length;

async function* frames(variant: Variant) {
  for (const [i, seq] of sequences.entries()) {
    for (let f = 0; f < 36; f++) {
      const different = variant === 'different' || (variant === 'insert' && f >= 15 && f <= 21) ||
        (variant === 'flash' && f >= 20 && f <= 24);
      const index = variant === 'shift' ? f + 3 : variant === 'reverse' ? 35 - f : variant === 'freeze' ? 18 : f;
      yield await readFile((different ? sequences[partner(i)]! : seq)[index]!);
    }
  }
}

async function encode(variant: Variant, file: string) {
  const filter = variant === 'source' ? 'scale=640:360' : variant === 'grade'
    ? 'scale=512:288,crop=480:270,eq=brightness=0.035:saturation=0.88'
    : variant === 'mirror' ? 'hflip,scale=480:270' : 'scale=480:270';
  const child = spawn(tools.ffmpegBin, ['-y', '-v', 'error', '-f', 'image2pipe', '-framerate', '24', '-c:v', 'mjpeg',
    '-i', 'pipe:0', '-vf', filter + ',setsar=1', '-g', '36', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-threads', '4',
    '-preset', 'veryfast', '-crf', variant === 'source' ? '17' : '26', file],
  { stdio: ['pipe', 'ignore', 'inherit'], env: stripApiSecrets(process.env, { includePopostHome: true }) });
  const [[code]] = await Promise.all([once(child, 'close'), pipeline(frames(variant), child.stdin)]);
  if (code !== 0) throw Error('Encoding failed for ' + variant);
}

const dir = await mkdtemp(join(tmpdir(), 'popost-davis-'));
try {
  const signal = new AbortController().signal;
  const reader = localVision(tools, dir, defaultChildRunner, signal)!;
  const windows = ids.map((_, i) => {
    const span = { from: i * 1.5, to: (i + 1) * 1.5 };
    return { reference: span, other: span };
  });
  await mkdir(join(dir, 'inputs'));
  await mkdir(join(dir, 'project/out'), { recursive: true });
  await encode('source', join(dir, 'inputs/ref-clip.mp4'));
  for (const variant of [...positive, ...negative]) {
    await encode(variant, join(dir, 'project/out/final.mp4'));
    const rows = await readEvidence(reader, windows, signal);
    if (!rows || rows.some(row => !row)) throw Error('Incomplete measurements for ' + variant);
    const expected = variant === 'grade' || variant === 'shift' ? 'accepted' : 'needs_iteration';
    const samples = rows.map((row, i) => ({
      id: ids[i], alternate: ['different', 'insert', 'flash'].includes(variant) ? ids[partner(i)] : undefined,
      ...row, status: visualVerdict(row!, false).status,
    }));
    const review = samples.filter(r => r.status === 'needs_review').length;
    const correct = samples.filter(r => r.status === expected).length;
    console.log(JSON.stringify({ policy: QUALITY_POLICY_VERSION, split, variant, expected, correct,
      review, wrong: ids.length - review - correct, samples }));
  }
} finally {
  await rm(dir, { recursive: true, force: true });
}
