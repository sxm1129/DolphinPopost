// @vitest-environment happy-dom
import { createElement, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRecipeForPreset, hasStructuralRecipeChange, normalizeRecipe, SCENARIO_PRESETS } from '../../../shared/recipe.ts';
import type { JobRecord, WorkbenchPublicConfig } from '../../../shared/types.ts';
import { api } from '../api.ts';
import { AudioMixCard } from '../components/AudioMixCard.tsx';
import { CaptionEraseControl } from '../components/CaptionEraseControl.tsx';
import { ScenarioLauncher } from '../components/ScenarioLauncher.tsx';
import { ModelPicker } from '../components/SettingsDrawer.tsx';
import { useRecipeActions } from '../hooks/useRecipeActions.ts';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

const baseConfig: WorkbenchPublicConfig = {
  baseUrl: 'https://example.invalid',
  hasApiKey: true,
  maskedApiKey: 'sk-****',
  defaults: { llm: '', image: '', video: '', videoResolution: '720P', tts: '' },
  tools: { cliBuilt: true, ffmpeg: true, asr: true, ocr: true, vision: true, audioSep: false, lama: true, genAdapter: true, ttsAdapter: true },
};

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

describe('Wave 2 UI: AudioMixCard, CaptionEraseControl & Card #5 overseas_dub', () => {
  it('exposes card #5 overseas_dub across ScenarioLauncher and initializes dubbing preset defaults', () => {
    const onSelect = vi.fn();
    act(() => {
      root.render(createElement(ScenarioLauncher, { variant: 'selector', activePreset: 'overseas_dub', onSelect }));
    });
    expect(SCENARIO_PRESETS.some((p) => p.id === 'overseas_dub')).toBe(true);
    const radio = container.querySelector<HTMLInputElement>('#step1-overseas-dub');
    expect(radio).toBeTruthy();
    expect(radio?.checked).toBe(true);
    const dub = createRecipeForPreset('overseas_dub');
    expect(dub.audioMix.mode).toBe('replace_voice_keep_bgm');
    expect(dub.captionErase.enabled).toBe(true);
  });

  it('renders honest fallback badge on AudioMixCard and emits mode & gain changes', () => {
    const recipe = createRecipeForPreset('overseas_dub');
    const onChange = vi.fn();
    act(() => {
      root.render(createElement(AudioMixCard, { recipe, assets: [], config: baseConfig, onChange }));
    });
    expect(container.textContent).toContain('FFmpeg 侧链闪避降级');
    const sel = container.querySelector<HTMLSelectElement>('select[name="audioMixMode"]')!;
    act(() => {
      sel.value = 'keep_original';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({
      audioMix: expect.objectContaining({ mode: 'keep_original' }),
    }));
  });

  it('renders detected text cues cleanly in CaptionEraseControl with in-picture unchecked and toggles CTA', () => {
    const recipe = createRecipeForPreset('overseas_dub');
    recipe.captionErase.boxes = [
      { id: 'c1', role: 'caption', startFrame: 0, endFrame: 25, rect: [0.1, 0.8, 0.8, 0.1], text: '原片底部字幕', erase: true },
      { id: 'c2', role: 'in-picture', startFrame: 0, endFrame: 50, rect: [0.4, 0.4, 0.2, 0.1], text: '礼盒包装字', erase: false },
    ];
    const onChange = vi.fn();
    act(() => {
      root.render(createElement(CaptionEraseControl, { recipe, config: baseConfig, onChange }));
    });
    expect(container.textContent).toContain('本地 LaMa 关键帧可用');
    expect(container.textContent).toContain('当前勾选擦除 1 条');
    const inPic = container.querySelector<HTMLInputElement>('input[name="eraseBox-c2"]')!;
    expect(inPic.checked).toBe(false);
    const ctaToggle = container.querySelector<HTMLInputElement>('input[name="endCardCtaEnabled"]')!;
    act(() => ctaToggle.click());
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({
      captionErase: expect.objectContaining({
        endCardCta: expect.objectContaining({ enabled: true }),
      }),
    }));
  });

  it('round-trips empty-title CTA via normalizeRecipe, clamps bounds, and scopes structural invalidation', () => {
    const raw = createRecipeForPreset('overseas_dub');
    raw.audioMix.bgmGainDb = 20;
    raw.captionErase.endCardCta = { enabled: true, title: '', subtitle: '', durationSec: 9 };
    const norm = normalizeRecipe(raw)!;
    expect(norm.captionErase.endCardCta?.enabled).toBe(true);
    expect(norm.captionErase.endCardCta?.title).toBe('');
    expect(norm.captionErase.endCardCta?.durationSec).toBe(5);
    expect(norm.audioMix.bgmGainDb).toBe(6);

    const tuned = structuredClone(norm);
    tuned.audioMix.bgmGainDb = -6;
    tuned.audioMix.separationEngine = 'ffmpeg_duck';
    tuned.captionErase.endCardCta = { enabled: true, title: '立即领取', subtitle: '', durationSec: 2 };
    tuned.captionErase.boxes = [
      { id: 'c1', role: 'caption', startFrame: 0, endFrame: 25, rect: [0.1, 0.8, 0.8, 0.1], text: 'hi', erase: true },
    ];
    expect(hasStructuralRecipeChange(norm, tuned)).toBe(false);

    const structural = structuredClone(norm);
    structural.audioMix.mode = 'keep_original';
    expect(hasStructuralRecipeChange(norm, structural)).toBe(true);
  });

  it('handles loading/missing-vision states, disables BGM delete while uploading, and clears stale customBgmAssetId', () => {
    const recipe = createRecipeForPreset('viral_remake');
    recipe.audioMix.mode = 'custom_bgm';
    recipe.audioMix.customBgmAssetId = 'bgm-1';
    const onChange = vi.fn();
    act(() => {
      root.render(
        createElement(AudioMixCard, {
          recipe,
          assets: [
            { id: 'bgm-1', jobId: 'j1', role: 'bgm_audio', filename: 'music.wav', relPath: 'inputs/music.wav', mime: 'audio/wav', sizeBytes: 12, url: '', createdAt: '' },
          ],
          config: null,
          uploadingBgm: true,
          onChange,
          onUploadBgm: vi.fn(),
          onDeleteAsset: vi.fn(),
        }),
      );
    });
    expect(container.textContent).toContain('检测中…');
    const delBtn = container.querySelector<HTMLButtonElement>('button[aria-label="移除背景乐 music.wav"]')!;
    expect(delBtn.className).toBe('wb-alert-close');
    expect(delBtn.disabled).toBe(true);

    const sel = container.querySelector<HTMLSelectElement>('select[name="audioMixMode"]')!;
    act(() => {
      sel.value = 'replace_voice_keep_bgm';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(onChange.mock.calls[0]![0].audioMix.customBgmAssetId).toBeUndefined();

    // CaptionEraseControl with vision=false and empty-title CTA hint
    const capRecipe = createRecipeForPreset('overseas_dub');
    capRecipe.captionErase.endCardCta = { enabled: true, title: '', subtitle: '', durationSec: 2 };
    act(() => {
      root.render(
        createElement(CaptionEraseControl, {
          recipe: capRecipe,
          config: { ...baseConfig, tools: { ...baseConfig.tools, vision: false } },
          onChange: vi.fn(),
        }),
      );
    });
    expect(container.textContent).toContain('视觉环境未就绪（跳过擦除）');
    expect(container.textContent).toContain('了解更多');
  });

  it('preserves raw_original anchorStrategy and native_host voiceMode during overseas_dub recipe tuning', async () => {
    const recipe = createRecipeForPreset('overseas_dub');
    const job: JobRecord = {
      id: 'j-dub-preserve',
      title: 'dub preserve',
      status: 'draft',
      stage: 'upload',
      autoRun: false,
      topic: '',
      trimStartSec: 0,
      trimEndSec: 10,
      refVideoDurationSec: 10,
      anchorStrategy: 'raw_original',
      editTarget: 'auto',
      voiceMode: 'native_host',
      refAudioText: '',
      models: { llm: '', image: '', video: '', videoResolution: '720P', tts: '' },
      plan: null,
      recipe,
      estimate: null,
      result: null,
      errorMessage: null,
      workDir: '/tmp/j-dub-preserve',
      createdAt: '',
      updatedAt: 'u1',
      assets: [],
    };
    const updateSpy = vi.spyOn(api, 'updateJob').mockImplementation(async (_id, patch) => ({
      job: { ...job, ...patch, updatedAt: 'u2' } as JobRecord,
    }));
    let apiActions: ReturnType<typeof useRecipeActions> | null = null;
    function Harness() {
      apiActions = useRecipeActions({
        job,
        disabled: false,
        onJobUpdated: vi.fn(),
        onError: vi.fn(),
        onSimpleChange: vi.fn(),
      });
      return null;
    }
    act(() => {
      root.render(createElement(Harness));
    });
    const tuned = structuredClone(recipe);
    tuned.audioMix.bgmGainDb = -6;
    await act(async () => {
      await apiActions!.persistRecipe(tuned);
    });
    expect(updateSpy).toHaveBeenCalledTimes(1);
    const sentPatch = updateSpy.mock.calls[0]![1];
    expect(sentPatch.anchorStrategy).toBe('raw_original');
    expect('voiceMode' in sentPatch).toBe(false);
  });

  it('recovers ModelPicker from custom mode on async catalog load, uses uniform radios, and hides irrelevant separationEngine', () => {
    // 1. ModelPicker async hydration recovery
    act(() => {
      root.render(
        createElement(ModelPicker, {
          id: 'test-model',
          value: 'provider/video-a',
          primaryOptions: [],
          allOptions: [],
          onChange: vi.fn(),
        }),
      );
    });
    expect(container.querySelector('#test-model-custom')).toBeTruthy();
    act(() => {
      root.render(
        createElement(ModelPicker, {
          id: 'test-model',
          value: 'provider/video-a',
          primaryOptions: ['provider/video-a'],
          allOptions: ['provider/video-a', 'provider/video-b'],
          onChange: vi.fn(),
        }),
      );
    });
    expect(container.querySelector('#test-model-custom')).toBeNull();
    expect(container.querySelector<HTMLSelectElement>('#test-model')!.value).toBe('provider/video-a');

    // 2. ScenarioLauncher uses uniform radio inputs for all 5 cards (no mixed button)
    act(() => {
      root.render(createElement(ScenarioLauncher, { variant: 'selector', activePreset: 'portrait_swap', onSelect: vi.fn() }));
    });
    const grid = container.querySelector('.wb-scenario-grid')!;
    expect(grid.querySelectorAll('button').length).toBe(0);
    expect(grid.querySelectorAll('input[type="radio"][name="replication-mode"]').length).toBe(5);
    expect(container.querySelector<HTMLInputElement>('#step1-portrait')!.checked).toBe(true);

    // 3. AudioMixCard hides separationEngine when mode is custom_bgm / full_narration_replace
    const customRecipe = createRecipeForPreset('viral_remake');
    customRecipe.audioMix.mode = 'custom_bgm';
    act(() => {
      root.render(createElement(AudioMixCard, { recipe: customRecipe, assets: [], config: baseConfig, onChange: vi.fn() }));
    });
    expect(container.querySelector('select[name="separationEngine"]')).toBeNull();
    customRecipe.audioMix.mode = 'full_narration_replace';
    act(() => {
      root.render(createElement(AudioMixCard, { recipe: customRecipe, assets: [], config: baseConfig, onChange: vi.fn() }));
    });
    expect(container.querySelector('select[name="separationEngine"]')).toBeNull();
    customRecipe.audioMix.mode = 'replace_voice_keep_bgm';
    act(() => {
      root.render(createElement(AudioMixCard, { recipe: customRecipe, assets: [], config: baseConfig, onChange: vi.fn() }));
    });
    expect(container.querySelector('select[name="separationEngine"]')).toBeTruthy();
  });
});
