import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { JobRecord } from '../../shared/types.ts';
import type { ChildRunner } from '../pipeline.ts';
import { assessQuality } from '../quality.ts';

const root = () => mkdtempSync(join(tmpdir(), 'wb-quality-'));
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const hash = createHash('sha256').update('render').digest('hex');
const output = 'project/out/final.mp4';
const ok = (data: object, code = 0) => ({ code, stderr: '', stdout: 'diagnostic\n' + JSON.stringify({ ok: true, ...data }) });
const reviewed = { deliverable: true, review: { unseen: [], worstUnseen: [], compared: true } };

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
      transitions: { score: 1, n: 2 }, motion: { score: 0.7, n: 2 }, camera: { score: 0, n: 0 },
      picture: { score: 0.9, n: 144 }, colour: { score: 0.8, n: 3 }, rhythm: { score: 1, n: 61 },
    },
    shots: [1, 2, 3].map(shot => ({
      shot, score: 0.9, paired: 'cuts', by: 'picture', at: { other: shot * 2 - 1 },
      reference: { from: shot * 2 - 2, to: shot * 2 }, other: { from: shot * 2 - 2, to: shot * 2 },
    })),
  };
  const calls: string[][] = [];
  const controller = new AbortController();
  const env = { POPOST_API_KEY: 'test-sentinel', MAAS_API_KEY: 'test-sentinel', popost_llm_key: 'test-sentinel' };
  const run = (runner: ChildRunner, extra: Partial<Parameters<typeof assessQuality>[0]> = {}) => assessQuality({
    job, cliPath: 'cli', durationSec: 6, env, signal: controller.signal, ...extra,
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

it('requires human review of low similarity or an unrecorded Studio export', async () => {
  const { run, compare, success } = fixture();
  const { quality } = await run(async (_, args) => ok(args[2] === 'compare' ? compare : { pictures: [{}] }), { studio: true });
  expect(quality).toMatchObject({ status: 'needs_review', canApprove: true });
  const blank = await run(async (_, args) => ok(args[2] === 'compare' ? compare : {}), { studio: true });
  expect(blank.quality.canApprove).toBeFalsy();
  compare.composite = 0.21;
  expect((await run(success)).quality).toMatchObject({ status: 'needs_review', canApprove: true });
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
  expect(quality.composite).toBeUndefined();
  expect(quality.canApprove).toBeFalsy();
  await expect(run(async () => { controller.abort(); return ok(compare); })).rejects.toMatchObject({ name: 'AbortError' });
});
