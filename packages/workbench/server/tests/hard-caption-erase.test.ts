import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { detectTools } from '../config.ts';
import {
  appendEndCardCtaTail,
  loadTextCuesAsEraseBoxes,
  runHardCaptionErase,
} from '../hard-caption-erase.ts';
import { defaultChildRunner } from '../pipeline.ts';

const tools = detectTools(join(import.meta.dirname, '../../../..'));
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('S08 hard-caption erase (ref/text.json reuse) & post-QC end-card CTA', () => {
  it('maps ref/text.json TextCue roles into erase boxes protecting in-picture signage by default', () => {
    const workDir = mkdtempSync(join(tmpdir(), 'wb-erase-cues-'));
    dirs.push(workDir);
    mkdirSync(join(workDir, 'ref'), { recursive: true });
    writeFileSync(
      join(workDir, 'ref/text.json'),
      JSON.stringify({
        cues: [
          { text: '点击领取优惠', start: 0, end: 25, box: [0.1, 0.8, 0.8, 0.1], role: 'caption' },
          { text: '祥瑞礼盒', start: 0, end: 50, box: [0.4, 0.5, 0.2, 0.1], role: 'in-picture' },
          { text: '右下角角标', start: 10, end: 50, box: [0.75, 0.85, 0.2, 0.08], role: 'watermark' },
        ],
      }),
    );

    const boxes = loadTextCuesAsEraseBoxes(workDir);
    expect(boxes).toHaveLength(3);
    expect(boxes[0]!.erase).toBe(true);
    expect(boxes[0]!.role).toBe('caption');
    expect(boxes[1]!.erase).toBe(false);
    expect(boxes[1]!.role).toBe('in-picture');
    expect(boxes[2]!.erase).toBe(true);
    expect(boxes[2]!.role).toBe('watermark');
  });

  it.runIf(tools.ffmpegAvailable && Boolean(tools.vision?.python))(
    'erases burned caption region via OpenCV fallback and preserves audio/video streams',
    async () => {
      const workDir = mkdtempSync(join(tmpdir(), 'wb-erase-run-'));
      dirs.push(workDir);
      mkdirSync(join(workDir, 'inputs'), { recursive: true });
      const srcMp4 = join(workDir, 'inputs/ref-clip.mp4');
      execFileSync(tools.ffmpegBin, [
        '-y', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'color=c=darkgreen:s=320x180:r=25:d=3',
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=1',
        '-vf', 'drawbox=x=40:y=140:w=240:h=24:color=white:t=fill',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ac', '2',
        srcMp4,
      ]);

      const out = await runHardCaptionErase({
        inputClipAbs: srcMp4,
        workDir,
        boxes: [{ id: 'b1', role: 'caption', startFrame: 0, endFrame: 24, rect: [0.12, 0.77, 0.76, 0.15], text: 'bar', erase: true }],
        preferLama: false,
        tools,
        runner: defaultChildRunner,
        options: { cwd: workDir },
      });
      expect(out.ok).toBe(true);
      expect(out.report.engine).toBe('opencv_inpaint');
      expect(out.outputPath && existsSync(out.outputPath)).toBe(true);
      expect(statSync(out.outputPath!).size).toBeGreaterThan(1000);

      // Verify audio stream preserved AND white box region was erased toward darkgreen background.
      const ffprobeBin = tools.ffmpegBin === 'ffmpeg' ? 'ffprobe' : tools.ffmpegBin.replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1');
      const streams = execFileSync(
        ffprobeBin,
        ['-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', out.outputPath!],
        { encoding: 'utf8' },
      );
      expect(streams).toContain('audio');
      expect(streams).toContain('video');
      expect(Number(execFileSync(ffprobeBin, ['-v', 'error', '-select_streams', 'v:0',
        '-show_entries', 'stream=nb_frames', '-of', 'csv=p=0', out.outputPath!], { encoding: 'utf8' }))).toBe(75);
      const sampleMean = (file: string) => {
        const buf = execFileSync(tools.ffmpegBin, [
          '-v', 'error', '-i', file, '-frames:v', '1',
          '-vf', 'crop=200:12:60:146', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-',
        ]);
        let sum = 0;
        for (const v of buf) sum += v;
        return sum / Math.max(1, buf.length);
      };
      expect(sampleMean(srcMp4)).toBeGreaterThan(200);
      expect(sampleMean(out.outputPath!)).toBeLessThan(sampleMean(srcMp4) - 80);

      // Cache hit preserves real engine/fallback metadata; changing budget invalidates cache.
      const cached = await runHardCaptionErase({
        inputClipAbs: srcMp4,
        workDir,
        boxes: [{ id: 'b1', role: 'caption', startFrame: 0, endFrame: 24, rect: [0.12, 0.77, 0.76, 0.15], text: 'bar', erase: true }],
        preferLama: false,
        tools,
        runner: defaultChildRunner,
        options: { cwd: workDir },
      });
      expect(cached.ok).toBe(true);
      expect(cached.report.engine).toBe('opencv_inpaint');
      expect(cached.report.keyframesUsed).toBe(0);

      // Verify erase_captions.py reuses warped LaMa keyframe across static textured frames (calls == 1, not 10).
      const texFrame = join(workDir, 'inputs/tex.png');
      const texMp4 = join(workDir, 'inputs/tex-static.mp4');
      const reuseOut = join(workDir, 'inputs/ref-clip-reuse.mp4');
      execFileSync(tools.ffmpegBin, [
        '-y', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=25:d=0.1',
        '-frames:v', '1',
        '-vf', 'drawbox=x=40:y=140:w=240:h=24:color=white:t=fill',
        texFrame,
      ]);
      execFileSync(tools.ffmpegBin, [
        '-y', '-loglevel', 'error',
        '-loop', '1', '-t', '0.4', '-i', texFrame,
        '-r', '25', '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
        texMp4,
      ]);
      const scriptDir = join(tools.repoRoot, 'packages/workbench/tools');
      const pyTest = [
        'import json, sys',
        `sys.path.insert(0, ${JSON.stringify(scriptDir)})`,
        'import neural_plate as np_mod',
        'import erase_captions as ec',
        'def fake_predict(session, roi, mask_bool):',
        '    return ec._inpaint_opencv(roi, (mask_bool.astype("uint8") * 255))',
        'np_mod._session = lambda path: object()',
        'np_mod._predict = fake_predict',
        'sys.argv = ["erase_captions.py", json.dumps({"input": sys.argv[1], "output": sys.argv[2], "boxes": [{"startFrame": 0, "endFrame": 10, "rect": [0.12, 0.77, 0.76, 0.15]}], "preferLama": True, "lamaModel": "mock.onnx", "maxInferences": 24, "maxSec": 60})]',
        'ec.main()',
      ].join('\n');
      const pyStdout = execFileSync(tools.vision!.python, ['-I', '-c', pyTest, texMp4, reuseOut], {
        encoding: 'utf8',
      });
      const reuseReport = JSON.parse(pyStdout.trim().split('\n').pop()!);
      expect(reuseReport.ok).toBe(true);
      expect(reuseReport.engine).toBe('lama');
      expect(reuseReport.keyframesUsed).toBe(1);
    },
    25_000,
  );

  it.runIf(tools.ffmpegAvailable && Boolean(tools.vision?.python))(
    'renders CJK end-card CTA tail and appends cleanly post-QC with exact extended duration',
    async () => {
      const workDir = mkdtempSync(join(tmpdir(), 'wb-cta-'));
      dirs.push(workDir);
      mkdirSync(join(workDir, 'project/out'), { recursive: true });
      const mainMp4 = join(workDir, 'project/out/main.mp4');
      const finalMp4 = join(workDir, 'project/out/final.mp4');
      execFileSync(tools.ffmpegBin, [
        '-y', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'color=c=black:s=640x360:r=25:d=1',
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=1',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ac', '2',
        mainMp4,
      ]);

      const cta = await appendEndCardCtaTail({
        mainMp4Abs: mainMp4,
        finalMp4Abs: finalMp4,
        workDir,
        width: 640,
        height: 360,
        fps: 25,
        cta: { enabled: true, title: '限时特惠', subtitle: '点击下方链接立即下单', durationSec: 2 },
        tools,
        runner: defaultChildRunner,
        options: { cwd: workDir },
      });
      expect(cta.ok).toBe(true);
      expect(cta.ctaTailSec).toBe(2);
      const ffprobeBin = tools.ffmpegBin === 'ffmpeg' ? 'ffprobe' : tools.ffmpegBin.replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1');
      const probed = execFileSync(ffprobeBin, [
        '-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', finalMp4,
      ], { encoding: 'utf8' });
      expect(Number(probed.trim())).toBeCloseTo(3.0, 1);

      // Video-only main.mp4 without audio stream must also succeed by synthesizing silent audio.
      const silentMain = join(workDir, 'project/out/silent-main.mp4');
      const silentFinal = join(workDir, 'project/out/silent-final.mp4');
      execFileSync(tools.ffmpegBin, [
        '-y', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'color=c=black:s=640x360:r=25:d=1',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
        silentMain,
      ]);
      const silentCta = await appendEndCardCtaTail({
        mainMp4Abs: silentMain,
        finalMp4Abs: silentFinal,
        workDir,
        width: 640,
        height: 360,
        fps: 25,
        cta: { enabled: true, title: '了解更多', subtitle: '', durationSec: 2 },
        tools,
        runner: defaultChildRunner,
        options: { cwd: workDir },
      });
      expect(silentCta.ok).toBe(true);
      const silentDur = Number(
        execFileSync(ffprobeBin, [
          '-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', silentFinal,
        ], { encoding: 'utf8' }).trim(),
      );
      expect(silentDur).toBeCloseTo(3.0, 1);
      expect(existsSync(join(workDir, 'project/out/cta-card.png'))).toBe(false);
    },
    25_000,
  );

  it.runIf(Boolean(tools.vision?.python))(
    '[Batch 3] hardens Python tools: instance_check honest OCR, separate_audio guard, speaking_check corrupt ONNX/NaN fps, erase_captions NaN fps, track_edit inf frames, render_cta_card dim cap',
    () => {
      const workDir = mkdtempSync(join(tmpdir(), 'wb-b3-py-'));
      dirs.push(workDir);
      const toolsDir = join(tools.repoRoot, 'packages/workbench/tools');
      const py = tools.vision!.python;

      // 1. separate_audio: rejects flag-injection model name and ignores partial/tiny checkpoints.
      const fakeTorch = join(workDir, 'torch');
      const ckptDir = join(fakeTorch, 'hub/checkpoints');
      mkdirSync(ckptDir, { recursive: true });
      const dummyIn = join(workDir, 'in.wav');
      writeFileSync(dummyIn, 'wav');
      writeFileSync(join(ckptDir, '955717e8.th.part'), Buffer.alloc(1_500_000, 1));
      writeFileSync(join(ckptDir, '955717e8.th'), Buffer.alloc(100, 1));
      const badModelOut = execFileSync(
        py,
        ['-I', join(toolsDir, 'separate_audio.py'), JSON.stringify({ input: dummyIn, vocals: join(workDir, 'v.wav'), bgm: join(workDir, 'b.wav'), model: '--bad' })],
        { encoding: 'utf8', env: { ...process.env, TORCH_HOME: fakeTorch } },
      ).trim();
      expect(JSON.parse(badModelOut)).toEqual({ ok: false, error: 'invalid_model' });
      const partialOut = execFileSync(
        py,
        ['-I', join(toolsDir, 'separate_audio.py'), JSON.stringify({ input: dummyIn, vocals: join(workDir, 'v.wav'), bgm: join(workDir, 'b.wav') })],
        { encoding: 'utf8', env: { ...process.env, TORCH_HOME: fakeTorch } },
      ).trim();
      expect(JSON.parse(partialOut)).toEqual({ ok: false, error: 'unavailable' });
      // [Batch 3 R1] Valid htdemucs weights must NOT satisfy a different requested model (mdx_extra),
      // and htdemucs_6s.th must NOT satisfy htdemucs via substring match.
      writeFileSync(join(ckptDir, '955717e8-872229c6.th'), Buffer.alloc(1_500_000, 1));
      const wrongModelOut = execFileSync(
        py,
        ['-I', join(toolsDir, 'separate_audio.py'), JSON.stringify({ input: dummyIn, vocals: join(workDir, 'v.wav'), bgm: join(workDir, 'b.wav'), model: 'mdx_extra' })],
        { encoding: 'utf8', env: { ...process.env, TORCH_HOME: fakeTorch } },
      ).trim();
      expect(JSON.parse(wrongModelOut)).toEqual({ ok: false, error: 'unavailable' });
      const otherTorch = join(workDir, 'torch-sub');
      mkdirSync(join(otherTorch, 'hub/checkpoints'), { recursive: true });
      writeFileSync(join(otherTorch, 'hub/checkpoints/htdemucs_6s.th'), Buffer.alloc(1_500_000, 1));
      const substrOut = execFileSync(
        py,
        ['-I', join(toolsDir, 'separate_audio.py'), JSON.stringify({ input: dummyIn, vocals: join(workDir, 'v.wav'), bgm: join(workDir, 'b.wav'), model: 'htdemucs' })],
        { encoding: 'utf8', env: { ...process.env, TORCH_HOME: otherTorch } },
      ).trim();
      expect(JSON.parse(substrOut)).toEqual({ ok: false, error: 'unavailable' });

      // 2. render_cta_card: rejects oversized dimensions above 3840x2160 pixel cap and booleans.
      const overDim = execFileSync(
        py,
        ['-I', join(toolsDir, 'render_cta_card.py'), JSON.stringify({ width: 99999, height: 99999, output: join(workDir, 'huge.png') })],
        { encoding: 'utf8' },
      ).trim();
      expect(JSON.parse(overDim)).toEqual({ ok: false, error: 'invalid' });
      const boolDim = execFileSync(
        py,
        ['-I', join(toolsDir, 'render_cta_card.py'), JSON.stringify({ width: true, height: 480, output: join(workDir, 'bool.png') })],
        { encoding: 'utf8' },
      ).trim();
      expect(JSON.parse(boolDim)).toEqual({ ok: false, error: 'invalid' });

      // 3. speaking_check: handles corrupt ONNX + NaN fps cleanly (no crash/traceback).
      const fakeModel = join(workDir, 'bad.onnx');
      const fakeClip = join(workDir, 'clip.mp4');
      writeFileSync(fakeModel, 'not-an-onnx');
      writeFileSync(fakeClip, 'stub');
      const speakOut = execFileSync(
        py,
        [
          '-I',
          '-c',
          `import sys, json, pathlib
sys.path.insert(0, ${JSON.stringify(toolsDir)})
import speaking_check as sc
sc.YUNET_MODEL = pathlib.Path(${JSON.stringify(fakeModel)})
class Cap:
    def isOpened(self): return True
    def get(self, p):
        if p == sc.cv.CAP_PROP_FPS: return float('nan')
        if p == sc.cv.CAP_PROP_FRAME_WIDTH: return 1920
        if p == sc.cv.CAP_PROP_FRAME_HEIGHT: return 1080
        return 0
    def release(self): pass
sc.cv.VideoCapture = lambda *_a, **_k: Cap()
sys.argv = ['speaking_check.py', json.dumps({'clip': ${JSON.stringify(fakeClip)}, 'shots': [{'fromSec': 0, 'toSec': 1}], 'speech': []})]
sc.main()`,
        ],
        { encoding: 'utf8' },
      ).trim();
      expect(JSON.parse(speakOut)).toEqual({ ok: false, error: 'model_load_failed' });
      // [Batch 3 R1] NaN width/height and t * fps overflow must not crash.
      const nanDimOut = execFileSync(
        py,
        [
          '-I',
          '-c',
          `import sys, json, pathlib
sys.path.insert(0, ${JSON.stringify(toolsDir)})
import speaking_check as sc
sc.YUNET_MODEL = pathlib.Path(${JSON.stringify(fakeModel)})
class Cap:
    def isOpened(self): return True
    def get(self, p):
        if p == sc.cv.CAP_PROP_FRAME_WIDTH: return float('nan')
        if p == sc.cv.CAP_PROP_FRAME_HEIGHT: return 1080
        return 25.0
    def release(self): pass
sc.cv.VideoCapture = lambda *_a, **_k: Cap()
sys.argv = ['speaking_check.py', json.dumps({'clip': ${JSON.stringify(fakeClip)}, 'shots': [], 'speech': []})]
sc.main()`,
        ],
        { encoding: 'utf8' },
      ).trim();
      expect(JSON.parse(nanDimOut)).toEqual({ ok: false, error: 'bad_dimensions' });
      const overflowOut = execFileSync(
        py,
        [
          '-I',
          '-c',
          `import sys, json, pathlib
sys.path.insert(0, ${JSON.stringify(toolsDir)})
import speaking_check as sc
sc.YUNET_MODEL = pathlib.Path(${JSON.stringify(fakeModel)})
class Det:
    def detect(self, _f): return (0, None)
class Cap:
    def isOpened(self): return True
    def get(self, p):
        if p == sc.cv.CAP_PROP_FPS: return 25.0
        if p == sc.cv.CAP_PROP_FRAME_WIDTH: return 320
        if p == sc.cv.CAP_PROP_FRAME_HEIGHT: return 240
        return 0
    def set(self, *_a): pass
    def read(self): return False, None
    def release(self): pass
sc.cv.VideoCapture = lambda *_a, **_k: Cap()
sc.cv.FaceDetectorYN.create = lambda *_a, **_k: Det()
sys.argv = ['speaking_check.py', json.dumps({'clip': ${JSON.stringify(fakeClip)}, 'shots': [{'fromSec': 0, 'toSec': 1e308}, {'fromSec': None, 'toSec': 1}], 'speech': [{'start': 0, 'end': 1}]})]
sc.main()`,
        ],
        { encoding: 'utf8' },
      ).trim();
      expect(JSON.parse(overflowOut)).toEqual({
        ok: true,
        shots: [
          { shotIndex: 0, speakingOnCamera: false },
          { shotIndex: 1, speakingOnCamera: false },
        ],
      });

      // 4. track_edit: rejects inf frame count cleanly without OverflowError.
      mkdirSync(join(workDir, 'inputs'), { recursive: true });
      writeFileSync(join(workDir, 'inputs/ref-clip.mp4'), 'stub');
      const trackOut = execFileSync(
        py,
        [
          '-I',
          '-c',
          `import sys, json
sys.path.insert(0, ${JSON.stringify(toolsDir)})
import track_edit as te
class Cap:
    def get(self, p):
        if p == te.cv.CAP_PROP_FRAME_COUNT: return float('inf')
        if p == te.cv.CAP_PROP_FPS: return 25.0
        return 320
    def release(self): pass
te.cv.VideoCapture = lambda *_a, **_k: Cap()
print(json.dumps(te.track({'target': 'person', 'atSec': 0, 'x': 0.1, 'y': 0.1, 'w': 0.3, 'h': 0.3}, detect=lambda _f: [])))`,
        ],
        { cwd: workDir, encoding: 'utf8' },
      ).trim();
      expect(JSON.parse(trackOut)).toEqual({ error: 'unavailable' });
      // [Batch 3 R1] NaN frame width must return unavailable instead of propagating to usable_heads.
      const trackNanWOut = execFileSync(
        py,
        [
          '-I',
          '-c',
          `import sys, json
sys.path.insert(0, ${JSON.stringify(toolsDir)})
import track_edit as te
class Cap:
    def get(self, p):
        if p == te.cv.CAP_PROP_FRAME_WIDTH: return float('nan')
        if p == te.cv.CAP_PROP_FRAME_COUNT: return 100.0
        if p == te.cv.CAP_PROP_FPS: return 25.0
        return 320
    def release(self): pass
te.cv.VideoCapture = lambda *_a, **_k: Cap()
print(json.dumps(te.track({'target': 'person', 'atSec': 0, 'x': 0.1, 'y': 0.1, 'w': 0.3, 'h': 0.3}, detect=lambda _f: [])))`,
        ],
        { cwd: workDir, encoding: 'utf8' },
      ).trim();
      expect(JSON.parse(trackNanWOut)).toEqual({ error: 'unavailable' });

      // 5. instance_check: honest product OCR (available=False, matchedRatio=0.0) with real aspectDrift.
      const icOut = execFileSync(
        py,
        [
          '-I',
          '-c',
          `import sys, json, numpy as np
sys.path.insert(0, ${JSON.stringify(toolsDir)})
import instance_check as ic
class R:
    image = np.zeros((100, 100, 3), dtype=np.uint8)
    objects = []
    def detect(self, img): return [(1, 0.9, (10, 10, 60, 110))]
    def encode(self, imgs): return np.ones((len(imgs), 4), dtype=np.float32)
ic.target_crop = lambda *_a, **_k: np.zeros((100, 50, 3), dtype=np.uint8)
ref = [(0.0, np.zeros((100, 100, 3), dtype=np.uint8))]
track = {'label': 1, 'points': [{'t': 0.0, 'box': [0.1, 0.1, 0.5, 0.5], 'others': []}]}
win = {'reference': {'from': 0.0, 'to': 1.0}, 'other': {'from': 0.0, 'to': 1.0}, 'edit': {'target': 'object'}}
print(json.dumps(ic.inspect_track(R(), track, win, ref, ref)))`,
        ],
        { encoding: 'utf8' },
      ).trim();
      const icReport = JSON.parse(icOut) as { product: { available: boolean; matchedRatio: number; missingKeywords: string[]; aspectDrift: number } };
      expect(icReport.product.available).toBe(false);
      expect(icReport.product.matchedRatio).toBe(0);
      expect(icReport.product.missingKeywords).toEqual([]);
      expect(icReport.product.aspectDrift).toBeGreaterThan(0.22);

      // 6. erase_captions: handles NaN fps cleanly without crashing int(round(fps * 0.75)).
      const dummySrc = join(workDir, 'src.mp4');
      writeFileSync(dummySrc, 'stub');
      const eraseOut = execFileSync(
        py,
        [
          '-I',
          '-c',
          `import sys, json
sys.path.insert(0, ${JSON.stringify(toolsDir)})
import erase_captions as ec
class Cap:
    def isOpened(self): return True
    def get(self, p):
        if p == ec.cv.CAP_PROP_FPS: return float('nan')
        if p == ec.cv.CAP_PROP_FRAME_WIDTH: return 64
        if p == ec.cv.CAP_PROP_FRAME_HEIGHT: return 64
        return 0
    def read(self): return False, None
    def release(self): pass
class W:
    def isOpened(self): return True
    def write(self, _f): pass
    def release(self): pass
ec.cv.VideoCapture = lambda *_a, **_k: Cap()
ec.cv.VideoWriter = lambda *_a, **_k: W()
sys.argv = ['erase_captions.py', json.dumps({'input': ${JSON.stringify(dummySrc)}, 'output': ${JSON.stringify(join(workDir, 'out.mp4'))}, 'boxes': [{'startFrame': 0, 'endFrame': 1, 'rect': [0.1, 0.8, 0.5, 0.1]}], 'preferLama': False})]
ec.main()`,
        ],
        { encoding: 'utf8' },
      ).trim();
      expect(JSON.parse(eraseOut)).toEqual({ ok: false, error: 'empty_output' });
    },
  );

  it('[Batch 3 R1] degrades gracefully on internal runner timeout while rethrowing caller cancellation', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'wb-b3-timeout-'));
    dirs.push(workDir);
    mkdirSync(join(workDir, 'inputs'), { recursive: true });
    const srcMp4 = join(workDir, 'inputs/ref-clip.mp4');
    writeFileSync(srcMp4, 'video-bytes');

    const fakeTimeoutRunner = async () => {
      throw new DOMException('timed out', 'TimeoutError');
    };
    const degraded = await runHardCaptionErase({
      inputClipAbs: srcMp4,
      workDir,
      boxes: [{ id: 'b1', role: 'caption', startFrame: 0, endFrame: 10, rect: [0.1, 0.8, 0.5, 0.1], text: 'hi', erase: true }],
      tools,
      runner: fakeTimeoutRunner,
      options: { cwd: workDir },
    });
    expect(degraded.ok).toBe(false);
    expect(degraded.report.fallbackReason).toContain('超时');

    const ac = new AbortController();
    ac.abort(new Error('user cancelled'));
    await expect(
      runHardCaptionErase({
        inputClipAbs: srcMp4,
        workDir,
        boxes: [{ id: 'b1', role: 'caption', startFrame: 0, endFrame: 10, rect: [0.1, 0.8, 0.5, 0.1], text: 'hi', erase: true }],
        tools,
        runner: async (_cmd, _args, opts) => {
          opts?.signal?.throwIfAborted();
          return { code: 0, stdout: '', stderr: '' };
        },
        options: { cwd: workDir, signal: ac.signal },
      }),
    ).rejects.toThrow('user cancelled');
  });
});
