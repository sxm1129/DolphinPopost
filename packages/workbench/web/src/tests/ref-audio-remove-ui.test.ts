// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GroupedModels, JobRecord } from '../../../shared/types.ts';
import { api } from '../api.ts';
import { ConfirmDialogProvider } from '../components/ConfirmDialog.tsx';
import { Step1Inputs } from '../components/Step1Inputs.tsx';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const EMPTY_MODELS: GroupedModels = {
  llm: [],
  image: [],
  video: [],
  tts: [],
  all: [],
};

let container: HTMLDivElement;
let root: Root;

function makeJob(overrides: Partial<JobRecord> = {}): JobRecord {
  return {
    id: 'j-audio-1',
    title: 'audio test',
    status: 'draft',
    stage: 'upload',
    autoRun: false,
    topic: '',
    trimStartSec: 0,
    trimEndSec: 10,
    refVideoDurationSec: 10,
    anchorStrategy: 'faithful_bg',
    editTarget: 'person',
    voiceMode: 'clone_narration',
    refAudioText: '旧的参考干声原话',
    models: { llm: '', image: '', video: '', videoResolution: '720P', tts: '' },
    plan: null,
    estimate: null,
    result: null,
    errorMessage: null,
    workDir: '/tmp/j-audio-1',
    createdAt: '',
    updatedAt: 'rev-1',
    assets: [
      {
        id: 'asset-ref-audio-1',
        jobId: 'j-audio-1',
        role: 'ref_audio',
        filename: 'speaker.wav',
        relPath: 'inputs/ref_audio.wav',
        url: '/api/jobs/j-audio-1/files/inputs/ref_audio.wav',
        mime: 'audio/wav',
        sizeBytes: 1024,
        createdAt: '2027-01-01T00:00:00Z',
      },
    ],
    ...overrides,
  };
}

function renderStep1(
  job: JobRecord,
  handlers: { onJobUpdated?: (job: JobRecord) => void; onError?: (msg: string) => void } = {},
) {
  act(() => {
    root.render(
      createElement(
        ConfirmDialogProvider,
        null,
        createElement(Step1Inputs, {
          job,
          models: EMPTY_MODELS,
          onJobUpdated: handlers.onJobUpdated ?? vi.fn(),
          onError: handlers.onError ?? vi.fn(),
        }),
      ),
    );
  });
}

function getRemoveButton(): HTMLButtonElement | null {
  return container.querySelector<HTMLButtonElement>('button[aria-label="移除参考声音"]');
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

describe('Step1Inputs ref_audio remove button', () => {
  it('hides the button when ref_audio is missing or when job is locked', () => {
    renderStep1(makeJob({ assets: [] }));
    expect(getRemoveButton()).toBeNull();

    for (const status of ['queued', 'analyzing', 'generating', 'rendering'] as const) {
      renderStep1(makeJob({ status }));
      expect(getRemoveButton()).toBeNull();
    }
  });

  it('calls api.deleteAsset and updates job state when clicked', async () => {
    const job = makeJob();
    const updatedJob = makeJob({ assets: [], refAudioText: '', updatedAt: 'rev-2' });
    const onJobUpdated = vi.fn();
    const onError = vi.fn();
    let resolveDelete!: (val: { job: JobRecord }) => void;
    const deleteSpy = vi.spyOn(api, 'deleteAsset').mockReturnValue(
      new Promise<{ job: JobRecord }>((resolve) => {
        resolveDelete = resolve;
      }),
    );

    renderStep1(job, { onJobUpdated, onError });
    const btn = getRemoveButton();
    expect(btn).not.toBeNull();
    expect(btn?.textContent).toBe('移除参考声音');

    await act(async () => {
      btn!.click();
    });

    expect(deleteSpy).toHaveBeenCalledTimes(1);
    expect(deleteSpy).toHaveBeenCalledWith('j-audio-1', 'asset-ref-audio-1');
    // Hidden while delete request is in flight (busy)
    expect(getRemoveButton()).toBeNull();

    await act(async () => {
      resolveDelete({ job: updatedJob });
      await Promise.resolve();
    });

    expect(onJobUpdated).toHaveBeenCalledTimes(1);
    expect(onJobUpdated).toHaveBeenCalledWith(updatedJob);
    expect(onError).toHaveBeenLastCalledWith('');
  });

  it('reports errors via onError without calling onJobUpdated when deleteAsset fails', async () => {
    const job = makeJob();
    const onJobUpdated = vi.fn();
    const onError = vi.fn();
    vi.spyOn(api, 'deleteAsset').mockRejectedValue(new Error('删除参考声音失败'));

    renderStep1(job, { onJobUpdated, onError });
    const btn = getRemoveButton();
    expect(btn).not.toBeNull();

    await act(async () => {
      btn!.click();
    });

    expect(onJobUpdated).not.toHaveBeenCalled();
    expect(onError).toHaveBeenLastCalledWith('删除参考声音失败');
    // Button reappears after failure so the user can retry
    expect(getRemoveButton()).not.toBeNull();
  });

  it('ignores stale delete completion after switching jobs mid-delete', async () => {
    const jobA = makeJob({ id: 'j-audio-a' });
    const jobB = makeJob({
      id: 'j-audio-b',
      assets: [
        {
          id: 'asset-ref-audio-b',
          jobId: 'j-audio-b',
          role: 'ref_audio',
          filename: 'speaker-b.wav',
          relPath: 'inputs/ref_audio.wav',
          url: '/api/jobs/j-audio-b/files/inputs/ref_audio.wav',
          mime: 'audio/wav',
          sizeBytes: 2048,
          createdAt: '2027-01-01T00:00:01Z',
        },
      ],
    });
    const onJobUpdated = vi.fn();
    const onError = vi.fn();
    let resolveDelete!: (val: { job: JobRecord }) => void;
    vi.spyOn(api, 'deleteAsset').mockReturnValue(
      new Promise<{ job: JobRecord }>((resolve) => {
        resolveDelete = resolve;
      }),
    );

    renderStep1(jobA, { onJobUpdated, onError });
    await act(async () => {
      getRemoveButton()!.click();
    });

    // Switch to Job B before Job A's delete resolves
    renderStep1(jobB, { onJobUpdated, onError });
    await act(async () => {
      resolveDelete({ job: makeJob({ id: 'j-audio-a', assets: [], refAudioText: '' }) });
      await Promise.resolve();
    });

    expect(onJobUpdated).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalledWith(expect.stringMatching(/失败|错误/));
    expect(getRemoveButton()).not.toBeNull();
  });

  it('confirms before removing ref_audio on a completed job with deliverables', async () => {
    const completedJob = makeJob({
      status: 'completed',
      result: { outputMp4Url: '/api/jobs/j-audio-1/files/project/out/final.mp4' },
    });
    const deleteSpy = vi.spyOn(api, 'deleteAsset').mockResolvedValue({
      job: makeJob({ status: 'draft', assets: [], refAudioText: '' }),
    });
    const onJobUpdated = vi.fn();

    renderStep1(completedJob, { onJobUpdated });
    await act(async () => {
      getRemoveButton()!.click();
    });
    const dialog = container.querySelector('dialog');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain('移除参考声音确认');

    const cancelBtn = Array.from(dialog!.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('取消'),
    );
    expect(cancelBtn).toBeDefined();
    await act(async () => {
      cancelBtn!.click();
      await Promise.resolve();
    });
    expect(deleteSpy).not.toHaveBeenCalled();

    await act(async () => {
      getRemoveButton()!.click();
    });
    const confirmBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>('dialog button'),
    ).find((b) => b.textContent?.includes('确认移除'));
    expect(confirmBtn).toBeDefined();
    await act(async () => {
      confirmBtn!.click();
      await Promise.resolve();
    });
    expect(deleteSpy).toHaveBeenCalledTimes(1);
    expect(onJobUpdated).toHaveBeenCalledTimes(1);
  });
});
