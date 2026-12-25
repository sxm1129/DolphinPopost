import { execFileSync, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearDetectToolsCache, ConfigStore, detectTools } from '../config.ts';
import { composeMasterClip } from '../composer.ts';
import { WorkbenchDb } from '../db.ts';
import { JobEventHub } from '../event-hub.ts';
import { muxEdit } from '../instance-guard.ts';
import { trackSelection } from '../instance-track.ts';
import { ReplicationPipeline } from '../pipeline.ts';
import { JobQueue } from '../queue.ts';
import { createRequestHandler } from '../router.ts';
import { sourceEditPlan } from '../source-edit.ts';
import { StudioProcessPool } from '../studio-pool.ts';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
  clearDetectToolsCache();
});

const repoRoot = resolve(import.meta.dirname, '../../../..');
const visionPy = detectTools(repoRoot).vision?.python ?? 'python3';
const hasEditRegionsPy =
  spawnSync(visionPy, ['-I', '-c', 'import cv2, numpy'], { encoding: 'utf8' }).status === 0;
const hasVisionPy =
  spawnSync(visionPy, ['-I', '-c', 'import cv2, numpy, torch, PIL, transformers'], { encoding: 'utf8' }).status === 0;

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeReadyToolConfig(dir: string, extraEnv: NodeJS.ProcessEnv = {}): ConfigStore {
  const fakeRepoRoot = join(dir, 'fake-repo');
  mkdirSync(join(fakeRepoRoot, 'skills/popost/dist'), { recursive: true });
  writeFileSync(
    join(fakeRepoRoot, 'skills/popost/dist/cli.js'),
    'if (process.argv.slice(2).join(" ") === "video doctor") console.log(JSON.stringify({ok:true,browser:true,ffmpeg:"test"}));\n',
    'utf8',
  );
  const env: NodeJS.ProcessEnv = { HOME: dir, ...extraEnv };
  if (process.platform !== 'win32') {
    const fakeFfmpeg = join(dir, 'fake-ffmpeg.sh');
    writeFileSync(fakeFfmpeg, '#!/bin/sh\necho frame=24\necho progress=end\n', 'utf8');
    chmodSync(fakeFfmpeg, 0o755);
    env.POPOST_FFMPEG = fakeFfmpeg;
  }
  const store = new ConfigStore({
    workbenchHome: dir,
    repoRoot: fakeRepoRoot,
    env,
  });
  if (process.platform === 'win32') {
    // Node >=22.13 rejects execFileSync('*.cmd') without shell:true (CVE-2024-27980);
    // Test 1/2 do not invoke ffmpeg decoding, so mark ffmpegAvailable directly on win32.
    const origGetResolved = store.getResolved.bind(store);
    store.getResolved = () => {
      const resolved = origGetResolved();
      return { ...resolved, tools: { ...resolved.tools, ffmpegAvailable: true } };
    };
  }
  return store;
}

describe('P2-1 & P2-3: router anchor/regenerate provider drift guard and edit-preflight client-abort cleanup', () => {
  it('rejects anchor/regenerate with 409 when MaaS provider changes while assertRenderReady/studio close awaits', async () => {
    const dir = makeTempDir('wb-p2-anchor-');
    const configStore = makeReadyToolConfig(dir, {
      MAAS_BASE_URL: 'https://provider-a.invalid',
      MAAS_API_KEY: 'sk-a',
    });
    const db = new WorkbenchDb(':memory:');
    cleanups.push(() => db.close());
    const hub = new JobEventHub();
    cleanups.push(() => hub.close());

    const workDir = join(dir, 'job-anchor');
    mkdirSync(join(workDir, 'inputs'), { recursive: true });
    writeFileSync(join(workDir, 'inputs/person.png'), 'png');
    const job = db.createJob({
      id: 'job-anchor',
      title: 'anchor drift',
      topic: '',
      workDir,
      anchorStrategy: 'faithful_bg',
      voiceMode: 'native_host',
      autoRun: false,
      refAudioText: '',
      trimStartSec: 0,
      trimEndSec: 5,
      models: { llm: '', image: 'img-1', video: 'vid-1', videoResolution: '720P', tts: '' },
    });
    db.upsertAsset({ id: 'pi1', jobId: job.id, role: 'person_image', filename: 'p.png', relPath: 'inputs/person.png', mime: 'image/png', sizeBytes: 3 });
    db.updateJob(job.id, {
      status: 'awaiting_confirm',
      plan: {
        referenceDurationSec: 5,
        shotCount: 1,
        hasSplitScreen: false,
        anchorPrompt: '测试定妆照',
        beats: [],
        shots: [{ id: 'host-01', kind: 'host_talk', seconds: 5, aspect: '9:16', prompt: '画面' }],
      },
    });

    const pipeline = new ReplicationPipeline({ db, hub, configStore });
    const genAnchorSpy = vi.spyOn(pipeline, 'generateAnchorImage').mockResolvedValue({ anchorUrl: '/a.png', prompt: 'p' });
    const studioPool = new StudioProcessPool(60_000, 5_000);
    // Simulate a concurrent config provider switch while closeJobAndWait awaits
    vi.spyOn(studioPool, 'closeJobAndWait').mockImplementation(async () => {
      configStore.update({ baseUrl: 'https://provider-b.invalid', apiKey: 'sk-b' });
    });
    const server = createServer(createRequestHandler({
      db, hub, configStore, pipeline, queue: new JobQueue(1), studioPool,
    }));
    cleanups.push(async () => {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;

    const res = await fetch(`${base}/api/jobs/${job.id}/anchor/regenerate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ confirmImage: true }),
    });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error?: string }).error).toMatch(/供应商配置已变化/);
    expect(genAnchorSpy).not.toHaveBeenCalled();
  });

  it('aborts in-flight edit-preflight and releases activeOps when the client disconnects', async () => {
    const dir = makeTempDir('wb-p2-preflight-abort-');
    const configStore = makeReadyToolConfig(dir, {
      MAAS_BASE_URL: 'https://provider-a.invalid',
      MAAS_API_KEY: 'sk-a',
    });
    const db = new WorkbenchDb(':memory:');
    cleanups.push(() => db.close());
    const hub = new JobEventHub();
    cleanups.push(() => hub.close());

    const workDir = join(dir, 'job-pf');
    mkdirSync(join(workDir, 'inputs'), { recursive: true });
    writeFileSync(join(workDir, 'inputs/ref-clip.mp4'), 'video');
    writeFileSync(join(workDir, 'inputs/person_image.png'), 'png');
    const job = db.createJob({
      id: 'job-pf',
      title: 'preflight abort',
      topic: '',
      workDir,
      anchorStrategy: 'source_edit',
      voiceMode: 'native_host',
      autoRun: false,
      refAudioText: '',
      trimStartSec: 0,
      trimEndSec: 5,
      models: { llm: '', image: '', video: 'vid-1', videoResolution: '720P', tts: '' },
    });
    db.upsertAsset({ id: 'rc1', jobId: job.id, role: 'ref_clip', filename: 'ref-clip.mp4', relPath: 'inputs/ref-clip.mp4', mime: 'video/mp4', sizeBytes: 5 });
    db.upsertAsset({ id: 'pi1', jobId: job.id, role: 'person_image', filename: 'person_image.png', relPath: 'inputs/person_image.png', mime: 'image/png', sizeBytes: 3 });
    const plan = { ...sourceEditPlan(db.getJob(job.id)!, 5, 1, 720, 1280, '9:16'), planVersion: 'v1' };
    db.updateJob(job.id, { status: 'awaiting_confirm', plan });

    let upstreamAborted = false;
    let upstreamStarted!: () => void;
    const started = new Promise<void>((r) => { upstreamStarted = r; });
    const fetchImpl: typeof fetch = async (_url, init) => {
      upstreamStarted();
      return await new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener('abort', () => {
          upstreamAborted = true;
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        }, { once: true });
      });
    };
    const pipeline = new ReplicationPipeline({ db, hub, configStore, fetchImpl });
    const server = createServer(createRequestHandler({
      db, hub, configStore, pipeline, queue: new JobQueue(1), studioPool: new StudioProcessPool(60_000, 5_000), fetchImpl,
    }));
    cleanups.push(async () => {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;
    const { productionQuoteKey } = await import('../../shared/types.ts');
    const latest = db.getJob(job.id)!;
    const confirmedQuote = productionQuoteKey(latest, configStore.getResolved());

    const ac = new AbortController();
    const reqPromise = fetch(`${base}/api/jobs/${job.id}/edit-preflight`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({
        confirmClips: true,
        confirmSourceEdit: true,
        planVersion: 'v1',
        confirmedQuote,
        confirmedPlan: plan,
      }),
      signal: ac.signal,
    }).catch((err) => {
      if (ac.signal.aborted) return undefined;
      throw err;
    });

    await Promise.race([
      started,
      reqPromise.then((res) => {
        if (res) throw new Error(`edit-preflight returned early with status ${res.status}`);
      }),
    ]);
    ac.abort();
    await reqPromise;
    // Wait briefly for server close listener + finally release
    for (let i = 0; i < 40 && !upstreamAborted; i++) await new Promise((r) => setTimeout(r, 15));
    expect(upstreamAborted).toBe(true);

    // Subsequent job mutation must succeed immediately (no 409 lock stuck!)
    const patchRes = await fetch(`${base}/api/jobs/${job.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ title: '已解锁' }),
    });
    expect(patchRes.status).toBe(200);
  });
});

describe('P2-2: composeMasterClip uses computed targetSec for single-clip templateClock final trim', () => {
  it('passes computed templateClock targetSec to normalizeClip instead of undefined targetTotalDurationSec', async () => {
    const dir = makeTempDir('wb-p2-composer-');
    const src = join(dir, 'host.mp4');
    const out = join(dir, 'out.mp4');
    writeFileSync(src, 'mp4');
    const normalizeArgs: string[][] = [];
    const runner = vi.fn(async (_cmd: string, args: readonly string[]) => {
      normalizeArgs.push([...args]);
      const dest = args[args.length - 1]!;
      writeFileSync(dest, 'encoded');
      return { code: 0, stdout: '', stderr: '' };
    });

    await composeMasterClip({
      workDir: dir,
      ffmpegBin: 'ffmpeg',
      ffmpegEnv: {},
      runner,
      hostClips: [{ path: src, targetDurationSec: 6, hasAudio: false }],
      secondaryClips: [],
      outPath: out,
      width: 720,
      height: 1280,
      fps: 30,
      stripHostAudio: true,
      templateClock: { fps: 30, frames: 150, lastShotFrames: 150 },
    });

    // 1st normalizeClip trims host to 6s, 2nd (needsFinalTrim) MUST trim to templateClock targetSec = 5s
    expect(normalizeArgs).toHaveLength(2);
    const secondT = normalizeArgs[1]![normalizeArgs[1]!.indexOf('-t') + 1];
    expect(Number(secondT)).toBe(5);
  });
});

describe('P2-8: internal vision timeout is classified as timeout error, not user cancel', () => {
  it('throws timeout error from trackSelection & muxEdit when internal timeout aborts while user signal is live', async () => {
    const dir = makeTempDir('wb-p2-timeout-');
    mkdirSync(join(dir, 'inputs'), { recursive: true });
    writeFileSync(join(dir, 'inputs/ref-clip.mp4'), 'video');
    writeFileSync(join(dir, 'edited.mp4'), 'video');
    const origTimeout = AbortSignal.timeout;
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => origTimeout(25));
    try {
      const hangingRunner = vi.fn(async (_cmd: string, args: readonly string[], opts?: { signal?: AbortSignal }) => {
        if (args[0] === '-I') {
          return await new Promise<never>((_, reject) => {
            opts?.signal?.addEventListener('abort', () => {
              reject(Object.assign(new Error('Task cancelled by user'), { name: 'AbortError' }));
            }, { once: true });
          });
        }
        return { code: 0, stdout: '', stderr: '' };
      });
      const userSignal = new AbortController().signal;
      await expect(
        trackSelection(
          {
            id: 'j1',
            title: 't',
            status: 'analyzing',
            stage: 'plan',
            autoRun: false,
            topic: '',
            trimStartSec: 0,
            trimEndSec: 5,
            refVideoDurationSec: 5,
            anchorStrategy: 'source_edit',
            editTarget: 'person',
            editBox: { assetId: 'rv1', atSec: 0, x: 0.1, y: 0.1, w: 0.5, h: 0.5 },
            voiceMode: 'native_host',
            refAudioText: '',
            models: { llm: '', image: '', video: '', videoResolution: '720P', tts: '' },
            plan: null,
            estimate: null,
            result: null,
            errorMessage: null,
            workDir: dir,
            createdAt: '',
            updatedAt: '',
            assets: [{ id: 'rv1', jobId: 'j1', role: 'ref_video', filename: 'r.mp4', relPath: 'inputs/ref-clip.mp4', mime: 'video/mp4', sizeBytes: 5, url: '', createdAt: '' }],
          },
          {
            repoRoot: resolve(import.meta.dirname, '../../../..'),
            cliPath: '',
            genAdapterPath: '',
            ttsAdapterPath: '',
            ffmpegBin: 'ffmpeg',
            ffmpegAvailable: true,
            asrCmd: null,
            ocrCmd: null,
            vision: { python: 'python3', model: '' },
          },
          hangingRunner,
          userSignal,
        ),
      ).rejects.toThrow(/超时/);

      await expect(
        muxEdit({
          cwd: dir,
          input: join(dir, 'inputs/ref-clip.mp4'),
          edited: join(dir, 'edited.mp4'),
          out: join(dir, 'out.mp4'),
          ffmpeg: 'ffmpeg',
          fps: 10,
          frames: 10,
          width: 320,
          height: 320,
          track: { label: 0, fps: 10, segmentation: 'sam2', points: [{ t: 0, box: [0.1, 0.1, 0.5, 0.5], others: [] }] },
          tools: {
            repoRoot: resolve(import.meta.dirname, '../../../..'),
            cliPath: '',
            genAdapterPath: '',
            ttsAdapterPath: '',
            ffmpegBin: 'ffmpeg',
            ffmpegAvailable: true,
            asrCmd: null,
            ocrCmd: null,
            vision: { python: 'python3', model: '' },
          },
          runner: hangingRunner,
          options: { cwd: dir, env: {}, signal: userSignal },
        }),
      ).rejects.toThrow(/超时/);
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe('P2-9 & P2-10: Python Regions.inspect bounds check and vision.py HF sentinel guard', () => {
  const toolsDir = resolve(import.meta.dirname, '../../tools');

  it.skipIf(!hasEditRegionsPy)('P2-9: prevents negative-index wraparound and IndexError in Regions.inspect', () => {
    const pyScript = `
import sys, numpy as np
sys.dont_write_bytecode = True
sys.path.insert(0, ${JSON.stringify(toolsDir)})
import edit_regions

reg = object.__new__(edit_regions.Regions)
reg.image = np.zeros((32, 32, 3), dtype=np.uint8)
reg.encode = lambda frames: np.ones((len(frames), 4), dtype=np.float32) / 2.0
reg.targets = {("any", "person"): (np.ones((3, 4), dtype=np.float32) / 2.0, np.zeros(3), 0, False)}

frame = np.zeros((32, 32, 3), dtype=np.uint8)
sentinel = np.full((32, 32, 3), 255, dtype=np.uint8)
seen_sentinel = []
def detect_guard(f):
    if int(f[0, 0, 0]) == 255:
        seen_sentinel.append(True)
    return []
reg.detect = detect_guard

# Case 1: i=2 (step=-1) with j=5, k=0 -> retry x=4, y=-1 must NOT wrap around to rendered[-1] sentinel
original = [(float(i), frame) for i in range(10)]
rendered = [(float(i), frame) for i in range(9)] + [(9.0, sentinel)]
times = [0.0, 2.0, 5.0, 7.0, 8.0]
other_times = [1.0, 3.0, 0.0, 5.0, 7.0]
out = reg.inspect({"target": "person", "category": "any"}, original, rendered, np.zeros((10, 2)), np.zeros((10, 2)), times, other_times, 5)
assert out is None
assert not seen_sentinel, "negative index wrapped around to rendered[-1]"

# Case 2: i=1 (step=+1) with j=2, k=9 -> retry x=3, y=10 must NOT raise IndexError
rendered_upper = [(float(i), frame) for i in range(10)]
other_times_upper = [1.0, 9.0, 3.0, 5.0, 7.0]
out_upper = reg.inspect({"target": "person", "category": "any"}, original, rendered_upper, np.zeros((10, 2)), np.zeros((10, 2)), times, other_times_upper, 5)
assert out_upper is None

# Case 3 (E2E OpenCV 4.14 SIGSEGV regression): Detector.__init__ must pass a 1-D uint8 ndarray (not raw bytes)
import cv2 as cv
from pathlib import Path
import tempfile
seen_args = []
orig_read_net = cv.dnn.readNetFromONNX
orig_model = edit_regions.MODEL
try:
    with tempfile.TemporaryDirectory() as tmpdir:
        tmp = Path(tmpdir) / "fake.onnx"
        tmp.write_bytes(b"fake-onnx-payload")
        edit_regions.MODEL = tmp
        cv.dnn.readNetFromONNX = lambda buf: (seen_args.append(buf), object())[1]
        edit_regions.Detector()
finally:
    cv.dnn.readNetFromONNX = orig_read_net
    edit_regions.MODEL = orig_model
assert len(seen_args) == 1
assert isinstance(seen_args[0], np.ndarray) and seen_args[0].dtype == np.uint8 and seen_args[0].ndim == 1
if edit_regions.MODEL.is_file():
    det = edit_regions.Detector()
    assert det.net is not None
print("PY_P2_9_OK")
`;
    const out = execFileSync(visionPy, ['-I', '-c', pyScript], {
      env: { ...process.env, POPOST_VISION_MODEL: '' },
      encoding: 'utf8',
    });
    expect(out.trim()).toBe('PY_P2_9_OK');
  }, 30_000);

  it.skipIf(!hasVisionPy)('P2-10: vision.local_model treats non-str HF cache sentinel as FileNotFoundError', () => {
    const pyScript = `
import sys, types
sys.dont_write_bytecode = True
sys.path.insert(0, ${JSON.stringify(toolsDir)})
import vision

fake_hf = types.ModuleType("huggingface_hub")
fake_hf.try_to_load_from_cache = lambda *a, **kw: object()
sys.modules["huggingface_hub"] = fake_hf
try:
    vision.local_model()
    raise AssertionError("expected FileNotFoundError")
except FileNotFoundError:
    pass
print("PY_P2_10_OK")
`;
    const out = execFileSync(visionPy, ['-I', '-c', pyScript], {
      env: { ...process.env, POPOST_VISION_MODEL: '' },
      encoding: 'utf8',
    });
    expect(out.trim()).toBe('PY_P2_10_OK');
  }, 30_000);
});
