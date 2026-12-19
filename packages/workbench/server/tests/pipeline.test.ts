import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ConfigStore } from '../config.ts';
import { WorkbenchDb } from '../db.ts';
import { JobEventHub } from '../event-hub.ts';
import { classifyModels } from '../maas-client.ts';
import { parseTimelineMd, ReplicationPipeline, type ChildRunner } from '../pipeline.ts';
import { checkLoopbackCsrf } from '../router.ts';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) {
    const d = dirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

describe('ReplicationPipeline & helpers', () => {
  it('parses Popost timeline.md beats and split-screen shots', () => {
    const md = `# Timeline
## Beats
0 0.00-1.50 "最近列位发现了吗"
1 1.50-2.50 "咱身边换"
2 2.50-4.30 "国产大七座MPV的"
## Shots
#01 0.00-1.60 @0-48 | in start
#02 1.60-5.53 @48-166 | in wipe down 3f
#03 5.53-10.70 @166-321 | in cut
`;
    const parsed = parseTimelineMd(md);
    expect(parsed.beats).toHaveLength(3);
    expect(parsed.beats[2]?.originalText).toBe('国产大七座MPV的');
    expect(parsed.shotCount).toBe(3);
    expect(parsed.hasSplitScreen).toBe(true);
    expect(parsed.splitStartSec).toBe(1.6);
    expect(parsed.splitEndSec).toBe(5.53);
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

  it('runs Stage 1 analyze -> awaiting_confirm and Stage 2 produce -> completed with mocked runner', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wb-pipe-'));
    dirs.push(dir);
    const workDir = join(dir, 'jobs/job-test');
    mkdirSync(join(workDir, 'inputs'), { recursive: true });
    writeFileSync(join(workDir, 'inputs/ref_video.mp4'), 'FAKE_MP4');
    writeFileSync(join(workDir, 'inputs/person_image.png'), 'FAKE_PNG');

    const configStore = new ConfigStore({
      workbenchHome: dir,
      env: { HOME: dir, MAAS_BASE_URL: 'https://maas.example', MAAS_API_KEY: 'sk-test-123456' },
    });
    const db = new WorkbenchDb(':memory:');
    const hub = new JobEventHub();

    db.createJob({
      id: 'job-test',
      title: 'Test',
      topic: '新能源家庭 SUV',
      voiceMode: 'native_host',
      autoRun: false,
      trimStartSec: 0,
      trimEndSec: 10.7,
      anchorStrategy: 'faithful_bg',
      refAudioText: '',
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
      sizeBytes: 8,
    });
    db.upsertAsset({
      id: 'a-img',
      jobId: 'job-test',
      role: 'person_image',
      filename: 'mama.png',
      relPath: 'inputs/person_image.png',
      mime: 'image/png',
      sizeBytes: 8,
    });

    const runner: ChildRunner = async (cmd, args) => {
      const joined = args.join(' ');
      if (cmd === 'ffmpeg' && joined.includes('ref-clip.mp4')) {
        writeFileSync(join(workDir, 'inputs/ref-clip.mp4'), 'TRIMMED');
        return { code: 0, stdout: '', stderr: '' };
      }
      if (cmd === 'ffmpeg' && args[0] === '-i') {
        return { code: 1, stdout: '', stderr: 'Duration: 00:00:10.70, start: 0.000000' };
      }
      if (cmd === 'ffmpeg' && joined.includes('host-talk-composite.mp4')) {
        writeFileSync(join(workDir, 'project/assets/host-talk-composite.mp4'), 'COMP_MP4');
        return { code: 0, stdout: '', stderr: '' };
      }
      if (cmd === 'ffmpeg' && joined.includes('.speech.wav')) {
        writeFileSync(join(workDir, 'project/assets/host-talk-composite.mp4.speech.wav'), 'WAV');
        return { code: 0, stdout: '', stderr: '' };
      }
      if (joined.includes('video describe')) {
        mkdirSync(join(workDir, 'ref'), { recursive: true });
        writeFileSync(
          join(workDir, 'ref/timeline.md'),
          `0 0.00-1.50 "最近列位发现了吗"\n1 1.50-5.00 "国产大七座MPV"\n#01 0.00-1.50\n#02 1.50-5.00\n`,
        );
        return { code: 0, stdout: '{"ok":true}', stderr: '' };
      }
      if (joined.includes('gen.mjs image')) {
        const outFile = args[3] ?? '';
        writeFileSync(outFile, 'ANCHOR_PNG');
        return { code: 0, stdout: '{"credits":0}', stderr: '' };
      }
      if (joined.includes('gen.mjs video')) {
        const outFile = args[3] ?? '';
        writeFileSync(outFile, 'VIDEO_MP4');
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
      return { code: 0, stdout: '{"ok":true}', stderr: '' };
    };

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/v1/chat/completions')) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    beats: [
                      { index: 0, newText: '最近大家发现了吗' },
                      { index: 1, newText: '新能源家庭SUV' },
                    ],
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

    const pipeline = new ReplicationPipeline({ db, configStore, hub, runner, fetchImpl: mockFetch });
    const ac = new AbortController();

    await pipeline.runAnalyzeStage('job-test', ac.signal);
    const afterAnalyze = db.getJob('job-test');
    expect(afterAnalyze?.status).toBe('awaiting_confirm');
    expect(afterAnalyze?.plan?.beats[1]?.newText).toBe('新能源家庭SUV');
    expect(afterAnalyze?.estimate?.totalCny).toBeGreaterThan(0);
    const marker = readFileSync(join(workDir, 'template/.speech-kind'), 'utf8').trim();
    expect(marker).toMatch(/^[a-f0-9]{16}:on-camera$/);

    await pipeline.runProduceStage('job-test', ac.signal);
    const afterProduce = db.getJob('job-test');
    expect(afterProduce?.status).toBe('completed');
    expect(afterProduce?.result?.outputMp4Url).toContain('final.mp4');
    expect(afterProduce?.result?.speechShare).toBe(0.96);

    hub.close();
    db.close();
  });

  it('blocks cross-site/foreign-origin mutating requests while allowing loopback and GET requests', () => {
    expect(checkLoopbackCsrf('GET', { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' }).ok).toBe(true);
    expect(checkLoopbackCsrf('POST', {}).ok).toBe(true);
    expect(checkLoopbackCsrf('POST', { origin: 'http://127.0.0.1:4320', 'sec-fetch-site': 'same-origin' }).ok).toBe(true);
    expect(checkLoopbackCsrf('POST', { origin: 'http://localhost:5178', 'sec-fetch-site': 'same-site' }).ok).toBe(true);
    expect(checkLoopbackCsrf('POST', { 'sec-fetch-site': 'cross-site' }).ok).toBe(false);
    expect(checkLoopbackCsrf('DELETE', { origin: 'https://evil.example' }).ok).toBe(false);
    expect(checkLoopbackCsrf('PATCH', { origin: 'null' }).ok).toBe(false);
  });
});
