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

it('allows label=-1 open-vocabulary tracks only for editTarget=object', async () => {
  const { validTrack } = await import('../instance-track.ts');
  const mask = Buffer.from([0, ...Array<number>(325).fill(255), 69]).toString('base64');
  const points = Array.from({ length: 8 }, (_, i) => ({
    t: i / 8,
    box: [0, 0, 1, 1] as [number, number, number, number],
    others: [],
    mask,
  }));
  const baseJob = {
    id: 'j-box',
    title: 't',
    status: 'draft' as const,
    stage: 'upload' as const,
    autoRun: false,
    topic: '',
    trimStartSec: 0,
    trimEndSec: 1,
    refVideoDurationSec: 5,
    anchorStrategy: 'source_edit' as const,
    voiceMode: 'native_host' as const,
    refAudioText: '',
    models: { llm: '', image: '', video: '', videoResolution: '720P' as const, tts: '' },
    plan: null,
    estimate: null,
    result: null,
    errorMessage: null,
    workDir: '/tmp',
    createdAt: '',
    updatedAt: '',
    assets: [{ id: 'movie', jobId: 'j-box', role: 'ref_video' as const, filename: 's.mp4', relPath: 'inputs/ref_video.mp4', mime: 'video/mp4', sizeBytes: 1, url: '', createdAt: '' }],
    editBox: { assetId: 'movie', atSec: 0.125, x: 0.2, y: 0.3, w: 0.3, h: 0.4 },
  };
  expect(validTrack({ label: -1, fps: 8, segmentation: 'sam2', points }, { ...baseJob, editTarget: 'object' })).toBe(true);
  expect(validTrack({ label: -1, fps: 8, segmentation: 'sam2', points }, { ...baseJob, editTarget: 'person' })).toBe(false);
  expect(validTrack({ label: -2, fps: 8, segmentation: 'sam2', points }, { ...baseJob, editTarget: 'object' })).toBe(false);
});

it.runIf(tools.vision)('box_track tracks a non-COCO moving rectangle accurately between seeds without crossing a cut', () => {
  const out = execFileSync(tools.vision!.python, ['-I', '-c', `
import json, os, sys, tempfile
import cv2 as cv, numpy as np
sys.dont_write_bytecode=True
sys.path.insert(0, sys.argv[1])
from box_track import track_boxes
from track_edit import Detection
with tempfile.TemporaryDirectory() as d:
    path = os.path.join(d, "clip.mp4")
    writer = cv.VideoWriter(path, cv.VideoWriter_fourcc(*"mp4v"), 8, (320, 180))
    assert writer.isOpened()
    centers = []
    for i in range(16):
        frame = np.full((180, 320, 3), 240 if i >= 12 else 40, np.uint8)
        # Non-linear rightward acceleration inside shot 1 (0..11)
        x = int(40 + (i / 10.0) ** 2 * 140) if i < 12 else 20
        y = 70
        cv.rectangle(frame, (x, y), (x + 60, y + 50), (30, 110, 230), -1)
        cv.circle(frame, (x + 20, y + 25), 8, (20, 220, 240), -1)
        cv.circle(frame, (x + 42, y + 25), 8, (180, 240, 20), -1)
        writer.write(frame)
        centers.append((x + 30) / 320.0)
    writer.release()
    order = list(range(16))
    times = [i / 8.0 for i in order]
    selected = {
        0: (0.0, 40/320, 70/180, 60/320, 50/180),
        10: (1.25, 180/320, 70/180, 60/320, 50/180),
    }
    chosen, seeds = track_boxes(path, order, times, {12}, selected, None, Detection)
    assert set(seeds.keys()) == {0, 10}
    assert all(d is not None and d.label == -1 for d in chosen[:12])
    assert all(d is None for d in chosen[12:])
    # Midpoint i=7: accelerating x=40+0.49*140=108.6 -> center ~0.433 vs linear 0.431+lag
    cx7 = chosen[7].box[0] + chosen[7].box[2] / 2
    assert abs(cx7 - centers[7]) < 0.04, (cx7, centers[7])

    # Fail closed: mismatched object colors across seeds return "conflict"
    bad_path = os.path.join(d, "conflict.mp4")
    w2 = cv.VideoWriter(bad_path, cv.VideoWriter_fourcc(*"mp4v"), 8, (320, 180))
    for i in range(12):
        f = np.full((180, 320, 3), 40, np.uint8)
        color = (20, 40, 230) if i < 6 else (230, 60, 20)
        cv.rectangle(f, (80, 60), (160, 120), color, -1)
        w2.write(f)
    w2.release()
    res_c, seeds_c = track_boxes(bad_path, list(range(12)), [i / 8.0 for i in range(12)], set(), {
        0: (0.0, 80/320, 60/180, 80/320, 60/180),
        10: (1.25, 80/320, 60/180, 80/320, 60/180),
    }, None, Detection)
    assert res_c == "conflict" and seeds_c is None

    # Fail closed: occlusion between seeds leaves chosen[j] as None instead of fabricating prior
    occ_path = os.path.join(d, "occ.mp4")
    w3 = cv.VideoWriter(occ_path, cv.VideoWriter_fourcc(*"mp4v"), 8, (320, 180))
    for i in range(12):
        f = np.full((180, 320, 3), 40, np.uint8)
        if not (4 <= i <= 7):
            cv.rectangle(f, (80, 60), (150, 120), (30, 110, 230), -1)
            cv.circle(f, (105, 90), 9, (20, 220, 240), -1)
            cv.circle(f, (130, 90), 9, (180, 240, 20), -1)
        else:
            cv.rectangle(f, (0, 0), (320, 180), (200, 200, 200), -1)
        w3.write(f)
    w3.release()
    res_o, _ = track_boxes(occ_path, list(range(12)), [i / 8.0 for i in range(12)], set(), {
        0: (0.0, 80/320, 60/180, 70/320, 60/180),
        10: (1.25, 80/320, 60/180, 70/320, 60/180),
    }, None, Detection)
    assert res_o[5] is None and res_o[6] is None and res_o[8] is not None

    # Textured occluder with low LAB distance (<65) must NOT poison prev_thumb on subsequent frames
    tex_occ_path = os.path.join(d, "tex_occ.mp4")
    w4 = cv.VideoWriter(tex_occ_path, cv.VideoWriter_fourcc(*"mp4v"), 8, (320, 180))
    for i in range(12):
        f = np.full((180, 320, 3), 40, np.uint8)
        if not (4 <= i <= 7):
            cv.rectangle(f, (80, 60), (150, 120), (60, 90, 110), -1)
            cv.circle(f, (105, 90), 9, (20, 220, 240), -1)
            cv.circle(f, (130, 90), 9, (180, 240, 20), -1)
        else:
            for yy in range(0, 180, 8):
                cv.rectangle(f, (0, yy), (320, yy + 4), (90, 90, 90), -1)
                cv.rectangle(f, (0, yy + 4), (320, yy + 8), (120, 120, 120), -1)
        w4.write(f)
    w4.release()
    res_t, _ = track_boxes(tex_occ_path, list(range(12)), [i / 8.0 for i in range(12)], set(), {
        0: (0.0, 80/320, 60/180, 70/320, 60/180),
        10: (1.25, 80/320, 60/180, 70/320, 60/180),
    }, None, Detection)
    assert all(res_t[k] is None for k in (4, 5, 6, 7)) and res_t[8] is not None

    # Small seed_tpl (<8px) on wide aspect ratio must not trigger negative slice
    from box_track import _track_step
    prev_th = np.zeros((204, 480, 3), np.uint8)
    prev_th[80:96, 100:140] = (40, 180, 240)
    cur_th = prev_th.copy()
    tiny_seed = np.full((6, 18, 3), 200, np.uint8)
    box_s, _ = _track_step(prev_th, cur_th, [100/480, 80/204, 40/480, 16/204], prior_box=None, seed_tpl=tiny_seed)
    assert box_s is not None
    print("ok")
`, join(tools.repoRoot, 'packages/workbench/tools')], { encoding: 'utf8' });
  expect(out.trim()).toBe('ok');
});

it.skipIf(!tools.vision)('tracks up to 60s and 481 probes only when maxDurationSec is explicitly enabled, keeping 15s/160 default', async () => {
  const { createRecipeForPreset } = await import('../../shared/recipe.ts');
  const { validInstance } = await import('../edit-review.ts');
  const { trackSelection, validTrack } = await import('../instance-track.ts');
  const out = execFileSync(tools.vision!.python, ['-I', '-c', `
import json, math, os, sys, tempfile, numpy as np
sys.path.insert(0, sys.argv[1])
import track_edit, portrait_selection
with tempfile.TemporaryDirectory() as d:
    os.makedirs(os.path.join(d, "inputs"))
    os.makedirs(os.path.join(d, "template"))
    open(os.path.join(d, "inputs/ref-clip.mp4"), "wb").close()
    # 60s @ 8fps = 480 frames, 30 shots of 16 frames (29 measured boundaries already in indices)
    open(os.path.join(d, "template/template.json"), "w").write(json.dumps({
        "frames": 480, "canvas": {"fps": 8}, "shots": [{"frames": 16}] * 30,
    }))
    os.chdir(d)
    state = {"count": 480, "fps": 8.0}
    class FakeCap:
        def get(self, p):
            if p == track_edit.cv.CAP_PROP_FRAME_COUNT: return state["count"]
            if p == track_edit.cv.CAP_PROP_FPS: return state["fps"]
            if p in (track_edit.cv.CAP_PROP_FRAME_WIDTH, track_edit.cv.CAP_PROP_FRAME_HEIGHT): return 64
            return 0
        def grab(self): return True
        def retrieve(self): return True, np.zeros((64, 64, 3), np.uint8)
        def release(self): pass
    track_edit.cv.VideoCapture = lambda *_a, **_k: FakeCap()
    det = lambda _f: [(0, 0.9, (6, 6, 38, 38))]
    # Default rejects >15s clip, atSec>15, and invalid maxDurationSec values
    assert track_edit.track({"target": "person", "atSec": 0, "x": 0.1, "y": 0.1, "w": 0.5, "h": 0.5}, det) == {"error": "invalid"}
    assert track_edit.track({"target": "person", "atSec": 18, "x": 0.1, "y": 0.1, "w": 0.5, "h": 0.5}, det) == {"error": "invalid"}
    for bad in (True, False, None, 14, 61, "60", float("nan"), float("inf")):
        assert track_edit.track({"target": "person", "maxDurationSec": bad, "atSec": 0, "x": 0.1, "y": 0.1, "w": 0.5, "h": 0.5}, det) == {"error": "invalid"}

    # Stub CLIP encoder so this boundary/limit test runs fast and deterministically offline
    import subject_link, subject_marks
    emb_fn = lambda rows: np.tile(np.array([1.0, 0.0], np.float32), (len(rows), 1))
    subject_link.features = emb_fn
    subject_marks.features = emb_fn
    orig_associate = subject_marks.associate
    seen_cuts = {}
    def spy_associate(frames, cuts, seeds, times, match, *rest):
        seen_cuts["count"] = len(cuts)
        return orig_associate(frames, cuts, seeds, times, match, emb_fn)
    subject_marks.associate = spy_associate
    res = track_edit.track({
        "target": "person", "maxDurationSec": 60,
        "atSec": 0, "x": 0.1, "y": 0.1, "w": 0.5, "h": 0.5,
        "additional": [{"atSec": 18, "x": 0.1, "y": 0.1, "w": 0.5, "h": 0.5}],
    }, det)
    assert "error" not in res, res
    assert len(res["points"]) == 480
    assert seen_cuts.get("count") == 29, seen_cuts

    # 60s @ 24fps (1440 frames) with off-grid mark produces 482 points (>481, <=493)
    state["count"], state["fps"] = 1440, 24.0
    res24 = track_edit.track({
        "target": "person", "maxDurationSec": 60,
        "atSec": 0, "x": 0.1, "y": 0.1, "w": 0.5, "h": 0.5,
        "additional": [{"atSec": 1.041667, "x": 0.1, "y": 0.1, "w": 0.5, "h": 0.5}],
    }, det)
    subject_marks.associate = orig_associate
    assert "error" not in res24, res24
    assert len(res24["points"]) == 482, len(res24["points"])

    # Solo-person 60s 2-shot automatic selection works past the old 384-detection pool cap
    frames_480 = [[type("D", (), {
        "label": 0, "confidence": 0.9, "box": [0.1, 0.1, 0.5, 0.5],
        "size": np.array([0.5, 0.5]), "center": np.array([0.35, 0.35]),
        "difference": lambda self, other: 0.0,
    })()] for _ in range(480)]
    times_480 = [i / 8.0 for i in range(480)]
    matcher = lambda anchor, last, prev, cur, *rest: cur[0]
    assert portrait_selection.primary(frames_480, {40}, times_480, matcher, encoder=emb_fn) is None
    assert portrait_selection.primary(frames_480, {40}, times_480, matcher, encoder=emb_fn, max_cuts=32, max_pool=1536) is not None

    # maxDurationSec=15.1 permits 15.1s clips; maxDurationSec=15 keeps 15s limit
    state["count"], state["fps"] = 121, 8.0
    assert track_edit.track({"target": "person", "maxDurationSec": 15, "atSec": 0, "x": 0.1, "y": 0.1, "w": 0.5, "h": 0.5}, det) == {"error": "invalid"}
    res151 = track_edit.track({"target": "person", "maxDurationSec": 15.1, "atSec": 0, "x": 0.1, "y": 0.1, "w": 0.5, "h": 0.5}, det)
    assert "error" not in res151, res151
    print("ok")
`, join(tools.repoRoot, 'packages/workbench/tools')], { encoding: 'utf8' });
  expect(out.trim()).toBe('ok');

  // Verify instance-track.ts passes maxDurationSec: 60 only when job.recipe && span > 15
  const sentRequests: Record<string, unknown>[] = [];
  const makeJob = (withRecipe: boolean, durationSec: number) => ({
    id: `j${durationSec}`,
    anchorStrategy: 'source_edit' as const,
    editTarget: 'person' as const,
    trimStartSec: 0,
    trimEndSec: durationSec,
    refVideoDurationSec: durationSec,
    workDir: '/tmp',
    assets: [{ id: 'vid-1', jobId: `j${durationSec}`, role: 'ref_video' as const, filename: 'r.mp4', relPath: 'inputs/r.mp4', mime: 'video/mp4', sizeBytes: 1, url: '', createdAt: '' }],
    editBox: { assetId: 'vid-1', atSec: 0, x: 0.1, y: 0.1, w: 0.5, h: 0.5 },
    recipe: withRecipe ? createRecipeForPreset('portrait_swap') : null,
  });
  const makePts = (n: number, fps = 8) =>
    Array.from({ length: n }, (_, i) => ({
      t: Number((i < 481 ? i / fps : 59.9 + (i - 480) * 0.005).toFixed(6)),
      box: [0.1, 0.1, 0.5, 0.5] as [number, number, number, number],
      others: [],
    })).sort((a, b) => a.t - b.t);
  const track493 = { label: 0, fps: 8, points: makePts(493) };
  const track494 = { label: 0, fps: 8, points: makePts(494) };
  const runner = async (_cmd: string, args: readonly string[]) => {
    sentRequests.push(JSON.parse(args[2]!));
    return { code: 0, stdout: JSON.stringify(track493), stderr: '' };
  };
  const recipeJob60 = makeJob(true, 60) as Parameters<typeof trackSelection>[0];
  await trackSelection(recipeJob60, tools, runner, new AbortController().signal);
  expect(sentRequests[0]?.maxDurationSec).toBe(60);
  expect(validTrack(track493, recipeJob60)).toBe(true);
  expect(validTrack(track494, recipeJob60)).toBe(false);

  const recipeJob12 = makeJob(true, 12) as Parameters<typeof trackSelection>[0];
  await expect(trackSelection(recipeJob12, tools, runner, new AbortController().signal)).rejects.toThrow();
  expect(sentRequests[1]).not.toHaveProperty('maxDurationSec');

  const legacyJob60 = makeJob(false, 60) as Parameters<typeof trackSelection>[0];
  expect(validTrack(track493, legacyJob60)).toBe(false);
  await expect(trackSelection(legacyJob60, tools, runner, new AbortController().signal)).rejects.toThrow();
  expect(sentRequests[2]).not.toHaveProperty('maxDurationSec');

  // Verify edit-review validInstance aligns with MAX_TRACK_POINTS (493 vs 494)
  const baseEvidence = {
    total: 493, tracked: 493, samples: 10, others: 0, targetFound: true, interrupted: false,
    before: 0.5, after: 0.8, improved: 0.3, changed: 0.5, collateral: null, outside: 0.01,
  };
  expect(validInstance(baseEvidence)).toBe(true);
  expect(validInstance({ ...baseEvidence, total: 494, tracked: 494 })).toBe(false);
});

it.runIf(tools.vision)('[Batch 6c] validates allowlisted sourceClip and enforces cwd containment in track_edit.py', () => {
  const out = execFileSync(tools.vision!.python, ['-I', '-c', `
import os, sys, tempfile
import cv2 as cv, numpy as np
sys.dont_write_bytecode = True
sys.path.insert(0, sys.argv[1])
import track_edit

assert track_edit.resolve_source_clip({}) == "inputs/ref-clip.mp4"
assert track_edit.resolve_source_clip({"sourceClip": "inputs/ref-clip.mp4"}) == "inputs/ref-clip.mp4"
assert track_edit.resolve_source_clip({"sourceClip": "inputs/ref-clip-clean.mp4"}) == "inputs/ref-clip-clean.mp4"
bad_values = [
    "../ref-clip.mp4",
    "/tmp/ref-clip.mp4",
    "inputs/other.mp4",
    "inputs\\\\ref-clip-clean.mp4",
    "inputs/./ref-clip-clean.mp4",
    "",
    None,
    123,
    True,
]
for bad in bad_values:
    try:
        track_edit.resolve_source_clip({"sourceClip": bad})
    except ValueError:
        pass
    else:
        raise AssertionError(f"expected ValueError for {bad!r}")

det = lambda _f: [(0, 0.9, (6, 6, 38, 38))]
base = {"target": "person", "atSec": 0, "x": 0.1, "y": 0.1, "w": 0.5, "h": 0.5}
with tempfile.TemporaryDirectory() as outer, tempfile.TemporaryDirectory() as d:
    ext_clip = os.path.join(outer, "ext.mp4")
    w = cv.VideoWriter(ext_clip, cv.VideoWriter_fourcc(*"mp4v"), 8, (64, 64))
    assert w.isOpened()
    for _ in range(8):
        w.write(np.zeros((64, 64, 3), np.uint8))
    w.release()

    os.chdir(d)
    os.mkdir("inputs")
    # Only clean clip exists; omitted sourceClip fails, explicit clean clip succeeds.
    clean_clip = os.path.join(d, "inputs", "ref-clip-clean.mp4")
    w = cv.VideoWriter(clean_clip, cv.VideoWriter_fourcc(*"mp4v"), 8, (64, 64))
    assert w.isOpened()
    for _ in range(8):
        w.write(np.zeros((64, 64, 3), np.uint8))
    w.release()
    assert track_edit.track(base, det) == {"error": "unavailable"}
    res_clean = track_edit.track({**base, "sourceClip": "inputs/ref-clip-clean.mp4"}, det)
    assert "error" not in res_clean and len(res_clean["points"]) == 8, res_clean

    for bad in bad_values:
        assert track_edit.track({**base, "sourceClip": bad}, det) == {"error": "invalid"}, bad

    # Symlink file escaping cwd must fail closed.
    os.remove(clean_clip)
    os.symlink(ext_clip, clean_clip)
    assert track_edit.track({**base, "sourceClip": "inputs/ref-clip-clean.mp4"}, det) == {"error": "unavailable"}
    os.remove(clean_clip)

    # Symlink parent directory escaping cwd must fail closed.
    ext_inputs = os.path.join(outer, "inputs")
    os.mkdir(ext_inputs)
    os.symlink(ext_clip, os.path.join(ext_inputs, "ref-clip-clean.mp4"))
    os.rmdir(os.path.join(d, "inputs"))
    os.symlink(ext_inputs, os.path.join(d, "inputs"))
    assert track_edit.track({**base, "sourceClip": "inputs/ref-clip-clean.mp4"}, det) == {"error": "unavailable"}
print("ok")
`, join(tools.repoRoot, 'packages/workbench/tools')], { encoding: 'utf8' });
  expect(out.trim()).toBe('ok');
});

it.runIf(tools.vision)('[Batch 6c] recovers from a +1 frame-count overestimate while still failing on genuinely short or corrupt clips', () => {
  const out = execFileSync(tools.vision!.python, ['-I', '-c', `
import os, sys, tempfile, numpy as np
sys.dont_write_bytecode = True
sys.path.insert(0, sys.argv[1])
import track_edit

class OverCap:
    def __init__(self, reported, actual, corrupt_idx=None):
        self.reported = reported
        self.actual = actual
        self.corrupt_idx = corrupt_idx
        self.pos = -1
    def get(self, p):
        if p == track_edit.cv.CAP_PROP_FRAME_COUNT: return self.reported
        if p == track_edit.cv.CAP_PROP_FPS: return 24.0
        if p in (track_edit.cv.CAP_PROP_FRAME_WIDTH, track_edit.cv.CAP_PROP_FRAME_HEIGHT): return 64
        return 0
    def grab(self):
        self.pos += 1
        return self.pos < self.actual
    def retrieve(self):
        if self.pos == self.corrupt_idx:
            return False, None
        return True, np.full((64, 64, 3), self.pos % 255, np.uint8)
    def release(self):
        pass

det = lambda _f: [(0, 0.9, (6, 6, 38, 38))]
base = {"target": "person", "atSec": 0.0, "x": 0.1, "y": 0.1, "w": 0.5, "h": 0.5}
with tempfile.TemporaryDirectory() as d:
    os.mkdir(os.path.join(d, "inputs"))
    open(os.path.join(d, "inputs", "ref-clip.mp4"), "wb").close()
    os.chdir(d)

    # Integer +1 overestimate (49 reported, 48 readable) and fractional round-up (48.6 reported, 48 readable).
    for reported in (49.0, 48.6):
        track_edit.cv.VideoCapture = lambda *_a, r=reported, **_k: OverCap(r, 48)
        res = track_edit.track(base, det)
        assert "error" not in res, (reported, res)
        assert res["points"][0]["t"] == 0.0
        assert abs(res["points"][-1]["t"] - 47 / 24.0) < 1e-5, res["points"][-1]

    # Mark mapped to the phantom frame 48 remaps cleanly to actual last frame 47.
    track_edit.cv.VideoCapture = lambda *_a, **_k: OverCap(49.0, 48)
    end_mark = track_edit.track({"target": "person", "atSec": 2.0, "x": 0.1, "y": 0.1, "w": 0.5, "h": 0.5}, det)
    assert "error" not in end_mark and abs(end_mark["points"][-1]["t"] - 47 / 24.0) < 1e-5, end_mark

    # Marks at both 47/24 and 2.0 collide once phantom frame 48 collapses to 47.
    track_edit.cv.VideoCapture = lambda *_a, **_k: OverCap(49.0, 48)
    dup = track_edit.track({
        "target": "person", "atSec": 47 / 24.0, "x": 0.1, "y": 0.1, "w": 0.5, "h": 0.5,
        "additional": [{"atSec": 2.0, "x": 0.1, "y": 0.1, "w": 0.5, "h": 0.5}],
    }, det)
    assert dup == {"error": "duplicate"}, dup

    # Genuinely short (2 frames missing) and empty clips still fail loudly.
    for reported, actual in ((49.0, 47), (1.0, 0)):
        track_edit.cv.VideoCapture = lambda *_a, r=reported, a=actual, **_k: OverCap(r, a)
        try:
            track_edit.track(base, det)
        except ValueError as exc:
            assert "short clip" in str(exc), str(exc)
        else:
            raise AssertionError(f"expected short clip for {(reported, actual)}")

    # Corrupt penultimate frame when phantom last frame fails grab raises bad frame.
    track_edit.cv.VideoCapture = lambda *_a, **_k: OverCap(49.0, 48, corrupt_idx=47)
    try:
        track_edit.track(base, det)
    except ValueError as exc:
        assert "bad frame" in str(exc), str(exc)
    else:
        raise AssertionError("expected bad frame")
print("ok")
`, join(tools.repoRoot, 'packages/workbench/tools')], { encoding: 'utf8' });
  expect(out.trim()).toBe('ok');
});

it.runIf(tools.vision)('[Batch 6c] preserves exception type and message in __main__ instead of collapsing runtime/decode errors to unavailable', () => {
  const out = execFileSync(tools.vision!.python, ['-I', '-c', `
import contextlib, io, json, os, runpy, sys, tempfile, types
import cv2 as cv
script = sys.argv[1]
base_req = json.dumps({"target": "person", "atSec": 0.0, "x": 0.1, "y": 0.1, "w": 0.5, "h": 0.5})

def run_main(detector_cls, cap_factory):
    orig_cap = cv.VideoCapture
    orig_argv = sys.argv[:]
    stubs = {
        "edit_regions": types.SimpleNamespace(Detector=detector_cls),
        "subject_gap": types.SimpleNamespace(confirm=lambda *a, **k: None),
        "subject_link": types.SimpleNamespace(features=lambda *a, **k: None, reconnect=lambda *a, **k: {}, recover=lambda *a, **k: set()),
        "subject_masks": types.SimpleNamespace(Segmenter=lambda: None),
        "subject_time": types.SimpleNamespace(observe=lambda *a, **k: None, refine=lambda *a, **k: None),
    }
    saved = {k: sys.modules.get(k) for k in stubs}
    stdout_buf, stderr_buf = io.StringIO(), io.StringIO()
    try:
        sys.modules.update(stubs)
        cv.VideoCapture = cap_factory
        sys.argv = [script, base_req]
        with contextlib.redirect_stdout(stdout_buf), contextlib.redirect_stderr(stderr_buf):
            runpy.run_path(script, run_name="__main__")
    finally:
        cv.VideoCapture = orig_cap
        sys.argv = orig_argv
        for k, v in saved.items():
            if v is None:
                sys.modules.pop(k, None)
            else:
                sys.modules[k] = v
    return json.loads(stdout_buf.getvalue()), stderr_buf.getvalue()

class EmptyCap:
    def get(self, p):
        if p == cv.CAP_PROP_FRAME_COUNT: return 10
        if p == cv.CAP_PROP_FPS: return 8.0
        if p in (cv.CAP_PROP_FRAME_WIDTH, cv.CAP_PROP_FRAME_HEIGHT): return 64
        return 0
    def grab(self): return False
    def release(self): pass

class BoomDetector:
    def __init__(self): raise RuntimeError("decoder crashed")

class MissingImportDetector:
    def __init__(self): raise ImportError("missing foo")

class MissingModelDetector:
    def __init__(self): raise FileNotFoundError("no yolox")

class OkDetector:
    def __init__(self): pass
    def __call__(self, _f): return []

with tempfile.TemporaryDirectory() as d:
    os.mkdir(os.path.join(d, "inputs"))
    open(os.path.join(d, "inputs", "ref-clip.mp4"), "wb").close()
    os.chdir(d)

    rt, rt_err = run_main(BoomDetector, lambda *_a, **_k: EmptyCap())
    assert rt == {"error": "failed", "detail": "RuntimeError: decoder crashed"}, rt
    assert "RuntimeError: decoder crashed" in rt_err, rt_err

    short, short_err = run_main(OkDetector, lambda *_a, **_k: EmptyCap())
    assert short == {"error": "failed", "detail": "ValueError: short clip"}, short
    assert "ValueError: short clip" in short_err, short_err

    imp, _ = run_main(MissingImportDetector, lambda *_a, **_k: EmptyCap())
    assert imp == {"error": "unavailable"}, imp

    missing_model, _ = run_main(MissingModelDetector, lambda *_a, **_k: EmptyCap())
    assert missing_model == {"error": "unavailable"}, missing_model
print("ok")
`, script], { encoding: 'utf8' });
  expect(out.trim()).toBe('ok');
});
