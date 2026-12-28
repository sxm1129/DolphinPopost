import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createLayerSpec } from '../../shared/recipe.ts';
import type { InstanceEvidence } from '../../shared/types.ts';
import { checkEditProfile, editGeneratorReqHash, editWireBody } from '../edit-contract.ts';
import { checkInstance, validInstance } from '../edit-review.ts';
import { defaultChildRunner } from '../pipeline.ts';
import {
  buildJointMultiLayerPrompt,
  buildLayerPrompt,
  evaluateProductTextPreservation,
  prepareLayerReferenceImages,
} from '../product-edit.ts';
import type { ResolvedWorkbenchConfig } from '../config.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('S03 product edit flow, multi-image contract & product OCR review', () => {
  it('builds specialized prompts for handheld products, billboards, and joint multi-layer edits', () => {
    const box = createLayerSpec('product_handheld', 1, 'layer-product-1');
    box.instruction = '将手中橙色礼盒换成新品礼盒';
    box.protectNote = '原片人物与背景大屏';
    const prompt = buildLayerPrompt(box);
    expect(prompt).toContain('手指抓握遮挡层次');
    expect(prompt).toContain('包装文字/Logo');
    expect(prompt).toContain('保留原片人物与背景大屏不变');

    const screen = createLayerSpec('screen_billboard', 2, 'layer-screen-1');
    expect(buildLayerPrompt(screen)).toContain('四边框透视');

    const person = createLayerSpec('person_head', 1, 'layer-person-1');
    person.refAssetIds = ['img-p'];
    box.refAssetIds = ['img-b1', 'img-b2'];
    const joint = buildJointMultiLayerPrompt([person, box]);
    expect(joint).toContain('参考图片1');
    expect(joint).toContain('参考图片2–图片3');
  });

  it('enforces multi-image limits, checks all image byte sizes, and hashes reference_audios in edit-contract', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wb-contract-s03-'));
    dirs.push(dir);
    const img1 = join(dir, 'front.jpg');
    const img2 = join(dir, 'side.jpg');
    const video = join(dir, 'clip.mp4');
    const wav1 = join(dir, 'dub-a.wav');
    const wav2 = join(dir, 'dub-b.wav');
    writeFileSync(img1, 'a'.repeat(10));
    writeFileSync(img2, 'b'.repeat(50));
    writeFileSync(video, 'v'.repeat(20));
    writeFileSync(wav1, 'w1');
    writeFileSync(wav2, 'w2');

    const wire = editWireBody('demo', '720P', {
      prompt: 'edit product',
      seconds: 10,
      aspect: '16:9',
      audio: true,
      images: [img1, img2],
      videos: [video],
      audios: [wav1],
    });
    expect(wire.reference_images).toHaveLength(2);
    expect(wire.reference_audios).toHaveLength(1);
    expect(wire.generate_audio).toBe(true);

    const profile = {
      model_name: 'demo',
      profile_revision: 'rev1',
      scenarios: [{ required_fields: ['reference_videos', 'reference_images'] }],
      parameters: {},
      media_limits: { max_images: 1, max_image_bytes: 30, max_videos: 1, max_video_seconds: 15 },
    };
    // Rejects 2 images when profile max_images = 1 (previously bypassed by hardcoded max_images: 1!)
    expect(() => checkEditProfile(profile, wire, [10, 50], 20)).toThrow(/max_images/);

    // Rejects when 2nd image exceeds max_image_bytes (previously only checked images[0]!)
    const profile2 = { ...profile, media_limits: { ...profile.media_limits, max_images: 3 } };
    expect(() => checkEditProfile(profile2, wire, [10, 50], 20)).toThrow(/max_image_bytes/);

    // Passes when limits allow 2 images & 50 bytes
    const profileOk = { ...profile, media_limits: { ...profile.media_limits, max_images: 3, max_image_bytes: 100 } };
    expect(checkEditProfile(profileOk, wire, [10, 50], 20)).toBeUndefined();

    // Audio references produce distinct generator request hashes (prevents silent cache collisions!)
    const cfg = { baseUrl: 'https://example.invalid', apiKey: 'k' } as ResolvedWorkbenchConfig;
    const h1 = editGeneratorReqHash('demo', '720P', {
      prompt: 'edit', seconds: 10, aspect: '16:9', audio: true, images: [img1], videos: [video], audios: [wav1],
    }, cfg);
    const h2 = editGeneratorReqHash('demo', '720P', {
      prompt: 'edit', seconds: 10, aspect: '16:9', audio: true, images: [img1], videos: [video], audios: [wav2],
    }, cfg);
    expect(h1).not.toBe(h2);
  });

  it('stitches 2 product angle images into 1 multi-view sheet when gateway max_images === 1', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wb-stitch-s03-'));
    dirs.push(dir);
    const a = join(dir, 'a.png');
    const b = join(dir, 'b.png');
    execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=orange:s=320x240', '-frames:v', '1', a]);
    execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=320x240', '-frames:v', '1', b]);

    const res = await prepareLayerReferenceImages({
      imagePaths: [a, b],
      maxGatewayImages: 1,
      workDir: dir,
      ffmpeg: 'ffmpeg',
      runner: defaultChildRunner,
      options: { cwd: dir },
    });
    expect(res.stitched).toBe(true);
    expect(res.images).toHaveLength(1);
    expect(existsSync(res.images[0]!)).toBe(true);

    // R2 regression: joint_single_call passes explicit maxImages > 3 without truncating total images
    const c = join(dir, 'c.png');
    const d = join(dir, 'd.png');
    execFileSync('cp', [a, c]);
    execFileSync('cp', [b, d]);
    const joint4 = await prepareLayerReferenceImages({
      imagePaths: [a, b, c, d],
      maxGatewayImages: null,
      maxImages: 4,
      workDir: dir,
      ffmpeg: 'ffmpeg',
      runner: defaultChildRunner,
      options: { cwd: dir },
    });
    expect(joint4.stitched).toBe(false);
    expect(joint4.images).toHaveLength(4);
  });

  it('evaluates product packaging OCR retention and reports product quality findings', () => {
    const good = evaluateProductTextPreservation(['步步高陞', 'POPOST'], ['步步高陞礼盒 POPOST']);
    expect(good.available).toBe(true);
    expect(good.matchedRatio).toBe(1);
    expect(good.missingKeywords).toEqual([]);

    const bad = evaluateProductTextPreservation(['步步高陞', '典藏版'], ['模糊文字']);
    expect(bad.matchedRatio).toBeLessThan(0.5);
    expect(bad.missingKeywords).toEqual(['步步高陞', '典藏版']);

    const ev: InstanceEvidence = {
      total: 10,
      tracked: 10,
      samples: 5,
      targetFound: true,
      before: 0.4,
      after: 0.78,
      improved: 0.8,
      changed: 0.25,
      others: 0,
      collateral: 0,
      outside: 0.005,
      interrupted: false,
      product: { available: true, matchedRatio: bad.matchedRatio, missingKeywords: bad.missingKeywords, aspectDrift: 0.3 },
    };
    expect(validInstance(ev)).toBe(true);
    const failures: string[] = [];
    const review: string[] = [];
    checkInstance(ev, failures, review);
    expect(failures).toEqual([]);
    expect(review.some((m) => m.includes('包装关键文字'))).toBe(true);
    expect(review.some((m) => m.includes('比例'))).toBe(true);

    // R1 regressions: mirrored packaging text must NOT pass, and product checks must run even when targetFound=false
    const mirrored = evaluateProductTextPreservation(['POPOST', '步步高陞'], ['TSOPOP', '陞高步步']);
    expect(mirrored.matchedRatio).toBeLessThan(0.5);
    expect(mirrored.missingKeywords).toEqual(['popost', '步步高陞']);

    const noYoloReview: string[] = [];
    checkInstance({ ...ev, targetFound: false, samples: 0 }, [], noYoloReview);
    expect(noYoloReview.some((m) => m.includes('包装关键文字'))).toBe(true);
    expect(noYoloReview.some((m) => m.includes('比例'))).toBe(true);

    // [Batch 3 P1-9] When OCR did not run (available=false), do NOT report fake OCR warnings,
    // while still reporting real measured aspectDrift > 0.22.
    const noOcrReview: string[] = [];
    checkInstance({
      ...ev,
      product: { available: false, matchedRatio: 0, missingKeywords: [], aspectDrift: 0.3 },
    }, [], noOcrReview);
    expect(noOcrReview.some((m) => m.includes('包装关键文字'))).toBe(false);
    expect(noOcrReview.some((m) => m.includes('比例'))).toBe(true);
  });

  it('[R1 regressions] allows joint_single_call multi-layer editConflict, blocks unreplaced attire contradiction, and resolves layer_ref_image in subjectAnchor', async () => {
    const { createRecipeForPreset } = await import('../../shared/recipe.ts');
    const { editConflict } = await import('../edit-intent.ts');
    const { subjectAnchor } = await import('../vision.ts');
    const { buildJointMultiLayerPrompt } = await import('../product-edit.ts');

    const jointRecipe = createRecipeForPreset('portrait_and_product');
    jointRecipe.multiLayerStrategy = 'joint_single_call';
    const jointPrompt = buildJointMultiLayerPrompt(jointRecipe.layers);
    expect(jointPrompt).not.toContain('完整保留原片人物');
    expect(
      editConflict({
        editTarget: 'person',
        topic: '',
        recipe: jointRecipe,
        plan: {
          referenceDurationSec: 6,
          shotCount: 1,
          anchorPrompt: '',
          hasSplitScreen: false,
          beats: [],
          layerStrategyResolved: 'joint_single_call',
          shots: [{ id: 'source-edit', kind: 'host_talk', seconds: 6, aspect: '16:9', prompt: jointPrompt }],
        },
      }),
    ).toBeUndefined();

    // Direct attire-described protagonist contradiction with NO affirmative person replacement stays blocked
    expect(editConflict({ editTarget: 'person', topic: '穿白衣的女生保持不变', plan: null })).toContain('冲突');

    // subjectAnchor recognizes layer_ref_image for product_swap jobs
    const prodRecipe = createRecipeForPreset('product_swap');
    prodRecipe.layers[0]!.refAssetIds = ['prod-img-1'];
    const anchor = subjectAnchor({
      id: 'j1',
      title: 't',
      status: 'completed',
      stage: 'done',
      autoRun: false,
      topic: '',
      trimStartSec: 0,
      trimEndSec: 5,
      refVideoDurationSec: 5,
      anchorStrategy: 'source_edit',
      editTarget: 'object',
      voiceMode: 'native_host',
      refAudioText: '',
      models: { llm: '', image: '', video: 'm', videoResolution: '720P', tts: '' },
      plan: null,
      recipe: prodRecipe,
      estimate: null,
      result: null,
      errorMessage: null,
      workDir: '/tmp',
      createdAt: '',
      updatedAt: '',
      assets: [
        { id: 'prod-img-1', jobId: 'j1', role: 'layer_ref_image', filename: 'box.png', relPath: 'inputs/layers/box.png', mime: 'image/png', sizeBytes: 100, url: '', createdAt: '' },
      ],
    });
    expect(anchor?.id).toBe('prod-img-1');
  });
});
