import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, lstatSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  createRecipeForPreset,
  legacyFieldsFromRecipe,
  type ScenarioPreset,
} from '../shared/recipe.ts';
import type { JobRecord } from '../shared/types.ts';
import type { WorkbenchDb } from './db.ts';
import { sha256File } from './file-hash.ts';

const ALLOWED_RELAY_PRESETS = new Set<Exclude<ScenarioPreset, 'custom'>>([
  'portrait_swap',
  'product_swap',
  'portrait_and_product',
  'viral_remake',
  'overseas_dub',
]);

export class JobRelayError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function resolveRegularFileInside(rootDir: string, relPath: string): string | null {
  if (!relPath || isAbsolute(relPath)) return null;
  const root = resolve(rootDir);
  const abs = resolve(root, relPath);
  const rel = relative(root, abs);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  try {
    const lst = lstatSync(abs);
    if (lst.isSymbolicLink() || !lst.isFile()) return null;
    const realRoot = realpathSync(root);
    const realAbs = realpathSync(abs);
    const realRel = relative(realRoot, realAbs);
    if (!realRel || realRel === '..' || realRel.startsWith(`..${sep}`) || isAbsolute(realRel)) return null;
    return realAbs;
  } catch {
    return null;
  }
}

/**
 * S11: Creates a brand-new draft relay job seeded with the parent job's completed
 * project/out/final.mp4 as inputs/ref_video.mp4 (strictly read-only on parent).
 */
export function deriveJobFromOutput(params: {
  parentJob: JobRecord;
  db: WorkbenchDb;
  jobsDir: string;
  preset?: string;
  title?: string;
  maxTitleLen?: number;
}): { job: JobRecord; sourceSha256: string } {
  const { parentJob, db, jobsDir, maxTitleLen = 80 } = params;
  const presetRaw = params.preset === undefined ? 'product_swap' : params.preset;
  if (typeof presetRaw !== 'string' || !ALLOWED_RELAY_PRESETS.has(presetRaw as Exclude<ScenarioPreset, 'custom'>)) {
    throw new JobRelayError(400, `不支持的接力场景预设：${String(presetRaw)}`);
  }
  const preset = presetRaw as Exclude<ScenarioPreset, 'custom'>;

  const parentFinalAbs = resolveRegularFileInside(parentJob.workDir, 'project/out/final.mp4');
  if (!parentFinalAbs || !parentJob.result?.outputMp4Url || !existsSync(parentFinalAbs)) {
    throw new JobRelayError(409, '当前任务尚未产出可接力的成片 final.mp4（或文件路径不合法）。');
  }
  const parentStat = lstatSync(parentFinalAbs);
  if (!parentStat.isFile() || parentStat.size === 0) {
    throw new JobRelayError(409, '当前任务成片为空文件，无法创建派生接力任务。');
  }
  const sourceSha256 = sha256File(parentFinalAbs);

  const positiveCandidates = [
    parentJob.result?.durationSec,
    parentJob.plan?.referenceDurationSec,
    parentJob.trimEndSec - parentJob.trimStartSec,
  ];
  const rawDuration = positiveCandidates.find((v) => typeof v === 'number' && Number.isFinite(v) && v > 0) ?? 10;
  const durationSec = Number(rawDuration.toFixed(2));
  const recipe = createRecipeForPreset(preset);
  const synced = legacyFieldsFromRecipe(recipe);
  const isSourceEdit = synced.anchorStrategy === 'source_edit';
  if (isSourceEdit && durationSec < 4) {
    throw new JobRelayError(409, `原成片时长 ${durationSec.toFixed(2)}s 不足 4 秒，无法派生局部编辑接力任务。`);
  }
  if (isSourceEdit && durationSec > 15 && preset === 'portrait_and_product') {
    recipe.multiLayerStrategy = 'joint_single_call';
  }
  const trimEndSec = Math.min(60, durationSec);

  const id = `job-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`;
  const workDir = join(jobsDir, id);
  const childVideoRel = 'inputs/ref_video.mp4';
  const childVideoAbs = join(workDir, childVideoRel);

  mkdirSync(join(workDir, 'inputs'), { recursive: true });
  let createdJobId: string | null = null;
  try {
    copyFileSync(parentFinalAbs, childVideoAbs);
    const copiedSha256 = sha256File(childVideoAbs);
    if (copiedSha256 !== sourceSha256) {
      throw new JobRelayError(500, '派生素材复制校验失败，请重试。');
    }

    const presetShort: Record<Exclude<ScenarioPreset, 'custom'>, string> = {
      portrait_swap: '继续换人',
      product_swap: '继续换品',
      portrait_and_product: '继续换人+换品',
      viral_remake: '二次爆款复刻',
      overseas_dub: '继续换声擦字幕',
    };
    const defaultTitle = `${parentJob.title} · ${presetShort[preset]}`;
    const title = (typeof params.title === 'string' && params.title.trim() ? params.title.trim() : defaultTitle).slice(
      0,
      maxTitleLen,
    );

    const child = db.createJob({
      id,
      title,
      topic: parentJob.topic,
      voiceMode: preset === 'overseas_dub' ? 'clone_narration' : 'native_host',
      autoRun: false,
      trimStartSec: 0,
      trimEndSec,
      anchorStrategy: synced.anchorStrategy,
      editTarget: synced.editTarget,
      recipe,
      refAudioText: '',
      models: { ...parentJob.models },
      workDir,
    });
    createdJobId = child.id;
    db.updateJob(child.id, { refVideoDurationSec: durationSec });
    db.upsertAsset({
      id: randomUUID(),
      jobId: child.id,
      role: 'ref_video',
      filename: `${parentJob.id}-final.mp4`,
      relPath: childVideoRel,
      mime: 'video/mp4',
      sizeBytes: parentStat.size,
    });
    const hydrated = db.getJob(child.id);
    if (!hydrated) {
      throw new JobRelayError(500, '创建派生任务后读取记录失败，请重试。');
    }
    return { job: hydrated, sourceSha256 };
  } catch (err) {
    if (createdJobId) {
      try {
        db.deleteJob(createdJobId);
      } catch {
        // best-effort rollback
      }
    }
    rmSync(workDir, { recursive: true, force: true });
    throw err;
  }
}
