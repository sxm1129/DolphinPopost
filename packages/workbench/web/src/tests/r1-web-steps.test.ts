// @vitest-environment happy-dom
import { act, createElement, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRecipeForPreset } from '../../../shared/recipe.ts';
import type { GroupedModels, JobRecord, WorkbenchPublicConfig } from '../../../shared/types.ts';
import { api, type PlanWithMeta } from '../api.ts';
import { ConfirmDialogProvider } from '../components/ConfirmDialog.tsx';
import { ReplacementSlotChecklist } from '../components/ReplacementSlotChecklist.tsx';
import { Step2ReviewPlan } from '../components/Step2ReviewPlan.tsx';
import { Step4Deliver } from '../components/Step4Deliver.tsx';
import { useRecipeActions } from '../hooks/useRecipeActions.ts';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

const mockConfig: WorkbenchPublicConfig = {
  baseUrl: 'https://maas.example',
  hasApiKey: true,
  maskedApiKey: '****',
  defaults: {
    llm: 'llm-1',
    image: 'img-1',
    video: 'vid-1',
    videoResolution: '480P',
    tts: 'tts-default-model',
  },
  tools: {
    cliBuilt: true,
    ffmpeg: true,
    asr: true,
    ocr: true,
    genAdapter: true,
    ttsAdapter: true,
  },
};

const mockModels: GroupedModels = {
  llm: ['llm-1'],
  image: ['img-1'],
  video: ['vid-1'],
  tts: ['tts-clone-pro'],
  all: ['llm-1', 'img-1', 'vid-1', 'tts-clone-pro'],
};

function makeDubPlan(version = 'v1', prompt = '把前景人物换成目标头像'): PlanWithMeta {
  return {
    planVersion: version,
    editInputKey: `edit-key-${version}`,
    referenceDurationSec: 8,
    shotCount: 1,
    hasSplitScreen: false,
    aspect: '9:16',
    anchorPrompt: '',
    beats: [
      {
        index: 0,
        startSec: 0,
        endSec: 8,
        originalText: '原台词',
        newText: '大家好欢迎来到测评',
      },
    ],
    shots: [
      {
        id: 'source-edit',
        kind: 'host_talk',
        seconds: 8,
        aspect: '9:16',
        prompt,
        speakingOnCamera: true,
      },
    ],
  };
}

function makeBaseJob(overrides: Partial<JobRecord> = {}): JobRecord {
  const recipe = createRecipeForPreset('portrait_swap');
  recipe.audioMix.mode = 'replace_voice_keep_bgm';
  recipe.audioMix.lipSyncMode = 'auto';
  return {
    id: 'job-r1-1',
    title: 'R1 测试任务',
    status: 'awaiting_confirm',
    stage: 'plan',
    autoRun: false,
    topic: '',
    trimStartSec: 0,
    trimEndSec: 8,
    refVideoDurationSec: 8,
    anchorStrategy: 'source_edit',
    editTarget: 'person',
    voiceMode: 'clone_narration',
    refAudioText: '参考干声文本',
    models: {
      llm: 'llm-1',
      image: 'img-1',
      video: 'vid-1',
      videoResolution: '480P',
      tts: 'tts-clone-pro',
    },
    plan: makeDubPlan('v1'),
    recipe,
    estimate: null,
    result: {},
    errorMessage: null,
    workDir: '/tmp/job-r1-1',
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: 'rev-1',
    assets: [
      {
        id: 'asset-ref-video',
        jobId: 'job-r1-1',
        role: 'ref_video',
        filename: 'ref.mp4',
        relPath: 'inputs/ref.mp4',
        mime: 'video/mp4',
        sizeBytes: 1024,
        url: '/api/jobs/job-r1-1/files/inputs/ref.mp4',
        createdAt: 't1',
      },
      {
        id: 'asset-ref-clip',
        jobId: 'job-r1-1',
        role: 'ref_clip',
        filename: 'clip.mp4',
        relPath: 'project/ref_clip.mp4',
        mime: 'video/mp4',
        sizeBytes: 1024,
        url: '/api/jobs/job-r1-1/files/project/ref_clip.mp4',
        createdAt: 't1b',
      },
      {
        id: 'asset-person',
        jobId: 'job-r1-1',
        role: 'person_image',
        filename: 'face.png',
        relPath: 'inputs/face.png',
        mime: 'image/png',
        sizeBytes: 512,
        url: '/api/jobs/job-r1-1/files/inputs/face.png',
        createdAt: 't2',
      },
      {
        id: 'asset-ref-audio',
        jobId: 'job-r1-1',
        role: 'ref_audio',
        filename: 'voice.wav',
        relPath: 'inputs/voice.wav',
        mime: 'audio/wav',
        sizeBytes: 2048,
        url: '/api/jobs/job-r1-1/files/inputs/voice.wav',
        createdAt: 't3',
      },
    ],
    ...overrides,
  };
}

function setInputValue(input: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto =
    input instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function findButton(text: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll('button')).find((b) =>
    b.textContent?.includes(text),
  );
}

function findDialogButton(text: string): HTMLButtonElement | undefined {
  const dialog = document.querySelector('dialog[open].wb-confirm-dialog');
  if (!dialog) return undefined;
  return Array.from(dialog.querySelectorAll('button')).find((b) =>
    b.textContent?.includes(text),
  );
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

describe('Round 1 web step fixes', () => {
  it('[WEB-P1-02] labels paid dub preview, gates with confirmDialog disclosing TTS model, and syncs dubTargetUrl back into job state', async () => {
    const initialJob = makeBaseJob();
    const prepSpy = vi.spyOn(api, 'prepareDubAudio').mockResolvedValue({
      prepared: true,
      skipped: false,
      lipSyncRoute: 'audio_driven_edit',
      supportsReferenceAudios: true,
      url: '/api/jobs/job-r1-1/files/dub_target.wav?v=123',
      cached: false,
    });
    const getJobSpy = vi.spyOn(api, 'getJob').mockResolvedValue({
      job: {
        ...initialJob,
        updatedAt: 'rev-2',
        result: { dubTargetUrl: '/api/jobs/job-r1-1/files/dub_target.wav?v=123' },
      },
      events: [],
    });
    let latestJob = initialJob;
    const onJobUpdated = vi.fn((updated: JobRecord) => {
      latestJob = updated;
    });

    function Harness({ stepMounted }: { stepMounted: boolean }) {
      const [jobState, setJobState] = useState(latestJob);
      return createElement(
        ConfirmDialogProvider,
        null,
        stepMounted
          ? createElement(Step2ReviewPlan, {
              job: jobState,
              config: mockConfig,
              models: mockModels,
              onJobUpdated: (next) => {
                onJobUpdated(next);
                setJobState(next);
              },
              onError: vi.fn(),
            })
          : null,
      );
    }

    act(() => {
      root.render(createElement(Harness, { stepMounted: true }));
    });

    const dubBtn = findButton('合成目标配音试听（可能计费）');
    expect(dubBtn).toBeTruthy();

    // Cancel leaves prepareDubAudio uncalled
    await act(async () => {
      dubBtn!.click();
    });
    const dialog = document.querySelector('dialog[open].wb-confirm-dialog');
    expect(dialog).toBeTruthy();
    expect(dialog!.textContent).toContain('tts-clone-pro');
    expect(dialog!.textContent).toContain('计费');
    await act(async () => {
      findDialogButton('取消')!.click();
    });
    expect(prepSpy).not.toHaveBeenCalled();

    // Confirm calls prepareDubAudio, then getJob, syncs dubTargetUrl, and keeps notice
    await act(async () => {
      findButton('合成目标配音试听（可能计费）')!.click();
    });
    await act(async () => {
      findDialogButton('确认合成')!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(prepSpy).toHaveBeenCalledTimes(1);
    expect(getJobSpy).toHaveBeenCalledWith('job-r1-1');
    expect(onJobUpdated).toHaveBeenCalledTimes(1);
    expect(latestJob.result?.dubTargetUrl).toBe('/api/jobs/job-r1-1/files/dub_target.wav?v=123');
    expect(container.textContent).toContain('目标配音已合成');
    expect(container.querySelector('audio')?.getAttribute('src')).toContain('dub_target.wav');

    // Simulate step unmount & remount: dubTargetUrl survives in job state
    act(() => {
      root.render(createElement(Harness, { stepMounted: false }));
    });
    act(() => {
      root.render(createElement(Harness, { stepMounted: true }));
    });
    expect(container.querySelector('audio')?.getAttribute('src')).toContain('dub_target.wav');
  });

  it('[WEB-P1-02] falls back to patching result.dubTargetUrl when getJob fails after prepareDubAudio', async () => {
    const initialJob = makeBaseJob();
    vi.spyOn(api, 'prepareDubAudio').mockResolvedValue({
      prepared: true,
      skipped: false,
      lipSyncRoute: 'audio_driven_edit',
      supportsReferenceAudios: true,
      url: '/api/jobs/job-r1-1/files/dub_fallback.wav?v=456',
      cached: true,
    });
    vi.spyOn(api, 'getJob').mockRejectedValue(new Error('network blip'));
    const onJobUpdated = vi.fn();
    act(() => {
      root.render(
        createElement(
          ConfirmDialogProvider,
          null,
          createElement(Step2ReviewPlan, {
            job: initialJob,
            config: mockConfig,
            models: mockModels,
            onJobUpdated,
            onError: vi.fn(),
          }),
        ),
      );
    });
    await act(async () => {
      findButton('合成目标配音试听（可能计费）')!.click();
    });
    await act(async () => {
      findDialogButton('确认合成')!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onJobUpdated).toHaveBeenCalledTimes(1);
    expect(onJobUpdated.mock.calls[0]![0].result?.dubTargetUrl).toBe('/api/jobs/job-r1-1/files/dub_fallback.wav?v=456');
  });

  it('[WEB-P1-05] preserves dirty local draft when serverPlan version changes and lets user reload or keep; ignores Escape/Tab while ConfirmDialog is open', async () => {
    const jobV1 = makeBaseJob({
      plan: makeDubPlan('v1', '原始指令 V1'),
    });
    const jobV2 = makeBaseJob({
      updatedAt: 'rev-2',
      plan: makeDubPlan('v2', '服务端新指令 V2'),
    });

    act(() => {
      root.render(
        createElement(
          ConfirmDialogProvider,
          null,
          createElement(Step2ReviewPlan, {
            job: jobV1,
            config: mockConfig,
            models: mockModels,
            onJobUpdated: vi.fn(),
            onError: vi.fn(),
          }),
        ),
      );
    });

    const promptInput = container.querySelector('textarea')!;
    expect(promptInput.value).toBe('原始指令 V1');
    act(() => {
      setInputValue(promptInput, '我的未保存草稿');
    });
    expect(container.querySelector('textarea')!.value).toBe('我的未保存草稿');

    // Incoming v2 plan while dirty & no pending save must preserve local draft & show banner
    act(() => {
      root.render(
        createElement(
          ConfirmDialogProvider,
          null,
          createElement(Step2ReviewPlan, {
            job: jobV2,
            config: mockConfig,
            models: mockModels,
            onJobUpdated: vi.fn(),
            onError: vi.fn(),
          }),
        ),
      );
    });

    expect(container.querySelector('textarea')!.value).toBe('我的未保存草稿');
    expect(container.textContent).toContain('保留当前草稿');
    expect(container.textContent).toContain('加载最新方案（放弃未保存修改）');

    // Open cost confirm modal, then simulate another open <dialog open> (ConfirmDialog) above it
    const reviewBtn = findButton('确认整段编辑与费用')!;
    expect(reviewBtn).toBeTruthy();
    expect(reviewBtn.disabled).toBe(false);
    await act(async () => {
      reviewBtn.click();
    });
    const costDialog = container.querySelector('dialog[aria-label="原视频编辑费用确认"]');
    expect(costDialog).toBeTruthy();
    const fakeConfirm = document.createElement('dialog');
    fakeConfirm.setAttribute('open', '');
    const fakeBtn = document.createElement('button');
    fakeBtn.textContent = 'confirm-btn';
    fakeConfirm.appendChild(fakeBtn);
    document.body.appendChild(fakeConfirm);
    fakeBtn.focus();
    const tabEvent = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      window.dispatchEvent(tabEvent);
    });
    expect(costDialog!.hasAttribute('open')).toBe(true);
    expect(tabEvent.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(fakeBtn);
    fakeConfirm.remove();
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(container.querySelector('dialog[aria-label="原视频编辑费用确认"]')).toBeNull();

    // Keep local draft dismisses banner without wiping draft
    act(() => {
      findButton('保留当前草稿')!.click();
    });
    expect(container.querySelector('textarea')!.value).toBe('我的未保存草稿');
    expect(findButton('加载最新方案（放弃未保存修改）')).toBeUndefined();

    // Incoming v3 re-opens banner, and clicking reload loads v3 and clears dirty banner
    const jobV3 = makeBaseJob({
      updatedAt: 'rev-3',
      plan: makeDubPlan('v3', '服务端最新指令 V3'),
    });
    act(() => {
      root.render(
        createElement(
          ConfirmDialogProvider,
          null,
          createElement(Step2ReviewPlan, {
            job: jobV3,
            config: mockConfig,
            models: mockModels,
            onJobUpdated: vi.fn(),
            onError: vi.fn(),
          }),
        ),
      );
    });
    expect(container.querySelector('textarea')!.value).toBe('我的未保存草稿');
    act(() => {
      findButton('加载最新方案（放弃未保存修改）')!.click();
    });
    expect(container.querySelector('textarea')!.value).toBe('服务端最新指令 V3');
    expect(findButton('加载最新方案（放弃未保存修改）')).toBeUndefined();
  });

  it('[WEB-P1-03] gates Step4Deliver orphan budget committed and released buttons with confirmDialog (danger for released)', async () => {
    const job = makeBaseJob({
      status: 'completed',
      stage: 'done',
      result: {
        outputMp4Url: '/api/jobs/job-r1-1/files/out/final.mp4',
        orphanedBudgetCount: 3,
      },
    });
    const resolveSpy = vi.spyOn(api, 'resolveOrphanedBudget').mockResolvedValue({
      ok: true,
      resolvedCount: 3,
      job: { ...job, result: { outputMp4Url: '/api/jobs/job-r1-1/files/out/final.mp4', orphanedBudgetCount: 0 } },
      budgetSummary: {
        dayUtc: '2026-12-01',
        limits: {},
        dailyBillableUnitsUsed: 0,
        dailyBillableUnitsLimit: null,
        dailyByCurrency: [],
        orphanedCount: 0,
      },
    });

    act(() => {
      root.render(
        createElement(
          ConfirmDialogProvider,
          null,
          createElement(Step4Deliver, {
            job,
            config: mockConfig,
            onError: vi.fn(),
          }),
        ),
      );
    });

    // Click released -> opens danger dialog disclosing count -> cancel skips API
    await act(async () => {
      findButton('确认未扣费并释放额度')!.click();
    });
    const relDialog = document.querySelector('dialog[open].wb-confirm-dialog');
    expect(relDialog).toBeTruthy();
    expect(relDialog!.textContent).toContain('3');
    expect(relDialog!.querySelector('.wb-btn-danger')).toBeTruthy();
    await act(async () => {
      findDialogButton('取消')!.click();
    });
    expect(resolveSpy).not.toHaveBeenCalled();

    // Click committed -> opens non-danger dialog disclosing count -> confirm calls API
    await act(async () => {
      findButton('核对后记为已结算')!.click();
    });
    const comDialog = document.querySelector('dialog[open].wb-confirm-dialog');
    expect(comDialog).toBeTruthy();
    expect(comDialog!.textContent).toContain('3');
    expect(comDialog!.querySelector('.wb-btn-danger')).toBeNull();
    await act(async () => {
      findDialogButton('确认记为已结算')!.click();
      await Promise.resolve();
    });
    expect(resolveSpy).toHaveBeenCalledWith('job-r1-1', 'committed');

    // Confirm released calls API
    await act(async () => {
      findButton('确认未扣费并释放额度')!.click();
    });
    await act(async () => {
      findDialogButton('确认释放额度')!.click();
      await Promise.resolve();
    });
    expect(resolveSpy).toHaveBeenCalledWith('job-r1-1', 'released');
  });

  it('[WEB-P1-08] holds closingStudio and disables open/close/sync Studio buttons until closeStudio settles', async () => {
    const job = makeBaseJob({
      status: 'completed',
      stage: 'done',
      result: {
        outputMp4Url: '/api/jobs/job-r1-1/files/out/final.mp4',
      },
    });
    let resolveClose!: (v: { ok: boolean }) => void;
    const closeSpy = vi.spyOn(api, 'closeStudio').mockImplementation(
      () => new Promise((resolve) => { resolveClose = resolve; }),
    );
    const openSpy = vi.spyOn(api, 'openStudio').mockResolvedValue({
      jobId: 'job-r1-1',
      url: 'http://127.0.0.1:4173',
      port: 4173,
    });
    const syncSpy = vi.spyOn(api, 'syncStudioExport').mockResolvedValue({
      job,
      postProcessingReapplied: false,
    });
    const getJobSpy = vi.spyOn(api, 'getJob').mockResolvedValue({ job, events: [] });

    act(() => {
      root.render(
        createElement(
          ConfirmDialogProvider,
          null,
          createElement(Step4Deliver, {
            job,
            config: mockConfig,
            studioSessionActive: true,
            onError: vi.fn(),
          }),
        ),
      );
    });

    await act(async () => {
      findButton('关闭 Studio 会话')!.click();
    });
    expect(document.querySelector('dialog[open].wb-confirm-dialog')).toBeTruthy();

    await act(async () => {
      findDialogButton('确认关闭')!.click();
      await Promise.resolve();
    });

    expect(closeSpy).toHaveBeenCalledTimes(1);
    const openInlineBtn = findButton('内嵌打开 Studio')!;
    const openExtBtn = findButton('新标签页打开 Popost Studio')!;
    const syncBtn = findButton('同步 Studio 最新导出为成片')!;
    const closeBtn = findButton('关闭中...')!;
    expect(openInlineBtn.disabled).toBe(true);
    expect(openExtBtn.disabled).toBe(true);
    expect(syncBtn.disabled).toBe(true);
    expect(closeBtn.disabled).toBe(true);

    // Attempted clicks while closeStudio is still in-flight must not fire races
    await act(async () => {
      openInlineBtn.click();
      syncBtn.click();
      closeBtn.click();
    });
    expect(openSpy).not.toHaveBeenCalled();
    expect(syncSpy).not.toHaveBeenCalled();
    expect(closeSpy).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveClose({ ok: true });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getJobSpy).toHaveBeenCalledWith('job-r1-1');
    expect(findButton('内嵌打开 Studio')!.disabled).toBe(false);
  });

  it('[WEB-P1-04] commits layer text edits via functional updater, disables text inputs while busy, and survives blur + layer image upload races in both orders', async () => {
    const recipe = createRecipeForPreset('portrait_and_product');
    const job = makeBaseJob({ recipe, plan: null });
    const errors: string[] = [];
    let actions!: ReturnType<typeof useRecipeActions>;
    let latestJob = job;

    let resolveUpdate!: (v: { job: JobRecord }) => void;
    let resolveUpload!: (v: { job: JobRecord; asset: JobRecord['assets'] extends (infer A)[] | undefined ? A : never }) => void;
    let updateCall = 0;
    const seenRevisions: string[] = [];

    const updateSpy = vi.spyOn(api, 'updateJob').mockImplementation((_id, patch) => {
      updateCall += 1;
      if (updateCall === 1) {
        return new Promise((resolve) => { resolveUpdate = resolve; });
      }
      const next: JobRecord = {
        ...latestJob,
        recipe: patch.recipe ?? latestJob.recipe,
        updatedAt: `rev-u${updateCall}`,
      };
      latestJob = next;
      return Promise.resolve({ job: next });
    });

    const uploadSpy = vi.spyOn(api, 'uploadAsset').mockImplementation((_id, _role, _file, opts) => {
      seenRevisions.push(opts?.revision ?? '');
      return new Promise((resolve) => {
        resolveUpload = resolve as typeof resolveUpload;
      });
    });

    function Harness({ current }: { current: JobRecord }) {
      actions = useRecipeActions({
        job: current,
        disabled: false,
        onJobUpdated: (updated) => {
          latestJob = updated;
          root.render(createElement(Harness, { current: updated }));
        },
        onError: (msg) => {
          if (msg) errors.push(msg);
        },
        onSimpleChange: vi.fn(),
      });
      return createElement(ReplacementSlotChecklist, {
        recipe: actions.activeRecipe,
        assets: current.assets ?? [],
        durationSec: 8,
        saving: actions.savingRecipe,
        uploadingLayerId: actions.uploadingLayerId,
        onChange: (next) => void actions.persistRecipe(next),
        onUploadLayerImage: (layerId, file) => void actions.uploadLayerImage(layerId, file),
        onDeleteAsset: vi.fn(),
      });
    }

    act(() => {
      root.render(createElement(Harness, { current: job }));
    });

    // Order 1: blur text edit FIRST, then immediately upload layer image before updateJob settles
    const instInput = container.querySelector<HTMLInputElement>('input[name="layerInstruction_layer-person-1"]')!;
    act(() => {
      instInput.focus();
      setInputValue(instInput, '新人物说明');
    });
    const file = new File([new Uint8Array([1, 2, 3])], 'prod.png', { type: 'image/png' });
    let uploadPromise!: Promise<void>;
    await act(async () => {
      instInput.blur();
      uploadPromise = actions.uploadLayerImage('layer-product-1', file);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(updateSpy).toHaveBeenCalledTimes(1);

    // While savingRecipe is true, both text inputs must be disabled
    expect(container.querySelector<HTMLInputElement>('input[name="layerInstruction_layer-person-1"]')!.disabled).toBe(true);
    expect(container.querySelector<HTMLInputElement>('input[name="layerProtect_layer-person-1"]')!.disabled).toBe(true);

    const updatedAfterText: JobRecord = {
      ...job,
      updatedAt: 'rev-after-text',
      recipe: (() => {
        const nr = structuredClone(recipe);
        nr.layers[0]!.instruction = '新人物说明';
        return nr;
      })(),
    };
    await act(async () => {
      resolveUpdate({ job: updatedAfterText });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(uploadSpy).toHaveBeenCalledTimes(1);
    expect(seenRevisions[0]).toBe('rev-after-text');

    // While uploadingLayerId is active, text inputs stay disabled
    expect(container.querySelector<HTMLInputElement>('input[name="layerInstruction_layer-person-1"]')!.disabled).toBe(true);
    expect(container.querySelector<HTMLInputElement>('input[name="layerProtect_layer-person-1"]')!.disabled).toBe(true);

    const newAsset = {
      id: 'layer-img-1',
      jobId: job.id,
      role: 'layer_ref_image' as const,
      filename: 'prod.png',
      relPath: 'inputs/layers/prod.png',
      mime: 'image/png',
      sizeBytes: 3,
      url: '/api/jobs/job-r1-1/files/inputs/layers/prod.png',
      createdAt: 't9',
    };
    const updatedAfterUpload: JobRecord = {
      ...updatedAfterText,
      updatedAt: 'rev-after-upload',
      assets: [...(updatedAfterText.assets ?? []), newAsset],
      recipe: (() => {
        const nr = structuredClone(updatedAfterText.recipe!);
        nr.layers[1]!.refAssetIds = ['layer-img-1'];
        return nr;
      })(),
    };
    await act(async () => {
      resolveUpload({ job: updatedAfterUpload, asset: newAsset });
      await uploadPromise;
    });
    expect(errors).toEqual([]);
    expect(latestJob.recipe?.layers[0]?.instruction).toBe('新人物说明');
    expect(latestJob.recipe?.layers[1]?.refAssetIds).toEqual(['layer-img-1']);

    // Order 2: upload queued FIRST, then functional text edit queued while upload is pending
    const file2 = new File([new Uint8Array([4, 5, 6])], 'prod2.png', { type: 'image/png' });
    let pUpload2!: Promise<void>;
    let pText2!: Promise<JobRecord | null>;
    act(() => {
      pUpload2 = actions.uploadLayerImage('layer-product-1', file2);
      pText2 = actions.persistRecipe((draft) => {
        draft.layers[1]!.protectNote = '保留包装标签';
        return draft;
      });
    });
    const newAsset2 = {
      ...newAsset,
      id: 'layer-img-2',
      filename: 'prod2.png',
      relPath: 'inputs/layers/prod2.png',
    };
    const afterUpload2: JobRecord = {
      ...updatedAfterUpload,
      updatedAt: 'rev-after-upload-2',
      assets: [...(updatedAfterUpload.assets ?? []), newAsset2],
      recipe: (() => {
        const nr = structuredClone(updatedAfterUpload.recipe!);
        nr.layers[1]!.refAssetIds = ['layer-img-1', 'layer-img-2'];
        return nr;
      })(),
    };
    await act(async () => {
      await Promise.resolve();
      resolveUpload({ job: afterUpload2, asset: newAsset2 });
      await Promise.all([pUpload2, pText2]);
    });
    expect(updateSpy).toHaveBeenCalledTimes(2);
    expect(errors).toEqual([]);
    expect(latestJob.recipe?.layers[0]?.instruction).toBe('新人物说明');
    expect(latestJob.recipe?.layers[1]?.refAssetIds).toEqual(['layer-img-1', 'layer-img-2']);
    expect(latestJob.recipe?.layers[1]?.protectNote).toBe('保留包装标签');
  });

  it('[R5-P2-5] does not leave selfDubSyncRef armed when cached prepareDubAudio returns unchanged dubTargetUrl and dubAssetId', async () => {
    const initialJob = makeBaseJob({
      result: { dubTargetUrl: '/api/jobs/job-r1-1/files/dub_cached.wav?v=1' },
      assets: [
        ...(makeBaseJob().assets ?? []),
        {
          id: 'asset-dub-1',
          jobId: 'job-r1-1',
          role: 'dub_target',
          filename: 'dub_cached.wav',
          relPath: 'project/dub_cached.wav',
          mime: 'audio/wav',
          sizeBytes: 1024,
          url: '/api/jobs/job-r1-1/files/dub_cached.wav?v=1',
          createdAt: 't4',
        },
      ],
    });
    vi.spyOn(api, 'prepareDubAudio').mockResolvedValue({
      prepared: true,
      skipped: false,
      lipSyncRoute: 'audio_driven_edit',
      supportsReferenceAudios: true,
      url: '/api/jobs/job-r1-1/files/dub_cached.wav?v=1',
      cached: true,
    });
    vi.spyOn(api, 'getJob').mockResolvedValue({ job: initialJob, events: [] });

    const renderStep = (jobState: JobRecord) =>
      createElement(
        ConfirmDialogProvider,
        null,
        createElement(Step2ReviewPlan, {
          job: jobState,
          config: mockConfig,
          models: mockModels,
          onJobUpdated: vi.fn(),
          onError: vi.fn(),
        }),
      );

    act(() => {
      root.render(renderStep(initialJob));
    });

    await act(async () => {
      findButton('刷新目标配音试听（可能计费）')!.click();
    });
    await act(async () => {
      findDialogButton('确认合成')!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('已复用目标配音缓存');

    // Subsequent external dubTargetUrl update (with identical dubSourceSig) must reset stale cached notice
    const externalUpdatedJob: JobRecord = {
      ...initialJob,
      updatedAt: 'rev-external',
      result: { dubTargetUrl: '/api/jobs/job-r1-1/files/dub_external.wav?v=2' },
    };
    act(() => {
      root.render(renderStep(externalUpdatedJob));
    });
    expect(container.textContent).not.toContain('已复用目标配音缓存');
    expect(container.querySelector('audio')?.getAttribute('src')).toContain(
      '/api/jobs/job-r1-1/files/dub_external.wav',
    );
  });

  it('[R5-P2-6] handleKeepLocalDraft preserves dirty draft without masking 409 conflict on save', async () => {
    const jobV1 = makeBaseJob({ plan: makeDubPlan('v1', '原始指令 V1') });
    const jobV2 = makeBaseJob({ updatedAt: 'rev-2', plan: makeDubPlan('v2', '服务端新指令 V2') });
    const saveSpy = vi.spyOn(api, 'savePlan').mockRejectedValue(
      new Error('方案已被其他窗口更新，请先加载最新方案后再保存。'),
    );
    const onError = vi.fn();

    const renderStep = (jobState: JobRecord) =>
      createElement(
        ConfirmDialogProvider,
        null,
        createElement(Step2ReviewPlan, {
          job: jobState,
          config: mockConfig,
          models: mockModels,
          onJobUpdated: vi.fn(),
          onError,
        }),
      );

    act(() => {
      root.render(renderStep(jobV1));
    });
    act(() => {
      setInputValue(container.querySelector('textarea')!, '本地冲突草稿');
    });
    act(() => {
      root.render(renderStep(jobV2));
    });
    expect(container.textContent).toContain('保留当前草稿');

    act(() => {
      findButton('保留当前草稿')!.click();
    });
    expect(container.querySelector('textarea')!.value).toBe('本地冲突草稿');
    expect(findButton('保留当前草稿')).toBeUndefined();

    // Save must still carry stale planVersion 'v1' and surface 409 conflict error
    await act(async () => {
      findButton('保存修改')!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(saveSpy).toHaveBeenCalledTimes(1);
    expect(saveSpy.mock.calls[0]![1].planVersion).toBe('v1');
    expect(onError).toHaveBeenCalledWith('方案已被其他窗口更新，请先加载最新方案后再保存。');
    expect(container.querySelector('textarea')!.value).toBe('本地冲突草稿');

    // A refreshed server plan reference still triggers the conflict banner because lastServerFpRef was not masked
    const jobV2Refreshed = makeBaseJob({
      updatedAt: 'rev-3',
      plan: makeDubPlan('v2', '服务端新指令 V2'),
    });
    act(() => {
      root.render(renderStep(jobV2Refreshed));
    });
    expect(container.textContent).toContain('加载最新方案（放弃未保存修改）');
  });

  it('[R5-P2-7] allows back-to-back uploadLayerImage calls while rejecting missing layerId', async () => {
    const recipe = createRecipeForPreset('portrait_and_product');
    const job = makeBaseJob({ recipe, plan: null });
    const errors: string[] = [];
    let actions!: ReturnType<typeof useRecipeActions>;
    let latestJob = job;
    const resolvers: Array<() => void> = [];

    const uploadSpy = vi.spyOn(api, 'uploadAsset').mockImplementation((_id, _role, file) => {
      const asset = {
        id: `layer-asset-${resolvers.length + 1}`,
        jobId: job.id,
        role: 'layer_ref_image' as const,
        filename: file.name,
        relPath: `inputs/layers/${file.name}`,
        mime: 'image/png',
        sizeBytes: file.size,
        url: `/api/jobs/${job.id}/files/inputs/layers/${file.name}`,
        createdAt: `t-${resolvers.length + 1}`,
      };
      return new Promise((resolve) => {
        resolvers.push(() => {
          latestJob = {
            ...latestJob,
            updatedAt: `rev-up-${asset.id}`,
            assets: [...(latestJob.assets ?? []), asset],
          };
          resolve({ job: latestJob, asset, durationSec: null });
        });
      });
    });

    function Harness({ current }: { current: JobRecord }) {
      actions = useRecipeActions({
        job: current,
        disabled: false,
        onJobUpdated: (updated) => {
          latestJob = updated;
          root.render(createElement(Harness, { current: updated }));
        },
        onError: (msg) => {
          if (msg) errors.push(msg);
        },
        onSimpleChange: vi.fn(),
      });
      return createElement('div');
    }

    act(() => {
      root.render(createElement(Harness, { current: job }));
    });

    const f1 = new File([new Uint8Array([1, 2, 3])], 'a.png', { type: 'image/png' });
    const f2 = new File([new Uint8Array([4, 5, 6])], 'b.png', { type: 'image/png' });
    let p1!: Promise<void>;
    let p2!: Promise<void>;
    act(() => {
      p1 = actions.uploadLayerImage('layer-person-1', f1);
      p2 = actions.uploadLayerImage('layer-product-1', f2);
    });
    await act(async () => {
      await Promise.resolve();
      resolvers[0]!();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(uploadSpy).toHaveBeenCalledTimes(2);
    await act(async () => {
      resolvers[1]!();
      await Promise.all([p1, p2]);
    });
    expect(errors).toEqual([]);
    expect(latestJob.assets?.filter((a) => a.role === 'layer_ref_image')).toHaveLength(2);

    // Missing layerId still fails loudly
    await act(async () => {
      await actions.uploadLayerImage('layer-missing', f1);
    });
    expect(uploadSpy).toHaveBeenCalledTimes(2);
    expect(errors).toEqual(['任务已更新，请核对替换方案后重试。']);
  });
});
