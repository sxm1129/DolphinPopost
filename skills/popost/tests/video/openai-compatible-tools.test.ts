import { constants as bufferConstants } from 'node:buffer';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { EventEmitter } from 'node:events';
import http, { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  acquireJobLock,
  decodeBase64MediaLimited,
  extractJobId,
  fetchWithSafeRedirects,
  isMainModule,
  isPrivateOrMetadataHost,
  isSameOrigin,
  isTransientHttpStatus,
  isTransientNetworkError,
  normalizeBaseUrl,
  parseRetryAfterMs,
  readResponseBytesLimited,
  readResponseTextLimited,
  redactSecret,
  resolveDownloadUrl,
  runGenerator,
  sha256File,
  stripDataUriBase64,
  toDataUri,
  validateMediaResponse,
  withTransientRetry,
  writeFileAtomic,
} from '../../tools/video/gen-openai-compatible/gen.mjs';
import { runTts, toAudioDataUri } from '../../tools/video/tts-openai-compatible/tts.mjs';
import { failedProblem, failureKind, nextAfter } from '../../src/video/generate/failure';

const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const VALID_MP4 = Buffer.from([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70,
  0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00,
]);
const VALID_WAV = Buffer.concat([
  Buffer.from('RIFF', 'ascii'),
  Buffer.from([0x24, 0x00, 0x00, 0x00]),
  Buffer.from('WAVEfmt ', 'ascii'),
  Buffer.from([0x10, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00]),
  Buffer.from([0x40, 0x1f, 0x00, 0x00, 0x80, 0x3e, 0x00, 0x00]),
  Buffer.from([0x02, 0x00, 0x10, 0x00]),
  Buffer.from('data', 'ascii'),
  Buffer.from([0x00, 0x00, 0x00, 0x00]),
]);
const makeWav = (tag: number): Buffer => Buffer.concat([VALID_WAV, Buffer.from([tag])]);
const VALID_M4A = Buffer.from([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70,
  0x4d, 0x34, 0x41, 0x20, 0x00, 0x00, 0x00, 0x00,
]);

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
    writeFileSync(refFile, VALID_PNG);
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
        return binaryResponse(VALID_PNG, 'image/png');
      }
      return new Response('not found', { status: 404 });
    };

    const res = await runGenerator(['image', reqFile, outFile], baseEnv, { fetchImpl });
    expect(res.exitCode).toBe(0);
    expect(JSON.parse(res.stdout)).toEqual({ task: 'img-1' });
    expect(Buffer.from(readFileSync(outFile))).toEqual(VALID_PNG);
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

  it('keeps sidecar on NO_WAIT=1 resume 404 inside grace window, cleans up after grace, and handles succeeded-without-video_url / non-JSON poll', async () => {
    const dir = makeTempDir();
    const reqFile = join(dir, 'req.json');
    const outFile = join(dir, 'clip.mp4');
    writeFileSync(reqFile, JSON.stringify({ prompt: 'test clip', seconds: 4 }));

    // 1. POPOST_GEN_NO_WAIT=1 returns exit 4 without polling; resumed poll 404 inside grace window KEEPS sidecar
    let now = 1_000_000;
    let r404PollCount = 0;
    const fetch404: typeof fetch = async (_input, init) => {
      if (init?.method === 'POST') return jsonResponse({ job_id: 'vid-expired', status: 'processing' }, 201);
      r404PollCount += 1;
      return new Response('job not found', { status: 404 });
    };
    const r404Submit = await runGenerator(
      ['video', reqFile, outFile],
      { ...baseEnv, POPOST_GEN_NO_WAIT: '1', MAAS_RETRY_MAX_ATTEMPTS: '1' },
      { fetchImpl: fetch404, nowImpl: () => now },
    );
    expect(r404Submit.exitCode).toBe(4);
    expect(r404PollCount).toBe(0);
    expect(existsSync(`${outFile}.maas-job.json`)).toBe(true);
    now += 1_000;
    const r404Keep = await runGenerator(
      ['video', reqFile, outFile],
      { ...baseEnv, POPOST_GEN_NO_WAIT: '1', MAAS_RETRY_MAX_ATTEMPTS: '1', MAAS_404_GRACE_MS: '30000' },
      { fetchImpl: fetch404, nowImpl: () => now },
    );
    expect(r404Keep.exitCode).toBe(1);
    expect(r404PollCount).toBe(1);
    expect(JSON.parse(r404Keep.stdout).error.code).toBe('JOB_NOT_FOUND');
    expect(JSON.parse(r404Keep.stdout).error.retryable).toBe(true);
    expect(existsSync(`${outFile}.maas-job.json`)).toBe(true);
    const savedAfterMiss = JSON.parse(readFileSync(`${outFile}.maas-job.json`, 'utf8')) as {
      hasSeenJob: boolean;
      pollMisses: number;
    };
    expect(savedAfterMiss.hasSeenJob).toBe(false);
    expect(savedAfterMiss.pollMisses).toBe(1);

    // After grace window expires, unseen jobs still require >=3 consecutive 404 misses before deleting sidecar
    now += 35_000;
    const r404Miss2 = await runGenerator(
      ['video', reqFile, outFile],
      { ...baseEnv, POPOST_GEN_NO_WAIT: '1', MAAS_RETRY_MAX_ATTEMPTS: '1', MAAS_404_GRACE_MS: '30000' },
      { fetchImpl: fetch404, nowImpl: () => now },
    );
    expect(r404Miss2.exitCode).toBe(1);
    expect(JSON.parse(r404Miss2.stdout).error.code).toBe('JOB_NOT_FOUND');
    expect(JSON.parse(r404Miss2.stdout).error.retryable).toBe(true);
    expect(existsSync(`${outFile}.maas-job.json`)).toBe(true);

    const r404Expired = await runGenerator(
      ['video', reqFile, outFile],
      { ...baseEnv, POPOST_GEN_NO_WAIT: '1', MAAS_RETRY_MAX_ATTEMPTS: '1', MAAS_404_GRACE_MS: '30000' },
      { fetchImpl: fetch404, nowImpl: () => now },
    );
    expect(r404Expired.exitCode).toBe(1);
    expect(JSON.parse(r404Expired.stdout).error.code).toBe('JOB_NOT_FOUND');
    expect(JSON.parse(r404Expired.stdout).error.retryable).toBe(false);
    expect(existsSync(`${outFile}.maas-job.json`)).toBe(false);

    // 2. Terminal succeeded without video_url fails immediately and preserves jobFile to prevent double-billing
    const fetchNoUrl: typeof fetch = async (_input, init) => {
      if (init?.method === 'POST') return jsonResponse({ job_id: 'vid-nourl', status: 'processing' }, 201);
      return jsonResponse({ job_id: 'vid-nourl', status: 'succeeded' });
    };
    const rNoUrl = await runGenerator(['video', reqFile, outFile], baseEnv, { fetchImpl: fetchNoUrl });
    expect(rNoUrl.exitCode).toBe(1);
    const noUrlErr = JSON.parse(rNoUrl.stdout).error;
    expect(noUrlErr.code).toBe('NO_RESULT');
    expect(noUrlErr.reason).toContain('job state preserved');
    expect(existsSync(`${outFile}.maas-job.json`)).toBe(true);
    rmSync(`${outFile}.maas-job.json`, { force: true });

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
        return binaryResponse(VALID_MP4, 'video/mp4');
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
    expect(Buffer.from(readFileSync(outFile))).toEqual(VALID_MP4);
  });

  it('cleans up persisted job state when upstream video generation fails and maps moderation errors to CONTENT_REJECTED', async () => {
    const dir = makeTempDir();
    const reqFile = join(dir, 'req.json');
    const outFile = join(dir, 'clip.mp4');
    writeFileSync(reqFile, JSON.stringify({ prompt: 'test clip', seconds: 4 }));

    const fetchRejected: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url === 'https://maas.example/v1/videos/generations' && init?.method === 'POST') {
        return jsonResponse({ id: 'vid-fail-1', status: 'processing' }, 201);
      }
      return jsonResponse({ id: 'vid-fail-1', status: 'failed', error: { message: 'content rejected' } });
    };

    const res = await runGenerator(['video', reqFile, outFile], baseEnv, {
      fetchImpl: fetchRejected,
      sleepImpl: async () => undefined,
    });
    expect(res.exitCode).toBe(1);
    expect(JSON.parse(res.stdout).error.code).toBe('CONTENT_REJECTED');
    expect(existsSync(`${outFile}.maas-job.json`)).toBe(false);

    const fetchCrash: typeof fetch = async (_input, init) => {
      if (init?.method === 'POST') return jsonResponse({ id: 'vid-fail-2', status: 'processing' }, 201);
      return jsonResponse({ id: 'vid-fail-2', status: 'failed', error: { message: 'internal render crash' } });
    };
    const resCrash = await runGenerator(['video', reqFile, outFile], baseEnv, {
      fetchImpl: fetchCrash,
      sleepImpl: async () => undefined,
    });
    expect(resCrash.exitCode).toBe(1);
    expect(JSON.parse(resCrash.stdout).error.code).toBe('VIDEO_FAILED');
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
      return binaryResponse(VALID_WAV, 'audio/wav');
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
    expect(Buffer.from(readFileSync(outWav))).toEqual(VALID_WAV);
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
      return binaryResponse(VALID_WAV, 'audio/wav');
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
    writeFileSync(refAudio, VALID_WAV);

    let submitBody: Record<string, unknown> | null = null;
    let pollCalls = 0;

    const clonedWav = makeWav(0x01);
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
        return binaryResponse(clonedWav, 'audio/wav');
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
    expect(Buffer.from(readFileSync(outWav))).toEqual(clonedWav);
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
          return binaryResponse(VALID_WAV, 'audio/wav');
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
        return binaryResponse(makeWav(0x09), 'audio/wav');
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

    // Fresh submit 404 keeps sidecar within grace window, deletes once grace expires
    const out404 = join(dir, 'fail404.wav');
    let now404 = 500_000;
    let poll404Count = 0;
    const fetch404: typeof fetch = async (input) => {
      const url = String(input);
      if (url === 'https://maas.example/v1/audio/speech') {
        return jsonResponse({ id: 'tts-404', status: 'processing' });
      }
      poll404Count += 1;
      return new Response('gone', { status: 404 });
    };
    const r404Grace = await runTts(
      [textFile, out404],
      { ...baseEnv, MAAS_RETRY_MAX_ATTEMPTS: '2', MAAS_RETRY_BASE_DELAY_MS: '1', MAAS_404_GRACE_MS: '30000' },
      { fetchImpl: fetch404, nowImpl: () => now404, sleepImpl: async () => undefined },
    );
    expect(r404Grace.exitCode).toBe(1);
    expect(poll404Count).toBeGreaterThan(2);
    expect(existsSync(`${out404}.maas-job.json`)).toBe(true);
    const pollsBeforeExpire = poll404Count;

    now404 += 31_000;
    const r404AfterGrace = await runTts(
      [textFile, out404],
      { ...baseEnv, MAAS_RETRY_MAX_ATTEMPTS: '1', MAAS_RETRY_BASE_DELAY_MS: '1', MAAS_404_GRACE_MS: '30000' },
      { fetchImpl: fetch404, nowImpl: () => now404, sleepImpl: async () => undefined },
    );
    expect(r404AfterGrace.exitCode).toBe(1);
    expect(poll404Count).toBe(pollsBeforeExpire + 1);
    expect(existsSync(`${out404}.maas-job.json`)).toBe(false);
  });

  it('resumes persisted async TTS job on retry without double-POSTing and invalidates when ref audio bytes change', async () => {
    const dir = makeTempDir();
    const textFile = join(dir, 'line.txt');
    const refAudio = join(dir, 'speaker.m4a');
    const outWav = join(dir, 'resumed.wav');
    writeFileSync(textFile, 'Resume this voice clone job');
    writeFileSync(refAudio, VALID_M4A);

    let postCount = 0;
    let pollCount = 0;
    let failPollWith503 = true;
    const wav1 = makeWav(0x22);
    const wav2 = makeWav(0x33);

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
        return binaryResponse(wav1, 'audio/wav');
      }
      if (url === 'https://maas.example/v1/audio/jobs/tts-resume-2') {
        return jsonResponse({ id: 'tts-resume-2', status: 'succeeded' });
      }
      if (url === 'https://maas.example/v1/audio/jobs/tts-resume-2/result') {
        return binaryResponse(wav2, 'audio/wav');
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

    // First attempt submits job and fails after exhausting outage/poll retries, keeping sidecar
    const first = await runTts([textFile, outWav], env, { fetchImpl, sleepImpl: async () => undefined });
    expect(first.exitCode).toBe(1);
    expect(postCount).toBe(1);
    expect(pollCount).toBeGreaterThan(2);
    const pollsAfterFirst = pollCount;
    expect(existsSync(`${outWav}.maas-job.json`)).toBe(true);
    const savedSidecarRaw = readFileSync(`${outWav}.maas-job.json`, 'utf8');
    expect(existsSync(outWav)).toBe(false);

    // Retry with identical inputs resumes tts-resume-1 without calling POST /v1/audio/speech again
    failPollWith503 = false;
    const second = await runTts([textFile, outWav], env, { fetchImpl, sleepImpl: async () => undefined });
    expect(second.exitCode).toBe(0);
    expect(postCount).toBe(1);
    expect(pollCount).toBe(pollsAfterFirst + 1);
    expect(existsSync(`${outWav}.maas-job.json`)).toBe(false);
    expect(Buffer.from(readFileSync(outWav))).toEqual(wav1);

    // Restore exact sidecar from Run 1, then replace refAudio bytes at the SAME path -> fails closed until removed
    writeFileSync(`${outWav}.maas-job.json`, savedSidecarRaw);
    writeFileSync(refAudio, Buffer.concat([VALID_M4A, Buffer.from([0x99, 0x88])]));
    const blocked = await runTts([textFile, outWav], env, { fetchImpl, sleepImpl: async () => undefined });
    expect(blocked.exitCode).toBe(1);
    expect(blocked.stderr).toContain('OUTCOME_UNKNOWN');
    expect(postCount).toBe(1);
    rmSync(`${outWav}.maas-job.json`, { force: true });
    const third = await runTts([textFile, outWav], env, { fetchImpl, sleepImpl: async () => undefined });
    expect(third.exitCode).toBe(0);
    expect(postCount).toBe(2);
    expect(Buffer.from(readFileSync(outWav))).toEqual(wav2);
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
    const rawWav = makeWav(0x10);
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
        return binaryResponse(VALID_PNG, 'image/png');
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
        return binaryResponse(VALID_MP4, 'video/mp4');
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
        return binaryResponse(VALID_MP4, 'video/mp4');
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

    // Fresh submit 404 keeps sidecar within grace window, deletes once grace expires
    const out404 = join(dir, 'clip404.mp4');
    let now404 = 2_000_000;
    let poll404Calls = 0;
    const fetch404: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url === 'https://maas.example/v1/videos/generations' && init?.method === 'POST') {
        return jsonResponse({ job_id: 'vid-404', status: 'processing' }, 201);
      }
      poll404Calls += 1;
      return new Response('missing job', { status: 404 });
    };
    const r404Submit = await runGenerator(
      ['video', reqFile, out404],
      { ...baseEnv, POPOST_GEN_NO_WAIT: '1', MAAS_RETRY_MAX_ATTEMPTS: '1', MAAS_404_GRACE_MS: '30000' },
      { fetchImpl: fetch404, nowImpl: () => now404, sleepImpl: async () => undefined },
    );
    expect(r404Submit.exitCode).toBe(4);
    expect(poll404Calls).toBe(0);
    const r404 = await runGenerator(
      ['video', reqFile, out404],
      { ...baseEnv, POPOST_GEN_NO_WAIT: '1', MAAS_RETRY_MAX_ATTEMPTS: '1', MAAS_404_GRACE_MS: '30000' },
      { fetchImpl: fetch404, nowImpl: () => now404, sleepImpl: async () => undefined },
    );
    expect(r404.exitCode).toBe(1);
    expect(poll404Calls).toBe(1);
    expect(JSON.parse(r404.stdout).error.code).toBe('JOB_NOT_FOUND');
    expect(JSON.parse(r404.stdout).error.retryable).toBe(true);
    expect(existsSync(`${out404}.maas-job.json`)).toBe(true);

    now404 += 31_000;
    const r404Miss2 = await runGenerator(
      ['video', reqFile, out404],
      { ...baseEnv, POPOST_GEN_NO_WAIT: '1', MAAS_RETRY_MAX_ATTEMPTS: '1', MAAS_404_GRACE_MS: '30000' },
      { fetchImpl: fetch404, nowImpl: () => now404, sleepImpl: async () => undefined },
    );
    expect(r404Miss2.exitCode).toBe(1);
    expect(poll404Calls).toBe(2);
    expect(JSON.parse(r404Miss2.stdout).error.retryable).toBe(true);
    expect(existsSync(`${out404}.maas-job.json`)).toBe(true);

    const r404Expired = await runGenerator(
      ['video', reqFile, out404],
      { ...baseEnv, POPOST_GEN_NO_WAIT: '1', MAAS_RETRY_MAX_ATTEMPTS: '1', MAAS_404_GRACE_MS: '30000' },
      { fetchImpl: fetch404, nowImpl: () => now404, sleepImpl: async () => undefined },
    );
    expect(r404Expired.exitCode).toBe(1);
    expect(poll404Calls).toBe(3);
    expect(JSON.parse(r404Expired.stdout).error.retryable).toBe(false);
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

    // 3. Overwrite host-anchor.png at the EXACT SAME path -> fails closed until old receipt removed, then reqHash differs!
    writeFileSync(anchorPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xaa, 0xbb]));
    const blocked = await runGenerator(['video', reqFile, outFile], envNoWait, { fetchImpl });
    expect(blocked.exitCode).toBe(1);
    expect(JSON.parse(blocked.stdout).error).toMatchObject({ code: 'OUTCOME_UNKNOWN', retryable: false });
    expect(submitCount).toBe(1);
    rmSync(`${outFile}.maas-job.json`, { force: true });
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
    expect(JSON.parse(rHtml.stdout).error).toMatchObject({ code: 'OUTCOME_UNKNOWN', retryable: false });
    expect(rHtml.stderr).toContain('INVALID_MEDIA_RESPONSE');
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
    expect(JSON.parse(rJson.stdout).error).toMatchObject({ code: 'OUTCOME_UNKNOWN', retryable: false });
    expect(rJson.stderr).toContain('INVALID_MEDIA_RESPONSE');
    expect(rJson.stderr).toContain('token expired');
    expect(existsSync(jsonVidOut)).toBe(false);
    expect(existsSync(`${jsonVidOut}.maas-job.json`)).toBe(true);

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

    // Non-JSON binary payload starting with `{` must not be misclassified by JSON sniffer
    const binaryBraceAudio = Buffer.concat([Buffer.from('{"a":'), Buffer.from([0xff, 0xfb, 0x90, 0x64])]);
    expect(() =>
      validateMediaResponse(
        new Response(binaryBraceAudio, { headers: { 'content-type': 'audio/mpeg' } }),
        binaryBraceAudio,
        'media',
      ),
    ).not.toThrow();
    // Known audio kind strictly enforces magic bytes even when payload contains non-ASCII bytes
    expect(() =>
      validateMediaResponse(
        new Response(binaryBraceAudio, { headers: { 'content-type': 'audio/mpeg' } }),
        binaryBraceAudio,
        'audio',
      ),
    ).toThrow(/invalid magic bytes/i);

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
    expect(JSON.parse(rCap.stdout).error).toMatchObject({ code: 'OUTCOME_UNKNOWN', retryable: false });
    expect(rCap.stderr).toContain('MEDIA_TOO_LARGE');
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
        return binaryResponse(VALID_WAV, 'audio/wav');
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
      return binaryResponse(makeWav(0x05), 'audio/wav');
    };
    expect((await runTts([textFile, asyncUrlOut], baseEnv, { fetchImpl: asyncUrlFetch })).exitCode).toBe(0);

    const asyncB64Out = join(dir, 'async-b64.wav');
    const wavBytes = makeWav(0x07);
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

  it('[R1/R2] enforces hasSeenJob 3-miss 404 delete, lock rejection/recovery, Idempotency-Key, and jobId recovery on sidecar write failure', async () => {
    const dir = makeTempDir();
    const reqFile = join(dir, 'req.json');
    const outSeen = join(dir, 'seen.mp4');
    writeFileSync(reqFile, JSON.stringify({ prompt: 'replica flap', seconds: 4 }));

    // 1. After seeing HTTP 200 (hasSeenJob=true), sidecar survives 3+ 404 misses inside MAAS_404_GRACE_MS and deletes only once both >=3 misses AND grace elapsed (P1-20)
    let seenNow = 1_000_000;
    let seenMode: 'processing' | '404' = 'processing';
    let seenPolls = 0;
    const seenFetch: typeof fetch = async (_input, init) => {
      if (init?.method === 'POST') return jsonResponse({ job_id: 'vid-seen-1', status: 'processing' }, 201);
      seenPolls += 1;
      if (seenMode === 'processing') return jsonResponse({ job_id: 'vid-seen-1', status: 'processing' });
      return new Response('replica lag', { status: 404 });
    };
    const envNoWait1 = { ...baseEnv, POPOST_GEN_NO_WAIT: '1', MAAS_RETRY_MAX_ATTEMPTS: '1', MAAS_404_GRACE_MS: '30000' };
    expect((await runGenerator(['video', reqFile, outSeen], envNoWait1, { fetchImpl: seenFetch, nowImpl: () => seenNow })).exitCode).toBe(4);
    expect((await runGenerator(['video', reqFile, outSeen], envNoWait1, { fetchImpl: seenFetch, nowImpl: () => seenNow })).exitCode).toBe(4);
    expect(JSON.parse(readFileSync(`${outSeen}.maas-job.json`, 'utf8')).hasSeenJob).toBe(true);

    seenMode = '404';
    const m1 = await runGenerator(['video', reqFile, outSeen], envNoWait1, { fetchImpl: seenFetch, nowImpl: () => seenNow });
    expect(JSON.parse(m1.stdout).error.retryable).toBe(true);
    expect(existsSync(`${outSeen}.maas-job.json`)).toBe(true);
    seenNow += 500;
    const m2 = await runGenerator(['video', reqFile, outSeen], envNoWait1, { fetchImpl: seenFetch, nowImpl: () => seenNow });
    expect(JSON.parse(m2.stdout).error.retryable).toBe(true);
    expect(existsSync(`${outSeen}.maas-job.json`)).toBe(true);
    seenNow += 500;
    const m3InGrace = await runGenerator(['video', reqFile, outSeen], envNoWait1, { fetchImpl: seenFetch, nowImpl: () => seenNow });
    expect(JSON.parse(m3InGrace.stdout).error.retryable).toBe(true);
    expect(existsSync(`${outSeen}.maas-job.json`)).toBe(true);
    seenNow += 30_000;
    const m4PastGrace = await runGenerator(['video', reqFile, outSeen], envNoWait1, { fetchImpl: seenFetch, nowImpl: () => seenNow });
    expect(JSON.parse(m4PastGrace.stdout).error.retryable).toBe(false);
    expect(existsSync(`${outSeen}.maas-job.json`)).toBe(false);
    expect(seenPolls).toBe(5);

    // 1b. Oversized 503/410 error bodies do NOT throw non-retryable MEDIA_TOO_LARGE (P1-18)
    const outBigErr = join(dir, 'bigerr.mp4');
    let bigErrMode: '503' | '410' = '503';
    const bigErrFetch: typeof fetch = async (_input, init) => {
      if (init?.method === 'POST') return jsonResponse({ job_id: 'vid-bigerr-1', status: 'processing' }, 201);
      if (bigErrMode === '503') return new Response('X'.repeat(512), { status: 503 });
      return new Response('G'.repeat(512), { status: 410 });
    };
    const envSmallJson = { ...baseEnv, POPOST_GEN_NO_WAIT: '1', MAAS_RETRY_MAX_ATTEMPTS: '1', MAAS_MAX_JSON_BYTES: '128' };
    await runGenerator(['video', reqFile, outBigErr], envSmallJson, { fetchImpl: bigErrFetch });
    const big503 = await runGenerator(['video', reqFile, outBigErr], envSmallJson, { fetchImpl: bigErrFetch });
    expect(JSON.parse(big503.stdout).error.code).toBe('HTTP_503');
    expect(JSON.parse(big503.stdout).error.retryable).toBe(true);
    expect(existsSync(`${outBigErr}.maas-job.json`)).toBe(true);
    bigErrMode = '410';
    const big410 = await runGenerator(['video', reqFile, outBigErr], envSmallJson, { fetchImpl: bigErrFetch });
    expect(JSON.parse(big410.stdout).error.code).toBe('JOB_NOT_FOUND');
    expect(existsSync(`${outBigErr}.maas-job.json`)).toBe(false);

    // 1c. Active .reclaim lock is NOT deleted by a contending acquireJobLock (P1-17)
    const contendLock = join(dir, 'reclaim-contend.lock');
    const contendReclaim = `${contendLock}.reclaim`;
    writeFileSync(contendLock, JSON.stringify({ pid: process.pid, token: 'old-tok', createdAt: 1_000 }));
    writeFileSync(contendReclaim, JSON.stringify({ pid: process.pid, createdAt: Date.now() }));
    expect(() => acquireJobLock(contendLock, { staleAgeMs: 60_000 })).toThrow(/locked by another process/i);
    expect(existsSync(contendReclaim)).toBe(true);
    expect(existsSync(contendLock)).toBe(true);
    rmSync(contendReclaim, { force: true });
    rmSync(contendLock, { force: true });

    // 2. Concurrent lock rejects active PID, recovers stale lock and dead PID on POSIX
    const lockPath = join(dir, 'test.maas-job.json.lock');
    const release = acquireJobLock(lockPath);
    expect(() => acquireJobLock(lockPath)).toThrow(/locked by another process/i);
    release();
    expect(existsSync(lockPath)).toBe(false);

    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: 'old', createdAt: 1_000 }));
    const past = new Date(1_000);
    utimesSync(lockPath, past, past);
    const releaseStale = acquireJobLock(lockPath, { staleAgeMs: 60_000 });
    releaseStale();

    if (process.platform !== 'win32') {
      writeFileSync(lockPath, JSON.stringify({ pid: 999_999, token: 'dead', createdAt: Date.now() }));
      const releaseDead = acquireJobLock(lockPath);
      releaseDead();
    }

    // 3. Opt-in MAAS_SEND_IDEMPOTENCY_KEY=1 sends Idempotency-Key matching sidecar reqHash
    const outIdem = join(dir, 'idem.mp4');
    let capturedIdemKey: string | null = null;
    const idemFetch: typeof fetch = async (_input, init) => {
      capturedIdemKey = new Headers(init?.headers).get('idempotency-key');
      return jsonResponse({ job_id: 'vid-idem-1', status: 'processing' }, 201);
    };
    const rIdem = await runGenerator(
      ['video', reqFile, outIdem],
      { ...baseEnv, POPOST_GEN_NO_WAIT: '1', MAAS_SEND_IDEMPOTENCY_KEY: '1' },
      { fetchImpl: idemFetch },
    );
    expect(rIdem.exitCode).toBe(4);
    const idemSidecar = JSON.parse(readFileSync(`${outIdem}.maas-job.json`, 'utf8')) as { reqHash: string };
    expect(capturedIdemKey).toBe(idemSidecar.reqHash);

    // 4. Directory sidecar fails closed BEFORE sending any paid POST (prevents EISDIR bypass)
    const outDirCollision = join(dir, 'persist-fail.mp4');
    mkdirSync(`${outDirCollision}.maas-job.json`, { recursive: true });
    let persistPostHits = 0;
    const persistFetch: typeof fetch = async () => {
      persistPostHits += 1;
      return jsonResponse({ job_id: 'vid-recover-98765', status: 'processing' }, 201);
    };
    const rPersist = await runGenerator(
      ['video', reqFile, outDirCollision],
      { ...baseEnv, POPOST_GEN_NO_WAIT: '1' },
      { fetchImpl: persistFetch },
    );
    expect(rPersist.exitCode).toBe(1);
    expect(JSON.parse(rPersist.stdout).error.code).toBe('OUTCOME_UNKNOWN');
    expect(persistPostHits).toBe(0);
  });

  it('[R1/R2] bounds readResponseTextLimited, b64_json decoding, and combined multi-ref upload payloads', async () => {
    const dir = makeTempDir();
    const bigTextRes = new Response('a'.repeat(128), { status: 200 });
    await expect(readResponseTextLimited(bigTextRes, 32)).rejects.toMatchObject({
      code: 'MEDIA_TOO_LARGE',
      retryable: false,
    });

    // Unpadded base64 length > ceil(maxBytes * 4 / 3) rejected before Buffer.from
    expect(() => decodeBase64MediaLimited('A'.repeat(24), 16)).toThrow(/exceeds maximum allowed size/i);
    const exact16 = Buffer.alloc(16, 0x42);
    expect(decodeBase64MediaLimited(exact16.toString('base64'), 16)).toEqual(exact16);

    // Combined multi-ref upload cap triggers before JSON.stringify
    const refA = join(dir, 'a.png');
    const refB = join(dir, 'b.png');
    writeFileSync(refA, Buffer.concat([VALID_PNG, Buffer.alloc(32)]));
    writeFileSync(refB, Buffer.concat([VALID_PNG, Buffer.alloc(32)]));
    const reqFile = join(dir, 'multi.json');
    writeFileSync(reqFile, JSON.stringify({ prompt: 'two refs', images: [refA, refB] }));
    let posted = false;
    const rMulti = await runGenerator(
      ['video', reqFile, join(dir, 'out.mp4')],
      {
        ...baseEnv,
        POPOST_MEDIA_MAX_UPLOAD_BYTES: '100',
        POPOST_MEDIA_MAX_TOTAL_UPLOAD_BYTES: '120',
      },
      {
        fetchImpl: async () => {
          posted = true;
          return jsonResponse({ job_id: 'nope', status: 'processing' });
        },
      },
    );
    expect(rMulti.exitCode).toBe(1);
    expect(JSON.parse(rMulti.stdout).error.code).toBe('MEDIA_TOO_LARGE');
    expect(posted).toBe(false);
  });

  it('[R1/R2] rejects Gateway Timeout, Gone, UTF-8 errors, gzip, >64KB JSON errors, SVG, short headers, and wrong ftyp', () => {
    const cases: Array<[string, Buffer, string, RegExp]> = [
      ['Gateway Timeout', Buffer.from('Gateway Timeout'), 'video', /invalid magic bytes/i],
      ['Gone', Buffer.from('Gone'), 'video', /invalid magic bytes/i],
      ['UTF-8 error', Buffer.from('Error: 失败了'), 'video', /invalid magic bytes/i],
      ['gzip payload', Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00]), 'image', /gzip/i],
      [
        '>64KB UTF-8 JSON error',
        Buffer.concat([Buffer.from('{"error":"'), Buffer.from('中'.repeat(25_000)), Buffer.from('"}')]),
        'video',
        /sniffed JSON/i,
      ],
      ['JSON error array', Buffer.from('[{"error":"bad request"}]'), 'audio', /sniffed JSON/i],
      ['SVG error', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'), 'image', /sniffed SVG/i],
      ['4-byte PNG', Buffer.from([0x89, 0x50, 0x4e, 0x47]), 'image', /invalid magic bytes/i],
      ['4-byte RIFF', Buffer.from('RIFF', 'ascii'), 'audio', /invalid magic bytes/i],
      ['MP4 ftyp as image', VALID_MP4, 'image', /invalid magic bytes/i],
    ];
    for (const [label, payload, kind, re] of cases) {
      expect(
        () => validateMediaResponse(new Response(new Uint8Array(payload), { headers: { 'content-type': 'application/octet-stream' } }), payload, kind),
        label,
      ).toThrow(re);
    }
    expect(() => validateMediaResponse(null, VALID_PNG, 'image')).not.toThrow();
    expect(() => validateMediaResponse(null, VALID_MP4, 'video')).not.toThrow();
    expect(() => validateMediaResponse(null, VALID_WAV, 'audio')).not.toThrow();
  });

  it('[R1/R2] redacts secrets before slicing multibyte UTF-8, lowercase percent-encoding, and JSON escapes', () => {
    const secret = 'sk-a/b+c=d"e\\f';
    const lowerPct = encodeURIComponent(secret).toLowerCase();
    const jsonEscaped = JSON.stringify(secret).slice(1, -1);
    expect(redactSecret(`q=${lowerPct} j=${jsonEscaped}`, secret)).toBe('q=[REDACTED] j=[REDACTED]');

    const multibyteBuf = Buffer.concat([Buffer.from('中'.repeat(96), 'utf8'), Buffer.from(baseEnv.MAAS_API_KEY)]);
    let caught = '';
    try {
      validateMediaResponse(
        new Response(multibyteBuf, { headers: { 'content-type': 'text/plain' } }),
        multibyteBuf,
        'video',
        baseEnv.MAAS_API_KEY,
      );
    } catch (err) {
      caught = err instanceof Error ? err.message : String(err);
    }
    expect(caught).toContain('[REDACTED]');
    expect(caught).not.toContain('sk-audit-secret');
  });

  it('[R1/R2] handles TTS poll missing status, strict jobId validation, alternate fields, expanded fail states, and first_frame_image conflict', async () => {
    const dir = makeTempDir();
    const txtFile = join(dir, 't.txt');
    writeFileSync(txtFile, 'Contract check');

    // 1. TTS poll omitting status with audio_url completes on poll #1
    let ttsPolls = 0;
    const rNoStatus = await runTts([txtFile, join(dir, 'no-status.wav')], baseEnv, {
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes('/audio/speech')) return jsonResponse({ task_id: 'tts-ns-1', status: 'processing' });
        if (url.includes('/jobs/tts-ns-1')) {
          ttsPolls += 1;
          return jsonResponse({ data: [{ url: 'https://cdn.example/ns.wav' }] });
        }
        return binaryResponse(VALID_WAV, 'audio/wav');
      },
    });
    expect(rNoStatus.exitCode).toBe(0);
    expect(ttsPolls).toBe(1);

    // 2. Non-string/object jobId rejected; safe integer accepted; task_id/data.id accepted
    expect(extractJobId({ id: {} })).toBe('');
    expect(extractJobId({ id: true })).toBe('');
    expect(extractJobId({ id: -5 })).toBe('');
    expect(extractJobId({ task_id: 't-1' })).toBe('t-1');
    expect(extractJobId({ data: { id: 12345 } })).toBe('12345');

    const reqFile = join(dir, 'vid.json');
    writeFileSync(reqFile, JSON.stringify({ prompt: 'alt fields', seconds: 4 }));
    const rObjId = await runGenerator(['video', reqFile, join(dir, 'obj.mp4')], baseEnv, {
      fetchImpl: async () => jsonResponse({ id: { nested: true } }, 201),
    });
    expect(rObjId.exitCode).toBe(1);
    expect(JSON.parse(rObjId.stdout).error.code).toBe('NO_JOB_ID');

    // 3. Alternate poll field output.video_url + explicit credits preserved
    const rAlt = await runGenerator(['video', reqFile, join(dir, 'alt.mp4')], baseEnv, {
      fetchImpl: async (input, init) => {
        if (init?.method === 'POST') return jsonResponse({ data: { id: 'vid-alt-7' }, status: 'queued' }, 201);
        if (String(input).includes('/vid-alt-7')) {
          return jsonResponse({ task_id: 'vid-alt-7', status: 'completed', credits: 12, output: { video_url: 'https://cdn.example/alt.mp4' } });
        }
        return binaryResponse(VALID_MP4, 'video/mp4');
      },
    });
    expect(rAlt.exitCode).toBe(0);
    expect(JSON.parse(rAlt.stdout)).toEqual({ credits: 12, task: 'vid-alt-7' });

    // 4. Expanded terminal failure states stop polling immediately
    for (const st of ['expired', 'timeout', 'timed_out', 'rejected', 'aborted', 'content_filtered', 'blocked']) {
      const rFail = await runGenerator(['video', reqFile, join(dir, `${st}.mp4`)], baseEnv, {
        fetchImpl: async (_input, init) => {
          if (init?.method === 'POST') return jsonResponse({ task_id: `vid-${st}`, status: 'queued' }, 201);
          return jsonResponse({ task_id: `vid-${st}`, status: st });
        },
        sleepImpl: async () => undefined,
      });
      expect(rFail.exitCode).toBe(1);
      const expectedCode = st === 'content_filtered' || st === 'blocked' ? 'CONTENT_REJECTED' : 'VIDEO_FAILED';
      expect(JSON.parse(rFail.stdout).error.code).toBe(expectedCode);
    }

    // 5. first_frame_image + audios rejected; blank ref strings trimmed
    const refPng = join(dir, 'ref.png');
    const refWav = join(dir, 'ref.wav');
    writeFileSync(refPng, VALID_PNG);
    writeFileSync(refWav, VALID_WAV);
    const conflictReq = join(dir, 'conflict.json');
    writeFileSync(conflictReq, JSON.stringify({ prompt: 'talk', images: [refPng], audios: [refWav] }));
    const rConflict = await runGenerator(
      ['video', conflictReq, join(dir, 'conflict.mp4')],
      { ...baseEnv, MAAS_VIDEO_REF_IMAGES_FIELD: 'first_frame_image' },
    );
    expect(rConflict.exitCode).toBe(1);
    expect(JSON.parse(rConflict.stdout).error.code).toBe('VIDEO_REQUEST_REJECTED');

    const blankReq = join(dir, 'blank.json');
    writeFileSync(blankReq, JSON.stringify({ prompt: 'clean refs', images: ['   ', refPng], audios: ['  '] }));
    const rBlank = await runGenerator(
      ['video', blankReq, join(dir, 'blank.mp4')],
      { ...baseEnv, MAAS_VIDEO_REF_IMAGES_FIELD: 'first_frame_image', POPOST_GEN_NO_WAIT: '1' },
      { fetchImpl: async () => jsonResponse({ task_id: 'vid-blank', status: 'queued' }, 201) },
    );
    expect(rBlank.exitCode).toBe(4);
  });

  it('[R1/R2] survives >4 transient poll errors in gen.mjs, honors Retry-After with baseDelayMs=0, strips /V1, and resolves relative URLs', async () => {
    expect(normalizeBaseUrl('https://maas.example/V1/')).toBe('https://maas.example');
    expect(resolveDownloadUrl('/v1/files/a.mp4', 'https://maas.example')).toBe('https://maas.example/v1/files/a.mp4');
    expect(resolveDownloadUrl('//cdn.example/a.mp4', 'https://maas.example')).toBe('https://cdn.example/a.mp4');
    expect(() => resolveDownloadUrl('data:image/png;base64,AAAA', 'https://maas.example')).toThrow(/scheme/i);

    const retryDelays: number[] = [];
    let raAttempts = 0;
    await withTransientRetry(
      async () => {
        raAttempts += 1;
        if (raAttempts === 1) throw Object.assign(new Error('429'), { status: 429, retryAfterMs: 250 });
        return 'ok';
      },
      { baseDelayMs: 0, maxAttempts: 2, sleepImpl: async (ms) => { retryDelays.push(ms); } },
    );
    expect(retryDelays).toEqual([250]);

    const dir = makeTempDir();
    const reqFile = join(dir, 'outage.json');
    writeFileSync(reqFile, JSON.stringify({ prompt: 'survive 503 burst', seconds: 4 }));
    let polls = 0;
    let dlAuth: string | null = null;
    const rOutage = await runGenerator(
      ['video', reqFile, join(dir, 'outage.mp4')],
      { ...baseEnv, MAAS_RETRY_MAX_ATTEMPTS: '4', MAAS_POLL_TIMEOUT_MS: '60000' },
      {
        sleepImpl: async () => undefined,
        fetchImpl: async (input, init) => {
          const url = String(input);
          if (init?.method === 'POST') return jsonResponse({ job_id: 'vid-outage', status: 'processing' }, 201);
          if (url.includes('/generations/vid-outage')) {
            polls += 1;
            if (polls <= 5) return new Response('bad gateway', { status: 503 });
            return jsonResponse({ job_id: 'vid-outage', status: 'succeeded', video_url: '/v1/files/outage.mp4' });
          }
          if (url === 'https://maas.example/v1/files/outage.mp4') {
            dlAuth = new Headers(init?.headers).get('authorization');
            return binaryResponse(VALID_MP4, 'video/mp4');
          }
          return new Response('not found', { status: 404 });
        },
      },
    );
    expect(rOutage.exitCode).toBe(0);
    expect(polls).toBe(6);
    expect(dlAuth).toBe(`Bearer ${baseEnv.MAAS_API_KEY}`);
  });

  it('[R1/R2] enforces real HTTP server 302 redirect Authorization handling, cross-origin private-IP SSRF blocking, and POST redirect guards', async () => {
    for (const host of ['127.0.0.1', '10.0.0.1', '172.16.0.5', '192.168.1.1', '169.254.169.254', '100.100.100.200', '::1', '::ffff:127.0.0.1', 'fc00::1', 'fe80::1', 'localhost']) {
      expect(isPrivateOrMetadataHost(host), host).toBe(true);
    }
    for (const host of ['93.184.216.34', '172.32.0.1', 'cdn.example']) {
      expect(isPrivateOrMetadataHost(host), host).toBe(false);
    }

    let secondaryHits = 0;
    const secondary = createServer((_req, res) => {
      secondaryHits += 1;
      res.writeHead(200, { 'content-type': 'audio/wav' });
      res.end(VALID_WAV);
    });
    await new Promise<void>((r) => secondary.listen(0, '127.0.0.1', r));
    const secondaryPort = (secondary.address() as AddressInfo).port;

    let sameOriginRedirectAuth: string | undefined;
    const primary = createServer((req, res) => {
      const url = req.url || '/';
      if (url === '/v1/audio/speech' && req.method === 'POST') {
        req.resume();
        req.on('end', () => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ audio_url: '/redirect-same' }));
        });
        return;
      }
      if (url === '/redirect-same') {
        res.writeHead(302, { Location: '/final-audio.wav' });
        res.end();
        return;
      }
      if (url === '/final-audio.wav') {
        sameOriginRedirectAuth = req.headers.authorization;
        res.writeHead(200, { 'content-type': 'audio/wav' });
        res.end(VALID_WAV);
        return;
      }
      if (url === '/redirect-cross-private') {
        res.writeHead(302, { Location: `http://127.0.0.1:${secondaryPort}/secret.wav` });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => primary.listen(0, '127.0.0.1', r));
    const primaryPort = (primary.address() as AddressInfo).port;
    const primaryBase = `http://127.0.0.1:${primaryPort}`;

    try {
      const dir = makeTempDir();
      const txtFile = join(dir, 'line.txt');
      writeFileSync(txtFile, 'Real HTTP redirect check');

      // 1. Same-origin 302 follows redirect and preserves Authorization on loopback MAAS_BASE_URL
      const ok = await runTts([txtFile, join(dir, 'same.wav')], {
        ...baseEnv,
        MAAS_BASE_URL: primaryBase,
      });
      expect(ok.exitCode).toBe(0);
      expect(sameOriginRedirectAuth).toBe(`Bearer ${baseEnv.MAAS_API_KEY}`);

      // 2. Cross-origin 302 to another loopback port is blocked before hitting secondary server
      await expect(
        fetchWithSafeRedirects(globalThis.fetch, `${primaryBase}/redirect-cross-private`, { method: 'GET' }, {
          baseUrl: primaryBase,
          apiKey: baseEnv.MAAS_API_KEY,
          isDownload: true,
        }),
      ).rejects.toMatchObject({ code: 'UNSAFE_MEDIA_URL', retryable: false });
      expect(secondaryHits).toBe(0);

      // 3. Cross-origin 302 to public domain strips Authorization header
      let publicTargetAuth: string | null = 'UNSET';
      const mockRedirectFetch: typeof fetch = async (input, init) => {
        if (String(input) === 'https://maas.example/v1/file') {
          return new Response('', { status: 302, headers: { Location: 'https://cdn.example/public.wav' } });
        }
        publicTargetAuth = new Headers(init?.headers).get('authorization');
        return binaryResponse(VALID_WAV, 'audio/wav');
      };
      const pubRes = await fetchWithSafeRedirects(mockRedirectFetch, 'https://maas.example/v1/file', { method: 'GET' }, {
        baseUrl: 'https://maas.example',
        apiKey: baseEnv.MAAS_API_KEY,
        isDownload: true,
      });
      expect(pubRes.status).toBe(200);
      expect(publicTargetAuth).toBeNull();

      // 4. POST 307 cross-origin and POST 302 redirects are rejected
      await expect(
        fetchWithSafeRedirects(
          async () => new Response('', { status: 307, headers: { Location: 'https://other.example/v1/videos' } }),
          'https://maas.example/v1/videos',
          { method: 'POST', body: '{}' },
          { baseUrl: 'https://maas.example', apiKey: baseEnv.MAAS_API_KEY },
        ),
      ).rejects.toMatchObject({ code: 'UNSAFE_REDIRECT', retryable: false });

      await expect(
        fetchWithSafeRedirects(
          async () => new Response('', { status: 302, headers: { Location: 'https://maas.example/v2/videos' } }),
          'https://maas.example/v1/videos',
          { method: 'POST', body: '{}' },
          { baseUrl: 'https://maas.example', apiKey: baseEnv.MAAS_API_KEY },
        ),
      ).rejects.toMatchObject({ code: 'UNSUPPORTED_REDIRECT', retryable: false });

      // 5. Relative Location redirect resolves against currentUrl without forced trailing slash (RFC 9110)
      const relSeen: string[] = [];
      const relFetch: typeof fetch = async (input) => {
        const u = String(input);
        relSeen.push(u);
        if (u === 'https://cdn.example/files/out.mp4') {
          return new Response('', { status: 302, headers: { Location: 'signed.mp4?tok=1' } });
        }
        return binaryResponse(VALID_MP4, 'video/mp4');
      };
      await fetchWithSafeRedirects(relFetch, 'https://cdn.example/files/out.mp4', { method: 'GET' }, {
        baseUrl: 'https://maas.example',
        apiKey: baseEnv.MAAS_API_KEY,
        isDownload: true,
      });
      expect(relSeen).toEqual(['https://cdn.example/files/out.mp4', 'https://cdn.example/files/signed.mp4?tok=1']);

      // 6. tts.mjs outer poll retry loop survives >4 transient 503 responses within deadline
      const ttsDir = makeTempDir();
      const ttsTxt = join(ttsDir, 'outage.txt');
      const ttsOut = join(ttsDir, 'outage.wav');
      writeFileSync(ttsTxt, 'Retry outage test');
      let ttsPollCount = 0;
      const outageFetch: typeof fetch = async (input) => {
        const u = String(input);
        if (u.endsWith('/v1/audio/speech')) {
          return jsonResponse({ id: 'tts-outage-1', status: 'processing' });
        }
        if (u.endsWith('/v1/audio/jobs/tts-outage-1')) {
          ttsPollCount += 1;
          if (ttsPollCount <= 6) {
            return new Response('temp down', { status: 503 });
          }
          return jsonResponse({ id: 'tts-outage-1', status: 'succeeded', audio_url: 'https://cdn.example/outage.wav' });
        }
        return binaryResponse(VALID_WAV, 'audio/wav');
      };
      const outageRes = await runTts(
        [ttsTxt, ttsOut],
        {
          ...baseEnv,
          MAAS_POLL_INTERVAL_MS: '5',
          MAAS_POLL_TIMEOUT_MS: '2000',
          MAAS_RETRY_MAX_ATTEMPTS: '2',
          MAAS_RETRY_BASE_DELAY_MS: '1',
        },
        { fetchImpl: outageFetch, sleepImpl: async () => {} },
      );
      expect(outageRes.exitCode).toBe(0);
      expect(ttsPollCount).toBe(7);
    } finally {
      primary.close();
      secondary.close();
    }
  });

  it('[P1-19] blocks NAT64/SIIT/6to4/Teredo/discard IPv6, non-standard IPv4 forms, and cross-origin DNS SSRF', async () => {
    for (const host of [
      '[64:ff9b::127.0.0.1]',
      '[64:ff9b::a9fe:a9fe]',
      '[64:ff9b:1::127.0.0.1]',
      '[::ffff:0:127.0.0.1]',
      '[2002:7f00:0001::]',
      '[2001::1]',
      '[100::1]',
      '2130706433',
      '0x7f000001',
      '0177.0.0.1',
      '127.1',
    ]) {
      expect(isPrivateOrMetadataHost(host), host).toBe(true);
    }
    for (const host of ['[::93.184.216.34]', '::93.184.216.34', '1572395042', '2001:4860:4860::8888']) {
      expect(isPrivateOrMetadataHost(host), host).toBe(false);
    }

    // End-to-end fetchWithSafeRedirects allows public ::a.b.c.d IPv6 literal and blocks NAT64 IPv6 literal
    let nat64FetchCalled = false;
    await expect(
      fetchWithSafeRedirects(
        async () => {
          nat64FetchCalled = true;
          return binaryResponse(VALID_WAV, 'audio/wav');
        },
        'http://[64:ff9b::127.0.0.1]/secret.wav',
        { method: 'GET' },
        { baseUrl: 'https://maas.example', apiKey: baseEnv.MAAS_API_KEY, isDownload: true },
      ),
    ).rejects.toMatchObject({ code: 'UNSAFE_MEDIA_URL', retryable: false });
    expect(nat64FetchCalled).toBe(false);

    let publicIpv6LookupCalled = false;
    const publicIpv6Opts = {
      baseUrl: 'https://maas.example',
      apiKey: baseEnv.MAAS_API_KEY,
      isDownload: true,
      lookupImpl: async () => {
        publicIpv6LookupCalled = true;
        return [{ address: '127.0.0.1', family: 4 }];
      },
    };
    const publicIpv6Res = await fetchWithSafeRedirects(
      async () => binaryResponse(VALID_WAV, 'audio/wav'),
      'http://[::93.184.216.34]/public.wav',
      { method: 'GET' },
      publicIpv6Opts,
    );
    expect(publicIpv6Res.status).toBe(200);
    expect(publicIpv6LookupCalled).toBe(false);

    // Cross-origin DNS lookup blocks hostnames resolving to loopback or metadata IPs (even mixed with public IPs)
    for (const badRecords of [
      [{ address: '127.0.0.1', family: 4 }],
      [{ address: '93.184.216.34', family: 4 }, { address: '169.254.169.254', family: 4 }],
    ]) {
      let fetchCalled = false;
      const lookedUp: string[] = [];
      const opts = {
        baseUrl: 'https://maas.example',
        apiKey: baseEnv.MAAS_API_KEY,
        isDownload: true,
        lookupImpl: async (h: string) => {
          lookedUp.push(h);
          return badRecords;
        },
      };
      await expect(
        fetchWithSafeRedirects(
          async () => {
            fetchCalled = true;
            return binaryResponse(VALID_WAV, 'audio/wav');
          },
          'https://rebind.example/media.wav',
          { method: 'GET' },
          opts,
        ),
      ).rejects.toMatchObject({ code: 'UNSAFE_MEDIA_URL', retryable: false });
      expect(lookedUp).toEqual(['rebind.example']);
      expect(fetchCalled).toBe(false);
    }

    // Same-origin bypasses DNS check; cross-origin hostname resolving solely to public IP succeeds
    let sameOriginLookupCalled = false;
    const sameOriginOpts = {
      baseUrl: 'http://internal.local:8080',
      apiKey: baseEnv.MAAS_API_KEY,
      isDownload: true,
      lookupImpl: async () => {
        sameOriginLookupCalled = true;
        return [{ address: '127.0.0.1', family: 4 }];
      },
    };
    const sameOriginRes = await fetchWithSafeRedirects(
      async () => binaryResponse(VALID_WAV, 'audio/wav'),
      'http://internal.local:8080/v1/files/a.wav',
      { method: 'GET' },
      sameOriginOpts,
    );
    expect(sameOriginRes.status).toBe(200);
    expect(sameOriginLookupCalled).toBe(false);

    const publicDnsOpts = {
      baseUrl: 'https://maas.example',
      apiKey: baseEnv.MAAS_API_KEY,
      isDownload: true,
      lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
    };
    const publicDnsRes = await fetchWithSafeRedirects(
      async () => binaryResponse(VALID_WAV, 'audio/wav'),
      'https://cdn.example/public.wav',
      { method: 'GET' },
      publicDnsOpts,
    );
    expect(publicDnsRes.status).toBe(200);

    // [R1] DNS timeout honors clamped timeoutMs/deadline; empty DNS result fails closed
    await expect(
      fetchWithSafeRedirects(
        async () => binaryResponse(VALID_WAV, 'audio/wav'),
        'https://slow-dns.example/a.wav',
        { method: 'GET' },
        {
          baseUrl: 'https://maas.example',
          timeoutMs: 30,
          lookupImpl: () => new Promise(() => {}),
        },
      ),
    ).rejects.toMatchObject({ code: 'TIMEOUT', retryable: true });

    await expect(
      fetchWithSafeRedirects(
        async () => binaryResponse(VALID_WAV, 'audio/wav'),
        'https://empty-dns.example/a.wav',
        { method: 'GET' },
        {
          baseUrl: 'https://maas.example',
          lookupImpl: async () => [],
        },
      ),
    ).rejects.toMatchObject({ code: 'UNSAFE_MEDIA_URL', retryable: false });
  });

  it('[R3-bugfix] pinnedHttpFetch attaches incoming error listener before fail(), uses agent:false, handles invalid headers/status, and enforces body timeout', async () => {
    const makeFakeReq = () =>
      Object.assign(new EventEmitter(), {
        write() {},
        end() {},
        destroy() {},
      });

    const spy = vi.spyOn(http, 'request');
    const seenAgents: unknown[] = [];
    let mode: 'bad-status' | 'bad-header' | 'slow-body' = 'bad-status';
    spy.mockImplementation((...args: unknown[]) => {
      const opts = args[1] as { agent?: unknown };
      const cb = args[2] as (incoming: PassThrough & { statusCode: number; statusMessage: string; headers: Record<string, string> }) => void;
      seenAgents.push(opts?.agent);
      const req = makeFakeReq();
      queueMicrotask(() => {
        const headers: Record<string, string> =
          mode === 'bad-header' ? { 'bad\r\nheader': 'x' } : { 'content-type': 'audio/wav' };
        const incoming = Object.assign(new PassThrough(), {
          statusCode: mode === 'bad-status' ? 600 : mode === 'bad-header' ? 204 : 200,
          statusMessage: mode === 'bad-status' ? 'Bogus' : 'OK',
          headers,
        });
        cb(incoming);
      });
      return req as unknown as ReturnType<typeof http.request>;
    });

    try {
      const pinOpts = {
        baseUrl: 'https://maas.example',
        timeoutMs: 40,
        lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
      };

      // 1. Status 600 must reject cleanly with INVALID_HTTP_STATUS (no ERR_UNHANDLED_ERROR crash)
      mode = 'bad-status';
      await expect(
        fetchWithSafeRedirects(globalThis.fetch, 'http://pin-test.example/a.wav', { method: 'GET' }, pinOpts),
      ).rejects.toMatchObject({ code: 'INVALID_HTTP_STATUS', retryable: false });

      // 2. Invalid response header on noBody (204) must reject cleanly without ERR_UNHANDLED_ERROR
      mode = 'bad-header';
      await expect(
        fetchWithSafeRedirects(globalThis.fetch, 'http://pin-test.example/b.wav', { method: 'GET' }, pinOpts),
      ).rejects.toThrow();

      // 3. Slow/stalled body after 200 headers must time out via pinnedHttpFetch timer
      mode = 'slow-body';
      const slowRes = await fetchWithSafeRedirects(
        globalThis.fetch,
        'http://pin-test.example/c.wav',
        { method: 'GET' },
        pinOpts,
      );
      await expect(slowRes.arrayBuffer()).rejects.toMatchObject({ code: 'TIMEOUT' });

      expect(seenAgents).toEqual([false, false, false]);
    } finally {
      spy.mockRestore();
    }
  });

  it('[Batch1] prevents ambiguous paid submit retries, bounce SSRF/auth leaks, non-GET redirects, abort drop, V8 string overflow, and lock expiry', async () => {
    const dir = makeTempDir();
    const reqFile = join(dir, 'batch1-req.json');
    const outVid = join(dir, 'batch1-vid.mp4');
    const outImg = join(dir, 'batch1-img.png');
    writeFileSync(reqFile, JSON.stringify({ prompt: 'a desk lamp', seconds: 4, aspect: '1:1' }));

    // 1. Ambiguous POST 504 / TimeoutError / post-image-submit download error return OUTCOME_UNKNOWN (retryable: false)
    const rVid504 = await runGenerator(['video', reqFile, outVid], baseEnv, {
      fetchImpl: async () => new Response('gateway timeout', { status: 504 }),
    });
    expect(rVid504.exitCode).toBe(1);
    expect(JSON.parse(rVid504.stdout).error).toMatchObject({ code: 'OUTCOME_UNKNOWN', retryable: false });

    const rVidTimeout = await runGenerator(['video', reqFile, join(dir, 'batch1-vid-timeout.mp4')], baseEnv, {
      fetchImpl: async () => {
        throw Object.assign(new Error('timed out'), { name: 'TimeoutError' });
      },
    });
    expect(JSON.parse(rVidTimeout.stdout).error).toMatchObject({ code: 'OUTCOME_UNKNOWN', retryable: false });

    let imgIdemKey: string | null = null;
    const rImgDlFail = await runGenerator(
      ['image', reqFile, outImg],
      { ...baseEnv, MAAS_SEND_IDEMPOTENCY_KEY: '1', MAAS_RETRY_MAX_ATTEMPTS: '1' },
      {
        fetchImpl: async (input, init) => {
          const u = String(input);
          if (u.endsWith('/v1/images/generations')) {
            imgIdemKey = new Headers(init?.headers).get('idempotency-key');
            return jsonResponse({ data: [{ url: 'https://cdn.example/out.png' }] });
          }
          return new Response('temp down', { status: 503 });
        },
      },
    );
    expect(imgIdemKey).toMatch(/^[0-9a-f]{16}$/);
    expect(JSON.parse(rImgDlFail.stdout).error).toMatchObject({ code: 'OUTCOME_UNKNOWN', retryable: false });

    // Non-retryable post-dispatch download failures (403, INVALID_MEDIA_RESPONSE) and HTTP 200 non-JSON submits return OUTCOME_UNKNOWN
    const rImg403 = await runGenerator(
      ['image', reqFile, join(dir, 'batch1-img-403.png')],
      { ...baseEnv, MAAS_RETRY_MAX_ATTEMPTS: '1' },
      {
        fetchImpl: async (input) => {
          if (String(input).endsWith('/v1/images/generations')) {
            return jsonResponse({ data: [{ url: 'https://cdn.example/expired.png' }] });
          }
          return new Response('signature expired', { status: 403 });
        },
      },
    );
    expect(rImg403.exitCode).toBe(1);
    expect(JSON.parse(rImg403.stdout).error).toMatchObject({ code: 'OUTCOME_UNKNOWN', retryable: false });
    expect(JSON.parse(rImg403.stdout).error.reason).toMatch(/HTTP_403.*signature expired/);

    let htmlPosts = 0;
    const rImgHtml = await runGenerator(
      ['image', reqFile, join(dir, 'batch1-img-html.png')],
      { ...baseEnv, MAAS_RETRY_MAX_ATTEMPTS: '1' },
      {
        fetchImpl: async (input) => {
          if (String(input).endsWith('/v1/images/generations')) {
            htmlPosts += 1;
            return jsonResponse({ data: [{ url: 'https://cdn.example/html.png' }] });
          }
          return new Response('<html>denied</html>', { status: 200, headers: { 'content-type': 'text/html' } });
        },
      },
    );
    expect(htmlPosts).toBe(1);
    expect(rImgHtml.exitCode).toBe(1);
    expect(JSON.parse(rImgHtml.stdout).error).toMatchObject({ code: 'OUTCOME_UNKNOWN', retryable: false });
    expect(JSON.parse(rImgHtml.stdout).error.reason).toContain('INVALID_MEDIA_RESPONSE');

    let b64Posts = 0;
    const rImgB64Bad = await runGenerator(
      ['image', reqFile, join(dir, 'batch1-img-b64-bad.png')],
      { ...baseEnv, MAAS_RETRY_MAX_ATTEMPTS: '1' },
      {
        fetchImpl: async () => {
          b64Posts += 1;
          return jsonResponse({ data: [{ b64_json: Buffer.from('<html>bad</html>').toString('base64') }] });
        },
      },
    );
    expect(b64Posts).toBe(1);
    expect(rImgB64Bad.exitCode).toBe(1);
    expect(JSON.parse(rImgB64Bad.stdout).error).toMatchObject({ code: 'OUTCOME_UNKNOWN', retryable: false });
    expect(JSON.parse(rImgB64Bad.stdout).error.reason).toContain('INVALID_MEDIA_RESPONSE');

    const outVid403 = join(dir, 'batch1-vid-403.mp4');
    const rVidDl403 = await runGenerator(
      ['video', reqFile, outVid403],
      { ...baseEnv, MAAS_RETRY_MAX_ATTEMPTS: '1' },
      {
        fetchImpl: async (input, init) => {
          const u = String(input);
          if (u.endsWith('/v1/videos/generations') && init?.method === 'POST') {
            return jsonResponse({ job_id: 'vid-dl-403', status: 'processing' }, 201);
          }
          if (u.endsWith('/v1/videos/generations/vid-dl-403')) {
            return jsonResponse({ job_id: 'vid-dl-403', status: 'succeeded', video_url: 'https://cdn.example/expired.mp4' });
          }
          return new Response('forbidden', { status: 403 });
        },
      },
    );
    expect(rVidDl403.exitCode).toBe(1);
    expect(JSON.parse(rVidDl403.stdout).error).toMatchObject({ code: 'OUTCOME_UNKNOWN', retryable: false });
    expect(JSON.parse(rVidDl403.stdout).error.reason).toMatch(/vid-dl-403.*HTTP_403.*forbidden/);
    expect(existsSync(`${outVid403}.maas-job.json`)).toBe(true);
    expect(existsSync(outVid403)).toBe(false);

    const rImgNonJson = await runGenerator(['image', reqFile, join(dir, 'batch1-img-nonjson.png')], baseEnv, {
      fetchImpl: async () => new Response('<html>oops</html>', { status: 200 }),
    });
    expect(rImgNonJson.exitCode).toBe(1);
    expect(JSON.parse(rImgNonJson.stdout).error).toMatchObject({ code: 'OUTCOME_UNKNOWN', retryable: false });
    expect(JSON.parse(rImgNonJson.stdout).error.reason).toContain('BAD_RESPONSE');

    const rVidNonJson = await runGenerator(['video', reqFile, join(dir, 'batch1-vid-nonjson.mp4')], baseEnv, {
      fetchImpl: async () => new Response('<html>oops</html>', { status: 200 }),
    });
    expect(rVidNonJson.exitCode).toBe(1);
    expect(JSON.parse(rVidNonJson.stdout).error).toMatchObject({ code: 'OUTCOME_UNKNOWN', retryable: false });
    expect(JSON.parse(rVidNonJson.stdout).error.reason).toContain('BAD_RESPONSE');

    const rVidTooBig = await runGenerator(
      ['video', reqFile, join(dir, 'batch1-vid-big.mp4')],
      { ...baseEnv, MAAS_MAX_JSON_BYTES: '32' },
      {
        fetchImpl: async () =>
          new Response('', {
            status: 200,
            headers: { 'content-length': '64' },
          }),
      },
    );
    expect(rVidTooBig.exitCode).toBe(1);
    expect(JSON.parse(rVidTooBig.stdout).error).toMatchObject({ code: 'OUTCOME_UNKNOWN', retryable: false });
    expect(JSON.parse(rVidTooBig.stdout).error.reason).toContain('MEDIA_TOO_LARGE');

    // failure.ts treats OUTCOME_UNKNOWN as non-auto-retryable and avoids claiming zero charge on generic errors
    expect(failureKind({ code: 'OUTCOME_UNKNOWN', retryable: false })).toBe('unknown');
    expect(nextAfter({ code: 'OUTCOME_UNKNOWN', retryable: false })).toMatch(/check the upstream task history/i);
    expect(failedProblem({ error: 'network lost' }, false).fix).not.toMatch(/^Read the message; a request that was refused cost nothing\./);

    // 2. Unseen job survives a single 404 after MAAS_404_GRACE_MS in BOTH gen.mjs and tts.mjs
    let gNow = 1_000_000;
    let gPolls = 0;
    const gSidecarOut = join(dir, 'unseen-single-404.mp4');
    const gFetch: typeof fetch = async (_input, init) => {
      if (init?.method === 'POST') return jsonResponse({ job_id: 'vid-unseen-1', status: 'processing' }, 201);
      gPolls += 1;
      return new Response('not visible yet', { status: 404 });
    };
    await runGenerator(
      ['video', reqFile, gSidecarOut],
      { ...baseEnv, POPOST_GEN_NO_WAIT: '1', MAAS_RETRY_MAX_ATTEMPTS: '1', MAAS_404_GRACE_MS: '30000' },
      { fetchImpl: gFetch, nowImpl: () => gNow },
    );
    gNow += 35_000;
    const gFirst404 = await runGenerator(
      ['video', reqFile, gSidecarOut],
      { ...baseEnv, POPOST_GEN_NO_WAIT: '1', MAAS_RETRY_MAX_ATTEMPTS: '1', MAAS_404_GRACE_MS: '30000' },
      { fetchImpl: gFetch, nowImpl: () => gNow },
    );
    expect(gPolls).toBe(1);
    expect(JSON.parse(gFirst404.stdout).error.retryable).toBe(true);
    expect(existsSync(`${gSidecarOut}.maas-job.json`)).toBe(true);

    const ttsTxt = join(dir, 'unseen.txt');
    const ttsOut = join(dir, 'unseen.wav');
    writeFileSync(ttsTxt, 'Hello');
    let tNow = 1_000_000;
    let tPolls = 0;
    const tFetch: typeof fetch = async (_input, init) => {
      if (init?.method === 'POST') return jsonResponse({ id: 'tts-unseen-1', status: 'processing' });
      tPolls += 1;
      return new Response('not visible yet', { status: 404 });
    };
    writeFileSync(
      `${ttsOut}.maas-job.json`,
      JSON.stringify({
        jobId: 'tts-unseen-1',
        reqHash: createHash('sha256')
          .update(
            JSON.stringify({
              baseUrl: baseEnv.MAAS_BASE_URL,
              model: baseEnv.MAAS_TTS_MODEL,
              text: 'Hello',
              voice: 'alloy',
              refAudio: null,
              promptText: null,
              responseFormat: 'wav',
              speed: null,
            }),
          )
          .digest('hex')
          .slice(0, 16),
        model: baseEnv.MAAS_TTS_MODEL,
        createdAt: new Date(tNow).toISOString(),
        hasSeenJob: false,
        pollMisses: 0,
      }),
    );
    tNow += 35_000;
    await runTts(
      [ttsTxt, ttsOut],
      {
        ...baseEnv,
        MAAS_RETRY_MAX_ATTEMPTS: '1',
        MAAS_RETRY_BASE_DELAY_MS: '100',
        MAAS_POLL_TIMEOUT_MS: '10',
        MAAS_404_GRACE_MS: '30000',
      },
      { fetchImpl: tFetch, nowImpl: () => tNow, sleepImpl: async (ms) => { tNow += ms; } },
    );
    expect(tPolls).toBe(1);
    expect(existsSync(`${ttsOut}.maas-job.json`)).toBe(true);

    // 3. Cross-origin bounce back to loopback baseUrl is blocked and never re-attaches Authorization; HEAD/PUT/DELETE strip Authorization and refuse redirects
    let bouncedAuth: string | null = 'UNSET';
    const localBaseServer = createServer((req, res) => {
      bouncedAuth = req.headers.authorization ?? null;
      res.writeHead(200);
      res.end('internal');
    });
    await new Promise<void>((resolve) => localBaseServer.listen(0, '127.0.0.1', resolve));
    const localBaseUrl = `http://127.0.0.1:${(localBaseServer.address() as AddressInfo).port}`;

    try {
      await expect(
        fetchWithSafeRedirects(
          async () => new Response('', { status: 302, headers: { Location: `${localBaseUrl}/internal-admin` } }),
          'https://cdn.example/video.mp4',
          { method: 'GET' },
          { baseUrl: localBaseUrl, apiKey: 'sk-bounce-secret', isDownload: true },
        ),
      ).rejects.toMatchObject({ code: 'UNSAFE_MEDIA_URL', retryable: false });
      expect(bouncedAuth).toBe('UNSET');

      for (const method of ['HEAD', 'PUT', 'DELETE']) {
        let seenAuth: string | null = 'UNSET';
        await fetchWithSafeRedirects(
          async (_u, init) => {
            seenAuth = new Headers(init?.headers).get('authorization');
            return new Response('', { status: 200 });
          },
          'https://other.example/resource',
          { method, headers: { Authorization: 'Bearer sk-hdr' } },
          { baseUrl: 'https://maas.example', apiKey: 'sk-hdr' },
        );
        expect(seenAuth, method).toBeNull();
      }

      for (const method of ['PUT', 'PATCH', 'DELETE']) {
        await expect(
          fetchWithSafeRedirects(
            async () => new Response('', { status: 302, headers: { Location: 'https://other.example/next' } }),
            'https://maas.example/v1/resource',
            { method, body: '{}' },
            { baseUrl: 'https://maas.example', apiKey: 'sk-hdr' },
          ),
        ).rejects.toMatchObject({ code: 'UNSUPPORTED_REDIRECT', retryable: false });
      }

      // 4. Real-path non-pinned AbortSignal propagation against live loopback HTTP server
      const ac = new AbortController();
      const slowServer = createServer(() => {
        // intentionally leave response open to test abort
      });
      await new Promise<void>((resolve) => slowServer.listen(0, '127.0.0.1', resolve));
      const slowUrl = `http://127.0.0.1:${(slowServer.address() as AddressInfo).port}/hang`;
      try {
        setTimeout(() => ac.abort(), 30);
        await expect(
          fetchWithSafeRedirects(
            globalThis.fetch,
            slowUrl,
            { method: 'GET', signal: ac.signal },
            { baseUrl: slowUrl.replace('/hang', ''), timeoutMs: 5_000 },
          ),
        ).rejects.toThrow();
      } finally {
        slowServer.close();
      }
    } finally {
      localBaseServer.close();
    }

    // 5. readResponseTextLimited & gen.mjs b64EnvelopeMaxBytes clamp strictly below V8 MAX_STRING_LENGTH
    await expect(
      readResponseTextLimited(
        new Response('', { headers: { 'content-length': String(bufferConstants.MAX_STRING_LENGTH + 10) } }),
        bufferConstants.MAX_STRING_LENGTH + 100,
      ),
    ).rejects.toMatchObject({ code: 'MEDIA_TOO_LARGE', retryable: false });
    const rImgTooBig = await runGenerator(['image', reqFile, outImg], baseEnv, {
      fetchImpl: async () =>
        new Response('', {
          status: 200,
          headers: { 'content-length': String(bufferConstants.MAX_STRING_LENGTH - 100) },
        }),
    });
    expect(JSON.parse(rImgTooBig.stdout).error).toMatchObject({ code: 'OUTCOME_UNKNOWN', retryable: false });
    expect(JSON.parse(rImgTooBig.stdout).error.reason).toContain('MEDIA_TOO_LARGE');

    // 6. acquireJobLock respects updatedAt heartbeat timestamp and recovers stale legacy token-less .reclaim files
    const hbLock = join(dir, 'heartbeat.lock');
    writeFileSync(
      hbLock,
      JSON.stringify({ pid: process.pid, token: 'live-hb', createdAt: 1_000, updatedAt: Date.now() }),
    );
    expect(() => acquireJobLock(hbLock, { staleAgeMs: 60_000 })).toThrow(/locked by another process/i);

    const legacyLock = join(dir, 'legacy-reclaim.lock');
    const legacyReclaim = `${legacyLock}.reclaim`;
    const pastTime = new Date(Date.now() - 120_000);
    writeFileSync(legacyLock, JSON.stringify({ pid: process.pid, token: 'old-tok', createdAt: 1_000 }));
    utimesSync(legacyLock, pastTime, pastTime);
    writeFileSync(legacyReclaim, JSON.stringify({ pid: 999_999, createdAt: 1_000 }));
    utimesSync(legacyReclaim, pastTime, pastTime);
    const releaseLegacy = acquireJobLock(legacyLock, { staleAgeMs: 60_000 });
    expect(existsSync(legacyReclaim)).toBe(false);
    releaseLegacy();
    expect(existsSync(legacyLock)).toBe(false);
  });

  it('[Batch2] preserves NO_RESULT sidecar, guards heartbeat TOCTOU, reclaims dead legacy locks, protects live .reclaim, rejects corrupt sidecars & multi-image first_frame_image', async () => {
    const dir = makeTempDir();
    const baseEnv = {
      MAAS_BASE_URL: 'https://maas.example.com',
      MAAS_API_KEY: 'sk-batch2-fake',
      MAAS_VIDEO_MODEL: 'video-test',
      MAAS_IMAGE_MODEL: 'img-test',
      MAAS_POLL_INTERVAL_MS: '10',
      MAAS_RETRY_BASE_DELAY_MS: '1',
      MAAS_RETRY_MAX_ATTEMPTS: '1',
    };

    // 1. Corrupt or incomplete sidecars fail closed with OUTCOME_UNKNOWN without POSTing
    const reqPath = join(dir, 'vid-req.json');
    writeFileSync(reqPath, JSON.stringify({ prompt: 'hello world' }));
    let submitCalls = 0;
    const countingFetch: typeof fetch = async () => {
      submitCalls += 1;
      return jsonResponse({ job_id: 'should-not-submit', status: 'processing' }, 201);
    };
    for (const [idx, raw] of ['{not-json', '{"jobId":"vid-1"}', '{"reqHash":"abc123"}'].entries()) {
      const outPath = join(dir, `corrupt-${idx}.mp4`);
      writeFileSync(`${outPath}.maas-job.json`, raw, 'utf8');
      const res = await runGenerator(['video', reqPath, outPath], baseEnv, { fetchImpl: countingFetch });
      expect(res.exitCode).toBe(1);
      expect(JSON.parse(res.stdout).error).toMatchObject({ code: 'OUTCOME_UNKNOWN', retryable: false });
      expect(existsSync(`${outPath}.maas-job.json`)).toBe(true);
    }
    expect(submitCalls).toBe(0);

    // 2. MAAS_VIDEO_REF_IMAGES_FIELD=first_frame_image rejects multiple reference images before POST
    const img1 = join(dir, 'r1.png');
    const img2 = join(dir, 'r2.png');
    writeFileSync(img1, 'PNG1');
    writeFileSync(img2, 'PNG2');
    const multiReq = join(dir, 'multi-img.json');
    writeFileSync(multiReq, JSON.stringify({ prompt: 'multi', images: [img1, img2] }));
    const rMulti = await runGenerator(
      ['video', multiReq, join(dir, 'multi.mp4')],
      { ...baseEnv, MAAS_VIDEO_REF_IMAGES_FIELD: 'first_frame_image' },
      { fetchImpl: countingFetch },
    );
    expect(rMulti.exitCode).toBe(1);
    expect(JSON.parse(rMulti.stdout).error).toMatchObject({ code: 'VIDEO_REQUEST_REJECTED', retryable: false });
    expect(submitCalls).toBe(0);

    // 3. Whitespace/padding-only b64_json returns NO_RESULT without decoding copy
    const imgReq = join(dir, 'img-req.json');
    writeFileSync(imgReq, JSON.stringify({ prompt: 'img' }));
    const rPadOnly = await runGenerator(['image', imgReq, join(dir, 'pad.png')], baseEnv, {
      fetchImpl: async () => jsonResponse({ data: [{ b64_json: ' = \r\n = ' }] }),
    });
    expect(rPadOnly.exitCode).toBe(1);
    expect(JSON.parse(rPadOnly.stdout).error.code).toBe('NO_RESULT');

    // 4. Dead legacy token-less lock file IS reclaimed cleanly on POSIX
    if (process.platform !== 'win32') {
      const deadLegacyLock = join(dir, 'dead-legacy.lock');
      writeFileSync(deadLegacyLock, JSON.stringify({ pid: 999_999, createdAt: 1 }));
      const releaseDeadLegacy = acquireJobLock(deadLegacyLock, { staleAgeMs: 60_000, heartbeat: false });
      expect(existsSync(deadLegacyLock)).toBe(true);
      const cur = JSON.parse(readFileSync(deadLegacyLock, 'utf8')) as { token?: string };
      expect(typeof cur.token).toBe('string');
      releaseDeadLegacy();
      expect(existsSync(deadLegacyLock)).toBe(false);
    }

    // 5. Heartbeat updates within small staleAgeMs, skips while .reclaim is held, and stops after expiry without clobbering
    const hbLock = join(dir, 'hb-toctou.lock');
    const hbReclaim = `${hbLock}.reclaim`;
    let clock = 10_000;
    const releaseHb = acquireJobLock(hbLock, { staleAgeMs: 180, nowImpl: () => clock });
    try {
      await new Promise((r) => setTimeout(r, 110));
      const firstBeat = JSON.parse(readFileSync(hbLock, 'utf8')) as { token: string; updatedAt?: number };
      expect(firstBeat.updatedAt).toBe(10_000);

      // Hold .reclaim and advance clock slightly (still within staleAgeMs): heartbeat must skip without clobbering
      writeFileSync(hbReclaim, JSON.stringify({ pid: process.pid, token: 'reclaimer', createdAt: clock }));
      clock = 10_080;
      await new Promise((r) => setTimeout(r, 100));
      expect((JSON.parse(readFileSync(hbLock, 'utf8')) as { updatedAt?: number }).updatedAt).toBe(10_000);
      rmSync(hbReclaim, { force: true });

      // Advance past staleAgeMs: heartbeat must stop instead of refreshing an expired lock
      clock = 10_500;
      await new Promise((r) => setTimeout(r, 110));
      expect((JSON.parse(readFileSync(hbLock, 'utf8')) as { updatedAt?: number }).updatedAt).toBe(10_000);

      // Even if a reclaimer swaps in token 'B', paused A never clobbers it
      writeFileSync(hbLock, JSON.stringify({ pid: process.pid, token: 'B', createdAt: 10_500 }));
      await new Promise((r) => setTimeout(r, 100));
      expect((JSON.parse(readFileSync(hbLock, 'utf8')) as { token: string }).token).toBe('B');
    } finally {
      rmSync(hbReclaim, { force: true });
      releaseHb();
    }

    // 6. POSIX live foreign PID holding an >10s-old .reclaim is NOT evicted by a contending reclaimer
    if (process.platform !== 'win32') {
      const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      try {
        expect(sleeper.pid).toBeGreaterThan(0);
        const liveLock = join(dir, 'live-reclaim.lock');
        const liveReclaim = `${liveLock}.reclaim`;
        const oldTime = new Date(Date.now() - 60_000);
        writeFileSync(liveLock, JSON.stringify({ pid: 999_999, token: 'dead-holder', createdAt: Date.now() - 60_000 }));
        utimesSync(liveLock, oldTime, oldTime);
        writeFileSync(liveReclaim, JSON.stringify({ pid: sleeper.pid, token: 'live-rec', createdAt: Date.now() - 60_000 }));
        utimesSync(liveReclaim, oldTime, oldTime);
        expect(() => acquireJobLock(liveLock, { staleAgeMs: 1_000, heartbeat: false })).toThrow(/locked by another process/i);
        expect(existsSync(liveReclaim)).toBe(true);
        expect((JSON.parse(readFileSync(liveReclaim, 'utf8')) as { token: string }).token).toBe('live-rec');
      } finally {
        sleeper.kill('SIGKILL');
      }
    }
  });

  it('[Batch7] decouples tts poll JSON cap, fails closed on corrupt/EISDIR sidecars, and marks ambiguous submit/inline failures OUTCOME_UNKNOWN', async () => {
    const dir = makeTempDir();
    const txtFile = join(dir, 'tts.txt');
    writeFileSync(txtFile, 'Batch7 TTS check');
    const ttsEnv = {
      MAAS_BASE_URL: 'https://maas.example',
      MAAS_API_KEY: 'sk-batch7-tts-secret',
      MAAS_TTS_MODEL: 'tts-test',
      MAAS_POLL_INTERVAL_MS: '1',
      MAAS_RETRY_BASE_DELAY_MS: '0',
      MAAS_RETRY_MAX_ATTEMPTS: '1',
    };

    // 1. Poll endpoint enforces b64EnvelopeMaxBytes (allowing inline base64 audio larger than MAAS_MAX_JSON_BYTES)
    let pollHits = 0;
    let pollNow = 1_000;
    const expectedB64Cap = Math.ceil((1024 * 4) / 3) + 65_536;
    const oversizePoll = await runTts(
      [txtFile, join(dir, 'poll-cap.wav')],
      { ...ttsEnv, MAAS_MAX_JSON_BYTES: '64', POPOST_MEDIA_MAX_DOWNLOAD_BYTES: '1024', MAAS_POLL_TIMEOUT_MS: '5000' },
      {
        fetchImpl: async (input) => {
          if (String(input).includes('/audio/speech')) return jsonResponse({ id: 'tts-cap-1', status: 'processing' });
          pollHits += 1;
          return jsonResponse({ id: 'tts-cap-1', status: 'processing', pad: 'x'.repeat(expectedB64Cap + 128) });
        },
        nowImpl: () => pollNow,
        sleepImpl: async (ms) => { pollNow += ms; },
      },
    );
    expect(oversizePoll.exitCode).toBe(1);
    expect(pollHits).toBe(1);
    expect(oversizePoll.stderr).toMatch(new RegExp(`exceeds maximum allowed size.*${expectedB64Cap} bytes|too large|MEDIA_TOO_LARGE`, 'i'));

    // 2. Corrupt, incomplete, or directory sidecars fail closed with OUTCOME_UNKNOWN and zero POSTs
    let postHits = 0;
    const countingFetch: typeof fetch = async () => {
      postHits += 1;
      return jsonResponse({ id: 'tts-fresh-1', status: 'succeeded', b64_json: VALID_WAV.toString('base64') });
    };
    for (const [idx, raw] of ['{not-json', '{"jobId":"tts-1"}', '{"reqHash":"abc123"}'].entries()) {
      const outPath = join(dir, `corrupt-tts-${idx}.wav`);
      writeFileSync(`${outPath}.maas-job.json`, raw, 'utf8');
      const res = await runTts([txtFile, outPath], ttsEnv, { fetchImpl: countingFetch });
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain('OUTCOME_UNKNOWN');
      expect(existsSync(`${outPath}.maas-job.json`)).toBe(true);
    }
    const dirOut = join(dir, 'dir-sidecar.wav');
    mkdirSync(`${dirOut}.maas-job.json`, { recursive: true });
    const dirRes = await runTts([txtFile, dirOut], ttsEnv, { fetchImpl: countingFetch });
    expect(dirRes.exitCode).toBe(1);
    expect(dirRes.stderr).toContain('OUTCOME_UNKNOWN');
    expect(postHits).toBe(0);

    // Valid sidecar with mismatched reqHash now fails closed with OUTCOME_UNKNOWN and zero POSTs (#4)
    const mismatchOut = join(dir, 'mismatch-tts.wav');
    writeFileSync(
      `${mismatchOut}.maas-job.json`,
      JSON.stringify({ jobId: 'tts-old-1', reqHash: '0000000000000000' }),
    );
    const mismatchRes = await runTts([txtFile, mismatchOut], ttsEnv, { fetchImpl: countingFetch });
    expect(mismatchRes.exitCode).toBe(1);
    expect(mismatchRes.stderr).toContain('OUTCOME_UNKNOWN');
    expect(postHits).toBe(0);

    // 3. Ambiguous submit / inline failures explicitly report OUTCOME_UNKNOWN guidance
    const phrase = 'outcome unknown — check upstream history before retrying';
    const cases: Array<{ name: string; fetchImpl: typeof fetch }> = [
      { name: '408', fetchImpl: async () => new Response('timeout', { status: 408 }) },
      { name: '504', fetchImpl: async () => new Response('gateway timeout', { status: 504 }) },
      { name: 'bad-json', fetchImpl: async () => new Response('{bad', { status: 200, headers: { 'content-type': 'application/json' } }) },
      {
        name: 'timeout-err',
        fetchImpl: async () => {
          const err = new Error('request timed out');
          err.name = 'TimeoutError';
          throw err;
        },
      },
      {
        name: 'inline-dl',
        fetchImpl: async (input) =>
          String(input).includes('/audio/speech')
            ? jsonResponse({ audio_url: 'https://cdn.example/out.wav' })
            : new Response('gone', { status: 403 }),
      },
      {
        name: 'inline-b64-pad',
        fetchImpl: async () => jsonResponse({ b64_json: ' = \r\n = ' }),
      },
    ];
    for (const c of cases) {
      const res = await runTts([txtFile, join(dir, `ambig-${c.name}.wav`)], ttsEnv, {
        fetchImpl: c.fetchImpl,
        sleepImpl: async () => undefined,
      });
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain('OUTCOME_UNKNOWN');
      expect(res.stderr).toContain(phrase);
    }

    // Pre-connect failure and non-ambiguous 403 keep distinct messages
    const preConnect = await runTts([txtFile, join(dir, 'preconnect.wav')], ttsEnv, {
      fetchImpl: async () => {
        const err = new Error('connect ECONNREFUSED') as NodeJS.ErrnoException;
        err.code = 'ECONNREFUSED';
        throw err;
      },
    });
    expect(preConnect.exitCode).toBe(1);
    expect(preConnect.stderr).toContain('could not connect');
    expect(preConnect.stderr).not.toContain('OUTCOME_UNKNOWN');

    const forbidden = await runTts([txtFile, join(dir, '403.wav')], ttsEnv, {
      fetchImpl: async () => new Response('denied', { status: 403 }),
    });
    expect(forbidden.exitCode).toBe(1);
    expect(forbidden.stderr).toContain('HTTP 403');
    expect(forbidden.stderr).not.toContain('OUTCOME_UNKNOWN');
  });

  it('[#2/#3/#4] persists submitting sentinels, resumes ready_to_download receipts without re-POSTing, and rejects symlink sidecars', async () => {
    const dir = makeTempDir();
    const reqFile = join(dir, 'img-req.json');
    const txtFile = join(dir, 'tts.txt');
    writeFileSync(reqFile, JSON.stringify({ prompt: 'sentinel test', seconds: 5 }));
    writeFileSync(txtFile, 'sentinel speech');

    // 1. Pre-submit `submitting` sentinel survives 504, blocks silent retry until MAAS_FORCE_RETRY=1, and clears on ECONNREFUSED/400.
    const vidOut = join(dir, 'vid-sentinel.mp4');
    let vidPosts = 0;
    const r504 = await runGenerator(['video', reqFile, vidOut], baseEnv, {
      fetchImpl: async () => {
        vidPosts += 1;
        return new Response('gw timeout', { status: 504 });
      },
    });
    expect(r504.exitCode).toBe(1);
    expect(JSON.parse(r504.stdout).error.code).toBe('OUTCOME_UNKNOWN');
    expect(JSON.parse(readFileSync(`${vidOut}.maas-job.json`, 'utf8')).state).toBe('submitting');

    const rBlocked = await runGenerator(['video', reqFile, vidOut], baseEnv, {
      fetchImpl: async () => {
        vidPosts += 1;
        return jsonResponse({ job_id: 'should-not-send' }, 201);
      },
    });
    expect(rBlocked.exitCode).toBe(1);
    expect(JSON.parse(rBlocked.stdout).error.code).toBe('OUTCOME_UNKNOWN');
    expect(vidPosts).toBe(1);

    const rForced = await runGenerator(['video', reqFile, vidOut], { ...baseEnv, MAAS_FORCE_RETRY: '1' }, {
      fetchImpl: async () => {
        vidPosts += 1;
        return new Response('bad request', { status: 400 });
      },
    });
    expect(rForced.exitCode).toBe(1);
    expect(JSON.parse(rForced.stdout).error.code).toBe('HTTP_400');
    expect(vidPosts).toBe(2);
    expect(existsSync(`${vidOut}.maas-job.json`)).toBe(false);

    const rPreConn = await runGenerator(['video', reqFile, vidOut], baseEnv, {
      fetchImpl: async () => {
        vidPosts += 1;
        const err = new Error('refused') as NodeJS.ErrnoException;
        err.code = 'ECONNREFUSED';
        throw err;
      },
    });
    expect(rPreConn.exitCode).toBe(1);
    expect(JSON.parse(rPreConn.stdout).error.code).toBe('ECONNREFUSED');
    expect(vidPosts).toBe(3);
    expect(existsSync(`${vidOut}.maas-job.json`)).toBe(false);

    // 1b. Video TERMINAL_FAIL_STATES removes submitting sentinel; redirect retryable=false keeps sentinel with notice.
    const vidRejectOut = join(dir, 'vid-term-reject.mp4');
    const rTermReject = await runGenerator(['video', reqFile, vidRejectOut], baseEnv, {
      fetchImpl: async () => jsonResponse({ status: 'content_filtered', error: { message: 'blocked' } }),
    });
    expect(rTermReject.exitCode).toBe(1);
    expect(JSON.parse(rTermReject.stdout).error.code).toBe('CONTENT_REJECTED');
    expect(existsSync(`${vidRejectOut}.maas-job.json`)).toBe(false);

    // 2. gen.mjs image inline URL persists ready_to_download (with taskId), retries direct download ok, and falls back to polling on 403.
    const imgDirectOut = join(dir, 'img-ready-ok.png');
    let imgDirectPosts = 0;
    let imgDirectFail = true;
    const imgDirectFetch: typeof fetch = async (input) => {
      const u = String(input);
      if (u.endsWith('/v1/images/generations')) {
        imgDirectPosts += 1;
        return jsonResponse({ data: [{ url: 'https://cdn.example/img-direct.png' }] });
      }
      if (u === 'https://cdn.example/img-direct.png') {
        return imgDirectFail
          ? new Response('expired', { status: 403 })
          : new Response(VALID_PNG, { status: 200, headers: { 'content-type': 'image/png' } });
      }
      return new Response('not found', { status: 404 });
    };
    const rImgNoId403 = await runGenerator(['image', reqFile, imgDirectOut], { ...baseEnv, MAAS_RETRY_MAX_ATTEMPTS: '1' }, { fetchImpl: imgDirectFetch });
    expect(rImgNoId403.exitCode).toBe(1);
    expect(existsSync(`${imgDirectOut}.job.json`)).toBe(true);
    // No jobId + 403 MUST fail closed (never re-POST)
    const rImgNoIdRetry = await runGenerator(['image', reqFile, imgDirectOut], { ...baseEnv, MAAS_RETRY_MAX_ATTEMPTS: '1' }, { fetchImpl: imgDirectFetch });
    expect(rImgNoIdRetry.exitCode).toBe(1);
    expect(JSON.parse(rImgNoIdRetry.stdout).error.code).toBe('OUTCOME_UNKNOWN');
    expect(imgDirectPosts).toBe(1);
    imgDirectFail = false;
    const rImgDirectOk = await runGenerator(['image', reqFile, imgDirectOut], { ...baseEnv, MAAS_RETRY_MAX_ATTEMPTS: '1' }, { fetchImpl: imgDirectFetch });
    expect(rImgDirectOk.exitCode).toBe(0);
    expect(imgDirectPosts).toBe(1);
    expect(existsSync(`${imgDirectOut}.job.json`)).toBe(false);
    expect(readFileSync(imgDirectOut).equals(VALID_PNG)).toBe(true);

    const imgOut = join(dir, 'img-ready.png');
    let imgPosts = 0;
    let imgDlMode: '503' | '403' | 'ok' = '503';
    const imgFetch: typeof fetch = async (input) => {
      const u = String(input);
      if (u.endsWith('/v1/images/generations')) {
        imgPosts += 1;
        return jsonResponse({ id: 'img-task-9', data: [{ url: 'https://cdn.example/img-9.png' }] });
      }
      if (u === 'https://cdn.example/img-9.png') {
        if (imgDlMode === '503') return new Response('temp', { status: 503 });
        if (imgDlMode === '403') return new Response('expired', { status: 403 });
        return new Response(VALID_PNG, { status: 200, headers: { 'content-type': 'image/png' } });
      }
      if (u.endsWith('/v1/images/jobs/img-task-9')) {
        return jsonResponse({ id: 'img-task-9', status: 'succeeded', data: [{ url: 'https://cdn.example/img-9-fresh.png' }] });
      }
      if (u === 'https://cdn.example/img-9-fresh.png') {
        return new Response(VALID_PNG, { status: 200, headers: { 'content-type': 'image/png' } });
      }
      return new Response('not found', { status: 404 });
    };
    const rImgFail = await runGenerator(['image', reqFile, imgOut], { ...baseEnv, MAAS_RETRY_MAX_ATTEMPTS: '1' }, { fetchImpl: imgFetch });
    expect(rImgFail.exitCode).toBe(1);
    expect(JSON.parse(readFileSync(`${imgOut}.job.json`, 'utf8'))).toMatchObject({
      state: 'ready_to_download',
      jobId: 'img-task-9',
      mediaUrl: 'https://cdn.example/img-9.png',
    });
    imgDlMode = '403';
    const rImgRecovered = await runGenerator(['image', reqFile, imgOut], { ...baseEnv, MAAS_RETRY_MAX_ATTEMPTS: '1' }, { fetchImpl: imgFetch });
    expect(rImgRecovered.exitCode).toBe(0);
    expect(imgPosts).toBe(1);
    expect(existsSync(`${imgOut}.job.json`)).toBe(false);
    expect(readFileSync(imgOut).equals(VALID_PNG)).toBe(true);

    // 3. tts.mjs inline audio_url preserves ready_to_download, keeps receipt on fallback poll 404/410, and resumes download with 0 second POST.
    const ttsOut = join(dir, 'tts-ready.wav');
    let ttsPosts = 0;
    let ttsPollHits = 0;
    let ttsDlMode: '503' | '403' | 'ok' = '503';
    let ttsPollMode: '404' | '410' = '404';
    const ttsFetch: typeof fetch = async (input) => {
      const u = String(input);
      if (u.endsWith('/v1/audio/speech')) {
        ttsPosts += 1;
        return jsonResponse({ id: 'tts-task-7', audio_url: 'https://cdn.example/tts-7.wav' });
      }
      if (u === 'https://cdn.example/tts-7.wav') {
        if (ttsDlMode === '503') return new Response('temp', { status: 503 });
        if (ttsDlMode === '403') return new Response('expired', { status: 403 });
        return new Response(VALID_WAV, { status: 200, headers: { 'content-type': 'audio/wav' } });
      }
      if (u.endsWith('/v1/audio/jobs/tts-task-7')) {
        ttsPollHits += 1;
        return ttsPollMode === '410'
          ? new Response('gone', { status: 410 })
          : new Response('not found', { status: 404 });
      }
      return new Response('not found', { status: 404 });
    };
    const rTtsFail = await runTts([txtFile, ttsOut], { ...baseEnv, MAAS_TTS_MODEL: 'tts-demo', MAAS_RETRY_MAX_ATTEMPTS: '1' }, { fetchImpl: ttsFetch });
    expect(rTtsFail.exitCode).toBe(1);
    expect(JSON.parse(readFileSync(`${ttsOut}.maas-job.json`, 'utf8'))).toMatchObject({
      state: 'ready_to_download',
      jobId: 'tts-task-7',
      mediaUrl: 'https://cdn.example/tts-7.wav',
    });
    // Fallback poll returning 410 or exhausted 404 (>=3 misses) MUST keep ready_to_download receipt (with mediaUrl) and report OUTCOME_UNKNOWN!
    ttsDlMode = '403';
    ttsPollMode = '410';
    const rTtsFallback410 = await runTts(
      [txtFile, ttsOut],
      { ...baseEnv, MAAS_TTS_MODEL: 'tts-demo', MAAS_RETRY_MAX_ATTEMPTS: '1' },
      { fetchImpl: ttsFetch, sleepImpl: async () => undefined },
    );
    expect(rTtsFallback410.exitCode).toBe(1);
    expect(rTtsFallback410.stderr).toContain('OUTCOME_UNKNOWN');
    expect(rTtsFallback410.stderr).toContain('receipt preserved');
    expect(JSON.parse(readFileSync(`${ttsOut}.maas-job.json`, 'utf8'))).toMatchObject({
      state: 'ready_to_download',
      jobId: 'tts-task-7',
      mediaUrl: 'https://cdn.example/tts-7.wav',
    });

    ttsPollMode = '404';
    ttsPollHits = 0;
    const rTtsFallback404 = await runTts(
      [txtFile, ttsOut],
      { ...baseEnv, MAAS_TTS_MODEL: 'tts-demo', MAAS_RETRY_MAX_ATTEMPTS: '3', MAAS_404_GRACE_MS: '0' },
      { fetchImpl: ttsFetch, sleepImpl: async () => undefined },
    );
    expect(rTtsFallback404.exitCode).toBe(1);
    expect(ttsPollHits).toBeGreaterThanOrEqual(3);
    expect(rTtsFallback404.stderr).toContain('OUTCOME_UNKNOWN');
    expect(rTtsFallback404.stderr).toContain('receipt preserved');
    expect(JSON.parse(readFileSync(`${ttsOut}.maas-job.json`, 'utf8'))).toMatchObject({
      state: 'ready_to_download',
      jobId: 'tts-task-7',
      mediaUrl: 'https://cdn.example/tts-7.wav',
    });
    ttsDlMode = 'ok';
    const rTtsOk = await runTts([txtFile, ttsOut], { ...baseEnv, MAAS_TTS_MODEL: 'tts-demo', MAAS_RETRY_MAX_ATTEMPTS: '1' }, { fetchImpl: ttsFetch });
    expect(rTtsOk.exitCode).toBe(0);
    expect(ttsPosts).toBe(1);
    expect(existsSync(`${ttsOut}.maas-job.json`)).toBe(false);
    expect(readFileSync(ttsOut).equals(VALID_WAV)).toBe(true);

    // 4. Symlink (live & dangling) sidecars fail closed with 'not a regular file' and zero POSTs across video, image, and tts.
    const targetFile = join(dir, 'real.json');
    writeFileSync(targetFile, JSON.stringify({ jobId: 'vid-x', reqHash: '0000000000000000' }));
    const symVid = join(dir, 'sym.mp4');
    symlinkSync(targetFile, `${symVid}.maas-job.json`);
    const rSymVid = await runGenerator(['video', reqFile, symVid], baseEnv, {
      fetchImpl: async () => {
        throw new Error('should not POST');
      },
    });
    expect(rSymVid.exitCode).toBe(1);
    expect(JSON.parse(rSymVid.stdout).error.code).toBe('OUTCOME_UNKNOWN');
    expect(JSON.parse(rSymVid.stdout).error.reason).toContain('not a regular file');

    const symImg = join(dir, 'sym.png');
    symlinkSync(join(dir, 'does-not-exist.json'), `${symImg}.job.json`);
    const rSymImg = await runGenerator(['image', reqFile, symImg], baseEnv, {
      fetchImpl: async () => {
        throw new Error('should not POST');
      },
    });
    expect(rSymImg.exitCode).toBe(1);
    expect(JSON.parse(rSymImg.stdout).error.code).toBe('OUTCOME_UNKNOWN');
    expect(JSON.parse(rSymImg.stdout).error.reason).toContain('not a regular file');

    const symTts = join(dir, 'sym.wav');
    symlinkSync(targetFile, `${symTts}.maas-job.json`);
    const rSymTts = await runTts([txtFile, symTts], { ...baseEnv, MAAS_TTS_MODEL: 'tts-demo' }, {
      fetchImpl: async () => {
        throw new Error('should not POST');
      },
    });
    expect(rSymTts.exitCode).toBe(1);
    expect(rSymTts.stderr).toContain('OUTCOME_UNKNOWN');
    expect(rSymTts.stderr).toContain('not a regular file');
  });

  it('[Batch6b] honors 404 grace with MAAS_RETRY_MAX_ATTEMPTS=1 without enabling 503 retries, reports OUTCOME_UNKNOWN on TTS async download errors, and validates tts.py voice/threads handling', async () => {
    const dir = makeTempDir();
    const reqFile = join(dir, 'req.json');
    const txtFile = join(dir, 'line.txt');
    writeFileSync(reqFile, JSON.stringify({ prompt: 'grace test', seconds: 4 }));
    writeFileSync(txtFile, 'Grace poll line');

    // 1. Video: MAAS_RETRY_MAX_ATTEMPTS=1 still waits out 404 grace and succeeds on poll #2
    const vidOkOut = join(dir, 'vid-grace-ok.mp4');
    let vidNow = 1_000_000;
    let vidPolls = 0;
    const vidGraceFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (init?.method === 'POST') return jsonResponse({ job_id: 'vid-grace-1', status: 'processing' }, 201);
      if (url.endsWith('/v1/videos/generations/vid-grace-1')) {
        vidPolls += 1;
        if (vidPolls === 1) return new Response('not yet visible', { status: 404 });
        return jsonResponse({ job_id: 'vid-grace-1', status: 'succeeded', video_url: 'https://cdn.example/grace.mp4' });
      }
      return binaryResponse(VALID_MP4, 'video/mp4');
    };
    const rVidOk = await runGenerator(
      ['video', reqFile, vidOkOut],
      { ...baseEnv, MAAS_RETRY_MAX_ATTEMPTS: '1', MAAS_404_GRACE_MS: '30000', MAAS_RETRY_BASE_DELAY_MS: '50' },
      { fetchImpl: vidGraceFetch, nowImpl: () => vidNow, sleepImpl: async (ms) => { vidNow += ms; } },
    );
    expect(rVidOk.exitCode).toBe(0);
    expect(vidPolls).toBe(2);
    expect(Buffer.from(readFileSync(vidOkOut))).toEqual(VALID_MP4);
    expect(existsSync(`${vidOkOut}.maas-job.json`)).toBe(false);

    // Video: unrelated 503 outage still exits immediately on poll #1 when MAAS_RETRY_MAX_ATTEMPTS=1
    const vid503Out = join(dir, 'vid-503.mp4');
    let vid503Polls = 0;
    const rVid503 = await runGenerator(
      ['video', reqFile, vid503Out],
      { ...baseEnv, MAAS_RETRY_MAX_ATTEMPTS: '1', MAAS_404_GRACE_MS: '30000' },
      {
        fetchImpl: async (_input, init) => {
          if (init?.method === 'POST') return jsonResponse({ job_id: 'vid-503-1', status: 'processing' }, 201);
          vid503Polls += 1;
          return new Response('overloaded', { status: 503 });
        },
        sleepImpl: async () => undefined,
      },
    );
    expect(rVid503.exitCode).toBe(1);
    expect(vid503Polls).toBe(1);
    expect(JSON.parse(rVid503.stdout).error.code).toBe('HTTP_503');

    // 2. TTS: MAAS_RETRY_MAX_ATTEMPTS=1 still waits out 404 grace and succeeds on poll #2
    const ttsEnv = {
      ...baseEnv,
      MAAS_TTS_MODEL: 'tts-grace-model',
      MAAS_RETRY_MAX_ATTEMPTS: '1',
      MAAS_404_GRACE_MS: '30000',
      MAAS_RETRY_BASE_DELAY_MS: '50',
    };
    const ttsOkOut = join(dir, 'tts-grace-ok.wav');
    let ttsNow = 2_000_000;
    let ttsPolls = 0;
    const ttsGraceFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (init?.method === 'POST') return jsonResponse({ id: 'tts-grace-1', status: 'processing' });
      if (url.endsWith('/v1/audio/jobs/tts-grace-1')) {
        ttsPolls += 1;
        if (ttsPolls === 1) return new Response('not yet visible', { status: 404 });
        return jsonResponse({ id: 'tts-grace-1', status: 'succeeded' });
      }
      return binaryResponse(VALID_WAV, 'audio/wav');
    };
    const rTtsOk = await runTts(
      [txtFile, ttsOkOut],
      ttsEnv,
      { fetchImpl: ttsGraceFetch, nowImpl: () => ttsNow, sleepImpl: async (ms) => { ttsNow += ms; } },
    );
    expect(rTtsOk.exitCode).toBe(0);
    expect(ttsPolls).toBe(2);
    expect(Buffer.from(readFileSync(ttsOkOut))).toEqual(VALID_WAV);
    expect(existsSync(`${ttsOkOut}.maas-job.json`)).toBe(false);

    // TTS: unrelated 503 outage still exits immediately on poll #1 when MAAS_RETRY_MAX_ATTEMPTS=1
    const tts503Out = join(dir, 'tts-503.wav');
    let tts503Polls = 0;
    const rTts503 = await runTts(
      [txtFile, tts503Out],
      ttsEnv,
      {
        fetchImpl: async (_input, init) => {
          if (init?.method === 'POST') return jsonResponse({ id: 'tts-503-1', status: 'processing' });
          tts503Polls += 1;
          return new Response('overloaded', { status: 503 });
        },
        sleepImpl: async () => undefined,
      },
    );
    expect(rTts503.exitCode).toBe(1);
    expect(tts503Polls).toBe(1);
    expect(rTts503.stderr).toContain('503');

    // 3. TTS async download failure emits OUTCOME_UNKNOWN, redacts secret, and preserves jobFile
    const ttsDlFailOut = join(dir, 'tts-dl-fail.wav');
    const rTtsDlFail = await runTts(
      [txtFile, ttsDlFailOut],
      ttsEnv,
      {
        fetchImpl: async (input, init) => {
          const url = String(input);
          if (init?.method === 'POST') return jsonResponse({ id: 'tts-dl-1', status: 'processing' });
          if (url.endsWith('/v1/audio/jobs/tts-dl-1')) {
            return jsonResponse({ id: 'tts-dl-1', status: 'succeeded', audio_url: 'https://cdn.example/fail.wav' });
          }
          return new Response(`forbidden ${baseEnv.MAAS_API_KEY}`, { status: 403 });
        },
        sleepImpl: async () => undefined,
      },
    );
    expect(rTtsDlFail.exitCode).toBe(1);
    expect(rTtsDlFail.stderr).toContain('OUTCOME_UNKNOWN');
    expect(rTtsDlFail.stderr).toContain(`receipt preserved at ${ttsDlFailOut}.maas-job.json`);
    expect(rTtsDlFail.stderr).not.toContain(baseEnv.MAAS_API_KEY);
    expect(rTtsDlFail.stderr).toContain('[REDACTED]');
    expect(existsSync(`${ttsDlFailOut}.maas-job.json`)).toBe(true);

    // 4. tts-sherpa-kokoro/tts.py: compiles, falls back gracefully on non-numeric voices, and uses threads("POPOST_TTS_THREADS")
    const ttsPyPath = resolve(import.meta.dirname, '../../tools/video/tts-sherpa-kokoro/tts.py');
    const pyCheck = execFileSync(
      'python3',
      [
        '-c',
        `
import importlib.util, os, py_compile, sys, tempfile, types
tts_path = sys.argv[1]
py_compile.compile(tts_path, doraise=True)
spec = importlib.util.spec_from_file_location("popost_tts_kokoro", tts_path)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
assert mod.resolve_voice_id("12", {"POPOST_TTS_VOICE": "42"}) == 12
assert mod.resolve_voice_id("0", {"POPOST_TTS_VOICE": "42"}) == 0
assert mod.resolve_voice_id("default", {"POPOST_TTS_VOICE": "42"}) == 42
assert mod.resolve_voice_id("popost:default-female", {"POPOST_TTS_VOICE": "42"}) == 42
assert mod.resolve_voice_id("popost:default-female", {}) == 50
assert mod.resolve_voice_id("default", {"POPOST_TTS_VOICE": "invalid"}) == 50
assert mod.resolve_voice_id("-1", {"POPOST_TTS_VOICE": "42"}) == 42
assert mod.resolve_voice_id("\\u00b2", {"POPOST_TTS_VOICE": "42"}) == 42
recorded = {}
class DummyConfig:
    def __init__(self, **kw):
        self.kw = kw
        recorded["num_threads"] = kw["model"].num_threads
    def validate(self): return True
class DummyModelConfig:
    def __init__(self, **kw): self.num_threads = kw["num_threads"]
class DummyKokoro:
    def __init__(self, **kw): pass
class DummyAudio:
    samples = [0.0, 0.1]
    sample_rate = 24000
class DummyTts:
    def __init__(self, cfg): pass
    def generate(self, text, sid, speed):
        recorded["sid"] = sid
        return DummyAudio()
fake_sherpa = types.SimpleNamespace(
    OfflineTtsConfig=DummyConfig,
    OfflineTtsModelConfig=DummyModelConfig,
    OfflineTtsKokoroModelConfig=DummyKokoro,
    OfflineTts=DummyTts,
)
fake_sf = types.SimpleNamespace(write=lambda *a, **kw: None)
with tempfile.TemporaryDirectory() as d:
    open(os.path.join(d, "model.onnx"), "wb").close()
    txt = os.path.join(d, "in.txt")
    out = os.path.join(d, "out.wav")
    open(txt, "w", encoding="utf-8").write("hello")
    sys.modules["sherpa_onnx"] = fake_sherpa
    sys.modules["soundfile"] = fake_sf
    os.environ["POPOST_TTS_MODEL"] = d
    os.environ["POPOST_TTS_THREADS"] = "1"
    os.environ["POPOST_TTS_VOICE"] = "33"
    sys.argv = [tts_path, txt, out, "popost:default-female", "1.0"]
    assert mod.main() == 0
    assert recorded["num_threads"] == 1
    assert recorded["sid"] == 33
print("ok")
`,
        ttsPyPath,
      ],
      { encoding: 'utf8' },
    );
    expect(pyCheck.trim()).toBe('ok');
  });

  it('[Batch8b] decouples 404 grace counter from outage streak and prevents 0ms outer poll bursts', async () => {
    const dir = makeTempDir();
    const imgReq = join(dir, 'img-req.json');
    const vidReq = join(dir, 'vid-req.json');
    const txtFile = join(dir, 'tts.txt');
    writeFileSync(imgReq, JSON.stringify({ prompt: 'interleaved image', aspect: '1:1' }));
    writeFileSync(vidReq, JSON.stringify({ prompt: 'interleaved video', seconds: 4 }));
    writeFileSync(txtFile, 'Interleaved TTS line');

    // Helper: alternate 404/503 outer rounds (each outer round consumes MAAS_RETRY_MAX_ATTEMPTS=2 inner attempts).
    const makeInterleavedSequence = (pairs: number): number[] => {
      const seq: number[] = [];
      for (let i = 0; i < pairs; i += 1) {
        seq.push(503, 503, 404, 404);
      }
      return seq;
    };

    // 1. Image: 40 x 503 + 40 x 404 (80 outer retries > old shared 60 cap) succeeds on next 200
    const imgOut = join(dir, 'img-interleaved.png');
    const imgSeq = makeInterleavedSequence(40);
    let imgPollIdx = 0;
    const imgNow = 1_000_000;
    const rImgInterleaved = await runGenerator(
      ['image', imgReq, imgOut],
      {
        ...baseEnv,
        MAAS_RETRY_MAX_ATTEMPTS: '2',
        MAAS_RETRY_BASE_DELAY_MS: '1',
        MAAS_404_GRACE_MS: '300000',
        MAAS_POLL_TIMEOUT_MS: '600000',
      },
      {
        nowImpl: () => imgNow,
        sleepImpl: async () => undefined,
        fetchImpl: async (input) => {
          const url = String(input);
          if (url.endsWith('/v1/images/generations')) {
            return jsonResponse({ job_id: 'img-il-1', status: 'processing' });
          }
          const code = imgSeq[imgPollIdx++];
          if (code !== undefined) return new Response(`err ${code}`, { status: code });
          return jsonResponse({
            job_id: 'img-il-1',
            status: 'succeeded',
            images: [{ b64_json: VALID_PNG.toString('base64') }],
          });
        },
      },
    );
    expect(rImgInterleaved.exitCode).toBe(0);
    expect(imgPollIdx).toBe(imgSeq.length + 1);
    expect(Buffer.from(readFileSync(imgOut))).toEqual(VALID_PNG);

    // 2. Video: interleaved 40 x 503 + 40 x 404 succeeds without cross-exhausting
    const vidOut = join(dir, 'vid-interleaved.mp4');
    const vidSeq = makeInterleavedSequence(40);
    let vidPollIdx = 0;
    const vidNow = 2_000_000;
    const rVidInterleaved = await runGenerator(
      ['video', vidReq, vidOut],
      {
        ...baseEnv,
        MAAS_RETRY_MAX_ATTEMPTS: '2',
        MAAS_RETRY_BASE_DELAY_MS: '1',
        MAAS_404_GRACE_MS: '300000',
        MAAS_POLL_TIMEOUT_MS: '600000',
      },
      {
        nowImpl: () => vidNow,
        sleepImpl: async () => undefined,
        fetchImpl: async (input, init) => {
          const url = String(input);
          if (init?.method === 'POST') return jsonResponse({ job_id: 'vid-il-1', status: 'processing' }, 201);
          if (url.endsWith('/v1/videos/generations/vid-il-1')) {
            const code = vidSeq[vidPollIdx++];
            if (code !== undefined) return new Response(`err ${code}`, { status: code });
            return jsonResponse({ job_id: 'vid-il-1', status: 'succeeded', video_url: 'https://cdn.example/il.mp4' });
          }
          return binaryResponse(VALID_MP4, 'video/mp4');
        },
      },
    );
    expect(rVidInterleaved.exitCode).toBe(0);
    expect(vidPollIdx).toBe(vidSeq.length + 1);
    expect(Buffer.from(readFileSync(vidOut))).toEqual(VALID_MP4);

    // 3. Video: independent backoff exponents (503 -> 404 -> 503 -> 404 -> 200)
    const vidBackoffOut = join(dir, 'vid-backoff.mp4');
    const vidBackoffSeq = [503, 503, 404, 404, 503, 503, 404, 404];
    let vidBoIdx = 0;
    const vidBoDelays: number[] = [];
    const rVidBo = await runGenerator(
      ['video', vidReq, vidBackoffOut],
      {
        ...baseEnv,
        MAAS_RETRY_MAX_ATTEMPTS: '2',
        MAAS_RETRY_BASE_DELAY_MS: '100',
        MAAS_404_GRACE_MS: '300000',
        MAAS_POLL_TIMEOUT_MS: '600000',
      },
      {
        nowImpl: () => 3_000_000,
        sleepImpl: async (ms) => {
          // Outer delays occur between pairs (after 2 inner attempts where inner delay is 100ms).
          vidBoDelays.push(ms);
        },
        fetchImpl: async (input, init) => {
          const url = String(input);
          if (init?.method === 'POST') return jsonResponse({ job_id: 'vid-bo-1', status: 'processing' }, 201);
          if (url.endsWith('/v1/videos/generations/vid-bo-1')) {
            const code = vidBackoffSeq[vidBoIdx++];
            if (code !== undefined) return new Response(`err ${code}`, { status: code });
            return jsonResponse({ job_id: 'vid-bo-1', status: 'succeeded', video_url: 'https://cdn.example/bo.mp4' });
          }
          return binaryResponse(VALID_MP4, 'video/mp4');
        },
      },
    );
    expect(rVidBo.exitCode).toBe(0);
    // Delays alternate: [inner 100, outer 503#1, inner 100, outer 404#1, inner 100, outer 503#2, inner 100, outer 404#2]
    expect(vidBoDelays).toHaveLength(8);
    expect(vidBoDelays[1]).toBeGreaterThanOrEqual(100);
    expect(vidBoDelays[1]).toBeLessThanOrEqual(125);
    expect(vidBoDelays[3]).toBeGreaterThanOrEqual(100);
    expect(vidBoDelays[3]).toBeLessThanOrEqual(125);
    expect(vidBoDelays[5]).toBeGreaterThanOrEqual(200);
    expect(vidBoDelays[5]).toBeLessThanOrEqual(250);
    expect(vidBoDelays[7]).toBeGreaterThanOrEqual(200);
    expect(vidBoDelays[7]).toBeLessThanOrEqual(250);

    // 4. Video: 404 grace cap is enforced independently at 60 outer retries (61 polls) when clock does not advance
    const vidCapOut = join(dir, 'vid-404-cap.mp4');
    let vidCapPolls = 0;
    const vidCapDelays: number[] = [];
    const rVidCap = await runGenerator(
      ['video', vidReq, vidCapOut],
      {
        ...baseEnv,
        MAAS_POLL_INTERVAL_MS: '5000',
        MAAS_RETRY_MAX_ATTEMPTS: '1',
        MAAS_RETRY_BASE_DELAY_MS: '0',
        MAAS_404_GRACE_MS: '30000',
        MAAS_POLL_TIMEOUT_MS: '600000',
      },
      {
        nowImpl: () => 4_000_000,
        sleepImpl: async (ms) => {
          vidCapDelays.push(ms);
        },
        fetchImpl: async (_input, init) => {
          if (init?.method === 'POST') return jsonResponse({ job_id: 'vid-cap-1', status: 'processing' }, 201);
          vidCapPolls += 1;
          return new Response('not visible', { status: 404 });
        },
      },
    );
    expect(rVidCap.exitCode).toBe(1);
    expect(JSON.parse(rVidCap.stdout).error).toMatchObject({ code: 'JOB_NOT_FOUND', retryable: true });
    expect(vidCapPolls).toBe(61);
    expect(vidCapDelays).toHaveLength(60);
    // MAAS_RETRY_BASE_DELAY_MS=0 must still back off instead of bursting at 0ms
    expect(vidCapDelays[0]).toBeGreaterThanOrEqual(500);
    expect(vidCapDelays.every((ms) => ms > 0)).toBe(true);
    expect(existsSync(`${vidCapOut}.maas-job.json`)).toBe(true);

    // 5. TTS: interleaved 40 x 503 + 40 x 404 succeeds, and independent 404 cap enforces 61 polls with non-zero backoff when base=0
    const ttsOut = join(dir, 'tts-interleaved.wav');
    const ttsSeq = makeInterleavedSequence(40);
    let ttsPollIdx = 0;
    const rTtsInterleaved = await runTts(
      [txtFile, ttsOut],
      {
        ...baseEnv,
        MAAS_TTS_MODEL: 'tts-b8b',
        MAAS_RETRY_MAX_ATTEMPTS: '2',
        MAAS_RETRY_BASE_DELAY_MS: '1',
        MAAS_404_GRACE_MS: '300000',
        MAAS_POLL_TIMEOUT_MS: '600000',
      },
      {
        nowImpl: () => 5_000_000,
        sleepImpl: async () => undefined,
        fetchImpl: async (input) => {
          const url = String(input);
          if (url.endsWith('/v1/audio/speech')) return jsonResponse({ id: 'tts-il-1', status: 'processing' });
          if (url.endsWith('/v1/audio/jobs/tts-il-1')) {
            const code = ttsSeq[ttsPollIdx++];
            if (code !== undefined) return new Response(`err ${code}`, { status: code });
            return jsonResponse({ id: 'tts-il-1', status: 'succeeded' });
          }
          return binaryResponse(VALID_WAV, 'audio/wav');
        },
      },
    );
    expect(rTtsInterleaved.exitCode).toBe(0);
    expect(ttsPollIdx).toBe(ttsSeq.length + 1);
    expect(Buffer.from(readFileSync(ttsOut))).toEqual(VALID_WAV);

    const ttsBackoffOut = join(dir, 'tts-backoff.wav');
    const ttsBoSeq = [503, 503, 404, 404, 503, 503, 404, 404];
    let ttsBoIdx = 0;
    const ttsBoDelays: number[] = [];
    const rTtsBo = await runTts(
      [txtFile, ttsBackoffOut],
      {
        ...baseEnv,
        MAAS_TTS_MODEL: 'tts-b8b',
        MAAS_RETRY_MAX_ATTEMPTS: '2',
        MAAS_RETRY_BASE_DELAY_MS: '100',
        MAAS_404_GRACE_MS: '300000',
        MAAS_POLL_TIMEOUT_MS: '600000',
      },
      {
        nowImpl: () => 5_500_000,
        sleepImpl: async (ms) => {
          ttsBoDelays.push(ms);
        },
        fetchImpl: async (input) => {
          const url = String(input);
          if (url.endsWith('/v1/audio/speech')) return jsonResponse({ id: 'tts-bo-1', status: 'processing' });
          if (url.endsWith('/v1/audio/jobs/tts-bo-1')) {
            const code = ttsBoSeq[ttsBoIdx++];
            if (code !== undefined) return new Response(`err ${code}`, { status: code });
            return jsonResponse({ id: 'tts-bo-1', status: 'succeeded' });
          }
          return binaryResponse(VALID_WAV, 'audio/wav');
        },
      },
    );
    expect(rTtsBo.exitCode).toBe(0);
    expect(ttsBoDelays).toHaveLength(8);
    expect(ttsBoDelays[1]).toBeGreaterThanOrEqual(100);
    expect(ttsBoDelays[1]).toBeLessThanOrEqual(125);
    expect(ttsBoDelays[3]).toBeGreaterThanOrEqual(100);
    expect(ttsBoDelays[3]).toBeLessThanOrEqual(125);
    expect(ttsBoDelays[5]).toBeGreaterThanOrEqual(200);
    expect(ttsBoDelays[5]).toBeLessThanOrEqual(250);
    expect(ttsBoDelays[7]).toBeGreaterThanOrEqual(200);
    expect(ttsBoDelays[7]).toBeLessThanOrEqual(250);

    const ttsCapOut = join(dir, 'tts-404-cap.wav');
    let ttsCapPolls = 0;
    const ttsCapDelays: number[] = [];
    const rTtsCap = await runTts(
      [txtFile, ttsCapOut],
      {
        ...baseEnv,
        MAAS_TTS_MODEL: 'tts-b8b',
        MAAS_POLL_INTERVAL_MS: '1500',
        MAAS_RETRY_MAX_ATTEMPTS: '1',
        MAAS_RETRY_BASE_DELAY_MS: '0',
        MAAS_404_GRACE_MS: '30000',
        MAAS_POLL_TIMEOUT_MS: '600000',
      },
      {
        nowImpl: () => 6_000_000,
        sleepImpl: async (ms) => {
          ttsCapDelays.push(ms);
        },
        fetchImpl: async (_input, init) => {
          if (init?.method === 'POST') return jsonResponse({ id: 'tts-cap-1', status: 'processing' });
          ttsCapPolls += 1;
          return new Response('not visible', { status: 404 });
        },
      },
    );
    expect(rTtsCap.exitCode).toBe(1);
    expect(rTtsCap.stderr).toContain('not yet visible');
    expect(ttsCapPolls).toBe(61);
    expect(ttsCapDelays).toHaveLength(60);
    expect(ttsCapDelays[0]).toBeGreaterThanOrEqual(500);
    expect(ttsCapDelays.every((ms) => ms > 0)).toBe(true);
    expect(existsSync(`${ttsCapOut}.maas-job.json`)).toBe(true);
  });
});
