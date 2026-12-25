import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { muxEdit } from '../instance-guard.ts';
import { defaultChildRunner } from '../pipeline.ts';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { detectTools } from '../config.ts';

const tools = detectTools(resolve(import.meta.dirname, '../../../..'));

it.runIf(tools.vision)('retains actual risk peaks, suppressing protected texture and repeated frames across rates', () => {
  const result = execFileSync(tools.vision!.python, ['-I', '-B', '-c', `
import sys, numpy as np, cv2 as cv
sys.path.insert(0,sys.argv[1])
from portrait_risk import PortraitRisks
for fps in [20,30,60]:
 for x in (65,172):
  source=np.zeros((216,384),bool)
  source[38:120,x-34:x+34]=True
  target=np.zeros_like(source)
  target[38:120,x-25:x+25]=True
  image=np.full((*source.shape,3),100,np.uint8)
  ref=image.copy()
  ref[48:58,x+33:x+35]=233
  view=np.array([x,38,64])
  empty=np.zeros_like(source)
  patch=np.zeros((*source.shape,4),np.uint8)
  alpha=target.astype(np.uint8)*255
  moving=empty.copy()
  moving[70:105,x-7:x+10]=True
  events=PortraitRisks(fps)
  def observe(i,a,b,mask=empty,blocked=empty):
   events.observe(i,a,b,source,target,blocked,mask,view,1.,alpha,patch)
  observe(0,ref,image,blocked=~target)
  observe(1,ref,ref)
  observe(2,image,image)
  assert not events.peaks()
  observe(3,ref,image)
  observe(4,ref,image)
  observe(5,ref,image)
  events.reset()
  observe(6,ref,image)
  arm=image.copy()
  arm[moving]=240
  observe(7,arm,image,moving)
  observe(8,image,image)
  risks=events.peaks()
  assert len(risks)==3,risks
  assert [r['kind'] for r in risks]==['rim','rim','occlusion'],risks
  assert [round(r['atSec']*fps) for r in risks]==[3,6,7],risks
  assert all(0 < r['score'] <= 1 for r in risks)
  assert risks[0]['startSec']==round(3/fps,6) and risks[0]['endSec']==round(5/fps,6)
# Fine bright lines at a protected boundary may be invisible in the
# downscaled masks. Flag them without modifying the source or the veto.
pair = np.repeat(np.repeat(np.hstack([image,image]),2,axis=0),2,axis=1)
pair[102:111,(x+35)*2]=212
saved = pair.copy()
events=PortraitRisks(30)
for i in range(45):
 events.observe(i,image,image,source,target,~source,empty,view,1.,alpha,patch,pair)
points=events.peaks()
assert points and all(r['kind']=='rim' and r['endSec']-r['startSec']<=.65 for r in points),points
assert np.array_equal(pair,saved)
events=PortraitRisks(30)
events.observe(0,image,image,source,target,~source,empty,view,1.,alpha,patch,
               np.hstack([pair[:,:768],pair[:,:768]]))
assert not events.peaks()
print('ok')
`, resolve(tools.repoRoot, 'packages/workbench/tools')], {encoding:'utf8'});
  expect(result.trim()).toBe('ok');
});

it.runIf(tools.ffmpegAvailable)('keeps a repair next to a protected column on its own side after final mux scaling', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'portrait-column-'));
  try {
    const input = join(cwd,'ref.mp4'), out = join(cwd,'out.mp4');
    execFileSync(tools.ffmpegBin,['-v','error','-f','lavfi','-i','color=white:s=768x960:r=8:d=0.125',input]);
    await muxEdit({ cwd,input,edited:input,out,ffmpeg:tools.ffmpegBin,fps:8,frames:1,width:768,height:960,
      options:{cwd}, portraitEdit:true,tools:{ ...tools, vision:{python:'planes',model:'fixture'} },
      track:{label:0,segmentation:'sam2',points:[{ t:0,box:null,others:[] }]},
      runner:async (bin,args,options) => {
        if (bin!=='planes') return defaultChildRunner(bin,args,options);
        const patch = Buffer.alloc(384*216*4);
        // The last repaired sample touches a white protected neighbour.
        for (let y=30;y<65;y++) patch[(384*y+185)*4+3]=255;
        writeFileSync(join(args[2]!,'repair.bgra'),patch);
        writeFileSync(join(args[2]!,'blend.gray'),Buffer.alloc(patch.length));
        return { code:0, stdout:JSON.stringify({adapted:1,expanded:0,repaired:35}),stderr:'' };
      }});
    const pixels = execFileSync(tools.ffmpegBin,['-v','error','-i',out,'-f','rawvideo','-pix_fmt','gray','-']);
    expect(pixels[200*768+372]).toBeGreaterThan(245);
    expect(pixels[200*768+371]).toBeLessThan(10);
  } finally { rmSync(cwd,{ recursive:true, force:true }); }
}, 15000);
