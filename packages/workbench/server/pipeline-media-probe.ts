import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
} from 'node:fs';
import type { AnchorStrategy } from '../shared/types.ts';
import { stripApiSecrets } from './child-output.ts';
import { defaultChildRunner, type ChildRunner } from './pipeline-proc.ts';

export function safeFpsFromProbe(fps: number | null | undefined): number {
  if (typeof fps !== 'number' || !Number.isFinite(fps) || fps < 1 || fps > 120) return 30;
  const rounded = Math.round(fps);
  return Math.abs(fps - rounded) < 0.01 ? rounded : Number(fps.toFixed(3));
}

const STANDARD_EDIT_FPS = [24, 25, 30, 50, 60] as const;

/** Mirror Popost template save's projectFps clock so source_edit trim, track, and template share one integer rate. */
export function sourceEditFps(fps: number | null | undefined): number {
  const probed = safeFpsFromProbe(fps);
  const rate = probed > 40 ? probed / 2 : probed;
  const near = STANDARD_EDIT_FPS.find(
    (s) => Math.abs(rate - s) <= s * 0.08 && STANDARD_EDIT_FPS.every((o) => Math.abs(rate - s) <= Math.abs(rate - o)),
  );
  return near ?? Math.max(1, Math.round(rate));
}

export interface ProbedMediaInfo {
  durationSec: number | null;
  width: number | null;
  height: number | null;
  fps: number | null;
  tbr?: number | null;
  isVfr?: boolean;
  hasAudio?: boolean;
}

export async function probeMediaInfo(
  filePath: string,
  runner: ChildRunner = defaultChildRunner,
  ffmpegBin = 'ffmpeg',
  secret?: string,
  signal?: AbortSignal,
): Promise<ProbedMediaInfo> {
  const probeTimeout = AbortSignal.timeout(30_000);
  const probeSignal = signal ? AbortSignal.any([signal, probeTimeout]) : probeTimeout;
  const res = await runner(ffmpegBin, ['-i', filePath], {
    env: stripApiSecrets(process.env, { includePopostHome: true }),
    signal: probeSignal,
    ...(secret ? { redact: secret } : {}),
  }).catch(() => null);
  if (!res) return { durationSec: null, width: null, height: null, fps: null, tbr: null, isVfr: false, hasAudio: false };

  const durMatch = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(res.stderr);
  const durationSec = durMatch
    ? Number((Number(durMatch[1]) * 3600 + Number(durMatch[2]) * 60 + Number(durMatch[3])).toFixed(2))
    : null;

  const videoLines = res.stderr.match(/Stream\s+#\d+:\d+[^\n]*Video:[^\n]+/g) ?? [];
  const videoLine = videoLines.find((line) => !/\(attached pic\)/i.test(line)) ?? videoLines[0] ?? '';
  const dimMatch = /\b(\d{2,5})x(\d{2,5})\b/.exec(videoLine);
  const width = dimMatch ? Number(dimMatch[1]) : null;
  const height = dimMatch ? Number(dimMatch[2]) : null;
  const fpsMatch = /(\d+(?:\.\d+)?)\s*fps\b/.exec(videoLine);
  const fps = fpsMatch ? Number(fpsMatch[1]) : null;
  const tbrMatch = /(\d+(?:\.\d+)?)\s*tbr\b/.exec(videoLine);
  const tbr = tbrMatch ? Number(tbrMatch[1]) : null;
  const isVfr = fps !== null && tbr !== null && Math.abs(fps - tbr) > 0.05;
  const hasAudio = /Stream\s+#\d+:\d+[^\n]*Audio:/m.test(res.stderr);

  return { durationSec, width, height, fps, tbr, isVfr, hasAudio };
}

export async function probeMediaDuration(
  filePath: string,
  runner: ChildRunner = defaultChildRunner,
  ffmpegBin = 'ffmpeg',
  secret?: string,
  signal?: AbortSignal,
): Promise<number | null> {
  const info = await probeMediaInfo(filePath, runner, ffmpegBin, secret, signal);
  return info.durationSec;
}

export type SafeMarkerReadResult =
  | { exists: false }
  | { exists: true; error: true }
  | { exists: true; error: false; content: string };

export function readSafeMarkerFile(filePath: string, maxBytes = 64 * 1024): SafeMarkerReadResult {
  let preStat: ReturnType<typeof lstatSync>;
  try {
    preStat = lstatSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { exists: false };
    }
    return { exists: true, error: true };
  }
  if (!preStat.isFile() || preStat.isSymbolicLink() || preStat.size > maxBytes) {
    return { exists: true, error: true };
  }
  let fd: number | null = null;
  try {
    fd = openSync(filePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) {
      return { exists: true, error: true };
    }
    return { exists: true, error: false, content: readFileSync(fd, 'utf8') };
  } catch {
    return { exists: true, error: true };
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

export interface AnchorKeyMeta {
  key: string;
  strategy?: AnchorStrategy;
  aspect?: string;
  personSha256?: string;
  imageModel?: string;
}

export function parseAnchorKeyFile(raw: string): AnchorKeyMeta | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      const obj = parsed as Record<string, unknown>;
      if (typeof obj.key !== 'string' || !obj.key.trim()) return null;
      const meta: AnchorKeyMeta = { key: obj.key.trim() };
      if (obj.strategy === 'faithful_bg' || obj.strategy === 'creative' || obj.strategy === 'raw_original') {
        meta.strategy = obj.strategy;
      }
      if (typeof obj.aspect === 'string' && obj.aspect.trim()) {
        meta.aspect = obj.aspect.trim();
      }
      if (typeof obj.personSha256 === 'string' && obj.personSha256.trim()) {
        meta.personSha256 = obj.personSha256.trim();
      }
      if (typeof obj.imageModel === 'string' && obj.imageModel.trim()) {
        meta.imageModel = obj.imageModel.trim();
      }
      return meta;
    } catch {
      return null;
    }
  }
  return { key: trimmed };
}

export function detectImageFormat(filePath: string): 'png' | 'jpeg' | 'webp' | 'unknown' {
  let fd: number | null = null;
  try {
    fd = openSync(filePath, 'r');
    const buf = Buffer.alloc(12);
    const n = readSync(fd, buf, 0, 12, 0);
    if (
      n >= 8 &&
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47 &&
      buf[4] === 0x0d &&
      buf[5] === 0x0a &&
      buf[6] === 0x1a &&
      buf[7] === 0x0a
    ) {
      return 'png';
    }
    if (n >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
      return 'jpeg';
    }
    if (
      n >= 12 &&
      buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buf.subarray(8, 12).toString('ascii') === 'WEBP'
    ) {
      return 'webp';
    }
    return 'unknown';
  } catch {
    return 'unknown';
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
  }
}
