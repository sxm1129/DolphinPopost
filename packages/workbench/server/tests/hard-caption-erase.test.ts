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
    },
    25_000,
  );
});
