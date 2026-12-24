import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { detectTools } from '../config.ts';
import { checkInstance, validInstance } from '../edit-review.ts';
import { readEvidence } from '../vision.ts';
import { sourceEditPrompt, type EditTrack } from '../../shared/types.ts';

const tools = detectTools(resolve(import.meta.dirname, '../../../..'));

it('keeps every recovery start in the provider guide even with intervening empty frames', () => {
  const track: EditTrack = {label:7,segmentation:'sam2',points:Array.from({length:77},(_,i) => {
    const recovered = (i>=49 && i<=51) || (i>=61 && i<=63) || i>=73;
    return {t:i/8,box:i<40 || recovered ? [.1,.1,.2,.2] : null,others:[],recovered:recovered ? true : undefined};
  })};
  const guide = sourceEditPrompt('object','',track);
  for (const i of [49,61,73]) expect(guide).toContain(`${(i/8).toFixed(2)}秒`);
});

it('binds the identity verdict and recovered count to the sampled window and keeps old evidence review-only', async () => {
  const track: EditTrack = { label: 0, segmentation:'sam2', points:[0,.125,.25,.375].map((t,i) =>
    ({ t,box:[0,0,.3,.4],others:[],recovered:i===2 ? true : undefined })) };
  const window = {reference:{from:0,to:.375},other:{from:0,to:.375},track,sourceEdit:true};
  const identity = {status:'matched' as const, usable:3,matched:3,conflicts:0,repeated:0};
  const instance = {segmentation:'sam2' as const, total:3,tracked:3,samples:3,reidentified:0,recovered:1,identity,
    targetFound:true,before:.6,after:.9,improved:1,changed:.7,others:0,collateral:0,outside:0,interrupted:false};
  const read = (fields: object) => readEvidence(async () => [{ index:0,subject:.8,semantic:.93,phase:0,
    direction:'left',otherDirection:'left',editMatch:{before:.5,after:.91},reversed:false,instance:{...instance,...fields} }],
  [window],new AbortController().signal);
  expect((await read({}))?.[0]?.instance).toMatchObject(instance);
  for (const fields of [{ recovered:0 },{ identity:undefined },{ identity:{...identity,matched:2} },
    {identity:{...identity,conflicts:1}},{identity:{...identity,status:'mismatch'}}]) {
    expect((await read(fields))?.[0]).toBeUndefined();
  }
  const review: string[] = [];
  checkInstance({...instance,recovered:undefined,identity:undefined},[],review);
  expect(review.join()).toContain('身份');
});

it('preserves hard failures for an incompletely decoded recovered sequence', async () => {
  const track: EditTrack = {label:2,segmentation:'sam2',points:[0,.125,.25,.375].map(t =>
    ({t,box:[0,0,.3,.4],others:[],recovered:true}))};
  const instance = {segmentation:'sam2',total:4,tracked:3,samples:3,reidentified:0,recovered:4,
    identity:{status:'mismatch',usable:3,matched:0,conflicts:3,repeated:3},
    targetFound:true,before:.6,after:.9,improved:1,changed:.7,others:0,collateral:0,outside:.3,interrupted:false};
  const rows = await readEvidence(async () => [{index:0,subject:.8,semantic:.93,phase:0,
    direction:'left',otherDirection:'left',editMatch:{before:.5,after:.91},reversed:false,instance}],
  [{reference:{from:0,to:.5},other:{from:0,to:.5},track,sourceEdit:true}],new AbortController().signal);
  expect(rows?.[0]?.instance).toMatchObject(instance);
  const failures: string[] = [], review: string[] = [];
  checkInstance(rows![0]!.instance!,failures,review);
  expect(failures.join()).toContain('目标图');
  expect(failures.join()).toContain('框外');
  expect(review.join()).toContain('中断');
});

function local(code: string) {
  return execFileSync(tools.vision!.python, ['-I', '-c', `
import sys, numpy as np, cv2 as cv
sys.dont_write_bytecode=True
sys.path.insert(0,sys.argv[1])
${code}`,resolve(tools.repoRoot, 'packages/workbench/tools')], {encoding:'utf8'}).trim();
}

it.runIf(tools.vision)('reviews a texture stretched with a changing silhouette, preserving stationary and rigid edits', () => {
  const rows = JSON.parse(local(`
import json
from types import SimpleNamespace
from instance_check import inspect_track
from subject_masks import encode
cv.setNumThreads(1)
rng=np.random.default_rng(31)
target=cv.resize(rng.integers(30,255,(12,12,3),np.uint8),(96,96))
regions=SimpleNamespace(image=target,objects=[(2,.94,(0,0,96,96))],
    encode=lambda batch:np.array([[1.,0.] if f.mean()>60 else [0.,1.] for f in batch]))
def scene(mode):
    before,after,points=[],[],[]
    span={'from':0,'to':1.}
    for i in range(8):
        t=i/8
        w=48+i*6 if mode!='still' else 48
        h=48 if mode=='stretch' else w
        if mode=='outlier' and i==6: h=48
        if mode=='turn': w,h=(70 if i<4 else 76),72
        x=10 if mode=='still' else 10+2*i
        area=np.s_[24:24+h,x:x+w]
        frame=np.zeros((216,384,3),np.uint8)
        scope=np.zeros(frame.shape[:2],np.uint8)
        scope[area]=1
        if mode=='stretch': frame[area]=rng.integers(0,80,(h,w,3),np.uint8)
        if mode=='turn':
            frame[area]=rng.integers(0,16,(h,w,3),np.uint8)
            frame[area][:,:,int(i>=4)]+=110
            if i>=4: scope[24:48,x:x+w//2]=0
        before.append((t,frame.copy()))
        frame[area]=cv.resize(target,(w,h),interpolation=cv.INTER_AREA)
        frame[scope==0]=before[-1][1][scope==0]
        after.append((t,frame))
        points.append(dict(t=t,box=[x/384,24/216,w/384,h/216],others=[],mask=encode(scope)))
    return inspect_track(regions,dict(points=points,segmentation='sam2'),
        dict(reference=span,other=span,edit=dict(target='object')),before,after)
print(json.dumps([scene(mode) for mode in ['stretch','turn','still','rigid','outlier']]))
`));
  for (const [i,row] of rows.entries()) {
    expect(validInstance(row)).toBe(true);
    expect(row.identity.status).toBe('matched');
    const failures: string[] = [], review: string[] = [];
    checkInstance(row,failures,review);
    expect(failures).toEqual([]);
    if (i<2) expect(review.join()).toContain('拉伸');
    else expect(review).toEqual([]);
  }
  expect(validInstance({...rows[0],identity:{...rows[0].identity,stretched:1}})).toBe(false);
}, 20000);

it.runIf(tools.vision)('keeps deformation evidence seen only on the independent scene clock', () => {
  const row=JSON.parse(local(`
import json
from types import SimpleNamespace
from instance_check import inspect_track
from subject_masks import encode
from scene_context import measure_scene
rng=np.random.default_rng(31)
target=cv.resize(rng.integers(30,255,(12,12,3),np.uint8),(96,96))
regions=SimpleNamespace(image=target,objects=[(2,.94,(0,0,96,96))],
    encode=lambda batch:np.array([[1.,0.] if f.mean()>60 else [0.,1.] for f in batch]))
before,after,points=[],[],[]
span={'from':0,'to':4.}
window=dict(reference=span,other=span,edit=dict(target='object',protect=True))
for i in range(32):
    t=i/8
    w=96 if i in (8,9,15,16) else 60
    area=np.s_[48:108,96:96+w]
    frame=rng.integers(0,76,(216,384,3),np.uint8)
    mask=np.zeros(frame.shape[:2],np.uint8)
    mask[area]=1
    before.append((t,frame.copy()))
    frame[area]=cv.resize(target,(w,60),interpolation=cv.INTER_AREA)
    after.append((t,frame))
    points.append(dict(t=t,box=[96/384,48/216,w/384,60/216],others=[],mask=encode(mask)))
track=dict(points=points,segmentation='sam2',fps=8,label=2)
inst=inspect_track(regions,track,window,before,after)
assert inst['identity']['matched']==10 and not inst['identity'].get('stretched')
ids=[round(32*t) for t in (.08,.29,.5,.71,.92)]
times=[before[i][0] for i in ids]
features=np.tile([1.,0.],(len(times),1))
scene=measure_scene(regions,track,window,inst,[before[i][1] for i in ids],[after[i][1] for i in ids],
                    times,times,features,lambda x:features)
assert scene['expected']==1
print(json.dumps(inst))
`));
  expect(validInstance(row)).toBe(true);
  const review: string[]=[];
  checkInstance(row,[],review);
  expect(review.join()).toContain('拉伸');
  expect(validInstance({...row,sceneStretched:1})).toBe(false);
});

it.runIf(tools.vision)('recovers a distinctive track after a long loss in either direction without filling the gap', () => {
  expect(local(`
from track_edit import Detection
from subject_link import recover, reconnect
from track_edit import match
rng=np.random.default_rng(6)
frame=rng.integers(0,255,(96,96,3),np.uint8)
a,b,c=[Detection(frame,7,.9,(x,10,x+24,70)) for x in (1,32,66)]
def run(mode,reverse=False):
    history=[[a,b]]*4
    later={'brief':[[a],[a]],'tie':[[a,c]]*4,'rival':[[b]]*4}.get(mode,[[a]]*4)
    frames=history+[[]]*9+later
    chosen=[a]*4+[None]*(len(frames)-4)
    def encode(ds):
        return np.array([[1.,0.] if d is a else [.95,.31225] if d is b else [.99,.141] for d in ds])
    if reverse:
        frames.reverse()
        chosen.reverse()
    indices=recover(frames,{8} if mode=='cut' else set(),chosen,np.arange(len(frames))/8,encode)
    if reverse:chosen.reverse()
    assert not any(chosen[4:13])
    if mode=='ok':
        assert len(indices)==4 and chosen[13:]==[a]*4
    else:assert not indices and not any(chosen[13:])
for mode in ['ok','brief','tie','rival','cut']:
    for reverse in (True,False):run(mode,reverse)
def encode(ds):
    return np.array([[1.,0.] if d is a else [.95,.31225] for d in ds])
frames=[[a,b]]*3+[[a]]*3+[[]]*7+[[b]]*4
chosen=[a]*3+[None]*14
times=np.arange(len(frames))/8
assert reconnect(frames,{3},0,a,chosen,times,match,encode)=={3:1.}
assert not recover(frames,{3},chosen,times,encode)
assert not any(chosen[6:])
print('ok')
`)).toBe('ok');
});

it.runIf(tools.vision)('checks changed pixels against the target independently of a shared silhouette', () => {
  const results = JSON.parse(local(`
import json
from types import SimpleNamespace
from instance_check import inspect_track
from subject_masks import encode
rng=np.random.default_rng(4)
a=rng.integers(0,256,(48,48,3),np.uint8)
b=255-a
original=np.zeros((216,384,3),np.uint8)
scope=np.zeros((216,384),np.uint8)
scope[48:96,48:96]=1
points=[dict(box=[48/384,48/216,48/384,48/216],t=i/8,others=[],mask=encode(scope)) for i in range(6)]
def check(images):
    def frame(img):
        f=original.copy()
        f[48:96,48:96]=img
        return f
    span={'from':0,'to':.75}
    regions=SimpleNamespace(image=a,objects=[(2,.94,(0,0,48,48))],
        encode=lambda batch:np.array([[0.,1.] if not f.any() else [1.,0.] for f in batch]))
    return inspect_track(regions,dict(points=points,segmentation='sam2'),
        dict(reference=span,other=span,edit=dict(target='object')),
        [(p['t'],original) for p in points],[(p['t'],frame(img)) for p,img in zip(points,images)])
print(json.dumps([check([a]*6),check([b]*6),check([a]*3+[b]*3),check([np.full_like(a,128)]*6)]))
`));
  const [good,bad,mixed,flat] = results;
  expect(good.identity.status).toBe('matched');
  expect(bad.identity.status).toBe('mismatch');
  for (const row of results) {
    const failures: string[] = [], review: string[] = [];
    expect(validInstance(row)).toBe(true);
    checkInstance(row,failures,review);
    expect(!failures.length && !review.length).toBe(row===good);
    if (row===bad) expect(failures.join()).toContain('目标图');
  }
  for (const row of [mixed,flat]) expect(row.identity.status).toBe('uncertain');
  expect(validInstance({...good,identity:{...good.identity,matched:20}})).toBe(false);
  const review: string[] = [];
  checkInstance({...good,recovered:3},[],review);
  expect(review.join()).toContain('遮挡');
  checkInstance({...good,collateral:.3},review,[]);
  expect(review).toHaveLength(2);
});

it.runIf(tools.vision)('recognizes rotated target texture, but not the same textured background behind a wrong edit', () => {
  expect(local(`
from subject_identity import verify
rng=np.random.default_rng(32)
texture=cv.GaussianBlur(rng.integers(0,255,(144,144,3),np.uint8),(3,3),0)
for pt in rng.integers(16,128,(70,2)):
    cv.circle(texture,tuple(pt),4,(10,210,40),-1)
pose=cv.getRotationMatrix2D((72,72),27,.94)
out=cv.warpAffine(texture,pose,(144,144))
source=np.zeros_like(out)
mask=np.zeros((144,144),bool)
mask[20:124,20:124]=True
assert verify([(source,out,mask)]*4,texture)['status']=='matched'
damaged=out.copy()
damaged[mask]=255-out[mask]
assert verify([(source,damaged,mask)]*4,texture)['status']!='matched'
pattern=np.zeros((96,96,3),np.uint8)
pattern[:]=((np.indices((96,96))//6).sum(axis=0)[...,None]%2)*255
tiny=cv.resize(pattern,(24,24),interpolation=cv.INTER_AREA)
assert verify([(np.zeros_like(tiny),tiny,np.ones((24,24),bool))]*6,pattern)['status']=='uncertain'
pattern[:]=((np.indices((96,96))//2).sum(axis=0)[...,None]%2)*255
for size in [49,50]:
    small=cv.resize(pattern,(size,size),interpolation=cv.INTER_AREA)
    result=verify([(np.zeros_like(small),small,np.ones((size,size),bool))]*6,pattern)
    assert result['status']=='uncertain' and result['aliased']==6
print('ok')
`)).toBe('ok');
});
