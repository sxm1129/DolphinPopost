import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createRecipeForPreset,
  DEFAULT_LAYER_Z_ORDER,
  deriveRecipeFromLegacyJob,
  evaluateSlotCompatibility,
  MAX_LAYER_REF_IMAGES,
  normalizeRecipe,
  SCENARIO_PRESETS,
} from '../../shared/recipe.ts';
import { productionQuoteKey, type JobRecord } from '../../shared/types.ts';
import { WorkbenchDb } from '../db.ts';
import { attachUploadedLayerAsset, detachDeletedAssetFromRecipe, RecipeValidationError, validateRecipeForJob } from '../replacement-slots.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('S01 ReplicationRecipe contract & SQLite v4 migration', () => {
  it('exposes the 5 Wave 2 scenario presets with expected defaults and z-order hierarchy', () => {
    expect(SCENARIO_PRESETS.map((p) => p.id)).toEqual([
      'portrait_swap',
      'product_swap',
      'portrait_and_product',
      'viral_remake',
      'overseas_dub',
    ]);
    expect(DEFAULT_LAYER_Z_ORDER.product_handheld).toBeGreaterThan(DEFAULT_LAYER_Z_ORDER.person_head);
    expect(DEFAULT_LAYER_Z_ORDER.person_head).toBeGreaterThan(DEFAULT_LAYER_Z_ORDER.product_static);
    expect(DEFAULT_LAYER_Z_ORDER.product_static).toBeGreaterThan(DEFAULT_LAYER_Z_ORDER.screen_billboard);

    const dual = createRecipeForPreset('portrait_and_product');
    expect(dual.conflictPolicy).toBe('z_order');
    expect(dual.layers).toHaveLength(2);
    expect(dual.layers[0]?.kind).toBe('person_head');
    expect(dual.layers[1]?.kind).toBe('product_handheld');
  });

  it('derives an equivalent recipe losslessly for legacy jobs without recipe_json', () => {
    const legacyPortrait: JobRecord = {
      id: 'job-legacy-1',
      title: 'old portrait',
      status: 'draft',
      stage: 'upload',
      autoRun: false,
      voiceMode: 'native_host',
      topic: '换主角',
      trimStartSec: 0,
      trimEndSec: 10,
      refVideoDurationSec: 15,
      anchorStrategy: 'source_edit',
      editTarget: 'person',
      editBox: { assetId: 'vid-1', atSec: 2, x: 0.2, y: 0.2, w: 0.3, h: 0.6 },
      refAudioText: '',
      models: { llm: '', image: '', video: '', videoResolution: '480P', tts: '' },
      plan: null,
      estimate: null,
      result: null,
      errorMessage: null,
      workDir: '/tmp/legacy',
      createdAt: '2026-12-24T00:00:00.000Z',
      updatedAt: '2026-12-24T00:00:00.000Z',
      assets: [
        {
          id: 'img-1',
          jobId: 'job-legacy-1',
          role: 'person_image',
          filename: 'face.png',
          relPath: 'inputs/person_image.png',
          mime: 'image/png',
          sizeBytes: 1024,
          url: '/api/jobs/job-legacy-1/files/inputs/person_image.png',
          createdAt: '2026-12-24T00:00:00.000Z',
        },
      ],
    };

    const derived = deriveRecipeFromLegacyJob(legacyPortrait);
    expect(derived.preset).toBe('portrait_swap');
    expect(derived.layers).toHaveLength(1);
    expect(derived.layers[0]?.kind).toBe('person_head');
    expect(derived.layers[0]?.refAssetIds).toEqual(['img-1']);
    expect(derived.layers[0]?.editBox).toEqual(legacyPortrait.editBox);
    expect(derived.layers[0]?.instruction).toBe('换主角');
  });

  it('upgrades a PRAGMA user_version=3 SQLite database cleanly to v4 and supports multi-slot assets', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wb-db-v4-'));
    dirs.push(dir);
    const dbPath = join(dir, 'workbench.sqlite');

    // Simulate a legacy v3 database without recipe_json column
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
      INSERT INTO jobs (id, title, status, stage, models_json, work_dir, created_at, updated_at)
      VALUES ('old-1', 'Old Task', 'draft', 'upload', '{}', '/tmp/old-1', '2026-12-20T00:00:00Z', '2026-12-20T00:00:00Z');
      PRAGMA user_version = 3;
    `);
    raw.close();

    const db = new WorkbenchDb(dbPath);
    try {
      const legacy = db.getJob('old-1');
      expect(legacy?.id).toBe('old-1');
      expect(legacy?.recipe).toBeUndefined();

      const recipe = createRecipeForPreset('portrait_and_product');
      const updated = db.updateJob('old-1', { recipe, anchorStrategy: 'source_edit', editTarget: 'person' });
      expect(updated?.recipe?.preset).toBe('portrait_and_product');
      expect(updated?.recipe?.layers).toHaveLength(2);

      // Multi-slot layer_ref_image preserves multiple images instead of overwriting
      const a1 = db.upsertAsset({
        id: 'ref-1',
        jobId: 'old-1',
        role: 'layer_ref_image',
        filename: 'box-front.png',
        relPath: 'inputs/layers/layer-product-1-a1.png',
        mime: 'image/png',
        sizeBytes: 512,
      });
      const a2 = db.upsertAsset({
        id: 'ref-2',
        jobId: 'old-1',
        role: 'layer_ref_image',
        filename: 'box-side.png',
        relPath: 'inputs/layers/layer-product-1-a2.png',
        mime: 'image/png',
        sizeBytes: 640,
      });
      const list = db.listAssets('old-1');
      expect(list.filter((a) => a.role === 'layer_ref_image')).toHaveLength(2);

      const withA1 = attachUploadedLayerAsset(db.getJob('old-1')!, a1, 'layer-product-1')!;
      db.updateJob('old-1', { recipe: withA1 });
      const withA2 = attachUploadedLayerAsset(db.getJob('old-1')!, a2, 'layer-product-1')!;
      db.updateJob('old-1', { recipe: withA2 });
      expect(db.getJob('old-1')!.recipe?.layers[1]?.refAssetIds).toEqual(['ref-1', 'ref-2']);

      // Deleting one asset cleanly removes only that row and detaches from recipe
      const removed = db.deleteAssetById('old-1', 'ref-1');
      expect(removed?.id).toBe('ref-1');
      const detached = detachDeletedAssetFromRecipe(db.getJob('old-1')!, 'ref-1');
      expect(detached?.layers[1]?.refAssetIds).toEqual(['ref-2']);
      expect(db.listAssets('old-1')).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it('enforces MAX_LAYER_REF_IMAGES=3, validates compatibility, and invalidates productionQuoteKey on recipe changes', async () => {
    const recipe = createRecipeForPreset('portrait_and_product');
    recipe.layers[1]!.refAssetIds = ['a1', 'a2', 'a3', 'a4'];
    const normalized = normalizeRecipe(recipe);
    expect(normalized?.layers[1]?.refAssetIds).toHaveLength(MAX_LAYER_REF_IMAGES);

    // Joint strategy falls back cleanly when gateway supports max_images = 1
    const joint = createRecipeForPreset('portrait_and_product');
    joint.multiLayerStrategy = 'joint_single_call';
    const compat = evaluateSlotCompatibility(joint, 10, 1);
    expect(compat.resolvedStrategy).toBe('layered_mux');
    expect(compat.warnings[0]).toContain('回退');

    // Quote key changes when layer conflictPolicy or instruction changes
    const jobBase = {
      anchorStrategy: 'source_edit' as const,
      voiceMode: 'native_host' as const,
      models: { llm: '', image: '', video: 'm1', videoResolution: '480P' as const, tts: '' },
      estimate: null,
      recipe: createRecipeForPreset('portrait_and_product'),
    };
    const keyA = productionQuoteKey(jobBase);
    const jobChanged = structuredClone(jobBase);
    jobChanged.recipe.conflictPolicy = 'source_wins';
    const keyB = productionQuoteKey(jobChanged);
    expect(keyA).not.toBe(keyB);

    // Reject unknown asset IDs during server-side recipe validation
    const invalidRef = createRecipeForPreset('product_swap');
    invalidRef.layers[0]!.refAssetIds = ['non-existent-id'];
    expect(() =>
      validateRecipeForJob(invalidRef, { trimStartSec: 0, trimEndSec: 10, anchorStrategy: 'source_edit', assets: [] }),
    ).toThrow(RecipeValidationError);

    // R1 regressions: reject >3 raw refAssetIds BEFORE normalization truncation, unknown BGM asset, and unknown layerId
    const tooManyRefs = createRecipeForPreset('product_swap');
    tooManyRefs.layers[0]!.refAssetIds = ['a1', 'a2', 'a3', 'a4'];
    expect(() =>
      validateRecipeForJob(tooManyRefs, { trimStartSec: 0, trimEndSec: 10, anchorStrategy: 'source_edit', assets: [] }),
    ).toThrow(RecipeValidationError);

    const badBgm = createRecipeForPreset('viral_remake');
    badBgm.audioMix.customBgmAssetId = 'stolen-bgm';
    expect(() =>
      validateRecipeForJob(badBgm, { trimStartSec: 0, trimEndSec: 10, anchorStrategy: 'faithful_bg', assets: [] }),
    ).toThrow(RecipeValidationError);

    expect(normalizeRecipe({ version: 1, layers: 'not-an-array' })).toBeNull();

    const dummyJob = {
      id: 'j1',
      title: 't',
      status: 'draft' as const,
      stage: 'upload' as const,
      autoRun: false,
      topic: '',
      trimStartSec: 0,
      trimEndSec: 10,
      refVideoDurationSec: 10,
      anchorStrategy: 'source_edit' as const,
      voiceMode: 'native_host' as const,
      refAudioText: '',
      models: { llm: '', image: '', video: '', videoResolution: '720P' as const, tts: '' },
      plan: null,
      recipe: createRecipeForPreset('portrait_and_product'),
      estimate: null,
      result: null,
      errorMessage: null,
      workDir: '/tmp',
      createdAt: '',
      updatedAt: '',
    };
    const fakeAsset = {
      id: 'img-1',
      jobId: 'j1',
      role: 'layer_ref_image' as const,
      filename: 'a.png',
      relPath: 'inputs/layers/a.png',
      mime: 'image/png',
      sizeBytes: 10,
      url: '',
      createdAt: '',
    };
    expect(() => attachUploadedLayerAsset(dummyJob, fakeAsset, 'stale-deleted-layer')).toThrow(RecipeValidationError);

    // R2 regressions: shotPolicies valid ShotPolicy enum round-trip + invalid filter + endCardCta + isDefaultLayerLabel
    const { isDefaultLayerLabel, defaultLayerLabel } = await import('../../shared/recipe.ts');
    const roundTripped = normalizeRecipe({
      version: 1,
      preset: 'viral_remake',
      layers: [],
      captionErase: {
        enabled: true,
        boxes: [],
        endCardCta: { enabled: true, title: '限时特惠', subtitle: '点击下方链接', durationSec: 3 },
      },
      shotPolicies: [
        { shotIndex: 0, policy: 'keep_original' },
        { shotIndex: 1, policy: 'user_broll_replace', brollAssetId: 'b1' },
        { shotIndex: 2, policy: 'invalid_legacy_cut' },
      ],
    });
    expect(roundTripped?.captionErase.endCardCta?.title).toBe('限时特惠');
    expect(roundTripped?.shotPolicies).toEqual([
      { shotIndex: 0, policy: 'keep_original' },
      { shotIndex: 1, policy: 'user_broll_replace', brollAssetId: 'b1' },
    ]);
    for (const kind of ['person_head', 'person_full', 'product_handheld', 'product_static', 'screen_billboard'] as const) {
      expect(isDefaultLayerLabel(defaultLayerLabel(kind, 1))).toBe(true);
      expect(isDefaultLayerLabel(defaultLayerLabel(kind, 2))).toBe(true);
    }
    expect(isDefaultLayerLabel('我的自定义礼盒')).toBe(false);
  });

  it('[Wave A1] aligns 4–60s hints, guides overseas_dub fancy captions to 剪映/CapCut/Studio, and drops stale Wave 3 copy', () => {
    for (const preset of SCENARIO_PRESETS) {
      expect(preset.durationHint).not.toContain('4–15s');
    }
    const dub = SCENARIO_PRESETS.find((p) => p.id === 'overseas_dub')!;
    expect(dub.description).toContain('剪映');
    expect(dub.description).toContain('CapCut');
    expect(dub.description).toContain('Studio');

    const single = createRecipeForPreset('product_swap');
    const mid = evaluateSlotCompatibility(single, 24, 3);
    expect(mid.valid).toBe(true);
    expect(mid.errors).toHaveLength(0);
    expect(mid.warnings[0]).toContain('4–60 秒');
    expect(mid.warnings[0]).not.toContain('Wave 3');
    expect(mid.warnings[0]).not.toContain('4–15 秒');

    const over60 = evaluateSlotCompatibility(single, 65, 3);
    expect(over60.valid).toBe(false);
    expect(over60.errors[0]).toContain('60 秒');

    const dualAuto = createRecipeForPreset('portrait_and_product');
    const dualWarn = evaluateSlotCompatibility(dualAuto, 24, 3);
    expect(dualWarn.valid).toBe(true);
    expect(dualWarn.warnings[0]).toContain('单次多图联合编辑');
    expect(dualWarn.warnings[0]).not.toContain('Wave 3');

    const dualJoint = createRecipeForPreset('portrait_and_product');
    dualJoint.multiLayerStrategy = 'joint_single_call';
    const dualJointWarn = evaluateSlotCompatibility(dualJoint, 24, 3);
    expect(dualJointWarn.warnings[0]).toContain('自动分段混合编排');

    // When joint_single_call falls back to layered_mux due to gateway max_images < totalRefImages,
    // >15s warning must align with resolvedStrategy ('layered_mux'), not promise auto-segmentation.
    const dualJointFallback = createRecipeForPreset('portrait_and_product');
    dualJointFallback.multiLayerStrategy = 'joint_single_call';
    dualJointFallback.layers[1]!.refAssetIds = ['p1', 'p2'];
    const fb = evaluateSlotCompatibility(dualJointFallback, 24, 2);
    expect(fb.resolvedStrategy).toBe('layered_mux');
    expect(fb.warnings.some((w) => w.includes('已自动回退为「独立分层并行合成」'))).toBe(true);
    expect(fb.warnings.some((w) => w.includes('自动分段并执行多窗分层编辑'))).toBe(true);
    expect(fb.warnings.some((w) => w.includes('将在步骤②按切点自动分段混合编排'))).toBe(false);
  });
});
