import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runGenerator } from '../../tools/video/gen-openai-compatible/gen.mjs';
import { runTts } from '../../tools/video/tts-openai-compatible/tts.mjs';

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

    const b64Fetch: typeof fetch = async () =>
      jsonResponse({ data: [{ b64_json: Buffer.from('PNGDATA').toString('base64') }] });
    const ok = await runGenerator(['image', reqFile, outFile], baseEnv, { fetchImpl: b64Fetch });
    expect(ok.exitCode).toBe(0);
    expect(readFileSync(outFile, 'utf8')).toBe('PNGDATA');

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

    // 1. Poll 404 removes stale job file
    const fetch404: typeof fetch = async (_input, init) => {
      if (init?.method === 'POST') return jsonResponse({ job_id: 'vid-expired', status: 'processing' }, 201);
      return new Response('job not found', { status: 404 });
    };
    const r404 = await runGenerator(['video', reqFile, outFile], { ...baseEnv, POPOST_GEN_NO_WAIT: '1' }, { fetchImpl: fetch404 });
    expect(r404.exitCode).toBe(1);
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

    // 3. Non-JSON 200 poll response returns BAD_RESPONSE
    const fetchBadJson: typeof fetch = async (_input, init) => {
      if (init?.method === 'POST') return jsonResponse({ job_id: 'vid-badjson', status: 'processing' }, 201);
      return new Response('<html>gateway</html>', { status: 200 });
    };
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
    expect(lastSubmitBody).not.toBeNull();
    expect(lastSubmitBody?.['generate_audio']).toBe(false);
    expect(lastSubmitBody?.['ratio']).toBe('9:16');
    expect(lastSubmitBody?.['first_frame_image']).toMatch(/^data:image\/png;base64,/);
    expect(lastSubmitBody?.['last_frame_image']).toMatch(/^data:image\/png;base64,/);

    const second = await runGenerator(['video', reqFile, outFile], { ...baseEnv, POPOST_GEN_NO_WAIT: '1' }, { fetchImpl });
    expect(second.exitCode).toBe(0);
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
  });
});
