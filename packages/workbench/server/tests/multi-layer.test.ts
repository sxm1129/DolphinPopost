import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRecipeForPreset } from '../../shared/recipe.ts';
import type { EditTrack, JobPlan, JobRecord } from '../../shared/types.ts';
import { detectTools, type ResolvedWorkbenchConfig } from '../config.ts';
import {
  aggregateLayerPreflights,
  buildLayerExecutionSpecs,
  computeTrackOverlapRatio,
  executeMultiLayerEdits,
  resolveMultiLayerStrategy,
  sumMoneyStrings,
} from '../multi-layer-orchestrator.ts';
import { defaultChildRunner, type ChildRunner } from '../pipeline.ts';

const { ffmpegBin: ffmpeg, ffmpegAvailable } = detectTools(join(import.meta.dirname, '../../../..'));
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('S04 multi-layer orchestrator, preflight aggregation & single-layer redo caching', () => {
  it('computes exact decimal money sums and aggregates per-layer preflights cleanly', () => {
    expect(sumMoneyStrings(['4.50', '4.50', '0.155'])).toBe('9.155');
    expect(sumMoneyStrings(['0.1', '0.2'])).toBe('0.30');

    const mixed = aggregateLayerPreflights(
      [
        { layerId: 'layer-person-1', label: '主角人物', mode: 'cached' },
        { layerId: 'layer-product-1', label: '手持商品', mode: 'quoted', currency: 'CNY', estimated: '4.50', reserve: '5.40' },
      ],
      'layered_mux',
    );
    expect(mixed.mode).toBe('quoted');
    expect(mixed.currency).toBe('CNY');
    expect(mixed.estimated).toBe('4.50');
    expect(mixed.reserve).toBe('5.40');
    expect(mixed.layers).toHaveLength(2);

    const allCached = aggregateLayerPreflights(
      [
        { layerId: 'layer-person-1', label: '主角人物', mode: 'cached' },
        { layerId: 'layer-product-1', label: '手持商品', mode: 'cached' },
      ],
      'layered_mux',
    );
    expect(allCached.mode).toBe('cached');
  });

  it('computes disjoint vs overlapping track overlap ratios and resolves strategy', () => {
    const disjointA: EditTrack = { label: 0, fps: 8, points: [{ t: 0, box: [0.05, 0.1, 0.25, 0.4], others: [] }] };
    const disjointB: EditTrack = { label: 3, fps: 8, points: [{ t: 0, box: [0.5, 0.4, 0.3, 0.3], others: [] }] };
    expect(computeTrackOverlapRatio(disjointA, disjointB)).toBe(0);

    const overlapB: EditTrack = { label: 3, fps: 8, points: [{ t: 0, box: [0.15, 0.2, 0.25, 0.4], others: [] }] };
    expect(computeTrackOverlapRatio(disjointA, overlapB)).toBeGreaterThan(0.3);

    const recipe = createRecipeForPreset('portrait_and_product');
    recipe.multiLayerStrategy = 'joint_single_call';
    const fallback = resolveMultiLayerStrategy(recipe, { 'layer-person-1': disjointA, 'layer-product-1': overlapB }, 1);
    expect(fallback.strategy).toBe('layered_mux');

    const joint = resolveMultiLayerStrategy(recipe, { 'layer-person-1': disjointA, 'layer-product-1': overlapB }, 4);
    expect(joint.strategy).toBe('joint_single_call');
    expect(joint.jointPrompt).toContain('参考图片1');
    expect(joint.jointPrompt).toContain('参考图片2');
  });

  it.runIf(ffmpegAvailable)('reuses cached layer on single-layer redo and composites via z_order muxLayers without re-billing', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'wb-multilayer-s04-'));
    dirs.push(workDir);
    mkdirSync(join(workDir, 'inputs/layers'), { recursive: true });
    mkdirSync(join(workDir, 'project/assets/layers'), { recursive: true });

    const refClip = join(workDir, 'inputs/ref-clip.mp4');
    const whiteClip = join(workDir, 'white.mp4');
    const redClip = join(workDir, 'red.mp4');
    execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=black:s=384x216:r=8:d=0.5', '-f', 'lavfi', '-i', 'anullsrc=d=0.5', refClip]);
    execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=white:s=384x216:r=8:d=0.5', whiteClip]);
    execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=red:s=384x216:r=8:d=0.5', redClip]);

    const img1 = join(workDir, 'inputs/layers/p1.png');
    const img2 = join(workDir, 'inputs/layers/p2.png');
    writeFileSync(img1, 'img-person');
    writeFileSync(img2, 'img-product');

    const recipe = createRecipeForPreset('portrait_and_product');
    recipe.layers[0]!.kind = 'person_full'; // Use non-vision local matte path for hermetic test
    recipe.layers[0]!.refAssetIds = ['a1'];
    recipe.layers[0]!.editBox = { assetId: 'vid', atSec: 0, x: 0.05, y: 0.1, w: 0.6, h: 0.8 };
    recipe.layers[1]!.refAssetIds = ['a2'];
    recipe.layers[1]!.editBox = { assetId: 'vid', atSec: 0, x: 0.35, y: 0.1, w: 0.6, h: 0.8 };

    const trackA: EditTrack = { label: 0, fps: 8, points: [0, 1, 2, 3].map((i) => ({ t: i / 8, box: [0.05, 0.1, 0.6, 0.8], others: [] })) };
    const trackB: EditTrack = { label: 3, fps: 8, points: [0, 1, 2, 3].map((i) => ({ t: i / 8, box: [0.35, 0.1, 0.6, 0.8], others: [] })) };

    const job: JobRecord = {
      id: 'job-ml-1',
      title: 'ml',
      status: 'generating',
      stage: 'video_gen',
      autoRun: false,
      voiceMode: 'native_host',
      topic: '',
      trimStartSec: 0,
      trimEndSec: 0.5,
      refVideoDurationSec: 0.5,
      anchorStrategy: 'source_edit',
      editTarget: 'person',
      editBox: recipe.layers[0]!.editBox,
      recipe,
      refAudioText: '',
      models: { llm: '', image: '', video: 'demo', videoResolution: '480P', tts: '' },
      plan: null,
      estimate: null,
      result: null,
      errorMessage: null,
      workDir,
      createdAt: '2026-12-26T00:00:00Z',
      updatedAt: '2026-12-26T00:00:00Z',
      assets: [
        { id: 'vid', jobId: 'job-ml-1', role: 'ref_video', filename: 's.mp4', relPath: 'inputs/ref-clip.mp4', mime: 'video/mp4', sizeBytes: 10, url: '/v', createdAt: '' },
        { id: 'clip', jobId: 'job-ml-1', role: 'ref_clip', filename: 'c.mp4', relPath: 'inputs/ref-clip.mp4', mime: 'video/mp4', sizeBytes: 10, url: '/c', createdAt: '' },
        { id: 'a1', jobId: 'job-ml-1', role: 'layer_ref_image', filename: 'p1.png', relPath: 'inputs/layers/p1.png', mime: 'image/png', sizeBytes: 10, url: '/1', createdAt: '' },
        { id: 'a2', jobId: 'job-ml-1', role: 'layer_ref_image', filename: 'p2.png', relPath: 'inputs/layers/p2.png', mime: 'image/png', sizeBytes: 10, url: '/2', createdAt: '' },
      ],
    };
    const plan: JobPlan = {
      editInputKey: 'key-1',
      referenceDurationSec: 0.5,
      canvasWidth: 384,
      canvasHeight: 216,
      aspect: '16:9',
      shotCount: 1,
      hasSplitScreen: false,
      anchorPrompt: '',
      beats: [],
      shots: [{ id: 'source-edit', kind: 'host_talk', seconds: 4, aspect: '16:9', prompt: 'edit' }],
      editTrack: trackA,
      layerTracks: { 'layer-person-1': trackA, 'layer-product-1': trackB },
      layerStrategyResolved: 'layered_mux',
      layerConflictPolicy: 'z_order',
    };
    const config = {
      baseUrl: 'https://example.invalid',
      apiKey: 'secret',
      defaults: job.models,
      tools: { genAdapterPath: '/fake-gen.mjs', ffmpegBin: ffmpeg },
    } as unknown as ResolvedWorkbenchConfig;

    // First build specs to get layer 0's exact fingerprint, then pre-populate cache for layer-person-1
    const initialSpecs = await buildLayerExecutionSpecs({
      job,
      plan,
      recipe,
      config,
      ffmpeg,
      runner: defaultChildRunner,
      options: { cwd: workDir },
    });
    const personSpec = initialSpecs[0]!;
    execFileSync('cp', [whiteClip, personSpec.outPath]);
    writeFileSync(personSpec.fpFile, personSpec.fp);

    // Rebuild with redoLayerIds=['layer-product-1'] -> person layer MUST stay cached, only product layer runs!
    const redoSpecs = await buildLayerExecutionSpecs({
      job,
      plan,
      recipe,
      config,
      redoLayerIds: ['layer-product-1'],
      ffmpeg,
      runner: defaultChildRunner,
      options: { cwd: workDir },
    });
    expect(redoSpecs[0]!.cached).toBe(true);
    expect(redoSpecs[1]!.cached).toBe(false);

    const genCalls: string[] = [];
    const runner: ChildRunner = vi.fn(async (cmd, args, opts) => {
      if (args[0] === '/fake-gen.mjs') {
        const dest = args[3]!;
        genCalls.push(dest);
        execFileSync('cp', [redClip, dest]);
        return { code: 0, stdout: '{}', stderr: '' };
      }
      return defaultChildRunner(cmd, args, opts);
    });

    const outAbs = join(workDir, 'project/assets/source-edit-mux.mp4');
    const result = await executeMultiLayerEdits({
      job,
      plan,
      recipe,
      specs: redoSpecs,
      config,
      refClipAbs: refClip,
      outAbs,
      width: 384,
      height: 216,
      fps: 8,
      frames: 4,
      ffmpeg,
      runner,
      genEnv: process.env,
      ffmpegEnv: process.env,
      signal: new AbortController().signal,
    });

    // Only layer-product-1 triggered generator! layer-person-1 was reused at 0 cost!
    expect(genCalls).toHaveLength(1);
    expect(genCalls[0]).toContain('layer-product-1');
    expect(existsSync(outAbs)).toBe(true);
    expect(result.layerArtifacts?.['layer-person-1']?.status).toBe('done');
    expect(result.layerArtifacts?.['layer-product-1']?.status).toBe('done');
    expect(result.conflictFrames).toBe(4);
  }, 15000);

  it('[R1 regressions] aligns overlap by timestamp, handles signed money & invalid currency, and binds real EditTickets per-layer quotes', async () => {
    const { EditTickets } = await import('../edit-contract.ts');
    const { normalizeLayerBoxForTrim } = await import('../multi-layer-orchestrator.ts');
    const { sourceEditPlan } = await import('../source-edit.ts');

    // 1. Timestamp alignment (NOT array index alignment)
    const ta: EditTrack = {
      fps: 8,
      label: 0,
      points: [
        { t: 0, box: [0, 0, 0.4, 0.4], others: [] },
        { t: 0.05, box: [0, 0, 0.4, 0.4], others: [] },
        { t: 0.125, box: [0.6, 0, 0.4, 0.4], others: [] },
      ],
    };
    const tb: EditTrack = {
      fps: 8,
      label: 39,
      points: [
        { t: 0, box: [0.6, 0, 0.4, 0.4], others: [] },
        { t: 0.125, box: [0, 0, 0.4, 0.4], others: [] },
      ],
    };
    expect(computeTrackOverlapRatio(ta, tb)).toBe(0);

    // 2. Signed & validated money addition + empty/blank currency legacy fallback
    expect(sumMoneyStrings(['-0.05'])).toBe('-0.05');
    expect(sumMoneyStrings(['5.00', '-0.50'])).toBe('4.50');
    expect(() => sumMoneyStrings(['$4.50'])).toThrow(/无效金额/);
    expect(aggregateLayerPreflights([], 'layered_mux').mode).toBe('legacy');
    expect(
      aggregateLayerPreflights(
        [{ layerId: 'l1', label: 'A', mode: 'quoted', currency: '', estimated: '1.00', reserve: '1.20' }],
        'layered_mux',
      ).mode,
    ).toBe('legacy');

    // 3. Automatic portrait anchor reconstruction for muxLayers
    const autoTrack: EditTrack = {
      fps: 8,
      label: 0,
      points: [
        { t: 0, box: [0.1, 0.1, 0.3, 0.5], others: [] },
        { t: 1, box: [0.2, 0.1, 0.3, 0.5], others: [], automatic: true },
        { t: 2, box: [0.25, 0.1, 0.3, 0.5], others: [], automatic: true },
      ],
    };
    const normBox = normalizeLayerBoxForTrim(undefined, autoTrack, 0);
    expect(normBox.atSec).toBe(1);
    expect(normBox.additional).toHaveLength(1);
    expect(normBox.additional?.[0]?.atSec).toBe(2);

    // 4. EditTickets.prepare shares exact canonical fingerprint with buildLayerExecutionSpecs & retains real quote_id
    const workDir = mkdtempSync(join(tmpdir(), 'wb-multilayer-quote-'));
    dirs.push(workDir);
    mkdirSync(join(workDir, 'inputs/layers'), { recursive: true });
    mkdirSync(join(workDir, 'project/assets/layers'), { recursive: true });
    const refClip = join(workDir, 'inputs/ref-clip.mp4');
    const img1 = join(workDir, 'inputs/layers/p1.png');
    const img2 = join(workDir, 'inputs/layers/g1.png');
    writeFileSync(refClip, 'video-bytes');
    writeFileSync(img1, 'person-bytes');
    writeFileSync(img2, 'gift-bytes');

    const recipe = createRecipeForPreset('portrait_and_product');
    recipe.layers[0]!.kind = 'person_full';
    recipe.layers[0]!.refAssetIds = ['a1'];
    recipe.layers[1]!.refAssetIds = ['a2'];
    const track1: EditTrack = { fps: 8, label: 0, points: [{ t: 0, box: [0, 0, 0.4, 0.8], others: [] }] };
    const track2: EditTrack = { fps: 8, label: 39, points: [{ t: 0, box: [0.5, 0.2, 0.4, 0.6], others: [] }] };
    const job: JobRecord = {
      id: 'job-quote',
      title: 'quote',
      status: 'awaiting_confirm',
      stage: 'plan',
      autoRun: false,
      topic: '',
      trimStartSec: 0,
      trimEndSec: 4,
      refVideoDurationSec: 4,
      anchorStrategy: 'source_edit',
      editTarget: 'person',
      voiceMode: 'native_host',
      refAudioText: '',
      models: { llm: '', image: '', video: 'demo-edit', videoResolution: '720P', tts: '' },
      plan: null,
      recipe,
      estimate: null,
      result: null,
      errorMessage: null,
      workDir,
      createdAt: '2026-12-26T00:00:00Z',
      updatedAt: '2026-12-26T00:00:00Z',
      assets: [
        { id: 'c1', jobId: 'job-quote', role: 'ref_clip', filename: 'ref-clip.mp4', relPath: 'inputs/ref-clip.mp4', mime: 'video/mp4', sizeBytes: 11, url: '', createdAt: '' },
        { id: 'a1', jobId: 'job-quote', role: 'layer_ref_image', filename: 'p1.png', relPath: 'inputs/layers/p1.png', mime: 'image/png', sizeBytes: 12, url: '', createdAt: '' },
        { id: 'a2', jobId: 'job-quote', role: 'layer_ref_image', filename: 'g1.png', relPath: 'inputs/layers/g1.png', mime: 'image/png', sizeBytes: 10, url: '', createdAt: '' },
      ],
    };
    const basePlan = sourceEditPlan(job, 4, 1, 384, 216, '16:9');
    basePlan.layerTracks = { 'layer-person-1': track1, 'layer-product-1': track2 };
    basePlan.layerStrategyResolved = 'layered_mux';
    basePlan.layerConflictPolicy = 'z_order';
    job.plan = basePlan;

    const cfg = {
      baseUrl: 'https://example.invalid',
      apiKey: 'secret',
      defaults: job.models,
      tools: { genAdapterPath: '/fake-gen.mjs', ffmpegBin: 'ffmpeg' },
    } as unknown as ResolvedWorkbenchConfig;

    // Pre-populate cached layer-person-1 using canonical buildLayerExecutionSpecs
    const specs = await buildLayerExecutionSpecs({
      job,
      plan: basePlan,
      recipe,
      config: cfg,
      ffmpeg: 'ffmpeg',
      runner: vi.fn(async () => ({ code: 1, stdout: '', stderr: '' })),
      options: { cwd: workDir },
    });
    writeFileSync(specs[0]!.outPath, 'cached-person-mp4');
    writeFileSync(specs[0]!.fpFile, specs[0]!.fp);

    let preflightHits = 0;
    const mockFetch: typeof fetch = vi.fn(async (input) => {
      const url = String(input);
      if (url.endsWith('/v1/models')) {
        return Response.json({ data: [{ id: 'demo-edit', supportsRealPersonAssets: true }] });
      }
      if (url.endsWith('/v1/video/integration-profile')) {
        return Response.json({
          data: {
            model_name: 'demo-edit',
            profile_revision: 'rev-1',
            media_limits: { max_images: 3, max_videos: 1, max_video_seconds: 15 },
            parameters: {},
            scenarios: [{ required_fields: ['reference_videos', 'reference_images'] }],
          },
        });
      }
      if (url.endsWith('/v1/video/generations/preflight')) {
        preflightHits += 1;
        return Response.json({
          data: {
            model_name: 'demo-edit',
            profile_revision: 'rev-1',
            quote_id: `real-quote-${preflightHits}`,
            currency: 'CNY',
            estimated_cost_amount: '4.50',
            reserve_amount: '5.40',
            expires_at: new Date(Date.now() + 60_000).toISOString(),
          },
        });
      }
      return new Response('not found', { status: 404 });
    }) as unknown as typeof fetch;

    const tickets = new EditTickets();
    const view = await tickets.prepare(
      job,
      cfg,
      [],
      new AbortController().signal,
      mockFetch,
      ['layer-product-1'],
      vi.fn(async () => ({ code: 1, stdout: '', stderr: '' })),
    );
    // Person layer MUST hit cache (0 preflight call), only product layer quoted (1 preflight call)!
    expect(preflightHits).toBe(1);
    expect(view.mode).toBe('quoted');
    expect(view.estimated).toBe('4.50');
    expect(view.layers).toEqual([
      { layerId: 'layer-person-1', label: '主角人物', mode: 'cached' },
      expect.objectContaining({ layerId: 'layer-product-1', mode: 'quoted', estimated: '4.50' }),
    ]);

    const approval = tickets.take(job, cfg, [], view.ticket, ['layer-product-1']);
    expect(approval.layerQuotes?.['layer-product-1']?.id).toBe('real-quote-1');
    expect(approval.layerQuotes?.['layer-person-1']).toBeUndefined();
    expect(approval.maxGatewayImages).toBe(3);
  });

  it('deduplicates identical preflight warnings across layers', async () => {
    const { aggregateLayerPreflights } = await import('../multi-layer-orchestrator.ts');
    const agg = aggregateLayerPreflights(
      [
        { layerId: 'a', label: 'A', mode: 'quoted', currency: 'CNY', estimated: '0.50', reserve: '6.00', warning: '同款账号提示。' },
        { layerId: 'b', label: 'B', mode: 'quoted', currency: 'CNY', estimated: '0.50', reserve: '6.00', warning: ' 同款账号提示。 ' },
      ],
      'layered_mux',
    );
    expect(agg.warning).toBe('同款账号提示。');
  });

  it('logs every failed layer error before runWithConcurrency surfaces firstErr', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'wb-ml-errlog-'));
    dirs.push(workDir);
    mkdirSync(join(workDir, 'inputs'), { recursive: true });
    const imgPath = join(workDir, 'inputs/a.png');
    const refClip = join(workDir, 'inputs/ref-clip.mp4');
    writeFileSync(imgPath, 'png');
    writeFileSync(refClip, 'mp4');
    const recipe = createRecipeForPreset('portrait_and_product');
    recipe.layers[0]!.refAssetIds = ['a1'];
    recipe.layers[1]!.refAssetIds = ['a2'];
    const mask = Buffer.from([0, ...Array<number>(325).fill(255), 69]).toString('base64');
    const track = { label: 0, fps: 8, segmentation: 'sam2' as const, points: [{ t: 0, box: [0, 0, 1, 1] as [number, number, number, number], others: [], mask }] };
    const job: JobRecord = {
      id: 'j-err',
      title: 'err',
      status: 'awaiting_confirm',
      stage: 'video_gen',
      autoRun: false,
      topic: '',
      trimStartSec: 0,
      trimEndSec: 4,
      refVideoDurationSec: 4,
      anchorStrategy: 'source_edit',
      editTarget: 'person',
      voiceMode: 'native_host',
      refAudioText: '',
      models: { llm: '', image: '', video: 'demo', videoResolution: '480P', tts: '' },
      plan: { planVersion: '1', shotCount: 1, referenceDurationSec: 4, aspect: '16:9', hasSplitScreen: false, anchorPrompt: '', beats: [], shots: [{ id: 'source-edit', kind: 'host_talk', seconds: 4, aspect: '16:9', prompt: 'edit' }], editTrack: track, layerTracks: { 'layer-person-1': track, 'layer-product-1': track } },
      recipe,
      estimate: null,
      result: null,
      errorMessage: null,
      workDir,
      createdAt: '',
      updatedAt: '',
      assets: [
        { id: 'a1', jobId: 'j-err', role: 'person_image', filename: 'a.png', relPath: 'inputs/a.png', mime: 'image/png', sizeBytes: 3, url: '', createdAt: '' },
        { id: 'a2', jobId: 'j-err', role: 'layer_ref_image', filename: 'b.png', relPath: 'inputs/a.png', mime: 'image/png', sizeBytes: 3, url: '', createdAt: '' },
      ],
    };
    const cfg = { baseUrl: 'https://example.invalid', apiKey: 'secret', defaults: job.models, tools: { genAdapterPath: '/fake-gen.mjs', ffmpegBin: 'ffmpeg' } } as unknown as ResolvedWorkbenchConfig;
    const specs = await buildLayerExecutionSpecs({ job, plan: job.plan!, recipe, config: cfg, ffmpeg: 'ffmpeg', runner: vi.fn(async () => ({ code: 1, stdout: '', stderr: '' })), options: { cwd: workDir } });
    const logs: string[] = [];
    const runner: ChildRunner = vi.fn(async (_cmd, args) => {
      const target = args[3] ?? '';
      return { code: 1, stdout: '', stderr: target.includes('layer-person-1') ? 'ERR_PERSON' : 'ERR_PRODUCT' };
    });
    await expect(
      executeMultiLayerEdits({
        job,
        plan: job.plan!,
        recipe,
        specs,
        config: cfg,
        refClipAbs: refClip,
        outAbs: join(workDir, 'out.mp4'),
        width: 384,
        height: 216,
        fps: 8,
        frames: 4,
        ffmpeg: 'ffmpeg',
        runner,
        genEnv: process.env,
        ffmpegEnv: process.env,
        signal: new AbortController().signal,
        onLog: (level, _stage, message) => {
          if (level === 'error') logs.push(message);
        },
      }),
    ).rejects.toThrow();
    expect(logs.some((m) => m.includes('ERR_PERSON'))).toBe(true);
    expect(logs.some((m) => m.includes('ERR_PRODUCT'))).toBe(true);
  });

  it('[Batch 1 regressions] resumes matching main sidecar even under redoLayerIds and fails closed on mixed layered_mux currencies', async () => {
    const { EditTickets } = await import('../edit-contract.ts');
    const { sourceEditPlan } = await import('../source-edit.ts');

    const workDir = mkdtempSync(join(tmpdir(), 'wb-ml-b1-'));
    dirs.push(workDir);
    mkdirSync(join(workDir, 'inputs/layers'), { recursive: true });
    mkdirSync(join(workDir, 'project/assets/layers'), { recursive: true });
    writeFileSync(join(workDir, 'inputs/ref-clip.mp4'), 'video-bytes');
    writeFileSync(join(workDir, 'inputs/layers/p1.png'), 'person-bytes');
    writeFileSync(join(workDir, 'inputs/layers/g1.png'), 'gift-bytes');

    const recipe = createRecipeForPreset('portrait_and_product');
    recipe.layers[0]!.kind = 'person_full';
    recipe.layers[0]!.refAssetIds = ['a1'];
    recipe.layers[1]!.refAssetIds = ['a2'];
    const track1: EditTrack = { fps: 8, label: 0, points: [{ t: 0, box: [0, 0, 0.4, 0.8], others: [] }] };
    const track2: EditTrack = { fps: 8, label: 39, points: [{ t: 0, box: [0.5, 0.2, 0.4, 0.6], others: [] }] };
    const job: JobRecord = {
      id: 'job-b1',
      title: 'b1',
      status: 'awaiting_confirm',
      stage: 'plan',
      autoRun: false,
      topic: '',
      trimStartSec: 0,
      trimEndSec: 4,
      refVideoDurationSec: 4,
      anchorStrategy: 'source_edit',
      editTarget: 'person',
      voiceMode: 'native_host',
      refAudioText: '',
      models: { llm: '', image: '', video: 'demo-edit', videoResolution: '720P', tts: '' },
      plan: null,
      recipe,
      estimate: null,
      result: null,
      errorMessage: null,
      workDir,
      createdAt: '2026-12-26T00:00:00Z',
      updatedAt: '2026-12-26T00:00:00Z',
      assets: [
        { id: 'c1', jobId: 'job-b1', role: 'ref_clip', filename: 'ref-clip.mp4', relPath: 'inputs/ref-clip.mp4', mime: 'video/mp4', sizeBytes: 11, url: '', createdAt: '' },
        { id: 'a1', jobId: 'job-b1', role: 'layer_ref_image', filename: 'p1.png', relPath: 'inputs/layers/p1.png', mime: 'image/png', sizeBytes: 12, url: '', createdAt: '' },
        { id: 'a2', jobId: 'job-b1', role: 'layer_ref_image', filename: 'g1.png', relPath: 'inputs/layers/g1.png', mime: 'image/png', sizeBytes: 10, url: '', createdAt: '' },
      ],
    };
    const plan = sourceEditPlan(job, 4, 1, 384, 216, '16:9');
    plan.layerTracks = { 'layer-person-1': track1, 'layer-product-1': track2 };
    plan.layerStrategyResolved = 'layered_mux';
    plan.layerConflictPolicy = 'z_order';
    job.plan = plan;

    const cfg = {
      baseUrl: 'https://example.invalid',
      apiKey: 'secret',
      defaults: job.models,
      tools: { genAdapterPath: '/fake-gen.mjs', ffmpegBin: 'ffmpeg' },
    } as unknown as ResolvedWorkbenchConfig;

    // 1. Matching main sidecar MUST resume instead of regenerating when redoLayerIds includes the layer.
    const initial = await buildLayerExecutionSpecs({
      job,
      plan,
      recipe,
      config: cfg,
      ffmpeg: 'ffmpeg',
      runner: vi.fn(async () => ({ code: 1, stdout: '', stderr: '' })),
      options: { cwd: workDir },
    });
    const layer0 = initial[0]!;
    writeFileSync(`${layer0.outPath}.maas-job.json`, JSON.stringify({ jobId: 'remote-1', reqHash: layer0.reqHash }));
    const redoSpecs = await buildLayerExecutionSpecs({
      job,
      plan,
      recipe,
      config: cfg,
      redoLayerIds: [layer0.layer.id],
      ffmpeg: 'ffmpeg',
      runner: vi.fn(async () => ({ code: 1, stdout: '', stderr: '' })),
      options: { cwd: workDir },
    });
    expect(redoSpecs[0]!.cacheState).toBe('resumable_sidecar');
    expect(redoSpecs[0]!.resumeTargetPath).toBe(layer0.outPath);
    expect(redoSpecs[0]!.cached).toBe(true);
    rmSync(`${layer0.outPath}.maas-job.json`, { force: true });

    // 2. Mixed currencies in layered_mux preflight MUST throw fail-closed error.
    let n = 0;
    const mixedCurrencyFetch: typeof fetch = vi.fn(async (input) => {
      const url = String(input);
      if (url.endsWith('/v1/models')) return Response.json({ data: [{ id: 'demo-edit', supportsRealPersonAssets: true }] });
      if (url.endsWith('/v1/video/integration-profile')) {
        return Response.json({
          data: {
            model_name: 'demo-edit',
            profile_revision: 'rev-1',
            media_limits: { max_images: 3, max_videos: 1, max_video_seconds: 15 },
            parameters: {},
            scenarios: [{ required_fields: ['reference_videos', 'reference_images'] }],
          },
        });
      }
      if (url.endsWith('/v1/video/generations/preflight')) {
        n += 1;
        return Response.json({
          data: {
            model_name: 'demo-edit',
            profile_revision: 'rev-1',
            quote_id: `q-${n}`,
            currency: n === 1 ? 'CNY' : 'USD',
            estimated_cost_amount: '4.50',
            reserve_amount: '5.40',
            expires_at: new Date(Date.now() + 60_000).toISOString(),
          },
        });
      }
      return new Response('not found', { status: 404 });
    }) as unknown as typeof fetch;

    const tickets = new EditTickets();
    await expect(
      tickets.prepare(job, cfg, [], new AbortController().signal, mixedCurrencyFetch, undefined, vi.fn(async () => ({ code: 1, stdout: '', stderr: '' }))),
    ).rejects.toThrow(/不一致的计价币种/);
  });

  it('[Batch 2 P1-8 & P2] validates all layerQuotes before launching any worker and atomically writes fpFile', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'wb-ml-b2-'));
    dirs.push(workDir);
    mkdirSync(join(workDir, 'inputs'), { recursive: true });
    const imgPath = join(workDir, 'inputs/a.png');
    const refClip = join(workDir, 'inputs/ref-clip.mp4');
    writeFileSync(imgPath, 'png');
    writeFileSync(refClip, 'mp4');
    const recipe = createRecipeForPreset('portrait_and_product');
    recipe.layers[0]!.refAssetIds = ['a1'];
    recipe.layers[1]!.refAssetIds = ['a2'];
    const mask = Buffer.from([0, ...Array<number>(325).fill(255), 69]).toString('base64');
    const track = { label: 0, fps: 8, segmentation: 'sam2' as const, points: [{ t: 0, box: [0, 0, 1, 1] as [number, number, number, number], others: [], mask }] };
    const job: JobRecord = {
      id: 'j-q',
      title: 'q',
      status: 'awaiting_confirm',
      stage: 'video_gen',
      autoRun: false,
      topic: '',
      trimStartSec: 0,
      trimEndSec: 4,
      refVideoDurationSec: 4,
      anchorStrategy: 'source_edit',
      editTarget: 'person',
      voiceMode: 'native_host',
      refAudioText: '',
      models: { llm: '', image: '', video: 'demo', videoResolution: '480P', tts: '' },
      plan: { planVersion: '1', shotCount: 1, referenceDurationSec: 4, aspect: '16:9', hasSplitScreen: false, anchorPrompt: '', beats: [], shots: [{ id: 'source-edit', kind: 'host_talk', seconds: 4, aspect: '16:9', prompt: 'edit' }], editTrack: track, layerTracks: { 'layer-person-1': track, 'layer-product-1': track } },
      recipe,
      estimate: null,
      result: null,
      errorMessage: null,
      workDir,
      createdAt: '',
      updatedAt: '',
      assets: [
        { id: 'a1', jobId: 'j-q', role: 'person_image', filename: 'a.png', relPath: 'inputs/a.png', mime: 'image/png', sizeBytes: 3, url: '', createdAt: '' },
        { id: 'a2', jobId: 'j-q', role: 'layer_ref_image', filename: 'b.png', relPath: 'inputs/a.png', mime: 'image/png', sizeBytes: 3, url: '', createdAt: '' },
      ],
    };
    const cfg = { baseUrl: 'https://example.invalid', apiKey: 'secret', defaults: job.models, tools: { genAdapterPath: '/fake-gen.mjs', ffmpegBin: 'ffmpeg' } } as unknown as ResolvedWorkbenchConfig;
    const specs = await buildLayerExecutionSpecs({ job, plan: job.plan!, recipe, config: cfg, ffmpeg: 'ffmpeg', runner: vi.fn(async () => ({ code: 1, stdout: '', stderr: '' })), options: { cwd: workDir } });
    const runner: ChildRunner = vi.fn(async () => ({ code: 0, stdout: '', stderr: '' }));
    const partialQuotes = {
      [specs[0]!.layer.id]: {
        id: 'q-only-one',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        bodyHash: 'body-1',
        key: specs[0]!.reqHash,
      },
    };
    await expect(
      executeMultiLayerEdits({
        job,
        plan: job.plan!,
        recipe,
        specs,
        config: cfg,
        refClipAbs: refClip,
        outAbs: join(workDir, 'out.mp4'),
        width: 384,
        height: 216,
        fps: 8,
        frames: 4,
        ffmpeg: 'ffmpeg',
        runner,
        genEnv: process.env,
        ffmpegEnv: process.env,
        signal: new AbortController().signal,
        approval: { mode: 'quoted', expires: Date.now() + 60_000, layerQuotes: partialQuotes },
        onLog: () => {},
      }),
    ).rejects.toThrow(/缺少已确认的模型报价/);
    expect(runner).not.toHaveBeenCalled();

    // When all quotes are present, runner writes layer outputs and fpFile is persisted atomically.
    const fullQuotes = {
      ...partialQuotes,
      [specs[1]!.layer.id]: {
        id: 'q-two',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        bodyHash: 'body-2',
        key: specs[1]!.reqHash,
      },
    };
    const producingRunner: ChildRunner = vi.fn(async (_cmd, args) => {
      if (args.includes('-filter_complex') || args.includes('-i')) {
        const out = args.at(-1)!;
        mkdirSync(join(out, '..'), { recursive: true });
        writeFileSync(out, 'muxed');
        return { code: 0, stdout: '', stderr: '' };
      }
      const target = args[3]!;
      mkdirSync(join(target, '..'), { recursive: true });
      writeFileSync(target, 'layer-video');
      return { code: 0, stdout: '', stderr: '' };
    });
    // Producing runner writes fake layer bytes so both workers finish and atomically persist fpFile before muxLayers validates frame clocks.
    await expect(
      executeMultiLayerEdits({
        job,
        plan: job.plan!,
        recipe,
        specs,
        config: cfg,
        refClipAbs: refClip,
        outAbs: join(workDir, 'out.mp4'),
        width: 384,
        height: 216,
        fps: 8,
        frames: 4,
        ffmpeg: 'ffmpeg',
        runner: producingRunner,
        genEnv: process.env,
        ffmpegEnv: process.env,
        signal: new AbortController().signal,
        approval: { mode: 'quoted', expires: Date.now() + 60_000, layerQuotes: fullQuotes },
        onLog: () => {},
      }),
    ).rejects.toThrow(/框选轨迹/);
    expect(readFileSync(specs[0]!.fpFile, 'utf8')).toBe(specs[0]!.fp);
    expect(readFileSync(specs[1]!.fpFile, 'utf8')).toBe(specs[1]!.fp);
    const dirEntries0 = (await import('node:fs')).readdirSync(join(specs[0]!.fpFile, '..'));
    expect(dirEntries0.filter((n) => n.includes('.tmp-'))).toEqual([]);
  });

  it('[Batch 2 R1 P1] rejects prototype-key layer.id (e.g. toString) when checking layerQuotes upfront', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'wb-ml-proto-'));
    dirs.push(workDir);
    mkdirSync(join(workDir, 'inputs'), { recursive: true });
    writeFileSync(join(workDir, 'inputs/a.png'), 'png');
    writeFileSync(join(workDir, 'inputs/ref-clip.mp4'), 'mp4');
    const recipe = createRecipeForPreset('portrait_and_product');
    recipe.layers[0]!.id = 'toString';
    recipe.layers[0]!.refAssetIds = ['a1'];
    recipe.layers[1]!.refAssetIds = ['a2'];
    const mask = Buffer.from([0, ...Array<number>(325).fill(255), 69]).toString('base64');
    const track = { label: 0, fps: 8, segmentation: 'sam2' as const, points: [{ t: 0, box: [0, 0, 1, 1] as [number, number, number, number], others: [], mask }] };
    const job: JobRecord = {
      id: 'j-proto',
      title: 'proto',
      status: 'awaiting_confirm',
      stage: 'video_gen',
      autoRun: false,
      topic: '',
      trimStartSec: 0,
      trimEndSec: 4,
      refVideoDurationSec: 4,
      anchorStrategy: 'source_edit',
      editTarget: 'person',
      voiceMode: 'native_host',
      refAudioText: '',
      models: { llm: '', image: '', video: 'demo', videoResolution: '480P', tts: '' },
      plan: { planVersion: '1', shotCount: 1, referenceDurationSec: 4, aspect: '16:9', hasSplitScreen: false, anchorPrompt: '', beats: [], shots: [{ id: 'source-edit', kind: 'host_talk', seconds: 4, aspect: '16:9', prompt: 'edit' }], editTrack: track, layerTracks: { toString: track, 'layer-product-1': track } },
      recipe,
      estimate: null,
      result: null,
      errorMessage: null,
      workDir,
      createdAt: '',
      updatedAt: '',
      assets: [
        { id: 'a1', jobId: 'j-proto', role: 'person_image', filename: 'a.png', relPath: 'inputs/a.png', mime: 'image/png', sizeBytes: 3, url: '', createdAt: '' },
        { id: 'a2', jobId: 'j-proto', role: 'layer_ref_image', filename: 'b.png', relPath: 'inputs/a.png', mime: 'image/png', sizeBytes: 3, url: '', createdAt: '' },
      ],
    };
    const cfg = { baseUrl: 'https://example.invalid', apiKey: 'secret', defaults: job.models, tools: { genAdapterPath: '/fake-gen.mjs', ffmpegBin: 'ffmpeg' } } as unknown as ResolvedWorkbenchConfig;
    const specs = await buildLayerExecutionSpecs({ job, plan: job.plan!, recipe, config: cfg, ffmpeg: 'ffmpeg', runner: vi.fn(async () => ({ code: 1, stdout: '', stderr: '' })), options: { cwd: workDir } });
    const runner: ChildRunner = vi.fn(async () => ({ code: 0, stdout: '', stderr: '' }));
    const nonProtoQuotes = {
      [specs[1]!.layer.id]: {
        id: 'q-prod',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        bodyHash: 'body-prod',
        key: specs[1]!.reqHash,
      },
    };
    await expect(
      executeMultiLayerEdits({
        job,
        plan: job.plan!,
        recipe,
        specs,
        config: cfg,
        refClipAbs: join(workDir, 'inputs/ref-clip.mp4'),
        outAbs: join(workDir, 'out.mp4'),
        width: 384,
        height: 216,
        fps: 8,
        frames: 4,
        ffmpeg: 'ffmpeg',
        runner,
        genEnv: process.env,
        ffmpegEnv: process.env,
        signal: new AbortController().signal,
        approval: { mode: 'quoted', expires: Date.now() + 60_000, layerQuotes: nonProtoQuotes },
        onLog: () => {},
      }),
    ).rejects.toThrow(/缺少已确认的模型报价/);
    expect(runner).not.toHaveBeenCalled();
  });
});
