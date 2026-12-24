import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { detectTools } from '../config.ts';
import { muxEdit } from '../instance-guard.ts';
import { defaultChildRunner } from '../pipeline.ts';
import { sourceEditPrompt, type EditTrack } from '../../shared/types.ts';

const tools = detectTools(resolve(import.meta.dirname, '../../../..'));
const setup = `
import sys, json
sys.dont_write_bytecode=True
sys.path.insert(0,sys.argv.pop(1))
from adaptive_guard import *
from subject_masks import encode
old = np.zeros((216,384),np.uint8)
old[60:160,100:200]=1
keep = np.zeros_like(old)
keep[90:110,187:218]=1
old[keep!=0]=0
point=dict(box=[100/384,60/216,100/384,100/216], others=[[187/384,90/216,31/384,20/216]],
           mask=encode(old),protected=encode(keep))
`;
const local = (code: string) => execFileSync(tools.vision!.python, ['-I','-c',setup+code,join(tools.repoRoot,'packages/workbench/tools')]);

it('anchors the first visible subject after each cut, including a hidden first frame', () => {
  const seen = { box: [.1,.1,.3,.5] as [number,number,number,number], others: [] };
  const points = Array.from({length:24}, (_,i) => i===4 ? {t:1,cut:true,box:null,others:[]} :
    {...seen,t:i/4,cut:i===11});
  const guide = sourceEditPrompt('object','保持原速',{label:2,points});
  expect(guide).toContain('1.25秒[');
  expect(guide).toContain('2.75秒[');
  expect(guide).toContain('同一');
  expect(guide).toContain('遮挡');
  expect(guide).toContain('保持原速');
});

it.runIf(tools.vision)('requires textured, current-frame support and never borrows a cut or a protected layer', () => {
  local(`
from subject_motion import recover_visible
frame=np.random.default_rng(7).integers(0,255,old.shape,np.uint8)
flow=cv.DISOpticalFlow_create(cv.DISOPTICAL_FLOW_PRESET_FAST)
anchor=Observation(frame,old,[Layer(0,keep,0,1.,True,True)])
other=dict(point,cut=True)
assert recover_visible(frame,[(point,anchor),(other,anchor)],flow) is None
assert recover_visible(frame*0,[(point,anchor)],flow) is None
visible,veto=recover_visible(frame,[(point,anchor)],flow)
assert visible[70,120] and not visible[100,193] and veto[100,193]
`);
});

it.runIf(tools.vision && tools.ffmpegAvailable)('moves the complete native-resolution return without stretching or moving the protection plane', async () => {
  const cwd=mkdtempSync(join(tmpdir(),'guard move-'));
  try {
    const input=join(cwd,'input.mp4'), edited=join(cwd,'edited.mp4'), out=join(cwd,'out.mp4');
    for (const [file,x,color] of [[input,100,'black'],[edited,121,'gray']] as const) {
      execFileSync(tools.ffmpegBin,['-v','error','-f','lavfi','-i',`color=${color}:s=384x216:r=8:d=1`,
        '-vf',`drawbox=x=${x}:y=60:w=100:h=100:color=white:t=fill,drawbox=x=${x+12}:y=60:w=12:h=100:color=black:t=fill`,file]);
    }
    const p=JSON.parse(String(local('print(json.dumps(point))')));
    const track: EditTrack={label:2,fps:8,segmentation:'sam2',points:Array.from({length:8},(_,i)=>({...p,t:i/8}))};
    const stats=await muxEdit({cwd,input,edited,out,tools,ffmpeg:tools.ffmpegBin,fps:8,frames:8,track,
      width:384,height:216,options:{cwd},runner:(cmd,args,options)=>{
        if (cmd!==tools.vision!.python) return defaultChildRunner(cmd,args,options);
        return defaultChildRunner(cmd,['-I','-c',setup+`
class Model:
    kind='sam2'
    def measure(self,frame,box,others):
        m=np.zeros_like(old)
        m[60:160,121:221]=1
        return m,[]
run(lambda f:[(2,.95,(202,100,368,267)),(0,.92,(490,100,530,260))],Model())
`,join(tools.repoRoot,'packages/workbench/tools'),...args.slice(2)],options);
      }});
    expect(stats?.adapted).toBe(8);
    const pixels=execFileSync(tools.ffmpegBin,['-v','error','-i',out,'-f','rawvideo','-pix_fmt','gray','-']);
    for (const i of [0,3,7]) {
      const px=(x:number)=>pixels[(i*216+78)*384+x]!;
      expect(px(106)).toBeGreaterThan(235);
      expect(px(112)).toBeLessThan(20);
      expect(px(118)).toBeLessThan(15);
      expect(px(139)).toBeGreaterThan(235);
      expect(px(217)).toBeLessThan(15);
      expect(pixels[(i*216+100)*384+193]).toBeGreaterThan(235);
    }
  } finally {rmSync(cwd,{recursive:true,force:true});}
});

it.runIf(tools.ffmpegAvailable)('pins an early or late return cut to the source in the final mux, without changing frame count', async () => {
  const cwd=mkdtempSync(join(tmpdir(),'cut-'));
  try {
    const input=join(cwd,'input.mp4'), edited=join(cwd,'edited.mp4'), out=join(cwd,'out.mp4');
    const mask = Buffer.from([0,...Array(325).fill(255),69]).toString('base64');
    const track: EditTrack={label:0,segmentation:'sam2',fps:8,points:Array.from({length:16},(_,i) =>
      ({t:i/8,cut:i===8,box:[0,0,1,1],others:[],mask}))};
    for (const [cut,selection] of [[7,track],[9,track],[7,undefined],[9,undefined]] as const) {
      for (const [file,n] of [[input,8],[edited,cut]] as const) {
        execFileSync(tools.ffmpegBin,['-y','-v','error','-f','lavfi','-i','color=black:s=128x72:r=8:d=2',
          '-vf',`drawbox=color=white:t=fill:enable='gte(n,${n})'`,file]);
      }
      await muxEdit({cwd,input,edited,out,ffmpeg:tools.ffmpegBin,fps:8,frames:16,track:selection,
        width:128,height:72,options:{cwd},runner:defaultChildRunner});
      const frames = execFileSync(tools.ffmpegBin,['-v','error','-i',out,'-f','rawvideo','-pix_fmt','gray','-']);
      expect(frames.length).toBe(16*128*72);
      expect(frames[7*128*72+1000]).toBeLessThan(12);
      expect(frames[8*128*72+1000]).toBeGreaterThan(240);
    }
    // At 24 fps the first 8 Hz sample reporting a cut is frame 24.
    for (const [file,n] of [[input,22],[edited,26]] as const)
      execFileSync(tools.ffmpegBin,['-y','-v','error','-f','lavfi','-i','color=black:s=128x72:r=24:d=2',
        '-vf',`drawbox=color=white:t=fill:enable='gte(n,${n})'`,file]);
    await muxEdit({cwd,input,edited,out,ffmpeg:tools.ffmpegBin,fps:24,frames:48,track:{...track,fps:24},
      width:128,height:72,options:{cwd},runner:defaultChildRunner});
    const frames = execFileSync(tools.ffmpegBin,['-v','error','-i',out,'-f','rawvideo','-pix_fmt','gray','-']);
    expect(frames[21*128*72+1000]).toBeLessThan(12);
    expect(frames[24*128*72+1000]).toBeGreaterThan(240);
  } finally {rmSync(cwd,{recursive:true,force:true});}
});

it.runIf(tools.vision)('requires a mutual, unambiguous match and a visible silhouette before expansion', () => {
  local(`
frame=np.zeros((216,384,3),np.uint8)
a=(2,.95,(120,60,220,160))
b=(2,.93,(85,60,185,160))
def match(rows,p=point):
    return associate(frame,p,False,lambda f:rows)
assert match([a]) is not None
assert match([a,b]) is None
assert match([(0,*a[1:])]) is None
assert match([a], dict(point,others=[[119/384,60/216,100/384,100/216]])) is None
assert match([(2,.9,(181,60,281,160))]) is None
`);
});

it.runIf(tools.vision)('keeps source holes, rejects detached islands and uses only mutually supported background', () => {
  local(`
ref=np.zeros((216,384,3),np.uint8)
ref[old!=0]=240
ret=np.zeros_like(ref)
ret[55:150,110:225]=120
ret[80:100,230:235]=210
new=ret[:,:,0]>0
blocked=np.zeros_like(new)
blocked[125:145,180:220]=True
p=dict(point,others=point['others']+[[218/384,55/216,20/384,65/216]])
veto=protection(p)
assert veto[70,222]
alpha,patch,added,_=compose(ref,ret,old!=0,new,blocked,veto)
assert added and alpha[65,209] and not alpha[80:100,230:235].any()
assert not alpha[veto|blocked].any() and not patch[veto,3].any()
assert alpha[100,105] and not patch[100,105,3]
assert not alpha[130,190] and patch[130,190,3]
new[80:100,230:235]=False
small=new.copy()
small[:,170:]=False
ret[old.astype(bool)&~small]=0
a,repair,_,_=compose(ref,ret,old!=0,small,blocked,veto)
assert a[100,175] and not repair[100,175,3]
assert np.all(a[old==0][~small[old==0]]==0)
# A separate, unattached island with no veto must still be rejected.
small[70:80,210:215]=True
ret[70:80,210:215]=200
assert not compose(ref,ret,old!=0,small,blocked,veto)[0][70:80,210:215].any()
`);
});

it.runIf(tools.vision)('never fills a vacancy with an independently detected return subject outside the new box', () => {
  local(`
ref=np.zeros((216,384,3),np.uint8)
ref[old!=0]=180
edit=np.zeros_like(ref)
edit[60:160,130:230]=90
edit[65:150,103:123]=250
class Model(Segmenter):
    def predict(self, frame, boxes):
        return [np.uint8(frame[:,:,0]==90) for b in boxes]
model=Model.__new__(Model)
rows=[(2,.95,(130,60,230,160)),(0,.94,(103,65,123,150))]
obs=observed(edit,point,False,lambda f:rows,model)
alpha,patch,_,_=compose(ref,edit,old!=0,obs.target!=0,obs.layers[0].mask!=0,protection(point))
assert not alpha[65:150,103:123].any() and patch[65:150,103:123,3].all()
assert alpha[90,155] and alpha[80,225]
`);
});

it.runIf(tools.vision)('does not count uncertain source pixels as motion evidence or use them as a bridge', () => {
  local(`
import adaptive_guard as guard, tempfile, io, contextlib
class Model:
    kind='sam2'
    def measure(self,*args):
        m=np.zeros_like(old)
        m[60:160,120:220]=1
        return m,[]
frame=np.zeros((216,768,3),np.uint8)
frame[:,384:]=120
class Capture:
    def grab(self):return True
    def read(self):return True,frame
    retrieve=read
    def release(self):pass
guard.cv.VideoCapture=lambda _:Capture()
def projection(current,side,flow):
    valid=old==0
    projected=side.target!=0
    return valid,projected,[(0,np.zeros_like(valid))],None
guard.project=projection
with tempfile.TemporaryDirectory() as temp:
    root=Path(temp)
    sys.argv=['script',temp]
    track=dict(label=2,segmentation="sam2",points=[dict(point,t=t) for t in (0,.25)])
    sys.stdin=io.StringIO(json.dumps(dict(track=track,fps=8,frames=3)))
    (root/"source.gray").write_bytes((old*255).tobytes()*3)
    with contextlib.redirect_stdout(io.StringIO()) as receipt:
        run(lambda f:[(2,.95,(120,60,220,160))],Model())
    assert json.loads(receipt.getvalue())['adapted']==2
    masks=np.fromfile(root/"blend.gray",np.uint8).reshape(3,216,384)
    assert masks[0,70,212] and np.array_equal(masks[1],old*255)
    # Even if another part of the target passes the overlap test, the
    # uncertain corridor cannot connect an island to that visible part.
    certain=old==0
    certain[:,:150]=True
    projected=old.astype(bool)&certain
    projected[60:160,200:220]=True
    alpha,_,_,_=compose(frame[:,:384],frame[:,384:],old!=0,projected,np.zeros_like(certain),
                        protection(point),certain=certain)
    assert alpha[70,180] and not alpha[70,212]
`);
});

it.runIf(tools.vision && tools.ffmpegAvailable)('keeps an exclusion-only clip protected through the final FFmpeg mux', async () => {
  const cwd=mkdtempSync(join(tmpdir(),'paired-veto-'));
  try {
    const input=join(cwd,'input.mp4'),edited=join(cwd,'edit.mp4'),out=join(cwd,'out.mp4');
    for(const [file,color] of [[input,'black'],[edited,'white']] as const) {
      execFileSync(tools.ffmpegBin,['-v','error','-f','lavfi','-i',`color=${color}:s=384x216:r=8:d=0.375`,file]);
    }
    const point=JSON.parse(String(local(`
old[60:160,100:200]=1
print(json.dumps(dict(box=point['box'],mask=encode(old),others=[])))
`)));
    const track: EditTrack={label:2,segmentation:'sam2',fps:8,points:[0,1,2].map(i=>({...point,t:i/8}))};
    const stats=await muxEdit({cwd,input,edited,out,tools,ffmpeg:tools.ffmpegBin,fps:8,frames:3,track,
      width:384,height:216,options:{cwd},runner:(cmd,args,options)=>{
        if(cmd!==tools.vision!.python) return defaultChildRunner(cmd,args,options);
        return defaultChildRunner(cmd,['-I','-c',setup+`
class Model:
    kind='sam2'
    def measure(self,*args):
        m=np.zeros_like(old)
        m[60:160,181:217]=1
        m[80,140:181]=1
        other=np.zeros_like(old)
        other[65:150,103:155]=1
        return m,[(0,other,True)]
run(lambda f:[(2,.95,(233,100,362,267)),(0,.94,(172,108,259,250))],Model())
`,join(tools.repoRoot,'packages/workbench/tools'),...args.slice(2)],options);
      }});
    const pixels=execFileSync(tools.ffmpegBin,['-v','error','-i',out,'-f','rawvideo','-pix_fmt','gray','-']);
    for(const i of [0,1,2]) {
      const offset=(i*216+90)*384;
      expect(pixels[offset+110]).toBeLessThan(10);
      expect(pixels[offset+170]).toBeGreaterThan(240);
      expect(pixels[offset+210]).toBeLessThan(10);
    }
    expect(stats).toMatchObject({adapted:0,vetoed:3});
  } finally {rmSync(cwd,{recursive:true,force:true});}
});

it('rejects truncated paired planes before the final mux and cleans up on failure and abort', async () => {
  const cwd = mkdtempSync(join(tmpdir(),'paired-error-'));
  try {
    for (const abort of [false,true]) {
      const stop = new AbortController();
      let calls = 0;
      const track: EditTrack={label:2,segmentation:'sam2',points:[{t:0,box:null,others:[]}]};
      const request = muxEdit({cwd,input:'a',edited:'b',out:'c',tools:{...tools,vision:{python:'local',model:'offline'}},
        ffmpeg:'decode',fps:8,frames:1,track,width:384,height:216,options:{cwd,signal:stop.signal},runner:async(cmd,args,opts)=>{
          calls++;
          if(cmd==='local') {
            expect(opts?.env?.HF_HUB_OFFLINE).toBe('1');
            expect(JSON.parse(opts!.stdinText!).track).toEqual(track);
            writeFileSync(join(args[2]!,'blend.gray'),new Uint8Array(12));
            if(abort) stop.abort(new Error('cancel'));
          }
          return {code:0,stdout:'{"adapted":1,"expanded":2,"repaired":1}',stderr:''};
        }});
      await expect(request).rejects.toThrow(abort?'cancel':'主体分割未完成');
      expect(calls).toBe(2);
      expect(readdirSync(cwd)).toEqual([]);
    }
  } finally {rmSync(cwd,{recursive:true,force:true});}
});

it.runIf(tools.vision && tools.ffmpegAvailable)('uses the output clock, fills abandoned pixels, preserves holes and never bridges a loss or a cut', async () => {
  const cwd = mkdtempSync(join(tmpdir(),'paired-'));
  try {
    const input = join(cwd,'input.mp4'), edited = join(cwd,'edited.mp4'), out = join(cwd,'out.mp4');
    for (const [path,src] of [[input,'black'],[edited,'white']] as const) {
      const filter = src==='black' ? 'drawbox=x=100:y=60:w=100:h=100:color=white:t=fill,drawbox=x=187:y=90:w=31:h=20:color=black:t=fill'
        : 'drawbox=x=120:y=60:w=100:h=100:color=gray:t=fill';
      execFileSync(tools.ffmpegBin,['-v','error','-f','lavfi','-i',`color=${src}:s=384x216:r=${src==='black'?8:16}:d=1`,'-vf',filter,path]);
    }
    const p=JSON.parse(String(local('print(json.dumps(point))')));
    const track: EditTrack={label:2,fps:8,segmentation:'sam2',points:[0,2,4,6,7].map(i=>
      i===4 ? {t:.5,box:null,others:[]} : {...p,t:i/8,cut:i===6})};
    const stats = await muxEdit({cwd,input,edited,out,tools,ffmpeg:tools.ffmpegBin,fps:8,frames:8,track,
      width:384,height:216,options:{cwd},runner:(cmd,args,options)=>{
        if (cmd!==tools.vision!.python) return defaultChildRunner(cmd,args,options);
        return defaultChildRunner(cmd,['-I','-c',setup+`
class Model:
    kind='sam2'
    def measure(self,frame,box,others):
        m=np.zeros_like(old)
        m[60:160,120:220]=1
        return m,[]
run(lambda f:[(2,.95,(200,100,367,267))],Model())
`, join(tools.repoRoot,'packages/workbench/tools'),...args.slice(2)],options);
      }});
    expect(stats?.adapted).toBeGreaterThanOrEqual(3);
    const pixels = execFileSync(tools.ffmpegBin,['-v','error','-i',out,'-f','rawvideo','-pix_fmt','gray','-']);
    const px=(i:number,x:number,y=75)=>pixels[(i*216+y)*384+x]!;
    for(const i of [0,1,2,6,7]) {
      expect(px(i,110)).toBeLessThan(15);
      expect(px(i,212)).toBeGreaterThan(100);
      expect(px(i,212)).toBeLessThan(155);
      expect(px(i,210,100)).toBeLessThan(10);
      expect(px(i,240)).toBeLessThan(10);
    }
    for(const i of [3,4,5]) {
      expect(px(i,110)).toBeGreaterThan(240);
      expect(px(i,212)).toBeLessThan(10);
    }
    expect(readdirSync(cwd).sort()).toEqual(['edited.mp4','input.mp4','out.mp4']);
  } finally {rmSync(cwd,{recursive:true,force:true});}
});
