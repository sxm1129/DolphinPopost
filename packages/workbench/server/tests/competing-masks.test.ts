import {execFileSync} from 'node:child_process';
import {join,resolve} from 'node:path';
import {it} from 'vitest';
import {detectTools} from '../config.ts';

const tools = detectTools(resolve(import.meta.dirname,'../../../..'));
const vision = it.runIf(!!tools.vision);
function run(script:string) {
  execFileSync(tools.vision!.python,['-I','-c',`
import numpy as np, sys, cv2 as cv
sys.dont_write_bytecode=True
sys.path.insert(0,sys.argv[1])
from subject_masks import *
cv.setNumThreads(1)
${script}
`,join(tools.repoRoot,'packages/workbench/tools')]);
}

vision('does not restore a rejected identity from a matching logo inside a different silhouette',()=>{
  run(`
from track_edit import Detection, protected
from subject_gap import verify
mask=np.zeros((HEIGHT,WIDTH),np.uint8)
mask[50:110,80:116]=1
ref=np.zeros((HEIGHT,WIDTH,3),np.uint8)
ref[mask!=0]=[220,20,10]
ref[69:85,88:106]=np.random.default_rng(123).integers(0,256,(16,18,3),np.uint8)
other=ref.copy()
other[mask!=0]=[10,20,220]
other[69:85,88:106]=ref[69:85,88:106]
def detection(frame):
    return Detection(frame,0,.9,(80,50,116,110))
side=detection(ref)
p=dict(box=side.box,mask=encode(mask))
class Fresh:
    def measure(self,image,rect,others):
        return mask.copy(),[]
assert detection(other).difference(side)>35
assert not verify(other,[(ref,p),(ref,p)],[detection(other)],0,Fresh(),protected,(side,side))
assert verify(ref,[(ref,p),(ref,p)],[detection(ref)],0,Fresh(),protected,(side,side))
solid=np.random.default_rng(7).integers(0,255,ref.shape,np.uint8)
solid[mask!=0]=120
impostor=solid.copy()
impostor[57:103,87:109]=[0,0,230]
assert not verify(impostor,[(solid,p),(solid,p)],[],0,Fresh(),protected)
`);
});

vision('decides only contested support with two independent mask prompts and preserves ambiguous neighbours',()=>{
  run(`
frame=np.zeros((HEIGHT,WIDTH),np.uint8)
a,b=frame.copy(),frame.copy()
a[20:160,100:210]=1
b[100:190,140:240]=1
box=[[0,0,1,1]]*2
scores=np.float32([a,b])*6-2
scores[1,100:130,140:240]=.5
# Only the upper half of the intersection is strongly attributable to a.
def second(i,points):
    assert i==1
    assert points[0][0] < 210 and points[1][1] > 100
    return scores[0],np.where((np.indices(frame.shape)[0]<130)&(a!=0),-3.,scores[1])
m,n=compete(scores,box,second)
assert m[110,150] and not n[110,150] and n[150,150] and n[180,150]
assert not m[180,150]
# A second positive or a weak difference keeps all protected pixels.
m,n=compete(scores,box,lambda i,p:(scores[0],scores[1]))
assert (n==b).all()
# No disjoint interior for the other prompt, do not strip off a nested bystander.
scores[1]=np.where(a&b,2.,-2.)
m,n=compete(scores,box,lambda *args:sys.exit(1))
assert (n==(a&b)).all()
`);
});

vision('moves the protection plane with its own background instead of freezing both sampled silhouettes',()=>{
  run(`
from subject_time import Observation, Layer
from adaptive_guard import source_layers
rng=np.random.default_rng(10)
gray=rng.integers(0,255,(HEIGHT,WIDTH),np.uint8)
actor=np.zeros_like(gray)
actor[50:160,100:220]=1
fence=np.zeros_like(gray)
fence[:,130:146]=1
actor[fence!=0]=0
def obs(d):
    return Observation(np.roll(gray,d,axis=1),np.roll(actor,d,axis=1),
            [Layer(0,np.roll(fence,d,axis=1),0,1.,True,True)])
flow=cv.DISOpticalFlow_create(cv.DISOPTICAL_FLOW_PRESET_MEDIUM)
original=(obs(-5).target & obs(5).target)!=0
mask,veto=source_layers(gray,obs(-5),obs(5),flow,original)
assert mask[100,128] and not veto[100,128]
assert mask[100,148] and not veto[100,148]
assert veto[100,136] and not mask[100,136]
# A stationary protected surface must not be swept away by motion elsewhere.
mask,veto=source_layers(gray,obs(0),obs(0),flow,actor!=0)
assert not mask[:,130:146].any() and veto[100,136]
# A newly revealed region with no correspondences never authorizes an edit.
mask,veto=source_layers(gray*0,obs(-5),obs(5),flow,original)
assert not mask[100,128] and not mask[100,148]
`);
});

vision('aligns a return to textured contact surfaces without adopting a distant background or accepting a flat match',()=>{
  run(`
from subject_motion import contact
rng=np.random.default_rng(10)
ref=rng.integers(0,255,(HEIGHT,WIDTH,3),np.uint8)
src=np.zeros((HEIGHT,WIDTH),bool)
src[75:140,105:200]=True
veto=np.zeros_like(src)
veto[140:180,85:210]=True
veto[:,285:]=True
other=ref.copy()
other[src]=130
other[:,:250]=np.roll(other[:,:250],(-6,13),axis=(0,1))
delta=contact(ref,other,src,veto)
assert tuple(delta)==(-13,6),delta
assert contact(ref,other,src,src) is None
assert contact(ref,other*0,src,veto) is None
# A separately moving neighbour cannot move a correctly registered subject.
floating=veto.copy()
floating[:155]=False
unrelated=ref.copy()
unrelated[floating]=np.roll(ref,12,axis=1)[floating]
assert contact(ref,unrelated,src,floating) is None
# A repeated pattern has no unique registration.
repeat=np.tile(ref[:,:4],(1,96,1))
assert contact(repeat,repeat,src,veto) is None
`);
});

vision('reprojects a fully blocked interpolation only inside a verified same-shot pair',()=>{
  run(`
import io, tempfile, json
from pathlib import Path
from adaptive_guard import run
from contextlib import redirect_stdout
frame=np.random.default_rng(7).integers(0,255,(HEIGHT,WIDTH,3),np.uint8)
def actor(x):
    plane=np.zeros((HEIGHT,WIDTH),np.uint8)
    plane[50:160,x:x+16]=1
    return plane
def point(x,t):
    return dict(box=[x/WIDTH,50/HEIGHT,16/WIDTH,110/HEIGHT],others=[],t=t,
                mask=encode(actor(x)),protected=encode(actor(x+16)))
class Model:
    kind='sam2'
    def measure(self,frame,box,others):
        return actor(round(box[0]*WIDTH)),[]
with tempfile.TemporaryDirectory() as tmp:
    root=Path(tmp)
    v=cv.VideoWriter(str(root/'pair.mkv'),cv.VideoWriter_fourcc(*'FFV1'),16,(2*WIDTH,HEIGHT))
    assert v.isOpened()
    for step in range(3):
        v.write(np.tile(np.roll(frame,step*16,axis=1),(1,2,1)))
    v.release()
    (np.stack([actor(144),actor(0)*0,actor(176)])*255).tofile(root/'source.gray')
    sys.argv.append(tmp)
    sys.argv[1]=tmp
    for cut in (False,True):
        points=[point(144,0),dict(point(176,.125),cut=cut)]
        sys.stdin=io.StringIO(json.dumps(dict(frames=3,fps=16,track=dict(label=2,segmentation='sam2',points=points))))
        pos=iter([144,176])
        def detector(image):
            x=next(pos)
            return [(2,.96,(x,50,x+16,160))]
        with redirect_stdout(io.StringIO()):
            run(detector,Model())
        middle=np.fromfile(root/'blend.gray',np.uint8).reshape(-1,HEIGHT,WIDTH)[1]
        assert not middle[:,176:192].any()
        assert (not middle.any()) if cut else middle[60:150,162:174].mean()>200
        (root/'blend.gray').unlink()
        (root/'repair.bgra').unlink()
`);
},30_000);
