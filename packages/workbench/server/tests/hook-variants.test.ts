import { execFile, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildHybridWindowPlan } from '../../shared/hybrid-plan.ts';
import { createRecipeForPreset } from '../../shared/recipe.ts';
import type { HookBatchDeriveResult, JobPlan, JobRecord } from '../../shared/types.ts';
import { ConfigStore, type ResolvedWorkbenchConfig } from '../config.ts';
import { WorkbenchDb } from '../db.ts';
import { JobEventHub } from '../event-hub.ts';
import { deriveHookVariants } from '../hook-variants.ts';
import {
  applyShotHookOverride,
  executeHybridWindows,
  resolveGroupShotOverride,
} from '../hybrid-window-orchestrator.ts';
import { JobRelayError } from '../job-relay.ts';
import { ReplicationPipeline, type ChildRunner } from '../pipeline.ts';
import { JobQueue } from '../queue.ts';
import { createRequestHandler } from '../router.ts';
import { editInputKey, validateSourceEditInputBinding } from '../source-edit.ts';
import { StudioProcessPool } from '../studio-pool.ts';

const dirs: string[] = [];
const dbs: WorkbenchDb[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const db of dbs.splice(0)) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function hasFfmpeg(): boolean {
  const res = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8' });
  return res.status === 0;
}

function makeTestVideo(path: string, durationSec: number, color: string): void {
  const res = spawnSync(
    'ffmpeg',
    [
      '-y', '-v', 'error',
      '-f', 'lavfi', '-i', `color=c=${color}:s=320x180:r=25:d=${durationSec}`,
      '-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=48000:duration=${durationSec}`,
      '-shortest', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ar', '48000',
      path,
    ],
    { encoding: 'utf8' },
  );
  if (res.status !== 0) throw new Error(`ffmpeg failed: ${res.stderr}`);
}

function makeTestPng(path: string, color: string): void {
  const res = spawnSync(
    'ffmpeg',
    ['-y', '-v', 'error', '-f', 'lavfi', '-i', `color=c=${color}:s=128x128:d=1`, '-frames:v', '1', path],
    { encoding: 'utf8' },
  );
  if (res.status !== 0) throw new Error(`ffmpeg png failed: ${res.stderr}`);
}

function makeFakeConfig(root: string): ResolvedWorkbenchConfig {
  return {
    baseUrl: 'https://maas.example',
    apiKey: 'sk-test-hook',
    defaults: { llm: 'm-llm', image: 'm-img', video: 'm-vid', videoResolution: '720P', tts: 'm-tts' },
    workbenchHome: root,
    configPath: join(root, 'config.json'),
    dbPath: join(root, 'workbench.db'),
    jobsDir: join(root, 'jobs'),
    tools: {
      repoRoot: root,
      cliPath: join(root, 'cli.js'),
      genAdapterPath: join(root, 'fake-gen.mjs'),
      ttsAdapterPath: join(root, 'fake-tts.mjs'),
      asrCmd: null,
      ocrCmd: null,
      audioPython: null,
      audioSepCmd: null,
      lamaModelPath: null,
      ffmpegBin: 'ffmpeg',
      ffmpegAvailable: true,
      chromeAvailable: false,
    },
  };
}

describe('PR-C3 hook-variants: 1 master × N 0-3s hook A/B derivation', () => {
  it.skipIf(!hasFfmpeg())('reuses verified cached hybrid tail unit with 0 tail adapter dispatches when regenerating only 0-3s hook', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wb-hook-cache-'));
    dirs.push(root);
    const db = new WorkbenchDb(join(root, 'workbench.db'));
    dbs.push(db);
    const config = makeFakeConfig(root);
    const jobsDir = join(root, 'jobs');
    const parentWorkDir = join(jobsDir, 'parent-hyb');
    mkdirSync(join(parentWorkDir, 'inputs'), { recursive: true });
    mkdirSync(join(parentWorkDir, 'project/assets'), { recursive: true });
    mkdirSync(join(parentWorkDir, 'template'), { recursive: true });

    const clipAbs = join(parentWorkDir, 'inputs/ref-clip.mp4');
    const imgAbs = join(parentWorkDir, 'inputs/person_image.png');
    makeTestVideo(clipAbs, 14, 'navy');
    makeTestPng(imgAbs, 'orange');
    writeFileSync(join(parentWorkDir, 'template/template.json'), JSON.stringify({ canvas: { width: 320, height: 180, fps: 25 } }));

    const recipe = createRecipeForPreset('product_swap');
    recipe.shotPolicies = [
      { shotIndex: 0, policy: 'local_edit' },
      { shotIndex: 1, policy: 'keep_original' },
      { shotIndex: 2, policy: 'local_edit' },
    ];
    const parent = db.createJob({
      id: 'parent-hyb',
      title: '母版礼盒带货',
      topic: '展示礼盒质感与开箱细节',
      voiceMode: 'native_host',
      autoRun: false,
      trimStartSec: 0,
      trimEndSec: 14,
      anchorStrategy: 'source_edit',
      editTarget: 'object',
      recipe,
      refAudioText: '',
      models: { llm: 'm-llm', image: 'm-img', video: 'm-vid', videoResolution: '720P', tts: 'm-tts' },
      workDir: parentWorkDir,
    });
    const refAsset = db.upsertAsset({
      id: 'p-ref-vid',
      jobId: parent.id,
      role: 'ref_video',
      filename: 'ref.mp4',
      relPath: 'inputs/ref-clip.mp4',
      mime: 'video/mp4',
      sizeBytes: 1000,
    });
    void refAsset;
    db.upsertAsset({
      id: 'p-ref-clip',
      jobId: parent.id,
      role: 'ref_clip',
      filename: 'ref-clip.mp4',
      relPath: 'inputs/ref-clip.mp4',
      mime: 'video/mp4',
      sizeBytes: 1000,
    });
    const imgAsset = db.upsertAsset({
      id: 'p-img',
      jobId: parent.id,
      role: 'person_image',
      filename: 'product.png',
      relPath: 'inputs/person_image.png',
      mime: 'image/png',
      sizeBytes: 500,
    });
    recipe.layers[0]!.refAssetIds = [imgAsset.id];
    db.updateJob(parent.id, { refVideoDurationSec: 14, recipe });
    const parentHydrated = db.getJob(parent.id)!;

    const plan: JobPlan = {
      planVersion: 'v-hook-1',
      referenceDurationSec: 14,
      shotCount: 3,
      hasSplitScreen: false,
      anchorPrompt: '',
      aspect: '16:9',
      canvasWidth: 320,
      canvasHeight: 180,
      editInputKey: editInputKey(parentHydrated),
      editShotSpans: [
        { shotIndex: 0, fromSec: 0, toSec: 3 },
        { shotIndex: 1, fromSec: 3, toSec: 9 },
        { shotIndex: 2, fromSec: 9, toSec: 14 },
      ],
      beats: [],
      shots: [{ id: 'source-edit', kind: 'host_talk', seconds: 14, aspect: '16:9', prompt: '把手中商品换成图片1中的礼盒。' }],
    };
    db.updateJob(parent.id, { plan, status: 'completed', stage: 'done' });

    const adapterCalls: Array<{ outPath: string; payload: Record<string, unknown> }> = [];
    const runner: ChildRunner = async (cmd, args, opts) => {
      if (args.includes(config.tools.genAdapterPath)) {
        const reqPath = args[2]!;
        const outPath = args[3]!;
        const payload = JSON.parse(readFileSync(reqPath, 'utf8')) as Record<string, unknown>;
        adapterCalls.push({ outPath, payload });
        makeTestVideo(outPath, Number(payload.seconds ?? 4), 'teal');
        writeFileSync(`${outPath}.maas-job.json`, JSON.stringify({ state: 'completed', remoteId: 'r-parent' }));
        return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
      }
      return new Promise((resolveRun) => {
        execFile(cmd, [...args], { cwd: opts?.cwd, env: opts?.env, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
          resolveRun({ code: err ? 1 : 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
        });
      });
    };

    const parentReady = db.getJob(parent.id)!;
    mkdirSync(join(parentWorkDir, 'template'), { recursive: true });
    mkdirSync(join(parentWorkDir, 'ref'), { recursive: true });
    writeFileSync(join(parentWorkDir, 'inputs/ref-clip.key'), 'clip-key-123');
    writeFileSync(join(parentWorkDir, 'template/.speech-kind'), 'clip-key-123:on-camera');
    writeFileSync(join(parentWorkDir, 'template/slots.json'), JSON.stringify({ slots: [] }));
    writeFileSync(join(parentWorkDir, 'ref/text.json'), JSON.stringify({ lines: [] }));
    const outsideSecret = join(root, 'outside-secret.txt');
    writeFileSync(outsideSecret, 'nope');
    symlinkSync(outsideSecret, join(parentWorkDir, 'ref/escape.txt'));
    await executeHybridWindows({
      job: parentReady,
      plan: parentReady.plan!,
      config,
      approval: {
        mode: 'quoted',
        expires: Date.now() + 60_000,
        layerQuotes: {
          'win-1': { id: 'q1', expiresAt: new Date(Date.now() + 60_000).toISOString(), bodyHash: 'a'.repeat(64), key: 'k1' },
          'win-2': { id: 'q2', expiresAt: new Date(Date.now() + 60_000).toISOString(), bodyHash: 'b'.repeat(64), key: 'k2' },
        },
      },
      outAbs: join(parentWorkDir, 'project/assets/source-edit-mux.mp4'),
      width: 320,
      height: 180,
      fps: 25,
      ffmpegBin: 'ffmpeg',
      runner,
      genEnv: process.env,
      ffmpegEnv: process.env,
      signal: new AbortController().signal,
    });
    expect(adapterCalls).toHaveLength(2);

    // Derive 3 A/B hook variants from master job
    const batch = deriveHookVariants({
      parentJob: db.getJob(parent.id)!,
      db,
      jobsDir,
      config,
      variants: [
        { label: '钩子 A', hookText: '千万别买普通礼盒！', hookPrompt: '特写震撼开箱礼盒，眼神惊喜。' },
        { label: '钩子 B', hookText: '送礼翻车三次才找到它', hookPrompt: '对比旧包装后快速切到礼盒亮相。' },
        { label: '钩子 C', hookText: '3秒看懂为什么卖爆', hookPrompt: '手指轻敲盒盖慢动作拉开丝带。' },
      ],
    });

    expect(batch.variants).toHaveLength(3);
    expect(batch.hookEndSec).toBe(3);
    for (const v of batch.variants) {
      expect(v.tailMode).toBe('cached_hybrid');
      expect(v.cachedTailUnits).toBe(1);
      expect(v.hookPolicy).toBe('local_edit');
      expect(v.job.status).toBe('awaiting_confirm');
      expect(v.job.plan?.editInputKey).toBeTruthy();
      expect(() => validateSourceEditInputBinding(v.job, v.job.plan!, { allowHybridDuration: true })).not.toThrow();
      // Remote sidecars must NEVER be copied into child jobs
      expect(existsSync(join(v.job.workDir, 'project/assets/hybrid/out-win-1.mp4.maas-job.json'))).toBe(false);
      expect(existsSync(join(v.job.workDir, 'project/assets/hybrid/out-win-2.mp4.maas-job.json'))).toBe(false);
      expect(existsSync(join(v.job.workDir, 'project/assets/hybrid/out-win-1.mp4'))).toBe(false);
      expect(existsSync(join(v.job.workDir, 'project/assets/hybrid/out-win-2.mp4'))).toBe(true);
      // Template & ref artifacts needed by runProduceStage must be copied (without symlinks)
      expect(readFileSync(join(v.job.workDir, 'inputs/ref-clip.key'), 'utf8')).toBe('clip-key-123');
      expect(readFileSync(join(v.job.workDir, 'template/.speech-kind'), 'utf8')).toBe('clip-key-123:on-camera');
      expect(existsSync(join(v.job.workDir, 'template/slots.json'))).toBe(true);
      expect(existsSync(join(v.job.workDir, 'ref/text.json'))).toBe(true);
      expect(existsSync(join(v.job.workDir, 'ref/escape.txt'))).toBe(false);
    }

    // Running executeHybridWindows on Hook Variant A dispatches ONLY win-1 (0-3s hook);
    // win-2 (9-14s tail demo) hits disk cache with 0 extra adapter dispatches!
    adapterCalls.length = 0;
    const varA = db.getJob(batch.variants[0]!.job.id)!;
    const logs: string[] = [];
    await executeHybridWindows({
      job: varA,
      plan: varA.plan!,
      config,
      approval: {
        mode: 'quoted',
        expires: Date.now() + 60_000,
        layerQuotes: {
          'win-1': { id: 'q-hook-a', expiresAt: new Date(Date.now() + 60_000).toISOString(), bodyHash: 'c'.repeat(64), key: 'k3' },
        },
      },
      outAbs: join(varA.workDir, 'project/assets/source-edit-mux.mp4'),
      width: 320,
      height: 180,
      fps: 25,
      ffmpegBin: 'ffmpeg',
      runner,
      genEnv: process.env,
      ffmpegEnv: process.env,
      signal: new AbortController().signal,
      onLog: (_lvl, _stage, msg) => logs.push(msg),
    });

    expect(adapterCalls).toHaveLength(1);
    expect(adapterCalls[0]!.outPath).toContain('out-win-1.mp4');
    expect(String(adapterCalls[0]!.payload.prompt)).toContain('千万别买普通礼盒！');
    expect(String(adapterCalls[0]!.payload.prompt)).toContain('特写震撼开箱礼盒，眼神惊喜。');
    expect(logs.some((m) => m.includes('命中本地缓存'))).toBe(true);
  });

  it('falls back to keep_original tail locking from final.mp4, guards symlinks/durations, and rolls back batch on error', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wb-hook-fallback-'));
    dirs.push(root);
    const db = new WorkbenchDb(join(root, 'workbench.db'));
    dbs.push(db);
    const config = makeFakeConfig(root);
    const jobsDir = join(root, 'jobs');
    const parentWorkDir = join(jobsDir, 'parent-final');
    mkdirSync(join(parentWorkDir, 'project/out'), { recursive: true });
    const finalAbs = join(parentWorkDir, 'project/out/final.mp4');
    writeFileSync(finalAbs, 'final-mp4-content');

    const parent = db.createJob({
      id: 'parent-final',
      title: '爆款成片母版',
      topic: '原视频主题',
      voiceMode: 'native_host',
      autoRun: false,
      trimStartSec: 0,
      trimEndSec: 18,
      anchorStrategy: 'faithful_bg',
      editTarget: 'auto',
      refAudioText: '',
      models: { llm: 'm-llm', image: '', video: 'm-vid', videoResolution: '720P', tts: '' },
      workDir: parentWorkDir,
    });
    db.updateJob(parent.id, {
      status: 'completed',
      stage: 'done',
      refVideoDurationSec: 18,
      result: { outputMp4Url: '/api/jobs/parent-final/files/project/out/final.mp4', durationSec: 18 },
    });

    const batch = deriveHookVariants({
      parentJob: db.getJob(parent.id)!,
      db,
      jobsDir,
      config,
      hookEndSec: 3,
      preset: 'portrait_and_product',
      variants: [
        { label: '痛点钩子', hookPrompt: '强冲突痛点开场', hookText: '你是不是也这样？' },
        { label: '利益钩子', hookPrompt: '直接亮价格对比', hookText: '立省一半！' },
      ],
    });
    expect(batch.variants).toHaveLength(2);
    for (const v of batch.variants) {
      expect(v.tailMode).toBe('keep_original');
      expect(v.cachedTailUnits).toBe(0);
      expect(v.job.recipe?.multiLayerStrategy).toBe('joint_single_call'); // >15s portrait_and_product guard
      expect(v.job.recipe?.shotPolicies).toEqual([
        {
          shotIndex: 0,
          policy: 'ai_reshoot',
          promptOverride: v.label === '痛点钩子' ? '强冲突痛点开场' : '直接亮价格对比',
          hookText: v.label === '痛点钩子' ? '你是不是也这样？' : '立省一半！',
        },
        { shotIndex: 1, policy: 'keep_original' },
      ]);
    }

    // Check tailLockAfterShot=0 keeps shots 1, 2, 3 ALL as keep_original even with 4 measured shots
    for (const v of batch.variants) {
      expect(v.job.recipe?.tailLockAfterShot).toBe(0);
      const measured4 = buildHybridWindowPlan(
        [
          { shotIndex: 0, fromSec: 0, toSec: 3 },
          { shotIndex: 1, fromSec: 3, toSec: 7 },
          { shotIndex: 2, fromSec: 7, toSec: 12 },
          { shotIndex: 3, fromSec: 12, toSec: 18 },
        ],
        v.job.recipe?.shotPolicies,
        18,
        { tailLockAfterShot: v.job.recipe?.tailLockAfterShot },
      );
      expect(measured4.entries.map((e) => e.policy)).toEqual([
        'ai_reshoot',
        'keep_original',
        'keep_original',
        'keep_original',
      ]);
      expect(measured4.windowGroups).toHaveLength(0);
    }

    // Merged opening window (shots 0+1) MUST keep shot 0 hook override (no duplicate un-overridden prompts)
    const mergedOverride = resolveGroupShotOverride(
      {
        id: 'win-1',
        shotIndices: [0, 1],
        contentFromSec: 0,
        contentToSec: 7,
        contentDurationSec: 7,
        editFromSec: 0,
        editToSec: 7,
        editDurationSec: 7,
        padBeforeSec: 0,
        padAfterSec: 0,
        protectedRanges: [],
        oversize: false,
      },
      [
        { shotIndex: 0, policy: 'local_edit', promptOverride: '强冲突开场', hookText: '千万别眨眼' },
        { shotIndex: 1, policy: 'local_edit' },
      ],
    );
    expect(applyShotHookOverride('基础提示', mergedOverride)).toContain('强冲突开场');
    expect(applyShotHookOverride('基础提示', mergedOverride)).toContain('千万别眨眼');

    // Malformed [null] variant returns 400 JobRelayError (never 500 TypeError)
    expect(() =>
      deriveHookVariants({
        parentJob: db.getJob(parent.id)!,
        db,
        jobsDir,
        config,
        variants: [null as unknown as { hookPrompt: string }],
      }),
    ).toThrow(JobRelayError);

    // Strict cached_hybrid must reject parent without cached tail
    expect(() =>
      deriveHookVariants({
        parentJob: db.getJob(parent.id)!,
        db,
        jobsDir,
        config,
        lockTailMode: 'cached_hybrid',
        variants: [{ hookPrompt: 'x' }],
      }),
    ).toThrow(JobRelayError);

    // Partial failure on variant #2 rolls back variant #1 as well
    const beforeCount = db.listJobs(50, 0).length;
    const origUpsert = db.upsertAsset.bind(db);
    let callNum = 0;
    vi.spyOn(db, 'upsertAsset').mockImplementation((input) => {
      callNum += 1;
      if (callNum === 2) throw new Error('simulated sqlite write error');
      return origUpsert(input);
    });
    expect(() =>
      deriveHookVariants({
        parentJob: db.getJob(parent.id)!,
        db,
        jobsDir,
        config,
        variants: [{ hookPrompt: 'v1' }, { hookPrompt: 'v2' }],
      }),
    ).toThrow(/simulated sqlite write error/);
    expect(db.listJobs(50, 0)).toHaveLength(beforeCount);

    // Symlink final.mp4 rejected
    vi.restoreAllMocks();
    const secretFile = join(root, 'secret.txt');
    writeFileSync(secretFile, 'secret');
    rmSync(finalAbs);
    symlinkSync(secretFile, finalAbs);
    expect(() =>
      deriveHookVariants({
        parentJob: db.getJob(parent.id)!,
        db,
        jobsDir,
        config,
        variants: [{ hookPrompt: 'symlink-test' }],
      }),
    ).toThrow(JobRelayError);
  });

  it('exposes POST /api/jobs/:id/derive-hooks over HTTP with validation and atomic 201 result', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wb-hook-http-'));
    dirs.push(dir);
    const configStore = new ConfigStore({ workbenchHome: dir, env: { HOME: dir, POPOST_FFMPEG: 'no-ffmpeg-test' } });
    const db = new WorkbenchDb(':memory:');
    dbs.push(db);
    const hub = new JobEventHub();
    const server = createServer(createRequestHandler({
      db,
      configStore,
      hub,
      pipeline: new ReplicationPipeline({ db, configStore, hub }),
      queue: new JobQueue(1),
      studioPool: new StudioProcessPool(60_000, 5000),
    }));
    try {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const created = await fetch(`${base}/api/jobs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'HTTP 母版' }),
      });
      const { job } = (await created.json()) as { job: JobRecord };
      mkdirSync(join(job.workDir, 'project/out'), { recursive: true });
      writeFileSync(join(job.workDir, 'project/out/final.mp4'), 'http-final-bytes');
      db.updateJob(job.id, {
        status: 'completed',
        stage: 'done',
        refVideoDurationSec: 12,
        result: { outputMp4Url: `/api/jobs/${job.id}/files/project/out/final.mp4`, durationSec: 12 },
      });

      const badRes = await fetch(`${base}/api/jobs/${job.id}/derive-hooks`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ variants: 'bad' }),
      });
      expect(badRes.status).toBe(400);

      const okRes = await fetch(`${base}/api/jobs/${job.id}/derive-hooks`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          hookEndSec: 3,
          variants: [
            { label: 'A', hookPrompt: '开场 A', hookText: '快看这里' },
            { label: 'B', hookPrompt: '开场 B', hookText: '别划走' },
          ],
        }),
      });
      expect(okRes.status).toBe(201);
      const data = (await okRes.json()) as HookBatchDeriveResult;
      expect(data.parentJobId).toBe(job.id);
      expect(data.variants).toHaveLength(2);
      expect(data.variants[0]!.tailMode).toBe('keep_original');
    } finally {
      hub.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('cleans up workDir when second mkdirSync fails inside deriveSingleCachedHybridVariant', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wb-hook-mkdir-fail-'));
    dirs.push(root);
    const jobsDir = join(root, 'jobs');
    const parentWorkDir = join(root, 'parent');
    mkdirSync(jobsDir, { recursive: true });
    mkdirSync(join(parentWorkDir, 'inputs'), { recursive: true });

    const db = new WorkbenchDb(':memory:');
    dbs.push(db);
    const configStore = new ConfigStore({ workbenchHome: join(root, 'wb'), env: { HOME: root, POPOST_FFMPEG: 'no-ffmpeg-test' } });
    const config = configStore.getResolved();

    const recipe = createRecipeForPreset('product_swap');
    recipe.shotPolicies = [
      { shotIndex: 0, policy: 'local_edit' },
      { shotIndex: 1, policy: 'keep_original' },
      { shotIndex: 2, policy: 'local_edit' },
    ];
    const parent = db.createJob({
      id: 'parent-mkdir-fail',
      title: '母版',
      topic: 'topic',
      voiceMode: 'native_host',
      autoRun: false,
      trimStartSec: 0,
      trimEndSec: 14,
      anchorStrategy: 'source_edit',
      editTarget: 'object',
      recipe,
      refAudioText: '',
      models: { llm: 'm-llm', image: 'm-img', video: 'm-vid', videoResolution: '720P', tts: 'm-tts' },
      workDir: parentWorkDir,
    });
    const clipAbs = join(parentWorkDir, 'inputs/ref-clip.mp4');
    const imgAbs = join(parentWorkDir, 'inputs/person_image.png');
    writeFileSync(clipAbs, 'fake-clip');
    writeFileSync(imgAbs, 'fake-img');
    db.upsertAsset({
      id: 'pm-ref-clip',
      jobId: parent.id,
      role: 'ref_clip',
      filename: 'ref-clip.mp4',
      relPath: 'inputs/ref-clip.mp4',
      mime: 'video/mp4',
      sizeBytes: 9,
    });
    const imgAsset = db.upsertAsset({
      id: 'pm-img',
      jobId: parent.id,
      role: 'person_image',
      filename: 'product.png',
      relPath: 'inputs/person_image.png',
      mime: 'image/png',
      sizeBytes: 8,
    });
    recipe.layers[0]!.refAssetIds = [imgAsset.id];
    db.updateJob(parent.id, { refVideoDurationSec: 14, recipe });
    const parentHydrated = db.getJob(parent.id)!;
    const plan: JobPlan = {
      planVersion: 'v-mkdir-1',
      referenceDurationSec: 14,
      shotCount: 3,
      hasSplitScreen: false,
      anchorPrompt: '',
      aspect: '16:9',
      canvasWidth: 320,
      canvasHeight: 180,
      editInputKey: editInputKey(parentHydrated),
      editShotSpans: [
        { shotIndex: 0, fromSec: 0, toSec: 3 },
        { shotIndex: 1, fromSec: 3, toSec: 9 },
        { shotIndex: 2, fromSec: 9, toSec: 14 },
      ],
      beats: [],
      shots: [{ id: 'source-edit', kind: 'host_talk', seconds: 14, aspect: '16:9', prompt: 'edit' }],
    };
    db.updateJob(parent.id, { plan, status: 'completed', stage: 'done' });
    const beforeCount = db.listJobs(50, 0).length;

    vi.resetModules();
    vi.doMock('node:fs', async () => {
      const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
      return {
        ...actual,
        mkdirSync: ((target: Parameters<typeof actual.mkdirSync>[0], options?: Parameters<typeof actual.mkdirSync>[1]) => {
          if (String(target).endsWith(join('project', 'assets', 'hybrid'))) {
            throw Object.assign(new Error('simulated mkdir EACCES'), { code: 'EACCES' });
          }
          return actual.mkdirSync(target, options);
        }) as typeof actual.mkdirSync,
      };
    });
    try {
      const { deriveHookVariants: deriveWithMock } = await import('../hook-variants.ts');
      expect(() =>
        deriveWithMock({
          parentJob: db.getJob(parent.id)!,
          db,
          jobsDir,
          config,
          lockTailMode: 'cached_hybrid',
          variants: [{ label: 'A', hookPrompt: '开场 A' }],
        }),
      ).toThrow(/simulated mkdir EACCES/);
      expect(readdirSync(jobsDir)).toEqual([]);
      expect(db.listJobs(50, 0)).toHaveLength(beforeCount);
    } finally {
      vi.doUnmock('node:fs');
      vi.resetModules();
    }
  });
});
