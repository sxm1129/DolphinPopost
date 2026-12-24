import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { detectTools } from '../config.ts';
import { validInstance } from '../edit-review.ts';
import { visualVerdict } from '../visual-review.ts';

const tools = detectTools(resolve(import.meta.dirname, '../../../..'));
function measure(test: string) {
  return execFileSync(tools.vision!.python, ['-I', '-c', `
import sys, numpy as np
from types import SimpleNamespace
sys.dont_write_bytecode=True
sys.path.insert(0,sys.argv[1])
from subject_masks import encode
from scene_context import measure_scene, source_support

rng=np.random.default_rng(852)
target=rng.integers(0,256,(48,48,3),dtype=np.uint8)
source=rng.integers(0,256,(216,384,3),dtype=np.uint8)
edited=source.copy()
edited[80:128,96:144]=target
mask=np.zeros((216,384),np.uint8)
mask[80:128,96:144]=1
regions=SimpleNamespace(image=target,objects=[(2,.93,(0,0,48,48))])
point=dict(box=[96/384,80/216,48/384,48/216],mask=encode(mask),others=[])
track=dict(segmentation='sam2',points=[dict(point,t=i/8) for i in range(9)])
span=dict(**{'from':0,'to':1.125})
window=dict(reference=span,other=span,edit=dict(target='object',protect=True))
inst=dict(identity=dict(status='matched',matched=8),samples=8,tracked=9,total=9)
times=[.1,.25,.5,.625,.85,.75]
frames=[edited.copy() for _ in times]
features=np.tile([1.,0.],(len(times),1))
def extract(images):
    return features
def run():
    return measure_scene(regions,track,window,inst,[source]*len(times),frames,times,times,features,extract)
${test}
print('ok')
`, resolve(tools.repoRoot,'packages/workbench/tools')], {encoding:'utf8'}).trim();
}

it.runIf(tools.vision)('projects the reference independently, reporting both worst scores including the extra phase', () => {
  expect(measure(`
calls=[]
def extract(images):
    calls.append(images)
    f=features.copy()
    if len(calls)==1:
        assert all(np.array_equal(edit,edited) for edit in images)
        f[-1]=[.6,.8]
    elif len(calls)==2:
        assert not np.array_equal(images[0],source)
        f[2]=[.8,.6]
    return f
row=run()
assert row['samples']==6 and row['expected']==.6 and row['background']==.8
assert .9<row['coverage']<1 and row['error']==0 and row['outside']==0
assert not np.array_equal(source[80:128,96:144],target)
`)).toBe('ok');
});

it.runIf(tools.vision)('transports fractional pixel edges on the native plane, including a rounded frame boundary', () => {
  expect(measure(`
mask.fill(0)
mask[80:128,42:144]=1
fractional=dict(t=.25,box=[42.75/384,80/216,102/384,48/216],mask=encode(mask),others=[])
roi,plane,_,_=source_support([fractional],.25,(180,320,3))
assert roi[1].start==36
assert plane[80,35] and not plane[80,34]
mask.fill(0)
mask[80:128,282:384]=1
edge=dict(t=.5,box=[282/384,80/216,102/384+1e-9,48/216],mask=encode(mask),others=[])
_,plane,_,_=source_support([edge],.5,(180,320,3))
assert plane[80,-1] and not plane[80,0]
`)).toBe('ok');
});

it.runIf(tools.vision)('withholds evidence for even one wrong phase, localized damage, cut, lost track or sparse context', () => {
  expect(measure(`
assert run() is not None
frames[-1][80:128,96:144]=255-target
assert run() is None
frames[-1]=edited.copy()
frames[-1][16:22,40:46]=255
assert run() is None
frames[-1]=edited.copy()
track['points'][1]['cut']=True
assert run() is None
track['points'][1].pop('cut')
track['points'][5]['box']=None
assert run() is None
track['points'][5]['box']=point['box']
track['points'][5]['others']=[[0,0,1,1]]
assert run() is None
track['points'][5]['others']=[]
inst['identity']['matched']=7
assert run() is None
inst['identity']['matched']=8
times[-1]=times[0]
assert run() is None
`)).toBe('ok');
});

it.runIf(tools.vision)('rejects a half-swapped subject even when every changed pixel matches the target', () => {
  expect(measure(`
from subject_identity import verify
frames[-1][80:104,96:144]=source[80:104,96:144]
roi=np.s_[80:128,96:144]
pairs=[(source[roi],frame[roi],mask[roi]!=0) for frame in frames]
assert verify(pairs,target)['matched']==len(times)
assert run() is None
`)).toBe('ok');
});

it.runIf(tools.vision)('checks a thin protected subject at non-tracking timestamps independently of frame area', () => {
  expect(measure(`
occ=np.zeros_like(mask)
occ[85:123,116:124]=1
mask[occ!=0]=0
for p in track['points']:
    p.update(mask=encode(mask),protected=encode(occ),others=[[116/384,85/216,8/384,38/216]])
for frame in frames:
    frame[occ!=0]=source[occ!=0]
assert run() is not None
frames[0][occ!=0]=255-source[occ!=0]
assert run() is None
assert inst['enclosed']>.9
from scene_context import protected_damage
# A separate one-pixel neighbour has no interior and must not disappear.
occ[80:110,140]=1
edge=np.zeros_like(mask,bool)
edge[90,116]=True
assert protected_damage(occ,edge)==0
edge[80:110,140]=True
assert protected_damage(occ,edge)==1
`)).toBe('ok');
});

const protectedScene = `
occ=np.zeros_like(mask)
occ[85:123,116:124]=1
mask[occ!=0]=0
for p in track['points']:
    p.update(mask=encode(mask),protected=encode(occ),others=[[116/384,85/216,8/384,38/216]])
for frame in frames:
    frame[occ!=0]=source[occ!=0]
def damage(i):
    frames[i][occ!=0]=255-source[occ!=0]
`;

it.runIf(tools.vision)('keeps the worst protected damage despite first-frame noise and a high raw semantic score', () => {
  const [clean, noisy, extra, ok] = measure(protectedScene + `
damage(4)
assert run() is None
print(inst.pop('enclosed'))
frames[0][90,117]=np.where(source[90,117]<128,255,0)
assert run() is None
print(inst.pop('enclosed'))
frames[4][occ!=0]=source[occ!=0]
damage(-1)
assert run() is None
print(inst.pop('enclosed'))
`).split('\n');
  expect(ok).toBe('ok');
  expect(Number(clean)).toBeGreaterThan(.9);
  for (const enclosed of [Number(noisy), Number(extra)]) {
    const verdict = visualVerdict({
      phase: .5, direction: 'right', otherDirection: 'right', reversed: false, temporal: 'aligned',
      editTarget: 'object', subject: .82, semantic: .97, editMatch: { before: .5, after: .9 },
      instance: { segmentation: 'sam2', total: 9, tracked: 9, samples: 9, reidentified: 0, recovered: 0,
        identity: { status: 'matched', usable: 9, matched: 9, conflicts: 0, repeated: 0, aliased: 0 },
        targetFound: true, before: .5, after: .9, improved: 1, changed: .72, others: 1,
        collateral: 0, outside: 0, interrupted: false, enclosed },
    }, true, true, true);
    expect(verdict.status).toBe('needs_review');
    expect(verdict.reason).toContain('保护区域');
    expect(enclosed).toBe(Number(clean));
  }
});

it.runIf(tools.vision)('measures later protection even when an earlier scene probe cannot qualify for semantic credit', () => {
  expect(measure(protectedScene + `
inst['enclosed']=None
assert run() is not None and inst['enclosed'] is None
damage(4)
frames[0][16:22,40:46]=255-source[16:22,40:46]
assert run() is None and inst.pop('enclosed')>.9
frames[0]=source.copy()
assert run() is None and inst.pop('enclosed')>.9
times[0]=-.1
assert run() is None and inst.pop('enclosed')>.9
times[0]=.1
inst['identity']['matched']=7
assert run() is None and inst.pop('enclosed')>.9
inst['enclosed']=1.
assert run() is None and inst['enclosed']==1.
`)).toBe('ok');
});

it.runIf(tools.vision)('only uses synchronized protection probes and never grants scene credit without aligned motion', () => {
  expect(measure(protectedScene + `
def unaligned():
    return measure_scene(regions,track,window,inst,[source]*5,frames[:5],times[:5],other,
                         features[:5],extract,aligned=False)
other=times[:5]
assert unaligned() is None and 'enclosed' not in inst
damage(4)
other[4]+=.02
assert unaligned() is None and 'enclosed' not in inst
other[4]=times[4]
track['points'][7]['cut']=True
assert unaligned() is None and 'enclosed' not in inst
track['points'][7].pop('cut')
track['points'][1]['box']=None
assert unaligned() is None and inst['enclosed']>.9
`)).toBe('ok');
});

it.runIf(tools.vision)('keeps missing tracking evidence in review when a scene probe sees one changed pixel on a thin neighbour', () => {
  const [row, ok] = measure(`
import json
from instance_check import inspect_track
target=target[:40,:40]
source=source[:180,:320]
edited=source.copy()
edited[65:105,80:120]=target
edited[71:103,99]=source[71:103,99]
mask.fill(0)
mask[78:126,96:144]=1
occ=np.zeros_like(mask)
occ[85:123,119]=1
mask[occ!=0]=0
for p in track['points']:
    p.update(box=[96/384,78/216,48/384,48/216],mask=encode(mask),protected=encode(occ),
             others=[[116/384,85/216,8/384,38/216]])
def pixels(images):
    vectors=np.array(images,dtype=float).reshape(len(images),-1)
    return vectors/np.linalg.norm(vectors,axis=1,keepdims=True)
regions=SimpleNamespace(image=target,objects=[(2,.93,(0,0,40,40))],encode=pixels)
def samples(image):
    return [(p['t'],image) for p in track['points']]
inst=inspect_track(regions,track,window,samples(source),samples(edited))
assert inst['collateral'] is None and inst['enclosed'] is None
frames=[edited.copy() for _ in times]
frames[0][4:20,8:16]=255-source[4:20,8:16]
frames[1][90,99]=np.where(source[90,99]<128,255,0)
assert run() is None
print(json.dumps(inst))
`).split('\n');
  expect(ok).toBe('ok');
  const instance = JSON.parse(row!);
  expect(validInstance(instance)).toBe(true);
  expect(validInstance({ ...instance, unverifiedProtection: 'yes' })).toBe(false);
  expect(instance).toMatchObject({ enclosed: 1/32, collateral: null, unverifiedProtection: true,
    identity: { status: 'matched' } });
  const verdict = visualVerdict({ phase: .5, direction: 'right', otherDirection: 'right', reversed: false,
    temporal: 'aligned', editTarget: 'object', subject: .82, semantic: .97, instance }, true, true, true);
  expect(verdict.status).toBe('needs_review');
  expect(verdict.reason).toContain('独立可见区域不足');
});

it.runIf(tools.vision)('preserves precision at the raw semantic floor and the same-frame floor', () => {
  expect(measure(`
import vision
def check_inference():
    assert vision.torch.is_inference_mode_enabled()
    raise StopIteration
vision.local_model=check_inference
try:
    vision.inspect({})
except StopIteration:
    pass
row=vision.visual_floors(np.array([.719996,.8]),np.array([.71999,.9]))
assert row['semantic'] < .72 and row['pairedFloor'] < .72
assert row['pairedFloor']>=max(row['subject'],row['semantic'])
`)).toBe('ok');
}, 30_000);
