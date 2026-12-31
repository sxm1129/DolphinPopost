// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRecipeForPreset } from '../../../shared/recipe.ts';
import type { JobRecord, WorkbenchPublicConfig } from '../../../shared/types.ts';
import { CaptionEraseControl } from '../components/CaptionEraseControl.tsx';
import { AigcBadgeControl, ConsentManifestCard } from '../components/CompliancePanel.tsx';
import { ConfirmDialogProvider } from '../components/ConfirmDialog.tsx';
import { LayerRedoPanel } from '../components/LayerRedoPanel.tsx';
import { RightPreviewPanel } from '../components/RightPreviewPanel.tsx';
import { computeContainedMediaRect } from '../components/SafeAreaOverlay.tsx';
import { Step4Deliver } from '../components/Step4Deliver.tsx';

let root: Root;
let container: HTMLElement;

const cfg: WorkbenchPublicConfig = {
  baseUrl: 'https://maas.example',
  hasApiKey: true,
  maskedApiKey: 'sk-****1234',
  defaults: { llm: 'llm', image: 'img', video: 'vid', videoResolution: '720P', tts: 'tts' },
  tools: { cliBuilt: true, ffmpeg: true, chrome: true, vision: true, lama: true, asr: false, ocr: false, genAdapter: true, ttsAdapter: true },
};

function makeJob(overrides: Partial<JobRecord> = {}): JobRecord {
  const now = '2026-12-31T00:00:00.000Z';
  const recipe = createRecipeForPreset('portrait_and_product');
  return {
    id: 'job-b3-ui',
    title: 'PR-B3 UI',
    status: 'completed',
    stage: 'done',
    autoRun: false,
    topic: '',
    trimStartSec: 0,
    trimEndSec: 20,
    refVideoDurationSec: 20,
    anchorStrategy: 'source_edit',
    editTarget: 'person',
    voiceMode: 'native_host',
    refAudioText: '',
    recipe,
    models: { llm: '', image: '', video: '', videoResolution: '720P', tts: '' },
    plan: {
      planVersion: 'v1',
      referenceDurationSec: 20,
      shotCount: 2,
      hasSplitScreen: false,
      anchorPrompt: '',
      beats: [],
      aspect: '9:16',
      shots: [{ id: 's1', kind: 'host_talk', seconds: 20, aspect: '9:16', prompt: 'edit' }],
      editShotSpans: [
        { shotIndex: 0, fromSec: 0, toSec: 10 },
        { shotIndex: 1, fromSec: 10, toSec: 20 },
      ],
      layerStrategyResolved: 'joint_single_call',
    },
    estimate: null,
    result: { outputMp4Url: '/api/jobs/job-b3-ui/files/project/out/final.mp4' },
    errorMessage: null,
    workDir: '/tmp/job-b3-ui',
    createdAt: now,
    updatedAt: now,
    assets: [],
    ...overrides,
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
  vi.unstubAllGlobals();
});

describe('PR-B3 UI: CTA image upload, hybrid unit redo, safeArea masks & compliance', () => {
  it('renders CTA image preview, upload button, delete callback, and missing-asset badge in CaptionEraseControl', () => {
    const recipe = createRecipeForPreset('overseas_dub');
    recipe.captionErase.endCardCta = {
      enabled: true,
      title: '限时优惠',
      subtitle: '',
      durationSec: 2,
      imageAssetId: 'cta-1',
    };
    const onDeleteAsset = vi.fn();
    const onUploadCtaImage = vi.fn();
    act(() => {
      root.render(
        createElement(CaptionEraseControl, {
          recipe,
          config: cfg,
          assets: [
            {
              id: 'cta-1',
              jobId: 'job-b3-ui',
              role: 'cta_image',
              filename: 'brand.png',
              relPath: 'inputs/cta_image.png',
              mime: 'image/png',
              sizeBytes: 123,
              url: '/api/jobs/job-b3-ui/files/inputs/cta_image.png',
              createdAt: '2026-12-31T00:00:00.000Z',
            },
          ],
          onChange: vi.fn(),
          onUploadCtaImage,
          onDeleteAsset,
        }),
      );
    });
    expect(container.textContent).toContain('brand.png');
    expect(container.textContent).toContain('更换 CTA 配图');
    const rmBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('移除配图'))!;
    act(() => rmBtn.click());
    expect(onDeleteAsset).toHaveBeenCalledWith('cta-1');

    act(() => {
      root.render(
        createElement(CaptionEraseControl, {
          recipe,
          config: cfg,
          assets: [],
          onChange: vi.fn(),
          onUploadCtaImage,
        }),
      );
    });
    expect(container.textContent).toContain('配图资产已缺失');

    // Removing a shared non-cta_image role clears imageAssetId via onChange instead of calling onDeleteAsset
    const onChangeShared = vi.fn();
    const onDeleteShared = vi.fn();
    act(() => {
      root.render(
        createElement(CaptionEraseControl, {
          recipe: {
            ...recipe,
            captionErase: {
              ...recipe.captionErase,
              endCardCta: { enabled: true, title: '限时优惠', subtitle: '', durationSec: 2, imageAssetId: 'layer-img-1' },
            },
          },
          config: cfg,
          assets: [
            {
              id: 'layer-img-1',
              jobId: 'job-b3-ui',
              role: 'layer_ref_image',
              filename: 'product.png',
              relPath: 'inputs/layers/p1.png',
              mime: 'image/png',
              sizeBytes: 100,
              url: '/api/jobs/job-b3-ui/files/inputs/layers/p1.png',
              createdAt: '2026-12-31T00:00:00.000Z',
            },
          ],
          onChange: onChangeShared,
          onDeleteAsset: onDeleteShared,
        }),
      );
    });
    const rmSharedBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('移除配图'))!;
    act(() => rmSharedBtn.click());
    expect(onDeleteShared).not.toHaveBeenCalled();
    expect(onChangeShared).toHaveBeenCalledWith(expect.objectContaining({
      captionErase: expect.objectContaining({
        endCardCta: expect.not.objectContaining({ imageAssetId: expect.anything() }),
      }),
    }));
  });

  it('unlocks hybrid unit redo buttons in LayerRedoPanel and sends redoLayerIds for the selected unit', async () => {
    const preflightBodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).endsWith('/edit-preflight')) {
          preflightBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
          return Response.json({
            preflight: {
              ticket: 't-hybrid-1',
              mode: 'cached',
              strategy: 'hybrid_windows',
            },
          });
        }
        return Response.json({ ok: true });
      }),
    );

    const job = makeJob();
    job.recipe!.shotPolicies = [
      { shotIndex: 0, policy: 'local_edit' },
      { shotIndex: 1, policy: 'ai_reshoot' },
    ];
    await act(async () => {
      root.render(
        createElement(
          ConfirmDialogProvider,
          null,
          createElement(LayerRedoPanel, { job, config: cfg, onError: vi.fn() }),
        ),
      );
    });

    const unitButtons = Array.from(container.querySelectorAll('button')).filter((b) =>
      b.textContent?.includes('重跑此分段'),
    );
    expect(unitButtons).toHaveLength(2);
    expect(container.textContent).toContain('AI 重拍 第 2 镜');
    expect(container.textContent).not.toContain('已参与成片');

    await act(async () => {
      unitButtons[1]!.click();
    });
    const dialog = container.querySelector('dialog')!;
    expect(dialog.hasAttribute('open')).toBe(true);
    const checkBtn = Array.from(dialog.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('预检'),
    );
    if (checkBtn) {
      await act(async () => {
        checkBtn.click();
      });
      expect(preflightBodies[0]?.redoLayerIds).toEqual(['reshoot-1']);
    }

    // Also renders for single-layer >15s hybrid job
    const singleLayerJob = makeJob({
      recipe: {
        ...createRecipeForPreset('portrait_swap'),
        shotPolicies: [{ shotIndex: 0, policy: 'local_edit' }],
      },
    });
    await act(async () => {
      root.render(
        createElement(
          ConfirmDialogProvider,
          null,
          createElement(LayerRedoPanel, { job: singleLayerJob, config: cfg, onError: vi.fn() }),
        ),
      );
    });
    expect(container.textContent).toContain('重跑此分段');
  });

  it('toggles platform safeArea overlay presets in RightPreviewPanel and Step4Deliver', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ manifest: { version: 1, jobId: 'job-b3-ui', updatedAt: '', biometricDataStored: false, entries: [] } })));
    const job = makeJob();
    await act(async () => {
      root.render(createElement(RightPreviewPanel, { job, events: [], step: 2 }));
    });
    const select = container.querySelector<HTMLSelectElement>('select[name="safeAreaPreset"]')!;
    await act(async () => {
      select.value = 'generic';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const box = container.querySelector<HTMLElement>('.wb-safe-box')!;
    expect(box.style.left).toBe('6.00%');
    expect(box.style.top).toBe('8.00%');
    expect(box.style.width).toBe('82.00%');
    expect(box.style.height).toBe('72.00%');
    expect(box.style.boxShadow).toContain('inset 0 0 0 1px');
    expect(box.style.boxShadow).toContain('0 0 0 1px');

    await act(async () => {
      select.value = 'tiktok';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(container.querySelector<HTMLElement>('.wb-safe-box')!.style.width).toBe('76.00%');

    await act(async () => {
      root.render(
        createElement(
          ConfirmDialogProvider,
          null,
          createElement(Step4Deliver, { job, config: cfg, onError: vi.fn() }),
        ),
      );
    });
    const step4Select = container.querySelector<HTMLSelectElement>('select[name="safeAreaPreset"]')!;
    await act(async () => {
      step4Select.value = 'douyin';
      step4Select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(container.querySelector('[data-safe-area-preset="douyin"]')).not.toBeNull();

    // Contained picture rect hugs 9:16 video inside wider box (no pillarbox spillover)
    expect(computeContainedMediaRect(372, 360, 720, 1280)).toEqual({
      left: 84.75,
      top: 0,
      width: 202.5,
      height: 360,
    });
  });

  it('toggles AIGC badge config and submits portrait consent-manifest entry', async () => {
    const onChange = vi.fn();
    const recipe = createRecipeForPreset('viral_remake');
    act(() => {
      root.render(createElement(AigcBadgeControl, { recipe, onChange }));
    });
    const toggle = container.querySelector<HTMLInputElement>('input[name="aigcBadgeEnabled"]')!;
    act(() => toggle.click());
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({
      aigcBadge: expect.objectContaining({ enabled: true, label: 'AI 生成', position: 'top_left' }),
    }));

    // Enter commits labelDraft cleanly without double-commit on blur
    const onLabelChange = vi.fn();
    const enabledRecipe = { ...recipe, aigcBadge: { enabled: true, label: 'AI 生成', position: 'top_left' as const } };
    act(() => {
      root.render(createElement(AigcBadgeControl, { recipe: enabledRecipe, onChange: onLabelChange }));
    });
    const labelInput = container.querySelector<HTMLInputElement>('input[name="aigcBadgeLabel"]')!;
    const setVal = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
      setVal.call(labelInput, '品牌 AI 标注');
      labelInput.dispatchEvent(new Event('input', { bubbles: true }));
      labelInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      labelInput.dispatchEvent(new FocusEvent('blur', { bubbles: true }));
    });
    expect(onLabelChange).toHaveBeenCalledTimes(1);
    expect(onLabelChange).toHaveBeenCalledWith(expect.objectContaining({
      aigcBadge: expect.objectContaining({ label: '品牌 AI 标注' }),
    }));

    const savedBodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).endsWith('/consent-manifest') && init?.method === 'PUT') {
          const payload = JSON.parse(String(init.body ?? '{}')) as { entries: unknown[] };
          savedBodies.push(payload);
          return Response.json({
            manifest: { version: 1, jobId: 'job-b3-ui', updatedAt: '2026-12-31T00:00:00.000Z', biometricDataStored: false, entries: payload.entries },
            path: 'consent-manifest.json',
          });
        }
        return Response.json({
          manifest: { version: 1, jobId: 'job-b3-ui', updatedAt: '2026-12-31T00:00:00.000Z', biometricDataStored: false, entries: [] },
          path: 'consent-manifest.json',
        });
      }),
    );

    await act(async () => {
      root.render(createElement(ConsentManifestCard, { job: makeJob(), onError: vi.fn() }));
    });
    expect(fetch).not.toHaveBeenCalled();
    const loadBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('读取 / 管理授权清单'),
    )!;
    await act(async () => {
      loadBtn.click();
    });
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      const subject = container.querySelector<HTMLInputElement>('input[name="consentSubjectLabel"]')!;
      setter.call(subject, '签约达人 A');
      subject.dispatchEvent(new Event('input', { bubbles: true }));
      const by = container.querySelector<HTMLInputElement>('input[name="consentConfirmedBy"]')!;
      setter.call(by, '运营小李');
      by.dispatchEvent(new Event('input', { bubbles: true }));
      container.querySelector<HTMLInputElement>('input[name="consentDeclarationAccepted"]')!.click();
    });
    const submitBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('登记授权声明并写入本地清单'),
    )!;
    await act(async () => {
      submitBtn.click();
    });
    expect(savedBodies).toHaveLength(1);
    expect(savedBodies[0]!.entries).toHaveLength(1);
  });

  it('renders composite window::layer redo buttons and highlights flagged cross-window units in LayerRedoPanel', async () => {
    const recipe = createRecipeForPreset('portrait_and_product');
    const pId = recipe.layers[0]!.id;
    const gId = recipe.layers[1]!.id;
    const pts = Array.from({ length: 16 }, (_, i) => ({
      t: i,
      box: [0.1, 0.1, 0.3, 0.6] as [number, number, number, number],
      others: [],
    }));
    const job = makeJob({
      trimEndSec: 16,
      refVideoDurationSec: 16,
      recipe: {
        ...recipe,
        multiLayerStrategy: 'layered_mux',
        shotPolicies: [
          { shotIndex: 0, policy: 'local_edit' },
          { shotIndex: 1, policy: 'local_edit' },
        ],
      },
      plan: {
        planVersion: 'v1',
        referenceDurationSec: 16,
        shotCount: 2,
        hasSplitScreen: false,
        beats: [],
        anchorPrompt: '',
        layerStrategyResolved: 'layered_mux',
        editShotSpans: [
          { shotIndex: 0, fromSec: 0, toSec: 8 },
          { shotIndex: 1, fromSec: 8.1, toSec: 16 },
        ],
        layerTracks: {
          [pId]: { label: 0, fps: 1, points: pts },
          [gId]: { label: 39, fps: 1, points: pts.map((p) => ({ ...p, box: p.t < 8 ? p.box : null })) },
        },
        shots: [{ id: 'source-edit', kind: 'host_talk', seconds: 16, aspect: '9:16', prompt: 'edit' }],
      },
      result: {
        outputMp4Url: '/out.mp4',
        quality: {
          status: 'needs_review',
          checkedAt: '',
          reasons: [],
          issues: [],
          basis: {
            shotCount: 2,
            referenceDurationSec: 16,
            spoken: false,
            strict: false,
            portraitFrames: {
              adapted: 16,
              total: 16,
              crossWindowIdentity: {
                status: 'needs_review',
                sfaceAvailable: true,
                clipAvailable: true,
                segments: [],
                flaggedUnitIds: [`win-2::${pId}`],
              },
            },
          },
        },
      },
    });
    await act(async () => {
      root.render(
        createElement(
          ConfirmDialogProvider,
          null,
          createElement(LayerRedoPanel, { job, config: cfg, onError: vi.fn() }),
        ),
      );
    });
    expect(container.textContent).toContain('局部编辑 第 1 镜 · 主角人物');
    expect(container.textContent).toContain('局部编辑 第 1 镜 · 手持商品');
    expect(container.textContent).toContain('局部编辑 第 2 镜 · 主角人物');
    expect(container.textContent).toContain('跨镜异常 · 建议重跑');
    const unitButtons = Array.from(container.querySelectorAll('button')).filter((b) =>
      b.textContent?.includes('重跑此分段'),
    );
    // win-1 has 2 layers + win-2 has 1 visible layer (person only) = 3 composite buttons
    expect(unitButtons).toHaveLength(3);
  });
});
