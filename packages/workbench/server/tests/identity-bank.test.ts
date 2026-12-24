import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { detectTools } from '../config.ts';

const tools = detectTools(resolve(import.meta.dirname, '../../../..'));
const local = (code: string) => execFileSync(tools.vision!.python, ['-I','-c',`
import sys, numpy as np, cv2 as cv
sys.dont_write_bytecode=True
sys.path.insert(0,sys.argv[1])
from track_edit import Detection, match, protected
${code}
print('ok')
`,join(tools.repoRoot,'packages/workbench/tools')], {encoding:'utf8'}).trim();

it.runIf(tools.vision)('reuses corroborated source views across cuts without learning from relinked subjects', () => {
  expect(local(`
from subject_link import reconnect
def run(mode):
    image=np.full((96,192,3),100,np.uint8)
    vectors={}
    def view(angle,x=10):
        d=Detection(image,7,.9,(x,12,x+40,84))
        vectors[d]=[np.cos(angle),np.sin(angle)]
        return d
    seed=view(0.)
    first=[seed]+[view(.47) for i in range(5)]
    if mode=='single': first=[seed,view(.47)]+[view(0.) for i in range(4)]
    rows=[[d] for d in first]
    if mode=='rival': rows[4].append(view(.81,120))
    if mode=='contaminated': rows[3].append(view(.8,120))
    # Original seed and destination disagree. Two independent intermediate
    # views support the new perspective. A second cut cannot chain this win.
    rows+=[[]]*13+[[view(.81)] for i in range(4)]+[[view(1.28)] for i in range(4)]
    if mode=='tie':
        for row in rows[19:23]: row.append(view(.83,120))
    chosen=first+[None]*(len(rows)-len(first))
    links=reconnect(rows,{6,23},0,seed,chosen,np.arange(len(rows))/8,match,
                    lambda ds: np.array([vectors[d] for d in ds]))
    assert not any(chosen[6:19]) and not any(chosen[23:])
    if mode=='positive':
        assert set(links)=={6} and all(chosen[19:23])
    else: assert not links and not any(chosen[19:])
for mode in ('positive','rival','single','tie','contaminated'): run(mode)
`)).toBe('ok');
});

it.runIf(tools.vision)('verifies a visible fragment in a missed detection with both neighbours and fresh segmentation', () => {
  expect(local(`
from subject_gap import verify
from subject_masks import encode,decode,WIDTH,HEIGHT,region
rng=np.random.default_rng(123)
blank=np.zeros((HEIGHT,WIDTH,3),np.uint8)
here=blank.copy()
here[50:110,80:116]=rng.integers(0,256,(60,36,3),np.uint8)
box=[80/WIDTH,50/HEIGHT,36/WIDTH,60/HEIGHT]
mask=np.zeros((HEIGHT,WIDTH),np.uint8)
mask[region(box)]=1
p=dict(box=box,mask=encode(mask))
class Fresh:
    def measure(self,image,rect,others):
        target=mask.copy()
        if others: return target,[(0,target.copy(),True)]
        return target,[]
assert verify(here,[(here,p),(here,p)],[],7,Fresh(),protected)
assert not verify(here,[(here,p),(blank,p)],[],7,Fresh(),protected)
assert not verify(blank,[(here,p),(here,p)],[],7,Fresh(),protected)
rival=Detection(here,0,.9,(80,50,116,110))
assert not verify(here,[(here,p),(here,p)],[rival],7,Fresh(),protected)
target=Detection(here,7,.9,(80,50,116,110))
assert not verify(here,[(here,p),(here,p)],[target, target],7,Fresh(),protected)
`)).toBe('ok');
}, 30_000);

it.runIf(tools.vision)('requires both local crops to resolve the same detection and retains the competing mask', () => {
  expect(local(`
from subject_gap import zoom,confirm
from subject_masks import decode,WIDTH,HEIGHT,region
image=np.full((HEIGHT,WIDTH,3),120,np.uint8)
rect=(140,80,180,140)
a=Detection(image,7,.7,rect)
b=Detection(image,7,.8,(120,80,160,140))
class Fresh:
    def measure(self,image,box,others):
        assert box==a.box and others==[b.box]
        m=np.zeros((HEIGHT,WIDTH),np.uint8)
        m[region(a.box)]=1
        rival=np.zeros_like(m)
        rival[region(b.box)]=1
        return m,[(0,rival,True)]
def run(mode):
    def detect(crop):
        h,w=crop.shape[:2]
        target=[(7,.84,(w//2-20,h//2-30,w//2+20,h//2+30))]
        if h!=w: raise AssertionError()
        if h>120 and mode=='once': return []
        if h>120 and mode=='tie': return target*2
        return target
    rows=[a,a] if mode=='alias' else [a,b]
    return zoom(image,rows,a,a,Fresh(),protected,detect,.5)
ok=run('same')
assert ok['recovered'] and ok['box']==a.box
assert decode(ok['protected'])[100,150] and not decode(ok['mask'])[100,150]
assert decode(ok['mask'])[100,170]
for mode in ('once','tie','alias'): assert not run(mode)
# Missing runs, cuts and failed segmentation cannot trigger another search.
for reason in ('cut','right','lost','segmentation','recovered'):
    points=[dict(box=a.box,t=0),dict(box=None,t=.125),dict(box=a.box,t=.25)]
    if reason in ('cut','right'): points[1 if reason=='cut' else 2]['cut']=True
    if reason=='lost': points[0]['box']=None
    chosen=[a,a if reason=='segmentation' else None,a]
    confirm(None,points,[0,1,2],[],chosen,{0} if reason=='recovered' else set(),Fresh(),protected)
    assert points[1]['box'] is None
`)).toBe('ok');
});

it.runIf(tools.vision)('never propagates a visually rejected rival through motion matching or long recovery', () => {
  expect(local(`
from subject_link import reconnect, recover
image=np.full((96,192,3),100,np.uint8)
for reverse in (False,True):
    for gap in (1,13):
        vectors={}
        def view(angle,x=10):
            d=Detection(image,7,.9,(x,12,x+40,84))
            vectors[d]=[np.cos(angle),np.sin(angle)]
            return d
        seed=[[view(0),view(1,120)] for _ in range(4)]
        rivals=[[view(1)] for _ in range(gap)]
        targets=[[view(0)] for _ in range(4)]
        rows=seed+(targets+rivals if reverse else rivals+targets)
        chosen=[r[0] for r in seed]+[None]*(gap+4)
        times=np.arange(len(rows))/8
        encode=lambda ds: np.array([vectors[d] for d in ds])
        assert reconnect(rows,{4},0,chosen[0],chosen,times,match,encode)=={4:1.}
        recover(rows,{4},chosen,times,encode)
        for row,d in zip(rows[4:],chosen[4:]):
            assert (d is row[0]) if row in targets else (d is None)
`)).toBe('ok');
});

it.runIf(tools.vision)('reserves complete probes for late shots and accommodates repeated seed bystanders', () => {
  expect(local(`
from subject_link import reconnect
image=np.full((96,192,3),100,np.uint8)
for n in (4,64,65):
    def view(x): return Detection(image,7,.9,(x,12,x+40,84))
    seed=[[view(10),view(74),view(130)] for _ in range(n)]
    crowd=[[view(74),view(115),view(145)] for _ in range(88 if n==4 else 0)]
    targets=[[view(10)] for _ in range(4)]
    rows=seed+crowd+targets
    chosen=[r[0] for r in seed]+[None]*(len(crowd)+4)
    def encode(ds):
        assert len(ds)<=409
        return np.array([[1.,0.] if d.box[0]<.1 else [0.,1.] for d in ds])
    cut=n+len(crowd)
    links=reconnect(rows,{n,cut},0,chosen[0],chosen,np.arange(len(rows))/8,match,encode)
    assert links=={cut:1.}, (n,links)
    assert not any(chosen[n:cut]) and chosen[cut:]==[r[0] for r in targets]
    if n==65:
        # Both budgets compete on a sub-15-second clip.
        rows=seed+[[view(x) for x in range(74,140,10)] for _ in range(42)]+targets
        chosen=[r[0] for r in seed]+[None]*46
        assert reconnect(rows,{65,107},0,chosen[0],chosen,np.arange(len(rows))/8,match,encode)=={107:1.}
# Empty lead-ins cannot waste a shot's reservation or splice disconnected probes.
image=np.full((96,384,3),100,np.uint8)
seed=[[view(10)] for _ in range(4)]
crowd=[[view(x) for x in range(50,331,40)] for _ in range(32)]
for lead in (31,32):
    for first in (False,True):
        for broken in (False,True):
            target=[[view(10)] for _ in range(4)]
            if broken: target[2]=[]
            delayed=[[] for _ in range(lead)]+target
            a,b=(delayed,crowd) if first else (crowd,delayed)
            rows=seed+a+b
            chosen=[r[0] for r in seed]+[None]*(len(a)+len(b))
            cut=4+len(a)
            start=4 if first else cut
            links=reconnect(rows,{4,cut},0,chosen[0],chosen,np.arange(len(rows))/8,match,encode)
            assert links==({} if broken else {start:1.}), (lead,first,broken,links)
            assert not any(chosen[start:start+lead])
            if not broken: assert chosen[start+lead:start+lead+3]==[r[0] for r in target[:3]]
`)).toBe('ok');
});

it.runIf(tools.vision)('requires a unique three-view margin and the inverse motion match before extending a near tie', () => {
  expect(local(`
from subject_link import reconnect
image=np.full((96,192,3),100,np.uint8)
for mode in ('ok','reverse','rival','gap','margin','tie'):
    vectors={}
    def view(angle,x=10,w=40):
        d=Detection(image,7,.9,(x,12,x+w,84))
        vectors[d]=[np.cos(angle),np.sin(angle)]
        return d
    seed=[[view(0),view(.90,120)] for _ in range(4)]
    run=[[view(angle)] for angle in [.24]*3+[.36]*3]
    d=view(.55,51,28) if mode=='reverse' else view({'rival':.62,'margin':.57}.get(mode,.55))
    if mode=='reverse':
        # Directional scale change makes the reverse displacement implausible.
        prev=run[-1][0]
        assert match(prev,prev,[prev],[d],np.zeros(2),.125,False) is d
        assert match(d,d,[d],[prev],np.zeros(2),.125,False) is None
    rows=seed+run+([[]] if mode=='gap' else [])+[[d,view(.55,120)] if mode=='tie' else [d]]
    chosen=[r[0] for r in seed]+[None]*(len(rows)-4)
    assert reconnect(rows,{4},0,chosen[0],chosen,np.arange(len(rows))/8,match,
                     lambda ds: np.array([vectors[v] for v in ds]))
    assert all(chosen[4:10])
    assert chosen[-1] is (d if mode=='ok' else None), mode
`)).toBe('ok');
});
