import { join } from 'node:path';
import { editMarks, MAX_EDIT_MARKS, packMarks, type EditMark, type EditBox, type EditRect, type EditTrack, type JobRecord } from '../shared/types.ts';
import type { ResolvedToolPaths } from './config.ts';
import type { ChildRunner } from './pipeline.ts';
import { hasEditablePixels } from './instance-guard.ts';
import { effectiveSourceClipRel } from './source-edit.ts';
import { validPlanes } from '../shared/subject-mask.ts';

import { parseLastJsonObject } from './child-output.ts';

function validRect(r: unknown): r is EditRect {
  return Array.isArray(r) && r.length === 4 && r.every(Number.isFinite) &&
    r[0] >= 0 && r[1] >= 0 && r[2] > 0 && r[3] > 0 && r[0]+r[2] <= 1.000001 && r[1]+r[3] <= 1.000001;
}

export function selectedBox(raw: unknown, job: Pick<JobRecord, 'assets' | 'trimStartSec' | 'trimEndSec' |
  'refVideoDurationSec' | 'anchorStrategy' | 'editTarget'>): EditBox | undefined {
  if (job.anchorStrategy !== 'source_edit' || (job.editTarget !== 'person' && job.editTarget !== 'object') ||
      !raw || typeof raw !== 'object') return;
  const { additional, ...first } = raw as EditBox;
  if (additional !== undefined && (!Array.isArray(additional) || additional.length >= MAX_EDIT_MARKS)) return;
  const marks: EditMark[] = [];
  const source = job.assets?.find(a => a.role === 'ref_video')?.id;
  for (const mark of [first, ...(additional ?? [])]) {
    if (!mark || typeof mark !== 'object' || 'additional' in mark) return;
    const { assetId, atSec, x, y, w, h } = mark;
    if (!assetId || assetId !== source || !Number.isFinite(atSec) ||
        atSec < job.trimStartSec || atSec >= job.trimEndSec ||
        (job.refVideoDurationSec && atSec >= job.refVideoDurationSec) ||
        marks.some(m => m.atSec === atSec) || !validRect([x, y, w, h]) || w < .03 || h < .03) return;
    marks.push({ assetId, atSec, x, y, w, h });
  }
  return packMarks(marks);
}

function validTrackPointMeta(p: EditTrack['points'][number], track: EditTrack): boolean {
  if ((p.box !== null && !validRect(p.box)) ||
      !validPlanes(p, !!track.segmentation) || (p.cut !== undefined && typeof p.cut !== 'boolean') ||
      (p.reidentified !== undefined && (!p.box || !Number.isFinite(p.reidentified) || p.reidentified < 0 || p.reidentified > 1)) ||
      !Array.isArray(p.others) || p.others.length > 12 || !p.others.every(validRect)) return false;
  for (const list of [p.embedded, p.contested, p.parts]) {
    if (list !== undefined && (!track.segmentation || !p.box || !Array.isArray(list) ||
        list.length > p.others.length || new Set(list).size !== list.length ||
        !list.every(i => Number.isInteger(i) && i >= 0 && i < p.others.length))) return false;
  }
  if ((p.temporal !== undefined || p.contested || p.parts) && (track.segmentation !== 'sam2' || !p.box)) return false;
  if (p.temporal !== undefined && p.temporal !== true) return false;
  if (p.recovered !== undefined && (p.recovered !== true || !track.segmentation || !p.box)) return false;
  if (p.parts && (!p.temporal || !p.protected ||
      !p.parts.every(i => p.embedded?.includes(i) && p.contested?.includes(i)))) return false;
  return true;
}

/**
 * Validates a sliced window track whose full-clip ancestor already passed validTrack().
 * Verifies monotonic frame-aligned sampling (t === i/fps), valid boxes/segmentation planes,
 * tail coverage, and editable pixels without requiring each sub-window to carry a manual
 * atSec seed or global manual/automatic seed counts.
 */
export function validWindowTrack(data: unknown, opts: { frames: number; fps: number }): data is EditTrack {
  const { frames, fps } = opts;
  if (!data || typeof data !== 'object') return false;
  if (!Number.isFinite(fps) || fps < 1 || fps > 120) return false;
  if (!Number.isSafeInteger(frames) || frames < 3 || frames > 60 * fps + 1) return false;
  const track = data as EditTrack;
  if (track.segmentation !== undefined && track.segmentation !== 'sam2' && track.segmentation !== 'grabcut') return false;
  if (track.fps !== undefined && track.fps !== fps) return false;
  if (!Number.isInteger(track.label) || track.label < -1 || track.label > 79) return false;
  const { points } = track;
  if (!Array.isArray(points) || points.length < 3 || points.length > frames) return false;
  const gap = Math.max(.26, 1 / fps + 1e-6);
  let previous = -1;
  let prevFrame = -1;
  for (const p of points) {
    if (!p || !Number.isFinite(p.t) || p.t < 0 || p.t <= previous) return false;
    const frameIdx = Math.round(p.t * fps);
    if (frameIdx < 0 || frameIdx >= frames || frameIdx <= prevFrame || Math.abs(p.t - frameIdx / fps) > 1e-6) return false;
    if (previous < 0 ? frameIdx !== 0 : p.t - previous > gap) return false;
    if (!validTrackPointMeta(p, track)) return false;
    previous = p.t;
    prevFrame = frameIdx;
  }
  if (points.some((p, i) => p.temporal && (p.cut || points[i + 1]?.cut || !points[i - 1]?.box || !points[i + 1]?.box))) return false;
  const lastFrame = frames - 1;
  const droppedLast = lastFrame >= 1 && prevFrame === lastFrame - 1;
  return (droppedLast || (frames / fps) - previous <= Math.max(.26, 1.5 / fps + 1e-6)) &&
    points.filter(p => p.box).length >= 3 && hasEditablePixels(track, fps, frames);
}

export function validTrack(data: unknown, job: JobRecord): data is EditTrack {
  const selection = selectedBox(job.editBox, job);
  if (!selection || !data || typeof data !== 'object') return false;
  const track = data as EditTrack;
  const { points, label, fps = 8 } = track;
  if (track.segmentation !== undefined && track.segmentation !== 'sam2' && track.segmentation !== 'grabcut') return false;
  if (!Number.isFinite(fps) || fps < 1 || fps > 120) return false;
  const gap = Math.max(.26, 1 / fps + 1e-6);
  const span = job.trimEndSec - job.trimStartSec;
  const allowExtendedTrack = Boolean(job.recipe) && span > 15 + 1e-6;
  const maxPoints = allowExtendedTrack ? 481 + MAX_EDIT_MARKS : 160;
  if (!Number.isInteger(label) || label < (job.editTarget === 'object' ? -1 : 0) || label > 79 ||
      (label === 0) !== (job.editTarget === 'person') ||
      !Array.isArray(points) || points.length < 3 || points.length > maxPoints) return false;
  let previous = -1;
  for (const p of points) {
    if (!p || !Number.isFinite(p.t) || p.t < 0 || p.t <= previous ||
        (previous < 0 ? p.t !== 0 : p.t - previous > gap) || p.t >= span + .05 ||
        !validTrackPointMeta(p, track)) return false;
    previous = p.t;
  }
  if (points.some((p,i) => p.temporal && (p.cut || points[i+1]?.cut || !points[i-1]?.box || !points[i+1]?.box))) return false;
  const expectedLastFrame = Math.round(span * fps) - 1;
  const trackLastFrame = track.fps !== undefined ? Math.round(previous * fps) : expectedLastFrame;
  const droppedLast = track.fps !== undefined &&
    expectedLastFrame >= 1 &&
    trackLastFrame === expectedLastFrame - 1 &&
    Math.abs(previous - trackLastFrame / fps) <= 1e-6;
  const lastFrame = droppedLast ? trackLastFrame : expectedLastFrame;
  const marks = editMarks(selection);
  const multi = marks.length > 1;
  if (multi && track.fps === undefined) return false;
  const seeds = new Set<EditTrack['points'][number]>();
  for (const mark of marks) {
    const time = mark.atSec - job.trimStartSec;
    const seedTime = Math.min(Math.floor(time * fps + 1e-6), lastFrame) / fps;
    const seed = track.fps === undefined ? points.findLast(p => p.t <= time + 1e-6)
      : points.find(p => Math.abs(p.t - seedTime) <= 1e-6);
    if (!seed?.box || seed.recovered || seeds.has(seed) ||
        (track.fps === undefined && Math.abs(seed.t - time) > .15)) return false;
    const [x, y, w, h] = seed.box;
    if (x >= mark.x + mark.w || x + w <= mark.x || y >= mark.y + mark.h || y + h <= mark.y) return false;
    seeds.add(seed);
  }
  const automatic = points.some(p => p.automatic === true);
  if (automatic) {
    if (track.label !== 0 || !track.fps || !track.segmentation) return false;
    // One verified seed per shot, including the opening and final runs.
    let start = 0;
    for (let i = 1; i <= points.length; i++) {
      if (i < points.length && !points[i]?.cut) continue;
      const scene = points.slice(start, i);
      if (scene.length < 3 || scene.filter(p => p.automatic).length !== 1 ||
          scene.filter(p => p.box).length < .85 * scene.length) return false;
      start = i;
    }
  }
  if (points.some(p => p.manual !== (!automatic && multi && seeds.has(p) ? true : undefined) ||
    p.automatic !== (automatic && seeds.has(p) ? true : undefined))) return false;
  return (droppedLast || span - previous <= Math.max(.26, 1.5 / fps + 1e-6)) &&
    points.filter(p => p.box).length >= 3 && hasEditablePixels(track, fps, lastFrame + 1);
}

function sanitizeErrorDetail(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const limit = Math.min(raw.length, 4096);
  let out = '';
  let pendingSpace = false;
  for (let i = 0; i < limit && out.length < 240; i++) {
    const code = raw.charCodeAt(i);
    const ch = raw[i]!;
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f) || /\s/.test(ch)) {
      pendingSpace = out.length > 0;
    } else {
      if (pendingSpace) {
        if (out.length + 1 >= 240) break;
        out += ' ';
        pendingSpace = false;
      }
      out += ch;
    }
  }
  return out;
}

export async function trackSelection(job: JobRecord, tools: ResolvedToolPaths, runner: ChildRunner, signal: AbortSignal,
  portraitEdit = false) {
  const automatic = portraitEdit && job.anchorStrategy === 'source_edit' && job.editTarget === 'person' && !job.editBox;
  if (!job.editBox && !automatic) return;
  const box = selectedBox(job.editBox, job);
  if (!automatic && !box) throw new Error('原视频或裁切时间已变，请重新框选目标。');
  const unavailable = automatic ? '自动定位需要本地视觉环境和 YOLOX 检测模型，请检查配置。'
    : '框选跟踪需要本地视觉环境和 YOLOX 检测模型，请检查配置或清除框选。';
  if (!tools.vision) throw new Error(unavailable);
  const { PATH, HOME, SystemRoot, USERPROFILE, TMPDIR, TEMP, HF_HOME, HF_HUB_CACHE } = process.env;
  const relative = ({ atSec, x, y, w, h }: EditMark) => ({ atSec: atSec - job.trimStartSec, x, y, w, h });
  const timeout = AbortSignal.timeout(360000);
  let response: Awaited<ReturnType<ChildRunner>>;
  try {
    const sourceClip = effectiveSourceClipRel(job);
    const allowExtendedTrack = Boolean(job.recipe) && (job.trimEndSec - job.trimStartSec) > 15 + 1e-6;
    response = await runner(tools.vision.python, ['-I', join(tools.repoRoot, 'packages/workbench/tools/track_edit.py'),
      JSON.stringify({ target: job.editTarget, ...(sourceClip !== 'inputs/ref-clip.mp4' && { sourceClip }), ...(allowExtendedTrack && { maxDurationSec: 60 }), ...(box
        ? { ...relative(box), ...(portraitEdit && { portraitEdit: true }), ...(box.additional && { additional: box.additional.map(relative) }) }
        : { automatic: true }) })], {
      cwd: job.workDir, env: { PATH, HOME, SystemRoot, USERPROFILE, TMPDIR, TEMP, HF_HOME, HF_HUB_CACHE,
        HF_HUB_OFFLINE: '1', HF_HUB_DISABLE_TELEMETRY: '1', POPOST_VISION_MODEL: tools.vision.model },
      signal: AbortSignal.any([signal, timeout]),
    });
  } catch (err) {
    signal.throwIfAborted();
    if (timeout.aborted) throw new Error('本地目标跟踪超时（超过 360 秒），请缩短片段或检查本地视觉环境。');
    throw err;
  }
  signal.throwIfAborted();
  if (response.code !== 0 || timeout.aborted) throw new Error(unavailable);
  const rawResult = parseLastJsonObject(response.stdout);
  if (!rawResult || typeof rawResult !== 'object' || Array.isArray(rawResult)) throw new Error(unavailable);
  const result = rawResult as EditTrack & { error?: string; detail?: unknown; atSec?: number };
  if (result?.error === 'no_head') throw new Error('无法提取清晰的头部轮廓，请换用能看到头肩的片段或改用普通编辑。');
  if (result?.error === 'unavailable') throw new Error(unavailable);
  if (result?.error === 'failed') {
    const detail = sanitizeErrorDetail(result.detail);
    throw new Error(detail ? `本地目标跟踪失败：${detail}` : '本地目标跟踪失败，请检查原片是否可正常解码及本地视觉环境。');
  }
  if (result?.error === 'identity_unavailable') throw new Error(automatic
    ? '自动跨镜定位需要本地 CLIP 外观模型，请检查模型缓存后重新分析。'
    : '多次框选需要本地 CLIP 外观模型，请检查模型缓存后重新分析。');
  if (automatic) {
    const failed = '未能在各镜头唯一定位同一位前景人物。请在清晰画面框选目标，必要时跨镜头补框。';
    if (result?.error || !Array.isArray(result?.points) || typeof result.fps !== 'number' || !Number.isFinite(result.fps)) throw new Error(failed);
    const fps = result.fps;
    const track: EditTrack = result;
    const assetId = job.assets?.find(a => a.role === 'ref_video')?.id;
    const marks: EditMark[] = [];
    for (const point of track.points) {
      if (!point?.automatic) continue;
      if (!assetId || !validRect(point.box)) throw new Error(failed);
      const [x, y, w, h] = point.box;
      marks.push({ assetId, atSec: job.trimStartSec + Math.round(point.t * fps) / fps, x, y, w, h });
    }
    const selection = selectedBox(packMarks(marks), job);
    if (!selection || !validTrack(track, { ...job, editBox: selection })) throw new Error(failed);
    job.editBox = selection;
    return track;
  }
  if (result?.error === 'duplicate') throw new Error('有两个框位于同一帧，请移除重复框或换一帧补框。');
  if (result?.error === 'conflict') throw new Error('多个框的主体不一致或与旁人混淆。请只框选同一主体，避开重叠和遮挡后重新分析。');
  if (result?.error && typeof result.atSec === 'number' && Number.isFinite(result.atSec))
    throw new Error('原片 ' + (result.atSec + job.trimStartSec).toFixed(2) + ' 秒无法唯一定位，请在清晰的一帧重新框选。');
  if (!validTrack(result, job)) throw new Error('无法唯一跟踪目标或可编辑区域已被其他主体完全遮挡。请选择遮挡较少的一帧，紧贴一个完整主体重新框选。');
  return result;
}
