import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { isHybridWindowJob, MAX_HYBRID_TOTAL_SEC, MIN_EDIT_WINDOW_SEC } from '../shared/hybrid-plan.ts';
import { isPersonLayerKind } from '../shared/recipe.ts';
import { sourceEditPrompt, type EditTrack, type JobAsset, type JobPlan, type JobRecord } from '../shared/types.ts';
import { referencePath } from './edit-reference.ts';
import { validTrack } from './instance-track.ts';
import { sha256File } from './file-hash.ts';
import { editConflict } from './edit-intent.ts';
import { supportsAudioDrivenFieldGuards, type LipSyncDecision } from './lip-sync-policy.ts';
import { buildLayerPrompt } from './product-edit.ts';
import { MAX_SINGLE_CLIP_SEC } from './storyboard.ts';

export interface DubBindingOptions {
  dubAudioAbs?: string;
  dubAudioSha256?: string;
  lipSyncRoute?: LipSyncDecision;
}

export function resolveEditTargetAssets(job: Pick<JobRecord, 'assets' | 'recipe'>): JobAsset[] {
  const byId = new Map<string, JobAsset>((job.assets ?? []).map((a) => [a.id, a]));
  const seen = new Set<string>();
  const out: JobAsset[] = [];
  if (job.recipe && job.recipe.layers.length > 0) {
    for (const layer of job.recipe.layers) {
      for (const id of layer.refAssetIds) {
        const asset = byId.get(id);
        if (asset && !seen.has(asset.id)) {
          seen.add(asset.id);
          out.push(asset);
        }
      }
    }
  }
  if (out.length === 0) {
    const legacy = job.assets?.find((a) => a.role === 'person_image');
    if (legacy) out.push(legacy);
  }
  return out;
}

export function validEditDuration(seconds: number) {
  // Fractional trim endpoints can differ from an exact second by one ULP.
  const span = Number(seconds.toFixed(6));
  return Number.isFinite(span) && span >= MIN_EDIT_WINDOW_SEC && span <= MAX_SINGLE_CLIP_SEC;
}

export function validHybridEditDuration(seconds: number) {
  const span = Number(seconds.toFixed(6));
  return Number.isFinite(span) && span >= MIN_EDIT_WINDOW_SEC && span <= MAX_HYBRID_TOTAL_SEC;
}

export function checkEditInputs(job: JobRecord, seconds: number, options?: { allowHybridDuration?: boolean }) {
  const allowVoiceReplace = Boolean(job.recipe && job.recipe.audioMix.mode !== 'keep_original');
  if (job.voiceMode !== 'native_host' && !allowVoiceReplace) {
    throw new Error('原视频编辑保留原声，请关闭克隆旁白。');
  }
  const allowHybrid = options?.allowHybridDuration ?? isHybridWindowJob(job, null, seconds);
  const ok = allowHybrid ? validHybridEditDuration(seconds) : validEditDuration(seconds);
  if (!ok) {
    const cap = allowHybrid ? MAX_HYBRID_TOTAL_SEC : MAX_SINGLE_CLIP_SEC;
    throw new Error(`原视频编辑需要 ${MIN_EDIT_WINDOW_SEC}–${cap} 秒的连续片段，请调整裁切范围。`);
  }
  const images = resolveEditTargetAssets(job);
  if (images.length === 0) throw new Error('请上传要替换进去的人物或物品目标图。');
  if (job.recipe && job.recipe.layers.length > 1) {
    const byId = new Set((job.assets ?? []).map((a) => a.id));
    const missing = job.recipe.layers.find((l) => !l.refAssetIds.some((id) => byId.has(id)));
    if (missing) throw new Error(`图层「${missing.label}」缺少目标参考图，请先上传后再继续。`);
  }
  return images[0]!;
}

export function effectiveSourceClipRel(job: Pick<JobRecord, 'workDir' | 'recipe'>): string {
  if (job.recipe?.captionErase.enabled) {
    const cleanRel = 'inputs/ref-clip-clean.mp4';
    const cleanAbs = join(job.workDir, cleanRel);
    if (existsSync(cleanAbs)) {
      const st = statSync(cleanAbs, { throwIfNoEntry: false });
      if (st?.isFile() && st.size > 0) return cleanRel;
    }
  }
  return 'inputs/ref-clip.mp4';
}

// Bind the reviewed trim (including its audio), target and time range to the
// actual files. A retry must never send different bytes under an old approval.
export function editInputKey(job: JobRecord, track?: EditTrack,
  ref?: JobPlan['editReference'], portraitEdit = false, dub?: DubBindingOptions) {
  checkEditInputs(job, job.trimEndSec - job.trimStartSec, { allowHybridDuration: Boolean(job.recipe) });
  const targetImages = resolveEditTargetAssets(job);
  const clip = job.assets?.find(a => a.role === 'ref_clip');
  if (clip?.relPath !== 'inputs/ref-clip.mp4') throw new Error('缺少裁切原片，请重新拆解。');
  const activeClipRel = effectiveSourceClipRel(job);
  const inputs = [{ ...clip, relPath: activeClipRel }, ...targetImages].map(a => {
    const file = join(job.workDir, a.relPath);
    const stat = statSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile() || !stat.size) throw new Error('原片或目标图缺失，请重新上传并拆解。');
    return [a.id, a.relPath, sha256File(file)];
  });
  if (job.editBox ? !validTrack(track, job) : track !== undefined) throw new Error('框选轨迹与原片不符，请重新分析。');
  if (portraitEdit && (job.editTarget !== 'person' || !track?.segmentation || !job.editBox)) {
    throw new Error('一键换人需要可用的人物轮廓，请重新框选并分析。');
  }
  const scope = job.editTarget && job.editTarget !== 'auto' ? [job.editTarget] : [];
  const selection = job.editBox ? [job.editBox, track] : [];
  const recipeKey =
    job.recipe && job.recipe.layers.length > 0
      ? [
          job.recipe.multiLayerStrategy,
          job.recipe.conflictPolicy,
          job.recipe.layers.map((l) => [l.id, l.kind, l.zOrder, l.refAssetIds, l.editBox]),
        ]
      : [];
  const dubAudioSha =
    dub?.dubAudioSha256 ??
    (dub?.dubAudioAbs
      ? (() => {
          const st = lstatSync(dub.dubAudioAbs, { throwIfNoEntry: false });
          return st && !st.isSymbolicLink() && st.isFile() && st.size > 0 ? sha256File(dub.dubAudioAbs) : undefined;
        })()
      : undefined);
  const dubKey =
    dub && (dub.lipSyncRoute === 'audio_driven_edit' || dubAudioSha)
      ? [['dub-v1', dub.lipSyncRoute ?? '', dubAudioSha ?? '']]
      : [];
  return createHash('sha256')
    .update(JSON.stringify([job.trimStartSec, job.trimEndSec, inputs, ...(ref ? [ref] : []), ...(portraitEdit ? ['portrait-v1'] : []), ...scope, ...selection, ...recipeKey, ...dubKey]))
    .digest('hex');
}

export function sourceEditPlan(job: JobRecord, seconds: number, shotCount: number,
  canvasWidth: number, canvasHeight: number, aspect: string, track?: EditTrack,
  editReference?: JobPlan['editReference'], portraitEdit = false, beats?: JobPlan['beats']): JobPlan {
  checkEditInputs(job, seconds, { allowHybridDuration: Boolean(job.recipe) });
  const singleLayer = job.recipe?.layers.length === 1 ? job.recipe.layers[0]! : null;
  const useLayerBuilder = Boolean(
    singleLayer &&
      (!isPersonLayerKind(singleLayer.kind) ||
        singleLayer.kind === 'person_full' ||
        Boolean(singleLayer.instruction.trim()) ||
        Boolean(singleLayer.protectNote?.trim())),
  );
  const prompt = useLayerBuilder && singleLayer
    ? buildLayerPrompt(singleLayer, job.topic)
    : [
        job.editTarget && job.editTarget !== 'auto' ? '编辑视频1。' : '编辑视频1，将指定人物或物品替换成图片1中的主体。', portraitEdit
          ? '只替换指定人物的脸、发型和眼镜，匹配图片1。保留原服装、体态、表情、口型和手部动作，背面不出现正脸。保留屏幕、倒影和其他人物。沿新发际线自然衔接原背景，不残留旧发丝或双重轮廓。手或物体经过脸部时保持原有层次和运动模糊，露出后延续同一张脸。'
          : '', job.topic.trim(),
        '各镜保持目标外观一致，保留原视频的构图、切点、运镜、动作方向、遮挡关系和时长。只改变指定主体，不添加字幕或水印。',
      ].filter(Boolean).join('\n');
  return {
    ...(editReference && { editReference }), ...(portraitEdit && { portraitEdit: true }),
    editInputKey: editInputKey(job, track, editReference, portraitEdit), ...(track && { editTrack: track }), planVersion: randomUUID(), referenceDurationSec: seconds,
    canvasWidth, canvasHeight, aspect, maxClipSec: MAX_SINGLE_CLIP_SEC,
    shotCount, hasSplitScreen: false, beats: beats ?? [], anchorPrompt: '',
    shots: [{ id: 'source-edit', kind: 'host_talk', seconds: Math.ceil(seconds), aspect, prompt,
      timelineStartSec: 0, timelineEndSec: seconds }],
  };
}

export function validateSourceEditInputBinding(job: JobRecord, plan: JobPlan, options?: { allowHybridDuration?: boolean }) {
  checkEditInputs(job, plan.referenceDurationSec, options);
  const targetImages = resolveEditTargetAssets(job);
  const conflict = editConflict({ ...job, plan });
  if (conflict) throw new Error(conflict);
  const [shot] = plan.shots;
  const allowVoiceReplace = Boolean(job.recipe && job.recipe.audioMix.mode !== 'keep_original');
  if (plan.shots.length !== 1 || shot?.kind !== 'host_talk' || shot.id !== 'source-edit' ||
      shot.seconds !== Math.ceil(plan.referenceDurationSec) || !shot.prompt.trim() || plan.referenceShots ||
      (!allowVoiceReplace && plan.beats.length) || plan.hasSplitScreen || plan.editInputKey !== editInputKey(job, plan.editTrack, plan.editReference, plan.portraitEdit)) {
    throw new Error('原片、目标图或编辑方案已变化，请重新拆解并确认。');
  }
  return { shot, targetImages };
}

export function sourceEditRequest(
  job: JobRecord,
  plan: JobPlan,
  options?: { dubAudioAbs?: string; lipSyncRoute?: LipSyncDecision },
): {
  prompt: string;
  seconds: number;
  aspect: string;
  audio: boolean;
  videos: string[];
  images: string[];
  audios?: string[];
} {
  if (isHybridWindowJob(job, plan)) {
    throw new Error('混合多窗口任务需走 hybrid 编排接口，不支持单次整段编辑请求。');
  }
  const { shot, targetImages } = validateSourceEditInputBinding(job, plan, { allowHybridDuration: false });
  if (!validEditDuration(plan.referenceDurationSec)) {
    throw new Error(`原视频编辑需要 ${MIN_EDIT_WINDOW_SEC}–${MAX_SINGLE_CLIP_SEC} 秒的连续片段，请调整裁切范围。`);
  }
  const isJointMultiLayer = Boolean(
    job.recipe && job.recipe.layers.length > 1 && plan.layerStrategyResolved === 'joint_single_call',
  );
  const wantsAudioDrive = Boolean(
    options?.dubAudioAbs &&
      (options.lipSyncRoute === undefined || options.lipSyncRoute === 'audio_driven_edit') &&
      supportsAudioDrivenFieldGuards(),
  );
  if (wantsAudioDrive && options?.dubAudioAbs) {
    const dubStat = lstatSync(options.dubAudioAbs, { throwIfNoEntry: false });
    if (!dubStat || dubStat.isSymbolicLink() || !dubStat.isFile() || dubStat.size <= 0) {
      throw new Error('音驱口型目标配音文件缺失或为空，请先合成目标配音后再继续。');
    }
    return {
      prompt: isJointMultiLayer ? shot.prompt : sourceEditPrompt(job.editTarget, shot.prompt, plan.editTrack),
      seconds: shot.seconds,
      aspect: shot.aspect,
      audio: true,
      videos: [referencePath(join(job.workDir, effectiveSourceClipRel(job)), plan.editReference)],
      images: targetImages.map((img) => join(job.workDir, img.relPath)),
      audios: [options.dubAudioAbs],
    };
  }
  return {
    prompt: isJointMultiLayer ? shot.prompt : sourceEditPrompt(job.editTarget, shot.prompt, plan.editTrack),
    seconds: shot.seconds, aspect: shot.aspect, audio: false,
    videos: [referencePath(join(job.workDir, effectiveSourceClipRel(job)), plan.editReference)],
    images: targetImages.map((img) => join(job.workDir, img.relPath)),
  };
}


// A new clip asset ID would orphan a paid receipt even for byte-identical input.
// Only keep the ID together with the exact validated portrait track.
export function reusablePortrait(job: JobRecord) {
  const plan = job.plan;
  const clip = job.assets?.find(a => a.role === 'ref_clip');
  if (!clip || !plan?.portraitEdit || !plan.editTrack) return;
  try {
    sourceEditRequest(job, plan);
    return { clip, track: plan.editTrack };
  } catch {
    return;
  }
}
