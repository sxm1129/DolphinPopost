import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createRecipeForPreset } from '../../shared/recipe.ts';
import type { BudgetSummary, JobRecord, JobResult } from '../../shared/types.ts';
import { refreshCaptionInput } from '../caption-update.ts';
import { ConfigStore } from '../config.ts';
import { WorkbenchDb } from '../db.ts';
import { JobEventHub } from '../event-hub.ts';
import { appendEndCardCtaTail } from '../hard-caption-erase.ts';
import { ORPHAN_TEMP_RE, sweepOrphanTempFiles } from '../index.ts';
import { ReplicationPipeline, type ChildRunner } from '../pipeline.ts';
import { detectPopostLinkAuth, extractAndValidateSocialUrl, safeOrigin } from '../popost-link.ts';
import { JobQueue } from '../queue.ts';
import { createRequestHandler } from '../router.ts';
import { clearFinalDeliverables } from '../router-studio-state.ts';
import { sourceEditPlan } from '../source-edit.ts';
import { StudioProcessPool } from '../studio-pool.ts';
import { appendWave2CtaPostQc } from '../wave2-stage-hooks.ts';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const defaultModels = {
  llm: 'm-llm',
  image: 'm-img',
  video: 'm-vid',
  videoResolution: '480P' as const,
  tts: 'm-tts',
};

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c63f8cfc0f01f00050001ff89993d1d0000000049454e44ae426082',
  'hex',
);

async function startTestServer(opts?: { fetchImpl?: typeof fetch }) {
  const root = mkdtempSync(join(tmpdir(), 'wb-r1-srv-'));
  dirs.push(root);
  const configStore = new ConfigStore({
    workbenchHome: root,
    env: {
      HOME: root,
      POPOST_FFMPEG: 'ffmpeg',
      MAAS_BASE_URL: 'https://maas.example.test',
      MAAS_API_KEY: 'sk-test-r1-key',
    },
  });
  const db = new WorkbenchDb(configStore.dbPath);
  const hub = new JobEventHub();
  const queue = new JobQueue(2);
  const studioPool = new StudioProcessPool(60_000, 5000);
  const pipeline = new ReplicationPipeline({ db, configStore, hub });
  const server = createServer(createRequestHandler({
    db,
    configStore,
    hub,
    pipeline,
    queue,
    studioPool,
    ...(opts?.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
  }));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    root,
    base,
    configStore,
    db,
    hub,
    close: async () => {
      hub.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await studioPool.closeAllAndWait(2000);
      db.close();
    },
  };
}

function makeJobRecord(db: WorkbenchDb, root: string, id: string, overrides: Partial<Parameters<WorkbenchDb['createJob']>[0]> = {}) {
  const workDir = join(root, 'jobs', id);
  mkdirSync(workDir, { recursive: true });
  return db.createJob({
    id,
    title: id,
    topic: 'topic',
    voiceMode: 'native_host',
    autoRun: false,
    trimStartSec: 0,
    trimEndSec: 5,
    anchorStrategy: 'faithful_bg',
    refAudioText: '',
    models: defaultModels,
    workDir,
    ...overrides,
  });
}

describe('r1-srv Round 1 fixes', () => {
  it('[SRV-P1-01] requires reservationId, jobId, or explicit scope: "all" on POST /api/budget/resolve', async () => {
    const ctx = await startTestServer();
    try {
      const jobA = makeJobRecord(ctx.db, ctx.root, 'job-p1-a');
      const jobB = makeJobRecord(ctx.db, ctx.root, 'job-p1-b');
      ctx.db.updateJob(jobA.id, { status: 'generating', stage: 'video_gen' });
      ctx.db.updateJob(jobB.id, { status: 'generating', stage: 'video_gen' });
      const resA = ctx.db.reserveBudgetBatch(
        [{ jobId: jobA.id, unitId: 'video:a', quoteId: 'qa', amount: 1, currency: 'USD', billableUnits: 1 }],
        ctx.configStore.getResolved().budget,
      )[0]!;
      ctx.db.reserveBudgetBatch(
        [{ jobId: jobB.id, unitId: 'video:b', quoteId: 'qb', amount: 1, currency: 'USD', billableUnits: 1 }],
        ctx.configStore.getResolved().budget,
      );
      ctx.db.recoverInterruptedJobs();

      // Missing reservationId, jobId, and scope: 'all' MUST be rejected with 400
      const missingScopeRes = await fetch(`${ctx.base}/api/budget/resolve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ resolution: 'released' }),
      });
      expect(missingScopeRes.status).toBe(400);
      const missingScopeBody = (await missingScopeRes.json()) as { error?: string };
      expect(missingScopeBody.error).toBe('请指定 reservationId、jobId 或显式传入 scope: "all"。');

      // Explicit non-'all' scope (including null) MUST be rejected with 400
      for (const badScope of [null, 'single', 'job', '']) {
        const res = await fetch(`${ctx.base}/api/budget/resolve`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ resolution: 'released', scope: badScope, reservationId: resA.id }),
        });
        expect(res.status, `scope=${JSON.stringify(badScope)}`).toBe(400);
      }

      // Orphans remain untouched after rejected requests
      expect(ctx.db.countOrphanedBudgetReservations()).toBe(2);

      // reservationId-scoped call works
      const singleRes = await fetch(`${ctx.base}/api/budget/resolve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ resolution: 'released', reservationId: resA.id }),
      });
      expect(singleRes.status).toBe(200);
      expect(((await singleRes.json()) as { resolvedCount: number }).resolvedCount).toBe(1);
      expect(ctx.db.countOrphanedBudgetReservations()).toBe(1);

      // jobId-scoped call works
      const jobRes = await fetch(`${ctx.base}/api/budget/resolve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ resolution: 'released', jobId: jobB.id }),
      });
      expect(jobRes.status).toBe(200);
      expect(((await jobRes.json()) as { resolvedCount: number }).resolvedCount).toBe(1);
      expect(ctx.db.countOrphanedBudgetReservations()).toBe(0);

      // Explicit scope: 'all' works
      ctx.db.updateJob(jobA.id, { status: 'generating', stage: 'video_gen' });
      ctx.db.reserveBudgetBatch(
        [{ jobId: jobA.id, unitId: 'video:a2', quoteId: 'qa2', amount: 1, currency: 'USD', billableUnits: 1 }],
        ctx.configStore.getResolved().budget,
      );
      ctx.db.recoverInterruptedJobs();
      const allRes = await fetch(`${ctx.base}/api/budget/resolve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ resolution: 'released', scope: 'all' }),
      });
      expect(allRes.status).toBe(200);
      const allBody = (await allRes.json()) as { resolvedCount: number; budgetSummary: BudgetSummary };
      expect(allBody.resolvedCount).toBe(1);
      expect(allBody.budgetSummary.orphanedCount).toBe(0);
    } finally {
      await ctx.close();
    }
  });

  it('[SRV-P2-01] rejects 0-byte generated anchor BEFORE committing budget reservation', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wb-r1-anchor-'));
    dirs.push(root);
    const configStore = new ConfigStore({
      workbenchHome: root,
      env: {
        HOME: root,
        POPOST_FFMPEG: 'ffmpeg',
        MAAS_BASE_URL: 'https://maas.example.test',
        MAAS_API_KEY: 'sk-test-anchor-key',
      },
    });
    const db = new WorkbenchDb(configStore.dbPath);
    const hub = new JobEventHub();
    try {
      const job = makeJobRecord(db, root, 'job-empty-anchor');
      mkdirSync(join(job.workDir, 'inputs'), { recursive: true });
      writeFileSync(join(job.workDir, 'inputs/person.png'), TINY_PNG);
      db.upsertAsset({
        id: 'person-1',
        jobId: job.id,
        role: 'person_image',
        filename: 'person.png',
        relPath: 'inputs/person.png',
        mime: 'image/png',
        sizeBytes: TINY_PNG.length,
      });

      let capturedTmpAnchor = '';
      const emptyRunner: ChildRunner = async (_cmd, args) => {
        if (args.some((a) => a.endsWith('gen.mjs')) && args[1] === 'image') {
          capturedTmpAnchor = args[3]!;
          writeFileSync(capturedTmpAnchor, Buffer.alloc(0));
          return { code: 0, stdout: '{}', stderr: '' };
        }
        return { code: 0, stdout: '', stderr: '' };
      };
      const pipe = new ReplicationPipeline({ db, configStore, hub, runner: emptyRunner });
      await expect(pipe.generateAnchorImage(job.id, { strategy: 'faithful_bg', prompt: 'studio portrait' }))
        .rejects.toThrow('定妆照输出文件为空');

      expect(capturedTmpAnchor).toBeTruthy();
      expect(existsSync(capturedTmpAnchor)).toBe(false);
      const reservations = db.listBudgetReservations({ jobId: job.id });
      expect(reservations).toHaveLength(1);
      expect(reservations[0]?.status).toBe('orphaned_unknown');

      // Non-empty PNG still settles as committed
      const okRunner: ChildRunner = async (_cmd, args) => {
        if (args.some((a) => a.endsWith('gen.mjs')) && args[1] === 'image') {
          writeFileSync(args[3]!, TINY_PNG);
          return { code: 0, stdout: '{}', stderr: '' };
        }
        return { code: 0, stdout: '', stderr: '' };
      };
      const okPipe = new ReplicationPipeline({ db, configStore, hub, runner: okRunner });
      await okPipe.generateAnchorImage(job.id, { strategy: 'faithful_bg', prompt: 'studio portrait ok' });
      const latestReservations = db.listBudgetReservations({ jobId: job.id });
      expect(latestReservations.some((r) => r.unitId === 'anchor:image' && r.status === 'committed')).toBe(true);
    } finally {
      db.close();
    }
  });

  it('[SRV-P2-02] clears stale audioMixReport, aigcBadgeApplied, renderedLayout, and layerArtifacts in both invalidation paths', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wb-r1-clear-'));
    dirs.push(root);
    const db = new WorkbenchDb(':memory:');
    try {
      const job = makeJobRecord(db, root, 'job-clear-1');
      mkdirSync(join(job.workDir, 'project/out'), { recursive: true });
      writeFileSync(join(job.workDir, 'project/out/final.mp4'), 'mp4');
      db.updateJob(job.id, { status: 'completed', stage: 'done' });
      db.upsertAsset({
        id: 'final-1',
        jobId: job.id,
        role: 'final_mp4',
        filename: 'final.mp4',
        relPath: 'project/out/final.mp4',
        mime: 'video/mp4',
        sizeBytes: 3,
      });

      const nextResult: JobResult = {
        outputMp4Url: '/final.mp4',
        reviewSheetUrl: '/sheet.png',
        audioMixReport: { engine: 'local_demucs', bgmGainDb: -12, duckApplied: true },
        aigcBadgeApplied: { enabled: true, label: 'AI 生成', position: 'top_right', method: 'pillow_overlay' },
        renderedLayout: 'layout-v1',
        layerArtifacts: { l1: { label: 'L1', status: 'done' } },
        ctaTailSec: 2,
        previewWavUrl: '/keep-preview.wav',
      };
      const cleared = clearFinalDeliverables(db.getJob(job.id)!, db, nextResult);
      expect(cleared.hadFinalArtifacts).toBe(true);
      expect(nextResult.outputMp4Url).toBeUndefined();
      expect(nextResult.audioMixReport).toBeUndefined();
      expect(nextResult.aigcBadgeApplied).toBeUndefined();
      expect(nextResult.renderedLayout).toBeUndefined();
      expect(nextResult.layerArtifacts).toBeUndefined();
      expect(nextResult.ctaTailSec).toBeUndefined();
      expect(nextResult.previewWavUrl).toBe('/keep-preview.wav');

      // caption-update.ts also deletes aigcBadgeApplied when invalidated
      const capDir = join(root, 'caption-job');
      mkdirSync(join(capDir, 'inputs'), { recursive: true });
      writeFileSync(join(capDir, 'inputs/ref-clip.mp4'), 'orig-bytes');
      writeFileSync(join(capDir, 'inputs/a.png'), 'face-bytes');
      const recipe = createRecipeForPreset('portrait_swap');
      const capJob: JobRecord = {
        ...job,
        workDir: capDir,
        anchorStrategy: 'source_edit',
        recipe,
        assets: [
          { id: 'c1', jobId: job.id, role: 'ref_clip', filename: 'ref-clip.mp4', relPath: 'inputs/ref-clip.mp4', mime: 'video/mp4', sizeBytes: 10, url: `/api/jobs/${job.id}/files/inputs/ref-clip.mp4`, createdAt: '' },
          { id: 'p1', jobId: job.id, role: 'person_image', filename: 'a.png', relPath: 'inputs/a.png', mime: 'image/png', sizeBytes: 10, url: `/api/jobs/${job.id}/files/inputs/a.png`, createdAt: '' },
        ],
      };
      capJob.plan = {
        ...sourceEditPlan(capJob, 5, 1, 1920, 1080, '16:9', undefined, { width: 1280, height: 720, sha256: 'old' }),
        editReference: { width: 1280, height: 720, sha256: 'old' },
      };
      capJob.result = {
        outputMp4Url: '/old.mp4',
        audioMixReport: { engine: 'off', bgmGainDb: -12, duckApplied: false },
        aigcBadgeApplied: { enabled: true, label: 'AI 生成', position: 'top_right', method: 'pillow_overlay' },
        renderedLayout: 'layout-old',
        layerArtifacts: { l1: { label: 'L1', status: 'done' } },
      };
      const configStore = new ConfigStore({ workbenchHome: root, env: { HOME: root, POPOST_FFMPEG: 'ffmpeg' } });
      const capOut = await refreshCaptionInput(
        capJob,
        recipe,
        configStore.getResolved().tools,
        async (_cmd, args) => {
          writeFileSync(args[args.length - 1]!, 'new-model-bytes');
          return { code: 0, stdout: '', stderr: '' };
        },
        { cwd: capDir },
        () => {},
      );
      expect(capOut.invalidated).toBe(true);
      expect(capOut.result.aigcBadgeApplied).toBeUndefined();
      expect(capOut.result.outputMp4Url).toBeUndefined();
      expect(capOut.result.audioMixReport).toBeUndefined();
      expect(capOut.result.renderedLayout).toBeUndefined();
      expect(capOut.result.layerArtifacts).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it('[SRV-P2-03] rejects reserved/multicast/transition IPv4 and IPv6 ranges in popost-link', () => {
    for (const blocked of [
      'http://[2002:7f00:0001::]/',
      'http://[ff00::1]/',
      'http://[64:ff9b:1::1]/',
      'http://[64:ff9b::127.0.0.1]/',
      'http://[2001:0000::1]/',
      'http://[100::1]/',
      'http://[::ffff:0:127.0.0.1]/',
      'http://224.0.0.1/',
      'http://239.255.255.250/',
      'http://240.0.0.1/',
      'http://255.255.255.255/',
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://metadata.goog/',
      'http://[fe80::1]/',
    ]) {
      expect(extractAndValidateSocialUrl(blocked).ok, `expected blocked: ${blocked}`).toBe(false);
    }

    for (const allowed of [
      'https://www.xiaohongshu.com/explore/abc123',
      'https://[2606:2800:220:1:248:1893:25c8:1946]/post/1',
    ]) {
      expect(extractAndValidateSocialUrl(allowed).ok, `expected allowed: ${allowed}`).toBe(true);
    }
  });

  it('[SRV-P2-04] sweeps .bak-<uuid>, .<8hex>.bak, and non-symlink .caption-* dirs without following symlinks', () => {
    const uuidBak = 'host.mp4.bak-550e8400-e29b-41d4-a716-446655440000';
    const shortBak = 'clip.mp4.deadbeef.bak';
    expect(ORPHAN_TEMP_RE.test(uuidBak)).toBe(true);
    expect(ORPHAN_TEMP_RE.test(shortBak)).toBe(true);
    expect(ORPHAN_TEMP_RE.test('clip.mp4.bak')).toBe(false);
    expect(ORPHAN_TEMP_RE.test('clip.bak-not-a-uuid')).toBe(false);

    const root = mkdtempSync(join(tmpdir(), 'wb-r1-sweep-'));
    dirs.push(root);
    const jobsDir = join(root, 'jobs');
    const jobDir = join(jobsDir, 'job-1');
    const realCaption = join(jobDir, '.caption-abc123');
    const externalTarget = join(root, 'external-keep');
    mkdirSync(realCaption, { recursive: true });
    mkdirSync(externalTarget, { recursive: true });
    writeFileSync(join(realCaption, 'stage.mp4'), 'tmp-stage');
    writeFileSync(join(externalTarget, 'keep.txt'), 'keep');
    writeFileSync(join(jobDir, uuidBak), 'bak-uuid');
    writeFileSync(join(jobDir, shortBak), 'bak-short');
    writeFileSync(join(jobDir, 'user.mp4'), 'keep-user');
    symlinkSync(externalTarget, join(jobDir, '.caption-symlink'));

    const removed = sweepOrphanTempFiles(jobsDir);
    expect(removed).toBe(3);
    expect(existsSync(join(jobDir, uuidBak))).toBe(false);
    expect(existsSync(join(jobDir, shortBak))).toBe(false);
    expect(existsSync(realCaption)).toBe(false);
    expect(existsSync(join(jobDir, 'user.mp4'))).toBe(true);
    expect(existsSync(join(jobDir, '.caption-symlink'))).toBe(true);
    expect(readFileSync(join(externalTarget, 'keep.txt'), 'utf8')).toBe('keep');
  });

  it('[SRV-OPT-01] preserves previewWavUrl during source_edit re-analysis', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wb-r1-opt1-'));
    dirs.push(root);
    const configStore = new ConfigStore({
      workbenchHome: root,
      env: {
        HOME: root,
        POPOST_FFMPEG: 'ffmpeg',
        MAAS_BASE_URL: 'https://maas.example.test',
        MAAS_API_KEY: 'sk-test-opt1',
      },
    });
    const db = new WorkbenchDb(configStore.dbPath);
    const hub = new JobEventHub();
    try {
      const job = makeJobRecord(db, root, 'job-opt1', { anchorStrategy: 'source_edit', editTarget: 'person' });
      mkdirSync(join(job.workDir, 'inputs'), { recursive: true });
      mkdirSync(join(job.workDir, 'ref'), { recursive: true });
      mkdirSync(join(job.workDir, 'template'), { recursive: true });
      writeFileSync(join(job.workDir, 'inputs/ref.mp4'), 'REF');
      writeFileSync(join(job.workDir, 'inputs/person.png'), TINY_PNG);
      db.upsertAsset({
        id: 'ref-1',
        jobId: job.id,
        role: 'ref_video',
        filename: 'ref.mp4',
        relPath: 'inputs/ref.mp4',
        mime: 'video/mp4',
        sizeBytes: 3,
      });
      db.upsertAsset({
        id: 'person-1',
        jobId: job.id,
        role: 'person_image',
        filename: 'person.png',
        relPath: 'inputs/person.png',
        mime: 'image/png',
        sizeBytes: TINY_PNG.length,
      });
      db.updateJob(job.id, {
        result: {
          previewWavUrl: '/keep-source-edit-preview.wav',
          outputMp4Url: '/stale-output.mp4',
        },
      });
      writeFileSync(
        join(job.workDir, 'template/template.json'),
        JSON.stringify({
          canvas: { width: 1080, height: 1920, fps: 30 },
          shots: [{ frames: 150 }],
          captions: { script: 'han', beats: [{ start: 0, end: 150, text: '测试台词' }] },
        }),
      );
      const runner: ChildRunner = async (cmd, args) => {
        const joined = args.join(' ');
        if (cmd === 'ffmpeg' && joined.includes('ref-clip.mp4.tmp')) {
          writeFileSync(args[args.length - 1]!, 'TRIMMED');
          return { code: 0, stdout: '', stderr: '' };
        }
        if (cmd === 'ffmpeg' && args[0] === '-nostdin' && args[args.length - 1]!.endsWith('.mp4')) {
          writeFileSync(args[args.length - 1]!, 'MODEL_MP4');
          return { code: 0, stdout: '', stderr: '' };
        }
        if (cmd === 'ffmpeg' && args[0] === '-i') {
          return { code: 1, stdout: '', stderr: 'Duration: 00:00:05.00, Video: h264, 1080x1920, 30 fps' };
        }
        if (joined.includes('video describe')) {
          writeFileSync(
            join(job.workDir, 'ref/measure.json'),
            JSON.stringify({ source: { width: 1080, height: 1920, fps: 30, duration: 5 } }),
          );
          writeFileSync(join(job.workDir, 'ref/timeline.md'), '#01 0.00-5.00\n');
          return { code: 0, stdout: '{}', stderr: '' };
        }
        return { code: 0, stdout: '{}', stderr: '' };
      };
      const pipe = new ReplicationPipeline({
        db,
        configStore,
        hub,
        runner,
        fetchImpl: async () => new Response(JSON.stringify({ data: [] }), { status: 200 }),
      });
      await pipe.runAnalyzeStage(job.id, new AbortController().signal);
      const after = db.getJob(job.id);
      expect(after?.status, after?.errorMessage ?? '').toBe('awaiting_confirm');
      expect(after?.result?.previewWavUrl).toBe('/keep-source-edit-preview.wav');
      expect(after?.result?.outputMp4Url).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it('[SRV-OPT-02] does not mask the original SQLite error if ROLLBACK fails in resolveOrphanedBudgetReservationsGlobal', () => {
    const db = new WorkbenchDb(':memory:');
    try {
      const internal = (db as unknown as {
        db: {
          exec: (sql: string) => void;
          prepare: (sql: string) => unknown;
        };
      }).db;
      const origExec = internal.exec.bind(internal);
      const origPrepare = internal.prepare.bind(internal);
      internal.exec = (sql: string) => {
        if (sql.includes('ROLLBACK')) throw new Error('rollback failed secondary error');
        return origExec(sql);
      };
      internal.prepare = (sql: string) => {
        if (sql.includes('UPDATE budget_reservations')) {
          throw new Error('primary sqlite update failure');
        }
        return origPrepare(sql);
      };
      expect(() => db.resolveOrphanedBudgetReservationsGlobal('released', { reservationId: 'r1' }))
        .toThrow('primary sqlite update failure');
    } finally {
      db.close();
    }
  });

  it('[SRV-OPT-03] refuses to fabricate a 1s silent track when video-only main duration probe fails', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wb-r1-opt3-'));
    dirs.push(root);
    const configStore = new ConfigStore({ workbenchHome: root, env: { HOME: root, POPOST_FFMPEG: 'ffmpeg' } });
    const finalAbs = join(root, 'project/out/final.mp4');
    mkdirSync(join(root, 'project/out'), { recursive: true });
    writeFileSync(finalAbs, 'original-main-bytes');
    const seenConcat: string[] = [];
    const tools = { ...configStore.getResolved().tools, vision: { python: process.execPath, model: 'test' } };
    const runner: ChildRunner = async (_cmd, args) => {
      if (args.includes('-loop')) {
        writeFileSync(args[args.length - 1]!, 'tail');
        return { code: 0, stdout: '', stderr: '' };
      }
      if (args.includes('-i') && !args.includes('-filter_complex')) {
        // Video-only stream with unparseable/missing duration -> probe.ok=true, hasAudio=false, durationSec=null
        return {
          code: 1,
          stdout: '',
          stderr: [
            "Input #0, mov,mp4, from 'final.mp4':",
            '  Duration: N/A, bitrate: 1000 kb/s',
            '  Stream #0:0(und): Video: h264, yuv420p, 1080x1920, 30 fps',
          ].join('\n'),
        };
      }
      if (args.some((a) => a.includes('render_cta_card.py'))) {
        const payload = JSON.parse(args[2] ?? '{}') as { output?: string };
        if (payload.output) writeFileSync(payload.output, 'png');
        return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
      }
      if (args.includes('-filter_complex')) seenConcat.push(args.join(' '));
      return { code: 0, stdout: '', stderr: '' };
    };

    const ctaRes = await appendEndCardCtaTail({
      mainMp4Abs: finalAbs,
      finalMp4Abs: finalAbs,
      workDir: root,
      width: 1080,
      height: 1920,
      fps: 30,
      cta: { enabled: true, title: 'CTA', subtitle: '', durationSec: 2 },
      tools,
      runner,
      options: { cwd: root },
    });
    expect(ctaRes).toEqual({ ok: false, ctaTailSec: 0 });
    expect(seenConcat).toHaveLength(0);

    const recipe = createRecipeForPreset('overseas_dub');
    recipe.captionErase.endCardCta = { enabled: true, title: 'CTA', subtitle: '', durationSec: 2 };
    const hookRes = await appendWave2CtaPostQc({
      preserveMain: true,
      job: {
        id: 'j-opt3',
        title: 't',
        topic: '',
        voiceMode: 'native_host',
        autoRun: false,
        status: 'completed',
        stage: 'done',
        trimStartSec: 0,
        trimEndSec: 5,
        refVideoDurationSec: 5,
        anchorStrategy: 'source_edit',
        editTarget: 'person',
        recipe,
        refAudioText: '',
        models: defaultModels,
        workDir: root,
        plan: null,
        estimate: null,
        result: null,
        errorMessage: null,
        createdAt: '',
        updatedAt: '',
      },
      plan: {
        referenceDurationSec: 5,
        shotCount: 1,
        hasSplitScreen: false,
        beats: [],
        anchorPrompt: '',
        shots: [{ id: 's1', kind: 'host_talk', seconds: 5, aspect: '9:16', prompt: '' }],
        canvasWidth: 1080,
        canvasHeight: 1920,
      },
      recipe,
      finalAbs,
      tools,
      runner,
      options: { cwd: root },
    });
    expect(hookRes).toEqual({ ctaTailSec: 0 });
    expect(readFileSync(finalAbs, 'utf8')).toBe('original-main-bytes');
  });

  it('[R5-P1-2] safeOrigin rejects spoofed loopback hosts and allows strict loopback origins only', () => {
    for (const bad of [
      'http://127.evil.com',
      'http://127.0.0.1.evil.com',
      'http://127.0.0.256:4320',
      'http://localhost.evil.com',
      'http://.localhost:4320',
      'http://a..localhost:4320',
      'http://[::127.0.0.1]:4320',
      'http://[64:ff9b::127.0.0.1]:4320',
      'http://[::ffff:128.0.0.1]:4320',
      'http://[::ffff:169.254.169.254]:4320',
    ]) {
      expect(safeOrigin(bad), bad).toBe('https://popost.ai');
    }

    expect(safeOrigin('http://127.0.0.1:4320/api/open/v1')).toBe('http://127.0.0.1:4320');
    expect(safeOrigin('http://127.255.255.254:3000')).toBe('http://127.255.255.254:3000');
    expect(safeOrigin('http://localhost:4320/api')).toBe('http://localhost:4320');
    expect(safeOrigin('http://sub.localhost:4320')).toBe('http://sub.localhost:4320');
    expect(safeOrigin('http://[::1]:4320')).toBe('http://[::1]:4320');
    expect(safeOrigin('http://[::ffff:127.0.0.1]:4320')).toBe('http://[::ffff:7f00:1]:4320');
    expect(safeOrigin('https://custom.popost.example/api/open/v1')).toBe('https://custom.popost.example');

    const root = mkdtempSync(join(tmpdir(), 'wb-r5-link-'));
    dirs.push(root);
    const cliPath = join(root, 'cli.js');
    writeFileSync(cliPath, '');
    const auth = detectPopostLinkAuth(
      { POPOST_API_KEY: 'pp_test_key', POPOST_BASE_URL: 'http://127.evil.com' },
      cliPath,
      root,
    );
    expect(auth.baseOrigin).toBe('https://popost.ai');
  });

  it('[R5-P2-6] PATCH /api/jobs/:id/plan rejects stale planVersion with 409 for both remake and source_edit jobs', async () => {
    const ctx = await startTestServer({
      fetchImpl: async () => Response.json({ data: [] }),
    });
    try {
      const remakePlan = {
        planVersion: 'v2',
        referenceDurationSec: 5,
        shotCount: 1,
        hasSplitScreen: false,
        anchorPrompt: 'hero',
        beats: [{ index: 0, startSec: 0, endSec: 5, originalText: 'a', newText: 'b' }],
        shots: [{ id: 's1', kind: 'host_talk' as const, seconds: 5, aspect: '9:16', prompt: 'p-v2' }],
      };
      const remakeJob = makeJobRecord(ctx.db, ctx.root, 'job-r5-remake');
      ctx.db.updateJob(remakeJob.id, { plan: remakePlan });

      const staleRemakeRes = await fetch(`${ctx.base}/api/jobs/${remakeJob.id}/plan`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          plan: { ...remakePlan, planVersion: 'v1', shots: [{ ...remakePlan.shots[0]!, prompt: 'stale' }] },
        }),
      });
      expect(staleRemakeRes.status).toBe(409);
      expect(((await staleRemakeRes.json()) as { error?: string }).error).toBe(
        '方案已被其他窗口更新，请先加载最新方案后再保存。',
      );
      expect(ctx.db.getJob(remakeJob.id)?.plan?.shots[0]?.prompt).toBe('p-v2');

      const validRemakeRes = await fetch(`${ctx.base}/api/jobs/${remakeJob.id}/plan`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          plan: { ...remakePlan, shots: [{ ...remakePlan.shots[0]!, prompt: 'p-updated' }] },
        }),
      });
      expect(validRemakeRes.status).toBe(200);
      expect(ctx.db.getJob(remakeJob.id)?.plan?.shots[0]?.prompt).toBe('p-updated');

      const editJob = makeJobRecord(ctx.db, ctx.root, 'job-r5-edit', { anchorStrategy: 'source_edit' });
      mkdirSync(join(editJob.workDir, 'inputs'), { recursive: true });
      writeFileSync(join(editJob.workDir, 'inputs/ref-clip.mp4'), 'orig-bytes');
      writeFileSync(join(editJob.workDir, 'inputs/face.png'), TINY_PNG);
      ctx.db.upsertAsset({
        id: 'r5-edit-clip',
        jobId: editJob.id,
        role: 'ref_clip',
        filename: 'ref-clip.mp4',
        relPath: 'inputs/ref-clip.mp4',
        mime: 'video/mp4',
        sizeBytes: 10,
      });
      ctx.db.upsertAsset({
        id: 'r5-edit-face',
        jobId: editJob.id,
        role: 'person_image',
        filename: 'face.png',
        relPath: 'inputs/face.png',
        mime: 'image/png',
        sizeBytes: TINY_PNG.length,
      });
      const editPlan = sourceEditPlan(ctx.db.getJob(editJob.id)!, 5, 1, 1080, 1920, '9:16');
      ctx.db.updateJob(editJob.id, { plan: editPlan });

      const staleEditRes = await fetch(`${ctx.base}/api/jobs/${editJob.id}/plan`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          plan: { ...editPlan, planVersion: 'edit-v1-stale', shots: [{ ...editPlan.shots[0]!, prompt: 'stale edit' }] },
        }),
      });
      expect(staleEditRes.status).toBe(409);
      expect(((await staleEditRes.json()) as { error?: string }).error).toBe(
        '方案已被其他窗口更新，请先加载最新方案后再保存。',
      );
      expect(ctx.db.getJob(editJob.id)?.plan?.planVersion).toBe(editPlan.planVersion);

      const validEditRes = await fetch(`${ctx.base}/api/jobs/${editJob.id}/plan`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          plan: { ...editPlan, shots: [{ ...editPlan.shots[0]!, prompt: 'valid edit' }] },
        }),
      });
      expect(validEditRes.status).toBe(200);
      expect(ctx.db.getJob(editJob.id)?.plan?.shots[0]?.prompt).toBe('valid edit');
    } finally {
      await ctx.close();
    }
  });
});
