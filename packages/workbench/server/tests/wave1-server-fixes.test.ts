import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, existsSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRecipeForPreset } from '../../shared/recipe.ts';
import type { BudgetSummary, JobRecord, ScriptBeat } from '../../shared/types.ts';
import { resolveEffectiveAudioMix } from '../audio-separation.ts';
import { ConfigStore } from '../config.ts';
import { WorkbenchDb } from '../db.ts';
import { EditTickets } from '../edit-contract.ts';
import { JobEventHub } from '../event-hub.ts';
import { appendEndCardCtaTail } from '../hard-caption-erase.ts';
import { rewriteScriptWithLlm } from '../maas-rewrite.ts';
import { ReplicationPipeline } from '../pipeline.ts';
import { defaultChildRunner } from '../pipeline-proc.ts';
import { scrubLinkSecrets } from '../popost-link.ts';
import { JobQueue } from '../queue.ts';
import { createRequestHandler } from '../router.ts';
import { sourceEditPlan } from '../source-edit.ts';
import { StudioProcessPool } from '../studio-pool.ts';
import { appendWave2CtaPostQc } from '../wave2-stage-hooks.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function startServer(opts: {
  env?: Record<string, string>;
  fetchImpl?: typeof fetch;
  cliPath?: string;
} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'wb-wave1-'));
  dirs.push(root);
  const repoRoot = join(root, 'repo');
  mkdirSync(join(repoRoot, 'skills/popost/dist'), { recursive: true });
  mkdirSync(join(repoRoot, 'packages/workbench/tools'), { recursive: true });
  writeFileSync(join(repoRoot, 'skills/popost/dist/cli.js'), opts.cliPath ? '' : 'console.log(JSON.stringify({ ok: true, browser: true, ffmpeg: "ffmpeg" }));\n');
  writeFileSync(join(repoRoot, 'packages/workbench/tools/render_cta_card.py'), '');

  const configStore = new ConfigStore({
    workbenchHome: join(root, 'wb'),
    repoRoot,
    env: {
      HOME: join(root, 'home'),
      MAAS_BASE_URL: 'https://maas.example/v1',
      MAAS_API_KEY: 'sk-wave1-test',
      POPOST_FFMPEG: 'ffmpeg',
      ...(opts.env ?? {}),
    },
  });
  const db = new WorkbenchDb(':memory:');
  const hub = new JobEventHub();
  const queue = new JobQueue(1);
  const studioPool = new StudioProcessPool(60_000, 5000);
  const pipeline = new ReplicationPipeline({ db, configStore, hub });
  const server = createServer(createRequestHandler({
    db,
    configStore,
    hub,
    pipeline,
    queue,
    studioPool,
    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
  }));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const close = async () => {
    hub.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await studioPool.closeAllAndWait(2000);
    db.close();
  };
  return { root, repoRoot, base, db, configStore, hub, queue, studioPool, pipeline, close };
}

describe('Wave 1 server P1 & P2 fixes', () => {
  it('[P1-1] lists and resolves orphaned budget reservations globally even after job deletion', async () => {
    const ctx = await startServer();
    try {
      ctx.configStore.update({
        budget: {
          maxDailyAmountByCurrency: { USD: 20 },
          maxDailyBillableUnits: 10,
          maxBillableUnitsPerJob: 5,
        },
      });
      const jobA = ((await (await fetch(`${ctx.base}/api/jobs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json()) as { job: JobRecord }).job;
      const jobB = ((await (await fetch(`${ctx.base}/api/jobs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json()) as { job: JobRecord }).job;

      ctx.db.updateJob(jobA.id, { status: 'generating', stage: 'video_gen' });
      ctx.db.updateJob(jobB.id, { status: 'generating', stage: 'video_gen' });
      const resA = ctx.db.reserveBudgetBatch(
        [{ jobId: jobA.id, unitId: 'video:host', quoteId: 'qa', amount: 3.5, currency: 'USD', billableUnits: 1 }],
        ctx.configStore.getResolved().budget,
      )[0]!;
      ctx.db.reserveBudgetBatch(
        [{ jobId: jobB.id, unitId: 'video:host', quoteId: 'qb', amount: 4.5, currency: 'USD', billableUnits: 1 }],
        ctx.configStore.getResolved().budget,
      );
      expect(ctx.db.recoverInterruptedJobs()).toBe(2);

      // Delete job A; its orphaned budget row must stay discoverable and resolvable globally.
      const delRes = await fetch(`${ctx.base}/api/jobs/${jobA.id}`, { method: 'DELETE' });
      expect(delRes.status).toBe(200);
      expect(ctx.db.getJob(jobA.id)).toBeNull();

      const listRes = await fetch(`${ctx.base}/api/budget/orphaned`);
      expect(listRes.status).toBe(200);
      const listBody = (await listRes.json()) as {
        ok: boolean;
        items: Array<{ id: string; jobId: string; jobExists: boolean; amount: number | null; currency: string | null }>;
        budgetSummary: BudgetSummary;
      };
      expect(listBody.ok).toBe(true);
      expect(listBody.items).toHaveLength(2);
      const itemA = listBody.items.find((i) => i.id === resA.id);
      const itemB = listBody.items.find((i) => i.jobId === jobB.id);
      expect(itemA).toMatchObject({ jobId: jobA.id, jobExists: false, amount: 3.5, currency: 'USD' });
      expect(itemB).toMatchObject({ jobId: jobB.id, jobExists: true, amount: 4.5, currency: 'USD' });
      expect(listBody.budgetSummary.orphanedCount).toBe(2);
      expect(listBody.budgetSummary.jobOrphanedCount).toBeUndefined();
      expect(listBody.budgetSummary.jobBillableUnitsUsed).toBeUndefined();
      expect(listBody.budgetSummary.jobBillableUnitsLimit).toBeUndefined();

      // Rejects invalid payloads cleanly
      const badRes = await fetch(`${ctx.base}/api/budget/resolve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ resolution: 'invalid' }),
      });
      expect(badRes.status).toBe(400);

      // Rejects contradictory scope: 'all' combined with reservationId or jobId
      const badScopeResId = await fetch(`${ctx.base}/api/budget/resolve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ resolution: 'released', scope: 'all', reservationId: resA.id }),
      });
      expect(badScopeResId.status).toBe(400);
      const badScopeJobId = await fetch(`${ctx.base}/api/budget/resolve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ resolution: 'released', scope: 'all', jobId: jobB.id }),
      });
      expect(badScopeJobId.status).toBe(400);

      // Resolve deleted job's specific reservation
      const resolveARes = await fetch(`${ctx.base}/api/budget/resolve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ resolution: 'released', reservationId: resA.id }),
      });
      expect(resolveARes.status).toBe(200);
      const resolveABody = (await resolveARes.json()) as { ok: boolean; resolvedCount: number; budgetSummary: BudgetSummary };
      expect(resolveABody).toMatchObject({ ok: true, resolvedCount: 1 });
      expect(resolveABody.budgetSummary.orphanedCount).toBe(1);
      expect(resolveABody.budgetSummary.jobOrphanedCount).toBeUndefined();

      // Per-job resolve retains backward-compatible budgetSummary and exposes globalBudgetSummary
      const jobResolveRes = await fetch(`${ctx.base}/api/jobs/${jobB.id}/budget/resolve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ resolution: 'committed' }),
      });
      expect(jobResolveRes.status).toBe(200);
      const jobResolveBody = (await jobResolveRes.json()) as {
        resolvedCount: number;
        budgetSummary: BudgetSummary;
        globalBudgetSummary: BudgetSummary;
      };
      expect(jobResolveBody.resolvedCount).toBe(1);
      expect(jobResolveBody.budgetSummary.jobOrphanedCount).toBe(0);
      expect(jobResolveBody.globalBudgetSummary.orphanedCount).toBe(0);
      expect(jobResolveBody.globalBudgetSummary.jobOrphanedCount).toBeUndefined();
      expect(jobResolveBody.globalBudgetSummary.jobBillableUnitsUsed).toBeUndefined();

      // Global resolve-all works with no reservationId/jobId
      ctx.db.updateJob(jobB.id, { status: 'generating', stage: 'video_gen' });
      ctx.db.reserveBudgetBatch(
        [{ jobId: jobB.id, unitId: 'video:retry', quoteId: 'qb2', amount: 1, currency: 'USD', billableUnits: 1 }],
        ctx.configStore.getResolved().budget,
      );
      ctx.db.recoverInterruptedJobs();
      const resolveAllBody = (await (await fetch(`${ctx.base}/api/budget/resolve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ resolution: 'released', scope: 'all' }),
      })).json()) as { resolvedCount: number; budgetSummary: BudgetSummary };
      expect(resolveAllBody.resolvedCount).toBe(1);
      expect(resolveAllBody.budgetSummary.orphanedCount).toBe(0);
    } finally {
      await ctx.close();
    }
  });

  it('[P1-3] probes actual video dimensions in appendWave2CtaPostQc / appendEndCardCtaTail and falls back only on probe failure', async () => {
    const ctx = await startServer();
    try {
      const workDir = join(ctx.root, 'cta-dims');
      mkdirSync(join(workDir, 'project/out'), { recursive: true });
      const finalAbs = join(workDir, 'project/out/final.mp4');
      writeFileSync(finalAbs, 'mp4-bytes');
      const seenPayloads: Array<{ width?: number; height?: number }> = [];
      const seenConcatFilters: string[] = [];

      const recipe = createRecipeForPreset('overseas_dub');
      recipe.captionErase.endCardCta = { enabled: true, title: 'CTA', subtitle: '', durationSec: 2 };
      const job: JobRecord = {
        id: 'j-cta',
        title: 't',
        topic: 'topic',
        voiceMode: 'native_host',
        autoRun: false,
        status: 'completed',
        stage: 'done',
        trimStartSec: 0,
        trimEndSec: 4,
        refVideoDurationSec: 4,
        anchorStrategy: 'source_edit',
        editTarget: 'person',
        recipe,
        refAudioText: '',
        models: { llm: '', image: '', video: '', videoResolution: '720P', tts: '' },
        workDir,
        plan: null,
        estimate: null,
        result: null,
        errorMessage: null,
        createdAt: '',
        updatedAt: '',
      };

      const tools = { ...ctx.configStore.getResolved().tools, vision: { python: process.execPath, model: 'test' } };
      await appendWave2CtaPostQc({
        preserveMain: true,
        job,
        plan: {
          referenceDurationSec: 4,
          shotCount: 1,
          hasSplitScreen: false,
          beats: [],
          anchorPrompt: '',
          shots: [{ id: 's1', kind: 'host_talk', seconds: 4, aspect: '9:16', prompt: '' }],
          canvasWidth: 1280,
          canvasHeight: 720,
        },
        recipe,
        finalAbs,
        tools,
        runner: async (_cmd, args) => {
          if (args.includes('-loop')) {
            const outMp4 = args[args.length - 1];
            if (outMp4) writeFileSync(outMp4, 'tail-mp4');
            return { code: 0, stdout: '', stderr: '' };
          }
          if (args.includes('-i') && !args.includes('-filter_complex')) {
            return {
              code: 1,
              stdout: '',
              stderr: [
                "Input #0, mov,mp4, from 'final.mp4':",
                '  Duration: 00:00:04.00, bitrate: 1000 kb/s',
                '  Stream #0:0(und): Video: h264, yuv420p, 1080x1920, 30 fps',
                '  Stream #0:1(und): Audio: aac, 48000 Hz, stereo',
              ].join('\n'),
            };
          }
          if (args.some((a) => a.includes('render_cta_card.py'))) {
            const payload = JSON.parse(args[2] ?? '{}') as { width?: number; height?: number; output?: string };
            seenPayloads.push(payload);
            if (payload.output) writeFileSync(payload.output, 'png');
            return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
          }
          const fcIdx = args.indexOf('-filter_complex');
          if (fcIdx >= 0) seenConcatFilters.push(args[fcIdx + 1] ?? '');
          return { code: 1, stdout: '', stderr: 'stop-after-capture' };
        },
        options: { cwd: workDir },
      });
      expect(seenPayloads[0]).toMatchObject({ width: 1080, height: 1920 });
      expect(seenConcatFilters.some((f) => f.includes('scale=1080:1920'))).toBe(true);

      // Fallback when probe fails
      const fallbackPayloads: Array<{ width?: number; height?: number }> = [];
      await appendEndCardCtaTail({
        mainMp4Abs: finalAbs,
        finalMp4Abs: finalAbs,
        workDir,
        width: 720,
        height: 1280,
        fps: 25,
        cta: { enabled: true, title: 'CTA', subtitle: '', durationSec: 2 },
        tools,
        runner: async (_cmd, args) => {
          if (args.some((a) => a.includes('render_cta_card.py'))) {
            fallbackPayloads.push(JSON.parse(args[2] ?? '{}') as { width?: number; height?: number });
          }
          return { code: 1, stdout: '', stderr: 'probe failed' };
        },
        options: { cwd: workDir },
      });
      expect(fallbackPayloads[0]).toMatchObject({ width: 720, height: 1280 });
    } finally {
      await ctx.close();
    }
  });

  it('[P2-8] peeks edit ticket before pre-checks and consumes it only right before enqueue (including HTTP budget failure)', async () => {
    const ctx = await startServer({
      fetchImpl: async () => new Response('not found', { status: 404 }),
    });
    try {
      ctx.configStore.update({
        defaults: { video: 'vid-1', videoResolution: '720P' },
        budget: { maxDailyBillableUnits: 0 },
      });
      const created = ((await (await fetch(`${ctx.base}/api/jobs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ anchorStrategy: 'source_edit', editTarget: 'person', trimStartSec: 0, trimEndSec: 4 }),
      })).json()) as { job: JobRecord }).job;
      mkdirSync(join(created.workDir, 'inputs'), { recursive: true });
      writeFileSync(join(created.workDir, 'inputs/ref_video.mp4'), 'video');
      writeFileSync(join(created.workDir, 'inputs/ref-clip.mp4'), 'video');
      writeFileSync(join(created.workDir, 'inputs/person_image.png'), 'png');
      ctx.db.upsertAsset({ id: 'a-ref', jobId: created.id, role: 'ref_video', filename: 'ref_video.mp4', relPath: 'inputs/ref_video.mp4', mime: 'video/mp4', sizeBytes: 5 });
      ctx.db.upsertAsset({ id: 'a-clip', jobId: created.id, role: 'ref_clip', filename: 'ref-clip.mp4', relPath: 'inputs/ref-clip.mp4', mime: 'video/mp4', sizeBytes: 5 });
      ctx.db.upsertAsset({ id: 'a-img', jobId: created.id, role: 'person_image', filename: 'person_image.png', relPath: 'inputs/person_image.png', mime: 'image/png', sizeBytes: 3 });
      const liveJob = ctx.db.getJob(created.id)!;
      const plan = sourceEditPlan(liveJob, 4, 1, 720, 1280, '9:16');
      ctx.db.updateJob(created.id, { status: 'awaiting_confirm', stage: 'plan', plan });

      const { productionQuoteKey } = await import('../../shared/types.ts');
      const confirmedQuote = productionQuoteKey(ctx.db.getJob(created.id)!, ctx.configStore.getResolved());
      const commonBody = {
        confirmSourceEdit: true,
        confirmClips: true,
        planVersion: plan.planVersion,
        confirmedQuote,
        confirmedPlan: plan,
      };
      const pfRes = await fetch(`${ctx.base}/api/jobs/${created.id}/edit-preflight`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(commonBody),
      });
      const pfJson = (await pfRes.json()) as { preflight?: { ticket: string }; error?: string };
      expect(pfRes.status, JSON.stringify(pfJson)).toBe(200);
      const preflight = pfJson.preflight!;

      // Budget failure happens after peek -> returns 429 and MUST NOT burn the ticket
      const failProduce = await fetch(`${ctx.base}/api/jobs/${created.id}/produce`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...commonBody, editTicket: preflight.ticket }),
      });
      expect(failProduce.status).toBe(429);
      const failProduceBody = (await failProduce.json()) as {
        error?: string;
        code?: string;
        details?: { track?: string; used?: number; adding?: number; limit?: number; jobId?: string };
      };
      expect(typeof failProduceBody.error).toBe('string');
      expect(failProduceBody.code).toBe('BUDGET_LIMIT_EXCEEDED');
      expect(failProduceBody.details).toMatchObject({
        track: 'daily_units',
        used: 0,
        limit: 0,
      });

      // Raising budget allows the EXACT same ticket to proceed and enqueue (consuming it synchronously)
      ctx.configStore.update({ budget: { maxDailyBillableUnits: 10 } });
      const okProduce = await fetch(`${ctx.base}/api/jobs/${created.id}/produce`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...commonBody, editTicket: preflight.ticket }),
      });
      expect(okProduce.status).toBe(202);
      ctx.queue.cancel(created.id);

      // Replaying the consumed ticket fails with 409
      ctx.db.updateJob(created.id, { status: 'awaiting_confirm', stage: 'plan' });
      const replay = await fetch(`${ctx.base}/api/jobs/${created.id}/produce`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...commonBody, editTicket: preflight.ticket }),
      });
      expect(replay.status).toBe(409);

      // Direct unit check on EditTickets.peek vs take
      const tickets = new EditTickets();
      const job = ctx.db.getJob(created.id)!;
      const config = ctx.configStore.getResolved();
      const pf2 = await tickets.prepare(
        job,
        config,
        [],
        new AbortController().signal,
        async () => new Response('not found', { status: 404 }),
      );
      expect(tickets.peek(job, config, [], pf2.ticket).mode).toBe('legacy');
      expect(tickets.take(job, config, [], pf2.ticket).mode).toBe('legacy');
      expect(() => tickets.take(job, config, [], pf2.ticket)).toThrow(/预检已过期/);
    } finally {
      await ctx.close();
    }
  });

  it('[P2-9] only reuses an existing budget reservation when quote_id AND amount match', () => {
    const db = new WorkbenchDb(':memory:');
    try {
      const now = new Date('2026-12-31T10:00:00.000Z');
      const r1 = db.reserveBudgetBatch(
        [{ jobId: 'j1', unitId: 'video:host', quoteId: 'q1', amount: 12, currency: 'USD', billableUnits: 1 }],
        { maxDailyAmountByCurrency: { USD: 50 } },
        now,
      )[0]!;
      const r2 = db.reserveBudgetBatch(
        [{ jobId: 'j1', unitId: 'video:host', quoteId: 'q2', amount: 5, currency: 'USD', billableUnits: 1 }],
        { maxDailyAmountByCurrency: { USD: 50 } },
        now,
      )[0]!;
      expect(r2.id).not.toBe(r1.id);
      expect(r2.quoteId).toBe('q2');
      expect(r2.amount).toBe(5);
      const oldRow = db.listBudgetReservations({ jobId: 'j1' }).find((r) => r.id === r1.id);
      expect(oldRow?.status).toBe('released');

      const r3 = db.reserveBudgetBatch(
        [{ jobId: 'j1', unitId: 'video:host', quoteId: 'q2', amount: 5, currency: 'USD', billableUnits: 1 }],
        { maxDailyAmountByCurrency: { USD: 50 } },
        now,
      )[0]!;
      expect(r3.id).toBe(r2.id);
    } finally {
      db.close();
    }
  });

  it('[P2-10] trims whitespace-only HF_HUB_CACHE, HF_HOME, and CONDA_PREFIX env vars', () => {
    const root = mkdtempSync(join(tmpdir(), 'wb-cfg-trim-'));
    dirs.push(root);
    const home = join(root, 'home');
    const cacheRef = join(home, '.cache/huggingface/hub/models--sentence-transformers--clip-ViT-B-32/refs/main');
    const condaPy = join(home, 'miniconda3', process.platform === 'win32' ? 'python.exe' : 'bin/python');
    mkdirSync(join(home, '.cache/huggingface/hub/models--sentence-transformers--clip-ViT-B-32/refs'), { recursive: true });
    mkdirSync(join(home, 'miniconda3', process.platform === 'win32' ? '' : 'bin'), { recursive: true });
    writeFileSync(cacheRef, 'main');
    writeFileSync(condaPy, '');
    const store = new ConfigStore({
      workbenchHome: join(root, 'wb'),
      repoRoot: root,
      env: {
        HOME: home,
        HF_HUB_CACHE: '   ',
        HF_HOME: '  \t ',
        CONDA_PREFIX: '   ',
      },
    });
    expect(store.getResolved().tools.vision?.python).toBe(condaPy);
  });

  it('[P2-11] closes Studio and invalidates final.mp4 on cta_image re-upload and referenced media deletion', async () => {
    const ctx = await startServer();
    try {
      const closeSpy = vi.spyOn(ctx.studioPool, 'closeJobAndWait');
      const recipe = createRecipeForPreset('overseas_dub');
      const created = ((await (await fetch(`${ctx.base}/api/jobs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ recipe }),
      })).json()) as { job: JobRecord }).job;

      const markCompleted = (id: string, workDir: string) => {
        const finalAbs = join(workDir, 'project/out/final.mp4');
        mkdirSync(join(workDir, 'project/out'), { recursive: true });
        writeFileSync(finalAbs, 'final-bytes');
        ctx.db.upsertAsset({
          id: `final-${Math.random().toString(36).slice(2, 8)}`,
          jobId: id,
          role: 'final_mp4',
          filename: 'final.mp4',
          relPath: 'project/out/final.mp4',
          mime: 'video/mp4',
          sizeBytes: 11,
        });
        ctx.db.updateJob(id, {
          status: 'completed',
          stage: 'done',
          plan: {
            referenceDurationSec: 4,
            shotCount: 1,
            hasSplitScreen: false,
            beats: [],
            anchorPrompt: '',
            shots: [{ id: 's1', kind: 'host_talk', seconds: 4, aspect: '9:16', prompt: '' }],
          },
          result: {
            outputMp4Url: '/api/jobs/x/files/project/out/final.mp4',
            ctaTailSec: 2,
            quality: { status: 'accepted', checkedAt: '2026-12-31T00:00:00.000Z', reasons: [], issues: [] },
          },
        });
      };

      // 1. Re-uploading cta_image closes Studio and invalidates final.mp4 / ctaTailSec / accepted status
      const cta1 = (await (await fetch(`${ctx.base}/api/jobs/${created.id}/upload?role=cta_image&filename=c1.png`, {
        method: 'POST',
        body: Buffer.from('img1'),
      })).json()) as { asset: { id: string } };
      markCompleted(created.id, created.workDir);
      closeSpy.mockClear();
      const cta2 = (await (await fetch(`${ctx.base}/api/jobs/${created.id}/upload?role=cta_image&filename=c2.png`, {
        method: 'POST',
        body: Buffer.from('img2'),
      })).json()) as { asset: { id: string }; job: JobRecord };
      expect(closeSpy).toHaveBeenCalledWith(created.id);
      expect(cta2.job.status).toBe('awaiting_confirm');
      expect(cta2.job.result?.outputMp4Url).toBeUndefined();
      expect(cta2.job.result?.ctaTailSec).toBeUndefined();
      expect(existsSync(join(created.workDir, 'project/out/final.mp4'))).toBe(false);
      expect(cta2.asset.id).not.toBe(cta1.asset.id);

      // 2. Deleting referenced cta_image closes Studio and invalidates final.mp4
      markCompleted(created.id, created.workDir);
      closeSpy.mockClear();
      const delCta = (await (await fetch(`${ctx.base}/api/jobs/${created.id}/assets/${cta2.asset.id}`, { method: 'DELETE' })).json()) as { job: JobRecord };
      expect(closeSpy).toHaveBeenCalledWith(created.id);
      expect(delCta.job.status).toBe('awaiting_confirm');
      expect(existsSync(join(created.workDir, 'project/out/final.mp4'))).toBe(false);

      // 3. Deleting unreferenced bgm_audio keeps completed state; referenced bgm_audio invalidates it
      const unrefBgm = (await (await fetch(`${ctx.base}/api/jobs/${created.id}/upload?role=bgm_audio&filename=u.mp3`, {
        method: 'POST',
        body: Buffer.from('mp3-u'),
      })).json()) as { asset: { id: string } };
      const refBgm = (await (await fetch(`${ctx.base}/api/jobs/${created.id}/upload?role=bgm_audio&filename=r.mp3`, {
        method: 'POST',
        body: Buffer.from('mp3-r'),
      })).json()) as { asset: { id: string } };
      const bgmRecipe = structuredClone(ctx.db.getJob(created.id)!.recipe!);
      bgmRecipe.audioMix.mode = 'custom_bgm';
      bgmRecipe.audioMix.customBgmAssetId = refBgm.asset.id;
      ctx.db.updateJob(created.id, { recipe: bgmRecipe });
      markCompleted(created.id, created.workDir);
      closeSpy.mockClear();
      const delUnref = (await (await fetch(`${ctx.base}/api/jobs/${created.id}/assets/${unrefBgm.asset.id}`, { method: 'DELETE' })).json()) as { job: JobRecord };
      expect(closeSpy).not.toHaveBeenCalled();
      expect(delUnref.job.status).toBe('completed');
      const delRef = (await (await fetch(`${ctx.base}/api/jobs/${created.id}/assets/${refBgm.asset.id}`, { method: 'DELETE' })).json()) as { job: JobRecord };
      expect(closeSpy).toHaveBeenCalledWith(created.id);
      expect(delRef.job.status).toBe('awaiting_confirm');
      expect(existsSync(join(created.workDir, 'project/out/final.mp4'))).toBe(false);
    } finally {
      await ctx.close();
    }
  });

  it('[P2-12] only accepts rewrite repair retries when duplicates do not worsen and over-cap strictly improves', async () => {
    const beats: ScriptBeat[] = [
      { index: 0, startSec: 0, endSec: 2, originalText: '原文一', newText: '原文一', maxChars: 4 },
      { index: 1, startSec: 2, endSec: 4, originalText: '原文二', newText: '原文二', maxChars: 4 },
    ];
    const runCase = async (firstBeats: Array<{ index: number; newText: string }>, repairBeats: Array<{ index: number; newText: string }>) => {
      let calls = 0;
      const out = await rewriteScriptWithLlm(
        'https://maas.example/v1',
        'sk-test',
        'llm-1',
        { beats, topic: 't', hasSplitScreen: false, anchorStrategy: 'faithful_bg', hasPersonImage: false },
        async () => {
          calls += 1;
          const payload = calls === 1 ? { beats: firstBeats } : { beats: repairBeats };
          return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(payload) } }] }), { status: 200 });
        },
      );
      return out;
    };

    // Equal overCap & equal excess -> rejected
    const unchanged = await runCase(
      [{ index: 0, newText: '一二三四五六' }, { index: 1, newText: '好' }],
      [{ index: 0, newText: '甲乙丙丁戊己' }, { index: 1, newText: '好' }],
    );
    expect(unchanged.beats[0]?.newText).toBe('一二三四五六');

    // Fewer overCap but introduces duplicate -> rejected
    const dupWorse = await runCase(
      [{ index: 0, newText: '一二三四五六' }, { index: 1, newText: '好' }],
      [{ index: 0, newText: '甲' }, { index: 0, newText: '重复' }, { index: 1, newText: '好' }],
    );
    expect(dupWorse.beats[0]?.newText).toBe('一二三四五六');

    // Same overCap count, strictly fewer excess chars, no new duplicates -> accepted
    const betterExcess = await runCase(
      [{ index: 0, newText: '一二三四五六七' }, { index: 1, newText: '好' }],
      [{ index: 0, newText: '一二三四五' }, { index: 1, newText: '好' }],
    );
    expect(betterExcess.beats[0]?.newText).toBe('一二三四五');
  });

  it('[P2-13] unlinks staging dub-target temp file when prepareDubTargetAudio fails before promotion', async () => {
    const ctx = await startServer();
    try {
      const job = ((await (await fetch(`${ctx.base}/api/jobs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json()) as { job: JobRecord }).job;
      const refAudio = join(job.workDir, 'inputs/ref_audio.wav');
      mkdirSync(join(job.workDir, 'inputs'), { recursive: true });
      writeFileSync(refAudio, 'fake-ref-audio');
      ctx.db.updateJob(job.id, {
        models: { ...job.models, tts: 'tts-1' },
        plan: {
          referenceDurationSec: 2,
          shotCount: 1,
          hasSplitScreen: false,
          beats: [{ index: 0, startSec: 0, endSec: 2, originalText: 'a', newText: 'hello world' }],
          anchorPrompt: '',
          shots: [{ id: 's1', kind: 'host_talk', seconds: 2, aspect: '9:16', prompt: '' }],
        },
      });
      const pipeline = new ReplicationPipeline({
        db: ctx.db,
        configStore: ctx.configStore,
        hub: ctx.hub,
        runner: async (_cmd, args) => {
          const outWav = args[2];
          if (outWav) writeFileSync(outWav, 'partial-staging-audio');
          return { code: 1, stdout: '', stderr: 'tts crashed' };
        },
      });
      await expect(pipeline.prepareDubTargetAudio({ jobId: job.id, refAudioPath: refAudio, refAudioText: 'ref', force: true }))
        .rejects.toThrow(/tts crashed/);
      const leftover = readdirSync(join(job.workDir, 'inputs')).filter((name) => name.startsWith('dub-target-'));
      expect(leftover).toEqual([]);
    } finally {
      await ctx.close();
    }
  });

  it('[P2-14] fails closed on partial audio duration probe failure when model enforces max_audio_seconds', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wb-audio-failclosed-'));
    dirs.push(dir);
    mkdirSync(join(dir, 'inputs'), { recursive: true });
    writeFileSync(join(dir, 'inputs/ref-clip.mp4'), 'video');
    writeFileSync(join(dir, 'inputs/person_image.png'), 'png');
    writeFileSync(join(dir, 'inputs/dub-target.wav'), 'wav-bytes');
    const tickets = new EditTickets();
    const job: JobRecord = {
      id: 'j-a1',
      title: 't',
      topic: 't',
      voiceMode: 'clone_narration',
      autoRun: false,
      status: 'awaiting_confirm',
      stage: 'plan',
      trimStartSec: 0,
      trimEndSec: 4,
      refVideoDurationSec: 4,
      anchorStrategy: 'source_edit',
      editTarget: 'person',
      refAudioText: 'hi',
      models: { llm: '', image: '', video: 'vid-1', videoResolution: '720P', tts: 'tts-1' },
      workDir: dir,
      assets: [
        { id: 'a-clip', jobId: 'j-a1', role: 'ref_clip', filename: 'ref-clip.mp4', relPath: 'inputs/ref-clip.mp4', mime: 'video/mp4', sizeBytes: 5, url: '', createdAt: '' },
        { id: 'a-img', jobId: 'j-a1', role: 'person_image', filename: 'person_image.png', relPath: 'inputs/person_image.png', mime: 'image/png', sizeBytes: 3, url: '', createdAt: '' },
        { id: 'a-refa', jobId: 'j-a1', role: 'ref_audio', filename: 'ref_audio.wav', relPath: 'inputs/ref-audio.wav', mime: 'audio/wav', sizeBytes: 3, url: '', createdAt: '' },
      ],
      plan: {
        referenceDurationSec: 4,
        shotCount: 1,
        hasSplitScreen: false,
        beats: [{ index: 0, startSec: 0, endSec: 4, originalText: 'a', newText: 'b' }],
        anchorPrompt: '',
        editInputKey: 'k1',
        shots: [{ id: 's1', kind: 'host_talk', seconds: 4, aspect: '9:16', prompt: 'edit' }],
      },
      estimate: null,
      result: null,
      errorMessage: null,
      createdAt: '',
      updatedAt: '',
    };
    const recipe = createRecipeForPreset('overseas_dub');
    recipe.audioMix.mode = 'replace_voice_keep_bgm';
    recipe.audioMix.lipSyncMode = 'auto';
    job.recipe = recipe;
    const { sha256File } = await import('../file-hash.ts');
    const { computeDubTargetCacheKey } = await import('../dub-audio.ts');
    const refAudioAbs = join(dir, 'inputs/ref-audio.wav');
    writeFileSync(refAudioAbs, 'ref-audio-bytes');
    const key = computeDubTargetCacheKey({
      beats: job.plan!.beats,
      refAudioSha256: sha256File(refAudioAbs),
      refAudioText: 'hi',
      ttsModel: 'tts-1',
      baseUrl: 'https://maas.example/v1',
    });
    writeFileSync(join(dir, 'inputs/dub-target.key'), key);
    job.plan = sourceEditPlan(job, 4, 1, 720, 1280, '9:16', undefined, undefined, false, job.plan!.beats);
    job.plan.shots[0]!.speakingOnCamera = true;

    const cfgStore = new ConfigStore({
      workbenchHome: join(dir, 'wb'),
      repoRoot: dir,
      env: { HOME: dir, MAAS_BASE_URL: 'https://maas.example/v1', MAAS_API_KEY: 'sk-test', POPOST_FFMPEG: 'ffmpeg' },
    });
    const config = {
      ...cfgStore.getResolved(),
      baseUrl: 'https://maas.example/v1',
      apiKey: 'sk-test',
      defaults: { llm: '', image: '', video: 'vid-1', videoResolution: '720P' as const, tts: 'tts-1' },
    };
    await expect(
      tickets.prepare(
        job,
        config,
        [],
        new AbortController().signal,
        async () => new Response(JSON.stringify({
          data: {
            model_name: 'vid-1',
            profile_revision: 'rev-1',
            media_limits: { max_audio_seconds: 10 },
            parameters: { reference_audios: { type: 'array' } },
            scenarios: [{ required_fields: ['reference_videos', 'reference_audios'] }],
          },
        }), { status: 200 }),
        [],
        async () => ({ code: 1, stdout: '', stderr: 'no duration metadata' }),
      ),
    ).rejects.toThrow(/max_audio_seconds/);
  });

  it('[P2-15] blocks custom_bgm symlink escaping workDir', () => {
    const root = mkdtempSync(join(tmpdir(), 'wb-bgm-sym-'));
    dirs.push(root);
    const workDir = join(root, 'job');
    mkdirSync(join(workDir, 'inputs'), { recursive: true });
    const outside = join(root, 'secret.wav');
    writeFileSync(outside, 'secret');
    symlinkSync(outside, join(workDir, 'inputs/bgm-sym.wav'));
    const recipe = createRecipeForPreset('overseas_dub');
    recipe.audioMix.mode = 'custom_bgm';
    recipe.audioMix.customBgmAssetId = 'bgm-1';
    const plan = resolveEffectiveAudioMix(
      recipe,
      {
        workDir,
        voiceMode: 'clone_narration',
        assets: [{ id: 'bgm-1', jobId: 'j1', role: 'bgm_audio', filename: 'bgm-sym.wav', relPath: 'inputs/bgm-sym.wav', mime: 'audio/wav', sizeBytes: 6, url: '', createdAt: '' }],
      },
      { audioPython: null, audioSepCmd: null },
    );
    expect(plan.enabled).toBe(false);
    expect(plan.engine).toBe('off');
    expect(plan.customBgmPath).toBeUndefined();
  });

  it('[P2-16] settles defaultChildRunner cleanly when child exits immediately with stdinText', async () => {
    const res = await defaultChildRunner(process.execPath, ['-e', 'process.exit(0)'], {
      stdinText: 'x'.repeat(128 * 1024),
    });
    expect(res.code).toBe(0);
  });

  it('[P2-17] scrubs JSON-escaped, URL-encoded, and PEM private key secrets', () => {
    const rawSecret = 'tok"en/with\nline+plus=end';
    const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAtmp\n-----END RSA PRIVATE KEY-----';
    const truncatedPem = '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQE';
    const input = [
      JSON.stringify(rawSecret).slice(1, -1),
      encodeURIComponent(rawSecret),
      rawSecret,
      pem,
      truncatedPem,
    ].join(' | ');
    const out = scrubLinkSecrets(input, [rawSecret]);
    expect(out).not.toContain('tok');
    expect(out).not.toContain('MIIEow');
    expect(out).not.toContain('MIIEvQ');
    expect(out).not.toContain('BEGIN RSA PRIVATE KEY');
    expect(out).not.toContain('BEGIN PRIVATE KEY');
    expect(out).toBe('[REDACTED] | [REDACTED] | [REDACTED] | [REDACTED] | [REDACTED]');
  });

  it('[AUTO-OPT] aborts GET /api/maas/models upstream fetch on client disconnect and cleans close listeners', async () => {
    let sawSignal: AbortSignal | undefined;
    let signalAborted = false;
    let resolveFetchStarted!: () => void;
    const fetchStarted = new Promise<void>((r) => {
      resolveFetchStarted = r;
    });

    const ctx = await startServer({
      fetchImpl: async (_input, init) => {
        sawSignal = init?.signal ?? undefined;
        resolveFetchStarted();
        return await new Promise<Response>((_resolve, reject) => {
          const onAbort = () => {
            signalAborted = true;
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          };
          if (sawSignal?.aborted) {
            onAbort();
            return;
          }
          sawSignal?.addEventListener('abort', onAbort, { once: true });
        });
      },
    });
    try {
      const ac = new AbortController();
      const pending = fetch(`${ctx.base}/api/maas/models`, { signal: ac.signal }).catch(() => null);
      await fetchStarted;
      expect(sawSignal).toBeDefined();
      ac.abort();
      await pending;
      await vi.waitFor(() => {
        expect(signalAborted).toBe(true);
      });

      // Verify close listeners are removed in finally on normal completion too
      const handler = createRequestHandler({
        db: ctx.db,
        configStore: ctx.configStore,
        hub: ctx.hub,
        pipeline: ctx.pipeline,
        queue: ctx.queue,
        studioPool: ctx.studioPool,
        fetchImpl: async () =>
          new Response(JSON.stringify({ data: [{ id: 'llm-1' }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      });
      const req = Object.assign(new EventEmitter(), {
        method: 'GET',
        url: '/api/maas/models',
        headers: { host: '127.0.0.1' },
      }) as unknown as IncomingMessage;
      let statusCode = 0;
      const fakeRes = Object.assign(new EventEmitter(), {
        headersSent: false,
        writableEnded: false,
        destroyed: false,
        statusCode: 0,
        setHeader: () => undefined,
        writeHead: (code: number) => {
          statusCode = code;
          return fakeRes;
        },
        end: () => {
          fakeRes.writableEnded = true;
        },
      });
      const res = fakeRes as unknown as ServerResponse;
      await handler(req, res);
      expect(statusCode).toBe(200);
      expect(req.listenerCount('close')).toBe(0);
      expect(res.listenerCount('close')).toBe(0);
    } finally {
      await ctx.close();
    }
  });
});
