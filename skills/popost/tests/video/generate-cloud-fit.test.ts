/**
 * `popost video generate video` fits a picture the model does not take before it uploads it (picture-fit.ts), against
 * the in-memory platform. ffmpeg is faked: it says the size it decodes a picture at and writes the fitted copy at the
 * size the plan asks for (the copy itself is tested with the real ffmpeg in generate-picture-fit.test.ts).
 */
import { describe, expect, it } from 'vitest';
import { sniffImage } from '../../src/core/image';
import { sha256 } from '../../src/core/util';
import { PopostClient } from '../../src/providers/api';
import { defaultTaskDir } from '../../src/providers/paths';
import { clipStanding } from '../../src/video/generate/approved';
import { cloudSettings, agreeToPrice, GenerateError, makeClip, requestKey, type CloudSettings } from '../../src/video/generate/cloud';
import { DEFAULT_PICTURE_LIMITS, fitKey, fitPlan } from '../../src/video/generate/picture-fit';
import type { TestRuntime } from '../../src/testing/memory';
import { cli, ok, ORIGIN, tinyPng, type Json } from '../image-helpers';
import { CLIP, MODEL, scene } from './video-api-fake';

const TALL = tinyPng([200, 10, 10], 362, 1086);

/** ffmpeg as the fit runs it: showinfo gives `decoded`; a fit writes a picture of the canvas its arguments name. */
const withFfmpeg = (rt: TestRuntime, decoded: string, runs: string[][]): TestRuntime => ({
  ...rt,
  programs: {
    parallelism: 1,
    tempDir: async (prefix) => {
      const dir = '/tmp/' + prefix + runs.length;
      await rt.fs.mkdir(dir);
      return dir;
    },
    run: async (argv) => {
      runs.push([...argv]);
      if (argv.includes('showinfo')) return { code: 0, stdout: new Uint8Array(), stderr: '[Parsed_showinfo_0 @ 0x1] n:   0 pts:      0 s:' + decoded + ' i:P\n' };
      const graph = argv.join(' ');
      const size = /crop=(\d+):(\d+)/.exec(graph) ?? /scale=(\d+):(\d+)/.exec(graph);
      await rt.fs.writeFile(argv[argv.length - 1] as string, tinyPng([90, 20, 20], Number(size?.[1]), Number(size?.[2])));
      return { code: 0, stdout: new Uint8Array(), stderr: '' };
    },
  },
});

const request = async (rt: TestRuntime, body: Json): Promise<string> => {
  await rt.fs.writeFile('/work/req.json', JSON.stringify(body));
  return '/work/req.json';
};

const generate = (rt: TestRuntime, ...args: string[]) => cli(rt, 'video', 'generate', ...args);

describe('a picture the video model does not take', () => {
  it.each([true, false])('retains the old fitted key when a charged task lost its reply (requested silence: %s)', async (silent) => {
    const { rt: base, api, stub } = await scene();
    if (silent) stub.set('GET', '/videos/models', () => ok({ models: [] }));
    const rt = withFfmpeg(base, '362x1086', []);
    await rt.fs.writeFile('/work/tall.png', TALL);
    const prompt = 'old request';
    const req = await request(rt, { prompt, images: ['/work/tall.png'], ...(silent ? { audio: false } : {}) });
    expect((await generate(rt, 'video', req, '/work/out.mp4')).code).toBe(3);
    const dir = rt.path.join(defaultTaskDir(rt), 'videos');
    const file = rt.path.join(dir, (await rt.fs.readdir(dir))[0]!);
    const record = JSON.parse(await rt.fs.readText(file)) as Json;
    const key = requestKey('video', {
      model: null, resolution: null, prompt, seconds: 5, aspect: null,
      images: [sha256(TALL) + ':' + fitKey(fitPlan(362, 1086, DEFAULT_PICTURE_LIMITS)!)], videos: [], audios: [],
    });
    // A previous CLI left only its quote on disk, even though the server accepted attempt two.
    const { quote, uploads } = record;
    await rt.fs.writeFile(rt.path.join(dir, key + '.json'), JSON.stringify({ key, attempt: 2, quote, uploads }));
    await rt.fs.rm(file);
    await new PopostClient(rt).request('POST', '/videos/generations', {
      body: { ...JSON.parse(quote.body), quoteId: quote.quoteId, prompt, idempotencyKey: key + '.2' },
    });
    expect(api.balance).toBe(475);
    const retry = await generate(rt, 'video', req, '/work/out.mp4', '--yes');
    expect(retry.data).toMatchObject({ task: 'vt_1', key });
    expect(stub.calls('POST', '/videos/generations').map(call => call.json?.idempotencyKey)).toEqual([key + '.2', key + '.2']);
    expect([api.tasks.size, api.balance]).toEqual([1, 475]);
  });

  it('is padded before it is uploaded, the result says so, and the call that picks the clip up fits nothing again', async () => {
    const s = await scene({ POPOST_GEN_MAX_CREDITS: '60' });
    const runs: string[][] = [];
    const rt = withFfmpeg(s.rt, '362x1086', runs);
    await rt.fs.writeFile('/work/tall.png', TALL);
    const req = await request(rt, { prompt: 'a bottle on a desk', seconds: 5, images: ['/work/tall.png'] });
    const sent = await generate(rt, 'video', req, '/work/out.mp4', '--no-wait');
    expect(sent.code, sent.stderr).toBe(4);
    const fitted = [{ file: '/work/tall.png', was: '362x1086', now: '435x1086', how: expect.stringMatching(/^padded left and right to 435x1086 .*blurred, darkened copy.*nothing of the picture was cut/) }];
    expect(sent.data.pending).toMatchObject({ task: 'vt_1', fitted });
    // What went up is the fitted copy; the user's file is as it was.
    const uploaded = s.stub.calls('POST', '/videos/uploads')[0]?.json;
    expect(sniffImage(s.stub.uploads.get('vu_1') as Uint8Array)).toMatchObject({ width: 435, height: 1086 });
    expect(uploaded).toMatchObject({ kind: 'image', mimeType: 'image/png', sha256: sha256(s.stub.uploads.get('vu_1') as Uint8Array) });
    expect(await rt.fs.readFile('/work/tall.png')).toEqual(TALL);
    expect(runs.length).toBe(2);
    const done = await generate(rt, 'video', req, '/work/out.mp4');
    expect(done.code, done.stderr).toBe(0);
    expect(done.data).toMatchObject({ chargedCredits: 0, task: 'vt_1', fitted });
    expect([runs.length, s.stub.calls('POST', '/videos/generations').length]).toEqual([2, 1]);
  });

  it('picks up the original fit even when the model has different picture limits on retry', async () => {
    const { rt: base, stub, api } = await scene({ POPOST_GEN_MAX_CREDITS: '60' });
    const runs: string[][] = [];
    const rt = withFfmpeg(base, '362x1086', runs);
    await rt.fs.writeFile('/work/tall.png', TALL);
    const req = await request(rt, { prompt: 'a bottle', firstFrame: '/work/tall.png' });
    const sent = await generate(rt, 'video', req, '/work/out.mp4', '--no-wait');
    expect(sent.data.pending).toMatchObject({ task: 'vt_1', fitted: [{ now: '435x1086' }] });
    stub.set('GET', '/videos/models', () => ok({ models: [{ ...MODEL, pictureLimits: { minRatio: 0.5 } }], default: 'video-a' }));
    const done = await generate(rt, 'video', req, '/work/out.mp4');
    expect(done.data).toMatchObject({ task: 'vt_1', chargedCredits: 0, fitted: sent.data.pending.fitted });
    expect([runs.length, api.tasks.size, api.balance]).toEqual([2, 1, 475]);
  });

  it('is held to the limits the models list gives the model, and a picture inside them goes as it is', async () => {
    const s = await scene({ POPOST_GEN_MAX_CREDITS: '60' });
    s.stub.set('GET', '/videos/models', () => ok({ models: [{ ...MODEL, pictureLimits: { minRatio: 0.5, maxRatio: 2, minSide: 320, maxSide: 4096 } }], default: 'video-a' }));
    const runs: string[][] = [];
    const rt = withFfmpeg(s.rt, '450x1000', runs);
    await rt.fs.writeFile('/work/narrow.png', tinyPng([10, 10, 200], 450, 1000));
    await rt.fs.writeFile('/work/square.png', tinyPng([10, 200, 10], 400));
    const r = await generate(rt, 'video', await request(rt, { prompt: 'a lamp', seconds: 5, images: ['/work/narrow.png', '/work/square.png'] }), '/work/out.mp4');
    expect(r.code, r.stderr).toBe(0);
    expect(r.data.fitted).toEqual([{ file: '/work/narrow.png', was: '450x1000', now: '500x1000', how: expect.stringContaining('width/height from 0.5 to 2 and sides of 320 to 4096 px') }]);
    expect(s.stub.uploads.get('vu_2')).toEqual(tinyPng([10, 200, 10], 400));
  });

  it('is refused before anything is sent where no ffmpeg can fit it', async () => {
    const { rt, stub } = await scene({ POPOST_GEN_MAX_CREDITS: '60' });
    await rt.fs.writeFile('/work/tall.png', TALL);
    const r = await generate(rt, 'video', await request(rt, { prompt: 'a bottle', seconds: 5, firstFrame: '/work/tall.png' }), '/work/out.mp4');
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/tall\.png is 362x1086 and the video model takes width\/height from 0\.4 to 2\.5 .*padded, never cut.*needs ffmpeg.*Nothing was sent\./);
    expect([stub.calls('POST', '/videos/uploads').length, stub.calls('POST', '/videos/quote').length]).toEqual([0, 0]);
  });
});

describe('credit validation on quotes and tasks', () => {
  const settings: CloudSettings = { maxCredits: 0, waitMinutes: 1, yes: true, gate: { approve: [] } };

  it.each([NaN, -1, 1.5, Infinity])('rejects invalid quote price %s in agreeToPrice even with maxCredits 0 and yes true', (credits) => {
    expect(() => agreeToPrice(settings, { credits, balance: 500 })).toThrow(GenerateError);
    expect(() => agreeToPrice(settings, { credits, balance: 500 })).toThrow(/Invalid credit price/);
  });

  it.each([NaN, Infinity])('rejects non-finite balance %s in agreeToPrice', (balance) => {
    expect(() => agreeToPrice(settings, { credits: 25, balance })).toThrow(GenerateError);
    expect(() => agreeToPrice(settings, { credits: 25, balance })).toThrow(/Invalid credit balance/);
  });

  it.each([-1, 1.5, '25', null])('rejects invalid POST /videos/quote credits (%j) without bypassing agreeToPrice', async (credits) => {
    const { rt, stub } = await scene({ POPOST_GEN_MAX_CREDITS: '0' });
    stub.set('POST', '/videos/quote', () => ok({ quoteId: 'vq_bad', credits, balance: 500 }));
    const req = await request(rt, { prompt: 'bad quote', seconds: 5 });
    const r = await generate(rt, 'video', req, '/work/out.mp4', '--confirm', '--max-credits', '0');
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/without a quote id or a valid price; nothing was charged/);
    expect(stub.calls('POST', '/videos/generations')).toHaveLength(0);
  });

  it('does not reuse a cached quote on disk whose credits are negative', async () => {
    const { rt, stub, api } = await scene({ POPOST_GEN_MAX_CREDITS: '0' });
    const req = await request(rt, { prompt: 'tampered quote', seconds: 5 });
    expect((await generate(rt, 'video', req, '/work/out.mp4')).code).toBe(3);
    const dir = rt.path.join(defaultTaskDir(rt), 'videos');
    const file = rt.path.join(dir, (await rt.fs.readdir(dir))[0]!);
    const record = JSON.parse(await rt.fs.readText(file)) as Json;
    record.quote.price.credits = -1;
    await rt.fs.writeFile(file, JSON.stringify(record));
    const r = await generate(rt, 'video', req, '/work/out.mp4', '--confirm', '--max-credits', '0');
    expect(r.code).toBe(3);
    expect(r.data.confirm).toMatchObject({ credits: 25 });
    expect([stub.calls('POST', '/videos/generations').length, api.balance]).toEqual([0, 500]);
  });

  it.each([-1, 1.5, '25'])('rejects invalid POST /videos/generations credits (%j) and saves taskId so retries do not double-submit', async (credits) => {
    const { rt, stub, api } = await scene({ POPOST_GEN_MAX_CREDITS: '60' });
    stub.set('POST', '/videos/generations', () => {
      api.tasks.set('vt_1', { id: 'vt_1', status: 'succeeded', credits: 25 } as never);
      return ok({ id: 'vt_1', status: 'queued', credits });
    });
    const req = await request(rt, { prompt: 'bad charge', seconds: 5 });
    const first = await generate(rt, 'video', req, '/work/out.mp4', '--no-wait');
    expect(first.code).toBe(1);
    expect(first.stderr).toMatch(/invalid credit charge.*without paying twice/);
    const dir = rt.path.join(defaultTaskDir(rt), 'videos');
    const file = rt.path.join(dir, (await rt.fs.readdir(dir))[0]!);
    const saved = JSON.parse(await rt.fs.readText(file)) as Json;
    expect(saved.taskId).toBe('vt_1');
    expect(saved.paid).toBeUndefined();
    stub.set('GET', '/videos/generations', () => ok({ id: 'vt_1', status: 'queued' }));
    const retry = await generate(rt, 'video', req, '/work/out.mp4', '--no-wait');
    expect(retry.code).toBe(4);
    expect(retry.data.pending).toMatchObject({ task: 'vt_1', chargedCredits: 0 });
    expect(stub.calls('POST', '/videos/generations')).toHaveLength(1);
  });

  it.each([NaN, Infinity, -1, 1.5])('rejects invalid task.credits and done.credits (%s) on makeClip, while allowing omitted credits', async (badCredits) => {
    const { rt } = await scene({ POPOST_GEN_MAX_CREDITS: '60' });
    const baseClient = new PopostClient(rt);
    let mode: 'bad-create' | 'bad-done' = 'bad-create';
    const fakeClient = {
      request: async (method: 'GET' | 'POST', path: string, opts?: unknown) => {
        if (method === 'POST' && path === '/videos/quote') return { quoteId: 'vq_1', quoteExpiresAt: '2026-12-30T23:59:59Z', credits: 25, balance: 500 };
        if (method === 'POST' && path === '/videos/generations') {
          return mode === 'bad-create'
            ? { id: 'vt_x', status: 'succeeded', credits: badCredits }
            : { id: 'vt_x', status: 'queued' };
        }
        if (method === 'GET' && path === '/videos/generations') return { id: 'vt_x', status: 'succeeded', credits: badCredits };
        return baseClient.request(method, path, opts as never);
      },
    } as unknown as PopostClient;
    const s: CloudSettings = { maxCredits: 60, waitMinutes: 1, yes: false, gate: { approve: [] } };
    await expect(makeClip(rt, fakeClient, s, { prompt: 'bad-create-' + String(badCredits), seconds: 5 }, '/work/out.mp4')).rejects.toThrow(/invalid credit charge/);
    mode = 'bad-done';
    await expect(makeClip(rt, fakeClient, s, { prompt: 'bad-done-' + String(badCredits), seconds: 5 }, '/work/out.mp4')).rejects.toThrow(/invalid credit cost/);
    expect(await rt.fs.stat('/work/out.mp4')).toBeNull();
    const rtOk = await scene({ POPOST_GEN_MAX_CREDITS: '60' });
    const okClient = {
      request: async (method: 'GET' | 'POST', path: string, opts?: unknown) => {
        if (method === 'POST' && path === '/videos/generations') return { id: 'vt_ok', status: 'queued' };
        return new PopostClient(rtOk.rt).request(method, path, opts as never);
      },
    } as unknown as PopostClient;
    rtOk.stub.set('POST', '/videos/quote', () => ok({ quoteId: 'vq_ok', quoteExpiresAt: '2026-12-30T23:59:59Z', credits: 25, balance: 500 }));
    await expect(makeClip(rtOk.rt, okClient, { ...s, noWait: true }, { prompt: 'omitted', seconds: 5 }, '/work/out.mp4')).rejects.toMatchObject({ pending: { task: 'vt_ok', chargedCredits: 25 } });
  });

  it('[Batch7b] records paidUnrecorded tasks once on retry (immediate findTask, deferred poll, quote fallback) and skips legacy retries', async () => {
    const setupApproved = async (rt: TestRuntime) => {
      await rt.fs.mkdir('/proj/production');
      await rt.fs.mkdir('/proj/clips');
      await rt.fs.writeFile('/proj/production/approved-clips.json', JSON.stringify({
        plan: [{ file: 'clips/shot.mp4', request: 'req-1' }],
        clips: [],
      }));
      return '/proj/production/approved-clips.json';
    };
    const readApproved = async (rt: TestRuntime, file: string) => JSON.parse(await rt.fs.readText(file)) as {
      plan: Array<{ file: string; request: string; key?: string }>;
      clips: Array<{ key: string; credits: number; by: string }>;
    };
    const env = { POPOST_GEN_MAX_CREDITS: '60', POPOST_GEN_PROJECT: '/proj', POPOST_GEN_FILE: 'clips/shot.mp4', POPOST_GEN_REQUEST: 'req-1' };
    const video = { url: ORIGIN + '/files/clip.mp4', bytes: CLIP.length };
    const call = (rt: TestRuntime, prompt: string, noWait = false) =>
      makeClip(rt, new PopostClient(rt), cloudSettings(rt, { yes: false, noWait }), { prompt, seconds: 5 }, '/proj/clips/shot.mp4');

    // 1) Immediate findTask returns valid credits: records once, clears paidUnrecorded, 3rd run does not double-record.
    const s1 = await scene(env);
    const approved1 = await setupApproved(s1.rt);
    s1.stub.set('POST', '/videos/generations', () => {
      s1.api.tasks.set('vt_rec', { id: 'vt_rec', status: 'succeeded', credits: 25, video } as never);
      return ok({ id: 'vt_rec', status: 'queued', credits: -1 });
    });
    s1.stub.set('GET', '/videos/generations', () => ok({ id: 'vt_rec', status: 'succeeded', credits: 25, video }));
    await expect(call(s1.rt, 'recover immediate', true)).rejects.toThrow(/invalid credit charge/);
    const dir1 = s1.rt.path.join(defaultTaskDir(s1.rt), 'videos');
    const recFile1 = s1.rt.path.join(dir1, (await s1.rt.fs.readdir(dir1))[0]!);
    expect(JSON.parse(await s1.rt.fs.readText(recFile1))).toMatchObject({ taskId: 'vt_rec', paidUnrecorded: true });
    expect((await readApproved(s1.rt, approved1)).clips).toEqual([]);

    const retry1 = await call(s1.rt, 'recover immediate');
    expect(retry1).toMatchObject({ task: 'vt_rec', credits: 25, chargedCredits: 25 });
    const saved1 = JSON.parse(await s1.rt.fs.readText(recFile1)) as Json;
    expect(saved1.paid).toBe(25);
    expect(saved1.paidUnrecorded).toBeUndefined();
    expect((await readApproved(s1.rt, approved1)).clips).toHaveLength(1);
    expect((await readApproved(s1.rt, approved1)).clips[0]).toMatchObject({ credits: 25, by: 'plan' });

    const third1 = await call(s1.rt, 'recover immediate');
    expect(third1).toMatchObject({ task: 'vt_rec', chargedCredits: 0 });
    expect((await readApproved(s1.rt, approved1)).clips).toHaveLength(1);

    // 2) Deferred credits after --no-wait and polling: keeps paidUnrecorded while running without credits, records done.credits once.
    const s2 = await scene(env);
    const approved2 = await setupApproved(s2.rt);
    s2.stub.set('POST', '/videos/generations', () => ok({ id: 'vt_poll', status: 'queued', credits: 'bad' }));
    let polls = 0;
    s2.stub.set('GET', '/videos/generations', () => {
      polls += 1;
      if (polls <= 2) return ok({ id: 'vt_poll', status: 'queued' });
      return ok({ id: 'vt_poll', status: 'succeeded', credits: 30, video });
    });
    await expect(call(s2.rt, 'recover after poll', true)).rejects.toThrow(/invalid credit charge/);
    const dir2 = s2.rt.path.join(defaultTaskDir(s2.rt), 'videos');
    const recFile2 = s2.rt.path.join(dir2, (await s2.rt.fs.readdir(dir2))[0]!);
    await expect(call(s2.rt, 'recover after poll', true)).rejects.toMatchObject({ pending: { task: 'vt_poll', chargedCredits: 0 } });
    expect(JSON.parse(await s2.rt.fs.readText(recFile2))).toMatchObject({ paidUnrecorded: true });
    expect((await readApproved(s2.rt, approved2)).clips).toEqual([]);

    const done2 = await call(s2.rt, 'recover after poll');
    expect(done2).toMatchObject({ task: 'vt_poll', credits: 30, chargedCredits: 30 });
    const saved2 = JSON.parse(await s2.rt.fs.readText(recFile2)) as Json;
    expect(saved2.paid).toBe(30);
    expect(saved2.paidUnrecorded).toBeUndefined();
    expect((await readApproved(s2.rt, approved2)).clips).toHaveLength(1);
    expect((await readApproved(s2.rt, approved2)).clips[0]).toMatchObject({ credits: 30, by: 'plan' });

    const third2 = await call(s2.rt, 'recover after poll');
    expect(third2).toMatchObject({ task: 'vt_poll', chargedCredits: 0 });
    expect((await readApproved(s2.rt, approved2)).clips).toHaveLength(1);

    // 3) Quote fallback when succeeded task omits credits and paidUnrecorded is true.
    const s3 = await scene(env);
    const approved3 = await setupApproved(s3.rt);
    s3.stub.set('POST', '/videos/generations', () => ok({ id: 'vt_fb', status: 'queued', credits: -1 }));
    s3.stub.set('GET', '/videos/generations', () => ok({ id: 'vt_fb', status: 'succeeded', video }));
    await expect(call(s3.rt, 'recover quote fallback', true)).rejects.toThrow(/invalid credit charge/);
    const done3 = await call(s3.rt, 'recover quote fallback');
    expect(done3).toMatchObject({ task: 'vt_fb', chargedCredits: 25 });
    expect((await readApproved(s3.rt, approved3)).clips).toHaveLength(1);
    expect((await readApproved(s3.rt, approved3)).clips[0]).toMatchObject({ credits: 25, by: 'plan' });

    // 4) Legacy retry record without paidUnrecorded does NOT call recordClip.
    const s4 = await scene(env);
    const approved4 = await setupApproved(s4.rt);
    s4.stub.set('POST', '/videos/generations', () => ok({ id: 'vt_leg', status: 'queued', credits: -1 }));
    s4.stub.set('GET', '/videos/generations', () => ok({ id: 'vt_leg', status: 'succeeded', credits: 25, video }));
    await expect(call(s4.rt, 'legacy retry', true)).rejects.toThrow(/invalid credit charge/);
    const dir4 = s4.rt.path.join(defaultTaskDir(s4.rt), 'videos');
    const recFile4 = s4.rt.path.join(dir4, (await s4.rt.fs.readdir(dir4))[0]!);
    const legacy = JSON.parse(await s4.rt.fs.readText(recFile4)) as Json;
    delete legacy.paidUnrecorded;
    await s4.rt.fs.writeFile(recFile4, JSON.stringify(legacy));
    const done4 = await call(s4.rt, 'legacy retry');
    expect(done4).toMatchObject({ task: 'vt_leg', chargedCredits: 0 });
    expect((await readApproved(s4.rt, approved4)).clips).toEqual([]);
  });

  it('[Batch10b] persists paidBy alongside paidUnrecorded so retries without approval flags still record plan/user clips once', async () => {
    const setupApproved = async (rt: TestRuntime, withPlan: boolean) => {
      await rt.fs.mkdir('/proj/production');
      await rt.fs.mkdir('/proj/clips');
      await rt.fs.writeFile('/proj/production/approved-clips.json', JSON.stringify({
        plan: withPlan ? [{ file: 'clips/shot.mp4', request: 'req-plan' }] : [],
        clips: [],
      }));
      return '/proj/production/approved-clips.json';
    };
    const readApproved = async (rt: TestRuntime, file: string) => JSON.parse(await rt.fs.readText(file)) as {
      clips: Array<{ key: string; credits: number; by: string }>;
    };
    const video = { url: ORIGIN + '/files/clip.mp4', bytes: CLIP.length };
    const keyOf = (prompt: string) => requestKey('video', {
      model: null, resolution: null, prompt, seconds: 5, aspect: null, images: [], videos: [], audios: [],
    });

    // 1) standing='plan' + credits: -1 -> retry WITHOUT POPOST_GEN_REQUEST still records by: 'plan' and clears both flags.
    const planScene = await scene({ POPOST_GEN_MAX_CREDITS: '60', POPOST_GEN_PROJECT: '/proj', POPOST_GEN_FILE: 'clips/shot.mp4', POPOST_GEN_REQUEST: 'req-plan' });
    const planApproved = await setupApproved(planScene.rt, true);
    planScene.stub.set('POST', '/videos/generations', () => {
      planScene.api.tasks.set('vt_plan', { id: 'vt_plan', status: 'succeeded', credits: 25, video } as never);
      return ok({ id: 'vt_plan', status: 'queued', credits: -1 });
    });
    planScene.stub.set('GET', '/videos/generations', () => ok({ id: 'vt_plan', status: 'succeeded', credits: 25, video }));
    await expect(makeClip(planScene.rt, new PopostClient(planScene.rt), cloudSettings(planScene.rt, { yes: false, noWait: true }), { prompt: 'plan no flag', seconds: 5 }, '/proj/clips/shot.mp4')).rejects.toThrow(/invalid credit charge/);
    const planDir = planScene.rt.path.join(defaultTaskDir(planScene.rt), 'videos');
    const planRecFile = planScene.rt.path.join(planDir, (await planScene.rt.fs.readdir(planDir))[0]!);
    expect(JSON.parse(await planScene.rt.fs.readText(planRecFile))).toMatchObject({ taskId: 'vt_plan', paidUnrecorded: true, paidBy: 'plan' });

    const { POPOST_GEN_REQUEST: _req, POPOST_GEN_FILE: _file, POPOST_GEN_PROJECT: _proj, POPOST_GEN_MAX_CREDITS: _max, ...bareEnv } = planScene.rt.env;
    const bareRt: TestRuntime = { ...planScene.rt, env: bareEnv };
    const planRetry = await makeClip(bareRt, new PopostClient(bareRt), cloudSettings(bareRt, { yes: false }), { prompt: 'plan no flag', seconds: 5 }, '/proj/clips/shot.mp4');
    expect(planRetry).toMatchObject({ task: 'vt_plan', credits: 25, chargedCredits: 25 });
    const planSaved = JSON.parse(await planScene.rt.fs.readText(planRecFile)) as Json;
    expect(planSaved.paid).toBe(25);
    expect(planSaved.paidUnrecorded).toBeUndefined();
    expect(planSaved.paidBy).toBeUndefined();
    expect((await readApproved(planScene.rt, planApproved)).clips).toHaveLength(1);
    expect((await readApproved(planScene.rt, planApproved)).clips[0]).toMatchObject({ key: keyOf('plan no flag'), credits: 25, by: 'plan' });

    const planThird = await makeClip(bareRt, new PopostClient(bareRt), cloudSettings(bareRt, { yes: false }), { prompt: 'plan no flag', seconds: 5 }, '/proj/clips/shot.mp4');
    expect(planThird).toMatchObject({ task: 'vt_plan', chargedCredits: 0 });
    expect((await readApproved(planScene.rt, planApproved)).clips).toHaveLength(1);

    // 2) standing='user' + credits: -1 -> deferred poll retry WITHOUT --approve-unplanned keeps both flags while queued, records by: 'user' once, clears both flags.
    const userPrompt = 'user no flag';
    const userKey = keyOf(userPrompt);
    const userScene = await scene({ POPOST_GEN_MAX_CREDITS: '60', POPOST_GEN_PROJECT: '/proj' });
    const userApproved = await setupApproved(userScene.rt, false);
    userScene.stub.set('POST', '/videos/generations', () => ok({ id: 'vt_user', status: 'queued', credits: -1 }));
    let userPolls = 0;
    userScene.stub.set('GET', '/videos/generations', () => {
      userPolls += 1;
      if (userPolls <= 2) return ok({ id: 'vt_user', status: 'queued' });
      return ok({ id: 'vt_user', status: 'succeeded', credits: 30, video });
    });
    await expect(makeClip(userScene.rt, new PopostClient(userScene.rt), cloudSettings(userScene.rt, { yes: false, noWait: true, approve: [userKey] }), { prompt: userPrompt, seconds: 5 }, '/proj/clips/shot.mp4')).rejects.toThrow(/invalid credit charge/);
    const userDir = userScene.rt.path.join(defaultTaskDir(userScene.rt), 'videos');
    const userRecFile = userScene.rt.path.join(userDir, (await userScene.rt.fs.readdir(userDir))[0]!);
    expect(JSON.parse(await userScene.rt.fs.readText(userRecFile))).toMatchObject({ taskId: 'vt_user', paidUnrecorded: true, paidBy: 'user' });

    await expect(makeClip(userScene.rt, new PopostClient(userScene.rt), cloudSettings(userScene.rt, { yes: false, noWait: true }), { prompt: userPrompt, seconds: 5 }, '/proj/clips/shot.mp4')).rejects.toMatchObject({ pending: { task: 'vt_user', chargedCredits: 0 } });
    expect(JSON.parse(await userScene.rt.fs.readText(userRecFile))).toMatchObject({ paidUnrecorded: true, paidBy: 'user' });

    const userDone = await makeClip(userScene.rt, new PopostClient(userScene.rt), cloudSettings(userScene.rt, { yes: false }), { prompt: userPrompt, seconds: 5 }, '/proj/clips/shot.mp4');
    expect(userDone).toMatchObject({ task: 'vt_user', credits: 30, chargedCredits: 30 });
    const userSaved = JSON.parse(await userScene.rt.fs.readText(userRecFile)) as Json;
    expect(userSaved.paid).toBe(30);
    expect(userSaved.paidUnrecorded).toBeUndefined();
    expect(userSaved.paidBy).toBeUndefined();
    expect((await readApproved(userScene.rt, userApproved)).clips).toHaveLength(1);
    expect((await readApproved(userScene.rt, userApproved)).clips[0]).toMatchObject({ key: userKey, credits: 30, by: 'user' });

    const userThird = await makeClip(userScene.rt, new PopostClient(userScene.rt), cloudSettings(userScene.rt, { yes: false }), { prompt: userPrompt, seconds: 5 }, '/proj/clips/shot.mp4');
    expect(userThird).toMatchObject({ task: 'vt_user', chargedCredits: 0 });
    expect((await readApproved(userScene.rt, userApproved)).clips).toHaveLength(1);

    // 3) Invalid paidBy on disk is ignored by readRecord.
    const badScene = await scene({ POPOST_GEN_MAX_CREDITS: '60', POPOST_GEN_PROJECT: '/proj' });
    const badApproved = await setupApproved(badScene.rt, false);
    const badPrompt = 'bad paidBy';
    const badKey = keyOf(badPrompt);
    badScene.stub.set('POST', '/videos/generations', () => ok({ id: 'vt_badby', status: 'queued', credits: -1 }));
    badScene.stub.set('GET', '/videos/generations', () => ok({ id: 'vt_badby', status: 'succeeded', credits: 25, video }));
    await expect(makeClip(badScene.rt, new PopostClient(badScene.rt), cloudSettings(badScene.rt, { yes: false, noWait: true, approve: [badKey] }), { prompt: badPrompt, seconds: 5 }, '/proj/clips/shot.mp4')).rejects.toThrow(/invalid credit charge/);
    const badDir = badScene.rt.path.join(defaultTaskDir(badScene.rt), 'videos');
    const badRecFile = badScene.rt.path.join(badDir, (await badScene.rt.fs.readdir(badDir))[0]!);
    const badRecord = JSON.parse(await badScene.rt.fs.readText(badRecFile)) as Json;
    badRecord.paidBy = 'unplanned';
    await badScene.rt.fs.writeFile(badRecFile, JSON.stringify(badRecord));
    const badDone = await makeClip(badScene.rt, new PopostClient(badScene.rt), cloudSettings(badScene.rt, { yes: false }), { prompt: badPrompt, seconds: 5 }, '/proj/clips/shot.mp4');
    expect(badDone).toMatchObject({ task: 'vt_badby', credits: 25, chargedCredits: 25 });
    expect((await readApproved(badScene.rt, badApproved)).clips).toEqual([]);
  });

  it('[Batch11b] persists paidGate with paidUnrecorded to lock plan slots, recover outside-project gates, and ignore malformed paidGate', async () => {
    const setupApproved = async (rt: TestRuntime, withPlan: boolean) => {
      await rt.fs.mkdir('/proj/production');
      await rt.fs.mkdir('/proj/clips');
      await rt.fs.writeFile('/proj/production/approved-clips.json', JSON.stringify({
        plan: withPlan ? [{ file: 'clips/shot.mp4', request: 'req-plan' }] : [],
        clips: [],
      }));
      return '/proj/production/approved-clips.json';
    };
    const readApproved = async (rt: TestRuntime, file: string) => JSON.parse(await rt.fs.readText(file)) as {
      plan: Array<{ file: string; request: string; key?: string }>;
      clips: Array<{ key: string; file?: string; credits: number; by: string }>;
    };
    const video = { url: ORIGIN + '/files/clip.mp4', bytes: CLIP.length };
    const keyOf = (prompt: string) => requestKey('video', {
      model: null, resolution: null, prompt, seconds: 5, aspect: null, images: [], videos: [], audios: [],
    });

    // (A) standing='plan' + credits: -1 -> retry WITHOUT POPOST_GEN_REQUEST locks record.plan[0].key and blocks another key sharing file + requestHash.
    const planPrompt = 'plan lock gate';
    const planKey = keyOf(planPrompt);
    const planScene = await scene({ POPOST_GEN_MAX_CREDITS: '60', POPOST_GEN_PROJECT: '/proj', POPOST_GEN_FILE: 'clips/shot.mp4', POPOST_GEN_REQUEST: 'req-plan' });
    const planApproved = await setupApproved(planScene.rt, true);
    planScene.stub.set('POST', '/videos/generations', () => {
      planScene.api.tasks.set('vt_lock', { id: 'vt_lock', status: 'succeeded', credits: 25, video } as never);
      return ok({ id: 'vt_lock', status: 'queued', credits: -1 });
    });
    planScene.stub.set('GET', '/videos/generations', () => ok({ id: 'vt_lock', status: 'succeeded', credits: 25, video }));
    await expect(makeClip(planScene.rt, new PopostClient(planScene.rt), cloudSettings(planScene.rt, { yes: false, noWait: true }), { prompt: planPrompt, seconds: 5 }, '/proj/clips/shot.mp4')).rejects.toThrow(/invalid credit charge/);
    const planDir = planScene.rt.path.join(defaultTaskDir(planScene.rt), 'videos');
    const planRecFile = planScene.rt.path.join(planDir, (await planScene.rt.fs.readdir(planDir))[0]!);
    expect(JSON.parse(await planScene.rt.fs.readText(planRecFile))).toMatchObject({
      taskId: 'vt_lock',
      paidUnrecorded: true,
      paidBy: 'plan',
      paidGate: { project: '/proj', file: 'clips/shot.mp4', planned: 'req-plan' },
    });

    const { POPOST_GEN_REQUEST: _req, POPOST_GEN_FILE: _file, POPOST_GEN_PROJECT: _proj, POPOST_GEN_MAX_CREDITS: _max, ...bareEnv } = planScene.rt.env;
    const bareRt: TestRuntime = { ...planScene.rt, env: bareEnv };
    const planRetry = await makeClip(bareRt, new PopostClient(bareRt), cloudSettings(bareRt, { yes: false }), { prompt: planPrompt, seconds: 5 }, '/proj/clips/shot.mp4');
    expect(planRetry).toMatchObject({ task: 'vt_lock', credits: 25, chargedCredits: 25 });
    const planSaved = JSON.parse(await planScene.rt.fs.readText(planRecFile)) as Json;
    expect(planSaved.paid).toBe(25);
    expect(planSaved.paidUnrecorded).toBeUndefined();
    expect(planSaved.paidBy).toBeUndefined();
    expect(planSaved.paidGate).toBeUndefined();
    const afterPlan = await readApproved(planScene.rt, planApproved);
    expect(afterPlan.plan[0]?.key).toBe(planKey);
    expect(afterPlan.clips).toEqual([expect.objectContaining({ key: planKey, file: 'clips/shot.mp4', credits: 25, by: 'plan' })]);
    const otherKey = keyOf('different prompt same slot');
    expect(await clipStanding(planScene.rt, { project: '/proj', file: 'clips/shot.mp4', planned: 'req-plan', approve: [] }, otherKey)).toBe('unplanned');
    expect(await clipStanding(planScene.rt, { project: '/proj', file: 'clips/shot.mp4', planned: 'req-plan', approve: [] }, planKey)).toBe('agreed');

    // (B) --project /proj with out outside /proj + credits: -1 -> retry WITHOUT POPOST_GEN_PROJECT records via sent.paidGate, clears flags, 3rd run doesn't double-record.
    const outPrompt = 'outside project gate';
    const outKey = keyOf(outPrompt);
    const outScene = await scene({ POPOST_GEN_MAX_CREDITS: '60' });
    const outApproved = await setupApproved(outScene.rt, false);
    outScene.stub.set('POST', '/videos/generations', () => {
      outScene.api.tasks.set('vt_out', { id: 'vt_out', status: 'succeeded', credits: 28, video } as never);
      return ok({ id: 'vt_out', status: 'queued', credits: -1 });
    });
    outScene.stub.set('GET', '/videos/generations', () => ok({ id: 'vt_out', status: 'succeeded', credits: 28, video }));
    await expect(makeClip(outScene.rt, new PopostClient(outScene.rt), cloudSettings(outScene.rt, { yes: false, noWait: true, project: '/proj', approve: [outKey] }), { prompt: outPrompt, seconds: 5 }, '/work/outside.mp4')).rejects.toThrow(/invalid credit charge/);
    const outDir = outScene.rt.path.join(defaultTaskDir(outScene.rt), 'videos');
    const outRecFile = outScene.rt.path.join(outDir, (await outScene.rt.fs.readdir(outDir))[0]!);
    expect(JSON.parse(await outScene.rt.fs.readText(outRecFile))).toMatchObject({
      taskId: 'vt_out',
      paidUnrecorded: true,
      paidBy: 'user',
      paidGate: { project: '/proj' },
    });

    const outRetry = await makeClip(outScene.rt, new PopostClient(outScene.rt), cloudSettings(outScene.rt, { yes: false }), { prompt: outPrompt, seconds: 5 }, '/work/outside.mp4');
    expect(outRetry).toMatchObject({ task: 'vt_out', credits: 28, chargedCredits: 28 });
    const outSaved = JSON.parse(await outScene.rt.fs.readText(outRecFile)) as Json;
    expect(outSaved.paid).toBe(28);
    expect(outSaved.paidUnrecorded).toBeUndefined();
    expect(outSaved.paidBy).toBeUndefined();
    expect(outSaved.paidGate).toBeUndefined();
    expect((await readApproved(outScene.rt, outApproved)).clips).toEqual([expect.objectContaining({ key: outKey, credits: 28, by: 'user' })]);

    const outThird = await makeClip(outScene.rt, new PopostClient(outScene.rt), cloudSettings(outScene.rt, { yes: false }), { prompt: outPrompt, seconds: 5 }, '/work/outside.mp4');
    expect(outThird).toMatchObject({ task: 'vt_out', chargedCredits: 0 });
    expect((await readApproved(outScene.rt, outApproved)).clips).toHaveLength(1);

    // (C) Malformed paidGate on disk is ignored cleanly by readRecord, and unresolved paidBy without effectiveGate keeps flags intact.
    const malformedValues: unknown[] = ['bad', {}, { project: '' }, { project: 123 }, { project: '/proj', file: 42 }, { project: '/proj', planned: false }];
    for (const [idx, malformed] of malformedValues.entries()) {
      const badScene = await scene({ POPOST_GEN_MAX_CREDITS: '60' });
      const badApproved = await setupApproved(badScene.rt, false);
      const badPrompt = 'malformed gate ' + idx;
      const badKey = keyOf(badPrompt);
      badScene.stub.set('POST', '/videos/generations', () => ok({ id: 'vt_mg_' + idx, status: 'queued', credits: -1 }));
      badScene.stub.set('GET', '/videos/generations', () => ok({ id: 'vt_mg_' + idx, status: 'succeeded', credits: 25, video }));
      await expect(makeClip(badScene.rt, new PopostClient(badScene.rt), cloudSettings(badScene.rt, { yes: false, noWait: true, project: '/proj', approve: [badKey] }), { prompt: badPrompt, seconds: 5 }, '/work/outside-' + idx + '.mp4')).rejects.toThrow(/invalid credit charge/);
      const badDir = badScene.rt.path.join(defaultTaskDir(badScene.rt), 'videos');
      const badRecFile = badScene.rt.path.join(badDir, (await badScene.rt.fs.readdir(badDir))[0]!);
      const badRecord = JSON.parse(await badScene.rt.fs.readText(badRecFile)) as Json;
      badRecord.paidGate = malformed;
      await badScene.rt.fs.writeFile(badRecFile, JSON.stringify(badRecord));

      const badDone = await makeClip(badScene.rt, new PopostClient(badScene.rt), cloudSettings(badScene.rt, { yes: false }), { prompt: badPrompt, seconds: 5 }, '/work/outside-' + idx + '.mp4');
      expect(badDone).toMatchObject({ task: 'vt_mg_' + idx, credits: 25, chargedCredits: 25 });
      expect((await readApproved(badScene.rt, badApproved)).clips).toEqual([]);
      const kept = JSON.parse(await badScene.rt.fs.readText(badRecFile)) as Json;
      expect(kept).toMatchObject({ paid: 25, paidUnrecorded: true, paidBy: 'user' });
      expect(kept.paidGate).toBeUndefined();
    }
  });
});

describe('uploadUrl security hardening', () => {
  const settings: CloudSettings = { maxCredits: 60, waitMinutes: 1, yes: false, gate: { approve: [] } };

  it.each([
    'http://storage.example/upload',
    'https://169.254.169.254/latest/meta-data/',
    'https://10.0.0.1/upload',
    'https://172.16.0.1/upload',
    'https://192.168.1.1/upload',
    'https://[::ffff:a9fe:a9fe]/latest/meta-data/',
    'https://[::ffff:127.0.0.1]/upload',
    'https://metadata.google.internal/upload',
    'https://127.0.0.1:9000/upload',
    'http://127.0.0.1:9000/upload',
  ])('rejects disallowed uploadUrl %s when baseUrl is non-loopback without calling fetch', async (badUrl) => {
    const { rt, stub } = await scene({ POPOST_GEN_MAX_CREDITS: '60' });
    const putCalls: string[] = [];
    const guardedRt: TestRuntime = {
      ...rt,
      fetch: async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (init?.method === 'PUT' || (input instanceof Request && input.method === 'PUT')) putCalls.push(url);
        return rt.fetch(input, init);
      },
    };
    stub.set('POST', '/videos/uploads', () => ok({ uploadId: 'vu_bad', uploadUrl: badUrl, method: 'PUT', headers: {}, expiresAt: '2026-12-30T23:59:59Z' }));
    const client = new PopostClient(guardedRt, { baseUrl: 'https://popost.ai/api/open/v1' });
    await expect(makeClip(guardedRt, client, settings, { prompt: 'bad-' + badUrl, seconds: 5, images: ['/work/product.png'] }, '/work/out.mp4')).rejects.toMatchObject({ code: 'BAD_URL' });
    expect(putCalls).toEqual([]);
  });

  it('sends redirect: error, cancels and refuses 307 redirects without echoing location, handles BlockedFetchError, and permits loopback upload only for loopback baseUrl', async () => {
    const location = 'https://169.254.169.254/secret-redirect';
    let bodyCanceled = false;
    const seen: Array<{ url: string; method: string | undefined; redirect: RequestRedirect | undefined }> = [];
    const { rt, stub } = await scene({ POPOST_GEN_MAX_CREDITS: '60' });
    let mode: 'redirect' | 'blocked' | 'ok' = 'redirect';
    const customRt: TestRuntime = {
      ...rt,
      fetch: async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const method = init?.method ?? (input instanceof Request ? input.method : undefined);
        const redirect = init?.redirect ?? (input instanceof Request ? input.redirect : undefined);
        if (url.startsWith('https://storage.example/') || url.startsWith('http://127.0.0.1:3000/storage/')) {
          seen.push({ url, method, redirect });
          if (mode === 'blocked') throw Object.assign(new Error('raw blocked detail'), { name: 'BlockedFetchError' });
          if (mode === 'redirect') {
            const body = new ReadableStream({
              cancel: () => { bodyCanceled = true; },
            });
            return new Response(body, { status: 307, headers: { location } });
          }
          return new Response('', { status: 200 });
        }
        return rt.fetch(input, init);
      },
    };
    const client = new PopostClient(customRt, { baseUrl: 'https://popost.ai/api/open/v1' });

    stub.set('POST', '/videos/uploads', () => ok({ uploadId: 'vu_r', uploadUrl: 'https://storage.example/r', method: 'PUT', headers: {}, expiresAt: '2026-12-30T23:59:59Z' }));
    const redirErr = await makeClip(customRt, client, settings, { prompt: 'redir', seconds: 5, images: ['/work/product.png'] }, '/work/out.mp4').catch((e: unknown) => e);
    expect(redirErr).toBeInstanceOf(GenerateError);
    expect((redirErr as Error).message).toContain('redirect refused, HTTP 307');
    expect((redirErr as Error).message).not.toContain(location);
    expect(bodyCanceled).toBe(true);
    expect(seen).toEqual([{ url: 'https://storage.example/r', method: 'PUT', redirect: 'error' }]);

    mode = 'blocked';
    const blockedErr = await makeClip(customRt, client, settings, { prompt: 'blocked', seconds: 5, images: ['/work/product.png'] }, '/work/out.mp4').catch((e: unknown) => e);
    expect(blockedErr).toBeInstanceOf(GenerateError);
    expect((blockedErr as Error).message).toContain('this environment does not allow connections to storage.example');
    expect((blockedErr as Error).message).not.toContain('raw blocked detail');

    mode = 'ok';
    stub.set('POST', '/videos/uploads', () => ok({ uploadId: 'vu_local', uploadUrl: 'http://127.0.0.1:3000/storage/up_1', method: 'PUT', headers: {}, expiresAt: '2026-12-30T23:59:59Z' }));
    const localClient = new PopostClient(customRt, { baseUrl: 'http://127.0.0.1:3000/api/open/v1' });
    await expect(makeClip(customRt, localClient, { ...settings, noWait: true }, { prompt: 'local', seconds: 5, images: ['/work/product.png'] }, '/work/out.mp4')).rejects.toMatchObject({ pending: { task: 'vt_1' } });
    expect(seen.at(-1)).toEqual({ url: 'http://127.0.0.1:3000/storage/up_1', method: 'PUT', redirect: 'error' });
  });
});
