import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { detectTools } from '../config.ts';
import { checkInstance, validInstance } from '../edit-review.ts';
import { readEvidence, type WindowPair } from '../vision.ts';
import { visualVerdict } from '../visual-review.ts';
import type { EditTrack, InstanceEvidence } from '../../shared/types.ts';

const portrait = { available: true, comparable: 9, matched: 9, conflicts: 0, before: .12, after: .59 };
const sample: InstanceEvidence = {
  total: 12, tracked: 12, samples: 10, targetFound: true, before: .7, after: .705, improved: .2,
  changed: .14, others: 1, collateral: 0, outside: 0, interrupted: false, segmentation: 'sam2',
  reidentified: 0, portrait,
  identity: { status: 'uncertain', usable: 0, matched: 0, conflicts: 0, repeated: 0 },
};
function check(fields: Partial<InstanceEvidence>) {
  const failures: string[] = [], review: string[] = [];
  const row = { ...sample, ...fields };
  expect(validInstance(row)).toBe(true);
  checkInstance(row, failures, review);
  return { failures, review };
}

it('uses paired portrait evidence for retained outfits, keeps safety gates and rejects implausible counts', () => {
  expect(check({})).toEqual({ failures: [], review: [] });
  expect(check({ portrait: undefined }).failures).not.toHaveLength(0);
  expect(check({ interrupted: true }).review).not.toHaveLength(0);
  expect(check({ collateral: .23 }).failures).not.toHaveLength(0);
  expect(check({ changed: 0 }).failures).not.toHaveLength(0);
  expect(validInstance({ ...sample, portrait: { ...portrait, conflicts: 1 } })).toBe(false);
  expect(validInstance({ ...sample, portrait: { ...portrait, after: Infinity } })).toBe(false);
});
it('flags repeated visible conflicts, but sends sparse or unavailable faces to review', () => {
  expect(check({ portrait: { ...portrait, matched: 0, conflicts: 8, after: .1 } }).failures).not.toHaveLength(0);
  const missingBody = check({ targetFound: false, identity: undefined, changed: 0,
    portrait: { ...portrait, matched: 0, conflicts: 9, after: .1 } });
  expect(missingBody.failures.join()).toContain('多帧人脸');
  expect(missingBody.failures.join()).toContain('头部区域');
  expect(missingBody.review.join()).toContain('目标图');
  const sparse = check({ portrait: { ...portrait, matched: 2, comparable: 2 } });
  expect(sparse.failures).toHaveLength(0);
  expect(sparse.review.join()).toContain('背身');
  expect(check({ portrait: { available: false, comparable: 0, matched: 0, conflicts: 0, before: 0, after: 0 } })
    .review.join()).toContain('人脸');
});

const tools = detectTools(resolve(import.meta.dirname, '../../../..'));
it.runIf(tools.vision)('rejects a face outside the segmentation and checks the source baseline', () => {
  const out = execFileSync(tools.vision!.python, ['-I', '-c', `
import sys, numpy as np
sys.dont_write_bytecode=True
sys.path.insert(0,sys.argv[1])
from portrait_check import face_in_scope, summary, PortraitCheck
from subject_masks import encode
mask = np.zeros((216,384),np.uint8)
mask[:120,50:140]=1
p=dict(box=[.1,0,.7,1],mask=encode(mask))
assert face_in_scope(p,.25,.2)
assert not face_in_scope(p,.6,.2)
assert not face_in_scope(p,.25,.55)
p["protected"]=encode(mask)
assert not face_in_scope(p,.25,.2)
a=summary([(.2,.58),(.7,.7),(.1,.1),(.2,.29)],True,[.1,.2,.3,.4])
assert a['firstConflictSec']==.2 and a['matched']==1 and a['conflicts']==2 and a['comparable']==4
checker = PortraitCheck.__new__(PortraitCheck)
checker.target = True
checker.samples = {('reference',0): .1, ('other',0): .65, ('reference',3/24): .4, ('other',2/24): .15}
paired = checker.report([(0,0),(1/24,1/24),(3/24,2/24)])
assert paired['firstConflictRefSec'] == 3/24 and paired['firstConflictSec'] == 2/24
print('ok')
`, resolve(tools.repoRoot, 'packages/workbench/tools')], { encoding: 'utf8' });
  expect(out.trim()).toBe('ok');
});

it.runIf(tools.vision)('excludes collapsed landmarks on either clock but keeps real profile conflicts', () => {
  const out = execFileSync(tools.vision!.python, ['-I', '-B', '-c', `
import sys, json, numpy as np
sys.path.insert(0,sys.argv[1])
from portrait_check import PortraitCheck
from subject_masks import encode
class Detector:
    def setInputSize(self, size): pass
    def detect(self, image):
        gap = image[0,0,0].item()
        return None, [np.array([20,10,40,48, 44,26,44+gap,26, 60,34, 45,46,51,46, .92])]
class Recognizer:
    def alignCrop(self, image, row): return image
    def feature(self, image): return np.array([0.,1.])
checker=PortraitCheck.__new__(PortraitCheck)
checker.detector, checker.net = Detector(), Recognizer()
checker.target, checker.samples = np.array([1.,0.]), {}
point=dict(box=[0,0,1,1],mask=encode(np.ones((216,384),np.uint8)))
for i,(a,b) in enumerate([(1,8),(8,1),(0,0),(8,8),(8,8),(8,8)]):
    for side,gap in [('reference',a),('other',b)]:
        checker.sample(side,i,np.full((100,100,3),gap,np.uint8),point)
print(json.dumps([checker.report([(i,i) for i in range(n)]) for n in [3,6]]))
`, resolve(tools.repoRoot, 'packages/workbench/tools')], { encoding: 'utf8' });
  const [hidden, visible] = JSON.parse(out);
  expect(hidden).toMatchObject({ available: true, comparable: 0, conflicts: 0 });
  expect(check({ portrait: hidden }).review.join()).toContain('背身');
  expect(visible).toMatchObject({ comparable: 3, conflicts: 3, firstConflictSec: 3 });
  expect(check({ portrait: visible }).failures.join()).toContain('多帧人脸');
});

it('binds face evidence to each requested portrait window and preserves motion failures', async () => {
  const track: EditTrack = { label: 0, fps: 12, segmentation: 'sam2', points: Array.from({ length: 24 },
    (_, i) => ({ t: i / 12, box: [0, 0, .4, 1], others: [[.6, 0, .4, 1]] })) };
  const windows: WindowPair[] = [0, 1].map(from => {
    const span = { from, to: from + 1 };
    return { reference: span, other: span, useAnchor: true, sourceEdit: true, portrait: true, track,
      edit: { target: 'person', protect: true, category: 'any' } };
  });
  const rows = windows.map((_, index) => ({ index, phase: .5, direction: 'unknown', otherDirection: 'unknown',
    temporal: index ? 'frozen' : 'aligned', reversed: false, subject: .5, semantic: .99,
    editMatch: { before: .4, after: .6 }, instance: sample }));
  const read = () => readEvidence(async () => rows, windows, new AbortController().signal, 'anchor.png');
  const parsed = await read();
  expect(visualVerdict(parsed![0]!, true, true, true).status).toBe('accepted');
  expect(visualVerdict(parsed![1]!, true, true, true).status).toBe('needs_iteration');
  rows[1]!.instance = { ...sample, portrait: { ...portrait, matched: 8, conflicts: 1, firstConflictSec: .25 } };
  expect((await read())![1]).toBeUndefined();
  for (const firstConflictRefSec of [.25, NaN, 1.5, 1.26]) {
    rows[1]!.instance = { ...sample, portrait: { ...portrait, matched: 8, conflicts: 1, firstConflictSec: 1.25, firstConflictRefSec } };
    expect((await read())![1]).toBeUndefined();
  }
  expect(validInstance({ ...sample, portrait: { ...portrait, firstConflictRefSec: 0 } })).toBe(false);
  windows[0]!.portrait = false;
  rows[1]!.instance = { ...sample, portrait: undefined };
  expect(await read()).toEqual([undefined, undefined]);
});
