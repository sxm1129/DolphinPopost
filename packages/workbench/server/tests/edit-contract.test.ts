import { mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it, vi } from 'vitest';
import { createRecipeForPreset } from '../../shared/recipe.ts';
import type { EditTrack, JobPlan, JobRecord } from '../../shared/types.ts';
import { ConfigStore } from '../config.ts';
import { EditTickets, checkEditProfile, editWireBody } from '../edit-contract.ts';
import { editHistory, rememberEdit } from '../edit-history.ts';
import type { ChildRunner } from '../pipeline.ts';
import { editInputKey, sourceEditPlan } from '../source-edit.ts';

const body = { model:'demo', duration:15, resolution:'720P', ratio:'16:9', generate_audio:false, prompt:'edit',
  reference_images:['target'], reference_videos:['clip'] };
const profile = { model_name:'demo', profile_revision:'a', scenarios:[], parameters:{} };
it('checks exact model, ranges, accepted fields and media limits even on empty scenario lists', () => {
  expect(checkEditProfile(profile,body,25)).toContain('尚无已验证');
  for (const invalid of [
    { model_name:'other' }, { profile_revision:'' }, { scenarios:[{ required_fields:['first_frame_image'] }] },
    { parameters:{duration:{ maximum:14 }} }, { parameters:{resolution:{enum:['480P']}} },
    { media_limits:{max_video_seconds:14} }, { media_limits:{max_images:0} }, { media_limits:{max_image_bytes:24} },
    { media_limits:{max_video_bytes:99} },
  ]) expect(() => checkEditProfile({...profile,...invalid},body,25,100)).toThrow();
  const scenario = { required_fields:['reference_videos','reference_images'] };
  expect(checkEditProfile({...profile,scenarios:[scenario]},body,25,100)).toBeUndefined();
});

it('encodes the exact image, video and audio choice and isolates confirmed successes by provider credentials', () => {
  const home = mkdtempSync(join(tmpdir(),'wb-edit-success-'));
  try {
    const cfg = new ConfigStore({ workbenchHome:home, env:{ HOME:home, MAAS_API_KEY:'unit', MAAS_BASE_URL:'https://example.invalid' } }).getResolved();
    const img = join(home,'target.jpg'), video = join(home,'video.mp4');
    writeFileSync(img,'a');
    writeFileSync(video,'b');
    expect(editWireBody(body.model,body.resolution,{prompt:body.prompt,seconds:15,aspect:body.ratio,
      audio:false,images:[img],videos:[video]})).toEqual({...body,reference_videos:['data:video/mp4;base64,Yg=='],
        reference_images:['data:image/jpeg;base64,YQ==']});
    const encode = () => editWireBody(body.model,body.resolution,{prompt:body.prompt,seconds:15,aspect:body.ratio,
      audio:false,images:[img],videos:[video]});
    try {
      vi.stubEnv('POPOST_MEDIA_MAX_TOTAL_UPLOAD_BYTES','40');
      expect(encode).toThrow(/总量/);
      vi.stubEnv('POPOST_MEDIA_MAX_TOTAL_UPLOAD_BYTES','500');
      vi.stubEnv('POPOST_MEDIA_MAX_UPLOAD_BYTES','1');
      writeFileSync(video,'bb');
      expect(encode).toThrow(/单个/);
      vi.stubEnv('MAAS_VIDEO_REF_IMAGES_FIELD','custom');
      expect(encode).toThrow(/字段/);
    } finally { vi.unstubAllEnvs(); }
    const row = { model:'demo', seconds:15, resolution:'720P', aspect:'16:9' };
    for (const receipt of ['invalid','{"pending":true}','{"task":"legacy"}','{"quoted":true}']) {
      rememberEdit(cfg,receipt,row);
    }
    expect(editHistory(cfg)).toEqual([]);
    for (let i=0;i<2;i++) rememberEdit(cfg,'{"task":"private-job","quoted":true}',row);
    expect(editHistory(cfg)).toEqual([{ ...row, completedAt: expect.any(String) }]);
    expect(editHistory({...cfg,apiKey:'other'})).toEqual([]);
    expect(editHistory({...cfg,baseUrl:'https://other.invalid'})).toEqual([]);
    expect(readFileSync(img,'utf8')).toBe('a');
  } finally { rmSync(home,{recursive:true,force:true}); }
});

it('EditTickets.prepare strips API secrets and POPOST_HOME (including case variants) from child subprocess env across hybrid, multi-layer, and single-layer paths', async () => {
  const home = mkdtempSync(join(tmpdir(), 'wb-edit-env-'));
  const prevEnv = {
    MAAS_API_KEY: process.env.MAAS_API_KEY,
    maas_api_key: process.env.maas_api_key,
    POPOST_API_KEY: process.env.POPOST_API_KEY,
    POPOST_LLM_KEY: process.env.POPOST_LLM_KEY,
    POPOST_BASE_URL: process.env.POPOST_BASE_URL,
    POPOST_HOME: process.env.POPOST_HOME,
    popost_home: process.env.popost_home,
    WB_KEEP_TEST_ENV: process.env.WB_KEEP_TEST_ENV,
  };
  try {
    process.env.MAAS_API_KEY = 'secret-maas';
    process.env.maas_api_key = 'secret-maas-lower';
    process.env.POPOST_API_KEY = 'secret-popost';
    process.env.POPOST_LLM_KEY = 'secret-llm';
    process.env.POPOST_BASE_URL = 'https://secret.invalid';
    process.env.POPOST_HOME = '/tmp/secret-popost-home';
    process.env.popost_home = '/tmp/secret-popost-home-lower';
    process.env.WB_KEEP_TEST_ENV = 'kept';

    const cfg = new ConfigStore({
      workbenchHome: home,
      env: { HOME: home, MAAS_API_KEY: 'secret-maas', MAAS_BASE_URL: 'https://example.invalid' },
    }).getResolved();

    const makePng = (p: string) =>
      writeFileSync(
        p,
        Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'),
      );

    const mockFetch: typeof fetch = async (url) => {
      const s = String(url);
      if (s.endsWith('/v1/models')) return Response.json({ data: [{ id: 'demo', output_modality: 'video' }] });
      if (s.endsWith('/v1/video/integration-profile')) return new Response('not found', { status: 404 });
      throw new Error(`unexpected fetch ${s}`);
    };

    const assertEnvStripped = (env: NodeJS.ProcessEnv | undefined, label: string) => {
      expect(env, `${label} must pass explicit env`).toBeDefined();
      expect(env!.WB_KEEP_TEST_ENV, `${label} keeps non-secret env`).toBe('kept');
      for (const key of [
        'MAAS_API_KEY',
        'maas_api_key',
        'POPOST_API_KEY',
        'POPOST_LLM_KEY',
        'POPOST_BASE_URL',
        'POPOST_HOME',
        'popost_home',
      ]) {
        expect(Object.hasOwn(env!, key), `${label} must strip ${key}`).toBe(false);
      }
    };

    const tickets = new EditTickets();

    // 1. Single-layer source edit (prepareLayerReferenceImages -> ffprobe)
    {
      const workDir = join(home, 'single');
      mkdirSync(join(workDir, 'inputs'), { recursive: true });
      const refClip = join(workDir, 'inputs/ref-clip.mp4');
      const img = join(workDir, 'inputs/person.png');
      writeFileSync(refClip, 'video-bytes');
      makePng(img);
      const job: JobRecord = {
        id: 'job-single-env',
        title: 'single',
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
        models: { llm: '', image: '', video: 'demo', videoResolution: '720P', tts: '' },
        plan: null,
        estimate: null,
        result: null,
        errorMessage: null,
        workDir,
        createdAt: '2026-12-30T00:00:00Z',
        updatedAt: '2026-12-30T00:00:00Z',
        assets: [
          { id: 'c1', jobId: 'job-single-env', role: 'ref_clip', filename: 'ref-clip.mp4', relPath: 'inputs/ref-clip.mp4', mime: 'video/mp4', sizeBytes: 11, url: '', createdAt: '' },
          { id: 'p1', jobId: 'job-single-env', role: 'person_image', filename: 'person.png', relPath: 'inputs/person.png', mime: 'image/png', sizeBytes: 68, url: '', createdAt: '' },
        ],
      };
      job.plan = sourceEditPlan(job, 4, 1, 320, 180, '16:9');
      const captured: Array<NodeJS.ProcessEnv | undefined> = [];
      const runner: ChildRunner = async (_cmd, _args, opts) => {
        captured.push(opts?.env);
        return { code: 0, stdout: JSON.stringify({ streams: [{ width: 100, height: 100 }] }), stderr: '' };
      };
      await tickets.prepare(job, cfg, [], new AbortController().signal, mockFetch, [], runner);
      expect(captured.length).toBeGreaterThan(0);
      for (const env of captured) assertEnvStripped(env, 'single-layer');
    }

    // 2. Multi-layer layered_mux (buildLayerExecutionSpecs -> ffprobe)
    {
      const workDir = join(home, 'multi');
      mkdirSync(join(workDir, 'inputs/layers'), { recursive: true });
      mkdirSync(join(workDir, 'project/assets/layers'), { recursive: true });
      writeFileSync(join(workDir, 'inputs/ref-clip.mp4'), 'video-bytes');
      makePng(join(workDir, 'inputs/layers/p1.png'));
      makePng(join(workDir, 'inputs/layers/g1.png'));
      const recipe = createRecipeForPreset('portrait_and_product');
      recipe.layers[0]!.kind = 'person_full';
      recipe.layers[0]!.refAssetIds = ['a1'];
      recipe.layers[1]!.refAssetIds = ['a2'];
      const track1: EditTrack = { fps: 8, label: 0, points: [{ t: 0, box: [0, 0, 0.4, 0.8], others: [] }] };
      const track2: EditTrack = { fps: 8, label: 39, points: [{ t: 0, box: [0.5, 0.2, 0.4, 0.6], others: [] }] };
      const job: JobRecord = {
        id: 'job-multi-env',
        title: 'multi',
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
        models: { llm: '', image: '', video: 'demo', videoResolution: '720P', tts: '' },
        plan: null,
        recipe,
        estimate: null,
        result: null,
        errorMessage: null,
        workDir,
        createdAt: '2026-12-30T00:00:00Z',
        updatedAt: '2026-12-30T00:00:00Z',
        assets: [
          { id: 'c1', jobId: 'job-multi-env', role: 'ref_clip', filename: 'ref-clip.mp4', relPath: 'inputs/ref-clip.mp4', mime: 'video/mp4', sizeBytes: 11, url: '', createdAt: '' },
          { id: 'a1', jobId: 'job-multi-env', role: 'layer_ref_image', filename: 'p1.png', relPath: 'inputs/layers/p1.png', mime: 'image/png', sizeBytes: 68, url: '', createdAt: '' },
          { id: 'a2', jobId: 'job-multi-env', role: 'layer_ref_image', filename: 'g1.png', relPath: 'inputs/layers/g1.png', mime: 'image/png', sizeBytes: 68, url: '', createdAt: '' },
        ],
      };
      const basePlan = sourceEditPlan(job, 4, 1, 384, 216, '16:9');
      basePlan.layerTracks = { 'layer-person-1': track1, 'layer-product-1': track2 };
      basePlan.layerStrategyResolved = 'layered_mux';
      basePlan.layerConflictPolicy = 'z_order';
      job.plan = basePlan;
      const captured: Array<NodeJS.ProcessEnv | undefined> = [];
      const runner: ChildRunner = async (_cmd, _args, opts) => {
        captured.push(opts?.env);
        return { code: 0, stdout: JSON.stringify({ streams: [{ width: 100, height: 100 }] }), stderr: '' };
      };
      await tickets.prepare(job, cfg, [], new AbortController().signal, mockFetch, [], runner);
      expect(captured.length).toBeGreaterThan(0);
      for (const env of captured) assertEnvStripped(env, 'multi-layer');
    }

    // 3. Hybrid windows (buildHybridExecutionPlan -> ffmpeg / ffprobe)
    {
      const workDir = join(home, 'hybrid');
      mkdirSync(join(workDir, 'inputs'), { recursive: true });
      mkdirSync(join(workDir, 'project/assets'), { recursive: true });
      writeFileSync(join(workDir, 'inputs/ref-clip.mp4'), Buffer.alloc(1024, 1));
      makePng(join(workDir, 'inputs/target.png'));
      const recipe = createRecipeForPreset('portrait_swap');
      recipe.layers[0]!.refAssetIds = ['img-1'];
      recipe.shotPolicies = [
        { shotIndex: 0, policy: 'local_edit' },
        { shotIndex: 1, policy: 'keep_original' },
      ];
      const job: JobRecord = {
        id: 'job-hybrid-env',
        title: 'hybrid',
        status: 'awaiting_confirm',
        stage: 'plan',
        autoRun: false,
        topic: '',
        trimStartSec: 0,
        trimEndSec: 8,
        refVideoDurationSec: 8,
        anchorStrategy: 'source_edit',
        editTarget: 'person',
        voiceMode: 'native_host',
        refAudioText: '',
        models: { llm: '', image: '', video: 'demo', videoResolution: '720P', tts: '' },
        recipe,
        assets: [
          { id: 'clip-1', jobId: 'job-hybrid-env', role: 'ref_clip', filename: 'ref-clip.mp4', relPath: 'inputs/ref-clip.mp4', mime: 'video/mp4', sizeBytes: 1024, url: '', createdAt: '' },
          { id: 'img-1', jobId: 'job-hybrid-env', role: 'person_image', filename: 'target.png', relPath: 'inputs/target.png', mime: 'image/png', sizeBytes: 68, url: '', createdAt: '' },
        ],
        workDir,
        createdAt: '2026-12-30T00:00:00Z',
        updatedAt: '2026-12-30T00:00:00Z',
        plan: null,
        result: null,
        estimate: null,
        errorMessage: null,
      };
      const plan: JobPlan = {
        planVersion: 'v1',
        editInputKey: editInputKey(job),
        editShotSpans: [
          { shotIndex: 0, fromSec: 0, toSec: 4 },
          { shotIndex: 1, fromSec: 4, toSec: 8 },
        ],
        referenceDurationSec: 8,
        canvasWidth: 320,
        canvasHeight: 180,
        aspect: '16:9',
        maxClipSec: 15,
        shotCount: 2,
        hasSplitScreen: false,
        beats: [],
        anchorPrompt: '',
        shots: [
          {
            id: 'source-edit',
            kind: 'host_talk',
            seconds: 8,
            aspect: '16:9',
            prompt: '替换为图片1中的人物，保持原服装和光线。',
            timelineStartSec: 0,
            timelineEndSec: 8,
          },
        ],
      };
      job.plan = plan;
      const captured: Array<NodeJS.ProcessEnv | undefined> = [];
      const runner: ChildRunner = async (_cmd, args, opts) => {
        captured.push(opts?.env);
        const out = args.at(-1)!;
        if (out.endsWith('.mp4')) {
          mkdirSync(join(out, '..'), { recursive: true });
          writeFileSync(out, Buffer.alloc(256, 4));
        }
        return { code: 0, stdout: JSON.stringify({ streams: [{ width: 100, height: 100 }] }), stderr: '' };
      };
      await tickets.prepare(job, cfg, [], new AbortController().signal, mockFetch, [], runner);
      expect(captured.length).toBeGreaterThan(0);
      for (const env of captured) assertEnvStripped(env, 'hybrid-windows');
    }
  } finally {
    for (const [key, value] of Object.entries(prevEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(home, { recursive: true, force: true });
  }
});
