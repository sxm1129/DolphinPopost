import { MAX_PLANNED_CLIPS, MAX_TOPIC_LEN, type JobPlan, type PlannedShot, type ReferenceShot } from '../shared/types.ts';
import { shotCues } from './reference-shot-cues.ts';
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
    aim?: { at?: string; box?: number[] };
    fill?: number;
    elements?: { frame?: string; layout?: string; job?: string };
    in?: { transition?: string; direction?: string; frames?: number };
    effect?: { description?: string };
  }>;
}

function clipPrompt(aspect: string, topic: string, position: string, cue: string, seconds: number) {
  const subject = topic.trim().slice(0, MAX_TOPIC_LEN) || '参考片主题';
  return `${aspect}，${position}。围绕「${subject}」，${cue}。保持画面风格连贯，单镜到底，无转场、无字幕、无水印。在前 ${seconds.toFixed(2)} 秒内完成本段内容，之后保持画面。`;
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

// A single shot keeps the original speech-aware partitions and their billable durations.
export function addSingleShotCues(template: ShotTemplate | null, shots: PlannedShot[], measured: unknown, topic: string): boolean {
  if (template?.format !== 'popost-video-template' || template.shots?.length !== 1) return false;
  const clock = timeline(template);
  if (!clock) return false;
  const span = clock.spans[0]!;
  const cues = shotCues(span, 0, 1, clock.fps, measured);
  if (!cues.matched) return false;
  const hosts = shots.filter(isHostShot);
  let applied = false;
  hosts.forEach((host, i) => {
    const start = Math.round((host.timelineStartSec ?? 0) * clock.fps);
    const end = Math.min(span.frames, Math.round((host.timelineEndSec ?? host.seconds) * clock.fps));
    if (end <= start) return;
    const cue = cues.clip(start, end);
    if (!cue) return;
    const position = hosts.length === 1 ? '单镜头' : `第 ${i + 1}/${hosts.length} 段，延续同一镜头`;
    host.prompt = clipPrompt(host.aspect, topic, position, cue, (end - start) / clock.fps);
    applied = true;
  });
  return applied;
}

export function mapReferenceShots(template: ShotTemplate | null, legacy: PlannedShot[], topic: string, aspect: string, measured?: unknown):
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
    const cues = shotCues({ slot, frame, frames }, index, spans.length, fps, measured);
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
        prompt: clipPrompt(aspect, topic, `第 ${index + 1}/${spans.length} 镜${part}`, cues.clip(start, end), seconds),
      });
      clipIds.push(id);
    }
    return { shot: index + 1, fromSec: frame / fps, toSec: (frame + frames) / fps, cue: cues.summary, clipIds };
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
