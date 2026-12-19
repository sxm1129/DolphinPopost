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
  models?: Array<string | ModelListEntry>;
}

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
    unit_price?: string | number | null;
    image_price?: string | number | null;
    output_price_per_m?: string | number | null;
    pricing_unit?: string;
    pricing_tiers?: Record<string, ModelPricingTier>;
  };
}

export interface EstimateCostOptions {
  includeAnchorImage?: boolean;
  ttsText?: string;
}

type ModelGroup = 'llm' | 'image' | 'video' | 'tts';

function combineSignals(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildCaseInsensitivePctRegex(encoded: string): RegExp {
  const parts = encoded.split(/(%[0-9A-Fa-f]{2})/g);
  const pattern = parts
    .map((part) => {
      if (/^%[0-9A-Fa-f]{2}$/.test(part)) {
        const hex = part.slice(1);
        const chars = [...hex].map((ch) => (/[A-Fa-f]/.test(ch) ? `[${ch.toLowerCase()}${ch.toUpperCase()}]` : ch));
        return `%${chars.join('')}`;
      }
      return escapeRegExp(part);
    })
    .join('');
  return new RegExp(pattern, 'g');
}

export function redactSecret(text: string, secret?: string): string {
  const s = String(text);
  if (!secret || secret.length < 4) return s;
  let out = s.split(secret).join('[REDACTED]');
  const encoded = encodeURIComponent(secret);
  if (encoded && encoded !== secret) {
    out = out.replace(buildCaseInsensitivePctRegex(encoded), '[REDACTED]');
  }
  const jsonEscaped = JSON.stringify(secret).slice(1, -1);
  if (jsonEscaped && jsonEscaped !== secret) {
    out = out.split(jsonEscaped).join('[REDACTED]');
  }
  if (jsonEscaped && jsonEscaped.includes('/')) {
    const slashEscaped = jsonEscaped.replace(/\//g, '\\/');
    if (slashEscaped !== jsonEscaped && slashEscaped !== secret) {
      out = out.split(slashEscaped).join('[REDACTED]');
    }
  }
  return out;
}

export const WIDE_CHAR_RE =
  /[\u{1100}-\u{115f}\u{2e80}-\u{303f}\u{3040}-\u{30ff}\u{3100}-\u{9fff}\u{ac00}-\u{d7af}\u{f900}-\u{faff}\u{fe30}-\u{fe4f}\u{ff00}-\u{ff60}\u{ffe0}-\u{ffe6}\u{1f300}-\u{1faff}\u{20000}-\u{3134f}]/u;

/** Matches skills/popost/src/video/retarget/marks.ts:unmark — paired *highlight* runs are neither drawn nor counted. */
export function unmarkCaptionText(line: string): string {
  const chars = Array.from(line.trim());
  const runs: [number, number][] = [];
  chars.forEach((c, i) => {
    if (c !== '*') return;
    const last = runs[runs.length - 1];
    if (last && last[1] === i) last[1] = i + 1;
    else runs.push([i, i + 1]);
  });
  const paired = runs.slice(0, runs.length - (runs.length % 2));
  if (paired.length === 0) return chars.join('');
  const drop = new Set<number>();
  for (const [a, b] of paired) {
    for (let j = a; j < b; j++) drop.add(j);
  }
  return chars
    .filter((_c, i) => !drop.has(i))
    .join('')
    .trim();
}

/** Matches skills/popost/src/video/template/capacity.ts:usageOf for mixed CJK + Latin caption lines. */
export function captionUsageOf(text: string, cap: { cjk: number; latin: number }): number {
  const chars = Array.from(unmarkCaptionText(text));
  let wide = 0;
  for (const ch of chars) {
    if (WIDE_CHAR_RE.test(ch)) wide += 1;
  }
  const narrow = chars.length - wide;
  return (wide ? wide / Math.max(cap.cjk, 1e-9) : 0) + (narrow ? narrow / Math.max(cap.latin, 1e-9) : 0);
}

/** Counts visible TTS characters by Unicode codepoints after stripping paired *highlight* markup. */
export function countTtsChars(text: string): number {
  return Array.from(unmarkCaptionText(text)).length;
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

function matchGroupsFromMetadata(
  id: string,
  meta: Record<string, unknown>,
): {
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

  const tokenEntries: Array<{ tok: string; isSecondary: boolean }> = [
    ...primaryTokens.map((tok) => ({ tok, isSecondary: false })),
    ...secondaryTokens.map((tok) => ({ tok, isSecondary: true })),
  ];
  let hasSecondaryExclusion = false;
  let hasExplicitGenSignal = false;
  let hasSecondaryBareAudio = false;

  for (const { tok, isSecondary } of tokenEntries) {
    if (EXCLUDED_META_TOKEN_RE.test(tok)) {
      hasMetadataSignal = true;
      hasSecondaryExclusion = true;
      continue;
    }

    const isVideoToText =
      /(?:video[-_ ]?(?:text[-_ ]?)?to[-_ ]?text|video[-_ ]?understand|video[-_ ]?(?:v?qa|caption(?:ing)?))/.test(tok);
    const isImageToText =
      /(?:image[-_ ]?(?:text[-_ ]?)?to[-_ ]?text|image[-_ ]?understand|image[-_ ]?(?:v?qa|caption(?:ing)?))/.test(tok);
    const isImageToVideo = /image[-_ ]?to[-_ ]?video|image2video|img2vid|i2v/.test(tok);
    const isTextToVideo = /text[-_ ]?to[-_ ]?video|text2video|t2v/.test(tok);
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

    if (isSecondary && tok === 'audio') {
      hasSecondaryBareAudio = true;
    } else if (
      tok === 'audio' ||
      tok === 'speech' ||
      tok === 'tts' ||
      tok === 'voice' ||
      isTextToSpeech ||
      isTextToAudio ||
      /(?:^|[^a-z])(?:tts|voice[-_ ]?clone|voice[-_ ]?cloning|voice[-_ ]?synth|speech[-_ ]?(?:gen|synthesis|second|char)|audio[-_ ]?(?:gen|second|char)|audio\/speech|per[-_ ]?(?:1k|1m|1000|1000000)[-_ ]?chars?|(?:1k|1m|1000|1000000)[-_ ]?chars?|char[-_ ]?(?:1k|1m)|per[-_ ]?char)(?:$|[^a-z])/.test(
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

  if (hasSecondaryBareAudio && !groups.has('video')) {
    if (!classifyByIdFallback(id).includes('video')) {
      groups.add('tts');
      hasMetadataSignal = true;
    }
  }

  return { groups, hasMetadataSignal };
}

const EXCLUDED_ID_RE =
  /(?:^|[^a-z])(?:embedding|embeddings|embed|rerank|reranker|ocr|asr|stt|transcrib(?:e|ed|ing|er)?|transcription|3d|upscal(?:e|ed|er|ing)?|moderation|sync|whisper|paraformer|sensevoice)(?:$|[^a-z])|(?:^|[^a-z0-9])(?:bge|gte|e5)(?:$|[^a-z0-9])|jina[-_ ]?clip|speech[-_ ]?to[-_ ]?text|lip[-_ ]?sync/;

function classifyByIdFallback(id: string): ModelGroup[] {
  const lower = id.toLowerCase();
  if (EXCLUDED_ID_RE.test(lower)) {
    return [];
  }

  if (
    /(?:image[-_ ]?(?:text[-_ ]?)?to[-_ ]?text|video[-_ ]?(?:text[-_ ]?)?to[-_ ]?text)/.test(lower) ||
    /(?:^|[^a-z])(?:(?:video|image)[-_ ]?(?:v?qa|caption(?:ing)?|understand(?:ing)?|describe|description)|vqa)(?:$|[^a-z])/.test(
      lower,
    )
  ) {
    return ['llm'];
  }

  const isExplicitLlm =
    /(?:^|[^a-z])(?:chat|instruct|coder|reasoner|llm|qa|caption|captioning)(?:$|[^a-z])/.test(lower) ||
    /(?:^|[^a-z])(?:gpt[-_ ]?\d*[a-z]*[-_ ]?audio|qwen[\d._-]*audio|minicpm[-_ ]?v)(?:$|[^a-z0-9])/.test(lower);

  // Prioritize i2v/image-to-video/image2video/img2vid before image checks so they classify as video.
  const isI2V = /(?:(?:^|[^a-z])i2v(?:$|[^a-z0-9])|image[-_ ]?to[-_ ]?video|image2video|img2vid)/.test(lower);
  if (isI2V && !isExplicitLlm) return ['video'];

  const isVideo =
    /(?:video|(?:^|[^a-z])(?:t2v|r2v|vid|sora|veo|kling|runway|luma|pika|vidu)(?:$|[^a-z]))/.test(lower) &&
    !/(?:tts|image|img|t2i|i2i)/.test(lower) &&
    !isExplicitLlm;
  if (isVideo) return ['video'];

  const isImage =
    /(?:image|(?:^|[^a-z])(?:t2i|i2i|paint|draw|img|flux|sdxl|dall[-_ ]?e)(?:$|[^a-z]))/.test(lower) &&
    !/(?:tts)/.test(lower) &&
    !isExplicitLlm;
  if (isImage) return ['image'];

  const isTts =
    /(?:tts|speech|(?:cosy|open)voice|voice(?:clone|box|gen|synth)|(?:^|[^a-z])(?:voice|clone|elevenlabs|chatterbox)(?:$|[^a-z])|(?:^|[^a-z])audio[-_ ]?(?:gen|synth|tts|clone|speech)(?:$|[^a-z])|(?:^|[^a-z])cpm[-_ ]?(?:tts|voice|speech|clone)(?:$|[^a-z]))/.test(
      lower,
    ) && !isExplicitLlm;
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
      const { groups, hasMetadataSignal } = matchGroupsFromMetadata(id, meta);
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
  if (!res.ok) {
    const rawBody = (await res.text().catch(() => '')).trim();
    const snippet = redactSecret(rawBody, apiKey).slice(0, 200);
    throw new Error(`GET /v1/models failed with HTTP ${res.status}${snippet ? `: ${snippet}` : ''}`);
  }
  const raw = (await res.json()) as Array<string | ModelListEntry> | ModelListResponse;
  const entries = Array.isArray(raw) ? raw : Array.isArray(raw?.data) ? raw.data : Array.isArray(raw?.models) ? raw.models : [];
  return classifyModels(entries);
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
    const res = await fetchImpl(`${baseUrl}/v1/models/${encodeURIComponent(modelId)}`, {
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      signal: combineSignals(signal, 10_000),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as ModelDetailResponse;
    if (!json?.data || typeof json.data !== 'object') return null;
    return { currency: json.currency, data: json.data };
  } catch (err) {
    if (signal?.aborted) throw createCancelledError();
    void err;
    return null;
  }
}

function parsePositiveNumber(value: unknown): number | null {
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
  const declaredCurrency = normalizeCurrency(tier?.currency ?? detail.data.currency ?? detail.currency);

  const cnyPerSec = parsePositiveNumber(tier?.cny_per_sec);
  if (cnyPerSec !== null) {
    if (declaredCurrency && declaredCurrency !== 'CNY') {
      return { amountCny: null, currency: declaredCurrency, reason: 'currency_mismatch' };
    }
    return { amountCny: Number((cnyPerSec * seconds).toFixed(2)), currency: 'CNY' };
  }

  const unit = (detail.data.pricing_unit ?? '').trim().toLowerCase();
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
  const declaredCurrency = normalizeCurrency(detail.data.currency ?? detail.currency);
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
  const declaredCurrency = normalizeCurrency(detail.data.currency ?? detail.currency);
  const unit = (detail.data.pricing_unit ?? '').trim().toLowerCase();
  const unitPrice = parsePositiveNumber(detail.data.unit_price);
  if (unitPrice === null) {
    return { priced: { amountCny: null, currency: declaredCurrency, reason: 'unpriced' }, detailText: baseDetail };
  }

  let rawAmount: number | null = null;
  let detailText = baseDetail;
  if (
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
  const includeAnchorImage = options?.includeAnchorImage === true;
  const [videoDetail, ttsDetail, imageDetail] = await Promise.all([
    fetchModelDetail(normalizedBase, apiKey, models.video, fetchImpl, signal),
    voiceMode === 'clone_narration'
      ? fetchModelDetail(normalizedBase, apiKey, models.tts, fetchImpl, signal)
      : Promise.resolve(null),
    includeAnchorImage && models.image
      ? fetchModelDetail(normalizedBase, apiKey, models.image, fetchImpl, signal)
      : Promise.resolve(null),
  ]);
  if (signal?.aborted) throw createCancelledError();

  const items: CostEstimateItem[] = [];
  const omittedCosts: string[] = ['LLM 文案改写'];
  const noteParts: string[] = [
    '预估费用基于 MaaS 平台公开模型单价估算，实际扣费以平台账单为准；本地拆解、OCR、ASR 与渲染均为免费。',
  ];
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

  for (const shot of shots) {
    const label = shot.kind === 'broll' ? 'B-roll 视频素材' : '主口播/主体视频';
    const priced = estimateVideoClipPrice(videoDetail, shot.seconds, models.videoResolution);
    trackPricing(label, priced);
    items.push({
      label,
      model: models.video || '(未选择)',
      detail: `${shot.seconds}s · ${models.videoResolution} · ${shot.aspect}`,
      estimatedCny: priced.amountCny,
    });
  }

  if (voiceMode === 'clone_narration') {
    const label = '声音克隆旁白';
    const effectiveChars = options?.ttsText !== undefined ? countTtsChars(options.ttsText) : Math.max(0, Math.floor(totalChars));
    const hostShotSeconds = shots.find((s) => s.kind === 'host_talk')?.seconds ?? null;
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
    currency === 'CNY' && known.length === items.length && items.length > 0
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

export interface RewriteScriptInput {
  topic: string;
  beats: readonly ScriptBeat[];
  hasSplitScreen: boolean;
  anchorStrategy: AnchorStrategy;
  hasPersonImage: boolean;
  aspect?: string;
  language?: string;
  signal?: AbortSignal;
}

export interface RewriteScriptOutput {
  beats: ScriptBeat[];
  anchorPrompt: string;
  brollPrompt: string;
  partialRewrite?: boolean;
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

function collectBalancedJsonObjects(text: string): Record<string, unknown>[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  const results: Record<string, unknown>[] = [];
  try {
    const direct = JSON.parse(trimmed) as unknown;
    if (direct && typeof direct === 'object' && !Array.isArray(direct)) {
      return [direct as Record<string, unknown>];
    }
  } catch {
    // scan for balanced JSON objects inside surrounding prose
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
              results.push(parsed as Record<string, unknown>);
              start = i;
            }
          } catch {
            // keep scanning for next candidate object
          }
          break;
        }
      }
    }
  }
  return results;
}

function parseJsonObjectFromText(text: string): Record<string, unknown> | null {
  const objects = collectBalancedJsonObjects(text);
  if (objects.length === 0) return null;
  return objects.find((obj) => Array.isArray(obj.beats)) ?? objects[0]!;
}

function extractFirstJsonObject(raw: string): Record<string, unknown> | null {
  const withoutThink = stripReasoning(raw);
  const candidates: Record<string, unknown>[] = [];
  for (const fenceBody of collectFenceCandidates(withoutThink)) {
    const parsed = parseJsonObjectFromText(fenceBody);
    if (parsed) {
      if (Array.isArray(parsed.beats)) return parsed;
      candidates.push(parsed);
    }
  }
  const proseParsed = parseJsonObjectFromText(withoutThink);
  if (proseParsed) {
    if (Array.isArray(proseParsed.beats)) return proseParsed;
    candidates.push(proseParsed);
  }
  return candidates[0] ?? null;
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(createCancelledError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(createCancelledError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function parseRetryAfterMs(headerVal: string | null | undefined): number | null {
  if (!headerVal) return null;
  const trimmed = headerVal.trim();
  if (!trimmed) return null;
  const sec = Number(trimmed);
  if (Number.isFinite(sec) && sec >= 0) {
    return Math.min(Math.round(sec * 1000), 5_000);
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.min(Math.max(0, dateMs - Date.now()), 5_000);
  }
  return null;
}

const CJK_SCRIPT_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
const JA_KANA_RE = /[\u3040-\u30ff]/;

export function normalizeLanguageTag(raw: string | undefined | null): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed === 'auto') return undefined;
  if (trimmed === 'unknown' || trimmed === 'other') return 'unknown';
  if (trimmed === 'zh' || trimmed.startsWith('zh-')) return 'zh';
  return trimmed.split('-')[0] ?? trimmed;
}

export function detectScriptLanguage(
  explicitLang: string | undefined,
  beats: readonly Pick<ScriptBeat, 'originalText' | 'newText'>[],
  transcriptLang?: string | null,
): string {
  const explicit = normalizeLanguageTag(explicitLang);
  if (explicit) return explicit;

  const normalizedTranscript = normalizeLanguageTag(transcriptLang);
  if (normalizedTranscript && normalizedTranscript !== 'unknown') return normalizedTranscript;

  const joined = beats
    .map((b) => (b.originalText || b.newText || '').trim())
    .join('')
    .replace(/[\s\p{P}\p{S}]/gu, '');
  const chars = Array.from(joined);
  if (chars.length === 0) return 'unknown';
  const kana = chars.filter((c) => JA_KANA_RE.test(c)).length;
  const cjk = chars.filter((c) => CJK_SCRIPT_RE.test(c)).length;
  if (kana > 0 && (cjk === 0 || kana / (kana + cjk) >= 0.15)) return 'ja';
  return cjk / chars.length >= 0.3 ? 'zh' : 'unknown';
}

function findOverCapacityBeats(beats: readonly ScriptBeat[]): Array<{ index: number; detail: string }> {
  const violations: Array<{ index: number; detail: string }> = [];
  for (const beat of beats) {
    const rawText = beat.newText.trim();
    if (!rawText) continue;
    const unmarked = unmarkCaptionText(rawText);
    const charLen = Array.from(unmarked).length;
    const hasDualCap =
      typeof beat.maxCjk === 'number' &&
      Number.isFinite(beat.maxCjk) &&
      beat.maxCjk > 0 &&
      typeof beat.maxLatin === 'number' &&
      Number.isFinite(beat.maxLatin) &&
      beat.maxLatin > 0;
    if (hasDualCap) {
      const usage = captionUsageOf(unmarked, { cjk: beat.maxCjk!, latin: beat.maxLatin! });
      if (usage > 1 + 1e-9) {
        violations.push({
          index: beat.index,
          detail: `beat ${beat.index} 占用容量 ${Math.round(usage * 100)}%（当前 ${charLen} 字符，上限 中文${Math.floor(beat.maxCjk!)}/拉丁${Math.floor(beat.maxLatin!)}）`,
        });
      }
      continue;
    }
    if (typeof beat.maxChars === 'number' && Number.isFinite(beat.maxChars) && beat.maxChars > 0) {
      const limit = Math.floor(beat.maxChars);
      if (charLen > limit) {
        violations.push({
          index: beat.index,
          detail: `beat ${beat.index} 当前 ${charLen} 字符，超过上限 ${limit}`,
        });
      }
    }
  }
  return violations;
}

type ChatMessage = { role: 'system' | 'user' | 'assistant'; content: string };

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

  const promptLang = detectScriptLanguage(input.language, input.beats);
  const beatLines = input.beats
    .map((b) => {
      const unmarkedLen = countTtsChars(b.originalText);
      const hasDual =
        typeof b.maxCjk === 'number' && b.maxCjk > 0 && typeof b.maxLatin === 'number' && b.maxLatin > 0;
      const capHint = hasDual
        ? `, maxCjk=${Math.floor(b.maxCjk!)}, maxLatin=${Math.floor(b.maxLatin!)}`
        : typeof b.maxChars === 'number' && b.maxChars > 0
          ? `, maxChars=${Math.floor(b.maxChars)}`
          : '';
      return `- beat ${b.index} (${b.startSec.toFixed(2)}s-${b.endSec.toFixed(2)}s, unmarkedLen=${unmarkedLen}${capHint}): "${b.originalText}"`;
    })
    .join('\n');

  const systemPrompt =
    promptLang === 'zh'
      ? '你是资深短视频爆款复刻编剧。请根据原视频逐句节拍与字数，将文案改写成用户指定的新主题。严格保持每一句的字数与原句接近（误差不超过±2字，且绝对不超过每句上限：若有 maxCjk/maxLatin 双上限，按 CJK/拉丁权重合计不超过 100%；否则不超过 maxChars；*高亮* 标记不计入字数），语气自然口语化适合中文短视频口播。同时输出定妆照中文提示词(anchorPrompt)和分屏/B-roll视频中文提示词(brollPrompt)。只返回 JSON：{"beats":[{"index":0,"newText":"..."}],"anchorPrompt":"...","brollPrompt":"..."}'
      : promptLang === 'unknown'
        ? 'You are a senior short-video script rewriter. Rewrite every beat for the requested new topic while keeping the SAME language as each original beat. Match each beat\'s spoken duration and unmarked length closely without exceeding its cap (if maxCjk/maxLatin are provided, combined CJK/Latin width usage must stay <= 100%; otherwise stay <= maxChars; *highlight* markers do not count toward length). Also output concise descriptive anchorPrompt and brollPrompt. Return JSON only: {"beats":[{"index":0,"newText":"..."}],"anchorPrompt":"...","brollPrompt":"..."}'
        : `You are a senior short-video script rewriter. Rewrite every beat in language "${promptLang}" for the requested new topic. Match each beat's spoken duration and unmarked length closely without exceeding its cap (if maxCjk/maxLatin are provided, combined CJK/Latin width usage must stay <= 100%; otherwise stay <= maxChars; *highlight* markers do not count toward length). Also output concise descriptive anchorPrompt and brollPrompt. Return JSON only: {"beats":[{"index":0,"newText":"..."}],"anchorPrompt":"...","brollPrompt":"..."}`;

  const strategyHint =
    input.anchorStrategy === 'faithful_bg'
      ? '定妆照必须严格保留参考图人物的真实五官、配饰（不要摘掉墨镜/眼镜）和服装，仅将背景替换为温暖室内书房书架。'
      : '定妆照以参考图人物为基础，自然融入温暖室内书房口播场景。';

  const userPrompt = `新主题：${input.topic}\n目标画幅：${describeOrientation(input.aspect)}\n目标语言：${promptLang}\n${strategyHint}\n是否有分屏B-roll：${input.hasSplitScreen ? '是' : '否'}\n原视频逐句节拍：\n${beatLines}`;

  type TokenLimitParam = 'max_tokens' | 'max_completion_tokens' | 'none';
  const MAX_TRANSIENT_RETRIES = 2;
  let activeJsonMode = true;
  let activeTokenParam: TokenLimitParam = 'max_tokens';

  const callChatOnce = async (
    messages: ChatMessage[],
    jsonMode: boolean,
    tokenParam: TokenLimitParam,
  ): Promise<
    | { ok: true; content: string; finishReason?: string }
    | { ok: false; status: number; detail: string; retryAfterMs: number | null; transient: boolean }
  > => {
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
        ...(tokenParam === 'max_tokens'
          ? { max_tokens: 4096 }
          : tokenParam === 'max_completion_tokens'
            ? { max_completion_tokens: 4096 }
            : {}),
        ...(jsonMode ? { response_format: { type: 'json_object' } } : {}),
        messages,
      }),
      signal: combineSignals(input.signal, 90_000),
    });
    if (!res.ok) {
      const rawDetail = (await res.text().catch(() => '')).trim();
      const detail = redactSecret(rawDetail, apiKey).slice(0, 200);
      const transient = res.status === 429 || (res.status >= 500 && res.status <= 599);
      return {
        ok: false,
        status: res.status,
        detail,
        retryAfterMs: parseRetryAfterMs(res.headers?.get?.('retry-after')),
        transient,
      };
    }
    const data = (await res.json()) as {
      choices?: Array<{ finish_reason?: string | null; message?: { content?: string | Array<{ text?: string }> } }>;
    };
    const choice = data.choices?.[0];
    const rawContent = choice?.message?.content;
    const content =
      typeof rawContent === 'string'
        ? rawContent
        : Array.isArray(rawContent)
          ? rawContent.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('')
          : '';
    return {
      ok: true,
      content,
      ...(typeof choice?.finish_reason === 'string' ? { finishReason: choice.finish_reason } : {}),
    };
  };

  const callChatWithRetries = async (
    messages: ChatMessage[],
  ): Promise<
    | { ok: true; content: string; finishReason?: string }
    | { ok: false; status: number; detail: string }
  > => {
    let transientAttempt = 0;
    let triedWithoutJsonMode = false;
    let triedMaxCompletion = false;
    let triedWithoutTokenLimit = false;
    while (true) {
      let res: Awaited<ReturnType<typeof callChatOnce>>;
      try {
        res = await callChatOnce(messages, activeJsonMode, activeTokenParam);
      } catch (err) {
        if (input.signal?.aborted) throw createCancelledError();
        if (transientAttempt < MAX_TRANSIENT_RETRIES) {
          const delayMs = 200 * 2 ** transientAttempt + Math.floor(Math.random() * 100);
          transientAttempt += 1;
          await sleepWithSignal(delayMs, input.signal);
          continue;
        }
        throw err;
      }

      if (res.ok) return res;
      if (res.status === 400 || res.status === 422) {
        const mentionsMaxTokens = /\bmax_tokens\b/i.test(res.detail);
        const mentionsMaxCompletion = /\bmax_completion_tokens\b/i.test(res.detail);
        if (!triedMaxCompletion && activeTokenParam === 'max_tokens' && (mentionsMaxTokens || mentionsMaxCompletion)) {
          triedMaxCompletion = true;
          activeTokenParam = 'max_completion_tokens';
          continue;
        }
        if (!triedWithoutTokenLimit && activeTokenParam === 'max_completion_tokens' && mentionsMaxCompletion) {
          triedWithoutTokenLimit = true;
          activeTokenParam = 'none';
          continue;
        }
        if (!triedWithoutJsonMode && activeJsonMode) {
          triedWithoutJsonMode = true;
          activeJsonMode = false;
          continue;
        }
      }
      if (res.transient && transientAttempt < MAX_TRANSIENT_RETRIES) {
        const delayMs = res.retryAfterMs ?? 200 * 2 ** transientAttempt + Math.floor(Math.random() * 100);
        transientAttempt += 1;
        await sleepWithSignal(delayMs, input.signal);
        continue;
      }
      return { ok: false, status: res.status, detail: res.detail };
    }
  };

  const parseRewriteResponse = (
    chatRes: { ok: true; content: string; finishReason?: string },
  ):
    | {
        ok: true;
        beats: ScriptBeat[];
        anchorPrompt: string;
        brollPrompt: string;
        missing: number[];
        duplicates: number[];
        overCap: Array<{ index: number; detail: string }>;
      }
    | { ok: false; reason: string } => {
    if (chatRes.finishReason === 'length') {
      return {
        ok: false,
        reason: 'LLM 改写输出被长度限制截断 (finish_reason=length)，请减少节拍数或更换输出上限更高的模型',
      };
    }
    if (!chatRes.content.trim()) {
      return { ok: false, reason: 'LLM 改写返回了空响应' };
    }

    const parsed = extractFirstJsonObject(chatRes.content);
    if (!parsed) {
      return { ok: false, reason: 'LLM 改写响应无法解析为有效 JSON' };
    }

    const rawBeats = Array.isArray(parsed.beats) ? parsed.beats : [];
    const byIndex = new Map<number, string>();
    const duplicates: number[] = [];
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
        if (byIndex.has(idx)) {
          if (!duplicates.includes(idx)) duplicates.push(idx);
          continue;
        }
        byIndex.set(idx, rec.newText.trim());
      }
    }

    if (byIndex.size === 0 || !input.beats.some((b) => byIndex.has(b.index))) {
      return { ok: false, reason: 'LLM 改写响应缺少与原节拍索引匹配的改写文案' };
    }

    const missing = input.beats.filter((b) => !byIndex.has(b.index)).map((b) => b.index);
    const beats = input.beats.map((b) => ({
      ...b,
      newText: byIndex.get(b.index) ?? b.originalText,
    }));

    return {
      ok: true,
      beats,
      anchorPrompt:
        typeof parsed.anchorPrompt === 'string' && parsed.anchorPrompt.trim()
          ? parsed.anchorPrompt.trim()
          : fallback.anchorPrompt,
      brollPrompt:
        typeof parsed.brollPrompt === 'string' && parsed.brollPrompt.trim()
          ? parsed.brollPrompt.trim()
          : fallback.brollPrompt,
      missing,
      duplicates,
      overCap: findOverCapacityBeats(beats),
    };
  };

  try {
    const baseMessages: ChatMessage[] = [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ];
    const chatRes = await callChatWithRetries(baseMessages);
    if (input.signal?.aborted) throw createCancelledError();
    if (!chatRes.ok) {
      const safeDetail = redactSecret(chatRes.detail, apiKey);
      return {
        ...fallback,
        fallbackReason: `LLM 改写接口返回 HTTP ${chatRes.status}${safeDetail ? `: ${safeDetail}` : ''}`,
      };
    }

    let parsedResult = parseRewriteResponse(chatRes);
    if (!parsedResult.ok) {
      return { ...fallback, fallbackReason: parsedResult.reason };
    }

    // One repair retry when every beat matched but one or more exceed template capacity.
    if (parsedResult.missing.length === 0 && parsedResult.overCap.length > 0) {
      const repairPrompt =
        `以下节拍文案超过了容量上限，请仅精简超限节拍并重新返回完整 JSON（保持索引与其余节拍不变）：\n` +
        parsedResult.overCap.map((v) => `- ${v.detail}`).join('\n');
      try {
        const repairRes = await callChatWithRetries([
          ...baseMessages,
          { role: 'assistant', content: chatRes.content },
          { role: 'user', content: repairPrompt },
        ]);
        if (input.signal?.aborted) throw createCancelledError();
        if (repairRes.ok) {
          const repaired = parseRewriteResponse(repairRes);
          if (repaired.ok && repaired.missing.length === 0 && repaired.overCap.length <= parsedResult.overCap.length) {
            parsedResult = repaired;
          }
        }
      } catch (err) {
        if (input.signal?.aborted) throw createCancelledError();
        void err;
      }
    }

    const warnings: string[] = [];
    if (parsedResult.missing.length > 0) {
      warnings.push(`LLM 改写仅返回部分节拍，缺失索引: ${parsedResult.missing.join(', ')}（已暂停自动生视频，请核对）`);
    }
    if (parsedResult.duplicates.length > 0) {
      warnings.push(`LLM 改写包含重复节拍索引: ${parsedResult.duplicates.join(', ')}（已保留首次出现）`);
    }
    if (parsedResult.overCap.length > 0) {
      warnings.push(`LLM 改写仍有节拍超出容量上限: ${parsedResult.overCap.map((v) => v.detail).join('；')}`);
    }

    return {
      beats: parsedResult.beats,
      anchorPrompt: parsedResult.anchorPrompt,
      brollPrompt: parsedResult.brollPrompt,
      ...(parsedResult.missing.length > 0 ? { partialRewrite: true } : {}),
      ...(warnings.length > 0 ? { fallbackReason: warnings.join('；') } : {}),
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
