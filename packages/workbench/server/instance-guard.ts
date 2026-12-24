import { mkdtemp, open, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { trackAt, type EditTrack } from '../shared/types.ts';
import { MASK_WIDTH as W, MASK_HEIGHT as H, pixelMaskAt } from '../shared/subject-mask.ts';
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
  if (!Number.isFinite(fps) || fps < 1 || fps > 120 || !Number.isSafeInteger(frames) || frames > 15 * fps + 1) return false;
  for (let i = 0; i < frames; i++) {
    if (alpha(track, i / fps).some(byte => byte !== 0)) return true;
  }
  return false;
}

interface MuxRequest {
  cwd: string; input: string; edited: string; out: string; ffmpeg: string; fps: number; frames: number;
  track?: EditTrack; width?: number; height?: number; runner: ChildRunner; options: ChildRunOptions;
  tools?: ResolvedToolPaths;
}

// Decode both inputs on the very same presentation clock as the final mux.
// OpenCV seeking by frame number would drift on VFR and different-rate edits.
async function pairedMasks(req: MuxRequest, dir: string, clock: string, reference: string) {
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
  const analysis = await runner(tools.vision.python, ['-I',join(tools.repoRoot,'packages/workbench/tools/adaptive_guard.py'),dir], {
    cwd: req.cwd, stdinText: JSON.stringify({track, fps, frames}),
    signal: options.signal ? AbortSignal.any([options.signal,timeout]) : timeout,
    env: { PATH, HOME, SystemRoot, USERPROFILE, TMPDIR, TEMP, HF_HOME, HF_HUB_CACHE,
      HF_HUB_OFFLINE:'1', HF_HUB_DISABLE_TELEMETRY:'1' },
  });
  options.signal?.throwIfAborted();
  const failed = '原片与回片的主体分割未完成，请检查本地视觉环境和回片时长。';
  if (analysis.code !== 0 || timeout.aborted) throw new Error(failed);
  let stats: { adapted: number; expanded: number; repaired: number; vetoed?: number };
  try { stats = JSON.parse(analysis.stdout); } catch { throw new Error(failed); }
  if (!stats || ![stats.adapted,stats.expanded,stats.repaired].every(n =>
    Number.isSafeInteger(n) && n >= 0 && n <= frames*W*H) || stats.adapted > frames) throw new Error(failed);
  // A return may provide only negative evidence. Its exclusions must still
  // reach FFmpeg, without claiming a positive foreground match.
  const vetoed = stats.vetoed ?? 0;
  if (!Number.isSafeInteger(vetoed) || vetoed < 0 || stats.adapted + vetoed > frames) throw new Error(failed);
  if (!stats.adapted && !vetoed) return;
  if ((await stat(join(dir,'blend.gray'))).size !== W*H*frames ||
      (await stat(join(dir,'repair.bgra'))).size !== W*H*frames*4) throw new Error(failed);
  return stats;
}

export async function muxEdit(req: MuxRequest) {
  const { cwd, input, edited, out, ffmpeg, fps, frames, track, width, height, runner, options } = req;
  // Preserve the original audio and limit missing tails to 125 ms.
  const clock = `setpts=PTS-STARTPTS,fps=${fps},tpad=stop_mode=clone:stop=${Math.max(1, Math.round(fps*.125))},trim=end_frame=${frames}`;
  let video = ['-map', '0:v:0', '-map', '1:a:0?', '-vf', clock];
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
      const scale = `scale=${Math.ceil(width/2)*2}:${Math.ceil(height/2)*2},setsar=1`;
      const reference = `setpts=PTS-STARTPTS,fps=${fps}`;
      stats = await pairedMasks(req, dir, clock, reference);
      const raw = (format: string, file: string) => ['-f','rawvideo','-pixel_format',format,
        '-video_size',`${W}x${H}`,'-framerate',String(fps),'-i',join(folder,file)];
      video = [...raw('gray',stats?'blend.gray':'source.gray'), ...(stats ? raw('bgra','repair.bgra') : []),
        '-filter_complex', [
          `[0:v]${clock},${scale},format=yuv420p[edit]`,
          `[1:v]${reference},${scale},format=yuv420p[${stats?'original':'ref'}]`,
          ...(stats ? [`[3:v]${scale},format=yuva420p[patch]`,'[original][patch]overlay=shortest=1[ref]'] : []),
          `[2:v]${scale},format=gray[alpha]`,
          '[edit][alpha]alphamerge=shortest=1[top]',
          '[ref][top]overlay=shortest=1[v]',
        ].join(';'), '-map','[v]','-map','1:a:0?'];
    }
    const mux = await runner(ffmpeg, [
      '-y', '-v', 'error', '-progress', 'pipe:1', '-i', edited, '-i', input, ...video,
      '-t', String(frames / fps), '-c:v', 'libx264', '-crf', '16', '-pix_fmt', 'yuv420p', '-c:a', 'copy', out,
    ], options);
    options.signal?.throwIfAborted();
    if (mux.code !== 0) throw new Error('无法合成原视频和编辑画面，请检查回片尺寸与时长。');
    const written = [...mux.stdout.matchAll(/^frame= *(\d+)/gm)].at(-1)?.[1];
    if (written !== undefined && Number(written) < frames) {
      throw new Error(`原视频编辑回片过短，补尾后仅 ${written}/${frames} 帧，无法保持原切点和时长。`);
    }
    return stats;
  } finally { if (dir) await rm(dir,{recursive:true,force:true}); }
}
