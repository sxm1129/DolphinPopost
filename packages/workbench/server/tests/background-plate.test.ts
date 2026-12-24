import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { it } from 'vitest';
import { detectTools } from '../config.ts';

const tools=detectTools(resolve(import.meta.dirname,'../../../..'));
function check(body:string) {
  execFileSync(tools.vision!.python,['-I','-c',`
import sys,numpy as np,cv2 as cv
sys.dont_write_bytecode=True
sys.path.insert(0,sys.argv[1])
from adaptive_guard import compose
from subject_plate import Plate, neighbours, recover
cv.setNumThreads(1)
rng=np.random.default_rng(108)
def texture():
    a=rng.integers(0,255,(216,384,3),dtype=np.uint8)
    return cv.GaussianBlur(a,(3,3),.68)
back=texture()
src=np.zeros((216,384),bool)
src[70:155,144:220]=True
ref=back.copy()
ref[src]=25
blank=np.zeros_like(src)
def view(shift=0,mask=blank,frame=back,scene=1):
    image=np.roll(frame,shift,axis=1)
    return Plate(scene,image,np.roll(mask,shift,axis=1))
${body}
`,resolve(tools.repoRoot,'packages/workbench/tools')]);
}

it.runIf(tools.vision)('restores texture revealed after a fast pan without copying the departing silhouette or a protected neighbour',()=>{
  check(`
donors=[view(-72),view(76),view(104),view(30,frame=texture())]
edit=np.full_like(back,240)
new=np.zeros_like(src)
new[90:145,200:230]=True
keep=blank.copy()
keep[72:103,170:182]=True
alpha,patch,*_=compose(ref,edit,src&~keep,new,blank,keep,donors)
roi=(src&~keep&~new)
assert patch[:,:,3][roi].all() and not alpha[roi].any()
assert not patch[keep,3].any() and not alpha[keep].any()
assert cv.absdiff(back,patch[:,:,:3])[roi].mean()<4
assert patch[:,:,:3][roi].std() > .90*back[roi].std()
assert alpha[118,222] and not patch[118,222,3]
`);
});

it.runIf(tools.vision)('prioritizes exposed source texture over a flat but plausible edited background',()=>{
  check(`
edit=np.full_like(back,127)
new=blank.copy()
new[70:155,182:254]=True
donors=[]
for dx in (23,26):
    occlusion=np.roll(src,dx,axis=1)
    frame=back.copy()
    frame[occlusion]=25
    donors.append(Plate(1,frame,occlusion))
_,patch,*_=compose(ref,edit,src,new,blank,blank,donors)
rim=np.s_[80:140,147:156]
assert cv.absdiff(back[rim],patch[rim][:,:,:3]).mean()<4
assert patch[rim][:,:,:3].std()>.9*back[rim].std()
`);
});

it.runIf(tools.vision)('excludes the whole donor detection when two masks omit the same limb',()=>{
  check(`
from adaptive_guard import source_plate
from subject_masks import encode
body=src.copy()
body[:,:165]=False
frame=back.copy()
frame[body]=25
frame[99:122,147:166]=25
point=dict(box=[147/384,70/216,73/384,85/216],others=[],mask=encode(body.astype(np.uint8)))
donors=[source_plate(1,frame,point) for _ in range(2)]
edit=np.full_like(back,240)
new=blank.copy()
new[70:155,182:254]=True
_,patch,*_=compose(ref,edit,src,new,blank,blank,donors)
assert patch[110,154,3] and patch[105:116,149:160,:3].mean()>70
`);
});

it.runIf(tools.vision)('requires two independent unoccluded views, rejects conflicts and never pools across a tracking gap',()=>{
  check(`
wrong=back.copy()
wrong[src]=255-back[src]
a=view(-20)
b=view(26,frame=wrong)
veto=view(0,src)
for donors in ([a,veto],[a,view(35,frame=texture())],[veto,view(16,src)]):
    _,known=recover(ref,src,blank,donors)
    assert not known[src].any()
_,known=recover(ref,src,blank,[a,b])
assert known[src].mean()<.01
# Two contradictory groups must not choose whichever was iterated last.
_,known=recover(ref,src,blank,[a,b,view(-32),view(42,frame=wrong)])
assert known[src].mean()<.01
bank={0:view(scene=0),3:a,6:veto,9:b,12:view(12),15:view(15),18:view(scene=2),21:view(scene=2)}
eligible=neighbours(bank,6,6,24)
assert all(p.scene==1 and p is not veto for p in eligible)
assert any(p is bank[15] for p in eligible)
`);
});

it.runIf(tools.vision)('corrects a local exposure step without washing out recovered texture or sampling a protected edge',()=>{
  check(`
from subject_plate import blend_rim
known=cv.dilate(src.astype(np.uint8),np.ones((5,5),np.uint8))!=0
plate=cv.subtract(back,(20,20,20,0))
keep=blank.copy()
keep[68:76,140:230]=True
noisy=ref.copy()
noisy[keep]=255
fixed=blend_rim(noisy,plate,src,keep,known)
assert np.array_equal(fixed,blend_rim(ref,plate,src,keep,known))
assert np.array_equal(fixed[100:120,170:195],plate[100:120,170:195])
rim=np.s_[90:140,144:146]
assert cv.absdiff(fixed[rim],back[rim]).mean()<9
assert fixed[rim].std()>.95*back[rim].std()
`);
});
