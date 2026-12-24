import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { detectTools } from '../config.ts';
import { validInstance } from '../edit-review.ts';
import { visualVerdict } from '../visual-review.ts';
import type { InstanceEvidence } from '../../shared/types.ts';

const tools = detectTools(resolve(import.meta.dirname, '../../../..'));

it.runIf(tools.vision)('checks the native protected island on both sides of an apparent one-pixel loss', () => {
  const data = execFileSync(tools.vision!.python, ['-I', '-c', `
import sys, tempfile, json, os, cv2 as cv, numpy as np
sys.dont_write_bytecode=True
sys.path.insert(0,sys.argv[1])
from subject_masks import encode
from scene_context import measure_scene
from protection_detail import ProtectionDetail
from instance_check import inspect_track
from types import SimpleNamespace

cv.setNumThreads(1)
mask=np.zeros((216,384),np.uint8)
mask[70:120,100:150]=1
protected=np.zeros_like(mask)
protected[90,120]=1
mask[protected!=0]=0
point=dict(box=[100/384,70/216,50/384,50/216],mask=encode(mask),protected=encode(protected),
           others=[[120/384,90/216,1/384,1/216]])
points=[dict(point,t=i/12) for i in range(13)]
span={'from':0,'to':1.1}
window=dict(reference=span,other=span,edit=dict(target='object',protect=True))
track=dict(points=points,segmentation='sam2')
original=np.zeros((648,1152,3),np.uint8)
edited=original.copy()
edited[210:360,300:450]=240
edited[270:273,360:363]=0
small=lambda f: cv.resize(f,(320,180),interpolation=cv.INTER_AREA)
assert small(edited)[75,100,0]>32
with tempfile.TemporaryDirectory() as folder:
    paths=[os.path.join(folder,name+'.avi') for name in ('source','result')]
    frames=[]
    for p,base in zip(paths,(original,edited)):
        writer=cv.VideoWriter(p,cv.VideoWriter_fourcc(*'FFV1'),12,(1152,648))
        assert writer.isOpened()
        for i in range(13):
            f=base.copy()
            if p==paths[1]:
                if i==6: f[271,361]=240
                if i==8:
                    f[265:281,355:371]=0
                    f[271,361]=240
                if i==10: f[270:273,360:363]=240
                frames.append(small(f))
            writer.write(f)
        writer.release()

    def check(indices,aligned=True):
        detail=ProtectionDetail(paths,track,window,aligned)
        times=[i/12 for i in indices]
        inst=dict(enclosed=0.)
        measure_scene(None,track,window,inst,[small(original)]*len(times),[frames[i] for i in indices],
                      times,times,[],None,aligned=aligned,detail=detail)
        inst.update(detail.summary())
        return inst

    clean=check([2])
    one=check([6])
    adjacent=check([5])
    later=check([2,10])
    assert frames[8][75,100,0]<32
    hidden=check([2,8])
    assert check([8,2])['enclosed']==hidden['enclosed']
    assert check([2],False)['enclosed']==1
    points[3]['cut']=True
    assert check([2])['enclosed']==1
    points[3].pop('cut')
    points[1]['box']=None
    assert check([2])['enclosed']==1
    points[1]['box']=point['box']
    regions=SimpleNamespace(image=original,objects=[],detect=lambda image: [])
    detail=ProtectionDetail(paths,track,window,True)
    def inspect(i):
        return inspect_track(regions,track,window,[(i/12,small(original))],[(i/12,frames[i])],detail=detail)
    assert inspect(2)['enclosed']==0
    assert inspect(8)['enclosed']==0
    assert abs(detail.confirm()-1/9)<1e-6
    detail=ProtectionDetail(paths,track,window,True)
    assert inspect(2)['enclosed']==0
    detail.seeks=24
    assert detail.confirm()==1 and detail.summary()['localProtection']['cleared']==0
    assert inspect(10)['enclosed']==1
    print(json.dumps([clean,one,adjacent,later,hidden]))
`, resolve(tools.repoRoot, 'packages/workbench/tools')], { encoding:'utf8' });
  const [clean, one, adjacent, later, hidden] = JSON.parse(data);
  const instance: InstanceEvidence = { segmentation: 'sam2', total: 9, tracked: 9, samples: 9, reidentified: 0, recovered: 0,
    identity: { status: 'matched', usable: 9, matched: 9, conflicts: 0, repeated: 0 },
    targetFound: true, before: .5, after: .9, improved: 1, changed: .72, others: 1,
    collateral: 0, outside: 0, interrupted: false };
  function verdict(fields: Partial<InstanceEvidence>) {
    const row = { ...instance, ...fields };
    expect(validInstance(row)).toBe(true);
    return visualVerdict({ phase: .5, direction: 'right', otherDirection: 'right', reversed: false,
      temporal: 'aligned', editTarget: 'object', subject: .82, semantic: .97, instance: row }, true, true, true).status;
  }
  expect(clean).toMatchObject({ enclosed: 0, localProtection: { pixels: 1, changed: 1, nativePixels: 9,
    nativeChanged: 0, neighbors: 2, cleared: 1 } });
  expect(verdict(clean)).toBe('accepted');
  expect(one.enclosed).toBeCloseTo(1/9);
  expect(adjacent.enclosed).toBe(1);
  expect(later.enclosed).toBe(1);
  expect(hidden.enclosed).toBeCloseTo(1/9);
  for (const row of [one, adjacent, later, hidden]) expect(verdict(row)).toBe('needs_review');
  expect(validInstance({ ...instance, localProtection: { ...clean.localProtection, neighbors: 1 } })).toBe(false);
  expect(validInstance({ ...instance, localProtection: { ...clean.localProtection, nativeChanged: 1 } })).toBe(false);
}, 20_000);
