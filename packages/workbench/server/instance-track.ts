import { join } from 'node:path';
import { type EditBox, type EditRect, type EditTrack, type JobRecord } from '../shared/types.ts';
import type { ResolvedToolPaths } from './config.ts';
import type { ChildRunner } from './pipeline.ts';
import { hasEditablePixels } from './instance-guard.ts';
import { validPlanes } from '../shared/subject-mask.ts';

function validRect(r: unknown): r is EditRect {
  return Array.isArray(r) && r.length === 4 && r.every(Number.isFinite) &&
    r[0] >= 0 && r[1] >= 0 && r[2] > 0 && r[3] > 0 && r[0]+r[2] <= 1.000001 && r[1]+r[3] <= 1.000001;
}

export function selectedBox(raw: unknown, job: Pick<JobRecord, 'assets' | 'trimStartSec' | 'trimEndSec' |
  'refVideoDurationSec' | 'anchorStrategy' | 'editTarget'>): EditBox | undefined {
  if (job.anchorStrategy !== 'source_edit' || (job.editTarget !== 'person' && job.editTarget !== 'object') ||
      !raw || typeof raw !== 'object') return;
  const { assetId, atSec, x, y, w, h } = raw as EditBox;
  if (!assetId || assetId !== job.assets?.find(a => a.role === 'ref_video')?.id ||
      !Number.isFinite(atSec) || atSec < job.trimStartSec || atSec >= job.trimEndSec ||
      (job.refVideoDurationSec && atSec >= job.refVideoDurationSec) ||
      !validRect([x, y, w, h]) || w < .03 || h < .03) return;
  return { assetId, atSec, x, y, w, h };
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
  if (!Number.isInteger(label) || label < 0 || label > 79 || (label === 0) !== (job.editTarget === 'person') ||
      !Array.isArray(points) || points.length < 3 || points.length > 160) return false;
  let previous = -1;
  for (const p of points) {
    if (!p || !Number.isFinite(p.t) || p.t < 0 || p.t <= previous ||
        (previous < 0 ? p.t !== 0 : p.t - previous > gap) || p.t >= span + .05 ||
        (p.box !== null && !validRect(p.box)) ||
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
    previous = p.t;
  }
  if (points.some((p,i) => p.temporal && (p.cut || points[i+1]?.cut || !points[i-1]?.box || !points[i+1]?.box))) return false;
  const time = selection.atSec - job.trimStartSec;
  const lastFrame = Math.round(span * fps) - 1;
  const seedTime = Math.min(Math.floor(time * fps + 1e-6), lastFrame) / fps;
  const seed = track.fps === undefined ? points.findLast(p => p.t <= time + 1e-6)
    : points.find(p => Math.abs(p.t - seedTime) <= 1e-6);
  if (span - previous > Math.max(.26, 1.5 / fps + 1e-6) || !seed?.box || seed.recovered ||
      (track.fps === undefined && Math.abs(seed.t - time) > .15)) return false;
  const [x, y, w, h] = seed.box;
  return x < selection.x + selection.w && x + w > selection.x &&
    y < selection.y + selection.h && y + h > selection.y &&
    points.filter(p => p.box).length >= 3 && hasEditablePixels(track, fps, lastFrame + 1);
}

export async function trackSelection(job: JobRecord, tools: ResolvedToolPaths, runner: ChildRunner, signal: AbortSignal) {
  if (!job.editBox) return;
  const box = selectedBox(job.editBox, job);
  if (!box) throw new Error('原视频或裁切时间已变，请重新框选目标。');
  const unavailable = '框选跟踪需要本地视觉环境和 YOLOX 检测模型，请检查配置或清除框选。';
  if (!tools.vision) throw new Error(unavailable);
  const { PATH, HOME, SystemRoot, USERPROFILE, TMPDIR, TEMP, HF_HOME, HF_HUB_CACHE } = process.env;
  const { atSec, x, y, w, h } = box;
  const response = await runner(tools.vision.python, ['-I', join(tools.repoRoot, 'packages/workbench/tools/track_edit.py'),
    JSON.stringify({ target: job.editTarget, atSec: atSec - job.trimStartSec, x, y, w, h })], {
    cwd: job.workDir, env: { PATH, HOME, SystemRoot, USERPROFILE, TMPDIR, TEMP, HF_HOME, HF_HUB_CACHE,
      HF_HUB_OFFLINE: '1', HF_HUB_DISABLE_TELEMETRY: '1', POPOST_VISION_MODEL: tools.vision.model },
    signal: AbortSignal.any([signal, AbortSignal.timeout(360000)]),
  });
  signal.throwIfAborted();
  if (response.code !== 0) throw new Error(unavailable);
  const result = JSON.parse(response.stdout);
  if (result?.error === 'unavailable') throw new Error(unavailable);
  if (!validTrack(result, job)) throw new Error('无法唯一跟踪目标或可编辑区域已被其他主体完全遮挡。请选择遮挡较少的一帧，紧贴一个完整主体重新框选。');
  return result;
}
