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
});
