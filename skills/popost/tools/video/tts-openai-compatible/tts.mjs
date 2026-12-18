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
 *   MAAS_BASE_URL            Base URL (e.g. https://your-maas.example)
 *   MAAS_API_KEY             Bearer token (never echoed in errors)
 *   MAAS_TTS_MODEL           TTS / voice-clone model id for POST /v1/audio/speech
 *   MAAS_TTS_VOICE           Default voice id when no reference audio is used (default: alloy)
 *   MAAS_TTS_REF_AUDIO       Optional local audio path or data/http(s) URL for zero-shot voice cloning
 *   MAAS_TTS_REF_TEXT        Optional transcript of MAAS_TTS_REF_AUDIO (switches to prompt_audio + prompt_text)
 *   MAAS_REQUEST_TIMEOUT_MS  Per-HTTP-call timeout in ms (default: 60000)
 *   MAAS_POLL_INTERVAL_MS    Async audio job poll interval in ms (default: 1500)
 *   MAAS_POLL_TIMEOUT_MS     Total async audio job wait budget in ms (default: 180000)
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const AUDIO_MIME_BY_EXT = {
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.flac': 'audio/flac',
  '.ogg': 'audio/ogg',
};

const TERMINAL_SUCCESS_STATES = new Set(['succeeded', 'completed', 'done', 'success']);
const TERMINAL_FAIL_STATES = new Set(['failed', 'error', 'cancelled', 'canceled']);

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

export function toAudioDataUri(filePath) {
  const value = String(filePath).trim();
  if (/^https?:\/\//i.test(value) || value.startsWith('data:')) return value;
  const mime = AUDIO_MIME_BY_EXT[extname(value).toLowerCase()] || 'audio/wav';
  return `data:${mime};base64,${readFileSync(value).toString('base64')}`;
}

function positiveInt(raw, fallback) {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function removeIfExists(filePath) {
  try {
    if (existsSync(filePath)) unlinkSync(filePath);
  } catch {
    // best-effort cleanup
  }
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
    return { exitCode: 1, stderr: `Failed to read text file: ${err instanceof Error ? err.message : String(err)}` };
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

  const body = {
    model,
    input,
    response_format: 'wav',
    ...(speed !== undefined ? { speed } : {}),
  };

  if (refAudioRaw) {
    let audioPayload;
    try {
      audioPayload = toAudioDataUri(refAudioRaw);
    } catch (err) {
      return { exitCode: 1, stderr: `Failed to read reference audio: ${err instanceof Error ? err.message : String(err)}` };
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

  const fetchWithTimeout = (url, init = {}) =>
    fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });

  try {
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
    if (!contentType.includes('application/json')) {
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length === 0) {
        return { exitCode: 1, stderr: 'TTS endpoint returned an empty audio payload' };
      }
      writeAtomic(outWav, buf);
      return { exitCode: 0, stderr: '' };
    }

    // Asynchronous audio task (e.g. voice-clone models returning {"id": "...", "status": "processing"})
    const text = await res.text();
    let created;
    try {
      created = JSON.parse(text);
    } catch {
      return { exitCode: 1, stderr: `TTS JSON response is invalid: ${safeSnippet(text, 200, apiKey)}` };
    }

    const jobId = String(created?.job_id || created?.id || '').trim();
    if (!jobId) {
      return { exitCode: 1, stderr: `TTS JSON response missing job id: ${safeSnippet(text, 200, apiKey)}` };
    }

    const deadline = nowImpl() + pollTimeoutMs;
    while (nowImpl() <= deadline) {
      const pollRes = await fetchWithTimeout(`${baseUrl}/v1/audio/jobs/${encodeURIComponent(jobId)}`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      });
      const pollText = await pollRes.text();
      if (!pollRes.ok) {
        return { exitCode: 1, stderr: `TTS poll failed HTTP ${pollRes.status}: ${safeSnippet(pollText, 200, apiKey)}` };
      }

      let state;
      try {
        state = JSON.parse(pollText);
      } catch {
        return { exitCode: 1, stderr: `TTS poll response is not valid JSON: ${safeSnippet(pollText, 200, apiKey)}` };
      }

      const status = String(state?.status || 'processing').toLowerCase();
      if (TERMINAL_FAIL_STATES.has(status)) {
        return { exitCode: 1, stderr: `TTS job ${jobId} failed: ${safeSnippet(JSON.stringify(state?.error || state), 200, apiKey)}` };
      }
      if (TERMINAL_SUCCESS_STATES.has(status)) {
        const audioUrl = typeof state?.audio_url === 'string' && state.audio_url
          ? state.audio_url
          : `${baseUrl}/v1/audio/jobs/${encodeURIComponent(jobId)}/result`;
        const dlRes = await fetchWithTimeout(audioUrl, {
          method: 'GET',
          headers: audioUrl.startsWith(baseUrl) ? { Authorization: `Bearer ${apiKey}` } : {},
        });
        if (!dlRes.ok) {
          return { exitCode: 1, stderr: `TTS audio download failed HTTP ${dlRes.status}: ${safeSnippet(await dlRes.text(), 200, apiKey)}` };
        }
        const buf = Buffer.from(await dlRes.arrayBuffer());
        if (buf.length === 0) {
          return { exitCode: 1, stderr: `TTS job ${jobId} returned an empty audio payload` };
        }
        writeAtomic(outWav, buf);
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

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runTts(process.argv.slice(2), process.env).then((res) => {
    if (res.stderr) process.stderr.write(`${res.stderr}\n`);
    process.exit(res.exitCode);
  });
}
