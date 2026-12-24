import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { detectTools } from '../config.ts';
import { checkInstance, validInstance } from '../edit-review.ts';
import { validTrack } from '../instance-track.ts';
import type { EditTrack, JobRecord } from '../../shared/types.ts';

const tools = detectTools(resolve(import.meta.dirname, '../../../..'));
const adapter = resolve(tools.repoRoot, 'packages/workbench/tools');
function python(script: string) {
  return execFileSync(tools.vision!.python, ['-I', '-c', `
import sys, numpy as np, cv2 as cv
sys.dont_write_bytecode=True
sys.path.insert(0,sys.argv[1])
${script}`,adapter], {encoding:'utf8'}).trim();
}

it.runIf(tools.vision)('uses both temporal neighbours to repair a missing patch but never crosses a scene or a lost sample', () => {
  expect(python(`
from subject_time import refine, Observation
from subject_masks import decode
frame=np.random.default_rng(2).integers(0,255,(216,384),np.uint8)
target=np.zeros_like(frame)
target[30:160,30:260]=1
def run(cut=False,gap=False,invalid=None):
    points=[dict(t=i/8,box=[0,0,1,1],others=[]) for i in range(3)]
    points[2]['cut']=cut
    middle=target.copy()
    middle[67:75,80:87]=0
    obs=[Observation(frame,m,[]) for m in (target,middle,target)]
    if gap: obs[0]=None
    if invalid is not None:
        obs[invalid].target=target-middle
    refine(points,obs)
    if invalid is not None:
        assert points[invalid]['box'] is None and not points[1].get('temporal')
    return decode(points[1]['mask'])[70,83]
assert run()==1 and run(True)==0 and run(False,True)==0
assert run(invalid=0)==0 and run(invalid=2)==0
print("ok")
`)).toBe('ok');
});

it('holds the original collateral, coverage, gain and interruption gates', () => {
  const base = {total: 10,tracked: 10, samples: 10, targetFound: true, before: .55,after:.85,improved:1,
    changed:.8, others:2, outside:0,collateral:0,interrupted:false,segmentation:'sam2' as const,reidentified:0};
  for (const delta of [{collateral:.081},{outside:.026},{after:.589},{tracked:9},{interrupted:true},{enclosed:.081}]) {
    const failure: string[] = [], review: string[] = [];
    checkInstance({...base,...delta},failure,review);
    expect(review.length).toBeGreaterThan(0);
  }
  for (const delta of [{collateral:.201},{outside:.081},{after:.56},{changed:.02}]) {
    const failure: string[] = [];
    checkInstance({...base,...delta},failure,[]);
    expect(failure.length).toBeGreaterThan(0);
  }
});

it.runIf(tools.vision)('requires local reference agreement for a transient part and keeps the compositor protection', () => {
  const result = JSON.parse(python(`
import json
from types import SimpleNamespace
from subject_masks import decode
from subject_time import Layer, Observation, refine, moves_with_target
from instance_check import inspect_track
shape=(216,384)
gray=np.random.default_rng(30).integers(0,255,shape,np.uint8)
target=np.zeros(shape,np.uint8)
target[20:180,32:288]=1
hole=np.zeros_like(target)
hole[60:86,112:142]=1
part=Layer(0,hole,0,.45,True,False)
def build(mode):
    points=[dict(t=i/8,box=[32/384,20/216,256/384,160/216],
        others=[[112/384,60/216,30/384,26/216],[.82,.25,.1,.5]],embedded=[0]) for i in range(3)]
    observations=[Observation(gray,target,[part] if i==1 or mode=='persistent' else []) for i in range(3)]
    for point,observation in zip(points,observations):
        if not observation.layers:
            point['others']=point['others'][1:]
            point.pop('embedded')
    observations[1].layers=[Layer(0,hole,0,.45,True,mode=='zoom')]
    if mode=='cut': points[1]['cut']=True
    refine(points,observations)
    return dict(points=points,label=2,segmentation='sam2',fps=8)
for mode in ('cut','zoom','persistent'):
    assert 'parts' not in build(mode)['points'][1]
track=build('ok')
middle=track['points'][1]
assert middle['parts']==[0]
assert not decode(middle['mask'])[72,120] and decode(middle['protected'])[72,120]
motion=np.zeros((*shape,2),np.float32)
motion[hole>0]=[6,0]
assert not moves_with_target(part,target,[(target>0,target>0,[],motion)]*2)
motion[:]=0
left,right=target>0,target>0
left[60:86,127:142]=False
right[60:86,112:127]=False
assert not moves_with_target(part,target,[(v,target>0,[],motion) for v in (left,right)])
valid,partial=target>0,target>0
partial[60:86,130:142]=False
motion[60:86,122:142]=[6,0]
sides=[(valid,valid,[],motion),(partial,valid,[],np.zeros_like(motion))]
assert not moves_with_target(part,target,sides)
assert not moves_with_target(part,target,sides[::-1])
before=np.zeros((*shape,3),np.uint8)
after=cv.cvtColor(gray,cv.COLOR_GRAY2BGR)
after[target==0]=0
reference=after[20:180,32:288].copy()
def check(mode):
    out=after.copy()
    if mode=='isolated':out=before.copy()
    if mode in ('isolated','harm'): out[hole!=0]=[255,0,255]
    points=track['points']
    span={'from':0,'to':.375}
    regions=SimpleNamespace(image=reference,objects=[(2,.9,(0,0,256,160))],
        encode=lambda batch:np.tile([[0.,1.],[1.,0.],[1.,0.]],(3,1)))
    return inspect_track(regions,track,dict(reference=span,other=span,edit=dict(target='object')),
        [(p['t'],before) for p in points],[(p['t'],out if i==1 else after) for i,p in enumerate(points)])
report=dict(ok=check('match'),harm=check('harm'),isolated=check('isolated'),track=track)
hole[:]=0
hole[60:86,285:315]=1
points=[dict(t=i/8,box=middle['box'],others=[[285/384,60/216,30/384,26/216]]) for i in range(3)]
refine(points,[Observation(gray,target,[part]) for _ in points])
assert points[1]['contested']==[0]
track=dict(points=points,label=2,segmentation='sam2',fps=8)
after[:]=0
after[hole>0]=255
after[48:54,277:285]=255
for n in (48,47):
    assert check('match')['collateral']==1
    after[48,277]=0
print(json.dumps(report))
`));
  const {ok,harm,isolated} = result;
  expect(ok.attributed).toBe(1);
  expect(ok.enclosed).toBe(0);
  expect(harm.enclosed).toBe(1);
  expect(isolated.collateral).toBe(1);
  for (const row of [ok,harm,isolated]) {
    expect(validInstance(row)).toBe(true);
    const failure: string[] = [], review: string[] = [];
    checkInstance(row, failure, review);
    expect(failure.length+review.length===0).toBe(row===ok);
  }
  const track: EditTrack = result.track;
  const job = { trimStartSec:0,trimEndSec:.375,editTarget:'object',anchorStrategy:'source_edit',
    assets:[{role:'ref_video',id:'r'}],editBox:{assetId:'r',atSec:0,x:.1,y:.1,w:.6,h:.65} } as JobRecord;
  expect(validTrack(track,job)).toBe(true);
  for (const invalid of [{parts:[1]}, {parts:[0,0]}, {temporal:false}, {cut:true}, {contested:[5]}]) {
    const copy = structuredClone(track);
    Object.assign(copy.points[1]!,invalid);
    expect(validTrack(copy,job)).toBe(false);
  }
});
