import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { detectTools } from '../config.ts';

const tools = detectTools(resolve(import.meta.dirname, '../../../..'));
const script = join(tools.repoRoot, 'packages/workbench/tools/track_edit.py');

it.runIf(tools.vision)('rejects an invalid selection before opening the clip', () => {
  const request = { target: 'person', atSec: 0, x: .9, y: .1, w: .3, h: .6 };
  const result = execFileSync(tools.vision!.python, ['-I', script, JSON.stringify(request)], { encoding: 'utf8' });
  expect(JSON.parse(result)).toEqual({ error: 'invalid' });
});

it.runIf(tools.vision)('tracks the selected subject both ways, protecting bystanders through a crossing and a cut', () => {
  // Use deterministic detection rectangles on a decoded clip so model weights are optional.
  const result = execFileSync(tools.vision!.python, ['-I', '-c', `
import json, os, runpy, sys, tempfile
import cv2 as cv, numpy as np
track = runpy.run_path(sys.argv[1])["track"]

def rows(i):
    a, b = 32+5*i, 272-5*i
    return [(0, .7, (a, 30, a+32, 130)), (0, .95, (b, 20, b+40, 140)),
            (3, .8, (40, 150, 104, 195)), (3, .9, (150, 144, 268, 198))]

def detect(frame):
    i = 8*round(float(frame[0,0,0])/32) + round(float(frame[0,20,0])/32)
    boxes = rows(i)
    if i == 24:
        boxes.pop(0)
    if i == 6:
        boxes.extend([(0, .8, (64, 42, 76, 58)), (16, .7, (75, 90, 90, 107)), (27, .7, (66, 70, 76, 86))])
    # A duplicate class prediction for the same vehicle is not a bystander.
    boxes.append((2, .42, (40, 151, 104, 195)))
    return boxes if i%2 else boxes[::-1]

previous = os.getcwd()
with tempfile.TemporaryDirectory() as directory:
    os.chdir(directory)
    os.mkdir("inputs")
    writer = cv.VideoWriter("inputs/ref-clip.mp4", cv.VideoWriter_fourcc(*"mp4v"), 24, (320,200))
    assert writer.isOpened()
    for i in range(48):
        frame = np.full((200,320,3), 240 if i >= 42 else 36, np.uint8)
        frame[:16,:16], frame[:16,16:32] = (i//8)*32, (i%8)*32
        for (_, _, (x,y,r,b)), color in zip(rows(i), [(0,0,220),(230,0,0),(0,235,0),(0,160,190)]):
            frame[y:b,x:r] = color
        writer.write(frame)
    writer.release()
    request = dict(target="person", atSec=.59, x=.32, y=.15, w=.1, h=.5)
    person = track(request, detect)
    item = track(dict(target="object", atSec=0, x=.12, y=.75, w=.2, h=.22), detect)
    lost = track(dict(request, x=.56), detect)
    ambiguous = track(dict(request, x=.31, w=.46), detect)
    # Make the two people indistinguishable at and after the crossing.
    def identical(frame):
        boxes = detect(frame)
        for label, _, (x,y,r,b) in boxes:
            if not label:
                frame[y:b,x:r] = (0,0,220)
        return boxes
    indistinct = track(request, identical)
    os.chdir(previous)
    print(json.dumps([person, item, lost, ambiguous, indistinct]))
`, script], { encoding: 'utf8' });
  type Track = { label: number; points: { t: number; box: number[] | null; others: number[][] }[] };
  const [person, item, lost, ambiguous, indistinct] = JSON.parse(result) as [Track, Track, unknown, unknown, Track];
  expect(lost).toEqual({ error: 'lost' });
  expect(ambiguous).toEqual({ error: 'ambiguous' });
  expect(person.label).toBe(0);
  expect(item.label).toBe(3);
  expect(indistinct.points[0]?.box).toBeTruthy();
  expect(indistinct.points.filter(p => p.t >= 1).every(p => p.box === null)).toBe(true);
  const times = person.points.map(p => p.t);
  expect(times).toEqual([...new Set(times)].sort((a, b) => a - b));
  expect(times[0]).toBe(0);
  expect(times.at(-1)).toBeCloseTo(47 / 24, 5);
  expect(times.some(t => Math.abs(t - 14 / 24) < .00001)).toBe(true);
  expect(person.points.find(p => p.t === 1)?.box).toBeNull();
  for (const { t, box, others } of person.points) {
    if (t >= 1.75) expect(box).toBeNull();
    else if (Math.abs(t - 1) > .2) {
      expect(box?.[0]).toBeCloseTo((32 + 5 * Math.round(t * 24)) / 320, 2);
      expect(others).toHaveLength(t === .25 ? 5 : 3);
      if (t === .25) expect(others.some(b => b[1] === .45)).toBe(true);
      expect(others.some(b => Math.abs(b[0]! - (272 - 5 * Math.round(t * 24)) / 320) < .01)).toBe(true);
    }
  }
  for (const { t, box, others } of item.points) {
    expect(others.some(b => b[0] === .125)).toBe(t >= 1.75);
    if (t < 1.75) expect(box?.[0]).toBeCloseTo(.125);
    else expect(box).toBeNull();
  }
}, 15_000);
