import { createHash } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { copyFile, link, lstat, mkdtemp, open, readFile, rm, type FileHandle } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MASK_HEIGHT as H, MASK_WIDTH as W } from '../shared/subject-mask.ts';
import type { ConflictPolicy } from '../shared/recipe.ts';
import type { EditBox, EditTrack, JobRecord, PortraitRisk } from '../shared/types.ts';
import { probeMediaSummary } from './audio-separation.ts';
import { parseLastJsonObject } from './child-output.ts';
import { detectTools } from './config.ts';
import { sha256File } from './file-hash.ts';
import { muxEdit } from './instance-guard.ts';
import { selectedBox, validTrack, validWindowTrack } from './instance-track.ts';
import { defaultChildRunner } from './pipeline.ts';

type Mark = Omit<EditBox, 'assetId' | 'additional'> & { assetId?: string };
interface Layer {
  id: string;
  edited: string;
  sourceSha256: string;
  box?: Mark & { additional?: Mark[] };
  track: EditTrack;
  zOrder?: number;
  portraitEdit?: boolean;
  /** Prefer this layer's own edited audio track when keepEditedAudio is enabled. */
  preferEditedAudio?: boolean;
}
type Request = Omit<Parameters<typeof muxEdit>[0], 'edited' | 'track' | 'onLayer' | 'onLayerDetail' | 'portraitEdit' | 'allowZeroAdapted'> & {
  width: number; height: number; layers: Layer[];
  conflictPolicy?: ConflictPolicy;
  softMatte?: boolean;
  prevalidatedWindow?: boolean;
  keepEditedAudio?: boolean;
  audioInputAbs?: string;
};

export async function verifyClock(
  req: Pick<Request, 'frames' | 'width' | 'height' | 'fps' | 'ffmpeg' | 'runner' | 'options'>,
  path: string,
) {
  // Average fps cannot identify a duplicated frame or a dropped presentation instant.
  const { frames, width, height, fps, ffmpeg, runner, options } = req;
  const probeName = process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe';
  let probe = probeName;
  if (/[\\/]/.test(ffmpeg)) {
    const siblingDir = !isAbsolute(ffmpeg) && options.cwd
      ? resolve(options.cwd, dirname(ffmpeg))
      : dirname(ffmpeg);
    const siblingProbe = join(siblingDir, probeName);
    if (statSync(siblingProbe, { throwIfNoEntry: false })?.isFile()) {
      probe = siblingProbe;
    }
  }
  const result = await runner(probe, ['-v','error','-select_streams','v:0','-show_frames','-show_entries',
    'frame=width,height,best_effort_timestamp_time','-of','json',path], options);
  options.signal?.throwIfAborted();
  const parsed = result.code === 0 ? parseLastJsonObject(result.stdout) : undefined;
  const rows = parsed && typeof parsed === 'object' ? (parsed as { frames?: unknown }).frames : undefined;
  if (!Array.isArray(rows) || rows.length !== frames || !rows.every((f, i) => {
    const rawTs = f && typeof f === 'object' ? (f as { best_effort_timestamp_time?: unknown }).best_effort_timestamp_time : undefined;
    const validTs = typeof rawTs === 'number' || (typeof rawTs === 'string' && rawTs.trim() !== '');
    return f && typeof f === 'object' && f.width === width && f.height === height && validTs && Math.abs(Number(rawTs) - i/fps) <= .001;
  }))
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
  matte?: string;
  matteFactor: 1 | 2;
  zOrder: number;
  preferEditedAudio?: boolean;
  risks?: PortraitRisk[];
  visibleFrames: number;
  visiblePixels: number;
}

/**
 * Resolves multi-layer ownership per frame.
 * - 'source_wins' (legacy default): underlying original wins every multi-layer overlap.
 * - 'z_order': layer with strictly higher zOrder keeps overlap pixels; ties fall back to source_wins.
 * When a layer carries a soft feathered matte (1x or 2x), unauthorized pixels are zeroed while
 * retaining smooth anti-aliased alpha edges on authorized pixels.
 */
async function separate(
  planes: Plane[],
  frames: number,
  conflictPolicy: ConflictPolicy = 'source_wins',
  signal?: AbortSignal,
) {
  const files: FileHandle[] = [];
  const matteFiles: Array<FileHandle | null> = [];
  const size = W * H;
  const owners = Buffer.alloc(size);
  const bestOwner = new Int16Array(size);
  const bestZ = new Float64Array(size);
  const tied = Buffer.alloc(size);
  const bytes = planes.map(() => Buffer.alloc(size));
  const matteBufs = planes.map((p) => (p.matte ? Buffer.alloc(size * p.matteFactor * p.matteFactor) : null));
  const invalid = new Error('图层贡献区域缺失或损坏。');
  let conflictFrames = 0;
  let conflictPixels = 0;
  const setMatteCell = (buf: Buffer, factor: 1 | 2, j: number, value: number) => {
    if (factor === 1) {
      buf[j] = value;
      return;
    }
    const y = Math.floor(j / W);
    const x = j - y * W;
    const dw = W * 2;
    const r0 = y * 2 * dw + x * 2;
    const r1 = (y * 2 + 1) * dw + x * 2;
    buf[r0] = value;
    buf[r0 + 1] = value;
    buf[r1] = value;
    buf[r1 + 1] = value;
  };
  const matteCellOpaque = (buf: Buffer, factor: 1 | 2, j: number): boolean => {
    if (factor === 1) return buf[j] === 255;
    const y = Math.floor(j / W);
    const x = j - y * W;
    const dw = W * 2;
    const r0 = y * 2 * dw + x * 2;
    const r1 = (y * 2 + 1) * dw + x * 2;
    return buf[r0] === 255 && buf[r0 + 1] === 255 && buf[r1] === 255 && buf[r1 + 1] === 255;
  };
  try {
    for (const p of planes) {
      const file = await open(p.mask, 'r+');
      files.push(file);
      if ((await file.stat()).size !== frames * size) throw invalid;
      if (p.matte) {
        const mf = await open(p.matte, 'r+');
        matteFiles.push(mf);
        const expected = frames * size * p.matteFactor * p.matteFactor;
        if ((await mf.stat()).size !== expected) throw invalid;
      } else {
        matteFiles.push(null);
      }
    }
    for (let frame = 0; frame < frames; frame++) {
      signal?.throwIfAborted();
      const offset = frame * size;
      owners.fill(0);
      bestOwner.fill(-1);
      bestZ.fill(-Infinity);
      tied.fill(0);
      let overlaps = 0;
      for (const [i, file] of files.entries()) {
        const plane = bytes[i]!;
        const z = planes[i]!.zOrder;
        if ((await file.read(plane, 0, size, offset)).bytesRead !== size) throw invalid;
        const mf = matteFiles[i];
        const mbuf = matteBufs[i];
        if (mf && mbuf) {
          const mSize = size * planes[i]!.matteFactor * planes[i]!.matteFactor;
          if ((await mf.read(mbuf, 0, mSize, frame * mSize)).bytesRead !== mSize) throw invalid;
        }
        for (let j = 0; j < size; j++) {
          if (!plane[j]) continue;
          if (plane[j] !== 255) throw invalid;
          if (owners[j] === 1) overlaps++;
          owners[j] = owners[j]! + 1;
          if (bestOwner[j] === -1 || z > bestZ[j]!) {
            bestOwner[j] = i;
            bestZ[j] = z;
            tied[j] = 0;
          } else if (z === bestZ[j]!) {
            tied[j] = 1;
          }
        }
      }
      if (overlaps) conflictFrames++;
      conflictPixels += overlaps;
      for (const [i, p] of planes.entries()) {
        const plane = bytes[i]!;
        const mf = matteFiles[i];
        const mbuf = matteBufs[i];
        let visible = 0;
        let maskModified = false;
        let matteModified = false;
        for (let j = 0; j < size; j++) {
          if (owners[j] === 1 && plane[j] === 255) {
            // Non-overlapping region: layer-i.mp4 already bakes 2x soft blend + repair.bgra over original,
            // so transferring at alpha=255 prevents double-alpha attenuation (a^2) and preserves all repairs.
            if (mbuf) {
              setMatteCell(mbuf, p.matteFactor, j, 255);
              matteModified = true;
            }
          } else if (owners[j]! > 1) {
            const isStrictWinner =
              conflictPolicy === 'z_order' && bestOwner[j] === i && tied[j] === 0;
            if (!isStrictWinner && plane[j] !== 0) {
              // If higher-z foreground winner has a semi-transparent feathered rim here, keep the
              // underlying layer authorized so the foreground blends over it rather than leaking raw source.
              const winnerIdx = bestOwner[j]!;
              const winnerMatte = winnerIdx >= 0 ? matteBufs[winnerIdx] : null;
              const winnerFeathered =
                conflictPolicy === 'z_order' &&
                tied[j] === 0 &&
                winnerIdx >= 0 &&
                winnerMatte != null &&
                !matteCellOpaque(winnerMatte, planes[winnerIdx]!.matteFactor, j);
              if (winnerFeathered) {
                if (mbuf) {
                  setMatteCell(mbuf, p.matteFactor, j, 255);
                  matteModified = true;
                }
              } else {
                plane[j] = 0;
                maskModified = true;
                if (mbuf) {
                  setMatteCell(mbuf, p.matteFactor, j, 0);
                  matteModified = true;
                }
              }
            }
          } else if (!plane[j] && mbuf) {
            setMatteCell(mbuf, p.matteFactor, j, 0);
            matteModified = true;
          }
          if (plane[j]) visible++;
        }
        if (visible) p.visibleFrames++;
        p.visiblePixels += visible;
        if (maskModified && (await files[i]!.write(plane, 0, size, offset)).bytesWritten !== size) {
          throw invalid;
        }
        if (mf && mbuf && matteModified) {
          const mSize = size * p.matteFactor * p.matteFactor;
          if ((await mf.write(mbuf, 0, mSize, frame * mSize)).bytesWritten !== mSize) throw invalid;
        }
      }
    }
  } finally {
    await Promise.all([
      ...files.map((f) => f.close()),
      ...matteFiles.filter((f): f is FileHandle => f !== null).map((f) => f.close()),
    ]);
  }
  if (planes.some((p) => !p.visiblePixels)) throw new Error('有图层完全重叠或全程不可见，请分别框选独立主体。');
  return { conflictFrames, conflictPixels };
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
      if (req.prevalidatedWindow) {
        if (layer.track?.fps !== fps || !validWindowTrack(layer.track, { frames, fps })) {
          throw new Error('框选轨迹与原片或选择时刻不符。');
        }
      } else {
        // Track validation normally reads an absolute upload time. This input is already trimmed.
        if (!layer.box) throw new Error('框选轨迹与原片或选择时刻不符。');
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
    }
    await verifyClock(req,input);
    const conflictPolicy: ConflictPolicy = req.conflictPolicy ?? 'source_wins';
    const useSoftMatte = Boolean(req.softMatte || layers.some((l) => l.portraitEdit));
    const planes = [];
    const skippedLayers: Array<{
      id: string;
      label: number;
      editedSha256: string;
      trackSha256: string;
      zOrder: number;
      adapted: number;
      visibleFrames: number;
      visiblePixels: number;
      coverageSha256: string;
      risks?: PortraitRisk[];
    }> = [];
    for (const [i,layer] of layers.entries()) {
      options.signal?.throwIfAborted();
      const edited = join(dir,`return-${i}.mp4`), file = join(dir,`layer-${i}.mp4`), mask = join(dir,`${i}.gray`);
      const mattePath = join(dir, `${i}.matte.gray`);
      let matteFactor: 1 | 2 = 1;
      let hasMatte = false;
      const editedSha256 = await snapshot(resolve(cwd,layer.edited),edited);
      const stats = await muxEdit({
        cwd: dir, input, edited, out: file, width, height, fps, frames, runner,
        options: { ...options, cwd: dir }, tools, ffmpeg, track: layer.track,
        portraitEdit: layer.portraitEdit,
        keepEditedAudio: Boolean(req.keepEditedAudio && layer.preferEditedAudio),
        audioInputAbs: req.audioInputAbs,
        allowZeroAdapted: Boolean(req.prevalidatedWindow),
        ...(useSoftMatte
          ? {
              onLayerDetail: async (payload) => {
                await copyFile(payload.coverage, mask);
                await copyFile(payload.matte, mattePath);
                matteFactor = payload.matteFactor;
                hasMatte = true;
              },
            }
          : { onLayer: (path) => copyFile(path, mask) }),
      });
      const trackSha256 = createHash('sha256').update(JSON.stringify([layer.box ?? null,layer.track])).digest('hex');
      if (req.prevalidatedWindow && layer.portraitEdit && !stats?.adapted) {
        // Excluded from separate()/overlay so turned-back portrait never steals ownership
        // from sibling edited layers or throws visiblePixels === 0.
        skippedLayers.push({
          id: layer.id,
          label: layer.track.label,
          editedSha256,
          trackSha256,
          zOrder: typeof layer.zOrder === 'number' && Number.isFinite(layer.zOrder) ? layer.zOrder : 0,
          adapted: 0,
          visibleFrames: 0,
          visiblePixels: 0,
          coverageSha256: sourceSha256,
        });
        continue;
      }
      planes.push({
        file, mask,
        ...(hasMatte ? { matte: mattePath } : {}),
        matteFactor,
        zOrder: typeof layer.zOrder === 'number' && Number.isFinite(layer.zOrder) ? layer.zOrder : 0,
        preferEditedAudio: Boolean(layer.preferEditedAudio),
        ...(stats?.risks?.length ? { risks: stats.risks } : {}),
        id: layer.id, label: layer.track.label, editedSha256, trackSha256,
        adapted: stats?.adapted ?? 0, visibleFrames: 0, visiblePixels: 0,
      });
    }
    if (planes.length === 0) {
      // Every layer fell back to original source on this window; emit original input verbatim.
      await verifyClock(req, input);
      const receipt = {
        status: 'needs_review' as const,
        conflictPolicy,
        sourceSha256,
        outputSha256: sourceSha256,
        conflictFrames: 0,
        conflictPixels: 0,
        layers: skippedLayers,
      };
      options.signal?.throwIfAborted();
      await link(input, out);
      return receipt;
    }
    const conflicts = planes.length >= 2
      ? await separate(planes, frames, conflictPolicy, options.signal)
      : { conflictFrames: 0, conflictPixels: 0 };
    if (planes.length === 1) {
      // Single surviving active plane (other portrait layer(s) fell back to original source).
      const onlyPlane = planes[0]!;
      onlyPlane.visibleFrames = frames;
      onlyPlane.visiblePixels = W * H;
      await verifyClock(req, onlyPlane.file);
      const receipt = {
        status: 'needs_review' as const,
        conflictPolicy,
        sourceSha256,
        outputSha256: sha256File(onlyPlane.file),
        ...conflicts,
        layers: [
          ...planes.map(({ file: _file, mask, matte: _matte, ...info }) => ({ ...info, coverageSha256: sha256File(mask) })),
          ...skippedLayers,
        ],
      };
      options.signal?.throwIfAborted();
      await link(onlyPlane.file, out);
      return receipt;
    }
    // Composite in ascending zOrder so higher-z foreground layers naturally paint over lower-z layers.
    const orderedPlanes = conflictPolicy === 'z_order'
      ? [...planes].sort((a, b) => a.zOrder - b.zOrder)
      : planes;
    const resultPath = join(dir,'merged.mp4');
    const args = ['-n','-v','error','-i',input];
    // Equal nominal fps does not imply equal timestamps after container rounding.
    const clock = `setpts=PTS-STARTPTS,fps=${fps}`;
    const filters = [`[0:v]${clock},format=yuv444p[base0]`];
    const explicitAudioAbs = req.audioInputAbs && existsSync(req.audioInputAbs) ? req.audioInputAbs : undefined;
    let nextInputIdx = 1;
    const planeInputIndices: number[] = [];
    for (const [i, p] of orderedPlanes.entries()) {
      const editIdx = nextInputIdx++;
      planeInputIndices.push(editIdx);
      args.push('-i', p.file);
      if (p.matte) {
        const softIdx = nextInputIdx++;
        const hardIdx = nextInputIdx++;
        const alphaW = W * p.matteFactor;
        const alphaH = H * p.matteFactor;
        args.push(
          '-f', 'rawvideo', '-pixel_format', 'gray', '-video_size', `${alphaW}x${alphaH}`, '-framerate', String(fps), '-i', p.matte,
          '-f', 'rawvideo', '-pixel_format', 'gray', '-video_size', `${W}x${H}`, '-framerate', String(fps), '-i', p.mask,
        );
        // Clip bilinear feathered matte against nearest-neighbor authorized ownership mask (min/darken) to prevent spill.
        filters.push(
          `[${editIdx}:v]${clock},format=yuv444p[edit${i}]`,
          `[${softIdx}:v]scale=${width}:${height}:flags=bilinear,format=gray[soft${i}]`,
          `[${hardIdx}:v]scale=${width}:${height}:flags=neighbor,format=gray[hard${i}]`,
          `[soft${i}][hard${i}]blend=all_mode=darken[alpha${i}]`,
          `[edit${i}][alpha${i}]alphamerge=shortest=1[layer${i}]`,
          `[base${i}][layer${i}]overlay=shortest=1:format=yuv444[base${i + 1}]`,
        );
      } else {
        const maskIdx = nextInputIdx++;
        args.push('-f', 'rawvideo', '-pixel_format', 'gray', '-video_size', `${W}x${H}`, '-framerate', String(fps), '-i', p.mask);
        filters.push(
          `[${editIdx}:v]${clock},format=yuv444p[edit${i}]`,
          `[${maskIdx}:v]scale=${width}:${height}:flags=neighbor,format=gray[alpha${i}]`,
          `[edit${i}][alpha${i}]alphamerge=shortest=1[layer${i}]`,
          `[base${i}][layer${i}]overlay=shortest=1:format=yuv444[base${i + 1}]`,
        );
      }
    }
    // Prefer an audio-owning (person) plane's edited audio track over explicitAudioAbs fallback,
    // never hardcoding index 1 (which under z_order may be a silent object layer).
    let mergeAudioInputArgs: string[] = [];
    let mergeAudioMapArgs = ['-map', '0:a:0?'];
    let mergeAudioCodecArgs = ['-c:a', 'copy'];
    if (req.keepEditedAudio) {
      let chosenPlaneIdx = -1;
      const candidateOrder = explicitAudioAbs
        ? orderedPlanes.map((p, i) => ({ p, i })).filter(({ p }) => p.preferEditedAudio)
        : [
            ...orderedPlanes.map((p, i) => ({ p, i })).filter(({ p }) => p.preferEditedAudio),
            ...orderedPlanes.map((p, i) => ({ p, i })).filter(({ p }) => !p.preferEditedAudio),
          ];
      for (const { p, i } of candidateOrder) {
        const probe = await probeMediaSummary(p.file, ffmpeg, runner, options);
        if (probe.ok && probe.hasAudio) {
          chosenPlaneIdx = planeInputIndices[i]!;
          break;
        }
      }
      if (chosenPlaneIdx > 0) {
        mergeAudioMapArgs = ['-map', `${chosenPlaneIdx}:a:0`];
        mergeAudioCodecArgs = ['-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2'];
      } else if (explicitAudioAbs) {
        const extIdx = nextInputIdx++;
        mergeAudioInputArgs = ['-i', explicitAudioAbs];
        mergeAudioMapArgs = ['-map', `${extIdx}:a:0`];
        mergeAudioCodecArgs = ['-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2'];
      } else {
        mergeAudioMapArgs = [];
        mergeAudioCodecArgs = ['-an'];
      }
    } else if (explicitAudioAbs) {
      const extIdx = nextInputIdx++;
      mergeAudioInputArgs = ['-i', explicitAudioAbs];
      mergeAudioMapArgs = ['-map', `${extIdx}:a:0`];
      mergeAudioCodecArgs = ['-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2'];
    }
    const result = await runner(ffmpeg,[...args,...mergeAudioInputArgs,'-filter_complex',filters.join(';'),'-map',`[base${orderedPlanes.length}]`,
      ...mergeAudioMapArgs,...mergeAudioCodecArgs,'-t',String(frames/fps),'-c:v','libx264','-crf','16','-pix_fmt','yuv420p',resultPath],options);
    options.signal?.throwIfAborted();
    if (result.code !== 0) throw new Error('独立图层合成失败。');
    await verifyClock(req,resultPath);
    const receipt = {status:'needs_review' as const, conflictPolicy, sourceSha256, outputSha256:sha256File(resultPath), ...conflicts,
      layers:[
        ...planes.map(({file: _file, mask, matte: _matte, ...info}) => ({...info,coverageSha256:sha256File(mask)})),
        ...skippedLayers,
      ]};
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
