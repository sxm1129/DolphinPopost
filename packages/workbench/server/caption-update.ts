import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { ReplicationRecipe } from '../shared/recipe.ts';
import type { JobRecord, JobResult } from '../shared/types.ts';
import type { ResolvedToolPaths } from './config.ts';
import { prepareReference } from './edit-reference.ts';
import { sha256File } from './file-hash.ts';
import { runHardCaptionErase } from './hard-caption-erase.ts';
import type { ChildRunner, ChildRunOptions } from './pipeline.ts';
import { editInputKey } from './source-edit.ts';

// Build new media outside the live inputs. A failed or cancelled edit must
// leave the previous selection, prompt and approved model input usable.
export async function refreshCaptionInput(job: JobRecord, recipe: ReplicationRecipe, tools: ResolvedToolPaths,
  runner: ChildRunner, options: ChildRunOptions, assertCurrent: () => void) {
  const plan = job.plan!;
  const inputs = join(job.workDir, 'inputs');
  const original = join(inputs, 'ref-clip.mp4');
  const clean = join(inputs, 'ref-clip-clean.mp4');
  const originalHash = sha256File(original);
  const hadClean = existsSync(clean);
  const prevCleanHash = hadClean ? sha256File(clean) : null;
  const check = () => {
    options.signal?.throwIfAborted();
    assertCurrent();
    if (plan.editInputKey && plan.editInputKey !== editInputKey(job, plan.editTrack, plan.editReference, plan.portraitEdit)) {
      throw new Error('原片或目标图已变化，请重新分析。');
    }
  };
  check();
  const stage = mkdtempSync(join(job.workDir, '.caption-'));
  try {
    const { enabled, boxes } = recipe.captionErase;
    const erased = enabled && boxes.some(b => b.erase)
      ? await runHardCaptionErase({ inputClipAbs: original, workDir: stage, boxes, tools, runner, options })
      : undefined;
    if (erased && !erased.ok) throw new Error('硬字幕擦除失败，请检查本地视觉环境后重试。');
    let selected = erased?.outputPath;
    if (!selected && plan.editReference) {
      // Never overwrite live inputs/ref-clip.mp4.model.mp4 before check() and originalHash succeed.
      mkdirSync(join(stage, 'inputs'), { recursive: true });
      selected = join(stage, 'inputs/ref-clip.mp4');
      copyFileSync(original, selected);
    }
    const ref = plan.editReference && selected ? await prepareReference(selected, plan.canvasWidth!, plan.canvasHeight!,
      tools.ffmpegBin, runner, options) : undefined;
    check();
    if (sha256File(original) !== originalHash) throw new Error('裁切原片已变化，请重新分析。');
    const nextCleanHash = erased?.outputPath ? sha256File(erased.outputPath) : null;
    const clipChanged = nextCleanHash !== prevCleanHash;
    if (erased?.outputPath) {
      renameSync(erased.outputPath, clean);
      if (ref) renameSync(erased.outputPath + '.model.mp4', clean + '.model.mp4');
      renameSync(join(stage, 'inputs/ref-clip-clean.key'), join(inputs, 'ref-clip-clean.key'));
    } else {
      if (ref && selected) renameSync(selected + '.model.mp4', original + '.model.mp4');
      for (const path of [join(inputs, 'ref-clip-clean.key'), clean + '.model.mp4', clean]) rmSync(path, { force: true });
    }
    const nextPlan = {
      ...plan,
      planVersion: randomUUID(),
      ...(plan.editInputKey && {
        editReference: ref,
        editInputKey: editInputKey({ ...job, recipe }, plan.editTrack, ref, plan.portraitEdit),
      }),
    };
    const nextResult: JobResult = { ...job.result, captionEraseApplied: erased?.report };
    const invalidated = clipChanged || Boolean(plan.editInputKey && nextPlan.editInputKey !== plan.editInputKey);
    if (invalidated) {
      delete nextResult.outputMp4Url;
      delete nextResult.reviewSheetUrl;
      delete nextResult.layerArtifacts;
      delete nextResult.audioMixReport;
      delete nextResult.aigcBadgeApplied;
      delete nextResult.quality;
      delete nextResult.durationSec;
      delete nextResult.speechShare;
      delete nextResult.limitations;
      delete nextResult.renderedVoiceMode;
      delete nextResult.renderedLayout;
      delete nextResult.ctaTailSec;
      delete nextResult.studioModifiedAt;
      delete nextResult.studioExportAvailable;
    }
    return {
      plan: nextPlan,
      result: nextResult,
      invalidated,
    };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}
