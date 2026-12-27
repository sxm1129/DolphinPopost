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
});
