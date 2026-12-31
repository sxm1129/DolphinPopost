import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createRecipeForPreset } from '../../shared/recipe.ts';
import type { EditTrack, JobRecord } from '../../shared/types.ts';
import { detectTools } from '../config.ts';
import type { FidelityComparison } from '../fidelity.ts';
import { defaultChildRunner, type ChildRunner } from '../pipeline.ts';
import { selectTopStableProductFrames } from '../product-ocr.ts';
import { assessQuality } from '../quality.ts';
import { visualStamp } from '../vision.ts';
import { inspectVisual, measureVisual } from '../visual-review.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const { ffmpegBin, ffmpegAvailable } = detectTools(join(import.meta.dirname, '../../../..'));
const ok = (data: object) => ({ code: 0, stderr: '', stdout: JSON.stringify({ ok: true, ...data }) });
const reviewed = { deliverable: true, review: { unseen: [], worstUnseen: [], compared: true } };
const match = { subject: 0.75, semantic: 0.97, direction: 'right', otherDirection: 'right', phase: 0.5, reversed: false };
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function makeProductJob(workDir: string, opts?: { multiLayer?: boolean; withPortrait?: boolean }) {
  mkdirSync(join(workDir, 'inputs/layers'), { recursive: true });
  mkdirSync(join(workDir, 'project/out'), { recursive: true });
  writeFileSync(join(workDir, 'inputs/ref-clip.mp4'), 'clip');
  writeFileSync(join(workDir, 'project/out/final.mp4'), 'render');
  writeFileSync(join(workDir, 'inputs/layers/person.png'), TINY_PNG);
  writeFileSync(join(workDir, 'inputs/layers/prod-front.png'), TINY_PNG);
  writeFileSync(join(workDir, 'inputs/layers/prod-side.png'), TINY_PNG);

  const track: EditTrack = {
    label: 1,
    fps: 4,
    points: [
      { t: 0.0, box: [0.1, 0.1, 0.4, 0.4], others: [] },
      { t: 0.25, box: [0.4, 0.1, 0.4, 0.4], others: [] },
      { t: 0.5, box: [0.4, 0.1, 0.4, 0.4], others: [] },
      { t: 0.75, box: [0.4, 0.1, 0.4, 0.4], others: [] },
      { t: 1.0, box: [0.1, 0.2, 0.2, 0.2], others: [] },
      { t: 1.25, box: [0.1, 0.2, 0.2, 0.2], others: [] },
    ],
  };
  const personTrack: EditTrack = {
    label: 0,
    fps: 4,
    ...(opts?.withPortrait ? { segmentation: 'sam2' as const } : {}),
    points: track.points.map((p) => ({ ...p, box: [0.0, 0.0, 0.3, 0.9] })),
  };
  const recipe = createRecipeForPreset(opts?.multiLayer ? 'portrait_and_product' : 'product_swap');
  if (opts?.multiLayer) {
    recipe.layers[0]!.refAssetIds = ['person-1'];
    recipe.layers[1]!.refAssetIds = ['prod-1', 'prod-2'];
  } else {
    recipe.layers[0]!.refAssetIds = ['prod-1', 'prod-2'];
  }
  const assetBase = { jobId: 'j', filename: 'f.png', mime: 'image/png', sizeBytes: TINY_PNG.length, url: '', createdAt: '' };
  const job: JobRecord = {
    id: 'j',
    title: 'product-ocr',
    status: 'rendering',
    stage: 'render',
    autoRun: false,
    voiceMode: 'native_host',
    refVideoDurationSec: 2,
    refAudioText: '',
    result: null,
    estimate: null,
    errorMessage: null,
    workDir,
    createdAt: '',
    updatedAt: '',
    models: { llm: '', image: '', video: '', tts: '', videoResolution: '720P' },
    topic: '换品',
    anchorStrategy: 'source_edit',
    trimStartSec: 0,
    trimEndSec: 2,
    editTarget: opts?.multiLayer ? 'person' : 'object',
    editBox: { assetId: 'clip', atSec: 0.5, x: 0.4, y: 0.1, w: 0.4, h: 0.4 },
    assets: [
      { ...assetBase, id: 'clip', role: 'ref_clip', filename: 'ref-clip.mp4', mime: 'video/mp4', relPath: 'inputs/ref-clip.mp4' },
      { ...assetBase, id: 'person-1', role: opts?.multiLayer ? 'layer_ref_image' : 'person_image', relPath: 'inputs/layers/person.png' },
      { ...assetBase, id: 'prod-1', role: 'layer_ref_image', relPath: 'inputs/layers/prod-front.png' },
      { ...assetBase, id: 'prod-2', role: 'layer_ref_image', relPath: 'inputs/layers/prod-side.png' },
    ],
    recipe,
    plan: {
      planVersion: '1',
      shotCount: 1,
      referenceDurationSec: 2,
      hasSplitScreen: false,
      anchorPrompt: '',
      beats: [],
      editInputKey: 'bound',
      ...(opts?.withPortrait ? { portraitEdit: true as const } : {}),
      editTrack: opts?.multiLayer ? personTrack : track,
      layerTracks: opts?.multiLayer
        ? { [recipe.layers[0]!.id]: personTrack, [recipe.layers[1]!.id]: track }
        : { [recipe.layers[0]!.id]: track },
      shots: [{
        id: 'source-edit',
        kind: 'host_talk',
        seconds: 2,
        aspect: '9:16',
        prompt: opts?.multiLayer ? '只换人物' : '只换商品',
        timelineStartSec: 0,
        timelineEndSec: 2,
      }],
    },
  };
  return { job, track, personTrack };
}

function makeCompare(): FidelityComparison {
  return {
    shots: [{
      shot: 1,
      score: 0.9,
      paired: 'cuts',
      by: 'picture',
      at: { other: 1 },
      reference: { from: 0, to: 2 },
      other: { from: 0, to: 2 },
      scores: { picture: 0.9, colour: 0.9, motion: 0.9 },
      motionEvents: { reference: 1, other: 1, matched: 1, missed: [] },
    }],
  } as unknown as FidelityComparison;
}

function makeBaseInstance(opts?: { aspectDrift?: number; withPortrait?: boolean }) {
  return {
    total: 6,
    tracked: 6,
    samples: 6,
    before: 0.4,
    after: 0.85,
    improved: 0.9,
    changed: 0.6,
    others: 0,
    collateral: 0,
    outside: 0.001,
    targetFound: true,
    interrupted: false,
    ...(opts?.withPortrait
      ? {
          segmentation: 'sam2' as const,
          reidentified: 0,
          portrait: { available: true, comparable: 6, matched: 6, conflicts: 0, before: 0.1, after: 0.65 },
        }
      : {}),
    product: {
      available: false,
      matchedRatio: 0,
      missingKeywords: [] as string[],
      ...(opts?.aspectDrift !== undefined ? { aspectDrift: opts.aspectDrift } : {}),
    },
  };
}

function makeFakeOcrRunner(
  handler: (items: Array<{ frame: number; file: string }>) => Array<{ frame: number; lines: Array<{ text: string; confidence: number }> }>,
  seen: { lists: Array<Array<{ frame: number; file: string }>>; crops: string[] },
): ChildRunner {
  return async (cmd, args) => {
    if (cmd === 'ffmpeg') {
      const cropOut = args.at(-1)!;
      seen.crops.push(cropOut);
      writeFileSync(cropOut, TINY_PNG);
      return { code: 0, stdout: '', stderr: '' };
    }
    if (cmd === 'fake-ocr') {
      const listPath = args[0]!;
      const outPath = args[1]!;
      const items = JSON.parse(readFileSync(listPath, 'utf8')) as Array<{ frame: number; file: string }>;
      seen.lists.push(items);
      writeFileSync(outPath, JSON.stringify(handler(items)), 'utf8');
      return { code: 0, stdout: '', stderr: '' };
    }
    const sub = args[2];
    if (sub === 'compare') {
      return ok({
        ...reviewed,
        composite: 0.96,
        dimensions: {
          structure: { score: 1, n: 1, detail: { reference: 1, other: 1, paired: 1, offset: 0 } },
          transitions: { score: 1, n: 1 },
          motion: { score: 0.9, n: 1, detail: { reference: 1, other: 1 } },
          camera: { score: 0, n: 0 },
          picture: { score: 0.9, n: 48 },
          colour: { score: 0.9, n: 1 },
          rhythm: { score: 1, n: 48 },
        },
        shots: makeCompare().shots,
      });
    }
    return ok(reviewed);
  };
}

describe('product-ocr multi-layer packaging text preservation QA', () => {
  it('selects Top-2 sharpest frames by boxArea / (1 + centerVelocity) and respects cut boundaries', () => {
    const track: EditTrack = {
      label: 1,
      fps: 4,
      points: [
        { t: 0.0, box: [0.05, 0.1, 0.4, 0.4], others: [] },
        { t: 0.25, box: [0.4, 0.1, 0.4, 0.4], others: [] },
        { t: 0.5, box: [0.4, 0.1, 0.4, 0.4], others: [] },
        { t: 0.75, box: [0.4, 0.1, 0.4, 0.4], others: [] },
        { t: 1.0, box: [0.1, 0.1, 0.1, 0.1], others: [], cut: true },
        { t: 1.25, box: [0.1, 0.1, 0.1, 0.1], others: [] },
      ],
    };
    const top2 = selectTopStableProductFrames(track, { reference: { from: 0, to: 1.5 }, other: { from: 0, to: 1.5 } }, 2);
    expect(top2.map((s) => s.t)).toEqual([0.5, 0.75]);
    expect(top2[0]!.centerVelocity).toBe(0);
    expect(top2[0]!.boxArea).toBeCloseTo(0.16, 6);
  });

  it('path 1: preserves text across 1-3 ref angles and Top-2 steady frames while retaining aspectDrift', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wb-prod-ocr-ok-'));
    dirs.push(dir);
    const { job } = makeProductJob(dir);
    const seen = { lists: [] as Array<Array<{ frame: number; file: string }>>, crops: [] as string[] };
    const runner = makeFakeOcrRunner(
      (items) =>
        items.map((item) => {
          if (item.file.endsWith('prod-front.png')) return { frame: item.frame, lines: [{ text: 'POPOST', confidence: 0.96 }] };
          if (item.file.endsWith('prod-side.png')) return { frame: item.frame, lines: [{ text: '礼盒', confidence: 0.92 }, { text: 'noise', confidence: 0.2 }] };
          return { frame: item.frame, lines: [{ text: 'POPOST 礼盒', confidence: 0.91 }] };
        }),
      seen,
    );
    const measured = await measureVisual(
      job,
      makeCompare(),
      async () => [{ index: 0, ...match, editMatch: { before: 0.4, after: 0.9 }, instance: makeBaseInstance({ aspectDrift: 0.12 }) }],
      new AbortController().signal,
      { ocrCmd: 'fake-ocr', ffmpegBin: 'ffmpeg', runner, env: {} },
    );
    expect(seen.crops).toHaveLength(2);
    expect(seen.lists).toHaveLength(1);
    const listedFiles = seen.lists[0]!.map((i) => i.file);
    expect(listedFiles.some((f) => f.endsWith('prod-front.png'))).toBe(true);
    expect(listedFiles.some((f) => f.endsWith('prod-side.png'))).toBe(true);
    expect(listedFiles.some((f) => f.endsWith('person.png'))).toBe(false);
    expect(measured.evidence[0]![0]!.row.instance?.product).toEqual({
      available: true,
      matchedRatio: 1,
      missingKeywords: [],
      aspectDrift: 0.12,
    });
    expect(measured.evidence[0]![0]!.verdict.status).toBe('accepted');
  });

  it('path 2: mirrored text TSOPOP vs POPOST triggers needs_review with canApprove=true (non-blocking)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wb-prod-ocr-mirror-'));
    dirs.push(dir);
    const { job } = makeProductJob(dir);
    const seen = { lists: [] as Array<Array<{ frame: number; file: string }>>, crops: [] as string[] };
    const runner = makeFakeOcrRunner(
      (items) =>
        items.map((item) => {
          if (item.file.endsWith('prod-front.png')) return { frame: item.frame, lines: [{ text: 'POPOST', confidence: 0.97 }] };
          if (item.file.endsWith('prod-side.png')) return { frame: item.frame, lines: [] };
          return { frame: item.frame, lines: [{ text: 'TSOPOP', confidence: 0.95 }] };
        }),
      seen,
    );
    const { quality } = await assessQuality({
      job,
      cliPath: 'cli',
      durationSec: 2,
      env: { POPOST_OCR_CMD: 'fake-ocr', POPOST_FFMPEG: 'ffmpeg' },
      signal: new AbortController().signal,
      runner,
      vision: async () => [{ index: 0, ...match, editMatch: { before: 0.4, after: 0.9 }, instance: makeBaseInstance({ aspectDrift: 0.08 }) }],
    });
    expect(quality.status).toBe('needs_review');
    expect(quality.canApprove).toBe(true);
    expect(quality.shots?.[0]?.visual?.[0]?.instance?.product).toEqual({
      available: true,
      matchedRatio: 0,
      missingKeywords: ['popost'],
      aspectDrift: 0.08,
    });
    expect(quality.issues.some((i) => i.provenance === 'product' && i.reason.includes('商品包装'))).toBe(true);
  });

  it('path 3: missing POPOST_OCR_CMD and OCR failure/malformed output degrade to available=false keeping aspectDrift', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wb-prod-ocr-missing-'));
    dirs.push(dir);
    const { job } = makeProductJob(dir);
    const noOcr = await measureVisual(
      job,
      makeCompare(),
      async () => [{ index: 0, ...match, editMatch: { before: 0.4, after: 0.9 }, instance: makeBaseInstance({ aspectDrift: 0.3 }) }],
      new AbortController().signal,
      { ffmpegBin: 'ffmpeg', env: {} },
    );
    expect(noOcr.evidence[0]![0]!.row.instance?.product).toEqual({
      available: false,
      matchedRatio: 0,
      missingKeywords: [],
      aspectDrift: 0.3,
    });
    expect(noOcr.evidence[0]![0]!.verdict.reason).not.toContain('商品包装');
    expect(noOcr.evidence[0]![0]!.verdict.reason).toContain('商品比例');

    const failRunner: ChildRunner = async (cmd, args) => {
      if (cmd === 'ffmpeg') {
        writeFileSync(args.at(-1)!, TINY_PNG);
        return { code: 0, stdout: '', stderr: '' };
      }
      return { code: 1, stdout: '', stderr: 'ocr crashed' };
    };
    const failedOcr = await measureVisual(
      job,
      makeCompare(),
      async () => [{ index: 0, ...match, editMatch: { before: 0.4, after: 0.9 }, instance: makeBaseInstance({ aspectDrift: 0.25 }) }],
      new AbortController().signal,
      { ocrCmd: 'fake-ocr', ffmpegBin: 'ffmpeg', runner: failRunner, env: {} },
    );
    expect(failedOcr.evidence[0]![0]!.row.instance?.product).toEqual({
      available: false,
      matchedRatio: 0,
      missingKeywords: [],
      aspectDrift: 0.25,
    });
    expect(failedOcr.evidence[0]![0]!.verdict.reason).not.toContain('商品包装');

    // Malformed JSON output from OCR degrades cleanly.
    const badJsonRunner: ChildRunner = async (cmd, args) => {
      if (cmd === 'ffmpeg') {
        writeFileSync(args.at(-1)!, TINY_PNG);
        return { code: 0, stdout: '', stderr: '' };
      }
      writeFileSync(args[1]!, '{bad-json');
      return { code: 0, stdout: '', stderr: '' };
    };
    const badJson = await measureVisual(
      job,
      makeCompare(),
      async () => [{ index: 0, ...match, editMatch: { before: 0.4, after: 0.9 }, instance: makeBaseInstance({ aspectDrift: 0.28 }) }],
      new AbortController().signal,
      { ocrCmd: 'fake-ocr', ffmpegBin: 'ffmpeg', runner: badJsonRunner, env: {} },
    );
    expect(badJson.evidence[0]![0]!.row.instance?.product).toEqual({
      available: false,
      matchedRatio: 0,
      missingKeywords: [],
      aspectDrift: 0.28,
    });

    // Timeout rejection while caller signal remains unaborted degrades cleanly.
    const timeoutRunner: ChildRunner = async (cmd, args) => {
      if (cmd === 'ffmpeg') {
        writeFileSync(args.at(-1)!, TINY_PNG);
        return { code: 0, stdout: '', stderr: '' };
      }
      throw new DOMException('timed out', 'TimeoutError');
    };
    const timedOut = await measureVisual(
      job,
      makeCompare(),
      async () => [{ index: 0, ...match, editMatch: { before: 0.4, after: 0.9 }, instance: makeBaseInstance({ aspectDrift: 0.24 }) }],
      new AbortController().signal,
      { ocrCmd: 'fake-ocr', ffmpegBin: 'ffmpeg', runner: timeoutRunner, env: {} },
    );
    expect(timedOut.evidence[0]![0]!.row.instance?.product).toEqual({
      available: false,
      matchedRatio: 0,
      missingKeywords: [],
      aspectDrift: 0.24,
    });

    // Windows cmd.exe /d /c wrapper with metacharacter temp dir degrades without throwing.
    const metaTmp = join(dir, 'tmp (corp)');
    mkdirSync(metaTmp, { recursive: true });
    const prevTmp = process.env.TMPDIR;
    const prevTemp = process.env.TEMP;
    const prevTmpWin = process.env.TMP;
    process.env.TMPDIR = metaTmp;
    process.env.TEMP = metaTmp;
    process.env.TMP = metaTmp;
    try {
      const cmdSpawned: string[] = [];
      const winSafeRunner: ChildRunner = async (cmd, args) => {
        if (cmd === 'ffmpeg') {
          writeFileSync(args.at(-1)!, TINY_PNG);
          return { code: 0, stdout: '', stderr: '' };
        }
        cmdSpawned.push(cmd);
        return { code: 0, stdout: '', stderr: '' };
      };
      const winMeta = await measureVisual(
        job,
        makeCompare(),
        async () => [{ index: 0, ...match, editMatch: { before: 0.4, after: 0.9 }, instance: makeBaseInstance({ aspectDrift: 0.11 }) }],
        new AbortController().signal,
        { ocrCmd: 'CMD.EXE /D /C C:\\fake\\ocr.cmd', ffmpegBin: 'ffmpeg', runner: winSafeRunner, env: {} },
      );
      expect(cmdSpawned).toEqual([]);
      expect(winMeta.evidence[0]![0]!.row.instance?.product).toEqual({
        available: false,
        matchedRatio: 0,
        missingKeywords: [],
        aspectDrift: 0.11,
      });
    } finally {
      if (prevTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = prevTmp;
      if (prevTemp === undefined) delete process.env.TEMP;
      else process.env.TEMP = prevTemp;
      if (prevTmpWin === undefined) delete process.env.TMP;
      else process.env.TMP = prevTmpWin;
    }
  });

  it('keeps provenance: product isolated from mixed portrait/sample failures and updates visualStamp on layerTracks/layer edits', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wb-prod-ocr-prov-'));
    dirs.push(dir);
    const { job } = makeProductJob(dir, { multiLayer: true, withPortrait: true });
    const seen = { lists: [] as Array<Array<{ frame: number; file: string }>>, crops: [] as string[] };
    const runner = makeFakeOcrRunner(
      (items) =>
        items.map((item) => {
          if (item.file.endsWith('prod-front.png')) return { frame: item.frame, lines: [{ text: 'POPOST', confidence: 0.97 }] };
          if (item.file.endsWith('prod-side.png')) return { frame: item.frame, lines: [] };
          return { frame: item.frame, lines: [{ text: 'TSOPOP', confidence: 0.95 }] };
        }),
      seen,
    );
    const inst = {
      ...makeBaseInstance({ withPortrait: true, aspectDrift: 0.05 }),
      changed: 0.01,
      portrait: { available: false, comparable: 0, matched: 0, conflicts: 0, before: 0, after: 0 },
    };
    const measured = await measureVisual(
      job,
      makeCompare(),
      async () => [{ index: 0, ...match, editMatch: { before: 0.4, after: 0.9 }, instance: inst }],
      new AbortController().signal,
      { ocrCmd: 'fake-ocr', ffmpegBin: 'ffmpeg', runner, env: {} },
    );
    const report: Parameters<typeof inspectVisual>[1] = {
      status: 'accepted',
      reasons: [],
      issues: [],
      checkedAt: '',
      shots: [{ shot: 1, status: 'accepted', fromSec: 0, toSec: 2, atSec: 0, score: 1, scores: {} }],
    };
    inspectVisual(job, report, { failures: [], missing: [], review: [] }, measured);
    const productIssues = report.issues.filter((i) => i.provenance === 'product');
    const sampleIssues = report.issues.filter((i) => i.provenance === 'sample');
    expect(productIssues).toHaveLength(1);
    expect(productIssues[0]!.reason).toContain('商品包装');
    expect(productIssues[0]!.reason).not.toContain('头部区域');
    expect(productIssues[0]!.reason).not.toContain('单人头像');
    expect(sampleIssues).toHaveLength(1);
    expect(sampleIssues[0]!.reason).toContain('头部区域');
    expect(sampleIssues[0]!.reason).toContain('单人头像');
    expect(sampleIssues[0]!.reason).not.toContain('商品包装');

    // visualStamp changes when layerTracks or recipe layer refAssetIds change.
    const baseStamp = visualStamp(job);
    const movedTrack = structuredClone(job);
    movedTrack.plan!.layerTracks![movedTrack.recipe!.layers[1]!.id]!.points[0]!.box = [0.2, 0.2, 0.3, 0.3];
    expect(visualStamp(movedTrack)).not.toBe(baseStamp);
    const clearedRef = structuredClone(job);
    clearedRef.recipe!.layers[1]!.refAssetIds = [];
    expect(visualStamp(clearedRef)).not.toBe(baseStamp);
  });

  it('path 4: multi-layer portrait_and_product never leaks person image and textless products produce zero false positives', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wb-prod-ocr-multi-'));
    dirs.push(dir);
    const { job } = makeProductJob(dir, { multiLayer: true, withPortrait: true });
    const seen = { lists: [] as Array<Array<{ frame: number; file: string }>>, crops: [] as string[] };
    const runner = makeFakeOcrRunner(
      (items) =>
        items.map((item) => {
          if (item.file.endsWith('person.png')) return { frame: item.frame, lines: [{ text: 'PERSON_SHIRT', confidence: 0.99 }] };
          if (item.file.endsWith('prod-front.png')) return { frame: item.frame, lines: [{ text: 'POPOST', confidence: 0.97 }] };
          if (item.file.endsWith('prod-side.png')) return { frame: item.frame, lines: [] };
          return { frame: item.frame, lines: [{ text: 'TSOPOP', confidence: 0.95 }] };
        }),
      seen,
    );
    const measured = await measureVisual(
      job,
      makeCompare(),
      async () => [{ index: 0, ...match, editMatch: { before: 0.4, after: 0.9 }, instance: makeBaseInstance({ withPortrait: true, aspectDrift: 0.05 }) }],
      new AbortController().signal,
      { ocrCmd: 'fake-ocr', ffmpegBin: 'ffmpeg', runner, env: {} },
    );
    expect(seen.lists[0]!.map((i) => i.file).some((f) => f.endsWith('person.png'))).toBe(false);
    expect(measured.evidence[0]![0]!.row.instance?.product).toEqual({
      available: true,
      matchedRatio: 0,
      missingKeywords: ['popost'],
      aspectDrift: 0.05,
    });
    expect(measured.evidence[0]![0]!.verdict.status).toBe('needs_review');
    expect(measured.evidence[0]![0]!.verdict.reason).toContain('商品包装');
    expect(measured.evidence[0]![0]!.verdict.reason).not.toContain('PERSON_SHIRT');

    // Empty product.refAssetIds in multi-layer job MUST NOT fall back to person_image.
    const noRefJob = structuredClone(job);
    noRefJob.recipe!.layers[1]!.refAssetIds = [];
    const seenNoRef = { lists: [] as Array<Array<{ frame: number; file: string }>>, crops: [] as string[] };
    const noRefMeasured = await measureVisual(
      noRefJob,
      makeCompare(),
      async () => [{ index: 0, ...match, editMatch: { before: 0.4, after: 0.9 }, instance: makeBaseInstance({ withPortrait: true }) }],
      new AbortController().signal,
      { ocrCmd: 'fake-ocr', ffmpegBin: 'ffmpeg', runner: makeFakeOcrRunner(() => [], seenNoRef), env: {} },
    );
    expect(seenNoRef.lists).toHaveLength(0);
    expect(noRefMeasured.evidence[0]![0]!.row.instance?.product?.available).toBe(false);

    // Textless product (empty refKeywords) => available=false, zero false positives.
    const seenTextless = { lists: [] as Array<Array<{ frame: number; file: string }>>, crops: [] as string[] };
    const textlessRunner = makeFakeOcrRunner((items) => items.map((i) => ({ frame: i.frame, lines: [] })), seenTextless);
    const textless = await measureVisual(
      job,
      makeCompare(),
      async () => [{ index: 0, ...match, editMatch: { before: 0.4, after: 0.9 }, instance: makeBaseInstance({ withPortrait: true }) }],
      new AbortController().signal,
      { ocrCmd: 'fake-ocr', ffmpegBin: 'ffmpeg', runner: textlessRunner, env: {} },
    );
    const report = { status: 'accepted' as const, reasons: [], issues: [], checkedAt: '', shots: [{ shot: 1, status: 'accepted' as const, fromSec: 0, toSec: 2, atSec: 0, score: 1, scores: {} }] };
    inspectVisual(job, report, { failures: [], missing: [], review: [] }, textless);
    expect(textless.evidence[0]![0]!.row.instance?.product?.available).toBe(false);
    expect(textless.evidence[0]![0]!.verdict.status).toBe('accepted');
    expect(report.issues).toHaveLength(0);
  });

  it.runIf(ffmpegAvailable)('crops real ROI PNGs via ffmpeg and runs POPOST_OCR_CMD end-to-end', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wb-prod-ocr-real-'));
    dirs.push(dir);
    const { job } = makeProductJob(dir);
    const finalVideo = join(dir, 'project/out/final.mp4');
    execFileSync(ffmpegBin, ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=white:s=320x180:r=24:d=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', finalVideo]);
    const ocrScript = join(dir, 'fake-ocr.mjs');
    writeFileSync(
      ocrScript,
      `import { readFileSync, statSync, writeFileSync } from 'node:fs';
const [listPath, outPath] = process.argv.slice(2);
const items = JSON.parse(readFileSync(listPath, 'utf8'));
const out = items.map((item) => {
  if (statSync(item.file).size <= 0) process.exit(2);
  if (item.file.endsWith('prod-front.png')) return { frame: item.frame, lines: [{ text: 'POPOST', confidence: 0.98 }] };
  if (item.file.endsWith('prod-side.png')) return { frame: item.frame, lines: [] };
  return { frame: item.frame, lines: [{ text: 'POPOST', confidence: 0.95 }] };
});
writeFileSync(outPath, JSON.stringify(out), 'utf8');
`,
    );
    const measured = await measureVisual(
      job,
      makeCompare(),
      async () => [{ index: 0, ...match, editMatch: { before: 0.4, after: 0.9 }, instance: makeBaseInstance({ aspectDrift: 0.04 }) }],
      new AbortController().signal,
      { ocrCmd: `${process.execPath} ${ocrScript}`, ffmpegBin, runner: defaultChildRunner, env: {} },
    );
    expect(measured.evidence[0]![0]!.row.instance?.product).toEqual({
      available: true,
      matchedRatio: 1,
      missingKeywords: [],
      aspectDrift: 0.04,
    });
    expect(measured.evidence[0]![0]!.verdict.status).toBe('accepted');
  });
});
