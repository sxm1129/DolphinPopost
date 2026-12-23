import { expect, it } from 'vitest';
import { addSingleShotCues, checkReferenceTiming, mapReferenceShots } from '../reference-shots.ts';
import { buildPlanShots, resolveSegmentBeats, validateStoryboardConstraints } from '../storyboard.ts';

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

const change = {
  start: 51, end: 77, box: [0.222, 0, 0.167, 0.07], kind: 'change', how: 'fade',
  ease: 'out', colour: '#585200', confidence: 0.65,
};

it('uses the colour mix, composition and local motion of the measured shot without copying source text or transitions', () => {
  const source = {
    ...template([]), canvas: { fps: 24 }, shots: [
      { frames: 48 },
      {
        frames: 48, source: 'footage', note: 'ground #ffffff', elements: { frame: 'full', layout: 'OCR', job: 'OCR' },
        in: { transition: 'wipe', direction: 'right' }, effect: { description: 'OCR' },
      },
      { frames: 48 },
    ],
  };
  const measured = {
    source: { fps: 24, frames: 144 }, shots: [{}, {
      index: 1, start: 48, end: 96, camera: { kind: 'unknown', zoomPerS: 0, panPerS: [0, 0], confidence: 0 },
      background: '#01fefd', fill: 0.852, palette: [{ hex: '#fcfe01', share: 0.157 }, { hex: '#fc0100', share: 0.149 }],
      events: [{ ...change, text: 'OCR' }],
    }, {}],
  };
  const result = mapReferenceShots(source, [], '茶', '9:16', measured);
  for (const text of [result.shots[1]!.prompt, result.referenceShots![1]!.cue]) {
    for (const term of ['#01fefd', '#fcfe01 15.7%', '#fc0100 14.9%', '85.2%', '全画幅', '0.125–1.208 秒',
      '左22.2%', '上0%', '宽16.7%', '高7%', '渐变', '缓出', '#585200']) expect(text).toContain(term);
    expect(text).not.toMatch(/#ffffff|OCR|wipe|人物|固定机位/);
  }
  expect(result.shots[1]!.prompt).toContain('无转场、无字幕、无水印');
  for (const i of [0, 2]) expect(result.shots[i]!.prompt).not.toMatch(/#585200|渐变/);
});

it('maps source frames to template cuts before clipping and rebasing each long-shot event', () => {
  const source = template([30, 480]);
  const before = mapReferenceShots(source, [], '茶', '9:16');
  const result = mapReferenceShots(source, [], '茶', '9:16', {
    source: { fps: 24, frames: 408 }, shots: [{}, {
      index: 1, start: 24, end: 408, camera: { kind: 'move', zoomPerS: 0.04, panPerS: [-0.02, 0.01] },
      events: [
        { ...change, start: 180, end: 216, kind: 'appear', how: 'slide', direction: 'right', ease: 'in-out' },
        { ...change, start: 204, end: 228, how: 'scale' },
        { ...change, start: 216, end: 264, kind: 'disappear', how: 'wipe', direction: 'up' },
      ],
    }],
  });
  expect(result.shots.map(s => ({ ...s, prompt: '' }))).toEqual(before.shots.map(s => ({ ...s, prompt: '' })));
  const a = result.shots[1]!.prompt, b = result.shots[2]!.prompt;
  for (const text of [a, b]) for (const term of ['推进', '4%', '向左', '2%', '向下', '1%']) expect(text).toContain(term);
  expect(a).toMatch(/6.5–8 秒.*向右滑入.*缓入缓出/);
  expect(a).toMatch(/7.5–8 秒.*缩放/);
  expect(a).not.toContain('擦除');
  expect(b).toMatch(/0–0.5 秒.*延续.*缩放/);
  expect(b).toMatch(/0–2 秒.*向上擦除/);
  expect(b).not.toContain('滑入');
  expect(result.referenceShots![1]!.cue).toContain('8–10 秒');
});

it('keeps one-frame actions at 60→30 fps, including the last source frame of each partition', () => {
  const event = (start: number, colour: string) => ({ ...change, start, end: start + 1, kind: 'appear', how: 'instant', colour });
  const result = mapReferenceShots(template([480, 30]), [], '茶', '9:16', {
    source: { fps: 60 }, shots: [{
      start: 0, end: 960, events: [event(61, '#111111'), event(479, '#222222'), event(480, '#333333'),
        event(959, '#444444'), { ...event(43, '#555555'), end: 43 }],
    }, {}],
  });
  const [a, b] = result.shots.map(s => s.prompt);
  expect(a).toMatch(/1–1.033 秒.*瞬间出现.*#111111/);
  expect(a).toMatch(/7.967–8 秒.*#222222/);
  expect(a).not.toMatch(/#333333|#444444|#555555/);
  expect(b).toMatch(/0–0.033 秒.*#333333/);
  expect(b).toMatch(/7.967–8 秒.*#444444/);
  expect(b).not.toMatch(/#111111|#222222|#555555/);
});

it('rounds absolute boundaries and keeps a timed zoom and its final framing in the right part', () => {
  const source = {
    ...template([]), shots: [{ frames: 31 }, { frames: 480, aim: { at: 'end', box: [0.18, 0.11, 0.71, 0.71] } }],
  };
  const result = mapReferenceShots(source, [], '茶', '9:16', {
    source: { fps: 24, frames: 409 }, shots: [{}, {
      index: 1, start: 25, end: 409,
      camera: { kind: 'move', zoomPerS: 0.025, moves: [{ start: 217, end: 241, scale: [1, 1.4], focus: [0.65, 0.38] }] },
      events: [{ ...change, start: 26, end: 27, kind: 'appear', how: 'instant', ease: 'instant' }],
    }],
  });
  expect(result.shots[1]!.prompt).toMatch(/0.067–0.1 秒.*瞬间出现/);
  expect(result.shots[1]!.prompt).not.toMatch(/推进|结束时/);
  expect(result.shots[2]!.prompt).toMatch(/0–1 秒.*左65%.*上38%.*推进.*1.4倍/);
  expect(result.shots[2]!.prompt).toMatch(/结束时.*宽71%/);
  expect(result.shots[2]!.prompt).not.toContain('瞬间出现');
});

it('ignores stale clocks and invalid fields and bounds the prompts even for dense measurements', () => {
  const source = template([30, 30]);
  const shot = {
    start: 0, end: 30, background: '#000000 OCR', palette: [null, { hex: '#ffffff', share: 9 }],
    camera: { kind: 'move', panPerS: ['OCR'], zoomPerS: Infinity },
    events: [null, { ...change, start: 0, end: 3, box: [0.5, 0.9, 0.5, 0.8] },
      { ...change, start: 0, end: 5, how: 'OCR', direction: 'constructor', colour: 'OCR' }],
  };
  const map = (fps: number, first: unknown) => mapReferenceShots(source, [], '茶'.repeat(500), '9:16',
    { source: { fps }, shots: [first, {}] });
  const plain = mapReferenceShots(source, [], '茶'.repeat(500), '9:16');
  expect(map(0, shot)).toEqual(plain);
  expect(map(24, shot)).toEqual(plain);
  expect(map(30, { ...shot, index: 1 })).toEqual(plain);
  expect(map(30, shot).shots[0]!.prompt).not.toMatch(/OCR|constructor|Infinity|NaN|#\w+/);
  const dense = map(30, { ...shot, events: Array(1000).fill({ ...change, start: 1, end: 8 }) });
  expect(dense.referenceShots![0]!.cue.length).toBeLessThanOrEqual(320);
  expect(dense.shots[0]!.prompt.length).toBeLessThanOrEqual(2000);
  expect(dense.shots[0]!.prompt).toContain('无转场、无字幕、无水印');
});

it('enriches only the existing single-shot host segments, keeping legacy and mismatched plans intact', () => {
  const shots = buildPlanShots({
    spanSec: 16, targetAspect: '9:16', orientationDesc: '竖屏', beats: [], hasSplitScreen: true,
    splitStartSec: 0, splitEndSec: 4, brollPrompt: '副轨',
  });
  const before = structuredClone(shots);
  const source = template([480]);
  const measured = { source: { fps: 24 }, shots: [{
    start: 0, end: 384, camera: { kind: 'static' }, events: [{ ...change, start: 240, end: 264 }],
  }] };
  addSingleShotCues({ shots: source.shots }, shots, measured, '茶');
  addSingleShotCues(template([90]), shots, measured, '茶');
  addSingleShotCues(source, shots, null, '茶');
  expect(shots).toEqual(before);
  addSingleShotCues(source, shots, measured, '茶');
  expect(shots[0]!.prompt).toContain('固定机位');
  expect(shots[0]!.prompt).not.toContain('渐变');
  expect(shots[1]!.prompt).toMatch(/茶.*2–3 秒.*渐变/);
  expect(shots[1]!.prompt).not.toMatch(/书房|人物/);
  expect(shots.slice(2)).toEqual(before.slice(2));
  expect(shots.map((s, i) => ({ ...s, prompt: before[i]!.prompt }))).toEqual(before);
});

it('keeps the effective single-shot duration separate from the four-second minimum', () => {
  const shots = buildPlanShots({
    spanSec: 1.5, targetAspect: '9:16', orientationDesc: '竖屏', beats: [], hasSplitScreen: false, brollPrompt: '',
  });
  const shot = { start: 0, end: 36, events: [{ ...change, start: 12, end: 36 }] };
  const original = shots[0]!.prompt;
  addSingleShotCues(template([45]), shots, { source: { fps: 24 }, shots: [shot, {}] }, '茶');
  expect(shots[0]!.prompt).toBe(original);
  addSingleShotCues(template([45]), shots, { source: { fps: 24 }, shots: [shot] }, '茶');
  expect(shots[0]!.seconds).toBe(4);
  expect(shots[0]!.prompt).toMatch(/0.5–1.5 秒.*渐变.*前 1.50 秒/);
});
