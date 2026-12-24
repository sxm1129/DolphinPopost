import type { JobRecord } from '../shared/types.ts';

export type EditIntent = {
  target: 'person' | 'object' | 'unknown';
  category: 'vehicle' | 'item' | 'any';
  protect: boolean;
};

const person = /骑手|骑行者|车手|司机|驾驶员|模特|人物|主角|演员|人像|行人|男女|男生|女生|男人|女人|人(?!物)|\b(?:person|people|rider|driver|woman|man|model|actor)\b/gi;
const vehicle = /车辆|车子|汽车|摩托|踏板车|单车|自行车|轿车|卡车|车(?!手)|\b(?:vehicle|bike|motorcycle|car|scooter|truck|bicycle)\b/gi;
const item = /物品|物体|实物|商品|产品|道具|手机|电脑|包包|背包|手袋|瓶子|水杯|饮料|鞋子|玩具|雨伞|球拍|\b(?:object|item|product|bag|bottle|cup|phone|umbrella)\b/gi;

// Resolve only the edited plan's instruction. The boilerplate mentions both
// roles, and the original topic may no longer agree with the reviewed prompt.
export function editIntent(job: JobRecord): EditIntent {
  const prompt = (job.plan?.shots.find(s => s.id === 'source-edit')?.prompt ?? job.topic)
    .replace('编辑视频1，将指定人物或物品替换成图片1中的主体。', '')
    .replace('各镜保持目标外观一致，保留原视频的构图、切点、运镜、动作方向、遮挡关系和时长。只改变指定主体，不添加字幕或水印。', '');
  const targets = new Set<'person' | 'object'>();
  const excluded = new Set<'person' | 'object'>();
  const vehicles = !!prompt.match(vehicle), products = !!prompt.match(item);
  const clauses = prompt.split(/[\n。！？,，;；.]|但是?|(?=(?:不(?:要|得)?|勿|别|禁止)(?:把|将|替换|更换|换))/);
  for (const clause of clauses) {
    const action = /替换|更换|换掉|换成|换为|换|替代|\b(?:replace|change|swap)\b/i.exec(clause);
    if (!action) continue;
    const prefix = clause.slice(0, action.index);
    const negative = /不(?:要|得)?|禁止|勿|别|避免|\b(?:do not|don't|never|not)\b/i.test(prefix);
    const pre = prefix.replace(/^.*[把将]/, '');
    const post = clause.slice(action.index + action[0].length)
      .replace(/(?:原有?)?(?:骑手|人物|人|车辆|车|物品)(?:保持)?不(?:变|动).*$/, '')
      .split(/成|为|保持|保留|\b(?:with|by|for|to|keep)\b/i)[0]!;
    const phrase = /[把将]/.test(prefix) || /^(?:换成|换为)$/.test(action[0]) || !post.trim() ? pre : post;
    // Check for a second requested role before discarding a relative clause.
    const joint = /和|与|及|、|或|\b(?:and|or)\b/i.test(phrase);
    const operand = joint ? phrase : phrase.split(/\b(?:on|riding|holding)\b/i)[0]!;
    const a = [...operand.matchAll(person)].at(-1), b = [...operand.matchAll(vehicle), ...operand.matchAll(item)]
      .sort((x, y) => x.index - y.index).at(-1);
    const roles = negative ? excluded : targets;
    const modifier = /的|['’]s\b|\b(?:motorcycle|bike|bicycle|scooter|car|truck)\s+(?:rider|driver)\b/i.test(operand);
    if (a && b && (joint || !modifier)) {
      roles.add('person');
      roles.add('object');
    } else if (a || b) roles.add((a?.index ?? -1) > (b?.index ?? -1) ? 'person' : 'object');
  }
  // The detector can bind one interacting person/item pair, never two independent objects.
  const candidate = [...targets][0];
  const target = candidate && targets.size === 1 && !excluded.has(candidate) && !(vehicles && products)
    ? candidate : 'unknown';
  const protect = target === 'unknown' || (target === 'person' ? vehicles || products : !!prompt.match(person)) ||
    /只|仅|其余|其他|保留|不变|\b(?:only|preserve|keep)\b/i.test(prompt);
  return { target, category: vehicles ? 'vehicle' : products ? 'item' : 'any', protect };
}
