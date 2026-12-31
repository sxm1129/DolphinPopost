import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { JobRecord, PopostLinkAuthStatus, PopostLinkParseResult, WorkbenchPublicConfig } from '../../shared/types.ts';
import { ConfigStore } from '../config.ts';
import { WorkbenchDb } from '../db.ts';
import { JobEventHub } from '../event-hub.ts';
import { ReplicationPipeline } from '../pipeline.ts';
import {
  detectPopostLinkAuth,
  extractAndValidateSocialUrl,
  normalizePopostAuthEnv,
  scrubLinkSecrets,
} from '../popost-link.ts';
import { JobQueue } from '../queue.ts';
import { createRequestHandler } from '../router.ts';
import { StudioProcessPool } from '../studio-pool.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writeFakeLinkCli(repoRoot: string, opts: {
  mode: 'ok_video' | 'ok_cover_only' | 'leak_error' | 'symlink_video' | 'corrupt_video';
  secret: string;
  maasSecret: string;
  logPath: string;
  sampleVideoPath?: string;
}): string {
  const cliDir = join(repoRoot, 'skills/popost/dist');
  mkdirSync(cliDir, { recursive: true });
  const cliPath = join(cliDir, 'cli.js');
  const script = `
const fs = require('node:fs');
const path = require('node:path');
const argv = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(opts.logPath)}, JSON.stringify({
  argv,
  hasPopostKey: Boolean(process.env.POPOST_API_KEY),
  hasMaasKey: Boolean(process.env.MAAS_API_KEY),
  hasLlmKey: Boolean(process.env.POPOST_LLM_KEY),
}) + '\\n');
if (argv[0] === 'link' && argv[1] === 'quote') {
  console.log(JSON.stringify({
    ok: true,
    charged: false,
    linkParse: { creditsPerLink: 2, balance: 20, sufficient: true },
    next: 'ok',
  }));
  process.exit(0);
}
if (argv[0] === 'link' && argv[1] === 'parse') {
  const mode = ${JSON.stringify(opts.mode)};
  if (mode === 'leak_error') {
    console.error('upstream rejected Bearer ' + ${JSON.stringify(opts.secret)} + ' maas=' + ${JSON.stringify(opts.maasSecret)});
    console.log(JSON.stringify({ ok: false, code: 'LINK_PARSE_FAILED', error: 'bad key ' + ${JSON.stringify(opts.secret)} }));
    process.exit(1);
  }
  const outIdx = argv.indexOf('--out');
  const outDir = argv[outIdx + 1];
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'postbundle.json'), JSON.stringify({
    post: { title: '爆款标题示例', text: '三秒黄金开场卖点演示' },
  }));
  if (mode === 'ok_cover_only') {
    console.log(JSON.stringify({
      ok: true,
      task: { id: 'task-cover-1', status: 'succeeded', chargedCredits: 1 },
      videoMissing: { code: 'COVER_ONLY', error: 'cover only' },
      post: { platform: 'xiaohongshu', kind: 'video', title: '仅封面帖子', imageCount: 1 },
    }));
    process.exit(0);
  }
  if (mode === 'symlink_video') {
    const outside = path.join(path.dirname(outDir), 'outside-secret.mp4');
    fs.writeFileSync(outside, 'do-not-import');
    const sym = path.join(outDir, 'video.mp4');
    fs.symlinkSync(outside, sym);
    console.log(JSON.stringify({
      ok: true,
      task: { id: 'task-sym-1', status: 'succeeded', chargedCredits: 1 },
      video: sym,
      post: { platform: 'douyin', kind: 'video', title: '越界符号链接', imageCount: 0 },
    }));
    process.exit(0);
  }
  const videoPath = path.join(outDir, 'video.mp4');
  const sampleVideoPath = ${JSON.stringify(opts.sampleVideoPath ?? null)};
  if (mode === 'ok_video' && sampleVideoPath) {
    fs.copyFileSync(sampleVideoPath, videoPath);
  } else {
    fs.writeFileSync(videoPath, 'fake-downloaded-mp4-bytes');
  }
  console.log(JSON.stringify({
    ok: true,
    task: { id: 'task-vid-1', status: 'succeeded', chargedCredits: 2 },
    video: videoPath,
    bundle: path.join(outDir, 'postbundle.json'),
    post: { platform: 'douyin', kind: 'video', title: '爆款标题示例', imageCount: 1 },
  }));
  process.exit(0);
}
process.exit(2);
`;
  writeFileSync(cliPath, script, 'utf8');
  return cliPath;
}

describe('PR-C3 optional POPOST_API_KEY / popost auth link parse bridge', () => {
  it('detects env, device grant, credentials, and disconnected states without exposing secrets', () => {
    const root = mkdtempSync(join(tmpdir(), 'wb-popost-auth-'));
    dirs.push(root);
    const cliPath = join(root, 'cli.js');
    writeFileSync(cliPath, '');

    const envRes = detectPopostLinkAuth(
      { POPOST_API_KEY: 'pp_live_super_secret_12345', POPOST_BASE_URL: 'https://popost.ai/api/open/v1' },
      cliPath,
      root,
    );
    expect(envRes).toEqual({
      connected: true,
      source: 'env',
      baseOrigin: 'https://popost.ai',
      cliBuilt: true,
    });
    expect(JSON.stringify(envRes)).not.toContain('pp_live');

    const popostHome = join(root, '.popost-custom');
    const devDir = join(popostHome, 'connections/default');
    mkdirSync(devDir, { recursive: true });
    writeFileSync(
      join(devDir, 'terminal.json'),
      JSON.stringify({
        baseUrl: 'https://popost.ai/api/open/v1',
        privateKey: 'priv-key-secret-value',
        publicKey: 'pub-key-value',
        deviceCode: 'dev-code-secret-value',
      }),
    );
    const devRes = detectPopostLinkAuth({ POPOST_HOME: popostHome }, cliPath, root);
    expect(devRes).toEqual({
      connected: true,
      source: 'device',
      baseOrigin: 'https://popost.ai',
      cliBuilt: true,
    });
    expect(JSON.stringify(devRes)).not.toContain('priv-key');
    expect(JSON.stringify(devRes)).not.toContain('dev-code');

    // Symlink credentials.json must be ignored
    const credHome = join(root, '.popost-creds');
    mkdirSync(credHome, { recursive: true });
    const targetCreds = join(root, 'real-creds.json');
    writeFileSync(targetCreds, JSON.stringify({ apiKey: 'pp_cred_secret_67890' }));
    symlinkSync(targetCreds, join(credHome, 'credentials.json'));
    expect(detectPopostLinkAuth({ POPOST_HOME: credHome }, cliPath, root).connected).toBe(false);

    // Regular credentials.json succeeds without leaking key
    rmSync(join(credHome, 'credentials.json'));
    writeFileSync(join(credHome, 'credentials.json'), JSON.stringify({ apiKey: 'pp_cred_secret_67890', baseUrl: 'https://popost.ai/api/open/v1' }));
    const credRes = detectPopostLinkAuth({ POPOST_HOME: credHome }, cliPath, root);
    expect(credRes).toEqual({
      connected: true,
      source: 'credentials',
      baseOrigin: 'https://popost.ai',
      cliBuilt: true,
    });
    expect(JSON.stringify(credRes)).not.toContain('pp_cred');
    expect(detectPopostLinkAuth({ HOME: join(root, 'empty-home') }, cliPath, root)).toEqual({
      connected: false,
      source: 'none',
      baseOrigin: 'https://popost.ai',
      cliBuilt: true,
    });
  });

  it('validates social URLs against flag injection, SSRF, and scrubs secrets', () => {
    const xhs = extractAndValidateSocialUrl('79 复制打开小红书 https://www.xiaohongshu.com/explore/abc123?xsec_token=xyz，快来看看！');
    expect(xhs.ok).toBe(true);
    if (xhs.ok) expect(xhs.url).toBe('https://www.xiaohongshu.com/explore/abc123?xsec_token=xyz');

    for (const bad of [
      '',
      '--confirm',
      'file:///etc/passwd',
      'http://127.0.0.1:4320/api/config',
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.1/secret',
      'https://user:pass@example.com/post',
      'http://[::ffff:127.0.0.1]/x',
      'http://[::ffff:169.254.169.254]/latest/meta-data/',
      'http://localhost.:4320/api/config',
      'http://foo.localhost/',
      'http://[::127.0.0.1]/',
      'http://[::ffff:0:127.0.0.1]/',
      'http://[64:ff9b::127.0.0.1]/',
    ]) {
      expect(extractAndValidateSocialUrl(bad).ok).toBe(false);
    }

    const norm = normalizePopostAuthEnv({ POPOST_HOME: '.popost-rel' }, '/tmp/base-dir');
    expect(norm.POPOST_HOME).toBe('/tmp/base-dir/.popost-rel');

    const scrubbed = scrubLinkSecrets('err my-secret-token Bearer abcdefgh12345 sk-testsecret999', ['my-secret-token']);
    expect(scrubbed).not.toContain('my-secret-token');
    expect(scrubbed).not.toContain('abcdefgh12345');
    expect(scrubbed).not.toContain('sk-testsecret999');
  });

  it('handles disconnected 409, quote, confirmed video import, cover-only fallback, symlink rejection, and secret scrubbing over HTTP', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wb-popost-http-'));
    dirs.push(root);
    const repoRoot = join(root, 'repo');
    const logPath = join(root, 'cli.jsonl');
    const secret = 'pp_live_never_leak_99999';
    const maasSecret = 'sk-maas-never-leak-88888';

    // 1. Disconnected server
    const offStore = new ConfigStore({ workbenchHome: join(root, 'off'), repoRoot, env: { HOME: join(root, 'off-home'), POPOST_FFMPEG: 'no-ffmpeg-test' } });
    const offDb = new WorkbenchDb(':memory:');
    const offHub = new JobEventHub();
    const offServer = createServer(createRequestHandler({
      db: offDb,
      configStore: offStore,
      hub: offHub,
      pipeline: new ReplicationPipeline({ db: offDb, configStore: offStore, hub: offHub }),
      queue: new JobQueue(1),
      studioPool: new StudioProcessPool(60_000, 5000),
    }));
    try {
      await new Promise<void>((resolve) => offServer.listen(0, '127.0.0.1', resolve));
      const base = `http://127.0.0.1:${(offServer.address() as AddressInfo).port}`;
      const status = (await (await fetch(`${base}/api/popost-link/status`)).json()) as PopostLinkAuthStatus;
      expect(status.connected).toBe(false);
      const quoteRes = await fetch(`${base}/api/popost-link/quote`, { method: 'POST' });
      expect(quoteRes.status).toBe(409);
      const created = (await (await fetch(`${base}/api/jobs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json()) as { job: JobRecord };
      const impRes = await fetch(`${base}/api/jobs/${created.job.id}/import-link`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: 'https://www.douyin.com/video/1', confirm: true, maxCredits: 5 }),
      });
      expect(impRes.status).toBe(409);
    } finally {
      offHub.close();
      offServer.closeAllConnections();
      await new Promise<void>((resolve) => offServer.close(() => resolve()));
      offDb.close();
    }

    // 2. Connected server (ok_video)
    const sampleVideoPath = join(root, 'sample-valid.mp4');
    execFileSync('ffmpeg', [
      '-y', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'color=c=black:s=64x64:d=0.5:r=10',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      sampleVideoPath,
    ]);
    const runConnected = async (mode: 'ok_video' | 'ok_cover_only' | 'leak_error' | 'symlink_video' | 'corrupt_video') => {
      const subRoot = join(root, mode);
      mkdirSync(subRoot, { recursive: true });
      const subRepo = join(subRoot, 'repo');
      writeFakeLinkCli(subRepo, { mode, secret, maasSecret, logPath, sampleVideoPath });
      const store = new ConfigStore({
        workbenchHome: join(subRoot, 'wb'),
        repoRoot: subRepo,
        env: {
          HOME: join(subRoot, 'home'),
          POPOST_API_KEY: secret,
          POPOST_BASE_URL: 'https://popost.ai/api/open/v1',
          MAAS_API_KEY: maasSecret,
          POPOST_LLM_KEY: maasSecret,
          POPOST_FFMPEG: 'ffmpeg',
        },
      });
      const db = new WorkbenchDb(':memory:');
      const hub = new JobEventHub();
      const server = createServer(createRequestHandler({
        db,
        configStore: store,
        hub,
        pipeline: new ReplicationPipeline({ db, configStore: store, hub }),
        queue: new JobQueue(1),
        studioPool: new StudioProcessPool(60_000, 5000),
      }));
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const close = async () => {
        hub.close();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        db.close();
      };
      return { base, db, close };
    };

    const okH = await runConnected('ok_video');
    try {
      const cfgRaw = await (await fetch(`${okH.base}/api/config`)).text();
      expect(cfgRaw).not.toContain(secret);
      const cfg = JSON.parse(cfgRaw) as WorkbenchPublicConfig;
      expect(cfg.popostLink).toMatchObject({ connected: true, source: 'env', baseOrigin: 'https://popost.ai', cliBuilt: true });

      const qRes = await fetch(`${okH.base}/api/popost-link/quote`, { method: 'POST' });
      expect(qRes.status).toBe(200);
      const qJson = (await qRes.json()) as { ok: boolean; charged: boolean; linkParse: { creditsPerLink: number } };
      expect(qJson.ok).toBe(true);
      expect(qJson.charged).toBe(false);
      expect(qJson.linkParse.creditsPerLink).toBe(2);

      const created = (await (await fetch(`${okH.base}/api/jobs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json()) as { job: JobRecord };
      // Requires confirm: true + maxCredits
      const unconfirmed = await fetch(`${okH.base}/api/jobs/${created.job.id}/import-link`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: 'https://www.douyin.com/video/12345', confirm: false, maxCredits: 5 }),
      });
      expect(unconfirmed.status).toBe(400);

      const impRes = await fetch(`${okH.base}/api/jobs/${created.job.id}/import-link`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: 'https://www.douyin.com/video/12345', confirm: true, maxCredits: 5 }),
      });
      expect(impRes.status).toBe(200);
      const rawImp = await impRes.text();
      expect(rawImp).not.toContain(secret);
      const imp = JSON.parse(rawImp) as PopostLinkParseResult;
      expect(imp.hasVideo).toBe(true);
      expect(imp.platform).toBe('douyin');
      expect(imp.asset?.role).toBe('ref_video');
      expect(imp.job?.topic).toContain('爆款标题示例');
      expect(imp.chargedCredits).toBe(2);

      // Verify CLI env received POPOST_API_KEY and stripped BYOK secrets
      const logged = readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { hasPopostKey: boolean; hasMaasKey: boolean; hasLlmKey: boolean });
      expect(logged.every((r) => r.hasPopostKey && !r.hasMaasKey && !r.hasLlmKey)).toBe(true);
    } finally {
      await okH.close();
    }

    const covH = await runConnected('ok_cover_only');
    try {
      const created = (await (await fetch(`${covH.base}/api/jobs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json()) as { job: JobRecord };
      const imp = (await (await fetch(`${covH.base}/api/jobs/${created.job.id}/import-link`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: 'https://www.xiaohongshu.com/explore/abc', confirm: true, maxCredits: 5 }),
      })).json()) as PopostLinkParseResult;
      expect(imp.hasVideo).toBe(false);
      expect(imp.warning).toContain('COVER_ONLY');
      expect(imp.suggestedTopic).toContain('爆款标题示例');
    } finally {
      await covH.close();
    }

    const symH = await runConnected('symlink_video');
    try {
      const created = (await (await fetch(`${symH.base}/api/jobs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json()) as { job: JobRecord };
      const imp = (await (await fetch(`${symH.base}/api/jobs/${created.job.id}/import-link`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: 'https://www.douyin.com/video/sym', confirm: true, maxCredits: 5 }),
      })).json()) as PopostLinkParseResult;
      expect(imp.hasVideo).toBe(false);
      expect(symH.db.getAssetByRole(created.job.id, 'ref_video')).toBeNull();
    } finally {
      await symH.close();
    }

    const badH = await runConnected('corrupt_video');
    try {
      const created = (await (await fetch(`${badH.base}/api/jobs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json()) as { job: JobRecord };
      const existingRefAbs = join(created.job.workDir, 'inputs/ref_video.mp4');
      mkdirSync(join(created.job.workDir, 'inputs'), { recursive: true });
      writeFileSync(existingRefAbs, 'original-valid-ref');
      badH.db.updateJob(created.job.id, {
        plan: {
          referenceDurationSec: 5,
          shotCount: 1,
          hasSplitScreen: false,
          beats: [],
          anchorPrompt: 'keep-me',
          shots: [{ id: 's1', kind: 'host_talk', seconds: 5, aspect: '9:16', prompt: 'p' }],
        },
      });
      const res = await fetch(`${badH.base}/api/jobs/${created.job.id}/import-link`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: 'https://www.douyin.com/video/corrupt', confirm: true, maxCredits: 5 }),
      });
      expect(res.status).toBe(400);
      expect(readFileSync(existingRefAbs, 'utf8')).toBe('original-valid-ref');
      expect(badH.db.getJob(created.job.id)?.plan?.anchorPrompt).toBe('keep-me');
    } finally {
      await badH.close();
    }

    const errH = await runConnected('leak_error');
    try {
      const created = (await (await fetch(`${errH.base}/api/jobs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json()) as { job: JobRecord };
      const res = await fetch(`${errH.base}/api/jobs/${created.job.id}/import-link`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: 'https://www.douyin.com/video/fail', confirm: true, maxCredits: 5 }),
      });
      expect(res.status).toBe(502);
      const raw = await res.text();
      expect(raw).not.toContain(secret);
      expect(raw).not.toContain(maasSecret);
    } finally {
      await errH.close();
    }
  });
});
