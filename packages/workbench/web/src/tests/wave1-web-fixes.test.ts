// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRecipeForPreset } from '../../../shared/recipe.ts';
import type { BudgetSummary, DraftExportResult, JobRecord, WorkbenchPublicConfig } from '../../../shared/types.ts';
import { api } from '../api.ts';
import { App } from '../App.tsx';
import { ConfirmDialogProvider } from '../components/ConfirmDialog.tsx';
import { LayerRedoPanel } from '../components/LayerRedoPanel.tsx';
import { SettingsDrawer } from '../components/SettingsDrawer.tsx';
import { Step1Inputs } from '../components/Step1Inputs.tsx';
import { Step1LinkImportBox } from '../components/Step1LinkImportBox.tsx';
import { Step1SourceCard } from '../components/Step1SourceCard.tsx';
import { Step2ReviewPlan } from '../components/Step2ReviewPlan.tsx';
import { Step4Deliver } from '../components/Step4Deliver.tsx';
import { useStep1Uploads } from '../components/useStep1Uploads.ts';
import { useStep2Actions } from '../components/useStep2Actions.ts';
import { useRecipeActions } from '../hooks/useRecipeActions.ts';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let container: HTMLElement;

const NOW = '2026-12-31T00:00:00.000Z';

function makeBaseConfig(overrides: Partial<WorkbenchPublicConfig> = {}): WorkbenchPublicConfig {
  return {
    baseUrl: 'https://maas.example',
    hasApiKey: true,
    maskedApiKey: 'sk-1****',
    defaults: { llm: 'llm-1', image: 'img-1', video: 'vid-1', videoResolution: '720P', tts: 'tts-1' },
    budget: { maxBillableUnitsPerJob: 5, maxDailyBillableUnits: 20, maxDailyAmountByCurrency: { USD: 10 } },
    tools: {
      cliBuilt: true,
      ffmpeg: true,
      chrome: true,
      asr: true,
      ocr: true,
      vision: true,
      genAdapter: true,
      ttsAdapter: true,
    },
    ...overrides,
  };
}

function makeBaseJob(overrides: Partial<JobRecord> = {}): JobRecord {
  return {
    id: 'job-w1-fix',
    title: 'Wave1 Fix',
    status: 'completed',
    stage: 'done',
    autoRun: false,
    topic: '',
    trimStartSec: 0,
    trimEndSec: 8,
    refVideoDurationSec: 8,
    anchorStrategy: 'source_edit',
    editTarget: 'person',
    voiceMode: 'clone_narration',
    refAudioText: '',
    models: { llm: '', image: '', video: '', videoResolution: '720P', tts: '' },
    plan: {
      referenceDurationSec: 8,
      shotCount: 1,
      hasSplitScreen: false,
      anchorPrompt: '',
      beats: [],
      shots: [{ id: 's1', kind: 'host_talk', seconds: 8, aspect: '9:16', prompt: 'replace host' }],
      planVersion: 'v1',
    },
    estimate: null,
    result: {
      outputMp4Url: '/api/jobs/job-w1-fix/files/project/out/final.mp4',
      quality: {
        status: 'accepted',
        reasons: [],
        checkedAt: NOW,
        artifactHash: 'hash-v1',
        issues: [],
      },
    },
    errorMessage: null,
    workDir: '/tmp/job-w1-fix',
    createdAt: NOW,
    updatedAt: NOW,
    assets: [],
    ...overrides,
  };
}

function makeModels() {
  return { llm: ['llm-1'], image: ['img-1'], video: ['vid-1'], tts: ['tts-1'], all: ['llm-1', 'img-1', 'vid-1', 'tts-1'] };
}

function findBtn(text: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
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
  vi.unstubAllGlobals();
});

describe('Wave 1 web fixes (P1-4, P1-5, P2-18..24)', () => {
  it('[P1-4] shows skip-post-processing checkbox with 音频混音 when only dub_target is present', async () => {
    const recipe = createRecipeForPreset('overseas_dub');
    recipe.audioMix.mode = 'replace_voice_keep_bgm';
    recipe.audioMix.separationEngine = 'ffmpeg_duck';
    recipe.captionErase.endCardCta = { enabled: false, title: '', subtitle: '', durationSec: 2 };
    const job = makeBaseJob({
      recipe,
      result: {
        outputMp4Url: '/api/jobs/job-w1-fix/files/project/out/final.mp4',
        studioExportAvailable: true,
      },
      assets: [
        {
          id: 'dub-1',
          jobId: 'job-w1-fix',
          role: 'dub_target',
          filename: 'dub.wav',
          relPath: 'project/assets/dub.wav',
          mime: 'audio/wav',
          sizeBytes: 100,
          url: '/api/jobs/job-w1-fix/files/project/assets/dub.wav',
          createdAt: NOW,
        },
      ],
    });
    const syncSpy = vi.spyOn(api, 'syncStudioExport').mockResolvedValue({
      job,
      reapplyPostProcessing: false,
      postProcessingReapplied: false,
    });

    await act(async () => {
      root.render(
        createElement(ConfirmDialogProvider, null, createElement(Step4Deliver, { job, onError: vi.fn() })),
      );
    });

    expect(container.textContent).toContain('仅使用 Studio 原始音画、不叠加音频混音');
    const checkbox = container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    await act(async () => {
      checkbox.click();
    });
    await act(async () => {
      findBtn('一键同步并更新交付成片')!.click();
    });
    expect(syncSpy).toHaveBeenCalledWith('job-w1-fix', { reapplyPostProcessing: false });
  });

  it('[P1-5] blocks confirm for multi-layer source_edit when only person layer has a refAssetId, while allowing legacy single-layer fallback', async () => {
    const multiRecipe = createRecipeForPreset('portrait_and_product');
    multiRecipe.layers[0]!.refAssetIds = ['person-1'];
    multiRecipe.layers[1]!.refAssetIds = [];
    const validEditPlan = {
      referenceDurationSec: 8,
      shotCount: 1,
      hasSplitScreen: false,
      anchorPrompt: '',
      editInputKey: 'inputs-k1',
      planVersion: 'v1',
      beats: [],
      shots: [{ id: 'source-edit', kind: 'host_talk' as const, seconds: 8, aspect: '9:16', prompt: 'replace host' }],
    };
    const multiJob = makeBaseJob({
      status: 'awaiting_confirm',
      stage: 'plan',
      voiceMode: 'native_host',
      recipe: multiRecipe,
      plan: validEditPlan,
      assets: [
        {
          id: 'ref-v',
          jobId: 'job-w1-fix',
          role: 'ref_video',
          filename: 'ref.mp4',
          relPath: 'inputs/ref_video.mp4',
          mime: 'video/mp4',
          sizeBytes: 100,
          url: '/v.mp4',
          createdAt: NOW,
        },
        {
          id: 'ref-c',
          jobId: 'job-w1-fix',
          role: 'ref_clip',
          filename: 'clip.mp4',
          relPath: 'inputs/ref-clip.mp4',
          mime: 'video/mp4',
          sizeBytes: 100,
          url: '/c.mp4',
          createdAt: NOW,
        },
        {
          id: 'person-1',
          jobId: 'job-w1-fix',
          role: 'person_image',
          filename: 'p.png',
          relPath: 'inputs/p.png',
          mime: 'image/png',
          sizeBytes: 100,
          url: '/p.png',
          createdAt: NOW,
        },
      ],
      result: null,
    });

    await act(async () => {
      root.render(
        createElement(
          ConfirmDialogProvider,
          null,
          createElement(Step2ReviewPlan, {
            job: multiJob,
            config: makeBaseConfig(),
            models: makeModels(),
            onJobUpdated: vi.fn(),
            onError: vi.fn(),
          }),
        ),
      );
    });
    expect(container.textContent).toContain('请返回步骤①检查原视频与目标图，重新分析后再编辑');

    // Legacy single-layer fallback with empty refAssetIds + person_image stays allowed.
    const singleRecipe = createRecipeForPreset('portrait_swap');
    singleRecipe.layers[0]!.refAssetIds = [];
    await act(async () => {
      root.render(
        createElement(
          ConfirmDialogProvider,
          null,
          createElement(Step2ReviewPlan, {
            job: { ...multiJob, id: 'job-w1-single', recipe: singleRecipe },
            config: makeBaseConfig(),
            models: makeModels(),
            onJobUpdated: vi.fn(),
            onError: vi.fn(),
          }),
        ),
      );
    });
    expect(container.textContent).not.toContain('请返回步骤①检查原视频与目标图，重新分析后再编辑');
  });

  it('[P2-18] sets savingCaptions synchronously before enqueue, reads live jobRef, and re-checks producingRef after confirm', async () => {
    const recipe = createRecipeForPreset('portrait_swap');
    const nextRecipe = createRecipeForPreset('portrait_swap');
    nextRecipe.captionErase.enabled = true;
    const initialJob = makeBaseJob({ status: 'awaiting_confirm', stage: 'plan', recipe });
    let resolveInFlight!: (v: boolean) => void;
    let resolveConfirm!: (ok: boolean) => void;
    const inFlightRef = { current: new Promise<boolean>((r) => { resolveInFlight = r; }) };
    const jobRef = { current: initialJob };
    const producingRef = { current: false };
    const pendingSaveCountRef = { current: 0 };
    const setSavingCaptions = vi.fn();
    const setSaving = vi.fn();
    const updateSpy = vi.spyOn(api, 'updateJob').mockResolvedValue({ job: initialJob });
    let captured!: ReturnType<typeof useStep2Actions>;

    function Harness() {
      captured = useStep2Actions({
        job: initialJob,
        config: makeBaseConfig(),
        sourceEdit: true,
        editQuote: 'q',
        isLocked: false,
        saving: false,
        regenLoading: false,
        producing: false,
        hasPersonImage: false,
        voiceMode: 'native_host',
        anchorStrategy: 'source_edit',
        imageModel: '',
        redoSelection: [],
        confirmBlocked: false,
        needsCostConfirmModal: false,
        requiresStudioOverwriteConfirm: false,
        onJobUpdated: vi.fn(),
        onError: vi.fn(),
        confirmDialog: () => new Promise<boolean>((r) => { resolveConfirm = r; }),
        syncMetaDirty: vi.fn(),
        setPlan: vi.fn(),
        setIsDirty: vi.fn(),
        setMetaDirty: vi.fn(),
        setVoiceModeDirty: vi.fn(),
        setVoiceMode: vi.fn(),
        setAnchorStrategy: vi.fn(),
        setImageModel: vi.fn(),
        setVideoModel: vi.fn(),
        setVideoResolution: vi.fn(),
        setRewriteWarningAcked: vi.fn(),
        setSaving,
        setSavingCaptions,
        setRegenLoading: vi.fn(),
        setProducing: vi.fn(),
        setShowCostConfirm: vi.fn(),
        setGapsAccepted: vi.fn(),
        setRedoSelection: vi.fn(),
        setSecondaryTimeDrafts: vi.fn(),
        lastServerFpRef: { current: '' },
        anchorStrategyDirtyRef: { current: false },
        confirmedAnchorStrategyCrossRef: { current: null },
        imageModelDirtyRef: { current: false },
        videoModelDirtyRef: { current: false },
        videoResolutionDirtyRef: { current: false },
        voiceModeDirtyRef: { current: false },
        lastSavedVoiceModeRef: { current: 'native_host' },
        pendingSaveCountRef,
        pendingVoiceModeSavesRef: { current: 0 },
        inFlightRef,
        planRef: { current: initialJob.plan },
        isDirtyRef: { current: false },
        voiceModeRef: { current: 'native_host' },
        anchorStrategyRef: { current: 'source_edit' },
        imageModelRef: { current: '' },
        videoModelRef: { current: '' },
        videoResolutionRef: { current: '720P' },
        recommendedVideoRef: { current: 'vid-1' },
        modelsMetaRef: { current: undefined },
        isLockedRef: { current: false },
        regenLoadingRef: { current: false },
        regenConfirmingRef: { current: false },
        regenConfirmSeqRef: { current: 0 },
        strategySelectSeqRef: { current: 0 },
        producingRef,
        jobRef,
        jobIdRef: { current: initialJob.id },
        mountedRef: { current: true },
        onJobUpdatedRef: { current: vi.fn() },
        onErrorRef: { current: vi.fn() },
      });
      return null;
    }

    await act(async () => {
      root.render(createElement(Harness));
    });

    captured.handleCaptionEraseChange(nextRecipe);
    expect(setSavingCaptions).toHaveBeenCalledWith(true);
    expect(setSaving).toHaveBeenCalledWith(true);
    expect(pendingSaveCountRef.current).toBe(1);

    // Release queued inFlight promise; confirmDialog opens because structural + plan exist.
    await act(async () => {
      resolveInFlight(true);
      await Promise.resolve();
      await Promise.resolve();
    });

    // Producing starts while confirm dialog is open -> must abort without calling updateJob.
    producingRef.current = true;
    await act(async () => {
      resolveConfirm(true);
      await inFlightRef.current;
    });
    expect(updateSpy).not.toHaveBeenCalled();
    expect(pendingSaveCountRef.current).toBe(0);
    expect(setSavingCaptions).toHaveBeenLastCalledWith(false);
    expect(setSaving).toHaveBeenLastCalledWith(false);
  });

  it('[P2-19] isolates upload AbortControllers per slot in useRecipeActions and guards uploadingCtaImageRef in useStep1Uploads', async () => {
    const recipe = createRecipeForPreset('portrait_and_product');
    const job = makeBaseJob({ status: 'draft', stage: 'upload', plan: null, result: null, recipe });
    const signalsByRole: Record<string, AbortSignal[]> = {};
    vi.spyOn(api, 'uploadAsset').mockImplementation(async (_id, role, _file, opts) => {
      (signalsByRole[role] ??= []).push(opts!.signal!);
      return {
        asset: {
          id: `asset-${role}`,
          jobId: job.id,
          role,
          filename: 'a.png',
          relPath: `inputs/${role}.png`,
          mime: 'image/png',
          sizeBytes: 10,
          url: '/a.png',
          createdAt: NOW,
        },
        durationSec: null,
        job,
      };
    });

    let recipeHook!: ReturnType<typeof useRecipeActions>;
    let uploadHook!: ReturnType<typeof useStep1Uploads>;
    const uploadingCtaImageRef = { current: true };
    const uploadingRef = { current: null as string | null };

    function Harness() {
      recipeHook = useRecipeActions({
        job,
        disabled: false,
        onJobUpdated: vi.fn(),
        onError: vi.fn(),
        onSimpleChange: vi.fn(),
      });
      uploadHook = useStep1Uploads({
        simple: false,
        mountedRef: { current: true },
        jobRef: { current: job },
        jobIdRef: { current: job.id },
        isLockedRef: { current: false },
        trimDirtyRef: { current: false },
        previewSeqRef: { current: 0 },
        uploadingRef,
        uploadingLayerIdRef: { current: null },
        uploadingBgmRef: { current: false },
        uploadingCtaImageRef,
        savingRecipeRef: { current: false },
        cloningRef: { current: false },
        startingRef: { current: false },
        switchingModeRef: { current: false },
        onErrorRef: { current: vi.fn() },
        onJobUpdatedSync: vi.fn(),
        onClearPreviewResult: vi.fn(),
        prepareForVideoReplace: async () => true,
        commitImmediate: async () => job,
        resetTrimFromJob: vi.fn(),
        confirmDialog: async () => true,
      });
      return null;
    }

    await act(async () => {
      root.render(createElement(Harness));
    });

    const f = new File([new Uint8Array([1, 2, 3])], 'a.png', { type: 'image/png' });
    await act(async () => {
      await recipeHook.uploadCtaImage(f);
      await recipeHook.uploadLayerImage(recipe.layers[0]!.id, f);
    });
    expect(signalsByRole.cta_image?.[0]?.aborted).toBe(false);
    expect(signalsByRole.layer_ref_image?.[0]?.aborted).toBe(false);

    // While uploadingCtaImageRef is true, useStep1Uploads must NOT start uploading person_image.
    await act(async () => {
      await uploadHook.handleUpload('person_image', f);
    });
    expect(signalsByRole.person_image).toBeUndefined();

    uploadingCtaImageRef.current = false;
    await act(async () => {
      await uploadHook.handleUpload('person_image', f);
    });
    expect(signalsByRole.person_image).toHaveLength(1);
  });

  it('[P2-20] enables and highlights bottom and director Studio sync buttons when studioExportReady is set', async () => {
    const job = makeBaseJob({
      plan: {
        ...makeBaseJob().plan!,
        director: {
          mode: 'local',
          summary: 'Director',
          scenes: [{ startSec: 0, endSec: 8, sampleSec: 1, action: 'talk', preserve: 'bg', risk: 'low' }],
        },
      },
      result: {
        outputMp4Url: '/api/jobs/job-w1-fix/files/project/out/final.mp4',
        studioExportAvailable: false,
      },
    });
    const studioExportReady = {
      jobId: job.id,
      relPath: 'project/.studio/exports/new.mp4',
      sizeBytes: 2 * 1024 * 1024,
      mtimeMs: Date.now(),
      sourceHash: 'abc',
    };

    await act(async () => {
      root.render(
        createElement(
          ConfirmDialogProvider,
          null,
          createElement(Step4Deliver, {
            job,
            studioExportReady,
            studioSessionActive: false,
            onError: vi.fn(),
          }),
        ),
      );
    });

    const bottomSyncBtn = findBtn('同步 Studio 最新导出为成片（有新导出）');
    expect(bottomSyncBtn).toBeDefined();
    expect(bottomSyncBtn!.disabled).toBe(false);
    expect(bottomSyncBtn!.className).toContain('wb-btn-primary');

    const directorSyncBtn = findBtn('同步 Studio 最新导出（有新导出）');
    expect(directorSyncBtn).toBeDefined();
    expect(directorSyncBtn!.disabled).toBe(false);
    expect(directorSyncBtn!.className).toContain('wb-btn-primary');
  });

  it('[P2-21] renders Step1LinkImportBox in source_edit mode and softens premature replace prompt copy', async () => {
    const job = makeBaseJob({
      status: 'draft',
      stage: 'upload',
      assets: [
        {
          id: 'ref-v',
          jobId: 'job-w1-fix',
          role: 'ref_video',
          filename: 'orig.mp4',
          relPath: 'inputs/ref_video.mp4',
          mime: 'video/mp4',
          sizeBytes: 100,
          url: '/orig.mp4',
          createdAt: NOW,
        },
      ],
    });
    const config = makeBaseConfig({
      popostLink: { connected: true, source: 'env', baseOrigin: 'https://popost.ai', cliBuilt: true },
    });

    await act(async () => {
      root.render(
        createElement(Step1SourceCard, {
          job,
          activeScenarioPreset: undefined,
          sourceEdit: true,
          refVideo: job.assets![0],
          savingDraft: false,
          isDirty: false,
          trimPendingConfirm: false,
          uploading: null,
          uploadProgress: 0,
          dragOverRole: null,
          videoUploadDisabled: false,
          controlsDisabled: false,
          trimBounds: {
            maxDur: 8,
            isShortVideo: false,
            minGap: 1,
            startMax: 7,
            clampedStart: 0,
            endMin: 1,
            clampedEnd: 8,
            clipSec: 8,
          },
          maxClipSec: 15,
          maxTotalSec: 15,
          editRangeInvalid: false,
          editError: null,
          exceedsMaxClip: false,
          willAutoSegment: false,
          config,
          onUpload: vi.fn(async () => undefined),
          onCancelUpload: vi.fn(),
          uploadDropHandlers: () => ({ onDragOver: vi.fn(), onDragLeave: vi.fn(), onDrop: vi.fn() }),
          onFieldFocus: vi.fn(),
          onFieldBlur: vi.fn(),
          setTrimRange: vi.fn(),
          beginTrimDrag: vi.fn(),
          endTrimDrag: vi.fn(),
          onResetTrim: vi.fn(),
          onConfirmApplyTrim: vi.fn(async () => undefined),
          onError: vi.fn(),
        }),
      );
    });
    expect(container.textContent).toContain('可选：粘贴社媒链接拉取参考素材');
    expect(container.textContent).toContain('仅在解析返回视频时才会替换现有原视频');

    // Step1Inputs shows softened conditional replace dialog before calling import-link.
    vi.spyOn(api, 'importLinkToJob').mockResolvedValue({
      ok: true,
      sourceUrl: 'https://example.com/p',
      platform: 'demo',
      title: 'post',
      kind: 'image',
      hasVideo: false,
      durationSec: null,
      warning: '仅含图文',
    });

    await act(async () => {
      root.render(
        createElement(
          ConfirmDialogProvider,
          null,
          createElement(Step1Inputs, {
            job,
            config,
            models: makeModels(),
            onJobUpdated: vi.fn(),
            onError: vi.fn(),
          }),
        ),
      );
    });

    const urlInput = container.querySelector<HTMLInputElement>('input[name="socialLinkUrl"]')!;
    const creditsInput = container.querySelector<HTMLInputElement>('input[name="socialLinkMaxCredits"]')!;
    const confirmChk = container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setter.call(urlInput, 'https://example.com/p');
      urlInput.dispatchEvent(new Event('input', { bubbles: true }));
      setter.call(creditsInput, '5');
      creditsInput.dispatchEvent(new Event('input', { bubbles: true }));
      confirmChk.click();
    });
    await act(async () => {
      findBtn('解析并导入参考素材')!.click();
    });
    expect(container.textContent).toContain('若链接含视频，将替换当前参考视频');
    await act(async () => {
      findBtn('继续解析')!.click();
    });
    expect(container.textContent).toContain('未改动当前已有视频与产物');

    // Also verify Step1LinkImportBox non-video state standalone wording.
    await act(async () => {
      root.render(
        createElement(Step1LinkImportBox, {
          jobId: 'job-w1-box',
          popostLink: config.popostLink,
          onError: vi.fn(),
        }),
      );
    });
    expect(container.textContent).toContain('仅在解析返回视频时才会替换现有原视频');
  });

  it('[P2-22] clears stale draftExportResult when artifactHash or outputMp4Url changes on the same job', async () => {
    const jobV1 = makeBaseJob();
    const receipt: DraftExportResult = {
      version: 1,
      receiptId: 'rcpt-1',
      target: 'jianying',
      directory: '/tmp/draft',
      root: '/tmp',
      name: 'Popost V1',
      sourceHash: 'hash-v1',
      clips: 1,
      audio: 1,
      captions: 1,
      productLabel: '剪映专业版',
      productRunning: false,
      canOpen: true,
    };
    vi.spyOn(api, 'exportNativeDraft').mockResolvedValue(receipt);

    await act(async () => {
      root.render(
        createElement(ConfirmDialogProvider, null, createElement(Step4Deliver, { job: jobV1, onError: vi.fn() })),
      );
    });
    await act(async () => {
      findBtn('导出至剪映草稿')!.click();
    });
    expect(container.textContent).toContain('已保存 剪映专业版 草稿：Popost V1');

    const jobV2 = makeBaseJob({
      result: {
        outputMp4Url: '/api/jobs/job-w1-fix/files/project/out/final.mp4',
        quality: {
          status: 'accepted',
          reasons: [],
          checkedAt: NOW,
          artifactHash: 'hash-v2',
          issues: [],
        },
      },
    });
    await act(async () => {
      root.render(
        createElement(ConfirmDialogProvider, null, createElement(Step4Deliver, { job: jobV2, onError: vi.fn() })),
      );
    });
    expect(container.textContent).not.toContain('已保存 剪映专业版 草稿：Popost V1');
  });

  it('[P2-23] refreshes global orphans on SettingsDrawer open, renders orphanedUnknown breakdown, resolves global items, and avoids polluting App config with job-scoped fields', async () => {
    const initialSummary: BudgetSummary = {
      dayUtc: '2026-12-31',
      limits: { maxBillableUnitsPerJob: 5, maxDailyBillableUnits: 20, maxDailyAmountByCurrency: { USD: 10 } },
      dailyBillableUnitsUsed: 3,
      dailyBillableUnitsLimit: 20,
      dailyByCurrency: [{ currency: 'USD', used: 4, reserved: 0, committed: 2, orphanedUnknown: 2, limit: 10 }],
      orphanedCount: 1,
    };
    const afterSummary: BudgetSummary = {
      ...initialSummary,
      dailyBillableUnitsUsed: 2,
      dailyByCurrency: [{ currency: 'USD', used: 2, reserved: 0, committed: 2, orphanedUnknown: 0, limit: 10 }],
      orphanedCount: 0,
    };
    let listedCount = 0;
    const listSpy = vi.spyOn(api, 'listOrphanedBudget').mockImplementation(async () => {
      listedCount += 1;
      return listedCount === 1
        ? {
            ok: true,
            items: [
              {
                id: 'res-1',
                jobId: 'deleted-job-9',
                unitId: 'u-1',
                quoteId: null,
                amount: 2,
                currency: 'USD',
                billableUnits: 1,
                createdAt: NOW,
                updatedAt: NOW,
                jobExists: false,
              },
            ],
            budgetSummary: initialSummary,
          }
        : { ok: true, items: [], budgetSummary: afterSummary };
    });
    const resolveGlobalSpy = vi.spyOn(api, 'resolveGlobalOrphanedBudget').mockResolvedValue({
      ok: true,
      resolvedCount: 1,
      budgetSummary: afterSummary,
    });
    const onBudgetSummaryUpdated = vi.fn();

    await act(async () => {
      root.render(
        createElement(
          ConfirmDialogProvider,
          null,
          createElement(SettingsDrawer, {
            config: makeBaseConfig(),
            models: makeModels(),
            onBudgetSummaryUpdated,
            onClose: vi.fn(),
            onSaved: vi.fn(),
          }),
        ),
      );
    });

    expect(listSpy).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('含待核对 2.00');
    expect(container.textContent).toContain('deleted-job-9（任务已删除）');
    expect(onBudgetSummaryUpdated).toHaveBeenCalledWith(initialSummary);

    await act(async () => {
      const perItemRelease = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
        (b) => b.textContent?.trim() === '释放',
      )!;
      perItemRelease.click();
    });
    const settingsConfirmBtn = document.querySelector<HTMLButtonElement>('dialog[open] button.wb-btn-danger')!;
    expect(settingsConfirmBtn).not.toBeNull();
    expect(resolveGlobalSpy).not.toHaveBeenCalled();
    await act(async () => {
      settingsConfirmBtn.click();
    });
    // Wait for listOrphanedBudget refresh after resolve.
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(resolveGlobalSpy).toHaveBeenCalledWith({ resolution: 'released', reservationId: 'res-1' });
    expect(onBudgetSummaryUpdated).toHaveBeenLastCalledWith(afterSummary);

    // Step4Deliver prefers globalBudgetSummary over job-scoped budgetSummary.
    const jobWithOrphan = makeBaseJob({
      result: {
        outputMp4Url: '/api/jobs/job-w1-fix/files/project/out/final.mp4',
        orphanedBudgetCount: 1,
      },
    });
    const jobScoped: BudgetSummary = { ...initialSummary, jobOrphanedCount: 1, jobBillableUnitsUsed: 1, jobBillableUnitsLimit: 5 };
    const globalClean: BudgetSummary = { ...afterSummary };
    const step4BudgetSpy = vi.fn();
    vi.spyOn(api, 'resolveOrphanedBudget').mockResolvedValue({
      ok: true,
      resolvedCount: 1,
      job: { ...jobWithOrphan, result: { ...jobWithOrphan.result, orphanedBudgetCount: 0 } },
      budgetSummary: jobScoped,
      globalBudgetSummary: globalClean,
    });
    await act(async () => {
      root.render(
        createElement(
          ConfirmDialogProvider,
          null,
          createElement(Step4Deliver, {
            job: jobWithOrphan,
            onBudgetSummaryUpdated: step4BudgetSpy,
            onError: vi.fn(),
          }),
        ),
      );
    });
    await act(async () => {
      findBtn('确认未扣费并释放额度')!.click();
    });
    const step4ConfirmBtn = document.querySelector<HTMLButtonElement>('dialog[open] button.wb-btn-danger')!;
    expect(step4ConfirmBtn).not.toBeNull();
    expect(step4BudgetSpy).not.toHaveBeenCalled();
    await act(async () => {
      step4ConfirmBtn.click();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(step4BudgetSpy).toHaveBeenCalledWith(globalClean);
    expect(step4BudgetSpy.mock.calls[0]![0]).not.toHaveProperty('jobBillableUnitsUsed');

    // App mounts cleanly with mocked config/jobs.
    vi.spyOn(api, 'getConfig').mockResolvedValue(makeBaseConfig({ budgetSummary: initialSummary }));
    vi.spyOn(api, 'listJobs').mockResolvedValue({ jobs: [], total: 0, limit: 50, offset: 0 });
    vi.spyOn(api, 'listMaasModels').mockResolvedValue({ ...makeModels(), unconfigured: false });
    await act(async () => {
      root.render(createElement(App));
    });
  });

  it('[P2-24] uses resolveHybridWindowLayerIds so a merged window with one unrestricted shot is NOT treated as portrait-head-only', async () => {
    const recipe = createRecipeForPreset('portrait_and_product');
    recipe.layers[0]!.id = 'l-head';
    recipe.layers[0]!.kind = 'person_head';
    recipe.layers[1]!.id = 'l-prod';
    recipe.layers[1]!.kind = 'product_handheld';
    // Shot 0 restricted to head only, Shot 1 unrestricted -> merged window win-1 includes BOTH layers.
    // Shot 2 is keep_original so isHybridWindowJob is true while duration > 15s.
    recipe.shotPolicies = [
      { shotIndex: 0, policy: 'local_edit', activeLayerIds: ['l-head'] },
      { shotIndex: 1, policy: 'local_edit' },
      { shotIndex: 2, policy: 'keep_original' },
    ];
    const job = makeBaseJob({
      recipe,
      plan: {
        referenceDurationSec: 18,
        shotCount: 3,
        hasSplitScreen: false,
        anchorPrompt: '',
        beats: [],
        shots: [{ id: 's1', kind: 'host_talk', seconds: 18, aspect: '9:16', prompt: 'p' }],
        planVersion: 'v1',
        layerStrategyResolved: 'joint_single_call',
        editShotSpans: [
          { shotIndex: 0, fromSec: 0, toSec: 6 },
          { shotIndex: 1, fromSec: 6, toSec: 12 },
          { shotIndex: 2, fromSec: 12, toSec: 18 },
        ],
      },
    });

    await act(async () => {
      root.render(
        createElement(
          ConfirmDialogProvider,
          null,
          createElement(LayerRedoPanel, {
            job,
            config: makeBaseConfig(),
            onError: vi.fn(),
          }),
        ),
      );
    });

    await act(async () => {
      findBtn('重跑此分段')!.click();
    });
    expect(container.textContent).toContain('确认并开始付费生成');
    expect(container.textContent).not.toContain('确认费用并一键换人');
  });

  it('[opt-web] aligns Step1Inputs single-layer personImage fallback with Step2ReviewPlan when refAssetIds is non-empty stale', async () => {
    const staleRecipe = createRecipeForPreset('portrait_swap');
    const singleLayer = staleRecipe.layers[0]!;
    singleLayer.refAssetIds = ['deleted-layer-ref'];
    const baseAssets: JobRecord['assets'] = [
      {
        id: 'ref-v1',
        jobId: 'job-opt-1',
        role: 'ref_video',
        filename: 'ref.mp4',
        relPath: 'inputs/ref.mp4',
        mime: 'video/mp4',
        sizeBytes: 100,
        url: '/api/jobs/job-opt-1/files/inputs/ref.mp4',
        createdAt: NOW,
      },
      {
        id: 'person-1',
        jobId: 'job-opt-1',
        role: 'person_image',
        filename: 'person.png',
        relPath: 'inputs/person.png',
        mime: 'image/png',
        sizeBytes: 100,
        url: '/api/jobs/job-opt-1/files/inputs/person.png',
        createdAt: NOW,
      },
    ];
    const renderStep1 = async (recipe: JobRecord['recipe']) => {
      await act(async () => {
        root.render(
          createElement(
            ConfirmDialogProvider,
            null,
            createElement(Step1Inputs, {
              job: makeBaseJob({
                id: 'job-opt-1',
                status: 'draft',
                stage: 'upload',
                voiceMode: 'native_host',
                recipe,
                assets: baseAssets,
                result: null,
              }),
              config: makeBaseConfig(),
              models: makeModels(),
              onJobUpdated: vi.fn(),
              onError: vi.fn(),
            }),
          ),
        );
      });
    };

    await renderStep1(staleRecipe);
    const blockedBtn = findBtn('分析原视频')!;
    expect(blockedBtn.disabled).toBe(true);
    expect(blockedBtn.title).toContain(`请先为「${singleLayer.label}」上传目标参考图`);

    // When refAssetIds is empty, personImage still acts as valid single-layer fallback.
    const emptyRefRecipe = createRecipeForPreset('portrait_swap');
    emptyRefRecipe.layers[0]!.refAssetIds = [];
    await renderStep1(emptyRefRecipe);
    const allowedBtn = findBtn('分析原视频')!;
    expect(allowedBtn.disabled).toBe(false);
    expect(allowedBtn.title).not.toContain(`请先为「${emptyRefRecipe.layers[0]!.label}」上传目标参考图`);
  });
});
