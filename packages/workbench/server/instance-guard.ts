import { randomUUID } from 'node:crypto';
import { open, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { trackAt, type EditTrack } from '../shared/types.ts';
import { MASK_WIDTH as W, MASK_HEIGHT as H, pixelMaskAt } from '../shared/subject-mask.ts';
import type { ChildRunner, ChildRunOptions } from './pipeline.ts';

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

export async function muxEdit({ cwd, input, edited, out, ffmpeg, fps, frames, track, width, height, runner, options }: {
  cwd: string; input: string; edited: string; out: string; ffmpeg: string; fps: number; frames: number;
  track?: EditTrack; width?: number; height?: number; runner: ChildRunner; options: ChildRunOptions;
}) {
  // Preserve the original audio and limit missing tails to 125 ms.
  const clock = `setpts=PTS-STARTPTS,fps=${fps},tpad=stop_mode=clone:stop=${Math.max(1, Math.round(fps*.125))},trim=end_frame=${frames}`;
  let video = ['-map', '0:v:0', '-map', '1:a:0?', '-vf', clock];
  let mask: string | undefined;
  try {
    if (track) {
      if (!width || !height) throw new Error('缺少框选原片尺寸，请重新分析。');
      const path = join(cwd, `.edit-${randomUUID()}.gray`);
      const handle = await open(path, 'wx', 0o600);
      mask = path;
      try {
        for (let i = 0; i < frames; i++) {
          options.signal?.throwIfAborted();
          await handle.writeFile(alpha(track, i / fps));
        }
      } finally { await handle.close(); }
      const scale = `scale=${Math.ceil(width/2)*2}:${Math.ceil(height/2)*2},setsar=1`;
      video = ['-f','rawvideo','-pixel_format','gray','-video_size',`${W}x${H}`,'-framerate',String(fps),'-i',mask,
        '-filter_complex', [
          `[0:v]${clock},${scale},format=yuv420p[edit]`,
          `[1:v]setpts=PTS-STARTPTS,fps=${fps},${scale},format=yuv420p[ref]`,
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
  } finally { if (mask) await unlink(mask); }
}
