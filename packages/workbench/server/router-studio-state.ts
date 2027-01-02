import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { QUALITY_POLICY_VERSION, type AssetRole, type JobRecord, type JobResult } from '../shared/types.ts';
import type { UpdateJobPatch, WorkbenchDb } from './db.ts';
import { reviewStoredShots } from './fidelity.ts';
import { parseAnchorKeyFile, readSafeMarkerFile } from './pipeline.ts';
import { clearRecipeBoxes } from './replacement-slots.ts';
import { isRelInside, MAX_STUDIO_SOURCE_BYTES, resolveInside, safeRmPath, type UploadRole } from './router-files.ts';
import { expireVisual, LAYOUT_CHANGED, layoutChanged, visualStamp } from './vision.ts';

export const STUDIO_SYNC_MTIME_SKEW_MS = 2000;

export function invalidateAnchorArtifacts(job: JobRecord, db: WorkbenchDb): void {
  const anchorAsset = db.getAssetByRole(job.id, 'anchor_image');
  if (anchorAsset) {
    safeRmPath(resolveInside(job.workDir, anchorAsset.relPath));
  }
  for (const rel of [
    'inputs/host-anchor.png',
    'inputs/host-anchor.key',
    'inputs/host-anchor-prompt.txt',
    'project/assets/host-anchor.png',
    'project/assets/host-anchor.key',
  ]) {
    safeRmPath(resolveInside(job.workDir, rel));
  }
  const assetsDirAbs = resolveInside(job.workDir, 'project/assets');
  if (assetsDirAbs && existsSync(assetsDirAbs)) {
    try {
      for (const name of readdirSync(assetsDirAbs)) {
        if (/^host-anchor\.png\.[^/\\]+\.tmp(?:\.job\.json(?:\.lock)?)?$/i.test(name)) {
          safeRmPath(resolveInside(job.workDir, `project/assets/${name}`));
        }
      }
    } catch {
      // ignore cleanup errors
    }
  }
  db.deleteAssetsByRoles(job.id, ['anchor_image']);
}

export function clearFinalDeliverables(
  job: JobRecord,
  db: WorkbenchDb,
  nextResult: JobResult,
  options: { removeVoiceTrack?: boolean; resetStatusStage?: 'anchor' | 'plan' } = {},
): { hadFinalArtifacts: boolean; statusReset: boolean } {
  const finalMp4Abs = resolveInside(job.workDir, 'project/out/final.mp4');
  const studioExportsAbs = resolveInside(job.workDir, 'project/.studio/exports');
  const outMp4Abs = resolveInside(job.workDir, 'project/out.mp4');
  const finalAsset = db.getAssetByRole(job.id, 'final_mp4');
  const voiceTrackAsset = options.removeVoiceTrack ? db.getAssetByRole(job.id, 'voice_track') : null;
  const hasFinalOnDisk =
    Boolean(finalMp4Abs && existsSync(finalMp4Abs)) ||
    Boolean(studioExportsAbs && existsSync(studioExportsAbs)) ||
    Boolean(outMp4Abs && existsSync(outMp4Abs));
  const hadFinalArtifacts =
    job.status === 'completed' || Boolean(finalAsset) || hasFinalOnDisk || Boolean(voiceTrackAsset);

  if (hadFinalArtifacts) {
    safeRmPath(finalMp4Abs);
    safeRmPath(studioExportsAbs);
    safeRmPath(outMp4Abs);
    const rolesToDelete: AssetRole[] = ['final_mp4'];
    if (voiceTrackAsset) {
      safeRmPath(resolveInside(job.workDir, voiceTrackAsset.relPath));
      rolesToDelete.push('voice_track');
    }
    db.deleteAssetsByRoles(job.id, rolesToDelete);
    delete nextResult.outputMp4Url;
    delete nextResult.quality;
    delete nextResult.reviewSheetUrl;
    delete nextResult.speechShare;
    delete nextResult.durationSec;
    delete nextResult.limitations;
    delete nextResult.studioExportAvailable;
    delete nextResult.studioModifiedAt;
    delete nextResult.renderedVoiceMode;
    delete nextResult.ctaTailSec;
    delete nextResult.audioMixReport;
    delete nextResult.aigcBadgeApplied;
    delete nextResult.renderedLayout;
    delete nextResult.layerArtifacts;
  }

  return {
    hadFinalArtifacts,
    statusReset: job.status === 'completed' && options.resetStatusStage !== undefined,
  };
}

export function invalidateJobArtifacts(job: JobRecord, role: UploadRole | 'trim', db: WorkbenchDb): void {
  const replacedEditTarget =
    (role === 'person_image' || role === 'layer_ref_image') && job.anchorStrategy === 'source_edit';
  if (role === 'ref_video' || role === 'trim' || replacedEditTarget) {
    if (replacedEditTarget) invalidateAnchorArtifacts(job, db);
    for (const rel of [
      'inputs/ref-clip.mp4',
      'inputs/ref-clip.mp4.model.mp4',
      'inputs/ref-clip.key',
      'inputs/ref-clip-clean.mp4',
      'inputs/ref-clip-clean.mp4.model.mp4',
      'inputs/ref-clip-clean.raw.mp4',
      'inputs/ref-clip-clean.key',
      'inputs/bgm.wav',
      'inputs/vocals.wav',
      'inputs/dub-target.wav',
      'inputs/dub-target.key',
      'inputs/dub-target.txt',
      'inputs/dub-target.wav.maas-job.json',
      'ref',
      'template',
      'generated',
      'project',
    ]) {
      safeRmPath(resolveInside(job.workDir, rel));
    }
    const anchorAsset = db.getAssetByRole(job.id, 'anchor_image');
    const clonedPreviewAsset = db.getAssetByRole(job.id, 'cloned_preview');
    const voiceTrackAsset = db.getAssetByRole(job.id, 'voice_track');
    const rolesToDelete: AssetRole[] = ['ref_clip', 'generated_clip', 'layer_edited_clip', 'dub_target', 'final_mp4'];
    if (anchorAsset && anchorAsset.relPath.startsWith('project/')) {
      rolesToDelete.push('anchor_image');
      safeRmPath(resolveInside(job.workDir, 'inputs/host-anchor-prompt.txt'));
    }
    if (clonedPreviewAsset && clonedPreviewAsset.relPath.startsWith('project/')) {
      rolesToDelete.push('cloned_preview');
    }
    if (voiceTrackAsset && voiceTrackAsset.relPath.startsWith('project/')) {
      rolesToDelete.push('voice_track');
    }
    db.deleteAssetsByRoles(job.id, rolesToDelete);
    const latestRecipe = role === 'ref_video' ? (db.getJob(job.id)?.recipe ?? job.recipe) : undefined;
    db.updateJob(job.id, {
      plan: null,
      estimate: null,
      result: null,
      errorMessage: null,
      ...(role === 'ref_video'
        ? {
            refVideoDurationSec: null,
            trimStartSec: 0,
            trimEndSec: 10.7,
            editBox: null,
            ...(latestRecipe ? { recipe: clearRecipeBoxes(latestRecipe, { clearShotPolicies: true }) } : {}),
          }
        : {}),
      status: 'draft',
      stage: 'upload',
    });
    return;
  }

  if (role === 'person_image') {
    invalidateAnchorArtifacts(job, db);
    const latest = db.getJob(job.id);
    if (latest) {
      const nextResult: JobResult = latest.result ? { ...latest.result } : {};
      delete nextResult.anchorImageUrl;
      delete nextResult.anchorPromptStale;
      const patch: UpdateJobPatch = {};
      const { hadFinalArtifacts, statusReset } = clearFinalDeliverables(latest, db, nextResult, {
        resetStatusStage: 'anchor',
      });
      if (statusReset) {
        patch.status = latest.plan ? 'awaiting_confirm' : 'draft';
        patch.stage = latest.plan ? 'anchor' : 'upload';
        patch.errorMessage = null;
      }
      if (latest.result || hadFinalArtifacts || patch.status !== undefined) {
        patch.result = Object.keys(nextResult).length > 0 ? nextResult : null;
        db.updateJob(job.id, patch);
      }
    }
    return;
  }

  if (role === 'ref_audio') {
    const previewAsset = db.getAssetByRole(job.id, 'cloned_preview');
    if (previewAsset) {
      safeRmPath(resolveInside(job.workDir, previewAsset.relPath));
    }
    const dubAsset = db.getAssetByRole(job.id, 'dub_target');
    if (dubAsset) {
      safeRmPath(resolveInside(job.workDir, dubAsset.relPath));
    }
    for (const rel of [
      'inputs/cloned-preview.wav',
      'inputs/cloned-preview.key',
      'inputs/cloned-preview.txt',
      'inputs/dub-target.wav',
      'inputs/dub-target.key',
      'inputs/dub-target.txt',
      'inputs/dub-target.wav.maas-job.json',
    ]) {
      safeRmPath(resolveInside(job.workDir, rel));
    }
    const inputsDir = resolveInside(job.workDir, 'inputs');
    if (inputsDir) {
      try {
        for (const entry of readdirSync(inputsDir, { withFileTypes: true })) {
          if (
            entry.name.startsWith('cloned-preview-') ||
            entry.name.startsWith('dub-target-') ||
            entry.name.startsWith('dub-beat-')
          ) {
            // Direct child path avoids following a planted symlink target outside workDir.
            safeRmPath(join(inputsDir, entry.name));
          }
        }
      } catch {
        // ignore missing or unreadable inputs dir
      }
    }
    const hybridDir = resolveInside(job.workDir, 'project/assets/hybrid');
    if (hybridDir) {
      try {
        for (const entry of readdirSync(hybridDir, { withFileTypes: true })) {
          if (entry.name.startsWith('dub-')) safeRmPath(join(hybridDir, entry.name));
        }
      } catch {
        // ignore missing or unreadable hybrid dir
      }
    }
    db.deleteAssetsByRoles(job.id, ['cloned_preview', 'dub_target']);
    const latest = db.getJob(job.id);
    if (latest) {
      const nextResult: JobResult = latest.result ? { ...latest.result } : {};
      delete nextResult.clonedWavUrl;
      delete nextResult.previewWavUrl;
      delete nextResult.dubTargetUrl;
      delete nextResult.renderedVoiceMode;
      const patch: UpdateJobPatch = {};
      const { hadFinalArtifacts, statusReset } = clearFinalDeliverables(latest, db, nextResult, {
        removeVoiceTrack: true,
        resetStatusStage: 'plan',
      });
      if (statusReset) {
        patch.status = latest.plan ? 'awaiting_confirm' : 'draft';
        patch.stage = latest.plan ? 'plan' : 'upload';
        patch.errorMessage = null;
      }
      if (latest.result || hadFinalArtifacts || patch.status !== undefined) {
        patch.result = Object.keys(nextResult).length > 0 ? nextResult : null;
        db.updateJob(job.id, patch);
      }
    }
    return;
  }

  if (role === 'cta_image' || role === 'broll_video' || role === 'bgm_audio') {
    const latest = db.getJob(job.id);
    if (latest) {
      const nextResult: JobResult = latest.result ? { ...latest.result } : {};
      const patch: UpdateJobPatch = {};
      const { hadFinalArtifacts, statusReset } = clearFinalDeliverables(latest, db, nextResult, {
        resetStatusStage: 'plan',
      });
      if (statusReset) {
        patch.status = latest.plan ? 'awaiting_confirm' : 'draft';
        patch.stage = latest.plan ? 'plan' : 'upload';
        patch.errorMessage = null;
      }
      if (hadFinalArtifacts || patch.status !== undefined) {
        patch.result = Object.keys(nextResult).length > 0 ? nextResult : null;
        db.updateJob(job.id, patch);
      }
    }
  }
}

export interface StudioExportCandidate {
  absPath: string;
  relPath: string;
  mtimeMs: number;
  sizeBytes: number;
}

export function inspectCandidateExport(projectReal: string, absPath: string, relPath: string): StudioExportCandidate | null {
  try {
    const lst = lstatSync(absPath);
    if (lst.isSymbolicLink() || !lst.isFile()) return null;
    const real = realpathSync(absPath);
    if (!isRelInside(relative(projectReal, real))) return null;
    const st = statSync(real);
    if (!st.isFile() || st.size <= 0) return null;
    return { absPath: real, relPath, mtimeMs: st.mtimeMs, sizeBytes: st.size };
  } catch {
    return null;
  }
}

export function findNewestStudioExport(projectDir: string): StudioExportCandidate | null {
  let projectReal: string;
  try {
    projectReal = realpathSync(projectDir);
  } catch {
    return null;
  }
  const candidates: StudioExportCandidate[] = [];
  const outMp4 = inspectCandidateExport(projectReal, join(projectDir, 'out.mp4'), 'project/out.mp4');
  if (outMp4) candidates.push(outMp4);

  const exportsDir = join(projectDir, '.studio', 'exports');
  try {
    const dirLst = lstatSync(exportsDir);
    if (!dirLst.isSymbolicLink() && dirLst.isDirectory()) {
      const exportsReal = realpathSync(exportsDir);
      if (isRelInside(relative(projectReal, exportsReal))) {
        for (const name of readdirSync(exportsReal)) {
          const lower = name.toLowerCase();
          if (!lower.endsWith('.mp4') || lower.endsWith('.partial.mp4')) continue;
          const candidate = inspectCandidateExport(
            projectReal,
            join(exportsReal, name),
            `project/.studio/exports/${name}`,
          );
          if (candidate) candidates.push(candidate);
        }
      }
    }
  } catch {
    // Missing or unreadable exports dir is normal
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates[0] ?? null;
}

// Studio renders a snapshot. A save during rendering can predate the resulting MP4.
export function studioExportIsStale(projectDir: string, candidate: StudioExportCandidate): boolean {
  const videoPath = resolveInside(projectDir, 'video.json');
  if (!videoPath) return true;
  try {
    if (candidate.relPath.startsWith('project/.studio/exports/')) {
      const markerPath = resolveInside(projectDir, '.studio/last-export.json');
      if (!markerPath) return true;
      const marker = readSafeMarkerFile(markerPath);
      if (marker.exists) {
        if (marker.error) return true;
        const info = JSON.parse(marker.content);
        const file = typeof info?.file === 'string' ? resolve(projectDir, info.file) : null;
        const matchesExport = file === candidate.absPath || file === join(dirname(projectDir), candidate.relPath);
        if (matchesExport && typeof info.sourceHash === 'string') {
          const source = readSafeMarkerFile(videoPath, MAX_STUDIO_SOURCE_BYTES);
          if (!source.exists || source.error) return true;
          const hash = createHash('sha256').update(JSON.stringify(JSON.parse(source.content))).digest('hex');
          return hash !== info.sourceHash;
        }
      }
    }
    // Legacy exports have no snapshot metadata.
    return existsSync(videoPath) && statSync(videoPath).mtimeMs > candidate.mtimeMs;
  } catch {
    return true;
  }
}

export function invalidateChangedOutput(job: JobRecord, db: WorkbenchDb): JobRecord {
  const stored = job.result?.quality;
  let report = stored && reviewStoredShots(stored);
  if (report && layoutChanged(job)) {
    report = expireVisual(report, LAYOUT_CHANGED);
  } else if (report?.visualStamp && report.visualStamp !== visualStamp(job.assets ? job : { ...job, assets: db.listAssets(job.id) })) {
    report = expireVisual(report);
  }
  if (report !== stored) job = { ...job, result: { ...job.result, quality: report } };
  // Before versioning, an interrupted review could leave only a reason and no verdict.
  const pending = report?.status === 'needs_review' && !report.canApprove && !report.manual &&
    !report.artifactHash && report.composite === undefined && !report.shots?.length;
  if (report && !pending && report.policyVersion !== QUALITY_POLICY_VERSION) {
    job = { ...job, result: { ...job.result, quality: {
      ...report, status: report.status === 'needs_iteration' ? 'needs_iteration' : 'needs_review',
      shots: report.shots?.map(s => s.status === 'accepted' ? { ...s, status: 'needs_review' } : s),
      issues: report.issues.map(issue => ({ ...issue, repairs: undefined })),
      manual: false, canApprove: false, reasons: ['逐镜验收标准已升级，请重新质检后再确认。'],
    } } };
  }
  if (!report?.fileStamp) return job;
  try {
    const path = resolveInside(job.workDir, 'project/out/final.mp4');
    const st = path && statSync(path);
    if (st && st.isFile() && [st.size, st.mtimeMs, st.ctimeMs].join('/') === report.fileStamp) return job;
  } catch {
    // No readable file to vouch for the old verdict.
  }
  const result = { ...job.result };
  delete result.quality;
  delete result.reviewSheetUrl;
  delete result.speechShare;
  delete result.durationSec;
  delete result.limitations;
  return { ...job, result };
}

export function enrichJobWithStudioState(
  job: JobRecord,
  db: WorkbenchDb,
  getDefaultImageModel?: () => string,
): JobRecord {
  job = invalidateChangedOutput(job, db);
  try {
    const projectDir = resolveInside(job.workDir, 'project');
    if (!projectDir) return job;

    const finalAbs = join(projectDir, 'out', 'final.mp4');
    let finalMtimeMs = 0;
    let hasFinalFile = false;
    try {
      const st = statSync(finalAbs);
      if (st.isFile() && st.size > 0) {
        finalMtimeMs = st.mtimeMs;
        hasFinalFile = true;
      }
    } catch {
      // final.mp4 not rendered yet
    }

    const finalAsset = db.getAssetByRole(job.id, 'final_mp4');
    const finalAssetMs = finalAsset ? Date.parse(finalAsset.createdAt) || 0 : 0;
    // Recording the asset can happen after a new Studio save. Use the actual file when present.
    const baselineMs = hasFinalFile ? finalMtimeMs : finalAssetMs;

    let studioModifiedAt: string | undefined;
    if (baselineMs > 0) {
      try {
        const vjStat = statSync(join(projectDir, 'video.json'));
        if (vjStat.isFile() && vjStat.mtimeMs > baselineMs) {
          studioModifiedAt = new Date(vjStat.mtimeMs).toISOString();
        }
      } catch {
        // ignore missing video.json
      }
    }

    const newestExport = baselineMs > 0 ? findNewestStudioExport(projectDir) : null;
    const studioExportAvailable = Boolean(
      newestExport && newestExport.mtimeMs > baselineMs + STUDIO_SYNC_MTIME_SKEW_MS &&
        !studioExportIsStale(projectDir, newestExport),
    );

    let anchorPromptStale = false;
    const planAnchorPrompt = typeof job.plan?.anchorPrompt === 'string' ? job.plan.anchorPrompt.trim() : '';
    if (job.anchorStrategy !== 'raw_original' && job.anchorStrategy !== 'source_edit' && job.plan) {
      const hostAnchorAbs = resolveInside(job.workDir, 'project/assets/host-anchor.png');
      const promptFileAbs = resolveInside(job.workDir, 'inputs/host-anchor-prompt.txt');
      const hasAnchor = Boolean(db.getAssetByRole(job.id, 'anchor_image')) || Boolean(hostAnchorAbs && existsSync(hostAnchorAbs));
      if (hasAnchor) {
        if (!promptFileAbs) {
          anchorPromptStale = true;
        } else {
          const promptMarker = readSafeMarkerFile(promptFileAbs);
          if (!promptMarker.exists || promptMarker.error || promptMarker.content.trim() !== planAnchorPrompt) {
            anchorPromptStale = true;
          }
        }
        if (!anchorPromptStale) {
          const anchorKeyAbs = resolveInside(job.workDir, 'inputs/host-anchor.key');
          if (anchorKeyAbs) {
            const keyMarker = readSafeMarkerFile(anchorKeyAbs);
            if (keyMarker.exists) {
              if (keyMarker.error) {
                anchorPromptStale = true;
              } else {
                const keyMeta = parseAnchorKeyFile(keyMarker.content);
                if (!keyMeta) {
                  anchorPromptStale = true;
                } else if (keyMeta.strategy && keyMeta.strategy !== job.anchorStrategy) {
                  anchorPromptStale = true;
                } else if (keyMeta.aspect && job.plan.aspect && keyMeta.aspect !== job.plan.aspect) {
                  anchorPromptStale = true;
                } else if (keyMeta.imageModel) {
                  let effectiveImageModel = job.models.image;
                  if (!effectiveImageModel && getDefaultImageModel) {
                    try {
                      effectiveImageModel = getDefaultImageModel();
                    } catch {
                      effectiveImageModel = '';
                    }
                  }
                  if (effectiveImageModel && keyMeta.imageModel !== effectiveImageModel) {
                    anchorPromptStale = true;
                  }
                }
              }
            }
          }
        }
      }
    }

    const orphanedBudgetCount = db.countOrphanedBudgetReservations(job.id);
    if (!job.result && !studioModifiedAt && !studioExportAvailable && !anchorPromptStale && orphanedBudgetCount === 0) {
      return job;
    }

    const nextResult: JobResult = { ...(job.result ?? {}) };
    if (studioModifiedAt) {
      nextResult.studioModifiedAt = studioModifiedAt;
    } else {
      delete nextResult.studioModifiedAt;
    }
    if (studioExportAvailable || job.result?.studioExportAvailable !== undefined) {
      nextResult.studioExportAvailable = studioExportAvailable;
    }
    if (anchorPromptStale) {
      nextResult.anchorPromptStale = true;
    } else {
      delete nextResult.anchorPromptStale;
    }
    if (orphanedBudgetCount > 0) {
      nextResult.orphanedBudgetCount = orphanedBudgetCount;
    } else {
      delete nextResult.orphanedBudgetCount;
    }
    return { ...job, result: nextResult };
  } catch {
    return job;
  }
}
