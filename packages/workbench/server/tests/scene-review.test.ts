import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import type { EditTrack, JobRecord, QualityReport } from '../../shared/types.ts';
import { QualityReview } from '../../web/src/components/QualityReview.tsx';
import type { FidelityComparison } from '../fidelity.ts';
import { inspectVisual, measureVisual } from '../visual-review.ts';

// RLE for a visible 80-pixel-wide subject in the left quarter of a 384×216 plane.
const mask = btoa('\0' + String.fromCharCode(80, 255, 49).repeat(216));
const track: EditTrack = { label: 2, fps: 8, segmentation: 'sam2', points: Array.from({ length: 8 }, (_, i) =>
  ({ t: i / 8, box: [0, 0, .25, 1], others: [], mask })) };
const asset = { jobId: 'j', filename: '', mime: '', sizeBytes: 0, url: '', createdAt: '' };
const job: JobRecord = {
  id: 'j', title: '', status: 'rendering', stage: 'render', autoRun: false, voiceMode: 'native_host',
  refVideoDurationSec: 1, refAudioText: '', result: null, estimate: null, errorMessage: null,
  workDir: '', createdAt: '', updatedAt: '', models: { llm: '', video: '', image: '', tts: '', videoResolution: '480P' },
  topic: '只换车', anchorStrategy: 'source_edit', trimStartSec: 0, trimEndSec: 1, editTarget: 'object',
  assets: [{ ...asset, role: 'ref_video', id: 'src', relPath: 'inputs/source.mp4' },
    { ...asset, role: 'person_image', id: 'anchor', relPath: 'inputs/target.png' }],
  editBox: { assetId: 'src', atSec: .5, x: 0, y: 0, w: .25, h: 1 },
  plan: { shotCount: 1, referenceDurationSec: 1, hasSplitScreen: false, anchorPrompt: '', beats: [], editTrack: track,
    shots: [{ kind: 'host_talk', id: 'source-edit', prompt: '只换车', aspect: '16:9', seconds: 1 }] },
};
const span = { from: 0, to: 1 };
const identity = { status: 'matched', usable: 8, matched: 8, conflicts: 0, aliased: 0, repeated: 0 };
const instance = { segmentation: 'sam2', total: 8, tracked: 8, samples: 8, reidentified: 0, recovered: 0,
  identity, targetFound: true, before: .5, after: .88, improved: 1, changed: .7, others: 0, collateral: 0,
  outside: 0, interrupted: false };
const scopedScene = { samples: 5, expected: .91, background: .99, coverage: .6, outside: .005, error: 4 };
async function check(fields: object = {}, changes: Partial<JobRecord> = {}) {
  const comparison = { shots: [{ shot: 1, reference: span, other: span }] } as FidelityComparison;
  const current = { ...job, ...changes };
  const measurement = await measureVisual(current, comparison, async () => [{
    index: 0, phase: .5, direction: 'left', otherDirection: 'left', reversed: false, temporal: 'aligned',
    atSec: .5, outputAtSec: .5, pairedAtSec: .5, pairedOutputAtSec: .5, pairedFloor: 1,
    subject: .6, semantic: .8, editMatch: { before: .5, after: .7 }, instance, scopedScene, ...fields,
  }], new AbortController().signal);
  const report: QualityReport = { status: 'accepted', reasons: [], issues: [], checkedAt: '',
    shots: [{ shot: 1, status: 'accepted', fromSec: 0, toSec: 1, atSec: 0, score: 1, scores: {} }] };
  inspectVisual(current, report, { failures: [], missing: [], review: [] }, measurement);
  const shot = report.shots![0]!;
  expect(measurement.verified[0]).toBe(shot.status === 'accepted');
  return { report, status: shot.status, visual: shot.visual?.[0] };
}

const render = (report: QualityReport) => renderToStaticMarkup(createElement(QualityReview, {
  report, pending: null, disabled: false, onCheck() {}, onSeek() {},
}));

it('surfaces the native denominator and keeps a single damaged pixel in review even below 8%', async () => {
  const localProtection = { checked: 2, cleared: 1, at: .5, pixels: 1, changed: 1,
    nativePixels: 25, nativeChanged: 1, neighbors: 2 };
  const fields = { instance: { ...instance, enclosed: .04, localProtection }, semantic: .97, scopedScene: undefined };
  const result = await check(fields);
  expect(result.status).toBe('needs_review');
  const html = render(result.report);
  expect(html).toContain('原分辨率 1/25 像素');
  expect(html).toContain('排除缩放混色 1/2 次');
  expect((await check({ ...fields, reversed: true })).status).toBe('needs_iteration');
  const proofs = [.5, .625].map(at => ({ at, cells: [90] }));
  const cleared = { ...fields, instance: { ...instance, enclosed: 0,
    localProtection: { ...localProtection, nativeChanged: 0, cleared: 2, proofs } } };
  // A disjoint one-pixel island at x=90 on the 384×216 segmentation plane.
  const plane = btoa(String.fromCharCode(90, 1) + String.fromCharCode(255).repeat(324) + String.fromCharCode(233));
  const supported = { ...track, points: track.points.map(p => ({ ...p, protected: plane })) };
  expect((await check(cleared, { plan: { ...job.plan!, editTrack: supported } })).status).toBe('accepted');
  expect((await check(cleared)).status).toBe('needs_review');
  const gap = { ...supported, points: supported.points.map(p => p.t === .75 ? { ...p, protected: undefined } : p) };
  expect((await check(cleared, { plan: { ...job.plan!, editTrack: gap } })).status).toBe('needs_review');
  const wrong = { ...cleared.instance.localProtection, proofs: [proofs[0], { at: .625, cells: [89] }] };
  expect((await check({ ...cleared, instance: { ...cleared.instance, localProtection: wrong } },
    { plan: { ...job.plan!, editTrack: supported } })).status).toBe('needs_review');
  expect((await check({ ...fields, instance: { ...fields.instance, localProtection: { ...localProtection, at: 1 } } })).status)
    .not.toBe('accepted');
});

it('keeps the raw semantic floor while reporting both independent minimum scores on a verified edit', async () => {
  const { report, status, visual } = await check();
  expect(status).toBe('accepted');
  expect(visual).toMatchObject({ semantic: .8, scopedScene });
  const html = render(report);
  for (const label of ['原片场景语义 80%', '预期替换场景 91%', '目标外背景 99%']) expect(html).toContain(label);
  expect((await check({ semantic: .71999 })).status).toBe('needs_iteration');
  expect((await check({ semantic: .72, scopedScene: { ...scopedScene, expected: .87, background: .87 } })).status).toBe('accepted');
  expect((await check({ phase: .375, scopedScene: { ...scopedScene, samples: 6 } })).status).toBe('accepted');
  expect((await check({ scopedScene: undefined })).status).toBe('needs_review');
  expect((await check({ scopedScene: undefined, semantic: .87 })).status).toBe('accepted');
});

it('shows which side of the limit a rounded score is on in both the reason and the report', async () => {
  const { report } = await check({ scopedScene: { ...scopedScene, expected: .86999 } });
  expect(report.issues[0]?.reason).toContain('预期替换场景相似度 <87%');
  expect(render(report)).toContain('预期替换场景 &lt;87%');
  const guarded = await check({ scopedScene: { ...scopedScene, coverage: .59999, outside: .00501, error: 4.001 } });
  const html = render(guarded.report);
  for (const value of ['&lt;60%', '&gt;0.5%', '&gt;4/255']) expect(html).toContain(value);
});

it('preserves independent hard failures when another guard requires review', async () => {
  for (const key of ['expected', 'background']) {
    const failed = { ...scopedScene, [key]: .70 };
    for (const delta of [{ error: 4.01 }, { outside: .00501 }, { coverage: .59999 }]) {
      expect((await check({ semantic: .97, scopedScene: { ...failed, ...delta } })).status).toBe('needs_iteration');
    }
    expect((await check({ semantic: .97, scopedScene: failed, instance: { ...instance, outside: .03 } })).status).toBe('needs_iteration');
    expect((await check({ semantic: .97, scopedScene: { ...failed, samples: 4 } })).status).toBe('needs_review');
  }
});

it('blocks a wrong prediction or background even when the original scene score is high', async () => {
  for (const key of ['expected', 'background']) {
    const score = (value: number) => check({ semantic: .97, scopedScene: { ...scopedScene, [key]: value } });
    expect((await score(.86999)).status).toBe('needs_review');
    expect((await score(.71999)).status).toBe('needs_iteration');
  }
});

it('never promotes malformed, missing or misaligned replacement evidence', async () => {
  for (const delta of [{ samples: 4 }, { samples: 7 }, { coverage: .59999 }, { outside: .00501 }, { error: 4.01 },
    { expected: null }, { background: 1.01 }, { coverage: NaN }, { error: -1 }, { outside: -.1 }]) {
    expect((await check({ semantic: .97, scopedScene: { ...scopedScene, ...delta } })).status).toBe('needs_review');
  }
  for (const delta of [{ phase: .375 }, { outputAtSec: .625 }, { pairedOutputAtSec: .625 }, { temporal: undefined }]) {
    expect((await check(delta)).status).toBe('needs_review');
  }
  expect((await check({ semantic: .68, scopedScene: null })).status).toBe('needs_iteration');
  expect((await check({}, { editBox: undefined })).status).toBe('needs_review');
  expect((await check({}, { editTarget: 'auto' })).status).toBe('needs_review');
  for (const editTrack of [{ ...track, label: 0 }, { ...track, points: track.points.map(p => ({ ...p, mask: 'bad' })) },
    { ...track, points: track.points.map(p => ({ ...p, others: [p.box!] })) }]) {
    expect((await check({}, { plan: { ...job.plan!, editTrack } })).status).toBe('needs_review');
  }
});

it('cannot bypass incomplete identity, subject protection or motion checks', async () => {
  for (const delta of [{ identity: { ...identity, matched: 7 } }, { interrupted: true }, { outside: .03 }, { enclosed: .79 }]) {
    expect((await check({ instance: { ...instance, ...delta } })).status).toBe('needs_review');
  }
  for (const [gap, counts] of [[{ recovered: true }, { recovered: 1 }], [{ reidentified: .9 }, { reidentified: 1 }],
    [{ cut: true }, {}]] as const) {
    const editTrack = { ...track, points: track.points.map((p, i) => i === 3 ? { ...p, ...gap } : p) };
    const result = await check({ instance: { ...instance, ...counts } }, { plan: { ...job.plan!, editTrack } });
    expect(result.status).toBe('needs_review');
  }
  for (const fields of [{ reversed: true }, { temporal: 'mirrored' }, { temporal: 'frozen' }, { otherDirection: 'right' },
    { action: '上车', otherAction: '下车' }, { instance: { ...instance, collateral: .21 } }]) {
    expect((await check(fields)).status).toBe('needs_iteration');
  }
});
