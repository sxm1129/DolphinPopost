// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRecipeForPreset, hasStructuralRecipeChange } from '../../../shared/recipe.ts';
import type { JobRecord } from '../../../shared/types.ts';
import { api } from '../api.ts';
import { JobRelayBar } from '../components/JobRelayBar.tsx';
import { RightPreviewPanel } from '../components/RightPreviewPanel.tsx';
import { ShotStrategyMatrix } from '../components/ShotStrategyMatrix.tsx';
import { MAX_UPLOAD_BYTES } from '../hooks/useJobDraft.ts';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

function makeJob(): JobRecord {
  const recipe = createRecipeForPreset('portrait_and_product');
  recipe.shotPolicies = [
    { shotIndex: 0, policy: 'local_edit' },
    { shotIndex: 1, policy: 'user_broll_replace' },
    { shotIndex: 2, policy: 'local_edit' },
  ];
  return {
    id: 'j-hybrid-ui',
    title: 'hybrid ui',
    status: 'awaiting_confirm',
    stage: 'plan',
    autoRun: false,
    topic: '',
    trimStartSec: 0,
    trimEndSec: 18,
    refVideoDurationSec: 18,
    anchorStrategy: 'source_edit',
    editTarget: 'person',
    voiceMode: 'native_host',
    refAudioText: '',
    models: { llm: '', image: '', video: '', videoResolution: '720P', tts: '' },
    plan: null,
    recipe,
    estimate: null,
    result: { outputMp4Url: '/api/jobs/j-hybrid-ui/files/project/out/final.mp4' },
    errorMessage: null,
    workDir: '/tmp/j-hybrid-ui',
    createdAt: '',
    updatedAt: 'rev-1',
    assets: [],
  };
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

describe('Wave 3 UI: ShotStrategyMatrix & JobRelayBar', () => {
  it('renders <4s padding notice, zero-fee savings, and persists strategy change without structural invalidation', async () => {
    const job = makeJob();
    const updatedSpy = vi.fn();
    const updateJobSpy = vi.spyOn(api, 'updateJob').mockImplementation(async (_id, patch) => ({
      job: { ...job, ...patch, updatedAt: 'rev-2' } as JobRecord,
    }));

    // shotPolicies change must NOT trigger destructive structural invalidation
    const nextRecipe = structuredClone(job.recipe!);
    nextRecipe.shotPolicies = [{ shotIndex: 0, policy: 'keep_original' }];
    expect(hasStructuralRecipeChange(job.recipe, nextRecipe)).toBe(false);

    act(() => {
      root.render(
        createElement(ShotStrategyMatrix, {
          job,
          shots: [
            { shotIndex: 0, fromSec: 0, toSec: 10 },
            { shotIndex: 1, fromSec: 10, toSec: 14.88 },
            { shotIndex: 2, fromSec: 14.88, toSec: 18 }, // 3.12s isolated shot
          ],
          sourceDurationSec: 18,
          onJobUpdated: updatedSpy,
          onError: vi.fn(),
        }),
      );
    });

    expect(container.textContent).toContain('局部编辑窗口 2 段');
    expect(container.textContent).toContain('零编辑费 1 镜');
    expect(container.textContent).toContain('0.88s');
    expect(container.textContent).toContain('上传实拍视频（0 费）');

    const sel0 = container.querySelector<HTMLSelectElement>('select[name="shotPolicy-0"]')!;
    await act(async () => {
      sel0.value = 'keep_original';
      sel0.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(updateJobSpy).toHaveBeenCalledTimes(1);
    const sent = updateJobSpy.mock.calls[0]![1];
    expect(sent.anchorStrategy).toBe('source_edit');
    expect(sent.recipe?.shotPolicies?.[0]?.policy).toBe('keep_original');
    expect(updatedSpy).toHaveBeenCalledTimes(1);
  });

  it('invokes api.deriveJob from JobRelayBar with chosen preset', async () => {
    const child = { ...makeJob(), id: 'j-derived', status: 'draft' as const };
    const deriveSpy = vi.spyOn(api, 'deriveJob').mockResolvedValue({ job: child, sourceSha256: 'abc' });
    const onDerived = vi.fn();

    act(() => {
      root.render(createElement(JobRelayBar, { jobId: 'j-hybrid-ui', onDerivedJob: onDerived, onError: vi.fn() }));
    });
    const sel = container.querySelector<HTMLSelectElement>('select[name="relayPreset"]')!;
    act(() => {
      sel.value = 'overseas_dub';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const btn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('创建接力任务'))!;
    await act(async () => {
      btn.click();
    });
    expect(deriveSpy).toHaveBeenCalledWith('j-hybrid-ui', { preset: 'overseas_dub' });
    expect(onDerived).toHaveBeenCalledWith(child);
  });

  it('prevents ghost broll on partial delete failure and ignores deriveJob completion after unmount', async () => {
    const job = makeJob();
    job.assets = [
      { id: 'broll-1', jobId: job.id, role: 'broll_video', filename: 'clip.mp4', relPath: 'inputs/broll/clip.mp4', mime: 'video/mp4', sizeBytes: 10, url: '', createdAt: '' },
    ];
    job.recipe!.shotPolicies = [
      { shotIndex: 0, policy: 'user_broll_replace', brollAssetId: 'broll-1', activeLayerIds: ['layer-product-1'] },
    ];
    const afterDelete: JobRecord = { ...job, assets: [], updatedAt: 'rev-2' };
    vi.spyOn(api, 'deleteAsset').mockResolvedValue({ job: afterDelete });
    vi.spyOn(api, 'updateJob').mockRejectedValue(new Error('patch failed'));
    const onUpdated = vi.fn();
    const onErr = vi.fn();

    act(() => {
      root.render(
        createElement(ShotStrategyMatrix, {
          job,
          shots: [{ shotIndex: 0, fromSec: 0, toSec: 5 }],
          sourceDurationSec: 5,
          onJobUpdated: onUpdated,
          onError: onErr,
        }),
      );
    });
    const delBtn = container.querySelector<HTMLButtonElement>('button[aria-label="移除实拍素材 clip.mp4"]')!;
    await act(async () => {
      delBtn.click();
    });
    expect(onUpdated).toHaveBeenCalledWith(afterDelete);
    expect(onErr).toHaveBeenCalledWith('patch failed');

    // JobRelayBar must ignore resolve after unmount
    let finishDerive!: (v: { job: JobRecord; sourceSha256: string }) => void;
    vi.spyOn(api, 'deriveJob').mockImplementation(
      () => new Promise((resolve) => { finishDerive = resolve; }),
    );
    const onDerivedAfterUnmount = vi.fn();
    act(() => {
      root.render(createElement(JobRelayBar, { jobId: job.id, onDerivedJob: onDerivedAfterUnmount, onError: vi.fn() }));
    });
    const deriveBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('创建接力任务'))!;
    act(() => { deriveBtn.click(); });
    act(() => { root.unmount(); });
    root = createRoot(container);
    await act(async () => {
      finishDerive({ job: { ...job, id: 'late-child' }, sourceSha256: 'abc' });
    });
    expect(onDerivedAfterUnmount).not.toHaveBeenCalled();
  });

  it('shows accurate recipe badge in RightPreviewPanel and keeps JobRelayBar select inline-sized', () => {
    const dubJob = { ...makeJob(), recipe: createRecipeForPreset('overseas_dub'), anchorStrategy: 'faithful_bg' as const };
    act(() => {
      root.render(createElement(RightPreviewPanel, { job: dubJob, events: [], trimming: true, step: 1 }));
    });
    expect(container.textContent).toContain('出海换声');
    expect(container.textContent).not.toContain('按镜头复刻');

    act(() => {
      root.render(createElement(JobRelayBar, { jobId: dubJob.id, onDerivedJob: vi.fn(), onError: vi.fn() }));
    });
    const sel = container.querySelector<HTMLSelectElement>('select[name="relayPreset"]')!;
    expect(sel.style.width).toBe('auto');
  });

  it('[Batch 2 regressions] releases ShotStrategyMatrix busy state on unmount and preserves queued recipe saves across updatedAt bumps', async () => {
    const { useRecipeActions } = await import('../hooks/useRecipeActions.ts');
    const job = makeJob();
    let resolvePatch!: (v: { job: JobRecord }) => void;
    vi.spyOn(api, 'updateJob').mockImplementation(
      () => new Promise((resolve) => { resolvePatch = resolve; }),
    );
    const busyEvents: boolean[] = [];
    act(() => {
      root.render(
        createElement(ShotStrategyMatrix, {
          job,
          shots: [{ shotIndex: 0, fromSec: 0, toSec: 5 }],
          sourceDurationSec: 5,
          onBusyChange: (b) => busyEvents.push(b),
          onJobUpdated: vi.fn(),
          onError: vi.fn(),
        }),
      );
    });
    const sel0 = container.querySelector<HTMLSelectElement>('select[name="shotPolicy-0"]')!;
    await act(async () => {
      sel0.value = 'keep_original';
      sel0.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(busyEvents).toEqual([true]);
    act(() => { root.unmount(); });
    root = createRoot(container);
    expect(busyEvents).toEqual([true, false]);
    resolvePatch({ job: { ...job, updatedAt: 'rev-late' } });

    // useRecipeActions: stale full-recipe snapshot rejects loudly (no silent overwrite of layer 0),
    // while functional updaters both succeed across updatedAt bumps and preserve both layer edits.
    const seenContexts: string[] = [];
    const seenRecipes: Array<[string, string]> = [];
    let resolveFirst!: (v: { job: JobRecord }) => void;
    let callIdx = 0;
    vi.spyOn(api, 'updateJob').mockImplementation(async (_id, patch) => {
      callIdx += 1;
      seenContexts.push(String(patch.selectionContext ?? ''));
      const r = patch.recipe;
      if (r) seenRecipes.push([r.layers[0]?.instruction ?? '', r.layers[1]?.instruction ?? '']);
      if (callIdx === 1) {
        return new Promise((resolve) => { resolveFirst = resolve; });
      }
      return { job: { ...job, ...patch, updatedAt: `rev-${callIdx + 1}` } as JobRecord };
    });
    let actions!: ReturnType<typeof useRecipeActions>;
    const errors: string[] = [];
    function Harness({ current }: { current: JobRecord }) {
      actions = useRecipeActions({
        job: current,
        disabled: false,
        onJobUpdated: (updated) => {
          root.render(createElement(Harness, { current: updated }));
        },
        onError: (msg) => {
          if (msg) errors.push(msg);
        },
        onSimpleChange: vi.fn(),
      });
      return null;
    }
    act(() => {
      root.render(createElement(Harness, { current: job }));
    });
    const r1 = structuredClone(job.recipe!);
    r1.layers[0]!.instruction = '第一层文案';
    const r2Stale = structuredClone(job.recipe!);
    r2Stale.layers[1]!.instruction = '第二层文案';
    const p1 = actions.persistRecipe(r1);
    const p2 = actions.persistRecipe(r2Stale);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      resolveFirst({ job: { ...job, recipe: r1, updatedAt: 'rev-2' } });
      await Promise.all([p1, p2]);
    });
    expect(seenContexts).toHaveLength(1);
    expect(errors).toEqual(['任务已更新，请核对替换方案后重试。']);

    // Now test functional updaters across updatedAt bump: both succeed and preserve both layer edits.
    errors.length = 0;
    seenContexts.length = 0;
    seenRecipes.length = 0;
    callIdx = 0;
    const f1 = actions.persistRecipe((draft) => {
      draft.layers[0]!.instruction = '层1新文案';
      return draft;
    });
    const f2 = actions.persistRecipe((draft) => {
      draft.layers[1]!.instruction = '层2新文案';
      return draft;
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      resolveFirst({
        job: {
          ...job,
          recipe: (() => {
            const nr = structuredClone(job.recipe!);
            nr.layers[0]!.instruction = '层1新文案';
            return nr;
          })(),
          updatedAt: 'rev-10',
        },
      });
      await Promise.all([f1, f2]);
    });
    expect(errors).toEqual([]);
    expect(seenContexts).toHaveLength(2);
    expect(seenContexts[1]).toContain('rev-10');
    expect(seenRecipes[1]).toEqual(['层1新文案', '层2新文案']);
  });

  it('validates B-roll files client-side before upload (empty, oversize, extension, MIME)', async () => {
    const job = makeJob();
    const uploadSpy = vi.spyOn(api, 'uploadAsset');
    const onError = vi.fn();
    const busyEvents: boolean[] = [];

    act(() => {
      root.render(
        createElement(ShotStrategyMatrix, {
          job,
          shots: [{ shotIndex: 1, fromSec: 0, toSec: 5 }],
          sourceDurationSec: 5,
          onBusyChange: (b) => busyEvents.push(b),
          onJobUpdated: vi.fn(),
          onError,
        }),
      );
    });

    const input = container.querySelector<HTMLInputElement>('input[name="brollVideo-1"]')!;
    const pickFile = async (file: File) => {
      Object.defineProperty(input, 'files', { configurable: true, value: [file] });
      await act(async () => {
        input.dispatchEvent(new Event('change', { bubbles: true }));
      });
    };

    // Empty file
    await pickFile(new File([], 'empty.mp4', { type: 'video/mp4' }));
    expect(onError).toHaveBeenLastCalledWith(expect.stringContaining('为空'));

    // Bad extension
    await pickFile(new File(['data'], 'notes.txt', { type: 'text/plain' }));
    expect(onError).toHaveBeenLastCalledWith(expect.stringContaining('不支持的文件格式'));

    // Spoofed MIME type on allowed extension
    await pickFile(new File(['data'], 'fake.mp4', { type: 'image/png' }));
    expect(onError).toHaveBeenLastCalledWith(expect.stringContaining('不支持的视频 MIME 类型'));

    // Oversize file
    const huge = new File(['x'], 'huge.mp4', { type: 'video/mp4' });
    Object.defineProperty(huge, 'size', { value: MAX_UPLOAD_BYTES + 1 });
    await pickFile(huge);
    expect(onError).toHaveBeenLastCalledWith(expect.stringContaining('文件过大'));

    expect(uploadSpy).not.toHaveBeenCalled();
    expect(busyEvents).toEqual([]);
  });

  it('aborts in-flight B-roll upload on unmount/job switch, resets busy state, and ignores AbortError', async () => {
    const jobA = makeJob();
    const jobB = { ...makeJob(), id: 'j-hybrid-ui-b', updatedAt: 'rev-b1' };
    const signals: AbortSignal[] = [];
    const rejectors: Array<(err: unknown) => void> = [];
    vi.spyOn(api, 'uploadAsset').mockImplementation((_jobId, _role, _file, opts) => {
      if (opts?.signal) signals.push(opts.signal);
      return new Promise((_resolve, reject) => {
        rejectors.push(reject);
        opts?.signal?.addEventListener('abort', () => {
          const err = new Error('上传已取消');
          err.name = 'AbortError';
          reject(err);
        }, { once: true });
      });
    });

    const onError = vi.fn();
    const busyEvents: boolean[] = [];
    const renderMatrix = (job: JobRecord) => {
      act(() => {
        root.render(
          createElement(ShotStrategyMatrix, {
            job,
            shots: [{ shotIndex: 1, fromSec: 0, toSec: 5 }],
            sourceDurationSec: 5,
            onBusyChange: (b) => busyEvents.push(b),
            onJobUpdated: vi.fn(),
            onError,
          }),
        );
      });
    };

    const pickValid = async () => {
      const input = container.querySelector<HTMLInputElement>('input[name="brollVideo-1"]')!;
      Object.defineProperty(input, 'files', {
        configurable: true,
        value: [new File(['video-bytes'], 'clip.mp4', { type: 'video/mp4' })],
      });
      await act(async () => {
        input.dispatchEvent(new Event('change', { bubbles: true }));
      });
    };

    // 1. Job switch aborts active upload and resets busy state without scary error
    renderMatrix(jobA);
    await pickValid();
    expect(signals).toHaveLength(1);
    expect(signals[0]!.aborted).toBe(false);
    expect(busyEvents).toEqual([true]);

    renderMatrix(jobB);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(signals[0]!.aborted).toBe(true);
    expect(busyEvents).toEqual([true, false]);
    expect(onError.mock.calls.filter(([msg]) => Boolean(msg))).toEqual([]);

    // 2. Unmount aborts active upload and ignores AbortError cleanly
    await pickValid();
    expect(signals).toHaveLength(2);
    expect(signals[1]!.aborted).toBe(false);
    expect(busyEvents).toEqual([true, false, true]);

    act(() => { root.unmount(); });
    root = createRoot(container);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(signals[1]!.aborted).toBe(true);
    expect(busyEvents).toEqual([true, false, true, false]);
    expect(onError.mock.calls.filter(([msg]) => Boolean(msg))).toEqual([]);

    // 3. AbortError while still mounted clears busy state and does not show error message
    renderMatrix(jobB);
    await pickValid();
    expect(busyEvents).toEqual([true, false, true, false, true]);
    await act(async () => {
      const abortErr = new Error('上传已取消');
      abortErr.name = 'AbortError';
      rejectors[2]!(abortErr);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(busyEvents).toEqual([true, false, true, false, true, false]);
    expect(onError.mock.calls.filter(([msg]) => Boolean(msg))).toEqual([]);
    expect(container.querySelector<HTMLInputElement>('input[name="brollVideo-1"]')!.disabled).toBe(false);
  });
});
