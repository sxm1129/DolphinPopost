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

  it('enforces Node.js >= 22.5.0 for built-in node:sqlite', () => {
    expect(() => assertSupportedNodeVersion('20.19.0')).toThrow(/22\.5\.0/);
    expect(() => assertSupportedNodeVersion('22.4.9')).toThrow(/22\.5\.0/);
    expect(() => assertSupportedNodeVersion('22.5.0')).not.toThrow();
    expect(() => assertSupportedNodeVersion('26.15.0')).not.toThrow();
  });
});
