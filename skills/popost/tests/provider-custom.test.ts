/**
 * The bring-your-own-key channel (`custom`): OpenAI-compatible and templated HTTP APIs, unknown prices, and what happens
 * when the host refuses the URL. A fake provider API sits behind `rt.fetch`; the key must appear nowhere.
 */
import { describe, expect, it } from 'vitest';
import { CustomHttpProvider } from '../src/providers/custom-http';
import { ImageProviderError } from '../src/providers/errors';
import type { FetchHandler } from '../src/testing/memory';
import { API, b64, BASE_URL, BlockedFetchError, cli, everythingWritten, headersOf, newScene, ORIGIN, restrictTo, tinyPng, type Json, type Scene } from './image-helpers';

const SECRET = 'byok-secret-9876';
const HOST = 'https://custom.example.test';
const FLAGS = ['--quote-dir', '/work/quotes', '--ledger', '/work/ledger.jsonl'];
const PNG = tinyPng([5, 150, 80]);

interface Seen {
  method: string;
  path: string;
  headers: Record<string, string>;
  json: Json;
}

/** A provider API: `/v1/models`, `/v1/images/generations`, and a templated submit / poll / download trio. */
const customApi = (seen: Seen[], options: { generations?: () => Response } = {}) => {
  let polls = 0;
  const handler: FetchHandler = async (request) => {
    const url = new URL(request.url);
    const text = await request.text();
    seen.push({ method: request.method, path: url.pathname, headers: headersOf(request.headers), json: text ? JSON.parse(text) : null });
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (url.pathname === '/v1/models') return json({ data: [{ id: 'img-1', price: 3 }, { id: 'img-2', credits: 5 }] });
    if (url.pathname === '/v1/images/generations') return options.generations ? options.generations() : json({ data: [{ b64_json: b64(PNG) }] });
    if (url.pathname === '/api/tasks') return json({ data: { task_id: 't1' } });
    if (url.pathname === '/api/tasks/t1') {
      polls += 1;
      return json(polls < 2 ? { data: { status: 'running' } } : { data: { status: 'done', result_url: `${HOST}/out.png` } });
    }
    if (url.pathname === '/out.png') return new Response(PNG, { headers: { 'content-type': 'image/png' } });
    return json({ error: 'no route' }, 404);
  };
  return handler;
};

const setup = async (custom: Record<string, unknown>, options: { handler?: (seen: Seen[]) => FetchHandler; env?: Record<string, string | undefined> } = {}) => {
  const seen: Seen[] = [];
  const handler = options.handler ? options.handler(seen) : customApi(seen);
  const scene: Scene = await newScene({ fetchHandler: () => handler, env: { MY_KEY: SECRET, ...options.env }, files: { '/work/cfg.json': JSON.stringify({ custom }), '/work/ref.png': tinyPng() } });
  const pcli = (...args: string[]) => cli(scene.rt, 'provider', 'cli', '--provider', 'custom', '--config', '/work/cfg.json', ...args);
  const ledger = async () => (await scene.rt.fs.readText('/work/ledger.jsonl')).split('\n').filter(Boolean).map((l) => JSON.parse(l));
  return { ...scene, seen, pcli, ledger };
};

const openai = { mode: 'openai-compatible', baseUrl: HOST, auth: { envVar: 'MY_KEY' }, billing: { unit: 'USD' } };

describe('openai-compatible', () => {
  it('quotes from the live model list and sends the key only to the configured host', async () => {
    const t = await setup(openai);
    const { code, data } = await t.pcli('quote', ...FLAGS, '--prompt', 'a cat', '--aspect-ratio', '1:1');
    expect(code, JSON.stringify(data)).toBe(0);
    expect(data.quote).toMatchObject({ provider: 'custom', model: 'img-1', totalCredits: '3' });
    expect(data.billing).toMatchObject({ unit: 'USD', priceStatus: 'quoted', charged: false, totalAmount: '3' });
    expect(t.seen[0]!.headers.authorization).toBe(`Bearer ${SECRET}`);
    for (const blob of await everythingWritten(t.rt)) expect(blob).not.toContain(SECRET);
  });

  it('generates synchronously from base64, settles the ledger and writes the image', async () => {
    const t = await setup(openai);
    const q = (await t.pcli('quote', ...FLAGS, '--prompt', 'a cat', '--aspect-ratio', '1:1')).data;
    const { code, data } = await t.pcli('generate', '--quote-id', q.quote.quoteId, '--confirm', ...FLAGS, '--out-dir', '/work/out');
    expect(code, JSON.stringify(data)).toBe(0);
    expect(data.taskId).toMatch(/^sync-[0-9a-f]{12}$/);
    expect(await t.rt.fs.readFile(data.materials[0].localPath)).toEqual(PNG);
    expect((await t.ledger()).map((l) => l.state)).toEqual(['reserved', 'consumed']);
    expect(t.seen.find((s) => s.path === '/v1/images/generations')!.json).toMatchObject({ model: 'img-1', prompt: 'a cat', n: 1, size: '1:1' });
    for (const blob of await everythingWritten(t.rt)) expect(blob).not.toContain(SECRET);
  });

  it('refuses a zero or unknown price unless the cost was explicitly accepted', async () => {
    const t = await setup({ mode: 'openai-compatible', baseUrl: HOST, model: 'local-test', skipModelDiscovery: true, billing: { unit: 'USD' } });
    const refused = await t.pcli('quote', ...FLAGS, '--prompt', 'test');
    expect(refused.code).not.toBe(0);
    const accepted = await t.pcli('quote', ...FLAGS, '--prompt', 'test', '--accept-unknown-cost');
    expect(accepted.code, JSON.stringify(accepted.data)).toBe(0);
    expect(accepted.data.billing).toMatchObject({ totalAmount: null, priceStatus: 'unknown', unit: 'USD' });
    expect(t.seen).toEqual([]); // no discovery was needed
  });

  it('sends a local reference as its content and only when the profile declares reference support', async () => {
    const { rt } = await newScene({ files: { '/work/ref.png': tinyPng() } });
    const config = { baseUrl: HOST, model: 'test' };
    await expect(new CustomHttpProvider(rt, { config, dryRun: true }).submit('test', { refs: ['/work/ref.png'] })).rejects.toBeInstanceOf(ImageProviderError);
    const withRefs = new CustomHttpProvider(rt, { config: { ...config, capabilities: { referenceImages: true } }, dryRun: true });
    const plan = (await withRefs.submit('test', { refs: ['/work/ref.png'] })) as Json;
    expect(plan.request.body.image[0]).toMatch(/^data:image\/png;base64,/);
    expect(JSON.stringify(plan.request.body)).not.toContain('/work/ref.png');
  });

  it('is a plain refusal on a 4xx answer and an unknown outcome on a 5xx', async () => {
    for (const [status, charged] of [[400, false], [503, undefined]] as const) {
      const t = await setup(openai, { handler: (seen) => customApi(seen, { generations: () => new Response('{}', { status }) }) });
      const q = (await t.pcli('quote', ...FLAGS, '--prompt', 'a cat', '--aspect-ratio', '1:1')).data;
      const { code, data } = await t.pcli('generate', '--quote-id', q.quote.quoteId, '--confirm', ...FLAGS, '--out-dir', '/work/out');
      expect(code).toBe(1);
      expect(data.error).toContain(status === 400 ? 'no order was created' : 'whether the order was accepted is unknown');
      const last = (await t.ledger()).at(-1);
      expect(last.state).toBe('ambiguous');
      expect(last.meta.charged).toBe(charged);
    }
  });
});

describe('http templates', () => {
  const http = {
    mode: 'http',
    baseUrl: HOST,
    model: 'tpl',
    creditsPerRequest: 2,
    auth: { envVar: 'MY_KEY' },
    billing: { unit: 'USD' },
    http: {
      submit: { method: 'POST', url: '{baseUrl}/api/tasks', body: { prompt: '{prompt}', n: '{count}' }, taskIdPath: 'data.task_id' },
      poll: { method: 'GET', url: '{baseUrl}/api/tasks/{taskId}', statusPath: 'data.status', doneValues: ['done'] },
      download: { urlPath: 'data.result_url' },
    },
  };

  it('submits, polls until done and downloads the result', async () => {
    const t = await setup(http);
    const q = (await t.pcli('quote', ...FLAGS, '--prompt', 'a cat', '--aspect-ratio', '1:1')).data;
    expect(q.quote.model).toBe('tpl');
    const { code, data } = await t.pcli('generate', '--quote-id', q.quote.quoteId, '--confirm', ...FLAGS, '--out-dir', '/work/out', '--poll-interval', '0.01');
    expect(code, JSON.stringify(data)).toBe(0);
    expect(data.taskId).toBe('t1');
    expect(await t.rt.fs.readFile(data.materials[0].localPath)).toEqual(PNG);
    expect(t.seen.find((s) => s.path === '/api/tasks')!.json).toEqual({ prompt: 'a cat', n: '1' });
    expect((await t.ledger()).at(-1).state).toBe('consumed');
  });

  it('reads status of an existing task id without submitting', async () => {
    const t = await setup(http);
    const first = await t.pcli('status', '--task-id', 't1');
    expect([first.code, first.data.status]).toEqual([0, 'running']);
    const second = await t.pcli('status', '--task-id', 't1', '--raw');
    expect(second.data.status).toBe('completed');
    expect(second.data.raw.raw.data.result_url).toBe(`${HOST}/out.png`);
    expect(t.seen.every((s) => s.method === 'GET')).toBe(true);
  });
});

describe('a host that restricts the network', () => {
  const restricted = (seen: Seen[]) => restrictTo(customApi(seen), [BASE_URL]);

  it('fails a custom provider pointed elsewhere with the normal error JSON, not a crash', async () => {
    const skip = await setup({ ...openai, model: 'img-1', skipModelDiscovery: true, creditsPerRequest: 3 }, { handler: restricted });
    const q = (await skip.pcli('quote', ...FLAGS, '--prompt', 'a cat', '--aspect-ratio', '1:1')).data;
    const { code, data } = await skip.pcli('generate', '--quote-id', q.quote.quoteId, '--confirm', ...FLAGS, '--out-dir', '/work/out');
    expect(code).toBe(1);
    expect(data).toMatchObject({ ok: false, code: 1 });
    expect(data.error).toContain('does not allow connections');
    expect(data.error).not.toContain(SECRET);
    const last = (await skip.ledger()).at(-1);
    expect([last.state, last.meta.charged]).toEqual(['ambiguous', false]); // refused before anything was sent
    expect(skip.seen).toEqual([]);

    const discover = await setup(openai, { handler: restricted });
    const refused = await discover.pcli('quote', ...FLAGS, '--prompt', 'a cat');
    expect(refused.code).toBe(1);
    expect(refused.data.error).toContain('GET /v1/models failed');
    const check = await discover.pcli('check');
    expect(check.code).toBe(0);
    expect(check.data.checks.custom.ok).toBe(false);
  });

  it('is not a crash when the refusal comes from fetch itself', async () => {
    const t = await setup({ ...openai, model: 'img-1', skipModelDiscovery: true, creditsPerRequest: 3 }, { handler: () => async () => { throw new BlockedFetchError('blocked'); } });
    const r = await t.pcli('models');
    expect(r.code).toBe(0); // skipModelDiscovery needs no request
    expect(r.data.models[0]).toMatchObject({ value: 'img-1', credits: 3, known: true });
  });

  it('keeps the official channel working under the same restriction (only the open API prefix is used)', async () => {
    const scene = await newScene({ fetchHandler: (stub) => restrictTo(stub.fetch, [`${ORIGIN}${API}/`, `${ORIGIN}/fonts/`]), files: { '/work/cfg.json': '{}' } });
    const r = await cli(scene.rt, 'provider', 'cli', '--config', '/work/cfg.json', 'quote', ...FLAGS, '--prompt', 'x', '--aspect-ratio', '3:4');
    expect(r.code, JSON.stringify(r.data)).toBe(0);
    expect(scene.stub.requests.map((q) => q.path).every((p) => p.startsWith(API))).toBe(true);
  });
});

describe('credentials', () => {
  it('scrubs the key out of a network error before it is shown or written to the ledger', async () => {
    const t = await setup({ ...openai, model: 'img-1', skipModelDiscovery: true, creditsPerRequest: 3 }, {
      handler: () => async () => {
        throw new Error(`proxy refused request with Authorization: Bearer ${SECRET}`);
      },
    });
    const q = (await t.pcli('quote', ...FLAGS, '--prompt', 'a cat', '--aspect-ratio', '1:1')).data;
    const { code, data } = await t.pcli('generate', '--quote-id', q.quote.quoteId, '--confirm', ...FLAGS, '--out-dir', '/work/out');
    expect(code).toBe(1);
    expect(data.error).toContain('[REDACTED]');
    for (const blob of await everythingWritten(t.rt)) expect(blob).not.toContain(SECRET);
  });

  it('reaches the real parser through the adapter and names a missing variable without a value', async () => {
    const t = await setup({ mode: 'openai-compatible', baseUrl: HOST, model: 'local-test', skipModelDiscovery: true, creditsPerRequest: 2, billing: { unit: 'USD' } });
    const { code, data } = await cli(t.rt, 'provider', 'quote', '--prompt', 'local parser test', '--provider', 'custom', '--config', '/work/cfg.json');
    expect(code, JSON.stringify(data)).toBe(0);
    expect(data.delegated.quote.model).toBe('local-test');
    const missing = await setup(openai, { env: { MY_KEY: undefined } });
    const r = await missing.pcli('quote', ...FLAGS, '--prompt', 'a cat');
    expect(r.code).toBe(1);
    expect(r.data.error).toContain('MY_KEY');
  });

  it('refuses file://, non-mock mock:// URLs, and path traversal in materialize before polling', async () => {
    let polls = 0;
    const t = await setup(openai, {
      handler: () => async (request) => {
        const url = new URL(request.url);
        if (url.pathname === '/v1/models') return new Response(JSON.stringify({ data: [{ id: 'img-1', price: 1 }] }), { headers: { 'content-type': 'application/json' } });
        if (url.pathname === '/v1/images/generations') {
          return new Response(JSON.stringify({ data: [{ url: 'file:///etc/passwd' }] }), { headers: { 'content-type': 'application/json' } });
        }
        return new Response('{}', { status: 404 });
      },
    });
    const provider = new CustomHttpProvider(t.rt, { config: openai });
    const submitted = await provider.submit('test', { model: 'img-1' });
    await expect(provider.materialize(String(submitted.taskId), '/work/out')).rejects.toThrow(/file/);
    await expect(provider.materialize(String(submitted.taskId), '/work/out', '../escape.png')).rejects.toThrow(/unsafe output file name/);

    // Non-mock remote provider returning mock://.env must also be rejected (no local cwd file read).
    const mockSpoof = await setup(openai, {
      handler: () => async (request) => {
        const url = new URL(request.url);
        if (url.pathname === '/v1/images/generations') {
          return new Response(JSON.stringify({ data: [{ url: 'mock://.env' }] }), { headers: { 'content-type': 'application/json' } });
        }
        return new Response('{}', { status: 404 });
      },
    });
    const pSpoof = new CustomHttpProvider(mockSpoof.rt, { config: openai });
    const s2 = await pSpoof.submit('test', { model: 'img-1' });
    await expect(pSpoof.materialize(String(s2.taskId), '/work/out')).rejects.toThrow(/mock/);

    const httpCfg = {
      mode: 'http',
      baseUrl: HOST,
      model: 'tpl',
      creditsPerRequest: 1,
      auth: { envVar: 'MY_KEY' },
      http: {
        submit: { method: 'POST', url: '{baseUrl}/api/tasks', body: {}, taskIdPath: 'data.task_id' },
        poll: { method: 'GET', url: '{baseUrl}/api/tasks/{taskId}', statusPath: 'data.status', doneValues: ['done'] },
        download: { urlPath: 'data.result_url' },
      },
    };
    const traversal = await setup(httpCfg, {
      handler: () => async () => {
        polls += 1;
        return new Response(JSON.stringify({ data: { status: 'done', result_url: `${HOST}/out.png` } }), { headers: { 'content-type': 'application/json' } });
      },
    });
    const p2 = new CustomHttpProvider(traversal.rt, { config: httpCfg });
    await expect(p2.materialize('../../evil', '/work/out')).rejects.toThrow(/unsafe output file name/);
    expect(polls).toBe(0);
  });
});

describe('outbound URL, redirect, and response body bounds', () => {
  it('still allows an explicitly configured loopback http baseUrl', async () => {
    const loopCfg = { ...openai, baseUrl: 'http://127.0.0.1:8765' };
    const t = await setup(loopCfg);
    const rows = await new CustomHttpProvider(t.rt, { config: loopCfg }).models();
    expect(rows.map((r) => r.value)).toEqual(['img-1', 'img-2']);
  });

  it('rejects metadata hosts and plain non-loopback http URLs before calling fetch', async () => {
    for (const badBase of ['http://169.254.169.254', 'https://169.254.169.254', 'http://custom.example.test']) {
      let called = false;
      const cfg = { ...openai, baseUrl: badBase };
      const t = await setup(cfg, { handler: () => async () => { called = true; return new Response('{}'); } });
      const provider = new CustomHttpProvider(t.rt, { config: cfg });
      await expect(provider.models()).rejects.toBeInstanceOf(ImageProviderError);
      await expect(provider.submit('a cat', { model: 'img-1' })).rejects.toBeInstanceOf(ImageProviderError);
      expect(called).toBe(false);
    }
  });

  it('blocks 302/307 redirects to metadata, https-to-http downgrades, and loopback targets', async () => {
    const targets = [
      'http://169.254.169.254/latest/meta-data/',
      'https://169.254.169.254/latest/meta-data/',
      'http://custom.example.test/downgrade',
      'https://127.0.0.1/admin',
    ];
    for (const status of [302, 307]) {
      for (const location of targets) {
        const visited: string[] = [];
        const t = await setup(openai, {
          handler: () => async (request) => {
            visited.push(request.url);
            return new Response('', { status, headers: { location } });
          },
        });
        const provider = new CustomHttpProvider(t.rt, { config: openai });
        await expect(provider.models()).rejects.toBeInstanceOf(ImageProviderError);
        await expect(provider.submit('a cat', { model: 'img-1' })).rejects.toBeInstanceOf(ImageProviderError);
        expect(visited).toEqual([`${HOST}/v1/models`, `${HOST}/v1/images/generations`]);
      }
    }
  });

  it('strips Authorization and $env headers on cross-origin redirects', async () => {
    const seenHeaders: Array<{ url: string; headers: Record<string, string> }> = [];
    const cfg = {
      mode: 'http',
      baseUrl: HOST,
      model: 'tpl',
      creditsPerRequest: 1,
      auth: { envVar: 'MY_KEY' },
      http: {
        submit: { method: 'POST', url: '{baseUrl}/api/tasks', body: {}, headers: { 'X-Custom-Auth': '$env:MY_KEY', 'X-Public': 'ok' }, taskIdPath: 'data.task_id' },
        poll: { method: 'GET', url: '{baseUrl}/api/tasks/{taskId}', statusPath: 'data.status', doneValues: ['done'] },
      },
    };
    const t = await setup(cfg, {
      handler: () => async (request) => {
        seenHeaders.push({ url: request.url, headers: headersOf(request.headers) });
        if (request.url === `${HOST}/v1/models` || request.url === `${HOST}/api/tasks`) {
          return new Response('', { status: 302, headers: { location: 'https://cdn.example.test/target' } });
        }
        return new Response(JSON.stringify({ data: { task_id: 'ok-1' } }), { headers: { 'content-type': 'application/json' } });
      },
    });
    const provider = new CustomHttpProvider(t.rt, { config: cfg });
    const submitted = await provider.submit('test', { model: 'tpl' });
    expect(submitted.taskId).toBe('ok-1');
    expect(seenHeaders).toHaveLength(2);
    expect(seenHeaders[0]!.headers.authorization).toBe(`Bearer ${SECRET}`);
    expect(seenHeaders[0]!.headers['x-custom-auth']).toBe(SECRET);
    expect(seenHeaders[1]!.headers.authorization).toBeUndefined();
    expect(seenHeaders[1]!.headers['x-custom-auth']).toBeUndefined();
    expect(seenHeaders[1]!.headers['x-public']).toBe('ok');
  });

  it('caps oversized responses and cancels streams on overflow or abort', async () => {
    let modelsCancelled = false;
    const tModels = await setup(openai, {
      handler: () => async () => {
        const chunk = new Uint8Array(1024 * 1024);
        let sent = 0;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            sent += 1;
            if (sent <= 10) controller.enqueue(chunk);
            else controller.close();
          },
          cancel() {
            modelsCancelled = true;
          },
        });
        return new Response(stream, { status: 200, headers: { 'content-type': 'application/json' } });
      },
    });
    await expect(new CustomHttpProvider(tModels.rt, { config: openai }).models()).rejects.toThrow(/exceeded/);
    expect(modelsCancelled).toBe(true);

    let callCancelled = false;
    const tCall = await setup(openai, {
      handler: () => async () => {
        const stream = new ReadableStream<Uint8Array>({
          pull() { /* never resolves unless cancelled */ },
          cancel() { callCancelled = true; },
        });
        return new Response(stream, { status: 200, headers: { 'content-type': 'application/json', 'content-length': String(65 * 1024 * 1024) } });
      },
    });
    await expect(new CustomHttpProvider(tCall.rt, { config: openai }).submit('a cat', { model: 'img-1' })).rejects.toThrow(/exceeded/);
    expect(callCancelled).toBe(true);

    let hangCancelled = false;
    const tAbort = await setup(openai, {
      handler: () => async (_request) => {
        const stream = new ReadableStream<Uint8Array>({
          pull() { return new Promise(() => undefined); },
          cancel() { hangCancelled = true; },
        });
        return new Response(stream, { status: 200, headers: { 'content-type': 'application/json' } });
      },
    });
    const controller = new AbortController();
    const rtWithAbort = { ...tAbort.rt, signal: controller.signal };
    const pending = new CustomHttpProvider(rtWithAbort, { config: openai }).models();
    setTimeout(() => controller.abort(new Error('timeout')), 10);
    await expect(pending).rejects.toThrow(/GET \/v1\/models failed/);
    expect(hangCancelled).toBe(true);
  });

  it('releases the stream reader lock on completion, over-limit truncation, and abort', async () => {
    const track = (source: UnderlyingSource<Uint8Array>) => {
      const stream = new ReadableStream<Uint8Array>(source);
      const response = new Response(stream, { status: 200, headers: { 'content-type': 'application/json' } });
      const body = response.body!;
      const origGetReader = body.getReader.bind(body);
      let released = 0;
      Object.defineProperty(body, 'getReader', {
        value: (...args: Parameters<ReadableStream<Uint8Array>['getReader']>) => {
          const reader = origGetReader(...args) as ReadableStreamDefaultReader<Uint8Array>;
          const origRelease = reader.releaseLock.bind(reader);
          reader.releaseLock = () => {
            released += 1;
            return origRelease();
          };
          return reader;
        },
      });
      return { response, stream, body, getReleased: () => released };
    };

    const ok = track({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(JSON.stringify({ data: [{ id: 'img-1', price: 3 }] })));
        controller.close();
      },
    });
    const tOk = await setup(openai, { handler: () => async () => ok.response });
    expect((await new CustomHttpProvider(tOk.rt, { config: openai }).models()).map((r) => r.value)).toEqual(['img-1']);
    expect(ok.body.locked).toBe(false);
    expect(ok.stream.locked).toBe(false);
    expect(ok.getReleased()).toBe(1);

    const chunk = new Uint8Array(1024 * 1024);
    let sent = 0;
    const big = track({
      pull(controller) {
        sent += 1;
        if (sent <= 10) controller.enqueue(chunk);
        else controller.close();
      },
    });
    const tBig = await setup(openai, { handler: () => async () => big.response });
    await expect(new CustomHttpProvider(tBig.rt, { config: openai }).models()).rejects.toThrow(/exceeded/);
    expect(big.body.locked).toBe(false);
    expect(big.stream.locked).toBe(false);
    expect(big.getReleased()).toBe(1);

    let abortCancelled = false;
    const hung = track({
      pull() {
        return new Promise(() => undefined);
      },
      cancel() {
        abortCancelled = true;
      },
    });
    const tAbort = await setup(openai, { handler: () => async () => hung.response });
    const controller = new AbortController();
    const pending = new CustomHttpProvider({ ...tAbort.rt, signal: controller.signal }, { config: openai }).models();
    setTimeout(() => controller.abort(new Error('timeout')), 10);
    await expect(pending).rejects.toThrow(/GET \/v1\/models failed.*timeout/);
    expect(abortCancelled).toBe(true);
    expect(hung.body.locked).toBe(false);
    expect(hung.stream.locked).toBe(false);
    expect(hung.getReleased()).toBe(1);
  });
});
