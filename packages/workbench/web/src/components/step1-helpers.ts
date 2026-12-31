import type { JobRecord, WorkbenchPublicConfig } from '../../../shared/types.ts';
import { EDIT_RESET_WARNING, hasJobDeliverables } from '../hooks/useJobDraft.ts';

export type Step1UploadRole = 'ref_video' | 'person_image' | 'ref_audio';

export const VIDEO_ACCEPT =
  '.mp4,.mov,.webm,.mkv,.m4v,video/mp4,video/quicktime,video/webm,video/x-matroska,video/x-m4v';
export const AUDIO_ACCEPT =
  '.wav,.mp3,.m4a,.ogg,.flac,.aac,audio/wav,audio/mpeg,audio/mp4,audio/ogg,audio/flac,audio/aac';
export const DEFAULT_PREVIEW_TEXT =
  '你好，这是一段声音克隆效果试听文本，用于确认音色和语速是否自然。';

export function isStep1JobLocked(status: JobRecord['status']): boolean {
  return ['queued', 'analyzing', 'generating', 'rendering'].includes(status);
}

export function getStep1PreflightErrors(config?: WorkbenchPublicConfig | null): string[] {
  const preflightErrors: string[] = [];
  if (config) {
    if (!config.tools.cliBuilt) {
      preflightErrors.push('Popost CLI 未构建（请先在仓库根目录执行 npm run build:skill）');
    }
    if (!config.tools.ffmpeg) {
      preflightErrors.push('未检测到 FFmpeg（请安装 FFmpeg 并加入 PATH）');
    }
  }
  return preflightErrors;
}

export function getStep1ActionBusyMessage(busy: {
  uploading: boolean;
  cloning: boolean;
  savingRecipe: boolean;
  switchingMode: boolean;
}): string {
  return busy.uploading
    ? '素材正在上传中，请等待上传完成或先点击「取消上传」后再离开当前步骤'
    : busy.cloning
      ? '正在生成声音克隆试听，请稍后再离开当前步骤'
      : busy.savingRecipe
        ? '正在保存替换方案或字幕设置，请稍后再离开当前步骤'
        : busy.switchingMode
          ? '正在切换编辑模式或保存选区，请稍后再离开当前步骤'
          : '正在启动视频拆解任务，请稍后再离开当前步骤';
}

export function hasNonSinglePortraitRecipe(job: JobRecord): boolean {
  return Boolean(
    job.recipe &&
      (job.recipe.layers.length !== 1 ||
        job.recipe.layers[0]?.kind !== 'person_head' ||
        Boolean(job.recipe.layers[0]?.instruction) ||
        Boolean(job.recipe.layers[0]?.protectNote) ||
        job.assets?.some((a) => a.role === 'layer_ref_image')),
  );
}

export interface Step1TrimBounds {
  maxDur: number;
  isShortVideo: boolean;
  minGap: number;
  startMax: number;
  clampedStart: number;
  endMin: number;
  clampedEnd: number;
  clipSec: number;
}

export function computeStep1TrimBounds(
  job: Pick<JobRecord, 'refVideoDurationSec'>,
  trimStartSec: number,
  trimEndSec: number,
): Step1TrimBounds {
  const maxDur =
    job.refVideoDurationSec && job.refVideoDurationSec > 0 ? job.refVideoDurationSec : 60;
  const isShortVideo =
    job.refVideoDurationSec !== null &&
    job.refVideoDurationSec > 0 &&
    job.refVideoDurationSec < 3;
  const minGap = maxDur >= 3 ? 3 : Math.max(0.5, Number((maxDur / 2).toFixed(1)));
  const startMax = Math.max(0, Number((maxDur - minGap).toFixed(1)));
  const clampedStart = Math.max(0, Math.min(trimStartSec, startMax));
  const endMin = Math.min(maxDur, Number((clampedStart + minGap).toFixed(1)));
  const clampedEnd = Math.max(endMin, Math.min(trimEndSec, maxDur));
  const clipSec = Number(Math.max(0, clampedEnd - clampedStart).toFixed(6));
  return { maxDur, isShortVideo, minGap, startMax, clampedStart, endMin, clampedEnd, clipSec };
}

export function getAssetReplaceConfirmMessage(
  job: JobRecord,
  role: Step1UploadRole,
): string | null {
  const refVideo = job.assets?.find((a) => a.role === 'ref_video');
  const personImage = job.assets?.find((a) => a.role === 'person_image');
  const refAudio = job.assets?.find((a) => a.role === 'ref_audio');
  const hasAnchor = Boolean(job.assets?.some((a) => a.role === 'anchor_image'));
  const hasVoiceTrack = Boolean(job.assets?.some((a) => a.role === 'voice_track'));
  const hasDeliverables = hasJobDeliverables(job);
  const hasExistingPlanOrResult = Boolean(
    job.plan || job.status === 'completed' || job.result?.outputMp4Url || hasDeliverables,
  );
  const hasAudioDeriv = Boolean(
    job.assets?.some((a) => a.role === 'cloned_preview' || a.role === 'voice_track') ||
      job.result?.previewWavUrl ||
      job.result?.clonedWavUrl,
  );

  if (job.anchorStrategy === 'source_edit' && role !== 'ref_audio' && hasExistingPlanOrResult) {
    return (role === 'ref_video' ? '替换原视频' : '更换目标图') + EDIT_RESET_WARNING + '确定继续吗？';
  }
  if (role === 'ref_video' && refVideo && hasExistingPlanOrResult) {
    if (hasDeliverables) {
      return '替换参考视频将清空当前的拆解结果、脚本方案、预估费用、定妆照，并永久删除 final.mp4、project/.studio/exports 与 project/out.mp4（含整个 project/ 工程目录与 Studio 精修导出），任务状态将回退至草稿，需重新执行拆解。确定继续替换吗？';
    }
    return '替换参考视频将清空当前的拆解结果、脚本方案、预估费用、定妆照及已有成片，任务状态将回退至草稿，需重新执行拆解。确定继续替换吗？';
  }
  if (
    role === 'person_image' &&
    (hasDeliverables || (personImage && (hasExistingPlanOrResult || hasAnchor)))
  ) {
    const action = personImage ? '替换' : '添加';
    if (hasDeliverables) {
      const resetHint =
        job.status === 'completed'
          ? job.plan
            ? '，任务状态将回退至步骤②待确认定妆照'
            : '，任务状态将回退至草稿'
          : '';
      const anchorClause = personImage || hasAnchor ? '清除已生成的旧定妆照，并' : '';
      return `${action}人物参考图将${anchorClause}永久删除 final.mp4、project/.studio/exports 与 project/out.mp4（含 Studio 精修导出）${resetHint}；若要继续生成视频，需在步骤②重新生成定妆照或切换为「原图直出」。确定继续${action}吗？`;
    }
    return '替换人物参考图将清除已生成的旧定妆照；若要继续生成视频，需在步骤②重新生成定妆照或切换为「原图直出」。确定继续替换吗？';
  }
  if (
    role === 'ref_audio' &&
    (hasDeliverables || hasVoiceTrack || (refAudio && (hasExistingPlanOrResult || hasAudioDeriv)))
  ) {
    const action = refAudio ? '替换' : '添加';
    if (hasDeliverables || hasVoiceTrack) {
      const resetHint =
        job.status === 'completed'
          ? job.plan
            ? '，任务状态将回退至步骤②待确认方案'
            : '，任务状态将回退至草稿'
          : '';
      const audioClause = refAudio || hasAudioDeriv ? '清除旧的克隆试听音频与克隆音轨，并' : '';
      return `${action}参考干声将${audioClause}永久删除 final.mp4、project/.studio/exports 与 project/out.mp4（含 Studio 精修导出）${resetHint}；建议重新试听后再生成成片。确定继续${action}吗？`;
    }
    return '替换参考干声将清除旧的克隆试听音频或克隆音轨，建议重新试听后再生成成片。确定继续替换吗？';
  }
  return null;
}

export function buildAssetReplaceConfirmMessage(
  job: JobRecord,
  role: Step1UploadRole,
  trimDirty: boolean,
): string | null {
  const baseReplaceWarning = getAssetReplaceConfirmMessage(job, role);
  if (!baseReplaceWarning || !trimDirty) return baseReplaceWarning;
  const hasDeliverables = hasJobDeliverables(job);
  if (role === 'ref_video') {
    return `${baseReplaceWarning}\n\n当前未提交的裁切修改将被新视频的默认区间覆盖。`;
  }
  if (hasDeliverables) {
    return `${baseReplaceWarning}\n\n当前未提交的裁切修改不会随本次上传保存。`;
  }
  return baseReplaceWarning;
}
