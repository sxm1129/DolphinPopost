#!/usr/bin/env node
/**
 * Generic OpenAI-compatible speaker for the POPOST_TTS_CMD contract:
 *   <cmd> <text.txt> <out.wav> [voice] [speed]
 *
 * Environment variables (no vendor URLs, model names or keys are hard-coded):
 *   MAAS_BASE_URL            Base URL (e.g. https://your-maas.example)
 *   MAAS_API_KEY             Bearer token (never echoed in errors)
 *   MAAS_TTS_MODEL           TTS model id for POST /v1/audio/speech
 *   MAAS_TTS_VOICE           Default voice id when caller passes empty, "default", or "popost:*"
 *   MAAS_REQUEST_TIMEOUT_MS  HTTP timeout in ms (default: 60000)
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function redactSecret(text, secret) {
  if (!secret || secret.length < 4) return String(text);
  return String(text).split(secret).join('[REDACTED]');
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
 * Execute one TTS invocation. Pure return value `{ exitCode, stderr }` supports direct unit testing.
 */
export async function runTts(argv, env = process.env, deps = {}) {
  const fetchImpl = deps.fetchImpl || globalThis.fetch;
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

  const defaultVoice = String(env.MAAS_TTS_VOICE || '').trim() || 'alloy';
  const voice = !voiceArg || voiceArg === 'default' || voiceArg.startsWith('popost:') ? defaultVoice : voiceArg;

  const parsedSpeed = speedArg !== undefined && speedArg !== '' ? Number(speedArg) : undefined;
  const speed = parsedSpeed !== undefined && Number.isFinite(parsedSpeed) && parsedSpeed > 0 ? parsedSpeed : undefined;
  const timeoutMs = positiveInt(env.MAAS_REQUEST_TIMEOUT_MS, 60_000);

  try {
    const res = await fetchImpl(`${baseUrl}/v1/audio/speech`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        input,
        voice,
        response_format: 'wav',
        ...(speed !== undefined ? { speed } : {}),
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!res.ok) {
      const errText = redactSecret(await res.text(), apiKey).slice(0, 300);
      return { exitCode: 1, stderr: `TTS failed HTTP ${res.status}: ${errText}` };
    }

    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length === 0) {
      return { exitCode: 1, stderr: 'TTS endpoint returned an empty audio payload' };
    }

    writeAtomic(outWav, buf);
    return { exitCode: 0, stderr: '' };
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
