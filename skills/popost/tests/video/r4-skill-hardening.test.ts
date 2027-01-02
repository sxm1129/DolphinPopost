import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runProgram } from '../../src/node-runtime';
import { PopostClient } from '../../src/providers/api';
import { defaultTaskDir } from '../../src/providers/paths';
import { createTestRuntime } from '../../src/testing/memory';
import { makeClip, requestKey } from '../../src/video/generate/cloud';
import { makePicture } from '../../src/video/generate/cloud-image';
import { StillMaking } from '../../src/video/generate/index';
import { createVideoCloud, projectFiles } from '../../src/video/preview/cloud';
import type { PreviewState } from '../../src/video/preview/protocol';
import { resolve } from '../../src/video/timeline/resolve';
import type { Project } from '../../src/video/types';
import { runGenerator } from '../../tools/video/gen-openai-compatible/gen.mjs';
import { newScene, ok, tinyPng } from '../image-helpers';
import { scene as videoScene } from './video-api-fake';

const PNG_BYTES = Buffer.from(tinyPng([20, 120, 220], 64));

const tempDirs: string[] = [];
const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'EPERM';
  }
};

const waitForExit = async (pid: number, timeoutMs = 3_000): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return !isAlive(pid);
};

describe('R4 cloud-image scoped receipts', () => {
  const settings = { waitMinutes: 1, noWait: true, yes: true, gate: { approve: [] } };
  const req = { prompt: 'a ceramic teapot on oak', aspect: '1:1' };
  const key = requestKey('image', { model: null, prompt: req.prompt, aspect: req.aspect, images: [] });
  const scopeOf = (baseUrl: string, cred: string): string =>
    createHash('sha256').update(JSON.stringify([baseUrl.replace(/\/+$/, ''), cred])).digest('hex');

  const setupImageApi = async (env: Record<string, string>) => {
    const { rt, stub } = await newScene({ env });
    stub.imageTasksOn = true;
    stub.models = [{ id: 'img-a', name: 'Img A', kind: 'image', isDefault: true, creditsPerImage: 5, aspectRatios: ['1:1'] }];
    return { rt, stub };
  };

  it('isolates pictures/<key>.<scope>.json across accounts and hosts without storing raw API keys', async () => {
    const keyA = 'sk-account-alpha-secret-1111';
    const keyB = 'sk-account-beta-secret-2222';
    const { rt, stub } = await setupImageApi({ POPOST_API_KEY: keyA });
    const baseUrl = rt.env.POPOST_BASE_URL!;

    await expect(makePicture(rt, settings, {}, req, '/work/out-a.png')).rejects.toBeInstanceOf(StillMaking);
    expect(stub.calls('POST', '/images/tasks')).toHaveLength(1);

    const picturesDir = rt.path.join(defaultTaskDir(rt), 'pictures');
    const filesAfterA = await rt.fs.readdir(picturesDir);
    const scopeA = scopeOf(baseUrl, keyA);
    expect(filesAfterA).toEqual([`${key}.${scopeA.slice(0, 16)}.json`]);
    const textA = await rt.fs.readText(rt.path.join(picturesDir, filesAfterA[0]!));
    expect(textA).not.toContain(keyA);
    expect(JSON.parse(textA)).toMatchObject({ key, scope: scopeA });

    // Switching to account B must NOT reuse account A's receipt or taskId.
    const rtB = { ...rt, env: { ...rt.env, POPOST_API_KEY: keyB } };
    await expect(makePicture(rtB, settings, {}, req, '/work/out-b.png')).rejects.toBeInstanceOf(StillMaking);
    expect(stub.calls('POST', '/images/tasks')).toHaveLength(2);
    expect(stub.requests.filter((r) => r.method === 'GET' && r.path.includes('/images/tasks/'))).toHaveLength(0);

    const scopeB = scopeOf(baseUrl, keyB);
    expect(await rt.fs.readdir(picturesDir)).toEqual([
      `${key}.${scopeA.slice(0, 16)}.json`,
      `${key}.${scopeB.slice(0, 16)}.json`,
    ].sort());

    // Account A running again still picks up its own task without paying twice.
    const taskA = (JSON.parse(textA) as { task: string }).task;
    await expect(makePicture(rt, settings, {}, req, '/work/out-a.png')).resolves.toMatchObject({ credits: 5, chargedCredits: 0, key });
    expect(await rt.fs.stat('/work/out-a.png')).not.toBeNull();
    expect(stub.calls('POST', '/images/tasks')).toHaveLength(2);
    expect(stub.calls('GET', `/images/tasks/${taskA}`)).toHaveLength(1);

    // Switching host with the same API key also isolates the receipt file.
    const altBase = 'https://other-host.example/api/open/v1';
    const scopeAlt = scopeOf(altBase, keyA);
    const { rt: altRt, stub: altStub } = await setupImageApi({ POPOST_API_KEY: keyA, POPOST_BASE_URL: altBase });
    await expect(makePicture(altRt, settings, {}, req, '/work/out-alt.png')).rejects.toBeInstanceOf(StillMaking);
    expect(altStub.calls('POST', '/images/tasks')).toHaveLength(1);
    expect(await altRt.fs.readdir(altRt.path.join(defaultTaskDir(altRt), 'pictures'))).toEqual([
      `${key}.${scopeAlt.slice(0, 16)}.json`,
    ]);
    // Also verify switching host on the SAME filesystem does not touch account A's original-host receipt.
    expect(scopeAlt).not.toBe(scopeA);
    const rtAltHost = { ...rt, env: { ...rt.env, POPOST_BASE_URL: altBase }, fetch: altRt.fetch };
    await expect(makePicture(rtAltHost, settings, {}, req, '/work/out-alt-2.png')).rejects.toBeInstanceOf(StillMaking);
    expect(altStub.calls('POST', '/images/tasks')).toHaveLength(2);
    expect(await rt.fs.readdir(picturesDir)).toContain(`${key}.${scopeAlt.slice(0, 16)}.json`);
  });

  it('refuses unscoped legacy taskId and mismatched scope, while allowing same-scope legacy fallback', async () => {
    const apiKey = 'sk-account-legacy-3333';
    const { rt, stub } = await setupImageApi({ POPOST_API_KEY: apiKey });
    const baseUrl = rt.env.POPOST_BASE_URL!;
    const scope = scopeOf(baseUrl, apiKey);
    const picturesDir = rt.path.join(defaultTaskDir(rt), 'pictures');
    const legacyFile = rt.path.join(picturesDir, `${key}.json`);
    const scopedFile = rt.path.join(picturesDir, `${key}.${scope.slice(0, 16)}.json`);

    // Unscoped legacy file carrying a taskId must be ignored (never adopted cross-account).
    await rt.fs.writeFile(legacyFile, JSON.stringify({ key, taskId: 'pt-legacy-other', task: 'it_legacy', credits: 5 }));
    await expect(makePicture(rt, settings, {}, req, '/work/out.png')).rejects.toBeInstanceOf(StillMaking);
    expect(stub.calls('POST', '/images/tasks')).toHaveLength(1);
    expect(stub.requests.filter((r) => r.method === 'GET' && r.path.includes('/images/tasks/'))).toHaveLength(0);

    // Mismatched full scope inside the scoped file (prefix collision / tampering) must also be refused.
    await rt.fs.writeFile(scopedFile, JSON.stringify({ key, scope: 'f'.repeat(64), taskId: 'pt-colliding', task: 'it_999', credits: 5 }));
    await expect(makePicture(rt, settings, {}, req, '/work/out.png')).rejects.toBeInstanceOf(StillMaking);
    expect(stub.calls('POST', '/images/tasks')).toHaveLength(2);
    expect(stub.requests.filter((r) => r.method === 'GET' && r.path.includes('/images/tasks/'))).toHaveLength(0);

    // Same-scope legacy file may still be picked up safely without submitting again.
    await rt.fs.rm(scopedFile);
    stub.set('GET', '/images/tasks/it_same', () => ok({ id: 'it_same', state: 'running', model: 'img-a', images: [], chargedCredits: 5, failure: null, balance: 495 }));
    await rt.fs.writeFile(legacyFile, JSON.stringify({ key, scope, taskId: 'pt-same', task: 'it_same', credits: 5 }));
    await rt.fs.writeFile(
      rt.path.join(defaultTaskDir(rt), 'pt-same.json'),
      JSON.stringify({ taskId: 'pt-same', status: 'running', serverTaskId: 'it_same', model: 'img-a', aspect: '1:1', count: 1, idempotencyKey: key }),
    );
    await expect(makePicture(rt, settings, {}, req, '/work/out.png')).rejects.toBeInstanceOf(StillMaking);
    expect(stub.calls('POST', '/images/tasks')).toHaveLength(2);
    expect(stub.calls('GET', '/images/tasks/it_same')).toHaveLength(1);
  });

  it('[R5 P2-8] isolates receipts for custom keyEnv A vs B when POPOST_API_KEY is unset and credentialScope is anonymous', async () => {
    const anonScope = createHash('sha256').update('anonymous').digest('hex');
    const customEnv = 'POPOST_CUSTOM_KEY';
    const keyA = 'sk-custom-alpha-1111';
    const keyB = 'sk-custom-beta-2222';
    const { rt, stub } = await setupImageApi({});
    const baseUrl = rt.env.POPOST_BASE_URL!;
    const baseEnv = Object.fromEntries(Object.entries(rt.env).filter(([k]) => k !== 'POPOST_API_KEY'));
    const rtA = { ...rt, credentialScope: anonScope, env: { ...baseEnv, POPOST_BASE_URL: baseUrl, [customEnv]: keyA } };
    const rtB = { ...rt, credentialScope: anonScope, env: { ...baseEnv, POPOST_BASE_URL: baseUrl, [customEnv]: keyB } };
    const imgConfig = { auth: { envVar: customEnv } };

    await expect(makePicture(rtA, settings, imgConfig, req, '/work/custom-a.png')).rejects.toBeInstanceOf(StillMaking);
    await expect(makePicture(rtB, settings, imgConfig, req, '/work/custom-b.png')).rejects.toBeInstanceOf(StillMaking);
    expect(stub.calls('POST', '/images/tasks')).toHaveLength(2);

    const picturesDir = rt.path.join(defaultTaskDir(rt), 'pictures');
    const picScopeA = scopeOf(baseUrl, keyA);
    const picScopeB = scopeOf(baseUrl, keyB);
    expect(picScopeA).not.toBe(picScopeB);
    expect(await rt.fs.readdir(picturesDir)).toEqual([
      `${key}.${picScopeA.slice(0, 16)}.json`,
      `${key}.${picScopeB.slice(0, 16)}.json`,
    ].sort());
    expect(await rt.fs.readText(rt.path.join(picturesDir, `${key}.${picScopeA.slice(0, 16)}.json`))).not.toContain(keyA);
    expect(await rt.fs.readText(rt.path.join(picturesDir, `${key}.${picScopeB.slice(0, 16)}.json`))).not.toContain(keyB);

    // Same custom keyEnv isolation in video cloud.ts (makeClip)
    const { rt: vBase, stub: vStub } = await videoScene({});
    const videoBase = vBase.env.POPOST_BASE_URL!;
    const vBaseEnv = Object.fromEntries(Object.entries(vBase.env).filter(([k]) => k !== 'POPOST_API_KEY'));
    const vRtA = { ...vBase, credentialScope: anonScope, env: { ...vBaseEnv, [customEnv]: keyA } };
    const vRtB = { ...vBase, credentialScope: anonScope, env: { ...vBaseEnv, [customEnv]: keyB } };
    const vidReq = { prompt: 'ocean waves at dawn', aspect: '16:9', seconds: 5 };
    await expect(makeClip(vRtA, new PopostClient(vRtA, { keyEnv: customEnv }), settings, vidReq, '/work/a.mp4')).rejects.toBeInstanceOf(StillMaking);
    await expect(makeClip(vRtB, new PopostClient(vRtB, { keyEnv: customEnv }), settings, vidReq, '/work/b.mp4')).rejects.toBeInstanceOf(StillMaking);
    expect(vStub.calls('POST', '/videos/generations')).toHaveLength(2);

    const videosDir = vBase.path.join(defaultTaskDir(vBase), 'videos');
    const vidFiles = await vBase.fs.readdir(videosDir);
    expect(vidFiles).toHaveLength(2);
    const vScopeA = scopeOf(videoBase, keyA);
    const vScopeB = scopeOf(videoBase, keyB);
    expect(vScopeA).not.toBe(vScopeB);
    expect(vidFiles.some((f) => f.endsWith(`.${vScopeA.slice(0, 16)}.json`))).toBe(true);
    expect(vidFiles.some((f) => f.endsWith(`.${vScopeB.slice(0, 16)}.json`))).toBe(true);
    for (const f of vidFiles) {
      const text = await vBase.fs.readText(vBase.path.join(videosDir, f));
      expect(text).not.toContain(keyA);
      expect(text).not.toContain(keyB);
    }
  });
});

describe('R4 node-runtime runProgram AbortSignal and process-group cleanup (SKL-OPT-04)', () => {
  it('rejects immediately without spawning when signal is already aborted', async () => {
    const controller = new AbortController();
    const customReason = new Error('pre-aborted');
    controller.abort(customReason);
    await expect(
      runProgram([process.execPath, '-e', 'process.exit(0)'], { signal: controller.signal }),
    ).rejects.toBe(customReason);
  });

  it('removes abort listener on normal completion and spawn error', async () => {
    const controller = new AbortController();
    const removeSpy = vi.spyOn(controller.signal, 'removeEventListener');

    const okRes = await runProgram([process.execPath, '-e', 'console.log("ok")'], {
      signal: controller.signal,
      timeoutMs: 5_000,
    });
    expect(okRes.code).toBe(0);
    expect(Buffer.from(okRes.stdout).toString('utf8').trim()).toBe('ok');
    expect(removeSpy).toHaveBeenCalledTimes(1);

    await expect(
      runProgram(['/definitely-missing-popost-binary-' + Date.now()], {
        signal: controller.signal,
        timeoutMs: 5_000,
      }),
    ).rejects.toThrow();
    expect(removeSpy).toHaveBeenCalledTimes(2);
  });

  it.skipIf(process.platform === 'win32')('kills wrapper script and spawned grandchild on timeout and abort', async () => {
    const dir = makeTempDir('popost-r4-pgkill-');
    const spawnWrapper = (pidFile: string) => [
      process.execPath,
      '-e',
      `const { spawn } = require('node:child_process');
       const fs = require('node:fs');
       const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
       fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
       setInterval(() => {}, 1000);`,
    ];

    const waitForPidFile = async (file: string): Promise<number> => {
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline) {
        if (existsSync(file)) {
          const pid = Number(readFileSync(file, 'utf8').trim());
          if (Number.isInteger(pid) && pid > 0) return pid;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error(`PID file not written: ${file}`);
    };

    // Timeout case
    const timeoutPidFile = join(dir, 'timeout.pid');
    const timeoutRun = runProgram(spawnWrapper(timeoutPidFile), { timeoutMs: 300 });
    const timeoutChildPid = await waitForPidFile(timeoutPidFile);
    await expect(timeoutRun).rejects.toMatchObject({ code: 'ETIMEDOUT' });
    expect(await waitForExit(timeoutChildPid)).toBe(true);

    // Abort case
    const abortPidFile = join(dir, 'abort.pid');
    const controller = new AbortController();
    const abortReason = new Error('cancelled-by-caller');
    const abortRun = runProgram(spawnWrapper(abortPidFile), { signal: controller.signal, timeoutMs: 10_000 });
    const abortChildPid = await waitForPidFile(abortPidFile);
    controller.abort(abortReason);
    await expect(abortRun).rejects.toBe(abortReason);
    expect(await waitForExit(abortChildPid)).toBe(true);
  });
});

describe('R4 preview/cloud hardening (SKL-OPT-05)', () => {
  it('handles minified imports in linear time without quadratic backtracking', async () => {
    const pathological = 'import x '.repeat(25_000) + 'from "./missing.nope"; import{a}from"./b.js"; import("./c.js");';
    const rt = createTestRuntime({
      files: {
        '/work/P/scenes/a.html': '<script src="entry.js"></script><link href="../styles/base.css">',
        '/work/P/scenes/entry.js': pathological,
        '/work/P/scenes/b.js': 'export const a = 1;',
        '/work/P/scenes/c.js': 'export const c = 2;',
        '/work/P/styles/base.css': 'body{background:url(../assets/bg.png)}',
        '/work/P/assets/bg.png': 'bg',
      },
    });
    const start = performance.now();
    const files = await projectFiles(rt, '/work/P', { segments: [{ base: { scene: 'scenes/a.html' } }] });
    const elapsedMs = performance.now() - start;

    expect(elapsedMs).toBeLessThan(500);
    expect(files.map((f) => f.path)).toEqual([
      'assets/bg.png',
      'scenes/a.html',
      'scenes/b.js',
      'scenes/c.js',
      'scenes/entry.js',
      'styles/base.css',
    ]);
  });

  it('does not write .studio/cloud.json during read-only status(), while push() still persists it', async () => {
    const rt = createTestRuntime({
      env: { POPOST_API_KEY: 'video-status-test-key' },
      fetchHandler: async (request) => {
        const url = new URL(request.url);
        if (url.pathname.endsWith('/me')) {
          return Response.json({ success: true, data: { cloudSync: { enabled: true } } });
        }
        if (url.pathname.endsWith('/projects/sync')) {
          return Response.json({
            success: true,
            data: { deckId: 'deck-1', webUrl: 'https://popost.ai/zh/workspace/projects/deck-1', assetsUrl: 'https://popost.ai/zh/assets', version: 1 },
          });
        }
        throw new Error(`Unexpected ${request.url}`);
      },
    });
    const p: Project = {
      version: 1,
      canvas: { width: 320, height: 180, fps: 30 },
      materials: [],
      segments: [{ id: 'a', frames: 30, base: { color: '#111111' } }],
      tracks: [],
    };
    const state: PreviewState = {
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
    };
    const cloud = createVideoCloud(rt, '/work/P', async () => state);
    try {
      const status = await cloud.status();
      expect(status.ok).toBe(true);
      expect(status.dirty).toBe(true);
      expect(await rt.fs.stat('/work/P/.studio/cloud.json')).toBeNull();
      expect(await rt.fs.stat('/work/P/.studio')).toBeNull();

      const pushed = await cloud.push({ lang: 'en' });
      expect(pushed.state).toBe('saved');
      expect(await rt.fs.stat('/work/P/.studio/cloud.json')).not.toBeNull();
    } finally {
      cloud.dispose();
    }
  });
});

describe('R4 gen-openai-compatible plain JSON response cap (SKL-OPT-03)', () => {
  const baseEnv = {
    MAAS_BASE_URL: 'https://maas.example.test',
    MAAS_API_KEY: 'sk-r4-json-cap-secret',
    MAAS_IMAGE_MODEL: 'img-cap-model',
    MAAS_VIDEO_MODEL: 'vid-cap-model',
    MAAS_POLL_INTERVAL_MS: '1',
    MAAS_RETRY_BASE_DELAY_MS: '0',
    MAAS_RETRY_MAX_ATTEMPTS: '1',
    MAAS_MAX_JSON_BYTES: '256',
    POPOST_MEDIA_MAX_DOWNLOAD_BYTES: '1048576',
  };

  it('rejects oversized plain JSON submit/status responses at jsonMaxBytes while allowing inline b64_json image payloads', async () => {
    const dir = makeTempDir('popost-r4-jsoncap-');
    const reqFile = join(dir, 'req.json');
    writeFileSync(reqFile, JSON.stringify({ prompt: 'a glass vase', aspect: '1:1' }));

    // 1. Oversized plain JSON image submit response (no b64_json)
    const rSubmitPlain = await runGenerator(['image', reqFile, join(dir, 's1.png')], baseEnv, {
      fetchImpl: async () => new Response(JSON.stringify({ status: 'processing', pad: 'x'.repeat(1024) }), { status: 200 }),
    });
    expect(rSubmitPlain.exitCode).toBe(1);
    expect(JSON.parse(rSubmitPlain.stdout).error).toMatchObject({ code: 'OUTCOME_UNKNOWN', retryable: false });
    expect(JSON.parse(rSubmitPlain.stdout).error.reason).toContain('MEDIA_TOO_LARGE');

    // 2. Oversized async image poll status response (pending, no b64_json)
    const rPollPending = await runGenerator(['image', reqFile, join(dir, 's2.png')], baseEnv, {
      fetchImpl: async (input) => {
        if (String(input).endsWith('/v1/images/generations')) {
          return Response.json({ job_id: 'img-cap-1', status: 'processing' });
        }
        return new Response(JSON.stringify({ job_id: 'img-cap-1', status: 'processing', pad: 'y'.repeat(1024) }), { status: 200 });
      },
    });
    expect(rPollPending.exitCode).toBe(1);
    expect(JSON.parse(rPollPending.stdout).error).toMatchObject({ code: 'MEDIA_TOO_LARGE', retryable: false });

    // 3. Oversized URL-only image poll response (succeeded, no b64_json)
    const rPollUrlOnly = await runGenerator(['image', reqFile, join(dir, 's3.png')], baseEnv, {
      fetchImpl: async (input) => {
        if (String(input).endsWith('/v1/images/generations')) {
          return Response.json({ job_id: 'img-cap-2', status: 'processing' });
        }
        return new Response(
          JSON.stringify({ job_id: 'img-cap-2', status: 'succeeded', data: [{ url: 'https://cdn.example.test/a.png' }], pad: 'z'.repeat(1024) }),
          { status: 200 },
        );
      },
    });
    expect(rPollUrlOnly.exitCode).toBe(1);
    expect(JSON.parse(rPollUrlOnly.stdout).error).toMatchObject({ code: 'MEDIA_TOO_LARGE', retryable: false });

    // 4. Oversized pending status response sneaking a b64_json field stays capped at jsonMaxBytes
    const rPollSneaky = await runGenerator(['image', reqFile, join(dir, 's4.png')], baseEnv, {
      fetchImpl: async (input) => {
        if (String(input).endsWith('/v1/images/generations')) {
          return Response.json({ job_id: 'img-cap-3', status: 'processing' });
        }
        return new Response(
          JSON.stringify({ job_id: 'img-cap-3', status: 'processing', b64_json: 'A'.repeat(1024) }),
          { status: 200 },
        );
      },
    });
    expect(rPollSneaky.exitCode).toBe(1);
    expect(JSON.parse(rPollSneaky.stdout).error).toMatchObject({ code: 'MEDIA_TOO_LARGE', retryable: false });

    // 5. Oversized plain JSON response containing escaped \"b64_json\":\"x\" inside text stays capped
    const rEscaped = await runGenerator(['image', reqFile, join(dir, 's5.png')], baseEnv, {
      fetchImpl: async () => new Response(JSON.stringify({ message: '"b64_json":"fake"', pad: 'w'.repeat(1024) }), { status: 200 }),
    });
    expect(rEscaped.exitCode).toBe(1);
    expect(JSON.parse(rEscaped.stdout).error).toMatchObject({ code: 'OUTCOME_UNKNOWN', retryable: false });
    expect(JSON.parse(rEscaped.stdout).error.reason).toContain('MEDIA_TOO_LARGE');

    // 6. Legitimate inline b64_json responses larger than jsonMaxBytes still succeed (sync & async)
    const bigPng = Buffer.concat([PNG_BYTES, Buffer.alloc(600, 0x41)]);
    const outSyncB64 = join(dir, 'ok-sync.png');
    const rSyncB64 = await runGenerator(['image', reqFile, outSyncB64], baseEnv, {
      fetchImpl: async () => Response.json({ data: [{ b64_json: bigPng.toString('base64') }] }),
    });
    expect(rSyncB64.exitCode).toBe(0);
    expect(readFileSync(outSyncB64).equals(bigPng)).toBe(true);

    const outAsyncB64 = join(dir, 'ok-async.png');
    const rAsyncB64 = await runGenerator(['image', reqFile, outAsyncB64], baseEnv, {
      fetchImpl: async (input) => {
        if (String(input).endsWith('/v1/images/generations')) {
          return Response.json({ job_id: 'img-ok-b64', status: 'processing' });
        }
        return Response.json({ job_id: 'img-ok-b64', status: 'succeeded', images: [{ b64_json: bigPng.toString('base64') }] });
      },
    });
    expect(rAsyncB64.exitCode).toBe(0);
    expect(readFileSync(outAsyncB64).equals(bigPng)).toBe(true);

    // 7. Chunked b64_json marker split across chunk boundary still succeeds
    const outChunked = join(dir, 'ok-chunked.png');
    const payload = Buffer.from(JSON.stringify({ data: [{ b64_json: bigPng.toString('base64') }] }), 'utf8');
    const splitAt = payload.indexOf('"b64_json"') + 5;
    const chunkedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(payload.subarray(0, splitAt));
        controller.enqueue(payload.subarray(splitAt));
        controller.close();
      },
    });
    const rChunked = await runGenerator(['image', reqFile, outChunked], baseEnv, {
      fetchImpl: async () => new Response(chunkedStream, { status: 200, headers: { 'Content-Type': 'application/json' } }),
    });
    expect(rChunked.exitCode).toBe(0);
    expect(readFileSync(outChunked).equals(bigPng)).toBe(true);

    // 8. Verify video poll stays capped at jsonMaxBytes
    const rVideoPoll = await runGenerator(['video', reqFile, join(dir, 'v.mp4')], baseEnv, {
      fetchImpl: async (input) => {
        if (String(input).endsWith('/v1/videos/generations')) {
          return Response.json({ job_id: 'vid-cap-1', status: 'processing' });
        }
        return new Response(JSON.stringify({ job_id: 'vid-cap-1', status: 'processing', pad: 'v'.repeat(1024) }), { status: 200 });
      },
    });
    expect(rVideoPoll.exitCode).toBe(1);
    expect(JSON.parse(rVideoPoll.stdout).error).toMatchObject({ code: 'MEDIA_TOO_LARGE', retryable: false });
  });
});
