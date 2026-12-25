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
    assert track(dict(request, additional=[dict(request, atSec=.6)]), detect) == {"error": "duplicate"}
    from subject_marks import boundaries
    os.mkdir("template")
    with open("template/template.json","w") as file:
        json.dump(dict(canvas={"fps":24},frames=48,shots=[{"frames":21},{"frames":27}]),file)
    assert boundaries(48,24)=={21} and not boundaries(48,25) and not boundaries(47,24)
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

it.runIf(tools.vision)('reacquires the marked person after an occlusion and across a cut, never the rival or a guessed gap', () => {
  const out = execFileSync(tools.vision!.python, ['-I', '-c', `
import sys, numpy as np
sys.dont_write_bytecode=True
sys.path.insert(0,sys.argv[1])
from track_edit import Detection, match
from subject_marks import associate, verify_returns
image = np.full((100,200,3), 50, np.uint8)
image[:,135:195]=200
def actor(): return Detection(image,0,.9,(10,5,65,95))
def rival(): return Detection(image,0,.92,(135,5,195,95))
rows=[[actor(),rival()] if not 6<=i<18 else [rival()] for i in range(36)]
times=[i/8 for i in range(len(rows))]
def encode(ds): return np.array([[1.,0.] if d.center[0]<.5 else [0.,1.] for d in ds])
def run(seeds):
    return associate(rows,{26},seeds,times,match,encode)
seeds={1:rows[1][0],23:rows[23][0],29:rows[29][0]}
chosen,linked,returned=run(seeds)
assert all(d is (None if 6<=i<18 else rows[i][0]) for i,d in enumerate(chosen))
assert 18 in returned and 23 not in returned
assert not linked, 'manual shots must not be overwritten by automatic links'
# Without a post-gap mark, reappearance requires three consistent observations.
auto,_,confirmed=run({1:rows[1][0],29:rows[29][0]})
assert 18 in confirmed and all(d is (None if 6<=i<18 else rows[i][0]) for i,d in enumerate(auto))
# Two marks before the cut can reconnect the unmarked shot but never replace its rival.
unmarked,links,_=run({1:rows[1][0],23:rows[23][0]})
assert 26 in links and all(unmarked[i] is rows[i][0] for i in range(26,len(rows)))
# The next shot matches only the later manual perspective. A person who
# appeared beside the target at that mark is still a negative reference.
def side_views(ds):
    return np.array([[0.,0.,1.] if d.center[0]>.5 else
                     ([1.,0.,0.] if d in [row[0] for row in rows[:6]] else [.7,np.sqrt(.51),0.]) for d in ds])
views,links,_=associate(rows,{18,26},{1:rows[1][0],23:rows[23][0]},times,match,side_views)
assert set(links)=={26} and all(views[i] is rows[i][0] for i in range(26,len(rows)))
assert run({**seeds,29:rows[29][1]}) is None
assert run({**seeds,23:rows[23][1]}) is None
# Even after a confirmed link, motion alone cannot overrule a known rival.
def swap(ds):
    result=side_views(ds)
    for i,d in enumerate(ds):
        if d is rows[32][0]: result[i]=[0.,0.,1.]
    return result
swapped,_,_=associate(rows,{18,26},{1:rows[1][0],23:rows[23][0]},times,match,swap)
assert swapped[31] is rows[31][0] and swapped[32] is None
# A weak observation can only bridge two verified runs in the same shot,
# and must still beat the negatives even when its position is perfect.
for cuts, veto in [({4}, False), (set(), True), (set(), False)]:
    run_rows=[[actor(),rival()] for i in range(9)]
    tracked=[run_rows[0][0], *([None]*7), run_rows[8][0]]
    support={r[0] for r in run_rows}
    if veto: support.remove(run_rows[4][0])
    returned={0,8}
    verify_returns(run_rows,cuts,tracked,times[:9],returned,match,support)
    assert len(returned)==(2 if cuts or veto else 9)
print("ok")
`, join(tools.repoRoot,'packages/workbench/tools')], {encoding:'utf8'});
  expect(out.trim()).toBe('ok');
});

it.runIf(tools.vision)('locates a unique foreground person across cuts and abstains on ties and identity loss', () => {
  const out = execFileSync(tools.vision!.python, ['-I', '-c', `
import os, sys, tempfile
import cv2 as cv, numpy as np
sys.dont_write_bytecode=True
sys.path.insert(0,sys.argv[1])
from track_edit import track
import subject_link
subject_link.features=lambda rows: np.eye(3)[[np.argmax(d.patch.mean((0,1))) for d in rows]]
with tempfile.TemporaryDirectory() as directory:
    os.chdir(directory)
    os.mkdir("inputs")
    writer = cv.VideoWriter("inputs/ref-clip.mp4", cv.VideoWriter_fourcc(*"mp4v"), 8, (320,200))
    assert writer.isOpened()
    for i in range(16):
        frame=np.full((200,320,3), 20 if i<8 else 210, np.uint8)
        writer.write(frame)
    writer.release()
    def detect(frame):
        opening=frame[0,0,0]<100
        left,right=(20,10,120,190),(170,10,270,190)
        a,b=(left,right) if opening else (right,left)
        if opening and case!="tie": b=(205,30,265,120)
        for box,colour in [(a,(0,0,220)),(b,(220,0,0))]:
            x,y,r,d=box
            frame[y:d,x:r]=colour
        if case=="lost" and not opening: return [(0,.99,b)]
        if case=="twins" and not opening: frame[10:190,20:120]=(0,0,220)
        return [(0,.95,b),(0,.95,a)]
    for case in ["found","tie","lost","twins"]:
        result=track(dict(target="person",automatic=True),detect)
        if case!="found":
            assert result=={"error":"ambiguous"},(case,result)
        else:
            anchors=[p for p in result["points"] if p.get("automatic")]
            assert len(anchors)==2 and not any(p.get("manual") for p in result["points"])
            assert all((p["box"][0]<.5)==(p["t"]<1) for p in result["points"])
    assert track(dict(target="object",automatic=True),detect)=={"error":"invalid"}
print("ok")
`, join(tools.repoRoot, 'packages/workbench/tools')], { encoding:'utf8' });
  expect(out.trim()).toBe('ok');
});

it('binds only verified automatic seeds to absolute upload time and leaves failed selections untouched', async () => {
  const { trackSelection } = await import('../instance-track.ts');
  const job = { workDir: '.', trimStartSec: 3, trimEndSec: 4, editTarget: 'person', anchorStrategy: 'source_edit',
    assets: [{ id: 'movie', role: 'ref_video' }] } as import('../../shared/types.ts').JobRecord;
  const mask = Buffer.from([0, ...Array<number>(325).fill(255), 69]).toString('base64');
  const points = Array.from({length:8}, (_,i) => ({t:i/8, box:[0,0,1,1], others:[], mask,
    ...(i===1 || i===6 ? { automatic:true } : {}), ...(i===4 ? { cut:true } : {})}));
  const run = (rows: unknown) => trackSelection(job, {...tools,vision:{python:'python',model:''}}, async (_,args) => {
    expect(JSON.parse(args[2]!)).toEqual({target:'person',automatic:true});
    return {code:0,stdout:JSON.stringify({label:0,fps:8,segmentation:'sam2',points:rows}),stderr:''};
  }, new AbortController().signal,true);
  await expect(run(points.slice(0,3))).rejects.toThrow(/框选/);
  await expect(run(points.map((p,i) => i===6 ? {...p,automatic:undefined} : p))).rejects.toThrow(/框选/);
  expect(job.editBox).toBeUndefined();
  await run(points);
  expect(job.editBox).toMatchObject({assetId:'movie',atSec:3.125,additional:[{assetId:'movie',atSec:3.75}]});
});


it.runIf(tools.vision)('only accepts a continuous track through low-confidence soft transitions with independent agreement', () => {
  const result = execFileSync(tools.vision!.python, ['-I','-c',`
import sys, json, tempfile, os
import numpy as np
sys.dont_write_bytecode=True
sys.path.insert(0,sys.argv[1])
from track_edit import Detection, match
from portrait_selection import continuous
with tempfile.TemporaryDirectory() as d:
    os.chdir(d)
    os.mkdir('ref')
    data={'source':{'fps':24,'frames':24},'boundaries':[{'frame':12,'kind':'dissolve','confidence':.25}]}
    def save():
        with open('ref/measure.json','w') as f: json.dump(data,f)
    save()
    order=[0,3,6,9,11,12,15,18,21,23]
    image=np.zeros((128,128,3),np.uint8)
    rows=[[Detection(image,0,.99,(25,10,98,124))] for _ in order]
    def run(encoder=lambda ds: np.tile([1.,0.],(len(ds),1))):
        return continuous(rows,{5},order,24,24,match,encoder)
    assert len(run()[0])==2
    assert not run(lambda ds:np.eye(len(ds)))
    row=rows[3]; rows[3]=[]
    assert not run()
    rows[3]=row
    rows[6].append(Detection(image,0,.99,(26,11,98,124)))
    assert not run()
    rows[6].pop()
    for kind,confidence in [('cut',.1),('wipe',.2),('dissolve',.8)]:
        data['boundaries'][0].update(kind=kind,confidence=confidence)
        save()
        assert not run()
print('ok')
`, join(tools.repoRoot,'packages/workbench/tools')], {encoding:'utf8'});
  expect(result.trim()).toBe('ok');
});
