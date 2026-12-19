import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  isMainModule,
  isSameOrigin,
  isTransientHttpStatus,
  isTransientNetworkError,
  normalizeBaseUrl,
  parseRetryAfterMs,
  readResponseBytesLimited,
  redactSecret,
  runGenerator,
  sha256File,
  stripDataUriBase64,
  toDataUri,
  validateMediaResponse,
  withTransientRetry,
  writeFileAtomic,
} from '../../tools/video/gen-openai-compatible/gen.mjs';
import { runTts, toAudioDataUri } from '../../tools/video/tts-openai-compatible/tts.mjs';

const tempDirs: string[] = [];
const makeTempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'popost-maas-tools-'));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

interface RecordedCall {
  url: string;
  method: string;
  body: Record<string, unknown> | null;
  auth: string | null;
}

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const binaryResponse = (bytes: Uint8Array, contentType = 'application/octet-stream', status = 200): Response =>
  new Response(Buffer.from(bytes), { status, headers: { 'content-type': contentType } });

describe('gen-openai-compatible adapter', () => {
  const baseEnv = {
    MAAS_BASE_URL: 'https://maas.example',
    MAAS_API_KEY: 'sk-test-secret-123456',
    MAAS_IMAGE_MODEL: 'example-image-model',
    MAAS_VIDEO_MODEL: 'example-video-model',
    MAAS_POLL_INTERVAL_MS: '1',
  };

  it('generates an image with local reference encoded as data URI and downloads result URL', async () => {
    const dir = makeTempDir();
    const refFile = join(dir, 'ref.png');
    const reqFile = join(dir, 'req.json');
    const outFile = join(dir, 'out.png');
    writeFileSync(refFile, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    writeFileSync(reqFile, JSON.stringify({ prompt: 'minimalist mug', aspect: '9:16', images: [refFile] }));

    const calls: RecordedCall[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const headers = new Headers(init?.headers);
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null;
      calls.push({ url, method, body, auth: headers.get('authorization') });
      if (url === 'https://maas.example/v1/images/generations') {
        return jsonResponse({ id: 'img-1', data: [{ url: 'https://cdn.example/img-1.png' }] });
      }
      if (url === 'https://cdn.example/img-1.png') {
        return binaryResponse(new Uint8Array([1, 2, 3, 4]), 'image/png');
      }
      return new Response('not found', { status: 404 });
    };

    const res = await runGenerator(['image', reqFile, outFile], baseEnv, { fetchImpl });
    expect(res.exitCode).toBe(0);
    expect(JSON.parse(res.stdout)).toEqual({ credits: 0, task: 'img-1' });
    expect(Buffer.from(readFileSync(outFile))).toEqual(Buffer.from([1, 2, 3, 4]));
    expect(calls[0]?.url).toBe('https://maas.example/v1/images/generations');
    expect(calls[0]?.body?.size).toBe('1440x2560');
    const sentImages = calls[0]?.body?.image as string[];
    expect(sentImages).toHaveLength(1);
    expect(sentImages[0]).toMatch(/^data:image\/png;base64,/);
    expect(sentImages[0]).not.toContain(refFile);
  });

  it('supports b64_json image responses and redacts secrets on upstream errors', async () => {
    const dir = makeTempDir();
    const reqFile = join(dir, 'req.json');
    const outFile = join(dir, 'out.png');
    writeFileSync(reqFile, JSON.stringify({ prompt: 'studio shot' }));

    const pngBytes = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from('PNGDATA'),
    ]);
    const b64Fetch: typeof fetch = async () =>
      jsonResponse({ data: [{ b64_json: pngBytes.toString('base64') }] });
    const ok = await runGenerator(['image', reqFile, outFile], baseEnv, { fetchImpl: b64Fetch });
    expect(ok.exitCode).toBe(0);
    expect(Buffer.from(readFileSync(outFile))).toEqual(pngBytes);

    const failFetch: typeof fetch = async () =>
      new Response(`${'x'.repeat(288)}${baseEnv.MAAS_API_KEY}`, { status: 401 });
    const failed = await runGenerator(['image', reqFile, outFile], baseEnv, { fetchImpl: failFetch });
    expect(failed.exitCode).toBe(1);
    expect(failed.stdout).not.toContain('sk-test-secret');
    expect(failed.stderr).not.toContain('sk-test-secret');
    expect(failed.stdout).toContain('[REDACTED]');

    const emptyB64Fetch: typeof fetch = async () => jsonResponse({ data: [{ b64_json: '===' }] });
    const emptyB64 = await runGenerator(['image', reqFile, outFile], baseEnv, { fetchImpl: emptyB64Fetch });
    expect(emptyB64.exitCode).toBe(1);
    expect(JSON.parse(emptyB64.stdout).error.code).toBe('NO_RESULT');
  });

  it('cleans up stale job file on poll 404, non-JSON poll, and succeeded-without-video_url', async () => {
    const dir = makeTempDir();
    const reqFile = join(dir, 'req.json');
    const outFile = join(dir, 'clip.mp4');
    writeFileSync(reqFile, JSON.stringify({ prompt: 'test clip', seconds: 4 }));

    // 1. POPOST_GEN_NO_WAIT=1 returns exit 4 without polling; resumed poll 404 removes stale job file
    let r404PollCount = 0;
    const fetch404: typeof fetch = async (_input, init) => {
      if (init?.method === 'POST') return jsonResponse({ job_id: 'vid-expired', status: 'processing' }, 201);
      r404PollCount += 1;
      return new Response('job not found', { status: 404 });
    };
    const r404Submit = await runGenerator(['video', reqFile, outFile], { ...baseEnv, POPOST_GEN_NO_WAIT: '1' }, { fetchImpl: fetch404 });
    expect(r404Submit.exitCode).toBe(4);
    expect(r404PollCount).toBe(0);
    expect(existsSync(`${outFile}.maas-job.json`)).toBe(true);
    const r404 = await runGenerator(['video', reqFile, outFile], { ...baseEnv, POPOST_GEN_NO_WAIT: '1' }, { fetchImpl: fetch404 });
    expect(r404.exitCode).toBe(1);
    expect(r404PollCount).toBe(1);
    expect(JSON.parse(r404.stdout).error.code).toBe('JOB_NOT_FOUND');
    expect(existsSync(`${outFile}.maas-job.json`)).toBe(false);

    // 2. Terminal succeeded without video_url fails immediately and cleans up job file
    const fetchNoUrl: typeof fetch = async (_input, init) => {
      if (init?.method === 'POST') return jsonResponse({ job_id: 'vid-nourl', status: 'processing' }, 201);
      return jsonResponse({ job_id: 'vid-nourl', status: 'succeeded' });
    };
    const rNoUrl = await runGenerator(['video', reqFile, outFile], baseEnv, { fetchImpl: fetchNoUrl });
    expect(rNoUrl.exitCode).toBe(1);
    expect(JSON.parse(rNoUrl.stdout).error.code).toBe('NO_RESULT');
    expect(existsSync(`${outFile}.maas-job.json`)).toBe(false);

    // 3. Non-JSON 200 poll response on resume returns BAD_RESPONSE
    const fetchBadJson: typeof fetch = async (_input, init) => {
      if (init?.method === 'POST') return jsonResponse({ job_id: 'vid-badjson', status: 'processing' }, 201);
      return new Response('<html>gateway</html>', { status: 200 });
    };
    const rBadJsonSubmit = await runGenerator(['video', reqFile, outFile], { ...baseEnv, POPOST_GEN_NO_WAIT: '1' }, { fetchImpl: fetchBadJson });
    expect(rBadJsonSubmit.exitCode).toBe(4);
    const rBadJson = await runGenerator(['video', reqFile, outFile], { ...baseEnv, POPOST_GEN_NO_WAIT: '1' }, { fetchImpl: fetchBadJson });
    expect(rBadJson.exitCode).toBe(1);
    expect(JSON.parse(rBadJson.stdout).error.code).toBe('BAD_RESPONSE');
  });

  it('enforces frame/reference mutual exclusion and POPOST_GEN_FRAMES=false', async () => {
    const dir = makeTempDir();
    const frame = join(dir, 'f.png');
    const outFile = join(dir, 'clip.mp4');
    writeFileSync(frame, Buffer.from([1, 2]));

    const reqOnlyLast = join(dir, 'only-last.json');
    writeFileSync(reqOnlyLast, JSON.stringify({ prompt: 'x', lastFrame: frame }));
    const r1 = await runGenerator(['video', reqOnlyLast, outFile], baseEnv);
    expect(r1.exitCode).toBe(1);
    expect(JSON.parse(r1.stdout).error.code).toBe('VIDEO_REQUEST_REJECTED');

    const reqMixed = join(dir, 'mixed.json');
    writeFileSync(reqMixed, JSON.stringify({ prompt: 'x', firstFrame: frame, images: [frame] }));
    const r2 = await runGenerator(['video', reqMixed, outFile], baseEnv);
    expect(r2.exitCode).toBe(1);
    expect(JSON.parse(r2.stdout).error.code).toBe('VIDEO_REQUEST_REJECTED');

    const reqFramesOnly = join(dir, 'frames-only.json');
    writeFileSync(reqFramesOnly, JSON.stringify({ prompt: 'x', firstFrame: frame }));
    const r3 = await runGenerator(['video', reqFramesOnly, outFile], { ...baseEnv, POPOST_GEN_FRAMES: 'false' });
    expect(r3.exitCode).toBe(1);
    expect(JSON.parse(r3.stdout).error.code).toBe('VIDEO_REQUEST_REJECTED');
  });

  it('handles POPOST_GEN_NO_WAIT=1 video submission, resumes polling without re-submitting, and maps frame/audio flags', async () => {
    const dir = makeTempDir();
    const firstFrame = join(dir, 'first.png');
    const lastFrame = join(dir, 'last.png');
    const reqFile = join(dir, 'req.json');
    const outFile = join(dir, 'clip.mp4');
    writeFileSync(firstFrame, Buffer.from([1, 2]));
    writeFileSync(lastFrame, Buffer.from([3, 4]));
    writeFileSync(
      reqFile,
      JSON.stringify({
        prompt: 'camera pushes in slowly',
        seconds: 4,
        aspect: '9:16',
        firstFrame,
        lastFrame,
        audio: false,
      }),
    );

    let submitCount = 0;
    let pollCount = 0;
    let lastSubmitBody: Record<string, unknown> | null = null;

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url === 'https://maas.example/v1/videos/generations' && init?.method === 'POST') {
        submitCount += 1;
        lastSubmitBody = JSON.parse(String(init.body)) as Record<string, unknown>;
        return jsonResponse({ job_id: 'vid-job-42', status: 'processing' }, 201);
      }
      if (url === 'https://maas.example/v1/videos/generations/vid-job-42') {
        pollCount += 1;
        if (pollCount === 1) return jsonResponse({ job_id: 'vid-job-42', status: 'processing' });
        return jsonResponse({ job_id: 'vid-job-42', status: 'succeeded', video_url: 'https://cdn.example/clip.mp4' });
      }
      if (url === 'https://cdn.example/clip.mp4') {
        return binaryResponse(new Uint8Array([0x00, 0x00, 0x00, 0x18]), 'video/mp4');
      }
      return new Response('not found', { status: 404 });
    };

    const first = await runGenerator(['video', reqFile, outFile], { ...baseEnv, POPOST_GEN_NO_WAIT: '1' }, { fetchImpl });
    expect(first.exitCode).toBe(4);
    expect(JSON.parse(first.stdout)).toEqual({ pending: { task: 'vid-job-42', state: 'processing' } });
    expect(existsSync(`${outFile}.maas-job.json`)).toBe(true);
    expect(submitCount).toBe(1);
    expect(pollCount).toBe(0);
    expect(lastSubmitBody).not.toBeNull();
    expect(lastSubmitBody?.['generate_audio']).toBe(false);
    expect(lastSubmitBody?.['ratio']).toBe('9:16');
    expect(lastSubmitBody?.['first_frame_image']).toMatch(/^data:image\/png;base64,/);
    expect(lastSubmitBody?.['last_frame_image']).toMatch(/^data:image\/png;base64,/);

    const second = await runGenerator(['video', reqFile, outFile], { ...baseEnv, POPOST_GEN_NO_WAIT: '1' }, { fetchImpl });
    expect(second.exitCode).toBe(4);
    expect(JSON.parse(second.stdout)).toEqual({ pending: { task: 'vid-job-42', state: 'processing' } });
    expect(submitCount).toBe(1);
    expect(pollCount).toBe(1);

    const third = await runGenerator(['video', reqFile, outFile], { ...baseEnv, POPOST_GEN_NO_WAIT: '1' }, { fetchImpl });
    expect(third.exitCode).toBe(0);
    expect(submitCount).toBe(1);
    expect(pollCount).toBe(2);
    expect(existsSync(`${outFile}.maas-job.json`)).toBe(false);
    expect(Buffer.from(readFileSync(outFile))).toEqual(Buffer.from([0x00, 0x00, 0x00, 0x18]));
  });

  it('cleans up persisted job state when upstream video generation fails', async () => {
    const dir = makeTempDir();
    const reqFile = join(dir, 'req.json');
    const outFile = join(dir, 'clip.mp4');
    writeFileSync(reqFile, JSON.stringify({ prompt: 'test clip', seconds: 4 }));

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url === 'https://maas.example/v1/videos/generations' && init?.method === 'POST') {
        return jsonResponse({ id: 'vid-fail-1', status: 'processing' }, 201);
      }
      return jsonResponse({ id: 'vid-fail-1', status: 'failed', error: { message: 'content rejected' } });
    };

    const res = await runGenerator(['video', reqFile, outFile], baseEnv, {
      fetchImpl,
      sleepImpl: async () => undefined,
    });
    expect(res.exitCode).toBe(1);
    expect(JSON.parse(res.stdout).error.code).toBe('VIDEO_FAILED');
    expect(existsSync(`${outFile}.maas-job.json`)).toBe(false);
  });

  it('exits 1 with structured JSON error when invoked as CLI without MAAS_API_KEY', () => {
    const dir = makeTempDir();
    const reqFile = join(dir, 'req.json');
    const outFile = join(dir, 'out.mp4');
    writeFileSync(reqFile, JSON.stringify({ prompt: 'test' }));
    const script = resolve(import.meta.dirname, '../../tools/video/gen-openai-compatible/gen.mjs');

    let exitStatus = 0;
    let stdout = '';
    try {
      execFileSync(process.execPath, [script, 'video', reqFile, outFile], {
        env: { PATH: process.env.PATH, MAAS_BASE_URL: 'https://maas.example' },
        encoding: 'utf8',
      });
    } catch (err) {
      const e = err as { status?: number; stdout?: string };
      exitStatus = e.status ?? 0;
      stdout = String(e.stdout ?? '');
    }
    expect(exitStatus).toBe(1);
    expect(JSON.parse(stdout).error.code).toBe('UNAUTHORIZED');
  });
});

describe('tts-openai-compatible adapter', () => {
  const baseEnv = {
    MAAS_BASE_URL: 'https://maas.example',
    MAAS_API_KEY: 'sk-test-tts-999999',
    MAAS_TTS_MODEL: 'example-tts-model',
    MAAS_TTS_VOICE: 'Cherry',
  };

  it('writes wav audio and maps popost:* voice ids to configured default voice', async () => {
    const dir = makeTempDir();
    const textFile = join(dir, 'line.txt');
    const outWav = join(dir, 'line.wav');
    writeFileSync(textFile, 'Hello Popost');

    let sentBody: Record<string, unknown> | null = null;
    const fetchImpl: typeof fetch = async (_input, init) => {
      sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return binaryResponse(new Uint8Array([0x52, 0x49, 0x46, 0x46]), 'audio/wav');
    };

    const res = await runTts([textFile, outWav, 'popost:default-female', '1.15'], baseEnv, { fetchImpl });
    expect(res.exitCode).toBe(0);
    expect(sentBody).toEqual({
      model: 'example-tts-model',
      input: 'Hello Popost',
      voice: 'Cherry',
      response_format: 'wav',
      speed: 1.15,
    });
    expect(Buffer.from(readFileSync(outWav))).toEqual(Buffer.from([0x52, 0x49, 0x46, 0x46]));
  });

  it('rejects empty text and redacts api key on HTTP failures', async () => {
    const dir = makeTempDir();
    const emptyFile = join(dir, 'empty.txt');
    const textFile = join(dir, 'text.txt');
    const outWav = join(dir, 'out.wav');
    writeFileSync(emptyFile, '   \n ');
    writeFileSync(textFile, 'Test line');

    const emptyRes = await runTts([emptyFile, outWav], baseEnv);
    expect(emptyRes.exitCode).toBe(1);
    expect(emptyRes.stderr).toContain('empty');

    const failFetch: typeof fetch = async () =>
      new Response(`${'y'.repeat(288)}${baseEnv.MAAS_API_KEY}`, { status: 403 });
    const failRes = await runTts([textFile, outWav], baseEnv, { fetchImpl: failFetch });
    expect(failRes.exitCode).toBe(1);
    expect(failRes.stderr).not.toContain('sk-test-tts');
    expect(failRes.stderr).toContain('[REDACTED]');

    let capturedVoice = '';
    const blankVoiceFetch: typeof fetch = async (_input, init) => {
      capturedVoice = String((JSON.parse(String(init?.body)) as Record<string, unknown>).voice ?? '');
      return binaryResponse(new Uint8Array([0x52, 0x49, 0x46, 0x46]), 'audio/wav');
    };
    const blankRes = await runTts([textFile, outWav], { ...baseEnv, MAAS_TTS_VOICE: '   ' }, { fetchImpl: blankVoiceFetch });
    expect(blankRes.exitCode).toBe(0);
    expect(capturedVoice).toBe('alloy');
  });

  it('supports zero-shot voice cloning via ref_audio and async job polling', async () => {
    const dir = makeTempDir();
    const textFile = join(dir, 'line.txt');
    const refAudio = join(dir, 'ref.wav');
    const outWav = join(dir, 'cloned.wav');
    writeFileSync(textFile, 'Cloned voice line');
    writeFileSync(refAudio, Buffer.from([0x52, 0x49, 0x46, 0x46]));

    let submitBody: Record<string, unknown> | null = null;
    let pollCalls = 0;

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url === 'https://maas.example/v1/audio/speech' && init?.method === 'POST') {
        submitBody = JSON.parse(String(init.body)) as Record<string, unknown>;
        return jsonResponse({ id: 'tts-clone-9', object: 'task', status: 'processing' });
      }
      if (url === 'https://maas.example/v1/audio/jobs/tts-clone-9') {
        pollCalls += 1;
        return jsonResponse({ job_id: 'tts-clone-9', status: pollCalls === 1 ? 'processing' : 'succeeded' });
      }
      if (url === 'https://maas.example/v1/audio/jobs/tts-clone-9/result') {
        return binaryResponse(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x01]), 'audio/wav');
      }
      return new Response('not found', { status: 404 });
    };

    const res = await runTts(
      [textFile, outWav],
      { ...baseEnv, MAAS_TTS_REF_AUDIO: refAudio, MAAS_POLL_INTERVAL_MS: '1' },
      { fetchImpl, sleepImpl: async () => undefined },
    );
    expect(res.exitCode).toBe(0);
    expect(pollCalls).toBe(2);
    expect(submitBody?.['voice']).toBeUndefined();
    expect(submitBody?.['ref_audio']).toMatch(/^data:audio\/wav;base64,/);
    expect(Buffer.from(readFileSync(outWav))).toEqual(Buffer.from([0x52, 0x49, 0x46, 0x46, 0x01]));
    expect(existsSync(`${outWav}.maas-job.json`)).toBe(false);
  });

  it('sends Bearer auth only to strict same-origin download URLs (never lookalike origins)', async () => {
    const dir = makeTempDir();
    const textFile = join(dir, 'line.txt');
    writeFileSync(textFile, 'Origin check');

    const scenarios = [
      {
        audioUrl: 'https://maas.example.evil.com/stolen.wav',
        expectedAuth: null,
        outFile: join(dir, 'lookalike.wav'),
      },
      {
        audioUrl: 'http://maas.example/downgraded.wav',
        expectedAuth: null,
        outFile: join(dir, 'downgrade.wav'),
      },
      {
        audioUrl: 'https://maas.example:8443/other-port.wav',
        expectedAuth: null,
        outFile: join(dir, 'port.wav'),
      },
      {
        audioUrl: 'https://maas.example/v1/files/protected.wav',
        expectedAuth: `Bearer ${baseEnv.MAAS_API_KEY}`,
        outFile: join(dir, 'same-origin.wav'),
      },
    ];

    for (const s of scenarios) {
      let capturedDownloadAuth: string | null = 'UNSET';
      const fetchImpl: typeof fetch = async (input, init) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        if (url === 'https://maas.example/v1/audio/speech') {
          return jsonResponse({ id: 'tts-origin-1', status: 'processing' });
        }
        if (url === 'https://maas.example/v1/audio/jobs/tts-origin-1') {
          return jsonResponse({ id: 'tts-origin-1', status: 'succeeded', audio_url: s.audioUrl });
        }
        if (url === s.audioUrl) {
          capturedDownloadAuth = headers.get('authorization');
          return binaryResponse(new Uint8Array([0x52, 0x49, 0x46, 0x46]), 'audio/wav');
        }
        return new Response('not found', { status: 404 });
      };

      const res = await runTts(
        [textFile, s.outFile],
        { ...baseEnv, MAAS_POLL_INTERVAL_MS: '1', MAAS_RETRY_BASE_DELAY_MS: '0' },
        { fetchImpl, sleepImpl: async () => undefined },
      );
      expect(res.exitCode).toBe(0);
      expect(capturedDownloadAuth).toBe(s.expectedAuth);
    }
  });

  it('retries transient 429/503 errors during TTS polling and download, while fast-failing on 401/404', async () => {
    const dir = makeTempDir();
    const textFile = join(dir, 'line.txt');
    const outWav = join(dir, 'retry.wav');
    writeFileSync(textFile, 'Transient retry test');

    let pollAttempts = 0;
    let downloadAttempts = 0;
    const sleepDelays: number[] = [];

    const retryFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url === 'https://maas.example/v1/audio/speech') {
        return jsonResponse({ id: 'tts-retry-1', status: 'processing' });
      }
      if (url === 'https://maas.example/v1/audio/jobs/tts-retry-1') {
        pollAttempts += 1;
        if (pollAttempts === 1) return new Response('rate limited', { status: 429 });
        if (pollAttempts === 2) return new Response('service unavailable', { status: 503 });
        return jsonResponse({ id: 'tts-retry-1', status: 'succeeded' });
      }
      if (url === 'https://maas.example/v1/audio/jobs/tts-retry-1/result') {
        downloadAttempts += 1;
        if (downloadAttempts === 1) return new Response('temporary outage', { status: 503 });
        return binaryResponse(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x09]), 'audio/wav');
      }
      return new Response('not found', { status: 404 });
    };

    const ok = await runTts(
      [textFile, outWav],
      { ...baseEnv, MAAS_POLL_INTERVAL_MS: '5', MAAS_RETRY_BASE_DELAY_MS: '10' },
      { fetchImpl: retryFetch, sleepImpl: async (ms) => { sleepDelays.push(ms); } },
    );
    expect(ok.exitCode).toBe(0);
    expect(pollAttempts).toBe(3);
    expect(downloadAttempts).toBe(2);
    expect(sleepDelays).toEqual([10, 20, 10]);
    expect(existsSync(`${outWav}.maas-job.json`)).toBe(false);

    // 401 must fail fast without retrying
    const out401 = join(dir, 'fail401.wav');
    let poll401Count = 0;
    const fetch401: typeof fetch = async (input) => {
      const url = String(input);
      if (url === 'https://maas.example/v1/audio/speech') {
        return jsonResponse({ id: 'tts-401', status: 'processing' });
      }
      poll401Count += 1;
      return new Response('unauthorized', { status: 401 });
    };
    const r401 = await runTts(
      [textFile, out401],
      { ...baseEnv, MAAS_RETRY_BASE_DELAY_MS: '1' },
      { fetchImpl: fetch401, sleepImpl: async () => undefined },
    );
    expect(r401.exitCode).toBe(1);
    expect(poll401Count).toBe(1);
    expect(r401.stderr).toContain('401');

    // Fresh submit 404 retries once for eventual consistency, then cleans up persisted sidecar on 2nd 404
    const out404 = join(dir, 'fail404.wav');
    let poll404Count = 0;
    const fetch404: typeof fetch = async (input) => {
      const url = String(input);
      if (url === 'https://maas.example/v1/audio/speech') {
        return jsonResponse({ id: 'tts-404', status: 'processing' });
      }
      poll404Count += 1;
      return new Response('gone', { status: 404 });
    };
    const r404 = await runTts(
      [textFile, out404],
      { ...baseEnv, MAAS_RETRY_BASE_DELAY_MS: '1' },
      { fetchImpl: fetch404, sleepImpl: async () => undefined },
    );
    expect(r404.exitCode).toBe(1);
    expect(poll404Count).toBe(2);
    expect(existsSync(`${out404}.maas-job.json`)).toBe(false);
  });

  it('resumes persisted async TTS job on retry without double-POSTing and invalidates when ref audio bytes change', async () => {
    const dir = makeTempDir();
    const textFile = join(dir, 'line.txt');
    const refAudio = join(dir, 'speaker.m4a');
    const outWav = join(dir, 'resumed.wav');
    writeFileSync(textFile, 'Resume this voice clone job');
    writeFileSync(refAudio, Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]));

    let postCount = 0;
    let pollCount = 0;
    let failPollWith503 = true;

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url === 'https://maas.example/v1/audio/speech' && init?.method === 'POST') {
        postCount += 1;
        return jsonResponse({ id: `tts-resume-${postCount}`, status: 'processing' });
      }
      if (url === 'https://maas.example/v1/audio/jobs/tts-resume-1') {
        pollCount += 1;
        if (failPollWith503) return new Response('upstream overloaded', { status: 503 });
        return jsonResponse({ id: 'tts-resume-1', status: 'succeeded' });
      }
      if (url === 'https://maas.example/v1/audio/jobs/tts-resume-1/result') {
        return binaryResponse(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x22]), 'audio/wav');
      }
      if (url === 'https://maas.example/v1/audio/jobs/tts-resume-2') {
        return jsonResponse({ id: 'tts-resume-2', status: 'succeeded' });
      }
      if (url === 'https://maas.example/v1/audio/jobs/tts-resume-2/result') {
        return binaryResponse(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x33]), 'audio/wav');
      }
      return new Response('not found', { status: 404 });
    };

    const env = {
      ...baseEnv,
      MAAS_TTS_REF_AUDIO: refAudio,
      MAAS_TTS_REF_TEXT: 'reference transcript',
      MAAS_POLL_INTERVAL_MS: '1',
      MAAS_RETRY_MAX_ATTEMPTS: '2',
      MAAS_RETRY_BASE_DELAY_MS: '0',
    };

    // First attempt submits job and fails after exhausting transient retries, keeping sidecar
    const first = await runTts([textFile, outWav], env, { fetchImpl, sleepImpl: async () => undefined });
    expect(first.exitCode).toBe(1);
    expect(postCount).toBe(1);
    expect(pollCount).toBe(2);
    expect(existsSync(`${outWav}.maas-job.json`)).toBe(true);
    const savedSidecarRaw = readFileSync(`${outWav}.maas-job.json`, 'utf8');
    expect(existsSync(outWav)).toBe(false);

    // Retry with identical inputs resumes tts-resume-1 without calling POST /v1/audio/speech again
    failPollWith503 = false;
    const second = await runTts([textFile, outWav], env, { fetchImpl, sleepImpl: async () => undefined });
    expect(second.exitCode).toBe(0);
    expect(postCount).toBe(1);
    expect(pollCount).toBe(3);
    expect(existsSync(`${outWav}.maas-job.json`)).toBe(false);
    expect(Buffer.from(readFileSync(outWav))).toEqual(Buffer.from([0x52, 0x49, 0x46, 0x46, 0x22]));

    // Restore exact sidecar from Run 1, then replace refAudio bytes at the SAME path -> reqHash must invalidate
    writeFileSync(`${outWav}.maas-job.json`, savedSidecarRaw);
    writeFileSync(refAudio, Buffer.from([0x00, 0x00, 0x00, 0x18, 0x99, 0x88, 0x77, 0x66]));
    const third = await runTts([textFile, outWav], env, { fetchImpl, sleepImpl: async () => undefined });
    expect(third.exitCode).toBe(0);
    expect(postCount).toBe(2);
    expect(Buffer.from(readFileSync(outWav))).toEqual(Buffer.from([0x52, 0x49, 0x46, 0x46, 0x33]));
  });

  it('rejects 200 HTML/JSON audio responses and decodes b64_json with data URI prefix', async () => {
    const dir = makeTempDir();
    const textFile = join(dir, 'line.txt');
    writeFileSync(textFile, 'Validate audio response');

    // Sync 200 text/html must be rejected and NOT written to disk
    const htmlOut = join(dir, 'html.wav');
    const htmlFetch: typeof fetch = async () =>
      new Response('<!doctype html><html><body>Proxy Error</body></html>', {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    const htmlRes = await runTts([textFile, htmlOut], baseEnv, { fetchImpl: htmlFetch });
    expect(htmlRes.exitCode).toBe(1);
    expect(htmlRes.stderr).toContain('200');
    expect(htmlRes.stderr).toContain('Proxy Error');
    expect(existsSync(htmlOut)).toBe(false);

    // Async download returning 200 application/json error body must be rejected
    const jsonOut = join(dir, 'json-err.wav');
    const jsonDownloadFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url === 'https://maas.example/v1/audio/speech') {
        return jsonResponse({ id: 'tts-bad-dl', status: 'processing' });
      }
      if (url === 'https://maas.example/v1/audio/jobs/tts-bad-dl') {
        return jsonResponse({ id: 'tts-bad-dl', status: 'succeeded' });
      }
      return new Response('{"error":"signed url expired"}', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    const jsonDlRes = await runTts(
      [textFile, jsonOut],
      { ...baseEnv, MAAS_RETRY_BASE_DELAY_MS: '0' },
      { fetchImpl: jsonDownloadFetch, sleepImpl: async () => undefined },
    );
    expect(jsonDlRes.exitCode).toBe(1);
    expect(jsonDlRes.stderr).toContain('200');
    expect(jsonDlRes.stderr).toContain('signed url expired');
    expect(existsSync(jsonOut)).toBe(false);

    // b64_json with data:audio/wav;base64, prefix decodes cleanly
    const b64Out = join(dir, 'b64.wav');
    const rawWav = Buffer.from([0x52, 0x49, 0x46, 0x46, 0x10, 0x20]);
    const b64Fetch: typeof fetch = async () =>
      jsonResponse({ b64_json: `data:audio/wav;base64,${rawWav.toString('base64')}` });
    const b64Res = await runTts([textFile, b64Out], baseEnv, { fetchImpl: b64Fetch });
    expect(b64Res.exitCode).toBe(0);
    expect(Buffer.from(readFileSync(b64Out))).toEqual(rawWav);
  });
});

describe('gen-openai-compatible security, retry, content hashing, and media validation regressions', () => {
  const baseEnv = {
    MAAS_BASE_URL: 'https://maas.example',
    MAAS_API_KEY: 'sk-test-secret-123456',
    MAAS_IMAGE_MODEL: 'example-image-model',
    MAAS_VIDEO_MODEL: 'example-video-model',
    MAAS_POLL_INTERVAL_MS: '1',
    MAAS_RETRY_BASE_DELAY_MS: '0',
  };

  it('sends Bearer auth on same-origin download URLs only and blocks lookalike origins in gen.mjs', async () => {
    const dir = makeTempDir();
    const imgReq = join(dir, 'img-req.json');
    const vidReq = join(dir, 'vid-req.json');
    writeFileSync(imgReq, JSON.stringify({ prompt: 'studio portrait' }));
    writeFileSync(vidReq, JSON.stringify({ prompt: 'camera orbit', seconds: 4 }));

    const downloadAuthByUrl = new Map<string, string | null>();
    const makeImageFetch = (resultUrl: string): typeof fetch => async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      if (url === 'https://maas.example/v1/images/generations') {
        return jsonResponse({ id: 'img-auth', data: [{ url: resultUrl }] });
      }
      if (url === resultUrl) {
        downloadAuthByUrl.set(url, headers.get('authorization'));
        return binaryResponse(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), 'image/png');
      }
      return new Response('not found', { status: 404 });
    };

    const evilImgUrl = 'https://maas.example.evil.com/img.png';
    const sameImgUrl = 'https://maas.example/v1/files/img.png';
    const rEvilImg = await runGenerator(['image', imgReq, join(dir, 'evil.png')], baseEnv, { fetchImpl: makeImageFetch(evilImgUrl) });
    const rSameImg = await runGenerator(['image', imgReq, join(dir, 'same.png')], baseEnv, { fetchImpl: makeImageFetch(sameImgUrl) });
    expect(rEvilImg.exitCode).toBe(0);
    expect(rSameImg.exitCode).toBe(0);
    expect(downloadAuthByUrl.get(evilImgUrl)).toBeNull();
    expect(downloadAuthByUrl.get(sameImgUrl)).toBe(`Bearer ${baseEnv.MAAS_API_KEY}`);

    const makeVideoFetch = (videoUrl: string): typeof fetch => async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      if (url === 'https://maas.example/v1/videos/generations' && init?.method === 'POST') {
        return jsonResponse({ job_id: 'vid-auth', status: 'processing' }, 201);
      }
      if (url === 'https://maas.example/v1/videos/generations/vid-auth') {
        return jsonResponse({ job_id: 'vid-auth', status: 'succeeded', video_url: videoUrl });
      }
      if (url === videoUrl) {
        downloadAuthByUrl.set(url, headers.get('authorization'));
        return binaryResponse(new Uint8Array([0x00, 0x00, 0x00, 0x18]), 'video/mp4');
      }
      return new Response('not found', { status: 404 });
    };

    const evilVidUrl = 'https://maas.example.evil.com/clip.mp4';
    const sameVidUrl = 'https://maas.example/v1/files/clip.mp4';
    const rEvilVid = await runGenerator(['video', vidReq, join(dir, 'evil.mp4')], baseEnv, { fetchImpl: makeVideoFetch(evilVidUrl) });
    const rSameVid = await runGenerator(['video', vidReq, join(dir, 'same.mp4')], baseEnv, { fetchImpl: makeVideoFetch(sameVidUrl) });
    expect(rEvilVid.exitCode).toBe(0);
    expect(rSameVid.exitCode).toBe(0);
    expect(downloadAuthByUrl.get(evilVidUrl)).toBeNull();
    expect(downloadAuthByUrl.get(sameVidUrl)).toBe(`Bearer ${baseEnv.MAAS_API_KEY}`);
  });

  it('retries transient 429/503/network errors in gen.mjs polling and download while fast-failing on 401/404', async () => {
    const dir = makeTempDir();
    const reqFile = join(dir, 'req.json');
    const outFile = join(dir, 'clip.mp4');
    writeFileSync(reqFile, JSON.stringify({ prompt: 'ocean waves', seconds: 4 }));

    let pollCount = 0;
    let dlCount = 0;
    const backoffDelays: number[] = [];

    const fetchRetry: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url === 'https://maas.example/v1/videos/generations' && init?.method === 'POST') {
        return jsonResponse({ job_id: 'vid-transient', status: 'processing' }, 201);
      }
      if (url === 'https://maas.example/v1/videos/generations/vid-transient') {
        pollCount += 1;
        if (pollCount === 1) return new Response('slow down', { status: 429 });
        if (pollCount === 2) return new Response('gateway unavailable', { status: 503 });
        if (pollCount === 3) throw new TypeError('fetch failed');
        return jsonResponse({ job_id: 'vid-transient', status: 'succeeded', video_url: 'https://cdn.example/ok.mp4' });
      }
      if (url === 'https://cdn.example/ok.mp4') {
        dlCount += 1;
        if (dlCount === 1) return new Response('bad gateway', { status: 502 });
        return binaryResponse(new Uint8Array([0x00, 0x00, 0x00, 0x18]), 'video/mp4');
      }
      return new Response('not found', { status: 404 });
    };

    const ok = await runGenerator(
      ['video', reqFile, outFile],
      { ...baseEnv, MAAS_RETRY_BASE_DELAY_MS: '5' },
      { fetchImpl: fetchRetry, sleepImpl: async (ms) => { backoffDelays.push(ms); } },
    );
    expect(ok.exitCode).toBe(0);
    expect(pollCount).toBe(4);
    expect(dlCount).toBe(2);
    expect(backoffDelays).toEqual([5, 10, 20, 5]);
    expect(existsSync(`${outFile}.maas-job.json`)).toBe(false);

    // 401 on poll must fail fast without retrying
    const out401 = join(dir, 'clip401.mp4');
    let poll401Calls = 0;
    const fetch401: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url === 'https://maas.example/v1/videos/generations' && init?.method === 'POST') {
        return jsonResponse({ job_id: 'vid-401', status: 'processing' }, 201);
      }
      poll401Calls += 1;
      return new Response('invalid token', { status: 401 });
    };
    const r401 = await runGenerator(['video', reqFile, out401], baseEnv, {
      fetchImpl: fetch401,
      sleepImpl: async () => undefined,
    });
    expect(r401.exitCode).toBe(1);
    expect(poll401Calls).toBe(1);
    expect(JSON.parse(r401.stdout).error.code).toBe('HTTP_401');
    expect(JSON.parse(r401.stdout).error.retryable).toBe(false);

    // Fresh submit 404 retries once for eventual consistency, then deletes sidecar on 2nd 404
    const out404 = join(dir, 'clip404.mp4');
    let poll404Calls = 0;
    const fetch404: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url === 'https://maas.example/v1/videos/generations' && init?.method === 'POST') {
        return jsonResponse({ job_id: 'vid-404', status: 'processing' }, 201);
      }
      poll404Calls += 1;
      return new Response('missing job', { status: 404 });
    };
    const r404 = await runGenerator(['video', reqFile, out404], baseEnv, {
      fetchImpl: fetch404,
      sleepImpl: async () => undefined,
    });
    expect(r404.exitCode).toBe(1);
    expect(poll404Calls).toBe(2);
    expect(JSON.parse(r404.stdout).error.code).toBe('JOB_NOT_FOUND');
    expect(existsSync(`${out404}.maas-job.json`)).toBe(false);
  });

  it('invalidates gen.mjs video reqHash when reference image bytes change at the same file path', async () => {
    const dir = makeTempDir();
    const anchorPath = join(dir, 'host-anchor.png');
    const reqFile = join(dir, 'req.json');
    const outFile = join(dir, 'host-talk.mp4');
    writeFileSync(anchorPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02]));
    writeFileSync(reqFile, JSON.stringify({ prompt: 'host talking', seconds: 5, aspect: '9:16', images: [anchorPath] }));

    let submitCount = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url === 'https://maas.example/v1/videos/generations' && init?.method === 'POST') {
        submitCount += 1;
        return jsonResponse({ job_id: `vid-content-${submitCount}`, status: 'processing' }, 201);
      }
      const match = url.match(/\/v1\/videos\/generations\/([^/]+)$/);
      if (match) {
        return jsonResponse({ job_id: match[1], status: 'processing' });
      }
      return new Response('not found', { status: 404 });
    };

    const envNoWait = { ...baseEnv, POPOST_GEN_NO_WAIT: '1' };

    // 1. Initial submit creates sidecar with hashA
    const run1 = await runGenerator(['video', reqFile, outFile], envNoWait, { fetchImpl });
    expect(run1.exitCode).toBe(4);
    expect(submitCount).toBe(1);
    const job1 = JSON.parse(readFileSync(`${outFile}.maas-job.json`, 'utf8')) as { jobId: string; reqHash: string };
    expect(job1.jobId).toBe('vid-content-1');

    // 2. Unchanged bytes at same path resumes vid-content-1 (no second POST)
    const run2 = await runGenerator(['video', reqFile, outFile], envNoWait, { fetchImpl });
    expect(run2.exitCode).toBe(4);
    expect(submitCount).toBe(1);
    expect(JSON.parse(run2.stdout).pending.task).toBe('vid-content-1');

    // 3. Overwrite host-anchor.png at the EXACT SAME path with different bytes -> reqHash MUST change -> new POST!
    writeFileSync(anchorPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xaa, 0xbb]));
    const run3 = await runGenerator(['video', reqFile, outFile], envNoWait, { fetchImpl });
    expect(run3.exitCode).toBe(4);
    expect(submitCount).toBe(2);
    const job2 = JSON.parse(readFileSync(`${outFile}.maas-job.json`, 'utf8')) as { jobId: string; reqHash: string };
    expect(job2.jobId).toBe('vid-content-2');
    expect(job2.reqHash).not.toBe(job1.reqHash);
  });

  it('rejects 200 text/html and application/json download responses and strips data URI prefix from b64_json', async () => {
    const dir = makeTempDir();
    const imgReq = join(dir, 'img.json');
    const vidReq = join(dir, 'vid.json');
    writeFileSync(imgReq, JSON.stringify({ prompt: 'product hero' }));
    writeFileSync(vidReq, JSON.stringify({ prompt: 'product spin', seconds: 4 }));

    // 200 text/html image download rejected & not written
    const htmlImgOut = join(dir, 'bad-html.png');
    const htmlImgFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url === 'https://maas.example/v1/images/generations') {
        return jsonResponse({ data: [{ url: 'https://cdn.example/bad.png' }] });
      }
      return new Response('<!DOCTYPE html><html><body>Access Denied</body></html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    };
    const rHtml = await runGenerator(['image', imgReq, htmlImgOut], baseEnv, { fetchImpl: htmlImgFetch });
    expect(rHtml.exitCode).toBe(1);
    expect(JSON.parse(rHtml.stdout).error.code).toBe('INVALID_MEDIA_RESPONSE');
    expect(JSON.parse(rHtml.stdout).error.retryable).toBe(false);
    expect(rHtml.stderr).toContain('200');
    expect(rHtml.stderr).toContain('Access Denied');
    expect(existsSync(htmlImgOut)).toBe(false);

    // 200 application/json video download rejected & not written (and sniffed HTML with octet-stream also rejected)
    const jsonVidOut = join(dir, 'bad-json.mp4');
    const jsonVidFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url === 'https://maas.example/v1/videos/generations' && init?.method === 'POST') {
        return jsonResponse({ job_id: 'vid-json-dl', status: 'processing' }, 201);
      }
      if (url === 'https://maas.example/v1/videos/generations/vid-json-dl') {
        return jsonResponse({ job_id: 'vid-json-dl', status: 'succeeded', video_url: 'https://cdn.example/bad.mp4' });
      }
      return new Response('{"error":"token expired"}', {
        status: 200,
        headers: { 'content-type': 'application/octet-stream' },
      });
    };
    const rJson = await runGenerator(['video', vidReq, jsonVidOut], baseEnv, { fetchImpl: jsonVidFetch });
    expect(rJson.exitCode).toBe(1);
    expect(JSON.parse(rJson.stdout).error.code).toBe('INVALID_MEDIA_RESPONSE');
    expect(rJson.stderr).toContain('token expired');
    expect(existsSync(jsonVidOut)).toBe(false);

    // b64_json with data:image/png;base64, prefix decodes cleanly to raw PNG bytes
    const b64Out = join(dir, 'prefixed.png');
    const expectedPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const prefixedB64Fetch: typeof fetch = async () =>
      jsonResponse({
        data: [{ b64_json: `data:image/png;base64,${expectedPng.toString('base64')}` }],
      });
    const rB64 = await runGenerator(['image', imgReq, b64Out], baseEnv, { fetchImpl: prefixedB64Fetch });
    expect(rB64.exitCode).toBe(0);
    expect(Buffer.from(readFileSync(b64Out))).toEqual(expectedPng);
  });

  it('maps .m4a/.flac/.ogg/.webm/.aac/.opus MIME types in toDataUri and validates shared helpers', async () => {
    const dir = makeTempDir();
    const mimeCases: Array<[string, string]> = [
      ['sample.m4a', 'audio/mp4'],
      ['sample.flac', 'audio/flac'],
      ['sample.ogg', 'audio/ogg'],
      ['sample.webm', 'audio/webm'],
      ['sample.aac', 'audio/aac'],
      ['sample.opus', 'audio/opus'],
      ['sample.wav', 'audio/wav'],
      ['sample.mp3', 'audio/mpeg'],
      ['sample.webp', 'image/webp'],
    ];

    const payload = Buffer.from([1, 2, 3, 4]);
    const expectedB64 = payload.toString('base64');
    for (const [filename, expectedMime] of mimeCases) {
      const filePath = join(dir, filename);
      writeFileSync(filePath, payload);
      expect(toDataUri(filePath)).toBe(`data:${expectedMime};base64,${expectedB64}`);
      if (expectedMime.startsWith('audio/')) {
        expect(toAudioDataUri(filePath)).toBe(`data:${expectedMime};base64,${expectedB64}`);
      }
    }

    // Shared origin, status, network error, retry, base64 stripping, sha256File, and writeFileAtomic checks
    expect(isSameOrigin('https://maas.example/v1/file', 'https://maas.example')).toBe(true);
    expect(isSameOrigin('https://maas.example.evil.com/v1/file', 'https://maas.example')).toBe(false);
    expect(isSameOrigin('http://maas.example/v1/file', 'https://maas.example')).toBe(false);
    expect(isSameOrigin('not-a-url', 'https://maas.example')).toBe(false);

    for (const s of [408, 429, 500, 502, 503, 504]) expect(isTransientHttpStatus(s)).toBe(true);
    for (const s of [400, 401, 403, 404, 410, 422]) expect(isTransientHttpStatus(s)).toBe(false);

    expect(isTransientNetworkError(new TypeError('fetch failed'))).toBe(true);
    expect(isTransientNetworkError(Object.assign(new Error('timeout'), { name: 'AbortError' }))).toBe(true);
    expect(isTransientNetworkError(Object.assign(new Error('reset'), { cause: { code: 'ECONNRESET' } }))).toBe(true);
    expect(isTransientNetworkError(Object.assign(new Error('socket'), { cause: { code: 'UND_ERR_SOCKET' } }))).toBe(true);
    expect(isTransientNetworkError(new Error('permanent validation error'))).toBe(false);

    expect(stripDataUriBase64('data:image/png;base64,QUJD')).toBe('QUJD');
    expect(stripDataUriBase64('QUJD')).toBe('QUJD');

    // withTransientRetry never retries non-transient HTTP 400/401/403/404/410/422
    for (const status of [400, 401, 403, 404, 410, 422]) {
      let attempts = 0;
      await expect(
        withTransientRetry(
          async () => {
            attempts += 1;
            const err = Object.assign(new Error(`HTTP ${status}`), { status });
            throw err;
          },
          { maxAttempts: 4, baseDelayMs: 0 },
        ),
      ).rejects.toThrow(`HTTP ${status}`);
      expect(attempts).toBe(1);
    }

    const atomicTarget = join(dir, 'nested', 'atomic.bin');
    const atomicBytes = Buffer.from('atomic-payload-bytes');
    writeFileAtomic(atomicTarget, atomicBytes);
    expect(readFileSync(atomicTarget)).toEqual(atomicBytes);
    expect(readdirSync(join(dir, 'nested'))).toEqual(['atomic.bin']);
    expect(sha256File(atomicTarget)).toBe(createHash('sha256').update(atomicBytes).digest('hex'));

    // End-to-end gen.mjs video request with .webm/.m4a reference audio encodes accurate MIME types
    const audioReq = join(dir, 'audio-ref-req.json');
    const audioOut = join(dir, 'audio-ref.mp4');
    writeFileSync(
      audioReq,
      JSON.stringify({ prompt: 'beat synced clip', seconds: 4, audios: [join(dir, 'sample.m4a'), join(dir, 'sample.webm')] }),
    );
    let sentAudios: string[] = [];
    const audioFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url === 'https://maas.example/v1/videos/generations' && init?.method === 'POST') {
        const parsed = JSON.parse(String(init.body)) as { reference_audios?: string[] };
        sentAudios = parsed.reference_audios ?? [];
        return jsonResponse({ job_id: 'vid-aud-1', status: 'processing' }, 201);
      }
      return jsonResponse({ job_id: 'vid-aud-1', status: 'processing' });
    };
    const audRes = await runGenerator(['video', audioReq, audioOut], { ...baseEnv, POPOST_GEN_NO_WAIT: '1' }, { fetchImpl: audioFetch });
    expect(audRes.exitCode).toBe(4);
    expect(sentAudios).toEqual([
      `data:audio/mp4;base64,${expectedB64}`,
      `data:audio/webm;base64,${expectedB64}`,
    ]);
  });
});

describe('openai-compatible adapter P1/P2 audit regressions', () => {
  const baseEnv = {
    MAAS_BASE_URL: 'https://maas.example',
    MAAS_API_KEY: 'sk-audit-secret/key+123=',
    MAAS_IMAGE_MODEL: 'example-image-model',
    MAAS_VIDEO_MODEL: 'example-video-model',
    MAAS_TTS_MODEL: 'example-tts-model',
    MAAS_POLL_INTERVAL_MS: '1',
    MAAS_RETRY_BASE_DELAY_MS: '0',
  };

  it('[P1-6] checks TERMINAL_FAIL_STATES before video_url and keeps polling non-terminal statuses with video_url', async () => {
    const dir = makeTempDir();
    const reqFile = join(dir, 'req.json');
    writeFileSync(reqFile, JSON.stringify({ prompt: 'drone flyover', seconds: 4 }));

    // 1. Failed status WITH stale video_url must fail and clean sidecar without downloading
    const failOut = join(dir, 'stale-fail.mp4');
    let downloadedStale = false;
    const failFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (init?.method === 'POST') return jsonResponse({ job_id: 'vid-stale-fail', status: 'processing' }, 201);
      if (url.includes('/vid-stale-fail')) {
        return jsonResponse({
          job_id: 'vid-stale-fail',
          status: 'failed',
          video_url: 'https://cdn.example/stale.mp4',
          error: { message: 'post-process failed' },
        });
      }
      downloadedStale = true;
      return binaryResponse(new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]), 'video/mp4');
    };
    const rFail = await runGenerator(['video', reqFile, failOut], baseEnv, {
      fetchImpl: failFetch,
      sleepImpl: async () => undefined,
    });
    expect(rFail.exitCode).toBe(1);
    expect(JSON.parse(rFail.stdout).error.code).toBe('VIDEO_FAILED');
    expect(downloadedStale).toBe(false);
    expect(existsSync(`${failOut}.maas-job.json`)).toBe(false);
    expect(existsSync(failOut)).toBe(false);

    // 2. Non-terminal statuses with video_url keep polling until terminal success
    const pollOut = join(dir, 'non-terminal.mp4');
    const mp4Bytes = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]);
    const states = ['processing', 'queued', 'pending', 'running', 'in_progress'];
    let pollIdx = 0;
    const pollFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (init?.method === 'POST') return jsonResponse({ job_id: 'vid-wait-url', status: 'queued' }, 201);
      if (url.includes('/vid-wait-url')) {
        if (pollIdx < states.length) {
          const st = states[pollIdx];
          pollIdx += 1;
          return jsonResponse({ job_id: 'vid-wait-url', status: st, video_url: 'https://cdn.example/preview.mp4' });
        }
        return jsonResponse({ job_id: 'vid-wait-url', status: 'succeeded', video_url: 'https://cdn.example/final.mp4' });
      }
      return binaryResponse(mp4Bytes, 'video/mp4');
    };
    const rWait = await runGenerator(['video', reqFile, pollOut], baseEnv, {
      fetchImpl: pollFetch,
      sleepImpl: async () => undefined,
    });
    expect(rWait.exitCode).toBe(0);
    expect(pollIdx).toBe(states.length);
    expect(Buffer.from(readFileSync(pollOut))).toEqual(Buffer.from(mp4Bytes));

    // 3. Absent status with video_url is treated as final
    const absentOut = join(dir, 'absent-status.mp4');
    const absentFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (init?.method === 'POST') return jsonResponse({ job_id: 'vid-no-status', status: 'processing' }, 201);
      if (url.includes('/vid-no-status')) {
        return jsonResponse({ job_id: 'vid-no-status', video_url: 'https://cdn.example/done.mp4' });
      }
      return binaryResponse(mp4Bytes, 'video/mp4');
    };
    const rAbsent = await runGenerator(['video', reqFile, absentOut], baseEnv, {
      fetchImpl: absentFetch,
      sleepImpl: async () => undefined,
    });
    expect(rAbsent.exitCode).toBe(0);
  });

  it('[P1-7] executes gen.mjs and tts.mjs when invoked through symlinks', () => {
    const dir = makeTempDir();
    const genTarget = resolve(import.meta.dirname, '../../tools/video/gen-openai-compatible/gen.mjs');
    const ttsTarget = resolve(import.meta.dirname, '../../tools/video/tts-openai-compatible/tts.mjs');
    const genLink = join(dir, 'gen-link.mjs');
    const ttsLink = join(dir, 'tts-link.mjs');
    symlinkSync(genTarget, genLink);
    symlinkSync(ttsTarget, ttsLink);

    expect(isMainModule(`file://${genTarget}`, genLink)).toBe(true);

    const reqFile = join(dir, 'req.json');
    const outFile = join(dir, 'out.mp4');
    writeFileSync(reqFile, JSON.stringify({ prompt: 'symlink check' }));

    let genStatus = 0;
    let genStdout = '';
    try {
      execFileSync(process.execPath, [genLink, 'video', reqFile, outFile], {
        env: { PATH: process.env.PATH, MAAS_BASE_URL: 'https://maas.example' },
        encoding: 'utf8',
      });
    } catch (err) {
      const e = err as { status?: number; stdout?: string };
      genStatus = e.status ?? 0;
      genStdout = String(e.stdout ?? '');
    }
    expect(genStatus).toBe(1);
    expect(JSON.parse(genStdout).error.code).toBe('UNAUTHORIZED');

    const txtFile = join(dir, 'line.txt');
    writeFileSync(txtFile, 'hello');
    let ttsStatus = 0;
    let ttsStderr = '';
    try {
      execFileSync(process.execPath, [ttsLink, txtFile, join(dir, 'out.wav')], {
        env: { PATH: process.env.PATH, MAAS_BASE_URL: 'https://maas.example' },
        encoding: 'utf8',
      });
    } catch (err) {
      const e = err as { status?: number; stderr?: string };
      ttsStatus = e.status ?? 0;
      ttsStderr = String(e.stderr ?? '');
    }
    expect(ttsStatus).toBe(1);
    expect(ttsStderr).toContain('MAAS_API_KEY');
  });

  it('[P1-8] validates media MIME, whitespace-only, magic bytes, and allows non-JSON { binary audio', () => {
    expect(() =>
      validateMediaResponse(
        new Response('   \r\n\t  ', { headers: { 'content-type': 'image/png' } }),
        Buffer.from('   \r\n\t  '),
        'image',
      ),
    ).toThrow(/whitespace-only/i);

    expect(() =>
      validateMediaResponse(
        new Response('a,b\n1,2', { headers: { 'content-type': 'text/csv' } }),
        Buffer.from('a,b\n1,2'),
        'image',
      ),
    ).toThrow(/text\/csv/i);

    expect(() =>
      validateMediaResponse(
        new Response('alert(1)', { headers: { 'content-type': 'application/javascript' } }),
        Buffer.from('alert(1)'),
        'image',
      ),
    ).toThrow(/application\/javascript/i);

    expect(() =>
      validateMediaResponse(
        new Response('not-an-image-at-all', { headers: { 'content-type': 'image/png' } }),
        Buffer.from('not-an-image-at-all'),
        'image',
      ),
    ).toThrow(/invalid magic bytes/i);

    expect(() =>
      validateMediaResponse(
        new Response('', { headers: { 'content-type': 'audio/wav' } }),
        Buffer.from('RIFF\x00\x00\x00\x00AVI ', 'latin1'),
        'audio',
      ),
    ).toThrow(/RIFF subtype/i);

    // Non-JSON binary audio starting with `{` must be accepted with audio/mpeg
    const binaryBraceAudio = Buffer.concat([Buffer.from('{"a":'), Buffer.from([0xff, 0xfb, 0x90, 0x64])]);
    expect(() =>
      validateMediaResponse(
        new Response(binaryBraceAudio, { headers: { 'content-type': 'audio/mpeg' } }),
        binaryBraceAudio,
        'audio',
      ),
    ).not.toThrow();

    // Valid JSON object error payload must still be rejected even with audio/mpeg
    expect(() =>
      validateMediaResponse(
        new Response('{"error":"expired"}', { headers: { 'content-type': 'audio/mpeg' } }),
        Buffer.from('{"error":"expired"}'),
        'audio',
      ),
    ).toThrow(/sniffed JSON/i);
  });

  it('[P1-9] enforces upload and download byte caps in toDataUri and readResponseBytesLimited', async () => {
    const dir = makeTempDir();
    const bigFile = join(dir, 'big.png');
    writeFileSync(bigFile, Buffer.alloc(64, 0x01));
    expect(() => toDataUri(bigFile, 'image/png', { maxBytes: 16 })).toThrow(/exceeds maximum allowed size/i);
    expect(() => toDataUri(bigFile, { maxBytes: 16 })).toThrow(/exceeds maximum allowed size/i);
    expect(toDataUri(bigFile, 'image/png', { maxBytes: 64 })).toMatch(/^data:image\/png;base64,/);

    // Declared content-length over limit cancels body and rejects
    let headerCanceled = false;
    const headerStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(4));
      },
      cancel() {
        headerCanceled = true;
      },
    });
    const oversizedHeaderRes = new Response(headerStream, {
      status: 200,
      headers: { 'content-length': '100', 'content-type': 'video/mp4' },
    });
    await expect(readResponseBytesLimited(oversizedHeaderRes, 32)).rejects.toMatchObject({
      code: 'MEDIA_TOO_LARGE',
      retryable: false,
    });
    expect(headerCanceled).toBe(true);

    // Streaming body exceeding limit without content-length cancels immediately
    let streamCanceled = false;
    let pullCount = 0;
    const chunkStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pullCount += 1;
        controller.enqueue(new Uint8Array(10));
        if (pullCount >= 10) controller.close();
      },
      cancel() {
        streamCanceled = true;
      },
    });
    const oversizedStreamRes = new Response(chunkStream, {
      status: 200,
      headers: { 'content-type': 'video/mp4' },
    });
    await expect(readResponseBytesLimited(oversizedStreamRes, 25)).rejects.toMatchObject({
      code: 'MEDIA_TOO_LARGE',
      retryable: false,
    });
    expect(streamCanceled).toBe(true);
    expect(pullCount).toBeLessThan(10);

    // End-to-end gen.mjs respects POPOST_MEDIA_MAX_DOWNLOAD_BYTES
    const reqFile = join(dir, 'img.json');
    const imgOut = join(dir, 'img.png');
    writeFileSync(reqFile, JSON.stringify({ prompt: 'tiny cap' }));
    const bigImgFetch: typeof fetch = async (input) => {
      if (String(input).includes('/images/generations')) {
        return jsonResponse({ data: [{ url: 'https://cdn.example/huge.png' }] });
      }
      return binaryResponse(new Uint8Array([0x89, 0x50, 0x4e, 0x47, ...new Array(60).fill(0)]), 'image/png');
    };
    const rCap = await runGenerator(
      ['image', reqFile, imgOut],
      { ...baseEnv, POPOST_MEDIA_MAX_DOWNLOAD_BYTES: '16' },
      { fetchImpl: bigImgFetch },
    );
    expect(rCap.exitCode).toBe(1);
    expect(JSON.parse(rCap.stdout).error.code).toBe('MEDIA_TOO_LARGE');
    expect(JSON.parse(rCap.stdout).error.retryable).toBe(false);
    expect(existsSync(imgOut)).toBe(false);
  });

  it('[S2-#7/#8/#11 + opts] normalizes base URLs, validates base64 data URIs, redacts URL-encoded secrets, and fixes retry helpers', () => {
    expect(normalizeBaseUrl('https://maas.example/v1/')).toBe('https://maas.example');
    expect(normalizeBaseUrl('https://maas.example/api/v1')).toBe('https://maas.example/api');
    expect(normalizeBaseUrl('https://maas.example/v1/v1')).toBe('https://maas.example/v1');
    expect(normalizeBaseUrl('https://maas.example/v10')).toBe('https://maas.example/v10');
    expect(normalizeBaseUrl('https://maas.example?token=1')).toBeNull();
    expect(normalizeBaseUrl('https://maas.example?')).toBeNull();
    expect(normalizeBaseUrl('https://maas.example#frag')).toBeNull();
    expect(normalizeBaseUrl('https://maas.example#')).toBeNull();
    expect(normalizeBaseUrl('https://user:pass@maas.example')).toBeNull();
    expect(normalizeBaseUrl('https://user@maas.example')).toBeNull();

    expect(stripDataUriBase64('DATA:image/png;BASE64, QU JD \r\n')).toBe('QUJD');
    expect(() => stripDataUriBase64('data:image/svg+xml,<svg/>')).toThrow(/;base64,/i);
    expect(() => stripDataUriBase64('data:image/png;base64')).toThrow(/missing comma/i);
    expect(() => stripDataUriBase64('not!valid@base64')).toThrow(/non-base64/i);
    expect(() => stripDataUriBase64('Q=JD')).toThrow(/padding/i);
    expect(() => stripDataUriBase64('===')).toThrow(/padding/i);
    expect(() => stripDataUriBase64('abcde')).toThrow(/length/i);

    const secret = 'sk-a/b+c=d';
    expect(redactSecret(`token=${encodeURIComponent(secret)} raw=${secret}`, secret)).toBe('token=[REDACTED] raw=[REDACTED]');

    expect(parseRetryAfterMs('-5')).toBeNull();
    expect(parseRetryAfterMs('-2025')).toBeNull();
    expect(parseRetryAfterMs('0')).toBe(0);
    expect(parseRetryAfterMs('2')).toBe(2000);

    expect(isTransientNetworkError(new TypeError('terminated'))).toBe(true);
    expect(isTransientNetworkError(Object.assign(new Error('not found'), { code: 'ENOTFOUND' }))).toBe(false);
  });

  it('[S2-#10] keeps sidecar on first fresh-POST 404 miss and recovers on retry; 410 deletes immediately', async () => {
    const dir = makeTempDir();
    const reqFile = join(dir, 'req.json');
    writeFileSync(reqFile, JSON.stringify({ prompt: 'eventual consistency', seconds: 4 }));

    // 1. With MAX_ATTEMPTS=1, fresh POST 0ms 404 keeps sidecar on disk
    const outKeep = join(dir, 'keep.mp4');
    const fetchMiss: typeof fetch = async (_input, init) => {
      if (init?.method === 'POST') return jsonResponse({ job_id: 'vid-ec-1', status: 'processing' }, 201);
      return new Response('not yet visible', { status: 404 });
    };
    const rMiss = await runGenerator(
      ['video', reqFile, outKeep],
      { ...baseEnv, MAAS_RETRY_MAX_ATTEMPTS: '1' },
      { fetchImpl: fetchMiss, sleepImpl: async () => undefined },
    );
    expect(rMiss.exitCode).toBe(1);
    expect(JSON.parse(rMiss.stdout).error.retryable).toBe(true);
    expect(existsSync(`${outKeep}.maas-job.json`)).toBe(true);

    // 2. Fresh POST 404 then 200 succeeds cleanly
    const outRecover = join(dir, 'recover.mp4');
    let recoverPolls = 0;
    const mp4Bytes = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]);
    const fetchRecover: typeof fetch = async (input, init) => {
      const url = String(input);
      if (init?.method === 'POST') return jsonResponse({ job_id: 'vid-ec-2', status: 'processing' }, 201);
      if (url.includes('/vid-ec-2')) {
        recoverPolls += 1;
        if (recoverPolls === 1) return new Response('not yet visible', { status: 404 });
        return jsonResponse({ job_id: 'vid-ec-2', status: 'succeeded', video_url: 'https://cdn.example/ok.mp4' });
      }
      return binaryResponse(mp4Bytes, 'video/mp4');
    };
    const rRec = await runGenerator(['video', reqFile, outRecover], baseEnv, {
      fetchImpl: fetchRecover,
      sleepImpl: async () => undefined,
    });
    expect(rRec.exitCode).toBe(0);
    expect(recoverPolls).toBe(2);
    expect(existsSync(`${outRecover}.maas-job.json`)).toBe(false);

    // 3. HTTP 410 deletes sidecar immediately in 1 attempt even after fresh POST
    const out410 = join(dir, 'gone410.mp4');
    let calls410 = 0;
    const fetch410: typeof fetch = async (_input, init) => {
      if (init?.method === 'POST') return jsonResponse({ job_id: 'vid-410', status: 'processing' }, 201);
      calls410 += 1;
      return new Response('gone', { status: 410 });
    };
    const r410 = await runGenerator(['video', reqFile, out410], baseEnv, {
      fetchImpl: fetch410,
      sleepImpl: async () => undefined,
    });
    expect(r410.exitCode).toBe(1);
    expect(calls410).toBe(1);
    expect(existsSync(`${out410}.maas-job.json`)).toBe(false);
  });

  it('[S2-#12] supports TTS sync audio_url, async content.audio_url / data[0].b64_json, extension response_format, and secret redaction on fs errors', async () => {
    const dir = makeTempDir();
    const textFile = join(dir, 'line.txt');
    writeFileSync(textFile, 'Envelope and format test');
    const mp3Bytes = new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00]);

    // 1. Sync JSON audio_url + .mp3 extension -> response_format: 'mp3'
    let syncFormat = '';
    const syncUrlFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url === 'https://maas.example/v1/audio/speech') {
        syncFormat = String((JSON.parse(String(init?.body)) as Record<string, unknown>).response_format ?? '');
        return jsonResponse({ audio_url: 'https://cdn.example/out.mp3' });
      }
      return binaryResponse(mp3Bytes, 'audio/mpeg');
    };
    const mp3Out = join(dir, 'speech.mp3');
    const rMp3 = await runTts([textFile, mp3Out], baseEnv, { fetchImpl: syncUrlFetch });
    expect(rMp3.exitCode).toBe(0);
    expect(syncFormat).toBe('mp3');
    expect(Buffer.from(readFileSync(mp3Out))).toEqual(Buffer.from(mp3Bytes));

    // 2. Sync JSON data[0].url + .opus/.flac/.m4a/.ogg/.aac derivation
    const formats: Array<[string, string]> = [
      ['a.m4a', 'm4a'],
      ['a.flac', 'flac'],
      ['a.ogg', 'ogg'],
      ['a.aac', 'aac'],
      ['a.opus', 'opus'],
      ['a.bin', 'wav'],
    ];
    for (const [filename, expectedFmt] of formats) {
      let seenFmt = '';
      const f: typeof fetch = async (input, init) => {
        if (String(input).includes('/audio/speech')) {
          seenFmt = String((JSON.parse(String(init?.body)) as Record<string, unknown>).response_format ?? '');
          return jsonResponse({ data: [{ url: 'https://cdn.example/a' }] });
        }
        return binaryResponse(new Uint8Array([0x52, 0x49, 0x46, 0x46]), 'audio/wav');
      };
      const res = await runTts([textFile, join(dir, filename)], baseEnv, { fetchImpl: f });
      expect(res.exitCode).toBe(0);
      expect(seenFmt).toBe(expectedFmt);
    }

    // 3. Async poll content.audio_url and data[0].b64_json
    const asyncUrlOut = join(dir, 'async-url.wav');
    const asyncUrlFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/audio/speech')) return jsonResponse({ id: 'tts-c-url', status: 'processing' });
      if (url.includes('/jobs/tts-c-url')) {
        return jsonResponse({ id: 'tts-c-url', status: 'succeeded', content: { audio_url: 'https://cdn.example/c.wav' } });
      }
      return binaryResponse(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x05]), 'audio/wav');
    };
    expect((await runTts([textFile, asyncUrlOut], baseEnv, { fetchImpl: asyncUrlFetch })).exitCode).toBe(0);

    const asyncB64Out = join(dir, 'async-b64.wav');
    const wavBytes = Buffer.from([0x52, 0x49, 0x46, 0x46, 0x07, 0x08]);
    const asyncB64Fetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/audio/speech')) return jsonResponse({ id: 'tts-d-b64', status: 'processing' });
      return jsonResponse({ id: 'tts-d-b64', status: 'succeeded', data: [{ b64_json: wavBytes.toString('base64') }] });
    };
    expect((await runTts([textFile, asyncB64Out], baseEnv, { fetchImpl: asyncB64Fetch })).exitCode).toBe(0);
    expect(Buffer.from(readFileSync(asyncB64Out))).toEqual(wavBytes);

    // 4. Secret redaction on text/refAudio fs errors
    const missingWithSecret = join(dir, `missing-${baseEnv.MAAS_API_KEY}.txt`);
    const rMissingTxt = await runTts([missingWithSecret, join(dir, 'x.wav')], baseEnv);
    expect(rMissingTxt.exitCode).toBe(1);
    expect(rMissingTxt.stderr).not.toContain(baseEnv.MAAS_API_KEY);
    expect(rMissingTxt.stderr).toContain('[REDACTED]');

    const missingRefWithSecret = join(dir, `ref-${baseEnv.MAAS_API_KEY}.wav`);
    const rMissingRef = await runTts(
      [textFile, join(dir, 'y.wav')],
      { ...baseEnv, MAAS_TTS_REF_AUDIO: missingRefWithSecret },
    );
    expect(rMissingRef.exitCode).toBe(1);
    expect(rMissingRef.stderr).not.toContain(baseEnv.MAAS_API_KEY);
    expect(rMissingRef.stderr).toContain('[REDACTED]');
  });

  it('[S2-#12] trims frame paths and normalizes gen.mjs reqHash ignoring decorative keys', async () => {
    const dir = makeTempDir();
    const frame = join(dir, 'frame.png');
    writeFileSync(frame, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const req1 = join(dir, 'req1.json');
    const req2 = join(dir, 'req2.json');
    const outFile = join(dir, 'norm.mp4');

    writeFileSync(req1, JSON.stringify({ prompt: 'pan right', firstFrame: `  ${frame}  `, priceOnly: true }));
    writeFileSync(req2, JSON.stringify({ prompt: 'pan right', firstFrame: frame, seconds: 5, audio: true, aspect: 'adaptive', note: 'ignored' }));

    let submits = 0;
    const fetchImpl: typeof fetch = async (_input, init) => {
      if (init?.method === 'POST') {
        submits += 1;
        return jsonResponse({ job_id: 'vid-norm-1', status: 'processing' }, 201);
      }
      return jsonResponse({ job_id: 'vid-norm-1', status: 'processing' });
    };

    const envNoWait = { ...baseEnv, POPOST_GEN_NO_WAIT: '1' };
    expect((await runGenerator(['video', req1, outFile], envNoWait, { fetchImpl })).exitCode).toBe(4);
    expect((await runGenerator(['video', req2, outFile], envNoWait, { fetchImpl })).exitCode).toBe(4);
    expect(submits).toBe(1);
  });

  it('[S2-#9] propagates deadline into retry loops for gen.mjs downloads and tts.mjs downloads', async () => {
    const dir = makeTempDir();
    const reqFile = join(dir, 'img.json');
    writeFileSync(reqFile, JSON.stringify({ prompt: 'deadline test' }));
    let now = 1000;
    let dlCalls = 0;
    const genFetch: typeof fetch = async (input) => {
      if (String(input).includes('/images/generations')) {
        return jsonResponse({ data: [{ url: 'https://cdn.example/dl.png' }] });
      }
      dlCalls += 1;
      now += 100;
      return new Response('busy', { status: 503 });
    };
    const rGen = await runGenerator(
      ['image', reqFile, join(dir, 'dl.png')],
      { ...baseEnv, MAAS_REQUEST_TIMEOUT_MS: '50', MAAS_RETRY_MAX_ATTEMPTS: '5', MAAS_RETRY_BASE_DELAY_MS: '10' },
      { fetchImpl: genFetch, nowImpl: () => now, sleepImpl: async () => undefined },
    );
    expect(rGen.exitCode).toBe(1);
    expect(dlCalls).toBe(1);

    const txtFile = join(dir, 't.txt');
    writeFileSync(txtFile, 'hi');
    let ttsNow = 1000;
    let ttsDlCalls = 0;
    const ttsFetch: typeof fetch = async (input) => {
      if (String(input).includes('/audio/speech')) {
        return jsonResponse({ audio_url: 'https://cdn.example/tts.wav' });
      }
      ttsDlCalls += 1;
      ttsNow += 100;
      return new Response('busy', { status: 503 });
    };
    const rTts = await runTts(
      [txtFile, join(dir, 'dl.wav')],
      { ...baseEnv, MAAS_REQUEST_TIMEOUT_MS: '50', MAAS_RETRY_MAX_ATTEMPTS: '5', MAAS_RETRY_BASE_DELAY_MS: '10' },
      { fetchImpl: ttsFetch, nowImpl: () => ttsNow, sleepImpl: async () => undefined },
    );
    expect(rTts.exitCode).toBe(1);
    expect(ttsDlCalls).toBe(1);
  });
});
