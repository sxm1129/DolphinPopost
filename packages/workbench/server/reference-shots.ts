import { MAX_PLANNED_CLIPS, type JobPlan, type PlannedShot, type ReferenceShot } from '../shared/types.ts';
import { isHostShot, MAX_SINGLE_CLIP_SEC, MAX_TOTAL_DURATION_SEC } from './storyboard.ts';

export interface ShotTemplate {
  format?: string;
  canvas?: { fps?: number };
  frames?: number;
  shots?: Array<{
    frames?: number;
    source?: string;
    note?: string;
    camera?: { zoom?: number; pan?: number[] };
    elements?: { layout?: string; job?: string };
    in?: { transition?: string; direction?: string; frames?: number };
    effect?: { description?: string };
  }>;
}

type Slot = NonNullable<ShotTemplate['shots']>[number];

function visualCue(slot: Slot, index: number, count: number): string {
  const { zoom = 0, pan = [] } = slot.camera ?? {};
  const composition = slot.source === 'picture' ? '保持静态构图' : slot.source === 'colour' ? '简洁色块构图' : '连续实拍动作';
  const color = typeof slot.note === 'string' ? /ground (#[a-f\d]{6})/i.exec(slot.note)?.[1] : undefined;
  const cues = [
    index === 0 ? '开场' : index === count - 1 ? '收尾' : '展开',
    slot.elements?.layout, slot.elements?.job, composition,
    color && `背景主色 ${color}`,
    zoom > 0 ? '镜头推进' : zoom < 0 ? '镜头拉远' : '',
    pan[0] && Number.isFinite(pan[0]) ? `横向运镜 ${pan[0]}` : '',
    pan[1] && Number.isFinite(pan[1]) ? `纵向运镜 ${pan[1]}` : '',
    slot.in?.transition && `承接 ${slot.in.transition} ${slot.in.direction ?? ''}`,
    slot.effect?.description,
  ];
  return cues.filter(v => typeof v === 'string' && v.trim()).join('，').slice(0, 320);
}

// Keep every boundary on the template clock. Rounding seconds is only for the provider's billable duration.
function timeline(template: ShotTemplate) {
  const fps = template.canvas?.fps ?? 0;
  if (!Number.isFinite(fps) || fps < 1 || fps > 120 || !template.shots?.length) return null;
  let frame = 0;
  const spans = [];
  for (const slot of template.shots) {
    const frames = slot?.frames ?? 0;
    if (!Number.isSafeInteger(frames) || frames <= 0) return null;
    spans.push({ slot, frame, frames });
    frame += frames;
  }
  if (frame / fps > MAX_TOTAL_DURATION_SEC || (template.frames !== undefined && frame !== template.frames)) return null;
  return { fps, spans };
}

export function mapReferenceShots(template: ShotTemplate | null, legacy: PlannedShot[], topic: string, aspect: string):
  Pick<JobPlan, 'referenceShots' | 'mappingWarning' | 'shots'> {
  if (!template?.shots || template.shots.length < 2) return { shots: legacy };
  // Old unversioned templates lack shot provenance. Never multiply their paid requests on an upgrade.
  if (template.format !== 'popost-video-template') {
    return { shots: legacy, mappingWarning: '旧模板没有逐镜来源，沿用分段生成。重新拆解可启用逐镜复刻。' };
  }
  const clock = timeline(template);
  if (!clock) throw new Error('模板切点或总时长异常，请检查裁切范围并重新拆解（最长 60 秒）。');
  const { fps, spans } = clock;
  const secondary = legacy.filter(s => !isHostShot(s));
  const hosts: PlannedShot[] = [];
  const referenceShots: ReferenceShot[] = spans.map(({ slot, frame, frames }, index) => {
    const cue = visualCue(slot, index, spans.length);
    const parts = Math.ceil(frames / Math.floor(MAX_SINGLE_CLIP_SEC * fps));
    const clipIds: string[] = [];
    for (let i = 0; i < parts; i++) {
      const start = frame + Math.round(i * frames / parts);
      const end = frame + Math.round((i + 1) * frames / parts);
      const id = `host-seg-${String(hosts.length + 1).padStart(2, '0')}`;
      const part = parts > 1 ? `，第 ${i + 1}/${parts} 段，延续同一镜头` : '';
      const seconds = (end - start) / fps;
      hosts.push({
        id, kind: 'host_talk', segmentIndex: hosts.length, aspect,
        timelineStartSec: start / fps, timelineEndSec: end / fps,
        seconds: Math.max(4, Math.ceil(seconds)),
        prompt: `${aspect}，第 ${index + 1}/${spans.length} 镜${part}。围绕「${topic.trim() || '参考片主题'}」，${cue}。保持主体与风格连贯，单镜到底，在前 ${seconds.toFixed(2)} 秒内完成本镜内容，之后保持画面。`,
      });
      clipIds.push(id);
    }
    return { shot: index + 1, fromSec: frame / fps, toSec: (frame + frames) / fps, cue, clipIds };
  });
  if (hosts.length + secondary.length > MAX_PLANNED_CLIPS) {
    throw new Error(`逐镜生成需要 ${hosts.length + secondary.length} 个素材，超过单次上限 ${MAX_PLANNED_CLIPS}。请缩短裁切区间后再拆解。`);
  }
  return { shots: [...hosts, ...secondary], referenceShots };
}

export function checkReferenceTiming(plan: JobPlan, template: ShotTemplate | null): void {
  if (!plan.referenceShots) return;
  const expected = mapReferenceShots(template, [], '', plan.aspect ?? '');
  const hosts = plan.shots.filter(isHostShot);
  if (!expected.referenceShots || expected.shots.length !== hosts.length ||
      plan.referenceShots.length !== expected.referenceShots.length ||
      expected.referenceShots.some((ref, i) => {
        const actual = plan.referenceShots?.[i];
        return !actual || actual.shot !== ref.shot || actual.fromSec !== ref.fromSec ||
          actual.toSec !== ref.toSec || JSON.stringify(actual.clipIds) !== JSON.stringify(ref.clipIds);
      }) || expected.shots.some((slot, i) => {
        const actual = hosts[i]!;
        return actual.id !== slot.id || actual.segmentIndex !== i || actual.seconds !== slot.seconds ||
          actual.timelineStartSec !== slot.timelineStartSec || actual.timelineEndSec !== slot.timelineEndSec ||
          actual.beatStartIndex !== undefined || actual.beatEndIndex !== undefined;
      })) {
    throw new Error('逐镜方案的切点或素材映射与模板不一致，请重新拆解后再确认费用。');
  }
}
