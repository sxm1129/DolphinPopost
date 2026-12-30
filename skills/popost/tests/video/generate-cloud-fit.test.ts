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
import { agreeToPrice, GenerateError, makeClip, requestKey, type CloudSettings } from '../../src/video/generate/cloud';
import { DEFAULT_PICTURE_LIMITS, fitKey, fitPlan } from '../../src/video/generate/picture-fit';
import type { TestRuntime } from '../../src/testing/memory';
import { cli, ok, tinyPng, type Json } from '../image-helpers';
import { MODEL, scene } from './video-api-fake';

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
});
