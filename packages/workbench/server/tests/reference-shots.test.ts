import { expect, it } from 'vitest';
import { checkReferenceTiming, mapReferenceShots } from '../reference-shots.ts';
import { resolveSegmentBeats, validateStoryboardConstraints } from '../storyboard.ts';

function template(frames: number[]) {
  return { format: 'popost-video-template', canvas: { fps: 30 }, shots: frames.map(n => ({ frames: n })) };
}

it('keeps short cuts independent of the provider minimum and rejects overflow before paid work', () => {
  const mapped = mapReferenceShots(template(Array(16).fill(30)), [], '茶', '9:16');
  expect(mapped.referenceShots).toHaveLength(16);
  expect(mapped.referenceShots?.at(-1)?.toSec).toBe(16);
  expect(validateStoryboardConstraints({ ...mapped, referenceDurationSec: 16 })).toEqual({ ok: true, totalHostDurationSec: 64 });
  expect(() => mapReferenceShots(template(Array(51).fill(30)), [], '', '9:16')).toThrow(/50/);
  expect(() => mapReferenceShots(template([1800, 1]), [], '', '9:16')).toThrow(/60/);
  expect(() => mapReferenceShots(template([15, 0]), [], '', '9:16')).toThrow(/切点/);
});

it('partitions a long shot once on whole frames and assigns a line on a boundary exactly once', () => {
  const source = template([481, 29]);
  const plan = {
    ...mapReferenceShots(source, [], '茶', '9:16'), beats: [], referenceDurationSec: 17,
    anchorPrompt: '', shotCount: 2, hasSplitScreen: false,
  };
  expect(plan.referenceShots?.map(r => r.clipIds)).toEqual([['host-seg-01', 'host-seg-02'], ['host-seg-03']]);
  expect(plan.shots.map(s => s.timelineEndSec)).toEqual([241 / 30, 481 / 30, 17]);
  expect(plan.shots.map(s => s.seconds)).toEqual([9, 8, 4]);
  const beats = [{ index: 0, startSec: 240 / 30, endSec: 242 / 30, originalText: '', newText: '茶' }];
  expect(plan.shots.map(s => resolveSegmentBeats(beats, s, 3).length)).toEqual([0, 1, 0]);
  checkReferenceTiming(plan, source);
  expect(() => checkReferenceTiming(plan, template([480, 30]))).toThrow(/切点/);
  plan.shots[1]!.seconds = 12;
  expect(() => checkReferenceTiming(plan, source)).toThrow(/切点/);
});

it('never multiplies the charge for a legacy template without shot provenance', () => {
  const legacy = mapReferenceShots({ shots: [{ frames: 30 }, { frames: 30 }] }, [], '', '9:16');
  expect(legacy.shots).toEqual([]);
  expect(legacy.referenceShots).toBeUndefined();
  expect(legacy.mappingWarning).toContain('旧模板');
});
