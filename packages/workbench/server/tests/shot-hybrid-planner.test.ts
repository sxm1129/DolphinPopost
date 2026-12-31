import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { detectTools } from '../config.ts';
import { defaultChildRunner } from '../pipeline.ts';
import { verifyClock } from '../layer-edit.ts';
import {
  applyCrossWindowConsistencyPrompt,
  assembleHybridTimeline,
  buildHybridWindowPlan,
  clipWindowRange,
  trimWindowBackToContent,
} from '../shot-hybrid-planner.ts';

const tools = detectTools(join(import.meta.dirname, '../../../..'));
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('S09/S10 shot-hybrid-planner: WindowGroup clustering, <4s context padding & FFmpeg assembly', () => {
  it('clusters consecutive local_edit shots <=15s and symmetrically pads isolated <4s shots', () => {
    const shots = [
      { shotIndex: 0, fromSec: 0, toSec: 6 },
      { shotIndex: 1, fromSec: 6, toSec: 12 }, // merges with shot 0 (12s <= 15s)
      { shotIndex: 2, fromSec: 12, toSec: 17 }, // user_broll_replace separates shot 3
      { shotIndex: 3, fromSec: 17, toSec: 20.12 }, // isolated 3.12s shot
      { shotIndex: 4, fromSec: 20.12, toSec: 28 },
    ];
    const plan = buildHybridWindowPlan(
      shots,
      [
        { shotIndex: 0, policy: 'local_edit' },
        { shotIndex: 1, policy: 'local_edit' },
        { shotIndex: 2, policy: 'user_broll_replace' },
        { shotIndex: 3, policy: 'local_edit' },
        { shotIndex: 4, policy: 'keep_original' },
      ],
      28,
    );

    expect(plan.windowGroups).toHaveLength(2);
    expect(plan.zeroFeeShotCount).toBe(2);
    expect(plan.windowGroups[0]!.shotIndices).toEqual([0, 1]);
    expect(plan.windowGroups[0]!.contentDurationSec).toBeCloseTo(12.0, 2);

    const padded = plan.windowGroups[1]!;
    expect(padded.shotIndices).toEqual([3]);
    expect(padded.contentDurationSec).toBeCloseTo(3.12, 2);
    expect(padded.editDurationSec).toBeCloseTo(4.0, 2);
    expect(padded.padBeforeSec).toBeCloseTo(0.44, 2);
    expect(padded.padAfterSec).toBeCloseTo(0.44, 2);
    expect(padded.protectedRanges).toHaveLength(2);
    expect(padded.paddingNote).toContain('0.88s');
    expect(plan.consistencyHint).toContain('2 个局部编辑段');

    const prompt = applyCrossWindowConsistencyPrompt('替换人物', padded, plan.windowGroups.length);
    expect(prompt).toContain('跨段一致性约束');
    expect(prompt).toContain('上下文补齐帧');
  });

  it('clamps padding near start of video and flags >15s single shots as oversize', () => {
    const startPlan = buildHybridWindowPlan(
      [
        { shotIndex: 0, fromSec: 0, toSec: 2.0 },
        { shotIndex: 1, fromSec: 2.0, toSec: 19.0 }, // 17s single shot (>15s)
      ],
      [
        { shotIndex: 0, policy: 'local_edit' },
        { shotIndex: 1, policy: 'local_edit' },
      ],
      19.0,
    );
    expect(startPlan.windowGroups[0]!.editFromSec).toBe(0);
    expect(startPlan.windowGroups[0]!.editToSec).toBe(4);
    expect(startPlan.windowGroups[0]!.padAfterSec).toBe(2);
    expect(startPlan.oversizeShots).toEqual([1]);
    expect(startPlan.warnings.some((w) => w.includes('超过 15s'))).toBe(true);

    const shortTotal = buildHybridWindowPlan([{ shotIndex: 0, fromSec: 0, toSec: 2.5 }], undefined, 2.5);
    expect(shortTotal.warnings.some((w) => w.includes('不足 4s'))).toBe(true);

    // Overlapping shots (e.g. main host 0-10s + broll 1.5-5.2s + next host 10-14s) must track batchMaxEnd.
    const overlapPlan = buildHybridWindowPlan(
      [
        { shotIndex: 0, fromSec: 0, toSec: 10 },
        { shotIndex: 1, fromSec: 1.5, toSec: 5.2 },
        { shotIndex: 2, fromSec: 10, toSec: 14 },
      ],
      undefined,
      14,
    );
    expect(overlapPlan.windowGroups).toHaveLength(1);
    expect(overlapPlan.windowGroups[0]!.contentToSec).toBeCloseTo(14, 2);
  });

  it.runIf(tools.ffmpegAvailable)(
    'clips, context-trims, and assembles mixed audio/video-only segments within <=1 frame drift',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'wb-hybrid-'));
      dirs.push(dir);
      mkdirSync(dir, { recursive: true });
      const src = join(dir, 'src.mp4');
      const winPadded = join(dir, 'win-padded.mp4');
      const winTrimmed = join(dir, 'win-trimmed.mp4');
      const brollSilent = join(dir, 'broll-silent.mp4');
      const master = join(dir, 'master.mp4');
      const ffprobeBin = tools.ffmpegBin === 'ffmpeg' ? 'ffprobe' : tools.ffmpegBin.replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1');

      execFileSync(tools.ffmpegBin, [
        '-y', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'color=c=navy:s=320x180:r=25:d=5',
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=5',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ac', '2',
        src,
      ]);
      // Video-only b-roll clip (no audio stream)
      execFileSync(tools.ffmpegBin, [
        '-y', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'color=c=teal:s=640x360:r=30:d=1.5',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
        brollSilent,
      ]);

      const clipped = await clipWindowRange({
        srcClipAbs: src,
        outAbs: winPadded,
        fromSec: 0.5,
        toSec: 4.5,
        fps: 25,
        ffmpegBin: tools.ffmpegBin,
        runner: defaultChildRunner,
        options: { cwd: dir },
      });
      expect(clipped.ok).toBe(true);

      const badFps = await clipWindowRange({
        srcClipAbs: src,
        outAbs: join(dir, 'bad-fps.mp4'),
        fromSec: 0.5,
        toSec: 1.5,
        fps: 0,
        ffmpegBin: tools.ffmpegBin,
        runner: defaultChildRunner,
        options: { cwd: dir },
      });
      expect(badFps.ok).toBe(false);

      // CFR slice must satisfy layer-edit verifyClock (<= 0.001s per-frame PTS drift).
      const cfrSlice = join(dir, 'cfr-slice-24.mp4');
      const sliced = await clipWindowRange({
        srcClipAbs: src,
        outAbs: cfrSlice,
        fromSec: 0.37,
        toSec: 1.37,
        fps: 24,
        ffmpegBin: tools.ffmpegBin,
        runner: defaultChildRunner,
        options: { cwd: dir },
      });
      expect(sliced.ok).toBe(true);
      await expect(
        verifyClock(
          {
            frames: 24,
            width: 320,
            height: 180,
            fps: 24,
            ffmpeg: tools.ffmpegBin,
            runner: defaultChildRunner,
            options: { cwd: dir },
          },
          cfrSlice,
        ),
      ).resolves.toBeUndefined();

      const trimmed = await trimWindowBackToContent({
        editedAbs: winPadded,
        outAbs: winTrimmed,
        offsetSec: 0.5,
        durationSec: 2.0,
        width: 320,
        height: 180,
        fps: 25,
        ffmpegBin: tools.ffmpegBin,
        runner: defaultChildRunner,
        options: { cwd: dir },
      });
      expect(trimmed.ok).toBe(true);

      const assembled = await assembleHybridTimeline({
        segments: [
          { shotIndex: 0, policy: 'local_edit', path: winTrimmed, targetDurationSec: 2.0 },
          { shotIndex: 1, policy: 'user_broll_replace', path: brollSilent, targetDurationSec: 1.5 },
        ],
        outAbs: master,
        width: 320,
        height: 180,
        fps: 25,
        ffmpegBin: tools.ffmpegBin,
        runner: defaultChildRunner,
        options: { cwd: dir },
      });
      expect(assembled.ok).toBe(true);
      expect(existsSync(master)).toBe(true);

      const probeDur = Number(
        execFileSync(ffprobeBin, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', master], {
          encoding: 'utf8',
        }).trim(),
      );
      expect(Math.abs(probeDur - 3.5)).toBeLessThanOrEqual(0.045);
      const streams = execFileSync(
        ffprobeBin,
        ['-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', master],
        { encoding: 'utf8' },
      );
      expect(streams).toContain('video');
      expect(streams).toContain('audio');
    },
    25_000,
  );
});
