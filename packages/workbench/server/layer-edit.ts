import { createHash } from 'node:crypto';
import { copyFile, link, lstat, mkdtemp, open, readFile, rm, type FileHandle } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MASK_HEIGHT as H, MASK_WIDTH as W } from '../shared/subject-mask.ts';
import type { EditBox, EditTrack, JobRecord } from '../shared/types.ts';
import { parseLastJsonObject } from './child-output.ts';
import { detectTools } from './config.ts';
import { sha256File } from './file-hash.ts';
import { muxEdit } from './instance-guard.ts';
import { selectedBox, validTrack } from './instance-track.ts';
import { defaultChildRunner } from './pipeline.ts';

type Mark = Omit<EditBox, 'assetId' | 'additional'> & { assetId?: string };
interface Layer {
  id: string;
  edited: string;
  sourceSha256: string;
  box: Mark & { additional?: Mark[] };
  track: EditTrack;
}
type Request = Omit<Parameters<typeof muxEdit>[0], 'edited' | 'track' | 'onLayer'> & {
  width: number; height: number; layers: Layer[];
};

async function verifyClock(req: Request, path: string) {
  // Average fps cannot identify a duplicated frame or a dropped presentation instant.
  const { frames, width, height, fps, ffmpeg, runner, options } = req;
  const probe = join(dirname(ffmpeg), process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe');
  const result = await runner(probe, ['-v','error','-select_streams','v:0','-show_frames','-show_entries',
    'frame=width,height,best_effort_timestamp_time','-of','json',path], options);
  options.signal?.throwIfAborted();
  const parsed = result.code === 0 ? parseLastJsonObject(result.stdout) : undefined;
  const rows = parsed && typeof parsed === 'object' ? (parsed as { frames?: unknown }).frames : undefined;
  if (!Array.isArray(rows) || rows.length !== frames || !rows.every((f, i) =>
    f.width === width && f.height === height && Math.abs(Number(f.best_effort_timestamp_time) - i/fps) <= .001))
    throw new Error('视频尺寸、帧数或时间轴与原片不符，请使用同一段固定帧率的裁切原片。');
}

async function snapshot(file: string, dest: string) {
  const stat = await lstat(file);
  if (!stat.isFile() || !stat.size) throw new Error('请提供本地原片和回片文件。');
  await copyFile(file, dest);
  return sha256File(dest);
}

interface Plane {
  file: string;
  mask: string;
  visibleFrames: number;
  visiblePixels: number;
}

// A pixel belongs to at most one layer, regardless of layer order. The underlying
// source wins every conflict, including collisions with reconstructed background.
async function separate(planes: Plane[], frames: number, signal?: AbortSignal) {
  const files: FileHandle[] = [];
  const size = W*H, owners = Buffer.alloc(size);
  const bytes = planes.map(() => Buffer.alloc(size));
  const invalid = new Error('图层贡献区域缺失或损坏。');
  let conflictFrames = 0, conflictPixels = 0;
  try {
    for (const p of planes) {
      const file = await open(p.mask,'r+');
      files.push(file);
      if ((await file.stat()).size !== frames*size) throw invalid;
    }
    for (let frame = 0; frame < frames; frame++) {
      signal?.throwIfAborted();
      const offset = frame*size;
      owners.fill(0);
      let overlaps = 0;
      for (const [i,file] of files.entries()) {
        const plane = bytes[i]!;
        if ((await file.read(plane,0,size,offset)).bytesRead !== size) throw invalid;
        for (let j = 0; j < size; j++) {
          if (!plane[j]) continue;
          if (plane[j] !== 255) throw invalid;
          if (owners[j] === 1) overlaps++;
          owners[j] = owners[j]! + 1;
        }
      }
      if (overlaps) conflictFrames++;
      conflictPixels += overlaps;
      for (const [i,p] of planes.entries()) {
        const plane = bytes[i]!;
        let visible = 0;
        for (let j = 0; j < size; j++) {
          if (owners[j]! > 1) plane[j] = 0;
          if (plane[j]) visible++;
        }
        if (visible) p.visibleFrames++;
        p.visiblePixels += visible;
        if (overlaps && (await files[i]!.write(plane,0,size,offset)).bytesWritten !== size) throw invalid;
      }
    }
  } finally {
    await Promise.all(files.map(f => f.close()));
  }
  if (planes.some(p => !p.visiblePixels)) throw new Error('有图层完全重叠或全程不可见，请分别框选独立主体。');
  return {conflictFrames, conflictPixels};
}

/** Local composition only. Each layer starts from the original, never another generated layer. */
export async function muxLayers(req: Request) {
  const { cwd, width, height, frames, fps, runner, options, tools, ffmpeg } = req;
  options.signal?.throwIfAborted();
  if (!Array.isArray(req.layers) || req.layers.length < 2 || req.layers.length > 8 ||
      !Number.isFinite(fps) || fps < 1 || fps > 120 || !Number.isInteger(frames) || frames < 3 || frames > fps*15+.5 ||
      ![width,height].every(n => Number.isInteger(n) && n > 0 && n <= 4096 && n%2 === 0))
    throw new Error('请提供 2 至 8 个主体图层和有效的原片尺寸、帧率、帧数。');
  // With nearest-neighbour downsampling a narrow support can entirely vanish.
  if (width < W || height < H) throw new Error(`输出尺寸不能小于图层遮罩 ${W}×${H}。`);
  const layers = structuredClone(req.layers);
  const out = resolve(cwd, req.out);
  if (await lstat(out).catch(e => { if (e.code !== 'ENOENT') throw e; })) throw new Error('输出文件已存在。');
  const dir = await mkdtemp(join(dirname(out),'.layers-'));
  try {
    const input = join(dir,'source.mp4'), sourceSha256 = await snapshot(resolve(cwd, req.input),input);
    const seen = new Set<string>();
    for (const layer of layers) {
      if (layer?.sourceSha256 !== sourceSha256) throw new Error('图层对应的裁切原片不同。');
      if (typeof layer.id !== 'string' || !layer.id.trim() || seen.has(layer.id)) throw new Error('图层标识缺失或重复。');
      seen.add(layer.id);
      // Track validation normally reads an absolute upload time. This input is already trimmed.
      const { additional, assetId = sourceSha256 } = layer.box;
      if (additional !== undefined && (!Array.isArray(additional) || !additional.length))
        throw new Error('附加框选轨迹格式错误。');
      const marks = additional?.map(mark => ({...mark, assetId:mark?.assetId ?? assetId}));
      const editBox: EditBox = { ...layer.box, assetId, ...{additional: marks} };
      const job = { trimStartSec:0, trimEndSec:frames/fps, anchorStrategy:'source_edit',
        assets:[{id:assetId,role:'ref_video'}], editTarget:layer.track?.label === 0 ? 'person' : 'object',
        editBox } as JobRecord;
      // Older validators strip unknown fields. Never silently drop an extra manual constraint.
      const normalized = selectedBox(editBox,job);
      if (!normalized || (additional && !('additional' in normalized)) ||
          layer.track?.fps !== fps || !validTrack(layer.track,job) ||
          new Set(layer.track.points.map(p => Math.round(p.t*fps))).size !== layer.track.points.length ||
          layer.track.points.some(p => (!additional && 'manual' in p) || Math.round(p.t*fps) >= frames || Math.abs(Math.round(p.t*fps)/fps-p.t) > 1e-6))
        throw new Error('框选轨迹与原片或选择时刻不符。');
    }
    await verifyClock(req,input);
    const planes = [];
    for (const [i,layer] of layers.entries()) {
      options.signal?.throwIfAborted();
      const edited = join(dir,`return-${i}.mp4`), file = join(dir,`layer-${i}.mp4`), mask = join(dir,`${i}.gray`);
      const editedSha256 = await snapshot(resolve(cwd,layer.edited),edited);
      const stats = await muxEdit({cwd:dir, input, edited, out:file, width, height, fps, frames, runner,
        options:{...options,cwd:dir}, tools, ffmpeg, track:layer.track, onLayer: path => copyFile(path,mask)});
      const trackSha256 = createHash('sha256').update(JSON.stringify([layer.box,layer.track])).digest('hex');
      planes.push({file,mask,id:layer.id,label:layer.track.label,editedSha256,trackSha256,
        adapted:stats?.adapted ?? 0, visibleFrames:0,visiblePixels:0});
    }
    const conflicts = await separate(planes,frames,options.signal);
    const resultPath = join(dir,'merged.mp4');
    const args = ['-n','-v','error','-i',input];
    // Equal nominal fps does not imply equal timestamps after container rounding.
    const clock = `setpts=PTS-STARTPTS,fps=${fps}`;
    const filters = [`[0:v]${clock},format=yuv444p[base0]`];
    for (const [i,p] of planes.entries()) {
      args.push('-i',p.file,'-f','rawvideo','-pixel_format','gray','-video_size',`${W}x${H}`,'-framerate',String(fps),'-i',p.mask);
      filters.push(`[${2*i+1}:v]${clock},format=yuv444p[edit${i}]`,
        `[${2*i+2}:v]scale=${width}:${height}:flags=neighbor,format=gray[alpha${i}]`,
        `[edit${i}][alpha${i}]alphamerge=shortest=1[layer${i}]`,
        `[base${i}][layer${i}]overlay=shortest=1:format=yuv444[base${i+1}]`);
    }
    const result = await runner(ffmpeg,[...args,'-filter_complex',filters.join(';'),'-map',`[base${planes.length}]`,
      '-map','0:a:0?','-c:a','copy','-t',String(frames/fps),'-c:v','libx264','-crf','16','-pix_fmt','yuv420p',resultPath],options);
    options.signal?.throwIfAborted();
    if (result.code !== 0) throw new Error('独立图层合成失败。');
    await verifyClock(req,resultPath);
    const receipt = {status:'needs_review' as const, sourceSha256, outputSha256:sha256File(resultPath), ...conflicts,
      layers:planes.map(({file: _file, mask, ...info}) => ({...info,coverageSha256:sha256File(mask)}))};
    options.signal?.throwIfAborted();
    await link(resultPath,out); // Atomic, and never clobbers an existing export.
    return receipt;
  } finally { await rm(dir,{recursive:true,force:true}); }
}

async function main(arg?: string) {
  if (arg === '--help' || !arg) {
    console.log(`用法  node --experimental-strip-types packages/workbench/server/layer-edit.ts layers.json
仅离线合成 2 至 8 组独立框选回片。需本机 ffmpeg 和 ffprobe。重叠处保留原片，合成后须人工复核。
JSON 字段  {input,out,width,height,fps,frames,layers:[{id,edited,sourceSha256,box,track},…]}
路径相对 JSON 文件。input 为同一裁切原片，out 为新 MP4，edited 为该主体的原始回片。
每组填写该任务裁切原片的 SHA-256、box {atSec,x,y,w,h}（裁切片内秒、归一化坐标）和 plan.editTrack。
原片宽高至少为 ${W}×${H}，每个图层的采样时刻必须对应不同帧。
标准输出为 JSON，含文件校验值和在 ${W}×${H} 遮罩上的重叠及各层可见帧数。`);
    return;
  }
  const cwd = dirname(resolve(arg));
  const {input,out,width,height,fps,frames,layers} = JSON.parse(await readFile(arg,'utf8'));
  const tools = detectTools(resolve(import.meta.dirname,'../../..'));
  console.log(JSON.stringify(await muxLayers({input,out,width,height,fps,frames,layers,cwd,
    tools,ffmpeg:tools.ffmpegBin,runner:defaultChildRunner,options:{cwd}})));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv[2]).catch(error => { console.error(error.message); process.exitCode = 1; });
}
