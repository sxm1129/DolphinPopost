import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRecipeForPreset } from '../../shared/recipe.ts';
import type { JobAsset, JobPlan, JobRecord } from '../../shared/types.ts';
import { ConfigStore } from '../config.ts';
import { WorkbenchDb } from '../db.ts';
import { JobEventHub } from '../event-hub.ts';
import { ReplicationPipeline } from '../pipeline.ts';
import { JobQueue } from '../queue.ts';
import { createRequestHandler } from '../router.ts';
import { StudioProcessPool } from '../studio-pool.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const SAMPLE_PLAN: JobPlan = {
  referenceDurationSec: 5,
  aspect: '9:16',
  shotCount: 1,
  hasSplitScreen: false,
  anchorPrompt: 'Clean portrait anchor prompt',
  shots: [{ id: 'shot-1', kind: 'host_talk', seconds: 5, aspect: '9:16', prompt: 'Host' }],
  beats: [{ index: 0, startSec: 0, endSec: 5, originalText: 'old', newText: 'new' }],
};

async function startServer() {
  const root = mkdtempSync(join(tmpdir(), 'wb-ref-audio-del-'));
  dirs.push(root);
  const repoRoot = join(root, 'repo');
  mkdirSync(join(repoRoot, 'skills/popost/dist'), { recursive: true });
  mkdirSync(join(repoRoot, 'packages/workbench/tools'), { recursive: true });
  writeFileSync(
    join(repoRoot, 'skills/popost/dist/cli.js'),
    'console.log(JSON.stringify({ ok: true, browser: true, ffmpeg: "ffmpeg" }));\n',
  );
  writeFileSync(join(repoRoot, 'packages/workbench/tools/render_cta_card.py'), '');

  const configStore = new ConfigStore({
    workbenchHome: join(root, 'wb'),
    repoRoot,
    env: {
      HOME: join(root, 'home'),
      MAAS_BASE_URL: 'https://maas.example/v1',
      MAAS_API_KEY: 'sk-ref-audio-test',
      POPOST_FFMPEG: 'ffmpeg',
    },
  });
  const db = new WorkbenchDb(':memory:');
  const hub = new JobEventHub();
  const queue = new JobQueue(1);
  const studioPool = new StudioProcessPool(60_000, 5000);
  const pipeline = new ReplicationPipeline({ db, configStore, hub });
  const server = createServer(
    createRequestHandler({
      db,
      configStore,
      hub,
      pipeline,
      queue,
      studioPool,
    }),
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const close = async () => {
    hub.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await studioPool.closeAllAndWait(2000);
    db.close();
  };
  return { base, db, studioPool, close };
}

async function createJob(base: string, body: Record<string, unknown> = {}): Promise<JobRecord> {
  const res = await fetch(`${base}/api/jobs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { job: JobRecord }).job;
}

describe('DELETE /api/jobs/:id/assets/:assetId for ref_audio', () => {
  it('closes Studio, deletes ref_audio and derived audio/final outputs, clears refAudioText, preserves plan and anchor_image', async () => {
    const ctx = await startServer();
    try {
      const closeSpy = vi.spyOn(ctx.studioPool, 'closeJobAndWait');
      const job = await createJob(ctx.base, {
        voiceMode: 'clone_narration',
        refAudioText: '你好，这是一段参考干声原话',
      });

      const uploadRes = await fetch(
        `${ctx.base}/api/jobs/${job.id}/upload?role=ref_audio&filename=sample.wav`,
        { method: 'POST', body: Buffer.from('RIFF-WAVE-DATA') },
      );
      expect(uploadRes.status).toBe(200);
      const { asset: refAudio } = (await uploadRes.json()) as { asset: JobAsset };
      const refAudioAbs = join(job.workDir, refAudio.relPath);
      expect(existsSync(refAudioAbs)).toBe(true);

      // Seed anchor_image, cloned_preview, custom dub_target, voice_track, final_mp4, and plan
      const anchorRel = 'project/assets/host-anchor.png';
      const previewRel = 'inputs/cloned-preview.wav';
      const dubRel = 'inputs/custom-dub.wav';
      const voiceTrackRel = 'project/assets/voice-track.wav';
      const finalRel = 'project/out/final.mp4';
      for (const rel of [anchorRel, previewRel, dubRel, voiceTrackRel, finalRel]) {
        const abs = join(job.workDir, rel);
        mkdirSync(join(abs, '..'), { recursive: true });
        writeFileSync(abs, `mock-${rel}`);
      }
      const anchorAsset = ctx.db.upsertAsset({
        id: 'asset-anchor-1',
        jobId: job.id,
        role: 'anchor_image',
        filename: 'host-anchor.png',
        relPath: anchorRel,
        mime: 'image/png',
        sizeBytes: 10,
      });
      ctx.db.upsertAsset({
        id: 'asset-preview-1',
        jobId: job.id,
        role: 'cloned_preview',
        filename: 'cloned-preview.wav',
        relPath: previewRel,
        mime: 'audio/wav',
        sizeBytes: 10,
      });
      ctx.db.upsertAsset({
        id: 'asset-dub-1',
        jobId: job.id,
        role: 'dub_target',
        filename: 'custom-dub.wav',
        relPath: dubRel,
        mime: 'audio/wav',
        sizeBytes: 10,
      });
      ctx.db.upsertAsset({
        id: 'asset-voice-1',
        jobId: job.id,
        role: 'voice_track',
        filename: 'voice-track.wav',
        relPath: voiceTrackRel,
        mime: 'audio/wav',
        sizeBytes: 10,
      });
      ctx.db.upsertAsset({
        id: 'asset-final-1',
        jobId: job.id,
        role: 'final_mp4',
        filename: 'final.mp4',
        relPath: finalRel,
        mime: 'video/mp4',
        sizeBytes: 10,
      });
      ctx.db.updateJob(job.id, {
        status: 'completed',
        stage: 'done',
        plan: SAMPLE_PLAN,
        result: {
          anchorImageUrl: `/api/jobs/${job.id}/files/${anchorRel}`,
          previewWavUrl: `/api/jobs/${job.id}/files/${previewRel}`,
          clonedWavUrl: `/api/jobs/${job.id}/files/${previewRel}`,
          dubTargetUrl: `/api/jobs/${job.id}/files/${dubRel}`,
          outputMp4Url: `/api/jobs/${job.id}/files/${finalRel}`,
          renderedVoiceMode: 'clone_narration',
        },
      });

      const delRes = await fetch(`${ctx.base}/api/jobs/${job.id}/assets/${refAudio.id}`, {
        method: 'DELETE',
      });
      expect(delRes.status).toBe(200);
      const { job: updated } = (await delRes.json()) as { job: JobRecord };

      expect(closeSpy).toHaveBeenCalledWith(job.id);
      expect(existsSync(refAudioAbs)).toBe(false);
      expect(existsSync(join(job.workDir, previewRel))).toBe(false);
      expect(existsSync(join(job.workDir, dubRel))).toBe(false);
      expect(existsSync(join(job.workDir, voiceTrackRel))).toBe(false);
      expect(existsSync(join(job.workDir, finalRel))).toBe(false);

      expect(ctx.db.getAssetByRole(job.id, 'ref_audio')).toBeNull();
      expect(ctx.db.getAssetByRole(job.id, 'cloned_preview')).toBeNull();
      expect(ctx.db.getAssetByRole(job.id, 'dub_target')).toBeNull();
      expect(ctx.db.getAssetByRole(job.id, 'voice_track')).toBeNull();
      expect(ctx.db.getAssetByRole(job.id, 'final_mp4')).toBeNull();

      expect(updated.refAudioText).toBe('');
      expect(updated.voiceMode).toBe('clone_narration');
      expect(updated.status).toBe('awaiting_confirm');
      expect(updated.stage).toBe('plan');
      expect(updated.result?.previewWavUrl).toBeUndefined();
      expect(updated.result?.clonedWavUrl).toBeUndefined();
      expect(updated.result?.dubTargetUrl).toBeUndefined();
      expect(updated.result?.outputMp4Url).toBeUndefined();
      expect(updated.result?.renderedVoiceMode).toBeUndefined();

      // Anchor image and plan remain intact
      expect(updated.plan).toEqual(SAMPLE_PLAN);
      expect(updated.result?.anchorImageUrl).toBe(`/api/jobs/${job.id}/files/${anchorRel}`);
      expect(ctx.db.getAssetByRole(job.id, 'anchor_image')?.id).toBe(anchorAsset.id);
      expect(existsSync(join(job.workDir, anchorRel))).toBe(true);

      // Job stays editable and switching voiceMode to native_host works cleanly
      const patchRes = await fetch(`${ctx.base}/api/jobs/${job.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ voiceMode: 'native_host' }),
      });
      expect(patchRes.status).toBe(200);
      expect(((await patchRes.json()) as { job: JobRecord }).job.voiceMode).toBe('native_host');
    } finally {
      await ctx.close();
    }
  });

  it('keeps non-deletable roles rejected with 404 and leaves them intact', async () => {
    const ctx = await startServer();
    try {
      const job = await createJob(ctx.base);
      const refVideoRel = 'inputs/ref_video.mp4';
      const personRel = 'inputs/person_image.png';
      mkdirSync(join(job.workDir, 'inputs'), { recursive: true });
      writeFileSync(join(job.workDir, refVideoRel), 'mp4');
      writeFileSync(join(job.workDir, personRel), 'png');

      const refVideo = ctx.db.upsertAsset({
        id: 'asset-ref-video-1',
        jobId: job.id,
        role: 'ref_video',
        filename: 'ref.mp4',
        relPath: refVideoRel,
        mime: 'video/mp4',
        sizeBytes: 3,
      });
      const personAsset = ctx.db.upsertAsset({
        id: 'asset-person-1',
        jobId: job.id,
        role: 'person_image',
        filename: 'person.png',
        relPath: personRel,
        mime: 'image/png',
        sizeBytes: 3,
      });

      const delVideo = await fetch(`${ctx.base}/api/jobs/${job.id}/assets/${refVideo.id}`, {
        method: 'DELETE',
      });
      expect(delVideo.status).toBe(404);
      expect(ctx.db.getAssetByRole(job.id, 'ref_video')?.id).toBe(refVideo.id);
      expect(existsSync(join(job.workDir, refVideoRel))).toBe(true);

      const delPerson = await fetch(`${ctx.base}/api/jobs/${job.id}/assets/${personAsset.id}`, {
        method: 'DELETE',
      });
      expect(delPerson.status).toBe(404);
      expect(ctx.db.getAssetByRole(job.id, 'person_image')?.id).toBe(personAsset.id);
      expect(existsSync(join(job.workDir, personRel))).toBe(true);
    } finally {
      await ctx.close();
    }
  });

  it('skips closing Studio on a draft job with no audio/video outputs, clears refAudioText, preserves recipe refs, and reports missing ref_audio on analyze', async () => {
    const ctx = await startServer();
    try {
      const closeSpy = vi.spyOn(ctx.studioPool, 'closeJobAndWait');
      const recipe = createRecipeForPreset('overseas_dub');
      recipe.audioMix.mode = 'custom_bgm';
      const job = await createJob(ctx.base, {
        voiceMode: 'clone_narration',
        refAudioText: '旧参考文案',
      });
      const bgmRel = 'inputs/bgm/track.wav';
      const refVideoRel = 'inputs/ref_video.mp4';
      mkdirSync(join(job.workDir, 'inputs/bgm'), { recursive: true });
      writeFileSync(join(job.workDir, bgmRel), 'bgm');
      writeFileSync(join(job.workDir, refVideoRel), 'mp4');
      ctx.db.upsertAsset({
        id: 'asset-ref-video-2',
        jobId: job.id,
        role: 'ref_video',
        filename: 'ref.mp4',
        relPath: refVideoRel,
        mime: 'video/mp4',
        sizeBytes: 3,
      });
      const bgmAsset = ctx.db.upsertAsset({
        id: 'asset-bgm-1',
        jobId: job.id,
        role: 'bgm_audio',
        filename: 'track.wav',
        relPath: bgmRel,
        mime: 'audio/wav',
        sizeBytes: 3,
      });
      recipe.audioMix.customBgmAssetId = bgmAsset.id;
      ctx.db.updateJob(job.id, { recipe, result: { renderedVoiceMode: 'clone_narration' } });

      const uploadRes = await fetch(
        `${ctx.base}/api/jobs/${job.id}/upload?role=ref_audio&filename=draft.wav`,
        { method: 'POST', body: Buffer.from('WAV') },
      );
      expect(uploadRes.status).toBe(200);
      const { asset: refAudio } = (await uploadRes.json()) as { asset: JobAsset };

      const delRes = await fetch(`${ctx.base}/api/jobs/${job.id}/assets/${refAudio.id}`, {
        method: 'DELETE',
      });
      expect(delRes.status).toBe(200);
      const { job: updated } = (await delRes.json()) as { job: JobRecord };

      expect(closeSpy).not.toHaveBeenCalled();
      expect(updated.refAudioText).toBe('');
      expect(updated.voiceMode).toBe('clone_narration');
      expect(updated.result?.renderedVoiceMode).toBeUndefined();
      expect(updated.recipe?.audioMix.customBgmAssetId).toBe(bgmAsset.id);
      expect(existsSync(join(job.workDir, refAudio.relPath))).toBe(false);

      const analyzeRes = await fetch(`${ctx.base}/api/jobs/${job.id}/analyze`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      expect(analyzeRes.status).toBe(400);
      const analyzeBody = (await analyzeRes.json()) as { error?: string };
      expect(analyzeBody.error).toContain('参考声音');
    } finally {
      await ctx.close();
    }
  });
});
