import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { productionQuoteKey, QUALITY_POLICY_VERSION, selectionContext, type JobPlan, type JobRecord } from '../../shared/types.ts';
import { createRecipeForPreset } from '../../shared/recipe.ts';
import { ConfigStore } from '../config.ts';
import { WorkbenchDb } from '../db.ts';
import { JobEventHub } from '../event-hub.ts';
import { QUALITY_DELIVERY_BLOCK, ReplicationPipeline } from '../pipeline.ts';
import { JobQueue } from '../queue.ts';
import { mapReferenceShots } from '../reference-shots.ts';
import { createRequestHandler } from '../router.ts';
import { reusablePortrait, sourceEditPlan, sourceEditRequest } from '../source-edit.ts';
import { artifactHash } from '../quality.ts';
import { visualStamp } from '../vision.ts';
import { StudioProcessPool } from '../studio-pool.ts';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

async function setup(composite = 0.8, vision = { reverse: false }) {
  const dir = mkdtempSync(join(tmpdir(), 'wb-qa-'));
  const cliPath = join(dir, 'cli.js');
  writeFileSync(cliPath, '');
  const configStore = new ConfigStore({ workbenchHome: dir, env: {
    HOME: dir, MAAS_BASE_URL: 'https://example.invalid', MAAS_API_KEY: 'fixture', POPOST_CLI_PATH: cliPath,
    POPOST_VISION_PYTHON: 'local-python',
  } });
  const db = new WorkbenchDb(':memory:');
  const hub = new JobEventHub();
  const runner = vi.fn(async (_: string, args: readonly string[]) => {
    if (args[0] === '-I') return { code: 0, stdout: JSON.stringify([0, 1].map(index => ({
      index, subject: 1, semantic: 1, direction: 'right', otherDirection: index && vision.reverse ? 'left' : 'right',
      phase: 0.5, reversed: false,
    }))), stderr: '' };
    if (args[0] === '-i') return { code: 1, stdout: '', stderr: 'Duration: 00:00:06.00' };
    const dimensions = Object.fromEntries(['structure', 'transitions', 'rhythm', 'camera', 'motion', 'picture', 'colour']
      .map(k => [k, { score: 1, n: 1, detail: { reference: 1, other: 1, paired: 1 } }]));
    const shots = [1, 2].map(shot => ({ shot, paired: 'cuts', score: 0.8, reference: { from: 3 * (shot - 1), to: shot * 3 },
      other: { from: 3 * (shot - 1), to: shot * 3 },
      scores: { picture: 0.9, colour: 0.8 }, ...(shot === 1 ? { cameraScore: 1 } : {}),
      motionEvents: { reference: 2 - shot, other: 2 - shot, matched: 2 - shot, missed: [] } }));
    const stdout = JSON.stringify({
      ok: true, deliverable: true, review: { unseen: [], worstUnseen: [], compared: true },
      ...(args[2] === 'compare' ? { composite, dimensions, shots } : {}),
    });
    return { code: 0, stdout, stderr: '' };
  });
  const pipeline = new ReplicationPipeline({ db, hub, configStore, runner });
  const produce = vi.spyOn(pipeline, 'runProduceStage').mockResolvedValue();
  const queue = new JobQueue(1);
  const server = createServer(createRequestHandler({
    db, hub, configStore, pipeline, queue, studioPool: new StudioProcessPool(60000, 5000),
    fetchImpl: async url => {
      const path = String(url);
      const model = db.listJobs(1,0)[0]?.models.video;
      if (path.endsWith('/models')) return Response.json({ data: [
        { id: 'vision-test', input_modalities: ['text','image'], output_modality:'text', supports_json_mode:true, available:true },
      ] });
      if (path.endsWith('/integration-profile')) return Response.json({ data: {
        model_name: model, profile_revision: 'v1', scenarios: [], parameters: {}, media_limits: {},
      } });
      if (path.endsWith('/generations/preflight')) return Response.json({ data: {
        model_name: model, profile_revision: 'v1', quote_id: 'private-quote', currency: 'CNY',
        estimated_cost_amount: '2', reserve_amount: '3', expires_at: new Date(Date.now()+60_000).toISOString(),
      } });
      return Response.json({ data: {} });
    },
  }));
  cleanups.push(async () => {
    hub.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const jobs = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/jobs`;
  const { job } = await (await fetch(jobs, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json() as { job: JobRecord };
  const template = { format: 'popost-video-template', canvas: { fps: 30 }, frames: 180, shots: [{ frames: 90 }, { frames: 90 }] };
  const plan: JobPlan = {
    ...mapReferenceShots(template, [], '茶', '9:16'), planVersion: 'version', shotCount: 2, hasSplitScreen: false,
    referenceDurationSec: 6, anchorPrompt: '', beats: [],
  };
  const out = join(job.workDir, 'project/out/final.mp4');
  mkdirSync(join(job.workDir, 'project/out'), { recursive: true });
  mkdirSync(join(job.workDir, 'template'), { recursive: true });
  writeFileSync(join(job.workDir, 'template/template.json'), JSON.stringify(template));
  writeFileSync(out, 'initial');
  db.updateJob(job.id, { status: 'completed', stage: 'done', models: { ...job.models, video: 'video' }, plan,
    result: { outputMp4Url: '/project/out/final.mp4' } });
  const call = (path: string, body: object = {}, method = 'POST') => fetch(`${jobs}/${job.id}/${path}`, {
    method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  return { db, job, plan, call, out, produce, runner, queue, configStore, jobs, pipeline };
}

function addInput(db: WorkbenchDb, job: JobRecord, role: 'person_image' | 'ref_clip' | 'ref_video' | 'anchor_image') {
  const image = role.endsWith('image');
  const filename = role === 'ref_clip' ? 'ref-clip.mp4' : role + (image ? '.png' : '.mp4');
  const relPath = 'inputs/' + filename;
  writeFileSync(join(job.workDir, relPath), 'input');
  db.upsertAsset({ id: role, jobId: job.id, role, filename, relPath, mime: image ? 'image/png' : 'video/mp4', sizeBytes: 5 });
}

async function setupEdit() {
  const h = await setup();
  const { db, job, configStore } = h;
  for (const role of ['person_image', 'ref_video', 'ref_clip'] as const) addInput(db, job, role);
  const editing = db.updateJob(job.id, { anchorStrategy: 'source_edit', trimEndSec: 6,
    status: 'awaiting_confirm', stage: 'plan', result: null })!;
  const plan = sourceEditPlan(editing, 6, 2, 1080, 1920, '9:16');
  const saved = db.updateJob(job.id, { plan })!;
  const confirmation = { confirmSourceEdit: true, confirmClips: true, confirmedPlan: plan, planVersion: plan.planVersion,
    confirmedQuote: productionQuoteKey(saved, configStore.getResolved()) };
  return { ...h, plan, confirmation, ordinary: h.plan };
}

it('binds source edit approval to the confirmed narration and reference audio', async () => {
  const { db, job, call, confirmation, configStore, produce } = await setupEdit();
  const recipe = createRecipeForPreset('viral_remake');
  db.upsertAsset({ id: 'dry', jobId: job.id, role: 'ref_audio', filename: 'a.wav', relPath: 'inputs/a.wav',
    mime: 'audio/wav', sizeBytes: 5 });
  const current = db.getJob(job.id)!;
  const saved = db.updateJob(job.id, { recipe, voiceMode: 'clone_narration', models: { ...current.models, tts: 'voice' } })!;
  const config = configStore.getResolved();
  const confirmedQuote = productionQuoteKey(saved, config);
  expect(productionQuoteKey({ ...saved, assets: saved.assets?.filter(a => a.role !== 'ref_audio') }, config)).not.toBe(confirmedQuote);
  const response = await call('edit-preflight', { ...confirmation, confirmedQuote });
  expect(response.status).toBe(200);
  const { preflight } = await response.json() as { preflight: { ticket: string; narrationModel: string } };
  expect(preflight.narrationModel).toBe('voice');
  const changed = db.updateJob(job.id, { refAudioText: 'different' })!;
  const updatedQuote = productionQuoteKey(changed, config);
  expect(updatedQuote).not.toBe(confirmedQuote);
  expect((await call('produce', { ...confirmation, confirmedQuote: updatedQuote, editTicket: preflight.ticket })).status).toBe(409);
  expect(produce).not.toHaveBeenCalled();
});

it('rebinds the original clip when disabling the last caption box, then drops boxes on trim', async () => {
  const { db, job, call, configStore, confirmation } = await setupEdit();
  const recipe = createRecipeForPreset('portrait_swap');
  recipe.layers[0]!.refAssetIds = ['person_image'];
  recipe.captionErase.enabled = true;
  recipe.captionErase.boxes = [{ id: 'cue', role: 'caption', startFrame: 0, endFrame: 10,
    rect: [0, 0, 1, 0.1], text: 'title', erase: true }];
  writeFileSync(join(job.workDir, 'inputs/ref-clip-clean.mp4'), 'clean');
  const editing = db.updateJob(job.id, { recipe, editTarget: 'person' })!;
  const plan = sourceEditPlan(editing, 6, 2, 576, 1024, '9:16');
  const old = db.updateJob(job.id, { plan })!;
  recipe.captionErase.boxes[0]!.erase = false;
  const patch = { recipe, selectionContext: selectionContext(old) };
  expect((await call('', patch, 'PATCH')).status).toBe(200);
  const latest = db.getJob(job.id)!;
  expect(latest.plan?.editInputKey).not.toBe(plan.editInputKey);
  expect(latest.plan?.shots).toEqual(plan.shots);
  expect(sourceEditRequest(latest, latest.plan!).videos[0]).toBe(join(job.workDir, 'inputs/ref-clip.mp4'));
  expect((await call('', patch, 'PATCH')).status).toBe(409);
  expect((await call('edit-preflight', { ...confirmation, confirmedPlan: latest.plan,
    planVersion: latest.plan!.planVersion, confirmedQuote: productionQuoteKey(latest, configStore.getResolved()) })).status).toBe(200);
  expect((await call('', { recipe, trimEndSec: 5 }, 'PATCH')).status).toBe(200);
  expect(db.getJob(job.id)?.recipe?.captionErase.boxes).toEqual([]);
});

it('blocks native host with a custom background track before dispatch', async () => {
  const { db, job, call, plan, produce, configStore } = await setup();
  const recipe = createRecipeForPreset('viral_remake');
  recipe.audioMix.mode = 'custom_bgm';
  const saved = db.updateJob(job.id, { recipe })!;
  const response = await call('produce', { confirmedPlan: plan, planVersion: plan.planVersion,
    confirmClips: true, confirmedQuote: productionQuoteKey(saved, configStore.getResolved()) });
  expect(response.status).toBe(400);
  expect(await response.text()).toContain('需要克隆旁白');
  expect(produce).not.toHaveBeenCalled();
});

it.each([0, 2])('rechecks the exact original render for mixed output with %s seconds of CTA', async ctaTailSec => {
  const { db, job, call, pipeline } = await setup();
  expect((await call('quality/recheck')).status).toBe(200);
  const main = join(job.workDir, 'project/out/main.mp4');
  writeFileSync(main, 'main');
  const result = db.getJob(job.id)!.result!;
  const mainArtifactHash = await artifactHash(main);
  result.quality!.basis = { ...result.quality!.basis!, ctaTailSec, mainArtifactHash };
  db.updateJob(job.id, { result });
  const review = vi.spyOn(pipeline, 'reviewOutput');
  expect((await call('quality/recheck')).status).toBe(200);
  expect(review.mock.calls[0]?.[2]?.artifactRel).toBe('project/out/main.mp4');
  expect(db.getJob(job.id)?.result?.quality).toMatchObject({
    artifactHash: result.quality!.artifactHash, basis: { ctaTailSec, mainArtifactHash },
  });
});

it('rejects replacing the delivery while the CTA main clip is being reviewed', async () => {
  const { db, job, call, pipeline, out } = await setup();
  expect((await call('quality/recheck')).status).toBe(200);
  const main = join(job.workDir, 'project/out/main.mp4');
  writeFileSync(main, 'main');
  const result = db.getJob(job.id)!.result!;
  result.quality!.basis = { ...result.quality!.basis!, ctaTailSec: 2, mainArtifactHash: await artifactHash(main) };
  db.updateJob(job.id, { result });
  const review = pipeline.reviewOutput.bind(pipeline);
  vi.spyOn(pipeline, 'reviewOutput').mockImplementationOnce(async (...args) => {
    const evidence = await review(...args);
    writeFileSync(out, 'other');
    return evidence;
  });
  expect((await call('quality/recheck')).status).toBe(409);
  expect(db.getJob(job.id)?.result?.quality?.artifactHash).not.toBe(await artifactHash(out));
});

it('persists the edit target, rejects invalid roles and invalidates the previous quote on change', async () => {
  const { db, job, call, jobs, confirmation, plan } = await setupEdit();
  const create = (editTarget: unknown, anchorStrategy = 'source_edit') => fetch(jobs, { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ anchorStrategy, editTarget }) });
  expect((await create('both')).status).toBe(400);
  expect((await create('person', 'faithful_bg')).status).toBe(400);
  expect(await (await create('person')).json()).toMatchObject({ job: { editTarget: 'person' } });
  const patch = (editTarget: unknown) => call('', { editTarget }, 'PATCH');
  expect((await patch(null)).status).toBe(400);
  expect((await patch('auto')).status).toBe(200);
  expect(db.getJob(job.id)?.plan).toEqual(plan);
  expect((await patch('object')).status).toBe(200);
  expect(db.getJob(job.id)).toMatchObject({ editTarget: 'object', status: 'draft', plan: null, estimate: null, result: null });
  expect(db.getAssetByRole(job.id, 'person_image')).toBeTruthy();
  expect(db.getAssetByRole(job.id, 'ref_video')).toBeTruthy();
  expect((await call('produce', confirmation)).ok).toBe(false);
  expect((await call('', { anchorStrategy: 'faithful_bg' }, 'PATCH')).status).toBe(200);
  expect(db.getJob(job.id)?.editTarget ?? 'auto').toBe('auto');
});

it('binds a user box to one uploaded source and expires the old analysis when it moves', async () => {
  const { call, db, job } = await setupEdit();
  const box = { assetId: 'ref_video', atSec: 1, x: .15, y: .2, w: .25, h: .5 };
  const patch = (editBox: unknown, extra = {}) => call('', { editBox, selectionContext: selectionContext(db.getJob(job.id)!), ...extra }, 'PATCH');
  expect((await patch(box)).status).toBe(400);
  for (const change of [{ w: .001 }, { y: .8 }, { x: -1 }, { atSec: 6 }, { assetId: 'stale' }, { h: '0.5' }]) {
    expect((await patch({ ...box, ...change }, { editTarget: 'person' })).status).toBe(400);
  }
  expect(db.getJob(job.id)?.plan).toBeTruthy();
  expect((await patch(box, { editTarget: 'person' })).status).toBe(200);
  const current = db.getJob(job.id)!;
  expect(current).toMatchObject({ editBox: box, plan: null });
  addInput(db, current, 'ref_clip');
  const track = { label: 0, points: Array.from({ length: 48 }, (_, i) => ({
    t: i / 8, box: [.15, .2, .25, .5] as [number, number, number, number], others: [],
  })) };
  const plan = sourceEditPlan(db.getJob(job.id)!, 6, 2, 1080, 1920, '9:16', track);
  const saved = db.updateJob(job.id, { plan })!;
  for (const stale of [current, { ...saved, editTarget: 'object' as const }, { ...saved, editBox: undefined }]) {
    for (const editBox of [null, { ...box, x: .45 }]) {
      expect((await patch(editBox, { selectionContext: selectionContext(stale) })).status).toBe(409);
    }
  }
  expect(db.getJob(job.id)?.plan).toEqual(plan);
  expect(sourceEditRequest(saved, plan).prompt).toContain('跟踪');
  const covered = { ...track, points: track.points.map(p => ({ ...p, others: [p.box] })) };
  expect(() => sourceEditPlan(saved, 6, 2, 1080, 1920, '9:16', covered)).toThrow(/轨迹/);
  expect(() => sourceEditRequest(saved, { ...plan, editTrack: undefined })).toThrow();
  expect((await patch(box)).status).toBe(200);
  expect(db.getJob(job.id)?.plan).toEqual(plan);
  expect((await patch({ ...box, x: .4 })).status).toBe(200);
  const moved = db.getJob(job.id)!;
  expect(moved.plan).toBeNull();
  expect(visualStamp(saved)).not.toBe(visualStamp(moved));
  expect(productionQuoteKey(saved)).not.toBe(productionQuoteKey({ ...saved, editBox: moved.editBox }));
  expect((await call('', { trimStartSec: .5 }, 'PATCH')).status).toBe(200);
  expect(db.getJob(job.id)?.editBox).toBeUndefined();
});

it('persists same-subject marks together, rejects stale or invalid extra frames, and invalidates old quotes', async () => {
  const { call, db, job } = await setupEdit();
  const a = { assetId: 'ref_video', atSec: 1, x: .15, y: .2, w: .25, h: .5 };
  const b = { ...a, atSec: 4, x: .55 };
  const patch = (additional: unknown, context = selectionContext(db.getJob(job.id)!)) =>
    call('', { editTarget: 'person', editBox: { ...a, additional }, selectionContext: context }, 'PATCH');
  const old = selectionContext(db.getJob(job.id)!);
  for (const bad of [null, [a], [{ ...b, assetId: 'old' }], [{ ...b, atSec: 6 }], [{ ...b, x: .99 }],
    [{ ...b, additional: [a] }], Array.from({ length: 12 }, (_, i) => ({ ...b, atSec: 2+i*.2 }))]) {
    expect((await patch(bad)).status).toBe(400);
  }
  expect((await patch([b])).status).toBe(200);
  const saved = db.getJob(job.id)!;
  expect(saved.editBox).toEqual({ ...a, additional: [b] });
  expect((await patch([], old)).status).toBe(409);
  const changed = { ...b, x: .4 };
  expect((await patch([changed])).status).toBe(200);
  expect(productionQuoteKey(db.getJob(job.id)!)).not.toEqual(productionQuoteKey(saved));
  expect((await patch([])).status).toBe(200);
  expect(db.getJob(job.id)?.editBox).toEqual(a);
});

it('binds generation, confirmation and conflict handling to the explicit edit scope', async () => {
  const { db, job, call, plan: auto, configStore } = await setupEdit();
  const chosen = db.updateJob(job.id, { editTarget: 'object', topic: '镜头中央的车，亮绿色' })!;
  const plan = sourceEditPlan(chosen, 6, 2, 1080, 1920, '9:16');
  expect(plan.editInputKey).not.toBe(auto.editInputKey);
  expect(() => sourceEditRequest(chosen, auto)).toThrow(/重新拆解/);
  const request = sourceEditRequest(chosen, plan);
  expect(request.prompt).toMatch(/^只替换物品.*保留原片人物/);
  expect(request.prompt).toContain(chosen.topic);
  const conflict = { ...plan, shots: [{ ...plan.shots[0]!, prompt: '只替换骑手，保留原车' }] };
  const updated = db.updateJob(job.id, { plan: conflict })!;
  expect(() => sourceEditRequest(updated, conflict)).toThrow(/冲突/);
  const response = await call('produce', { confirmSourceEdit: true, confirmClips: true, confirmedPlan: conflict,
    planVersion: conflict.planVersion, confirmedQuote: productionQuoteKey(updated, configStore.getResolved()) });
  expect(response.status).toBe(400);
  expect(await response.text()).toContain('冲突');
});

it('requires explicit source edit selection and prevents switching via paid anchor regeneration', async () => {
  const { db, job, call, jobs, plan, configStore, pipeline } = await setup();
  expect(job.anchorStrategy).toBe('faithful_bg');
  const create = (voiceMode: string) => fetch(jobs, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ anchorStrategy: 'source_edit', autoRun: true, voiceMode }) });
  expect((await create('clone_narration')).status).toBe(400);
  const created = await create('native_host');
  expect(created.status).toBe(201);
  expect(await created.json()).toMatchObject({ job: { anchorStrategy: 'source_edit', autoRun: false } });
  const generate = vi.spyOn(pipeline, 'generateAnchorImage').mockRejectedValue(new Error('unexpected anchor'));
  expect((await call('anchor/regenerate', { strategy: 'source_edit' })).status).toBe(400);
  expect((await call('produce', { confirmSourceEdit: true, confirmClips: true, confirmedPlan: plan,
    planVersion: plan.planVersion, confirmedQuote: productionQuoteKey(db.getJob(job.id)!, configStore.getResolved()) })).status).toBe(409);
  addInput(db, job, 'anchor_image');
  addInput(db, job, 'ref_video');
  expect((await call('plan', { plan }, 'PATCH')).status).toBe(200);
  expect(db.getJob(job.id)!.estimate).toBeTruthy();
  expect((await call('', { anchorStrategy: 'source_edit', autoRun: true }, 'PATCH')).status).toBe(200);
  expect(db.getJob(job.id)).toMatchObject({ anchorStrategy: 'source_edit', autoRun: false, plan: null,
    estimate: null, result: null, status: 'draft' });
  expect(db.getAssetByRole(job.id, 'anchor_image')).toBeNull();
  expect((await call('plan', { plan }, 'PATCH')).status).toBe(409);
  expect((await call('anchor/regenerate', { strategy: 'creative' })).status).toBe(400);
  expect(generate).not.toHaveBeenCalled();
  const analyze = vi.spyOn(pipeline, 'runAnalyzeStage').mockResolvedValue();
  expect((await call('analyze')).status).toBe(400);
  expect(analyze).not.toHaveBeenCalled();
  addInput(db, job, 'person_image');
  for (const trimEndSec of [3.9, 15.1]) {
    expect((await call('', { trimEndSec }, 'PATCH')).status).toBe(200);
    expect((await call('analyze')).status).toBe(400);
  }
  expect((await call('', { trimEndSec: 15 }, 'PATCH')).status).toBe(200);
  expect((await call('analyze')).status).toBe(202);
  expect(analyze).toHaveBeenCalledTimes(1);
});

it.each([[.1, 4.1], [1.1, 16.1]])('accepts an exact edit boundary from %s to %s', async (trimStartSec, trimEndSec) => {
  const { db, job, call, pipeline } = await setup();
  addInput(db, job, 'ref_video');
  addInput(db, job, 'person_image');
  const analyze = vi.spyOn(pipeline, 'runAnalyzeStage').mockResolvedValue();
  expect((await call('', { anchorStrategy: 'source_edit', trimStartSec, trimEndSec }, 'PATCH')).status).toBe(200);
  expect((await call('analyze')).status).toBe(202);
  expect(analyze).toHaveBeenCalledTimes(1);
});

it('preserves the bound source edit inputs and measured shot count when editing only the prompt', async () => {
  const { db, job, call, plan, confirmation, configStore } = await setupEdit();
  const shot = plan.shots[0]!;
  for (const patch of [{ shotCount: 1 }, { referenceDurationSec: 5 }, { editInputKey: 'b'.repeat(64) },
    { shots: [{ ...shot, seconds: 5 }] }, { shots: [shot, { ...shot, id: 'extra' }] }, { referenceShots: [] }]) {
    expect((await call('plan', { plan: { ...plan, ...patch } }, 'PATCH')).status).toBe(409);
  }
  expect((await call('plan', { plan, voiceMode: 'clone_narration' }, 'PATCH')).status).toBe(400);
  expect((await call('', { voiceMode: 'clone_narration' }, 'PATCH')).status).toBe(400);
  const changed = { ...plan, shots: [{ ...shot, prompt: '只替换杯子' }] };
  expect((await call('plan', { plan: { ...changed, editInputKey: undefined } }, 'PATCH')).status).toBe(200);
  const saved = db.getJob(job.id)!;
  expect(saved.plan?.planVersion).not.toBe(plan.planVersion);
  expect(saved.plan).toEqual({ ...changed, planVersion: saved.plan!.planVersion });
  expect((await call('plan', { plan }, 'PATCH')).status).toBe(409);
  expect(saved.estimate?.items).toHaveLength(1);
  expect(saved.estimate?.items[0]).toMatchObject({ clipId: 'source-edit', estimatedCny: null });
  expect(saved.estimate?.omittedCosts?.join('')).not.toMatch(/LLM|定妆/);
  const confirmedQuote = productionQuoteKey(saved, configStore.getResolved());
  expect((await call('produce', { ...confirmation, confirmedQuote })).status).toBe(409);
  const fresh = { ...confirmation, confirmedQuote, confirmedPlan: saved.plan, planVersion: saved.plan!.planVersion };
  const { preflight } = await (await call('edit-preflight', fresh)).json() as { preflight: { ticket: string } };
  expect((await call('produce', { ...fresh, editTicket: preflight.ticket })).status).toBe(202);
});

it('checks every source edit confirmation and binds the queued job to the confirmed plan and quote', async () => {
  const { call, confirmation, plan, produce, db, job, configStore } = await setupEdit();
  for (const key of Object.keys(confirmation)) {
    expect((await call('produce', { ...confirmation, [key]: undefined })).status, key).toBe(409);
  }
  expect((await call('produce', { ...confirmation, confirmedPlan: { ...plan, editInputKey: 'b'.repeat(64) } })).status).toBe(409);
  expect(produce).not.toHaveBeenCalled();
  expect((await call('produce', confirmation)).status).toBe(409);
  const response = await call('edit-preflight', confirmation);
  expect(response.status).toBe(200);
  const { preflight } = await response.json() as { preflight: { ticket: string } };
  expect(preflight).toMatchObject({ mode: 'quoted', estimated: '2', reserve: '3' });
  expect(JSON.stringify(preflight)).not.toContain('private-quote');
  expect((await call('produce', { ...confirmation, editTicket: 'wrong' })).status).toBe(409);
  expect((await call('produce', { ...confirmation, editTicket: preflight.ticket })).status).toBe(202);
  expect(produce).toHaveBeenCalledTimes(1);
  const confirmed = produce.mock.calls[0]![3]!;
  const queued = db.getJob(job.id)!;
  const config = configStore.getResolved();
  expect(confirmed(queued, config)).toBe(true);
  expect(confirmed({ ...queued, anchorStrategy: 'raw_original' }, config)).toBe(false);
  expect(confirmed({ ...queued, models: { ...queued.models, video: 'changed' } }, config)).toBe(false);
  expect(confirmed({ ...queued, plan: { ...plan, shots: [{ ...plan.shots[0]!, prompt: 'changed' }] } }, config)).toBe(false);
  expect(confirmed({ ...queued, assets: queued.assets!.filter(a => a.role !== 'person_image') }, config)).toBe(false);
});

it('keeps a reviewed edit for a repeated selection and accepts a newly confirmed quote without a price cap', async () => {
  const { db, job, call, plan, confirmation, configStore } = await setupEdit();
  expect((await call('', { anchorStrategy: 'source_edit', trimEndSec: 6.001 }, 'PATCH')).status).toBe(200);
  expect(db.getJob(job.id)).toMatchObject({ plan, trimEndSec: 6 });
  const expensive = db.updateJob(job.id, { estimate: { currency: 'CNY', items: [
    { clipId: 'source-edit', label: '编辑', model: 'video', detail: '6s', estimatedCny: 100000 },
  ], totalCny: 100000 } })!;
  expect((await call('produce', confirmation)).status).toBe(409);
  const confirmedQuote = productionQuoteKey(expensive, configStore.getResolved());
  const { preflight } = await (await call('edit-preflight', { ...confirmation, confirmedQuote })).json() as { preflight: { ticket:string } };
  expect((await call('produce', { ...confirmation, confirmedQuote, editTicket:preflight.ticket })).status).toBe(202);
});

it('invalidates edits on a missing or replaced target and on changing back to replication', async () => {
  const { db, job, call, plan, confirmation, produce, ordinary } = await setupEdit();
  rmSync(join(job.workDir, 'inputs/person_image.png'));
  expect((await call('produce', confirmation)).status).toBe(409);
  expect((await call('upload?role=person_image&filename=target.png', { image: 'new' })).status).toBe(200);
  expect(db.getJob(job.id)).toMatchObject({ plan: null, estimate: null, status: 'draft' });
  expect(db.getAssetByRole(job.id, 'ref_video')).toBeTruthy();
  expect(db.getAssetByRole(job.id, 'person_image')).toBeTruthy();
  expect((await call('plan', { plan }, 'PATCH')).status).toBe(409);
  db.updateJob(job.id, { plan });
  expect((await call('', { anchorStrategy: 'creative' }, 'PATCH')).status).toBe(200);
  expect(db.getJob(job.id)).toMatchObject({ anchorStrategy: 'creative', plan: null, estimate: null, status: 'draft' });
  expect((await call('plan', { plan }, 'PATCH')).status).toBe(409);
  expect((await call('plan', { plan: ordinary }, 'PATCH')).status).toBe(409);
  expect(produce).not.toHaveBeenCalled();
});

it('keeps the measured map on save and rejects stale or missing cost confirmation before queuing', async () => {
  const { job, plan, call, produce, db, configStore } = await setup();
  expect((await call('plan', { plan }, 'PATCH')).status).toBe(200);
  expect(db.getJob(job.id)?.plan?.referenceShots).toEqual(plan.referenceShots);
  expect((await call('produce')).status).toBe(409);
  const saved = db.getJob(job.id)!;
  const confirmation = { planVersion: plan.planVersion, confirmedPlan: plan, confirmClips: true,
    confirmedQuote: productionQuoteKey(saved, configStore.getResolved()), redoClipIds: [plan.shots[0]!.id] };
  db.updateJob(job.id, { models: { ...saved.models, video: 'changed' } });
  expect((await call('produce', confirmation)).status).toBe(409);
  db.updateJob(job.id, { models: saved.models });
  expect((await call('produce', { ...confirmation, planVersion: 'old' })).status).toBe(409);
  expect((await call('produce', { ...confirmation, redoClipIds: ['missing'] })).status).toBe(400);
  const changed = structuredClone(plan);
  changed.shots[0]!.prompt = 'edited';
  expect((await call('produce', { ...confirmation, confirmedPlan: changed })).status).toBe(409);
  expect(produce).not.toHaveBeenCalled();
  expect((await call('produce', confirmation)).status).toBe(202);
  expect(produce).toHaveBeenCalledWith(job.id, expect.any(AbortSignal), confirmation.redoClipIds, expect.any(Function));
});

it('stops a queued batch before generation if its confirmed provider changed', async () => {
  const { queue, job, plan, call, produce, configStore, db, runner } = await setup();
  produce.mockRestore();
  let release!: () => void;
  queue.enqueue({ jobId: 'busy', run: () => new Promise<void>(resolve => { release = resolve; }) });
  const confirmation = { planVersion: plan.planVersion, confirmedPlan: plan, confirmClips: true,
    confirmedQuote: productionQuoteKey(db.getJob(job.id)!, configStore.getResolved()) };
  expect((await call('produce', confirmation)).status).toBe(202);
  expect(queue.stats().queued).toBe(1);
  configStore.update({ baseUrl: 'https://other.example.invalid', apiKey: 'fixture-next' });
  release();
  await vi.waitFor(() => expect(queue.isBusy(job.id)).toBe(false));
  expect(db.getJob(job.id)?.status).toBe('awaiting_confirm');
  expect(runner).not.toHaveBeenCalled();
  expect((await call('produce', confirmation)).status).toBe(409);
});

it('checks the rendered script despite later edits and evicts evidence from replaced files in both list and detail', async () => {
  const { job, plan, db, call, jobs, out } = await setup();
  const spoken = { ...plan, beats: [{ index: 0, startSec: 0, endSec: 1, newText: '茶', originalText: '茶' }] };
  db.updateJob(job.id, { plan: spoken, result: { ...db.getJob(job.id)!.result, speechShare: 0.4, limitations: ['旧片'] } });
  expect((await call('quality/recheck')).status).toBe(200);
  expect((await call('plan', { plan }, 'PATCH')).status).toBe(200);
  expect((await call('quality/recheck')).status).toBe(200);
  expect(db.getJob(job.id)?.result?.quality?.status).toBe('needs_iteration');
  writeFileSync(out, 'initial');
  expect((await call('quality/recheck')).status).toBe(200);
  expect(db.getJob(job.id)?.result?.speechShare).toBe(0.4);
  writeFileSync(out, 'replacement');
  const list = await (await fetch(jobs)).json() as { jobs: JobRecord[] };
  const detail = await (await fetch(jobs + '/' + job.id)).json() as { job: JobRecord };
  for (const row of [list.jobs[0]!, detail.job]) {
    expect(row.result?.quality).toBeUndefined();
    expect(row.result?.speechShare).toBeUndefined();
    expect(row.result?.durationSec).toBeUndefined();
    expect(row.result?.limitations).toBeUndefined();
  }
  expect((await call('quality/recheck')).status).toBe(200);
  const fresh = db.getJob(job.id)!.result!;
  expect(fresh.speechShare).toBeUndefined();
  expect(fresh.quality?.reasons.join('')).not.toContain('覆盖率低于');
});

it('blocks an opposite direction on list, detail and approval, then remeasures on correction without generating', async () => {
  const vision = { reverse: true };
  const { job, db, jobs, call, produce, out } = await setup(0.99, vision);
  expect((await call('quality/recheck')).status).toBe(200);
  const failed = db.getJob(job.id)!.result!.quality!;
  const list = await (await fetch(jobs)).json() as { jobs: JobRecord[] };
  const detail = await (await fetch(jobs + '/' + job.id)).json() as { job: JobRecord };
  for (const q of [failed, list.jobs[0]!.result!.quality!, detail.job.result!.quality!]) {
    expect(q.status).toBe('needs_iteration');
    expect(q.shots![1]!.visual?.[0]?.otherDirection).toBe('left');
    expect(q.issues[0]?.repairs?.['host-seg-02']).toContain('向右');
    expect(q.canApprove).toBeFalsy();
  }
  expect(db.getJob(job.id)?.result?.limitations).toContain(QUALITY_DELIVERY_BLOCK);
  expect((await call('quality/approve', failed)).status).toBe(409);
  writeFileSync(out, 'corrected');
  vision.reverse = false;
  expect((await call('quality/recheck')).status).toBe(200);
  expect(db.getJob(job.id)!.result!.quality).toMatchObject({ status: 'accepted', issues: [] });
  expect(db.getJob(job.id)?.result?.limitations ?? []).not.toContain(QUALITY_DELIVERY_BLOCK);
  expect(produce).not.toHaveBeenCalled();
});

it('never assigns a previously rendered host to an insert moved after export', async () => {
  const { job, plan, db, call, runner } = await setup(.99);
  const insert = { id: 'insert', kind: 'broll' as const, mode: 'cutaway' as const, seconds: 4, aspect: '9:16',
    prompt: '茶', splitStartSec: 0, splitEndSec: 3 };
  plan.shots.push(insert);
  db.updateJob(job.id, { plan });
  expect((await call('quality/recheck')).status).toBe(200);
  const prior = db.getJob(job.id)!.result!.quality!;
  expect(prior.shots![0]!.visual![0]!.clipId).toBe('insert');
  Object.assign(insert, { splitStartSec: 3, splitEndSec: 6 });
  expect((await call('plan', { plan }, 'PATCH')).status).toBe(200);
  runner.mockClear();
  const review = await call('quality/recheck');
  expect(review.status).toBe(409);
  expect(await review.text()).toContain('重新渲染');
  expect((await call('quality/approve', prior)).status).toBe(409);
  expect(runner).not.toHaveBeenCalled();
  Object.assign(insert, { splitStartSec: 0, splitEndSec: 3 });
  expect((await call('plan', { plan }, 'PATCH')).status).toBe(200);
  expect((await call('quality/recheck')).status).toBe(200);
});

it('refuses manual approval of hard similarity failures even for a current report and unchanged file', async () => {
  const { job, db, call } = await setup(0.5);
  expect((await call('quality/recheck')).status).toBe(200);
  const report = db.getJob(job.id)!.result!.quality!;
  expect(report).toMatchObject({ status: 'needs_iteration', composite: 0.5 });
  expect(report.canApprove).toBeFalsy();
  expect((await call('quality/approve', report)).status).toBe(409);
});

it('expires a source edit approval without the paired target check, but keeps ordinary visual stamps', async () => {
  const { job, db, jobs, call, plan, produce } = await setupEdit();
  const edited = db.updateJob(job.id, { plan, status: 'completed', stage: 'done',
    result: { outputMp4Url: '/project/out/final.mp4' } })!;
  const legacy = visualStamp({ ...edited, assets: db.listAssets(job.id), anchorStrategy: 'raw_original' });
  expect((await call('quality/recheck')).status).toBe(200);
  const current = db.getJob(job.id)!.result!;
  expect(current.quality?.visualStamp).not.toBe(legacy);
  const stale = { ...current.quality!, visualStamp: legacy, canApprove: true, status: 'needs_review' as const };
  db.updateJob(job.id, { result: { ...current, quality: stale } });
  expect((await call('quality/approve', stale)).status).toBe(409);
  db.updateJob(job.id, { result: { ...current, quality: { ...stale, status: 'accepted', canApprove: false } } });
  const detail = await (await fetch(jobs + '/' + job.id)).json() as { job: JobRecord };
  expect(detail.job.result?.quality?.status).toBe('needs_review');
  expect(detail.job.result?.quality?.reasons.join('')).toContain('重新质检');
  expect(produce).not.toHaveBeenCalled();
});

it('expires approvals and pending review permissions made under the old thresholds on list, detail and approve', async () => {
  const { job, db, call, jobs } = await setup();
  expect((await call('quality/recheck')).status).toBe(200);
  const prior = db.getJob(job.id)!.result!;
  const stale = { ...prior.quality!, policyVersion: undefined, composite: 0.646 };
  db.updateJob(job.id, { result: { ...prior, quality: { ...stale, status: 'accepted' } } });
  const list = await (await fetch(jobs)).json() as { jobs: JobRecord[] };
  const detail = await (await fetch(jobs + '/' + job.id)).json() as { job: JobRecord };
  for (const row of [list.jobs[0]!, detail.job]) {
    expect(row.result?.quality?.status).toBe('needs_review');
    expect(row.result?.quality?.canApprove).toBeFalsy();
    expect(row.result?.quality?.reasons.join('')).toContain('重新质检');
    expect(row.result?.quality?.shots?.some(s => s.status === 'accepted')).toBe(false);
  }
  db.updateJob(job.id, { result: { ...prior, quality: stale } });
  expect((await call('quality/approve', stale)).status).toBe(409);
  expect((await call('quality/recheck')).status).toBe(200);
  expect(db.getJob(job.id)!.result?.quality?.policyVersion).toBe(4);
  db.updateJob(job.id, { result: { ...prior, quality: { ...prior.quality!, policyVersion: 3, status: 'accepted' } } });
  const previous = await (await fetch(jobs + '/' + job.id)).json() as { job: JobRecord };
  expect(previous.job.result!.quality!.status).toBe('needs_review');
  expect(previous.job.result!.quality!.canApprove).toBeFalsy();
});

it('expires visual approval on a same-path anchor replacement, removal and composition change', async () => {
  const { job, db, call, jobs, plan } = await setup();
  const relPath = 'anchor.png';
  const register = (id: string) => {
    writeFileSync(join(job.workDir, relPath), id);
    db.upsertAsset({ id, role: 'anchor_image', relPath, jobId: job.id, filename: relPath, mime: 'image/png', sizeBytes: id.length });
  };
  register('first');
  for (const change of [
    () => register('second'), () => db.deleteAssetsByRoles(job.id, ['anchor_image']),
    () => db.updateJob(job.id, { plan: { ...plan, shots: [...plan.shots, {
      id: 'insert', kind: 'broll', mode: 'cutaway', seconds: 4, aspect: '9:16', prompt: '', splitStartSec: 3, splitEndSec: 6,
    }] } }),
  ]) {
    expect((await call('quality/recheck')).status).toBe(200);
    const report = db.getJob(job.id)!.result!.quality!;
    expect(report.canApprove).toBe(true);
    change();
    const list = await (await fetch(jobs)).json() as { jobs: JobRecord[] };
    const detail = await (await fetch(jobs + '/' + job.id)).json() as { job: JobRecord };
    for (const row of [list.jobs[0]!, detail.job]) {
      expect(row.result!.quality?.canApprove).toBeFalsy();
      expect(row.result!.quality?.basis).toEqual(report.basis);
    }
    expect((await call('quality/approve', report)).status).toBe(409);
  }
});

it('rechecks locally and accepts a manual verdict only once for the reviewed bytes', async () => {
  const { job, db, call, out, runner, produce } = await setup();
  const recheck = async () => {
    const res = await call('quality/recheck');
    expect(res.status).toBe(200);
    const { quality } = db.getJob(job.id)!.result!;
    expect(quality).toMatchObject({ status: 'needs_review', canApprove: true, composite: 0.8 });
    return { checkedAt: quality!.checkedAt, artifactHash: quality!.artifactHash };
  };
  const before = await recheck();
  writeFileSync(out, 'changed');
  expect((await call('quality/approve', before)).status).toBe(409);
  const after = await recheck();
  expect((await call('quality/approve', before)).status).toBe(409);
  expect((await call('quality/approve', after)).status).toBe(200);
  expect(db.getJob(job.id)!.result?.quality).toMatchObject({ status: 'accepted', manual: true });
  expect((await call('quality/approve', after)).status).toBe(409);
  expect(produce).not.toHaveBeenCalled();
  expect(runner.mock.calls.map(([, args]) => args[0] === '-I' ? 'vision' : args[2]).filter(Boolean))
    .toEqual(['compare', 'vision', 'look', 'compare', 'vision', 'look']);
});

it('keeps a pending Studio sync reason on sync, list and detail when automatic review is unavailable', async ctx => {
  try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); } catch { return ctx.skip(); }
  const { job, jobs, db, call, runner } = await setup();
  db.updateJob(job.id, { plan: null });
  const exports = join(job.workDir, 'project/.studio/exports');
  mkdirSync(exports, { recursive: true });
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=blue:s=120x200:d=1', join(exports, 'pending.mp4')]);
  const response = await call('studio/sync');
  expect(response.status).toBe(200);
  const synced = await response.json() as { job: JobRecord };
  const list = await (await fetch(jobs)).json() as { jobs: JobRecord[] };
  const detail = await (await fetch(jobs + '/' + job.id)).json() as { job: JobRecord };
  for (const row of [synced.job, list.jobs[0], detail.job, db.getJob(job.id)]) {
    const report = row!.result!.quality!;
    expect(report.reasons).toEqual(['Studio 已同步，成片需要重新质检。']);
    expect(report).toMatchObject({ source: 'studio', status: 'needs_review', policyVersion: QUALITY_POLICY_VERSION });
    expect(report.canApprove).toBeFalsy();
  }
  expect((await call('quality/approve', synced.job.result!.quality!)).status).toBe(409);
  expect(runner).not.toHaveBeenCalled();
});

it('preserves pending reasons for older placeholders without granting approval', async () => {
  const { job, jobs, db, call } = await setup();
  const current = db.getJob(job.id)!.result!;
  for (const reason of ['Studio 已同步，成片需要重新质检。', '成片已变更或无法读取，请重新验收。']) {
    db.updateJob(job.id, { result: { ...current, quality: {
      status: 'needs_review', checkedAt: job.updatedAt, reasons: [reason], issues: [],
    } } });
    const detail = await (await fetch(jobs + '/' + job.id)).json() as { job: JobRecord };
    expect(detail.job.result!.quality!.reasons).toEqual([reason]);
    expect((await call('quality/approve', detail.job.result!.quality!)).status).toBe(409);
  }
});

it('repairs stale per-shot pass labels on read without changing valid shots or rewriting the saved report', async () => {
  const { job, jobs, db, call } = await setup();
  expect((await call('quality/recheck')).status).toBe(200);
  const current = db.getJob(job.id)!.result!;
  const quality = current.quality!;
  for (const shot of quality.shots!) delete shot.outputAtSec;
  delete quality.shots![1]!.motionEvents;
  delete quality.motionEvents;
  quality.canApprove = false;
  quality.reasons = ['逐镜运动事件证据缺失或与总数不符，请更新本地 CLI 后重新质检。'];
  db.updateJob(job.id, { result: current });
  const list = await (await fetch(jobs)).json() as { jobs: JobRecord[] };
  const detail = await (await fetch(jobs + '/' + job.id)).json() as { job: JobRecord };
  for (const row of [list.jobs[0]!, detail.job]) {
    const report = row.result!.quality!;
    expect(report.shots!.map(s => s.status)).toEqual(['accepted', 'needs_review']);
    expect(report.issues).toContainEqual(expect.objectContaining({ shot: 2, reason: expect.stringContaining('证据') }));
    expect(report.canApprove).toBeFalsy();
  }
  expect(db.getJob(job.id)!.result!.quality!.shots![1]!.status).toBe('accepted');
  expect((await call('quality/approve', quality)).status).toBe(409);
});

it('invalidates the old acceptance and reviews the actual Studio export on sync', async ctx => {
  try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); } catch { return ctx.skip(); }
  const { job, db, call, produce } = await setup();
  expect((await call('quality/recheck')).status).toBe(200);
  const old = db.getJob(job.id)!.result!.quality!;
  const receipt = { checkedAt: old.checkedAt, artifactHash: old.artifactHash };
  expect((await call('quality/approve', receipt)).status).toBe(200);
  const exports = join(job.workDir, 'project/.studio/exports');
  mkdirSync(exports, { recursive: true });
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=red:s=120x200:d=6', join(exports, 'fresh.mp4')]);
  expect((await call('studio/sync')).status).toBe(200);
  const quality = db.getJob(job.id)!.result!.quality!;
  expect(quality).toMatchObject({ status: 'needs_review', source: 'studio', composite: 0.8 });
  expect(quality.artifactHash).not.toBe(old.artifactHash);
  expect(quality.manual).toBeUndefined();
  expect((await call('quality/approve', receipt)).status).toBe(409);
  expect(produce).not.toHaveBeenCalled();
});

it('allows a portrait analysis only for people, without enabling paid generation', async () => {
  const { call, pipeline, plan } = await setupEdit();
  const analyze = vi.spyOn(pipeline, 'runAnalyzeStage').mockResolvedValue();
  const produce = vi.spyOn(pipeline, 'runProduceStage').mockResolvedValue();
  expect((await call('plan', { plan: { ...plan, portraitEdit: true } }, 'PATCH')).status).toBe(409);
  expect((await call('analyze', { portraitEdit: true })).status).toBe(400);
  expect((await call('', { editTarget: 'person' }, 'PATCH')).status).toBe(200);
  expect((await call('analyze', { portraitEdit: 'yes' })).status).toBe(400);
  expect(analyze).not.toHaveBeenCalled();
  expect((await call('analyze', { portraitEdit: true })).status).toBe(202);
  expect(analyze).toHaveBeenCalledWith(expect.any(String), expect.any(AbortSignal), '', true);
  expect(produce).not.toHaveBeenCalled();
});


it('binds visual director consent to the provider, uploaded video, exact trim and vision catalog', async () => {
  const { call, pipeline, jobs, db, job, configStore } = await setupEdit();
  const analyze = vi.spyOn(pipeline, 'runAnalyzeStage').mockResolvedValue();
  await call('', { editTarget: 'person' }, 'PATCH');
  const { directorScope } = await (await fetch(jobs.replace('/jobs','/maas/models'))).json() as {directorScope?:string};
  expect(directorScope).toBeTruthy();
  const confirmVision = { model: 'vision-test', scope: directorScope, asset: 'ref_video', start: 0, end: 6,
    updatedAt: db.getJob(job.id)!.updatedAt };
  const run = (vision: unknown) => call('analyze', { portraitEdit:true, director:true, confirmVision:vision });
  expect((await call('analyze',{ confirmVision })).status).toBe(400);
  for (const bad of [{ asset:'other' },{ start:1 },{ end:5 },{ scope:'other' },{ model:'other' },{ updatedAt:'stale' }]) {
    expect((await run({ ...confirmVision, ...bad })).status).toBe(409);
  }
  expect(analyze).not.toHaveBeenCalled();
  expect((await run(confirmVision)).status).toBe(202);
  expect(analyze).toHaveBeenCalledWith(job.id, expect.any(AbortSignal), '', true,
    expect.objectContaining({ model:'vision-test' }));
  const verify = analyze.mock.calls[0]![4]!.verifyConsent!;
  const original = configStore.getResolved();
  expect(verify(original)).toBe(true);
  configStore.update({ baseUrl:'https://other.example.invalid', apiKey:'other' });
  const captured = configStore.getResolved();
  expect(verify(original)).toBe(false);
  configStore.update({ baseUrl:original.baseUrl, apiKey:original.apiKey });
  expect(verify(captured)).toBe(false);
  expect((await run(confirmVision)).ok).toBe(false);
});

it('keeps local direction independent of paid analysis and automatic production', async () => {
  const { call, pipeline, job, produce } = await setupEdit();
  const analyze = vi.spyOn(pipeline, 'runAnalyzeStage').mockResolvedValue();
  await call('', { editTarget:'person' }, 'PATCH');
  expect((await call('analyze', { portraitEdit:true, director:true })).status).toBe(202);
  expect(analyze).toHaveBeenCalledWith(job.id, expect.any(AbortSignal), '', true, {});
  expect(produce).not.toHaveBeenCalled();
});

it('reuses a portrait track only for the same verified clip bytes, trim, portrait and selection', async () => {
  const { db, job } = await setupEdit();
  const box = {assetId:'ref_video',atSec:1,x:.1,y:.1,w:.8,h:.8};
  const current = db.updateJob(job.id, { editTarget:'person', editBox:box })!;
  const run = (n:number) => [...Array(Math.floor(n/255)).fill(255), n%255];
  const mask = Buffer.from([...run(384*100+120),100,...run(384*116-220)]).toString('base64');
  const track = { label:0, segmentation:'sam2' as const, points:Array.from({length:48},(_,i)=>({
    t:i/8,box:[.1,.1,.8,.8] as [number,number,number,number], others:[], mask,
  })) };
  const plan = sourceEditPlan(current,6,2,1080,1920,'9:16',track,undefined,true);
  const prior = { ...current,plan };
  expect(reusablePortrait(prior)?.track).toBe(track);
  expect(reusablePortrait({ ...prior,trimEndSec:5 })).toBeUndefined();
  expect(reusablePortrait({ ...prior,editBox:{...box,atSec:2} })).toBeUndefined();
  writeFileSync(join(job.workDir,'inputs/ref-clip.mp4'),'different');
  expect(reusablePortrait(prior)).toBeUndefined();
  writeFileSync(join(job.workDir,'inputs/ref-clip.mp4'),'input');
  writeFileSync(join(job.workDir,'inputs/person_image.png'),'different');
  expect(reusablePortrait(prior)).toBeUndefined();
});


it('refuses stale director mode switches and uploads before destroying another window’s plan', async () => {
  const { call, job, db, jobs } = await setupEdit();
  const old = db.getJob(job.id)!;
  const current = db.updateJob(job.id, { editTarget:'object', topic:'new' })!;
  expect((await call('', { editTarget:'person', anchorStrategy:'source_edit',
    selectionContext:selectionContext(old) },'PATCH')).status).toBe(409);
  const upload = await fetch(jobs + '/' + job.id + '/upload?role=person_image&filename=target.png',
    { method:'POST',headers:{'X-Workbench-Revision':'stale'},body:'different' });
  expect(upload.status).toBe(409);
  expect(db.getJob(job.id)?.plan).toEqual(current.plan);
  expect(db.getJob(job.id)?.editTarget).toBe('object');
});

it('requires the original selection for source-edit recipes with both null and populated boxes', async () => {
  const { db, job, call } = await setupEdit();
  const recipe = createRecipeForPreset('product_swap');
  const current = selectionContext(db.getJob(job.id)!);
  const patch = { recipe, anchorStrategy: 'source_edit', editTarget: 'object', voiceMode: 'native_host', editBox: null };
  expect((await call('', patch, 'PATCH')).status).toBe(409);
  expect((await call('', { ...patch, selectionContext: current }, 'PATCH')).status).toBe(200);
  const editBox = { assetId: 'ref_video', atSec: 1, x: .15, y: .2, w: .25, h: .5 };
  recipe.layers[0]!.editBox = editBox;
  expect((await call('', { ...patch, editBox, selectionContext: current }, 'PATCH')).status).toBe(409);
  expect((await call('', { ...patch, editBox, selectionContext: selectionContext(db.getJob(job.id)!) }, 'PATCH')).status).toBe(200);
  expect(db.getJob(job.id)).toMatchObject({ editBox, recipe: { layers: [{ editBox }] } });
});

it('rejects changes to the unused whole-clip prompt for layered mux while permitting unchanged plans and joint edits', async () => {
  const { db, job, call, plan } = await setupEdit();
  const recipe = createRecipeForPreset('portrait_and_product');
  plan.layerStrategyResolved = 'layered_mux';
  plan.layerPrompts = { 'layer-person-1': 'person', 'layer-product-1': 'product' };
  db.updateJob(job.id, { recipe, plan });
  const patch = (prompt: string) => call('plan', { plan: { ...plan, shots: [{ ...plan.shots[0], prompt }] } }, 'PATCH');
  expect((await patch(plan.shots[0]!.prompt)).status).toBe(200);
  expect(db.getJob(job.id)?.estimate?.items.map(item => item.label)).toEqual(
    recipe.layers.map((layer, i) => `图层 ${i + 1} · ${layer.label} · 视频输出`),
  );
  expect((await patch('unused edit')).status).toBe(409);
  expect(db.getJob(job.id)?.plan).toEqual(plan);
  plan.layerStrategyResolved = 'joint_single_call';
  db.updateJob(job.id, { plan });
  expect((await patch('joint edit')).status).toBe(200);
  expect(db.getJob(job.id)?.estimate?.items).toMatchObject([{ label: '原视频编辑输出' }]);
  expect(db.getJob(job.id)?.plan?.shots[0]?.prompt).toBe('joint edit');
});
