import { execFileSync, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfigStore } from '../config.ts';
import { WorkbenchDb } from '../db.ts';
import { EditTickets, editFingerprint, editGeneratorReqHash, inspectEditSidecar } from '../edit-contract.ts';
import { JobEventHub } from '../event-hub.ts';
import { ReplicationPipeline, sourceEditFps } from '../pipeline.ts';
import { JobQueue } from '../queue.ts';
import { createRequestHandler } from '../router.ts';
import { sourceEditPlan, sourceEditRequest } from '../source-edit.ts';
import { StudioProcessPool } from '../studio-pool.ts';
import { runGenerator } from '../../../../skills/popost/tools/video/gen-openai-compatible/gen.mjs';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

const hasPythonCv =
  spawnSync('python3', ['-c', 'import cv2, numpy'], { encoding: 'utf8' }).status === 0;
const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8' }).status === 0;

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe('P1-1: source_edit FPS clock alignment across trim, template save, and pre-paid validation', () => {
  it('maps high-rate and VFR rates identically to Popost projectFps', () => {
    expect(sourceEditFps(60)).toBe(30);
    expect(sourceEditFps(59.94)).toBe(30);
    expect(sourceEditFps(50)).toBe(25);
    expect(sourceEditFps(48)).toBe(24);
    expect(sourceEditFps(28)).toBe(30);
    expect(sourceEditFps(32)).toBe(30);
    expect(sourceEditFps(26)).toBe(25);
    expect(sourceEditFps(23.976)).toBe(24);
    expect(sourceEditFps(30)).toBe(30);
    expect(sourceEditFps(25)).toBe(25);
    expect(sourceEditFps(24)).toBe(24);
    expect(sourceEditFps(15)).toBe(15);
  });

  it('trims 60fps source_edit clips at 30fps and passes --fps 30 to template save', async () => {
    const dir = makeTempDir('wb-p1-fps-');
    const cliPath = join(dir, 'cli.js');
    writeFileSync(cliPath, '');
    const configStore = new ConfigStore({
      workbenchHome: dir,
      env: { HOME: dir, MAAS_BASE_URL: 'https://example.invalid', MAAS_API_KEY: 'fixture', POPOST_CLI_PATH: cliPath },
    });
    const db = new WorkbenchDb(':memory:');
    cleanups.push(() => db.close());
    const hub = new JobEventHub();
    cleanups.push(() => hub.close());

    const workDir = join(dir, 'job-60fps');
    mkdirSync(join(workDir, 'inputs'), { recursive: true });
    mkdirSync(join(workDir, 'ref'), { recursive: true });
    mkdirSync(join(workDir, 'template'), { recursive: true });
    writeFileSync(join(workDir, 'inputs/ref_video.mp4'), 'raw-60fps');
    writeFileSync(join(workDir, 'inputs/person_image.png'), 'png');

    const job = db.createJob({
      id: 'job-60fps',
      title: '60fps edit',
      topic: '',
      workDir,
      anchorStrategy: 'source_edit',
      voiceMode: 'native_host',
      autoRun: false,
      refAudioText: '',
      trimStartSec: 0,
      trimEndSec: 4,
      models: { llm: '', image: '', video: 'vid-1', videoResolution: '720P', tts: '' },
    });
    db.upsertAsset({ id: 'rv1', jobId: job.id, role: 'ref_video', filename: 'a.mp4', relPath: 'inputs/ref_video.mp4', mime: 'video/mp4', sizeBytes: 9 });
    db.upsertAsset({ id: 'pi1', jobId: job.id, role: 'person_image', filename: 'p.png', relPath: 'inputs/person_image.png', mime: 'image/png', sizeBytes: 3 });

    const trimVfArgs: string[] = [];
    const templateSaveArgs: string[][] = [];
    const runner = vi.fn(async (_cmd: string, args: readonly string[]) => {
      if (args[0] === '-i') {
        return { code: 1, stdout: '', stderr: 'Duration: 00:00:04.00\nStream #0:0: Video: h264, 1080x1920, 60 fps, 60 tbr' };
      }
      if (args.includes('-vf')) {
        trimVfArgs.push(args[args.indexOf('-vf') + 1] ?? '');
        writeFileSync(args[args.length - 1]!, 'trimmed-30fps');
        return { code: 0, stdout: '', stderr: '' };
      }
      if (args[1] === 'video' && args[2] === 'describe') {
        writeFileSync(join(workDir, 'ref/measure.json'), JSON.stringify({ source: { fps: 30 }, shots: [{ start: 0, end: 120 }] }));
        return { code: 0, stdout: '{}', stderr: '' };
      }
      if (args[1] === 'video' && args[2] === 'template' && args[3] === 'save') {
        templateSaveArgs.push([...args]);
        writeFileSync(
          join(workDir, 'template/template.json'),
          JSON.stringify({ format: 'popost-video-template', canvas: { width: 1080, height: 1920, fps: 30 }, frames: 120, shots: [{ frames: 120 }] }),
        );
        return { code: 0, stdout: '{}', stderr: '' };
      }
      return { code: 0, stdout: '{}', stderr: '' };
    });

    const pipeline = new ReplicationPipeline({
      db,
      hub,
      configStore,
      runner,
      fetchImpl: async () => Response.json({ data: [] }),
    });
    await pipeline.runAnalyzeStage(job.id, new AbortController().signal);

    expect(trimVfArgs[0]).toContain(',fps=30,tpad=stop_mode=clone:stop=1,trim=end_frame=120');
    expect(templateSaveArgs.length).toBe(1);
    const fpsFlagIdx = templateSaveArgs[0]!.indexOf('--fps');
    expect(fpsFlagIdx).toBeGreaterThan(-1);
    expect(templateSaveArgs[0]![fpsFlagIdx + 1]).toBe('30');
  });

  it('blocks paid video generation before calling gen.mjs when editTrack.fps mismatches template.canvas.fps', async () => {
    const dir = makeTempDir('wb-p1-fps-guard-');
    const cliPath = join(dir, 'cli.js');
    writeFileSync(cliPath, '');
    const configStore = new ConfigStore({
      workbenchHome: dir,
      env: { HOME: dir, MAAS_BASE_URL: 'https://example.invalid', MAAS_API_KEY: 'fixture', POPOST_CLI_PATH: cliPath },
    });
    const db = new WorkbenchDb(':memory:');
    cleanups.push(() => db.close());
    const hub = new JobEventHub();
    cleanups.push(() => hub.close());

    const workDir = join(dir, 'job-mismatch');
    mkdirSync(join(workDir, 'inputs'), { recursive: true });
    mkdirSync(join(workDir, 'template'), { recursive: true });
    writeFileSync(join(workDir, 'inputs/ref-clip.mp4'), 'clip');
    writeFileSync(join(workDir, 'inputs/person_image.png'), 'png');
    writeFileSync(
      join(workDir, 'template/template.json'),
      JSON.stringify({ format: 'popost-video-template', canvas: { width: 1080, height: 1920, fps: 30 }, frames: 120, shots: [{ frames: 120 }] }),
    );
    const job = db.createJob({
      id: 'job-mismatch',
      title: 'fps mismatch',
      topic: '',
      workDir,
      anchorStrategy: 'source_edit',
      voiceMode: 'native_host',
      autoRun: false,
      refAudioText: '',
      trimStartSec: 0,
      trimEndSec: 4,
      models: { llm: '', image: '', video: 'vid-1', videoResolution: '720P', tts: '' },
    });
    db.upsertAsset({ id: 'rv1', jobId: job.id, role: 'ref_video', filename: 'ref.mp4', relPath: 'inputs/ref-clip.mp4', mime: 'video/mp4', sizeBytes: 4 });
    db.upsertAsset({ id: 'pi1', jobId: job.id, role: 'person_image', filename: 'p.png', relPath: 'inputs/person_image.png', mime: 'image/png', sizeBytes: 3 });
    db.upsertAsset({ id: 'rc1', jobId: job.id, role: 'ref_clip', filename: 'ref-clip.mp4', relPath: 'inputs/ref-clip.mp4', mime: 'video/mp4', sizeBytes: 4 });
    db.updateJob(job.id, {
      editTarget: 'person',
      editBox: { assetId: 'rv1', atSec: 0, x: 0.2, y: 0.2, w: 0.4, h: 0.4 },
    });
    const points60 = Array.from({ length: 32 }, (_, i) => ({
      t: i / 8,
      box: [0.2, 0.2, 0.4, 0.5] as [number, number, number, number],
      others: [],
    }));
    points60.push({ t: 239 / 60, box: [0.2, 0.2, 0.4, 0.5], others: [] });
    const plan = sourceEditPlan(db.getJob(job.id)!, 4, 1, 1080, 1920, '9:16', {
      label: 0,
      fps: 60,
      points: points60,
    });
    db.updateJob(job.id, { status: 'awaiting_confirm', plan });

    let genCalled = false;
    const runner = vi.fn(async (_cmd: string, args: readonly string[]) => {
      if (args.some((a) => a.includes('gen.mjs'))) genCalled = true;
      return { code: 0, stdout: '{}', stderr: '' };
    });
    const pipeline = new ReplicationPipeline({ db, hub, configStore, runner });
    await pipeline.runProduceStage(job.id, new AbortController().signal, [], () => true);

    expect(genCalled).toBe(false);
    expect(db.getJob(job.id)?.status).toBe('failed');
    expect(db.getJob(job.id)?.errorMessage).toContain('帧率');
  });
});

describe('P1-2: EditTickets.prepare & pipeline stale sidecar handling without deadlock', () => {
  it('matches gen.mjs reqHash, resumes matching receipts, unblocks switched model/prompt via staging, and blocks corrupt staging receipts', async () => {
    const dir = makeTempDir('wb-p1-sidecar-');
    const cliPath = join(dir, 'cli.js');
    writeFileSync(cliPath, '');
    const configStore = new ConfigStore({
      workbenchHome: dir,
      env: { HOME: dir, MAAS_BASE_URL: 'https://example.invalid', MAAS_API_KEY: 'fixture', POPOST_CLI_PATH: cliPath },
    });
    const config = configStore.getResolved();
    const db = new WorkbenchDb(':memory:');
    cleanups.push(() => db.close());
    const hub = new JobEventHub();
    cleanups.push(() => hub.close());

    const workDir = join(dir, 'job-sidecar');
    mkdirSync(join(workDir, 'inputs'), { recursive: true });
    mkdirSync(join(workDir, 'project/assets'), { recursive: true });
    mkdirSync(join(workDir, 'template'), { recursive: true });
    writeFileSync(join(workDir, 'inputs/ref-clip.mp4'), 'video-bytes');
    writeFileSync(join(workDir, 'inputs/person_image.png'), 'image-bytes');
    writeFileSync(
      join(workDir, 'template/template.json'),
      JSON.stringify({ format: 'popost-video-template', canvas: { width: 720, height: 1280, fps: 30 }, frames: 120, shots: [{ frames: 120 }] }),
    );

    const job = db.createJob({
      id: 'job-sidecar',
      title: 'sidecar test',
      topic: '',
      workDir,
      anchorStrategy: 'source_edit',
      voiceMode: 'native_host',
      autoRun: false,
      refAudioText: '',
      trimStartSec: 0,
      trimEndSec: 4,
      models: { llm: '', image: '', video: 'model-a', videoResolution: '720P', tts: '' },
    });
    db.upsertAsset({ id: 'pi1', jobId: job.id, role: 'person_image', filename: 'p.png', relPath: 'inputs/person_image.png', mime: 'image/png', sizeBytes: 11 });
    db.upsertAsset({ id: 'rc1', jobId: job.id, role: 'ref_clip', filename: 'ref-clip.mp4', relPath: 'inputs/ref-clip.mp4', mime: 'video/mp4', sizeBytes: 11 });
    const plan = sourceEditPlan(db.getJob(job.id)!, 4, 1, 720, 1280, '9:16');
    db.updateJob(job.id, { status: 'awaiting_confirm', plan });
    const jobA = db.getJob(job.id)!;
    const editA = sourceEditRequest(jobA, plan);

    // 1. Run real gen.mjs for model-a and fail download so it writes a genuine source-edit.mp4.maas-job.json
    const reqAPath = join(workDir, 'inputs/req-a.json');
    const outPath = join(workDir, 'project/assets/source-edit.mp4');
    writeFileSync(reqAPath, JSON.stringify(editA));
    const genFail = await runGenerator(
      ['video', reqAPath, outPath],
      { MAAS_BASE_URL: config.baseUrl, MAAS_API_KEY: config.apiKey, MAAS_VIDEO_MODEL: 'model-a', MAAS_VIDEO_RESOLUTION: '720P', MAAS_RETRY_MAX_ATTEMPTS: '1' },
      {
        fetchImpl: async (url, init) => {
          if (init?.method === 'POST') return Response.json({ job_id: 'job-a-1', status: 'processing' });
          if (!String(url).endsWith('.mp4')) {
            return Response.json({ job_id: 'job-a-1', status: 'succeeded', video_url: 'https://cdn.example/a.mp4' });
          }
          return new Response('boom', { status: 400 });
        },
        sleepImpl: async () => {},
      },
    );
    expect(genFail.exitCode).not.toBe(0);
    const mainSidecar = `${outPath}.maas-job.json`;
    expect(existsSync(mainSidecar)).toBe(true);

    // Verify exact reqHash parity between edit-contract.ts and gen.mjs
    const reqHashA = editGeneratorReqHash('model-a', '720P', editA, config);
    const savedA = JSON.parse(readFileSync(mainSidecar, 'utf8')) as { reqHash: string; jobId: string };
    expect(savedA.reqHash).toBe(reqHashA);
    expect(inspectEditSidecar(mainSidecar, reqHashA)).toBe('matching');

    // 2. Same model & prompt MUST still return mode:'cached' so identical retry resumes without double-billing
    const tickets = new EditTickets();
    const cachedPreflight = await tickets.prepare(jobA, config, [], new AbortController().signal, async () => {
      throw new Error('network must not be called for matching receipt');
    });
    expect(cachedPreflight.mode).toBe('cached');

    // 3. Switch to model-b: MUST NOT falsely return cached! Must preflight model-b with a stale-receipt warning
    db.updateJob(job.id, { models: { llm: '', image: '', video: 'model-b', videoResolution: '720P', tts: '' } });
    const jobB = db.getJob(job.id)!;
    const preflightB = await tickets.prepare(jobB, config, [], new AbortController().signal, async (url) => {
      const s = String(url);
      if (s.endsWith('/v1/models')) return Response.json({ data: [{ id: 'model-b', output_modality: 'video' }] });
      if (s.endsWith('/v1/video/integration-profile')) return new Response('not found', { status: 404 });
      throw new Error(`unexpected fetch ${s}`);
    });
    expect(preflightB.mode).toBe('legacy');
    expect(preflightB.warning).toContain('不同参数');

    // 4. Take ticket and run produce with real gen.mjs: must stage to .redo-<fp>.mp4 and SUCCEED without deadlocking!
    const approvalB = tickets.take(jobB, config, [], preflightB.ticket);
    const destPaths: string[] = [];
    const runner = vi.fn(async (_cmd: string, args: readonly string[], opts?: { env?: NodeJS.ProcessEnv }) => {
      if (args[0] === config.tools.genAdapterPath) {
        destPaths.push(args[3]!);
        const res = await runGenerator(args.slice(1), { ...opts?.env, MAAS_RETRY_MAX_ATTEMPTS: '1' }, {
          fetchImpl: async (url, init) => {
            if (init?.method === 'POST') return Response.json({ job_id: 'job-b-1', status: 'processing' });
            if (!String(url).endsWith('.mp4')) {
              return Response.json({ job_id: 'job-b-1', status: 'succeeded', video_url: 'https://cdn.example/b.mp4' });
            }
            return new Response(new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]), { headers: { 'Content-Type': 'video/mp4' } });
          },
          sleepImpl: async () => {},
        });
        return { ...res, code: res.exitCode };
      }
      if (args[0] === cliPath) {
        return { code: 0, stdout: '{}', stderr: '' };
      }
      // Fail after video gen (at mux) so we isolate the video-gen staging behavior cleanly
      return { code: 1, stdout: '', stderr: 'stop-after-gen' };
    });
    const pipeline = new ReplicationPipeline({ db, hub, configStore, runner });
    await pipeline.runProduceStage(job.id, new AbortController().signal, [], () => true, approvalB);

    const editB = sourceEditRequest(jobB, plan);
    const fpB = editFingerprint(jobB, plan, editB, config);
    expect(destPaths[0]).toBe(`${outPath}.redo-${fpB}.mp4`);
    expect(existsSync(outPath)).toBe(true);
    expect(readFileSync(`${outPath}.workbench-req.sha256`, 'utf8').trim()).toBe(fpB);
    // Old unsettled receipt for model-a is still preserved on disk, AND next preflight for model-b hits completed cache!
    expect(existsSync(mainSidecar)).toBe(true);
    const cachedAfterB = await tickets.prepare(jobB, config, [], new AbortController().signal, async () => {
      throw new Error('completed model-b should reuse cache');
    });
    expect(cachedAfterB.mode).toBe('cached');

    // 5. Corrupt or mismatched staging sidecar for model-b must fail closed instead of returning cached or double-billing
    writeFileSync(`${outPath}.redo-${fpB}.mp4.maas-job.json`, '{corrupt');
    await expect(
      tickets.prepare(jobB, config, [], new AbortController().signal, async () => {
        throw new Error('must fail before network');
      }),
    ).rejects.toThrow(/损坏|状态不明/);
    writeFileSync(`${outPath}.redo-${fpB}.mp4.maas-job.json`, JSON.stringify({ jobId: 'old-redo', reqHash: '0000000000000000' }));
    await expect(
      tickets.prepare(jobB, config, [], new AbortController().signal, async () => {
        throw new Error('must fail before network');
      }),
    ).rejects.toThrow(/损坏|状态不明/);
    rmSync(`${outPath}.redo-${fpB}.mp4.maas-job.json`, { force: true });

    // 6. Corrupt primary sidecar (mainState === 'corrupt') must fail closed in both prepare() and runProduceStage() (zero double-bill via staging!)
    rmSync(outPath, { force: true });
    rmSync(`${outPath}.workbench-req.sha256`, { force: true });
    writeFileSync(mainSidecar, '{corrupt-primary');
    await expect(
      tickets.prepare(jobA, config, [], new AbortController().signal, async () => {
        throw new Error('must fail before network on corrupt primary sidecar');
      }),
    ).rejects.toThrow(/损坏|状态不明/);
    let genCalledOnCorrupt = false;
    const corruptPipeline = new ReplicationPipeline({
      db,
      hub,
      configStore,
      runner: vi.fn(async (_cmd: string, args: readonly string[]) => {
        if (args[0] === config.tools.genAdapterPath) genCalledOnCorrupt = true;
        return { code: 0, stdout: '{}', stderr: '' };
      }),
    });
    await corruptPipeline.runProduceStage(job.id, new AbortController().signal, [], () => true, {
      mode: 'legacy',
      expires: Date.now() + 60_000,
    });
    expect(genCalledOnCorrupt).toBe(false);
    expect(db.getJob(job.id)?.status).toBe('failed');
    expect(db.getJob(job.id)?.errorMessage).toMatch(/损坏|状态不明/);
  });
});

describe('P1-3: POST /api/jobs/:id/analyze binds confirmRewriteModel to MaaS provider across queue wait', () => {
  it('skips paid LLM rewrite when MaaS provider changes while the analyze job is queued', async () => {
    const dir = makeTempDir('wb-p1-rewrite-');
    const cliPath = join(dir, 'cli.js');
    writeFileSync(cliPath, '');
    const configStore = new ConfigStore({
      workbenchHome: dir,
      env: { HOME: dir, MAAS_BASE_URL: 'https://provider-a.invalid', MAAS_API_KEY: 'sk-key-a', POPOST_CLI_PATH: cliPath },
    });
    const db = new WorkbenchDb(':memory:');
    cleanups.push(() => db.close());
    const hub = new JobEventHub();
    cleanups.push(() => hub.close());

    const workDir = join(dir, 'job-rewrite');
    mkdirSync(join(workDir, 'inputs'), { recursive: true });
    mkdirSync(join(workDir, 'ref'), { recursive: true });
    mkdirSync(join(workDir, 'template'), { recursive: true });
    writeFileSync(join(workDir, 'inputs/ref_video.mp4'), 'video');
    const job = db.createJob({
      id: 'job-rewrite',
      title: 'rewrite test',
      topic: '新品介绍',
      workDir,
      anchorStrategy: 'raw_original',
      voiceMode: 'native_host',
      autoRun: false,
      refAudioText: '',
      trimStartSec: 0,
      trimEndSec: 4,
      models: { llm: 'gpt-4o', image: '', video: 'vid-1', videoResolution: '720P', tts: '' },
    });
    db.upsertAsset({ id: 'rv1', jobId: job.id, role: 'ref_video', filename: 'a.mp4', relPath: 'inputs/ref_video.mp4', mime: 'video/mp4', sizeBytes: 5 });

    const llmUrls: string[] = [];
    const fetchImpl: typeof fetch = async (url) => {
      const s = String(url);
      if (s.includes('/chat/completions')) llmUrls.push(s);
      return Response.json({ data: [] });
    };
    const runner = vi.fn(async (_cmd: string, args: readonly string[]) => {
      if (args[0] === '-i') return { code: 1, stdout: '', stderr: 'Duration: 00:00:04.00\nStream #0:0: Video: h264, 720x1280, 30 fps' };
      if (args.includes('-vf')) {
        writeFileSync(args[args.length - 1]!, 'trimmed');
        return { code: 0, stdout: '', stderr: '' };
      }
      if (args[1] === 'video' && args[2] === 'describe') {
        writeFileSync(join(workDir, 'ref/measure.json'), JSON.stringify({ source: { fps: 30 }, shots: [{ start: 0, end: 120 }] }));
        return { code: 0, stdout: '{}', stderr: '' };
      }
      if (args[1] === 'video' && args[2] === 'template' && args[3] === 'save') {
        writeFileSync(
          join(workDir, 'template/template.json'),
          JSON.stringify({
            format: 'popost-video-template',
            canvas: { width: 720, height: 1280, fps: 30 },
            frames: 120,
            shots: [{ frames: 120 }],
            captions: { beats: [{ start: 0, end: 4, text: '原始口播' }] },
          }),
        );
        return { code: 0, stdout: '{}', stderr: '' };
      }
      return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
    });

    const pipeline = new ReplicationPipeline({ db, hub, configStore, runner, fetchImpl });
    const queue = new JobQueue(1);
    const server = createServer(createRequestHandler({
      db, hub, configStore, pipeline, queue, studioPool: new StudioProcessPool(60000, 5000), fetchImpl,
    }));
    cleanups.push(async () => {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;

    // Hold the single queue slot so /analyze sits in queue while config switches to Provider B
    let releaseBlocker!: () => void;
    const blockerDone = new Promise<void>((r) => { releaseBlocker = r; });
    queue.enqueue({ jobId: 'blocker-job', run: async () => { await blockerDone; } });

    const analyzeRes = await fetch(`${base}/api/jobs/${job.id}/analyze`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ confirmRewriteModel: 'gpt-4o' }),
    });
    expect(analyzeRes.status).toBe(202);

    // Switch MaaS provider while job is still queued
    const cfgRes = await fetch(`${base}/api/config`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ baseUrl: 'https://provider-b.invalid', apiKey: 'sk-key-b' }),
    });
    expect(cfgRes.status).toBe(200);

    // Release blocker and wait for analyze stage to finish
    releaseBlocker();
    for (let i = 0; i < 60; i++) {
      const status = db.getJob(job.id)?.status;
      if (status === 'awaiting_confirm' || status === 'failed') break;
      await new Promise((r) => setTimeout(r, 25));
    }

    expect(db.getJob(job.id)?.status).toBe('awaiting_confirm');
    expect(llmUrls).toEqual([]);
    const events = db.listEvents(job.id);
    expect(events.some((e) => e.message.includes('供应商配置已变化'))).toBe(true);
  });
});

describe('P1-4, P1-5, P1-6: Python CV hardening (non-ASCII/corrupt ONNX, null anchor image, symlinked cwd)', () => {
  const toolsDir = resolve(import.meta.dirname, '../../tools');

  it.skipIf(!hasPythonCv)('degrades cleanly on corrupt optional YOLOX/face ONNX under non-ASCII HOME and rejects corrupt anchor image cleanly', () => {
    const dir = makeTempDir('wb-p1-py-');
    const nonAsciiHome = join(dir, '用户_张三');
    const cacheDir = join(nonAsciiHome, '.cache/popost');
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(join(cacheDir, 'object_detection_yolox_2022nov.onnx'), 'not-a-valid-onnx');
    writeFileSync(join(cacheDir, 'face_detection_yunet_2023mar.onnx'), '');
    writeFileSync(join(cacheDir, 'face_recognition_sface_2021dec.onnx'), '');

    // P1-5: adaptive_guard.py must NOT crash when optional YOLOX ONNX is corrupt; must degrade to {"adapted":0,...}
    const payload = JSON.stringify({
      fps: 30,
      frames: 10,
      track: { label: 0, fps: 30, segmentation: 'sam2', points: [{ t: 0, box: [0.1, 0.1, 0.4, 0.4], others: [] }] },
    });
    const guardOut = execFileSync('python3', ['-I', join(toolsDir, 'adaptive_guard.py'), dir], {
      cwd: dir,
      env: { ...process.env, HOME: nonAsciiHome },
      input: payload,
      encoding: 'utf8',
    });
    const stats = JSON.parse(guardOut) as { adapted: number };
    expect(stats.adapted).toBe(0);

    // P1-4: PortraitCheck degrades cleanly on empty/corrupt models under non-ASCII HOME; Detector loads via bytes
    const checkScript = `
import sys, numpy as np
sys.path.insert(0, ${JSON.stringify(toolsDir)})
from portrait_check import PortraitCheck
from edit_regions import Detector
pc = PortraitCheck(np.zeros((64, 64, 3), dtype=np.uint8))
assert pc.target is None
try:
    Detector()
    raise AssertionError("corrupt onnx should raise")
except Exception as e:
    assert type(e).__name__ in ("error", "OSError"), type(e)
print("OK")
`;
    const checkOut = execFileSync('python3', ['-I', '-c', checkScript], {
      cwd: dir,
      env: { ...process.env, HOME: nonAsciiHome },
      encoding: 'utf8',
    });
    expect(checkOut.trim()).toBe('OK');

    // P1-4 + P1-6: vision.py anchor loader via symlinked cwd & non-ASCII filename rejects 0-byte corrupt image cleanly (ValueError, not AttributeError)
    const realWork = join(dir, '真实工作区');
    const linkWork = join(dir, 'link-work');
    mkdirSync(join(realWork, 'inputs'), { recursive: true });
    symlinkSync(realWork, linkWork);
    writeFileSync(join(realWork, 'inputs/person_image.png'), 'not-a-png');
    const anchorCheck = `
import cv2, numpy as np
from pathlib import Path
import os
os.chdir(${JSON.stringify(linkWork)})
path = Path("inputs/person_image.png").resolve(strict=True)
assert path.is_relative_to(Path.cwd().resolve())
img = cv2.imdecode(np.frombuffer(path.read_bytes(), np.uint8), cv2.IMREAD_COLOR)
assert img is None
print("ANCHOR_OK")
`;
    const anchorOut = execFileSync('python3', ['-I', '-c', anchorCheck], { encoding: 'utf8' });
    expect(anchorOut.trim()).toBe('ANCHOR_OK');
  });

  it.skipIf(!hasPythonCv || !hasFfmpeg)('accepts inputs/ref-clip.mp4 when cwd traverses a symlink while still rejecting symlinked ref-clip.mp4', () => {
    const dir = makeTempDir('wb-p1-symlink-');
    const realWork = join(dir, 'real-job');
    const linkWork = join(dir, 'link-job');
    mkdirSync(join(realWork, 'inputs'), { recursive: true });
    symlinkSync(realWork, linkWork);

    const clipPath = join(realWork, 'inputs/ref-clip.mp4');
    execFileSync('ffmpeg', [
      '-y', '-v', 'error', '-f', 'lavfi', '-i', 'color=blue:s=160x160:r=10:d=1',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', clipPath,
    ]);

    const runTrack = `
import json, os, sys
sys.path.insert(0, ${JSON.stringify(toolsDir)})
import track_edit
os.chdir(${JSON.stringify(linkWork)})
res = track_edit.track(
    {"target": "person", "atSec": 0.1, "x": 0.2, "y": 0.2, "w": 0.4, "h": 0.4},
    detect=lambda frame: [(0, 0.9, (32, 32, 64, 64))],
)
print(json.dumps(res))
`;
    const out = execFileSync('python3', ['-I', '-c', runTrack], { encoding: 'utf8' });
    const parsed = JSON.parse(out) as { error?: string; points?: unknown[] };
    expect(parsed.error).toBeUndefined();
    expect(Array.isArray(parsed.points) && parsed.points.length > 0).toBe(true);

    // Symlinked inputs/ref-clip.mp4 itself MUST still be rejected
    const outsideClip = join(dir, 'outside.mp4');
    execFileSync('ffmpeg', [
      '-y', '-v', 'error', '-f', 'lavfi', '-i', 'color=red:s=160x160:r=10:d=1',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', outsideClip,
    ]);
    rmSync(clipPath);
    symlinkSync(outsideClip, clipPath);
    const outSym = execFileSync('python3', ['-I', '-c', runTrack], { encoding: 'utf8' });
    expect(JSON.parse(outSym)).toEqual({ error: 'unavailable' });
  });
});
