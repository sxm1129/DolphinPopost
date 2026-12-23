import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { buildSecondaryCompositeFilter, composeMasterClip, type ComposerRunner } from '../composer.ts';

const execFileAsync = promisify(execFile);

function hasFfmpeg(): boolean {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

const realRunner: ComposerRunner = async (cmd, args, opts) => {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, {
      cwd: opts.cwd,
      env: opts.env,
      signal: opts.signal,
    });
    return { code: 0, stdout: String(stdout), stderr: String(stderr) };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string; message?: string };
    return {
      code: typeof e.code === 'number' ? e.code : 1,
      stdout: String(e.stdout ?? ''),
      stderr: String(e.stderr ?? e.message ?? ''),
    };
  }
};

function probeStreams(filePath: string): {
  duration: number;
  width: number;
  height: number;
  audioStreams: Array<{ sample_rate?: string; codec_name?: string }>;
} {
  const out = execFileSync(
    'ffprobe',
    ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,codec_name,width,height,sample_rate', '-of', 'json', filePath],
    { encoding: 'utf8' },
  );
  const parsed = JSON.parse(out) as {
    format: { duration: string };
    streams: Array<{ codec_type: string; codec_name?: string; width?: number; height?: number; sample_rate?: string }>;
  };
  const v = parsed.streams.find((s) => s.codec_type === 'video')!;
  const a = parsed.streams.filter((s) => s.codec_type === 'audio');
  return {
    duration: Number(parsed.format.duration),
    width: v.width ?? 0,
    height: v.height ?? 0,
    audioStreams: a,
  };
}

function samplePixelRgb(filePath: string, sec: number, x: number, y: number, w = 160): [number, number, number] {
  const buf = execFileSync('ffmpeg', [
    '-v', 'error', '-ss', String(sec), '-i', filePath, '-frames:v', '1',
    '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1',
  ]);
  const idx = (y * w + x) * 3;
  return [buf[idx] ?? 0, buf[idx + 1] ?? 0, buf[idx + 2] ?? 0];
}

function makeColorMp4(path: string, color: string, durationSec: number, withAudioRate?: number): void {
  const args = ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', `color=c=${color}:s=160x284:r=24:d=${durationSec}`];
  if (withAudioRate) {
    args.push('-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=${withAudioRate}:duration=${durationSec}`);
    args.push('-c:a', 'aac', '-ar', String(withAudioRate));
  }
  args.push('-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', path);
  execFileSync('ffmpeg', args);
}

describe('composer', () => {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  it('builds deterministic filtergraphs for split_screen, overlay, and cutaway modes', () => {
    const fg = buildSecondaryCompositeFilter(576, 1024, [
      { id: 's1', path: '/a.mp4', mode: 'split_screen', startSec: 1, endSec: 3 },
      { id: 's2', path: '/b.mp4', mode: 'overlay', startSec: 4, endSec: 6 },
      { id: 's3', path: '/c.mp4', mode: 'cutaway', startSec: 7, endSec: 9 },
    ]);
    expect(fg).toContain('vstack=inputs=2');
    expect(fg).toContain("between(t,1,3)");
    expect(fg).toContain("between(t,4,6)");
    expect(fg).toContain("between(t,7,9)");
    expect(fg).toContain('[vout]');
  });

  it.skipIf(!hasFfmpeg())('concatenates >duration clips with stray audio stripped in clone_narration and composites overlay + cutaway', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wb-comp-clone-'));
    dirs.push(dir);
    const h1 = join(dir, 'h1.mp4');
    const h2 = join(dir, 'h2.mp4');
    const h3 = join(dir, 'h3.mp4');
    const secOverlay = join(dir, 'ov.mp4');
    const secCut = join(dir, 'cut.mp4');
    const out = join(dir, 'out.mp4');

    // Simulate upstream returning 4.458s with stray 32kHz audio despite generate_audio:false
    makeColorMp4(h1, 'red', 4.458, 32000);
    makeColorMp4(h2, 'red', 4.458, 32000);
    makeColorMp4(h3, 'red', 4.458, 32000);
    makeColorMp4(secOverlay, 'yellow', 3.0, 32000);
    makeColorMp4(secCut, 'green', 3.0, 32000);

    await composeMasterClip({
      workDir: dir,
      ffmpegBin: 'ffmpeg',
      ffmpegEnv: process.env,
      runner: realRunner,
      width: 160,
      height: 284,
      fps: 24,
      stripHostAudio: true,
      hostClips: [
        { path: h1, targetDurationSec: 4, hasAudio: true },
        { path: h2, targetDurationSec: 4, hasAudio: true },
        { path: h3, targetDurationSec: 4, hasAudio: true },
      ],
      secondaryClips: [
        { id: 'ov-1', path: secOverlay, mode: 'overlay', startSec: 2, endSec: 4 },
        { id: 'cut-1', path: secCut, mode: 'cutaway', startSec: 6, endSec: 8 },
      ],
      outPath: out,
    });

    expect(existsSync(out)).toBe(true);
    const info = probeStreams(out);
    expect(info.width).toBe(160);
    expect(info.height).toBe(284);
    expect(Math.abs(info.duration - 12)).toBeLessThan(0.25);
    expect(info.audioStreams).toHaveLength(0);

    // Frame at 1s: pure red host
    const [r1, g1, b1] = samplePixelRgb(out, 1.0, 80, 140);
    expect(r1).toBeGreaterThan(180);
    expect(g1).toBeLessThan(60);
    expect(b1).toBeLessThan(60);

    // Frame at 3s: overlay bottom-right corner yellow, top-left red
    const [rTop, gTop] = samplePixelRgb(out, 3.0, 16, 16);
    expect(rTop).toBeGreaterThan(180);
    expect(gTop).toBeLessThan(60);
    const [rBr, gBr, bBr] = samplePixelRgb(out, 3.0, 130, 240);
    expect(rBr).toBeGreaterThan(180);
    expect(gBr).toBeGreaterThan(180);
    expect(bBr).toBeLessThan(80);

    // Frame at 7s: full-screen green cutaway
    const [rCut, gCut] = samplePixelRgb(out, 7.0, 80, 140);
    expect(gCut).toBeGreaterThan(100);
    expect(rCut).toBeLessThan(60);
  }, 30_000);

  it.skipIf(!hasFfmpeg())('fits wide secondary footage directly to portrait split and overlay panels without losing its side stripes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wb-comp-panel-'));
    dirs.push(dir);
    const host = join(dir, 'host.mp4');
    const wide = join(dir, 'wide.mp4');
    const out = join(dir, 'out.mp4');
    makeColorMp4(host, 'black', 4);
    execFileSync('ffmpeg', [
      '-y', '-loglevel', 'error', '-f', 'lavfi', '-i',
      'color=blue:s=240x180:r=24:d=0.5,drawbox=x=0:y=0:w=64:h=ih:color=red:t=fill',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', wide,
    ]);
    await composeMasterClip({
      workDir: dir, ffmpegBin: 'ffmpeg', ffmpegEnv: process.env, runner: realRunner,
      width: 180, height: 320, fps: 24, stripHostAudio: true,
      hostClips: [{ path: host, targetDurationSec: 4, hasAudio: false }],
      secondaryClips: [
        { id: 'split', path: wide, mode: 'split_screen', startSec: 0, endSec: 1.5 },
        { id: 'pip', path: wide, mode: 'overlay', startSec: 2, endSec: 3.5 },
      ],
      outPath: out,
    });
    // A 180x320 intermediate would crop out the entire stripe. Both panels retain it, even on a loop.
    expect(samplePixelRgb(out, 1, 14, 250, 180)[0]).toBeGreaterThan(180);
    expect(samplePixelRgb(out, 1, 90, 250, 180)[2]).toBeGreaterThan(180);
    expect(samplePixelRgb(out, 3, 96, 260, 180)[0]).toBeGreaterThan(180);
    expect(samplePixelRgb(out, 3, 130, 260, 180)[2]).toBeGreaterThan(180);
  }, 30_000);

  it.skipIf(!hasFfmpeg())('concatenates native_host clips with mismatched audio sample rates and executes split_screen', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wb-comp-native-'));
    dirs.push(dir);
    const h1 = join(dir, 'h1.mp4');
    const h2 = join(dir, 'h2.mp4');
    const sp = join(dir, 'split.mp4');
    const out = join(dir, 'out.mp4');

    makeColorMp4(h1, 'red', 4.3, 32000);
    makeColorMp4(h2, 'red', 4.2, 44100);
    makeColorMp4(sp, 'blue', 3.0, 32000);

    await composeMasterClip({
      workDir: dir,
      ffmpegBin: 'ffmpeg',
      ffmpegEnv: process.env,
      runner: realRunner,
      width: 160,
      height: 284,
      fps: 24,
      stripHostAudio: false,
      hostClips: [
        { path: h1, targetDurationSec: 4, hasAudio: true },
        { path: h2, targetDurationSec: 4, hasAudio: true },
      ],
      secondaryClips: [{ id: 'split-1', path: sp, mode: 'split_screen', startSec: 2, endSec: 5 }],
      outPath: out,
    });

    const info = probeStreams(out);
    expect(Math.abs(info.duration - 8)).toBeLessThan(0.25);
    expect(info.audioStreams).toHaveLength(1);
    expect(info.audioStreams[0]?.sample_rate).toBe('48000');

    // Frame at 3.5s: top red, bottom blue
    const [rTop, , bTop] = samplePixelRgb(out, 3.5, 80, 40);
    expect(rTop).toBeGreaterThan(180);
    expect(bTop).toBeLessThan(60);
    const [rBot, , bBot] = samplePixelRgb(out, 3.5, 80, 230);
    expect(bBot).toBeGreaterThan(180);
    expect(rBot).toBeLessThan(60);
  }, 30_000);

  it.skipIf(!hasFfmpeg())('keeps every reference cut on its frame despite AAC padding between short shots', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wb-comp-cuts-'));
    dirs.push(dir);
    const red = join(dir, 'red.mp4'), blue = join(dir, 'blue.mp4'), out = join(dir, 'out.mp4');
    makeColorMp4(red, 'red', 1, 44100);
    makeColorMp4(blue, 'blue', 1, 48000);
    const count = 9, frames = 8, fps = 30;
    await composeMasterClip({
      workDir: dir, ffmpegBin: 'ffmpeg', ffmpegEnv: process.env, runner: realRunner,
      width: 160, height: 284, fps, stripHostAudio: false, secondaryClips: [], outPath: out,
      hostClips: Array.from({ length: count }, (_, i) => ({
        path: i % 2 ? blue : red, targetDurationSec: frames / fps, hasAudio: true,
      })),
      templateClock: { frames: frames * count, fps, lastShotFrames: frames },
    });
    expect(probeStreams(out).audioStreams).toHaveLength(1);
    const rgb = execFileSync('ffmpeg', ['-v', 'error', '-i', out, '-vf', 'scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1']);
    expect(rgb.length).toBe(3 * frames * count);
    const cuts = Array.from({ length: count * frames - 1 }, (_, i) => i + 1)
      .filter(i => (rgb[3 * i]! > 128) !== (rgb[3 * (i - 1)]! > 128));
    expect(cuts).toEqual(Array.from({ length: count - 1 }, (_, i) => (i + 1) * frames));
  }, 20000);

  it('fails cleanly when native_host segment lacks audio', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wb-comp-noaudio-'));
    dirs.push(dir);
    await expect(
      composeMasterClip({
        workDir: dir,
        ffmpegBin: 'ffmpeg',
        ffmpegEnv: process.env,
        runner: realRunner,
        width: 160,
        height: 284,
        fps: 24,
        stripHostAudio: false,
        hostClips: [{ path: join(dir, 'h1.mp4'), targetDurationSec: 4, hasAudio: false }],
        secondaryClips: [],
        outPath: join(dir, 'out.mp4'),
      }),
    ).rejects.toThrow(/无有效音轨/);
  });

  it.skipIf(!hasFfmpeg())('covers every template frame after joining fractional 24 fps host clips without a final encode', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wb-comp-frames-'));
    dirs.push(dir);
    const host = join(dir, 'host.mp4');
    const out = join(dir, 'out.mp4');
    makeColorMp4(host, 'red', 11);
    for (const frames of [603, 606, 618, 621]) {
      const duration = frames / 30;
      const clip = { path: host, targetDurationSec: duration / 2, hasAudio: false };
      let encodes = 0;
      await composeMasterClip({
        workDir: dir,
        ffmpegBin: 'ffmpeg',
        ffmpegEnv: process.env,
        runner: (...args) => {
          encodes++;
          return realRunner(...args);
        },
        width: 160,
        height: 284,
        fps: 24,
        stripHostAudio: true,
        hostClips: [clip, clip],
        secondaryClips: [],
        outPath: out,
        targetTotalDurationSec: duration,
      });
      const decoded = execFileSync('ffprobe', [
        '-v', 'error', '-select_streams', 'v:0', '-count_frames', '-show_entries', 'stream=nb_read_frames',
        '-of', 'csv=p=0', out,
      ], { encoding: 'utf8' });
      expect(Number(decoded)).toBeGreaterThanOrEqual(Math.round(((frames - 1) * 24) / 30) + 1);
      expect(Number(decoded)).toBeLessThanOrEqual(Math.ceil(duration * 24));
      expect(encodes).toBe(3);
    }
  }, 30_000);

  it.skipIf(!hasFfmpeg())('[R1] respects targetTotalDurationSec even when secondary clips are present', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wb-comp-target-'));
    dirs.push(dir);
    const h1 = join(dir, 'h1.mp4');
    const sec = join(dir, 'sec.mp4');
    const out = join(dir, 'out.mp4');
    makeColorMp4(h1, 'red', 6.0, 32000);
    makeColorMp4(sec, 'green', 3.0, 32000);

    await composeMasterClip({
      workDir: dir,
      ffmpegBin: 'ffmpeg',
      ffmpegEnv: process.env,
      runner: realRunner,
      width: 160,
      height: 284,
      fps: 24,
      stripHostAudio: true,
      hostClips: [{ path: h1, targetDurationSec: 6, hasAudio: false }],
      secondaryClips: [{ id: 'c1', path: sec, mode: 'cutaway', startSec: 1, endSec: 3 }],
      outPath: out,
      targetTotalDurationSec: 4.5,
    });
    const info = probeStreams(out);
    expect(Math.abs(info.duration - 4.5)).toBeLessThan(0.2);
  }, 30_000);

  it.skipIf(!hasFfmpeg())('[P2/Opt] resets non-zero PTS, recovers after secondary window, renders landscape hstack, and skips redundant 4th encode', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wb-comp-opt-'));
    dirs.push(dir);
    const hOffset = join(dir, 'h-offset.mp4');
    const secBlue = join(dir, 'sec-blue.mp4');
    const outLand = join(dir, 'out-land.mp4');

    // Landscape clips with non-zero output_ts_offset (start_time = 2.0s)
    execFileSync('ffmpeg', [
      '-y', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'color=c=red:s=320x180:r=24:d=5',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=32000:duration=5',
      '-output_ts_offset', '2.0',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ar', '32000',
      hOffset,
    ]);
    execFileSync('ffmpeg', [
      '-y', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'color=c=blue:s=320x180:r=24:d=3',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      secBlue,
    ]);

    const ffmpegCalls: string[][] = [];
    const trackingRunner: ComposerRunner = async (cmd, args, opts) => {
      ffmpegCalls.push([...args]);
      return realRunner(cmd, args, opts);
    };

    await composeMasterClip({
      workDir: dir,
      ffmpegBin: 'ffmpeg',
      ffmpegEnv: process.env,
      runner: trackingRunner,
      width: 320,
      height: 180,
      fps: 24,
      stripHostAudio: false,
      hostClips: [{ path: hOffset, targetDurationSec: 5, hasAudio: true }],
      secondaryClips: [{ id: 'sp-land', path: secBlue, mode: 'split_screen', startSec: 1.5, endSec: 3.0 }],
      outPath: outLand,
      targetTotalDurationSec: 5,
    });

    // Must skip redundant composite-final encode when host duration already matches targetTotalDurationSec.
    expect(ffmpegCalls.some((a) => a.join(' ').includes('composited-pre-trim.mp4'))).toBe(false);
    // Normalize step resets PTS for both video and audio.
    expect(ffmpegCalls[0]!.join(' ')).toContain('setpts=PTS-STARTPTS');
    expect(ffmpegCalls[0]!.join(' ')).toContain('asetpts=PTS-STARTPTS');

    const info = probeStreams(outLand);
    expect(info.width).toBe(320);
    expect(info.height).toBe(180);
    expect(Math.abs(info.duration - 5)).toBeLessThan(0.2);
    expect(info.audioStreams[0]?.sample_rate).toBe('48000');

    // Pre-window (0.5s): pure red right side
    const [rPre, , bPre] = samplePixelRgb(outLand, 0.5, 260, 90, 320);
    expect(rPre).toBeGreaterThan(180);
    expect(bPre).toBeLessThan(60);

    // Inside landscape hstack window (2.2s): left red, right blue
    const [rLeft, , bLeft] = samplePixelRgb(outLand, 2.2, 60, 90, 320);
    expect(rLeft).toBeGreaterThan(180);
    expect(bLeft).toBeLessThan(60);
    const [rRight, , bRight] = samplePixelRgb(outLand, 2.2, 260, 90, 320);
    expect(bRight).toBeGreaterThan(180);
    expect(rRight).toBeLessThan(60);

    // Post-window recovery (4.0s): back to pure red right side
    const [rPost, , bPost] = samplePixelRgb(outLand, 4.0, 260, 90, 320);
    expect(rPost).toBeGreaterThan(180);
    expect(bPost).toBeLessThan(60);
  }, 30_000);
});
