/**
 * A span of the reference as it is, for a clip that re-makes lettering and the hand on it in one piece
 * (media/reference-span.ts): no sound, the small line taken out, the large lettering whole.
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createDiskRuntime } from '../../src/testing/disk';
import { runCli } from '../../src/testing/memory';
import { checkRequests, makeMaterials, type MaterialRequest } from '../../src/video/generate/index';
import type { GenerateRequest } from '../../src/video/generate/index';
import { decodeFrames } from '../../src/video/media/decode';
import { hasFfmpeg, probe, runFfmpegOk } from '../../src/video/media/ffmpeg';
import { guideReceipt } from '../../src/video/media/motion-guide';
import { cutReferenceSpan, darkOnLight, isValidWipe, spanFilter, spanSentence, spanSize } from '../../src/video/media/reference-span';
import type { Box } from '../../src/video/types';

const rt = await createDiskRuntime();
afterAll(async () => { await rt.cleanup(); });
const at = (...p: string[]): string => path.join(rt.dir, ...p);
/** A page with a large bar (lettering) and a line of thin strokes (a small line), over half of which a hand lies. */
const LINE: Box = [0.25, 0.68, 0.5, 0.08];
const page = async (file: string, o: { page?: string; ink?: string } = {}): Promise<string> => {
  const ink = o.ink ?? 'black', thin = Array.from({ length: 30 }, (_, i) => 'drawbox=x=' + (86 + i * 5) + ':y=452:w=3:h=20:color=' + ink + ':t=fill').join(',');
  await runFfmpegOk(rt, ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=' + (o.page ?? '0xf2ede9') + ':s=320x640:r=25:d=3', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3',
    '-vf', 'drawbox=x=150:y=430:w=90:h=200:color=0xd9a58c:t=fill,drawbox=x=60:y=200:w=200:h=30:color=' + ink + ':t=fill,' + thin, '-c:v', 'libx264', '-crf', '10', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', at(file)]);
  return at(file);
};
/** The darkest and the lightest grey in a box of the middle frame. */
const greys = async (file: string, box: Box): Promise<[number, number]> => {
  const d = await decodeFrames(rt, file, { width: 320, every: 30, gray: true }), f = d.frames[1] as Uint8Array;
  let least = 255, most = 0;
  for (let y = Math.ceil(box[1] * d.height); y < (box[1] + box[3]) * d.height; y++) for (let x = Math.ceil(box[0] * d.width); x < (box[0] + box[2]) * d.width; x++) { const v = f[y * d.width + x] as number; least = Math.min(least, v); most = Math.max(most, v); }
  return [least, most];
};
const LEFT: Box = [0.26, 0.7, 0.18, 0.05], HAND: Box = [0.5, 0.7, 0.2, 0.05], BAR: Box = [0.3, 0.32, 0.4, 0.03];

describe('the size and the ink of a span', () => {
  it('keeps the shape within what a model takes', () => {
    expect(spanSize(576, 1024)).toEqual([576, 1024]);
    for (const [w, h] of [[1920, 1080], [360, 640], [3840, 2160]] as const) {
      const [a, b] = spanSize(w, h);
      expect(a * b).toBeGreaterThanOrEqual(409_600);
      expect(a * b).toBeLessThanOrEqual(925_000);
      expect(a / b).toBeCloseTo(w / h, 1);
    }
  });
  it('tells dark lettering from light', () => {
    /** 20 x 20: strokes in the ten rows of the middle, dense as small characters are; the left of it lies on a hand. */
    const f = (page: number, hand: number, ink: number) => [Uint8Array.from({ length: 400 }, (_, i) => { const x = i % 20, y = Math.floor(i / 20); return y >= 5 && y < 15 && x % 3 !== 1 ? ink : x < 12 ? hand : page; })];
    expect(darkOnLight(f(240, 240, 10), 20, 20, [0, 0, 1, 1])).toBe(true);
    expect(darkOnLight(f(240, 170, 10), 20, 20, [0, 0, 1, 1])).toBe(true);
    expect(darkOnLight(f(20, 20, 250), 20, 20, [0, 0, 1, 1])).toBe(false);
    expect(darkOnLight(f(20, 170, 250), 20, 20, [0, 0, 1, 1])).toBe(false);
  });
  it('clamps edge wipe boxes to positive in-bounds crop/delogo dimensions and rejects invalid wipes', () => {
    const edgeBoxes: Box[] = [[0.995, 0.1, 0.005, 0.1], [0.999, 0.999, 0.001, 0.001], [0.999, 0.1, 0.002, 0.1], [0, 0, 1, 1], [0, 0, 0.001, 0.001]];
    for (const [w, h] of [[576, 1024], [577, 1025]] as const) {
      const usableW = 2 * Math.floor(w / 2), usableH = 2 * Math.floor(h / 2);
      for (const box of edgeBoxes) {
        const graph = spanFilter([w, h], 24, [{ box, dark: true }]);
        const crop = /crop=(\d+):(\d+):(\d+):(\d+)/.exec(graph);
        const delogo = /delogo=x=(\d+):y=(\d+):w=(\d+):h=(\d+)/.exec(graph);
        expect(crop, graph).not.toBeNull();
        expect(delogo, graph).not.toBeNull();
        const [bw, bh, x, y] = crop!.slice(1).map(Number) as [number, number, number, number];
        expect([delogo![1], delogo![2], delogo![3], delogo![4]].map(Number)).toEqual([x, y, bw, bh]);
        expect(x >= 2 && y >= 2 && bw >= 4 && bh >= 4, graph).toBe(true);
        expect(x % 2 === 0 && y % 2 === 0 && bw % 2 === 0 && bh % 2 === 0, graph).toBe(true);
        expect(x + bw <= usableW - 2 && y + bh <= usableH - 2, graph).toBe(true);
      }
    }
    for (const bad of [
      { box: [-0.1, 0.1, 0.2, 0.2] as Box, dark: true },
      { box: [0.1, 0.1, 0, 0.2] as Box, dark: true },
      { box: [0.1, 0.1, -0.2, 0.2] as Box, dark: true },
      { box: [1, 0.1, 0.001, 0.1] as Box, dark: true },
      { box: [0.5, 0.5, 0.6, 0.1] as Box, dark: true },
      { box: [Number.NaN, 0.1, 0.2, 0.2] as Box, dark: true },
      { box: [0.1, 0.1, 0.2, 0.2] as Box, from: -1, to: 1, dark: true },
      { box: [0.1, 0.1, 0.2, 0.2] as Box, from: 2, to: 1, dark: true },
    ]) {
      expect(isValidWipe(bad)).toBe(false);
      expect(() => spanFilter([576, 1024], 24, [bad])).toThrow(RangeError);
    }
    expect(() => spanFilter([6, 6], 24, [{ box: [0, 0, 1, 1], dark: true }])).toThrow(RangeError);
  });

  it('drops expired, out-of-range and zero-width clamped wipe windows and clamps overlapping ones to [0, duration]', () => {
    const pass = '[0:v]fps=24,scale=576:1024:flags=lanczos,setsar=1,format=yuv420p[p0];[p0]null[v]';
    const box: Box = [0.2, 0.2, 0.4, 0.1];
    // Before from, ending at from, starting at/after span end, rounding to 0.000-0.000, and zero-duration span.
    for (const [wipes, from, duration] of [
      [[{ box, from: 0, to: 0.4, dark: true }], 0.5, 2],
      [[{ box, from: 0, to: 0.5, dark: true }], 0.5, 2],
      [[{ box, from: 0, to: 0.4, dark: true }], 0.5, undefined],
      [[{ box, from: 0.4, to: 0.5004, dark: true }], 0.5, 2],
      [[{ box, from: 2.5, to: 4, dark: true }], 0.5, 2],
      [[{ box, from: 3, to: 4, dark: true }], 0.5, 2],
      [[{ box, from: 2.5, dark: true }], 0.5, 2],
      [[{ box, dark: true }], 0.5, 0],
    ] as const) {
      const graph = spanFilter([576, 1024], 24, wipes, from, duration);
      expect(graph).toBe(pass);
      expect(graph).not.toContain('between(t,0.000,0.000)');
      expect(graph).not.toContain('enable=');
      expect(graph).not.toContain('drawbox');
    }
    // Zero-length wipe itself remains invalid.
    expect(isValidWipe({ box, from: 1, to: 1 })).toBe(false);
    expect(() => spanFilter([576, 1024], 24, [{ box, from: 1, to: 1, dark: true }], 0.5, 2)).toThrow(RangeError);
    // Valid overlapping wipes clamp cleanly and compact labels after dropping expired ones.
    const mixed = spanFilter([576, 1024], 24, [
      { box, from: 0, to: 0.5, dark: true },
      { box, from: 0.2, to: 1.2, dark: true },
      { box, from: 1.5, to: 4, dark: true },
      { box, from: 0.8, to: 1.3, dark: true },
      { box, from: 2.5, to: 3, dark: true },
    ], 0.5, 2);
    expect(mixed).not.toContain('between(t,0.000,0.000)');
    expect([...mixed.matchAll(/between\(t,[^)]+\)/g)].map((m) => m[0])).toEqual([
      'between(t,0.000,0.700)',
      'between(t,1.000,2.000)',
      'between(t,0.300,0.800)',
    ]);
    expect(mixed).toContain('[p3]null[v]');
  });
});

describe.skipIf(!(await hasFfmpeg(rt)))('popost video motion-guide --as-is (ffmpeg)', () => {
  it('refuses overwriting the source video directly or through a symlink alias', async () => {
    const video = await page('inplace.mp4');
    const before = await rt.fs.readFile(video);
    const sym = at('inplace-sym.mp4');
    await fsp.rm(sym, { force: true });
    await fsp.symlink(video, sym);
    await expect(cutReferenceSpan(rt, { video, out: video })).rejects.toThrow(RangeError);
    await expect(cutReferenceSpan(rt, { video, out: sym })).rejects.toThrow(RangeError);
    const r = await runCli(rt, ['video', 'motion-guide', video, '--as-is', '--out', sym]);
    expect(r.code).toBe(2);
    expect(r.stdout + r.stderr).toContain('another .mp4 file');
    expect(await rt.fs.readFile(video)).toEqual(before);
  });

  it('leaves the sound out and closes the small line over, on the page and on the hand; the large lettering stays', async () => {
    const r = await runCli(rt, ['video', 'motion-guide', await page('ref.mp4'), '--as-is', '--from', '0.5', '--to', '2.5', '--wipe', LINE.join(','), '--out', at('assets/a.span.mp4')]);
    expect(r.code, r.stderr).toBe(0);
    const p = await probe(rt, at('assets/a.span.mp4'));
    expect([p.hasAudio, Math.round(p.duration * 10) / 10]).toEqual([false, 2]);
    expect((await greys(at('ref.mp4'), LEFT))[0]).toBeLessThan(60);
    // Dense strokes, and no trace of them: the page is one brightness there, as it is beside the line.
    const [least, most] = await greys(at('assets/a.span.mp4'), LEFT), [, beside] = await greys(at('assets/a.span.mp4'), [0.05, 0.7, 0.1, 0.05]);
    expect([most - least <= 4, Math.abs(most - beside) <= 3], least + '-' + most + ' beside ' + beside).toEqual([true, true]);
    expect((await greys(at('assets/a.span.mp4'), HAND))[0]).toBeGreaterThan(150);
    expect((await greys(at('assets/a.span.mp4'), BAR))[1]).toBeLessThan(40);
    expect(JSON.parse(await rt.fs.readText(guideReceipt(at('assets/a.span.mp4'))))).toMatchObject({ kind: 'reference-span', from: 0.5, to: 2.5, wiped: [{ box: LINE }] });
    // Only while the line is there: the second it is wiped for ends before this frame.
    expect((await runCli(rt, ['video', 'motion-guide', at('ref.mp4'), '--as-is', '--from', '0.5', '--wipe', LINE.join(',') + '@0.5-1', '--out', at('assets/b.span.mp4')])).code).toBe(0);
    expect((await greys(at('assets/b.span.mp4'), LEFT))[0]).toBeLessThan(60);
    // Expired wipe before from and after to must leave frame 0 untouched (never clamped to between(t,0.000,0.000)).
    const frame0Least = async (file: string, box: Box): Promise<number> => {
      const d = await decodeFrames(rt, file, { width: 320, every: 30, gray: true }), f = d.frames[0] as Uint8Array;
      let least = 255;
      for (let y = Math.ceil(box[1] * d.height); y < (box[1] + box[3]) * d.height; y++) for (let x = Math.ceil(box[0] * d.width); x < (box[0] + box[2]) * d.width; x++) least = Math.min(least, f[y * d.width + x] as number);
      return least;
    };
    const expired = await runCli(rt, ['video', 'motion-guide', at('ref.mp4'), '--as-is', '--from', '0.5', '--to', '2.5', '--wipe', LINE.join(',') + '@0-0.4', '--wipe', LINE.join(',') + '@2.5-3', '--out', at('assets/expired.span.mp4')]);
    expect(expired.code, expired.stderr).toBe(0);
    expect(await frame0Least(at('assets/expired.span.mp4'), LEFT)).toBeLessThan(60);
    expect((await greys(at('assets/expired.span.mp4'), LEFT))[0]).toBeLessThan(60);
  });

  it('wipes light lettering on a dark page too', async () => {
    await cutReferenceSpan(rt, { video: await page('dark.mp4', { page: '0x101010', ink: 'white' }), out: at('assets/d.span.mp4'), wipe: [{ box: LINE }] });
    expect((await greys(at('assets/d.span.mp4'), LEFT))[1]).toBeLessThan(50);
  });

  it('refuses a box outside the frame, malformed wipe syntax, a wipe without --as-is, a page colour with it, and a span no model takes', async () => {
    const video = await page('ref.mp4');
    for (const wrong of [['--as-is', '--wipe', '0.5,0.5,0.6,0.1'], ['--as-is', '--wipe', '10,10,100,20'], ['--as-is', '--wipe', ',,0.2,0.2'], ['--as-is', '--wipe', '1,0.1,0.001,0.1'], ['--as-is', '--wipe', '0.1,0.1,0.2,0.1@2-1'], ['--as-is', '--wipe', '0.1,0.1,0.2,0.1@-1-2'], ['--as-is', '--wipe', '0.1,0.1,0.2,0.1@'], ['--as-is', '--wipe', '0.1,0.1,0.2,0.1@0-1@2-3'], ['--wipe', '0.1,0.1,0.2,0.1'], ['--as-is', '--page', '#f2ede9'], ['--as-is', '--from', '2']])
      expect((await runCli(rt, ['video', 'motion-guide', video, '--out', at('assets/x.mp4'), ...wrong])).code, wrong.join(' ')).toBe(2);
    const edge = await runCli(rt, ['video', 'motion-guide', video, '--as-is', '--from', '0.5', '--to', '2.5', '--wipe', '0.995,0.1,0.005,0.1', '--out', at('assets/edge.span.mp4')]);
    expect(edge.code, edge.stderr).toBe(0);
  });

  it('a request names it without a cast, tells the model to re-make it, and never orders it mute', async () => {
    const video = await page('ref.mp4'), sent: GenerateRequest[] = [];
    await cutReferenceSpan(rt, { video, out: at('assets/ok.span.mp4'), wipe: [{ box: LINE }] });
    const ask = (more: Partial<MaterialRequest> = {}): MaterialRequest => ({ file: 'assets/h.mp4', prompt: '米白色页面，真人的手把大字「卷」往右推着滚起来，大字不变，没有其他文字。', seconds: 4, cast: [], videos: ['assets/ok.span.mp4'], ...more });
    expect(await checkRequests(rt, [ask()], rt.dir)).toEqual([]);
    expect((await checkRequests(rt, [ask({ sound: 'silent' })], rt.dir)).map((x) => x.level)).toContain('error');
    const generator = { make: async (_k: unknown, request: GenerateRequest, out: string) => { sent.push(request); await rt.fs.writeFile(out, await rt.fs.readFile(video)); return {}; } };
    await makeMaterials(rt, { dir: rt.dir, generator, anchor: false, requests: [ask()] });
    expect(sent[0]?.prompt).toContain(spanSentence(1));
    expect(sent[0]?.prompt).not.toContain('motion guide only');
  });
});
