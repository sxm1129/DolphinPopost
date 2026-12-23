import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { JobPlan } from '../../shared/types.ts';
import { ConfigStore } from '../config.ts';
import { WorkbenchDb } from '../db.ts';
import { JobEventHub } from '../event-hub.ts';
import { ReplicationPipeline, type ChildRunner } from '../pipeline.ts';

function setupEnv() {
  const root = mkdtempSync(join(tmpdir(), 'wb-multiclip-'));
  const homeDir = join(root, 'home');
  const workDir = join(root, 'job-1');
  const cliPath = join(root, 'cli.js');
  const genPath = join(root, 'gen.mjs');
  const ttsPath = join(root, 'tts.mjs');
  mkdirSync(join(workDir, 'inputs'), { recursive: true });
  mkdirSync(join(workDir, 'project/assets'), { recursive: true });
  mkdirSync(join(workDir, 'template'), { recursive: true });
  writeFileSync(cliPath, '');
  writeFileSync(genPath, '');
  writeFileSync(ttsPath, '');

  const db = new WorkbenchDb(join(root, 'wb.db'));
  const configStore = new ConfigStore({
    workbenchHome: homeDir,
    env: {
      MAAS_BASE_URL: 'https://maas.example.test',
      MAAS_API_KEY: 'sk-test-secret-key',
      MAAS_LLM_MODEL: 'llm-a',
      MAAS_IMAGE_MODEL: 'img-a',
      MAAS_VIDEO_MODEL: 'vid-a',
      MAAS_TTS_MODEL: 'tts-a',
      POPOST_CLI_PATH: cliPath,
      POPOST_GEN_CMD: genPath,
      POPOST_TTS_CMD: ttsPath,
      POPOST_FFMPEG_BIN: 'ffmpeg',
    },
  });
  const hub = new JobEventHub();
  return { root, workDir, db, configStore, hub };
}

describe('pipeline multi-clip orchestration', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()!();
  });

  it('generates per-segment host clips with isolated beats, reuses unchanged segment cache, and calls composer', async () => {
    const { root, workDir, db, configStore, hub } = setupEnv();
    cleanups.push(() => {
      db.close();
      rmSync(root, { recursive: true, force: true });
    });

    const anchorPath = join(workDir, 'project/assets/host-anchor.png');
    writeFileSync(anchorPath, 'fake-png');
    const refVideo = join(workDir, 'inputs/ref.mp4');
    writeFileSync(refVideo, 'fake-video');
    const refClip = join(workDir, 'inputs/ref-clip.mp4');
    writeFileSync(refClip, 'fake-clip');

    const plan: JobPlan = {
      planVersion: 'v1',
      referenceDurationSec: 22,
      canvasWidth: 576,
      canvasHeight: 1024,
      aspect: '9:16',
      maxClipSec: 15,
      shotCount: 2,
      hasSplitScreen: true,
      anchorPrompt: 'anchor',
      beats: [
        { index: 0, startSec: 0, endSec: 5, originalText: 'a', newText: '第一段台词' },
        { index: 1, startSec: 5, endSec: 10, originalText: 'b', newText: '第一段尾句' },
        { index: 2, startSec: 11, endSec: 21, originalText: 'c', newText: '第二段台词' },
      ],
      shots: [
        {
          id: 'host-seg-01',
          kind: 'host_talk',
          seconds: 11,
          aspect: '9:16',
          prompt: 'host p1',
          segmentIndex: 0,
          timelineStartSec: 0,
          timelineEndSec: 11,
          beatStartIndex: 0,
          beatEndIndex: 1,
        },
        {
          id: 'host-seg-02',
          kind: 'host_talk',
          seconds: 11,
          aspect: '9:16',
          prompt: 'host p2',
          segmentIndex: 1,
          timelineStartSec: 11,
          timelineEndSec: 22,
          beatStartIndex: 2,
          beatEndIndex: 2,
        },
        {
          id: 'cutaway-01',
          kind: 'broll',
          mode: 'cutaway',
          seconds: 4,
          aspect: '9:16',
          prompt: 'cutaway scene',
          splitStartSec: 12,
          splitEndSec: 15,
        },
      ],
    };

    const job = db.createJob({
      id: 'job-1',
      title: 'multi',
      workDir,
      topic: 'test',
      autoRun: false,
      refAudioText: '',
      voiceMode: 'native_host',
      trimStartSec: 0,
      trimEndSec: 22,
      anchorStrategy: 'faithful_bg',
      models: { llm: 'llm-a', image: 'img-a', video: 'vid-a', videoResolution: '480P', tts: 'tts-a' },
    });
    db.upsertAsset({
      id: 'a-ref', jobId: job.id, role: 'ref_video', filename: 'ref.mp4', relPath: 'inputs/ref.mp4', mime: 'video/mp4', sizeBytes: 10,
    });
    db.upsertAsset({
      id: 'a-anc', jobId: job.id, role: 'anchor_image', filename: 'host-anchor.png', relPath: 'project/assets/host-anchor.png', mime: 'image/png', sizeBytes: 8,
    });
    db.updateJob(job.id, { plan, status: 'awaiting_confirm', stage: 'anchor' });

    const genRequests: Array<{ out: string; body: Record<string, unknown> }> = [];
    const runner: ChildRunner = async (cmd, args) => {
      if (args[0]?.endsWith('gen.mjs') && args[1] === 'video') {
        const reqPath = args[2]!;
        const outPath = args[3]!;
        const body = JSON.parse(readFileSync(reqPath, 'utf8')) as Record<string, unknown>;
        genRequests.push({ out: outPath, body });
        writeFileSync(outPath, `mp4-${outPath}`);
        return { code: 0, stdout: '{}', stderr: '' };
      }
      if (cmd === 'ffmpeg') {
        const last = args[args.length - 1] ?? '';
        if (args[0] === '-y' && (last.endsWith('.mp4') || last.endsWith('.tmp') || last.endsWith('.wav'))) {
          writeFileSync(last, 'fake-media');
          return { code: 0, stdout: '', stderr: '' };
        }
        return {
          code: 0,
          stdout: '',
          stderr: 'Duration: 00:00:11.00, start: 0.000000\nStream #0:0: Video: h264, 576x1024, 30 fps\nStream #0:1: Audio: aac, 48000 Hz, stereo',
        };
      }
      if (args[1] === 'video' && args[2] === 'template' && args[3] === 'fill') {
        mkdirSync(join(workDir, 'project'), { recursive: true });
        return { code: 0, stdout: '{"ok":true}', stderr: '' };
      }
      if (args[1] === 'video' && args[2] === 'render') {
        const outIdx = args.indexOf('--out');
        const outRel = args[outIdx + 1]!;
        mkdirSync(join(workDir, 'project/out'), { recursive: true });
        writeFileSync(join(workDir, outRel), 'final-mp4');
        return { code: 0, stdout: '{"ok":true}', stderr: '' };
      }
      return { code: 0, stdout: '{"ok":true}', stderr: '' };
    };

    const pipeline = new ReplicationPipeline({ db, configStore, hub, runner });
    await pipeline.runProduceStage(job.id, new AbortController().signal);
    expect(db.getJob(job.id)?.errorMessage).toBeNull();

    expect(genRequests).toHaveLength(3);
    const req1 = genRequests.find((r) => r.out.endsWith('host-seg-01.mp4'))!;
    const req2 = genRequests.find((r) => r.out.endsWith('host-seg-02.mp4'))!;
    const reqCut = genRequests.find((r) => r.out.endsWith('cutaway-01.mp4'))!;
    expect(String(req1.body.prompt)).toContain('第一段台词');
    expect(String(req1.body.prompt)).not.toContain('第二段台词');
    expect(String(req2.body.prompt)).toContain('第二段台词');
    expect(String(req2.body.prompt)).not.toContain('第一段台词');
    expect(req1.body.firstFrame).toBe(anchorPath);
    expect(req2.body.firstFrame).toBe(anchorPath);
    expect(reqCut.body.audio).toBe(false);
    expect(existsSync(join(workDir, 'project/assets/host-talk-composite.mp4'))).toBe(true);

    // Edit only segment 2 prompt and rerun: segment 1 & cutaway must be reused from fingerprint cache!
    genRequests.length = 0;
    const updatedPlan: JobPlan = {
      ...plan,
      planVersion: 'v2',
      shots: plan.shots.map((s) => (s.id === 'host-seg-02' ? { ...s, prompt: 'host p2 edited' } : s)),
    };
    db.updateJob(job.id, { plan: updatedPlan, status: 'awaiting_confirm', stage: 'anchor' });
    await pipeline.runProduceStage(job.id, new AbortController().signal);
    expect(genRequests).toHaveLength(1);
    expect(genRequests[0]!.out.endsWith('host-seg-02.mp4')).toBe(true);
  });
});
