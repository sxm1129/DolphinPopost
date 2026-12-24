import { createHash, randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { sourceEditPrompt, type EditTrack, type JobPlan, type JobRecord } from '../shared/types.ts';
import { validTrack } from './instance-track.ts';
import { sha256File } from './file-hash.ts';
import { editConflict } from './edit-intent.ts';
import { MAX_SINGLE_CLIP_SEC } from './storyboard.ts';

export function validEditDuration(seconds: number) {
  // Fractional trim endpoints can differ from an exact second by one ULP.
  const span = Number(seconds.toFixed(6));
  return Number.isFinite(span) && span >= 4 && span <= MAX_SINGLE_CLIP_SEC;
}

export function checkEditInputs(job: JobRecord, seconds: number) {
  if (job.voiceMode !== 'native_host') throw new Error('原视频编辑保留原声，请关闭克隆旁白。');
  if (!validEditDuration(seconds)) {
    throw new Error(`原视频编辑需要 4–${MAX_SINGLE_CLIP_SEC} 秒的连续片段，请调整裁切范围。`);
  }
  const image = job.assets?.find(a => a.role === 'person_image');
  if (!image) throw new Error('请上传要替换进去的人物或物品目标图。');
  return image;
}

// Bind the reviewed trim (including its audio), target and time range to the
// actual files. A retry must never send different bytes under an old approval.
export function editInputKey(job: JobRecord, track?: EditTrack) {
  const image = checkEditInputs(job, job.trimEndSec - job.trimStartSec);
  const clip = job.assets?.find(a => a.role === 'ref_clip');
  if (clip?.relPath !== 'inputs/ref-clip.mp4') throw new Error('缺少裁切原片，请重新拆解。');
  const inputs = [clip, image].map(a => {
    const file = join(job.workDir, a.relPath);
    const stat = statSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile() || !stat.size) throw new Error('原片或目标图缺失，请重新上传并拆解。');
    return [a.id, a.relPath, sha256File(file)];
  });
  if (job.editBox ? !validTrack(track, job) : track !== undefined) throw new Error('框选轨迹与原片不符，请重新分析。');
  const scope = job.editTarget && job.editTarget !== 'auto' ? [job.editTarget] : [];
  const selection = job.editBox ? [job.editBox, track] : [];
  return createHash('sha256').update(JSON.stringify([job.trimStartSec, job.trimEndSec, inputs, ...scope, ...selection])).digest('hex');
}

export function sourceEditPlan(job: JobRecord, seconds: number, shotCount: number,
  canvasWidth: number, canvasHeight: number, aspect: string, track?: EditTrack): JobPlan {
  checkEditInputs(job, seconds);
  const prompt = [
    job.editTarget && job.editTarget !== 'auto' ? '编辑视频1。' : '编辑视频1，将指定人物或物品替换成图片1中的主体。', job.topic.trim(),
    '各镜保持目标外观一致，保留原视频的构图、切点、运镜、动作方向、遮挡关系和时长。只改变指定主体，不添加字幕或水印。',
  ].filter(Boolean).join('\n');
  return {
    editInputKey: editInputKey(job, track), ...(track && { editTrack: track }), planVersion: randomUUID(), referenceDurationSec: seconds,
    canvasWidth, canvasHeight, aspect, maxClipSec: MAX_SINGLE_CLIP_SEC,
    shotCount, hasSplitScreen: false, beats: [], anchorPrompt: '',
    shots: [{ id: 'source-edit', kind: 'host_talk', seconds: Math.ceil(seconds), aspect, prompt,
      timelineStartSec: 0, timelineEndSec: seconds }],
  };
}

export function sourceEditRequest(job: JobRecord, plan: JobPlan) {
  const image = checkEditInputs(job, plan.referenceDurationSec);
  const conflict = editConflict({ ...job, plan });
  if (conflict) throw new Error(conflict);
  const [shot] = plan.shots;
  if (plan.shots.length !== 1 || shot?.kind !== 'host_talk' || shot.id !== 'source-edit' ||
      shot.seconds !== Math.ceil(plan.referenceDurationSec) || !shot.prompt.trim() || plan.referenceShots ||
      plan.beats.length || plan.hasSplitScreen || plan.editInputKey !== editInputKey(job, plan.editTrack)) {
    throw new Error('原片、目标图或编辑方案已变化，请重新拆解并确认。');
  }
  return {
    prompt: sourceEditPrompt(job.editTarget, shot.prompt, plan.editTrack), seconds: shot.seconds, aspect: shot.aspect, audio: false,
    videos: [join(job.workDir, 'inputs/ref-clip.mp4')], images: [join(job.workDir, image.relPath)],
  };
}
