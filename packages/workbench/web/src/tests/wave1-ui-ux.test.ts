// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRecipeForPreset } from '../../../shared/recipe.ts';
import type { GroupedModels, JobRecord, WorkbenchPublicConfig } from '../../../shared/types.ts';
import { EMPTY_MODELS, FALLBACK_CONFIG } from '../api.ts';
import { EditPreflightReview, formatQuoteAmount } from '../components/EditPreflightReview.tsx';
import { SourceEditCostReview } from '../components/ClipReview.tsx';
import { SidebarJobs } from '../components/SidebarJobs.tsx';
import { Step2ReviewPlan } from '../components/Step2ReviewPlan.tsx';
import { Step3Progress } from '../components/Step3Progress.tsx';

let container: HTMLElement;
let root: Root;

function makeJob(overrides: Partial<JobRecord> = {}): JobRecord {
  return {
    id: 'job-w1',
    title: '一键换人任务',
    status: 'draft',
    stage: 'upload',
    autoRun: false,
    topic: '',
    trimStartSec: 0,
    trimEndSec: 8,
    refVideoDurationSec: 12,
    anchorStrategy: 'source_edit',
    editTarget: 'person',
    voiceMode: 'native_host',
    refAudioText: '',
    models: { llm: '', image: '', video: 'provider/vid-1', videoResolution: '480P', tts: '' },
    plan: null,
    estimate: null,
    result: null,
    errorMessage: null,
    workDir: '/tmp/job-w1',
    createdAt: '2026-12-25T10:30:00Z',
    updatedAt: '2026-12-25T10:30:00Z',
    assets: [],
    ...overrides,
  };
}

function makeConfig(): WorkbenchPublicConfig {
  return {
    ...FALLBACK_CONFIG,
    baseUrl: 'https://maas.example.test',
    hasApiKey: true,
    maskedApiKey: 'sk-***',
    defaults: { llm: '', image: '', video: '', videoResolution: '480P', tts: '' },
  };
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe('Wave 1 UI/UE/UX regressions', () => {
  it('formats trailing zeros in preflight quote amounts without losing sub-cent precision', () => {
    expect(formatQuoteAmount('4.500000', 'CNY')).toBe('CNY 4.50');
    expect(formatQuoteAmount('5.400000', 'CNY')).toBe('CNY 5.40');
    expect(formatQuoteAmount('1.502', 'CNY')).toBe('CNY 1.502');
    expect(formatQuoteAmount('0.004500', 'CNY')).toBe('CNY 0.0045');
    expect(formatQuoteAmount('4', 'USD')).toBe('USD 4.00');
    expect(formatQuoteAmount('~2.5', 'CNY')).toBe('CNY ~2.5');
    expect(formatQuoteAmount('   ', 'CNY')).toBe('未提供');
    expect(formatQuoteAmount('4.5', '')).toBe('4.50');
    expect(formatQuoteAmount(undefined, 'CNY')).toBe('未提供');
  });

  it('always displays timestamp and mode tag on unique portrait jobs in SidebarJobs', () => {
    const portrait = makeJob({ id: 'j-p', title: '一键换人任务', anchorStrategy: 'source_edit', editTarget: 'person' });
    const objEdit = makeJob({ id: 'j-e', title: '物体替换', anchorStrategy: 'source_edit', editTarget: 'object' });
    const remake = makeJob({ id: 'j-r', title: '咖啡机种草', anchorStrategy: 'faithful_bg', editTarget: undefined });

    act(() =>
      root.render(
        createElement(SidebarJobs, {
          jobs: [portrait, objEdit, remake],
          activeJobId: 'j-p',
          onSelect: vi.fn(),
          onCreate: vi.fn(),
          onDelete: vi.fn(),
        }),
      ),
    );

    const times = container.querySelectorAll('.wb-job-time');
    expect(times).toHaveLength(3);
    const modeTags = Array.from(container.querySelectorAll('.wb-job-mode-tag'), (el) => el.textContent);
    expect(modeTags).toEqual(['换人', '编辑', '复刻']);
  });

  it('renders sticky modal body/footer slots in EditPreflightReview and formats live quote cleanly', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          preflight: {
            mode: 'quoted',
            ticket: 't-1',
            currency: 'CNY',
            estimated: '4.500000',
            reserve: '5.400000',
          },
        }),
      ),
    );

    act(() =>
      root.render(
        createElement(EditPreflightReview, {
          jobId: 'job-w1',
          portrait: true,
          disabled: false,
          prepare: async () => ({
            confirmClips: true as const,
            confirmSourceEdit: true as const,
            planVersion: 'v1',
            confirmedQuote: 'q1',
            confirmedPlan: {
              referenceDurationSec: 8,
              shotCount: 1,
              hasSplitScreen: false,
              anchorPrompt: '',
              beats: [],
              shots: [{ id: 'source-edit', kind: 'host_talk' as const, seconds: 8, aspect: '9:16' as const, prompt: '换人' }],
            },
          }),
          submit: vi.fn(),
          cancel: vi.fn(),
          children: createElement('div', null, 'summary'),
        }),
      ),
    );

    expect(container.querySelector('.wb-modal-body')).not.toBeNull();
    expect(container.querySelector('.wb-modal-foot')).not.toBeNull();

    const checkBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('同意上传并预检'))!;
    await act(async () => {
      checkBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('CNY 4.50');
    expect(container.textContent).toContain('CNY 5.40');
    expect(container.textContent).not.toContain('4.500000');
  });

  it('shows progress bar, wait hint, elapsed timer, and paid-stage cancel confirm in Step3Progress', async () => {
    const confirmMock = vi.fn(() => false);
    vi.stubGlobal('confirm', confirmMock);
    const fetchMock = vi.fn(async () => Response.json({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);

    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-25T12:00:00Z'));
      const queuedJob = makeJob({
        status: 'queued',
        stage: 'video_gen',
        updatedAt: '2026-12-25T11:55:00Z',
      });
      act(() =>
        root.render(
          createElement(Step3Progress, {
            job: queuedJob,
            onJobUpdated: vi.fn(),
            onError: vi.fn(),
          }),
        ),
      );
      expect(container.textContent).toContain('排队已等待 05:00');
      expect(container.querySelector('.wb-stage-row-active')).toBeNull();

      // Transitioning from queued -> generating on the same stage resets the elapsed timer
      const job = makeJob({
        status: 'generating',
        stage: 'video_gen',
        updatedAt: new Date(Date.now() - 65_000).toISOString(),
      });
      act(() =>
        root.render(
          createElement(Step3Progress, {
            job,
            onJobUpdated: vi.fn(),
            onError: vi.fn(),
          }),
        ),
      );
      const bar = container.querySelector('[role="progressbar"]')!;
      expect(bar).not.toBeNull();
      expect(bar.getAttribute('aria-valuenow')).toBe('43');
      expect(container.textContent).toContain('云端模型生成中，通常需要 5–12 分钟');
      expect(container.textContent).toContain('01:05');

      act(() => {
        vi.advanceTimersByTime(2000);
      });
      expect(container.textContent).toContain('01:07');

      // Cancelling during paid generating stage requires confirmation
      const cancelBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('取消当前任务'))!;
      await act(async () => cancelBtn.click());
      expect(confirmMock).toHaveBeenCalledTimes(1);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
      vi.useRealTimers();
    }
  });

  it('keeps an enabled Step 2 nav button when clone_narration fails missing ref_audio', () => {
    const job = makeJob({
      anchorStrategy: 'faithful_bg',
      editTarget: undefined,
      voiceMode: 'clone_narration',
      status: 'failed',
      stage: 'video_gen',
      assets: [],
      plan: {
        referenceDurationSec: 8,
        shotCount: 1,
        hasSplitScreen: false,
        anchorPrompt: '测试',
        beats: [],
        shots: [{ id: 'host-01', kind: 'host_talk', seconds: 8, aspect: '9:16', prompt: '口播' }],
      },
    });
    const onGoStep = vi.fn();
    act(() =>
      root.render(
        createElement(Step3Progress, {
          job,
          onJobUpdated: vi.fn(),
          onError: vi.fn(),
          onGoStep,
        }),
      ),
    );
    const editBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('返回 ② 修改脚本'))!;
    expect(editBtn).toBeDefined();
    expect(editBtn.disabled).toBe(false);
    act(() => editBtn.click());
    expect(onGoStep).toHaveBeenCalledWith(2);
  });

  it('deduplicates onGoStep(2) retry buttons on failed Stage 2 source_edit jobs', () => {
    const job = makeJob({
      status: 'failed',
      stage: 'video_gen',
      plan: {
        referenceDurationSec: 8,
        shotCount: 1,
        hasSplitScreen: false,
        anchorPrompt: '',
        beats: [],
        shots: [{ id: 'source-edit', kind: 'host_talk', seconds: 8, aspect: '9:16', prompt: '换人' }],
      },
    });
    const onGoStep = vi.fn();
    act(() =>
      root.render(
        createElement(Step3Progress, {
          job,
          onJobUpdated: vi.fn(),
          onError: vi.fn(),
          onGoStep,
        }),
      ),
    );
    const goStep2Btns = [...container.querySelectorAll('button')].filter((b) =>
      b.textContent?.includes('返回②') || b.textContent?.includes('返回步骤②'),
    );
    expect(goStep2Btns).toHaveLength(1);
  });

  it('allows clearing secondary shot start time input cleanly with Backspace in Step2ReviewPlan', () => {
    const catalog: GroupedModels = { ...EMPTY_MODELS, video: ['provider/vid-1'], all: ['provider/vid-1'] };
    const job = makeJob({
      anchorStrategy: 'faithful_bg',
      editTarget: undefined,
      status: 'awaiting_confirm',
      stage: 'plan',
      plan: {
        referenceDurationSec: 8,
        shotCount: 2,
        hasSplitScreen: true,
        anchorPrompt: '测试定妆照',
        beats: [{ index: 0, startSec: 0, endSec: 8, originalText: '原句', newText: '新句', maxChars: 20 }],
        shots: [
          { id: 'host-01', kind: 'host_talk', seconds: 8, aspect: '9:16', prompt: '主口播' },
          { id: 'broll-01', kind: 'broll', mode: 'split_screen', seconds: 3.7, aspect: '9:16', prompt: '副镜', splitStartSec: 1.5, splitEndSec: 5.2 },
        ],
      },
    });

    act(() =>
      root.render(
        createElement(Step2ReviewPlan, {
          job,
          config: makeConfig(),
          models: catalog,
          onJobUpdated: vi.fn(),
          onError: vi.fn(),
        }),
      ),
    );

    const startInput = container.querySelector<HTMLInputElement>('input[aria-label="broll-01 开始时间（秒）"]')!;
    expect(startInput.value).toBe('1.5');
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(startInput, '');
      startInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(startInput.value).toBe('');

    // Blur without typing restores canonical saved value (React delegates onBlur via focusout)
    act(() => {
      startInput.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });
    expect(startInput.value).toBe('1.5');
  });

  it('shows layer_ref_image previews alongside person_image in SourceEditCostReview', () => {
    const plan = {
      referenceDurationSec: 8,
      shotCount: 1,
      hasSplitScreen: false,
      anchorPrompt: '',
      beats: [],
      layerStrategyResolved: 'layered_mux' as const,
      layerPrompts: { 'layer-person': '换人', 'layer-product': '换杯' },
      shots: [{ id: 'source-edit', kind: 'host_talk' as const, seconds: 8, aspect: '9:16' as const, prompt: '换人' }],
    };
    const recipe = createRecipeForPreset('portrait_and_product');
    recipe.multiLayerStrategy = 'layered_mux';
    recipe.layers = [
      {
        id: 'layer-person',
        kind: 'person_head',
        label: '主播层',
        zOrder: 20,
        refAssetIds: ['p-img'],
        instruction: '换人',
      },
      {
        id: 'layer-product',
        kind: 'product_handheld',
        label: '商品层',
        zOrder: 30,
        refAssetIds: ['l-img-1', 'l-img-2'],
        instruction: '换杯',
      },
    ];
    const multiJob = makeJob({
      recipe,
      assets: [
        { id: 'clip-1', jobId: 'job-w1', role: 'ref_clip', filename: 'trim.mp4', relPath: 'inputs/ref-clip.mp4', mime: 'video/mp4', sizeBytes: 100, url: '/api/jobs/job-w1/clip.mp4', createdAt: 't1' },
        { id: 'p-img', jobId: 'job-w1', role: 'person_image', filename: 'host.png', relPath: 'inputs/host.png', mime: 'image/png', sizeBytes: 100, url: '/api/jobs/job-w1/host.png', createdAt: 't2' },
        { id: 'l-img-1', jobId: 'job-w1', role: 'layer_ref_image', filename: 'cup-front.png', relPath: 'inputs/layers/cup-front.png', mime: 'image/png', sizeBytes: 100, url: '/api/jobs/job-w1/cup-front.png', createdAt: 't3' },
        { id: 'l-img-2', jobId: 'job-w1', role: 'layer_ref_image', filename: 'cup-side.png', relPath: 'inputs/layers/cup-side.png', mime: 'image/png', sizeBytes: 100, url: '', createdAt: 't4' },
      ],
    });

    act(() =>
      root.render(
        createElement(SourceEditCostReview, {
          job: multiJob,
          plan,
          model: 'provider/vid-1',
        }),
      ),
    );

    const imgs = Array.from(container.querySelectorAll<HTMLImageElement>('img.wb-thumb-preview'));
    expect(imgs).toHaveLength(2);
    expect(imgs.map((img) => img.getAttribute('src'))).toEqual([
      '/api/jobs/job-w1/host.png?v=t2',
      '/api/jobs/job-w1/cup-front.png?v=t3',
    ]);
    expect(container.textContent).toContain('目标参考图（共 3 张）');
    expect(container.textContent).toContain('目标图（主播层） · host.png');
    expect(container.textContent).toContain('目标图（商品层） · cup-front.png');
    expect(container.textContent).toContain('目标图（商品层） · cup-side.png');
    expect(container.textContent).toContain('暂无预览');

    // Empty target state avoids rendering broken <img>
    act(() =>
      root.render(
        createElement(SourceEditCostReview, {
          job: makeJob({ assets: [] }),
          plan: { ...plan, layerStrategyResolved: undefined },
          model: 'provider/vid-1',
        }),
      ),
    );
    expect(container.querySelectorAll('img.wb-thumb-preview')).toHaveLength(0);
    expect(container.textContent).toContain('目标图 · 未上传');
  });

  it('mirrors server resolveEditTargetAssets in SourceEditCostReview for multi-layer, single-layer, missing-ref, and legacy jobs', () => {
    const basePlan = {
      referenceDurationSec: 8,
      shotCount: 1,
      hasSplitScreen: false,
      anchorPrompt: '',
      beats: [],
      shots: [{ id: 'source-edit', kind: 'host_talk' as const, seconds: 8, aspect: '9:16' as const, prompt: '替换' }],
    };
    const assets = [
      { id: 'clip-1', jobId: 'job-w1', role: 'ref_clip' as const, filename: 'trim.mp4', relPath: 'inputs/ref-clip.mp4', mime: 'video/mp4', sizeBytes: 100, url: '/clip.mp4', createdAt: 't1' },
      { id: 'orphan-person', jobId: 'job-w1', role: 'person_image' as const, filename: 'old-host.png', relPath: 'inputs/old-host.png', mime: 'image/png', sizeBytes: 100, url: '/old-host.png', createdAt: 't2' },
      { id: 'orphan-layer', jobId: 'job-w1', role: 'layer_ref_image' as const, filename: 'orphan-cup.png', relPath: 'inputs/layers/orphan.png', mime: 'image/png', sizeBytes: 100, url: '/orphan.png', createdAt: 't3' },
      { id: 'active-person', jobId: 'job-w1', role: 'person_image' as const, filename: 'active-host.png', relPath: 'inputs/active-host.png', mime: 'image/png', sizeBytes: 100, url: '/active-host.png', createdAt: 't4' },
      { id: 'active-cup', jobId: 'job-w1', role: 'layer_ref_image' as const, filename: 'active-cup.png', relPath: 'inputs/layers/active-cup.png', mime: 'image/png', sizeBytes: 100, url: '/active-cup.png', createdAt: 't5' },
    ];

    // 1. Multi-layer recipe: follows layer/refAssetIds order, deduplicates shared IDs, excludes unreferenced assets
    const multiRecipe = createRecipeForPreset('portrait_and_product');
    multiRecipe.multiLayerStrategy = 'layered_mux';
    multiRecipe.layers = [
      { id: 'layer-product', kind: 'product_handheld', label: '商品层', zOrder: 30, refAssetIds: ['active-cup', 'active-person'], instruction: '换杯' },
      { id: 'layer-person', kind: 'person_head', label: '主播层', zOrder: 20, refAssetIds: ['active-person'], instruction: '换人' },
    ];
    act(() =>
      root.render(createElement(SourceEditCostReview, {
        job: makeJob({ recipe: multiRecipe, assets }),
        plan: { ...basePlan, layerStrategyResolved: 'layered_mux', layerPrompts: { 'layer-product': '换杯', 'layer-person': '换人' } },
        model: 'provider/vid-1',
      })),
    );
    expect(Array.from(container.querySelectorAll<HTMLImageElement>('img.wb-thumb-preview'), (img) => img.getAttribute('src'))).toEqual([
      '/active-cup.png?v=t5',
      '/active-host.png?v=t4',
    ]);
    expect(container.textContent).toContain('目标参考图（共 2 张）');
    expect(container.textContent).not.toContain('old-host.png');
    expect(container.textContent).not.toContain('orphan-cup.png');

    // 2. Single-layer recipe: includes only referenced asset, ignores unreferenced person_image & layer_ref_image
    const singleRecipe = createRecipeForPreset('product_swap');
    singleRecipe.layers = [
      { id: 'layer-only', kind: 'product_handheld', label: '商品层', zOrder: 30, refAssetIds: ['active-cup'], instruction: '换杯' },
    ];
    act(() =>
      root.render(createElement(SourceEditCostReview, {
        job: makeJob({ recipe: singleRecipe, assets }),
        plan: basePlan,
        model: 'provider/vid-1',
      })),
    );
    expect(Array.from(container.querySelectorAll<HTMLImageElement>('img.wb-thumb-preview'), (img) => img.getAttribute('src'))).toEqual([
      '/active-cup.png?v=t5',
    ]);
    expect(container.textContent).not.toContain('old-host.png');
    expect(container.textContent).not.toContain('active-host.png');
    expect(container.textContent).not.toContain('orphan-cup.png');

    // 3. Recipe with dangling refAssetIds falls back to first person_image only
    const danglingRecipe = createRecipeForPreset('product_swap');
    danglingRecipe.layers = [
      { id: 'layer-dangling', kind: 'product_handheld', label: '商品层', zOrder: 30, refAssetIds: ['missing-id'], instruction: '换杯' },
    ];
    act(() =>
      root.render(createElement(SourceEditCostReview, {
        job: makeJob({ recipe: danglingRecipe, assets }),
        plan: basePlan,
        model: 'provider/vid-1',
      })),
    );
    expect(Array.from(container.querySelectorAll<HTMLImageElement>('img.wb-thumb-preview'), (img) => img.getAttribute('src'))).toEqual([
      '/old-host.png?v=t2',
    ]);
    expect(container.textContent).not.toContain('active-host.png');
    expect(container.textContent).not.toContain('orphan-cup.png');

    // 4. Absent recipe falls back to first person_image only (never extra person_image or layer_ref_image)
    act(() =>
      root.render(createElement(SourceEditCostReview, {
        job: makeJob({ recipe: undefined, assets }),
        plan: basePlan,
        model: 'provider/vid-1',
      })),
    );
    expect(Array.from(container.querySelectorAll<HTMLImageElement>('img.wb-thumb-preview'), (img) => img.getAttribute('src'))).toEqual([
      '/old-host.png?v=t2',
    ]);
    expect(container.textContent).not.toContain('active-host.png');
    expect(container.textContent).not.toContain('active-cup.png');
    expect(container.textContent).not.toContain('orphan-cup.png');
  });

  it('keeps SidebarJobs create menu open across Safari/Firefox blur(relatedTarget=null) on click while closing on Escape and outside click', () => {
    const onCreate = vi.fn();
    const job = makeJob({ id: 'j-menu', title: '菜单测试' });
    act(() =>
      root.render(
        createElement(SidebarJobs, {
          jobs: [job],
          activeJobId: 'j-menu',
          onSelect: vi.fn(),
          onCreate,
          onDelete: vi.fn(),
        }),
      ),
    );

    const toggleBtn = container.querySelector<HTMLButtonElement>('.wb-split-toggle')!;
    act(() => {
      toggleBtn.click();
    });

    const menuItem = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
      .find((el) => el.textContent?.includes('一键换品'))!;
    expect(menuItem).toBeDefined();

    // Simulate macOS Safari/Firefox: mousedown inside menu (preventDefault called), blur with relatedTarget=null, then click
    const mdEvent = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    act(() => {
      menuItem.dispatchEvent(mdEvent);
    });
    expect(mdEvent.defaultPrevented).toBe(true);

    act(() => {
      menuItem.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: null }));
    });
    // Menu must remain mounted so click fires reliably
    expect(container.querySelector('[role="menu"]')).not.toBeNull();

    act(() => {
      menuItem.click();
    });
    expect(onCreate).toHaveBeenCalledWith('product_swap');
    expect(container.querySelector('[role="menu"]')).toBeNull();

    // Escape closes menu cleanly
    act(() => {
      toggleBtn.click();
    });
    expect(container.querySelector('[role="menu"]')).not.toBeNull();
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(container.querySelector('[role="menu"]')).toBeNull();
    expect(document.activeElement).toBe(toggleBtn);

    // Outside focusout (no pointer inside) closes menu cleanly
    const outsideBtn = document.createElement('button');
    document.body.appendChild(outsideBtn);
    try {
      act(() => {
        toggleBtn.click();
      });
      const firstItem = container.querySelector<HTMLButtonElement>('[role="menuitem"]')!;
      act(() => {
        firstItem.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: outsideBtn }));
      });
      expect(container.querySelector('[role="menu"]')).toBeNull();

      // Outside pointerdown closes menu cleanly
      act(() => {
        toggleBtn.click();
      });
      expect(container.querySelector('[role="menu"]')).not.toBeNull();
      act(() => {
        document.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
      });
      expect(container.querySelector('[role="menu"]')).toBeNull();
    } finally {
      outsideBtn.remove();
    }
  });

  it('does not latch SidebarJobs pointerInsideSplitRef on right-click, Ctrl+click, contextmenu, or window blur', () => {
    const job = makeJob({ id: 'j-menu-latch', title: '菜单防锁测试' });
    act(() =>
      root.render(
        createElement(SidebarJobs, {
          jobs: [job],
          activeJobId: 'j-menu-latch',
          onSelect: vi.fn(),
          onCreate: vi.fn(),
          onDelete: vi.fn(),
        }),
      ),
    );
    const toggleBtn = container.querySelector<HTMLButtonElement>('.wb-split-toggle')!;
    const openMenuAndGetItem = () => {
      act(() => toggleBtn.click());
      return container.querySelector<HTMLButtonElement>('[role="menuitem"]')!;
    };

    // 1. Right-click (button: 2) does not latch pointerInsideSplitRef
    let item = openMenuAndGetItem();
    act(() => {
      item.dispatchEvent(new MouseEvent('pointerdown', { button: 2, bubbles: true, cancelable: true }));
      item.dispatchEvent(new MouseEvent('mousedown', { button: 2, bubbles: true, cancelable: true }));
      item.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: null }));
    });
    expect(container.querySelector('[role="menu"]')).toBeNull();

    // 2. macOS Ctrl+click (button: 0, ctrlKey: true) does not latch pointerInsideSplitRef
    item = openMenuAndGetItem();
    act(() => {
      item.dispatchEvent(new MouseEvent('pointerdown', { button: 0, ctrlKey: true, bubbles: true, cancelable: true }));
      item.dispatchEvent(new MouseEvent('mousedown', { button: 0, ctrlKey: true, bubbles: true, cancelable: true }));
      item.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: null }));
    });
    expect(container.querySelector('[role="menu"]')).toBeNull();

    // 3. contextmenu clears latched pointerInsideSplitRef even if a child stops bubbling
    item = openMenuAndGetItem();
    const stopBubble = (e: Event) => e.stopPropagation();
    item.addEventListener('contextmenu', stopBubble);
    try {
      act(() => {
        item.dispatchEvent(new MouseEvent('mousedown', { button: 0, bubbles: true, cancelable: true }));
        item.dispatchEvent(new MouseEvent('contextmenu', { button: 2, bubbles: true, cancelable: true }));
        item.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: null }));
      });
      expect(container.querySelector('[role="menu"]')).toBeNull();
    } finally {
      item.removeEventListener('contextmenu', stopBubble);
    }

    // 4. window blur clears latched pointerInsideSplitRef
    item = openMenuAndGetItem();
    act(() => {
      item.dispatchEvent(new MouseEvent('mousedown', { button: 0, bubbles: true, cancelable: true }));
      window.dispatchEvent(new Event('blur'));
      item.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: null }));
    });
    expect(container.querySelector('[role="menu"]')).toBeNull();

    // 5. Primary left-click mousedown still protects against focusout(relatedTarget=null)
    item = openMenuAndGetItem();
    act(() => {
      item.dispatchEvent(new MouseEvent('mousedown', { button: 0, bubbles: true, cancelable: true }));
      item.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: null }));
    });
    expect(container.querySelector('[role="menu"]')).not.toBeNull();
  });
});
