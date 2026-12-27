import type { JobRecord } from '../shared/types.ts';
import { isPersonLayerKind, type ReplicationRecipe } from '../shared/recipe.ts';

export type EditIntent = {
  target: 'person' | 'object' | 'unknown';
  category: 'vehicle' | 'item' | 'any';
  protect: boolean;
};

const person = /骑手|骑行者|车手|司机|驾驶员|模特|人物|主角|演员|人像|行人|男女|男生|女生|男人|女人|人(?!物)|\b(?:person|people|rider|driver|woman|man|model|actor)\b/gi;
const vehicle = /车辆|车子|汽车|摩托|踏板车|单车|自行车|轿车|卡车|车(?!手)|\b(?:vehicle|bike|motorcycle|car|scooter|truck|bicycle)\b/gi;
const item = /物品|物体|实物|商品|产品|道具|手机|电脑|包包|背包|手袋|瓶子|水杯|饮料|鞋子|玩具|雨伞|球拍|\b(?:object|item|product|bag|bottle|cup|phone|umbrella)\b/gi;

// 换挡、换档 and 换道 describe motion. 换道具 still names an edit.
const replacement = /替换|更换|换掉|换成|换为|换(?![挡档]|道(?!具))|替代|\b(?:replace|change|swap)\b/i;

// Unambiguous bystander / secondary-cast / carrier qualifiers never refer to the primary edit target.
const strictBystanderPrefix =
  /^(?:(?:原片|画面|视频)(?:中|里)?的?)?(?:其他|其余|其它|背景|后景|远景|周边|周围|旁边|一旁|身旁|身边|身侧|身后|背后|远处|广告牌?|大屏|灯箱|屏幕|海报|画中|镜中|站台|同框|同行|配角)(?:中|里|上)?的?/;
const contextualBystanderPrefix =
  /^(?:(?:原片|画面|视频)(?:中|里)?的?)?(?:右侧|左侧|街头)(?:中|里|上)?的?/;
const bystanderPersonNoun = /(?:路人|行人|观众|旁观者|群演|乘客|游客)$/;
const styledBystanderPerson =
  /^(?:穿[^的]{1,8}的|(?:白|黑|红|蓝|绿|黄|灰|粉|紫|橙|棕|深|浅|花|条纹)(?:衣|服|裙|西装|外套|衬衫|短袖|长袖|裤)?(?:的)?)(?:女生|女子|女人|男生|男子|男人|女孩|男孩|人物|人像|人|模特|演员)$/;
const enBystanderPrefix =
  /^(?:the\s+)?(?:other|remaining|background|nearby|billboard|screen|poster|side)\s+/i;
const enBystanderPersonNoun = /\b(?:passers?by|bystanders?|crowd|pedestrians?)\b$/i;

function isBystanderPersonPhrase(phrase: string, hasPersonReplacement: boolean): boolean {
  if (
    strictBystanderPrefix.test(phrase) ||
    bystanderPersonNoun.test(phrase) ||
    enBystanderPrefix.test(phrase) ||
    enBystanderPersonNoun.test(phrase)
  ) {
    return true;
  }
  return (
    hasPersonReplacement &&
    (contextualBystanderPrefix.test(phrase) || styledBystanderPerson.test(phrase))
  );
}

function isBystanderObjectPhrase(phrase: string, hasObjectReplacement: boolean): boolean {
  if (strictBystanderPrefix.test(phrase) || enBystanderPrefix.test(phrase)) {
    return true;
  }
  return hasObjectReplacement && contextualBystanderPrefix.test(phrase);
}

// Require the noun itself at the end. Keeping a rider's pose or the car's
// trajectory does not mean that the rider or the car must remain unchanged.
function collectProtected(
  clause: string,
  excluded: Set<'person' | 'object'>,
  promptTargets: ReadonlySet<'person' | 'object'>,
) {
  const stem = clause.replace(/\s*(?:保持)?不(?:变|动)$|\s+unchanged$/i, '');
  const keep = /(?:保持|保留|\b(?:keep|preserve)\b)(.+)$/i.exec(stem);
  if (!keep && stem === clause) return;
  if (keep && /(?:不(?:要|得)?|禁止|勿|别|避免|\b(?:do not|don['’]t|never|not))\s*$/i.test(stem.slice(0, keep.index))) return;
  const protectedText = keep ? keep[1]!.split(replacement)[0]!.replace(/[只仅]$/, '') : stem;
  for (const part of protectedText.split(/和|与|及|、|\band\b/i)) {
    const phrase = part.split(/\b(?:on|riding|holding)\b/i)[0]!.trim();
    const endsWith = (rx: RegExp) => [...phrase.matchAll(rx)].some(m => m.index! + m[0].length === phrase.length);
    // A bystander or qualified secondary element is not the selected subject, even when both share a category.
    if (endsWith(person) && !isBystanderPersonPhrase(phrase, promptTargets.has('person'))) excluded.add('person');
    if ((endsWith(vehicle) || endsWith(item)) && !isBystanderObjectPhrase(phrase, promptTargets.has('object'))) excluded.add('object');
  }
}

// Resolve only the edited plan's instruction. The boilerplate mentions both
// roles, and the original topic may no longer agree with the reviewed prompt.
export function editIntent(job: Pick<JobRecord, 'plan' | 'topic' | 'editTarget'>): EditIntent {
  const prompt = (job.plan?.shots.find(s => s.id === 'source-edit')?.prompt ?? job.topic)
    .replace('编辑视频1，将指定人物或物品替换成图片1中的主体。', '')
    .replace('各镜保持目标外观一致，保留原视频的构图、切点、运镜、动作方向、遮挡关系和时长。只改变指定主体，不添加字幕或水印。', '');
  const targets = new Set<'person' | 'object'>();
  const excluded = new Set<'person' | 'object'>();
  const vehicles = !!prompt.match(vehicle);
  const products = !!prompt.replace(/物品|物体|商品|产品|\b(?:object|item|product)\b/gi, '').match(item);
  // Separate coordinated actions, not coordinated nouns ("replace A and B").
  const clauses = prompt
    .replace(/(不(?:要|得)?|禁止|勿|别|避免)\s*同时\s*(?=把|将|替换|更换|换|替代|保留|保持)/g, '$1')
    .split(/[\n。！？!?,，;；.]|但是?|(?=(?:不(?:要|得)?|勿|别|禁止)(?:把|将|替换|更换|换))/)
    .flatMap(part => part.split(/并且?|且|同时|然后|\b(?:and|then)\s+(?=(?:(?:then|also|only|do not|don't|never)\s+)*(?:replace|change|swap|keep|preserve)\b)/i));
  // First pass: collect affirmative replacement targets and explicit negative replacement exclusions.
  for (const clause of clauses) {
    const action = replacement.exec(clause);
    if (!action) continue;
    const prefix = clause.slice(0, action.index);
    const negative = /不(?:要|得)?|禁止|勿|别|避免|\b(?:do not|don't|never|not)\b/i.test(prefix);
    const pre = prefix.replace(/^.*[把将]/, '');
    const post = clause.slice(action.index + action[0].length)
      .replace(/(?:原有?)?(?:骑手|人物|人|车辆|车|物品)(?:保持)?不(?:变|动).*$/, '')
      .split(/成|为|保持|保留|\b(?:with|by|for|to|(?:(?:and|or)\s+)?(?:keep|preserve))\b/i)[0]!;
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
  // Second pass: evaluate protected phrases using affirmative promptTargets context.
  for (const clause of clauses) {
    collectProtected(clause.trim(), excluded, targets);
  }
  // The detector can bind one interacting person/item pair, never two independent objects.
  const selected = job.editTarget && job.editTarget !== 'auto' ? job.editTarget : undefined;
  if (selected) targets.add(selected);
  const candidate = [...targets][0];
  const target = candidate && targets.size === 1 && !excluded.has(candidate) && !(vehicles && products)
    ? candidate : 'unknown';
  const protect = !!selected || target === 'unknown' || (target === 'person' ? vehicles || !!prompt.match(item) : !!prompt.match(person)) ||
    /只|仅|其余|其他|保留|不变|\b(?:only|preserve|keep)\b/i.test(prompt);
  return { target, category: vehicles ? 'vehicle' : prompt.match(item) ? 'item' : 'any', protect };
}

export function editConflict(
  job: Pick<JobRecord, 'plan' | 'topic' | 'editTarget'> & { recipe?: ReplicationRecipe | null },
): string | undefined {
  // Multi-layer recipes intentionally target multiple distinct layers (e.g. person + product).
  // Validate each layer's own instruction against its own category rather than rejecting combined prompts.
  if (job.recipe && job.recipe.layers.length > 1) {
    for (const layer of job.recipe.layers) {
      const layerTarget = isPersonLayerKind(layer.kind) ? 'person' : 'object';
      const layerPrompt = [
        layer.instruction.trim(),
        layer.protectNote?.trim() ? `保留${layer.protectNote.trim().replace(/^保留/, '').replace(/不变$/, '')}不变` : '',
      ]
        .filter(Boolean)
        .join('。');
      if (!layerPrompt) continue;
      if (editIntent({ plan: null, topic: layerPrompt, editTarget: layerTarget }).target === 'unknown') {
        return `图层「${layer.label}」的替换说明或保护对象与该图层类型冲突，请检查后重试。`;
      }
    }
    return undefined;
  }
  if (job.editTarget && job.editTarget !== 'auto' && editIntent(job).target === 'unknown') {
    return '指令与所选替换对象冲突或包含多个目标，请修改指令或回步骤①调整替换对象。';
  }
}
