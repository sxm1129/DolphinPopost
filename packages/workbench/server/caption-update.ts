import { randomUUID } from 'node:crypto';
import { mkdtempSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { ReplicationRecipe } from '../shared/recipe.ts';
import type { JobRecord } from '../shared/types.ts';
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
  const originalHash = sha256File(original);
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
    const selected = erased?.outputPath ?? original;
    const ref = plan.editReference ? await prepareReference(selected, plan.canvasWidth!, plan.canvasHeight!,
      tools.ffmpegBin, runner, options) : undefined;
    check();
    if (sha256File(original) !== originalHash) throw new Error('裁切原片已变化，请重新分析。');
    const clean = join(inputs, 'ref-clip-clean.mp4');
    if (erased?.outputPath) {
      renameSync(join(stage, 'inputs/ref-clip-clean.key'), join(inputs, 'ref-clip-clean.key'));
      if (ref) renameSync(selected + '.model.mp4', clean + '.model.mp4');
      renameSync(selected, clean);
    } else {
      for (const path of [clean, clean + '.model.mp4', join(inputs, 'ref-clip-clean.key')]) rmSync(path, { force: true });
    }
    return {
      plan: { ...plan, planVersion: randomUUID(), ...(plan.editInputKey && {
        editReference: ref, editInputKey: editInputKey({ ...job, recipe }, plan.editTrack, ref, plan.portraitEdit),
      }) },
      result: { ...job.result, captionEraseApplied: erased?.report },
    };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}
