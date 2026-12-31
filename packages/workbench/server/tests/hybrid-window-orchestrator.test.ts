import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildHybridBillableUnits,
  buildHybridWindowPlan,
  isHybridWindowJob,
  resolveHybridShotSpans,
} from '../../shared/hybrid-plan.ts';
import { createRecipeForPreset } from '../../shared/recipe.ts';
import { productionQuoteKey, type JobPlan, type JobRecord } from '../../shared/types.ts';
import type { ResolvedWorkbenchConfig } from '../config.ts';
import { EditTickets, editGeneratorReqHash } from '../edit-contract.ts';
import {
  buildHybridEstimateOptions,
  buildHybridExecutionPlan,
  executeHybridWindows,
  validateHybridPlanConstraints,
} from '../hybrid-window-orchestrator.ts';
import { estimateProductionCost } from '../maas-client.ts';
import { defaultChildRunner, type ChildRunner } from '../pipeline.ts';
import { detachDeletedAssetFromRecipe } from '../replacement-slots.ts';
import { editInputKey, sourceEditRequest } from '../source-edit.ts';
import { aggregateLayerPreflights } from '../multi-layer-orchestrator.ts';
import { validateStoryboardConstraints } from '../storyboard.ts';

const tmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function hasFfmpeg(): boolean {
  const res = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' });
  return res.status === 0;
}

function makeTinyClip(outPath: string, durationSec: number, opts?: { color?: string; withAudio?: boolean }) {
  const color = opts?.color ?? 'steelblue';
  const args = opts?.withAudio === false
    ? [
        '-y', '-loglevel', 'error',
        '-f', 'lavfi', '-i', `color=c=${color}:s=320x180:r=25:d=${durationSec}`,
        '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
        outPath,
      ]
    : [
        '-y', '-loglevel', 'error',
        '-f', 'lavfi', '-i', `color=c=${color}:s=320x180:r=25:d=${durationSec}`,
        '-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=48000:duration=${durationSec}`,
        '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-ar', '48000', '-ac', '2',
        '-shortest',
        outPath,
      ];
  const res = spawnSync('ffmpeg', args, { encoding: 'utf8' });
  if (res.status !== 0) throw new Error(`ffmpeg fixture failed: ${res.stderr}`);
}

function makeTinyPng(outPath: string) {
  // Valid 1x1 PNG
  const buf = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  writeFileSync(outPath, buf);
}

function makeConfig(workRoot: string): ResolvedWorkbenchConfig {
  return {
    baseUrl: 'https://maas.example.invalid',
    apiKey: 'test-key-123',
    defaults: {
      llm: 'llm-a',
      image: 'img-a',
      video: 'vid-edit-a',
      videoResolution: '720P',
      tts: 'tts-a',
    },
    tools: {
      repoRoot: workRoot,
      cliPath: join(workRoot, 'cli.mjs'),
      genAdapterPath: join(workRoot, 'gen.mjs'),
      ttsAdapterPath: join(workRoot, 'tts.mjs'),
      ffmpegBin: 'ffmpeg',
      ffmpegAvailable: true,
      chromePath: null,
      vision: null,
    },
  } as unknown as ResolvedWorkbenchConfig;
}

function createFixtureJob(opts: {
  durationSec: number;
  spans: Array<{ shotIndex: number; fromSec: number; toSec: number; speakingOnCamera?: boolean }>;
  policies?: NonNullable<JobRecord['recipe']>['shotPolicies'];
  withBroll?: boolean;
  silentBroll?: boolean;
  voiceMode?: JobRecord['voiceMode'];
  realMedia?: boolean;
}) {
  const workDir = makeTmpDir('wb-hybrid-');
  mkdirSync(join(workDir, 'inputs'), { recursive: true });
  mkdirSync(join(workDir, 'project/assets'), { recursive: true });
  const refClipAbs = join(workDir, 'inputs/ref-clip.mp4');
  const targetImgAbs = join(workDir, 'inputs/target.png');
  const brollAbs = join(workDir, 'inputs/broll.mp4');

  if (opts.realMedia) {
    makeTinyClip(refClipAbs, opts.durationSec, { color: 'navy', withAudio: true });
    makeTinyPng(targetImgAbs);
    if (opts.withBroll) {
      makeTinyClip(brollAbs, 4, { color: 'darkgreen', withAudio: !opts.silentBroll });
    }
  } else {
    writeFileSync(refClipAbs, Buffer.alloc(1024, 1));
    makeTinyPng(targetImgAbs);
    if (opts.withBroll) {
      writeFileSync(brollAbs, Buffer.alloc(1024, 2));
    }
  }

  const recipe = createRecipeForPreset('portrait_swap');
  recipe.layers[0]!.refAssetIds = ['img-1'];
  if (opts.policies) recipe.shotPolicies = opts.policies;
  if (opts.voiceMode === 'clone_narration') {
    recipe.audioMix.mode = 'full_narration_replace';
  }

  const assets: NonNullable<JobRecord['assets']> = [
    {
      id: 'clip-1',
      jobId: 'job-h',
      role: 'ref_clip',
      filename: 'ref-clip.mp4',
      relPath: 'inputs/ref-clip.mp4',
      mime: 'video/mp4',
      sizeBytes: 1024,
      url: '/ref-clip.mp4',
      createdAt: '2026-12-28T00:00:00Z',
    },
    {
      id: 'img-1',
      jobId: 'job-h',
      role: 'person_image',
      filename: 'target.png',
      relPath: 'inputs/target.png',
      mime: 'image/png',
      sizeBytes: 68,
      url: '/target.png',
      createdAt: '2026-12-28T00:00:00Z',
    },
  ];
  if (opts.withBroll) {
    assets.push({
      id: 'broll-1',
      jobId: 'job-h',
      role: 'broll_video',
      filename: 'broll.mp4',
      relPath: 'inputs/broll.mp4',
      mime: 'video/mp4',
      sizeBytes: 1024,
      url: '/broll.mp4',
      createdAt: '2026-12-28T00:00:00Z',
    });
  }

  const job: JobRecord = {
    id: 'job-h',
    title: 'Hybrid Job',
    topic: '测试产品替换与混合编排',
    status: 'awaiting_confirm',
    stage: 'plan',
    autoRun: false,
    anchorStrategy: 'source_edit',
    editTarget: 'person',
    voiceMode: opts.voiceMode ?? 'native_host',
    refAudioText: '',
    trimStartSec: 0,
    trimEndSec: opts.durationSec,
    refVideoDurationSec: opts.durationSec,
    models: {
      llm: 'llm-a',
      image: 'img-a',
      video: 'vid-edit-a',
      videoResolution: '720P',
      tts: 'tts-a',
    },
    recipe,
    assets,
    workDir,
    createdAt: '2026-12-28T00:00:00Z',
    updatedAt: '2026-12-28T00:00:00Z',
    plan: null,
    result: null,
    estimate: null,
    errorMessage: null,
  };

  const plan: JobPlan = {
    planVersion: 'v1',
    editInputKey: editInputKey(job),
    editShotSpans: opts.spans,
    referenceDurationSec: opts.durationSec,
    canvasWidth: 320,
    canvasHeight: 180,
    aspect: '16:9',
    maxClipSec: 15,
    shotCount: opts.spans.length,
    hasSplitScreen: false,
    beats: [],
    anchorPrompt: '',
    shots: [
      {
        id: 'source-edit',
        kind: 'host_talk',
        seconds: Math.ceil(opts.durationSec),
        aspect: '16:9',
        prompt: '替换为图片1中的人物，保持原服装和光线。',
        timelineStartSec: 0,
        timelineEndSec: opts.durationSec,
      },
    ],
  };
  job.plan = plan;
  return { workDir, job, plan, config: makeConfig(workDir), refClipAbs, brollAbs };
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('hybrid window orchestration (S09-S12)', () => {
  it('gates hybrid mode cleanly and preserves legacy productionQuoteKey when shotPolicies absent', () => {
    const { job, plan, config } = createFixtureJob({
      durationSec: 10,
      spans: [{ shotIndex: 0, fromSec: 0, toSec: 10 }],
    });
    expect(isHybridWindowJob(job, plan)).toBe(false);
    const baseKey = productionQuoteKey(job, config);

    job.recipe!.shotPolicies = [{ shotIndex: 0, policy: 'keep_original' }];
    expect(isHybridWindowJob(job, plan)).toBe(true);
    expect(productionQuoteKey(job, config)).not.toBe(baseKey);

    expect(
      resolveHybridShotSpans({
        referenceDurationSec: 12,
        director: { mode: 'local', summary: '', scenes: [{ startSec: 0, endSec: 5, sampleSec: 1, action: '', preserve: '', risk: '' }, { startSec: 5, endSec: 12, sampleSec: 6, action: '', preserve: '', risk: '' }] },
        shots: [],
      }),
    ).toHaveLength(2);
  });

  it('prices each windowGroup and ai_reshoot separately in estimateProductionCost and allows zero-fee jobs', async () => {
    const { job, plan } = createFixtureJob({
      durationSec: 20,
      spans: [
        { shotIndex: 0, fromSec: 0, toSec: 5 },
        { shotIndex: 1, fromSec: 5, toSec: 9 },
        { shotIndex: 2, fromSec: 9, toSec: 14 },
        { shotIndex: 3, fromSec: 14, toSec: 20 },
      ],
      policies: [
        { shotIndex: 0, policy: 'keep_original' },
        { shotIndex: 1, policy: 'local_edit' },
        { shotIndex: 2, policy: 'user_broll_replace', brollAssetId: 'broll-1' },
        { shotIndex: 3, policy: 'ai_reshoot' },
      ],
      withBroll: true,
    });
    const hybridOpts = buildHybridEstimateOptions(job, plan);
    expect(hybridOpts.editWindows.map((w) => [w.id, w.kind, w.seconds])).toEqual([
      ['win-1', 'local_edit', 4],
      ['reshoot-3', 'ai_reshoot', 6],
    ]);

    const est = await estimateProductionCost(
      'https://example.invalid',
      'fixture',
      job.models,
      plan.shots,
      'native_host',
      0,
      async () => Response.json({ data: { currency: 'CNY', pricing_unit: 'video_second', unit_price: 1 } }),
      undefined,
      hybridOpts,
    );
    expect(est.items.map((i) => [i.clipId, i.estimatedCny])).toEqual([
      ['win-1', 4],
      ['reshoot-3', 6],
    ]);

    const zeroEst = await estimateProductionCost(
      'https://example.invalid',
      'fixture',
      job.models,
      plan.shots,
      'clone_narration',
      1000,
      async (url) =>
        Response.json({
          data: {
            currency: 'CNY',
            pricing_unit: String(url).endsWith('/tts-a') ? '1k_chars' : 'video_second',
            unit_price: 2,
          },
        }),
      undefined,
      { sourceEdit: true, editNarration: true, editWindows: [] },
    );
    expect(zeroEst.items.map((i) => [i.clipId, i.estimatedCny])).toEqual([[undefined, 2]]);
  });

  it('validates oversize, >60s, missing/symlink broll, and layered_mux conflicts fail-closed', () => {
    const oversize = createFixtureJob({
      durationSec: 20,
      spans: [{ shotIndex: 0, fromSec: 0, toSec: 20 }],
    });
    expect(() => validateHybridPlanConstraints(oversize.job, oversize.plan)).toThrow(/超过 15s/);
    expect(validateStoryboardConstraints(oversize.plan).ok).toBe(false);
    expect(validateStoryboardConstraints(oversize.plan, { hybridSourceEdit: true }).ok).toBe(true);

    const tooLong = createFixtureJob({
      durationSec: 60,
      spans: [
        { shotIndex: 0, fromSec: 0, toSec: 15 },
        { shotIndex: 1, fromSec: 15, toSec: 60 },
      ],
    });
    tooLong.job.trimEndSec = 65;
    tooLong.plan.referenceDurationSec = 65;
    expect(() => validateHybridPlanConstraints(tooLong.job, tooLong.plan)).toThrow(/4–60 秒/);

    const oversizeReshoot = createFixtureJob({
      durationSec: 18,
      spans: [{ shotIndex: 0, fromSec: 0, toSec: 18 }],
      policies: [{ shotIndex: 0, policy: 'ai_reshoot' }],
    });
    expect(() => validateHybridPlanConstraints(oversizeReshoot.job, oversizeReshoot.plan)).toThrow(/AI 重拍单段上限 15s/);

    const missingBroll = createFixtureJob({
      durationSec: 10,
      spans: [{ shotIndex: 0, fromSec: 0, toSec: 10 }],
      policies: [{ shotIndex: 0, policy: 'user_broll_replace' }],
    });
    expect(() => validateHybridPlanConstraints(missingBroll.job, missingBroll.plan)).toThrow(/尚未上传或关联有效的 B-roll/);

    const symlinkCase = createFixtureJob({
      durationSec: 10,
      spans: [{ shotIndex: 0, fromSec: 0, toSec: 10 }],
      policies: [{ shotIndex: 0, policy: 'user_broll_replace', brollAssetId: 'broll-1' }],
      withBroll: true,
    });
    const outsideFile = join(makeTmpDir('wb-outside-'), 'secret.mp4');
    writeFileSync(outsideFile, Buffer.alloc(512, 9));
    rmSync(symlinkCase.brollAbs, { force: true });
    symlinkSync(outsideFile, symlinkCase.brollAbs);
    expect(() => validateHybridPlanConstraints(symlinkCase.job, symlinkCase.plan)).toThrow(/缺失或非法/);

    const layered = createFixtureJob({
      durationSec: 20,
      spans: [
        { shotIndex: 0, fromSec: 0, toSec: 10 },
        { shotIndex: 1, fromSec: 10, toSec: 20 },
      ],
    });
    const twoLayerRecipe = createRecipeForPreset('portrait_and_product');
    twoLayerRecipe.layers[0]!.refAssetIds = ['img-1'];
    twoLayerRecipe.layers[1]!.refAssetIds = ['img-1'];
    layered.job.recipe = twoLayerRecipe;
    layered.plan.layerStrategyResolved = 'layered_mux';
    layered.plan.editInputKey = editInputKey(layered.job);
    // Without layerTracks, multi-window layered_mux still fails closed asking for tracks.
    expect(() => validateHybridPlanConstraints(layered.job, layered.plan)).toThrow(/缺少跟踪轨迹/);
    // Once layerTracks (matching template fps) are present, multi-window layered_mux is unlocked.
    mkdirSync(join(layered.workDir, 'template'), { recursive: true });
    writeFileSync(join(layered.workDir, 'template/template.json'), JSON.stringify({ canvas: { fps: 8, width: 320, height: 180 } }));
    const fullPts = Array.from({ length: 160 }, (_, i) => ({
      t: i / 8,
      box: [0.1, 0.1, 0.3, 0.6] as [number, number, number, number],
      others: [],
    }));
    layered.plan.layerTracks = {
      [twoLayerRecipe.layers[0]!.id]: { label: 0, fps: 8, points: fullPts },
      [twoLayerRecipe.layers[1]!.id]: { label: 39, fps: 8, points: fullPts },
    };
    expect(() => validateHybridPlanConstraints(layered.job, layered.plan)).not.toThrow();
    // joint_single_call fallback stays intact.
    layered.plan.layerStrategyResolved = 'joint_single_call';
    expect(() => validateHybridPlanConstraints(layered.job, layered.plan)).not.toThrow();

    // detachDeletedAssetFromRecipe clears dangling brollAssetId
    const detachCase = createFixtureJob({
      durationSec: 10,
      spans: [{ shotIndex: 0, fromSec: 0, toSec: 10 }],
      policies: [{ shotIndex: 0, policy: 'user_broll_replace', brollAssetId: 'broll-1' }],
      withBroll: true,
    });
    const detached = detachDeletedAssetFromRecipe(detachCase.job, 'broll-1');
    expect(detached?.shotPolicies?.[0]?.brollAssetId).toBeUndefined();
  });

  it('handles zero-fee hybrid preflight without HTTP and quotes mixed local_edit + ai_reshoot units accurately', async () => {
    const zero = createFixtureJob({
      durationSec: 10,
      spans: [
        { shotIndex: 0, fromSec: 0, toSec: 5 },
        { shotIndex: 1, fromSec: 5, toSec: 10 },
      ],
      policies: [
        { shotIndex: 0, policy: 'keep_original' },
        { shotIndex: 1, policy: 'user_broll_replace', brollAssetId: 'broll-1' },
      ],
      withBroll: true,
    });
    const tickets = new EditTickets();
    const zeroFetch = vi.fn(async () => {
      throw new Error('must not call network for zero-fee hybrid job');
    });
    const zeroPreflight = await tickets.prepare(
      zero.job,
      zero.config,
      [],
      new AbortController().signal,
      zeroFetch as unknown as typeof fetch,
      [],
    );
    expect(zeroPreflight.mode).toBe('cached');
    expect(zeroPreflight.strategy).toBe('hybrid_windows');
    expect(zeroFetch).not.toHaveBeenCalled();

    // Mixed local_edit (<4s padded to 4s) + ai_reshoot + keep_original
    const mixed = createFixtureJob({
      durationSec: 12,
      spans: [
        { shotIndex: 0, fromSec: 0, toSec: 4 },
        { shotIndex: 1, fromSec: 4, toSec: 6.5 },
        { shotIndex: 2, fromSec: 6.5, toSec: 12 },
      ],
      policies: [
        { shotIndex: 0, policy: 'keep_original' },
        { shotIndex: 1, policy: 'local_edit' },
        { shotIndex: 2, policy: 'ai_reshoot' },
      ],
    });
    const preflightBodies: Record<string, unknown>[] = [];
    const fakeSend: typeof fetch = async (url, init) => {
      const u = String(url);
      if (u.endsWith('/v1/models')) {
        return Response.json({
          data: [
            {
              id: 'vid-edit-a',
              output_modality: 'video',
              resolutions: ['720P'],
              supports_real_person_assets: true,
            },
          ],
        });
      }
      if (u.endsWith('/v1/video/integration-profile')) {
        return Response.json({
          data: {
            model_name: 'vid-edit-a',
            profile_revision: 'rev-1',
            media_limits: { max_images: 3, max_videos: 1, max_video_seconds: 15 },
            parameters: { duration: { minimum: 4, maximum: 15 } },
            scenarios: [
              { required_fields: ['model', 'prompt', 'reference_videos'], optional_fields: ['reference_images'] },
              { required_fields: ['model', 'prompt', 'first_frame_image'] },
            ],
          },
        });
      }
      if (u.endsWith('/v1/video/generations/preflight')) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        preflightBodies.push(body);
        const isEdit = Array.isArray(body.reference_videos);
        return Response.json({
          data: {
            model_name: 'vid-edit-a',
            profile_revision: 'rev-1',
            quote_id: isEdit ? 'q-win-1' : 'q-reshoot-2',
            expires_at: new Date(Date.now() + 60_000).toISOString(),
            currency: 'CNY',
            estimated_cost_amount: isEdit ? '1.20' : '1.80',
            reserve_amount: isEdit ? '1.50' : '2.00',
          },
        });
      }
      throw new Error(`unexpected url ${u}`);
    };
    const fakeCutRunner: ChildRunner = async (_cmd, args) => {
      const out = args.at(-1)!;
      if (out.endsWith('.mp4')) {
        mkdirSync(join(out, '..'), { recursive: true });
        writeFileSync(out, Buffer.alloc(512, 3));
      }
      return { code: 0, stdout: '', stderr: '' };
    };
    const preflight = await tickets.prepare(
      mixed.job,
      mixed.config,
      [],
      new AbortController().signal,
      fakeSend,
      [],
      fakeCutRunner,
    );
    expect(preflight.mode).toBe('quoted');
    expect(preflight.strategy).toBe('hybrid_windows');
    expect(preflight.estimated).toBe('3.00');
    expect(preflight.reserve).toBe('3.50');
    expect(preflightBodies).toHaveLength(2);
    expect(preflightBodies[0]).toHaveProperty('reference_videos');
    expect(preflightBodies[0]).not.toHaveProperty('first_frame_image');
    expect(preflightBodies[1]).toHaveProperty('first_frame_image');
    expect(preflightBodies[1]).not.toHaveProperty('reference_videos');

    // Mutating shotPolicies invalidates ticket immediately
    const mutated = structuredClone(mixed.job);
    mutated.recipe!.shotPolicies![0]!.policy = 'local_edit';
    expect(() => tickets.take(mutated, mixed.config, [], preflight.ticket)).toThrow(/预检已过期或请求发生变化/);

    // Original ticket succeeds cleanly
    const approval = tickets.take(mixed.job, mixed.config, [], preflight.ticket);
    expect(approval.layerQuotes?.['win-1']?.id).toBe('q-win-1');
    expect(approval.layerQuotes?.['reshoot-2']?.id).toBe('q-reshoot-2');
  });

  it('executes all 4 policies with real FFmpeg, trims <4s padded window back, resumes sidecars, and caches reruns', async () => {
    if (!hasFfmpeg()) return;
    const { workDir, job, plan, config } = createFixtureJob({
      durationSec: 16,
      spans: [
        { shotIndex: 0, fromSec: 0, toSec: 4 },
        { shotIndex: 1, fromSec: 4, toSec: 6.5 },
        { shotIndex: 2, fromSec: 6.5, toSec: 10.5 },
        { shotIndex: 3, fromSec: 10.5, toSec: 16 },
      ],
      policies: [
        { shotIndex: 0, policy: 'keep_original' },
        { shotIndex: 1, policy: 'local_edit' },
        { shotIndex: 2, policy: 'user_broll_replace', brollAssetId: 'broll-1' },
        { shotIndex: 3, policy: 'ai_reshoot' },
      ],
      withBroll: true,
      silentBroll: true,
      realMedia: true,
    });

    const adapterCalls: Array<{ payload: Record<string, unknown>; dest: string }> = [];
    const hybridRunner: ChildRunner = async (cmd, args, opts) => {
      if (cmd === process.execPath && args[0] === config.tools.genAdapterPath) {
        const reqPath = args[2]!;
        const dest = args[3]!;
        const payload = JSON.parse(readFileSync(reqPath, 'utf8')) as Record<string, unknown>;
        adapterCalls.push({ payload, dest });
        makeTinyClip(dest, Number(payload.seconds), { color: 'purple', withAudio: payload.audio !== false });
        return { code: 0, stdout: '{}', stderr: '' };
      }
      return defaultChildRunner(cmd, args, opts);
    };

    const outAbs = join(workDir, 'project/assets/source-edit-mux.mp4');
    const approval = {
      mode: 'quoted' as const,
      expires: Date.now() + 60_000,
      layerQuotes: {
        'win-1': { id: 'q-win-1', expiresAt: new Date(Date.now() + 60_000).toISOString(), bodyHash: 'a'.repeat(64), key: 'k1' },
        'reshoot-3': { id: 'q-reshoot-3', expiresAt: new Date(Date.now() + 60_000).toISOString(), bodyHash: 'b'.repeat(64), key: 'k2' },
      },
    };
    const res = await executeHybridWindows({
      job,
      plan,
      config,
      approval,
      outAbs,
      width: 320,
      height: 180,
      fps: 25,
      ffmpegBin: 'ffmpeg',
      runner: hybridRunner,
      genEnv: process.env,
      ffmpegEnv: process.env,
      signal: new AbortController().signal,
    });

    expect(res.deletedMidGen).toBe(false);
    expect(res.windowCount).toBe(1);
    expect(res.reshootCount).toBe(1);
    expect(res.zeroFeeCount).toBe(2);
    expect(Math.abs(res.totalDurationSec - 16)).toBeLessThanOrEqual(0.05);
    expect(existsSync(outAbs)).toBe(true);

    const probe = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type', '-of', 'json', outAbs], { encoding: 'utf8' });
    const probed = JSON.parse(probe.stdout) as { format: { duration: string }; streams: Array<{ codec_type: string }> };
    expect(probed.streams.some((s) => s.codec_type === 'audio')).toBe(true);
    expect(Math.abs(Number(probed.format.duration) - 16)).toBeLessThanOrEqual(0.15);

    // local_edit segment [4, 6.5] must retain non-silent original source audio in native_host mode
    const volRes = spawnSync(
      'ffmpeg',
      ['-hide_banner', '-ss', '4.2', '-t', '2.0', '-i', outAbs, '-af', 'volumedetect', '-f', 'null', '-'],
      { encoding: 'utf8' },
    );
    const meanMatch = /mean_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/.exec(`${volRes.stderr}\n${volRes.stdout}`);
    expect(meanMatch).not.toBeNull();
    expect(Number(meanMatch![1])).toBeGreaterThan(-40);

    expect(adapterCalls).toHaveLength(2);
    const editCall = adapterCalls.find((c) => Array.isArray(c.payload.videos))!;
    const reshootCall = adapterCalls.find((c) => typeof c.payload.firstFrame === 'string')!;
    expect(editCall.payload.seconds).toBe(4);
    expect(String(editCall.payload.prompt)).toContain('跨段一致性约束');
    expect(editCall.payload.maasQuote).toMatchObject({ id: 'q-win-1' });
    expect(reshootCall.payload.seconds).toBe(6);
    expect(reshootCall.payload).not.toHaveProperty('videos');
    expect(reshootCall.payload).not.toHaveProperty('images');
    expect(String(reshootCall.payload.prompt)).not.toContain('编辑视频1');
    expect(reshootCall.payload.maasQuote).toMatchObject({ id: 'q-reshoot-3' });

    // Re-run hits disk cache with 0 new adapter calls
    adapterCalls.length = 0;
    const res2 = await executeHybridWindows({
      job,
      plan,
      config,
      approval: { mode: 'cached', expires: Date.now() + 60_000 },
      outAbs,
      width: 320,
      height: 180,
      fps: 25,
      ffmpegBin: 'ffmpeg',
      runner: hybridRunner,
      genEnv: process.env,
      ffmpegEnv: process.env,
      signal: new AbortController().signal,
    });
    expect(res2.deletedMidGen).toBe(false);
    expect(adapterCalls).toHaveLength(0);

    // redoUnitIds forces regeneration of only the requested cached unit
    adapterCalls.length = 0;
    await executeHybridWindows({
      job,
      plan,
      config,
      redoUnitIds: ['win-1'],
      approval: {
        mode: 'quoted',
        expires: Date.now() + 60_000,
        layerQuotes: {
          'win-1': { id: 'q-win-1-redo', expiresAt: new Date(Date.now() + 60_000).toISOString(), bodyHash: 'c'.repeat(64), key: 'k3' },
        },
      },
      outAbs,
      width: 320,
      height: 180,
      fps: 25,
      ffmpegBin: 'ffmpeg',
      runner: hybridRunner,
      genEnv: process.env,
      ffmpegEnv: process.env,
      signal: new AbortController().signal,
    });
    expect(adapterCalls).toHaveLength(1);
    expect(adapterCalls[0]!.payload.maasQuote).toMatchObject({ id: 'q-win-1-redo' });

    // Corrupt staging sidecar fails closed
    const execPlan = await buildHybridExecutionPlan({
      job,
      plan,
      config,
      fps: 25,
      ffmpegBin: 'ffmpeg',
      runner: hybridRunner,
      options: { cwd: workDir, env: process.env, signal: new AbortController().signal },
    });
    const winUnit = execPlan.units.find((u) => u.id === 'win-1')!;
    writeFileSync(`${winUnit.stagingPath}.maas-job.json`, '{corrupt-json');
    await expect(
      buildHybridExecutionPlan({
        job,
        plan,
        config,
        fps: 25,
        ffmpegBin: 'ffmpeg',
        runner: hybridRunner,
        options: { cwd: workDir, env: process.env, signal: new AbortController().signal },
      }),
    ).rejects.toThrow(/回执损坏或状态不明/);

    // Matching sidecar executes with resumeOnly: true
    rmSync(`${winUnit.stagingPath}.maas-job.json`, { force: true });
    const reqHash = editGeneratorReqHash(job.models.video, job.models.videoResolution, winUnit.edit!, config);
    writeFileSync(`${winUnit.outPath}.maas-job.json`, JSON.stringify({ jobId: 'remote-1', reqHash }));
    adapterCalls.length = 0;
    await executeHybridWindows({
      job,
      plan,
      config,
      approval: { mode: 'quoted', expires: Date.now() + 60_000, layerQuotes: {} },
      outAbs,
      width: 320,
      height: 180,
      fps: 25,
      ffmpegBin: 'ffmpeg',
      runner: hybridRunner,
      genEnv: process.env,
      ffmpegEnv: process.env,
      signal: new AbortController().signal,
    });
    expect(adapterCalls).toHaveLength(1);
    expect(adapterCalls[0]!.payload.resumeOnly).toBe(true);
    expect(adapterCalls[0]!.payload).not.toHaveProperty('maasQuote');
  }, 20_000);

  it('rejects missing upfront quotes, keeps siblings alive on error, blocks mixed currencies, and flags oversize estimates', async () => {
    // 1. sourceEditRequest rejects <=15s hybrid job
    const shortHybrid = createFixtureJob({
      durationSec: 10,
      spans: [
        { shotIndex: 0, fromSec: 0, toSec: 5 },
        { shotIndex: 1, fromSec: 5, toSec: 10 },
      ],
      policies: [
        { shotIndex: 0, policy: 'keep_original' },
        { shotIndex: 1, policy: 'local_edit' },
      ],
    });
    expect(() => sourceEditRequest(shortHybrid.job, shortHybrid.plan)).toThrow(/不支持单次整段编辑请求/);

    // 2. Upfront quote check stops before any concurrent worker submits
    const twoUnits = createFixtureJob({
      durationSec: 12,
      spans: [
        { shotIndex: 0, fromSec: 0, toSec: 5 },
        { shotIndex: 1, fromSec: 5, toSec: 12 },
      ],
      policies: [
        { shotIndex: 0, policy: 'local_edit' },
        { shotIndex: 1, policy: 'ai_reshoot' },
      ],
    });
    const dispatched: string[] = [];
    const stubRunner: ChildRunner = async (cmd, args) => {
      if (cmd === process.execPath) {
        dispatched.push(args[2]!);
        return { code: 0, stdout: '{}', stderr: '' };
      }
      const out = args.at(-1)!;
      if (out.endsWith('.mp4')) {
        mkdirSync(join(out, '..'), { recursive: true });
        writeFileSync(out, Buffer.alloc(256, 4));
      }
      return { code: 0, stdout: '', stderr: '' };
    };
    await expect(
      executeHybridWindows({
        job: twoUnits.job,
        plan: twoUnits.plan,
        config: twoUnits.config,
        approval: {
          mode: 'quoted',
          expires: Date.now() + 60_000,
          layerQuotes: {
            'win-1': { id: 'q1', expiresAt: new Date(Date.now() + 60_000).toISOString(), bodyHash: 'a'.repeat(64), key: 'k1' },
          },
        },
        outAbs: join(twoUnits.workDir, 'project/assets/out.mp4'),
        width: 320,
        height: 180,
        fps: 25,
        ffmpegBin: 'ffmpeg',
        runner: stubRunner,
        genEnv: process.env,
        ffmpegEnv: process.env,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(/缺少已确认的模型报价/);
    expect(dispatched).toEqual([]);

    // 3. Sibling failure does NOT SIGKILL-abort an already-started sibling
    let siblingSignalAborted = false;
    let firstStarted!: () => void;
    const gate = new Promise<void>((r) => { firstStarted = r; });
    const siblingRunner: ChildRunner = async (cmd, args, opts) => {
      if (cmd === process.execPath) {
        const reqPath = args[2]!;
        if (reqPath.includes('win-1')) {
          firstStarted();
          await new Promise((r) => setTimeout(r, 40));
          siblingSignalAborted = opts?.signal?.aborted ?? false;
          writeFileSync(args[3]!, Buffer.alloc(256, 5));
          return { code: 0, stdout: '{}', stderr: '' };
        }
        await gate;
        return { code: 1, stdout: '', stderr: 'reshoot boom' };
      }
      const out = args.at(-1)!;
      if (out.endsWith('.mp4')) {
        mkdirSync(join(out, '..'), { recursive: true });
        writeFileSync(out, Buffer.alloc(256, 4));
      }
      return { code: 0, stdout: '', stderr: '' };
    };
    await expect(
      executeHybridWindows({
        job: twoUnits.job,
        plan: twoUnits.plan,
        config: twoUnits.config,
        approval: { mode: 'legacy', expires: Date.now() + 60_000 },
        outAbs: join(twoUnits.workDir, 'project/assets/out.mp4'),
        width: 320,
        height: 180,
        fps: 25,
        ffmpegBin: 'ffmpeg',
        runner: siblingRunner,
        genEnv: process.env,
        ffmpegEnv: process.env,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(/reshoot boom/);
    expect(siblingSignalAborted).toBe(false);

    // 4. Mixed currencies fail closed in hybrid EditTickets.prepare & keep notice in aggregateLayerPreflights
    const mixedCurrency = createFixtureJob({
      durationSec: 12,
      spans: [
        { shotIndex: 0, fromSec: 0, toSec: 5 },
        { shotIndex: 1, fromSec: 5, toSec: 12 },
      ],
      policies: [
        { shotIndex: 0, policy: 'local_edit' },
        { shotIndex: 1, policy: 'ai_reshoot' },
      ],
    });
    const tickets = new EditTickets();
    const mixedCurrencySend: typeof fetch = async (url, init) => {
      const u = String(url);
      if (u.endsWith('/v1/models')) return Response.json({ data: [{ id: 'vid-edit-a', output_modality: 'video', resolutions: ['720P'], supports_real_person_assets: true }] });
      if (u.endsWith('/v1/video/integration-profile')) {
        return Response.json({
          data: {
            model_name: 'vid-edit-a',
            profile_revision: 'rev-1',
            media_limits: { max_images: 3, max_videos: 1, max_video_seconds: 15 },
            parameters: { duration: { minimum: 4, maximum: 15 } },
            scenarios: [
              { required_fields: ['model', 'prompt', 'reference_videos'], optional_fields: ['reference_images'] },
              { required_fields: ['model', 'prompt', 'first_frame_image'] },
            ],
          },
        });
      }
      if (u.endsWith('/v1/video/generations/preflight')) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        const isEdit = Array.isArray(body.reference_videos);
        return Response.json({
          data: {
            model_name: 'vid-edit-a',
            profile_revision: 'rev-1',
            quote_id: isEdit ? 'q-cny' : 'q-usd',
            expires_at: new Date(Date.now() + 60_000).toISOString(),
            currency: isEdit ? 'CNY' : 'USD',
            estimated_cost_amount: '1.00',
            reserve_amount: '1.00',
          },
        });
      }
      throw new Error(`unexpected ${u}`);
    };
    await expect(
      tickets.prepare(mixedCurrency.job, mixedCurrency.config, [], new AbortController().signal, mixedCurrencySend, [], stubRunner),
    ).rejects.toThrow(/不一致的计价币种/);
    const agg = aggregateLayerPreflights(
      [
        { layerId: 'a', label: 'A', mode: 'quoted', currency: 'CNY', estimated: '1', reserve: '1', warning: 'old receipt' },
        { layerId: 'b', label: 'B', mode: 'quoted', currency: 'USD', estimated: '2', reserve: '2' },
      ],
      'layered_mux',
    );
    expect(agg.warning).toContain('old receipt');
    expect(agg.warning).toContain('币种不一致');

    // 5. Oversize billable units preserve oversize flag
    const oversizePlan = buildHybridWindowPlan([{ shotIndex: 0, fromSec: 0, toSec: 20 }], undefined, 20);
    expect(buildHybridBillableUnits(oversizePlan)[0]?.oversize).toBe(true);
  });

  it('slices and shifts editTrack timestamps per WindowGroup in local_edit prompts', async () => {
    const tracked = createFixtureJob({
      durationSec: 20,
      spans: [
        { shotIndex: 0, fromSec: 0, toSec: 10 },
        { shotIndex: 1, fromSec: 10, toSec: 20 },
      ],
    });
    tracked.job.assets!.push({
      id: 'vid-1',
      jobId: 'job-h',
      role: 'ref_video',
      filename: 'ref.mp4',
      relPath: 'inputs/ref-clip.mp4',
      mime: 'video/mp4',
      sizeBytes: 1024,
      url: '/ref.mp4',
      createdAt: '2026-12-28T00:00:00Z',
    });
    const points = Array.from({ length: 81 }, (_, i) => {
      const t = Number((i * 0.25).toFixed(2));
      if (t === 2) return { t, box: [0.1, 0.1, 0.3, 0.8] as [number, number, number, number], others: [], manual: true as const };
      if (t === 2.25 || t === 2.5) return { t, box: [0.1, 0.1, 0.3, 0.8] as [number, number, number, number], others: [] };
      if (t === 15) return { t, box: [0.6, 0.1, 0.3, 0.8] as [number, number, number, number], others: [], manual: true as const };
      return { t, box: null, others: [] };
    });
    tracked.job.editBox = {
      assetId: 'vid-1',
      atSec: 2,
      x: 0.1,
      y: 0.1,
      w: 0.3,
      h: 0.8,
      additional: [{ assetId: 'vid-1', atSec: 15, x: 0.6, y: 0.1, w: 0.3, h: 0.8 }],
    };
    const track = { label: 0, fps: 4, points };
    tracked.plan.editTrack = track;
    tracked.plan.editInputKey = editInputKey(tracked.job, track);
    const stubRunner: ChildRunner = async (_cmd, args) => {
      const out = args.at(-1)!;
      if (out.endsWith('.mp4')) {
        mkdirSync(join(out, '..'), { recursive: true });
        writeFileSync(out, Buffer.alloc(256, 4));
      }
      return { code: 0, stdout: '', stderr: '' };
    };
    const execPlan = await buildHybridExecutionPlan({
      job: tracked.job,
      plan: tracked.plan,
      config: tracked.config,
      fps: 25,
      ffmpegBin: 'ffmpeg',
      runner: stubRunner,
      options: { cwd: tracked.workDir, env: process.env, signal: new AbortController().signal },
    });
    const win1 = execPlan.units.find((u) => u.id === 'win-1')!;
    const win2 = execPlan.units.find((u) => u.id === 'win-2')!;
    expect(win1.edit?.prompt).toContain('2.00秒[10.0,10.0,30.0,80.0]');
    expect(win1.edit?.prompt).not.toContain('15.00秒');
    expect(win2.edit?.prompt).toContain('5.00秒[60.0,10.0,30.0,80.0]');
    expect(win2.edit?.prompt).not.toContain('2.00秒');
    expect(win2.edit?.prompt).not.toContain('15.00秒');

    // Window with no track boxes emits no timestamp coordinate guide
    tracked.job.recipe!.shotPolicies = [
      { shotIndex: 0, policy: 'keep_original' },
      { shotIndex: 1, policy: 'local_edit' },
    ];
    tracked.job.editBox = { assetId: 'vid-1', atSec: 2, x: 0.1, y: 0.1, w: 0.3, h: 0.8 };
    tracked.plan.editTrack = {
      label: 0,
      fps: 4,
      points: points.map((p) => ({
        ...p,
        manual: undefined,
        box: p.t >= 10 ? null : p.box,
      })),
    };
    tracked.plan.editInputKey = editInputKey(tracked.job, tracked.plan.editTrack);
    const emptyTrackPlan = await buildHybridExecutionPlan({
      job: tracked.job,
      plan: tracked.plan,
      config: tracked.config,
      fps: 25,
      ffmpegBin: 'ffmpeg',
      runner: stubRunner,
      options: { cwd: tracked.workDir, env: process.env, signal: new AbortController().signal },
    });
    const shiftedWin = emptyTrackPlan.units.find((u) => u.id === 'win-1')!;
    expect(shiftedWin.edit?.prompt).toContain('只替换人物');
    expect(shiftedWin.edit?.prompt).not.toContain('秒[');
  });

  it('builds consistent billable units across >15s greedy clustering', () => {
    const plan = buildHybridWindowPlan(
      [
        { shotIndex: 0, fromSec: 0, toSec: 7 },
        { shotIndex: 1, fromSec: 7, toSec: 13 },
        { shotIndex: 2, fromSec: 13, toSec: 20 },
      ],
      undefined,
      20,
    );
    const units = buildHybridBillableUnits(plan);
    expect(units).toHaveLength(2);
    expect(units.map((u) => u.id)).toEqual(['win-1', 'win-2']);
  });

  it('[Batch 2 P1-7] binds job.topic into productionQuoteKey (source_edit only) and EditTickets.take()', async () => {
    const f = createFixtureJob({
      durationSec: 10,
      spans: [
        { shotIndex: 0, fromSec: 0, toSec: 5 },
        { shotIndex: 1, fromSec: 5, toSec: 10 },
      ],
      policies: [
        { shotIndex: 0, policy: 'local_edit' },
        { shotIndex: 1, policy: 'ai_reshoot' },
      ],
    });
    const baseKey = productionQuoteKey(f.job, f.config);
    const alteredTopicKey = productionQuoteKey({ ...f.job, topic: '全新改写的带货主题' }, f.config);
    expect(alteredTopicKey).not.toBe(baseKey);

    const legacyJob = { ...f.job, anchorStrategy: 'faithful_bg' as const };
    expect(productionQuoteKey({ ...legacyJob, topic: 'B' }, f.config)).toBe(
      productionQuoteKey({ ...legacyJob, topic: 'A' }, f.config),
    );

    const send: typeof fetch = async (url) => {
      const u = String(url);
      if (u.endsWith('/v1/models')) return Response.json({ data: [{ id: 'vid-edit-a', output_modality: 'video', resolutions: ['720P'], supports_real_person_assets: true }] });
      if (u.endsWith('/v1/video/integration-profile')) {
        return Response.json({
          data: {
            model_name: 'vid-edit-a',
            profile_revision: 'rev-1',
            media_limits: { max_images: 3, max_videos: 1, max_video_seconds: 15 },
            parameters: { duration: { minimum: 4, maximum: 15 } },
            scenarios: [
              { required_fields: ['model', 'prompt', 'reference_videos'], optional_fields: ['reference_images'] },
              { required_fields: ['model', 'prompt', 'first_frame_image'] },
            ],
          },
        });
      }
      if (u.endsWith('/v1/video/generations/preflight')) {
        return Response.json({
          data: {
            model_name: 'vid-edit-a',
            profile_revision: 'rev-1',
            quote_id: 'q-topic',
            expires_at: new Date(Date.now() + 60_000).toISOString(),
            currency: 'CNY',
            estimated_cost_amount: '1.00',
            reserve_amount: '1.00',
          },
        });
      }
      throw new Error(`unexpected ${u}`);
    };
    const stubRunner: ChildRunner = async (_cmd, args) => {
      const out = args.at(-1)!;
      if (out.endsWith('.mp4')) {
        mkdirSync(join(out, '..'), { recursive: true });
        writeFileSync(out, Buffer.alloc(256, 4));
      }
      return { code: 0, stdout: '', stderr: '' };
    };
    const tickets = new EditTickets();
    const view = await tickets.prepare(f.job, f.config, [], new AbortController().signal, send, [], stubRunner);
    expect(() =>
      tickets.take({ ...f.job, topic: '确认后偷偷篡改主题' }, f.config, [], view.ticket, []),
    ).toThrow(/预检已过期或请求发生变化/);
  });
});
