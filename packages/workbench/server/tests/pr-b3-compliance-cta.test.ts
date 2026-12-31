import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createRecipeForPreset,
  hasStructuralRecipeChange,
  normalizeRecipe,
} from '../../shared/recipe.ts';
import {
  inferCanvasSize,
  resolveSafeArea,
  SAFE_AREA_PRESETS,
} from '../../shared/safe-area.ts';
import type { JobRecord } from '../../shared/types.ts';
import { applyAigcBadgeOverlay, escapeDrawtextPath, readConsentManifest, writeConsentManifest } from '../compliance.ts';
import { ConfigStore } from '../config.ts';
import { WorkbenchDb } from '../db.ts';
import { JobEventHub } from '../event-hub.ts';
import { ReplicationPipeline } from '../pipeline.ts';
import { JobQueue } from '../queue.ts';
import { RecipeValidationError, validateRecipeForJob } from '../replacement-slots.ts';
import { createRequestHandler } from '../router.ts';
import { StudioProcessPool } from '../studio-pool.ts';
import { appendWave2CtaPostQc } from '../wave2-stage-hooks.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function startTestServer() {
  const dir = mkdtempSync(join(tmpdir(), 'wb-pr-b3-'));
  dirs.push(dir);
  const configStore = new ConfigStore({
    workbenchHome: dir,
    env: { HOME: dir, POPOST_FFMPEG: 'no-ffmpeg-test' },
  });
  const db = new WorkbenchDb(':memory:');
  const hub = new JobEventHub();
  const pipeline = new ReplicationPipeline({ db, configStore, hub });
  const server = createServer(
    createRequestHandler({
      db,
      configStore,
      hub,
      pipeline,
      queue: new JobQueue(1),
      studioPool: new StudioProcessPool(60_000, 5000),
    }),
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const close = async () => {
    hub.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
  };
  return { dir, base, db, configStore, pipeline, close };
}

describe('PR-B3: safeArea parity & AIGC badge recipe config', () => {
  it('aligns generic safeArea with skills/popost/src/video/preview/shell/model.ts:90-94 and bounds all platform presets', () => {
    expect(resolveSafeArea({ width: 720, height: 1280 }, 'generic')).toEqual([0.06, 0.08, 0.82, 0.72]);
    expect(resolveSafeArea({ width: 1280, height: 720 }, 'generic')).toEqual([0.05, 0.05, 0.9, 0.9]);
    expect(resolveSafeArea({ width: 1080, height: 1080 }, 'generic')).toEqual([0.05, 0.05, 0.9, 0.9]);
    expect(resolveSafeArea({ width: 720, height: 1280 }, 'off')).toBeNull();

    expect(SAFE_AREA_PRESETS.map((p) => p.id)).toEqual(['generic', 'tiktok', 'reels', 'douyin', 'shorts']);
    for (const preset of SAFE_AREA_PRESETS) {
      for (const box of [preset.portrait, preset.landscape]) {
        const [x, y, w, h] = box;
        expect(x).toBeGreaterThanOrEqual(0);
        expect(y).toBeGreaterThanOrEqual(0);
        expect(w).toBeGreaterThan(0);
        expect(h).toBeGreaterThan(0);
        expect(x + w).toBeLessThanOrEqual(1.0001);
        expect(y + h).toBeLessThanOrEqual(1.0001);
      }
    }
    expect(inferCanvasSize({ aspect: '16:9' })).toEqual({ width: 16, height: 9 });
    expect(inferCanvasSize({ canvasWidth: 1080, canvasHeight: 1920, aspect: '16:9' })).toEqual({ width: 1080, height: 1920 });
  });

  it('round-trips aigcBadge without triggering structural recipe invalidation', () => {
    const base = createRecipeForPreset('viral_remake');
    const next = normalizeRecipe({
      ...base,
      aigcBadge: { enabled: true, label: 'AI\n生成内容', position: 'bottom_right' },
    })!;
    expect(next.aigcBadge).toEqual({ enabled: true, label: 'AI 生成内容', position: 'bottom_right' });
    expect(hasStructuralRecipeChange(base, next)).toBe(false);
    const fallback = normalizeRecipe({
      ...base,
      aigcBadge: { enabled: true, label: '   ', position: 'invalid' },
    })!;
    expect(fallback.aigcBadge).toEqual({ enabled: true, label: 'AI 生成', position: 'top_left' });
  });
});

describe('PR-B3: cta_image upload, validation, deletion & render linkage', () => {
  it('uploads cta_image, attaches endCardCta.imageAssetId, validates roles, detaches on delete, and links to CTA renderer', async () => {
    const ctx = await startTestServer();
    try {
      const created = await fetch(`${ctx.base}/api/jobs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ recipe: createRecipeForPreset('overseas_dub') }),
      });
      expect(created.status).toBe(201);
      const { job } = (await created.json()) as { job: JobRecord };

      const uploadRes = await fetch(
        `${ctx.base}/api/jobs/${job.id}/upload?role=cta_image&filename=brand-logo.png`,
        { method: 'POST', body: Buffer.from('fake-png-data') },
      );
      expect(uploadRes.status).toBe(200);
      const uploaded = (await uploadRes.json()) as { asset: { id: string; role: string; relPath: string }; job: JobRecord };
      expect(uploaded.asset.role).toBe('cta_image');
      expect(uploaded.job.recipe?.captionErase.endCardCta?.imageAssetId).toBe(uploaded.asset.id);
      expect(uploaded.job.recipe?.captionErase.endCardCta?.enabled).toBe(true);

      // Invalid role reference rejected by validateRecipeForJob
      const badRecipe = structuredClone(uploaded.job.recipe!);
      badRecipe.captionErase.endCardCta!.imageAssetId = 'missing-asset';
      expect(() =>
        validateRecipeForJob(badRecipe, {
          trimStartSec: 0,
          trimEndSec: 8,
          anchorStrategy: 'faithful_bg',
          assets: uploaded.job.assets,
        }),
      ).toThrow(RecipeValidationError);

      // appendWave2CtaPostQc resolves valid cta_image asset inside workDir and rejects non-image extension
      const finalAbs = join(uploaded.job.workDir, 'project/out/final.mp4');
      mkdirSync(join(uploaded.job.workDir, 'project/out'), { recursive: true });
      writeFileSync(finalAbs, 'mp4-bytes');
      const seenPayloads: Array<Record<string, unknown>> = [];
      await appendWave2CtaPostQc({
        job: uploaded.job,
        plan: {
          referenceDurationSec: 4,
          shotCount: 1,
          hasSplitScreen: false,
          beats: [],
          anchorPrompt: '',
          shots: [{ id: 's1', kind: 'host_talk', seconds: 4, aspect: '9:16', prompt: '' }],
          canvasWidth: 640,
          canvasHeight: 360,
        },
        recipe: uploaded.job.recipe,
        finalAbs,
        tools: { ...ctx.configStore.getResolved().tools, vision: { python: process.execPath, model: 'test' } },
        runner: async (_cmd, args) => {
          if (args.some((a) => a.includes('render_cta_card.py'))) {
            seenPayloads.push(JSON.parse(args[2] ?? '{}') as Record<string, unknown>);
          }
          return { code: 1, stdout: '', stderr: 'stop' };
        },
        options: { cwd: uploaded.job.workDir },
      });
      expect(seenPayloads).toHaveLength(1);
      expect(String(seenPayloads[0]?.imagePath ?? '')).toContain('inputs/cta_image.png');

      // Delete detaches endCardCta.imageAssetId
      const delRes = await fetch(`${ctx.base}/api/jobs/${job.id}/assets/${uploaded.asset.id}`, {
        method: 'DELETE',
      });
      expect(delRes.status).toBe(200);
      const deleted = (await delRes.json()) as { job: JobRecord };
      expect(deleted.job.recipe?.captionErase.endCardCta?.imageAssetId).toBeUndefined();

      // Re-uploading cta_image (same ext and different ext) keeps strictly 1 single-slot row
      const up1 = (await (await fetch(
        `${ctx.base}/api/jobs/${job.id}/upload?role=cta_image&filename=v1.png`,
        { method: 'POST', body: Buffer.from('v1') },
      )).json()) as { asset: { id: string }; job: JobRecord };
      const up2 = (await (await fetch(
        `${ctx.base}/api/jobs/${job.id}/upload?role=cta_image&filename=v2.png`,
        { method: 'POST', body: Buffer.from('v2') },
      )).json()) as { asset: { id: string }; job: JobRecord };
      expect(up2.job.assets?.filter((a) => a.role === 'cta_image')).toHaveLength(1);
      expect(up2.job.assets?.find((a) => a.role === 'cta_image')?.id).toBe(up2.asset.id);
      const delOld = await fetch(`${ctx.base}/api/jobs/${job.id}/assets/${up1.asset.id}`, { method: 'DELETE' });
      expect(delOld.status).toBe(404);
      expect(readFileSync(join(job.workDir, 'inputs/cta_image.png'), 'utf8')).toBe('v2');

      const up3 = (await (await fetch(
        `${ctx.base}/api/jobs/${job.id}/upload?role=cta_image&filename=v3.webp`,
        { method: 'POST', body: Buffer.from('v3') },
      )).json()) as { asset: { id: string }; job: JobRecord };
      expect(up3.job.assets?.filter((a) => a.role === 'cta_image')).toHaveLength(1);
      expect(up3.job.recipe?.captionErase.endCardCta?.imageAssetId).toBe(up3.asset.id);
      expect(existsSync(join(job.workDir, 'inputs/cta_image.png'))).toBe(false);
    } finally {
      await ctx.close();
    }
  });
});

describe('PR-B3: consent-manifest.json privacy & AIGC badge overlay', () => {
  it('enforces anti-biometric validation, atomic 0o600 storage, non-symlink reads, and file download', async () => {
    const ctx = await startTestServer();
    try {
      const created = await fetch(`${ctx.base}/api/jobs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      const { job } = (await created.json()) as { job: JobRecord };

      const getEmpty = await fetch(`${ctx.base}/api/jobs/${job.id}/consent-manifest`);
      expect(getEmpty.status).toBe(200);
      expect((await getEmpty.json()) as { manifest: { biometricDataStored: boolean; entries: unknown[] } }).toMatchObject({
        manifest: { biometricDataStored: false, entries: [] },
      });

      // Rejects biometric keys and data URIs
      const badBio = await fetch(`${ctx.base}/api/jobs/${job.id}/consent-manifest`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          entries: [{
            id: 'c1', subjectKind: 'portrait', subjectLabel: '达人A', assetIds: [],
            declarationAccepted: true, declarationText: '同意', confirmedBy: '运营',
            faceVector: [0.1, 0.2],
          }],
        }),
      });
      expect(badBio.status).toBe(400);

      const badDataUri = await fetch(`${ctx.base}/api/jobs/${job.id}/consent-manifest`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          entries: [{
            id: 'c2', subjectKind: 'portrait', subjectLabel: '达人A', assetIds: [],
            declarationAccepted: true, declarationText: '同意', confirmedBy: '运营',
            evidenceNote: 'data:image/png;base64,iVBORw0KGgo=',
          }],
        }),
      });
      expect(badDataUri.status).toBe(400);

      // Rejects foreign assetId and unaccepted declaration
      const badAsset = await fetch(`${ctx.base}/api/jobs/${job.id}/consent-manifest`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          entries: [{
            id: 'c3', subjectKind: 'voice', subjectLabel: '配音员', assetIds: ['foreign-id'],
            declarationAccepted: true, declarationText: '同意', confirmedBy: '运营',
          }],
        }),
      });
      expect(badAsset.status).toBe(400);

      // Valid save persists 0o600 JSON and serves via sandboxed download endpoint
      const saveOk = await fetch(`${ctx.base}/api/jobs/${job.id}/consent-manifest`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          entries: [{
            id: 'c-ok', subjectKind: 'portrait', subjectLabel: '品牌主播 A', assetIds: [],
            declarationAccepted: true, declarationText: '已获明确肖像授权', confirmedBy: '合规组', evidenceNote: 'DOC-2026-01',
          }],
        }),
      });
      expect(saveOk.status).toBe(200);
      const manifestAbs = join(job.workDir, 'consent-manifest.json');
      expect(existsSync(manifestAbs)).toBe(true);
      expect(statSync(manifestAbs).mode & 0o077).toBe(0);
      const dl = await fetch(`${ctx.base}/api/jobs/${job.id}/files/consent-manifest.json?download=1`);
      expect(dl.status).toBe(200);
      expect((await dl.json()) as { biometricDataStored: boolean }).toMatchObject({ biometricDataStored: false });

      // Refuses symlinked consent-manifest.json
      const outside = join(ctx.dir, 'outside-secret.json');
      writeFileSync(outside, '{"entries":[]}');
      rmSync(manifestAbs);
      symlinkSync(outside, manifestAbs);
      expect(() => readConsentManifest(job)).toThrow();
      expect(() => writeConsentManifest(job, { entries: [] })).toThrow();

      // Refuses oversized consent-manifest.json (>256KB)
      rmSync(manifestAbs);
      writeFileSync(manifestAbs, JSON.stringify({ entries: [], pad: 'x'.repeat(270 * 1024) }));
      expect(() => readConsentManifest(job)).toThrow();
    } finally {
      await ctx.close();
    }
  });

  it('applies AIGC badge overlay honestly (pillow/drawtext/none) and replays it on studio/sync', async () => {
    const ctx = await startTestServer();
    try {
      const recipe = createRecipeForPreset('viral_remake');
      recipe.aigcBadge = { enabled: true, label: 'AI 生成', position: 'top_right' };
      const created = await fetch(`${ctx.base}/api/jobs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ recipe }),
      });
      const { job } = (await created.json()) as { job: JobRecord };
      const project = join(job.workDir, 'project');
      mkdirSync(join(project, 'out'), { recursive: true });
      mkdirSync(join(project, '.studio/exports'), { recursive: true });
      const finalAbs = join(project, 'out/final.mp4');
      const exportAbs = join(project, '.studio/exports/export.mp4');
      writeFileSync(finalAbs, 'orig');
      writeFileSync(exportAbs, 'studio-out');
      const nowSec = Date.now() / 1000 - 10;
      utimesSync(finalAbs, nowSec, nowSec);
      utimesSync(exportAbs, nowSec + 5, nowSec + 5);

      // 1. No pillow & no drawtext -> honest method: 'none' without mutating video
      const noop = await applyAigcBadgeOverlay({
        finalMp4Abs: finalAbs,
        workDir: job.workDir,
        badge: recipe.aigcBadge,
        tools: { ...ctx.configStore.getResolved().tools, vision: undefined },
        runner: async () => ({ code: 0, stdout: 'T. drawbox\n', stderr: '' }),
        options: { cwd: job.workDir },
      });
      expect(noop.ok).toBe(false);
      expect(noop.report.method).toBe('none');
      expect(readFileSync(finalAbs, 'utf8')).toBe('orig');

      // 2. Pillow overlay branch succeeds cleanly via temp PNG + ffmpeg overlay
      const seenCmds: Array<{ cmd: string; args: readonly string[] }> = [];
      const pillowOk = await applyAigcBadgeOverlay({
        finalMp4Abs: finalAbs,
        workDir: job.workDir,
        badge: recipe.aigcBadge,
        tools: { ...ctx.configStore.getResolved().tools, vision: { python: '/mock/py', model: 'm' } },
        runner: async (cmd, args) => {
          seenCmds.push({ cmd, args });
          if (cmd === '/mock/py') {
            const payload = JSON.parse(args[3] ?? '{}') as { output: string };
            writeFileSync(payload.output, 'fake-badge-png');
            return { code: 0, stdout: JSON.stringify({ ok: true, width: 100, height: 32 }), stderr: '' };
          }
          const outArg = args[args.length - 1]!;
          if (args.includes('-filter_complex')) {
            writeFileSync(outArg, 'badged-mp4');
          }
          return { code: 0, stdout: '', stderr: '' };
        },
        options: { cwd: job.workDir },
      });
      expect(pillowOk.ok).toBe(true);
      expect(pillowOk.report.method).toBe('pillow_overlay');
      expect(readFileSync(finalAbs, 'utf8')).toBe('badged-mp4');
      expect(seenCmds.some((c) => c.args.join(' ').includes('overlay=main_w-overlay_w-'))).toBe(true);

      // 3. studio/sync replays shouldApplyAigcBadge when enabled and skips when reapplyPostProcessing is false
      const calls: boolean[] = [];
      ctx.pipeline.replayWave2PostProcessing = async (params) => {
        calls.push(Boolean(params.shouldApplyAigcBadge));
        const buf = readFileSync(params.finalAbs);
        const st = statSync(params.finalAbs);
        return {
          ctaTailSec: 0,
          aigcBadgeApplied: { enabled: true, label: 'AI 生成', position: 'top_right', method: 'pillow_overlay' },
          fileStamp: [st.size, st.mtimeMs, st.ctimeMs].join('/'),
          artifactHash: createHash('sha256').update(buf).digest('hex'),
          warnings: [],
        };
      };
      const syncOn = await fetch(`${ctx.base}/api/jobs/${job.id}/studio/sync`, { method: 'POST' });
      expect(syncOn.status).toBe(200);
      expect(calls).toEqual([true]);
      const syncOnBody = (await syncOn.json()) as { job: JobRecord; postProcessingReapplied: boolean };
      expect(syncOnBody.postProcessingReapplied).toBe(true);
      expect(syncOnBody.job.result?.aigcBadgeApplied?.method).toBe('pillow_overlay');

      const syncOff = await fetch(`${ctx.base}/api/jobs/${job.id}/studio/sync`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ reapplyPostProcessing: false }),
      });
      expect(syncOff.status).toBe(200);
      expect(calls).toEqual([true]);

      // 4. escapeDrawtextPath performs two-layer escaping for unquoted FFmpeg -vf drawtext paths
      //    (pass 1 strips one backslash layer; pass 2 parses ':' option separators and "'" quoting)
      expect(escapeDrawtextPath("C:/Windows/Fonts/msyhbd.ttc")).toBe("C\\\\:/Windows/Fonts/msyhbd.ttc");
      expect(escapeDrawtextPath("/Users/O'Brien/a:b[1],c;d")).toBe("/Users/O\\\\\\'Brien/a\\\\:b\\[1\\]\\,c\\;d");
    } finally {
      await ctx.close();
    }
  });

  it('keeps main.mp4 intact in replayWave2PostProcessing when mix falls back off, CTA fails, and aigcBadge succeeds', async () => {
    const ctx = await startTestServer();
    try {
      const recipe = createRecipeForPreset('overseas_dub');
      recipe.audioMix.mode = 'replace_voice_keep_bgm';
      recipe.audioMix.separationEngine = 'off';
      recipe.captionErase.endCardCta = { enabled: true, title: 'CTA', subtitle: '', durationSec: 2 };
      recipe.aigcBadge = { enabled: true, label: 'AI 生成', position: 'top_left' };
      const created = await fetch(`${ctx.base}/api/jobs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ recipe }),
      });
      const { job } = (await created.json()) as { job: JobRecord };
      const finalAbs = join(job.workDir, 'project/out/final.mp4');
      mkdirSync(join(job.workDir, 'project/out'), { recursive: true });
      writeFileSync(finalAbs, 'raw-main');

      const fakePipeline = new ReplicationPipeline({
        db: ctx.db,
        configStore: ctx.configStore,
        hub: new JobEventHub(),
        runner: async (cmd, args) => {
          if (cmd === '/mock/py') {
            const payload = JSON.parse(args[3] ?? '{}') as { output: string };
            writeFileSync(payload.output, 'fake-badge-png');
            return { code: 0, stdout: JSON.stringify({ ok: true, width: 100, height: 32 }), stderr: '' };
          }
          if (cmd === 'ffmpeg' && args.includes('-filter_complex')) {
            writeFileSync(args[args.length - 1]!, 'badged-only');
            return { code: 0, stdout: '', stderr: '' };
          }
          return { code: 1, stdout: '', stderr: 'no-tool' };
        },
      });
      const origGet = ctx.configStore.getResolved.bind(ctx.configStore);
      ctx.configStore.getResolved = () => ({
        ...origGet(),
        tools: { ...origGet().tools, ffmpegBin: 'ffmpeg', vision: { python: '/mock/py', model: 'm' } },
      });

      const out = await fakePipeline.replayWave2PostProcessing({
        job,
        plan: {
          referenceDurationSec: 4,
          shotCount: 1,
          hasSplitScreen: false,
          beats: [],
          anchorPrompt: '',
          shots: [{ id: 's1', kind: 'host_talk', seconds: 4, aspect: '9:16', prompt: '' }],
          canvasWidth: 720,
          canvasHeight: 1280,
        },
        finalAbs,
        voiceAbs: null,
        mayMix: true,
        shouldAppendCta: true,
        shouldApplyAigcBadge: true,
        signal: new AbortController().signal,
      });
      expect(out.ctaTailSec).toBe(0);
      expect(out.aigcBadgeApplied?.method).toBe('pillow_overlay');
      expect(readFileSync(join(job.workDir, 'project/out/main.mp4'), 'utf8')).toBe('raw-main');
    } finally {
      await ctx.close();
    }
  });
});
