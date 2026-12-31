import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WorkbenchDb } from '../db.ts';
import { sha256File } from '../file-hash.ts';
import { deriveJobFromOutput, JobRelayError } from '../job-relay.ts';

const dirs: string[] = [];
const dbs: WorkbenchDb[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const db of dbs.splice(0)) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('S11 job-relay: deriveJobFromOutput', () => {
  it('copies completed final.mp4 as child ref_video without mutating parent job or outputs', () => {
    const root = mkdtempSync(join(tmpdir(), 'wb-relay-'));
    dirs.push(root);
    const db = new WorkbenchDb(join(root, 'workbench.db'));
    dbs.push(db);
    const jobsDir = join(root, 'jobs');
    const parentWorkDir = join(jobsDir, 'parent-1');
    mkdirSync(join(parentWorkDir, 'project/out'), { recursive: true });
    const finalAbs = join(parentWorkDir, 'project/out/final.mp4');
    writeFileSync(finalAbs, 'fake-mp4-bytes-for-relay-check');
    const expectedHash = sha256File(finalAbs);

    const parent = db.createJob({
      id: 'parent-1',
      title: '首轮换人',
      topic: '礼盒测试',
      voiceMode: 'native_host',
      autoRun: false,
      trimStartSec: 0,
      trimEndSec: 8,
      anchorStrategy: 'source_edit',
      editTarget: 'person',
      refAudioText: '',
      models: { llm: 'm-llm', image: 'm-img', video: 'm-vid', videoResolution: '720P', tts: 'm-tts' },
      workDir: parentWorkDir,
    });
    db.updateJob(parent.id, {
      refVideoDurationSec: 8,
      status: 'completed',
      stage: 'done',
      result: { outputMp4Url: '/api/jobs/parent-1/files/project/out/final.mp4', durationSec: 8.0 },
    });

    const parentHydrated = db.getJob(parent.id)!;
    const { job: child, sourceSha256 } = deriveJobFromOutput({
      parentJob: parentHydrated,
      db,
      jobsDir,
      preset: 'overseas_dub',
    });

    expect(child.id).not.toBe(parent.id);
    expect(child.status).toBe('draft');
    expect(child.voiceMode).toBe('clone_narration');
    expect(child.recipe?.preset).toBe('overseas_dub');
    expect(child.title).toContain('继续换声擦字幕');
    expect(child.models.video).toBe('m-vid');
    expect(sourceSha256).toBe(expectedHash);

    const childRef = child.assets?.find((a) => a.role === 'ref_video');
    expect(childRef).toBeTruthy();
    const childVideoAbs = join(child.workDir, childRef!.relPath);
    expect(existsSync(childVideoAbs)).toBe(true);
    expect(sha256File(childVideoAbs)).toBe(expectedHash);

    // Parent job remains untouched
    const parentAfter = db.getJob(parent.id)!;
    expect(parentAfter.status).toBe('completed');
    expect(readFileSync(finalAbs, 'utf8')).toBe('fake-mp4-bytes-for-relay-check');
  });

  it('allows up to 60s for source_edit relay and auto-sets joint_single_call on >15s portrait_and_product', () => {
    const root = mkdtempSync(join(tmpdir(), 'wb-relay-60s-'));
    dirs.push(root);
    const db = new WorkbenchDb(join(root, 'workbench.db'));
    dbs.push(db);
    const jobsDir = join(root, 'jobs');
    const parentWorkDir = join(jobsDir, 'parent-60s');
    mkdirSync(join(parentWorkDir, 'project/out'), { recursive: true });
    writeFileSync(join(parentWorkDir, 'project/out/final.mp4'), 'relay-60s-video');

    const parent = db.createJob({
      id: 'parent-60s',
      title: '长视频母版',
      topic: '换人换品',
      voiceMode: 'native_host',
      autoRun: false,
      trimStartSec: 0,
      trimEndSec: 28,
      anchorStrategy: 'faithful_bg',
      editTarget: 'auto',
      refAudioText: '',
      models: { llm: '', image: '', video: 'm-vid', videoResolution: '720P', tts: '' },
      workDir: parentWorkDir,
    });
    const setDuration = (sec: number) => {
      db.updateJob(parent.id, {
        refVideoDurationSec: sec,
        status: 'completed',
        stage: 'done',
        result: { outputMp4Url: '/api/jobs/parent-60s/files/project/out/final.mp4', durationSec: sec },
      });
      return db.getJob(parent.id)!;
    };

    // 28s single-layer source_edit keeps full 28s (no longer truncated to 15s)
    const { job: product28 } = deriveJobFromOutput({ parentJob: setDuration(28), db, jobsDir, preset: 'product_swap' });
    expect(product28.trimEndSec).toBe(28);
    expect(product28.recipe?.multiLayerStrategy).toBe('auto');

    // 28s portrait_and_product auto-switches to joint_single_call to avoid multi-window layered_mux fail-closed
    const { job: dual28 } = deriveJobFromOutput({ parentJob: setDuration(28), db, jobsDir, preset: 'portrait_and_product' });
    expect(dual28.trimEndSec).toBe(28);
    expect(dual28.recipe?.multiLayerStrategy).toBe('joint_single_call');

    // 15s boundary keeps default 'auto'; 15.01s triggers 'joint_single_call'
    const { job: dual15 } = deriveJobFromOutput({ parentJob: setDuration(15), db, jobsDir, preset: 'portrait_and_product' });
    expect(dual15.trimEndSec).toBe(15);
    expect(dual15.recipe?.multiLayerStrategy).toBe('auto');

    const { job: dual1501 } = deriveJobFromOutput({ parentJob: setDuration(15.01), db, jobsDir, preset: 'portrait_and_product' });
    expect(dual1501.trimEndSec).toBe(15.01);
    expect(dual1501.recipe?.multiLayerStrategy).toBe('joint_single_call');

    // >60s clamps trimEndSec to 60 and still sets joint_single_call on portrait_and_product
    const { job: dual75 } = deriveJobFromOutput({ parentJob: setDuration(75), db, jobsDir, preset: 'portrait_and_product' });
    expect(dual75.trimEndSec).toBe(60);
    expect(dual75.recipe?.multiLayerStrategy).toBe('joint_single_call');
  });

  it('rejects missing output (409), invalid presets (400), symlinks (409), <4s source_edit (409) and rolls back DB row', () => {
    const root = mkdtempSync(join(tmpdir(), 'wb-relay-err-'));
    dirs.push(root);
    const db = new WorkbenchDb(join(root, 'workbench.db'));
    dbs.push(db);
    const jobsDir = join(root, 'jobs');
    const workDir = join(jobsDir, 'parent-2');
    mkdirSync(join(workDir, 'project/out'), { recursive: true });
    const secretFile = join(root, 'secret.txt');
    writeFileSync(secretFile, 'do-not-copy');
    const parent = db.createJob({
      id: 'parent-2',
      title: 'draft job',
      topic: '',
      voiceMode: 'native_host',
      autoRun: false,
      trimStartSec: 0,
      trimEndSec: 6,
      anchorStrategy: 'source_edit',
      editTarget: 'person',
      refAudioText: '',
      models: { llm: '', image: '', video: '', videoResolution: '720P', tts: '' },
      workDir,
    });

    const expectStatus = (fn: () => unknown, status: number) => {
      try {
        fn();
        throw new Error(`Expected JobRelayError(${status})`);
      } catch (err) {
        expect(err).toBeInstanceOf(JobRelayError);
        expect((err as JobRelayError).status).toBe(status);
      }
    };

    expectStatus(() => deriveJobFromOutput({ parentJob: parent, db, jobsDir, preset: 'product_swap' }), 409);
    expectStatus(() => deriveJobFromOutput({ parentJob: parent, db, jobsDir, preset: 'unknown_preset' }), 400);

    // Symlink final.mp4 must be rejected
    const finalAbs = join(workDir, 'project/out/final.mp4');
    symlinkSync(secretFile, finalAbs);
    db.updateJob(parent.id, {
      status: 'completed',
      stage: 'done',
      result: { outputMp4Url: '/api/jobs/parent-2/files/project/out/final.mp4', durationSec: 6.0 },
    });
    expectStatus(() => deriveJobFromOutput({ parentJob: db.getJob(parent.id)!, db, jobsDir, preset: 'product_swap' }), 409);

    // Replace symlink with short (<4s) regular file -> source_edit preset rejected with 409
    rmSync(finalAbs);
    writeFileSync(finalAbs, 'short-video');
    db.updateJob(parent.id, {
      result: { outputMp4Url: '/api/jobs/parent-2/files/project/out/final.mp4', durationSec: 2.0 },
    });
    expectStatus(() => deriveJobFromOutput({ parentJob: db.getJob(parent.id)!, db, jobsDir, preset: 'product_swap' }), 409);

    // Partial write failure rolls back created DB row AND workDir
    db.updateJob(parent.id, {
      result: { outputMp4Url: '/api/jobs/parent-2/files/project/out/final.mp4', durationSec: 6.0 },
    });
    vi.spyOn(db, 'upsertAsset').mockImplementationOnce(() => {
      throw new Error('simulated sqlite failure');
    });
    expect(() => deriveJobFromOutput({ parentJob: db.getJob(parent.id)!, db, jobsDir, preset: 'product_swap' })).toThrow(
      /simulated sqlite failure/,
    );
    expect(db.listJobs(20, 0)).toHaveLength(1);
  });
});
