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

export interface ModelListEntry {
  id?: string;
  model_name?: string;
  [key: string]: unknown;
}

interface ModelListResponse {
  data?: Array<string | ModelListEntry>;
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

type ModelGroup = 'llm' | 'image' | 'video' | 'tts';

function combineSignals(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export function redactSecret(text: string, secret?: string): string {
  if (!secret || secret.length < 4) return text;
  let out = text.split(secret).join('[REDACTED]');
  const encoded = encodeURIComponent(secret);
  if (encoded.length >= 4 && encoded !== secret) {
    out = out.split(encoded).join('[REDACTED]');
  }
  return out;
}

export function normalizeMaasBaseUrl(raw: string): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) return '';
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('MaaS base URL must be a valid http:// or https:// URL');
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
    throw new Error('MaaS base URL must use http:// or https://');
  }
  if (parsed.username || parsed.password) {
    throw new Error('MaaS base URL must not contain userinfo credentials');
  }
  if (parsed.search || parsed.hash) {
    throw new Error('MaaS base URL must not contain query parameters or hash');
  }
  const normalizedPath = parsed.pathname.replace(/\/+$/, '').replace(/\/v1$/i, '');
  return `${parsed.origin}${normalizedPath}`;
}

function createCancelledError(): Error {
  const err = new Error('Task cancelled by user');
  err.name = 'AbortError';
  return err;
}

function collectTokens(value: unknown, out: string[]): void {
  if (typeof value === 'string') {
    for (const part of value.split(/[,;]+/)) {
      const trimmed = part.trim().toLowerCase();
      if (trimmed) out.push(trimmed);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === 'string') {
        collectTokens(item, out);
      } else if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>;
        for (const key of ['type', 'name', 'id', 'modality', 'task', 'endpoint']) {
          if (typeof rec[key] === 'string') collectTokens(rec[key], out);
        }
      }
    }
    return;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === true || (typeof v === 'number' && v > 0)) {
        out.push(k.trim().toLowerCase());
      } else if (typeof v === 'string') {
        const lv = v.trim().toLowerCase();
        if (lv && lv !== 'false' && lv !== 'none' && lv !== '0' && lv !== 'no') {
          out.push(k.trim().toLowerCase());
          collectTokens(lv, out);
        }
      }
    }
  }
}

function extractOutputModalitiesFromArrow(raw: string): string[] {
  const idx = raw.lastIndexOf('->');
  if (idx < 0) return [];
  const rhs = raw.slice(idx + 2).trim().toLowerCase();
  if (!rhs) return [];
  return rhs
    .split(/[+,/|\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

const EXCLUDED_META_TOKEN_RE =
  /(?:^|[^a-z])(?:embedding|embeddings|embed|rerank|reranker|moderation|ocr|asr|stt|transcrib(?:e|ed|ing|er)?|transcription|translations|3d|upscal(?:e|ed|er|ing)?)(?:$|[^a-z])|speech[-_ ]?to[-_ ]?text|audio[-_ ]?to[-_ ]?text|audio\/transcriptions|audio\/translations/;

function matchGroupsFromMetadata(meta: Record<string, unknown>): {
  groups: Set<ModelGroup>;
  hasMetadataSignal: boolean;
} {
  const groups = new Set<ModelGroup>();
  let hasMetadataSignal = false;

  // 1. Explicit output modalities (never treat input_modalities as generation outputs)
  const outputModalities: string[] = [];
  if (meta.output_modalities !== undefined) {
    collectTokens(meta.output_modalities, outputModalities);
  }
  if (meta.architecture && typeof meta.architecture === 'object' && !Array.isArray(meta.architecture)) {
    const arch = meta.architecture as Record<string, unknown>;
    if (arch.output_modalities !== undefined) {
      collectTokens(arch.output_modalities, outputModalities);
    }
    if (typeof arch.modality === 'string' && arch.modality.includes('->')) {
      outputModalities.push(...extractOutputModalitiesFromArrow(arch.modality));
    }
  } else if (typeof meta.architecture === 'string' && meta.architecture.includes('->')) {
    outputModalities.push(...extractOutputModalitiesFromArrow(meta.architecture));
  }
  if (typeof meta.modality === 'string' && meta.modality.includes('->')) {
    outputModalities.push(...extractOutputModalitiesFromArrow(meta.modality));
  }
  if (meta.modalities && typeof meta.modalities === 'object' && !Array.isArray(meta.modalities)) {
    const modObj = meta.modalities as Record<string, unknown>;
    if (modObj.output !== undefined) collectTokens(modObj.output, outputModalities);
    if (modObj.output_modalities !== undefined) collectTokens(modObj.output_modalities, outputModalities);
  }

  for (const mod of outputModalities) {
    hasMetadataSignal = true;
    if (EXCLUDED_META_TOKEN_RE.test(mod)) continue;
    if (mod === 'video' || /video/.test(mod)) groups.add('video');
    if (mod === 'image' || mod === 'images' || /image/.test(mod)) groups.add('image');
    if (mod === 'audio' || mod === 'speech' || mod === 'tts' || mod === 'voice') groups.add('tts');
    if (mod === 'text' || mod === 'chat' || mod === 'llm') groups.add('llm');
  }

  // 2. General metadata fields (type, category, model_type, capabilities, tags, task, tasks, pricing_unit, endpoints)
  const primaryTokens: string[] = [];
  for (const field of ['type', 'category', 'model_type', 'task', 'tasks', 'pricing_unit']) {
    if (meta[field] !== undefined) {
      collectTokens(meta[field], primaryTokens);
    }
  }
  const secondaryTokens: string[] = [];
  for (const field of ['tags', 'capabilities', 'endpoints']) {
    if (meta[field] !== undefined) {
      collectTokens(meta[field], secondaryTokens);
    }
  }
  if (
    outputModalities.length === 0 &&
    meta.modalities !== undefined &&
    (Array.isArray(meta.modalities) || typeof meta.modalities === 'string')
  ) {
    collectTokens(meta.modalities, secondaryTokens);
  }

  for (const tok of primaryTokens) {
    if (EXCLUDED_META_TOKEN_RE.test(tok)) {
      return { groups: new Set(), hasMetadataSignal: true };
    }
  }

  const tokens = [...primaryTokens, ...secondaryTokens];
  let hasSecondaryExclusion = false;
  let hasExplicitGenSignal = false;

  for (const tok of tokens) {
    if (EXCLUDED_META_TOKEN_RE.test(tok)) {
      hasMetadataSignal = true;
      hasSecondaryExclusion = true;
      continue;
    }

    const isVideoToText = /video[-_ ]?to[-_ ]?text|video[-_ ]?understand/.test(tok);
    const isImageToText = /image[-_ ]?to[-_ ]?text|image[-_ ]?understand/.test(tok);
    const isImageToVideo = /image[-_ ]?to[-_ ]?video|i2v/.test(tok);
    const isTextToVideo = /text[-_ ]?to[-_ ]?video|t2v/.test(tok);
    const isVideoToVideo = /video[-_ ]?to[-_ ]?video/.test(tok);
    const isTextToImage = /text[-_ ]?to[-_ ]?image|t2i/.test(tok);
    const isImageToImage = /image[-_ ]?to[-_ ]?image/.test(tok);
    const isImageEditing = /image[-_ ]?editing/.test(tok);
    const isTextToSpeech = /text[-_ ]?to[-_ ]?speech/.test(tok);
    const isTextToAudio = /text[-_ ]?to[-_ ]?audio/.test(tok);
    const isBareModality =
      tok === 'text' ||
      tok === 'image' ||
      tok === 'images' ||
      tok === 'video' ||
      tok === 'videos' ||
      tok === 'audio' ||
      tok === 'speech' ||
      tok === 'voice';

    if (
      !isVideoToText &&
      (tok === 'video' ||
        tok === 'videos' ||
        isTextToVideo ||
        isImageToVideo ||
        isVideoToVideo ||
        /(?:^|[^a-z])(?:r2v|v2v|video[-_ ]?gen|video[-_ ]?generation|video[-_ ]?second|videos\/generations)(?:$|[^a-z])|\/videos(?:\/|$)/.test(
          tok,
        ))
    ) {
      groups.add('video');
      hasMetadataSignal = true;
      if (!isBareModality) hasExplicitGenSignal = true;
    }

    if (
      !isImageToVideo &&
      !isImageToText &&
      (tok === 'image' ||
        tok === 'images' ||
        isTextToImage ||
        isImageToImage ||
        isImageEditing ||
        /(?:^|[^a-z])(?:i2i|per[-_ ]?image|image[-_ ]?(?:gen|generation|edit|price|count)|images\/generations|images\/edits|paint|draw)(?:$|[^a-z])|\/images(?:\/|$)/.test(
          tok,
        ))
    ) {
      groups.add('image');
      hasMetadataSignal = true;
      if (!isBareModality) hasExplicitGenSignal = true;
    }

    if (
      tok === 'audio' ||
      tok === 'speech' ||
      tok === 'tts' ||
      tok === 'voice' ||
      isTextToSpeech ||
      isTextToAudio ||
      /(?:^|[^a-z])(?:tts|voice[-_ ]?clone|voice[-_ ]?cloning|voice[-_ ]?synth|speech[-_ ]?(?:gen|synthesis|second|char)|audio[-_ ]?(?:gen|second|char)|audio\/speech)(?:$|[^a-z])/.test(
        tok,
      )
    ) {
      groups.add('tts');
      hasMetadataSignal = true;
      if (!isBareModality) hasExplicitGenSignal = true;
    }

    if (
      !isTextToVideo &&
      !isTextToImage &&
      !isTextToSpeech &&
      !isTextToAudio &&
      (tok === 'chat' ||
        tok === 'llm' ||
        tok === 'text' ||
        tok === 'completion' ||
        tok === 'completions' ||
        isImageToText ||
        isVideoToText ||
        /(?:^|[^a-z])(?:chat|llm|completion|completions|chat\/completions|text[-_ ]?gen|text[-_ ]?generation|instruct|coder|reasoner|reasoning)(?:$|[^a-z])/.test(
          tok,
        ))
    ) {
      groups.add('llm');
      hasMetadataSignal = true;
      if (!isBareModality) hasExplicitGenSignal = true;
    }
  }

  if (hasSecondaryExclusion && !hasExplicitGenSignal) {
    return { groups: new Set(), hasMetadataSignal: true };
  }

  return { groups, hasMetadataSignal };
}

const EXCLUDED_ID_RE =
  /(?:^|[^a-z])(?:embedding|embeddings|embed|rerank|reranker|ocr|asr|stt|transcrib(?:e|ed|ing|er)?|transcription|3d|upscal(?:e|ed|er|ing)?|moderation|sync)(?:$|[^a-z])|speech[-_ ]?to[-_ ]?text|lip[-_ ]?sync/;

function classifyByIdFallback(id: string): ModelGroup[] {
  const lower = id.toLowerCase();
  if (EXCLUDED_ID_RE.test(lower)) {
    return [];
  }

  const isExplicitLlm = /(?:^|[^a-z])(?:chat|instruct|coder|reasoner|llm)(?:$|[^a-z])/.test(lower);
  const isVideo =
    /(?:video|t2v|i2v|r2v|(?:^|[^a-z])vid(?:$|[^a-z]))/.test(lower) &&
    !/(?:tts|image|img|t2i|i2i)/.test(lower) &&
    !isExplicitLlm;
  if (isVideo) return ['video'];

  const isImage =
    /(?:image|t2i|i2i|paint|draw|(?:^|[^a-z])img(?:$|[^a-z]))/.test(lower) &&
    !/(?:tts)/.test(lower) &&
    !isExplicitLlm;
  if (isImage) return ['image'];

  const isTts =
    /(?:tts|speech|voice|audio|clone|(?:^|[^a-z])cpm(?:$|[^a-z]))/.test(lower) &&
    !isExplicitLlm;
  if (isTts) return ['tts'];

  return ['llm'];
}

export function classifyModels(entries: readonly (string | Record<string, unknown>)[]): GroupedModels {
  const byId = new Map<string, Record<string, unknown> | null>();
  for (const entry of entries) {
    if (typeof entry === 'string') {
      const id = entry.trim();
      if (id && !byId.has(id)) byId.set(id, null);
    } else if (entry && typeof entry === 'object') {
      const rawId = entry.id ?? entry.model_name;
      const id = typeof rawId === 'string' || typeof rawId === 'number' ? String(rawId).trim() : '';
      if (!id) continue;
      const existing = byId.get(id);
      if (!existing || Object.keys(entry).length > Object.keys(existing).length) {
        byId.set(id, entry);
      }
    }
  }

  const unique = [...byId.keys()].sort();
  const image: string[] = [];
  const video: string[] = [];
  const tts: string[] = [];
  const llm: string[] = [];

  for (const id of unique) {
    const meta = byId.get(id);
    if (meta) {
      const { groups, hasMetadataSignal } = matchGroupsFromMetadata(meta);
      if (hasMetadataSignal) {
        if (groups.has('llm')) llm.push(id);
        if (groups.has('image')) image.push(id);
        if (groups.has('video')) video.push(id);
        if (groups.has('tts')) tts.push(id);
        continue;
      }
    }
    const fallbackGroups = classifyByIdFallback(id);
    for (const g of fallbackGroups) {
      if (g === 'llm') llm.push(id);
      else if (g === 'image') image.push(id);
      else if (g === 'video') video.push(id);
      else if (g === 'tts') tts.push(id);
    }
  }

  return { llm, image, video, tts, all: unique };
}

export async function listGroupedModels(
  baseUrl: string,
  apiKey: string,
  fetchImpl: typeof fetch = globalThis.fetch,
  signal?: AbortSignal,
): Promise<GroupedModels> {
  const normalizedBase = normalizeMaasBaseUrl(baseUrl);
  if (!normalizedBase || !apiKey) return { llm: [], image: [], video: [], tts: [], all: [] };
  if (signal?.aborted) throw createCancelledError();
  const res = await fetchImpl(`${normalizedBase}/v1/models`, {
    headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
    signal: combineSignals(signal, 20_000),
  });
  if (!res.ok) throw new Error(`GET /v1/models failed with HTTP ${res.status}`);
  const data = (await res.json()) as ModelListResponse;
  return classifyModels(data.data ?? []);
}

async function fetchModelDetail(
  baseUrl: string,
  apiKey: string,
  modelId: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<ModelDetailResponse['data'] | null> {
  if (!baseUrl || !apiKey || !modelId) return null;
  if (signal?.aborted) throw createCancelledError();
  try {
    const res = await fetchImpl(`${baseUrl}/v1/models/${encodeURIComponent(modelId)}`, {
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      signal: combineSignals(signal, 10_000),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as ModelDetailResponse;
    return json.data ?? null;
  } catch (err) {
    if (signal?.aborted) throw createCancelledError();
    void err;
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
  if (typeof tier?.cny_per_sec === 'number' && Number.isFinite(tier.cny_per_sec) && tier.cny_per_sec > 0) {
    return Number((tier.cny_per_sec * seconds).toFixed(2));
  }
  if (detail.pricing_unit === 'video_second') {
    const perSec = Number(tier?.unit_price ?? detail.unit_price);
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
  signal?: AbortSignal,
): Promise<CostEstimate> {
  if (signal?.aborted) throw createCancelledError();
  const normalizedBase = normalizeMaasBaseUrl(baseUrl);
  const [videoDetail, ttsDetail] = await Promise.all([
    fetchModelDetail(normalizedBase, apiKey, models.video, fetchImpl, signal),
    voiceMode === 'clone_narration'
      ? fetchModelDetail(normalizedBase, apiKey, models.tts, fetchImpl, signal)
      : Promise.resolve(null),
  ]);
  if (signal?.aborted) throw createCancelledError();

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
  aspect?: string;
  signal?: AbortSignal;
}

export interface RewriteScriptOutput {
  beats: ScriptBeat[];
  anchorPrompt: string;
  brollPrompt: string;
  fallbackReason?: string;
}

function describeOrientation(aspect?: string): string {
  if (aspect === '16:9' || aspect === '4:3') return `横屏 ${aspect}`;
  if (aspect === '1:1') return '方屏 1:1';
  return `竖屏 ${aspect || '9:16'}`;
}

function buildFallbackRewrite(input: RewriteScriptInput): RewriteScriptOutput {
  const topic = input.topic.trim() || '新产品体验';
  const orientation = describeOrientation(input.aspect);
  const beats = input.beats.map((b) => ({
    ...b,
    newText: b.originalText,
  }));
  const anchorPrompt =
    input.anchorStrategy === 'faithful_bg'
      ? `严格保持参考图中人物的真实面部轮廓、五官、发型、配饰（如眼镜/墨镜）与服装完全一致，仅将背景替换为温暖的室内木质书架书房，${orientation}中近景口播构图，柔和自然室内灯光，写实风格，无文字，无水印。`
      : `以参考图中的人物为主角，温暖的室内书房书架背景，面对镜头亲切微笑准备口播，${orientation}写实摄影质感，无文字，无水印。`;
  const brollPrompt = `白天城市真实场景，高质量展示与「${topic}」相关的现代产品与使用画面，流畅自然运镜，高清写实，无文字，无水印。`;
  return { beats, anchorPrompt, brollPrompt };
}

function stripReasoning(raw: string): string {
  return raw
    .replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, '')
    .replace(/<think\b[\s\S]*$/gi, '')
    .trim();
}

function collectFenceCandidates(withoutThink: string): string[] {
  const jsonFences: string[] = [];
  const otherFences: string[] = [];
  const fenceRe = /```(?:([a-z0-9_-]+)(?=\s))?\s*([\s\S]*?)```/gi;
  let match: RegExpExecArray | null;
  while ((match = fenceRe.exec(withoutThink)) !== null) {
    const lang = (match[1] ?? '').toLowerCase();
    const body = (match[2] ?? '').trim();
    if (!body) continue;
    if (lang === 'json') jsonFences.push(body);
    else otherFences.push(body);
  }
  return [...jsonFences, ...otherFences];
}

function parseJsonObjectFromText(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    const direct = JSON.parse(trimmed) as unknown;
    if (direct && typeof direct === 'object' && !Array.isArray(direct)) {
      return direct as Record<string, unknown>;
    }
  } catch {
    // scan for balanced JSON object inside surrounding prose
  }

  for (let start = 0; start < trimmed.length; start++) {
    if (trimmed[start] !== '{') continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < trimmed.length; i++) {
      const ch = trimmed[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        depth += 1;
      } else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          const candidate = trimmed.slice(start, i + 1);
          try {
            const parsed = JSON.parse(candidate) as unknown;
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              return parsed as Record<string, unknown>;
            }
          } catch {
            // keep scanning for next candidate object
          }
          break;
        }
      }
    }
  }
  return null;
}

function extractFirstJsonObject(raw: string): Record<string, unknown> | null {
  const withoutThink = stripReasoning(raw);
  for (const fenceBody of collectFenceCandidates(withoutThink)) {
    const parsed = parseJsonObjectFromText(fenceBody);
    if (parsed) return parsed;
  }
  return parseJsonObjectFromText(withoutThink);
}

export async function rewriteScriptWithLlm(
  baseUrl: string,
  apiKey: string,
  model: string,
  input: RewriteScriptInput,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<RewriteScriptOutput> {
  if (input.signal?.aborted) throw createCancelledError();

  const fallback = buildFallbackRewrite(input);
  if (input.beats.length === 0) return fallback;
  const normalizedBase = normalizeMaasBaseUrl(baseUrl);
  if (!normalizedBase || !apiKey || !model) {
    return { ...fallback, fallbackReason: '未配置 MaaS 地址、API Key 或文本改写模型' };
  }

  const beatLines = input.beats
    .map((b) => {
      const capHint = typeof b.maxChars === 'number' && b.maxChars > 0 ? `, 上限 ${b.maxChars}字` : '';
      return `- beat ${b.index} (${b.startSec.toFixed(2)}s-${b.endSec.toFixed(2)}s, 原文 ${b.originalText.length}字${capHint}): "${b.originalText}"`;
    })
    .join('\n');

  const systemPrompt =
    '你是资深短视频爆款复刻编剧。请根据原视频逐句节拍与字数，将文案改写成用户指定的新主题。严格保持每一句的字数与原句接近（误差不超过±2字，且绝对不超过每句上限字数），语气自然口语化适合中文短视频口播。同时输出定妆照中文提示词(anchorPrompt)和分屏/B-roll视频中文提示词(brollPrompt)。只返回 JSON：{"beats":[{"index":0,"newText":"..."}],"anchorPrompt":"...","brollPrompt":"..."}';

  const strategyHint =
    input.anchorStrategy === 'faithful_bg'
      ? '定妆照必须严格保留参考图人物的真实五官、配饰（不要摘掉墨镜/眼镜）和服装，仅将背景替换为温暖室内书房书架。'
      : '定妆照以参考图人物为基础，自然融入温暖室内书房口播场景。';

  const userPrompt = `新主题：${input.topic}\n目标画幅：${describeOrientation(input.aspect)}\n${strategyHint}\n是否有分屏B-roll：${input.hasSplitScreen ? '是' : '否'}\n原视频逐句节拍：\n${beatLines}`;

  const callChat = async (
    jsonMode: boolean,
  ): Promise<{ ok: true; content: string } | { ok: false; status: number; detail: string }> => {
    if (input.signal?.aborted) throw createCancelledError();
    const res = await fetchImpl(`${normalizedBase}/v1/chat/completions`, {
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
      signal: combineSignals(input.signal, 45_000),
    });
    if (!res.ok) {
      const rawDetail = (await res.text().catch(() => '')).trim();
      const detail = redactSecret(rawDetail, apiKey).slice(0, 200);
      return { ok: false, status: res.status, detail };
    }
    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: string | Array<{ text?: string }> } }>;
    };
    const rawContent = data.choices?.[0]?.message?.content;
    const content =
      typeof rawContent === 'string'
        ? rawContent
        : Array.isArray(rawContent)
          ? rawContent.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('')
          : '';
    return { ok: true, content };
  };

  try {
    let chatRes = await callChat(true);
    if (!chatRes.ok && (chatRes.status === 400 || chatRes.status === 422)) {
      chatRes = await callChat(false);
    }
    if (input.signal?.aborted) throw createCancelledError();
    if (!chatRes.ok) {
      const safeDetail = redactSecret(chatRes.detail, apiKey);
      return {
        ...fallback,
        fallbackReason: `LLM 改写接口返回 HTTP ${chatRes.status}${safeDetail ? `: ${safeDetail}` : ''}`,
      };
    }
    if (!chatRes.content.trim()) {
      return { ...fallback, fallbackReason: 'LLM 改写返回了空响应' };
    }

    const parsed = extractFirstJsonObject(chatRes.content);
    if (!parsed) {
      return { ...fallback, fallbackReason: 'LLM 改写响应无法解析为有效 JSON' };
    }

    const rawBeats = Array.isArray(parsed.beats) ? parsed.beats : [];
    const byIndex = new Map<number, string>();
    for (const item of rawBeats) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as { index?: unknown; newText?: unknown };
      const idx =
        typeof rec.index === 'number'
          ? rec.index
          : typeof rec.index === 'string' && rec.index.trim() !== ''
            ? Number(rec.index.trim())
            : NaN;
      if (Number.isInteger(idx) && typeof rec.newText === 'string' && rec.newText.trim()) {
        byIndex.set(idx, rec.newText.trim());
      }
    }

    if (byIndex.size === 0 || !input.beats.some((b) => byIndex.has(b.index))) {
      return { ...fallback, fallbackReason: 'LLM 改写响应缺少与原节拍索引匹配的改写文案' };
    }

    const missing = input.beats.filter((b) => !byIndex.has(b.index)).map((b) => b.index);
    const beats = input.beats.map((b) => ({
      ...b,
      newText: byIndex.get(b.index) ?? b.originalText,
    }));

    return {
      beats,
      anchorPrompt:
        typeof parsed.anchorPrompt === 'string' && parsed.anchorPrompt.trim()
          ? parsed.anchorPrompt.trim()
          : fallback.anchorPrompt,
      brollPrompt:
        typeof parsed.brollPrompt === 'string' && parsed.brollPrompt.trim()
          ? parsed.brollPrompt.trim()
          : fallback.brollPrompt,
      ...(missing.length > 0
        ? { fallbackReason: `LLM 改写仅返回部分节拍，缺失索引: ${missing.join(', ')}（已暂停自动生视频，请核对）` }
        : {}),
    };
  } catch (err) {
    if (input.signal?.aborted) throw createCancelledError();
    const safeMsg = redactSecret(err instanceof Error ? err.message : String(err), apiKey);
    return {
      ...fallback,
      fallbackReason: `LLM 改写调用异常: ${safeMsg}`,
    };
  }
}
