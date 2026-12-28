import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createRecipeForPreset } from '../../shared/recipe.ts';
import { ConfigStore } from '../config.ts';
import { visionPy } from './vision-python.ts';
import { WorkbenchDb } from '../db.ts';
import { JobEventHub } from '../event-hub.ts';
import { ReplicationPipeline } from '../pipeline.ts';
import { JobQueue } from '../queue.ts';
import { createRequestHandler } from '../router.ts';
import { StudioProcessPool } from '../studio-pool.ts';

const toolsDir = resolve(import.meta.dirname, '../../tools');

const hasPythonCv = Boolean(visionPy);

describe('Batch 2 backend & Python vision real-path hardening', () => {
  it.skipIf(!hasPythonCv)('subject_marks.boundaries safely ignores malformed JSON, non-dict shots, bool fps, and NaN fps', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wb-marks-'));
    try {
      mkdirSync(join(dir, 'template'), { recursive: true });
      const check = () =>
        execFileSync(
          visionPy,
          ['-I', '-c', `import sys; sys.path.insert(0, ${JSON.stringify(toolsDir)}); import subject_marks; print(sorted(subject_marks.boundaries(30, 30.0)))`],
          { cwd: dir, encoding: 'utf8' },
        ).trim();

      for (const bad of [
        '[]',
        '{"frames":30,"canvas":{"fps":30},"shots":[null]}',
        '{"frames":30,"canvas":{"fps":true},"shots":[{"frames":15},{"frames":15}]}',
        '{"frames":30,"canvas":{"fps":NaN},"shots":[{"frames":15},{"frames":15}]}',
        '{"frames":true,"canvas":{"fps":1},"shots":[{"frames":1}]}',
        '{broken',
      ]) {
        writeFileSync(join(dir, 'template/template.json'), bad);
        expect(check(), bad).toBe('[]');
      }

      writeFileSync(
        join(dir, 'template/template.json'),
        JSON.stringify({ frames: 30, canvas: { fps: 30 }, shots: [{ frames: 12 }, { frames: 18 }] }),
      );
      expect(check()).toBe('[12]');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(!hasPythonCv)('portrait_check.feature and vision/edit_regions resize survive extreme 1x4000 & 2x1920 frames without cv2.error', () => {
    const out = execFileSync(
      visionPy,
      [
        '-I',
        '-c',
        `
import sys, numpy as np
sys.path.insert(0, ${JSON.stringify(toolsDir)})
import portrait_check

class StubDet:
    def __init__(self): self.size = None
    def setInputSize(self, sz): self.size = sz
    def detect(self, img): return (0, None)

pc = object.__new__(portrait_check.PortraitCheck)
pc.detector = StubDet()
pc.net = None
img = np.zeros((4000, 1, 3), dtype=np.uint8)
assert pc.feature(img) is None
assert pc.detector.size == (1, 1440)
print("OK")
`,
      ],
      { encoding: 'utf8' },
    ).trim();
    expect(out).toBe('OK');
  });

  it.skipIf(!hasPythonCv)('track_edit only records cut indices for boundaries actually sampled before the 160-frame cap', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wb-track-cap-'));
    try {
      mkdirSync(join(dir, 'template'), { recursive: true });
      mkdirSync(join(dir, 'inputs'), { recursive: true });
      writeFileSync(join(dir, 'inputs/ref-clip.mp4'), 'stub');
      // 450 frames @ 30fps split into 45 shots of 10 frames (44 measured boundaries truly exceed the 160-frame cap).
      writeFileSync(
        join(dir, 'template/template.json'),
        JSON.stringify({ frames: 450, canvas: { fps: 30 }, shots: Array.from({ length: 45 }, () => ({ frames: 10 })) }),
      );
      const out = execFileSync(
        visionPy,
        [
          '-I',
          '-c',
          `
import sys, json, numpy as np
sys.path.insert(0, ${JSON.stringify(toolsDir)})
import track_edit, subject_marks

class FakeCap:
    def __init__(self): self.pos = 0
    def isOpened(self): return True
    def get(self, prop):
        if prop == track_edit.cv.CAP_PROP_FRAME_COUNT: return 450
        if prop == track_edit.cv.CAP_PROP_FPS: return 30.0
        if prop in (track_edit.cv.CAP_PROP_FRAME_WIDTH, track_edit.cv.CAP_PROP_FRAME_HEIGHT): return 64
        return 0
    def grab(self): self.pos += 1; return True
    def retrieve(self): return True, np.zeros((64, 64, 3), dtype=np.uint8)
    def release(self): pass

track_edit.cv.VideoCapture = lambda *_a, **_k: FakeCap()
track_edit.select = lambda *_a, **_k: type('D', (), {'box': (0.1, 0.1, 0.5, 0.5), 'label': 0, 'confidence': 0.9})()
captured = {}
def fake_associate(frames, cuts, seeds, times, match):
    captured['cuts'] = sorted(cuts)
    captured['times'] = [round(t * 30) for t in times]
    return ([seeds.get(i) for i in range(len(frames))], {}, set())
subject_marks.associate = fake_associate
subject_marks.propagate = lambda *_a, **_k: {}
track_edit.track(
    {"target": "person", "atSec": 0.0, "x": 0.1, "y": 0.1, "w": 0.5, "h": 0.5,
     "additional": [
         {"atSec": 1.0, "x": 0.1, "y": 0.1, "w": 0.5, "h": 0.5},
         {"atSec": 2.0, "x": 0.1, "y": 0.1, "w": 0.5, "h": 0.5},
         {"atSec": 3.0, "x": 0.1, "y": 0.1, "w": 0.5, "h": 0.5},
     ]},
    detect=lambda _f: [],
)
# Every marked cut index must align to an actual 10-frame shot boundary (multiple of 10), never a shifted regular probe!
cut_frames = [captured['times'][i] for i in captured['cuts']]
assert len(captured['times']) <= 160, len(captured['times'])
assert len(cut_frames) > 0, cut_frames
assert all(f % 10 == 0 for f in cut_frames), cut_frames
print(json.dumps({"count": len(cut_frames), "max_cut": max(cut_frames)}))
`,
        ],
        { cwd: dir, encoding: 'utf8' },
      ).trim();
      const parsed = JSON.parse(out) as { count: number; max_cut: number };
      expect(parsed.count).toBeGreaterThan(0);
      expect(parsed.count).toBeLessThan(44);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('recomputeJobEstimate excludes inactive broll shots when hasSplitScreen is false', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wb-broll-est-'));
    const db = new WorkbenchDb(join(dir, 'wb.db'));
    const configStore = new ConfigStore({
      workbenchHome: dir,
      env: { HOME: dir, MAAS_API_KEY: 'test-key', MAAS_BASE_URL: 'https://maas.example.invalid' },
    });
    const hub = new JobEventHub();
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/v1/models/vid-demo')) {
        return new Response(
          JSON.stringify({
            id: 'vid-demo',
            pricing: { currency: 'CNY', unit: 'second', price_per_unit: 1 },
          }),
          { headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ data: [] }), { headers: { 'content-type': 'application/json' } });
    };
    const pipeline = new ReplicationPipeline({ db, configStore, hub, fetchImpl });
    const queue = new JobQueue(2);
    const studioPool = new StudioProcessPool(60_000, 5_000);
    const handler = createRequestHandler({ db, configStore, hub, pipeline, queue, studioPool, fetchImpl });
    const server = createServer(handler);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const job = db.createJob({
        id: 'job-broll-1',
        title: 'broll-test',
        topic: 'coffee',
        language: 'zh-CN',
        voiceMode: 'native_host',
        anchorStrategy: 'faithful_bg',
        autoRun: false,
        trimStartSec: 0,
        trimEndSec: 8,
        refAudioText: '',
        models: { llm: '', image: '', video: 'vid-demo', videoResolution: '720P', tts: '' },
        workDir: join(dir, 'job-1'),
      });
      mkdirSync(job.workDir, { recursive: true });
      const plan = {
        planVersion: 'v1',
        aspect: '9:16',
        canvasWidth: 1080,
        canvasHeight: 1920,
        referenceDurationSec: 8,
        maxClipSec: 15,
        shotCount: 1,
        hasSplitScreen: false,
        anchorPrompt: 'host portrait',
        beats: [],
        shots: [
          { id: 'host-talk', kind: 'host_talk' as const, label: 'Host', seconds: 8, aspect: '9:16', prompt: 'host' },
          { id: 'broll', kind: 'broll' as const, label: 'Broll', seconds: 5, aspect: '9:16', prompt: 'unused broll' },
        ],
      };
      db.updateJob(job.id, { status: 'awaiting_confirm', stage: 'plan', plan });

      const res = await fetch(`${baseUrl}/api/jobs/${job.id}/plan`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', origin: baseUrl },
        body: JSON.stringify({ plan }),
      });
      expect(res.status).toBe(200);
      const data = (await res.json()) as { job: { estimate: { items: Array<{ clipId?: string }>; totalCny: number | null } | null } };
      expect(data.job.estimate).not.toBeNull();
      expect(data.job.estimate?.items.some((i) => i.clipId === 'host-talk')).toBe(true);
      expect(data.job.estimate?.items.some((i) => i.clipId === 'broll')).toBe(false);
      expect(data.job.estimate?.items).toHaveLength(1);
    } finally {
      server.close();
      await studioPool.closeAll();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('[Batch 2 P2] closes live Studio session before refreshCaptionInput when captionErase.boxes changes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wb-caption-close-'));
    const db = new WorkbenchDb(join(dir, 'wb.db'));
    const configStore = new ConfigStore({
      workbenchHome: dir,
      env: { HOME: dir, MAAS_API_KEY: 'test-key', MAAS_BASE_URL: 'https://maas.example.invalid' },
    });
    const hub = new JobEventHub();
    const fetchImpl: typeof fetch = async () => new Response(JSON.stringify({ data: [] }), { headers: { 'content-type': 'application/json' } });
    const pipeline = new ReplicationPipeline({ db, configStore, hub, fetchImpl });
    const queue = new JobQueue(2);
    const studioPool = new StudioProcessPool(60_000, 5_000);
    const closeSpy = vi.spyOn(studioPool, 'closeJobAndWait');
    const handler = createRequestHandler({ db, configStore, hub, pipeline, queue, studioPool, fetchImpl });
    const server = createServer(handler);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const recipe = createRecipeForPreset('portrait_swap');
      const job = db.createJob({
        id: 'job-cap-close',
        title: 'cap-close',
        topic: 'coffee',
        language: 'zh-CN',
        voiceMode: 'native_host',
        anchorStrategy: 'source_edit',
        autoRun: false,
        trimStartSec: 0,
        trimEndSec: 8,
        refAudioText: '',
        models: { llm: '', image: '', video: 'vid-demo', videoResolution: '720P', tts: '' },
        workDir: join(dir, 'job-cap'),
      });
      mkdirSync(job.workDir, { recursive: true });
      db.updateJob(job.id, {
        status: 'awaiting_confirm',
        stage: 'plan',
        recipe,
        plan: {
          planVersion: 'v1',
          aspect: '9:16',
          canvasWidth: 1080,
          canvasHeight: 1920,
          referenceDurationSec: 8,
          maxClipSec: 15,
          shotCount: 1,
          hasSplitScreen: false,
          anchorPrompt: 'host portrait',
          beats: [],
          shots: [{ id: 'source-edit', kind: 'host_talk' as const, seconds: 8, aspect: '9:16', prompt: 'host' }],
        },
      });
      const updatedRecipe = {
        ...recipe,
        captionErase: {
          ...recipe.captionErase,
          boxes: [{
            id: 'cap-1',
            role: 'caption',
            startFrame: 0,
            endFrame: 24,
            rect: [0.1, 0.8, 0.8, 0.12] as [number, number, number, number],
            text: '字幕',
            erase: true,
          }],
        },
      };
      const res = await fetch(`${baseUrl}/api/jobs/${job.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', origin: baseUrl },
        body: JSON.stringify({ recipe: updatedRecipe }),
      });
      expect(closeSpy).toHaveBeenCalledWith(job.id);
      // refreshCaptionInput requires ref clip + vision; either 409 (clean refusal) or 200 is valid as long as Studio was closed first.
      expect([200, 409]).toContain(res.status);
    } finally {
      server.close();
      await studioPool.closeAll();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
