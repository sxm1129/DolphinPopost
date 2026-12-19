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
 *   MAAS_RETRY_MAX_ATTEMPTS   Max attempts for transient poll/download retries (default: 4)
 *   MAAS_RETRY_BASE_DELAY_MS  Base backoff delay in ms for transient retries (default: min(500, pollIntervalMs))
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { extname } from 'node:path';
import {
  DEFAULT_MAX_DOWNLOAD_BYTES,
  DEFAULT_MAX_UPLOAD_BYTES,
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

export { normalizeBaseUrl, redactSecret };

const TERMINAL_SUCCESS_STATES = new Set(['succeeded', 'completed', 'done', 'success']);
const TERMINAL_FAIL_STATES = new Set(['failed', 'error', 'cancelled', 'canceled']);
const TTS_FORMAT_BY_EXT = Object.freeze({
  '.mp3': 'mp3',
  '.m4a': 'm4a',
  '.flac': 'flac',
  '.ogg': 'ogg',
  '.aac': 'aac',
  '.opus': 'opus',
  '.wav': 'wav',
});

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
  const retryMaxAttempts = positiveInt(env.MAAS_RETRY_MAX_ATTEMPTS, 4);
  const retryBaseDelayMs = nonNegativeInt(env.MAAS_RETRY_BASE_DELAY_MS, Math.min(500, pollIntervalMs));
  const uploadMaxBytes = positiveInt(env.POPOST_MEDIA_MAX_UPLOAD_BYTES, DEFAULT_MAX_UPLOAD_BYTES);
  const downloadMaxBytes = positiveInt(env.POPOST_MEDIA_MAX_DOWNLOAD_BYTES, DEFAULT_MAX_DOWNLOAD_BYTES);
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

  const fetchWithTimeout = (url, init = {}) =>
    fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });

  const downloadAudio = async (audioUrl, deadline) => {
    const headers = isSameOrigin(audioUrl, baseUrl) ? { Authorization: `Bearer ${apiKey}` } : {};
    const effectiveDeadline =
      typeof deadline === 'number' && Number.isFinite(deadline)
        ? deadline
        : nowImpl() + timeoutMs;
    await withTransientRetry(
      async () => {
        const dlRes = await fetchWithTimeout(audioUrl, { method: 'GET', headers });
        if (!dlRes.ok) {
          const errSnippet = safeSnippet(await dlRes.text().catch(() => ''), 200, apiKey);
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
    const buf = Buffer.from(stripDataUriBase64(rawB64), 'base64');
    validateMediaResponse(null, buf, 'audio', apiKey);
    writeFileAtomic(outWav, buf);
  };

  let freshSubmit = false;
  try {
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

      const res = await fetchWithTimeout(`${baseUrl}/v1/audio/speech`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      });

      if (!res.ok) {
        const errText = safeSnippet(await res.text(), 300, apiKey);
        return { exitCode: 1, stderr: `TTS failed HTTP ${res.status}: ${errText}` };
      }

      const contentType = String(res.headers.get('content-type') || '').toLowerCase();
      const mime = contentType.split(';')[0].trim();
      if (mime !== 'application/json' && !mime.endsWith('+json')) {
        const buf = await readResponseBytesLimited(res, downloadMaxBytes);
        validateMediaResponse(res, buf, 'audio', apiKey);
        writeFileAtomic(outWav, buf);
        removeIfExists(jobFile);
        return { exitCode: 0, stderr: '' };
      }

      // Asynchronous audio task (e.g. voice-clone models returning {"id": "...", "status": "processing"})
      // or JSON envelope containing b64_json / audio_url audio
      const text = await res.text();
      let created;
      try {
        created = JSON.parse(text);
      } catch {
        return { exitCode: 1, stderr: `TTS JSON response is invalid: ${safeSnippet(text, 200, apiKey)}` };
      }

      const createdStatus = typeof created?.status === 'string' ? created.status.trim().toLowerCase() : '';
      if (TERMINAL_FAIL_STATES.has(createdStatus)) {
        return { exitCode: 1, stderr: `TTS request failed: ${safeSnippet(JSON.stringify(created?.error || created), 200, apiKey)}` };
      }

      const inlineB64 =
        typeof created?.b64_json === 'string' && created.b64_json
          ? created.b64_json
          : Array.isArray(created?.data) && typeof created.data[0]?.b64_json === 'string' && created.data[0].b64_json
            ? created.data[0].b64_json
            : '';
      if (inlineB64) {
        writeBase64Audio(inlineB64);
        removeIfExists(jobFile);
        return { exitCode: 0, stderr: '' };
      }

      const inlineUrl =
        typeof created?.audio_url === 'string' && created.audio_url.trim()
          ? created.audio_url.trim()
          : Array.isArray(created?.data) && typeof created.data[0]?.url === 'string' && created.data[0].url.trim()
            ? created.data[0].url.trim()
            : '';
      if (inlineUrl && (!createdStatus || TERMINAL_SUCCESS_STATES.has(createdStatus))) {
        await downloadAudio(inlineUrl, nowImpl() + timeoutMs);
        removeIfExists(jobFile);
        return { exitCode: 0, stderr: '' };
      }

      jobId = String(created?.job_id || created?.id || '').trim();
      if (!jobId) {
        return { exitCode: 1, stderr: `TTS JSON response missing job id: ${safeSnippet(text, 200, apiKey)}` };
      }

      writeFileAtomic(
        jobFile,
        Buffer.from(JSON.stringify({ jobId, reqHash, model, createdAt: new Date(nowImpl()).toISOString() }, null, 2)),
      );
      freshSubmit = true;
    }

    const deadline = nowImpl() + pollTimeoutMs;
    let allowFresh404Retry = freshSubmit;

    const pollOnce = async () =>
      withTransientRetry(
        async () => {
          const pollRes = await fetchWithTimeout(`${baseUrl}/v1/audio/jobs/${encodeURIComponent(jobId)}`, {
            method: 'GET',
            headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
          });
          const pollText = await pollRes.text();
          if (pollRes.status === 404 && allowFresh404Retry) {
            allowFresh404Retry = false;
            const snippet = safeSnippet(pollText, 200, apiKey);
            const retryAfterMs = parseRetryAfterMs(pollRes.headers?.get?.('retry-after'), nowImpl());
            const err = createHttpError(
              404,
              `TTS job ${jobId} not yet visible after submit (HTTP 404)${snippet ? `: ${snippet}` : ''}`,
              retryAfterMs,
            );
            err.retryable = true;
            throw err;
          }
          allowFresh404Retry = false;
          if (pollRes.status === 404 || pollRes.status === 410) {
            removeIfExists(jobFile);
            return {
              fatal: {
                exitCode: 1,
                stderr: `TTS job ${jobId} is no longer available (HTTP ${pollRes.status}): ${safeSnippet(pollText, 200, apiKey)}`,
              },
            };
          }
          if (!pollRes.ok) {
            const snippet = safeSnippet(pollText, 200, apiKey);
            if (!isTransientHttpStatus(pollRes.status)) {
              return { fatal: { exitCode: 1, stderr: `TTS poll failed HTTP ${pollRes.status}: ${snippet}` } };
            }
            const retryAfterMs = parseRetryAfterMs(pollRes.headers?.get?.('retry-after'), nowImpl());
            throw createHttpError(pollRes.status, `TTS poll failed HTTP ${pollRes.status}: ${snippet}`, retryAfterMs);
          }

          let state;
          try {
            state = JSON.parse(pollText);
          } catch {
            return { fatal: { exitCode: 1, stderr: `TTS poll response is not valid JSON: ${safeSnippet(pollText, 200, apiKey)}` } };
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

    while (nowImpl() <= deadline) {
      const polled = await pollOnce();
      if (polled.fatal) return polled.fatal;
      const state = polled.state;

      const status = String(state?.status || 'processing').trim().toLowerCase();
      if (TERMINAL_FAIL_STATES.has(status)) {
        removeIfExists(jobFile);
        return { exitCode: 1, stderr: `TTS job ${jobId} failed: ${safeSnippet(JSON.stringify(state?.error || state), 200, apiKey)}` };
      }
      if (TERMINAL_SUCCESS_STATES.has(status)) {
        const pollAudioUrl =
          typeof state?.audio_url === 'string' && state.audio_url.trim()
            ? state.audio_url.trim()
            : typeof state?.content?.audio_url === 'string' && state.content.audio_url.trim()
              ? state.content.audio_url.trim()
              : '';
        const pollB64 =
          typeof state?.b64_json === 'string' && state.b64_json
            ? state.b64_json
            : Array.isArray(state?.data) && typeof state.data[0]?.b64_json === 'string' && state.data[0].b64_json
              ? state.data[0].b64_json
              : '';
        if (pollAudioUrl) {
          await downloadAudio(pollAudioUrl, deadline);
        } else if (pollB64) {
          writeBase64Audio(pollB64);
        } else {
          await downloadAudio(`${baseUrl}/v1/audio/jobs/${encodeURIComponent(jobId)}/result`, deadline);
        }
        removeIfExists(jobFile);
        return { exitCode: 0, stderr: '' };
      }

      if (nowImpl() >= deadline) break;
      await sleepImpl(pollIntervalMs);
    }

    return { exitCode: 1, stderr: `TTS job ${jobId} timed out after ${Math.round(pollTimeoutMs / 1000)}s` };
  } catch (err) {
    return { exitCode: 1, stderr: redactSecret(err instanceof Error ? err.message : String(err), apiKey) };
  }
}

if (isMainModule(import.meta.url, process.argv[1])) {
  runTts(process.argv.slice(2), process.env).then((res) => {
    if (res.stderr) process.stderr.write(`${res.stderr}\n`);
    process.exit(res.exitCode);
  });
}
