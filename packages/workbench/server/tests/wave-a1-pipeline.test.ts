import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createRecipeForPreset } from '../../shared/recipe.ts';
import { ConfigStore } from '../config.ts';
import { WorkbenchDb } from '../db.ts';
import { JobEventHub } from '../event-hub.ts';
import { ReplicationPipeline, type ChildRunner } from '../pipeline.ts';
import { editInputKey } from '../source-edit.ts';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) {
    const dir = dirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('Wave A1 pipeline regressions', () => {
  it('excludes expected zero-caption fill warning from runLimitations and logs it at info level on source_edit', async () => {
    const runCase = async (opts: { anchorStrategy: 'source_edit' | 'raw_original'; beats: Array<{ index: number; startSec: number; endSec: number; originalText: string; newText: string; maxChars: number }> }) => {
      const dir = mkdtempSync(join(tmpdir(), 'wb-a1-pipe-'));
      dirs.push(dir);
      const workDir = join(dir, 'jobs/job-a1');
      mkdirSync(join(workDir, 'inputs'), { recursive: true });
      mkdirSync(join(workDir, 'ref'), { recursive: true });
      mkdirSync(join(workDir, 'template'), { recursive: true });
      writeFileSync(join(workDir, 'inputs/ref_video.mp4'), 'FAKE_SRC');
      writeFileSync(join(workDir, 'inputs/ref-clip.mp4'), 'FAKE_CLIP');
      writeFileSync(join(workDir, 'inputs/person_image.png'), 'FAKE_PNG');
      writeFileSync(join(workDir, 'ref/measure.json'), JSON.stringify({ source: { width: 1080, height: 1920, fps: 30, duration: 6 } }));
      writeFileSync(
        join(workDir, 'template/template.json'),
        JSON.stringify({
          canvas: { width: 1080, height: 1920, fps: 30 },
          shots: [{ frames: 180 }],
          captions: {
            beats: opts.beats.map((b) => ({
              start: Math.round(b.startSec * 30),
              end: Math.round(b.endSec * 30),
              text: b.originalText,
            })),
          },
        }),
      );

      const configStore = new ConfigStore({
        workbenchHome: dir,
        env: { HOME: dir, MAAS_BASE_URL: 'https://maas.example', MAAS_API_KEY: 'sk-test-a1', POPOST_FFMPEG: 'ffmpeg' },
      });
      const db = new WorkbenchDb(':memory:');
      const hub = new JobEventHub();
      const withVoice = opts.anchorStrategy === 'source_edit' && opts.beats.length > 0;
      const recipe = withVoice ? createRecipeForPreset('portrait_swap') : undefined;
      if (recipe) recipe.audioMix.mode = 'replace_voice_keep_bgm';
      if (withVoice) writeFileSync(join(workDir, 'inputs/ref_audio.wav'), 'FAKE_AUDIO');
      db.createJob({
        id: 'job-a1',
        title: 'A1 zero caption',
        topic: '换人测试',
        voiceMode: withVoice ? 'clone_narration' : 'native_host',
        autoRun: false,
        trimStartSec: 0,
        trimEndSec: 6,
        anchorStrategy: opts.anchorStrategy,
        editTarget: opts.anchorStrategy === 'source_edit' ? 'person' : 'auto',
        ...(recipe ? { recipe } : {}),
        refAudioText: '',
        models: { llm: 'demo-llm', image: 'demo-img', video: 'demo-vid', videoResolution: '720P', tts: withVoice ? 'demo-tts' : '' },
        workDir,
      });
      if (withVoice) {
        db.upsertAsset({ id: 'ra1', jobId: 'job-a1', role: 'ref_audio', filename: 'ref.wav', relPath: 'inputs/ref_audio.wav', mime: 'audio/wav', sizeBytes: 10 });
      }
      db.upsertAsset({ id: 'v1', jobId: 'job-a1', role: 'ref_video', filename: 'ref.mp4', relPath: 'inputs/ref_video.mp4', mime: 'video/mp4', sizeBytes: 8 });
      db.upsertAsset({ id: 'c1', jobId: 'job-a1', role: 'ref_clip', filename: 'ref-clip.mp4', relPath: 'inputs/ref-clip.mp4', mime: 'video/mp4', sizeBytes: 9 });
      db.upsertAsset({ id: 'p1', jobId: 'job-a1', role: 'person_image', filename: 'p.png', relPath: 'inputs/person_image.png', mime: 'image/png', sizeBytes: 8 });
      if (opts.anchorStrategy === 'raw_original') {
        mkdirSync(join(workDir, 'project/assets'), { recursive: true });
        writeFileSync(join(workDir, 'project/assets/host-anchor.png'), 'ANCHOR');
        db.upsertAsset({ id: 'a1', jobId: 'job-a1', role: 'anchor_image', filename: 'host-anchor.png', relPath: 'project/assets/host-anchor.png', mime: 'image/png', sizeBytes: 6 });
      }
      const current = db.getJob('job-a1')!;
      const planKey = opts.anchorStrategy === 'source_edit' ? editInputKey(current) : undefined;
      db.updateJob('job-a1', {
        status: 'awaiting_confirm',
        stage: 'plan',
        plan: {
          referenceDurationSec: 6,
          shotCount: 1,
          hasSplitScreen: false,
          anchorPrompt: 'prompt',
          beats: opts.beats,
          ...(planKey ? { editInputKey: planKey } : {}),
          shots: [{ id: opts.anchorStrategy === 'source_edit' ? 'source-edit' : 'host-01', kind: 'host_talk', seconds: 6, aspect: '9:16', prompt: 'replace' }],
        },
      });

      const zeroMsg = 'The fill has 0 caption lines; continuing without subtitles.';
      const runner: ChildRunner = async (cmd, args) => {
        const joined = args.join(' ');
        if (cmd === 'ffmpeg' && args[0] === '-i') {
          return { code: 1, stdout: '', stderr: 'Duration: 00:00:06.00, Video: h264, 1080x1920, 30 fps' };
        }
        if (cmd === 'ffmpeg' && args.length > 2) {
          const outPath = args[args.length - 1]!;
          if (outPath.endsWith('.mp4') || outPath.endsWith('.tmp')) {
            writeFileSync(outPath, 'MUXED_MP4');
          }
          return { code: 0, stdout: '', stderr: '' };
        }
        if (joined.includes('gen.mjs video')) {
          writeFileSync(args[3]!, 'VIDEO_MP4');
          return { code: 0, stdout: '{}', stderr: '' };
        }
        if (joined.includes('template fill')) {
          return {
            code: 0,
            stdout: JSON.stringify({
              ok: true,
              problems: [{ level: 'warning', message: zeroMsg }],
              notes: [],
            }),
            stderr: '',
          };
        }
        if (joined.includes('video render')) {
          mkdirSync(join(workDir, 'project/out'), { recursive: true });
          writeFileSync(join(workDir, 'project/out/final.mp4'), 'FINAL');
          return { code: 0, stdout: '{}', stderr: '' };
        }
        if (joined.includes('video look')) {
          return { code: 0, stdout: '{}', stderr: '' };
        }
        if (!existsSync(join(workDir, 'project/out'))) mkdirSync(join(workDir, 'project/out'), { recursive: true });
        return { code: 0, stdout: '{}', stderr: '' };
      };

      const pipe = new ReplicationPipeline({
        db,
        configStore,
        hub,
        runner,
      });
      // Prevent local quality ffprobe call from failing on fake bytes
      pipe.reviewOutput = async () => ({} as Awaited<ReturnType<ReplicationPipeline['reviewOutput']>>);
      try {
        await pipe.runProduceStage(
          'job-a1',
          new AbortController().signal,
          [],
          opts.anchorStrategy === 'source_edit' ? () => true : undefined,
        );
        const done = db.getJob('job-a1')!;
        expect(done.status, done.errorMessage ?? 'missing errorMessage').toBe('completed');
        const events = db.listEvents('job-a1', 50);
        return {
          zeroMsg,
          limitations: done.result?.limitations ?? [],
          fillEvent: events.find((e) => e.stage === 'fill' && e.message === zeroMsg),
        };
      } finally {
        db.close();
      }
    };

    const editingZero = await runCase({ anchorStrategy: 'source_edit', beats: [] });
    expect(editingZero.limitations).not.toContain(editingZero.zeroMsg);
    expect(editingZero.fillEvent?.level).toBe('info');

    const remakeZero = await runCase({ anchorStrategy: 'raw_original', beats: [] });
    expect(remakeZero.limitations).toContain(remakeZero.zeroMsg);
    expect(remakeZero.fillEvent?.level).toBe('warn');

    const editingWithBeats = await runCase({
      anchorStrategy: 'source_edit',
      beats: [{ index: 0, startSec: 0, endSec: 6, originalText: '原文', newText: '新文', maxChars: 12 }],
    });
    expect(editingWithBeats.limitations).toContain(editingWithBeats.zeroMsg);
    expect(editingWithBeats.fillEvent?.level).toBe('warn');
  });

  it('releases pre-reserved budget rows when stillConfirmed returns false in runProduceStage', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wb-p1-release-'));
    dirs.push(dir);
    const workDir = join(dir, 'jobs/job-rel');
    mkdirSync(join(workDir, 'inputs'), { recursive: true });
    writeFileSync(join(workDir, 'inputs/ref_video.mp4'), 'FAKE_SRC');
    writeFileSync(join(workDir, 'inputs/ref-clip.mp4'), 'FAKE_CLIP');
    writeFileSync(join(workDir, 'inputs/person_image.png'), 'FAKE_PNG');
    const configStore = new ConfigStore({
      workbenchHome: dir,
      env: { HOME: dir, MAAS_BASE_URL: 'https://maas.example', MAAS_API_KEY: 'sk-test-rel', POPOST_FFMPEG: 'ffmpeg' },
    });
    const db = new WorkbenchDb(':memory:');
    const hub = new JobEventHub();
    db.createJob({
      id: 'job-rel',
      title: 'budget release',
      topic: '换人',
      voiceMode: 'native_host',
      autoRun: false,
      trimStartSec: 0,
      trimEndSec: 6,
      anchorStrategy: 'source_edit',
      editTarget: 'person',
      refAudioText: '',
      models: { llm: 'demo-llm', image: 'demo-img', video: 'demo-vid', videoResolution: '720P', tts: '' },
      workDir,
    });
    db.upsertAsset({ id: 'v1', jobId: 'job-rel', role: 'ref_video', filename: 'ref.mp4', relPath: 'inputs/ref_video.mp4', mime: 'video/mp4', sizeBytes: 8 });
    db.upsertAsset({ id: 'c1', jobId: 'job-rel', role: 'ref_clip', filename: 'ref-clip.mp4', relPath: 'inputs/ref-clip.mp4', mime: 'video/mp4', sizeBytes: 9 });
    db.upsertAsset({ id: 'p1', jobId: 'job-rel', role: 'person_image', filename: 'p.png', relPath: 'inputs/person_image.png', mime: 'image/png', sizeBytes: 8 });
    const current = db.getJob('job-rel')!;
    db.updateJob('job-rel', {
      status: 'queued',
      stage: 'video_gen',
      plan: {
        referenceDurationSec: 6,
        shotCount: 1,
        hasSplitScreen: false,
        anchorPrompt: 'prompt',
        beats: [],
        editInputKey: editInputKey(current),
        shots: [{ id: 'source-edit', kind: 'host_talk', seconds: 6, aspect: '9:16', prompt: 'replace' }],
      },
    });
    db.reserveBudgetBatch(
      [{ jobId: 'job-rel', unitId: 'video:host', amount: 5, currency: 'USD', billableUnits: 1 }],
      { maxDailyAmountByCurrency: { USD: 5 }, maxBillableUnitsPerJob: 1, maxDailyBillableUnits: 1 },
    );
    const pipe = new ReplicationPipeline({
      db,
      configStore,
      hub,
      runner: async () => ({ code: 0, stdout: '{}', stderr: '' }),
    });
    try {
      await pipe.runProduceStage('job-rel', new AbortController().signal, [], () => false);
      expect(db.getJob('job-rel')?.status).toBe('awaiting_confirm');
      const summary = db.getBudgetSummary(
        { maxDailyAmountByCurrency: { USD: 5 }, maxBillableUnitsPerJob: 1, maxDailyBillableUnits: 1 },
        { jobId: 'job-rel' },
      );
      expect(summary.dailyByCurrency.find((c) => c.currency === 'USD')?.used ?? 0).toBe(0);
      expect(summary.dailyBillableUnitsUsed).toBe(0);
      expect(summary.jobBillableUnitsUsed).toBe(0);
      expect(summary.orphanedCount).toBe(0);
    } finally {
      db.close();
    }
  });
});
