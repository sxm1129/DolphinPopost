import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { directorFallbackChoices } from '../../shared/director-models.ts';
import {
  defaultVideoModel,
  pickSupportedVideoResolution,
  resolveVideoModel,
} from '../../shared/portrait-model.ts';
import { ConfigStore } from '../config.ts';
import { WorkbenchDb } from '../db.ts';
import { JobEventHub } from '../event-hub.ts';
import { classifyModels, rewriteScriptWithLlm } from '../maas-client.ts';
import { ReplicationPipeline, type ChildRunner } from '../pipeline.ts';
import { JobQueue } from '../queue.ts';
import { createRequestHandler } from '../router.ts';
import { StudioProcessPool } from '../studio-pool.ts';

describe('metadata-driven model classification, resolution helpers & director fallback', () => {
  it('classifies opaque IDs via /v1/models metadata and generic capability keywords without hardcoded vendor names', () => {
    const grouped = classifyModels([
      { id: 'provider/video-default', output_modality: 'video', is_default: true },
      { id: 'provider/opaque-edit', supports_video_edit: true },
      { id: 'provider/t2v-fast' },
      { id: 'provider/v2v-studio' },
      { id: 'provider/clip-i2v' },
      { id: 'provider/general-chat' },
      { id: 'provider/voice-tts' },
    ]);

    expect(grouped.video).toEqual([
      'provider/clip-i2v',
      'provider/opaque-edit',
      'provider/t2v-fast',
      'provider/v2v-studio',
      'provider/video-default',
    ]);
    expect(grouped.llm).toContain('provider/general-chat');
    expect(grouped.llm).not.toContain('provider/video-default');
    expect(grouped.tts).toContain('provider/voice-tts');
    expect(defaultVideoModel(grouped)).toBe('provider/video-default');
  });

  it('excludes compound utility output_modality strings before splitting tokens', () => {
    const grouped = classifyModels([
      { id: 'vendor/model-a', output_modality: 'speech to text' },
      { id: 'vendor/model-b', output_modality: 'audio/transcriptions' },
      { id: 'vendor/model-c', output_modality: 'video upscale' },
      { id: 'vendor/model-d', output_modality: 'text embedding' },
      { id: 'vendor/model-e', output_modality: 'video+image' },
    ]);
    expect(grouped.video).toEqual(['vendor/model-e']);
    expect(grouped.image).toEqual(['vendor/model-e']);
    expect(grouped.tts).toEqual([]);
    expect(grouped.llm).toEqual([]);
    expect(grouped.meta?.['vendor/model-c']?.outputModality).toBeUndefined();
  });

  it('resolves video model priority and picks supported resolution tiers', () => {
    const grouped = classifyModels([
      { id: 'provider/video-default', output_modality: 'video', is_default: true, supported_resolutions: ['720p', '1080p'] },
    ]);
    expect(resolveVideoModel('custom-v', 'cfg-v', grouped)).toBe('custom-v');
    expect(resolveVideoModel('', 'cfg-v', grouped)).toBe('cfg-v');
    expect(resolveVideoModel('', '', grouped)).toBe('provider/video-default');
    expect(pickSupportedVideoResolution(grouped.meta?.['provider/video-default'], '480P')).toBe('720P');
    expect(pickSupportedVideoResolution(grouped.meta?.['provider/video-default'], '1080P')).toBe('1080P');
    expect(pickSupportedVideoResolution(undefined, '480P')).toBe('480P');
  });

  it('provides directorFallbackChoices for standard /v1/models without capability metadata while excluding blocked models', () => {
    const grouped = classifyModels([
      { id: 'provider/video-alt', output_modality: 'video' },
      { id: 'provider/video-default', output_modality: 'video', is_default: true },
      { id: 'provider/disabled-vid', available: false },
      { id: 'provider/no-edit-vid', supports_video_edit: false },
      { id: 'provider/short-vid', max_duration_sec: 4 },
    ]);

    const choices = directorFallbackChoices(grouped, 6);
    expect(choices.map((c) => c.id)).toEqual(['provider/video-default', 'provider/video-alt']);
    expect(choices[0]).toMatchObject({ id: 'provider/video-default', size: '720P' });
    expect(choices[0]!.reason).toContain('平台默认视频模型');

    const withSaved = directorFallbackChoices(grouped, 6, {
      video: 'provider/video-alt',
      videoResolution: '480P',
    });
    expect(withSaved[0]).toMatchObject({ id: 'provider/video-alt', size: '480P' });

    // Non-standard pricing_tiers keys without supported_resolutions must not disqualify the model
    const customTiers = classifyModels([
      { id: 'provider/video-default', output_modality: 'video', is_default: true, pricing_tiers: { '768P': { cny_per_sec: 0.2 }, standard: { cny_per_sec: 0.1 } } },
    ]);
    expect(directorFallbackChoices(customTiers, 6)).toMatchObject([
      { id: 'provider/video-default', size: '720P' },
    ]);
  });

  it('fallback script rewrite prompt adapts to topic instead of hardcoding study room', async () => {
    const res = await rewriteScriptWithLlm('', '', '', {
      topic: '便携咖啡机评测',
      beats: [{ index: 0, startSec: 0, endSec: 3, originalText: '大家好', newText: '大家好', maxChars: 10 }],
      hasSplitScreen: false,
      anchorStrategy: 'faithful_bg',
      hasPersonImage: true,
      aspect: '9:16',
    });
    expect(res.anchorPrompt).not.toContain('书房');
    expect(res.anchorPrompt).toContain('便携咖啡机评测');
  });
});

describe('router & pipeline platform-default video model inheritance', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('caches platform-default video model + compatible resolution from /api/maas/models for POST /api/jobs without split-brain estimate pricing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wb-default-video-'));
    const configStore = new ConfigStore({
      workbenchHome: dir,
      env: {
        HOME: dir,
        MAAS_BASE_URL: 'https://maas.example.test',
        MAAS_API_KEY: 'sk-test-default-video',
      },
    });
    const db = new WorkbenchDb(':memory:');
    const hub = new JobEventHub();
    const queue = new JobQueue(2);
    const studioPool = new StudioProcessPool(60_000, 5_000);
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('/v1/models')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 'provider/video-default',
                output_modality: 'video',
                is_default: true,
                supported_resolutions: ['720p', '1080p'],
                pricing_tiers: { '720p': { cny_per_sec: 0.2 } },
              },
              { id: 'provider/other-video', type: 'video' },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/v1/models/')) {
        return new Response(
          JSON.stringify({
            data: {
              id: 'provider/video-default',
              pricing_tiers: { '720p': { cny_per_sec: 0.2 } },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({}), { status: 404 });
    };
    const pipeline = new ReplicationPipeline({ db, configStore, hub, fetchImpl });
    const handler = createRequestHandler({
      db,
      configStore,
      hub,
      queue,
      pipeline,
      studioPool,
      fetchImpl,
    });
    const server: Server = createServer(handler);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    cleanups.push(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await studioPool.closeAll();
      hub.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });

    // Fetch /api/maas/models first so the router caches platform-declared default video + resolution metadata
    const modelsRes = await fetch(`${baseUrl}/api/maas/models`);
    expect(modelsRes.status).toBe(200);

    // Create a job without specifying models.video -> inherits cached platform default and upgrades 480P -> 720P
    const createRes = await fetch(`${baseUrl}/api/jobs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: '自动默认测试' }),
    });
    expect(createRes.status).toBe(201);
    const { job } = (await createRes.json()) as {
      job: { id: string; models: { video: string; videoResolution: string } };
    };
    expect(job.models.video).toBe('provider/video-default');
    expect(job.models.videoResolution).toBe('720P');

    // Persisted model matches PATCH /plan estimate cleanly
    const planPayload = {
      plan: {
        referenceDurationSec: 6,
        shotCount: 1,
        hasSplitScreen: false,
        anchorPrompt: '测试提示词',
        beats: [{ index: 0, startSec: 0, endSec: 6, originalText: '原句', newText: '新句', maxChars: 20 }],
        shots: [{ id: 'host-01', kind: 'host_talk', seconds: 6, aspect: '9:16', prompt: '画面描述' }],
      },
    };
    const planRes = await fetch(`${baseUrl}/api/jobs/${job.id}/plan`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(planPayload),
    });
    expect(planRes.status).toBe(200);
    const saved = (await planRes.json()) as {
      job: { estimate: { items: Array<{ model: string; estimatedCny: number | null }> } | null };
    };
    expect(saved.job.estimate?.items.some((i) => i.model === 'provider/video-default' && i.estimatedCny === 1.2)).toBe(
      true,
    );

    // If a job's video model is explicitly cleared while defaults.video is empty,
    // recomputeJobEstimate must NOT price an unpersisted model (matches productionQuoteKey / /produce).
    await fetch(`${baseUrl}/api/jobs/${job.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ models: { video: '' } }),
    });
    const clearedPlanRes = await fetch(`${baseUrl}/api/jobs/${job.id}/plan`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(planPayload),
    });
    expect(clearedPlanRes.status).toBe(200);
    const cleared = (await clearedPlanRes.json()) as {
      job: { estimate: { items: Array<{ model: string }> } | null };
    };
    expect(cleared.job.estimate?.items.some((i) => i.model === 'provider/video-default')).toBe(false);
  });

  it('auto-binds platform-default video model in runAnalyzeStage when job and config default video models are empty', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wb-analyze-default-'));
    const homeDir = join(root, 'home');
    const workDir = join(root, 'job-1');
    const cliPath = join(root, 'cli.js');
    const genPath = join(root, 'gen.mjs');
    const ttsPath = join(root, 'tts.mjs');
    mkdirSync(join(workDir, 'inputs'), { recursive: true });
    mkdirSync(join(workDir, 'project/assets'), { recursive: true });
    mkdirSync(join(workDir, 'template'), { recursive: true });
    writeFileSync(cliPath, '');
    writeFileSync(genPath, '');
    writeFileSync(ttsPath, '');

    const db = new WorkbenchDb(join(root, 'wb.db'));
    const configStore = new ConfigStore({
      workbenchHome: homeDir,
      env: {
        MAAS_BASE_URL: 'https://maas.example.test',
        MAAS_API_KEY: 'sk-test-analyze-key',
        POPOST_CLI_PATH: cliPath,
        POPOST_GEN_CMD: genPath,
        POPOST_TTS_CMD: ttsPath,
        POPOST_FFMPEG_BIN: 'ffmpeg',
      },
    });
    const hub = new JobEventHub();
    cleanups.push(() => {
      hub.close();
      db.close();
      rmSync(root, { recursive: true, force: true });
    });

    const job = db.createJob({
      id: 'job-analyze-def',
      title: '空模型拆解测试',
      workDir,
      topic: '户外露营灯评测',
      autoRun: false,
      refAudioText: '',
      voiceMode: 'native_host',
      trimStartSec: 0,
      trimEndSec: 6,
      anchorStrategy: 'faithful_bg',
      models: { llm: '', image: '', video: '', videoResolution: '480P', tts: '' },
    });
    writeFileSync(join(workDir, 'inputs/ref.mp4'), 'fake-ref');
    db.upsertAsset({
      id: 'ref',
      jobId: job.id,
      role: 'ref_video',
      filename: 'ref.mp4',
      relPath: 'inputs/ref.mp4',
      mime: 'video/mp4',
      sizeBytes: 8,
    });

    const template = { canvas: { width: 576, height: 1024, fps: 30 }, frames: 180, shots: [{ frames: 180 }] };
    const runner: ChildRunner = async (cmd, args) => {
      if (cmd === 'ffmpeg' && args.includes('-ss')) {
        writeFileSync(args.at(-1)!, 'trim');
      }
      if (args[2] === 'template' && args[3] === 'save') {
        writeFileSync(join(workDir, 'template/template.json'), JSON.stringify(template));
      }
      return { code: 0, stdout: '{}', stderr: '' };
    };
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('/v1/models')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 'provider/video-default',
                output_modality: 'video',
                is_default: true,
                supported_resolutions: ['720p', '1080p'],
                pricing_tiers: { '720p': { cny_per_sec: 0.1 } },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/v1/models/')) {
        return new Response(
          JSON.stringify({
            data: {
              id: 'provider/video-default',
              pricing_tiers: { '720p': { cny_per_sec: 0.1 } },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({}), { status: 404 });
    };

    const pipeline = new ReplicationPipeline({ db, configStore, hub, fetchImpl, runner });
    await pipeline.runAnalyzeStage(job.id, new AbortController().signal);

    const updated = db.getJob(job.id);
    expect(updated?.status).toBe('awaiting_confirm');
    expect(updated?.models.video).toBe('provider/video-default');
    expect(updated?.models.videoResolution).toBe('720P');
    expect(updated?.estimate?.items.some((i) => i.model === 'provider/video-default' && i.estimatedCny === 0.6)).toBe(true);
  });
});
