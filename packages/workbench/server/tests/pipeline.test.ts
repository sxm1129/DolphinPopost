import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ConfigStore } from '../config.ts';
import { WorkbenchDb } from '../db.ts';
import { JobEventHub } from '../event-hub.ts';
import { classifyModels } from '../maas-client.ts';
import {
  buildToolEnv,
  MAX_SINGLE_CLIP_SEC,
  nearestAspectRatio,
  parseTimelineMd,
  readStructuredAnalysis,
  ReplicationPipeline,
  type ChildRunner,
} from '../pipeline.ts';
import { checkLoopbackCsrf } from '../router.ts';

const dirs: string[] = [];
function makeTempDir(prefix = 'wb-pipe-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length) {
    const d = dirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

function createTestHarness(opts: {
  voiceMode?: 'native_host' | 'clone_narration';
  autoRun?: boolean;
  trimStartSec?: number;
  trimEndSec?: number;
  withPerson?: boolean;
  withRefAudio?: boolean;
  extraEnv?: NodeJS.ProcessEnv;
} = {}) {
  const dir = makeTempDir();
  const workDir = join(dir, 'jobs/job-test');
  mkdirSync(join(workDir, 'inputs'), { recursive: true });
  writeFileSync(join(workDir, 'inputs/ref_video.mp4'), 'FAKE_MP4_V1');
  if (opts.withPerson !== false) {
    writeFileSync(join(workDir, 'inputs/person_image.png'), 'FAKE_PNG_V1');
  }
  if (opts.withRefAudio) {
    writeFileSync(join(workDir, 'inputs/ref_audio.wav'), 'FAKE_REF_AUDIO_V1');
  }

  const configStore = new ConfigStore({
    workbenchHome: dir,
    env: {
      HOME: dir,
      MAAS_BASE_URL: 'https://maas.example',
      MAAS_API_KEY: 'sk-test-123456',
      ...(opts.extraEnv ?? {}),
    },
  });
  const db = new WorkbenchDb(':memory:');
  const hub = new JobEventHub();

  db.createJob({
    id: 'job-test',
    title: 'Test',
    topic: '新能源家庭 SUV',
    voiceMode: opts.voiceMode ?? 'native_host',
    autoRun: opts.autoRun ?? false,
    trimStartSec: opts.trimStartSec ?? 0,
    trimEndSec: opts.trimEndSec ?? 10.7,
    anchorStrategy: 'faithful_bg',
    refAudioText: '参考干声文本',
    models: {
      llm: 'demo-llm',
      image: 'demo-img',
      video: 'demo-vid',
      videoResolution: '480P',
      tts: 'demo-tts',
    },
    workDir,
  });
  db.upsertAsset({
    id: 'a-vid',
    jobId: 'job-test',
    role: 'ref_video',
    filename: 'ref.mp4',
    relPath: 'inputs/ref_video.mp4',
    mime: 'video/mp4',
    sizeBytes: 11,
  });
  if (opts.withPerson !== false) {
    db.upsertAsset({
      id: 'a-img',
      jobId: 'job-test',
      role: 'person_image',
      filename: 'host.png',
      relPath: 'inputs/person_image.png',
      mime: 'image/png',
      sizeBytes: 11,
    });
  }
  if (opts.withRefAudio) {
    db.upsertAsset({
      id: 'a-aud',
      jobId: 'job-test',
      role: 'ref_audio',
      filename: 'voice.wav',
      relPath: 'inputs/ref_audio.wav',
      mime: 'audio/wav',
      sizeBytes: 17,
    });
  }

  return { dir, workDir, configStore, db, hub };
}

function makeStandardFetch(beats = [
  { index: 0, newText: '最近大家发现了吗' },
  { index: 1, newText: '新能源家庭SUV' },
]): typeof fetch {
  return async (input) => {
    const url = String(input);
    if (url.includes('/v1/chat/completions')) {
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  beats,
                  anchorPrompt: '室内书房定妆照',
                  brollPrompt: '新能源 SUV 航拍车流',
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response(JSON.stringify({ data: { output_price_per_m: '14.26' } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
}

describe('ReplicationPipeline & helpers', () => {
  it('parses Popost timeline.md beats with on camera, spoken only, combined flags, and escaped quotes without false split-screen', () => {
    const md = `# Timeline
## Beats
0 0.00-1.50 "最近列位发现了吗"
1 1.50-2.50 on camera "咱身边换\\"新能源\\"了"
2 2.50-4.30 spoken only on camera "国产大七座SUV" (unsure)
3 4.30-6.00 on camera spoken only "反序标记\\\\路径"
4 6.00-7.50 spoken only "纯旁白句子"
## Shots
#01 0.00-1.60 @0-48 | in start
#02 1.60-5.53 @48-166 | in wipe down 3f
#03 5.53-10.70 @166-321 | in cut
`;
    const parsed = parseTimelineMd(md);
    expect(parsed.beats).toHaveLength(5);
    expect(parsed.beats[0]?.originalText).toBe('最近列位发现了吗');
    expect(parsed.beats[1]?.originalText).toBe('咱身边换"新能源"了');
    expect(parsed.beats[2]?.originalText).toBe('国产大七座SUV');
    expect(parsed.beats[3]?.originalText).toBe('反序标记\\路径');
    expect(parsed.beats[4]?.originalText).toBe('纯旁白句子');
    expect(parsed.shotCount).toBe(3);
    expect(parsed.hasSplitScreen).toBe(false);
    expect(parsed.splitStartSec).toBeUndefined();
  });

  it('reads structured template.json, slots.json, measure.json, and inset.json accurately (including 16:9 landscape & non-split-screen)', () => {
    const workDir = makeTempDir('wb-struct-');
    mkdirSync(join(workDir, 'template'), { recursive: true });
    mkdirSync(join(workDir, 'ref'), { recursive: true });

    writeFileSync(
      join(workDir, 'template/template.json'),
      JSON.stringify({
        canvas: { width: 1920, height: 1080, fps: 30 },
        frames: 300,
        shots: [{ frames: 90 }, { frames: 120 }, { frames: 90 }],
        captions: {
          script: 'cjk',
          beats: [
            { start: 0, end: 60, speech: 'on-camera' },
            { start: 60, end: 150, speech: 'on-camera' },
          ],
        },
      }),
    );
    writeFileSync(
      join(workDir, 'template/slots.json'),
      JSON.stringify({
        shots: [{ frames: 90 }, { frames: 120 }, { frames: 90 }],
        captions: {
          capacity: { cjk: 16, latin: 32, lines: 1, measured: true },
          lines: [
            { beat: [0, 60], max: { cjk: 14, latin: 28 }, example: { text: '横屏第一句口播', chars: 7 } },
            { beat: [60, 150], max: { cjk: 18, latin: 36 }, example: { text: '横屏第二句讲解', chars: 7 } },
          ],
        },
      }),
    );
    writeFileSync(
      join(workDir, 'ref/measure.json'),
      JSON.stringify({
        source: { width: 1920, height: 1080, fps: 30, frames: 300, duration: 10 },
      }),
    );

    const withoutInset = readStructuredAnalysis(workDir);
    expect(withoutInset.canvasWidth).toBe(1920);
    expect(withoutInset.canvasHeight).toBe(1080);
    expect(nearestAspectRatio(withoutInset.canvasWidth!, withoutInset.canvasHeight!)).toBe('16:9');
    expect(withoutInset.shotCount).toBe(3);
    expect(withoutInset.hasSplitScreen).toBe(false);
    expect(withoutInset.beats).toHaveLength(2);
    expect(withoutInset.beats[0]?.originalText).toBe('横屏第一句口播');
    expect(withoutInset.beats[0]?.maxChars).toBe(14);
    expect(withoutInset.beats[1]?.maxChars).toBe(18);
    expect(withoutInset.beats[1]?.startSec).toBe(2);
    expect(withoutInset.beats[1]?.endSec).toBe(5);

    // Static decorative frame (kind: 'frame' from describe/inset.ts) must NOT trigger B-roll split-screen
    writeFileSync(
      join(workDir, 'ref/inset.json'),
      JSON.stringify({
        kind: 'frame',
        box: [0.5, 0.1, 0.45, 0.8],
        pixels: [960, 108, 864, 864],
        shots: 2,
        of: 3,
      }),
    );
    expect(readStructuredAnalysis(workDir).hasSplitScreen).toBe(false);

    // Explicit non-frame/non-bars inset region enables split-screen with shot 2 window fallback
    writeFileSync(
      join(workDir, 'ref/inset.json'),
      JSON.stringify({
        kind: 'split',
        box: [0.5, 0.1, 0.45, 0.8],
        pixels: [960, 108, 864, 864],
        shots: 2,
        of: 3,
      }),
    );
    const withInset = readStructuredAnalysis(workDir);
    expect(withInset.hasSplitScreen).toBe(true);
    expect(withInset.splitStartSec).toBe(3);
    expect(withInset.splitEndSec).toBe(7);

    // Black letterbox bars (kind: 'bars') must NOT trigger split-screen
    writeFileSync(
      join(workDir, 'ref/inset.json'),
      JSON.stringify({ kind: 'bars', box: [0, 0.15, 1, 0.7], pixels: [0, 162, 1920, 756], shots: 3, of: 3 }),
    );
    expect(readStructuredAnalysis(workDir).hasSplitScreen).toBe(false);
  });

  it('classifies MaaS models into llm/image/video/tts groups', () => {
    const grouped = classifyModels([
      'demo/chat-pro',
      'demo/image-gen-v2',
      'demo/video-gen-fast',
      'demo/tts-clone-v2',
      'demo/text-embedding-v4',
    ]);
    expect(grouped.llm).toEqual(['demo/chat-pro']);
    expect(grouped.image).toEqual(['demo/image-gen-v2']);
    expect(grouped.video).toEqual(['demo/video-gen-fast']);
    expect(grouped.tts).toEqual(['demo/tts-clone-v2']);
  });

  it('isolates POPOST_API_KEY, POPOST_HOME, and POPOST_VIDEO_CACHE=off in buildToolEnv and passes safe CLI flags', async () => {
    const { workDir, configStore, db, hub } = createTestHarness();
    const resolved = configStore.getResolved();
    const envCheck = buildToolEnv(resolved, resolved.defaults, null, undefined, workDir);
    expect(envCheck.POPOST_API_KEY).toBe('');
    expect(envCheck.POPOST_HOME).toBe(join(workDir, '.popost-home'));
    expect(existsSync(join(workDir, '.popost-home'))).toBe(true);
    expect(envCheck.POPOST_VIDEO_CACHE).toBe('off');
    expect(envCheck.POPOST_FFMPEG).toBe(resolved.tools.ffmpegBin);

    const recordedCalls: Array<{ cmd: string; args: readonly string[]; env?: NodeJS.ProcessEnv }> = [];
    const runner: ChildRunner = async (cmd, args, opts) => {
      recordedCalls.push({ cmd, args: [...args], env: opts?.env });
      const joined = args.join(' ');
      if (cmd === 'ffmpeg' && joined.includes('ref-clip.mp4.tmp')) {
        writeFileSync(args[args.length - 1]!, 'TRIMMED_ATOMIC');
        return { code: 0, stdout: '', stderr: '' };
      }
      if (cmd === 'ffmpeg' && args[0] === '-i') {
        return { code: 1, stdout: '', stderr: 'Duration: 00:00:10.70, Video: h264, 1920x1080, 30 fps' };
      }
      if (cmd === 'ffmpeg' && joined.includes('.speech.wav')) {
        writeFileSync(args[args.length - 1]!, 'REAL_WAV_DATA');
        return { code: 0, stdout: '', stderr: '' };
      }
      if (joined.includes('video describe')) {
        mkdirSync(join(workDir, 'ref'), { recursive: true });
        writeFileSync(
          join(workDir, 'ref/timeline.md'),
          `0 0.00-1.50 on camera "最近列位发现了吗"\n1 1.50-5.00 on camera "国产大七座MPV"\n#01 0.00-1.50\n#02 1.50-5.00\n#03 5.00-10.70\n`,
        );
        writeFileSync(
          join(workDir, 'ref/measure.json'),
          JSON.stringify({ source: { width: 1920, height: 1080, fps: 30, frames: 321, duration: 10.7 } }),
        );
        return { code: 0, stdout: '{"ok":true}', stderr: '' };
      }
      if (joined.includes('template save')) {
        mkdirSync(join(workDir, 'template'), { recursive: true });
        writeFileSync(
          join(workDir, 'template/template.json'),
          JSON.stringify({
            canvas: { width: 1920, height: 1080, fps: 30 },
            frames: 321,
            shots: [{ frames: 45 }, { frames: 105 }, { frames: 171 }],
            captions: {
              script: 'cjk',
              beats: [
                { start: 0, end: 45, speech: 'on-camera' },
                { start: 45, end: 150, speech: 'on-camera' },
              ],
            },
          }),
        );
        writeFileSync(
          join(workDir, 'template/slots.json'),
          JSON.stringify({
            shots: [{ frames: 45 }, { frames: 105 }, { frames: 171 }],
            captions: {
              capacity: { cjk: 16, latin: 32, lines: 1, measured: true },
              lines: [
                { beat: [0, 45], max: { cjk: 16, latin: 32 }, example: { text: '最近列位发现了吗', chars: 8 } },
                { beat: [45, 150], max: { cjk: 16, latin: 32 }, example: { text: '国产大七座MPV', chars: 8 } },
              ],
            },
          }),
        );
        return { code: 0, stdout: '{"ok":true}', stderr: '' };
      }
      if (joined.includes('gen.mjs image')) {
        writeFileSync(args[3]!, 'ANCHOR_PNG');
        return { code: 0, stdout: '{"credits":0}', stderr: '' };
      }
      if (joined.includes('gen.mjs video')) {
        writeFileSync(args[3]!, 'VIDEO_MP4');
        return { code: 0, stdout: '{"credits":0}', stderr: '' };
      }
      if (joined.includes('speech-check')) {
        return { code: 0, stdout: JSON.stringify({ ok: true, clips: [{ share: 0.96 }] }), stderr: '' };
      }
      if (joined.includes('video render')) {
        mkdirSync(join(workDir, 'project/out'), { recursive: true });
        writeFileSync(join(workDir, 'project/out/final.mp4'), 'FINAL_MP4');
        return { code: 0, stdout: '{"ok":true}', stderr: '' };
      }
      if (joined.includes('video look')) {
        mkdirSync(join(workDir, 'review/shots'), { recursive: true });
        writeFileSync(join(workDir, 'review/shots/shot-01.jpg'), 'JPG_BYTES');
        return { code: 0, stdout: JSON.stringify({ ok: true, sheets: [{ file: 'review/shots/shot-01.jpg', shot: 1, pictures: [] }] }), stderr: '' };
      }
      return { code: 0, stdout: '{"ok":true}', stderr: '' };
    };

    const pipeline = new ReplicationPipeline({
      db,
      configStore,
      hub,
      runner,
      fetchImpl: makeStandardFetch(),
    });
    const ac = new AbortController();

    await pipeline.runAnalyzeStage('job-test', ac.signal);
    const afterAnalyze = db.getJob('job-test');
    expect(afterAnalyze?.status).toBe('awaiting_confirm');
    expect(afterAnalyze?.plan?.planVersion).toBeTruthy();
    expect(afterAnalyze?.plan?.canvasWidth).toBe(1920);
    expect(afterAnalyze?.plan?.canvasHeight).toBe(1080);
    expect(afterAnalyze?.plan?.aspect).toBe('16:9');
    expect(afterAnalyze?.plan?.maxClipSec).toBe(MAX_SINGLE_CLIP_SEC);
    expect(afterAnalyze?.plan?.hasSplitScreen).toBe(false);
    expect(afterAnalyze?.plan?.shots).toHaveLength(1);
    expect(afterAnalyze?.plan?.shots[0]?.aspect).toBe('16:9');
    expect(afterAnalyze?.plan?.beats[0]?.maxChars).toBe(16);
    expect(afterAnalyze?.plan?.beats[1]?.newText).toBe('新能源家庭SUV');
    expect(afterAnalyze?.estimate?.totalCny).toBeGreaterThan(0);

    // Verify atomic trim renamed .tmp -> final ref-clip.mp4
    expect(existsSync(join(workDir, 'inputs/ref-clip.mp4'))).toBe(true);
    expect(existsSync(join(workDir, 'inputs/ref-clip.mp4.tmp'))).toBe(false);

    // Verify describe args & isolated env
    const describeCall = recordedCalls.find((c) => c.args.includes('describe'));
    expect(describeCall?.args).toContain('--no-sound-analysis');
    expect(describeCall?.args).toContain('--no-speech');
    expect(describeCall?.env?.POPOST_API_KEY).toBe('');
    expect(describeCall?.env?.POPOST_HOME).toBe(join(workDir, '.popost-home'));
    expect(describeCall?.env?.POPOST_VIDEO_CACHE).toBe('off');

    const marker = readFileSync(join(workDir, 'template/.speech-kind'), 'utf8').trim();
    expect(marker).toMatch(/^[a-f0-9]{16}:on-camera$/);

    // Seed a stale speechShare from a prior ASR run; re-producing without POPOST_ASR_CMD must clear it.
    db.updateJob('job-test', { result: { speechShare: 0.95 } });
    await pipeline.runProduceStage('job-test', ac.signal);
    const afterProduce = db.getJob('job-test');
    expect(afterProduce?.status).toBe('completed');
    expect(afterProduce?.result?.outputMp4Url).toContain('final.mp4');
    // Without local POPOST_ASR_CMD, speech-check is skipped gracefully (never crashing exit 2 after video gen)
    expect(recordedCalls.some((c) => c.args.includes('speech-check'))).toBe(false);
    expect(afterProduce?.result?.speechShare).toBeUndefined();
    expect(afterProduce?.result?.limitations?.some((l) => l.includes('POPOST_ASR_CMD'))).toBe(true);
    expect(afterProduce?.result?.reviewSheetUrl).toContain('review/shots/shot-01.jpg');

    // Multi-shot without inset.json must NOT generate broll
    const videoGenCalls = recordedCalls.filter((c) => c.args.join(' ').includes('gen.mjs video'));
    expect(videoGenCalls).toHaveLength(1);

    // Render MUST pass --cloud off, and look MUST NOT pass --unseen
    const renderCall = recordedCalls.find((c) => c.args.includes('render'));
    expect(renderCall?.args).toContain('--cloud');
    expect(renderCall?.args[renderCall.args.indexOf('--cloud') + 1]).toBe('off');
    const lookCall = recordedCalls.find((c) => c.args.includes('look'));
    expect(lookCall?.args).not.toContain('--unseen');

    hub.close();
    db.close();
  });

  it('reconciles voiceMode switch (native_host -> clone_narration), cleans stale .speech.* sidecars, mutes fill/ffmpeg, registers voice.m4a, and clears missing reviewSheetUrl', async () => {
    const { workDir, configStore, db, hub } = createTestHarness({
      voiceMode: 'native_host',
      withRefAudio: true,
    });

    // Simulate post-analyze state under native_host with leftover native_host sidecars & stale reviewSheetUrl
    mkdirSync(join(workDir, 'template'), { recursive: true });
    mkdirSync(join(workDir, 'ref'), { recursive: true });
    mkdirSync(join(workDir, 'generated'), { recursive: true });
    mkdirSync(join(workDir, 'project/assets'), { recursive: true });
    writeFileSync(join(workDir, 'inputs/ref-clip.mp4'), 'TRIMMED');
    writeFileSync(join(workDir, 'inputs/ref-clip.key'), 'deadbeef12345678');
    writeFileSync(join(workDir, 'template/.speech-kind'), 'deadbeef12345678:on-camera');
    writeFileSync(join(workDir, 'project/assets/host-talk.mp4.speech.json'), '{"mode":"native"}');
    writeFileSync(join(workDir, 'project/assets/host-talk.mp4.speech.wav'), 'OLD_WAV');
    writeFileSync(join(workDir, 'project/assets/host-talk.mp4.speech-observed.json'), '{"version":1}');
    writeFileSync(join(workDir, 'generated/old.speech.json'), '{}');

    db.updateJob('job-test', {
      voiceMode: 'clone_narration',
      plan: {
        planVersion: 'v1',
        referenceDurationSec: 8,
        canvasWidth: 1080,
        canvasHeight: 1920,
        aspect: '9:16',
        maxClipSec: 15,
        shotCount: 2,
        hasSplitScreen: true,
        splitStartSec: 2,
        splitEndSec: 5,
        anchorPrompt: '定妆照',
        beats: [{ index: 0, startSec: 0, endSec: 4, originalText: '原文', newText: '新旁白台词', maxChars: 16 }],
        shots: [
          { id: 'host-talk', kind: 'host_talk', seconds: 8, aspect: '9:16', prompt: '主口播' },
          { id: 'broll', kind: 'broll', seconds: 4, aspect: '16:9', prompt: '产品空镜', splitStartSec: 2, splitEndSec: 5 },
        ],
      },
      result: { reviewSheetUrl: '/api/jobs/job-test/files/review/unseen/shot-01.jpg' },
    });

    const callOrder: string[] = [];
    let compositeFfmpegArgs: readonly string[] = [];
    let speechSidecarsExistedDuringFill = false;

    const runner: ChildRunner = async (cmd, args) => {
      const joined = args.join(' ');
      if (joined.includes('speech-kind confirm')) {
        callOrder.push(`speech-kind:${args[args.length - 1]}`);
        return { code: 0, stdout: '{"ok":true}', stderr: '' };
      }
      if (joined.includes('template save')) {
        callOrder.push('template-save');
        return { code: 0, stdout: '{"ok":true}', stderr: '' };
      }
      if (joined.includes('gen.mjs video')) {
        callOrder.push('video-gen');
        writeFileSync(args[3]!, 'CLIP_MP4');
        return { code: 0, stdout: '{"credits":0}', stderr: '' };
      }
      if (cmd === 'ffmpeg' && joined.includes('host-talk-composite.mp4')) {
        compositeFfmpegArgs = [...args];
        writeFileSync(args[args.length - 1]!, 'COMP_MP4');
        return { code: 0, stdout: '', stderr: '' };
      }
      if (cmd === 'ffmpeg' && args[0] === '-i') {
        return { code: 1, stdout: '', stderr: 'Duration: 00:00:08.00' };
      }
      if (joined.includes('template fill')) {
        speechSidecarsExistedDuringFill =
          existsSync(join(workDir, 'project/assets/host-talk.mp4.speech.json')) ||
          existsSync(join(workDir, 'project/assets/host-talk.mp4.speech.wav')) ||
          existsSync(join(workDir, 'project/assets/host-talk.mp4.speech-observed.json')) ||
          existsSync(join(workDir, 'generated/old.speech.json'));
        // Popost writes narration audio to project/assets/voice.m4a
        writeFileSync(join(workDir, 'project/assets/voice.m4a'), 'M4A_AUDIO_BYTES');
        return { code: 0, stdout: '{"ok":true}', stderr: '' };
      }
      if (joined.includes('video render')) {
        mkdirSync(join(workDir, 'project/out'), { recursive: true });
        writeFileSync(join(workDir, 'project/out/final.mp4'), 'FINAL_MP4');
        return { code: 0, stdout: '{"ok":true}', stderr: '' };
      }
      if (joined.includes('video look')) {
        // Simulate contact sheet absent -> must clear stale reviewSheetUrl
        return { code: 0, stdout: '{"ok":true,"sheets":[]}', stderr: '' };
      }
      return { code: 0, stdout: '{"ok":true}', stderr: '' };
    };

    const pipeline = new ReplicationPipeline({ db, configStore, hub, runner, fetchImpl: makeStandardFetch() });
    await pipeline.runProduceStage('job-test', new AbortController().signal);

    // speech-kind confirm & template save MUST run BEFORE paid video-gen!
    expect(callOrder.slice(0, 3)).toEqual(['speech-kind:narration', 'template-save', 'video-gen']);
    expect(readFileSync(join(workDir, 'template/.speech-kind'), 'utf8').trim()).toBe('deadbeef12345678:narration');
    expect(speechSidecarsExistedDuringFill).toBe(false);

    // Split-screen ffmpeg must mute audio via -an
    expect(compositeFfmpegArgs).toContain('-an');
    expect(compositeFfmpegArgs).not.toContain('0:a?');

    // fill.json shots must have audio: false
    const fillJson = JSON.parse(readFileSync(join(workDir, 'fill.json'), 'utf8')) as {
      shots: Array<{ audio?: boolean }>;
      voice?: string;
    };
    expect(fillJson.voice).toBe('default');
    expect(fillJson.shots).toHaveLength(2);
    expect(fillJson.shots.every((s) => s.audio === false)).toBe(true);

    // voice.m4a registered & stale reviewSheetUrl explicitly cleared
    const done = db.getJob('job-test');
    expect(done?.status).toBe('completed');
    expect(done?.result?.clonedWavUrl).toContain('project/assets/voice.m4a');
    expect(done?.result?.reviewSheetUrl).toBeUndefined();
    const audioAsset = db.getAssetByRole('job-test', 'cloned_preview');
    expect(audioAsset?.filename).toBe('voice.m4a');
    expect(audioAsset?.mime).toBe('audio/mp4');

    hub.close();
    db.close();
  });

  it('fails fast in clone_narration when ref_audio is missing (in autoRun analyze and in produce) with zero video gen calls', async () => {
    const { configStore, db, hub } = createTestHarness({
      voiceMode: 'clone_narration',
      autoRun: true,
      withRefAudio: false,
    });

    let runnerCalls = 0;
    const runner: ChildRunner = async () => {
      runnerCalls += 1;
      return { code: 0, stdout: '{}', stderr: '' };
    };
    const pipeline = new ReplicationPipeline({ db, configStore, hub, runner, fetchImpl: makeStandardFetch() });

    await pipeline.runAnalyzeStage('job-test', new AbortController().signal);
    const failedAnalyze = db.getJob('job-test');
    expect(failedAnalyze?.status).toBe('failed');
    expect(failedAnalyze?.errorMessage).toContain('ref_audio');
    expect(runnerCalls).toBe(0);

    // Also test runProduceStage directly
    db.updateJob('job-test', {
      status: 'awaiting_confirm',
      plan: {
        referenceDurationSec: 8,
        shotCount: 1,
        hasSplitScreen: false,
        anchorPrompt: '',
        beats: [{ index: 0, startSec: 0, endSec: 4, originalText: 'a', newText: '新台词' }],
        shots: [{ id: 'host-talk', kind: 'host_talk', seconds: 8, aspect: '9:16', prompt: 'p' }],
      },
    });
    await pipeline.runProduceStage('job-test', new AbortController().signal);
    const failedProduce = db.getJob('job-test');
    expect(failedProduce?.status).toBe('failed');
    expect(failedProduce?.errorMessage).toContain('ref_audio');
    expect(runnerCalls).toBe(0);

    hub.close();
    db.close();
  });

  it('blocks produce before paid video generation when duration > 15s, beat exceeds maxChars, or clone_narration has no spoken beats', async () => {
    const { configStore, db, hub } = createTestHarness({ voiceMode: 'native_host' });
    let genCalled = 0;
    const runner: ChildRunner = async (_cmd, args) => {
      if (args.join(' ').includes('gen.mjs')) genCalled += 1;
      return { code: 0, stdout: '{}', stderr: '' };
    };
    const pipeline = new ReplicationPipeline({ db, configStore, hub, runner, fetchImpl: makeStandardFetch() });

    // Case 1: Duration > 15s
    db.updateJob('job-test', {
      plan: {
        referenceDurationSec: 22,
        shotCount: 1,
        hasSplitScreen: false,
        anchorPrompt: '',
        beats: [{ index: 0, startSec: 0, endSec: 5, originalText: '原文', newText: '新词', maxChars: 10 }],
        shots: [{ id: 'host-talk', kind: 'host_talk', seconds: 22, aspect: '9:16', prompt: 'p' }],
      },
    });
    await pipeline.runProduceStage('job-test', new AbortController().signal);
    expect(db.getJob('job-test')?.status).toBe('failed');
    expect(db.getJob('job-test')?.errorMessage).toContain('15s');
    expect(genCalled).toBe(0);

    // Case 2: Beat exceeds maxChars
    db.updateJob('job-test', {
      plan: {
        referenceDurationSec: 10,
        shotCount: 1,
        hasSplitScreen: false,
        anchorPrompt: '',
        beats: [
          { index: 0, startSec: 0, endSec: 5, originalText: '短句', newText: '这是一段明显超过十个字容量上限的超长字幕文案', maxChars: 10 },
        ],
        shots: [{ id: 'host-talk', kind: 'host_talk', seconds: 10, aspect: '9:16', prompt: 'p' }],
      },
    });
    await pipeline.runProduceStage('job-test', new AbortController().signal);
    expect(db.getJob('job-test')?.status).toBe('failed');
    expect(db.getJob('job-test')?.errorMessage).toContain('beat 0');
    expect(db.getJob('job-test')?.errorMessage).toContain('10');
    expect(genCalled).toBe(0);

    // Case 3: clone_narration with empty beats
    const { configStore: cs2, db: db2, hub: hub2 } = createTestHarness({
      voiceMode: 'clone_narration',
      withRefAudio: true,
    });
    db2.updateJob('job-test', {
      plan: {
        referenceDurationSec: 8,
        shotCount: 1,
        hasSplitScreen: false,
        anchorPrompt: '',
        beats: [{ index: 0, startSec: 0, endSec: 4, originalText: '', newText: '   ' }],
        shots: [{ id: 'host-talk', kind: 'host_talk', seconds: 8, aspect: '9:16', prompt: 'p' }],
      },
    });
    const pipeline2 = new ReplicationPipeline({ db: db2, configStore: cs2, hub: hub2, runner, fetchImpl: makeStandardFetch() });
    await pipeline2.runProduceStage('job-test', new AbortController().signal);
    expect(db2.getJob('job-test')?.status).toBe('failed');
    expect(db2.getJob('job-test')?.errorMessage).toContain('非空');
    expect(genCalled).toBe(0);

    hub.close();
    db.close();
    hub2.close();
    db2.close();
  });

  it('fails fast in native_host when ffmpeg audio extraction fails or speech-check reports silent / zero-heard / non-zero exit', async () => {
    const setupJob = (asrCmd = '/usr/bin/fake-asr') => {
      const h = createTestHarness({ voiceMode: 'native_host', extraEnv: { POPOST_ASR_CMD: asrCmd } });
      mkdirSync(join(h.workDir, 'template'), { recursive: true });
      mkdirSync(join(h.workDir, 'project/assets'), { recursive: true });
      writeFileSync(join(h.workDir, 'inputs/ref-clip.key'), 'k1');
      writeFileSync(join(h.workDir, 'template/.speech-kind'), 'k1:on-camera');
      h.db.updateJob('job-test', {
        plan: {
          referenceDurationSec: 8,
          shotCount: 1,
          hasSplitScreen: false,
          anchorPrompt: '',
          beats: [{ index: 0, startSec: 0, endSec: 4, originalText: '你好', newText: '你好世界' }],
          shots: [{ id: 'host-talk', kind: 'host_talk', seconds: 8, aspect: '9:16', prompt: 'p' }],
        },
      });
      return h;
    };

    // Case A: ffmpeg audio extraction fails (even if a stale .speech.wav existed before!)
    const hA = setupJob();
    writeFileSync(join(hA.workDir, 'project/assets/host-talk.mp4.speech.wav'), 'STALE_WAV');
    const runnerA: ChildRunner = async (cmd, args) => {
      const joined = args.join(' ');
      if (joined.includes('gen.mjs video')) {
        writeFileSync(args[3]!, 'VIDEO_WITHOUT_AUDIO');
        return { code: 0, stdout: '{}', stderr: '' };
      }
      if (cmd === 'ffmpeg' && joined.includes('.speech.wav')) {
        return { code: 1, stdout: '', stderr: 'Stream map 0:a:0 matches no streams' };
      }
      return { code: 0, stdout: '{}', stderr: '' };
    };
    const pipeA = new ReplicationPipeline({ db: hA.db, configStore: hA.configStore, hub: hA.hub, runner: runnerA });
    await pipeA.runProduceStage('job-test', new AbortController().signal);
    expect(hA.db.getJob('job-test')?.status).toBe('failed');
    expect(hA.db.getJob('job-test')?.errorMessage).toContain('音频提取失败');
    expect(existsSync(join(hA.workDir, 'project/assets/host-talk.mp4.speech.wav'))).toBe(false);
    hA.hub.close();
    hA.db.close();

    // Case B: speech-check reports silent: true
    const hB = setupJob();
    const runnerB: ChildRunner = async (cmd, args) => {
      const joined = args.join(' ');
      if (joined.includes('gen.mjs video')) {
        writeFileSync(args[3]!, 'VIDEO_BYTES');
        return { code: 0, stdout: '{}', stderr: '' };
      }
      if (cmd === 'ffmpeg' && joined.includes('.speech.wav')) {
        writeFileSync(args[args.length - 1]!, 'WAV_BYTES');
        return { code: 0, stdout: '', stderr: '' };
      }
      if (cmd === 'ffmpeg' && args[0] === '-i') {
        return { code: 1, stdout: '', stderr: 'Duration: 00:00:08.00' };
      }
      if (joined.includes('speech-check')) {
        return { code: 0, stdout: JSON.stringify({ ok: true, clips: [{ share: 0, silent: true }], problems: [] }), stderr: '' };
      }
      return { code: 0, stdout: '{}', stderr: '' };
    };
    const pipeB = new ReplicationPipeline({ db: hB.db, configStore: hB.configStore, hub: hB.hub, runner: runnerB });
    await pipeB.runProduceStage('job-test', new AbortController().signal);
    expect(hB.db.getJob('job-test')?.status).toBe('failed');
    expect(hB.db.getJob('job-test')?.errorMessage).toContain('无有效人声');
    hB.hub.close();
    hB.db.close();

    // Case C: speech-check exits non-zero
    const hC = setupJob();
    const runnerC: ChildRunner = async (cmd, args) => {
      const joined = args.join(' ');
      if (joined.includes('gen.mjs video')) {
        writeFileSync(args[3]!, 'VIDEO_BYTES');
        return { code: 0, stdout: '{}', stderr: '' };
      }
      if (cmd === 'ffmpeg' && joined.includes('.speech.wav')) {
        writeFileSync(args[args.length - 1]!, 'WAV_BYTES');
        return { code: 0, stdout: '', stderr: '' };
      }
      if (cmd === 'ffmpeg' && args[0] === '-i') {
        return { code: 1, stdout: '', stderr: 'Duration: 00:00:08.00' };
      }
      if (joined.includes('speech-check')) {
        return { code: 2, stdout: '', stderr: 'Nothing can hear the clips' };
      }
      return { code: 0, stdout: '{}', stderr: '' };
    };
    const pipeC = new ReplicationPipeline({ db: hC.db, configStore: hC.configStore, hub: hC.hub, runner: runnerC });
    await pipeC.runProduceStage('job-test', new AbortController().signal);
    expect(hC.db.getJob('job-test')?.status).toBe('failed');
    expect(hC.db.getJob('job-test')?.errorMessage).toContain('Nothing can hear the clips');
    hC.hub.close();
    hC.db.close();

    // Case D: audio stream exists (silent: false) but ASR hears 0 spoken words -> still blocked as silent!
    const hD = setupJob();
    const runnerD: ChildRunner = async (cmd, args) => {
      const joined = args.join(' ');
      if (joined.includes('gen.mjs video')) {
        writeFileSync(args[3]!, 'VIDEO_BYTES');
        return { code: 0, stdout: '{}', stderr: '' };
      }
      if (cmd === 'ffmpeg' && joined.includes('.speech.wav')) {
        writeFileSync(args[args.length - 1]!, 'WAV_BYTES');
        return { code: 0, stdout: '', stderr: '' };
      }
      if (cmd === 'ffmpeg' && args[0] === '-i') {
        return { code: 1, stdout: '', stderr: 'Duration: 00:00:08.00' };
      }
      if (joined.includes('speech-check')) {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            clips: [{ share: 0, silent: false, script: 4, heard: 0, spans: [] }],
            problems: [{ level: 'warning', message: '0 words heard' }],
          }),
          stderr: '',
        };
      }
      return { code: 0, stdout: '{}', stderr: '' };
    };
    const pipeD = new ReplicationPipeline({ db: hD.db, configStore: hD.configStore, hub: hD.hub, runner: runnerD });
    await pipeD.runProduceStage('job-test', new AbortController().signal);
    expect(hD.db.getJob('job-test')?.status).toBe('failed');
    expect(hD.db.getJob('job-test')?.errorMessage).toContain('无有效人声');
    hD.hub.close();
    hD.db.close();
  });

  it('stops autoRun at awaiting_confirm when LLM rewrite falls back, and never overwrites cancelled status on abort', async () => {
    // Part 1: autoRun + LLM 401 fallback -> stops at awaiting_confirm with rewriteWarning, 0 video gen calls
    const h1 = createTestHarness({ autoRun: true, withPerson: false });
    let videoGenCalled = 0;
    const runner1: ChildRunner = async (cmd, args) => {
      const joined = args.join(' ');
      if (cmd === 'ffmpeg' && joined.includes('ref-clip.mp4.tmp')) {
        writeFileSync(args[args.length - 1]!, 'TRIMMED');
        return { code: 0, stdout: '', stderr: '' };
      }
      if (cmd === 'ffmpeg' && args[0] === '-i') {
        return { code: 1, stdout: '', stderr: 'Duration: 00:00:08.00, Video: h264, 1080x1920, 30 fps' };
      }
      if (joined.includes('video describe')) {
        mkdirSync(join(h1.workDir, 'ref'), { recursive: true });
        writeFileSync(join(h1.workDir, 'ref/timeline.md'), `0 0.00-3.00 on camera "原视频台词"\n#01 0.00-8.00\n`);
        return { code: 0, stdout: '{}', stderr: '' };
      }
      if (joined.includes('gen.mjs video')) {
        videoGenCalled += 1;
      }
      return { code: 0, stdout: '{}', stderr: '' };
    };
    const failLlmFetch: typeof fetch = async (input) => {
      if (String(input).includes('/v1/chat/completions')) {
        return new Response('unauthorized', { status: 401 });
      }
      return new Response(JSON.stringify({ data: {} }), { status: 200 });
    };

    const pipe1 = new ReplicationPipeline({
      db: h1.db,
      configStore: h1.configStore,
      hub: h1.hub,
      runner: runner1,
      fetchImpl: failLlmFetch,
    });
    await pipe1.runAnalyzeStage('job-test', new AbortController().signal);
    const job1 = h1.db.getJob('job-test');
    expect(job1?.status).toBe('awaiting_confirm');
    expect(job1?.plan?.rewriteWarning).toContain('401');
    expect(videoGenCalled).toBe(0);
    const warnEvents = h1.db.listEvents('job-test', 50).filter((e) => e.level === 'warn');
    expect(warnEvents.some((e) => e.message.includes('全自动模式已暂停'))).toBe(true);
    h1.hub.close();
    h1.db.close();

    // Part 2: Abort during LLM rewrite -> status stays cancelled, NEVER overwritten to awaiting_confirm
    const h2 = createTestHarness({ autoRun: false, withPerson: false });
    const ac = new AbortController();
    const runner2: ChildRunner = async (cmd, args) => {
      const joined = args.join(' ');
      if (cmd === 'ffmpeg' && joined.includes('ref-clip.mp4.tmp')) {
        writeFileSync(args[args.length - 1]!, 'TRIMMED');
        return { code: 0, stdout: '', stderr: '' };
      }
      if (cmd === 'ffmpeg' && args[0] === '-i') {
        return { code: 1, stdout: '', stderr: 'Duration: 00:00:08.00, Video: h264, 1080x1920, 30 fps' };
      }
      if (joined.includes('video describe')) {
        mkdirSync(join(h2.workDir, 'ref'), { recursive: true });
        writeFileSync(join(h2.workDir, 'ref/timeline.md'), `0 0.00-3.00 on camera "原视频台词"\n#01 0.00-8.00\n`);
        return { code: 0, stdout: '{}', stderr: '' };
      }
      return { code: 0, stdout: '{}', stderr: '' };
    };
    const abortingFetch: typeof fetch = async (input) => {
      if (String(input).includes('/v1/chat/completions')) {
        // Simulate user cancelling right as LLM finishes
        h2.db.updateJob('job-test', { status: 'cancelled', errorMessage: '任务已取消' });
        ac.abort();
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify({ beats: [{ index: 0, newText: '改写' }] }) } }],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ data: {} }), { status: 200 });
    };

    const pipe2 = new ReplicationPipeline({
      db: h2.db,
      configStore: h2.configStore,
      hub: h2.hub,
      runner: runner2,
      fetchImpl: abortingFetch,
    });
    await pipe2.runAnalyzeStage('job-test', ac.signal);
    const job2 = h2.db.getJob('job-test');
    expect(job2?.status).toBe('cancelled');
    expect(job2?.status).not.toBe('awaiting_confirm');
    h2.hub.close();
    h2.db.close();
  });

  it('invalidates anchor_image cache when person_image bytes change at the same path', async () => {
    const { workDir, configStore, db, hub } = createTestHarness({ withPerson: true });
    let anchorGenCount = 0;

    const runner: ChildRunner = async (cmd, args) => {
      const joined = args.join(' ');
      if (cmd === 'ffmpeg' && joined.includes('ref-clip.mp4.tmp')) {
        writeFileSync(args[args.length - 1]!, 'TRIMMED');
        return { code: 0, stdout: '', stderr: '' };
      }
      if (cmd === 'ffmpeg' && args[0] === '-i') {
        return { code: 1, stdout: '', stderr: 'Duration: 00:00:08.00, Video: h264, 1080x1920, 30 fps' };
      }
      if (joined.includes('video describe')) {
        mkdirSync(join(workDir, 'ref'), { recursive: true });
        writeFileSync(join(workDir, 'ref/timeline.md'), `0 0.00-3.00 on camera "你好"\n#01 0.00-8.00\n`);
        return { code: 0, stdout: '{}', stderr: '' };
      }
      if (joined.includes('gen.mjs image')) {
        anchorGenCount += 1;
        writeFileSync(args[3]!, `ANCHOR_${anchorGenCount}`);
        return { code: 0, stdout: '{"credits":0}', stderr: '' };
      }
      return { code: 0, stdout: '{}', stderr: '' };
    };

    const pipeline = new ReplicationPipeline({
      db,
      configStore,
      hub,
      runner,
      fetchImpl: makeStandardFetch([{ index: 0, newText: '新台词' }]),
    });

    // Run 1: generates anchor
    await pipeline.runAnalyzeStage('job-test', new AbortController().signal);
    expect(anchorGenCount).toBe(1);

    // Run 2: same person_image bytes -> reuses anchor
    await pipeline.runAnalyzeStage('job-test', new AbortController().signal);
    expect(anchorGenCount).toBe(1);

    // Run 3: person_image bytes changed IN PLACE at same path -> MUST regenerate anchor!
    writeFileSync(join(workDir, 'inputs/person_image.png'), 'DIFFERENT_PERSON_BYTES_V2');
    await pipeline.runAnalyzeStage('job-test', new AbortController().signal);
    expect(anchorGenCount).toBe(2);

    hub.close();
    db.close();
  });

  it('invalidates host-talk video cache when anchor_image bytes change at the same path and omits --no-speech when POPOST_ASR_CMD is set', async () => {
    const { workDir, configStore, db, hub } = createTestHarness({
      withPerson: true,
      extraEnv: { POPOST_ASR_CMD: '/usr/local/bin/mock-asr' },
    });
    let videoGenCount = 0;
    let describeArgs: readonly string[] = [];

    const runner: ChildRunner = async (cmd, args) => {
      const joined = args.join(' ');
      if (cmd === 'ffmpeg' && joined.includes('ref-clip.mp4.tmp')) {
        writeFileSync(args[args.length - 1]!, 'TRIMMED');
        return { code: 0, stdout: '', stderr: '' };
      }
      if (cmd === 'ffmpeg' && args[0] === '-i') {
        return { code: 1, stdout: '', stderr: 'Duration: 00:00:08.00, Video: h264, 1080x1920, 30 fps' };
      }
      if (cmd === 'ffmpeg' && joined.includes('.speech.wav')) {
        writeFileSync(args[args.length - 1]!, 'WAV_BYTES');
        return { code: 0, stdout: '', stderr: '' };
      }
      if (joined.includes('video describe')) {
        describeArgs = [...args];
        mkdirSync(join(workDir, 'ref'), { recursive: true });
        writeFileSync(join(workDir, 'ref/timeline.md'), `0 0.00-3.00 on camera "你好"\n#01 0.00-8.00\n`);
        return { code: 0, stdout: '{}', stderr: '' };
      }
      if (joined.includes('gen.mjs image')) {
        writeFileSync(args[3]!, 'ANCHOR_V1');
        return { code: 0, stdout: '{}', stderr: '' };
      }
      if (joined.includes('gen.mjs video')) {
        videoGenCount += 1;
        writeFileSync(args[3]!, `VIDEO_${videoGenCount}`);
        return { code: 0, stdout: '{}', stderr: '' };
      }
      if (joined.includes('speech-check')) {
        return { code: 0, stdout: JSON.stringify({ ok: true, clips: [{ share: 0.95 }] }), stderr: '' };
      }
      if (joined.includes('video render')) {
        mkdirSync(join(workDir, 'project/out'), { recursive: true });
        writeFileSync(join(workDir, 'project/out/final.mp4'), 'FINAL');
        return { code: 0, stdout: '{}', stderr: '' };
      }
      return { code: 0, stdout: '{}', stderr: '' };
    };

    const pipeline = new ReplicationPipeline({
      db,
      configStore,
      hub,
      runner,
      fetchImpl: makeStandardFetch([{ index: 0, newText: '新台词' }]),
    });

    await pipeline.runAnalyzeStage('job-test', new AbortController().signal);
    expect(describeArgs).toContain('--no-sound-analysis');
    expect(describeArgs).not.toContain('--no-speech');

    // First produce generates host-talk.mp4
    await pipeline.runProduceStage('job-test', new AbortController().signal);
    expect(videoGenCount).toBe(1);

    // Second produce with identical anchor bytes reuses host-talk.mp4
    await pipeline.runProduceStage('job-test', new AbortController().signal);
    expect(videoGenCount).toBe(1);

    // Third produce with modified host-anchor.png bytes at SAME path invalidates hostFp -> regenerates!
    writeFileSync(join(workDir, 'project/assets/host-anchor.png'), 'ANCHOR_V2_NEW_FACE');
    await pipeline.runProduceStage('job-test', new AbortController().signal);
    expect(videoGenCount).toBe(2);

    hub.close();
    db.close();
  });

  it('blocks cross-site/foreign-origin/same-site cross-port mutating requests while allowing strict same-origin loopback and GET requests', () => {
    expect(checkLoopbackCsrf('GET', { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' }).ok).toBe(true);
    expect(checkLoopbackCsrf('POST', {}).ok).toBe(true);
    expect(
      checkLoopbackCsrf('POST', {
        host: '127.0.0.1:4320',
        origin: 'http://127.0.0.1:4320',
        'sec-fetch-site': 'same-origin',
      }).ok,
    ).toBe(true);
    expect(
      checkLoopbackCsrf('POST', {
        host: '127.0.0.1:4320',
        origin: 'http://localhost:5178',
        'sec-fetch-site': 'same-site',
      }).ok,
    ).toBe(false);
    expect(checkLoopbackCsrf('POST', { 'sec-fetch-site': 'cross-site' }).ok).toBe(false);
    expect(checkLoopbackCsrf('DELETE', { origin: 'https://evil.example' }).ok).toBe(false);
    expect(checkLoopbackCsrf('PATCH', { origin: 'null' }).ok).toBe(false);
  });

  it('enforces Popost usageOf capacity across English->Chinese rewrites, mixed CJK+ASCII lines, and parses LookSheet objects', async () => {
    // Part 1: English ref (beat.maxChars=22) rewritten to 14 Chinese chars with slots.json {cjk:10, latin:22} MUST fail BEFORE video gen
    const h1 = createTestHarness({ voiceMode: 'native_host' });
    mkdirSync(join(h1.workDir, 'template'), { recursive: true });
    writeFileSync(join(h1.workDir, 'inputs/ref-clip.key'), 'k-cap');
    writeFileSync(join(h1.workDir, 'template/.speech-kind'), 'k-cap:on-camera');
    writeFileSync(
      join(h1.workDir, 'template/slots.json'),
      JSON.stringify({ captions: { capacity: { cjk: 10, latin: 22 }, lines: [{ max: { cjk: 10, latin: 22 } }] } }),
    );
    h1.db.updateJob('job-test', {
      plan: {
        referenceDurationSec: 8,
        shotCount: 1,
        hasSplitScreen: false,
        anchorPrompt: '',
        beats: [
          {
            index: 0,
            startSec: 0,
            endSec: 4,
            originalText: 'Best new family car!',
            newText: '这是一句超过十个汉字的中文超长台词',
            maxChars: 22,
          },
        ],
        shots: [{ id: 'host-talk', kind: 'host_talk', seconds: 8, aspect: '9:16', prompt: 'p' }],
      },
    });
    let genCount1 = 0;
    const pipe1 = new ReplicationPipeline({
      db: h1.db,
      configStore: h1.configStore,
      hub: h1.hub,
      runner: async (_cmd, args) => {
        if (args.join(' ').includes('gen.mjs')) genCount1 += 1;
        return { code: 0, stdout: '{}', stderr: '' };
      },
    });
    await pipe1.runProduceStage('job-test', new AbortController().signal);
    expect(h1.db.getJob('job-test')?.status).toBe('failed');
    expect(h1.db.getJob('job-test')?.stage).toBe('video_gen');
    expect(h1.db.getJob('job-test')?.errorMessage).toContain('超出模板容量上限');
    expect(genCount1).toBe(0);
    h1.hub.close();
    h1.db.close();

    // Part 2: Mixed CJK+ASCII ("2026款旗舰SUV登场": 5 wide/10 + 7 narrow/20 = 0.85 <= 1) passes, and LookSheet object selects shot-02.jpg over shot-02-a.jpg
    const h2 = createTestHarness({ voiceMode: 'native_host' });
    mkdirSync(join(h2.workDir, 'template'), { recursive: true });
    writeFileSync(join(h2.workDir, 'inputs/ref-clip.key'), 'k-cap2');
    writeFileSync(join(h2.workDir, 'template/.speech-kind'), 'k-cap2:on-camera');
    writeFileSync(
      join(h2.workDir, 'template/slots.json'),
      JSON.stringify({ captions: { capacity: { cjk: 10, latin: 20 }, lines: [{ max: { cjk: 10, latin: 20 } }] } }),
    );
    h2.db.updateJob('job-test', {
      plan: {
        referenceDurationSec: 8,
        shotCount: 1,
        hasSplitScreen: false,
        anchorPrompt: '',
        beats: [
          {
            index: 0,
            startSec: 0,
            endSec: 4,
            originalText: '今天看新车',
            newText: '*2026款*旗舰SUV登场',
            maxChars: 10,
            maxCjk: 10,
            maxLatin: 20,
          },
        ],
        shots: [{ id: 'host-talk', kind: 'host_talk', seconds: 8, aspect: '9:16', prompt: 'p' }],
      },
    });
    const pipe2 = new ReplicationPipeline({
      db: h2.db,
      configStore: h2.configStore,
      hub: h2.hub,
      runner: async (cmd, args) => {
        const joined = args.join(' ');
        if (joined.includes('gen.mjs video')) {
          writeFileSync(args[3]!, 'VIDEO_BYTES');
          return { code: 0, stdout: '{}', stderr: '' };
        }
        if (cmd === 'ffmpeg' && joined.includes('.speech.wav')) {
          writeFileSync(args[args.length - 1]!, 'WAV_BYTES');
          return { code: 0, stdout: '', stderr: '' };
        }
        if (cmd === 'ffmpeg' && args[0] === '-i') {
          return { code: 1, stdout: '', stderr: 'Duration: 00:00:08.00' };
        }
        if (joined.includes('video render')) {
          mkdirSync(join(h2.workDir, 'project/out'), { recursive: true });
          writeFileSync(join(h2.workDir, 'project/out/final.mp4'), 'FINAL_MP4');
          return { code: 0, stdout: '{"ok":true}', stderr: '' };
        }
        if (joined.includes('video look')) {
          mkdirSync(join(h2.workDir, 'review/shots'), { recursive: true });
          writeFileSync(join(h2.workDir, 'review/shots/shot-02-a.jpg'), 'FRAME_A');
          writeFileSync(join(h2.workDir, 'review/shots/shot-02.jpg'), 'SHEET_2');
          return {
            code: 0,
            stdout: JSON.stringify({ ok: true, sheets: [{ file: 'review/shots/shot-02.jpg', shot: 2, pictures: [] }] }),
            stderr: '',
          };
        }
        return { code: 0, stdout: '{"ok":true}', stderr: '' };
      },
    });
    await pipe2.runProduceStage('job-test', new AbortController().signal);
    const done2 = h2.db.getJob('job-test');
    expect(done2?.status).toBe('completed');
    expect(done2?.result?.reviewSheetUrl).toContain('review/shots/shot-02.jpg');
    expect(done2?.result?.reviewSheetUrl).not.toContain('shot-02-a.jpg');
    h2.hub.close();
    h2.db.close();
  });

  it('passes --clip to speech-check and removes stale non-active .speech.* and active .speech-observed.json sidecars', async () => {
    const { workDir, configStore, db, hub } = createTestHarness({
      voiceMode: 'native_host',
      extraEnv: { POPOST_ASR_CMD: '/usr/bin/fake-asr' },
    });
    const assetsDir = join(workDir, 'project/assets');
    mkdirSync(join(workDir, 'template'), { recursive: true });
    mkdirSync(assetsDir, { recursive: true });
    writeFileSync(join(workDir, 'inputs/ref-clip.key'), 'k-sc');
    writeFileSync(join(workDir, 'template/.speech-kind'), 'k-sc:on-camera');

    // Stale sidecars on a non-active clip AND stale speech-observed on the active clip
    writeFileSync(join(assetsDir, 'old-take.mp4.speech.json'), '{"stale":true}');
    writeFileSync(join(assetsDir, 'old-take.mp4.speech.wav'), 'OLD_WAV');
    writeFileSync(join(assetsDir, 'host-talk.mp4.speech-observed.json'), '{"spansSeconds":[]}');

    db.updateJob('job-test', {
      plan: {
        referenceDurationSec: 8,
        shotCount: 1,
        hasSplitScreen: false,
        anchorPrompt: '',
        beats: [{ index: 0, startSec: 0, endSec: 4, originalText: '你好', newText: '你好世界' }],
        shots: [{ id: 'host-talk', kind: 'host_talk', seconds: 8, aspect: '9:16', prompt: 'p' }],
      },
    });

    let speechCheckArgs: readonly string[] = [];
    let staleExistedDuringCheck = true;
    const runner: ChildRunner = async (cmd, args) => {
      const joined = args.join(' ');
      if (joined.includes('gen.mjs video')) {
        writeFileSync(args[3]!, 'VIDEO_BYTES');
        return { code: 0, stdout: '{}', stderr: '' };
      }
      if (cmd === 'ffmpeg' && joined.includes('.speech.wav')) {
        writeFileSync(args[args.length - 1]!, 'WAV_BYTES');
        return { code: 0, stdout: '', stderr: '' };
      }
      if (cmd === 'ffmpeg' && args[0] === '-i') {
        return { code: 1, stdout: '', stderr: 'Duration: 00:00:08.00' };
      }
      if (joined.includes('speech-check')) {
        speechCheckArgs = [...args];
        staleExistedDuringCheck =
          existsSync(join(assetsDir, 'old-take.mp4.speech.json')) ||
          existsSync(join(assetsDir, 'old-take.mp4.speech.wav')) ||
          existsSync(join(assetsDir, 'host-talk.mp4.speech-observed.json'));
        return { code: 0, stdout: JSON.stringify({ ok: true, clips: [{ share: 0.99 }] }), stderr: '' };
      }
      if (joined.includes('video render')) {
        mkdirSync(join(workDir, 'project/out'), { recursive: true });
        writeFileSync(join(workDir, 'project/out/final.mp4'), 'FINAL');
        return { code: 0, stdout: '{}', stderr: '' };
      }
      return { code: 0, stdout: '{}', stderr: '' };
    };

    const pipeline = new ReplicationPipeline({ db, configStore, hub, runner });
    await pipeline.runProduceStage('job-test', new AbortController().signal);
    expect(db.getJob('job-test')?.status).toBe('completed');
    expect(staleExistedDuringCheck).toBe(false);
    expect(speechCheckArgs).toContain('--clip');
    const clipArg = speechCheckArgs[speechCheckArgs.indexOf('--clip') + 1]!;
    expect(clipArg).toBe(join(workDir, 'project/assets/host-talk.mp4'));
    expect(clipArg.startsWith(join(workDir, 'project/'))).toBe(true);
    hub.close();
    db.close();
  });

  it('aborts sibling host-talk video gen and waits for settlement when broll fails fast (and ignores stale broll when hasSplitScreen is false)', async () => {
    const { workDir, configStore, db, hub } = createTestHarness({ voiceMode: 'native_host' });
    mkdirSync(join(workDir, 'template'), { recursive: true });
    writeFileSync(join(workDir, 'inputs/ref-clip.key'), 'k-par');
    writeFileSync(join(workDir, 'template/.speech-kind'), 'k-par:on-camera');
    db.updateJob('job-test', {
      plan: {
        referenceDurationSec: 8,
        shotCount: 2,
        hasSplitScreen: true,
        splitStartSec: 2,
        splitEndSec: 5,
        anchorPrompt: '',
        beats: [{ index: 0, startSec: 0, endSec: 4, originalText: 'a', newText: '你好' }],
        shots: [
          { id: 'host-talk', kind: 'host_talk', seconds: 8, aspect: '9:16', prompt: 'host' },
          { id: 'broll', kind: 'broll', seconds: 4, aspect: '16:9', prompt: 'broll' },
        ],
      },
    });

    let hostSignalAborted = false;
    let hostSettled = false;
    let hostSettledBeforeFailure = false;
    const runner: ChildRunner = async (_cmd, args, opts) => {
      const outPath = args[3] ?? '';
      if (outPath.endsWith('broll.mp4')) {
        return { code: 1, stdout: '', stderr: 'broll quota exceeded' };
      }
      if (outPath.endsWith('host-talk.mp4')) {
        await new Promise<void>((resolve) => {
          const onAbort = () => {
            hostSignalAborted = true;
            setTimeout(() => {
              hostSettled = true;
              resolve();
            }, 25);
          };
          if (opts?.signal?.aborted) onAbort();
          else opts?.signal?.addEventListener('abort', onAbort, { once: true });
        });
        const err = new Error('Task cancelled by user');
        err.name = 'AbortError';
        throw err;
      }
      return { code: 0, stdout: '{}', stderr: '' };
    };

    const pipeline = new ReplicationPipeline({ db, configStore, hub, runner });
    await pipeline.runProduceStage('job-test', new AbortController().signal);
    hostSettledBeforeFailure = hostSettled;
    const failed = db.getJob('job-test');
    expect(hostSignalAborted).toBe(true);
    expect(hostSettledBeforeFailure).toBe(true);
    expect(failed?.status).toBe('failed');
    expect(failed?.errorMessage).toContain('broll quota exceeded');

    // Also verify stale broll shot is skipped when hasSplitScreen === false
    const calls: string[] = [];
    db.updateJob('job-test', {
      status: 'awaiting_confirm',
      errorMessage: null,
      plan: {
        referenceDurationSec: 8,
        shotCount: 1,
        hasSplitScreen: false,
        anchorPrompt: '',
        beats: [{ index: 0, startSec: 0, endSec: 4, originalText: 'a', newText: '你好' }],
        shots: [
          { id: 'host-talk', kind: 'host_talk', seconds: 8, aspect: '9:16', prompt: 'host' },
          { id: 'broll', kind: 'broll', seconds: 4, aspect: '16:9', prompt: 'stale broll' },
        ],
      },
    });
    const runner2: ChildRunner = async (cmd, args) => {
      const joined = args.join(' ');
      if (joined.includes('gen.mjs video')) {
        calls.push(args[3] ?? '');
        writeFileSync(args[3]!, 'CLIP');
        return { code: 0, stdout: '{}', stderr: '' };
      }
      if (cmd === 'ffmpeg' && joined.includes('.speech.wav')) {
        writeFileSync(args[args.length - 1]!, 'WAV');
        return { code: 0, stdout: '', stderr: '' };
      }
      if (cmd === 'ffmpeg' && args[0] === '-i') return { code: 1, stdout: '', stderr: 'Duration: 00:00:08.00' };
      if (joined.includes('video render')) {
        mkdirSync(join(workDir, 'project/out'), { recursive: true });
        writeFileSync(join(workDir, 'project/out/final.mp4'), 'FINAL');
        return { code: 0, stdout: '{}', stderr: '' };
      }
      return { code: 0, stdout: '{}', stderr: '' };
    };
    const pipeline2 = new ReplicationPipeline({ db, configStore, hub, runner: runner2 });
    await pipeline2.runProduceStage('job-test', new AbortController().signal);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('host-talk.mp4');
    hub.close();
    db.close();
  });

  it('prefers template.shots.length over measure.shots.length and rejects beats.length > templateBeats before video gen', async () => {
    const workDir = makeTempDir('wb-shots-');
    mkdirSync(join(workDir, 'template'), { recursive: true });
    mkdirSync(join(workDir, 'ref'), { recursive: true });
    writeFileSync(
      join(workDir, 'template/template.json'),
      JSON.stringify({
        canvas: { width: 1080, height: 1920, fps: 30 },
        shots: [{ frames: 90 }, { frames: 90 }],
        captions: { beats: [{ start: 0, end: 60 }] },
      }),
    );
    writeFileSync(
      join(workDir, 'ref/measure.json'),
      JSON.stringify({
        source: { width: 1080, height: 1920, fps: 30, duration: 10 },
        shots: [
          { index: 0, start: 0, end: 90 },
          { index: 1, start: 90, end: 180 },
          { index: 2, start: 180, end: 240 },
          { index: 3, start: 240, end: 300 },
        ],
      }),
    );
    expect(readStructuredAnalysis(workDir).shotCount).toBe(2);

    const h = createTestHarness();
    mkdirSync(join(h.workDir, 'template'), { recursive: true });
    writeFileSync(
      join(h.workDir, 'template/template.json'),
      JSON.stringify({
        canvas: { width: 1080, height: 1920, fps: 30 },
        shots: [{ frames: 90 }],
        captions: { beats: [{ start: 0, end: 60 }] },
      }),
    );
    h.db.updateJob('job-test', {
      plan: {
        referenceDurationSec: 8,
        shotCount: 1,
        hasSplitScreen: false,
        anchorPrompt: '',
        beats: [
          { index: 0, startSec: 0, endSec: 2, originalText: 'a', newText: '第一句' },
          { index: 1, startSec: 2, endSec: 4, originalText: 'b', newText: '第二句' },
        ],
        shots: [{ id: 'host-talk', kind: 'host_talk', seconds: 8, aspect: '9:16', prompt: 'p' }],
      },
    });
    let genCalled = 0;
    const pipe = new ReplicationPipeline({
      db: h.db,
      configStore: h.configStore,
      hub: h.hub,
      runner: async (_cmd, args) => {
        if (args.join(' ').includes('gen.mjs')) genCalled += 1;
        return { code: 0, stdout: '{}', stderr: '' };
      },
    });
    await pipe.runProduceStage('job-test', new AbortController().signal);
    expect(h.db.getJob('job-test')?.status).toBe('failed');
    expect(h.db.getJob('job-test')?.errorMessage).toContain('超过模板节拍上限');
    expect(genCalled).toBe(0);
    h.hub.close();
    h.db.close();
  });

  it('stops autoRun at awaiting_confirm when LLM rewrite returns partial beats', async () => {
    const h = createTestHarness({ autoRun: true, withPerson: false });
    let videoGenCalled = 0;
    const runner: ChildRunner = async (cmd, args) => {
      const joined = args.join(' ');
      if (cmd === 'ffmpeg' && joined.includes('ref-clip.mp4.tmp')) {
        writeFileSync(args[args.length - 1]!, 'TRIMMED');
        return { code: 0, stdout: '', stderr: '' };
      }
      if (cmd === 'ffmpeg' && args[0] === '-i') {
        return { code: 1, stdout: '', stderr: 'Duration: 00:00:08.00, Video: h264, 1080x1920, 30 fps' };
      }
      if (joined.includes('video describe')) {
        mkdirSync(join(h.workDir, 'ref'), { recursive: true });
        writeFileSync(
          join(h.workDir, 'ref/timeline.md'),
          `0 0.00-2.00 on camera "第一句"\n1 2.00-4.00 on camera "第二句"\n#01 0.00-8.00\n`,
        );
        return { code: 0, stdout: '{}', stderr: '' };
      }
      if (joined.includes('gen.mjs video')) videoGenCalled += 1;
      return { code: 0, stdout: '{}', stderr: '' };
    };
    const partialFetch = makeStandardFetch([{ index: 0, newText: '改写一' }]);
    const pipe = new ReplicationPipeline({ db: h.db, configStore: h.configStore, hub: h.hub, runner, fetchImpl: partialFetch });
    await pipe.runAnalyzeStage('job-test', new AbortController().signal);
    const job = h.db.getJob('job-test');
    expect(job?.status).toBe('awaiting_confirm');
    expect(job?.plan?.rewriteWarning).toContain('缺失索引');
    expect(videoGenCalled).toBe(0);
    h.hub.close();
    h.db.close();
  });

  it('classifies upstream errors containing "cancelled" as failed when AbortSignal is not aborted', async () => {
    const h = createTestHarness({ withPerson: false });
    h.db.updateJob('job-test', {
      plan: {
        referenceDurationSec: 8,
        shotCount: 1,
        hasSplitScreen: false,
        anchorPrompt: '',
        beats: [{ index: 0, startSec: 0, endSec: 4, originalText: 'a', newText: '你好' }],
        shots: [{ id: 'host-talk', kind: 'host_talk', seconds: 8, aspect: '9:16', prompt: 'p' }],
      },
    });
    const pipe = new ReplicationPipeline({
      db: h.db,
      configStore: h.configStore,
      hub: h.hub,
      runner: async (_cmd, args) => {
        if (args.join(' ').includes('gen.mjs video')) {
          return { code: 1, stdout: '', stderr: 'provider task was cancelled upstream' };
        }
        return { code: 0, stdout: '{}', stderr: '' };
      },
    });
    await pipe.runProduceStage('job-test', new AbortController().signal);
    const job = h.db.getJob('job-test');
    expect(job?.status).toBe('failed');
    expect(job?.errorMessage).toContain('cancelled upstream');
    h.hub.close();
    h.db.close();
  });

  it('re-runs describe (without redoing trim) when hasAsr changes or ref/measure.json is missing', async () => {
    const dir = makeTempDir('wb-desc-');
    const workDir = join(dir, 'jobs/job-test');
    mkdirSync(join(workDir, 'inputs'), { recursive: true });
    writeFileSync(join(workDir, 'inputs/ref_video.mp4'), 'FAKE_MP4');

    const db = new WorkbenchDb(':memory:');
    const hub = new JobEventHub();
    db.createJob({
      id: 'job-test',
      title: 'Test',
      topic: '话题',
      voiceMode: 'native_host',
      autoRun: false,
      trimStartSec: 0,
      trimEndSec: 8,
      anchorStrategy: 'faithful_bg',
      refAudioText: '',
      models: { llm: 'demo-llm', image: 'demo-img', video: 'demo-vid', videoResolution: '480P', tts: 'demo-tts' },
      workDir,
    });
    db.upsertAsset({
      id: 'a-vid',
      jobId: 'job-test',
      role: 'ref_video',
      filename: 'ref.mp4',
      relPath: 'inputs/ref_video.mp4',
      mime: 'video/mp4',
      sizeBytes: 8,
    });

    let trimCount = 0;
    let describeCount = 0;
    const runner: ChildRunner = async (cmd, args) => {
      const joined = args.join(' ');
      if (cmd === 'ffmpeg' && joined.includes('ref-clip.mp4.tmp')) {
        trimCount += 1;
        writeFileSync(args[args.length - 1]!, 'TRIMMED');
        return { code: 0, stdout: '', stderr: '' };
      }
      if (cmd === 'ffmpeg' && args[0] === '-i') {
        return { code: 1, stdout: '', stderr: 'Duration: 00:00:08.00, Video: h264, 1080x1920, 30 fps' };
      }
      if (joined.includes('video describe')) {
        describeCount += 1;
        mkdirSync(join(workDir, 'ref'), { recursive: true });
        writeFileSync(join(workDir, 'ref/timeline.md'), `0 0.00-3.00 on camera "你好"\n#01 0.00-8.00\n`);
        writeFileSync(join(workDir, 'ref/measure.json'), JSON.stringify({ source: { width: 1080, height: 1920, fps: 30, duration: 8 } }));
        return { code: 0, stdout: '{}', stderr: '' };
      }
      if (joined.includes('template save')) {
        mkdirSync(join(workDir, 'template'), { recursive: true });
        writeFileSync(join(workDir, 'template/template.json'), JSON.stringify({ canvas: { width: 1080, height: 1920, fps: 30 }, shots: [{ frames: 240 }] }));
        return { code: 0, stdout: '{}', stderr: '' };
      }
      return { code: 0, stdout: '{}', stderr: '' };
    };

    const csNoAsr = new ConfigStore({
      workbenchHome: dir,
      env: { HOME: dir, MAAS_BASE_URL: 'https://maas.example', MAAS_API_KEY: 'sk-test-123456' },
    });
    const pipeNoAsr = new ReplicationPipeline({ db, configStore: csNoAsr, hub, runner, fetchImpl: makeStandardFetch([{ index: 0, newText: '新句' }]) });
    await pipeNoAsr.runAnalyzeStage('job-test', new AbortController().signal);
    expect(trimCount).toBe(1);
    expect(describeCount).toBe(1);
    expect(readFileSync(join(workDir, 'ref/.describe-key'), 'utf8').trim()).toMatch(/:0:(0|1)$/);

    // Identical config + artifacts -> both trim and describe reused
    await pipeNoAsr.runAnalyzeStage('job-test', new AbortController().signal);
    expect(trimCount).toBe(1);
    expect(describeCount).toBe(1);

    // Delete ref/measure.json -> re-runs describe WITHOUT redoing trim
    rmSync(join(workDir, 'ref/measure.json'));
    await pipeNoAsr.runAnalyzeStage('job-test', new AbortController().signal);
    expect(trimCount).toBe(1);
    expect(describeCount).toBe(2);

    // Enable POPOST_ASR_CMD -> marker mismatch re-runs describe WITHOUT redoing trim
    const csWithAsr = new ConfigStore({
      workbenchHome: dir,
      env: { HOME: dir, MAAS_BASE_URL: 'https://maas.example', MAAS_API_KEY: 'sk-test-123456', POPOST_ASR_CMD: '/usr/bin/fake-asr' },
    });
    const pipeWithAsr = new ReplicationPipeline({ db, configStore: csWithAsr, hub, runner, fetchImpl: makeStandardFetch([{ index: 0, newText: '新句' }]) });
    await pipeWithAsr.runAnalyzeStage('job-test', new AbortController().signal);
    expect(trimCount).toBe(1);
    expect(describeCount).toBe(3);
    expect(readFileSync(join(workDir, 'ref/.describe-key'), 'utf8').trim()).toMatch(/:1:(0|1)$/);

    hub.close();
    db.close();
  });

  it('validates voice clone previewText/sizeBytes, cleans temp files, avoids FK error on delete, and versions clonedWavUrl', async () => {
    const { workDir, configStore, db, hub } = createTestHarness({ withRefAudio: true });
    const runner: ChildRunner = async (_cmd, args, opts) => {
      if (opts?.signal?.aborted) {
        const err = new Error('aborted');
        err.name = 'AbortError';
        throw err;
      }
      writeFileSync(args[2]!, 'WAV_OK');
      return { code: 0, stdout: '', stderr: '' };
    };
    const pipe = new ReplicationPipeline({ db, configStore, hub, runner });

    await expect(
      pipe.runVoiceClonePreview({ jobId: 'job-test', refAudioPath: join(workDir, 'inputs/ref_audio.wav'), previewText: '   ' }),
    ).rejects.toThrow(/不能为空/);
    await expect(
      pipe.runVoiceClonePreview({ jobId: 'job-test', refAudioPath: join(workDir, 'inputs/ref_audio.wav'), previewText: '字'.repeat(1001) }),
    ).rejects.toThrow(/1000/);

    const out = await pipe.runVoiceClonePreview({
      jobId: 'job-test',
      refAudioPath: join(workDir, 'inputs/ref_audio.wav'),
      previewText: '你好，试听一下',
    });
    expect(out.sizeBytes).toBe(6);
    expect(out.url).toContain('cloned-preview.wav');
    expect(out.url).not.toContain('?v=');
    expect(db.getJob('job-test')?.result?.clonedWavUrl).toMatch(/cloned-preview\.wav\?v=\d+$/);
    expect(readdirSync(join(workDir, 'inputs')).filter((f) => f.startsWith('cloned-preview-'))).toEqual([]);

    // Zero-byte output rejected and temp files cleaned up
    const emptyOutPipe = new ReplicationPipeline({
      db,
      configStore,
      hub,
      runner: async (_cmd, args) => {
        writeFileSync(args[2]!, '');
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    await expect(
      emptyOutPipe.runVoiceClonePreview({
        jobId: 'job-test',
        refAudioPath: join(workDir, 'inputs/ref_audio.wav'),
        previewText: '空文件测试',
      }),
    ).rejects.toThrow(/为空/);
    expect(readdirSync(join(workDir, 'inputs')).filter((f) => f.startsWith('cloned-preview-'))).toEqual([]);

    // Concurrent delete before runner resolves must throw 'Job not found', NOT SQLITE_CONSTRAINT_FOREIGNKEY
    const deletingPipe = new ReplicationPipeline({
      db,
      configStore,
      hub,
      runner: async (_cmd, args) => {
        writeFileSync(args[2]!, 'WAV_AFTER_DELETE');
        db.deleteJob('job-test');
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    await expect(
      deletingPipe.runVoiceClonePreview({
        jobId: 'job-test',
        refAudioPath: join(workDir, 'inputs/ref_audio.wav'),
        previewText: '并发删除测试',
      }),
    ).rejects.toThrow('Job not found');
    expect(readdirSync(join(workDir, 'inputs')).filter((f) => f.startsWith('cloned-preview-'))).toEqual([]);

    hub.close();
    db.close();
  });
});
