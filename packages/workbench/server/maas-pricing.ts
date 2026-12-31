import type { CostEstimate, CostEstimateItem, JobModels, PlannedShot, VoiceMode } from '../shared/types.ts';
import {
  MAX_JSON_BYTES,
  createCancelledError,
  normalizeMaasBaseUrl,
  readResponseTextLimited,
  safeMaasFetch,
} from './maas-http.ts';
import { countTtsChars } from './maas-rewrite.ts';

interface ModelPricingTier {
  cny_per_sec?: number | string | null;
  unit_price?: number | string | null;
  video_token_price_1m?: string | number | null;
  currency?: string;
}

interface ModelDetailResponse {
  currency?: string;
  data?: {
    currency?: string;
    price_model?: {
      currency?: string;
    };
    unit_price?: string | number | null;
    image_price?: string | number | null;
    output_price_per_m?: string | number | null;
    pricing_unit?: string;
    pricing_tiers?: Record<string, ModelPricingTier>;
  };
}

export interface EstimateCostOptions {
  includeAnchorImage?: boolean;
  sourceEdit?: boolean;
  editNarration?: boolean;
  reuseSourceVideo?: boolean;
  editLayers?: readonly { label: string }[];
  editWindows?: readonly { id: string; label: string; seconds: number; kind?: 'local_edit' | 'ai_reshoot'; oversize?: boolean }[];
  ttsText?: string;
}

interface NormalizedModelDetail {
  currency?: string;
  data: NonNullable<ModelDetailResponse['data']>;
}

async function fetchModelDetail(
  baseUrl: string,
  apiKey: string,
  modelId: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<NormalizedModelDetail | null> {
  if (!baseUrl || !apiKey || !modelId) return null;
  if (signal?.aborted) throw createCancelledError();
  try {
    const res = await safeMaasFetch(
      fetchImpl,
      `${baseUrl}/v1/models/${encodeURIComponent(modelId)}`,
      baseUrl,
      { headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' } },
      10_000,
      signal,
    );
    if (!res.ok) return null;
    const text = await readResponseTextLimited(res, MAX_JSON_BYTES);
    const json = JSON.parse(text) as ModelDetailResponse;
    if (!json?.data || typeof json.data !== 'object') return null;
    return { currency: json.currency, data: json.data };
  } catch (err) {
    if (signal?.aborted) throw createCancelledError();
    void err;
    return null;
  }
}

export function parsePositiveNumber(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? value : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const n = Number(trimmed);
    return Number.isFinite(n) && n > 0 ? n : null;
  }
  return null;
}

function normalizeCurrency(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const upper = raw.trim().toUpperCase();
  if (!upper) return null;
  if (upper === 'CNY' || upper === 'RMB' || upper === '¥' || upper === '￥') return 'CNY';
  return upper;
}

function findPricingTier(
  tiers: Record<string, ModelPricingTier> | undefined,
  resolution: JobModels['videoResolution'],
): ModelPricingTier | undefined {
  if (!tiers || typeof tiers !== 'object') return undefined;
  const target = resolution.toLowerCase();
  for (const [k, v] of Object.entries(tiers)) {
    if (k.trim().toLowerCase() === target) return v;
  }
  return undefined;
}

interface PricedResult {
  amountCny: number | null;
  currency: string | null;
  reason?: 'currency_unknown' | 'currency_mismatch' | 'unit_unknown' | 'unpriced';
}

function estimateVideoClipPrice(
  detail: NormalizedModelDetail | null,
  seconds: number,
  resolution: JobModels['videoResolution'],
): PricedResult {
  if (!detail) return { amountCny: null, currency: null, reason: 'unpriced' };
  const tier = findPricingTier(detail.data.pricing_tiers, resolution);
  const declaredCurrency = normalizeCurrency(
    tier?.currency ?? detail.data.currency ?? detail.data.price_model?.currency ?? detail.currency,
  );

  const cnyPerSec = parsePositiveNumber(tier?.cny_per_sec);
  if (cnyPerSec !== null) {
    if (declaredCurrency && declaredCurrency !== 'CNY') {
      return { amountCny: null, currency: declaredCurrency, reason: 'currency_mismatch' };
    }
    return { amountCny: Number((cnyPerSec * seconds).toFixed(2)), currency: 'CNY' };
  }

  const unit = typeof detail.data.pricing_unit === 'string' ? detail.data.pricing_unit.trim().toLowerCase() : '';
  if (unit === 'video_second' || unit === 'per_video_second' || unit === 'per_second') {
    const perSec = parsePositiveNumber(tier?.unit_price ?? detail.data.unit_price);
    if (perSec !== null) {
      if (declaredCurrency === 'CNY') {
        return { amountCny: Number((perSec * seconds).toFixed(2)), currency: 'CNY' };
      }
      return {
        amountCny: null,
        currency: declaredCurrency,
        reason: declaredCurrency ? 'currency_mismatch' : 'currency_unknown',
      };
    }
  }

  // Do NOT invent guessed token/sec fallback from output_price_per_m.
  return { amountCny: null, currency: declaredCurrency, reason: 'unpriced' };
}

const KNOWN_IMAGE_UNITS = new Set(['per_image', 'image', '1_image', 'per_request', 'request']);

function estimateImagePrice(detail: NormalizedModelDetail | null): PricedResult {
  if (!detail) return { amountCny: null, currency: null, reason: 'unpriced' };
  const declaredCurrency = normalizeCurrency(
    detail.data.currency ?? detail.data.price_model?.currency ?? detail.currency,
  );
  const unit = (detail.data.pricing_unit ?? '').trim().toLowerCase();
  const imagePrice = parsePositiveNumber(detail.data.image_price);
  const unitPrice = parsePositiveNumber(detail.data.unit_price);

  let chosen: number | null = null;
  if (imagePrice !== null && (unit === '' || KNOWN_IMAGE_UNITS.has(unit))) {
    chosen = imagePrice;
  } else if (unitPrice !== null && KNOWN_IMAGE_UNITS.has(unit)) {
    chosen = unitPrice;
  }

  if (chosen === null) {
    return { amountCny: null, currency: declaredCurrency, reason: unit ? 'unit_unknown' : 'unpriced' };
  }
  if (declaredCurrency === 'CNY') {
    return { amountCny: Number(chosen.toFixed(2)), currency: 'CNY' };
  }
  return {
    amountCny: null,
    currency: declaredCurrency,
    reason: declaredCurrency ? 'currency_mismatch' : 'currency_unknown',
  };
}

function estimateTtsPrice(
  detail: NormalizedModelDetail | null,
  effectiveChars: number,
  hostShotSeconds: number | null,
): { priced: PricedResult; detailText: string } {
  const baseDetail = `约 ${effectiveChars} 字`;
  if (!detail) return { priced: { amountCny: null, currency: null, reason: 'unpriced' }, detailText: baseDetail };
  const declaredCurrency = normalizeCurrency(
    detail.data.currency ?? detail.data.price_model?.currency ?? detail.currency,
  );
  const unit = (detail.data.pricing_unit ?? '').trim().toLowerCase();
  const unitPrice = parsePositiveNumber(detail.data.unit_price);
  if (unitPrice === null) {
    return { priced: { amountCny: null, currency: declaredCurrency, reason: 'unpriced' }, detailText: baseDetail };
  }

  let rawAmount: number | null = null;
  let detailText = baseDetail;
  if (
    unit === 'character' ||
    unit === 'per_character' ||
    unit === 'char' ||
    unit === 'chars'
  ) {
    rawAmount = Math.max(effectiveChars, 0) * unitPrice;
  } else if (
    unit === 'per_1k_chars' ||
    unit === '1k_chars' ||
    unit === 'per_1000_chars' ||
    unit === '1000_chars' ||
    unit === 'char_1k'
  ) {
    rawAmount = (Math.max(effectiveChars, 0) / 1000) * unitPrice;
  } else if (
    unit === 'per_1m_chars' ||
    unit === '1m_chars' ||
    unit === 'per_1000000_chars' ||
    unit === '1000000_chars' ||
    unit === 'char_1m'
  ) {
    rawAmount = (Math.max(effectiveChars, 0) / 1_000_000) * unitPrice;
  } else if (unit === 'audio_second' || unit === 'per_second' || unit === 'second') {
    if (hostShotSeconds !== null && hostShotSeconds > 0) {
      rawAmount = hostShotSeconds * unitPrice;
      detailText = `约 ${hostShotSeconds}s（${effectiveChars} 字）`;
    } else {
      return {
        priced: { amountCny: null, currency: declaredCurrency, reason: 'unpriced' },
        detailText: baseDetail,
      };
    }
  } else if (unit === 'per_request' || unit === 'request') {
    rawAmount = unitPrice;
    detailText = `按次计费（${effectiveChars} 字）`;
  } else {
    return {
      priced: { amountCny: null, currency: declaredCurrency, reason: 'unit_unknown' },
      detailText: baseDetail,
    };
  }

  if (declaredCurrency === 'CNY') {
    return { priced: { amountCny: Number(rawAmount.toFixed(3)), currency: 'CNY' }, detailText };
  }
  return {
    priced: {
      amountCny: null,
      currency: declaredCurrency,
      reason: declaredCurrency ? 'currency_mismatch' : 'currency_unknown',
    },
    detailText,
  };
}

export async function estimateProductionCost(
  baseUrl: string,
  apiKey: string,
  models: JobModels,
  shots: readonly PlannedShot[],
  voiceMode: VoiceMode,
  totalChars: number,
  fetchImpl: typeof fetch = globalThis.fetch,
  signal?: AbortSignal,
  options?: EstimateCostOptions,
): Promise<CostEstimate> {
  if (signal?.aborted) throw createCancelledError();
  const normalizedBase = normalizeMaasBaseUrl(baseUrl);
  const sourceEdit = options?.sourceEdit === true;
  const reuseSource = !sourceEdit && options?.reuseSourceVideo;
  const includeAnchorImage = !reuseSource && !sourceEdit && options?.includeAnchorImage === true;
  const includeNarration = voiceMode === 'clone_narration' && (!sourceEdit || options?.editNarration === true);
  const [videoDetail, ttsDetail, imageDetail] = await Promise.all([
    reuseSource ? Promise.resolve(null) : fetchModelDetail(normalizedBase, apiKey, models.video, fetchImpl, signal),
    includeNarration
      ? fetchModelDetail(normalizedBase, apiKey, models.tts, fetchImpl, signal)
      : Promise.resolve(null),
    includeAnchorImage && models.image
      ? fetchModelDetail(normalizedBase, apiKey, models.image, fetchImpl, signal)
      : Promise.resolve(null),
  ]);
  if (signal?.aborted) throw createCancelledError();

  const items: CostEstimateItem[] = [];
  const omittedCosts: string[] = sourceEdit ? ['原视频输入'] : ['LLM 文案改写'];
  const noteParts: string[] = [
    '预估费用基于 MaaS 平台公开模型单价估算，实际扣费以平台账单为准；本地拆解、OCR、ASR 与渲染均为免费。',
  ];
  if (sourceEdit) noteParts.push(includeNarration ? '视频输出与配音分别估算，未含原视频输入费用。' : '仅估算视频输出费用，未含原视频输入费用。');
  if (sourceEdit && options?.editWindows?.some((w) => w.oversize)) {
    noteParts.push('存在超过 15s 的连续镜头（当前按 15s 暂估），正式提交前请先拆分或改选 AI 重拍。');
  }
  const seenCurrencies = new Set<string>();
  let sawUnknownCurrency = false;
  let sawNonCny = false;
  let sawUnknownUnit = false;

  const trackPricing = (label: string, priced: PricedResult) => {
    if (priced.currency) {
      seenCurrencies.add(priced.currency);
      if (priced.currency !== 'CNY') sawNonCny = true;
    }
    if (priced.reason === 'currency_unknown') sawUnknownCurrency = true;
    if (priced.reason === 'unit_unknown') sawUnknownUnit = true;
    if (priced.amountCny === null && !omittedCosts.includes(label)) {
      omittedCosts.push(label);
    }
  };

  if (includeAnchorImage) {
    const label = '人物定妆照';
    const priced = estimateImagePrice(imageDetail);
    trackPricing(label, priced);
    items.push({
      label,
      model: models.image || '(未选择)',
      detail: '1 张',
      estimatedCny: priced.amountCny,
    });
  }

  const layers = sourceEdit ? options?.editLayers : undefined;
  const editWindows = sourceEdit ? options?.editWindows : undefined;
  let videoShots = reuseSource ? [] : shots;
  if (sourceEdit && editWindows !== undefined) {
    videoShots = editWindows.map((w) => ({
      id: w.id,
      kind: 'host_talk' as const,
      seconds: w.seconds,
      aspect: shots[0]?.aspect ?? '9:16',
      prompt: w.label,
    }));
  } else if (sourceEdit) {
    const clip = shots.find(s => s.id === 'source-edit' && s.kind === 'host_talk');
    videoShots = clip ? Array.from({ length: layers?.length || 1 }, () => clip) : [];
  }
  const hostShotsCount = videoShots.filter((s) => s.kind === 'host_talk').length;
  let hostSeen = 0;
  let secondarySeen = 0;
  for (const [index, shot] of videoShots.entries()) {
    let label: string;
    if (sourceEdit && editWindows !== undefined) {
      label = editWindows[index]?.label ?? `混合段 #${index + 1}`;
    } else if (sourceEdit) {
      label = layers?.length ? `图层 ${index + 1} · ${layers[index]!.label} · 视频输出` : '原视频编辑输出';
    } else if (shot.kind === 'host_talk') {
      hostSeen += 1;
      label = hostShotsCount > 1 ? `主口播 第 ${hostSeen} 段` : '主口播/主体视频';
    } else {
      secondarySeen += 1;
      if (shot.mode === 'cutaway') {
        label = `切镜 B-roll #${secondarySeen}`;
      } else if (shot.kind === 'split_screen' || shot.mode === 'split_screen') {
        label = `分屏画面 #${secondarySeen}`;
      } else {
        label = shots.filter((s) => s.kind !== 'host_talk').length > 1 ? `B-roll 视频素材 #${secondarySeen}` : 'B-roll 视频素材';
      }
    }
    const priced = estimateVideoClipPrice(videoDetail, shot.seconds, models.videoResolution);
    trackPricing(label, priced);
    items.push({
      clipId: shot.id,
      label,
      model: models.video || '(未选择)',
      detail: `${shot.seconds}s · ${models.videoResolution} · ${shot.aspect}`,
      estimatedCny: priced.amountCny,
    });
  }

  if (includeNarration) {
    const label = '声音克隆旁白';
    const effectiveChars = options?.ttsText !== undefined ? countTtsChars(options.ttsText) : Math.max(0, Math.floor(totalChars));
    // Voice covers the edited timeline, independent of each generated clip's minimum charge.
    const hostShotSeconds = Number(shots.filter((s) => s.kind === 'host_talk').reduce((sum, s) => {
      const span = (s.timelineEndSec ?? NaN) - (s.timelineStartSec ?? NaN);
      if (Number.isFinite(span) && span > 0) return sum + span;
      return sum + (Number.isFinite(s.seconds) && s.seconds > 0 ? s.seconds : 0);
    }, 0).toFixed(3)) || null;
    const { priced, detailText } = estimateTtsPrice(ttsDetail, effectiveChars, hostShotSeconds);
    trackPricing(label, priced);
    items.push({
      label,
      model: models.tts || '(未选择)',
      detail: detailText,
      estimatedCny: priced.amountCny,
    });
  }

  let currency: 'CNY' | string | null = null;
  if (seenCurrencies.size === 1 && seenCurrencies.has('CNY') && !sawUnknownCurrency && !sawNonCny) {
    currency = 'CNY';
  } else if (seenCurrencies.size === 1 && !sawUnknownCurrency) {
    currency = [...seenCurrencies][0]!;
  } else {
    currency = null;
  }

  if (sawNonCny) {
    noteParts.push(`部分模型返回了非 CNY 计价币种 (${[...seenCurrencies].join('/')})，未换算为人民币总额。`);
  } else if (sawUnknownCurrency) {
    noteParts.push('部分模型未声明计价币种，未计入人民币总额。');
  }
  if (sawUnknownUnit) {
    noteParts.push('部分模型计价单位未知，已跳过估算。');
  }

  const known = items.map((i) => i.estimatedCny).filter((v): v is number => typeof v === 'number');
  const totalCny =
    !sourceEdit && currency === 'CNY' && known.length === items.length && items.length > 0
      ? Number(known.reduce((sum, v) => sum + v, 0).toFixed(2))
      : null;

  return {
    currency,
    items,
    totalCny,
    omittedCosts,
    note: noteParts.join(' '),
  };
}
