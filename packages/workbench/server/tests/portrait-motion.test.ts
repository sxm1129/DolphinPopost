import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { detectTools } from '../config.ts';

const tools = detectTools(resolve(import.meta.dirname, '../../../..'));

it.runIf(tools.vision)('keeps fast foreground in front of the portrait, releases it and ignores camera motion', () => {
  const result = execFileSync(tools.vision!.python, ['-I', '-c', `
import sys, numpy as np, cv2 as cv
sys.dont_write_bytecode = True
sys.path.insert(0,sys.argv[1])
from portrait_motion import PortraitMotion, retain_foreground
from portrait_matte import matte
cv.setNumThreads(1)
rng = np.random.default_rng(7)
head = np.zeros((216,384),bool)
head[32:113,110:174] = True
tex = rng.integers(0,48,(216,384,1),dtype=np.uint8)
base = np.full((216,384,3),36,np.uint8)+tex
base[head] += 70
hand = rng.integers(155,238,(90,22,3),dtype=np.uint8)
view = np.array([142.,32.,64.])
for flip, dim in [(False, 0), (True, 0), (False, 30), (True, 30)]:
    pm = PortraitMotion()
    hits = []
    for y in [147,137,127,117,107,97,87,77,67,57]:
        a = base.copy()
        fore = np.zeros_like(head)
        fore[y:y+90,129:151] = True
        a[y:y+90,129:151] = hand[:216-y]
        b = a.copy()
        b[head & ~fore] += 41
        b[fore] -= dim
        v = view.copy()
        if flip:
            a,b,fore,h = [np.flip(m,0).copy() for m in (a,b,fore,head)]
            v[1] = 103
        else:
            h = head
        visible = h | fore
        guard = pm.protect(a,b,visible,visible,np.zeros_like(h),v,1,25)
        alpha = matte(visible,visible,np.zeros_like(h),v,1)
        retain_foreground(alpha,guard)
        if y <= 87:
            assert np.mean(alpha[h & fore]) < 115
            assert ((alpha > 0) & (alpha < 255) & h & fore).any()
        alpha = matte(visible,visible,guard,v,1)
        if y<=87:
            hits.append(np.mean(alpha[h & fore]==0))
            assert np.mean(alpha[h & ~fore]>128) > .62
    assert min(hits) > .50, hits
    assert max(hits)>.6 and sum(x>.3 for x in hits)>=2, hits
    # Once the object exits, the prior mask must not stick to the face.
    revealed = np.flip(base,0).copy() if flip else base
    replacement = revealed.copy()
    replacement[h] += 41
    for _ in range(3):
        released = pm.protect(revealed,replacement,h,h,np.zeros_like(h),v,1,25)
        assert not released[h].any()
    pm.reset()
    assert not pm.protect(a,b,visible,visible,np.zeros_like(h),v,1,25).any()
    for _ in range(4):
        assert not pm.protect(a,b,visible,visible,np.zeros_like(h),v,1,25).any()
pm.reset()
for i in range(0,72,8):
    frame=np.roll(base,i,axis=1)
    h=np.roll(head,i,axis=1)
    assert not pm.protect(frame,frame,h,h,np.zeros_like(h),view+[i,0,0],1,25).any()
print("ok")
`, join(tools.repoRoot, 'packages/workbench/tools')], { encoding: 'utf8' });
  expect(result.trim()).toBe('ok');
});

it.runIf(tools.vision)('cleans isolated fine fringe against a verified backdrop while preserving vetoes and unrelated detail', () => {
  const output = execFileSync(tools.vision!.python, ['-I','-c',`
import sys, numpy as np
sys.dont_write_bytecode = True
sys.path.insert(0,sys.argv[1])
from portrait_detail import finish_rim, refine_strands
from portrait_matte import clean_rim, matte
for flip in [False,True]:
    source=np.zeros((112,168),bool)
    source[18:99,42:100]=True
    target=source.copy()
    target[:,86:]=False
    ref=np.full((*source.shape,3),92,np.uint8)
    ref[source]=31
    ref[34,99:105]=224
    ref[33,140:145]=226
    edited=np.full_like(ref,92)
    edited[target]=60
    veto=np.zeros_like(source)
    veto[34,105]=True
    blocked=np.zeros_like(source)
    blocked[31:39,97:111]=True
    if flip:
        ref,edited,source,target,blocked,veto=[a[:,::-1].copy() for a in (ref,edited,source,target,blocked,veto)]
    alpha=matte(source,target,blocked|veto,[97 if flip else 71,18,58],1)
    patch=np.zeros((*source.shape,4),np.uint8)
    clean_rim(ref,edited,alpha,patch,source,target,blocked,veto)
    assert refine_strands(ref,edited,alpha,patch,source,target,veto,[97 if flip else 71,18,58],1)>0
    finish_rim(ref,edited,alpha,patch,source,target,blocked,veto)
    assert not patch[veto,3].any() and not alpha[veto|blocked].any()
    if flip: patch=patch[:,::-1]
    assert np.all(patch[34,99:105,3]>220), patch[34,99:105,3]
    assert np.max(np.abs(patch[34,99:105,:3].astype(float)-92)) < 3
    assert not patch[33,140:145,3].any()
print('ok')
`,join(tools.repoRoot,'packages/workbench/tools')], { encoding:'utf8' });
  expect(output.trim()).toBe('ok');
});

it.runIf(tools.vision)('does not copy a second sleeve into the gap next to a head when a raised hand leaves', () => {
  const output = execFileSync(tools.vision!.python, ['-I','-c',`
import sys, numpy as np
sys.dont_write_bytecode = True
sys.path.insert(0,sys.argv[1])
from portrait_motion import PortraitMotion, retain_foreground
from portrait_matte import matte
for flip in [False,True]:
    for aspect in (1.,.65):
        source=np.zeros((160,230),bool)
        source[25:95,65:121]=True
        target=source.copy()
        source[40:97,137:162]=True
        target[40:97,127:152]=True
        if flip: source,target=source[:,::-1].copy(),target[:,::-1].copy()
        cx=137 if flip else 93
        ref=np.full((*source.shape,3),130,np.uint8)
        edited=ref.copy()
        ref[source]=35
        edited[target]=52
        veto=np.zeros_like(source)
        view=[cx,25,56]
        pm=PortraitMotion()
        alpha=matte(source,target,veto,view,aspect)
        moving=pm.protect(ref,edited,source,target,veto,view,aspect,25)
        retain_foreground(alpha,moving)
        if flip: alpha=alpha[:,::-1]
        assert alpha[45:57,128:137].max()<20, alpha[45:57,128:137].max()
        assert alpha[45:57,78:116].min()>248

        # A much narrower replacement leaves old hair in the gap before
        # the raised hand. Keep the whole receding edge inside the blend.
        source=np.zeros_like(source)
        source[25:95,65:121]=True
        target=source.copy()
        target[:,105:]=False
        source[40:97,137:162]=True
        target[40:97,135:160]=True
        if flip: source,target=source[:,::-1].copy(),target[:,::-1].copy()
        alpha=matte(source,target,veto,view,aspect)
        if flip: alpha=alpha[:,::-1]
        assert alpha[45:57,115:121].min()>248
        assert alpha[45:57,135:145].max()<20
print('ok')
`,join(tools.repoRoot,'packages/workbench/tools')], {encoding:'utf8'});
  expect(output.trim()).toBe('ok');
});

it.runIf(tools.vision)('keeps an unsegmented fingertip and sleeve out of the blend next to a narrowing profile', () => {
  const output = execFileSync(tools.vision!.python, ['-I','-c',`
import sys, numpy as np
sys.dont_write_bytecode = True
sys.path.insert(0,sys.argv[1])
from portrait_motion import PortraitMotion, retain_foreground
from portrait_matte import matte, remove_spill
from portrait_detail import detail_alpha
for flip in (False, True):
 for aspect in (1., .65):
    def mirror(x):return x[:,::-1].copy() if flip else x.copy()
    def y(v):return round(25+v*56*aspect)
    h,w=160,230
    source=np.zeros((h,w),bool)
    source[25:y(1.45),65:121]=True
    source[y(.83):,102:]=False
    target=source.copy()
    target[:y(.83),106:]=False
    view=[w-93 if flip else 93,25,56]
    ref=np.full((h,w,3),120,np.uint8)
    edited=ref.copy()
    ref[source]=31
    edited[target]=52
    clear=np.zeros_like(source)
    def blend():
        a,b,s,t=map(mirror,(ref,edited,source,target))
        alpha=matte(s,t,clear,view,aspect)
        guard=PortraitMotion().protect(a,b,s,t,clear,view,aspect,25)
        retain_foreground(alpha,guard)
        patch=np.zeros((h,w,4),np.uint8)
        remove_spill(a,b,s,t,view,aspect,alpha,patch,guard)
        high=detail_alpha(alpha,b,clear)
        return mirror(high).reshape(h,2,w,2).max((1,3))
    before=blend()
    source[y(.16):y(1.4),140:162]=True
    ref[source]=31
    target[y(.16):y(.83),133:154]=True
    target[y(.83):y(1.4),117:154]=True
    edited[target]=52
    # The model's bright rim extends beyond the coarse arm mask.
    edited[y(.27):y(.46),128:133]=220
    edited[y(.90):y(1.16),113:117]=242
    alpha=blend()
    assert alpha[y(.3):y(.43),128:133].max()<18
    assert alpha[y(.95):y(1.1),113:117].max()<18
    assert alpha[y(.3):y(.43),111:121].min()>248
    assert np.array_equal(alpha[y(.3):y(.6),73:99],before[y(.3):y(.6),73:99])

    # A single detached segmentation row does not establish an arm.
    isolated=target.copy()
    isolated[:,110:]=False
    isolated[y(.36),133:154]=True
    s,t=mirror(source),mirror(isolated)
    mask=matte(s,t,clear,view,aspect)
    untouched=mask.copy()
    patch=np.zeros((h,w,4),np.uint8)
    remove_spill(mirror(ref),mirror(edited),s,t,view,aspect,mask,patch,clear)
    assert np.array_equal(mask,untouched) and not patch.any()

    # An old strand and the return fingertip can overlap. Neither
    # foreground colour is a valid substitute for the background.
    strand=np.zeros_like(clear)
    strand[y(.60),125:127]=True
    ref[strand]=166
    edited[strand]=48
    a,b,s,t=map(mirror,(ref,edited,source,target))
    for veto,expected in [(clear, True),(strand, False),(~strand, False)]:
        mask=matte(s,t,clear,view,aspect)
        patch=np.zeros((h,w,4),np.uint8)
        remove_spill(a,b,s,t,view,aspect,mask,patch,mirror(veto))
        recovered=mirror(patch)[strand]
        assert not patch[mirror(veto),3].any()
        if expected:
            assert (recovered[:,3]==255).all() and (recovered[:,:3]==120).all()
            assert not mirror(mask)[strand].any()
        else:
            assert not recovered[:,3].any()
print('ok')
`,join(tools.repoRoot,'packages/workbench/tools')], {encoding:'utf8'});
  expect(output.trim()).toBe('ok');
});

it.runIf(tools.vision)('releases shifted return pixels outside a moving foreground without erasing the replacement', () => {
  const output = execFileSync(tools.vision!.python, ['-I','-c',`
import sys, numpy as np, cv2 as cv
sys.dont_write_bytecode = True
sys.path.insert(0,sys.argv[1])
from portrait_motion import PortraitMotion, retain_foreground
from portrait_matte import matte
cv.setNumThreads(1)
rng = np.random.default_rng(7)
head = np.zeros((216,384),bool)
head[32:113,110:174] = True
tex = rng.integers(0,48,(216,384,1),dtype=np.uint8)
base = np.full((216,384,3),36,np.uint8)+tex
base[head] += 70
hand = rng.integers(155,238,(90,22,3),dtype=np.uint8)
view = np.array([142.,32.,64.])
for flip in [False,True]:
 pm = PortraitMotion()
 for y,x in zip([147,137,127,117,107,97,87,77,67,57],[134,134,134,134,134,134,138,144,150,157]):
    a = base.copy()
    fore = np.zeros_like(head)
    fore[y:y+90,x:x+22] = True
    a[y:y+90,x:x+22] = hand[:216-y]
    b = base.copy()
    b[head] += 41
    b[y:y+90,x+13:x+35] = hand[:216-y]
    v = view.copy()
    if flip:
        a,b,fore,h = [np.flip(m,1).copy() for m in (a,b,fore,head)]
        v[0]=242
        shifted=np.roll(fore,-13,axis=1)
    else:
        h = head
        shifted=np.roll(fore,13,axis=1)
    visible = h | fore
    target = h | shifted
    guard = pm.protect(a,b,visible,target,np.zeros_like(h),v,1,25)
    alpha = matte(visible,target,np.zeros_like(h),v,1)
    retain_foreground(alpha,guard)
    if y<=77:
        assert np.mean(alpha[h & fore]) < 30
        assert np.mean(alpha[h & ~fore]) > 210
        ghost=alpha[shifted & ~visible]
        assert np.mean(ghost) < 20, np.mean(ghost)
print('ok')
`,join(tools.repoRoot,'packages/workbench/tools')], {encoding:'utf8'});
  expect(output.trim()).toBe('ok');
});
