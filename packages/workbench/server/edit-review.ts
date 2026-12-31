import { MAX_EDIT_MARKS, MOTION_LABELS, type EditRegions, type InstanceEvidence, type RegionMatch } from '../shared/types.ts';

function unit(n: unknown) {
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1;
}
export function validInstance(value: unknown): value is InstanceEvidence {
  if (!value || typeof value !== 'object') return false;
  const r = value as InstanceEvidence;
  if (r.unverifiedProtection !== undefined && r.unverifiedProtection !== true) return false;
  if (r.localProtection !== undefined) {
    if (!r.localProtection || r.segmentation !== 'sam2') return false;
    const { checked, cleared, at, pixels, changed, nativePixels, nativeChanged, neighbors } = r.localProtection;
    if (![checked, cleared, pixels, changed, nativePixels, nativeChanged, neighbors].every(Number.isSafeInteger) ||
        !Number.isFinite(at) || at < 0 || at > 125 || checked < 1 || checked > 64 || cleared < 0 || cleared > checked ||
        (pixels === 0 ? changed !== 0 || nativeChanged < 1 : changed < 1 || changed > pixels) ||
        pixels > 12 || nativePixels <= pixels || nativePixels > 4096*2160 ||
        nativeChanged < 0 || nativeChanged > nativePixels || neighbors < 0 || neighbors > 2 ||
        (cleared === checked) !== (nativeChanged === 0 && neighbors === 2)) return false;
    const floor = nativeChanged ? nativeChanged/nativePixels : neighbors === 2 ? 0 : changed/pixels;
    if ((r.enclosed ?? 0) + .00005 < floor) return false;
    const proofs = r.localProtection.proofs;
    if (cleared === checked && (!Array.isArray(proofs) || proofs.length !== cleared ||
        !proofs.every(p => p && Number.isFinite(p.at) && Array.isArray(p.cells) && p.cells.length > 0 &&
          p.cells.length <= 48 && p.cells.every(Number.isSafeInteger)) || !proofs.some(p => p.at === at))) return false;
  }
  if (r.recovered !== undefined && (!r.segmentation || !Number.isInteger(r.recovered) ||
      r.recovered < 0 || r.recovered > r.total)) return false;
  if (r.sceneStretched !== undefined && (r.sceneStretched !== true ||
      r.identity?.status !== 'matched' || r.identity.matched !== r.samples || r.tracked !== r.total || r.interrupted)) return false;
  if (r.product !== undefined) {
    if (!r.product || typeof r.product.available !== 'boolean' || !unit(r.product.matchedRatio) ||
        !Array.isArray(r.product.missingKeywords) ||
        !r.product.missingKeywords.every(k => typeof k === 'string') ||
        (r.product.aspectDrift !== undefined && (!Number.isFinite(r.product.aspectDrift) || r.product.aspectDrift < 0))) {
      return false;
    }
  }
  if (r.portrait !== undefined) {
    if (!r.portrait || !r.segmentation) return false;
    const { available, before, after, comparable, matched, conflicts } = r.portrait;
    if (r.portrait.firstConflictSec !== undefined &&
        (!conflicts || !Number.isFinite(r.portrait.firstConflictSec) || r.portrait.firstConflictSec < 0)) return false;
    if (r.portrait.firstConflictRefSec !== undefined && (r.portrait.firstConflictSec === undefined ||
        !Number.isFinite(r.portrait.firstConflictRefSec) || r.portrait.firstConflictRefSec < 0)) return false;
    if (typeof available !== 'boolean' || (!available && comparable) ||
        ![before, after].every(n => Number.isFinite(n) && Math.abs(n) <= 1) ||
        ![comparable, matched, conflicts].every(n => Number.isInteger(n) && n >= 0) ||
        comparable > r.tracked || matched + conflicts > comparable ||
        (!comparable && (before !== 0 || after !== 0))) return false;
  }
  if (r.identity !== undefined) {
    const identity = r.identity;
    if (!r.segmentation || !r.targetFound || !identity) return false;
    const { usable, matched, conflicts, repeated, aliased = 0 } = identity;
    if (![usable, matched, conflicts, repeated, aliased].every(n => Number.isInteger(n) && n >= 0) ||
        usable > r.samples || matched + conflicts + aliased > usable || repeated > conflicts ||
        (repeated > 0 && repeated < 3)) return false;
    const quorum = Math.max(3, Math.ceil(r.samples * .7));
    const status = matched >= quorum && !conflicts && !aliased ? 'matched'
      : repeated >= quorum && !matched ? 'mismatch' : 'uncertain';
    if (identity.status !== status) return false;
    if (identity.stretched !== undefined &&
        (identity.stretched !== true || status !== 'matched' || matched < 4)) return false;
  }
  if (r.attributed !== undefined && (r.segmentation !== 'sam2' && r.attributed !== 0 ||
      !Number.isInteger(r.attributed) || r.attributed < 0 || r.attributed > r.tracked*r.others)) return false;
  if (r.segmentation !== undefined && ((r.segmentation !== 'sam2' && r.segmentation !== 'grabcut') ||
      typeof r.reidentified !== 'number' || !Number.isInteger(r.reidentified) ||
      r.reidentified < 0 || r.reidentified > r.total)) return false;
  return [r.total,r.tracked,r.samples,r.others].every(n => Number.isInteger(n) && n >= 0) &&
    r.total <= 481 + MAX_EDIT_MARKS && r.tracked <= r.total && r.samples <= Math.min(r.tracked, 10) && r.others <= 12 &&
    typeof r.targetFound === 'boolean' && typeof r.interrupted === 'boolean' &&
    [r.before,r.after,r.improved,r.changed].every(unit) &&
    [r.collateral,r.outside].every(n => n === null || unit(n)) && (r.enclosed == null || unit(r.enclosed));
}

export function checkInstance(
  r: InstanceEvidence,
  failures: string[],
  review: string[],
  productReasons?: string[],
) {
  if (r.identity?.stretched || r.sceneStretched)
    review.push('主体比例变化时目标纹理多帧保持固定，请检查贴图拉伸或动作失真');
  if (r.identity?.status === 'mismatch') failures.push('多次采样的替换纹理与目标图明显不符，请检查目标身份');
  if (!r.portrait && (r.identity?.status === 'uncertain' || (r.segmentation && !r.identity)))
    review.push('目标图的局部纹理证据不足或不一致，请核对主体身份');
  if (r.recovered) review.push('遮挡或长时间失跟后重新关联了目标，请核对是否为同一主体');
  if (r.segmentation === 'grabcut') review.push('当前使用传统前景分割，请核对遮挡与主体轮廓');
  if (r.reidentified) review.push('跨镜重新定位了目标，请核对是否为同一主体');
  const gain = Math.round((r.after - r.before) * 10000) / 10000;
  if (r.outside === null || r.unverifiedProtection || (r.others && r.collateral === null && r.enclosed == null))
    review.push('框外或其他主体的独立可见区域不足');
  if ((r.enclosed ?? 0) > .08) review.push('目标框内的保护区域发生明显变化，请核对重叠主体');
  else if (r.localProtection && r.localProtection.cleared < r.localProtection.checked)
    review.push('极小保护区仍有原分辨率像素变化，请核对重叠主体');
  if ((r.collateral ?? 0) > .20 || (r.outside ?? 0) > .08) failures.push('检测到框外画面或受保护主体被明显改动');
  else if ((r.collateral ?? 0) > .08 || (r.outside ?? 0) > .025) review.push('请核对框选边缘和其他主体的变化');
  if (r.tracked < r.total || r.interrupted) review.push('框选目标跟踪或替换中断，请检查遮挡和切镜位置');
  if (!r.targetFound || r.samples < 3) review.push('目标图或框内可见区域证据不足，请核对目标');
  let faceReason: string | undefined;
  if (r.portrait) {
    // A portrait edit preserves clothing. A whole-body embedding alone cannot
    // demonstrate (or rule out) the facial replacement in this mode.
    const p = r.portrait;
    if (r.samples >= 3 && r.changed <= .02) failures.push('头部区域未检测到明显替换');
    // Return the face finding separately so the caller can place it at the
    // detector's conflict frame without moving unrelated scene findings.
    const face = (list: string[], message: string) => {
      list.push(message);
      return message;
    };
    if (!p.available) faceReason = face(review, '缺少可用的单人头像或本地人脸模型，请核对人物身份');
    else if (p.comparable < 3) faceReason = face(review, '背身、侧脸或遮挡导致可比人脸不足 3 帧，请复核人物身份');
    else if (p.conflicts >= Math.ceil(.7 * p.comparable) && !p.matched)
      faceReason = face(failures, '多帧人脸与目标图明显不符或相对原片没有改善');
    else if (p.comparable < r.tracked * .5 || p.matched < p.comparable * .7 ||
        p.conflicts || p.after < .38 || p.after - p.before < .08 ||
        r.identity?.conflicts || r.identity?.aliased || gain < -.04 || r.after < .55)
      faceReason = face(review, '可比人脸覆盖不足或匹配不稳定，请核对转头和遮挡前后的人物身份');
  } else if (r.targetFound && r.samples >= 3) {
    if (r.changed <= .02 || gain <= .01 || r.after < .55) failures.push('框选区域未验证到指定替换');
    else if (r.after < .65 || gain < .04 || r.improved < .6) review.push('框选区域的目标匹配提升不稳定');
  }
  if (r.product) {
    const pushProduct = (msg: string) => {
      review.push(msg);
      productReasons?.push(msg);
    };
    if (r.product.available) {
      if (r.product.matchedRatio < 0.5) {
        pushProduct(`商品包装关键文字识别保留率偏低（${Math.round(r.product.matchedRatio * 100)}%），请复核包装字迹与 Logo 清晰度`);
      } else if (r.product.missingKeywords.length > 0) {
        pushProduct(`商品包装部分文字未清晰检出（${r.product.missingKeywords.slice(0, 3).join('、')}），请人工核对`);
      }
    }
    if ((r.product.aspectDrift ?? 0) > 0.22) {
      pushProduct('商品比例相对参考图存在明显拉伸，请核对透视与边缘');
    }
  }
  return faceReason;
}

function comparable(row: RegionMatch): row is Required<RegionMatch> {
  return unit(row.before) && unit(row.after) && unit(row.improved) && typeof row.reverted === 'boolean';
}
function region(row?: RegionMatch) {
  return !!row && unit(row.retention) && unit(row.floor) && row.floor <= row.retention &&
    (comparable(row) || (row.before === undefined && row.after === undefined && row.improved === undefined && row.reverted === undefined));
}

export function validRegions(value: unknown): value is EditRegions {
  if (!value || typeof value !== 'object') return false;
  const r = value as EditRegions, c = r.clock;
  return region(r.person) && region(r.object) && region(r.masked) &&
    Number.isInteger(r.samples) && r.samples >= 3 && r.samples <= 5 &&
    (r.appearanceSamples === undefined || (Number.isInteger(r.appearanceSamples) &&
      r.appearanceSamples >= r.samples && r.appearanceSamples <= 10)) &&
    unit(r.paletteGain) && Number.isFinite(r.displacement) && r.displacement >= 0 && r.displacement <= Math.SQRT2 &&
    typeof r.direction === 'string' && Object.hasOwn(MOTION_LABELS, r.direction) &&
    typeof r.otherDirection === 'string' && Object.hasOwn(MOTION_LABELS, r.otherDirection) &&
    (c === null || (!!c && typeof c.interrupted === 'boolean' && unit(c.backgroundError) && Number.isFinite(c.lag) && Math.abs(c.lag) <= 125 &&
      Number.isFinite(c.jitter) && c.jitter >= 0 && c.jitter <= 125));
}

const gain = (m: RegionMatch) => comparable(m) ? Math.round((m.after - m.before) * 10000) / 10000 : 0;

// Compare a target against its own unedited baseline across time. The original
// scene and target may have very different backgrounds, poses and scales.
export function checkEdit(target: 'person' | 'object', r: EditRegions,
  failures: string[], review: string[], hints: string[]) {
  const person = target === 'person', name = person ? '人物' : '物品';
  const change = person ? r.person : r.object;
  const keep = person ? r.masked : r.person;
  const preserved = person ? '物品' : '人物';
  const wrongPerson = r.paletteGain >= .05 && gain(r.person) >= .04;
  const wrongItem = gain(r.object) >= .08 && gain(r.masked) > .01 && r.object.retention < .86;
  const contamination = person ? wrongItem : wrongPerson;
  if (contamination || keep.retention < .72 || keep.floor < .60) {
    failures.push(`应保留的${preserved}被改动，疑似连同${name}一起替换`);
    hints.push(`仅替换${name}，保留原片中${preserved}的轮廓、材质与配色`);
  } else if (keep.retention < .84 || keep.floor < .70) {
    review.push(`原片${preserved}的保留程度不足，请核对遮挡和外观`);
  }
  if (!comparable(change) || (!person && !comparable(r.masked))) {
    review.push('目标区域匹配证据不完整');
  } else if (gain(change) <= .01 || change.after < .55 || change.retention >= .98) {
    failures.push(`未验证到指定${name}的有效替换`);
    hints.push(`按目标图还原${name}外观，保持其余主体不变`);
  } else if (change.reverted || (!person && r.masked.reverted)) {
    review.push('连续采样与原片高度相似，请核对替换对象是否中途恢复原样');
  } else if (change.after < .65 || gain(change) < .04 || change.improved < .6 ||
      (!person && (gain(r.masked) <= .01 || (r.masked.improved ?? 0) < .5))) {
    review.push(`目标${name}的局部匹配提升不稳定`);
  }
  if (r.samples < 4) review.push('可定位的主体画面不足，请核对遮挡段');
  if (r.direction === 'unknown' || r.otherDirection === 'unknown') {
    review.push('局部主体运动方向不明确，请核对轨迹');
  } else if (r.direction !== r.otherDirection) {
    failures.push('局部主体运动方向与原片不符');
    hints.push('保持被替换主体在原镜头中的运动方向');
  }
  const clock = r.clock;
  const syncLimit = .2, backgroundLimit = .15, positionLimit = .15;
  if (!clock || clock.jitter > .125 || clock.backgroundError > backgroundLimit) {
    review.push('背景跟拍进度不确定，请核对连续运动');
  } else if (Math.abs(clock.lag) > .25) {
    failures.push(`连续跟拍${clock.lag > 0 ? '滞后' : '提前'} ${Math.round(Math.abs(clock.lag) * 1000)} 毫秒`);
    hints.push('按原片逐段对齐主体位置和运镜进度，避免动作整体提前或延后');
  } else if (clock.interrupted || Math.abs(clock.lag) > syncLimit) {
    review.push('跟拍存在持续偏移，请核对局部停顿或跳帧');
  } else if (r.displacement <= positionLimit && Math.hypot(r.displacement / positionLimit,
      clock.lag / syncLimit, clock.backgroundError / backgroundLimit) > 1) {
    // Express each component in units of its existing review limit. Combined
    // drift calls for a playback check, not a claim of identity failure.
    review.push('主体位置、跟拍时间和背景偏差叠加，请对照原片核对动作、遮挡时机和其他主体');
  }
  if (r.displacement > .2) failures.push('主体运动轨迹与参考画面明显错位');
  else if (r.displacement > positionLimit) review.push('主体轨迹偏离参考位置');
}
