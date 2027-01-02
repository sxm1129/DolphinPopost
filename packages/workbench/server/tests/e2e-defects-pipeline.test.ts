import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { JobPlan } from '../../shared/types.ts';
import { ConfigStore } from '../config.ts';
import { WorkbenchDb } from '../db.ts';
import { JobEventHub } from '../event-hub.ts';
import { rewriteScriptWithLlm } from '../maas-rewrite.ts';
import { isDefiniteNoChargeFailure } from '../pipeline-env.ts';
import { ReplicationPipeline, type ChildRunner } from '../pipeline.ts';

const dirs: string[] = [];
function makeTempDir(prefix = 'wb-e2e-defects-'): string {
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

function createPipelineHarness(opts: {
  topic?: string;
  withRefAudio?: boolean;
  withPerson?: boolean;
  plan?: JobPlan;
} = {}) {
  const dir = makeTempDir();
  const workDir = join(dir, 'jobs/job-defects');
  mkdirSync(join(workDir, 'inputs'), { recursive: true });
  mkdirSync(join(workDir, 'template'), { recursive: true });
  mkdirSync(join(workDir, 'project/assets'), { recursive: true });
  writeFileSync(join(workDir, 'inputs/ref_video.mp4'), 'FAKE_MP4');
  writeFileSync(join(workDir, 'inputs/ref-clip.mp4'), 'FAKE_CLIP');
  writeFileSync(join(workDir, 'inputs/ref-clip.key'), 'fixture-trim-key');
  writeFileSync(join(workDir, 'template/.speech-kind'), 'fixture-trim-key:on-camera');
  if (opts.withPerson !== false) {
    writeFileSync(join(workDir, 'inputs/person_image.png'), 'FAKE_PERSON_PNG');
  }
  if (opts.withRefAudio) {
    writeFileSync(join(workDir, 'inputs/ref_audio.wav'), 'FAKE_REF_AUDIO');
  }

  const configStore = new ConfigStore({
    workbenchHome: dir,
    env: {
      HOME: dir,
      MAAS_BASE_URL: 'https://maas.example',
      MAAS_API_KEY: 'sk-test-e2e-defects',
    },
  });
  const db = new WorkbenchDb(':memory:');
  const hub = new JobEventHub();

  db.createJob({
    id: 'job-defects',
    title: 'E2E Defects',
    topic: opts.topic ?? '智能手冲咖啡机',
    voiceMode: 'native_host',
    autoRun: false,
    trimStartSec: 0,
    trimEndSec: 6,
    anchorStrategy: 'raw_original',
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
    jobId: 'job-defects',
    role: 'ref_video',
    filename: 'ref.mp4',
    relPath: 'inputs/ref_video.mp4',
    mime: 'video/mp4',
    sizeBytes: 8,
  });
  if (opts.withPerson !== false) {
    db.upsertAsset({
      id: 'a-person',
      jobId: 'job-defects',
      role: 'person_image',
      filename: 'person.png',
      relPath: 'inputs/person_image.png',
      mime: 'image/png',
      sizeBytes: 15,
    });
  }
  if (opts.withRefAudio) {
    db.upsertAsset({
      id: 'a-aud',
      jobId: 'job-defects',
      role: 'ref_audio',
      filename: 'ref_audio.wav',
      relPath: 'inputs/ref_audio.wav',
      mime: 'audio/wav',
      sizeBytes: 14,
    });
  }
  if (opts.plan) {
    db.updateJob('job-defects', { plan: opts.plan });
  }
  return { dir, workDir, configStore, db, hub };
}

function makeSimplePlan(overrides: Partial<JobPlan> = {}): JobPlan {
  return {
    planVersion: 'v1',
    referenceDurationSec: 6,
    canvasWidth: 720,
    canvasHeight: 1280,
    aspect: '9:16',
    maxClipSec: 12,
    shotCount: 1,
    hasSplitScreen: false,
    anchorPrompt: '',
    detectedLanguage: 'zh',
    beats: [],
    shots: [
      {
        id: 'host',
        kind: 'host_talk',
        segmentIndex: 0,
        seconds: 6,
        aspect: '9:16',
        prompt: '竖屏 9:16，自然光室内展示',
        timelineStartSec: 0,
        timelineEndSec: 6,
      },
    ],
    ...overrides,
  };
}

describe('[P2] isDefiniteNoChargeFailure fail-closed guard', () => {
  it('returns true for definite pre-submit validation codes', () => {
    for (const code of [
      'BAD_CONFIG',
      'VIDEO_REQUEST_REJECTED',
      'VIDEO_QUOTE_INVALID',
      'VIDEO_QUOTE_EXPIRED',
      'VIDEO_QUOTE_CHANGED',
    ]) {
      expect(
        isDefiniteNoChargeFailure({
          code: 1,
          stdout: JSON.stringify({ error: { code, reason: 'local validation failed' } }),
          stderr: 'local validation failed',
        }),
      ).toBe(true);
    }

    expect(
      isDefiniteNoChargeFailure({
        code: 1,
        stdout: JSON.stringify({ error: { code: 'JOB_NOT_FOUND', reason: 'No matching video receipt to resume' } }),
        stderr: 'No matching video receipt to resume',
      }),
    ).toBe(true);

    expect(
      isDefiniteNoChargeFailure({
        code: 1,
        stdout: JSON.stringify({ error: { code: 'CONNECT_FAILED', reason: 'Video submit could not connect: ECONNREFUSED' } }),
        stderr: 'Video submit could not connect: ECONNREFUSED',
      }),
    ).toBe(true);
  });

  it('returns false for post-submit JOB_NOT_FOUND and ambiguous/sentinel/timeout failures', () => {
    expect(
      isDefiniteNoChargeFailure({
        code: 1,
        stdout: JSON.stringify({ error: { code: 'JOB_NOT_FOUND', reason: 'Video job v123 is no longer available (HTTP 404)' } }),
        stderr: 'Video job v123 is no longer available (HTTP 404)',
      }),
    ).toBe(false);

    expect(
      isDefiniteNoChargeFailure({
        code: 1,
        stdout: JSON.stringify({ error: { code: 'BAD_CONFIG', reason: 'submitting sentinel preserved at x.maas-job.json' } }),
        stderr: 'submitting sentinel preserved',
      }),
    ).toBe(false);

    for (const marker of [
      'OUTCOME_UNKNOWN',
      'TIMEOUT',
      'JOB_PERSIST_FAILED',
      'submitting sentinel preserved',
      'outcome unknown',
      'Video poll failed (400):',
    ]) {
      expect(
        isDefiniteNoChargeFailure({
          code: 1,
          stdout: JSON.stringify({
            error: {
              code: 'HTTP_400',
              reason: `${marker} {"error":{"metadata":{"billing_impact":"released"}}}`,
            },
          }),
          stderr: `${marker} {"error":{"metadata":{"billing_impact":"released"}}}`,
        }),
      ).toBe(false);
    }

    expect(isDefiniteNoChargeFailure({ code: 0, stderr: 'Video submit failed (400): {"metadata":{"billing_impact":"released"}}' })).toBe(false);
    expect(isDefiniteNoChargeFailure({ code: null, stderr: 'Video submit failed (400): {"metadata":{"billing_impact":"released"}}' })).toBe(false);
  });

  it('releases only explicit non-ambiguous client 4xx with metadata.billing_impact none|released', () => {
    for (const status of [400, 401, 403, 404, 413, 415, 422]) {
      expect(
        isDefiniteNoChargeFailure({
          code: 1,
          stderr: `Video submit failed (${status}): {"error":{"message":"bad","metadata":{"billing_impact":"released"}}}`,
        }),
      ).toBe(true);
      expect(
        isDefiniteNoChargeFailure({
          code: 1,
          stdout: JSON.stringify({
            error: {
              code: `HTTP_${status}`,
              reason: `Image generation failed (${status}): {"error":{"metadata":{"billing_impact":"NONE"}}}`,
            },
          }),
        }),
      ).toBe(true);
      expect(
        isDefiniteNoChargeFailure({
          code: 1,
          stderr: `TTS failed HTTP ${status}: {"error":{"metadata":{"billing_impact":"Released"}}}`,
        }),
      ).toBe(true);
    }

    // Truncated JSON snippet still resolves metadata.billing_impact safely
    expect(
      isDefiniteNoChargeFailure({
        code: 1,
        stderr: 'Video submit failed (400): {"error":{"message":"very long","metadata":{"billing_impact":"released","trace":"abc',
      }),
    ).toBe(true);

    // Missing, charged, unknown, or spoofed-in-message billing_impact must fail closed
    expect(
      isDefiniteNoChargeFailure({
        code: 1,
        stderr: 'Video submit failed (400): {"error":{"message":"invalid param"}}',
      }),
    ).toBe(false);
    expect(
      isDefiniteNoChargeFailure({
        code: 1,
        stderr: 'Video submit failed (400): {"error":{"metadata":{"billing_impact":"charged"}}}',
      }),
    ).toBe(false);
    expect(
      isDefiniteNoChargeFailure({
        code: 1,
        stderr: 'Video submit failed (400): {"error":{"metadata":{"billing_impact":"unknown"}}}',
      }),
    ).toBe(false);
    expect(
      isDefiniteNoChargeFailure({
        code: 1,
        stderr: 'Video submit failed (400): {"error":{"message":"{\\"metadata\\":{\\"billing_impact\\":\\"released\\"}}"}}',
      }),
    ).toBe(false);
    expect(
      isDefiniteNoChargeFailure({
        code: 1,
        stdout: JSON.stringify({
          error: {
            code: 'HTTP_400',
            reason: 'Video submit failed (400): {"error":{"metadata":{"billing_impact":"charged"}}}',
            metadata: { billing_impact: 'released' },
          },
        }),
      }),
    ).toBe(false);

    // Ambiguous/retryable HTTP codes NEVER auto-release even with billing_impact: released
    for (const status of [408, 409, 425, 429, 500, 502, 503, 504]) {
      expect(
        isDefiniteNoChargeFailure({
          code: 1,
          stderr: `Video submit failed (${status}): {"error":{"metadata":{"billing_impact":"released"}}}`,
        }),
      ).toBe(false);
    }
  });

  it('settles pipeline adapter reservations to released vs orphaned_unknown accurately', async () => {
    const h = createPipelineHarness({ plan: makeSimplePlan() });
    const runner: ChildRunner = async (_cmd, args) => {
      if (args[0]?.endsWith('gen.mjs') && args[1] === 'video') {
        return {
          code: 1,
          stdout: JSON.stringify({
            error: {
              code: 'HTTP_400',
              reason: 'Video submit failed (400): {"error":{"code":"PARAM_INVALID","metadata":{"billing_impact":"released"}}}',
            },
          }),
          stderr: 'Video submit failed (400): {"error":{"code":"PARAM_INVALID","metadata":{"billing_impact":"released"}}}',
        };
      }
      if (args[0]?.endsWith('gen.mjs') && args[1] === 'image') {
        return {
          code: 1,
          stdout: JSON.stringify({
            error: {
              code: 'HTTP_400',
              reason: 'Image generation failed (400): {"error":{"metadata":{"billing_impact":"none"}}}',
            },
          }),
          stderr: 'Image generation failed (400): {"error":{"metadata":{"billing_impact":"none"}}}',
        };
      }
      if (args[0]?.endsWith('tts.mjs')) {
        return {
          code: 1,
          stdout: '',
          stderr: 'TTS failed HTTP 400: {"error":{"metadata":{"billing_impact":"released"}}}',
        };
      }
      return { code: 0, stdout: '{}', stderr: '' };
    };

    const pipe = new ReplicationPipeline({
      db: h.db,
      configStore: h.configStore,
      hub: h.hub,
      runner,
    });

    await expect(pipe.generateAnchorImage('job-defects', { prompt: '室内背景', strategy: 'faithful_bg' })).rejects.toThrow();
    expect(h.db.listBudgetReservations({ jobId: 'job-defects' }).find((r) => r.unitId === 'anchor:image')?.status).toBe('released');

    await expect(
      pipe.runVoiceClonePreview({
        jobId: 'job-defects',
        refAudioPath: join(h.workDir, 'inputs/ref_video.mp4'),
        previewText: '测试试听',
      }),
    ).rejects.toThrow();
    expect(h.db.listBudgetReservations({ jobId: 'job-defects' }).find((r) => r.unitId === 'tts:preview')?.status).toBe('released');

    await pipe.runProduceStage('job-defects', new AbortController().signal);
    expect(h.db.getJob('job-defects')?.errorMessage).toContain('生成失败');
    expect(h.db.listBudgetReservations({ jobId: 'job-defects' }).find((r) => r.unitId === 'video:host')?.status).toBe('released');
    expect(h.db.countOrphanedBudgetReservations('job-defects')).toBe(0);

    // Ambiguous failure without billing_impact stays orphaned_unknown (fail-closed)
    const h2 = createPipelineHarness({ plan: makeSimplePlan() });
    const pipe2 = new ReplicationPipeline({
      db: h2.db,
      configStore: h2.configStore,
      hub: h2.hub,
      runner: async (_cmd, args) => {
        if (args[0]?.endsWith('gen.mjs') && args[1] === 'video') {
          return {
            code: 1,
            stdout: JSON.stringify({
              error: {
                code: 'HTTP_400',
                reason: 'Video submit failed (400): {"error":{"code":"PARAM_INVALID"}}',
              },
            }),
            stderr: 'Video submit failed (400): {"error":{"code":"PARAM_INVALID"}}',
          };
        }
        return { code: 0, stdout: '{}', stderr: '' };
      },
    });
    await pipe2.runProduceStage('job-defects', new AbortController().signal);
    expect(h2.db.getJob('job-defects')?.errorMessage).toContain('生成失败');
    expect(h2.db.listBudgetReservations({ jobId: 'job-defects' }).find((r) => r.unitId === 'video:host')?.status).toBe('orphaned_unknown');
    expect(h2.db.countOrphanedBudgetReservations('job-defects')).toBe(1);

    h.db.close();
    h2.db.close();
  });
});

describe('[P1] native_host omits stale ref_audio on silent beats and isolates hostFp', () => {
  it('writes firstFrame without audios when beats are empty or whitespace-only', async () => {
    for (const beats of [[], [{ index: 0, startSec: 0, endSec: 6, originalText: '', newText: '   ', maxChars: 10 }]]) {
      const h = createPipelineHarness({ withRefAudio: true, plan: makeSimplePlan({ beats }) });
      const seenReqs: Record<string, unknown>[] = [];
      const runner: ChildRunner = async (_cmd, args) => {
        if (args[0]?.endsWith('gen.mjs') && args[1] === 'video') {
          seenReqs.push(JSON.parse(readFileSync(args[2]!, 'utf8')) as Record<string, unknown>);
          return { code: 1, stdout: '', stderr: 'stop-after-inspect' };
        }
        return { code: 0, stdout: '{}', stderr: '' };
      };
      const pipe = new ReplicationPipeline({ db: h.db, configStore: h.configStore, hub: h.hub, runner });
      await pipe.runProduceStage('job-defects', new AbortController().signal);
      expect(seenReqs, h.db.getJob('job-defects')?.errorMessage ?? '').toHaveLength(1);
      expect(seenReqs[0]!.firstFrame).toBe(join(h.workDir, 'inputs/person_image.png'));
      expect(seenReqs[0]!).not.toHaveProperty('audios');
      expect(seenReqs[0]!).not.toHaveProperty('images');
      h.db.close();
    }
  });

  it('attaches audios only to spoken host segments and recomputes hostFp when switching silent <-> spoken', async () => {
    const twoShotPlan = makeSimplePlan({
      referenceDurationSec: 12,
      shotCount: 2,
      beats: [{ index: 0, startSec: 7, endSec: 10, originalText: '欢迎', newText: '欢迎使用这款咖啡机', maxChars: 20 }],
      shots: [
        {
          id: 'host-1',
          kind: 'host_talk',
          segmentIndex: 0,
          seconds: 6,
          aspect: '9:16',
          prompt: '竖屏 9:16，开场无台词展示',
          timelineStartSec: 0,
          timelineEndSec: 6,
        },
        {
          id: 'host-2',
          kind: 'host_talk',
          segmentIndex: 1,
          seconds: 6,
          aspect: '9:16',
          prompt: '竖屏 9:16，口播介绍',
          timelineStartSec: 6,
          timelineEndSec: 12,
        },
      ],
    });
    const h = createPipelineHarness({ withRefAudio: true, plan: twoShotPlan });
    h.db.updateJob('job-defects', { trimEndSec: 12 });
    const reqByFile = new Map<string, Record<string, unknown>>();
    const runner: ChildRunner = async (_cmd, args) => {
      if (args[0]?.endsWith('gen.mjs') && args[1] === 'video') {
        const reqPath = args[2]!;
        reqByFile.set(reqPath, JSON.parse(readFileSync(reqPath, 'utf8')) as Record<string, unknown>);
        writeFileSync(args[3]!, 'VIDEO_BYTES');
        return { code: 0, stdout: '{}', stderr: '' };
      }
      return { code: 0, stdout: '{}', stderr: '' };
    };
    const pipe = new ReplicationPipeline({ db: h.db, configStore: h.configStore, hub: h.hub, runner });
    await pipe.runProduceStage('job-defects', new AbortController().signal);

    const req1 = reqByFile.get(join(h.workDir, 'inputs/req-host-01.json'));
    const req2 = reqByFile.get(join(h.workDir, 'inputs/req-host-02.json'));
    expect(req1, h.db.getJob('job-defects')?.errorMessage ?? '').toBeDefined();
    expect(req2, h.db.getJob('job-defects')?.errorMessage ?? '').toBeDefined();
    expect(req1!.firstFrame).toBe(join(h.workDir, 'inputs/person_image.png'));
    expect(req1!).not.toHaveProperty('audios');
    expect(req2!.images).toEqual([join(h.workDir, 'inputs/person_image.png')]);
    expect(req2!.audios).toEqual([join(h.workDir, 'inputs/ref_audio.wav')]);

    // Switching segment 1 from silent -> spoken must miss cache and emit audios on req-host-01.json
    const fp1Before = readFileSync(join(h.workDir, 'project/assets/host-seg-01.mp4.workbench-req.sha256'), 'utf8').trim();
    const spokenBothPlan = {
      ...twoShotPlan,
      beats: [
        { index: 0, startSec: 1, endSec: 4, originalText: '开场', newText: '大家好', maxChars: 20 },
        ...twoShotPlan.beats,
      ],
    };
    h.db.updateJob('job-defects', { plan: spokenBothPlan });
    reqByFile.clear();
    await pipe.runProduceStage('job-defects', new AbortController().signal);
    const req1After = reqByFile.get(join(h.workDir, 'inputs/req-host-01.json'))!;
    expect(req1After.audios).toEqual([join(h.workDir, 'inputs/ref_audio.wav')]);
    expect(req1After.images).toEqual([join(h.workDir, 'inputs/person_image.png')]);
    expect(readFileSync(join(h.workDir, 'project/assets/host-seg-01.mp4.workbench-req.sha256'), 'utf8').trim()).not.toBe(fp1Before);
    expect(reqByFile.has(join(h.workDir, 'inputs/req-host-02.json'))).toBe(false);
    expect(existsSync(join(h.workDir, 'project/assets/host-seg-02.mp4'))).toBe(true);
    h.db.close();
  });
});

describe('[P2] anchorPrompt avoids literal topic quotes and forbids rendered text/badges', () => {
  it('fallback rewrite prompts drop 「」 quotes and forbid text, titles, watermarks, and AI badges', async () => {
    for (const anchorStrategy of ['faithful_bg', 'creative'] as const) {
      const res = await rewriteScriptWithLlm('', '', '', {
        topic: '极简北欧风咖啡机',
        beats: [{ index: 0, startSec: 0, endSec: 3, originalText: '大家好', newText: '大家好', maxChars: 10 }],
        hasSplitScreen: false,
        anchorStrategy,
        hasPersonImage: true,
        aspect: '9:16',
      });
      expect(res.anchorPrompt).toContain('极简北欧风咖啡机');
      expect(res.anchorPrompt).not.toContain('「');
      expect(res.anchorPrompt).not.toContain('」');
      expect(res.anchorPrompt).toMatch(/文字/);
      expect(res.anchorPrompt).toMatch(/标题/);
      expect(res.anchorPrompt).toMatch(/水印/);
      expect(res.anchorPrompt).toMatch(/AI角标/);
    }
  });

  it('LLM system prompt explicitly constrains anchorPrompt to pure visual scene without quoted text or AI badges', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ role: string; content: string }> };
      const sys = body.messages?.find((m) => m.role === 'system')?.content ?? '';
      const usr = body.messages?.find((m) => m.role === 'user')?.content ?? '';
      expect(sys).toMatch(/禁止用引号引用/);
      expect(sys).toMatch(/AI角标/);
      expect(usr).not.toContain('「极简北欧风咖啡机」');
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  beats: [{ index: 0, newText: '早安一杯好咖啡' }],
                  anchorPrompt: '温暖原木厨房台面与柔和晨光，写实摄影，无文字无标题无水印无AI角标',
                  brollPrompt: '手冲壶特写倾倒热水，无文字无水印无AI角标',
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const out = await rewriteScriptWithLlm('https://maas.example', 'sk-test', 'demo-llm', {
      topic: '极简北欧风咖啡机',
      beats: [{ index: 0, startSec: 0, endSec: 3, originalText: '大家好', newText: '大家好', maxChars: 10 }],
      hasSplitScreen: false,
      anchorStrategy: 'faithful_bg',
      hasPersonImage: true,
      aspect: '9:16',
    }, fetchMock);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(out.anchorPrompt).not.toContain('「');
  });

  it('noScript analyze path and generateAnchorImage fallback omit 「」 quotes and forbid text/titles/watermarks/AI badges', async () => {
    const h = createPipelineHarness({ topic: '户外露营电源' });
    let capturedImageReq: Record<string, unknown> | undefined;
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
        writeFileSync(join(h.workDir, 'ref/timeline.md'), '#01 0.00-8.00\n');
        return { code: 0, stdout: '{}', stderr: '' };
      }
      if (args[1] === 'image') {
        capturedImageReq = JSON.parse(readFileSync(args[2]!, 'utf8')) as Record<string, unknown>;
        return { code: 1, stdout: '', stderr: 'stop-after-inspect' };
      }
      return { code: 0, stdout: '{}', stderr: '' };
    };
    const pipe = new ReplicationPipeline({ db: h.db, configStore: h.configStore, hub: h.hub, runner });
    h.db.updateJob('job-defects', { trimEndSec: 8 });
    await pipe.runAnalyzeStage('job-defects', new AbortController().signal, 'demo-llm');
    const plan = h.db.getJob('job-defects')?.plan;
    expect(plan?.anchorPrompt).toContain('户外露营电源');
    expect(plan?.anchorPrompt).not.toContain('「');
    expect(plan?.anchorPrompt).not.toContain('」');
    expect(plan?.anchorPrompt).toMatch(/文字/);
    expect(plan?.anchorPrompt).toMatch(/标题/);
    expect(plan?.anchorPrompt).toMatch(/水印/);
    expect(plan?.anchorPrompt).toMatch(/AI角标/);

    // Clear plan.anchorPrompt and check generateAnchorImage fallback (non-raw_original strategy)
    h.db.updateJob('job-defects', { anchorStrategy: 'faithful_bg', plan: { ...plan!, anchorPrompt: '' } });
    await expect(pipe.generateAnchorImage('job-defects')).rejects.toThrow();
    const fallbackPrompt = String(capturedImageReq?.prompt ?? '');
    expect(fallbackPrompt).toContain('户外露营电源');
    expect(fallbackPrompt).not.toContain('「');
    expect(fallbackPrompt).not.toContain('」');
    expect(fallbackPrompt).toMatch(/文字/);
    expect(fallbackPrompt).toMatch(/标题/);
    expect(fallbackPrompt).toMatch(/水印/);
    expect(fallbackPrompt).toMatch(/AI角标/);
    h.db.close();
  });
});
