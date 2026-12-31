import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearDetectToolsCache, ConfigStore } from '../config.ts';
import { WorkbenchDb } from '../db.ts';
import { JobEventHub } from '../event-hub.ts';
import { ReplicationPipeline } from '../pipeline.ts';
import { JobQueue } from '../queue.ts';
import * as maasClient from '../maas-client.ts';
import { checkLoopbackCsrf, createRequestHandler } from '../router.ts';
import { StudioProcessPool } from '../studio-pool.ts';
import { productionQuoteKey, type JobRecord } from '../../shared/types.ts';

interface TestHarness {
  dir: string;
  server: Server;
  baseUrl: string;
  port: number;
  db: WorkbenchDb;
  configStore: ConfigStore;
  hub: JobEventHub;
  queue: JobQueue;
  studioPool: StudioProcessPool;
}

const harnesses: TestHarness[] = [];

function produceConfirmInit(h: TestHarness, jobId: string): RequestInit {
  const job = h.db.getJob(jobId) as JobRecord;
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      confirmClips: true,
      planVersion: job.plan?.planVersion,
      confirmedPlan: job.plan,
      confirmedQuote: productionQuoteKey(job, h.configStore.getResolved()),
    }),
  };
}

async function startHarness(opts: {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  maxUploadBytes?: number;
  staticDir?: string;
  hub?: JobEventHub;
  withReadyTools?: boolean;
  withDecoder?: boolean;
  pipelineOverrides?: Partial<Pick<ReplicationPipeline, 'runVoiceClonePreview' | 'generateAnchorImage' | 'setJobEnricher'>>;
} = {}): Promise<TestHarness> {
  const dir = mkdtempSync(join(tmpdir(), 'wb-router-'));
  let repoRoot: string | undefined;
  let extraToolEnv: NodeJS.ProcessEnv | undefined;
  if (opts.withReadyTools || opts.withDecoder) {
    repoRoot = join(dir, 'fake-repo');
    mkdirSync(join(repoRoot, 'skills/popost/dist'), { recursive: true });
    if (opts.withReadyTools) writeFileSync(join(repoRoot, 'skills/popost/dist/cli.js'),
      'if (process.argv.slice(2).join(" ") === "video doctor") console.log(JSON.stringify({ok:true,browser:true,ffmpeg:"test"}))');
    const fakeFfmpeg = join(dir, process.platform === 'win32' ? 'fake-ffmpeg.cmd' : 'fake-ffmpeg.sh');
    writeFileSync(
      fakeFfmpeg,
      process.platform === 'win32' ? '@echo off\r\necho frame=24\r\necho progress=end\r\n' : '#!/bin/sh\necho frame=24\necho progress=end\n',
      'utf8',
    );
    if (process.platform !== 'win32') chmodSync(fakeFfmpeg, 0o755);
    extraToolEnv = { POPOST_FFMPEG: fakeFfmpeg };
  }
  const configStore = new ConfigStore({
    workbenchHome: dir,
    ...(repoRoot ? { repoRoot } : {}),
    env: { HOME: dir, POPOST_FFMPEG: 'nonexistent-ffmpeg-test', ...extraToolEnv, ...opts.env },
  });
  const db = new WorkbenchDb(':memory:');
  const hub = opts.hub ?? new JobEventHub();
  const queue = new JobQueue(2);
  const studioPool = new StudioProcessPool(60_000, 5_000);
  const pipeline = new ReplicationPipeline({
    db,
    configStore,
    hub,
    fetchImpl: opts.fetchImpl,
  });
  if (opts.pipelineOverrides?.runVoiceClonePreview) {
    pipeline.runVoiceClonePreview = opts.pipelineOverrides.runVoiceClonePreview;
  }
  if (opts.pipelineOverrides?.generateAnchorImage) {
    pipeline.generateAnchorImage = opts.pipelineOverrides.generateAnchorImage;
  }
  if (opts.pipelineOverrides?.setJobEnricher) {
    pipeline.setJobEnricher = opts.pipelineOverrides.setJobEnricher;
  }

  const server = createServer(
    createRequestHandler({
      db,
      configStore,
      hub,
      queue,
      pipeline,
      studioPool,
      staticDir: opts.staticDir,
      fetchImpl: opts.fetchImpl,
      maxUploadBytes: opts.maxUploadBytes,
    }),
  );

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  const harness: TestHarness = {
    dir,
    server,
    baseUrl: `http://127.0.0.1:${port}`,
    port,
    db,
    configStore,
    hub,
    queue,
    studioPool,
  };
  harnesses.push(harness);
  return harness;
}

afterEach(async () => {
  clearDetectToolsCache();
  while (harnesses.length) {
    const h = harnesses.pop()!;
    h.queue.cancelAll();
    await h.studioPool.closeAllAndWait(2000);
    h.hub.close();
    h.server.closeAllConnections?.();
    await new Promise<void>((resolve) => h.server.close(() => resolve()));
    h.db.close();
    rmSync(h.dir, { recursive: true, force: true });
  }
});

function rawHttp(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: Buffer | string,
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

describe('Workbench HTTP Router security & API invariants', () => {
  it('enforces loopback Host header check on ALL methods (including GET/HEAD) to block DNS rebinding', async () => {
    expect(checkLoopbackCsrf('GET', { host: 'evil.example:4320' }).ok).toBe(false);
    expect(checkLoopbackCsrf('HEAD', { host: '127.0.0.1.evil.example:4320' }).ok).toBe(false);
    expect(checkLoopbackCsrf('GET', { host: '127.0.0.1:4320' }).ok).toBe(true);
    expect(checkLoopbackCsrf('GET', { host: 'localhost:5178' }).ok).toBe(true);
    expect(checkLoopbackCsrf('GET', { host: '[::1]:4320' }).ok).toBe(true);
    expect(checkLoopbackCsrf('GET', { host: '::1' }).ok).toBe(true);
    expect(checkLoopbackCsrf('POST', { host: '127.0.0.1:4320', referer: 'https://evil.example/page' }).ok).toBe(false);

    const h = await startHarness();
    const blocked = await rawHttp(h.port, 'GET', '/api/health', { host: 'rebind.attacker.example:4320' });
    expect(blocked.status).toBe(403);
    expect(blocked.body).toContain('Non-loopback Host');

    const allowed = await rawHttp(h.port, 'GET', '/api/health', { host: `localhost:${h.port}` });
    expect(allowed.status).toBe(200);
  });

  it('enforces upload extension allowlist, atomic writes, old-ext cleanup, artifact invalidation, and safe /files/* headers', async () => {
    const h = await startHarness({ maxUploadBytes: 64, withDecoder: true });
    const createdRes = await fetch(`${h.baseUrl}/api/jobs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Upload Sec Test' }),
    });
    expect(createdRes.status).toBe(201);
    const { job } = (await createdRes.json()) as { job: { id: string; workDir: string } };

    // Reject .svg and .html immediately for person_image
    const svgRes = await fetch(`${h.baseUrl}/api/jobs/${job.id}/upload?role=person_image&filename=xss.svg`, {
      method: 'POST',
      body: '<svg onload="alert(1)"/>',
    });
    expect(svgRes.status).toBe(400);
    expect(existsSync(join(job.workDir, 'inputs/person_image.svg'))).toBe(false);

    const htmlRes = await fetch(`${h.baseUrl}/api/jobs/${job.id}/upload?role=person_image&filename=evil.html`, {
      method: 'POST',
      body: '<html><script>alert(1)</script></html>',
    });
    expect(htmlRes.status).toBe(400);

    // Upload valid .jpg first
    const jpgRes = await fetch(`${h.baseUrl}/api/jobs/${job.id}/upload?role=person_image&filename=face.jpg`, {
      method: 'POST',
      body: Buffer.from('JPG_BYTES_V1'),
    });
    expect(jpgRes.status).toBe(200);
    expect(existsSync(join(job.workDir, 'inputs/person_image.jpg'))).toBe(true);

    // Seed derived anchor artifacts to verify invalidation on replacement
    mkdirSync(join(job.workDir, 'project/assets'), { recursive: true });
    writeFileSync(join(job.workDir, 'inputs/host-anchor.png'), 'OLD_ANCHOR_1');
    writeFileSync(join(job.workDir, 'project/assets/host-anchor.png'), 'OLD_ANCHOR_2');
    h.db.upsertAsset({
      id: 'anchor-1',
      jobId: job.id,
      role: 'anchor_image',
      filename: 'host-anchor.png',
      relPath: 'project/assets/host-anchor.png',
      mime: 'image/png',
      sizeBytes: 12,
    });
    h.db.updateJob(job.id, { result: { anchorImageUrl: '/old-anchor', refClipMp4Url: '/keep-ref' } });

    // Replace with .png -> old .jpg deleted + anchor invalidated + refClipMp4Url preserved
    const pngRes = await fetch(`${h.baseUrl}/api/jobs/${job.id}/upload?role=person_image&filename=face.png`, {
      method: 'POST',
      body: Buffer.from('PNG_BYTES_V2'),
    });
    expect(pngRes.status).toBe(200);
    const pngJson = (await pngRes.json()) as { job: { result: { anchorImageUrl?: string; refClipMp4Url?: string } | null } };
    expect(existsSync(join(job.workDir, 'inputs/person_image.png'))).toBe(true);
    expect(existsSync(join(job.workDir, 'inputs/person_image.jpg'))).toBe(false);
    expect(existsSync(join(job.workDir, 'inputs/host-anchor.png'))).toBe(false);
    expect(existsSync(join(job.workDir, 'project/assets/host-anchor.png'))).toBe(false);
    expect(h.db.getAssetByRole(job.id, 'anchor_image')).toBeNull();
    expect(pngJson.job.result?.anchorImageUrl).toBeUndefined();
    expect(pngJson.job.result?.refClipMp4Url).toBe('/keep-ref');

    // Oversized replacement (413) MUST NOT destroy existing valid person_image.png
    const tooBig = await fetch(`${h.baseUrl}/api/jobs/${job.id}/upload?role=person_image&filename=big.png`, {
      method: 'POST',
      body: Buffer.alloc(128, 0x41),
    });
    expect(tooBig.status).toBe(413);
    expect(readFileSync(join(job.workDir, 'inputs/person_image.png'), 'utf8')).toBe('PNG_BYTES_V2');

    // /files/* headers: nosniff + CSP sandbox, and unsafe extensions downgraded to octet-stream + attachment
    const fileRes = await fetch(`${h.baseUrl}/api/jobs/${job.id}/files/inputs/person_image.png`);
    expect(fileRes.status).toBe(200);
    expect(fileRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(fileRes.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
    expect(fileRes.headers.get('content-type')).toBe('image/png');

    // Even if an .svg or .html somehow exists on disk inside workDir, /files/* must NEVER serve active content
    writeFileSync(join(job.workDir, 'inputs/sneaky.svg'), '<svg/>');
    const sneakyRes = await fetch(`${h.baseUrl}/api/jobs/${job.id}/files/inputs/sneaky.svg`);
    expect(sneakyRes.status).toBe(200);
    expect(sneakyRes.headers.get('content-type')).toBe('application/octet-stream');
    expect(sneakyRes.headers.get('content-disposition')).toContain('attachment');
    expect(sneakyRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(sneakyRes.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");

    writeFileSync(join(job.workDir, 'inputs/sneaky.html'), '<html></html>');
    const sneakyHtmlRes = await fetch(`${h.baseUrl}/api/jobs/${job.id}/files/inputs/sneaky.html`);
    expect(sneakyHtmlRes.status).toBe(200);
    expect(sneakyHtmlRes.headers.get('content-type')).toBe('application/octet-stream');
    expect(sneakyHtmlRes.headers.get('content-disposition')).toContain('attachment');

    // Extensionless filename uses safe default extension (.wav for ref_audio) and invalidates cloned preview
    writeFileSync(join(job.workDir, 'inputs/cloned-preview.wav'), 'OLD_WAV');
    h.db.upsertAsset({
      id: 'preview-1',
      jobId: job.id,
      role: 'cloned_preview',
      filename: 'cloned-preview.wav',
      relPath: 'inputs/cloned-preview.wav',
      mime: 'audio/wav',
      sizeBytes: 7,
    });
    h.db.updateJob(job.id, { result: { clonedWavUrl: '/old-wav', refClipMp4Url: '/keep-ref' } });
    const audioNoExtRes = await fetch(`${h.baseUrl}/api/jobs/${job.id}/upload?role=ref_audio&filename=voice_clip`, {
      method: 'POST',
      body: Buffer.from('WAV_BYTES'),
    });
    expect(audioNoExtRes.status).toBe(200);
    expect(existsSync(join(job.workDir, 'inputs/ref_audio.wav'))).toBe(true);
    expect(existsSync(join(job.workDir, 'inputs/cloned-preview.wav'))).toBe(false);
    expect(h.db.getAssetByRole(job.id, 'cloned_preview')).toBeNull();
    expect(h.db.getJob(job.id)?.result?.clonedWavUrl).toBeUndefined();

    // Replacing ref_video resets plan/estimate/result/status/stage and deletes derived directories & assets
    mkdirSync(join(job.workDir, 'ref'), { recursive: true });
    mkdirSync(join(job.workDir, 'template'), { recursive: true });
    mkdirSync(join(job.workDir, 'generated'), { recursive: true });
    writeFileSync(join(job.workDir, 'inputs/ref-clip.mp4'), 'CLIP');
    writeFileSync(join(job.workDir, 'inputs/ref-clip.key'), 'KEY');
    writeFileSync(join(job.workDir, 'ref/timeline.md'), 'TL');
    h.db.upsertAsset({
      id: 'clip-1',
      jobId: job.id,
      role: 'generated_clip',
      filename: 'ref-clip.mp4',
      relPath: 'inputs/ref-clip.mp4',
      mime: 'video/mp4',
      sizeBytes: 4,
    });
    h.db.updateJob(job.id, { status: 'awaiting_confirm', stage: 'anchor', errorMessage: 'old err' });
    const refVidRes = await fetch(`${h.baseUrl}/api/jobs/${job.id}/upload?role=ref_video&filename=new_ref.mp4`, {
      method: 'POST',
      body: Buffer.from('NEW_MP4'),
    });
    expect(refVidRes.status).toBe(200);
    expect(existsSync(join(job.workDir, 'inputs/ref-clip.mp4'))).toBe(false);
    expect(existsSync(join(job.workDir, 'ref'))).toBe(false);
    expect(existsSync(join(job.workDir, 'template'))).toBe(false);
    expect(existsSync(join(job.workDir, 'generated'))).toBe(false);
    expect(h.db.getAssetByRole(job.id, 'generated_clip')).toBeNull();
    const afterRefVid = h.db.getJob(job.id);
    expect(afterRefVid?.status).toBe('draft');
    expect(afterRefVid?.stage).toBe('upload');
    expect(afterRefVid?.plan).toBeNull();
    expect(afterRefVid?.estimate).toBeNull();
    expect(afterRefVid?.result).toBeNull();
    expect(afterRefVid?.errorMessage).toBeNull();

    // Path traversal / absolute path rejected with 403
    const absRes = await fetch(`${h.baseUrl}/api/jobs/${job.id}/files/%2Fetc%2Fpasswd`);
    expect(absRes.status).toBe(403);
    const nullByteRes = await fetch(`${h.baseUrl}/api/jobs/${job.id}/files/inputs%2Fperson_image.png%00.txt`);
    expect(nullByteRes.status).toBe(403);
  });

  it('handles PUT /api/config safely (clearApiKey, cross-origin clear, 400 validation without bricking)', async () => {
    const h = await startHarness({
      env: { MAAS_BASE_URL: 'https://maas-a.example', MAAS_API_KEY: 'sk-old-secret-123456' },
    });

    // Invalid URL & invalid defaults -> 400, never 500
    const badUrl = await fetch(`${h.baseUrl}/api/config`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ baseUrl: 'not-a-valid-url' }),
    });
    expect(badUrl.status).toBe(400);

    const badDefaults = await fetch(`${h.baseUrl}/api/config`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ defaults: { llm: 123 } }),
    });
    expect(badDefaults.status).toBe(400);

    // Health and config stay 200
    expect((await fetch(`${h.baseUrl}/api/health`)).status).toBe(200);
    expect((await fetch(`${h.baseUrl}/api/config`)).status).toBe(200);

    // Changing origin without new apiKey clears key
    const switchOrigin = await fetch(`${h.baseUrl}/api/config`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ baseUrl: 'https://maas-b.example' }),
    });
    expect(switchOrigin.status).toBe(200);
    const swJson = (await switchOrigin.json()) as { hasApiKey: boolean; maskedApiKey: string; apiKeyCleared?: boolean };
    expect(swJson.hasApiKey).toBe(false);
    expect(swJson.maskedApiKey).toBe('');
    expect(swJson.apiKeyCleared).toBe(true);

    // Set key then clearApiKey: true
    await fetch(`${h.baseUrl}/api/config`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ apiKey: 'sk-new-secret-abcdef' }),
    });
    const clearRes = await fetch(`${h.baseUrl}/api/config`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ clearApiKey: true }),
    });
    expect(clearRes.status).toBe(200);
    const clJson = (await clearRes.json()) as { hasApiKey: boolean; maskedApiKey: string; apiKeyCleared?: boolean };
    expect(clJson.hasApiKey).toBe(false);
    expect(clJson.maskedApiKey).toBe('');
    expect(clJson.apiKeyCleared).toBe(true);
  });

  it('enforces isBusy 409 lock, trim/plan/JSON validation (400), and recomputes estimate on PATCH', async () => {
    const mockFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({ data: { currency: 'CNY', pricing_unit: 'video_second', unit_price: '0.5', output_price_per_m: '10' } }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        },
      );

    const h = await startHarness({
      env: { MAAS_BASE_URL: 'https://maas.example', MAAS_API_KEY: 'sk-test-key-123456', MAAS_VIDEO_MODEL: 'demo-video' },
      fetchImpl: mockFetch,
    });

    // Reject non-object JSON body
    const arrBody = await fetch(`${h.baseUrl}/api/jobs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify([1, 2, 3]),
    });
    expect(arrBody.status).toBe(400);

    // Reject inverted trim on POST /api/jobs
    const invCreate = await fetch(`${h.baseUrl}/api/jobs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ trimStartSec: 8, trimEndSec: 5 }),
    });
    expect(invCreate.status).toBe(400);

    const { job } = (await (
      await fetch(`${h.baseUrl}/api/jobs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Val & Estimate' }),
      })
    ).json()) as { job: { id: string } };

    // Reject inverted trim on PATCH /api/jobs/:id
    const invPatch = await fetch(`${h.baseUrl}/api/jobs/${job.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ trimStartSec: 9, trimEndSec: 9 }),
    });
    expect(invPatch.status).toBe(400);

    // Reject malformed plan on PATCH /plan
    const badPlan = await fetch(`${h.baseUrl}/api/jobs/${job.id}/plan`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ plan: { anchorPrompt: 'ok', beats: 'not-array', shots: [] } }),
    });
    expect(badPlan.status).toBe(400);

    // Valid PATCH /plan recomputes estimate
    const validPlan = {
      referenceDurationSec: 8,
      shotCount: 1,
      hasSplitScreen: false,
      anchorPrompt: 'warm room',
      beats: [{ index: 0, startSec: 0, endSec: 4, originalText: '原文', newText: '新文案' }],
      shots: [{ id: 'host-talk', kind: 'host_talk', seconds: 8, aspect: '9:16', prompt: 'host' }],
    };
    const planRes = await fetch(`${h.baseUrl}/api/jobs/${job.id}/plan`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ plan: validPlan }),
    });
    expect(planRes.status).toBe(200);
    const planJson = (await planRes.json()) as { job: { estimate: { totalCny: number | null } | null } };
    expect(planJson.job.estimate?.totalCny).toBe(4); // 8s * 0.5 CNY/s

    // PATCH changing models/voiceMode recomputes estimate
    const modeRes = await fetch(`${h.baseUrl}/api/jobs/${job.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ voiceMode: 'clone_narration', models: { videoResolution: '1080P', tts: 'demo-tts' } }),
    });
    expect(modeRes.status).toBe(200);
    const modeJson = (await modeRes.json()) as { job: { estimate: { items: unknown[] } | null } };
    expect(modeJson.job.estimate?.items).toHaveLength(2); // host_talk + clone_narration TTS

    // Busy lock returns 409 across all mutation routes
    let releaseTask!: () => void;
    h.queue.enqueue({
      jobId: job.id,
      run: () =>
        new Promise<void>((resolve) => {
          releaseTask = resolve;
        }),
    });

    expect(
      (
        await fetch(`${h.baseUrl}/api/jobs/${job.id}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ topic: 'blocked' }),
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await fetch(`${h.baseUrl}/api/jobs/${job.id}/plan`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ plan: validPlan }),
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await fetch(`${h.baseUrl}/api/jobs/${job.id}/upload?role=person_image&filename=a.png`, {
          method: 'POST',
          body: 'PNG',
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await fetch(`${h.baseUrl}/api/jobs/${job.id}/anchor/regenerate`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({}),
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await fetch(`${h.baseUrl}/api/jobs/${job.id}/voice/preview`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({}),
        })
      ).status,
    ).toBe(409);

    releaseTask();
  });

  it('sends unicast SSE snapshot only to newly connected client and does not broadcast to existing subscriber', async () => {
    const h = await startHarness();
    const { job } = (await (
      await fetch(`${h.baseUrl}/api/jobs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'SSE Unicast' }),
      })
    ).json()) as { job: { id: string } };

    const openSse = () =>
      new Promise<{ chunks: string[]; close: () => void }>((resolve, reject) => {
        const chunks: string[] = [];
        const req = httpRequest({ host: '127.0.0.1', port: h.port, path: `/api/jobs/${job.id}/events` }, (res) => {
          res.setEncoding('utf8');
          res.on('data', (chunk: string) => {
            chunks.push(chunk);
            if (chunks.join('').includes('event: snapshot')) {
              resolve({ chunks, close: () => req.destroy() });
            }
          });
        });
        req.on('error', reject);
        req.end();
      });

    const sub1 = await openSse();
    const countSnapshots = (chunks: string[]) => (chunks.join('').match(/event: snapshot/g) ?? []).length;
    expect(countSnapshots(sub1.chunks)).toBe(1);

    const sub2 = await openSse();
    await new Promise((r) => setTimeout(r, 40));

    expect(countSnapshots(sub2.chunks)).toBe(1);
    expect(countSnapshots(sub1.chunks)).toBe(1); // MUST remain 1 (no broadcast!)

    sub1.close();
    sub2.close();
  });

  it('rejects clone_narration on POST /analyze and POST /produce when ref_audio is missing (400)', async () => {
    const h = await startHarness({
      withDecoder: true,
      env: {
        MAAS_BASE_URL: 'https://maas.example',
        MAAS_API_KEY: 'sk-test-key-123456',
        MAAS_VIDEO_MODEL: 'demo-video',
        MAAS_TTS_MODEL: 'demo-tts',
      },
    });
    const { job } = (await (
      await fetch(`${h.baseUrl}/api/jobs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Clone Guard', voiceMode: 'clone_narration' }),
      })
    ).json()) as { job: { id: string } };

    // Upload ref_video only (no ref_audio)
    await fetch(`${h.baseUrl}/api/jobs/${job.id}/upload?role=ref_video&filename=ref.mp4`, {
      method: 'POST',
      body: Buffer.from('FAKE_MP4'),
    });

    const analyzeRes = await fetch(`${h.baseUrl}/api/jobs/${job.id}/analyze`, { method: 'POST' });
    expect(analyzeRes.status).toBe(400);
    expect((await analyzeRes.json()) as { error: string }).toEqual({ error: '克隆旁白模式请先上传参考声音文件' });

    // Even if a plan exists, POST /produce must still require ref_audio
    h.db.updateJob(job.id, {
      plan: {
        referenceDurationSec: 5,
        shotCount: 1,
        hasSplitScreen: false,
        anchorPrompt: 'p',
        beats: [{ index: 0, startSec: 0, endSec: 5, originalText: 'a', newText: 'b' }],
        shots: [{ id: 'host-talk', kind: 'host_talk', seconds: 5, aspect: '9:16', prompt: 'p' }],
      },
    });
    const produceRes = await fetch(`${h.baseUrl}/api/jobs/${job.id}/produce`, { method: 'POST' });
    expect(produceRes.status).toBe(400);
    expect((await produceRes.json()) as { error: string }).toEqual({ error: '克隆旁白模式请先上传参考声音文件' });
  });

  it('DELETE /api/jobs/:id awaits queue cancellation and Studio close before removing workDir', async () => {
    const h = await startHarness();
    const { job } = (await (
      await fetch(`${h.baseUrl}/api/jobs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Delete Race' }),
      })
    ).json()) as { job: { id: string; workDir: string } };

    let runnerExitedWhileDirStillExisted = false;
    h.queue.enqueue({
      jobId: job.id,
      run: (signal) =>
        new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => {
            setTimeout(() => {
              // Because DELETE must await cancelAndWait BEFORE rmSync(workDir),
              // the directory MUST still exist while the runner is winding down!
              runnerExitedWhileDirStillExisted = existsSync(job.workDir);
              resolve();
            }, 60);
          });
        }),
    });

    const delRes = await fetch(`${h.baseUrl}/api/jobs/${job.id}`, { method: 'DELETE' });
    expect(delRes.status).toBe(200);
    expect(runnerExitedWhileDirStillExisted).toBe(true);
    expect(existsSync(job.workDir)).toBe(false);
    expect(h.db.getJob(job.id)).toBeNull();
  });

  it('sets stage on /analyze and /produce enqueue, cleans project/ cloned_preview on ref_video replace, and handles concurrent delete during upload stream with 404', async () => {
    const h = await startHarness({
      withReadyTools: true,
      env: {
        MAAS_BASE_URL: 'https://maas.example',
        MAAS_API_KEY: 'sk-test-key',
        MAAS_VIDEO_MODEL: 'demo-video',
      },
    });
    const { job } = (await (
      await fetch(`${h.baseUrl}/api/jobs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Stage & Invalidate' }),
      })
    ).json()) as { job: { id: string; workDir: string } };

    // Upload ref_video and simulate a completed clone_narration project/assets/voice.m4a asset
    await fetch(`${h.baseUrl}/api/jobs/${job.id}/upload?role=ref_video&filename=ref.mp4`, {
      method: 'POST',
      body: Buffer.from('FAKE_MP4'),
    });
    mkdirSync(join(job.workDir, 'project/assets'), { recursive: true });
    writeFileSync(join(job.workDir, 'project/assets/voice.m4a'), 'M4A');
    h.db.upsertAsset({
      id: 'cloned-m4a',
      jobId: job.id,
      role: 'cloned_preview',
      filename: 'voice.m4a',
      relPath: 'project/assets/voice.m4a',
      mime: 'audio/mp4',
      sizeBytes: 3,
    });
    h.db.updateJob(job.id, {
      status: 'completed',
      stage: 'done',
      plan: {
        referenceDurationSec: 5,
        shotCount: 1,
        hasSplitScreen: false,
        anchorPrompt: 'p',
        beats: [{ index: 0, startSec: 0, endSec: 5, originalText: 'a', newText: 'b' }],
        shots: [{ id: 'host-talk', kind: 'host_talk', seconds: 5, aspect: '9:16', prompt: 'p' }],
      },
    });

    // POST /produce on a completed job (stage='done') immediately moves stage to 'video_gen'
    expect((await fetch(`${h.baseUrl}/api/jobs/${job.id}/produce`, { method: 'POST' })).status).toBe(409);
    const cli = h.configStore.getResolved().tools.cliPath;
    const ready = readFileSync(cli);
    writeFileSync(cli, 'console.log(JSON.stringify({ok:false,browser:false,ffmpeg:"test"}))');
    const blocked = await fetch(`${h.baseUrl}/api/jobs/${job.id}/produce`, produceConfirmInit(h, job.id));
    expect(blocked.status).toBe(400);
    expect(await blocked.text()).toContain('Chrom');
    expect(h.db.getJob(job.id)?.status).toBe('completed');
    writeFileSync(cli, ready);
    const prodRes = await fetch(`${h.baseUrl}/api/jobs/${job.id}/produce`, produceConfirmInit(h, job.id));
    expect(prodRes.status).toBe(202);
    const prodBody = (await prodRes.json()) as { job: { status: string; stage: string } };
    expect(prodBody.job.stage).toBe('video_gen');
    await h.queue.cancelAndWait(job.id);

    // POST /analyze immediately moves stage to 'trim'
    const anaRes = await fetch(`${h.baseUrl}/api/jobs/${job.id}/analyze`, { method: 'POST' });
    expect(anaRes.status).toBe(202);
    const anaBody = (await anaRes.json()) as { job: { status: string; stage: string } };
    expect(anaBody.job.stage).toBe('trim');
    await h.queue.cancelAndWait(job.id);

    // Replacing ref_video removes dangling cloned_preview pointing into project/
    const replaceRes = await fetch(`${h.baseUrl}/api/jobs/${job.id}/upload?role=ref_video&filename=ref2.mp4`, {
      method: 'POST',
      body: Buffer.from('FAKE_MP4_2'),
    });
    expect(replaceRes.status).toBe(200);
    expect(h.db.getAssetByRole(job.id, 'cloned_preview')).toBeNull();

    // Concurrent DELETE while an upload stream is in flight must return 404 (not ENOENT 500)
    const uploadDone = new Promise<number>((resolveStatus, rejectErr) => {
      const req = httpRequest(
        `${h.baseUrl}/api/jobs/${job.id}/upload?role=person_image&filename=face.png`,
        { method: 'POST' },
        (res) => {
          res.resume();
          res.on('end', () => resolveStatus(res.statusCode ?? 0));
        },
      );
      req.on('error', rejectErr);
      req.write(Buffer.from('PNG_PART1'));
      setTimeout(() => {
        void fetch(`${h.baseUrl}/api/jobs/${job.id}`, { method: 'DELETE' }).then(() => {
          req.end(Buffer.from('PNG_PART2'));
        });
      }, 30);
    });
    expect(await uploadDone).toBe(404);
  });

  it('enforces strict same-origin CSRF (blocks same-site & cross-port Origin/Referer, requires JSON Content-Type)', async () => {
    // Reject same-site and mismatched ports/hosts
    expect(checkLoopbackCsrf('POST', { host: '127.0.0.1:4320', 'sec-fetch-site': 'same-site' }).ok).toBe(false);
    expect(checkLoopbackCsrf('POST', { host: '127.0.0.1:4320', origin: 'http://127.0.0.1:5178' }).ok).toBe(false);
    expect(checkLoopbackCsrf('POST', { host: '127.0.0.1:4320', referer: 'http://localhost:4320/app' }).ok).toBe(false);
    // Allow Vite dev proxy (changeOrigin: false preserves Host: 127.0.0.1:5178)
    expect(
      checkLoopbackCsrf('POST', {
        host: '127.0.0.1:5178',
        'sec-fetch-site': 'same-origin',
        origin: 'http://127.0.0.1:5178',
      }).ok,
    ).toBe(true);
    expect(checkLoopbackCsrf('POST', { host: '[::1]:4320', origin: 'http://[::1]:4320' }).ok).toBe(true);

    const h = await startHarness();
    const nonJson = await rawHttp(
      h.port,
      'POST',
      '/api/jobs',
      { host: `127.0.0.1:${h.port}`, 'content-type': 'text/plain', 'content-length': '2' },
      '{}',
    );
    expect(nonJson.status).toBe(415);

    const crossPort = await rawHttp(
      h.port,
      'POST',
      '/api/jobs',
      {
        host: `127.0.0.1:${h.port}`,
        origin: 'http://127.0.0.1:9999',
        'content-type': 'application/json',
      },
      JSON.stringify({ title: 'csrf' }),
    );
    expect(crossPort.status).toBe(403);

    // Bodyless POST still works without Content-Type
    const created = await fetch(`${h.baseUrl}/api/jobs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'ok' }),
    });
    const { job } = (await created.json()) as { job: { id: string } };
    const cancelNoBody = await rawHttp(h.port, 'POST', `/api/jobs/${job.id}/cancel`, { host: `127.0.0.1:${h.port}` });
    expect(cancelNoBody.status).toBe(200);
  });

  it('blocks escaping symlinks, dot-dirs under /files/*, unknown /api/* SPA fallback, and malformed URLs; handles HEAD', async () => {
    const staticDir = mkdtempSync(join(tmpdir(), 'wb-static-'));
    const outsideDir = mkdtempSync(join(tmpdir(), 'wb-outside-'));
    try {
      writeFileSync(join(staticDir, 'index.html'), '<html>SPA</html>', 'utf8');
      writeFileSync(join(outsideDir, 'secret.txt'), 'TOP_SECRET', 'utf8');
      symlinkSync(join(outsideDir, 'secret.txt'), join(staticDir, 'escape.txt'));

      const h = await startHarness({ staticDir });
      const { job } = (await (
        await fetch(`${h.baseUrl}/api/jobs`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'Path Sec' }),
        })
      ).json()) as { job: { id: string; workDir: string } };

      // Symlink escaping workDir
      mkdirSync(join(job.workDir, 'inputs'), { recursive: true });
      symlinkSync(join(outsideDir, 'secret.txt'), join(job.workDir, 'inputs/link.txt'));
      expect((await fetch(`${h.baseUrl}/api/jobs/${job.id}/files/inputs/link.txt`)).status).toBe(403);

      // Dangling symlink escaping workDir
      symlinkSync(join(outsideDir, 'missing.txt'), join(job.workDir, 'inputs/dangling.txt'));
      expect((await fetch(`${h.baseUrl}/api/jobs/${job.id}/files/inputs/dangling.txt`)).status).toBe(403);

      // Symlink escaping staticDir must NOT serve secret.txt (falls back to SPA index.html)
      const staticEsc = await fetch(`${h.baseUrl}/escape.txt`);
      expect(await staticEsc.text()).toBe('<html>SPA</html>');

      // Dot-prefixed directories blocked under /files/*
      mkdirSync(join(job.workDir, '.popost-home'), { recursive: true });
      writeFileSync(join(job.workDir, '.popost-home/credentials.json'), '{"key":"nope"}', 'utf8');
      expect((await fetch(`${h.baseUrl}/api/jobs/${job.id}/files/.popost-home/credentials.json`)).status).toBe(403);

      // Unknown /api/* returns JSON 404 instead of SPA index.html
      const unknownApi = await fetch(`${h.baseUrl}/api/does-not-exist`);
      expect(unknownApi.status).toBe(404);
      expect(unknownApi.headers.get('content-type')).toContain('application/json');

      // Malformed req.url returns 400 (not unhandled rejection)
      const badUrl = await rawHttp(h.port, 'GET', 'http://[::1:bad', { host: `127.0.0.1:${h.port}` });
      expect(badUrl.status).toBe(400);

      // HEAD returns headers without body
      writeFileSync(join(job.workDir, 'inputs/hello.txt'), 'HELLO', 'utf8');
      const headRes = await rawHttp(h.port, 'HEAD', `/api/jobs/${job.id}/files/inputs/hello.txt`, {
        host: `127.0.0.1:${h.port}`,
      });
      expect(headRes.status).toBe(200);
      expect(headRes.headers['content-length']).toBe('5');
      expect(headRes.body).toBe('');
    } finally {
      rmSync(staticDir, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('serializes activeOps (409 busy), aborts via POST /cancel, validates preview/anchor bodies, and enforces DELETE tombstone', async () => {
    let previewStarted!: () => void;
    const previewReady = new Promise<void>((r) => {
      previewStarted = r;
    });
    let sawAbort = false;
    const h = await startHarness({
      pipelineOverrides: {
        runVoiceClonePreview: ({ signal }: { signal?: AbortSignal }) =>
          new Promise((resolve, reject) => {
            previewStarted();
            const onAbort = () => {
              sawAbort = true;
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            };
            signal?.addEventListener('abort', onAbort, { once: true });
            setTimeout(() => resolve({ url: '/x', relPath: 'inputs/cloned-preview.wav', sizeBytes: 1 }), 2000);
          }),
      },
    });

    const { job } = (await (
      await fetch(`${h.baseUrl}/api/jobs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'OpGuard Test' }),
      })
    ).json()) as { job: { id: string; workDir: string } };

    // Upload ref_audio so voice/preview proceeds into pipeline
    await fetch(`${h.baseUrl}/api/jobs/${job.id}/upload?role=ref_audio&filename=ref.wav`, {
      method: 'POST',
      body: Buffer.from('WAV'),
    });

    // Body validation on voice/preview & anchor/regenerate
    expect(
      (
        await fetch(`${h.baseUrl}/api/jobs/${job.id}/voice/preview`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ previewText: 12345 }),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await fetch(`${h.baseUrl}/api/jobs/${job.id}/anchor/regenerate`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ strategy: 'evil_strategy' }),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await fetch(`${h.baseUrl}/api/jobs/${job.id}/anchor/regenerate`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ prompt: 'a'.repeat(2001) }),
        })
      ).status,
    ).toBe(400);

    // Start slow voice/preview; concurrent mutations get 409; cancel aborts signal
    const previewReq = fetch(`${h.baseUrl}/api/jobs/${job.id}/voice/preview`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ previewText: 'hello' }),
    });
    await previewReady;

    expect(
      (
        await fetch(`${h.baseUrl}/api/jobs/${job.id}/anchor/regenerate`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({}),
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await fetch(`${h.baseUrl}/api/jobs/${job.id}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'blocked' }),
        })
      ).status,
    ).toBe(409);

    const cancelRes = await fetch(`${h.baseUrl}/api/jobs/${job.id}/cancel`, { method: 'POST' });
    expect((await cancelRes.json()) as { cancelled: boolean }).toEqual({ ok: true, cancelled: true });
    const cancelledPreviewRes = await previewReq;
    expect(cancelledPreviewRes.status).toBe(409);
    expect(sawAbort).toBe(true);

    // DELETE tombstone rejects concurrent upload/produce/studio with 404
    let releaseQueue!: () => void;
    h.queue.enqueue({
      jobId: job.id,
      run: () =>
        new Promise<void>((resolve) => {
          releaseQueue = resolve;
        }),
    });
    const delPromise = fetch(`${h.baseUrl}/api/jobs/${job.id}`, { method: 'DELETE' });
    await new Promise((r) => setTimeout(r, 20));
    expect(
      (
        await fetch(`${h.baseUrl}/api/jobs/${job.id}/upload?role=person_image&filename=a.png`, {
          method: 'POST',
          body: Buffer.from('PNG'),
        })
      ).status,
    ).toBe(404);
    expect((await fetch(`${h.baseUrl}/api/jobs/${job.id}/produce`, { method: 'POST' })).status).toBe(404);
    expect((await fetch(`${h.baseUrl}/api/jobs/${job.id}/studio`, { method: 'POST' })).status).toBe(404);
    releaseQueue();
    expect((await delPromise).status).toBe(200);
  });

  it('closes Studio session before removing project/ on ref_video replacement and resets refVideoDurationSec', async () => {
    const h = await startHarness({ withDecoder: true });
    const { job } = (await (
      await fetch(`${h.baseUrl}/api/jobs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'RefVideo Studio Close' }),
      })
    ).json()) as { job: { id: string; workDir: string } };

    mkdirSync(join(job.workDir, 'project'), { recursive: true });
    writeFileSync(join(job.workDir, 'project/video.json'), '{}', 'utf8');
    h.db.updateJob(job.id, { refVideoDurationSec: 25.0 });

    let projectExistedDuringStudioClose = false;
    const spy = vi.spyOn(h.studioPool, 'closeJobAndWait').mockImplementation(async () => {
      projectExistedDuringStudioClose = existsSync(join(job.workDir, 'project'));
    });

    const res = await fetch(`${h.baseUrl}/api/jobs/${job.id}/upload?role=ref_video&filename=new.mp4`, {
      method: 'POST',
      body: Buffer.from('MP4'),
    });
    expect(res.status).toBe(200);
    expect(spy).toHaveBeenCalledWith(job.id);
    expect(projectExistedDuringStudioClose).toBe(true);
    expect(existsSync(join(job.workDir, 'project'))).toBe(false);
    // Probe fails in harness -> refVideoDurationSec reset to null
    expect(h.db.getJob(job.id)?.refVideoDurationSec).toBeNull();
  });

  it('validates trim bounds & plan split/canvas dims, clears plan on real trim change, and protects stale estimate / error', async () => {
    const mockFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ data: { currency: 'CNY', pricing_unit: 'video_second', unit_price: '1.0' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });

    const h = await startHarness({
      env: { MAAS_BASE_URL: 'https://maas.example', MAAS_API_KEY: 'sk-test-123456', MAAS_VIDEO_MODEL: 'demo-v' },
      fetchImpl: mockFetch,
    });
    const { job } = (await (
      await fetch(`${h.baseUrl}/api/jobs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Trim & Estimate' }),
      })
    ).json()) as { job: { id: string } };

    h.db.updateJob(job.id, { refVideoDurationSec: 12.0 });

    // Reject trimEndSec > refVideoDurationSec + 0.1
    const overTrim = await fetch(`${h.baseUrl}/api/jobs/${job.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ trimEndSec: 12.5 }),
    });
    expect(overTrim.status).toBe(400);

    // Reject invalid splitStartSec/splitEndSec and non-positive canvas dimensions in PATCH /plan
    const basePlan = {
      referenceDurationSec: 8,
      shotCount: 1,
      hasSplitScreen: false,
      anchorPrompt: 'ok',
      beats: [{ index: 0, startSec: 0, endSec: 4, originalText: 'a', newText: 'b' }],
      shots: [{ id: 's1', kind: 'host_talk', seconds: 8, aspect: '9:16', prompt: 'p' }],
    };
    expect(
      (
        await fetch(`${h.baseUrl}/api/jobs/${job.id}/plan`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ plan: { ...basePlan, splitStartSec: 5, splitEndSec: 3 } }),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await fetch(`${h.baseUrl}/api/jobs/${job.id}/plan`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ plan: { ...basePlan, canvasWidth: 0 } }),
        })
      ).status,
    ).toBe(400);

    // Valid plan sets estimate
    const okPlan = await fetch(`${h.baseUrl}/api/jobs/${job.id}/plan`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ plan: { ...basePlan, canvasWidth: 720, canvasHeight: 1280, maxClipSec: 15 } }),
    });
    expect(okPlan.status).toBe(200);
    expect(((await okPlan.json()) as { job: { estimate: { totalCny: number | null } | null } }).job.estimate?.totalCny).toBe(8);

    // Transient failed estimate recompute preserves prior estimate rather than wiping it (P1-2)
    const estSpy = vi.spyOn(maasClient, 'estimateProductionCost').mockRejectedValueOnce(new Error('estimate boom'));
    const failedEst = await fetch(`${h.baseUrl}/api/jobs/${job.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ voiceMode: 'clone_narration' }),
    });
    expect(failedEst.status).toBe(200);
    expect(estSpy).toHaveBeenCalledTimes(1);
    expect(((await failedEst.json()) as { job: { estimate: { totalCny: number | null } | null } }).job.estimate?.totalCny).toBe(8);

    // Stale estimate must NOT overwrite a newer snapshot update
    let releaseEstimate!: (v: Awaited<ReturnType<typeof maasClient.estimateProductionCost>>) => void;
    let estimateStarted!: () => void;
    const estReady = new Promise<void>((r) => {
      estimateStarted = r;
    });
    estSpy.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          estimateStarted();
          releaseEstimate = resolve;
        }),
    );
    const stalePatchReq = fetch(`${h.baseUrl}/api/jobs/${job.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ voiceMode: 'native_host' }),
    });
    await estReady;
    // Simulate a concurrent snapshot update winning while estimateProductionCost is in flight
    h.db.updateJob(job.id, {
      voiceMode: 'clone_narration',
      estimate: { currency: 'CNY', items: [], totalCny: 99 },
    });
    releaseEstimate({ currency: 'CNY', items: [], totalCny: 1 });
    const staleRes = await stalePatchReq;
    expect(staleRes.status).toBe(200);
    expect(h.db.getJob(job.id)?.estimate?.totalCny).toBe(99);
    estSpy.mockRestore();

    // Recompute honors includeAnchorImage, countTtsChars (strips *markup*), and anchorStrategy changes (P1-2)
    h.db.upsertAsset({
      id: 'person-est-1',
      jobId: job.id,
      role: 'person_image',
      filename: 'person.png',
      relPath: 'inputs/person.png',
      mime: 'image/png',
      sizeBytes: 100,
    });
    const estSpy2 = vi.spyOn(maasClient, 'estimateProductionCost');
    const stratPatch = await fetch(`${h.baseUrl}/api/jobs/${job.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ anchorStrategy: 'faithful_bg' }),
    });
    expect(stratPatch.status).toBe(200);
    expect(estSpy2).toHaveBeenCalledTimes(1);
    expect(estSpy2.mock.calls[0]?.[8]).toEqual({ includeAnchorImage: true });

    estSpy2.mockClear();
    const markedPlan = {
      ...basePlan,
      canvasWidth: 720,
      canvasHeight: 1280,
      maxClipSec: 15,
      beats: [{ index: 0, startSec: 0, endSec: 4, originalText: '原句', newText: '*高亮*口播' }],
    };
    const markedRes = await fetch(`${h.baseUrl}/api/jobs/${job.id}/plan`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ plan: markedPlan }),
    });
    expect(markedRes.status).toBe(200);
    expect(estSpy2.mock.calls[0]?.[5]).toBe(4);
    expect(estSpy2.mock.calls[0]?.[8]).toEqual({ includeAnchorImage: true });
    estSpy2.mockRestore();

    // Actual trim change > 0.01s clears plan & estimate
    const trimRes = await fetch(`${h.baseUrl}/api/jobs/${job.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ trimEndSec: 6.0 }),
    });
    expect(trimRes.status).toBe(200);
    const trimmedJob = ((await trimRes.json()) as { job: { plan: unknown; estimate: unknown } }).job;
    expect(trimmedJob.plan).toBeNull();
    expect(trimmedJob.estimate).toBeNull();
  });

  it('enforces upload Content-Length preflight 413 with connection: close and formatted limit message', async () => {
    const h = await startHarness({ maxUploadBytes: 32 });
    const { job } = (await (
      await fetch(`${h.baseUrl}/api/jobs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: '413 Preflight' }),
      })
    ).json()) as { job: { id: string } };

    const res = await rawHttp(
      h.port,
      'POST',
      `/api/jobs/${job.id}/upload?role=person_image&filename=big.png`,
      { host: `127.0.0.1:${h.port}`, 'content-length': '1024' },
      Buffer.alloc(64, 0x41),
    );
    expect(res.status).toBe(413);
    expect(res.headers.connection).toBe('close');
    expect(res.body).toContain('32 bytes');
  });

  it('caps SSE connections, drops slow consumers, rejects closed hub subscribe, and emits up to 100 snapshot events', async () => {
    const h = await startHarness();
    const { job } = (await (
      await fetch(`${h.baseUrl}/api/jobs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'SSE Cap' }),
      })
    ).json()) as { job: { id: string } };

    for (let i = 0; i < 105; i++) {
      h.db.appendEvent(job.id, 'info', 'describe', `ev-${i}`);
    }

    // Verify snapshot returns 100 events
    const snapText = await new Promise<string>((resolve, reject) => {
      let settled = false;
      const req = httpRequest({ host: '127.0.0.1', port: h.port, path: `/api/jobs/${job.id}/events` }, (res) => {
        let buf = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          buf += chunk;
          const afterSnap = buf.split('event: snapshot')[1];
          if (!settled && afterSnap && afterSnap.includes('\n\n')) {
            settled = true;
            resolve(buf);
            req.destroy();
          }
        });
      });
      req.on('error', (err) => {
        if (!settled) reject(err);
      });
      req.end();
    });
    const dataLine = snapText.split('\n').find((l) => l.startsWith('data: '));
    const snapPayload = JSON.parse((dataLine ?? 'data: {}').slice(6)) as { events: Array<{ message: string }> };
    expect(snapPayload.events).toHaveLength(100);
    expect(snapPayload.events[0]?.message).toBe('ev-5');
    expect(snapPayload.events[99]?.message).toBe('ev-104');

    // Unit-check per-job cap (2), global cap (3), and slow-consumer destroy using mock ServerResponse
    const cappedHub = new JobEventHub({ maxClientsPerJob: 2, maxTotalClients: 3, maxBufferedBytes: 16 });
    const makeFakeRes = (writableLength = 0) => {
      const listeners = new Map<string, Array<() => void>>();
      return {
        headersSent: false,
        writableEnded: false,
        destroyed: false,
        writableLength,
        statusCode: 0,
        body: '',
        writeHead(status: number) {
          this.statusCode = status;
          this.headersSent = true;
          return this;
        },
        write(chunk: string) {
          this.body += chunk;
          return true;
        },
        end(chunk?: string) {
          if (chunk) this.body += chunk;
          this.writableEnded = true;
          return this;
        },
        destroy() {
          this.destroyed = true;
          listeners.get('close')?.forEach((fn) => fn());
          return this;
        },
        on(ev: string, fn: () => void) {
          listeners.set(ev, [...(listeners.get(ev) ?? []), fn]);
          return this;
        },
      };
    };

    const r1 = makeFakeRes();
    const r2 = makeFakeRes();
    const r3 = makeFakeRes();
    const r4 = makeFakeRes();
    const r5 = makeFakeRes();
    expect(cappedHub.subscribe('j-cap', r1 as never)).toBe(true);
    expect(cappedHub.subscribe('j-cap', r2 as never)).toBe(true);
    expect(cappedHub.subscribe('j-cap', r3 as never)).toBe(false);
    expect(r3.statusCode).toBe(429);

    // Global cap (3 total across jobs)
    expect(cappedHub.subscribe('j-other', r4 as never)).toBe(true);
    expect(cappedHub.subscribe('j-third', r5 as never)).toBe(false);
    expect(r5.statusCode).toBe(429);

    // Slow consumer with writableLength > maxBufferedBytes is destroyed on emit
    r1.writableLength = 100;
    cappedHub.emit('j-cap', 'log', { msg: 'overflow' });
    expect(r1.destroyed).toBe(true);

    // Closed hub rejects new subscribe with 503
    cappedHub.close();
    const rAfterClose = makeFakeRes();
    expect(cappedHub.subscribe('j-cap', rAfterClose as never)).toBe(false);
    expect(rAfterClose.statusCode).toBe(503);
  });

  it('blocks URL-encoded %2F / %5C dot-dir traversal under /api/jobs/:id/files/*', async () => {
    const h = await startHarness();
    const { job } = (await (
      await fetch(`${h.baseUrl}/api/jobs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'DotDir Bypass' }),
      })
    ).json()) as { job: { id: string; workDir: string } };

    mkdirSync(join(job.workDir, '.popost-home'), { recursive: true });
    writeFileSync(join(job.workDir, '.popost-home/credentials.json'), '{"secret":"no"}');

    const encodedSlash = await fetch(`${h.baseUrl}/api/jobs/${job.id}/files/inputs%2F..%2F.popost-home%2Fcredentials.json`);
    expect(encodedSlash.status).toBe(403);
    const encodedBackslash = await fetch(
      `${h.baseUrl}/api/jobs/${job.id}/files/inputs%5C..%5C.popost-home%5Ccredentials.json`,
    );
    expect(encodedBackslash.status).toBe(403);
    const directDot = await fetch(`${h.baseUrl}/api/jobs/${job.id}/files/.popost-home/credentials.json`);
    expect(directDot.status).toBe(403);
  });

  it('closes Studio before analyze/produce/anchor, syncs Studio exports, and computes studioModifiedAt/studioExportAvailable', async () => {
    const h = await startHarness({
      withReadyTools: true,
      env: {
        MAAS_BASE_URL: 'https://maas.example',
        MAAS_API_KEY: 'sk-test-key',
        MAAS_VIDEO_MODEL: 'demo-video',
      },
      pipelineOverrides: {
        generateAnchorImage: async (jobId) => ({
          anchorUrl: `/api/jobs/${jobId}/files/project/assets/host-anchor.png`,
          prompt: 'ok',
        }),
      },
    });
    const closeSpy = vi.spyOn(h.studioPool, 'closeJobAndWait');
    const { job } = (await (
      await fetch(`${h.baseUrl}/api/jobs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Studio Sync Test', language: 'en-US' }),
      })
    ).json()) as { job: { id: string; workDir: string; language?: string } };
    expect(job.language).toBe('en-US');

    await fetch(`${h.baseUrl}/api/jobs/${job.id}/upload?role=ref_video&filename=ref.mp4`, {
      method: 'POST',
      body: Buffer.from('REF_MP4'),
    });
    h.db.updateJob(job.id, {
      status: 'completed',
      stage: 'done',
      plan: {
        referenceDurationSec: 5,
        shotCount: 1,
        hasSplitScreen: false,
        anchorPrompt: 'p',
        beats: [{ index: 0, startSec: 0, endSec: 5, originalText: 'a', newText: 'b' }],
        shots: [{ id: 's1', kind: 'host_talk' as const, seconds: 5, aspect: '9:16', prompt: 'p' }],
      },
    });

    closeSpy.mockClear();
    expect((await fetch(`${h.baseUrl}/api/jobs/${job.id}/analyze`, { method: 'POST' })).status).toBe(202);
    expect(closeSpy).toHaveBeenCalledWith(job.id);
    await h.queue.cancelAndWait(job.id);

    closeSpy.mockClear();
    expect((await fetch(`${h.baseUrl}/api/jobs/${job.id}/produce`, produceConfirmInit(h, job.id))).status).toBe(202);
    expect(closeSpy).toHaveBeenCalledWith(job.id);
    await h.queue.cancelAndWait(job.id);

    closeSpy.mockClear();
    expect((await fetch(`${h.baseUrl}/api/jobs/${job.id}/anchor/regenerate`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    })).status).toBe(409);
    expect(closeSpy).not.toHaveBeenCalled();
    const anchorRes = await fetch(`${h.baseUrl}/api/jobs/${job.id}/anchor/regenerate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'new prompt', confirmImage: true }),
    });
    expect(anchorRes.status).toBe(200);
    expect(closeSpy).toHaveBeenCalledWith(job.id);

    // Seed final.mp4, newer video.json, and newer .studio/exports/*.mp4
    const exportsDir = join(job.workDir, 'project/.studio/exports');
    const outDir = join(job.workDir, 'project/out');
    mkdirSync(exportsDir, { recursive: true });
    mkdirSync(outDir, { recursive: true });
    const finalPath = join(outDir, 'final.mp4');
    const vjPath = join(job.workDir, 'project/video.json');
    const exportPath = join(exportsDir, '123-edit.mp4');
    writeFileSync(finalPath, 'OLD_FINAL');
    writeFileSync(vjPath, '{}');
    writeFileSync(exportPath, 'NEW_STUDIO_EXPORT');

    const oldTime = new Date(Date.now() - 20_000);
    const newTime = new Date(Date.now() - 1_000);
    utimesSync(finalPath, oldTime, oldTime);
    utimesSync(vjPath, newTime, newTime);
    utimesSync(exportPath, newTime, newTime);
    h.db.upsertAsset({
      id: 'final-old',
      jobId: job.id,
      role: 'final_mp4',
      filename: 'final.mp4',
      relPath: 'project/out/final.mp4',
      mime: 'video/mp4',
      sizeBytes: 9,
    });
    // Force created_at older than video.json/export by setting video.json/export 10s in the future
    const futureTime = new Date(Date.now() + 10_000);
    utimesSync(vjPath, futureTime, futureTime);
    utimesSync(exportPath, futureTime, futureTime);

    // Partial in-progress export (*.mp4.partial.mp4) MUST be ignored (P1-1)
    const partialPath = join(exportsDir, '999-live.mp4.partial.mp4');
    writeFileSync(partialPath, 'PARTIAL_BYTES');
    const partialTime = new Date(Date.now() + 20_000);
    utimesSync(partialPath, partialTime, partialTime);

    const getRes = (await (await fetch(`${h.baseUrl}/api/jobs/${job.id}`)).json()) as {
      job: { result?: { studioModifiedAt?: string; studioExportAvailable?: boolean } };
    };
    expect(getRes.job.result?.studioModifiedAt).toBeTruthy();
    expect(getRes.job.result?.studioExportAvailable).toBe(true);

    // Unreadable/unprobeable export MUST fail 400 and keep OLD_FINAL intact (P1-1)
    const badSyncRes = await fetch(`${h.baseUrl}/api/jobs/${job.id}/studio/sync`, { method: 'POST' });
    expect(badSyncRes.status).toBe(400);
    expect(readFileSync(finalPath, 'utf8')).toBe('OLD_FINAL');

    // Make fake ffmpeg report a valid duration on -i probes for readable exports
    const fakeFfmpeg = join(h.dir, process.platform === 'win32' ? 'fake-ffmpeg.cmd' : 'fake-ffmpeg.sh');
    writeFileSync(
      fakeFfmpeg,
      process.platform === 'win32'
        ? '@echo off\r\nif "%1"=="-i" echo Duration: 00:00:05.00 1>&2\r\nexit /b 0\r\n'
        : '#!/bin/sh\nif [ "$1" = "-i" ]; then echo "Duration: 00:00:05.00" >&2; fi\nexit 0\n',
      'utf8',
    );
    if (process.platform !== 'win32') chmodSync(fakeFfmpeg, 0o755);

    h.db.updateJob(job.id, {
      result: {
        outputMp4Url: `/api/jobs/${job.id}/files/project/out/final.mp4`,
        reviewSheetUrl: `/api/jobs/${job.id}/files/project/out/review.png`,
        speechShare: 0.72,
        limitations: ['old limitation'],
        renderedVoiceMode: 'clone_narration',
      },
    });
    const syncRes = await fetch(`${h.baseUrl}/api/jobs/${job.id}/studio/sync`, { method: 'POST' });
    expect(syncRes.status).toBe(200);
    const syncBody = (await syncRes.json()) as {
      syncedFrom: string;
      updatedAt: string;
      job: {
        result?: {
          outputMp4Url?: string;
          studioExportAvailable?: boolean;
          reviewSheetUrl?: string;
          speechShare?: number;
          limitations?: string[];
          renderedVoiceMode?: string;
          quality?: { status?: string };
        };
      };
    };
    expect(syncBody.syncedFrom).toBe('project/.studio/exports/123-edit.mp4');
    expect(syncBody.job.result?.outputMp4Url).toContain('project/out/final.mp4');
    expect(syncBody.job.result?.studioExportAvailable).toBe(false);
    expect(syncBody.job.result?.renderedVoiceMode).toBe('clone_narration');
    expect(syncBody.job.result?.reviewSheetUrl).toBeUndefined();
    expect(syncBody.job.result?.speechShare).toBeUndefined();
    expect(syncBody.job.result?.limitations ?? []).not.toContain('old limitation');
    if (syncBody.job.result?.quality?.status === 'needs_iteration') {
      expect(syncBody.job.result?.limitations).toContain('成片质检未通过，不能作为交付成片。');
    }
    expect(readFileSync(finalPath, 'utf8')).toBe('NEW_STUDIO_EXPORT');
  });

  it('hardens invalidation, validation, preflight, uploads, DELETE resolveInside, pagination, CSRF, and SPA headers', async () => {
    const staticDir = mkdtempSync(join(tmpdir(), 'wb-spa-hdr-'));
    mkdirSync(join(staticDir, 'assets'), { recursive: true });
    writeFileSync(join(staticDir, 'index.html'), '<html><body>SPA</body></html>', 'utf8');
    writeFileSync(join(staticDir, 'assets/app-abc123.js'), 'console.log(1);', 'utf8');

    try {
      // Missing Host header and https Origin on HTTP server blocked
      expect(checkLoopbackCsrf('GET', {}).ok).toBe(false);
      expect(checkLoopbackCsrf('POST', { host: '127.0.0.1:4320', origin: 'https://127.0.0.1:4320' }).ok).toBe(false);

      const h = await startHarness({
      withDecoder: true,
        staticDir,
        env: {
          MAAS_BASE_URL: 'https://maas.example',
          MAAS_API_KEY: 'sk-test-key',
          MAAS_VIDEO_MODEL: 'demo-video',
        },
      });

      // SPA clickjacking headers & immutable Vite asset cache-control
      const spaRes = await fetch(`${h.baseUrl}/`);
      expect(spaRes.headers.get('x-frame-options')).toBe('DENY');
      expect(spaRes.headers.get('content-security-policy')).toBe("frame-ancestors 'none'");
      const assetRes = await fetch(`${h.baseUrl}/assets/app-abc123.js`);
      expect(assetRes.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');

      // Oversized title/topic/refAudioText are rejected with 400 (no silent truncation)
      for (const badBody of [
        { title: 'X'.repeat(121) },
        { topic: 'T'.repeat(501) },
        { refAudioText: 'R'.repeat(1001) },
      ]) {
        const badRes = await fetch(`${h.baseUrl}/api/jobs`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(badBody),
        });
        expect(badRes.status).toBe(400);
      }

      const { job } = (await (
        await fetch(`${h.baseUrl}/api/jobs`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'X'.repeat(120), topic: 'T'.repeat(500), refAudioText: 'R'.repeat(1000) }),
        })
      ).json()) as { job: { id: string; title: string; topic: string; refAudioText: string; workDir: string } };
      expect(job.title).toHaveLength(120);
      expect(job.topic).toHaveLength(500);
      expect(job.refAudioText).toHaveLength(1000);

      for (const badPatch of [
        { title: 'X'.repeat(121) },
        { topic: 'T'.repeat(501) },
        { refAudioText: 'R'.repeat(1001) },
      ]) {
        const badPatchRes = await fetch(`${h.baseUrl}/api/jobs/${job.id}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(badPatch),
        });
        expect(badPatchRes.status).toBe(400);
      }

      // Clearing title via explicit empty string resets to default
      const clearedTitle = (await (
        await fetch(`${h.baseUrl}/api/jobs/${job.id}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: '' }),
        })
      ).json()) as { job: { title: string } };
      expect(clearedTitle.job.title).toBe('新爆款视频复刻');

      // 0-byte upload rejected with 400
      const zeroRes = await fetch(`${h.baseUrl}/api/jobs/${job.id}/upload?role=person_image&filename=empty.png`, {
        method: 'POST',
        body: Buffer.alloc(0),
      });
      expect(zeroRes.status).toBe(400);

      // Long filename extension validated BEFORE truncating stem
      const longSvg = await fetch(
        `${h.baseUrl}/api/jobs/${job.id}/upload?role=person_image&filename=${'a'.repeat(125)}.svg`,
        { method: 'POST', body: Buffer.from('DATA') },
      );
      expect(longSvg.status).toBe(400);
      const longMov = await fetch(
        `${h.baseUrl}/api/jobs/${job.id}/upload?role=ref_video&filename=${'a'.repeat(125)}.mov`,
        { method: 'POST', body: Buffer.from('MOV_DATA') },
      );
      expect(longMov.status).toBe(200);
      const longMovBody = (await longMov.json()) as { asset: { filename: string; relPath: string } };
      expect(longMovBody.asset.filename.endsWith('.mov')).toBe(true);
      expect(longMovBody.asset.filename.length).toBeLessThanOrEqual(120);
      expect(longMovBody.asset.relPath).toBe('inputs/ref_video.mov');

      // Preflight 400 when cliBuilt or ffmpeg missing
      const preflightAnalyze = await fetch(`${h.baseUrl}/api/jobs/${job.id}/analyze`, { method: 'POST' });
      expect(preflightAnalyze.status).toBe(400);

      // RFC 5987 Content-Disposition filename*
      const dlRes = await fetch(`${h.baseUrl}/api/jobs/${job.id}/files/inputs/ref_video.mov?download=1`);
      expect(dlRes.headers.get('content-disposition')).toContain("filename*=UTF-8''");

      // Null probe on ref_video replacement resets trimStartSec=0, trimEndSec=10.7
      h.db.updateJob(job.id, { trimStartSec: 2, trimEndSec: 6, refVideoDurationSec: 15 });
      const nullProbeRes = (await (
        await fetch(`${h.baseUrl}/api/jobs/${job.id}/upload?role=ref_video&filename=unknown-duration.mp4`, {
          method: 'POST',
          body: Buffer.from('DECODED_WITHOUT_DURATION'),
        })
      ).json()) as { job: { trimStartSec: number; trimEndSec: number; refVideoDurationSec: number | null } };
      expect(nullProbeRes.job.trimStartSec).toBe(0);
      expect(nullProbeRes.job.trimEndSec).toBe(10.7);
      expect(nullProbeRes.job.refVideoDurationSec).toBeNull();

      // Trim change on completed job resets status/stage/result and removes ref-clip.mp4 + project/
      mkdirSync(join(job.workDir, 'project'), { recursive: true });
      writeFileSync(join(job.workDir, 'inputs/ref-clip.mp4'), 'CLIP');
      h.db.updateJob(job.id, {
        status: 'completed',
        stage: 'done',
        result: { outputMp4Url: '/old.mp4', durationSec: 5 },
      });
      const closeSpy = vi.spyOn(h.studioPool, 'closeJobAndWait');
      const trimmed = (await (
        await fetch(`${h.baseUrl}/api/jobs/${job.id}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ trimEndSec: 8 }),
        })
      ).json()) as { job: { status: string; stage: string; result: unknown } };
      expect(closeSpy).toHaveBeenCalledWith(job.id);
      expect(trimmed.job.status).toBe('draft');
      expect(trimmed.job.stage).toBe('upload');
      expect(trimmed.job.result).toBeNull();
      expect(existsSync(join(job.workDir, 'inputs/ref-clip.mp4'))).toBe(false);
      expect(existsSync(join(job.workDir, 'project'))).toBe(false);

      // person_image replace on completed job keeps previewWavUrl, clears final deliverables, sets awaiting_confirm
      const samplePlan = {
        referenceDurationSec: 5,
        shotCount: 1,
        hasSplitScreen: false,
        anchorPrompt: 'ok',
        beats: [{ index: 0, startSec: 0, endSec: 5, originalText: 'a', newText: 'b' }],
        shots: [{ id: 's1', kind: 'host_talk' as const, seconds: 5, aspect: '9:16', prompt: 'p' }],
      };
      h.db.updateJob(job.id, {
        status: 'completed',
        stage: 'done',
        plan: samplePlan,
        result: {
          outputMp4Url: '/old.mp4',
          reviewSheetUrl: '/sheet.png',
          speechShare: 0.8,
          durationSec: 5,
          limitations: ['x'],
          previewWavUrl: '/preview.wav',
          renderedVoiceMode: 'native_host',
        },
      });
      const replacePerson = (await (
        await fetch(`${h.baseUrl}/api/jobs/${job.id}/upload?role=person_image&filename=new.png`, {
          method: 'POST',
          body: Buffer.from('PNG'),
        })
      ).json()) as {
        job: { status: string; result: Record<string, unknown> | null };
      };
      expect(replacePerson.job.status).toBe('awaiting_confirm');
      expect(replacePerson.job.result?.previewWavUrl).toBe('/preview.wav');
      expect(replacePerson.job.result?.outputMp4Url).toBeUndefined();
      expect(replacePerson.job.result?.reviewSheetUrl).toBeUndefined();
      expect(replacePerson.job.result?.renderedVoiceMode).toBeUndefined();

      // ref_audio replace on completed job clears previewWavUrl too
      h.db.updateJob(job.id, {
        status: 'completed',
        stage: 'done',
        plan: samplePlan,
        result: {
          outputMp4Url: '/old.mp4',
          previewWavUrl: '/preview.wav',
          clonedWavUrl: '/cloned.wav',
          renderedVoiceMode: 'clone_narration',
        },
      });
      const replaceAudio = (await (
        await fetch(`${h.baseUrl}/api/jobs/${job.id}/upload?role=ref_audio&filename=new.wav`, {
          method: 'POST',
          body: Buffer.from('WAV'),
        })
      ).json()) as { job: { status: string; result: Record<string, unknown> | null } };
      expect(replaceAudio.job.status).toBe('awaiting_confirm');
      expect(replaceAudio.job.result?.previewWavUrl).toBeUndefined();
      expect(replaceAudio.job.result?.outputMp4Url).toBeUndefined();
      expect(replaceAudio.job.result?.renderedVoiceMode).toBeUndefined();

      // validateJobPlan: anchorPrompt > 2000 & duplicate/non-ascending beat.index rejected
      expect(
        (
          await fetch(`${h.baseUrl}/api/jobs/${job.id}/plan`, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ plan: { ...samplePlan, anchorPrompt: 'p'.repeat(2001) } }),
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await fetch(`${h.baseUrl}/api/jobs/${job.id}/plan`, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              plan: {
                ...samplePlan,
                beats: [
                  { index: 1, startSec: 0, endSec: 2, originalText: 'a', newText: 'b' },
                  { index: 1, startSec: 2, endSec: 4, originalText: 'c', newText: 'd' },
                ],
              },
            }),
          })
        ).status,
      ).toBe(400);

      // Pagination on GET /api/jobs
      await fetch(`${h.baseUrl}/api/jobs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Job 2' }),
      });
      const pageRes = (await (await fetch(`${h.baseUrl}/api/jobs?limit=1&offset=0`)).json()) as {
        jobs: unknown[];
        total: number;
        limit: number;
        offset: number;
      };
      expect(pageRes.jobs).toHaveLength(1);
      expect(pageRes.total).toBe(2);
      expect(pageRes.limit).toBe(1);
      expect(pageRes.offset).toBe(0);

      // DELETE refuses to delete directory outside jobsDir
      const outsideDir = mkdtempSync(join(tmpdir(), 'wb-outside-keep-'));
      try {
        h.db.createJob({
          id: 'job-outside',
          title: 'Outside',
          topic: '',
          voiceMode: 'native_host',
          autoRun: false,
          trimStartSec: 0,
          trimEndSec: 5,
          anchorStrategy: 'faithful_bg',
          refAudioText: '',
          models: { llm: '', image: '', video: '', videoResolution: '480P', tts: '' },
          workDir: outsideDir,
        });
        const delOut = await fetch(`${h.baseUrl}/api/jobs/job-outside`, { method: 'DELETE' });
        expect(delOut.status).toBe(200);
        expect(existsSync(outsideDir)).toBe(true);
      } finally {
        rmSync(outsideDir, { recursive: true, force: true });
      }
    } finally {
      rmSync(staticDir, { recursive: true, force: true });
    }
  });

  it('handles stale Studio export cleanup on non-completed replace, video.json Studio close, anchorStrategy validation/switch, anchorPromptStale, setJobEnricher, and studio heartbeat', async () => {
    let capturedEnricher:
      | ((j: import('../../shared/types.ts').JobRecord) => import('../../shared/types.ts').JobRecord)
      | null = null;
    const h = await startHarness({
      pipelineOverrides: {
        setJobEnricher: (fn) => {
          capturedEnricher = fn;
        },
      },
    });
    expect(capturedEnricher).toBeTypeOf('function');

    const { job } = (await (
      await fetch(`${h.baseUrl}/api/jobs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'P1 Fixes', anchorStrategy: 'faithful_bg' }),
      })
    ).json()) as { job: { id: string; workDir: string } };

    // P1-15: heartbeat endpoint returns { ok: true, active }
    const hbInactive = await fetch(`${h.baseUrl}/api/jobs/${job.id}/studio/heartbeat`, { method: 'POST' });
    expect(hbInactive.status).toBe(200);
    expect(await hbInactive.json()).toEqual({ ok: true, active: false });
    const touchSpy = vi.spyOn(h.studioPool, 'touch').mockReturnValueOnce(true);
    const hbActive = await fetch(`${h.baseUrl}/api/jobs/${job.id}/studio/heartbeat`, { method: 'POST' });
    expect(hbActive.status).toBe(200);
    expect(await hbActive.json()).toEqual({ ok: true, active: true });
    expect(touchSpy).toHaveBeenCalledWith(job.id);
    touchSpy.mockRestore();

    // [R1] DELETE /studio closes session and returns { ok: true }
    const delCloseSpy = vi.spyOn(h.studioPool, 'closeJobAndWait');
    const delStudio = await fetch(`${h.baseUrl}/api/jobs/${job.id}/studio`, { method: 'DELETE' });
    expect(delStudio.status).toBe(200);
    expect(await delStudio.json()).toEqual({ ok: true });
    expect(delCloseSpy).toHaveBeenCalledWith(job.id);
    delCloseSpy.mockRestore();

    // [R1/R2] POST /api/jobs rejects invalid anchorStrategy with 400 without leaking an orphan workDir
    const jobsDir = h.configStore.jobsDir;
    const beforeJobs = readdirSync(jobsDir);
    expect(
      (
        await fetch(`${h.baseUrl}/api/jobs`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'Bad Strat', anchorStrategy: 'invalid_strategy' }),
        })
      ).status,
    ).toBe(400);
    expect(readdirSync(jobsDir)).toEqual(beforeJobs);

    // P1-3: invalid anchorStrategy rejected with 400
    expect(
      (
        await fetch(`${h.baseUrl}/api/jobs/${job.id}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ anchorStrategy: 'invalid_strategy' }),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await fetch(`${h.baseUrl}/api/jobs/${job.id}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ anchorStrategy: 42 }),
        })
      ).status,
    ).toBe(400);

    const samplePlan = {
      referenceDurationSec: 5,
      shotCount: 1,
      hasSplitScreen: false,
      anchorPrompt: 'prompt v1',
      beats: [{ index: 0, startSec: 0, endSec: 5, originalText: 'a', newText: 'b' }],
      shots: [{ id: 's1', kind: 'host_talk' as const, seconds: 5, aspect: '9:16', prompt: 'p' }],
    };

    // P1-9: anchorPromptStale true when prompt marker differs, false when matching or raw_original
    mkdirSync(join(job.workDir, 'project/assets'), { recursive: true });
    mkdirSync(join(job.workDir, 'inputs'), { recursive: true });
    writeFileSync(join(job.workDir, 'project/assets/host-anchor.png'), 'ANCHOR_PNG');
    writeFileSync(join(job.workDir, 'inputs/host-anchor.key'), 'ANCHOR_KEY');
    writeFileSync(join(job.workDir, 'inputs/host-anchor-prompt.txt'), 'prompt v1\n');
    h.db.upsertAsset({
      id: 'anchor-stale-1',
      jobId: job.id,
      role: 'anchor_image',
      filename: 'host-anchor.png',
      relPath: 'project/assets/host-anchor.png',
      mime: 'image/png',
      sizeBytes: 10,
    });
    h.db.updateJob(job.id, {
      status: 'awaiting_confirm',
      stage: 'anchor',
      plan: samplePlan,
      result: { anchorImageUrl: '/old-anchor', refClipMp4Url: '/keep-ref' },
    });

    const freshGet = (await (await fetch(`${h.baseUrl}/api/jobs/${job.id}`)).json()) as {
      job: { result?: { anchorPromptStale?: boolean } };
    };
    expect(freshGet.job.result?.anchorPromptStale).toBeUndefined();

    // Changing plan.anchorPrompt makes anchorPromptStale = true (and wired enricher sees it too)
    const patchPlanRes = (await (
      await fetch(`${h.baseUrl}/api/jobs/${job.id}/plan`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ plan: { ...samplePlan, anchorPrompt: 'prompt v2' } }),
      })
    ).json()) as { job: { result?: { anchorPromptStale?: boolean } } };
    expect(patchPlanRes.job.result?.anchorPromptStale).toBe(true);
    const enrichedByHook = capturedEnricher!(h.db.getJob(job.id)!);
    expect(enrichedByHook.result?.anchorPromptStale).toBe(true);

    // P1-3: switching faithful_bg -> creative does NOT invalidate anchor artifacts
    const closeSpy = vi.spyOn(h.studioPool, 'closeJobAndWait');
    const creativeRes = await fetch(`${h.baseUrl}/api/jobs/${job.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ anchorStrategy: 'creative' }),
    });
    expect(creativeRes.status).toBe(200);
    expect(closeSpy).not.toHaveBeenCalled();
    expect(existsSync(join(job.workDir, 'project/assets/host-anchor.png'))).toBe(true);

    // P1-3: switching creative -> raw_original closes Studio and invalidates anchor + prompt marker
    const rawRes = (await (
      await fetch(`${h.baseUrl}/api/jobs/${job.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ anchorStrategy: 'raw_original' }),
      })
    ).json()) as { job: { result?: { anchorImageUrl?: string; anchorPromptStale?: boolean; refClipMp4Url?: string } } };
    expect(closeSpy).toHaveBeenCalledWith(job.id);
    expect(h.db.getAssetByRole(job.id, 'anchor_image')).toBeNull();
    expect(existsSync(join(job.workDir, 'project/assets/host-anchor.png'))).toBe(false);
    expect(existsSync(join(job.workDir, 'inputs/host-anchor.key'))).toBe(false);
    expect(existsSync(join(job.workDir, 'inputs/host-anchor-prompt.txt'))).toBe(false);
    expect(rawRes.job.result?.anchorImageUrl).toBeUndefined();
    expect(rawRes.job.result?.anchorPromptStale).toBeUndefined();
    expect(rawRes.job.result?.refClipMp4Url).toBe('/keep-ref');

    // Re-seed anchor + stale Studio export artifacts while status is NON-completed ('failed')
    writeFileSync(join(job.workDir, 'project/assets/host-anchor.png'), 'ANCHOR_2');
    writeFileSync(join(job.workDir, 'inputs/host-anchor-prompt.txt'), 'old');
    mkdirSync(join(job.workDir, 'project/.studio/exports'), { recursive: true });
    mkdirSync(join(job.workDir, 'project/out'), { recursive: true });
    writeFileSync(join(job.workDir, 'project/video.json'), '{}');
    writeFileSync(join(job.workDir, 'project/out.mp4'), 'STALE_OUT');
    writeFileSync(join(job.workDir, 'project/out/final.mp4'), 'STALE_FINAL');
    writeFileSync(join(job.workDir, 'project/.studio/exports/old.mp4'), 'STALE_EXPORT');
    h.db.upsertAsset({
      id: 'final-noncomp-1',
      jobId: job.id,
      role: 'final_mp4',
      filename: 'final.mp4',
      relPath: 'project/out/final.mp4',
      mime: 'video/mp4',
      sizeBytes: 11,
    });
    h.db.updateJob(job.id, {
      status: 'failed',
      stage: 'render',
      anchorStrategy: 'faithful_bg',
      result: {
        outputMp4Url: '/old.mp4',
        reviewSheetUrl: '/sheet.png',
        speechShare: 0.5,
        durationSec: 5,
        limitations: ['old'],
        studioExportAvailable: true,
        anchorImageUrl: '/old-anchor',
        anchorPromptStale: true,
        refClipMp4Url: '/keep-ref',
      },
    });

    // person_image replace on non-completed job cleans .studio/exports, out.mp4, final.mp4, final_mp4, prompt marker
    const replacePerson = (await (
      await fetch(`${h.baseUrl}/api/jobs/${job.id}/upload?role=person_image&filename=new.png`, {
        method: 'POST',
        body: Buffer.from('NEW_PNG'),
      })
    ).json()) as { job: { status: string; result?: Record<string, unknown> } };
    expect(replacePerson.job.status).toBe('failed');
    expect(existsSync(join(job.workDir, 'project/.studio/exports'))).toBe(false);
    expect(existsSync(join(job.workDir, 'project/out.mp4'))).toBe(false);
    expect(existsSync(join(job.workDir, 'project/out/final.mp4'))).toBe(false);
    expect(existsSync(join(job.workDir, 'inputs/host-anchor-prompt.txt'))).toBe(false);
    expect(h.db.getAssetByRole(job.id, 'final_mp4')).toBeNull();
    expect(replacePerson.job.result?.outputMp4Url).toBeUndefined();
    expect(replacePerson.job.result?.studioExportAvailable).toBeUndefined();
    expect(replacePerson.job.result?.anchorPromptStale).toBeUndefined();
    expect(replacePerson.job.result?.refClipMp4Url).toBe('/keep-ref');

    // Re-seed stale Studio export + voice_track on non-completed job with project/video.json
    mkdirSync(join(job.workDir, 'project/.studio/exports'), { recursive: true });
    writeFileSync(join(job.workDir, 'project/.studio/exports/old2.mp4'), 'STALE_EXPORT_2');
    writeFileSync(join(job.workDir, 'project/out.mp4'), 'STALE_OUT_2');
    writeFileSync(join(job.workDir, 'project/out/final.mp4'), 'STALE_FINAL_2');
    writeFileSync(join(job.workDir, 'project/assets/voice.m4a'), 'OLD_VOICE');
    h.db.upsertAsset({
      id: 'voice-noncomp-1',
      jobId: job.id,
      role: 'voice_track',
      filename: 'voice.m4a',
      relPath: 'project/assets/voice.m4a',
      mime: 'audio/mp4',
      sizeBytes: 9,
    });
    h.db.upsertAsset({
      id: 'final-noncomp-2',
      jobId: job.id,
      role: 'final_mp4',
      filename: 'final.mp4',
      relPath: 'project/out/final.mp4',
      mime: 'video/mp4',
      sizeBytes: 13,
    });
    h.db.updateJob(job.id, {
      status: 'awaiting_confirm',
      result: { outputMp4Url: '/old2.mp4', reviewSheetUrl: '/sheet2.png', previewWavUrl: '/prev.wav' },
    });

    // ref_audio replace on non-completed job WITH project/video.json MUST close Studio and clean exports + voice_track
    closeSpy.mockClear();
    const replaceAudio = (await (
      await fetch(`${h.baseUrl}/api/jobs/${job.id}/upload?role=ref_audio&filename=new.wav`, {
        method: 'POST',
        body: Buffer.from('NEW_WAV'),
      })
    ).json()) as { job: { status: string; result?: Record<string, unknown> } };
    expect(closeSpy).toHaveBeenCalledWith(job.id);
    expect(replaceAudio.job.status).toBe('awaiting_confirm');
    expect(existsSync(join(job.workDir, 'project/.studio/exports'))).toBe(false);
    expect(existsSync(join(job.workDir, 'project/out.mp4'))).toBe(false);
    expect(existsSync(join(job.workDir, 'project/out/final.mp4'))).toBe(false);
    expect(existsSync(join(job.workDir, 'project/assets/voice.m4a'))).toBe(false);
    expect(h.db.getAssetByRole(job.id, 'final_mp4')).toBeNull();
    expect(h.db.getAssetByRole(job.id, 'voice_track')).toBeNull();
    expect(replaceAudio.job.result?.outputMp4Url).toBeUndefined();
    expect(replaceAudio.job.result?.reviewSheetUrl).toBeUndefined();
    expect(replaceAudio.job.result?.previewWavUrl).toBeUndefined();

    // [R1] Clearing plan.anchorPrompt to empty string still flags anchorPromptStale when marker is non-empty
    mkdirSync(join(job.workDir, 'project/assets'), { recursive: true });
    mkdirSync(join(job.workDir, 'inputs'), { recursive: true });
    writeFileSync(join(job.workDir, 'project/assets/host-anchor.png'), 'ANCHOR_PNG');
    writeFileSync(join(job.workDir, 'inputs/host-anchor-prompt.txt'), 'non-empty prompt');
    h.db.updateJob(job.id, {
      anchorStrategy: 'faithful_bg',
      plan: { ...samplePlan, anchorPrompt: '' },
    });
    const emptyPromptDetail = (await (await fetch(`${h.baseUrl}/api/jobs/${job.id}`)).json()) as {
      job: { result?: { anchorPromptStale?: boolean } };
    };
    expect(emptyPromptDetail.job.result?.anchorPromptStale).toBe(true);
  });

  it('[Batch2] validates plan bounds, rejects invalid enums/models, guards GET /api CSRF, blocks DELETE on cancel timeout, guards produce missing anchor, and redacts 500s', async () => {
    const h = await startHarness();
    h.configStore.update({
      baseUrl: 'https://maas.example',
      apiKey: 'sk-router-redact-987654',
      defaults: { llm: 'l', image: 'i', video: 'v', videoResolution: '720P', tts: 't' },
    });

    // 1. POST /api/jobs rejects invalid voiceMode, videoResolution, and oversized model name
    expect(
      (await fetch(`${h.baseUrl}/api/jobs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ voiceMode: 'invalid' }),
      })).status,
    ).toBe(400);
    expect(
      (await fetch(`${h.baseUrl}/api/jobs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ models: { videoResolution: '4K' } }),
      })).status,
    ).toBe(400);
    expect(
      (await fetch(`${h.baseUrl}/api/jobs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ models: { llm: 'x'.repeat(201) } }),
      })).status,
    ).toBe(400);

    // 2. GET /api/* rejects cross-site Sec-Fetch-Site while allowing headerless curl
    expect(checkLoopbackCsrf('GET', { host: '127.0.0.1:4320', 'sec-fetch-site': 'cross-site' }, '/api/maas/models').ok).toBe(false);
    expect(checkLoopbackCsrf('GET', { host: '127.0.0.1:4320' }, '/api/maas/models').ok).toBe(true);
    expect(checkLoopbackCsrf('GET', { host: '127.0.0.1:4320', 'sec-fetch-site': 'cross-site' }, '/').ok).toBe(true);

    // 3. Create job + check PATCH /plan shotCount and broll.seconds caps
    const created = (await (
      await fetch(`${h.baseUrl}/api/jobs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Batch2 bounds' }),
      })
    ).json()) as { job: { id: string; workDir: string } };
    const jobId = created.job.id;
    const planBase = {
      referenceDurationSec: 5,
      shotCount: 1,
      hasSplitScreen: true,
      anchorPrompt: 'p',
      beats: [{ index: 0, startSec: 0, endSec: 5, originalText: 'a', newText: 'b' }],
      shots: [
        { id: 'h', kind: 'host_talk' as const, seconds: 5, aspect: '9:16', prompt: 'p' },
        { id: 'b', kind: 'broll' as const, seconds: 120, aspect: '9:16', prompt: 'p' },
      ],
    };
    expect(
      (await fetch(`${h.baseUrl}/api/jobs/${jobId}/plan`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ plan: planBase }),
      })).status,
    ).toBe(400);
    expect(
      (await fetch(`${h.baseUrl}/api/jobs/${jobId}/plan`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          plan: {
            ...planBase,
            shotCount: 1.5,
            shots: [planBase.shots[0]!],
          },
        }),
      })).status,
    ).toBe(400);
    expect(
      (await fetch(`${h.baseUrl}/api/jobs/${jobId}/plan`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          plan: {
            ...planBase,
            shotCount: 101,
            shots: [planBase.shots[0]!],
          },
        }),
      })).status,
    ).toBe(400);

    // 3b. [Batch2-R2][P2-3] POST/PATCH /api/jobs trim models.* so whitespace falls back cleanly
    const paddedCreate = (await (
      await fetch(`${h.baseUrl}/api/jobs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'trim-check', models: { video: '  my-vid  ', llm: '   ' } }),
      })
    ).json()) as { job: { id: string; models: { video: string; llm: string } } };
    expect(paddedCreate.job.models.video).toBe('my-vid');
    expect(paddedCreate.job.models.llm).toBe('');
    const paddedPatch = (await (
      await fetch(`${h.baseUrl}/api/jobs/${paddedCreate.job.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ models: { video: '   ' } }),
      })
    ).json()) as { job: { models: { video: string } } };
    expect(paddedPatch.job.models.video).toBe('');

    // 4. [Batch2-R2][P2-6] POST /produce with ready tools fails fast (400) specifically on missing anchor_image
    const hReady = await startHarness({ withReadyTools: true });
    hReady.configStore.update({
      baseUrl: 'https://maas.example',
      apiKey: 'sk-router-p1-8-anchor',
      defaults: { llm: 'l', image: 'i', video: 'v', videoResolution: '720P', tts: 't' },
    });
    const readyCreated = (await (
      await fetch(`${hReady.baseUrl}/api/jobs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'missing-anchor' }),
      })
    ).json()) as { job: { id: string; workDir: string } };
    mkdirSync(join(readyCreated.job.workDir, 'inputs'), { recursive: true });
    writeFileSync(join(readyCreated.job.workDir, 'inputs/person.png'), 'P', 'utf8');
    hReady.db.upsertAsset({
      id: 'pi-1',
      jobId: readyCreated.job.id,
      role: 'person_image',
      filename: 'person.png',
      relPath: 'inputs/person.png',
      mime: 'image/png',
      sizeBytes: 1,
    });
    hReady.db.updateJob(readyCreated.job.id, {
      status: 'awaiting_confirm',
      anchorStrategy: 'faithful_bg',
      plan: { ...planBase, hasSplitScreen: false, shots: [planBase.shots[0]!] },
    });
    const prodRes = await fetch(`${hReady.baseUrl}/api/jobs/${readyCreated.job.id}/produce`, { method: 'POST' });
    expect(prodRes.status).toBe(400);
    const prodBody = (await prodRes.json()) as { error: string };
    expect(prodBody.error).toContain('定妆照缺失');

    // 5. DELETE returns 409 and preserves DB row when queue cancelAndWait() times out (returns false)
    vi.spyOn(h.queue, 'isBusy').mockReturnValue(true);
    vi.spyOn(h.queue, 'cancelAndWait').mockResolvedValue(false);
    const delBusy = await fetch(`${h.baseUrl}/api/jobs/${jobId}`, { method: 'DELETE' });
    expect(delBusy.status).toBe(409);
    expect(h.db.getJob(jobId)).not.toBeNull();
    vi.restoreAllMocks();

    // 6. Router 500 catch redacts stored API key
    vi.spyOn(h.db, 'countJobs').mockImplementation(() => {
      throw new Error('boom sk-router-redact-987654');
    });
    const errRes = await fetch(`${h.baseUrl}/api/jobs`);
    expect(errRes.status).toBe(500);
    const errBody = (await errRes.json()) as { error: string };
    expect(errBody.error).not.toContain('sk-router-redact-987654');
    expect(errBody.error).toContain('[REDACTED]');
    vi.restoreAllMocks();
  });

  const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;
  it.skipIf(process.platform === 'win32')('cancels a staged upload if the client disconnects during decode', async () => {
    const h = await startHarness({ withDecoder: true });
    const { job } = await (await fetch(h.baseUrl + '/api/jobs', { method: 'POST' })).json() as {job: JobRecord};
    const endpoint = h.baseUrl + '/api/jobs/' + job.id + '/upload?role=ref_video&filename=test.mp4';
    expect((await fetch(endpoint, { method: 'POST', body: 'original' })).status).toBe(200);
    const close = vi.spyOn(h.studioPool, 'closeJobAndWait');
    const started = join(h.dir, 'decoding');
    const inputs = join(job.workDir, 'inputs');
    const files = readdirSync(inputs);
    const tool = h.configStore.getResolved().tools.ffmpegBin;
    writeFileSync(tool, '#!/bin/sh\nif [ "$1" = "-version" ]; then exit 0; fi\n' +
      'touch "' + started + '"\nsleep 0.7\necho frame=12\necho progress=end\n');
    const ac = new AbortController();
    const upload = fetch(endpoint, { method: 'POST', body: 'replacement', signal: ac.signal });
    await vi.waitFor(() => expect(existsSync(started)).toBe(true), { timeout: 3000 });
    ac.abort();
    await expect(upload).rejects.toMatchObject({ name: 'AbortError' });
    await vi.waitFor(() => expect(readdirSync(inputs)).toEqual(files), { timeout: 3000 });
    expect(readFileSync(join(inputs, 'ref_video.mp4'), 'utf8')).toBe('original');
    expect(close).not.toHaveBeenCalled();
  });

  it.skipIf(!hasFfmpeg)('rejects corrupt and truncated replacements before closing Studio or invalidating any assets', async () => {
    const h = await startHarness({ env: { PATH: process.env.PATH, POPOST_FFMPEG: 'ffmpeg' } });
    const { job } = await (await fetch(h.baseUrl + '/api/jobs', { method: 'POST' })).json() as { job: JobRecord };
    const endpoint = h.baseUrl + '/api/jobs/' + job.id + '/upload?role=ref_video&filename=test.mp4';
    const sample = join(h.dir, 'test.mp4');
    expect(spawnSync('ffmpeg', ['-v','error','-f','lavfi','-i','testsrc2=s=160x120:r=10:d=2',
      '-c:v','mpeg4','-movflags','+faststart',sample]).status).toBe(0);
    const valid = readFileSync(sample);
    expect((await fetch(endpoint, { method: 'POST', body: valid })).status).toBe(200);
    const before = h.db.updateJob(job.id, { status: 'completed', stage: 'done' });
    const close = vi.spyOn(h.studioPool, 'closeJobAndWait');
    const saved = join(job.workDir, 'project/.studio/exports');
    mkdirSync(saved, { recursive: true });
    writeFileSync(join(saved, 'edit.mp4'), valid);
    const inputs = join(job.workDir, 'inputs');
    const files = readdirSync(inputs);
    const mkv = join(h.dir, 'test.mkv');
    expect(spawnSync('ffmpeg', ['-v', 'error', '-i', sample, '-c', 'copy', mkv]).status).toBe(0);
    const matroska = readFileSync(mkv);
    const png = spawnSync('ffmpeg', ['-v', 'error', '-i', sample, '-frames:v', '1', '-c:v', 'png',
      '-f', 'image2pipe', 'pipe:1']);
    expect(png.status).toBe(0);
    for (const body of [Buffer.from('broken'), valid.subarray(0, valid.length / 2),
      matroska.subarray(0, matroska.length / 2), png.stdout]) {
      expect((await fetch(endpoint, { method: 'POST', body })).status).toBe(400);
      expect(h.db.getJob(job.id)).toEqual(before);
      expect(readFileSync(join(inputs, 'ref_video.mp4')).equals(valid)).toBe(true);
      expect(readFileSync(join(saved, 'edit.mp4')).equals(valid)).toBe(true);
      expect(readdirSync(inputs)).toEqual(files);
      expect(close).not.toHaveBeenCalled();
    }
  });

  it.skipIf(!hasFfmpeg)('[Batch2][P2-22] studio/sync with real ffmpeg rejects truncated non-MP4 and preserves final.mp4', async () => {
    const h = await startHarness({ env: { PATH: process.env.PATH, POPOST_FFMPEG: 'ffmpeg' } });
    expect(h.configStore.getResolved().tools.ffmpegAvailable).toBe(true);
    h.configStore.update({
      baseUrl: 'https://maas.example',
      apiKey: 'sk-sync-real-ffmpeg',
      defaults: { llm: 'l', image: 'i', video: 'v', videoResolution: '720P', tts: 't' },
    });
    const created = (await (
      await fetch(`${h.baseUrl}/api/jobs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'real-ffmpeg-sync' }),
      })
    ).json()) as { job: { id: string; workDir: string } };
    const jobId = created.job.id;
    const outDir = join(created.job.workDir, 'project/out');
    mkdirSync(outDir, { recursive: true });
    const finalPath = join(outDir, 'final.mp4');
    const studioOutPath = join(created.job.workDir, 'project/out.mp4');
    writeFileSync(finalPath, 'GOOD_FINAL', 'utf8');
    writeFileSync(studioOutPath, Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70]), 'binary');
    h.db.updateJob(jobId, { status: 'completed', result: { outputMp4Url: `/api/jobs/${jobId}/files/project/out/final.mp4` } });

    const syncRes = await fetch(`${h.baseUrl}/api/jobs/${jobId}/studio/sync`, { method: 'POST' });
    expect(syncRes.status).toBe(400);
    expect(readFileSync(finalPath, 'utf8')).toBe('GOOD_FINAL');
  });

  it('[Batch2][P2-12] anchor/regenerate recomputes estimate when anchorStrategy changes on a planned job', async () => {
    const h = await startHarness();
    h.configStore.update({
      baseUrl: 'https://maas.example',
      apiKey: 'sk-anchor-est-1234',
      defaults: { llm: 'l', image: 'i', video: 'v', videoResolution: '720P', tts: 't' },
    });
    const created = (await (
      await fetch(`${h.baseUrl}/api/jobs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'anchor-estimate' }),
      })
    ).json()) as { job: { id: string; workDir: string } };
    const jobId = created.job.id;
    mkdirSync(join(created.job.workDir, 'inputs'), { recursive: true });
    writeFileSync(join(created.job.workDir, 'inputs/person.png'), 'P', 'utf8');
    h.db.upsertAsset({
      id: 'pi-est',
      jobId,
      role: 'person_image',
      filename: 'person.png',
      relPath: 'inputs/person.png',
      mime: 'image/png',
      sizeBytes: 1,
    });
    const prevEstimate = {
      currency: 'CNY' as const,
      items: [{ label: 'old-anchor', model: 'i', detail: '1 张', estimatedCny: 0.89 }],
      totalCny: 9.99,
      note: 'old',
    };
    h.db.updateJob(jobId, {
      status: 'awaiting_confirm',
      anchorStrategy: 'faithful_bg',
      plan: {
        referenceDurationSec: 5,
        shotCount: 1,
        hasSplitScreen: false,
        anchorPrompt: 'old prompt',
        beats: [{ index: 0, startSec: 0, endSec: 5, originalText: 'a', newText: 'b' }],
        shots: [{ id: 'h', kind: 'host_talk', seconds: 5, aspect: '9:16', prompt: 'p' }],
      },
      estimate: prevEstimate,
    });
    const res = await fetch(`${h.baseUrl}/api/jobs/${jobId}/anchor/regenerate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ strategy: 'raw_original' }),
    });
    expect(res.status).toBe(200);
    const updated = h.db.getJob(jobId);
    expect(updated?.anchorStrategy).toBe('raw_original');
    expect(updated?.estimate).not.toBeNull();
    expect(updated?.estimate?.totalCny).not.toBe(9.99);
    expect(updated?.estimate?.items.some((item) => item.label === 'old-anchor')).toBe(false);
    expect(updated?.estimate?.items.some((item) => /定妆|anchor|image/i.test(item.label))).toBe(false);
  });

  it('[Batch3-R2][P2-1] POST /api/jobs caps topic-derived title at MAX_TITLE_LEN so PATCH round-trip succeeds', async () => {
    const h = await startHarness();
    const longTopic = 'T'.repeat(500);
    const createRes = await fetch(`${h.baseUrl}/api/jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ topic: longTopic }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { job: { id: string; title: string; topic: string } };
    expect(created.job.topic.length).toBe(500);
    expect(created.job.title.length).toBe(120);

    const patchRes = await fetch(`${h.baseUrl}/api/jobs/${created.job.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: created.job.title }),
    });
    expect(patchRes.status).toBe(200);
  });

  it.skipIf(process.platform === 'win32')('[Batch1][P1-2] createBoundedProbeRunner strips API secrets and POPOST_HOME on ref_video upload', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'wb-router-probe-env-'));
    const envDump = join(tmp, 'probe-env.json');
    const dumpScript = join(tmp, 'dump-env.mjs');
    const fakeFfmpeg = join(tmp, 'fake-ffmpeg.sh');
    writeFileSync(
      dumpScript,
      `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(envDump)}, JSON.stringify(Object.keys(process.env)));\nconsole.log('frame=120\\nprogress=end');\n`,
      'utf8',
    );
    writeFileSync(fakeFfmpeg, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(dumpScript)}\n`, 'utf8');
    chmodSync(fakeFfmpeg, 0o755);
    const sentinelKeys = ['MAAS_API_KEY', 'POPOST_API_KEY', 'POPOST_LLM_KEY', 'POPOST_BASE_URL', 'POPOST_HOME'] as const;
    const saved = new Map<string, string | undefined>(sentinelKeys.map((k) => [k, process.env[k]]));
    try {
      for (const k of sentinelKeys) process.env[k] = `sentinel-${k}`;
      const h = await startHarness({ env: { POPOST_FFMPEG: fakeFfmpeg } });
      const created = (await (
        await fetch(`${h.baseUrl}/api/jobs`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ topic: 'probe env test' }),
        })
      ).json()) as { job: { id: string } };
      const uploadRes = await fetch(`${h.baseUrl}/api/jobs/${created.job.id}/upload?role=ref_video&filename=ref.mp4`, {
        method: 'POST',
        body: Buffer.from('FAKE_MP4'),
      });
      expect(uploadRes.status).toBe(200);
      const childKeys = new Set((JSON.parse(readFileSync(envDump, 'utf8')) as string[]).map((k) => k.toUpperCase()));
      expect(childKeys.size).toBeGreaterThan(0);
      for (const k of sentinelKeys) {
        expect(childKeys.has(k)).toBe(false);
      }
    } finally {
      for (const [k, v] of saved.entries()) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('[Batch1][P1-8] validateJobPlan bounds plan fields and recomputeJobEstimate clamps persisted maxClipSec', async () => {
    const h = await startHarness({
      fetchImpl: async () =>
        new Response(JSON.stringify({ data: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    });
    h.configStore.update({
      baseUrl: 'https://maas.example.com',
      apiKey: 'sk-test-fake',
    });
    const created = (await (
      await fetch(`${h.baseUrl}/api/jobs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ topic: 'bounds test' }),
      })
    ).json()) as { job: { id: string; workDir: string } };
    const basePlan = {
      referenceDurationSec: 5,
      shotCount: 1,
      hasSplitScreen: false,
      canvasWidth: 1080,
      canvasHeight: 1920,
      maxClipSec: 15,
      detectedLanguage: 'unknown',
      anchorPrompt: 'host',
      beats: [{ index: 0, startSec: 0, endSec: 5, originalText: 'a', newText: 'b' }],
      shots: [{ id: 'h', kind: 'host_talk', seconds: 5, aspect: '9:16', prompt: 'p' }],
    };

    const badPlans: Array<Record<string, unknown>> = [
      { ...basePlan, canvasWidth: 1e9 },
      { ...basePlan, canvasHeight: 1 },
      { ...basePlan, canvasWidth: 720.5 },
      { ...basePlan, maxClipSec: 9999 },
      { ...basePlan, detectedLanguage: 'a'.repeat(500) },
      { ...basePlan, detectedLanguage: 'not a valid lang' },
      { ...basePlan, planVersion: 'v'.repeat(129) },
      { ...basePlan, aspect: 'a'.repeat(33) },
      { ...basePlan, rewriteWarning: 'w'.repeat(1001) },
      { ...basePlan, referenceDurationSec: 100_000 },
      { ...basePlan, splitStartSec: 0, splitEndSec: 100_000 },
      { ...basePlan, beats: [{ ...basePlan.beats[0], speech: 's'.repeat(1001) }] },
      { ...basePlan, beats: [{ ...basePlan.beats[0], maxChars: 10_001 }] },
      { ...basePlan, beats: [{ ...basePlan.beats[0], maxCjk: 10.5 }] },
      { ...basePlan, shots: [{ ...basePlan.shots[0], id: 'i'.repeat(129) }] },
      { ...basePlan, shots: [{ ...basePlan.shots[0], aspect: '9:16'.repeat(10) }] },
      { ...basePlan, shots: [{ ...basePlan.shots[0], splitStartSec: 0, splitEndSec: 100_000 }] },
    ];
    for (const plan of badPlans) {
      const res = await fetch(`${h.baseUrl}/api/jobs/${created.job.id}/plan`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ plan }),
      });
      expect(res.status, JSON.stringify(plan)).toBe(400);
    }

    for (const detectedLanguage of ['unknown', 'other', 'zh-CN', '']) {
      const okRes = await fetch(`${h.baseUrl}/api/jobs/${created.job.id}/plan`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ plan: { ...basePlan, detectedLanguage } }),
      });
      expect(okRes.status, `detectedLanguage=${detectedLanguage}`).toBe(200);
    }

    // Persisted oversized maxClipSec must still be clamped to MAX_SINGLE_CLIP_SEC (15) in recomputeJobEstimate
    h.db.upsertAsset({
      id: 'person-clamp-1',
      jobId: created.job.id,
      role: 'person_image',
      filename: 'person.png',
      relPath: 'inputs/person.png',
      mime: 'image/png',
      sizeBytes: 1,
    });
    h.db.updateJob(created.job.id, {
      trimStartSec: 0,
      trimEndSec: 65,
      anchorStrategy: 'faithful_bg',
      estimate: null,
      plan: { ...basePlan, maxClipSec: 9999 } as never,
    });
    const patchRes = await fetch(`${h.baseUrl}/api/jobs/${created.job.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ models: { videoResolution: '720P' } }),
    });
    expect(patchRes.status).toBe(200);
    const updated = h.db.getJob(created.job.id);
    expect(updated?.estimate).not.toBeNull();
    expect(updated!.estimate!.items.some((item) => /定妆|anchor|image/i.test(item.label))).toBe(false);

    // Positive control: within 60s total cap, recomputeJobEstimate DOES include the anchor image
    h.db.updateJob(created.job.id, {
      trimStartSec: 0,
      trimEndSec: 20,
      estimate: null,
    });
    const posRes = await fetch(`${h.baseUrl}/api/jobs/${created.job.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ models: { videoResolution: '1080P' } }),
    });
    expect(posRes.status).toBe(200);
    const posUpdated = h.db.getJob(created.job.id);
    expect(posUpdated?.estimate).not.toBeNull();
    expect(posUpdated!.estimate!.items.some((item) => /定妆|anchor|image/i.test(item.label))).toBe(true);
  });

  it('[Batch5][P2-2] aborts stalled readJsonBody across all 4 withJobOp JSON routes via POST /cancel', async () => {
    const h = await startHarness();
    const { job } = (await (
      await fetch(`${h.baseUrl}/api/jobs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Abort Body Test' }),
      })
    ).json()) as { job: { id: string } };

    const routes: Array<{ method: string; path: string }> = [
      { method: 'PATCH', path: `/api/jobs/${job.id}` },
      { method: 'PATCH', path: `/api/jobs/${job.id}/plan` },
      { method: 'POST', path: `/api/jobs/${job.id}/voice/preview` },
      { method: 'POST', path: `/api/jobs/${job.id}/anchor/regenerate` },
    ];

    for (const route of routes) {
      let cancelPromise: Promise<{ cancelled?: boolean }> | null = null;
      const outcome = await new Promise<{ abortedSocket: boolean; status?: number; body?: string }>((resolveOutcome) => {
        const req = httpRequest(
          {
            hostname: '127.0.0.1',
            port: h.port,
            method: route.method,
            path: route.path,
            headers: {
              'content-type': 'application/json',
              'transfer-encoding': 'chunked',
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.on('end', () => {
              resolveOutcome({
                abortedSocket: false,
                status: res.statusCode ?? 0,
                body: Buffer.concat(chunks).toString('utf8'),
              });
            });
          },
        );
        req.on('error', (err: NodeJS.ErrnoException) => {
          const isDisconnect =
            err.code === 'ECONNRESET' || /socket hang up/i.test(err.message);
          if (isDisconnect) {
            resolveOutcome({ abortedSocket: true });
          } else {
            resolveOutcome({ abortedSocket: false, status: -1, body: err.message });
          }
        });
        req.write('{"partial":');
        setTimeout(() => {
          cancelPromise = fetch(`${h.baseUrl}/api/jobs/${job.id}/cancel`, { method: 'POST' })
            .then((r) => r.json() as Promise<{ cancelled?: boolean }>);
        }, 40);
      });
      if (!outcome.abortedSocket) {
        expect(outcome.status, `${route.method} ${route.path}`).toBe(409);
        expect(outcome.body, `${route.method} ${route.path}`).toContain('取消');
      }
      expect(cancelPromise, `${route.method} ${route.path} cancel triggered`).not.toBeNull();
      const cancelData = await cancelPromise!;
      expect(cancelData.cancelled, `${route.method} ${route.path}`).toBe(true);
      const unlockCheck = await fetch(`${h.baseUrl}/api/jobs/${job.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Still Editable' }),
      });
      expect(unlockCheck.status, `${route.method} ${route.path} unlock`).toBe(200);
    }
  });

  it('[Batch5][P2-4] global catch redacts both entry-time and updated API keys after mid-request key switch/clear', async () => {
    const oldKey = 'sk-old-entry-secret-111111';
    const newKey = 'sk-new-switch-secret-222222';
    const holder: { h?: TestHarness } = {};
    const h = await startHarness({
      env: { MAAS_BASE_URL: 'https://maas.example', MAAS_API_KEY: oldKey },
      pipelineOverrides: {
        runVoiceClonePreview: async () => {
          holder.h!.configStore.update({ apiKey: newKey });
          throw new Error(`boom old=${oldKey} new=${newKey}`);
        },
      },
    });
    holder.h = h;
    const { job } = (await (
      await fetch(`${h.baseUrl}/api/jobs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Redact Switch' }),
      })
    ).json()) as { job: { id: string } };
    await fetch(`${h.baseUrl}/api/jobs/${job.id}/upload?role=ref_audio&filename=ref.wav`, {
      method: 'POST',
      body: Buffer.from('WAV'),
    });

    const res = await fetch(`${h.baseUrl}/api/jobs/${job.id}/voice/preview`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ previewText: 'hello' }),
    });
    expect(res.status).toBe(500);
    const json = (await res.json()) as { error: string };
    expect(json.error).toContain('[REDACTED]');
    expect(json.error).not.toContain(oldKey);
    expect(json.error).not.toContain(newKey);
  });

  it('[Batch5][P2-6][P2-7][P2-8][P2-9][P2-10][P2-11] anchor marker/key staleness, merged split window, shotCount>=1, strict autoRun, and prefix preview cleanup', async () => {
    const h = await startHarness();

    // P2-10: POST /api/jobs rejects non-boolean autoRun without leaking orphan workDir
    const jobsBefore = existsSync(h.configStore.jobsDir) ? readdirSync(h.configStore.jobsDir) : [];
    const badPostAuto = await fetch(`${h.baseUrl}/api/jobs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Bad Auto', autoRun: 'false' }),
    });
    expect(badPostAuto.status).toBe(400);
    const jobsAfter = existsSync(h.configStore.jobsDir) ? readdirSync(h.configStore.jobsDir) : [];
    expect(jobsAfter).toEqual(jobsBefore);

    const { job } = (await (
      await fetch(`${h.baseUrl}/api/jobs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Batch5 Combined', autoRun: false, anchorStrategy: 'faithful_bg' }),
      })
    ).json()) as { job: { id: string; workDir: string } };

    // P2-10: PATCH rejects non-boolean autoRun and accepts boolean
    expect(
      (
        await fetch(`${h.baseUrl}/api/jobs/${job.id}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ autoRun: 'false' }),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await fetch(`${h.baseUrl}/api/jobs/${job.id}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ autoRun: true }),
        })
      ).status,
    ).toBe(200);

    // P2-8 & P2-9: merged split window and shotCount >= 1
    const basePlan = {
      referenceDurationSec: 8,
      shotCount: 2,
      hasSplitScreen: true,
      aspect: '9:16',
      anchorPrompt: 'prompt v1',
      beats: [{ index: 0, startSec: 0, endSec: 5, originalText: 'a', newText: 'b' }],
      shots: [
        { id: 'h', kind: 'host_talk' as const, seconds: 8, aspect: '9:16', prompt: 'p' },
        { id: 'b', kind: 'broll' as const, seconds: 4, aspect: '9:16', prompt: 'b' },
      ],
    };
    // Merged broll window: plan.splitStartSec=6, shot.splitEndSec=4 -> 400
    expect(
      (
        await fetch(`${h.baseUrl}/api/jobs/${job.id}/plan`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            plan: {
              ...basePlan,
              splitStartSec: 6,
              shots: [basePlan.shots[0], { ...basePlan.shots[1], splitEndSec: 4 }],
            },
          }),
        })
      ).status,
    ).toBe(400);
    // Merged split_screen window: plan.splitEndSec=3, shot.splitStartSec=5 -> 400
    expect(
      (
        await fetch(`${h.baseUrl}/api/jobs/${job.id}/plan`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            plan: {
              ...basePlan,
              splitEndSec: 3,
              shots: [basePlan.shots[0], { ...basePlan.shots[1], kind: 'split_screen', splitStartSec: 5 }],
            },
          }),
        })
      ).status,
    ).toBe(400);
    // Valid merged window -> 200
    expect(
      (
        await fetch(`${h.baseUrl}/api/jobs/${job.id}/plan`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            plan: {
              ...basePlan,
              splitStartSec: 2,
              shots: [basePlan.shots[0], { ...basePlan.shots[1], splitEndSec: 5 }],
            },
          }),
        })
      ).status,
    ).toBe(200);
    // shotCount: 0 -> 400
    expect(
      (
        await fetch(`${h.baseUrl}/api/jobs/${job.id}/plan`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ plan: { ...basePlan, shotCount: 0 } }),
        })
      ).status,
    ).toBe(400);

    // P2-6 & P2-7: missing/symlink/oversized prompt marker and strategy/aspect key mismatch
    mkdirSync(join(job.workDir, 'project/assets'), { recursive: true });
    mkdirSync(join(job.workDir, 'inputs'), { recursive: true });
    writeFileSync(join(job.workDir, 'project/assets/host-anchor.png'), 'PNG');
    h.db.upsertAsset({
      id: 'anchor-b5-1',
      jobId: job.id,
      role: 'anchor_image',
      filename: 'host-anchor.png',
      relPath: 'project/assets/host-anchor.png',
      mime: 'image/png',
      sizeBytes: 3,
    });
    h.db.updateJob(job.id, { anchorStrategy: 'faithful_bg', plan: basePlan });

    const getStale = async () =>
      ((await (await fetch(`${h.baseUrl}/api/jobs/${job.id}`)).json()) as {
        job: { result?: { anchorPromptStale?: boolean } };
      }).job.result?.anchorPromptStale;

    // Missing marker -> true
    expect(await getStale()).toBe(true);
    // Dangling symlink marker -> true
    const promptPath = join(job.workDir, 'inputs/host-anchor-prompt.txt');
    symlinkSync(join(job.workDir, 'missing.txt'), promptPath);
    expect(await getStale()).toBe(true);
    rmSync(promptPath, { force: true });
    // Oversized marker -> true
    writeFileSync(promptPath, 'x'.repeat(65 * 1024));
    expect(await getStale()).toBe(true);
    // Valid matching prompt + JSON host-anchor.key -> false
    writeFileSync(promptPath, 'prompt v1');
    writeFileSync(
      join(job.workDir, 'inputs/host-anchor.key'),
      JSON.stringify({ key: 'k1', strategy: 'faithful_bg', aspect: '9:16', personSha256: 'abc' }),
    );
    expect(await getStale()).toBeUndefined();
    // Switching faithful_bg -> creative preserves host-anchor.png & sets anchorPromptStale = true
    const switchCreative = (await (
      await fetch(`${h.baseUrl}/api/jobs/${job.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ anchorStrategy: 'creative' }),
      })
    ).json()) as { job: { result?: { anchorPromptStale?: boolean } } };
    expect(switchCreative.job.result?.anchorPromptStale).toBe(true);
    expect(existsSync(join(job.workDir, 'project/assets/host-anchor.png'))).toBe(true);
    // Restoring faithful_bg clears stale; changing aspect sets stale = true
    await fetch(`${h.baseUrl}/api/jobs/${job.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ anchorStrategy: 'faithful_bg' }),
    });
    expect(await getStale()).toBeUndefined();
    // Changing models.image against host-anchor.key imageModel marks anchorPromptStale = true
    writeFileSync(
      join(job.workDir, 'inputs/host-anchor.key'),
      JSON.stringify({ key: 'k1', strategy: 'faithful_bg', aspect: '9:16', personSha256: 'abc', imageModel: 'img-a' }),
    );
    await fetch(`${h.baseUrl}/api/jobs/${job.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ models: { image: 'img-a' } }),
    });
    expect(await getStale()).toBeUndefined();
    await fetch(`${h.baseUrl}/api/jobs/${job.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ models: { image: 'img-b' } }),
    });
    expect(await getStale()).toBe(true);
    // Restore imageModel and verify aspect change sets stale = true
    await fetch(`${h.baseUrl}/api/jobs/${job.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ models: { image: 'img-a' } }),
    });
    expect(await getStale()).toBeUndefined();
    const aspectChange = (await (
      await fetch(`${h.baseUrl}/api/jobs/${job.id}/plan`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ plan: { ...basePlan, aspect: '16:9' } }),
      })
    ).json()) as { job: { result?: { anchorPromptStale?: boolean } } };
    expect(aspectChange.job.result?.anchorPromptStale).toBe(true);

    // P2-11: replacing ref_audio cleans cloned-preview-* files by prefix plus legacy names
    writeFileSync(join(job.workDir, 'inputs/cloned-preview-deadbeef01234567.wav'), 'W');
    writeFileSync(join(job.workDir, 'inputs/cloned-preview-deadbeef01234567.txt'), 'T');
    writeFileSync(join(job.workDir, 'inputs/cloned-preview-deadbeef01234567.wav.maas-job.json'), '{}');
    writeFileSync(join(job.workDir, 'inputs/cloned-preview.wav'), 'OLD');
    writeFileSync(join(job.workDir, 'inputs/keep-me.txt'), 'KEEP');
    const upRes = await fetch(`${h.baseUrl}/api/jobs/${job.id}/upload?role=ref_audio&filename=voice.wav`, {
      method: 'POST',
      body: Buffer.from('NEW_WAV'),
    });
    expect(upRes.status).toBe(200);
    expect(existsSync(join(job.workDir, 'inputs/cloned-preview-deadbeef01234567.wav'))).toBe(false);
    expect(existsSync(join(job.workDir, 'inputs/cloned-preview-deadbeef01234567.txt'))).toBe(false);
    expect(existsSync(join(job.workDir, 'inputs/cloned-preview-deadbeef01234567.wav.maas-job.json'))).toBe(false);
    expect(existsSync(join(job.workDir, 'inputs/cloned-preview.wav'))).toBe(false);
    expect(existsSync(join(job.workDir, 'inputs/keep-me.txt'))).toBe(true);

    // Partial split windows inverted against runtime defaults (1.5 / 5.2) must return 400
    for (const badShot of [
      { id: 'b1', kind: 'broll', seconds: 4, aspect: '16:9', prompt: 'p', splitStartSec: 6 },
      { id: 'b2', kind: 'broll', seconds: 4, aspect: '16:9', prompt: 'p', splitEndSec: 1 },
    ]) {
      const badRes = await fetch(`${h.baseUrl}/api/jobs/${job.id}/plan`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          plan: {
            ...basePlan,
            hasSplitScreen: true,
            shots: [...basePlan.shots, badShot],
          },
        }),
      });
      expect(badRes.status, JSON.stringify(badShot)).toBe(400);
    }
  });

  it('auto-binds first-time person_image upload to the first empty person layer in recipe', async () => {
    const { createRecipeForPreset } = await import('../../shared/recipe.ts');
    const h = await startHarness();
    const created = (await (
      await fetch(`${h.baseUrl}/api/jobs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          title: 'Auto-bind person layer',
          anchorStrategy: 'source_edit',
          editTarget: 'person',
          voiceMode: 'native_host',
          recipe: createRecipeForPreset('portrait_and_product'),
        }),
      })
    ).json()) as { job: { id: string } };

    const up = (await (
      await fetch(`${h.baseUrl}/api/jobs/${created.job.id}/upload?role=person_image&filename=face.png`, {
        method: 'POST',
        body: Buffer.from('PNG_DATA'),
      })
    ).json()) as {
      asset: { id: string };
      job: { recipe?: { layers: Array<{ id: string; refAssetIds: string[] }> } };
    };
    expect(up.job.recipe?.layers.find((l) => l.id === 'layer-person-1')?.refAssetIds).toEqual([up.asset.id]);
    expect(up.job.recipe?.layers.find((l) => l.id === 'layer-product-1')?.refAssetIds).toEqual([]);
  });

  it('[Batch 4][P1-24] clears stale shotPolicies only when ref_video is replaced, preserving them on unrelated uploads', async () => {
    const { createRecipeForPreset } = await import('../../shared/recipe.ts');
    const h = await startHarness({ withDecoder: true });
    const recipe = createRecipeForPreset('portrait_swap');
    recipe.captionErase.boxes = [];
    recipe.shotPolicies = [
      { shotIndex: 0, policy: 'keep_original' },
      { shotIndex: 1, policy: 'local_edit' },
    ];
    const created = (await (
      await fetch(`${h.baseUrl}/api/jobs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          title: 'Shot policies ref_video replace',
          anchorStrategy: 'source_edit',
          editTarget: 'person',
          voiceMode: 'native_host',
          recipe,
        }),
      })
    ).json()) as { job: { id: string } };
    const jobId = created.job.id;

    // Seed unrelated asset uploads first -> shotPolicies MUST survive
    const imgUp = await fetch(`${h.baseUrl}/api/jobs/${jobId}/upload?role=person_image&filename=face.png`, {
      method: 'POST',
      body: Buffer.from('PNG_DATA'),
    });
    expect(imgUp.status).toBe(200);
    expect(h.db.getJob(jobId)?.recipe?.shotPolicies).toEqual(recipe.shotPolicies);

    const brollUp = await fetch(`${h.baseUrl}/api/jobs/${jobId}/upload?role=broll_video&filename=broll.mp4`, {
      method: 'POST',
      body: Buffer.from('BROLL_DATA'),
    });
    expect(brollUp.status).toBe(200);
    expect(h.db.getJob(jobId)?.recipe?.shotPolicies).toEqual(recipe.shotPolicies);

    const audioUp = await fetch(`${h.baseUrl}/api/jobs/${jobId}/upload?role=ref_audio&filename=voice.wav`, {
      method: 'POST',
      body: Buffer.from('WAV_DATA'),
    });
    expect(audioUp.status).toBe(200);
    expect(h.db.getJob(jobId)?.recipe?.shotPolicies).toEqual(recipe.shotPolicies);

    // Seed plan/estimate/result + boxes to verify full invalidation on ref_video replacement
    const withBoxes = structuredClone(h.db.getJob(jobId)!.recipe!);
    withBoxes.captionErase.boxes = [
      { id: 'c1', role: 'caption', startFrame: 0, endFrame: 12, rect: [0.1, 0.8, 0.8, 0.1], text: 'hi', erase: true },
    ];
    h.db.updateJob(jobId, {
      recipe: withBoxes,
      status: 'awaiting_confirm',
      stage: 'plan',
      plan: {
        planVersion: 'v-old',
        referenceDurationSec: 5,
        shotCount: 2,
        hasSplitScreen: false,
        beats: [],
        anchorPrompt: '',
        shots: [{ id: 's1', kind: 'host_talk', seconds: 5, aspect: '9:16', prompt: 'p' }],
      },
      estimate: { currency: 'CNY', totalCny: 1, omittedCosts: [], items: [] },
      result: { outputMp4Url: '/old.mp4' },
    });

    const refUp = await fetch(`${h.baseUrl}/api/jobs/${jobId}/upload?role=ref_video&filename=new-ref.mp4`, {
      method: 'POST',
      body: Buffer.from('NEW_REF_VIDEO'),
    });
    expect(refUp.status).toBe(200);
    const refJson = (await refUp.json()) as {
      job: {
        status: string;
        stage: string;
        plan: unknown;
        estimate: unknown;
        result: unknown;
        recipe?: { shotPolicies?: unknown; captionErase: { boxes: unknown[] } };
      };
    };
    expect(refJson.job.recipe?.shotPolicies).toBeUndefined();
    expect(refJson.job.recipe?.captionErase.boxes).toEqual([]);
    expect(refJson.job.plan).toBeNull();
    expect(refJson.job.estimate).toBeNull();
    expect(refJson.job.result).toBeNull();
    expect(refJson.job.status).toBe('draft');
    expect(refJson.job.stage).toBe('upload');
    expect(h.db.getJob(jobId)?.recipe?.shotPolicies).toBeUndefined();
  });

  it('[Batch 4][P1-25] clears final deliverables and reverts completed status when captionErase boxes change', async () => {
    const { createRecipeForPreset } = await import('../../shared/recipe.ts');
    const { sourceEditPlan } = await import('../source-edit.ts');
    const { selectionContext } = await import('../../shared/types.ts');
    const h = await startHarness();
    const recipe = createRecipeForPreset('portrait_swap');
    recipe.captionErase.enabled = true;
    recipe.captionErase.boxes = [
      { id: 'cue-1', role: 'caption', startFrame: 0, endFrame: 12, rect: [0.1, 0.8, 0.8, 0.1], text: 'hi', erase: true },
    ];
    const created = (await (
      await fetch(`${h.baseUrl}/api/jobs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          title: 'Caption erase completed invalidation',
          anchorStrategy: 'source_edit',
          editTarget: 'person',
          voiceMode: 'native_host',
          recipe,
        }),
      })
    ).json()) as { job: { id: string; workDir: string } };
    const jobId = created.job.id;
    const workDir = created.job.workDir;
    mkdirSync(join(workDir, 'inputs'), { recursive: true });
    mkdirSync(join(workDir, 'project/out'), { recursive: true });
    mkdirSync(join(workDir, 'project/.studio/exports'), { recursive: true });
    writeFileSync(join(workDir, 'inputs/ref-clip.mp4'), 'orig-clip');
    writeFileSync(join(workDir, 'inputs/ref-clip-clean.mp4'), 'clean-clip');
    writeFileSync(join(workDir, 'inputs/ref-clip-clean.key'), '{"key":"k1"}');
    writeFileSync(join(workDir, 'inputs/person_image.png'), 'face-bytes');
    writeFileSync(join(workDir, 'project/out/final.mp4'), 'stale-final');
    writeFileSync(join(workDir, 'project/out.mp4'), 'stale-studio-out');
    writeFileSync(join(workDir, 'project/.studio/exports/exp-1.mp4'), 'stale-export');

    h.db.upsertAsset({
      id: 'ref_clip',
      jobId,
      role: 'ref_clip',
      filename: 'ref-clip.mp4',
      relPath: 'inputs/ref-clip.mp4',
      mime: 'video/mp4',
      sizeBytes: 9,
    });
    h.db.upsertAsset({
      id: 'person_image',
      jobId,
      role: 'person_image',
      filename: 'person_image.png',
      relPath: 'inputs/person_image.png',
      mime: 'image/png',
      sizeBytes: 10,
    });
    h.db.upsertAsset({
      id: 'final-asset-1',
      jobId,
      role: 'final_mp4',
      filename: 'final.mp4',
      relPath: 'project/out/final.mp4',
      mime: 'video/mp4',
      sizeBytes: 11,
    });
    recipe.layers[0]!.refAssetIds = ['person_image'];
    const editing = h.db.updateJob(jobId, { recipe })!;
    const plan = sourceEditPlan(editing, 6, 2, 576, 1024, '9:16');
    const completed = h.db.updateJob(jobId, {
      plan,
      status: 'completed',
      stage: 'done',
      errorMessage: 'stale error',
      result: {
        outputMp4Url: '/api/jobs/old/final.mp4',
        reviewSheetUrl: '/api/jobs/old/review.png',
        quality: { status: 'accepted', issues: [], reasons: [] } as never,
        studioExportAvailable: true,
        studioModifiedAt: '2026-12-30T00:00:00Z',
      },
    })!;

    const nextRecipe = structuredClone(recipe);
    nextRecipe.captionErase.boxes[0]!.erase = false;
    const res = await fetch(`${h.baseUrl}/api/jobs/${jobId}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        recipe: nextRecipe,
        selectionContext: selectionContext(completed),
      }),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      job: {
        status: string;
        stage: string;
        errorMessage: string | null;
        result: Record<string, unknown> | null;
      };
    };
    expect(existsSync(join(workDir, 'project/out/final.mp4'))).toBe(false);
    expect(existsSync(join(workDir, 'project/out.mp4'))).toBe(false);
    expect(existsSync(join(workDir, 'project/.studio/exports'))).toBe(false);
    expect(existsSync(join(workDir, 'inputs/ref-clip-clean.mp4'))).toBe(false);
    expect(existsSync(join(workDir, 'inputs/ref-clip-clean.key'))).toBe(false);
    expect(h.db.getAssetByRole(jobId, 'final_mp4')).toBeNull();
    expect(json.job.status).toBe('awaiting_confirm');
    expect(json.job.stage).toBe('plan');
    expect(json.job.errorMessage).toBeNull();
    expect(json.job.result?.outputMp4Url).toBeUndefined();
    expect(json.job.result?.reviewSheetUrl).toBeUndefined();
    expect(json.job.result?.quality).toBeUndefined();
    expect(json.job.result?.studioExportAvailable).toBeUndefined();
    expect(json.job.result?.studioModifiedAt).toBeUndefined();
  });

  it('[Batch 4][P1-28] rejects stale or malformed selectionContext on recipe-only PATCH with 409', async () => {
    const { createRecipeForPreset } = await import('../../shared/recipe.ts');
    const { selectionContext } = await import('../../shared/types.ts');
    const h = await startHarness();
    const recipe = createRecipeForPreset('portrait_and_product');
    const created = (await (
      await fetch(`${h.baseUrl}/api/jobs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          title: 'Multi-layer optimistic concurrency',
          anchorStrategy: 'source_edit',
          editTarget: 'person',
          voiceMode: 'native_host',
          recipe,
        }),
      })
    ).json()) as { job: { id: string } };
    const jobId = created.job.id;
    const basePlan = {
      planVersion: 'v1',
      referenceDurationSec: 5,
      shotCount: 1,
      hasSplitScreen: false,
      beats: [],
      anchorPrompt: '',
      shots: [{ id: 's1', kind: 'host_talk' as const, seconds: 5, aspect: '9:16', prompt: 'p' }],
    };
    const initial = h.db.updateJob(jobId, { plan: basePlan })!;
    const staleCtx = selectionContext(initial);
    const current = h.db.updateJob(jobId, { plan: { ...basePlan, planVersion: 'v2' } })!;

    const nextRecipe = structuredClone(recipe);
    nextRecipe.conflictPolicy = 'source_wins';
    for (const badCtx of [staleCtx, null, '']) {
      const staleRes = await fetch(`${h.baseUrl}/api/jobs/${jobId}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ recipe: nextRecipe, selectionContext: badCtx }),
      });
      expect(staleRes.status).toBe(409);
    }
    expect(h.db.getJob(jobId)?.recipe?.conflictPolicy).toBe(recipe.conflictPolicy);
    expect(h.db.getJob(jobId)?.plan?.planVersion).toBe('v2');

    const okRes = await fetch(`${h.baseUrl}/api/jobs/${jobId}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ recipe: nextRecipe, selectionContext: selectionContext(current) }),
    });
    expect(okRes.status).toBe(200);
    const okJson = (await okRes.json()) as { job: { recipe?: { conflictPolicy?: string } } };
    expect(okJson.job.recipe?.conflictPolicy).toBe('source_wins');
  });

  it('[P0] passes effectiveSourceClipRel (clean vs original) to studioPool.open', async () => {
    const { createRecipeForPreset } = await import('../../shared/recipe.ts');
    const h = await startHarness();
    const openSpy = vi.spyOn(h.studioPool, 'open').mockImplementation(async (opts) => ({
      jobId: opts.jobId,
      url: 'http://127.0.0.1:41234',
      port: 41234,
    }));

    const recipe = createRecipeForPreset('portrait_swap');
    recipe.captionErase.enabled = true;
    const { job } = (await (
      await fetch(`${h.baseUrl}/api/jobs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Studio clean ref', anchorStrategy: 'source_edit', recipe }),
      })
    ).json()) as { job: { id: string; workDir: string } };
    mkdirSync(join(job.workDir, 'project'), { recursive: true });
    mkdirSync(join(job.workDir, 'inputs'), { recursive: true });
    writeFileSync(join(job.workDir, 'project/video.json'), '{}');
    writeFileSync(join(job.workDir, 'inputs/ref-clip.mp4'), 'orig');
    writeFileSync(join(job.workDir, 'inputs/ref-clip-clean.mp4'), 'clean');

    const resClean = await fetch(`${h.baseUrl}/api/jobs/${job.id}/studio`, { method: 'POST' });
    expect(resClean.status).toBe(200);
    expect(openSpy.mock.calls[0]?.[0].referencePath).toBe(join(job.workDir, 'inputs/ref-clip-clean.mp4'));

    // Empty clean clip falls back to inputs/ref-clip.mp4
    writeFileSync(join(job.workDir, 'inputs/ref-clip-clean.mp4'), '');
    const resFallbackEmpty = await fetch(`${h.baseUrl}/api/jobs/${job.id}/studio`, { method: 'POST' });
    expect(resFallbackEmpty.status).toBe(200);
    expect(openSpy.mock.calls[1]?.[0].referencePath).toBe(join(job.workDir, 'inputs/ref-clip.mp4'));

    // Disabled captionErase uses inputs/ref-clip.mp4 even when clean clip is non-empty
    writeFileSync(join(job.workDir, 'inputs/ref-clip-clean.mp4'), 'clean');
    const disabledRecipe = structuredClone(recipe);
    disabledRecipe.captionErase.enabled = false;
    h.db.updateJob(job.id, { recipe: disabledRecipe });
    const resDisabled = await fetch(`${h.baseUrl}/api/jobs/${job.id}/studio`, { method: 'POST' });
    expect(resDisabled.status).toBe(200);
    expect(openSpy.mock.calls[2]?.[0].referencePath).toBe(join(job.workDir, 'inputs/ref-clip.mp4'));
    openSpy.mockRestore();
  });

  it('[P0] rejects redoLayerIds on single-window joint_single_call in edit-preflight and produce without mutating job or queue, while preserving layered_mux and hybrid-window redo', async () => {
    const { createRecipeForPreset } = await import('../../shared/recipe.ts');
    const { sourceEditPlan } = await import('../source-edit.ts');
    const h = await startHarness({
      withReadyTools: true,
      env: {
        MAAS_BASE_URL: 'https://maas.example',
        MAAS_API_KEY: 'sk-test-joint-redo',
        MAAS_VIDEO_MODEL: 'demo-video',
      },
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.endsWith('/models')) {
          return Response.json({
            data: [
              {
                id: 'demo-video',
                input_modalities: ['text', 'image', 'video'],
                output_modality: 'video',
                available: true,
                supports_video_edit: true,
                supports_real_person_assets: true,
                min_duration_sec: 4,
                max_duration_sec: 15,
                supported_resolutions: ['480P', '720P', '1080P'],
              },
            ],
          });
        }
        if (u.endsWith('/integration-profile')) {
          return Response.json({
            data: { model_name: 'demo-video', profile_revision: 'v1', scenarios: [], parameters: {}, media_limits: {} },
          });
        }
        if (u.endsWith('/generations/preflight')) {
          return Response.json({
            data: {
              model_name: 'demo-video',
              profile_revision: 'v1',
              quote_id: 'q-test',
              currency: 'CNY',
              estimated_cost_amount: '1',
              reserve_amount: '2',
              expires_at: new Date(Date.now() + 60_000).toISOString(),
            },
          });
        }
        return Response.json({ data: {} });
      },
    });
    const setupMultiLayer = async (title: string, strategy: 'joint_single_call' | 'layered_mux', durationSec: number) => {
      const recipe = createRecipeForPreset('portrait_and_product');
      const { job } = (await (
        await fetch(`${h.baseUrl}/api/jobs`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            title,
            anchorStrategy: 'source_edit',
            editTarget: 'person',
            voiceMode: 'native_host',
            recipe,
          }),
        })
      ).json()) as { job: { id: string; workDir: string } };
      mkdirSync(join(job.workDir, 'inputs'), { recursive: true });
      writeFileSync(join(job.workDir, 'inputs/ref-clip.mp4'), 'clip-bytes');
      writeFileSync(join(job.workDir, 'inputs/person.png'), 'person-bytes');
      writeFileSync(join(job.workDir, 'inputs/product.png'), 'product-bytes');
      const refClipAssetId = `${job.id}-ref-clip`;
      const personAssetId = `${job.id}-person-img`;
      const productAssetId = `${job.id}-product-img`;
      h.db.upsertAsset({
        id: refClipAssetId,
        jobId: job.id,
        role: 'ref_clip',
        filename: 'ref-clip.mp4',
        relPath: 'inputs/ref-clip.mp4',
        mime: 'video/mp4',
        sizeBytes: 10,
      });
      h.db.upsertAsset({
        id: personAssetId,
        jobId: job.id,
        role: 'person_image',
        filename: 'person.png',
        relPath: 'inputs/person.png',
        mime: 'image/png',
        sizeBytes: 12,
      });
      h.db.upsertAsset({
        id: productAssetId,
        jobId: job.id,
        role: 'layer_ref_image',
        filename: 'product.png',
        relPath: 'inputs/product.png',
        mime: 'image/png',
        sizeBytes: 13,
      });
      recipe.layers[0]!.refAssetIds = [personAssetId];
      recipe.layers[1]!.refAssetIds = [productAssetId];
      const editing = h.db.updateJob(job.id, {
        recipe,
        trimStartSec: 0,
        trimEndSec: durationSec,
        models: { ...h.db.getJob(job.id)!.models, video: 'demo-video' },
      })!;
      const plan = sourceEditPlan(editing, durationSec, 2, 576, 1024, '9:16');
      plan.layerStrategyResolved = strategy;
      if (strategy === 'layered_mux') {
        plan.layerPrompts = {
          [recipe.layers[0]!.id]: 'replace person',
          [recipe.layers[1]!.id]: 'replace product',
        };
      }
      if (durationSec > 15) {
        plan.editShotSpans = [
          { shotIndex: 0, fromSec: 0, toSec: 10 },
          { shotIndex: 1, fromSec: 10, toSec: durationSec },
        ];
      }
      const saved = h.db.updateJob(job.id, {
        plan,
        status: 'awaiting_confirm',
        stage: 'plan',
      })!;
      const payload = {
        confirmSourceEdit: true,
        confirmClips: true,
        planVersion: plan.planVersion,
        confirmedPlan: plan,
        confirmedQuote: productionQuoteKey(saved, h.configStore.getResolved()),
      };
      return { job: saved, recipe, payload };
    };

    const enqueueSpy = vi.spyOn(h.queue, 'enqueue');

    // (a) Single-window joint_single_call MUST reject redoLayerIds on both edit-preflight and produce with HTTP 400
    const singleJoint = await setupMultiLayer('Single joint', 'joint_single_call', 6);
    const layerId = singleJoint.recipe.layers[0]!.id;
    for (const ep of ['edit-preflight', 'produce'] as const) {
      const res = await fetch(`${h.baseUrl}/api/jobs/${singleJoint.job.id}/${ep}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...singleJoint.payload, redoLayerIds: [layerId] }),
      });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toContain('联合单次生成模式不支持按单层重做');
    }
    expect(enqueueSpy).not.toHaveBeenCalled();
    expect(h.db.getJob(singleJoint.job.id)?.status).toBe('awaiting_confirm');
    expect(h.db.getJob(singleJoint.job.id)?.stage).toBe('plan');
    expect(h.queue.isBusy(singleJoint.job.id)).toBe(false);

    // (b) Single-window layered_mux per-layer redo is NOT blocked by the guard
    const singleLayered = await setupMultiLayer('Single layered', 'layered_mux', 6);
    const layeredRes = await fetch(`${h.baseUrl}/api/jobs/${singleLayered.job.id}/edit-preflight`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...singleLayered.payload, redoLayerIds: [singleLayered.recipe.layers[0]!.id] }),
    });
    const layeredBody = await layeredRes.text();
    expect(layeredRes.status, layeredBody).toBe(409);
    expect(layeredBody).not.toContain('联合单次生成模式不支持按单层重做');
    expect(layeredBody).toContain('缺少跟踪轨迹');

    // (c) Hybrid-window joint_single_call billable unit redo ('win-1') is NOT blocked by the guard
    const hybridJoint = await setupMultiLayer('Hybrid joint', 'joint_single_call', 20);
    const hybridRes = await fetch(`${h.baseUrl}/api/jobs/${hybridJoint.job.id}/edit-preflight`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...hybridJoint.payload, redoLayerIds: ['win-1'] }),
    });
    const hybridBody = await hybridRes.text();
    expect(hybridRes.status, hybridBody).toBe(409);
    expect(hybridBody).not.toContain('联合单次生成模式不支持按单层重做');
    expect(hybridBody).toContain('切分编辑窗口失败');
    enqueueSpy.mockRestore();
  });
});
