import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { detectTools } from '../config.ts';
import { checkInstance, validInstance } from '../edit-review.ts';

const tools = detectTools(resolve(import.meta.dirname, '../../../..'));

it.runIf(tools.vision)('verifies perspective changes on distributed visible details without accepting a similar background or a partial swap', () => {
  const rows = JSON.parse(execFileSync(tools.vision!.python, ['-I', '-c', `
import sys, json, cv2 as cv, numpy as np
sys.dont_write_bytecode=True
sys.path.insert(0,sys.argv[1])
from subject_identity import verify
from scene_context import complete_edit
cv.setNumThreads(1)
def texture(seed):
    rng=np.random.default_rng(seed)
    image=cv.GaussianBlur(rng.integers(0,255,(192,192,3),np.uint8),(3,3),0)
    for x,y in rng.integers(5,187,(80,2)):
        cv.circle(image,(x,y),int(rng.integers(4,16)),tuple(map(int,rng.integers(0,250,3))),-1)
    return image
target, rival=texture(6), texture(62)
def shots(image, slight=False):
    corners=np.float32([[0,0],[191,0],[191,191],[0,191]])
    poses=[]
    for i in range(5):
        quad=np.float32([[22+i,22-i],[141+i*2,9+i],[182,185+i],[14-i,159-i]])
        if slight: quad=np.float32([[15+i,28-i],[161+i*2,12+i],[188,160+i],[44-i,184-i]])
        transform=cv.getPerspectiveTransform(corners,quad)
        out=cv.warpPerspective(image,transform,(192,192))
        mask=cv.warpPerspective(np.ones((192,192),np.uint8),transform,(192,192))
        visible=cv.erode(mask,np.ones((5,5),np.uint8))!=0
        if i%2: visible[80:110,5:91]=False
        out[~visible]=210
        poses.append((np.zeros_like(out),out,visible))
    return poses
good,bad=shots(target),shots(rival)
partial=[]
for old,out,mask in good:
    result=out.copy()
    result[72:]=old[72:]
    partial.append((old,result,mask))
assert verify(partial,target)['status']!='matched'
assert sum(bool(complete_edit(*p,target)) for p in good)>=4
assert not any(complete_edit(*p,target) for p in bad)
background=[]
for (_,a,visible),(_,b,_) in zip(good,bad):
    changed=visible.copy()
    changed[:,:55]=changed[:,135:]=False
    scene=a.copy()
    scene[changed]=b[changed]
    background.append((a,scene,visible))
unchanged=[[(target,out,mask) for _,out,mask in poses] for poses in [good,shots(target,True)]]
print(json.dumps([verify(probes,target) for probes in
    [good,bad,background,shots(cv.flip(target,1)),good[:3]+bad[3:],shots(np.full_like(target,120)),*unchanged]]))
`,resolve(tools.repoRoot, 'packages/workbench/tools')], {encoding:'utf8'}));
  expect(rows[0]).toMatchObject({status:'matched',conflicts:0,aliased:0});
  expect(rows[0].matched).toBeGreaterThanOrEqual(4);
  for (const [i,identity] of rows.entries()) {
    const record={segmentation:'sam2' as const,total:5,tracked:5,samples:5,reidentified:0,identity,
      targetFound:true,before:.5,after:.9,improved:1,changed:.8,others:0,collateral:0,outside:0,interrupted:false};
    expect(validInstance(record)).toBe(true);
    const failures: string[] = [], review: string[] = [];
    checkInstance(record,failures,review);
    expect(!failures.length && !review.length).toBe(i===0);
  }
}, 20_000);
