import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { it } from 'vitest';
import { detectTools } from '../config.ts';

const tools = detectTools(resolve(import.meta.dirname, '../../../..'));
function check(body: string) {
  return execFileSync(tools.vision!.python, ['-I', '-c', `
import sys, numpy as np, cv2 as cv
sys.dont_write_bytecode=True
sys.path.insert(0,sys.argv[1])
from adaptive_guard import compose
cv.setNumThreads(1)
blank=np.zeros((216,384), bool)
y,x=np.indices(blank.shape)
edit=np.full((*blank.shape,3), 247, np.uint8)
tile=np.random.default_rng(24).integers(20,185,(13,11,3),dtype=np.uint8)
${body}
`, resolve(tools.repoRoot, 'packages/workbench/tools')], { encoding: 'utf8' });
}

it.runIf(tools.vision)('continues texture across a moving vacancy in phase with a panning background, without donor frames', () => {
  check(`
last=None
for step in range(4):
    background=tile[(y-step)%13,(x-3*step)%11]
    src=(x>=110+step)&(x<224+step)&(y>=63)&(y<157)
    target=src & (x>=197+step)
    frame=background.copy()
    frame[src]=[0,0,255]
    alpha,patch,*_=compose(frame,edit,src,target,blank,blank)
    vacancy=src&~target
    assert patch[vacancy,3].all() and not alpha[vacancy].any()
    assert np.abs(patch[vacancy,:3].astype(int)-background[vacancy]).mean()<2
    if last is not None:
        assert np.abs(patch[80:140,130:190,:3].astype(int)-last[79:139,127:187,:3]).mean()<2
    last=patch
`);
});

it.runIf(tools.vision)('keeps a neighbouring subject out of the spatial fill even without compatible texture', () => {
  check(`
src=(x>=110)&(x<224)&(y>=63)&(y<157)
target=src&(x>=197)
keep=(x>=83)&(x<110)&(y>=52)&(y<161)
vacancy=src&~target
def render(colour):
    frame=np.random.default_rng(57).integers(60,126,edit.shape,dtype=np.uint8)
    frame[src]=255
    frame[keep]=colour
    alpha,patch,*_=compose(frame,edit,src,target,blank,keep)
    assert not patch[keep,3].any() and not alpha[keep].any()
    return patch[vacancy,:3]
assert np.array_equal(render([0,0,255]),render([255,255,0]))
`);
});

it.runIf(tools.vision)('preserves measured texture and protected pixels, including at the image border', () => {
  check(`
from subject_plate import synthesize
source=(x<90)&(y>=40)&(y<140)
keep=(x>=70)&(x<=95)&(y<95)
confirmed=source&(y>=110)&(y<120)
holes=source.astype(np.uint8)
frame=tile[y%13,x%11]
frame[source]=255
frame[confirmed]=[27,82,39]
out=synthesize(frame,holes,source,keep,confirmed)
locked=~source|confirmed|keep
assert np.array_equal(out[locked],frame[locked])
assert out[55:80,5:50].mean()<180
`);
});

it.runIf(tools.vision)('leaves an unobservable close-up intact when there is no background support', () => {
  check(`
from subject_plate import synthesize
source=(x<240)
keep=~source
frame=tile[y%13,x%11]
out=synthesize(frame,source.astype(np.uint8),source,keep,blank)
assert np.array_equal(out,frame)
`);
});

it.runIf(tools.vision)('uses the deterministic spatial fallback when the local neural cache is absent or invalid', () => {
  check(`
import tempfile, pathlib
from neural_plate import NeuralPlate
from subject_plate import synthesize
src=(x>95)&(x<180)&(y>20)&(y<130)
frame=np.random.default_rng(7).integers(0,180,edit.shape,np.uint8)
args=frame,src.astype(np.uint8),src,blank,blank
expected=synthesize(*args)
with tempfile.TemporaryDirectory() as folder:
    path=pathlib.Path(folder)/'lama_fp32.onnx'
    for _ in range(2):
        net=NeuralPlate(path)
        net.advance(0,24)
        assert np.array_equal(expected,synthesize(*args,net,src))
        assert net.calls==0 and net.reused==0
        path.write_bytes(b'invalid')
`);
});

it.runIf(tools.vision)('requires local evidence for each disconnected vacancy on prediction and reuse', () => {
  check(`
import neural_plate
from subject_plate import synthesize
large,small=blank.copy(),blank.copy()
large[40:160,45:165]=True
small[90:110,240:260]=True
gap=large|small
rim=(cv.dilate(small.astype(np.uint8),np.ones((25,25),np.uint8))!=0)&~small
frame=np.random.default_rng(7).integers(40,170,edit.shape,np.uint8)
def render(frame,net=None,vacancy=gap):
    return synthesize(frame,gap,gap,blank,blank,net,vacancy)
prediction=frame.copy()
prediction[gap]=230
neural_plate._predict=lambda *_: prediction
net=neural_plate.NeuralPlate()
net.session=object()
net.advance(0,24)
assert (render(frame,net,small)[small]==230).all()
changed=frame.copy()
changed[rim]=255-changed[rim]
net.advance(1,24)
assert np.array_equal(render(changed,net,small),render(changed))
assert net.accepted==1 and net.reused==0
net.reset()
net.advance(0,24)
assert (render(frame,net)[gap]==230).all()
net.advance(1,24)
out=render(changed,net)
assert (out[large]==230).all()
assert np.array_equal(out[small],render(changed)[small])
assert net.accepted==2 and net.reused==1

# A bad prediction around the small hole cannot enter the key, even
# when a much larger hole is supported and both are requested.
net.reset()
prediction[rim]=255
fallback=render(frame)
for step in (0,1):
    net.advance(step,24)
    out=render(frame,net)
    assert (out[large]==230).all()
    assert np.array_equal(out[small],fallback[small])
assert net.accepted==3 and net.reused==2
`);
});

it.runIf(tools.vision)(
  'inpaints a real local neural keyframe, reprojects only supported texture, and resets at a cut', ({ skip }) => {
    const output = check(`
import hashlib
from neural_plate import DIGEST, MODEL, NeuralPlate
from subject_plate import synthesize
try:
    import onnxruntime
    digest=hashlib.sha256()
    with MODEL.open('rb') as stream:
        for chunk in iter(lambda: stream.read(1024*1024),b''):
            digest.update(chunk)
    ready=digest.hexdigest()==DIGEST
except (ImportError,OSError):
    ready=False
if not ready:
    print('lama unavailable')
    sys.exit(0)
net=NeuralPlate()
src=(x>=107)&(x<193)&(y>=61)&(y<150)
keep=(x>=182)&(x<212)&(y>=90)&(y<130)
confirmed=src&(y>=142)
frame=cv.GaussianBlur(np.random.default_rng(7).integers(50,170,edit.shape,np.uint8),(3,3),.75)
frame[src&~confirmed]=[255,0,0]
frame[keep]=[0,0,255]
def run(dx=0):
    shift=lambda a: np.roll(a,dx,axis=1)
    return synthesize(shift(frame),shift(src).astype(np.uint8),shift(src),shift(keep),shift(confirmed),net,shift(src))
net.advance(0,24)
assert np.array_equal(synthesize(frame,src,src,keep,confirmed,net,blank),synthesize(frame,src,src,keep,confirmed))
assert net.calls==0
out=run()
locked=~src|keep|confirmed
assert np.array_equal(out[locked],frame[locked])
assert net.calls==1 and net.accepted==1 and net.reused==0
interior=np.s_[75:130,120:168]
assert np.abs(out[interior].astype(float)-synthesize(frame,src,src,keep,confirmed)[interior]).mean()>.1
net.advance(1,24)
second=run(7)
assert net.calls==1 and net.reused==1
assert np.abs(out[interior].astype(float)-np.roll(second,-7,axis=1)[interior]).mean()<3
# A second plane can cross the occlusion while the global camera fit stays valid.
rim=(cv.dilate(src.astype(np.uint8),np.ones((23,23),np.uint8))!=0)&~src
frame[rim]=250
net.advance(2,24)
assert np.array_equal(run(),synthesize(frame,src,src,keep,confirmed))
assert net.calls==1 and net.reused==1
net.reset()
assert net.key is None
`);
    if (output.trim() === 'lama unavailable') skip();
  }, 60_000);
