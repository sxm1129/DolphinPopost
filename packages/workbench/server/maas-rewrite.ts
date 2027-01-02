import type { AnchorStrategy, ScriptBeat } from '../shared/types.ts';
import {
  MAX_JSON_BYTES,
  createCancelledError,
  isPreConnectNetworkError,
  normalizeMaasBaseUrl,
  readResponseTextLimited,
  redactSecret,
  safeMaasFetch,
} from './maas-http.ts';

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
      ? `严格保持参考图中人物的真实面部轮廓、五官、发型、配饰（如眼镜/墨镜）与服装完全一致，仅将背景替换为与${topic}相关的真实自然环境、光线与道具场景，${orientation}中近景口播构图，柔和自然光，写实摄影风格，仅描绘纯视觉画面，严禁在画面中出现任何文字、标题、标语、招牌、字幕、水印或AI角标。`
      : `以参考图中的人物为主角，自然融入与${topic}相关的真实拍摄环境、光线与道具场景，面对镜头自然表达准备口播，${orientation}写实摄影质感，仅描绘纯视觉画面，严禁在画面中出现任何文字、标题、标语、招牌、字幕、水印或AI角标。`;
  const brollPrompt = `白天城市真实场景，高质量展示与${topic}相关的现代产品、环境细节与使用画面，流畅自然运镜，高清写实，无文字、无标题、无字幕、无水印、无AI角标。`;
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

  // Pass 1: single O(N) string-aware stack scan collects matched [start, end] spans,
  // then parses outer-first with bounded parse attempts and slice bytes.
  const spans: Array<[number, number]> = [];
  const openStack: number[] = [];
  let inString = false;
  let escaped = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      if (openStack.length > 0) inString = true;
    } else if (ch === '{') {
      openStack.push(i);
    } else if (ch === '}' && openStack.length > 0) {
      const start = openStack.pop()!;
      spans.push([start, i]);
    }
  }

  spans.sort((a, b) => a[0] - b[0] || b[1] - a[1]);

  let parseAttempts = 0;
  let sliceBytesUsed = 0;
  let coveredUntil = -1;
  const MAX_PARSE_ATTEMPTS = 200;
  const MAX_SLICE_BYTES = 4 * MAX_JSON_BYTES;
  const tryParseSpan = (start: number, end: number): Record<string, unknown> | null => {
    const spanLen = end - start + 1;
    if (parseAttempts >= MAX_PARSE_ATTEMPTS || sliceBytesUsed + spanLen > MAX_SLICE_BYTES) return null;
    parseAttempts += 1;
    sliceBytesUsed += spanLen;
    try {
      const parsed = JSON.parse(trimmed.slice(start, end + 1)) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // ignore invalid candidate span
    }
    return null;
  };

  for (const [start, end] of spans) {
    if (start <= coveredUntil) continue;
    const parsed = tryParseSpan(start, end);
    if (parsed) {
      results.push(parsed);
      coveredUntil = Math.max(coveredUntil, end);
    }
  }

  // Pass 2 (only if Pass 1 hit an unclosed '{'/stray quote and found no object with `beats`):
  // retry strictly from `{"` / `{ "` starts after the first unclosed '{', with bounded scan budget.
  const hasBeats = results.some((obj) => Array.isArray(obj.beats));
  if (!hasBeats && (inString || openStack.length > 0)) {
    const objectStartRe = /\{\s*"/g;
    let scannedBytes = 0;
    let match: RegExpExecArray | null;
    let fallbackTries = 0;
    while ((match = objectStartRe.exec(trimmed)) !== null) {
      if (fallbackTries >= 50 || scannedBytes >= MAX_SLICE_BYTES) break;
      const start = match.index;
      if (start <= coveredUntil) continue;
      fallbackTries += 1;
      let depth = 0;
      let sInStr = false;
      let sEsc = false;
      let matchedEnd = -1;
      for (let i = start; i < trimmed.length; i++) {
        scannedBytes += 1;
        if (scannedBytes > MAX_SLICE_BYTES) break;
        const ch = trimmed[i];
        if (sInStr) {
          if (sEsc) sEsc = false;
          else if (ch === '\\') sEsc = true;
          else if (ch === '"') sInStr = false;
          continue;
        }
        if (ch === '"') sInStr = true;
        else if (ch === '{') depth += 1;
        else if (ch === '}') {
          depth -= 1;
          if (depth === 0) {
            matchedEnd = i;
            break;
          }
        }
      }
      if (matchedEnd !== -1) {
        const parsed = tryParseSpan(start, matchedEnd);
        if (parsed) {
          results.push(parsed);
          coveredUntil = Math.max(coveredUntil, matchedEnd);
          objectStartRe.lastIndex = matchedEnd + 1;
          if (Array.isArray(parsed.beats)) break;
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
  if (!trimmed || trimmed.startsWith('-')) return null;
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

function findOverCapacityBeats(beats: readonly ScriptBeat[]): Array<{ index: number; detail: string; excessChars: number }> {
  const violations: Array<{ index: number; detail: string; excessChars: number }> = [];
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
          excessChars: Math.max(0, charLen - charLen / usage),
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
          excessChars: charLen - limit,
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
      ? '你是资深短视频爆款复刻编剧。请根据原视频逐句节拍与字数，将文案改写成用户指定的新主题。严格保持每一句的字数与原句接近（误差不超过±2字，且绝对不超过每句上限：若有 maxCjk/maxLatin 双上限，按 CJK/拉丁权重合计不超过 100%；否则不超过 maxChars；*高亮* 标记不计入字数），语气自然口语化适合中文短视频口播。同时输出定妆照中文提示词(anchorPrompt)和分屏/B-roll视频中文提示词(brollPrompt)。anchorPrompt 和 brollPrompt 必须仅描述纯视觉场景、环境氛围、光线与道具细节，禁止用引号引用主题/标题/口号文案，并明确画面无文字、无标题、无标语、无招牌、无字幕、无水印、无AI角标。只返回 JSON：{"beats":[{"index":0,"newText":"..."}],"anchorPrompt":"...","brollPrompt":"..."}'
      : promptLang === 'unknown'
        ? 'You are a senior short-video script rewriter. Rewrite every beat for the requested new topic while keeping the SAME language as each original beat. Match each beat\'s spoken duration and unmarked length closely without exceeding its cap (if maxCjk/maxLatin are provided, combined CJK/Latin width usage must stay <= 100%; otherwise stay <= maxChars; *highlight* markers do not count toward length). Also output concise descriptive anchorPrompt and brollPrompt describing visual scene, environment, lighting, and props only — never quote topic/slogan text or ask to render any text, titles, headlines, signs, subtitles, watermarks, or AI badges. Return JSON only: {"beats":[{"index":0,"newText":"..."}],"anchorPrompt":"...","brollPrompt":"..."}'
        : `You are a senior short-video script rewriter. Rewrite every beat in language "${promptLang}" for the requested new topic. Match each beat's spoken duration and unmarked length closely without exceeding its cap (if maxCjk/maxLatin are provided, combined CJK/Latin width usage must stay <= 100%; otherwise stay <= maxChars; *highlight* markers do not count toward length). Also output concise descriptive anchorPrompt and brollPrompt describing visual scene, environment, lighting, and props only — never quote topic/slogan text or ask to render any text, titles, headlines, signs, subtitles, watermarks, or AI badges. Return JSON only: {"beats":[{"index":0,"newText":"..."}],"anchorPrompt":"...","brollPrompt":"..."}`;

  const topicLabel = input.topic.trim() || '当前主题';
  const strategyHint =
    input.anchorStrategy === 'faithful_bg'
      ? `定妆照必须严格保留参考图人物的真实五官、配饰（不要摘掉墨镜/眼镜）和服装，仅将背景替换为与${topicLabel}相关的真实自然环境、光线与道具场景，不要在提示词中用引号引用主题词或要求生成文字。`
      : `定妆照以参考图人物为基础，自然融入与${topicLabel}相关的真实拍摄环境、光线与道具场景，不要在提示词中用引号引用主题词或要求生成文字。`;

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
    | { ok: false; networkError: unknown; preConnect: boolean }
  > => {
    if (input.signal?.aborted) throw createCancelledError();
    let res: Response;
    try {
      res = await safeMaasFetch(
        fetchImpl,
        `${normalizedBase}/v1/chat/completions`,
        normalizedBase,
        {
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
        },
        90_000,
        input.signal,
      );
    } catch (err) {
      if (input.signal?.aborted) throw createCancelledError();
      return { ok: false, networkError: err, preConnect: isPreConnectNetworkError(err) };
    }
    if (!res.ok) {
      const rawDetail = (await readResponseTextLimited(res, MAX_JSON_BYTES).catch(() => '')).trim();
      const detail = redactSecret(rawDetail, apiKey).slice(0, 200);
      // Only 429 guarantees rejection before upstream billing on a non-idempotent POST without Idempotency-Key.
      const transient = res.status === 429;
      return {
        ok: false,
        status: res.status,
        detail,
        retryAfterMs: parseRetryAfterMs(res.headers?.get?.('retry-after')),
        transient,
      };
    }
    let rawText: string;
    try {
      rawText = await readResponseTextLimited(res, MAX_JSON_BYTES);
    } catch (err) {
      if (input.signal?.aborted) throw createCancelledError();
      return {
        ok: false,
        status: res.status,
        detail: redactSecret(err instanceof Error ? err.message : String(err), apiKey).slice(0, 200),
        retryAfterMs: null,
        transient: false,
      };
    }
    let data: unknown;
    try {
      data = JSON.parse(rawText);
    } catch {
      return {
        ok: false,
        status: res.status,
        detail: `Invalid JSON response (not retried to avoid duplicate billing): ${redactSecret(rawText, apiKey).slice(0, 120)}`,
        retryAfterMs: null,
        transient: false,
      };
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return {
        ok: false,
        status: res.status,
        detail: 'Malformed chat completion envelope (not retried to avoid duplicate billing)',
        retryAfterMs: null,
        transient: false,
      };
    }
    const choices = (data as {
      choices?: Array<{ finish_reason?: string | null; message?: { content?: string | Array<{ text?: string }> } }>;
    }).choices;
    const choice = Array.isArray(choices) ? choices[0] : undefined;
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
      const res = await callChatOnce(messages, activeJsonMode, activeTokenParam);
      if (res.ok) return res;
      if ('networkError' in res) {
        if (input.signal?.aborted) throw createCancelledError();
        // Only retry strictly pre-connect failures; timeouts and mid-flight disconnects may already be billed.
        if (res.preConnect && transientAttempt < MAX_TRANSIENT_RETRIES) {
          const delayMs = 200 * 2 ** transientAttempt + Math.floor(Math.random() * 100);
          transientAttempt += 1;
          await sleepWithSignal(delayMs, input.signal);
          continue;
        }
        throw res.networkError;
      }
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
        const mentionsJsonMode = /response_format|json_object|json mode|structured/i.test(res.detail);
        if (!triedWithoutJsonMode && activeJsonMode && mentionsJsonMode) {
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
        overCap: Array<{ index: number; detail: string; excessChars: number }>;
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
          const totalExcess = (items: ReadonlyArray<{ excessChars: number }>) =>
            items.reduce((sum, item) => sum + item.excessChars, 0);
          if (
            repaired.ok &&
            repaired.missing.length === 0 &&
            repaired.duplicates.length <= parsedResult.duplicates.length &&
            repaired.overCap.length <= parsedResult.overCap.length &&
            (repaired.overCap.length < parsedResult.overCap.length ||
              totalExcess(repaired.overCap) < totalExcess(parsedResult.overCap) - 1e-9)
          ) {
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
