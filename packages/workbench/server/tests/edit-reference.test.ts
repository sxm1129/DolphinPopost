import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { defaultChildRunner } from '../pipeline.ts';
import { fitReference, prepareReference, referencePath } from '../edit-reference.ts';

it('fits landscape, portrait and nonstandard aspect video within the input budget', () => {
  expect(fitReference(1920, 1080)).toEqual({ width: 1280, height: 720 });
  expect(fitReference(1080, 1920)).toEqual({ width: 720, height: 1280 });
  expect(fitReference(864, 496)).toBeUndefined();
  for (const [w, h] of [[2048, 2048], [4096, 2160], [1152, 2048]] as const) {
    const size = fitReference(w, h)!;
    expect(size.width * size.height).toBeLessThanOrEqual(921600);
    expect(size.width % 2 + size.height % 2).toBe(0);
    expect(size.width / size.height).toBeCloseTo(w / h, 2);
  }
});

it('binds just the outgoing file, retaining audio and the original local master', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'reference-'));
  try {
    const input = join(cwd, 'ref-clip.mp4');
    execFileSync('ffmpeg', ['-v','error','-f','lavfi','-i','color=s=1920x1080:r=25:d=0.4',
      '-f','lavfi','-i','anullsrc=d=0.4','-c:v','libx264','-c:a','aac',input]);
    const ref = await prepareReference(input, 1920, 1080, 'ffmpeg', defaultChildRunner, { cwd });
    expect(ref).toMatchObject({ width: 1280, height: 720 });
    const path = referencePath(input, ref);
    const probe = (file: string) => execFileSync('ffprobe', ['-v','error','-show_entries',
      'stream=codec_name,width,height,nb_frames', '-of','csv=p=0',file], { encoding: 'utf8' });
    expect(probe(path)).toMatch(/h264,1280,720,10\s+aac/);
    expect(probe(input)).toContain('1920,1080,10');
    writeFileSync(path, 'changed');
    expect(() => referencePath(input, ref)).toThrow(/重新分析/);
    await expect(prepareReference(input, 1920, 1080, 'ffmpeg', async () =>
      ({ code: 1, stderr: '', stdout: '' }), { cwd })).rejects.toThrow(/适配/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
