import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { JobModels, WorkbenchPublicConfig } from '../shared/types.ts';

export interface StoredWorkbenchConfig {
  baseUrl?: string;
  apiKey?: string;
  defaults?: Partial<JobModels>;
}

export interface ResolvedToolPaths {
  repoRoot: string;
  cliPath: string;
  genAdapterPath: string;
  ttsAdapterPath: string;
  asrCmd: string | null;
  ocrCmd: string | null;
  ffmpegBin: string;
  ffmpegAvailable: boolean;
}

export interface ResolvedWorkbenchConfig {
  baseUrl: string;
  apiKey: string;
  defaults: JobModels;
  workbenchHome: string;
  configPath: string;
  dbPath: string;
  jobsDir: string;
  tools: ResolvedToolPaths;
}

export function maskSecret(secret: string): string {
  const trimmed = secret.trim();
  if (!trimmed) return '';
  if (trimmed.length <= 8) return '****';
  return `${trimmed.slice(0, 6)}****${trimmed.slice(-4)}`;
}

export function normalizeHttpUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  const parsed = new URL(trimmed);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('MAAS Base URL must start with http:// or https://');
  }
  return trimmed;
}

function detectCommand(cmd: string, args: string[]): boolean {
  try {
    execFileSync(cmd, args, { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

export function resolveRepoRoot(): string {
  const here = fileURLToPath(new URL('.', import.meta.url));
  return resolve(here, '../../..');
}

const posixQuote = (arg: string): string => `'${arg.replace(/'/g, `'\\''`)}'`;

/**
 * Popost's `toolCommand()` splits `POPOST_*_CMD` on whitespace (`/\s+/`).
 * When any token in `argv` contains whitespace, generate a deterministic space-free wrapper
 * that `exec`s the real binary and real script path directly — preserving ESM `isMain`,
 * Python `abspath(__file__)/..`, and PEP 405 `pyvenv.cfg` discovery.
 */
export function ensureSpaceSafeCommand(argv: readonly string[], linkRoot?: string): string {
  if (argv.every((part) => !/\s/.test(part))) return argv.join(' ');
  const candidateRoot = linkRoot || (process.platform === 'win32' ? join(tmpdir(), 'popost-wb-links') : '/tmp/popost-wb-links');
  if (/\s/.test(candidateRoot)) {
    throw new Error(`Cannot create space-free wrapper directory for POPOST_*_CMD: "${candidateRoot}" contains whitespace`);
  }
  mkdirSync(candidateRoot, { recursive: true });
  const hash = createHash('sha256').update(JSON.stringify(argv)).digest('hex').slice(0, 16);
  const wrapperPath = join(candidateRoot, `cmd-${hash}.sh`);
  const script = `#!/bin/sh\nexec ${argv.map(posixQuote).join(' ')} "$@"\n`;
  if (!existsSync(wrapperPath) || readFileSync(wrapperPath, 'utf8') !== script) {
    writeFileSync(wrapperPath, script, 'utf8');
    chmodSync(wrapperPath, 0o755);
  }
  return wrapperPath;
}

export function detectTools(repoRoot: string, env: NodeJS.ProcessEnv = process.env): ResolvedToolPaths {
  const cliPath = join(repoRoot, 'skills/popost/dist/cli.js');
  const genAdapterPath = join(repoRoot, 'skills/popost/tools/video/gen-openai-compatible/gen.mjs');
  const ttsAdapterPath = join(repoRoot, 'skills/popost/tools/video/tts-openai-compatible/tts.mjs');

  const home = env.HOME || homedir();
  const defaultAsrPy = join(home, '.local/share/popost-asr/venv/bin/python');
  const defaultAsrScript = join(repoRoot, 'skills/popost/tools/video/asr-faster-whisper/asr.py');
  const asrCmd =
    env.POPOST_ASR_CMD?.trim() ||
    (existsSync(defaultAsrPy) && existsSync(defaultAsrScript)
      ? ensureSpaceSafeCommand([defaultAsrPy, '-I', defaultAsrScript])
      : null);

  const defaultOcrPy = join(home, '.local/share/popost-ocr/venv/bin/python');
  const defaultOcrScript = join(repoRoot, 'skills/popost/tools/video/ocr-rapidocr/ocr.py');
  const ocrCmd =
    env.POPOST_OCR_CMD?.trim() ||
    (existsSync(defaultOcrPy) && existsSync(defaultOcrScript)
      ? ensureSpaceSafeCommand([defaultOcrPy, '-I', defaultOcrScript])
      : null);

  const ffmpegBin = env.POPOST_FFMPEG?.trim() || 'ffmpeg';
  const ffmpegAvailable = detectCommand(ffmpegBin, ['-version']);

  return {
    repoRoot,
    cliPath,
    genAdapterPath,
    ttsAdapterPath,
    asrCmd,
    ocrCmd,
    ffmpegBin,
    ffmpegAvailable,
  };
}

export class ConfigStore {
  readonly workbenchHome: string;
  readonly configPath: string;
  readonly dbPath: string;
  readonly jobsDir: string;
  private readonly repoRoot: string;
  private readonly env: NodeJS.ProcessEnv;

  constructor(options: { workbenchHome?: string; repoRoot?: string; env?: NodeJS.ProcessEnv } = {}) {
    this.env = options.env ?? process.env;
    const home = this.env.HOME || homedir();
    this.workbenchHome = options.workbenchHome || this.env.POPOST_WORKBENCH_HOME || join(home, '.popost/workbench');
    this.configPath = join(this.workbenchHome, 'config.json');
    this.dbPath = join(this.workbenchHome, 'workbench.db');
    this.jobsDir = join(this.workbenchHome, 'jobs');
    this.repoRoot = options.repoRoot || resolveRepoRoot();
    mkdirSync(this.jobsDir, { recursive: true });
  }

  private readStored(): StoredWorkbenchConfig {
    if (!existsSync(this.configPath)) return {};
    try {
      const parsed = JSON.parse(readFileSync(this.configPath, 'utf8')) as StoredWorkbenchConfig;
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  getResolved(): ResolvedWorkbenchConfig {
    const stored = this.readStored();
    const baseUrl = (stored.baseUrl || this.env.MAAS_BASE_URL || '').trim().replace(/\/+$/, '');
    const apiKey = (stored.apiKey || this.env.MAAS_API_KEY || '').trim();
    const resRaw = (stored.defaults?.videoResolution || this.env.MAAS_VIDEO_RESOLUTION || '480P').trim();
    const videoResolution: JobModels['videoResolution'] =
      resRaw === '720P' || resRaw === '1080P' ? resRaw : '480P';

    const defaults: JobModels = {
      llm: (stored.defaults?.llm || this.env.POPOST_LLM_MODEL || '').trim(),
      image: (stored.defaults?.image || this.env.MAAS_IMAGE_MODEL || '').trim(),
      video: (stored.defaults?.video || this.env.MAAS_VIDEO_MODEL || '').trim(),
      videoResolution,
      tts: (stored.defaults?.tts || this.env.MAAS_TTS_MODEL || '').trim(),
    };

    return {
      baseUrl,
      apiKey,
      defaults,
      workbenchHome: this.workbenchHome,
      configPath: this.configPath,
      dbPath: this.dbPath,
      jobsDir: this.jobsDir,
      tools: detectTools(this.repoRoot, this.env),
    };
  }

  getPublic(): WorkbenchPublicConfig {
    const resolved = this.getResolved();
    return {
      baseUrl: resolved.baseUrl,
      hasApiKey: resolved.apiKey.length > 0,
      maskedApiKey: maskSecret(resolved.apiKey),
      defaults: resolved.defaults,
      tools: {
        cliBuilt: existsSync(resolved.tools.cliPath),
        ffmpeg: resolved.tools.ffmpegAvailable,
        asr: Boolean(resolved.tools.asrCmd),
        ocr: Boolean(resolved.tools.ocrCmd),
        genAdapter: existsSync(resolved.tools.genAdapterPath),
        ttsAdapter: existsSync(resolved.tools.ttsAdapterPath),
      },
    };
  }

  update(patch: StoredWorkbenchConfig): WorkbenchPublicConfig {
    const current = this.readStored();
    const next: StoredWorkbenchConfig = {
      ...current,
      defaults: { ...current.defaults, ...patch.defaults },
    };
    if (patch.baseUrl !== undefined) {
      next.baseUrl = patch.baseUrl.trim() ? normalizeHttpUrl(patch.baseUrl) : '';
    }
    if (patch.apiKey !== undefined && patch.apiKey.trim()) {
      next.apiKey = patch.apiKey.trim();
    }
    mkdirSync(dirname(this.configPath), { recursive: true });
    writeFileSync(this.configPath, JSON.stringify(next, null, 2), 'utf8');
    try {
      chmodSync(this.configPath, 0o600);
    } catch {
      // ignore chmod failures on non-POSIX filesystems
    }
    return this.getPublic();
  }
}
