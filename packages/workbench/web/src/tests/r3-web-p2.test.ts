// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRecipeForPreset } from '../../../shared/recipe.ts';
import * as safeArea from '../../../shared/safe-area.ts';
import type { GroupedModels, JobRecord } from '../../../shared/types.ts';
import { api } from '../api.ts';
import { ConsentManifestCard } from '../components/CompliancePanel.tsx';
import { ConfirmDialogProvider } from '../components/ConfirmDialog.tsx';
import { JobRelayBar } from '../components/JobRelayBar.tsx';
import { SafeAreaFrame } from '../components/SafeAreaOverlay.tsx';
import { Step1Inputs } from '../components/Step1Inputs.tsx';
import { Step3Progress } from '../components/Step3Progress.tsx';
import { isSafeAssetUrl, Step4Deliver } from '../components/Step4Deliver.tsx';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const EMPTY_MODELS: GroupedModels = {
  llm: [],
  image: [],
  video: [],
  tts: [],
  all: [],
};

const DIRECTOR_MODELS: GroupedModels = {
  llm: ['vlm-1'],
  image: [],
  video: ['vid-1', 'vid-2'],
  tts: [],
  all: ['vlm-1', 'vid-1', 'vid-2'],
  directorScope: 'frames',
  meta: {
    'vlm-1': {
      available: true,
      supportsJsonMode: true,
      inputModalities: ['image'],
      outputModality: 'text',
    },
    'vid-1': {
      available: true,
      outputModality: 'video',
      inputModalities: ['image', 'video'],
      supportsRealPersonAssets: true,
      supportsVideoEdit: true,
      supportedResolutions: ['480P'],
      maxDurationSec: 15,
    },
    'vid-2': {
      available: true,
      outputModality: 'video',
      inputModalities: ['image', 'video'],
      supportsRealPersonAssets: true,
      supportsVideoEdit: true,
      supportedResolutions: ['480P'],
      maxDurationSec: 15,
    },
  },
};

function makeBaseJob(overrides: Partial<JobRecord> = {}): JobRecord {
  const now = '2027-01-01T00:00:00.000Z';
  return {
    id: 'job-r3-p2',
    title: 'Round 3 test',
    status: 'draft',
    stage: 'upload',
    autoRun: false,
    topic: '',
    trimStartSec: 0,
    trimEndSec: 10,
    refVideoDurationSec: 20,
    anchorStrategy: 'faithful_bg',
    editTarget: 'person',
    voiceMode: 'clone_narration',
    refAudioText: '',
    recipe: createRecipeForPreset('overseas_dub'),
    models: { llm: '', image: '', video: '', videoResolution: '720P', tts: '' },
    plan: null,
    estimate: null,
    result: null,
    errorMessage: null,
    workDir: '/tmp/job-r3-p2',
    createdAt: now,
    updatedAt: now,
    assets: [],
    ...overrides,
  };
}

function makeOutputJob(overrides: Partial<JobRecord> = {}): JobRecord {
  const recipe = createRecipeForPreset('overseas_dub');
  recipe.aigcBadge = { enabled: true, label: 'AI 生成', position: 'top_right' };
  return makeBaseJob({
    status: 'completed',
    stage: 'done',
    anchorStrategy: 'source_edit',
    recipe,
    plan: {
      planVersion: 'v1',
      referenceDurationSec: 8,
      shotCount: 1,
      hasSplitScreen: false,
      anchorPrompt: '',
      beats: [],
      shots: [{ id: 's1', kind: 'host_talk', seconds: 8, aspect: '9:16', prompt: 'p' }],
    },
    result: {
      outputMp4Url: '/api/jobs/job-r3-p2/files/project/out/final.mp4',
      studioExportAvailable: false,
    },
    ...overrides,
  });
}

function setInputValue(el: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  setter.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

function setSelectValue(el: HTMLSelectElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!;
  setter.call(el, value);
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

function findButton(container: HTMLElement, text: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll('button')).find((btn) =>
    btn.textContent?.includes(text),
  );
}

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
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Round 3 WEB-P2 & WEB-OPT fixes', () => {
  it('WEB-P2-01: disables clone preview button with reason title while savingRecipe or switchingMode is pending', async () => {
    let resolveSave!: (value: { job: JobRecord }) => void;
    const pendingSave = new Promise<{ job: JobRecord }>((resolve) => {
      resolveSave = resolve;
    });
    vi.spyOn(api, 'updateJob').mockReturnValue(pendingSave);

    const job = makeBaseJob({
      assets: [
        {
          id: 'aud-1',
          jobId: 'job-r3-p2',
          role: 'ref_audio',
          filename: 'voice.wav',
          relPath: 'inputs/ref_audio.wav',
          url: '/api/jobs/job-r3-p2/files/inputs/ref_audio.wav',
          mime: 'audio/wav',
          sizeBytes: 1234,
          createdAt: '2027-01-01T00:00:00.000Z',
        },
      ],
    });

    await act(async () => {
      root.render(
        createElement(
          ConfirmDialogProvider,
          null,
          createElement(Step1Inputs, {
            job,
            models: EMPTY_MODELS,
            onJobUpdated: vi.fn(),
            onError: vi.fn(),
          }),
        ),
      );
    });

    const previewInput = container.querySelector<HTMLInputElement>('#step1-clone-preview-text')!;
    await act(async () => {
      setInputValue(previewInput, '你好，这是测试试听文案');
    });

    const cloneBtn = findButton(container, '试听克隆效果')!;
    expect(cloneBtn.disabled).toBe(false);

    // Trigger savingRecipe via AIGC badge toggle
    const badgeCheckbox = container.querySelector<HTMLInputElement>('input[name="aigcBadgeEnabled"]')!;
    await act(async () => {
      badgeCheckbox.click();
    });
    expect(cloneBtn.disabled).toBe(true);
    expect(cloneBtn.title).toContain('保存配方');

    await act(async () => {
      resolveSave({ job });
    });
    expect(cloneBtn.disabled).toBe(false);

    // Trigger switchingMode via mode radio button
    let resolveSwitch!: (value: { job: JobRecord }) => void;
    vi.spyOn(api, 'updateJob').mockReturnValue(
      new Promise<{ job: JobRecord }>((resolve) => {
        resolveSwitch = resolve;
      }),
    );
    const portraitRadio = container.querySelector<HTMLInputElement>('#step1-portrait')!;
    await act(async () => {
      portraitRadio.click();
    });
    expect(cloneBtn.disabled).toBe(true);
    expect(cloneBtn.title).toContain('切换模式');

    await act(async () => {
      resolveSwitch({ job: { ...job, anchorStrategy: 'source_edit' } });
    });
  });

  it('WEB-P2-02: preserves DirectorStart video model selection across trim updates while resetting vision consent', async () => {
    const job = makeBaseJob({
      anchorStrategy: 'source_edit',
      trimStartSec: 0,
      trimEndSec: 12,
      refVideoDurationSec: 20,
      assets: [
        {
          id: 'vid-asset-1',
          jobId: 'job-r3-p2',
          role: 'ref_video',
          filename: 'ref.mp4',
          relPath: 'inputs/ref.mp4',
          url: '/api/jobs/job-r3-p2/files/inputs/ref.mp4',
          mime: 'video/mp4',
          sizeBytes: 2048,
          createdAt: '2027-01-01T00:00:00.000Z',
        },
        {
          id: 'img-asset-1',
          jobId: 'job-r3-p2',
          role: 'person_image',
          filename: 'face.png',
          relPath: 'inputs/person.png',
          url: '/api/jobs/job-r3-p2/files/inputs/person.png',
          mime: 'image/png',
          sizeBytes: 1024,
          createdAt: '2027-01-01T00:00:00.000Z',
        },
      ],
    });

    await act(async () => {
      root.render(
        createElement(
          ConfirmDialogProvider,
          null,
          createElement(Step1Inputs, {
            directorDefault: true,
            job,
            models: DIRECTOR_MODELS,
            onJobUpdated: vi.fn(),
            onError: vi.fn(),
          }),
        ),
      );
    });

    const videoSelect = container.querySelector<HTMLSelectElement>('#director-video')!;
    const visionCheckbox = container.querySelector<HTMLInputElement>('#director-vision')!;
    await act(async () => {
      setSelectValue(videoSelect, 'vid-2');
      visionCheckbox.click();
    });
    expect(videoSelect.value).toBe('vid-2');
    expect(visionCheckbox.checked).toBe(true);

    // Re-render with updated trim bounds
    await act(async () => {
      root.render(
        createElement(
          ConfirmDialogProvider,
          null,
          createElement(Step1Inputs, {
            directorDefault: true,
            job: { ...job, trimEndSec: 10 },
            models: DIRECTOR_MODELS,
            onJobUpdated: vi.fn(),
            onError: vi.fn(),
          }),
        ),
      );
    });

    expect(container.querySelector<HTMLSelectElement>('#director-video')?.value).toBe('vid-2');
    expect(container.querySelector<HTMLInputElement>('#director-vision')?.checked).toBe(false);
  });

  it('WEB-P2-03: disables draft export button when draftTargets reports !app.usable and sets title', async () => {
    vi.spyOn(api, 'getDraftTargets').mockResolvedValue({
      applications: [
        {
          target: 'jianying',
          label: '剪映',
          supported: true,
          usable: false,
          running: false,
          error: '未检测到剪映草稿目录',
        },
        {
          target: 'capcut',
          label: 'CapCut',
          supported: true,
          usable: true,
          running: false,
          root: '/Users/test/CapCut',
        },
      ],
    });
    const exportSpy = vi.spyOn(api, 'exportNativeDraft');

    await act(async () => {
      root.render(
        createElement(
          ConfirmDialogProvider,
          null,
          createElement(Step4Deliver, {
            job: makeOutputJob(),
            onError: vi.fn(),
          }),
        ),
      );
    });

    await act(async () => {
      findButton(container, '检测本机草稿箱')?.click();
    });

    const jianyingBtn = findButton(container, '导出至剪映草稿')!;
    const capcutBtn = findButton(container, '导出至 CapCut 草稿')!;
    expect(jianyingBtn.disabled).toBe(true);
    expect(jianyingBtn.title).toContain('未检测到剪映草稿目录');
    expect(capcutBtn.disabled).toBe(false);

    await act(async () => {
      jianyingBtn.click();
    });
    expect(exportSpy).not.toHaveBeenCalled();
  });

  it('WEB-P2-04: shows warning when post-processing was not reapplied and exposes skipPostProcessing for manual sync', async () => {
    const job = makeOutputJob();
    const syncSpy = vi.spyOn(api, 'syncStudioExport').mockResolvedValue({
      job,
      reapplyPostProcessing: true,
      postProcessingReapplied: false,
    });

    await act(async () => {
      root.render(
        createElement(
          ConfirmDialogProvider,
          null,
          createElement(Step4Deliver, {
            job,
            studioSessionActive: true,
            onError: vi.fn(),
          }),
        ),
      );
    });

    // Manual sync checkbox is visible even without studioExportReady banner
    const checkboxes = Array.from(container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'));
    expect(checkboxes).toHaveLength(1);

    // 1. Unchecked -> reapplyPostProcessing true, server returns false -> warning alert
    await act(async () => {
      findButton(container, '同步 Studio 最新导出为成片')?.click();
    });
    expect(syncSpy).toHaveBeenCalledWith(job.id, { reapplyPostProcessing: true });
    const warnBanner = container.querySelector('.wb-alert-warn');
    expect(warnBanner?.textContent).toContain('未能自动重放后处理');
    expect(warnBanner?.textContent).toContain('AIGC 角标');

    // 2. Checked -> sends reapplyPostProcessing false and shows normal notice
    syncSpy.mockResolvedValueOnce({
      job,
      reapplyPostProcessing: false,
      postProcessingReapplied: false,
    });
    await act(async () => {
      checkboxes[0]!.click();
    });
    await act(async () => {
      findButton(container, '同步 Studio 最新导出为成片')?.click();
    });
    expect(syncSpy).toHaveBeenLastCalledWith(job.id, { reapplyPostProcessing: false });
    expect(container.querySelector('.wb-badge-ok')?.textContent).toContain('已同步 Studio 最新导出');
  });

  it('WEB-P2-05: keeps string draft for hook endSec so clearing does not jump to 1 and clamps on blur/Enter', async () => {
    await act(async () => {
      root.render(
        createElement(JobRelayBar, {
          jobId: 'job-r3-p2',
          onDerivedJob: vi.fn(),
          onError: vi.fn(),
        }),
      );
    });

    await act(async () => {
      findButton(container, '前 3s 钩子裂变')?.click();
    });

    const input = container.querySelector<HTMLInputElement>('input[name="hookEndSec"]')!;
    expect(input.value).toBe('3');

    await act(async () => {
      setInputValue(input, '');
    });
    expect(input.value).toBe('');

    await act(async () => {
      setInputValue(input, '4.5');
    });
    expect(input.value).toBe('4.5');

    await act(async () => {
      input.focus();
      input.blur();
    });
    expect(input.value).toBe('4.5');
    expect(container.textContent).toContain('前 4.5s 钩子批量 A/B 裂变');

    await act(async () => {
      input.focus();
      setInputValue(input, '99');
    });
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(input.value).toBe('6');
    expect(container.textContent).toContain('前 6.0s 钩子批量 A/B 裂变');

    await act(async () => {
      input.focus();
      setInputValue(input, '0.2');
    });
    await act(async () => {
      input.blur();
    });
    expect(input.value).toBe('1');
    expect(container.textContent).toContain('前 1.0s 钩子批量 A/B 裂变');
  });

  it('WEB-OPT-02: gates consent record deletion with danger confirmDialog', async () => {
    const manifest = {
      version: 1 as const,
      jobId: 'job-r3-p2',
      updatedAt: '2027-01-01T00:00:00.000Z',
      biometricDataStored: false as const,
      entries: [
        {
          id: 'c-1',
          subjectKind: 'portrait' as const,
          subjectLabel: '达人甲',
          assetIds: [],
          declarationAccepted: true as const,
          declarationText: '已获授权',
          confirmedBy: '运营小王',
          confirmedAt: '2027-01-01T00:00:00.000Z',
        },
      ],
    };
    vi.spyOn(api, 'getConsentManifest').mockResolvedValue({ manifest, path: 'consent-manifest.json' });
    const saveSpy = vi.spyOn(api, 'saveConsentManifest').mockResolvedValue({
      manifest: { ...manifest, entries: [] },
      path: 'consent-manifest.json',
    });

    await act(async () => {
      root.render(
        createElement(
          ConfirmDialogProvider,
          null,
          createElement(ConsentManifestCard, { job: makeBaseJob(), onError: vi.fn() }),
        ),
      );
    });

    await act(async () => {
      findButton(container, '读取 / 管理授权清单')?.click();
    });

    await act(async () => {
      findButton(container, '移除')?.click();
    });
    let dialog = container.querySelector<HTMLDialogElement>('dialog[open]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain('达人甲');
    expect(dialog?.querySelector('.wb-btn-danger')?.textContent).toContain('确认移除');

    // Cancel leaves entry intact
    await act(async () => {
      findButton(dialog!, '取消')?.click();
    });
    expect(saveSpy).not.toHaveBeenCalled();

    // Confirm removes entry
    await act(async () => {
      findButton(container, '移除')?.click();
    });
    dialog = container.querySelector<HTMLDialogElement>('dialog[open]');
    await act(async () => {
      dialog?.querySelector<HTMLButtonElement>('.wb-btn-danger')?.click();
    });
    expect(saveSpy).toHaveBeenCalledWith('job-r3-p2', []);
  });

  it('WEB-OPT-03: allows re-sending cancel and shows troubleshooting hint after 15s timeout', async () => {
    vi.useFakeTimers();
    const runningJob = makeBaseJob({ status: 'analyzing', stage: 'describe' });
    const cancelSpy = vi.spyOn(api, 'cancelJob').mockResolvedValue({ ok: true });
    vi.spyOn(api, 'getJob').mockResolvedValue({ job: runningJob, events: [] });

    await act(async () => {
      root.render(
        createElement(
          ConfirmDialogProvider,
          null,
          createElement(Step3Progress, {
            job: runningJob,
            onJobUpdated: vi.fn(),
            onError: vi.fn(),
          }),
        ),
      );
    });

    await act(async () => {
      findButton(container, '取消当前任务')?.click();
    });
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    const pendingBtn = findButton(container, '正在中止子进程...')!;
    expect(pendingBtn.disabled).toBe(true);

    await act(async () => {
      vi.advanceTimersByTime(15_000);
    });
    const retryBtn = findButton(container, '重新发送取消请求')!;
    expect(retryBtn.disabled).toBe(false);
    expect(container.textContent).toContain('超过 15 秒');

    await act(async () => {
      retryBtn.click();
    });
    expect(cancelSpy).toHaveBeenCalledTimes(2);
  });

  it('WEB-OPT-04: rejects unsafe asset URLs on Step4Deliver download anchors', async () => {
    expect(isSafeAssetUrl('/api/jobs/1/files/final.mp4')).toBe(true);
    expect(isSafeAssetUrl('/api/jobs/1/files/final.mp4?download=1')).toBe(true);
    expect(isSafeAssetUrl('https://cdn.example.com/final.mp4')).toBe(true);
    expect(isSafeAssetUrl('http://127.0.0.1:4173/final.mp4')).toBe(true);
    expect(isSafeAssetUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeAssetUrl('data:text/html,<script>alert(1)</script>')).toBe(false);
    expect(isSafeAssetUrl('//evil.example/api/final.mp4')).toBe(false);
    expect(isSafeAssetUrl('/other/path.mp4')).toBe(false);
    expect(isSafeAssetUrl('/api/bad\nline')).toBe(false);
    expect(isSafeAssetUrl('')).toBe(false);

    const job = makeOutputJob({
      result: {
        outputMp4Url: 'javascript:alert(1)',
        renderedVoiceMode: 'clone_narration',
        clonedWavUrl: 'data:text/html,<script>alert(1)</script>',
        previewWavUrl: 'javascript:void(0)',
      },
    });

    await act(async () => {
      root.render(
        createElement(
          ConfirmDialogProvider,
          null,
          createElement(Step4Deliver, { job, onError: vi.fn() }),
        ),
      );
    });

    expect(container.querySelectorAll('a[href]')).toHaveLength(0);
    expect(findButton(container, '下载成片 MP4')?.disabled).toBe(true);
  });

  it('WEB-OPT-05: skips setMeasuredMedia in SafeAreaFrame ResizeObserver when dimensions are unchanged', async () => {
    let roCallback: ResizeObserverCallback | null = null;
    class FakeResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        roCallback = cb;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);

    const resolveSpy = vi.spyOn(safeArea, 'resolveSafeArea');
    let videoWidth = 1080;
    let videoHeight = 1920;

    await act(async () => {
      root.render(
        createElement(
          SafeAreaFrame,
          {
            preset: 'douyin',
            canvas: { width: 720, height: 1280 },
            children: createElement('video', {
              ref: (el: HTMLVideoElement | null) => {
                if (!el) return;
                Object.defineProperty(el, 'videoWidth', { configurable: true, get: () => videoWidth });
                Object.defineProperty(el, 'videoHeight', { configurable: true, get: () => videoHeight });
              },
            }),
          },
        ),
      );
    });

    const callsAfterMount = resolveSpy.mock.calls.length;
    expect(callsAfterMount).toBeGreaterThanOrEqual(1);

    // Trigger ResizeObserver with identical dimensions: setMeasuredMedia bails out, zero re-renders
    await act(async () => {
      roCallback?.([], {} as ResizeObserver);
      roCallback?.([], {} as ResizeObserver);
    });
    expect(resolveSpy.mock.calls.length).toBe(callsAfterMount);

    // Changing video dimensions SHOULD trigger a re-render with updated canvas
    videoWidth = 1920;
    videoHeight = 1080;
    await act(async () => {
      roCallback?.([], {} as ResizeObserver);
    });
    expect(resolveSpy.mock.calls.length).toBeGreaterThan(callsAfterMount);
    expect(resolveSpy.mock.calls.at(-1)?.[0]).toEqual({ width: 1920, height: 1080 });
  });
});
