import { EditTickets, type EditApproval } from './edit-contract.ts';
import { editHistory } from './edit-history.ts';
import { execFile } from 'node:child_process';
import { visionModels } from '../shared/director-models.ts';
import { defaultVideoModel, pickSupportedVideoResolution } from '../shared/portrait-model.ts';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import {
  copyFileSync,
  createReadStream,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isDeepStrictEqual } from 'node:util';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  MAX_REF_AUDIO_TEXT_LEN,
  MAX_PLANNED_CLIPS,
  MAX_TITLE_LEN,
  MAX_TOPIC_LEN,
  productionQuoteKey,
  selectionContext,
  EDIT_TARGETS,
  type EditBox,
  type EditTarget,
  sourceEditLayers,
  QUALITY_POLICY_VERSION,
  type AnchorStrategy,
  type AssetRole,
  type DraftCompanionItem,
  type DraftExportResult,
  type DraftExportTarget,
  type DraftTargetInfo,
  type JobModels,
  type JobPlan,
  type JobRecord,
  type JobResult,
  type ModelCapabilityMeta,
  type PlannedShot,
  type ScriptBeat,
  type VoiceMode,
} from '../shared/types.ts';
import { ConfigValidationError, type ConfigStore, type ConfigUpdatePatch, type ResolvedWorkbenchConfig } from './config.ts';
import type { UpdateJobPatch, WorkbenchDb } from './db.ts';
import type { JobEventHub } from './event-hub.ts';
import { parseLastJsonObject } from './child-output.ts';
import { countTtsChars, estimateProductionCost, listGroupedModels, redactSecret } from './maas-client.ts';
import { refreshCaptionInput } from './caption-update.ts';
import { effectiveSourceClipRel, resolveEditTargetAssets, validEditDuration, validHybridEditDuration } from './source-edit.ts';
import { buildHybridBillableUnits, buildHybridWindowPlan, isHybridWindowJob, resolveHybridShotSpans } from '../shared/hybrid-plan.ts';
import { buildHybridEstimateOptions } from './hybrid-window-orchestrator.ts';
import { deriveRecipeFromLegacyJob, hasStructuralRecipeChange, isPersonLayerKind, isSourceDub, requiresNarration, type ReplicationRecipe } from '../shared/recipe.ts';
import {
  assertLayerRefCapacity,
  attachUploadedLayerAsset,
  clearRecipeBoxes,
  detachDeletedAssetFromRecipe,
  MULTI_SLOT_UPLOAD_ROLES,
  RecipeValidationError,
  resolveUploadRelPath,
  syncLegacyFromRecipe,
  validateRecipeForJob,
} from './replacement-slots.ts';
import { editConflict } from './edit-intent.ts';
import { deriveJobFromOutput, JobRelayError } from './job-relay.ts';
import { selectedBox } from './instance-track.ts';
import {
  MAX_SINGLE_CLIP_SEC,
  MAX_TOTAL_DURATION_SEC,
  isHostShot,
  isActiveSecondaryShot,
  validateStoryboardConstraints,
} from './storyboard.ts';
import { artifactHash } from './quality.ts';
import { reviewStoredShots } from './fidelity.ts';
import { expireVisual, LAYOUT_CHANGED, layoutChanged, layoutStamp, visualStamp } from './vision.ts';
import {
  applyQualityDeliveryGate,
  defaultChildRunner,
  parseAnchorKeyFile,
  probeMediaDuration,
  readSafeMarkerFile,
  stripApiSecrets,
  type ChildRunner,
  type ReplicationPipeline,
} from './pipeline.ts';
import type { JobQueue } from './queue.ts';
import { StudioPoolError, type StudioProcessPool } from './studio-pool.ts';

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

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

type UploadRole = 'ref_video' | 'person_image' | 'ref_audio' | 'layer_ref_image' | 'broll_video' | 'bgm_audio';

const STATIC_MIME_MAP: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.m4v': 'video/x-m4v',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
};

/**
 * Safe MIME map for untrusted/user-supplied job files under /api/jobs/:id/files/*.
 * Explicitly excludes active content types (.svg, .html, .htm, .js, .mjs, .css, .xml)
 * so they are always downgraded to application/octet-stream + Content-Disposition: attachment.
 */
const SAFE_JOB_FILE_MIME_MAP: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.m4v': 'video/x-m4v',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
};

const ALLOWED_UPLOAD_EXTS: Record<UploadRole, ReadonlySet<string>> = {
  ref_video: new Set(['.mp4', '.mov', '.webm', '.mkv', '.m4v']),
  person_image: new Set(['.png', '.jpg', '.jpeg', '.webp']),
  ref_audio: new Set(['.wav', '.mp3', '.m4a', '.ogg', '.flac', '.aac']),
  layer_ref_image: new Set(['.png', '.jpg', '.jpeg', '.webp']),
  broll_video: new Set(['.mp4', '.mov', '.webm', '.mkv', '.m4v']),
  bgm_audio: new Set(['.wav', '.mp3', '.m4a', '.ogg', '.flac', '.aac']),
};

const DEFAULT_UPLOAD_EXT: Record<UploadRole, string> = {
  ref_video: '.mp4',
  person_image: '.png',
  ref_audio: '.wav',
  layer_ref_image: '.png',
  broll_video: '.mp4',
  bgm_audio: '.mp3',
};

const VALID_UPLOAD_ROLES = new Set<string>([
  'ref_video',
  'person_image',
  'ref_audio',
  'layer_ref_image',
  'broll_video',
  'bgm_audio',
]);

function isUploadRole(role: string | null): role is UploadRole {
  return role !== null && VALID_UPLOAD_ROLES.has(role);
}

const VALID_ANCHOR_STRATEGIES = new Set<string>(['faithful_bg', 'creative', 'raw_original', 'source_edit']);
const DEFAULT_MAX_UPLOAD_BYTES = 500 * 1024 * 1024;
const MAX_PREVIEW_TEXT_LEN = 1000;
const MAX_MODEL_NAME_LEN = 200;
const MAX_ANCHOR_PROMPT_LEN = 2000;
const MAX_SHOT_COUNT = 100;
const MAX_PLAN_BEATS = 200;
const MAX_PLAN_SHOTS = MAX_PLANNED_CLIPS;
const MAX_BEAT_TEXT_LEN = 1000;
const MAX_BEAT_CAPACITY = 10_000;
const MAX_PLAN_META_STR_LEN = 128;
const MAX_ASPECT_LEN = 32;
const MAX_REWRITE_WARNING_LEN = 1000;
const MAX_CANVAS_DIM = 8192;
const MAX_PLAN_DURATION_SEC = 86_400;
const DEFAULT_JOB_TITLE = '新爆款视频复刻';
const PROBE_TIMEOUT_MS = 30_000;
const DRAFT_EXPORT_TIMEOUT_MS = 10 * 60_000;
const SAFE_JOB_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const DRAFT_REQUEST_ID_RE = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const VALID_DRAFT_TARGETS = new Set<string>(['jianying', 'capcut']);
const SAFE_DRAFT_AUDIO_EXTS = new Set(['.wav', '.mp3', '.m4a', '.ogg', '.flac', '.aac']);
const SAFE_LANGUAGE_RE = /^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/;
const STUDIO_SYNC_MTIME_SKEW_MS = 2000;
const MAX_STUDIO_SOURCE_BYTES = 16 * 1024 * 1024;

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

function parseOptionalLanguage(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') {
    throw new HttpError(400, 'language must be a string');
  }
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.toLowerCase() === 'other') return 'other';
  if (trimmed.length > 24 || !SAFE_LANGUAGE_RE.test(trimmed)) {
    throw new HttpError(400, 'language must be a valid BCP-47 tag (<= 24 chars, e.g. zh-CN, en)');
  }
  return trimmed;
}

function parsePaginationParam(raw: string | null, fallback: number, min: number, max: number): number {
  if (raw === null || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function formatMaxBytes(bytes: number): string {
  if (bytes >= 1024 * 1024 && bytes % (1024 * 1024) === 0) {
    return `${bytes / (1024 * 1024)} MB`;
  }
  if (bytes >= 1024 && bytes % 1024 === 0) {
    return `${bytes / 1024} KB`;
  }
  return `${bytes} bytes`;
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
  onFinished?: () => void,
): void {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...extraHeaders,
  });
  res.end(JSON.stringify(body), onFinished);
}

function sendPayloadTooLarge(req: IncomingMessage, res: ServerResponse, message: string): void {
  req.pause();
  sendJson(res, 413, { error: message }, { connection: 'close' }, () => {
    if (!req.destroyed) req.destroy();
  });
}

function parseContentLengthHeader(req: IncomingMessage): number | null {
  const raw = req.headers['content-length'];
  if (raw === undefined) return null;
  const str = Array.isArray(raw) ? raw[0] : raw;
  if (typeof str !== 'string' || !/^\d+$/.test(str.trim())) return null;
  const n = Number(str.trim());
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function isJsonContentType(req: IncomingMessage): boolean {
  const raw = req.headers['content-type'];
  if (typeof raw !== 'string') return false;
  return /^application\/json(?:\s*;|$)/i.test(raw.trim());
}

function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new HttpError(400, 'Malformed URI component');
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function readJsonBody<T>(
  req: IncomingMessage,
  maxBytes = 2 * 1024 * 1024,
  signal?: AbortSignal,
): Promise<T> {
  const makeAbortError = (): Error => {
    const err = new Error('Request cancelled');
    err.name = 'AbortError';
    return err;
  };
  if (signal?.aborted) {
    req.on('error', () => {});
    req.pause();
    req.destroy();
    throw makeAbortError();
  }
  const contentLength = parseContentLengthHeader(req);
  const hasTransferEncoding = req.headers['transfer-encoding'] !== undefined;
  const jsonCt = isJsonContentType(req);

  if (contentLength !== null && contentLength > maxBytes) {
    throw new HttpError(413, `Request body exceeds ${formatMaxBytes(maxBytes)} limit`);
  }
  if (((contentLength !== null && contentLength > 0) || hasTransferEncoding) && !jsonCt) {
    throw new HttpError(415, 'Content-Type must be application/json');
  }

  const chunks = await new Promise<Buffer[]>((resolveChunks, rejectChunks) => {
    const bufChunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const swallowLateError = () => {};
    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
      req.removeListener('close', onClose);
      // Keep a no-op error listener so late RSTs (e.g. after 413 pause or abort) cannot crash the process.
      req.on('error', swallowLateError);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectChunks(err);
    };

    const onAbort = () => {
      fail(makeAbortError());
      req.pause();
      req.destroy();
    };

    const onData = (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        req.pause();
        fail(new HttpError(413, `Request body exceeds ${formatMaxBytes(maxBytes)} limit`));
        return;
      }
      bufChunks.push(buf);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolveChunks(bufChunks);
    };

    const onError = (err: Error) => {
      fail(err);
    };

    const onClose = () => {
      if (!settled && !req.complete) {
        fail(signal?.aborted ? makeAbortError() : new HttpError(499, 'Request closed prematurely'));
      }
    };

    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('close', onClose);
  });

  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  if (total > 0 && !jsonCt) {
    throw new HttpError(415, 'Content-Type must be application/json');
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {} as T;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HttpError(400, 'Invalid JSON request body');
  }
  if (!isPlainObject(parsed)) {
    throw new HttpError(400, 'Request body must be a JSON object');
  }
  return parsed as T;
}

async function streamUploadToTempFile(
  req: IncomingMessage,
  targetPath: string,
  maxBytes = DEFAULT_MAX_UPLOAD_BYTES,
  signal?: AbortSignal,
): Promise<{ tmpPath: string; sizeBytes: number }> {
  mkdirSync(resolve(targetPath, '..'), { recursive: true });
  const tmpPath = `${targetPath}.upload-${randomUUID()}.tmp`;
  return await new Promise<{ tmpPath: string; sizeBytes: number }>((resolveDone, reject) => {
    const ws = createWriteStream(tmpPath, { flags: 'wx', mode: 0o600 });
    let total = 0;
    let settled = false;
    let finished = false;

    const removeTmp = () => {
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        // ignore
      }
    };

    const makeAbortError = () => {
      const err = new Error('Upload cancelled');
      err.name = 'AbortError';
      return err;
    };

    const onAbort = () => {
      cleanupAndReject(makeAbortError());
    };

    const cleanupListeners = () => {
      signal?.removeEventListener('abort', onAbort);
    };

    const cleanupAndReject = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      req.unpipe(ws);
      if (err instanceof HttpError && err.status === 413) {
        req.pause();
      } else {
        req.resume();
      }
      const finishCleanup = () => {
        removeTmp();
        reject(err);
      };
      if (ws.closed) {
        finishCleanup();
      } else {
        ws.once('close', finishCleanup);
        ws.destroy();
      }
    };

    if (signal?.aborted) {
      cleanupAndReject(makeAbortError());
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });

    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        cleanupAndReject(new HttpError(413, `Uploaded file exceeds ${formatMaxBytes(maxBytes)} limit`));
      }
    });
    req.on('aborted', () => cleanupAndReject(new HttpError(499, 'Upload aborted by client')));
    req.on('close', () => {
      if (!req.complete) cleanupAndReject(new HttpError(499, 'Upload closed prematurely'));
    });
    req.on('error', (err) => cleanupAndReject(err));
    ws.on('error', (err) => cleanupAndReject(err));
    ws.on('finish', () => {
      finished = true;
    });
    ws.on('close', () => {
      if (settled || !finished) return;
      settled = true;
      cleanupListeners();
      if (signal?.aborted) {
        removeTmp();
        reject(makeAbortError());
        return;
      }
      if (total === 0) {
        removeTmp();
        reject(new HttpError(400, '上传的文件为空（0 字节），请选择有效文件'));
        return;
      }
      resolveDone({ tmpPath, sizeBytes: total });
    });
    req.pipe(ws);
  });
}

function resolveCanonicalPath(targetPath: string): string | null {
  const abs = resolve(targetPath);
  const tail: string[] = [];
  let cur = abs;
  while (true) {
    try {
      lstatSync(cur);
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        return null;
      }
      const parent = dirname(cur);
      if (parent === cur) return null;
      tail.push(basename(cur));
      cur = parent;
    }
  }
  try {
    const realBase = realpathSync(cur);
    return tail.length > 0 ? join(realBase, ...tail.reverse()) : realBase;
  } catch {
    // Broken/dangling symlink or unreadable ancestor
    return null;
  }
}

function isRelInside(rel: string): boolean {
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.includes('..\\') && !isAbsolute(rel);
}

function resolveInside(rootDir: string, relPath: string): string | null {
  if (!relPath || relPath.includes('\0') || isAbsolute(relPath)) return null;
  const absRoot = resolve(rootDir);
  const absTarget = resolve(absRoot, relPath);
  if (!isRelInside(relative(absRoot, absTarget))) return null;

  const rootReal = resolveCanonicalPath(absRoot);
  const targetReal = resolveCanonicalPath(absTarget);
  if (!rootReal || !targetReal) return null;
  if (!isRelInside(relative(rootReal, targetReal))) return null;
  return absTarget;
}

function pipeFileStream(res: ServerResponse, absPath: string, opts?: { start?: number; end?: number }): void {
  const stream = createReadStream(absPath, opts);
  stream.on('error', () => {
    if (!res.headersSent) {
      sendJson(res, 500, { error: 'Failed to read file stream' });
    } else if (!res.destroyed) {
      res.destroy();
    }
  });
  res.on('close', () => {
    if (!stream.destroyed) stream.destroy();
  });
  stream.pipe(res);
}

function sendFileWithRange(
  req: IncomingMessage,
  res: ServerResponse,
  absPath: string,
  options: { downloadName?: string; sandboxed?: boolean; headOnly?: boolean; cacheControl?: string } = {},
): void {
  let stat;
  try {
    stat = statSync(absPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT' || (err as NodeJS.ErrnoException)?.code === 'ENOTDIR') {
      sendJson(res, 404, { error: 'File not found' });
      return;
    }
    throw err;
  }
  if (!stat.isFile()) {
    sendJson(res, 404, { error: 'Not a file' });
    return;
  }
  const headOnly = Boolean(options.headOnly);
  const ext = extname(absPath).toLowerCase();
  const sandboxed = Boolean(options.sandboxed);
  const mappedMime = sandboxed ? SAFE_JOB_FILE_MIME_MAP[ext] : STATIC_MIME_MAP[ext];
  const mime = mappedMime || 'application/octet-stream';
  const baseHeaders: Record<string, string | number> = {
    'content-type': mime,
    'accept-ranges': 'bytes',
    'cache-control': options.cacheControl ?? 'no-store',
    'x-content-type-options': 'nosniff',
  };
  if (sandboxed) {
    baseHeaders['content-security-policy'] = "default-src 'none'; sandbox";
  } else {
    baseHeaders['x-frame-options'] = 'DENY';
    if (ext === '.html') {
      baseHeaders['content-security-policy'] = "frame-ancestors 'none'";
    }
  }
  const forcedAttachmentName = sandboxed && !mappedMime ? absPath.split(/[/\\]/).pop() || 'file.bin' : undefined;
  const effectiveDownloadName = options.downloadName || forcedAttachmentName;
  if (effectiveDownloadName) {
    const asciiName = effectiveDownloadName.replace(/[^a-zA-Z0-9._-]/g, '_');
    const utf8Name = encodeURIComponent(effectiveDownloadName).replace(
      /['()*]/g,
      (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
    );
    baseHeaders['content-disposition'] = `attachment; filename="${asciiName}"; filename*=UTF-8''${utf8Name}`;
  }

  const range = req.headers.range;
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (m && (m[1] || m[2])) {
      let start: number;
      let end: number;
      if (!m[1] && m[2]) {
        // Suffix range: bytes=-N (last N bytes)
        const suffixLen = Number(m[2]);
        if (!Number.isFinite(suffixLen) || suffixLen <= 0 || stat.size === 0) {
          res.writeHead(416, { 'content-range': `bytes */${stat.size}` }).end();
          return;
        }
        start = Math.max(0, stat.size - suffixLen);
        end = stat.size - 1;
      } else {
        start = Number(m[1]);
        end = m[2] ? Math.min(Number(m[2]), stat.size - 1) : stat.size - 1;
      }
      if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= stat.size) {
        res.writeHead(416, { 'content-range': `bytes */${stat.size}` }).end();
        return;
      }
      res.writeHead(206, {
        ...baseHeaders,
        'content-range': `bytes ${start}-${end}/${stat.size}`,
        'content-length': end - start + 1,
      });
      if (headOnly) {
        res.end();
        return;
      }
      pipeFileStream(res, absPath, { start, end });
      return;
    }
  }

  res.writeHead(200, { ...baseHeaders, 'content-length': stat.size });
  if (headOnly) {
    res.end();
    return;
  }
  pipeFileStream(res, absPath);
}

function sanitizeFilename(name: string, fallback: string): string {
  const cleaned = name.replace(/[^a-zA-Z0-9._\u4e00-\u9fff-]/g, '_');
  if (!cleaned) return fallback;
  if (cleaned.length <= 120) return cleaned;
  const ext = extname(cleaned);
  if (ext && ext.length < 120) {
    return `${cleaned.slice(0, 120 - ext.length)}${ext}`;
  }
  return cleaned.slice(0, 120);
}

function resolveUploadExtension(role: UploadRole, rawFilenameParam: string | null): { safeName: string; ext: string } {
  const defaultExt = DEFAULT_UPLOAD_EXT[role];
  const trimmed = rawFilenameParam?.trim() ?? '';
  if (!trimmed) {
    return { safeName: `${role}${defaultExt}`, ext: defaultExt };
  }
  // Extract and validate extension BEFORE truncating stem to 120 chars
  const cleanedFull = trimmed.replace(/[^a-zA-Z0-9._\u4e00-\u9fff-]/g, '_');
  let rawExt = extname(cleanedFull).toLowerCase();
  // Catch dotfile-style extension tricks like ".svg" or ".html" where path.extname returns ""
  if (!rawExt && /^\.[a-z0-9]+$/i.test(cleanedFull)) {
    rawExt = cleanedFull.toLowerCase();
  }
  const safeName = sanitizeFilename(cleanedFull, `${role}${defaultExt}`);
  if (!rawExt) {
    return { safeName, ext: defaultExt };
  }
  if (!ALLOWED_UPLOAD_EXTS[role].has(rawExt)) {
    throw new HttpError(
      400,
      `不支持的上传文件格式 "${rawExt}"（${role} 仅允许 ${[...ALLOWED_UPLOAD_EXTS[role]].join(', ')}）`,
    );
  }
  return { safeName, ext: rawExt };
}

function safeRmPath(absPath: string | null): void {
  if (!absPath) return;
  try {
    rmSync(absPath, { recursive: true, force: true });
  } catch {
    // ignore cleanup errors
  }
}

function isRegularNonSymlinkFile(absPath: string | null): boolean {
  if (!absPath) return false;
  try {
    const st = lstatSync(absPath);
    return !st.isSymbolicLink() && st.isFile() && st.size > 0;
  } catch {
    return false;
  }
}

function writeFileAtomicNoSymlink(destAbs: string, content: string | Buffer): void {
  if (existsSync(destAbs) && lstatSync(destAbs).isSymbolicLink()) {
    throw new Error('refusing to overwrite symlink');
  }
  const tmpAbs = `${destAbs}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    writeFileSync(tmpAbs, content);
    renameSync(tmpAbs, destAbs);
  } catch (err) {
    safeRmPath(tmpAbs);
    throw err;
  }
}

function readReferencedProjectFiles(workDir: string): Set<string> {
  const out = new Set<string>();
  const videoJsonAbs = resolveInside(workDir, 'project/video.json');
  if (!videoJsonAbs || !isRegularNonSymlinkFile(videoJsonAbs)) return out;
  try {
    if (statSync(videoJsonAbs).size > MAX_STUDIO_SOURCE_BYTES) return out;
    const parsed = JSON.parse(readFileSync(videoJsonAbs, 'utf8')) as { materials?: Array<{ file?: unknown }> };
    for (const mat of parsed.materials ?? []) {
      if (typeof mat?.file === 'string' && mat.file.trim()) {
        out.add(mat.file.trim().replace(/\\/g, '/').replace(/^\.\//, ''));
      }
    }
  } catch {
    // ignore unreadable project manifest when only building companion hints
  }
  return out;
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

function invalidateAnchorArtifacts(job: JobRecord, db: WorkbenchDb): void {
  const anchorAsset = db.getAssetByRole(job.id, 'anchor_image');
  if (anchorAsset) {
    safeRmPath(resolveInside(job.workDir, anchorAsset.relPath));
  }
  for (const rel of [
    'inputs/host-anchor.png',
    'inputs/host-anchor.key',
    'inputs/host-anchor-prompt.txt',
    'project/assets/host-anchor.png',
    'project/assets/host-anchor.key',
  ]) {
    safeRmPath(resolveInside(job.workDir, rel));
  }
  const assetsDirAbs = resolveInside(job.workDir, 'project/assets');
  if (assetsDirAbs && existsSync(assetsDirAbs)) {
    try {
      for (const name of readdirSync(assetsDirAbs)) {
        if (/^host-anchor\.png\.[^/\\]+\.tmp(?:\.job\.json(?:\.lock)?)?$/i.test(name)) {
          safeRmPath(resolveInside(job.workDir, `project/assets/${name}`));
        }
      }
    } catch {
      // ignore cleanup errors
    }
  }
  db.deleteAssetsByRoles(job.id, ['anchor_image']);
}

function clearFinalDeliverables(
  job: JobRecord,
  db: WorkbenchDb,
  nextResult: JobResult,
  options: { removeVoiceTrack?: boolean; resetStatusStage?: 'anchor' | 'plan' } = {},
): { hadFinalArtifacts: boolean; statusReset: boolean } {
  const finalMp4Abs = resolveInside(job.workDir, 'project/out/final.mp4');
  const studioExportsAbs = resolveInside(job.workDir, 'project/.studio/exports');
  const outMp4Abs = resolveInside(job.workDir, 'project/out.mp4');
  const finalAsset = db.getAssetByRole(job.id, 'final_mp4');
  const voiceTrackAsset = options.removeVoiceTrack ? db.getAssetByRole(job.id, 'voice_track') : null;
  const hasFinalOnDisk =
    Boolean(finalMp4Abs && existsSync(finalMp4Abs)) ||
    Boolean(studioExportsAbs && existsSync(studioExportsAbs)) ||
    Boolean(outMp4Abs && existsSync(outMp4Abs));
  const hadFinalArtifacts =
    job.status === 'completed' || Boolean(finalAsset) || hasFinalOnDisk || Boolean(voiceTrackAsset);

  if (hadFinalArtifacts) {
    safeRmPath(finalMp4Abs);
    safeRmPath(studioExportsAbs);
    safeRmPath(outMp4Abs);
    const rolesToDelete: AssetRole[] = ['final_mp4'];
    if (voiceTrackAsset) {
      safeRmPath(resolveInside(job.workDir, voiceTrackAsset.relPath));
      rolesToDelete.push('voice_track');
    }
    db.deleteAssetsByRoles(job.id, rolesToDelete);
    delete nextResult.outputMp4Url;
    delete nextResult.quality;
    delete nextResult.reviewSheetUrl;
    delete nextResult.speechShare;
    delete nextResult.durationSec;
    delete nextResult.limitations;
    delete nextResult.studioExportAvailable;
    delete nextResult.studioModifiedAt;
    delete nextResult.renderedVoiceMode;
  }

  return {
    hadFinalArtifacts,
    statusReset: job.status === 'completed' && options.resetStatusStage !== undefined,
  };
}

export function invalidateJobArtifacts(job: JobRecord, role: UploadRole | 'trim', db: WorkbenchDb): void {
  const replacedEditTarget =
    (role === 'person_image' || role === 'layer_ref_image') && job.anchorStrategy === 'source_edit';
  if (role === 'ref_video' || role === 'trim' || replacedEditTarget) {
    if (replacedEditTarget) invalidateAnchorArtifacts(job, db);
    for (const rel of [
      'inputs/ref-clip.mp4',
      'inputs/ref-clip.mp4.model.mp4',
      'inputs/ref-clip.key',
      'inputs/ref-clip-clean.mp4',
      'inputs/ref-clip-clean.mp4.model.mp4',
      'inputs/ref-clip-clean.raw.mp4',
      'inputs/ref-clip-clean.key',
      'inputs/bgm.wav',
      'inputs/vocals.wav',
      'ref',
      'template',
      'generated',
      'project',
    ]) {
      safeRmPath(resolveInside(job.workDir, rel));
    }
    const anchorAsset = db.getAssetByRole(job.id, 'anchor_image');
    const clonedPreviewAsset = db.getAssetByRole(job.id, 'cloned_preview');
    const voiceTrackAsset = db.getAssetByRole(job.id, 'voice_track');
    const rolesToDelete: AssetRole[] = ['ref_clip', 'generated_clip', 'layer_edited_clip', 'final_mp4'];
    if (anchorAsset && anchorAsset.relPath.startsWith('project/')) {
      rolesToDelete.push('anchor_image');
      safeRmPath(resolveInside(job.workDir, 'inputs/host-anchor-prompt.txt'));
    }
    if (clonedPreviewAsset && clonedPreviewAsset.relPath.startsWith('project/')) {
      rolesToDelete.push('cloned_preview');
    }
    if (voiceTrackAsset && voiceTrackAsset.relPath.startsWith('project/')) {
      rolesToDelete.push('voice_track');
    }
    db.deleteAssetsByRoles(job.id, rolesToDelete);
    const latestRecipe = role === 'ref_video' ? (db.getJob(job.id)?.recipe ?? job.recipe) : undefined;
    db.updateJob(job.id, {
      plan: null,
      estimate: null,
      result: null,
      errorMessage: null,
      ...(role === 'ref_video'
        ? {
            refVideoDurationSec: null,
            trimStartSec: 0,
            trimEndSec: 10.7,
            editBox: null,
            ...(latestRecipe ? { recipe: clearRecipeBoxes(latestRecipe, { clearShotPolicies: true }) } : {}),
          }
        : {}),
      status: 'draft',
      stage: 'upload',
    });
    return;
  }

  if (role === 'person_image') {
    invalidateAnchorArtifacts(job, db);
    const latest = db.getJob(job.id);
    if (latest) {
      const nextResult: JobResult = latest.result ? { ...latest.result } : {};
      delete nextResult.anchorImageUrl;
      delete nextResult.anchorPromptStale;
      const patch: UpdateJobPatch = {};
      const { hadFinalArtifacts, statusReset } = clearFinalDeliverables(latest, db, nextResult, {
        resetStatusStage: 'anchor',
      });
      if (statusReset) {
        patch.status = latest.plan ? 'awaiting_confirm' : 'draft';
        patch.stage = latest.plan ? 'anchor' : 'upload';
        patch.errorMessage = null;
      }
      if (latest.result || hadFinalArtifacts || patch.status !== undefined) {
        patch.result = Object.keys(nextResult).length > 0 ? nextResult : null;
        db.updateJob(job.id, patch);
      }
    }
    return;
  }

  if (role === 'ref_audio') {
    const previewAsset = db.getAssetByRole(job.id, 'cloned_preview');
    if (previewAsset) {
      safeRmPath(resolveInside(job.workDir, previewAsset.relPath));
    }
    for (const rel of ['inputs/cloned-preview.wav', 'inputs/cloned-preview.key', 'inputs/cloned-preview.txt']) {
      safeRmPath(resolveInside(job.workDir, rel));
    }
    const inputsDir = resolveInside(job.workDir, 'inputs');
    if (inputsDir) {
      try {
        for (const entry of readdirSync(inputsDir, { withFileTypes: true })) {
          if (entry.name.startsWith('cloned-preview-')) {
            // Direct child path avoids following a planted symlink target outside workDir.
            safeRmPath(join(inputsDir, entry.name));
          }
        }
      } catch {
        // ignore missing or unreadable inputs dir
      }
    }
    db.deleteAssetsByRoles(job.id, ['cloned_preview']);
    const latest = db.getJob(job.id);
    if (latest) {
      const nextResult: JobResult = latest.result ? { ...latest.result } : {};
      delete nextResult.clonedWavUrl;
      delete nextResult.previewWavUrl;
      const patch: UpdateJobPatch = {};
      const { hadFinalArtifacts, statusReset } = clearFinalDeliverables(latest, db, nextResult, {
        removeVoiceTrack: true,
        resetStatusStage: 'plan',
      });
      if (statusReset) {
        patch.status = latest.plan ? 'awaiting_confirm' : 'draft';
        patch.stage = latest.plan ? 'plan' : 'upload';
        patch.errorMessage = null;
      }
      if (latest.result || hadFinalArtifacts || patch.status !== undefined) {
        patch.result = Object.keys(nextResult).length > 0 ? nextResult : null;
        db.updateJob(job.id, patch);
      }
    }
  }
}

interface StudioExportCandidate {
  absPath: string;
  relPath: string;
  mtimeMs: number;
  sizeBytes: number;
}

function inspectCandidateExport(projectReal: string, absPath: string, relPath: string): StudioExportCandidate | null {
  try {
    const lst = lstatSync(absPath);
    if (lst.isSymbolicLink() || !lst.isFile()) return null;
    const real = realpathSync(absPath);
    if (!isRelInside(relative(projectReal, real))) return null;
    const st = statSync(real);
    if (!st.isFile() || st.size <= 0) return null;
    return { absPath: real, relPath, mtimeMs: st.mtimeMs, sizeBytes: st.size };
  } catch {
    return null;
  }
}

function findNewestStudioExport(projectDir: string): StudioExportCandidate | null {
  let projectReal: string;
  try {
    projectReal = realpathSync(projectDir);
  } catch {
    return null;
  }
  const candidates: StudioExportCandidate[] = [];
  const outMp4 = inspectCandidateExport(projectReal, join(projectDir, 'out.mp4'), 'project/out.mp4');
  if (outMp4) candidates.push(outMp4);

  const exportsDir = join(projectDir, '.studio', 'exports');
  try {
    const dirLst = lstatSync(exportsDir);
    if (!dirLst.isSymbolicLink() && dirLst.isDirectory()) {
      const exportsReal = realpathSync(exportsDir);
      if (isRelInside(relative(projectReal, exportsReal))) {
        for (const name of readdirSync(exportsReal)) {
          const lower = name.toLowerCase();
          if (!lower.endsWith('.mp4') || lower.endsWith('.partial.mp4')) continue;
          const candidate = inspectCandidateExport(
            projectReal,
            join(exportsReal, name),
            `project/.studio/exports/${name}`,
          );
          if (candidate) candidates.push(candidate);
        }
      }
    }
  } catch {
    // Missing or unreadable exports dir is normal
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates[0] ?? null;
}

// Studio renders a snapshot. A save during rendering can predate the resulting MP4.
function studioExportIsStale(projectDir: string, candidate: StudioExportCandidate): boolean {
  const videoPath = resolveInside(projectDir, 'video.json');
  if (!videoPath) return true;
  try {
    if (candidate.relPath.startsWith('project/.studio/exports/')) {
      const markerPath = resolveInside(projectDir, '.studio/last-export.json');
      if (!markerPath) return true;
      const marker = readSafeMarkerFile(markerPath);
      if (marker.exists) {
        if (marker.error) return true;
        const info = JSON.parse(marker.content);
        const file = typeof info?.file === 'string' ? resolve(projectDir, info.file) : null;
        const matchesExport = file === candidate.absPath || file === join(dirname(projectDir), candidate.relPath);
        if (matchesExport && typeof info.sourceHash === 'string') {
          const source = readSafeMarkerFile(videoPath, MAX_STUDIO_SOURCE_BYTES);
          if (!source.exists || source.error) return true;
          const hash = createHash('sha256').update(JSON.stringify(JSON.parse(source.content))).digest('hex');
          return hash !== info.sourceHash;
        }
      }
    }
    // Legacy exports have no snapshot metadata.
    return existsSync(videoPath) && statSync(videoPath).mtimeMs > candidate.mtimeMs;
  } catch {
    return true;
  }
}

function invalidateChangedOutput(job: JobRecord, db: WorkbenchDb): JobRecord {
  const stored = job.result?.quality;
  let report = stored && reviewStoredShots(stored);
  if (report && layoutChanged(job)) {
    report = expireVisual(report, LAYOUT_CHANGED);
  } else if (report?.visualStamp && report.visualStamp !== visualStamp(job.assets ? job : { ...job, assets: db.listAssets(job.id) })) {
    report = expireVisual(report);
  }
  if (report !== stored) job = { ...job, result: { ...job.result, quality: report } };
  // Before versioning, an interrupted review could leave only a reason and no verdict.
  const pending = report?.status === 'needs_review' && !report.canApprove && !report.manual &&
    !report.artifactHash && report.composite === undefined && !report.shots?.length;
  if (report && !pending && report.policyVersion !== QUALITY_POLICY_VERSION) {
    job = { ...job, result: { ...job.result, quality: {
      ...report, status: report.status === 'needs_iteration' ? 'needs_iteration' : 'needs_review',
      shots: report.shots?.map(s => s.status === 'accepted' ? { ...s, status: 'needs_review' } : s),
      issues: report.issues.map(issue => ({ ...issue, repairs: undefined })),
      manual: false, canApprove: false, reasons: ['逐镜验收标准已升级，请重新质检后再确认。'],
    } } };
  }
  if (!report?.fileStamp) return job;
  try {
    const path = resolveInside(job.workDir, 'project/out/final.mp4');
    const st = path && statSync(path);
    if (st && st.isFile() && [st.size, st.mtimeMs, st.ctimeMs].join('/') === report.fileStamp) return job;
  } catch {
    // No readable file to vouch for the old verdict.
  }
  const result = { ...job.result };
  delete result.quality;
  delete result.reviewSheetUrl;
  delete result.speechShare;
  delete result.durationSec;
  delete result.limitations;
  return { ...job, result };
}

function enrichJobWithStudioState(
  job: JobRecord,
  db: WorkbenchDb,
  getDefaultImageModel?: () => string,
): JobRecord {
  job = invalidateChangedOutput(job, db);
  try {
    const projectDir = resolveInside(job.workDir, 'project');
    if (!projectDir) return job;

    const finalAbs = join(projectDir, 'out', 'final.mp4');
    let finalMtimeMs = 0;
    let hasFinalFile = false;
    try {
      const st = statSync(finalAbs);
      if (st.isFile() && st.size > 0) {
        finalMtimeMs = st.mtimeMs;
        hasFinalFile = true;
      }
    } catch {
      // final.mp4 not rendered yet
    }

    const finalAsset = db.getAssetByRole(job.id, 'final_mp4');
    const finalAssetMs = finalAsset ? Date.parse(finalAsset.createdAt) || 0 : 0;
    // Recording the asset can happen after a new Studio save. Use the actual file when present.
    const baselineMs = hasFinalFile ? finalMtimeMs : finalAssetMs;

    let studioModifiedAt: string | undefined;
    if (baselineMs > 0) {
      try {
        const vjStat = statSync(join(projectDir, 'video.json'));
        if (vjStat.isFile() && vjStat.mtimeMs > baselineMs) {
          studioModifiedAt = new Date(vjStat.mtimeMs).toISOString();
        }
      } catch {
        // ignore missing video.json
      }
    }

    const newestExport = baselineMs > 0 ? findNewestStudioExport(projectDir) : null;
    const studioExportAvailable = Boolean(
      newestExport && newestExport.mtimeMs > baselineMs + STUDIO_SYNC_MTIME_SKEW_MS &&
        !studioExportIsStale(projectDir, newestExport),
    );

    let anchorPromptStale = false;
    const planAnchorPrompt = typeof job.plan?.anchorPrompt === 'string' ? job.plan.anchorPrompt.trim() : '';
    if (job.anchorStrategy !== 'raw_original' && job.anchorStrategy !== 'source_edit' && job.plan) {
      const hostAnchorAbs = resolveInside(job.workDir, 'project/assets/host-anchor.png');
      const promptFileAbs = resolveInside(job.workDir, 'inputs/host-anchor-prompt.txt');
      const hasAnchor = Boolean(db.getAssetByRole(job.id, 'anchor_image')) || Boolean(hostAnchorAbs && existsSync(hostAnchorAbs));
      if (hasAnchor) {
        if (!promptFileAbs) {
          anchorPromptStale = true;
        } else {
          const promptMarker = readSafeMarkerFile(promptFileAbs);
          if (!promptMarker.exists || promptMarker.error || promptMarker.content.trim() !== planAnchorPrompt) {
            anchorPromptStale = true;
          }
        }
        if (!anchorPromptStale) {
          const anchorKeyAbs = resolveInside(job.workDir, 'inputs/host-anchor.key');
          if (anchorKeyAbs) {
            const keyMarker = readSafeMarkerFile(anchorKeyAbs);
            if (keyMarker.exists) {
              if (keyMarker.error) {
                anchorPromptStale = true;
              } else {
                const keyMeta = parseAnchorKeyFile(keyMarker.content);
                if (!keyMeta) {
                  anchorPromptStale = true;
                } else if (keyMeta.strategy && keyMeta.strategy !== job.anchorStrategy) {
                  anchorPromptStale = true;
                } else if (keyMeta.aspect && job.plan.aspect && keyMeta.aspect !== job.plan.aspect) {
                  anchorPromptStale = true;
                } else if (keyMeta.imageModel) {
                  let effectiveImageModel = job.models.image;
                  if (!effectiveImageModel && getDefaultImageModel) {
                    try {
                      effectiveImageModel = getDefaultImageModel();
                    } catch {
                      effectiveImageModel = '';
                    }
                  }
                  if (effectiveImageModel && keyMeta.imageModel !== effectiveImageModel) {
                    anchorPromptStale = true;
                  }
                }
              }
            }
          }
        }
      }
    }

    if (!job.result && !studioModifiedAt && !studioExportAvailable && !anchorPromptStale) {
      return job;
    }

    const nextResult: JobResult = { ...(job.result ?? {}) };
    if (studioModifiedAt) {
      nextResult.studioModifiedAt = studioModifiedAt;
    } else {
      delete nextResult.studioModifiedAt;
    }
    if (studioExportAvailable || job.result?.studioExportAvailable !== undefined) {
      nextResult.studioExportAvailable = studioExportAvailable;
    }
    if (anchorPromptStale) {
      nextResult.anchorPromptStale = true;
    } else {
      delete nextResult.anchorPromptStale;
    }
    return { ...job, result: nextResult };
  } catch {
    return job;
  }
}

function parseEditTarget(value: unknown, editing: boolean): EditTarget {
  if (value === undefined) return 'auto';
  if (!editing || !EDIT_TARGETS.includes(value as EditTarget)) throw new HttpError(400, '请在原视频编辑模式选择有效的替换对象。');
  return value as EditTarget;
}

function validateEditSettings(
  voice: VoiceMode,
  duration?: number,
  recipe?: ReplicationRecipe | null,
  options?: { allowHybridDuration?: boolean },
): void {
  const allowVoiceReplace = Boolean(recipe && recipe.audioMix.mode !== 'keep_original');
  if (voice !== 'native_host' && !allowVoiceReplace) throw new HttpError(400, '原视频编辑不支持克隆旁白。');
  if (duration !== undefined) {
    const ok = options?.allowHybridDuration ? validHybridEditDuration(duration) : validEditDuration(duration);
    if (!ok) {
      throw new HttpError(400, options?.allowHybridDuration ? '原视频编辑需要裁切为 4–60 秒。' : '原视频编辑需要裁切为 4–15 秒。');
    }
  }
}

function hasEditInput(job: JobRecord, role: 'ref_video' | 'ref_clip' | 'person_image'): boolean {
  const fileExistsNonEmpty = (asset?: { relPath: string }) => {
    const path = asset && resolveInside(job.workDir, asset.relPath);
    const stat = path && lstatSync(path, { throwIfNoEntry: false });
    return Boolean(stat && stat.isFile() && stat.size > 0);
  };
  if (role === 'person_image') {
    const targets = resolveEditTargetAssets(job);
    if (targets.length === 0 || !targets.every(fileExistsNonEmpty)) return false;
    if (job.recipe && job.recipe.layers.length > 1) {
      const byId = new Map((job.assets ?? []).map((a) => [a.id, a]));
      for (const layer of job.recipe.layers) {
        const hasLayerFile = layer.refAssetIds.some((id) => fileExistsNonEmpty(byId.get(id)));
        if (!hasLayerFile) return false;
      }
    }
    return true;
  }
  const asset = job.assets?.find(a => a.role === role);
  return fileExistsNonEmpty(asset);
}

function validateSourceEditPlan(raw: unknown, saved: JobPlan | null, recipe?: ReplicationRecipe | null): JobPlan {
  const allowVoiceReplace = Boolean(recipe && recipe.audioMix.mode !== 'keep_original');
  const shot = saved?.shots[0];
  if (!saved?.planVersion || !saved.editInputKey || !/^[a-f0-9]{64}$/.test(saved.editInputKey) ||
      saved.referenceShots || saved.hasSplitScreen || (!allowVoiceReplace && saved.beats.length) || saved.shots.length !== 1 ||
      shot?.id !== 'source-edit' || shot.kind !== 'host_talk' || shot.seconds !== Math.ceil(saved.referenceDurationSec)) {
    throw new HttpError(409, '请先重新分析原视频和目标图。');
  }
  if (!isPlainObject(raw) || !Array.isArray(raw.shots) || !isPlainObject(raw.shots[0])) {
    throw new HttpError(400, '请提供完整的原视频编辑计划。');
  }
  const prompt = raw.shots[0].prompt;
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > MAX_ANCHOR_PROMPT_LEN) {
    throw new HttpError(400, `请输入 1–${MAX_ANCHOR_PROMPT_LEN} 字的原视频编辑指令。`);
  }
  if (saved.layerStrategyResolved === 'layered_mux' && prompt !== shot.prompt) {
    throw new HttpError(409, '独立分层合成使用各图层的替换说明，请返回步骤①修改后重新分析。');
  }
  // Only the prompt comes from the client. The input binding and measured timeline belong to the analysis.
  const updated = { ...saved, shots: [{ ...shot, prompt }] };
  if (!isDeepStrictEqual({ editInputKey: saved.editInputKey, ...raw }, updated)) {
    throw new HttpError(409, '原视频编辑只允许修改编辑指令，请刷新后重新核对。');
  }
  if (prompt !== shot.prompt) updated.planVersion = randomUUID();
  return updated;
}

function validateJobPlan(raw: unknown, fallbackPlan?: JobPlan | null): JobPlan {
  if (!isPlainObject(raw)) {
    throw new HttpError(400, 'plan must be a JSON object');
  }
  if (typeof raw.anchorPrompt !== 'string') {
    throw new HttpError(400, 'plan.anchorPrompt must be a string');
  }
  if (raw.anchorPrompt.length > MAX_ANCHOR_PROMPT_LEN) {
    throw new HttpError(400, `plan.anchorPrompt exceeds maximum length of ${MAX_ANCHOR_PROMPT_LEN} characters`);
  }
  if (!Array.isArray(raw.beats)) {
    throw new HttpError(400, 'plan.beats must be an array');
  }
  if (raw.beats.length > MAX_PLAN_BEATS) {
    throw new HttpError(400, `plan.beats exceeds maximum count of ${MAX_PLAN_BEATS}`);
  }
  if (!Array.isArray(raw.shots)) {
    throw new HttpError(400, 'plan.shots must be an array');
  }
  if (raw.editInputKey !== undefined) {
    throw new HttpError(409, '已切换到普通复刻，请重新分析。');
  }
  if (raw.shots.length > MAX_PLAN_SHOTS) {
    throw new HttpError(400, `plan.shots exceeds maximum count of ${MAX_PLAN_SHOTS}`);
  }

  let prevBeatIndex = -1;
  const beats: ScriptBeat[] = raw.beats.map((item, idx) => {
    if (!isPlainObject(item)) {
      throw new HttpError(400, `plan.beats[${idx}] must be an object`);
    }
    if (typeof item.index !== 'number' || !Number.isSafeInteger(item.index) || item.index < 0) {
      throw new HttpError(400, `plan.beats[${idx}].index must be a non-negative safe integer`);
    }
    if (idx > 0 && item.index <= prevBeatIndex) {
      throw new HttpError(400, `plan.beats[${idx}].index must be unique and strictly increasing`);
    }
    prevBeatIndex = item.index;
    if (typeof item.startSec !== 'number' || !Number.isFinite(item.startSec) || item.startSec < 0) {
      throw new HttpError(400, `plan.beats[${idx}].startSec must be a non-negative finite number`);
    }
    if (typeof item.endSec !== 'number' || !Number.isFinite(item.endSec) || item.endSec < item.startSec) {
      throw new HttpError(400, `plan.beats[${idx}].endSec must be a finite number >= startSec`);
    }
    if (typeof item.originalText !== 'string') {
      throw new HttpError(400, `plan.beats[${idx}].originalText must be a string`);
    }
    if (typeof item.newText !== 'string') {
      throw new HttpError(400, `plan.beats[${idx}].newText must be a string`);
    }
    if (item.originalText.length > MAX_BEAT_TEXT_LEN || item.newText.length > MAX_BEAT_TEXT_LEN) {
      throw new HttpError(400, `plan.beats[${idx}] text exceeds maximum length of ${MAX_BEAT_TEXT_LEN} characters`);
    }
    const beat: ScriptBeat & Record<string, unknown> = {
      index: item.index,
      startSec: item.startSec,
      endSec: item.endSec,
      originalText: item.originalText,
      newText: item.newText,
    };
    if (typeof item.shown === 'boolean') {
      beat.shown = item.shown;
    }
    if (typeof item.speech === 'string') {
      if (item.speech.length > MAX_BEAT_TEXT_LEN) {
        throw new HttpError(400, `plan.beats[${idx}].speech exceeds maximum length of ${MAX_BEAT_TEXT_LEN} characters`);
      }
      beat.speech = item.speech;
    }
    for (const capKey of ['maxChars', 'maxCjk', 'maxLatin'] as const) {
      if (item[capKey] !== undefined) {
        const capVal = item[capKey];
        if (
          typeof capVal !== 'number' ||
          !Number.isSafeInteger(capVal) ||
          capVal <= 0 ||
          capVal > MAX_BEAT_CAPACITY
        ) {
          throw new HttpError(400, `plan.beats[${idx}].${capKey} must be an integer between 1 and ${MAX_BEAT_CAPACITY}`);
        }
        beat[capKey] = capVal;
      }
    }
    return beat;
  });

  const shots: PlannedShot[] = raw.shots.map((item, idx) => {
    if (!isPlainObject(item)) {
      throw new HttpError(400, `plan.shots[${idx}] must be an object`);
    }
    if (typeof item.id !== 'string' || !item.id.trim()) {
      throw new HttpError(400, `plan.shots[${idx}].id must be a non-empty string`);
    }
    const shotId = item.id.trim();
    if (shotId === 'source-edit') throw new HttpError(409, '已切换到普通复刻，请重新分析。');
    if (shotId.length > MAX_PLAN_META_STR_LEN) {
      throw new HttpError(400, `plan.shots[${idx}].id exceeds maximum length of ${MAX_PLAN_META_STR_LEN} characters`);
    }
    if (item.kind !== 'host_talk' && item.kind !== 'broll' && item.kind !== 'split_screen') {
      throw new HttpError(400, `plan.shots[${idx}].kind must be host_talk, broll, or split_screen`);
    }
    if (
      typeof item.seconds !== 'number' ||
      !Number.isFinite(item.seconds) ||
      item.seconds <= 0 ||
      item.seconds > MAX_SINGLE_CLIP_SEC
    ) {
      throw new HttpError(
        400,
        `plan.shots[${idx}].seconds must be a positive finite number <= ${MAX_SINGLE_CLIP_SEC}`,
      );
    }
    if (typeof item.aspect !== 'string' || !item.aspect.trim()) {
      throw new HttpError(400, `plan.shots[${idx}].aspect must be a non-empty string`);
    }
    const shotAspect = item.aspect.trim();
    if (shotAspect.length > MAX_ASPECT_LEN) {
      throw new HttpError(400, `plan.shots[${idx}].aspect exceeds maximum length of ${MAX_ASPECT_LEN} characters`);
    }
    if (typeof item.prompt !== 'string') {
      throw new HttpError(400, `plan.shots[${idx}].prompt must be a string`);
    }
    if (item.prompt.length > MAX_ANCHOR_PROMPT_LEN) {
      throw new HttpError(
        400,
        `plan.shots[${idx}].prompt exceeds maximum length of ${MAX_ANCHOR_PROMPT_LEN} characters`,
      );
    }
    const shot: PlannedShot = {
      id: shotId,
      kind: item.kind,
      seconds: item.seconds,
      aspect: shotAspect,
      prompt: item.prompt,
    };
    if (item.splitStartSec !== undefined) {
      if (
        typeof item.splitStartSec !== 'number' ||
        !Number.isFinite(item.splitStartSec) ||
        item.splitStartSec < 0 ||
        item.splitStartSec > MAX_PLAN_DURATION_SEC
      ) {
        throw new HttpError(
          400,
          `plan.shots[${idx}].splitStartSec must be a finite number between 0 and ${MAX_PLAN_DURATION_SEC}`,
        );
      }
      shot.splitStartSec = item.splitStartSec;
    }
    if (item.splitEndSec !== undefined) {
      if (
        typeof item.splitEndSec !== 'number' ||
        !Number.isFinite(item.splitEndSec) ||
        item.splitEndSec <= 0 ||
        item.splitEndSec > MAX_PLAN_DURATION_SEC
      ) {
        throw new HttpError(
          400,
          `plan.shots[${idx}].splitEndSec must be a finite number in (0, ${MAX_PLAN_DURATION_SEC}]`,
        );
      }
      shot.splitEndSec = item.splitEndSec;
    }
    if (
      shot.splitStartSec !== undefined &&
      shot.splitEndSec !== undefined &&
      shot.splitEndSec <= shot.splitStartSec
    ) {
      throw new HttpError(400, `plan.shots[${idx}].splitEndSec must be > splitStartSec`);
    }
    if (item.mode !== undefined) {
      if (item.mode !== 'overlay' && item.mode !== 'split_screen' && item.mode !== 'cutaway') {
        throw new HttpError(400, `plan.shots[${idx}].mode must be overlay, split_screen, or cutaway`);
      }
      shot.mode = item.mode;
    }
    if (item.sourceClipId !== undefined) {
      if (typeof item.sourceClipId !== 'string' || item.sourceClipId.length > MAX_PLAN_META_STR_LEN) {
        throw new HttpError(400, `plan.shots[${idx}].sourceClipId must be a string <= ${MAX_PLAN_META_STR_LEN} characters`);
      }
      shot.sourceClipId = item.sourceClipId;
    }
    for (const idxKey of ['segmentIndex', 'beatStartIndex', 'beatEndIndex'] as const) {
      if (item[idxKey] !== undefined) {
        const val = item[idxKey];
        if (typeof val !== 'number' || !Number.isSafeInteger(val) || val < 0 || val > MAX_SHOT_COUNT * 10) {
          throw new HttpError(400, `plan.shots[${idx}].${idxKey} must be a non-negative integer`);
        }
        shot[idxKey] = val;
      }
    }
    for (const tKey of ['timelineStartSec', 'timelineEndSec'] as const) {
      if (item[tKey] !== undefined) {
        const val = item[tKey];
        if (typeof val !== 'number' || !Number.isFinite(val) || val < 0 || val > MAX_TOTAL_DURATION_SEC) {
          throw new HttpError(400, `plan.shots[${idx}].${tKey} must be a finite number between 0 and ${MAX_TOTAL_DURATION_SEC}`);
        }
        shot[tKey] = val;
      }
    }
    if (
      shot.timelineStartSec !== undefined &&
      shot.timelineEndSec !== undefined &&
      shot.timelineEndSec <= shot.timelineStartSec
    ) {
      throw new HttpError(400, `plan.shots[${idx}].timelineEndSec must be > timelineStartSec`);
    }
    if (
      shot.timelineStartSec !== undefined &&
      shot.timelineEndSec !== undefined &&
      shot.timelineEndSec - shot.timelineStartSec > MAX_SINGLE_CLIP_SEC + 0.5
    ) {
      throw new HttpError(400, `plan.shots[${idx}] timeline span must be <= ${MAX_SINGLE_CLIP_SEC + 0.5}s`);
    }
    if (
      shot.beatStartIndex !== undefined &&
      shot.beatEndIndex !== undefined &&
      shot.beatEndIndex < shot.beatStartIndex
    ) {
      throw new HttpError(400, `plan.shots[${idx}].beatEndIndex must be >= beatStartIndex`);
    }
    return shot;
  });

  if (
    raw.referenceDurationSec !== undefined &&
    (typeof raw.referenceDurationSec !== 'number' ||
      !Number.isFinite(raw.referenceDurationSec) ||
      raw.referenceDurationSec < 0 ||
      raw.referenceDurationSec > MAX_PLAN_DURATION_SEC)
  ) {
    throw new HttpError(400, `plan.referenceDurationSec must be a finite number between 0 and ${MAX_PLAN_DURATION_SEC}`);
  }
  if (
    raw.shotCount !== undefined &&
    (typeof raw.shotCount !== 'number' ||
      !Number.isSafeInteger(raw.shotCount) ||
      raw.shotCount < 1 ||
      raw.shotCount > MAX_SHOT_COUNT)
  ) {
    throw new HttpError(400, `plan.shotCount must be an integer between 1 and ${MAX_SHOT_COUNT}`);
  }
  if (raw.hasSplitScreen !== undefined && typeof raw.hasSplitScreen !== 'boolean') {
    throw new HttpError(400, 'plan.hasSplitScreen must be a boolean');
  }
  if (
    raw.splitStartSec !== undefined &&
    (typeof raw.splitStartSec !== 'number' ||
      !Number.isFinite(raw.splitStartSec) ||
      raw.splitStartSec < 0 ||
      raw.splitStartSec > MAX_PLAN_DURATION_SEC)
  ) {
    throw new HttpError(400, `plan.splitStartSec must be a finite number between 0 and ${MAX_PLAN_DURATION_SEC}`);
  }
  if (
    raw.splitEndSec !== undefined &&
    (typeof raw.splitEndSec !== 'number' ||
      !Number.isFinite(raw.splitEndSec) ||
      raw.splitEndSec <= 0 ||
      raw.splitEndSec > MAX_PLAN_DURATION_SEC)
  ) {
    throw new HttpError(400, `plan.splitEndSec must be a finite number in (0, ${MAX_PLAN_DURATION_SEC}]`);
  }
  if (
    typeof raw.splitStartSec === 'number' &&
    typeof raw.splitEndSec === 'number' &&
    raw.splitEndSec <= raw.splitStartSec
  ) {
    throw new HttpError(400, 'plan.splitEndSec must be > splitStartSec');
  }
  const planSplitStart = typeof raw.splitStartSec === 'number' ? raw.splitStartSec : undefined;
  const planSplitEnd = typeof raw.splitEndSec === 'number' ? raw.splitEndSec : undefined;
  for (let idx = 0; idx < shots.length; idx++) {
    const shot = shots[idx]!;
    if (shot.kind !== 'broll' && shot.kind !== 'split_screen') continue;
    const effectiveStart = shot.splitStartSec ?? planSplitStart;
    const effectiveEnd = shot.splitEndSec ?? planSplitEnd;
    if (effectiveStart !== undefined || effectiveEnd !== undefined) {
      const resolvedStart = effectiveStart ?? 1.5;
      const resolvedEnd = effectiveEnd ?? 5.2;
      if (resolvedEnd <= resolvedStart) {
        throw new HttpError(
          400,
          `plan.shots[${idx}] effective split window is invalid (splitEndSec ${resolvedEnd} must be > splitStartSec ${resolvedStart})`,
        );
      }
    }
  }
  for (const dimKey of ['canvasWidth', 'canvasHeight'] as const) {
    if (raw[dimKey] !== undefined) {
      const dim = raw[dimKey];
      if (typeof dim !== 'number' || !Number.isSafeInteger(dim) || dim < 2 || dim > MAX_CANVAS_DIM) {
        throw new HttpError(400, `plan.${dimKey} must be an integer between 2 and ${MAX_CANVAS_DIM}`);
      }
    }
  }
  if (raw.maxClipSec !== undefined) {
    const clipSec = raw.maxClipSec;
    if (typeof clipSec !== 'number' || !Number.isFinite(clipSec) || clipSec <= 0 || clipSec > MAX_SINGLE_CLIP_SEC) {
      throw new HttpError(400, `plan.maxClipSec must be a positive finite number <= ${MAX_SINGLE_CLIP_SEC}`);
    }
  }
  if (typeof raw.planVersion === 'string' && raw.planVersion.length > MAX_PLAN_META_STR_LEN) {
    throw new HttpError(400, `plan.planVersion exceeds maximum length of ${MAX_PLAN_META_STR_LEN} characters`);
  }
  if (typeof raw.aspect === 'string' && raw.aspect.length > MAX_ASPECT_LEN) {
    throw new HttpError(400, `plan.aspect exceeds maximum length of ${MAX_ASPECT_LEN} characters`);
  }
  if (typeof raw.rewriteWarning === 'string' && raw.rewriteWarning.length > MAX_REWRITE_WARNING_LEN) {
    throw new HttpError(400, `plan.rewriteWarning exceeds maximum length of ${MAX_REWRITE_WARNING_LEN} characters`);
  }
  let validatedDetectedLanguage: string | undefined;
  if (typeof raw.detectedLanguage === 'string') {
    const trimmedLang = raw.detectedLanguage.trim();
    const lowerLang = trimmedLang.toLowerCase();
    if (
      trimmedLang &&
      lowerLang !== 'unknown' &&
      lowerLang !== 'other' &&
      (trimmedLang.length > 24 || !SAFE_LANGUAGE_RE.test(trimmedLang))
    ) {
      throw new HttpError(
        400,
        'plan.detectedLanguage must be a valid BCP-47 tag (<= 24 chars), unknown, other, or empty',
      );
    }
    validatedDetectedLanguage = trimmedLang;
  }

  const plan: JobPlan & Record<string, unknown> = {
    referenceDurationSec:
      typeof raw.referenceDurationSec === 'number'
        ? raw.referenceDurationSec
        : fallbackPlan?.referenceDurationSec ?? 0,
    shotCount: typeof raw.shotCount === 'number' ? raw.shotCount : fallbackPlan?.shotCount ?? shots.length,
    hasSplitScreen:
      typeof raw.hasSplitScreen === 'boolean' ? raw.hasSplitScreen : fallbackPlan?.hasSplitScreen ?? false,
    anchorPrompt: raw.anchorPrompt,
    beats,
    shots,
  };

  if (typeof raw.splitStartSec === 'number') {
    plan.splitStartSec = raw.splitStartSec;
  }
  if (typeof raw.splitEndSec === 'number') {
    plan.splitEndSec = raw.splitEndSec;
  }
  // Preserve optional extended plan metadata fields (added by pipeline-eng)
  for (const strKey of ['planVersion', 'aspect', 'rewriteWarning'] as const) {
    if (typeof raw[strKey] === 'string') {
      plan[strKey] = raw[strKey];
    }
  }
  if (validatedDetectedLanguage !== undefined) {
    plan.detectedLanguage = validatedDetectedLanguage;
  }
  for (const boolKey of ['partialRewrite', 'captionShowAll'] as const) {
    if (typeof raw[boolKey] === 'boolean') {
      plan[boolKey] = raw[boolKey];
    }
  }
  for (const numKey of ['canvasWidth', 'canvasHeight', 'maxClipSec'] as const) {
    if (typeof raw[numKey] === 'number') {
      plan[numKey] = raw[numKey];
    }
  }

  // Persist the server's measured boundaries. A client can edit the prompts but cannot
  // opt an old plan into the higher request count or substitute a different timeline.
  if (!fallbackPlan && (plan.planVersion || raw.referenceShots !== undefined)) {
    throw new HttpError(409, '原计划已失效，请重新分析。');
  }
  if (fallbackPlan?.referenceShots) {
    if (plan.planVersion !== fallbackPlan.planVersion || plan.shotCount !== fallbackPlan.shotCount ||
        plan.referenceDurationSec !== fallbackPlan.referenceDurationSec) {
      throw new HttpError(409, '逐镜计划版本或时间轴已变化，请刷新后再核对。');
    }
    plan.referenceShots = fallbackPlan.referenceShots;
  }
  if (fallbackPlan?.mappingWarning) plan.mappingWarning = fallbackPlan.mappingWarning;
  if (fallbackPlan?.measuredSingleShot) plan.measuredSingleShot = true;
  const constraintCheck = validateStoryboardConstraints(plan);
  if (!constraintCheck.ok) {
    throw new HttpError(400, constraintCheck.error);
  }

  return plan;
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

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const ALLOWED_FETCH_SITES = new Set(['same-origin', 'none']);
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function normalizeLoopbackHostHeader(rawHost: string): string | null {
  const host = rawHost.trim().toLowerCase();
  if (!host) return null;
  if (host === '::1') return '[::1]';
  if (host.startsWith('[')) {
    const match = /^\[::1\](?::(\d+))?$/.exec(host);
    if (!match) return null;
    if (match[1] !== undefined) {
      const port = Number(match[1]);
      if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
      return `[::1]:${port}`;
    }
    return '[::1]';
  }
  const match = /^([^:\s/@?#]+)(?::(\d+))?$/.exec(host);
  if (!match) return null;
  const hostname = match[1] ?? '';
  if (hostname !== '127.0.0.1' && hostname !== 'localhost') return null;
  if (match[2] !== undefined) {
    const port = Number(match[2]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return `${hostname}:${port}`;
  }
  return hostname;
}

function checkHeaderOriginMatchesHost(
  headerName: 'Origin' | 'Referer',
  headerValue: string,
  normalizedHost: string,
): { ok: true } | { ok: false; reason: string } {
  try {
    const parsed = new URL(headerValue);
    const protoOk = parsed.protocol === 'http:';
    const hostOk = LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
    if (!protoOk || !hostOk) {
      return { ok: false, reason: `Cross-origin request blocked (${headerName}: ${headerValue})` };
    }
    const expectedHost = new URL(`http://${normalizedHost}`).host.toLowerCase();
    if (parsed.host.toLowerCase() !== expectedHost) {
      return { ok: false, reason: `Cross-origin request blocked (${headerName}: ${headerValue} != Host: ${normalizedHost})` };
    }
    return { ok: true };
  } catch {
    return { ok: false, reason: `Cross-origin request blocked (invalid ${headerName} header)` };
  }
}

/**
 * Defense-in-depth DNS rebinding + strict same-origin CSRF guard for the local loopback workbench API:
 * - Validates `Host` against the loopback allowlist on ALL HTTP methods (including GET/HEAD)
 *   to defeat DNS rebinding (and rejects missing `Host`).
 * - Blocks cross-site / cross-port / scheme-mismatched browser mutations carrying foreign Sec-Fetch-Site,
 *   Origin, or Referer headers while permitting same-origin UI requests (including Vite dev proxy with
 *   changeOrigin: false) and headerless local CLI/curl calls.
 */
export function checkLoopbackCsrf(
  method: string,
  headers: IncomingMessage['headers'],
  pathname?: string,
): { ok: true } | { ok: false; reason: string } {
  const rawHost = headers.host;
  const normalizedHost = typeof rawHost === 'string' ? normalizeLoopbackHostHeader(rawHost) : null;
  if (!normalizedHost) {
    return {
      ok: false,
      reason:
        rawHost === undefined || rawHost === ''
          ? 'Missing Host header blocked'
          : `Non-loopback Host header blocked (Host: ${String(rawHost)})`,
    };
  }

  const isMutating = MUTATING_METHODS.has(method.toUpperCase());
  const isApiPath = pathname === '/api' || Boolean(pathname?.startsWith('/api/'));
  if (!isMutating && !isApiPath) return { ok: true };

  const fetchSite = typeof headers['sec-fetch-site'] === 'string' ? headers['sec-fetch-site'].trim().toLowerCase() : '';
  if (fetchSite && !ALLOWED_FETCH_SITES.has(fetchSite)) {
    return { ok: false, reason: `Cross-site request blocked (Sec-Fetch-Site: ${fetchSite})` };
  }

  const origin = typeof headers.origin === 'string' ? headers.origin.trim() : '';
  if (origin) {
    return checkHeaderOriginMatchesHost('Origin', origin, normalizedHost);
  }
  const referer = typeof headers.referer === 'string' ? headers.referer.trim() : '';
  if (referer) {
    return checkHeaderOriginMatchesHost('Referer', referer, normalizedHost);
  }

  return { ok: true };
}

function waitWithTimeout(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  return new Promise<boolean>((resolveWait) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolveWait(false);
    }, timeoutMs);
    timer.unref();
    void promise.finally(() => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      resolveWait(true);
    });
  });
}

function validateOptionalBoundedString(value: unknown, field: string, maxLen: number): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new HttpError(400, `${field} must be a string`);
  }
  if (value.length > maxLen) {
    throw new HttpError(400, `${field} exceeds maximum length of ${maxLen} characters`);
  }
  return value;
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
        sendJson(res, 200, { ok: true, queue: deps.queue.stats(), config: deps.configStore.getPublic() });
        return;
      }

      if (method === 'GET' && pathname === '/api/config') {
        sendJson(res, 200, deps.configStore.getPublic());
        return;
      }

      if (method === 'PUT' && pathname === '/api/config') {
        const body = await readJsonBody<ConfigUpdatePatch>(req);
        const updated = deps.configStore.update(body);
        sendJson(res, 200, updated);
        return;
      }

      if (method === 'GET' && pathname === '/api/maas/models') {
        const resolved = deps.configStore.getResolved();
        if (!resolved.baseUrl || !resolved.apiKey) {
          sendJson(res, 200, { llm: [], image: [], video: [], tts: [], all: [], unconfigured: true });
          return;
        }
        const grouped = await listGroupedModels(resolved.baseUrl, resolved.apiKey, deps.fetchImpl);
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
              sendJson(res, 400, { error: 'Invalid upload role (ref_video | person_image | ref_audio | layer_ref_image | broll_video | bgm_audio)' });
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
            if (!target || !MULTI_SLOT_UPLOAD_ROLES.has(target.role)) {
              throw new HttpError(404, '未找到可删除的槽位素材。');
            }
            if (target.role === 'layer_ref_image' && currentJob.anchorStrategy === 'source_edit') {
              await deps.studioPool.closeJobAndWait(jobId);
              currentJob = requireLiveEditableJob(jobId, op);
            }
            const removed = deps.db.deleteAssetById(jobId, assetId);
            if (!removed) throw new HttpError(404, '素材已不存在。');
            const abs = resolveInside(currentJob.workDir, removed.relPath);
            if (abs) safeRmPath(abs);
            const nextRecipe = detachDeletedAssetFromRecipe(currentJob, assetId);
            if (nextRecipe) deps.db.updateJob(jobId, { recipe: nextRecipe });
            if (removed.role === 'layer_ref_image' && currentJob.anchorStrategy === 'source_edit') {
              invalidateJobArtifacts(currentJob, 'layer_ref_image', deps.db);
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
            const refAudioPath = resolveInside(currentJob.workDir, refAudio.relPath);
            if (!refAudioPath) {
              throw new HttpError(403, 'Invalid reference audio path');
            }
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
              ? new Set(
                  buildHybridBillableUnits(
                    buildHybridWindowPlan(resolveHybridShotSpans(plan), currentJob.recipe?.shotPolicies, plan.referenceDurationSec),
                  ).map((u) => u.id),
                )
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
                approval = editTickets.take(currentJob, resolved, redo, body.editTicket, redoLayers);
              } catch (error) {
                throw new HttpError(409, error instanceof Error && !(error instanceof SyntaxError)
                  ? redactSecret(error.message, resolved.apiKey).slice(0,240) : '预检服务返回无效响应，请重新预检。');
              }
            }
            await assertRenderReady(resolved.tools, op.signal, currentJob.workDir);
            requireLiveEditableJob(jobId, op);
            await deps.studioPool.closeJobAndWait(jobId);
            requireLiveEditableJob(jobId, op);
            deps.db.updateJob(jobId, { status: 'queued', stage: 'video_gen', errorMessage: null });
            const queued = deps.queue.enqueue({
              jobId,
              run: (signal) =>
                redoLayers.length > 0
                  ? deps.pipeline.runProduceStage(jobId, signal, redo, stillConfirmed, approval, redoLayers)
                  : approval
                    ? deps.pipeline.runProduceStage(jobId, signal, redo, stillConfirmed, approval)
                    : deps.pipeline.runProduceStage(jobId, signal, redo, stillConfirmed),
            });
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

        if (method === 'POST' && sub === 'cancel') {
          const queueCancelled = deps.queue.cancel(jobId);
          const activeOp = activeOps.get(jobId);
          let opCancelled = false;
          if (activeOp && !activeOp.signal.aborted) {
            activeOp.abort();
            opCancelled = true;
          }
          const cancelled = queueCancelled || opCancelled;
          if (queueCancelled) {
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
              updated = deps.db.updateJob(jobId, { result: applyQualityDeliveryGate({ ...nextResult, ...reviewed }) });
            }
            if (!updated || deletingJobs.has(jobId)) {
              sendJson(res, 404, { error: 'Job not found' });
              return;
            }
            const enriched = enrichJobWithStudioState(updated, deps.db, () => deps.configStore.getResolved().defaults.image);
            deps.hub.emit(jobId, 'job', enriched);
            sendJson(res, 200, { job: enriched, syncedFrom: newest.relPath, updatedAt });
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
      sendJson(res, status, { error: safeMessage });
    }
  };
  return Object.assign(handler, { abortActiveOpsAndWait });
}
