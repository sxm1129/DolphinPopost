import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLayerSpec, createRecipeForPreset } from '../../shared/recipe.ts';
import type { EditTrack, JobPlan, JobRecord } from '../../shared/types.ts';
import { mixVideoAudioWithBgm } from '../audio-separation.ts';
import { detectTools, type ResolvedWorkbenchConfig } from '../config.ts';
import { WorkbenchDb } from '../db.ts';
import { computeDubTargetCacheKey, DUB_TARGET_KEY_REL, DUB_TARGET_REL, resolveInsideRegularFile } from '../dub-audio.ts';
import { EditTickets, checkEditProfile, editGeneratorReqHash, editWireBody } from '../edit-contract.ts';
import { sha256File } from '../file-hash.ts';
import {
  buildHybridExecutionPlan,
  buildHybridUnitPreviewShape,
  executeHybridWindows,
} from '../hybrid-window-orchestrator.ts';
import { muxEdit } from '../instance-guard.ts';
import { muxLayers } from '../layer-edit.ts';
import { resolveJobLipSyncRoute, supportsAudioDrivenFieldGuards } from '../lip-sync-policy.ts';
import { defaultChildRunner, type ChildRunner } from '../pipeline.ts';
import { invalidateJobArtifacts } from '../router-studio-state.ts';
import { editInputKey, sourceEditPlan, sourceEditRequest } from '../source-edit.ts';
import { mixWave2AudioPostRender } from '../wave2-stage-hooks.ts';

const { ffmpegBin: ffmpeg, ffmpegAvailable } = detectTools(join(import.meta.dirname, '../../../..'));
const tmpDirs: string[] = [];
const savedEnv = {
  refImages: process.env.MAAS_VIDEO_REF_IMAGES_FIELD,
  refAudios: process.env.MAAS_VIDEO_REF_AUDIOS_FIELD,
};

function makeTmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function restoreEnv(): void {
  if (savedEnv.refImages === undefined) delete process.env.MAAS_VIDEO_REF_IMAGES_FIELD;
  else process.env.MAAS_VIDEO_REF_IMAGES_FIELD = savedEnv.refImages;
  if (savedEnv.refAudios === undefined) delete process.env.MAAS_VIDEO_REF_AUDIOS_FIELD;
  else process.env.MAAS_VIDEO_REF_AUDIOS_FIELD = savedEnv.refAudios;
}

afterEach(() => {
  restoreEnv();
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

function makeTinyPng(outPath: string): void {
  writeFileSync(
    outPath,
    Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'),
  );
}

function makeToneWav(outPath: string, freqHz: number, durationSec: number): void {
  execFileSync(ffmpeg, [
    '-y', '-v', 'error',
    '-f', 'lavfi', '-i', `sine=frequency=${freqHz}:sample_rate=48000:duration=${durationSec}`,
    '-ar', '48000', '-ac', '2', '-c:a', 'pcm_s16le',
    outPath,
  ]);
}

function makeToneVideo(outPath: string, durationSec: number, opts?: { fps?: number; color?: string; freqHz?: number | null; width?: number; height?: number }): void {
  const fps = opts?.fps ?? 8;
  const color = opts?.color ?? 'black';
  const freq = opts?.freqHz;
  const w = opts?.width ?? 384;
  const h = opts?.height ?? 216;
  const args = [
    '-y', '-v', 'error',
    '-f', 'lavfi', '-i', `color=c=${color}:s=${w}x${h}:r=${fps}:d=${durationSec}`,
    ...(freq === null ? [] : ['-f', 'lavfi', '-i', `sine=frequency=${freq ?? 440}:sample_rate=48000:duration=${durationSec}`]),
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    ...(freq === null ? [] : ['-c:a', 'aac', '-ar', '48000', '-ac', '2', '-shortest']),
    outPath,
  ];
  execFileSync(ffmpeg, args);
}

function estimateDominantFreqHz(mediaPath: string): number {
  const pcm = execFileSync(ffmpeg, [
    '-v', 'error',
    '-i', mediaPath,
    '-vn', '-ac', '1', '-ar', '16000', '-f', 's16le',
    '-t', '0.5',
    'pipe:1',
  ]);
  const sampleCount = Math.floor(pcm.length / 2);
  if (sampleCount < 200) return 0;
  let crossings = 0;
  let prev = pcm.readInt16LE(0);
  for (let i = 1; i < sampleCount; i++) {
    const cur = pcm.readInt16LE(i * 2);
    if ((prev <= 0 && cur > 0) || (prev >= 0 && cur < 0)) crossings++;
    prev = cur;
  }
  const dur = sampleCount / 16000;
  return Math.round(crossings / (2 * dur));
}

function makeConfig(workDir: string, baseUrl = 'https://maas.example.invalid'): ResolvedWorkbenchConfig {
  return {
    baseUrl,
    apiKey: 'test-key-c2',
    defaults: { llm: 'llm-a', image: 'img-a', video: 'vid-edit-a', videoResolution: '720P', tts: 'tts-a' },
    tools: {
      repoRoot: join(import.meta.dirname, '../../../..'),
      cliPath: join(workDir, 'cli.mjs'),
      genAdapterPath: join(workDir, 'gen.mjs'),
      ttsAdapterPath: join(workDir, 'tts.mjs'),
      ffmpegBin: ffmpeg,
      ffmpegAvailable,
      chromeAvailable: false,
      vision: null,
      audioPython: null,
      audioSepCmd: null,
    },
  } as unknown as ResolvedWorkbenchConfig;
}

function makeAudioProfile(supportsAudio: boolean, limits?: Record<string, unknown>) {
  return {
    model_name: 'vid-edit-a',
    profile_revision: 'rev-c2',
    scenarios: [
      {
        required_fields: ['reference_videos', 'reference_images'],
        ...(supportsAudio ? { optional_fields: ['reference_audios'] } : { forbidden_fields: ['reference_audios'] }),
      },
    ],
    parameters: {},
    media_limits: {
      max_images: 3,
      max_videos: 1,
      max_video_seconds: 15,
      ...(supportsAudio ? { max_audios: 1 } : { max_audios: 0 }),
      ...(limits ?? {}),
    },
  };
}

function makeSourceEditJob(workDir: string, opts?: { durationSec?: number; speaking?: boolean; lipSyncMode?: 'auto' | 'off'; beats?: JobPlan['beats'] }) {
  const dur = opts?.durationSec ?? 5;
  mkdirSync(join(workDir, 'inputs'), { recursive: true });
  mkdirSync(join(workDir, 'project/assets'), { recursive: true });
  writeFileSync(join(workDir, 'inputs/ref-clip.mp4'), 'video-bytes');
  makeTinyPng(join(workDir, 'inputs/target.png'));
  writeFileSync(join(workDir, 'inputs/ref-audio.wav'), 'ref-audio-bytes');
  const recipe = createRecipeForPreset('overseas_dub');
  recipe.audioMix.lipSyncMode = opts?.lipSyncMode ?? 'auto';
  recipe.layers = [createLayerSpec('person_head', 20, 'l1')];
  recipe.layers[0]!.refAssetIds = ['img-1'];
  const job: JobRecord = {
    id: 'job-c2',
    title: 'c2 test',
    status: 'awaiting_confirm',
    stage: 'plan',
    autoRun: false,
    topic: '换脸并同步口型',
    trimStartSec: 0,
    trimEndSec: dur,
    refVideoDurationSec: dur,
    anchorStrategy: 'source_edit',
    editTarget: 'person',
    voiceMode: 'clone_narration',
    refAudioText: '参考干声台词',
    models: { llm: 'llm-a', image: 'img-a', video: 'vid-edit-a', videoResolution: '720P', tts: 'tts-a' },
    plan: null,
    recipe,
    estimate: null,
    result: null,
    errorMessage: null,
    workDir,
    createdAt: '',
    updatedAt: '',
    assets: [
      { id: 'clip-1', jobId: 'job-c2', role: 'ref_clip', filename: 'ref-clip.mp4', relPath: 'inputs/ref-clip.mp4', mime: 'video/mp4', sizeBytes: 11, url: '/api/a/clip', createdAt: '' },
      { id: 'img-1', jobId: 'job-c2', role: 'person_image', filename: 'target.png', relPath: 'inputs/target.png', mime: 'image/png', sizeBytes: 68, url: '/api/a/img', createdAt: '' },
      { id: 'aud-1', jobId: 'job-c2', role: 'ref_audio', filename: 'ref-audio.wav', relPath: 'inputs/ref-audio.wav', mime: 'audio/wav', sizeBytes: 15, url: '/api/a/aud', createdAt: '' },
    ],
  };
  const beats = opts?.beats ?? [{ index: 0, startSec: 0, endSec: dur, originalText: '你好', newText: 'Hello world' }];
  const plan = sourceEditPlan(job, dur, 1, 384, 216, '16:9', undefined, undefined, false, beats);
  if (opts?.speaking !== false) {
    plan.shots[0]!.speakingOnCamera = true;
    plan.editShotSpans = [{ shotIndex: 0, fromSec: 0, toSec: dur, speakingOnCamera: true }];
  } else {
    plan.editShotSpans = [{ shotIndex: 0, fromSec: 0, toSec: dur, speakingOnCamera: false }];
  }
  job.plan = plan;
  return job;
}

function writeCachedDub(job: JobRecord, config: ResolvedWorkbenchConfig, contentOrMaker: (abs: string) => void): string {
  const dubAbs = join(job.workDir, DUB_TARGET_REL);
  contentOrMaker(dubAbs);
  const key = computeDubTargetCacheKey({
    beats: job.plan!.beats,
    refAudioSha256: sha256File(join(job.workDir, 'inputs/ref-audio.wav')),
    refAudioText: job.refAudioText,
    ttsModel: job.models.tts || config.defaults.tts,
    baseUrl: config.baseUrl,
  });
  writeFileSync(join(job.workDir, DUB_TARGET_KEY_REL), key, 'utf8');
  return dubAbs;
}

describe('PR-C2: Pre-TTS cache key, edit.audios binding & byte-for-byte safe fallback', () => {
  it('computes exact Pre-TTS cache key, checks max_audio_bytes/seconds, and cleans dub_target on ref_audio swap', () => {
    const workDir = makeTmpDir('wb-c2-key-');
    const config = makeConfig(workDir);
    const job = makeSourceEditJob(workDir);
    const expectedKey = createHash('sha256')
      .update(JSON.stringify([
        job.plan!.beats.map((b) => b.newText),
        sha256File(join(workDir, 'inputs/ref-audio.wav')),
        job.refAudioText.trim(),
        'tts-a',
        'https://maas.example.invalid',
      ]))
      .digest('hex');
    expect(computeDubTargetCacheKey({
      beats: job.plan!.beats,
      refAudioSha256: sha256File(join(workDir, 'inputs/ref-audio.wav')),
      refAudioText: job.refAudioText,
      ttsModel: 'tts-a',
      baseUrl: config.baseUrl,
    })).toBe(expectedKey);

    const dubAbs = writeCachedDub(job, config, (p) => writeFileSync(p, 'wav-bytes-1234'));
    const wire = editWireBody('vid-edit-a', '720P', sourceEditRequest(job, job.plan!, {
      dubAudioAbs: dubAbs,
      lipSyncRoute: 'audio_driven_edit',
    }));
    expect(wire.generate_audio).toBe(true);
    expect(wire.reference_audios).toHaveLength(1);

    const okProfile = makeAudioProfile(true, { max_audio_bytes: 20, max_audio_seconds: 10 });
    expect(checkEditProfile(okProfile, wire, [100], 20, { audioBytes: [14], audioSeconds: [5] })).toBeUndefined();
    const tightBytes = makeAudioProfile(true, { max_audio_bytes: 10, max_audio_seconds: 10 });
    expect(() => checkEditProfile(tightBytes, wire, [100], 20, { audioBytes: [14], audioSeconds: [5] })).toThrow(/max_audio_bytes/);
    const tightSecs = makeAudioProfile(true, { max_audio_bytes: 20, max_audio_seconds: 3 });
    expect(() => checkEditProfile(tightSecs, wire, [100], 20, { audioBytes: [14], audioSeconds: [5] })).toThrow(/max_audio_seconds/);
    expect(() => checkEditProfile(tightSecs, wire, [100], 20, { audioBytes: [14] })).toThrow(/无法探测目标配音时长/);

    // Invalidating ref_audio deletes dub-target.wav, key, dub_target asset, and dubTargetUrl
    const db = new WorkbenchDb(':memory:');
    db.createJob({ ...job, id: job.id, workDir });
    db.upsertAsset({
      id: 'dub-1',
      jobId: job.id,
      role: 'dub_target',
      filename: 'dub-target.wav',
      relPath: DUB_TARGET_REL,
      mime: 'audio/wav',
      sizeBytes: 14,
    });
    db.updateJob(job.id, { result: { dubTargetUrl: '/api/jobs/job-c2/assets/dub-1' } });
    invalidateJobArtifacts(job, 'ref_audio', db);
    expect(existsSync(dubAbs)).toBe(false);
    expect(existsSync(join(workDir, DUB_TARGET_KEY_REL))).toBe(false);
    expect(db.getAssetByRole(job.id, 'dub_target')).toBeNull();
    expect(db.getJob(job.id)?.result?.dubTargetUrl).toBeUndefined();
    db.close();
  });

  it('keeps audio:false and identical reqHash/editInputKey when profile is null, unsupported, first_frame_image, or custom audio field', async () => {
    const workDir = makeTmpDir('wb-c2-fallback-');
    const config = makeConfig(workDir);
    const job = makeSourceEditJob(workDir);
    const dubAbs = writeCachedDub(job, config, (p) => writeFileSync(p, 'dub-payload-bytes'));
    const baselineEdit = sourceEditRequest(job, job.plan!);
    expect(baselineEdit.audio).toBe(false);
    expect('audios' in baselineEdit).toBe(false);
    const baselineReqHash = editGeneratorReqHash('vid-edit-a', '720P', baselineEdit, config);
    const baselineInputKey = editInputKey(job, undefined, undefined, false);

    // Explicitly passing dubAudioAbs under first_frame_image or custom audio field degrades cleanly
    process.env.MAAS_VIDEO_REF_IMAGES_FIELD = 'first_frame_image';
    expect(supportsAudioDrivenFieldGuards()).toBe(false);
    const degradedImgField = sourceEditRequest(job, job.plan!, { dubAudioAbs: dubAbs, lipSyncRoute: 'audio_driven_edit' });
    expect(degradedImgField).toEqual(baselineEdit);
    expect(resolveJobLipSyncRoute({
      anchorStrategy: job.anchorStrategy,
      voiceMode: job.voiceMode,
      audioMixMode: job.recipe?.audioMix.mode,
      lipSyncMode: 'auto',
      beats: job.plan!.beats,
      shots: job.plan!.shots,
      supportsReferenceAudios: true,
    })).toBe('prompt_user_choice');
    restoreEnv();

    process.env.MAAS_VIDEO_REF_AUDIOS_FIELD = 'custom_audios';
    expect(supportsAudioDrivenFieldGuards()).toBe(false);
    const degradedAudField = sourceEditRequest(job, job.plan!, { dubAudioAbs: dubAbs, lipSyncRoute: 'audio_driven_edit' });
    expect(degradedAudField).toEqual(baselineEdit);
    restoreEnv();

    // editInputKey stays byte-for-byte identical when dub options are absent or direct_voiceover
    expect(editInputKey(job, undefined, undefined, false, { lipSyncRoute: 'direct_voiceover' })).toBe(baselineInputKey);
    expect(editInputKey(job, undefined, undefined, false, { lipSyncRoute: 'audio_driven_edit', dubAudioSha256: sha256File(dubAbs) })).not.toBe(baselineInputKey);

    // EditTickets.prepare on unsupported gateway / null profile omits reference_audios and sends generate_audio:false
    const tickets = new EditTickets();
    const sentBodies: Record<string, unknown>[] = [];
    const makeFetch = (profile: Record<string, unknown> | null): typeof fetch =>
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith('/v1/models')) return new Response(JSON.stringify({ data: [] }), { status: 404 });
        if (url.endsWith('/v1/video/integration-profile')) {
          if (!profile) return new Response('not found', { status: 404 });
          return new Response(JSON.stringify({ data: profile }), { status: 200 });
        }
        if (url.endsWith('/v1/video/generations/preflight')) {
          const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
          sentBodies.push(parsed);
          return new Response(JSON.stringify({
            data: {
              quote_id: 'q-1',
              model_name: 'vid-edit-a',
              profile_revision: 'rev-c2',
              currency: 'USD',
              estimated_cost_amount: '1.00',
              reserve_amount: '1.20',
              expires_at: new Date(Date.now() + 60_000).toISOString(),
            },
          }), { status: 200 });
        }
        return new Response('unexpected', { status: 500 });
      }) as unknown as typeof fetch;

    const unsupPf = await tickets.prepare(job, config, [], new AbortController().signal, makeFetch(makeAudioProfile(false)));
    expect(unsupPf.supportsReferenceAudios).toBe(false);
    expect(unsupPf.lipSyncRoute).toBe('prompt_user_choice');
    expect(sentBodies[0]!.generate_audio).toBe(false);
    expect(sentBodies[0]).not.toHaveProperty('reference_audios');
    const unsupEdit = sourceEditRequest(job, job.plan!);
    expect(editGeneratorReqHash('vid-edit-a', '720P', unsupEdit, config)).toBe(baselineReqHash);

    const nullPf = await tickets.prepare(job, config, [], new AbortController().signal, makeFetch(null));
    expect(nullPf.mode).toBe('legacy');
    expect(nullPf.supportsReferenceAudios).toBe(false);
    expect(nullPf.dubAudioReady).toBe(false);
    const nullApproval = tickets.take(job, config, [], nullPf.ticket);
    expect(nullApproval.dubAudioAbs).toBeUndefined();
    expect(editGeneratorReqHash('vid-edit-a', '720P', sourceEditRequest(job, job.plan!), config)).toBe(baselineReqHash);

    // Cached early returns (single-call rawCache.hit & hybrid zero-billable) MUST pass take()!
    const outCached = join(workDir, 'project/assets/source-edit.mp4');
    writeFileSync(outCached, 'cached-video');
    const { editFingerprint } = await import('../edit-contract.ts');
    writeFileSync(`${outCached}.workbench-req.sha256`, editFingerprint(job, job.plan!, baselineEdit, config));
    const nonSpeakJob = makeSourceEditJob(makeTmpDir('wb-c2-cached-'), { speaking: false });
    const nsOut = join(nonSpeakJob.workDir, 'project/assets/source-edit.mp4');
    writeFileSync(nsOut, 'cached-ns-video');
    const nsEdit = sourceEditRequest(nonSpeakJob, nonSpeakJob.plan!);
    writeFileSync(`${nsOut}.workbench-req.sha256`, editFingerprint(nonSpeakJob, nonSpeakJob.plan!, nsEdit, config));
    const nsPf = await tickets.prepare(nonSpeakJob, config, [], new AbortController().signal, makeFetch(null));
    expect(nsPf.mode).toBe('cached');
    expect(() => tickets.take(nonSpeakJob, config, [], nsPf.ticket)).not.toThrow();

    const hybZeroDir = makeTmpDir('wb-c2-hybzero-');
    const hybZeroJob = makeSourceEditJob(hybZeroDir, { durationSec: 16, speaking: false });
    hybZeroJob.recipe!.shotPolicies = [{ shotIndex: 0, policy: 'keep_original' }];
    hybZeroJob.plan!.editShotSpans = [{ shotIndex: 0, fromSec: 0, toSec: 16, speakingOnCamera: false }];
    const hybZeroPf = await tickets.prepare(hybZeroJob, config, [], new AbortController().signal, makeFetch(null));
    expect(hybZeroPf.mode).toBe('cached');
    expect(() => tickets.take(hybZeroJob, config, [], hybZeroPf.ticket)).not.toThrow();
  });

  it('requires prepare-dub-audio on supported gateway, binds dubAudioSha256 & lipSyncRoute, and rejects stale tickets', async () => {
    const workDir = makeTmpDir('wb-c2-supported-');
    const config = makeConfig(workDir);
    const job = makeSourceEditJob(workDir);
    const sentBodies: Record<string, unknown>[] = [];
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/v1/models')) return new Response(JSON.stringify({ data: [] }), { status: 404 });
      if (url.endsWith('/v1/video/integration-profile')) {
        return new Response(JSON.stringify({ data: makeAudioProfile(true, { max_audio_bytes: 500_000, max_audio_seconds: 15 }) }), { status: 200 });
      }
      if (url.endsWith('/v1/video/generations/preflight')) {
        sentBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return new Response(JSON.stringify({
          data: {
            quote_id: 'q-aud',
            model_name: 'vid-edit-a',
            profile_revision: 'rev-c2',
            currency: 'USD',
            estimated_cost_amount: '1.50',
            reserve_amount: '1.80',
            expires_at: new Date(Date.now() + 60_000).toISOString(),
          },
        }), { status: 200 });
      }
      return new Response('unexpected', { status: 500 });
    }) as unknown as typeof fetch;

    const tickets = new EditTickets();
    await expect(tickets.prepare(job, config, [], new AbortController().signal, fetchMock)).rejects.toThrow(/prepare-dub-audio/);

    const dubAbs = writeCachedDub(job, config, (p) => {
      if (ffmpegAvailable) makeToneWav(p, 880, 2);
      else writeFileSync(p, 'RIFFxxxxWAVE');
    });
    const pf = await tickets.prepare(job, config, [], new AbortController().signal, fetchMock);
    expect(pf.supportsReferenceAudios).toBe(true);
    expect(pf.lipSyncRoute).toBe('audio_driven_edit');
    expect(pf.dubAudioReady).toBe(true);
    expect(sentBodies[0]!.generate_audio).toBe(true);
    expect(Array.isArray(sentBodies[0]!.reference_audios)).toBe(true);
    expect(sentBodies[0]!.reference_audios).toHaveLength(1);

    // Mutating dub-target.wav bytes after preflight MUST invalidate the ticket!
    if (ffmpegAvailable) makeToneWav(dubAbs, 660, 2);
    else writeFileSync(dubAbs, 'tampered-audio-bytes');
    expect(() => tickets.take(job, config, [], pf.ticket)).toThrow(/预检已过期或请求发生变化/);

    // Re-prepare with updated valid WAV bytes and verify take() returns audio_driven_edit approval
    const pf2 = await tickets.prepare(job, config, [], new AbortController().signal, fetchMock);
    const approval = tickets.take(job, config, [], pf2.ticket);
    expect(approval.lipSyncRoute).toBe('audio_driven_edit');
    expect(approval.dubAudioAbs).toBe(realpathSync(dubAbs));
    expect(approval.dubAudioSha256).toBe(sha256File(dubAbs));
  });
});

describe('PR-C2: hybrid multi-window dub slicing & post-processing audio track protection', () => {
  it.runIf(ffmpegAvailable)('slices dub-target.wav per speaking WindowGroup, updates preview shape, and preserves dub audio in trimWindowBackToContent', async () => {
    const workDir = makeTmpDir('wb-c2-hybrid-');
    const config = makeConfig(workDir);
    mkdirSync(join(workDir, 'inputs'), { recursive: true });
    mkdirSync(join(workDir, 'project/assets'), { recursive: true });
    mkdirSync(join(workDir, 'template'), { recursive: true });
    writeFileSync(join(workDir, 'template/template.json'), JSON.stringify({ canvas: { fps: 8 } }));

    // 18s source video with 440Hz original audio
    const refClipAbs = join(workDir, 'inputs/ref-clip.mp4');
    makeToneVideo(refClipAbs, 18, { fps: 8, color: 'navy', freqHz: 440 });
    makeTinyPng(join(workDir, 'inputs/target.png'));
    writeFileSync(join(workDir, 'inputs/ref-audio.wav'), 'ref-aud');
    const dubTargetAbs = join(workDir, DUB_TARGET_REL);
    makeToneWav(dubTargetAbs, 880, 18);

    const recipe = createRecipeForPreset('overseas_dub');
    recipe.audioMix.lipSyncMode = 'auto';
    recipe.layers = [createLayerSpec('person_head', 20, 'l1')];
    recipe.layers[0]!.refAssetIds = ['img-1'];
    recipe.shotPolicies = [
      { shotIndex: 0, policy: 'local_edit' },
      { shotIndex: 1, policy: 'keep_original' },
      { shotIndex: 2, policy: 'local_edit' },
    ];
    const job: JobRecord = {
      id: 'job-c2-hyb',
      title: 'c2 hybrid',
      status: 'awaiting_confirm',
      stage: 'plan',
      autoRun: false,
      topic: '多窗音驱',
      trimStartSec: 0,
      trimEndSec: 18,
      refVideoDurationSec: 18,
      anchorStrategy: 'source_edit',
      editTarget: 'person',
      voiceMode: 'clone_narration',
      refAudioText: '参考词',
      models: { llm: 'llm-a', image: 'img-a', video: 'vid-edit-a', videoResolution: '720P', tts: 'tts-a' },
      plan: null,
      recipe,
      estimate: null,
      result: null,
      errorMessage: null,
      workDir,
      createdAt: '',
      updatedAt: '',
      assets: [
        { id: 'clip-1', jobId: 'job-c2-hyb', role: 'ref_clip', filename: 'ref-clip.mp4', relPath: 'inputs/ref-clip.mp4', mime: 'video/mp4', sizeBytes: statSync(refClipAbs).size, url: '', createdAt: '' },
        { id: 'img-1', jobId: 'job-c2-hyb', role: 'person_image', filename: 'target.png', relPath: 'inputs/target.png', mime: 'image/png', sizeBytes: 68, url: '', createdAt: '' },
        { id: 'aud-1', jobId: 'job-c2-hyb', role: 'ref_audio', filename: 'ref-audio.wav', relPath: 'inputs/ref-audio.wav', mime: 'audio/wav', sizeBytes: 7, url: '', createdAt: '' },
      ],
    };
    const plan = sourceEditPlan(job, 18, 3, 384, 216, '16:9', undefined, undefined, false, [
      { index: 0, startSec: 0, endSec: 5, originalText: '一', newText: 'One' },
      { index: 1, startSec: 12, endSec: 18, originalText: '三', newText: 'Three' },
    ]);
    plan.editShotSpans = [
      { shotIndex: 0, fromSec: 0, toSec: 5, speakingOnCamera: true },
      { shotIndex: 1, fromSec: 5, toSec: 12, speakingOnCamera: false },
      { shotIndex: 2, fromSec: 12, toSec: 18, speakingOnCamera: false },
    ];
    plan.shots[0]!.speakingOnCamera = true;
    job.plan = plan;
    const dubKey = computeDubTargetCacheKey({
      beats: plan.beats,
      refAudioSha256: sha256File(join(workDir, 'inputs/ref-audio.wav')),
      refAudioText: job.refAudioText,
      ttsModel: 'tts-a',
      baseUrl: config.baseUrl,
    });
    writeFileSync(join(workDir, DUB_TARGET_KEY_REL), dubKey, 'utf8');

    const execPlan = await buildHybridExecutionPlan({
      job,
      plan,
      config,
      fps: 8,
      dubAudioAbs: dubTargetAbs,
      dubAudioSha256: sha256File(dubTargetAbs),
      ffmpegBin: ffmpeg,
      runner: defaultChildRunner,
      options: { cwd: workDir },
    });
    const speakingUnit = execPlan.units.find((u) => u.windowGroup?.shotIndices.includes(0))!;
    const silentUnit = execPlan.units.find((u) => u.windowGroup?.shotIndices.includes(2))!;
    expect(speakingUnit.edit?.audio).toBe(true);
    expect(speakingUnit.edit?.audios).toHaveLength(1);
    expect(existsSync(speakingUnit.edit!.audios![0]!)).toBe(true);
    expect(buildHybridUnitPreviewShape('vid-edit-a', '720P', speakingUnit)).toHaveProperty('reference_audios', ['preview']);

    expect(silentUnit.edit?.audio).toBe(false);
    expect(silentUnit.edit?.audios).toBeUndefined();
    expect(buildHybridUnitPreviewShape('vid-edit-a', '720P', silentUnit)).not.toHaveProperty('reference_audios');

    // Run executeHybridWindows with fake gen adapter:
    // - Shot 0 emits 1100Hz lip-synced audio -> trimWindowBackToContent MUST preserve 1100Hz (not overwrite with 880Hz!)
    const capturedReqPayloads: Record<string, unknown>[] = [];
    const mockRunner: ChildRunner = async (cmd, args, opts) => {
      if (args[0] === config.tools.genAdapterPath && args[1] === 'video') {
        const reqPath = args[2]!;
        const outPath = args[3]!;
        const payload = JSON.parse(readFileSync(reqPath, 'utf8')) as Record<string, unknown>;
        capturedReqPayloads.push(payload);
        const dur = typeof payload.seconds === 'number' ? payload.seconds : 5;
        makeToneVideo(outPath, dur, { fps: 8, color: 'teal', freqHz: payload.audio === true ? 1100 : 440 });
        return { code: 0, stdout: '{}', stderr: '' };
      }
      return defaultChildRunner(cmd, args, opts);
    };

    const masterOut = join(workDir, 'project/assets/hybrid-master.mp4');
    await executeHybridWindows({
      job,
      plan,
      config,
      approval: {
        mode: 'legacy',
        expires: Date.now() + 60_000,
        supportsReferenceAudios: true,
        lipSyncRoute: 'audio_driven_edit',
        dubAudioAbs: dubTargetAbs,
        dubAudioSha256: sha256File(dubTargetAbs),
      },
      outAbs: masterOut,
      width: 384,
      height: 216,
      fps: 8,
      ffmpegBin: ffmpeg,
      runner: mockRunner,
      genEnv: process.env,
      ffmpegEnv: process.env,
      signal: new AbortController().signal,
    });
    expect(capturedReqPayloads.some((p) => p.audio === true && Array.isArray(p.audios) && p.audios.length === 1)).toBe(true);
    expect(capturedReqPayloads.some((p) => p.audio === false && !('audios' in p))).toBe(true);
    // Verify the first 0.5s (shot 0, audio-driven) preserves edited ~1100Hz lip-synced audio!
    const freqHz = estimateDominantFreqHz(masterOut);
    expect(freqHz).toBeGreaterThan(950);
    expect(freqHz).toBeLessThan(1250);

    // When the speaking window output is silent AND a speaking ai_reshoot uses firstFrame,
    // executeHybridWindows falls back to sliced windowDubAudioAbs (~880Hz) for both!
    const silentRunner: ChildRunner = async (cmd, args, opts) => {
      if (args[0] === config.tools.genAdapterPath && args[1] === 'video') {
        const reqPath = args[2]!;
        const outPath = args[3]!;
        const payload = JSON.parse(readFileSync(reqPath, 'utf8')) as Record<string, unknown>;
        const dur = typeof payload.seconds === 'number' ? payload.seconds : 5;
        makeToneVideo(outPath, dur, { fps: 8, color: 'purple', freqHz: null });
        return { code: 0, stdout: '{}', stderr: '' };
      }
      return defaultChildRunner(cmd, args, opts);
    };
    const jobReshoot: JobRecord = {
      ...job,
      recipe: {
        ...job.recipe!,
        shotPolicies: [
          { shotIndex: 0, policy: 'ai_reshoot' },
          { shotIndex: 1, policy: 'keep_original' },
          { shotIndex: 2, policy: 'local_edit' },
        ],
      },
    };
    const reshootOut = join(workDir, 'project/assets/hybrid-reshoot-master.mp4');
    await executeHybridWindows({
      job: jobReshoot,
      plan,
      config,
      approval: {
        mode: 'legacy',
        expires: Date.now() + 60_000,
        supportsReferenceAudios: true,
        lipSyncRoute: 'audio_driven_edit',
        dubAudioAbs: dubTargetAbs,
        dubAudioSha256: sha256File(dubTargetAbs),
      },
      redoUnitIds: ['reshoot-0'],
      outAbs: reshootOut,
      width: 384,
      height: 216,
      fps: 8,
      ffmpegBin: ffmpeg,
      runner: silentRunner,
      genEnv: process.env,
      ffmpegEnv: process.env,
      signal: new AbortController().signal,
    });
    const reshootFreqHz = estimateDominantFreqHz(reshootOut);
    expect(reshootFreqHz).toBeGreaterThan(750);
    expect(reshootFreqHz).toBeLessThan(1000);
  }, 40_000);

  it.runIf(ffmpegAvailable)('protects edited/dub audio track in muxEdit, muxLayers, and mixWave2AudioPostRender', async () => {
    const cwd = makeTmpDir('wb-c2-mux-audio-');
    const origClip = join(cwd, 'orig-440.mp4');
    const editedWithAudio = join(cwd, 'edited-880.mp4');
    const editedSilent = join(cwd, 'edited-silent.mp4');
    const dubWav = join(cwd, 'dub-1320.wav');
    const bgmWav = join(cwd, 'bgm-220.wav');
    makeToneVideo(origClip, 1, { fps: 8, color: 'black', freqHz: 440 });
    makeToneVideo(editedWithAudio, 1, { fps: 8, color: 'green', freqHz: 880 });
    makeToneVideo(editedSilent, 1, { fps: 8, color: 'blue', freqHz: null });
    makeToneWav(dubWav, 1320, 1);
    makeToneWav(bgmWav, 220, 1);

    // 1. Default muxEdit copies original 440Hz
    const outDefault = join(cwd, 'out-default.mp4');
    await muxEdit({ cwd, input: origClip, edited: editedWithAudio, out: outDefault, ffmpeg, fps: 8, frames: 8, runner: defaultChildRunner, options: { cwd } });
    expect(estimateDominantFreqHz(outDefault)).toBeGreaterThan(360);
    expect(estimateDominantFreqHz(outDefault)).toBeLessThan(520);

    // 2. keepEditedAudio: true keeps edited 880Hz (never overwritten by original 440Hz!)
    const outKeep = join(cwd, 'out-keep.mp4');
    await muxEdit({ cwd, input: origClip, edited: editedWithAudio, out: outKeep, keepEditedAudio: true, ffmpeg, fps: 8, frames: 8, runner: defaultChildRunner, options: { cwd } });
    expect(estimateDominantFreqHz(outKeep)).toBeGreaterThan(760);
    expect(estimateDominantFreqHz(outKeep)).toBeLessThan(1000);

    // 3. keepEditedAudio: true + audioInputAbs falls back to dub 1320Hz when edited video is silent
    const outFallbackDub = join(cwd, 'out-fallback-dub.mp4');
    await muxEdit({ cwd, input: origClip, edited: editedSilent, out: outFallbackDub, keepEditedAudio: true, audioInputAbs: dubWav, ffmpeg, fps: 8, frames: 8, runner: defaultChildRunner, options: { cwd } });
    expect(estimateDominantFreqHz(outFallbackDub)).toBeGreaterThan(1150);
    expect(estimateDominantFreqHz(outFallbackDub)).toBeLessThan(1500);

    // 4. muxLayers under z_order prefers person (z=20, preferEditedAudio:true, 880Hz) over silent object (z=10) & raw dub fallback (1320Hz)
    const sha = sha256File(origClip);
    const trackObj: EditTrack = { label: 39, fps: 8, points: [0, 1, 2, 3, 4, 5, 6, 7].map((i) => ({ t: i / 8, box: [0.55, 0.1, 0.35, 0.8], others: [] })) };
    const trackPerson: EditTrack = { label: 0, fps: 8, points: [0, 1, 2, 3, 4, 5, 6, 7].map((i) => ({ t: i / 8, box: [0.05, 0.1, 0.35, 0.8], others: [] })) };
    const outLayered = join(cwd, 'out-layered.mp4');
    await muxLayers({
      cwd, input: origClip, out: outLayered, width: 384, height: 216, fps: 8, frames: 8,
      ffmpeg, runner: defaultChildRunner, options: { cwd }, prevalidatedWindow: true,
      conflictPolicy: 'z_order',
      keepEditedAudio: true, audioInputAbs: dubWav,
      layers: [
        { id: 'obj', edited: editedSilent, sourceSha256: sha, track: trackObj, zOrder: 10 },
        { id: 'person', edited: editedWithAudio, sourceSha256: sha, track: trackPerson, zOrder: 20, preferEditedAudio: true },
      ],
    });
    expect(estimateDominantFreqHz(outLayered)).toBeGreaterThan(760);
    expect(estimateDominantFreqHz(outLayered)).toBeLessThan(1000);

    // When both layers are silent, muxLayers falls back to audioInputAbs (1320Hz), never original 440Hz
    const outLayeredFallback = join(cwd, 'out-layered-fb.mp4');
    await muxLayers({
      cwd, input: origClip, out: outLayeredFallback, width: 384, height: 216, fps: 8, frames: 8,
      ffmpeg, runner: defaultChildRunner, options: { cwd }, prevalidatedWindow: true,
      conflictPolicy: 'z_order',
      keepEditedAudio: true, audioInputAbs: dubWav,
      layers: [
        { id: 'obj', edited: editedSilent, sourceSha256: sha, track: trackObj, zOrder: 10 },
        { id: 'person', edited: editedSilent, sourceSha256: sha, track: trackPerson, zOrder: 20, preferEditedAudio: true },
      ],
    });
    expect(estimateDominantFreqHz(outLayeredFallback)).toBeGreaterThan(1150);
    expect(estimateDominantFreqHz(outLayeredFallback)).toBeLessThan(1500);

    // 5. mixVideoAudioWithBgm pads shorter audio (1s audio on 3s video -> full 3s video, zero truncation!)
    const shortAudioLongVideo = join(cwd, 'short-aud-3s.mp4');
    execFileSync(ffmpeg, [
      '-y', '-v', 'error',
      '-f', 'lavfi', '-i', 'color=c=green:s=384x216:r=8:d=3',
      '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=48000:duration=1',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-ar', '48000', '-ac', '2',
      shortAudioLongVideo,
    ]);
    const bgmRes = await mixVideoAudioWithBgm({
      videoAbs: shortAudioLongVideo, bgmAbs: bgmWav, outAbs: shortAudioLongVideo, bgmGainDb: -18, ffmpegBin: ffmpeg, runner: defaultChildRunner, options: { cwd },
    });
    expect(bgmRes.ok).toBe(true);
    expect(bgmRes.duckApplied).toBe(true);
    expect(estimateDominantFreqHz(shortAudioLongVideo)).toBeGreaterThan(700);
    const probeOut = await defaultChildRunner(ffmpeg, ['-hide_banner', '-i', shortAudioLongVideo], { cwd });
    const durMatch = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(probeOut.stderr);
    const outDurSec = durMatch ? Number(durMatch[1]) * 3600 + Number(durMatch[2]) * 60 + Number(durMatch[3]) : 0;
    expect(outDurSec).toBeGreaterThan(2.8);

    const mixDir = makeTmpDir('wb-c2-postmix-');
    const postJob = makeSourceEditJob(mixDir, { durationSec: 4 });
    postJob.recipe!.audioMix.mode = 'replace_voice_keep_bgm';
    postJob.recipe!.audioMix.separationEngine = 'ffmpeg_duck';
    const refClip = join(mixDir, 'inputs/ref-clip.mp4');
    const finalClip = join(mixDir, 'final.mp4');
    makeToneVideo(refClip, 1, { fps: 8, color: 'black', freqHz: 440 });
    makeToneVideo(finalClip, 1, { fps: 8, color: 'green', freqHz: 880 });
    const report = await mixWave2AudioPostRender({
      job: postJob,
      recipe: postJob.recipe,
      finalAbs: finalClip,
      voiceAbs: null,
      preserveVideoAudio: true,
      tools: makeConfig(mixDir).tools,
      runner: defaultChildRunner,
      options: { cwd: mixDir },
    });
    expect(report?.engine).toBe('ffmpeg_duck');
    expect(report?.duckApplied).toBe(true);
    expect(estimateDominantFreqHz(finalClip)).toBeGreaterThan(680);

    // custom_bgm + preserveVideoAudio:true also keeps [0:a] lip-synced track!
    const customJob = makeSourceEditJob(mixDir, { durationSec: 4 });
    const customBgmPath = join(mixDir, 'inputs/custom-bgm.wav');
    makeToneWav(customBgmPath, 220, 1);
    customJob.recipe!.audioMix.mode = 'custom_bgm';
    customJob.recipe!.audioMix.customBgmAssetId = 'bgm-c2';
    customJob.assets!.push({
      id: 'bgm-c2', jobId: customJob.id, role: 'bgm_audio', filename: 'custom-bgm.wav', relPath: 'inputs/custom-bgm.wav', mime: 'audio/wav', sizeBytes: statSync(customBgmPath).size, url: '', createdAt: '',
    });
    const customFinal = join(mixDir, 'final-custom.mp4');
    makeToneVideo(customFinal, 1, { fps: 8, color: 'green', freqHz: 880 });
    const customReport = await mixWave2AudioPostRender({
      job: customJob,
      recipe: customJob.recipe,
      finalAbs: customFinal,
      voiceAbs: null,
      preserveVideoAudio: true,
      tools: makeConfig(mixDir).tools,
      runner: defaultChildRunner,
      options: { cwd: mixDir },
    });
    expect(customReport?.engine).toBe('custom_bgm');
    expect(customReport?.duckApplied).toBe(true);
    expect(estimateDominantFreqHz(customFinal)).toBeGreaterThan(680);
  }, 40_000);

  it.runIf(ffmpegAvailable)('aligns multi-beat prepareDubTargetAudio stems onto video timeline offsets for accurate window slicing', async () => {
    const { ConfigStore } = await import('../config.ts');
    const { JobEventHub } = await import('../event-hub.ts');
    const { ReplicationPipeline } = await import('../pipeline.ts');
    const home = makeTmpDir('wb-c2-align-home-');
    const workDir = makeTmpDir('wb-c2-align-job-');
    const configStore = new ConfigStore({
      workbenchHome: home,
      env: { HOME: home, MAAS_BASE_URL: 'https://maas.example.invalid', MAAS_API_KEY: 'sk-align', POPOST_FFMPEG: ffmpeg },
    });
    const db = new WorkbenchDb(':memory:');
    const hub = new JobEventHub();
    const job = makeSourceEditJob(workDir, {
      durationSec: 8,
      beats: [
        { index: 0, startSec: 0, endSec: 2, originalText: '一', newText: 'First beat' },
        { index: 1, startSec: 5, endSec: 7, originalText: '二', newText: 'Second beat' },
      ],
    });
    db.createJob(job);
    db.updateJob(job.id, { status: 'awaiting_confirm', stage: 'plan', plan: job.plan });
    for (const a of job.assets ?? []) {
      db.upsertAsset({ id: a.id, jobId: job.id, role: a.role, filename: a.filename, relPath: a.relPath, mime: a.mime, sizeBytes: a.sizeBytes });
    }
    const ttsRunner: ChildRunner = async (cmd, args, opts) => {
      if (String(args[0] ?? '').endsWith('tts.mjs')) {
        const text = readFileSync(args[1]!, 'utf8');
        makeToneWav(args[2]!, text.includes('First') ? 600 : 1000, 1.2);
        return { code: 0, stdout: '{}', stderr: '' };
      }
      return defaultChildRunner(cmd, args, opts);
    };
    const pipeline = new ReplicationPipeline({ db, configStore, hub, runner: ttsRunner });
    try {
      const out = await pipeline.prepareDubTargetAudio({
        jobId: job.id,
        refAudioPath: join(workDir, 'inputs/ref-audio.wav'),
        refAudioText: job.refAudioText,
      });
      expect(out.cached).toBe(false);
      // Slice [0, 1] -> ~600Hz; slice [5, 6] -> ~1000Hz!
      const s0 = join(workDir, 'slice0.wav');
      const s1 = join(workDir, 'slice1.wav');
      execFileSync(ffmpeg, ['-y', '-v', 'error', '-ss', '0', '-t', '1', '-i', join(workDir, DUB_TARGET_REL), s0]);
      execFileSync(ffmpeg, ['-y', '-v', 'error', '-ss', '5', '-t', '1', '-i', join(workDir, DUB_TARGET_REL), s1]);
      expect(estimateDominantFreqHz(s0)).toBeGreaterThan(500);
      expect(estimateDominantFreqHz(s0)).toBeLessThan(700);
      expect(estimateDominantFreqHz(s1)).toBeGreaterThan(900);
      expect(estimateDominantFreqHz(s1)).toBeLessThan(1100);
      // No random UUID temp sidecars left behind
      const leftovers = (await import('node:fs')).readdirSync(join(workDir, 'inputs')).filter((f) => f.includes('dub-beat-') || f.includes('dub-target-'));
      expect(leftovers).toEqual([]);
    } finally {
      db.close();
    }
  }, 40_000);

  it('preserves pending .maas-job.json sidecar when single-beat prepareDubTargetAudio fails or aborts', async () => {
    const { ConfigStore } = await import('../config.ts');
    const { JobEventHub } = await import('../event-hub.ts');
    const { ReplicationPipeline } = await import('../pipeline.ts');
    const home = makeTmpDir('wb-c2-sidecar-home-');
    const workDir = makeTmpDir('wb-c2-sidecar-job-');
    const configStore = new ConfigStore({
      workbenchHome: home,
      env: { HOME: home, MAAS_BASE_URL: 'https://maas.example.invalid', MAAS_API_KEY: 'sk-sc', POPOST_FFMPEG: ffmpegAvailable ? ffmpeg : 'ffmpeg' },
    });
    const db = new WorkbenchDb(':memory:');
    const hub = new JobEventHub();
    const job = makeSourceEditJob(workDir, {
      durationSec: 5,
      beats: [{ index: 0, startSec: 0, endSec: 5, originalText: '你好', newText: 'Single beat line' }],
    });
    db.createJob(job);
    db.updateJob(job.id, { status: 'awaiting_confirm', stage: 'plan', plan: job.plan });
    for (const a of job.assets ?? []) {
      db.upsertAsset({ id: a.id, jobId: job.id, role: a.role, filename: a.filename, relPath: a.relPath, mime: a.mime, sizeBytes: a.sizeBytes });
    }
    let sidecarPath = '';
    const failingRunner: ChildRunner = async (_cmd, args) => {
      if (String(args[0] ?? '').endsWith('tts.mjs')) {
        sidecarPath = `${args[2]!}.maas-job.json`;
        writeFileSync(sidecarPath, JSON.stringify({ state: 'submitting', reqHash: 'deadbeef' }));
        return { code: 1, stdout: '', stderr: 'timeout' };
      }
      return { code: 0, stdout: '{}', stderr: '' };
    };
    const pipeline = new ReplicationPipeline({ db, configStore, hub, runner: failingRunner });
    try {
      await expect(pipeline.prepareDubTargetAudio({
        jobId: job.id,
        refAudioPath: join(workDir, 'inputs/ref-audio.wav'),
        refAudioText: job.refAudioText,
      })).rejects.toThrow(/timeout/);
      expect(sidecarPath).toContain('dub-target-');
      expect(existsSync(sidecarPath)).toBe(true);
      expect(db.listBudgetReservations({ jobId: job.id, status: 'orphaned_unknown' })).toHaveLength(1);
    } finally {
      db.close();
    }
  });
});

describe('PR-C2: POST /api/jobs/:id/prepare-dub-audio route integration', () => {
  it('synthesizes once, hits cache on repeat, re-synthesizes on beat change, and skips without TTS on unsupported gateway', async () => {
    const { createServer } = await import('node:http');
    const { ConfigStore } = await import('../config.ts');
    const { JobEventHub } = await import('../event-hub.ts');
    const { ReplicationPipeline } = await import('../pipeline.ts');
    const { JobQueue } = await import('../queue.ts');
    const { createRequestHandler } = await import('../router.ts');
    const { StudioProcessPool } = await import('../studio-pool.ts');

    const home = makeTmpDir('wb-c2-route-');
    const configStore = new ConfigStore({
      workbenchHome: home,
      env: { HOME: home, MAAS_BASE_URL: 'https://maas.example.invalid', MAAS_API_KEY: 'sk-test-c2', POPOST_FFMPEG: ffmpegAvailable ? ffmpeg : 'ffmpeg' },
    });
    const db = new WorkbenchDb(':memory:');
    const hub = new JobEventHub();
    let supportsAudio = true;
    let ttsCalls = 0;
    const mockFetch: typeof fetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/v1/video/integration-profile')) {
        return new Response(JSON.stringify({ data: makeAudioProfile(supportsAudio) }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    }) as unknown as typeof fetch;
    const mockRunner: ChildRunner = async (_cmd, args) => {
      if (String(args[0] ?? '').endsWith('tts.mjs')) {
        ttsCalls += 1;
        const txt = readFileSync(args[1]!, 'utf8');
        writeFileSync(args[2]!, `WAV-${ttsCalls}-${txt}`);
        return { code: 0, stdout: '{}', stderr: '' };
      }
      return { code: 0, stdout: '{}', stderr: '' };
    };
    const pipeline = new ReplicationPipeline({ db, configStore, hub, runner: mockRunner, fetchImpl: mockFetch });
    const server = createServer(createRequestHandler({
      db, configStore, hub, pipeline, queue: new JobQueue(1), studioPool: new StudioProcessPool(60_000, 5000), fetchImpl: mockFetch,
    }));
    try {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const addr = server.address() as { port: number };
      const base = `http://127.0.0.1:${addr.port}`;
      const jobWorkDir = makeTmpDir('wb-c2-jobwork-');
      const seeded = makeSourceEditJob(jobWorkDir);
      db.createJob(seeded);
      db.updateJob(seeded.id, { status: 'awaiting_confirm', stage: 'plan', plan: seeded.plan });
      for (const a of seeded.assets ?? []) {
        db.upsertAsset({ id: a.id, jobId: seeded.id, role: a.role, filename: a.filename, relPath: a.relPath, mime: a.mime, sizeBytes: a.sizeBytes });
      }

      // 1. Unsupported gateway skips Pre-TTS with 0 TTS calls
      supportsAudio = false;
      const skipRes = await fetch(`${base}/api/jobs/${seeded.id}/prepare-dub-audio`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
      });
      expect(skipRes.status).toBe(200);
      const skipBody = await skipRes.json() as { prepared: boolean; skipped: boolean; lipSyncRoute: string };
      expect(skipBody.prepared).toBe(false);
      expect(skipBody.skipped).toBe(true);
      expect(skipBody.lipSyncRoute).toBe('prompt_user_choice');
      expect(ttsCalls).toBe(0);

      // 2. Supported gateway synthesizes once and writes dub-target.wav + key
      supportsAudio = true;
      const firstRes = await fetch(`${base}/api/jobs/${seeded.id}/prepare-dub-audio`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
      });
      expect(firstRes.status).toBe(200);
      const firstBody = await firstRes.json() as { prepared: boolean; cached: boolean; cacheKey: string; dubAudioSha256: string; url: string };
      expect(firstBody.prepared).toBe(true);
      expect(firstBody.cached).toBe(false);
      expect(ttsCalls).toBe(1);
      expect(existsSync(join(jobWorkDir, DUB_TARGET_REL))).toBe(true);
      expect(readFileSync(join(jobWorkDir, DUB_TARGET_KEY_REL), 'utf8').trim()).toBe(firstBody.cacheKey);
      expect(db.getAssetByRole(seeded.id, 'dub_target')).not.toBeNull();
      expect(db.getJob(seeded.id)?.result?.dubTargetUrl).toContain('/files/inputs/dub-target.wav');

      // 3. Repeat call hits cache with 0 additional TTS calls
      const secondRes = await fetch(`${base}/api/jobs/${seeded.id}/prepare-dub-audio`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
      });
      const secondBody = await secondRes.json() as { prepared: boolean; cached: boolean; cacheKey: string };
      expect(secondBody.prepared).toBe(true);
      expect(secondBody.cached).toBe(true);
      expect(secondBody.cacheKey).toBe(firstBody.cacheKey);
      expect(ttsCalls).toBe(1);

      // 4. Editing beat text invalidates cache key and re-synthesizes
      const updatedPlan = {
        ...seeded.plan!,
        beats: [{ ...seeded.plan!.beats[0]!, newText: 'Updated target line' }],
      };
      db.updateJob(seeded.id, { plan: updatedPlan });
      const thirdRes = await fetch(`${base}/api/jobs/${seeded.id}/prepare-dub-audio`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
      });
      const thirdBody = await thirdRes.json() as { prepared: boolean; cached: boolean; cacheKey: string };
      expect(thirdBody.prepared).toBe(true);
      expect(thirdBody.cached).toBe(false);
      expect(thirdBody.cacheKey).not.toBe(firstBody.cacheKey);
      expect(ttsCalls).toBe(2);
    } finally {
      server.close();
      db.close();
    }
  });

  it('allows ..-prefixed regular filenames inside workDir while rejecting parent traversal', () => {
    const root = makeTmpDir('wb-dub-rel-');
    const workDir = join(root, 'job');
    mkdirSync(join(workDir, 'inputs'), { recursive: true });
    writeFileSync(join(root, 'outside.wav'), 'outside');
    const dotDotPrefixed = join(workDir, 'inputs/..dub.wav');
    const rootDotDotPrefixed = join(workDir, '..dub.wav');
    writeFileSync(dotDotPrefixed, 'inside-inputs');
    writeFileSync(rootDotDotPrefixed, 'inside-root');

    expect(resolveInsideRegularFile(workDir, 'inputs/..dub.wav')?.absPath).toBe(realpathSync(dotDotPrefixed));
    expect(resolveInsideRegularFile(workDir, '..dub.wav')?.absPath).toBe(realpathSync(rootDotDotPrefixed));
    expect(resolveInsideRegularFile(workDir, '../outside.wav')).toBeNull();
    expect(resolveInsideRegularFile(workDir, '..')).toBeNull();
  });
});
