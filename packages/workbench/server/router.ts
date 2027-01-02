import { resolveInsideRegularFile } from './dub-audio.ts';
import { EditTickets, fetchIntegrationProfile, type EditApproval } from './edit-contract.ts';
import { resolveJobLipSyncRoute, supportsAudioDrivenFieldGuards, supportsReferenceAudiosFromProfile } from './lip-sync-policy.ts';
import { editHistory } from './edit-history.ts';
import { execFile } from 'node:child_process';
import { visionModels } from '../shared/director-models.ts';
import { defaultVideoModel, pickSupportedVideoResolution } from '../shared/portrait-model.ts';
import { createHmac, randomUUID } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
} from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isDeepStrictEqual } from 'node:util';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  MAX_REF_AUDIO_TEXT_LEN,
  MAX_TITLE_LEN,
  MAX_TOPIC_LEN,
  productionQuoteKey,
  selectionContext,
  QUALITY_POLICY_VERSION,
  type EditBox,
  type EditTarget,
  sourceEditLayers,
  type AnchorStrategy,
  type DraftCompanionItem,
  type DraftExportResult,
  type DraftExportTarget,
  type DraftTargetInfo,
  type JobModels,
  type JobRecord,
  type JobResult,
  type ModelCapabilityMeta,
  type VoiceMode,
} from '../shared/types.ts';
import { ConfigValidationError, type ConfigStore, type ConfigUpdatePatch, type ResolvedWorkbenchConfig } from './config.ts';
import { BudgetLimitError, type BudgetReservationItem, type UpdateJobPatch, type WorkbenchDb } from './db.ts';
import type { JobEventHub } from './event-hub.ts';
import { parseLastJsonObject } from './child-output.ts';
import { countTtsChars, estimateProductionCost, listGroupedModels, redactSecret } from './maas-client.ts';
import { refreshCaptionInput } from './caption-update.ts';
import { effectiveSourceClipRel } from './source-edit.ts';
import { isHybridWindowJob } from '../shared/hybrid-plan.ts';
import { buildHybridEstimateOptions, resolveHybridBillableUnits } from './hybrid-window-orchestrator.ts';
import { deriveRecipeFromLegacyJob, hasStructuralRecipeChange, isPersonLayerKind, isSourceDub, requiresNarration } from '../shared/recipe.ts';
import {
  assertLayerRefCapacity,
  attachUploadedCtaImageAsset,
  attachUploadedLayerAsset,
  clearRecipeBoxes,
  DELETABLE_ASSET_ROLES,
  detachDeletedAssetFromRecipe,
  MULTI_SLOT_UPLOAD_ROLES,
  RecipeValidationError,
  resolveUploadRelPath,
  syncLegacyFromRecipe,
  validateRecipeForJob,
} from './replacement-slots.ts';
import {
  CONSENT_MANIFEST_FILENAME,
  ConsentValidationError,
  readConsentManifest,
  writeConsentManifest,
} from './compliance.ts';
import { editConflict } from './edit-intent.ts';
import { deriveJobFromOutput, JobRelayError } from './job-relay.ts';
import { deriveHookVariants } from './hook-variants.ts';
import {
  collectPopostLinkSecrets,
  detectPopostLinkAuth,
  extractAndValidateSocialUrl,
  extractPostBundleTopic,
  normalizePopostAuthEnv,
  resolveParsedVideoFile,
  runPopostLinkCli,
  scrubLinkSecrets,
} from './popost-link.ts';
import { selectedBox } from './instance-track.ts';
import {
  MAX_SINGLE_CLIP_SEC,
  MAX_TOTAL_DURATION_SEC,
  isHostShot,
  isActiveSecondaryShot,
} from './storyboard.ts';
import { artifactHash } from './quality.ts';
import { expireVisual, LAYOUT_CHANGED, layoutChanged, layoutStamp } from './vision.ts';
import {
  applyQualityDeliveryGate,
  defaultChildRunner,
  probeMediaDuration,
  stripApiSecrets,
  type ChildRunner,
  type ReplicationPipeline,
} from './pipeline.ts';
import type { JobQueue } from './queue.ts';
import { StudioPoolError, type StudioProcessPool } from './studio-pool.ts';
import { checkLoopbackCsrf } from './router-csrf.ts';
import {
  ALLOWED_UPLOAD_EXTS,
  SAFE_JOB_FILE_MIME_MAP,
  isRegularNonSymlinkFile,
  isRelInside,
  isUploadRole,
  readReferencedProjectFiles,
  resolveCanonicalPath,
  resolveInside,
  resolveUploadExtension,
  safeRmPath,
  sendFileWithRange,
  writeFileAtomicNoSymlink,
  type UploadRole,
} from './router-files.ts';
import {
  DEFAULT_MAX_UPLOAD_BYTES,
  HttpError,
  formatMaxBytes,
  isPlainObject,
  parseContentLengthHeader,
  parseOptionalLanguage,
  parsePaginationParam,
  readJsonBody,
  safeDecode,
  sendJson,
  sendPayloadTooLarge,
  streamUploadToTempFile,
  waitWithTimeout,
} from './router-http.ts';
import {
  MAX_ANCHOR_PROMPT_LEN,
  hasEditInput,
  parseEditTarget,
  validateEditSettings,
  validateJobPlan,
  validateOptionalBoundedString,
  validateSourceEditPlan,
} from './router-plan-validate.ts';
import {
  clearFinalDeliverables,
  enrichJobWithStudioState,
  findNewestStudioExport,
  invalidateAnchorArtifacts,
  invalidateChangedOutput,
  invalidateJobArtifacts,
  studioExportIsStale,
} from './router-studio-state.ts';

export { checkLoopbackCsrf, invalidateJobArtifacts };

export interface RouterDeps {
  db: WorkbenchDb;
  configStore: ConfigStore;
  hub: JobEventHub;
  queue: JobQueue;
  pipeline: ReplicationPipeline;
  studioPool: StudioProcessPool;
  staticDir?: string;
  fetchImpl?: typeof fetch;
  maxUploadBytes?: number;
}

const VALID_ANCHOR_STRATEGIES = new Set<string>(['faithful_bg', 'creative', 'raw_original', 'source_edit']);
const MAX_PREVIEW_TEXT_LEN = 1000;
const MAX_MODEL_NAME_LEN = 200;
const DEFAULT_JOB_TITLE = '新爆款视频复刻';
const PROBE_TIMEOUT_MS = 30_000;
const LINK_QUOTE_TIMEOUT_MS = 20_000;
const LINK_PARSE_TIMEOUT_MS = 180_000;
const DRAFT_EXPORT_TIMEOUT_MS = 10 * 60_000;
const SAFE_JOB_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const DRAFT_REQUEST_ID_RE = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const VALID_DRAFT_TARGETS = new Set<string>(['jianying', 'capcut']);
const SAFE_DRAFT_AUDIO_EXTS = new Set(['.wav', '.mp3', '.m4a', '.ogg', '.flac', '.aac']);

function createBoundedProbeRunner(signal: AbortSignal, timeoutMs = PROBE_TIMEOUT_MS, toolEnv: NodeJS.ProcessEnv = {}): ChildRunner {
  return (cmd, args) =>
    new Promise((resolveRun) => {
      if (signal.aborted) {
        resolveRun({ code: -1, stdout: '', stderr: '' });
        return;
      }
      execFile(
        cmd,
        [...args],
        {
          env: { ...stripApiSecrets(process.env, { includePopostHome: true }), ...toolEnv },
          signal,
          timeout: timeoutMs,
          killSignal: 'SIGKILL',
          maxBuffer: 2 * 1024 * 1024,
        },
        (err, stdout, stderr) => {
          const codeField = err && (err as { code?: unknown }).code;
          const exitCode = typeof codeField === 'number' ? codeField : err ? 1 : 0;
          resolveRun({
            code: exitCode,
            stdout: typeof stdout === 'string' ? stdout : String(stdout ?? ''),
            stderr: typeof stderr === 'string' ? stderr : String(stderr ?? ''),
          });
        },
      );
    });
}

// Decode the staged file to EOF. Metadata alone also succeeds for audio-only
// containers and truncated fast-start MP4s. V excludes attached cover art.
async function validateVideoUpload(path: string, tools: ResolvedWorkbenchConfig['tools'], signal: AbortSignal) {
  if (!tools.ffmpegAvailable) throw new HttpError(400, '校验参考视频需要 FFmpeg，请安装或设置 POPOST_FFMPEG。');
  const decoded = await createBoundedProbeRunner(signal, 180_000)(tools.ffmpegBin, [
    '-nostdin', '-v', 'error', '-xerror', '-stats_period', '10', '-progress', 'pipe:1',
    '-format_whitelist', 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm',
    '-i', path, '-map', '0:V:0', '-an', '-sn', '-dn', '-f', 'null', '-',
  ]);
  if (signal.aborted) throw new HttpError(409, '任务操作已取消');
  // Matroska/WebM may report premature EOF at error level but still exit 0.
  if (decoded.code !== 0 || decoded.stderr.trim() || !/^frame= *[1-9]/m.test(decoded.stdout) || !/^progress=end\s*$/m.test(decoded.stdout)) {
    throw new HttpError(400, '参考视频无法完整解码或校验超时。请检查文件或转为 H.264 MP4 后重试，原素材和工程已保留。');
  }
  const us = Number([...decoded.stdout.matchAll(/^out_time_us=(\d+)/gm)].at(-1)?.[1]);
  return Number.isFinite(us) && us > 0 ? us / 1_000_000 : null;
}

async function assertRenderReady(tools: ResolvedWorkbenchConfig['tools'], signal: AbortSignal, workDir: string) {
  const probe = await createBoundedProbeRunner(signal, PROBE_TIMEOUT_MS, {
    POPOST_FFMPEG: tools.ffmpegBin, POPOST_HOME: join(workDir, '.popost-home'),
  })(process.execPath, [tools.cliPath, 'video', 'doctor']);
  if (signal.aborted) throw new HttpError(409, '任务操作已取消');
  if (probe.code === 0) {
    try {
      const report = JSON.parse(probe.stdout);
      if (report.ok === true && report.browser === true && report.ffmpeg) return;
    } catch { /* Failed or incomplete probe. */ }
  }
  throw new HttpError(400, '渲染环境检查失败，未提交生成。请检查 Chrome / Chromium（POPOST_CHROME）、FFmpeg 和 CLI，再重试。');
}

function attachDraftCompanions(
  job: JobRecord,
  db: WorkbenchDb,
  cliResult: { directory: string; root: string; receiptId: string; target: DraftExportTarget },
  requestId: string,
): DraftExportResult['companions'] | undefined {
  const items: DraftCompanionItem[] = [];
  const referenced = readReferencedProjectFiles(job.workDir);
  const projectDir = resolveInside(job.workDir, 'project');
  const voiceAsset = db.getAssetByRole(job.id, 'voice_track');
  const voiceAbs = voiceAsset ? resolveInside(job.workDir, voiceAsset.relPath) : null;
  const validVoice = Boolean(voiceAsset && isRegularNonSymlinkFile(voiceAbs));

  const audioMode = job.recipe?.audioMix.mode ?? 'keep_original';
  const separationEnabled = audioMode === 'replace_voice_keep_bgm' && job.recipe?.audioMix.separationEngine !== 'off';
  const customBgmId = job.recipe?.audioMix.customBgmAssetId;
  const usesCustomBgm = audioMode === 'custom_bgm' || (audioMode === 'full_narration_replace' && Boolean(customBgmId));
  const separatedAsset = separationEnabled ? db.getAssetByRole(job.id, 'separated_bgm') : null;
  const customBgmAsset = usesCustomBgm && customBgmId
    ? (job.assets ?? []).find((a) => a.id === customBgmId && a.role === 'bgm_audio')
    : undefined;
  const bgmCandidate: { relPath: string; source: 'separated' | 'custom_bgm' } | null = (() => {
    if (separationEnabled) {
      if (separatedAsset && isRegularNonSymlinkFile(resolveInside(job.workDir, separatedAsset.relPath))) {
        return { relPath: separatedAsset.relPath, source: 'separated' };
      }
      if (isRegularNonSymlinkFile(resolveInside(job.workDir, 'inputs/bgm.wav'))) {
        return { relPath: 'inputs/bgm.wav', source: 'separated' };
      }
    }
    if (usesCustomBgm && customBgmAsset && isRegularNonSymlinkFile(resolveInside(job.workDir, customBgmAsset.relPath))) {
      return { relPath: customBgmAsset.relPath, source: 'custom_bgm' };
    }
    return null;
  })();
  const expectsBgmCompanion = separationEnabled || usesCustomBgm;

  const ctaTailSec = job.result?.ctaTailSec ?? job.result?.quality?.basis?.ctaTailSec ?? 0;
  const ctaCfg = job.recipe?.captionErase.endCardCta;
  const hasCta = ctaTailSec > 0 || Boolean(ctaCfg?.enabled);
  if (!validVoice && !bgmCandidate && !expectsBgmCompanion && !hasCta) {
    return undefined;
  }

  let extrasDirAbs: string | null = null;
  if (isAbsolute(cliResult.root) && isAbsolute(cliResult.directory)) {
    const rootReal = resolveCanonicalPath(cliResult.root);
    const dirReal = resolveCanonicalPath(cliResult.directory);
    if (
      rootReal &&
      dirReal &&
      isRelInside(relative(rootReal, dirReal)) &&
      basename(cliResult.directory).toLowerCase() === `popost-${requestId.toLowerCase()}`
    ) {
      try {
        const dirStat = lstatSync(cliResult.directory);
        const markerAbs = join(dirReal, '.popost-export.json');
        if (!dirStat.isSymbolicLink() && dirStat.isDirectory() && isRegularNonSymlinkFile(markerAbs)) {
          const marker = JSON.parse(readFileSync(markerAbs, 'utf8')) as { receiptId?: unknown; target?: unknown };
          if (
            typeof marker.receiptId === 'string' &&
            marker.receiptId.toLowerCase() === requestId.toLowerCase() &&
            marker.target === cliResult.target
          ) {
            const candidateExtras = join(dirReal, 'extras');
            mkdirSync(candidateExtras, { recursive: true });
            const exStat = lstatSync(candidateExtras);
            if (!exStat.isSymbolicLink() && exStat.isDirectory()) extrasDirAbs = candidateExtras;
          }
        }
      } catch {
        extrasDirAbs = null;
      }
    }
  }

  const copyCompanion = (srcAbs: string, baseName: string): string | undefined => {
    if (!extrasDirAbs) return undefined;
    const rawExt = extname(srcAbs).toLowerCase();
    const fileName = `${baseName}${SAFE_DRAFT_AUDIO_EXTS.has(rawExt) ? rawExt : '.wav'}`;
    const destAbs = join(extrasDirAbs, fileName);
    try {
      if (existsSync(destAbs) && lstatSync(destAbs).isSymbolicLink()) return undefined;
      const tmpAbs = `${destAbs}.${randomUUID().slice(0, 8)}.tmp`;
      try {
        copyFileSync(srcAbs, tmpAbs);
        renameSync(tmpAbs, destAbs);
      } catch (err) {
        safeRmPath(tmpAbs);
        throw err;
      }
      return `extras/${fileName}`;
    } catch {
      return undefined;
    }
  };

  if (voiceAsset && voiceAbs && validVoice) {
    const projectRel = projectDir ? relative(projectDir, voiceAbs).replace(/\\/g, '/') : '';
    const includedInDraft = Boolean(projectRel && !projectRel.startsWith('..') && referenced.has(projectRel));
    const copiedRelPath = copyCompanion(voiceAbs, 'voice-track');
    items.push({
      kind: 'voice_track',
      label: '独立克隆人声轨',
      sourceRelPath: voiceAsset.relPath,
      ...(copiedRelPath ? { copiedRelPath } : {}),
      includedInDraft,
      note: copiedRelPath
        ? includedInDraft
          ? `已写入草稿音频轨，并另存副本 ${copiedRelPath} 便于单独调音；原工程与 final.mp4 未改动。`
          : `原 video.json 未包含此独立配音轨，已拷入 ${copiedRelPath} 供拖入轨道使用；原工程与 final.mp4 未改动。`
        : includedInDraft
          ? '已写入草稿音频轨（附属副本未拷入，原工程与 final.mp4 未改动）。'
          : '检测到独立配音轨，但未能拷入草稿目录（请手动从任务目录导入，原成片未改动）。',
    });
  }

  if (bgmCandidate) {
    const bgmAbs = resolveInside(job.workDir, bgmCandidate.relPath)!;
    const isCustom = bgmCandidate.source === 'custom_bgm';
    const copiedRelPath = copyCompanion(bgmAbs, isCustom ? 'custom-bgm' : 'separated-bgm');
    const gainDb = job.result?.audioMixReport?.bgmGainDb ?? job.recipe?.audioMix.bgmGainDb;
    const gainHint = typeof gainDb === 'number' && Number.isFinite(gainDb) ? `，建议增益 ${gainDb}dB` : '';
    items.push({
      kind: 'separated_bgm',
      label: isCustom ? '自定义 BGM 音轨' : '分离背景音乐轨 (BGM)',
      sourceRelPath: bgmCandidate.relPath,
      ...(copiedRelPath ? { copiedRelPath } : {}),
      includedInDraft: false,
      note: copiedRelPath
        ? `后处理混音不在 video.json 工程轨内，已拷入 ${copiedRelPath}${gainHint}，可拖入剪映/CapCut 背景音乐轨；原成片 final.mp4 未改动。`
        : `检测到独立 BGM（${bgmCandidate.relPath}），但未能拷入草稿目录；原成片 final.mp4 未改动。`,
    });
  } else if (expectsBgmCompanion) {
    items.push({
      kind: 'separated_bgm',
      label: usesCustomBgm ? '自定义 BGM 音轨' : '背景音乐轨 (BGM)',
      includedInDraft: false,
      note: usesCustomBgm
        ? '当前任务配置了自定义 BGM，但未找到可拷入的音频文件；草稿仅含工程音轨，原成片 final.mp4 未改动。'
        : '当前任务配置了分离背景音乐模式，但未找到可拷入的独立 BGM 文件；草稿仅含工程音轨，原成片 final.mp4 未改动。',
    });
  }

  if (hasCta) {
    const ctaTitle = ctaCfg?.title?.trim() ? `（${ctaCfg.title.trim()}）` : '';
    items.push({
      kind: 'end_card_cta',
      label: '品牌尾帧 CTA 卡片',
      includedInDraft: false,
      note: ctaTailSec > 0
        ? `成片 final.mp4 末尾已编码拼接 ${ctaTailSec}s 品牌尾帧 CTA${ctaTitle}；该尾卡不在 video.json 时间轴内，请在剪映/CapCut 中按需补齐片尾或截取 final.mp4 尾段，原片未改动。`
        : `当前任务启用了品牌尾帧 CTA${ctaTitle}，但草稿工程 video.json 不含后置拼接尾卡，请在剪映/CapCut 中按需补齐，原片未改动。`,
    });
  }

  if (!extrasDirAbs) return { items };
  const manifestRelPath = 'extras/popost-companions.json';
  const readmeRelPath = 'extras/README-popost.txt';
  try {
    writeFileAtomicNoSymlink(
      join(extrasDirAbs, 'popost-companions.json'),
      JSON.stringify({ version: 1, receiptId: cliResult.receiptId, target: cliResult.target, items }, null, 2) + '\n',
    );
    const readmeLines = [
      'Popost 导出草稿附属说明（原工程 video.json 与成片 final.mp4 均保持只读未改动）',
      '',
      ...items.map((item, idx) => `${idx + 1}. [${item.label}] ${item.note}`),
      '',
    ];
    writeFileAtomicNoSymlink(join(extrasDirAbs, 'README-popost.txt'), readmeLines.join('\n'));
    return { dirRelPath: 'extras', manifestRelPath, readmeRelPath, items };
  } catch {
    return { items };
  }
}

interface EstimateGuardState {
  deletingJobs: ReadonlySet<string>;
  signal?: AbortSignal;
}

async function recomputeJobEstimate(
  deps: RouterDeps,
  job: JobRecord,
  options: { useTrimSpan?: boolean; guard?: EstimateGuardState } = {},
): Promise<JobRecord | null> {
  if (!job.plan) return job;
  const resolved = deps.configStore.getResolved();

  const effectiveModels: JobModels = {
    llm: job.models.llm || resolved.defaults.llm,
    image: job.models.image || resolved.defaults.image,
    video: job.models.video || resolved.defaults.video,
    videoResolution: job.models.videoResolution || resolved.defaults.videoResolution,
    tts: job.models.tts || resolved.defaults.tts,
  };

  const snapshot = {
    updatedAt: job.updatedAt,
    voiceMode: job.voiceMode,
    anchorStrategy: job.anchorStrategy,
    trimStartSec: job.trimStartSec,
    trimEndSec: job.trimEndSec,
    modelsJson: JSON.stringify(job.models),
    planVersion: job.plan?.planVersion ?? null,
    baseUrl: resolved.baseUrl,
    hasApiKey: Boolean(resolved.apiKey),
    effectiveModelsJson: JSON.stringify(effectiveModels),
  };

  const canApplySnapshot = (): JobRecord | null => {
    if (options.guard?.signal?.aborted) return null;
    if (options.guard?.deletingJobs.has(job.id)) return null;
    if (deps.queue.isBusy(job.id)) return null;
    const latest = deps.db.getJob(job.id);
    if (!latest) return null;
    const currentResolved = deps.configStore.getResolved();
    const currentEffectiveModels: JobModels = {
      llm: latest.models.llm || currentResolved.defaults.llm,
      image: latest.models.image || currentResolved.defaults.image,
      video: latest.models.video || currentResolved.defaults.video,
      videoResolution: latest.models.videoResolution || currentResolved.defaults.videoResolution,
      tts: latest.models.tts || currentResolved.defaults.tts,
    };
    const sameSnapshot =
      latest.updatedAt === snapshot.updatedAt &&
      latest.voiceMode === snapshot.voiceMode &&
      latest.anchorStrategy === snapshot.anchorStrategy &&
      latest.trimStartSec === snapshot.trimStartSec &&
      latest.trimEndSec === snapshot.trimEndSec &&
      JSON.stringify(latest.models) === snapshot.modelsJson &&
      (latest.plan?.planVersion ?? null) === snapshot.planVersion &&
      currentResolved.baseUrl === snapshot.baseUrl &&
      Boolean(currentResolved.apiKey) === snapshot.hasApiKey &&
      JSON.stringify(currentEffectiveModels) === snapshot.effectiveModelsJson;
    return sameSnapshot ? latest : null;
  };

  if (!resolved.baseUrl || !resolved.apiKey) {
    const current = canApplySnapshot();
    if (!current) {
      if (options.guard?.deletingJobs.has(job.id)) return null;
      return deps.db.getJob(job.id);
    }
    return deps.db.updateJob(job.id, { estimate: null });
  }

  const spanSec = Math.max(4, Math.ceil(Math.max(1, job.trimEndSec - job.trimStartSec)));
  const activePlanShots = job.plan.shots.filter(
    (s) => isHostShot(s) || isActiveSecondaryShot(s, job.plan!.hasSplitScreen),
  );
  const hostShotsCount = activePlanShots.filter(isHostShot).length;
  const shotsForEstimate =
    options.useTrimSpan && hostShotsCount === 1 && spanSec <= MAX_SINGLE_CLIP_SEC
      ? activePlanShots.map((s) => (s.kind === 'host_talk' ? { ...s, seconds: spanSec } : s))
      : activePlanShots;
  const totalChars = job.plan.beats.reduce((sum, b) => sum + countTtsChars(b.newText), 0);
  const personAsset = deps.db.getAssetByRole(job.id, 'person_image');
  const anchorSpanSec = Math.max(3, job.trimEndSec - job.trimStartSec);
  const includeAnchorImage =
    Boolean(personAsset) && job.anchorStrategy !== 'raw_original' && anchorSpanSec <= MAX_TOTAL_DURATION_SEC;

  try {
    const estimate = await estimateProductionCost(
      resolved.baseUrl,
      resolved.apiKey,
      effectiveModels,
      shotsForEstimate,
      job.voiceMode,
      totalChars,
      deps.fetchImpl,
      options.guard?.signal,
      job.anchorStrategy === 'source_edit'
        ? isHybridWindowJob(job, job.plan)
          ? buildHybridEstimateOptions(job, job.plan)
          : { sourceEdit: true, editNarration: true, editLayers: sourceEditLayers(job.plan, job.recipe) }
        : isSourceDub(job.anchorStrategy, job.recipe) ? { reuseSourceVideo: true } : { includeAnchorImage },
    );
    const current = canApplySnapshot();
    if (!current) {
      if (options.guard?.deletingJobs.has(job.id)) return null;
      return deps.db.getJob(job.id);
    }
    return deps.db.updateJob(job.id, { estimate });
  } catch {
    // Preserve the prior estimate on transient fetch failure instead of silently wiping it.
    const current = canApplySnapshot();
    if (!current) {
      if (options.guard?.deletingJobs.has(job.id)) return null;
      return deps.db.getJob(job.id);
    }
    return current;
  }
}

export type WorkbenchRequestHandler = ((req: IncomingMessage, res: ServerResponse) => Promise<void>) & {
  abortActiveOpsAndWait: (timeoutMs?: number) => Promise<void>;
};

export function createRequestHandler(deps: RouterDeps): WorkbenchRequestHandler {
  const editTickets = new EditTickets();
  const salt = randomUUID();
  const directorScope = (config: ResolvedWorkbenchConfig) =>
    createHmac('sha256', salt).update(JSON.stringify([config.baseUrl, config.apiKey])).digest('hex');
  const DEFAULT_VIDEO_CACHE_TTL_MS = 5 * 60_000;
  const cachedDefaultVideo = new Map<
    string,
    { model: string; meta?: ModelCapabilityMeta; expiresAt: number }
  >();
  const getCachedDefaultVideo = (
    config: ResolvedWorkbenchConfig,
  ): { model: string; meta?: ModelCapabilityMeta } | null => {
    if (!config.baseUrl || !config.apiKey) return null;
    const scope = directorScope(config);
    const entry = cachedDefaultVideo.get(scope);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      cachedDefaultVideo.delete(scope);
      return null;
    }
    return { model: entry.model, meta: entry.meta };
  };
  const activeOps = new Map<string, AbortController>();
  const activeOpPromises = new Map<string, Promise<void>>();
  const deletingJobs = new Set<string>();
  const maxUploadBytes = deps.maxUploadBytes ?? DEFAULT_MAX_UPLOAD_BYTES;

  (deps.pipeline as { setJobEnricher?: (fn: (j: JobRecord) => JobRecord) => void }).setJobEnricher?.((j) =>
    enrichJobWithStudioState(j, deps.db, () => deps.configStore.getResolved().defaults.image),
  );
  deps.studioPool.setExportReadyListener?.((event) => {
    deps.hub.emit(event.jobId, 'studio_export_ready', event);
  });

  const assertJobNotDeleting = (jobId: string): void => {
    if (deletingJobs.has(jobId)) {
      throw new HttpError(404, 'Job not found');
    }
  };

  const assertJobEditableNow = (jobId: string, ownController?: AbortController): void => {
    assertJobNotDeleting(jobId);
    if (ownController?.signal.aborted) {
      throw new HttpError(409, '任务操作已取消');
    }
    if (deps.queue.isBusy(jobId)) {
      throw new HttpError(409, '任务正在执行中，请先取消或等待当前阶段完成后再修改');
    }
    const existing = activeOps.get(jobId);
    if (existing && existing !== ownController) {
      throw new HttpError(409, '任务正在执行中，请先取消或等待当前阶段完成后再修改');
    }
  };

  const withJobOp = async <T>(jobId: string, fn: (controller: AbortController) => Promise<T>): Promise<T> => {
    assertJobEditableNow(jobId);
    const controller = new AbortController();
    let resolveDone!: () => void;
    const done = new Promise<void>((r) => {
      resolveDone = r;
    });
    activeOps.set(jobId, controller);
    activeOpPromises.set(jobId, done);
    try {
      return await fn(controller);
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        if (deletingJobs.has(jobId)) {
          throw new HttpError(404, 'Job not found');
        }
        throw new HttpError(409, '任务操作已取消');
      }
      throw err;
    } finally {
      if (activeOps.get(jobId) === controller) activeOps.delete(jobId);
      if (activeOpPromises.get(jobId) === done) activeOpPromises.delete(jobId);
      resolveDone();
    }
  };

  const requireLiveEditableJob = (jobId: string, ownController: AbortController): JobRecord => {
    assertJobEditableNow(jobId, ownController);
    const latest = deps.db.getJob(jobId);
    if (!latest) throw new HttpError(404, 'Job not found');
    return latest;
  };

  const abortActiveOpsAndWait = async (timeoutMs = 5000): Promise<void> => {
    const promises = [...activeOpPromises.values()];
    for (const controller of activeOps.values()) {
      if (!controller.signal.aborted) {
        controller.abort();
      }
    }
    if (promises.length > 0) {
      await waitWithTimeout(Promise.allSettled(promises), timeoutMs);
    }
  };

  const handler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = (req.method || 'GET').toUpperCase();
    const keysForRedaction = new Set<string>();
    const captureRedactionKey = () => {
      try {
        const key = deps.configStore.getApiKeyForRedaction();
        if (key) keysForRedaction.add(key);
      } catch {
        // ignore config read failure
      }
    };
    captureRedactionKey();
    let url: URL;
    let pathname: string;

    try {
      try {
        url = new URL(req.url || '/', 'http://127.0.0.1');
      } catch {
        throw new HttpError(400, 'Malformed request URL');
      }
      pathname = url.pathname;

      const csrf = checkLoopbackCsrf(method, req.headers, pathname);
      if (!csrf.ok) {
        sendJson(res, 403, { error: csrf.reason });
        return;
      }
      // --- Health & Config ---
      if (method === 'GET' && pathname === '/api/health') {
        const pub = deps.configStore.getPublic();
        const resolved = deps.configStore.getResolved();
        const popostLink = detectPopostLinkAuth(normalizePopostAuthEnv(deps.configStore.getEnv()), resolved.tools.cliPath);
        sendJson(res, 200, {
          ok: true,
          queue: deps.queue.stats(),
          config: { ...pub, popostLink, budgetSummary: deps.db.getBudgetSummary(pub.budget) },
        });
        return;
      }

      if (method === 'GET' && pathname === '/api/config') {
        const pub = deps.configStore.getPublic();
        const resolved = deps.configStore.getResolved();
        const popostLink = detectPopostLinkAuth(normalizePopostAuthEnv(deps.configStore.getEnv()), resolved.tools.cliPath);
        sendJson(res, 200, { ...pub, popostLink, budgetSummary: deps.db.getBudgetSummary(pub.budget) });
        return;
      }

      if (method === 'PUT' && pathname === '/api/config') {
        const body = await readJsonBody<ConfigUpdatePatch>(req);
        const updated = deps.configStore.update(body);
        const resolved = deps.configStore.getResolved();
        const popostLink = detectPopostLinkAuth(normalizePopostAuthEnv(deps.configStore.getEnv()), resolved.tools.cliPath);
        sendJson(res, 200, { ...updated, popostLink, budgetSummary: deps.db.getBudgetSummary(updated.budget) });
        return;
      }

      // --- Global Budget Orphan Inspection & Resolution (works even after job deletion) ---
      if (method === 'GET' && pathname === '/api/budget/orphaned') {
        const pubBudget = deps.configStore.getResolved().budget;
        const items = deps.db.listOrphanedBudgetReservationsWithJobStatus();
        sendJson(res, 200, {
          ok: true,
          items,
          budgetSummary: deps.db.getBudgetSummary(pubBudget),
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/budget/resolve') {
        const body = await readJsonBody<Record<string, unknown>>(req);
        const resolution = body.resolution;
        if (resolution !== 'released' && resolution !== 'committed') {
          throw new HttpError(400, 'Invalid resolution (released | committed)');
        }
        let reservationId: string | undefined;
        if (body.reservationId !== undefined && body.reservationId !== null) {
          if (typeof body.reservationId !== 'string' || !body.reservationId.trim() || body.reservationId.trim().length > 128) {
            throw new HttpError(400, 'Invalid reservationId');
          }
          reservationId = body.reservationId.trim();
        }
        let targetJobId: string | undefined;
        if (body.jobId !== undefined && body.jobId !== null) {
          if (typeof body.jobId !== 'string' || !body.jobId.trim() || body.jobId.trim().length > 128) {
            throw new HttpError(400, 'Invalid jobId');
          }
          targetJobId = body.jobId.trim();
        }
        if (body.scope !== undefined && body.scope !== 'all') {
          throw new HttpError(400, 'Invalid scope (all)');
        }
        if (body.scope === 'all' && (reservationId || targetJobId)) {
          throw new HttpError(400, "scope 'all' cannot be combined with reservationId or jobId");
        }
        if (body.scope !== 'all' && !reservationId && !targetJobId) {
          throw new HttpError(400, '请指定 reservationId、jobId 或显式传入 scope: "all"。');
        }
        const { resolvedCount, affectedJobIds } = deps.db.resolveOrphanedBudgetReservationsGlobal(resolution, {
          ...(reservationId ? { reservationId } : {}),
          ...(targetJobId ? { jobId: targetJobId } : {}),
        });
        for (const affectedId of affectedJobIds) {
          if (deletingJobs.has(affectedId)) continue;
          const existingJob = deps.db.getJob(affectedId);
          if (!existingJob) continue;
          const enrichedJob = enrichJobWithStudioState(existingJob, deps.db, () => deps.configStore.getResolved().defaults.image);
          deps.hub.emit(affectedId, 'job', enrichedJob);
        }
        const pubBudget = deps.configStore.getResolved().budget;
        sendJson(res, 200, {
          ok: true,
          resolvedCount,
          budgetSummary: deps.db.getBudgetSummary(pubBudget),
        });
        return;
      }

      // --- Optional Popost Link Parse Bridge (public OpenAPI, zero secret exposure) ---
      if (method === 'GET' && pathname === '/api/popost-link/status') {
        const resolved = deps.configStore.getResolved();
        sendJson(res, 200, detectPopostLinkAuth(normalizePopostAuthEnv(deps.configStore.getEnv()), resolved.tools.cliPath));
        return;
      }

      if (method === 'POST' && pathname === '/api/popost-link/quote') {
        const resolved = deps.configStore.getResolved();
        const linkEnv = normalizePopostAuthEnv(deps.configStore.getEnv());
        const auth = detectPopostLinkAuth(linkEnv, resolved.tools.cliPath);
        if (!auth.connected) {
          sendJson(res, 409, { error: '未检测到可选的 POPOST_API_KEY 或 popost auth 登录态，请直接使用本地视频与文案兜底。' });
          return;
        }
        if (!auth.cliBuilt) {
          sendJson(res, 400, { error: 'Popost CLI 尚未构建，请先在仓库根目录运行 npm run build:skill' });
          return;
        }
        const reqController = new AbortController();
        const onClose = () => {
          if (!res.writableEnded) reqController.abort();
        };
        res.once('close', onClose);
        try {
          const cliRun = await runPopostLinkCli({
            cliPath: resolved.tools.cliPath,
            args: ['link', 'quote'],
            cwd: resolved.workbenchHome,
            env: linkEnv,
            ffmpegBin: resolved.tools.ffmpegBin,
            signal: reqController.signal,
            timeoutMs: LINK_QUOTE_TIMEOUT_MS,
          });
          if (reqController.signal.aborted) return;
          if (cliRun.timedOut) throw new HttpError(504, '查询链接解析价格超时，请稍后重试。');
          const secrets = collectPopostLinkSecrets(linkEnv, resolved.workbenchHome);
          const parsed = parseLastJsonObject<Record<string, unknown>>(cliRun.stdout);
          if (cliRun.code !== 0 || parsed?.ok !== true) {
            const rawErr =
              (typeof parsed?.error === 'string' && parsed.error.trim()) ||
              cliRun.stderr.trim() ||
              '查询链接解析价格失败。';
            const cleanErr = scrubLinkSecrets(rawErr, secrets).slice(0, 400);
            sendJson(res, cliRun.code === 2 ? 400 : 502, {
              ok: false,
              charged: false,
              ...(typeof parsed?.code === 'string' ? { code: parsed.code } : {}),
              error: cleanErr,
            });
            return;
          }
          sendJson(res, 200, {
            ok: true,
            charged: false,
            ...(parsed.linkParse && typeof parsed.linkParse === 'object' ? { linkParse: parsed.linkParse } : {}),
            ...(typeof parsed.next === 'string' ? { next: scrubLinkSecrets(parsed.next, secrets).slice(0, 300) } : {}),
          });
        } finally {
          res.removeListener('close', onClose);
        }
        return;
      }

      if (method === 'GET' && pathname === '/api/maas/models') {
        const resolved = deps.configStore.getResolved();
        if (!resolved.baseUrl || !resolved.apiKey) {
          sendJson(res, 200, { llm: [], image: [], video: [], tts: [], all: [], unconfigured: true });
          return;
        }
        const reqController = new AbortController();
        const onClose = () => {
          if (!res.writableEnded) reqController.abort();
        };
        req.once('close', onClose);
        res.once('close', onClose);
        let grouped;
        try {
          grouped = await listGroupedModels(resolved.baseUrl, resolved.apiKey, deps.fetchImpl, reqController.signal);
        } catch (err) {
          if (reqController.signal.aborted) return;
          throw err;
        } finally {
          req.removeListener('close', onClose);
          res.removeListener('close', onClose);
        }
        if (reqController.signal.aborted || res.destroyed || res.writableEnded) return;
        const preferredVideo = defaultVideoModel(grouped) ?? '';
        const scope = directorScope(resolved);
        if (preferredVideo) {
          const now = Date.now();
          for (const [k, v] of cachedDefaultVideo) {
            if (v.expiresAt <= now) cachedDefaultVideo.delete(k);
          }
          if (!cachedDefaultVideo.has(scope) && cachedDefaultVideo.size >= 32) {
            const oldestKey = cachedDefaultVideo.keys().next().value;
            if (oldestKey !== undefined) cachedDefaultVideo.delete(oldestKey);
          }
          cachedDefaultVideo.set(scope, {
            model: preferredVideo,
            meta: grouped.meta?.[preferredVideo],
            expiresAt: now + DEFAULT_VIDEO_CACHE_TTL_MS,
          });
        } else {
          cachedDefaultVideo.delete(scope);
        }
        const history = editHistory(resolved).filter(row => grouped.video.includes(row.model));
        if (visionModels(grouped).length) grouped.directorScope = scope;
        sendJson(res, 200, history.length ? { ...grouped, editHistory:history } : grouped);
        return;
      }

      // --- Jobs collection ---
      if (method === 'GET' && pathname === '/api/jobs') {
        const limit = parsePaginationParam(url.searchParams.get('limit'), 50, 1, 200);
        const offset = parsePaginationParam(url.searchParams.get('offset'), 0, 0, Number.MAX_SAFE_INTEGER);
        const total = deps.db.countJobs();
        const jobs = deps.db.listJobs(limit, offset).map(job => invalidateChangedOutput(job, deps.db));
        sendJson(res, 200, { jobs, total, limit, offset });
        return;
      }

      if (method === 'POST' && pathname === '/api/jobs') {
        const body = await readJsonBody<Record<string, unknown>>(req);
        if (
          body.trimStartSec !== undefined &&
          (typeof body.trimStartSec !== 'number' || !Number.isFinite(body.trimStartSec) || body.trimStartSec < 0)
        ) {
          throw new HttpError(400, 'trimStartSec must be a non-negative finite number');
        }
        if (
          body.trimEndSec !== undefined &&
          (typeof body.trimEndSec !== 'number' || !Number.isFinite(body.trimEndSec) || body.trimEndSec <= 0)
        ) {
          throw new HttpError(400, 'trimEndSec must be a positive finite number');
        }
        const trimStartSec = typeof body.trimStartSec === 'number' ? body.trimStartSec : 0;
        const trimEndSec = typeof body.trimEndSec === 'number' ? body.trimEndSec : 10.7;
        if (trimEndSec <= trimStartSec) {
          throw new HttpError(400, '裁切结束时间必须大于开始时间 (trimEndSec > trimStartSec)');
        }
        const language = parseOptionalLanguage(body.language);
        if (body.anchorStrategy !== undefined) {
          if (typeof body.anchorStrategy !== 'string' || !VALID_ANCHOR_STRATEGIES.has(body.anchorStrategy)) {
            throw new HttpError(400, 'Invalid anchorStrategy (faithful_bg | creative | raw_original | source_edit)');
          }
        }
        let anchorStrategy = (body.anchorStrategy ?? 'faithful_bg') as AnchorStrategy;
        let initialRecipe = undefined;
        let syncedEditTarget: EditTarget | undefined;
        if (body.recipe !== undefined && body.recipe !== null) {
          initialRecipe = validateRecipeForJob(
            body.recipe,
            { trimStartSec, trimEndSec, anchorStrategy, assets: [] },
          );
          const synced = syncLegacyFromRecipe(initialRecipe);
          if (body.anchorStrategy === undefined) {
            anchorStrategy = synced.anchorStrategy;
          }
          if (body.editTarget === undefined && anchorStrategy === 'source_edit') {
            syncedEditTarget = synced.editTarget;
          }
        }
        const editTarget =
          syncedEditTarget ?? parseEditTarget(body.editTarget, anchorStrategy === 'source_edit');
        if (body.editBox != null) throw new HttpError(400, '请先上传原视频，再框选替换对象。');
        if (body.voiceMode !== undefined && body.voiceMode !== 'native_host' && body.voiceMode !== 'clone_narration') {
          throw new HttpError(400, 'Invalid voiceMode (native_host | clone_narration)');
        }
        const voiceMode: VoiceMode = body.voiceMode === 'clone_narration' ? 'clone_narration' : 'native_host';
        if (body.autoRun !== undefined && typeof body.autoRun !== 'boolean') {
          throw new HttpError(400, 'autoRun must be a boolean');
        }
        if (anchorStrategy === 'source_edit') validateEditSettings(voiceMode, undefined, initialRecipe);
        const autoRun = anchorStrategy !== 'source_edit' && body.autoRun === true;

        const resolved = deps.configStore.getResolved();
        const cachedVideo = getCachedDefaultVideo(resolved);
        const fallbackVideo = resolved.defaults.video || cachedVideo?.model || '';
        const defaultVideoResolution =
          !resolved.defaults.video && cachedVideo?.meta
            ? pickSupportedVideoResolution(cachedVideo.meta, resolved.defaults.videoResolution)
            : resolved.defaults.videoResolution;
        let mergedModels: JobModels = {
          ...resolved.defaults,
          video: fallbackVideo,
          videoResolution: defaultVideoResolution,
        };
        if (body.models !== undefined) {
          if (!isPlainObject(body.models)) {
            throw new HttpError(400, 'models must be an object');
          }
          const m = body.models;
          if (
            m.videoResolution !== undefined &&
            m.videoResolution !== '480P' &&
            m.videoResolution !== '720P' &&
            m.videoResolution !== '1080P'
          ) {
            throw new HttpError(400, 'Invalid models.videoResolution (480P | 720P | 1080P)');
          }
          const llm = validateOptionalBoundedString(m.llm, 'models.llm', MAX_MODEL_NAME_LEN);
          const image = validateOptionalBoundedString(m.image, 'models.image', MAX_MODEL_NAME_LEN);
          const video = validateOptionalBoundedString(m.video, 'models.video', MAX_MODEL_NAME_LEN);
          const tts = validateOptionalBoundedString(m.tts, 'models.tts', MAX_MODEL_NAME_LEN);
          const resolvedVideo = video?.trim() ?? fallbackVideo;
          const resolvedVideoResolution =
            m.videoResolution ??
            (resolvedVideo && cachedVideo?.model === resolvedVideo && cachedVideo.meta
              ? pickSupportedVideoResolution(cachedVideo.meta, resolved.defaults.videoResolution)
              : defaultVideoResolution);
          mergedModels = {
            llm: llm?.trim() ?? resolved.defaults.llm,
            image: image?.trim() ?? resolved.defaults.image,
            video: resolvedVideo,
            videoResolution: resolvedVideoResolution,
            tts: tts?.trim() ?? resolved.defaults.tts,
          };
        }

        const titleStr = validateOptionalBoundedString(body.title, 'title', MAX_TITLE_LEN)?.trim() ?? '';
        const topicStr = validateOptionalBoundedString(body.topic, 'topic', MAX_TOPIC_LEN)?.trim() ?? '';
        const refAudioTextStr =
          validateOptionalBoundedString(body.refAudioText, 'refAudioText', MAX_REF_AUDIO_TEXT_LEN)?.trim() ?? '';

        const id = `job-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`;
        const workDir = join(resolved.jobsDir, id);
        mkdirSync(join(workDir, 'inputs'), { recursive: true });

        let job: JobRecord;
        try {
          job = deps.db.createJob({
            id,
            title:
              titleStr ||
              topicStr.slice(0, MAX_TITLE_LEN).trim() ||
              `复刻任务 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`,
            topic: topicStr,
            voiceMode,
            autoRun,
            trimStartSec,
            trimEndSec,
            anchorStrategy,
            editTarget,
            ...(initialRecipe ? { recipe: initialRecipe } : {}),
            refAudioText: refAudioTextStr,
            ...(language !== undefined ? { language } : {}),
            models: mergedModels,
            workDir,
          });
        } catch (err) {
          safeRmPath(workDir);
          throw err;
        }
        sendJson(res, 201, { job });
        return;
      }

      // --- Single job routes ---
      const jobMatch = /^\/api\/jobs\/([^/]+)(?:\/(.*))?$/.exec(pathname);
      if (jobMatch) {
        const jobId = safeDecode(jobMatch[1] ?? '');
        const sub = jobMatch[2] ?? '';
        if ((sub === 'draft-targets' || sub === 'draft-export') && !SAFE_JOB_ID_RE.test(jobId)) {
          throw new HttpError(400, 'Invalid jobId');
        }
        if (deletingJobs.has(jobId)) {
          sendJson(res, 404, { error: 'Job not found' });
          return;
        }
        const job = deps.db.getJob(jobId);
        if (!job) {
          sendJson(res, 404, { error: 'Job not found' });
          return;
        }

        if (method === 'GET' && !sub) {
          sendJson(res, 200, { job: enrichJobWithStudioState(job, deps.db, () => deps.configStore.getResolved().defaults.image), events: deps.db.listEvents(jobId, 100) });
          return;
        }

        if (method === 'PATCH' && !sub) {
          await withJobOp(jobId, async (op) => {
            const raw = await readJsonBody<Record<string, unknown>>(req, undefined, op.signal);
            let currentJob = requireLiveEditableJob(jobId, op);
            const assertSelectionCurrent = () => {
              if ((raw.editBox !== undefined || raw.selectionContext !== undefined) && raw.selectionContext !== selectionContext(currentJob)) {
                throw new HttpError(409, '任务已更新，请刷新后核对替换对象，再重新框选。');
              }
            };
            assertSelectionCurrent();
            const safePatch: UpdateJobPatch = {};
            const rawTitle = validateOptionalBoundedString(raw.title, 'title', MAX_TITLE_LEN);
            if (rawTitle !== undefined) {
              safePatch.title = rawTitle.trim() || DEFAULT_JOB_TITLE;
            }
            const rawTopic = validateOptionalBoundedString(raw.topic, 'topic', MAX_TOPIC_LEN);
            if (rawTopic !== undefined) safePatch.topic = rawTopic;
            if (raw.language !== undefined) {
              safePatch.language = parseOptionalLanguage(raw.language);
            }
            if (raw.voiceMode !== undefined) {
              if (raw.voiceMode !== 'native_host' && raw.voiceMode !== 'clone_narration') {
                throw new HttpError(400, 'Invalid voiceMode (native_host | clone_narration)');
              }
              safePatch.voiceMode = raw.voiceMode;
            }
            if (raw.autoRun !== undefined) {
              if (typeof raw.autoRun !== 'boolean') {
                throw new HttpError(400, 'autoRun must be a boolean');
              }
              safePatch.autoRun = raw.autoRun;
            }
            if (raw.trimStartSec !== undefined) {
              if (typeof raw.trimStartSec !== 'number' || !Number.isFinite(raw.trimStartSec) || raw.trimStartSec < 0) {
                throw new HttpError(400, 'trimStartSec must be a non-negative finite number');
              }
              safePatch.trimStartSec = raw.trimStartSec;
            }
            if (raw.trimEndSec !== undefined) {
              if (typeof raw.trimEndSec !== 'number' || !Number.isFinite(raw.trimEndSec) || raw.trimEndSec <= 0) {
                throw new HttpError(400, 'trimEndSec must be a positive finite number');
              }
              safePatch.trimEndSec = raw.trimEndSec;
            }
            let trimReallyChanged = false;
            if (safePatch.trimStartSec !== undefined || safePatch.trimEndSec !== undefined) {
              const effectiveStart = safePatch.trimStartSec ?? currentJob.trimStartSec;
              const effectiveEnd = safePatch.trimEndSec ?? currentJob.trimEndSec;
              if (effectiveEnd <= effectiveStart) {
                throw new HttpError(400, '裁切结束时间必须大于开始时间 (trimEndSec > trimStartSec)');
              }
              if (
                typeof currentJob.refVideoDurationSec === 'number' &&
                currentJob.refVideoDurationSec > 0 &&
                effectiveEnd > currentJob.refVideoDurationSec + 0.1
              ) {
                throw new HttpError(
                  400,
                  `裁切结束时间 (${effectiveEnd.toFixed(1)}s) 不能超过参考视频总时长 (${currentJob.refVideoDurationSec.toFixed(1)}s)`,
                );
              }
              trimReallyChanged = Math.abs(effectiveStart - currentJob.trimStartSec) > 0.01 ||
                Math.abs(effectiveEnd - currentJob.trimEndSec) > 0.01;
              if (trimReallyChanged) {
                safePatch.plan = null;
                safePatch.estimate = null;
                safePatch.result = null;
                safePatch.errorMessage = null;
                safePatch.status = 'draft';
                safePatch.stage = 'upload';
              } else if (currentJob.plan?.editInputKey || currentJob.editBox) {
                // Retain the exact timestamps bound to the analyzed bytes for sub-tolerance UI round trips.
                delete safePatch.trimStartSec;
                delete safePatch.trimEndSec;
              }
            }
            if (raw.anchorStrategy !== undefined) {
              if (typeof raw.anchorStrategy !== 'string' || !VALID_ANCHOR_STRATEGIES.has(raw.anchorStrategy)) {
                throw new HttpError(400, 'Invalid anchorStrategy (faithful_bg | creative | raw_original | source_edit)');
              }
              safePatch.anchorStrategy = raw.anchorStrategy as AnchorStrategy;
            }
            let changedRecipe = false;
            let recipeSyncedEditBox: EditBox | null | undefined;
            if (raw.recipe !== undefined) {
              if (raw.recipe === null) {
                safePatch.recipe = null;
                changedRecipe = Boolean(currentJob.recipe);
              } else {
                const validated = validateRecipeForJob(raw.recipe, {
                  trimStartSec: safePatch.trimStartSec ?? currentJob.trimStartSec,
                  trimEndSec: safePatch.trimEndSec ?? currentJob.trimEndSec,
                  refVideoDurationSec: currentJob.refVideoDurationSec,
                  anchorStrategy: safePatch.anchorStrategy ?? currentJob.anchorStrategy,
                  assets: currentJob.assets,
                });
                safePatch.recipe = validated;
                changedRecipe = !isDeepStrictEqual(validated, currentJob.recipe ?? null);
                const synced = syncLegacyFromRecipe(validated);
                if (
                  raw.anchorStrategy === undefined &&
                  (synced.anchorStrategy === 'source_edit' ||
                    currentJob.anchorStrategy === 'source_edit' ||
                    validated.layers.length > 0)
                ) {
                  safePatch.anchorStrategy = synced.anchorStrategy;
                }
                if (raw.editTarget === undefined && (safePatch.anchorStrategy ?? currentJob.anchorStrategy) === 'source_edit') {
                  safePatch.editTarget = synced.editTarget;
                }
                if (raw.editBox === undefined) {
                  recipeSyncedEditBox = synced.editBox;
                }
              }
            }
            const sourceEdit = (safePatch.anchorStrategy ?? currentJob.anchorStrategy) === 'source_edit';
            const switchedEdit = sourceEdit !== (currentJob.anchorStrategy === 'source_edit');
            if (switchedEdit || raw.editTarget !== undefined) {
              safePatch.editTarget = parseEditTarget(
                raw.editTarget !== undefined ? raw.editTarget : safePatch.editTarget,
                sourceEdit,
              );
            }
            const changedTarget = safePatch.editTarget !== undefined && safePatch.editTarget !== (currentJob.editTarget ?? 'auto');
            if (switchedEdit || changedTarget || trimReallyChanged || raw.editBox === null) safePatch.editBox = null;
            if (recipeSyncedEditBox !== undefined && !trimReallyChanged) {
              safePatch.editBox = recipeSyncedEditBox;
            }
            if (trimReallyChanged && safePatch.recipe !== null && (safePatch.recipe || currentJob.recipe)) {
              safePatch.recipe = clearRecipeBoxes(safePatch.recipe ?? currentJob.recipe);
            }
            if (switchedEdit && !sourceEdit && raw.recipe === undefined && currentJob.recipe) {
              safePatch.recipe = null;
              changedRecipe = true;
            }
            if (raw.editBox != null) {
              const box = selectedBox(raw.editBox, { ...currentJob, ...safePatch });
              if (!box) throw new HttpError(400, '请选择人物或物品，在当前原片裁切范围内分时框选同一目标，检查是否存在重复时间或越界选框。');
              safePatch.editBox = box;
            }
            const changedBox = safePatch.editBox !== undefined && !isDeepStrictEqual(safePatch.editBox, currentJob.editBox ?? null);
            if ((safePatch.anchorStrategy ?? currentJob.anchorStrategy) === 'source_edit') {
              validateEditSettings(
                safePatch.voiceMode ?? currentJob.voiceMode,
                undefined,
                safePatch.recipe !== undefined ? safePatch.recipe : currentJob.recipe,
              );
              safePatch.autoRun = false;
            }
            const anchorStrategyCrossedRaw =
              safePatch.anchorStrategy !== undefined &&
              (currentJob.anchorStrategy === 'raw_original') !== (safePatch.anchorStrategy === 'raw_original');
            const rawRefAudioText = validateOptionalBoundedString(raw.refAudioText, 'refAudioText', MAX_REF_AUDIO_TEXT_LEN);
            if (rawRefAudioText !== undefined) {
              safePatch.refAudioText = rawRefAudioText;
            }
            if (raw.models !== undefined) {
              if (!isPlainObject(raw.models)) {
                throw new HttpError(400, 'models must be an object');
              }
              const m = raw.models as Partial<JobModels>;
              if (
                m.videoResolution !== undefined &&
                m.videoResolution !== '480P' &&
                m.videoResolution !== '720P' &&
                m.videoResolution !== '1080P'
              ) {
                throw new HttpError(400, 'Invalid models.videoResolution (480P | 720P | 1080P)');
              }
              const llm = validateOptionalBoundedString(m.llm, 'models.llm', MAX_MODEL_NAME_LEN);
              const image = validateOptionalBoundedString(m.image, 'models.image', MAX_MODEL_NAME_LEN);
              const video = validateOptionalBoundedString(m.video, 'models.video', MAX_MODEL_NAME_LEN);
              const tts = validateOptionalBoundedString(m.tts, 'models.tts', MAX_MODEL_NAME_LEN);
              safePatch.models = {
                llm: llm?.trim() ?? currentJob.models.llm,
                image: image?.trim() ?? currentJob.models.image,
                video: video?.trim() ?? currentJob.models.video,
                videoResolution: m.videoResolution ?? currentJob.models.videoResolution,
                tts: tts?.trim() ?? currentJob.models.tts,
              };
            }

            const recipeInvalidates =
              changedRecipe &&
              (safePatch.recipe === null
                ? Boolean(currentJob.recipe)
                : hasStructuralRecipeChange(currentJob.recipe ?? deriveRecipeFromLegacyJob(currentJob), safePatch.recipe));
            if (trimReallyChanged || switchedEdit || ((changedTarget || changedBox || recipeInvalidates) && (currentJob.plan || currentJob.result))) {
              await deps.studioPool.closeJobAndWait(jobId);
              currentJob = requireLiveEditableJob(jobId, op);
              assertSelectionCurrent();
              if (switchedEdit) invalidateAnchorArtifacts(currentJob, deps.db);
              invalidateJobArtifacts(currentJob, 'trim', deps.db);
            } else if (
              changedRecipe &&
              !recipeInvalidates &&
              !isDeepStrictEqual(
                currentJob.recipe?.captionErase.boxes ?? [],
                safePatch.recipe?.captionErase.boxes ?? [],
              )
            ) {
              if (currentJob.plan && safePatch.recipe) {
                await deps.studioPool.closeJobAndWait(jobId);
                currentJob = requireLiveEditableJob(jobId, op);
                assertSelectionCurrent();
                const context = selectionContext(currentJob);
                try {
                  const { invalidated, plan: nextPlan, result: nextResult } = await refreshCaptionInput(currentJob, safePatch.recipe,
                    deps.configStore.getResolved().tools, defaultChildRunner,
                    { cwd: currentJob.workDir, env: stripApiSecrets(process.env), signal: op.signal }, () => {
                      if (selectionContext(requireLiveEditableJob(jobId, op)) !== context) throw new HttpError(409, '任务已更新。');
                    });
                  safePatch.plan = nextPlan;
                  safePatch.result = nextResult;
                  if (invalidated) {
                    const { hadFinalArtifacts, statusReset } = clearFinalDeliverables(currentJob, deps.db, nextResult, {
                      resetStatusStage: 'plan',
                    });
                    if (statusReset) {
                      safePatch.status = 'awaiting_confirm';
                      safePatch.stage = 'plan';
                      safePatch.errorMessage = null;
                    }
                    if (hadFinalArtifacts || statusReset) {
                      safePatch.result = Object.keys(nextResult).length > 0 ? nextResult : null;
                    }
                  }
                } catch (error) {
                  if (error instanceof HttpError) throw error;
                  throw new HttpError(409, '字幕框未保存，请检查本地视觉环境和原片，必要时重新分析。');
                }
              }
            } else if (anchorStrategyCrossedRaw) {
              await deps.studioPool.closeJobAndWait(jobId);
              currentJob = requireLiveEditableJob(jobId, op);
              assertSelectionCurrent();
              invalidateAnchorArtifacts(currentJob, deps.db);
              if (currentJob.result) {
                const nextResult: JobResult = { ...currentJob.result };
                delete nextResult.anchorImageUrl;
                delete nextResult.anchorPromptStale;
                if (nextResult.quality?.visualStamp) nextResult.quality = expireVisual(nextResult.quality);
                safePatch.result = Object.keys(nextResult).length > 0 ? nextResult : null;
              }
            }

            let updated: JobRecord | null = deps.db.updateJob(jobId, safePatch);
            if (!updated) {
              sendJson(res, 404, { error: 'Job not found' });
              return;
            }
            const shotPoliciesChanged =
              changedRecipe &&
              !recipeInvalidates &&
              !isDeepStrictEqual(
                currentJob.recipe?.shotPolicies ?? [],
                safePatch.recipe?.shotPolicies ?? [],
              );
            const affectsEstimate =
              !trimReallyChanged &&
              (safePatch.models !== undefined ||
                safePatch.voiceMode !== undefined ||
                safePatch.anchorStrategy !== undefined ||
                shotPoliciesChanged);
            if (affectsEstimate && updated.plan) {
              updated = await recomputeJobEstimate(deps, updated, {
                guard: { deletingJobs, signal: op.signal },
              });
              if (!updated) {
                sendJson(res, 404, { error: 'Job not found' });
                return;
              }
            }
            if (deletingJobs.has(jobId)) {
              sendJson(res, 404, { error: 'Job not found' });
              return;
            }
            const enriched = enrichJobWithStudioState(updated, deps.db, () => deps.configStore.getResolved().defaults.image);
            deps.hub.emit(jobId, 'job', enriched);
            sendJson(res, 200, { job: enriched });
          });
          return;
        }

        if (method === 'DELETE' && !sub) {
          deletingJobs.add(jobId);
          try {
            const activeOp = activeOps.get(jobId);
            const activeOpDone = activeOpPromises.get(jobId);
            if (activeOp && !activeOp.signal.aborted) {
              activeOp.abort();
            }
            const wasQueueBusy = deps.queue.isBusy(jobId);
            const [opSettled, queueSettled] = await Promise.all([
              activeOpDone ? waitWithTimeout(activeOpDone, 6000) : Promise.resolve(true),
              wasQueueBusy ? deps.queue.cancelAndWait(jobId) : Promise.resolve(true),
              deps.studioPool.closeJobAndWait(jobId),
            ]);
            if (!opSettled || !queueSettled || deps.queue.isBusy(jobId)) {
              sendJson(res, 409, { error: '任务仍在取消收尾中，请稍后重试删除' });
              return;
            }
            deps.hub.closeJob(jobId);
            const jobsDir = deps.configStore.jobsDir;
            const safeWorkDir = resolveInside(jobsDir, relative(jobsDir, job.workDir));
            deps.db.releaseJobReservedBudget(jobId);
            deps.db.deleteJob(jobId);
            if (safeWorkDir) {
              try {
                rmSync(safeWorkDir, { recursive: true, force: true });
              } catch {
                await new Promise((r) => setTimeout(r, 100));
                try {
                  rmSync(safeWorkDir, { recursive: true, force: true });
                } catch {
                  // ignore residual OS lock after DB row is deleted
                }
              }
            } else {
              console.warn(`[workbench] Refusing to remove job directory outside jobs root: "${job.workDir}"`);
            }
            sendJson(res, 200, { ok: true });
          } finally {
            deletingJobs.delete(jobId);
          }
          return;
        }

        if (method === 'GET' && sub === 'events') {
          if (deletingJobs.has(jobId)) {
            sendJson(res, 404, { error: 'Job not found' });
            return;
          }
          if (!deps.hub.subscribe(jobId, res)) return;
          const recent = deps.db.listEvents(jobId, 100);
          deps.hub.send(jobId, res, 'snapshot', { job: enrichJobWithStudioState(job, deps.db, () => deps.configStore.getResolved().defaults.image), events: recent });
          return;
        }

        if (method === 'POST' && sub === 'upload') {
          await withJobOp(jobId, async (op) => {
            const checkRevision = (current: JobRecord) => {
              const revision = req.headers['x-workbench-revision'];
              if (revision !== undefined && current.updatedAt !== revision) throw new HttpError(409, '任务已更新，请刷新后重新确认素材。');
            };
            checkRevision(requireLiveEditableJob(jobId, op));
            const roleParam = url.searchParams.get('role');
            if (!isUploadRole(roleParam)) {
              sendJson(res, 400, { error: 'Invalid upload role (ref_video | person_image | ref_audio | layer_ref_image | broll_video | bgm_audio | cta_image)' });
              return;
            }
            const role: UploadRole = roleParam;
            const layerIdParam = url.searchParams.get('layerId');
            const isMultiSlot = MULTI_SLOT_UPLOAD_ROLES.has(role);
            if (role === 'layer_ref_image') {
              assertLayerRefCapacity(requireLiveEditableJob(jobId, op), layerIdParam);
            }
            const { safeName, ext } = resolveUploadExtension(role, url.searchParams.get('filename'));
            const contentLength = parseContentLengthHeader(req);
            if (contentLength !== null && contentLength > maxUploadBytes) {
              sendPayloadTooLarge(req, res, `Uploaded file exceeds ${formatMaxBytes(maxUploadBytes)} limit`);
              return;
            }

            const relPath = resolveUploadRelPath(role, ext, layerIdParam);
            const absPath = resolveInside(job.workDir, relPath);
            if (!absPath) {
              throw new HttpError(403, 'Invalid upload path');
            }
            if (isMultiSlot) mkdirSync(dirname(absPath), { recursive: true });
            const prevAsset = isMultiSlot ? null : deps.db.getAssetByRole(jobId, role);

            // Request 'end' only means all bytes arrived. A cancelled XHR can
            // still disconnect while FFmpeg is validating the staged file.
            res.once('close', () => {
              if (!res.writableEnded) op.abort();
            });
            const { tmpPath, sizeBytes } = await streamUploadToTempFile(req, absPath, maxUploadBytes, op.signal);

            let durationSec: number | null = null;
            let currentJob: JobRecord;
            try {
              if (role === 'ref_video' || role === 'broll_video') {
                durationSec = await validateVideoUpload(tmpPath, deps.configStore.getResolved().tools, op.signal);
              }
              if (res.destroyed) op.abort();
              currentJob = requireLiveEditableJob(jobId, op);
              checkRevision(currentJob);
              const projectVideoJson = resolveInside(currentJob.workDir, 'project/video.json');
              if (
                role === 'ref_video' ||
                role === 'person_image' ||
                role === 'cta_image' ||
                (role === 'layer_ref_image' && currentJob.anchorStrategy === 'source_edit') ||
                (role === 'ref_audio' &&
                  (currentJob.status === 'completed' || Boolean(projectVideoJson && existsSync(projectVideoJson))))
              ) {
                await deps.studioPool.closeJobAndWait(jobId);
                if (res.destroyed) op.abort();
                currentJob = requireLiveEditableJob(jobId, op);
                checkRevision(currentJob);
              }
              if (role === 'layer_ref_image') {
                assertLayerRefCapacity(currentJob, layerIdParam);
              }
            } catch (err) {
              safeRmPath(tmpPath);
              throw err;
            }

            // Atomically swap new upload into place while keeping a backup of any overwritten file
            // so a transient DB error never deletes the previous valid file.
            let backupPath: string | null = null;
            if (existsSync(absPath)) {
              const candidateBackup = `${absPath}.bak-${randomUUID()}`;
              renameSync(absPath, candidateBackup);
              backupPath = candidateBackup;
            }
            try {
              renameSync(tmpPath, absPath);
            } catch (err) {
              safeRmPath(tmpPath);
              if (backupPath) {
                try {
                  renameSync(backupPath, absPath);
                } catch {
                  // ignore restore failure
                }
              }
              throw err;
            }

            const mime = SAFE_JOB_FILE_MIME_MAP[ext] || 'application/octet-stream';
            let asset;
            try {
              asset = deps.db.upsertAsset({
                id: randomUUID(),
                jobId,
                role,
                filename: safeName,
                relPath,
                mime,
                sizeBytes,
              });
              if (backupPath) safeRmPath(backupPath);
            } catch (dbErr) {
              if (backupPath) {
                try {
                  renameSync(backupPath, absPath);
                } catch {
                  // leave existing path intact if restore fails
                }
              } else {
                safeRmPath(absPath);
              }
              if (deletingJobs.has(jobId) || !deps.db.getJob(jobId)) {
                sendJson(res, 404, { error: 'Job not found' });
                return;
              }
              throw dbErr;
            }

            // Remove any orphaned old file with a different extension for single-slot roles only
            if (!isMultiSlot) {
              if (prevAsset && prevAsset.relPath !== relPath) {
                const prevAbs = resolveInside(currentJob.workDir, prevAsset.relPath);
                if (prevAbs && prevAbs !== absPath) {
                  safeRmPath(prevAbs);
                }
              }
              for (const otherExt of ALLOWED_UPLOAD_EXTS[role]) {
                if (otherExt !== ext) {
                  const otherAbs = resolveInside(currentJob.workDir, `inputs/${role}${otherExt}`);
                  if (otherAbs && otherAbs !== absPath) {
                    safeRmPath(otherAbs);
                  }
                }
              }
              if (role === 'person_image' && currentJob.recipe) {
                let recipePatched = false;
                const nextRecipe = structuredClone(currentJob.recipe);
                if (prevAsset) {
                  for (const layer of nextRecipe.layers) {
                    const mapped = layer.refAssetIds.map((id) => (id === prevAsset.id ? asset.id : id));
                    if (mapped.some((id, idx) => id !== layer.refAssetIds[idx])) {
                      layer.refAssetIds = Array.from(new Set(mapped));
                      recipePatched = true;
                    }
                  }
                } else {
                  const targetPersonLayer = nextRecipe.layers.find(
                    (layer) => isPersonLayerKind(layer.kind) && layer.refAssetIds.length === 0,
                  );
                  if (targetPersonLayer) {
                    targetPersonLayer.refAssetIds = [asset.id];
                    recipePatched = true;
                  }
                }
                if (recipePatched) deps.db.updateJob(jobId, { recipe: nextRecipe });
              } else if (role === 'cta_image') {
                const updatedRecipe = attachUploadedCtaImageAsset(currentJob, asset);
                if (updatedRecipe) deps.db.updateJob(jobId, { recipe: updatedRecipe });
              }
            } else if (role === 'layer_ref_image') {
              try {
                const updatedRecipe = attachUploadedLayerAsset(currentJob, asset, layerIdParam);
                if (updatedRecipe) deps.db.updateJob(jobId, { recipe: updatedRecipe });
              } catch (attachErr) {
                deps.db.deleteAssetById(jobId, asset.id);
                safeRmPath(absPath);
                throw attachErr;
              }
            }

            invalidateJobArtifacts(currentJob, role, deps.db);

            if (role === 'ref_video') {
              const limit = currentJob.anchorStrategy === 'source_edit' ? MAX_SINGLE_CLIP_SEC : 10.7;
              const end = durationSec === null ? 10.7 : Math.max(0.1, Math.floor(Math.min(durationSec, limit) * 10) / 10);
              deps.db.updateJob(jobId, { refVideoDurationSec: durationSec, trimStartSec: 0, trimEndSec: end });
            }

            const latest = deps.db.getJob(jobId);
            if (!latest || deletingJobs.has(jobId)) {
              sendJson(res, 404, { error: 'Job not found' });
              return;
            }
            const enriched = enrichJobWithStudioState(latest, deps.db, () => deps.configStore.getResolved().defaults.image);
            deps.hub.emit(jobId, 'job', enriched);
            sendJson(res, 200, { asset, durationSec, job: enriched });
          });
          return;
        }

        if (method === 'DELETE' && sub.startsWith('assets/')) {
          await withJobOp(jobId, async (op) => {
            let currentJob = requireLiveEditableJob(jobId, op);
            const assetId = safeDecode(sub.slice('assets/'.length));
            const target = currentJob.assets?.find((a) => a.id === assetId);
            if (!target || !DELETABLE_ASSET_ROLES.has(target.role)) {
              throw new HttpError(404, '未找到可删除的槽位素材。');
            }
            const isReferencedMediaAsset = (j: JobRecord, id: string, role: string): boolean => {
              if (role === 'cta_image') {
                return j.recipe?.captionErase.endCardCta?.imageAssetId === id || !j.recipe;
              }
              if (role === 'broll_video') {
                return Boolean(j.recipe?.shotPolicies?.some((sp) => sp.brollAssetId === id));
              }
              if (role === 'bgm_audio') {
                return j.recipe?.audioMix.customBgmAssetId === id;
              }
              return false;
            };
            const hasRefAudioOutputs = (j: JobRecord): boolean => {
              if (j.status === 'completed') return true;
              if (
                j.assets?.some(
                  (a) =>
                    a.role === 'final_mp4' ||
                    a.role === 'voice_track' ||
                    a.role === 'cloned_preview' ||
                    a.role === 'dub_target',
                )
              ) {
                return true;
              }
              return ['project/video.json', 'project/out/final.mp4', 'project/out.mp4', 'project/.studio/exports'].some(
                (rel) => {
                  const p = resolveInside(j.workDir, rel);
                  return Boolean(p && existsSync(p));
                },
              );
            };
            const shouldCloseStudio =
              (target.role === 'layer_ref_image' && currentJob.anchorStrategy === 'source_edit') ||
              (target.role === 'ref_audio' && hasRefAudioOutputs(currentJob)) ||
              isReferencedMediaAsset(currentJob, assetId, target.role);
            if (shouldCloseStudio) {
              await deps.studioPool.closeJobAndWait(jobId);
              currentJob = requireLiveEditableJob(jobId, op);
            }
            const liveTarget = currentJob.assets?.find((a) => a.id === assetId);
            if (!liveTarget || !DELETABLE_ASSET_ROLES.has(liveTarget.role)) {
              throw new HttpError(404, '素材已不存在。');
            }
            const wasReferencedMedia = isReferencedMediaAsset(currentJob, assetId, liveTarget.role);
            const removed = deps.db.deleteAssetById(jobId, assetId);
            if (!removed) throw new HttpError(404, '素材已不存在。');
            const abs = resolveInside(currentJob.workDir, removed.relPath);
            if (abs) safeRmPath(abs);
            const nextRecipe = detachDeletedAssetFromRecipe(currentJob, assetId);
            if (nextRecipe) deps.db.updateJob(jobId, { recipe: nextRecipe });
            if (removed.role === 'layer_ref_image' && currentJob.anchorStrategy === 'source_edit') {
              invalidateJobArtifacts(currentJob, 'layer_ref_image', deps.db);
            } else if (removed.role === 'ref_audio') {
              deps.db.updateJob(jobId, { refAudioText: '' });
              invalidateJobArtifacts(currentJob, 'ref_audio', deps.db);
            } else if (
              wasReferencedMedia &&
              (removed.role === 'cta_image' || removed.role === 'broll_video' || removed.role === 'bgm_audio')
            ) {
              invalidateJobArtifacts(currentJob, removed.role, deps.db);
            }
            const latest = deps.db.getJob(jobId);
            if (!latest || deletingJobs.has(jobId)) {
              sendJson(res, 404, { error: 'Job not found' });
              return;
            }
            const enriched = enrichJobWithStudioState(latest, deps.db, () => deps.configStore.getResolved().defaults.image);
            deps.hub.emit(jobId, 'job', enriched);
            sendJson(res, 200, { job: enriched });
          });
          return;
        }

        if (method === 'POST' && sub === 'voice/preview') {
          await withJobOp(jobId, async (op) => {
            const body = await readJsonBody<Record<string, unknown>>(req, undefined, op.signal);
            const currentJob = requireLiveEditableJob(jobId, op);
            const allowVoiceReplace = Boolean(currentJob.recipe && currentJob.recipe.audioMix.mode !== 'keep_original');
            if (currentJob.anchorStrategy === 'source_edit' && !allowVoiceReplace) {
              throw new HttpError(400, '原视频编辑不支持克隆旁白。');
            }
            const previewTextRaw = validateOptionalBoundedString(body.previewText, 'previewText', MAX_PREVIEW_TEXT_LEN);
            const refAudioTextRaw = validateOptionalBoundedString(body.refAudioText, 'refAudioText', MAX_REF_AUDIO_TEXT_LEN);
            const ttsModelRaw = validateOptionalBoundedString(body.ttsModel, 'ttsModel', MAX_MODEL_NAME_LEN);

            const refAudio = deps.db.getAssetByRole(jobId, 'ref_audio');
            if (!refAudio) {
              sendJson(res, 400, { error: '请先上传参考声音文件' });
              return;
            }
            const refAudioFile = resolveInsideRegularFile(currentJob.workDir, refAudio.relPath);
            if (!refAudioFile) {
              throw new HttpError(400, '参考声音文件缺失或非法，请重新上传。');
            }
            const refAudioPath = refAudioFile.absPath;
            if (refAudioTextRaw !== undefined) {
              deps.db.updateJob(jobId, { refAudioText: refAudioTextRaw.trim() });
            }
            const previewInput = {
              jobId,
              refAudioPath,
              refAudioText: refAudioTextRaw !== undefined ? refAudioTextRaw : currentJob.refAudioText,
              previewText:
                previewTextRaw !== undefined && previewTextRaw.trim()
                  ? previewTextRaw
                  : '你好，这是一段声音克隆效果试听文本，用于确认音色和语速是否自然。',
              ttsModel: ttsModelRaw !== undefined ? ttsModelRaw : undefined,
              signal: op.signal,
            };
            const out = await deps.pipeline.runVoiceClonePreview(previewInput);
            if (deletingJobs.has(jobId) || !deps.db.getJob(jobId)) {
              sendJson(res, 404, { error: 'Job not found' });
              return;
            }
            if (op.signal.aborted) {
              throw new HttpError(409, '任务操作已取消');
            }
            sendJson(res, 200, { ...out, url: `${out.url}?v=${Date.now()}` });
          });
          return;
        }

        if (method === 'POST' && sub === 'prepare-dub-audio') {
          await withJobOp(jobId, async (op) => {
            const body = await readJsonBody<Record<string, unknown>>(req, undefined, op.signal);
            const currentJob = requireLiveEditableJob(jobId, op);
            if (currentJob.anchorStrategy !== 'source_edit') {
              throw new HttpError(400, '仅原视频编辑支持前置音驱目标配音合成。');
            }
            if (!currentJob.plan) {
              throw new HttpError(400, '请先完成拆解与脚本规划。');
            }
            const allowVoiceReplace = Boolean(currentJob.recipe && currentJob.recipe.audioMix.mode !== 'keep_original');
            if (!allowVoiceReplace || currentJob.voiceMode !== 'clone_narration') {
              throw new HttpError(400, '请先启用换声模式并选择克隆旁白。');
            }
            const refAudio = deps.db.getAssetByRole(jobId, 'ref_audio');
            if (!refAudio) {
              throw new HttpError(400, '请先上传参考声音文件。');
            }
            const refAudioFile = resolveInsideRegularFile(currentJob.workDir, refAudio.relPath);
            if (!refAudioFile) {
              throw new HttpError(400, '参考声音文件缺失或非法，请重新上传。');
            }
            const refAudioPath = refAudioFile.absPath;
            const refAudioTextRaw = validateOptionalBoundedString(body.refAudioText, 'refAudioText', MAX_REF_AUDIO_TEXT_LEN);
            const ttsModelRaw = validateOptionalBoundedString(body.ttsModel, 'ttsModel', MAX_MODEL_NAME_LEN);
            const resolved = deps.configStore.getResolved();
            const videoModel = currentJob.models.video || resolved.defaults.video;
            const ttsModel = ttsModelRaw?.trim() || currentJob.models.tts || resolved.defaults.tts;
            if (!resolved.baseUrl || !resolved.apiKey || !ttsModel) {
              throw new HttpError(400, '请先在设置或任务中配置 MaaS 地址、API Key 与声音克隆模型。');
            }
            const profile = videoModel
              ? await fetchIntegrationProfile(resolved, videoModel, op.signal, deps.fetchImpl).catch((err) => {
                  if (op.signal.aborted) throw err;
                  throw new HttpError(409, redactSecret(err instanceof Error ? err.message : '能力契约探测失败', resolved.apiKey).slice(0, 240));
                })
              : null;
            const supportsReferenceAudios = supportsReferenceAudiosFromProfile(profile);
            const lipSyncRoute = resolveJobLipSyncRoute({
              anchorStrategy: currentJob.anchorStrategy,
              voiceMode: currentJob.voiceMode,
              audioMixMode: currentJob.recipe?.audioMix.mode,
              lipSyncMode: currentJob.recipe?.audioMix.lipSyncMode,
              beats: currentJob.plan.beats,
              shots: currentJob.plan.shots,
              editShotSpans: currentJob.plan.editShotSpans,
              supportsReferenceAudios,
            });
            if (lipSyncRoute !== 'audio_driven_edit' || !supportsReferenceAudios || !supportsAudioDrivenFieldGuards()) {
              sendJson(res, 200, {
                prepared: false,
                skipped: true,
                lipSyncRoute,
                supportsReferenceAudios,
                reason: !supportsReferenceAudios
                  ? '当前视频模型不支持 reference_audios 音驱口型，已跳过前置目标配音合成。'
                  : !supportsAudioDrivenFieldGuards()
                    ? '当前自定义字段配置不支持 reference_audios 音驱口型，已安全降级。'
                    : '当前镜头无需音驱口型（非正面口播或已关闭口型同步），已跳过前置目标配音合成。',
              });
              return;
            }
            if (refAudioTextRaw !== undefined) {
              deps.db.updateJob(jobId, { refAudioText: refAudioTextRaw.trim() });
            }
            const out = await deps.pipeline.prepareDubTargetAudio({
              jobId,
              refAudioPath,
              refAudioText: refAudioTextRaw !== undefined ? refAudioTextRaw : currentJob.refAudioText,
              ttsModel,
              force: body.force === true,
              signal: op.signal,
            });
            if (deletingJobs.has(jobId) || !deps.db.getJob(jobId)) {
              sendJson(res, 404, { error: 'Job not found' });
              return;
            }
            if (op.signal.aborted) {
              throw new HttpError(409, '任务操作已取消');
            }
            sendJson(res, 200, {
              prepared: true,
              skipped: false,
              lipSyncRoute,
              supportsReferenceAudios,
              ...out,
              url: `${out.url}?v=${Date.now()}`,
            });
          });
          return;
        }

        if (method === 'POST' && sub === 'analyze') {
          await withJobOp(jobId, async (op) => {
            const body = await readJsonBody<Record<string, unknown>>(req, undefined, op.signal);
            const currentJob = requireLiveEditableJob(jobId, op);
            if (body.portraitEdit !== undefined && (typeof body.portraitEdit !== 'boolean' ||
                (body.portraitEdit && (currentJob.anchorStrategy !== 'source_edit' || currentJob.editTarget !== 'person')))) {
              throw new HttpError(400, '一键换人仅适用于原视频编辑中的人物替换。');
            }
            if (currentJob.anchorStrategy === 'source_edit') {
              validateEditSettings(currentJob.voiceMode, currentJob.trimEndSec - currentJob.trimStartSec, currentJob.recipe, { allowHybridDuration: Boolean(currentJob.recipe) });
              if (!hasEditInput(currentJob, 'ref_video') || !hasEditInput(currentJob, 'person_image')) {
                throw new HttpError(400, '请先上传原视频和目标图。');
              }
            }
            if (!deps.db.getAssetByRole(jobId, 'ref_video')) {
              sendJson(res, 400, { error: '请先上传参考视频' });
              return;
            }
            if (currentJob.voiceMode === 'clone_narration' && !deps.db.getAssetByRole(jobId, 'ref_audio')) {
              sendJson(res, 400, { error: '克隆旁白模式请先上传参考声音文件' });
              return;
            }
            const resolved = deps.configStore.getResolved();
            if (!existsSync(resolved.tools.cliPath)) {
              sendJson(res, 400, { error: 'Popost CLI 尚未构建，请先在仓库根目录运行 npm run build:skill' });
              return;
            }
            if (!resolved.tools.ffmpegAvailable) {
              sendJson(res, 400, { error: '未检测到 FFmpeg，请先安装 ffmpeg 并确保其在 PATH 中（或设置 POPOST_FFMPEG）' });
              return;
            }
            const rewriteModel = currentJob.anchorStrategy !== 'source_edit' && body.confirmRewriteModel
              ? currentJob.models.llm || resolved.defaults.llm : '';
            if (body.confirmRewriteModel && body.confirmRewriteModel !== rewriteModel) {
              throw new HttpError(409, '改写模型已变化，请返回素材页重新确认。');
            }
            if ((body.director !== undefined && (body.director !== true || body.portraitEdit !== true)) ||
                (body.confirmVision !== undefined && (!body.director || !isPlainObject(body.confirmVision)))) {
              throw new HttpError(400, '请在 AI 导演换人模式中确认关键帧分析。');
            }
            if (body.directorContext !== undefined && body.directorContext !== selectionContext(currentJob)) {
              throw new HttpError(409, '任务已更新，请刷新后重新确认导演方案。');
            }
            const consent = body.confirmVision;
            const source = deps.db.getAssetByRole(jobId, 'ref_video');
            const sameProvider = () => directorScope(deps.configStore.getResolved()) === directorScope(resolved);
            let model: string | undefined;
            if (isPlainObject(consent)) {
              if (typeof consent.model !== 'string' || consent.scope !== directorScope(resolved) ||
                  consent.asset !== source?.id || consent.start !== currentJob.trimStartSec ||
                  consent.end !== currentJob.trimEndSec || consent.updatedAt !== currentJob.updatedAt ||
                  !visionModels(await listGroupedModels(resolved.baseUrl, resolved.apiKey, deps.fetchImpl, op.signal))
                    .includes(consent.model) || !sameProvider()) {
                throw new HttpError(409, '素材、选段或视觉模型已变化，请刷新后重新确认。');
              }
              model = consent.model;
            }
            if (rewriteModel) await assertRenderReady(resolved.tools, op.signal, currentJob.workDir);
            await deps.studioPool.closeJobAndWait(jobId);
            requireLiveEditableJob(jobId, op);
            if (rewriteModel && !sameProvider()) {
              throw new HttpError(409, 'MaaS 供应商配置已变化，请返回素材页重新确认改写模型。');
            }
            deps.db.updateJob(jobId, { status: 'queued', stage: 'trim', errorMessage: null });
            const queued = deps.queue.enqueue({
              jobId,
              run: (signal) => body.director
                ? deps.pipeline.runAnalyzeStage(jobId, signal, '', true, model ? {
                    model, verifyConsent: actual => directorScope(actual) === directorScope(resolved) && sameProvider(),
                  } : {})
                : rewriteModel
                  ? deps.pipeline.runAnalyzeStage(
                      jobId,
                      signal,
                      rewriteModel,
                      body.portraitEdit === true,
                      undefined,
                      (actual) => directorScope(actual) === directorScope(resolved) && sameProvider(),
                    )
                  : deps.pipeline.runAnalyzeStage(jobId, signal, rewriteModel, body.portraitEdit === true),
            });
            const latest = deps.db.getJob(jobId);
            const enrichedLatest = latest ? enrichJobWithStudioState(latest, deps.db, () => deps.configStore.getResolved().defaults.image) : null;
            if (enrichedLatest) deps.hub.emit(jobId, 'job', enrichedLatest);
            sendJson(res, 202, { ok: true, position: queued.position, job: enrichedLatest });
          });
          return;
        }

        if (method === 'PATCH' && sub === 'plan') {
          await withJobOp(jobId, async (op) => {
            const body = await readJsonBody<Record<string, unknown>>(req, undefined, op.signal);
            const currentJob = requireLiveEditableJob(jobId, op);
            const bodyPlan =
              body.plan && typeof body.plan === 'object' && !Array.isArray(body.plan)
                ? (body.plan as Record<string, unknown>)
                : null;
            if (
              currentJob.plan?.planVersion &&
              typeof bodyPlan?.planVersion === 'string' &&
              bodyPlan.planVersion.length <= 128 &&
              bodyPlan.planVersion !== currentJob.plan.planVersion
            ) {
              throw new HttpError(409, '方案已被其他窗口更新，请先加载最新方案后再保存。');
            }
            const sourceEdit = currentJob.anchorStrategy === 'source_edit';
            const validatedPlan = sourceEdit
              ? validateSourceEditPlan(body.plan, currentJob.plan, currentJob.recipe)
              : validateJobPlan(body.plan, currentJob.plan);
            let nextVoiceMode: VoiceMode | undefined;
            if (body.voiceMode !== undefined) {
              if (body.voiceMode !== 'native_host' && body.voiceMode !== 'clone_narration') {
                throw new HttpError(400, 'Invalid voiceMode (native_host | clone_narration)');
              }
              nextVoiceMode = body.voiceMode;
            }
            if (sourceEdit) validateEditSettings(nextVoiceMode ?? currentJob.voiceMode, undefined, currentJob.recipe);

            let updated: JobRecord | null = deps.db.updateJob(jobId, {
              plan: validatedPlan,
              // Capture the last known layout before the first edit of a legacy export.
              ...(currentJob.result?.outputMp4Url && !currentJob.result.renderedLayout && currentJob.plan
                ? { result: { ...currentJob.result, renderedLayout: layoutStamp(currentJob.plan) } } : {}),
              ...(nextVoiceMode ? { voiceMode: nextVoiceMode } : {}),
            });
            if (!updated) {
              sendJson(res, 404, { error: 'Job not found' });
              return;
            }
            if (updated.plan) {
              updated = await recomputeJobEstimate(deps, updated, {
                guard: { deletingJobs, signal: op.signal },
              });
              if (!updated) {
                sendJson(res, 404, { error: 'Job not found' });
                return;
              }
            }
            if (deletingJobs.has(jobId)) {
              sendJson(res, 404, { error: 'Job not found' });
              return;
            }
            const enriched = enrichJobWithStudioState(updated, deps.db, () => deps.configStore.getResolved().defaults.image);
            deps.hub.emit(jobId, 'job', enriched);
            sendJson(res, 200, { job: enriched });
          });
          return;
        }

        if (method === 'POST' && sub === 'anchor/regenerate') {
          await withJobOp(jobId, async (op) => {
            const body = await readJsonBody<Record<string, unknown>>(req, undefined, op.signal);
            const beforeRegen = requireLiveEditableJob(jobId, op);
            const prevStrategy = beforeRegen.anchorStrategy;
            if (prevStrategy === 'source_edit' || body.strategy === 'source_edit') {
              throw new HttpError(400, '原视频编辑不使用定妆照，请回到第 1 步切换模式。');
            }
            const prevImageModel = beforeRegen.models.image;
            const prompt = validateOptionalBoundedString(body.prompt, 'prompt', MAX_ANCHOR_PROMPT_LEN);
            const imageModel = validateOptionalBoundedString(body.imageModel, 'imageModel', MAX_MODEL_NAME_LEN);
            let strategy: AnchorStrategy | undefined;
            if (body.strategy !== undefined) {
              if (typeof body.strategy !== 'string' || !VALID_ANCHOR_STRATEGIES.has(body.strategy)) {
                throw new HttpError(400, 'Invalid strategy (faithful_bg | creative | raw_original)');
              }
              strategy = body.strategy as AnchorStrategy;
            }

            const resolvedBeforeRegen = deps.configStore.getResolved();
            if ((strategy ?? prevStrategy) !== 'raw_original') {
              if (body.confirmImage !== true) throw new HttpError(409, '请先确认定妆照生成费用。');
              await assertRenderReady(resolvedBeforeRegen.tools, op.signal, beforeRegen.workDir);
            }
            await deps.studioPool.closeJobAndWait(jobId);
            requireLiveEditableJob(jobId, op);
            if (
              (strategy ?? prevStrategy) !== 'raw_original' &&
              directorScope(deps.configStore.getResolved()) !== directorScope(resolvedBeforeRegen)
            ) {
              throw new HttpError(409, 'MaaS 供应商配置已变化，请刷新后重新确认定妆照生成。');
            }

            const out = await deps.pipeline.generateAnchorImage(jobId, {
              ...(prompt !== undefined ? { prompt } : {}),
              ...(strategy !== undefined ? { strategy } : {}),
              ...(imageModel !== undefined ? { imageModel } : {}),
              signal: op.signal,
              skipJobEmit: true,
            });
            if (deletingJobs.has(jobId)) {
              sendJson(res, 404, { error: 'Job not found' });
              return;
            }
            let latest = deps.db.getJob(jobId);
            if (!latest) {
              sendJson(res, 404, { error: 'Job not found' });
              return;
            }
            if (op.signal.aborted) {
              throw new HttpError(409, '任务操作已取消');
            }
            if (
              latest.plan &&
              (latest.anchorStrategy !== prevStrategy || latest.models.image !== prevImageModel)
            ) {
              latest = await recomputeJobEstimate(deps, latest, {
                guard: { deletingJobs, signal: op.signal },
              });
              if (!latest || deletingJobs.has(jobId)) {
                sendJson(res, 404, { error: 'Job not found' });
                return;
              }
            }
            const enriched = enrichJobWithStudioState(latest, deps.db, () => deps.configStore.getResolved().defaults.image);
            deps.hub.emit(jobId, 'job', enriched);
            sendJson(res, 200, { ...out, job: enriched });
          });
          return;
        }

        if (method === 'POST' && (sub === 'produce' || sub === 'edit-preflight')) {
          await withJobOp(jobId, async (op) => {
            const onPreflightClose =
              sub === 'edit-preflight'
                ? () => {
                    if (!res.writableEnded) op.abort();
                  }
                : undefined;
            if (onPreflightClose) res.once('close', onPreflightClose);
            try {
            const body = await readJsonBody<Record<string, unknown>>(req, undefined, op.signal);
            const currentJob = requireLiveEditableJob(jobId, op);
            if (!currentJob.plan) {
              sendJson(res, 400, { error: '请先完成拆解与脚本规划' });
              return;
            }
            const plan = currentJob.plan;
            const sourceEdit = currentJob.anchorStrategy === 'source_edit';
            if (sourceEdit) {
              validateEditSettings(currentJob.voiceMode, plan.referenceDurationSec, currentJob.recipe, { allowHybridDuration: Boolean(currentJob.recipe) });
              validateSourceEditPlan(plan, plan, currentJob.recipe);
              const conflict = editConflict(currentJob);
              if (conflict) throw new HttpError(400, conflict);
              if (!hasEditInput(currentJob, 'person_image') || !hasEditInput(currentJob, 'ref_clip')) {
                throw new HttpError(409, '裁切原片或目标图缺失，请重新分析。');
              }
              if (body.confirmSourceEdit !== true) {
                throw new HttpError(409, '请确认将裁切原片与目标图提交给视频编辑模型。');
              }
            } else if (body.confirmSourceEdit !== undefined || plan.editInputKey !== undefined) {
              throw new HttpError(409, '原视频编辑模式已变化，请刷新后重新确认。');
            }
            const dub = isSourceDub(currentJob.anchorStrategy, currentJob.recipe);
            if (requiresNarration(currentJob.anchorStrategy, currentJob.recipe) && currentJob.voiceMode !== 'clone_narration') {
              throw new HttpError(400, '当前音轨策略需要克隆旁白，请先选择克隆旁白并上传参考声音。');
            }
            const redo = body.redoClipIds === undefined ? [] : body.redoClipIds;
            const activeIds = new Set(plan.shots.filter(s => isHostShot(s) || isActiveSecondaryShot(s, plan.hasSplitScreen)).map(s => s.id));
            if (!Array.isArray(redo) || (dub && redo.length > 0) || redo.length !== new Set(redo).size ||
                redo.some(id => typeof id !== 'string' || !activeIds.has(id))) {
              throw new HttpError(400, '重做列表包含无效或重复镜头。');
            }
            const redoLayers = body.redoLayerIds === undefined ? [] : body.redoLayerIds;
            const validRedoIds = isHybridWindowJob(currentJob, plan)
              ? new Set(resolveHybridBillableUnits(currentJob, plan).map((u) => u.id))
              : new Set((currentJob.recipe?.layers ?? []).map((l) => l.id));
            if (
              !Array.isArray(redoLayers) ||
              redoLayers.length !== new Set(redoLayers).size ||
              redoLayers.some((id) => typeof id !== 'string' || !validRedoIds.has(id))
            ) {
              throw new HttpError(400, isHybridWindowJob(currentJob, plan) ? '重做分段列表包含无效或重复分段 ID。' : '重做图层列表包含无效或重复图层。');
            }
            const isSingleWindowJointMultiLayer =
              !isHybridWindowJob(currentJob, plan) &&
              Boolean(
                currentJob.recipe &&
                  currentJob.recipe.layers.length > 1 &&
                  plan.layerStrategyResolved === 'joint_single_call',
              );
            if (isSingleWindowJointMultiLayer && redoLayers.length > 0) {
              throw new HttpError(400, '联合单次生成模式不支持按单层重做（redoLayerIds），请重新提交整段编辑或改用独立分层模式。');
            }
            const resolved = deps.configStore.getResolved();
            const confirmedQuote = productionQuoteKey(currentJob, resolved);
            const stillConfirmed = (latest: JobRecord, config: ResolvedWorkbenchConfig) =>
              config.apiKey === resolved.apiKey && latest.anchorStrategy === currentJob.anchorStrategy &&
              confirmedQuote === productionQuoteKey(latest, config) &&
              (!sourceEdit || (isDeepStrictEqual(latest.plan, plan) && latest.trimStartSec === currentJob.trimStartSec &&
                latest.trimEndSec === currentJob.trimEndSec));
            const videoModel = currentJob.models.video || resolved.defaults.video;
            const ttsModel = currentJob.models.tts || resolved.defaults.tts;
            if (!resolved.baseUrl || !resolved.apiKey || (!dub && !videoModel)) {
              sendJson(res, 400, { error: '请先在设置或任务中配置 MaaS 地址、API Key 与视频生成模型' });
              return;
            }
            if (currentJob.voiceMode === 'clone_narration' && !deps.db.getAssetByRole(jobId, 'ref_audio')) {
              sendJson(res, 400, { error: '克隆旁白模式请先上传参考声音文件' });
              return;
            }
            if (currentJob.voiceMode === 'clone_narration' && !ttsModel) {
              sendJson(res, 400, { error: '克隆旁白模式需要先配置声音克隆模型' });
              return;
            }
            if (!existsSync(resolved.tools.cliPath)) {
              sendJson(res, 400, { error: 'Popost CLI 尚未构建，请先在仓库根目录运行 npm run build:skill' });
              return;
            }
            if (!resolved.tools.ffmpegAvailable) {
              sendJson(res, 400, { error: '未检测到 FFmpeg，请先安装 ffmpeg 并确保其在 PATH 中（或设置 POPOST_FFMPEG）' });
              return;
            }
            if (
              !sourceEdit && !dub &&
              deps.db.getAssetByRole(jobId, 'person_image') &&
              currentJob.anchorStrategy !== 'raw_original' &&
              !deps.db.getAssetByRole(jobId, 'anchor_image')
            ) {
              sendJson(res, 400, { error: '定妆照缺失，请先返回第 2 步生成定妆照，或将保真策略切换为原图直出' });
              return;
            }
            if (body.confirmClips !== true || body.planVersion !== plan.planVersion ||
                body.confirmedQuote !== confirmedQuote ||
                !body.confirmedPlan || !(sourceEdit ? isDeepStrictEqual(body.confirmedPlan, plan)
                  : isDeepStrictEqual(validateJobPlan(body.confirmedPlan, plan), validateJobPlan(plan, plan)))) {
              throw new HttpError(409, '请核对最新计划并确认生成费用。');
            }
            let approval: EditApproval | undefined;
            if (sub === 'edit-preflight' && !sourceEdit) throw new HttpError(409, '仅限原视频编辑。');
            if (sourceEdit) {
              try {
                if (sub === 'edit-preflight') {
                  const preflight = await editTickets.prepare(currentJob, resolved, redo, op.signal, deps.fetchImpl, redoLayers);
                  if (!stillConfirmed(requireLiveEditableJob(jobId,op),deps.configStore.getResolved())) {
                    throw new Error('模型、配置或素材发生变化，请重新预检。');
                  }
                  sendJson(res, 200, { preflight });
                  return;
                }
                approval = editTickets.peek(currentJob, resolved, redo, body.editTicket, redoLayers);
              } catch (error) {
                throw new HttpError(409, error instanceof Error && !(error instanceof SyntaxError)
                  ? redactSecret(error.message, resolved.apiKey).slice(0,240) : '预检服务返回无效响应，请重新预检。');
              }
            }
            await assertRenderReady(resolved.tools, op.signal, currentJob.workDir);
            requireLiveEditableJob(jobId, op);
            await deps.studioPool.closeJobAndWait(jobId);
            requireLiveEditableJob(jobId, op);

            const preReserveItems: BudgetReservationItem[] = [];
            if (sourceEdit && approval) {
              if (approval.mode === 'quoted' && approval.budgetQuotes && approval.budgetQuotes.length > 0) {
                for (const q of approval.budgetQuotes) {
                  preReserveItems.push({
                    jobId,
                    unitId: q.unitId,
                    quoteId: q.quoteId,
                    amount: q.amount,
                    currency: q.currency,
                    billableUnits: 1,
                  });
                }
              } else if (approval.mode === 'legacy') {
                if (isHybridWindowJob(currentJob, plan)) {
                  const units = resolveHybridBillableUnits(currentJob, plan);
                  const selectedUnits = redoLayers.length > 0 ? units.filter((u) => redoLayers.includes(u.id)) : units;
                  for (const u of selectedUnits) {
                    preReserveItems.push({ jobId, unitId: `hybrid:${u.id}`, billableUnits: 1 });
                  }
                } else if (currentJob.recipe && currentJob.recipe.layers.length > 1 && plan.layerStrategyResolved === 'layered_mux') {
                  const selectedLayers = redoLayers.length > 0
                    ? currentJob.recipe.layers.filter((l) => redoLayers.includes(l.id))
                    : currentJob.recipe.layers;
                  for (const layer of selectedLayers) {
                    preReserveItems.push({ jobId, unitId: `layer:${layer.id}`, billableUnits: 1 });
                  }
                } else {
                  preReserveItems.push({ jobId, unitId: 'video:host', billableUnits: 1 });
                }
              }
            } else if (!dub) {
              const targetShots = redo.length > 0
                ? plan.shots.filter((s) => redo.includes(s.id))
                : plan.shots.filter((s) => isHostShot(s) || isActiveSecondaryShot(s, plan.hasSplitScreen));
              for (const shot of targetShots) {
                preReserveItems.push({ jobId, unitId: `video:${shot.id}`, billableUnits: 1 });
              }
            }
            if (currentJob.voiceMode === 'clone_narration' && !(sourceEdit && approval?.lipSyncRoute === 'audio_driven_edit')) {
              preReserveItems.push({ jobId, unitId: 'tts:narration', billableUnits: 1 });
            }

            const reserved = deps.db.reserveBudgetBatch(preReserveItems, resolved.budget);
            const reservedUnitIds = reserved.map((r) => r.unitId);
            let queued: { accepted: boolean; position: number };
            try {
              if (sourceEdit) {
                const liveBeforeEnqueue = requireLiveEditableJob(jobId, op);
                const latestConfig = deps.configStore.getResolved();
                if (!stillConfirmed(liveBeforeEnqueue, latestConfig)) {
                  throw new HttpError(409, '模型、配置或素材发生变化，请重新预检。');
                }
                try {
                  approval = editTickets.take(liveBeforeEnqueue, latestConfig, redo, body.editTicket, redoLayers);
                } catch (error) {
                  throw new HttpError(409, error instanceof Error && !(error instanceof SyntaxError)
                    ? redactSecret(error.message, latestConfig.apiKey).slice(0, 240) : '预检服务返回无效响应，请重新预检。');
                }
              }
              deps.db.updateJob(jobId, { status: 'queued', stage: 'video_gen', errorMessage: null });
              queued = deps.queue.enqueue({
                jobId,
                beforeDispatch: (id) => {
                  if (deletingJobs.has(id) || !deps.db.getJob(id)) {
                    deps.db.releaseJobReservedBudget(id, reservedUnitIds);
                  }
                },
                run: (signal) =>
                  redoLayers.length > 0
                    ? deps.pipeline.runProduceStage(jobId, signal, redo, stillConfirmed, approval, redoLayers)
                    : approval
                      ? deps.pipeline.runProduceStage(jobId, signal, redo, stillConfirmed, approval)
                      : deps.pipeline.runProduceStage(jobId, signal, redo, stillConfirmed),
              });
              if (!queued.accepted) {
                deps.db.releaseJobReservedBudget(jobId, reservedUnitIds);
              }
            } catch (err) {
              deps.db.releaseJobReservedBudget(jobId, reservedUnitIds);
              throw err;
            }
            const latest = deps.db.getJob(jobId);
            const enrichedLatest = latest ? enrichJobWithStudioState(latest, deps.db, () => deps.configStore.getResolved().defaults.image) : null;
            if (enrichedLatest) deps.hub.emit(jobId, 'job', enrichedLatest);
            sendJson(res, 202, { ok: true, position: queued.position, job: enrichedLatest });
            } finally {
              if (onPreflightClose) res.off('close', onPreflightClose);
            }
          });
          return;
        }

        if (method === 'POST' && sub === 'budget/resolve') {
          await withJobOp(jobId, async (op) => {
            const body = await readJsonBody<Record<string, unknown>>(req, undefined, op.signal);
            const resolution = body.resolution;
            if (resolution !== 'released' && resolution !== 'committed') {
              throw new HttpError(400, 'Invalid resolution (released | committed)');
            }
            const resolvedCount = deps.db.resolveOrphanedBudgetReservations(jobId, resolution);
            const latest = deps.db.getJob(jobId);
            if (!latest || deletingJobs.has(jobId)) {
              sendJson(res, 404, { error: 'Job not found' });
              return;
            }
            const enriched = enrichJobWithStudioState(latest, deps.db, () => deps.configStore.getResolved().defaults.image);
            deps.hub.emit(jobId, 'job', enriched);
            const pubBudget = deps.configStore.getResolved().budget;
            sendJson(res, 200, {
              ok: true,
              resolvedCount,
              job: enriched,
              budgetSummary: deps.db.getBudgetSummary(pubBudget, { jobId }),
              globalBudgetSummary: deps.db.getBudgetSummary(pubBudget),
            });
          });
          return;
        }

        if (method === 'POST' && sub === 'cancel') {
          const wasQueued = deps.db.getJob(jobId)?.status === 'queued';
          const queueCancelled = deps.queue.cancel(jobId);
          const activeOp = activeOps.get(jobId);
          let opCancelled = false;
          if (activeOp && !activeOp.signal.aborted) {
            activeOp.abort();
            opCancelled = true;
          }
          const cancelled = queueCancelled || opCancelled;
          if (queueCancelled) {
            if (wasQueued) {
              deps.db.releaseJobReservedBudget(jobId);
            }
            const updated = deps.db.cancelJobIfActive(jobId, '任务已取消');
            if (updated) deps.hub.emit(jobId, 'job', enrichJobWithStudioState(updated, deps.db, () => deps.configStore.getResolved().defaults.image));
          }
          sendJson(res, 200, { ok: true, cancelled });
          return;
        }

        if (method === 'POST' && sub === 'studio') {
          await withJobOp(jobId, async (op) => {
            if (deps.queue.isBusy(jobId)) {
              throw new HttpError(409, '任务正在执行中，请先取消或等待当前阶段完成后再打开 Studio');
            }
            const currentJob = requireLiveEditableJob(jobId, op);
            const resolved = deps.configStore.getResolved();
            const projectDir = resolveInside(currentJob.workDir, 'project');
            if (!projectDir || !existsSync(join(projectDir, 'video.json'))) {
              sendJson(res, 400, { error: '该任务尚未生成 video.json，请先完成渲染后再打开 Studio' });
              return;
            }
            const refClip = resolveInside(currentJob.workDir, effectiveSourceClipRel(currentJob));
            const session = await deps.studioPool.open({
              jobId,
              cliPath: resolved.tools.cliPath,
              projectDir,
              workDir: currentJob.workDir,
              referencePath: refClip && existsSync(refClip) ? refClip : undefined,
              signal: op.signal,
              beforeSpawn: () => {
                if (deletingJobs.has(jobId) || !deps.db.getJob(jobId)) {
                  throw new HttpError(404, 'Job not found');
                }
                if (op.signal.aborted || deps.queue.isBusy(jobId) || !existsSync(join(projectDir, 'video.json'))) {
                  throw new HttpError(409, '任务状态已变更，请重试打开 Studio');
                }
              },
            });
            if (deletingJobs.has(jobId) || !deps.db.getJob(jobId)) {
              await deps.studioPool.closeJobAndWait(jobId);
              sendJson(res, 404, { error: 'Job not found' });
              return;
            }
            if (op.signal.aborted || deps.queue.isBusy(jobId) || !existsSync(join(projectDir, 'video.json'))) {
              await deps.studioPool.closeJobAndWait(jobId);
              throw new HttpError(409, '任务状态已变更，请重试打开 Studio');
            }
            sendJson(res, 200, session);
          });
          return;
        }

        if (method === 'POST' && sub === 'studio/heartbeat') {
          const active = deps.studioPool.touch(jobId);
          sendJson(res, 200, { ok: true, active });
          return;
        }

        if (method === 'DELETE' && sub === 'studio') {
          await deps.studioPool.closeJobAndWait(jobId);
          sendJson(res, 200, { ok: true });
          return;
        }

        if (method === 'GET' && sub === 'draft-targets') {
          const resolved = deps.configStore.getResolved();
          if (!existsSync(resolved.tools.cliPath)) {
            sendJson(res, 400, { error: 'Popost CLI 尚未构建，请先在仓库根目录运行 npm run build:skill' });
            return;
          }
          const reqController = new AbortController();
          const onClose = () => {
            if (!res.writableEnded) reqController.abort();
          };
          res.once('close', onClose);
          try {
            const timeoutSignal = AbortSignal.timeout(PROBE_TIMEOUT_MS);
            const signal = AbortSignal.any([reqController.signal, timeoutSignal]);
            const cliRun = await createBoundedProbeRunner(signal, PROBE_TIMEOUT_MS, {
              POPOST_FFMPEG: resolved.tools.ffmpegBin,
              POPOST_HOME: join(job.workDir, '.popost-home'),
            })(process.execPath, [resolved.tools.cliPath, 'video', 'draft', 'targets']);
            if (reqController.signal.aborted) return;
            if (timeoutSignal.aborted) throw new HttpError(504, '检测剪映 / CapCut 超时，请重试');
            const parsed = parseLastJsonObject<{ ok?: boolean; applications?: DraftTargetInfo[]; error?: string }>(cliRun.stdout);
            if (cliRun.code !== 0 || parsed?.ok !== true || !Array.isArray(parsed.applications)) {
              const msg = (typeof parsed?.error === 'string' && parsed.error.trim()) || cliRun.stderr.trim() || '检测剪映 / CapCut 失败';
              throw new HttpError(cliRun.code === 2 ? 400 : 500, msg);
            }
            sendJson(res, 200, { applications: parsed.applications });
          } finally {
            res.removeListener('close', onClose);
          }
          return;
        }

        if (method === 'POST' && sub === 'draft-export') {
          await withJobOp(jobId, async (op) => {
            const body = await readJsonBody<Record<string, unknown>>(req, undefined, op.signal);
            const rawTarget = typeof body.target === 'string' ? body.target : '';
            if (!VALID_DRAFT_TARGETS.has(rawTarget)) {
              throw new HttpError(400, 'Invalid target (expected jianying or capcut)');
            }
            const target = rawTarget as DraftExportTarget;
            const requestId = typeof body.requestId === 'string' ? body.requestId.trim() : '';
            if (!DRAFT_REQUEST_ID_RE.test(requestId)) {
              throw new HttpError(400, 'Invalid requestId (expected UUID)');
            }
            if (body.open !== undefined && typeof body.open !== 'boolean') {
              throw new HttpError(400, 'open must be a boolean');
            }
            const open = body.open === true;
            const currentJob = requireLiveEditableJob(jobId, op);
            const resolved = deps.configStore.getResolved();
            if (!existsSync(resolved.tools.cliPath)) {
              sendJson(res, 400, { error: 'Popost CLI 尚未构建，请先在仓库根目录运行 npm run build:skill' });
              return;
            }
            const projectDir = resolveInside(currentJob.workDir, 'project');
            const videoJsonAbs = resolveInside(currentJob.workDir, 'project/video.json');
            if (!projectDir || !isRegularNonSymlinkFile(videoJsonAbs)) {
              sendJson(res, 400, { error: '该任务尚未生成 video.json，请先完成渲染后再导出剪映 / CapCut 草稿' });
              return;
            }
            const timeoutSignal = AbortSignal.timeout(DRAFT_EXPORT_TIMEOUT_MS);
            const exportSignal = AbortSignal.any([op.signal, timeoutSignal]);
            const argv = [
              resolved.tools.cliPath,
              'video',
              'draft',
              'export',
              projectDir,
              '--target',
              target,
              '--request-id',
              requestId,
              ...(open ? ['--open'] : []),
            ];
            let cliRun: Awaited<ReturnType<ChildRunner>>;
            try {
              cliRun = await defaultChildRunner(process.execPath, argv, {
                cwd: currentJob.workDir,
                env: {
                  ...stripApiSecrets(process.env, { includePopostHome: true }),
                  POPOST_FFMPEG: resolved.tools.ffmpegBin,
                  POPOST_HOME: join(currentJob.workDir, '.popost-home'),
                },
                signal: exportSignal,
                redact: resolved.apiKey,
              });
            } catch (err) {
              if (op.signal.aborted) throw new HttpError(409, '任务操作已取消');
              if (timeoutSignal.aborted) throw new HttpError(504, '导出剪映 / CapCut 草稿超时，请重试或检查目标软件状态');
              throw err;
            }
            if (op.signal.aborted) throw new HttpError(409, '任务操作已取消');
            if (timeoutSignal.aborted) throw new HttpError(504, '导出剪映 / CapCut 草稿超时，请重试或检查目标软件状态');
            const parsed = parseLastJsonObject<Partial<DraftExportResult> & { ok?: boolean; error?: string }>(cliRun.stdout);
            if (
              cliRun.code !== 0 ||
              parsed?.ok !== true ||
              typeof parsed.directory !== 'string' ||
              typeof parsed.root !== 'string' ||
              typeof parsed.receiptId !== 'string'
            ) {
              const msg = (typeof parsed?.error === 'string' && parsed.error.trim()) || cliRun.stderr.trim() || '导出剪映 / CapCut 草稿失败';
              throw new HttpError(cliRun.code === 2 ? 400 : 500, msg);
            }
            if (parsed.receiptId.toLowerCase() !== requestId.toLowerCase() || parsed.target !== target) {
              throw new HttpError(500, '导出结果回执与请求参数不一致');
            }
            const latestJob = requireLiveEditableJob(jobId, op);
            const companions = attachDraftCompanions(
              latestJob,
              deps.db,
              { directory: parsed.directory, root: parsed.root, receiptId: parsed.receiptId, target },
              requestId,
            );
            const payload: DraftExportResult = {
              version: 1,
              receiptId: parsed.receiptId,
              target,
              directory: parsed.directory,
              root: parsed.root,
              name: typeof parsed.name === 'string' ? parsed.name : basename(parsed.directory),
              sourceHash: typeof parsed.sourceHash === 'string' ? parsed.sourceHash : '',
              clips: typeof parsed.clips === 'number' ? parsed.clips : 0,
              audio: typeof parsed.audio === 'number' ? parsed.audio : 0,
              captions: typeof parsed.captions === 'number' ? parsed.captions : 0,
              productLabel: typeof parsed.productLabel === 'string' ? parsed.productLabel : (target === 'jianying' ? '剪映专业版' : 'CapCut'),
              productRunning: Boolean(parsed.productRunning),
              canOpen: Boolean(parsed.canOpen),
              ...(parsed.open ? { open: parsed.open } : {}),
              ...(companions ? { companions } : {}),
            };
            sendJson(res, 200, payload);
          });
          return;
        }

        if (method === 'POST' && (sub === 'quality/recheck' || sub === 'quality/approve')) {
          await withJobOp(jobId, async op => {
            const body = await readJsonBody<Record<string, unknown>>(req, undefined, op.signal);
            const current = requireLiveEditableJob(jobId, op);
            const file = resolveInside(current.workDir, 'project/out/final.mp4');
            if (!current.result?.outputMp4Url || !file || !existsSync(file)) {
              throw new HttpError(409, '没有可供质检的成片。');
            }
            if (layoutChanged(current)) throw new HttpError(409, LAYOUT_CHANGED);
            const result = { ...invalidateChangedOutput(current, deps.db).result };
            const report = result.quality;
            if (sub === 'quality/approve') {
              if (report?.policyVersion !== QUALITY_POLICY_VERSION || report.status !== 'needs_review' || !report.canApprove || !report.artifactHash ||
                  body.checkedAt !== report.checkedAt || body.artifactHash !== report.artifactHash ||
                  await artifactHash(file, op.signal) !== report.artifactHash) {
                throw new HttpError(409, '质检结果已变更或尚有未通过的检查，请重新质检。');
              }
              result.quality = { ...report, manual: true, status: 'accepted', canApprove: false, checkedAt: new Date().toISOString() };
            } else {
              // A file copied back unchanged can have a different stamp. Keep the original
              // speech evidence only when the reviewed bytes still match.
              const previous = current.result.quality;
              const finalHash = await artifactHash(file, op.signal);
              if (!report && previous?.artifactHash && previous.artifactHash === finalHash) {
                result.speechShare = current.result.speechShare;
              }
              const ctaTailSec = previous?.basis?.ctaTailSec ?? 0;
              const mainAbs = previous?.basis?.mainArtifactHash ? resolveInside(current.workDir, 'project/out/main.mp4') : null;
              const expectedMainHash = previous?.basis?.mainArtifactHash;
              const canRecheckMain = Boolean(
                report &&
                  previous?.source !== 'studio' &&
                  previous?.artifactHash &&
                  finalHash === previous.artifactHash &&
                  expectedMainHash &&
                  mainAbs &&
                  existsSync(mainAbs) &&
                  statSync(mainAbs).size > 0 &&
                  (await artifactHash(mainAbs, op.signal)) === expectedMainHash,
              );
              const reviewed = await deps.pipeline.reviewOutput(current, op.signal, {
                studio: previous?.source === 'studio',
                speechShare: result.speechShare,
                basis: previous?.basis,
                ...(canRecheckMain ? { artifactRel: 'project/out/main.mp4' } : {}),
              });
              if (canRecheckMain && reviewed.quality) {
                const deliveredStat = statSync(file);
                const deliveredHash = await artifactHash(file, op.signal);
                if (!deliveredHash || deliveredHash !== finalHash || reviewed.quality.artifactHash !== expectedMainHash ||
                    !mainAbs || await artifactHash(mainAbs, op.signal) !== expectedMainHash) {
                  throw new HttpError(409, '复检期间主片或交付件已变化，请重新质检。');
                }
                reviewed.quality.fileStamp = [deliveredStat.size, deliveredStat.mtimeMs, deliveredStat.ctimeMs].join('/');
                if (deliveredHash) reviewed.quality.artifactHash = deliveredHash;
                if (reviewed.quality.basis) {
                  reviewed.quality.basis = {
                    ...reviewed.quality.basis,
                    ctaTailSec,
                    mainArtifactHash: expectedMainHash,
                  };
                }
                reviewed.durationSec =
                  reviewed.durationSec !== undefined ? Number((reviewed.durationSec + ctaTailSec).toFixed(2)) : undefined;
              }
              Object.assign(result, reviewed);
              if (result.limitations) {
                const retained = result.limitations.filter(l => !l.includes('look exit') && !l.includes('渲染未达到交付质检条件'));
                result.limitations = retained.length ? retained : undefined;
              }
            }
            op.signal.throwIfAborted();
            requireLiveEditableJob(jobId, op);
            const updated = deps.db.updateJob(jobId, { result: applyQualityDeliveryGate(result) })!;
            const enriched = enrichJobWithStudioState(updated, deps.db, () => deps.configStore.getResolved().defaults.image);
            deps.hub.emit(jobId, 'job', enriched);
            sendJson(res, 200, { job: enriched });
          });
          return;
        }

        if (method === 'POST' && sub === 'studio/sync') {
          await withJobOp(jobId, async (op) => {
            const body = await readJsonBody<Record<string, unknown>>(req, undefined, op.signal);
            if (body.reapplyPostProcessing !== undefined && typeof body.reapplyPostProcessing !== 'boolean') {
              throw new HttpError(400, 'reapplyPostProcessing must be a boolean');
            }
            const reapplyPostProcessing = body.reapplyPostProcessing !== false;
            const currentJob = requireLiveEditableJob(jobId, op);
            const projectDir = resolveInside(currentJob.workDir, 'project');
            if (!projectDir || !existsSync(projectDir)) {
              sendJson(res, 400, { error: '该任务尚未生成 Studio 工程目录' });
              return;
            }
            const newest = findNewestStudioExport(projectDir);
            if (!newest) {
              sendJson(res, 404, { error: '未找到可用的 Studio 导出成片（project/.studio/exports/*.mp4 或 project/out.mp4）' });
              return;
            }
            const ensureCurrentExport = () => {
              if (studioExportIsStale(projectDir, newest)) {
                throw new HttpError(409, 'Studio 工程已修改，请重新导出后再同步成片');
              }
            };
            ensureCurrentExport();
            const outDir = resolveInside(currentJob.workDir, 'project/out');
            if (!outDir) {
              throw new HttpError(403, 'Forbidden output directory');
            }
            mkdirSync(outDir, { recursive: true });
            const finalAbs = join(outDir, 'final.mp4');
            const tmpCopy = `${finalAbs}.sync-${randomUUID()}.tmp`;
            const resolved = deps.configStore.getResolved();
            let probedDuration: number | null = null;
            let finalStat: ReturnType<typeof statSync>;
            try {
              copyFileSync(newest.absPath, tmpCopy);
              probedDuration = await probeMediaDuration(
                tmpCopy,
                createBoundedProbeRunner(op.signal, PROBE_TIMEOUT_MS),
                resolved.tools.ffmpegBin,
              );
              if (deletingJobs.has(jobId)) {
                safeRmPath(tmpCopy);
                sendJson(res, 404, { error: 'Job not found' });
                return;
              }
              if (op.signal.aborted) {
                safeRmPath(tmpCopy);
                throw new HttpError(409, '任务操作已取消');
              }
              if (resolved.tools.ffmpegAvailable && (probedDuration === null || probedDuration <= 0)) {
                safeRmPath(tmpCopy);
                throw new HttpError(400, 'Studio 导出文件未完成或无法读取，请等待导出完成后重试');
              }
              // The Studio session can save changes while the media probe is running.
              ensureCurrentExport();
              renameSync(tmpCopy, finalAbs);
              finalStat = statSync(finalAbs);
              if (finalStat.mtimeMs < newest.mtimeMs) {
                try {
                  const syncedTime = new Date(newest.mtimeMs);
                  utimesSync(finalAbs, syncedTime, syncedTime);
                  finalStat = statSync(finalAbs);
                } catch {
                  // ignore utimes failure on restricted filesystems
                }
              }
            } catch (err) {
              safeRmPath(tmpCopy);
              throw err;
            }
            const asset = deps.db.upsertAsset({
              id: randomUUID(),
              jobId,
              role: 'final_mp4',
              filename: 'final.mp4',
              relPath: 'project/out/final.mp4',
              mime: 'video/mp4',
              sizeBytes: finalStat.size,
            });
            const updatedAt = new Date().toISOString();
            const latestBefore = deps.db.getJob(jobId);
            if (!latestBefore) {
              sendJson(res, 404, { error: 'Job not found' });
              return;
            }
            const prevBasis = latestBefore.result?.quality?.basis
              ? { ...latestBefore.result.quality.basis }
              : undefined;
            if (prevBasis) {
              delete prevBasis.ctaTailSec;
              delete prevBasis.mainArtifactHash;
            }
            safeRmPath(resolveInside(latestBefore.workDir, 'project/out/main.mp4'));
            const nextResult: JobResult = {
              ...(latestBefore.result ?? {}),
              outputMp4Url: `${asset.url}?v=${Date.now()}`,
              studioExportAvailable: false,
              quality: {
                policyVersion: QUALITY_POLICY_VERSION, status: 'needs_review', source: 'studio', checkedAt: updatedAt,
                basis: prevBasis,
                reasons: ['Studio 已同步，成片需要重新质检。'], issues: [],
              },
            };
            delete nextResult.ctaTailSec;
            delete nextResult.audioMixReport;
            delete nextResult.aigcBadgeApplied;
            delete nextResult.reviewSheetUrl;
            delete nextResult.speechShare;
            delete nextResult.limitations;
            if (probedDuration !== null && probedDuration > 0) {
              nextResult.durationSec = probedDuration;
            } else if (resolved.tools.ffmpegAvailable) {
              delete nextResult.durationSec;
            }
            // The file has already changed. Invalidate the previous verdict even if the review is interrupted.
            let updated = deps.db.updateJob(jobId, { result: nextResult });
            if (updated?.plan && !layoutChanged(updated) && resolved.tools.ffmpegAvailable && existsSync(resolved.tools.cliPath)) {
              deps.hub.emit(jobId, 'job', updated);
              const reviewed = await deps.pipeline.reviewOutput(updated, op.signal, { studio: true, basis: nextResult.quality?.basis });
              op.signal.throwIfAborted();
              requireLiveEditableJob(jobId, op);
              Object.assign(nextResult, reviewed);
              updated = deps.db.updateJob(jobId, { result: applyQualityDeliveryGate(nextResult) });
            }
            const voiceTrackAsset = deps.db.getAssetByRole(jobId, 'voice_track');
            const dubTargetAsset = !voiceTrackAsset ? deps.db.getAssetByRole(jobId, 'dub_target') : null;
            const audioMixAsset = voiceTrackAsset ?? dubTargetAsset;
            const mayMix = Boolean(
              reapplyPostProcessing &&
              updated?.recipe &&
              updated.recipe.audioMix.mode !== 'keep_original' &&
              audioMixAsset,
            );
            const shouldAppendCta = Boolean(
              reapplyPostProcessing &&
              updated?.recipe?.captionErase.endCardCta?.enabled,
            );
            const shouldApplyAigcBadge = Boolean(
              reapplyPostProcessing &&
              updated?.recipe?.aigcBadge?.enabled,
            );
            let postProcessingReapplied = false;
            if (updated && (mayMix || shouldAppendCta || shouldApplyAigcBadge)) {
              const voiceAbs = audioMixAsset ? resolveInside(updated.workDir, audioMixAsset.relPath) : null;
              const replayed = await deps.pipeline.replayWave2PostProcessing({
                job: updated,
                plan: updated.plan,
                finalAbs,
                voiceAbs: voiceAbs && existsSync(voiceAbs) ? voiceAbs : null,
                preserveVideoAudio: Boolean(!voiceTrackAsset && dubTargetAsset && updated.recipe?.audioMix.mode !== 'keep_original'),
                mayMix,
                shouldAppendCta,
                shouldApplyAigcBadge,
                signal: op.signal,
                baseArtifactHash: nextResult.quality?.artifactHash,
                reviewedDurationSec: nextResult.durationSec,
              });
              op.signal.throwIfAborted();
              requireLiveEditableJob(jobId, op);
              const nextMerged: JobResult = { ...nextResult };
              if (replayed.audioMixReport) {
                nextMerged.audioMixReport = replayed.audioMixReport;
              }
              if (replayed.aigcBadgeApplied) {
                nextMerged.aigcBadgeApplied = replayed.aigcBadgeApplied;
              }
              if (replayed.ctaTailSec > 0) {
                nextMerged.ctaTailSec = replayed.ctaTailSec;
              }
              if (replayed.finalDurationSec !== undefined) {
                nextMerged.durationSec = replayed.finalDurationSec;
              } else if (replayed.ctaTailSec > 0 && nextMerged.durationSec !== undefined) {
                nextMerged.durationSec = Number((nextMerged.durationSec + replayed.ctaTailSec).toFixed(2));
              }
              if (nextMerged.quality && replayed.artifactHash && replayed.fileStamp) {
                nextMerged.quality = {
                  ...nextMerged.quality,
                  fileStamp: replayed.fileStamp,
                  artifactHash: replayed.artifactHash,
                  ...(nextMerged.quality.basis
                    ? {
                        basis: {
                          ...nextMerged.quality.basis,
                          ...(replayed.ctaTailSec > 0 ? { ctaTailSec: replayed.ctaTailSec } : {}),
                          ...(replayed.mainArtifactHash ? { mainArtifactHash: replayed.mainArtifactHash } : {}),
                        },
                      }
                    : {}),
                };
              }
              if (replayed.warnings.length > 0) {
                nextMerged.limitations = [...(nextMerged.limitations ?? []), ...replayed.warnings];
              }
              const updatedFinalStat = statSync(finalAbs);
              if (updatedFinalStat.size !== finalStat.size || replayed.artifactHash !== nextResult.quality?.artifactHash) {
                const refreshedAsset = deps.db.upsertAsset({
                  id: randomUUID(),
                  jobId,
                  role: 'final_mp4',
                  filename: 'final.mp4',
                  relPath: 'project/out/final.mp4',
                  mime: 'video/mp4',
                  sizeBytes: updatedFinalStat.size,
                });
                nextMerged.outputMp4Url = `${refreshedAsset.url}?v=${Date.now()}`;
              }
              postProcessingReapplied = Boolean(
                (replayed.audioMixReport && replayed.audioMixReport.engine !== 'off') ||
                replayed.ctaTailSec > 0 ||
                (replayed.aigcBadgeApplied?.enabled && replayed.aigcBadgeApplied.method !== 'none'),
              );
              updated = deps.db.updateJob(jobId, { result: applyQualityDeliveryGate(nextMerged) });
            }
            if (!updated || deletingJobs.has(jobId)) {
              sendJson(res, 404, { error: 'Job not found' });
              return;
            }
            const enriched = enrichJobWithStudioState(updated, deps.db, () => deps.configStore.getResolved().defaults.image);
            deps.hub.emit(jobId, 'job', enriched);
            sendJson(res, 200, {
              job: enriched,
              syncedFrom: newest.relPath,
              updatedAt,
              reapplyPostProcessing,
              postProcessingReapplied,
            });
          });
          return;
        }

        if (method === 'GET' && sub === 'consent-manifest') {
          try {
            const manifest = readConsentManifest(job);
            sendJson(res, 200, { manifest, path: CONSENT_MANIFEST_FILENAME });
          } catch (err) {
            if (err instanceof ConsentValidationError) {
              throw new HttpError(err.status, err.message);
            }
            throw err;
          }
          return;
        }

        if (method === 'PUT' && sub === 'consent-manifest') {
          await withJobOp(jobId, async (op) => {
            requireLiveEditableJob(jobId, op);
            const body = await readJsonBody<unknown>(req, undefined, op.signal);
            const latestJob = requireLiveEditableJob(jobId, op);
            try {
              const manifest = writeConsentManifest(latestJob, body);
              sendJson(res, 200, { manifest, path: CONSENT_MANIFEST_FILENAME });
            } catch (err) {
              if (err instanceof ConsentValidationError) {
                throw new HttpError(err.status, err.message);
              }
              throw err;
            }
          });
          return;
        }

        if (method === 'POST' && sub === 'derive') {
          await withJobOp(jobId, async (op) => {
            const body = await readJsonBody<Record<string, unknown>>(req, undefined, op.signal);
            const currentJob = requireLiveEditableJob(jobId, op);
            const resolved = deps.configStore.getResolved();
            if (body.preset !== undefined && typeof body.preset !== 'string') {
              throw new HttpError(400, 'Invalid preset (expected string)');
            }
            const preset = body.preset === undefined ? undefined : body.preset;
            const title = validateOptionalBoundedString(body.title, 'title', MAX_TITLE_LEN);
            try {
              const { job: child, sourceSha256 } = deriveJobFromOutput({
                parentJob: currentJob,
                db: deps.db,
                jobsDir: resolved.jobsDir,
                preset,
                title,
                maxTitleLen: MAX_TITLE_LEN,
              });
              sendJson(res, 201, { job: child, sourceSha256 });
            } catch (err) {
              if (err instanceof JobRelayError) {
                throw new HttpError(err.status, err.message);
              }
              throw err;
            }
          });
          return;
        }

        if (method === 'POST' && sub === 'derive-hooks') {
          await withJobOp(jobId, async (op) => {
            const body = await readJsonBody<Record<string, unknown>>(req, undefined, op.signal);
            const currentJob = requireLiveEditableJob(jobId, op);
            const resolved = deps.configStore.getResolved();
            if (!Array.isArray(body.variants)) {
              throw new HttpError(400, 'Invalid variants (expected array of 1-8 hook variants)');
            }
            if (body.hookEndSec !== undefined && (typeof body.hookEndSec !== 'number' || !Number.isFinite(body.hookEndSec))) {
              throw new HttpError(400, 'Invalid hookEndSec (expected finite number)');
            }
            if (body.hookPolicy !== undefined && body.hookPolicy !== 'local_edit' && body.hookPolicy !== 'ai_reshoot') {
              throw new HttpError(400, 'Invalid hookPolicy (expected local_edit | ai_reshoot)');
            }
            if (
              body.lockTailMode !== undefined &&
              body.lockTailMode !== 'auto' &&
              body.lockTailMode !== 'cached_hybrid' &&
              body.lockTailMode !== 'keep_original'
            ) {
              throw new HttpError(400, 'Invalid lockTailMode (expected auto | cached_hybrid | keep_original)');
            }
            if (body.preset !== undefined && typeof body.preset !== 'string') {
              throw new HttpError(400, 'Invalid preset (expected string)');
            }
            try {
              const result = deriveHookVariants({
                parentJob: currentJob,
                db: deps.db,
                jobsDir: resolved.jobsDir,
                config: resolved,
                variants: body.variants as Array<{ label?: string; hookPrompt: string; hookText?: string }>,
                hookEndSec: body.hookEndSec as number | undefined,
                hookPolicy: body.hookPolicy as 'local_edit' | 'ai_reshoot' | undefined,
                lockTailMode: body.lockTailMode as 'auto' | 'cached_hybrid' | 'keep_original' | undefined,
                preset: body.preset as string | undefined,
                maxTitleLen: MAX_TITLE_LEN,
              });
              sendJson(res, 201, result);
            } catch (err) {
              if (err instanceof JobRelayError) {
                throw new HttpError(err.status, err.message);
              }
              throw err;
            }
          });
          return;
        }

        if (method === 'POST' && sub === 'import-link') {
          await withJobOp(jobId, async (op) => {
            const body = await readJsonBody<Record<string, unknown>>(req, undefined, op.signal);
            const currentJob = requireLiveEditableJob(jobId, op);
            const resolved = deps.configStore.getResolved();
            const linkEnv = normalizePopostAuthEnv(deps.configStore.getEnv());
            const auth = detectPopostLinkAuth(linkEnv, resolved.tools.cliPath);
            if (!auth.connected) {
              throw new HttpError(409, '未检测到可选的 POPOST_API_KEY 或 popost auth 登录态，请拖入本地视频并粘贴参考文案。');
            }
            if (!auth.cliBuilt) {
              throw new HttpError(400, 'Popost CLI 尚未构建，请先在仓库根目录运行 npm run build:skill');
            }
            const urlCheck = extractAndValidateSocialUrl(typeof body.url === 'string' ? body.url : '');
            if (!urlCheck.ok) {
              throw new HttpError(400, urlCheck.error);
            }
            if (body.confirm !== true) {
              throw new HttpError(400, '解析社媒链接可能消耗 popost.ai 积分，请先查询价格并显式确认（confirm: true）。');
            }
            if (
              typeof body.maxCredits !== 'number' ||
              !Number.isSafeInteger(body.maxCredits) ||
              body.maxCredits < 0
            ) {
              throw new HttpError(400, '请提供有效的非负整数积分上限（maxCredits）。');
            }
            const note = validateOptionalBoundedString(body.note, 'note', 500);
            const parseOutRel = join('inputs', `link-import-${randomUUID().slice(0, 8)}`);
            const parseOutAbs = join(currentJob.workDir, parseOutRel);
            mkdirSync(parseOutAbs, { recursive: true });
            try {
              const cliArgs = [
                'link',
                'parse',
                urlCheck.url,
                '--out',
                parseOutAbs,
                '--confirm',
                '--max-credits',
                String(body.maxCredits),
                '--timeout',
                '120',
                ...(note ? [`--note=${note}`] : []),
              ];
              const cliRun = await runPopostLinkCli({
                cliPath: resolved.tools.cliPath,
                args: cliArgs,
                cwd: currentJob.workDir,
                env: linkEnv,
                ffmpegBin: resolved.tools.ffmpegBin,
                signal: op.signal,
                timeoutMs: LINK_PARSE_TIMEOUT_MS,
              });
              if (cliRun.aborted) throw new HttpError(409, '任务操作已取消');
              if (cliRun.timedOut) throw new HttpError(504, '链接解析超时，请稍后重试或改用本地视频导入。');
              const secrets = collectPopostLinkSecrets(linkEnv, currentJob.workDir);
              const parsed = parseLastJsonObject<Record<string, unknown>>(cliRun.stdout);
              if (cliRun.code !== 0 || parsed?.ok !== true) {
                const code = typeof parsed?.code === 'string' ? parsed.code : undefined;
                const rawErr =
                  (typeof parsed?.error === 'string' && parsed.error.trim()) ||
                  cliRun.stderr.trim() ||
                  '链接解析失败，请改用本地拖入视频与参考文案兜底。';
                const status = code === 'INSUFFICIENT_CREDITS' ? 402 : cliRun.code === 2 ? 400 : 502;
                sendJson(res, status, {
                  ok: false,
                  ...(code ? { code } : {}),
                  error: scrubLinkSecrets(rawErr, secrets).slice(0, 500),
                });
                return;
              }
              const post = parsed.post && typeof parsed.post === 'object' && !Array.isArray(parsed.post)
                ? (parsed.post as Record<string, unknown>)
                : {};
              const task = parsed.task && typeof parsed.task === 'object' && !Array.isArray(parsed.task)
                ? (parsed.task as Record<string, unknown>)
                : {};
              const platform = typeof post.platform === 'string' ? scrubLinkSecrets(post.platform, secrets).slice(0, 64) : 'unknown';
              const title = typeof post.title === 'string' ? scrubLinkSecrets(post.title, secrets).slice(0, MAX_TITLE_LEN) : '';
              const rawKind = typeof post.kind === 'string' ? post.kind : 'unknown';
              const kind: 'video' | 'image' | 'unknown' =
                rawKind === 'video' || rawKind === 'image' ? rawKind : 'unknown';
              const suggestedTopic = extractPostBundleTopic(parseOutAbs, MAX_TOPIC_LEN) ?? (title || undefined);
              const taskId = typeof task.id === 'string' ? task.id.slice(0, 128) : undefined;
              const chargedCredits =
                typeof task.chargedCredits === 'number' && Number.isFinite(task.chargedCredits)
                  ? task.chargedCredits
                  : null;
              const videoFile = resolveParsedVideoFile(currentJob.workDir, parseOutAbs, parsed.video, maxUploadBytes);
              if (!videoFile) {
                const videoMissing =
                  parsed.videoMissing && typeof parsed.videoMissing === 'object' && !Array.isArray(parsed.videoMissing)
                    ? (parsed.videoMissing as Record<string, unknown>)
                    : null;
                const missingCode = typeof videoMissing?.code === 'string' ? videoMissing.code : '';
                const warning = missingCode
                  ? `已解析帖子文案，但未能取回原视频（${missingCode}）；请拖入本地视频配合参考文案继续拆解。`
                  : '该链接未包含可导入的视频文件（仅封面或图文）；请拖入本地视频配合参考文案继续拆解。';
                sendJson(res, 200, {
                  ok: true,
                  sourceUrl: urlCheck.url,
                  platform,
                  title,
                  kind,
                  hasVideo: false,
                  durationSec: null,
                  ...(suggestedTopic ? { suggestedTopic: scrubLinkSecrets(suggestedTopic, secrets) } : {}),
                  warning,
                  ...(taskId ? { taskId } : {}),
                  ...(chargedCredits !== null ? { chargedCredits } : {}),
                });
                return;
              }
              const latestLive = requireLiveEditableJob(jobId, op);
              const relPath = `inputs/ref_video${videoFile.ext}`;
              const destAbs = resolveInside(latestLive.workDir, relPath);
              if (!destAbs) throw new HttpError(500, '目标视频路径不合法。');
              const prevAsset = deps.db.getAssetByRole(jobId, 'ref_video');
              const tmpDestAbs = `${destAbs}.${randomUUID().slice(0, 8)}.tmp`;
              const backupDestAbs = `${destAbs}.${randomUUID().slice(0, 8)}.bak`;
              let swapped = false;
              let hadExistingDest = false;
              try {
                copyFileSync(videoFile.absPath, tmpDestAbs);
                const durationSec = await validateVideoUpload(tmpDestAbs, resolved.tools, op.signal);
                if (op.signal.aborted) {
                  throw new HttpError(409, '任务操作已取消');
                }
                await deps.studioPool.closeJobAndWait(jobId);
                if (op.signal.aborted) {
                  throw new HttpError(409, '任务操作已取消');
                }
                const afterClose = requireLiveEditableJob(jobId, op);
                if (existsSync(destAbs)) {
                  renameSync(destAbs, backupDestAbs);
                  hadExistingDest = true;
                }
                renameSync(tmpDestAbs, destAbs);
                swapped = true;
                const asset = deps.db.upsertAsset({
                  id: randomUUID(),
                  jobId,
                  role: 'ref_video',
                  filename: `link-${platform}${videoFile.ext}`,
                  relPath,
                  mime: SAFE_JOB_FILE_MIME_MAP[videoFile.ext] || 'video/mp4',
                  sizeBytes: videoFile.sizeBytes,
                });
                if (hadExistingDest) safeRmPath(backupDestAbs);
                if (prevAsset && prevAsset.relPath !== relPath) {
                  safeRmPath(resolveInside(afterClose.workDir, prevAsset.relPath));
                }
                for (const otherExt of ALLOWED_UPLOAD_EXTS.ref_video) {
                  if (otherExt !== videoFile.ext) {
                    const otherAbs = resolveInside(afterClose.workDir, `inputs/ref_video${otherExt}`);
                    if (otherAbs && otherAbs !== destAbs) safeRmPath(otherAbs);
                  }
                }
                invalidateJobArtifacts(afterClose, 'ref_video', deps.db);
                const limit = afterClose.anchorStrategy === 'source_edit' ? MAX_SINGLE_CLIP_SEC : 10.7;
                const end = durationSec === null ? 10.7 : Math.max(0.1, Math.floor(Math.min(durationSec, limit) * 10) / 10);
                const topicPatch =
                  !afterClose.topic.trim() && suggestedTopic
                    ? { topic: scrubLinkSecrets(suggestedTopic, secrets).slice(0, MAX_TOPIC_LEN) }
                    : {};
                deps.db.updateJob(jobId, {
                  refVideoDurationSec: durationSec,
                  trimStartSec: 0,
                  trimEndSec: end,
                  ...topicPatch,
                });
                const updated = deps.db.getJob(jobId);
                if (!updated || deletingJobs.has(jobId)) {
                  sendJson(res, 404, { error: 'Job not found' });
                  return;
                }
                const enriched = enrichJobWithStudioState(updated, deps.db, () => deps.configStore.getResolved().defaults.image);
                deps.hub.emit(jobId, 'job', enriched);
                sendJson(res, 200, {
                  ok: true,
                  sourceUrl: urlCheck.url,
                  platform,
                  title,
                  kind,
                  hasVideo: true,
                  durationSec,
                  asset,
                  job: enriched,
                  ...(suggestedTopic ? { suggestedTopic: scrubLinkSecrets(suggestedTopic, secrets) } : {}),
                  ...(taskId ? { taskId } : {}),
                  ...(chargedCredits !== null ? { chargedCredits } : {}),
                });
              } catch (swapErr) {
                if (swapped && hadExistingDest && existsSync(backupDestAbs)) {
                  try {
                    renameSync(backupDestAbs, destAbs);
                  } catch {
                    // best-effort rollback
                  }
                } else if (hadExistingDest && !existsSync(destAbs) && existsSync(backupDestAbs)) {
                  try {
                    renameSync(backupDestAbs, destAbs);
                  } catch {
                    // best-effort rollback
                  }
                }
                safeRmPath(tmpDestAbs);
                safeRmPath(backupDestAbs);
                throw swapErr;
              }
            } finally {
              safeRmPath(parseOutAbs);
            }
          });
          return;
        }

        if ((method === 'GET' || method === 'HEAD') && sub.startsWith('files/')) {
          const segments = sub.slice('files/'.length).split('/').map(safeDecode);
          if (segments.some((seg) => !seg || seg.startsWith('.') || seg.includes('/') || seg.includes('\\'))) {
            sendJson(res, 403, { error: 'Invalid file path' });
            return;
          }
          const relPath = segments.join('/');
          const absPath = resolveInside(job.workDir, relPath);
          if (!absPath) {
            sendJson(res, 403, { error: 'Invalid file path' });
            return;
          }
          const rootReal = resolveCanonicalPath(resolve(job.workDir));
          const targetReal = resolveCanonicalPath(absPath);
          if (!rootReal || !targetReal || relative(rootReal, targetReal).split(sep).some((s) => s.startsWith('.'))) {
            sendJson(res, 403, { error: 'Invalid file path' });
            return;
          }
          const downloadName = url.searchParams.get('download') === '1' ? segments[segments.length - 1] : undefined;
          sendFileWithRange(req, res, absPath, { downloadName, sandboxed: true, headOnly: method === 'HEAD' });
          return;
        }
      }

      // Unknown /api/* routes always return JSON 404 instead of SPA index.html
      if (pathname === '/api' || pathname.startsWith('/api/')) {
        sendJson(res, 404, { error: `Not found: ${method} ${pathname}` });
        return;
      }

      // --- Static frontend files (production build) ---
      if ((method === 'GET' || method === 'HEAD') && deps.staticDir && existsSync(deps.staticDir)) {
        const cleanRel =
          pathname === '/'
            ? 'index.html'
            : pathname
                .replace(/^\/+/, '')
                .split('/')
                .map(safeDecode)
                .join('/');
        const candidate = resolveInside(deps.staticDir, cleanRel);
        if (candidate) {
          let isFile = false;
          try {
            isFile = statSync(candidate).isFile();
          } catch {
            isFile = false;
          }
          if (isFile) {
            const isImmutableAsset = pathname.startsWith('/assets/');
            sendFileWithRange(req, res, candidate, {
              sandboxed: false,
              headOnly: method === 'HEAD',
              cacheControl: isImmutableAsset ? 'public, max-age=31536000, immutable' : 'no-store',
            });
            return;
          }
        }
        const indexHtml = resolveInside(deps.staticDir, 'index.html');
        if (indexHtml) {
          sendFileWithRange(req, res, indexHtml, { sandboxed: false, headOnly: method === 'HEAD' });
          return;
        }
      }

      sendJson(res, 404, { error: `Not found: ${method} ${pathname}` });
    } catch (err) {
      if (res.headersSent) {
        if (!res.destroyed) res.destroy();
        return;
      }
      if (err instanceof HttpError && err.status === 413) {
        sendPayloadTooLarge(req, res, err.message);
        return;
      }
      const status =
        err instanceof HttpError
          ? err.status
          : err instanceof BudgetLimitError
            ? err.status
            : err instanceof ConfigValidationError || err instanceof RecipeValidationError
              ? err.status
              : err instanceof StudioPoolError
                ? err.status
                : 500;
      const message = err instanceof Error ? err.message : String(err);
      captureRedactionKey();
      let safeMessage = message;
      for (const key of keysForRedaction) {
        safeMessage = redactSecret(safeMessage, key);
      }
      if (keysForRedaction.size === 0) {
        safeMessage = redactSecret(safeMessage, '');
      }
      if (err instanceof BudgetLimitError) {
        sendJson(res, status, {
          error: safeMessage,
          code: err.code,
          details: err.details,
        });
        return;
      }
      sendJson(res, status, { error: safeMessage });
    }
  };
  return Object.assign(handler, { abortActiveOpsAndWait });
}
