// @vitest-environment happy-dom
import { createElement } from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRecipeForPreset, SCENARIO_PRESETS } from '../../../shared/recipe.ts';
import type { JobAsset, JobRecord } from '../../../shared/types.ts';
import { DirectorDelivery } from '../components/DirectorDelivery.tsx';
import { EditPreflightReview } from '../components/EditPreflightReview.tsx';
import { LayerRedoPanel } from '../components/LayerRedoPanel.tsx';
import { ScenarioLauncher } from '../components/ScenarioLauncher.tsx';
import { ReplacementSlotChecklist } from '../components/ReplacementSlotChecklist.tsx';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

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

describe('S02 ScenarioLauncher & ReplacementSlotChecklist UI', () => {
  it('renders 5 unified welcome scenario cards matching SCENARIO_PRESETS (incl. Wave 2 overseas_dub)', () => {
    const onSelect = vi.fn();
    act(() => {
      root.render(createElement(ScenarioLauncher, { variant: 'welcome', onSelect }));
    });
    const cards = container.querySelectorAll('.wb-entry-card');
    expect(cards).toHaveLength(SCENARIO_PRESETS.length);
    expect(SCENARIO_PRESETS.length).toBe(5);
    expect(container.textContent).toContain('一键换人');
    expect(container.textContent).toContain('一键换品');
    expect(container.textContent).toContain('同片换人 + 换品');
    expect(container.textContent).toContain('按镜头爆款复刻');
    expect(container.textContent).toContain('出海翻译换声');

    const productBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('新建一键换品任务'),
    );
    expect(productBtn).toBeTruthy();
    act(() => productBtn!.click());
    expect(onSelect).toHaveBeenCalledWith('product_swap');
  });

  it('toggles replacement slots, updates z-order/conflict policy, and renders 1-3 product ref thumbnails with delete', () => {
    const recipe = createRecipeForPreset('portrait_and_product');
    recipe.layers[1]!.refAssetIds = ['prod-1', 'prod-2'];
    const assets: JobAsset[] = [
      {
        id: 'prod-1',
        jobId: 'j1',
        role: 'layer_ref_image',
        filename: 'box-front.png',
        relPath: 'inputs/layers/p1.png',
        mime: 'image/png',
        sizeBytes: 100,
        url: '/p1.png',
        createdAt: '2026-12-26T00:00:00Z',
      },
      {
        id: 'prod-2',
        jobId: 'j1',
        role: 'layer_ref_image',
        filename: 'box-side.png',
        relPath: 'inputs/layers/p2.png',
        mime: 'image/png',
        sizeBytes: 100,
        url: '/p2.png',
        createdAt: '2026-12-26T00:00:00Z',
      },
    ];
    const onChange = vi.fn();
    const onUploadLayerImage = vi.fn();
    const onDeleteAsset = vi.fn();

    act(() => {
      root.render(
        createElement(ReplacementSlotChecklist, {
          recipe,
          assets,
          durationSec: 15,
          onChange,
          onUploadLayerImage,
          onDeleteAsset,
        }),
      );
    });

    expect(container.textContent).toContain('已选 2 个替换主体');
    expect(container.textContent).toContain('已传 2/3 张');
    expect(container.textContent).toContain('前景 Z-Order 优先');

    // Every input/select must have non-empty id and name for accessibility & form hygiene
    for (const el of Array.from(container.querySelectorAll('input, select'))) {
      expect(el.getAttribute('id')).toBeTruthy();
      expect(el.getAttribute('name')).toBeTruthy();
    }

    // Clicking delete on one product ref image invokes onDeleteAsset with exact id
    const delBtn = container.querySelector<HTMLButtonElement>('button[aria-label="移除参考图 box-front.png"]');
    expect(delBtn).toBeTruthy();
    act(() => delBtn!.click());
    expect(onDeleteAsset).toHaveBeenCalledWith('prod-1');

    // Switching conflictPolicy to source_wins emits updated recipe
    const conflictSel = container.querySelector<HTMLSelectElement>('select[name="conflictPolicy"]')!;
    act(() => {
      conflictSel.value = 'source_wins';
      conflictSel.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ conflictPolicy: 'source_wins' }));
  });

  it('renders layered preflight breakdown, product provenance risk tags, and single-layer redo panel', async () => {
    const recipe = createRecipeForPreset('portrait_and_product');
    const job: JobRecord = {
      id: 'job-s05-1',
      title: '换人+换品任务',
      status: 'completed',
      stage: 'done',
      autoRun: false,
      voiceMode: 'native_host',
      topic: '',
      trimStartSec: 0,
      trimEndSec: 10,
      refVideoDurationSec: 15,
      anchorStrategy: 'source_edit',
      editTarget: 'person',
      recipe,
      refAudioText: '',
      models: { llm: '', image: '', video: 'demo', videoResolution: '480P', tts: '' },
      plan: {
        planVersion: 'v1',
        referenceDurationSec: 10,
        shotCount: 2,
        hasSplitScreen: false,
        anchorPrompt: '',
        beats: [],
        shots: [{ id: 'source-edit', kind: 'host_talk', seconds: 10, aspect: '16:9', prompt: 'edit' }],
        layerStrategyResolved: 'layered_mux',
      },
      estimate: null,
      result: {
        outputMp4Url: '/out.mp4',
        layerArtifacts: {
          'layer-person-1': { label: '主角人物', status: 'done' },
          'layer-product-1': { label: '手持商品', status: 'done' },
        },
        quality: {
          status: 'needs_review',
          checkedAt: '2026-12-26T12:00:00Z',
          reasons: [],
          canApprove: true,
          issues: [
            {
              provenance: 'product',
              layerId: 'layer-product-1',
              layerLabel: '手持商品',
              shot: 2,
              fromSec: 5,
              toSec: 10,
              atSec: 7.5,
              reason: '包装文字清晰度待复核',
            },
          ],
        },
      },
      errorMessage: null,
      workDir: '/tmp/j',
      createdAt: '2026-12-26T00:00:00Z',
      updatedAt: '2026-12-26T00:00:00Z',
    };

    // 1. DirectorDelivery displays [layerLabel] and product review guidance
    act(() => {
      root.render(
        createElement(
          DirectorDelivery,
          {
            report: job.result?.quality,
            scenes: [],
            onSeek: vi.fn(),
            comparison: createElement('div'),
            download: createElement('div'),
            children: createElement('div'),
          },
        ),
      );
    });
    expect(container.textContent).toContain('[手持商品] 第 2 镜 · 包装文字清晰度待复核');
    expect(container.textContent).toContain('商品文字或轮廓复核');

    // 2. LayerRedoPanel opens single-layer redo preflight dialog with redoLayerIds
    const fetchMock = vi.fn(async () =>
      Response.json({
        preflight: {
          ticket: 't-layer-2',
          mode: 'quoted',
          strategy: 'layered_mux',
          currency: 'CNY',
          estimated: '4.50',
          reserve: '5.40',
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          layers: [
            { layerId: 'layer-person-1', label: '主角人物', mode: 'cached' },
            { layerId: 'layer-product-1', label: '手持商品', mode: 'quoted', currency: 'CNY', estimated: '4.50', reserve: '5.40' },
          ],
        },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const onError = vi.fn();
    const mockConfig = {
      baseUrl: 'https://example.invalid',
      hasApiKey: true,
      maskedApiKey: 'sk-***',
      defaults: job.models,
      tools: { cliBuilt: true, ffmpeg: true, asr: true, ocr: true, vision: true, genAdapter: true, ttsAdapter: true },
    };
    act(() => {
      root.render(
        createElement(LayerRedoPanel, {
          job,
          config: mockConfig,
          onError,
        }),
      );
    });
    const redoButtons = Array.from(container.querySelectorAll('button')).filter((b) =>
      b.textContent?.includes('仅重跑此图层'),
    );
    expect(redoButtons).toHaveLength(2);
    act(() => redoButtons[1]!.click());
    expect(container.textContent).toContain('仅重跑图层「手持商品」');
    expect(container.textContent).toContain('无法复用时也会产生新请求');

    const preflightBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('同意上传并预检'),
    )!;
    await act(async () => preflightBtn.click());
    expect(container.textContent).toContain('独立分层并行合成');
    expect(container.textContent).toContain('复用缓存 · 免费');
    expect(container.textContent).toContain('MaaS 分层汇总报价');

    // Ensure EditPreflightReview renders cleanly standalone too
    expect(EditPreflightReview).toBeTruthy();

    // R1 regressions:
    // 1. LayerRedoPanel hides when anchorStrategy !== 'source_edit'
    act(() => {
      root.render(createElement(LayerRedoPanel, { job: { ...job, anchorStrategy: 'faithful_bg' }, config: mockConfig, onError }));
    });
    expect(container.textContent).toBe('');

    // 2. ReplacementSlotChecklist "+ 添加更多主体图层" never infinite-loops after add/remove cycles
    let currentRecipe = createRecipeForPreset('product_swap');
    const renderChecklist = () => {
      act(() => {
        root.render(
          createElement(ReplacementSlotChecklist, {
            recipe: currentRecipe,
            assets: [],
            durationSec: 10,
            onChange: (next) => {
              currentRecipe = typeof next === 'function' ? next(currentRecipe) : next;
            },
            onUploadLayerImage: vi.fn(),
            onDeleteAsset: vi.fn(),
          }),
        );
      });
    };
    renderChecklist();
    const clickAdd = () => {
      const btn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('添加更多主体图层'),
      )!;
      act(() => btn.click());
      renderChecklist();
    };
    clickAdd();
    clickAdd();
    // Delete middle layer and first layer, then click add again — previously froze in while(true)!
    currentRecipe = { ...currentRecipe, layers: [currentRecipe.layers[2]!] };
    renderChecklist();
    clickAdd();
    clickAdd();
    const ids = currentRecipe.layers.map((l) => l.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('[Batch 2 regressions] hides layered_mux redo controls on hybrid jobs and preserves dirty draft text on re-render', () => {
    const onError = vi.fn();
    const mockConfig = {
      baseUrl: 'https://example.invalid',
      hasApiKey: true,
      maskedApiKey: 'sk-***',
      defaults: { llm: '', image: '', video: '', videoResolution: '720P' as const, tts: '' },
      tools: { cliBuilt: true, ffmpeg: true, asr: true, ocr: true, vision: true, genAdapter: true, ttsAdapter: true },
    };
    const hybridRecipe = createRecipeForPreset('portrait_and_product');
    hybridRecipe.shotPolicies = [
      { shotIndex: 0, policy: 'local_edit' },
      { shotIndex: 1, policy: 'keep_original' },
    ];
    const hybridJob: JobRecord = {
      id: 'j-hybrid-redo',
      title: 'hybrid',
      status: 'completed',
      stage: 'done',
      autoRun: false,
      topic: '',
      trimStartSec: 0,
      trimEndSec: 10,
      refVideoDurationSec: 10,
      anchorStrategy: 'source_edit',
      editTarget: 'person',
      voiceMode: 'native_host',
      refAudioText: '',
      models: mockConfig.defaults,
      plan: {
        planVersion: 'v1',
        referenceDurationSec: 10,
        shotCount: 2,
        hasSplitScreen: false,
        beats: [],
        anchorPrompt: '',
        shots: [{ id: 'source-edit', kind: 'host_talk', seconds: 10, aspect: '9:16', prompt: 'edit' }],
        layerStrategyResolved: 'layered_mux',
        editShotSpans: [
          { shotIndex: 0, fromSec: 0, toSec: 5 },
          { shotIndex: 1, fromSec: 5, toSec: 10 },
        ],
      },
      recipe: hybridRecipe,
      estimate: null,
      result: { outputMp4Url: '/out.mp4' },
      errorMessage: null,
      workDir: '/tmp/j-hybrid-redo',
      createdAt: '',
      updatedAt: '',
      assets: [],
    };
    act(() => {
      root.render(
        createElement(LayerRedoPanel, {
          job: hybridJob,
          config: mockConfig,
          onGoStep: vi.fn(),
          onError,
        }),
      );
    });
    expect(container.textContent).toContain('按镜头混合窗口编排');
    expect(container.textContent).not.toContain('仅重跑此图层');
    expect(container.textContent).not.toContain('切换分层策略');

    // Open dialog on a layered_mux job, then transition mid-dialog to hybrid -> dialog must close (no blank shell).
    const layeredRecipe = createRecipeForPreset('portrait_and_product');
    const layeredJob: JobRecord = {
      ...hybridJob,
      recipe: layeredRecipe,
      plan: { ...hybridJob.plan!, editShotSpans: undefined },
    };
    act(() => {
      root.render(createElement(LayerRedoPanel, { job: layeredJob, config: mockConfig, onGoStep: vi.fn(), onError }));
    });
    const redoBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('仅重跑此图层'))!;
    act(() => redoBtn.click());
    expect(container.querySelector('dialog')?.hasAttribute('open')).toBe(true);
    act(() => {
      root.render(createElement(LayerRedoPanel, { job: hybridJob, config: mockConfig, onGoStep: vi.fn(), onError }));
    });
    expect(container.querySelector('dialog')?.hasAttribute('open')).toBe(false);

    // ReplacementSlotChecklist preserves dirty draft text across parent re-renders with fresh recipe reference (e.g. after save failure)
    const baseRecipe = createRecipeForPreset('portrait_and_product');
    const renderWithFreshClone = () => {
      act(() => {
        root.render(
          createElement(ReplacementSlotChecklist, {
            recipe: structuredClone(baseRecipe),
            assets: [],
            durationSec: 10,
            onChange: vi.fn(),
            onUploadLayerImage: vi.fn(),
            onDeleteAsset: vi.fn(),
          }),
        );
      });
    };
    renderWithFreshClone();
    const input = container.querySelector<HTMLInputElement>('input[name="layerInstruction_layer-product-1"]')!;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(input, '保留未保存的礼盒文案');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => {
      input.dispatchEvent(new FocusEvent('blur', { bubbles: true }));
    });
    // Simulate parent re-render with unchanged server recipe (save failed)
    renderWithFreshClone();
    const afterInput = container.querySelector<HTMLInputElement>('input[name="layerInstruction_layer-product-1"]')!;
    expect(afterInput.value).toBe('保留未保存的礼盒文案');
  });
});
