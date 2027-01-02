import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { JobModels, JobPlan, JobRecord } from '../shared/types.ts';
import { parseLastJsonObject, stripApiSecrets } from './child-output.ts';
import { ensureSpaceSafeCommand, type ResolvedWorkbenchConfig } from './config.ts';
import { hasEditablePixels } from './instance-guard.ts';
import { captionUsageOf, unmarkCaptionText } from './maas-client.ts';
import {
  readOptionalJson,
  resolveMaxCharsFromCap,
  type RawSlotsJson,
  type RawTemplateJson,
} from './pipeline-analysis-reader.ts';
import { safeFpsFromProbe } from './pipeline-media-probe.ts';
import { checkReferenceTiming } from './reference-shots.ts';

export function sha256Json(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);
}

const DEFINITE_PRE_SUBMIT_ERROR_CODES = new Set([
  'BAD_CONFIG',
  'VIDEO_REQUEST_REJECTED',
  'VIDEO_QUOTE_INVALID',
  'VIDEO_QUOTE_EXPIRED',
  'VIDEO_QUOTE_CHANGED',
]);

const DEFINITE_NO_CHARGE_HTTP_STATUSES = new Set([400, 401, 403, 404, 413, 415, 422]);

const AMBIGUOUS_FAILURE_RE =
  /OUTCOME_UNKNOWN|outcome unknown|TIMEOUT|JOB_PERSIST_FAILED|submitting sentinel preserved|receipt preserved|job state preserved|poll failed|poll HTTP|image poll|video poll|download failed|fallback poll|downloading|is no longer available|was submitted|check upstream history/i;

const SUBMIT_HEADER_STATUS_RE =
  /\b(?:Video submit failed|Image (?:submit|generation) failed)\s*\((\d{3})\):|\bTTS failed HTTP\s+(\d{3}):/gi;

const BILLING_IMPACT_ANY_RE = /"billing_impact"\s*:\s*"([^"]*)"/gi;

const METADATA_BILLING_IMPACT_SCOPED_RE =
  /"metadata"\s*:\s*\{(?:[^{}]|\{[^{}]*\})*?"billing_impact"\s*:\s*"([a-zA-Z0-9_-]+)"/gi;

function isNoChargeBillingImpact(val: unknown): boolean {
  if (typeof val !== 'string') return false;
  const normalized = val.trim().toLowerCase();
  return normalized === 'none' || normalized === 'released';
}

function extractBillingImpactFromParsedObject(obj: unknown): { found: boolean; safe: boolean } {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return { found: false, safe: false };
  }
  const rec = obj as Record<string, unknown>;
  const candidates: unknown[] = [];
  const meta = rec.metadata;
  if (meta && typeof meta === 'object' && !Array.isArray(meta) && 'billing_impact' in meta) {
    candidates.push((meta as Record<string, unknown>).billing_impact);
  }
  for (const key of ['error', 'detail']) {
    const nested = rec[key];
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
      const nestedMeta = (nested as Record<string, unknown>).metadata;
      if (nestedMeta && typeof nestedMeta === 'object' && !Array.isArray(nestedMeta) && 'billing_impact' in nestedMeta) {
        candidates.push((nestedMeta as Record<string, unknown>).billing_impact);
      }
    }
  }
  if (candidates.length === 0) return { found: false, safe: false };
  return { found: true, safe: candidates.every(isNoChargeBillingImpact) };
}

function extractJsonSnippetAfterHeader(text: string): unknown | undefined {
  const headerRe =
    /\b(?:Video submit failed|Image (?:submit|generation) failed)\s*\(\d{3}\):\s*|\bTTS failed HTTP\s+\d{3}:\s*/i;
  const match = headerRe.exec(text);
  if (!match) return undefined;
  const rest = text.slice(match.index + match[0].length).trim();
  if (!rest.startsWith('{')) return undefined;
  try {
    return JSON.parse(rest);
  } catch {
    return undefined;
  }
}

function hasDefiniteNoChargeBillingImpact(
  textSources: readonly string[],
  parsedStdout: Record<string, unknown> | null,
): boolean {
  let foundSafe = false;

  if (parsedStdout) {
    const res = extractBillingImpactFromParsedObject(parsedStdout);
    if (res.found) {
      if (!res.safe) return false;
      foundSafe = true;
    }
  }

  for (const text of textSources) {
    if (!text) continue;
    const bodyObj = extractJsonSnippetAfterHeader(text);
    if (bodyObj !== undefined) {
      const res = extractBillingImpactFromParsedObject(bodyObj);
      if (res.found) {
        if (!res.safe) return false;
        foundSafe = true;
      }
      continue;
    }

    BILLING_IMPACT_ANY_RE.lastIndex = 0;
    let anyMatch: RegExpExecArray | null;
    while ((anyMatch = BILLING_IMPACT_ANY_RE.exec(text)) !== null) {
      if (!isNoChargeBillingImpact(anyMatch[1])) return false;
    }

    METADATA_BILLING_IMPACT_SCOPED_RE.lastIndex = 0;
    let metaMatch: RegExpExecArray | null;
    while ((metaMatch = METADATA_BILLING_IMPACT_SCOPED_RE.exec(text)) !== null) {
      if (!isNoChargeBillingImpact(metaMatch[1])) return false;
      foundSafe = true;
    }
  }

  return foundSafe;
}

/**
 * Strictly fail-closed check for whether a non-zero adapter exit proves no upstream charge occurred.
 * Returns false on any ambiguity, timeout, abort/signal exit, post-submit failure, or missing/unsafe billing_impact.
 */
export function isDefiniteNoChargeFailure(result: {
  code: number | null;
  stderr?: string;
  stdout?: string;
}): boolean {
  if (result.code === null || result.code === 0) return false;
  const stdout = typeof result.stdout === 'string' ? result.stdout : '';
  const stderr = typeof result.stderr === 'string' ? result.stderr : '';
  const combined = `${stdout}\n${stderr}`.trim();
  if (!combined) return false;
  if (AMBIGUOUS_FAILURE_RE.test(combined)) return false;

  const parsedStdout = stdout ? parseLastJsonObject<Record<string, unknown>>(stdout) : null;
  const errorObj =
    parsedStdout && parsedStdout.error && typeof parsedStdout.error === 'object' && !Array.isArray(parsedStdout.error)
      ? (parsedStdout.error as Record<string, unknown>)
      : null;
  const errorCode = typeof errorObj?.code === 'string' ? errorObj.code.trim() : '';
  const errorReason = typeof errorObj?.reason === 'string' ? errorObj.reason.trim() : '';

  const headerStatuses: number[] = [];
  for (const src of [errorReason, stderr]) {
    if (!src) continue;
    SUBMIT_HEADER_STATUS_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = SUBMIT_HEADER_STATUS_RE.exec(src)) !== null) {
      headerStatuses.push(Number(match[1] ?? match[2]));
    }
  }
  if (headerStatuses.some((status) => !DEFINITE_NO_CHARGE_HTTP_STATUSES.has(status))) {
    return false;
  }

  if (errorCode) {
    if (DEFINITE_PRE_SUBMIT_ERROR_CODES.has(errorCode)) {
      return headerStatuses.length === 0;
    }
    if (errorCode === 'JOB_NOT_FOUND') {
      return headerStatuses.length === 0 && /^no matching (?:video|image) receipt to resume\b/i.test(errorReason);
    }
    if (errorCode === 'CONNECT_FAILED') {
      return headerStatuses.length === 0 && /^(?:video|image) submit could not connect\b/i.test(errorReason);
    }
    const httpMatch = /^HTTP_(\d{3})$/.exec(errorCode);
    if (!httpMatch) return false;
    const status = Number(httpMatch[1]);
    if (!DEFINITE_NO_CHARGE_HTTP_STATUSES.has(status)) return false;
    if (headerStatuses.some((s) => s !== status)) return false;
    return hasDefiniteNoChargeBillingImpact([errorReason, stderr], parsedStdout);
  }

  if (headerStatuses.length === 0) return false;
  return hasDefiniteNoChargeBillingImpact([stderr], parsedStdout);
}

export function resolveEffectiveModels(job: JobRecord, defaults: JobModels): JobModels {
  return {
    llm: job.models.llm || defaults.llm,
    image: job.models.image || defaults.image,
    video: job.models.video || defaults.video,
    videoResolution: job.models.videoResolution || defaults.videoResolution,
    tts: job.models.tts || defaults.tts,
  };
}

export function buildToolEnv(
  resolved: ResolvedWorkbenchConfig,
  models: JobModels,
  refAudioPath?: string | null,
  refAudioText?: string,
  workDir?: string,
): NodeJS.ProcessEnv {
  const popostHome = workDir ? join(workDir, '.popost-home') : join(resolved.workbenchHome, '.popost-home');
  mkdirSync(popostHome, { recursive: true });

  const env: NodeJS.ProcessEnv = {
    ...stripApiSecrets(process.env),
    POPOST_API_KEY: '',
    POPOST_HOME: popostHome,
    POPOST_VIDEO_CACHE: 'off',
    MAAS_BASE_URL: resolved.baseUrl,
    MAAS_API_KEY: resolved.apiKey,
    MAAS_IMAGE_MODEL: models.image,
    MAAS_VIDEO_MODEL: models.video,
    MAAS_VIDEO_RESOLUTION: models.videoResolution,
    MAAS_TTS_MODEL: models.tts,
    POPOST_LLM_URL: resolved.baseUrl ? `${resolved.baseUrl}/v1` : '',
    POPOST_LLM_MODEL: models.llm,
    POPOST_LLM_KEY: resolved.apiKey,
    POPOST_GEN_CMD: ensureSpaceSafeCommand([process.execPath, resolved.tools.genAdapterPath]),
    POPOST_GEN_FRAMES: 'true',
    POPOST_TTS_CMD: ensureSpaceSafeCommand([process.execPath, resolved.tools.ttsAdapterPath]),
  };
  if (resolved.tools.ffmpegBin) env.POPOST_FFMPEG = resolved.tools.ffmpegBin;
  else delete env.POPOST_FFMPEG;
  if (resolved.tools.asrCmd) env.POPOST_ASR_CMD = resolved.tools.asrCmd;
  else delete env.POPOST_ASR_CMD;
  if (resolved.tools.ocrCmd) env.POPOST_OCR_CMD = resolved.tools.ocrCmd;
  else delete env.POPOST_OCR_CMD;
  if (refAudioPath) env.MAAS_TTS_REF_AUDIO = refAudioPath;
  else delete env.MAAS_TTS_REF_AUDIO;
  if (refAudioText?.trim()) env.MAAS_TTS_REF_TEXT = refAudioText.trim();
  else delete env.MAAS_TTS_REF_TEXT;
  return env;
}

export function cleanupVoiceArtifactsForNativeHost(workDir: string): number {
  let removed = 0;
  const voiceAsked = join(workDir, 'project/voice-asked.json');
  if (existsSync(voiceAsked)) {
    rmSync(voiceAsked, { force: true });
    removed += 1;
  }
  const assetsDir = join(workDir, 'project/assets');
  if (existsSync(assetsDir)) {
    for (const entry of readdirSync(assetsDir)) {
      if (/^voice(?:[._-].*)?$/i.test(entry)) {
        rmSync(join(assetsDir, entry), { recursive: true, force: true });
        removed += 1;
      }
    }
  }
  return removed;
}

const STALE_SPEECH_SUFFIXES = ['.speech.json', '.speech.wav', '.speech-observed.json'] as const;

export function cleanupStaleSpeechSidecars(dir: string): number {
  if (!existsSync(dir)) return 0;
  let removed = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) {
      removed += cleanupStaleSpeechSidecars(abs);
    } else if (STALE_SPEECH_SUFFIXES.some((suffix) => entry.name.endsWith(suffix))) {
      rmSync(abs, { force: true });
      removed += 1;
    }
  }
  return removed;
}

export function cleanupNonActiveSpeechSidecars(dir: string, activeClipAbs: string): number {
  if (!existsSync(dir)) return 0;
  const resolvedActive = resolve(activeClipAbs);
  const keep = new Set(STALE_SPEECH_SUFFIXES.map((suffix) => `${resolvedActive}${suffix}`));
  let removed = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) {
      removed += cleanupNonActiveSpeechSidecars(abs, activeClipAbs);
    } else if (STALE_SPEECH_SUFFIXES.some((suffix) => entry.name.endsWith(suffix)) && !keep.has(resolve(abs))) {
      rmSync(abs, { force: true });
      removed += 1;
    }
  }
  return removed;
}

function mimeForAudioFile(filename: string): string {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.m4a')) return 'audio/mp4';
  if (lower.endsWith('.mp3')) return 'audio/mpeg';
  if (lower.endsWith('.wav')) return 'audio/wav';
  return 'application/octet-stream';
}

export function findProducedNarrationFile(workDir: string): { relPath: string; filename: string; mime: string } | null {
  const assetsDir = join(workDir, 'project/assets');
  for (const candidate of ['voice.m4a', 'voice.wav', 'voice.mp3']) {
    const abs = join(assetsDir, candidate);
    if (existsSync(abs) && statSync(abs).isFile() && statSync(abs).size > 0) {
      return { relPath: `project/assets/${candidate}`, filename: candidate, mime: mimeForAudioFile(candidate) };
    }
  }
  if (existsSync(assetsDir)) {
    const found = readdirSync(assetsDir)
      .sort()
      .find((f) => /\.(m4a|wav|mp3)$/i.test(f) && !f.endsWith('.speech.wav'));
    if (found) {
      const abs = join(assetsDir, found);
      if (statSync(abs).isFile() && statSync(abs).size > 0) {
        return { relPath: `project/assets/${found}`, filename: found, mime: mimeForAudioFile(found) };
      }
    }
  }
  const voiceSubDir = join(assetsDir, 'voice');
  if (existsSync(voiceSubDir)) {
    const found = readdirSync(voiceSubDir)
      .sort()
      .find((f) => /\.(m4a|wav|mp3)$/i.test(f));
    if (found) {
      const abs = join(voiceSubDir, found);
      if (statSync(abs).isFile() && statSync(abs).size > 0) {
        return { relPath: `project/assets/voice/${found}`, filename: found, mime: mimeForAudioFile(found) };
      }
    }
  }
  return null;
}

export function findReviewSheetRelPath(workDir: string, reviewDirRel: string, lookStdout: string): string | undefined {
  const preferredRel = `${reviewDirRel}/shot-01.jpg`;
  const preferredAbs = join(workDir, preferredRel);
  if (existsSync(preferredAbs) && statSync(preferredAbs).isFile() && statSync(preferredAbs).size > 0) {
    return preferredRel;
  }

  // Check JSON output from `popost video look` if available (real output emits { sheets: [{ file }], pictures: [{ file }] })
  const absWorkDir = resolve(workDir);
  const parsed = parseLastJsonObject<{ sheets?: unknown; pictures?: unknown }>(lookStdout);
  if (parsed) {
    const candidates = [
      ...(Array.isArray(parsed.sheets) ? parsed.sheets : []),
      ...(Array.isArray(parsed.pictures) ? parsed.pictures : []),
    ];
    for (const item of candidates) {
      const rawPath =
        typeof item === 'string'
          ? item
          : item && typeof item === 'object' && typeof (item as { file?: unknown }).file === 'string'
            ? (item as { file: string }).file
            : '';
      if (!rawPath.trim()) continue;
      const abs = isAbsolute(rawPath) ? resolve(rawPath) : resolve(absWorkDir, rawPath);
      if (existsSync(abs) && statSync(abs).isFile() && statSync(abs).size > 0) {
        const rel = relative(absWorkDir, abs).replace(/\\/g, '/');
        if (rel && !rel.startsWith('..') && !isAbsolute(rel)) return rel;
      }
    }
  }

  const reviewDirAbs = join(workDir, reviewDirRel);
  if (existsSync(reviewDirAbs)) {
    const fallbackFile = readdirSync(reviewDirAbs)
      .sort()
      .find((f) => /\.(jpg|jpeg|png|webp)$/i.test(f));
    if (fallbackFile) {
      const abs = join(reviewDirAbs, fallbackFile);
      if (statSync(abs).isFile() && statSync(abs).size > 0) {
        return `${reviewDirRel}/${fallbackFile}`;
      }
    }
  }
  return undefined;
}

export function validateTemplateForPlan(plan: JobPlan, workDir: string): RawTemplateJson | null {
  const template = readOptionalJson<RawTemplateJson>(join(workDir, 'template/template.json'));
  checkReferenceTiming(plan, template);
  if (plan.editTrack) {
    const fps = safeFpsFromProbe(template?.canvas?.fps);
    const totalFrames = template?.frames ?? Math.round(plan.referenceDurationSec * fps);
    if (
      typeof plan.editTrack.fps === 'number' &&
      Number.isFinite(plan.editTrack.fps) &&
      plan.editTrack.fps > 0 &&
      typeof template?.canvas?.fps === 'number' &&
      Number.isFinite(template.canvas.fps) &&
      template.canvas.fps > 0 &&
      plan.editTrack.fps > template.canvas.fps + 1e-3
    ) {
      throw new Error(
        `原片轨迹帧率 (${plan.editTrack.fps} fps) 高于模板帧率 (${template.canvas.fps} fps)，已中止付费生成。请返回第 1 步重新拆解。`,
      );
    }
    const mappedFrames = new Set<number>();
    for (const pt of plan.editTrack.points) {
      const idx = Math.round(pt.t * fps);
      if (idx < 0 || idx >= totalFrames || mappedFrames.has(idx)) {
        throw new Error(
          `原片轨迹采样点与模板帧率 (${fps} fps) 存在帧索引冲突或越界，已中止付费生成。请返回第 1 步重新拆解。`,
        );
      }
      mappedFrames.add(idx);
    }
    if (!hasEditablePixels(plan.editTrack, fps, totalFrames)) {
      throw new Error('成片没有可编辑区域，目标可能被其他主体完全遮挡。请重新框选。');
    }
  }
  if (Array.isArray(template?.shots) && plan.shotCount !== template.shots.length) {
    throw new Error(
      `计划分镜数量 (${plan.shotCount}) 与模板分镜数量 (${template.shots.length}) 不一致，已中止付费生成。请重新拆解并确认计划。`,
    );
  }
  const beats = plan.beats;
  // Template fill treats an absent caption band as zero slots. Legacy plans may have no template metadata.
  const templateBeats = Array.isArray(template?.captions) ? template.captions : template?.captions?.beats;
  const capacity = Array.isArray(templateBeats) ? templateBeats.length : Array.isArray(template?.shots) ? 0 : null;
  if (capacity !== null && beats.length > capacity) {
    throw new Error(
      `字幕条数 (${beats.length}) 超过模板节拍上限 (${capacity})，已中止付费生成。请精简或重新拆解后再重试。`,
    );
  }

  const slots = readOptionalJson<RawSlotsJson>(join(workDir, 'template/slots.json'));
  const defaultCap = slots?.captions?.capacity;
  const slotLines = Array.isArray(slots?.captions?.lines) ? slots.captions.lines : [];

  const violations: string[] = [];
  for (let i = 0; i < beats.length; i++) {
    const beat = beats[i]!;
    const rawText = beat.newText.trim();
    if (!rawText) continue;
    const visibleText = unmarkCaptionText(rawText);
    const charCount = Array.from(visibleText).length;

    const slotLine = slotLines[i];
    const cap = slotLine?.max ?? defaultCap;
    const hasDualCap =
      cap !== undefined &&
      typeof cap.cjk === 'number' &&
      Number.isFinite(cap.cjk) &&
      cap.cjk > 0 &&
      typeof cap.latin === 'number' &&
      Number.isFinite(cap.latin) &&
      cap.latin > 0;

    if (hasDualCap) {
      const usage = captionUsageOf(visibleText, { cjk: cap.cjk!, latin: cap.latin! });
      if (usage > 1 + 1e-9) {
        const pct = Math.round(usage * 100);
        violations.push(
          `第 ${beat.index + 1} 条 (beat ${beat.index}) 占用容量 ${pct}%（中文上限 ${Math.floor(cap.cjk!)} / 拉丁上限 ${Math.floor(cap.latin!)}）`,
        );
      }
      continue;
    }

    const limit =
      (typeof slotLine?.maxChars === 'number' && Number.isFinite(slotLine.maxChars) && slotLine.maxChars > 0
        ? Math.floor(slotLine.maxChars)
        : undefined) ??
      resolveMaxCharsFromCap(cap, visibleText) ??
      (typeof beat.maxChars === 'number' && Number.isFinite(beat.maxChars) && beat.maxChars > 0
        ? Math.floor(beat.maxChars)
        : undefined);

    if (limit !== undefined && charCount > limit) {
      violations.push(`第 ${beat.index + 1} 条 (beat ${beat.index}) 当前 ${charCount} 字，超过上限 ${limit} 字`);
    }
  }

  if (violations.length > 0) {
    throw new Error(`字幕文案超出模板容量上限，已中止付费生成：${violations.join('；')}。请先精简文案后再重试。`);
  }
  return template;
}
