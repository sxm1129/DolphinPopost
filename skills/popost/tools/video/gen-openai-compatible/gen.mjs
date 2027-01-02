#!/usr/bin/env node
/**
 * Generic OpenAI-compatible generator for the POPOST_GEN_CMD contract:
 *   <cmd> video|image <request.json> <out-file>
 *
 * Environment variables (no vendor URLs, model names or keys are hard-coded):
 *   MAAS_BASE_URL                Base URL (e.g. https://your-maas.example)
 *   MAAS_API_KEY                 Bearer token (never echoed in errors or files)
 *   MAAS_IMAGE_MODEL             Image model id for `image` requests
 *   MAAS_VIDEO_MODEL             Video model id for `video` requests
 *   MAAS_VIDEO_RESOLUTION        Optional resolution tier (default: 720P)
 *   MAAS_VIDEO_REF_IMAGES_FIELD  Field name for reference images (default: reference_images; cannot combine first_frame_image with videos/audios)
 *   MAAS_VIDEO_REF_VIDEOS_FIELD  Field name for reference videos (default: reference_videos)
 *   MAAS_VIDEO_REF_AUDIOS_FIELD  Field name for reference audios (default: reference_audios)
 *   MAAS_REQUEST_TIMEOUT_MS      Per-HTTP-call timeout in ms (default: 120000)
 *   MAAS_POLL_INTERVAL_MS        Video poll interval in ms (default: 5000)
 *   MAAS_POLL_TIMEOUT_MS         Total video poll budget in ms (default: 900000)
 *   MAAS_404_GRACE_MS            Grace window in ms to retry poll 404s before deleting sidecar (default: 30000, max: 300000)
 *   MAAS_RETRY_MAX_ATTEMPTS      Max attempts for transient poll/download retries (default: 4)
 *   MAAS_RETRY_BASE_DELAY_MS     Base backoff delay in ms for transient retries (default: min(500, pollIntervalMs))
 *   MAAS_MAX_JSON_BYTES          Max bytes for JSON/error responses (default: 2097152)
 *   MAAS_SEND_IDEMPOTENCY_KEY    When "1", send Idempotency-Key: <reqHash> on POST submits
 *   POPOST_MEDIA_MAX_TOTAL_UPLOAD_BYTES  Combined encoded ref upload cap in bytes (default: 125829120)
 *   POPOST_GEN_NO_WAIT           When "1", submit/poll once and exit 4 with {"pending": ...}
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  DEFAULT_LOCK_STALE_MS,
  DEFAULT_MAX_DOWNLOAD_BYTES,
  DEFAULT_MAX_JSON_BYTES,
  DEFAULT_MAX_TOTAL_UPLOAD_BYTES,
  DEFAULT_MAX_UPLOAD_BYTES,
  MAX_SAFE_TEXT_BYTES,
  MIME_BY_EXT,
  TERMINAL_FAIL_STATES,
  TERMINAL_SUCCESS_STATES,
  acquireJobLock,
  createHttpError,
  decodeBase64MediaLimited,
  extractBase64,
  extractCredits,
  extractJobId,
  extractMediaUrl,
  fetchWithSafeRedirects,
  fingerprintMediaRef,
  inspectSidecar,
  isContentRejected,
  isMainModule,
  isPrivateOrMetadataHost,
  isSameOrigin,
  isTransientHttpStatus,
  isTransientNetworkError,
  makeMediaTooLargeError,
  nonNegativeInt,
  normalizeBaseUrl,
  parseRetryAfterMs,
  positiveInt,
  readResponseBytesLimited,
  readResponseTextLimited,
  redactSecret,
  registerSignalCleanup,
  removeIfExists,
  resolve404GraceMs,
  resolveDownloadUrl,
  safeSnippet,
  safeSnippetFromBuffer,
  sha256File,
  stripDataUriBase64,
  toDataUri,
  validateMediaResponse,
  withTransientRetry,
  writeFileAtomic,
} from '../openai-compat-shared.mjs';

export {
  MIME_BY_EXT,
  acquireJobLock,
  decodeBase64MediaLimited,
  extractBase64,
  extractCredits,
  extractJobId,
  extractMediaUrl,
  fetchWithSafeRedirects,
  isMainModule,
  isPrivateOrMetadataHost,
  isSameOrigin,
  isTransientHttpStatus,
  isTransientNetworkError,
  normalizeBaseUrl,
  parseRetryAfterMs,
  readResponseBytesLimited,
  readResponseTextLimited,
  redactSecret,
  registerSignalCleanup,
  resolveDownloadUrl,
  safeSnippetFromBuffer,
  sha256File,
  stripDataUriBase64,
  toDataUri,
  validateMediaResponse,
  withTransientRetry,
  writeFileAtomic,
};

const ASYNC_PENDING_STATES = new Set(['queued', 'pending', 'processing', 'running', 'submitted', 'in_progress']);
const ASYNC_PENDING_STATUS_RE = /(?<!\\)"status"\s*:\s*"(?:queued|pending|processing|running|submitted|in_progress)"/i;
const INLINE_B64_FIELD_RE = /(?<!\\)"b64_json"\s*:\s*"[^"]/;

/**
 * Cap plain JSON submit/status responses at `jsonMaxBytes`, widening to `b64EnvelopeMaxBytes` only when the
 * response prefix explicitly carries a non-empty inline `b64_json` field for a non-pending image payload.
 */
async function readImageJsonTextLimited(res, jsonMaxBytes, b64EnvelopeMaxBytes) {
  const jsonLimit = Math.min(positiveInt(jsonMaxBytes, DEFAULT_MAX_JSON_BYTES), MAX_SAFE_TEXT_BYTES);
  const b64Limit = Math.min(positiveInt(b64EnvelopeMaxBytes, DEFAULT_MAX_JSON_BYTES), MAX_SAFE_TEXT_BYTES);
  const maxPossible = Math.max(jsonLimit, b64Limit);
  const rawLen = res?.headers?.get?.('content-length');
  if (rawLen !== null && rawLen !== undefined && String(rawLen).trim() !== '') {
    const declared = Number(String(rawLen).trim());
    if (Number.isFinite(declared) && declared > maxPossible) {
      try {
        await res.body?.cancel?.();
      } catch {
        // best-effort stream cancel
      }
      throw makeMediaTooLargeError(declared, maxPossible, 'download');
    }
  }

  let hasInlineB64 = false;
  let hasPendingStatus = false;
  let scanTail = '';
  const scanPrefix = (chunk, prevTotal) => {
    if (prevTotal >= jsonLimit) return;
    const end = Math.min(chunk.byteLength, jsonLimit - prevTotal);
    if (end <= 0) return;
    const window = scanTail + Buffer.from(chunk.buffer, chunk.byteOffset, end).toString('latin1');
    if (!hasInlineB64 && INLINE_B64_FIELD_RE.test(window)) hasInlineB64 = true;
    if (!hasPendingStatus && ASYNC_PENDING_STATUS_RE.test(window)) hasPendingStatus = true;
    scanTail = window.length > 128 ? window.slice(-128) : window;
  };
  const currentLimit = () => (hasInlineB64 && !hasPendingStatus ? b64Limit : jsonLimit);

  if (res?.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = value instanceof Uint8Array ? value : Buffer.from(value);
        scanPrefix(chunk, total);
        total += chunk.byteLength;
        const limit = currentLimit();
        if (total > limit) {
          try {
            await reader.cancel();
          } catch {
            // best-effort stream cancel
          }
          throw makeMediaTooLargeError(total, limit, 'download');
        }
        chunks.push(chunk);
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // ignore if already released
      }
    }
    return Buffer.concat(chunks, total).toString('utf8');
  }

  const buf = Buffer.from(await res.arrayBuffer());
  scanPrefix(buf, 0);
  const limit = currentLimit();
  if (buf.length > limit) {
    throw makeMediaTooLargeError(buf.length, limit, 'download');
  }
  return buf.toString('utf8');
}

function extractImageMedia(obj) {
  const dataFirst = Array.isArray(obj?.data) ? obj.data[0] : null;
  const firstImage = Array.isArray(obj?.images) ? obj.images[0] : null;
  const imageUrl =
    (dataFirst && typeof dataFirst.url === 'string' && dataFirst.url.trim() ? dataFirst.url.trim() : '') ||
    (dataFirst && typeof dataFirst.image_url === 'string' && dataFirst.image_url.trim() ? dataFirst.image_url.trim() : '') ||
    (firstImage && typeof firstImage.url === 'string' && firstImage.url.trim() ? firstImage.url.trim() : '') ||
    extractMediaUrl(obj, 'image_url');
  const b64Json =
    (dataFirst && typeof dataFirst.b64_json === 'string' && dataFirst.b64_json ? dataFirst.b64_json : '') ||
    (firstImage && typeof firstImage.b64_json === 'string' && firstImage.b64_json ? firstImage.b64_json : '') ||
    extractBase64(obj);
  return { imageUrl, b64Json };
}

function isAsyncImagePayload(data, jobId) {
  if (!jobId) return false;
  const rawStatus = typeof data?.status === 'string' ? data.status.trim().toLowerCase() : '';
  if (ASYNC_PENDING_STATES.has(rawStatus)) return true;
  const objType = typeof data?.object === 'string' ? data.object.trim().toLowerCase() : '';
  if (objType === 'task' || objType === 'image_job' || objType === 'job') return true;
  return typeof data?.job_id === 'string' && data.job_id.trim() !== '';
}

const SIZE_MAP = {
  '1:1': '2048x2048',
  '3:4': '1728x2304',
  '4:3': '2304x1728',
  '9:16': '1440x2560',
  '16:9': '2560x1440',
  '2:3': '1664x2496',
  '3:2': '2496x1664',
};

const MAX_OUTAGE_ERROR_STREAK = 60;
const MAX_404_GRACE_STREAK = 60;
const MAX_OUTAGE_DELAY_MS = 30_000;

function computeOuterPollRetryDelay(err, state, counters, opts) {
  const { allowOutageRetry, deadline, nowImpl, retryBaseDelayMs, pollIntervalMs, poll404GraceMs } = opts;
  const retryable =
    err && typeof err === 'object' && typeof err.retryable === 'boolean'
      ? err.retryable
      : isTransientNetworkError(err);
  const isJobNotFoundGrace =
    Boolean(err && typeof err === 'object' && err.code === 'JOB_NOT_FOUND' && retryable);
  const remaining = deadline - nowImpl();
  if ((!allowOutageRetry && !isJobNotFoundGrace) || !retryable || remaining <= 0) {
    return null;
  }
  let streak;
  if (isJobNotFoundGrace) {
    if (counters.notFoundGraceStreak >= MAX_404_GRACE_STREAK) return null;
    counters.notFoundGraceStreak += 1;
    streak = counters.notFoundGraceStreak;
  } else {
    if (counters.outageStreak >= MAX_OUTAGE_ERROR_STREAK) return null;
    counters.outageStreak += 1;
    streak = counters.outageStreak;
  }
  // Never spin at 0ms on the outer poll loop even if MAAS_RETRY_BASE_DELAY_MS=0.
  const effectiveBaseDelayMs =
    retryBaseDelayMs > 0
      ? retryBaseDelayMs
      : Math.min(MAX_OUTAGE_DELAY_MS, Math.min(500, pollIntervalMs));
  const expDelay = Math.min(MAX_OUTAGE_DELAY_MS, effectiveBaseDelayMs * 2 ** (streak - 1));
  const retryAfter =
    typeof err?.retryAfterMs === 'number' && Number.isFinite(err.retryAfterMs) && err.retryAfterMs >= 0
      ? Math.floor(err.retryAfterMs)
      : 0;
  let delayMs = Math.min(MAX_OUTAGE_DELAY_MS, Math.max(expDelay, retryAfter));
  if (delayMs > 0) {
    delayMs = Math.min(MAX_OUTAGE_DELAY_MS, Math.round(delayMs * (1 + Math.random() * 0.25)));
  }
  if (isJobNotFoundGrace && state.firstMissAt) {
    const firstMissAtMs = Date.parse(state.firstMissAt);
    const graceRemaining = Number.isFinite(firstMissAtMs) ? firstMissAtMs + poll404GraceMs - nowImpl() : 0;
    if (graceRemaining > 0) delayMs = Math.min(delayMs, graceRemaining);
  }
  if (isJobNotFoundGrace && delayMs >= remaining) {
    return null;
  }
  return Math.min(delayMs, remaining);
}

function normalizeRefList(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((item) => typeof item === 'string')
    .map((item) => item.trim())
    .filter(Boolean);
}

const SHA256_HEX = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function validVideoQuote(quote) {
  return typeof quote?.id === 'string' && quote.id.trim() !== '' && quote.id === quote.id.trim() &&
    typeof quote.expiresAt === 'string' && Number.isFinite(Date.parse(quote.expiresAt)) &&
    typeof quote.bodyHash === 'string' && SHA256_HEX.test(quote.bodyHash) &&
    typeof quote.key === 'string' && UUID.test(quote.key);
}

function isAmbiguousSubmitStatus(status) {
  return status === 408 || (status >= 500 && status <= 599);
}

function isPreConnectError(err) {
  let cur = err;
  for (let depth = 0; cur && typeof cur === 'object' && depth < 4; depth += 1) {
    if (cur.name === 'AbortError' || cur.name === 'TimeoutError') return false;
    if (cur.code === 'ECONNREFUSED' || cur.code === 'ENOTFOUND' || cur.code === 'EAI_AGAIN') return true;
    cur = cur.cause;
  }
  return false;
}

function formatErrorDetail(err) {
  const message = err instanceof Error ? err.message : String(err);
  const code =
    err && typeof err === 'object' && typeof err.code === 'string' && err.code.trim()
      ? err.code.trim()
      : '';
  return code ? `${code}: ${message}` : message;
}

function errorResult(code, reason, retryable, secret) {
  const safeReason = redactSecret(reason, secret);
  return {
    exitCode: 1,
    stdout: JSON.stringify({ error: { code, retryable: Boolean(retryable), reason: safeReason } }),
    stderr: safeReason,
  };
}

/**
 * Execute one generator invocation. Pure return value `{ exitCode, stdout, stderr }` makes the adapter
 * directly unit-testable with an injected `fetchImpl` and `sleepImpl`.
 */
export async function runGenerator(argv, env = process.env, deps = {}) {
  const fetchImpl = deps.fetchImpl || globalThis.fetch;
  const sleepImpl = deps.sleepImpl || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const nowImpl = deps.nowImpl || (() => Date.now());

  const [kind, reqFile, outFile] = argv;
  if (!kind || !reqFile || !outFile || (kind !== 'video' && kind !== 'image')) {
    return errorResult('BAD_ARGS', 'Usage: gen.mjs <video|image> <request.json> <out-file>', false, '');
  }

  const apiKey = String(env.MAAS_API_KEY || '').trim();
  if (!apiKey) {
    return errorResult('UNAUTHORIZED', 'MAAS_API_KEY is not set', false, '');
  }

  const baseUrl = normalizeBaseUrl(env.MAAS_BASE_URL);
  if (!baseUrl) {
    return errorResult('BAD_CONFIG', 'MAAS_BASE_URL must be a valid http(s) URL', false, apiKey);
  }

  const reqTimeoutMs = positiveInt(env.MAAS_REQUEST_TIMEOUT_MS, 120_000);
  const pollIntervalMs = positiveInt(env.MAAS_POLL_INTERVAL_MS, 5_000);
  const pollTimeoutMs = positiveInt(env.MAAS_POLL_TIMEOUT_MS, 900_000);
  const poll404GraceMs = resolve404GraceMs(env.MAAS_404_GRACE_MS);
  const retryMaxAttempts = positiveInt(env.MAAS_RETRY_MAX_ATTEMPTS, 4);
  const retryBaseDelayMs = nonNegativeInt(env.MAAS_RETRY_BASE_DELAY_MS, Math.min(500, pollIntervalMs));
  const uploadMaxBytes = positiveInt(env.POPOST_MEDIA_MAX_UPLOAD_BYTES, DEFAULT_MAX_UPLOAD_BYTES);
  const totalUploadMaxBytes = positiveInt(env.POPOST_MEDIA_MAX_TOTAL_UPLOAD_BYTES, DEFAULT_MAX_TOTAL_UPLOAD_BYTES);
  const downloadMaxBytes = positiveInt(env.POPOST_MEDIA_MAX_DOWNLOAD_BYTES, DEFAULT_MAX_DOWNLOAD_BYTES);
  const jsonMaxBytes = positiveInt(env.MAAS_MAX_JSON_BYTES, DEFAULT_MAX_JSON_BYTES);
  const b64EnvelopeMaxBytes = Math.min(
    Math.ceil((downloadMaxBytes * 4) / 3) + 65_536,
    MAX_SAFE_TEXT_BYTES,
  );
  const sendIdempotencyKey = env.MAAS_SEND_IDEMPOTENCY_KEY === '1';
  const allowForceRetry = env.MAAS_FORCE_RETRY === '1';
  const noWait = env.POPOST_GEN_NO_WAIT === '1';

  let req;
  try {
    req = JSON.parse(readFileSync(reqFile, 'utf8'));
  } catch (err) {
    return errorResult('BAD_REQUEST', `Failed to read request JSON: ${err instanceof Error ? err.message : String(err)}`, false, apiKey);
  }
  if (!req || typeof req !== 'object' || typeof req.prompt !== 'string' || !req.prompt.trim()) {
    return errorResult('BAD_REQUEST', 'request.json must contain a non-empty string "prompt"', false, apiKey);
  }

  const refImages = normalizeRefList(req.images);
  const refVideos = normalizeRefList(req.videos);
  const refAudios = normalizeRefList(req.audios);

  const jsonHeaders = {
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };

  let encodedUploadBytes = 0;
  const encodeRefWithTotalCap = (refPath) => {
    const uri = toDataUri(refPath, 'application/octet-stream', { maxBytes: uploadMaxBytes });
    encodedUploadBytes += Buffer.byteLength(uri, 'utf8');
    if (encodedUploadBytes > totalUploadMaxBytes) {
      throw makeMediaTooLargeError(encodedUploadBytes, totalUploadMaxBytes, 'total upload');
    }
    return uri;
  };

  const fetchSafe = (url, init = {}, opts = {}) =>
    fetchWithSafeRedirects(fetchImpl, url, init, {
      baseUrl,
      apiKey,
      timeoutMs: reqTimeoutMs,
      deadline: opts.deadline,
      nowImpl,
      isDownload: Boolean(opts.isDownload),
      maxRedirects: opts.maxRedirects,
    });

  const downloadTo = async (rawUrl, target, mediaKind, deadline) => {
    const resolvedUrl = resolveDownloadUrl(rawUrl, baseUrl);
    const effectiveDeadline =
      typeof deadline === 'number' && Number.isFinite(deadline)
        ? deadline
        : nowImpl() + reqTimeoutMs;
    await withTransientRetry(
      async () => {
        const res = await fetchSafe(resolvedUrl, { method: 'GET' }, { deadline: effectiveDeadline, isDownload: true });
        if (!res.ok) {
          const errText = await readResponseTextLimited(res, jsonMaxBytes).catch(() => '');
          const snippet = safeSnippet(errText, 1000, apiKey);
          const retryAfterMs = parseRetryAfterMs(res.headers?.get?.('retry-after'), nowImpl());
          throw createHttpError(
            res.status,
            `Download failed with HTTP ${res.status}${snippet ? `: ${snippet}` : ''}`,
            retryAfterMs,
          );
        }
        const buf = await readResponseBytesLimited(res, downloadMaxBytes);
        validateMediaResponse(res, buf, mediaKind, apiKey);
        writeFileAtomic(target, buf);
      },
      {
        maxAttempts: retryMaxAttempts,
        baseDelayMs: retryBaseDelayMs,
        sleepImpl,
        nowImpl,
        deadline: effectiveDeadline,
      },
    );
  };

  let releaseLock = null;
  try {
    if (kind === 'image') {
      const imageModel = String(env.MAAS_IMAGE_MODEL || '').trim();
      if (!imageModel) {
        return errorResult('BAD_CONFIG', 'MAAS_IMAGE_MODEL is not set', false, apiKey);
      }
      const imageJobFile = `${outFile}.job.json`;
      const body = {
        model: imageModel,
        prompt: req.prompt,
        n: 1,
        size: SIZE_MAP[req.aspect || '1:1'] || '2048x2048',
      };

      const imageHash = createHash('sha256')
        .update(
          JSON.stringify({
            baseUrl,
            model: imageModel,
            prompt: req.prompt,
            size: body.size,
            images: refImages.length > 0 ? refImages.map(fingerprintMediaRef) : null,
          }),
        )
        .digest('hex')
        .slice(0, 16);

      const lockStaleAgeMs = Math.max(DEFAULT_LOCK_STALE_MS, pollTimeoutMs + reqTimeoutMs + 60_000);
      releaseLock = acquireJobLock(`${imageJobFile}.lock`, { nowImpl, staleAgeMs: lockStaleAgeMs });

      const saveImageBase64 = (rawB64, receiptLabel = 'job receipt') => {
        if (!/[^\s=]/.test(rawB64)) {
          return errorResult('NO_RESULT', 'Image response decoded to an empty buffer', false, apiKey);
        }
        let buf;
        try {
          buf = decodeBase64MediaLimited(rawB64, downloadMaxBytes);
        } catch (err) {
          return errorResult(
            'OUTCOME_UNKNOWN',
            `Image was generated but decoding b64_json failed (${receiptLabel} preserved at ${imageJobFile}; do not re-submit automatically): ${formatErrorDetail(err)}`,
            false,
            apiKey,
          );
        }
        if (buf.length === 0) {
          return errorResult('NO_RESULT', 'Image response decoded to an empty buffer', false, apiKey);
        }
        try {
          validateMediaResponse(null, buf, 'image', apiKey);
          writeFileAtomic(outFile, buf);
        } catch (err) {
          return errorResult(
            'OUTCOME_UNKNOWN',
            `Image was generated but saving the result failed (${receiptLabel} preserved at ${imageJobFile}; do not re-submit automatically): ${formatErrorDetail(err)}`,
            false,
            apiKey,
          );
        }
        return null;
      };

      let imageJobId = null;
      let imageJobState = null;
      let readyImageDownload = null;
      const imageSidecar = inspectSidecar(imageJobFile, imageHash, { allowForceRetry });
      if (
        imageSidecar.state === 'invalid' ||
        imageSidecar.state === 'corrupt' ||
        imageSidecar.state === 'submitting' ||
        imageSidecar.state === 'mismatch'
      ) {
        return errorResult('OUTCOME_UNKNOWN', imageSidecar.reason, false, apiKey);
      }
      if (imageSidecar.state === 'ready_to_download') {
        readyImageDownload = imageSidecar.saved;
      } else if (imageSidecar.state === 'resume') {
        const saved = imageSidecar.saved;
        imageJobId = imageSidecar.jobId;
        const savedCreatedAtMs = Date.parse(saved.createdAt);
        const savedFirstMissAtMs = Date.parse(saved.firstMissAt);
        imageJobState = {
          jobId: imageJobId,
          reqHash: imageHash,
          model: typeof saved.model === 'string' && saved.model ? saved.model : imageModel,
          createdAt: Number.isFinite(savedCreatedAtMs) ? saved.createdAt : new Date(nowImpl()).toISOString(),
          hasSeenJob: Boolean(saved.hasSeenJob),
          pollMisses: nonNegativeInt(saved.pollMisses, 0),
          ...(Number.isFinite(savedFirstMissAtMs) ? { firstMissAt: saved.firstMissAt } : {}),
        };
      }

      const persistImageJobState = (strict) => {
        try {
          writeFileAtomic(imageJobFile, Buffer.from(JSON.stringify(imageJobState, null, 2)));
        } catch (writeErr) {
          if (!strict) return;
          const msg = writeErr instanceof Error ? writeErr.message : String(writeErr);
          const err = new Error(`Upstream image job ${imageJobId} was submitted, but failed to persist ${imageJobFile}: ${msg}`);
          err.code = 'JOB_PERSIST_FAILED';
          err.retryable = false;
          throw err;
        }
      };

      if (readyImageDownload) {
        const savedTaskId = extractJobId({ job_id: readyImageDownload.jobId });
        if (readyImageDownload.mediaUrl) {
          try {
            await downloadTo(readyImageDownload.mediaUrl, outFile, 'image', nowImpl() + reqTimeoutMs);
            removeIfExists(imageJobFile);
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                ...(savedTaskId ? { task: savedTaskId } : {}),
              }),
              stderr: '',
            };
          } catch (err) {
            const status = err && typeof err === 'object' ? err.status : undefined;
            if (!savedTaskId || (status !== 403 && status !== 404 && status !== 410)) {
              return errorResult(
                'OUTCOME_UNKNOWN',
                `Image download retry failed (receipt preserved at ${imageJobFile}; do not re-submit automatically): ${formatErrorDetail(err)}`,
                false,
                apiKey,
              );
            }
          }
        }
        if (savedTaskId) {
          imageJobId = savedTaskId;
          imageJobState = {
            jobId: savedTaskId,
            reqHash: imageHash,
            model: typeof readyImageDownload.model === 'string' && readyImageDownload.model ? readyImageDownload.model : imageModel,
            createdAt: typeof readyImageDownload.createdAt === 'string' && Number.isFinite(Date.parse(readyImageDownload.createdAt))
              ? readyImageDownload.createdAt
              : new Date(nowImpl()).toISOString(),
            ...(readyImageDownload.mediaUrl ? { mediaUrl: readyImageDownload.mediaUrl } : {}),
            fallbackFromReady: true,
            hasSeenJob: false,
            pollMisses: 0,
          };
        }
      }

      let freshImageSubmit = false;
      let initialImageState = null;
      if (!imageJobId) {
        if (req.resumeOnly === true) {
          return errorResult('JOB_NOT_FOUND', 'No matching image receipt to resume', false, apiKey);
        }
        if (refImages.length > 0) {
          body.image = refImages.map(encodeRefWithTotalCap);
        }
        const submitHeaders = sendIdempotencyKey
          ? { ...jsonHeaders, 'Idempotency-Key': imageHash }
          : jsonHeaders;

        writeFileAtomic(
          imageJobFile,
          Buffer.from(
            JSON.stringify(
              {
                state: 'submitting',
                reqHash: imageHash,
                model: imageModel,
                pid: process.pid,
                createdAt: new Date(nowImpl()).toISOString(),
              },
              null,
              2,
            ),
          ),
        );

        let res;
        try {
          res = await fetchSafe(`${baseUrl}/v1/images/generations`, {
            method: 'POST',
            headers: submitHeaders,
            body: JSON.stringify(body),
          });
        } catch (err) {
          if (err && typeof err === 'object' && err.retryable === false) {
            return errorResult(
              'OUTCOME_UNKNOWN',
              `Image submit failed (submitting sentinel preserved at ${imageJobFile}; check upstream history before removing it or retrying with MAAS_FORCE_RETRY=1): ${formatErrorDetail(err)}`,
              false,
              apiKey,
            );
          }
          if (isPreConnectError(err)) {
            removeIfExists(imageJobFile);
            return errorResult(
              err?.code || 'CONNECT_FAILED',
              `Image submit could not connect: ${err instanceof Error ? err.message : String(err)}`,
              true,
              apiKey,
            );
          }
          return errorResult(
            'OUTCOME_UNKNOWN',
            `Image submit outcome unknown (not safe to retry automatically; check upstream history): ${err instanceof Error ? err.message : String(err)}`,
            false,
            apiKey,
          );
        }
        if (!res.ok) {
          const errText = await readResponseTextLimited(res, jsonMaxBytes).catch(() => '');
          if (isAmbiguousSubmitStatus(res.status)) {
            return errorResult(
              'OUTCOME_UNKNOWN',
              `Image generation failed with HTTP ${res.status} (outcome unknown — check upstream history before retrying): ${safeSnippet(errText, 1000, apiKey)}`,
              false,
              apiKey,
            );
          }
          removeIfExists(imageJobFile);
          return errorResult(
            `HTTP_${res.status}`,
            `Image generation failed (${res.status}): ${safeSnippet(errText, 1000, apiKey)}`,
            res.status === 429,
            apiKey,
          );
        }
        let text;
        try {
          text = await readImageJsonTextLimited(res, jsonMaxBytes, b64EnvelopeMaxBytes);
        } catch (err) {
          return errorResult(
            'OUTCOME_UNKNOWN',
            `Image submit returned HTTP ${res.status} but reading the body failed (check upstream history before retrying): ${formatErrorDetail(err)}`,
            false,
            apiKey,
          );
        }

        let data;
        try {
          data = JSON.parse(text);
        } catch {
          return errorResult(
            'OUTCOME_UNKNOWN',
            `Image submit returned HTTP ${res.status} with non-JSON body (BAD_RESPONSE; check upstream history before retrying): ${safeSnippet(text, 200, apiKey)}`,
            false,
            apiKey,
          );
        }

        const rawSubmitStatus = typeof data?.status === 'string' ? data.status.trim().toLowerCase() : '';
        if (TERMINAL_FAIL_STATES.has(rawSubmitStatus)) {
          removeIfExists(imageJobFile);
          const errPayload = JSON.stringify(data?.error || data);
          const code = isContentRejected(rawSubmitStatus, errPayload) ? 'CONTENT_REJECTED' : 'IMAGE_FAILED';
          return errorResult(code, `Image generation failed: ${safeSnippet(errPayload, 1000, apiKey)}`, false, apiKey);
        }
        if (!ASYNC_PENDING_STATES.has(rawSubmitStatus)) {
          const { imageUrl, b64Json } = extractImageMedia(data);
          if (imageUrl) {
            const taskId = extractJobId(data);
            writeFileAtomic(
              imageJobFile,
              Buffer.from(
                JSON.stringify(
                  {
                    state: 'ready_to_download',
                    reqHash: imageHash,
                    model: imageModel,
                    ...(taskId ? { jobId: taskId } : {}),
                    mediaUrl: imageUrl,
                    createdAt: new Date(nowImpl()).toISOString(),
                  },
                  null,
                  2,
                ),
              ),
            );
            try {
              await downloadTo(imageUrl, outFile, 'image', nowImpl() + reqTimeoutMs);
            } catch (err) {
              return errorResult(
                'OUTCOME_UNKNOWN',
                `Image was generated but downloading the result failed (receipt preserved at ${imageJobFile}; do not re-submit automatically): ${formatErrorDetail(err)}`,
                false,
                apiKey,
              );
            }
            removeIfExists(imageJobFile);
            const credits = extractCredits(data);
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                ...(credits !== undefined ? { credits } : {}),
                ...(taskId ? { task: taskId } : {}),
              }),
              stderr: '',
            };
          }
          if (b64Json) {
            const b64Err = saveImageBase64(b64Json, 'submitting sentinel');
            if (b64Err) return b64Err;
            removeIfExists(imageJobFile);
            const credits = extractCredits(data);
            const taskId = extractJobId(data);
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                ...(credits !== undefined ? { credits } : {}),
                ...(taskId ? { task: taskId } : {}),
              }),
              stderr: '',
            };
          }
        }

        const submittedId = extractJobId(data);
        if (!isAsyncImagePayload(data, submittedId)) {
          return errorResult(
            'NO_RESULT',
            `Image response contained neither url nor b64_json (submitting sentinel preserved at ${imageJobFile}; check upstream history before removing it or retrying with MAAS_FORCE_RETRY=1): ${safeSnippet(text, 200, apiKey)}`,
            false,
            apiKey,
          );
        }
        imageJobId = submittedId;
        imageJobState = {
          jobId: imageJobId,
          reqHash: imageHash,
          model: imageModel,
          createdAt: new Date(nowImpl()).toISOString(),
          hasSeenJob: false,
          pollMisses: 0,
        };
        persistImageJobState(true);
        freshImageSubmit = true;
        initialImageState = data;
      }

      const pollImageOnce = async (deadline) =>
        withTransientRetry(
          async () => {
            const res = await fetchSafe(
              `${baseUrl}/v1/images/jobs/${encodeURIComponent(imageJobId)}`,
              {
                method: 'GET',
                headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
              },
              { deadline },
            );
            if (res.status === 410) {
              const text = await readResponseTextLimited(res, jsonMaxBytes).catch(() => '');
              if (imageJobState.fallbackFromReady) {
                return {
                  fatal: errorResult(
                    'OUTCOME_UNKNOWN',
                    `Image download fallback poll returned HTTP 410 (receipt preserved at ${imageJobFile}; check upstream history before retrying): ${safeSnippet(text, 1000, apiKey)}`,
                    false,
                    apiKey,
                  ),
                };
              }
              removeIfExists(imageJobFile);
              return {
                fatal: errorResult(
                  'JOB_NOT_FOUND',
                  `Image job ${imageJobId} is no longer available (HTTP 410): ${safeSnippet(text, 1000, apiKey)}`,
                  false,
                  apiKey,
                ),
              };
            }
            if (res.status === 404) {
              const text = await readResponseTextLimited(res, jsonMaxBytes).catch(() => '');
              imageJobState.pollMisses = nonNegativeInt(imageJobState.pollMisses, 0) + 1;
              if (!imageJobState.firstMissAt) {
                imageJobState.firstMissAt = new Date(nowImpl()).toISOString();
              }
              const firstMissAtMs = Date.parse(imageJobState.firstMissAt);
              const missAgeMs = Number.isFinite(firstMissAtMs) ? nowImpl() - firstMissAtMs : poll404GraceMs;
              const shouldDelete = imageJobState.pollMisses >= 3 && missAgeMs >= poll404GraceMs;
              if (shouldDelete) {
                if (imageJobState.fallbackFromReady) {
                  return {
                    fatal: errorResult(
                      'OUTCOME_UNKNOWN',
                      `Image download fallback poll returned HTTP 404 (receipt preserved at ${imageJobFile}; check upstream history before retrying): ${safeSnippet(text, 1000, apiKey)}`,
                      false,
                      apiKey,
                    ),
                  };
                }
                removeIfExists(imageJobFile);
                return {
                  fatal: errorResult(
                    'JOB_NOT_FOUND',
                    `Image job ${imageJobId} is no longer available (HTTP 404): ${safeSnippet(text, 1000, apiKey)}`,
                    false,
                    apiKey,
                  ),
                };
              }
              if (!imageJobState.fallbackFromReady) persistImageJobState(false);
              const snippet = safeSnippet(text, 1000, apiKey);
              const retryAfterMs = parseRetryAfterMs(res.headers?.get?.('retry-after'), nowImpl());
              const err = createHttpError(
                404,
                `Image job ${imageJobId} not yet visible (HTTP 404, miss ${imageJobState.pollMisses})${snippet ? `: ${snippet}` : ''}`,
                retryAfterMs,
              );
              err.code = 'JOB_NOT_FOUND';
              err.retryable = true;
              throw err;
            }
            if (!res.ok) {
              const text = await readResponseTextLimited(res, jsonMaxBytes).catch(() => '');
              const snippet = safeSnippet(text, 1000, apiKey);
              if (!isTransientHttpStatus(res.status)) {
                return {
                  fatal: errorResult(`HTTP_${res.status}`, `Image poll failed (${res.status}): ${snippet}`, false, apiKey),
                };
              }
              const retryAfterMs = parseRetryAfterMs(res.headers?.get?.('retry-after'), nowImpl());
              throw createHttpError(res.status, `Image poll HTTP ${res.status}: ${snippet}`, retryAfterMs);
            }
            const text = await readImageJsonTextLimited(res, jsonMaxBytes, b64EnvelopeMaxBytes);
            let parsed;
            try {
              parsed = JSON.parse(text);
            } catch {
              return {
                fatal: errorResult('BAD_RESPONSE', `Image poll response is not valid JSON: ${safeSnippet(text, 200, apiKey)}`, false, apiKey),
              };
            }
            if (!imageJobState.hasSeenJob || imageJobState.pollMisses !== 0 || imageJobState.firstMissAt || imageJobState.fallbackFromReady) {
              imageJobState.hasSeenJob = true;
              imageJobState.pollMisses = 0;
              delete imageJobState.firstMissAt;
              delete imageJobState.fallbackFromReady;
              delete imageJobState.mediaUrl;
              persistImageJobState(false);
            }
            return { state: parsed };
          },
          {
            maxAttempts: retryMaxAttempts,
            baseDelayMs: retryBaseDelayMs,
            sleepImpl,
            nowImpl,
            deadline,
            shouldRetry: (err) => {
              if (!err || typeof err !== 'object') return false;
              if (err.retryable === false) return false;
              if (err.retryable === true) return true;
              if (typeof err.status === 'number') return isTransientHttpStatus(err.status);
              return isTransientNetworkError(err);
            },
          },
        );

      const handleImageState = async (state, deadline) => {
        const rawStatus = typeof state?.status === 'string' ? state.status.trim().toLowerCase() : '';
        if (TERMINAL_FAIL_STATES.has(rawStatus)) {
          removeIfExists(imageJobFile);
          const errPayload = JSON.stringify(state?.error || state);
          const code = isContentRejected(rawStatus, errPayload) ? 'CONTENT_REJECTED' : 'IMAGE_FAILED';
          return {
            done: true,
            result: errorResult(code, `Image job ${imageJobId} failed: ${safeSnippet(errPayload, 1000, apiKey)}`, false, apiKey),
          };
        }
        const { imageUrl, b64Json } = extractImageMedia(state);
        if (imageUrl && (TERMINAL_SUCCESS_STATES.has(rawStatus) || rawStatus === '')) {
          try {
            await downloadTo(imageUrl, outFile, 'image', deadline);
          } catch (err) {
            return {
              done: true,
              result: errorResult(
                'OUTCOME_UNKNOWN',
                `Image job ${imageJobId} succeeded but downloading the result failed (job state preserved; do not re-submit automatically): ${formatErrorDetail(err)}`,
                false,
                apiKey,
              ),
            };
          }
          removeIfExists(imageJobFile);
          const credits = extractCredits(state);
          return {
            done: true,
            result: {
              exitCode: 0,
              stdout: JSON.stringify({ ...(credits !== undefined ? { credits } : {}), task: imageJobId }),
              stderr: '',
            },
          };
        }
        if (b64Json && (TERMINAL_SUCCESS_STATES.has(rawStatus) || rawStatus === '')) {
          const b64Err = saveImageBase64(b64Json, 'job state');
          if (b64Err) return { done: true, result: b64Err };
          removeIfExists(imageJobFile);
          const credits = extractCredits(state);
          return {
            done: true,
            result: {
              exitCode: 0,
              stdout: JSON.stringify({ ...(credits !== undefined ? { credits } : {}), task: imageJobId }),
              stderr: '',
            },
          };
        }
        if (TERMINAL_SUCCESS_STATES.has(rawStatus)) {
          return {
            done: true,
            result: errorResult(
              'NO_RESULT',
              `Image job ${imageJobId} finished (${rawStatus}) without image url or b64_json (job state preserved; do not re-submit automatically)`,
              false,
              apiKey,
            ),
          };
        }
        return { done: false, status: rawStatus || 'processing' };
      };

      if (noWait) {
        const noWaitDeadline = nowImpl() + reqTimeoutMs;
        if (freshImageSubmit) {
          const outcome = await handleImageState(initialImageState, noWaitDeadline);
          if (outcome.done) return outcome.result;
          return {
            exitCode: 4,
            stdout: JSON.stringify({ pending: { task: imageJobId, state: outcome.status } }),
            stderr: '',
          };
        }
        const polled = await pollImageOnce(noWaitDeadline);
        if (polled.fatal) return polled.fatal;
        const outcome = await handleImageState(polled.state, noWaitDeadline);
        if (outcome.done) return outcome.result;
        return {
          exitCode: 4,
          stdout: JSON.stringify({ pending: { task: imageJobId, state: outcome.status } }),
          stderr: '',
        };
      }

      const imageDeadline = nowImpl() + pollTimeoutMs;
      if (freshImageSubmit && initialImageState) {
        const initialOutcome = await handleImageState(initialImageState, imageDeadline);
        if (initialOutcome.done) return initialOutcome.result;
      }
      const allowImageOutageRetry = retryMaxAttempts > 1;
      const imageRetryCounters = { outageStreak: 0, notFoundGraceStreak: 0 };
      while (nowImpl() < imageDeadline) {
        let polled;
        try {
          polled = await pollImageOnce(imageDeadline);
          imageRetryCounters.outageStreak = 0;
          imageRetryCounters.notFoundGraceStreak = 0;
        } catch (err) {
          const delayMs = computeOuterPollRetryDelay(err, imageJobState, imageRetryCounters, {
            allowOutageRetry: allowImageOutageRetry,
            deadline: imageDeadline,
            nowImpl,
            retryBaseDelayMs,
            pollIntervalMs,
            poll404GraceMs,
          });
          if (delayMs === null) {
            throw err;
          }
          if (delayMs > 0) await sleepImpl(delayMs);
          continue;
        }
        if (polled.fatal) return polled.fatal;
        const outcome = await handleImageState(polled.state, imageDeadline);
        if (outcome.done) return outcome.result;
        if (nowImpl() >= imageDeadline) break;
        await sleepImpl(Math.min(pollIntervalMs, Math.max(0, imageDeadline - nowImpl())));
      }
      return errorResult('TIMEOUT', `Image job ${imageJobId} timed out after ${Math.round(pollTimeoutMs / 1000)}s`, true, apiKey);
    }

    // kind === 'video'
    const quote = req.maasQuote;
    if (quote !== undefined && !validVideoQuote(quote)) {
      return errorResult('VIDEO_QUOTE_INVALID', 'Invalid video quote or idempotency key', false, apiKey);
    }
    // Keep the receipt resumable without the quote, but never substitute another paid intent.
    const quoteHash = quote && createHash('sha256')
      .update(JSON.stringify([quote.id, quote.key, quote.bodyHash, quote.expiresAt])).digest('hex');
    const videoModel = String(env.MAAS_VIDEO_MODEL || '').trim();
    if (!videoModel) {
      return errorResult('BAD_CONFIG', 'MAAS_VIDEO_MODEL is not set', false, apiKey);
    }

    const resolution = String(env.MAAS_VIDEO_RESOLUTION || '720P').trim();
    const refImagesField = String(env.MAAS_VIDEO_REF_IMAGES_FIELD || 'reference_images').trim();
    const refVideosField = String(env.MAAS_VIDEO_REF_VIDEOS_FIELD || 'reference_videos').trim();
    const refAudiosField = String(env.MAAS_VIDEO_REF_AUDIOS_FIELD || 'reference_audios').trim();

    const trimmedFirstFrame = typeof req.firstFrame === 'string' ? req.firstFrame.trim() : '';
    const trimmedLastFrame = typeof req.lastFrame === 'string' ? req.lastFrame.trim() : '';
    const hasFirstFrame = trimmedFirstFrame.length > 0;
    const hasLastFrame = trimmedLastFrame.length > 0;
    const hasRefs = refImages.length > 0 || refVideos.length > 0 || refAudios.length > 0;

    if (hasLastFrame && !hasFirstFrame) {
      return errorResult('VIDEO_REQUEST_REJECTED', 'lastFrame requires firstFrame', false, apiKey);
    }
    if ((hasFirstFrame || hasLastFrame) && hasRefs) {
      return errorResult('VIDEO_REQUEST_REJECTED', 'firstFrame/lastFrame cannot be combined with reference images, videos, or audios', false, apiKey);
    }
    if ((hasFirstFrame || hasLastFrame) && env.POPOST_GEN_FRAMES === 'false') {
      return errorResult('VIDEO_REQUEST_REJECTED', 'Exact frame locking is disabled (POPOST_GEN_FRAMES=false)', false, apiKey);
    }
    if (
      refImages.length > 0 &&
      !hasFirstFrame &&
      refImagesField === 'first_frame_image' &&
      (refVideos.length > 0 || refAudios.length > 0)
    ) {
      return errorResult(
        'VIDEO_REQUEST_REJECTED',
        'MAAS_VIDEO_REF_IMAGES_FIELD=first_frame_image cannot be combined with reference_videos or reference_audios',
        false,
        apiKey,
      );
    }
    if (refImages.length > 1 && !hasFirstFrame && refImagesField === 'first_frame_image') {
      return errorResult(
        'VIDEO_REQUEST_REJECTED',
        'MAAS_VIDEO_REF_IMAGES_FIELD=first_frame_image only accepts a single reference image',
        false,
        apiKey,
      );
    }

    const rawSeconds = Number(req.seconds);
    const duration = Number.isFinite(rawSeconds) && rawSeconds > 0 ? Math.max(1, Math.round(rawSeconds)) : 5;
    const generateAudio = req.audio === false ? false : true;
    const ratio = typeof req.aspect === 'string' && req.aspect && req.aspect !== 'adaptive' ? req.aspect : null;

    const jobFile = `${outFile}.maas-job.json`;
    const fingerprintPayload = {
      baseUrl,
      model: videoModel,
      prompt: req.prompt,
      duration,
      resolution,
      generateAudio,
      ratio,
      refImagesField,
      refVideosField,
      refAudiosField,
      firstFrame: hasFirstFrame ? fingerprintMediaRef(trimmedFirstFrame) : null,
      lastFrame: hasLastFrame ? fingerprintMediaRef(trimmedLastFrame) : null,
      images: refImages.length > 0 ? refImages.map(fingerprintMediaRef) : null,
      videos: refVideos.length > 0 ? refVideos.map(fingerprintMediaRef) : null,
      audios: refAudios.length > 0 ? refAudios.map(fingerprintMediaRef) : null,
    };
    const reqHash = createHash('sha256')
      .update(JSON.stringify(fingerprintPayload))
      .digest('hex')
      .slice(0, 16);

    const lockStaleAgeMs = Math.max(DEFAULT_LOCK_STALE_MS, pollTimeoutMs + reqTimeoutMs + 60_000);
    releaseLock = acquireJobLock(`${jobFile}.lock`, { nowImpl, staleAgeMs: lockStaleAgeMs });

    let jobId = null;
    let jobState = null;
    const videoSidecar = inspectSidecar(jobFile, reqHash, { quoteHash, allowForceRetry });
    if (
      videoSidecar.state === 'invalid' ||
      videoSidecar.state === 'corrupt' ||
      videoSidecar.state === 'submitting' ||
      videoSidecar.state === 'mismatch' ||
      videoSidecar.state === 'ready_to_download'
    ) {
      return errorResult(
        'OUTCOME_UNKNOWN',
        videoSidecar.reason || `Existing video receipt ${jobFile} cannot be overwritten safely`,
        false,
        apiKey,
      );
    }
    if (videoSidecar.state === 'resume') {
      const saved = videoSidecar.saved;
      jobId = videoSidecar.jobId;
      const savedCreatedAtMs = Date.parse(saved.createdAt);
      const savedFirstMissAtMs = Date.parse(saved.firstMissAt);
      jobState = {
        jobId,
        reqHash,
        ...(saved.quoteHash ? { quoteHash: saved.quoteHash } : {}),
        model: typeof saved.model === 'string' && saved.model ? saved.model : videoModel,
        createdAt: Number.isFinite(savedCreatedAtMs) ? saved.createdAt : new Date(nowImpl()).toISOString(),
        hasSeenJob: Boolean(saved.hasSeenJob),
        pollMisses: nonNegativeInt(saved.pollMisses, 0),
        ...(Number.isFinite(savedFirstMissAtMs) ? { firstMissAt: saved.firstMissAt } : {}),
      };
    }

    const persistJobState = (strict) => {
      try {
        writeFileAtomic(jobFile, Buffer.from(JSON.stringify(jobState, null, 2)));
      } catch (writeErr) {
        if (!strict) return;
        const msg = writeErr instanceof Error ? writeErr.message : String(writeErr);
        const err = new Error(`Upstream video job ${jobId} was submitted, but failed to persist ${jobFile}: ${msg}`);
        err.code = 'JOB_PERSIST_FAILED';
        err.retryable = false;
        throw err;
      }
    };

    let freshSubmit = false;
    let initialState = null;
    if (!jobId) {
      if (req.resumeOnly === true) {
        return errorResult('JOB_NOT_FOUND', 'No matching video receipt to resume', false, apiKey);
      }
      const body = {
        model: videoModel,
        prompt: req.prompt,
        duration,
        resolution,
        generate_audio: generateAudio,
      };
      if (ratio) {
        body.ratio = ratio;
      }
      if (hasFirstFrame) {
        body.first_frame_image = encodeRefWithTotalCap(trimmedFirstFrame);
      }
      if (hasLastFrame) {
        body.last_frame_image = encodeRefWithTotalCap(trimmedLastFrame);
      }
      if (refImages.length > 0 && !hasFirstFrame) {
        if (refImages.length === 1 && refImagesField === 'first_frame_image') {
          body.first_frame_image = encodeRefWithTotalCap(refImages[0]);
        } else {
          body[refImagesField] = refImages.map(encodeRefWithTotalCap);
        }
      }
      if (refVideos.length > 0) {
        body[refVideosField] = refVideos.map(encodeRefWithTotalCap);
      }
      if (refAudios.length > 0) {
        body[refAudiosField] = refAudios.map(encodeRefWithTotalCap);
      }

      if (quote) {
        if (createHash('sha256').update(JSON.stringify(body)).digest('hex') !== quote.bodyHash) {
          return errorResult('VIDEO_QUOTE_CHANGED', 'Video inputs differ from the confirmed quote', false, apiKey);
        }
        body.quote_id = quote.id;
      }
      const submitBody = JSON.stringify(body);
      if (quote && Date.parse(quote.expiresAt) <= nowImpl()) {
        return errorResult('VIDEO_QUOTE_EXPIRED', 'Video quote expired before submission', false, apiKey);
      }
      const submitHeaders = quote || sendIdempotencyKey
        ? { ...jsonHeaders, 'Idempotency-Key': quote?.key ?? reqHash }
        : jsonHeaders;
      writeFileAtomic(
        jobFile,
        Buffer.from(
          JSON.stringify(
            {
              state: 'submitting',
              reqHash,
              ...(quoteHash ? { quoteHash } : {}),
              model: videoModel,
              pid: process.pid,
              createdAt: new Date(nowImpl()).toISOString(),
            },
            null,
            2,
          ),
        ),
      );
      let res;
      try {
        res = await fetchSafe(`${baseUrl}/v1/${quote ? 'video' : 'videos'}/generations`, {
          method: 'POST',
          headers: submitHeaders,
          body: submitBody,
        }, quote ? { maxRedirects: 0 } : {});
      } catch (err) {
        if (err && typeof err === 'object' && err.retryable === false) {
          return errorResult(
            'OUTCOME_UNKNOWN',
            `Video submit failed (submitting sentinel preserved at ${jobFile}; check upstream history before removing it or retrying with MAAS_FORCE_RETRY=1): ${formatErrorDetail(err)}`,
            false,
            apiKey,
          );
        }
        if (isPreConnectError(err)) {
          removeIfExists(jobFile);
          return errorResult(
            err?.code || 'CONNECT_FAILED',
            `Video submit could not connect: ${err instanceof Error ? err.message : String(err)}`,
            !quote,
            apiKey,
          );
        }
        return errorResult(
          'OUTCOME_UNKNOWN',
          `Video submit outcome unknown (not safe to retry automatically; check upstream history): ${err instanceof Error ? err.message : String(err)}`,
          false,
          apiKey,
        );
      }
      if (!res.ok) {
        const errText = await readResponseTextLimited(res, jsonMaxBytes).catch(() => '');
        if (isAmbiguousSubmitStatus(res.status)) {
          return errorResult(
            'OUTCOME_UNKNOWN',
            `Video submit failed with HTTP ${res.status} (outcome unknown — check upstream history before retrying): ${safeSnippet(errText, 1000, apiKey)}`,
            false,
            apiKey,
          );
        }
        removeIfExists(jobFile);
        return errorResult(
          `HTTP_${res.status}`,
          `Video submit failed (${res.status}): ${safeSnippet(errText, 1000, apiKey)}`,
          !quote && res.status === 429,
          apiKey,
        );
      }
      let text;
      try {
        text = await readResponseTextLimited(res, jsonMaxBytes);
      } catch (err) {
        return errorResult(
          'OUTCOME_UNKNOWN',
          `Video submit returned HTTP ${res.status} but reading the body failed (check upstream history before retrying): ${formatErrorDetail(err)}`,
          false,
          apiKey,
        );
      }

      let created;
      try {
        created = JSON.parse(text);
      } catch {
        return errorResult(
          'OUTCOME_UNKNOWN',
          `Video submit returned HTTP ${res.status} with non-JSON body (BAD_RESPONSE; check upstream history before retrying): ${safeSnippet(text, 200, apiKey)}`,
          false,
          apiKey,
        );
      }
      const rawSubmitStatus = typeof created?.status === 'string' ? created.status.trim().toLowerCase() : '';
      if (TERMINAL_FAIL_STATES.has(rawSubmitStatus)) {
        removeIfExists(jobFile);
        const errPayload = JSON.stringify(created?.error || created);
        const code = isContentRejected(rawSubmitStatus, errPayload) ? 'CONTENT_REJECTED' : 'VIDEO_FAILED';
        return errorResult(code, `Video submit failed: ${safeSnippet(errPayload, 1000, apiKey)}`, false, apiKey);
      }
      jobId = extractJobId(created);
      if (!jobId) {
        return errorResult(
          'NO_JOB_ID',
          `Missing job_id in video submit response (submitting sentinel preserved at ${jobFile}; check upstream history before removing it or retrying with MAAS_FORCE_RETRY=1): ${safeSnippet(text, 200, apiKey)}`,
          false,
          apiKey,
        );
      }

      jobState = {
        jobId,
        reqHash,
        ...(quoteHash ? { quoteHash } : {}),
        model: videoModel,
        createdAt: new Date(nowImpl()).toISOString(),
        hasSeenJob: false,
        pollMisses: 0,
      };
      persistJobState(true);
      freshSubmit = true;
      initialState = created;
    }

    const quoted = Boolean(jobState.quoteHash);
    const jobUrl = `${baseUrl}/v1/${quoted ? 'video/jobs' : 'videos/generations'}/${encodeURIComponent(jobId)}`;
    const pollOnce = async (deadline) =>
      withTransientRetry(
        async () => {
          const res = await fetchSafe(
            jobUrl,
            {
              method: 'GET',
              headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
            },
            { deadline },
          );
          if (res.status === 410) {
            const text = await readResponseTextLimited(res, jsonMaxBytes).catch(() => '');
            removeIfExists(jobFile);
            return {
              fatal: errorResult(
                'JOB_NOT_FOUND',
                `Video job ${jobId} is no longer available (HTTP 410): ${safeSnippet(text, 1000, apiKey)}`,
                false,
                apiKey,
              ),
            };
          }
          if (res.status === 404) {
            const text = await readResponseTextLimited(res, jsonMaxBytes).catch(() => '');
            jobState.pollMisses = nonNegativeInt(jobState.pollMisses, 0) + 1;
            if (!jobState.firstMissAt) {
              jobState.firstMissAt = new Date(nowImpl()).toISOString();
            }
            const firstMissAtMs = Date.parse(jobState.firstMissAt);
            const missAgeMs = Number.isFinite(firstMissAtMs) ? nowImpl() - firstMissAtMs : poll404GraceMs;
            // Require >=3 misses AND grace elapsed from first miss even before the first HTTP 200.
            const shouldDelete = jobState.pollMisses >= 3 && missAgeMs >= poll404GraceMs;
            if (shouldDelete) {
              removeIfExists(jobFile);
              return {
                fatal: errorResult(
                  'JOB_NOT_FOUND',
                  `Video job ${jobId} is no longer available (HTTP 404): ${safeSnippet(text, 1000, apiKey)}`,
                  false,
                  apiKey,
                ),
              };
            }
            persistJobState(false);
            const snippet = safeSnippet(text, 1000, apiKey);
            const retryAfterMs = parseRetryAfterMs(res.headers?.get?.('retry-after'), nowImpl());
            const err = createHttpError(
              404,
              `Video job ${jobId} not yet visible (HTTP 404, miss ${jobState.pollMisses})${snippet ? `: ${snippet}` : ''}`,
              retryAfterMs,
            );
            err.code = 'JOB_NOT_FOUND';
            err.retryable = true;
            throw err;
          }
          if (!res.ok) {
            const text = await readResponseTextLimited(res, jsonMaxBytes).catch(() => '');
            const snippet = safeSnippet(text, 1000, apiKey);
            if (!isTransientHttpStatus(res.status)) {
              return {
                fatal: errorResult(`HTTP_${res.status}`, `Video poll failed (${res.status}): ${snippet}`, false, apiKey),
              };
            }
            const retryAfterMs = parseRetryAfterMs(res.headers?.get?.('retry-after'), nowImpl());
            throw createHttpError(res.status, `Poll HTTP ${res.status}: ${snippet}`, retryAfterMs);
          }
          const text = await readResponseTextLimited(res, jsonMaxBytes);
          let parsed;
          try {
            parsed = JSON.parse(text);
          } catch {
            return {
              fatal: errorResult('BAD_RESPONSE', `Video poll response is not valid JSON: ${safeSnippet(text, 200, apiKey)}`, false, apiKey),
            };
          }
          if (!jobState.hasSeenJob || jobState.pollMisses !== 0 || jobState.firstMissAt) {
            jobState.hasSeenJob = true;
            jobState.pollMisses = 0;
            delete jobState.firstMissAt;
            persistJobState(false);
          }
          return { state: parsed };
        },
        {
          maxAttempts: retryMaxAttempts,
          baseDelayMs: retryBaseDelayMs,
          sleepImpl,
          nowImpl,
          deadline,
          shouldRetry: (err) => {
            if (!err || typeof err !== 'object') return false;
            if (err.retryable === false) return false;
            if (err.retryable === true) return true;
            if (typeof err.status === 'number') return isTransientHttpStatus(err.status);
            return isTransientNetworkError(err);
          },
        },
      );

    const handleState = async (state, deadline) => {
      const rawStatus = typeof state?.status === 'string' ? state.status.trim().toLowerCase() : '';
      if (TERMINAL_FAIL_STATES.has(rawStatus)) {
        removeIfExists(jobFile);
        const errPayload = JSON.stringify(state?.error || state);
        const code = isContentRejected(rawStatus, errPayload) ? 'CONTENT_REJECTED' : 'VIDEO_FAILED';
        return {
          done: true,
          result: errorResult(code, `Video job ${jobId} failed: ${safeSnippet(errPayload, 1000, apiKey)}`, false, apiKey),
        };
      }
      const videoUrl = extractMediaUrl(state, 'video_url') ||
        (quoted && TERMINAL_SUCCESS_STATES.has(rawStatus) ? `${jobUrl}/result` : '');
      if (videoUrl && (TERMINAL_SUCCESS_STATES.has(rawStatus) || rawStatus === '')) {
        try {
          await downloadTo(videoUrl, outFile, 'video', deadline);
        } catch (err) {
          return {
            done: true,
            result: errorResult(
              'OUTCOME_UNKNOWN',
              `Video job ${jobId} succeeded but downloading the result failed (job state preserved; do not re-submit automatically): ${formatErrorDetail(err)}`,
              false,
              apiKey,
            ),
          };
        }
        removeIfExists(jobFile);
        const credits = extractCredits(state);
        return {
          done: true,
          result: {
            exitCode: 0,
            stdout: JSON.stringify({ ...(credits !== undefined ? { credits } : {}), task: jobId, ...(quoted ? { quoted } : {}) }),
            stderr: '',
          },
        };
      }
      if (TERMINAL_SUCCESS_STATES.has(rawStatus)) {
        return {
          done: true,
          result: errorResult(
            'NO_RESULT',
            `Video job ${jobId} finished (${rawStatus}) without a video_url (job state preserved; do not re-submit automatically)`,
            false,
            apiKey,
          ),
        };
      }
      return { done: false, status: rawStatus || 'processing' };
    };

    if (noWait) {
      const noWaitDeadline = nowImpl() + reqTimeoutMs;
      if (freshSubmit) {
        const outcome = await handleState(initialState, noWaitDeadline);
        if (outcome.done) return outcome.result;
        return {
          exitCode: 4,
          stdout: JSON.stringify({ pending: { task: jobId, state: outcome.status } }),
          stderr: '',
        };
      }
      const polled = await pollOnce(noWaitDeadline);
      if (polled.fatal) return polled.fatal;
      const outcome = await handleState(polled.state, noWaitDeadline);
      if (outcome.done) return outcome.result;
      return {
        exitCode: 4,
        stdout: JSON.stringify({ pending: { task: jobId, state: outcome.status } }),
        stderr: '',
      };
    }

    const deadline = nowImpl() + pollTimeoutMs;
    if (freshSubmit && initialState) {
      const outcome = await handleState(initialState, deadline);
      if (outcome.done) return outcome.result;
    }
    const allowOuterOutageRetry = retryMaxAttempts > 1;
    const retryCounters = { outageStreak: 0, notFoundGraceStreak: 0 };
    while (nowImpl() < deadline) {
      let polled;
      try {
        polled = await pollOnce(deadline);
        retryCounters.outageStreak = 0;
        retryCounters.notFoundGraceStreak = 0;
      } catch (err) {
        const delayMs = computeOuterPollRetryDelay(err, jobState, retryCounters, {
          allowOutageRetry: allowOuterOutageRetry,
          deadline,
          nowImpl,
          retryBaseDelayMs,
          pollIntervalMs,
          poll404GraceMs,
        });
        if (delayMs === null) {
          throw err;
        }
        if (delayMs > 0) {
          await sleepImpl(delayMs);
        }
        continue;
      }
      if (polled.fatal) return polled.fatal;
      const outcome = await handleState(polled.state, deadline);
      if (outcome.done) return outcome.result;
      if (nowImpl() >= deadline) break;
      await sleepImpl(Math.min(pollIntervalMs, Math.max(0, deadline - nowImpl())));
    }

    return errorResult('TIMEOUT', `Video job ${jobId} timed out after ${Math.round(pollTimeoutMs / 1000)}s`, true, apiKey);
  } catch (err) {
    const retryable =
      err && typeof err === 'object' && typeof err.retryable === 'boolean'
        ? err.retryable
        : isTransientNetworkError(err);
    const code =
      err && typeof err === 'object' && typeof err.code === 'string'
        ? err.code
        : 'ADAPTER_ERROR';
    return errorResult(code, err instanceof Error ? err.message : String(err), retryable, apiKey);
  } finally {
    if (releaseLock) releaseLock();
  }
}

if (isMainModule(import.meta.url, process.argv[1])) {
  registerSignalCleanup();
  runGenerator(process.argv.slice(2), process.env)
    .then((res) => {
      if (res.stderr) process.stderr.write(`${res.stderr}\n`);
      if (res.stdout) process.stdout.write(`${res.stdout}\n`);
      process.exitCode = res.exitCode;
    })
    .catch((err) => {
      const apiKey = String(process.env.MAAS_API_KEY || '').trim();
      process.stderr.write(`${redactSecret(err instanceof Error ? err.message : String(err), apiKey)}\n`);
      process.exitCode = 1;
    });
}
