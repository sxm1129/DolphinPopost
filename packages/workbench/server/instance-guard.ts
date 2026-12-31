import { mkdtemp, open, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import { trackAt, type EditTrack, type PortraitRisk } from '../shared/types.ts';
import { MASK_WIDTH as W, MASK_HEIGHT as H, pixelMaskAt } from '../shared/subject-mask.ts';
import { probeMediaSummary } from './audio-separation.ts';
import type { ChildRunner, ChildRunOptions } from './pipeline.ts';
import type { ResolvedToolPaths } from './config.ts';

// A small alpha plane on the exact output clock. The generated video is
// untrusted outside the tracked area, including other people inside the box.
function alpha(track: EditTrack, t: number) {
  const bytes = Buffer.alloc(W * H);
  if (track.segmentation) {
    const mask = pixelMaskAt(track, t);
    if (mask) bytes.set(mask);
    return bytes;
  }
  const point = trackAt(track, t);
  if (!point?.box) return bytes;
  const [x,y,w,h] = point.box;
  const l = Math.ceil(x*W), r = Math.floor((x+w)*W), top = Math.ceil(y*H), b = Math.floor((y+h)*H);
  if (point.others.some(([u,v,a,d]) => u*W <= l && (u+a)*W >= r && v*H <= top && (v+d)*H >= b)) return bytes;
  const feather = Math.min(5, Math.max(1, Math.min(r-l, b-top) / 10));
  for (let j = top; j < b; j++) {
    for (let i = l; i < r; i++) {
      bytes[j*W+i] = Math.round(255 * Math.min(1, Math.min(i-l, r-1-i, j-top, b-1-j) / feather));
    }
  }
  for (const [u,v,a,d] of point.others) {
    const start = Math.max(0, Math.floor(u*W)-1), end = Math.min(W, Math.ceil((u+a)*W)+1);
    for (let j = Math.max(top, Math.floor(v*H)-1); j < Math.min(b, Math.ceil((v+d)*H)+1); j++) {
      bytes.fill(0, j*W+start, j*W+end);
    }
  }
  return bytes;
}

export function hasEditablePixels(track: EditTrack, fps: number, frames: number) {
  if (!Number.isFinite(fps) || fps < 1 || fps > 120 || !Number.isSafeInteger(frames) || frames > 60 * fps + 1) return false;
  for (let i = 0; i < frames; i++) {
    if (alpha(track, i / fps).some(byte => byte !== 0)) return true;
  }
  return false;
}

interface LayerDetailPayload {
  coverage: string;
  matte: string;
  matteFactor: 1 | 2;
}

interface MuxRequest {
  cwd: string; input: string; edited: string; out: string; ffmpeg: string; fps: number; frames: number;
  track?: EditTrack; width?: number; height?: number; runner: ChildRunner; options: ChildRunOptions;
  tools?: ResolvedToolPaths;
  portraitEdit?: boolean;
  /** When true, preserve the edited video's own audio track (e.g. lip-synced dub) instead of copying original audio. */
  keepEditedAudio?: boolean;
  /** Explicit audio file to mux instead of original input audio (used as primary or fallback when edited video is silent). */
  audioInputAbs?: string;
  /** When true (e.g. turned-back hybrid window), adapted === 0 falls back to original source pixels instead of throwing. */
  allowZeroAdapted?: boolean;
  /** A temporary raw mask. Consume it before the callback resolves. */
  onLayer?: (coverage: string) => Promise<void>;
  /** Temporary coverage + soft feathered matte planes. Consume before callback resolves. */
  onLayerDetail?: (payload: LayerDetailPayload) => Promise<void>;
}

// Match only isolated hard cuts visible in both streams. A gradual pan,
// ambiguous double cut or truncated response cannot authorize retiming.
async function alignCuts(req: MuxRequest, clock: string, reference: string) {
  const {track, runner, ffmpeg, options, input, edited, fps, frames} = req;
  const unchanged = {clock, boundaries:{}};
  const anchors = track?.points.flatMap((p,i,all) => p.cut && i ?
    [{at: Math.round(p.t*fps), prev: Math.round(all[i-1]!.t*fps)}] : []);
  if (anchors && !anchors.length) return unchanged;
  async function changes(file: string, timing: string) {
    const result = await runner(ffmpeg, ['-v','error','-i',file,'-vf',
      `${timing},trim=end_frame=${frames},scale=40:24:flags=area,tblend=all_mode=difference,` +
      'signalstats,metadata=mode=print:key=lavfi.signalstats.YAVG:file=-','-an','-f','null','-'],options);
    options.signal?.throwIfAborted();
    const delta = [...result.stdout.matchAll(/lavfi\.signalstats\.YAVG=([\d.]+)/g)].map(m => Number(m[1]));
    return result.code === 0 && delta.length === frames-1 ? [0,...delta] : [];
  }
  const peak = (values: number[], t: number) => {
    const nearby = values.map((v,i) => ({v,i})).filter(p => Math.abs(p.i-t) <= fps*.25).sort((a,b)=>b.v-a.v);
    const [a,b] = nearby;
    return a && b && a.v >= 30 && a.v >= b.v*1.8 ? a.i : undefined;
  };
  const source = await changes(input,reference);
  // A track marks the first probe in the new shot, not its exact first frame.
  const cuts = anchors?.map(({at,prev}) => {
    const exact = peak(source,at);
    return exact !== undefined && exact > prev && exact <= at ? exact : at;
  }) ?? source.flatMap((value,i) => value >= 30 && peak(source,i) === i ? [i] : []);
  if (!cuts.length || cuts.length > 60 || !source.length) return unchanged;
  const output = await changes(edited,clock);
  const knots = [0,...cuts,frames];
  const boundaries: Record<number,number> = {};
  const matched = cuts.map((t,i) => {
    const found = peak(source,t) === t ? peak(output,t) : undefined;
    if (found !== undefined && anchors) boundaries[anchors[i]!.at] = t;
    return found ?? t;
  });
  if (matched.every((v,i)=>v===cuts[i])) return {clock,boundaries};
  const raw = [0,...matched,frames];
  let expr = 'N';
  for (let i=0; i<raw.length-1; i++) {
    const n = raw[i+1]!-raw[i]!, span = knots[i+1]!-knots[i]!;
    if (n <= 0 || Math.abs(span-n) > n*.2) return unchanged;
    if (n !== span) expr += `+clip(N-${raw[i]},0,${n})*(${span-n})/${n}`;
  }
  return {boundaries,clock:`${clock},settb=1/(${fps}*1000),setpts='round(1000*(${expr}))',fps=${fps},trim=end_frame=${frames}`};
}

// Decode both inputs on the very same presentation clock as the final mux.
// OpenCV seeking by frame number would drift on VFR and different-rate edits.
async function pairedMasks(req: MuxRequest, detailAlpha: boolean, dir: string, clock: string, reference: string, boundaries: Record<number,number>) {
  const { tools, runner, options, ffmpeg, edited, input, fps, frames, track, width, height } = req;
  if (!tools?.vision || !track?.segmentation || !width || !height) return;
  const pair = join(dir,'pair.mkv');
  const ratio = 640 / Math.max(width,height);
  const size = `scale=${Math.max(2,Math.round(width*ratio/2)*2)}:${Math.max(2,Math.round(height*ratio/2)*2)},setsar=1`;
  const result = await runner(ffmpeg, ['-v','error','-i',edited,'-i',input,'-filter_complex',
    `[0:v]${clock},${size}[b];[1:v]${reference},${size}[a];[a][b]hstack=shortest=1[p]`,
    '-map','[p]','-an','-c:v','ffv1','-pix_fmt','yuv420p',pair], options);
  options.signal?.throwIfAborted();
  if (result.code !== 0) throw new Error('无法对齐原片与回片的分割帧。');
  const { PATH, HOME, SystemRoot, USERPROFILE, TMPDIR, TEMP, HF_HOME, HF_HUB_CACHE } = process.env;
  const timeout = AbortSignal.timeout(360000);
  const failed = '原片与回片的主体分割未完成，请检查本地视觉环境和回片时长。';
  let analysis: Awaited<ReturnType<ChildRunner>>;
  try {
    analysis = await runner(tools.vision.python, ['-I',join(tools.repoRoot,'packages/workbench/tools/adaptive_guard.py'),dir], {
      cwd: req.cwd, stdinText: JSON.stringify({track, fps, frames, boundaries, width, height, detailAlpha, portraitEdit: req.portraitEdit}),
      signal: options.signal ? AbortSignal.any([options.signal,timeout]) : timeout,
      env: { PATH, HOME, SystemRoot, USERPROFILE, TMPDIR, TEMP, HF_HOME, HF_HUB_CACHE,
        HF_HUB_OFFLINE:'1', HF_HUB_DISABLE_TELEMETRY:'1' },
    });
  } catch (err) {
    options.signal?.throwIfAborted();
    if (timeout.aborted) throw new Error('原片与回片的主体分割超时（超过 360 秒），请缩短片段或检查本地视觉环境。');
    throw err;
  }
  options.signal?.throwIfAborted();
  if (analysis.code !== 0 || timeout.aborted) throw new Error(failed);
  let stats: { risks?: PortraitRisk[]; protectedFrames?: number; adapted: number; expanded: number; repaired: number; vetoed?: number; neural?: number; generated?: number; reused?: number; motion?: [number,number][] };
  try { stats = JSON.parse(analysis.stdout); } catch { throw new Error(failed); }
  if (!stats || ![stats.adapted,stats.expanded,stats.repaired].every(n =>
    Number.isSafeInteger(n) && n >= 0 && n <= frames*W*H) || stats.adapted > frames) throw new Error(failed);
  // A return may provide only negative evidence. Its exclusions must still
  // reach FFmpeg, without claiming a positive foreground match.
  if (stats.protectedFrames !== undefined && (!Number.isSafeInteger(stats.protectedFrames) ||
      stats.protectedFrames < 0 || stats.protectedFrames > frames)) throw new Error(failed);
  if (stats.risks !== undefined && (!req.portraitEdit || !Array.isArray(stats.risks) || stats.risks.length > 8 ||
      !stats.risks.every(r => r && (r.kind === 'rim' || r.kind === 'occlusion') &&
        Number.isFinite(r.atSec) && r.atSec >= 0 && r.atSec < frames/fps &&
        (r.startSec === undefined || (Number.isFinite(r.startSec) && r.startSec >= 0 && r.startSec <= r.atSec)) &&
        (r.endSec === undefined || (Number.isFinite(r.endSec) && r.endSec >= r.atSec && r.endSec < frames/fps)) &&
        Number.isFinite(r.score) && r.score > 0 && r.score <= 1))) throw new Error(failed);
  const vetoed = stats.vetoed ?? 0;
  if (!Number.isSafeInteger(vetoed) || vetoed < 0 || stats.adapted + vetoed > frames) throw new Error(failed);
  const counts = [stats.neural,stats.generated,stats.reused];
  if (counts.some(n => n !== undefined) &&
      (!counts.every(n => n !== undefined && Number.isSafeInteger(n) && n >= 0) ||
        stats.neural! > stats.adapted || stats.generated! > stats.neural! ||
        stats.generated! + stats.reused! > stats.adapted || (!stats.generated && stats.reused))) throw new Error(failed);
  if (!stats.adapted && !vetoed) return;
  if (stats.motion !== undefined && (!Array.isArray(stats.motion) || stats.motion.length !== frames ||
    !stats.motion.every(pair => Array.isArray(pair) && pair.length === 2 &&
      pair.every((n,j) => Number.isSafeInteger(n) && Math.abs(n) <= (j ? H : W)*.17)))) throw new Error(failed);
  if ((await stat(join(dir,'blend.gray'))).size !== W*H*frames*(detailAlpha ? 4 : 1) ||
      (await stat(join(dir,'repair.bgra'))).size !== W*H*frames*4) throw new Error(failed);
  return stats;
}

// Use the source clock and translate the full-resolution return before
// applying the matte. Only the generated temp basename enters the filter.
async function registration(folder: string, shifts: [number,number][], width: number, height: number, fps: number) {
  const w = Math.ceil(width/2)*2, h = Math.ceil(height/2)*2;
  const x = 2*Math.ceil(w/10), y = 2*Math.ceil(h/10);
  const commands = shifts.map(([u,v],i) => {
    const left = x-Math.round(u*w/W), top = y-Math.round(v*h/H);
    return `${Math.max(0,(i-.5)/fps).toFixed(6)} crop@align x ${left}, crop@align y ${top};`;
  });
  await writeFile(join(folder,'motion.cmd'),commands.join('\n'),{flag:'wx',mode:0o600});
  return `,format=yuv444p,pad=${w+2*x}:${h+2*y}:${x}:${y},sendcmd=f=${basename(folder)}/motion.cmd,crop@align=${w}:${h}:${x}:${y}:exact=1,format=yuv420p`;
}

// Capture the support of the resulting layer, including repairs and feathered
// edges. When pairedDetail=true, blend.gray is 2x resolution and downsampled 2x2 to WxH.
async function layerCoverage(folder: string, paired: boolean, frames: number, signal?: AbortSignal, pairedDetail = false) {
  const path = join(folder,'coverage.gray');
  const size = W*H;
  const out = await open(path,'wx',0o600);
  let masks, patches;
  try {
    masks = await open(join(folder,paired?'blend.gray':'source.gray'),'r');
    if (paired) patches = await open(join(folder,'repair.bgra'),'r');
    const detailW = pairedDetail ? W * 2 : W;
    const maskFrameSize = pairedDetail ? size * 4 : size;
    const rawMask = Buffer.alloc(maskFrameSize);
    const pixels = Buffer.alloc(size), patch = Buffer.alloc(4*size);
    for (let i=0; i<frames; i++) {
      signal?.throwIfAborted();
      if ((await masks.read(rawMask)).bytesRead !== maskFrameSize ||
          (patches && (await patches.read(patch)).bytesRead !== 4*size)) throw new Error('合成图层数据不完整。');
      if (pairedDetail) {
        for (let y = 0; y < H; y++) {
          const row0 = (y * 2) * detailW;
          const row1 = (y * 2 + 1) * detailW;
          for (let x = 0; x < W; x++) {
            const j = y * W + x;
            const anyDetail =
              rawMask[row0 + x * 2]! |
              rawMask[row0 + x * 2 + 1]! |
              rawMask[row1 + x * 2]! |
              rawMask[row1 + x * 2 + 1]!;
            pixels[j] = anyDetail || patch[4 * j + 3] ? 255 : 0;
          }
        }
      } else {
        for (let j=0; j<size; j++) pixels[j] = rawMask[j] || patch[4*j+3] ? 255 : 0;
      }
      await out.writeFile(pixels);
    }
  } finally { await Promise.all([out.close(),masks?.close(),patches?.close()]); }
  return path;
}

/**
 * Builds a soft feathered layer matte (1x or 2x detail resolution) combining both
 * `blend.gray` AND `repair.bgra` alpha so vacated background/hairline repairs are
 * never discarded during multi-layer compositing.
 */
async function layerMatte(
  dir: string,
  paired: boolean,
  frames: number,
  signal?: AbortSignal,
  pairedDetail = false,
): Promise<string> {
  if (!paired) return join(dir, 'source.gray');
  const path = join(dir, 'matte.gray');
  const size = W * H;
  const factor = pairedDetail ? 2 : 1;
  const matteSize = size * factor * factor;
  const out = await open(path, 'wx', 0o600);
  let masks: Awaited<ReturnType<typeof open>> | undefined;
  let patches: Awaited<ReturnType<typeof open>> | undefined;
  try {
    masks = await open(join(dir, 'blend.gray'), 'r');
    patches = await open(join(dir, 'repair.bgra'), 'r');
    const rawMask = Buffer.alloc(matteSize);
    const patch = Buffer.alloc(4 * size);
    const merged = Buffer.alloc(matteSize);
    const detailW = W * 2;
    for (let i = 0; i < frames; i++) {
      signal?.throwIfAborted();
      if (
        (await masks.read(rawMask)).bytesRead !== matteSize ||
        (await patches.read(patch)).bytesRead !== 4 * size
      ) {
        throw new Error('合成图层柔边数据不完整。');
      }
      if (pairedDetail) {
        for (let y = 0; y < H; y++) {
          const row0 = y * 2 * detailW;
          const row1 = (y * 2 + 1) * detailW;
          for (let x = 0; x < W; x++) {
            const repairAlpha = patch[4 * (y * W + x) + 3]!;
            const p00 = row0 + x * 2;
            const p01 = p00 + 1;
            const p10 = row1 + x * 2;
            const p11 = p10 + 1;
            merged[p00] = rawMask[p00]! >= repairAlpha ? rawMask[p00]! : repairAlpha;
            merged[p01] = rawMask[p01]! >= repairAlpha ? rawMask[p01]! : repairAlpha;
            merged[p10] = rawMask[p10]! >= repairAlpha ? rawMask[p10]! : repairAlpha;
            merged[p11] = rawMask[p11]! >= repairAlpha ? rawMask[p11]! : repairAlpha;
          }
        }
      } else {
        for (let j = 0; j < size; j++) {
          const repairAlpha = patch[4 * j + 3]!;
          merged[j] = rawMask[j]! >= repairAlpha ? rawMask[j]! : repairAlpha;
        }
      }
      await out.writeFile(merged);
    }
  } finally {
    await Promise.all([out.close(), masks?.close(), patches?.close()]);
  }
  return path;
}

export async function muxEdit(req: MuxRequest) {
  const { cwd, input, edited, out, ffmpeg, fps, frames, track, width, height, runner, options } = req;
  if (req.portraitEdit && (!track?.segmentation || track.label !== 0 || !req.tools?.vision)) {
    throw new Error('一键换人需要本地视觉模型和已跟踪的人物轮廓。');
  }
  if ((req.onLayer || req.onLayerDetail) && !track) throw new Error('独立编辑需要框选轨迹。');
  // Preserve the original audio and limit missing tails to 125 ms.
  const reference = `setpts=PTS-STARTPTS,fps=${fps}`;
  const {clock,boundaries} = await alignCuts(req,`${reference},tpad=stop_mode=clone:stop=${Math.max(1, Math.round(fps*.125))},trim=end_frame=${frames}`,reference);
  const keepEditedAudio = Boolean(req.keepEditedAudio);
  const explicitAudioAbs = req.audioInputAbs && existsSync(req.audioInputAbs) ? req.audioInputAbs : undefined;
  let editedHasAudio = false;
  if (keepEditedAudio) {
    const probe = await probeMediaSummary(edited, ffmpeg, runner, options);
    editedHasAudio = probe.ok && probe.hasAudio;
  }
  const useExternalAudio = Boolean(explicitAudioAbs && (!keepEditedAudio || !editedHasAudio));
  const useEditedAudio = Boolean(keepEditedAudio && editedHasAudio);
  const audioCodecArgs = useExternalAudio || useEditedAudio
    ? ['-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2']
    : keepEditedAudio
      ? ['-an']
      : ['-c:a', 'copy'];
  const audioInputArgs = useExternalAudio ? ['-i', explicitAudioAbs!] : [];
  const audioMapArgs = useExternalAudio
    ? ['-map', '2:a:0']
    : useEditedAudio
      ? ['-map', '0:a:0']
      : keepEditedAudio
        ? []
        : ['-map', '1:a:0?'];
  let video = ['-map', '0:v:0', ...audioMapArgs, '-vf', clock];
  let dir: string | undefined;
  let stats;
  try {
    if (track) {
      if (!width || !height) throw new Error('缺少框选原片尺寸，请重新分析。');
      const folder = await mkdtemp(join(cwd,'.edit-'));
      dir = folder;
      const path = join(folder,'source.gray');
      const handle = await open(path, 'wx', 0o600);
      try {
        for (let i = 0; i < frames; i++) {
          options.signal?.throwIfAborted();
          await handle.writeFile(alpha(track, i / fps));
        }
      } finally { await handle.close(); }
      const size = `${Math.ceil(width/2)*2}:${Math.ceil(height/2)*2}`;
      const scale = `scale=${size},setsar=1`;
      // Legacy binary layer export uses fixed WxH; onLayerDetail preserves 2x portrait detail alpha.
      const detailAlpha = !!req.portraitEdit && (!req.onLayer || Boolean(req.onLayerDetail));
      stats = await pairedMasks(req, detailAlpha, dir, clock, reference, boundaries);
      const zeroAdaptedFallback = Boolean(req.portraitEdit && !stats?.adapted);
      if (zeroAdaptedFallback && !req.allowZeroAdapted) {
        throw new Error('回片未匹配到人物轮廓，请检查画面和选人。');
      }
      if (zeroAdaptedFallback) {
        // Graceful fallback for turned-back/occluded window: protect original source pixels at matching scale.
        video = ['-map', '1:v:0', ...audioMapArgs, '-vf', `${reference},${scale},format=yuv420p,tpad=stop_mode=clone:stop=${Math.max(1, Math.round(fps*.125))},trim=end_frame=${frames}`];
      } else {
        const detail = req.portraitEdit ? ',unsharp=5:5:0.42:3:3:0' : '';
        const align = stats?.motion ? await registration(folder,stats.motion,width,height,fps) : '';
        const raw = (format: string, file: string, factor = 1) => ['-f','rawvideo','-pixel_format',format,
          '-video_size',`${W*factor}x${H*factor}`,'-framerate',String(fps),'-i',join(folder,file)];
        const maskIdx = useExternalAudio ? 3 : 2;
        const patchIdx = maskIdx + 1;
        // A bilinear repair alpha would spill across a hard veto. Retain
        // smooth colour scaling but project the authorised cells exactly.
        const patch = req.portraitEdit ? [
          `[${patchIdx}:v]split[repair][coverage]`,
          `[repair]${scale},format=yuv420p[paint]`,
          `[coverage]alphaextract,scale=${size}:flags=neighbor,setsar=1[allowed]`,
          '[paint][allowed]alphamerge[patch]',
        ] : [`[${patchIdx}:v]${scale},format=yuva420p[patch]`];
        video = [...raw('gray',stats?'blend.gray':'source.gray',stats && detailAlpha ? 2 : 1), ...(stats ? raw('bgra','repair.bgra') : []),
          '-filter_complex', [
            `[0:v]${clock},${scale}${detail},format=yuv420p${align}[edit]`,
            `[1:v]${reference},${scale},format=yuv420p[${stats?'original':'ref'}]`,
            ...(stats ? [...patch, '[original][patch]overlay=shortest=1[ref]'] : []),
            `[${maskIdx}:v]${scale},format=gray[alpha]`,
            '[edit][alpha]alphamerge=shortest=1[top]',
            '[ref][top]overlay=shortest=1[v]',
          ].join(';'), '-map','[v]',...audioMapArgs];
      }
    }
    const mux = await runner(ffmpeg, [
      '-y', '-v', 'error', '-progress', 'pipe:1', '-i', edited, '-i', input, ...audioInputArgs, ...video,
      '-t', String(frames / fps), '-c:v', 'libx264', '-crf', '16', '-pix_fmt', 'yuv420p', ...audioCodecArgs, out,
    ], stats?.motion ? {...options,cwd} : options);
    options.signal?.throwIfAborted();
    if (mux.code !== 0) throw new Error('无法合成原视频和编辑画面，请检查回片尺寸与时长。');
    const written = [...mux.stdout.matchAll(/^frame= *(\d+)/gm)].at(-1)?.[1];
    if (written !== undefined && Number(written) < frames) {
      throw new Error(`原视频编辑回片过短，补尾后仅 ${written}/${frames} 帧，无法保持原切点和时长。`);
    }
    if ((req.onLayer || req.onLayerDetail) && dir && !(req.portraitEdit && !stats?.adapted && req.allowZeroAdapted)) {
      const matteFactor: 1 | 2 = stats && req.portraitEdit && (!req.onLayer || Boolean(req.onLayerDetail)) ? 2 : 1;
      const coverage = await layerCoverage(dir, !!stats, frames, options.signal, matteFactor === 2);
      if (req.onLayer) {
        await req.onLayer(coverage);
      }
      if (req.onLayerDetail) {
        const matte = await layerMatte(dir, !!stats, frames, options.signal, matteFactor === 2);
        await req.onLayerDetail({ coverage, matte, matteFactor });
      }
      options.signal?.throwIfAborted();
    }
    return stats;
  } finally { if (dir) await rm(dir,{recursive:true,force:true}); }
}
