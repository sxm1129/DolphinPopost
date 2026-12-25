import { randomUUID } from 'node:crypto';
import { lstatSync, renameSync, rmSync } from 'node:fs';
import type { JobPlan } from '../shared/types.ts';
import { sha256File } from './file-hash.ts';
import type { ChildRunner, ChildRunOptions } from './pipeline.ts';

// Keep the reference input budget independent of the model's output setting.
const pixels = 1280 * 720;
export function fitReference(width: number, height: number) {
  if (width * height <= pixels) return;
  const scale = Math.sqrt(pixels / (width * height));
  const even = (n: number) => 2 * Math.floor(n * scale / 2);
  if (!even(width) || !even(height)) throw new Error('原片宽高比无法适配。');
  return { width: even(width), height: even(height) };
}

export function referencePath(input: string, ref: JobPlan['editReference']) {
  if (!ref) return input;
  const output = input + '.model.mp4';
  if (!lstatSync(output, { throwIfNoEntry: false })?.isFile() || sha256File(output) !== ref.sha256) {
    throw new Error('模型输入片已变化或缺失，请重新分析。');
  }
  return output;
}

export async function prepareReference(input: string, width: number, height: number, ffmpeg: string,
  runner: ChildRunner, options: ChildRunOptions): Promise<JobPlan['editReference']> {
  const size = fitReference(width, height);
  if (!size) return;
  const temp = input + '.' + randomUUID() + '.mp4';
  try {
    const res = await runner(ffmpeg, ['-nostdin', '-v', 'error', '-xerror', '-i', input,
      '-map', '0:v:0', '-map', '0:a:0?', '-vf', `scale=${size.width}:${size.height}:flags=lanczos,setsar=1`,
      '-c:v','libx264','-crf','16','-preset','fast','-pix_fmt','yuv420p','-fps_mode','passthrough',
      '-movflags','+faststart','-c:a','copy',temp], options);
    options.signal?.throwIfAborted();
    if (res.code || res.stderr.trim() || !lstatSync(temp, { throwIfNoEntry: false })?.size) {
      throw new Error('原片分辨率适配失败，请检查磁盘空间和视频编码后重试。');
    }
    const sha256 = sha256File(temp);
    renameSync(temp, input + '.model.mp4');
    return { ...size, sha256 };
  } finally {
    rmSync(temp, { force: true });
  }
}
