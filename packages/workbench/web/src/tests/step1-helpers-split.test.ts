// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRecipeForPreset } from '../../../shared/recipe.ts';
import type { JobRecord, WorkbenchPublicConfig } from '../../../shared/types.ts';
import { FALLBACK_CONFIG } from '../api.ts';
import * as step1Helpers from '../components/step1-helpers.ts';
import * as step1Inputs from '../components/Step1Inputs.tsx';
import { Step1SourceCard } from '../components/Step1SourceCard.tsx';

function makeJob(overrides: Partial<JobRecord> = {}): JobRecord {
  const now = '2026-12-31T00:00:00.000Z';
  return {
    id: 'job-step1-split',
    title: 'Step1 Split Test',
    status: 'draft',
    stage: 'upload',
    autoRun: false,
    topic: '',
    trimStartSec: 0,
    trimEndSec: 8,
    refVideoDurationSec: 8,
    anchorStrategy: 'faithful_bg',
    voiceMode: 'native_host',
    refAudioText: '',
    models: { llm: '', image: '', video: '', videoResolution: '720P', tts: '' },
    plan: null,
    estimate: null,
    result: null,
    errorMessage: null,
    workDir: '/tmp/job-step1-split',
    assets: [],
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe('Step1Inputs split module parity & helpers', () => {
  let root: Root;
  let container: HTMLElement;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('re-exports identical helper references from Step1Inputs.tsx', () => {
    expect(step1Inputs.getAssetReplaceConfirmMessage).toBe(
      step1Helpers.getAssetReplaceConfirmMessage,
    );
    expect(step1Inputs.buildAssetReplaceConfirmMessage).toBe(
      step1Helpers.buildAssetReplaceConfirmMessage,
    );
  });

  it('preserves pure helper contracts for lock, preflight, busy message, recipe, and trim bounds', () => {
    expect(step1Helpers.isStep1JobLocked('draft')).toBe(false);
    expect(step1Helpers.isStep1JobLocked('queued')).toBe(true);
    expect(step1Helpers.isStep1JobLocked('analyzing')).toBe(true);
    expect(step1Helpers.isStep1JobLocked('generating')).toBe(true);
    expect(step1Helpers.isStep1JobLocked('rendering')).toBe(true);
    expect(step1Helpers.isStep1JobLocked('completed')).toBe(false);

    expect(step1Helpers.getStep1PreflightErrors(null)).toEqual([]);
    const brokenCfg: WorkbenchPublicConfig = {
      ...FALLBACK_CONFIG,
      tools: { ...FALLBACK_CONFIG.tools, cliBuilt: false, ffmpeg: false },
    };
    expect(step1Helpers.getStep1PreflightErrors(brokenCfg)).toEqual([
      'Popost CLI 未构建（请先在仓库根目录执行 npm run build:skill）',
      '未检测到 FFmpeg（请安装 FFmpeg 并加入 PATH）',
    ]);

    expect(
      step1Helpers.getStep1ActionBusyMessage({
        uploading: true,
        cloning: true,
        savingRecipe: true,
        switchingMode: true,
      }),
    ).toContain('上传中');
    expect(
      step1Helpers.getStep1ActionBusyMessage({
        uploading: false,
        cloning: true,
        savingRecipe: true,
        switchingMode: true,
      }),
    ).toContain('声音克隆试听');
    expect(
      step1Helpers.getStep1ActionBusyMessage({
        uploading: false,
        cloning: false,
        savingRecipe: true,
        switchingMode: true,
      }),
    ).toContain('替换方案或字幕设置');
    expect(
      step1Helpers.getStep1ActionBusyMessage({
        uploading: false,
        cloning: false,
        savingRecipe: false,
        switchingMode: true,
      }),
    ).toContain('切换编辑模式');
    expect(
      step1Helpers.getStep1ActionBusyMessage({
        uploading: false,
        cloning: false,
        savingRecipe: false,
        switchingMode: false,
      }),
    ).toContain('视频拆解任务');

    const baseRecipe = createRecipeForPreset('portrait_swap');
    expect(step1Helpers.hasNonSinglePortraitRecipe(makeJob())).toBe(false);
    expect(step1Helpers.hasNonSinglePortraitRecipe(makeJob({ recipe: baseRecipe }))).toBe(false);
    expect(
      step1Helpers.hasNonSinglePortraitRecipe(
        makeJob({
          recipe: {
            ...baseRecipe,
            layers: [{ ...baseRecipe.layers[0]!, instruction: '换眼镜' }],
          },
        }),
      ),
    ).toBe(true);
    expect(
      step1Helpers.hasNonSinglePortraitRecipe(
        makeJob({
          recipe: createRecipeForPreset('portrait_and_product'),
        }),
      ),
    ).toBe(true);
    expect(
      step1Helpers.hasNonSinglePortraitRecipe(
        makeJob({
          recipe: baseRecipe,
          assets: [
            {
              id: 'lr-1',
              jobId: 'job-step1-split',
              role: 'layer_ref_image',
              filename: 'ref.png',
              relPath: 'inputs/ref.png',
              url: '/api/assets/lr-1',
              mime: 'image/png',
              sizeBytes: 10,
              createdAt: '2026-12-31T00:00:00.000Z',
            },
          ],
        }),
      ),
    ).toBe(true);

    expect(step1Helpers.computeStep1TrimBounds({ refVideoDurationSec: null }, -5, 999)).toEqual({
      maxDur: 60,
      isShortVideo: false,
      minGap: 3,
      startMax: 57,
      clampedStart: 0,
      endMin: 3,
      clampedEnd: 60,
      clipSec: 60,
    });
    const shortBounds = step1Helpers.computeStep1TrimBounds({ refVideoDurationSec: 2 }, 0, 2);
    expect(shortBounds.isShortVideo).toBe(true);
    expect(shortBounds.minGap).toBe(1);
    expect(shortBounds.clipSec).toBe(2);
  });

  it('renders Step1SourceCard headings, missing-key hint, and trim actions directly', () => {
    const onConfirmApplyTrim = vi.fn(async () => undefined);
    const onResetTrim = vi.fn();
    const job = makeJob({
      refVideoDurationSec: 20,
      assets: [
        {
          id: 'vid-1',
          jobId: 'job-step1-split',
          role: 'ref_video',
          filename: 'demo.mp4',
          relPath: 'inputs/demo.mp4',
          url: '/api/assets/vid-1',
          mime: 'video/mp4',
          sizeBytes: 100,
          createdAt: '2026-12-31T00:00:00.000Z',
        },
      ],
    });
    const trimBounds = step1Helpers.computeStep1TrimBounds(job, 0, 18);

    act(() => {
      root.render(
        createElement(Step1SourceCard, {
          job,
          activeScenarioPreset: 'overseas_dub',
          sourceEdit: false,
          refVideo: job.assets?.[0],
          savingDraft: false,
          isDirty: true,
          trimPendingConfirm: true,
          uploading: null,
          uploadProgress: 0,
          dragOverRole: null,
          videoUploadDisabled: false,
          controlsDisabled: false,
          trimBounds,
          maxClipSec: 15,
          maxTotalSec: 60,
          editRangeInvalid: false,
          editError: null,
          exceedsMaxClip: false,
          willAutoSegment: true,
          config: { ...FALLBACK_CONFIG, hasApiKey: false, baseUrl: '' },
          onUpload: async () => undefined,
          onCancelUpload: () => undefined,
          uploadDropHandlers: () => ({
            onDragOver: () => undefined,
            onDragLeave: () => undefined,
            onDrop: () => undefined,
          }),
          onFieldFocus: () => undefined,
          onFieldBlur: () => undefined,
          setTrimRange: () => undefined,
          beginTrimDrag: () => undefined,
          endTrimDrag: () => undefined,
          onResetTrim,
          onConfirmApplyTrim,
          onError: () => undefined,
        }),
      );
    });

    expect(container.textContent).toContain('1. 上传原视频 & 选择翻译换声区间');
    expect(container.textContent).toContain('可先本地拆解。生成前请在右上角配置模型与密钥。');
    expect(container.textContent).toContain('将拆为多段素材');
    expect(container.textContent).toContain('裁切待确认');

    const buttons = Array.from(container.querySelectorAll('button'));
    act(() => {
      buttons.find((b) => b.textContent?.includes('恢复原区间'))?.click();
      buttons.find((b) => b.textContent?.includes('确认应用新区间'))?.click();
    });
    expect(onResetTrim).toHaveBeenCalledTimes(1);
    expect(onConfirmApplyTrim).toHaveBeenCalledTimes(1);
  });
});
