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
 *   POPOST_GEN_NO_WAIT           When "1", submit/poll once and exit 4 with {"pending": ...}
 */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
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

export function redactSecret(text, secret) {
  if (!secret || secret.length < 4) return String(text);
  return String(text).split(secret).join('[REDACTED]');
}

function safeSnippet(text, maxLen, secret) {
  return redactSecret(text, secret).slice(0, maxLen);
}

export function normalizeBaseUrl(raw) {
  const trimmed = String(raw || '').trim().replace(/\/+$/, '');
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return trimmed;
  } catch {
    return null;
  }
}

export function toDataUri(filePath) {
  const value = String(filePath);
  if (/^https?:\/\//i.test(value) || value.startsWith('data:')) return value;
  const mime = MIME_BY_EXT[extname(value).toLowerCase()] || 'application/octet-stream';
  return `data:${mime};base64,${readFileSync(value).toString('base64')}`;
}

function positiveInt(raw, fallback) {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function writeAtomic(target, buf) {
  mkdirSync(dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, buf);
    renameSync(tmp, target);
  } catch (err) {
    removeIfExists(tmp);
    throw err;
  }
}

function removeIfExists(filePath) {
  try {
    if (existsSync(filePath)) unlinkSync(filePath);
  } catch {
    // best-effort cleanup
  }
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

  const downloadTo = async (url, target) => {
    const res = await fetchWithTimeout(url, { method: 'GET' });
    if (!res.ok) throw new Error(`Download failed with HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length === 0) throw new Error('Downloaded media file is empty');
    writeAtomic(target, buf);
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
        body.image = req.images.map(toDataUri);
      }

      const res = await fetchWithTimeout(`${baseUrl}/v1/images/generations`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify(body),
      });
      const text = await res.text();
      if (!res.ok) {
        return errorResult(`HTTP_${res.status}`, `Image generation failed (${res.status}): ${safeSnippet(text, 300, apiKey)}`, res.status >= 500 || res.status === 429, apiKey);
      }

      let data;
      try {
        data = JSON.parse(text);
      } catch {
        return errorResult('BAD_RESPONSE', `Image response is not valid JSON: ${safeSnippet(text, 200, apiKey)}`, false, apiKey);
      }

      const item = Array.isArray(data.data) ? data.data[0] : null;
      if (item && typeof item.url === 'string' && item.url) {
        await downloadTo(item.url, outFile);
      } else if (item && typeof item.b64_json === 'string' && item.b64_json) {
        const buf = Buffer.from(item.b64_json, 'base64');
        if (buf.length === 0) {
          return errorResult('NO_RESULT', 'Image response decoded to an empty buffer', false, apiKey);
        }
        writeAtomic(outFile, buf);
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

    const hasFirstFrame = typeof req.firstFrame === 'string' && req.firstFrame.length > 0;
    const hasLastFrame = typeof req.lastFrame === 'string' && req.lastFrame.length > 0;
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

    const jobFile = `${outFile}.maas-job.json`;
    const reqHash = createHash('sha256')
      .update(JSON.stringify({ baseUrl, model: videoModel, resolution, req }))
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

    if (!jobId) {
      const seconds = Number(req.seconds);
      const body = {
        model: videoModel,
        prompt: req.prompt,
        duration: Number.isFinite(seconds) && seconds > 0 ? Math.max(1, Math.round(seconds)) : 5,
        resolution,
        generate_audio: req.audio === false ? false : true,
      };
      if (typeof req.aspect === 'string' && req.aspect && req.aspect !== 'adaptive') {
        body.ratio = req.aspect;
      }
      if (typeof req.firstFrame === 'string' && req.firstFrame) {
        body.first_frame_image = toDataUri(req.firstFrame);
      }
      if (typeof req.lastFrame === 'string' && req.lastFrame) {
        body.last_frame_image = toDataUri(req.lastFrame);
      }
      if (Array.isArray(req.images) && req.images.length > 0 && !req.firstFrame) {
        if (req.images.length === 1 && refImagesField === 'first_frame_image') {
          body.first_frame_image = toDataUri(req.images[0]);
        } else {
          body[refImagesField] = req.images.map(toDataUri);
        }
      }
      if (Array.isArray(req.videos) && req.videos.length > 0) {
        body[refVideosField] = req.videos.map(toDataUri);
      }
      if (Array.isArray(req.audios) && req.audios.length > 0) {
        body[refAudiosField] = req.audios.map(toDataUri);
      }

      const res = await fetchWithTimeout(`${baseUrl}/v1/videos/generations`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify(body),
      });
      const text = await res.text();
      if (!res.ok) {
        return errorResult(`HTTP_${res.status}`, `Video submit failed (${res.status}): ${safeSnippet(text, 300, apiKey)}`, res.status >= 500 || res.status === 429, apiKey);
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

      writeAtomic(
        jobFile,
        Buffer.from(JSON.stringify({ jobId, reqHash, model: videoModel, createdAt: new Date(nowImpl()).toISOString() }, null, 2)),
      );
    }

    const pollOnce = async () => {
      const res = await fetchWithTimeout(`${baseUrl}/v1/videos/generations/${encodeURIComponent(jobId)}`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      });
      const text = await res.text();
      if (res.status === 404 || res.status === 410) {
        removeIfExists(jobFile);
        return {
          fatal: errorResult('JOB_NOT_FOUND', `Video job ${jobId} is no longer available (HTTP ${res.status}): ${safeSnippet(text, 200, apiKey)}`, false, apiKey),
        };
      }
      if (!res.ok) {
        throw new Error(`Poll HTTP ${res.status}: ${safeSnippet(text, 200, apiKey)}`);
      }
      try {
        return { state: JSON.parse(text) };
      } catch {
        return {
          fatal: errorResult('BAD_RESPONSE', `Video poll response is not valid JSON: ${safeSnippet(text, 200, apiKey)}`, false, apiKey),
        };
      }
    };

    const handleState = async (state) => {
      const videoUrl = state?.video_url || state?.content?.video_url;
      if (typeof videoUrl === 'string' && videoUrl) {
        await downloadTo(videoUrl, outFile);
        removeIfExists(jobFile);
        return {
          done: true,
          result: { exitCode: 0, stdout: JSON.stringify({ credits: 0, task: jobId }), stderr: '' },
        };
      }
      const status = String(state?.status || 'processing').toLowerCase();
      if (TERMINAL_FAIL_STATES.has(status)) {
        removeIfExists(jobFile);
        return {
          done: true,
          result: errorResult('VIDEO_FAILED', `Video job ${jobId} failed: ${safeSnippet(JSON.stringify(state?.error || state), 300, apiKey)}`, false, apiKey),
        };
      }
      if (TERMINAL_SUCCESS_STATES.has(status)) {
        removeIfExists(jobFile);
        return {
          done: true,
          result: errorResult('NO_RESULT', `Video job ${jobId} finished (${status}) without a video_url`, false, apiKey),
        };
      }
      return { done: false, status };
    };

    if (noWait) {
      const polled = await pollOnce();
      if (polled.fatal) return polled.fatal;
      const outcome = await handleState(polled.state);
      if (outcome.done) return outcome.result;
      return {
        exitCode: 4,
        stdout: JSON.stringify({ pending: { task: jobId, state: outcome.status } }),
        stderr: '',
      };
    }

    const deadline = nowImpl() + pollTimeoutMs;
    while (nowImpl() <= deadline) {
      const polled = await pollOnce();
      if (polled.fatal) return polled.fatal;
      const outcome = await handleState(polled.state);
      if (outcome.done) return outcome.result;
      if (nowImpl() >= deadline) break;
      await sleepImpl(pollIntervalMs);
    }

    return errorResult('TIMEOUT', `Video job ${jobId} timed out after ${Math.round(pollTimeoutMs / 1000)}s`, true, apiKey);
  } catch (err) {
    return errorResult('ADAPTER_ERROR', err instanceof Error ? err.message : String(err), true, apiKey);
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runGenerator(process.argv.slice(2), process.env).then((res) => {
    if (res.stderr) process.stderr.write(`${res.stderr}\n`);
    if (res.stdout) process.stdout.write(`${res.stdout}\n`);
    process.exit(res.exitCode);
  });
}
