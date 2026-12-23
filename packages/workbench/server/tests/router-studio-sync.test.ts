import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { JobRecord } from '../../shared/types.ts';
import { ConfigStore } from '../config.ts';
import { WorkbenchDb } from '../db.ts';
import { JobEventHub } from '../event-hub.ts';
import { ReplicationPipeline } from '../pipeline.ts';
import { JobQueue } from '../queue.ts';
import { createRequestHandler } from '../router.ts';
import { StudioProcessPool } from '../studio-pool.ts';

it('protects unsynced Studio edits made after and during an export, then accepts a fresh snapshot', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-studio-sync-'));
  const configStore = new ConfigStore({ workbenchHome: dir, env: { HOME: dir, POPOST_FFMPEG: 'no-ffmpeg-test' } });
  const db = new WorkbenchDb(':memory:');
  const hub = new JobEventHub();
  const server = createServer(createRequestHandler({
    db, configStore, hub, pipeline: new ReplicationPipeline({ db, configStore, hub }),
    queue: new JobQueue(1), studioPool: new StudioProcessPool(60_000, 5000),
  }));
  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const jobs = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/jobs`;
    const created = await fetch(jobs, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    });
    expect(created.status).toBe(201);
    const { job } = await created.json() as { job: JobRecord };
    const url = `${jobs}/${job.id}`;
    const project = join(job.workDir, 'project');
    const final = join(project, 'out/final.mp4');
    const video = join(project, 'video.json');
    const file = join(project, '.studio/exports/edit.mp4');
    const marker = join(project, '.studio/last-export.json');
    mkdirSync(join(project, 'out'), { recursive: true });
    mkdirSync(join(project, '.studio/exports'), { recursive: true });
    writeFileSync(final, 'original');
    writeFileSync(video, '{ "draft": "B" }');
    writeFileSync(file, 'export A');
    const time = Date.now() / 1000 - 20;
    utimesSync(final, time, time);
    utimesSync(file, time + 5, time + 5);
    utimesSync(video, time + 10, time + 10);
    const status = async () => {
      const res = await fetch(url);
      expect(res.status).toBe(200);
      const { job: current } = await res.json() as { job: JobRecord };
      return current.result ?? {};
    };
    const sync = () => fetch(url + '/studio/sync', { method: 'POST' });
    const protectDraft = async () => {
      const result = await status();
      expect(result.studioModifiedAt).toBeTruthy();
      expect(result.studioExportAvailable).toBeFalsy();
      expect((await sync()).status).toBe(409);
      expect(readFileSync(final, 'utf8')).toBe('original');
      expect(db.getAssetByRole(job.id, 'final_mp4')).toBeNull();
      expect((await status()).studioModifiedAt).toBeTruthy();
    };
    await protectDraft();

    const recordExport = (draft: string) => writeFileSync(marker, JSON.stringify({
      state: 'done', file, sourceHash: createHash('sha256').update(JSON.stringify({ draft })).digest('hex'),
    }));
    utimesSync(file, time + 15, time + 15);
    writeFileSync(marker, JSON.stringify({ file: join(project, 'other.mp4'), sourceHash: 'unrelated' }));
    expect((await status()).studioExportAvailable).toBe(true);
    recordExport('A');
    await protectDraft();

    writeFileSync(file, 'export B');
    recordExport('B');
    expect((await status()).studioExportAvailable).toBe(true);
    expect((await sync()).status).toBe(200);
    expect(readFileSync(final, 'utf8')).toBe('export B');
    expect((await status()).studioModifiedAt).toBeUndefined();
  } finally {
    hub.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
