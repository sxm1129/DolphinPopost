import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createRecipeForPreset } from '../../shared/recipe.ts';
import type { DraftExportResult, DraftTargetInfo, JobRecord } from '../../shared/types.ts';
import { ConfigStore } from '../config.ts';
import { WorkbenchDb } from '../db.ts';
import { JobEventHub } from '../event-hub.ts';
import { ReplicationPipeline } from '../pipeline.ts';
import { JobQueue } from '../queue.ts';
import { createRequestHandler } from '../router.ts';
import { StudioProcessPool } from '../studio-pool.ts';

const REQ_UUID = '11111111-2222-4333-8444-555555555555';
const ALT_UUID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

interface Harness {
  dir: string;
  draftRoot: string;
  server: Server;
  baseUrl: string;
  db: WorkbenchDb;
  queue: JobQueue;
  cliLogPath: string;
  secretKey: string;
}

const harnesses: Harness[] = [];

async function startHarness(opts: { cliBuilt?: boolean; cliMode?: 'ok' | 'exit2' | 'exit1' | 'spoof_dir' | 'mismatch_receipt' } = {}): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), 'wb-draft-export-'));
  const repoRoot = join(dir, 'fake-repo');
  const draftRoot = join(dir, 'drafts-root');
  const cliLogPath = join(dir, 'cli-invocations.jsonl');
  const secretKey = 'sk-draft-secret-token-9999';
  mkdirSync(join(repoRoot, 'skills/popost/dist'), { recursive: true });
  mkdirSync(draftRoot, { recursive: true });

  if (opts.cliBuilt !== false) {
    const cliMode = opts.cliMode ?? 'ok';
    const script = `
const fs = require('node:fs');
const path = require('node:path');
const argv = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(cliLogPath)}, JSON.stringify({
  argv,
  hasMaasKey: Boolean(process.env.MAAS_API_KEY),
  hasPopostKey: Boolean(process.env.POPOST_API_KEY),
  hasBaseUrl: Boolean(process.env.POPOST_BASE_URL),
  hasLlmKey: Boolean(process.env.POPOST_LLM_KEY),
  popostHome: process.env.POPOST_HOME || null,
}) + '\\n');
if (argv.slice(0, 3).join(' ') === 'video draft targets') {
  console.log(JSON.stringify({
    ok: true,
    applications: [
      { target: 'jianying', label: '剪映专业版', supported: true, usable: true, running: false, root: ${JSON.stringify(draftRoot)} },
      { target: 'capcut', label: 'CapCut', supported: true, usable: false, running: false },
    ],
  }));
  process.exit(0);
}
if (argv.slice(0, 3).join(' ') === 'video draft export') {
  const mode = ${JSON.stringify(cliMode)};
  if (mode === 'exit2') {
    console.log(JSON.stringify({ ok: false, error: 'Editor missing ' + ${JSON.stringify(secretKey)} }));
    process.exit(2);
  }
  if (mode === 'exit1') {
    console.error('boom ' + ${JSON.stringify(secretKey)});
    process.exit(1);
  }
  const target = argv[argv.indexOf('--target') + 1];
  const reqId = argv[argv.indexOf('--request-id') + 1];
  const hasOpen = argv.includes('--open');
  const root = ${JSON.stringify(draftRoot)};
  const directory = mode === 'spoof_dir' ? path.join(${JSON.stringify(dir)}, 'outside-draft') : path.join(root, 'Popost-' + reqId.toLowerCase());
  fs.mkdirSync(directory, { recursive: true });
  const receipt = {
    version: 1,
    receiptId: mode === 'mismatch_receipt' ? '99999999-9999-4999-8999-999999999999' : reqId.toLowerCase(),
    target: mode === 'mismatch_receipt' ? 'capcut' : target,
    directory,
    root,
    name: 'Popost · demo',
    sourceHash: 'abc123',
    clips: 2,
    audio: 1,
    captions: 3,
  };
  if (mode !== 'spoof_dir') {
    fs.writeFileSync(path.join(directory, '.popost-export.json'), JSON.stringify(receipt));
  }
  console.log(JSON.stringify({
    ok: true,
    ...receipt,
    productLabel: target === 'jianying' ? '剪映专业版' : 'CapCut',
    productRunning: false,
    canOpen: true,
    ...(hasOpen ? { open: { ok: true, restarted: false } } : {}),
  }));
  process.exit(0);
}
process.exit(2);
`;
    writeFileSync(join(repoRoot, 'skills/popost/dist/cli.js'), script, 'utf8');
  }

  const configStore = new ConfigStore({
    workbenchHome: dir,
    repoRoot,
    env: {
      HOME: dir,
      MAAS_BASE_URL: 'https://maas.example',
      MAAS_API_KEY: secretKey,
      POPOST_API_KEY: 'pp-secret-123',
      POPOST_BASE_URL: 'https://popost.example',
      POPOST_LLM_KEY: 'llm-secret-123',
      POPOST_FFMPEG: 'ffmpeg',
    },
  });
  const db = new WorkbenchDb(':memory:');
  const hub = new JobEventHub();
  const queue = new JobQueue(1);
  const studioPool = new StudioProcessPool(60_000, 5_000);
  const pipeline = new ReplicationPipeline({ db, configStore, hub });
  const server = createServer(createRequestHandler({ db, configStore, hub, queue, pipeline, studioPool }));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const h: Harness = {
    dir,
    draftRoot,
    server,
    baseUrl: `http://127.0.0.1:${port}`,
    db,
    queue,
    cliLogPath,
    secretKey,
  };
  harnesses.push(h);
  return h;
}

function seedJobWithProject(h: Harness, opts: {
  id?: string;
  includeVoiceInProject?: boolean;
  symlinkVoice?: boolean;
  withSeparatedBgm?: boolean;
  withCta?: boolean;
} = {}): JobRecord {
  const id = opts.id ?? 'job-draft-1';
  const workDir = join(h.dir, 'jobs', id);
  mkdirSync(join(workDir, 'project/assets'), { recursive: true });
  mkdirSync(join(workDir, 'project/out'), { recursive: true });
  mkdirSync(join(workDir, 'inputs'), { recursive: true });
  const recipe = opts.withSeparatedBgm || opts.withCta ? createRecipeForPreset('overseas_dub') : undefined;
  if (recipe && !opts.withSeparatedBgm) recipe.audioMix.mode = 'keep_original';
  if (recipe && opts.withCta) {
    recipe.captionErase.endCardCta = { enabled: true, title: '点击立即购买', subtitle: '限时优惠', durationSec: 2 };
  }
  const materials = opts.includeVoiceInProject
    ? [{ id: 'voice', kind: 'audio', file: 'assets/voice.m4a' }]
    : [];
  const videoJson = JSON.stringify({
    version: 1,
    canvas: { width: 720, height: 1280, fps: 30 },
    materials,
    segments: [{ id: 's1', frames: 30, base: { color: '#000000' } }],
    tracks: [],
  });
  writeFileSync(join(workDir, 'project/video.json'), videoJson);
  writeFileSync(join(workDir, 'project/out/final.mp4'), 'ORIGINAL_FINAL_MP4');

  const job = h.db.createJob({
    id,
    title: 'Draft Export Test',
    topic: 'test',
    voiceMode: 'clone_narration',
    autoRun: false,
    trimStartSec: 0,
    trimEndSec: 5,
    anchorStrategy: 'source_edit',
    editTarget: 'person',
    ...(recipe ? { recipe } : {}),
    refAudioText: '',
    models: { llm: '', image: '', video: '', videoResolution: '720P', tts: '' },
    workDir,
  });

  if (opts.symlinkVoice) {
    const outside = join(h.dir, 'outside-secret.m4a');
    writeFileSync(outside, 'OUTSIDE_VOICE');
    symlinkSync(outside, join(workDir, 'project/assets/voice.m4a'));
  } else {
    writeFileSync(join(workDir, 'project/assets/voice.m4a'), 'VOICE_DATA');
  }
  h.db.upsertAsset({
    id: 'vt-' + id,
    jobId: id,
    role: 'voice_track',
    filename: 'voice.m4a',
    relPath: 'project/assets/voice.m4a',
    mime: 'audio/mp4',
    sizeBytes: 10,
  });
  if (opts.withSeparatedBgm) {
    writeFileSync(join(workDir, 'inputs/bgm.wav'), 'BGM_WAV_DATA');
  }
  if (opts.withCta) {
    h.db.updateJob(id, {
      result: {
        outputMp4Url: `/api/jobs/${id}/files/project/out/final.mp4`,
        ctaTailSec: 2,
        audioMixReport: { engine: 'local_demucs', bgmGainDb: -10, duckApplied: true },
      },
    });
  }
  return h.db.getJob(id) ?? job;
}

afterEach(async () => {
  while (harnesses.length) {
    const h = harnesses.pop()!;
    h.server.closeAllConnections();
    await new Promise<void>((resolve) => h.server.close(() => resolve()));
    h.db.close();
    rmSync(h.dir, { recursive: true, force: true });
  }
});

describe('workbench direct draft export routes', () => {
  it('lists draft targets, validates jobId, and strips secrets from CLI env', async () => {
    const h = await startHarness();
    const job = seedJobWithProject(h);

    const badJob = await fetch(`${h.baseUrl}/api/jobs/bad..id/draft-targets`);
    expect(badJob.status).toBe(400);

    const missingJob = await fetch(`${h.baseUrl}/api/jobs/nonexistent-job/draft-targets`);
    expect(missingJob.status).toBe(404);

    const res = await fetch(`${h.baseUrl}/api/jobs/${job.id}/draft-targets`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { applications: DraftTargetInfo[] };
    expect(body.applications).toHaveLength(2);
    expect(body.applications[0]?.usable).toBe(true);

    const logLine = JSON.parse(readFileSync(h.cliLogPath, 'utf8').trim()) as Record<string, unknown>;
    expect(logLine.hasMaasKey).toBe(false);
    expect(logLine.hasPopostKey).toBe(false);
    expect(logLine.hasBaseUrl).toBe(false);
    expect(logLine.hasLlmKey).toBe(false);
  });

  it('validates target, requestId, open flag, and missing video.json / cliPath', async () => {
    const h = await startHarness();
    const job = seedJobWithProject(h);
    const post = (payload: Record<string, unknown>) =>
      fetch(`${h.baseUrl}/api/jobs/${job.id}/draft-export`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });

    expect((await fetch(`${h.baseUrl}/api/jobs/bad%20id/draft-export`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ target: 'jianying', requestId: REQ_UUID }) })).status).toBe(400);
    expect((await post({ target: 'fcpx', requestId: REQ_UUID })).status).toBe(400);
    expect((await post({ target: 'jianying', requestId: 'not-a-uuid' })).status).toBe(400);
    expect((await post({ target: 'jianying', requestId: REQ_UUID, open: 'yes' })).status).toBe(400);

    rmSync(join(job.workDir, 'project/video.json'));
    expect((await post({ target: 'jianying', requestId: REQ_UUID })).status).toBe(400);

    const noCli = await startHarness({ cliBuilt: false });
    const noCliJob = seedJobWithProject(noCli);
    expect((await fetch(`${noCli.baseUrl}/api/jobs/${noCliJob.id}/draft-targets`)).status).toBe(400);
  });

  it('exports draft with companion media and README without mutating original video.json or final.mp4', async () => {
    const h = await startHarness();
    const job = seedJobWithProject(h, { includeVoiceInProject: true, withSeparatedBgm: true, withCta: true });
    const videoBefore = readFileSync(join(job.workDir, 'project/video.json'), 'utf8');
    const finalBefore = readFileSync(join(job.workDir, 'project/out/final.mp4'), 'utf8');

    const res = await fetch(`${h.baseUrl}/api/jobs/${job.id}/draft-export`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ target: 'jianying', requestId: REQ_UUID, open: true }),
    });
    expect(res.status).toBe(200);
    const data = (await res.json()) as DraftExportResult;
    expect(data.receiptId).toBe(REQ_UUID);
    expect(data.open).toEqual({ ok: true, restarted: false });
    expect(data.companions?.manifestRelPath).toBe('extras/popost-companions.json');
    expect(data.companions?.items.find((i) => i.kind === 'voice_track')?.includedInDraft).toBe(true);
    expect(data.companions?.items.find((i) => i.kind === 'separated_bgm')?.copiedRelPath).toBe('extras/separated-bgm.wav');
    expect(data.companions?.items.find((i) => i.kind === 'end_card_cta')?.note).toContain('点击立即购买');

    expect(readFileSync(join(data.directory, 'extras/voice-track.m4a'), 'utf8')).toBe('VOICE_DATA');
    expect(readFileSync(join(data.directory, 'extras/separated-bgm.wav'), 'utf8')).toBe('BGM_WAV_DATA');
    expect(readFileSync(join(data.directory, 'extras/README-popost.txt'), 'utf8')).toContain('final.mp4');
    expect(readFileSync(join(job.workDir, 'project/video.json'), 'utf8')).toBe(videoBefore);
    expect(readFileSync(join(job.workDir, 'project/out/final.mp4'), 'utf8')).toBe(finalBefore);

    const logLine = JSON.parse(readFileSync(h.cliLogPath, 'utf8').trim()) as { argv: string[]; hasMaasKey: boolean };
    expect(logLine.hasMaasKey).toBe(false);
    expect(logLine.argv).toEqual([
      'video',
      'draft',
      'export',
      join(job.workDir, 'project'),
      '--target',
      'jianying',
      '--request-id',
      REQ_UUID,
      '--open',
    ]);
  });

  it('refuses symlinked companion media and spoofed CLI draft directories outside root', async () => {
    const h = await startHarness();
    const job = seedJobWithProject(h, { symlinkVoice: true });
    const res = await fetch(`${h.baseUrl}/api/jobs/${job.id}/draft-export`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ target: 'capcut', requestId: ALT_UUID }),
    });
    expect(res.status).toBe(200);
    const data = (await res.json()) as DraftExportResult;
    expect(existsSync(join(data.directory, 'extras/voice-track.m4a'))).toBe(false);

    const spoof = await startHarness({ cliMode: 'spoof_dir' });
    const spoofJob = seedJobWithProject(spoof, { withCta: true });
    const spoofRes = await fetch(`${spoof.baseUrl}/api/jobs/${spoofJob.id}/draft-export`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ target: 'jianying', requestId: REQ_UUID }),
    });
    expect(spoofRes.status).toBe(200);
    expect(existsSync(join(spoof.dir, 'outside-draft/extras'))).toBe(false);
  });

  it('maps CLI exit codes 2 and 1 to 400 and 500 while redacting secrets', async () => {
    const h2 = await startHarness({ cliMode: 'exit2' });
    const j2 = seedJobWithProject(h2);
    const r2 = await fetch(`${h2.baseUrl}/api/jobs/${j2.id}/draft-export`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ target: 'jianying', requestId: REQ_UUID }),
    });
    expect(r2.status).toBe(400);
    const body2 = (await r2.json()) as { error: string };
    expect(body2.error).not.toContain(h2.secretKey);

    const h1 = await startHarness({ cliMode: 'exit1' });
    const j1 = seedJobWithProject(h1);
    const r1 = await fetch(`${h1.baseUrl}/api/jobs/${j1.id}/draft-export`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ target: 'jianying', requestId: REQ_UUID }),
    });
    expect(r1.status).toBe(500);
    const body1 = (await r1.json()) as { error: string };
    expect(body1.error).not.toContain(h1.secretKey);
  });

  it('rejects mismatched CLI receiptId/target, symlinked video.json, and stale inputs/bgm.wav on non-separation modes', async () => {
    const mis = await startHarness({ cliMode: 'mismatch_receipt' });
    const misJob = seedJobWithProject(mis);
    const misRes = await fetch(`${mis.baseUrl}/api/jobs/${misJob.id}/draft-export`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ target: 'jianying', requestId: REQ_UUID }),
    });
    expect(misRes.status).toBe(500);

    const h = await startHarness();
    const narrationOnly = seedJobWithProject(h, { id: 'job-narration-only', withSeparatedBgm: true });
    const r = createRecipeForPreset('overseas_dub');
    r.audioMix.mode = 'full_narration_replace';
    delete r.audioMix.customBgmAssetId;
    h.db.updateJob(narrationOnly.id, { recipe: r });
    const narRes = await fetch(`${h.baseUrl}/api/jobs/${narrationOnly.id}/draft-export`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ target: 'jianying', requestId: REQ_UUID }),
    });
    expect(narRes.status).toBe(200);
    const narBody = (await narRes.json()) as DraftExportResult;
    expect(narBody.companions?.items.some((i) => i.kind === 'separated_bgm')).toBe(false);
    expect(existsSync(join(narBody.directory, 'extras/separated-bgm.wav'))).toBe(false);

    // Symlinked video.json is rejected before invoking CLI.
    const symJob = seedJobWithProject(h, { id: 'job-sym-vj' });
    const outsideJson = join(h.dir, 'outside-video.json');
    writeFileSync(outsideJson, readFileSync(join(symJob.workDir, 'project/video.json'), 'utf8'));
    rmSync(join(symJob.workDir, 'project/video.json'));
    symlinkSync(outsideJson, join(symJob.workDir, 'project/video.json'));
    const symRes = await fetch(`${h.baseUrl}/api/jobs/${symJob.id}/draft-export`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ target: 'jianying', requestId: ALT_UUID }),
    });
    expect(symRes.status).toBe(400);
  });
});
