import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import type { JobPlan, JobRecord } from '../shared/types.ts';
import { probeMediaSummary } from './audio-separation.ts';
import { sha256File } from './file-hash.ts';
import { resolveJobLipSyncRoute, supportsAudioDrivenFieldGuards, type LipSyncDecision } from './lip-sync-policy.ts';
import { normalizeMaasBaseUrl } from './maas-client.ts';
import type { ChildRunOptions, ChildRunner } from './pipeline-proc.ts';

export const DUB_TARGET_REL = 'inputs/dub-target.wav';
export const DUB_TARGET_KEY_REL = 'inputs/dub-target.key';
export const DUB_TARGET_TXT_REL = 'inputs/dub-target.txt';

export interface DubTargetCacheKeyInput {
  beats: ReadonlyArray<{ newText: string }>;
  refAudioSha256: string;
  refAudioText: string;
  ttsModel: string;
  baseUrl: string;
}

export interface DubTargetInfo {
  absPath: string;
  relPath: string;
  key: string;
  sha256: string;
  sizeBytes: number;
}

export interface DubBindingState {
  lipSyncRoute: LipSyncDecision;
  dubAudioAbs?: string;
  dubAudioSha256?: string;
  expectedKey?: string;
  ready: boolean;
}

const sha256JsonHex = (value: unknown): string =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function computeDubTargetCacheKey(input: DubTargetCacheKeyInput): string {
  return sha256JsonHex([
    input.beats.map((b) => b.newText),
    input.refAudioSha256,
    input.refAudioText.trim(),
    input.ttsModel.trim(),
    normalizeMaasBaseUrl(input.baseUrl),
  ]);
}

export function resolveInsideRegularFile(workDir: string, relPath: string): { absPath: string; sizeBytes: number } | null {
  if (!relPath || isAbsolute(relPath)) return null;
  const candidate = join(workDir, relPath);
  const lst = lstatSync(candidate, { throwIfNoEntry: false });
  if (!lst || lst.isSymbolicLink() || !lst.isFile() || lst.size <= 0) return null;
  try {
    const realRoot = realpathSync(workDir);
    const realTarget = realpathSync(candidate);
    const rel = relative(realRoot, realTarget);
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
    return { absPath: realTarget, sizeBytes: lst.size };
  } catch {
    return null;
  }
}

export function readExistingDubTarget(workDir: string): DubTargetInfo | null {
  const wav = resolveInsideRegularFile(workDir, DUB_TARGET_REL);
  const keyFile = resolveInsideRegularFile(workDir, DUB_TARGET_KEY_REL);
  if (!wav || !keyFile) return null;
  let key = '';
  try {
    key = readFileSync(keyFile.absPath, 'utf8').trim();
  } catch {
    return null;
  }
  if (!/^[a-f0-9]{64}$/.test(key)) return null;
  return {
    absPath: wav.absPath,
    relPath: DUB_TARGET_REL,
    key,
    sha256: sha256File(wav.absPath),
    sizeBytes: wav.sizeBytes,
  };
}

export function readCachedDubTarget(workDir: string, expectedKey: string): DubTargetInfo | null {
  const existing = readExistingDubTarget(workDir);
  if (!existing || existing.key !== expectedKey) return null;
  return existing;
}

export function resolveDubBindingState(params: {
  job: Pick<JobRecord, 'workDir' | 'anchorStrategy' | 'voiceMode' | 'recipe' | 'assets' | 'refAudioText' | 'models'>;
  plan: Pick<JobPlan, 'beats' | 'shots' | 'editShotSpans'> | null;
  baseUrl: string;
  defaultTtsModel: string;
  supportsReferenceAudios: boolean;
  env?: NodeJS.ProcessEnv;
}): DubBindingState {
  const { job, plan, baseUrl, defaultTtsModel, supportsReferenceAudios, env = process.env } = params;
  const lipSyncRoute = resolveJobLipSyncRoute({
    anchorStrategy: job.anchorStrategy,
    voiceMode: job.voiceMode,
    audioMixMode: job.recipe?.audioMix.mode,
    lipSyncMode: job.recipe?.audioMix.lipSyncMode,
    beats: plan?.beats,
    shots: plan?.shots,
    editShotSpans: plan?.editShotSpans,
    supportsReferenceAudios,
    env,
  });

  if (lipSyncRoute !== 'audio_driven_edit' || !supportsReferenceAudios || !supportsAudioDrivenFieldGuards(env) || !plan) {
    return { lipSyncRoute, ready: false };
  }

  const refAudioAsset = job.assets?.find((a) => a.role === 'ref_audio');
  const refAudioFile = refAudioAsset ? resolveInsideRegularFile(job.workDir, refAudioAsset.relPath) : null;
  if (!refAudioFile) {
    return { lipSyncRoute, ready: false };
  }
  const refAudioSha256 = sha256File(refAudioFile.absPath);
  const ttsModel = (job.models.tts || defaultTtsModel || '').trim();
  const expectedKey = computeDubTargetCacheKey({
    beats: plan.beats,
    refAudioSha256,
    refAudioText: job.refAudioText ?? '',
    ttsModel,
    baseUrl,
  });
  const cached = readCachedDubTarget(job.workDir, expectedKey);
  if (!cached) {
    return { lipSyncRoute, expectedKey, ready: false };
  }
  return {
    lipSyncRoute,
    dubAudioAbs: cached.absPath,
    dubAudioSha256: cached.sha256,
    expectedKey,
    ready: true,
  };
}

export async function probeAudioFileMeta(
  fileAbs: string,
  ffmpegBin: string,
  runner: ChildRunner,
  options: ChildRunOptions,
): Promise<{ bytes: number; durationSec: number | null }> {
  const bytes = statSync(fileAbs).size;
  const summary = await probeMediaSummary(fileAbs, ffmpegBin, runner, options);
  return {
    bytes,
    durationSec: summary.ok ? summary.durationSec : null,
  };
}

export async function sliceDubAudioForWindow(params: {
  dubAudioAbs: string;
  dubAudioSha256: string;
  outAbs: string;
  fromSec: number;
  toSec: number;
  ffmpegBin: string;
  runner: ChildRunner;
  options: ChildRunOptions;
}): Promise<string> {
  const { dubAudioAbs, dubAudioSha256, outAbs, fromSec, toSec, ffmpegBin, runner, options } = params;
  const safeFrom = Math.max(0, Number.isFinite(fromSec) ? fromSec : 0);
  const safeDur = Math.max(0.04, (Number.isFinite(toSec) ? toSec : safeFrom) - safeFrom);
  const keyFile = `${outAbs}.key`;
  const key = sha256JsonHex({
    dubAudioSha256,
    fromSec: Number(safeFrom.toFixed(6)),
    toSec: Number((safeFrom + safeDur).toFixed(6)),
    spec: 'dub-win-v1',
  });
  const outStat = lstatSync(outAbs, { throwIfNoEntry: false });
  const keyStat = lstatSync(keyFile, { throwIfNoEntry: false });
  if (
    outStat &&
    !outStat.isSymbolicLink() &&
    outStat.isFile() &&
    outStat.size > 44 &&
    keyStat &&
    !keyStat.isSymbolicLink() &&
    keyStat.isFile() &&
    readFileSync(keyFile, 'utf8').trim() === key
  ) {
    return outAbs;
  }

  mkdirSync(dirname(outAbs), { recursive: true });
  const tmpOut = `${outAbs}.${randomUUID().slice(0, 8)}.tmp.wav`;
  const tmpKey = `${keyFile}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    const srcMeta = await probeMediaSummary(dubAudioAbs, ffmpegBin, runner, options);
    const pastEof = srcMeta.ok && typeof srcMeta.durationSec === 'number' && safeFrom >= srcMeta.durationSec - 0.01;
    const args = pastEof
      ? [
          '-y',
          '-loglevel',
          'error',
          '-f',
          'lavfi',
          '-t',
          safeDur.toFixed(4),
          '-i',
          'anullsrc=channel_layout=stereo:sample_rate=48000',
          '-ar',
          '48000',
          '-ac',
          '2',
          '-c:a',
          'pcm_s16le',
          tmpOut,
        ]
      : [
          '-y',
          '-loglevel',
          'error',
          '-ss',
          safeFrom.toFixed(4),
          '-t',
          safeDur.toFixed(4),
          '-i',
          dubAudioAbs,
          '-vn',
          '-af',
          `aresample=48000,aformat=sample_rates=48000:channel_layouts=stereo,apad=whole_dur=${safeDur.toFixed(4)},atrim=duration=${safeDur.toFixed(4)},asetpts=PTS-STARTPTS`,
          '-ar',
          '48000',
          '-ac',
          '2',
          '-c:a',
          'pcm_s16le',
          tmpOut,
        ];
    const res = await runner(ffmpegBin, args, options);
    if (res.code !== 0 || !existsSync(tmpOut) || statSync(tmpOut).size <= 44) {
      throw new Error(`切片目标配音失败: ${res.stderr.trim() || `ffmpeg exit ${res.code}`}`);
    }
    renameSync(tmpOut, outAbs);
    writeFileSync(tmpKey, key, { mode: 0o600 });
    renameSync(tmpKey, keyFile);
    return outAbs;
  } finally {
    rmSync(tmpOut, { force: true });
    rmSync(tmpKey, { force: true });
  }
}
