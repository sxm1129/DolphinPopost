import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createRecipeForPreset } from '../../shared/recipe.ts';
import type { JobRecord } from '../../shared/types.ts';
import { detectTools } from '../config.ts';
import { defaultChildRunner } from '../pipeline.ts';
import { effectiveSourceClipRel, sourceEditPlan, sourceEditRequest } from '../source-edit.ts';
import { artifactHash } from '../quality.ts';
import { appendWave2CtaPostQc, detectShotSpeakingOnCamera, prepareWave2AnalyzeAssets, processReviewedDelivery, readSpeechSegments } from '../wave2-stage-hooks.ts';

const tools = detectTools(join(import.meta.dirname, '../../../..'));
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeSourceEditJob(workDir: string, recipe = createRecipeForPreset('overseas_dub')): JobRecord {
  return {
    id: 'j-hook',
    title: 'hook test',
    status: 'draft',
    stage: 'upload',
    autoRun: false,
    topic: '',
    trimStartSec: 0,
    trimEndSec: 5,
    refVideoDurationSec: 5,
    anchorStrategy: 'source_edit',
    editTarget: 'person',
    voiceMode: 'clone_narration',
    refAudioText: '',
    models: { llm: '', image: '', video: '', videoResolution: '720P', tts: '' },
    plan: null,
    recipe,
    estimate: null,
    result: null,
    errorMessage: null,
    workDir,
    createdAt: '',
    updatedAt: '',
    assets: [
      { id: 'clip-1', jobId: 'j-hook', role: 'ref_clip', filename: 'ref-clip.mp4', relPath: 'inputs/ref-clip.mp4', mime: 'video/mp4', sizeBytes: 100, url: '', createdAt: '' },
      { id: 'face-1', jobId: 'j-hook', role: 'person_image', filename: 'a.png', relPath: 'inputs/a.png', mime: 'image/png', sizeBytes: 100, url: '', createdAt: '' },
    ],
  };
}

describe('Wave 2 stage hooks, Transcript frame conversion & source_edit clean/voice wiring', () => {
  it('stages derived output from reviewed bytes and rejects a concurrent replacement of the delivery', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wb-delivery-'));
    dirs.push(dir);
    const file = join(dir, 'final.mp4');
    writeFileSync(file, 'reviewed');
    const digest = await artifactHash(file);
    const { signal } = new AbortController();
    await expect(processReviewedDelivery(file, digest, signal, async staged => {
      writeFileSync(file, 'switched');
      expect(readFileSync(staged, 'utf8')).toBe('reviewed');
      writeFileSync(staged, 'mixed');
    })).rejects.toThrow(/主片已更改/);
    expect(readFileSync(file, 'utf8')).toBe('switched');
    writeFileSync(file, 'reviewed');
    const delivery = await processReviewedDelivery(file, digest, signal, async staged => {
      writeFileSync(staged, 'mixed');
    });
    expect(readFileSync(file, 'utf8')).toBe('mixed');
    expect(delivery.digest).toBe(await artifactHash(file));
  });

  it('skips unavailable speaking detection without swallowing cancellation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wb-speaking-'));
    dirs.push(dir);
    mkdirSync(join(dir, 'ref'));
    writeFileSync(join(dir, 'ref/transcript.json'), JSON.stringify({ segments: [{ start: 0, end: 1 }] }));
    const clipAbs = join(dir, 'clip.mp4');
    writeFileSync(clipAbs, 'clip');
    const params = { clipAbs, workDir: dir, shotRanges: [{ fromSec: 0, toSec: 1 }],
      tools: { ...tools, vision: { python: join(dir, 'missing-python'), model: 'test' } },
      runner: defaultChildRunner };
    await expect(detectShotSpeakingOnCamera({ ...params, options: { cwd: dir } })).resolves.toEqual({});
    await expect(detectShotSpeakingOnCamera({ ...params, options: { cwd: dir,
      signal: AbortSignal.abort(new Error('cancelled')) } })).rejects.toThrow('cancelled');
  });

  it('converts skills/popost Transcript words (frame indices + fps) to seconds and falls back to segments', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wb-tr-'));
    dirs.push(dir);
    mkdirSync(join(dir, 'ref'), { recursive: true });
    writeFileSync(
      join(dir, 'ref/transcript.json'),
      JSON.stringify({
        language: 'zh',
        fps: 25,
        words: [
          { text: '你好', start: 25, end: 50, confidence: 0.9 },
          { text: '世界', start: 75, end: 100, confidence: 0.9 },
        ],
      }),
    );
    expect(readSpeechSegments(dir)).toEqual([
      { start: 1, end: 2 },
      { start: 3, end: 4 },
    ]);

    writeFileSync(
      join(dir, 'ref/transcript.json'),
      JSON.stringify({ segments: [{ start: 0.5, end: 1.5 }] }),
    );
    expect(readSpeechSegments(dir)).toEqual([{ start: 0.5, end: 1.5 }]);
  });

  it('uses ref-clip-clean.mp4 when captionErase is enabled and allows beats on source_edit voice replace', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wb-src-clean-'));
    dirs.push(dir);
    mkdirSync(join(dir, 'inputs'), { recursive: true });
    writeFileSync(join(dir, 'inputs/ref-clip.mp4'), 'orig-clip');
    writeFileSync(join(dir, 'inputs/ref-clip-clean.mp4'), 'clean-clip');
    writeFileSync(join(dir, 'inputs/a.png'), 'face-img');

    const dub = createRecipeForPreset('overseas_dub');
    dub.layers = [{ id: 'l1', kind: 'person_head', label: '主角', zOrder: 20, refAssetIds: ['face-1'], instruction: '' }];
    const job = makeSourceEditJob(dir, dub);
    expect(effectiveSourceClipRel(job)).toBe('inputs/ref-clip-clean.mp4');

    const beats = [{ index: 0, startSec: 0, endSec: 2, originalText: '你好', newText: 'Hello' }];
    const plan = sourceEditPlan(job, 5, 1, 640, 360, '16:9', undefined, undefined, false, beats);
    const req = sourceEditRequest(job, plan);
    expect(req.videos[0]).toBe(join(dir, 'inputs/ref-clip-clean.mp4'));

    const keep = createRecipeForPreset('portrait_swap');
    const keepJob: JobRecord = { ...job, voiceMode: 'native_host', recipe: keep };
    expect(effectiveSourceClipRel(keepJob)).toBe('inputs/ref-clip.mp4');
    expect(() => sourceEditRequest(keepJob, plan)).toThrow(/已变化/);
  });

  it('guards main.mp4 creation when vision python is unavailable and returns mainArtifactHash on success', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wb-cta-hook-'));
    dirs.push(dir);
    mkdirSync(join(dir, 'project/out'), { recursive: true });
    const finalAbs = join(dir, 'project/out/final.mp4');
    const mainBackup = join(dir, 'project/out/main.mp4');
    writeFileSync(finalAbs, 'dummy');

    const dub = createRecipeForPreset('overseas_dub');
    dub.captionErase.endCardCta = { enabled: true, title: '测试', subtitle: '', durationSec: 2 };
    const job = makeSourceEditJob(dir, dub);
    const plan = {
      planVersion: 'v1',
      referenceDurationSec: 1,
      shotCount: 1,
      hasSplitScreen: false,
      beats: [],
      anchorPrompt: '',
      shots: [{ id: 's1', kind: 'host_talk' as const, seconds: 1, aspect: '16:9', prompt: 'p' }],
      canvasWidth: 640,
      canvasHeight: 360,
    };

    const skipped = await appendWave2CtaPostQc({
      job,
      plan,
      recipe: dub,
      finalAbs,
      tools: { ...tools, vision: undefined },
      runner: defaultChildRunner,
      options: { cwd: dir },
    });
    expect(skipped.ctaTailSec).toBe(0);
    expect(existsSync(mainBackup)).toBe(false);

    if (tools.ffmpegAvailable && tools.vision?.python) {
      execFileSync(tools.ffmpegBin, [
        '-y', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'color=c=black:s=640x360:r=25:d=1',
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=1',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ac', '2',
        finalAbs,
      ]);
      const ok = await appendWave2CtaPostQc({
        job,
        plan,
        recipe: dub,
        finalAbs,
        tools,
        runner: defaultChildRunner,
        options: { cwd: dir },
      });
      expect(ok.ctaTailSec).toBe(2);
      expect(ok.mainArtifactHash).toMatch(/^[a-f0-9]{64}$/);
      expect(ok.finalDurationSec).toBeCloseTo(3.0, 1);
      expect(existsSync(mainBackup)).toBe(true);
    }
  }, 25_000);

  it('removes stale ref-clip-clean artifacts when captionErase is disabled or all boxes are unchecked', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wb-clean-rm-'));
    dirs.push(dir);
    mkdirSync(join(dir, 'inputs'), { recursive: true });
    const srcMp4 = join(dir, 'inputs/ref-clip.mp4');
    const cleanMp4 = join(dir, 'inputs/ref-clip-clean.mp4');
    const cleanKey = join(dir, 'inputs/ref-clip-clean.key');
    writeFileSync(srcMp4, 'orig');
    writeFileSync(cleanMp4, 'stale-clean');
    writeFileSync(cleanKey, '{}');

    const recipe = createRecipeForPreset('overseas_dub');
    recipe.audioMix.mode = 'keep_original';
    recipe.captionErase.boxes = [
      { id: 'c1', role: 'caption', startFrame: 0, endFrame: 25, rect: [0.1, 0.8, 0.8, 0.1], text: 'hi', erase: false },
    ];
    await prepareWave2AnalyzeAssets({
      job: makeSourceEditJob(dir, recipe),
      recipe,
      clipAbs: srcMp4,
      tools,
      runner: defaultChildRunner,
      options: { cwd: dir },
    });
    expect(existsSync(cleanMp4)).toBe(false);
    expect(existsSync(cleanKey)).toBe(false);
  });

  it('[Batch 1 regressions] stages ref-clip.mp4 outside live inputs in refreshCaptionInput and clears stale results on edit change', async () => {
    const { refreshCaptionInput } = await import('../caption-update.ts');
    const dir = mkdtempSync(join(tmpdir(), 'wb-caption-stage-'));
    dirs.push(dir);
    mkdirSync(join(dir, 'inputs'), { recursive: true });
    const origClip = join(dir, 'inputs/ref-clip.mp4');
    const liveModel = join(dir, 'inputs/ref-clip.mp4.model.mp4');
    writeFileSync(origClip, 'orig-bytes');
    writeFileSync(liveModel, 'approved-model-bytes');
    writeFileSync(join(dir, 'inputs/a.png'), 'face-bytes');

    const recipe = createRecipeForPreset('portrait_swap');
    const job = { ...makeSourceEditJob(dir, recipe), voiceMode: 'native_host' as const };
    job.plan = {
      ...sourceEditPlan(job, 5, 1, 1920, 1080, '16:9', undefined, { width: 1280, height: 720, sha256: 'old' }),
      editReference: { width: 1280, height: 720, sha256: 'old' },
    };
    job.result = {
      outputMp4Url: '/old.mp4',
      reviewSheetUrl: '/old.png',
      layerArtifacts: { l1: { label: 'L1', status: 'done' } },
      audioMixReport: { engine: 'off', bgmGainDb: -12, duckApplied: false },
      quality: { status: 'accepted', score: 90, issues: [], checks: [], shots: [] } as never,
      durationSec: 5.2,
      speechShare: 0.85,
      limitations: ['old limitation'],
      renderedVoiceMode: 'native_host',
      renderedLayout: 'old-layout',
      ctaTailSec: 2,
      studioModifiedAt: '2026-12-27T00:00:00Z',
      studioExportAvailable: true,
    };

    // Abort right after prepareReference stages temp file -> live model.mp4 MUST remain untouched!
    let calls = 0;
    const runner = async (_cmd: string, args: readonly string[]) => {
      calls += 1;
      const out = args[args.length - 1]!;
      expect(out).toContain('.caption-');
      writeFileSync(out, 'new-model-bytes');
      return { code: 0, stdout: '', stderr: '' };
    };
    await expect(
      refreshCaptionInput(job, recipe, tools, runner, { cwd: dir }, () => {
        if (calls > 0) throw new Error('concurrent edit');
      }),
    ).rejects.toThrow('concurrent edit');
    expect(readFileSync(liveModel, 'utf8')).toBe('approved-model-bytes');

    // Successful run commits staged model.mp4 and clears stale results because editReference hash changed.
    const updated = await refreshCaptionInput(job, recipe, tools, runner, { cwd: dir }, () => undefined);
    expect(readFileSync(liveModel, 'utf8')).toBe('new-model-bytes');
    expect(updated.result.outputMp4Url).toBeUndefined();
    expect(updated.result.reviewSheetUrl).toBeUndefined();
    expect(updated.result.layerArtifacts).toBeUndefined();
    expect(updated.result.audioMixReport).toBeUndefined();
    expect(updated.result.quality).toBeUndefined();
    expect(updated.result.durationSec).toBeUndefined();
    expect(updated.result.speechShare).toBeUndefined();
    expect(updated.result.limitations).toBeUndefined();
    expect(updated.result.renderedVoiceMode).toBeUndefined();
    expect(updated.result.renderedLayout).toBeUndefined();
    expect(updated.result.ctaTailSec).toBeUndefined();
    expect(updated.result.studioModifiedAt).toBeUndefined();
    expect(updated.result.studioExportAvailable).toBeUndefined();
  });

  it('[Batch 3] refuses symlinked CTA imageAssetId escaping workDir in appendWave2CtaPostQc', async () => {
    const { symlinkSync } = await import('node:fs');
    const dir = mkdtempSync(join(tmpdir(), 'wb-cta-sym-'));
    const outsideDir = mkdtempSync(join(tmpdir(), 'wb-cta-out-'));
    dirs.push(dir, outsideDir);
    mkdirSync(join(dir, 'inputs'), { recursive: true });
    mkdirSync(join(dir, 'project/out'), { recursive: true });
    const secretImg = join(outsideDir, 'secret.png');
    writeFileSync(secretImg, 'outside-bytes');
    symlinkSync(secretImg, join(dir, 'inputs/evil-link.png'));
    const finalAbs = join(dir, 'project/out/final.mp4');
    writeFileSync(finalAbs, 'mp4-bytes');

    const dub = createRecipeForPreset('overseas_dub');
    dub.captionErase.endCardCta = { enabled: true, title: '测试', subtitle: '', durationSec: 2, imageAssetId: 'evil-img' };
    const job = makeSourceEditJob(dir, dub);
    job.assets = [
      { id: 'evil-img', jobId: job.id, role: 'layer_ref_image', filename: 'evil-link.png', relPath: 'inputs/evil-link.png', mime: 'image/png', sizeBytes: 13, url: '', createdAt: '' },
    ];
    const plan = {
      planVersion: 'v1',
      referenceDurationSec: 1,
      shotCount: 1,
      hasSplitScreen: false,
      beats: [],
      anchorPrompt: '',
      shots: [{ id: 's1', kind: 'host_talk' as const, seconds: 1, aspect: '16:9', prompt: 'p' }],
      canvasWidth: 640,
      canvasHeight: 360,
    };

    const ctaCalls: string[] = [];
    const spyRunner = async (_cmd: string, args: readonly string[]) => {
      if (args.some((a) => a.includes('render_cta_card.py'))) {
        ctaCalls.push(args[2] ?? '');
      }
      return { code: 1, stdout: '', stderr: 'stop-after-check' };
    };
    await appendWave2CtaPostQc({
      job,
      plan,
      recipe: dub,
      finalAbs,
      tools: { ...tools, vision: { python: process.execPath, models: [] } as unknown as typeof tools.vision },
      runner: spyRunner,
      options: { cwd: dir },
    });
    expect(ctaCalls).toHaveLength(1);
    expect(JSON.parse(ctaCalls[0]!)).not.toHaveProperty('imagePath');
  });

  it('[Batch 4][P1-25] commits erased clip data before cache key and removes cache key before data on disable', async () => {
    const { vi } = await import('vitest');
    const dir = mkdtempSync(join(tmpdir(), 'wb-caption-order-'));
    dirs.push(dir);
    mkdirSync(join(dir, 'inputs'), { recursive: true });
    const origClip = join(dir, 'inputs/ref-clip.mp4');
    const cleanClip = join(dir, 'inputs/ref-clip-clean.mp4');
    const cleanModel = `${cleanClip}.model.mp4`;
    const cleanKey = join(dir, 'inputs/ref-clip-clean.key');
    writeFileSync(origClip, 'orig-bytes');
    writeFileSync(cleanClip, 'OLD_CLEAN');
    writeFileSync(join(dir, 'inputs/a.png'), 'face-bytes');
    writeFileSync(cleanKey, 'OLD_KEY');

    const recipe = createRecipeForPreset('portrait_swap');
    recipe.captionErase.enabled = true;
    recipe.captionErase.boxes = [
      { id: 'c1', role: 'caption', startFrame: 0, endFrame: 12, rect: [0.1, 0.8, 0.8, 0.1], text: 'hi', erase: true },
    ];
    const job = { ...makeSourceEditJob(dir, recipe), voiceMode: 'native_host' as const };
    job.plan = {
      ...sourceEditPlan(job, 5, 1, 1920, 1080, '16:9', undefined, { width: 1280, height: 720, sha256: 'old' }),
      editReference: { width: 1280, height: 720, sha256: 'old' },
    };

    const runner = async (_cmd: string, args: readonly string[]) => {
      const out = args[args.length - 1]!;
      writeFileSync(out, 'NEW_MODEL');
      return { code: 0, stdout: '', stderr: '' };
    };

    let faultMode: 'block_clean' | 'block_model' | 'none' = 'none';
    vi.resetModules();
    vi.doMock('../hard-caption-erase.ts', () => ({
      runHardCaptionErase: async ({ workDir }: { workDir: string }) => {
        const stagedInputs = join(workDir, 'inputs');
        mkdirSync(stagedInputs, { recursive: true });
        const stagedClean = join(stagedInputs, 'ref-clip-clean.mp4');
        writeFileSync(stagedClean, 'NEW_CLEAN');
        writeFileSync(join(stagedInputs, 'ref-clip-clean.key'), 'NEW_KEY');
        if (faultMode === 'block_clean') {
          rmSync(cleanClip, { force: true });
          mkdirSync(join(cleanClip, 'nested'), { recursive: true });
        } else if (faultMode === 'block_model') {
          rmSync(cleanModel, { force: true });
          mkdirSync(join(cleanModel, 'nested'), { recursive: true });
        }
        return {
          ok: true,
          outputPath: stagedClean,
          report: { engine: 'opencv_inpaint' as const, erasedCount: 1, keyframesUsed: 1, elapsedSec: 0.1 },
        };
      },
    }));
    try {
      const { refreshCaptionInput } = await import('../caption-update.ts');

      // 1. Failing clean.mp4 rename must leave ref-clip-clean.key untouched.
      faultMode = 'block_clean';
      await expect(refreshCaptionInput(job, recipe, tools, runner, { cwd: dir }, () => undefined)).rejects.toThrow();
      expect(readFileSync(cleanKey, 'utf8')).toBe('OLD_KEY');
      rmSync(cleanClip, { recursive: true, force: true });

      // 2. Failing clean.model.mp4 rename commits clean.mp4 FIRST but leaves ref-clip-clean.key untouched.
      writeFileSync(cleanClip, 'OLD_CLEAN');
      faultMode = 'block_model';
      await expect(refreshCaptionInput(job, recipe, tools, runner, { cwd: dir }, () => undefined)).rejects.toThrow();
      expect(readFileSync(cleanClip, 'utf8')).toBe('NEW_CLEAN');
      expect(readFileSync(cleanKey, 'utf8')).toBe('OLD_KEY');
      rmSync(cleanModel, { recursive: true, force: true });

      // 3. Normal run commits clean, model, and key and reports invalidated=true.
      faultMode = 'none';
      writeFileSync(cleanClip, 'OLD_CLEAN');
      writeFileSync(cleanModel, 'OLD_MODEL');
      const ok = await refreshCaptionInput(job, recipe, tools, runner, { cwd: dir }, () => undefined);
      expect(ok.invalidated).toBe(true);
      expect(readFileSync(cleanClip, 'utf8')).toBe('NEW_CLEAN');
      expect(readFileSync(cleanModel, 'utf8')).toBe('NEW_MODEL');
      expect(readFileSync(cleanKey, 'utf8')).toBe('NEW_KEY');

      // 4. Disable path removes cache key FIRST even if removing clean.model.mp4 fails.
      const disabledRecipe = structuredClone(recipe);
      disabledRecipe.captionErase.boxes[0]!.erase = false;
      writeFileSync(cleanClip, 'OLD_CLEAN');
      rmSync(cleanModel, { recursive: true, force: true });
      mkdirSync(join(cleanModel, 'nested'), { recursive: true });
      writeFileSync(cleanKey, 'OLD_KEY');
      const disableJob = {
        ...job,
        plan: {
          ...sourceEditPlan(job, 5, 1, 1920, 1080, '16:9', undefined, { width: 1280, height: 720, sha256: 'old' }),
          editReference: { width: 1280, height: 720, sha256: 'old' },
        },
      };
      await expect(refreshCaptionInput(disableJob, disabledRecipe, tools, runner, { cwd: dir }, () => undefined)).rejects.toThrow();
      expect(existsSync(cleanKey)).toBe(false);
      expect(existsSync(cleanClip)).toBe(true);
      rmSync(cleanModel, { recursive: true, force: true });
    } finally {
      vi.doUnmock('../hard-caption-erase.ts');
      vi.resetModules();
    }
  });
});
