// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRecipeForPreset } from '../../../shared/recipe.ts';
import type { JobRecord, WorkbenchPublicConfig } from '../../../shared/types.ts';
import { EMPTY_MODELS, FALLBACK_CONFIG } from '../api.ts';
import { CaptionEraseControl } from '../components/CaptionEraseControl.tsx';
import { ConfirmDialogProvider } from '../components/ConfirmDialog.tsx';
import { EditPreflightReview } from '../components/EditPreflightReview.tsx';
import { LayerRedoPanel } from '../components/LayerRedoPanel.tsx';
import { QualityReview } from '../components/QualityReview.tsx';
import { SidebarJobs } from '../components/SidebarJobs.tsx';
import { Step1Inputs } from '../components/Step1Inputs.tsx';
import { extractCaptionHighlightChips, Step2ReviewPlan } from '../components/Step2ReviewPlan.tsx';
import { Step4Deliver } from '../components/Step4Deliver.tsx';

let root: Root;
let container: HTMLElement;

const cfgWithVideo: WorkbenchPublicConfig = {
  ...FALLBACK_CONFIG,
  baseUrl: 'https://maas.example',
  hasApiKey: true,
  defaults: { ...FALLBACK_CONFIG.defaults, video: 'vid-default' },
  tools: { ...FALLBACK_CONFIG.tools, vision: true, lama: true, genAdapter: true, ttsAdapter: true },
};

function makeJob(overrides: Partial<JobRecord> = {}): JobRecord {
  const now = '2026-12-31T00:00:00.000Z';
  return {
    id: 'job-a1-ui',
    title: 'Wave A1 UI',
    status: 'draft',
    stage: 'upload',
    autoRun: false,
    topic: '',
    trimStartSec: 0,
    trimEndSec: 8,
    refVideoDurationSec: 8,
    anchorStrategy: 'source_edit',
    editTarget: 'person',
    voiceMode: 'native_host',
    refAudioText: '',
    models: { llm: '', image: '', video: '', videoResolution: '720P', tts: '' },
    plan: null,
    estimate: null,
    result: null,
    errorMessage: null,
    workDir: '/tmp/job-a1-ui',
    createdAt: now,
    updatedAt: now,
    assets: [],
    ...overrides,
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

describe('Wave A1 UI/UX quick wins', () => {
  it('updates CaptionEraseControl copy to re-encode concat and tucks ref/text.json into tech details', () => {
    const recipe = createRecipeForPreset('overseas_dub');
    recipe.captionErase.enabled = true;
    recipe.captionErase.boxes = [];
    act(() => {
      root.render(createElement(CaptionEraseControl, { recipe, config: cfgWithVideo, onChange: vi.fn() }));
    });
    expect(container.textContent).not.toContain('无损拼接');
    expect(container.textContent).toContain('质检通过后编码拼接');
    const tech = container.querySelector<HTMLDetailsElement>('details.wb-tech-details');
    expect(tech).not.toBeNull();
    expect(tech!.open).toBe(false);
    expect(tech!.textContent).toContain('ref/text.json');
  });

  it('aligns SidebarJobs split-menu descriptions with real backend limits (4–15s only on non-recipe free edit)', () => {
    act(() => {
      root.render(
        createElement(SidebarJobs, {
          jobs: [],
          activeJobId: null,
          onSelect: vi.fn(),
          onCreate: vi.fn(),
          onDelete: vi.fn(),
        }),
      );
    });
    const toggle = container.querySelector<HTMLButtonElement>('button[aria-label="选择新建任务类型"]')!;
    act(() => toggle.click());
    const items = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].map((el) => el.textContent ?? '');
    expect(items.length).toBeGreaterThanOrEqual(6);
    const byTitle = (t: string) => items.find((s) => s.includes(t)) ?? '';
    expect(byTitle('按镜头爆款复刻')).toContain('拆解原片镜头');
    expect(byTitle('按镜头爆款复刻')).not.toContain('4–15s');
    expect(byTitle('出海翻译换声')).toContain('剪映');
    expect(byTitle('原视频自由编辑')).toContain('4–15s');
    expect(byTitle('一键换人')).not.toContain('4–15s');
    expect(byTitle('一键换品')).not.toContain('4–15s');
    expect(byTitle('同片换人 + 换品')).not.toContain('4–15s');
  });

  it('deduplicates QualityReview footer actions in Step4Deliver director mode while keeping non-director Step4Deliver intact', () => {
    const quality = {
      status: 'needs_review' as const,
      canApprove: true,
      reasons: ['待复核'],
      checkedAt: '2026-12-31T00:00:00.000Z',
      artifactHash: 'h-a1',
      composite: 0.85,
      shots: [{ shot: 1, fromSec: 0, toSec: 8, atSec: 2, score: 0.85, scores: {}, status: 'needs_review' as const }],
      issues: [],
    };
    const job = makeJob({
      status: 'completed',
      stage: 'done',
      plan: {
        referenceDurationSec: 8,
        shotCount: 1,
        hasSplitScreen: false,
        anchorPrompt: '',
        beats: [],
        portraitEdit: true,
        director: {
          mode: 'local',
          summary: '',
          scenes: [{ startSec: 0, endSec: 8, sampleSec: 2, action: '', preserve: '', risk: '转头' }],
        },
        shots: [{ id: 'source-edit', kind: 'host_talk', seconds: 8, aspect: '9:16', prompt: '换人' }],
      },
      result: { outputMp4Url: '/api/jobs/job-a1-ui/files/project/out/final.mp4', durationSec: 8, quality },
    });
    act(() => root.render(createElement(Step4Deliver, { job, onGoStep: vi.fn(), onError: vi.fn() })));
    const approveBtns = [...container.querySelectorAll('button')].filter((b) => b.textContent?.trim() === '人工验收通过');
    const editBtns = [...container.querySelectorAll('button')].filter((b) => b.textContent?.includes('返回②修改整段编辑指令'));
    expect(approveBtns).toHaveLength(1);
    expect(editBtns).toHaveLength(1);

    // Non-director Step4Deliver must still pass hideFooterActions={false} and show footer buttons once
    const nonDirectorJob = makeJob({
      id: 'job-a1-nondir',
      anchorStrategy: 'faithful_bg',
      status: 'completed',
      stage: 'done',
      plan: {
        referenceDurationSec: 8,
        shotCount: 1,
        hasSplitScreen: false,
        anchorPrompt: 'prompt',
        beats: [],
        shots: [{ id: 'host-01', kind: 'host_talk', seconds: 8, aspect: '9:16', prompt: '口播' }],
      },
      result: { outputMp4Url: '/api/jobs/job-a1-nondir/files/project/out/final.mp4', durationSec: 8, quality },
    });
    act(() => root.render(createElement(Step4Deliver, { job: nonDirectorJob, onGoStep: vi.fn(), onError: vi.fn() })));
    expect(container.querySelector('.wb-director-actions')).toBeNull();
    expect([...container.querySelectorAll('button')].filter((b) => b.textContent?.trim() === '人工验收通过')).toHaveLength(1);
    expect([...container.querySelectorAll('button')].filter((b) => b.textContent?.includes('返回②修改分镜或指定重做'))).toHaveLength(1);

    // Standalone QualityReview without hideFooterActions still shows footer actions
    act(() => {
      root.render(
        createElement(QualityReview, {
          report: quality,
          disabled: false,
          pending: null,
          onCheck: vi.fn(),
          onSeek: vi.fn(),
          onEdit: vi.fn(),
        }),
      );
    });
    expect([...container.querySelectorAll('button')].some((b) => b.textContent?.trim() === '人工验收通过')).toBe(true);
    expect([...container.querySelectorAll('button')].some((b) => b.textContent?.includes('返回②修改分镜或指定重做'))).toBe(true);
  });

  it('prevents ghost post-processing collapse and guides missing default video model via single-line banner in Step1Inputs', () => {
    const idleRecipe = createRecipeForPreset('portrait_swap');
    act(() => {
      root.render(
        createElement(
          ConfirmDialogProvider,
          null,
          createElement(Step1Inputs, {
            job: makeJob({ recipe: idleRecipe }),
            config: { ...cfgWithVideo, defaults: { ...cfgWithVideo.defaults, video: '' } },
            models: EMPTY_MODELS,
            onJobUpdated: vi.fn(),
            onError: vi.fn(),
          }),
        ),
      );
    });
    const postIdle = container.querySelector<HTMLDetailsElement>('details.wb-postprocess-details')!;
    expect(postIdle.open).toBe(false);
    expect(postIdle.dataset.forcedOpen).toBe('false');
    expect(postIdle.textContent).toContain('未启用');
    // Calibrate unlocked disclosure toggle in happy-dom before asserting locked click behavior
    act(() => postIdle.querySelector<HTMLElement>('summary')!.click());
    expect(postIdle.open).toBe(true);
    act(() => postIdle.querySelector<HTMLElement>('summary')!.click());
    expect(postIdle.open).toBe(false);

    // Missing default video model renders single-line guide without forcing model override panel open
    const advClosed = container.querySelector<HTMLDetailsElement>('details.wb-advanced-details')!;
    expect(advClosed.open).toBe(false);
    const guide = container.querySelector('.wb-single-line-guide');
    expect(guide).not.toBeNull();
    act(() => guide!.querySelector<HTMLButtonElement>('button')!.click());
    expect(container.querySelector<HTMLDetailsElement>('details.wb-advanced-details')!.open).toBe(true);

    // Enabling captionErase forces post-processing drawer open with active badge and blocks collapse click
    const eraseOn = createRecipeForPreset('portrait_swap');
    eraseOn.captionErase.enabled = true;
    act(() => {
      root.render(
        createElement(
          ConfirmDialogProvider,
          null,
          createElement(Step1Inputs, {
            key: 'erase-on',
            job: makeJob({ id: 'j-erase', recipe: eraseOn }),
            config: cfgWithVideo,
            models: { ...EMPTY_MODELS, video: ['vid-default'], all: ['vid-default'] },
            onJobUpdated: vi.fn(),
            onError: vi.fn(),
          }),
        ),
      );
    });
    const postErase = container.querySelector<HTMLDetailsElement>('details.wb-postprocess-details')!;
    expect(postErase.open).toBe(true);
    expect(postErase.dataset.forcedOpen).toBe('true');
    expect(postErase.textContent).toContain('已启用后处理');
    const eraseSummary = postErase.querySelector<HTMLElement>('summary')!;
    expect(eraseSummary.getAttribute('aria-disabled')).toBe('true');
    expect(eraseSummary.tabIndex).toBe(-1);
    act(() => eraseSummary.click());
    expect(postErase.open).toBe(true);
    act(() => {
      postErase.open = false;
      postErase.dispatchEvent(new Event('toggle'));
    });
    expect(postErase.open).toBe(true);

    // Enabling endCardCta alone (with captionErase=false and audioMix=keep_original) also forces open
    const ctaOnly = createRecipeForPreset('portrait_swap');
    ctaOnly.captionErase.enabled = false;
    ctaOnly.audioMix.mode = 'keep_original';
    ctaOnly.captionErase.endCardCta = { enabled: true, title: '立即抢购', subtitle: '', durationSec: 2 };
    act(() => {
      root.render(
        createElement(
          ConfirmDialogProvider,
          null,
          createElement(Step1Inputs, {
            key: 'cta-only',
            job: makeJob({ id: 'j-cta', recipe: ctaOnly }),
            config: cfgWithVideo,
            models: { ...EMPTY_MODELS, video: ['vid-default'], all: ['vid-default'] },
            onJobUpdated: vi.fn(),
            onError: vi.fn(),
          }),
        ),
      );
    });
    const postCta = container.querySelector<HTMLDetailsElement>('details.wb-postprocess-details')!;
    expect(postCta.open).toBe(true);
    expect(postCta.dataset.forcedOpen).toBe('true');
    expect(postCta.textContent).toContain('已启用后处理');

    // Enabling audioMix !== keep_original forces open as well
    const audioOn = createRecipeForPreset('portrait_swap');
    audioOn.audioMix.mode = 'replace_voice_keep_bgm';
    act(() => {
      root.render(
        createElement(
          ConfirmDialogProvider,
          null,
          createElement(Step1Inputs, {
            key: 'audio-on',
            job: makeJob({ id: 'j-audio', recipe: audioOn }),
            config: cfgWithVideo,
            models: { ...EMPTY_MODELS, video: ['vid-default'], all: ['vid-default'] },
            onJobUpdated: vi.fn(),
            onError: vi.fn(),
          }),
        ),
      );
    });
    const postAudio = container.querySelector<HTMLDetailsElement>('details.wb-postprocess-details')!;
    expect(postAudio.open).toBe(true);
    expect(postAudio.dataset.forcedOpen).toBe('true');
    expect(postAudio.textContent).toContain('已启用后处理');

    // overseas_dub keeps open even if both toggles are off
    const dubOff = createRecipeForPreset('overseas_dub');
    dubOff.captionErase.enabled = false;
    dubOff.audioMix.mode = 'keep_original';
    act(() => {
      root.render(
        createElement(
          ConfirmDialogProvider,
          null,
          createElement(Step1Inputs, {
            key: 'dub-off',
            job: makeJob({ id: 'j-dub', anchorStrategy: 'faithful_bg', recipe: dubOff }),
            config: { ...cfgWithVideo, tools: { ...cfgWithVideo.tools, genAdapter: false } },
            models: { ...EMPTY_MODELS, video: ['vid-default'], all: ['vid-default'] },
            onJobUpdated: vi.fn(),
            onError: vi.fn(),
          }),
        ),
      );
    });
    const postDub = container.querySelector<HTMLDetailsElement>('details.wb-postprocess-details')!;
    expect(postDub.open).toBe(true);
    expect(postDub.dataset.forcedOpen).toBe('true');
    expect(container.querySelector<HTMLDetailsElement>('details.wb-tech-details')!.open).toBe(false);
    expect(container.querySelector('details.wb-tech-details')!.textContent).toContain('skills/popost/tools/video/');
  });

  it('extracts *highlight* chips accurately and renders live chips and collapsed enum details across Step2/LayerRedo/Preflight', async () => {
    expect(extractCaptionHighlightChips('普通字幕')).toEqual([]);
    expect(extractCaptionHighlightChips('限时*五折*立减，抢*最后 100 名*')).toEqual(['五折', '最后 100 名']);
    expect(extractCaptionHighlightChips('**重点** 和 *未闭合')).toEqual(['重点']);
    expect(extractCaptionHighlightChips('**   **')).toEqual([]);

    const remakeJob = makeJob({
      anchorStrategy: 'faithful_bg',
      status: 'awaiting_confirm',
      stage: 'plan',
      plan: {
        referenceDurationSec: 8,
        shotCount: 2,
        hasSplitScreen: true,
        anchorPrompt: '测试定妆照',
        beats: [{ index: 0, startSec: 0, endSec: 4, originalText: '原句', newText: '体验*旗舰降噪*耳机', maxChars: 20 }],
        shots: [
          { id: 'host-01', kind: 'host_talk', seconds: 8, aspect: '9:16', prompt: '主口播' },
          { id: 'broll-01', kind: 'broll', mode: 'split_screen', seconds: 3, aspect: '9:16', prompt: '副镜', splitStartSec: 1, splitEndSec: 4 },
        ],
      },
    });
    act(() => {
      root.render(
        createElement(
          ConfirmDialogProvider,
          null,
          createElement(Step2ReviewPlan, {
            job: remakeJob,
            config: cfgWithVideo,
            models: { ...EMPTY_MODELS, video: ['vid-default'], all: ['vid-default'] },
            onJobUpdated: vi.fn(),
            onError: vi.fn(),
          }),
        ),
      );
    });
    const chipsWrap = container.querySelector('.wb-highlight-chips');
    expect(chipsWrap?.textContent).toContain('旗舰降噪');
    const modeSelect = container.querySelector<HTMLSelectElement>('#step2-mode-broll-01')!;
    expect(modeSelect.textContent).not.toContain('split_screen');
    expect(modeSelect.textContent).not.toContain('overlay');
    expect(modeSelect.textContent).not.toContain('cutaway');
    const step2Tech = [...container.querySelectorAll<HTMLDetailsElement>('details.wb-tech-details')];
    expect(step2Tech.some((d) => !d.open && d.textContent?.includes('split_screen'))).toBe(true);

    // LayerRedoPanel tucks hybrid_windows/layered_mux inside collapsed tech details
    const hybridRecipe = createRecipeForPreset('portrait_and_product');
    hybridRecipe.shotPolicies = [{ shotIndex: 0, policy: 'local_edit' }];
    act(() => {
      root.render(
        createElement(
          ConfirmDialogProvider,
          null,
          createElement(LayerRedoPanel, {
            job: makeJob({
              recipe: hybridRecipe,
              plan: {
                referenceDurationSec: 20,
                shotCount: 2,
                hasSplitScreen: false,
                anchorPrompt: '',
                beats: [],
                shots: [{ id: 's1', kind: 'host_talk', seconds: 20, aspect: '9:16', prompt: 'edit' }],
                editShotSpans: [{ shotIndex: 0, fromSec: 0, toSec: 10 }, { shotIndex: 1, fromSec: 10, toSec: 20 }],
                layerStrategyResolved: 'joint_single_call',
              },
            }),
            config: cfgWithVideo,
            onError: vi.fn(),
          }),
        ),
      );
    });
    const visibleTextWithoutTech = (rootEl: HTMLElement) => {
      const clone = rootEl.cloneNode(true) as HTMLElement;
      clone.querySelectorAll('details.wb-tech-details').forEach((d) => d.remove());
      return clone.textContent ?? '';
    };

    const redoTech = container.querySelector<HTMLDetailsElement>('details.wb-tech-details');
    expect(redoTech?.open).toBe(false);
    expect(redoTech?.textContent).toContain('hybrid_windows');
    expect(visibleTextWithoutTech(container)).not.toContain('hybrid_windows');
    expect(visibleTextWithoutTech(container)).not.toContain('layered_mux');

    // EditPreflightReview tucks reference_audios and upload MaaS endpoint into tech details
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      preflight: {
        ticket: 't-1',
        mode: 'quoted',
        currency: 'USD',
        estimated: '0.50',
        reserve: '1.00',
        supportsReferenceAudios: false,
        strategy: 'joint_single_call',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
    })));
    act(() => {
      root.render(
        createElement(EditPreflightReview, {
          jobId: 'job-a1-ui',
          portrait: true,
          disabled: false,
          prepare: async () => ({ planVersion: 'v1', confirmClips: true as const, confirmedPlan: remakeJob.plan!, confirmedQuote: 'k', confirmSourceEdit: true as const }),
          submit: vi.fn(),
          cancel: vi.fn(),
          children: createElement('div', null, 'summary'),
        }),
      );
    });
    const preflightBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('同意上传并预检'))!;
    await act(async () => {
      preflightBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const pfTech = [...container.querySelectorAll<HTMLDetailsElement>('details.wb-tech-details')];
    expect(pfTech.some((d) => !d.open && d.textContent?.includes('reference_audios=false'))).toBe(true);
    expect(pfTech.some((d) => !d.open && d.textContent?.includes('MaaS'))).toBe(true);
    const pfVisible = visibleTextWithoutTech(container);
    expect(pfVisible).not.toContain('reference_audios');
    expect(pfVisible).toContain('已配置的模型服务');
  });
});
