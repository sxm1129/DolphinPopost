import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { detectTools } from '../config.ts';
import { defaultChildRunner } from '../pipeline.ts';
import { mapReferenceShots } from '../reference-shots.ts';
import { createRecipeForPreset } from '../../shared/recipe.ts';
import type { JobRecord } from '../../shared/types.ts';
import { effectiveSourceClipRel } from '../source-edit.ts';
import { localVision, readEvidence, stageSubjects, visualStamp } from '../vision.ts';
import { visualVerdict } from '../visual-review.ts';

const tools = detectTools(resolve(import.meta.dirname, '../../../..'));

it('resolves relative adapter settings before changing to the job directory', () => {
  const env = { POPOST_VISION_PYTHON: './.venv/bin/python', POPOST_VISION_MODEL: './models/clip' };
  expect(detectTools('.', env).vision).toEqual({ python: resolve('.venv/bin/python'), model: resolve('models/clip') });
  expect(detectTools('.', { ...env, POPOST_VISION_PYTHON: 'python3' }).vision?.python).toBe('python3');
  expect(detectTools('.', { HOME: '/home/creator', POPOST_VISION_MODEL: '~/models/clip', POPOST_VISION_PYTHON: '~/bin/python' }).vision)
    .toEqual({ python: resolve('/home/creator/bin/python'), model: resolve('/home/creator/models/clip') });
});

it('stages each paid segment before confirmation, respecting the chosen subject and excluding unrelated text', async () => {
  const plan = {
    ...mapReferenceShots({ format: 'popost-video-template', canvas: { fps: 30 }, shots: [{ frames: 540 }, { frames: 30 }] }, [], '茶', '16:9'),
    shotCount: 2, referenceDurationSec: 19, beats: [], anchorPrompt: '', hasSplitScreen: false,
  };
  const before = plan.shots.map(({ prompt: _, ...rest }) => rest);
  const signal = new AbortController().signal;
  const reader = localVision({ ...tools, vision: { python: 'python', model: 'local model' } }, '/work', async (cmd, args, opts) => {
    expect(cmd).toBe('python');
    expect(args[0]).toBe('-I');
    expect(opts?.env).toMatchObject({ HF_HUB_OFFLINE: '1', POPOST_VISION_MODEL: 'local model' });
    expect(opts?.env).not.toHaveProperty('MAAS_API_KEY');
    expect(JSON.parse(args[2]!)).toEqual({ windows: [
      { reference: { from: 0, to: 9 } }, { reference: { from: 9, to: 18 } }, { reference: { from: 18, to: 19 } },
    ] });
    return { code: 0, stderr: '', stdout: JSON.stringify([
      { index: 0, direction: 'left', subjectLabel: '车辆', action: '行走' },
      { index: 1, direction: 'right', action: 'do not copy me' },
      { index: 2, direction: 'unknown' },
    ]) };
  }, signal)!;
  expect(await stageSubjects(plan, reader, true, signal)).toBe(true);
  expect(plan.shots[0]!.prompt).toMatch(/指定人物图.*向左.*行走/);
  expect(plan.shots[0]!.prompt).not.toContain('车辆');
  expect(plan.shots[1]!.prompt).toContain('向右');
  expect(plan.shots[1]!.prompt).not.toContain('copy');
  expect(plan.shots[2]!.prompt).not.toContain('运动，不要镜像');
  expect(plan.shots.map(({ prompt: _, ...rest }) => rest)).toEqual(before);
});

it('propagates cancellation and discards local reader failures without leaking process output', async () => {
  const controller = new AbortController();
  const windows = [{ reference: { from: 0, to: 1 }, other: { from: 0, to: 1 } }];
  expect(await readEvidence(async () => { throw Error('private'); }, windows, controller.signal)).toBeUndefined();
  await expect(readEvidence(async () => {
    controller.abort();
    return [];
  }, windows, controller.signal)).rejects.toThrow();
});

it('stages the visible insert independently of the main anchor and uses only decoded in-window timestamps', async () => {
  const plan = {
    ...mapReferenceShots({ format: 'popost-video-template', canvas: { fps: 30 }, shots: [{ frames: 60 }, { frames: 60 }] }, [], '茶', '16:9'),
    shotCount: 2, referenceDurationSec: 4, beats: [], anchorPrompt: '', hasSplitScreen: false,
  };
  plan.shots.push({ id: 'insert', kind: 'broll', mode: 'cutaway', splitStartSec: 2, splitEndSec: 4,
    prompt: '展示。', seconds: 4, aspect: '16:9' });
  const original = plan.shots[1]!.prompt;
  const signal = new AbortController().signal;
  await stageSubjects(plan, async spans => spans.map((_, index) => ({ index, direction: 'up', subjectLabel: '花草' })), true, signal);
  expect(plan.shots[0]!.prompt).toContain('指定人物图');
  expect(plan.shots[1]!.prompt).toBe(original);
  expect(plan.shots[2]!.prompt).toMatch(/花草.*向上/);
  expect(plan.shots[2]!.prompt).not.toContain('指定人物图');
  const results = await readEvidence(async () => [{ index: 0, atSec: 1, outputAtSec: 7, phase: .5,
    direction: 'right', otherDirection: 'left', semantic: 1, subject: 1, reversed: false,
  }], [{ reference: { from: 0, to: 2 }, other: { from: 0, to: 2 } }], signal);
  expect(results?.[0]).toBeUndefined();
});

it('eliminates sub-frame windows at rounded and floating point boundaries before vision analysis', async () => {
  const plan = {
    ...mapReferenceShots({ format: 'popost-video-template', canvas: { fps: 30 }, shots: [{ frames: 70 }, { frames: 50 }] }, [], '茶', '16:9'),
    shotCount: 2, referenceDurationSec: 4, beats: [], anchorPrompt: '', hasSplitScreen: false,
  };
  plan.shots.push({ id: 'cut', kind: 'broll', mode: 'cutaway', splitStartSec: 2.33, splitEndSec: 4,
    prompt: '', seconds: 4, aspect: '16:9' });
  const windows: number[][] = [];
  await stageSubjects(plan, async spans => spans.map(({ reference: s }, index) => {
    windows.push([s.from, s.to]);
    return { index, direction: 'up' };
  }), false, new AbortController().signal);
  expect(windows).toEqual([[0, 70 / 30], [70 / 30, 4]]);
});

it.runIf(tools.vision && tools.ffmpegAvailable)('measures a moving foreground and its reversed and stationary controls offline', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-vision-'));
  try {
    mkdirSync(join(dir, 'inputs'));
    mkdirSync(join(dir, 'project/out'), { recursive: true });
    for (const [name, x] of [['inputs/ref-clip.mp4', '10+100*t'], ['project/out/final.mp4', '210-100*t']] as const) {
      execFileSync(tools.ffmpegBin, ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'color=gray:s=320x180:d=4:r=24',
        '-f', 'lavfi', '-i', 'color=red:s=80x80:d=4:r=24', '-filter_complex',
        `[0:v][1:v]overlay=x='if(lt(t,2),${x},120)':y=50`, '-c:v', 'libx264', join(dir, name)]);
    }
    const signal = new AbortController().signal;
    const reader = localVision(tools, dir, defaultChildRunner, signal)!;
    const rows = await readEvidence(reader, [0, 2].map(from => ({
      reference: { from, to: from + 2 }, other: { from, to: from + 2 },
    })), signal);
    expect(rows?.[0]).toMatchObject({ direction: 'right', otherDirection: 'left' });
    expect(rows?.[0]?.reversed).toBe(true);
    expect(rows?.[1]).toMatchObject({ direction: 'still', otherDirection: 'still' });
    expect(rows?.[1]?.semantic).toBeGreaterThan(.98);
    expect(rows?.[1]?.subject).toBeGreaterThan(.98);
    expect(rows?.[1]?.temporal).toBeUndefined();
    expect(rows?.[0]?.atSec).toBeDefined();
    expect(rows?.[0]?.outputAtSec).toBeDefined();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 190_000);

it.runIf(tools.vision && tools.ffmpegAvailable)('distinguishes temporal agreement, a freeze, an off-grid substitution and a mirror', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-temporal-'));
  try {
    mkdirSync(join(dir, 'inputs'));
    mkdirSync(join(dir, 'project/out'), { recursive: true });
    const ref = join(dir, 'inputs/ref-clip.mp4');
    execFileSync(tools.ffmpegBin, ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i',
      'testsrc2=s=320x180:r=24:d=6', '-c:v', 'libx264', ref]);
    execFileSync(tools.ffmpegBin, ['-nostdin', '-v', 'error', '-i', ref, '-filter_complex',
      "[0:v]split=3[a][b][c];[c]hflip[m];[a][b]freezeframes=first=36:last=71:replace=48," +
      "drawbox=color=blue:t=fill:enable='between(n,92,96)'[d];[d][m]overlay=enable='gte(t,4.5)'",
      '-c:v', 'libx264', join(dir, 'project/out/final.mp4')]);
    const signal = new AbortController().signal;
    const reader = localVision(tools, dir, defaultChildRunner, signal)!;
    const rows = await readEvidence(reader, [0, 1.5, 3, 4.5].map(from => ({
      reference: { from, to: from + 1.5 }, other: { from, to: from + 1.5 },
    })), signal);
    expect(rows?.[0]?.temporal).toBe('aligned');
    expect(rows?.[1]?.temporal).toBe('frozen');
    expect(rows?.[2]?.outputAtSec).toBeGreaterThanOrEqual(3 + 20/24);
    expect(rows?.[2]?.outputAtSec).toBeLessThan(3 + 25/24);
    expect(rows?.[2]?.semantic).toBeLessThan(.87);
    expect(rows?.[2]?.pairedOutputAtSec).toBeGreaterThanOrEqual(3 + 20/24);
    expect(rows?.[2]?.pairedAtSec).toBeLessThan(3 + 25/24);
    expect(rows?.[3]?.temporal).toBe('mirrored');
    expect(rows?.[3]?.reversed).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 190_000);

it.runIf(tools.vision)('measures continuous lag on the original clock and rejects ambiguous pairs and static evidence', () => {
  const result = execFileSync(tools.vision!.python, ['-I', '-c', [
    'import runpy, sys, numpy as np, json',
    'r = runpy.run_path(sys.argv[1])',
    'img = np.random.default_rng(14).integers(0, 255, (72, 128, 3), dtype=np.uint8)',
    'ref = [(i/20, np.roll(img, 4*i, axis=1)) for i in range(30)]',
    'late = [(i/20, ref[max(i-9, 0)][1]) for i in range(30)]',
    'flat = [(i/20, img) for i in range(30)]',
    'a = (0, .9, (10, 0, 38, 50))',
    'b = (3, .9, (4, 30, 60, 70))',
    'assert r["pair"]([a, b], "vehicle") and not r["pair"]([a, b, b], "vehicle")',
    'assert not r["pair"]([a, b], "item")',
    'assert r["direction"](np.array([[.7, .2], [.5, .2], [.2, .2]])) == "left"',
    'assert r["clock"](flat, flat) is None',
    'repeat = [(i/12, np.full_like(img, (i%2)*255)) for i in range(24)]',
    'assert r["clock"](repeat, repeat) is None',
    'timeline = [(i/12, f) for i, (_, f) in enumerate(ref)]',
    'stall = [(t, timeline[min(i,19)][1]) for i, (t, _) in enumerate(timeline)]',
    'assert r["clock"](timeline, stall)["interrupted"]',
    'assert not r["clock"](timeline, timeline)["interrupted"]',
    'ambiguous = timeline.copy()',
    'ambiguous[10] = (10/12, timeline[7][1])',
    'stuck = [(t, timeline[7 if i>=15 else i+int(i in (7,10))][1]) for i, (t, _) in enumerate(timeline)]',
    'assert r["clock"](ambiguous, stuck) is None',
    'assert not r["visible_item"]((a[2], (12, 25, 23, 46), 67))',
    'assert r["visible_item"]((a[2], b[2], 3))',
    'box = (0, 0, 100, 60)',
    'left = ((0, 0, 20, 60), box, 3)',
    'right = ((70, 0, 100, 60), box, 3)',
    'x, y = r["paired_crops"](img, left, img, right)',
    'assert np.array_equal(x[1], y[1]) and np.array_equal(x[2], img[:60, :100])',
    'assert np.array_equal(x[1][:,20:70], img[:60,20:70])',
    'assert r["paired_crops"](img, ((0,0,65,60), box, 3), img, right) is None',
    'assert r["reverted"](np.array([.55]*5), np.array([.84]*3+[.55]*2), np.array([.73]*3+[1]*2))',
    'print(json.dumps([r["clock"](ref, seq)["lag"] for seq in (ref, late)]))',
  ].join('\n'), join(tools.repoRoot, 'packages/workbench/tools/edit_regions.py')], { encoding: 'utf8' });
  expect(JSON.parse(result)).toEqual([0, .45]);
});

it.runIf(tools.vision)('never accepts an occluded pair via the whole frame even in automatic mode', async () => {
  const result = execFileSync(tools.vision!.python, ['-I', '-c', [
    'import runpy, sys, numpy as np, json',
    'regions = runpy.run_path(sys.argv[1])["Regions"]',
    'r = regions.__new__(regions)',
    'box = (3, .9, (0, 0, 100, 60))',
    'r.detect = lambda f: [(0, .9, (70, 0, 100, 60) if f.any() else (0, 0, 65, 60)), box]',
    'r.targets = {("vehicle", "object"): (None, None, 3, True)}',
    'times = list(range(5))',
    'frames = lambda n: [(i, np.full((72, 128, 3), n, dtype=np.uint8)) for i in times]',
    'print(json.dumps(r.inspect(dict(category="vehicle", target="object"), frames(0), frames(1), [], [], times, times, 5)))',
  ].join('\n'), join(tools.repoRoot, 'packages/workbench/tools/edit_regions.py')], { encoding: 'utf8' });
  const span = { from: 0, to: 5 };
  const window = { sourceEdit: true, reference: span, other: span,
    edit: { category: 'vehicle', target: 'object', protect: false } } as const;
  const rows = await readEvidence(async () => [JSON.parse(result), undefined].map((regions, index) => ({
    index, regions, subject: .92, semantic: .97, phase: .5, reversed: false, direction: 'left', otherDirection: 'left',
    editMatch: { before: .57, after: .97 },
  })), [window, window], new AbortController().signal);
  expect(visualVerdict(rows![0]!, true, true)).toMatchObject({ status: 'needs_review', reason: expect.stringContaining('遮挡') });
  expect(visualVerdict(rows![1]!, true, true).status).toBe('accepted');
});

it.runIf(tools.vision)('locates a portrait scene warning by its semantic sample, including an extra trajectory probe', () => {
  const result = execFileSync(tools.vision!.python, ['-I', '-B', '-c', `
import runpy, sys, numpy as np
sample = runpy.run_path(sys.argv[1])['review_sample']
subject = np.array([.56,.63,.68,.65,.66,.61])
semantic = np.array([.95,.96,.99,.88,.83,.79])
portrait = {'instance': {'portrait': {'available':True, 'firstConflictSec':.1}}}
assert sample(portrait, subject, semantic)==5
assert sample(portrait, subject[:-1], semantic[:-1])==4
assert sample({}, subject, semantic)==0
assert sample({'instance': {}}, subject, semantic)==0
print('ok')
`, join(tools.repoRoot, 'packages/workbench/tools/vision.py')], { encoding: 'utf8' });
  expect(result.trim()).toBe('ok');
}, 60_000);

it.runIf(tools.vision)('keeps repeated phases above the floor and the one-point edit boundary stable', () => {
  const result = execFileSync(tools.vision!.python, ['-I', '-c', [
    'import json, runpy, sys, numpy as np',
    'mean = runpy.run_path(sys.argv[1])["target_mean"]',
    'levels = [.9965500235557556, .49985000491142273, .8406500220298767, .8506500124931335]',
    'print(json.dumps([mean(np.array([x]*5 + [0], dtype=np.float32)) for x in levels]))',
  ].join('\n'), join(tools.repoRoot, 'packages/workbench/tools/vision.py')], { encoding: 'utf8' });
  expect(JSON.parse(result)).toEqual([.9966, .4999, .8407, .8507]);
}, 60_000);

it.runIf(tools.vision && tools.ffmpegAvailable)('keeps rounded cuts half-open on each clock and accepts the final frame at 2 fps', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-vision-cut-'));
  try {
    mkdirSync(join(dir, 'inputs'));
    mkdirSync(join(dir, 'project/out'), { recursive: true });
    const signal = new AbortController().signal;
    const reader = localVision(tools, dir, defaultChildRunner, signal)!;
    for (const [name, fps, frames] of [['inputs/ref-clip.mp4', 24, 10], ['project/out/final.mp4', 2, 1]] as const) {
      execFileSync(tools.ffmpegBin, ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', `color=red:s=160x90:r=${fps}:d=4`,
        '-vf', `drawbox=color=blue:t=fill:enable='gte(n,${frames})'`, '-c:v', 'libx264', join(dir, name)]);
    }
    execFileSync(tools.ffmpegBin, ['-nostdin', '-v', 'error', '-i', join(dir, 'project/out/final.mp4'),
      '-frames:v', '1', join(dir, 'inputs/target.png')]);
    const rows = await readEvidence(reader, [
      { reference: { from: 0, to: .42 }, other: { from: 0, to: .5 } },
      { reference: { from: .42, to: 4 }, other: { from: .5, to: 4 } },
      { reference: { from: .44, to: .45 }, other: { from: .5, to: 1 }, exactStart: true, exactEnd: true },
      { reference: { from: .42, to: .47 }, other: { from: .5, to: 1 }, exactStart: true, exactEnd: true },
      { reference: { from: 0, to: .42 }, other: { from: 0, to: .5 }, sourceEdit: true, useAnchor: true },
      { reference: { from: .42, to: 4 }, other: { from: 0, to: .5 }, sourceEdit: true, useAnchor: true },
    ], signal, 'inputs/target.png');
    expect(rows?.[0]?.editMatch).toBeUndefined();
    expect(rows?.[4]?.editMatch?.before).toBeGreaterThan(.99);
    expect(rows?.[4]?.editMatch?.after).toBeGreaterThan(.99);
    expect(rows?.[5]?.editMatch?.before).toBeLessThan(rows?.[5]?.editMatch?.after ?? 0);
    expect(rows?.[0]?.outputAtSec).toBe(0);
    expect(rows?.[0]?.atSec).toBeLessThan(10 / 24);
    expect(rows?.[0]?.semantic).toBeGreaterThan(.99);
    expect(rows?.[1]?.semantic).toBeGreaterThan(.99);
    expect(rows?.[2]).toBeUndefined();
    expect(rows?.[3]?.atSec).toBeCloseTo(11 / 24);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 190_000);

it('passes allowlisted effectiveSourceClipRel to vision.py, separates visualStamp, and rejects traversal paths', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-vision-src-'));
  try {
    mkdirSync(join(dir, 'inputs'));
    writeFileSync(join(dir, 'inputs/ref-clip.mp4'), 'same-size');
    writeFileSync(join(dir, 'inputs/ref-clip-clean.mp4'), 'same-size');
    const cleanRecipe = createRecipeForPreset('portrait_swap');
    cleanRecipe.captionErase.enabled = true;
    const origRecipe = createRecipeForPreset('portrait_swap');
    origRecipe.captionErase.enabled = false;
    const baseJob = {
      id: 'job-src', workDir: dir, status: 'plan_ready', topic: '', voiceMode: 'native_host',
      anchorStrategy: 'raw_original', trimStartSec: 0, trimEndSec: 2,
      createdAt: '', updatedAt: '', plan: null, assets: [],
    } as unknown as JobRecord;
    const cleanJob = { ...baseJob, recipe: cleanRecipe };
    const origJob = { ...baseJob, recipe: origRecipe };
    expect(effectiveSourceClipRel(cleanJob)).toBe('inputs/ref-clip-clean.mp4');
    expect(effectiveSourceClipRel(origJob)).toBe('inputs/ref-clip.mp4');
    expect(visualStamp(cleanJob)).not.toBe(visualStamp(origJob));

    const payloads: unknown[] = [];
    const signal = new AbortController().signal;
    const runner = async (_cmd: string, args: readonly string[]) => {
      payloads.push(JSON.parse(args[2]!));
      return { code: 0, stderr: '', stdout: '[]' };
    };
    const fakeTools = { ...tools, vision: { python: 'python', model: 'local model' } };
    await localVision(fakeTools, dir, runner, signal, false, effectiveSourceClipRel(cleanJob))!([{ reference: { from: 0, to: 1 } }]);
    await localVision(fakeTools, dir, runner, signal, false, effectiveSourceClipRel(origJob))!([{ reference: { from: 0, to: 1 } }]);
    expect(payloads).toEqual([
      { sourceClip: 'inputs/ref-clip-clean.mp4', windows: [{ reference: { from: 0, to: 1 } }] },
      { sourceClip: 'inputs/ref-clip.mp4', windows: [{ reference: { from: 0, to: 1 } }] },
    ]);

    for (const bad of ['../secret.mp4', '/etc/passwd', 'inputs/../inputs/ref-clip.mp4', 'inputs/ref-clip-clean.mp4.model.mp4', '']) {
      expect(() => localVision(fakeTools, dir, runner, signal, false, bad)).toThrow();
    }
    expect(payloads).toHaveLength(2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it.runIf(tools.vision)('validates sourceClip against the exact allowlist and fails closed before loading the model', () => {
  const script = join(tools.repoRoot, 'packages/workbench/tools/vision.py');
  const check = execFileSync(tools.vision!.python, ['-I', '-B', '-c', `
import runpy, sys
ns = runpy.run_path(sys.argv[1])
resolve_source_clip = ns['resolve_source_clip']
assert resolve_source_clip({}) == 'inputs/ref-clip.mp4'
assert resolve_source_clip({'sourceClip': 'inputs/ref-clip.mp4'}) == 'inputs/ref-clip.mp4'
assert resolve_source_clip({'sourceClip': 'inputs/ref-clip-clean.mp4'}) == 'inputs/ref-clip-clean.mp4'
for bad in ('../secret.mp4', '/etc/passwd', 'inputs/../inputs/ref-clip.mp4', 'inputs/other.mp4', '', None, 123, ['inputs/ref-clip-clean.mp4']):
    try:
        resolve_source_clip({'sourceClip': bad})
    except ValueError as err:
        assert 'invalid sourceClip' in str(err)
    else:
        raise AssertionError(f'expected ValueError for {bad!r}')
print('ok')
`, script], { encoding: 'utf8' });
  expect(check.trim()).toBe('ok');

  let failed = false;
  try {
    execFileSync(tools.vision!.python, ['-I', '-B', script, JSON.stringify({
      sourceClip: '../secret.mp4', windows: [{ reference: { from: 0, to: 1 } }],
    })], { encoding: 'utf8', stdio: 'pipe' });
  } catch (err) {
    failed = true;
    const stderr = String((err as { stderr?: string }).stderr ?? '');
    expect(stderr).toContain('invalid sourceClip');
  }
  expect(failed).toBe(true);
}, 60_000);

it.runIf(tools.vision)('threads validated sourceClip into both video_windows and ProtectionDetail and blocks symlink escapes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-vision-detail-'));
  const outside = mkdtempSync(join(tmpdir(), 'wb-vision-outside-'));
  try {
    mkdirSync(join(dir, 'inputs'));
    mkdirSync(join(dir, 'project/out'), { recursive: true });
    writeFileSync(join(dir, 'inputs/ref-clip.mp4'), 'orig');
    writeFileSync(join(dir, 'inputs/ref-clip-clean.mp4'), 'clean');
    writeFileSync(join(dir, 'inputs/anchor.png'), 'anchor');
    writeFileSync(join(outside, 'secret.mp4'), 'secret');
    const script = join(tools.repoRoot, 'packages/workbench/tools/vision.py');
    const output = execFileSync(tools.vision!.python, ['-I', '-B', '-c', `
import importlib.util, json, os, sys, types
import numpy as np, torch

cwd, script, outside_secret = sys.argv[1], sys.argv[2], sys.argv[3]
os.chdir(cwd)
spec = importlib.util.spec_from_file_location('vision_mod', script)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

class DummyModel:
    def get_text_features(self, **kw):
        return torch.ones((len(mod.SUBJECTS) + len(mod.ACTIONS), 4), dtype=torch.float32)
    def get_image_features(self, **kw):
        return torch.ones((len(kw['images']), 4), dtype=torch.float32)

class DummyProcessor:
    def __call__(self, text=None, images=None, **kw):
        return {'images': images} if images is not None else {'text': text}

seen = {'video': [], 'detail': []}
mod.local_model = lambda: (DummyModel(), DummyProcessor())
frame = np.zeros((32, 32, 3), dtype=np.uint8)
def fake_windows(file, *args):
    seen['video'].append(file)
    yield ([frame]*5, 'left', [0.0, 0.25, 0.5, 0.75, 0.9], [(0.0, frame)]*6, np.zeros((6, 2)))
mod.video_windows = fake_windows
mod.cv2.imdecode = lambda *a, **kw: np.zeros((32, 32, 3), dtype=np.uint8)

edit_regions = types.ModuleType('edit_regions')
edit_regions.MODEL = types.SimpleNamespace(is_file=lambda: True)
edit_regions.Regions = lambda *a, **kw: object()
instance_check = types.ModuleType('instance_check')
instance_check.inspect_track = lambda *a, **kw: {}
protection_detail = types.ModuleType('protection_detail')
class FakeDetail:
    def __init__(self, paths, *a, **kw):
        seen['detail'].append(list(paths))
    def summary(self):
        return {}
protection_detail.ProtectionDetail = FakeDetail
scene_context = types.ModuleType('scene_context')
scene_context.measure_scene = lambda *a, **kw: None
sys.modules.update({
    'edit_regions': edit_regions,
    'instance_check': instance_check,
    'protection_detail': protection_detail,
    'scene_context': scene_context,
})

req = {
    'sourceClip': 'inputs/ref-clip-clean.mp4',
    'anchor': 'inputs/anchor.png',
    'track': {'label': 0, 'points': []},
    'windows': [{
        'reference': {'from': 0, 'to': 1},
        'other': {'from': 0, 'to': 1},
        'useAnchor': True,
        'sourceEdit': True,
        'edit': {'target': 'person', 'category': 'person', 'protect': True},
    }],
}
mod.inspect(req)
os.remove('inputs/ref-clip-clean.mp4')
os.symlink(outside_secret, 'inputs/ref-clip-clean.mp4')
blocked = False
try:
    mod.inspect(req)
except ValueError as err:
    blocked = 'invalid sourceClip' in str(err)
assert blocked, 'expected symlink escape to be rejected'
print(json.dumps(seen))
`, dir, script, join(outside, 'secret.mp4')], { encoding: 'utf8' });
    expect(JSON.parse(output)).toEqual({
      video: ['inputs/ref-clip-clean.mp4', 'project/out/final.mp4'],
      detail: [['inputs/ref-clip-clean.mp4', 'project/out/final.mp4']],
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
}, 60_000);

it.runIf(tools.vision && tools.ffmpegAvailable)('diffs against inputs/ref-clip-clean.mp4 when caption erase is active and ref-clip.mp4 otherwise', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-vision-clean-'));
  try {
    mkdirSync(join(dir, 'inputs'));
    mkdirSync(join(dir, 'project/out'), { recursive: true });
    for (const [name, x] of [
      ['inputs/ref-clip.mp4', '10+100*t'],
      ['inputs/ref-clip-clean.mp4', '210-100*t'],
      ['project/out/final.mp4', '210-100*t'],
    ] as const) {
      execFileSync(tools.ffmpegBin, ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'color=gray:s=320x180:d=2:r=24',
        '-f', 'lavfi', '-i', 'color=red:s=80x80:d=2:r=24', '-filter_complex',
        `[0:v][1:v]overlay=x='${x}':y=50`, '-c:v', 'libx264', join(dir, name)]);
    }
    const baseJob = { workDir: dir } as Pick<JobRecord, 'workDir' | 'recipe'>;
    const cleanRecipe = createRecipeForPreset('portrait_swap');
    cleanRecipe.captionErase.enabled = true;
    const origRecipe = createRecipeForPreset('portrait_swap');
    origRecipe.captionErase.enabled = false;
    const signal = new AbortController().signal;
    const windows = [{ reference: { from: 0, to: 2 }, other: { from: 0, to: 2 } }];

    const cleanReader = localVision(tools, dir, defaultChildRunner, signal, false,
      effectiveSourceClipRel({ ...baseJob, recipe: cleanRecipe }))!;
    const cleanRows = await readEvidence(cleanReader, windows, signal);
    expect(cleanRows?.[0]).toMatchObject({ direction: 'left', otherDirection: 'left', reversed: false });
    expect(cleanRows?.[0]?.semantic).toBeGreaterThan(.98);
    expect(cleanRows?.[0]?.subject).toBeGreaterThan(.98);

    const origReader = localVision(tools, dir, defaultChildRunner, signal, false,
      effectiveSourceClipRel({ ...baseJob, recipe: origRecipe }))!;
    const origRows = await readEvidence(origReader, windows, signal);
    expect(origRows?.[0]).toMatchObject({ direction: 'right', otherDirection: 'left', reversed: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 190_000);
