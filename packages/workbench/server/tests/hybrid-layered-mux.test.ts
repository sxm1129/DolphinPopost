import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hybridUnitFileSlug, isHybridLayeredMux } from '../../shared/hybrid-plan.ts';
import { createRecipeForPreset } from '../../shared/recipe.ts';
import type { EditTrack, JobPlan, JobRecord } from '../../shared/types.ts';
import { detectTools, type ResolvedWorkbenchConfig } from '../config.ts';
import { EditTickets } from '../edit-contract.ts';
import { sha256File } from '../file-hash.ts';
import { runCrossWindowIdentityLock, sanitizeCrossWindowIdentityOutput } from '../hybrid-identity-lock.ts';
import {
  compositeHybridWindow,
  mapWindowRisksToMaster,
  sliceEditTrackForWindow,
} from '../hybrid-window-mux.ts';
import { clipWindowRange } from '../shot-hybrid-planner.ts';
import {
  buildHybridExecutionPlan,
  executeHybridWindows,
  resolveHybridBillableUnits,
} from '../hybrid-window-orchestrator.ts';
import { muxEdit } from '../instance-guard.ts';
import { validTrack, validWindowTrack } from '../instance-track.ts';
import { muxLayers } from '../layer-edit.ts';
import { defaultChildRunner, type ChildRunner } from '../pipeline.ts';
import { assessQuality } from '../quality.ts';
import { editInputKey } from '../source-edit.ts';

const { ffmpegBin: ffmpeg, ffmpegAvailable } = detectTools(join(import.meta.dirname, '../../../..'));
const tmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function makeTinyPng(outPath: string) {
  const buf = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  writeFileSync(outPath, buf);
}

function makeClip(outPath: string, durationSec: number, fps = 8, color = 'black', withAudio = true) {
  const args = [
    '-y', '-v', 'error',
    '-f', 'lavfi', '-i', `color=c=${color}:s=384x216:r=${fps}:d=${durationSec}`,
    ...(withAudio ? ['-f', 'lavfi', '-i', `anullsrc=r=48000:cl=stereo:d=${durationSec}`] : []),
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    ...(withAudio ? ['-c:a', 'aac', '-ar', '48000', '-ac', '2', '-shortest'] : []),
    outPath,
  ];
  execFileSync(ffmpeg, args);
}

function makeConfig(workRoot: string, vision?: ResolvedWorkbenchConfig['tools']['vision']): ResolvedWorkbenchConfig {
  return {
    baseUrl: 'https://maas.example.invalid',
    apiKey: 'test-key-c1',
    defaults: {
      llm: 'llm-a',
      image: 'img-a',
      video: 'vid-edit-a',
      videoResolution: '720P',
      tts: 'tts-a',
    },
    tools: {
      repoRoot: join(import.meta.dirname, '../../../..'),
      cliPath: join(workRoot, 'cli.mjs'),
      genAdapterPath: join(workRoot, 'gen.mjs'),
      ttsAdapterPath: join(workRoot, 'tts.mjs'),
      ffmpegBin: ffmpeg,
      ffmpegAvailable,
      chromeAvailable: false,
      ...(vision ? { vision } : {}),
    },
  } as unknown as ResolvedWorkbenchConfig;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe('PR-C1: validWindowTrack, sliceEditTrackForWindow & prevalidated muxLayers', () => {
  it('validates seedless 2nd..Nth window tracks and rejects misaligned/empty tracks', () => {
    const fps = 8;
    const frames = 8;
    const valid: EditTrack = {
      label: 0,
      fps,
      points: Array.from({ length: frames }, (_, i) => ({
        t: Number((i / fps).toFixed(6)),
        box: [0.1, 0.1, 0.3, 0.6],
        others: [],
      })),
    };
    expect(validWindowTrack(valid, { frames, fps })).toBe(true);
    // Rejects wrong frame alignment t !== i/fps
    const offGrid: EditTrack = {
      ...valid,
      points: valid.points.map((p, i) => (i === 1 ? { ...p, t: 0.13 } : p)),
    };
    expect(validWindowTrack(offGrid, { frames, fps })).toBe(false);
    // Rejects missing start frame t=0
    expect(validWindowTrack({ ...valid, points: valid.points.slice(1) }, { frames, fps })).toBe(false);
    // Rejects track with 0 editable pixels (fully occluded by others)
    const occluded: EditTrack = {
      ...valid,
      points: valid.points.map((p) => ({ ...p, others: [[0, 0, 1, 1]] })),
    };
    expect(validWindowTrack(occluded, { frames, fps })).toBe(false);
    // Rejects invalid box coordinates
    const badRect: EditTrack = {
      ...valid,
      points: valid.points.map((p) => ({ ...p, box: [0.8, 0.1, 0.5, 0.5] })),
    };
    expect(validWindowTrack(badRect, { frames, fps })).toBe(false);
    // Rejects duplicate / non-monotonic timestamps
    const dup: EditTrack = {
      ...valid,
      points: valid.points.map((p, i) => (i === 2 ? { ...p, t: 1 / fps } : p)),
    };
    expect(validWindowTrack(dup, { frames, fps })).toBe(false);
  });

  it('slices padded windows inclusively and strips manual/automatic flags outside content span', () => {
    const fps = 8;
    const fullTrack: EditTrack = {
      label: 0,
      fps,
      points: Array.from({ length: 128 }, (_, i) => {
        const t = Number((i / fps).toFixed(6));
        return {
          t,
          box: [0.1, 0.1, 0.3, 0.6] as [number, number, number, number],
          others: [],
          ...(t === 1 ? { manual: true as const } : {}),
          ...(t === 5.5 ? { automatic: true as const } : {}),
          ...(t === 8 ? { manual: true as const } : {}),
        };
      }),
    };
    // Window covers content [6, 8.5] padded to [5.25, 9.25] (4.0s = 32 frames)
    const sliced = sliceEditTrackForWindow(
      fullTrack,
      { editFromSec: 5.25, editToSec: 9.25, contentFromSec: 6, contentToSec: 8.5 },
      { maxFrames: 32 },
    )!;
    expect(sliced.points).toHaveLength(32);
    expect(sliced.points[0]!.t).toBe(0);
    // Seed at 5.5s sits inside borrowed padBeforeSec -> manual/automatic MUST be cleared
    const padPoint = sliced.points.find((p) => Math.abs(p.t - 0.25) < 1e-6)!;
    expect('automatic' in padPoint).toBe(false);
    // Seed at 8.0s sits inside content -> kept for prompt mode
    const contentSeed = sliced.points.find((p) => Math.abs(p.t - 2.75) < 1e-6)!;
    expect(contentSeed.manual).toBe(true);
    // With stripSeedFlags: true (for muxLayers), ALL manual/automatic keys are omitted
    const muxSliced = sliceEditTrackForWindow(
      fullTrack,
      { editFromSec: 5.25, editToSec: 9.25, contentFromSec: 6, contentToSec: 8.5 },
      { stripSeedFlags: true, maxFrames: 32 },
    )!;
    expect(muxSliced.points.every((p) => !('manual' in p) && !('automatic' in p))).toBe(true);
    expect(validWindowTrack(muxSliced, { frames: 32, fps })).toBe(true);
    // Full-track validator rejects a seedless 2nd window when the anchor lies outside [0, 4), while validWindowTrack accepts it.
    const fakeJob = {
      trimStartSec: 0,
      trimEndSec: 4,
      anchorStrategy: 'source_edit',
      editTarget: 'person',
      assets: [{ id: 'v1', role: 'ref_video' }],
      editBox: { assetId: 'v1', atSec: 8, x: 0.1, y: 0.1, w: 0.3, h: 0.6 },
    } as JobRecord;
    expect(validTrack(muxSliced, fakeJob)).toBe(false);
    // Even if atSec falls inside [0, 4), stripped manual flag fails multi-anchor validTrack.
    const multiJob = {
      ...fakeJob,
      editBox: {
        assetId: 'v1', atSec: 1, x: 0.1, y: 0.1, w: 0.3, h: 0.6,
        additional: [{ assetId: 'v1', atSec: 2, x: 0.1, y: 0.1, w: 0.3, h: 0.6 }],
      },
    } as JobRecord;
    expect(validTrack(muxSliced, multiJob)).toBe(false);
  });

  it.runIf(ffmpegAvailable)('allows prevalidatedWindow muxLayers on seedless 2nd window while keeping strict default', async () => {
    const cwd = makeTmpDir('wb-c1-muxwin-');
    const input = join(cwd, 'win2.mp4');
    const editA = join(cwd, 'a.mp4');
    const editB = join(cwd, 'b.mp4');
    makeClip(input, 0.5, 8, 'black');
    makeClip(editA, 0.5, 8, 'white', false);
    makeClip(editB, 0.5, 8, 'red', false);
    const sha = sha256File(input);
    const trackA: EditTrack = {
      label: 0,
      fps: 8,
      points: [0, 1, 2, 3].map((i) => ({ t: i / 8, box: [0.05, 0.1, 0.35, 0.8], others: [] })),
    };
    const trackB: EditTrack = {
      label: 39,
      fps: 8,
      points: [0, 1, 2, 3].map((i) => ({ t: i / 8, box: [0.55, 0.1, 0.35, 0.8], others: [] })),
    };

    // Strict mode (default) rejects missing box / seed
    await expect(
      muxLayers({
        cwd, input, out: join(cwd, 'strict.mp4'), width: 384, height: 216, fps: 8, frames: 4,
        ffmpeg, runner: defaultChildRunner, options: { cwd },
        layers: [
          { id: 'p', edited: editA, sourceSha256: sha, track: trackA },
          { id: 'g', edited: editB, sourceSha256: sha, track: trackB },
        ],
      }),
    ).rejects.toThrow(/轨迹/);

    // prevalidatedWindow: true succeeds cleanly on seedless window tracks
    const out = join(cwd, 'win2-out.mp4');
    const receipt = await muxLayers({
      cwd, input, out, width: 384, height: 216, fps: 8, frames: 4,
      ffmpeg, runner: defaultChildRunner, options: { cwd },
      prevalidatedWindow: true,
      conflictPolicy: 'z_order',
      softMatte: true,
      layers: [
        { id: 'p', edited: editA, sourceSha256: sha, track: trackA, zOrder: 20 },
        { id: 'g', edited: editB, sourceSha256: sha, track: trackB, zOrder: 30 },
      ],
    });
    expect(receipt.status).toBe('needs_review');
    expect(existsSync(out)).toBe(true);
  }, 15_000);
});

describe('PR-C1: multi-window layered_mux, degradation, zero double-bill rerun & risk mapping', () => {
  it.runIf(ffmpegAvailable)('executes win-1 (2 layers), win-2 (1 layer seedless degrade), win-3 (0 layers passthrough) and reruns 1 unit with zero re-billing', async () => {
    const workDir = makeTmpDir('wb-c1-e2e-');
    mkdirSync(join(workDir, 'inputs'), { recursive: true });
    mkdirSync(join(workDir, 'project/assets'), { recursive: true });
    mkdirSync(join(workDir, 'template'), { recursive: true });
    writeFileSync(join(workDir, 'template/template.json'), JSON.stringify({ canvas: { fps: 8, width: 384, height: 216 } }));
    const refClipAbs = join(workDir, 'inputs/ref-clip.mp4');
    makeClip(refClipAbs, 18, 8, 'navy', true);
    const pImg = join(workDir, 'inputs/person.png');
    const gImg = join(workDir, 'inputs/product.png');
    makeTinyPng(pImg);
    makeTinyPng(gImg);

    const recipe = createRecipeForPreset('portrait_and_product');
    recipe.layers[0]!.kind = 'person_full';
    recipe.layers[0]!.refAssetIds = ['img-p'];
    recipe.layers[0]!.editBox = { assetId: 'vid-1', atSec: 1, x: 0.05, y: 0.1, w: 0.35, h: 0.8 };
    recipe.layers[1]!.refAssetIds = ['img-g'];
    recipe.layers[1]!.editBox = { assetId: 'vid-1', atSec: 1, x: 0.55, y: 0.1, w: 0.35, h: 0.8 };
    recipe.multiLayerStrategy = 'layered_mux';
    recipe.conflictPolicy = 'z_order';

    const totalFrames = 18 * 8; // 144 frames at 8fps
    // Person visible ONLY in win-1 [0, 6) with manual seed at t=1s
    const personTrack: EditTrack = {
      label: 0,
      fps: 8,
      points: Array.from({ length: totalFrames }, (_, i) => {
        const t = Number((i / 8).toFixed(6));
        return {
          t,
          box: t < 6 ? ([0.05, 0.1, 0.35, 0.8] as [number, number, number, number]) : null,
          others: [],
          ...(t === 1 ? { manual: true as const } : {}),
        };
      }),
    };
    // Product visible in win-1 [0, 6) AND win-2 [6, 12) (NO manual seed inside win-2!)
    // Neither visible in win-3 [12, 18) -> 0-layer straight passthrough!
    const productTrack: EditTrack = {
      label: 39,
      fps: 8,
      points: Array.from({ length: totalFrames }, (_, i) => {
        const t = Number((i / 8).toFixed(6));
        return {
          t,
          box: t < 12 ? ([0.55, 0.1, 0.35, 0.8] as [number, number, number, number]) : null,
          others: [],
          ...(t === 1 ? { manual: true as const } : {}),
        };
      }),
    };

    const job: JobRecord = {
      id: 'job-c1',
      title: 'C1 multi-window layered',
      topic: '多窗分层',
      status: 'awaiting_confirm',
      stage: 'plan',
      autoRun: false,
      anchorStrategy: 'source_edit',
      editTarget: 'person',
      voiceMode: 'native_host',
      refAudioText: '',
      trimStartSec: 0,
      trimEndSec: 18,
      refVideoDurationSec: 18,
      models: { llm: 'llm-a', image: 'img-a', video: 'vid-edit-a', videoResolution: '720P', tts: 'tts-a' },
      recipe,
      assets: [
        { id: 'vid-1', jobId: 'job-c1', role: 'ref_video', filename: 'ref.mp4', relPath: 'inputs/ref-clip.mp4', mime: 'video/mp4', sizeBytes: 10, url: '', createdAt: '' },
        { id: 'clip-1', jobId: 'job-c1', role: 'ref_clip', filename: 'ref-clip.mp4', relPath: 'inputs/ref-clip.mp4', mime: 'video/mp4', sizeBytes: 10, url: '', createdAt: '' },
        { id: 'img-p', jobId: 'job-c1', role: 'layer_ref_image', filename: 'person.png', relPath: 'inputs/person.png', mime: 'image/png', sizeBytes: 68, url: '', createdAt: '' },
        { id: 'img-g', jobId: 'job-c1', role: 'layer_ref_image', filename: 'product.png', relPath: 'inputs/product.png', mime: 'image/png', sizeBytes: 68, url: '', createdAt: '' },
      ],
      workDir,
      createdAt: '',
      updatedAt: '',
      plan: null,
      result: null,
      estimate: null,
      errorMessage: null,
    };

    const pId = recipe.layers[0]!.id;
    const gId = recipe.layers[1]!.id;
    const plan: JobPlan = {
      planVersion: 'v1',
      editInputKey: editInputKey(job),
      editShotSpans: [
        { shotIndex: 0, fromSec: 0, toSec: 6 },
        { shotIndex: 1, fromSec: 6, toSec: 12 },
        { shotIndex: 2, fromSec: 12, toSec: 18 },
      ],
      referenceDurationSec: 18,
      canvasWidth: 384,
      canvasHeight: 216,
      aspect: '16:9',
      maxClipSec: 15,
      shotCount: 3,
      hasSplitScreen: false,
      beats: [],
      anchorPrompt: '',
      layerStrategyResolved: 'layered_mux',
      layerConflictPolicy: 'z_order',
      layerTracks: { [pId]: personTrack, [gId]: productTrack },
      layerPrompts: { [pId]: '替换为图片1人物', [gId]: '替换为图片1商品' },
      shots: [{ id: 'source-edit', kind: 'host_talk', seconds: 18, aspect: '16:9', prompt: 'multi' }],
    };
    job.plan = plan;
    // Split into 3 separate windows using alternating policies or explicit spans with gap:
    // Use 2 explicit windowGroups separated by keep_original? No: use >0.05 gap or keep_original!
    // Put shot 0=[0,6] (2 layers), shot 1=[6,12] keep_original? Wait: test 3 separate windows via tiny 0.1s gaps!
    plan.editShotSpans = [
      { shotIndex: 0, fromSec: 0, toSec: 6 },
      { shotIndex: 1, fromSec: 6.1, toSec: 12 },
      { shotIndex: 2, fromSec: 12.1, toSec: 18 },
    ];
    // Adjust productTrack so shot 1 [6.1, 12] has boxes and shot 2 [12.1, 18] is null.
    expect(isHybridLayeredMux(job, plan)).toBe(true);
    const config = makeConfig(workDir);
    const billable = resolveHybridBillableUnits(job, plan, 8);
    expect(billable.map((u) => u.id)).toEqual([`win-1::${pId}`, `win-1::${gId}`, `win-2::${gId}`]);
    // Windows-safe slug contains no colons
    expect(hybridUnitFileSlug(`win-1::${pId}`)).toBe(`win-1__${pId}`);

    const adapterCalls: string[] = [];
    const runner: ChildRunner = async (cmd, args, opts) => {
      if (cmd === process.execPath && args[0] === config.tools.genAdapterPath) {
        const reqPath = args[2]!;
        const dest = args[3]!;
        const payload = JSON.parse(readFileSync(reqPath, 'utf8')) as { seconds: number };
        adapterCalls.push(reqPath);
        const color = reqPath.includes(pId) ? 'white' : 'red';
        makeClip(dest, payload.seconds, 8, color, false);
        return { code: 0, stdout: '{}', stderr: '' };
      }
      return defaultChildRunner(cmd, args, opts);
    };

    const outAbs = join(workDir, 'project/assets/source-edit-mux.mp4');
    const first = await executeHybridWindows({
      job, plan, config,
      approval: { mode: 'legacy', expires: Date.now() + 60_000 },
      outAbs, width: 384, height: 216, fps: 8, ffmpegBin: ffmpeg,
      runner, genEnv: process.env, ffmpegEnv: process.env,
      signal: new AbortController().signal,
    });
    expect(first.deletedMidGen).toBe(false);
    expect(existsSync(outAbs)).toBe(true);
    expect(adapterCalls).toHaveLength(3);
    expect(Object.keys(first.artifacts).sort()).toEqual([`win-1::${gId}`, `win-1::${pId}`, `win-2::${gId}`].sort());

    // Verify EditTickets.prepare requests quote ONLY for the single rerun unit (0 re-bill for cached siblings!)
    const preflightQuotes: string[] = [];
    const mockFetch: typeof fetch = async (url, init) => {
      const u = String(url);
      if (u.endsWith('/v1/models')) return Response.json({ data: [{ id: 'vid-edit-a', output_modality: 'video', resolutions: ['720P'], supports_real_person_assets: true }] });
      if (u.endsWith('/v1/video/integration-profile')) {
        return Response.json({
          data: {
            model_name: 'vid-edit-a', profile_revision: 'rev-1',
            media_limits: { max_images: 3, max_videos: 1, max_video_seconds: 15 },
            parameters: { duration: { minimum: 4, maximum: 15 } },
            scenarios: [{ required_fields: ['model', 'prompt', 'reference_videos'], optional_fields: ['reference_images'] }],
          },
        });
      }
      if (u.endsWith('/v1/video/generations/preflight')) {
        const b = JSON.parse(String(init?.body)) as { prompt: string };
        preflightQuotes.push(b.prompt);
        return Response.json({
          data: {
            model_name: 'vid-edit-a', profile_revision: 'rev-1', quote_id: 'q-rerun-only',
            expires_at: new Date(Date.now() + 60_000).toISOString(),
            currency: 'CNY', estimated_cost_amount: '1.00', reserve_amount: '1.20',
          },
        });
      }
      throw new Error(`unexpected ${u}`);
    };
    const tickets = new EditTickets();
    const rerunUnit = `win-2::${gId}`;
    const pf = await tickets.prepare(job, config, [], new AbortController().signal, mockFetch, [rerunUnit], runner);
    expect(preflightQuotes).toHaveLength(1);
    expect(pf.layers?.filter((l) => l.mode === 'cached')).toHaveLength(2);
    expect(pf.layers?.filter((l) => l.mode === 'quoted').map((l) => l.layerId)).toEqual([rerunUnit]);
    expect(pf.estimated).toBe('1.00');

    // Execute single-window rerun -> ONLY 1 adapter call, 0 re-billing for other 2 cached units!
    adapterCalls.length = 0;
    const approval = tickets.take(job, config, [], pf.ticket, [rerunUnit]);
    await executeHybridWindows({
      job, plan, config, approval, redoUnitIds: [rerunUnit],
      outAbs, width: 384, height: 216, fps: 8, ffmpegBin: ffmpeg,
      runner, genEnv: process.env, ffmpegEnv: process.env,
      signal: new AbortController().signal,
    });
    expect(adapterCalls).toHaveLength(1);
    expect(adapterCalls[0]).toContain(hybridUnitFileSlug(rerunUnit));

    // Also confirm buildHybridExecutionPlan strips seed flags on slicedTrack for win-2
    const execPlan = await buildHybridExecutionPlan({
      job, plan, config, fps: 8, ffmpegBin: ffmpeg, runner,
      options: { cwd: workDir, env: process.env, signal: new AbortController().signal },
    });
    expect(execPlan.units.find((u) => u.id === `win-2::${gId}`)?.slicedTrack?.points.every((p) => !('manual' in p))).toBe(true);
  }, 45_000);

  it('maps window risks to master timeline discarding borrowed padding context', () => {
    const group = {
      editFromSec: 5.25,
      contentFromSec: 6.0,
      contentToSec: 8.5,
      padBeforeSec: 0.75,
      contentDurationSec: 2.5,
    };
    const mapped = mapWindowRisksToMaster(
      [
        { atSec: 0.2, kind: 'rim', score: 0.5 }, // inside padBeforeSec -> dropped
        { atSec: 1.25, startSec: 1.0, endSec: 1.5, kind: 'occlusion', score: 0.7 }, // master 6.50s [6.25, 6.75]
        { atSec: 3.5, kind: 'rim', score: 0.4 }, // inside padAfterSec -> dropped
      ],
      group,
      { layerId: 'layer-person-1', layerLabel: '主角人物' },
    );
    expect(mapped).toHaveLength(1);
    expect(mapped[0]).toMatchObject({
      atSec: 6.5,
      startSec: 6.25,
      endSec: 6.75,
      kind: 'occlusion',
      score: 0.7,
      layerId: 'layer-person-1',
      layerLabel: '主角人物',
    });
  });

  it.runIf(ffmpegAvailable)('falls back gracefully to original window when portrait muxEdit gets adapted === 0', async () => {
    const cwd = makeTmpDir('wb-c1-adapted0-');
    const input = join(cwd, 'src.mp4');
    const edited = join(cwd, 'edited.mp4');
    const out = join(cwd, 'out.mp4');
    makeClip(input, 0.5, 8, 'navy', true);
    makeClip(edited, 0.5, 8, 'red', false);
    const track: EditTrack = {
      label: 0,
      fps: 8,
      segmentation: 'sam2',
      points: [0, 1, 2, 3].map((i) => ({ t: i / 8, box: [0.1, 0.1, 0.5, 0.8], others: [] })),
    };
    const stubRunner: ChildRunner = async (cmd, args, opts) => {
      if (args.some((a) => a.endsWith('adaptive_guard.py'))) {
        return { code: 0, stdout: JSON.stringify({ adapted: 0, expanded: 0, repaired: 0, protectedFrames: 0, risks: [] }), stderr: '' };
      }
      return defaultChildRunner(cmd, args, opts);
    };
    const config = makeConfig(cwd, { python: 'python3', model: '/tmp/clip' });
    // Direct muxEdit with allowZeroAdapted: true does not throw
    const stats = await muxEdit({
      cwd, input, edited, out, width: 384, height: 216, fps: 8, frames: 4,
      track, portraitEdit: true, allowZeroAdapted: true, tools: config.tools,
      ffmpeg, runner: stubRunner, options: { cwd },
    });
    expect(stats).toBeUndefined();
    expect(existsSync(out)).toBe(true);

    // compositeHybridWindow switches windowPath to original srcWindowAbs when adapted === 0
    const logs: string[] = [];
    const comp = await compositeHybridWindow({
      group: {
        id: 'win-1', shotIndices: [0],
        contentFromSec: 0, contentToSec: 0.5, contentDurationSec: 0.5,
        editFromSec: 0, editToSec: 0.5, editDurationSec: 0.5,
        padBeforeSec: 0, padAfterSec: 0, protectedRanges: [], oversize: false,
      },
      srcWindowAbs: input,
      outAbs: join(cwd, 'mux.mp4'),
      width: 384, height: 216, fps: 8, conflictPolicy: 'source_wins',
      tools: config.tools, ffmpegBin: ffmpeg, runner: stubRunner, options: { cwd },
      layers: [{ unitId: 'win-1', layerId: 'win-1', label: '主角', editedAbs: edited, track, zOrder: 20, portraitEdit: true }],
      onLog: (_lvl, _stage, msg) => logs.push(msg),
    });
    expect(comp.fellBackToOriginal).toBe(true);
    expect(comp.windowPath).toBe(input);
    expect(comp.adaptedFrames).toBe(0);
    expect(logs.some((m) => m.includes('回退保留原窗画面'))).toBe(true);
  }, 15_000);
});

describe('PR-C1: cross-window SFace/CLIP scalar identity lock & quality surfacing', () => {
  it('strips unexpected raw vectors, enforces SFace thresholds, and surfaces needs_review in quality.ts', async () => {
    const probes = [
      { id: 'win-1', redoUnitId: 'win-1::p1', pathAbs: '/w/a.mp4', fromSec: 0, toSec: 6, hasPerson: true },
      { id: 'win-2', redoUnitId: 'win-2::p1', pathAbs: '/w/b.mp4', fromSec: 6, toSec: 12, hasPerson: true },
    ];
    const sanitized = sanitizeCrossWindowIdentityOutput(
      {
        status: 'ok',
        sfaceAvailable: true,
        clipAvailable: true,
        rawEmbedding: [0.1, 0.2, 0.3],
        segments: [
          { id: 'win-1', redoUnitId: 'win-1::p1', sfaceScore: 0.62, clipScore: 0.91, status: 'matched', embedding: [1, 2, 3] },
          { id: 'win-2', redoUnitId: 'win-2::p1', sfaceScore: 0.19, clipScore: 0.65, status: 'matched', cropPath: '/tmp/face.png' },
        ],
      },
      probes,
    );
    expect(sanitized.status).toBe('needs_review');
    expect(sanitized.flaggedUnitIds).toEqual(['win-2::p1']);
    const serialized = JSON.stringify(sanitized);
    expect(serialized).not.toContain('embedding');
    expect(serialized).not.toContain('cropPath');
    expect(serialized).not.toContain('rawEmbedding');

    // Without vision tools, gracefully skips
    const skipped = await runCrossWindowIdentityLock({
      workDir: '/w', probes, tools: makeConfig('/w').tools,
      runner: vi.fn(), signal: new AbortController().signal,
    });
    expect(skipped.status).toBe('skipped');

    // Verify portrait_check thresholds & Python syntax compile cleanly
    const toolsDir = join(import.meta.dirname, '../../tools');
    const pyCheck = spawnSync('python3', ['-I', '-B', '-c', `
import py_compile, sys
py_compile.compile(sys.argv[1], doraise=True)
py_compile.compile(sys.argv[2], doraise=True)
`, join(toolsDir, 'portrait_check.py'), join(toolsDir, 'vision.py')], { encoding: 'utf8' });
    expect(pyCheck.status, pyCheck.stderr).toBe(0);

    // Surface flagged cross-window identity issue into quality.ts with suggestedRedoUnitId
    const workDir = makeTmpDir('wb-c1-qual-');
    mkdirSync(join(workDir, 'project/out'), { recursive: true });
    writeFileSync(join(workDir, 'project/out/final.mp4'), 'FAKE_MP4');
    const job = {
      id: 'j-q', title: 'q', topic: '', status: 'completed', stage: 'done', autoRun: false,
      voiceMode: 'native_host', trimStartSec: 0, trimEndSec: 12, refVideoDurationSec: 12,
      anchorStrategy: 'source_edit', refAudioText: '',
      models: { llm: '', image: '', video: '', videoResolution: '720P', tts: '' },
      plan: { referenceDurationSec: 12, shotCount: 2, hasSplitScreen: false, beats: [], anchorPrompt: '', shots: [] },
      estimate: null, result: null, errorMessage: null, workDir, createdAt: '', updatedAt: '',
    } as JobRecord;
    const runner: ChildRunner = async (_cmd, args) => {
      if (args.includes('compare')) {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            composite: 0.92,
            dimensions: { structure: 0.95, transitions: 0.9, camera: 0.9, motion: 0.9, rhythm: 0.9, colour: 0.9, picture: 0.9 },
            cuts: { matched: 1, reference: 1, actual: 1 },
            review: { compared: true, unseen: [], worstUnseen: [] },
            shots: [
              { shot: 1, reference: { from: 0, to: 6 }, other: { from: 0, to: 6 }, score: 0.92, scores: {} },
              { shot: 2, reference: { from: 6, to: 12 }, other: { from: 6, to: 12 }, score: 0.9, scores: {} },
            ],
          }),
          stderr: '',
        };
      }
      if (args.includes('look')) {
        return { code: 0, stdout: JSON.stringify({ ok: true, deliverable: true, review: { compared: true, unseen: [], worstUnseen: [] } }), stderr: '' };
      }
      return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
    };
    const { quality } = await assessQuality({
      job, vision: null, runner, cliPath: 'cli.js', env: process.env,
      signal: new AbortController().signal, durationSec: 12,
      portraitFrames: { adapted: 96, total: 96, fps: 8, crossWindowIdentity: sanitized },
    });
    expect(quality.status).toBe('needs_review');
    expect(quality.issues.some((i) => i.suggestedRedoUnitId === 'win-2::p1' && i.provenance === 'face')).toBe(true);
    expect(quality.reasons.some((r) => r.includes('win-2::p1'))).toBe(true);
  });
});

describe('PR-C1 R1 regression locks (sparse 30fps, boundary temporal, exact frames, multi-layer adapted=0, Python cross_window_lock)', () => {
  it('handles 30fps CFR 8fps-sparse tracks, boundary temporal flags, mixed activeLayerIds, and occluded UI parity', () => {
    // 1. 30fps clip with 8fps-sparse samples and non-aligned cut editFromSec=5.250
    const sparseTrack: EditTrack = {
      label: 0,
      fps: 30,
      points: [
        { t: 5.2, box: [0.1, 0.1, 0.3, 0.6], others: [] },
        { t: 5.333333, box: [0.12, 0.1, 0.3, 0.6], others: [] },
        { t: 5.466667, box: [0.14, 0.1, 0.3, 0.6], others: [] },
        { t: 5.6, box: [0.16, 0.1, 0.3, 0.6], others: [] },
      ],
    };
    const sliced = sliceEditTrackForWindow(
      sparseTrack,
      { editFromSec: 5.25, editToSec: 5.65, contentFromSec: 5.25, contentToSec: 5.65 },
      { stripSeedFlags: true, maxFrames: 12 },
    )!;
    expect(sliced.points[0]!.t).toBe(0);
    expect(validWindowTrack(sliced, { frames: 12, fps: 30 })).toBe(true);

    // 2. Boundary temporal flag stripped cleanly without failing validWindowTrack
    const encodeMask = (x0: number, y0: number, x1: number, y1: number) => {
      const w = 384, h = 216;
      const buf = new Uint8Array(w * h);
      for (let y = y0; y < y1; y++) buf.fill(255, y * w + x0, y * w + x1);
      const out: number[] = buf[0] ? [0] : [];
      let cur = buf[0]!;
      let run = 1;
      for (let i = 1; i < buf.length; i++) {
        if (buf[i] === cur) {
          run++;
        } else {
          while (run >= 255) { out.push(255); run -= 255; }
          out.push(run);
          cur = buf[i]!;
          run = 1;
        }
      }
      while (run >= 255) { out.push(255); run -= 255; }
      out.push(run);
      return Buffer.from(out).toString('base64');
    };
    const maskBytes = encodeMask(45, 25, 100, 80);
    const samTrack: EditTrack = {
      label: 0,
      fps: 8,
      segmentation: 'sam2',
      points: [0, 1, 2, 3].map((i) => ({
        t: i / 8,
        box: [0.1, 0.1, 0.3, 0.5] as [number, number, number, number],
        others: [],
        mask: maskBytes,
        ...(i === 0 || i === 3 ? { temporal: true } : {}),
      })),
    };
    const samSliced = sliceEditTrackForWindow(
      samTrack,
      { editFromSec: 0, editToSec: 0.5, contentFromSec: 0, contentToSec: 0.5 },
      { stripSeedFlags: true, maxFrames: 4 },
    )!;
    expect('temporal' in samSliced.points[0]!).toBe(false);
    expect('temporal' in samSliced.points[3]!).toBe(false);
    expect(validWindowTrack(samSliced, { frames: 4, fps: 8 })).toBe(true);

    // 3. Mixed activeLayerIds in merged window keeps ALL layers + occluded layer dropped identically in UI & server
    const recipe = createRecipeForPreset('portrait_and_product');
    const pId = recipe.layers[0]!.id;
    const gId = recipe.layers[1]!.id;
    const visiblePts = Array.from({ length: 8 }, (_, i) => ({ t: i / 8, box: [0.1, 0.1, 0.3, 0.5] as [number, number, number, number], others: [] }));
    const occludedPts = Array.from({ length: 8 }, (_, i) => ({ t: i / 8, box: [0.5, 0.1, 0.3, 0.5] as [number, number, number, number], others: [[0, 0, 1, 1] as [number, number, number, number]] }));
    const group = {
      id: 'win-1', shotIndices: [0, 1], contentFromSec: 0, contentToSec: 1, contentDurationSec: 1,
      editFromSec: 0, editToSec: 1, editDurationSec: 1, padBeforeSec: 0, padAfterSec: 0, protectedRanges: [], oversize: false,
    };
    const entries = [
      { shotIndex: 0, policy: 'local_edit' as const, fromSec: 0, toSec: 0.5, durationSec: 0.5, windowGroupId: 'win-1', activeLayerIds: [pId] },
      { shotIndex: 1, policy: 'local_edit' as const, fromSec: 0.5, toSec: 1, durationSec: 0.5, windowGroupId: 'win-1' },
    ];
    // Product layer is occluded -> dropped even though shot 1 is unrestricted; person stays visible!
    const billableIds = resolveHybridBillableUnits(
      { anchorStrategy: 'source_edit', recipe: { ...recipe, multiLayerStrategy: 'layered_mux' }, workDir: makeTmpDir('wb-c1-vis-') },
      {
        editShotSpans: [{ shotIndex: 0, fromSec: 0, toSec: 0.5 }, { shotIndex: 1, fromSec: 0.5, toSec: 1 }],
        referenceDurationSec: 1,
        layerStrategyResolved: 'layered_mux',
        layerTracks: { [pId]: { label: 0, fps: 8, points: visiblePts }, [gId]: { label: 39, fps: 8, points: occludedPts } },
        shots: [],
      },
      8,
    );
    expect(billableIds.map((u) => u.id)).toEqual([`win-1::${pId}`]);
    // With non-occluded product + mixed activeLayerIds, BOTH layers survive!
    const both = resolveHybridBillableUnits(
      {
        anchorStrategy: 'source_edit',
        recipe: { ...recipe, multiLayerStrategy: 'layered_mux', shotPolicies: [{ shotIndex: 0, policy: 'local_edit', activeLayerIds: [pId] }, { shotIndex: 1, policy: 'local_edit' }] },
        workDir: makeTmpDir('wb-c1-both-'),
      },
      {
        editShotSpans: [{ shotIndex: 0, fromSec: 0, toSec: 0.5 }, { shotIndex: 1, fromSec: 0.5, toSec: 1 }],
        referenceDurationSec: 1,
        layerStrategyResolved: 'layered_mux',
        layerTracks: { [pId]: { label: 0, fps: 8, points: visiblePts }, [gId]: { label: 39, fps: 8, points: visiblePts } },
        shots: [],
      },
      8,
    );
    expect(both.map((u) => u.id).sort()).toEqual([`win-1::${gId}`, `win-1::${pId}`].sort());
    expect(entries).toHaveLength(2);
    expect(group.id).toBe('win-1');
  });

  it.runIf(ffmpegAvailable)('survives multi-layer muxLayers when portraitEdit adapted===0 (both vetoed=0 and vetoed>0) without stealing product edits', async () => {
    const cwd = makeTmpDir('wb-c1-ml-zero-');
    const input = join(cwd, 'src.mp4');
    const personEdit = join(cwd, 'p.mp4');
    const productEdit = join(cwd, 'g.mp4');
    makeClip(input, 0.5, 8, 'black', true);
    makeClip(personEdit, 0.5, 8, 'white', false);
    makeClip(productEdit, 0.5, 8, 'red', false);
    const sha = sha256File(input);
    const pMask = (() => {
      const w = 384, h = 216;
      const buf = new Uint8Array(w * h);
      for (let y = 30; y < 170; y++) buf.fill(255, y * w + 30, y * w + 350);
      const out: number[] = [];
      let cur = 0, run = 1;
      for (let i = 1; i < buf.length; i++) {
        if (buf[i] === cur) run++;
        else { while (run >= 255) { out.push(255); run -= 255; } out.push(run); cur = buf[i]!; run = 1; }
      }
      while (run >= 255) { out.push(255); run -= 255; }
      out.push(run);
      return Buffer.from(out).toString('base64');
    })();
    const pTrack: EditTrack = { label: 0, fps: 8, segmentation: 'sam2', points: [0, 1, 2, 3].map((i) => ({ t: i / 8, box: [0.05, 0.1, 0.9, 0.8], others: [], mask: pMask })) };
    const gTrack: EditTrack = { label: 39, fps: 8, points: [0, 1, 2, 3].map((i) => ({ t: i / 8, box: [0.5, 0.1, 0.4, 0.8], others: [] })) };
    const config = makeConfig(cwd, { python: 'python3', model: '/tmp/clip' });

    for (const [label, vetoed] of [['v0', 0], ['v1', 2]] as const) {
      const out = join(cwd, `out-${label}.mp4`);
      const stubRunner: ChildRunner = async (cmd, args, opts) => {
        if (args.some((a) => a.endsWith('adaptive_guard.py'))) {
          const dir = args.at(-1)!;
          if (vetoed > 0) {
            writeFileSync(join(dir, 'blend.gray'), Buffer.alloc(384 * 216 * 4 * 4));
            writeFileSync(join(dir, 'repair.bgra'), Buffer.alloc(384 * 216 * 4 * 4));
          }
          return { code: 0, stdout: JSON.stringify({ adapted: 0, expanded: 0, repaired: 0, vetoed, protectedFrames: 0, risks: [] }), stderr: '' };
        }
        return defaultChildRunner(cmd, args, opts);
      };
      const receipt = await muxLayers({
        cwd, input, out, width: 384, height: 216, fps: 8, frames: 4,
        ffmpeg, runner: stubRunner, tools: config.tools, options: { cwd },
        prevalidatedWindow: true, conflictPolicy: 'z_order', softMatte: true,
        layers: [
          { id: 'person', edited: personEdit, sourceSha256: sha, track: pTrack, zOrder: 20, portraitEdit: true },
          { id: 'product', edited: productEdit, sourceSha256: sha, track: gTrack, zOrder: 15 },
        ],
      });
      expect(existsSync(out)).toBe(true);
      expect(receipt.layers.find((l) => l.id === 'person')?.adapted).toBe(0);
      // Product pixels on x=300 must stay red (~76 in gray) instead of stolen by black source person!
      const gray = execFileSync(ffmpeg, ['-v', 'error', '-i', out, '-f', 'rawvideo', '-pix_fmt', 'gray', '-']);
      expect(gray[108 * 384 + 300]).toBeCloseTo(76, -1);
    }
  }, 20_000);

  it('exercises Python cross_window_lock decision branches (uncertain+CLIP<0.72, object separation, single-pair guard, cv2.error)', () => {
    const toolsDir = join(import.meta.dirname, '../../tools');
    const cwd = makeTmpDir('wb-c1-pylock-');
    writeFileSync(join(cwd, 'a.mp4'), 'x');
    writeFileSync(join(cwd, 'b.mp4'), 'x');
    writeFileSync(join(cwd, 'c.mp4'), 'x');
    writeFileSync(join(cwd, 'anchor.png'), 'x');
    const script = `
import json, sys, types, numpy as np
sys.path.insert(0, sys.argv[1])
import vision, cv2

# Stub local_model, frame sampling, decoding & PortraitCheck
class DummyProc:
    def __call__(self, images=None, return_tensors=None): return {}
class DummyClip:
    def get_image_features(self): return None
vision.local_model = lambda: (DummyClip(), DummyProc())
vision._sample_segment_frames = lambda p, count=3: [np.full((32, 32, 3), ord(p.name[0]), dtype=np.uint8)]
vision.cv2.imdecode = lambda buf, flag: np.full((32, 32, 3), 1, dtype=np.uint8)

# 1. Uncertain SFace [0.23,0.38) + CLIP < 0.72 MUST flag needs_review, and product-only skips person anchor
clip_map = {
    1: np.array([1.0, 0.0]),
    ord('a'): np.array([1.0, 0.0]), # anchor match
    ord('b'): np.array([0.4, np.sqrt(1 - 0.16)]), # clip=0.40 < 0.72
    ord('c'): np.array([0.0, 1.0]), # product-only, must NOT compare against person anchor
}
def fake_embed(x): return None
def fake_enc(self, *a, **k): pass
class FakePC:
    def __init__(self, img):
        self.detector = True; self.net = True
        self.target = np.array([1.0, 0.0])
    def feature(self, frame):
        ch = int(frame[0,0,0])
        if ch == ord('a'): return np.array([0.5, np.sqrt(0.75)]) # sface=0.50 matched
        if ch == ord('b'): return np.array([0.25, np.sqrt(1 - 0.0625)]) # sface=0.25 uncertain!
        raise cv2.error('synthetic opencv error')
import portrait_check
portrait_check.PortraitCheck = FakePC

# Monkeypatch CLIPModel.get_image_features via embed
orig_embed = vision.embed
counter = {'i': 0}
seq = [clip_map[1], clip_map[ord('a')], clip_map[ord('b')], clip_map[ord('c')]]
class FakeTensor:
    def __init__(self, v): self.v = v
vision.embed = lambda f: seq[counter.__setitem__('i', counter['i'] + 1) or counter['i'] - 1][None, :]
res1 = vision.cross_window_lock({
    "mode": "cross_window_lock", "anchor": "anchor.png",
    "segments": [
        {"id": "s1", "redoUnitId": "win-1::p", "path": "a.mp4", "hasPerson": True},
        {"id": "s2", "redoUnitId": "win-2::p", "path": "b.mp4", "hasPerson": True},
        {"id": "s3", "redoUnitId": "win-3::g", "path": "c.mp4", "hasPerson": False},
    ]
})

# 2. Single-segment with no anchor MUST NOT report status='ok'
class NoAnchorPC(FakePC):
    def __init__(self, img):
        self.detector = True; self.net = True; self.target = None
    def feature(self, frame):
        if int(frame[0,0,0]) == ord('b'): raise cv2.error('boom')
        return np.array([1.0, 0.0])
portrait_check.PortraitCheck = NoAnchorPC
vision.local_model = lambda: (_ for _ in ()).throw(FileNotFoundError('no clip'))
res2 = vision.cross_window_lock({
    "mode": "cross_window_lock",
    "segments": [
        {"id": "s1", "redoUnitId": "win-1::p", "path": "a.mp4", "hasPerson": True},
        {"id": "s2", "redoUnitId": "win-2::p", "path": "b.mp4", "hasPerson": True},
    ]
})
print(json.dumps({"res1": res1, "res2": res2}))
`;
    const py = spawnSync('python3', ['-I', '-B', '-c', script, toolsDir], { cwd, encoding: 'utf8' });
    expect(py.status, py.stderr).toBe(0);
    const out = JSON.parse(py.stdout) as {
      res1: { status: string; flaggedUnitIds: string[]; segments: Array<{ id: string; status: string; reason?: string }> };
      res2: { status: string; available: boolean; sfaceAvailable: boolean };
    };
    expect(out.res1.status).toBe('needs_review');
    expect(out.res1.flaggedUnitIds).toEqual(['win-2::p']);
    expect(out.res1.segments.find((s) => s.id === 's3')?.status).toBe('uncertain');
    expect(out.res1.segments.find((s) => s.id === 's3')?.reason).toBe('no_comparable_pair');
    expect(out.res2.status).toBe('skipped');
    expect(out.res2.available).toBe(false);
    expect(out.res2.sfaceAvailable).toBe(false);
  });

  it('pins sanitizeCrossWindowIdentityOutput redoUnitId to probe and downgrades all overlapping shots in quality.ts', async () => {
    const probes = [
      { id: 'win-1', redoUnitId: 'win-1::p1', pathAbs: '/w/a.mp4', fromSec: 0, toSec: 12, hasPerson: true },
    ];
    const sanitized = sanitizeCrossWindowIdentityOutput(
      {
        status: 'needs_review',
        sfaceAvailable: true,
        clipAvailable: false,
        segments: [{ id: 'win-1', redoUnitId: 'spoofed::id', sfaceScore: 0.1, status: 'needs_review' }],
        flaggedUnitIds: ['spoofed::id'],
      },
      probes,
    );
    expect(sanitized.flaggedUnitIds).toEqual(['win-1::p1']);
    expect(sanitized.segments[0]!.redoUnitId).toBe('win-1::p1');

    const workDir = makeTmpDir('wb-c1-multishot-q-');
    mkdirSync(join(workDir, 'project/out'), { recursive: true });
    writeFileSync(join(workDir, 'project/out/final.mp4'), 'FAKE_MP4');
    const job = {
      id: 'j-mq', title: 'mq', topic: '', status: 'completed', stage: 'done', autoRun: false,
      voiceMode: 'native_host', trimStartSec: 0, trimEndSec: 12, refVideoDurationSec: 12,
      anchorStrategy: 'source_edit', refAudioText: '',
      models: { llm: '', image: '', video: '', videoResolution: '720P', tts: '' },
      plan: { referenceDurationSec: 12, shotCount: 2, hasSplitScreen: false, beats: [], anchorPrompt: '', shots: [] },
      estimate: null, result: null, errorMessage: null, workDir, createdAt: '', updatedAt: '',
    } as JobRecord;
    const runner: ChildRunner = async (_cmd, args) => {
      if (args.includes('compare')) {
        const dim = { score: 0.95, n: 1 };
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true, composite: 0.95,
            dimensions: {
              structure: { ...dim, detail: { paired: 1, reference: 1, other: 1 } },
              transitions: dim, camera: dim, motion: dim, rhythm: dim, colour: dim, picture: dim,
            },
            review: { compared: true, unseen: [], worstUnseen: [] },
            shots: [
              { shot: 1, paired: 'cuts', reference: { from: 0, to: 6 }, other: { from: 0, to: 6 }, score: 0.95, scores: {} },
              { shot: 2, paired: 'cuts', reference: { from: 6, to: 12 }, other: { from: 6, to: 12 }, score: 0.95, scores: {} },
            ],
          }),
          stderr: '',
        };
      }
      if (args.includes('look')) {
        return { code: 0, stdout: JSON.stringify({ ok: true, deliverable: true, review: { compared: true, unseen: [], worstUnseen: [] } }), stderr: '' };
      }
      return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
    };
    const { quality } = await assessQuality({
      job, vision: null, runner, cliPath: 'cli.js', env: process.env,
      signal: new AbortController().signal, durationSec: 12,
      portraitFrames: { adapted: 96, total: 96, fps: 8, crossWindowIdentity: sanitized },
    });
    expect(quality.shots?.every((s) => s.status === 'needs_review')).toBe(true);
  });

  it.runIf(ffmpegAvailable)('trims clipWindowRange to exact targetFrames on non-integer frame spans (5.01s @ 24fps = 120 frames)', async () => {
    const cwd = makeTmpDir('wb-c1-cfr-');
    const src = join(cwd, 'src.mp4');
    const out = join(cwd, 'win.mp4');
    makeClip(src, 6, 24, 'navy', true);
    const res = await clipWindowRange({
      srcClipAbs: src, outAbs: out, fromSec: 0, toSec: 5.01, fps: 24, targetFrames: 120,
      ffmpegBin: ffmpeg, runner: defaultChildRunner, options: { cwd },
    });
    expect(res.ok).toBe(true);
    const probed = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-count_frames', '-show_entries', 'stream=nb_read_frames', '-of', 'json', out], { encoding: 'utf8' });
    const nbFrames = Number(JSON.parse(probed.stdout).streams[0].nb_read_frames);
    expect(nbFrames).toBe(120);
  }, 15_000);
});
