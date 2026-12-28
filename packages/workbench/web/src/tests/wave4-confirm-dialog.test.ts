// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { JobRecord } from '../../../shared/types.ts';
import { EMPTY_MODELS, FALLBACK_CONFIG } from '../api.ts';
import { ConfirmDialogProvider } from '../components/ConfirmDialog.tsx';
import { Step1Inputs } from '../components/Step1Inputs.tsx';
import { Step2ReviewPlan } from '../components/Step2ReviewPlan.tsx';
import { Step3Progress } from '../components/Step3Progress.tsx';
import { Step4Deliver } from '../components/Step4Deliver.tsx';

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
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function makeJob(overrides: Partial<JobRecord> = {}): JobRecord {
  const now = '2026-12-25T10:00:00Z';
  return {
    id: 'job-cd',
    title: 'ConfirmDialog 集成测试',
    status: 'completed',
    stage: 'done',
    autoRun: false,
    topic: '',
    trimStartSec: 0,
    trimEndSec: 10,
    refVideoDurationSec: 12,
    anchorStrategy: 'faithful_bg',
    voiceMode: 'native_host',
    refAudioText: '',
    models: { llm: 'llm-1', image: 'img-1', video: 'vid-1', videoResolution: '480P', tts: '' },
    plan: {
      referenceDurationSec: 10,
      shotCount: 1,
      anchorPrompt: 'hero frame',
      hasSplitScreen: false,
      beats: [],
      shots: [{ id: 's1', kind: 'host_talk', seconds: 10, aspect: '9:16', prompt: 'p1' }],
    },
    estimate: null,
    assets: [
      { id: 'v1', jobId: 'job-cd', role: 'ref_video', filename: 'r.mp4', relPath: 'inputs/r.mp4', mime: 'video/mp4', sizeBytes: 10, url: '/r.mp4', createdAt: now },
      { id: 'p1', jobId: 'job-cd', role: 'person_image', filename: 'p.png', relPath: 'inputs/p.png', mime: 'image/png', sizeBytes: 10, url: '/p.png', createdAt: now },
    ],
    result: {
      outputMp4Url: '/out.mp4',
      refClipMp4Url: '/clip.mp4',
      quality: {
        status: 'needs_review',
        checkedAt: now,
        reasons: ['请核对'],
        canApprove: true,
        artifactHash: 'h-cd',
        issues: [],
      },
    },
    errorMessage: null,
    workDir: '',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function btn(text: string, rootEl: ParentNode = container) {
  return Array.from(rootEl.querySelectorAll<HTMLButtonElement>('button')).find((b) => b.textContent?.includes(text));
}

it('Step1Inputs uses ConfirmDialog instead of window.confirm when switching edit mode with existing plan', async () => {
  const confirmSpy = vi.spyOn(window, 'confirm');
  const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ job: makeJob({ anchorStrategy: 'source_edit' }) }));
  vi.stubGlobal('fetch', fetchMock);
  act(() => root.render(createElement(
    ConfirmDialogProvider,
    null,
    createElement(Step1Inputs, {
      job: makeJob(),
      config: FALLBACK_CONFIG,
      models: EMPTY_MODELS,
      onJobUpdated: vi.fn(),
      onError: vi.fn(),
    }),
  )));
  await act(async () => container.querySelector<HTMLInputElement>('#step1-source-edit')!.click());
  expect(confirmSpy).not.toHaveBeenCalled();
  const dlg = container.querySelector('dialog.wb-confirm-dialog')!;
  expect(dlg).not.toBeNull();
  expect(dlg.textContent).toContain('切换原视频编辑模式');
  await act(async () => btn('取消', dlg)!.click());
  expect(fetchMock).not.toHaveBeenCalled();
  await act(async () => container.querySelector<HTMLInputElement>('#step1-source-edit')!.click());
  await act(async () => btn('确认切换', container.querySelector('dialog.wb-confirm-dialog')!)!.click());
  const patchCall = fetchMock.mock.calls.find(([u, init]) => String(u).endsWith('/api/jobs/job-cd') && init?.method === 'PATCH');
  expect(patchCall).toBeDefined();
  expect(JSON.parse(String(patchCall?.[1]?.body))).toMatchObject({ anchorStrategy: 'source_edit' });
});

it('Step1Inputs drops duplicate startAnalyze clicks while ConfirmDialog is open', async () => {
  const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ job: makeJob({ status: 'queued', stage: 'describe' }) }));
  vi.stubGlobal('fetch', fetchMock);
  const readyConfig = {
    ...FALLBACK_CONFIG,
    tools: { cliBuilt: true, ffmpeg: true, asr: true, ocr: true, genAdapter: true, ttsAdapter: true },
  };
  act(() => root.render(createElement(
    ConfirmDialogProvider,
    null,
    createElement(Step1Inputs, {
      job: makeJob(),
      config: readyConfig,
      models: EMPTY_MODELS,
      onJobUpdated: vi.fn(),
      onError: vi.fn(),
    }),
  )));
  const startBtn = btn('开始本地拆解')!;
  await act(async () => {
    startBtn.click();
    startBtn.click();
  });
  await act(async () => btn('确认继续', container.querySelector('dialog.wb-confirm-dialog')!)!.click());
  // Confirm no second queued dialog remains
  expect(container.querySelector('dialog.wb-confirm-dialog')).toBeNull();
  const analyzeCalls = fetchMock.mock.calls.filter(([u]) => String(u).endsWith('/api/jobs/job-cd/analyze'));
  expect(analyzeCalls).toHaveLength(1);
});

it('Step2ReviewPlan uses ConfirmDialog for regenerate anchor, dedupes double-clicks, and blocks stale person_image', async () => {
  const confirmSpy = vi.spyOn(window, 'confirm');
  const onError = vi.fn();
  const fetchMock = vi.fn(async (_url: string) => Response.json({ job: makeJob() }));
  vi.stubGlobal('fetch', fetchMock);
  const baseJob = makeJob({ status: 'awaiting_confirm', stage: 'plan', result: null });
  const cfg = { ...FALLBACK_CONFIG, baseUrl: 'https://example.invalid', hasApiKey: true };
  act(() => root.render(createElement(
    ConfirmDialogProvider,
    null,
    createElement(Step2ReviewPlan, {
      job: baseJob,
      config: cfg,
      models: EMPTY_MODELS,
      onJobUpdated: vi.fn(),
      onError,
    }),
  )));
  const regenBtn = btn('生成定妆照')!;
  await act(async () => {
    regenBtn.click();
    regenBtn.click();
  });
  expect(confirmSpy).not.toHaveBeenCalled();
  const dlg = container.querySelector('dialog.wb-confirm-dialog')!;
  expect(dlg).not.toBeNull();
  expect(dlg.textContent).toContain('生成 1 张定妆照');
  // Replace person_image while dialog is open -> confirm must be blocked
  act(() => root.render(createElement(
    ConfirmDialogProvider,
    null,
    createElement(Step2ReviewPlan, {
      job: makeJob({
        status: 'awaiting_confirm',
        stage: 'plan',
        result: null,
        assets: [
          baseJob.assets![0]!,
          { ...baseJob.assets![1]!, id: 'p2-replaced' },
        ],
      }),
      config: cfg,
      models: EMPTY_MODELS,
      onJobUpdated: vi.fn(),
      onError,
    }),
  )));
  await act(async () => btn('确认生成', dlg)!.click());
  expect(container.querySelector('dialog.wb-confirm-dialog')).toBeNull();
  expect(fetchMock).not.toHaveBeenCalled();
  expect(onError).toHaveBeenCalledWith(expect.stringContaining('已变更'));
  // Fresh confirm after re-opening proceeds
  await act(async () => btn('生成定妆照')!.click());
  await act(async () => btn('确认生成', container.querySelector('dialog.wb-confirm-dialog')!)!.click());
  expect(fetchMock.mock.calls.filter(([u]) => String(u).includes('/anchor/regenerate'))).toHaveLength(1);
});

it('Step2ReviewPlan beforeLeave returns true instead of false when unmounted mid-dialog', async () => {
  const fetchMock = vi.fn(async (_url: string) => Response.json({ job: makeJob() }));
  vi.stubGlobal('fetch', fetchMock);
  let beforeLeave: (() => Promise<boolean | 'busy'>) | null = null;
  const cfg = { ...FALLBACK_CONFIG, baseUrl: 'https://example.invalid', hasApiKey: true };
  const basePlanJob = makeJob({ status: 'awaiting_confirm', stage: 'plan', result: null });
  act(() => root.render(createElement(
    ConfirmDialogProvider,
    null,
    createElement(Step2ReviewPlan, {
      job: basePlanJob,
      config: cfg,
      models: EMPTY_MODELS,
      onJobUpdated: vi.fn(),
      onError: vi.fn(),
      registerBeforeLeave: (fn) => { beforeLeave = fn; },
    }),
  )));
  // Select raw_original while no anchor exists -> marks anchorStrategyDirty without confirming boundary
  await act(async () => {
    const sel = container.querySelector<HTMLSelectElement>('#step2-anchor-strategy')!;
    sel.value = 'raw_original';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  });
  expect(container.querySelector('dialog.wb-confirm-dialog')).toBeNull();
  // SSE delivers an anchor image before save -> savePlanInternal must confirm crossing raw_original
  act(() => root.render(createElement(
    ConfirmDialogProvider,
    null,
    createElement(Step2ReviewPlan, {
      job: makeJob({
        ...basePlanJob,
        assets: [
          ...basePlanJob.assets!,
          {
            id: 'a1',
            jobId: 'job-cd',
            role: 'anchor_image',
            filename: 'host-anchor.png',
            relPath: 'project/host-anchor.png',
            mime: 'image/png',
            sizeBytes: 10,
            url: '/anchor.png',
            createdAt: '2026-12-25T10:00:00Z',
          },
        ],
      }),
      config: cfg,
      models: EMPTY_MODELS,
      onJobUpdated: vi.fn(),
      onError: vi.fn(),
      registerBeforeLeave: (fn) => { beforeLeave = fn; },
    }),
  )));
  expect(beforeLeave).not.toBeNull();
  let leavePromise: Promise<boolean | 'busy'>;
  await act(async () => {
    leavePromise = beforeLeave!();
    await Promise.resolve();
    await Promise.resolve();
  });
  const dlg = container.querySelector('dialog.wb-confirm-dialog')!;
  expect(dlg).not.toBeNull();
  // Simulate SSE auto-jump unmounting Step2ReviewPlan while confirm dialog stays open at App root
  act(() => root.render(createElement(ConfirmDialogProvider, null, null)));
  let leaveResult: boolean | 'busy' | undefined;
  await act(async () => {
    btn('取消', dlg)!.click();
    leaveResult = await leavePromise!;
  });
  expect(leaveResult).toBe(true);
  expect(fetchMock).not.toHaveBeenCalled();
});

it('Step3Progress uses ConfirmDialog before cancelling a paid generating job', async () => {
  const confirmSpy = vi.spyOn(window, 'confirm');
  const fetchMock = vi.fn(async (url: string) => Response.json(url.endsWith('/cancel') ? { ok: true } : { job: makeJob({ status: 'cancelled' }) }));
  vi.stubGlobal('fetch', fetchMock);
  act(() => root.render(createElement(
    ConfirmDialogProvider,
    null,
    createElement(Step3Progress, {
      job: makeJob({ status: 'generating', stage: 'video_gen' }),
      onJobUpdated: vi.fn(),
      onError: vi.fn(),
    }),
  )));
  await act(async () => btn('取消')!.click());
  expect(confirmSpy).not.toHaveBeenCalled();
  const dlg = container.querySelector('dialog.wb-confirm-dialog')!;
  expect(dlg.textContent).toContain('继续计费');
  await act(async () => btn('继续等待', dlg)!.click());
  expect(fetchMock).not.toHaveBeenCalled();
  await act(async () => btn('取消')!.click());
  await act(async () => btn('确认取消任务', container.querySelector('dialog.wb-confirm-dialog')!)!.click());
  expect(fetchMock.mock.calls.some(([u]) => String(u).endsWith('/cancel'))).toBe(true);
});

it('Step3Progress dedupes reanalyze double-clicks and blocks stale failed->draft confirmation', async () => {
  const fetchMock = vi.fn(async (_url: string) => Response.json({ job: makeJob({ status: 'queued', stage: 'describe' }) }));
  vi.stubGlobal('fetch', fetchMock);
  act(() => root.render(createElement(
    ConfirmDialogProvider,
    null,
    createElement(Step3Progress, {
      job: makeJob({ status: 'failed', stage: 'video_gen' }),
      onJobUpdated: vi.fn(),
      onError: vi.fn(),
    }),
  )));
  const reBtn = btn('重新拆解规划')!;
  await act(async () => {
    reBtn.click();
    reBtn.click();
  });
  const dlg = container.querySelector('dialog.wb-confirm-dialog')!;
  expect(dlg).not.toBeNull();
  // Status transitions failed -> draft mid-dialog: confirm must be blocked
  act(() => root.render(createElement(
    ConfirmDialogProvider,
    null,
    createElement(Step3Progress, {
      job: makeJob({ status: 'draft', stage: 'plan' }),
      onJobUpdated: vi.fn(),
      onError: vi.fn(),
    }),
  )));
  await act(async () => btn('确认重新拆解', dlg)!.click());
  expect(container.querySelector('dialog.wb-confirm-dialog')).toBeNull();
  expect(fetchMock).not.toHaveBeenCalled();
  // Back to failed -> single confirm calls /analyze once
  act(() => root.render(createElement(
    ConfirmDialogProvider,
    null,
    createElement(Step3Progress, {
      job: makeJob({ status: 'failed', stage: 'video_gen' }),
      onJobUpdated: vi.fn(),
      onError: vi.fn(),
    }),
  )));
  await act(async () => btn('重新拆解规划')!.click());
  await act(async () => btn('确认重新拆解', container.querySelector('dialog.wb-confirm-dialog')!)!.click());
  expect(fetchMock.mock.calls.filter(([u]) => String(u).endsWith('/api/jobs/job-cd/analyze'))).toHaveLength(1);
});

it('Step4Deliver uses ConfirmDialog for manual approval and closing Studio session', async () => {
  const confirmSpy = vi.spyOn(window, 'confirm');
  const onError = vi.fn();
  const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ job: makeJob() }));
  vi.stubGlobal('fetch', fetchMock);
  const initialJob = makeJob();
  act(() => root.render(createElement(
    ConfirmDialogProvider,
    null,
    createElement(Step4Deliver, { job: initialJob, studioSessionActive: true, onError }),
  )));
  // Cancel manual approval
  await act(async () => btn('人工验收通过')!.click());
  expect(confirmSpy).not.toHaveBeenCalled();
  const dlg = container.querySelector('dialog.wb-confirm-dialog')!;
  expect(dlg.textContent).toContain('人工验收通过');
  await act(async () => btn('再看看', dlg)!.click());
  expect(fetchMock).not.toHaveBeenCalled();

  // Stale artifactHash blocks approval and notifies user
  await act(async () => btn('人工验收通过')!.click());
  const staleDlg = container.querySelector('dialog.wb-confirm-dialog')!;
  act(() => root.render(createElement(
    ConfirmDialogProvider,
    null,
    createElement(Step4Deliver, {
      job: makeJob({
        result: {
          ...initialJob.result,
          quality: { ...initialJob.result!.quality!, artifactHash: 'h-stale-changed' },
        },
      }),
      studioSessionActive: true,
      onError,
    }),
  )));
  await act(async () => btn('确认验收通过', staleDlg)!.click());
  expect(fetchMock).not.toHaveBeenCalled();
  expect(onError).toHaveBeenCalledWith(expect.stringContaining('质检结果已变更'));

  // Fresh artifactHash sends POST /quality/approve
  await act(async () => btn('人工验收通过')!.click());
  await act(async () => btn('确认验收通过', container.querySelector('dialog.wb-confirm-dialog')!)!.click());
  expect(fetchMock.mock.calls.some(([u, init]) => String(u).endsWith('/api/jobs/job-cd/quality/approve') && init?.method === 'POST')).toBe(true);

  // Close Studio session: double-click deduped, cancel prevents DELETE, confirm sends DELETE once
  fetchMock.mockClear();
  const closeBtn = btn('关闭 Studio 会话')!;
  await act(async () => {
    closeBtn.click();
    closeBtn.click();
  });
  await act(async () => btn('继续使用', container.querySelector('dialog.wb-confirm-dialog')!)!.click());
  expect(container.querySelector('dialog.wb-confirm-dialog')).toBeNull();
  expect(fetchMock).not.toHaveBeenCalled();
  await act(async () => btn('关闭 Studio 会话')!.click());
  await act(async () => btn('确认关闭', container.querySelector('dialog.wb-confirm-dialog')!)!.click());
  expect(fetchMock.mock.calls.filter(([u, init]) => String(u).endsWith('/api/jobs/job-cd/studio') && init?.method === 'DELETE')).toHaveLength(1);
});

it('Step2ReviewPlan savePlanInternal aborts when SSE replaces plan while confirm dialog is open', async () => {
  const onError = vi.fn();
  const fetchMock = vi.fn(async (_url: string) => Response.json({ job: makeJob() }));
  vi.stubGlobal('fetch', fetchMock);
  let beforeLeave: (() => Promise<boolean | 'busy'>) | null = null;
  const cfg = { ...FALLBACK_CONFIG, baseUrl: 'https://example.invalid', hasApiKey: true };
  const basePlanJob = makeJob({ status: 'awaiting_confirm', stage: 'plan', result: null });
  act(() => root.render(createElement(
    ConfirmDialogProvider,
    null,
    createElement(Step2ReviewPlan, {
      job: basePlanJob,
      config: cfg,
      models: EMPTY_MODELS,
      onJobUpdated: vi.fn(),
      onError,
      registerBeforeLeave: (fn) => { beforeLeave = fn; },
    }),
  )));
  // Mark raw_original dirty without an anchor image (no prompt yet)
  await act(async () => {
    const sel = container.querySelector<HTMLSelectElement>('#step2-anchor-strategy')!;
    sel.value = 'raw_original';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  });
  // SSE adds anchor image so savePlanInternal must confirm crossing raw_original
  const jobWithAnchor = makeJob({
    ...basePlanJob,
    assets: [
      ...basePlanJob.assets!,
      {
        id: 'a1',
        jobId: 'job-cd',
        role: 'anchor_image',
        filename: 'host-anchor.png',
        relPath: 'project/host-anchor.png',
        mime: 'image/png',
        sizeBytes: 10,
        url: '/anchor.png',
        createdAt: '2026-12-25T10:00:00Z',
      },
    ],
  });
  act(() => root.render(createElement(
    ConfirmDialogProvider,
    null,
    createElement(Step2ReviewPlan, {
      job: jobWithAnchor,
      config: cfg,
      models: EMPTY_MODELS,
      onJobUpdated: vi.fn(),
      onError,
      registerBeforeLeave: (fn) => { beforeLeave = fn; },
    }),
  )));
  let leavePromise: Promise<boolean | 'busy'>;
  await act(async () => {
    leavePromise = beforeLeave!();
    await Promise.resolve();
    await Promise.resolve();
  });
  const dlg = container.querySelector('dialog.wb-confirm-dialog')!;
  expect(dlg).not.toBeNull();
  // SSE delivers a newer plan while confirm dialog is open
  act(() => root.render(createElement(
    ConfirmDialogProvider,
    null,
    createElement(Step2ReviewPlan, {
      job: {
        ...jobWithAnchor,
        plan: { ...jobWithAnchor.plan!, anchorPrompt: 'hero frame v2', planVersion: 'v2' },
      },
      config: cfg,
      models: EMPTY_MODELS,
      onJobUpdated: vi.fn(),
      onError,
      registerBeforeLeave: (fn) => { beforeLeave = fn; },
    }),
  )));
  let leaveResult: boolean | 'busy' | undefined;
  await act(async () => {
    btn('确认切换', dlg)!.click();
    leaveResult = await leavePromise!;
  });
  expect(leaveResult).toBe(false);
  expect(fetchMock).not.toHaveBeenCalled();
  expect(onError).toHaveBeenCalledWith(expect.stringContaining('规划方案已更新'));
});

it('Step2ReviewPlan savePlanInternal reverts anchorStrategy and notifies when cancelled on stale plan', async () => {
  const onError = vi.fn();
  const fetchMock = vi.fn(async (_url: string) => Response.json({ job: makeJob() }));
  vi.stubGlobal('fetch', fetchMock);
  let beforeLeave: (() => Promise<boolean | 'busy'>) | null = null;
  const cfg = { ...FALLBACK_CONFIG, baseUrl: 'https://example.invalid', hasApiKey: true };
  const basePlanJob = makeJob({ status: 'awaiting_confirm', stage: 'plan', result: null });
  act(() => root.render(createElement(
    ConfirmDialogProvider,
    null,
    createElement(Step2ReviewPlan, {
      job: basePlanJob,
      config: cfg,
      models: EMPTY_MODELS,
      onJobUpdated: vi.fn(),
      onError,
      registerBeforeLeave: (fn) => { beforeLeave = fn; },
    }),
  )));
  await act(async () => {
    const sel = container.querySelector<HTMLSelectElement>('#step2-anchor-strategy')!;
    sel.value = 'raw_original';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const jobWithAnchor = makeJob({
    ...basePlanJob,
    assets: [
      ...basePlanJob.assets!,
      {
        id: 'a1',
        jobId: 'job-cd',
        role: 'anchor_image',
        filename: 'host-anchor.png',
        relPath: 'project/host-anchor.png',
        mime: 'image/png',
        sizeBytes: 10,
        url: '/anchor.png',
        createdAt: '2026-12-25T10:00:00Z',
      },
    ],
  });
  act(() => root.render(createElement(
    ConfirmDialogProvider,
    null,
    createElement(Step2ReviewPlan, {
      job: jobWithAnchor,
      config: cfg,
      models: EMPTY_MODELS,
      onJobUpdated: vi.fn(),
      onError,
      registerBeforeLeave: (fn) => { beforeLeave = fn; },
    }),
  )));
  let leavePromise: Promise<boolean | 'busy'>;
  await act(async () => {
    leavePromise = beforeLeave!();
    await Promise.resolve();
    await Promise.resolve();
  });
  const dlg = container.querySelector('dialog.wb-confirm-dialog')!;
  act(() => root.render(createElement(
    ConfirmDialogProvider,
    null,
    createElement(Step2ReviewPlan, {
      job: {
        ...jobWithAnchor,
        plan: { ...jobWithAnchor.plan!, anchorPrompt: 'hero frame v2', planVersion: 'v2' },
      },
      config: cfg,
      models: EMPTY_MODELS,
      onJobUpdated: vi.fn(),
      onError,
      registerBeforeLeave: (fn) => { beforeLeave = fn; },
    }),
  )));
  let leaveResult: boolean | 'busy' | undefined;
  await act(async () => {
    btn('取消', dlg)!.click();
    leaveResult = await leavePromise!;
  });
  expect(leaveResult).toBe(false);
  expect(fetchMock).not.toHaveBeenCalled();
  expect(container.querySelector<HTMLSelectElement>('#step2-anchor-strategy')?.value).toBe('faithful_bg');
  expect(onError).toHaveBeenCalledWith('已取消策略切换；规划方案已更新，请核对后重新保存');
});

it('Step3Progress handleReanalyze blocks confirmation when portraitEdit flips mid-dialog', async () => {
  const onError = vi.fn();
  const fetchMock = vi.fn(async (_url: string) => Response.json({ job: makeJob({ status: 'queued', stage: 'describe' }) }));
  vi.stubGlobal('fetch', fetchMock);
  const baseJob = makeJob({ status: 'failed', stage: 'video_gen' });
  act(() => root.render(createElement(
    ConfirmDialogProvider,
    null,
    createElement(Step3Progress, {
      job: { ...baseJob, plan: { ...baseJob.plan! } },
      onJobUpdated: vi.fn(),
      onError,
    }),
  )));
  await act(async () => btn('重新拆解规划')!.click());
  const dlg = container.querySelector('dialog.wb-confirm-dialog')!;
  expect(dlg).not.toBeNull();
  // Flip portraitEdit false -> true mid-dialog with identical warning text
  act(() => root.render(createElement(
    ConfirmDialogProvider,
    null,
    createElement(Step3Progress, {
      job: { ...baseJob, plan: { ...baseJob.plan!, portraitEdit: true } },
      onJobUpdated: vi.fn(),
      onError,
    }),
  )));
  await act(async () => btn('确认重新拆解', dlg)!.click());
  expect(fetchMock).not.toHaveBeenCalled();
  expect(onError).toHaveBeenCalledWith(expect.stringContaining('任务状态已变更'));
});

it('Step3Progress handleReanalyze blocks confirmation when director mode flips mid-dialog', async () => {
  const onError = vi.fn();
  const fetchMock = vi.fn(async (_url: string) => Response.json({ job: makeJob({ status: 'queued', stage: 'describe' }) }));
  vi.stubGlobal('fetch', fetchMock);
  const baseJob = makeJob({ status: 'failed', stage: 'video_gen' });
  act(() => root.render(createElement(
    ConfirmDialogProvider,
    null,
    createElement(Step3Progress, {
      job: { ...baseJob, plan: { ...baseJob.plan! } },
      onJobUpdated: vi.fn(),
      onError,
    }),
  )));
  await act(async () => btn('重新拆解规划')!.click());
  const dlg = container.querySelector('dialog.wb-confirm-dialog')!;
  act(() => root.render(createElement(
    ConfirmDialogProvider,
    null,
    createElement(Step3Progress, {
      job: {
        ...baseJob,
        plan: {
          ...baseJob.plan!,
          director: { mode: 'local', summary: 'dir', scenes: [] },
        },
      },
      onJobUpdated: vi.fn(),
      onError,
    }),
  )));
  await act(async () => btn('确认重新拆解', dlg)!.click());
  expect(fetchMock).not.toHaveBeenCalled();
  expect(onError).toHaveBeenCalledWith(expect.stringContaining('任务状态已变更'));
});

it('Step4Deliver resets openingStudio on close and skips stale DELETE when a new open is in flight', async () => {
  const openResolvers: Array<(res: Response) => void> = [];
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (String(url).endsWith('/studio') && init?.method === 'POST') {
      return await new Promise<Response>((resolve) => { openResolvers.push(resolve); });
    }
    return Response.json({ ok: true });
  });
  vi.stubGlobal('fetch', fetchMock);
  const renderStep4 = (active: boolean) => root.render(createElement(
    ConfirmDialogProvider,
    null,
    createElement(Step4Deliver, {
      job: makeJob(),
      studioSessionActive: active,
      onStudioSessionChange: (_id, next) => {
        renderStep4(next);
      },
      onError: vi.fn(),
    }),
  ));
  act(() => renderStep4(true));
  await act(async () => btn('内嵌打开 Studio')!.click());
  expect(btn('启动 Studio...')?.disabled).toBe(true);
  // Close session while openStudio #1 is in flight -> sets studioSessionActive=false, advances openSeqRef, resets openingStudio
  await act(async () => btn('关闭 Studio 会话')!.click());
  await act(async () => btn('确认关闭', container.querySelector('dialog.wb-confirm-dialog')!)!.click());
  expect(btn('内嵌打开 Studio')?.disabled).toBe(false);
  // Re-open Studio #2 immediately while #1 has not settled and studioSessionActive is still false
  await act(async () => btn('内嵌打开 Studio')!.click());
  expect(openResolvers).toHaveLength(2);
  expect(btn('启动 Studio...')?.disabled).toBe(true);
  const deletesBeforeLateOpen = fetchMock.mock.calls.filter(([u, init]) => String(u).endsWith('/studio') && init?.method === 'DELETE').length;
  expect(deletesBeforeLateOpen).toBe(1);
  // Late settlement of superseded openStudio #1 must NOT fire DELETE (guarded solely by !openingStudioRef.current)
  await act(async () => {
    openResolvers[0]!(Response.json({ url: 'http://127.0.0.1:19999/' }));
    await Promise.resolve();
    await Promise.resolve();
  });
  const deletesAfterLateOpen = fetchMock.mock.calls.filter(([u, init]) => String(u).endsWith('/studio') && init?.method === 'DELETE').length;
  expect(deletesAfterLateOpen).toBe(1);
  // Settling #2 succeeds cleanly
  await act(async () => {
    openResolvers[1]!(Response.json({ url: 'http://127.0.0.1:20000/' }));
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(btn('刷新内嵌 Studio')?.disabled).toBe(false);
});

it('Step4Deliver closes orphaned Studio when unmounted mid-open and protects new session when #2 settles first', async () => {
  const openResolvers: Array<(res: Response) => void> = [];
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (String(url).endsWith('/studio') && init?.method === 'POST') {
      return await new Promise<Response>((resolve) => { openResolvers.push(resolve); });
    }
    return Response.json({ ok: true });
  });
  vi.stubGlobal('fetch', fetchMock);
  // Case A: close sets studioSessionActive=false and keeps it false when #2 settles -> only studioRef prevents DELETE from #1
  const renderStep4CloseOnly = (active: boolean) => root.render(createElement(
    ConfirmDialogProvider,
    null,
    createElement(Step4Deliver, {
      job: makeJob(),
      studioSessionActive: active,
      onStudioSessionChange: (_id, next) => {
        if (!next) renderStep4CloseOnly(false);
      },
      onError: vi.fn(),
    }),
  ));
  act(() => renderStep4CloseOnly(true));
  await act(async () => btn('内嵌打开 Studio')!.click());
  await act(async () => btn('关闭 Studio 会话')!.click());
  await act(async () => btn('确认关闭', container.querySelector('dialog.wb-confirm-dialog')!)!.click());
  await act(async () => btn('内嵌打开 Studio')!.click());
  await act(async () => {
    openResolvers[1]!(Response.json({ url: 'http://127.0.0.1:20001/' }));
    await Promise.resolve();
    await Promise.resolve();
  });
  await act(async () => {
    openResolvers[0]!(Response.json({ url: 'http://127.0.0.1:20002/' }));
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(fetchMock.mock.calls.filter(([u, init]) => String(u).endsWith('/studio') && init?.method === 'DELETE')).toHaveLength(1);

  // Case B: unmount during in-flight open with no active session -> late response MUST send DELETE /studio
  act(() => root.render(createElement(ConfirmDialogProvider, null, null)));
  openResolvers.length = 0;
  fetchMock.mockClear();
  act(() => root.render(createElement(
    ConfirmDialogProvider,
    null,
    createElement(Step4Deliver, { job: makeJob(), studioSessionActive: false, onError: vi.fn() }),
  )));
  await act(async () => btn('内嵌打开 Studio')!.click());
  act(() => root.render(createElement(ConfirmDialogProvider, null, null)));
  await act(async () => {
    openResolvers[0]!(Response.json({ url: 'http://127.0.0.1:20003/' }));
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(fetchMock.mock.calls.filter(([u, init]) => String(u).endsWith('/api/jobs/job-cd/studio') && init?.method === 'DELETE')).toHaveLength(1);
});
