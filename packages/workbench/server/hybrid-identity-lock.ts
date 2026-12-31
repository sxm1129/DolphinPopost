import { realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type {
  CrossWindowIdentityReport,
  CrossWindowIdentitySegment,
  EditRect,
} from '../shared/types.ts';
import { parseLastJsonObject } from './child-output.ts';
import type { ResolvedToolPaths } from './config.ts';
import type { ChildRunner } from './pipeline.ts';

export interface CrossWindowSegmentProbe {
  id: string;
  redoUnitId: string;
  pathAbs: string;
  fromSec: number;
  toSec: number;
  hasPerson: boolean;
  box?: EditRect | null;
}

function toSafeRelativePath(workDir: string, absPath: string): string | null {
  try {
    const root = realpathSync(workDir);
    const target = realpathSync(absPath);
    const rel = relative(root, target);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null;
    return rel.replaceAll('\\', '/');
  } catch {
    const root = resolve(workDir);
    const target = resolve(absPath);
    const rel = relative(root, target);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null;
    return rel.replaceAll('\\', '/');
  }
}

function validScalarScore(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= -1 && value <= 1
    ? Number(value.toFixed(4))
    : undefined;
}

/**
 * Validates and sanitizes the vision.py scalar-only cross-window lock output.
 * Any unexpected vector/array/crop fields are stripped so raw embeddings can
 * never enter JobResult, QualityReport, SQLite, or logs.
 */
export function sanitizeCrossWindowIdentityOutput(
  raw: unknown,
  probes: ReadonlyArray<CrossWindowSegmentProbe>,
): CrossWindowIdentityReport {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      status: 'skipped',
      sfaceAvailable: false,
      clipAvailable: false,
      segments: [],
      flaggedUnitIds: [],
      reason: 'invalid_response',
    };
  }
  const obj = raw as Record<string, unknown>;
  const probeById = new Map(probes.map((p) => [p.id, p]));
  const rawSegments = Array.isArray(obj.segments) ? obj.segments : [];
  const segments: CrossWindowIdentitySegment[] = [];
  const flaggedSet = new Set<string>();

  for (const item of rawSegments) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === 'string' ? rec.id : '';
    const probe = probeById.get(id);
    if (!probe) continue;
    const sfaceScore = validScalarScore(rec.sfaceScore);
    const clipScore = validScalarScore(rec.clipScore);
    const rawStatus = rec.status;
    let status: CrossWindowIdentitySegment['status'] =
      rawStatus === 'needs_review' || rawStatus === 'uncertain' || rawStatus === 'matched'
        ? rawStatus
        : 'uncertain';
    // Enforce SFace operating margins defensively on the TypeScript side as well.
    let reason = typeof rec.reason === 'string' ? rec.reason.slice(0, 80) : undefined;
    if (sfaceScore !== undefined && sfaceScore < 0.23) {
      status = 'needs_review';
      reason = reason ?? 'sface_below_0.23';
    } else if (sfaceScore !== undefined && sfaceScore < 0.38 && status === 'matched') {
      status = 'uncertain';
      reason = reason ?? 'sface_below_0.38';
    }
    // Always pin redoUnitId to the caller-supplied probe so subprocess output cannot redirect highlights.
    const redoUnitId = probe.redoUnitId;
    if (status === 'needs_review') {
      flaggedSet.add(redoUnitId);
    }
    segments.push({
      id: probe.id,
      redoUnitId,
      fromSec: probe.fromSec,
      toSec: probe.toSec,
      ...(sfaceScore !== undefined ? { sfaceScore } : {}),
      ...(clipScore !== undefined ? { clipScore } : {}),
      status,
      ...(reason ? { reason } : {}),
    });
  }

  const rawFlagged = Array.isArray(obj.flaggedUnitIds) ? obj.flaggedUnitIds : [];
  for (const id of rawFlagged) {
    if (typeof id === 'string' && probes.some((p) => p.redoUnitId === id)) {
      flaggedSet.add(id);
    }
  }
  const flaggedUnitIds = [...flaggedSet];
  const sfaceAvailable = obj.sfaceAvailable === true;
  const clipAvailable = obj.clipAvailable === true;
  const status: CrossWindowIdentityReport['status'] =
    flaggedUnitIds.length > 0
      ? 'needs_review'
      : obj.status === 'ok'
        ? 'ok'
        : 'skipped';
  const reason = typeof obj.reason === 'string' ? obj.reason.slice(0, 80) : undefined;
  return {
    status,
    sfaceAvailable,
    clipAvailable,
    segments,
    flaggedUnitIds,
    ...(reason ? { reason } : {}),
  };
}

export async function runCrossWindowIdentityLock(params: {
  workDir: string;
  anchorAbs?: string | null;
  probes: ReadonlyArray<CrossWindowSegmentProbe>;
  tools: ResolvedToolPaths;
  runner: ChildRunner;
  signal: AbortSignal;
}): Promise<CrossWindowIdentityReport> {
  const { workDir, anchorAbs, probes, tools, runner, signal } = params;
  if (probes.length < 2) {
    return {
      status: 'skipped',
      sfaceAvailable: false,
      clipAvailable: false,
      segments: [],
      flaggedUnitIds: [],
      reason: 'insufficient_segments',
    };
  }
  if (!tools.vision) {
    return {
      status: 'skipped',
      sfaceAvailable: false,
      clipAvailable: false,
      segments: [],
      flaggedUnitIds: [],
      reason: 'vision_unavailable',
    };
  }

  const relSegments = probes
    .map((p) => {
      const rel = toSafeRelativePath(workDir, p.pathAbs);
      if (!rel) return null;
      return {
        id: p.id,
        redoUnitId: p.redoUnitId,
        path: rel,
        hasPerson: p.hasPerson,
        ...(p.box ? { box: p.box } : {}),
      };
    })
    .filter((s): s is NonNullable<typeof s> => s !== null);

  if (relSegments.length < 2) {
    return {
      status: 'skipped',
      sfaceAvailable: false,
      clipAvailable: false,
      segments: [],
      flaggedUnitIds: [],
      reason: 'insufficient_segments',
    };
  }

  const anchorRel = anchorAbs ? toSafeRelativePath(workDir, anchorAbs) : null;
  const { PATH, HOME, SystemRoot, USERPROFILE, TMPDIR, TEMP, HF_HOME, HF_HUB_CACHE } = process.env;
  const timeout = AbortSignal.timeout(120_000);
  try {
    const res = await runner(
      tools.vision.python,
      ['-I', join(tools.repoRoot, 'packages/workbench/tools/vision.py'), '-'],
      {
        cwd: workDir,
        stdinText: JSON.stringify({
          mode: 'cross_window_lock',
          ...(anchorRel ? { anchor: anchorRel } : {}),
          segments: relSegments,
        }),
        env: {
          PATH,
          HOME,
          SystemRoot,
          USERPROFILE,
          TMPDIR,
          TEMP,
          HF_HOME,
          HF_HUB_CACHE,
          HF_HUB_OFFLINE: '1',
          HF_HUB_DISABLE_TELEMETRY: '1',
          POPOST_VISION_MODEL: tools.vision.model,
        },
        signal: AbortSignal.any([signal, timeout]),
      },
    );
    signal.throwIfAborted();
    if (res.code !== 0) {
      return {
        status: 'skipped',
        sfaceAvailable: false,
        clipAvailable: false,
        segments: [],
        flaggedUnitIds: [],
        reason: 'subprocess_failed',
      };
    }
    const parsed = parseLastJsonObject(res.stdout);
    return sanitizeCrossWindowIdentityOutput(parsed, probes);
  } catch (err) {
    signal.throwIfAborted();
    return {
      status: 'skipped',
      sfaceAvailable: false,
      clipAvailable: false,
      segments: [],
      flaggedUnitIds: [],
      reason: err instanceof Error && err.name === 'TimeoutError' ? 'timeout' : 'subprocess_error',
    };
  }
}
