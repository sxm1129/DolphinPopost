import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { JobRecord } from '../../shared/types.ts';
import { ConfigStore } from '../config.ts';
import { WorkbenchDb } from '../db.ts';
import { JobEventHub } from '../event-hub.ts';
import { ReplicationPipeline } from '../pipeline.ts';
import { JobQueue } from '../queue.ts';
import { createRequestHandler } from '../router.ts';
import { StudioProcessPool } from '../studio-pool.ts';

it('protects unsynced Studio edits made after and during an export, then accepts a fresh snapshot', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-studio-sync-'));
  const configStore = new ConfigStore({ workbenchHome: dir, env: { HOME: dir, POPOST_FFMPEG: 'no-ffmpeg-test' } });
  const db = new WorkbenchDb(':memory:');
  const hub = new JobEventHub();
  const server = createServer(createRequestHandler({
    db, configStore, hub, pipeline: new ReplicationPipeline({ db, configStore, hub }),
    queue: new JobQueue(1), studioPool: new StudioProcessPool(60_000, 5000),
  }));
  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const jobs = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/jobs`;
    const created = await fetch(jobs, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    });
    expect(created.status).toBe(201);
    const { job } = await created.json() as { job: JobRecord };
    const url = `${jobs}/${job.id}`;
    const project = join(job.workDir, 'project');
    const final = join(project, 'out/final.mp4');
    const video = join(project, 'video.json');
    const file = join(project, '.studio/exports/edit.mp4');
    const marker = join(project, '.studio/last-export.json');
    mkdirSync(join(project, 'out'), { recursive: true });
    mkdirSync(join(project, '.studio/exports'), { recursive: true });
    writeFileSync(final, 'original');
    writeFileSync(video, '{ "draft": "B" }');
    writeFileSync(file, 'export A');
    const time = Date.now() / 1000 - 20;
    utimesSync(final, time, time);
    utimesSync(file, time + 5, time + 5);
    utimesSync(video, time + 10, time + 10);
    const status = async () => {
      const res = await fetch(url);
      expect(res.status).toBe(200);
      const { job: current } = await res.json() as { job: JobRecord };
      return current.result ?? {};
    };
    const sync = () => fetch(url + '/studio/sync', { method: 'POST' });
    const protectDraft = async () => {
      const result = await status();
      expect(result.studioModifiedAt).toBeTruthy();
      expect(result.studioExportAvailable).toBeFalsy();
      expect((await sync()).status).toBe(409);
      expect(readFileSync(final, 'utf8')).toBe('original');
      expect(db.getAssetByRole(job.id, 'final_mp4')).toBeNull();
      expect((await status()).studioModifiedAt).toBeTruthy();
    };
    await protectDraft();

    const recordExport = (draft: string) => writeFileSync(marker, JSON.stringify({
      state: 'done', file, sourceHash: createHash('sha256').update(JSON.stringify({ draft })).digest('hex'),
    }));
    utimesSync(file, time + 15, time + 15);
    writeFileSync(marker, JSON.stringify({ file: join(project, 'other.mp4'), sourceHash: 'unrelated' }));
    expect((await status()).studioExportAvailable).toBe(true);
    recordExport('A');
    await protectDraft();

    writeFileSync(file, 'export B');
    recordExport('B');
    expect((await status()).studioExportAvailable).toBe(true);
    expect((await sync()).status).toBe(200);
    expect(readFileSync(final, 'utf8')).toBe('export B');
    expect((await status()).studioModifiedAt).toBeUndefined();
  } finally {
    hub.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('replays Wave 2 BGM mix and CTA tail on overseas_dub studio/sync by default and skips when reapplyPostProcessing is false', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-studio-sync-wave2-'));
  const configStore = new ConfigStore({ workbenchHome: dir, env: { HOME: dir, POPOST_FFMPEG: 'no-ffmpeg-test' } });
  const db = new WorkbenchDb(':memory:');
  const hub = new JobEventHub();
  const pipeline = new ReplicationPipeline({ db, configStore, hub });
  const replayCalls: Array<{ mayMix: boolean; shouldAppendCta: boolean; voiceAbs: string | null }> = [];
  const origReplay = pipeline.replayWave2PostProcessing.bind(pipeline);
  pipeline.replayWave2PostProcessing = async (params) => {
    replayCalls.push({ mayMix: params.mayMix, shouldAppendCta: params.shouldAppendCta, voiceAbs: params.voiceAbs });
    // Simulate BGM mix + CTA tail modifying final.mp4 without requiring Python/LaMa/Demucs binaries in unit test
    writeFileSync(params.finalAbs, 'studio-export+bgm+cta');
    const buf = readFileSync(params.finalAbs);
    const st = statSync(params.finalAbs);
    const digest = createHash('sha256').update(buf).digest('hex');
    return {
      audioMixReport: { engine: 'local_demucs', bgmGainDb: -12, duckApplied: true },
      ctaTailSec: 2.5,
      mainArtifactHash: 'main-hash-1',
      finalDurationSec: 8.5,
      fileStamp: [st.size, st.mtimeMs, st.ctimeMs].join('/'),
      artifactHash: digest,
      warnings: [],
    };
  };
  const server = createServer(createRequestHandler({
    db, configStore, hub, pipeline,
    queue: new JobQueue(1), studioPool: new StudioProcessPool(60_000, 5000),
  }));
  try {
    expect(typeof origReplay).toBe('function');
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const created = await fetch(`${base}/api/jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        voiceMode: 'clone_narration',
        recipe: {
          version: 1,
          preset: 'overseas_dub',
          editMode: 'source_edit',
          conflictPolicy: 'z_order',
          layers: [],
          audioMix: { mode: 'replace_voice_keep_bgm', bgmGainDb: -12 },
          captionErase: {
            enabled: true,
            roles: ['subtitle'],
            endCardCta: { enabled: true, title: '立即下单', subtitle: '', durationSec: 2.5 },
          },
          lipSyncMode: 'hint_only',
        },
      }),
    });
    expect(created.status).toBe(201);
    const { job } = await created.json() as { job: JobRecord };
    const project = join(job.workDir, 'project');
    mkdirSync(join(project, 'out'), { recursive: true });
    mkdirSync(join(project, '.studio/exports'), { recursive: true });
    mkdirSync(join(project, 'assets'), { recursive: true });
    writeFileSync(join(project, 'assets/voice.m4a'), 'fake-voice');
    db.upsertAsset({
      id: 'voice-1',
      jobId: job.id,
      role: 'voice_track',
      filename: 'voice.m4a',
      relPath: 'project/assets/voice.m4a',
      mime: 'audio/mp4',
      sizeBytes: 10,
    });
    const finalAbs = join(project, 'out/final.mp4');
    const exportAbs = join(project, '.studio/exports/dub-edit.mp4');
    writeFileSync(finalAbs, 'old-final');
    writeFileSync(exportAbs, 'studio-raw-export');
    const nowSec = Date.now() / 1000 - 10;
    utimesSync(finalAbs, nowSec, nowSec);
    utimesSync(exportAbs, nowSec + 5, nowSec + 5);

    // 1. Default (empty body) -> reapplyPostProcessing defaults to true
    const syncDefault = await fetch(`${base}/api/jobs/${job.id}/studio/sync`, { method: 'POST' });
    expect(syncDefault.status).toBe(200);
    const defaultBody = await syncDefault.json() as {
      job: JobRecord;
      reapplyPostProcessing: boolean;
      postProcessingReapplied: boolean;
    };
    expect(defaultBody.reapplyPostProcessing).toBe(true);
    expect(defaultBody.postProcessingReapplied).toBe(true);
    expect(replayCalls).toHaveLength(1);
    expect(replayCalls[0]!.mayMix).toBe(true);
    expect(replayCalls[0]!.shouldAppendCta).toBe(true);
    expect(readFileSync(finalAbs, 'utf8')).toBe('studio-export+bgm+cta');
    expect(defaultBody.job.result?.audioMixReport).toMatchObject({ engine: 'local_demucs', duckApplied: true });
    expect(defaultBody.job.result?.ctaTailSec).toBe(2.5);
    expect(defaultBody.job.result?.durationSec).toBe(8.5);

    // 2. Explicit reapplyPostProcessing: false -> keeps raw Studio export untouched
    const syncRaw = await fetch(`${base}/api/jobs/${job.id}/studio/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reapplyPostProcessing: false }),
    });
    expect(syncRaw.status).toBe(200);
    const rawBody = await syncRaw.json() as {
      job: JobRecord;
      reapplyPostProcessing: boolean;
      postProcessingReapplied: boolean;
    };
    expect(rawBody.reapplyPostProcessing).toBe(false);
    expect(rawBody.postProcessingReapplied).toBe(false);
    expect(replayCalls).toHaveLength(1);
    expect(readFileSync(finalAbs, 'utf8')).toBe('studio-raw-export');
    expect(rawBody.job.result?.audioMixReport).toBeUndefined();
    expect(rawBody.job.result?.ctaTailSec).toBeUndefined();
  } finally {
    hub.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
