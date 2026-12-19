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
      expect(lstatSync(dbPath).mode & 0o777).toBe(0o600);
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
});
