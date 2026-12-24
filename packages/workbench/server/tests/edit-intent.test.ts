import { expect, it } from 'vitest';
import type { JobRecord } from '../../shared/types.ts';
import { editIntent } from '../edit-intent.ts';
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
  ['replace both the rider on the motorcycle and the motorcycle', 'unknown'],
  ['replace the rider holding the phone and the phone', 'unknown'],
  ['replace only the motorcycle rider', 'person'],
  ['replace only the rider’s phone, keep the rider', 'object'],
  ["replace only the rider's phone", 'object'],
  ['将模特手中的手机替换为参考图商品，模特不变', 'object'],
  ['替换骑手手里的手机，保留原车', 'unknown'],
  ['replace the bike with the reference bike, keep the rider', 'object'],
  ['只换人和车', 'unknown'], ['换人，换车', 'unknown'], ['对齐构图', 'unknown'],
])('extracts bounded role codes from the editable plan: %s', (prompt, target) => {
  expect(editIntent(plan(prompt))).toMatchObject({ target, protect: true });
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
