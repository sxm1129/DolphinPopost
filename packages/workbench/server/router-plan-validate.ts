import { randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import type { ReplicationRecipe } from '../shared/recipe.ts';
import {
  EDIT_TARGETS,
  MAX_PLANNED_CLIPS,
  type EditTarget,
  type JobPlan,
  type JobRecord,
  type PlannedShot,
  type ScriptBeat,
  type VoiceMode,
} from '../shared/types.ts';
import { resolveInside } from './router-files.ts';
import { HttpError, isPlainObject, SAFE_LANGUAGE_RE } from './router-http.ts';
import { resolveEditTargetAssets, validEditDuration, validHybridEditDuration } from './source-edit.ts';
import { MAX_SINGLE_CLIP_SEC, MAX_TOTAL_DURATION_SEC, validateStoryboardConstraints } from './storyboard.ts';

export const MAX_ANCHOR_PROMPT_LEN = 2000;
export const MAX_SHOT_COUNT = 100;
export const MAX_PLAN_BEATS = 200;
export const MAX_PLAN_SHOTS = MAX_PLANNED_CLIPS;
export const MAX_BEAT_TEXT_LEN = 1000;
export const MAX_BEAT_CAPACITY = 10_000;
export const MAX_PLAN_META_STR_LEN = 128;
export const MAX_ASPECT_LEN = 32;
export const MAX_REWRITE_WARNING_LEN = 1000;
export const MAX_CANVAS_DIM = 8192;
export const MAX_PLAN_DURATION_SEC = 86_400;

export function parseEditTarget(value: unknown, editing: boolean): EditTarget {
  if (value === undefined) return 'auto';
  if (!editing || !EDIT_TARGETS.includes(value as EditTarget)) {
    throw new HttpError(400, '请在原视频编辑模式选择有效的替换对象。');
  }
  return value as EditTarget;
}

export function validateEditSettings(
  voice: VoiceMode,
  duration?: number,
  recipe?: ReplicationRecipe | null,
  options?: { allowHybridDuration?: boolean },
): void {
  const allowVoiceReplace = Boolean(recipe && recipe.audioMix.mode !== 'keep_original');
  if (voice !== 'native_host' && !allowVoiceReplace) throw new HttpError(400, '原视频编辑不支持克隆旁白。');
  if (duration !== undefined) {
    const ok = options?.allowHybridDuration ? validHybridEditDuration(duration) : validEditDuration(duration);
    if (!ok) {
      throw new HttpError(400, options?.allowHybridDuration ? '原视频编辑需要裁切为 4–60 秒。' : '原视频编辑需要裁切为 4–15 秒。');
    }
  }
}

export function hasEditInput(job: JobRecord, role: 'ref_video' | 'ref_clip' | 'person_image'): boolean {
  const fileExistsNonEmpty = (asset?: { relPath: string }) => {
    const path = asset && resolveInside(job.workDir, asset.relPath);
    const stat = path && lstatSync(path, { throwIfNoEntry: false });
    return Boolean(stat && stat.isFile() && stat.size > 0);
  };
  if (role === 'person_image') {
    const targets = resolveEditTargetAssets(job);
    if (targets.length === 0 || !targets.every(fileExistsNonEmpty)) return false;
    if (job.recipe && job.recipe.layers.length > 1) {
      const byId = new Map((job.assets ?? []).map((a) => [a.id, a]));
      for (const layer of job.recipe.layers) {
        const hasLayerFile = layer.refAssetIds.some((id) => fileExistsNonEmpty(byId.get(id)));
        if (!hasLayerFile) return false;
      }
    }
    return true;
  }
  const asset = job.assets?.find(a => a.role === role);
  return fileExistsNonEmpty(asset);
}

export function validateSourceEditPlan(raw: unknown, saved: JobPlan | null, recipe?: ReplicationRecipe | null): JobPlan {
  const allowVoiceReplace = Boolean(recipe && recipe.audioMix.mode !== 'keep_original');
  const shot = saved?.shots[0];
  if (!saved?.planVersion || !saved.editInputKey || !/^[a-f0-9]{64}$/.test(saved.editInputKey) ||
      saved.referenceShots || saved.hasSplitScreen || (!allowVoiceReplace && saved.beats.length) || saved.shots.length !== 1 ||
      shot?.id !== 'source-edit' || shot.kind !== 'host_talk' || shot.seconds !== Math.ceil(saved.referenceDurationSec)) {
    throw new HttpError(409, '请先重新分析原视频和目标图。');
  }
  if (!isPlainObject(raw) || !Array.isArray(raw.shots) || !isPlainObject(raw.shots[0])) {
    throw new HttpError(400, '请提供完整的原视频编辑计划。');
  }
  const prompt = raw.shots[0].prompt;
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > MAX_ANCHOR_PROMPT_LEN) {
    throw new HttpError(400, `请输入 1–${MAX_ANCHOR_PROMPT_LEN} 字的原视频编辑指令。`);
  }
  if (saved.layerStrategyResolved === 'layered_mux' && prompt !== shot.prompt) {
    throw new HttpError(409, '独立分层合成使用各图层的替换说明，请返回步骤①修改后重新分析。');
  }
  // Only the prompt comes from the client. The input binding and measured timeline belong to the analysis.
  const updated = { ...saved, shots: [{ ...shot, prompt }] };
  if (!isDeepStrictEqual({ editInputKey: saved.editInputKey, ...raw }, updated)) {
    throw new HttpError(409, '原视频编辑只允许修改编辑指令，请刷新后重新核对。');
  }
  if (prompt !== shot.prompt) updated.planVersion = randomUUID();
  return updated;
}

export function validateOptionalBoundedString(value: unknown, field: string, maxLen: number): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new HttpError(400, `${field} must be a string`);
  }
  if (value.length > maxLen) {
    throw new HttpError(400, `${field} exceeds maximum length of ${maxLen} characters`);
  }
  return value;
}

export function validateJobPlan(raw: unknown, fallbackPlan?: JobPlan | null): JobPlan {
  if (!isPlainObject(raw)) {
    throw new HttpError(400, 'plan must be a JSON object');
  }
  if (typeof raw.anchorPrompt !== 'string') {
    throw new HttpError(400, 'plan.anchorPrompt must be a string');
  }
  if (raw.anchorPrompt.length > MAX_ANCHOR_PROMPT_LEN) {
    throw new HttpError(400, `plan.anchorPrompt exceeds maximum length of ${MAX_ANCHOR_PROMPT_LEN} characters`);
  }
  if (!Array.isArray(raw.beats)) {
    throw new HttpError(400, 'plan.beats must be an array');
  }
  if (raw.beats.length > MAX_PLAN_BEATS) {
    throw new HttpError(400, `plan.beats exceeds maximum count of ${MAX_PLAN_BEATS}`);
  }
  if (!Array.isArray(raw.shots)) {
    throw new HttpError(400, 'plan.shots must be an array');
  }
  if (raw.editInputKey !== undefined) {
    throw new HttpError(409, '已切换到普通复刻，请重新分析。');
  }
  if (raw.shots.length > MAX_PLAN_SHOTS) {
    throw new HttpError(400, `plan.shots exceeds maximum count of ${MAX_PLAN_SHOTS}`);
  }

  let prevBeatIndex = -1;
  const beats: ScriptBeat[] = raw.beats.map((item, idx) => {
    if (!isPlainObject(item)) {
      throw new HttpError(400, `plan.beats[${idx}] must be an object`);
    }
    if (typeof item.index !== 'number' || !Number.isSafeInteger(item.index) || item.index < 0) {
      throw new HttpError(400, `plan.beats[${idx}].index must be a non-negative safe integer`);
    }
    if (idx > 0 && item.index <= prevBeatIndex) {
      throw new HttpError(400, `plan.beats[${idx}].index must be unique and strictly increasing`);
    }
    prevBeatIndex = item.index;
    if (typeof item.startSec !== 'number' || !Number.isFinite(item.startSec) || item.startSec < 0) {
      throw new HttpError(400, `plan.beats[${idx}].startSec must be a non-negative finite number`);
    }
    if (typeof item.endSec !== 'number' || !Number.isFinite(item.endSec) || item.endSec < item.startSec) {
      throw new HttpError(400, `plan.beats[${idx}].endSec must be a finite number >= startSec`);
    }
    if (typeof item.originalText !== 'string') {
      throw new HttpError(400, `plan.beats[${idx}].originalText must be a string`);
    }
    if (typeof item.newText !== 'string') {
      throw new HttpError(400, `plan.beats[${idx}].newText must be a string`);
    }
    if (item.originalText.length > MAX_BEAT_TEXT_LEN || item.newText.length > MAX_BEAT_TEXT_LEN) {
      throw new HttpError(400, `plan.beats[${idx}] text exceeds maximum length of ${MAX_BEAT_TEXT_LEN} characters`);
    }
    const beat: ScriptBeat & Record<string, unknown> = {
      index: item.index,
      startSec: item.startSec,
      endSec: item.endSec,
      originalText: item.originalText,
      newText: item.newText,
    };
    if (typeof item.shown === 'boolean') {
      beat.shown = item.shown;
    }
    if (typeof item.speech === 'string') {
      if (item.speech.length > MAX_BEAT_TEXT_LEN) {
        throw new HttpError(400, `plan.beats[${idx}].speech exceeds maximum length of ${MAX_BEAT_TEXT_LEN} characters`);
      }
      beat.speech = item.speech;
    }
    for (const capKey of ['maxChars', 'maxCjk', 'maxLatin'] as const) {
      if (item[capKey] !== undefined) {
        const capVal = item[capKey];
        if (
          typeof capVal !== 'number' ||
          !Number.isSafeInteger(capVal) ||
          capVal <= 0 ||
          capVal > MAX_BEAT_CAPACITY
        ) {
          throw new HttpError(400, `plan.beats[${idx}].${capKey} must be an integer between 1 and ${MAX_BEAT_CAPACITY}`);
        }
        beat[capKey] = capVal;
      }
    }
    return beat;
  });

  const shots: PlannedShot[] = raw.shots.map((item, idx) => {
    if (!isPlainObject(item)) {
      throw new HttpError(400, `plan.shots[${idx}] must be an object`);
    }
    if (typeof item.id !== 'string' || !item.id.trim()) {
      throw new HttpError(400, `plan.shots[${idx}].id must be a non-empty string`);
    }
    const shotId = item.id.trim();
    if (shotId === 'source-edit') throw new HttpError(409, '已切换到普通复刻，请重新分析。');
    if (shotId.length > MAX_PLAN_META_STR_LEN) {
      throw new HttpError(400, `plan.shots[${idx}].id exceeds maximum length of ${MAX_PLAN_META_STR_LEN} characters`);
    }
    if (item.kind !== 'host_talk' && item.kind !== 'broll' && item.kind !== 'split_screen') {
      throw new HttpError(400, `plan.shots[${idx}].kind must be host_talk, broll, or split_screen`);
    }
    if (
      typeof item.seconds !== 'number' ||
      !Number.isFinite(item.seconds) ||
      item.seconds <= 0 ||
      item.seconds > MAX_SINGLE_CLIP_SEC
    ) {
      throw new HttpError(
        400,
        `plan.shots[${idx}].seconds must be a positive finite number <= ${MAX_SINGLE_CLIP_SEC}`,
      );
    }
    if (typeof item.aspect !== 'string' || !item.aspect.trim()) {
      throw new HttpError(400, `plan.shots[${idx}].aspect must be a non-empty string`);
    }
    const shotAspect = item.aspect.trim();
    if (shotAspect.length > MAX_ASPECT_LEN) {
      throw new HttpError(400, `plan.shots[${idx}].aspect exceeds maximum length of ${MAX_ASPECT_LEN} characters`);
    }
    if (typeof item.prompt !== 'string') {
      throw new HttpError(400, `plan.shots[${idx}].prompt must be a string`);
    }
    if (item.prompt.length > MAX_ANCHOR_PROMPT_LEN) {
      throw new HttpError(
        400,
        `plan.shots[${idx}].prompt exceeds maximum length of ${MAX_ANCHOR_PROMPT_LEN} characters`,
      );
    }
    const shot: PlannedShot = {
      id: shotId,
      kind: item.kind,
      seconds: item.seconds,
      aspect: shotAspect,
      prompt: item.prompt,
    };
    if (item.splitStartSec !== undefined) {
      if (
        typeof item.splitStartSec !== 'number' ||
        !Number.isFinite(item.splitStartSec) ||
        item.splitStartSec < 0 ||
        item.splitStartSec > MAX_PLAN_DURATION_SEC
      ) {
        throw new HttpError(
          400,
          `plan.shots[${idx}].splitStartSec must be a finite number between 0 and ${MAX_PLAN_DURATION_SEC}`,
        );
      }
      shot.splitStartSec = item.splitStartSec;
    }
    if (item.splitEndSec !== undefined) {
      if (
        typeof item.splitEndSec !== 'number' ||
        !Number.isFinite(item.splitEndSec) ||
        item.splitEndSec <= 0 ||
        item.splitEndSec > MAX_PLAN_DURATION_SEC
      ) {
        throw new HttpError(
          400,
          `plan.shots[${idx}].splitEndSec must be a finite number in (0, ${MAX_PLAN_DURATION_SEC}]`,
        );
      }
      shot.splitEndSec = item.splitEndSec;
    }
    if (
      shot.splitStartSec !== undefined &&
      shot.splitEndSec !== undefined &&
      shot.splitEndSec <= shot.splitStartSec
    ) {
      throw new HttpError(400, `plan.shots[${idx}].splitEndSec must be > splitStartSec`);
    }
    if (item.mode !== undefined) {
      if (item.mode !== 'overlay' && item.mode !== 'split_screen' && item.mode !== 'cutaway') {
        throw new HttpError(400, `plan.shots[${idx}].mode must be overlay, split_screen, or cutaway`);
      }
      shot.mode = item.mode;
    }
    if (item.sourceClipId !== undefined) {
      if (typeof item.sourceClipId !== 'string' || item.sourceClipId.length > MAX_PLAN_META_STR_LEN) {
        throw new HttpError(400, `plan.shots[${idx}].sourceClipId must be a string <= ${MAX_PLAN_META_STR_LEN} characters`);
      }
      shot.sourceClipId = item.sourceClipId;
    }
    for (const idxKey of ['segmentIndex', 'beatStartIndex', 'beatEndIndex'] as const) {
      if (item[idxKey] !== undefined) {
        const val = item[idxKey];
        if (typeof val !== 'number' || !Number.isSafeInteger(val) || val < 0 || val > MAX_SHOT_COUNT * 10) {
          throw new HttpError(400, `plan.shots[${idx}].${idxKey} must be a non-negative integer`);
        }
        shot[idxKey] = val;
      }
    }
    for (const tKey of ['timelineStartSec', 'timelineEndSec'] as const) {
      if (item[tKey] !== undefined) {
        const val = item[tKey];
        if (typeof val !== 'number' || !Number.isFinite(val) || val < 0 || val > MAX_TOTAL_DURATION_SEC) {
          throw new HttpError(400, `plan.shots[${idx}].${tKey} must be a finite number between 0 and ${MAX_TOTAL_DURATION_SEC}`);
        }
        shot[tKey] = val;
      }
    }
    if (
      shot.timelineStartSec !== undefined &&
      shot.timelineEndSec !== undefined &&
      shot.timelineEndSec <= shot.timelineStartSec
    ) {
      throw new HttpError(400, `plan.shots[${idx}].timelineEndSec must be > timelineStartSec`);
    }
    if (
      shot.timelineStartSec !== undefined &&
      shot.timelineEndSec !== undefined &&
      shot.timelineEndSec - shot.timelineStartSec > MAX_SINGLE_CLIP_SEC + 0.5
    ) {
      throw new HttpError(400, `plan.shots[${idx}] timeline span must be <= ${MAX_SINGLE_CLIP_SEC + 0.5}s`);
    }
    if (
      shot.beatStartIndex !== undefined &&
      shot.beatEndIndex !== undefined &&
      shot.beatEndIndex < shot.beatStartIndex
    ) {
      throw new HttpError(400, `plan.shots[${idx}].beatEndIndex must be >= beatStartIndex`);
    }
    return shot;
  });

  if (
    raw.referenceDurationSec !== undefined &&
    (typeof raw.referenceDurationSec !== 'number' ||
      !Number.isFinite(raw.referenceDurationSec) ||
      raw.referenceDurationSec < 0 ||
      raw.referenceDurationSec > MAX_PLAN_DURATION_SEC)
  ) {
    throw new HttpError(400, `plan.referenceDurationSec must be a finite number between 0 and ${MAX_PLAN_DURATION_SEC}`);
  }
  if (
    raw.shotCount !== undefined &&
    (typeof raw.shotCount !== 'number' ||
      !Number.isSafeInteger(raw.shotCount) ||
      raw.shotCount < 1 ||
      raw.shotCount > MAX_SHOT_COUNT)
  ) {
    throw new HttpError(400, `plan.shotCount must be an integer between 1 and ${MAX_SHOT_COUNT}`);
  }
  if (raw.hasSplitScreen !== undefined && typeof raw.hasSplitScreen !== 'boolean') {
    throw new HttpError(400, 'plan.hasSplitScreen must be a boolean');
  }
  if (
    raw.splitStartSec !== undefined &&
    (typeof raw.splitStartSec !== 'number' ||
      !Number.isFinite(raw.splitStartSec) ||
      raw.splitStartSec < 0 ||
      raw.splitStartSec > MAX_PLAN_DURATION_SEC)
  ) {
    throw new HttpError(400, `plan.splitStartSec must be a finite number between 0 and ${MAX_PLAN_DURATION_SEC}`);
  }
  if (
    raw.splitEndSec !== undefined &&
    (typeof raw.splitEndSec !== 'number' ||
      !Number.isFinite(raw.splitEndSec) ||
      raw.splitEndSec <= 0 ||
      raw.splitEndSec > MAX_PLAN_DURATION_SEC)
  ) {
    throw new HttpError(400, `plan.splitEndSec must be a finite number in (0, ${MAX_PLAN_DURATION_SEC}]`);
  }
  if (
    typeof raw.splitStartSec === 'number' &&
    typeof raw.splitEndSec === 'number' &&
    raw.splitEndSec <= raw.splitStartSec
  ) {
    throw new HttpError(400, 'plan.splitEndSec must be > splitStartSec');
  }
  const planSplitStart = typeof raw.splitStartSec === 'number' ? raw.splitStartSec : undefined;
  const planSplitEnd = typeof raw.splitEndSec === 'number' ? raw.splitEndSec : undefined;
  for (let idx = 0; idx < shots.length; idx++) {
    const shot = shots[idx]!;
    if (shot.kind !== 'broll' && shot.kind !== 'split_screen') continue;
    const effectiveStart = shot.splitStartSec ?? planSplitStart;
    const effectiveEnd = shot.splitEndSec ?? planSplitEnd;
    if (effectiveStart !== undefined || effectiveEnd !== undefined) {
      const resolvedStart = effectiveStart ?? 1.5;
      const resolvedEnd = effectiveEnd ?? 5.2;
      if (resolvedEnd <= resolvedStart) {
        throw new HttpError(
          400,
          `plan.shots[${idx}] effective split window is invalid (splitEndSec ${resolvedEnd} must be > splitStartSec ${resolvedStart})`,
        );
      }
    }
  }
  for (const dimKey of ['canvasWidth', 'canvasHeight'] as const) {
    if (raw[dimKey] !== undefined) {
      const dim = raw[dimKey];
      if (typeof dim !== 'number' || !Number.isSafeInteger(dim) || dim < 2 || dim > MAX_CANVAS_DIM) {
        throw new HttpError(400, `plan.${dimKey} must be an integer between 2 and ${MAX_CANVAS_DIM}`);
      }
    }
  }
  if (raw.maxClipSec !== undefined) {
    const clipSec = raw.maxClipSec;
    if (typeof clipSec !== 'number' || !Number.isFinite(clipSec) || clipSec <= 0 || clipSec > MAX_SINGLE_CLIP_SEC) {
      throw new HttpError(400, `plan.maxClipSec must be a positive finite number <= ${MAX_SINGLE_CLIP_SEC}`);
    }
  }
  if (typeof raw.planVersion === 'string' && raw.planVersion.length > MAX_PLAN_META_STR_LEN) {
    throw new HttpError(400, `plan.planVersion exceeds maximum length of ${MAX_PLAN_META_STR_LEN} characters`);
  }
  if (typeof raw.aspect === 'string' && raw.aspect.length > MAX_ASPECT_LEN) {
    throw new HttpError(400, `plan.aspect exceeds maximum length of ${MAX_ASPECT_LEN} characters`);
  }
  if (typeof raw.rewriteWarning === 'string' && raw.rewriteWarning.length > MAX_REWRITE_WARNING_LEN) {
    throw new HttpError(400, `plan.rewriteWarning exceeds maximum length of ${MAX_REWRITE_WARNING_LEN} characters`);
  }
  let validatedDetectedLanguage: string | undefined;
  if (typeof raw.detectedLanguage === 'string') {
    const trimmedLang = raw.detectedLanguage.trim();
    const lowerLang = trimmedLang.toLowerCase();
    if (
      trimmedLang &&
      lowerLang !== 'unknown' &&
      lowerLang !== 'other' &&
      (trimmedLang.length > 24 || !SAFE_LANGUAGE_RE.test(trimmedLang))
    ) {
      throw new HttpError(
        400,
        'plan.detectedLanguage must be a valid BCP-47 tag (<= 24 chars), unknown, other, or empty',
      );
    }
    validatedDetectedLanguage = trimmedLang;
  }

  const plan: JobPlan & Record<string, unknown> = {
    referenceDurationSec:
      typeof raw.referenceDurationSec === 'number'
        ? raw.referenceDurationSec
        : fallbackPlan?.referenceDurationSec ?? 0,
    shotCount: typeof raw.shotCount === 'number' ? raw.shotCount : fallbackPlan?.shotCount ?? shots.length,
    hasSplitScreen:
      typeof raw.hasSplitScreen === 'boolean' ? raw.hasSplitScreen : fallbackPlan?.hasSplitScreen ?? false,
    anchorPrompt: raw.anchorPrompt,
    beats,
    shots,
  };

  if (typeof raw.splitStartSec === 'number') {
    plan.splitStartSec = raw.splitStartSec;
  }
  if (typeof raw.splitEndSec === 'number') {
    plan.splitEndSec = raw.splitEndSec;
  }
  // Preserve optional extended plan metadata fields (added by pipeline-eng)
  for (const strKey of ['planVersion', 'aspect', 'rewriteWarning'] as const) {
    if (typeof raw[strKey] === 'string') {
      plan[strKey] = raw[strKey];
    }
  }
  if (validatedDetectedLanguage !== undefined) {
    plan.detectedLanguage = validatedDetectedLanguage;
  }
  for (const boolKey of ['partialRewrite', 'captionShowAll'] as const) {
    if (typeof raw[boolKey] === 'boolean') {
      plan[boolKey] = raw[boolKey];
    }
  }
  for (const numKey of ['canvasWidth', 'canvasHeight', 'maxClipSec'] as const) {
    if (typeof raw[numKey] === 'number') {
      plan[numKey] = raw[numKey];
    }
  }

  // Persist the server's measured boundaries. A client can edit the prompts but cannot
  // opt an old plan into the higher request count or substitute a different timeline.
  if (!fallbackPlan && (plan.planVersion || raw.referenceShots !== undefined)) {
    throw new HttpError(409, '原计划已失效，请重新分析。');
  }
  if (fallbackPlan?.referenceShots) {
    if (plan.planVersion !== fallbackPlan.planVersion || plan.shotCount !== fallbackPlan.shotCount ||
        plan.referenceDurationSec !== fallbackPlan.referenceDurationSec) {
      throw new HttpError(409, '逐镜计划版本或时间轴已变化，请刷新后再核对。');
    }
    plan.referenceShots = fallbackPlan.referenceShots;
  }
  if (fallbackPlan?.mappingWarning) plan.mappingWarning = fallbackPlan.mappingWarning;
  if (fallbackPlan?.measuredSingleShot) plan.measuredSingleShot = true;
  const constraintCheck = validateStoryboardConstraints(plan);
  if (!constraintCheck.ok) {
    throw new HttpError(400, constraintCheck.error);
  }

  return plan;
}
