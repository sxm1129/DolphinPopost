import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { writeAtomic } from '../../src/core/util';
import { deviceLocation } from '../../src/device-login';
import { createTestRuntime } from '../../src/testing/memory';
import { draftAudioFilter } from '../../src/video/draft/export';
import { acquireJobLock, runGenerator } from '../../tools/video/gen-openai-compatible/gen.mjs';
import { runTts } from '../../tools/video/tts-openai-compatible/tts.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '../../../..');
const GEN_SCRIPT = join(REPO_ROOT, 'skills/popost/tools/video/gen-openai-compatible/gen.mjs');
const TTS_SCRIPT = join(REPO_ROOT, 'skills/popost/tools/video/tts-openai-compatible/tts.mjs');

const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

function makeWav(sizeBytes: number): Buffer {
  const buf = Buffer.alloc(Math.max(44, sizeBytes));
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(buf.length - 8, 4);
  buf.write('WAVEfmt ', 8, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(8000, 24);
  buf.writeUInt32LE(16000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(buf.length - 44, 40);
  return buf;
}

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const dirs: string[] = [];
function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'popost-r2-skill-tools-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('Round 2 skill tools regressions', () => {
  it('[SKL-P1-08] tts.mjs allows >2MB inline base64 audio on async poll via b64EnvelopeMaxBytes', async () => {
    const dir = makeDir();
    const txt = join(dir, 'line.txt');
    const out = join(dir, 'big.wav');
    writeFileSync(txt, 'Large inline poll response');
    const largeWav = makeWav(2 * 1024 * 1024 + 1024); // > 2MB raw -> ~2.7MB base64 JSON

    const res = await runTts(
      [txt, out],
      {
        MAAS_BASE_URL: 'https://maas.example.test',
        MAAS_API_KEY: 'sk-r2-tts-big',
        MAAS_TTS_MODEL: 'tts-big',
        MAAS_POLL_INTERVAL_MS: '1',
        MAAS_POLL_TIMEOUT_MS: '5000',
        MAAS_RETRY_MAX_ATTEMPTS: '1',
        MAAS_MAX_JSON_BYTES: '2097152',
      },
      {
        fetchImpl: async (url) => {
          if (String(url).includes('/v1/audio/speech')) {
            return jsonResponse({ id: 'tts-big-1', status: 'processing' });
          }
          return jsonResponse({
            id: 'tts-big-1',
            status: 'succeeded',
            data: [{ b64_json: largeWav.toString('base64') }],
          });
        },
        sleepImpl: async () => undefined,
      },
    );

    expect(res.exitCode).toBe(0);
    expect(readFileSync(out).length).toBe(largeWav.length);
    expect(existsSync(`${out}.maas-job.json`)).toBe(false);
  });

  it('[SKL-P1-08] tts.mjs includes OUTCOME_UNKNOWN and jobFile on post-receipt failures', async () => {
    const dir = makeDir();
    const txt = join(dir, 'line.txt');
    writeFileSync(txt, 'Post receipt failure');
    const baseEnv = {
      MAAS_BASE_URL: 'https://maas.example.test',
      MAAS_API_KEY: 'sk-r2-tts-secret',
      MAAS_TTS_MODEL: 'tts-1',
      MAAS_POLL_INTERVAL_MS: '10',
      MAAS_POLL_TIMEOUT_MS: '50',
      MAAS_RETRY_MAX_ATTEMPTS: '1',
      MAAS_RETRY_BASE_DELAY_MS: '0',
    };

    // 1. Non-transient poll HTTP error
    const out401 = join(dir, 'poll401.wav');
    const r401 = await runTts([txt, out401], baseEnv, {
      fetchImpl: async (url) =>
        String(url).includes('/v1/audio/speech')
          ? jsonResponse({ id: 'tts-401', status: 'processing' })
          : new Response('denied sk-r2-tts-secret', { status: 401 }),
      sleepImpl: async () => undefined,
    });
    expect(r401.exitCode).toBe(1);
    expect(r401.stderr).toContain('OUTCOME_UNKNOWN');
    expect(r401.stderr).toContain(`${out401}.maas-job.json`);
    expect(r401.stderr).not.toContain('sk-r2-tts-secret');
    expect(existsSync(`${out401}.maas-job.json`)).toBe(true);

    // 2. Thrown poll error lands in catch block
    const outThrow = join(dir, 'pollthrow.wav');
    const rThrow = await runTts([txt, outThrow], baseEnv, {
      fetchImpl: async (url) => {
        if (String(url).includes('/v1/audio/speech')) {
          return jsonResponse({ id: 'tts-throw', status: 'processing' });
        }
        throw new Error('socket reset sk-r2-tts-secret');
      },
      sleepImpl: async () => undefined,
    });
    expect(rThrow.exitCode).toBe(1);
    expect(rThrow.stderr).toContain('OUTCOME_UNKNOWN');
    expect(rThrow.stderr).toContain(`${outThrow}.maas-job.json`);
    expect(rThrow.stderr).not.toContain('sk-r2-tts-secret');
    expect(existsSync(`${outThrow}.maas-job.json`)).toBe(true);
  });

  it('[SKL-P1-08] poll loops use < deadline so exact timeout boundary does not fire an extra poll', async () => {
    const dir = makeDir();
    const txt = join(dir, 'line.txt');
    const imgReq = join(dir, 'img.json');
    const vidReq = join(dir, 'vid.json');
    writeFileSync(txt, 'Boundary');
    writeFileSync(imgReq, JSON.stringify({ prompt: 'a cat', aspect: '1:1' }));
    writeFileSync(vidReq, JSON.stringify({ prompt: 'zoom', aspect: '16:9', seconds: 4 }));

    const env = {
      MAAS_BASE_URL: 'https://maas.example.test',
      MAAS_API_KEY: 'sk-r2-deadline',
      MAAS_TTS_MODEL: 'tts-1',
      MAAS_IMAGE_MODEL: 'img-1',
      MAAS_VIDEO_MODEL: 'vid-1',
      MAAS_POLL_INTERVAL_MS: '50',
      MAAS_POLL_TIMEOUT_MS: '50',
      MAAS_RETRY_MAX_ATTEMPTS: '1',
      MAAS_RETRY_BASE_DELAY_MS: '0',
    };

    // TTS
    let ttsNow = 1000;
    let ttsPolls = 0;
    const ttsRes = await runTts([txt, join(dir, 'd.wav')], env, {
      nowImpl: () => ttsNow,
      sleepImpl: async (ms) => { ttsNow += ms; },
      fetchImpl: async (url) => {
        if (String(url).includes('/v1/audio/speech')) return jsonResponse({ id: 't1', status: 'processing' });
        ttsPolls += 1;
        return jsonResponse({ id: 't1', status: 'processing' });
      },
    });
    expect(ttsRes.exitCode).toBe(1);
    expect(ttsPolls).toBe(1);
    expect(ttsRes.stderr).toContain('timed out');
    expect(ttsRes.stderr).toContain('OUTCOME_UNKNOWN');

    // Image
    let imgNow = 2000;
    let imgPolls = 0;
    const imgRes = await runGenerator(['image', imgReq, join(dir, 'd.png')], env, {
      nowImpl: () => imgNow,
      sleepImpl: async (ms) => { imgNow += ms; },
      fetchImpl: async (url) => {
        if (String(url).includes('/v1/images/generations')) return jsonResponse({ id: 'i1', status: 'processing' });
        imgPolls += 1;
        return jsonResponse({ id: 'i1', status: 'processing' });
      },
    });
    expect(imgRes.exitCode).toBe(1);
    expect(imgPolls).toBe(1);
    expect(JSON.parse(imgRes.stdout).error.code).toBe('TIMEOUT');

    // Video
    let vidNow = 3000;
    let vidPolls = 0;
    const vidRes = await runGenerator(['video', vidReq, join(dir, 'd.mp4')], env, {
      nowImpl: () => vidNow,
      sleepImpl: async (ms) => { vidNow += ms; },
      fetchImpl: async (url, init) => {
        if (init?.method === 'POST' && String(url).includes('/v1/videos/generations')) {
          return jsonResponse({ id: 'v1', status: 'processing' });
        }
        vidPolls += 1;
        return jsonResponse({ id: 'v1', status: 'processing' });
      },
    });
    expect(vidRes.exitCode).toBe(1);
    expect(vidPolls).toBe(1);
    expect(JSON.parse(vidRes.stdout).error.code).toBe('TIMEOUT');
  });

  it('[SKL-P2-05] gen.mjs image branch honors resumeOnly: true without submitting a paid job', async () => {
    const dir = makeDir();
    const reqPath = join(dir, 'img-resume.json');
    const outPath = join(dir, 'img-resume.png');
    writeFileSync(reqPath, JSON.stringify({ prompt: 'paid image', aspect: '1:1', resumeOnly: true }));

    let calls: string[] = [];
    const env = {
      MAAS_BASE_URL: 'https://maas.example.test',
      MAAS_API_KEY: 'sk-r2-resume',
      MAAS_IMAGE_MODEL: 'img-1',
      MAAS_POLL_INTERVAL_MS: '1',
      MAAS_POLL_TIMEOUT_MS: '5000',
    };
    const missing = await runGenerator(['image', reqPath, outPath], env, {
      fetchImpl: async (url, init) => {
        calls.push(`${init?.method ?? 'GET'} ${String(url)}`);
        return jsonResponse({ data: [{ b64_json: PNG_BYTES.toString('base64') }] });
      },
    });
    expect(missing.exitCode).toBe(1);
    expect(JSON.parse(missing.stdout).error).toMatchObject({ code: 'JOB_NOT_FOUND', retryable: false });
    expect(calls).toEqual([]);

    // Now submit once without resumeOnly, then resume via resumeOnly: true
    calls = [];
    writeFileSync(reqPath, JSON.stringify({ prompt: 'paid image', aspect: '1:1' }));
    const first = await runGenerator(['image', reqPath, outPath], { ...env, POPOST_GEN_NO_WAIT: '1' }, {
      fetchImpl: async (url, init) => {
        calls.push(`${init?.method ?? 'GET'} ${new URL(String(url)).pathname}`);
        return jsonResponse({ id: 'img-job-9', status: 'processing' });
      },
    });
    expect(first.exitCode).toBe(4);
    writeFileSync(reqPath, JSON.stringify({ prompt: 'paid image', aspect: '1:1', resumeOnly: true }));
    const resumed = await runGenerator(['image', reqPath, outPath], env, {
      fetchImpl: async (url, init) => {
        calls.push(`${init?.method ?? 'GET'} ${new URL(String(url)).pathname}`);
        return jsonResponse({ id: 'img-job-9', status: 'succeeded', data: [{ b64_json: PNG_BYTES.toString('base64') }] });
      },
    });
    expect(resumed.exitCode).toBe(0);
    expect(readFileSync(outPath)).toEqual(PNG_BYTES);
    expect(calls).toEqual(['POST /v1/images/generations', 'GET /v1/images/jobs/img-job-9']);
  });

  it('[SKL-P2-05] gen.mjs and tts.mjs drain large piped output cleanly via process.exitCode', async () => {
    const dir = makeDir();
    const bigDetail = 'x'.repeat(250_000);
    const server = createServer((req, res) => {
      if (req.url === '/v1/audio/speech') {
        res.writeHead(400, { 'content-type': 'text/plain' });
        res.end(bigDetail);
        return;
      }
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: bigDetail } }));
    });
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()));
    try {
      const { port } = server.address() as AddressInfo;
      const reqFile = join(dir, 'img.json');
      const txtFile = join(dir, 'tts.txt');
      writeFileSync(reqFile, JSON.stringify({ prompt: 'test', aspect: '1:1' }));
      writeFileSync(txtFile, 'test');

      const spawnBackpressured = (script: string, args: string[], env: Record<string, string>) =>
        new Promise<{ code: number | null; stdout: string; stderr: string }>((resolveProc, rejectProc) => {
          const child = spawn(process.execPath, [script, ...args], {
            env: { ...process.env, ...env },
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          let stdout = '';
          let stderr = '';
          // Delay reading slightly to ensure piped stdout/stderr must drain rather than truncate on exit().
          setTimeout(() => {
            child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
            child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
          }, 25);
          child.on('error', rejectProc);
          child.on('close', (code) => resolveProc({ code, stdout, stderr }));
        });

      const genRes = await spawnBackpressured(GEN_SCRIPT, ['image', reqFile, join(dir, 'out.png')], {
        MAAS_BASE_URL: `http://127.0.0.1:${port}`,
        MAAS_API_KEY: 'sk-r2-pipe',
        MAAS_IMAGE_MODEL: 'img-1',
      });
      expect(genRes.code).toBe(1);
      expect(JSON.parse(genRes.stdout).error.code).toBe('HTTP_400');

      const ttsRes = await spawnBackpressured(TTS_SCRIPT, [txtFile, join(dir, 'out.wav')], {
        MAAS_BASE_URL: `http://127.0.0.1:${port}`,
        MAAS_API_KEY: 'sk-r2-pipe',
        MAAS_TTS_MODEL: 'tts-1',
      });
      expect(ttsRes.code).toBe(1);
      expect(ttsRes.stderr).toContain('TTS failed HTTP 400:');
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  });

  it('[SKL-P2-02] acquireJobLock release() respects .reclaim mutex and owner token', () => {
    const dir = makeDir();
    const lockPath = join(dir, 'job.maas-job.json.lock');
    const reclaimPath = `${lockPath}.reclaim`;

    // 1. If .reclaim is actively held, release() refuses to unlink lockPath
    const rel1 = acquireJobLock(lockPath, { heartbeat: false });
    const origLock = readFileSync(lockPath, 'utf8');
    writeFileSync(reclaimPath, JSON.stringify({ pid: process.pid, token: 'active-reclaim', createdAt: Date.now() }));
    rel1();
    expect(existsSync(lockPath)).toBe(true);
    expect(readFileSync(lockPath, 'utf8')).toBe(origLock);
    rmSync(reclaimPath, { force: true });
    rmSync(lockPath, { force: true });

    // 2. If lockPath was replaced by another owner token, stale release() keeps the new lock and clears .reclaim
    const relOld = acquireJobLock(lockPath, { heartbeat: false });
    const newOwnerContent = JSON.stringify({ pid: process.pid, token: 'new-owner-token', createdAt: Date.now() });
    writeFileSync(lockPath, newOwnerContent);
    relOld();
    expect(existsSync(lockPath)).toBe(true);
    expect(readFileSync(lockPath, 'utf8')).toBe(newOwnerContent);
    expect(existsSync(reclaimPath)).toBe(false);
    rmSync(lockPath, { force: true });

    // 3. Normal release removes lockPath and leaves no .reclaim behind
    const relOk = acquireJobLock(lockPath, { heartbeat: false });
    relOk();
    expect(existsSync(lockPath)).toBe(false);
    expect(existsSync(reclaimPath)).toBe(false);
  });

  it('[R5 P2-4] acquireJobLock release() waits past 40ms .reclaim contention and clears stale .reclaim', async () => {
    const dir = makeDir();
    const lockPath = join(dir, 'contended.maas-job.json.lock');
    const reclaimPath = `${lockPath}.reclaim`;

    // 1. Transient .reclaim held by another process for 80ms (> 25ms & > 40ms): release() waits and unlinks lockPath
    const relWait = acquireJobLock(lockPath, { heartbeat: false });
    const holder = spawn(
      process.execPath,
      [
        '-e',
        `const fs = require('node:fs');
         const p = ${JSON.stringify(reclaimPath)};
         fs.writeFileSync(p, JSON.stringify({ pid: process.pid, token: 'transient-reclaim', createdAt: Date.now() }));
         process.stdout.write('ready\\n');
         setTimeout(() => { try { fs.unlinkSync(p); } catch {} }, 80);`,
      ],
      { stdio: ['ignore', 'pipe', 'inherit'] },
    );
    await new Promise<void>((resolveReady, rejectReady) => {
      holder.stdout.once('data', () => resolveReady());
      holder.once('error', rejectReady);
      holder.once('exit', (code) => {
        if (code !== 0) rejectReady(new Error(`holder exited early: ${code}`));
      });
    });
    const started = Date.now();
    relWait();
    const elapsedMs = Date.now() - started;
    await new Promise<void>((resolveClose) => holder.once('close', () => resolveClose()));
    expect(elapsedMs).toBeGreaterThanOrEqual(40);
    expect(existsSync(lockPath)).toBe(false);
    expect(existsSync(reclaimPath)).toBe(false);

    // 2. Stale .reclaim (> 10s old, dead PID) is safely cleared so release() unlinks lockPath immediately
    const relStale = acquireJobLock(lockPath, { heartbeat: false });
    writeFileSync(reclaimPath, JSON.stringify({ pid: 999999, token: 'dead-reclaim', createdAt: Date.now() - 20_000 }));
    const past = new Date(Date.now() - 20_000);
    utimesSync(reclaimPath, past, past);
    const staleStarted = Date.now();
    relStale();
    expect(Date.now() - staleStarted).toBeLessThan(500);
    expect(existsSync(lockPath)).toBe(false);
    expect(existsSync(reclaimPath)).toBe(false);
  });

  it('[SKL-P2-01] writeAtomic uses unique temp paths and cleans up temp files on failure', async () => {
    const rt = createTestRuntime();
    const seenTemps: string[] = [];
    let failRename = false;
    let failWrite = false;
    let idCounter = 0;

    const wrappedRt = {
      ...rt,
      randomUUID: () => `uuid-${++idCounter}`,
      fs: {
        ...rt.fs,
        writeFile: async (p: string, data: Uint8Array | string) => {
          seenTemps.push(p);
          if (failWrite) {
            await rt.fs.writeFile(p, 'partial');
            throw new Error('write failed');
          }
          return rt.fs.writeFile(p, data);
        },
        rename: async (from: string, to: string) => {
          if (failRename) throw new Error('rename failed');
          return rt.fs.rename(from, to);
        },
      },
    };

    await Promise.all([
      writeAtomic(wrappedRt, '/work/data.json', 'first'),
      writeAtomic(wrappedRt, '/work/data.json', 'second'),
    ]);
    expect(seenTemps).toEqual(['/work/data.json.uuid-1.tmp', '/work/data.json.uuid-2.tmp']);
    expect(await rt.fs.readdir('/work')).toEqual(['data.json']);

    // Fallback when randomUUID is absent at runtime
    const noUuidRt = { ...wrappedRt, randomUUID: undefined as unknown as () => string };
    seenTemps.length = 0;
    await writeAtomic(noUuidRt, '/work/fallback.json', 'ok');
    expect(seenTemps[0]).toMatch(/^\/work\/fallback\.json\.[^/]+\.tmp$/);
    expect(seenTemps[0]).not.toBe('/work/fallback.json.tmp');

    // Cleanup on write failure
    failWrite = true;
    await expect(writeAtomic(wrappedRt, '/work/fail-w.json', 'bad')).rejects.toThrow('write failed');
    expect((await rt.fs.readdir('/work')).filter((n) => n.endsWith('.tmp'))).toEqual([]);
    failWrite = false;

    // Cleanup on rename failure
    failRename = true;
    await expect(writeAtomic(wrappedRt, '/work/fail-r.json', 'bad')).rejects.toThrow('rename failed');
    expect((await rt.fs.readdir('/work')).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });

  it('[SKL-P2-03] deviceLocation rejects dot segments and keeps site directories inside connections/', () => {
    const rt = createTestRuntime({ homeDir: '/home/u' });
    const base = { cwd: rt.cwd, homeDir: '/home/u', path: rt.path };

    for (const bad of ['.', '..', ' .. ', '...', 'a\0b']) {
      expect(() => deviceLocation({ ...base, env: { POPOST_DISTRIBUTION_SITE: bad } })).toThrow(/POPOST_DISTRIBUTION_SITE/);
    }

    const defaultLoc = deviceLocation({ ...base, env: {} })!;
    expect(defaultLoc).toContain('/connections/default/terminal.json');

    const httpsLoc = deviceLocation({ ...base, env: { POPOST_DISTRIBUTION_SITE: 'https://popost.ai' } })!;
    expect(httpsLoc).toContain('/connections/https%3A%2F%2Fpopost.ai/terminal.json');

    for (const weird of ['../escape', '..\\escape', 'a/b/c']) {
      const loc = deviceLocation({ ...base, env: { POPOST_DISTRIBUTION_SITE: weird } })!;
      const connDir = rt.path.resolve(rt.path.dirname(defaultLoc), '..');
      expect(rt.path.dirname(rt.path.dirname(loc))).toBe(connDir);
    }
  });

  it('[SKL-P2-04] draftAudioFilter appends afade=t=out matching render/encode.ts clamping', () => {
    expect(draftAudioFilter({ start: 0, speed: 1 }, 30, 120)).toBe('atempo=1,apad');
    expect(draftAudioFilter({ start: 0, speed: 1, fadeOut: 0 }, 30, 120)).toBe('atempo=1,apad');
    expect(draftAudioFilter({ start: 0, speed: 1, fadeOut: 0.5 }, 30, 120)).toBe(
      'atempo=1,afade=t=out:st=3.5:d=0.5,apad',
    );
    expect(draftAudioFilter({ start: 0, speed: 2, fadeOut: 5 }, 30, 90)).toBe(
      'atempo=2,afade=t=out:st=1.5:d=1.5,apad',
    );
  });
});
