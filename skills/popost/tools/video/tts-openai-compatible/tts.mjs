#!/usr/bin/env node
/**
 * Generic OpenAI-compatible speaker for the POPOST_TTS_CMD contract:
 *   <cmd> <text.txt> <out.wav> [voice] [speed]
 *
 * Supports both synchronous audio responses and asynchronous audio jobs
 * (e.g. zero-shot voice cloning returning {"id": "...", "status": "processing"}
 * polled at GET /v1/audio/jobs/{id} and downloaded at GET /v1/audio/jobs/{id}/result).
 *
 * Environment variables (no vendor URLs, model names or keys are hard-coded):
 *   MAAS_BASE_URL             Base URL (e.g. https://your-maas.example)
 *   MAAS_API_KEY              Bearer token (never echoed in errors)
 *   MAAS_TTS_MODEL            TTS / voice-clone model id for POST /v1/audio/speech
 *   MAAS_TTS_VOICE            Default voice id when no reference audio is used (default: alloy)
 *   MAAS_TTS_REF_AUDIO        Optional local audio path or data/http(s) URL for zero-shot voice cloning
 *   MAAS_TTS_REF_TEXT         Optional transcript of MAAS_TTS_REF_AUDIO (switches to prompt_audio + prompt_text)
 *   MAAS_REQUEST_TIMEOUT_MS   Per-HTTP-call timeout in ms (default: 60000)
 *   MAAS_POLL_INTERVAL_MS     Async audio job poll interval in ms (default: 1500)
 *   MAAS_POLL_TIMEOUT_MS      Total async audio job wait budget in ms (default: 180000)
 *   MAAS_404_GRACE_MS         Grace window in ms to retry poll 404s before deleting sidecar (default: 30000, max: 300000)
 *   MAAS_RETRY_MAX_ATTEMPTS   Max attempts for transient poll/download retries (default: 4)
 *   MAAS_RETRY_BASE_DELAY_MS  Base backoff delay in ms for transient retries (default: min(500, pollIntervalMs))
 *   MAAS_MAX_JSON_BYTES       Max bytes for JSON/error responses (default: 2097152)
 *   MAAS_SEND_IDEMPOTENCY_KEY When "1", send Idempotency-Key: <reqHash> on POST submits
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { extname } from 'node:path';
import {
  DEFAULT_LOCK_STALE_MS,
  DEFAULT_MAX_DOWNLOAD_BYTES,
  DEFAULT_MAX_JSON_BYTES,
  DEFAULT_MAX_TOTAL_UPLOAD_BYTES,
  DEFAULT_MAX_UPLOAD_BYTES,
  MAX_SAFE_TEXT_BYTES,
  TERMINAL_FAIL_STATES,
  TERMINAL_SUCCESS_STATES,
  acquireJobLock,
  createHttpError,
  decodeBase64MediaLimited,
  extractBase64,
  extractJobId,
  extractMediaUrl,
  fetchWithSafeRedirects,
  fingerprintMediaRef,
  inspectSidecar,
  isMainModule,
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
  sha256File,
  toDataUri,
  validateMediaResponse,
  withTransientRetry,
  writeFileAtomic,
} from '../openai-compat-shared.mjs';

export { normalizeBaseUrl, redactSecret };

const MAX_OUTAGE_ERROR_STREAK = 60;
const MAX_404_GRACE_STREAK = 60;
const MAX_OUTAGE_DELAY_MS = 30_000;

const TTS_FORMAT_BY_EXT = Object.freeze({
  '.mp3': 'mp3',
  '.m4a': 'm4a',
  '.flac': 'flac',
  '.ogg': 'ogg',
  '.aac': 'aac',
  '.opus': 'opus',
  '.wav': 'wav',
});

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

export function toAudioDataUri(filePath, opts = {}) {
  return toDataUri(filePath, 'audio/wav', opts);
}

/**
 * Execute one TTS / voice-clone invocation. Pure return value `{ exitCode, stderr }` supports direct unit testing.
 */
export async function runTts(argv, env = process.env, deps = {}) {
  const fetchImpl = deps.fetchImpl || globalThis.fetch;
  const sleepImpl = deps.sleepImpl || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const nowImpl = deps.nowImpl || (() => Date.now());

  const [textFile, outWav, voiceArg, speedArg] = argv;
  if (!textFile || !outWav) {
    return { exitCode: 1, stderr: 'Usage: tts.mjs <text.txt> <out.wav> [voice] [speed]' };
  }

  const apiKey = String(env.MAAS_API_KEY || '').trim();
  if (!apiKey) {
    return { exitCode: 1, stderr: 'MAAS_API_KEY is not set' };
  }

  const baseUrl = normalizeBaseUrl(env.MAAS_BASE_URL);
  if (!baseUrl) {
    return { exitCode: 1, stderr: 'MAAS_BASE_URL must be a valid http(s) URL' };
  }

  const model = String(env.MAAS_TTS_MODEL || '').trim();
  if (!model) {
    return { exitCode: 1, stderr: 'MAAS_TTS_MODEL is not set' };
  }

  let input;
  try {
    input = readFileSync(textFile, 'utf8').trim();
  } catch (err) {
    return {
      exitCode: 1,
      stderr: redactSecret(`Failed to read text file: ${err instanceof Error ? err.message : String(err)}`, apiKey),
    };
  }
  if (!input) {
    return { exitCode: 1, stderr: 'Input text file is empty' };
  }

  const refAudioRaw = String(env.MAAS_TTS_REF_AUDIO || '').trim();
  const refText = String(env.MAAS_TTS_REF_TEXT || '').trim();
  const defaultVoice = String(env.MAAS_TTS_VOICE || '').trim() || 'alloy';
  const voice = !voiceArg || voiceArg === 'default' || voiceArg.startsWith('popost:') ? defaultVoice : voiceArg;

  const parsedSpeed = speedArg !== undefined && speedArg !== '' ? Number(speedArg) : undefined;
  const speed = parsedSpeed !== undefined && Number.isFinite(parsedSpeed) && parsedSpeed > 0 ? parsedSpeed : undefined;
  const timeoutMs = positiveInt(env.MAAS_REQUEST_TIMEOUT_MS, 60_000);
  const pollIntervalMs = positiveInt(env.MAAS_POLL_INTERVAL_MS, 1_500);
  const pollTimeoutMs = positiveInt(env.MAAS_POLL_TIMEOUT_MS, 180_000);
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
  const responseFormat = TTS_FORMAT_BY_EXT[extname(outWav).toLowerCase()] || 'wav';

  let refAudioFingerprint = null;
  if (refAudioRaw) {
    try {
      if (/^https?:\/\//i.test(refAudioRaw) || /^data:/i.test(refAudioRaw)) {
        refAudioFingerprint = fingerprintMediaRef(refAudioRaw);
      } else {
        refAudioFingerprint = `file:${extname(refAudioRaw).toLowerCase()}:${sha256File(refAudioRaw)}`;
      }
    } catch (err) {
      return {
        exitCode: 1,
        stderr: redactSecret(`Failed to read reference audio: ${err instanceof Error ? err.message : String(err)}`, apiKey),
      };
    }
  }

  const jobFile = `${outWav}.maas-job.json`;
  const reqHash = createHash('sha256')
    .update(
      JSON.stringify({
        baseUrl,
        model,
        text: input,
        voice: refAudioRaw ? null : voice,
        refAudio: refAudioFingerprint,
        promptText: refAudioRaw ? refText : null,
        responseFormat,
        speed: speed ?? null,
      }),
    )
    .digest('hex')
    .slice(0, 16);

  const fetchSafe = (url, init = {}, opts = {}) =>
    fetchWithSafeRedirects(fetchImpl, url, init, {
      baseUrl,
      apiKey,
      timeoutMs,
      deadline: opts.deadline,
      nowImpl,
      isDownload: Boolean(opts.isDownload),
    });

  const downloadAudio = async (rawAudioUrl, deadline) => {
    const resolvedUrl = resolveDownloadUrl(rawAudioUrl, baseUrl);
    const effectiveDeadline =
      typeof deadline === 'number' && Number.isFinite(deadline)
        ? deadline
        : nowImpl() + timeoutMs;
    await withTransientRetry(
      async () => {
        const dlRes = await fetchSafe(resolvedUrl, { method: 'GET' }, { deadline: effectiveDeadline, isDownload: true });
        if (!dlRes.ok) {
          const errText = await readResponseTextLimited(dlRes, jsonMaxBytes).catch(() => '');
          const errSnippet = safeSnippet(errText, 1000, apiKey);
          const retryAfterMs = parseRetryAfterMs(dlRes.headers?.get?.('retry-after'), nowImpl());
          throw createHttpError(
            dlRes.status,
            `TTS audio download failed HTTP ${dlRes.status}${errSnippet ? `: ${errSnippet}` : ''}`,
            retryAfterMs,
          );
        }
        const buf = await readResponseBytesLimited(dlRes, downloadMaxBytes);
        validateMediaResponse(dlRes, buf, 'audio', apiKey);
        writeFileAtomic(outWav, buf);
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

  const writeBase64Audio = (rawB64) => {
    if (!/[^\s=]/.test(rawB64)) {
      const err = new Error('TTS response decoded to an empty audio buffer');
      err.code = 'INVALID_MEDIA_RESPONSE';
      err.retryable = false;
      throw err;
    }
    const buf = decodeBase64MediaLimited(rawB64, downloadMaxBytes);
    validateMediaResponse(null, buf, 'audio', apiKey);
    writeFileAtomic(outWav, buf);
  };

  let releaseLock = null;
  let receiptPersisted = false;
  try {
    const lockStaleAgeMs = Math.max(DEFAULT_LOCK_STALE_MS, pollTimeoutMs + timeoutMs + 60_000);
    releaseLock = acquireJobLock(`${jobFile}.lock`, { nowImpl, staleAgeMs: lockStaleAgeMs });

    let jobId = null;
    let jobState = null;
    let readyTtsDownload = null;
    const ttsSidecar = inspectSidecar(jobFile, reqHash, { allowForceRetry });
    if (
      ttsSidecar.state === 'invalid' ||
      ttsSidecar.state === 'corrupt' ||
      ttsSidecar.state === 'submitting' ||
      ttsSidecar.state === 'mismatch'
    ) {
      return {
        exitCode: 1,
        stderr: redactSecret(`OUTCOME_UNKNOWN: ${ttsSidecar.reason}`, apiKey),
      };
    }
    if (ttsSidecar.state === 'ready_to_download') {
      readyTtsDownload = ttsSidecar.saved;
      receiptPersisted = true;
    } else if (ttsSidecar.state === 'resume') {
      const saved = ttsSidecar.saved;
      jobId = ttsSidecar.jobId;
      receiptPersisted = true;
      const savedCreatedAtMs = Date.parse(saved.createdAt);
      const savedFirstMissAtMs = Date.parse(saved.firstMissAt);
      jobState = {
        jobId,
        reqHash,
        model: typeof saved.model === 'string' && saved.model ? saved.model : model,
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
        const err = new Error(`Upstream TTS job ${jobId} was submitted, but failed to persist ${jobFile}: ${msg}`);
        err.code = 'JOB_PERSIST_FAILED';
        err.retryable = false;
        throw err;
      }
    };

    if (readyTtsDownload) {
      const savedTaskId = extractJobId({ job_id: readyTtsDownload.jobId });
      if (readyTtsDownload.mediaUrl) {
        try {
          await downloadAudio(readyTtsDownload.mediaUrl, nowImpl() + timeoutMs);
          removeIfExists(jobFile);
          return { exitCode: 0, stderr: '' };
        } catch (err) {
          const status = err && typeof err === 'object' ? err.status : undefined;
          if (!savedTaskId || (status !== 403 && status !== 404 && status !== 410)) {
            return {
              exitCode: 1,
              stderr: redactSecret(
                `TTS audio download retry failed (OUTCOME_UNKNOWN: receipt preserved at ${jobFile}; do not re-submit automatically): ${formatErrorDetail(err)}`,
                apiKey,
              ),
            };
          }
        }
      }
      if (savedTaskId) {
        const savedCreatedAtMs = Date.parse(readyTtsDownload.createdAt);
        jobId = savedTaskId;
        jobState = {
          jobId: savedTaskId,
          reqHash,
          model: typeof readyTtsDownload.model === 'string' && readyTtsDownload.model ? readyTtsDownload.model : model,
          createdAt: Number.isFinite(savedCreatedAtMs) ? readyTtsDownload.createdAt : new Date(nowImpl()).toISOString(),
          ...(readyTtsDownload.mediaUrl ? { mediaUrl: readyTtsDownload.mediaUrl } : {}),
          fallbackFromReady: true,
          hasSeenJob: false,
          pollMisses: 0,
        };
      }
    }

    if (!jobId) {
      const body = {
        model,
        input,
        response_format: responseFormat,
        ...(speed !== undefined ? { speed } : {}),
      };

      if (refAudioRaw) {
        let audioPayload;
        try {
          audioPayload = toAudioDataUri(refAudioRaw, { maxBytes: uploadMaxBytes });
          const payloadBytes = Buffer.byteLength(audioPayload, 'utf8');
          if (payloadBytes > totalUploadMaxBytes) {
            throw makeMediaTooLargeError(payloadBytes, totalUploadMaxBytes, 'total upload');
          }
        } catch (err) {
          return {
            exitCode: 1,
            stderr: redactSecret(`Failed to read reference audio: ${err instanceof Error ? err.message : String(err)}`, apiKey),
          };
        }
        if (refText) {
          body.prompt_audio = audioPayload;
          body.prompt_text = refText;
        } else {
          body.ref_audio = audioPayload;
        }
      } else {
        body.voice = voice;
      }

      const submitHeaders = {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        ...(sendIdempotencyKey ? { 'Idempotency-Key': reqHash } : {}),
      };
      writeFileAtomic(
        jobFile,
        Buffer.from(
          JSON.stringify(
            {
              state: 'submitting',
              reqHash,
              model,
              pid: process.pid,
              createdAt: new Date(nowImpl()).toISOString(),
            },
            null,
            2,
          ),
        ),
      );
      receiptPersisted = true;
      let res;
      try {
        res = await fetchSafe(`${baseUrl}/v1/audio/speech`, {
          method: 'POST',
          headers: submitHeaders,
          body: JSON.stringify(body),
        });
      } catch (err) {
        if (err && typeof err === 'object' && err.retryable === false) {
          return {
            exitCode: 1,
            stderr: redactSecret(
              `TTS submit failed (OUTCOME_UNKNOWN: outcome unknown — check upstream history before retrying; submitting sentinel preserved at ${jobFile}, remove it after reconciliation or retry with MAAS_FORCE_RETRY=1): ${formatErrorDetail(err)}`,
              apiKey,
            ),
          };
        }
        if (isPreConnectError(err)) {
          removeIfExists(jobFile);
          receiptPersisted = false;
          return {
            exitCode: 1,
            stderr: redactSecret(`TTS submit could not connect: ${formatErrorDetail(err)}`, apiKey),
          };
        }
        return {
          exitCode: 1,
          stderr: redactSecret(
            `TTS submit failed (OUTCOME_UNKNOWN: outcome unknown — check upstream history before retrying; submitting sentinel preserved at ${jobFile}): ${formatErrorDetail(err)}`,
            apiKey,
          ),
        };
      }

      if (!res.ok) {
        const errRaw = await readResponseTextLimited(res, jsonMaxBytes).catch(() => '');
        if (isAmbiguousSubmitStatus(res.status)) {
          return {
            exitCode: 1,
            stderr: `TTS failed HTTP ${res.status} (OUTCOME_UNKNOWN: outcome unknown — check upstream history before retrying; submitting sentinel preserved at ${jobFile}): ${safeSnippet(errRaw, 1000, apiKey)}`,
          };
        }
        removeIfExists(jobFile);
        receiptPersisted = false;
        return { exitCode: 1, stderr: `TTS failed HTTP ${res.status}: ${safeSnippet(errRaw, 1000, apiKey)}` };
      }

      const contentType = String(res.headers.get('content-type') || '').toLowerCase();
      const mime = contentType.split(';')[0].trim();
      if (mime !== 'application/json' && !mime.endsWith('+json')) {
        try {
          const buf = await readResponseBytesLimited(res, downloadMaxBytes);
          validateMediaResponse(res, buf, 'audio', apiKey);
          writeFileAtomic(outWav, buf);
        } catch (err) {
          return {
            exitCode: 1,
            stderr: redactSecret(
              `TTS returned HTTP ${res.status} but reading or saving the audio failed (OUTCOME_UNKNOWN: outcome unknown — check upstream history before retrying; submitting sentinel preserved at ${jobFile}): ${formatErrorDetail(err)}`,
              apiKey,
            ),
          };
        }
        removeIfExists(jobFile);
        receiptPersisted = false;
        return { exitCode: 0, stderr: '' };
      }

      // Asynchronous audio task (e.g. voice-clone models returning {"id": "...", "status": "processing"})
      // or JSON envelope containing b64_json / audio_url audio
      let text;
      try {
        text = await readResponseTextLimited(res, b64EnvelopeMaxBytes);
      } catch (err) {
        return {
          exitCode: 1,
          stderr: redactSecret(
            `TTS submit returned HTTP ${res.status} but reading the body failed (OUTCOME_UNKNOWN: outcome unknown — check upstream history before retrying; submitting sentinel preserved at ${jobFile}): ${formatErrorDetail(err)}`,
            apiKey,
          ),
        };
      }
      let created;
      try {
        created = JSON.parse(text);
      } catch {
        return {
          exitCode: 1,
          stderr: `TTS JSON response is invalid (HTTP ${res.status}, OUTCOME_UNKNOWN: outcome unknown — check upstream history before retrying; submitting sentinel preserved at ${jobFile}): ${safeSnippet(text, 200, apiKey)}`,
        };
      }

      const createdStatus = typeof created?.status === 'string' ? created.status.trim().toLowerCase() : '';
      if (TERMINAL_FAIL_STATES.has(createdStatus)) {
        removeIfExists(jobFile);
        receiptPersisted = false;
        return { exitCode: 1, stderr: `TTS request failed: ${safeSnippet(JSON.stringify(created?.error || created), 1000, apiKey)}` };
      }

      const inlineB64 = extractBase64(created);
      if (inlineB64 && (!createdStatus || TERMINAL_SUCCESS_STATES.has(createdStatus))) {
        try {
          writeBase64Audio(inlineB64);
        } catch (err) {
          return {
            exitCode: 1,
            stderr: redactSecret(
              `TTS audio was generated but decoding or saving b64_json failed (OUTCOME_UNKNOWN: outcome unknown — check upstream history before retrying; submitting sentinel preserved at ${jobFile}): ${formatErrorDetail(err)}`,
              apiKey,
            ),
          };
        }
        removeIfExists(jobFile);
        receiptPersisted = false;
        return { exitCode: 0, stderr: '' };
      }

      const inlineUrl = extractMediaUrl(created, 'audio_url');
      if (inlineUrl && (!createdStatus || TERMINAL_SUCCESS_STATES.has(createdStatus))) {
        const taskId = extractJobId(created);
        writeFileAtomic(
          jobFile,
          Buffer.from(
            JSON.stringify(
              {
                state: 'ready_to_download',
                reqHash,
                model,
                ...(taskId ? { jobId: taskId } : {}),
                mediaUrl: inlineUrl,
                createdAt: new Date(nowImpl()).toISOString(),
              },
              null,
              2,
            ),
          ),
        );
        try {
          await downloadAudio(inlineUrl, nowImpl() + timeoutMs);
        } catch (err) {
          return {
            exitCode: 1,
            stderr: redactSecret(
              `TTS audio was generated but downloading the result failed (OUTCOME_UNKNOWN: outcome unknown — check upstream history before retrying; receipt preserved at ${jobFile}): ${formatErrorDetail(err)}`,
              apiKey,
            ),
          };
        }
        removeIfExists(jobFile);
        return { exitCode: 0, stderr: '' };
      }

      jobId = extractJobId(created);
      if (!jobId) {
        return {
          exitCode: 1,
          stderr: `TTS JSON response missing job id (OUTCOME_UNKNOWN: outcome unknown — check upstream history before retrying; submitting sentinel preserved at ${jobFile}, remove it after reconciliation or retry with MAAS_FORCE_RETRY=1): ${safeSnippet(text, 200, apiKey)}`,
        };
      }

      jobState = {
        jobId,
        reqHash,
        model,
        createdAt: new Date(nowImpl()).toISOString(),
        hasSeenJob: false,
        pollMisses: 0,
      };
      persistJobState(true);
    }

    const deadline = nowImpl() + pollTimeoutMs;

    const pollOnce = async () =>
      withTransientRetry(
        async () => {
          const pollRes = await fetchSafe(
            `${baseUrl}/v1/audio/jobs/${encodeURIComponent(jobId)}`,
            {
              method: 'GET',
              headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
            },
            { deadline },
          );
          if (pollRes.status === 410) {
            const pollText = await readResponseTextLimited(pollRes, jsonMaxBytes).catch(() => '');
            if (jobState.fallbackFromReady) {
              return {
                fatal: {
                  exitCode: 1,
                  stderr: `TTS download fallback poll returned HTTP 410 (OUTCOME_UNKNOWN: outcome unknown — check upstream history before retrying; receipt preserved at ${jobFile}): ${safeSnippet(pollText, 1000, apiKey)}`,
                },
              };
            }
            removeIfExists(jobFile);
            return {
              fatal: {
                exitCode: 1,
                stderr: `TTS job ${jobId} is no longer available (HTTP 410): ${safeSnippet(pollText, 1000, apiKey)}`,
              },
            };
          }
          if (pollRes.status === 404) {
            const pollText = await readResponseTextLimited(pollRes, jsonMaxBytes).catch(() => '');
            jobState.pollMisses = nonNegativeInt(jobState.pollMisses, 0) + 1;
            if (!jobState.firstMissAt) {
              jobState.firstMissAt = new Date(nowImpl()).toISOString();
            }
            const firstMissAtMs = Date.parse(jobState.firstMissAt);
            const missAgeMs = Number.isFinite(firstMissAtMs) ? nowImpl() - firstMissAtMs : poll404GraceMs;
            // Require >=3 misses AND grace elapsed from first miss even before the first HTTP 200.
            const shouldDelete = jobState.pollMisses >= 3 && missAgeMs >= poll404GraceMs;
            if (shouldDelete) {
              if (jobState.fallbackFromReady) {
                return {
                  fatal: {
                    exitCode: 1,
                    stderr: `TTS download fallback poll returned HTTP 404 (OUTCOME_UNKNOWN: outcome unknown — check upstream history before retrying; receipt preserved at ${jobFile}): ${safeSnippet(pollText, 1000, apiKey)}`,
                  },
                };
              }
              removeIfExists(jobFile);
              return {
                fatal: {
                  exitCode: 1,
                  stderr: `TTS job ${jobId} is no longer available (HTTP 404): ${safeSnippet(pollText, 1000, apiKey)}`,
                },
              };
            }
            if (!jobState.fallbackFromReady) persistJobState(false);
            const snippet = safeSnippet(pollText, 1000, apiKey);
            const retryAfterMs = parseRetryAfterMs(pollRes.headers?.get?.('retry-after'), nowImpl());
            const err = createHttpError(
              404,
              `TTS job ${jobId} not yet visible (HTTP 404, miss ${jobState.pollMisses})${snippet ? `: ${snippet}` : ''}`,
              retryAfterMs,
            );
            err.code = 'JOB_NOT_FOUND';
            err.retryable = true;
            throw err;
          }
          if (!pollRes.ok) {
            const pollText = await readResponseTextLimited(pollRes, jsonMaxBytes).catch(() => '');
            const snippet = safeSnippet(pollText, 1000, apiKey);
            if (!isTransientHttpStatus(pollRes.status)) {
              return {
                fatal: {
                  exitCode: 1,
                  stderr: `TTS poll failed HTTP ${pollRes.status} (OUTCOME_UNKNOWN: outcome unknown — check upstream history before retrying; receipt preserved at ${jobFile}): ${snippet}`,
                },
              };
            }
            const retryAfterMs = parseRetryAfterMs(pollRes.headers?.get?.('retry-after'), nowImpl());
            throw createHttpError(pollRes.status, `TTS poll failed HTTP ${pollRes.status}: ${snippet}`, retryAfterMs);
          }

          const pollText = await readResponseTextLimited(pollRes, b64EnvelopeMaxBytes);
          let state;
          try {
            state = JSON.parse(pollText);
          } catch {
            return {
              fatal: {
                exitCode: 1,
                stderr: `TTS poll response is not valid JSON (OUTCOME_UNKNOWN: outcome unknown — check upstream history before retrying; receipt preserved at ${jobFile}): ${safeSnippet(pollText, 200, apiKey)}`,
              },
            };
          }
          if (!jobState.hasSeenJob || jobState.pollMisses !== 0 || jobState.firstMissAt || jobState.fallbackFromReady) {
            jobState.hasSeenJob = true;
            jobState.pollMisses = 0;
            delete jobState.firstMissAt;
            delete jobState.fallbackFromReady;
            delete jobState.mediaUrl;
            persistJobState(false);
          }
          return { state };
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

    const allowOuterOutageRetry = retryMaxAttempts > 1;
    let outageStreak = 0;
    let notFoundGraceStreak = 0;
    while (nowImpl() < deadline) {
      let polled;
      try {
        polled = await pollOnce();
        outageStreak = 0;
        notFoundGraceStreak = 0;
      } catch (err) {
        const retryable =
          err && typeof err === 'object' && typeof err.retryable === 'boolean'
            ? err.retryable
            : isTransientNetworkError(err);
        const isJobNotFoundGrace =
          Boolean(err && typeof err === 'object' && err.code === 'JOB_NOT_FOUND' && retryable);
        const remaining = deadline - nowImpl();
        if ((!allowOuterOutageRetry && !isJobNotFoundGrace) || !retryable || remaining <= 0) {
          throw err;
        }
        let streak;
        if (isJobNotFoundGrace) {
          if (notFoundGraceStreak >= MAX_404_GRACE_STREAK) throw err;
          notFoundGraceStreak += 1;
          streak = notFoundGraceStreak;
        } else {
          if (outageStreak >= MAX_OUTAGE_ERROR_STREAK) throw err;
          outageStreak += 1;
          streak = outageStreak;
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
        if (isJobNotFoundGrace && jobState.firstMissAt) {
          const firstMissAtMs = Date.parse(jobState.firstMissAt);
          const graceRemaining = Number.isFinite(firstMissAtMs) ? firstMissAtMs + poll404GraceMs - nowImpl() : 0;
          if (graceRemaining > 0) delayMs = Math.min(delayMs, graceRemaining);
        }
        if (isJobNotFoundGrace && delayMs >= remaining) {
          throw err;
        }
        delayMs = Math.min(delayMs, remaining);
        if (delayMs > 0) {
          await sleepImpl(delayMs);
        }
        continue;
      }
      if (polled.fatal) return polled.fatal;
      const state = polled.state;

      const rawStatus = typeof state?.status === 'string' ? state.status.trim().toLowerCase() : '';
      if (TERMINAL_FAIL_STATES.has(rawStatus)) {
        removeIfExists(jobFile);
        return { exitCode: 1, stderr: `TTS job ${jobId} failed: ${safeSnippet(JSON.stringify(state?.error || state), 1000, apiKey)}` };
      }
      const pollAudioUrl = extractMediaUrl(state, 'audio_url');
      const pollB64 = extractBase64(state);
      if (TERMINAL_SUCCESS_STATES.has(rawStatus) || (rawStatus === '' && (pollAudioUrl || pollB64))) {
        try {
          if (pollAudioUrl) {
            await downloadAudio(pollAudioUrl, deadline);
          } else if (pollB64) {
            writeBase64Audio(pollB64);
          } else {
            await downloadAudio(`${baseUrl}/v1/audio/jobs/${encodeURIComponent(jobId)}/result`, deadline);
          }
        } catch (err) {
          return {
            exitCode: 1,
            stderr: redactSecret(
              `TTS job ${jobId} succeeded but downloading or decoding the result failed (OUTCOME_UNKNOWN: outcome unknown — check upstream history before retrying; receipt preserved at ${jobFile}): ${formatErrorDetail(err)}`,
              apiKey,
            ),
          };
        }
        removeIfExists(jobFile);
        return { exitCode: 0, stderr: '' };
      }

      if (nowImpl() >= deadline) break;
      await sleepImpl(Math.min(pollIntervalMs, Math.max(0, deadline - nowImpl())));
    }

    return {
      exitCode: 1,
      stderr: `TTS job ${jobId} timed out after ${Math.round(pollTimeoutMs / 1000)}s (OUTCOME_UNKNOWN: outcome unknown — check upstream history before retrying; receipt preserved at ${jobFile})`,
    };
  } catch (err) {
    const detail = formatErrorDetail(err);
    const message = receiptPersisted
      ? `TTS failed after persisting job receipt (OUTCOME_UNKNOWN: outcome unknown — check upstream history before retrying; receipt preserved at ${jobFile}): ${detail}`
      : detail;
    return { exitCode: 1, stderr: redactSecret(message, apiKey) };
  } finally {
    if (releaseLock) releaseLock();
  }
}

if (isMainModule(import.meta.url, process.argv[1])) {
  registerSignalCleanup();
  runTts(process.argv.slice(2), process.env)
    .then((res) => {
      if (res.stderr) process.stderr.write(`${res.stderr}\n`);
      process.exitCode = res.exitCode;
    })
    .catch((err) => {
      const apiKey = String(process.env.MAAS_API_KEY || '').trim();
      process.stderr.write(`${redactSecret(err instanceof Error ? err.message : String(err), apiKey)}\n`);
      process.exitCode = 1;
    });
}
