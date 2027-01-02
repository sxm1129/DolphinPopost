import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(import.meta.dirname, '../../../..');
const GEN_SCRIPT = join(REPO_ROOT, 'skills/popost/tools/video/gen-openai-compatible/gen.mjs');
const TTS_SCRIPT = join(REPO_ROOT, 'skills/popost/tools/video/tts-openai-compatible/tts.mjs');

const FAKE_API_KEY = 'sk-test-fake-snippet-secret-9876543210';
const SUGGESTION_ZH = '请调整时长到 5-10 秒并移除冲突的参考图参数后再试';
const DOC_URL = 'https://docs.example.test/errors/param-invalid';

function buildParamInvalidBody(): string {
  const padding = 'invalid request parameter detail '.repeat(13); // >420 chars before metadata
  const payload = JSON.stringify({
    error: {
      code: 'PARAM_INVALID',
      message: `${padding}echo=${FAKE_API_KEY}`,
    },
    metadata: {
      suggestion_zh: SUGGESTION_ZH,
      billing_impact: 'released',
      doc_url: DOC_URL,
    },
  });
  expect(payload.length).toBeGreaterThan(450);
  expect(payload.length).toBeLessThan(1000);
  expect(payload.indexOf(SUGGESTION_ZH)).toBeGreaterThan(400);
  return payload;
}

function buildTerminalFailedError(): Record<string, unknown> {
  const padding = 'upstream task rejected detail '.repeat(14); // >420 chars before metadata
  return {
    code: 'PARAM_INVALID',
    message: `${padding}token=${FAKE_API_KEY}`,
    metadata: {
      suggestion_zh: SUGGESTION_ZH,
      billing_impact: 'released',
      doc_url: DOC_URL,
    },
  };
}

function spawnNode(
  script: string,
  args: string[],
  envOverrides: Record<string, string>,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [script, ...args], {
      env: { ...process.env, ...envOverrides },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', rejectPromise);
    child.on('close', (code) => {
      resolvePromise({ code, stdout, stderr });
    });
  });
}

describe('gen.mjs and tts.mjs error snippet preservation and secret redaction', () => {
  let workDir = '';
  let server: Server;
  let baseUrl = '';
  let handler: (req: IncomingMessage, res: ServerResponse) => void = (_req, res) => {
    res.writeHead(404).end();
  };

  beforeAll(async () => {
    workDir = mkdtempSync(join(tmpdir(), 'popost-gen-snippet-'));
    server = createServer((req, res) => {
      handler(req, res);
    });
    await new Promise<void>((resolvePromise) => {
      server.listen(0, '127.0.0.1', () => resolvePromise());
    });
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolvePromise) => {
      server.close(() => resolvePromise());
    });
    if (workDir) rmSync(workDir, { recursive: true, force: true });
  });

  it('preserves >450-char 400 PARAM_INVALID metadata and redacts API key for video submit', async () => {
    const body = buildParamInvalidBody();
    handler = (_req, res) => {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(body);
    };

    const reqFile = join(workDir, 'video-400.json');
    const outFile = join(workDir, 'video-400.mp4');
    writeFileSync(reqFile, JSON.stringify({ prompt: 'test prompt', duration: 5, ratio: '9:16' }));

    const result = await spawnNode(GEN_SCRIPT, ['video', reqFile, outFile], {
      MAAS_BASE_URL: baseUrl,
      MAAS_API_KEY: FAKE_API_KEY,
      MAAS_VIDEO_MODEL: 'test-video-model',
    });

    expect(result.code).toBe(1);
    const parsed = JSON.parse(result.stdout) as { error: { code: string; retryable: boolean; reason: string } };
    expect(parsed.error.code).toBe('HTTP_400');
    expect(parsed.error.retryable).toBe(false);
    for (const output of [parsed.error.reason, result.stderr]) {
      expect(output).toContain(SUGGESTION_ZH);
      expect(output).toContain('"billing_impact":"released"');
      expect(output).toContain(DOC_URL);
      expect(output).toContain('[REDACTED]');
      expect(output).not.toContain(FAKE_API_KEY);
    }
    expect(existsSync(`${outFile}.maas-job.json`)).toBe(false);
  });

  it('preserves >450-char 400 PARAM_INVALID metadata and redacts API key for image submit', async () => {
    const body = buildParamInvalidBody();
    handler = (_req, res) => {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(body);
    };

    const reqFile = join(workDir, 'image-400.json');
    const outFile = join(workDir, 'image-400.png');
    writeFileSync(reqFile, JSON.stringify({ prompt: 'test image', ratio: '9:16' }));

    const result = await spawnNode(GEN_SCRIPT, ['image', reqFile, outFile], {
      MAAS_BASE_URL: baseUrl,
      MAAS_API_KEY: FAKE_API_KEY,
      MAAS_IMAGE_MODEL: 'test-image-model',
    });

    expect(result.code).toBe(1);
    const parsed = JSON.parse(result.stdout) as { error: { code: string; retryable: boolean; reason: string } };
    expect(parsed.error.code).toBe('HTTP_400');
    expect(parsed.error.retryable).toBe(false);
    expect(parsed.error.reason).toContain(SUGGESTION_ZH);
    expect(parsed.error.reason).toContain('"billing_impact":"released"');
    expect(parsed.error.reason).toContain(DOC_URL);
    expect(parsed.error.reason).toContain('[REDACTED]');
    expect(parsed.error.reason).not.toContain(FAKE_API_KEY);
  });

  it('keeps OUTCOME_UNKNOWN and sentinel on ambiguous 500 video submit while preserving metadata and redacting key', async () => {
    const body = buildParamInvalidBody();
    handler = (_req, res) => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(body);
    };

    const reqFile = join(workDir, 'video-500.json');
    const outFile = join(workDir, 'video-500.mp4');
    writeFileSync(reqFile, JSON.stringify({ prompt: 'test ambiguous', duration: 5, ratio: '9:16' }));

    const result = await spawnNode(GEN_SCRIPT, ['video', reqFile, outFile], {
      MAAS_BASE_URL: baseUrl,
      MAAS_API_KEY: FAKE_API_KEY,
      MAAS_VIDEO_MODEL: 'test-video-model',
    });

    expect(result.code).toBe(1);
    const parsed = JSON.parse(result.stdout) as { error: { code: string; retryable: boolean; reason: string } };
    expect(parsed.error.code).toBe('OUTCOME_UNKNOWN');
    expect(parsed.error.retryable).toBe(false);
    expect(parsed.error.reason).toContain(SUGGESTION_ZH);
    expect(parsed.error.reason).toContain('"billing_impact":"released"');
    expect(parsed.error.reason).toContain(DOC_URL);
    expect(parsed.error.reason).not.toContain(FAKE_API_KEY);
    expect(existsSync(`${outFile}.maas-job.json`)).toBe(true);
  });

  it('preserves >450-char metadata on video job terminal failure and redacts API key', async () => {
    const errObj = buildTerminalFailedError();
    handler = (req, res) => {
      if (req.method === 'POST' && req.url === '/v1/videos/generations') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: 'vid-job-1', status: 'queued' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'vid-job-1', status: 'failed', error: errObj }));
    };

    const reqFile = join(workDir, 'video-job-fail.json');
    const outFile = join(workDir, 'video-job-fail.mp4');
    writeFileSync(reqFile, JSON.stringify({ prompt: 'test poll fail', duration: 5, ratio: '9:16' }));

    const result = await spawnNode(GEN_SCRIPT, ['video', reqFile, outFile], {
      MAAS_BASE_URL: baseUrl,
      MAAS_API_KEY: FAKE_API_KEY,
      MAAS_VIDEO_MODEL: 'test-video-model',
      MAAS_POLL_INTERVAL_MS: '10',
    });

    expect(result.code).toBe(1);
    const parsed = JSON.parse(result.stdout) as { error: { code: string; reason: string } };
    expect(parsed.error.code).toBe('VIDEO_FAILED');
    expect(parsed.error.reason).toContain(SUGGESTION_ZH);
    expect(parsed.error.reason).toContain('"billing_impact":"released"');
    expect(parsed.error.reason).toContain(DOC_URL);
    expect(parsed.error.reason).toContain('[REDACTED]');
    expect(parsed.error.reason).not.toContain(FAKE_API_KEY);
  });

  it('preserves >450-char 400 PARAM_INVALID metadata and redacts API key for TTS submit', async () => {
    const body = buildParamInvalidBody();
    handler = (_req, res) => {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(body);
    };

    const textFile = join(workDir, 'tts-400.txt');
    const outFile = join(workDir, 'tts-400.wav');
    writeFileSync(textFile, '你好，这是一段测试语音。');

    const result = await spawnNode(TTS_SCRIPT, [textFile, outFile], {
      MAAS_BASE_URL: baseUrl,
      MAAS_API_KEY: FAKE_API_KEY,
      MAAS_TTS_MODEL: 'test-tts-model',
    });

    expect(result.code).toBe(1);
    expect(result.stderr).toContain('TTS failed HTTP 400:');
    expect(result.stderr).toContain(SUGGESTION_ZH);
    expect(result.stderr).toContain('"billing_impact":"released"');
    expect(result.stderr).toContain(DOC_URL);
    expect(result.stderr).toContain('[REDACTED]');
    expect(result.stderr).not.toContain(FAKE_API_KEY);
    expect(existsSync(`${outFile}.maas-job.json`)).toBe(false);
  });

  it('preserves >450-char metadata on TTS job terminal failure and redacts API key', async () => {
    const errObj = buildTerminalFailedError();
    handler = (req, res) => {
      if (req.method === 'POST' && req.url === '/v1/audio/speech') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: 'tts-job-1', status: 'processing' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'tts-job-1', status: 'failed', error: errObj }));
    };

    const textFile = join(workDir, 'tts-job-fail.txt');
    const outFile = join(workDir, 'tts-job-fail.wav');
    writeFileSync(textFile, '测试异步失败元数据保留。');

    const result = await spawnNode(TTS_SCRIPT, [textFile, outFile], {
      MAAS_BASE_URL: baseUrl,
      MAAS_API_KEY: FAKE_API_KEY,
      MAAS_TTS_MODEL: 'test-tts-model',
      MAAS_POLL_INTERVAL_MS: '10',
    });

    expect(result.code).toBe(1);
    expect(result.stderr).toContain('TTS job tts-job-1 failed:');
    expect(result.stderr).toContain(SUGGESTION_ZH);
    expect(result.stderr).toContain('"billing_impact":"released"');
    expect(result.stderr).toContain(DOC_URL);
    expect(result.stderr).toContain('[REDACTED]');
    expect(result.stderr).not.toContain(FAKE_API_KEY);
  });

  it('keeps secret redacted even when straddling the 1000-char snippet boundary', async () => {
    const prefix = 'x'.repeat(985);
    const body = JSON.stringify({ error: { message: `${prefix}${FAKE_API_KEY}tail` } });
    handler = (_req, res) => {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(body);
    };

    const reqFile = join(workDir, 'video-straddle.json');
    const outFile = join(workDir, 'video-straddle.mp4');
    writeFileSync(reqFile, JSON.stringify({ prompt: 'test straddle', duration: 5, ratio: '9:16' }));

    const result = await spawnNode(GEN_SCRIPT, ['video', reqFile, outFile], {
      MAAS_BASE_URL: baseUrl,
      MAAS_API_KEY: FAKE_API_KEY,
      MAAS_VIDEO_MODEL: 'test-video-model',
    });

    expect(result.code).toBe(1);
    expect(result.stderr).not.toContain(FAKE_API_KEY);
    expect(result.stderr).not.toContain(FAKE_API_KEY.slice(0, 12));
  });
});
