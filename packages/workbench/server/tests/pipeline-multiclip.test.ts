import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runGenerator } from '../../../../skills/popost/tools/video/gen-openai-compatible/gen.mjs';
import type { JobPlan } from '../../shared/types.ts';
import { createRecipeForPreset } from '../../shared/recipe.ts';
import { ConfigStore } from '../config.ts';
import { WorkbenchDb } from '../db.ts';
import { JobEventHub } from '../event-hub.ts';
import { defaultChildRunner, ReplicationPipeline, type ChildRunner } from '../pipeline.ts';

function setupEnv(withVision = false) {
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
      ...(withVision && { POPOST_VISION_PYTHON: 'local-python' }),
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

  function setupSilentJob(generatedVideo?: Buffer, onVideo?: ChildRunner, source?: Buffer, catalog?: typeof fetch) {
    const { root, db, workDir, configStore, hub } = setupEnv(!!catalog);
    cleanups.push(() => {
      hub.close();
      db.close();
      rmSync(root, { recursive: true, force: true });
    });
    const job = db.createJob({
      id: 'job-1', title: 'silent', workDir, topic: '红色列车', autoRun: true, refAudioText: '',
      voiceMode: 'native_host', trimStartSec: 0, trimEndSec: 8, anchorStrategy: 'faithful_bg',
      models: { llm: 'llm-a', image: 'img-a', video: 'vid-a', videoResolution: '480P', tts: 'tts-a' },
    });
    writeFileSync(join(workDir, 'inputs/ref.mp4'), source ?? 'ref');
    db.upsertAsset({
      id: 'ref', jobId: job.id, role: 'ref_video', filename: 'ref.mp4', relPath: 'inputs/ref.mp4',
      mime: 'video/mp4', sizeBytes: 3,
    });
    const template = { canvas: { width: 576, height: 1024, fps: 30 }, frames: 240, shots: [{ frames: 240 }] };
    const paid: Array<{ kind: string; prompt: string }> = [];
    const runner: ChildRunner = async (cmd, args, opts) => {
      if (catalog && args[1]?.endsWith('track_edit.py')) {
        const mask = Buffer.from([0, ...Array<number>(325).fill(255), 69]).toString('base64');
        const points = Array.from({length:64}, (_,i) => ({ t:i/8, box:[0,0,1,1], mask, others:[] }));
        const label = JSON.parse(args[2]!).target === 'object' ? 39 : 0;
        return { code: 0, stdout: JSON.stringify({ points, fps: 8, segmentation: 'sam2', label }), stderr: '' };
      }
      if (cmd === 'ffmpeg' && source) return defaultChildRunner(cmd, args, opts);
      if (cmd === 'ffmpeg' && args.includes('-ss')) writeFileSync(args.at(-1)!, 'trim');
      else if (cmd === 'ffmpeg' && args.includes('1:a:0?')) writeFileSync(args.at(-1)!, 'edited');
      else if (cmd === 'ffmpeg' && generatedVideo) return defaultChildRunner(cmd, args, opts);
      if (args[2] === 'template' && args[3] === 'save') {
        writeFileSync(join(workDir, 'template/template.json'), JSON.stringify(template));
      }
      if (args[0]?.endsWith('gen.mjs')) {
        if (args[1] === 'video' && onVideo) return onVideo(cmd, args, opts);
        paid.push({ kind: args[1]!, prompt: JSON.parse(readFileSync(args[2]!, 'utf8')).prompt });
        writeFileSync(args[3]!, generatedVideo ?? 'generated');
      }
      if (args[2] === 'render') {
        mkdirSync(join(workDir, 'project/out'), { recursive: true });
        writeFileSync(join(workDir, args[args.indexOf('--out') + 1]!), 'rendered');
      }
      return { code: 0, stdout: '{}', stderr: '' };
    };
    const pipeline = new ReplicationPipeline({
      db, hub, configStore, runner, fetchImpl: catalog ?? (async () => Response.json({ data: {} })),
    });
    return { db, workDir, job, paid, pipeline, template, signal: new AbortController().signal };
  }

  function editFixture(onVideo?: ChildRunner, source?: Buffer, catalog?: typeof fetch) {
    const h = setupSilentJob(undefined, onVideo, source, catalog);
    h.db.updateJob(h.job.id, { anchorStrategy: 'source_edit' });
    const target = join(h.workDir, 'inputs/target.png');
    writeFileSync(target, 'target');
    h.db.upsertAsset({ id: 'target', jobId: h.job.id, role: 'person_image', relPath: 'inputs/target.png',
      filename: 'target.png', mime: 'image/png', sizeBytes: 6 });
    Object.assign(h.template, { format: 'popost-video-template', shots: [{ frames: 120 }, { frames: 120 }] });
    return { ...h, target };
  }

  it.each(['layered_mux', 'joint_single_call'] as const)('estimates outputs during initial %s analysis independently of shot count', async strategy => {
    const { db, job, pipeline, signal, paid } = editFixture(undefined, undefined,
      async () => Response.json({ data: { currency: 'CNY', pricing_unit: 'video_second', unit_price: 2 } }));
    const recipe = createRecipeForPreset('portrait_and_product');
    recipe.multiLayerStrategy = strategy;
    for (const layer of recipe.layers) {
      const filename = `${layer.id}.png`;
      writeFileSync(join(job.workDir, 'inputs', filename), layer.id);
      db.upsertAsset({ id: layer.id, jobId: job.id, role: 'layer_ref_image', relPath: `inputs/${filename}`,
        filename, mime: 'image/png', sizeBytes: layer.id.length });
      layer.refAssetIds = [layer.id];
      layer.editBox = { assetId: 'ref', atSec: 0, x: 0, y: 0, w: 1, h: 1 };
    }
    db.updateJob(job.id, { recipe });
    await pipeline.runAnalyzeStage(job.id, signal);
    const analyzed = db.getJob(job.id)!;
    expect(analyzed.errorMessage).toBeNull();
    expect(analyzed.plan).toMatchObject({ shotCount: 2, layerStrategyResolved: strategy });
    expect(analyzed.estimate?.items.map(item => item.estimatedCny)).toEqual(strategy === 'layered_mux' ? [16, 16] : [16]);
    expect(analyzed.estimate?.totalCny).toBeNull();
    expect(paid).toEqual([]);
  });

  it.each(['blocked', 'stale', 'changed', 'compatible'])('rechecks a %s portrait request before generation', async mode => {
    let checked = false;
    const { db, job, pipeline, target, signal, paid } = editFixture(undefined, undefined, async url => {
      if (!String(url).endsWith('/v1/models')) return Response.json({ data: {} });
      checked = true;
      if (mode === 'changed') writeFileSync(target, 'new image');
      return Response.json({ data: [{ id: 'vid-a', supports_real_person_assets: mode !== 'blocked' }] });
    });
    db.updateJob(job.id, { editTarget: 'person', topic: '左侧的人物',
      editBox: { assetId: 'ref', atSec: 0, x:0, y:0, w:1, h:1 } });
    await pipeline.runAnalyzeStage(job.id, signal, '', true);
    expect(db.getJob(job.id)?.plan?.portraitEdit).toBe(true);
    await pipeline.runProduceStage(job.id, signal, [], () => !checked || mode !== 'stale');
    expect(checked).toBe(true);
    expect(paid).toHaveLength(mode === 'compatible' ? 1 : 0);
    if (mode === 'blocked') expect(db.getJob(job.id)?.errorMessage).toContain('不支持真人素材');
    if (mode === 'stale') expect(db.getJob(job.id)?.status).toBe('awaiting_confirm');
    if (mode === 'changed') expect(db.getJob(job.id)?.errorMessage).toContain('已变化');
  });

  it.each(['person', 'object'] as const)('sends the selected %s edit scope with the saved instruction', async editTarget => {
    const { db, job, pipeline, signal, paid } = editFixture();
    db.updateJob(job.id, { editTarget, topic: '画面左侧，保持左行' });
    await pipeline.runAnalyzeStage(job.id, signal);
    const plan = db.getJob(job.id)!.plan!;
    db.updateJob(job.id, { plan: { ...plan, shots: [{ ...plan.shots[0]!, prompt: '只处理左侧，保持速度' }] } });
    await pipeline.runProduceStage(job.id, signal, [], () => true);
    expect(db.getJob(job.id)?.errorMessage).toBeNull();
    expect(paid).toHaveLength(1);
    expect(paid[0]?.prompt).toMatch(editTarget === 'person' ? /^只替换人物.*保留原片物品/ : /^只替换物品.*保留原片人物/);
    expect(paid[0]?.prompt).toContain('只处理左侧，保持速度');
  });

  it('confirms one original-video edit for two shots and sends only the trim and target via the actual adapter', async () => {
    const requests: Record<string, unknown>[] = [];
    const fetchImpl: typeof fetch = async (url, init) => {
      if (init?.method === 'POST') {
        requests.push(JSON.parse(String(init.body)));
        return Response.json({ job_id: 'edit', status: 'processing' });
      }
      if (!String(url).endsWith('.mp4')) return Response.json({ status: 'succeeded', video_url: 'https://cdn.example/clip.mp4' });
      return new Response(new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112, 105, 115, 111, 109, 0, 0, 2, 0]),
        { headers: { 'Content-Type': 'video/mp4' } });
    };
    const { db, job, pipeline, workDir, signal, paid } = editFixture(async (_, args, opts) => {
      const reply = await runGenerator(args.slice(1), { ...opts?.env, MAAS_RETRY_MAX_ATTEMPTS: '1' },
        { fetchImpl, sleepImpl: async () => {} });
      return { ...reply, code: reply.exitCode };
    });
    await pipeline.runAnalyzeStage(job.id, signal);
    const analyzed = db.getJob(job.id)!;
    expect(analyzed.status).toBe('awaiting_confirm');
    expect(analyzed.plan).toMatchObject({ shotCount: 2, shots: [{ id: 'source-edit', seconds: 8 }], beats: [] });
    expect(analyzed.plan?.editInputKey).toBeTruthy();
    expect(analyzed.estimate?.items).toHaveLength(1);
    expect(paid).toEqual([]);
    expect(requests).toEqual([]);
    await pipeline.runProduceStage(job.id, signal, [], () => true);
    expect(db.getJob(job.id)?.errorMessage).toBeNull();
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ duration: 8, generate_audio: false,
      prompt: expect.stringContaining('红色列车'),
      reference_videos: ['data:video/mp4;base64,' + Buffer.from('trim').toString('base64')],
      reference_images: ['data:image/png;base64,' + Buffer.from('target').toString('base64')] });
    expect(requests[0]).not.toHaveProperty('first_frame_image');
    expect(requests[0]).not.toHaveProperty('reference_audios');
    const fill = JSON.parse(readFileSync(join(workDir, 'fill.json'), 'utf8'));
    expect(fill).toMatchObject({ keepCuts: true, shots: [{ in: 0 }, { in: 'continue' }] });
    expect(fill.shots[0].footage).toBe(fill.shots[1].footage);
    await pipeline.runProduceStage(job.id, signal, [], () => true);
    expect(requests).toHaveLength(1);
  });

  it.skipIf(spawnSync('ffmpeg', ['-version']).status !== 0).each([4, 8, 15])('matches the original frame clock for a %is 24 fps edit across a cut at frame 92', async seconds => {
    const source = execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `testsrc2=s=160x90:r=30000/1001:d=${seconds + 0.4}`,
      '-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds + 0.4}`, '-c:v', 'libx264', '-c:a', 'aac', '-f', 'matroska', 'pipe:1']);
    const { db, workDir, job, pipeline, signal, template } = editFixture(async (_, args) => {
      execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `testsrc2=s=160x90:r=24:d=${seconds}`, '-c:v', 'libx264', args[3]!]);
      return { code: 0, stdout: '', stderr: '' };
    }, source);
    db.updateJob(job.id, { trimEndSec: seconds });
    template.frames = seconds * 30;
    template.shots = [{ frames: 92 }, { frames: template.frames - 92 }];
    await pipeline.runAnalyzeStage(job.id, signal);
    expect(db.getJob(job.id)?.plan?.shots[0]?.seconds).toBe(seconds);
    await pipeline.runProduceStage(job.id, signal, [], () => true);
    expect(db.getJob(job.id)?.errorMessage).toBeNull();
    for (const file of ['inputs/ref-clip.mp4', 'project/assets/source-edit-mux.mp4']) {
      const report = execFileSync('ffmpeg', ['-v', 'error', '-i', join(workDir, file), '-map', '0:v', '-map', '0:a',
        '-f', 'framemd5', 'pipe:1'], { encoding: 'utf8' });
      expect(report).toContain('#tb 0: 1/30');
      expect(report.match(/^0,/gm)).toHaveLength(seconds * 30);
      expect(report).toMatch(/^1,/m);
    }
  });

  it.skipIf(spawnSync('ffmpeg', ['-version']).status !== 0).each([117, 116])(
    'only bridges a short edit tail across the original cut (%i of 120 frames)', async returned => {
      const source = execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=160x90:r=24:d=5',
        '-c:v', 'libx264', '-f', 'matroska', 'pipe:1']);
      const { db, workDir, job, pipeline, signal, template } = editFixture(async (_, args) => {
        execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=160x90:r=24',
          '-frames:v', String(returned), '-c:v', 'libx264', args[3]!]);
        return { code: 0, stdout: '', stderr: '' };
      }, source);
      db.updateJob(job.id, { trimEndSec: 5 });
      template.canvas.fps = 24;
      template.frames = 120;
      template.shots = [{ frames: 72 }, { frames: 48 }];
      await pipeline.runAnalyzeStage(job.id, signal);
      await pipeline.runProduceStage(job.id, signal, [], () => true);
      if (returned === 116) {
        expect(db.getJob(job.id)?.errorMessage).toContain('回片过短');
        expect(existsSync(join(workDir, 'project/out/final.mp4'))).toBe(false);
        return;
      }
      expect(db.getJob(job.id)?.errorMessage).toBeNull();
      const count = (file: string) => execFileSync('ffmpeg', ['-v', 'error', '-i', join(workDir, 'project/assets', file),
        '-map', '0:v', '-f', 'framemd5', 'pipe:1'], { encoding: 'utf8' }).match(/^0,/gm)?.length;
      expect(count('source-edit.mp4')).toBe(117);
      expect(count('source-edit-mux.mp4')).toBe(120);
    },
  );

  it.each(['approval', 'target', 'clip', 'strategy', 'duration'])('does not post edits with invalid %s', async fault => {
    const { db, job, target, pipeline, workDir, signal, paid } = editFixture();
    if (fault === 'duration') db.updateJob(job.id, { trimEndSec: 16 });
    await pipeline.runAnalyzeStage(job.id, signal);
    if (fault === 'target') writeFileSync(target, 'other!');
    if (fault === 'clip') writeFileSync(join(workDir, 'inputs/ref-clip.mp4'), 'fake');
    if (fault === 'strategy') db.updateJob(job.id, { anchorStrategy: 'raw_original' });
    if (fault !== 'duration') await pipeline.runProduceStage(job.id, signal, [], fault === 'approval' ? undefined : () => true);
    expect(db.getJob(job.id)?.status).toBe('failed');
    expect(paid).toEqual([]);
  });

  it('uses the cleaned source across all dubbed cuts without quoting or generating video', async () => {
    const { db, job, workDir, pipeline, signal, paid, template } = setupSilentJob();
    Object.assign(template, { format: 'popost-video-template', shots: [{ frames: 120 }, { frames: 120 }],
      captions: { beats: [{ start: 0, end: 30 }] } });
    const recipe = createRecipeForPreset('overseas_dub');
    writeFileSync(join(workDir, 'inputs/ref.wav'), 'audio');
    db.upsertAsset({ id: 'voice', jobId: job.id, role: 'ref_audio', filename: 'ref.wav', relPath: 'inputs/ref.wav',
      mime: 'audio/wav', sizeBytes: 5 });
    db.updateJob(job.id, { recipe, voiceMode: 'clone_narration', autoRun: false });
    await pipeline.runAnalyzeStage(job.id, signal);
    const analyzed = db.getJob(job.id)!;
    expect(analyzed.errorMessage).toBeNull();
    expect(analyzed.estimate?.items.map(i => i.model)).toEqual(['tts-a']);
    const plan = analyzed.plan!;
    plan.beats = [{ index: 0, startSec: 0, endSec: 1, originalText: '茶', newText: 'Tea' }];
    db.updateJob(job.id, { plan });
    writeFileSync(join(workDir, 'inputs/ref-clip-clean.mp4'), 'clean');
    await pipeline.runProduceStage(job.id, signal);
    expect(db.getJob(job.id)?.errorMessage).toBeNull();
    const fill = JSON.parse(readFileSync(join(workDir, 'fill.json'), 'utf8'));
    expect(fill.shots).toMatchObject([{ in: 0, audio: false }, { in: 'continue', audio: false }]);
    for (const shot of fill.shots) expect(readFileSync(join(workDir, 'project', shot.footage), 'utf8')).toBe('clean');
    expect(paid).toEqual([]);
  });

  it('maps each measured cut to its own footage, confirms once and dispatches only a selected redo', async () => {
    const { db, job, workDir, pipeline, signal, paid, template } = setupSilentJob();
    Object.assign(template, {
      format: 'popost-video-template',
      shots: [
        { frames: 30, source: 'picture' },
        { frames: 60, camera: { zoom: 0.4 }, source: 'footage' },
        { frames: 150, source: 'colour', note: 'ground #ffeecc' },
      ],
    });
    await pipeline.runAnalyzeStage(job.id, signal);
    const plan = db.getJob(job.id)!.plan!;
    expect(plan.referenceShots?.map(s => [s.shot, s.fromSec, s.toSec])).toEqual([[1, 0, 1], [2, 1, 3], [3, 3, 8]]);
    expect(plan.shots.map(s => s.seconds)).toEqual([4, 4, 5]);
    expect(plan.shots[1]?.prompt).toContain('推进');
    expect(plan.shots[2]?.prompt).toContain('#ffeecc');
    expect(db.getJob(job.id)!.status).toBe('awaiting_confirm');
    expect(paid).toHaveLength(0);
    await pipeline.runProduceStage(job.id, signal);
    expect(db.getJob(job.id)!.errorMessage).toBeNull();
    expect(paid).toHaveLength(3);
    expect(new Set(paid.map(p => p.prompt)).size).toBe(3);
    const fill = JSON.parse(readFileSync(join(workDir, 'fill.json'), 'utf8'));
    expect(fill.keepCuts).toBe(true);
    expect(fill.shots.map((s: { footage: string; in: number }) => [s.footage, s.in])).toEqual([
      ['assets/host-seg-01.mp4', 0], ['assets/host-seg-02.mp4', 0], ['assets/host-seg-03.mp4', 0],
    ]);
    const retry = [plan.shots[1]!.id];
    await pipeline.runProduceStage(job.id, signal, retry);
    expect(paid).toHaveLength(4);
    expect(paid[3]?.prompt).toContain(plan.shots[1]!.prompt);
    await pipeline.runProduceStage(job.id, signal);
    expect(paid).toHaveLength(4);
    plan.shots[0]!.prompt += ' changed';
    db.updateJob(job.id, { plan });
    await pipeline.runProduceStage(job.id, signal, retry);
    expect(db.getJob(job.id)!.errorMessage).toMatch(/未选.*缓存/);
    expect(paid).toHaveLength(4);
  });

  it.skipIf(spawnSync('ffmpeg', ['-version']).status !== 0).each(['native_host', 'clone_narration'] as const)(
    'aligns delayed action only on fixed timelines, reserving the entire tail for voice reflow (%s)', async voiceMode => {
      const video = execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i',
        "color=black:s=160x284:r=24:d=4,drawbox=w=iw:h=ih:color=white:t=fill:enable='gte(t,1.5)'",
        '-c:v', 'libx264', '-f', 'matroska', 'pipe:1']);
      const { db, job, paid, workDir, pipeline, signal, template } = setupSilentJob(video);
      const clone = voiceMode === 'clone_narration';
      Object.assign(template, { format: 'popost-video-template', shots: [{ frames: 60 }, { frames: 60 }, { frames: 120 }],
        ...(clone ? { captions: { beats: [{ start: 0, end: 60 }] } } : {}) });
      await pipeline.runAnalyzeStage(job.id, signal);
      if (clone) {
        const plan = db.getJob(job.id)!.plan!;
        plan.beats = [{ index: 0, startSec: 0, endSec: 2, originalText: '茶', newText: '茶' }];
        db.updateJob(job.id, { plan, voiceMode });
        writeFileSync(join(workDir, 'inputs/ref.wav'), 'audio');
        db.upsertAsset({ id: 'voice', jobId: job.id, role: 'ref_audio', filename: 'ref.wav', relPath: 'inputs/ref.wav',
          mime: 'audio/wav', sizeBytes: 5 });
      }
      const data = Buffer.alloc(16 * 16 * 8 * 30);
      data.fill(255, 15 * 256, 60 * 256);
      data.fill(255, 105 * 256, 120 * 256);
      const ref = join(workDir, 'ref');
      mkdirSync(ref, { recursive: true });
      writeFileSync(join(ref, 'measure.json'), JSON.stringify({
        source: { fps: 30, frames: 240 },
        shots: [{ start: 0, end: 60 }, { start: 60, end: 120 }, { start: 120, end: 240 }],
        signature: { every: 1, width: 16, height: 16, count: 240, data: data.toString('base64') },
      }));
      await pipeline.runProduceStage(job.id, signal);
      expect(db.getJob(job.id)?.errorMessage).toBeNull();
      const fill = JSON.parse(readFileSync(join(workDir, 'fill.json'), 'utf8'));
      expect(fill.keepCuts).toBe(true);
      expect(fill.shots.map((s: { in: number }) => s.in)).toEqual(clone ? [0, 0, 0] : [24, 0, 0]);
      expect(paid).toHaveLength(3);
      writeFileSync(join(ref, 'measure.json'), '{"signature":{}}');
      await pipeline.runProduceStage(job.id, signal);
      expect(JSON.parse(readFileSync(join(workDir, 'fill.json'), 'utf8')).shots[0].in).toBe(0);
      expect(paid).toHaveLength(3);
    });

  it('keeps the measured single-shot staging when supplying native speech directions', async () => {
    const { db, job, workDir, paid, pipeline, signal, template } = setupSilentJob();
    Object.assign(template, { format: 'popost-video-template', captions: { beats: [{ start: 0, end: 30 }] } });
    mkdirSync(join(workDir, 'ref'), { recursive: true });
    writeFileSync(join(workDir, 'ref/measure.json'), JSON.stringify({
      source: { fps: 30 }, shots: [{ start: 0, end: 240, camera: { kind: 'static' } }],
    }));
    await pipeline.runAnalyzeStage(job.id, signal);
    const plan = db.getJob(job.id)!.plan!;
    plan.detectedLanguage = 'zh';
    plan.beats = [{ index: 0, startSec: 0, endSec: 1, originalText: '茶', newText: '茶' }];
    db.updateJob(job.id, { plan });
    await pipeline.runProduceStage(job.id, signal);
    expect(paid[0]!.prompt).toMatch(/固定机位.*在本镜有效时长内.*茶/);
    expect(paid[0]!.prompt).not.toContain('全程');
  });

  it('resumes an already paid redo after a download failure without damaging the last clip', async () => {
    let submissions = 0;
    const { db, job, workDir, pipeline, signal, template } = setupSilentJob(undefined, async (_, args) => {
      const out = args[3]!, receipt = out + '.maas-job.json';
      if (!existsSync(receipt)) {
        submissions++;
        if (submissions >= 3) {
          writeFileSync(receipt, 'pending');
          return { code: 1, stdout: '', stderr: 'download failed' };
        }
      }
      writeFileSync(out, existsSync(receipt) ? 'resumed' : 'first');
      rmSync(receipt, { force: true });
      return { code: 0, stdout: '{}', stderr: '' };
    });
    Object.assign(template, { format: 'popost-video-template', shots: [{ frames: 120 }, { frames: 120 }] });
    await pipeline.runAnalyzeStage(job.id, signal);
    await pipeline.runProduceStage(job.id, signal);
    const clip = join(workDir, 'project/assets/host-seg-01.mp4');
    const redo = ['host-seg-01'];
    await pipeline.runProduceStage(job.id, signal, redo);
    expect(db.getJob(job.id)?.errorMessage).toContain('download failed');
    expect(readFileSync(clip, 'utf8')).toBe('first');
    await pipeline.runProduceStage(job.id, signal, redo);
    expect(submissions).toBe(3);
    expect(readFileSync(clip, 'utf8')).toBe('resumed');
  });

  it('resumes the real generator receipt even from a normal retry after a selected redo', async () => {
    let posts = 0, downloads = 0;
    const fetchImpl: typeof fetch = async (url, init) => {
      if (init?.method === 'POST') return Response.json({ job_id: 'clip-' + (++posts), status: 'processing' });
      if (!String(url).endsWith('.mp4')) {
        return Response.json({ job_id: String(url).split('/').pop(), status: 'succeeded', video_url: 'https://cdn.example/clip.mp4' });
      }
      if (++downloads === 3) return new Response('download interrupted', { status: 400 });
      const mp4 = new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112, 105, 115, 111, 109, 0, 0, 2, downloads]);
      return new Response(mp4, { headers: { 'Content-Type': 'video/mp4' } });
    };
    const { db, job, workDir, pipeline, signal, template } = setupSilentJob(undefined, async (_, args, opts) => {
      const reply = await runGenerator(args.slice(1), { ...opts?.env, MAAS_RETRY_MAX_ATTEMPTS: '1' },
        { fetchImpl, sleepImpl: async () => {} });
      return { ...reply, code: reply.exitCode };
    });
    Object.assign(template, { format: 'popost-video-template', shots: [{ frames: 120 }, { frames: 120 }] });
    await pipeline.runAnalyzeStage(job.id, signal);
    await pipeline.runProduceStage(job.id, signal);
    const out = join(workDir, 'project/assets/host-seg-01.mp4');
    const before = readFileSync(out);
    await pipeline.runProduceStage(job.id, signal, ['host-seg-01']);
    expect(db.getJob(job.id)?.status).toBe('failed');
    expect(readFileSync(out)).toEqual(before);
    await pipeline.runProduceStage(job.id, signal);
    expect(db.getJob(job.id)?.errorMessage).toBeNull();
    expect(readFileSync(out).at(-1)).toBe(4);
    expect(posts).toBe(3);
  });

  it.skipIf(spawnSync('ffmpeg', ['-version']).status !== 0)(
    'keeps a brief opening line on one continuous audio bed across two four-second shots', async () => {
      const video = execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=red:s=160x284:r=30:d=4',
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=4',
        '-c:v', 'libx264', '-c:a', 'aac', '-f', 'matroska', 'pipe:1']);
      const { db, job, workDir, pipeline, signal, template } = setupSilentJob(video);
      Object.assign(template, { format: 'popost-video-template', canvas: { width: 160, height: 284, fps: 30 },
        shots: [{ frames: 120 }, { frames: 120 }], captions: { beats: [{ start: 0, end: 30 }] } });
      await pipeline.runAnalyzeStage(job.id, signal);
      const plan = db.getJob(job.id)!.plan!;
      plan.beats = [{ index: 0, startSec: 0, endSec: 1, originalText: '茶', newText: '茶' }];
      db.updateJob(job.id, { plan });
      await pipeline.runProduceStage(job.id, signal);
      expect(db.getJob(job.id)?.errorMessage).toBeNull();
      const fill = JSON.parse(readFileSync(join(workDir, 'fill.json'), 'utf8'));
      expect(fill.keepCuts).toBe(true);
      expect(fill.beds).toEqual([{ footage: 'assets/host-talk-composite.mp4', shots: [1, 2] }]);
      expect(fill.shots[1].in).toBe('continue');
    }, 20000);

  it.skipIf(spawnSync('ffmpeg', ['-version']).status !== 0)(
    'supplies the outgoing half of a dissolve without purchasing more footage or borrowing the next shot', async () => {
      const video = execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=red:s=160x284:r=30:d=4',
        '-c:v', 'libx264', '-f', 'matroska', 'pipe:1']);
      const { db, job, paid, workDir, pipeline, signal, template } = setupSilentJob(video);
      Object.assign(template, { format: 'popost-video-template', canvas: { width: 160, height: 284, fps: 30 },
        shots: [{ frames: 120 }, { frames: 120, in: { transition: 'dissolve', frames: 12 } }] });
      await pipeline.runAnalyzeStage(job.id, signal);
      writeFileSync(join(workDir, 'template/slots.json'), JSON.stringify({ shots: [{ footage: { frames: 126 } }, { footage: { frames: 120 } }] }));
      await pipeline.runProduceStage(job.id, signal);
      expect(db.getJob(job.id)?.errorMessage).toBeNull();
      const fill = JSON.parse(readFileSync(join(workDir, 'fill.json'), 'utf8'));
      const count = execFileSync('ffprobe', ['-v', 'error', '-count_frames', '-select_streams', 'v:0',
        '-show_entries', 'stream=nb_read_frames', '-of', 'csv=p=0', join(workDir, 'project', fill.shots[0].footage)]);
      expect(Number(count)).toBe(126);
      expect(fill.shots[1].in).toBe(0);
      expect(paid).toHaveLength(2);
    }, 20000);

  it('rejects cut drift even when the template still has the same number of shots', async () => {
    const { db, job, workDir, pipeline, signal, paid, template } = setupSilentJob();
    Object.assign(template, { format: 'popost-video-template', shots: [{ frames: 120 }, { frames: 120 }] });
    await pipeline.runAnalyzeStage(job.id, signal);
    template.shots = [{ frames: 90 }, { frames: 150 }];
    writeFileSync(join(workDir, 'template/template.json'), JSON.stringify(template));
    await pipeline.runProduceStage(job.id, signal);
    expect(db.getJob(job.id)?.errorMessage).toMatch(/切点/);
    expect(paid).toEqual([]);
  });

  it('pauses a no-dialogue auto-run before anchor generation and explains how to confirm', async () => {
    const { db, workDir, job, paid, pipeline, signal } = setupSilentJob();
    writeFileSync(join(workDir, 'inputs/person.png'), 'png');
    db.upsertAsset({
      id: 'person', jobId: job.id, role: 'person_image', filename: 'person.png', relPath: 'inputs/person.png',
      mime: 'image/png', sizeBytes: 3,
    });
    await pipeline.runAnalyzeStage(job.id, signal);
    const planned = db.getJob(job.id)!;
    expect(paid).toEqual([]);
    expect(planned.status).toBe('awaiting_confirm');
    expect(planned.plan?.rewriteWarning).toMatch(/无口播/);
    expect(planned.plan?.anchorPrompt).toContain(job.topic);
  });

  it('pauses a successful single-shot auto-run until the operator confirms cost', async () => {
    const { root, db, workDir, configStore, hub } = setupEnv();
    cleanups.push(() => {
      hub.close();
      db.close();
      rmSync(root, { recursive: true, force: true });
    });
    const job = db.createJob({
      id: 'job-1', title: 'spoken', workDir, topic: '红色列车', autoRun: true, refAudioText: '',
      voiceMode: 'native_host', trimStartSec: 0, trimEndSec: 8, anchorStrategy: 'faithful_bg',
      models: { llm: 'llm-a', image: 'img-a', video: 'vid-a', videoResolution: '480P', tts: 'tts-a' },
    });
    writeFileSync(join(workDir, 'inputs/ref.mp4'), 'ref');
    db.upsertAsset({
      id: 'ref', jobId: job.id, role: 'ref_video', filename: 'ref.mp4', relPath: 'inputs/ref.mp4',
      mime: 'video/mp4', sizeBytes: 3,
    });
    const paid: string[] = [];
    const runner: ChildRunner = async (cmd, args) => {
      if (cmd === 'ffmpeg' && args.includes('-ss')) writeFileSync(args.at(-1)!, 'trim');
      if (args.includes('describe')) {
        mkdirSync(join(workDir, 'ref'), { recursive: true });
        writeFileSync(join(workDir, 'ref/timeline.md'), '0 0.00-8.00 on camera "原片台词要够长"\n#01 0.00-8.00\n');
      }
      if (args[2] === 'template' && args[3] === 'save') {
        writeFileSync(join(workDir, 'template/template.json'), JSON.stringify({
          canvas: { width: 576, height: 1024, fps: 30 }, frames: 240, shots: [{ frames: 240 }],
        }));
      }
      if (args[0]?.endsWith('gen.mjs')) {
        paid.push(args[1]!);
        writeFileSync(args[3]!, 'generated');
      }
      return { code: 0, stdout: '{}', stderr: '' };
    };
    const pipeline = new ReplicationPipeline({
      db, hub, configStore, runner,
      fetchImpl: async (input) => {
        if (String(input).includes('/v1/chat/completions')) {
          return Response.json({
            choices: [{ message: { content: JSON.stringify({
              beats: [{ index: 0, newText: '红色列车出发了' }],
              anchorPrompt: '室内定妆',
              brollPrompt: '列车',
            }) } }],
          });
        }
        return Response.json({ data: {} });
      },
    });
    await pipeline.runAnalyzeStage(job.id, new AbortController().signal, 'llm-a');
    const planned = db.getJob(job.id)!;
    expect(planned.status).toBe('awaiting_confirm');
    expect(planned.plan?.rewriteWarning).toBeUndefined();
    expect(planned.plan?.shots).toHaveLength(1);
    expect(paid).toEqual([]);
  });

  it('keeps silent generation manual and changes the actual request and cache key with the topic', async () => {
    const { db, job, paid, pipeline, signal } = setupSilentJob();
    for (const topic of [job.topic, '深海潜水']) {
      db.updateJob(job.id, { topic });
      const before = paid.length;
      await pipeline.runAnalyzeStage(job.id, signal);
      expect(paid).toHaveLength(before);
      const planned = db.getJob(job.id)!;
      expect(planned.status).toBe('awaiting_confirm');
      expect(planned.plan?.shots[0]?.prompt).toContain(topic);
      await pipeline.runProduceStage(job.id, signal);
      expect(db.getJob(job.id)?.errorMessage).toBeNull();
      expect(paid).toHaveLength(before + 1);
      expect(paid.at(-1)).toMatchObject({ kind: 'video', prompt: expect.stringContaining(topic) });
      expect(paid.at(-1)?.prompt).not.toMatch(/书房|人物自然面对镜头/);
    }
  });

  it.skipIf(spawnSync('ffmpeg', ['-version']).status !== 0)(
    'uses the exact template clock and covers separately rounded continue shots without stretching audio',
    async () => {
      const video = execFileSync('ffmpeg', [
        '-v', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=160x284:r=24:d=11',
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=11',
        '-c:v', 'libx264', '-c:a', 'aac', '-f', 'matroska', 'pipe:1',
      ]);
      const { db, workDir, job, pipeline, template, signal } = setupSilentJob(video);
      db.updateJob(job.id, { trimEndSec: 20.1 });
      template.canvas = { width: 160, height: 284, fps: 30 };
      template.frames = 605;
      template.shots = [{ frames: 302 }, { frames: 303 }];
      await pipeline.runAnalyzeStage(job.id, signal);
      const plan = db.getJob(job.id)!.plan!;
      db.updateJob(job.id, { plan: { ...plan, referenceDurationSec: 20.1 } });
      await pipeline.runProduceStage(job.id, signal);
      expect(db.getJob(job.id)?.errorMessage).toBeNull();
      const out = join(workDir, 'project/assets/host-talk-composite.mp4');
      const probe = JSON.parse(execFileSync('ffprobe', [
        '-v', 'error', '-count_frames', '-show_entries', 'stream=codec_type,duration,nb_read_frames', '-of', 'json', out,
      ], { encoding: 'utf8' })) as { streams: Array<{ codec_type: string; duration: string; nb_read_frames: string }> };
      const streams = probe.streams;
      // Math.round(302 * 24 / 30) + Math.round((303 - 1) * 24 / 30) + 1 = 485.
      expect(Number(streams.find((s) => s.codec_type === 'video')?.nb_read_frames)).toBe(485);
      expect(Number(streams.find((s) => s.codec_type === 'audio')?.duration)).toBeCloseTo(605 / 30, 2);
    },
    30_000,
  );

  it.each(['edited shots', 'extra captions', 'reconciled shots'])('blocks %s before paid dispatch', async (change) => {
    const { db, workDir, job, paid, pipeline, template, signal } = setupSilentJob();
    db.updateJob(job.id, { autoRun: false });
    await pipeline.runAnalyzeStage(job.id, signal);
    const plan = db.getJob(job.id)!.plan!;
    if (change === 'edited shots') plan.shotCount++;
    if (change === 'extra captions') {
      plan.beats.push({ index: 0, startSec: 0, endSec: 3, originalText: '', newText: '新增台词' });
    }
    const marker = join(workDir, 'template/.speech-kind');
    if (change === 'reconciled shots') {
      writeFileSync(marker, 'old:narration');
      template.shots = [{ frames: 120 }, { frames: 120 }];
    }
    db.updateJob(job.id, { plan });
    await pipeline.runProduceStage(job.id, signal);
    expect(paid).toEqual([]);
    expect(db.getJob(job.id)?.errorMessage).toMatch(change === 'extra captions' ? /模板节拍上限/ : /分镜数量/);
    if (change === 'reconciled shots') expect(readFileSync(marker, 'utf8')).toBe('old:narration');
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
