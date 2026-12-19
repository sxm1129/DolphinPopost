import type {
  AnchorStrategy,
  CostEstimate,
  CostEstimateItem,
  GroupedModels,
  JobModels,
  PlannedShot,
  ScriptBeat,
  VoiceMode,
} from '../shared/types.ts';

interface ModelListResponse {
  data?: Array<{ id?: string; model_name?: string }>;
}

interface ModelDetailResponse {
  data?: {
    unit_price?: string | number | null;
    image_price?: string | number | null;
    output_price_per_m?: string | number | null;
    pricing_unit?: string;
    pricing_tiers?: Record<string, { cny_per_sec?: number; unit_price?: number; video_token_price_1m?: string }>;
  };
}

export function classifyModels(ids: readonly string[]): GroupedModels {
  const unique = [...new Set(ids.filter(Boolean))].sort();
  const image: string[] = [];
  const video: string[] = [];
  const tts: string[] = [];
  const llm: string[] = [];

  for (const id of unique) {
    const lower = id.toLowerCase();
    if (/video|i2v|t2v|r2v/.test(lower) && !/ocr|asr|tts|image/.test(lower)) {
      video.push(id);
    } else if (/image|img|flux/.test(lower)) {
      image.push(id);
    } else if (/tts|speech|voice|audio/.test(lower) && !/asr/.test(lower)) {
      tts.push(id);
    } else if (!/embedding|rerank|ocr|asr|3d|upscal|sync/.test(lower)) {
      llm.push(id);
    }
  }
  return { llm, image, video, tts, all: unique };
}

export async function listGroupedModels(
  baseUrl: string,
  apiKey: string,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<GroupedModels> {
  if (!baseUrl || !apiKey) return { llm: [], image: [], video: [], tts: [], all: [] };
  const res = await fetchImpl(`${baseUrl}/v1/models`, {
    headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`GET /v1/models failed with HTTP ${res.status}`);
  const data = (await res.json()) as ModelListResponse;
  const ids = (data.data ?? []).map((item) => String(item.id || item.model_name || '')).filter(Boolean);
  return classifyModels(ids);
}

async function fetchModelDetail(
  baseUrl: string,
  apiKey: string,
  modelId: string,
  fetchImpl: typeof fetch,
): Promise<ModelDetailResponse['data'] | null> {
  if (!baseUrl || !apiKey || !modelId) return null;
  try {
    const res = await fetchImpl(`${baseUrl}/v1/models/${encodeURIComponent(modelId)}`, {
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as ModelDetailResponse;
    return json.data ?? null;
  } catch {
    return null;
  }
}

function estimateVideoClipCny(
  detail: ModelDetailResponse['data'] | null,
  seconds: number,
  resolution: JobModels['videoResolution'],
): number | null {
  if (!detail) return null;
  const tier = detail.pricing_tiers?.[resolution];
  if (tier?.cny_per_sec && Number.isFinite(tier.cny_per_sec)) {
    return Number((tier.cny_per_sec * seconds).toFixed(2));
  }
  if (detail.pricing_unit === 'video_second') {
    const perSec = Number(detail.unit_price);
    if (Number.isFinite(perSec) && perSec > 0) return Number((perSec * seconds).toFixed(2));
  }
  const perM = Number(tier?.video_token_price_1m ?? detail.output_price_per_m);
  if (Number.isFinite(perM) && perM > 0) {
    // Approximate video tokens/sec by resolution tier (480P ~13k/s, 720P ~25k/s, 1080P ~50k/s)
    const tokensPerSec = resolution === '1080P' ? 50_000 : resolution === '720P' ? 25_000 : 13_000;
    return Number(((tokensPerSec * seconds * perM) / 1_000_000).toFixed(2));
  }
  return null;
}

export async function estimateProductionCost(
  baseUrl: string,
  apiKey: string,
  models: JobModels,
  shots: readonly PlannedShot[],
  voiceMode: VoiceMode,
  totalChars: number,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<CostEstimate> {
  const [videoDetail, ttsDetail] = await Promise.all([
    fetchModelDetail(baseUrl, apiKey, models.video, fetchImpl),
    voiceMode === 'clone_narration' ? fetchModelDetail(baseUrl, apiKey, models.tts, fetchImpl) : Promise.resolve(null),
  ]);

  const items: CostEstimateItem[] = [];
  for (const shot of shots) {
    const est = estimateVideoClipCny(videoDetail, shot.seconds, models.videoResolution);
    items.push({
      label: shot.kind === 'broll' ? 'B-roll 视频素材' : '主口播/主体视频',
      model: models.video || '(未选择)',
      detail: `${shot.seconds}s · ${models.videoResolution} · ${shot.aspect}`,
      estimatedCny: est,
    });
  }

  if (voiceMode === 'clone_narration') {
    const rawUnit = ttsDetail?.unit_price;
    const perK = rawUnit !== undefined && rawUnit !== null ? Number(rawUnit) : NaN;
    const est = Number.isFinite(perK) && perK > 0 ? Number(((Math.max(totalChars, 20) / 1000) * perK).toFixed(3)) : null;
    items.push({
      label: '声音克隆旁白',
      model: models.tts || '(未选择)',
      detail: `约 ${totalChars} 字`,
      estimatedCny: est,
    });
  }

  const known = items.map((i) => i.estimatedCny).filter((v): v is number => typeof v === 'number');
  const totalCny = known.length === items.length && items.length > 0
    ? Number(known.reduce((sum, v) => sum + v, 0).toFixed(2))
    : null;

  return {
    currency: 'CNY',
    items,
    totalCny,
    note: '预估费用基于 MaaS 平台公开模型单价估算，实际扣费以平台账单为准；本地拆解、OCR、ASR 与渲染均为免费。',
  };
}

export interface RewriteScriptInput {
  topic: string;
  beats: readonly ScriptBeat[];
  hasSplitScreen: boolean;
  anchorStrategy: AnchorStrategy;
  hasPersonImage: boolean;
}

export interface RewriteScriptOutput {
  beats: ScriptBeat[];
  anchorPrompt: string;
  brollPrompt: string;
}

function buildFallbackRewrite(input: RewriteScriptInput): RewriteScriptOutput {
  const topic = input.topic.trim() || '新产品体验';
  const beats = input.beats.map((b) => ({
    ...b,
    newText: b.originalText,
  }));
  const anchorPrompt =
    input.anchorStrategy === 'faithful_bg'
      ? '严格保持参考图中人物的真实面部轮廓、五官、发型、配饰（如眼镜/墨镜）与服装完全一致，仅将背景替换为温暖的室内木质书架书房，抖音竖屏中近景口播构图，柔和自然室内灯光，写实风格，无文字，无水印。'
      : '以参考图中的人物为主角，温暖的室内书房书架背景，面对镜头亲切微笑准备口播，竖屏 9:16 写实摄影质感，无文字，无水印。';
  const brollPrompt = `白天城市真实场景，高质量展示与「${topic}」相关的现代产品与使用画面，流畅自然运镜，高清写实，无文字，无水印。`;
  return { beats, anchorPrompt, brollPrompt };
}

export async function rewriteScriptWithLlm(
  baseUrl: string,
  apiKey: string,
  model: string,
  input: RewriteScriptInput,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<RewriteScriptOutput> {
  const fallback = buildFallbackRewrite(input);
  if (!baseUrl || !apiKey || !model || input.beats.length === 0) return fallback;

  const beatLines = input.beats
    .map((b) => `- beat ${b.index} (${b.startSec.toFixed(2)}s-${b.endSec.toFixed(2)}s, 原文 ${b.originalText.length}字): "${b.originalText}"`)
    .join('\n');

  const systemPrompt =
    '你是资深短视频爆款复刻编剧。请根据原视频逐句节拍与字数，将文案改写成用户指定的新主题。严格保持每一句的字数与原句接近（误差不超过±2字），语气自然口语化适合中文短视频口播。同时输出定妆照中文提示词(anchorPrompt)和分屏/B-roll视频中文提示词(brollPrompt)。只返回 JSON：{"beats":[{"index":0,"newText":"..."}],"anchorPrompt":"...","brollPrompt":"..."}';

  const strategyHint =
    input.anchorStrategy === 'faithful_bg'
      ? '定妆照必须严格保留参考图人物的真实五官、配饰（不要摘掉墨镜/眼镜）和服装，仅将背景替换为温暖室内书房书架。'
      : '定妆照以参考图人物为基础，自然融入温暖室内书房口播场景。';

  const userPrompt = `新主题：${input.topic}\n${strategyHint}\n是否有分屏B-roll：${input.hasSplitScreen ? '是' : '否'}\n原视频逐句节拍：\n${beatLines}`;

  const callChat = async (jsonMode: boolean): Promise<string | null> => {
    const res = await fetchImpl(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        model,
        temperature: 0.4,
        ...(jsonMode ? { response_format: { type: 'json_object' } } : {}),
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
      }),
      signal: AbortSignal.timeout(45_000),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
    return data.choices?.[0]?.message?.content ?? null;
  };

  try {
    let raw = await callChat(true);
    if (!raw) raw = await callChat(false);
    if (!raw) return fallback;

    const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
    const parsed = JSON.parse(cleaned) as {
      beats?: Array<{ index?: number; newText?: string }>;
      anchorPrompt?: string;
      brollPrompt?: string;
    };

    const byIndex = new Map<number, string>();
    for (const item of parsed.beats ?? []) {
      if (typeof item.index === 'number' && typeof item.newText === 'string' && item.newText.trim()) {
        byIndex.set(item.index, item.newText.trim());
      }
    }

    const beats = input.beats.map((b) => ({
      ...b,
      newText: byIndex.get(b.index) ?? b.originalText,
    }));

    return {
      beats,
      anchorPrompt: typeof parsed.anchorPrompt === 'string' && parsed.anchorPrompt.trim() ? parsed.anchorPrompt.trim() : fallback.anchorPrompt,
      brollPrompt: typeof parsed.brollPrompt === 'string' && parsed.brollPrompt.trim() ? parsed.brollPrompt.trim() : fallback.brollPrompt,
    };
  } catch {
    return fallback;
  }
}
