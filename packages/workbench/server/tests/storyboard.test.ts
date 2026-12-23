import { describe, expect, it } from 'vitest';
import type { ScriptBeat } from '../../shared/types.ts';
import {
  buildPlanShots,
  MAX_BROLL_CLIPS,
  MAX_HOST_SEGMENTS,
  MAX_SINGLE_CLIP_SEC,
  MAX_TOTAL_DURATION_SEC,
  partitionBeatsIntoSegments,
  resolveSegmentBeats,
  runWithConcurrency,
  validateStoryboardConstraints,
} from '../storyboard.ts';

function makeBeats(durations: number[]): ScriptBeat[] {
  let cursor = 0;
  return durations.map((dur, idx) => {
    const startSec = Number(cursor.toFixed(2));
    const endSec = Number((cursor + dur).toFixed(2));
    cursor = endSec;
    return {
      index: idx,
      startSec,
      endSec,
      originalText: `原句${idx + 1}`,
      newText: `新台词${idx + 1}`,
    };
  });
}

describe('storyboard', () => {
  it('keeps <=15s plans as a single legacy host-talk shot', () => {
    const beats = makeBeats([4, 4, 4]);
    const shots = buildPlanShots({
      spanSec: 12,
      targetAspect: '9:16',
      orientationDesc: '竖屏 9:16',
      beats,
      hasSplitScreen: false,
      brollPrompt: 'broll prompt',
    });
    expect(shots).toHaveLength(1);
    expect(shots[0]?.id).toBe('host-talk');
    expect(shots[0]?.kind).toBe('host_talk');
    expect(shots[0]?.seconds).toBe(12);
    expect(shots[0]?.segmentIndex).toBeUndefined();
    expect(resolveSegmentBeats(beats, shots[0]!, 1)).toHaveLength(3);
  });

  it('partitions 38s script along beat boundaries into <=15s segments without cutting beats', () => {
    const beats = makeBeats([4.5, 4.5, 4.5, 4.5, 4.5, 4.5, 4.5, 4.5, 2.0]); // 38.0s
    const segments = partitionBeatsIntoSegments(beats, 38.0);
    expect(segments.length).toBeGreaterThanOrEqual(3);
    expect(segments.length).toBeLessThanOrEqual(MAX_HOST_SEGMENTS);
    let assignedCount = 0;
    for (const seg of segments) {
      expect(seg.seconds).toBeGreaterThanOrEqual(4);
      expect(seg.seconds).toBeLessThanOrEqual(MAX_SINGLE_CLIP_SEC);
      assignedCount += seg.beats.length;
    }
    expect(assignedCount).toBe(beats.length);
    const shots = buildPlanShots({
      spanSec: 38.0,
      targetAspect: '9:16',
      orientationDesc: '竖屏 9:16',
      beats,
      hasSplitScreen: true,
      brollPrompt: 'broll',
      extraWindows: [
        { startSec: 2, endSec: 6, mode: 'split_screen' },
        { startSec: 10, endSec: 14, mode: 'overlay' },
        { startSec: 20, endSec: 25, mode: 'cutaway' },
      ],
    });
    const hostShots = shots.filter((s) => s.kind === 'host_talk');
    const secShots = shots.filter((s) => s.kind !== 'host_talk');
    expect(hostShots).toHaveLength(segments.length);
    expect(secShots).toHaveLength(3);
    expect(secShots.map((s) => s.mode)).toEqual(['split_screen', 'overlay', 'cutaway']);
    expect(validateStoryboardConstraints({ shots, referenceDurationSec: 38.0 })).toMatchObject({ ok: true });

    const allResolved = hostShots.flatMap((s) => resolveSegmentBeats(beats, s, hostShots.length));
    expect(allResolved.map((b) => b.index)).toEqual(beats.map((b) => b.index));
  });

  it('evenly splits >15s clips with no beats and keeps sum <=60s', () => {
    const segs = partitionBeatsIntoSegments([], 58.2);
    expect(segs.length).toBe(4);
    expect(segs.every((s) => s.seconds >= 4 && s.seconds <= MAX_SINGLE_CLIP_SEC)).toBe(true);
    expect(segs.reduce((acc, s) => acc + s.seconds, 0)).toBeLessThanOrEqual(MAX_TOTAL_DURATION_SEC);
  });

  it('rejects >60s, >6 host segments, >5 secondary clips, overlapping or out-of-range windows', () => {
    const fourFifteen = [0, 1, 2, 3].map((i) => ({
      id: `host-seg-0${i + 1}`,
      kind: 'host_talk' as const,
      seconds: 15,
      aspect: '9:16',
      prompt: 'p',
    }));
    expect(validateStoryboardConstraints({ shots: fourFifteen, referenceDurationSec: 60 }).ok).toBe(true);
    expect(validateStoryboardConstraints({ shots: fourFifteen, referenceDurationSec: 61 }).ok).toBe(false);

    const sevenHost = Array.from({ length: MAX_HOST_SEGMENTS + 1 }, (_, i) => ({
      id: `host-seg-${i}`,
      kind: 'host_talk' as const,
      seconds: 6,
      aspect: '9:16',
      prompt: 'p',
    }));
    expect(validateStoryboardConstraints({ shots: sevenHost, referenceDurationSec: 42 }).ok).toBe(false);

    const sixBroll = [
      { id: 'host-talk', kind: 'host_talk' as const, seconds: 15, aspect: '9:16', prompt: 'p' },
      ...Array.from({ length: MAX_BROLL_CLIPS + 1 }, (_, i) => ({
        id: `broll-${i}`,
        kind: 'broll' as const,
        mode: 'overlay' as const,
        seconds: 4,
        aspect: '9:16',
        prompt: 'b',
        splitStartSec: i * 2,
        splitEndSec: i * 2 + 1,
      })),
    ];
    expect(validateStoryboardConstraints({ shots: sixBroll, referenceDurationSec: 15 }).ok).toBe(false);

    const overlap = [
      { id: 'host-talk', kind: 'host_talk' as const, seconds: 15, aspect: '9:16', prompt: 'p' },
      { id: 'b1', kind: 'broll' as const, mode: 'overlay' as const, seconds: 4, aspect: '9:16', prompt: 'b', splitStartSec: 2, splitEndSec: 6 },
      { id: 'b2', kind: 'split_screen' as const, mode: 'split_screen' as const, seconds: 4, aspect: '9:16', prompt: 'b', splitStartSec: 5, splitEndSec: 9 },
    ];
    expect(validateStoryboardConstraints({ shots: overlap, referenceDurationSec: 15 }).ok).toBe(false);

    const outOfRange = [
      { id: 'host-talk', kind: 'host_talk' as const, seconds: 10, aspect: '9:16', prompt: 'p' },
      { id: 'b1', kind: 'broll' as const, mode: 'cutaway' as const, seconds: 4, aspect: '9:16', prompt: 'b', splitStartSec: 8, splitEndSec: 14 },
    ];
    expect(validateStoryboardConstraints({ shots: outOfRange, referenceDurationSec: 10 }).ok).toBe(false);
  });

  it('caps runWithConcurrency and stops scheduling new tasks after first error', async () => {
    let inFlight = 0;
    let peak = 0;
    const started: number[] = [];
    await expect(
      runWithConcurrency([0, 1, 2, 3, 4], 2, async (item) => {
        started.push(item);
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 15));
        inFlight -= 1;
        if (item === 1) throw new Error('boom-1');
      }),
    ).rejects.toThrow('boom-1');
    expect(peak).toBeLessThanOrEqual(2);
    expect(started.length).toBeLessThan(5);
  });

  it('[R1] blocks shot.id collisions, reserved stems, >15s timeline spans, >15s secondary windows, and reversed beat ranges', () => {
    const baseHost = { id: 'host-talk', kind: 'host_talk' as const, seconds: 10, aspect: '9:16', prompt: 'h' };
    // Reserved stem conflict
    expect(
      validateStoryboardConstraints({
        hasSplitScreen: true,
        referenceDurationSec: 10,
        shots: [
          baseHost,
          { id: 'host-seg-01', kind: 'broll', mode: 'cutaway', seconds: 4, aspect: '9:16', prompt: 'b', splitStartSec: 1, splitEndSec: 4 },
        ],
      }).ok,
    ).toBe(false);
    // Sanitized stem collision ('cut/1' vs 'cut:1')
    expect(
      validateStoryboardConstraints({
        hasSplitScreen: true,
        referenceDurationSec: 12,
        shots: [
          baseHost,
          { id: 'cut/1', kind: 'broll', mode: 'cutaway', seconds: 4, aspect: '9:16', prompt: 'b1', splitStartSec: 1, splitEndSec: 3 },
          { id: 'cut:1', kind: 'broll', mode: 'overlay', seconds: 4, aspect: '9:16', prompt: 'b2', splitStartSec: 4, splitEndSec: 6 },
        ],
      }).ok,
    ).toBe(false);
    // Unbounded timeline span DoS (24h)
    expect(
      validateStoryboardConstraints({
        referenceDurationSec: 20,
        shots: [
          { id: 'host-seg-01', kind: 'host_talk', seconds: 10, aspect: '9:16', prompt: 'h', timelineStartSec: 0, timelineEndSec: 86_400 },
          { id: 'host-seg-02', kind: 'host_talk', seconds: 10, aspect: '9:16', prompt: 'h', timelineStartSec: 10, timelineEndSec: 20 },
        ],
      }).ok,
    ).toBe(false);
    // Secondary window > 15s
    expect(
      validateStoryboardConstraints({
        hasSplitScreen: true,
        referenceDurationSec: 24,
        shots: [
          { id: 'host-seg-01', kind: 'host_talk', seconds: 12, aspect: '9:16', prompt: 'h' },
          { id: 'host-seg-02', kind: 'host_talk', seconds: 12, aspect: '9:16', prompt: 'h' },
          { id: 'b1', kind: 'broll', mode: 'overlay', seconds: 15, aspect: '9:16', prompt: 'b', splitStartSec: 1, splitEndSec: 18 },
        ],
      }).ok,
    ).toBe(false);
    // Reversed beat indices
    expect(
      validateStoryboardConstraints({
        referenceDurationSec: 10,
        shots: [{ ...baseHost, beatStartIndex: 3, beatEndIndex: 1 }],
      }).ok,
    ).toBe(false);
    // Inactive legacy broll ignored when hasSplitScreen is false
    expect(
      validateStoryboardConstraints({
        hasSplitScreen: false,
        referenceDurationSec: 4,
        shots: [
          { id: 'host-talk', kind: 'host_talk', seconds: 4, aspect: '9:16', prompt: 'h' },
          { id: 'broll', kind: 'broll', seconds: 4, aspect: '9:16', prompt: 'b', splitStartSec: 1.5, splitEndSec: 5.2 },
        ],
      }).ok,
    ).toBe(true);
  });

  it('[R1] clamps legacy splitEndSec and avoids overlapping beatIndex ranges when beats are out of order', () => {
    const legacy = buildPlanShots({
      spanSec: 4,
      targetAspect: '9:16',
      orientationDesc: '竖屏 9:16',
      beats: [],
      hasSplitScreen: true,
      splitStartSec: 1.5,
      brollPrompt: 'p',
    });
    expect(validateStoryboardConstraints({ hasSplitScreen: true, shots: legacy, referenceDurationSec: 4 }).ok).toBe(true);

    const legacyLongWindow = buildPlanShots({
      spanSec: 30,
      targetAspect: '9:16',
      orientationDesc: '竖屏 9:16',
      beats: [],
      hasSplitScreen: true,
      splitStartSec: 2,
      splitEndSec: 25,
      brollPrompt: 'p',
    });
    const brollShot = legacyLongWindow.find((s) => s.id === 'broll')!;
    expect(brollShot.splitEndSec! - brollShot.splitStartSec!).toBeLessThanOrEqual(MAX_SINGLE_CLIP_SEC);
    expect(validateStoryboardConstraints({ hasSplitScreen: true, shots: legacyLongWindow, referenceDurationSec: 30 }).ok).toBe(true);

    const outOfOrder: ScriptBeat[] = [
      { index: 0, startSec: 0, endSec: 5, originalText: 'a', newText: 'a' },
      { index: 1, startSec: 16, endSec: 22, originalText: 'b', newText: 'b' },
      { index: 2, startSec: 5, endSec: 10, originalText: 'c', newText: 'c' },
      { index: 3, startSec: 22, endSec: 28, originalText: 'd', newText: 'd' },
    ];
    const segs = partitionBeatsIntoSegments(outOfOrder, 28);
    expect(segs.length).toBeGreaterThanOrEqual(2);
    // Overlapping index ranges must omit beatStartIndex/beatEndIndex and rely on timeline windows.
    expect(segs.every((s) => s.beatStartIndex === undefined)).toBe(true);
    const shots = buildPlanShots({
      spanSec: 28,
      targetAspect: '9:16',
      orientationDesc: '竖屏 9:16',
      beats: outOfOrder,
      hasSplitScreen: false,
      brollPrompt: '',
    });
    const resolved = shots.flatMap((s) => resolveSegmentBeats(outOfOrder, s, shots.length));
    expect(resolved.map((b) => b.index).sort()).toEqual([0, 1, 2, 3]);
  });
});
