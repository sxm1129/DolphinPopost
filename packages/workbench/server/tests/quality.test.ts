import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { JobRecord } from '../../shared/types.ts';
import type { ChildRunner } from '../pipeline.ts';
import { assessQuality } from '../quality.ts';
import { mapReferenceShots } from '../reference-shots.ts';
import { QUALITY_POLICY_VERSION } from '../../shared/types.ts';

const root = () => mkdtempSync(join(tmpdir(), 'wb-quality-'));
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const hash = createHash('sha256').update('render').digest('hex');
const output = 'project/out/final.mp4';
const ok = (data: object, code = 0) => ({ code, stderr: '', stdout: 'diagnostic\n' + JSON.stringify({ ok: true, ...data }) });
const reviewed = { deliverable: true, review: { unseen: [], worstUnseen: [], compared: true } };
const match = { subject: 0.96, semantic: 0.97, direction: 'right', otherDirection: 'right', phase: 0.5, reversed: false };

function fixture() {
  const workDir = root();
  dirs.push(workDir);
  mkdirSync(join(workDir, 'project/out'), { recursive: true });
  writeFileSync(join(workDir, output), 'render');
  const job: JobRecord = {
    id: 'j', workDir, title: '', topic: '', voiceMode: 'native_host', autoRun: false,
    trimStartSec: 0, trimEndSec: 6, refVideoDurationSec: 6, refAudioText: '', anchorStrategy: 'faithful_bg',
    models: { llm: '', image: '', video: '', videoResolution: '480P', tts: '' },
    status: 'rendering', stage: 'render', createdAt: '', updatedAt: '', result: null, errorMessage: null, estimate: null,
    plan: { referenceDurationSec: 6, shotCount: 3, beats: [], shots: [], anchorPrompt: '', hasSplitScreen: false },
  };
  const compare = {
    ...reviewed, composite: 0.96,
    dimensions: {
      structure: { score: 1, n: 2, detail: { reference: 2, other: 2, paired: 2, offset: 0 } },
      transitions: { score: 1, n: 2 }, motion: { score: 0.7, n: 2, detail: { reference: 2, other: 2 } }, camera: { score: 0, n: 0 },
      picture: { score: 0.9, n: 144 }, colour: { score: 0.8, n: 3 }, rhythm: { score: 1, n: 61 },
    },
    shots: [1, 2, 3].map(shot => ({
      shot, score: 0.9, paired: 'cuts', by: 'picture', at: { other: shot * 2 - 1 },
      scores: { picture: 0.9, colour: 0.9, motion: 0.9 },
      motionEvents: { reference: Number(shot < 3), other: Number(shot < 3), matched: Number(shot < 3), missed: [] as object[] },
      reference: { from: shot * 2 - 2, to: shot * 2 }, other: { from: shot * 2 - 2, to: shot * 2 },
    })),
  };
  const calls: string[][] = [];
  const controller = new AbortController();
  const env = { POPOST_API_KEY: 'test-sentinel', MAAS_API_KEY: 'test-sentinel', popost_llm_key: 'test-sentinel' };
  const run = (runner: ChildRunner, extra: Partial<Parameters<typeof assessQuality>[0]> = {}) => assessQuality({
    job, cliPath: 'cli', durationSec: 6, env, signal: controller.signal,
    vision: async spans => spans.map((_, index) => ({ index, ...match })), ...extra,
    runner: (cmd, args, opts) => {
      calls.push(args.slice(2));
      expect(opts?.cwd).toBe(workDir);
      expect(Object.values(opts?.env ?? {})).not.toContain('test-sentinel');
      return runner(cmd, args, opts);
    },
  });
  const success: ChildRunner = async (_, args) => ok(args[2] === 'compare' ? compare : reviewed);
  return { run, success, job, compare, controller, calls };
}

it.each([
  [{ subject: 0.52 }, '主体'],
  [{ otherDirection: 'left' }, '向右'],
  [{ semantic: 0.45 }, '语义'],
  [{ reversed: true }, '先后顺序'],
  [{ temporal: 'frozen', direction: 'unknown', otherDirection: 'still' }, '定格'],
  [{ temporal: 'mirrored', direction: 'unknown', otherDirection: 'unknown' }, '镜像'],
  [{ subject: .77, semantic: .79, pairedFloor: .79 }, '主体'],
  [{ continuity: 0.56 }, '沿用'],
] as const)('rejects an isolated visual mismatch despite an excellent overall score: %j', async (delta, hint) => {
  const { run, success, compare, job } = fixture();
  job.plan!.referenceShots = [{ shot: 2, fromSec: 2, toSec: 4, clipIds: ['a', 'b'], cue: '' }];
  job.plan!.shots = ['a', 'b'].map((id, i) => ({
    id, kind: 'host_talk', seconds: 4, aspect: '9:16', prompt: '', timelineStartSec: 2 + i, timelineEndSec: 3 + i,
  }));
  compare.shots[1]!.other = { from: 2, to: 3.6 };
  const { quality } = await run(success, {
    vision: async spans => spans.map((_, index) => ({ index, ...match, ...(index === 2 ? delta : {}) })),
  });
  expect(quality.status).toBe('needs_iteration');
  expect(quality.canApprove).toBeFalsy();
  expect(quality.shots?.map(s => s.status)).toEqual(['accepted', 'needs_iteration', 'accepted']);
  expect(quality.issues[0]).toMatchObject({ shot: 2, atSec: 3.5, outputAtSec: 3.2 });
  expect(Object.keys(quality.issues[0]!.repairs!)).toEqual(['b']);
  expect(quality.issues[0]!.repairs!.b).toContain(hint);
  expect((await run(success)).quality.status).toBe('accepted');
});

it('fails closed on missing, duplicate, invalid or incomplete visual evidence without leaking child errors', async () => {
  const { run, success } = fixture();
  for (const result of [null, [], [0, 0, 2].map(index => ({ index, ...match })),
    [0, 1, 2].map(index => ({ index, ...match, semantic: NaN })),
    [0, 1, 2].map(index => ({ index, ...match, temporal: 'unsafe payload' })),
    [0, 1, 2].map(index => ({ index, ...match, pairedFloor: .2 })),
    [0, 1, 2].map(index => ({ index, ...match, otherDirection: 'unsafe payload' }))]) {
    const { quality } = await run(success, { vision: result && (async () => result) });
    expect(quality.status).toBe('needs_review');
    expect(quality.canApprove).toBeFalsy();
    expect(quality.shots!.some(s => s.status === 'needs_review')).toBe(true);
    expect(JSON.stringify(quality)).not.toContain('unsafe payload');
  }
});

it('uses measured temporal agreement only to resolve ambiguous motion, preserving independent gates', async () => {
  const { run, success } = fixture();
  for (const [change, expected] of [
    [{}, 'accepted'], [{ temporal: undefined }, 'needs_review'],
    [{ otherDirection: 'still' }, 'needs_review'],
    [{ subject: .77, semantic: .79, pairedFloor: .92 }, 'needs_review'],
    [{ subject: .77, semantic: .8, pairedFloor: .8 }, 'needs_review'],
    [{ direction: 'right', otherDirection: 'left' }, 'needs_iteration'],
    [{ semantic: .62 }, 'needs_iteration'], [{ reversed: true }, 'needs_iteration'],
    [{ action: '行走', otherAction: '跑步' }, 'needs_review'],
  ] as const) {
    const { quality } = await run(success, {
      vision: async spans => spans.map((_, index) => ({
        index, ...match, direction: 'unknown', otherDirection: 'unknown', temporal: 'aligned', ...change,
      })),
    });
    expect(quality.status, JSON.stringify(change)).toBe(expected);
    expect(quality.shots![0]!.status).toBe(expected);
  }
});

function sourceEditFixture() {
  const context = fixture();
  const { job } = context;
  job.anchorStrategy = 'source_edit';
  job.plan!.editInputKey = 'bound';
  job.plan!.shots = [{ id: 'source-edit', kind: 'host_talk', prompt: '更换商品', seconds: 6,
    timelineStartSec: 0, timelineEndSec: 6, aspect: '9:16' }];
  job.assets = (['anchor_image', 'person_image'] as const).map(role => ({
    id: role, role, relPath: role + '.png', createdAt: '', url: '', sizeBytes: 1, filename: role, mime: 'image/png', jobId: job.id,
  }));
  return context;
}

it('checks for target improvement on each edit, even for a close target and nearly exact copy', async () => {
  const { run, success } = sourceEditFixture();
  const edits = [{ before: .57, after: .97 }, { before: .96, after: .97 }, { before: .99, after: .96 }];
  const { quality } = await run(success, { vision: async spans => spans.map((s, index) =>
    ({ index, ...match, subject: .92, editMatch: s.sourceEdit ? edits[index] : undefined })) });
  expect(quality.status).toBe('needs_review');
  expect(quality.canApprove).toBe(true);
  expect(quality.shots?.map(s => s.status)).toEqual(['accepted', 'needs_review', 'needs_review']);
  expect(quality.shots?.[1]?.visual?.[0]?.editMatch).toEqual(edits[1]);
  expect(quality.issues.map(i => i.shot)).toEqual([2, 3]);
  for (const issue of quality.issues) {
    expect(issue.reason).toContain('替换');
    expect(issue.repairs).toBeUndefined();
  }
});

it('requires a complete original and edited target comparison before a source edit can pass', async () => {
  const { run, success } = sourceEditFixture();
  for (const editMatch of [undefined, { before: .6 }, { before: .1, after: 3 }, { before: false, after: .9 }]) {
    const { quality } = await run(success, { vision: async spans => spans.map((_, index) =>
      ({ index, ...match, editMatch })) });
    expect(quality.status).toBe('needs_review');
    expect(quality.canApprove).toBeFalsy();
  }
});

it('uses the uploaded target for every original edit cut and limits repairs to the affected interval', async () => {
  const { job, run, compare, success } = sourceEditFixture();
  compare.shots[1]!.scores.picture = .2;
  const { quality } = await run(success, { vision: async (spans, target) => {
    if (target !== 'person_image.png' || spans.some(s => !s.useAnchor)) return [];
    return spans.map((_, index) => ({ ...match, index, subject: index === 1 ? .5 : .95,
      editMatch: { before: .4, after: index === 1 ? .6 : .97 } }));
  } });
  expect(quality.shots?.[1]?.visual?.[0]).toMatchObject({ target: 'anchor', clipId: 'source-edit', status: 'needs_iteration' });
  expect(quality.issues).toHaveLength(2);
  for (const issue of quality.issues) expect(issue.repairs?.['source-edit']).toContain('第2镜');
  const hints = quality.issues.map(i => i.repairs?.['source-edit']).join('');
  expect(hints).toContain('目标图');
  expect(hints).not.toContain('发型');
  job.assets = [];
  const missing = (await run(success)).quality;
  expect(missing.shots?.[0]?.status).toBe('needs_review');
  expect(missing.canApprove).toBeFalsy();
});

function selectiveEdit() {
  const context = sourceEditFixture();
  const edited = { before: .55, after: .84, retention: .73, floor: .62, improved: 1, reverted: false };
  const regions = {
    object: edited, masked: edited, person: { before: .58, after: .59, retention: .94, floor: .9, improved: .2, reverted: false },
    direction: 'left', otherDirection: 'left', samples: 5, paletteGain: .01, displacement: .04,
    clock: { lag: .05, jitter: .02, backgroundError: .04, interrupted: false },
  };
  const clip = context.job.plan!.shots[0]!;
  const check = async (prompt: string, changes: object = {}, extra: object = {}) => {
    clip.prompt = prompt;
    return (await context.run(context.success, { vision: async spans => spans.map((_, index) => ({
      index, ...match, subject: .55, direction: 'unknown', otherDirection: 'unknown',
      editMatch: { before: .6, after: .65 }, regions: { ...regions, ...changes }, ...extra,
    })) })).quality;
  };
  return { ...context, regions, check };
}

it('requires improvements on the requested side and rejects collateral edits on the other side', async () => {
  const { check, regions } = selectiveEdit();
  const prompt = '只换车，保留骑手';
  expect((await check(prompt)).status).toBe('accepted');
  const swapped = await check('只换骑手，不要换车');
  expect(swapped.status).toBe('needs_iteration');
  expect((await check('只换骑手但车保持不变')).status).toBe('needs_iteration');
  expect((await check('替换骑手手里的手机，保留原车')).status).toBe('needs_review');
  expect((await check('仅需更换骑手，其余不变', {}, { subject: .95, editMatch: { before: .6, after: .97 },
    regions: undefined, direction: 'left', otherDirection: 'left' })).status).toBe('needs_review');
  expect(swapped.issues[0]?.reason).toContain('应保留的物品');
  const both = await check(prompt, { paletteGain: .12, person: { ...regions.person, after: .79 } });
  expect(both.status).toBe('needs_iteration');
  expect(both.issues[0]?.reason).toContain('应保留的人物');
  expect((await check(prompt, { masked: regions.person })).status).toBe('needs_review');
  expect((await check('换人和车')).status).toBe('needs_review');
  for (const changes of [{ samples: 3 }, { clock: null }, { person: { retention: .9, floor: .68 } },
    { object: { ...regions.object, reverted: true } }, { clock: { ...regions.clock, interrupted: true } },
    { clock: { ...regions.clock, lag: .9167, jitter: .5 } }]) {
    expect((await check(prompt, changes)).status).toBe('needs_review');
  }
  expect((await check(prompt, {}, { subject: .95, editMatch: { before: .6, after: .97 },
    regions: undefined, direction: 'left', otherDirection: 'left' })).status).toBe('needs_review');
  for (const changes of [{ samples: 20 }, { displacement: -1 }, { clock: { ...regions.clock, lag: NaN } }]) {
    expect((await check(prompt, changes)).canApprove).toBeFalsy();
  }
});

it('reviews combined motion drift even when each measurement passes in isolation', async () => {
  const {check,regions}=selectiveEdit();
  const clock = {...regions.clock,lag:0,backgroundError:0};
  const run = async (displacement: number, lag: number, backgroundError: number) =>
    (await check('只换车，保留骑手',{displacement,clock:{...clock,lag,backgroundError}})).status;
  for (const [position,lag,error] of [[.12,0,0],[0,.16,0],[0,0,.12]] as const)
    expect(await run(position,lag,error)).toBe('accepted');
  expect(await run(.12,0,.12)).toBe('needs_review');
  expect(await run(.09,-.16,.09)).toBe('needs_review');
  expect(await run(.09,.3,.09)).toBe('needs_iteration');
});

it('requires scoped evidence, correct target and protected neighbours for a selected instance', async () => {
  const { job, check } = selectiveEdit();
  job.editTarget = 'object';
  job.editBox = { assetId: 'source', atSec: 1, x: .2, y: .1, w: .2, h: .3 };
  job.plan!.editTrack = { label: 2, points: Array.from({ length: 48 }, (_, i) =>
    ({ t: i / 8, box: [.2,.1,.2,.3], others: [[.6,.1,.2,.3]] })) };
  const evidence = { total: 16, tracked: 16, samples: 8, before: .54, after: .78, improved: .875,
    changed: .54, others: 1, collateral: .01, outside: .001, targetFound: true, interrupted: false };
  const run = (instance?: object) => check('换车', {}, { instance, direction: 'left', otherDirection: 'left' });
  expect((await run(evidence)).status).toBe('accepted');
  for (const before of [.56, .64]) expect((await run({ ...evidence, before, after: before + .01 })).status).toBe('needs_iteration');
  for (const before of [.64, .66]) expect((await run({ ...evidence, before, after: Number((before + .04).toFixed(2)) })).status).toBe('accepted');
  expect((await run({ ...evidence, collateral: null })).status).toBe('needs_review');
  expect((await run({ ...evidence, collateral: null, enclosed: 1 })).status).toBe('needs_review');
  expect((await run({ ...evidence, collateral: null, enclosed: 0 })).status).toBe('accepted');
  expect((await run({ ...evidence, outside: null })).status).toBe('needs_review');
  expect((await run({ ...evidence, others: 0, collateral: null })).status).toBe('accepted');
  for (const delta of [{ collateral: .56 }, { outside: .3 }, { changed: .001 }, { after: .48 }]) {
    expect((await run({ ...evidence, ...delta })).status).toBe('needs_iteration');
  }
  for (const delta of [{ tracked: 14 }, { samples: 2 }, { interrupted: true }, { targetFound: false }]) {
    expect((await run({ ...evidence, ...delta })).status).toBe('needs_review');
  }
  expect((await run()).status).toBe('needs_review');
  expect((await run({ ...evidence, tracked: 40 })).status).toBe('needs_review');
});

it('keeps delivery cuts, movement, semantic and picture floors independent of selective replacement', async () => {
  const { check, regions, compare } = selectiveEdit();
  const prompt = '只换车，保留骑手';
  compare.composite = .646;
  compare.dimensions.structure.detail.paired = 1;
  compare.dimensions.motion = { score: 0, n: 3, detail: { reference: 0, other: 3 } };
  const motionAmount = { reference: 25, other: 24, ratio: .96 };
  for (const shot of compare.shots) {
    Object.assign(shot, { motionAmount, motionEvents: { reference: 0, other: 1, matched: 0, missed: [] } });
    shot.scores = { motion: .48, picture: .64, colour: .9 };
    shot.score = .68;
  }
  const delivery = await check(prompt);
  expect(delivery.status).toBe('needs_iteration');
  expect(delivery.shots?.[0]).toMatchObject({ status: 'accepted', continuousEdit: true, cutIssue: true });
  expect(delivery.reasons.join(' ')).toMatch(/64.6%/);
  const delayed = await check(prompt, { clock: { ...regions.clock, lag: .625 } });
  expect(delayed.issues.some(i => i.reason.includes('滞后 625 毫秒'))).toBe(true);
  for (const extra of [{ semantic: .5 }, { temporal: 'frozen' }, { temporal: 'mirrored' }, { reversed: true }]) {
    expect((await check(prompt, {}, extra)).shots?.[0]?.status).toBe('needs_iteration');
  }
  expect((await check(prompt, { otherDirection: 'right' }, { direction: 'left', otherDirection: 'left' }))
    .shots?.[0]?.status).toBe('needs_iteration');
  compare.shots[0]!.scores.picture = .3;
  compare.shots[1]!.scores.motion = 0;
  Object.assign(compare.shots[2]!, { motionAmount: { reference: 25, other: .2, ratio: .01 } });
  expect((await check(prompt)).shots?.every(s => s.status === 'needs_iteration')).toBe(true);
});

it('rechecks an old cut analysis against the actual clip and explains a changed shot count', async () => {
  const { job, run, success, compare, calls } = fixture();
  mkdirSync(join(job.workDir, 'ref'));
  writeFileSync(join(job.workDir, 'ref/.describe-key'), 'legacy:0:0:none:none');
  compare.shots.pop();
  const { quality } = await run(success);
  expect(calls[0]).toEqual(['compare', 'inputs/ref-clip.mp4', output]);
  expect(quality.canApprove).toBeFalsy();
  expect(quality.reasons.join(' ')).toContain('重新拆解');
});

it('seeks to the joint failure on both clocks unless an individual score already failed', async () => {
  const { run, success } = fixture();
  for (const subject of [.73, .69]) {
    const { quality } = await run(success, { vision: async spans => spans.map((_, index) => ({
      index, ...match, ...(index ? {} : { subject, semantic: .78, pairedFloor: .79, atSec: .2, outputAtSec: .3,
        pairedAtSec: 1.2, pairedOutputAtSec: 1.3 }),
    })) });
    const times = subject === .73 ? { atSec: 1.2, outputAtSec: 1.3 } : { atSec: .2, outputAtSec: .3 };
    expect(quality.issues[0]).toMatchObject(times);
    expect(quality.shots?.[0]?.visual?.[0]).toMatchObject({ ...times, status: 'needs_iteration' });
  }
});

it('preserves precision at the visual gate and separates independent reference targets', async () => {
  const { run, success, job } = fixture();
  const low = await run(success, { vision: async spans => spans.map((_, index) => ({ index, ...match, semantic: .7192 })) });
  expect(low.quality.issues[0]!.reason).toContain('71.92%');
  job.assets = [{ id: 'a', jobId: 'j', role: 'anchor_image', filename: 'a.png', relPath: 'a.png', mime: 'image/png',
    sizeBytes: 1, url: '', createdAt: '' }];
  const anchored = await run(success, { vision: async spans => spans.map((_, index) =>
    ({ index, ...match, subject: .77, semantic: .79, pairedFloor: .79 })) });
  expect(anchored.quality.status).toBe('needs_review');
});

it('distinguishes static pairs, uncertain direction and a missing action', async () => {
  const { run, success } = fixture();
  for (const [direction, otherDirection, expected] of [
    ['still', 'still', 'accepted'], ['right', 'unknown', 'needs_review'], ['right', 'still', 'needs_iteration'],
  ]) {
    const { quality } = await run(success, {
      vision: async spans => spans.map((_, index) => ({ index, ...match, direction, otherDirection })),
    });
    expect(quality.status).toBe(expected);
  }
});

it('targets the visible cutaway, not a hidden anchored host, and isolates mixed-layer uncertainty', async () => {
  const { run, success, job, compare } = fixture();
  job.assets = [{ id: 'a', jobId: 'j', role: 'anchor_image', filename: 'a.png', relPath: 'a.png', mime: 'image/png',
    sizeBytes: 2, url: '', createdAt: '' }];
  job.plan!.referenceShots = [{ shot: 2, fromSec: 2, toSec: 4, cue: '', clipIds: ['host'] }];
  job.plan!.shots = [
    { id: 'host', kind: 'host_talk', seconds: 4, aspect: '9:16', prompt: '', timelineStartSec: 2, timelineEndSec: 4 },
    { id: 'insert', kind: 'broll', mode: 'cutaway', seconds: 4, aspect: '9:16', prompt: '', splitStartSec: 2.5, splitEndSec: 4 },
  ];
  const options = { vision: async (windows: { reference: { from: number } }[]) =>
    windows.map(({ reference }, index) => ({ index, ...match, ...(reference.from === 2.5
      ? { otherDirection: 'left', atSec: 2.75, outputAtSec: 2.72 } : {}) })) };
  const cut = (await run(success, options)).quality;
  const checks = cut.shots![1]!.visual!;
  expect(checks.map(c => [c.clipId, c.target])).toEqual([['host', 'anchor'], ['insert', 'reference']]);
  expect(cut.issues[0]).toMatchObject({ atSec: 2.75, outputAtSec: 2.72 });
  expect(Object.keys(cut.issues[0]!.repairs!)).toEqual(['insert']);
  expect(cut.issues[0]!.repairs!.insert).toContain('向右');
  job.plan!.shots[1]!.mode = 'overlay';
  const mixed = (await run(success, options)).quality;
  expect(mixed.status).toBe('needs_review');
  expect(mixed.issues.some(i => i.repairs)).toBe(false);
  job.plan!.shots[1]!.mode = 'cutaway';
  job.plan!.shots[1]!.splitStartSec = 2;
  compare.shots[1]!.scores.picture = .2;
  const hidden = (await run(success, options)).quality;
  expect(hidden.issues.some(i => i.repairs?.host)).toBe(false);
  Object.assign(compare.shots[1]!, { other: undefined });
  const legacy = (await run(success, options)).quality;
  expect(legacy.issues.some(i => i.repairs?.host)).toBe(false);
});

it('keeps exact layer boundaries inside rounded measured cuts and isolates one empty window', async () => {
  const { run, success, job, compare } = fixture();
  const edge = 10 / 24;
  job.plan!.referenceShots = [{ shot: 2, fromSec: edge, toSec: 4, cue: '', clipIds: ['host'] }];
  job.plan!.shots = [
    { id: 'host', kind: 'host_talk', seconds: 4, aspect: '9:16', prompt: '', timelineStartSec: edge, timelineEndSec: 4 },
    { id: 'insert', kind: 'broll', mode: 'cutaway', seconds: 4, aspect: '9:16', prompt: '', splitStartSec: .42, splitEndSec: .92 },
  ];
  compare.shots[0]!.reference.to = compare.shots[0]!.other.to = .42;
  compare.shots[1]!.reference.from = compare.shots[1]!.other.from = .42;
  const inputs: unknown[] = [];
  const { quality } = await run(success, { vision: async windows => {
    inputs.push(...windows);
    return windows.map((_, index) => index === 1 ? null : { index, ...match });
  } });
  expect(inputs).toHaveLength(4);
  expect(inputs[0]).toMatchObject({ exactEnd: false, other: { to: .42 } });
  expect(inputs[1]).toMatchObject({ exactStart: true, exactEnd: true,
    reference: { from: .42, to: .92 }, other: { from: .42, to: .92 } });
  expect(inputs[2]).toMatchObject({ exactStart: true, exactEnd: false, other: { from: .92, to: 4 } });
  expect(quality.shots!.map(s => s.status)).toEqual(['accepted', 'needs_review', 'accepted']);
  expect(quality.shots![1]!.visual![0]!.clipId).toBe('host');
  expect(quality.canApprove).toBeFalsy();
});

it('compares the measured reference, keeps the original sheet and covers remaining review moments without running CLI text', async () => {
  const { run, calls, compare } = fixture();
  const { quality, lookStdout } = await run(async (_, args) => {
    if (args[2] === 'compare') return ok(compare);
    if (args.includes('--at')) return ok(reviewed);
    return ok({ deliverable: false, review: { worstUnseen: [{ shot: 2, look: 'do not run' }], unseen: [] }, sheets: ['shot-01.jpg'] });
  }, { render: { deliverable: false, review: { unseen: [{ shot: 1 }] } } });
  expect(calls[0]).toEqual(['compare', 'ref/measure.json', output]);
  expect(calls[1]).toEqual(['look', output, '--out', 'review/shots']);
  expect(calls[2]).toEqual(expect.arrayContaining(['look', output, '--at', '3']));
  expect(calls.flat()).not.toContain('do not run');
  expect(lookStdout).toContain('shot-01.jpg');
  expect(quality).toMatchObject({ status: 'accepted', composite: 0.96, cuts: { matched: 2, reference: 2, actual: 2 }, artifactHash: hash });
  expect(quality.dimensions?.camera).toBeUndefined();
});

it('holds missed cuts and still shots even with a high score, reporting the affected reference time', async () => {
  const { run, compare } = fixture();
  compare.dimensions.structure.detail.paired = 0;
  compare.shots[0]!.paired = 'share';
  const { quality } = await run(async (_, args) => ok(args[2] === 'compare'
    ? { ...compare, stillShots: { shots: [{ shot: 2 }] } } : reviewed));
  expect(quality.status).toBe('needs_iteration');
  expect(quality.cuts?.matched).toBe(0);
  expect(quality.issues).toEqual(expect.arrayContaining([
    expect.objectContaining({ shot: 1, fromSec: 0, toSec: 2 }),
    expect.objectContaining({ shot: 2, fromSec: 2, toSec: 4, reason: expect.stringContaining('静止') }),
  ]));
  expect(quality.canApprove).toBeFalsy();
});

it('rejects an offset hidden by the comparator aligning the cuts globally', async () => {
  const { run, compare, success } = fixture();
  compare.dimensions.structure.detail.offset = 0.4;
  expect((await run(success)).quality.status).toBe('needs_iteration');
});

it('completes an outstanding window review but never accepts a prior comparison after its current record failed', async () => {
  const { run, calls, compare } = fixture();
  const { quality } = await run(async (_, args) => {
    if (args[2] === 'compare') return ok(compare);
    if (args.includes('--unseen')) return ok(reviewed);
    return ok({ deliverable: false, review: { unseen: [{ window: 'speaker' }], worstUnseen: [] } });
  });
  expect(calls[2]).toContain('--unseen');
  expect(quality.status).toBe('accepted');
  const stale = await run(async (_, args) => ok(args[2] === 'compare' ? { ...compare, review: undefined } : reviewed));
  expect(stale.quality.status).toBe('needs_review');
  expect(stale.quality.canApprove).toBeFalsy();
});

it('preserves hard defects after a successful look and fails closed for an unmeasured duration', async () => {
  const { run, success, job } = fixture();
  expect((await run(success, { durationSec: 4 })).quality.status).toBe('needs_iteration');
  expect((await run(success, { durationSec: null })).quality.canApprove).toBeFalsy();
  expect((await run(success, { render: { problems: [{ level: 'error', message: 'invalid' }] } })).quality.status).toBe('needs_iteration');
  job.plan!.beats.push({ index: 1, originalText: 'a', newText: 'b', startSec: 0, endSec: 1 });
  expect((await run(success, { hasAudio: false })).quality.status).toBe('needs_iteration');
  expect((await run(success, { hasAudio: true, speechShare: 0.4 })).quality.status).toBe('needs_iteration');
});

it('runs local subtitle readback without hosted speech and cannot approve a failed inspection', async () => {
  const { run, job, compare, calls } = fixture();
  job.plan!.beats.push({ index: 1, originalText: 'a', newText: 'b', startSec: 0, endSec: 1 });
  const { quality } = await run(async (_, args) => args[2] === 'readback' ? ok({ ok: false, errors: 1 }, 2)
    : ok(args[2] === 'compare' ? compare : reviewed), { hasAudio: true, env: { POPOST_OCR_CMD: 'local' } });
  expect(calls.find(c => c[0] === 'readback')).toContain('--no-speech');
  expect(quality.status).toBe('needs_iteration');
  expect(quality.canApprove).toBeFalsy();
});

it('checks final speech locally, including when only ASR is available, and rejects low coverage', async () => {
  const { run, job, compare, calls } = fixture();
  job.plan!.beats.push({ index: 1, originalText: 'a', newText: 'b', startSec: 0, endSec: 1 });
  const local = { POPOST_ASR_CMD: 'asr' };
  const result = await run(async (_, args) => {
    if (args[2] === 'readback') return ok({ texts: 1, errors: 0, legible: 1, heard: 0.4 });
    return ok(args[2] === 'compare' ? compare : reviewed);
  }, { hasAudio: true, env: { ...local, POPOST_OCR_CMD: 'ocr' } });
  expect(result.quality.status).toBe('needs_iteration');
  const noOcr = await run(async (_, args) => {
    if (args[2] === 'speech-check') return ok({ lines: 1, errors: 0 });
    return ok(args[2] === 'compare' ? compare : reviewed);
  }, { hasAudio: true, env: local });
  expect(calls.at(-1)).toEqual(['speech-check', 'project', '--final', output]);
  expect(noOcr.quality).toMatchObject({ status: 'needs_review', canApprove: true });
});

it.each([false, undefined])('does not transcribe when the final audio probe returns %s', async (hasAudio) => {
  const { run, calls, success, job } = fixture();
  job.plan!.beats.push({ index: 1, originalText: 'a', newText: 'b', startSec: 0, endSec: 1 });
  const local = { POPOST_ASR_CMD: 'asr' };
  const { quality } = await run(success, { hasAudio, env: local });
  expect(quality.status).toBe(hasAudio === false ? 'needs_iteration' : 'needs_review');
  expect(quality.canApprove).toBeFalsy();
  expect(calls.flat()).not.toContain('speech-check');
  await run(success, { hasAudio, env: { ...local, POPOST_OCR_CMD: 'ocr' } });
  expect(calls.find(c => c[0] === 'readback')).toContain('--no-speech');
});

it('requires the strict contract check on the actual final artifact even for a visually identical render', async () => {
  const { run, job, calls, compare } = fixture();
  writeFileSync(join(job.workDir, 'project/replication.json'), '{}');
  const { quality } = await run(async (_, args) => args[2] === 'replication' ? ok({ ok: false, qualityStatus: 'needs_review' }, 2)
    : ok(args[2] === 'compare' ? compare : reviewed));
  expect(calls.find(c => c[0] === 'replication')).toEqual(expect.arrayContaining(['check', 'project', '--artifact', output]));
  expect(quality.status).not.toBe('accepted');
  expect(quality.canApprove).toBeFalsy();
  const strict = (fingerprint: string) => run(async (_, args) => ok(args[2] === 'replication'
    ? { qualityStatus: 'accepted', requirementsMet: true, artifact: { fingerprint } }
    : args[2] === 'compare' ? compare : reviewed));
  expect((await strict('another-file')).quality.status).toBe('needs_review');
  expect((await strict(hash)).quality.status).toBe('accepted');
});

it('requires human review of borderline similarity or an unrecorded Studio export and blocks extremely low similarity', async () => {
  const { run, compare, success } = fixture();
  const { quality } = await run(async (_, args) => ok(args[2] === 'compare' ? compare : { pictures: [{}] }), { studio: true });
  expect(quality).toMatchObject({ status: 'needs_review', canApprove: true });
  const blank = await run(async (_, args) => ok(args[2] === 'compare' ? compare : {}), { studio: true });
  expect(blank.quality.canApprove).toBeFalsy();
  compare.composite = 0.79;
  expect((await run(success)).quality).toMatchObject({ status: 'needs_review', canApprove: true });
  compare.composite = 0.21;
  const low = (await run(success)).quality;
  expect(low.status).toBe('needs_iteration');
  expect(low.canApprove).toBeFalsy();
});

it('blocks the 64.6% reproduction and points at the missed event despite nearly identical motion amount', async () => {
  const { run, compare, success, job } = fixture();
  compare.composite = 0.646;
  compare.dimensions.motion = { score: 0, n: 1, detail: { reference: 1, other: 0 } };
  compare.dimensions.rhythm.score = 0.998;
  compare.dimensions.colour.score = 0.324;
  compare.dimensions.picture.score = 0.554;
  const [first, middle, last] = compare.shots;
  Object.assign(first!, { score: 0.474, scores: { picture: 0.42, colour: 0.003, motion: 0.998 }, motionEvents: last!.motionEvents });
  Object.assign(middle!, { score: 0.621, scores: { picture: 0.418, colour: 0.969, motion: 0.475 },
    motionAmount: { reference: 3.26, other: 3.37, ratio: 1.03 },
    motionEvents: { reference: 1, other: 0, matched: 0,
      missed: [{ fromSec: 2.125, toSec: 3.208, kind: 'change', how: 'fade', box: [0.222, 0, 0.167, 0.07] }] } });
  Object.assign(last!, { score: 0.608, scores: { picture: 0.824, colour: 0, motion: 1 } });
  job.plan!.referenceShots = [{ shot: 2, fromSec: 2, toSec: 4, cue: '运动', clipIds: ['host-seg-02'] }];
  job.plan!.shots = [{ id: 'host-seg-02', kind: 'host_talk', timelineStartSec: 2, timelineEndSec: 4, prompt: '', seconds: 4, aspect: '9:16' }];
  const { quality } = await run(success);
  expect(quality).toMatchObject({ status: 'needs_iteration', composite: 0.646, motionEvents: { reference: 1, matched: 0, other: 0 } });
  expect(quality.canApprove).toBeFalsy();
  expect(quality.reasons.join(' ')).toMatch(/运动事件/);
  expect(quality.issues.map(i => i.shot)).toEqual([1, 2, 3]);
  expect(quality.shots?.[1]?.motionRatio).toBe(1.03);
  const issue = quality.issues[1]!;
  expect(issue.atSec).toBeCloseTo(2.125);
  expect(issue.repairs?.['host-seg-02']).toMatch(/渐/);
  expect(issue.repairs?.['host-seg-02']).toContain('0.13');
});

it.each([
  ['composite', 0.699, 'needs_iteration'], ['composite', 0.7, 'needs_review'],
  ['composite', 0.849, 'needs_review'], ['composite', 0.85, 'accepted'],
  ['motion', 0, 'needs_iteration'], ['motion', 0.64, 'needs_review'],
  ['picture', 0.39, 'needs_iteration'], ['transitions', 0.72, 'needs_review'],
  ['rhythm', 0.1, 'needs_iteration'], ['colour', 0.32, 'needs_review'],
  ['shot', 0.49, 'needs_iteration'], ['shot', 0.71, 'needs_review'],
] as const)('checks %s independently of the other high scores at %s', async (key, value, expected) => {
  const { run, compare, success } = fixture();
  if (key === 'composite') compare.composite = value;
  else if (key === 'shot') compare.shots[2]!.score = value;
  else compare.dimensions[key].score = value;
  const { quality } = await run(success);
  expect(quality.status).toBe(expected);
  expect(!!quality.canApprove).toBe(expected === 'needs_review');
});

it('distinguishes a static reference from zero motion correspondence and rejects incomplete event evidence', async () => {
  const { run, compare, success } = fixture();
  compare.dimensions.motion = { score: 0, n: 0, detail: { reference: 0, other: 0 } };
  for (const shot of compare.shots) shot.motionEvents = { reference: 0, other: 0, matched: 0, missed: [] };
  const bothStill = (await run(success)).quality;
  expect(bothStill.status).toBe('accepted');
  expect(bothStill.dimensions?.motion).toBeUndefined();
  expect(bothStill.motionEvents).toEqual({ reference: 0, other: 0, matched: 0 });
  compare.dimensions.motion = { score: 0.96, n: 2, detail: { reference: 2, other: 2 } };
  const missing = (await run(success)).quality;
  expect(missing.status).toBe('needs_review');
  expect(missing.canApprove).toBeFalsy();
  expect(missing.shots?.map(s => s.status)).toEqual(Array(3).fill('needs_review'));
});

it.each(['picture', 'colour', 'events', 'counts'])('flags the shot missing %s without clearing other failures', async key => {
  const { run, compare, success } = fixture();
  const second = compare.shots[1]!;
  if (key === 'events') Object.assign(second, { motionEvents: undefined });
  else if (key === 'counts') second.motionEvents.matched = 2;
  else Object.assign(second.scores, { [key]: undefined });
  const { quality } = await run(success);
  expect(quality.shots?.map(s => s.status)).toEqual(['accepted', 'needs_review', 'accepted']);
  expect(quality.issues[0]).toMatchObject({ shot: 2, reason: expect.stringContaining('证据') });
  expect(quality.status).toBe('needs_review');
  expect(quality.canApprove).toBeFalsy();
  second.score = 0.35;
  const failed = (await run(success)).quality;
  expect(failed.shots?.[1]?.status).toBe('needs_iteration');
  expect(failed.issues[0]?.reason).toContain('证据');
  expect(failed.canApprove).toBeFalsy();
});

it('requires camera evidence only for measured pairs', async () => {
  const { run, compare, success } = fixture();
  compare.dimensions.camera = { score: 0.93, n: 3 };
  for (const shot of [compare.shots[0], compare.shots[2]]) Object.assign(shot!, { cameraScore: 0.93 });
  const missing = (await run(success)).quality;
  expect(missing.shots?.map(s => s.status)).toEqual(['accepted', 'needs_review', 'accepted']);
  expect(missing.canApprove).toBeFalsy();
  compare.dimensions.camera.n = 2;
  expect((await run(success)).quality.status).toBe('accepted');
});

it('preserves both CLI seek times, maps a missed event inside its output span and falls back for older comparisons', async () => {
  const { run, compare, success } = fixture();
  const second = compare.shots[1]!;
  Object.assign(second, { score: 0.64, other: { from: 3, to: 6 }, at: { reference: 3, other: 4.5 } });
  const checkPair = async (atSec: number, outputAtSec: number) => {
    const { quality } = await run(success);
    expect(quality.shots?.[1]).toMatchObject({ atSec, outputAtSec });
    expect(quality.issues[0]).toMatchObject({ atSec, outputAtSec });
  };
  await checkPair(3, 4.5);
  Object.assign(second, { at: { reference: 2, other: 0 } });
  await checkPair(2, 0);
  second.motionEvents.matched = 0;
  second.motionEvents.other = 0;
  compare.dimensions.motion.detail.other = 1;
  second.motionEvents.missed = [{ fromSec: 2.5, toSec: 2.9, kind: 'change' }];
  await checkPair(2.5, 3.75);
  Object.assign(second, { other: undefined });
  await checkPair(2.5, 2.5);
});

it('assigns half-frame and fractional split repairs to exactly the clips that received the original cue', async () => {
  const { run, compare, success, job } = fixture();
  const template = { format: 'popost-video-template', canvas: { fps: 30 }, shots: [{ frames: 506 }, { frames: 30 }] };
  compare.shots.length = 2;
  compare.dimensions.structure.detail = { reference: 1, other: 1, paired: 1, offset: 0 };
  const first = compare.shots[0]!;
  first.reference.to = 506 / 30;
  compare.shots[1]!.reference = { from: first.reference.to, to: 536 / 30 };
  first.motionEvents.matched = first.motionEvents.other = 0;
  compare.dimensions.motion.detail.other = 1;
  for (const [start, end] of [[505, 510], [501, 504], [503, 508], [505, 506]] as const) {
    const event = { start, end, kind: 'appear', how: 'instant', box: [0, 0, 0.2, 0.3] };
    const mapping = mapReferenceShots(template, [], '茶', '9:16', {
      source: { fps: 60 }, shots: [{ start: 0, end: 1012, events: [event] }, {}],
    });
    Object.assign(job.plan!, mapping, { shotCount: 2, referenceDurationSec: 536 / 30 });
    const owners = mapping.shots.filter(c => c.prompt.includes('瞬间出现')).map(c => c.id);
    first.motionEvents.missed = [{ ...event, fromSec: start / 60, toSec: end / 60 }];
    const { quality } = await run(success, { templateFps: 30, durationSec: 536 / 30 });
    expect(Object.keys(quality.issues[0]!.repairs!), String(start)).toEqual(owners);
  }
  // A single shot may be partitioned by speech boundaries, in seconds between template frames.
  compare.shots.length = 1;
  compare.dimensions.structure.detail = { reference: 0, other: 0, paired: 0, offset: 0 };
  compare.dimensions.motion = { score: 0, n: 1, detail: { reference: 1, other: 0 } };
  Object.assign(job.plan!, { shotCount: 1, referenceDurationSec: 506 / 30, referenceShots: undefined, shots: job.plan!.shots.slice(0, 2) });
  job.plan!.shots[0]!.timelineEndSec = job.plan!.shots[1]!.timelineStartSec = 8.44;
  first.motionEvents.missed = [{ fromSec: 506 / 60, toSec: 510 / 60, kind: 'appear' }];
  const { quality } = await run(success, { templateFps: 30, durationSec: 506 / 30 });
  expect(Object.keys(quality.issues[0]!.repairs!)).toEqual(['host-seg-02']);
  expect(quality.issues[0]!.repairs!['host-seg-02']).toContain('0.00–0.07 秒');
});

it('assigns missed actions to the same template frames as the original prompt at a split', async () => {
  const { run, compare, success, job } = fixture();
  const shot = compare.shots[1]!;
  compare.dimensions.motion = { score: 0, n: 1, detail: { reference: 1, other: 0 } };
  compare.shots[0]!.motionEvents = compare.shots[2]!.motionEvents;
  job.plan!.referenceShots = [{ shot: 2, fromSec: 2, toSec: 4, cue: '', clipIds: ['a', 'b'] }];
  job.plan!.shots = ['a', 'b'].map((id, i) => ({
    id, kind: 'host_talk', seconds: 4, aspect: '9:16', prompt: '', timelineStartSec: 2 + i, timelineEndSec: 3 + i,
  }));
  for (const [frame, owner] of [[179, 'a'], [180, 'b']] as const) {
    shot.motionEvents = { reference: 1, other: 0, matched: 0, missed: [
      { fromSec: frame / 60, toSec: (frame + 1) / 60, kind: 'appear', how: 'instant' },
    ] };
    const { quality } = await run(success, { templateFps: 30 });
    expect(Object.keys(quality.issues[0]!.repairs!)).toEqual([owner]);
    expect(quality.issues[0]!.repairs![owner]).toContain(owner === 'a' ? '0.97–1.00 秒' : '0.00–0.03 秒');
  }
  shot.motionEvents.missed = [{ fromSec: 179.5 / 60, toSec: 185 / 60, kind: 'appear' }];
  const { quality } = await run(success, { templateFps: 30 });
  expect(Object.keys(quality.issues[0]!.repairs!)).toEqual(['b']);
});

it('warns about a possible re-encoding miss without clearing the motion gate or recommending a paid retry', async () => {
  const { run, compare, success, job } = fixture();
  compare.dimensions.motion = { score: 0, n: 1, detail: { reference: 1, other: 0 } };
  compare.shots[0]!.motionEvents = compare.shots[2]!.motionEvents;
  Object.assign(compare.shots[1]!, {
    scores: { picture: 1, colour: 0.97, motion: 0.489 },
    motionAmount: { reference: 3.26, other: 3.37, ratio: 1.03 },
    motionEvents: { reference: 1, other: 0, matched: 0, missed: [{ fromSec: 2.125, toSec: 3.208, kind: 'change' }] },
  });
  job.plan!.referenceShots = [{ shot: 2, fromSec: 2, toSec: 4, cue: '', clipIds: ['host'] }];
  job.plan!.shots = [{ id: 'host', kind: 'host_talk', seconds: 4, aspect: '9:16', prompt: '' }];
  const { quality } = await run(success);
  expect(quality.status).toBe('needs_iteration');
  expect(quality.canApprove).toBeFalsy();
  expect(quality.reasons.join(' ')).toContain('漏检');
  expect(quality.issues[0]?.reason).toContain('先对照');
  expect(quality.issues[0]?.repairs).toBeUndefined();
});

it('withholds a paid wipe correction for a tiny uncertain event after transcoding, but keeps the motion failure', async () => {
  const { run, compare, success, job } = fixture();
  compare.dimensions.motion = { score: 0, n: 1, detail: { reference: 1, other: 0 } };
  compare.shots[0]!.motionEvents = compare.shots[2]!.motionEvents;
  const event = { fromSec: 2.04, toSec: 2.71, kind: 'change', how: 'wipe', box: [0, .153, .133, .097] };
  Object.assign(compare.shots[1]!, {
    scores: { picture: 1, colour: .929, motion: .495 },
    motionAmount: { reference: 3, other: 2.97, ratio: .99 },
    motionEvents: { reference: 1, other: 0, matched: 0, missed: [event] },
  });
  job.plan!.referenceShots = [{ shot: 2, fromSec: 2, toSec: 4, cue: '', clipIds: ['host'] }];
  job.plan!.shots = [{ id: 'host', kind: 'host_talk', seconds: 4, aspect: '9:16', prompt: '' }];
  const { quality } = await run(success);
  expect(quality.status).toBe('needs_iteration');
  expect(quality.canApprove).toBeFalsy();
  expect(quality.reasons.join(' ')).toContain('漏检');
  expect(quality.issues[0]?.repairs).toBeUndefined();
  event.box = [0, .1, .45, .3];
  expect((await run(success)).quality.issues[0]?.repairs?.host).toBeDefined();
});

it('checks individual events, motion amount, camera and image quality even on a high average', async () => {
  for (const problem of ['event', 'less', 'more', 'camera', 'picture', 'transition', 'colour']) {
    const { run, compare, success } = fixture();
    const shot = compare.shots[1]!;
    if (problem === 'event') {
      compare.dimensions.motion = { score: 0.81, n: 3, detail: { reference: 3, other: 2 } };
      shot.motionEvents.reference = 2;
      shot.motionEvents.missed.push({ fromSec: 3, toSec: 3.3, kind: 'appear' });
    } else if (problem === 'less' || problem === 'more') {
      Object.assign(shot, { motionAmount: { reference: 4, other: problem === 'less' ? 1 : 10, ratio: problem === 'less' ? 0.25 : 2.5 } });
    } else if (problem === 'camera') {
      Object.assign(shot, { cameraScore: 0.12 });
      compare.dimensions.camera = { score: 0.6, n: 1 };
    } else Object.assign(shot.scores, { [problem]: 0.05 });
    const { quality } = await run(success);
    expect(quality.status, problem).toBe('needs_iteration');
    expect(quality.canApprove, problem).toBeFalsy();
    expect(quality.issues[0]?.shot, problem).toBe(2);
  }
});

it('keeps the sheet after an incomplete measurement and never copies raw command output to the report', async () => {
  const { run } = fixture();
  const { quality, lookStdout } = await run(async (_, args) => {
    if (args[2] === 'compare') return { code: 0, stdout: '{"ok":true,"composite":1,"invalid":"test-sentinel"', stderr: '' };
    return ok({ ...reviewed, sheets: ['shot-01.jpg'] });
  });
  expect(lookStdout).toContain('shot-01.jpg');
  expect(quality.status).toBe('needs_review');
  expect(quality.canApprove).toBeFalsy();
  expect(JSON.stringify(quality)).not.toContain('test-sentinel');
  const failure = await run(async () => ({ code: 1, stderr: 'test-sentinel', stdout: '' }));
  expect(failure.quality.reasons.join(' ')).toContain('look exit 1');
  expect(JSON.stringify(failure.quality)).not.toContain('test-sentinel');
  const offline = await run(() => { throw new Error('test-sentinel'); });
  expect(offline.quality.status).toBe('needs_review');
  expect(offline.quality.canApprove).toBeFalsy();
  expect(JSON.stringify(offline.quality)).not.toContain('test-sentinel');
});

it('does not attach old verdicts after a file replacement and propagates cancellation', async () => {
  const { run, job, controller, compare } = fixture();
  const { quality } = await run(async (_, args) => {
    writeFileSync(join(job.workDir, output), 'swapped');
    return ok(args[2] === 'compare' ? compare : reviewed);
  });
  expect(quality.status).toBe('needs_review');
  expect(quality.artifactHash).toBeUndefined();
  expect(quality.policyVersion).toBe(QUALITY_POLICY_VERSION);
  expect(quality.reasons.join('')).toContain('已变更');
  expect(quality.composite).toBeUndefined();
  expect(quality.canApprove).toBeFalsy();
  await expect(run(async () => { controller.abort(); return ok(compare); })).rejects.toMatchObject({ name: 'AbortError' });
});

it('keeps unmatched portrait frames visible at initial review and recheck', async () => {
  const { job, run, success } = fixture();
  job.plan!.portraitEdit = true;
  const initial = await run(success, { portraitFrames: { adapted: 149, total: 150 } });
  const again = await run(success, { basis: initial.quality.basis });
  for (const { quality } of [initial, again]) {
    expect(quality.reasons.join()).toContain('149/150');
    expect(quality.status).not.toBe('accepted');
  }
});

it('does not reuse portrait coverage after a Studio export changes the file', async () => {
  const { job, run, success } = fixture();
  job.plan!.portraitEdit = true;
  const { quality } = await run(success, { portraitFrames: { adapted: 150, total: 150 } });
  expect(quality.basis?.portraitFrames?.artifactHash).toBe(hash);
  writeFileSync(join(job.workDir, output), 'edited');
  const changed = await run(success, { studio: true, basis: quality.basis });
  expect(changed.quality.basis?.portraitFrames).toBeUndefined();
  expect(changed.quality.reasons.join()).toContain('缺少换人轮廓覆盖记录');
});

it('projects trim-relative portrait risk peaks through each paired cut and drops stale or invalid records', async () => {
  const { run, compare, job, success } = fixture();
  job.trimStartSec = 11;
  job.trimEndSec = 17;
  job.plan!.portraitEdit = true;
  compare.shots[0]!.other.to = 1.5;
  compare.shots[1]!.other.from = 1.5;
  const rim = { kind: 'rim' as const, atSec: 2, score: .74 };
  const portraitFrames = { adapted: 144, total: 144, risks: [
    { kind: 'occlusion' as const, atSec: 3, score: .88, startSec: 2.75, endSec: 3.25 }, rim, rim,
    { ...rim, atSec: 6 }, { ...rim, atSec: -1 }, { ...rim, atSec: NaN },
  ] };
  const first = await run(success, { portraitFrames });
  const again = await run(success, { basis: first.quality.basis });
  const constantRate = await run(success, { portraitFrames: { ...portraitFrames, fps: 24 } });
  expect(constantRate.quality.issues).toMatchObject([
    { shot: 2, atSec: 2, outputAtSec: 2, provenance: 'rim' },
    { shot: 2, atSec: 3, outputAtSec: 3, provenance: 'occlusion' },
  ]);
  for (const { quality } of [first, again]) {
    expect(quality.status).toBe('needs_review');
    expect(quality.canApprove).toBe(true);
    expect(quality.issues).toHaveLength(2);
    expect(quality.issues).toMatchObject([
      { shot: 2, atSec: 2, outputAtSec: 1.5, provenance: 'rim' },
      { shot: 2, atSec: 3, outputAtSec: 2.75, provenance: 'occlusion' },
    ]);
    expect(quality.shots?.[1]).toMatchObject({ status: 'needs_review', atSec: 2, outputAtSec: 1.5 });
    expect(quality.issues[1]?.reason).toContain('原片 2.75–3.25 秒');
  }
  writeFileSync(join(job.workDir, output), 'replaced');
  expect((await run(success, { basis: first.quality.basis })).quality.issues).toHaveLength(0);
});

it('separates the first face conflict in output time from the semantic sample and keeps its own repair', async () => {
  const { run, compare, job, success } = sourceEditFixture();
  job.editTarget = 'person';
  job.plan!.portraitEdit = true;
  job.plan!.shots[0]!.prompt = '只换人物';
  job.editBox = { assetId: 'source', atSec: 1, x: .2, y: .1, w: .2, h: .3 };
  job.plan!.editTrack = { label: 0, fps: 8, segmentation: 'sam2',
    points: Array.from({ length: 48 }, (_, i) => ({ t: i / 8, box: [.2,.1,.2,.3], others: [] })) };
  compare.shots[0]!.other.to = 1.5;
  compare.shots[1]!.other.from = 1.5;
  const { quality } = await run(success, { portraitFrames: { adapted: 144, total: 144 },
    vision: async spans => spans.map((_, index) => ({
      index, ...match, semantic: index === 1 ? .81 : .97, subject: .72, editMatch: { before: .52, after: .89 },
      instance: { total: 16, tracked: 16, samples: 8, before: .54, after: .78, improved: .875, segmentation: 'sam2',
        changed: .54, others: 0, reidentified: 0, collateral: 0, outside: .001, targetFound: true, interrupted: false,
        portrait: { available: true, comparable: 16, matched: index === 1 ? 15 : 16, conflicts: Number(index === 1),
          firstConflictSec: index === 1 ? 2.125 : undefined, before: .12, after: .59 } },
    })),
  });
  expect(quality.issues).toHaveLength(2);
  const [face, sample] = quality.issues;
  expect(face).toMatchObject({ shot: 2, atSec: 2.5, outputAtSec: 2.125, provenance: 'face' });
  expect(face?.reason).toContain('人脸');
  expect(face?.reason).not.toContain('语义');
  expect(face?.repairs).toBeUndefined();
  expect(sample).toMatchObject({ shot: 2, atSec: 3, outputAtSec: 2.75, provenance: 'sample' });
  expect(sample?.reason).toContain('语义');
  expect(sample?.reason).not.toContain('人脸');
  expect(sample?.repairs?.['source-edit']).toContain('语义');
});

it('locates compositor peaks on the first frame of a cut despite CLI centisecond rounding', async () => {
  const { run, compare, job, success } = fixture();
  job.plan!.portraitEdit = true;
  compare.shots[0]!.reference.to = 2.13;
  compare.shots[1]!.reference.from = 2.13;
  const { quality } = await run(success, { portraitFrames: { fps: 24, adapted: 144, total: 144, risks: [
    { kind: 'occlusion', atSec: 51 / 24, score: .72 },
  ] } });
  expect(quality.issues).toMatchObject([{ shot: 2, provenance: 'occlusion', atSec: 51 / 24, outputAtSec: 51 / 24 }]);
});

it('retains the paired source frame when an output face comparison rounded down on a shorter shot', async () => {
  const { run, compare, job, success } = sourceEditFixture();
  job.editTarget = 'person';
  job.plan!.portraitEdit = true;
  job.plan!.shots[0]!.prompt = '只换人物';
  job.editBox = { assetId: 'source', atSec: .125, x: .2, y: .1, w: .2, h: .3 };
  job.plan!.editTrack = { label: 0, fps: 24, segmentation: 'sam2',
    points: Array.from({ length: 48 }, (_, i) => ({ t: i / 8, box: [.2,.1,.2,.3], others: [] })) };
  compare.shots[0]!.other.to = 1.5;
  compare.shots[1]!.other.from = 1.5;
  const { quality } = await run(success, { portraitFrames: { adapted: 144, total: 144, fps: 24 },
    vision: async spans => spans.map((_, index) => ({
      index, ...match, subject: .72, editMatch: { before: .52, after: .89 },
      instance: { total: 16, tracked: 16, samples: 8, before: .54, after: .78, improved: .875, segmentation: 'sam2',
        changed: .54, others: 0, reidentified: 0, collateral: 0, outside: .001, targetFound: true, interrupted: false,
        portrait: { available: true, comparable: 16, matched: index ? 16 : 15, conflicts: Number(!index),
          ...(index ? {} : { firstConflictSec: 2 / 24, firstConflictRefSec: 3 / 24 }), before: .12, after: .59 } },
    })),
  });
  expect(quality.issues).toMatchObject([{ shot: 1, atSec: 3 / 24, outputAtSec: 2 / 24, provenance: 'face' }]);
});

it('[Batch 3 R1] preserves product provenance on aspectDrift > 0.22 when product OCR is unavailable', async () => {
  const { run, job, success } = sourceEditFixture();
  job.editTarget = 'object';
  job.plan!.shots[0]!.prompt = '只换商品';
  job.editBox = { assetId: 'source', atSec: .125, x: .2, y: .1, w: .2, h: .3 };
  job.plan!.editTrack = { label: 1, fps: 24,
    points: Array.from({ length: 48 }, (_, i) => ({ t: i / 8, box: [.2, .1, .2, .3], others: [] })) };
  const { quality } = await run(success, {
    vision: async spans => spans.map((_, index) => ({
      index, ...match, subject: .72, editMatch: { before: .52, after: .89 },
      instance: { total: 16, tracked: 16, samples: 8, before: .4, after: .8, improved: .875,
        changed: .5, others: 0, collateral: 0, outside: .001, targetFound: true, interrupted: false,
        product: { available: false, matchedRatio: 0, missingKeywords: [], aspectDrift: 0.3 } },
    })),
  });
  expect(quality.issues.some(i => i.provenance === 'product' && i.reason.includes('商品比例'))).toBe(true);
});

it('[Batch 6c] uses effectiveSourceClipRel for compare and strict replication check', async () => {
  const { createRecipeForPreset } = await import('../../shared/recipe.ts');
  const { job, run, success, calls } = fixture();
  mkdirSync(join(job.workDir, 'inputs'), { recursive: true });
  mkdirSync(join(job.workDir, 'ref'), { recursive: true });
  writeFileSync(join(job.workDir, 'inputs/ref-clip.mp4'), 'orig');
  writeFileSync(join(job.workDir, 'inputs/ref-clip-clean.mp4'), 'clean');
  writeFileSync(join(job.workDir, 'project/replication.json'), '{}');

  const cleanRecipe = createRecipeForPreset('portrait_swap');
  cleanRecipe.captionErase.enabled = true;
  job.recipe = cleanRecipe;

  await run(success);
  expect(calls[0]).toEqual(['compare', 'inputs/ref-clip-clean.mp4', output]);
  expect(calls.find(c => c[0] === 'replication')).toEqual([
    'replication', 'check', 'project', '--reference', 'inputs/ref-clip-clean.mp4', '--artifact', output,
  ]);

  calls.length = 0;
  writeFileSync(join(job.workDir, 'ref/.describe-key'), 'legacy:0:0:none:none');
  await run(success);
  expect(calls[0]).toEqual(['compare', 'inputs/ref-clip-clean.mp4', output]);

  // Falls back to original clip when clean clip is empty or missing.
  calls.length = 0;
  writeFileSync(join(job.workDir, 'inputs/ref-clip-clean.mp4'), '');
  await run(success);
  expect(calls[0]).toEqual(['compare', 'inputs/ref-clip.mp4', output]);
  expect(calls.find(c => c[0] === 'replication')).toEqual([
    'replication', 'check', 'project', '--reference', 'inputs/ref-clip.mp4', '--artifact', output,
  ]);

  calls.length = 0;
  rmSync(join(job.workDir, 'inputs/ref-clip-clean.mp4'));
  await run(success);
  expect(calls[0]).toEqual(['compare', 'inputs/ref-clip.mp4', output]);
  expect(calls.find(c => c[0] === 'replication')).toEqual([
    'replication', 'check', 'project', '--reference', 'inputs/ref-clip.mp4', '--artifact', output,
  ]);

  // Uses original clip when captionErase is disabled even if clean clip exists.
  calls.length = 0;
  writeFileSync(join(job.workDir, 'inputs/ref-clip-clean.mp4'), 'clean');
  const origRecipe = createRecipeForPreset('portrait_swap');
  origRecipe.captionErase.enabled = false;
  job.recipe = origRecipe;
  await run(success);
  expect(calls[0]).toEqual(['compare', 'inputs/ref-clip.mp4', output]);
  expect(calls.find(c => c[0] === 'replication')).toEqual([
    'replication', 'check', 'project', '--reference', 'inputs/ref-clip.mp4', '--artifact', output,
  ]);
});
