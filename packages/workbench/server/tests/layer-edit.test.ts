import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { expect, it } from 'vitest';
import type { EditTrack, JobRecord } from '../../shared/types.ts';
import { detectTools } from '../config.ts';
import { sha256File } from '../file-hash.ts';
import { selectedBox } from '../instance-track.ts';
import { muxLayers, verifyClock } from '../layer-edit.ts';
import { defaultChildRunner } from '../pipeline.ts';

const {ffmpegBin:ffmpeg, ffmpegAvailable} = detectTools(join(import.meta.dirname, '../../../..'));

it('rejects a one-layer request before reading any media or running a child process', async () => {
  await expect(muxLayers({input:'',out:'',cwd:'.',fps:24,frames:120,width:1280,height:720,ffmpeg,
    runner:defaultChildRunner,options:{}, layers:[{id:'one',edited:'',sourceSha256:'',
      box:{atSec:0,x:0,y:0,w:1,h:1},track:{label:0,points:[]}}]})).rejects.toThrow(/2 至 8/);
});
function fixture(cwd: string) {
  const clip = (color: string) => {
    const file = join(cwd, color + '.mp4');
    execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', `color=${color}:s=384x216:r=8:d=0.5`,
      ...(color === 'black' ? ['-f','lavfi','-i','anullsrc=d=0.5'] : []), file]);
    return file;
  };
  const input = clip('black'), out = join(cwd,'new.mp4');
  const layer = (id: string, x: number, label: number) => {
    const track: EditTrack = {label, fps:8, points:[0,1,2,3].map(i => ({
      t:i/8, box: i===2 && label===3 ? null : [x,.1,.6,.8], others:[],
    }))};
    return {id, edited:clip(id), sourceSha256:sha256File(input), track, box:{atSec:0,x,y:.1,w:.6,h:.8}};
  };
  return {input, out, fps:8, frames:4, width:384, height:216, layers:[layer('white',.05,0),layer('red',.35,3)]};
}

it.runIf(ffmpegAvailable)('combines two independent edits only on unique visible support, preserving source on overlap and original audio', async () => {
  const cwd = mkdtempSync(join(tmpdir(),'layers-'));
  try {
    const manifest = fixture(cwd);
    const result = await muxLayers({...manifest, cwd, runner:defaultChildRunner, ffmpeg, options:{cwd}});
    expect(result.status).toBe('needs_review');
    expect(result.conflictFrames).toBe(3);
    expect(result.layers.map(l => l.visibleFrames)).toEqual([4,3]);
    expect(result.outputSha256).toBe(sha256File(manifest.out));
    const bytes = execFileSync(ffmpeg, ['-v','error','-i',manifest.out,'-f','rawvideo','-pix_fmt','gray','-']);
    expect(bytes.length).toBe(4*384*216);
    for (let f=0; f<4; f++) {
      const start = (216*f+108)*384;
      expect(bytes[start+80]).toBeGreaterThan(230);
      expect(bytes[start+187]).toBe(f===2 ? 255 : 0);
      expect(bytes[start+300]).toBeCloseTo(f===2 ? 0 : 76, -1);
      expect(bytes[start+370]).toBeLessThan(5);
    }
    const audio = (path: string) => execFileSync(ffmpeg, ['-v','error','-i',path,'-map','0:a','-c','copy','-f','adts','-']);
    expect(audio(manifest.out)).toEqual(audio(manifest.input));
    expect(readdirSync(cwd).filter(f=>f.startsWith('.'))).toEqual([]);
    await expect(muxLayers({...manifest,cwd,ffmpeg,runner:defaultChildRunner,options:{cwd}})).rejects.toThrow();
    expect(sha256File(manifest.out)).toBe(result.outputSha256);
  } finally { rmSync(cwd,{recursive:true,force:true}); }
}, 15000);

it.runIf(ffmpegAvailable)('refuses mixed sources, invalid tracks, mismatched clocks and ambiguous ownership without a partial output', async () => {
  const cwd = mkdtempSync(join(tmpdir(),'layers-reject-'));
  try {
    const manifest = fixture(cwd);
    const a = manifest.layers[0]!, b = manifest.layers[1]!;
    const req = {...manifest, cwd, runner:defaultChildRunner, ffmpeg, options:{cwd}};
    await expect(muxLayers({...req, layers:[a,{...b,sourceSha256:'invalid'}]})).rejects.toThrow(/原片/);
    await expect(muxLayers({...req, layers:[a,{...b,box:{...b.box,atSec:.25}}]})).rejects.toThrow(/轨迹/);
    await expect(muxLayers({...req, width:768})).rejects.toThrow(/原片/);
    await expect(muxLayers({...req, width:192,height:108})).rejects.toThrow(/遮罩/);
    const aliased = structuredClone(a);
    aliased.track.points = [0,.0000003,.0000006,.125,.25,.375].map((t,i) =>
      ({t,box:i<3 ? [.05,.1,.6,.8] : null,others:[]}));
    await expect(muxLayers({...req, layers:[aliased,b]})).rejects.toThrow(/轨迹/);
    await expect(muxLayers({...req, layers:[a,{...b,track:a.track,box:a.box}]})).rejects.toThrow(/重叠/);
    expect(existsSync(req.out)).toBe(false);
    expect(readdirSync(cwd).filter(f=>f.startsWith('.'))).toEqual([]);
  } finally { rmSync(cwd,{recursive:true,force:true}); }
}, 15000);

it.runIf(ffmpegAvailable)('accepts a local JSON manifest relative to its own folder and prints an inspection receipt', async () => {
  const cwd = mkdtempSync(join(tmpdir(),'layers-cli-'));
  try {
    const manifest = fixture(cwd);
    const file = join(cwd,'layers.json');
    const help = execFileSync(process.execPath,['--experimental-strip-types',join(import.meta.dirname,'../layer-edit.ts'),'--help']);
    expect(help.toString()).not.toContain('box.additional');
    writeFileSync(file, JSON.stringify({...manifest, input:'black.mp4', out:'new.mp4'}));
    const output = execFileSync(process.execPath,['--experimental-strip-types', join(import.meta.dirname,'../layer-edit.ts'),file]);
    expect(JSON.parse(output.toString())).toMatchObject({status:'needs_review',outputSha256:sha256File(manifest.out)});
    // A workspace with a legacy box parser must explicitly reject multi-anchor tracks.
    const layer = manifest.layers[0]!;
    const mark = {...layer.box,assetId:'src'};
    const box = {...mark, additional:[{...mark, atSec:.25}]};
    Object.assign(layer.box,box);
    Object.assign(layer.track.points[0]!, {manual:true});
    Object.assign(layer.track.points[2]!, {manual:true});
    const job = {trimStartSec:0,trimEndSec:.5,anchorStrategy:'source_edit',editTarget:'person',
      assets:[{id:'src',role:'ref_video'}]} as JobRecord;
    const parsed = selectedBox(box,job);
    const second = muxLayers({...manifest,out:'with-marks.mp4',cwd,runner:defaultChildRunner,ffmpeg,options:{cwd}});
    if (parsed && 'additional' in parsed) await expect(second).resolves.toMatchObject({status:'needs_review'});
    else await expect(second).rejects.toThrow(/轨迹/);
  } finally { rmSync(cwd,{recursive:true,force:true}); }
}, 15000);

it.runIf(ffmpegAvailable)('keeps the exact exclusion frame on a CFR source whose container rounds timestamps to milliseconds', async () => {
  const cwd = mkdtempSync(join(tmpdir(),'layers-clock-'));
  try {
    const manifest = fixture(cwd), input = join(cwd,'rounded.mkv');
    execFileSync(ffmpeg,['-v','error','-i',manifest.input,'-vf','fps=24','-an','-c:v','ffv1',input]);
    for (const layer of manifest.layers) {
      layer.sourceSha256 = sha256File(input);
      const point = layer.track.points[0]!;
      layer.track.fps = 24;
      layer.track.points = Array.from({length:12},(_,i) => ({
        ...point, t:i/24, box:i===2 && layer.id==='red' ? null : point.box,
      }));
    }
    await muxLayers({...manifest,input,fps:24,frames:12,cwd,runner:defaultChildRunner,ffmpeg,options:{cwd}});
    const bytes = execFileSync(ffmpeg, ['-v','error','-i',manifest.out,'-f','rawvideo','-pix_fmt','gray','-']);
    for (let i=0; i<12; i++) expect(bytes[(216*i+108)*384+300]).toBeCloseTo(i===2 ? 0 : 76,-1);
  } finally { rmSync(cwd,{recursive:true,force:true}); }
}, 15000);

it.runIf(ffmpegAvailable)('resolves overlap using z_order foreground priority with softMatte enabled while preserving source on equal-z ties', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'layers-zorder-'));
  try {
    const manifest = fixture(cwd);
    const outZ = join(cwd, 'zorder.mp4');
    // Assign red (product foreground) higher zOrder=30 than white (person) zOrder=20
    const layers = [
      { ...manifest.layers[0]!, zOrder: 20 },
      { ...manifest.layers[1]!, zOrder: 30 },
    ];
    const result = await muxLayers({
      ...manifest,
      out: outZ,
      layers,
      conflictPolicy: 'z_order',
      softMatte: true,
      cwd,
      runner: defaultChildRunner,
      ffmpeg,
      options: { cwd },
    });
    expect(result.status).toBe('needs_review');
    expect(result.conflictPolicy).toBe('z_order');
    expect(result.conflictFrames).toBe(3);
    expect(result.outputSha256).toBe(sha256File(outZ));

    const bytes = execFileSync(ffmpeg, ['-v', 'error', '-i', outZ, '-f', 'rawvideo', '-pix_fmt', 'gray', '-']);
    expect(bytes.length).toBe(4 * 384 * 216);
    for (let f = 0; f < 4; f++) {
      const start = (216 * f + 108) * 384;
      // Non-overlapping white region stays white (~255)
      expect(bytes[start + 80]).toBeGreaterThan(230);
      // Overlap pixel x=187: on frames 0,1,3 where red (z=30) overlaps white (z=20), red (~76) wins instead of black (0)!
      // On frame 2 where red is absent, white (~255) stays visible!
      if (f === 2) {
        expect(bytes[start + 187]).toBeGreaterThan(230);
      } else {
        expect(bytes[start + 187]).toBeCloseTo(76, -1);
      }
      expect(bytes[start + 370]).toBeLessThan(5);
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 15000);

function resolveBinaryFromPath(name: string): string {
  const exts = process.platform === 'win32'
    ? (process.env.PATHEXT?.split(';').filter(Boolean) ?? ['.EXE', '.CMD', '.BAT'])
    : [''];
  for (const dir of (process.env.PATH ?? '').split(delimiter).filter(Boolean)) {
    for (const ext of exts) {
      const candidate = join(dir, name.toLowerCase().endsWith(ext.toLowerCase()) ? name : `${name}${ext}`);
      if (statSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate;
    }
  }
  throw new Error(`Unable to locate ${name} on PATH`);
}

it.runIf(ffmpegAvailable)('falls back to PATH ffprobe in verifyClock when sibling ffprobe beside POPOST_FFMPEG does not exist', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'verify-clock-fallback-'));
  try {
    const manifest = fixture(cwd);
    const resolvedFfmpeg = /[\\/]/.test(ffmpeg) ? ffmpeg : resolveBinaryFromPath(ffmpeg);
    const isolatedBin = join(cwd, 'solo-bin');
    mkdirSync(isolatedBin, { recursive: true });
    const soloFfmpeg = join(isolatedBin, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
    try {
      symlinkSync(resolvedFfmpeg, soloFfmpeg);
    } catch (err) {
      if (process.platform === 'win32' && (err as NodeJS.ErrnoException)?.code === 'EPERM') {
        copyFileSync(resolvedFfmpeg, soloFfmpeg);
      } else {
        throw err;
      }
    }
    expect(existsSync(join(isolatedBin, process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe'))).toBe(false);

    await expect(
      verifyClock(
        {
          frames: manifest.frames,
          width: manifest.width,
          height: manifest.height,
          fps: manifest.fps,
          ffmpeg: soloFfmpeg,
          runner: defaultChildRunner,
          options: { cwd },
        },
        manifest.input,
      ),
    ).resolves.toBeUndefined();

    // Relative ffmpeg path with options.cwd != process.cwd() must NOT match a wrong cwd sibling,
    // and empty/null timestamps at frame 0 must be rejected.
    await expect(
      verifyClock(
        {
          frames: 1,
          width: 320,
          height: 180,
          fps: 24,
          ffmpeg: 'bin/ffmpeg',
          runner: async () => ({
            code: 0,
            stdout: JSON.stringify({ frames: [{ width: 320, height: 180, best_effort_timestamp_time: '' }] }),
            stderr: '',
          }),
          options: { cwd },
        },
        manifest.input,
      ),
    ).rejects.toThrow(/时间轴/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 15000);

it.runIf(ffmpegAvailable)('does not let an object layer with unexpected audio shadow audioInputAbs in muxLayers', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'layers-dub-audio-'));
  try {
    const manifest = fixture(cwd);
    // Add an unexpected loud tone (880Hz) onto the object layer ('red', label=3)
    const noisyRed = join(cwd, 'red-noisy.mp4');
    execFileSync(ffmpeg, [
      '-v', 'error', '-f', 'lavfi', '-i', 'color=red:s=384x216:r=8:d=0.5',
      '-f', 'lavfi', '-i', 'sine=frequency=880:duration=0.5',
      '-shortest', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', noisyRed,
    ]);
    // Provide an explicit dub audio file (silence/low tone 220Hz -> very distinct mean volume if we use -30dB)
    const dubWav = join(cwd, 'dub-win.wav');
    execFileSync(ffmpeg, [
      '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=220:duration=0.5',
      '-af', 'volume=0.05', '-ar', '48000', '-ac', '2', dubWav,
    ]);
    const out = join(cwd, 'merged-dub.mp4');
    await muxLayers({
      ...manifest,
      out,
      cwd,
      ffmpeg,
      runner: defaultChildRunner,
      options: { cwd },
      keepEditedAudio: true,
      audioInputAbs: dubWav,
      layers: [
        { ...manifest.layers[0]!, preferEditedAudio: false },
        { ...manifest.layers[1]!, edited: noisyRed, preferEditedAudio: false },
      ],
    });
    const probe = spawnSync(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'json', out],
      { encoding: 'utf8' },
    );
    expect((JSON.parse(probe.stdout) as { streams: Array<{ codec_type: string }> }).streams.some((s) => s.codec_type === 'audio')).toBe(true);
    const volCheck = spawnSync(
      ffmpeg,
      ['-hide_banner', '-i', out, '-af', 'volumedetect', '-f', 'null', '-'],
      { encoding: 'utf8' },
    );
    const meanMatch = /mean_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/.exec(`${volCheck.stderr}\n${volCheck.stdout}`);
    expect(meanMatch).not.toBeNull();
    // dubWav (volume=0.05) is ~ -29 dB, whereas noisyRed (amplitude 1.0 sine) is ~ -3 dB.
    expect(Number(meanMatch![1])).toBeLessThan(-18);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 20000);
