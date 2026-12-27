import { expect, it } from 'vitest';
import type { JobRecord } from '../../shared/types.ts';
import { editConflict, editIntent } from '../edit-intent.ts';
import { visualStamp } from '../vision.ts';

function plan(prompt: string) {
  return { anchorStrategy: 'source_edit', topic: '只换人', workDir: '.', plan: {
    shots: [{ id: 'source-edit', kind: 'host_talk', prompt:
      '编辑视频1，将指定人物或物品替换成图片1中的主体。\n' + prompt + '\n各镜保持目标外观一致，保留原视频的构图。' }],
  } } as JobRecord;
}

it.each([
  ['仅把骑手驾驶的摩托车换成越野车，保留原骑手', 'object'],
  ['仅替换正在骑车的骑手，不要换车', 'person'],
  ['换车不换人', 'object'], ['只换人，保持自行车', 'person'],
  ['只换骑手但车保持不变', 'person'], ['只换人车不变', 'person'], ['只换车人不变', 'object'],
  ['只允许替换骑手，其他元素保持不变', 'person'], ['仅需更换骑手，其余不变', 'person'],
  ['不要把车换掉，保留原车', 'unknown'], ['换车，不要换车', 'unknown'],
  ['replace only the rider on the motorcycle, keep the motorcycle', 'person'],
  ['replace only the rider on the motorcycle and keep the motorcycle', 'person'],
  ['replace only the rider holding the phone and keep the phone', 'person'],
  ['replace the rider and the motorcycle and keep the street', 'unknown'],
  ['replace both the rider on the motorcycle and the motorcycle', 'unknown'],
  ['replace the rider holding the phone and the phone', 'unknown'],
  ['replace only the motorcycle rider', 'person'],
  ['replace only the rider’s phone, keep the rider', 'object'],
  ["replace only the rider's phone", 'object'],
  ['将模特手中的手机替换为参考图商品，模特不变', 'object'],
  ['替换骑手手里的手机，保留原车', 'unknown'],
  ['替换骑手手里的物品，保留原车', 'unknown'],
  ['replace the product in her hand and keep the motorcycle', 'unknown'],
  ['replace the product in her hand and keep the motorcycle!', 'unknown'],
  ['保留原车并替换骑手', 'person'], ['保持原车不变并替换骑手', 'person'],
  ['保留原车只替换骑手', 'person'], ['保留原车且替换骑手', 'person'],
  ['保留原车并将骑手替换成图中人物', 'person'],
  ['保留原车只替换车', 'unknown'],
  ['替换骑手，不要同时替换摩托车', 'person'], ['替换摩托车，不要同时替换骑手', 'object'],
  ['替换骑手，同时替换摩托车', 'unknown'], ['替换骑手，不要同时换人', 'unknown'],
  ['替换骑手，不得同时换车', 'person'], ['仅换道具，保留原骑手', 'object'],
  ['保留骑手换挡动作，只换骑手', 'person'], ['保留骑手换道动作，只换骑手', 'person'],
  ['保留骑手并替换摩托车', 'object'], ['keep the motorcycle and replace the rider', 'person'],
  ['keep the rider unchanged and only replace the motorcycle!', 'object'],
  ['preserve the bike and replace the rider', 'person'],
  ['keep the motorcycle and replace the motorcycle', 'unknown'],
  ['替换物品（摩托车），保留原骑手', 'object'],
  ['replace the bike with the reference bike, keep the rider', 'object'],
  ['只换人和车', 'unknown'], ['换人，换车', 'unknown'], ['对齐构图', 'unknown'],
])('extracts bounded role codes from the editable plan: %s', (prompt, target) => {
  expect(editIntent(plan(prompt))).toMatchObject({ target, protect: true });
});

it.each([
  ['person', '人物保持不变'], ['person', 'keep the rider unchanged'], ['person', '只换人，保留原骑手'],
  ['person', '保留人物和车辆'], ['object', '保留人物和车辆'],
  ['person', 'keep the rider unchanged!'], ['person', 'keep the rider on the motorcycle'],
  ['object', 'replace the product in her hand and keep the motorcycle!'],
  ['object', 'keep the motorcycle?'], ['person', '保留骑手并替换人物'],
  ['object', '物品不变'], ['object', '保留原车'], ['object', 'keep the original product'],
  ['object', '替换骑手手里的物品，保留原车'], ['object', 'replace the product in her hand and keep the motorcycle'],
] as const)('blocks a conflicting %s selection before generation: %s', (editTarget, prompt) => {
  expect(editConflict({ ...plan(prompt), editTarget })).toContain('冲突');
});

it.each([
  ['person', '只替换指定人物的脸、发型和眼镜，保留屏幕、倒影和其他人物。'],
  ['person', '保持人物姿势，保留原车'], ['person', 'keep the rider’s pose unchanged'],
  ['person', '保留原车并替换骑手'], ['object', '保留骑手并替换摩托车'],
  ['person', '不要保留原骑手'], ['person', 'do not keep the rider'],
  ['person', 'keep the motorcycle and replace the rider'],
  ['person', 'keep the motorcycle and only replace the rider'],
  ['object', 'keep the rider on the motorcycle'],
  ['person', '替换骑手，保留骑手换挡动作'], ['person', '替换骑手，保留骑手换档动作'],
  ['person', '替换骑手，不要同时替换摩托车'], ['object', '替换摩托车，禁止同时换人'],
  ['object', '车的轨迹保持不变，保留原骑手'], ['object', '保持车手的姿势，物品（摩托车）'],
  ['person', '将前景穿深色外套的男生换成图片中的人物，保持原片广告牌人物、白西装女生、橙色礼盒与背景不变'],
  ['person', '替换前景男生，保留大屏人像、后景行人、旁边女生和广告牌演员'],
  ['person', 'replace the foreground man, keep background people and billboard actor unchanged'],
  ['object', '替换手中礼盒，保留其他物品和背景车辆不变'],
] as const)('allows preserving attributes of the selected %s: %s', (editTarget, prompt) => {
  expect(editConflict({ ...plan(prompt), editTarget })).toBeUndefined();
});

it('uses an explicit choice for descriptions without a verb and binds it to the visual evidence', () => {
  const job = plan('图中左侧，绿色摩托车，白色头盔');
  expect(editIntent(job).target).toBe('unknown');
  job.editTarget = 'person';
  expect(editIntent(job)).toEqual({ target: 'person', category: 'vehicle', protect: true });
  const key = visualStamp(job);
  job.editTarget = 'object';
  expect(editIntent(job)).toEqual({ target: 'object', category: 'vehicle', protect: true });
  expect(visualStamp(job)).not.toBe(key);
});

it('invalidates an approval on role changes, but not harmless prompt adjustments', () => {
  const stamp = visualStamp(plan('替换人物，保留车辆'));
  expect(visualStamp(plan('替换车辆，保留人物'))).not.toEqual(stamp);
  expect(visualStamp(plan('替换人物，保留车辆。优化清晰度'))).toEqual(stamp);
  const changed = plan('只换车，保留原骑手');
  const old = visualStamp(changed);
  changed.plan!.shots[0]!.prompt += '更正指令，只换骑手，不要换车。';
  expect(editIntent(changed).target).toBe('unknown');
  expect(visualStamp(changed)).not.toEqual(old);
});
