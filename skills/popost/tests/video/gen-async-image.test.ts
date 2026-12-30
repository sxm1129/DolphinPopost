import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { fetchWithSafeRedirects, runGenerator } from '../../tools/video/gen-openai-compatible/gen.mjs';

const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

function makeEnv(overrides: Record<string, string> = {}) {
  return {
    MAAS_BASE_URL: 'https://maas.example.test',
    MAAS_API_KEY: 'sk-test-img-key',
    MAAS_IMAGE_MODEL: 'img-async-1',
    MAAS_POLL_INTERVAL_MS: '1',
    MAAS_POLL_TIMEOUT_MS: '5000',
    MAAS_RETRY_BASE_DELAY_MS: '0',
    MAAS_404_GRACE_MS: '5000',
    ...overrides,
  };
}

function makeDeps(fetchImpl: typeof fetch, nowRef = { value: 1_000_000 }) {
  return {
    fetchImpl,
    nowImpl: () => nowRef.value,
    sleepImpl: async (ms: number) => {
      nowRef.value += ms;
    },
    allowPrivateHosts: true,
  };
}

describe('gen-openai-compatible quoted video jobs', () => {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  function setup() {
    const dir = mkdtempSync(join(tmpdir(), 'popost-quoted-video-'));
    dirs.push(dir);
    const path = join(dir, 'req.json');
    const out = join(dir, 'out.mp4');
    const img = join(dir, 'ref.png');
    writeFileSync(img, PNG_BYTES);
    const req = { prompt: 'zoom', aspect: '9:16', seconds: 4, audio: false, images: [img] };
    const body = {
      model: 'video-test', prompt: req.prompt, duration: 4, resolution: '720P', generate_audio: false,
      ratio: req.aspect, reference_images: ['data:image/png;base64,' + PNG_BYTES.toString('base64')],
    };
    const now = { value: 1_000_000 };
    const quote = {
      id: 'quote-1', expiresAt: new Date(now.value + 5000).toISOString(), key: randomUUID(),
      bodyHash: createHash('sha256').update(JSON.stringify(body)).digest('hex'),
    };
    const calls: string[] = [];
    const replies: Response[] = [];
    const deps = makeDeps(async (url, init) => {
      calls.push(init?.method + ' ' + new URL(String(url)).pathname);
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer ' + makeEnv().MAAS_API_KEY);
      if (init?.method === 'POST' && String(url).endsWith('/v1/video/generations')) {
        expect(new Headers(init.headers).get('idempotency-key')).toBe(quote.key);
        expect(JSON.parse(String(init.body))).toEqual({ ...body, quote_id: quote.id });
      }
      return replies.shift() ?? new Response(null, { status: 400 });
    }, now);
    function run(fields: object, overrides: Record<string, string> = {}) {
      writeFileSync(path, JSON.stringify({ ...req, ...fields }));
      const env = makeEnv({ POPOST_GEN_NO_WAIT: '1', MAAS_VIDEO_MODEL: body.model, ...overrides });
      return runGenerator(['video', path, out], env, deps);
    }
    return { calls, replies, quote, run, out, now, img };
  }

  it('binds the quote to the original submission and resumes via GET after expiry, including result recovery', async () => {
    const { calls, replies, quote, run, out, now } = setup();
    const mp4 = Buffer.from('000000186674797069736f6d00000200', 'hex');
    replies.push(Response.json({ job_id: 'j1', status: 'processing' }),
      Response.json({ status: 'succeeded' }), Response.json({ error: 'not video' }),
      Response.json({ status: 'succeeded' }), new Response(mp4, { headers: { 'Content-Type': 'video/mp4' } }));
    expect((await run({ maasQuote: quote })).exitCode).toBe(4);
    now.value += 6000;
    expect((await run({ maasQuote: { ...quote, key: randomUUID() } })).exitCode).toBe(1);
    expect((await run({ resumeOnly: true, prompt: 'changed' })).exitCode).toBe(1);
    expect((await run({ maasQuote: quote })).exitCode).toBe(1);
    expect(existsSync(out)).toBe(false);
    expect(existsSync(out + '.maas-job.json')).toBe(true);
    const done = await run({ resumeOnly: true });
    expect(JSON.parse(done.stdout)).toEqual({ task: 'j1', quoted: true });
    expect(readFileSync(out)).toEqual(mp4);
    expect(existsSync(out + '.maas-job.json')).toBe(false);
    expect((await run({ resumeOnly: true })).exitCode).toBe(1);
    expect(calls).toEqual(['POST /v1/video/generations',
      'GET /v1/video/jobs/j1', 'GET /v1/video/jobs/j1/result',
      'GET /v1/video/jobs/j1', 'GET /v1/video/jobs/j1/result']);
  });

  it('blocks invalid quotes, changed inputs, and resume without a matching receipt before network access', async () => {
    const { calls, quote, run, img } = setup();
    for (const maasQuote of [null, {}, { ...quote, key: 'bad' }, { ...quote, id: ' ' },
      { ...quote, expiresAt: 'invalid' }, { ...quote, expiresAt: new Date(0).toISOString() },
      { ...quote, bodyHash: 'f'.repeat(64) }]) {
      expect((await run({ maasQuote })).exitCode).toBe(1);
    }
    expect((await run({ resumeOnly: true, maasQuote: quote })).exitCode).toBe(1);
    expect((await run({ maasQuote: quote }, { MAAS_VIDEO_REF_IMAGES_FIELD: 'images' })).exitCode).toBe(1);
    writeFileSync(img, 'edited');
    expect((await run({ maasQuote: quote })).exitCode).toBe(1);
    expect(calls).toEqual([]);
  });

  it('does not request a paid retry after failed submission', async () => {
    const { calls, replies, quote, run } = setup();
    replies.push(new Response(null, { status: 429 }));
    const result = await run({ maasQuote: quote });
    expect(JSON.parse(result.stdout)).toMatchObject({ error: { code: 'HTTP_429', retryable: false } });
    expect(calls).toEqual(['POST /v1/video/generations']);
  });

  it('resumes a matching legacy receipt only by GET, even when the server expires the job', async () => {
    const { calls, replies, quote, run } = setup();
    replies.push(Response.json({ job_id: 'old', status: 'processing' }), new Response(null, { status: 410 }));
    expect((await run({})).exitCode).toBe(4);
    expect((await run({ maasQuote: quote })).exitCode).toBe(1);
    expect((await run({ resumeOnly: true, seconds: 5 })).exitCode).toBe(1);
    expect(calls).toEqual(['POST /v1/videos/generations']);
    const expired = await run({ resumeOnly: true });
    expect(JSON.parse(expired.stdout)).toMatchObject({ error: { code: 'JOB_NOT_FOUND', retryable: false } });
    expect((await run({ resumeOnly: true })).exitCode).toBe(1);
    expect(calls).toEqual(['POST /v1/videos/generations', 'GET /v1/videos/generations/old']);
  });
});

describe('gen-openai-compatible async image polling', () => {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  it('submits async image job, polls GET /v1/images/jobs/{id}, downloads PNG, and cleans up sidecar', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'popost-img-async-'));
    dirs.push(dir);
    const reqPath = join(dir, 'req.json');
    const outPath = join(dir, 'out.png');
    writeFileSync(reqPath, JSON.stringify({ prompt: 'a coffee cup', aspect: '1:1' }));

    const calls: string[] = [];
    let pollCount = 0;
    const fetchMock: typeof fetch = async (input) => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith('/v1/images/generations')) {
        return new Response(
          JSON.stringify({
            id: 'img-123',
            job_id: 'img-123',
            object: 'task',
            service: 'image',
            status: 'processing',
            queue_position: 1,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/v1/images/jobs/img-123')) {
        pollCount += 1;
        if (pollCount === 1) {
          return new Response(JSON.stringify({ job_id: 'img-123', status: 'processing' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify({
            job_id: 'img-123',
            status: 'succeeded',
            data: [{ url: 'https://cdn.example.test/result.png' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === 'https://cdn.example.test/result.png') {
        return new Response(PNG_BYTES, { status: 200, headers: { 'Content-Type': 'image/png' } });
      }
      return new Response('unexpected', { status: 404 });
    };

    const res = await runGenerator(['image', reqPath, outPath], makeEnv(), makeDeps(fetchMock));
    expect(res.exitCode).toBe(0);
    expect(JSON.parse(res.stdout)).toEqual({ task: 'img-123' });
    expect(readFileSync(outPath).equals(PNG_BYTES)).toBe(true);
    expect(existsSync(`${outPath}.job.json`)).toBe(false);
    expect(calls).toContain('https://maas.example.test/v1/images/jobs/img-123');
  });

  it('supports POPOST_GEN_NO_WAIT=1 and resumes polling from sidecar without re-POSTing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'popost-img-resume-'));
    dirs.push(dir);
    const reqPath = join(dir, 'req.json');
    const outPath = join(dir, 'out.png');
    writeFileSync(reqPath, JSON.stringify({ prompt: 'a mountain', aspect: '16:9' }));

    let postCount = 0;
    const fetchMock: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('/v1/images/generations')) {
        postCount += 1;
        return new Response(
          JSON.stringify({ id: 'img-456', job_id: 'img-456', status: 'queued' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/v1/images/jobs/img-456')) {
        return new Response(
          JSON.stringify({
            job_id: 'img-456',
            status: 'succeeded',
            images: [{ b64_json: PNG_BYTES.toString('base64') }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('unexpected', { status: 404 });
    };

    const first = await runGenerator(
      ['image', reqPath, outPath],
      makeEnv({ POPOST_GEN_NO_WAIT: '1' }),
      makeDeps(fetchMock),
    );
    expect(first.exitCode).toBe(4);
    expect(JSON.parse(first.stdout)).toEqual({ pending: { task: 'img-456', state: 'queued' } });
    expect(existsSync(`${outPath}.job.json`)).toBe(true);

    const second = await runGenerator(['image', reqPath, outPath], makeEnv(), makeDeps(fetchMock));
    expect(second.exitCode).toBe(0);
    expect(postCount).toBe(1);
    expect(readFileSync(outPath).equals(PNG_BYTES)).toBe(true);
    expect(existsSync(`${outPath}.job.json`)).toBe(false);
  });

  it('deletes sidecar on terminal failure and fails closed on corrupted sidecar', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'popost-img-fail-'));
    dirs.push(dir);
    const reqPath = join(dir, 'req.json');
    const outPath = join(dir, 'out.png');
    writeFileSync(reqPath, JSON.stringify({ prompt: 'fail me', aspect: '1:1' }));

    const failFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('/v1/images/generations')) {
        return new Response(JSON.stringify({ job_id: 'img-err', status: 'processing' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ job_id: 'img-err', status: 'failed', error: 'internal error' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };
    const rFail = await runGenerator(['image', reqPath, outPath], makeEnv(), makeDeps(failFetch));
    expect(rFail.exitCode).toBe(1);
    expect(JSON.parse(rFail.stdout)).toMatchObject({ error: { code: 'IMAGE_FAILED' } });
    expect(existsSync(`${outPath}.job.json`)).toBe(false);

    writeFileSync(`${outPath}.job.json`, '{not-json');
    const rCorrupt = await runGenerator(['image', reqPath, outPath], makeEnv(), makeDeps(failFetch));
    expect(rCorrupt.exitCode).toBe(1);
    expect(JSON.parse(rCorrupt.stdout)).toMatchObject({ error: { code: 'OUTCOME_UNKNOWN' } });
  });

  it('[R1] ignores preview/poll url on pending POST, prefers data[0].url on sync, handles immediate fail, and skips ref re-encode on resume', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'popost-img-r1-'));
    dirs.push(dir);
    const reqPath = join(dir, 'req.json');
    const outPath = join(dir, 'out.png');
    const refImg = join(dir, 'ref.png');
    writeFileSync(refImg, PNG_BYTES);

    // 1. POST status=processing with top-level url must NOT download url; must persist sidecar and poll.
    writeFileSync(reqPath, JSON.stringify({ prompt: 'pending with url', aspect: '1:1', images: [refImg] }));
    let hitPoll = false;
    const pendingFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('/v1/images/generations')) {
        return new Response(
          JSON.stringify({
            job_id: 'img-pend-url',
            status: 'processing',
            url: 'https://maas.example.test/v1/images/jobs/img-pend-url',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/v1/images/jobs/img-pend-url')) {
        hitPoll = true;
        return new Response(
          JSON.stringify({ job_id: 'img-pend-url', status: 'succeeded', data: [{ url: 'https://cdn.example.test/final.png' }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === 'https://cdn.example.test/final.png') {
        return new Response(PNG_BYTES, { status: 200, headers: { 'Content-Type': 'image/png' } });
      }
      return new Response('unexpected', { status: 404 });
    };
    const rPendingNoWait = await runGenerator(
      ['image', reqPath, outPath],
      makeEnv({ POPOST_GEN_NO_WAIT: '1' }),
      makeDeps(pendingFetch),
    );
    expect(rPendingNoWait.exitCode).toBe(4);
    expect(existsSync(`${outPath}.job.json`)).toBe(true);

    // Resume with tightened upload cap (smaller than refImg): must succeed without re-encoding refImg!
    const rResumeTight = await runGenerator(
      ['image', reqPath, outPath],
      makeEnv({ POPOST_MEDIA_MAX_UPLOAD_BYTES: '4' }),
      makeDeps(pendingFetch),
    );
    expect(rResumeTight.exitCode).toBe(0);
    expect(hitPoll).toBe(true);

    // 2. Sync response: data[0].url wins over top-level obj.url
    writeFileSync(reqPath, JSON.stringify({ prompt: 'sync priority', aspect: '1:1' }));
    const syncFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('/v1/images/generations')) {
        return new Response(
          JSON.stringify({
            url: 'https://api.example.test/not-an-image',
            data: [{ url: 'https://cdn.example.test/real.png' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === 'https://cdn.example.test/real.png') {
        return new Response(PNG_BYTES, { status: 200, headers: { 'Content-Type': 'image/png' } });
      }
      return new Response('bad url chosen', { status: 400 });
    };
    const rSync = await runGenerator(['image', reqPath, outPath], makeEnv(), makeDeps(syncFetch));
    expect(rSync.exitCode).toBe(0);

    // 3. Immediate failed POST returns IMAGE_FAILED with no sidecar written
    const failSubmitFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ id: 'img-bad', status: 'failed', error: 'bad prompt' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    const rImmFail = await runGenerator(['image', reqPath, outPath], makeEnv(), makeDeps(failSubmitFetch));
    expect(rImmFail.exitCode).toBe(1);
    expect(JSON.parse(rImmFail.stdout)).toMatchObject({ error: { code: 'IMAGE_FAILED' } });
    expect(existsSync(`${outPath}.job.json`)).toBe(false);
  });

  it('[TrackB] still blocks proxy Fake-IP ULA DNS (SSRF intact) and appends fake-ip-filter diagnostic hint', async () => {
    for (const fakeIp of ['fdfe:dcba:9876::28', 'fc00::1']) {
      await expect(
        fetchWithSafeRedirects(
          globalThis.fetch,
          'https://cdn.example.test/video.mp4',
          { method: 'GET' },
          {
            baseUrl: 'https://api.example.test',
            lookupImpl: async () => [{ address: fakeIp, family: 6 }],
          },
        ),
      ).rejects.toThrow(/fake-ip-filter/);
    }

    let loopbackCode = '';
    let loopbackErr = '';
    try {
      await fetchWithSafeRedirects(
        globalThis.fetch,
        'https://cdn.example.test/video.mp4',
        { method: 'GET' },
        {
          baseUrl: 'https://api.example.test',
          lookupImpl: async () => [{ address: '127.0.0.1', family: 4 }],
        },
      );
    } catch (err) {
      const e = err as { code?: string; message?: string };
      loopbackCode = String(e?.code ?? '');
      loopbackErr = String(e?.message ?? '');
    }
    expect(loopbackCode).toBe('UNSAFE_MEDIA_URL');
    expect(loopbackErr).not.toContain('fake-ip-filter');
  });

  it('[Batch6b] honors 404 grace polling with MAAS_RETRY_MAX_ATTEMPTS=1 without enabling 503 retries', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'popost-img-b6b-'));
    dirs.push(dir);
    const reqPath = join(dir, 'req.json');
    const outOk = join(dir, 'ok.png');
    const out503 = join(dir, 'fail503.png');
    writeFileSync(reqPath, JSON.stringify({ prompt: 'grace image', aspect: '1:1' }));

    let pollCount = 0;
    const graceFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('/v1/images/generations')) {
        return Response.json({ job_id: 'img-grace-1', status: 'processing' });
      }
      if (url.endsWith('/v1/images/jobs/img-grace-1')) {
        pollCount += 1;
        if (pollCount === 1) return new Response('not yet visible', { status: 404 });
        return Response.json({
          job_id: 'img-grace-1',
          status: 'succeeded',
          images: [{ b64_json: PNG_BYTES.toString('base64') }],
        });
      }
      return new Response('unexpected', { status: 404 });
    };

    const resOk = await runGenerator(
      ['image', reqPath, outOk],
      makeEnv({ MAAS_RETRY_MAX_ATTEMPTS: '1', MAAS_404_GRACE_MS: '30000', MAAS_RETRY_BASE_DELAY_MS: '50' }),
      makeDeps(graceFetch),
    );
    expect(resOk.exitCode).toBe(0);
    expect(pollCount).toBe(2);
    expect(readFileSync(outOk).equals(PNG_BYTES)).toBe(true);
    expect(existsSync(`${outOk}.job.json`)).toBe(false);

    let poll503Count = 0;
    const fail503Fetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('/v1/images/generations')) {
        return Response.json({ job_id: 'img-503-1', status: 'processing' });
      }
      poll503Count += 1;
      return new Response('overloaded', { status: 503 });
    };
    const res503 = await runGenerator(
      ['image', reqPath, out503],
      makeEnv({ MAAS_RETRY_MAX_ATTEMPTS: '1', MAAS_404_GRACE_MS: '30000', MAAS_RETRY_BASE_DELAY_MS: '50' }),
      makeDeps(fail503Fetch),
    );
    expect(res503.exitCode).toBe(1);
    expect(poll503Count).toBe(1);
    expect(JSON.parse(res503.stdout)).toMatchObject({ error: { code: 'HTTP_503' } });
  });
});
