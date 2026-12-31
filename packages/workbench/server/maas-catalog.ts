import type { GroupedModels, ModelCapabilityMeta } from '../shared/types.ts';
import {
  MAX_JSON_BYTES,
  createCancelledError,
  normalizeMaasBaseUrl,
  readResponseTextLimited,
  redactSecret,
  safeMaasFetch,
} from './maas-http.ts';
import { parsePositiveNumber } from './maas-pricing.ts';

export interface ModelListEntry {
  id?: string;
  model_name?: string;
  [key: string]: unknown;
}

interface ModelListResponse {
  data?: Array<string | ModelListEntry>;
  models?: Array<string | ModelListEntry>;
}

type ModelGroup = 'llm' | 'image' | 'video' | 'tts';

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
    .split(/[,;+]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

const EXCLUDED_META_TOKEN_RE =
  /(?:^|[^a-z])(?:embedding|embeddings|embed|rerank|reranker|moderation|ocr|asr|stt|transcrib(?:e|ed|ing|er)?|transcription|translations|3d|upscal(?:e|ed|er|ing)?)(?:$|[^a-z])|speech[-_ ]?to[-_ ]?text|audio[-_ ]?to[-_ ]?text|audio\/transcriptions|audio\/translations/;

const UTILITY_MODEL_ID_RE =
  /(?:^|[^a-z])(?:vsr|upscal(?:e|ed|er|ing)?|lip[-_ ]?sync|ocr|asr|stt|rerank(?:er)?|embedding(?:s)?)(?:$|[^a-z])/;

function explicitRawModalities(meta: Record<string, unknown>, side: 'input' | 'output'): string[] {
  const result: string[] = [];
  const read = (obj: Record<string, unknown>) => {
    collectTokens(obj[side + '_modality'], result);
    collectTokens(obj[side + '_modalities'], result);
  };
  const arrow = (value: unknown) => {
    if (typeof value !== 'string' || !value.includes('->')) return;
    if (side === 'output') result.push(...extractOutputModalitiesFromArrow(value));
    else collectTokens(value.slice(0, value.indexOf('->')), result);
  };
  read(meta);
  arrow(meta.modality);
  const arch = meta.architecture;
  if (arch && typeof arch === 'object' && !Array.isArray(arch)) {
    read(arch as Record<string, unknown>);
    arrow((arch as Record<string, unknown>).modality);
  } else arrow(arch);
  if (meta.modalities && typeof meta.modalities === 'object' && !Array.isArray(meta.modalities)) {
    const nested = meta.modalities as Record<string, unknown>;
    read(nested);
    collectTokens(nested[side], result);
  }
  return result;
}

function explicitModalities(meta: Record<string, unknown>, side: 'input' | 'output'): string[] {
  const raw = explicitRawModalities(meta, side);
  const entries = side === 'output' ? raw.filter((t) => !EXCLUDED_META_TOKEN_RE.test(t)) : raw;
  return entries
    .flatMap((t) => t.split(/[+|/\s]+/))
    .filter((t) => Boolean(t) && (side !== 'output' || !EXCLUDED_META_TOKEN_RE.test(t)))
    .map((t) => t.replace(/^(video|image)s$/, '$1'));
}

function hasStrictDefaultTag(field: unknown): boolean {
  if (typeof field === 'string') {
    return field
      .split(/[,;]+/)
      .map((part) => part.trim().toLowerCase())
      .some((part) => part === 'default' || part === 'recommended');
  }
  if (Array.isArray(field)) {
    return field.some((item) => {
      if (typeof item === 'string') {
        const norm = item.trim().toLowerCase();
        return norm === 'default' || norm === 'recommended';
      }
      if (item && typeof item === 'object') {
        const obj = item as Record<string, unknown>;
        for (const k of ['name', 'id']) {
          if (typeof obj[k] === 'string') {
            const norm = (obj[k] as string).trim().toLowerCase();
            if (norm === 'default' || norm === 'recommended') return true;
          }
        }
      }
      return false;
    });
  }
  if (field && typeof field === 'object') {
    const obj = field as Record<string, unknown>;
    return obj.is_default === true || obj.default === true || obj.recommended === true;
  }
  return false;
}

function extractModelCapabilityMeta(meta: Record<string, unknown>): ModelCapabilityMeta | undefined {
  const out: ModelCapabilityMeta = {};
  const tokens = (...fields: unknown[]) => {
    const values: string[] = [];
    for (const field of fields) collectTokens(field, values);
    return values.flatMap(value => value.split(/[+|/\s]+/)).filter(Boolean);
  };
  const inputs = explicitModalities(meta, 'input');
  const outputs = explicitModalities(meta, 'output');
  if (inputs.length) out.inputModalities = inputs;
  if (outputs.length) out.outputModality = outputs.join(',');
  if (typeof meta.supports_video === 'boolean') out.supportsVideoInput = meta.supports_video;
  if (typeof meta.supports_vision === 'boolean') out.supportsImageInput = meta.supports_vision;
  const caps = meta.capabilities as Record<string, unknown> | undefined;
  const flags = [meta.supports_video_edit, caps?.video_edit, caps?.supports_video_edit];
  if (flags.includes(false)) out.supportsVideoEdit = false;
  else if (flags.includes(true) || tokens(meta.task, meta.tasks, meta.capabilities).includes('video_edit'))
    out.supportsVideoEdit = true;
  const availability = tokens(meta.status, meta.availability);
  if (meta.available === false || meta.availability === false ||
      availability.some(s => ['disabled', 'unavailable', 'inactive', 'offline', 'suspended'].includes(s))) {
    out.available = false;
  } else if (meta.available === true || availability.some(s => ['available', 'active'].includes(s))) {
    out.available = true;
  }
  const explicitDefaultFlag =
    typeof meta.is_default === 'boolean'
      ? meta.is_default
      : typeof meta.default === 'boolean'
        ? meta.default
        : undefined;
  const isDefault =
    explicitDefaultFlag !== undefined
      ? explicitDefaultFlag
      : meta.recommended === true ||
        (meta.recommended !== false &&
          (hasStrictDefaultTag(meta.tags) || hasStrictDefaultTag(meta.labels)));
  if (isDefault) out.isDefault = true;
  const min = parsePositiveNumber(meta.min_duration_sec ?? meta.min_duration_seconds ?? meta.min_duration);
  const max = parsePositiveNumber(meta.max_duration_sec ?? meta.max_duration_seconds ?? meta.max_duration);
  if (min) out.minDurationSec = min;
  if (max) out.maxDurationSec = max;
  const sizes = tokens(meta.supported_resolutions);
  if (sizes.length) out.supportedResolutions = sizes.map(s => s.toUpperCase());
  if (typeof meta.supports_json_mode === 'boolean') {
    out.supportsJsonMode = meta.supports_json_mode;
  }
  if (typeof meta.supports_real_person_assets === 'boolean') {
    out.supportsRealPersonAssets = meta.supports_real_person_assets;
  }
  if (typeof meta.pricing_unit === 'string' && meta.pricing_unit.trim()) {
    out.pricingUnit = meta.pricing_unit.trim().toLowerCase();
  }
  if (meta.pricing_tiers && typeof meta.pricing_tiers === 'object' && !Array.isArray(meta.pricing_tiers)) {
    const tiers = Object.keys(meta.pricing_tiers as Record<string, unknown>)
      .map((k) => k.trim())
      .filter(Boolean);
    if (tiers.length > 0) {
      out.resolutions = tiers;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function matchGroupsFromMetadata(
  id: string,
  meta: Record<string, unknown>,
): {
  groups: Set<ModelGroup>;
  hasMetadataSignal: boolean;
} {
  const groups = new Set<ModelGroup>();
  let hasMetadataSignal = false;

  // 1. Explicit output modalities (singular or plural; never treat input_modalities as generation outputs)
  const rawOutputModalities = explicitRawModalities(meta, 'output');
  if (rawOutputModalities.length > 0) {
    hasMetadataSignal = true;
    const lowerId = id.toLowerCase();
    if (UTILITY_MODEL_ID_RE.test(lowerId) || EXCLUDED_ID_RE.test(lowerId)) {
      return { groups: new Set(), hasMetadataSignal: true };
    }
    for (const field of ['type', 'category', 'model_type', 'task', 'tasks', 'pricing_unit']) {
      if (meta[field] === undefined) continue;
      const pToks: string[] = [];
      collectTokens(meta[field], pToks);
      if (pToks.some((t) => EXCLUDED_META_TOKEN_RE.test(t))) {
        return { groups: new Set(), hasMetadataSignal: true };
      }
    }
    for (const rawEntry of rawOutputModalities) {
      if (EXCLUDED_META_TOKEN_RE.test(rawEntry)) continue;
      for (const mod of rawEntry.split(/[+|/\s]+/).filter(Boolean)) {
        if (EXCLUDED_META_TOKEN_RE.test(mod)) continue;
        if (mod === 'video' || /video/.test(mod)) groups.add('video');
        if (mod === 'image' || mod === 'images' || /image/.test(mod)) groups.add('image');
        if (mod === 'audio' || mod === 'speech' || mod === 'tts' || mod === 'voice') groups.add('tts');
        if (mod === 'text' || mod === 'chat' || mod === 'llm') groups.add('llm');
      }
    }
    return { groups, hasMetadataSignal };
  }

  let hasExplicitGenSignal = false;
  if (meta.supports_video_edit === true) {
    const lowerId = id.toLowerCase();
    if (UTILITY_MODEL_ID_RE.test(lowerId) || EXCLUDED_ID_RE.test(lowerId)) {
      return { groups: new Set(), hasMetadataSignal: true };
    }
    groups.add('video');
    hasMetadataSignal = true;
    hasExplicitGenSignal = true;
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
    rawOutputModalities.length === 0 &&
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
        /(?:^|[^a-z])(?:r2v|v2v|video[-_ ]?(?:gen|generation|edit|editing|second)|videos\/generations)(?:$|[^a-z])|\/videos(?:\/|$)/.test(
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
  /(?:^|[^a-z])(?:embedding|embeddings|embed|rerank|reranker|ocr|asr|stt|transcrib(?:e|ed|ing|er)?|transcription|3d|upscal(?:e|ed|er|ing)?|moderation|sync)(?:$|[^a-z])|speech[-_ ]?to[-_ ]?text|lip[-_ ]?sync/;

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
    /(?:^|[^a-z])(?:chat|instruct|coder|reasoner|llm|qa|caption|captioning)(?:$|[^a-z])/.test(lower);

  // Prioritize i2v/image-to-video/image2video/img2vid before image checks so they classify as video.
  const isI2V = /(?:(?:^|[^a-z])i2v(?:$|[^a-z0-9])|image[-_ ]?to[-_ ]?video|image2video|img2vid)/.test(lower);
  if (isI2V && !isExplicitLlm) return ['video'];

  const isVideo =
    /(?:video|(?:^|[^a-z])(?:t2v|r2v|v2v|vid)(?:$|[^a-z]))/.test(lower) &&
    !/(?:tts|image|img|t2i|i2i)/.test(lower) &&
    !isExplicitLlm;
  if (isVideo) return ['video'];

  const isImage =
    /(?:image|(?:^|[^a-z])(?:t2i|i2i|paint|draw|img)(?:$|[^a-z]))/.test(lower) &&
    !/(?:tts)/.test(lower) &&
    !isExplicitLlm;
  if (isImage) return ['image'];

  const isTts =
    /(?:tts|speech|voice(?:clone|box|gen|synth)|(?:^|[^a-z])(?:voice|clone)(?:$|[^a-z])|(?:^|[^a-z])audio[-_ ]?(?:gen|synth|tts|clone|speech)(?:$|[^a-z]))/.test(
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
  const capabilityMeta: Record<string, ModelCapabilityMeta> = {};

  for (const id of unique) {
    const meta = byId.get(id);
    if (meta) {
      const cap = extractModelCapabilityMeta(meta);
      if (cap) capabilityMeta[id] = cap;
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

  return {
    llm,
    image,
    video,
    tts,
    all: unique,
    ...(Object.keys(capabilityMeta).length > 0 ? { meta: capabilityMeta } : {}),
  };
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
  try {
    const res = await safeMaasFetch(
      fetchImpl,
      `${normalizedBase}/v1/models`,
      normalizedBase,
      { headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' } },
      20_000,
      signal,
    );
    if (!res.ok) {
      const rawBody = (await readResponseTextLimited(res, MAX_JSON_BYTES).catch(() => '')).trim();
      const snippet = redactSecret(rawBody, apiKey).slice(0, 200);
      throw new Error(`GET /v1/models failed with HTTP ${res.status}${snippet ? `: ${snippet}` : ''}`);
    }
    const text = await readResponseTextLimited(res, MAX_JSON_BYTES);
    const raw = JSON.parse(text) as Array<string | ModelListEntry> | ModelListResponse;
    const entries = Array.isArray(raw) ? raw : Array.isArray(raw?.data) ? raw.data : Array.isArray(raw?.models) ? raw.models : [];
    return classifyModels(entries);
  } catch (err) {
    if (signal?.aborted) throw createCancelledError();
    throw new Error(redactSecret(err instanceof Error ? err.message : String(err), apiKey));
  }
}
