import { randomUUID } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  buildHybridWindowPlan,
  hybridUnitFileSlug,
  isHybridLayeredMux,
  MAX_HYBRID_TOTAL_SEC,
  resolveHybridShotSpans,
  type HybridWindowGroup,
} from '../shared/hybrid-plan.ts';
import {
  createRecipeForPreset,
  isPersonLayerKind,
  legacyFieldsFromRecipe,
  MAX_SHOT_HOOK_TEXT_LEN,
  MAX_SHOT_PROMPT_OVERRIDE_LEN,
  type ReplicationRecipe,
  type ScenarioPreset,
} from '../shared/recipe.ts';
import {
  sourceEditPrompt,
  type HookBatchDeriveResult,
  type HookVariantInput,
  type HookVariantSummary,
  type JobAsset,
  type JobPlan,
  type JobRecord,
} from '../shared/types.ts';
import type { ResolvedWorkbenchConfig } from './config.ts';
import type { WorkbenchDb } from './db.ts';
import { sha256File } from './file-hash.ts';
import {
  applyShotHookOverride,
  computeHybridUnitFp,
  resolveGroupShotOverride,
  resolveHybridTemplateFps,
  sliceEditTrackForWindow,
} from './hybrid-window-orchestrator.ts';
import { JobRelayError, resolveRegularFileInside } from './job-relay.ts';
import { applyCrossWindowConsistencyPrompt } from './shot-hybrid-planner.ts';
import {
  editInputKey,
  effectiveSourceClipRel,
  resolveEditTargetAssets,
  validateSourceEditInputBinding,
} from './source-edit.ts';

export const DEFAULT_HOOK_END_SEC = 3;
export const MIN_HOOK_END_SEC = 1;
export const MAX_HOOK_END_SEC = 6;
export const MAX_HOOK_VARIANTS = 8;

const ALLOWED_HOOK_PRESETS = new Set<Exclude<ScenarioPreset, 'custom'>>([
  'portrait_swap',
  'product_swap',
  'portrait_and_product',
]);

function copyRegularFileVerified(srcAbs: string, destAbs: string): string {
  const srcSha = sha256File(srcAbs);
  mkdirSync(dirname(destAbs), { recursive: true });
  copyFileSync(srcAbs, destAbs);
  if (sha256File(destAbs) !== srcSha) {
    throw new JobRelayError(500, '复制母版素材校验失败，请重试。');
  }
  return srcSha;
}

function sameWindowSpan(a: HybridWindowGroup, b: HybridWindowGroup): boolean {
  return (
    Math.abs(a.editFromSec - b.editFromSec) < 1e-3 &&
    Math.abs(a.editToSec - b.editToSec) < 1e-3 &&
    isDeepStrictEqual(a.shotIndices, b.shotIndices)
  );
}

function cloneAssetToChild(params: {
  parentWorkDir: string;
  childWorkDir: string;
  childJobId: string;
  db: WorkbenchDb;
  asset: JobAsset;
  relPath?: string;
}): { childAsset: JobAsset; sha256: string; absPath: string } {
  const { parentWorkDir, childWorkDir, childJobId, db, asset } = params;
  const srcAbs = resolveRegularFileInside(parentWorkDir, asset.relPath);
  if (!srcAbs) {
    throw new JobRelayError(409, `母版素材「${asset.filename}」缺失或路径非法，无法复用缓存。`);
  }
  const relPath = params.relPath ?? asset.relPath;
  const destAbs = join(childWorkDir, relPath);
  const sha256 = copyRegularFileVerified(srcAbs, destAbs);
  const st = lstatSync(destAbs);
  const childAsset = db.upsertAsset({
    id: randomUUID(),
    jobId: childJobId,
    role: asset.role,
    filename: asset.filename,
    relPath,
    mime: asset.mime,
    sizeBytes: st.size,
  });
  return { childAsset, sha256, absPath: destAbs };
}

function canonicalPath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function resolveVerifiedTailImages(params: {
  parentWorkDir: string;
  childWorkDir: string;
  parentReqRel: string;
  fallbackParentImages: string[];
  parentToChildAbsMap: ReadonlyMap<string, string>;
}): { parentImages: string[]; childImages: string[] } | null {
  const { parentWorkDir, childWorkDir, parentReqRel, fallbackParentImages, parentToChildAbsMap } = params;
  const reqAbs = resolveRegularFileInside(parentWorkDir, parentReqRel);
  let rawParentPaths = fallbackParentImages;
  if (reqAbs) {
    try {
      const parsed = JSON.parse(readFileSync(reqAbs, 'utf8')) as { images?: unknown; firstFrame?: unknown };
      if (Array.isArray(parsed.images) && parsed.images.length > 0 && parsed.images.every((p) => typeof p === 'string')) {
        rawParentPaths = parsed.images as string[];
      } else if (typeof parsed.firstFrame === 'string' && parsed.firstFrame.trim()) {
        rawParentPaths = [parsed.firstFrame];
      }
    } catch {
      rawParentPaths = fallbackParentImages;
    }
  }
  const realRoot = canonicalPath(parentWorkDir);
  const parentImages: string[] = [];
  const childImages: string[] = [];
  for (const p of rawParentPaths) {
    const resolvedP = resolve(p);
    const realP = canonicalPath(p);
    const mapped = parentToChildAbsMap.get(realP) ?? parentToChildAbsMap.get(resolvedP) ?? parentToChildAbsMap.get(p);
    if (mapped && existsSync(mapped)) {
      parentImages.push(realP);
      childImages.push(mapped);
      continue;
    }
    // Check if it is a stitched/resized prepared image inside parentWorkDir
    const prefix = `${realRoot}/`;
    const prefixWin = `${realRoot}\\`;
    const rel = realP.startsWith(prefix) ? realP.slice(prefix.length) : realP.startsWith(prefixWin) ? realP.slice(prefixWin.length) : '';
    const insideAbs = rel ? resolveRegularFileInside(parentWorkDir, rel) : null;
    if (!insideAbs) return null;
    const destAbs = join(childWorkDir, rel);
    if (!existsSync(destAbs)) {
      copyRegularFileVerified(insideAbs, destAbs);
    }
    parentImages.push(insideAbs);
    childImages.push(destAbs);
  }
  return { parentImages, childImages };
}

function buildHookVariantPrompt(v: HookVariantInput): { hookPrompt: string; hookText?: string; label: string } {
  if (!v || typeof v !== 'object' || Array.isArray(v)) {
    throw new JobRelayError(400, '每条钩子变体必须是对象。');
  }
  const hookPrompt = typeof v.hookPrompt === 'string' ? v.hookPrompt.trim().slice(0, MAX_SHOT_PROMPT_OVERRIDE_LEN) : '';
  const hookText = typeof v.hookText === 'string' ? v.hookText.trim().slice(0, MAX_SHOT_HOOK_TEXT_LEN) : '';
  const effectivePrompt = hookPrompt || hookText;
  if (!effectivePrompt) {
    throw new JobRelayError(400, '每条钩子变体至少需要填写钩子提示词（hookPrompt）或开场台词（hookText）。');
  }
  const rawLabel = typeof v.label === 'string' ? v.label.trim().slice(0, 40) : '';
  return {
    hookPrompt: effectivePrompt,
    ...(hookText ? { hookText } : {}),
    label: rawLabel,
  };
}

function tryResolveParentHybridContext(parentJob: JobRecord): {
  plan: JobPlan;
  recipe: ReplicationRecipe;
  durationSec: number;
  clipFps: number;
  portraitEdit: boolean;
  spans: ReturnType<typeof resolveHybridShotSpans>;
  parentHybridPlan: ReturnType<typeof buildHybridWindowPlan>;
} | null {
  if (parentJob.anchorStrategy !== 'source_edit' || !parentJob.plan?.editInputKey) return null;
  if (parentJob.result?.dubTargetUrl) return null;
  if (!parentJob.recipe) return null;
  const durationSec = Number(parentJob.plan.referenceDurationSec.toFixed(2));
  if (!Number.isFinite(durationSec) || durationSec <= 0 || durationSec > MAX_HYBRID_TOTAL_SEC) return null;
  const spans = resolveHybridShotSpans(parentJob.plan).map((s) => ({
    shotIndex: s.shotIndex,
    fromSec: s.fromSec,
    toSec: s.toSec,
    ...(s.speakingOnCamera ? { speakingOnCamera: true } : {}),
  }));
  if (spans.length < 2) return null;
  const clipFps = resolveHybridTemplateFps(parentJob.workDir);
  let portraitEdit = false;
  try {
    validateSourceEditInputBinding(parentJob, parentJob.plan, { allowHybridDuration: true });
    portraitEdit = Boolean(parentJob.plan.portraitEdit);
  } catch {
    if (parentJob.plan.portraitEdit) return null;
    try {
      const candidatePlan: JobPlan = { ...parentJob.plan, portraitEdit: true };
      validateSourceEditInputBinding(parentJob, candidatePlan, { allowHybridDuration: true });
      portraitEdit = true;
    } catch {
      return null;
    }
  }
  const parentHybridPlan = buildHybridWindowPlan(spans, parentJob.recipe.shotPolicies, durationSec, {
    tailLockAfterShot: parentJob.recipe.tailLockAfterShot,
  });
  const tailGroups = parentHybridPlan.windowGroups.filter((g) => !g.shotIndices.includes(0));
  const tailReshoots = parentHybridPlan.entries.filter((e) => e.policy === 'ai_reshoot' && e.shotIndex !== 0);
  if (tailGroups.length === 0 && tailReshoots.length === 0) return null;
  return {
    plan: parentJob.plan,
    recipe: parentJob.recipe,
    durationSec,
    clipFps,
    portraitEdit,
    spans,
    parentHybridPlan,
  };
}

function deriveSingleCachedHybridVariant(params: {
  parentJob: JobRecord;
  ctx: NonNullable<ReturnType<typeof tryResolveParentHybridContext>>;
  db: WorkbenchDb;
  jobsDir: string;
  config: ResolvedWorkbenchConfig;
  variant: { hookPrompt: string; hookText?: string; label: string };
  variantIndex: number;
  hookPolicy: 'local_edit' | 'ai_reshoot';
  maxTitleLen: number;
}): HookVariantSummary | null {
  const { parentJob, ctx, db, jobsDir, config, variant, variantIndex, hookPolicy, maxTitleLen } = params;
  const { plan: parentPlan, recipe: parentRecipe, durationSec, portraitEdit, spans, parentHybridPlan } = ctx;
  const parentLayered = isHybridLayeredMux(parentJob, parentPlan);

  const id = `job-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`;
  const workDir = join(jobsDir, id);
  let createdJobId: string | null = null;
  try {
    mkdirSync(join(workDir, 'inputs'), { recursive: true });
    mkdirSync(join(workDir, 'project/assets/hybrid'), { recursive: true });
    const label = variant.label || `钩子 ${String.fromCharCode(65 + (variantIndex % 26))}`;
    const title = `${parentJob.title} · ${label}`.slice(0, maxTitleLen);
    const childRecipe: ReplicationRecipe = structuredClone(parentRecipe);
    const child = db.createJob({
      id,
      title,
      topic: parentJob.topic,
      voiceMode: parentJob.voiceMode,
      autoRun: false,
      trimStartSec: parentJob.trimStartSec,
      trimEndSec: parentJob.trimEndSec,
      anchorStrategy: 'source_edit',
      editTarget: parentJob.editTarget ?? 'auto',
      recipe: childRecipe,
      refAudioText: parentJob.refAudioText ?? '',
      models: { ...parentJob.models },
      workDir,
    });
    createdJobId = child.id;
    if (parentJob.editBox) {
      db.updateJob(child.id, { editBox: structuredClone(parentJob.editBox) });
    }
    db.updateJob(child.id, { refVideoDurationSec: parentJob.refVideoDurationSec ?? durationSec });

    const assetIdMap = new Map<string, string>();
    const parentToChildAbsMap = new Map<string, string>();
    const rolesToCopy = new Set(['ref_video', 'ref_clip', 'person_image', 'layer_ref_image', 'ref_audio']);
    const tailBrollIds = new Set(
      (parentRecipe.shotPolicies ?? [])
        .filter((p) => p.shotIndex !== 0 && p.policy === 'user_broll_replace' && p.brollAssetId)
        .map((p) => p.brollAssetId!),
    );
    const extraRecipeAssetIds = new Set<string>();
    if (parentRecipe.audioMix.customBgmAssetId) extraRecipeAssetIds.add(parentRecipe.audioMix.customBgmAssetId);
    if (parentRecipe.captionErase.endCardCta?.imageAssetId) extraRecipeAssetIds.add(parentRecipe.captionErase.endCardCta.imageAssetId);
    for (const asset of parentJob.assets ?? []) {
      if (!rolesToCopy.has(asset.role) && !tailBrollIds.has(asset.id) && !extraRecipeAssetIds.has(asset.id)) continue;
      const cloned = cloneAssetToChild({
        parentWorkDir: parentJob.workDir,
        childWorkDir: workDir,
        childJobId: child.id,
        db,
        asset,
      });
      assetIdMap.set(asset.id, cloned.childAsset.id);
      parentToChildAbsMap.set(canonicalPath(join(parentJob.workDir, asset.relPath)), cloned.absPath);
    }

    // Preserve ref-clip-clean.mp4 when parent captionErase used it as effectiveSourceClipRel
    const parentCleanClip = effectiveSourceClipRel(parentJob);
    if (parentCleanClip === 'inputs/ref-clip-clean.mp4') {
      const cleanAbs = resolveRegularFileInside(parentJob.workDir, parentCleanClip);
      if (cleanAbs) {
        copyRegularFileVerified(cleanAbs, join(workDir, parentCleanClip));
      }
    }

    // Copy template/template.json plus ref-clip.key, .speech-kind, slots.json, and ref/ regular files
    // so runProduceStage does not falsely trigger speech-kind confirm ref on missing artifacts.
    for (const rel of ['inputs/ref-clip.key', 'template/template.json', 'template/.speech-kind', 'template/slots.json']) {
      const srcAbs = resolveRegularFileInside(parentJob.workDir, rel);
      if (srcAbs) {
        copyRegularFileVerified(srcAbs, join(workDir, rel));
      }
    }
    const copyRegularTree = (relDir: string): void => {
      const srcDir = join(parentJob.workDir, relDir);
      if (!existsSync(srcDir)) return;
      let st;
      try {
        st = lstatSync(srcDir);
      } catch {
        return;
      }
      if (st.isSymbolicLink() || !st.isDirectory()) return;
      const entries = readdirSync(srcDir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const childRel = `${relDir}/${entry.name}`;
        if (entry.isDirectory()) {
          copyRegularTree(childRel);
        } else if (entry.isFile()) {
          const srcFile = resolveRegularFileInside(parentJob.workDir, childRel);
          if (srcFile) {
            copyRegularFileVerified(srcFile, join(workDir, childRel));
          }
        }
      }
    };
    copyRegularTree('ref');

    // Remap asset IDs inside childRecipe (including optional BGM and CTA image refs)
    for (const layer of childRecipe.layers) {
      layer.refAssetIds = layer.refAssetIds.map((aid) => assetIdMap.get(aid) ?? aid);
    }
    if (childRecipe.audioMix.customBgmAssetId) {
      const mappedBgm = assetIdMap.get(childRecipe.audioMix.customBgmAssetId);
      if (mappedBgm) childRecipe.audioMix.customBgmAssetId = mappedBgm;
      else delete childRecipe.audioMix.customBgmAssetId;
    }
    if (childRecipe.captionErase.endCardCta?.imageAssetId) {
      const mappedCta = assetIdMap.get(childRecipe.captionErase.endCardCta.imageAssetId);
      if (mappedCta) childRecipe.captionErase.endCardCta.imageAssetId = mappedCta;
      else delete childRecipe.captionErase.endCardCta.imageAssetId;
    }
    const basePolicies = (parentRecipe.shotPolicies ?? []).map((p) => ({
      ...p,
      ...(p.brollAssetId ? { brollAssetId: assetIdMap.get(p.brollAssetId) ?? p.brollAssetId } : {}),
      ...(p.shotIndex === 0 ? { promptOverride: undefined, hookText: undefined } : {}),
    }));
    const withoutShot0 = basePolicies.filter((p) => p.shotIndex !== 0);
    const prevShot0 = parentRecipe.shotPolicies?.find((p) => p.shotIndex === 0);
    const effectiveHookPolicy: 'local_edit' | 'ai_reshoot' =
      hookPolicy === 'local_edit' && prevShot0?.policy === 'ai_reshoot'
        ? 'ai_reshoot'
        : hookPolicy;
    const shot0Policy = {
      shotIndex: 0,
      policy: effectiveHookPolicy,
      ...(prevShot0?.activeLayerIds?.length ? { activeLayerIds: prevShot0.activeLayerIds } : {}),
      promptOverride: variant.hookPrompt,
      ...(variant.hookText ? { hookText: variant.hookText } : {}),
    };
    childRecipe.shotPolicies = [shot0Policy, ...withoutShot0].sort((a, b) => a.shotIndex - b.shotIndex);
    db.updateJob(child.id, { recipe: childRecipe });

    const hydratedChild = db.getJob(child.id);
    if (!hydratedChild) throw new JobRelayError(500, '读取钩子变体任务失败。');
    const childPlan: JobPlan = structuredClone(parentPlan);
    if (portraitEdit) childPlan.portraitEdit = true;
    childPlan.editInputKey = editInputKey(hydratedChild, childPlan.editTrack, childPlan.editReference, portraitEdit);
    validateSourceEditInputBinding(hydratedChild, childPlan, { allowHybridDuration: true });

    const childHybridPlan = buildHybridWindowPlan(spans, childRecipe.shotPolicies, durationSec, {
      tailLockAfterShot: childRecipe.tailLockAfterShot,
    });
    const model = hydratedChild.models.video || config.defaults.video;
    const resolution = hydratedChild.models.videoResolution || config.defaults.videoResolution;
    const aspect = parentPlan.aspect || parentPlan.shots[0]?.aspect || '9:16';
    const basePrompt = parentPlan.shots[0]?.prompt?.trim() || parentJob.topic.trim();
    const isJointMultiLayer = Boolean(
      parentRecipe.layers.length > 1 && parentPlan.layerStrategyResolved === 'joint_single_call',
    );
    const parentBillableTotal =
      parentHybridPlan.windowGroups.length + parentHybridPlan.entries.filter((e) => e.policy === 'ai_reshoot').length;
    const childBillableTotal =
      childHybridPlan.windowGroups.length + childHybridPlan.entries.filter((e) => e.policy === 'ai_reshoot').length;
    const parentTargetAssets = resolveEditTargetAssets(parentJob);
    const fallbackParentImages = parentTargetAssets.map((a) => join(parentJob.workDir, a.relPath));

    let cachedTailUnits = 0;

    // 1. Copy & re-key verified cached tail local_edit_window units (matching by exact span & shotIndices)
    const parentTailGroups = parentHybridPlan.windowGroups.filter((g) => !g.shotIndices.includes(0));
    const childTailGroups = childHybridPlan.windowGroups.filter((g) => !g.shotIndices.includes(0));
    for (const pGroup of parentTailGroups) {
      const cGroup = childTailGroups.find((g) => sameWindowSpan(pGroup, g));
      if (!cGroup) continue;
      const pSrcAbs = resolveRegularFileInside(parentJob.workDir, `project/assets/hybrid/src-${pGroup.id}.mp4`);
      const pKeyAbs = resolveRegularFileInside(parentJob.workDir, `project/assets/hybrid/src-${pGroup.id}.mp4.key`);
      if (!pSrcAbs || !pKeyAbs) continue;
      const pSrcSha = sha256File(pSrcAbs);
      const seconds = Math.max(4, Math.min(15, Math.ceil(pGroup.editDurationSec)));

      const layerCandidates = parentLayered
        ? parentRecipe.layers.map((layer) => ({
            layer,
            pUnitId: `${pGroup.id}::${layer.id}`,
            cUnitId: `${cGroup.id}::${layer.id}`,
            pBase: parentPlan.layerPrompts?.[layer.id] ?? basePrompt,
            pTarget: isPersonLayerKind(layer.kind) ? ('person' as const) : ('object' as const),
            pTrack: sliceEditTrackForWindow(parentPlan.layerTracks?.[layer.id], pGroup),
            pRawImgs: layer.refAssetIds
              .map((aid) => (parentJob.assets ?? []).find((a) => a.id === aid))
              .filter((a): a is JobAsset => Boolean(a))
              .map((a) => join(parentJob.workDir, a.relPath)),
          }))
        : [
            {
              layer: undefined,
              pUnitId: pGroup.id,
              cUnitId: cGroup.id,
              pBase: basePrompt,
              pTarget: parentJob.editTarget,
              pTrack: sliceEditTrackForWindow(parentPlan.editTrack, pGroup),
              pRawImgs: fallbackParentImages,
            },
          ];

      let copiedSrcForGroup = false;
      for (const item of layerCandidates) {
        const pSlug = hybridUnitFileSlug(item.pUnitId);
        const cSlug = hybridUnitFileSlug(item.cUnitId);
        const pOutAbs = resolveRegularFileInside(parentJob.workDir, `project/assets/hybrid/out-${pSlug}.mp4`);
        const pFpAbs = resolveRegularFileInside(parentJob.workDir, `project/assets/hybrid/out-${pSlug}.mp4.workbench-req.sha256`);
        if (!pOutAbs || !pFpAbs) continue;
        const imgs = resolveVerifiedTailImages({
          parentWorkDir: parentJob.workDir,
          childWorkDir: workDir,
          parentReqRel: `inputs/req-hybrid-${pSlug}.json`,
          fallbackParentImages: item.pRawImgs,
          parentToChildAbsMap,
        });
        if (!imgs || imgs.parentImages.length === 0) continue;

        const pEffectiveBase = applyShotHookOverride(
          item.pBase,
          resolveGroupShotOverride(pGroup, parentRecipe.shotPolicies),
        );
        const pWindowBase =
          !item.layer && isJointMultiLayer
            ? pEffectiveBase
            : sourceEditPrompt(item.pTarget, pEffectiveBase, item.pTrack);
        const pPrompt = applyCrossWindowConsistencyPrompt(pWindowBase, pGroup, parentBillableTotal);
        const cPrompt = applyCrossWindowConsistencyPrompt(pWindowBase, cGroup, childBillableTotal);
        if (pPrompt !== cPrompt) continue;

        const parentExpectedFp = computeHybridUnitFp({
          baseUrl: config.baseUrl,
          model,
          resolution,
          voiceMode: parentJob.voiceMode,
          kind: 'local_edit_window',
          ...(item.layer ? { layerId: item.layer.id } : {}),
          editInputKey: parentPlan.editInputKey,
          srcWindowSha256: pSrcSha,
          images: imgs.parentImages,
          prompt: pPrompt,
          seconds,
          aspect,
          audio: false,
        });
        if (readFileSync(pFpAbs, 'utf8').trim() !== parentExpectedFp) continue;

        if (!copiedSrcForGroup) {
          copyRegularFileVerified(pSrcAbs, join(workDir, `project/assets/hybrid/src-${cGroup.id}.mp4`));
          copyRegularFileVerified(pKeyAbs, join(workDir, `project/assets/hybrid/src-${cGroup.id}.mp4.key`));
          copiedSrcForGroup = true;
        }
        const cOutAbs = join(workDir, `project/assets/hybrid/out-${cSlug}.mp4`);
        copyRegularFileVerified(pOutAbs, cOutAbs);
        const childExpectedFp = computeHybridUnitFp({
          baseUrl: config.baseUrl,
          model,
          resolution,
          voiceMode: hydratedChild.voiceMode,
          kind: 'local_edit_window',
          ...(item.layer ? { layerId: item.layer.id } : {}),
          editInputKey: childPlan.editInputKey,
          srcWindowSha256: pSrcSha,
          images: imgs.childImages,
          prompt: cPrompt,
          seconds,
          aspect,
          audio: false,
        });
        writeFileSync(`${cOutAbs}.workbench-req.sha256`, childExpectedFp, { mode: 0o600 });
        cachedTailUnits += 1;
      }
    }

    // 2. Copy & re-key verified cached tail ai_reshoot units (shotIndex !== 0)
    const parentTailReshoots = parentHybridPlan.entries.filter((e) => e.policy === 'ai_reshoot' && e.shotIndex !== 0);
    for (const pEntry of parentTailReshoots) {
      const cEntry = childHybridPlan.entries.find(
        (e) => e.policy === 'ai_reshoot' && e.shotIndex === pEntry.shotIndex,
      );
      if (!cEntry || Math.abs(pEntry.fromSec - cEntry.fromSec) > 1e-3 || Math.abs(pEntry.toSec - cEntry.toSec) > 1e-3) {
        continue;
      }
      if (parentBillableTotal !== childBillableTotal) continue;
      const unitId = `reshoot-${pEntry.shotIndex}`;
      const pOutAbs = resolveRegularFileInside(parentJob.workDir, `project/assets/hybrid/out-${unitId}.mp4`);
      const pFpAbs = resolveRegularFileInside(parentJob.workDir, `project/assets/hybrid/out-${unitId}.mp4.workbench-req.sha256`);
      if (!pOutAbs || !pFpAbs) continue;
      const reqAbs = resolveRegularFileInside(parentJob.workDir, `inputs/req-hybrid-${unitId}.json`);
      let pPrompt = '';
      let pSeconds = Math.max(4, Math.min(15, Math.ceil(pEntry.durationSec)));
      let pAudio = parentJob.voiceMode !== 'clone_narration';
      let pFirstFrame: string | null = null;
      if (!reqAbs) continue;
      try {
        const parsed = JSON.parse(readFileSync(reqAbs, 'utf8')) as {
          prompt?: unknown;
          seconds?: unknown;
          audio?: unknown;
          firstFrame?: unknown;
        };
        if (typeof parsed.prompt !== 'string' || !parsed.prompt.trim()) continue;
        pPrompt = parsed.prompt;
        if (typeof parsed.seconds === 'number' && Number.isFinite(parsed.seconds)) pSeconds = parsed.seconds;
        if (typeof parsed.audio === 'boolean') pAudio = parsed.audio;
        pFirstFrame = typeof parsed.firstFrame === 'string' && parsed.firstFrame.trim() ? parsed.firstFrame : null;
      } catch {
        continue;
      }
      let cFirstFrame: string | null = null;
      if (pFirstFrame) {
        const imgs = resolveVerifiedTailImages({
          parentWorkDir: parentJob.workDir,
          childWorkDir: workDir,
          parentReqRel: `inputs/req-hybrid-${unitId}.json`,
          fallbackParentImages: [pFirstFrame],
          parentToChildAbsMap,
        });
        if (!imgs || imgs.childImages.length !== 1) continue;
        pFirstFrame = imgs.parentImages[0]!;
        cFirstFrame = imgs.childImages[0]!;
      }
      const parentExpectedFp = computeHybridUnitFp({
        baseUrl: config.baseUrl,
        model,
        resolution,
        voiceMode: parentJob.voiceMode,
        kind: 'ai_reshoot',
        editInputKey: parentPlan.editInputKey,
        firstFrame: pFirstFrame,
        prompt: pPrompt,
        seconds: pSeconds,
        aspect,
        audio: pAudio,
      });
      if (readFileSync(pFpAbs, 'utf8').trim() !== parentExpectedFp) continue;

      const cOutAbs = join(workDir, `project/assets/hybrid/out-${unitId}.mp4`);
      copyRegularFileVerified(pOutAbs, cOutAbs);
      const childExpectedFp = computeHybridUnitFp({
        baseUrl: config.baseUrl,
        model,
        resolution,
        voiceMode: hydratedChild.voiceMode,
        kind: 'ai_reshoot',
        editInputKey: childPlan.editInputKey,
        firstFrame: cFirstFrame,
        prompt: pPrompt,
        seconds: pSeconds,
        aspect,
        audio: pAudio,
      });
      writeFileSync(`${cOutAbs}.workbench-req.sha256`, childExpectedFp, { mode: 0o600 });
      cachedTailUnits += 1;
    }

    if (cachedTailUnits === 0) {
      db.deleteJob(child.id);
      rmSync(workDir, { recursive: true, force: true });
      return null;
    }

    db.updateJob(child.id, {
      status: 'awaiting_confirm',
      stage: 'plan',
      plan: childPlan,
    });
    const refClipAbs = resolveRegularFileInside(workDir, effectiveSourceClipRel(hydratedChild));
    const sourceSha256 = refClipAbs ? sha256File(refClipAbs) : '';
    const finalChild = db.getJob(child.id);
    if (!finalChild) throw new JobRelayError(500, '创建钩子变体后读取记录失败。');
    return {
      job: finalChild,
      sourceSha256,
      label,
      hookEndSec: spans[0]!.toSec,
      tailMode: 'cached_hybrid',
      cachedTailUnits,
      hookPolicy: effectiveHookPolicy,
    };
  } catch (err) {
    if (createdJobId) {
      try {
        db.deleteJob(createdJobId);
      } catch {
        // best-effort rollback
      }
    }
    rmSync(workDir, { recursive: true, force: true });
    throw err;
  }
}

function deriveSingleKeepOriginalVariant(params: {
  parentJob: JobRecord;
  parentFinalAbs: string;
  sourceSha256: string;
  durationSec: number;
  hookEndSec: number;
  hookPolicy: 'local_edit' | 'ai_reshoot';
  preset: Exclude<ScenarioPreset, 'custom'>;
  variant: { hookPrompt: string; hookText?: string; label: string };
  variantIndex: number;
  db: WorkbenchDb;
  jobsDir: string;
  maxTitleLen: number;
}): HookVariantSummary {
  const {
    parentJob,
    parentFinalAbs,
    sourceSha256,
    durationSec,
    hookEndSec,
    hookPolicy,
    preset,
    variant,
    variantIndex,
    db,
    jobsDir,
    maxTitleLen,
  } = params;

  const id = `job-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`;
  const workDir = join(jobsDir, id);
  const childVideoRel = 'inputs/ref_video.mp4';
  const childVideoAbs = join(workDir, childVideoRel);
  mkdirSync(join(workDir, 'inputs'), { recursive: true });
  let createdJobId: string | null = null;
  try {
    copyRegularFileVerified(parentFinalAbs, childVideoAbs);
    const parentStat = lstatSync(childVideoAbs);
    const recipe = createRecipeForPreset(preset);
    if (durationSec > 15 && preset === 'portrait_and_product') {
      recipe.multiLayerStrategy = 'joint_single_call';
    }
    recipe.tailLockAfterShot = 0;
    recipe.shotPolicies = [
      {
        shotIndex: 0,
        policy: hookPolicy,
        promptOverride: variant.hookPrompt,
        ...(variant.hookText ? { hookText: variant.hookText } : {}),
      },
      {
        shotIndex: 1,
        policy: 'keep_original',
      },
    ];
    const synced = legacyFieldsFromRecipe(recipe);
    const label = variant.label || `钩子 ${String.fromCharCode(65 + (variantIndex % 26))}`;
    const title = `${parentJob.title} · ${label}`.slice(0, maxTitleLen);
    const child = db.createJob({
      id,
      title,
      topic: variant.hookPrompt,
      voiceMode: 'native_host',
      autoRun: false,
      trimStartSec: 0,
      trimEndSec: Math.min(MAX_HYBRID_TOTAL_SEC, durationSec),
      anchorStrategy: synced.anchorStrategy,
      editTarget: synced.editTarget,
      recipe,
      refAudioText: '',
      models: { ...parentJob.models },
      workDir,
    });
    createdJobId = child.id;
    db.updateJob(child.id, { refVideoDurationSec: durationSec });
    db.upsertAsset({
      id: randomUUID(),
      jobId: child.id,
      role: 'ref_video',
      filename: `${parentJob.id}-final.mp4`,
      relPath: childVideoRel,
      mime: 'video/mp4',
      sizeBytes: parentStat.size,
    });
    const hydrated = db.getJob(child.id);
    if (!hydrated) throw new JobRelayError(500, '创建钩子变体后读取记录失败。');
    return {
      job: hydrated,
      sourceSha256,
      label,
      hookEndSec,
      tailMode: 'keep_original',
      cachedTailUnits: 0,
      hookPolicy,
    };
  } catch (err) {
    if (createdJobId) {
      try {
        db.deleteJob(createdJobId);
      } catch {
        // best-effort rollback
      }
    }
    rmSync(workDir, { recursive: true, force: true });
    throw err;
  }
}

/**
 * 1 母版 × N 前 3s 钩子 A/B 裂变:
 * Reuses verified cached hybrid tail segments (0 extra billing & 0 tail re-dispatch)
 * whenever available, otherwise forks read-only from final.mp4 locking the 3–N s tail
 * segment to keep_original (0 extra fee).
 */
export function deriveHookVariants(params: {
  parentJob: JobRecord;
  db: WorkbenchDb;
  jobsDir: string;
  config: ResolvedWorkbenchConfig;
  variants: ReadonlyArray<HookVariantInput>;
  hookEndSec?: number;
  hookPolicy?: 'local_edit' | 'ai_reshoot';
  lockTailMode?: 'auto' | 'cached_hybrid' | 'keep_original';
  preset?: string;
  maxTitleLen?: number;
}): HookBatchDeriveResult {
  const { parentJob, db, jobsDir, config, maxTitleLen = 80 } = params;
  if (!Array.isArray(params.variants) || params.variants.length < 1 || params.variants.length > MAX_HOOK_VARIANTS) {
    throw new JobRelayError(400, `钩子变体数量须为 1–${MAX_HOOK_VARIANTS} 条。`);
  }
  const normalizedVariants = params.variants.map(buildHookVariantPrompt);
  const hookEndSecRaw = params.hookEndSec === undefined ? DEFAULT_HOOK_END_SEC : params.hookEndSec;
  if (typeof hookEndSecRaw !== 'number' || !Number.isFinite(hookEndSecRaw) || hookEndSecRaw < MIN_HOOK_END_SEC || hookEndSecRaw > MAX_HOOK_END_SEC) {
    throw new JobRelayError(400, `钩子时长须为 ${MIN_HOOK_END_SEC}–${MAX_HOOK_END_SEC} 秒。`);
  }
  const hookEndSec = Number(hookEndSecRaw.toFixed(2));
  const lockTailMode = params.lockTailMode ?? 'auto';
  if (lockTailMode !== 'auto' && lockTailMode !== 'cached_hybrid' && lockTailMode !== 'keep_original') {
    throw new JobRelayError(400, 'lockTailMode 仅支持 auto / cached_hybrid / keep_original。');
  }
  const hybridCtx = lockTailMode !== 'keep_original' ? tryResolveParentHybridContext(parentJob) : null;
  if (lockTailMode === 'cached_hybrid' && !hybridCtx) {
    throw new JobRelayError(409, '当前母版缺少可复用的多镜混编后段缓存，请选择「自动」或「锁定保留原后段」。');
  }
  const parentShot0Policy = hybridCtx?.recipe.shotPolicies?.find((p) => p.shotIndex === 0)?.policy;
  const defaultHookPolicy: 'local_edit' | 'ai_reshoot' =
    hybridCtx && (parentShot0Policy === 'local_edit' || parentShot0Policy === 'ai_reshoot')
      ? parentShot0Policy
      : hybridCtx
        ? 'local_edit'
        : 'ai_reshoot';
  const hookPolicy = params.hookPolicy ?? defaultHookPolicy;
  if (hookPolicy !== 'local_edit' && hookPolicy !== 'ai_reshoot') {
    throw new JobRelayError(400, 'hookPolicy 仅支持 local_edit 或 ai_reshoot。');
  }
  const defaultPreset: Exclude<ScenarioPreset, 'custom'> =
    parentJob.recipe?.preset && ALLOWED_HOOK_PRESETS.has(parentJob.recipe.preset as Exclude<ScenarioPreset, 'custom'>)
      ? (parentJob.recipe.preset as Exclude<ScenarioPreset, 'custom'>)
      : 'product_swap';
  const presetRaw = params.preset === undefined ? defaultPreset : params.preset;
  if (typeof presetRaw !== 'string' || !ALLOWED_HOOK_PRESETS.has(presetRaw as Exclude<ScenarioPreset, 'custom'>)) {
    throw new JobRelayError(400, `不支持的钩子裂变预设：${String(presetRaw)}`);
  }
  const preset = presetRaw as Exclude<ScenarioPreset, 'custom'>;

  let parentFinalAbs: string | null = null;
  let finalSha256 = '';
  let finalDurationSec = 0;
  if (lockTailMode !== 'cached_hybrid') {
    parentFinalAbs = resolveRegularFileInside(parentJob.workDir, 'project/out/final.mp4');
    if (parentFinalAbs && parentJob.result?.outputMp4Url) {
      finalSha256 = sha256File(parentFinalAbs);
      const candidates = [
        parentJob.result?.durationSec,
        parentJob.plan?.referenceDurationSec,
        parentJob.trimEndSec - parentJob.trimStartSec,
      ];
      finalDurationSec = Number(
        (candidates.find((v) => typeof v === 'number' && Number.isFinite(v) && v > 0) ?? 10).toFixed(2),
      );
    } else if (!hybridCtx) {
      throw new JobRelayError(409, '当前任务尚未产出可裂变的成片 final.mp4 或多镜混编后段缓存。');
    }
  }
  if (!hybridCtx && finalDurationSec <= hookEndSec + 0.5) {
    throw new JobRelayError(409, `原成片时长 ${finalDurationSec.toFixed(2)}s 不足以拆分前 ${hookEndSec}s 钩子与后段演示。`);
  }

  const created: HookVariantSummary[] = [];
  try {
    for (let i = 0; i < normalizedVariants.length; i++) {
      const variant = normalizedVariants[i]!;
      let summary: HookVariantSummary | null = null;
      if (hybridCtx) {
        summary = deriveSingleCachedHybridVariant({
          parentJob,
          ctx: hybridCtx,
          db,
          jobsDir,
          config,
          variant,
          variantIndex: i,
          hookPolicy,
          maxTitleLen,
        });
      }
      if (!summary) {
        if (lockTailMode === 'cached_hybrid') {
          throw new JobRelayError(409, '未命中已校验的母版后段缓存文件，无法以 cached_hybrid 模式派生。');
        }
        if (!parentFinalAbs || finalDurationSec <= hookEndSec + 0.5) {
          throw new JobRelayError(409, '母版后段缓存不可用且 final.mp4 不满足裂变时长要求。');
        }
        summary = deriveSingleKeepOriginalVariant({
          parentJob,
          parentFinalAbs,
          sourceSha256: finalSha256,
          durationSec: finalDurationSec,
          hookEndSec,
          hookPolicy,
          preset,
          variant,
          variantIndex: i,
          db,
          jobsDir,
          maxTitleLen,
        });
      }
      created.push(summary);
    }
    return {
      parentJobId: parentJob.id,
      hookEndSec: created[0]?.hookEndSec ?? hookEndSec,
      variants: created,
    };
  } catch (err) {
    for (const item of created) {
      try {
        db.deleteJob(item.job.id);
      } catch {
        // best-effort rollback
      }
      rmSync(item.job.workDir, { recursive: true, force: true });
    }
    throw err;
  }
}
