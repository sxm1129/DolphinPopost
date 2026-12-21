import { lstatSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { assertSupportedNodeVersion, WorkbenchDb } from '../db.ts';

describe('WorkbenchDb (node:sqlite)', () => {
  const defaultModels = {
    llm: 'test-llm',
    image: 'test-image',
    video: 'test-video',
    videoResolution: '480P' as const,
    tts: 'test-tts',
  };

  it('creates, updates, lists, and deletes jobs with assets and events', () => {
    const db = new WorkbenchDb(':memory:');
    const created = db.createJob({
      id: 'job-1',
      title: 'SUV Remake',
      topic: '新能源家庭 SUV',
      voiceMode: 'native_host',
      autoRun: false,
      trimStartSec: 0,
      trimEndSec: 10.7,
      anchorStrategy: 'faithful_bg',
      refAudioText: '',
      models: defaultModels,
      workDir: '/tmp/job-1',
    });

    expect(created.status).toBe('draft');
    expect(created.models.videoResolution).toBe('480P');

    db.upsertAsset({
      id: 'a1',
      jobId: 'job-1',
      role: 'ref_video',
      filename: 'ref.mp4',
      relPath: 'inputs/ref_video.mp4',
      mime: 'video/mp4',
      sizeBytes: 1234,
    });
    const ev = db.appendEvent('job-1', 'info', 'describe', 'started');
    expect(ev.id).toBeGreaterThan(0);

    const updated = db.updateJob('job-1', { status: 'analyzing', stage: 'describe' });
    expect(updated?.status).toBe('analyzing');
    expect(updated?.assets).toHaveLength(1);
    expect(updated?.assets?.[0]?.url).toBe('/api/jobs/job-1/files/inputs/ref_video.mp4');

    expect(db.listJobs()).toHaveLength(1);
    expect(db.listEvents('job-1')).toHaveLength(1);

    // Simulate server restart recovery
    const recovered = db.recoverInterruptedJobs();
    expect(recovered).toBe(1);
    expect(db.getJob('job-1')?.status).toBe('failed');

    expect(db.deleteJob('job-1')).toBe(true);
    expect(db.getJob('job-1')).toBeNull();
    db.close();
  });

  it('enforces Node.js >= 22.13.0 for unflagged node:sqlite and strip-types', () => {
    expect(() => assertSupportedNodeVersion('20.19.0')).toThrow(/22\.13\.0/);
    expect(() => assertSupportedNodeVersion('22.5.0')).toThrow(/22\.13\.0/);
    expect(() => assertSupportedNodeVersion('22.12.9')).toThrow(/22\.13\.0/);
    expect(() => assertSupportedNodeVersion('22.13.0')).not.toThrow();
    expect(() => assertSupportedNodeVersion('26.15.0')).not.toThrow();
  });

  it('wraps upsertAsset in a transaction and supports deleteAssetsByRoles', () => {
    const db = new WorkbenchDb(':memory:');
    db.createJob({
      id: 'job-tx',
      title: 'Tx Test',
      topic: 'topic',
      voiceMode: 'native_host',
      autoRun: false,
      trimStartSec: 0,
      trimEndSec: 10,
      anchorStrategy: 'faithful_bg',
      refAudioText: '',
      models: defaultModels,
      workDir: '/tmp/job-tx',
    });

    db.upsertAsset({
      id: 'fixed-id',
      jobId: 'job-tx',
      role: 'person_image',
      filename: 'p1.png',
      relPath: 'inputs/person_image.png',
      mime: 'image/png',
      sizeBytes: 100,
    });
    // Insert a second asset with a conflicting id on a different role to force PK failure on upsert
    db.upsertAsset({
      id: 'conflict-id',
      jobId: 'job-tx',
      role: 'ref_video',
      filename: 'v.mp4',
      relPath: 'inputs/ref_video.mp4',
      mime: 'video/mp4',
      sizeBytes: 500,
    });

    // Attempting to upsert person_image with an already-taken primary key fails INSERT;
    // because DELETE + INSERT are in one transaction, the previous person_image MUST survive!
    expect(() =>
      db.upsertAsset({
        id: 'conflict-id',
        jobId: 'job-tx',
        role: 'person_image',
        filename: 'p2.png',
        relPath: 'inputs/person_image.png',
        mime: 'image/png',
        sizeBytes: 200,
      }),
    ).toThrow();

    const survived = db.getAssetByRole('job-tx', 'person_image');
    expect(survived?.id).toBe('fixed-id');
    expect(survived?.filename).toBe('p1.png');

    expect(db.deleteAssetsByRoles('job-tx', ['person_image', 'anchor_image'])).toBe(1);
    expect(db.getAssetByRole('job-tx', 'person_image')).toBeNull();
    expect(db.getAssetByRole('job-tx', 'ref_video')?.id).toBe('conflict-id');
    db.close();
  });

  it('sets 0o600 permissions on disk db and rejects non-object JSON columns', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wb-db-perm-'));
    const dbPath = join(dir, 'workbench.db');
    const db = new WorkbenchDb(dbPath);
    try {
      if (process.platform !== 'win32') {
        expect(lstatSync(dbPath).mode & 0o777).toBe(0o600);
      }
      db.createJob({
        id: 'job-json',
        title: 'JSON guard',
        topic: '',
        voiceMode: 'native_host',
        autoRun: false,
        trimStartSec: 0,
        trimEndSec: 5,
        anchorStrategy: 'faithful_bg',
        refAudioText: '',
        models: defaultModels,
        workDir: dir,
      });

      const req = createRequire(import.meta.url);
      const { DatabaseSync } = req('node:sqlite') as typeof import('node:sqlite');
      const rawDb = new DatabaseSync(dbPath);
      rawDb
        .prepare("UPDATE jobs SET models_json = '[]', plan_json = '\"str\"', estimate_json = '42', result_json = 'true' WHERE id = 'job-json'")
        .run();
      rawDb.close();

      const loaded = db.getJob('job-json');
      expect(loaded?.models).toEqual({ llm: '', image: '', video: '', videoResolution: '480P', tts: '' });
      expect(loaded?.plan).toBeNull();
      expect(loaded?.estimate).toBeNull();
      expect(loaded?.result).toBeNull();
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('[Batch4][P2-33] prunes job_events per job rather than by global rowId parity', () => {
    const db = new WorkbenchDb(':memory:');
    try {
      for (const id of ['job-odd', 'job-even']) {
        db.createJob({
          id,
          title: id,
          topic: '',
          voiceMode: 'native_host',
          autoRun: false,
          trimStartSec: 0,
          trimEndSec: 5,
          anchorStrategy: 'faithful_bg',
          refAudioText: '',
          models: defaultModels,
          workDir: `/tmp/${id}`,
        });
      }
      for (let i = 0; i < 2100; i++) {
        db.appendEvent('job-odd', 'info', 'describe', `odd-${i}`);
        db.appendEvent('job-even', 'info', 'describe', `even-${i}`);
      }
      expect(db.listEvents('job-odd', 3000).length).toBeLessThanOrEqual(2000);
      expect(db.listEvents('job-even', 3000).length).toBeLessThanOrEqual(2000);
    } finally {
      db.close();
    }
  });

  it('migrates legacy schema with user_version/language, deduplicates single-slot & clip roles, and guards conditional cancel', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wb-db-mig-'));
    const dbPath = join(dir, 'legacy.db');
    try {
      const req = createRequire(import.meta.url);
      const { DatabaseSync } = req('node:sqlite') as typeof import('node:sqlite');
      const legacy = new DatabaseSync(dbPath);
      legacy.exec(`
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
          ref_audio_text TEXT NOT NULL DEFAULT '',
          models_json TEXT NOT NULL,
          plan_json TEXT,
          estimate_json TEXT,
          result_json TEXT,
          error_message TEXT,
          work_dir TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
      `);
      legacy.close();

      const db = new WorkbenchDb(dbPath);
      try {
        const j1 = db.createJob({
          id: 'job-mig',
          title: 'Migrated',
          topic: 't',
          voiceMode: 'native_host',
          autoRun: false,
          trimStartSec: 0,
          trimEndSec: 5,
          anchorStrategy: 'faithful_bg',
          refAudioText: '',
          language: 'en-US',
          models: defaultModels,
          workDir: dir,
        });
        expect(j1.language).toBe('en-US');

        // ref_clip & voice_track are single-slot, and ref_clip deduplicates legacy generated_clip on same relPath
        db.upsertAsset({
          id: 'g1',
          jobId: 'job-mig',
          role: 'generated_clip',
          filename: 'ref-clip.mp4',
          relPath: 'inputs/ref-clip.mp4',
          mime: 'video/mp4',
          sizeBytes: 10,
        });
        db.upsertAsset({
          id: 'rc1',
          jobId: 'job-mig',
          role: 'ref_clip',
          filename: 'ref-clip.mp4',
          relPath: 'inputs/ref-clip.mp4',
          mime: 'video/mp4',
          sizeBytes: 12,
        });
        db.upsertAsset({
          id: 'vt1',
          jobId: 'job-mig',
          role: 'voice_track',
          filename: 'voice1.m4a',
          relPath: 'project/assets/voice1.m4a',
          mime: 'audio/mp4',
          sizeBytes: 20,
        });
        db.upsertAsset({
          id: 'vt2',
          jobId: 'job-mig',
          role: 'voice_track',
          filename: 'voice2.m4a',
          relPath: 'project/assets/voice2.m4a',
          mime: 'audio/mp4',
          sizeBytes: 25,
        });
        const assets = db.listAssets('job-mig');
        expect(assets.filter((a) => a.role === 'generated_clip')).toHaveLength(0);
        expect(assets.filter((a) => a.role === 'ref_clip')).toHaveLength(1);
        expect(assets.filter((a) => a.role === 'voice_track').map((a) => a.id)).toEqual(['vt2']);

        // Conditional cancel refuses terminal statuses and cancels active statuses
        db.updateJob('job-mig', { status: 'completed' });
        expect(db.cancelJobIfActive('job-mig')).toBeNull();
        expect(db.getJob('job-mig')?.status).toBe('completed');

        db.updateJob('job-mig', { status: 'analyzing' });
        expect(db.cancelJobIfActive('job-mig')?.status).toBe('cancelled');

        // Pagination helpers
        db.createJob({
          id: 'job-mig-2',
          title: 'Second',
          topic: '',
          voiceMode: 'native_host',
          autoRun: false,
          trimStartSec: 0,
          trimEndSec: 5,
          anchorStrategy: 'faithful_bg',
          refAudioText: '',
          models: defaultModels,
          workDir: dir,
        });
        expect(db.countJobs()).toBe(2);
        expect(db.listJobs(1, 0)).toHaveLength(1);
        expect(db.listJobs(1, 1)).toHaveLength(1);
        expect(db.listJobs(1, 2)).toHaveLength(0);
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('[Batch4] breaks timestamp ties deterministically by id for listJobs, listAssets, and getAssetByRole', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wb-db-order-'));
    const dbPath = join(dir, 'order.db');
    const db = new WorkbenchDb(dbPath);
    try {
      for (const id of ['job-a', 'job-b']) {
        db.createJob({
          id,
          title: id,
          topic: '',
          voiceMode: 'native_host',
          autoRun: false,
          trimStartSec: 0,
          trimEndSec: 5,
          anchorStrategy: 'faithful_bg',
          refAudioText: '',
          models: defaultModels,
          workDir: dir,
        });
      }
      db.upsertAsset({
        id: 'clip-a',
        jobId: 'job-a',
        role: 'generated_clip',
        filename: 'a.mp4',
        relPath: 'clips/a.mp4',
        mime: 'video/mp4',
        sizeBytes: 10,
      });
      db.upsertAsset({
        id: 'clip-b',
        jobId: 'job-a',
        role: 'generated_clip',
        filename: 'b.mp4',
        relPath: 'clips/b.mp4',
        mime: 'video/mp4',
        sizeBytes: 12,
      });

      const req = createRequire(import.meta.url);
      const { DatabaseSync } = req('node:sqlite') as typeof import('node:sqlite');
      const rawDb = new DatabaseSync(dbPath);
      rawDb.prepare("UPDATE jobs SET updated_at = '2026-01-01T00:00:00.000Z'").run();
      rawDb.prepare("UPDATE job_assets SET created_at = '2026-01-01T00:00:00.000Z'").run();
      rawDb.close();

      expect(db.listJobs(10, 0).map((j) => j.id)).toEqual(['job-b', 'job-a']);
      expect(db.listJobs(1, 0).map((j) => j.id)).toEqual(['job-b']);
      expect(db.listJobs(1, 1).map((j) => j.id)).toEqual(['job-a']);
      expect(db.listAssets('job-a').map((a) => a.id)).toEqual(['clip-a', 'clip-b']);
      expect(db.getAssetByRole('job-a', 'generated_clip')?.id).toBe('clip-b');
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
