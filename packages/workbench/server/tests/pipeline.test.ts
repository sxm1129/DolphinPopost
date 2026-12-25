import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfigStore } from '../config.ts';
import { WorkbenchDb } from '../db.ts';
import { JobEventHub } from '../event-hub.ts';
import { classifyModels } from '../maas-client.ts';
import {
  buildToolEnv,
  defaultChildRunner,
  killActivePipelineProcessesSync,
  MAX_SINGLE_CLIP_SEC,
  nearestAspectRatio,
  parseAnchorKeyFile,
  parseLastJsonObject,
  parseTimelineMd,
  probeMediaInfo,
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
    if (url.includes('/v1/models/demo-img')) {
      return new Response(JSON.stringify({ data: { currency: 'CNY', image_price: '0.20' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(
      JSON.stringify({
        data: {
          currency: 'CNY',
          pricing_unit: 'video_second',
          pricing_tiers: { '480p': { unit_price: '0.35' } },
        },
      }),
      {
        status: 200,
        headers: { 'content-type': 'application/json' },
      },
    );
  };
}

describe('ReplicationPipeline & helpers', () => {
  it('parses Popost timeline.md beats verbatim (raw backslashes, flags, shown/speech, unsure) without false split-screen', () => {
    const md = `# Timeline
## Beats
0 0.00-1.50 "最近列位发现了吗"
1 1.50-2.50 on camera "咱身边换'新能源'了"
2 2.50-4.30 spoken only on camera "国产大七座SUV" (unsure)
3 4.30-6.00 on camera spoken only "C:\\new\\tab\\路径\\"
4 6.00-7.50 spoken only "纯旁白句子"
## Shots
#01 0.00-1.60 @0-48 | in start
#02 1.60-5.53 @48-166 | in wipe down 3f
#03 5.53-10.70 @166-321 | in cut
`;
    const parsed = parseTimelineMd(md);
    expect(parsed.beats).toHaveLength(5);
    expect(parsed.beats[0]?.originalText).toBe('最近列位发现了吗');
    expect(parsed.beats[0]?.shown).toBe(true);
    expect(parsed.beats[0]?.speech).toBeUndefined();
    expect(parsed.beats[1]?.originalText).toBe("咱身边换'新能源'了");
    expect(parsed.beats[1]?.shown).toBe(true);
    expect(parsed.beats[1]?.speech).toBe('on-camera');
    expect(parsed.beats[2]?.originalText).toBe('国产大七座SUV');
    expect(parsed.beats[2]?.shown).toBe(false);
    expect(parsed.beats[2]?.speech).toBe('on-camera');
    expect(parsed.beats[3]?.originalText).toBe('C:\\new\\tab\\路径\\');
    expect(parsed.beats[4]?.originalText).toBe('纯旁白句子');
    expect(parsed.beats[4]?.shown).toBe(false);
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

    await pipeline.runAnalyzeStage('job-test', ac.signal, 'demo-llm');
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

    expect(db.getAssetByRole('job-test', 'anchor_image')).toBeFalsy();
    await pipeline.generateAnchorImage('job-test');
    // Seed a stale speechShare from a prior ASR run; re-producing without POPOST_ASR_CMD must clear it.
    db.updateJob('job-test', { result: { speechShare: 0.95 } });
    await pipeline.runProduceStage('job-test', ac.signal);
    const afterProduce = db.getJob('job-test');
    expect(afterProduce?.status).toBe('completed');
    expect(afterProduce?.result?.outputMp4Url).toContain('final.mp4');
    expect(afterProduce?.result?.renderedVoiceMode).toBe('native_host');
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
      withPerson: false,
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
      if (cmd === 'ffmpeg' && (args[args.length - 1] ?? '').includes('.compose-tmp')) {
        writeFileSync(args[args.length - 1]!, 'NORM_MP4');
        return { code: 0, stdout: '', stderr: '' };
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

    // voice.m4a registered under voice_track & stale reviewSheetUrl explicitly cleared
    const done = db.getJob('job-test');
    expect(done?.status).toBe('completed');
    expect(done?.result?.renderedVoiceMode).toBe('clone_narration');
    expect(done?.result?.clonedWavUrl).toContain('project/assets/voice.m4a');
    expect(done?.result?.reviewSheetUrl).toBeUndefined();
    const audioAsset = db.getAssetByRole('job-test', 'voice_track');
    expect(audioAsset?.filename).toBe('voice.m4a');
    expect(audioAsset?.mime).toBe('audio/mp4');
    expect(db.getAssetByRole('job-test', 'cloned_preview')).toBeNull();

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

    await pipeline.runAnalyzeStage('job-test', new AbortController().signal, 'demo-llm');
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
      const h = createTestHarness({ voiceMode: 'native_host', withPerson: false, extraEnv: { POPOST_ASR_CMD: asrCmd } });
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
    await pipe1.runAnalyzeStage('job-test', new AbortController().signal, 'demo-llm');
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
    await pipe2.runAnalyzeStage('job-test', ac.signal, 'demo-llm');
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

    const fetchImpl = vi.fn(makeStandardFetch([{ index: 0, newText: '新台词' }]));
    const pipeline = new ReplicationPipeline({ db, configStore, hub, runner, fetchImpl });
    await pipeline.runAnalyzeStage('job-test', new AbortController().signal);
    expect(db.getJob('job-test')?.plan?.beats.length).toBeGreaterThan(0);
    expect(fetchImpl.mock.calls.some(([url]) => String(url).includes('chat/completions'))).toBe(false);
    expect(anchorGenCount).toBe(0);

    // Analysis may only reuse paid work. Generation is a separate user action.
    await pipeline.runAnalyzeStage('job-test', new AbortController().signal, 'demo-llm');
    expect(anchorGenCount).toBe(0);
    expect(db.getJob('job-test')?.status).toBe('awaiting_confirm');
    await pipeline.generateAnchorImage('job-test');
    expect(anchorGenCount).toBe(1);

    // Run 2: same person_image bytes -> reuses anchor
    await pipeline.runAnalyzeStage('job-test', new AbortController().signal, 'demo-llm');
    expect(anchorGenCount).toBe(1);

    // Run 3: person_image bytes changed IN PLACE at same path -> MUST regenerate anchor!
    writeFileSync(join(workDir, 'inputs/person_image.png'), 'DIFFERENT_PERSON_BYTES_V2');
    await pipeline.runAnalyzeStage('job-test', new AbortController().signal, 'demo-llm');
    expect(anchorGenCount).toBe(1);
    expect(db.getAssetByRole('job-test', 'anchor_image')).toBeFalsy();
    await pipeline.generateAnchorImage('job-test');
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

    await pipeline.runAnalyzeStage('job-test', new AbortController().signal, 'demo-llm');
    expect(describeArgs).toContain('--no-sound-analysis');
    expect(describeArgs).not.toContain('--no-speech');

    await pipeline.generateAnchorImage('job-test');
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

  it('blocks cross-site/foreign-origin/same-site cross-port/missing-Host requests while allowing strict same-origin loopback and GET requests', () => {
    expect(checkLoopbackCsrf('GET', { host: '127.0.0.1:4320', origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' }).ok).toBe(true);
    expect(checkLoopbackCsrf('POST', {}).ok).toBe(false);
    expect(checkLoopbackCsrf('POST', { host: '127.0.0.1:4320' }).ok).toBe(true);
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
    expect(checkLoopbackCsrf('POST', { host: '127.0.0.1:4320', 'sec-fetch-site': 'cross-site' }).ok).toBe(false);
    expect(checkLoopbackCsrf('DELETE', { host: '127.0.0.1:4320', origin: 'https://evil.example' }).ok).toBe(false);
    expect(checkLoopbackCsrf('PATCH', { host: '127.0.0.1:4320', origin: 'null' }).ok).toBe(false);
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
    const h2 = createTestHarness({ voiceMode: 'native_host', withPerson: false });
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
      withPerson: false,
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
    const { workDir, configStore, db, hub } = createTestHarness({ voiceMode: 'native_host', withPerson: false });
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
    await pipe.runAnalyzeStage('job-test', new AbortController().signal, 'demo-llm');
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
    let failSave = false;
    let saves = 0;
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
        saves++;
        if (failSave) return { code: 1, stdout: '', stderr: 'interrupted' };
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
    await pipeNoAsr.runAnalyzeStage('job-test', new AbortController().signal, 'demo-llm');
    expect(trimCount).toBe(1);
    expect(describeCount).toBe(1);
    expect(readFileSync(join(workDir, 'ref/.describe-key'), 'utf8').trim()).toMatch(/:0:(0|1):none:/);

    // Identical config + artifacts -> both trim and describe reused
    await pipeNoAsr.runAnalyzeStage('job-test', new AbortController().signal, 'demo-llm');
    expect(trimCount).toBe(1);
    expect(describeCount).toBe(1);

    // Delete ref/measure.json -> re-runs describe WITHOUT redoing trim
    rmSync(join(workDir, 'ref/measure.json'));
    await pipeNoAsr.runAnalyzeStage('job-test', new AbortController().signal, 'demo-llm');
    expect(trimCount).toBe(1);
    expect(describeCount).toBe(2);

    // Enable POPOST_ASR_CMD -> marker mismatch re-runs describe WITHOUT redoing trim
    const csWithAsr = new ConfigStore({
      workbenchHome: dir,
      env: { HOME: dir, MAAS_BASE_URL: 'https://maas.example', MAAS_API_KEY: 'sk-test-123456', POPOST_ASR_CMD: '/usr/bin/fake-asr' },
    });
    const pipeWithAsr = new ReplicationPipeline({ db, configStore: csWithAsr, hub, runner, fetchImpl: makeStandardFetch([{ index: 0, newText: '新句' }]) });
    await pipeWithAsr.runAnalyzeStage('job-test', new AbortController().signal, 'demo-llm');
    expect(trimCount).toBe(1);
    expect(describeCount).toBe(3);
    expect(readFileSync(join(workDir, 'ref/.describe-key'), 'utf8').trim()).toMatch(/:1:(0|1):[a-f0-9]{16}:/);

    // Change POPOST_ASR_CMD identity (boolean still true) -> invalidates describe cache
    const csOtherAsr = new ConfigStore({
      workbenchHome: dir,
      env: { HOME: dir, MAAS_BASE_URL: 'https://maas.example', MAAS_API_KEY: 'sk-test-123456', POPOST_ASR_CMD: '/usr/bin/other-asr' },
    });
    const pipeOtherAsr = new ReplicationPipeline({ db, configStore: csOtherAsr, hub, runner, fetchImpl: makeStandardFetch([{ index: 0, newText: '新句' }]) });
    await pipeOtherAsr.runAnalyzeStage('job-test', new AbortController().signal, 'demo-llm');
    expect(trimCount).toBe(1);
    expect(describeCount).toBe(4);

    // Delete only template/template.json -> re-runs template save WITHOUT re-running describe
    rmSync(join(workDir, 'template/template.json'));
    await pipeOtherAsr.runAnalyzeStage('job-test', new AbortController().signal, 'demo-llm');
    expect(trimCount).toBe(1);
    expect(describeCount).toBe(4);
    expect(existsSync(join(workDir, 'template/template.json'))).toBe(true);

    const key = join(workDir, 'ref/.describe-key');
    writeFileSync(key, readFileSync(key, 'utf8').replace(/^cuts-v2:/, ''));
    failSave = true;
    const previousSaves = saves;
    await pipeOtherAsr.runAnalyzeStage('job-test', new AbortController().signal, 'demo-llm');
    expect(db.getJob('job-test')?.status).toBe('failed');
    failSave = false;
    await pipeOtherAsr.runAnalyzeStage('job-test', new AbortController().signal, 'demo-llm');
    expect(trimCount).toBe(1);
    expect(describeCount).toBe(5);
    expect(saves).toBe(previousSaves + 2);

    hub.close();
    db.close();
  });

  it('uses deterministic voice clone preview hash path, preserves/cleans .maas-job.json properly, writes previewWavUrl only, and handles FK delete', async () => {
    const { workDir, configStore, db, hub } = createTestHarness({ withRefAudio: true });
    const seenOutPaths: string[] = [];
    const runner: ChildRunner = async (_cmd, args, opts) => {
      const outPath = args[2]!;
      seenOutPaths.push(outPath);
      if (opts?.signal?.aborted) {
        const err = new Error('aborted');
        err.name = 'AbortError';
        throw err;
      }
      writeFileSync(outPath, 'WAV_OK');
      writeFileSync(`${outPath}.maas-job.json`, '{"jobId":"j1"}');
      return { code: 0, stdout: '', stderr: '' };
    };
    const pipe = new ReplicationPipeline({ db, configStore, hub, runner });

    await expect(
      pipe.runVoiceClonePreview({ jobId: 'job-test', refAudioPath: join(workDir, 'inputs/ref_audio.wav'), previewText: '   ' }),
    ).rejects.toThrow(/不能为空/);
    await expect(
      pipe.runVoiceClonePreview({ jobId: 'job-test', refAudioPath: join(workDir, 'inputs/ref_audio.wav'), previewText: '字'.repeat(1001) }),
    ).rejects.toThrow(/1000/);

    // Retryable failure MUST preserve .maas-job.json at the deterministic hash path
    const failOncePipe = new ReplicationPipeline({
      db,
      configStore,
      hub,
      runner: async (_cmd, args) => {
        seenOutPaths.push(args[2]!);
        writeFileSync(`${args[2]!}.maas-job.json`, '{"jobId":"pending-1"}');
        return { code: 1, stdout: '', stderr: 'transient timeout' };
      },
    });
    await expect(
      failOncePipe.runVoiceClonePreview({
        jobId: 'job-test',
        refAudioPath: join(workDir, 'inputs/ref_audio.wav'),
        previewText: '你好，试听一下',
      }),
    ).rejects.toThrow(/transient timeout/);
    const firstOutPath = seenOutPaths[0]!;
    expect(firstOutPath).toMatch(/cloned-preview-[a-f0-9]{16}\.wav$/);
    expect(existsSync(`${firstOutPath}.maas-job.json`)).toBe(true);
    expect(readdirSync(join(workDir, 'inputs')).filter((f) => f.endsWith('.txt'))).toEqual([]);

    // Retry with identical inputs MUST reuse the exact same deterministic path and remove .maas-job.json on terminal success
    const out = await pipe.runVoiceClonePreview({
      jobId: 'job-test',
      refAudioPath: join(workDir, 'inputs/ref_audio.wav'),
      previewText: '你好，试听一下',
    });
    expect(seenOutPaths[1]).toBe(firstOutPath);
    expect(existsSync(`${firstOutPath}.maas-job.json`)).toBe(false);
    expect(out.sizeBytes).toBe(6);
    expect(out.url).toMatch(/cloned-preview-[a-f0-9]{16}\.wav$/);
    expect(out.url).not.toContain('?v=');
    expect(db.getJob('job-test')?.result?.previewWavUrl).toMatch(/cloned-preview-[a-f0-9]{16}\.wav\?v=\d+$/);
    expect(db.getJob('job-test')?.result?.clonedWavUrl).toBeUndefined();
    expect(db.getAssetByRole('job-test', 'cloned_preview')?.relPath).toMatch(/^inputs\/cloned-preview-[a-f0-9]{16}\.wav$/);

    // Cancel/abort MUST preserve .maas-job.json so retrying identical inputs resumes instead of double-billing (P0-1)
    const cancelAc = new AbortController();
    const cancelPipe = new ReplicationPipeline({
      db,
      configStore,
      hub,
      runner: async (_cmd, args) => {
        writeFileSync(`${args[2]!}.maas-job.json`, '{"jobId":"cancel-me"}');
        cancelAc.abort();
        return { code: 1, stdout: '', stderr: 'aborted' };
      },
    });
    await expect(
      cancelPipe.runVoiceClonePreview({
        jobId: 'job-test',
        refAudioPath: join(workDir, 'inputs/ref_audio.wav'),
        previewText: '取消测试',
        signal: cancelAc.signal,
      }),
    ).rejects.toThrow(/cancelled/i);
    expect(readdirSync(join(workDir, 'inputs')).filter((f) => f.endsWith('.maas-job.json'))).toHaveLength(1);
    for (const f of readdirSync(join(workDir, 'inputs'))) {
      if (f.endsWith('.maas-job.json')) rmSync(join(workDir, 'inputs', f), { force: true });
    }

    // Zero-byte output rejected and empty wav removed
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
    expect(readdirSync(join(workDir, 'inputs')).filter((f) => f.endsWith('.txt'))).toEqual([]);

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
    expect(readdirSync(join(workDir, 'inputs')).filter((f) => f.endsWith('.txt'))).toEqual([]);

    hub.close();
    db.close();
  });

  it('hardens defaultChildRunner: exit 0 wins over abort, chunk-split + encoded secret redaction, and 2MB stdout cap', async () => {
    const secret = 'sk-chunk/secret+abc=99';
    const encLower = encodeURIComponent(secret).toLowerCase();
    const jsonEsc = JSON.stringify(secret).slice(1, -1);

    // 1. Chunk-split & URL-encoded & JSON-escaped stderr redaction (zero leaks!)
    const seenLines: string[] = [];
    const scriptStderr = [
      `const s = ${JSON.stringify(secret)};`,
      `const lo = ${JSON.stringify(encLower)};`,
      `const je = ${JSON.stringify(jsonEsc)};`,
      `process.stderr.write('tok=' + s.slice(0, 6));`,
      `setTimeout(() => {`,
      `  process.stderr.write(s.slice(6) + ' lo=' + lo.slice(0, 8));`,
      `  setTimeout(() => {`,
      `    process.stderr.write(lo.slice(8) + ' je=' + je + '\\n');`,
      `  }, 15);`,
      `}, 15);`,
    ].join('\n');
    const r1 = await defaultChildRunner(process.execPath, ['-e', scriptStderr], {
      redact: secret,
      onStderrLine: (line) => seenLines.push(line),
    });
    expect(r1.code).toBe(0);
    expect(r1.stderr).not.toContain(secret);
    expect(r1.stderr).not.toContain(encLower);
    expect(r1.stderr).not.toContain(jsonEsc);
    expect(r1.stderr).toContain('tok=[REDACTED] lo=[REDACTED] je=[REDACTED]');
    expect(seenLines).toEqual(['tok=[REDACTED] lo=[REDACTED] je=[REDACTED]']);

    // 2. Exit 0 resolves even when AbortSignal fires right before close
    const ac = new AbortController();
    const scriptRace = [
      `process.on('SIGTERM', () => setTimeout(() => process.exit(0), 20));`,
      `process.stderr.write('READY\\n');`,
      `setTimeout(() => process.exit(0), 2000);`,
    ].join('\n');
    const r2 = await defaultChildRunner(process.execPath, ['-e', scriptRace], {
      signal: ac.signal,
      onStderrLine: (line) => {
        if (line === 'READY') ac.abort();
      },
    });
    expect(r2.code).toBe(0);

    // 3. Stdout tail bounded at 2 MB
    const scriptBigOut = `process.stdout.write('A'.repeat(2_500_000) + 'TAIL_END');`;
    const r3 = await defaultChildRunner(process.execPath, ['-e', scriptBigOut], {});
    expect(r3.code).toBe(0);
    expect(r3.stdout.length).toBeLessThanOrEqual(2 * 1024 * 1024);
    expect(r3.stdout.endsWith('TAIL_END')).toBe(true);
  });

  it('preserves shown/speech, enables captionShow:all, handles language-aware prompts/.speech.json, zero-beat native_host, and strips API secrets from render/look', async () => {
    const { workDir, configStore, db, hub } = createTestHarness({
      voiceMode: 'native_host',
      withPerson: false,
      extraEnv: { POPOST_ASR_CMD: '/usr/bin/fake-asr' },
    });
    mkdirSync(join(workDir, 'ref'), { recursive: true });
    mkdirSync(join(workDir, 'template'), { recursive: true });
    writeFileSync(join(workDir, 'ref/transcript.json'), JSON.stringify({ language: 'en', words: [] }));
    writeFileSync(
      join(workDir, 'template/template.json'),
      JSON.stringify({
        canvas: { width: 1080, height: 1920, fps: 30 },
        shots: [{ frames: 240 }],
        captions: {
          script: 'latin',
          beats: [{ start: 0, end: 120, text: 'Hello world', shown: false, speech: 'on-camera' }],
        },
      }),
    );
    writeFileSync(join(workDir, 'inputs/ref-clip.key'), 'k-en');
    writeFileSync(join(workDir, 'template/.speech-kind'), 'k-en:on-camera');

    const analysis = readStructuredAnalysis(workDir);
    expect(analysis.beats[0]?.shown).toBe(false);
    expect(analysis.beats[0]?.speech).toBe('on-camera');

    // Run analyze -> English detected, captionShowAll set, stale ref/text.json removed
    writeFileSync(join(workDir, 'ref/text.json'), '{"stale":true}');
    let textJsonExistedDuringDescribe = true;
    let hostReqPrompt = '';
    let renderEnv: NodeJS.ProcessEnv | undefined;
    let lookEnv: NodeJS.ProcessEnv | undefined;

    const runner: ChildRunner = async (cmd, args, opts) => {
      const joined = args.join(' ');
      if (cmd === 'ffmpeg' && joined.includes('ref-clip.mp4.tmp')) {
        writeFileSync(args[args.length - 1]!, 'TRIMMED');
        return { code: 0, stdout: '', stderr: '' };
      }
      if (cmd === 'ffmpeg' && args[0] === '-i') {
        return { code: 1, stdout: '', stderr: 'Duration: 00:00:08.00, Video: h264, 1080x1920, 30 fps' };
      }
      if (cmd === 'ffmpeg' && joined.includes('.speech.wav')) {
        writeFileSync(args[args.length - 1]!, 'WAV');
        return { code: 0, stdout: '', stderr: '' };
      }
      if (joined.includes('video describe')) {
        textJsonExistedDuringDescribe = existsSync(join(workDir, 'ref/text.json'));
        writeFileSync(join(workDir, 'ref/measure.json'), JSON.stringify({ source: { width: 1080, height: 1920, fps: 30, duration: 8 } }));
        writeFileSync(join(workDir, 'ref/timeline.md'), '0 0.00-4.00 spoken only on camera "Hello world"\n#01 0.00-8.00\n');
        return { code: 0, stdout: '{}', stderr: '' };
      }
      if (joined.includes('gen.mjs video')) {
        const req = JSON.parse(readFileSync(args[2]!, 'utf8')) as { prompt: string };
        hostReqPrompt = req.prompt;
        writeFileSync(args[3]!, 'VIDEO_MP4');
        return { code: 0, stdout: '{}', stderr: '' };
      }
      if (joined.includes('speech-check')) {
        return {
          code: 0,
          stdout: `info log line\n${JSON.stringify({ ok: true, clips: [{ share: 0.55 }], problems: [{ level: 'warning', message: 'Low confidence word' }] })}`,
          stderr: '',
        };
      }
      if (joined.includes('template fill')) {
        return {
          code: 0,
          stdout: `fill log\n${JSON.stringify({ ok: true, problems: [{ level: 'warning', message: 'Line 1 overrun warning' }], notes: [] })}`,
          stderr: '',
        };
      }
      if (joined.includes('video render')) {
        renderEnv = opts?.env;
        mkdirSync(join(workDir, 'project/out'), { recursive: true });
        writeFileSync(join(workDir, 'project/out/final.mp4'), 'FINAL');
        return { code: 0, stdout: '{}', stderr: '' };
      }
      if (joined.includes('video look')) {
        lookEnv = opts?.env;
        return { code: 1, stdout: 'no sheets', stderr: 'look failed' };
      }
      return { code: 0, stdout: '{}', stderr: '' };
    };

    // Seed stale result fields that re-analyze must drop
    db.updateJob('job-test', {
      result: {
        outputMp4Url: '/old-final.mp4',
        reviewSheetUrl: '/old-sheet.jpg',
        speechShare: 0.8,
        durationSec: 99,
        limitations: ['old'],
        clonedWavUrl: '/old-clone.wav',
        studioModifiedAt: '2026-01-01',
        studioExportAvailable: true,
        previewWavUrl: '/keep-preview.wav',
        anchorImageUrl: '/keep-anchor.png',
      },
    });

    const pipe = new ReplicationPipeline({
      db,
      configStore,
      hub,
      runner,
      fetchImpl: makeStandardFetch([{ index: 0, newText: 'Brew anywhere' }]),
    });
    await pipe.runAnalyzeStage('job-test', new AbortController().signal, 'demo-llm');
    expect(textJsonExistedDuringDescribe).toBe(false);
    const afterAnalyze = db.getJob('job-test');
    expect(afterAnalyze?.plan?.detectedLanguage).toBe('en');
    expect(afterAnalyze?.plan?.captionShowAll).toBe(true);
    expect(db.getAssetByRole('job-test', 'ref_clip')?.filename).toBe('ref-clip.mp4');
    expect(db.getAssetByRole('job-test', 'generated_clip')).toBeNull();
    // Stale fields dropped, valid preview/anchor kept
    expect(afterAnalyze?.result?.outputMp4Url).toBeUndefined();
    expect(afterAnalyze?.result?.reviewSheetUrl).toBeUndefined();
    expect(afterAnalyze?.result?.speechShare).toBeUndefined();
    expect(afterAnalyze?.result?.durationSec).toBeUndefined();
    expect(afterAnalyze?.result?.limitations).toBeUndefined();
    expect(afterAnalyze?.result?.clonedWavUrl).toBeUndefined();
    expect(afterAnalyze?.result?.studioModifiedAt).toBeUndefined();
    expect(afterAnalyze?.result?.studioExportAvailable).toBeUndefined();
    expect(afterAnalyze?.result?.previewWavUrl).toBe('/keep-preview.wav');
    expect(afterAnalyze?.result?.anchorImageUrl).toBe('/keep-anchor.png');

    // Seed stale voice-asked.json, assets/voice.m4a, and clonedWavUrl before native_host produce
    mkdirSync(join(workDir, 'project/assets'), { recursive: true });
    writeFileSync(join(workDir, 'project/voice-asked.json'), '{"asked":true}');
    writeFileSync(join(workDir, 'project/assets/voice.m4a'), 'OLD_VOICE');
    db.updateJob('job-test', { result: { ...(afterAnalyze?.result ?? {}), clonedWavUrl: '/stale-clone.wav' } });

    await pipe.runProduceStage('job-test', new AbortController().signal);
    expect(hostReqPrompt).not.toContain('全程用普通话');
    expect(existsSync(join(workDir, 'project/voice-asked.json'))).toBe(false);
    expect(existsSync(join(workDir, 'project/assets/voice.m4a'))).toBe(false);

    const speechReceipt = JSON.parse(readFileSync(join(workDir, 'project/assets/host-talk.mp4.speech.json'), 'utf8')) as {
      language?: string;
    };
    expect(speechReceipt.language).toBe('en');

    const fillJson = JSON.parse(readFileSync(join(workDir, 'fill.json'), 'utf8')) as { captionShow?: string };
    expect(fillJson.captionShow).toBe('all');

    expect(renderEnv?.MAAS_API_KEY).toBeUndefined();
    expect(renderEnv?.POPOST_LLM_KEY).toBeUndefined();
    expect(renderEnv?.POPOST_API_KEY).toBeUndefined();
    expect(lookEnv?.MAAS_API_KEY).toBeUndefined();
    expect(lookEnv?.POPOST_LLM_KEY).toBeUndefined();
    expect(lookEnv?.POPOST_API_KEY).toBeUndefined();

    const done = db.getJob('job-test');
    expect(done?.status).toBe('completed');
    expect(done?.result?.clonedWavUrl).toBeUndefined();
    expect(done?.result?.speechShare).toBe(0.55);
    expect(done?.result?.limitations?.some((l) => l.includes('Low confidence word'))).toBe(true);
    expect(done?.result?.limitations?.some((l) => l.includes('偏低'))).toBe(true);
    expect(done?.result?.limitations?.some((l) => l.includes('Line 1 overrun warning'))).toBe(true);
    expect(done?.result?.limitations?.some((l) => l.includes('look exit 1'))).toBe(true);

    // Zero-beat native_host skips .speech.json & ASR speech-check and avoids 「」
    let zeroBeatPrompt = '';
    let zeroBeatSpeechCheck = false;
    db.updateJob('job-test', {
      status: 'awaiting_confirm',
      plan: {
        referenceDurationSec: 6,
        shotCount: 1,
        hasSplitScreen: false,
        anchorPrompt: '',
        beats: [],
        shots: [{ id: 'host-talk', kind: 'host_talk', seconds: 6, aspect: '9:16', prompt: 'Show product' }],
      },
    });
    const zeroPipe = new ReplicationPipeline({
      db,
      configStore,
      hub,
      runner: async (_cmd, args) => {
        const joined = args.join(' ');
        if (joined.includes('gen.mjs video')) {
          zeroBeatPrompt = (JSON.parse(readFileSync(args[2]!, 'utf8')) as { prompt: string }).prompt;
          writeFileSync(args[3]!, 'SILENT_VIDEO');
          return { code: 0, stdout: '{}', stderr: '' };
        }
        if (joined.includes('speech-check')) {
          zeroBeatSpeechCheck = true;
        }
        if (joined.includes('video render')) {
          mkdirSync(join(workDir, 'project/out'), { recursive: true });
          writeFileSync(join(workDir, 'project/out/final.mp4'), 'FINAL2');
          return { code: 0, stdout: '{}', stderr: '' };
        }
        return { code: 0, stdout: '{}', stderr: '' };
      },
    });
    await zeroPipe.runProduceStage('job-test', new AbortController().signal);
    expect(zeroBeatPrompt).not.toContain('「」');
    expect(zeroBeatSpeechCheck).toBe(false);
    expect(existsSync(join(workDir, 'project/assets/host-talk.mp4.speech.json'))).toBe(false);
    expect(db.getJob('job-test')?.status).toBe('completed');

    hub.close();
    db.close();
  });

  it('guards anchorStrategy bypass, reconcile beat drift, autoRun >15s, <3s warning, baseUrl fingerprint, composite fps/setsar/atomic, broll aspect, and encoded reviewSheetUrl', async () => {
    // 1. autoRun > 60s fails fast before trim/OCR/LLM/anchor, and <3s logs warning
    const hLong = createTestHarness({ autoRun: true, trimStartSec: 0, trimEndSec: 65, withPerson: true });
    let longCalls = 0;
    const pipeLong = new ReplicationPipeline({
      db: hLong.db,
      configStore: hLong.configStore,
      hub: hLong.hub,
      runner: async () => {
        longCalls += 1;
        return { code: 0, stdout: '{}', stderr: '' };
      },
    });
    await pipeLong.runAnalyzeStage('job-test', new AbortController().signal, 'demo-llm');
    expect(hLong.db.getJob('job-test')?.status).toBe('failed');
    expect(hLong.db.getJob('job-test')?.errorMessage).toContain('60s');
    expect(longCalls).toBe(0);
    hLong.hub.close();
    hLong.db.close();

    const hShort = createTestHarness({ autoRun: false, trimStartSec: 1, trimEndSec: 2.2, withPerson: false });
    const pipeShort = new ReplicationPipeline({
      db: hShort.db,
      configStore: hShort.configStore,
      hub: hShort.hub,
      runner: async (cmd, args) => {
        const joined = args.join(' ');
        if (cmd === 'ffmpeg' && joined.includes('ref-clip.mp4.tmp')) {
          writeFileSync(args[args.length - 1]!, 'T');
          return { code: 0, stdout: '', stderr: '' };
        }
        if (cmd === 'ffmpeg' && args[0] === '-i') {
          return { code: 1, stdout: '', stderr: 'Duration: 00:00:05.00, Video: h264, 1080x1920, 30 fps' };
        }
        if (joined.includes('video describe')) {
          mkdirSync(join(hShort.workDir, 'ref'), { recursive: true });
          writeFileSync(join(hShort.workDir, 'ref/timeline.md'), '0 0.00-2.00 "你好"\n#01 0.00-3.00\n');
          return { code: 0, stdout: '{}', stderr: '' };
        }
        return { code: 0, stdout: '{}', stderr: '' };
      },
      fetchImpl: makeStandardFetch([{ index: 0, newText: '你好' }]),
    });
    await pipeShort.runAnalyzeStage('job-test', new AbortController().signal, 'demo-llm');
    expect(hShort.db.listEvents('job-test', 50).some((e) => e.level === 'warn' && e.message.includes('3.0s'))).toBe(true);
    hShort.hub.close();
    hShort.db.close();

    // 2. anchorStrategy bypass blocked before paid video gen
    const hAnchor = createTestHarness({ withPerson: true });
    hAnchor.db.updateJob('job-test', {
      anchorStrategy: 'faithful_bg',
      plan: {
        referenceDurationSec: 6,
        shotCount: 1,
        hasSplitScreen: false,
        anchorPrompt: '',
        beats: [{ index: 0, startSec: 0, endSec: 3, originalText: 'hi', newText: '你好' }],
        shots: [{ id: 'host-talk', kind: 'host_talk', seconds: 6, aspect: '9:16', prompt: 'p' }],
      },
    });
    let anchorGenCalled = 0;
    const pipeAnchor = new ReplicationPipeline({
      db: hAnchor.db,
      configStore: hAnchor.configStore,
      hub: hAnchor.hub,
      runner: async (_cmd, args) => {
        if (args.join(' ').includes('gen.mjs')) anchorGenCalled += 1;
        return { code: 0, stdout: '{}', stderr: '' };
      },
    });
    await pipeAnchor.runProduceStage('job-test', new AbortController().signal);
    expect(hAnchor.db.getJob('job-test')?.status).toBe('failed');
    expect(hAnchor.db.getJob('job-test')?.errorMessage).toContain('定妆照缺失');
    expect(anchorGenCalled).toBe(0);
    hAnchor.hub.close();
    hAnchor.db.close();

    // 3. Reconcile beat count drift fails fast before paid video gen
    const hDrift = createTestHarness({ voiceMode: 'clone_narration', withPerson: false, withRefAudio: true });
    mkdirSync(join(hDrift.workDir, 'template'), { recursive: true });
    writeFileSync(join(hDrift.workDir, 'inputs/ref-clip.key'), 'k-d');
    writeFileSync(join(hDrift.workDir, 'template/.speech-kind'), 'k-d:on-camera');
    hDrift.db.updateJob('job-test', {
      plan: {
        referenceDurationSec: 6,
        shotCount: 1,
        hasSplitScreen: false,
        anchorPrompt: '',
        beats: [
          { index: 0, startSec: 0, endSec: 3, originalText: 'a', newText: '第一句' },
          { index: 1, startSec: 3, endSec: 6, originalText: 'b', newText: '第二句' },
        ],
        shots: [{ id: 'host-talk', kind: 'host_talk', seconds: 6, aspect: '9:16', prompt: 'p' }],
      },
    });
    let driftGen = 0;
    const pipeDrift = new ReplicationPipeline({
      db: hDrift.db,
      configStore: hDrift.configStore,
      hub: hDrift.hub,
      runner: async (_cmd, args) => {
        const joined = args.join(' ');
        if (joined.includes('template save')) {
          writeFileSync(
            join(hDrift.workDir, 'template/template.json'),
            JSON.stringify({ canvas: { width: 1080, height: 1920, fps: 30 }, captions: { beats: [{ start: 0, end: 90, text: 'a' }] } }),
          );
          return { code: 0, stdout: '{}', stderr: '' };
        }
        if (joined.includes('gen.mjs')) driftGen += 1;
        return { code: 0, stdout: '{}', stderr: '' };
      },
    });
    await pipeDrift.runProduceStage('job-test', new AbortController().signal);
    expect(hDrift.db.getJob('job-test')?.status).toBe('failed');
    expect(hDrift.db.getJob('job-test')?.errorMessage).toContain('节拍数发生变化');
    expect(driftGen).toBe(0);
    hDrift.hub.close();
    hDrift.db.close();

    // 4. baseUrl in host/broll fp + composite probed fps + setsar=1 + atomic .tmp + encoded reviewSheetUrl
    const hComp = createTestHarness({ withPerson: false });
    mkdirSync(join(hComp.workDir, 'template'), { recursive: true });
    writeFileSync(join(hComp.workDir, 'inputs/ref-clip.key'), 'k-c');
    writeFileSync(join(hComp.workDir, 'template/.speech-kind'), 'k-c:on-camera');
    hComp.db.updateJob('job-test', {
      plan: {
        referenceDurationSec: 6,
        canvasWidth: 1080,
        canvasHeight: 1920,
        aspect: '9:16',
        shotCount: 2,
        hasSplitScreen: true,
        splitStartSec: 1,
        splitEndSec: 4,
        anchorPrompt: '',
        beats: [{ index: 0, startSec: 0, endSec: 4, originalText: 'a', newText: '你好' }],
        shots: [
          { id: 'host-talk', kind: 'host_talk', seconds: 6, aspect: '9:16', prompt: 'h' },
          { id: 'broll', kind: 'broll', seconds: 4, aspect: '4:3', prompt: 'b', splitStartSec: 1, splitEndSec: 4 },
        ],
      },
    });
    let compArgs: readonly string[] = [];
    let hostGenCount = 0;
    const compRunner: ChildRunner = async (cmd, args) => {
      const joined = args.join(' ');
      if (joined.includes('gen.mjs video')) {
        if (args[3]!.endsWith('host-talk.mp4')) hostGenCount += 1;
        writeFileSync(args[3]!, 'MP4');
        return { code: 0, stdout: '{}', stderr: '' };
      }
      if (cmd === 'ffmpeg' && args[0] === '-i') {
        return {
          code: 1,
          stdout: '',
          stderr: 'Duration: 00:00:06.00, Stream #0:0: Video: h264, 1080x1920, 30 fps, 30 tbr\nStream #0:1: Audio: aac, 48000 Hz, stereo',
        };
      }
      if (cmd === 'ffmpeg' && (args[args.length - 1] ?? '').includes('.compose-tmp')) {
        writeFileSync(args[args.length - 1]!, 'NORM');
        return { code: 0, stdout: '', stderr: '' };
      }
      if (cmd === 'ffmpeg' && joined.includes('host-talk-composite.mp4.tmp')) {
        compArgs = [...args];
        writeFileSync(args[args.length - 1]!, 'COMP');
        return { code: 0, stdout: '', stderr: '' };
      }
      if (cmd === 'ffmpeg' && joined.includes('.speech.wav')) {
        writeFileSync(args[args.length - 1]!, 'WAV');
        return { code: 0, stdout: '', stderr: '' };
      }
      if (joined.includes('video render')) {
        mkdirSync(join(hComp.workDir, 'project/out'), { recursive: true });
        writeFileSync(join(hComp.workDir, 'project/out/final.mp4'), 'FINAL');
        return { code: 0, stdout: '{}', stderr: '' };
      }
      if (joined.includes('video look')) {
        mkdirSync(join(hComp.workDir, 'review/shots'), { recursive: true });
        writeFileSync(join(hComp.workDir, 'review/shots/sheet #1.jpg'), 'JPG');
        return { code: 0, stdout: JSON.stringify({ ok: true, sheets: [{ file: 'review/shots/sheet #1.jpg' }] }), stderr: '' };
      }
      return { code: 0, stdout: '{}', stderr: '' };
    };
    const pipeComp = new ReplicationPipeline({ db: hComp.db, configStore: hComp.configStore, hub: hComp.hub, runner: compRunner });
    await pipeComp.runProduceStage('job-test', new AbortController().signal);
    expect(hostGenCount).toBe(1);
    expect(compArgs).toContain('30');
    expect(compArgs).not.toContain('24');
    expect(compArgs.join(' ')).toContain('setsar=1');
    expect(compArgs[compArgs.length - 1]).toMatch(/host-talk-composite\.mp4\.tmp$/);
    expect(existsSync(join(hComp.workDir, 'project/assets/host-talk-composite.mp4'))).toBe(true);
    expect(existsSync(join(hComp.workDir, 'project/assets/host-talk-composite.mp4.tmp'))).toBe(false);
    expect(hComp.db.getJob('job-test')?.result?.reviewSheetUrl).toContain('sheet%20%231.jpg');

    // Change baseUrl -> host fingerprint invalidated -> regenerates!
    const otherConfigStore = new ConfigStore({
      workbenchHome: hComp.dir,
      env: { HOME: hComp.dir, MAAS_BASE_URL: 'https://other-maas.example', MAAS_API_KEY: 'sk-test-123456' },
    });
    const pipeCompOther = new ReplicationPipeline({
      db: hComp.db,
      configStore: otherConfigStore,
      hub: hComp.hub,
      runner: compRunner,
    });
    await pipeCompOther.runProduceStage('job-test', new AbortController().signal);
    expect(hostGenCount).toBe(2);

    hComp.hub.close();
    hComp.db.close();
  });

  it('persists host-talk fingerprint on exit 0 even when abort fires right after completion', async () => {
    const h = createTestHarness({ withPerson: false });
    mkdirSync(join(h.workDir, 'template'), { recursive: true });
    writeFileSync(join(h.workDir, 'inputs/ref-clip.key'), 'k-race');
    writeFileSync(join(h.workDir, 'template/.speech-kind'), 'k-race:on-camera');
    h.db.updateJob('job-test', {
      plan: {
        referenceDurationSec: 6,
        shotCount: 1,
        hasSplitScreen: false,
        anchorPrompt: '',
        beats: [{ index: 0, startSec: 0, endSec: 3, originalText: 'a', newText: '你好' }],
        shots: [{ id: 'host-talk', kind: 'host_talk', seconds: 6, aspect: '9:16', prompt: 'p' }],
      },
    });
    const ac = new AbortController();
    const pipe = new ReplicationPipeline({
      db: h.db,
      configStore: h.configStore,
      hub: h.hub,
      runner: async (_cmd, args) => {
        if (args.join(' ').includes('gen.mjs video')) {
          writeFileSync(args[3]!, 'DONE_RIGHT_ON_CANCEL');
          ac.abort();
          return { code: 0, stdout: '{}', stderr: '' };
        }
        return { code: 0, stdout: '{}', stderr: '' };
      },
    });
    await pipe.runProduceStage('job-test', ac.signal);
    expect(h.db.getJob('job-test')?.status).toBe('cancelled');
    expect(existsSync(join(h.workDir, 'project/assets/host-talk.mp4.workbench-req.sha256'))).toBe(true);
    h.hub.close();
    h.db.close();
  });

  it('computes brollShot.aspect from inset panel box instead of hardcoding 16:9', async () => {
    const h = createTestHarness({ withPerson: false });
    const runner: ChildRunner = async (cmd, args) => {
      const joined = args.join(' ');
      if (cmd === 'ffmpeg' && joined.includes('ref-clip.mp4.tmp')) {
        writeFileSync(args[args.length - 1]!, 'T');
        return { code: 0, stdout: '', stderr: '' };
      }
      if (cmd === 'ffmpeg' && args[0] === '-i') {
        return { code: 1, stdout: '', stderr: 'Duration: 00:00:08.00, Video: h264, 1920x1080, 30 fps' };
      }
      if (joined.includes('video describe')) {
        mkdirSync(join(h.workDir, 'ref'), { recursive: true });
        writeFileSync(join(h.workDir, 'ref/measure.json'), JSON.stringify({ source: { width: 1920, height: 1080, fps: 30, duration: 8 } }));
        writeFileSync(join(h.workDir, 'ref/timeline.md'), '0 0.00-3.00 "你好"\n#01 0.00-4.00\n#02 4.00-8.00\n');
        writeFileSync(join(h.workDir, 'ref/inset.json'), JSON.stringify({ kind: 'split', box: [0.5, 0.1, 0.45, 0.8] }));
        return { code: 0, stdout: '{}', stderr: '' };
      }
      return { code: 0, stdout: '{}', stderr: '' };
    };
    const pipe = new ReplicationPipeline({
      db: h.db,
      configStore: h.configStore,
      hub: h.hub,
      runner,
      fetchImpl: makeStandardFetch([{ index: 0, newText: '你好' }]),
    });
    await pipe.runAnalyzeStage('job-test', new AbortController().signal, 'demo-llm');
    const broll = h.db.getJob('job-test')?.plan?.shots.find((s) => s.kind === 'broll');
    // 1920*0.45 = 864, 1080*0.8 = 864 -> square panel => 1:1
    expect(broll?.aspect).toBe('1:1');
    h.hub.close();
    h.db.close();
  });

  const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;
  it.skipIf(!hasFfmpeg)('real ffmpeg lavfi smoke test: trim hardens odd-dim (321x241), no-audio clip to even yuv420p + faststart', async () => {
    const h = createTestHarness({ trimStartSec: 0, trimEndSec: 3.1, withPerson: false });
    const rawOddPath = join(h.workDir, 'inputs/ref_video.mp4');
    const genOdd = spawnSync(
      'ffmpeg',
      [
        '-y',
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        'testsrc=duration=3.5:size=321x241:rate=25',
        '-pix_fmt',
        'yuv444p',
        '-c:v',
        'libx264',
        rawOddPath,
      ],
      { encoding: 'utf8' },
    );
    expect(genOdd.status).toBe(0);

    const pipe = new ReplicationPipeline({
      db: h.db,
      configStore: h.configStore,
      hub: h.hub,
      runner: async (cmd, args, opts) => {
        if (cmd === 'ffmpeg') return defaultChildRunner(cmd, args, opts);
        if (args.join(' ').includes('video describe')) {
          mkdirSync(join(h.workDir, 'ref'), { recursive: true });
          writeFileSync(join(h.workDir, 'ref/timeline.md'), '0 0.00-2.00 "Test"\n#01 0.00-3.10\n');
          return { code: 0, stdout: '{}', stderr: '' };
        }
        return { code: 0, stdout: '{}', stderr: '' };
      },
      fetchImpl: makeStandardFetch([{ index: 0, newText: 'Test' }]),
    });

    await pipe.runAnalyzeStage('job-test', new AbortController().signal, 'demo-llm');
    const clipAbs = join(h.workDir, 'inputs/ref-clip.mp4');
    expect(existsSync(clipAbs)).toBe(true);

    // Verify even dimensions (320x240) and yuv420p pixel format
    const probeRes = spawnSync('ffmpeg', ['-i', clipAbs], { encoding: 'utf8' });
    expect(probeRes.stderr).toMatch(/\b320x240\b/);
    expect(probeRes.stderr).toContain('yuv420p');

    // Verify +faststart: moov atom appears before mdat atom
    const bytes = readFileSync(clipAbs);
    const moovIdx = bytes.indexOf(Buffer.from('moov'));
    const mdatIdx = bytes.indexOf(Buffer.from('mdat'));
    expect(moovIdx).toBeGreaterThan(0);
    expect(mdatIdx).toBeGreaterThan(moovIdx);

    h.hub.close();
  });

  it('[P1-14] autoRun pauses BEFORE paid generateAnchorImage when LLM rewrite falls back', async () => {
    const h = createTestHarness({ autoRun: true, withPerson: true });

    const pipe = new ReplicationPipeline({
      db: h.db,
      configStore: h.configStore,
      hub: h.hub,
      runner: async (cmd, args) => {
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
          writeFileSync(join(h.workDir, 'ref/timeline.md'), '0 0.00-3.00 "原台词"\n#01 0.00-4.00\n');
          return { code: 0, stdout: '{}', stderr: '' };
        }
        return { code: 0, stdout: '{}', stderr: '' };
      },
      fetchImpl: async (input) => {
        if (String(input).endsWith('/v1/chat/completions')) {
          return new Response('rate limit', { status: 429 });
        }
        return new Response(JSON.stringify({ data: { pricing_tiers: { '480P': { cny_per_sec: 1, currency: 'CNY' } } } }), {
          status: 200,
        });
      },
    });
    const anchorSpy = vi.spyOn(pipe, 'generateAnchorImage');
    const produceSpy = vi.spyOn(pipe, 'runProduceStage');

    await pipe.runAnalyzeStage('job-test', new AbortController().signal, 'demo-llm');
    expect(anchorSpy).not.toHaveBeenCalled();
    expect(produceSpy).not.toHaveBeenCalled();
    expect(h.db.getJob('job-test')?.status).toBe('awaiting_confirm');

    h.hub.close();
    h.db.close();
  });

  it('[P1-10] uses ja (not Mandarin/zh-CN) in host_talk prompt and .speech.json for Japanese Kanji+Kana scripts', async () => {
    const jaLine = '今日の動画では新しいコーヒーマシンを紹介します';
    const h = createTestHarness({ voiceMode: 'native_host', withPerson: false });
    mkdirSync(join(h.workDir, 'template'), { recursive: true });
    writeFileSync(join(h.workDir, 'inputs/ref-clip.key'), 'k-ja');
    writeFileSync(join(h.workDir, 'template/.speech-kind'), 'k-ja:on-camera');
    h.db.updateJob('job-test', {
      plan: {
        referenceDurationSec: 6,
        shotCount: 1,
        hasSplitScreen: false,
        anchorPrompt: '',
        beats: [{ index: 0, startSec: 0, endSec: 4, originalText: jaLine, newText: jaLine }],
        shots: [{ id: 'host-talk', kind: 'host_talk', seconds: 6, aspect: '9:16', prompt: 'Show coffee machine' }],
      },
    });
    let hostPrompt = '';
    const pipe = new ReplicationPipeline({
      db: h.db,
      configStore: h.configStore,
      hub: h.hub,
      runner: async (cmd, args) => {
        const joined = args.join(' ');
        if (joined.includes('gen.mjs video')) {
          hostPrompt = (JSON.parse(readFileSync(args[2]!, 'utf8')) as { prompt: string }).prompt;
          writeFileSync(args[3]!, 'JA_MP4');
          return { code: 0, stdout: '{}', stderr: '' };
        }
        if (cmd === 'ffmpeg' && joined.includes('.speech.wav')) {
          writeFileSync(args[args.length - 1]!, 'JA_WAV');
          return { code: 0, stdout: '', stderr: '' };
        }
        if (cmd === 'ffmpeg' && args[0] === '-i') {
          return { code: 1, stdout: '', stderr: 'Duration: 00:00:06.00, Video: h264, 1080x1920, 30 fps' };
        }
        if (joined.includes('video render')) {
          mkdirSync(join(h.workDir, 'project/out'), { recursive: true });
          writeFileSync(join(h.workDir, 'project/out/final.mp4'), 'FINAL');
          return { code: 0, stdout: '{}', stderr: '' };
        }
        return { code: 0, stdout: '{}', stderr: '' };
      },
    });

    await pipe.runProduceStage('job-test', new AbortController().signal);
    expect(h.db.getJob('job-test')?.status).toBe('completed');
    expect(hostPrompt).toContain('Speak the following ja lines naturally');
    expect(hostPrompt).not.toContain('普通话');
    expect(hostPrompt).not.toContain('台词');
    const speechJson = JSON.parse(
      readFileSync(join(h.workDir, 'project/assets/host-talk.mp4.speech.json'), 'utf8'),
    ) as { language?: string };
    expect(speechJson.language).toBe('ja');

    h.hub.close();
    h.db.close();
  });

  it('[P1-11] expands holdTail in defaultChildRunner so percent-encoded multi-byte UTF-8 secrets never split across flush boundaries', async () => {
    const secret = `sk-${'🔑'.repeat(2000)}/end`;
    const mixedEncoded = encodeURIComponent(secret).replace(/%2F/g, '%2f').replace(/%F0/g, '%f0');
    const script = `
      const enc = process.env.TEST_ENC;
      const splitAt = Math.floor(enc.length * 0.7);
      process.stderr.write('a'.repeat(100000) + enc.slice(0, splitAt));
      setTimeout(() => {
        process.stderr.write(enc.slice(splitAt) + 'TAIL');
      }, 20);
    `;
    const res = await defaultChildRunner(process.execPath, ['-e', script], {
      env: { ...process.env, TEST_ENC: mixedEncoded },
      redact: secret,
    });
    expect(res.code).toBe(0);
    expect(res.stderr).toContain('[REDACTED]TAIL');
    expect(res.stderr).not.toContain(mixedEncoded.slice(0, 24));
    expect(res.stderr).not.toContain(mixedEncoded.slice(-24));
  });

  it('[P1-4] applies setJobEnricher to every emitted job event and strips studio* & anchorPromptStale on re-produce', async () => {
    const h = createTestHarness({ withPerson: false });
    mkdirSync(join(h.workDir, 'template'), { recursive: true });
    writeFileSync(join(h.workDir, 'inputs/ref-clip.key'), 'k-p14');
    writeFileSync(join(h.workDir, 'template/.speech-kind'), 'k-p14:on-camera');
    h.db.updateJob('job-test', {
      plan: {
        referenceDurationSec: 6,
        shotCount: 1,
        hasSplitScreen: false,
        anchorPrompt: '',
        beats: [{ index: 0, startSec: 0, endSec: 3, originalText: 'hi', newText: '你好' }],
        shots: [{ id: 'host-talk', kind: 'host_talk', seconds: 6, aspect: '9:16', prompt: 'p' }],
      },
      result: {
        studioModifiedAt: '2026-12-19T00:00:00.000Z',
        studioExportAvailable: true,
        anchorPromptStale: true,
      },
    });

    const emitted: Array<{ result?: { anchorPromptStale?: boolean; studioModifiedAt?: string; studioExportAvailable?: boolean } | null }> = [];
    const emitSpy = vi.spyOn(h.hub, 'emit');

    const pipe = new ReplicationPipeline({
      db: h.db,
      configStore: h.configStore,
      hub: h.hub,
      runner: async (cmd, args) => {
        const joined = args.join(' ');
        if (joined.includes('gen.mjs video')) {
          writeFileSync(args[3]!, 'MP4');
          return { code: 0, stdout: '{}', stderr: '' };
        }
        if (cmd === 'ffmpeg' && joined.includes('.speech.wav')) {
          writeFileSync(args[args.length - 1]!, 'WAV');
          return { code: 0, stdout: '', stderr: '' };
        }
        if (cmd === 'ffmpeg' && args[0] === '-i') {
          return { code: 1, stdout: '', stderr: 'Duration: 00:00:06.00' };
        }
        if (joined.includes('video render')) {
          mkdirSync(join(h.workDir, 'project/out'), { recursive: true });
          writeFileSync(join(h.workDir, 'project/out/final.mp4'), 'FINAL');
          return { code: 0, stdout: '{}', stderr: '' };
        }
        return { code: 0, stdout: '{}', stderr: '' };
      },
    });
    pipe.setJobEnricher((job) => ({
      ...job,
      result: { ...(job.result ?? {}), anchorPromptStale: job.status !== 'completed' },
    }));

    await pipe.runProduceStage('job-test', new AbortController().signal);
    for (const call of emitSpy.mock.calls) {
      if (call[1] === 'job') {
        emitted.push(call[2] as { result?: { anchorPromptStale?: boolean; studioModifiedAt?: string; studioExportAvailable?: boolean } | null });
      }
    }
    expect(emitted.length).toBeGreaterThan(0);
    expect(emitted[0]?.result?.anchorPromptStale).toBe(true);
    expect(emitted[emitted.length - 1]?.result?.anchorPromptStale).toBe(false);

    const done = h.db.getJob('job-test');
    expect(done?.status).toBe('completed');
    expect(done?.result?.studioModifiedAt).toBeUndefined();
    expect(done?.result?.studioExportAvailable).toBeUndefined();
    expect(done?.result?.anchorPromptStale).toBeUndefined();

    h.hub.close();
    h.db.close();
  });

  it('[P1-9] persists host-anchor-prompt.txt, removes it in raw_original, backfills on reuse, and blocks stale prompt before paid video gen', async () => {
    const h = createTestHarness({ withPerson: true });
    let videoGenCalls = 0;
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
        writeFileSync(join(h.workDir, 'ref/timeline.md'), '0 0.00-3.00 "你好"\n#01 0.00-8.00\n');
        return { code: 0, stdout: '{}', stderr: '' };
      }
      if (joined.includes('gen.mjs image')) {
        writeFileSync(args[3]!, 'ANCHOR_BYTES');
        return { code: 0, stdout: '{}', stderr: '' };
      }
      if (joined.includes('gen.mjs video')) {
        videoGenCalls += 1;
        return { code: 0, stdout: '{}', stderr: '' };
      }
      return { code: 0, stdout: '{}', stderr: '' };
    };
    const pipe = new ReplicationPipeline({
      db: h.db,
      configStore: h.configStore,
      hub: h.hub,
      runner,
      fetchImpl: makeStandardFetch([{ index: 0, newText: '你好' }]),
    });

    // 1. Confirmed generation writes the rewritten anchor prompt.
    await pipe.runAnalyzeStage('job-test', new AbortController().signal, 'demo-llm');
    await pipe.generateAnchorImage('job-test');
    const promptFile = join(h.workDir, 'inputs/host-anchor-prompt.txt');
    expect(readFileSync(promptFile, 'utf8')).toBe('室内书房定妆照');

    // 2. Delete prompt file & re-analyze with matching anchor key -> reuseAnchor backfills it
    rmSync(promptFile);
    await pipe.runAnalyzeStage('job-test', new AbortController().signal, 'demo-llm');
    expect(readFileSync(promptFile, 'utf8')).toBe('室内书房定妆照');

    // 3. Edit job.plan.anchorPrompt without regenerating anchor -> runProduceStage fails BEFORE paid video gen
    const job = h.db.getJob('job-test')!;
    h.db.updateJob('job-test', {
      plan: { ...job.plan!, anchorPrompt: '改成了户外咖啡厅背景' },
    });
    await pipe.runProduceStage('job-test', new AbortController().signal);
    expect(h.db.getJob('job-test')?.status).toBe('failed');
    expect(h.db.getJob('job-test')?.errorMessage).toBe(
      '定妆提示词已修改但未重新生成定妆照，请先返回第 2 步点击「重新生成定妆照」或恢复原提示词',
    );
    expect(videoGenCalls).toBe(0);

    // 4. [R2] Explicit empty prompt clears marker & plan.anchorPrompt instead of falling back
    const emptyAnchorRes = await pipe.generateAnchorImage('job-test', { prompt: '' });
    expect(emptyAnchorRes.prompt).toBe('');
    expect(readFileSync(promptFile, 'utf8')).toBe('');
    expect(h.db.getJob('job-test')?.plan?.anchorPrompt).toBe('');

    // 5. [R2] Dangling symlink at host-anchor-prompt.txt is rejected in runProduceStage
    rmSync(promptFile, { force: true });
    const { symlinkSync } = await import('node:fs');
    symlinkSync(join(h.workDir, 'nonexistent-target.txt'), promptFile);
    await pipe.runProduceStage('job-test', new AbortController().signal);
    expect(h.db.getJob('job-test')?.status).toBe('failed');
    expect(h.db.getJob('job-test')?.errorMessage).toContain('定妆提示词标记文件异常');
    expect(videoGenCalls).toBe(0);
    rmSync(promptFile, { force: true });

    // 6. raw_original mode removes host-anchor-prompt.txt
    await pipe.generateAnchorImage('job-test', { strategy: 'raw_original' });
    expect(existsSync(promptFile)).toBe(false);

    h.hub.close();
    h.db.close();
  });

  it('[Batch2] closes anchor abort/reuse DB gap, ASR silent-cache, broll/shotCount caps, missing prompt marker, render warnings, env stripping, and speech receipt preservation', async () => {
    const h = createTestHarness({ withPerson: true });
    h.db.updateJob('job-test', {
      language: 'en',
      plan: {
        referenceDurationSec: 6,
        shotCount: 1,
        hasSplitScreen: true,
        anchorPrompt: '室内书房定妆照',
        beats: [{ index: 0, startSec: 0, endSec: 9.5, originalText: '原句', newText: '*Hello* world' }],
        shots: [
          { id: 'host', kind: 'host_talk', seconds: 6, aspect: '9:16', prompt: 'host' },
          { id: 'broll', kind: 'broll', seconds: 25, aspect: '9:16', prompt: 'broll' },
        ],
      },
    });
    const ac = new AbortController();
    const anchorPipe = new ReplicationPipeline({
      db: h.db,
      configStore: h.configStore,
      hub: h.hub,
      runner: async (cmd, args) => {
        if (cmd === process.execPath && args[1] === 'image') {
          writeFileSync(String(args[3]), 'PAID_ANCHOR', 'utf8');
          ac.abort();
          return { code: 0, stdout: '{}', stderr: '' };
        }
        return { code: 0, stdout: '{}', stderr: '' };
      },
    });
    await expect(
      anchorPipe.generateAnchorImage('job-test', { prompt: '室内书房定妆照', signal: ac.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(h.db.getAssetByRole('job-test', 'anchor_image')).not.toBeNull();
    expect(h.db.getJob('job-test')?.result?.anchorImageUrl).toContain('host-anchor.png');

    // 2. broll.seconds > MAX_SINGLE_CLIP_SEC fails BEFORE paid video submit
    let videoCalls = 0;
    const guardPipe = new ReplicationPipeline({
      db: h.db,
      configStore: h.configStore,
      hub: h.hub,
      runner: async (_cmd, args) => {
        if (args.join(' ').includes('gen.mjs video')) videoCalls += 1;
        return { code: 0, stdout: '{}', stderr: '' };
      },
    });
    await guardPipe.runProduceStage('job-test', new AbortController().signal);
    expect(h.db.getJob('job-test')?.status).toBe('failed');
    expect(h.db.getJob('job-test')?.errorMessage).toContain('B-roll');
    expect(videoCalls).toBe(0);

    // 3. Missing host-anchor-prompt.txt fails closed before paid video submit
    const curJob = h.db.getJob('job-test')!;
    h.db.updateJob('job-test', {
      status: 'awaiting_confirm',
      plan: {
        ...curJob.plan!,
        hasSplitScreen: false,
        shots: [{ id: 'host', kind: 'host_talk', seconds: 6, aspect: '9:16', prompt: 'host' }],
      },
    });
    rmSync(join(h.workDir, 'inputs/host-anchor-prompt.txt'), { force: true });
    await guardPipe.runProduceStage('job-test', new AbortController().signal);
    expect(h.db.getJob('job-test')?.status).toBe('failed');
    expect(h.db.getJob('job-test')?.errorMessage).toContain('缺失');
    expect(videoCalls).toBe(0);

    // 4. Full produce with en language: strips *highlight*, English prompt, clamps .speech.json, surfaces render deliverable=false warning,
    // and deletes POPOST_VIDEO_CACHE solely on clone_narration fill --speak
    writeFileSync(join(h.workDir, 'inputs/host-anchor-prompt.txt'), '室内书房定妆照', 'utf8');
    let hostPromptSeen = '';
    let describeHasKey = true;
    let fillCacheEnv: string | undefined = 'UNSET';
    let speechCheckRuns = 0;
    const prevBase = process.env.POPOST_BASE_URL;
    const prevLowerKey = process.env.popost_api_key;
    process.env.POPOST_BASE_URL = 'https://private.example';
    process.env.popost_api_key = 'sk-leak-lower';
    try {
      const fullPipe = new ReplicationPipeline({
        db: h.db,
        configStore: h.configStore,
        hub: h.hub,
        runner: async (cmd, args, opts) => {
          const joined = args.join(' ');
          if (joined.includes('gen.mjs video') && joined.includes('req-host')) {
            hostPromptSeen = (JSON.parse(readFileSync(String(args[2]), 'utf8')) as { prompt: string }).prompt;
            mkdirSync(join(h.workDir, 'project/assets'), { recursive: true });
            writeFileSync(String(args[3]), 'HOST_MP4', 'utf8');
            return { code: 0, stdout: '{}', stderr: '' };
          }
          if (joined.includes('video describe')) {
            describeHasKey = Boolean(opts?.env?.MAAS_API_KEY || opts?.env?.POPOST_BASE_URL || opts?.env?.popost_api_key);
            return {
              code: 0,
              stdout:
                'warn: unclosed { "err\n' +
                JSON.stringify({
                  speechKind: { status: 'failed' },
                  leftOut: [{ part: 'speech', because: 'the transcription failed: asr crash' }],
                }),
              stderr: '',
            };
          }
          if (cmd.includes('ffmpeg') && args.includes('-vn')) {
            writeFileSync(String(args[args.length - 1]), 'WAV', 'utf8');
            return { code: 0, stdout: '', stderr: '' };
          }
          if (cmd.includes('ffmpeg') && args[0] === '-i') {
            return { code: 0, stdout: '', stderr: 'Duration: 00:00:06.00' };
          }
          if (joined.includes('speech-check')) {
            speechCheckRuns += 1;
            return { code: 0, stdout: JSON.stringify({ ok: true, clips: [{ share: 0.9, script: 2, heard: 2, spans: [[0, 1]] }] }), stderr: '' };
          }
          if (joined.includes('template fill')) {
            fillCacheEnv = opts?.env?.POPOST_VIDEO_CACHE;
            return { code: 0, stdout: '{}', stderr: '' };
          }
          if (joined.includes('video render')) {
            mkdirSync(join(h.workDir, 'project/out'), { recursive: true });
            writeFileSync(join(h.workDir, 'project/out/final.mp4'), 'FINAL', 'utf8');
            return {
              code: 0,
              stdout: JSON.stringify({ deliverable: false, problems: [{ level: 'warning', message: 'length mismatch' }] }),
              stderr: '',
            };
          }
          return { code: 0, stdout: '{}', stderr: '' };
        },
      });
      await fullPipe.runProduceStage('job-test', new AbortController().signal);
      expect(hostPromptSeen).toContain('Speak the following en lines naturally');
      expect(hostPromptSeen).toContain('Hello world');
      expect(hostPromptSeen).not.toContain('*Hello*');
      const speechReceipt = JSON.parse(readFileSync(join(h.workDir, 'project/assets/host-talk.mp4.speech.json'), 'utf8')) as {
        lines: Array<{ at: number; to: number }>;
      };
      expect(speechReceipt.lines[0]?.to).toBe(6);
      expect(h.db.getJob('job-test')?.result?.limitations).toContain('length mismatch');
      expect(speechCheckRuns).toBe(0);
      expect(fillCacheEnv).toBe('off');

      // Re-run in clone_narration: POPOST_VIDEO_CACHE must be deleted for fill --speak
      const refAudioAbs = join(h.workDir, 'inputs/ref.wav');
      writeFileSync(refAudioAbs, 'REF_WAV', 'utf8');
      h.db.upsertAsset({
        id: 'ra1',
        jobId: 'job-test',
        role: 'ref_audio',
        filename: 'ref.wav',
        relPath: 'inputs/ref.wav',
        mime: 'audio/wav',
        sizeBytes: 7,
      });
      h.db.updateJob('job-test', { voiceMode: 'clone_narration', status: 'awaiting_confirm' });
      await fullPipe.runProduceStage('job-test', new AbortController().signal);
      expect(fillCacheEnv).toBeUndefined();

      // Silent ASR failure in describe must NOT cache ref/.describe-key
      h.db.updateJob('job-test', { status: 'queued' });
      const asrCfg = {
        getResolved: () => ({
          ...h.configStore.getResolved(),
          tools: { ...h.configStore.getResolved().tools, asrCmd: 'fake-asr' },
        }),
      } as unknown as typeof h.configStore;
      const asrPipe = new ReplicationPipeline({
        db: h.db,
        configStore: asrCfg,
        hub: h.hub,
        runner: async (cmd, args, opts) => {
          const joined = args.join(' ');
          if (cmd.includes('ffmpeg')) {
            mkdirSync(join(h.workDir, 'inputs'), { recursive: true });
            writeFileSync(String(args[args.length - 1]), 'CLIP', 'utf8');
            return { code: 0, stdout: '', stderr: 'Duration: 00:00:06.00' };
          }
          if (joined.includes('video describe')) {
            describeHasKey = Boolean(opts?.env?.MAAS_API_KEY || opts?.env?.POPOST_BASE_URL || opts?.env?.popost_api_key);
            return {
              code: 0,
              stdout:
                'warn: unclosed { "err\n' +
                JSON.stringify({
                  speechKind: { status: 'failed' },
                  leftOut: [{ part: 'speech', because: 'the transcription failed: asr crash' }],
                }),
              stderr: '',
            };
          }
          return { code: 0, stdout: '{}', stderr: '' };
        },
      });
      await asrPipe.runAnalyzeStage('job-test', new AbortController().signal, 'demo-llm');
      expect(describeHasKey).toBe(false);
      expect(existsSync(join(h.workDir, 'ref/.describe-key'))).toBe(false);
      expect(h.db.getJob('job-test')?.errorMessage).toContain('语音转写失败');
      expect(h.db.getJob('job-test')?.errorMessage).toContain('asr crash');

      // getResolved() throw inside runAnalyzeStage is caught and fails the job cleanly (never stuck queued)
      const brokenCfg = {
        getResolved: () => {
          throw new Error('wrapper exploded');
        },
      } as unknown as typeof h.configStore;
      const brokenPipe = new ReplicationPipeline({
        db: h.db,
        configStore: brokenCfg,
        hub: h.hub,
        runner: async () => ({ code: 0, stdout: '', stderr: '' }),
      });
      h.db.updateJob('job-test', { status: 'queued', errorMessage: null });
      await brokenPipe.runAnalyzeStage('job-test', new AbortController().signal, 'demo-llm');
      expect(h.db.getJob('job-test')?.status).toBe('failed');
      expect(h.db.getJob('job-test')?.errorMessage).toContain('wrapper exploded');
    } finally {
      if (prevBase === undefined) delete process.env.POPOST_BASE_URL;
      else process.env.POPOST_BASE_URL = prevBase;
      if (prevLowerKey === undefined) delete process.env.popost_api_key;
      else process.env.popost_api_key = prevLowerKey;
      h.hub.close();
      h.db.close();
    }
  });

  it('[Batch2][P2-1] parseLastJsonObject prefers top-level describe JSON after unbalanced prefix and escaped quotes', async () => {
    const h = createTestHarness({ withPerson: false });
    try {
      const asrCfg = {
        getResolved: () => ({
          ...h.configStore.getResolved(),
          tools: { ...h.configStore.getResolved().tools, asrCmd: 'fake-asr' },
        }),
      } as unknown as typeof h.configStore;
      let describeStdout =
        'warn: unclosed { "err\n{"speechKind":{"status":"failed","kinds":"unconfirmed","phrases":0},"soundReading":{"analysis":"failed","why":"bad \\"fmt\\""},"pictures":{"shots":1,"transitions":[],"note":"open"},"leftOut":[{"part":"speech","because":"asr crash"}]}';
      const asrPipe = new ReplicationPipeline({
        db: h.db,
        configStore: asrCfg,
        hub: h.hub,
        runner: async (cmd, args) => {
          const joined = args.join(' ');
          if (cmd.includes('ffmpeg')) {
            mkdirSync(join(h.workDir, 'inputs'), { recursive: true });
            writeFileSync(String(args[args.length - 1]), 'CLIP', 'utf8');
            return { code: 0, stdout: '', stderr: 'Duration: 00:00:06.00' };
          }
          if (joined.includes('video describe')) {
            return { code: 0, stdout: describeStdout, stderr: '' };
          }
          return { code: 0, stdout: '{}', stderr: '' };
        },
      });
      await asrPipe.runAnalyzeStage('job-test', new AbortController().signal, 'demo-llm');
      expect(existsSync(join(h.workDir, 'ref/.describe-key'))).toBe(false);
      expect(h.db.getJob('job-test')?.status).toBe('failed');
      expect(h.db.getJob('job-test')?.errorMessage).toContain('语音转写失败');
      expect(h.db.getJob('job-test')?.errorMessage).toContain('asr crash');

      // Also confirm top-level speechKind.status === 'failed' alone (no leftOut) triggers failure.
      h.db.updateJob('job-test', { status: 'queued', errorMessage: null });
      describeStdout =
        'warn: unclosed { "err\n{"speechKind":{"status":"failed","kinds":"unconfirmed","phrases":0},"soundReading":{"analysis":"failed","why":"bad \\"fmt\\""},"pictures":{"shots":1,"transitions":[],"note":"open"},"leftOut":[]}';
      await asrPipe.runAnalyzeStage('job-test', new AbortController().signal, 'demo-llm');
      expect(existsSync(join(h.workDir, 'ref/.describe-key'))).toBe(false);
      expect(h.db.getJob('job-test')?.status).toBe('failed');
      expect(h.db.getJob('job-test')?.errorMessage).toContain('语音转写失败');
    } finally {
      h.hub.close();
      h.db.close();
    }
  });

  it.skipIf(process.platform === 'win32')('[Batch2][P1-14] defaultChildRunner reaps orphan descendant left in aborted process group', async () => {
    const dir = makeTempDir('wb-pgid-');
    const pidFile = join(dir, 'orphan.pid');
    const script = `
      const { spawn } = require('node:child_process');
      const { writeFileSync } = require('node:fs');
      const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
      writeFileSync(process.argv[1], String(child.pid), 'utf8');
      process.on('SIGTERM', () => process.exit(143));
      setTimeout(() => {}, 30000);
    `;
    const ac = new AbortController();
    const runPromise = defaultChildRunner(process.execPath, ['-e', script, pidFile], {
      cwd: dir,
      signal: ac.signal,
    });
    const deadline = Date.now() + 3000;
    while (!existsSync(pidFile) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(existsSync(pidFile)).toBe(true);
    const childPid = Number(readFileSync(pidFile, 'utf8').trim());
    expect(childPid).toBeGreaterThan(0);

    ac.abort();
    await expect(runPromise).rejects.toMatchObject({ name: 'AbortError' });
    // Orphan ignoring group SIGTERM? defaultChildRunner polls PGID and escalates SIGKILL.
    await new Promise((r) => setTimeout(r, 100));
    let alive = true;
    try {
      process.kill(childPid, 0);
    } catch (err) {
      alive = (err as NodeJS.ErrnoException).code === 'EPERM';
    }
    if (alive) {
      try {
        process.kill(childPid, 'SIGKILL');
      } catch {
        // ignore
      }
    }
    expect(alive).toBe(false);
  });

  it('[Batch2-R2][P1-1] reuseAnchor backfills anchor_image DB row with project/assets/host-anchor.png', async () => {
    const h = createTestHarness({ withPerson: true });
    let anchorGenCalls = 0;
    const pipe = new ReplicationPipeline({
      db: h.db,
      configStore: h.configStore,
      hub: h.hub,
      fetchImpl: makeStandardFetch(),
      runner: async (cmd, args) => {
        const joined = args.join(' ');
        if (cmd.includes('ffmpeg') && args.includes('-t')) {
          mkdirSync(join(h.workDir, 'inputs'), { recursive: true });
          writeFileSync(String(args[args.length - 1]), 'CLIP', 'utf8');
          return { code: 0, stdout: '', stderr: '' };
        }
        if (cmd.includes('ffmpeg') && args[0] === '-i') {
          return { code: 0, stdout: '', stderr: 'Duration: 00:00:06.00, Video: h264, 1080x1920, 30 fps' };
        }
        if (joined.includes('video describe')) {
          mkdirSync(join(h.workDir, 'ref'), { recursive: true });
          writeFileSync(
            join(h.workDir, 'ref/timeline.md'),
            '## 0.0–6.0s\n- speech: 你好世界\n',
            'utf8',
          );
          writeFileSync(join(h.workDir, 'ref/measure.json'), JSON.stringify({ shots: [{ id: 1, start: 0, end: 6 }] }), 'utf8');
          return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
        }
        if (cmd === process.execPath && args[1] === 'image') {
          anchorGenCalls += 1;
          mkdirSync(join(h.workDir, 'project/assets'), { recursive: true });
          writeFileSync(String(args[3]), 'ANCHOR_BYTES', 'utf8');
          return { code: 0, stdout: '{}', stderr: '' };
        }
        return { code: 0, stdout: '{}', stderr: '' };
      },
    });
    await pipe.runAnalyzeStage('job-test', new AbortController().signal, 'demo-llm');
    expect(anchorGenCalls).toBe(0);
    await pipe.generateAnchorImage('job-test');
    expect(anchorGenCalls).toBe(1);
    expect(h.db.getAssetByRole('job-test', 'anchor_image')?.relPath).toBe('project/assets/host-anchor.png');

    // Simulate late-abort recovery: disk anchor + key remain, DB row removed.
    h.db.deleteAssetsByRoles('job-test', ['anchor_image']);
    const cur = h.db.getJob('job-test')!;
    h.db.updateJob('job-test', { result: { ...(cur.result ?? {}), anchorImageUrl: undefined } });

    await pipe.runAnalyzeStage('job-test', new AbortController().signal, 'demo-llm');
    expect(anchorGenCalls).toBe(1);
    const backfilled = h.db.getAssetByRole('job-test', 'anchor_image');
    expect(backfilled?.relPath).toBe('project/assets/host-anchor.png');
    expect(h.db.getJob('job-test')?.result?.anchorImageUrl).toContain('project/assets/host-anchor.png');

    h.hub.close();
    h.db.close();
  });

  it('[Batch2-R2][P1-2] brollShot abort/delete exit aborts and awaits in-flight hostShot genTask', async () => {
    const h = createTestHarness({ withPerson: false });
    h.db.updateJob('job-test', {
      status: 'awaiting_confirm',
      anchorStrategy: 'raw_original',
      plan: {
        referenceDurationSec: 6,
        shotCount: 2,
        hasSplitScreen: true,
        anchorPrompt: '',
        beats: [{ index: 0, startSec: 0, endSec: 6, originalText: '原句', newText: '新台词' }],
        shots: [
          { id: 'host', kind: 'host_talk', seconds: 6, aspect: '9:16', prompt: 'host' },
          { id: 'broll', kind: 'broll', seconds: 6, aspect: '9:16', prompt: 'broll' },
        ],
      },
    });
    mkdirSync(join(h.workDir, 'ref'), { recursive: true });
    writeFileSync(join(h.workDir, 'ref/inset.json'), JSON.stringify({ x: 0, y: 0, w: 100, h: 100 }), 'utf8');

    let hostSettled = false;
    let hostAborted = false;
    let hostStartedResolve!: () => void;
    const hostStarted = new Promise<void>((r) => {
      hostStartedResolve = r;
    });

    const pipe = new ReplicationPipeline({
      db: h.db,
      configStore: h.configStore,
      hub: h.hub,
      runner: async (_cmd, args, opts) => {
        const joined = args.join(' ');
        if (joined.includes('gen.mjs video') && joined.includes('req-host')) {
          hostStartedResolve();
          return await new Promise((_resolve, reject) => {
            opts?.signal?.addEventListener(
              'abort',
              () => {
                hostAborted = true;
                setTimeout(() => {
                  hostSettled = true;
                  const err = new Error('aborted');
                  err.name = 'AbortError';
                  reject(err);
                }, 40);
              },
              { once: true },
            );
          });
        }
        return { code: 0, stdout: '{}', stderr: '' };
      },
    });

    // Delete job right after hostShot spawns, before brollShot runs its db.getJob guard.
    const originalGetJob = h.db.getJob.bind(h.db);
    let sawReqHost = false;
    try {
      vi.spyOn(h.db, 'getJob').mockImplementation((id) => {
        if (existsSync(join(h.workDir, 'inputs/req-broll.json'))) {
          sawReqHost = true;
          return null;
        }
        return originalGetJob(id);
      });
      const runPromise = pipe.runProduceStage('job-test', new AbortController().signal);
      await hostStarted;
      await runPromise;

      expect(sawReqHost).toBe(true);
      expect(hostAborted).toBe(true);
      expect(hostSettled).toBe(true);
    } finally {
      vi.restoreAllMocks();
      h.hub.close();
      h.db.close();
    }
  });

  it.skipIf(process.platform === 'win32')('[Batch1][P1-1] probeMediaInfo strips API secrets and POPOST_HOME from defaultChildRunner env', async () => {
    const dir = makeTempDir('wb-probe-env-');
    const envDump = join(dir, 'env.json');
    const dumpScript = join(dir, 'dump-env.mjs');
    const fakeFfmpeg = join(dir, 'fake-ffmpeg.sh');
    writeFileSync(
      dumpScript,
      `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(envDump)}, JSON.stringify(Object.keys(process.env)));\nprocess.stderr.write('Duration: 00:00:05.00\\n');\n`,
      'utf8',
    );
    writeFileSync(fakeFfmpeg, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(dumpScript)}\n`, 'utf8');
    chmodSync(fakeFfmpeg, 0o755);
    const sentinelKeys = ['MAAS_API_KEY', 'POPOST_API_KEY', 'POPOST_LLM_KEY', 'POPOST_BASE_URL', 'POPOST_HOME'] as const;
    const saved = new Map<string, string | undefined>(sentinelKeys.map((k) => [k, process.env[k]]));
    try {
      for (const k of sentinelKeys) process.env[k] = `sentinel-${k}`;
      const info = await probeMediaInfo(join(dir, 'sample.mp4'), defaultChildRunner, fakeFfmpeg);
      expect(info.durationSec).toBe(5);
      const childKeys = new Set((JSON.parse(readFileSync(envDump, 'utf8')) as string[]).map((k) => k.toUpperCase()));
      expect(childKeys.size).toBeGreaterThan(0);
      for (const k of sentinelKeys) {
        expect(childKeys.has(k)).toBe(false);
      }
    } finally {
      for (const [k, v] of saved.entries()) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it('[Batch1][P1-7] runProduceStage writes template/.speech-kind only after beat-count validation passes', async () => {
    const h = createTestHarness({ voiceMode: 'clone_narration', withPerson: true });
    const refAudioPath = join(h.workDir, 'inputs/ref-audio.wav');
    mkdirSync(join(h.workDir, 'inputs'), { recursive: true });
    writeFileSync(refAudioPath, 'WAV');
    h.db.upsertAsset({
      id: 'ref-audio-1',
      jobId: 'job-test',
      role: 'ref_audio',
      filename: 'ref-audio.wav',
      relPath: 'inputs/ref-audio.wav',
      mime: 'audio/wav',
      sizeBytes: 3,
    });
    h.db.updateJob('job-test', {
      status: 'awaiting_confirm',
      refAudioText: '参考干声文本',
      plan: {
        referenceDurationSec: 5,
        shotCount: 1,
        hasSplitScreen: false,
        anchorPrompt: 'host anchor',
        beats: [{ index: 0, startSec: 0, endSec: 5, originalText: '原句', newText: '新句' }],
        shots: [{ id: 'host', kind: 'host_talk', seconds: 5, aspect: '9:16', prompt: 'host prompt' }],
      },
    });
    mkdirSync(join(h.workDir, 'ref'), { recursive: true });
    mkdirSync(join(h.workDir, 'template'), { recursive: true });
    writeFileSync(join(h.workDir, 'template/.speech-kind'), 'old-key:on-camera', 'utf8');
    let genCalls = 0;
    let reconcileCalls = 0;
    const pipe = new ReplicationPipeline({
      db: h.db,
      configStore: h.configStore,
      hub: h.hub,
      runner: async (_cmd, args) => {
        const joined = args.join(' ');
        if (joined.includes('template save')) {
          reconcileCalls += 1;
          // Simulate reconcile producing 2 beats instead of the planned 1 beat
          writeFileSync(
            join(h.workDir, 'template/template.json'),
            JSON.stringify({
              frames: 150,
              canvas: { fps: 30, width: 720, height: 1280 },
              slots: {
                captions: [
                  { start: 0, end: 75, text: 'a', maxChars: 10 },
                  { start: 75, end: 150, text: 'b', maxChars: 10 },
                ],
              },
            }),
            'utf8',
          );
          return { code: 0, stdout: '{}', stderr: '' };
        }
        if (joined.includes('gen.mjs video')) {
          genCalls += 1;
          return { code: 1, stdout: '', stderr: 'should not reach paid video gen' };
        }
        return { code: 0, stdout: '{}', stderr: '' };
      },
    });
    try {
      await pipe.runProduceStage('job-test', new AbortController().signal);
      expect(h.db.getJob('job-test')?.status).toBe('failed');
      expect(h.db.getJob('job-test')?.errorMessage).toContain('节拍数发生变化');
      expect(readFileSync(join(h.workDir, 'template/.speech-kind'), 'utf8')).toBe('old-key:on-camera');
      expect(genCalls).toBe(0);

      // Retry must STILL enter reconcile and fail before paid generation (marker was not poisoned)
      h.db.updateJob('job-test', { status: 'awaiting_confirm', errorMessage: null });
      await pipe.runProduceStage('job-test', new AbortController().signal);
      expect(reconcileCalls).toBe(2);
      expect(h.db.getJob('job-test')?.status).toBe('failed');
      expect(h.db.getJob('job-test')?.errorMessage).toContain('节拍数发生变化');
      expect(genCalls).toBe(0);
    } finally {
      h.hub.close();
      h.db.close();
    }
  });

  it('[Batch1][P1-9] runAnalyzeStage checks ref/speech.json and rejects unverified ASR output to prevent cache poisoning', async () => {
    const h = createTestHarness({ withPerson: false });
    try {
      const asrCfg = {
        getResolved: () => ({
          ...h.configStore.getResolved(),
          tools: { ...h.configStore.getResolved().tools, asrCmd: 'fake-asr' },
        }),
      } as unknown as typeof h.configStore;
      let describeMode: 'disk-failed' | 'missing-and-corrupt' | 'recover' = 'disk-failed';
      let describeRuns = 0;
      const asrPipe = new ReplicationPipeline({
        db: h.db,
        configStore: asrCfg,
        hub: h.hub,
        fetchImpl: makeStandardFetch(),
        runner: async (cmd, args) => {
          const joined = args.join(' ');
          if (cmd.includes('ffmpeg')) {
            mkdirSync(join(h.workDir, 'inputs'), { recursive: true });
            writeFileSync(String(args[args.length - 1]), 'CLIP', 'utf8');
            return { code: 0, stdout: '', stderr: 'Duration: 00:00:06.00' };
          }
          if (joined.includes('video describe')) {
            describeRuns += 1;
            mkdirSync(join(h.workDir, 'ref'), { recursive: true });
            writeFileSync(join(h.workDir, 'ref/measure.json'), '{}', 'utf8');
            writeFileSync(join(h.workDir, 'ref/timeline.md'), '# timeline\n', 'utf8');
            if (describeMode === 'disk-failed') {
              writeFileSync(
                join(h.workDir, 'ref/speech.json'),
                JSON.stringify({ status: 'failed', why: 'asr timeout on disk' }),
                'utf8',
              );
              return { code: 0, stdout: 'warn: truncated { "err', stderr: '' };
            }
            if (describeMode === 'missing-and-corrupt') {
              rmSync(join(h.workDir, 'ref/speech.json'), { force: true });
              return { code: 0, stdout: 'not-json-at-all', stderr: '' };
            }
            writeFileSync(
              join(h.workDir, 'ref/speech.json'),
              JSON.stringify({ status: 'transcribed', confirmed: true, kinds: ['on-camera'], phrases: [] }),
              'utf8',
            );
            return { code: 0, stdout: '{"ok":true}', stderr: '' };
          }
          return { code: 0, stdout: '{}', stderr: '' };
        },
      });

      // 1) Truncated stdout + ref/speech.json status='failed' must NOT cache ref/.describe-key
      await asrPipe.runAnalyzeStage('job-test', new AbortController().signal, 'demo-llm');
      expect(existsSync(join(h.workDir, 'ref/.describe-key'))).toBe(false);
      expect(h.db.getJob('job-test')?.errorMessage).toContain('asr timeout on disk');

      // 2) Truncated stdout + missing ref/speech.json must NOT cache ref/.describe-key
      describeMode = 'missing-and-corrupt';
      h.db.updateJob('job-test', { status: 'queued', errorMessage: null });
      await asrPipe.runAnalyzeStage('job-test', new AbortController().signal, 'demo-llm');
      expect(existsSync(join(h.workDir, 'ref/.describe-key'))).toBe(false);
      expect(h.db.getJob('job-test')?.errorMessage).toContain('缺少 ref/speech.json');

      // 3) Seed a real matching ref/.describe-key via a valid describe run, verify cache hit, then poison ref/speech.json
      describeMode = 'recover';
      h.db.updateJob('job-test', { status: 'queued', errorMessage: null });
      await asrPipe.runAnalyzeStage('job-test', new AbortController().signal, 'demo-llm');
      const markerPath = join(h.workDir, 'ref/.describe-key');
      expect(existsSync(markerPath)).toBe(true);
      const realKey = readFileSync(markerPath, 'utf8');
      const runsAfterSeed = describeRuns;

      // Healthy cache hit keeps describeRuns unchanged
      h.db.updateJob('job-test', { status: 'queued', errorMessage: null });
      await asrPipe.runAnalyzeStage('job-test', new AbortController().signal, 'demo-llm');
      expect(describeRuns).toBe(runsAfterSeed);

      // Now keep the exact matching ref/.describe-key while poisoning ref/speech.json on disk
      writeFileSync(
        join(h.workDir, 'ref/speech.json'),
        JSON.stringify({ status: 'failed', why: 'stale poisoned' }),
        'utf8',
      );
      h.db.updateJob('job-test', { status: 'queued', errorMessage: null });
      await asrPipe.runAnalyzeStage('job-test', new AbortController().signal, 'demo-llm');
      expect(describeRuns).toBe(runsAfterSeed + 1);
      expect(readFileSync(markerPath, 'utf8')).toBe(realKey);
    } finally {
      h.hub.close();
      h.db.close();
    }
  });

  it('[Batch5][P2-1] parseLastJsonObject rejects truncated/broken outer payloads and gives fallback its own slice budget', () => {
    // Truncated outer object must NOT return inner sub-object
    expect(parseLastJsonObject('{"speechKind":{"status":"ok"},"leftOut":[{"part":"speech"}]')).toBeNull();
    // Truncated outer object after unclosed prefix must return null
    expect(parseLastJsonObject('warn: unclosed { "err\n{"outer":{"inner":1}')).toBeNull();
    // Earlier valid object must NOT be returned when trailing line-anchored JSON object is truncated
    expect(parseLastJsonObject('{"ok":true}\n{"outer":{"inner":1}')).toBeNull();
    // Closed broken outer JSON must NOT return inner sub-object
    expect(parseLastJsonObject('{"outer":oops,"inner":{"ok":true}}')).toBeNull();
    // Valid top-level object after unclosed prefix still succeeds
    expect(parseLastJsonObject('warn: unclosed { "err\n{"ok":true}')).toEqual({ ok: true });
    // Separate fallback slice budget allows finding an earlier valid object after primary budget exhaustion
    const bigBadA = `{"a":"${'x'.repeat(5_000_000)}",bad}`;
    const bigBadB = `{"b":"${'y'.repeat(4_000_000)}",bad}`;
    expect(parseLastJsonObject(`{"ok":true}\n${bigBadA}\n${bigBadB}`)).toEqual({ ok: true });
  });

  it('[Batch5][P2-3] redacts resolved.apiKey on ffmpeg runner calls and inside recordFailure', async () => {
    const secret = 'sk-ffmpeg-redact-secret-99999';
    const h = createTestHarness({ withPerson: false });
    try {
      h.configStore.update({ apiKey: secret });
      const seenRedacts: Array<{ cmd: string; args: string; redact?: string }> = [];
      const pipe = new ReplicationPipeline({
        db: h.db,
        configStore: h.configStore,
        hub: h.hub,
        runner: async (cmd, args, opts) => {
          seenRedacts.push({ cmd, args: args.join(' '), redact: opts?.redact });
          if (cmd === 'ffmpeg' && args.join(' ').includes('ref-clip.mp4.tmp')) {
            return { code: 1, stdout: '', stderr: `ffmpeg boom with ${secret}` };
          }
          return { code: 1, stdout: '', stderr: 'Duration: 00:00:06.00' };
        },
      });
      await pipe.runAnalyzeStage('job-test', new AbortController().signal, 'demo-llm');
      const trimCall = seenRedacts.find((c) => c.cmd === 'ffmpeg' && c.args.includes('ref-clip.mp4.tmp'));
      expect(trimCall?.redact).toBe(secret);
      expect(h.db.getJob('job-test')?.errorMessage).toContain('[REDACTED]');
      expect(h.db.getJob('job-test')?.errorMessage).not.toContain(secret);

      // Produce stage passes redact to compRes and wavRes and redacts recordFailure errorMessage
      const hProd = createTestHarness({ withPerson: false });
      try {
        hProd.configStore.update({ apiKey: secret });
        mkdirSync(join(hProd.workDir, 'template'), { recursive: true });
        writeFileSync(join(hProd.workDir, 'inputs/ref-clip.key'), 'k-r');
        writeFileSync(join(hProd.workDir, 'template/.speech-kind'), 'k-r:on-camera');
        hProd.db.updateJob('job-test', {
          plan: {
            referenceDurationSec: 6,
            shotCount: 2,
            hasSplitScreen: true,
            splitStartSec: 1,
            splitEndSec: 4,
            anchorPrompt: '',
            beats: [{ index: 0, startSec: 0, endSec: 3, originalText: 'a', newText: 'b' }],
            shots: [
              { id: 'host-talk', kind: 'host_talk', seconds: 6, aspect: '9:16', prompt: 'p' },
              { id: 'broll', kind: 'broll', seconds: 4, aspect: '9:16', prompt: 'b', splitStartSec: 1, splitEndSec: 4 },
            ],
          },
        });
        const prodRedacts: Array<{ args: string; redact?: string }> = [];
        const pipeProd = new ReplicationPipeline({
          db: hProd.db,
          configStore: hProd.configStore,
          hub: hProd.hub,
          runner: async (cmd, args, opts) => {
            const joined = args.join(' ');
            if (cmd === 'ffmpeg') prodRedacts.push({ args: joined, redact: opts?.redact });
            if (joined.includes('gen.mjs video')) {
              writeFileSync(args[3]!, 'MP4');
              return { code: 0, stdout: '{}', stderr: '' };
            }
            if (cmd === 'ffmpeg' && (args[args.length - 1] ?? '').includes('.compose-tmp')) {
              writeFileSync(args[args.length - 1]!, 'NORM');
              return { code: 0, stdout: '', stderr: '' };
            }
            if (cmd === 'ffmpeg' && joined.includes('host-talk-composite.mp4.tmp')) {
              writeFileSync(args[args.length - 1]!, 'COMP');
              return { code: 0, stdout: '', stderr: '' };
            }
            if (cmd === 'ffmpeg' && joined.includes('.speech.wav')) {
              return { code: 1, stdout: '', stderr: `wav err ${secret}` };
            }
            if (cmd === 'ffmpeg' && args[0] === '-i') {
              return {
                code: 1,
                stdout: '',
                stderr: 'Duration: 00:00:06.00, Video: h264, 1080x1920, 30 fps\nStream #0:1: Audio: aac, 48000 Hz, stereo',
              };
            }
            return { code: 0, stdout: '{}', stderr: '' };
          },
        });
        await pipeProd.runProduceStage('job-test', new AbortController().signal);
        expect(prodRedacts.find((c) => c.args.includes('host-talk-composite.mp4.tmp'))?.redact).toBe(secret);
        expect(prodRedacts.find((c) => c.args.includes('.speech.wav'))?.redact).toBe(secret);
        expect(hProd.db.getJob('job-test')?.errorMessage).toContain('[REDACTED]');
        expect(hProd.db.getJob('job-test')?.errorMessage).not.toContain(secret);
      } finally {
        hProd.hub.close();
        hProd.db.close();
      }
    } finally {
      h.hub.close();
      h.db.close();
    }
  });

  it('[Batch5][P2-7][P2-9] verifies host-anchor.key metadata (strategy/aspect/personSha256, ignores image model), rejects shotCount 0 and missing host_talk', async () => {
    const h = createTestHarness({ withPerson: true });
    try {
      let videoGenCalls = 0;
      const pipe = new ReplicationPipeline({
        db: h.db,
        configStore: h.configStore,
        hub: h.hub,
        runner: async (_cmd, args) => {
          const joined = args.join(' ');
          if (joined.includes('gen.mjs image')) {
            writeFileSync(args[3]!, 'ANCHOR');
            return { code: 0, stdout: '{}', stderr: '' };
          }
          if (joined.includes('gen.mjs video')) {
            videoGenCalls += 1;
            return { code: 0, stdout: '{}', stderr: '' };
          }
          return { code: 0, stdout: '{}', stderr: '' };
        },
      });
      const basePlan = {
        referenceDurationSec: 6,
        shotCount: 1,
        hasSplitScreen: false,
        aspect: '9:16',
        anchorPrompt: 'studio',
        beats: [{ index: 0, startSec: 0, endSec: 3, originalText: 'hi', newText: '你好' }],
        shots: [{ id: 'host-talk', kind: 'host_talk' as const, seconds: 6, aspect: '9:16', prompt: 'p' }],
      };
      h.db.updateJob('job-test', { anchorStrategy: 'faithful_bg', plan: basePlan });
      await pipe.generateAnchorImage('job-test', { prompt: 'studio', strategy: 'faithful_bg' });

      const keyRaw = readFileSync(join(h.workDir, 'inputs/host-anchor.key'), 'utf8');
      const parsedMeta = parseAnchorKeyFile(keyRaw);
      expect(parsedMeta?.strategy).toBe('faithful_bg');
      expect(parsedMeta?.aspect).toBe('9:16');
      expect(parsedMeta?.personSha256).toMatch(/^[a-f0-9]{64}$/);

      // Strategy mismatch blocks produce before paid video gen
      h.db.updateJob('job-test', { anchorStrategy: 'creative', plan: basePlan });
      await pipe.runProduceStage('job-test', new AbortController().signal);
      expect(h.db.getJob('job-test')?.errorMessage).toContain('定妆策略已修改');
      expect(videoGenCalls).toBe(0);

      // Aspect mismatch blocks produce before paid video gen
      h.db.updateJob('job-test', { anchorStrategy: 'faithful_bg', plan: { ...basePlan, aspect: '16:9' } });
      await pipe.runProduceStage('job-test', new AbortController().signal);
      expect(h.db.getJob('job-test')?.errorMessage).toContain('画面比例已变更');
      expect(videoGenCalls).toBe(0);

      // Missing host-anchor.key with matching prompt still passes anchor preflight (legacy test compatibility)
      const savedKey = keyRaw;
      rmSync(join(h.workDir, 'inputs/host-anchor.key'));
      h.db.updateJob('job-test', { anchorStrategy: 'faithful_bg', plan: basePlan });
      mkdirSync(join(h.workDir, 'template'), { recursive: true });
      writeFileSync(join(h.workDir, 'inputs/ref-clip.key'), 'k-ok');
      writeFileSync(join(h.workDir, 'template/.speech-kind'), 'k-ok:on-camera');
      await pipe.runProduceStage('job-test', new AbortController().signal);
      expect(videoGenCalls).toBe(1);
      // Restore key and verify changing models.image invalidates anchor reuse under the confirmed policy
      writeFileSync(join(h.workDir, 'inputs/host-anchor.key'), savedKey);
      const cur = h.db.getJob('job-test')!;
      h.db.updateJob('job-test', { models: { ...cur.models, image: 'other-image-model' } });
      await pipe.runProduceStage('job-test', new AbortController().signal);
      expect(h.db.getJob('job-test')?.errorMessage).toContain('生图模型已变更');
      h.db.updateJob('job-test', { models: cur.models });

      // person_image bytes changed in place blocks produce
      writeFileSync(join(h.workDir, 'inputs/person_image.png'), 'DIFFERENT_PERSON_BYTES');
      await pipe.runProduceStage('job-test', new AbortController().signal);
      expect(h.db.getJob('job-test')?.errorMessage).toContain('人物参考图已变更');

      // Corrupted host-anchor.key blocks produce
      writeFileSync(join(h.workDir, 'inputs/host-anchor.key'), '{not-json');
      await pipe.runProduceStage('job-test', new AbortController().signal);
      expect(h.db.getJob('job-test')?.errorMessage).toContain('定妆照校验标记异常');

      // P2-9: shotCount < 1 rejected before paid video gen
      const beforeZero = videoGenCalls;
      h.db.updateJob('job-test', { plan: { ...basePlan, shotCount: 0 } });
      await pipe.runProduceStage('job-test', new AbortController().signal);
      expect(h.db.getJob('job-test')?.status).toBe('failed');
      expect(h.db.getJob('job-test')?.errorMessage).toContain('1-100');
      expect(videoGenCalls).toBe(beforeZero);

      // P2-9: missing host_talk shot rejected before paid video gen
      h.db.updateJob('job-test', {
        plan: {
          ...basePlan,
          shots: [{ id: 'broll-only', kind: 'broll', seconds: 4, aspect: '9:16', prompt: 'b' }],
        },
      });
      await pipe.runProduceStage('job-test', new AbortController().signal);
      expect(h.db.getJob('job-test')?.status).toBe('failed');
      expect(h.db.getJob('job-test')?.errorMessage).toContain('host_talk');
      expect(videoGenCalls).toBe(beforeZero);
    } finally {
      h.hub.close();
      h.db.close();
    }
  });

  it('[Batch5][P2-12] runVoiceClonePreview includes baseUrl in previewHash', async () => {
    const h = createTestHarness({ voiceMode: 'clone_narration', withRefAudio: true });
    try {
      const seenPaths: string[] = [];
      const pipe = new ReplicationPipeline({
        db: h.db,
        configStore: h.configStore,
        hub: h.hub,
        runner: async (_cmd, args) => {
          seenPaths.push(args[2]!);
          writeFileSync(args[2]!, 'WAV123');
          return { code: 0, stdout: '{}', stderr: '' };
        },
      });
      h.configStore.update({ baseUrl: 'https://maas-a.example', apiKey: 'sk-test-123456' });
      const first = await pipe.runVoiceClonePreview({
        jobId: 'job-test',
        refAudioPath: join(h.workDir, 'inputs/ref_audio.wav'),
        previewText: '试听文案',
      });
      // Identical repeat click reuses the cached WAV without invoking paid TTS runner again
      const second = await pipe.runVoiceClonePreview({
        jobId: 'job-test',
        refAudioPath: join(h.workDir, 'inputs/ref_audio.wav'),
        previewText: '试听文案',
      });
      expect(seenPaths).toHaveLength(1);
      expect(second).toEqual(first);

      // Pending .maas-job.json sidecar prevents reusing a potentially incomplete WAV
      writeFileSync(`${seenPaths[0]}.maas-job.json`, '{"jobId":"pending"}', 'utf8');
      await pipe.runVoiceClonePreview({
        jobId: 'job-test',
        refAudioPath: join(h.workDir, 'inputs/ref_audio.wav'),
        previewText: '试听文案',
      });
      expect(seenPaths).toHaveLength(2);
      rmSync(`${seenPaths[0]}.maas-job.json`, { force: true });

      h.configStore.update({ baseUrl: 'https://maas-b.example', apiKey: 'sk-test-123456' });
      await pipe.runVoiceClonePreview({
        jobId: 'job-test',
        refAudioPath: join(h.workDir, 'inputs/ref_audio.wav'),
        previewText: '试听文案',
      });
      expect(seenPaths).toHaveLength(3);
      expect(seenPaths[0]).not.toBe(seenPaths[2]);
    } finally {
      h.hub.close();
      h.db.close();
    }
  });

  it('[Policy] generateAnchorImage records imageModel and runProduceStage blocks reuse when models.image changes', async () => {
    const h = createTestHarness({ withPerson: true });
    try {
      h.db.updateJob('job-test', {
        status: 'awaiting_confirm',
        anchorStrategy: 'faithful_bg',
        models: { image: 'img-model-a', video: 'vid-1', videoResolution: '720P', llm: 'llm-1', tts: 'tts-1' },
        plan: {
          referenceDurationSec: 5,
          shotCount: 1,
          hasSplitScreen: false,
          aspect: '9:16',
          anchorPrompt: 'host portrait',
          beats: [{ index: 0, startSec: 0, endSec: 5, originalText: 'a', newText: 'b' }],
          shots: [{ id: 'host', kind: 'host_talk', seconds: 5, aspect: '9:16', prompt: 'p' }],
        },
      });
      let genVideoCalls = 0;
      const pipe = new ReplicationPipeline({
        db: h.db,
        configStore: h.configStore,
        hub: h.hub,
        runner: async (_cmd, args) => {
          const joined = args.join(' ');
          if (joined.includes('gen.mjs image')) {
            writeFileSync(args[3]!, 'PNGDATA', 'utf8');
            return { code: 0, stdout: '{}', stderr: '' };
          }
          if (joined.includes('gen.mjs video')) {
            genVideoCalls += 1;
            return { code: 1, stdout: '', stderr: 'should not reach paid video gen' };
          }
          return { code: 0, stdout: '{}', stderr: '' };
        },
      });
      await pipe.generateAnchorImage('job-test', { strategy: 'faithful_bg', imageModel: 'img-model-a' });
      const keyMeta = JSON.parse(readFileSync(join(h.workDir, 'inputs/host-anchor.key'), 'utf8')) as {
        imageModel?: string;
      };
      expect(keyMeta.imageModel).toBe('img-model-a');

      const latest = h.db.getJob('job-test')!;
      h.db.updateJob('job-test', {
        status: 'awaiting_confirm',
        models: { ...latest.models, image: 'img-model-b' },
      });
      await pipe.runProduceStage('job-test', new AbortController().signal);
      expect(h.db.getJob('job-test')?.status).toBe('failed');
      expect(h.db.getJob('job-test')?.errorMessage).toContain('生图模型已变更');
      expect(genVideoCalls).toBe(0);
    } finally {
      h.hub.close();
      h.db.close();
    }
  });

  it.skipIf(process.platform === 'win32')('[Batch5][P2-13] killActivePipelineProcessesSync terminates live spawned process groups and clears tracking', async () => {
    const dir = makeTempDir('wb-kill-sync-');
    const pidFile = join(dir, 'child.pid');
    const script = `
      const { spawn } = require('node:child_process');
      const { writeFileSync } = require('node:fs');
      const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
      writeFileSync(process.argv[1], String(child.pid), 'utf8');
      setTimeout(() => {}, 30000);
    `;
    const runPromise = defaultChildRunner(process.execPath, ['-e', script, pidFile], { cwd: dir });
    const deadline = Date.now() + 3000;
    while (!existsSync(pidFile) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(existsSync(pidFile)).toBe(true);
    const grandChildPid = Number(readFileSync(pidFile, 'utf8').trim());

    const killed = killActivePipelineProcessesSync();
    expect(killed).toBe(1);
    const res = await runPromise;
    expect(res.code).not.toBe(0);

    await new Promise((r) => setTimeout(r, 100));
    let alive = true;
    try {
      process.kill(grandChildPid, 0);
    } catch (err) {
      alive = (err as NodeJS.ErrnoException).code === 'EPERM';
    }
    expect(alive).toBe(false);
    expect(killActivePipelineProcessesSync()).toBe(0);
  });
});
