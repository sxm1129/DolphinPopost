import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { detectTools } from '../config.ts';

const tools = detectTools(resolve(import.meta.dirname, '../../../..'));
it.runIf(tools.vision)('restores only a corroborated fringe from independent, visible frames in the same shot', () => {
  const result = execFileSync(tools.vision!.python, ['-I','-c',`
import sys, numpy as np
sys.dont_write_bytecode = True
sys.path.insert(0,sys.argv[1])
from portrait_backdrop import PortraitBackdrop
from adaptive_guard import protection
from subject_plate import Plate
from subject_masks import encode, WIDTH, HEIGHT
def composite(flip=False, loss=None, fps=25):
    h,w=HEIGHT,WIDTH
    def mirror(x):return x[:,::-1].copy() if flip else x.copy()
    def box(x,y,r,b):return [(w-r if flip else x)/w,y/h,(r-x)/w,(b-y)/h]
    source=np.zeros((h,w),bool)
    source[30:110,54:114]=True
    target=source.copy()
    target[:,100:]=False
    neighbour=np.zeros_like(source)
    neighbour[33:85,114:147]=True
    neighbour[70:85,131:147]=False
    ref=np.full((h,w,3),92,np.uint8)
    edit=ref.copy()
    ref[source]=35
    edit[target]=60
    ref[39:55,114:116]=218
    blocked=np.zeros_like(source)
    if loss in ('notch','shared'):
        neighbour[44,115]=False
        blocked[44,115]=True
        if loss=='shared': edit[44,115]=ref[44,115]
    if loss in ('tip','isolated'):
        ref[44,118]=112
        if loss=='isolated': ref[39:55,114:116]=92
    if loss=='dim':
        ref[48:56,114:116]=99
        ref[42:47,117:119]=96
    ref[38:60,125:127]=212
    moving=np.zeros_like(source)
    moving[51:57,114:117]=True
    if loss=='texture': edit[39:55,114:116]=215
    if loss=='crossing': ref[32:66,114:142]=188
    if loss=='neighbour':
        # A real foreground detail immediately adjacent to the hair.
        ref[39:55,116]=edit[39:55,116]=184
    pts,plates,heads={},{},{}
    times=(0,4,8,12,16,20) if loss=='exposure' else (0,4,8,12,16)
    if loss in ('late','late-cut','late-unstable'): times=(0,4,8,52,58,64)
    if loss=='late-conflict': times=(0,4,8,12,16,52,58,64)
    if loss=='late-glint': times=(0,4,8,12,52,58,64)
    if loss in ('gap','gap-hidden','gap-cut','gap-alone'): times=(0,4,8,9,12,16)
    for i in times:
        x=114 if i==8 else (121 if i<8 and loss!='owner' else 102)
        body=source.copy()
        body[30:110,54:]=False
        body[30:110,54:x]=True
        image=ref.copy() if i==8 else np.full_like(edit,96 if i==12 else 98)
        if loss=='exposure' and i>8: image[44,114]=120
        if loss=='disagree' and i==16:image[:]=168
        if loss=='pan': image[:]=72 if i==12 else 112
        if loss=='late-unstable' and i==58: image[:]=124
        if loss=='late-conflict' and i in (12,16): image[:]=168
        if loss=='late-glint' and i==12: image[44,115]=168
        if loss and loss.startswith('gap') and i==12:
            image[44,115]=174
            if loss=='gap-alone': image[:]=174
        if (loss=='cut' and i>=16) or (loss=='late-cut' and i>=64): scene=1
        else: scene=0
        if loss=='gap-cut' and i==9: scene=1
        others=[box(113,32,148,90)] if i==8 or (loss=='covered' and i==12) else []
        if loss=='gap-hidden' and i==9: others=[box(113,32,148,90)]
        pts[i]=dict(mask=encode(mirror(body)),others=others,box=box(45,28,132,140))
        if i==8 and loss!='unresolved':pts[i]['protected']=encode(mirror(neighbour))
        if i==8 and loss=='overlap':
            # A second, unresolved detection overlaps a measured silhouette.
            pts[i]['others'].append(box(114,38,117,57))
        if i==8 and loss=='disjoint':
            pts[i]['box']=box(45,28,x,140)
            pts[i]['others'].append(box(115,28,119,57))
        plates[i]=Plate(scene,mirror(image),mirror(body))
        heads[i]=np.array([w-84 if flip else 84,30,60])
    guard=PortraitBackdrop(plates,pts,heads,fps,1)
    patch=np.zeros((h,w,4),np.uint8)
    if loss=='plateau':
        blocked[42:47,111]=True
        patch[42:47,111]=[120,120,120,235]
        patch=mirror(patch)
    pair=np.hstack([mirror(ref),mirror(edit)])
    guard.recover(8,8,8,pair,mirror(edit),mirror(source),mirror(target),protection(pts[8]),
                  mirror(blocked),mirror(moving),heads[8],mirror(source.astype(np.uint8)*255),patch)
    return mirror(patch)
for flip in (False, True):
    p=composite(flip)
    assert (p[41:48,114:116,3]==255).all()
    assert np.all((p[41:48,114:116,:3]>=96)&(p[41:48,114:116,:3]<=98))
    assert not p[51:57,114:117,3].any() and not p[:,125:,3].any()
    assert not composite(flip,'neighbour')[:,116,3].any()
    assert composite(flip,'exposure')[44,114,3]==255
    assert composite(flip,'dim')[44,117,3]<128
    assert not composite(flip,'disjoint')[28:57,115:119,3].any()
    assert composite(flip,'notch')[44,115,3]==255
    assert not composite(flip,'shared')[44,115,3]
    assert composite(flip,'tip')[44,118,3]==255
    assert not composite(flip,'isolated')[44,118,3]
    assert composite(flip,'late')[44,115,3]==255
    assert not composite(flip,'late-cut')[:,:,3].any()
    assert not composite(flip,'late-unstable')[:,:,3].any()
    assert not composite(flip,'late-conflict')[:,:,3].any(), 'old donors overwrite a protected edge after a lighting change'
    assert composite(flip,'late-glint')[44,115,3]==255, 'one glint should not defeat a stable cluster'
    assert composite(flip,'gap')[44,115,3]==255, 'a hole between independently confirmed strands'
    for loss in ('gap-hidden','gap-cut','gap-alone'):
        assert not composite(flip,loss)[44,115,3], loss
    filled=composite(flip,'plateau')[44,111]
    assert 96<=filled[1]<=98 and filled[3]==235
    for reason in ('cut','covered','disagree','owner','texture','unresolved','pan','crossing','overlap'):
        assert not composite(flip, reason)[:,:,3].any(), reason
    assert not composite(flip,fps=2)[:,:,3].any()
print('ok')
`,join(tools.repoRoot,'packages/workbench/tools')],{encoding:'utf8'});
  expect(result.trim()).toBe('ok');
});
it.runIf(tools.vision)('preserves smooth exposure ramps and blends donor steps inside a repair', () => {
  execFileSync(tools.vision!.python, ['-I','-c',`
import sys, numpy as np
sys.dont_write_bytecode = True
sys.path.insert(0,sys.argv[1])
from portrait_detail import finish_rim
for transpose in (False,True):
    y,x=np.indices((54,54))
    if transpose:x,y=y,x
    source=(x>=18)&(x<29)&(y>=17)&(y<=31)
    target=source&(x<21)
    mask=target.astype(np.uint8)*255
    veto=(x>=30)
    blocked=source&~target
    edit=np.repeat((110+x)[:,:,None],3,axis=2).astype(np.uint8)
    ref=edit.copy()
    ref[source]=40
    ref[y<17,0]+=14
    edit[(y==16)&(x==26),2]+=36
    patch=np.zeros((*x.shape,4),np.uint8)
    patch[blocked,:3]=edit[blocked]
    patch[blocked & (y>=22) & (y<=24),:3]+=14
    patch[blocked,3]=255
    finish_rim(ref,edit,mask,patch,source,target,blocked,veto)
    assert not patch[y<17,3].any(), 'flat illumination step treated as a strand'
    line=patch[:,:,1].T if transpose else patch[:,:,1]
    assert abs(int(line[23,25])-135)<7, 'flat donor plateau'
    assert np.abs(np.diff(line[19:28,25].astype(int))).max()<5
    assert not patch[veto,3].any() and (patch[blocked,3]==255).all()
    # A steep, smooth exposure change crosses the boundary of the repair.
    # Its first row must not collapse into a flat band after blending.
    gradient=np.clip(168-19*(y-17),82,168).astype(np.uint8)
    ramp=np.repeat(gradient[:,:,None],3,axis=2)
    patch[:]=0
    patch[blocked,:3]=ramp[blocked]
    patch[blocked,3]=255
    finish_rim(ramp,ramp,mask,patch,source,target,blocked,veto)
    assert np.abs(patch[blocked,1].astype(int)-gradient[blocked]).max()<=3, 'repair flattens a smooth ramp'
`,join(tools.repoRoot,'packages/workbench/tools')]);
});

it.runIf(tools.vision)('heals a broken old hairline without copying an exclusion or revealing a blocked hand', () => {
  const result = execFileSync(tools.vision!.python, ['-I','-c',`
import sys, numpy as np, cv2 as cv
sys.dont_write_bytecode = True
sys.path.insert(0,sys.argv[1])
from portrait_detail import finish_rim, detail_alpha
for h,w in [(60,100),(100,60)]:
    source=np.zeros((h,w),bool)
    source[10:40,14:34]=True
    target=source.copy()
    target[:,29:]=False
    blocked=np.zeros_like(source)
    blocked[:,29:]=True
    veto=np.zeros_like(source)
    veto[26:30,28:40]=True
    a=np.full((h,w,3),120,np.uint8)
    b=a.copy()
    a[source]=25
    a[21:23,34]=230
    b[target]=50
    b[12:16,32:36]=245
    m=(target & ~veto).astype(np.uint8)*255
    patch=np.zeros((h,w,4),np.uint8)
    patch[15:25,29:33,:3]=120
    patch[15:25,29:33,3]=255
    assert finish_rim(a,b,m,patch,source,target,blocked,veto)>0
    assert patch[22,34,3]==255 and np.all(patch[22,34,:3]==120)
    assert not patch[veto,3].any() and not patch[12,34,3]
    # Scaling straight-alpha BGRA against transparent black otherwise creates a dark seam.
    up=cv.resize(patch,None,fx=3,fy=3,interpolation=cv.INTER_LINEAR)
    edge=(up[:,:,3]>0)&(up[:,:,3]<255)
    assert np.min(up[edge,:3])>20
    fine=detail_alpha(m,b,blocked|veto)
    assert fine.shape==(2*h,2*w) and fine.dtype==np.uint8
    assert not fine.reshape(h,2,w,2).transpose(0,2,1,3)[blocked|veto].any()
    assert fine[42,42]==255 and np.any((fine>0)&(fine<255))
    assert not detail_alpha(np.zeros_like(m),b,blocked).any()
    patch.fill(0)
    assert not finish_rim(a,b,m,patch,source,target,blocked,veto) and not patch.any()
print('ok')
`,join(tools.repoRoot,'packages/workbench/tools')],{encoding:'utf8'});
  expect(result.trim()).toBe('ok');
});
