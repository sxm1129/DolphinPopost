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
 *   MAAS_VIDEO_REF_IMAGES_FIELD  Field name for reference images (default: reference_images)
 *   MAAS_VIDEO_REF_VIDEOS_FIELD  Field name for reference videos (default: reference_videos)
 *   MAAS_VIDEO_REF_AUDIOS_FIELD  Field name for reference audios (default: reference_audios)
 *   MAAS_REQUEST_TIMEOUT_MS      Per-HTTP-call timeout in ms (default: 120000)
 *   MAAS_POLL_INTERVAL_MS        Video poll interval in ms (default: 5000)
 *   MAAS_POLL_TIMEOUT_MS         Total video poll budget in ms (default: 900000)
 *   MAAS_RETRY_MAX_ATTEMPTS      Max attempts for transient poll/download retries (default: 4)
 *   MAAS_RETRY_BASE_DELAY_MS     Base backoff delay in ms for transient retries (default: min(500, pollIntervalMs))
 *   POPOST_GEN_NO_WAIT           When "1", submit/poll once and exit 4 with {"pending": ...}
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import {
  DEFAULT_MAX_DOWNLOAD_BYTES,
  DEFAULT_MAX_UPLOAD_BYTES,
  MIME_BY_EXT,
  createHttpError,
  fingerprintMediaRef,
  isMainModule,
  isSameOrigin,
  isTransientHttpStatus,
  isTransientNetworkError,
  nonNegativeInt,
  normalizeBaseUrl,
  parseRetryAfterMs,
  positiveInt,
  readResponseBytesLimited,
  redactSecret,
  removeIfExists,
  safeSnippet,
  sha256File,
  stripDataUriBase64,
  toDataUri,
  validateMediaResponse,
  withTransientRetry,
  writeFileAtomic,
} from '../openai-compat-shared.mjs';

export {
  MIME_BY_EXT,
  isMainModule,
  isSameOrigin,
  isTransientHttpStatus,
  isTransientNetworkError,
  normalizeBaseUrl,
  parseRetryAfterMs,
  readResponseBytesLimited,
  redactSecret,
  sha256File,
  stripDataUriBase64,
  toDataUri,
  validateMediaResponse,
  withTransientRetry,
  writeFileAtomic,
};

const SIZE_MAP = {
  '1:1': '2048x2048',
  '3:4': '1728x2304',
  '4:3': '2304x1728',
  '9:16': '1440x2560',
  '16:9': '2560x1440',
  '2:3': '1664x2496',
  '3:2': '2496x1664',
};

const TERMINAL_FAIL_STATES = new Set(['failed', 'error', 'cancelled', 'canceled']);
const TERMINAL_SUCCESS_STATES = new Set(['succeeded', 'completed', 'done', 'success']);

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
  const retryMaxAttempts = positiveInt(env.MAAS_RETRY_MAX_ATTEMPTS, 4);
  const retryBaseDelayMs = nonNegativeInt(env.MAAS_RETRY_BASE_DELAY_MS, Math.min(500, pollIntervalMs));
  const uploadMaxBytes = positiveInt(env.POPOST_MEDIA_MAX_UPLOAD_BYTES, DEFAULT_MAX_UPLOAD_BYTES);
  const downloadMaxBytes = positiveInt(env.POPOST_MEDIA_MAX_DOWNLOAD_BYTES, DEFAULT_MAX_DOWNLOAD_BYTES);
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

  const jsonHeaders = {
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };

  const fetchWithTimeout = async (url, init = {}) => {
    const signal = AbortSignal.timeout(reqTimeoutMs);
    return fetchImpl(url, { ...init, signal });
  };

  const downloadTo = async (url, target, mediaKind, deadline) => {
    const headers = isSameOrigin(url, baseUrl) ? { Authorization: `Bearer ${apiKey}` } : {};
    const effectiveDeadline =
      typeof deadline === 'number' && Number.isFinite(deadline)
        ? deadline
        : nowImpl() + reqTimeoutMs;
    await withTransientRetry(
      async () => {
        const res = await fetchWithTimeout(url, { method: 'GET', headers });
        if (!res.ok) {
          const snippet = safeSnippet(await res.text().catch(() => ''), 200, apiKey);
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

  try {
    if (kind === 'image') {
      const imageModel = String(env.MAAS_IMAGE_MODEL || '').trim();
      if (!imageModel) {
        return errorResult('BAD_CONFIG', 'MAAS_IMAGE_MODEL is not set', false, apiKey);
      }
      const body = {
        model: imageModel,
        prompt: req.prompt,
        n: 1,
        size: SIZE_MAP[req.aspect || '1:1'] || '2048x2048',
      };
      if (Array.isArray(req.images) && req.images.length > 0) {
        body.image = req.images.map((p) => toDataUri(p, 'application/octet-stream', { maxBytes: uploadMaxBytes }));
      }

      const res = await fetchWithTimeout(`${baseUrl}/v1/images/generations`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify(body),
      });
      const text = await res.text();
      if (!res.ok) {
        return errorResult(
          `HTTP_${res.status}`,
          `Image generation failed (${res.status}): ${safeSnippet(text, 300, apiKey)}`,
          isTransientHttpStatus(res.status),
          apiKey,
        );
      }

      let data;
      try {
        data = JSON.parse(text);
      } catch {
        return errorResult('BAD_RESPONSE', `Image response is not valid JSON: ${safeSnippet(text, 200, apiKey)}`, false, apiKey);
      }

      const item = Array.isArray(data.data) ? data.data[0] : null;
      if (item && typeof item.url === 'string' && item.url) {
        await downloadTo(item.url, outFile, 'image', nowImpl() + reqTimeoutMs);
      } else if (item && typeof item.b64_json === 'string' && item.b64_json) {
        const compactB64 = item.b64_json.replace(/\s+/g, '');
        if (!compactB64 || /^=+$/.test(compactB64)) {
          return errorResult('NO_RESULT', 'Image response decoded to an empty buffer', false, apiKey);
        }
        const buf = Buffer.from(stripDataUriBase64(item.b64_json), 'base64');
        if (buf.length === 0) {
          return errorResult('NO_RESULT', 'Image response decoded to an empty buffer', false, apiKey);
        }
        validateMediaResponse(null, buf, 'image', apiKey);
        writeFileAtomic(outFile, buf);
      } else {
        return errorResult('NO_RESULT', `Image response contained neither url nor b64_json: ${safeSnippet(text, 200, apiKey)}`, false, apiKey);
      }

      return {
        exitCode: 0,
        stdout: JSON.stringify({ credits: 0, ...(data.id ? { task: String(data.id) } : {}) }),
        stderr: '',
      };
    }

    // kind === 'video'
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
    const hasRefs =
      (Array.isArray(req.images) && req.images.length > 0) ||
      (Array.isArray(req.videos) && req.videos.length > 0) ||
      (Array.isArray(req.audios) && req.audios.length > 0);

    if (hasLastFrame && !hasFirstFrame) {
      return errorResult('VIDEO_REQUEST_REJECTED', 'lastFrame requires firstFrame', false, apiKey);
    }
    if ((hasFirstFrame || hasLastFrame) && hasRefs) {
      return errorResult('VIDEO_REQUEST_REJECTED', 'firstFrame/lastFrame cannot be combined with reference images, videos, or audios', false, apiKey);
    }
    if ((hasFirstFrame || hasLastFrame) && env.POPOST_GEN_FRAMES === 'false') {
      return errorResult('VIDEO_REQUEST_REJECTED', 'Exact frame locking is disabled (POPOST_GEN_FRAMES=false)', false, apiKey);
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
      images: Array.isArray(req.images) && req.images.length > 0 ? req.images.map(fingerprintMediaRef) : null,
      videos: Array.isArray(req.videos) && req.videos.length > 0 ? req.videos.map(fingerprintMediaRef) : null,
      audios: Array.isArray(req.audios) && req.audios.length > 0 ? req.audios.map(fingerprintMediaRef) : null,
    };
    const reqHash = createHash('sha256')
      .update(JSON.stringify(fingerprintPayload))
      .digest('hex')
      .slice(0, 16);

    let jobId = null;
    if (existsSync(jobFile)) {
      try {
        const saved = JSON.parse(readFileSync(jobFile, 'utf8'));
        if (saved && saved.reqHash === reqHash && typeof saved.jobId === 'string' && saved.jobId) {
          jobId = saved.jobId;
        }
      } catch {
        // ignore corrupted job file and submit fresh
      }
    }

    let freshSubmit = false;
    let initialState = null;
    if (!jobId) {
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
        body.first_frame_image = toDataUri(trimmedFirstFrame, 'application/octet-stream', { maxBytes: uploadMaxBytes });
      }
      if (hasLastFrame) {
        body.last_frame_image = toDataUri(trimmedLastFrame, 'application/octet-stream', { maxBytes: uploadMaxBytes });
      }
      if (Array.isArray(req.images) && req.images.length > 0 && !hasFirstFrame) {
        if (req.images.length === 1 && refImagesField === 'first_frame_image') {
          body.first_frame_image = toDataUri(req.images[0], 'application/octet-stream', { maxBytes: uploadMaxBytes });
        } else {
          body[refImagesField] = req.images.map((p) =>
            toDataUri(p, 'application/octet-stream', { maxBytes: uploadMaxBytes }),
          );
        }
      }
      if (Array.isArray(req.videos) && req.videos.length > 0) {
        body[refVideosField] = req.videos.map((p) =>
          toDataUri(p, 'application/octet-stream', { maxBytes: uploadMaxBytes }),
        );
      }
      if (Array.isArray(req.audios) && req.audios.length > 0) {
        body[refAudiosField] = req.audios.map((p) =>
          toDataUri(p, 'application/octet-stream', { maxBytes: uploadMaxBytes }),
        );
      }

      const res = await fetchWithTimeout(`${baseUrl}/v1/videos/generations`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify(body),
      });
      const text = await res.text();
      if (!res.ok) {
        return errorResult(
          `HTTP_${res.status}`,
          `Video submit failed (${res.status}): ${safeSnippet(text, 300, apiKey)}`,
          isTransientHttpStatus(res.status),
          apiKey,
        );
      }

      let created;
      try {
        created = JSON.parse(text);
      } catch {
        return errorResult('BAD_RESPONSE', `Video submit response is not valid JSON: ${safeSnippet(text, 200, apiKey)}`, false, apiKey);
      }
      jobId = String(created.job_id || created.id || '').trim();
      if (!jobId) {
        return errorResult('NO_JOB_ID', `Missing job_id in video submit response: ${safeSnippet(text, 200, apiKey)}`, false, apiKey);
      }

      writeFileAtomic(
        jobFile,
        Buffer.from(JSON.stringify({ jobId, reqHash, model: videoModel, createdAt: new Date(nowImpl()).toISOString() }, null, 2)),
      );
      freshSubmit = true;
      initialState = created;
    }

    let allowFresh404Retry = freshSubmit;

    const pollOnce = async (deadline) =>
      withTransientRetry(
        async () => {
          const res = await fetchWithTimeout(`${baseUrl}/v1/videos/generations/${encodeURIComponent(jobId)}`, {
            method: 'GET',
            headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
          });
          const text = await res.text();
          if (res.status === 404 && allowFresh404Retry) {
            allowFresh404Retry = false;
            const snippet = safeSnippet(text, 200, apiKey);
            const retryAfterMs = parseRetryAfterMs(res.headers?.get?.('retry-after'), nowImpl());
            const err = createHttpError(
              404,
              `Video job ${jobId} not yet visible after submit (HTTP 404)${snippet ? `: ${snippet}` : ''}`,
              retryAfterMs,
            );
            err.retryable = true;
            throw err;
          }
          allowFresh404Retry = false;
          if (res.status === 404 || res.status === 410) {
            removeIfExists(jobFile);
            return {
              fatal: errorResult(
                'JOB_NOT_FOUND',
                `Video job ${jobId} is no longer available (HTTP ${res.status}): ${safeSnippet(text, 200, apiKey)}`,
                false,
                apiKey,
              ),
            };
          }
          if (!res.ok) {
            const snippet = safeSnippet(text, 200, apiKey);
            if (!isTransientHttpStatus(res.status)) {
              return {
                fatal: errorResult(`HTTP_${res.status}`, `Video poll failed (${res.status}): ${snippet}`, false, apiKey),
              };
            }
            const retryAfterMs = parseRetryAfterMs(res.headers?.get?.('retry-after'), nowImpl());
            throw createHttpError(res.status, `Poll HTTP ${res.status}: ${snippet}`, retryAfterMs);
          }
          try {
            return { state: JSON.parse(text) };
          } catch {
            return {
              fatal: errorResult('BAD_RESPONSE', `Video poll response is not valid JSON: ${safeSnippet(text, 200, apiKey)}`, false, apiKey),
            };
          }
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
        return {
          done: true,
          result: errorResult('VIDEO_FAILED', `Video job ${jobId} failed: ${safeSnippet(JSON.stringify(state?.error || state), 300, apiKey)}`, false, apiKey),
        };
      }
      const rawVideoUrl = state?.video_url || state?.content?.video_url;
      const videoUrl = typeof rawVideoUrl === 'string' ? rawVideoUrl.trim() : '';
      if (videoUrl && (TERMINAL_SUCCESS_STATES.has(rawStatus) || rawStatus === '')) {
        await downloadTo(videoUrl, outFile, 'video', deadline);
        removeIfExists(jobFile);
        return {
          done: true,
          result: { exitCode: 0, stdout: JSON.stringify({ credits: 0, task: jobId }), stderr: '' },
        };
      }
      if (TERMINAL_SUCCESS_STATES.has(rawStatus)) {
        removeIfExists(jobFile);
        return {
          done: true,
          result: errorResult('NO_RESULT', `Video job ${jobId} finished (${rawStatus}) without a video_url`, false, apiKey),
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
    while (nowImpl() <= deadline) {
      const polled = await pollOnce(deadline);
      if (polled.fatal) return polled.fatal;
      const outcome = await handleState(polled.state, deadline);
      if (outcome.done) return outcome.result;
      if (nowImpl() >= deadline) break;
      await sleepImpl(pollIntervalMs);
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
  }
}

if (isMainModule(import.meta.url, process.argv[1])) {
  runGenerator(process.argv.slice(2), process.env).then((res) => {
    if (res.stderr) process.stderr.write(`${res.stderr}\n`);
    if (res.stdout) process.stdout.write(`${res.stdout}\n`);
    process.exit(res.exitCode);
  });
}
