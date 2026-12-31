import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { JobRecord, StudioExportReadyEvent } from '../../shared/types.ts';
import { ConfigStore } from '../config.ts';
import { BudgetLimitError, WorkbenchDb } from '../db.ts';
import { JobEventHub } from '../event-hub.ts';
import { ReplicationPipeline } from '../pipeline.ts';
import { JobQueue } from '../queue.ts';
import { createRequestHandler } from '../router.ts';
import { StudioProcessPool } from '../studio-pool.ts';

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

describe('SQLite v5 dual-track budget fuse', () => {
  it('upgrades a v4 SQLite database cleanly to v5 with budget_reservations table', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wb-db-v5-'));
    dirs.push(dir);
    const dbPath = join(dir, 'workbench.sqlite');
    const req = createRequire(import.meta.url);
    const { DatabaseSync } = req('node:sqlite') as typeof import('node:sqlite');
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE jobs (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        status TEXT NOT NULL,
        stage TEXT NOT NULL,
        auto_run INTEGER NOT NULL DEFAULT 0,
        voice_mode TEXT NOT NULL DEFAULT 'native_host',
        topic TEXT NOT NULL DEFAULT '',
        trim_start_sec REAL NOT NULL DEFAULT 0,
        trim_end_sec REAL NOT NULL DEFAULT 10.7,
        ref_video_duration_sec REAL,
        anchor_strategy TEXT NOT NULL DEFAULT 'faithful_bg',
        edit_target TEXT NOT NULL DEFAULT 'auto',
        edit_box_json TEXT,
        recipe_json TEXT,
        ref_audio_text TEXT NOT NULL DEFAULT '',
        language TEXT NOT NULL DEFAULT '',
        models_json TEXT NOT NULL,
        plan_json TEXT,
        estimate_json TEXT,
        result_json TEXT,
        error_message TEXT,
        work_dir TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE job_assets (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        role TEXT NOT NULL,
        filename TEXT NOT NULL,
        rel_path TEXT NOT NULL,
        mime TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE job_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        level TEXT NOT NULL,
        stage TEXT NOT NULL,
        message TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      PRAGMA user_version = 4;
    `);
    raw.close();

    const db = new WorkbenchDb(dbPath);
    try {
      const check = new DatabaseSync(dbPath);
      const ver = check.prepare('PRAGMA user_version').get() as { user_version: number };
      const cols = check.prepare('PRAGMA table_info(budget_reservations)').all() as Array<{ name: string }>;
      check.close();
      expect(ver.user_version).toBe(5);
      expect(cols.map((c) => c.name)).toEqual([
        'id', 'job_id', 'unit_id', 'quote_id', 'amount', 'currency',
        'billable_units', 'status', 'created_at', 'updated_at',
      ]);
    } finally {
      db.close();
    }
  });

  it('enforces per-currency daily amounts for priced gateways and unit caps for legacy gateways across 2 concurrent jobs', async () => {
    const db = new WorkbenchDb(':memory:');
    try {
      const limits = {
        maxDailyAmountByCurrency: { USD: 1.5, CNY: 10 },
        maxBillableUnitsPerJob: 2,
        maxDailyBillableUnits: 3,
      };
      const queue = new JobQueue(2);
      const outcomes: Array<{ id: string; ok: boolean; track?: string }> = [];

      const runOne = (id: string, amount: number, currency: string) =>
        new Promise<void>((resolve) => {
          queue.enqueue({
            jobId: id,
            run: async () => {
              try {
                const res = db.reserveBudgetBatch(
                  [{ jobId: id, unitId: 'video:host', quoteId: `q-${id}`, amount, currency, billableUnits: 1 }],
                  limits,
                );
                await new Promise((r) => setTimeout(r, 20));
                db.settleBudgetReservation(res[0]!.id, 'committed');
                outcomes.push({ id, ok: true });
              } catch (err) {
                if (err instanceof BudgetLimitError) {
                  outcomes.push({ id, ok: false, track: err.details.track });
                } else {
                  throw err;
                }
              } finally {
                resolve();
              }
            },
          });
        });

      await Promise.all([runOne('j-usd-1', 1.0, 'USD'), runOne('j-usd-2', 1.0, 'USD')]);
      expect(outcomes.filter((o) => o.ok)).toHaveLength(1);
      expect(outcomes.filter((o) => !o.ok && o.track === 'daily_amount')).toHaveLength(1);

      // Independent CNY bucket still allows a reservation within CNY limit
      const cnyRes = db.reserveBudgetBatch(
        [{ jobId: 'j-cny-1', unitId: 'video:host', quoteId: 'q-cny', amount: 8.0, currency: 'CNY', billableUnits: 1 }],
        limits,
      );
      expect(cnyRes).toHaveLength(1);

      // Legacy gateway (amount: null) still bounded by daily billable units (2 used + 1 = 3 ok, 4th blocked!)
      const legacyOutcomes: Array<{ ok: boolean; track?: string }> = [];
      await Promise.all([
        new Promise<void>((resolve) => {
          queue.enqueue({
            jobId: 'j-leg-1',
            run: async () => {
              try {
                db.reserveBudgetBatch([{ jobId: 'j-leg-1', unitId: 'video:host', billableUnits: 1 }], limits);
                legacyOutcomes.push({ ok: true });
              } catch (err) {
                legacyOutcomes.push({ ok: false, track: err instanceof BudgetLimitError ? err.details.track : 'other' });
              } finally {
                resolve();
              }
            },
          });
        }),
        new Promise<void>((resolve) => {
          queue.enqueue({
            jobId: 'j-leg-2',
            run: async () => {
              try {
                db.reserveBudgetBatch([{ jobId: 'j-leg-2', unitId: 'video:host', billableUnits: 1 }], limits);
                legacyOutcomes.push({ ok: true });
              } catch (err) {
                legacyOutcomes.push({ ok: false, track: err instanceof BudgetLimitError ? err.details.track : 'other' });
              } finally {
                resolve();
              }
            },
          });
        }),
      ]);
      expect(legacyOutcomes.filter((o) => o.ok)).toHaveLength(1);
      expect(legacyOutcomes.filter((o) => !o.ok && o.track === 'daily_units')).toHaveLength(1);
    } finally {
      db.close();
    }
  });
});

describe('Orphan recovery, HTTP budget API, and Studio export watcher', () => {
  it('marks in-flight reserved rows as orphaned_unknown on recoverInterruptedJobs and resolves via HTTP API', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wb-budget-orphan-'));
    dirs.push(dir);
    const configStore = new ConfigStore({ workbenchHome: dir, env: { HOME: dir, POPOST_FFMPEG: 'no-ffmpeg-test' } });
    const db = new WorkbenchDb(configStore.dbPath);
    const hub = new JobEventHub();
    const server = createServer(createRequestHandler({
      db, configStore, hub, pipeline: new ReplicationPipeline({ db, configStore, hub }),
      queue: new JobQueue(2), studioPool: new StudioProcessPool(60_000, 5000),
    }));
    try {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const job = db.createJob({
        id: 'job-orphan-1',
        title: 'Orphan test',
        topic: '',
        voiceMode: 'native_host',
        autoRun: false,
        trimStartSec: 0,
        trimEndSec: 5,
        anchorStrategy: 'faithful_bg',
        refAudioText: '',
        models: defaultModels,
        workDir: join(dir, 'jobs/job-orphan-1'),
      });
      db.updateJob(job.id, { status: 'generating', stage: 'video_gen' });
      const resv = db.reserveBudgetBatch(
        [{ jobId: job.id, unitId: 'video:host', quoteId: 'q-o1', amount: 2.5, currency: 'USD', billableUnits: 1 }],
        { maxDailyAmountByCurrency: { USD: 3 } },
      )[0]!;
      expect(resv.status).toBe('reserved');

      const recovered = db.recoverInterruptedJobs();
      expect(recovered).toBe(1);
      expect(db.listBudgetReservations({ jobId: job.id })[0]?.status).toBe('orphaned_unknown');
      expect(db.countOrphanedBudgetReservations(job.id)).toBe(1);

      // Orphaned row still holds budget conservatively until manually resolved
      expect(() =>
        db.reserveBudgetBatch(
          [{ jobId: job.id, unitId: 'video:retry', quoteId: 'q-o2', amount: 1.0, currency: 'USD', billableUnits: 1 }],
          { maxDailyAmountByCurrency: { USD: 3 } },
        ),
      ).toThrow(BudgetLimitError);

      // Enriched job detail surfaces orphanedBudgetCount
      const detail = await (await fetch(`${base}/api/jobs/${job.id}`)).json() as { job: JobRecord };
      expect(detail.job.result?.orphanedBudgetCount).toBe(1);

      // Config endpoint surfaces global budgetSummary with orphanedCount
      const cfg = await (await fetch(`${base}/api/config`)).json() as { budgetSummary?: { orphanedCount: number } };
      expect(cfg.budgetSummary?.orphanedCount).toBe(1);

      // Resolve via HTTP releases the orphan so subsequent reservation succeeds
      const resolvedRes = await fetch(`${base}/api/jobs/${job.id}/budget/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resolution: 'released' }),
      });
      expect(resolvedRes.status).toBe(200);
      const resolvedBody = await resolvedRes.json() as { resolvedCount: number; job: JobRecord };
      expect(resolvedBody.resolvedCount).toBe(1);
      expect(resolvedBody.job.result?.orphanedBudgetCount).toBeUndefined();
      expect(
        db.reserveBudgetBatch(
          [{ jobId: job.id, unitId: 'video:retry', quoteId: 'q-o2', amount: 1.0, currency: 'USD', billableUnits: 1 }],
          { maxDailyAmountByCurrency: { USD: 3 } },
        ),
      ).toHaveLength(1);
    } finally {
      hub.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
    }
  });

  it('emits studio_export_ready for fresh completed Studio exports without overwriting final.mp4, ignoring partial and stale exports', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wb-studio-watch-'));
    dirs.push(dir);
    const projectDir = join(dir, 'project');
    mkdirSync(join(projectDir, 'out'), { recursive: true });
    mkdirSync(join(projectDir, '.studio/exports'), { recursive: true });
    const finalAbs = join(projectDir, 'out/final.mp4');
    const videoJsonAbs = join(projectDir, 'video.json');
    const exportAbs = join(projectDir, '.studio/exports/v1.mp4');
    const partialAbs = join(projectDir, '.studio/exports/v2.partial.mp4');
    const markerAbs = join(projectDir, '.studio/last-export.json');

    writeFileSync(finalAbs, 'original-final');
    const draftA = { draft: 'A' };
    const hashA = createHash('sha256').update(JSON.stringify(draftA)).digest('hex');
    writeFileSync(videoJsonAbs, JSON.stringify(draftA));

    const cliPath = join(dir, 'mock-studio.mjs');
    writeFileSync(
      cliPath,
      [
        "console.log(JSON.stringify({ ok: true, url: 'http://127.0.0.1:49999/' }));",
        'setInterval(() => {}, 1000);',
      ].join('\n'),
      'utf8',
    );

    const events: StudioExportReadyEvent[] = [];
    const pool = new StudioProcessPool(60_000, 5000, 4, 120_000, 900_000, {
      exportWatchDebounceMs: 40,
      exportWatchPollMs: 120,
      onExportReady: (ev) => events.push(ev),
    });

    try {
      await pool.open({ jobId: 'job-w1', cliPath, projectDir, workDir: dir });

      // 1. In-flight partial export must NOT trigger studio_export_ready
      writeFileSync(partialAbs, 'partial-bytes');
      writeFileSync(exportAbs, 'fresh-v1');
      writeFileSync(markerAbs, JSON.stringify({ file: exportAbs, sourceHash: hashA }));
      await new Promise((r) => setTimeout(r, 250));
      expect(events).toHaveLength(0);

      // 2. Stale export (video.json changed after export) must NOT trigger
      rmSync(partialAbs, { force: true });
      const draftB = { draft: 'B' };
      writeFileSync(videoJsonAbs, JSON.stringify(draftB));
      await new Promise((r) => setTimeout(r, 250));
      expect(events).toHaveLength(0);

      // 3. Matching fresh completed export triggers exactly once and leaves final.mp4 untouched
      const hashB = createHash('sha256').update(JSON.stringify(draftB)).digest('hex');
      const nowSec = Date.now() / 1000;
      utimesSync(finalAbs, nowSec - 10, nowSec - 10);
      writeFileSync(exportAbs, 'fresh-v2-complete');
      writeFileSync(markerAbs, JSON.stringify({ file: exportAbs, sourceHash: hashB }));
      await new Promise((r) => setTimeout(r, 350));

      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        jobId: 'job-w1',
        relPath: 'project/.studio/exports/v1.mp4',
        sizeBytes: Buffer.byteLength('fresh-v2-complete'),
        sourceHash: hashB,
      });
      expect(events[0]!.mtimeMs).toBeGreaterThan(0);
      expect(readFileSync(finalAbs, 'utf8')).toBe('original-final');
    } finally {
      await pool.closeAllAndWait(3000);
    }
  });
});

describe('R1 regression guards for budget fuse, config overlay, delete release, and voice preview settle', () => {
  it('enforces UTC day rollover, strict zero cap, duplicate rejection, and mismatched reuse replacement', () => {
    const db = new WorkbenchDb(':memory:');
    try {
      const yesterday = new Date('2026-12-30T23:59:55.000Z');
      const today = new Date('2026-12-31T00:00:10.000Z');
      const limits = { maxDailyAmountByCurrency: { USD: 1.0 } };

      const prev = db.reserveBudgetBatch(
        [{ jobId: 'j-roll', unitId: 'video:host', quoteId: 'q1', amount: 1.0, currency: 'USD', billableUnits: 1 }],
        limits,
        yesterday,
      )[0]!;
      expect(prev.createdAt.startsWith('2026-12-30')).toBe(true);

      // Occupy today's full USD 1.0 budget on another job
      db.reserveBudgetBatch(
        [{ jobId: 'j-other', unitId: 'video:host', quoteId: 'q2', amount: 1.0, currency: 'USD', billableUnits: 1 }],
        limits,
        today,
      );

      // Retrying j-roll on UTC day rollover MUST NOT reuse yesterday's row and bypass today's cap
      expect(() =>
        db.reserveBudgetBatch(
          [{ jobId: 'j-roll', unitId: 'video:host', quoteId: 'q1b', amount: 1.0, currency: 'USD', billableUnits: 1 }],
          limits,
          today,
        ),
      ).toThrow(BudgetLimitError);

      // Strict limit=0 blocks even sub-nanodollar amounts
      expect(() =>
        db.reserveBudgetBatch(
          [{ jobId: 'j-zero', unitId: 'video:host', quoteId: 'qz', amount: 1e-10, currency: 'EUR', billableUnits: 1 }],
          { maxDailyAmountByCurrency: { EUR: 0 } },
          today,
        ),
      ).toThrow(BudgetLimitError);

      // Intra-batch duplicate throws explicitly
      expect(() =>
        db.reserveBudgetBatch(
          [
            { jobId: 'j-dup', unitId: 'u1', amount: 0.1, currency: 'CNY', billableUnits: 1 },
            { jobId: 'j-dup', unitId: 'u1', amount: 0.2, currency: 'CNY', billableUnits: 1 },
          ],
          undefined,
          today,
        ),
      ).toThrow(/Duplicate/);

      // Under-sized existing reserved row is replaced and re-checked against caps
      const small = db.reserveBudgetBatch(
        [{ jobId: 'j-up', unitId: 'u-up', amount: 0.5, currency: 'CNY', billableUnits: 1 }],
        { maxDailyAmountByCurrency: { CNY: 10 } },
        today,
      )[0]!;
      expect(() =>
        db.reserveBudgetBatch(
          [{ jobId: 'j-up', unitId: 'u-up', amount: 12, currency: 'CNY', billableUnits: 1 }],
          { maxDailyAmountByCurrency: { CNY: 10 } },
          today,
        ),
      ).toThrow(BudgetLimitError);
      expect(db.listBudgetReservations({ jobId: 'j-up' })[0]?.id).toBe(small.id);
      expect(db.listBudgetReservations({ jobId: 'j-up' })[0]?.status).toBe('reserved');
    } finally {
      db.close();
    }
  });

  it('overlays stored currency caps onto WORKBENCH_MAX_DAILY_AMOUNT and releases reserved rows on job DELETE', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wb-r1-overlay-del-'));
    dirs.push(dir);
    const configStore = new ConfigStore({
      workbenchHome: dir,
      env: { HOME: dir, POPOST_FFMPEG: 'no-ffmpeg-test', WORKBENCH_MAX_DAILY_AMOUNT: '{"USD":5,"CNY":20}' },
    });
    const updated = configStore.update({ budget: { maxDailyAmountByCurrency: { USD: 10 } } });
    expect(updated.budget?.maxDailyAmountByCurrency).toEqual({ USD: 10, CNY: 20 });

    const db = new WorkbenchDb(configStore.dbPath);
    const hub = new JobEventHub();
    const server = createServer(createRequestHandler({
      db, configStore, hub, pipeline: new ReplicationPipeline({ db, configStore, hub }),
      queue: new JobQueue(1), studioPool: new StudioProcessPool(60_000, 5000),
    }));
    try {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const job = db.createJob({
        id: 'job-del-resv',
        title: 'Delete releases reserved',
        topic: '',
        voiceMode: 'native_host',
        autoRun: false,
        trimStartSec: 0,
        trimEndSec: 5,
        anchorStrategy: 'faithful_bg',
        refAudioText: '',
        models: defaultModels,
        workDir: join(dir, 'jobs/job-del-resv'),
      });
      db.reserveBudgetBatch(
        [{ jobId: job.id, unitId: 'video:host', quoteId: 'q-del', amount: 4, currency: 'USD', billableUnits: 1 }],
        updated.budget,
      );
      const delRes = await fetch(`${base}/api/jobs/${job.id}`, { method: 'DELETE' });
      expect(delRes.status).toBe(200);
      expect(db.listBudgetReservations({ jobId: job.id })[0]?.status).toBe('released');
      expect(db.recoverInterruptedJobs()).toBe(0);
      expect(db.countOrphanedBudgetReservations()).toBe(0);
    } finally {
      hub.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
    }
  });

  it('settles tts:preview reservation as orphaned_unknown when runner rejects', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wb-r1-tts-reject-'));
    dirs.push(dir);
    const configStore = new ConfigStore({
      workbenchHome: dir,
      env: { HOME: dir, MAAS_BASE_URL: 'https://maas.example', MAAS_API_KEY: 'sk-test-123', POPOST_FFMPEG: 'no-ffmpeg-test' },
    });
    const db = new WorkbenchDb(':memory:');
    const hub = new JobEventHub();
    const pipeline = new ReplicationPipeline({
      db, configStore, hub,
      runner: async () => { throw new Error('spawn ENOENT'); },
    });
    try {
      const workDir = join(dir, 'job-tts');
      mkdirSync(join(workDir, 'inputs'), { recursive: true });
      const refAudio = join(workDir, 'inputs/ref.wav');
      writeFileSync(refAudio, 'RIFF-fake');
      const job = db.createJob({
        id: 'job-tts',
        title: 'TTS reject',
        topic: '',
        voiceMode: 'clone_narration',
        autoRun: false,
        trimStartSec: 0,
        trimEndSec: 5,
        anchorStrategy: 'faithful_bg',
        refAudioText: 'hi',
        models: defaultModels,
        workDir,
      });
      await expect(
        pipeline.runVoiceClonePreview({ jobId: job.id, refAudioPath: refAudio, refAudioText: 'hi', previewText: 'hello world' }),
      ).rejects.toThrow(/ENOENT/);
      expect(db.listBudgetReservations({ jobId: job.id })[0]?.status).toBe('orphaned_unknown');
    } finally {
      db.close();
    }
  });
});
