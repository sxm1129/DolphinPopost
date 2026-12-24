import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { trackAt, type EditTrack } from '../../shared/types.ts';
import { decodePlane, displayedTime, pixelMaskAt } from '../../shared/subject-mask.ts';
import { detectTools } from '../config.ts';
import { hasEditablePixels } from '../instance-guard.ts';
import { defaultChildRunner } from '../pipeline.ts';
import { localVision, readEvidence } from '../vision.ts';
import { checkInstance } from '../edit-review.ts';

const tools = detectTools(resolve(import.meta.dirname, '../../../..'));
const adapter = join(tools.repoRoot, 'packages/workbench/tools');

it('sends large mask evidence by pipe and refuses legacy box evidence for a pixel request', async () => {
  const track: EditTrack = { label: 13, segmentation: 'sam2', points: Array.from({ length: 120 }, (_, i) => ({
    t: i/8, box: [.1,.1,.5,.4], others: [], mask: 'abc'.repeat(800),
  })) };
  const signal = new AbortController().signal;
  const reader = localVision({ ...tools, vision: { python: 'python', model: 'clip' } }, process.cwd(),
    async (_, args, opts) => {
      expect(args.at(-1)).toBe('-');
      const input = opts?.stdinText;
      expect(JSON.parse(input!).track).toEqual(track);
      return defaultChildRunner(process.execPath, ['-e',
        'const fs=require("fs");const text=fs.readFileSync(0,"utf8");console.log(JSON.stringify([JSON.parse(text).track.points.length]))'],
      { stdinText: input });
    }, signal)!;
  const w = { reference: { from: 0, to: 15 }, other: { from: 0, to: 15 }, track, sourceEdit: true };
  expect(await reader([w])).toEqual([120]);
  const evidence = { total: 8, tracked: 8, samples: 8, targetFound: true, others: 1, before: .55, after: .82,
    improved: 1, changed: .8, collateral: 0, outside: 0, interrupted: false };
  const row = { index: 0, instance: evidence, subject: .8, semantic: .95, editMatch: { before: .55, after: .82 },
    direction: 'left', otherDirection: 'left', reversed: false, phase: .5 };
  const read = (instance: object) => readEvidence(async () => [{ ...row, instance }], [w], signal);
  expect((await read(evidence))?.[0]).toBeUndefined();
  const good = { ...evidence, total: 120, tracked: 120, segmentation: 'sam2' as const, reidentified: 0 };
  expect((await read({ ...good, total: 8, tracked: 8 }))?.[0]).toBeUndefined();
  expect((await read({ ...good, reidentified: 1 }))?.[0]).toBeUndefined();
  expect((await read(good))?.[0]?.instance).toMatchObject(good);
  for (const delta of [{ segmentation: 'grabcut' as const }, { reidentified: 1 }, { tracked: 7 }]) {
    const review: string[] = [];
    checkInstance({ ...good, ...delta }, [], review);
    expect(review.length).toBeGreaterThan(0);
  }
});

it.runIf(tools.vision)('re-links only a distinctive sequence and rejects lookalikes, brief flashes and jumps', () => {
  const output = execFileSync(tools.vision!.python, ['-I','-c',`
import sys, numpy as np, cv2 as cv
sys.dont_write_bytecode=True
sys.path.insert(0,sys.argv[1])
from subject_link import candidate_run, reconnect
from subject_masks import Segmenter
from track_edit import Detection
frame=np.full((216,384,3),35,np.uint8)
cv.circle(frame,(100,100),40,(50,170,230),-1)
mask=Segmenter.foreground(frame,(.1,.2,.3,.5))
assert mask[100,100] and not mask[50,50]
a=Detection(frame,13,.9,(60,60,140,140))
b=Detection(frame,13,.9,(250,60,330,140))
def run(rows,score): return candidate_run(rows,{a:.9,b:score})
assert len(run([[a,b],[b,a],[a,b]],.7))==3
assert not run([[a,b]]*4,.88)
assert not run([[a],[a],[],[a]],.8)
assert not run([[a],[b],[a]],.9)
assert not run([[b]]*4,.72)
def link(rivals):
    frames=[[b]]*5+[[a,*rivals]]
    chosen=[None]*5+[a]
    def encode(ds):
        return np.array([[1.,0.] if d is a else [.96,.28] for d in ds])
    links=reconnect(frames,{5},5,a,chosen,np.arange(6)/8,lambda *args:b,encode)
    return links,chosen
assert link([])==({0:.96},[b]*5+[a])
assert link([b])==({},[None]*5+[a])
print('ok')
`, adapter], { encoding: 'utf8' });
  expect(output.trim()).toBe('ok');
});

it.runIf(tools.vision)('detects independent changes even inside another subject, including isolated weak detections', () => {
  const result = execFileSync(tools.vision!.python, ['-I','-c',`
import sys, numpy as np, json
sys.dont_write_bytecode=True
sys.path.insert(0,sys.argv[1])
from instance_check import inspect_track, measured_directions
from subject_masks import encode
from types import SimpleNamespace
before=np.zeros((216,384,3),np.uint8)
samples=[((x/384,.25,.125,.5),x+before) for x in range(30,170,20)]
def boxes(f):
    x=int(f[0,0,0])
    return [(13,.95,(x,54,x+48,162))]
assert measured_directions(boxes,13,samples)==('right','right')
assert not measured_directions(lambda f:boxes(f)*2,13,samples)
assert not measured_directions(lambda f:boxes(before+30),13,samples)
assert not measured_directions(boxes,13,samples[:5])
keep=np.zeros(before.shape[:2],np.uint8)
keep[70:100,80:120]=1
visible=np.zeros_like(keep)
visible[20:190,30:260]=1
visible[keep>0]=0
point=dict(t=0,mask=encode(visible),protected=encode(keep),box=[30/384,20/216,230/384,170/216],
           others=[[80/384,70/216,40/384,30/216],[.8,.2,.1,.3]])
span={'from':0,'to':1}
window=dict(reference=span,other=span,edit=dict(target='object'))
def encode_views(crops):
    assert len(crops)==3 and all(c.shape==crops[0].shape for c in crops)
    assert all(c[55,55].tolist()==[104,117,123] for c in crops)
    return np.array([[0.,1.],[1.,0.],[1.,0.]])
regions=SimpleNamespace(image=before,objects=[(2,.99,(10,10,110,110))],encode=encode_views)
def check(weak,edit,harm):
    edited=before.copy()
    if edit: edited[visible>0]=180
    if harm=='edge':
        edited[70,80:120]=edited[99,80:120]=180
        edited[70:100,80]=edited[70:100,119]=180
    elif harm: edited[keep>0]=180
    track=dict(segmentation='sam2',points=[dict(point,embedded=[0] if weak else [])])
    return inspect_track(regions,track,window,[(0,before)],[(0,edited)])
assert check(True,True,'edge')['enclosed']==0
print(json.dumps([check(False,True,False),check(False,True,True),check(True,False,True),check(True,True,True)]))
`,adapter], { encoding: 'utf8' });
  const rows = JSON.parse(result);
  expect(rows.map((r: {collateral: number}) => r.collateral)).toEqual([0,1,1,0]);
  expect(rows[3].enclosed).toBe(1);
  const review: string[] = [];
  checkInstance({ ...rows[3], total: 3, tracked: 3, samples: 3 }, [], review);
  expect(review.join()).toContain('保护区域');
});

it.runIf(tools.vision)('checks thin protected subjects separately from an intact bystander', () => {
  const raw = execFileSync(tools.vision!.python, ['-I','-c',`
import sys,numpy as np,json
from types import SimpleNamespace
sys.dont_write_bytecode=True
sys.path.insert(0,sys.argv[1])
from instance_check import inspect_track
from subject_masks import encode
def measure(width):
    keep=np.zeros((216,384),np.uint8)
    keep[72:84,96:96+width]=1
    visible=np.zeros_like(keep)
    visible[24:192,36:264]=1
    visible[keep>0]=0
    before=np.zeros((180,320,3),np.uint8)
    after=before.copy()
    after[20:160,30:220]=180
    points=[dict(t=t,mask=encode(visible),protected=encode(keep),box=[30/320,20/180,190/320,140/180],
                 others=[[80/320,60/180,10/320,10/180],[.8,.2,.1,.3]]) for t in [0,.125,.25]]
    span={'from':0,'to':.375}
    regions=SimpleNamespace(image=before,objects=[(2,.99,(10,10,110,110))],
        encode=lambda crops:np.tile([[0.,1.],[1.,0.],[1.,0.]],(3,1)))
    return inspect_track(regions,dict(segmentation='sam2',points=points),
        dict(reference=span,other=span,edit=dict(target='object')),
        [(p['t'],before) for p in points],[(p['t'],after) for p in points])
print(json.dumps([measure(3),measure(1)]))
`,adapter], { encoding: 'utf8' });
  const [thin, tiny] = JSON.parse(raw);
  expect(thin.collateral).toBe(1);
  expect(tiny.enclosed).toBe(1);
  for (const item of [thin,tiny]) {
    const failure: string[] = [], review: string[] = [];
    checkInstance(item, failure, review);
    expect(failure.length + review.length).toBeGreaterThan(0);
  }
});

it.runIf(tools.vision)('keeps stationary occluders fixed between samples and contains local model failures', () => {
  const raw = execFileSync(tools.vision!.python, ['-I','-c',`
import sys,numpy as np,json,types
from unittest.mock import patch
sys.dont_write_bytecode=True
sys.path.insert(0,sys.argv[1])
from subject_masks import Segmenter,encode
def fail(*args,**kwargs): raise OSError('incomplete local cache')
fake=types.SimpleNamespace(Sam2Model=types.SimpleNamespace(from_pretrained=fail))
cpu=types.SimpleNamespace(set_num_threads=lambda n:None,cuda=types.SimpleNamespace(is_available=lambda:False))
cpu.backends=types.SimpleNamespace(mps=cpu.cuda)
with patch('pathlib.Path.is_file',return_value=True),patch.dict(sys.modules,{'torch':cpu,'transformers':fake,
        'safetensors':types.SimpleNamespace(SafetensorError=ValueError)}):
    s=Segmenter()
assert s.kind=='grabcut'
plane=np.zeros((216,384),np.uint8)
plane[70:120,100:120]=1
full=np.ones_like(plane)
stripes=np.zeros_like(plane)
stripes[:,::5]=1
s.predict=lambda f,b:[full.copy(),stripes.copy()]
assert s.extract(None,[0,0,1,1],[[0,0,1,1]]) is None
s.predict=lambda f,b:[full.copy(),plane.copy()]
print(json.dumps([s.extract(None,[x/384,50/216,150/384,100/216],[[100/384,70/216,20/384,50/216]]) for x in [50,62,74]]))
`, adapter], {encoding:'utf8'});
  const planes = JSON.parse(raw);
  const track: EditTrack = { label: 1, fps: 24, segmentation: 'sam2', points: [50,62,74].map((x,i) => ({
    t: i/8, box: [x/384,50/216,150/384,100/216], others: [[100/384,70/216,20/384,50/216]], ...planes[i],
  })) };
  for (const i of [0,1,2,3]) {
    const mask = pixelMaskAt(track,i/24)!;
    expect(mask[90*384+140]).toBe(255);
    expect(mask.slice(90*384+100,90*384+120).some(Boolean)).toBe(false);
  }
  track.points[1]!.cut = true;
  expect(displayedTime(track,.01)).toBe(0);
  expect(pixelMaskAt(track,displayedTime(track,.01))?.[90*384+140]).toBe(255);
  expect(pixelMaskAt(track,displayedTime(track,.06))).toBeUndefined();
});

it.runIf(tools.vision)('preserves holes at overlaps, rejects malformed runs and never morphs across a cut', () => {
  const plane = execFileSync(tools.vision!.python, ['-I', '-c', `
import sys,numpy as np
sys.dont_write_bytecode=True
sys.path.insert(0,sys.argv[1])
from subject_masks import encode, decode, separate
p=np.zeros((216,384),np.uint8)
p[20:190,30:260]=1
q=np.zeros_like(p)
q[60:100,60:100]=1
m=separate(p,[q])
assert np.array_equal(decode(encode(m)),m)
print(encode(m))
`, adapter], { encoding: 'utf8' }).trim();
  const track: EditTrack = { label: 0, segmentation: 'sam2', points: [0,.125,.25].map((t,i) => ({
    t, box: [.05,0,.8,1], mask: plane, others: [[.1,0,.6,1]], cut: i === 2,
  })) };
  expect(hasEditablePixels(track, 24, 7)).toBe(true);
  expect(pixelMaskAt(track,.06)?.[75*384+75]).toBe(0);
  expect(pixelMaskAt(track,.06)?.[75*384+125]).toBe(255);
  expect(trackAt(track,.20)?.box).toBeNull();
  expect(pixelMaskAt(track,.20)).toBeUndefined();
  for (const bad of ['', 'AQ==', '////', plane + plane, 'A'.repeat(20000)]) expect(decodePlane(bad)).toBeUndefined();
});
