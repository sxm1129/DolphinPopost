import { nearestAspectRatio } from '../shared/director-models.ts';
import { editFingerprint, editGeneratorReqHash, inspectEditSidecar, type EditApproval } from './edit-contract.ts';
import { directPortrait } from './director.ts';
import { rememberEdit } from './edit-history.ts';
import { randomUUID } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import type {
  AnchorStrategy,
  JobPlan,
  JobRecord,
  JobResult,
  JobStage,
  PlannedShot,
} from '../shared/types.ts';
import { sourceEditLayers } from '../shared/types.ts';
import { isHybridWindowJob } from '../shared/hybrid-plan.ts';
import { buildHybridEstimateOptions, executeHybridWindows } from './hybrid-window-orchestrator.ts';
import {
  atomicWriteFsync,
  type ConfigStore,
  type ResolvedWorkbenchConfig,
} from './config.ts';
import type { WorkbenchDb } from './db.ts';
import type { JobEventHub } from './event-hub.ts';
import {
  countTtsChars,
  detectScriptLanguage,
  estimateProductionCost,
  listGroupedModels,
  normalizeLanguageTag,
  rewriteScriptWithLlm,
  unmarkCaptionText,
} from './maas-client.ts';
import { parseLastJsonObject, stripApiSecrets } from './child-output.ts';
import { addSingleShotCues, mapReferenceShots } from './reference-shots.ts';
import { selectSourceFrame, type WindowMeasure } from './shot-window.ts';
import { appendWave2CtaPostQc, detectShotSpeakingOnCamera, mixWave2AudioPostRender, prepareWave2AnalyzeAssets, processReviewedDelivery } from './wave2-stage-hooks.ts';
import { applyAigcBadgeOverlay } from './compliance.ts';
import { artifactHash, assessQuality, CUT_ANALYSIS_PREFIX } from './quality.ts';
import { sha256File } from './file-hash.ts';
import { checkEditInputs, effectiveSourceClipRel, reusablePortrait, sourceEditPlan, sourceEditRequest, validateSourceEditInputBinding } from './source-edit.ts';
import { prepareReference } from './edit-reference.ts';
import { assessPortraitModel, defaultVideoModel, pickSupportedVideoResolution } from '../shared/portrait-model.ts';
import { trackSelection } from './instance-track.ts';
import { muxEdit } from './instance-guard.ts';
import { muxLayers } from './layer-edit.ts';
import {
  buildLayerExecutionSpecs,
  executeMultiLayerEdits,
  normalizeLayerBoxForTrim,
  resolveMultiLayerStrategy,
} from './multi-layer-orchestrator.ts';
import { prepareLayerReferenceImages } from './product-edit.ts';
import { isPersonLayerKind, isSourceDub, requiresNarration } from '../shared/recipe.ts';
import {
  computeDubTargetCacheKey,
  DUB_TARGET_KEY_REL,
  DUB_TARGET_REL,
  DUB_TARGET_TXT_REL,
  readCachedDubTarget,
  resolveInsideRegularFile,
} from './dub-audio.ts';
import { supportsAudioDrivenFieldGuards } from './lip-sync-policy.ts';
import { expireVisual, layoutStamp, localVision, stageSubjects, visualStamp } from './vision.ts';
import { composeMasterClip, normalizeClip, type HostClipInput, type SecondaryClipInput } from './composer.ts';
import {
  buildPlanShots,
  isActiveSecondaryShot,
  isHostShot,
  MAX_BROLL_CLIPS,
  MAX_GEN_CONCURRENCY,
  MAX_HOST_SEGMENTS,
  MAX_SINGLE_CLIP_SEC,
  MAX_TOTAL_DURATION_SEC,
  resolveSegmentBeats,
  resolveShotMode,
  runWithConcurrency,
  validateStoryboardConstraints,
} from './storyboard.ts';
import {
  assertNotAborted,
  createCancelledError,
  defaultChildRunner,
  killActivePipelineProcessesSync,
  redact,
  type ChildRunOptions,
  type ChildRunner,
  type ChildRunResult,
} from './pipeline-proc.ts';
import {
  parseTimelineMd,
  readOptionalJson,
  readStructuredAnalysis,
  readTranscriptLanguage,
  type RawMeasureJson,
  type RawSlotsJson,
  type RawTemplateJson,
  type StructuredAnalysis,
} from './pipeline-analysis-reader.ts';
import {
  detectImageFormat,
  parseAnchorKeyFile,
  probeMediaDuration,
  probeMediaInfo,
  readSafeMarkerFile,
  safeFpsFromProbe,
  sourceEditFps,
  type AnchorKeyMeta,
  type ProbedMediaInfo,
  type SafeMarkerReadResult,
} from './pipeline-media-probe.ts';
import {
  buildToolEnv,
  cleanupNonActiveSpeechSidecars,
  cleanupStaleSpeechSidecars,
  cleanupVoiceArtifactsForNativeHost,
  findProducedNarrationFile,
  findReviewSheetRelPath,
  isDefiniteNoChargeFailure,
  resolveEffectiveModels,
  sha256Json,
  validateTemplateForPlan,
} from './pipeline-env.ts';

export { parseLastJsonObject, stripApiSecrets } from './child-output.ts';
export { nearestAspectRatio };
export {
  MAX_BROLL_CLIPS,
  MAX_HOST_SEGMENTS,
  MAX_SINGLE_CLIP_SEC,
  MAX_TOTAL_DURATION_SEC,
};
export {
  defaultChildRunner,
  killActivePipelineProcessesSync,
  type ChildRunOptions,
  type ChildRunResult,
  type ChildRunner,
};
export { parseTimelineMd, readStructuredAnalysis, type StructuredAnalysis };
export {
  parseAnchorKeyFile,
  probeMediaDuration,
  probeMediaInfo,
  readSafeMarkerFile,
  sourceEditFps,
  type AnchorKeyMeta,
  type ProbedMediaInfo,
  type SafeMarkerReadResult,
};
export { buildToolEnv };

export const QUALITY_DELIVERY_BLOCK = '成片质检未通过，不能作为交付成片。';

export function applyQualityDeliveryGate(result: JobResult): JobResult {
  const limitations = (result.limitations ?? []).filter(
    (item) => item !== QUALITY_DELIVERY_BLOCK && !item.includes('渲染未达到交付质检条件'),
  );
  if (result.quality?.status === 'needs_iteration') limitations.push(QUALITY_DELIVERY_BLOCK);
  const next = { ...result };
  if (limitations.length > 0) next.limitations = limitations;
  else delete next.limitations;
  return next;
}

const MAX_SHOT_COUNT = 100;

function evenDim(n: number): number {
  return Math.max(2, Math.round(n / 2) * 2);
}

export class ReplicationPipeline {
  private readonly db: WorkbenchDb;
  private readonly configStore: ConfigStore;
  private readonly hub: JobEventHub;
  private readonly runner: ChildRunner;
  private readonly fetchImpl: typeof fetch;
  private jobEnricher: (job: JobRecord) => JobRecord = (j) => j;

  constructor(deps: {
    db: WorkbenchDb;
    configStore: ConfigStore;
    hub: JobEventHub;
    runner?: ChildRunner;
    fetchImpl?: typeof fetch;
    enrichJob?: (job: JobRecord) => JobRecord;
  }) {
    this.db = deps.db;
    this.configStore = deps.configStore;
    this.hub = deps.hub;
    this.runner = deps.runner ?? defaultChildRunner;
    this.fetchImpl = deps.fetchImpl ?? globalThis.fetch;
    if (deps.enrichJob) this.jobEnricher = deps.enrichJob;
  }

  setJobEnricher(fn: (job: JobRecord) => JobRecord): void {
    this.jobEnricher = fn;
  }

  private emitJob(jobId: string, job: JobRecord): void {
    this.hub.emit(jobId, 'job', this.jobEnricher(job));
  }

  private log(jobId: string, level: 'info' | 'progress' | 'warn' | 'error', stage: JobStage, message: string): void {
    if (!this.db.getJob(jobId)) return;
    const ev = this.db.appendEvent(jobId, level, stage, message);
    this.hub.emit(jobId, 'log', ev);
  }

  private setStage(
    jobId: string,
    status: JobRecord['status'],
    stage: JobStage,
    signal?: AbortSignal,
  ): JobRecord | null {
    assertNotAborted(signal);
    const updated = this.db.updateJob(jobId, { status, stage, errorMessage: null });
    if (updated) this.emitJob(jobId, updated);
    return updated;
  }

  private recordFailure(jobId: string, signal: AbortSignal, err: unknown, secret?: string): void {
    const latest = this.db.getJob(jobId);
    if (!latest) return;
    const rawMsg = err instanceof Error ? err.message : String(err);
    const msg = redact(rawMsg, secret);
    const cancelled = signal.aborted;
    const updated = this.db.updateJob(jobId, {
      status: cancelled ? 'cancelled' : 'failed',
      errorMessage: cancelled ? '任务已取消' : msg,
    });
    this.log(jobId, cancelled ? 'warn' : 'error', latest.stage, cancelled ? '任务已取消' : msg);
    if (updated) this.emitJob(jobId, updated);
  }

  private assertCloneNarrationRefAudio(jobId: string, workDir: string): string {
    const refAudio = this.db.getAssetByRole(jobId, 'ref_audio');
    const refAudioAbs = refAudio ? join(workDir, refAudio.relPath) : null;
    if (!refAudio || !refAudioAbs || !existsSync(refAudioAbs)) {
      throw new Error('克隆旁白模式需要先上传参考声音文件 (ref_audio)，当前未检测到有效音频文件，请上传后再试。');
    }
    return refAudioAbs;
  }

  async runVoiceClonePreview(input: {
    jobId: string;
    refAudioPath: string;
    refAudioText?: string;
    previewText: string;
    ttsModel?: string;
    signal?: AbortSignal;
  }): Promise<{ url: string; relPath: string; sizeBytes: number }> {
    assertNotAborted(input.signal);
    const job = this.db.getJob(input.jobId);
    if (!job) throw new Error('Job not found');
    const resolved = this.configStore.getResolved();
    if (!resolved.baseUrl || !resolved.apiKey) {
      throw new Error('请先在设置中配置 MaaS Base URL 与 API Key');
    }

    const ttsModel = input.ttsModel?.trim() || job.models.tts || resolved.defaults.tts;
    if (!ttsModel) throw new Error('请先选择声音克隆模型');

    const trimmedPreview = input.previewText.trim();
    if (!trimmedPreview) {
      throw new Error('试听文案不能为空');
    }
    if (trimmedPreview.length > 1000) {
      throw new Error('试听文案过长，最多支持 1000 字');
    }

    const refAudioSha256 = existsSync(input.refAudioPath) ? sha256File(input.refAudioPath) : '';
    const previewHash = sha256Json({
      baseUrl: resolved.baseUrl,
      ttsModel,
      refAudioSha256,
      refAudioText: input.refAudioText?.trim() ?? '',
      previewText: trimmedPreview,
    });
    const inputsDir = join(job.workDir, 'inputs');
    mkdirSync(inputsDir, { recursive: true });
    const filename = `cloned-preview-${previewHash}.wav`;
    const outRel = `inputs/${filename}`;
    const outAbs = join(job.workDir, outRel);
    const txtAbs = join(inputsDir, `cloned-preview-${previewHash}.txt`);
    const jobFileAbs = `${outAbs}.maas-job.json`;

    // Reuse a completed non-empty cached preview WAV for identical inputs instead of calling paid TTS again.
    let hasJobFile = false;
    try {
      lstatSync(jobFileAbs);
      hasJobFile = true;
    } catch (err) {
      hasJobFile = (err as NodeJS.ErrnoException)?.code !== 'ENOENT';
    }
    if (!hasJobFile) {
      let cachedSize = 0;
      try {
        const st = lstatSync(outAbs);
        if (!st.isSymbolicLink() && st.isFile() && st.size > 0) {
          cachedSize = st.size;
        }
      } catch {
        cachedSize = 0;
      }
      if (cachedSize > 0) {
        const existingAsset = this.db.getAssetByRole(job.id, 'cloned_preview');
        const assetReplaced =
          !existingAsset || existingAsset.relPath !== outRel || existingAsset.sizeBytes !== cachedSize;
        const asset = assetReplaced
          ? this.db.upsertAsset({
              id: randomUUID(),
              jobId: job.id,
              role: 'cloned_preview',
              filename,
              relPath: outRel,
              mime: 'audio/wav',
              sizeBytes: cachedSize,
            })
          : existingAsset;
        const latest = this.db.getJob(job.id);
        if (latest) {
          const currentUrl = latest.result?.previewWavUrl?.split('?')[0];
          if (assetReplaced || currentUrl !== asset.url) {
            const updated = this.db.updateJob(job.id, {
              result: { ...(latest.result ?? {}), previewWavUrl: `${asset.url}?v=${Date.now()}` },
            });
            if (updated) this.emitJob(job.id, updated);
          }
        }
        this.log(job.id, 'info', 'upload', '复用已生成的声音克隆试听缓存。');
        return { url: asset.url, relPath: outRel, sizeBytes: cachedSize };
      }
    }

    let ttsReservation: ReturnType<WorkbenchDb['reserveBudgetBatch']>[number] | undefined;
    let ttsSettled = false;
    let removeJobFile = false;
    try {
      assertNotAborted(input.signal);
      writeFileSync(txtAbs, trimmedPreview, 'utf8');

      const env = buildToolEnv(
        resolved,
        { ...job.models, tts: ttsModel },
        input.refAudioPath,
        input.refAudioText,
        job.workDir,
      );

      assertNotAborted(input.signal);
      ttsReservation = this.db.reserveBudgetBatch(
        [{ jobId: job.id, unitId: 'tts:preview', billableUnits: 1 }],
        resolved.budget,
      )[0];
      const res = await this.runner(process.execPath, [resolved.tools.ttsAdapterPath, txtAbs, outAbs], {
        cwd: job.workDir,
        env,
        signal: input.signal,
        redact: resolved.apiKey,
      }).catch((err) => {
        if (ttsReservation && !ttsSettled) {
          this.db.settleBudgetReservation(ttsReservation.id, 'orphaned_unknown');
          ttsSettled = true;
        }
        throw err;
      });
      if (res.code !== 0 || !existsSync(outAbs)) {
        if (ttsReservation && !ttsSettled) {
          const definiteNoCharge =
            res.code !== 0 && !input.signal?.aborted && isDefiniteNoChargeFailure(res);
          this.db.settleBudgetReservation(
            ttsReservation.id,
            definiteNoCharge ? 'released' : 'orphaned_unknown',
          );
          ttsSettled = true;
        }
        if (input.signal?.aborted) {
          // Keep .maas-job.json on cancel/abort so retrying identical inputs resumes instead of double-billing.
          throw createCancelledError();
        }
        // Keep .maas-job.json on timeout/retryable failures so the next attempt resumes instead of double-billing.
        throw new Error(res.stderr.trim() || `声音克隆试听失败 (exit ${res.code})`);
      }

      const sizeBytes = statSync(outAbs).size;
      if (sizeBytes <= 0) {
        if (ttsReservation && !ttsSettled) {
          this.db.settleBudgetReservation(ttsReservation.id, 'orphaned_unknown');
          ttsSettled = true;
        }
        rmSync(outAbs, { force: true });
        throw new Error('声音克隆试听输出文件为空');
      }

      if (ttsReservation && !ttsSettled) {
        this.db.settleBudgetReservation(ttsReservation.id, 'committed');
        ttsSettled = true;
      }

      // tts.mjs already deleted .maas-job.json on exit 0; persist the paid WAV even if abort raced right at completion.
      removeJobFile = true;
      if (!this.db.getJob(job.id)) {
        throw new Error('Job not found');
      }

      const asset = this.db.upsertAsset({
        id: randomUUID(),
        jobId: job.id,
        role: 'cloned_preview',
        filename,
        relPath: outRel,
        mime: 'audio/wav',
        sizeBytes,
      });

      const previewWavUrl = `${asset.url}?v=${Date.now()}`;
      const latest = this.db.getJob(job.id);
      if (latest) {
        const updated = this.db.updateJob(job.id, {
          result: { ...(latest.result ?? {}), previewWavUrl },
        });
        if (updated) this.emitJob(job.id, updated);
      }
      return { url: asset.url, relPath: outRel, sizeBytes };
    } finally {
      rmSync(txtAbs, { force: true });
      if (removeJobFile) {
        rmSync(jobFileAbs, { force: true });
      }
    }
  }

  /**
   * Pre-TTS synthesis stage for audio-driven lip-sync editing (inputs/dub-target.wav).
   * Cached deterministically by sha256Json([beats.map(b => b.newText), refAudioSha256, refAudioText, ttsModel, baseUrl]).
   */
  async prepareDubTargetAudio(input: {
    jobId: string;
    refAudioPath: string;
    refAudioText: string;
    ttsModel?: string;
    force?: boolean;
    signal?: AbortSignal;
  }): Promise<{
    url: string;
    relPath: string;
    sizeBytes: number;
    cacheKey: string;
    dubAudioSha256: string;
    cached: boolean;
  }> {
    assertNotAborted(input.signal);
    const job = this.db.getJob(input.jobId);
    if (!job) throw new Error('Job not found');
    if (!job.plan) throw new Error('请先完成拆解与脚本规划');
    const resolved = this.configStore.getResolved();
    if (!resolved.baseUrl || !resolved.apiKey) {
      throw new Error('请先在设置中配置 MaaS Base URL 与 API Key');
    }
    const ttsModel = input.ttsModel?.trim() || job.models.tts || resolved.defaults.tts;
    if (!ttsModel) throw new Error('请先选择声音克隆模型');
    const activeBeats = job.plan.beats
      .map((beat) => ({ beat, text: unmarkCaptionText(beat.newText).trim() }))
      .filter((row) => row.text.length > 0);
    if (activeBeats.length === 0) throw new Error('目标配音文案为空，请先填写至少一条台词');
    const refAudioSt = lstatSync(input.refAudioPath, { throwIfNoEntry: false });
    if (!refAudioSt || refAudioSt.isSymbolicLink() || !refAudioSt.isFile() || refAudioSt.size <= 0) {
      throw new Error('参考声音文件缺失或非法，请重新上传后再合成目标配音。');
    }
    const refAudioSha256 = sha256File(input.refAudioPath);
    const cacheKey = computeDubTargetCacheKey({
      beats: job.plan.beats,
      refAudioSha256,
      refAudioText: input.refAudioText,
      ttsModel,
      baseUrl: resolved.baseUrl,
    });
    const inputsDir = join(job.workDir, 'inputs');
    mkdirSync(inputsDir, { recursive: true });
    const outAbs = join(job.workDir, DUB_TARGET_REL);
    const keyAbs = join(job.workDir, DUB_TARGET_KEY_REL);
    const txtAbs = join(job.workDir, DUB_TARGET_TXT_REL);
    const keyPrefix = cacheKey.slice(0, 12);
    const stagingAbs = join(inputsDir, `dub-target-${keyPrefix}.wav`);
    const needsTimelineAlign =
      resolved.tools.ffmpegAvailable &&
      (activeBeats.length >= 2 || activeBeats[0]!.beat.startSec >= 0.05);

    const cached = !input.force ? readCachedDubTarget(job.workDir, cacheKey) : null;
    if (cached) {
      const existingAsset = this.db.getAssetByRole(job.id, 'dub_target');
      const asset =
        !existingAsset || existingAsset.relPath !== DUB_TARGET_REL || existingAsset.sizeBytes !== cached.sizeBytes
          ? this.db.upsertAsset({
              id: randomUUID(),
              jobId: job.id,
              role: 'dub_target',
              filename: 'dub-target.wav',
              relPath: DUB_TARGET_REL,
              mime: 'audio/wav',
              sizeBytes: cached.sizeBytes,
            })
          : existingAsset;
      const latest = this.db.getJob(job.id);
      if (latest && latest.result?.dubTargetUrl?.split('?')[0] !== asset.url) {
        const updated = this.db.updateJob(job.id, {
          result: { ...(latest.result ?? {}), dubTargetUrl: `${asset.url}?v=${Date.now()}` },
        });
        if (updated) this.emitJob(job.id, updated);
      }
      this.log(job.id, 'info', 'plan', '复用已合成的音驱目标配音缓存 (inputs/dub-target.wav)。');
      return {
        url: asset.url,
        relPath: DUB_TARGET_REL,
        sizeBytes: cached.sizeBytes,
        cacheKey,
        dubAudioSha256: cached.sha256,
        cached: true,
      };
    }

    const env = buildToolEnv(
      resolved,
      { ...job.models, tts: ttsModel },
      input.refAudioPath,
      input.refAudioText,
      job.workDir,
    );
    const cleanupFiles: string[] = [];
    let promoted = false;
    const synthOne = async (unitId: string, text: string, targetWav: string, targetTxt: string, allowReuse: boolean) => {
      const targetSidecar = `${targetWav}.maas-job.json`;
      const existingSt = lstatSync(targetWav, { throwIfNoEntry: false });
      const hasPendingSidecar = Boolean(lstatSync(targetSidecar, { throwIfNoEntry: false }));
      if (allowReuse && !hasPendingSidecar && existingSt && !existingSt.isSymbolicLink() && existingSt.isFile() && existingSt.size > 0) {
        return;
      }
      let reservation: ReturnType<WorkbenchDb['reserveBudgetBatch']>[number] | undefined;
      let settled = false;
      try {
        assertNotAborted(input.signal);
        writeFileSync(targetTxt, text, 'utf8');
        reservation = this.db.reserveBudgetBatch(
          [{ jobId: job.id, unitId, billableUnits: 1 }],
          resolved.budget,
        )[0];
        const res = await this.runner(process.execPath, [resolved.tools.ttsAdapterPath, targetTxt, targetWav], {
          cwd: job.workDir,
          env,
          signal: input.signal,
          redact: resolved.apiKey,
        });
        if (res.code !== 0 || !existsSync(targetWav) || statSync(targetWav).size <= 0) {
          if (reservation && !settled) {
            const definiteNoCharge =
              res.code !== 0 && !input.signal?.aborted && isDefiniteNoChargeFailure(res);
            this.db.settleBudgetReservation(
              reservation.id,
              definiteNoCharge ? 'released' : 'orphaned_unknown',
            );
            settled = true;
          }
          if (input.signal?.aborted) throw createCancelledError();
          throw new Error(res.stderr.trim() || `目标配音合成失败 (exit ${res.code})`);
        }
        if (reservation && !settled) {
          this.db.settleBudgetReservation(reservation.id, 'committed');
          settled = true;
        }
        cleanupFiles.push(targetSidecar);
      } catch (err) {
        if (reservation && !settled) {
          this.db.settleBudgetReservation(reservation.id, 'orphaned_unknown');
          settled = true;
        }
        throw err;
      } finally {
        rmSync(targetTxt, { force: true });
      }
    };

    try {
      if (!needsTimelineAlign) {
        const joinedText = activeBeats.map((r) => r.text).join('\n');
        await synthOne('tts:dub-target', joinedText, stagingAbs, txtAbs, false);
      } else {
        const beatStems: Array<{ path: string; startMs: number; endSec: number }> = [];
        for (const row of activeBeats) {
          const stemWav = join(inputsDir, `dub-beat-${keyPrefix}-${row.beat.index}.wav`);
          const stemTxt = join(inputsDir, `dub-beat-${keyPrefix}-${row.beat.index}.txt`);
          await synthOne(`tts:dub-beat-${row.beat.index}`, row.text, stemWav, stemTxt, !input.force);
          beatStems.push({
            path: stemWav,
            startMs: Math.max(0, Math.round(row.beat.startSec * 1000)),
            endSec: Math.max(row.beat.startSec, row.beat.endSec),
          });
        }
        const totalDurSec = Math.max(
          0.5,
          Number.isFinite(job.plan.referenceDurationSec) ? job.plan.referenceDurationSec : 0,
          ...beatStems.map((s) => s.endSec),
        );
        const ffArgs: string[] = [
          '-y', '-loglevel', 'error',
          '-f', 'lavfi', '-t', totalDurSec.toFixed(4), '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000',
        ];
        const filterParts: string[] = [];
        const mixInputs: string[] = ['[0:a]'];
        for (const [idx, stem] of beatStems.entries()) {
          ffArgs.push('-i', stem.path);
          const lbl = `b${idx}`;
          filterParts.push(
            `[${idx + 1}:a]aformat=sample_rates=48000:channel_layouts=stereo,adelay=${stem.startMs}|${stem.startMs}[${lbl}]`,
          );
          mixInputs.push(`[${lbl}]`);
        }
        filterParts.push(
          `${mixInputs.join('')}amix=inputs=${mixInputs.length}:duration=first:dropout_transition=0:normalize=0[aout]`,
        );
        ffArgs.push(
          '-filter_complex', filterParts.join(';'),
          '-map', '[aout]',
          '-t', totalDurSec.toFixed(4),
          '-ar', '48000', '-ac', '2', '-c:a', 'pcm_s16le',
          stagingAbs,
        );
        const muxRes = await this.runner(resolved.tools.ffmpegBin, ffArgs, {
          cwd: job.workDir,
          env: stripApiSecrets(process.env),
          signal: input.signal,
          redact: resolved.apiKey,
        });
        if (muxRes.code !== 0 || !existsSync(stagingAbs) || statSync(stagingAbs).size <= 44) {
          throw new Error(`对齐目标配音时间轴失败: ${muxRes.stderr.trim() || `ffmpeg exit ${muxRes.code}`}`);
        }
        for (const stem of beatStems) cleanupFiles.push(stem.path);
      }

      // Drop stale cache key before atomic rename so an interrupted swap never serves new bytes under an old key.
      rmSync(keyAbs, { force: true });
      renameSync(stagingAbs, outAbs);
      promoted = true;
      atomicWriteFsync(keyAbs, cacheKey, 0o600);
      if (!this.db.getJob(job.id)) throw new Error('Job not found');
      const verified = resolveInsideRegularFile(job.workDir, DUB_TARGET_REL);
      if (!verified) throw new Error('目标配音文件落盘校验失败');
      const dubAudioSha256 = sha256File(verified.absPath);
      const asset = this.db.upsertAsset({
        id: randomUUID(),
        jobId: job.id,
        role: 'dub_target',
        filename: 'dub-target.wav',
        relPath: DUB_TARGET_REL,
        mime: 'audio/wav',
        sizeBytes: verified.sizeBytes,
      });
      const latest = this.db.getJob(job.id);
      if (latest) {
        const updated = this.db.updateJob(job.id, {
          result: { ...(latest.result ?? {}), dubTargetUrl: `${asset.url}?v=${Date.now()}` },
        });
        if (updated) this.emitJob(job.id, updated);
      }
      this.log(job.id, 'info', 'plan', '音驱目标配音已合成 (inputs/dub-target.wav)，可试听确认后发起预检。');
      return {
        url: asset.url,
        relPath: DUB_TARGET_REL,
        sizeBytes: verified.sizeBytes,
        cacheKey,
        dubAudioSha256,
        cached: false,
      };
    } finally {
      if (!promoted && stagingAbs !== outAbs) rmSync(stagingAbs, { force: true });
      for (const f of cleanupFiles) rmSync(f, { force: true });
    }
  }

  async generateAnchorImage(
    jobId: string,
    opts: {
      prompt?: string;
      strategy?: AnchorStrategy;
      imageModel?: string;
      signal?: AbortSignal;
      skipJobEmit?: boolean;
    } = {},
  ): Promise<{ anchorUrl: string; prompt: string }> {
    assertNotAborted(opts.signal);
    const job = this.db.getJob(jobId);
    if (!job) throw new Error('Job not found');
    const resolved = this.configStore.getResolved();
    const personAsset = this.db.getAssetByRole(jobId, 'person_image');
    if (!personAsset) throw new Error('请先上传人物参考图');

    const personAbs = join(job.workDir, personAsset.relPath);
    if (!existsSync(personAbs)) throw new Error('人物参考图文件不存在，请重新上传');

    const strategy = opts.strategy ?? job.anchorStrategy;
    if (strategy === 'source_edit' || job.anchorStrategy === 'source_edit') throw new Error('原视频编辑直接使用目标图，无需生成定妆照。');
    const imageModel = opts.imageModel?.trim() || job.models.image || resolved.defaults.image;
    const hasExplicitPrompt = opts.prompt !== undefined;
    const effectivePrompt = hasExplicitPrompt ? opts.prompt!.trim() : (job.plan?.anchorPrompt ?? '').trim();
    const aspect = job.plan?.aspect || '9:16';

    const anchorRel = 'project/assets/host-anchor.png';
    const anchorAbs = join(job.workDir, anchorRel);
    mkdirSync(join(job.workDir, 'project/assets'), { recursive: true });
    mkdirSync(join(job.workDir, 'inputs'), { recursive: true });

    const personSha256 = sha256File(personAbs);
    const anchorKey = sha256Json({
      baseUrl: resolved.baseUrl,
      personSha256,
      strategy,
      anchorPrompt: effectivePrompt,
      imageModel,
      aspect,
    });
    const token = randomUUID();
    const reqPath = join(job.workDir, `inputs/anchor-req-${token}.json`);
    // Deterministic staging filename keyed by anchorKey so gen.mjs preserves/resumes
    // `${tmpAnchor}.job.json` across timeout/cancel/restart retries without duplicate billing.
    const tmpAnchor = `${anchorAbs}.gen-${anchorKey.slice(0, 16)}.tmp`;
    const tmpAnchorPng = `${tmpAnchor}.${token}.png`;
    let genSucceeded = false;
    let committed = false;
    let keepTmpAnchor = false;
    let preservedPaidPath: string | null = null;
    const preservePaidAnchor = (): string | null => {
      if (!genSucceeded || committed) return preservedPaidPath;
      if (preservedPaidPath) return preservedPaidPath;
      if (!existsSync(tmpAnchor)) return null;
      let size = 0;
      try {
        size = statSync(tmpAnchor).size;
      } catch {
        return null;
      }
      if (size <= 0) return null;
      const fmt = detectImageFormat(tmpAnchor);
      const ext = fmt === 'jpeg' ? 'jpg' : fmt === 'webp' ? 'webp' : fmt === 'png' ? 'png' : 'bin';
      const recoveredAbs = `${anchorAbs}.gen-${anchorKey.slice(0, 16)}.paid.${ext}`;
      keepTmpAnchor = true;
      try {
        renameSync(tmpAnchor, recoveredAbs);
        preservedPaidPath = recoveredAbs;
      } catch {
        // Keep tmpAnchor in place rather than deleting a paid image.
        preservedPaidPath = tmpAnchor;
      }
      this.log(
        jobId,
        'warn',
        'anchor',
        `定妆照后续处理失败，已付费生成的原始文件已保留至 ${preservedPaidPath}，请勿重复付费生成。`,
      );
      return preservedPaidPath;
    };

    try {
      if (strategy === 'raw_original') {
        copyFileSync(personAbs, tmpAnchor);
      } else {
        if (!resolved.baseUrl || !resolved.apiKey || !imageModel) {
          throw new Error('生成定妆照需要配置 MaaS 地址、API Key 和生图模型');
        }
        assertNotAborted(opts.signal);
        writeFileSync(
          reqPath,
          JSON.stringify({
            prompt:
              effectivePrompt ||
              `保持参考图人物五官、发型、配饰与服装一致，背景自然契合与${job.topic.trim() || '当前视频主题'}相关的真实环境氛围、光线与道具细节，${aspect} 写实摄影风格，仅描绘纯视觉画面，严禁在画面中生成任何文字、标题、标语、招牌、字幕、水印或AI角标。`,
            aspect,
            images: [personAbs],
          }),
          'utf8',
        );
        const env = buildToolEnv(resolved, { ...job.models, image: imageModel }, null, undefined, job.workDir);
        assertNotAborted(opts.signal);
        const anchorReservation = this.db.reserveBudgetBatch(
          [{ jobId, unitId: 'anchor:image', billableUnits: 1 }],
          resolved.budget,
        )[0];
        let anchorSettled = false;
        this.log(jobId, 'info', 'anchor', `正在调用 ${imageModel} 生成人物定妆照 (${aspect})...`);
        const res = await this.runner(process.execPath, [resolved.tools.genAdapterPath, 'image', reqPath, tmpAnchor], {
          cwd: job.workDir,
          env,
          signal: opts.signal,
          redact: resolved.apiKey,
        }).catch((err) => {
          if (anchorReservation && !anchorSettled) {
            this.db.settleBudgetReservation(anchorReservation.id, 'orphaned_unknown');
            anchorSettled = true;
          }
          throw err;
        });
        if (res.code !== 0 || !existsSync(tmpAnchor)) {
          if (anchorReservation && !anchorSettled) {
            const definiteNoCharge =
              res.code !== 0 && !opts.signal?.aborted && isDefiniteNoChargeFailure(res);
            this.db.settleBudgetReservation(
              anchorReservation.id,
              definiteNoCharge ? 'released' : 'orphaned_unknown',
            );
            anchorSettled = true;
          }
          assertNotAborted(opts.signal);
          throw new Error(`定妆照生成失败: ${res.stderr.trim() || res.stdout.trim()}`);
        }
        let rawSizeBytes = 0;
        try {
          rawSizeBytes = statSync(tmpAnchor).size;
        } catch {
          rawSizeBytes = 0;
        }
        if (rawSizeBytes <= 0) {
          rmSync(tmpAnchor, { force: true });
          if (anchorReservation && !anchorSettled) {
            this.db.settleBudgetReservation(anchorReservation.id, 'orphaned_unknown');
            anchorSettled = true;
          }
          throw new Error('定妆照输出文件为空');
        }
        if (anchorReservation && !anchorSettled) {
          this.db.settleBudgetReservation(anchorReservation.id, 'committed');
          anchorSettled = true;
        }
        genSucceeded = true;
      }

      const detectedFmt = detectImageFormat(tmpAnchor);
      if (detectedFmt === 'jpeg' || detectedFmt === 'webp') {
        if (!this.db.getJob(jobId)) {
          throw new Error('Job not found');
        }
        // For paid strategies (`strategy !== 'raw_original'`), gen.mjs has already exited 0 and
        // removed its .job.json sidecar; do NOT cancel the local PNG transcode on a late abort
        // so the paid image is always committed before assertNotAborted(opts.signal) propagates.
        const transcodeSignal =
          strategy === 'raw_original' ? opts.signal : AbortSignal.timeout(30_000);
        const transcodeRes = await this.runner(
          resolved.tools.ffmpegBin,
          ['-y', '-i', tmpAnchor, '-frames:v', '1', '-update', '1', '-f', 'image2', '-vcodec', 'png', tmpAnchorPng],
          {
            cwd: job.workDir,
            env: stripApiSecrets(process.env),
            signal: transcodeSignal,
            redact: resolved.apiKey,
          },
        );
        if (transcodeRes.code !== 0 || !existsSync(tmpAnchorPng)) {
          if (strategy === 'raw_original') assertNotAborted(opts.signal);
          throw new Error(`定妆照转码 PNG 失败: ${transcodeRes.stderr.trim() || transcodeRes.stdout.trim()}`);
        }
        renameSync(tmpAnchorPng, tmpAnchor);
      }

      const sizeBytes = statSync(tmpAnchor).size;
      if (sizeBytes <= 0) {
        throw new Error('定妆照输出文件为空');
      }

      if (!this.db.getJob(jobId)) {
        throw new Error('Job not found');
      }
      const anchorPromptFile = join(job.workDir, 'inputs/host-anchor-prompt.txt');
      renameSync(tmpAnchor, anchorAbs);
      committed = true;
      rmSync(`${tmpAnchor}.job.json`, { force: true });
      if (strategy === 'raw_original') {
        rmSync(anchorPromptFile, { force: true });
      } else {
        atomicWriteFsync(anchorPromptFile, effectivePrompt, 0o600);
      }
      const anchorKeyPayload: AnchorKeyMeta = {
        key: anchorKey,
        strategy,
        aspect,
        personSha256,
        imageModel,
      };
      atomicWriteFsync(join(job.workDir, 'inputs/host-anchor.key'), JSON.stringify(anchorKeyPayload), 0o600);

      // Always commit the DB record for a paid exit-0 image before propagating a late abort.
      if (!this.db.getJob(jobId)) {
        throw new Error('Job not found');
      }
      const asset = this.db.upsertAsset({
        id: randomUUID(),
        jobId,
        role: 'anchor_image',
        filename: 'host-anchor.png',
        relPath: anchorRel,
        mime: 'image/png',
        sizeBytes,
      });

      const latest = this.db.getJob(jobId);
      const nextPlan: JobPlan | null = latest?.plan
        ? { ...latest.plan, anchorPrompt: hasExplicitPrompt ? effectivePrompt : latest.plan.anchorPrompt }
        : null;
      const anchorUrl = `${asset.url}?v=${Date.now()}`;
      if (latest) {
        const updated = this.db.updateJob(jobId, {
          anchorStrategy: strategy,
          models: { ...latest.models, image: imageModel },
          plan: nextPlan,
          result: { ...(latest.result ?? {}), anchorImageUrl: anchorUrl,
            ...(latest.result?.quality?.visualStamp ? { quality: expireVisual(latest.result.quality) } : {}) },
        });
        if (updated && !opts.skipJobEmit) this.emitJob(jobId, updated);
      }
      assertNotAborted(opts.signal);
      this.log(jobId, 'info', 'anchor', '人物定妆照已更新。');
      return { anchorUrl, prompt: effectivePrompt };
    } catch (err) {
      const preserved = preservePaidAnchor();
      if (preserved) {
        const message = err instanceof Error ? err.message : String(err);
        if (!message.includes(preserved)) {
          throw new Error(
            `${message}。已付费生成的原始定妆照已保留至 ${preserved}，请勿重复付费生成，可本地转换或排查 ffmpeg 后恢复使用。`,
            { cause: err },
          );
        }
      }
      throw err;
    } finally {
      rmSync(reqPath, { force: true });
      if (!keepTmpAnchor) {
        rmSync(tmpAnchor, { force: true });
      }
      rmSync(tmpAnchorPng, { force: true });
    }
  }

  async runAnalyzeStage(jobId: string, signal: AbortSignal, confirmedRewriteModel = '', portraitEdit = false,
    director?: { model?: string; verifyConsent?: (actual: ResolvedWorkbenchConfig) => boolean },
    verifyRewriteConsent?: (actual: ResolvedWorkbenchConfig) => boolean): Promise<void> {
    const job = this.db.getJob(jobId);
    if (!job) return;

    let apiKeyForRedaction: string | undefined;
    try {
      const resolved = this.configStore.getResolved();
      apiKeyForRedaction = resolved.apiKey;
      const ffmpegBin = resolved.tools.ffmpegBin;
      assertNotAborted(signal);
      const refVideo = this.db.getAssetByRole(jobId, 'ref_video');
      if (!refVideo) throw new Error('请先上传参考视频');

      if (job.autoRun && job.voiceMode === 'clone_narration') {
        this.assertCloneNarrationRefAudio(jobId, job.workDir);
      }

      const effectiveModels = resolveEffectiveModels(job, resolved.defaults);
      const dub = isSourceDub(job.anchorStrategy, job.recipe);
      if (!dub && !effectiveModels.video && resolved.baseUrl && resolved.apiKey) {
        const catalog = await listGroupedModels(resolved.baseUrl, resolved.apiKey, this.fetchImpl, signal)
          .catch(() => undefined);
        assertNotAborted(signal);
        const preferred = catalog ? defaultVideoModel(catalog) : undefined;
        if (preferred) {
          effectiveModels.video = preferred;
          effectiveModels.videoResolution = pickSupportedVideoResolution(
            catalog?.meta?.[preferred],
            effectiveModels.videoResolution,
          );
          this.log(
            jobId,
            'info',
            'plan',
            `未指定视频模型，已默认选用平台默认视频模型 (${preferred} · ${effectiveModels.videoResolution})。`,
          );
        }
      }
      const env = buildToolEnv(resolved, effectiveModels, null, undefined, job.workDir);
      const localCliEnv = { ...stripApiSecrets(env), POPOST_API_KEY: '' };
      const ffmpegEnv = stripApiSecrets(process.env);

      // 1. Trim selected interval (content-hashed cache key + atomic .tmp write)
      this.setStage(jobId, 'analyzing', 'trim', signal);
      const refVideoAbs = join(job.workDir, refVideo.relPath);
      if (!existsSync(refVideoAbs)) throw new Error('参考视频文件不存在，请重新上传');

      const clipRel = 'inputs/ref-clip.mp4';
      const clipAbs = join(job.workDir, clipRel);
      const clipTmpAbs = `${clipAbs}.tmp`;
      const startSec = Math.max(0, job.trimStartSec);
      const rawSpanSec = Math.max(0, job.trimEndSec - startSec);
      if (job.anchorStrategy === 'source_edit') checkEditInputs(job, rawSpanSec, { allowHybridDuration: Boolean(job.recipe) });
      const spanSec = Math.max(3, rawSpanSec);
      if (rawSpanSec < 3) {
        this.log(
          jobId,
          'warn',
          'trim',
          `当前裁切时长 ${rawSpanSec.toFixed(2)}s 不足最短要求 (3.0s)，已自动扩展至 3.0s。`,
        );
      }
      if (spanSec > MAX_TOTAL_DURATION_SEC) {
        if (job.autoRun) {
          throw new Error(
            `当前裁切时长 ${spanSec.toFixed(1)}s 超过总时长上限 (${MAX_TOTAL_DURATION_SEC}s)，全自动模式已提前中止，未产生任何付费调用。请缩短裁切区间至 <= ${MAX_TOTAL_DURATION_SEC}s 后重试。`,
          );
        }
        this.log(
          jobId,
          'warn',
          'trim',
          `当前裁切时长 ${spanSec.toFixed(1)}s 超过总时长上限 (${MAX_TOTAL_DURATION_SEC}s)，进入生成前请缩短裁切区间至 ${MAX_TOTAL_DURATION_SEC}s 以内（已跳过自动生成定妆照以避免浪费额度）。`,
        );
      } else if (spanSec > MAX_SINGLE_CLIP_SEC) {
        this.log(
          jobId,
          'info',
          'trim',
          `当前裁切时长 ${spanSec.toFixed(1)}s 超过单段上限 (${MAX_SINGLE_CLIP_SEC}s)，将自动按句边界切分为多段（单段 <= ${MAX_SINGLE_CLIP_SEC}s）并在生成后拼接。`,
        );
      }

      const refVideoSha256 = sha256File(refVideoAbs);
      const editTrim = job.anchorStrategy === 'source_edit';
      const trimSpec = editTrim ? 'source-edit-cfr-v2' : 'v2';
      const trimKey = sha256Json({ refVideoSha256, startSec, spanSec, trimSpec });
      const trimKeyFile = join(job.workDir, 'inputs/ref-clip.key');

      const reuseTrim =
        existsSync(clipAbs) && existsSync(trimKeyFile) && readFileSync(trimKeyFile, 'utf8').trim() === trimKey;
      let editFps: number | undefined;
      if (!reuseTrim) {
        this.log(jobId, 'info', 'trim', `正在裁切参考片段 ${startSec.toFixed(1)}s - ${(startSec + spanSec).toFixed(1)}s...`);
        mkdirSync(join(job.workDir, 'inputs'), { recursive: true });
        rmSync(clipTmpAbs, { force: true });
        const refInfo = await probeMediaInfo(refVideoAbs, this.runner, ffmpegBin, resolved.apiKey, signal);
        assertNotAborted(signal);
        editFps = sourceEditFps(refInfo.fps);
        const clock = editTrim
          ? `,fps=${editFps},tpad=stop_mode=clone:stop=1,trim=end_frame=${Math.round(spanSec * editFps)}`
          : '';
        const trimArgs = [
          '-y',
          '-loglevel',
          'error',
          '-ss',
          String(startSec),
          '-t',
          String(spanSec),
          '-i',
          refVideoAbs,
          '-map',
          '0:V:0',
          '-map',
          '0:a:0?',
          '-sn',
          '-dn',
          '-vf',
          'scale=trunc(iw/2)*2:trunc(ih/2)*2' + clock,
          '-pix_fmt',
          'yuv420p',
          ...(!editTrim && refInfo.isVfr ? ['-fps_mode', 'cfr', '-r', String(safeFpsFromProbe(refInfo.fps))] : []),
          '-c:v',
          'libx264',
          '-crf',
          '18',
          '-c:a',
          'aac',
          '-ar',
          '48000',
          '-movflags',
          '+faststart',
          '-f',
          'mp4',
          clipTmpAbs,
        ];
        const trimRes = await this.runner(ffmpegBin, trimArgs, {
          cwd: job.workDir,
          env: ffmpegEnv,
          signal,
          redact: resolved.apiKey,
        });
        if (signal.aborted) {
          rmSync(clipTmpAbs, { force: true });
          throw createCancelledError();
        }
        if (trimRes.code !== 0 || !existsSync(clipTmpAbs)) {
          rmSync(clipTmpAbs, { force: true });
          throw new Error(`参考视频裁切失败: ${trimRes.stderr}`);
        }
        renameSync(clipTmpAbs, clipAbs);
        atomicWriteFsync(trimKeyFile, trimKey, 0o600);
      } else {
        this.log(jobId, 'info', 'trim', '复用已裁切的参考片段。');
      }
      assertNotAborted(signal);
      if (!this.db.getJob(jobId)) return;

      const prior = director && portraitEdit && reuseTrim ? reusablePortrait(job) : undefined;
      const clipAsset = prior?.clip ?? this.db.upsertAsset({
        id: randomUUID(),
        jobId,
        role: 'ref_clip',
        filename: 'ref-clip.mp4',
        relPath: clipRel,
        mime: 'video/mp4',
        sizeBytes: statSync(clipAbs).size,
      });

      // 2. Popost describe (always disable hosted sound analysis; skip speech if no local ASR)
      this.setStage(jobId, 'analyzing', 'describe', signal);
      const timelinePath = join(job.workDir, 'ref/timeline.md');
      const measurePath = join(job.workDir, 'ref/measure.json');
      const templateFile = join(job.workDir, 'template/template.json');
      const describeMarker = join(job.workDir, 'ref/.describe-key');
      const hasAsr = Boolean(resolved.tools.asrCmd);
      const hasOcr = Boolean(resolved.tools.ocrCmd);
      const asrKey = resolved.tools.asrCmd ? sha256Json(resolved.tools.asrCmd) : 'none';
      const ocrKey = resolved.tools.ocrCmd ? sha256Json(resolved.tools.ocrCmd) : 'none';
      const expectedDescribeKey = `${CUT_ANALYSIS_PREFIX}${trimKey}:${hasAsr ? 1 : 0}:${hasOcr ? 1 : 0}:${asrKey}:${ocrKey}`;
      const cachedDescribeKey = existsSync(describeMarker) ? readFileSync(describeMarker, 'utf8').trim() : '';
      const speechKind = job.voiceMode === 'clone_narration' ? 'narration' : 'on-camera';
      const speechKindMarker = join(job.workDir, 'template/.speech-kind');

      const speechFilePath = join(job.workDir, 'ref/speech.json');
      const isBadSpeechStatus = (status: unknown): status is string =>
        status === 'failed' || status === 'no-tool' || status === 'skipped';
      const cachedSpeech = readOptionalJson<{ status?: unknown; why?: unknown }>(speechFilePath);
      const needDescribe =
        !reuseTrim ||
        !existsSync(measurePath) ||
        !existsSync(timelinePath) ||
        cachedDescribeKey !== expectedDescribeKey ||
        (hasAsr && isBadSpeechStatus(cachedSpeech?.status));
      if (needDescribe) {
        // A failed template save after describe must not revive the previous shot map.
        rmSync(speechKindMarker, { force: true });
        // Remove stale ref/text.json before describe because Popost read.ts does not delete it when OCR is disabled.
        rmSync(join(job.workDir, 'ref/text.json'), { force: true });
        const describeArgs = [
          resolved.tools.cliPath,
          'video',
          'describe',
          clipAbs,
          '--out',
          'ref',
          '--project',
          'project',
          '--no-sound-analysis',
        ];
        if (!hasAsr) {
          describeArgs.push('--no-speech');
          this.log(
            jobId,
            'warn',
            'describe',
            '未检测到本地 ASR 工具 (POPOST_ASR_CMD)，本次拆解将附带 --no-speech 跳过语音转写，仅提取画面与 OCR 字幕。',
          );
        }
        this.log(jobId, 'info', 'describe', '正在执行本地拆解（镜头测量 + OCR 字幕 + 语音分析）...');
        const descRes = await this.runner(process.execPath, describeArgs, {
          cwd: job.workDir,
          env: localCliEnv,
          signal,
          redact: resolved.apiKey,
          onStderrLine: (line) => this.log(jobId, 'progress', 'describe', line),
        });
        assertNotAborted(signal);
        if (descRes.code !== 0) {
          throw new Error(`视频拆解失败: ${descRes.stderr || descRes.stdout.slice(-300)}`);
        }
        const parsedDesc = parseLastJsonObject<{
          speechKind?: { status?: string };
          leftOut?: Array<{ part?: string; because?: string }>;
        }>(descRes.stdout);
        const diskSpeech = readOptionalJson<{ status?: unknown; why?: unknown }>(speechFilePath);
        const diskSpeechBad = hasAsr && isBadSpeechStatus(diskSpeech?.status);
        const unverifiedMissingSpeech = hasAsr && diskSpeech === null && parsedDesc === null;
        const speechFailed =
          diskSpeechBad ||
          unverifiedMissingSpeech ||
          (hasAsr &&
            (parsedDesc?.speechKind?.status === 'failed' ||
              parsedDesc?.leftOut?.some((item) => item?.part === 'speech') === true));
        if (speechFailed) {
          const diskWhy = typeof diskSpeech?.why === 'string' && diskSpeech.why.trim() ? diskSpeech.why.trim() : '';
          const reason =
            diskWhy ||
            parsedDesc?.leftOut?.find((item) => item?.part === 'speech')?.because ||
            (unverifiedMissingSpeech
              ? 'describe 输出无法解析且缺少 ref/speech.json，无法确认语音转写成功'
              : diskSpeechBad
                ? `ref/speech.json 状态异常 (${String(diskSpeech?.status)})`
                : '本地 ASR 语音转写失败');
          rmSync(describeMarker, { force: true });
          throw new Error(`视频拆解中语音转写失败（未缓存残缺结果）: ${reason}`);
        }
        mkdirSync(join(job.workDir, 'ref'), { recursive: true });
        atomicWriteFsync(describeMarker, expectedDescribeKey, 0o600);
      } else {
        this.log(jobId, 'info', 'describe', '复用已完成的视频拆解产物。');
      }

      const cachedKey = existsSync(speechKindMarker) ? readFileSync(speechKindMarker, 'utf8').trim() : '';
      const expectedTemplateKey = `${trimKey}:${speechKind}`;
      if (needDescribe || !existsSync(templateFile) || cachedKey !== expectedTemplateKey) {
        const kindRes = await this.runner(
          process.execPath,
          [resolved.tools.cliPath, 'video', 'speech-kind', 'confirm', 'ref', '--all', speechKind],
          { cwd: job.workDir, env: localCliEnv, signal, redact: resolved.apiKey },
        );
        assertNotAborted(signal);
        if (kindRes.code !== 0) {
          throw new Error(`确认语音类型失败: ${kindRes.stderr || kindRes.stdout.slice(-300)}`);
        }

        if (editTrim && editFps === undefined) {
          const clipInfo = await probeMediaInfo(clipAbs, this.runner, ffmpegBin, resolved.apiKey, signal);
          assertNotAborted(signal);
          editFps = Math.round(safeFpsFromProbe(clipInfo.fps));
        }
        const tplRes = await this.runner(
          process.execPath,
          [
            resolved.tools.cliPath,
            'video',
            'template',
            'save',
            'ref',
            '--out',
            'template',
            '--name',
            'remake',
            ...(editTrim && editFps ? ['--fps', String(editFps)] : []),
          ],
          { cwd: job.workDir, env: localCliEnv, signal, redact: resolved.apiKey },
        );
        assertNotAborted(signal);
        if (tplRes.code !== 0) {
          throw new Error(`模板保存失败: ${tplRes.stderr || tplRes.stdout.slice(-300)}`);
        }
        mkdirSync(join(job.workDir, 'template'), { recursive: true });
        atomicWriteFsync(speechKindMarker, expectedTemplateKey, 0o600);
      } else {
        this.log(jobId, 'info', 'describe', '复用已匹配的模板产物。');
      }

      // 3. Structured Popost reader (template.json + slots.json + measure.json + inset.json, timeline.md fallback)
      this.setStage(jobId, 'analyzing', 'plan', signal);
      const structured = readStructuredAnalysis(job.workDir);

      let canvasWidth = structured.canvasWidth;
      let canvasHeight = structured.canvasHeight;
      if (!canvasWidth || !canvasHeight) {
        const probed = await probeMediaInfo(clipAbs, this.runner, ffmpegBin, resolved.apiKey, signal);
        assertNotAborted(signal);
        canvasWidth = canvasWidth ?? probed.width ?? 1080;
        canvasHeight = canvasHeight ?? probed.height ?? 1920;
      }
      const targetAspect = nearestAspectRatio(canvasWidth, canvasHeight);
      const refDurationSec = Number((structured.durationSec ?? spanSec).toFixed(2));
      assertNotAborted(signal);
      const wave2Job = this.db.getJob(jobId);
      const wave2Prep =
        wave2Job?.recipe && (wave2Job.recipe.captionErase.enabled || wave2Job.recipe.audioMix.mode !== 'keep_original')
          ? await prepareWave2AnalyzeAssets({
              job: wave2Job,
              recipe: wave2Job.recipe,
              clipAbs,
              tools: resolved.tools,
              runner: this.runner,
              options: { cwd: job.workDir, env: ffmpegEnv, signal, redact: resolved.apiKey },
              onLog: (level, stage, message) => this.log(jobId, level, stage, message),
            })
          : {};
      assertNotAborted(signal);
      const latestAfterWave2 = this.db.getJob(jobId);
      if (!latestAfterWave2 || latestAfterWave2.status === 'cancelled') return;
      if (wave2Prep.updatedRecipe || wave2Prep.captionEraseApplied) {
        this.db.updateJob(jobId, {
          ...(wave2Prep.updatedRecipe ? { recipe: wave2Prep.updatedRecipe } : {}),
          ...(wave2Prep.captionEraseApplied
            ? { result: { ...(latestAfterWave2.result ?? {}), captionEraseApplied: wave2Prep.captionEraseApplied } }
            : {}),
        });
      }
      const speakingRanges =
        structured.shotRanges && structured.shotRanges.length > 0
          ? structured.shotRanges.map((r) => ({ fromSec: r.startSec, toSec: r.endSec }))
          : [{ fromSec: 0, toSec: refDurationSec }];
      const speakingMap =
        latestAfterWave2.recipe && latestAfterWave2.recipe.audioMix.mode !== 'keep_original'
          ? await detectShotSpeakingOnCamera({
              clipAbs,
              workDir: job.workDir,
              shotRanges: speakingRanges,
              tools: resolved.tools,
              runner: this.runner,
              options: { cwd: job.workDir, env: ffmpegEnv, signal, redact: resolved.apiKey },
            })
          : {};
      assertNotAborted(signal);
      const hasAnySpeaking = Object.values(speakingMap).some(Boolean);
      if (job.anchorStrategy === 'source_edit') {
        const current = this.db.getJob(jobId);
        if (!current) return;
        if (prior) this.log(jobId, 'info', 'plan', '原片、头像和选区均未变化，复用已核对的人物轨迹。');
        else if (current.editBox) this.log(jobId, 'info', 'plan', '正在本地跟踪框选目标，检测需要保留的其他主体。');
        if (portraitEdit && !current.editBox) this.log(jobId, 'info', 'plan', '正在跨镜头定位前景人物并提取轮廓。');
        const track = prior?.track ?? await trackSelection(current, resolved.tools, this.runner, signal, portraitEdit);
        assertNotAborted(signal);
        const editClipAbs = join(job.workDir, effectiveSourceClipRel(current));
        const reference = await prepareReference(editClipAbs, canvasWidth, canvasHeight, ffmpegBin, this.runner,
          { cwd: job.workDir, env: ffmpegEnv, signal, redact: resolved.apiKey });
        if (reference) this.log(jobId, 'info', 'plan',
          `模型输入已适配至 ${reference.width}×${reference.height}，本地合成保留 ${canvasWidth}×${canvasHeight}。`);
        assertNotAborted(signal);
        const updatedRecipe = current.recipe ? structuredClone(current.recipe) : undefined;
        let resolvedMulti: ReturnType<typeof resolveMultiLayerStrategy> | undefined;
        const layerTracks: Record<string, NonNullable<JobPlan['editTrack']>> = {};
        if (updatedRecipe && updatedRecipe.layers.length > 1) {
          for (const layer of updatedRecipe.layers) {
            const wantPortrait = layer.kind === 'person_head';
            if (layer.editBox) {
              const canReusePrimary =
                track &&
                current.editBox &&
                portraitEdit === wantPortrait &&
                JSON.stringify(layer.editBox) === JSON.stringify(current.editBox);
              if (canReusePrimary) {
                layerTracks[layer.id] = track;
              } else {
                const target = isPersonLayerKind(layer.kind) ? 'person' : 'object';
                const lTrack = await trackSelection(
                  { ...current, editTarget: target, editBox: layer.editBox },
                  resolved.tools,
                  this.runner,
                  signal,
                  wantPortrait,
                );
                if (lTrack) layerTracks[layer.id] = lTrack;
              }
            } else if (isPersonLayerKind(layer.kind) && resolved.tools.vision) {
              const autoJob: JobRecord = { ...current, editTarget: 'person', editBox: undefined };
              const lTrack = await trackSelection(autoJob, resolved.tools, this.runner, signal, true);
              if (lTrack) {
                layerTracks[layer.id] = lTrack;
                if (autoJob.editBox) layer.editBox = autoJob.editBox;
              }
            }
          }
          resolvedMulti = resolveMultiLayerStrategy(updatedRecipe, layerTracks);
          if (resolvedMulti.strategy === 'layered_mux') {
            const missingTrackLayer = updatedRecipe.layers.find((l) => !layerTracks[l.id]);
            if (missingTrackLayer) {
              throw new Error(
                `图层「${missingTrackLayer.label}」缺少框选跟踪区域，请返回步骤①在多主体框选中框出该主体后再分析。`,
              );
            }
          }
        }
        const jobForPlan: JobRecord = updatedRecipe ? { ...current, recipe: updatedRecipe } : current;
        const allowVoiceReplace = Boolean(jobForPlan.recipe && jobForPlan.recipe.audioMix.mode !== 'keep_original');
        const initial = sourceEditPlan(
          jobForPlan,
          refDurationSec,
          structured.shotCount,
          canvasWidth,
          canvasHeight,
          targetAspect,
          track,
          reference,
          portraitEdit,
          allowVoiceReplace ? structured.beats : undefined,
        );
        if (hasAnySpeaking && initial.shots[0]) {
          initial.shots[0].speakingOnCamera = true;
        }
        initial.editShotSpans =
          structured.shotRanges && structured.shotRanges.length > 0
            ? structured.shotRanges.map((r, idx) => ({
                shotIndex: idx,
                fromSec: r.startSec,
                toSec: r.endSec,
                ...(speakingMap[idx] ? { speakingOnCamera: true } : {}),
              }))
            : [
                {
                  shotIndex: 0,
                  fromSec: 0,
                  toSec: refDurationSec,
                  ...(hasAnySpeaking ? { speakingOnCamera: true } : {}),
                },
              ];
        if (updatedRecipe && updatedRecipe.layers.length > 1 && resolvedMulti) {
          initial.layerTracks = layerTracks;
          initial.layerPrompts = resolvedMulti.layerPrompts;
          initial.layerStrategyResolved = resolvedMulti.strategy;
          initial.layerConflictPolicy = resolvedMulti.conflictPolicy;
          initial.layerOverlapRatio = resolvedMulti.maxOverlapRatio;
          if (resolvedMulti.strategy === 'joint_single_call' && initial.shots[0]) {
            initial.shots[0].prompt = resolvedMulti.jointPrompt;
          }
        }
        validateTemplateForPlan(initial, job.workDir);
        if (director?.model) this.log(jobId, 'info', 'plan', '正在逐镜提取关键帧，交给视觉模型分析动作和遮挡。');
        const plan = director && portraitEdit ? await directPortrait({
          plan: initial, ranges: structured.shotRanges ?? [], clip: clipAbs, workDir: job.workDir, ffmpeg: ffmpegBin,
          config: resolved, runner: this.runner, fetchImpl: this.fetchImpl, signal, ...director,
        }) : initial;
        assertNotAborted(signal);
        if (plan.director?.warning) this.log(jobId, 'warn', 'plan', plan.director.warning);
        const editLayers = sourceEditLayers(plan, jobForPlan.recipe);
        const totalChars = plan.beats.reduce((sum, b) => sum + countTtsChars(b.newText), 0);
        const hybridEstimate = isHybridWindowJob(jobForPlan, plan);
        const hybridEstOpts = hybridEstimate ? buildHybridEstimateOptions(jobForPlan, plan) : undefined;
        const estimateOptions = hybridEstOpts ?? { sourceEdit: true, editNarration: true, editLayers };
        const estimate = await estimateProductionCost(resolved.baseUrl, resolved.apiKey, effectiveModels,
          plan.shots, job.voiceMode, totalChars, this.fetchImpl, signal, estimateOptions);
        assertNotAborted(signal);
        const latestBeforeSave = this.db.getJob(jobId) ?? current;
        this.db.updateJob(jobId, {
          models: effectiveModels,
          plan,
          estimate,
          ...(updatedRecipe ? { recipe: updatedRecipe } : {}),
          ...(portraitEdit && current.editBox && { editBox: current.editBox }),
          result: {
            refClipMp4Url: clipAsset.url,
            ...(latestBeforeSave.result?.previewWavUrl ? { previewWavUrl: latestBeforeSave.result.previewWavUrl } : {}),
            ...(wave2Prep.captionEraseApplied ? { captionEraseApplied: wave2Prep.captionEraseApplied } : {}),
          },
        });
        this.setStage(jobId, 'awaiting_confirm', 'plan', signal);
        if (hybridEstOpts) {
          const winCount = hybridEstOpts.editWindows.filter((w) => w.kind === 'local_edit').length;
          const reshootCount = hybridEstOpts.editWindows.filter((w) => w.kind === 'ai_reshoot').length;
          this.log(
            jobId,
            'info',
            'plan',
            `已拆解 ${plan.shotCount} 镜（混合多窗口：局部编辑 ${winCount} 段、AI 重拍 ${reshootCount} 镜）。请在步骤②核对逐镜策略与预估费用。`,
          );
          if (jobForPlan.recipe && jobForPlan.recipe.layers.length > 1 && plan.layerStrategyResolved === 'layered_mux') {
            this.log(jobId, 'info', 'plan', '已启用多窗口独立分层编辑（layered_mux）：窗内 ≥2 可见层自动走分层合成，单层退回单层精修，0 层直通原窗。');
          }
          if (hybridEstOpts.editWindows.some((w) => w.oversize)) {
            this.log(jobId, 'warn', 'plan', '存在超过 15s 的连续镜头；请在步骤②调整为「AI 重拍」或先拆分片段后再提交。');
          }
        } else {
          const editScope = editLayers.length ? `按 ${editLayers.length} 个图层分别编辑` : '整段编辑一次';
          this.log(jobId, 'info', 'plan', `已拆解 ${plan.shotCount} 镜。确认后将发送裁切原片（含原声）和目标图，${editScope}。`);
        }
        return;
      }
      const personAsset = dub ? null : this.db.getAssetByRole(jobId, 'person_image');

      this.log(
        jobId,
        'info',
        'plan',
        `拆解完成（${canvasWidth}×${canvasHeight} ${targetAspect} · ${structured.shotCount} 镜头 / ${structured.beats.length} 条字幕${structured.hasSplitScreen ? ' · 检测到分屏/画中画' : ''}），正在生成新主题卡点脚本...`,
      );

      const detectedLanguage = detectScriptLanguage(
        job.language,
        structured.beats,
        readTranscriptLanguage(job.workDir),
      );
      const rewriteConsentOk = !verifyRewriteConsent || verifyRewriteConsent(resolved);
      if (confirmedRewriteModel && !rewriteConsentOk) {
        this.log(jobId, 'warn', 'plan', '排队或分析期间 MaaS 供应商配置已变化，已跳过付费文案改写并回退本地模板；如需改写请重新确认。');
      }
      const rewritten = await rewriteScriptWithLlm(
        resolved.baseUrl,
        resolved.apiKey,
        rewriteConsentOk && confirmedRewriteModel === effectiveModels.llm ? confirmedRewriteModel : '',
        {
          topic: job.topic,
          beats: structured.beats,
          hasSplitScreen: structured.hasSplitScreen,
          anchorStrategy: job.anchorStrategy,
          hasPersonImage: Boolean(personAsset),
          aspect: targetAspect,
          language: detectedLanguage,
          signal,
        },
        this.fetchImpl,
      );
      assertNotAborted(signal);

      if (rewritten.fallbackReason) {
        this.log(jobId, 'warn', 'plan', `文案改写已回退或存在告警：${rewritten.fallbackReason}`);
      }

      const orientationDesc =
        targetAspect === '16:9' || targetAspect === '4:3'
          ? `横屏 ${targetAspect}`
          : targetAspect === '1:1'
            ? '方屏 1:1'
            : `竖屏 ${targetAspect}`;

      const brollAspect = structured.hasSplitScreen
        ? structured.insetBox
          ? nearestAspectRatio(canvasWidth * structured.insetBox[2], canvasHeight * structured.insetBox[3])
          : canvasWidth > canvasHeight
            ? nearestAspectRatio(canvasWidth * 0.46, canvasHeight)
            : nearestAspectRatio(canvasWidth, canvasHeight * 0.46)
        : targetAspect;
      const legacyShots = buildPlanShots({
        spanSec,
        targetAspect,
        orientationDesc,
        beats: rewritten.beats,
        hasSplitScreen: structured.hasSplitScreen,
        splitStartSec: structured.splitStartSec,
        splitEndSec: structured.splitEndSec,
        brollPrompt: rewritten.brollPrompt,
        brollAspect,
        ...(structured.extraWindows && structured.extraWindows.length > 0
          ? { extraWindows: structured.extraWindows }
          : {}),
      });

      const sourceTemplate = readOptionalJson<RawTemplateJson>(templateFile);
      const measurement = readOptionalJson<RawMeasureJson>(measurePath);
      const mapping = mapReferenceShots(sourceTemplate, legacyShots, job.topic, targetAspect, measurement);
      const { shots } = mapping;
      if (Object.keys(speakingMap).length > 0) {
        for (const s of shots) {
          const sStart = s.timelineStartSec ?? 0;
          const sEnd = s.timelineEndSec ?? sStart + s.seconds;
          const speaking = speakingRanges.some((r, idx) => Boolean(speakingMap[idx]) && r.toSec > sStart && r.fromSec < sEnd);
          if (speaking) s.speakingOnCamera = true;
        }
      }
      const noScript = !rewritten.beats.some((beat) => unmarkCaptionText(beat.newText).trim());
      const rewriteWarning = noScript
        ? job.voiceMode === 'clone_narration'
          ? '未识别到可用的口播或字幕，克隆旁白需要台词。请补充文案，或切换语音模式生成无口播画面。'
          : '未识别到可用的口播或字幕，已按主题规划无口播画面。请核对画面提示词，确认后再付费生成。'
        : confirmedRewriteModel ? rewritten.fallbackReason : '仅做本地拆解，保留参考文案。请在下方核对并改写台词。';
      let anchorPrompt = rewritten.anchorPrompt;
      if (noScript) {
        const subject = job.topic.trim() || '参考视频中的主体';
        anchorPrompt = `保持参考图中人物的外貌、服装与配饰，融入与${subject}相关的真实环境场景、光线与道具布置，${orientationDesc}写实摄影，仅描绘纯视觉画面，严禁在画面中生成任何文字、标题、标语、招牌、字幕、水印或AI角标。`;
        for (const shot of legacyShots.filter(isHostShot)) {
          const segment = shot.segmentIndex === undefined ? '' : `第 ${shot.segmentIndex + 1} 段，`;
          shot.prompt = `${orientationDesc}，${segment}围绕${subject}展示相关真实场景、道具与自然动作，保持主体和画面风格连贯，无文字、无标题、无字幕、无水印、无AI角标。`;
        }
      }
      const measuredSingleShot = addSingleShotCues(sourceTemplate, shots, measurement, job.topic);
      const captionShowAll =
        rewritten.beats.length > 0 && rewritten.beats.some((b) => b.shown === false);
      const plan: JobPlan = {
        planVersion: randomUUID(),
        referenceDurationSec: refDurationSec,
        canvasWidth,
        canvasHeight,
        aspect: targetAspect,
        maxClipSec: MAX_SINGLE_CLIP_SEC,
        shotCount: structured.shotCount,
        hasSplitScreen: structured.hasSplitScreen,
        ...(structured.hasSplitScreen
          ? { splitStartSec: structured.splitStartSec, splitEndSec: structured.splitEndSec }
          : {}),
        anchorPrompt,
        ...(rewriteWarning ? { rewriteWarning } : {}),
        ...(rewritten.partialRewrite ? { partialRewrite: true } : {}),
        detectedLanguage,
        ...(captionShowAll ? { captionShowAll: true } : {}),
        beats: rewritten.beats,
        ...(measuredSingleShot ? { measuredSingleShot } : {}),
        ...mapping,
      };

      const vision = localVision(resolved.tools, job.workDir, this.runner, signal, false, effectiveSourceClipRel(this.db.getJob(jobId) ?? job));
      if (vision && (plan.referenceShots || measuredSingleShot)) {
        const staged = await stageSubjects(plan, vision, !!personAsset, signal);
        if (!staged) this.log(jobId, 'warn', 'plan', '未取得完整的本地视觉提示，请核对主体与动作。');
      }
      const totalChars = rewritten.beats.reduce((sum, b) => sum + countTtsChars(b.newText), 0);
      const includeAnchorImage =
        Boolean(personAsset) && job.anchorStrategy !== 'raw_original' && spanSec <= MAX_TOTAL_DURATION_SEC;
      const activeEstimateShots = shots.filter(
        (s) => isHostShot(s) || isActiveSecondaryShot(s, plan.hasSplitScreen),
      );
      const estimate = await estimateProductionCost(
        resolved.baseUrl,
        resolved.apiKey,
        effectiveModels,
        activeEstimateShots,
        job.voiceMode,
        totalChars,
        this.fetchImpl,
        signal,
        dub ? { reuseSourceVideo: true } : { includeAnchorImage },
      );
      assertNotAborted(signal);

      const preAnchor = this.db.getJob(jobId);
      if (!preAnchor) return;
      assertNotAborted(signal);
      // Drop stale delivery/studio fields on re-analyze; keep only valid preview/anchor assets.
      const nextAnalyzeResult: JobResult = {
        refClipMp4Url: clipAsset.url,
        ...(preAnchor.result?.anchorImageUrl ? { anchorImageUrl: preAnchor.result.anchorImageUrl } : {}),
        ...(preAnchor.result?.previewWavUrl ? { previewWavUrl: preAnchor.result.previewWavUrl } : {}),
        ...(wave2Prep.captionEraseApplied ? { captionEraseApplied: wave2Prep.captionEraseApplied } : {}),
      };
      const updatedAfterPlan = this.db.updateJob(jobId, {
        models: effectiveModels,
        plan,
        estimate,
        result: nextAnalyzeResult,
      });
      if (updatedAfterPlan) this.emitJob(jobId, updatedAfterPlan);

      // Legacy automatic jobs must also wait for review.
      const preAnchorAutoCheck = this.db.getJob(jobId);
      if (!preAnchorAutoCheck || preAnchorAutoCheck.status === 'cancelled') return;
      if (preAnchorAutoCheck.autoRun && rewriteWarning) {
        this.setStage(jobId, 'awaiting_confirm', 'plan', signal);
        this.log(
          jobId,
          'warn',
          'plan',
          `全自动模式已暂停于确认页：${rewriteWarning} 请核对方案后手动生成定妆照和视频。`,
        );
        return;
      }

      // 4. Only local copies and exact cache hits are allowed during analysis.
      if (personAsset && spanSec <= MAX_TOTAL_DURATION_SEC) {
        this.setStage(jobId, 'analyzing', 'anchor', signal);
        const personAbs = join(job.workDir, personAsset.relPath);
        const existingAnchor = join(job.workDir, 'project/assets/host-anchor.png');
        const anchorKeyFile = join(job.workDir, 'inputs/host-anchor.key');
        const personSha256 = existsSync(personAbs) ? sha256File(personAbs) : '';
        const expectedAnchorKey = personSha256
          ? sha256Json({
              baseUrl: resolved.baseUrl,
              personSha256,
              strategy: job.anchorStrategy,
              anchorPrompt,
              imageModel: effectiveModels.image,
              aspect: targetAspect,
            })
          : '';
        const anchorKeyMarker = readSafeMarkerFile(anchorKeyFile);
        const storedAnchorMeta =
          anchorKeyMarker.exists && !anchorKeyMarker.error ? parseAnchorKeyFile(anchorKeyMarker.content) : null;
        const reuseAnchor =
          Boolean(expectedAnchorKey) &&
          existsSync(existingAnchor) &&
          storedAnchorMeta?.key === expectedAnchorKey &&
          (!storedAnchorMeta.strategy || storedAnchorMeta.strategy === job.anchorStrategy) &&
          (!storedAnchorMeta.aspect || storedAnchorMeta.aspect === targetAspect) &&
          (!storedAnchorMeta.personSha256 || storedAnchorMeta.personSha256 === personSha256) &&
          (!storedAnchorMeta.imageModel || storedAnchorMeta.imageModel === effectiveModels.image);

        if (!reuseAnchor && job.anchorStrategy !== 'raw_original') {
          assertNotAborted(signal);
          // Hide stale output but keep the paid file and key for a matching re-analysis.
          this.db.deleteAssetsByRoles(jobId, ['anchor_image']);
          const current = this.db.getJob(jobId);
          if (!current) return;
          this.db.updateJob(jobId, { result: { ...current.result, anchorImageUrl: undefined } });
          this.setStage(jobId, 'awaiting_confirm', 'plan', signal);
          this.log(jobId, 'info', 'plan', '方案已就绪。请在第 2 步确认定妆照费用，或选择原图直出。');
          return;
        }
        if (!reuseAnchor) {
          assertNotAborted(signal);
          if (!this.db.getJob(jobId)) return;
          await this.generateAnchorImage(jobId, {
            prompt: anchorPrompt,
            strategy: job.anchorStrategy,
            imageModel: effectiveModels.image,
            signal,
          });
          assertNotAborted(signal);
        } else {
          const anchorPromptFile = join(job.workDir, 'inputs/host-anchor-prompt.txt');
          if (job.anchorStrategy === 'raw_original') {
            rmSync(anchorPromptFile, { force: true });
          } else if (!existsSync(anchorPromptFile)) {
            atomicWriteFsync(anchorPromptFile, anchorPrompt.trim(), 0o600);
          }
          // Backfill DB anchor_image asset & anchorImageUrl if a prior late abort left disk populated without DB row.
          if (!this.db.getAssetByRole(jobId, 'anchor_image') && this.db.getJob(jobId)) {
            const backfilled = this.db.upsertAsset({
              id: randomUUID(),
              jobId,
              role: 'anchor_image',
              filename: 'host-anchor.png',
              relPath: 'project/assets/host-anchor.png',
              mime: 'image/png',
              sizeBytes: statSync(existingAnchor).size,
            });
            const cur = this.db.getJob(jobId);
            if (cur) {
              const updated = this.db.updateJob(jobId, {
                result: { ...(cur.result ?? {}), anchorImageUrl: `${backfilled.url}?v=${Date.now()}` },
              });
              if (updated) this.emitJob(jobId, updated);
            }
          }
          this.log(jobId, 'info', 'anchor', '复用内容哈希一致的已生成人物定妆照。');
        }
      }

      assertNotAborted(signal);
      const latest = this.db.getJob(jobId);
      if (!latest || latest.status === 'cancelled') return;

      if (latest.autoRun) {
        this.setStage(jobId, 'awaiting_confirm', 'anchor', signal);
        this.log(
          jobId,
          rewriteWarning ? 'warn' : 'info',
          'anchor',
          rewriteWarning
            ? `全自动模式已暂停于确认页：${rewriteWarning} 请核对方案并确认生成费用后再提交。`
            : '全自动模式已暂停于确认页，请核对方案并确认生成费用后再提交生成。',
        );
        return;
      }

      this.setStage(jobId, 'awaiting_confirm', 'anchor', signal);
      this.log(jobId, 'info', 'anchor', '拆解与方案已就绪，请核对镜头、脚本和费用后确认生成。');
    } catch (err) {
      this.recordFailure(jobId, signal, err, apiKeyForRedaction);
    }
  }

  async reviewOutput(
    job: JobRecord, signal: AbortSignal,
    options: Pick<Parameters<typeof assessQuality>[0], 'render' | 'speechShare' | 'studio' | 'basis' | 'portraitFrames' | 'artifactRel'>,
  ): Promise<Pick<JobResult, 'quality' | 'durationSec' | 'reviewSheetUrl'>> {
    const { tools } = this.configStore.getResolved();
    const file = join(job.workDir, options.artifactRel || 'project/out/final.mp4');
    const stamp = () => {
      const stat = statSync(file);
      return [stat.size, stat.mtimeMs, stat.ctimeMs].join('/');
    };
    const before = stamp();
    const inputs = visualStamp(job);
    const reviewDir = 'review/shots';
    const env = stripApiSecrets(process.env, { includePopostHome: true });
    env.POPOST_FFMPEG = tools.ffmpegBin;
    env.POPOST_ASR_CMD = tools.asrCmd || '';
    env.POPOST_OCR_CMD = tools.ocrCmd || '';
    const { durationSec, hasAudio } = await probeMediaInfo(file, this.runner, tools.ffmpegBin, undefined, signal);
    assertNotAborted(signal);
    rmSync(join(job.workDir, reviewDir), { recursive: true, force: true });
    const { quality, lookStdout } = await assessQuality({
      job, signal, env, runner: this.runner, cliPath: tools.cliPath, durationSec, hasAudio, ...options,
      vision: localVision(tools, job.workDir, this.runner, signal, options.artifactRel === 'project/out/main.mp4', effectiveSourceClipRel(job)),
      templateFps: readOptionalJson<RawTemplateJson>(join(job.workDir, 'template/template.json'))?.canvas?.fps,
    });
    assertNotAborted(signal);
    if (!existsSync(file) || stamp() !== before) throw new Error('质检时成片已更改，请重新质检。');
    quality.fileStamp = before;
    if (inputs !== visualStamp(this.db.getJob(job.id) ?? job)) throw new Error('质检时视觉参考已更改，请重新质检。');
    quality.visualStamp = inputs;
    quality.source = options.studio ? 'studio' : 'render';
    const sheet = findReviewSheetRelPath(job.workDir, reviewDir, lookStdout);
    return {
      quality, durationSec: durationSec ?? undefined,
      reviewSheetUrl: sheet
        ? `/api/jobs/${encodeURIComponent(job.id)}/files/${sheet.split('/').map(encodeURIComponent).join('/')}?v=${Date.now()}`
        : undefined,
    };
  }

  async runProduceStage(jobId: string, signal: AbortSignal, redoClipIds: readonly string[] = [],
    stillConfirmed?: (job: JobRecord, config: ResolvedWorkbenchConfig) => boolean,
    approval?: EditApproval, redoLayerIds: readonly string[] = []): Promise<void> {
    const job = this.db.getJob(jobId);
    if (!job) return;

    let apiKeyForRedaction: string | undefined;
    try {
      const resolved = this.configStore.getResolved();
      apiKeyForRedaction = resolved.apiKey;
      const ffmpegBin = resolved.tools.ffmpegBin;
      assertNotAborted(signal);
      if (!job.plan) throw new Error('请先完成拆解与脚本规划');
      const editing = job.anchorStrategy === 'source_edit';
      const hybridMode = Boolean(editing && isHybridWindowJob(job, job.plan));
      const dub = isSourceDub(job.anchorStrategy, job.recipe);
      if (requiresNarration(job.anchorStrategy, job.recipe) && job.voiceMode !== 'clone_narration') {
        throw new Error('当前音轨策略需要克隆旁白。');
      }
      if (editing !== !!job.plan.editInputKey) throw new Error('生成方式已变化，请重新拆解。');
      if (editing && !stillConfirmed) throw new Error('请先确认发送原片和目标图及本次生成费用。');
      if (stillConfirmed && !stillConfirmed(job, resolved)) {
        this.db.releaseJobReservedBudget(jobId);
        this.setStage(jobId, 'awaiting_confirm', 'anchor', signal);
        this.log(jobId, 'warn', 'video_gen', '排队期间供应商、账户或报价发生变化，未提交生成。请核对设置并重新确认。');
        return;
      }
      this.setStage(jobId, 'generating', 'video_gen', signal);
      const effectiveModels = resolveEffectiveModels(job, resolved.defaults);
      if (!resolved.baseUrl || !resolved.apiKey || (!dub && !effectiveModels.video)) {
        throw new Error('请先配置 MaaS 地址、API Key 与视频生成模型');
      }

      let refAudioAbs: string | null = null;
      if (job.voiceMode === 'clone_narration') {
        if (!effectiveModels.tts) {
          throw new Error('克隆旁白模式需要先配置声音克隆模型');
        }
        refAudioAbs = this.assertCloneNarrationRefAudio(jobId, job.workDir);
        const hasSpokenLine = job.plan.beats.some((b) => b.newText.trim().length > 0);
        if (!hasSpokenLine) {
          throw new Error('克隆旁白模式至少需要 1 条非空字幕台词，请补充文案后再生成。');
        }
      } else if (!editing) {
        const refAudio = this.db.getAssetByRole(jobId, 'ref_audio');
        const candidate = refAudio ? join(job.workDir, refAudio.relPath) : null;
        refAudioAbs = candidate && existsSync(candidate) ? candidate : null;
      }

      // Pre-video-gen storyboard & duration guard (fail fast before any paid video generation)
      const plan = job.plan;
      const hostShots = plan.shots.filter(isHostShot);
      const activeSecondaryShots = plan.shots.filter((s) => isActiveSecondaryShot(s, plan.hasSplitScreen));
      const redo = new Set(redoClipIds);
      const available = new Set([...hostShots, ...activeSecondaryShots].map(s => s.id));
      if (redo.size !== redoClipIds.length || redoClipIds.some(id => !available.has(id))) {
        throw new Error('指定重做的镜头不存在或重复，请重新核对费用。');
      }
      const storyboardCheck = validateStoryboardConstraints(job.plan, { hybridSourceEdit: hybridMode });
      if (!storyboardCheck.ok) {
        throw new Error(storyboardCheck.error);
      }
      if (
        !Number.isSafeInteger(job.plan.shotCount) ||
        job.plan.shotCount < 1 ||
        job.plan.shotCount > MAX_SHOT_COUNT
      ) {
        throw new Error(`计划分镜数量非法 (${job.plan.shotCount})，必须为 1-${MAX_SHOT_COUNT} 之间的整数`);
      }

      let template = validateTemplateForPlan(plan, job.workDir);

      const env = buildToolEnv(resolved, effectiveModels, refAudioAbs, job.refAudioText, job.workDir);
      const localCliEnv = { ...stripApiSecrets(env), POPOST_API_KEY: '' };
      const ffmpegEnv = stripApiSecrets(process.env);

      // Reconcile template/.speech-kind with current voiceMode BEFORE paying for any video generation
      const trimKeyFile = join(job.workDir, 'inputs/ref-clip.key');
      let currentTrimKey = existsSync(trimKeyFile) ? readFileSync(trimKeyFile, 'utf8').trim() : '';
      if (!currentTrimKey) {
        const refVideo = this.db.getAssetByRole(jobId, 'ref_video');
        const refVideoAbs = refVideo ? join(job.workDir, refVideo.relPath) : null;
        if (refVideoAbs && existsSync(refVideoAbs)) {
          const startSec = Math.max(0, job.trimStartSec);
          const spanSec = Math.max(3, job.trimEndSec - startSec);
          currentTrimKey = sha256Json({ refVideoSha256: sha256File(refVideoAbs), startSec, spanSec,
            trimSpec: editing ? 'source-edit-cfr-v2' : 'v2' });
        }
      }
      const expectedSpeechKind = job.voiceMode === 'clone_narration' ? 'narration' : 'on-camera';
      const speechKindMarker = join(job.workDir, 'template/.speech-kind');
      const cachedKey = existsSync(speechKindMarker) ? readFileSync(speechKindMarker, 'utf8').trim() : '';
      const expectedTemplateKey = `${currentTrimKey || 'ref'}:${expectedSpeechKind}`;
      const needsTemplateReconcile = currentTrimKey
        ? cachedKey !== expectedTemplateKey
        : existsSync(join(job.workDir, 'ref')) && !cachedKey.endsWith(`:${expectedSpeechKind}`);
      if (needsTemplateReconcile) {
        this.log(
          jobId,
          'info',
          'video_gen',
          `检测到语音模式与模板不匹配 (${cachedKey || '未标记'} -> ${expectedTemplateKey})，正在同步刷新模板...`,
        );
        const kindRes = await this.runner(
          process.execPath,
          [resolved.tools.cliPath, 'video', 'speech-kind', 'confirm', 'ref', '--all', expectedSpeechKind],
          { cwd: job.workDir, env: localCliEnv, signal, redact: resolved.apiKey },
        );
        assertNotAborted(signal);
        if (kindRes.code !== 0) {
          throw new Error(`同步刷新语音类型失败: ${kindRes.stderr || kindRes.stdout.slice(-300)}`);
        }

        let produceEditFps: number | undefined;
        if (editing) {
          produceEditFps = plan.editTrack?.fps;
          const editClipPath = join(job.workDir, 'inputs/ref-clip.mp4');
          if (!produceEditFps && existsSync(editClipPath)) {
            const clipInfo = await probeMediaInfo(editClipPath, this.runner, ffmpegBin, resolved.apiKey, signal);
            assertNotAborted(signal);
            produceEditFps = Math.round(safeFpsFromProbe(clipInfo.fps));
          }
        }
        const tplRes = await this.runner(
          process.execPath,
          [
            resolved.tools.cliPath,
            'video',
            'template',
            'save',
            'ref',
            '--out',
            'template',
            '--name',
            'remake',
            ...(editing && produceEditFps ? ['--fps', String(produceEditFps)] : []),
          ],
          { cwd: job.workDir, env: localCliEnv, signal, redact: resolved.apiKey },
        );
        assertNotAborted(signal);
        if (tplRes.code !== 0) {
          throw new Error(`同步刷新模板失败: ${tplRes.stderr || tplRes.stdout.slice(-300)}`);
        }

        // Fail fast before paid video generation if reconcile altered beat count vs plan (including empty captions).
        const tplAfter = readOptionalJson<RawTemplateJson>(join(job.workDir, 'template/template.json'));
        if (tplAfter) {
          const reconciled = readStructuredAnalysis(job.workDir);
          if (reconciled.beats.length !== job.plan.beats.length) {
            throw new Error(
              `切换语音模式后模板节拍数发生变化（计划 ${job.plan.beats.length} 条 -> 刷新后 ${reconciled.beats.length} 条），已中止付费生成。请返回第 1 步重新拆解并确认脚本。`,
            );
          }
        }

        // Re-validate capacities against freshly updated slots.json before persisting the template marker.
        template = validateTemplateForPlan(plan, job.workDir);

        mkdirSync(join(job.workDir, 'template'), { recursive: true });
        atomicWriteFsync(speechKindMarker, expectedTemplateKey, 0o600);
      }

      // Clean stale speech/voice artifacts when switching between modes
      if (job.voiceMode === 'clone_narration') {
        const removedGen = cleanupStaleSpeechSidecars(join(job.workDir, 'generated'));
        const removedProj = cleanupStaleSpeechSidecars(join(job.workDir, 'project'));
        const nativePolicy = join(job.workDir, 'project/production/native-audio.json');
        if (existsSync(nativePolicy)) {
          rmSync(nativePolicy, { force: true });
        }
        const totalRemoved = removedGen + removedProj;
        if (totalRemoved > 0) {
          this.log(jobId, 'info', 'video_gen', `已清理 ${totalRemoved} 个残留真人口播辅助文件，避免干扰克隆旁白填充。`);
        }
      } else {
        const removedVoice = cleanupVoiceArtifactsForNativeHost(job.workDir);
        if (removedVoice > 0) {
          this.log(jobId, 'info', 'video_gen', `已清理 ${removedVoice} 个残留克隆旁白授权/音频文件，避免干扰真人口播。`);
        }
      }

      const assetsDir = join(job.workDir, 'project/assets');
      mkdirSync(assetsDir, { recursive: true });
      mkdirSync(join(job.workDir, 'inputs'), { recursive: true });

      if (editing && plan.portraitEdit && !resolved.tools.vision) throw new Error('一键换人需要本地视觉环境，请恢复后重试。');
      const audioDrivenEdit = Boolean(
        editing &&
          approval?.lipSyncRoute === 'audio_driven_edit' &&
          approval.dubAudioAbs &&
          supportsAudioDrivenFieldGuards(),
      );
      const rawEdit = editing && !hybridMode
        ? audioDrivenEdit && approval?.dubAudioAbs
          ? sourceEditRequest(job, plan, { dubAudioAbs: approval.dubAudioAbs, lipSyncRoute: 'audio_driven_edit' })
          : sourceEditRequest(job, plan)
        : undefined;
      if (hybridMode) validateSourceEditInputBinding(job, plan, { allowHybridDuration: true });
      const isJointMultiLayer = Boolean(
        rawEdit && job.recipe && job.recipe.layers.length > 1 && plan.layerStrategyResolved === 'joint_single_call',
      );
      const isLayeredMulti = Boolean(
        rawEdit && job.recipe && job.recipe.layers.length > 1 && plan.layerStrategyResolved === 'layered_mux',
      );
      let edit = rawEdit;
      if (rawEdit && !isLayeredMulti && rawEdit.images.length > 0) {
        const preparedRefs = await prepareLayerReferenceImages({
          imagePaths: rawEdit.images,
          maxGatewayImages: isJointMultiLayer ? null : approval?.maxGatewayImages,
          ...(isJointMultiLayer ? { maxImages: rawEdit.images.length } : {}),
          workDir: job.workDir,
          ffmpeg: ffmpegBin,
          runner: this.runner,
          options: { cwd: job.workDir, env: ffmpegEnv, signal, redact: resolved.apiKey },
        });
        edit = { ...rawEdit, images: preparedRefs.images };
      }
      const anchorAsset = editing || dub ? null : this.db.getAssetByRole(jobId, 'anchor_image');
      const personAsset = dub ? null : this.db.getAssetByRole(jobId, 'person_image');
      if (!editing && personAsset && !anchorAsset && job.anchorStrategy !== 'raw_original') {
        throw new Error('定妆照缺失，请返回第 2 步重新生成定妆照，或将定妆策略切换为原图直出');
      }
      if (personAsset && anchorAsset && job.anchorStrategy !== 'raw_original') {
        const anchorPromptFile = join(job.workDir, 'inputs/host-anchor-prompt.txt');
        const promptMarker = readSafeMarkerFile(anchorPromptFile);
        if (!promptMarker.exists) {
          throw new Error('定妆提示词标记文件缺失，请返回第 2 步重新生成定妆照后再生成视频');
        }
        if (promptMarker.error) {
          throw new Error('定妆提示词标记文件异常，请返回第 2 步重新生成定妆照');
        }
        const generatedPrompt = promptMarker.content.trim();
        const currentPrompt = job.plan.anchorPrompt.trim();
        if (generatedPrompt !== currentPrompt) {
          throw new Error(
            '定妆提示词已修改但未重新生成定妆照，请先返回第 2 步点击「重新生成定妆照」或恢复原提示词',
          );
        }
        const anchorKeyFile = join(job.workDir, 'inputs/host-anchor.key');
        const keyMarker = readSafeMarkerFile(anchorKeyFile);
        if (keyMarker.exists) {
          if (keyMarker.error) {
            throw new Error('定妆照校验标记异常，请返回第 2 步重新生成定妆照');
          }
          const keyMeta = parseAnchorKeyFile(keyMarker.content);
          if (!keyMeta) {
            throw new Error('定妆照校验标记异常，请返回第 2 步重新生成定妆照');
          }
          if (keyMeta.strategy && keyMeta.strategy !== job.anchorStrategy) {
            throw new Error('定妆策略已修改但未重新生成定妆照，请先返回第 2 步点击「重新生成定妆照」或恢复原策略');
          }
          if (keyMeta.aspect && job.plan.aspect && keyMeta.aspect !== job.plan.aspect) {
            throw new Error('画面比例已变更但未重新生成定妆照，请先返回第 2 步点击「重新生成定妆照」');
          }
          if (keyMeta.imageModel && effectiveModels.image && keyMeta.imageModel !== effectiveModels.image) {
            throw new Error('生图模型已变更但未重新生成定妆照，请先返回第 2 步点击「重新生成定妆照」或恢复原模型');
          }
          if (keyMeta.personSha256) {
            const personAbs = join(job.workDir, personAsset.relPath);
            if (existsSync(personAbs) && sha256File(personAbs) !== keyMeta.personSha256) {
              throw new Error('人物参考图已变更但未重新生成定妆照，请先返回第 2 步点击「重新生成定妆照」');
            }
          }
        }
      }
      const firstFramePath = editing ? undefined : anchorAsset
        ? join(job.workDir, anchorAsset.relPath)
        : personAsset
          ? join(job.workDir, personAsset.relPath)
          : undefined;
      const firstFrameSha256 = firstFramePath && existsSync(firstFramePath) ? sha256File(firstFramePath) : null;
      const refClipAbs = join(job.workDir, effectiveSourceClipRel(job));
      const refClipSha256 = existsSync(refClipAbs) ? sha256File(refClipAbs) : null;

      const explicitLang = normalizeLanguageTag(job.language);
      const effectiveLanguage =
        explicitLang ??
        (job.plan.detectedLanguage && job.plan.detectedLanguage !== 'unknown'
          ? normalizeLanguageTag(job.plan.detectedLanguage)
          : undefined) ??
        detectScriptLanguage(job.language, job.plan.beats, readTranscriptLanguage(job.workDir));
      const cleanedLines = job.plan.beats.map((b) => unmarkCaptionText(b.newText).trim()).filter(Boolean);
      const hasSpokenBeats = cleanedLines.length > 0;
      const hostOut = join(assetsDir, editing ? 'source-edit.mp4' : 'host-talk.mp4');
      const useVoiceRef = job.voiceMode === 'native_host' && Boolean(refAudioAbs) && hasSpokenBeats;
      const refAudioSha256 = useVoiceRef && refAudioAbs && existsSync(refAudioAbs) ? sha256File(refAudioAbs) : null;
      const hostOutPaths: Array<{ shot: PlannedShot; path: string }> = hostShots.map((shot, idx) => {
        if (hostShots.length === 1) {
          return { shot, path: hostOut };
        }
        return { shot, path: join(assetsDir, `host-seg-${String(idx + 1).padStart(2, '0')}.mp4`) };
      });
      const secondaryOutPaths: Array<{ shot: PlannedShot; path: string }> = activeSecondaryShots.map((shot, idx) => {
        if (activeSecondaryShots.length === 1 && shot.id === 'broll') {
          return { shot, path: join(assetsDir, 'broll.mp4') };
        }
        const safeId = shot.id.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40) || 'clip';
        return { shot, path: join(assetsDir, `sec-${String(idx + 1).padStart(2, '0')}-${safeId}.mp4`) };
      });

      const reuse = (id: string, path: string, marker: string, hash: string) => {
        if (redo.has(id)) return false;
        if (existsSync(`${path}.redo-${hash}.mp4.maas-job.json`)) {
          if (redo.size) throw new Error(`未选中的镜头 ${id} 有未完成的重做，请核对后选择该镜头继续。`);
          return false;
        }
        if (existsSync(path) && statSync(path).size > 0 && existsSync(marker) && readFileSync(marker, 'utf8').trim() === hash) {
          return true;
        }
        if (redo.size) throw new Error(`未选中的镜头 ${id} 缓存已失效或参数有变，未提交生成。请重新选择需要生成的素材并确认费用。`);
        return false;
      };
      interface GenTaskSpec {
        unitId: string;
        label: string;
        reqPath: string;
        outPath: string;
        fpFile: string;
        fp: string;
        payload: Record<string, unknown>;
        logMsg: string;
        doneMsg: string;
      }
      const pendingTasks: GenTaskSpec[] = [];
      const measuredStaging = plan.referenceShots || plan.measuredSingleShot;
      const multiLayered = Boolean(
        edit && job.recipe && job.recipe.layers.length > 1 && plan.layerStrategyResolved === 'layered_mux',
      );
      let multiLayerArtifacts: NonNullable<JobRecord['result']>['layerArtifacts'];
      let multiLayerRisks: NonNullable<Parameters<typeof assessQuality>[0]['portraitFrames']>['risks'];

      for (let idx = 0; !dub && !multiLayered && !hybridMode && idx < hostOutPaths.length; idx++) {
        const { shot, path: outPath } = hostOutPaths[idx]!;
        const segBeats = resolveSegmentBeats(job.plan.beats, shot, hostOutPaths.length);
        const segLines = segBeats.map((b) => unmarkCaptionText(b.newText).trim()).filter(Boolean);
        const segScript = effectiveLanguage === 'zh' ? segLines.join('，') : segLines.join(', ');
        const shotUseVoiceRef = useVoiceRef && segLines.length > 0;
        const shotRefAudioSha256 = shotUseVoiceRef ? refAudioSha256 : null;
        let promptText: string;
        if (edit) {
          promptText = edit.prompt;
        } else if (job.voiceMode !== 'native_host') {
          promptText = `${shot.prompt} ${measuredStaging ? '' : '人物自然微笑互动展示，'}无口播台词，无字幕，无水印。`;
        } else if (segLines.length === 0) {
          const direction = !measuredStaging && (hasSpokenBeats || firstFramePath) ? '人物自然面对镜头展示与互动，' : '';
          promptText = `${shot.prompt} ${direction}无口播台词，无字幕，无水印。`;
        } else if (effectiveLanguage === 'zh') {
          promptText = `${shot.prompt} ${measuredStaging ? '在本镜有效时长内' : '全程'}用普通话自然流畅说出以下台词：「${segScript}」口型与语音自然同步，无字幕，无水印。`;
        } else if (effectiveLanguage !== 'unknown') {
          promptText = `${shot.prompt} Speak the following ${effectiveLanguage} lines naturally with synchronized lip movement: "${segScript}". No subtitles, no watermark.`;
        } else {
          promptText = `${shot.prompt} Speak the following lines naturally with synchronized lip movement: "${segScript}". No subtitles, no watermark.`;
        }

        const hostReqPayload: Record<string, unknown> = edit ?? {
          prompt: promptText,
          seconds: shot.seconds,
          aspect: shot.aspect,
          ...(shotUseVoiceRef
            ? { ...(firstFramePath ? { images: [firstFramePath] } : {}), audios: [refAudioAbs] }
            : { ...(firstFramePath ? { firstFrame: firstFramePath } : {}) }),
          ...(job.voiceMode === 'clone_narration' ? { audio: false } : {}),
        };
        const hostFp = edit ? editFingerprint(job, plan, edit, resolved) : sha256Json({
          baseUrl: resolved.baseUrl,
          model: effectiveModels.video,
          res: effectiveModels.videoResolution,
          voiceMode: job.voiceMode,
          prompt: promptText,
          seconds: shot.seconds,
          aspect: shot.aspect,
          audio: !editing && job.voiceMode !== 'clone_narration',
          firstFrameSha256,
          refAudioSha256: shotRefAudioSha256,
          refClipSha256,
        });
        const hostFpFile = `${outPath}.workbench-req.sha256`;
        const tag = hostOutPaths.length > 1 ? `主视频第 ${idx + 1}/${hostOutPaths.length} 段` : '主视频';

        if (reuse(shot.id, outPath, hostFpFile, hostFp)) {
          this.log(jobId, 'info', 'video_gen', `复用参数与素材哈希一致的已生成${tag}。`);
        } else {
          const reqName = hostOutPaths.length === 1 ? 'req-host.json' : `req-host-${String(idx + 1).padStart(2, '0')}.json`;
          pendingTasks.push({
            unitId: edit ? 'video:host' : `video:${shot.id}`,
            label: tag,
            reqPath: join(job.workDir, 'inputs', reqName),
            outPath,
            fpFile: hostFpFile,
            fp: hostFp,
            payload: hostReqPayload,
            logMsg: `提交${tag}生成 (${effectiveModels.video} · ${effectiveModels.videoResolution} · ${shot.seconds}s · ${shot.aspect})...`,
            doneMsg: `${tag}生成完成。`,
          });
        }
      }

      for (let idx = 0; !dub && idx < secondaryOutPaths.length; idx++) {
        const { shot, path: outPath } = secondaryOutPaths[idx]!;
        const secPayload: Record<string, unknown> = {
          prompt: shot.prompt,
          seconds: shot.seconds,
          aspect: shot.aspect,
          audio: false,
        };
        const secFp = sha256Json({
          baseUrl: resolved.baseUrl,
          model: effectiveModels.video,
          res: effectiveModels.videoResolution,
          prompt: shot.prompt,
          seconds: shot.seconds,
          aspect: shot.aspect,
          refClipSha256,
        });
        const secFpFile = `${outPath}.workbench-req.sha256`;
        const mode = resolveShotMode(shot);
        const tag =
          secondaryOutPaths.length === 1 && shot.id === 'broll'
            ? 'B-roll 视频'
            : `${mode === 'cutaway' ? '切镜' : mode === 'overlay' ? '画中画' : '分屏'}视频 (${shot.id})`;

        if (reuse(shot.id, outPath, secFpFile, secFp)) {
          this.log(jobId, 'info', 'video_gen', `复用参数与素材哈希一致的已生成${tag}。`);
        } else {
          const reqName =
            secondaryOutPaths.length === 1 && shot.id === 'broll'
              ? 'req-broll.json'
              : `req-sec-${String(idx + 1).padStart(2, '0')}.json`;
          pendingTasks.push({
            unitId: `video:${shot.id}`,
            label: tag,
            reqPath: join(job.workDir, 'inputs', reqName),
            outPath,
            fpFile: secFpFile,
            fp: secFp,
            payload: secPayload,
            logMsg: `提交${tag}生成 (${effectiveModels.video} · ${effectiveModels.videoResolution} · ${shot.seconds}s · ${shot.aspect})...`,
            doneMsg: `${tag}生成完成。`,
          });
        }
      }

      let editReceipt = '';
      if (edit && approval && pendingTasks.length) {
        if (approval.expires <= Date.now()) throw new Error('报价已过期，请重新预检。');
        const latest = this.db.getJob(jobId);
        if (!latest || !stillConfirmed?.(latest, this.configStore.getResolved())) {
          throw new Error('模型或方案变化，请重新预检。');
        }
        sourceEditRequest(latest, plan);
        const task = pendingTasks[0]!;
        if (approval.mode === 'cached') task.payload.resumeOnly = true;
        if (approval.mode === 'quoted') {
          if (!approval.quote) throw new Error('缺少模型报价，请重新预检。');
          task.payload.maasQuote = approval.quote;
        }
      }
      if (edit && plan.portraitEdit && pendingTasks.length && (!approval || approval.mode === 'legacy')) {
        // A catalog lookup is advisory when a private provider omits metadata.
        // Never silently switch the model or resolution under an approved quote.
        const catalog = await listGroupedModels(resolved.baseUrl, resolved.apiKey, this.fetchImpl, signal)
          .catch(() => undefined);
        assertNotAborted(signal);
        const latest = this.db.getJob(jobId);
        if (!latest) {
          this.db.releaseJobReservedBudget(jobId);
          return;
        }
        if (!stillConfirmed?.(latest, this.configStore.getResolved())) {
          this.db.releaseJobReservedBudget(jobId);
          this.setStage(jobId, 'awaiting_confirm', 'plan', signal);
          this.log(jobId, 'warn', 'video_gen', '核对模型期间配置发生变化，请重新确认费用。');
          return;
        }
        const check = assessPortraitModel(catalog?.meta?.[effectiveModels.video], effectiveModels.videoResolution, edit.seconds);
        if (check.status === 'blocked') throw new Error(`一键换人未提交。${check.reason}，请返回步骤①调整模型或片段。`);
        // Revalidate the bound bytes after the asynchronous catalog request.
        sourceEditRequest(latest, plan);
        this.log(jobId, check.status === 'edit' ? 'info' : 'warn', 'video_gen', check.reason);
      }
      const genAc = new AbortController();
      const onOuterAbort = () => genAc.abort();
      assertNotAborted(signal);
      signal.addEventListener('abort', onOuterAbort, { once: true });
      let deletedMidGen = false;
      try {
        await runWithConcurrency(pendingTasks, MAX_GEN_CONCURRENCY, async (task) => {
          assertNotAborted(signal);
          if (!this.db.getJob(jobId)) {
            deletedMidGen = true;
            genAc.abort();
            throw createCancelledError();
          }
          atomicWriteFsync(task.reqPath, JSON.stringify(task.payload), 0o600);
          this.log(jobId, 'info', 'video_gen', task.logMsg);
          // The adapter resumes by output path plus request hash. Keep the original until download succeeds.
          const staging = `${task.outPath}.redo-${task.fp}.mp4`;
          let dest: string;
          if (edit) {
            const editReqHash = editGeneratorReqHash(effectiveModels.video, effectiveModels.videoResolution, edit, resolved);
            const stagingState = inspectEditSidecar(`${staging}.maas-job.json`, editReqHash);
            const mainState = inspectEditSidecar(`${task.outPath}.maas-job.json`, editReqHash);
            if (
              stagingState === 'corrupt' ||
              stagingState === 'mismatched' ||
              (mainState === 'corrupt' && stagingState !== 'matching')
            ) {
              throw new Error('原视频编辑回执损坏或状态不明，已阻止重复扣费。请先核对平台账单或清理损坏回执后重试。');
            }
            if (approval?.mode === 'cached') {
              dest = stagingState === 'matching' ? staging : task.outPath;
            } else {
              dest =
                stagingState === 'matching' || redo.size > 0 || mainState === 'mismatched'
                  ? staging
                  : task.outPath;
            }
          } else {
            dest =
              existsSync(`${staging}.maas-job.json`) ||
              (redo.size && !existsSync(`${task.outPath}.maas-job.json`))
                ? staging
                : task.outPath;
          }
          const isResumeOnlyTask = Boolean(edit && approval?.mode === 'cached');
          const taskQuoteMeta = !isResumeOnlyTask
            ? approval?.budgetQuotes?.find((q) => q.unitId === task.unitId)
            : undefined;
          const taskReservation = !isResumeOnlyTask
            ? this.db.reserveBudgetBatch(
                [
                  {
                    jobId,
                    unitId: task.unitId,
                    quoteId: taskQuoteMeta?.quoteId ?? (edit && approval?.mode === 'quoted' ? approval.quote?.id ?? null : null),
                    amount: taskQuoteMeta ? taskQuoteMeta.amount : null,
                    currency: taskQuoteMeta ? taskQuoteMeta.currency : null,
                    billableUnits: 1,
                  },
                ],
                resolved.budget,
              )[0]
            : undefined;
          let taskSettled = false;
          try {
            const r = await this.runner(process.execPath, [resolved.tools.genAdapterPath, 'video', task.reqPath, dest], {
              cwd: job.workDir,
              env,
              signal: genAc.signal,
              redact: resolved.apiKey,
            });
            // Persist fingerprint immediately on exit 0 even if abort fired right after completion.
            const produced = r.code === 0 && existsSync(dest) && statSync(dest).size > 0;
            if (produced) {
              if (edit && approval && approval.mode !== 'legacy') editReceipt = r.stdout;
              if (dest !== task.outPath) renameSync(dest, task.outPath);
              atomicWriteFsync(task.fpFile, task.fp, 0o600);
              if (taskReservation && !taskSettled) {
                this.db.settleBudgetReservation(taskReservation.id, 'committed');
                taskSettled = true;
              }
            }
            assertNotAborted(genAc.signal);
            if (!produced) {
              if (taskReservation && !taskSettled) {
                const definiteNoCharge = r.code !== 0 && isDefiniteNoChargeFailure(r);
                this.db.settleBudgetReservation(
                  taskReservation.id,
                  definiteNoCharge ? 'released' : 'orphaned_unknown',
                );
                taskSettled = true;
              }
              throw new Error(`${task.label}生成失败: ${r.stderr || r.stdout.slice(-300)}`);
            }
            this.log(jobId, 'info', 'video_gen', task.doneMsg);
          } catch (err) {
            if (taskReservation && !taskSettled) {
              this.db.settleBudgetReservation(taskReservation.id, 'orphaned_unknown');
              taskSettled = true;
            }
            genAc.abort();
            throw err;
          } finally {
            if (dest !== task.outPath) rmSync(dest, { force: true });
          }
        });
      } catch (err) {
        if (deletedMidGen) {
          this.db.releaseJobReservedBudget(jobId);
          return;
        }
        throw err;
      } finally {
        signal.removeEventListener('abort', onOuterAbort);
      }
      assertNotAborted(signal);

      // Stitch multiple host segments & composite secondary windows (split_screen / overlay / cutaway)
      let activeClipRel = dub ? 'assets/dub-source.mp4' : 'assets/host-talk.mp4';
      let activeClipAbs = hostOut;
      if (dub) {
        activeClipAbs = join(job.workDir, 'project', activeClipRel);
        copyFileSync(refClipAbs, activeClipAbs);
        this.log(jobId, 'info', 'fill', '出海换声沿用裁切原片画面，不生成付费视频。');
      }
      let portraitFrames: Parameters<typeof assessQuality>[0]['portraitFrames'];
      if (hybridMode) {
        if (approval) {
          if (approval.expires <= Date.now()) throw new Error('报价已过期，请重新预检。');
          const latest = this.db.getJob(jobId);
          if (!latest || !stillConfirmed?.(latest, this.configStore.getResolved())) {
            throw new Error('模型或方案变化，请重新预检。');
          }
          validateSourceEditInputBinding(latest, plan, { allowHybridDuration: true });
        }
        activeClipRel = 'assets/source-edit-mux.mp4';
        activeClipAbs = join(job.workDir, 'project', activeClipRel);
        const fps = safeFpsFromProbe(template?.canvas?.fps);
        const hybridRes = await executeHybridWindows({
          job,
          plan,
          config: resolved,
          approval,
          redoUnitIds: redoLayerIds,
          outAbs: activeClipAbs,
          width: plan.canvasWidth ?? 1280,
          height: plan.canvasHeight ?? 720,
          fps,
          ffmpegBin,
          runner: this.runner,
          genEnv: env,
          ffmpegEnv,
          signal,
          checkJobAlive: () => Boolean(this.db.getJob(jobId)),
          onRenderStart: () => this.setStage(jobId, 'rendering', 'speech_check', signal),
          onLog: (level, stage, message) => this.log(jobId, level, stage, message),
          db: this.db,
          budgetLimits: resolved.budget,
        });
        if (hybridRes.deletedMidGen) return;
        multiLayerArtifacts = hybridRes.artifacts;
        if (hybridRes.portraitFrames) {
          portraitFrames = hybridRes.portraitFrames;
        }
      } else if (edit && multiLayered && job.recipe) {
        if (approval) {
          if (approval.expires <= Date.now()) throw new Error('报价已过期，请重新预检。');
          const latest = this.db.getJob(jobId);
          if (!latest || !stillConfirmed?.(latest, this.configStore.getResolved())) {
            throw new Error('模型或方案变化，请重新预检。');
          }
          sourceEditRequest(latest, plan);
        }
        const hasPersonLayer = job.recipe.layers.some((l) => isPersonLayerKind(l.kind));
        if (hasPersonLayer && (!approval || approval.mode === 'legacy')) {
          const catalog = await listGroupedModels(resolved.baseUrl, resolved.apiKey, this.fetchImpl, signal)
            .catch(() => undefined);
          assertNotAborted(signal);
          const latest = this.db.getJob(jobId);
          if (!latest) {
            this.db.releaseJobReservedBudget(jobId);
            return;
          }
          if (!stillConfirmed?.(latest, this.configStore.getResolved())) {
            this.db.releaseJobReservedBudget(jobId);
            this.setStage(jobId, 'awaiting_confirm', 'plan', signal);
            this.log(jobId, 'warn', 'video_gen', '核对模型期间配置发生变化，请重新确认费用。');
            return;
          }
          const check = assessPortraitModel(
            catalog?.meta?.[effectiveModels.video],
            effectiveModels.videoResolution,
            edit.seconds,
          );
          if (check.status === 'blocked') {
            throw new Error(`多主体换人未提交。${check.reason}，请返回步骤①调整模型或片段。`);
          }
          sourceEditRequest(latest, plan);
          this.log(jobId, check.status === 'edit' ? 'info' : 'warn', 'video_gen', check.reason);
        }
        activeClipRel = 'assets/source-edit-mux.mp4';
        activeClipAbs = join(job.workDir, 'project', activeClipRel);
        const fps = safeFpsFromProbe(template?.canvas?.fps);
        const frames = template?.frames ?? Math.round(plan.referenceDurationSec * fps);
        const specs = await buildLayerExecutionSpecs({
          job,
          plan,
          recipe: job.recipe,
          config: resolved,
          redoLayerIds,
          maxGatewayImages: approval?.maxGatewayImages,
          ...(audioDrivenEdit && approval?.dubAudioAbs ? { dubAudioAbs: approval.dubAudioAbs } : {}),
          ffmpeg: ffmpegBin,
          runner: this.runner,
          options: { cwd: job.workDir, env: ffmpegEnv, signal, redact: resolved.apiKey },
        });
        const multiRes = await executeMultiLayerEdits({
          job,
          plan,
          recipe: job.recipe,
          specs,
          config: resolved,
          approval,
          refClipAbs,
          outAbs: activeClipAbs,
          width: plan.canvasWidth ?? 1280,
          height: plan.canvasHeight ?? 720,
          fps,
          frames,
          ffmpeg: ffmpegBin,
          runner: this.runner,
          genEnv: env,
          ffmpegEnv,
          signal,
          checkJobAlive: () => Boolean(this.db.getJob(jobId)),
          onRenderStart: () => this.setStage(jobId, 'rendering', 'speech_check', signal),
          onLog: (level, stage, message) => this.log(jobId, level, stage, message),
          db: this.db,
          budgetLimits: resolved.budget,
        });
        if (multiRes.deletedMidGen) return;
        multiLayerArtifacts = multiRes.layerArtifacts;
        const flatRisks = Object.values(multiRes.risksByLayer).flat();
        const portraitLayer = job.recipe.layers.find((l) => l.kind === 'person_head');
        const realAdapted = portraitLayer
          ? (multiRes.layerAdaptedById[portraitLayer.id] ?? 0)
          : frames;
        if (portraitLayer || flatRisks.length > 0) {
          multiLayerRisks = flatRisks.length > 0 ? flatRisks : undefined;
          portraitFrames = {
            adapted: realAdapted,
            total: frames,
            fps,
            ...(multiLayerRisks ? { risks: multiLayerRisks } : {}),
          };
        }
      } else if (edit) {
        this.setStage(jobId, 'rendering', 'speech_check', signal);
        // Keep the actual source audio. The video model only supplies picture.
        activeClipRel = 'assets/source-edit-mux.mp4';
        activeClipAbs = join(job.workDir, 'project', activeClipRel);
        const fps = safeFpsFromProbe(template?.canvas?.fps);
        const frames = template?.frames ?? Math.round(plan.referenceDurationSec * fps);
        const trackedJointLayers =
          isJointMultiLayer && job.recipe && plan.layerTracks
            ? job.recipe.layers
                .map((layer) => ({ layer, track: plan.layerTracks?.[layer.id] }))
                .filter((row): row is { layer: (typeof job.recipe.layers)[number]; track: NonNullable<JobPlan['editTrack']> } =>
                  Boolean(row.track),
                )
            : [];
        if (
          isJointMultiLayer &&
          job.recipe &&
          trackedJointLayers.length === job.recipe.layers.length &&
          trackedJointLayers.length >= 2
        ) {
          const sourceSha256 = sha256File(refClipAbs);
          const tmpOut = `${activeClipAbs}.tmp-${randomUUID().slice(0, 8)}.mp4`;
          try {
            const receipt = await muxLayers({
              cwd: job.workDir,
              input: refClipAbs,
              out: tmpOut,
              width: plan.canvasWidth ?? 1280,
              height: plan.canvasHeight ?? 720,
              fps,
              frames,
              ffmpeg: ffmpegBin,
              runner: this.runner,
              tools: resolved.tools,
              options: { cwd: job.workDir, env: ffmpegEnv, signal, redact: resolved.apiKey },
              conflictPolicy: job.recipe.conflictPolicy,
              softMatte: true,
              ...(audioDrivenEdit ? { keepEditedAudio: true, audioInputAbs: approval?.dubAudioAbs } : {}),
              layers: trackedJointLayers.map(({ layer, track }, idx) => ({
                id: layer.id,
                edited: hostOut,
                sourceSha256,
                box: normalizeLayerBoxForTrim(layer.editBox, track, job.trimStartSec),
                track,
                zOrder: layer.zOrder,
                portraitEdit: layer.kind === 'person_head',
                preferEditedAudio: audioDrivenEdit && idx === 0,
              })),
            });
            assertNotAborted(signal);
            renameSync(tmpOut, activeClipAbs);
            const labelById = new Map(trackedJointLayers.map(({ layer }) => [layer.id, layer.label]));
            const flatRisks = receipt.layers.flatMap((info) =>
              (info.risks ?? []).map((risk) => ({
                ...risk,
                layerId: info.id,
                layerLabel: labelById.get(info.id) ?? info.id,
              })),
            );
            const portraitLayer = trackedJointLayers.find(({ layer }) => layer.kind === 'person_head');
            const portraitInfo = portraitLayer
              ? receipt.layers.find((info) => info.id === portraitLayer.layer.id)
              : undefined;
            if (portraitInfo || flatRisks.length > 0) {
              portraitFrames = {
                adapted: portraitInfo?.adapted ?? frames,
                total: frames,
                fps,
                ...(flatRisks.length > 0 ? { risks: flatRisks } : {}),
              };
            }
          } finally {
            rmSync(tmpOut, { force: true });
          }
        } else {
          const maskStats = await muxEdit({ cwd: job.workDir, input: refClipAbs, edited: hostOut, out: activeClipAbs, tools: resolved.tools,
            ffmpeg: ffmpegBin, fps, frames,
            portraitEdit: isJointMultiLayer ? false : plan.portraitEdit,
            track: isJointMultiLayer ? undefined : plan.editTrack,
            width: plan.canvasWidth, height: plan.canvasHeight,
            ...(audioDrivenEdit ? { keepEditedAudio: true, audioInputAbs: approval?.dubAudioAbs } : {}),
            runner: this.runner, options: { cwd: job.workDir, env: ffmpegEnv, signal, redact: resolved.apiKey } });
          assertNotAborted(signal);
          if (!existsSync(activeClipAbs)) throw new Error('原视频编辑结果无法与原声合并，请检查视频输出。');
          if (plan.portraitEdit && maskStats) {
            portraitFrames = { adapted: maskStats.adapted, total: frames, fps, risks: maskStats.risks };
            if (editReceipt && maskStats.adapted === frames) rememberEdit(resolved, editReceipt, {
              model:effectiveModels.video, resolution:effectiveModels.videoResolution, seconds:edit.seconds, aspect:edit.aspect,
            });
            this.log(jobId, 'info', 'render', `头部边缘精修完成，${maskStats.protectedFrames ?? 0} 帧在快速遮挡处保留了原片像素。`);
          }
          if (plan.editTrack?.segmentation) {
            this.log(jobId, maskStats ? 'info' : 'warn', 'render', maskStats
              ? `双向主体分割匹配 ${maskStats.adapted}/${frames} 帧，其余帧沿用原片保护范围。`
              : '未获得可用的回片主体轮廓，已沿用原片保护范围，请核对边缘与遮挡。');
          }
        }
      } else {
        this.setStage(jobId, 'rendering', 'speech_check', signal);
      }
      // Independent materials stay editable. Native speech needs a continuous audio receipt,
      // and secondary windows or long shots need a master track on the template's exact clock.
      const direct = !dub && plan.referenceShots?.every(ref => ref.clipIds.length === 1) &&
        !(job.voiceMode === 'native_host' && hasSpokenBeats) && secondaryOutPaths.length === 0;
      const sourceFrames: number[] = [];
      if (direct && template?.canvas?.fps) {
        const slots = readOptionalJson<RawSlotsJson>(join(job.workDir, 'template/slots.json'));
        // --speak can lengthen shots after synthesis. Preserve all available tail frames for it.
        const measure = job.voiceMode === 'native_host' && !firstFramePath &&
          readOptionalJson<WindowMeasure>(join(job.workDir, 'ref/measure.json'));
        for (const [i, item] of hostOutPaths.entries()) {
          const frames = template.shots?.[i]?.frames ?? 0;
          const transition = template.shots?.[i + 1]?.in?.frames ?? 0;
          const needed = slots?.shots?.[i]?.footage?.frames ?? frames + Math.ceil(transition / 2);
          if (needed <= frames) {
            const ref = plan.referenceShots?.[i];
            if (ref && measure && measure.signature && item.shot.seconds - frames / template.canvas.fps >= 0.25) {
              const info = await probeMediaInfo(item.path, this.runner, ffmpegBin, resolved.apiKey, signal);
              assertNotAborted(signal);
              const start = await selectSourceFrame({
                measure, ref, info, frames, fps: template.canvas.fps,
                path: item.path, workDir: job.workDir, runner: this.runner, ffmpegBin, ffmpegEnv, signal,
              });
              sourceFrames[i] = start;
              if (start) this.log(jobId, 'info', 'fill', `第 ${i + 1} 镜按画面和动作对齐，从素材第 ${start + 1} 帧开始。`);
            }
            continue;
          }
          // A dissolve consumes the outgoing shot past its cut. Use real surplus frames first,
          // padding only its own tail when the paid clip ends exactly at the cut.
          const info = await probeMediaInfo(item.path, this.runner, ffmpegBin, resolved.apiKey, signal);
          assertNotAborted(signal);
          const destPath = join(assetsDir, `host-transition-${i + 1}.mp4`);
          await normalizeClip({
            workDir: job.workDir, ffmpegBin, ffmpegEnv, runner: this.runner, srcPath: item.path, destPath,
            width: plan.canvasWidth ?? 576, height: plan.canvasHeight ?? 1024, fps: template.canvas.fps,
            targetDurationSec: needed / template.canvas.fps, stripAudio: job.voiceMode === 'clone_narration' || !info.hasAudio,
            signal, redact: resolved.apiKey, label: item.shot.id,
          });
          item.path = destPath;
        }
      }
      const needsCompose = !dub && !direct && (hostOutPaths.length > 1 || secondaryOutPaths.some((s) => existsSync(s.path)));
      if (needsCompose) {
        activeClipRel = 'assets/host-talk-composite.mp4';
        activeClipAbs = join(assetsDir, 'host-talk-composite.mp4');

        const compW = evenDim(
          job.plan.canvasWidth ?? (job.plan.aspect === '16:9' ? 1280 : job.plan.aspect === '1:1' ? 720 : 576),
        );
        const compH = evenDim(
          job.plan.canvasHeight ?? (job.plan.aspect === '16:9' ? 720 : job.plan.aspect === '1:1' ? 720 : 1024),
        );

        const hostClips: HostClipInput[] = [];
        let compFps = 30;
        for (let i = 0; i < hostOutPaths.length; i++) {
          const item = hostOutPaths[i]!;
          const info = await probeMediaInfo(item.path, this.runner, ffmpegBin, resolved.apiKey, signal);
          assertNotAborted(signal);
          if (i === 0) compFps = plan.referenceShots && template?.canvas?.fps ? template.canvas.fps : safeFpsFromProbe(info.fps);
          const rawTimelineSpan =
            hostOutPaths.length > 1 &&
            typeof item.shot.timelineStartSec === 'number' &&
            typeof item.shot.timelineEndSec === 'number' &&
            item.shot.timelineEndSec > item.shot.timelineStartSec
              ? item.shot.timelineEndSec - item.shot.timelineStartSec
              : item.shot.seconds;
          const plannedSpan = plan.referenceShots ? rawTimelineSpan : Math.max(0.5, Math.min(MAX_SINGLE_CLIP_SEC + 0.5, rawTimelineSpan));
          hostClips.push({
            path: item.path,
            targetDurationSec: plannedSpan,
            hasAudio: info.hasAudio !== false,
          });
        }

        const secondaryClips: SecondaryClipInput[] = secondaryOutPaths
          .filter((s) => existsSync(s.path))
          .map((s) => ({
            id: s.shot.id,
            path: s.path,
            mode: resolveShotMode(s.shot),
            startSec: s.shot.splitStartSec ?? job.plan!.splitStartSec ?? 1.5,
            endSec: s.shot.splitEndSec ?? job.plan!.splitEndSec ?? 5.2,
          }));

        this.log(
          jobId,
          'info',
          'speech_check',
          `正在合成主成片 (${compW}×${compH} · ${compFps}fps · 主段 ${hostClips.length} / 副轨 ${secondaryClips.length})...`,
        );
        const stripSilentNoDialogue =
          !hasSpokenBeats && hostClips.some((c) => !c.hasAudio);
        // The template clock can differ from the rounded duration of the measured reference.
        const templateFps = template?.canvas?.fps ?? 0;
        const templateShots = Array.isArray(template?.shots) ? template.shots : [];
        const frames = template?.frames ?? templateShots.reduce((sum, s) => sum + (s?.frames ?? 0), 0);
        const lastShotFrames = templateShots.at(-1)?.frames ?? frames;
        const templateClock =
          hostClips.length > 1 && Number.isFinite(templateFps) && templateFps > 0 &&
          Number.isSafeInteger(frames) && frames > 0 && frames / templateFps <= MAX_TOTAL_DURATION_SEC + 1 &&
          Number.isSafeInteger(lastShotFrames) && lastShotFrames > 0 && lastShotFrames <= frames
            ? { fps: templateFps, frames, lastShotFrames }
            : undefined;
        await composeMasterClip({
          workDir: job.workDir,
          ffmpegBin,
          ffmpegEnv,
          runner: this.runner,
          width: compW,
          height: compH,
          fps: compFps,
          stripHostAudio: job.voiceMode === 'clone_narration' || stripSilentNoDialogue,
          hostClips,
          secondaryClips,
          outPath: activeClipAbs,
          targetTotalDurationSec: hostOutPaths.length > 1 ? plan.referenceDurationSec : undefined,
          templateClock,
          signal,
          redact: resolved.apiKey,
        });
      }

      let speechShare: number | undefined;
      const runLimitations: string[] = [];
      if (job.voiceMode === 'native_host') {
        if (job.plan.beats.length === 0 || !hasSpokenBeats) {
          cleanupStaleSpeechSidecars(assetsDir);
          this.log(jobId, 'info', 'speech_check', '当前计划无口播台词，已跳过人声提取、.speech.json 写入与 ASR speech-check 质检。');
        } else {
          const wavAbs = `${activeClipAbs}.speech.wav`;
          rmSync(wavAbs, { force: true });
          const wavRes = await this.runner(
            ffmpegBin,
            ['-y', '-loglevel', 'error', '-i', activeClipAbs, '-map', '0:a:0', '-vn', '-ac', '1', '-ar', '48000', '-c:a', 'pcm_s16le', wavAbs],
            { cwd: job.workDir, env: ffmpegEnv, signal, redact: resolved.apiKey },
          );
          assertNotAborted(signal);
          if (wavRes.code !== 0 || !existsSync(wavAbs) || statSync(wavAbs).size === 0) {
            rmSync(wavAbs, { force: true });
            throw new Error(
              `生成的真人口播视频无有效音轨，音频提取失败：${wavRes.stderr.trim() || `ffmpeg exit ${wavRes.code}`}（若当前视频模型不支持原生语音生成，请切换「克隆旁白模式」或更换支持原生音频的视频模型）`,
            );
          }

          const probedClip = await probeMediaInfo(activeClipAbs, this.runner, ffmpegBin, resolved.apiKey, signal);
          assertNotAborted(signal);
          const dur = probedClip.durationSec ?? (hostShots.reduce((sum, s) => sum + s.seconds, 0) || 10);
          const clipFps = safeFpsFromProbe(probedClip.fps);
          const speechLanguage =
            effectiveLanguage === 'zh'
              ? 'zh-CN'
              : effectiveLanguage !== 'unknown'
                ? effectiveLanguage
                : undefined;
          const lines = job.plan.beats.map((b) => {
            const at = Math.max(0, Math.min(dur, b.startSec));
            const to = Math.max(at, Math.min(dur, b.endSec));
            return {
              speaker: 'host',
              text: b.newText,
              beat: b.index,
              at,
              to,
            };
          });
          const videoSha256 = sha256File(activeClipAbs);
          const audioSha256 = sha256File(wavAbs);
          const textJoined = lines.map((l) => l.text).join(' ');
          const speechReceiptPath = `${activeClipAbs}.speech.json`;
          const prevReceipt = readOptionalJson<{
            videoSha256?: string;
            audioSha256?: string;
            text?: string;
            lines?: unknown[];
            measured?: unknown;
          }>(speechReceiptPath);
          const canKeepMeasured =
            prevReceipt !== null &&
            prevReceipt.measured !== undefined &&
            prevReceipt.videoSha256 === videoSha256 &&
            prevReceipt.audioSha256 === audioSha256 &&
            prevReceipt.text === textJoined &&
            JSON.stringify(prevReceipt.lines) === JSON.stringify(lines);
          const receipt = {
            version: 1,
            mode: 'native',
            speaker: 'host',
            ...(speechLanguage ? { language: speechLanguage } : {}),
            text: textJoined,
            lines,
            videoSha256,
            audioSha256,
            audio: `${activeClipRel.split('/').pop()}.speech.wav`,
            sourceFrames: Math.round(dur * clipFps),
            sourceFps: clipFps,
            ...(canKeepMeasured ? { measured: prevReceipt!.measured } : {}),
          };
          atomicWriteFsync(speechReceiptPath, JSON.stringify(receipt, null, 2), 0o600);
          const removedOther = cleanupNonActiveSpeechSidecars(assetsDir, activeClipAbs);
          if (removedOther > 0) {
            this.log(jobId, 'info', 'speech_check', `已清理 ${removedOther} 个非当前片段的残留口播辅助文件。`);
          }
          if (!canKeepMeasured) {
            rmSync(`${activeClipAbs}.speech-observed.json`, { force: true });
          }

          if (!resolved.tools.asrCmd) {
            const note = '未配置本地 POPOST_ASR_CMD，口播字幕与切点按计划节拍对齐（未执行 ASR 词级对齐）';
            runLimitations.push(note);
            this.log(jobId, 'warn', 'speech_check', `${note}，已跳过 speech-check 直接进入时间轴填充。`);
          } else {
            this.log(jobId, 'info', 'speech_check', '正在执行口播词级对齐质检 (popost video speech-check)...');
            const checkRes = await this.runner(
              process.execPath,
              [resolved.tools.cliPath, 'video', 'speech-check', 'project', '--clip', activeClipAbs],
              { cwd: job.workDir, env: localCliEnv, signal, redact: resolved.apiKey },
            );
            assertNotAborted(signal);
            if (checkRes.code !== 0) {
              const detail = checkRes.stderr.trim() || checkRes.stdout.trim().slice(-400) || `exit ${checkRes.code}`;
              throw new Error(`口播词级对齐质检失败: ${detail}`);
            }

            const parsedCheck = parseLastJsonObject<{
              ok?: boolean;
              error?: string;
              clips?: Array<{ share?: number; silent?: boolean; script?: number; heard?: number; spans?: unknown[] }>;
              problems?: Array<{ level?: string; message?: string }>;
            }>(checkRes.stdout);

            if (!parsedCheck) {
              const msg = 'speech-check 未返回可解析的 JSON 结果，无法校验识别覆盖率与告警';
              runLimitations.push(msg);
              this.log(jobId, 'warn', 'speech_check', msg);
            }

            if (parsedCheck?.ok === false) {
              throw new Error(`口播质检未通过: ${parsedCheck.error || '请检查生成视频人声与本地 ASR 配置'}`);
            }

            const fatalProblems = (parsedCheck?.problems ?? []).filter((p) => p?.level === 'error');
            if (fatalProblems.length > 0) {
              throw new Error(
                `口播质检发现错误: ${fatalProblems.map((p) => p.message || '未知错误').join('；')}`,
              );
            }

            const receiptAfter = readOptionalJson<{ measured?: { silent?: boolean; words?: unknown[] } }>(
              `${activeClipAbs}.speech.json`,
            );
            const observedAfter = readOptionalJson<{ spansSeconds?: unknown[] }>(`${activeClipAbs}.speech-observed.json`);
            const zeroHeardSpeech =
              hasSpokenBeats &&
              (parsedCheck?.clips?.some(
                (c) => (c?.script ?? 0) > 0 && (c?.heard === 0 || (Array.isArray(c?.spans) && c.spans.length === 0)),
              ) === true ||
                (Array.isArray(receiptAfter?.measured?.words) && receiptAfter.measured.words.length === 0));
            const isSilent =
              parsedCheck?.clips?.some((c) => c?.silent === true) === true ||
              receiptAfter?.measured?.silent === true ||
              (observedAfter !== null && Array.isArray(observedAfter.spansSeconds) && observedAfter.spansSeconds.length === 0) ||
              zeroHeardSpeech;

            if (isSilent) {
              throw new Error('生成的真人口播视频无有效人声，请检查视频模型是否支持有声生成或切换克隆旁白模式');
            }

            for (const p of parsedCheck?.problems ?? []) {
              if (p?.level === 'warning' && p.message) {
                runLimitations.push(p.message);
                this.log(jobId, 'warn', 'speech_check', p.message);
              }
            }
            speechShare = parsedCheck?.clips?.[0]?.share;
            if (typeof speechShare === 'number' && Number.isFinite(speechShare) && speechShare < 0.7) {
              const lowShareMsg = `口播识别覆盖率偏低 (${Math.round(speechShare * 100)}%)，建议检查口播与字幕对齐情况。`;
              if (!runLimitations.includes(lowShareMsg)) runLimitations.push(lowShareMsg);
              this.log(jobId, 'warn', 'speech_check', lowShareMsg);
            }
          }
        }
      }

      // Release any pre-reserved video/layer/hybrid units satisfied by local cache (keep tts:narration for fill --speak).
      if (job.voiceMode === 'clone_narration') {
        const unusedNonTts = this.db
          .listBudgetReservations({ jobId, status: 'reserved' })
          .filter((r) => r.unitId !== 'tts:narration')
          .map((r) => r.unitId);
        if (unusedNonTts.length > 0) {
          this.db.releaseJobReservedBudget(jobId, unusedNonTts);
        }
      } else {
        this.db.releaseJobReservedBudget(jobId);
      }

      // Template fill
      this.setStage(jobId, 'rendering', 'fill', signal);
      const captionShowAll =
        Boolean(job.plan.captionShowAll) || (job.plan.beats.length > 0 && job.plan.beats.some((b) => b.shown === false));
      if (captionShowAll) {
        this.log(
          jobId,
          'info',
          'fill',
          '检测到部分节拍缺少原片烧录字幕参考 (shown=false)，已自动启用 captionShow: "all" 确保字幕渲染。',
        );
      }
      const fillShots = Array.from({ length: job.plan.shotCount }, (_, idx) => ({
        footage: direct ? `assets/${basename(hostOutPaths[idx]!.path)}` : activeClipRel,
        in: direct ? sourceFrames[idx] ?? 0 : idx === 0 ? 0 : 'continue',
        speed: 1,
        ...(job.voiceMode === 'clone_narration' && !audioDrivenEdit ? { audio: false } : {}),
      }));
      const fillJson = {
        shots: fillShots,
        ...(plan.referenceShots || editing || dub ? { keepCuts: true } : {}),
        // One continuous bed carries the speech receipt. Following each line separately
        // would shorten a shot with a quiet tail and shift the cuts that follow it.
        ...(plan.referenceShots && job.voiceMode === 'native_host' && hasSpokenBeats
          ? { beds: [{ footage: activeClipRel, shots: [1, plan.shotCount] }] } : {}),
        captions: job.plan.beats.map((b) => b.newText),
        ...(captionShowAll ? { captionShow: 'all' as const } : {}),
        ...(job.voiceMode === 'clone_narration' && !audioDrivenEdit ? { voice: 'default' } : {}),
      };
      const fillPath = join(job.workDir, 'fill.json');
      atomicWriteFsync(fillPath, JSON.stringify(fillJson, null, 2), 0o600);

      const fillArgs = [resolved.tools.cliPath, 'video', 'template', 'fill', 'template', '--fill', fillPath, '--out', 'project'];
      const fillEnv: NodeJS.ProcessEnv =
        job.voiceMode === 'clone_narration' && !audioDrivenEdit ? { ...env } : { ...localCliEnv };
      if (job.voiceMode === 'clone_narration' && !audioDrivenEdit) {
        // voice/index.ts hashes MAAS_BASE_URL/model/voice/refText/refAudio into cache keys,
        // so enabling cache solely for fill --speak avoids double-billing succeeded lines on retry.
        delete fillEnv.POPOST_VIDEO_CACHE;
        fillArgs.push('--speak', '--voice-asked', 'user selected voice-clone narration in workbench');
      }
      this.log(jobId, 'info', 'fill', '正在生成时间轴工程与字幕对齐 (popost video template fill)...');
      const fillTtsReservation =
        job.voiceMode === 'clone_narration' && !audioDrivenEdit
          ? this.db.reserveBudgetBatch(
              [{ jobId, unitId: 'tts:narration', billableUnits: 1 }],
              resolved.budget,
            )[0]
          : undefined;
      let fillTtsSettled = false;
      const fillRes = await this.runner(process.execPath, fillArgs, {
        cwd: job.workDir,
        env: fillEnv,
        signal,
        redact: resolved.apiKey,
      }).catch((err) => {
        if (fillTtsReservation && !fillTtsSettled) {
          this.db.settleBudgetReservation(fillTtsReservation.id, 'orphaned_unknown');
          fillTtsSettled = true;
        }
        throw err;
      });
      if (fillTtsReservation && !fillTtsSettled) {
        this.db.settleBudgetReservation(fillTtsReservation.id, fillRes.code === 0 ? 'committed' : 'orphaned_unknown');
        fillTtsSettled = true;
      }
      assertNotAborted(signal);
      if (fillRes.code !== 0) {
        throw new Error(`时间轴填充失败: ${fillRes.stderr || fillRes.stdout.slice(-400)}`);
      }
      const parsedFill = parseLastJsonObject<{
        problems?: Array<{ level?: string; message?: string }>;
        notes?: unknown[];
      }>(fillRes.stdout);
      for (const p of parsedFill?.problems ?? []) {
        if (p?.level === 'warning' && p.message) {
          const expectedZeroCaption =
            editing && plan.beats.length === 0 && /^The (?:fill|plan) has 0 caption lines;/.test(p.message);
          if (!expectedZeroCaption) {
            runLimitations.push(p.message);
          }
          this.log(jobId, expectedZeroCaption ? 'info' : 'warn', 'fill', p.message);
        }
      }
      for (const note of parsedFill?.notes ?? []) {
        if (typeof note === 'string' && /overrun|exceed|longer|too long|超过|超出|过长/i.test(note)) {
          runLimitations.push(note);
          this.log(jobId, 'warn', 'fill', note);
        }
      }

      if (audioDrivenEdit) {
        // Clear any leftover narration track from a prior non-audio-driven run so studio/sync never picks stale voice.m4a.
        const staleVoiceRemoved = cleanupVoiceArtifactsForNativeHost(job.workDir);
        this.db.deleteAssetsByRoles(jobId, ['voice_track']);
        if (staleVoiceRemoved > 0) {
          this.log(jobId, 'info', 'fill', `已清理 ${staleVoiceRemoved} 个旧版旁白音轨文件，防止覆盖音驱口型音轨。`);
        }
      }

      // Register produced narration audio (project/assets/voice.m4a or fallbacks) under dedicated voice_track role
      let producedNarrationUrl: string | undefined;
      const producedNarration =
        job.voiceMode === 'clone_narration' && !audioDrivenEdit
          ? findProducedNarrationFile(job.workDir)
          : null;
      if (job.voiceMode === 'clone_narration' && !audioDrivenEdit && producedNarration) {
        assertNotAborted(signal);
        if (!this.db.getJob(jobId)) return;
        const narAsset = this.db.upsertAsset({
          id: randomUUID(),
          jobId,
          role: 'voice_track',
          filename: producedNarration.filename,
          relPath: producedNarration.relPath,
          mime: producedNarration.mime,
          sizeBytes: statSync(join(job.workDir, producedNarration.relPath)).size,
        });
        producedNarrationUrl = `${narAsset.url}?v=${Date.now()}`;
      }

      // Render final MP4 (always disable cloud sync and strip API secrets)
      const nonApiEnv = stripApiSecrets(env);
      this.setStage(jobId, 'rendering', 'render', signal);
      mkdirSync(join(job.workDir, 'project/out'), { recursive: true });
      const finalRel = 'project/out/final.mp4';
      const finalAbs = join(job.workDir, finalRel);
      this.log(jobId, 'info', 'render', '正在渲染最终成片 MP4 (popost video render --cloud off)...');
      const renderRes = await this.runner(
        process.execPath,
        [resolved.tools.cliPath, 'video', 'render', 'project', '--out', finalRel, '--cloud', 'off'],
        {
          cwd: job.workDir,
          env: nonApiEnv,
          signal,
          redact: resolved.apiKey,
          onStderrLine: (line) => this.log(jobId, 'progress', 'render', line),
        },
      );
      assertNotAborted(signal);
      if (renderRes.code !== 0 || !existsSync(finalAbs)) {
        throw new Error(`成片渲染失败: ${renderRes.stderr || renderRes.stdout.slice(-400)}`);
      }
      const parsedRender = parseLastJsonObject<Parameters<typeof assessQuality>[0]['render']>(renderRes.stdout);
      for (const p of parsedRender?.problems ?? []) {
        if (p?.message) {
          if (!runLimitations.includes(p.message)) runLimitations.push(p.message);
          this.log(jobId, 'warn', 'render', p.message);
        }
      }
      // CLI review records are keyed by exact render bytes, even for a stream-copy remux.
      this.log(jobId, 'info', 'render', '正在比对参考片、检查切点和复核成片…');
      const reviewed = await this.reviewOutput(job, signal, { render: parsedRender ?? undefined, speechShare, portraitFrames });
      let wave2AudioReport: JobResult['audioMixReport'];
      let ctaTailSec = 0;
      let aigcBadgeApplied: JobResult['aigcBadgeApplied'];
      const mayMix = Boolean((producedNarration || audioDrivenEdit) && job.recipe && job.recipe.audioMix.mode !== 'keep_original');
      const shouldAppendCta = Boolean(job.recipe?.captionErase.endCardCta?.enabled);
      const shouldApplyAigcBadge = Boolean(job.recipe?.aigcBadge?.enabled);
      if (mayMix || shouldAppendCta || shouldApplyAigcBadge) {
        const quality = reviewed.quality;
        const mainArtifactHash = quality?.artifactHash;
        const replayed = await this.replayWave2PostProcessing({
          job,
          plan,
          finalAbs,
          voiceAbs: audioDrivenEdit
            ? approval?.dubAudioAbs ?? null
            : producedNarration ? join(job.workDir, producedNarration.relPath) : null,
          preserveVideoAudio: Boolean(audioDrivenEdit && job.recipe?.audioMix.mode !== 'keep_original'),
          mayMix,
          shouldAppendCta,
          shouldApplyAigcBadge,
          signal,
          baseArtifactHash: mainArtifactHash,
          reviewedDurationSec: reviewed.durationSec,
        });
        wave2AudioReport = replayed.audioMixReport;
        ctaTailSec = replayed.ctaTailSec;
        aigcBadgeApplied = replayed.aigcBadgeApplied;
        for (const msg of replayed.warnings) {
          runLimitations.push(msg);
          this.log(jobId, 'warn', 'render', msg);
        }
        if (quality && replayed.artifactHash && replayed.artifactHash !== mainArtifactHash && replayed.fileStamp) {
          quality.fileStamp = replayed.fileStamp;
          quality.artifactHash = replayed.artifactHash;
          if (quality.basis) {
            quality.basis = {
              ...quality.basis,
              ctaTailSec,
              ...(replayed.mainArtifactHash ? { mainArtifactHash: replayed.mainArtifactHash } : {}),
            };
          }
          reviewed.durationSec = replayed.finalDurationSec ??
            (reviewed.durationSec !== undefined ? Number((reviewed.durationSec + ctaTailSec).toFixed(2)) : undefined);
        }
      } else {
        rmSync(join(job.workDir, 'project/out/main.mp4'), { force: true });
      }
      for (const reason of reviewed.quality?.reasons ?? []) {
        if (reason.includes('look exit')) runLimitations.push(reason);
        this.log(jobId, 'warn', 'render', reason);
      }
      assertNotAborted(signal);
      if (!this.db.getJob(jobId)) return;
      const finalAsset = this.db.upsertAsset({
        id: randomUUID(),
        jobId,
        role: 'final_mp4',
        filename: 'final.mp4',
        relPath: finalRel,
        mime: 'video/mp4',
        sizeBytes: statSync(finalAbs).size,
      });

      const latest = this.db.getJob(jobId);
      if (!latest || latest.status === 'cancelled') return;
      assertNotAborted(signal);

      const prevResult: JobResult = { ...(latest.result ?? {}) };
      delete prevResult.ctaTailSec;
      delete prevResult.audioMixReport;
      delete prevResult.aigcBadgeApplied;
      delete prevResult.reviewSheetUrl;
      delete prevResult.limitations;
      delete prevResult.speechShare;
      delete prevResult.studioModifiedAt;
      delete prevResult.studioExportAvailable;
      delete prevResult.anchorPromptStale;
      if (job.voiceMode === 'native_host') {
        delete prevResult.clonedWavUrl;
      }
      const result = applyQualityDeliveryGate({
        ...prevResult,
        outputMp4Url: `${finalAsset.url}?v=${Date.now()}`,
        renderedVoiceMode: job.voiceMode,
        renderedLayout: layoutStamp(plan),
        ...(producedNarrationUrl ? { clonedWavUrl: producedNarrationUrl } : {}),
        ...(multiLayerArtifacts ? { layerArtifacts: multiLayerArtifacts } : {}),
        ...(wave2AudioReport ? { audioMixReport: wave2AudioReport } : {}),
        ...(ctaTailSec > 0 ? { ctaTailSec } : {}),
        ...(aigcBadgeApplied ? { aigcBadgeApplied } : {}),
        ...reviewed,
        ...(speechShare !== undefined ? { speechShare } : {}),
        ...(runLimitations.length > 0 ? { limitations: runLimitations } : {}),
      });

      const completed = this.db.updateJob(jobId, { status: 'completed', stage: 'done', result, errorMessage: null });
      if (completed) this.emitJob(jobId, completed);
      this.log(
        jobId,
        result.quality?.status === 'needs_iteration' ? 'warn' : 'info',
        'done',
        result.quality?.status === 'needs_iteration'
          ? '成片已渲染，但质检未通过，不能作为交付成片。请查看质检说明并修改后重做。'
          : '复刻成片渲染完成！可并排对比预览或跳转 Popost Video Studio 精修。',
      );
    } catch (err) {
      this.db.releaseJobReservedBudget(jobId);
      this.recordFailure(jobId, signal, err, apiKeyForRedaction);
    }
  }

  /** Replays Wave 2 post-render audio mixing and post-QC end-card CTA append on a staged copy of finalAbs. */
  async replayWave2PostProcessing(params: {
    job: JobRecord;
    plan: JobPlan | null;
    finalAbs: string;
    voiceAbs: string | null;
    preserveVideoAudio?: boolean;
    mayMix: boolean;
    shouldAppendCta: boolean;
    shouldApplyAigcBadge?: boolean;
    signal: AbortSignal;
    baseArtifactHash?: string;
    reviewedDurationSec?: number;
  }): Promise<{
    audioMixReport?: JobResult['audioMixReport'];
    aigcBadgeApplied?: JobResult['aigcBadgeApplied'];
    ctaTailSec: number;
    mainArtifactHash?: string;
    finalDurationSec?: number;
    fileStamp?: string;
    artifactHash?: string;
    warnings: string[];
  }> {
    const {
      job,
      plan,
      finalAbs,
      voiceAbs,
      preserveVideoAudio = false,
      mayMix,
      shouldAppendCta,
      shouldApplyAigcBadge = false,
      signal,
      reviewedDurationSec,
    } = params;
    if (!mayMix && !shouldAppendCta && !shouldApplyAigcBadge) {
      return { ctaTailSec: 0, warnings: [] };
    }
    const resolved = this.configStore.getResolved();
    const ffmpegEnv = stripApiSecrets(process.env);
    const warnings: string[] = [];
    let wave2AudioReport: JobResult['audioMixReport'];
    let aigcBadgeApplied: JobResult['aigcBadgeApplied'];
    let badgeModified = false;
    const mainArtifactHash = params.baseArtifactHash ?? (await artifactHash(finalAbs, signal));
    const effectivePlan = plan ?? ({ canvasWidth: 1280, canvasHeight: 720 } as JobPlan);
    const mainAbs = join(job.workDir, 'project/out/main.mp4');
    let createdMainBackup = false;
    let mixed = false;
    let delivery;
    try {
      delivery = await processReviewedDelivery(finalAbs, mainArtifactHash, signal, async (staged) => {
        // Backup un-postprocessed main.mp4 once upfront so fallback/skip inside any stage never deletes it
        // before downstream stages (like AIGC badge overlay) complete hash verification.
        copyFileSync(staged, mainAbs);
        createdMainBackup = true;
        if (mayMix) {
          wave2AudioReport = await mixWave2AudioPostRender({
            job,
            recipe: job.recipe,
            finalAbs: staged,
            voiceAbs,
            preserveVideoAudio,
            tools: resolved.tools,
            runner: this.runner,
            options: { cwd: job.workDir, env: ffmpegEnv, signal, redact: resolved.apiKey },
            onLog: (level, stage, message) => this.log(job.id, level, stage, message),
          });
        }
        mixed = Boolean(wave2AudioReport && wave2AudioReport.engine !== 'off');
        if (wave2AudioReport?.fallbackReason) {
          warnings.push(wave2AudioReport.fallbackReason);
        }
        if (mixed) {
          const info = await probeMediaInfo(staged, this.runner, resolved.tools.ffmpegBin, undefined, signal);
          if (!info.hasAudio || !info.durationSec || (reviewedDurationSec && Math.abs(info.durationSec - reviewedDurationSec) > 0.25)) {
            throw new Error('混音后音轨或时长异常，请检查配音和背景乐。');
          }
        }
        const ctaOut = shouldAppendCta
          ? await appendWave2CtaPostQc({
              preserveMain: true,
              job,
              plan: effectivePlan,
              recipe: job.recipe,
              finalAbs: staged,
              tools: resolved.tools,
              runner: this.runner,
              options: { cwd: job.workDir, env: ffmpegEnv, signal, redact: resolved.apiKey },
              onLog: (level, stage, message) => this.log(job.id, level, stage, message),
            })
          : { ctaTailSec: 0 };
        if (shouldApplyAigcBadge) {
          const badgeRes = await applyAigcBadgeOverlay({
            finalMp4Abs: staged,
            workDir: job.workDir,
            badge: job.recipe?.aigcBadge,
            width: effectivePlan.canvasWidth,
            height: effectivePlan.canvasHeight,
            tools: resolved.tools,
            runner: this.runner,
            options: { cwd: job.workDir, env: ffmpegEnv, signal, redact: resolved.apiKey },
          });
          aigcBadgeApplied = badgeRes.report;
          badgeModified = badgeRes.ok;
          if (!badgeRes.ok && badgeRes.report.fallbackReason) {
            warnings.push(badgeRes.report.fallbackReason);
          } else if (badgeRes.ok) {
            this.log(job.id, 'info', 'render', `已叠加本地 AIGC 显式角标「${badgeRes.report.label}」。`);
          }
        }
        const anyModified = mixed || ctaOut.ctaTailSec > 0 || badgeModified;
        if (anyModified && mainArtifactHash && (await artifactHash(mainAbs, signal)) !== mainArtifactHash) {
          throw new Error('交付处理期间主片已更改，请重新生成。');
        }
        if (!anyModified && createdMainBackup) {
          rmSync(mainAbs, { force: true });
          createdMainBackup = false;
        }
        return ctaOut;
      });
    } catch (err) {
      if (createdMainBackup) {
        rmSync(mainAbs, { force: true });
      }
      throw err;
    }
    const modified = mixed || delivery.result.ctaTailSec > 0 || badgeModified;
    return {
      audioMixReport: wave2AudioReport,
      ...(aigcBadgeApplied ? { aigcBadgeApplied } : {}),
      ctaTailSec: delivery.result.ctaTailSec,
      ...(modified && mainArtifactHash ? { mainArtifactHash } : {}),
      ...(delivery.result.finalDurationSec !== undefined ? { finalDurationSec: delivery.result.finalDurationSec } : {}),
      fileStamp: delivery.fileStamp,
      artifactHash: delivery.digest,
      warnings,
    };
  }
}
