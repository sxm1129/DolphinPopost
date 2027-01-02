/**
 * Focused regression tests for Round 2 fixes:
 * - SKL-P1-04: video/generate/cloud.ts account-scoped record paths + transient NOT_FOUND grace
 * - SKL-P1-05: providers/custom-http.ts syncCache key collisions, single-poll materialize, filename disambiguation,
 *              base64 decoded size cap, and read-only poll vs submit error semantics
 * - SKL-P1-06: video/plan/model.ts bounded readCapped, redact-before-slice, and redirect: 'manual' refusal
 * - SKL-P1-07: video/preview/cloud.ts uploadId validation, safe method/headers coercion, webUrl guards, zero-copy body
 * - SKL-P2-07: video/preview/server.ts POST /api/studio/cloud/start off/paused messages before connected message
 */
import { describe, expect, it } from 'vitest';
import { sha256 } from '../../src/core/util';
import { PopostClient, MAX_DOWNLOAD_BYTES } from '../../src/providers/api';
import { CustomHttpProvider } from '../../src/providers/custom-http';
import { AmbiguousSubmitError, ImageProviderError } from '../../src/providers/errors';
import { defaultTaskDir } from '../../src/providers/paths';
import { createTestRuntime, type TestRuntime } from '../../src/testing/memory';
import { cloudSettings, GenerateError, makeClip, requestKey, type CloudSettings } from '../../src/video/generate/cloud';
import { httpModel } from '../../src/video/plan/model';
import { createVideoCloud } from '../../src/video/preview/cloud';
import type { PreviewState } from '../../src/video/preview/protocol';
import { startPreview } from '../../src/video/preview/server';
import { resolve } from '../../src/video/timeline/resolve';
import type { Project } from '../../src/video/types';
import { err, ORIGIN, tinyPng, type Json } from '../image-helpers';
import { scene } from './video-api-fake';

const PNG_A = tinyPng([10, 120, 220]);
const PNG_B = tinyPng([220, 40, 20]);
const HOST = 'https://custom.example.test';

const videoProject: Project = {
  version: 1,
  canvas: { width: 320, height: 180, fps: 30 },
  materials: [{ id: 'card', kind: 'image', file: 'assets/card.png' }],
  segments: [{ id: 'a', frames: 30, base: { color: '#111111' } }],
  tracks: [],
};

const previewStateOf = (p: Project = videoProject): PreviewState => ({
  generation: 0,
  project: { dir: '/work/P', name: 'Video' },
  source: p,
  resolved: resolve(p),
  problems: [],
  measure: null,
  referenceMeasure: null,
  score: null,
  notes: null,
  reference: null,
  messages: [],
});

describe('SKL-P1-04: video/generate/cloud.ts scope isolation & NOT_FOUND grace', () => {
  const settings = (rt: TestRuntime, noWait = true): CloudSettings => cloudSettings(rt, { yes: true, noWait });

  it('scopes record files by baseUrl/account hash without raw API keys and isolates switching accounts', async () => {
    const keyA = 'sk-account-alpha-secret-1111';
    const keyB = 'sk-account-bravo-secret-2222';
    const s = await scene({ POPOST_API_KEY: keyA, POPOST_GEN_MAX_CREDITS: '60' });
    const req = { prompt: 'shared prompt', seconds: 5 };

    const clientA = new PopostClient(s.rt, { baseUrl: ORIGIN + '/api/open/v1' });
    await expect(makeClip(s.rt, clientA, settings(s.rt), req, '/work/out-a.mp4')).rejects.toMatchObject({ pending: { task: 'vt_1' } });

    const dir = s.rt.path.join(defaultTaskDir(s.rt), 'videos');
    const filesAfterA = await s.rt.fs.readdir(dir);
    expect(filesAfterA).toHaveLength(1);
    expect(filesAfterA[0]).not.toContain(keyA);
    expect(filesAfterA[0]).toMatch(/^video-[0-9a-f]{64}\.[0-9a-f]{16}\.json$/);
    const savedA = await s.rt.fs.readText(s.rt.path.join(dir, filesAfterA[0]!));
    expect(savedA).not.toContain(keyA);
    expect(JSON.parse(savedA).scope).toBe(sha256(JSON.stringify([ORIGIN + '/api/open/v1', keyA])));

    // Switching API key creates a completely separate record and never reuses account A's taskId.
    // Note: VideoApi stub keys by idempotencyKey without tenant scoping, so assert fresh POST + zero GET + separate file.
    const rtB: TestRuntime = { ...s.rt, env: { ...s.rt.env, POPOST_API_KEY: keyB } };
    const clientB = new PopostClient(rtB, { baseUrl: ORIGIN + '/api/open/v1' });
    await expect(makeClip(rtB, clientB, settings(rtB), req, '/work/out-b.mp4')).rejects.toMatchObject({ pending: { task: expect.any(String) } });
    expect(await s.rt.fs.readdir(dir)).toHaveLength(2);
    expect(s.stub.calls('GET', '/videos/generations')).toHaveLength(0);
    expect(s.stub.calls('POST', '/videos/generations')).toHaveLength(2);
    expect(s.stub.calls('POST', '/videos/generations').map((c) => c.headers.authorization)).toEqual([
      'Bearer ' + keyA,
      'Bearer ' + keyB,
    ]);

    // Switching baseUrl with the same API key also isolates the record file.
    const otherOrigin = 'https://other-popost.example.test/api/open/v1';
    const rtOtherBase: TestRuntime = {
      ...s.rt,
      env: { ...s.rt.env, POPOST_BASE_URL: otherOrigin },
      fetch: async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.startsWith(otherOrigin)) {
          return s.rt.fetch(url.replace(otherOrigin, ORIGIN + '/api/open/v1'), init);
        }
        return s.rt.fetch(input, init);
      },
    };
    const clientC = new PopostClient(rtOtherBase, { baseUrl: otherOrigin });
    await expect(makeClip(rtOtherBase, clientC, settings(rtOtherBase), req, '/work/out-c.mp4')).rejects.toMatchObject({ pending: { task: expect.any(String) } });
    expect(await s.rt.fs.readdir(dir)).toHaveLength(3);
    expect(s.stub.calls('GET', '/videos/generations')).toHaveLength(0);
    expect(s.stub.calls('POST', '/videos/generations')).toHaveLength(3);
  });

  it('refuses mismatched scope inside a record file and refuses adopting an unscoped legacy taskId', async () => {
    const s = await scene({ POPOST_API_KEY: 'sk-current-key', POPOST_GEN_MAX_CREDITS: '60' });
    const req = { prompt: 'legacy task guard', seconds: 5 };
    const key = requestKey('video', { model: null, resolution: null, prompt: req.prompt, seconds: 5, aspect: null, images: [], videos: [], audios: [] });
    const dir = s.rt.path.join(defaultTaskDir(s.rt), 'videos');
    await s.rt.fs.mkdir(dir);
    await s.rt.fs.writeFile(s.rt.path.join(dir, key + '.json'), JSON.stringify({ key, attempt: 1, uploads: {}, taskId: 'vt_other_account' }));

    const currentScope = sha256(JSON.stringify([ORIGIN + '/api/open/v1', 'sk-current-key']));
    await s.rt.fs.writeFile(
      s.rt.path.join(dir, key + '.' + currentScope.slice(0, 16) + '.json'),
      JSON.stringify({ key, scope: 'different-scope', attempt: 1, uploads: {}, taskId: 'vt_wrong_scope' }),
    );

    const client = new PopostClient(s.rt, { baseUrl: ORIGIN + '/api/open/v1' });
    await expect(makeClip(s.rt, client, settings(s.rt), req, '/work/out.mp4')).rejects.toMatchObject({ pending: { task: 'vt_1' } });
    expect(s.stub.calls('GET', '/videos/generations')).toHaveLength(0);
  });

  it('keeps attempt intact during transient NOT_FOUND grace, recovers if found, and bumps only after bounded retries', async () => {
    const s = await scene({ POPOST_GEN_MAX_CREDITS: '60' });
    const req = { prompt: 'transient 404', seconds: 5 };
    const client = new PopostClient(s.rt, { baseUrl: ORIGIN + '/api/open/v1' });
    await expect(makeClip(s.rt, client, settings(s.rt), req, '/work/out.mp4')).rejects.toMatchObject({ pending: { task: 'vt_1' } });
    expect(s.stub.calls('POST', '/videos/generations')).toHaveLength(1);

    // 1st and 2nd NOT_FOUND must NOT bump attempt or resubmit.
    let getBehavior: 'not-found' | 'ok' = 'not-found';
    const rtFlaky: TestRuntime = {
      ...s.rt,
      fetch: async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        if (url.pathname.endsWith('/videos/generations') && (init?.method ?? 'GET') === 'GET' && getBehavior === 'not-found') {
          const [, body] = err(404, 'NOT_FOUND', 'replica lag');
          return Response.json(body, { status: 404 });
        }
        return s.rt.fetch(input, init);
      },
    };
    const flakyClient = new PopostClient(rtFlaky, { baseUrl: ORIGIN + '/api/open/v1' });
    const err1 = await makeClip(rtFlaky, flakyClient, settings(rtFlaky), req, '/work/out.mp4').catch((e: unknown) => e);
    expect(err1).toBeInstanceOf(GenerateError);
    expect((err1 as Error).message).toContain('(1/3)');
    expect(s.stub.calls('POST', '/videos/generations')).toHaveLength(1);

    // Recovery before reaching threshold clears notFoundCount and reuses vt_1.
    getBehavior = 'ok';
    await expect(makeClip(rtFlaky, flakyClient, settings(rtFlaky), req, '/work/out.mp4')).rejects.toMatchObject({ pending: { task: 'vt_1', chargedCredits: 0 } });
    const dir = s.rt.path.join(defaultTaskDir(s.rt), 'videos');
    const files = await s.rt.fs.readdir(dir);
    expect(JSON.parse(await s.rt.fs.readText(s.rt.path.join(dir, files[0]!))).notFoundCount).toBeUndefined();

    // Three consecutive NOT_FOUNDs: 1/3 and 2/3 hold; 3/3 bumps attempt and resubmits under .2.
    getBehavior = 'not-found';
    await expect(makeClip(rtFlaky, flakyClient, settings(rtFlaky), req, '/work/out.mp4')).rejects.toThrow('(1/3)');
    await expect(makeClip(rtFlaky, flakyClient, settings(rtFlaky), req, '/work/out.mp4')).rejects.toThrow('(2/3)');
    expect(s.stub.calls('POST', '/videos/generations')).toHaveLength(1);
    await expect(makeClip(rtFlaky, flakyClient, settings(rtFlaky), req, '/work/out.mp4')).rejects.toMatchObject({ pending: { task: 'vt_2' } });
    expect(s.stub.calls('POST', '/videos/generations')).toHaveLength(2);
    const keys = s.stub.calls('POST', '/videos/generations').map((c) => c.json?.idempotencyKey);
    expect(keys[1]).toBe(keys[0] + '.2');
  });
});

describe('SKL-P1-05: providers/custom-http.ts collisions, single poll, filenames, b64 cap, poll errors', () => {
  const openaiCfg = {
    mode: 'openai-compatible',
    baseUrl: HOST,
    model: 'img-1',
    skipModelDiscovery: true,
    creditsPerRequest: 1,
    auth: { envVar: 'MY_KEY' },
    capabilities: { referenceImages: true },
  };

  it('prevents syncCache collisions across concatenated fields, refs, count, and repeated identical submits', async () => {
    const rt = createTestRuntime({
      env: { MY_KEY: 'secret-byok-key' },
      files: { '/work/r1.png': PNG_A, '/work/r2.png': PNG_B },
      fetchHandler: async () => Response.json({ data: [{ b64_json: Buffer.from(PNG_A).toString('base64') }] }),
    });
    const provider = new CustomHttpProvider(rt, { config: openaiCfg });
    const ids = [
      (await provider.submit('ab', { model: 'c', aspect: '1:1' })).taskId,
      (await provider.submit('a', { model: 'bc', aspect: '1:1' })).taskId,
      (await provider.submit('same', { model: 'img-1', aspect: '1:1', refs: ['/work/r1.png'], count: 1 })).taskId,
      (await provider.submit('same', { model: 'img-1', aspect: '1:1', refs: ['/work/r2.png'], count: 1 })).taskId,
      (await provider.submit('same', { model: 'img-1', aspect: '1:1', refs: ['/work/r1.png'], count: 2 })).taskId,
      (await provider.submit('same', { model: 'img-1', aspect: '1:1', refs: ['/work/r1.png'], count: 1 })).taskId,
    ];
    for (const id of ids) expect(String(id)).toMatch(/^sync-[0-9a-f]{12}$/);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('polls status once in materialize, disambiguates mixed b64 + URL filenames for index > 0, and rejects oversized base64', async () => {
    let pollCalls = 0;
    const httpCfg = {
      mode: 'http',
      baseUrl: HOST,
      model: 'tpl',
      creditsPerRequest: 1,
      auth: { envVar: 'MY_KEY' },
      http: {
        submit: { method: 'POST', url: '{baseUrl}/tasks', body: {}, taskIdPath: 'id' },
        poll: { method: 'GET', url: '{baseUrl}/tasks/{taskId}', statusPath: 'status', doneValues: ['done'] },
        download: { urlPath: 'url' },
      },
    };
    const rt = createTestRuntime({
      env: { MY_KEY: 'secret-byok-key' },
      fetchHandler: async (request) => {
        const url = new URL(request.url);
        if (url.pathname === '/tasks/t1') {
          pollCalls += 1;
          return Response.json({ status: 'done', url: HOST + '/img.png' });
        }
        if (url.pathname === '/img.png') return new Response(PNG_B, { headers: { 'content-type': 'image/png' } });
        return new Response('{}', { status: 404 });
      },
    });
    const provider = new CustomHttpProvider(rt, { config: httpCfg });
    const rows = await provider.materialize('t1', '/work/out', 'hero.png');
    expect(pollCalls).toBe(1);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.localPath).toBe('/work/out/hero.png');

    // Mixed b64 + URL must not overwrite index 0 and must disambiguate filename for index > 0.
    const mixedRt = createTestRuntime({
      env: { MY_KEY: 'secret-byok-key' },
      fetchHandler: async (request) => {
        const url = new URL(request.url);
        if (url.pathname === '/v1/images/generations') {
          return Response.json({
            data: [
              { b64_json: Buffer.from(PNG_A).toString('base64') },
              { url: HOST + '/second.png' },
            ],
          });
        }
        if (url.pathname === '/second.png') return new Response(PNG_B, { headers: { 'content-type': 'image/png' } });
        return new Response('{}', { status: 404 });
      },
    });
    const mixed = new CustomHttpProvider(mixedRt, { config: openaiCfg });
    const sub = await mixed.submit('two outputs', { model: 'img-1' });
    const saved = await mixed.materialize(String(sub.taskId), '/work/mixed', 'hero.png');
    expect(saved.map((r) => r.localPath)).toEqual(['/work/mixed/hero.png', '/work/mixed/hero_1.png']);
    expect(await mixedRt.fs.readFile('/work/mixed/hero.png')).toEqual(PNG_A);
    expect(await mixedRt.fs.readFile('/work/mixed/hero_1.png')).toEqual(PNG_B);

    // Oversized base64 payload exceeding MAX_DOWNLOAD_BYTES is rejected before decoding/writing.
    const hugeChars = Math.ceil(((MAX_DOWNLOAD_BYTES + 1024) * 4) / 3);
    const hugeB64 = 'A'.repeat(hugeChars);
    const capProvider = new CustomHttpProvider(mixedRt, { config: openaiCfg });
    (capProvider as unknown as { syncCache: Map<string, Json> }).syncCache.set('sync-huge', { status: 'completed', urls: [], b64: [hugeB64] });
    await expect(capProvider.materialize('sync-huge', '/work/huge', 'big.png')).rejects.toThrow(/exceeds the 64 MiB limit/);
  });

  it('throws non-ambiguous ImageProviderError on 5xx status poll while keeping AmbiguousSubmitError on 5xx submit', async () => {
    const httpCfg = {
      mode: 'http',
      baseUrl: HOST,
      model: 'tpl',
      creditsPerRequest: 1,
      auth: { envVar: 'MY_KEY' },
      http: {
        submit: { method: 'POST', url: '{baseUrl}/tasks', body: {}, taskIdPath: 'id' },
        poll: { method: 'GET', url: '{baseUrl}/tasks/{taskId}', statusPath: 'status', doneValues: ['done'] },
      },
    };
    const rt = createTestRuntime({
      env: { MY_KEY: 'secret-byok-key' },
      fetchHandler: async () => new Response('down', { status: 503 }),
    });
    const provider = new CustomHttpProvider(rt, { config: httpCfg });

    const pollErr = await provider.status('t1').catch((e: unknown) => e);
    expect(pollErr).toBeInstanceOf(ImageProviderError);
    expect(pollErr).not.toBeInstanceOf(AmbiguousSubmitError);
    expect((pollErr as Error).message).not.toMatch(/do not retry|order was accepted/i);
    expect((pollErr as Error).message).toContain('HTTP 503');

    const submitErr = await provider.submit('test', { model: 'tpl' }).catch((e: unknown) => e);
    expect(submitErr).toBeInstanceOf(AmbiguousSubmitError);
    expect((submitErr as Error).message).toContain('do not retry automatically');
  });
});

describe('SKL-P1-06: video/plan/model.ts readCapped, redact-before-slice, manual redirect refusal', () => {
  it('redacts secrets straddling offsets 300 and 120 before slicing', async () => {
    const secret = 'sk-straddle-secret-999999999';
    let status = 500;
    let body = 'x'.repeat(290) + secret + ' tail';
    const rt = createTestRuntime({
      fetchHandler: async () => new Response(body, { status }),
    });
    const model = httpModel(rt, { url: 'http://192.168.1.50:11434/v1', model: 'lan-model', key: secret });

    const err500 = await model.ask([{ role: 'user', content: 'hi' }]).catch((e: unknown) => e);
    expect(err500).toBeInstanceOf(Error);
    expect((err500 as Error).message).not.toContain('sk-straddle');
    expect((err500 as Error).message).toContain('***');

    status = 200;
    body = 'y'.repeat(110) + secret + ' not-json';
    const errBadJson = await model.ask([{ role: 'user', content: 'hi' }]).catch((e: unknown) => e);
    expect(errBadJson).toBeInstanceOf(Error);
    expect((errBadJson as Error).message).not.toContain('sk-straddle');
    expect((errBadJson as Error).message).toContain('***');
  });

  it('caps oversized error bodies via readCapped and cancels the stream', async () => {
    let canceled = false;
    const rt = createTestRuntime({
      fetchHandler: async () => {
        const chunk = new Uint8Array(32 * 1024);
        let sent = 0;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            sent += 1;
            if (sent <= 10) controller.enqueue(chunk);
            else controller.close();
          },
          cancel() {
            canceled = true;
          },
        });
        return new Response(stream, { status: 502 });
      },
    });
    const model = httpModel(rt, { url: 'https://llm.example.test/v1', model: 'm', key: 'sk-test' });
    await expect(model.ask([{ role: 'user', content: 'hi' }])).rejects.toThrow(/error body exceeded limit/);
    expect(canceled).toBe(true);
  });

  it('sends redirect: manual and refuses 3xx redirects without echoing Location, while allowing plain http LAN URLs', async () => {
    const seen: Array<{ url: string; redirect: RequestRedirect | undefined }> = [];
    const location = 'https://evil.example.test/steal-bearer';
    let mode: 'redirect' | 'ok' = 'redirect';
    const rt = createTestRuntime({
      fetchHandler: async (request) => {
        seen.push({ url: request.url, redirect: request.redirect });
        if (mode === 'redirect') return new Response('', { status: 307, headers: { location } });
        return Response.json({ choices: [{ message: { content: '{"ok":true}' } }] });
      },
    });
    const model = httpModel(rt, { url: 'http://192.168.1.50:11434/v1', model: 'lan-model', key: 'sk-lan' });
    const redirErr = await model.ask([{ role: 'user', content: 'hi' }]).catch((e: unknown) => e);
    expect(redirErr).toBeInstanceOf(Error);
    expect((redirErr as Error).message).toContain('HTTP 307');
    expect((redirErr as Error).message).not.toContain(location);
    expect(seen[0]).toEqual({ url: 'http://192.168.1.50:11434/v1/chat/completions', redirect: 'manual' });

    mode = 'ok';
    await expect(model.ask([{ role: 'user', content: 'hi' }])).resolves.toMatchObject({ text: '{"ok":true}' });
  });
});

describe('SKL-P1-07: video/preview/cloud.ts ticket validation & webUrl guards', () => {
  it('rejects empty/non-string uploadId and unsupported upload methods without caching in cloud.json', async () => {
    for (const ticket of [
      { uploadUrl: 'https://storage.test/u', headers: {} },
      { uploadId: '   ', uploadUrl: 'https://storage.test/u', headers: {} },
      { uploadId: 123, uploadUrl: 'https://storage.test/u', headers: {} },
      { uploadId: 'up-1', method: 'DELETE', uploadUrl: 'https://storage.test/u', headers: {} },
    ]) {
      let puts = 0;
      const rt = createTestRuntime({
        env: { POPOST_API_KEY: 'video-test-key' },
        files: { '/work/P/assets/card.png': 'picture-bytes' },
        fetchHandler: async (request) => {
          const url = new URL(request.url);
          if (url.hostname === 'storage.test') { puts += 1; return new Response('', { status: 200 }); }
          if (url.pathname.endsWith('/uploads')) return Response.json({ success: true, data: ticket });
          throw new Error('Unexpected ' + request.url);
        },
      });
      const cloud = createVideoCloud(rt, '/work/P', async () => previewStateOf());
      const status = await cloud.push({ lang: 'en' });
      expect(status.state).toBe('failed');
      expect(status.error?.code).toBe('BAD_RESPONSE');
      expect(puts).toBe(0);
      const saved = JSON.parse(await rt.fs.readText('/work/P/.studio/cloud.json')) as Json;
      expect(saved.uploads).toBeUndefined();
      cloud.dispose();
    }
  });

  it('coerces ticket.method and filters non-string headers safely, passing raw file bytes directly', async () => {
    const seen: { method: string; headers: Headers | undefined; body: string } = { method: '', headers: undefined, body: '' };
    const rt = createTestRuntime({
      env: { POPOST_API_KEY: 'video-test-key' },
      files: { '/work/P/assets/card.png': 'picture-bytes' },
      fetchHandler: async (request) => {
        const url = new URL(request.url);
        if (url.hostname === 'storage.test') {
          seen.method = request.method;
          seen.headers = request.headers;
          seen.body = await request.text();
          return new Response('', { status: 200 });
        }
        if (url.pathname.endsWith('/uploads')) {
          return Response.json({
            success: true,
            data: {
              uploadId: 'up-post-1',
              method: 'post',
              uploadUrl: 'https://storage.test/u',
              headers: { 'x-ok': 'yes', 'x-num': 42, 'x-obj': { bad: true }, 'x-null': null },
            },
          });
        }
        if (url.pathname.endsWith('/projects/sync')) {
          return Response.json({
            success: true,
            data: { deckId: 'deck-1', webUrl: 'https://popost.ai/zh/workspace/projects/deck-1', assetsUrl: 'https://popost.ai/zh/assets', version: 1 },
          });
        }
        throw new Error('Unexpected ' + request.url);
      },
    });
    const cloud = createVideoCloud(rt, '/work/P', async () => previewStateOf());
    const status = await cloud.push({ lang: 'en' });
    expect(status.state).toBe('saved');
    expect(seen.method).toBe('POST');
    expect(seen.headers?.get('x-ok')).toBe('yes');
    expect(seen.headers?.get('x-num')).toBeNull();
    expect(seen.headers?.get('x-obj')).toBeNull();
    expect(seen.headers?.get('x-null')).toBeNull();
    expect(seen.body).toBe('picture-bytes');
    cloud.dispose();
  });

  it('rejects malformed webUrl, non-http/https schemes, and embedded credentials without throwing raw TypeError', async () => {
    for (const badWebUrl of [
      'not a url',
      'ftp://popost.ai/zh/workspace/projects/deck-1',
      'https://user:pass@popost.ai/zh/workspace/projects/deck-1',
      'https://evil.example/zh/workspace/projects/deck-1',
    ]) {
      const rt = createTestRuntime({
        env: { POPOST_API_KEY: 'video-test-key' },
        files: { '/work/P/assets/card.png': 'picture-bytes' },
        fetchHandler: async (request) => {
          const url = new URL(request.url);
          if (url.hostname === 'storage.test') return new Response('', { status: 200 });
          if (url.pathname.endsWith('/uploads')) return Response.json({ success: true, data: { uploadId: 'up-1', uploadUrl: 'https://storage.test/u', headers: {} } });
          if (url.pathname.endsWith('/projects/sync')) {
            return Response.json({ success: true, data: { deckId: 'deck-1', webUrl: badWebUrl, assetsUrl: 'https://popost.ai/zh/assets', version: 1 } });
          }
          throw new Error('Unexpected ' + request.url);
        },
      });
      const cloud = createVideoCloud(rt, '/work/P', async () => previewStateOf());
      const status = await cloud.push({ lang: 'en' });
      expect(status.state, badWebUrl).toBe('failed');
      expect(status.error?.message, badWebUrl).toBe('Cloud save returned an invalid project URL.');
      cloud.dispose();
    }
  });
});

describe('SKL-P2-07: video/preview/server.ts POST /api/studio/cloud/start mode messages', () => {
  it('reports cloud disabled when off and cloud sync paused when paused before reporting already connected', async () => {
    const { createDiskRuntime } = await import('../../src/testing/disk');
    const http = await import('node:http');
    const runStart = async (opts: { cloud: boolean; apiKey?: string; cloudSyncEnabled?: boolean }) => {
      const rt = await createDiskRuntime({
        env: opts.apiKey ? { POPOST_API_KEY: opts.apiKey } : {},
        fetchHandler: async (request) => {
          const url = new URL(request.url);
          if (url.pathname.endsWith('/me')) {
            return Response.json({ success: true, data: { user: { id: 'u1' }, cloudSync: { enabled: opts.cloudSyncEnabled ?? true } } });
          }
          return Response.json({ success: false, error: { code: 'NOT_FOUND', message: 'stub' } }, { status: 404 });
        },
      });
      const serverRt = {
        ...rt,
        processes: {
          createServer: http.createServer,
          spawnDetached: async () => ({ pid: 0 }),
          selfCommand: [],
        },
      };
      const projectDir = rt.path.join(rt.cwd, 'proj');
      await rt.fs.mkdir(projectDir);
      await rt.fs.writeFile(rt.path.join(projectDir, 'video.json'), JSON.stringify({
        version: 1,
        canvas: { width: 320, height: 180, fps: 30 },
        materials: [],
        segments: [{ id: 'a', frames: 30, base: { color: '#123456' } }],
        tracks: [],
      }));
      const preview = await startPreview(serverRt, { projectDir, edit: true, cloud: opts.cloud });
      try {
        if (opts.cloud && opts.apiKey) {
          // Warm GET /me so mode() reflects cloudSync.enabled === false -> 'paused'.
          await fetch(preview.url + 'api/cloud/status');
        }
        const res = await fetch(preview.url + 'api/studio/cloud/start', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ lang: 'en' }),
        });
        return { status: res.status, json: (await res.json()) as { ok: boolean; problems?: Array<{ message: string }> } };
      } finally {
        await preview.close();
        await rt.cleanup();
      }
    };

    const off = await runStart({ cloud: false });
    expect(off.status).toBe(422);
    expect(off.json.problems?.[0]?.message).toBe('Cloud save is disabled.');

    const paused = await runStart({ cloud: true, apiKey: 'sk-paused-key', cloudSyncEnabled: false });
    expect(paused.status).toBe(422);
    expect(paused.json.problems?.[0]?.message).toBe('The account is connected; cloud sync is turned off on popost.ai (Connections & API Key).');

    const keyed = await runStart({ cloud: true, apiKey: 'sk-connected-key', cloudSyncEnabled: true });
    expect(keyed.status).toBe(422);
    expect(keyed.json.problems?.[0]?.message).toBe('The account is already connected.');
  });
});
