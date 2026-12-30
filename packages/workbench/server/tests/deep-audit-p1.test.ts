import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { ConfigStore, detectTools } from '../config.ts';
import { WorkbenchDb } from '../db.ts';
import { JobEventHub } from '../event-hub.ts';
import { parseLastJsonObject } from '../child-output.ts';
import { probeMediaInfo, ReplicationPipeline, type ChildRunResult } from '../pipeline.ts';
import { StudioProcessPool } from '../studio-pool.ts';

const dirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

describe('Deep audit Batch 2 P1 regressions', () => {
  it('generateAnchorImage uses deterministic staging path for .job.json resumption and cleans sidecar after exit 0', async () => {
    const home = tempDir('wb-anchor-idem-');
    const configStore = new ConfigStore({ workbenchHome: home });
    configStore.update({
      baseUrl: 'https://maas.example',
      apiKey: 'sk-test-key',
      defaults: { image: 'img-model-1' },
    });
    const db = new WorkbenchDb(configStore.dbPath);
    const hub = new JobEventHub();
    const workDir = join(configStore.jobsDir, 'job-anchor-1');
    mkdirSync(join(workDir, 'inputs'), { recursive: true });
    const personAbs = join(workDir, 'inputs/person_image.png');
    const validPngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    writeFileSync(personAbs, validPngHeader);
    db.createJob({
      id: 'job-anchor-1',
      title: 'anchor-test',
      topic: '',
      voiceMode: 'native_host',
      autoRun: false,
      trimStartSec: 0,
      trimEndSec: 10,
      refAudioText: '',
      workDir,
      anchorStrategy: 'faithful_bg',
      models: { llm: '', image: 'img-model-1', video: '', videoResolution: '720P', tts: '' },
    });
    db.upsertAsset({
      id: 'p1',
      jobId: 'job-anchor-1',
      role: 'person_image',
      filename: 'person.png',
      relPath: 'inputs/person_image.png',
      mime: 'image/png',
      sizeBytes: validPngHeader.length,
    });

    const outPaths: string[] = [];
    let attempt = 0;
    const runner = async (_cmd: string, args: readonly string[]): Promise<ChildRunResult> => {
      attempt += 1;
      const outPath = args[3]!;
      outPaths.push(outPath);
      if (attempt === 1) {
        // Simulate async upstream submit creating .job.json before timeout
        writeFileSync(`${outPath}.job.json`, JSON.stringify({ jobId: 'img_123' }), 'utf8');
        return { code: 1, stdout: '', stderr: 'timed out polling' };
      }
      // Second attempt must see the exact same staging path and existing .job.json sidecar
      expect(existsSync(`${outPath}.job.json`)).toBe(true);
      writeFileSync(outPath, validPngHeader);
      return { code: 0, stdout: 'ok', stderr: '' };
    };

    const pipe = new ReplicationPipeline({ db, configStore, hub, runner });
    await expect(pipe.generateAnchorImage('job-anchor-1', { prompt: 'studio portrait' })).rejects.toThrow(/timed out/);
    expect(existsSync(`${outPaths[0]!}.job.json`)).toBe(true);

    await pipe.generateAnchorImage('job-anchor-1', { prompt: 'studio portrait' });
    expect(outPaths[0]).toBe(outPaths[1]);
    // Sidecar cleaned up after exit-0 commit
    expect(existsSync(`${outPaths[0]!}.job.json`)).toBe(false);
    expect(existsSync(join(workDir, 'project/assets/host-anchor.png'))).toBe(true);
    hub.close();
    db.close();
  });

  it('generateAnchorImage commits paid JPEG output even if opts.signal aborts before local PNG transcode', async () => {
    const home = tempDir('wb-anchor-late-abort-');
    const configStore = new ConfigStore({ workbenchHome: home });
    configStore.update({
      baseUrl: 'https://maas.example',
      apiKey: 'sk-test-key',
      defaults: { image: 'img-model-1' },
    });
    const db = new WorkbenchDb(configStore.dbPath);
    const hub = new JobEventHub();
    const workDir = join(configStore.jobsDir, 'job-late-abort');
    mkdirSync(join(workDir, 'inputs'), { recursive: true });
    const personAbs = join(workDir, 'inputs/person_image.png');
    const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
    const validPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00]);
    writeFileSync(personAbs, validPng);
    db.createJob({
      id: 'job-late-abort',
      title: 'late-abort',
      topic: '',
      voiceMode: 'native_host',
      autoRun: false,
      trimStartSec: 0,
      trimEndSec: 10,
      refAudioText: '',
      workDir,
      anchorStrategy: 'faithful_bg',
      models: { llm: '', image: 'img-model-1', video: '', videoResolution: '720P', tts: '' },
    });
    db.upsertAsset({
      id: 'p-la',
      jobId: 'job-late-abort',
      role: 'person_image',
      filename: 'person.png',
      relPath: 'inputs/person_image.png',
      mime: 'image/png',
      sizeBytes: validPng.length,
    });
    const ac = new AbortController();
    let transcodeSignalAborted: boolean | undefined;
    const runner = async (_cmd: string, args: readonly string[], opts?: { signal?: AbortSignal }): Promise<ChildRunResult> => {
      if (args[1] === 'image') {
        writeFileSync(args[3]!, fakeJpeg);
        ac.abort(); // Late abort immediately after paid gen.mjs exits 0
        return { code: 0, stdout: 'ok', stderr: '' };
      }
      transcodeSignalAborted = opts?.signal?.aborted;
      writeFileSync(args[args.length - 1]!, validPng);
      return { code: 0, stdout: '', stderr: '' };
    };
    const pipe = new ReplicationPipeline({ db, configStore, hub, runner });
    await expect(pipe.generateAnchorImage('job-late-abort', { prompt: 'p', signal: ac.signal })).rejects.toThrow();
    expect(transcodeSignalAborted).toBe(false);
    // Paid image was still transcoded and committed to disk + DB before abort propagated
    expect(existsSync(join(workDir, 'project/assets/host-anchor.png'))).toBe(true);
    expect(db.getAssetByRole('job-late-abort', 'anchor_image')).not.toBeNull();
    hub.close();
    db.close();
  });

  it('generateAnchorImage preserves paid image at deterministic recovery path when ffmpeg transcode fails or times out', async () => {
    const validPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00]);
    const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
    const fakeWebp = Buffer.from('RIFF\x18\x00\x00\x00WEBPVP8 \x0c\x00\x00\x00', 'binary');

    for (const mode of ['nonzero', 'timeout', 'late_abort_nonzero'] as const) {
      const home = tempDir(`wb-anchor-keep-${mode}-`);
      const configStore = new ConfigStore({ workbenchHome: home });
      configStore.update({
        baseUrl: 'https://maas.example',
        apiKey: 'sk-test-key',
        defaults: { image: 'img-model-1' },
      });
      const db = new WorkbenchDb(configStore.dbPath);
      const hub = new JobEventHub();
      const jobId = `job-keep-${mode}`;
      const workDir = join(configStore.jobsDir, jobId);
      mkdirSync(join(workDir, 'inputs'), { recursive: true });
      const personAbs = join(workDir, 'inputs/person_image.png');
      writeFileSync(personAbs, validPng);
      db.createJob({
        id: jobId,
        title: `keep-${mode}`,
        topic: '',
        voiceMode: 'native_host',
        autoRun: false,
        trimStartSec: 0,
        trimEndSec: 10,
        refAudioText: '',
        workDir,
        anchorStrategy: 'faithful_bg',
        models: { llm: '', image: 'img-model-1', video: '', videoResolution: '720P', tts: '' },
      });
      db.upsertAsset({
        id: `p-${mode}`,
        jobId,
        role: 'person_image',
        filename: 'person.png',
        relPath: 'inputs/person_image.png',
        mime: 'image/png',
        sizeBytes: validPng.length,
      });

      const ac = new AbortController();
      const paidBytes = mode === 'timeout' ? fakeWebp : fakeJpeg;
      const expectedExt = mode === 'timeout' ? 'webp' : 'jpg';
      let tmpAnchorPath = '';
      const runner = async (_cmd: string, args: readonly string[]): Promise<ChildRunResult> => {
        if (args[1] === 'image') {
          tmpAnchorPath = args[3]!;
          writeFileSync(tmpAnchorPath, paidBytes);
          if (mode === 'late_abort_nonzero') ac.abort();
          return { code: 0, stdout: 'ok', stderr: '' };
        }
        if (mode === 'timeout') {
          const err = new Error('ffmpeg timed out after 30000ms');
          err.name = 'TimeoutError';
          throw err;
        }
        return { code: 1, stdout: '', stderr: 'encoder crashed' };
      };

      const pipe = new ReplicationPipeline({ db, configStore, hub, runner });
      let caught: Error | null = null;
      try {
        await pipe.generateAnchorImage(jobId, {
          prompt: 'studio portrait',
          ...(mode === 'late_abort_nonzero' ? { signal: ac.signal } : {}),
        });
      } catch (err) {
        caught = err as Error;
      }
      expect(caught).not.toBeNull();
      const expectedRecovered = `${join(workDir, 'project/assets/host-anchor.png')}.gen-${tmpAnchorPath.match(/\.gen-([0-9a-f]{16})\.tmp$/)![1]}.paid.${expectedExt}`;
      expect(caught!.message).toContain(expectedRecovered);
      expect(caught!.message).toMatch(/已保留至/);
      expect(existsSync(tmpAnchorPath)).toBe(false);
      expect(existsSync(expectedRecovered)).toBe(true);
      expect(readFileSync(expectedRecovered).equals(paidBytes)).toBe(true);
      hub.close();
      db.close();
    }
  });

  it('generateAnchorImage transcodes JPEG person_image in raw_original mode into real PNG bytes', async () => {
    const home = tempDir('wb-anchor-mime-');
    const configStore = new ConfigStore({ workbenchHome: home });
    const db = new WorkbenchDb(configStore.dbPath);
    const hub = new JobEventHub();
    const workDir = join(configStore.jobsDir, 'job-jpeg-1');
    mkdirSync(join(workDir, 'inputs'), { recursive: true });
    const personAbs = join(workDir, 'inputs/person_image.jpg');
    const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
    const validPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00]);
    writeFileSync(personAbs, fakeJpeg);
    db.createJob({
      id: 'job-jpeg-1',
      title: 'jpeg-raw',
      topic: '',
      voiceMode: 'native_host',
      autoRun: false,
      trimStartSec: 0,
      trimEndSec: 10,
      refAudioText: '',
      workDir,
      anchorStrategy: 'raw_original',
      models: { llm: '', image: '', video: '', videoResolution: '720P', tts: '' },
    });
    db.upsertAsset({
      id: 'p-jpg',
      jobId: 'job-jpeg-1',
      role: 'person_image',
      filename: 'host.jpg',
      relPath: 'inputs/person_image.jpg',
      mime: 'image/jpeg',
      sizeBytes: fakeJpeg.length,
    });

    const ffmpegCalls: Array<readonly string[]> = [];
    const runner = async (_cmd: string, args: readonly string[]): Promise<ChildRunResult> => {
      ffmpegCalls.push(args);
      const outPath = args[args.length - 1]!;
      writeFileSync(outPath, validPng);
      return { code: 0, stdout: '', stderr: '' };
    };

    const pipe = new ReplicationPipeline({ db, configStore, hub, runner });
    await pipe.generateAnchorImage('job-jpeg-1', { strategy: 'raw_original' });
    expect(ffmpegCalls).toHaveLength(1);
    expect(ffmpegCalls[0]).toContain('png');
    const written = readFileSync(join(workDir, 'project/assets/host-anchor.png'));
    expect(written.subarray(0, 8).equals(validPng.subarray(0, 8))).toBe(true);
    hub.close();
    db.close();
  });

  it('StudioProcessPool.touch returns true while opening and isExporting detects chunked and out.mp4 partials', () => {
    const pool = new StudioProcessPool();
    const internal = pool as unknown as {
      openingProcs: Map<string, { cancelled: boolean; proc: { pid?: number; killed: boolean; kill: () => boolean } }>;
      isExporting: (session: { workDir: string }) => boolean;
    };
    const fakeProc = { pid: undefined, killed: false, kill: () => true };
    expect(pool.touch('job-opening')).toBe(false);
    internal.openingProcs.set('job-opening', { cancelled: false, proc: fakeProc });
    expect(pool.touch('job-opening')).toBe(true);
    internal.openingProcs.set('job-opening', { cancelled: true, proc: fakeProc });
    expect(pool.touch('job-opening')).toBe(false);

    const workDir = tempDir('wb-studio-partial-');
    mkdirSync(join(workDir, 'project'), { recursive: true });
    expect(internal.isExporting({ workDir })).toBe(false);
    const chunkDir = join(workDir, 'project/.cache/render-chunks/settings16');
    mkdirSync(chunkDir, { recursive: true });
    const chunkPartial = join(chunkDir, 'chunk0.mp4.partial.mp4');
    writeFileSync(chunkPartial, 'chunk-data');
    expect(internal.isExporting({ workDir })).toBe(true);
    rmSync(chunkPartial, { force: true });
    expect(internal.isExporting({ workDir })).toBe(false);
    writeFileSync(join(workDir, 'project/out.mp4.partial.mp4'), 'partial-data');
    expect(internal.isExporting({ workDir })).toBe(true);
    pool.closeAllSync();
  });

  it('subject_link.py recover and reconnect degrade cleanly on RuntimeError instead of crashing', () => {
    const toolsDir = resolve(import.meta.dirname, '../../tools');
    const repoRoot = resolve(import.meta.dirname, '../../../..');
    const py = detectTools(repoRoot).vision?.python ?? 'python3';
    const script = [
      'import sys, numpy as np',
      'sys.dont_write_bytecode = True',
      `sys.path.insert(0, ${JSON.stringify(toolsDir)})`,
      'import subject_link',
      'class D:',
      '    def __init__(self, c): self.label = 0; self.confidence = 0.9; self.center = np.array([c, 0.5]); self.size = np.array([0.2, 0.2])',
      '    def difference(self, other): return 0',
      'frames = [[D(0.5)] for _ in range(10)]',
      'chosen = [frames[0][0], frames[1][0], frames[2][0], None, None, None, None, None, None, None]',
      'times = [i * 0.5 for i in range(10)]',
      'def broken_encoder(_batch): raise RuntimeError("corrupt safetensor weights")',
      'rec = subject_link.recover(frames, set(), chosen, times, encoder=broken_encoder)',
      'assert rec == set(), rec',
      'relinked = subject_link.reconnect(frames, {5}, 0, frames[0][0], chosen, times, lambda a, b: 0, encoder=broken_encoder)',
      'assert relinked == {}, relinked',
      'print("OK")',
    ].join('\n');
    try {
      execFileSync(py, ['-I', '-c', 'import numpy'], { stdio: 'ignore' });
    } catch {
      return; // Skip if environment python lacks numpy
    }
    const out = execFileSync(py, ['-I', '-c', script], { encoding: 'utf8' }).trim();
    expect(out).toBe('OK');
  });

  it('upsertAsset bumps jobs.updated_at, probeMediaInfo skips attached cover art & wires signal, and parseLastJsonObject ignores leading stdout noise', async () => {
    const home = tempDir('wb-p2-backend-');
    const configStore = new ConfigStore({ workbenchHome: home });
    const db = new WorkbenchDb(configStore.dbPath);
    const workDir = join(configStore.jobsDir, 'job-upd-1');
    mkdirSync(workDir, { recursive: true });
    db.createJob({
      id: 'job-upd-1',
      title: 'upd-test',
      topic: '',
      voiceMode: 'native_host',
      autoRun: false,
      trimStartSec: 0,
      trimEndSec: 10,
      refAudioText: '',
      workDir,
      anchorStrategy: 'faithful_bg',
      models: { llm: '', image: '', video: '', videoResolution: '720P', tts: '' },
    });
    const rawDb = (db as unknown as { db: { prepare: (sql: string) => { run: (...args: unknown[]) => void } } }).db;
    rawDb.prepare('UPDATE jobs SET updated_at = ? WHERE id = ?').run('2020-01-01T00:00:00.000Z', 'job-upd-1');
    expect(db.getJob('job-upd-1')?.updatedAt).toBe('2020-01-01T00:00:00.000Z');
    db.upsertAsset({
      id: 'a-1',
      jobId: 'job-upd-1',
      role: 'ref_video',
      filename: 'v.mp4',
      relPath: 'inputs/v.mp4',
      mime: 'video/mp4',
      sizeBytes: 123,
    });
    expect(db.getJob('job-upd-1')?.updatedAt).not.toBe('2020-01-01T00:00:00.000Z');
    db.close();

    let capturedSignal: AbortSignal | undefined;
    const fakeStderr = [
      '  Duration: 00:00:12.50, start: 0.000000, bitrate: 1200 kb/s',
      '  Stream #0:0: Video: mjpeg (Baseline), yuvj420p, 300x300 [SAR 1:1 DAR 1:1], 90k tbr, 90k tbn (attached pic)',
      '  Stream #0:1(und): Video: h264 (High), yuv420p, 1080x1920, 30 fps, 30 tbr, 15360 tbn',
      '  Stream #0:2(und): Audio: aac, 48000 Hz, stereo',
    ].join('\n');
    const ac = new AbortController();
    const info = await probeMediaInfo(
      '/tmp/fake.mp4',
      async (_cmd, _args, opts) => {
        capturedSignal = opts?.signal;
        return { code: 1, stdout: '', stderr: fakeStderr };
      },
      'ffmpeg',
      undefined,
      ac.signal,
    );
    expect(capturedSignal).toBeDefined();
    expect(info.width).toBe(1080);
    expect(info.height).toBe(1920);
    expect(info.fps).toBe(30);
    expect(info.hasAudio).toBe(true);

    const noisy = 'OpenCV: warning initializing backend\n[INFO] model loaded\n{"fps":30,"points":[]}\n[libva info] va_close()\n';
    expect(parseLastJsonObject(noisy)).toEqual({ fps: 30, points: [] });
    expect(parseLastJsonObject('not json at all')).toBeNull();
  });
});
