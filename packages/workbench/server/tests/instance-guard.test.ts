import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { createRecipeForPreset } from '../../shared/recipe.ts';
import { trackAt, type EditTrack } from '../../shared/types.ts';
import { detectTools } from '../config.ts';
import { hasEditablePixels, muxEdit } from '../instance-guard.ts';
import { trackSelection, validTrack } from '../instance-track.ts';
import type { JobRecord } from '../../shared/types.ts';
import { defaultChildRunner } from '../pipeline.ts';

const tools = detectTools(resolve(import.meta.dirname, '../../../..'));
const track: EditTrack = { label: 0, points: Array.from({ length: 25 }, (_, i) => ({
  t: i / 8, box: i === 16 ? null : [.05 + i / 50, .1, .38, .8], others: [[.5,.2,.15,.6]],
})) };

it('interpolates the selected box but never bridges a tracking gap', () => {
  expect(trackAt(track, .0625)?.box?.[0]).toBeCloseTo(.06);
  expect(trackAt(track, 1.95)?.box).toBeNull();
  expect(trackAt(track, 2.05)?.box).toBeNull();
  expect(trackAt(track, 3.5)).toBeUndefined();
});

it('snaps rounded 30 fps detections even when both neighbouring probes are lost', () => {
  const sparse: EditTrack = { label: 0, fps: 30, points: [0,4,8,11,15].map(frame => ({
    t: Number((frame/30).toFixed(6)), box: frame === 4 || frame === 11 ? [.1,.1,.2,.2] : null, others: [],
  })) };
  for (const i of [4,11]) expect(trackAt(sparse, i/30)?.box).toEqual([.1,.1,.2,.2]);
  expect(trackAt(sparse, 5/30)?.box).toBeNull();
  expect(hasEditablePixels(sparse, 30, 16)).toBe(true);
  expect(hasEditablePixels(sparse, 2, 2)).toBe(false);
});

it('uses the actual seed frame at low fps and refuses fully covered targets before generation', () => {
  const job = { trimStartSec: 0, trimEndSec: 4, editTarget: 'object', anchorStrategy: 'source_edit',
    editBox: { assetId: 'src', atSec: 1.16, x: .4, y: .35, w: .15, h: .15 },
    assets: [{ id: 'src', role: 'ref_video' }] } as JobRecord;
  for (const fps of [2, 4, 5, 6, 24]) {
    const phone: EditTrack = { label: 67, fps, points: Array.from({ length: 4*fps }, (_, i) => ({
      t: i/fps, box: [.4,.35,.15,.15], others: [[.2,.05,.6,.9]],
    })) };
    expect(validTrack(phone, job)).toBe(false);
    for (const p of phone.points) p.others = [[.2,.05,.275,.9]];
    expect(validTrack(phone, job)).toBe(true);
    phone.points[Math.floor(1.16*fps)]!.box = null;
    expect(validTrack(phone, job)).toBe(false);
  }
});

it('checks the selected frame when the next probe timestamp rounds down to the selection time', () => {
  const job = { trimStartSec: 0, trimEndSec: 4, editTarget: 'person', anchorStrategy: 'source_edit',
    editBox: { assetId: 'src', atSec: .133333, x: .1, y: .1, w: .1, h: .5 },
    assets: [{ id: 'src', role: 'ref_video' }] } as JobRecord;
  const exact: EditTrack = { label: 0, fps: 30, points: Array.from({ length: 120 }, (_, i) => ({
    t: Number((i/30).toFixed(6)), box: i === 4 ? null : [.1,.1,.1,.5], others: [],
  })) };
  expect(validTrack(exact, job)).toBe(true);
  expect(validTrack(exact, { ...job, editBox: { ...job.editBox!, atSec: 4/30 } })).toBe(false);
});

it('uses a relative seed time, rejects untrusted geometry and does not expose paths or text to detection', async () => {
  const job = { workDir: '.', trimStartSec: 4, trimEndSec: 7, editTarget: 'person', anchorStrategy: 'source_edit',
    editBox: { assetId: 'src', atSec: 4.5, x: .14, y: .15, w: .25, h: .72 },
    assets: [{ id: 'src', role: 'ref_video' }], topic: 'private' } as JobRecord;
  const run = (data: unknown) => trackSelection(job, { ...tools, vision: { python: 'python', model: '' } },
    async (_, args, opts) => {
      expect(args[0]).toBe('-I');
      expect(JSON.parse(args[2]!)).toEqual({ target: 'person', atSec: .5, x: .14, y: .15, w: .25, h: .72 });
      expect(opts?.env).not.toHaveProperty('MAAS_API_KEY');
      return { code: 0, stdout: JSON.stringify(data), stderr: '' };
    }, new AbortController().signal);
  expect(await run(track)).toEqual(track);
  for (const invalid of [{ ...track, label: 1 }, { ...track, points: track.points.slice(0, 10) },
    { ...track, points: track.points.map(p => ({ ...p, others: [[.95,0,.1,.2]] })) }, { error: 'ambiguous' }]) {
    await expect(run(invalid)).rejects.toThrow(/重新框选/);
  }
});

it('checks every manual frame against the trim clock, geometry and missing segments', async () => {
  const mark = { assetId: 'src', atSec: 4.5, x: .14, y: .15, w: .25, h: .72 };
  const job = { workDir: '.', trimStartSec: 4, trimEndSec: 7, editTarget: 'person', anchorStrategy: 'source_edit',
    editBox: { ...mark, additional: [{ ...mark, atSec: 5.5 }] }, assets: [{ id: 'src', role: 'ref_video' }] } as JobRecord;
  const points = track.points.map((p, i) => i === 4 || i === 12 ? { ...p, manual: true as const } : p);
  const data = { ...track, fps: 8, points };
  expect(validTrack(data, job)).toBe(true);
  for (const invalid of [{ box: null }, { box: [.7,.1,.2,.5] }, { manual: undefined }]) {
    expect(validTrack({ ...data, points: points.map((p,i) => i === 12 ? { ...p, ...invalid } : p) }, job)).toBe(false);
  }
  await trackSelection(job, { ...tools, vision: { python: 'python', model: '' } }, async (_, args) => {
    expect(JSON.parse(args[2]!)).toMatchObject({ atSec: .5, additional: [{ atSec: 1.5, x: .14 }] });
    expect(args[2]).not.toContain('assetId');
    return { code: 0, stdout: JSON.stringify(data), stderr: '' };
  }, new AbortController().signal);
});

it.runIf(tools.vision)('measures overlapping boxes on independent pixels, including a changed neighbour', () => {
  const output = execFileSync(tools.vision!.python, ['-I','-c',`
import sys, numpy as np
sys.dont_write_bytecode=True
sys.path.insert(0,sys.argv[1])
from instance_check import inspect_track
class Model:
    image = np.full((120,120,3),255,np.uint8)
    objects = [(0,.95,(0,0,120,120))]
    def encode(self,images):
        return np.array([[f.mean()/255,0] for f in images])
points = [dict(t=t,box=[.1,.1,.5,.7],others=[[.4,.1,.5,.7]]) for t in range(5)]
span = {"from":0, "to":5}
window = dict(reference=span,other=span,edit=dict(target="person"))
original = [(t,np.zeros_like(Model.image)) for t in range(5)]
for end in (72,108):
    edited = [(t,f.copy()) for t,f in original]
    for t,f in edited: f[12:96,12:end]=255
    row=inspect_track(Model(),dict(points=points),window,original,edited)
    assert row["samples"]==5 and row["improved"]==1
    assert row["collateral"]==(0 if end==72 else 1)
for p in points: p["others"]=[[.25,.25,.2,.2]]
for value in (0,255):
    for t,f in edited: f[30:54,30:54]=value
    row=inspect_track(Model(),dict(points=points),window,original,edited)
    assert row["collateral"] is None and row["enclosed"]==value/255
for p in points: p["box"]=None
row=inspect_track(Model(),dict(points=points),window,original,edited)
assert row["collateral"] is None and row["outside"] is None
print("ok")
`, join(tools.repoRoot,'packages/workbench/tools')], { encoding: 'utf8' });
  expect(output.trim()).toBe('ok');
});

it.runIf(tools.vision)('decodes exact tracking probes independently of the long-window motion stride', () => {
  const output = execFileSync(tools.vision!.python, ['-I','-c',`
import sys, tempfile, cv2, numpy as np
sys.dont_write_bytecode=True
sys.path.insert(0,sys.argv[1])
from vision import video_windows
from instance_check import inspect_track
class Model:
    image = np.zeros((180,320,3),np.uint8)
    objects = [(0,.95,(0,0,320,180))]
    def encode(self,images): return np.zeros((len(images),2))
span = {"from":0, "to":15}
window = dict(reference=span,other=span,edit=dict(target="person"))
left=lambda i: round(100+90*np.sin(2*np.pi*i/30))
points = [dict(t=i/24,box=[left(i)/320,10/180,120/320,152/180],others=[]) for i in range(0,360,3)]
track = dict(points=points)
with tempfile.TemporaryDirectory() as tmp:
    probes=[[],[]]
    for k,key in enumerate(("reference","other")):
        path=tmp+"/"+key+".avi"
        writer=cv2.VideoWriter(path,cv2.VideoWriter_fourcc(*"MJPG"),24,(320,180))
        for i in range(360):
            frame=Model.image.copy()
            if k: frame[16:156,left(i)+6:left(i)+114]=255
            writer.write(frame)
        writer.release()
        sample, = video_windows(path,[window],key,track,probes[k])
        assert len(sample[3])==90 and len(probes[k])==120
    row=inspect_track(Model(),track,window,*probes)
    assert row["tracked"]==120 and row["outside"]==0
    probes[1].pop(1)
    assert inspect_track(Model(),track,window,*probes)["tracked"]==119
    path=tmp+"/cut.avi"
    writer=cv2.VideoWriter(path,cv2.VideoWriter_fourcc(*"MJPG"),30,(320,180))
    for i in range(120): writer.write(Model.image)
    writer.release()
    track = dict(points=[dict(t=round(i/30,6),box=[.1,.1,.4,.4],others=[]) for i in range(120)])
    for cut,exact,count in [(1.37,False,41),(1.33,False,40),(1.37,True,42)]:
        windows = [dict(reference=s,other=s,edit=window["edit"],exactStart=exact,exactEnd=exact)
                   for s in [{"from":0,"to":cut},{"from":cut,"to":4}]]
        clock = {}
        streams = [video_windows(path,windows,key,track,probes[k],clock)
                   for k,key in enumerate(("reference","other"))]
        for i,expected in enumerate((count,120-count)):
            assert all(next(stream) is not None for stream in streams)
            row = inspect_track(Model(),track,{**windows[i],**clock},*probes)
            assert row["tracked"]==row["total"]==expected, (cut,exact,row)
print("ok")
`, join(tools.repoRoot,'packages/workbench/tools')], { encoding: 'utf8',timeout: 30000 });
  expect(output.trim()).toBe('ok');
}, 35000);

it.runIf(tools.ffmpegAvailable)('uses original pixels outside the moving target, on a bystander and at a lost frame', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'wb-guard-'));
  const input = join(cwd, 'ref.mp4'), edited = join(cwd, 'edit.mp4'), out = join(cwd, 'out.mp4');
  try {
    for (const [name, color] of [[input, 'black'], [edited, 'white']] as const) {
      execFileSync(tools.ffmpegBin, ['-v','error','-f','lavfi','-i', `color=${color}:s=320x180:r=24:d=3`, name]);
    }
    await muxEdit({ cwd, input, edited, out, ffmpeg: tools.ffmpegBin, fps: 24, frames: 72, track, width: 320,
      height: 180, runner: defaultChildRunner, options: { cwd, signal: new AbortController().signal } });
    const pixels = execFileSync(tools.ffmpegBin, ['-v','error','-i',out,'-f','rawvideo','-pix_fmt','gray','-'],
      { maxBuffer: 5_000_000 });
    const pixel = (t: number, x: number) => pixels[(24*t*180+90)*320+x]!;
    expect(pixel(0, 42)).toBeGreaterThan(245);
    expect(pixel(1, 42)).toBeLessThan(10);
    expect(pixel(1, 120)).toBeGreaterThan(245);
    expect(pixel(1, 180)).toBeLessThan(10);
    expect(pixel(2, 140)).toBeLessThan(10);
    expect(readdirSync(cwd).sort()).toEqual(['edit.mp4', 'out.mp4', 'ref.mp4']);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

it('never sends an untracked portrait to the full-frame compositor', async () => {
  await expect(muxEdit({ cwd: '.', input: 'in', edited: 'raw', out: 'out', ffmpeg: 'ffmpeg',
    options: {}, runner: async () => { throw Error('unexpected render'); }, portraitEdit: true,
    fps: 25, frames: 25, track })).rejects.toThrow(/人物轮廓/);
});

it.runIf(tools.vision)('feathers only a matched head and never paints protected pixels or an absent subject', () => {
  const result = execFileSync(tools.vision!.python, ['-I','-c',`
import sys, numpy as np
sys.dont_write_bytecode = True
sys.path.insert(0,sys.argv[1])
from portrait_matte import anchors, clean_rim, head, matte, usable_heads
from subject_masks import encode
a = np.zeros((216,384),bool)
a[14:70,100:146] = a[70:210,72:174] = True
b = np.roll(a,4,axis=1)
veto = np.zeros_like(a)
veto[32:45,120:125] = True
alpha = matte(a,b,veto,head(a,1),1)
assert alpha[24,120] == 255 and alpha[38,148] > 128
assert np.any((alpha>0) & (alpha<255))
assert not alpha[100:].any() and not alpha[veto].any() and not alpha[:,:70].any()
assert not matte(a,np.zeros_like(a),veto,head(a,1),1).any()
assert not matte(a,np.roll(b,80,axis=1),veto,head(a,1),1).any()
p = dict(mask=encode(a),box=[.1,.1,.5,.7])
q = dict(mask=encode(np.roll(a,80,axis=1)),box=[.3,.1,.5,.7])
assert usable_heads([dict(p,t=0)],1920,1080,25)
close = np.zeros_like(a)
close[:,92:282] = True
assert not usable_heads([dict(p,t=0,mask=encode(close))],1920,1080,25)
distant = np.zeros_like(a)
distant[160:171,180:186] = distant[171:208,170:196] = True
assert head(distant,1080*216/(1920*384)) is not None
assert not usable_heads([dict(p,t=i/8,mask=encode(distant)) for i in range(33)],1080,1920,25)
raised = np.zeros_like(a)
raised[60:109,155:195] = raised[109:210,133:217] = True
raised[10:125,105:117] = raised[113:125,105:143] = True
assert head(raised,1) is None
views = anchors({0:p,2:dict(q,cut=True),3:dict(box=None),4:p},1,25)
assert 3 not in views and views[2][0]-views[0][0] == 80 and views[4][0] == views[0][0]
blocked = np.zeros_like(a)
blocked[16:28,100:103] = True
veto[16:18,100:103] = True
ref = np.full((*a.shape,3),90,np.uint8)
patch = np.zeros((*a.shape,4),np.uint8)
alpha = matte(a,b,veto|blocked,head(a,1),1)
assert clean_rim(ref,ref,alpha,patch,a,b,blocked,veto)>0
assert not patch[veto].any() and not patch[~blocked].any() and not alpha[blocked].any()
# A large generated exclusion covers the old hairline. Only sample
# confirmed original backdrop, retaining every protected source pixel.
blocked[:,139:] = True
alpha = matte(a,b,veto|blocked,head(a,1),1)
patch.fill(0)
edited = ref.copy()
edited[32,143] = 255
clean_rim(ref,edited,alpha,patch,a,b & ~blocked,blocked,veto)
assert patch[33,143,3] and list(patch[33,143,:3]) == [90]*3
assert not patch[32,143,3] and not patch[veto].any()
print("ok")
`, join(tools.repoRoot,'packages/workbench/tools')], { encoding: 'utf8' });
  expect(result.trim()).toBe('ok');
});

it('[Batch 6d] passes clean sourceClip to track_edit.py only when captionErase is enabled and ref-clip-clean.mp4 is non-empty', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'wb-clean-track-'));
  try {
    mkdirSync(join(cwd, 'inputs'), { recursive: true });
    writeFileSync(join(cwd, 'inputs/ref-clip.mp4'), 'raw');
    const cleanPath = join(cwd, 'inputs/ref-clip-clean.mp4');
    const sent: Array<Record<string, unknown>> = [];
    const runner = async (_cmd: string, args: readonly string[]) => {
      sent.push(JSON.parse(args[2]!) as Record<string, unknown>);
      return { code: 0, stdout: JSON.stringify(track), stderr: '' };
    };
    const baseJob = {
      workDir: cwd,
      trimStartSec: 4,
      trimEndSec: 7,
      editTarget: 'person' as const,
      anchorStrategy: 'source_edit' as const,
      editBox: { assetId: 'src', atSec: 4.5, x: .14, y: .15, w: .25, h: .72 },
      assets: [{ id: 'src', role: 'ref_video' as const }],
    } as JobRecord;
    const enabledRecipe = createRecipeForPreset('portrait_swap');
    enabledRecipe.captionErase.enabled = true;
    const disabledRecipe = createRecipeForPreset('portrait_swap');
    disabledRecipe.captionErase.enabled = false;

    // Missing clean clip -> omit sourceClip (track_edit.py defaults to inputs/ref-clip.mp4)
    await trackSelection({ ...baseJob, recipe: enabledRecipe }, { ...tools, vision: { python: 'python', model: '' } }, runner, new AbortController().signal);
    expect(sent[0]).not.toHaveProperty('sourceClip');

    // Empty clean clip -> omit sourceClip
    writeFileSync(cleanPath, '');
    await trackSelection({ ...baseJob, recipe: enabledRecipe }, { ...tools, vision: { python: 'python', model: '' } }, runner, new AbortController().signal);
    expect(sent[1]).not.toHaveProperty('sourceClip');

    // Non-empty clean clip + captionErase disabled -> omit sourceClip
    writeFileSync(cleanPath, 'clean-bytes');
    await trackSelection({ ...baseJob, recipe: disabledRecipe }, { ...tools, vision: { python: 'python', model: '' } }, runner, new AbortController().signal);
    expect(sent[2]).not.toHaveProperty('sourceClip');

    // Non-empty clean clip + captionErase enabled -> send allowlisted clean sourceClip
    await trackSelection({ ...baseJob, recipe: enabledRecipe }, { ...tools, vision: { python: 'python', model: '' } }, runner, new AbortController().signal);
    expect(sent[3]?.sourceClip).toBe('inputs/ref-clip-clean.mp4');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

it('[Batch 8a] surfaces track_edit error=failed with sanitized detail instead of misreporting occlusion', async () => {
  const visionTools = { ...tools, vision: { python: 'python', model: '' } };
  const manualJob = {
    workDir: '.',
    trimStartSec: 0,
    trimEndSec: 3,
    editTarget: 'person' as const,
    anchorStrategy: 'source_edit' as const,
    editBox: { assetId: 'src', atSec: 0.5, x: .14, y: .15, w: .25, h: .72 },
    assets: [{ id: 'src', role: 'ref_video' as const }],
  } as JobRecord;
  const autoJob = { ...manualJob, editBox: undefined };
  const run = (job: JobRecord, payload: unknown, portraitEdit = false) =>
    trackSelection(job, visionTools, async () => ({ code: 0, stdout: JSON.stringify(payload), stderr: '' }),
      new AbortController().signal, portraitEdit);

  await expect(run(manualJob, { error: 'failed', detail: 'cv2 decode error' }))
    .rejects.toThrow('本地目标跟踪失败：cv2 decode error');
  await expect(run(manualJob, { error: 'failed', detail: 'cv2 decode error' }))
    .rejects.not.toThrow(/遮挡|重新框选/);
  await expect(run(autoJob, { error: 'failed', detail: 'RuntimeError:\n\tdecoder\u0000crashed\u007f' }, true))
    .rejects.toThrow('本地目标跟踪失败：RuntimeError: decoder crashed');

  const overlong = 'x'.repeat(300);
  await expect(run(manualJob, { error: 'failed', detail: overlong }))
    .rejects.toThrow(`本地目标跟踪失败：${'x'.repeat(240)}`);
  for (const emptyDetail of [undefined, '', '   \n\t\u0000  ', 123]) {
    await expect(run(manualJob, { error: 'failed', detail: emptyDetail }))
      .rejects.toThrow('本地目标跟踪失败，请检查原片是否可正常解码及本地视觉环境。');
  }
});

it('[Batch 8a] accepts validTrack when track_edit dropped the +1 phantom last frame and rejects corrupt/missing seeds', () => {
  // 24 fps clip reporting 49 frames (span 49/24) whose actual readable frames are 0..47.
  const fps24 = 24;
  const job24 = {
    trimStartSec: 0,
    trimEndSec: 49 / fps24,
    refVideoDurationSec: 49 / fps24,
    editTarget: 'person' as const,
    anchorStrategy: 'source_edit' as const,
    editBox: { assetId: 'src', atSec: 2.0, x: .1, y: .1, w: .2, h: .5 },
    assets: [{ id: 'src', role: 'ref_video' as const }],
  } as JobRecord;
  const frames48 = Array.from({ length: 48 }, (_, i) => ({
    t: Number((i / fps24).toFixed(6)),
    box: [.1, .1, .2, .5] as [number, number, number, number],
    others: [],
  }));
  const dropped24: EditTrack = { label: 0, fps: fps24, points: frames48 };
  expect(validTrack(dropped24, job24)).toBe(true);

  // Duplicate marks at 47/24 and 48/24 collapse onto the remapped last frame and must be rejected.
  expect(validTrack(
    { ...dropped24, points: frames48.map((p, i) => i === 47 ? { ...p, manual: true as const } : p) },
    { ...job24, editBox: { ...job24.editBox!, atSec: 47 / fps24, additional: [{ ...job24.editBox!, atSec: 2.0 }] } },
  )).toBe(false);

  // Missing seed box at the remapped last frame must still be rejected.
  expect(validTrack({ ...dropped24, points: frames48.map((p, i) => i === 47 ? { ...p, box: null } : p) }, job24)).toBe(false);

  // Missing 2 trailing frames (ending at frame 46) must NOT be treated as a +1 phantom drop.
  expect(validTrack({ ...dropped24, points: frames48.slice(0, 47) }, job24)).toBe(false);

  // Low-fps (4 fps) clip reporting 8 frames (span 2.0) with 7 actual frames (0..6): span - previous = 0.5 > max(0.26, 1.5/4).
  const job4 = {
    trimStartSec: 0,
    trimEndSec: 2.0,
    refVideoDurationSec: 2.0,
    editTarget: 'person' as const,
    anchorStrategy: 'source_edit' as const,
    editBox: { assetId: 'src', atSec: 1.75, x: .1, y: .1, w: .2, h: .5 },
    assets: [{ id: 'src', role: 'ref_video' as const }],
  } as JobRecord;
  const dropped4: EditTrack = {
    label: 0,
    fps: 4,
    points: Array.from({ length: 7 }, (_, i) => ({
      t: i / 4,
      box: [.1, .1, .2, .5] as [number, number, number, number],
      others: [],
    })),
  };
  expect(validTrack(dropped4, job4)).toBe(true);
  expect(validTrack({ ...dropped4, points: dropped4.points.slice(0, 6) }, job4)).toBe(false);
});
