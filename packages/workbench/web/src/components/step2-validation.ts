import {
  MAX_PLANNED_CLIPS,
  type AnchorStrategy,
  type JobPlan,
  type ShotQuality,
  type VoiceMode,
  type WorkbenchPublicConfig,
} from '../../../shared/types.ts';
import { isHybridWindowJob, resolveHybridShotSpans } from '../../../shared/hybrid-plan.ts';
import { isSourceDub, requiresNarration, type ReplicationRecipe } from '../../../shared/recipe.ts';
import type { BeatWithMeta, PlanWithMeta } from '../api.ts';
import { isActiveClip } from './ClipReview.tsx';

export const MAX_ANCHOR_PROMPT_LEN = 2000;
export const MAX_TOTAL_DURATION_SEC = 60;
export const MAX_HOST_SEGMENTS = 6;
export const MAX_BROLL_CLIPS = 5;

const WIDE_CHAR_RE =
  /[\u{1100}-\u{115f}\u{2e80}-\u{303f}\u{3040}-\u{30ff}\u{3100}-\u{9fff}\u{ac00}-\u{d7af}\u{f900}-\u{faff}\u{fe30}-\u{fe4f}\u{ff00}-\u{ff60}\u{ffe0}-\u{ffe6}\u{1f300}-\u{1faff}\u{20000}-\u{3134f}]/u;

function findPairedStarRuns(chars: string[]): [number, number][] {
  const runs: [number, number][] = [];
  chars.forEach((c, i) => {
    if (c !== '*') return;
    const last = runs[runs.length - 1];
    if (last && last[1] === i) last[1] = i + 1;
    else runs.push([i, i + 1]);
  });
  return runs.slice(0, runs.length - (runs.length % 2));
}

function unmarkCaptionText(line: string): string {
  const chars = Array.from(line.trim());
  const paired = findPairedStarRuns(chars);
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

export function extractCaptionHighlightChips(line: string): string[] {
  const chars = Array.from(line.trim());
  const paired = findPairedStarRuns(chars);
  const chips: string[] = [];
  for (let k = 0; k < paired.length; k += 2) {
    const open = paired[k]!;
    const close = paired[k + 1]!;
    const phrase = chars.slice(open[1], close[0]).join('').trim();
    if (phrase) chips.push(phrase);
  }
  return chips;
}

export function getBeatCapacityStatus(beat: BeatWithMeta): { charCount: number; isOver: boolean; summary: string } {
  const visible = unmarkCaptionText(beat.newText);
  const chars = Array.from(visible);
  const charCount = chars.length;

  const hasDual =
    typeof beat.maxCjk === 'number' &&
    beat.maxCjk > 0 &&
    typeof beat.maxLatin === 'number' &&
    beat.maxLatin > 0;

  if (hasDual) {
    let wide = 0;
    for (const ch of chars) {
      if (WIDE_CHAR_RE.test(ch)) wide += 1;
    }
    const narrow = charCount - wide;
    const usage = (wide ? wide / beat.maxCjk! : 0) + (narrow ? narrow / beat.maxLatin! : 0);
    const pct = Math.round(usage * 100);
    const isOver = charCount > 0 && usage > 1 + 1e-9;
    return {
      charCount,
      isOver,
      summary: `${charCount} 字 · 占宽 ${pct}%（中文上限 ${beat.maxCjk} / 拉丁上限 ${beat.maxLatin}${isOver ? '，已超容' : ''}）`,
    };
  }

  const hasMax = typeof beat.maxChars === 'number' && beat.maxChars > 0;
  const isOver = hasMax && charCount > (beat.maxChars as number);
  return {
    charCount,
    isOver,
    summary: hasMax
      ? `${charCount} / ${beat.maxChars} 字${isOver ? `（超出 ${charCount - (beat.maxChars as number)} 字）` : ''}`
      : `${charCount} 字`,
  };
}

export interface ConfirmBlockersInput {
  hasPersonImage: boolean;
  hasRefClip?: boolean;
  hasAnchorAsset: boolean;
  anchorStrategy: AnchorStrategy;
  savedAnchorStrategy?: AnchorStrategy;
  recipe?: ReplicationRecipe | null;
  voiceMode: VoiceMode;
  hasRefAudio: boolean;
  plan: PlanWithMeta;
  rewriteWarningAcked: boolean;
  config?: WorkbenchPublicConfig | null;
  videoModel: string;
  fallbackVideoModel?: string;
  ttsModel: string;
  studioModifiedAt?: string | null;
  anchorPromptStale?: boolean;
}

export function requiresMultiShotCostConfirm(plan: JobPlan): boolean {
  return plan.shots.some((s) => s.kind === 'host_talk' || isActiveClip(plan, s));
}

export function computeSecondaryShotDuration(startSec: number, endSec: number, maxClipSec = 15): number {
  return Math.max(4, Math.min(maxClipSec, Math.ceil(Math.max(0.5, endSec - startSec)) + 1));
}

export function validateSecondaryWindows(plan: JobPlan): string[] {
  const errs: string[] = [];
  const maxClipSec = plan.maxClipSec ?? 15;
  const hostTotal = plan.shots
    .filter((s) => s.kind === 'host_talk')
    .reduce((acc, s) => acc + (Number.isFinite(s.seconds) && s.seconds > 0 ? s.seconds : 0), 0);
  const timelineLimit = plan.referenceShots?.length ? plan.referenceDurationSec : Math.max(
    hostTotal,
    Number.isFinite(plan.referenceDurationSec) && plan.referenceDurationSec > 0 ? plan.referenceDurationSec : 0,
  );
  const activeSecondary = plan.shots.filter(
    (s) =>
      (s.kind === 'broll' || s.kind === 'split_screen') &&
      (plan.hasSplitScreen || s.kind === 'split_screen' || s.mode !== undefined),
  );
  if (activeSecondary.length > MAX_BROLL_CLIPS) {
    errs.push(`副轨 B-roll / 分屏 / 切镜数量 (${activeSecondary.length}) 超过上限 (${MAX_BROLL_CLIPS})`);
  }
  const windows: Array<{ id: string; start: number; end: number }> = [];
  for (const s of activeSecondary) {
    const start = s.splitStartSec ?? plan.splitStartSec;
    const end = s.splitEndSec ?? plan.splitEndSec;
    if (start !== undefined || end !== undefined) {
      const rs = start ?? 1.5;
      const re = end ?? 5.2;
      if (!Number.isFinite(rs) || !Number.isFinite(re) || re <= rs) {
        errs.push(`分镜 ${s.id} 时间窗非法（结束时间必须大于开始时间）`);
        continue;
      }
      if (re - rs > maxClipSec) {
        errs.push(`分镜 ${s.id} 时间窗跨度 ${(re - rs).toFixed(1)}s 超过单段上限 (${maxClipSec}s)`);
        continue;
      }
      if (rs < 0 || re > timelineLimit + 0.5) {
        errs.push(`分镜 ${s.id} 时间窗 (${rs.toFixed(1)}-${re.toFixed(1)}s) 超出总时长 ${timelineLimit.toFixed(1)}s`);
        continue;
      }
      windows.push({ id: s.id, start: rs, end: re });
    }
  }
  windows.sort((a, b) => a.start - b.start || a.end - b.end);
  for (let i = 1; i < windows.length; i++) {
    const prev = windows[i - 1]!;
    const curr = windows[i]!;
    if (curr.start < prev.end - 1e-6) {
      errs.push(`副轨时间窗重叠：${prev.id} (${prev.start.toFixed(1)}-${prev.end.toFixed(1)}s) 与 ${curr.id} (${curr.start.toFixed(1)}-${curr.end.toFixed(1)}s)`);
    }
  }
  return errs;
}

export interface ConfirmBlockersResult {
  blockers: string[];
  overLimitBeats: BeatWithMeta[];
  planExceedsMaxClip: boolean;
  missingHostShot: boolean;
  emptyCloneBeats: boolean;
  missingCloneAudio: boolean;
  missingAnchor: boolean;
  anchorPromptStale: boolean;
  requiresStudioOverwriteConfirm: boolean;
}

export function computeConfirmBlockers(input: ConfirmBlockersInput): ConfirmBlockersResult {
  const blockers: string[] = [];
  const sourceEdit = input.anchorStrategy === 'source_edit';
  const dub = isSourceDub(input.anchorStrategy, input.recipe);
  if (requiresNarration(input.anchorStrategy, input.recipe) && input.voiceMode !== 'clone_narration') {
    blockers.push('当前音轨策略需要克隆旁白，请选择克隆旁白并上传参考声音');
  }
  const maxClipSec = input.plan.maxClipSec ?? 15;
  const hostShots = input.plan.shots.filter((s) => s.kind === 'host_talk');
  const hostTotalSec = hostShots.reduce(
    (sum, s) => sum + (Number.isFinite(s.seconds) && s.seconds > 0 ? s.seconds : 0),
    0,
  );
  const hybridSourceEdit = isHybridWindowJob(
    { anchorStrategy: input.anchorStrategy, recipe: input.recipe },
    input.plan,
  );
  const singleShotOver = input.plan.shots.some(
    (s) =>
      !Number.isFinite(s.seconds) ||
      s.seconds <= 0 ||
      s.seconds > (hybridSourceEdit && s.id === 'source-edit' ? MAX_TOTAL_DURATION_SEC : maxClipSec),
  );
  const missingHostShot = hostShots.length === 0;
  const mapped = Boolean(input.plan.referenceShots?.length);
  const planExceedsMaxClip =
    singleShotOver ||
    (mapped
      ? input.plan.shots.length > MAX_PLANNED_CLIPS
      : hostShots.length > MAX_HOST_SEGMENTS || hostTotalSec > MAX_TOTAL_DURATION_SEC) ||
    (Number.isFinite(input.plan.referenceDurationSec) && input.plan.referenceDurationSec > MAX_TOTAL_DURATION_SEC);
  const secondaryWindowErrs = validateSecondaryWindows(input.plan);
  const missingCloneAudio = input.voiceMode === 'clone_narration' && !input.hasRefAudio;
  const emptyCloneBeats =
    input.voiceMode === 'clone_narration' && !input.plan.beats.some((b) => b.newText.trim().length > 0);
  const overLimitBeats = input.plan.beats.filter((b) => getBeatCapacityStatus(b).isOver);
  const switchingFromRawOriginal =
    input.savedAnchorStrategy === 'raw_original' && input.anchorStrategy !== 'raw_original';
  const missingAnchor =
    !sourceEdit && !dub &&
    input.hasPersonImage &&
    input.anchorStrategy !== 'raw_original' &&
    (!input.hasAnchorAsset || switchingFromRawOriginal);
  const anchorPromptStale =
    !sourceEdit && !dub &&
    input.hasPersonImage &&
    input.hasAnchorAsset &&
    !switchingFromRawOriginal &&
    input.anchorStrategy !== 'raw_original' &&
    Boolean(input.anchorPromptStale);

  if (sourceEdit) {
    const shot = hostShots[0];
    const allowVoiceReplace = Boolean(input.recipe && input.recipe.audioMix.mode !== 'keep_original');
    if (!input.hasPersonImage || !input.hasRefClip || !input.plan.editInputKey ||
      !input.plan.planVersion || (input.voiceMode !== 'native_host' && !allowVoiceReplace) ||
      input.plan.shots.length !== 1 || shot?.id !== 'source-edit' ||
      input.plan.referenceShots || input.plan.hasSplitScreen || (!allowVoiceReplace && input.plan.beats.length) ||
      shot.seconds !== Math.ceil(input.plan.referenceDurationSec) ||
      input.plan.referenceDurationSec < 4 ||
      input.plan.referenceDurationSec > (hybridSourceEdit ? MAX_TOTAL_DURATION_SEC : maxClipSec)) {
      blockers.push('请返回步骤①检查原视频与目标图，重新分析后再编辑');
    } else if (!shot.prompt.trim() || shot.prompt.length > MAX_ANCHOR_PROMPT_LEN) {
      blockers.push(`请填写 1–${MAX_ANCHOR_PROMPT_LEN} 字的整段编辑指令`);
    }
  }
  if (missingAnchor) {
    blockers.push('请先生成定妆照，或选择原图直出');
  }
  if (anchorPromptStale) {
    blockers.push('定妆提示词已修改，请先点击「重新生成定妆照」或恢复原提示词');
  }
  if (input.plan.rewriteWarning && !input.rewriteWarningAcked) {
    blockers.push('请先确认已核对脚本和画面');
  }
  if (input.plan.anchorPrompt.length > MAX_ANCHOR_PROMPT_LEN) {
    blockers.push(
      `定妆照提示词超过 ${MAX_ANCHOR_PROMPT_LEN} 字符上限（当前 ${input.plan.anchorPrompt.length}）`,
    );
  }
  if (input.config) {
    const effectiveVideo =
      input.videoModel.trim() ||
      input.config.defaults.video.trim() ||
      input.fallbackVideoModel?.trim() ||
      '';
    const effectiveTts = input.ttsModel.trim() || input.config.defaults.tts.trim();
    if (!input.config.baseUrl.trim() || !input.config.hasApiKey) {
      blockers.push('尚未配置 MaaS Base URL 或 API Key，请先在右上角完成设置');
    }
    if (!dub && !effectiveVideo) {
      blockers.push('尚未配置视频生成模型');
    }
    if (input.voiceMode === 'clone_narration' && !effectiveTts) {
      blockers.push('克隆旁白模式需要先配置声音克隆 / TTS 模型');
    }
  }
  if (missingCloneAudio) {
    blockers.push('克隆旁白模式需先上传参考人声');
  }
  if (hostShots.length === 0) {
    blockers.push('计划中缺少主口播分镜 (host_talk)，请返回第 1 步重新拆解');
  } else if (planExceedsMaxClip) {
    blockers.push(`分镜时长或段数超过上限（单段 ≤ ${maxClipSec}s，最多 ${mapped ? MAX_PLANNED_CLIPS : MAX_HOST_SEGMENTS} 段，成片 ≤ ${MAX_TOTAL_DURATION_SEC}s），请返回第 1 步调整后重新拆解`);
  }
  for (const wErr of secondaryWindowErrs) {
    blockers.push(wErr);
  }
  if (emptyCloneBeats) {
    blockers.push('克隆旁白模式至少需要 1 条非空字幕台词');
  }
  if (overLimitBeats.length > 0) {
    blockers.push(`有 ${overLimitBeats.length} 句文案超出字数上限，请先精简标红句子`);
  }

  return {
    blockers,
    overLimitBeats,
    planExceedsMaxClip,
    missingHostShot,
    emptyCloneBeats,
    missingCloneAudio,
    missingAnchor,
    anchorPromptStale,
    requiresStudioOverwriteConfirm: Boolean(input.studioModifiedAt),
  };
}

export function getPlanFingerprint(plan: PlanWithMeta | null): string {
  if (!plan) return '';
  if (plan.planVersion) return `v:${plan.planVersion}`;
  // Exclude anchorPrompt from fallback fingerprint so regenerateAnchor (which only updates anchorPrompt)
  // never clobbers unsaved local beat edits when planVersion is absent.
  return `json:${JSON.stringify({
    referenceDurationSec: plan.referenceDurationSec,
    shotCount: plan.shotCount,
    hasSplitScreen: plan.hasSplitScreen,
    splitStartSec: plan.splitStartSec ?? null,
    splitEndSec: plan.splitEndSec ?? null,
    canvasWidth: plan.canvasWidth ?? null,
    canvasHeight: plan.canvasHeight ?? null,
    aspect: plan.aspect ?? null,
    maxClipSec: plan.maxClipSec ?? null,
    editTrack: plan.editTrack,
    editInputKey: plan.editInputKey,
    rewriteWarning: plan.rewriteWarning ?? null,
    partialRewrite: plan.partialRewrite ?? null,
    detectedLanguage: plan.detectedLanguage ?? null,
    captionShowAll: plan.captionShowAll ?? null,
    beats: plan.beats.map((b) => [
      b.index,
      b.startSec,
      b.endSec,
      b.originalText,
      b.newText,
      b.shown ?? null,
      b.maxChars ?? null,
      b.maxCjk ?? null,
      b.maxLatin ?? null,
    ]),
    shots: plan.shots.map((s) => [
      s.id,
      s.kind,
      s.seconds,
      s.aspect,
      s.prompt,
      s.splitStartSec ?? null,
      s.splitEndSec ?? null,
      s.mode ?? null,
      s.segmentIndex ?? null,
      s.timelineStartSec ?? null,
      s.timelineEndSec ?? null,
    ]),
  })}`;
}

export function computeEditTrackGaps(plan: Pick<JobPlan, 'editTrack' | 'referenceDurationSec'>): string[] {
  const gaps: string[] = [];
  let missingSince: number | undefined;
  for (const point of plan.editTrack?.points ?? []) {
    if (!point.box) missingSince ??= point.t;
    else if (missingSince !== undefined) {
      gaps.push(missingSince.toFixed(2) + '–' + point.t.toFixed(2) + ' 秒');
      missingSince = undefined;
    }
  }
  if (missingSince !== undefined) {
    gaps.push(missingSince.toFixed(2) + '–' + plan.referenceDurationSec.toFixed(2) + ' 秒');
  }
  return gaps;
}

export interface StrategyMatrixShotItem {
  shotIndex: number;
  fromSec: number;
  toSec: number;
  cue?: string;
  speakingOnCamera?: boolean;
}

export function resolveShotStrategyMatrixShots(
  plan: PlanWithMeta,
  qualityShots: ShotQuality[],
): StrategyMatrixShotItem[] {
  const editShotSpans = plan.editShotSpans ?? [];
  const refShots = plan.referenceShots ?? [];
  const directorScenes = plan.director?.scenes ?? [];
  if (editShotSpans.length > 0) {
    return resolveHybridShotSpans(plan);
  }
  if (refShots.length > 0) {
    return refShots.map((rs, idx) => ({
      shotIndex: idx,
      fromSec: rs.fromSec,
      toSec: rs.toSec,
      cue: rs.cue,
      speakingOnCamera: plan.shots.some((ps) => {
        if (!ps.speakingOnCamera) return false;
        const start = ps.splitStartSec ?? ps.timelineStartSec ?? 0;
        const end = ps.splitEndSec ?? ps.timelineEndSec ?? start + ps.seconds;
        return end > rs.fromSec && start < rs.toSec;
      }),
    }));
  }
  if (plan.shots.length > 1) {
    return plan.shots.map((ps, idx) => {
      const start =
        ps.kind === 'broll' || ps.kind === 'split_screen'
          ? (ps.splitStartSec ?? ps.timelineStartSec ?? 0)
          : (ps.timelineStartSec ?? 0);
      const end =
        ps.kind === 'broll' || ps.kind === 'split_screen'
          ? (ps.splitEndSec ?? ps.timelineEndSec ?? start + ps.seconds)
          : (ps.timelineEndSec ?? start + ps.seconds);
      return {
        shotIndex: idx,
        fromSec: start,
        toSec: end,
        speakingOnCamera: ps.speakingOnCamera,
      };
    });
  }
  if (directorScenes.length > 1) {
    return directorScenes.map((sc, idx) => ({
      shotIndex: idx,
      fromSec: sc.startSec,
      toSec: sc.endSec,
      speakingOnCamera: plan.shots[0]?.speakingOnCamera,
    }));
  }
  if (qualityShots.length > 1) {
    return qualityShots.map((qs, idx) => ({
      shotIndex: idx,
      fromSec: qs.fromSec,
      toSec: qs.toSec,
      speakingOnCamera: plan.shots[0]?.speakingOnCamera,
    }));
  }
  return [];
}
