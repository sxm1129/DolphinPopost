import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  isPersonLayerKind,
  type ConflictPolicy,
  type ReplacementLayerSpec,
  type ReplicationRecipe,
} from '../shared/recipe.ts';
import { decodePlane, MASK_HEIGHT, MASK_WIDTH } from '../shared/subject-mask.ts';
import {
  sourceEditPrompt,
  type BudgetLimits,
  type EditBox,
  type EditPreflightLayerItem,
  type EditRect,
  type EditTrack,
  type JobAsset,
  type JobPlan,
  type JobRecord,
  type PortraitRisk,
} from '../shared/types.ts';
import type { WorkbenchDb } from './db.ts';
import type { ResolvedWorkbenchConfig } from './config.ts';
import { atomicWriteFsync } from './config.ts';
import {
  editFingerprint,
  editGeneratorReqHash,
  inspectEditSidecar,
  type BoundQuote,
  type EditApproval,
  type EditPayload,
} from './edit-contract.ts';
import { referencePath } from './edit-reference.ts';
import { sha256File } from './file-hash.ts';
import { muxLayers } from './layer-edit.ts';
import { supportsAudioDrivenFieldGuards } from './lip-sync-policy.ts';
import type { ChildRunner, ChildRunOptions } from './pipeline.ts';
import { isDefiniteNoChargeFailure } from './pipeline-env.ts';
import { buildJointMultiLayerPrompt, buildLayerPrompt, prepareLayerReferenceImages } from './product-edit.ts';
import { effectiveSourceClipRel } from './source-edit.ts';
import { MAX_GEN_CONCURRENCY, runWithConcurrency } from './storyboard.ts';

function rectOverlapArea(a: EditRect, b: EditRect): number {
  const x1 = Math.max(a[0], b[0]);
  const y1 = Math.max(a[1], b[1]);
  const x2 = Math.min(a[0] + a[2], b[0] + b[2]);
  const y2 = Math.min(a[1] + a[3], b[1] + b[3]);
  return Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
}

/**
 * Estimates mean frame overlap ratio between two replacement layers aligned by
 * timestamp `t` (never mismatched array indices), using decoded SAM 2 masks
 * when available and falling back to bounding boxes.
 */
export function computeTrackOverlapRatio(trackA: EditTrack, trackB: EditTrack): number {
  const pointsA = trackA.points;
  const pointsB = trackB.points;
  if (pointsA.length === 0 || pointsB.length === 0) return 0;

  const tol = Math.max(0.5 / Math.max(1, trackA.fps || trackB.fps || 24), 0.025);
  let overlapFrames = 0;
  let totalRatio = 0;

  for (const pa of pointsA) {
    if (!pa.box) continue;
    let pb: (typeof pointsB)[number] | undefined;
    let bestDt = Infinity;
    for (const cand of pointsB) {
      if (!cand.box) continue;
      const dt = Math.abs(cand.t - pa.t);
      if (dt < bestDt) {
        bestDt = dt;
        pb = cand;
      }
    }
    if (!pb || !pb.box || bestDt > tol) continue;

    const maskA = pa.mask ? decodePlane(pa.mask) : undefined;
    const maskB = pb.mask ? decodePlane(pb.mask) : undefined;
    if (maskA && maskB) {
      let inter = 0;
      let areaA = 0;
      let areaB = 0;
      const total = MASK_WIDTH * MASK_HEIGHT;
      for (let j = 0; j < total; j++) {
        const aOn = maskA[j]! > 0;
        const bOn = maskB[j]! > 0;
        if (aOn) areaA++;
        if (bOn) areaB++;
        if (aOn && bOn) inter++;
      }
      const denom = Math.min(areaA, areaB);
      if (denom > 0) {
        totalRatio += inter / denom;
        overlapFrames++;
      }
    } else {
      const inter = rectOverlapArea(pa.box, pb.box);
      const areaA = pa.box[2] * pa.box[3];
      const areaB = pb.box[2] * pb.box[3];
      const denom = Math.min(areaA, areaB);
      if (denom > 0) {
        totalRatio += inter / denom;
        overlapFrames++;
      }
    }
  }
  return overlapFrames > 0 ? Number((totalRatio / overlapFrames).toFixed(4)) : 0;
}

export function resolveMultiLayerStrategy(
  recipe: ReplicationRecipe,
  layerTracks: Record<string, EditTrack>,
  maxGatewayImages?: number | null,
): {
  strategy: 'layered_mux' | 'joint_single_call';
  conflictPolicy: ConflictPolicy;
  maxOverlapRatio: number;
  layerPrompts: Record<string, string>;
  jointPrompt: string;
} {
  let maxOverlapRatio = 0;
  for (let i = 0; i < recipe.layers.length; i++) {
    for (let j = i + 1; j < recipe.layers.length; j++) {
      const ta = layerTracks[recipe.layers[i]!.id];
      const tb = layerTracks[recipe.layers[j]!.id];
      if (ta && tb) {
        maxOverlapRatio = Math.max(maxOverlapRatio, computeTrackOverlapRatio(ta, tb));
      }
    }
  }

  const totalImages = recipe.layers.reduce((sum, l) => sum + Math.max(1, l.refAssetIds.length), 0);
  const canJoint = typeof maxGatewayImages === 'number' ? maxGatewayImages >= totalImages : true;
  const strategy: 'layered_mux' | 'joint_single_call' =
    recipe.multiLayerStrategy === 'joint_single_call' && canJoint ? 'joint_single_call' : 'layered_mux';

  const layerPrompts: Record<string, string> = {};
  for (const layer of recipe.layers) {
    layerPrompts[layer.id] = buildLayerPrompt(layer);
  }
  const jointPrompt = buildJointMultiLayerPrompt(recipe.layers, layerTracks);
  return {
    strategy,
    conflictPolicy: recipe.conflictPolicy,
    maxOverlapRatio,
    layerPrompts,
    jointPrompt,
  };
}

const MONEY_DECIMAL_RE = /^([+-]?)(\d+)(?:\.(\d+))?$/;

/** Exact decimal addition on validated monetary strings (avoids JS float drift). */
export function sumMoneyStrings(amounts: readonly string[]): string {
  let maxScale = 2;
  const parsed = amounts.map((raw) => {
    const trimmed = raw.trim();
    const match = MONEY_DECIMAL_RE.exec(trimmed);
    if (!match) {
      throw new Error(`无效金额格式：${raw}`);
    }
    const sign = match[1] === '-' ? -1n : 1n;
    const intPart = match[2]!;
    const fracPart = match[3] ?? '';
    maxScale = Math.max(maxScale, fracPart.length);
    return { sign, intPart, fracPart };
  });
  let total = 0n;
  for (const { sign, intPart, fracPart } of parsed) {
    const scaled = `${intPart}${fracPart.padEnd(maxScale, '0')}`;
    total += sign * BigInt(scaled);
  }
  const neg = total < 0n;
  const abs = (neg ? -total : total).toString().padStart(maxScale + 1, '0');
  const head = abs.slice(0, abs.length - maxScale);
  const tail = abs.slice(abs.length - maxScale).replace(/0+$/, '');
  return `${neg ? '-' : ''}${head}.${tail.length >= 2 ? tail : tail.padEnd(2, '0')}`;
}

export function resolveLayerImagePaths(
  job: Pick<JobRecord, 'workDir' | 'assets'>,
  layer: ReplacementLayerSpec,
): string[] {
  const byId = new Map<string, JobAsset>((job.assets ?? []).map((a) => [a.id, a]));
  const paths: string[] = [];
  for (const id of layer.refAssetIds) {
    const asset = byId.get(id);
    if (asset) paths.push(join(job.workDir, asset.relPath));
  }
  if (paths.length === 0) {
    const legacy = job.assets?.find((a) => a.role === 'person_image');
    if (legacy) paths.push(join(job.workDir, legacy.relPath));
  }
  return paths;
}

export function layerOutputPath(workDir: string, layerId: string): string {
  return join(workDir, 'project/assets/layers', `${layerId}.mp4`);
}

export type LayerCacheState = 'disk' | 'resumable_sidecar' | 'generate';

export interface LayerExecutionSpec {
  layer: ReplacementLayerSpec;
  track: EditTrack;
  edit: EditPayload;
  outPath: string;
  stagingPath: string;
  fpFile: string;
  fp: string;
  reqHash: string;
  cacheState: LayerCacheState;
  resumeTargetPath?: string;
  staleNotice?: string;
  cached: boolean;
}

/**
 * Shared canonical per-layer builder used identically by BOTH EditTickets.prepare
 * (preflight) and executeMultiLayerEdits (execution) so prompt wrapping, reference
 * normalization/stitching, cache fingerprints, and sidecar double-bill guards match
 * byte-for-byte.
 */
export async function buildLayerExecutionSpecs(params: {
  job: JobRecord;
  plan: JobPlan;
  recipe: ReplicationRecipe;
  config: ResolvedWorkbenchConfig;
  redoLayerIds?: readonly string[];
  maxGatewayImages?: number | null;
  dubAudioAbs?: string;
  ffmpeg: string;
  runner: ChildRunner;
  options: ChildRunOptions;
}): Promise<LayerExecutionSpec[]> {
  const { job, plan, recipe, config, redoLayerIds = [], maxGatewayImages, dubAudioAbs, ffmpeg, runner, options } = params;
  const useDubAudio = Boolean(
    dubAudioAbs &&
      existsSync(dubAudioAbs) &&
      supportsAudioDrivenFieldGuards(),
  );
  const redoSet = new Set(redoLayerIds);
  const model = job.models.video || config.defaults.video;
  const resolution = job.models.videoResolution || config.defaults.videoResolution;
  const videoRef = referencePath(join(job.workDir, effectiveSourceClipRel(job)), plan.editReference);
  const [shot] = plan.shots;
  const seconds = shot?.seconds ?? Math.ceil(plan.referenceDurationSec);
  const aspect = shot?.aspect ?? plan.aspect ?? '16:9';

  const specs: LayerExecutionSpec[] = [];
  for (const layer of recipe.layers) {
    const track =
      plan.layerTracks?.[layer.id] ?? (recipe.layers.length === 1 ? plan.editTrack : undefined);
    if (!track) {
      throw new Error(`图层「${layer.label}」缺少跟踪轨迹，请返回步骤①框选并重新分析。`);
    }
    const rawImages = resolveLayerImagePaths(job, layer);
    const prepared = await prepareLayerReferenceImages({
      imagePaths: rawImages,
      maxGatewayImages,
      workDir: job.workDir,
      ffmpeg,
      runner,
      options,
    });
    const basePrompt = plan.layerPrompts?.[layer.id] ?? buildLayerPrompt(layer);
    const targetKind = isPersonLayerKind(layer.kind) ? 'person' : 'object';
    const layerAudioDrive = Boolean(useDubAudio && isPersonLayerKind(layer.kind) && dubAudioAbs);
    const prompt = sourceEditPrompt(targetKind, basePrompt, track);
    const edit: EditPayload = layerAudioDrive && dubAudioAbs
      ? {
          prompt,
          seconds,
          aspect,
          audio: true,
          videos: [videoRef],
          images: prepared.images,
          audios: [dubAudioAbs],
        }
      : {
          prompt,
          seconds,
          aspect,
          audio: false,
          videos: [videoRef],
          images: prepared.images,
        };
    const outPath = layerOutputPath(job.workDir, layer.id);
    const fpFile = `${outPath}.workbench-req.sha256`;
    const fp = createHash('sha256')
      .update(JSON.stringify([layer.id, editFingerprint(job, plan, edit, config)]))
      .digest('hex')
      .slice(0, 16);
    const stagingPath = `${outPath}.redo-${fp}.mp4`;
    const reqHash = editGeneratorReqHash(model, resolution, edit, config);
    const stagingState = inspectEditSidecar(`${stagingPath}.maas-job.json`, reqHash);
    const mainState = inspectEditSidecar(`${outPath}.maas-job.json`, reqHash);

    if (
      stagingState === 'corrupt' ||
      stagingState === 'mismatched' ||
      (mainState === 'corrupt' && stagingState !== 'matching')
    ) {
      throw new Error(
        `图层「${layer.label}」的未完结任务回执损坏或状态不明，已阻止重复扣费。请先核对平台账单或清理损坏回执后重试。`,
      );
    }

    let cacheState: LayerCacheState = 'generate';
    let resumeTargetPath: string | undefined;
    if (stagingState === 'matching') {
      cacheState = 'resumable_sidecar';
      resumeTargetPath = stagingPath;
    } else if (mainState === 'matching') {
      cacheState = 'resumable_sidecar';
      resumeTargetPath = outPath;
    } else if (
      !redoSet.has(layer.id) &&
      stagingState === 'missing' &&
      existsSync(outPath) &&
      statSync(outPath).size > 0 &&
      existsSync(fpFile) &&
      readFileSync(fpFile, 'utf8').trim() === fp
    ) {
      cacheState = 'disk';
    }

    const staleNotice =
      cacheState === 'generate' && mainState === 'mismatched'
        ? `图层「${layer.label}」检测到不同参数的未完结回执，继续将按当前参数单独提交并保留旧回执，请留意平台账单。`
        : undefined;

    specs.push({
      layer,
      track,
      edit,
      outPath,
      stagingPath,
      fpFile,
      fp,
      reqHash,
      cacheState,
      ...(resumeTargetPath ? { resumeTargetPath } : {}),
      ...(staleNotice ? { staleNotice } : {}),
      cached: cacheState === 'disk' || cacheState === 'resumable_sidecar',
    });
  }
  return specs;
}

export function aggregateLayerPreflights(
  items: readonly EditPreflightLayerItem[],
  strategy: 'layered_mux' | 'joint_single_call',
): {
  mode: 'quoted' | 'legacy' | 'cached';
  strategy: 'layered_mux' | 'joint_single_call';
  currency?: string;
  estimated?: string;
  reserve?: string;
  warning?: string;
  layers: EditPreflightLayerItem[];
} {
  const allCached = items.length > 0 && items.every((i) => i.mode === 'cached');
  if (allCached) {
    return {
      mode: 'cached',
      strategy,
      warning: '全部图层均命中本地缓存或可续取任务，本次不发起新的付费生成。',
      layers: [...items],
    };
  }
  const hasLegacy = items.some((i) => i.mode === 'legacy');
  const quoted = items.filter((i) => i.mode === 'quoted');
  const currencies = new Set(
    quoted.map((i) => i.currency?.trim()).filter((c): c is string => Boolean(c && /^[A-Z]{3}$/.test(c))),
  );
  const warnings = Array.from(
    new Set(items.map((i) => i.warning?.trim()).filter((w): w is string => Boolean(w))),
  );
  if (hasLegacy || quoted.length === 0 || currencies.size !== 1) {
    const reason =
      currencies.size > 1
        ? `各分段/图层币种不一致（${[...currencies].join('/')}），实际费用以平台账单为准。`
        : '部分图层处于兼容模式或缺少有效报价，实际费用以平台账单为准。';
    const combinedWarning = Array.from(new Set([...warnings, reason])).join(' ');
    return {
      mode: 'legacy',
      strategy,
      warning: combinedWarning,
      layers: [...items],
    };
  }
  const currency = [...currencies][0]!;
  const estimated = sumMoneyStrings(quoted.map((i) => i.estimated ?? '0'));
  const reserve = sumMoneyStrings(quoted.map((i) => i.reserve ?? '0'));
  return {
    mode: 'quoted',
    strategy,
    currency,
    estimated,
    reserve,
    ...(warnings.length ? { warning: warnings.join(' ') } : {}),
    layers: [...items],
  };
}

export function normalizeLayerBoxForTrim(
  box: EditBox | undefined,
  track: EditTrack,
  trimStartSec: number,
): Omit<EditBox, 'assetId' | 'additional'> & {
  assetId?: string;
  additional?: Array<Omit<EditBox, 'assetId' | 'additional'> & { assetId?: string }>;
} {
  if (box) {
    const shift = (t: number) => Math.max(0, Number((t - trimStartSec).toFixed(6)));
    const { additional, ...first } = box;
    return {
      ...first,
      atSec: shift(first.atSec),
      ...(additional?.length
        ? { additional: additional.map((m) => ({ ...m, atSec: shift(m.atSec) })) }
        : {}),
    };
  }
  const seeded = track.points.filter((p) => (p.automatic || p.manual) && p.box);
  const marks = (seeded.length > 0 ? seeded : track.points.filter((p) => p.box).slice(0, 1)).map((p) => {
    const [x, y, w, h] = p.box!;
    return { atSec: p.t, x, y, w, h };
  });
  const [first, ...rest] = marks;
  if (!first) return { atSec: 0, x: 0.1, y: 0.1, w: 0.8, h: 0.8 };
  return {
    ...first,
    ...(rest.length > 0 ? { additional: rest } : {}),
  };
}

export interface ExecuteMultiLayerParams {
  job: JobRecord;
  plan: JobPlan;
  recipe: ReplicationRecipe;
  specs: readonly LayerExecutionSpec[];
  config: ResolvedWorkbenchConfig;
  approval?: EditApproval;
  refClipAbs: string;
  outAbs: string;
  width: number;
  height: number;
  fps: number;
  frames: number;
  ffmpeg: string;
  runner: ChildRunner;
  genEnv: NodeJS.ProcessEnv;
  ffmpegEnv: NodeJS.ProcessEnv;
  signal: AbortSignal;
  checkJobAlive?: () => boolean;
  onRenderStart?: () => void;
  onLog?: (level: 'info' | 'warn' | 'error', stage: 'video_gen' | 'render', message: string) => void;
  db?: WorkbenchDb;
  budgetLimits?: BudgetLimits;
}

/**
 * Generates or resumes uncached layers independently (up to MAX_GEN_CONCURRENCY)
 * with per-layer MaaS quotes / resumeOnly guards and atomic persistence, then
 * locally composites all layers via upgraded muxLayers (soft matte + Z-Order).
 */
export async function executeMultiLayerEdits(params: ExecuteMultiLayerParams): Promise<{
  layerArtifacts: NonNullable<JobRecord['result']>['layerArtifacts'];
  risksByLayer: Record<string, PortraitRisk[]>;
  layerAdaptedById: Record<string, number>;
  conflictFrames: number;
  deletedMidGen: boolean;
}> {
  const {
    job,
    recipe,
    specs,
    config,
    approval,
    refClipAbs,
    outAbs,
    width,
    height,
    fps,
    frames,
    ffmpeg,
    runner,
    genEnv,
    ffmpegEnv,
    signal,
    checkJobAlive,
    onRenderStart,
    onLog,
    db,
    budgetLimits,
  } = params;

  const artifacts: NonNullable<NonNullable<JobRecord['result']>['layerArtifacts']> = {};
  const toRun = specs.filter((s) => s.cacheState !== 'disk');
  for (const s of specs) {
    if (s.cacheState === 'disk') {
      artifacts[s.layer.id] = {
        label: s.layer.label,
        sha256: existsSync(s.outPath) ? sha256File(s.outPath) : undefined,
        status: 'done',
      };
      onLog?.('info', 'video_gen', `图层「${s.layer.label}」命中已完成缓存，跳过重复生成。`);
    }
  }

function getOwnedLayerQuote(
  layerQuotes: Record<string, BoundQuote> | undefined,
  layerId: string,
): BoundQuote | undefined {
  if (!layerQuotes || !Object.hasOwn(layerQuotes, layerId)) return undefined;
  const q = layerQuotes[layerId];
  if (
    !q ||
    typeof q !== 'object' ||
    typeof q.id !== 'string' ||
    q.id.length === 0 ||
    typeof q.key !== 'string' ||
    q.key.length === 0 ||
    typeof q.bodyHash !== 'string' ||
    q.bodyHash.length === 0 ||
    typeof q.expiresAt !== 'string' ||
    q.expiresAt.length === 0
  ) {
    return undefined;
  }
  return q;
}

  // Validate quotes upfront before launching any concurrent paid worker.
  for (const spec of toRun) {
    const isResumeOnly = spec.cacheState === 'resumable_sidecar' || approval?.mode === 'cached';
    if (!isResumeOnly && approval?.mode === 'quoted' && !getOwnedLayerQuote(approval.layerQuotes, spec.layer.id)) {
      throw new Error(`图层「${spec.layer.label}」缺少已确认的模型报价，请重新预检。`);
    }
  }

  const genAc = new AbortController();
  const onOuterAbort = () => genAc.abort();
  signal.throwIfAborted();
  signal.addEventListener('abort', onOuterAbort, { once: true });
  let deletedMidGen = false;

  try {
    await runWithConcurrency(toRun, MAX_GEN_CONCURRENCY, async (spec) => {
      signal.throwIfAborted();
      if (checkJobAlive && !checkJobAlive()) {
        deletedMidGen = true;
        genAc.abort();
        throw new Error('任务已删除，中止图层生成。');
      }
      mkdirSync(dirname(spec.outPath), { recursive: true });
      const reqPath = `${spec.outPath}.req.json`;
      const isResumeOnly = spec.cacheState === 'resumable_sidecar' || approval?.mode === 'cached';
      const layerQuote =
        !isResumeOnly && approval?.mode === 'quoted' ? getOwnedLayerQuote(approval.layerQuotes, spec.layer.id) : undefined;
      if (!isResumeOnly && approval?.mode === 'quoted' && !layerQuote) {
        throw new Error(`图层「${spec.layer.label}」缺少已确认的模型报价，请重新预检。`);
      }

      const payload: Record<string, unknown> = {
        prompt: spec.edit.prompt,
        seconds: spec.edit.seconds,
        aspect: spec.edit.aspect,
        audio: spec.edit.audio === true,
        videos: spec.edit.videos,
        images: spec.edit.images,
        ...(spec.edit.audios?.length ? { audios: spec.edit.audios } : {}),
        ...(isResumeOnly ? { resumeOnly: true } : {}),
        ...(layerQuote ? { maasQuote: layerQuote } : {}),
      };
      atomicWriteFsync(reqPath, JSON.stringify(payload, null, 2), 0o600);

      const dest =
        spec.cacheState === 'resumable_sidecar' && spec.resumeTargetPath
          ? spec.resumeTargetPath
          : existsSync(spec.outPath) || spec.staleNotice
            ? spec.stagingPath
            : spec.outPath;

      onLog?.(
        'info',
        'video_gen',
        isResumeOnly
          ? `续取图层「${spec.layer.label}」已有远端任务...`
          : `提交图层「${spec.layer.label}」编辑生成...`,
      );
      const quoteMeta = !isResumeOnly
        ? approval?.budgetQuotes?.find((q) => q.unitId === `layer:${spec.layer.id}`)
        : undefined;
      const reservation =
        !isResumeOnly && db
          ? db.reserveBudgetBatch(
              [
                {
                  jobId: job.id,
                  unitId: `layer:${spec.layer.id}`,
                  quoteId: quoteMeta?.quoteId ?? layerQuote?.id ?? null,
                  amount: quoteMeta ? quoteMeta.amount : null,
                  currency: quoteMeta ? quoteMeta.currency : null,
                  billableUnits: 1,
                },
              ],
              budgetLimits,
            )[0]
          : undefined;
      let settled = false;
      try {
        const res = await runner(
          process.execPath,
          [config.tools.genAdapterPath, 'video', reqPath, dest],
          { cwd: job.workDir, env: genEnv, signal: genAc.signal, redact: config.apiKey },
        );
        // Persist completed paid output immediately even if abort arrives right after exit 0.
        const produced = res.code === 0 && existsSync(dest) && statSync(dest).size > 0;
        if (produced) {
          if (dest !== spec.outPath) renameSync(dest, spec.outPath);
          atomicWriteFsync(spec.fpFile, spec.fp, 0o600);
          if (reservation && db) {
            db.settleBudgetReservation(reservation.id, 'committed');
            settled = true;
          }
          artifacts[spec.layer.id] = {
            label: spec.layer.label,
            sha256: sha256File(spec.outPath),
            status: 'done',
          };
        }
        genAc.signal.throwIfAborted();
        if (!produced) {
          if (reservation && db && !settled) {
            const definiteNoCharge = res.code !== 0 && isDefiniteNoChargeFailure(res);
            db.settleBudgetReservation(reservation.id, definiteNoCharge ? 'released' : 'orphaned_unknown');
            settled = true;
          }
          const errMsg = `图层「${spec.layer.label}」生成失败: ${res.stderr || res.stdout.slice(-300)}`;
          artifacts[spec.layer.id] = { label: spec.layer.label, status: 'failed' };
          onLog?.('error', 'video_gen', errMsg);
          throw new Error(errMsg);
        }
        onLog?.('info', 'video_gen', `图层「${spec.layer.label}」视频生成完成。`);
      } catch (err) {
        if (reservation && db && !settled) {
          db.settleBudgetReservation(reservation.id, 'orphaned_unknown');
          settled = true;
        }
        throw err;
      } finally {
        if (dest !== spec.outPath) rmSync(dest, { force: true });
      }
    });
  } catch (err) {
    if (deletedMidGen) {
      db?.releaseJobReservedBudget(job.id);
      return { layerArtifacts: artifacts, risksByLayer: {}, layerAdaptedById: {}, conflictFrames: 0, deletedMidGen: true };
    }
    throw err;
  } finally {
    signal.removeEventListener('abort', onOuterAbort);
  }

  signal.throwIfAborted();
  onRenderStart?.();
  const sourceSha256 = sha256File(refClipAbs);
  const labelById = new Map(specs.map((s) => [s.layer.id, s.layer.label]));
  const tmpOut = `${outAbs}.tmp-${randomUUID().slice(0, 8)}.mp4`;

  try {
    const receipt = await muxLayers({
      cwd: job.workDir,
      input: refClipAbs,
      out: tmpOut,
      width,
      height,
      fps,
      frames,
      ffmpeg,
      runner,
      tools: config.tools,
      options: { cwd: job.workDir, env: ffmpegEnv, signal, redact: config.apiKey },
      conflictPolicy: recipe.conflictPolicy,
      softMatte: true,
      ...(approval?.lipSyncRoute === 'audio_driven_edit' && approval?.dubAudioAbs && supportsAudioDrivenFieldGuards()
        ? { keepEditedAudio: true, audioInputAbs: approval.dubAudioAbs }
        : {}),
      layers: specs.map((s) => ({
        id: s.layer.id,
        edited: s.outPath,
        sourceSha256,
        box: normalizeLayerBoxForTrim(s.layer.editBox, s.track, job.trimStartSec),
        track: s.track,
        zOrder: s.layer.zOrder,
        portraitEdit: s.layer.kind === 'person_head',
        preferEditedAudio: isPersonLayerKind(s.layer.kind),
      })),
    });
    signal.throwIfAborted();
    renameSync(tmpOut, outAbs);

    const risksByLayer: Record<string, PortraitRisk[]> = {};
    const layerAdaptedById: Record<string, number> = {};
    for (const layerInfo of receipt.layers) {
      const label = labelById.get(layerInfo.id) ?? layerInfo.id;
      layerAdaptedById[layerInfo.id] = layerInfo.adapted;
      if (layerInfo.risks?.length) {
        risksByLayer[layerInfo.id] = layerInfo.risks.map((risk) => ({
          ...risk,
          layerId: layerInfo.id,
          layerLabel: label,
        }));
      }
      const existing = artifacts[layerInfo.id];
      if (existing) {
        existing.adapted = layerInfo.adapted;
      }
    }
    onLog?.(
      'info',
      'render',
      `多主体分层合成完成（${specs.length} 层 · 冲突帧 ${receipt.conflictFrames} · 策略 ${
        recipe.conflictPolicy === 'z_order' ? '前景 Z-Order 优先' : '重叠保留原片'
      }）。`,
    );
    return {
      layerArtifacts: artifacts,
      risksByLayer,
      layerAdaptedById,
      conflictFrames: receipt.conflictFrames,
      deletedMidGen: false,
    };
  } finally {
    rmSync(tmpOut, { force: true });
  }
}
