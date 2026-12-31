// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { JobRecord } from '../../../shared/types.ts';
import { EMPTY_MODELS, FALLBACK_CONFIG } from '../api.ts';
import { ConfirmDialogProvider } from '../components/ConfirmDialog.tsx';
import { ClipCostReview, SourceEditCostReview } from '../components/ClipReview.tsx';
import { DirectorStart } from '../components/DirectorStart.tsx';
import { RightPreviewPanel } from '../components/RightPreviewPanel.tsx';
import { SettingsDrawer } from '../components/SettingsDrawer.tsx';
import { SidebarJobs } from '../components/SidebarJobs.tsx';
import { Step1Inputs } from '../components/Step1Inputs.tsx';
import { Step2ReviewPlan } from '../components/Step2ReviewPlan.tsx';
import { getStep3ActionConfirmMessage, Step3Progress } from '../components/Step3Progress.tsx';
import { Step4Deliver } from '../components/Step4Deliver.tsx';

let root: Root;
let container: HTMLElement;

function makeJob(overrides: Partial<JobRecord> = {}): JobRecord {
  const now = new Date().toISOString();
  return {
    id: 'job-w5',
    title: '深审回归任务',
    status: 'draft',
    stage: 'upload',
    autoRun: false,
    topic: '',
    trimStartSec: 0,
    trimEndSec: 11,
    refVideoDurationSec: null,
    anchorStrategy: 'faithful_bg',
    voiceMode: 'native_host',
    refAudioText: '',
    models: { llm: '', image: 'img-a', video: 'vid-a', videoResolution: '720P', tts: '' },
    plan: null,
    estimate: null,
    result: null,
    errorMessage: null,
    workDir: '/tmp/job-w5',
    createdAt: now,
    updatedAt: now,
    assets: [],
    ...overrides,
  };
}

function btn(text: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes(text));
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

it('SettingsDrawer clears false dirty state when reverting Base URL and dismisses confirmClearKey on Escape', () => {
  const onClose = vi.fn();
  const cfg = { ...FALLBACK_CONFIG, baseUrl: 'https://maas.example', hasApiKey: true, maskedApiKey: 'sk-***', tools: { ...FALLBACK_CONFIG.tools, vision: true } };
  act(() => root.render(createElement(SettingsDrawer, {
    config: cfg,
    models: EMPTY_MODELS,
    onClose,
    onSaved: vi.fn(),
  })));

  // Vision badge uses ok tone when configured
  const visionBadge = Array.from(container.querySelectorAll('.wb-badge')).find((el) => el.textContent?.includes('本地视觉分析'));
  expect(visionBadge?.className).toContain('wb-badge-ok');

  // Type into Base URL then revert back to original value -> should NOT be dirty
  const urlInput = container.querySelector<HTMLInputElement>('#settings-base-url')!;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => {
    setter.call(urlInput, 'https://other.example');
    urlInput.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(container.textContent).toContain('有未保存修改');
  act(() => {
    setter.call(urlInput, 'https://maas.example');
    urlInput.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(container.textContent).not.toContain('有未保存修改');

  // Escape dismisses confirmClearKey first without closing drawer
  act(() => btn('清除已存 API Key')!.click());
  expect(container.textContent).toContain('确定清除本机已保存的 MaaS API Key');
  act(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
  expect(container.textContent).not.toContain('确定清除本机已保存的 MaaS API Key');
  expect(onClose).not.toHaveBeenCalled();

  // Next Escape closes drawer cleanly because not dirty
  act(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
  expect(onClose).toHaveBeenCalledTimes(1);
});

it('SettingsDrawer recalibrates dirtyDefaultsRef when configLoadFailed recovers matching baseline', async () => {
  const fetchMock = vi.fn(async (url: string) => {
    if (url === '/api/config') {
      return Response.json({ ...FALLBACK_CONFIG, baseUrl: 'https://maas.example', hasApiKey: true, defaults: { ...FALLBACK_CONFIG.defaults, videoResolution: '720P' } });
    }
    return Response.json({ ...EMPTY_MODELS, all: ['m1'], video: ['m1'] });
  });
  vi.stubGlobal('fetch', fetchMock);
  act(() => root.render(createElement(SettingsDrawer, {
    config: FALLBACK_CONFIG,
    models: EMPTY_MODELS,
    configLoadFailed: true,
    onClose: vi.fn(),
    onSaved: vi.fn(),
  })));
  const resSelect = container.querySelector<HTMLSelectElement>('#settings-video-resolution')!;
  act(() => {
    resSelect.value = '720P';
    resSelect.dispatchEvent(new Event('change', { bubbles: true }));
  });
  expect(container.textContent).toContain('有未保存修改');
  await act(async () => {
    btn('刷新模型列表')!.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(container.textContent).not.toContain('有未保存修改');
});

it('SidebarJobs dismisses inline delete confirm on Escape and tracks deletingIds per job', async () => {
  let resolveA!: () => void;
  const onDelete = vi.fn((id: string) => id === 'a' ? new Promise<void>((r) => { resolveA = r; }) : Promise.resolve());
  const jobs = [makeJob({ id: 'a', title: '任务A' }), makeJob({ id: 'b', title: '任务B' })];
  act(() => root.render(createElement(SidebarJobs, {
    jobs,
    activeJobId: 'a',
    onSelect: vi.fn(),
    onCreate: vi.fn(),
    onDelete,
  })));

  // Open delete confirm on A and dismiss with Escape
  act(() => container.querySelector<HTMLButtonElement>('button[aria-label="删除任务 任务A"]')!.click());
  expect(container.textContent).toContain('确认删除');
  act(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
  expect(container.textContent).not.toContain('确认删除');

  // Start deleting A (in flight), then delete B -> A's button remains disabled until A resolves
  act(() => container.querySelector<HTMLButtonElement>('button[aria-label="删除任务 任务A"]')!.click());
  act(() => { void btn('确认删除')!.click(); });
  act(() => container.querySelector<HTMLButtonElement>('button[aria-label="删除任务 任务B"]')!.click());
  await act(async () => { btn('确认删除')!.click(); await Promise.resolve(); });
  expect(container.querySelector<HTMLButtonElement>('button[aria-label="删除任务 任务A"]')?.disabled).toBe(true);
  await act(async () => { resolveA(); await Promise.resolve(); });
  expect(container.querySelector<HTMLButtonElement>('button[aria-label="删除任务 任务A"]')?.disabled).toBe(false);
});

it('Step1Inputs suppresses phantom 11s PortraitModel when no video is uploaded and keeps no-op trim blur clean', () => {
  const job = makeJob({ anchorStrategy: 'source_edit', editTarget: 'auto' });
  act(() => root.render(createElement(ConfirmDialogProvider, null, createElement(Step1Inputs, {
    job,
    config: FALLBACK_CONFIG,
    models: EMPTY_MODELS,
    onJobUpdated: vi.fn(),
    onError: vi.fn(),
  }))));

  // No phantom "11 秒原片" text before video upload
  expect(container.textContent).not.toContain('11 秒原片');
  expect(btn('一键换人 · 先核对人物')?.title).toContain('请先上传原视频');
  expect(container.textContent).toContain('点击或拖拽选择要编辑的原视频');

  // With a 7.44s video, focus+blur on end trim number input without typing must NOT dirty trim
  const videoJob = makeJob({
    anchorStrategy: 'source_edit',
    editTarget: 'person',
    refVideoDurationSec: 7.44,
    trimStartSec: 0,
    trimEndSec: 7.44,
    plan: { shotCount: 1, referenceDurationSec: 7.44, hasSplitScreen: false, anchorPrompt: '', beats: [], shots: [] },
    assets: [{ id: 'v1', jobId: 'job-w5', role: 'ref_video', filename: 'a.mp4', relPath: 'inputs/ref_video.mp4', url: '/a.mp4', mime: 'video/mp4', sizeBytes: 10, createdAt: '2026-01-01T00:00:00Z' }],
  });
  const fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  act(() => root.render(createElement(ConfirmDialogProvider, null, createElement(Step1Inputs, {
    job: videoJob,
    config: FALLBACK_CONFIG,
    models: EMPTY_MODELS,
    onJobUpdated: vi.fn(),
    onError: vi.fn(),
  }))));
  const endInput = container.querySelector<HTMLInputElement>('input[aria-label="结束时间数值"]')!;
  act(() => {
    endInput.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    endInput.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
  });
  expect(container.textContent).not.toContain('确认应用新区间');
  expect(fetchMock).not.toHaveBeenCalled();
});

it('DirectorStart supports drag-and-drop upload and exposes disabled reason title', () => {
  const onUpload = vi.fn();
  act(() => root.render(createElement(DirectorStart, {
    job: makeJob({ anchorStrategy: 'source_edit', editTarget: 'person' }),
    models: EMPTY_MODELS,
    blocked: false,
    errors: [],
    uploading: null,
    progress: 0,
    starting: false,
    onCancel: vi.fn(),
    onUpload,
    onStart: vi.fn(),
    onAdvanced: vi.fn(),
  })));

  expect(btn('本地生成复刻方案')?.title).toContain('请先上传原视频');
  const firstZone = container.querySelector<HTMLLabelElement>('.dir-file')!;
  const file = new File(['abc'], 'clip.mp4', { type: 'video/mp4' });
  const dropEv = new Event('drop', { bubbles: true, cancelable: true });
  Object.defineProperty(dropEv, 'dataTransfer', { value: { types: ['Files'], files: [file] } });
  act(() => { firstZone.dispatchEvent(dropEv); });
  expect(onUpload).toHaveBeenCalledWith('ref_video', file);
});

it('Step2ReviewPlan marks anchorPromptStale when anchorStrategy or imageModel is dirty', () => {
  const planJob = makeJob({
    status: 'awaiting_confirm',
    stage: 'plan',
    anchorStrategy: 'faithful_bg',
    models: { llm: '', image: 'img-a', video: 'vid-a', videoResolution: '720P', tts: '' },
    plan: {
      shotCount: 1,
      referenceDurationSec: 5,
      hasSplitScreen: false,
      anchorPrompt: 'portrait prompt',
      beats: [{ index: 0, startSec: 0, endSec: 5, originalText: 'hi', newText: '你好' }],
      shots: [{ id: 'host', kind: 'host_talk', seconds: 5, aspect: '9:16', prompt: 'host' }],
    },
    assets: [
      { id: 'p1', jobId: 'job-w5', role: 'person_image', filename: 'p.png', relPath: 'inputs/p.png', url: '/p.png', mime: 'image/png', sizeBytes: 1, createdAt: '2026-01-01T00:00:00Z' },
      { id: 'a1', jobId: 'job-w5', role: 'anchor_image', filename: 'host-anchor.png', relPath: 'project/assets/host-anchor.png', url: '/a.png', mime: 'image/png', sizeBytes: 1, createdAt: '2026-01-01T00:00:00Z' },
      { id: 'r1', jobId: 'job-w5', role: 'ref_clip', filename: 'ref.mp4', relPath: 'inputs/ref-clip.mp4', url: '/r.mp4', mime: 'video/mp4', sizeBytes: 1, createdAt: '2026-01-01T00:00:00Z' },
    ],
  });
  act(() => root.render(createElement(ConfirmDialogProvider, null, createElement(Step2ReviewPlan, {
    job: planJob,
    config: { ...FALLBACK_CONFIG, baseUrl: 'https://maas.example', hasApiKey: true },
    models: { ...EMPTY_MODELS, image: ['img-a', 'img-b'], video: ['vid-a'], all: ['img-a', 'img-b', 'vid-a'] },
    onJobUpdated: vi.fn(),
    onError: vi.fn(),
  }))));

  expect(btn('确认脚本与定妆照')?.disabled).toBe(false);
  const stratSelect = container.querySelector<HTMLSelectElement>('#step2-anchor-strategy')!;
  act(() => {
    stratSelect.value = 'creative';
    stratSelect.dispatchEvent(new Event('change', { bubbles: true }));
  });
  expect(btn('确认脚本与定妆照')?.disabled).toBe(true);

  // Revert strategy back and test dirty imageModel triggers anchorPromptStale as well
  act(() => {
    stratSelect.value = 'faithful_bg';
    stratSelect.dispatchEvent(new Event('change', { bubbles: true }));
  });
  expect(btn('确认脚本与定妆照')?.disabled).toBe(false);
  const imgSelect = container.querySelector<HTMLSelectElement>('#step2-image-model')!;
  act(() => {
    imgSelect.value = 'img-b';
    imgSelect.dispatchEvent(new Event('change', { bubbles: true }));
  });
  expect(btn('确认脚本与定妆照')?.disabled).toBe(true);
});

it('Step4Deliver guards cross-job Studio close, preserves reopening Studio across heartbeat drop, and shows clean draft empty state', async () => {
  const onGoStep = vi.fn();
  // Pure draft job renders unified empty-state card with direct CTA instead of disabled button wall
  act(() => root.render(createElement(ConfirmDialogProvider, null, createElement(Step4Deliver, {
    job: makeJob({ status: 'draft', result: null }),
    onGoStep,
    onError: vi.fn(),
  }))));
  expect(container.textContent).toContain('尚未生成复刻成片');
  expect(container.textContent).not.toContain('Studio 导出路径说明');
  const goBtn = btn('← 前往步骤 ① 上传素材');
  expect(goBtn).toBeDefined();
  act(() => { goBtn!.click(); });
  expect(onGoStep).toHaveBeenCalledWith(1);

  // Job with only ref clip (no output yet) still hides Studio export path banner and keeps audio toggle available
  act(() => root.render(createElement(ConfirmDialogProvider, null, createElement(Step4Deliver, {
    job: makeJob({ status: 'awaiting_confirm', result: { refClipMp4Url: '/ref.mp4' } }),
    onError: vi.fn(),
  }))));
  expect(btn('原片声')?.disabled).toBe(false);
  expect(container.textContent).not.toContain('Studio 导出路径说明');

  // Reopening Studio must NOT be killed if studioSessionActive flips true -> false mid-open
  let resolveOpen!: (r: Response) => void;
  const fetchMock = vi.fn((url: string, init?: RequestInit) => {
    if (url.endsWith('/studio') && init?.method === 'POST') {
      return new Promise<Response>((r) => { resolveOpen = r; });
    }
    return Promise.resolve(Response.json({ ok: true }));
  });
  vi.stubGlobal('fetch', fetchMock);
  const doneJob = makeJob({
    id: 'job-reopen',
    status: 'completed',
    stage: 'done',
    result: { outputMp4Url: '/out.mp4', refClipMp4Url: '/ref.mp4' },
  });
  const onStudioChange = vi.fn();
  act(() => root.render(createElement(ConfirmDialogProvider, null, createElement(Step4Deliver, {
    job: doneJob,
    studioSessionActive: true,
    onStudioSessionChange: onStudioChange,
    onError: vi.fn(),
  }))));
  await act(async () => { btn('内嵌打开 Studio')!.click(); });
  // Simulate background heartbeat discovering old session expired while new open is in flight
  act(() => root.render(createElement(ConfirmDialogProvider, null, createElement(Step4Deliver, {
    job: doneJob,
    studioSessionActive: false,
    onStudioSessionChange: onStudioChange,
    onError: vi.fn(),
  }))));
  await act(async () => {
    resolveOpen(Response.json({ url: 'http://127.0.0.1:21001/' }));
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(fetchMock.mock.calls.filter(([u, init]) => String(u).endsWith('/studio') && init?.method === 'DELETE')).toHaveLength(0);
  expect(onStudioChange).toHaveBeenCalledWith('job-reopen', true);

  // Cross-job open-close guard: Job A starts open (no prior session), switches to Job B (active session) -> late A resolves and closes A without touching B
  let resolveA!: (r: Response) => void;
  const fetchCross = vi.fn((url: string, init?: RequestInit) => {
    if (url.endsWith('/api/jobs/job-a/studio') && init?.method === 'POST') {
      return new Promise<Response>((r) => { resolveA = r; });
    }
    return Promise.resolve(Response.json({ ok: true }));
  });
  vi.stubGlobal('fetch', fetchCross);
  const jobA = makeJob({ id: 'job-a', status: 'completed', stage: 'done', result: { outputMp4Url: '/a.mp4' } });
  const jobB = makeJob({ id: 'job-b', status: 'completed', stage: 'done', result: { outputMp4Url: '/b.mp4' } });
  act(() => root.render(createElement(ConfirmDialogProvider, null, createElement(Step4Deliver, {
    job: jobA,
    studioSessionActive: false,
    onError: vi.fn(),
  }))));
  await act(async () => { btn('内嵌打开 Studio')!.click(); });
  act(() => root.render(createElement(ConfirmDialogProvider, null, createElement(Step4Deliver, {
    job: jobB,
    studioSessionActive: true,
    onError: vi.fn(),
  }))));
  await act(async () => {
    resolveA(Response.json({ url: 'http://127.0.0.1:21002/' }));
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(fetchCross.mock.calls.filter(([u, init]) => String(u).endsWith('/api/jobs/job-a/studio') && init?.method === 'DELETE')).toHaveLength(1);
  expect(fetchCross.mock.calls.filter(([u, init]) => String(u).endsWith('/api/jobs/job-b/studio') && init?.method === 'DELETE')).toHaveLength(0);
});

it('Wave 6 UX upgrades: Step 1 textarea & collapsible model details, Step 2 empty CTA & live SourceEditCostReview resolution, collapsible RightPreviewPanel, and SidebarJobs 3rd entry & modal Escape guard', () => {
  void ClipCostReview;
  // 1. Step1Inputs uses multi-line textarea for #step1-topic and collapses model overrides when defaults are healthy
  const healthyCfg = { ...FALLBACK_CONFIG, baseUrl: 'https://maas.example', hasApiKey: true, defaults: { ...FALLBACK_CONFIG.defaults, video: 'vid-default' } };
  const draftJob = makeJob({ models: { llm: '', image: '', video: '', videoResolution: '480P', tts: '' } });
  act(() => root.render(createElement(Step1Inputs, {
    job: draftJob,
    config: healthyCfg,
    models: { ...EMPTY_MODELS, video: ['vid-default'], all: ['vid-default'] },
    onJobUpdated: vi.fn(),
    onError: vi.fn(),
  })));
  const topicEl = container.querySelector('#step1-topic');
  expect(topicEl?.tagName).toBe('TEXTAREA');
  const details = container.querySelector<HTMLDetailsElement>('details.wb-advanced-details');
  expect(details).not.toBeNull();
  expect(details!.open).toBe(false);
  expect(details!.textContent).toContain('沿用全局默认');

  // 1b. Clicking "切换为 720P" inside open model details does NOT slam the panel shut
  const mismatchModels = {
    ...EMPTY_MODELS,
    video: ['vid-hd'],
    all: ['vid-hd'],
    meta: { 'vid-hd': { available: true, supportedResolutions: ['720P', '1080P'] } },
  };
  act(() => root.render(createElement(Step1Inputs, {
    key: 'mismatch-case',
    job: makeJob({ id: 'job-mismatch', models: { llm: '', image: '', video: '', videoResolution: '480P', tts: '' } }),
    config: { ...healthyCfg, defaults: { ...healthyCfg.defaults, video: 'vid-hd' } },
    models: mismatchModels,
    onJobUpdated: vi.fn(),
    onError: vi.fn(),
  })));
  const mismatchDetails = container.querySelector<HTMLDetailsElement>('details.wb-advanced-details')!;
  expect(mismatchDetails.open).toBe(true);
  act(() => { btn('切换为 720P')!.click(); });
  expect(container.querySelector<HTMLDetailsElement>('details.wb-advanced-details')!.open).toBe(true);

  // 2. Step2ReviewPlan empty state renders actionable return button to Step 1
  const onGoStep = vi.fn();
  act(() => root.render(createElement(ConfirmDialogProvider, null, createElement(Step2ReviewPlan, {
    job: makeJob({ plan: null }),
    config: healthyCfg,
    models: EMPTY_MODELS,
    onJobUpdated: vi.fn(),
    onGoStep,
    onError: vi.fn(),
  }))));
  const backBtn = btn('← 返回步骤 ① 上传素材');
  expect(backBtn).toBeDefined();
  act(() => { backBtn!.click(); });
  expect(onGoStep).toHaveBeenCalledWith(1);

  // 3. SourceEditCostReview reflects live unsaved resolution prop instead of stale job.models.videoResolution
  const editJob = makeJob({ anchorStrategy: 'source_edit', models: { llm: '', image: '', video: 'vid-a', videoResolution: '480P', tts: '' } });
  const editPlan = {
    referenceDurationSec: 6,
    shotCount: 1,
    hasSplitScreen: false,
    anchorPrompt: '',
    beats: [],
    shots: [{ id: 'clip1', kind: 'host_talk' as const, seconds: 6, aspect: '9:16', prompt: 'replace cup' }],
  };
  act(() => root.render(createElement(SourceEditCostReview, {
    job: editJob,
    plan: editPlan,
    model: 'vid-a',
    resolution: '1080P',
  })));
  expect(container.textContent).toContain('1080P');
  expect(container.textContent).not.toContain('480P');

  // 4. RightPreviewPanel collapsed rail toggles cleanly
  const onToggle = vi.fn();
  act(() => root.render(createElement(RightPreviewPanel, {
    job: draftJob,
    events: [],
    step: 1,
    collapsed: true,
    onToggleCollapse: onToggle,
  })));
  const expandBtn = container.querySelector<HTMLButtonElement>('.wb-right-rail-btn');
  expect(expandBtn?.getAttribute('aria-expanded')).toBe('false');
  act(() => { expandBtn!.click(); });
  expect(onToggle).toHaveBeenCalledTimes(1);

  // 5. SidebarJobs split menu includes 3rd entry '原视频自由编辑' and respects open modal on Escape
  const onCreate = vi.fn();
  act(() => root.render(createElement(SidebarJobs, {
    jobs: [draftJob],
    activeJobId: draftJob.id,
    onSelect: vi.fn(),
    onCreate,
    onDelete: vi.fn(),
  })));
  const toggleBtn = container.querySelector<HTMLButtonElement>('.wb-split-toggle')!;
  act(() => { toggleBtn.click(); });
  const freeEditItem = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
    .find((el) => el.textContent?.includes('原视频自由编辑'));
  expect(freeEditItem).toBeDefined();
  act(() => { freeEditItem!.click(); });
  expect(onCreate).toHaveBeenCalledWith('source_edit');

  // Open delete confirm while a modal dialog is open -> Escape must not dismiss inline confirm underneath modal
  const delBtn = btn('删除')!;
  act(() => { delBtn.click(); });
  expect(btn('确认删除')).toBeDefined();
  const fakeModal = document.createElement('dialog');
  fakeModal.setAttribute('open', '');
  document.body.appendChild(fakeModal);
  try {
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    expect(btn('确认删除')).toBeDefined();
  } finally {
    fakeModal.remove();
  }
});

it('[P1-27] Step2ReviewPlan prepareConfirmation sends normalized planRef.current (not stale closure plan) to edit-preflight', async () => {
  const initialPlan = {
    shotCount: 1,
    referenceDurationSec: 6,
    hasSplitScreen: false,
    anchorPrompt: '',
    planVersion: 'v1',
    editInputKey: 'a'.repeat(64),
    beats: [],
    shots: [{ id: 'source-edit', kind: 'host_talk' as const, seconds: 6, aspect: '9:16', prompt: '  把杯子换成陶瓷杯  ' }],
  };
  const normalizedPlan = {
    ...initialPlan,
    planVersion: 'v2',
    shots: [{ ...initialPlan.shots[0]!, prompt: '把杯子换成陶瓷杯' }],
  };
  const editJob = makeJob({
    id: 'job-p127',
    status: 'awaiting_confirm',
    stage: 'plan',
    trimStartSec: 0,
    trimEndSec: 6,
    refVideoDurationSec: 6,
    anchorStrategy: 'source_edit',
    editTarget: 'object',
    models: { llm: '', image: '', video: 'vid-a', videoResolution: '720P', tts: '' },
    plan: initialPlan,
    assets: [
      { id: 'p1', jobId: 'job-p127', role: 'person_image', filename: 'cup.png', relPath: 'inputs/cup.png', url: '/cup.png', mime: 'image/png', sizeBytes: 1, createdAt: '2026-12-30T00:00:00.000Z' },
      { id: 'r1', jobId: 'job-p127', role: 'ref_clip', filename: 'ref.mp4', relPath: 'inputs/ref.mp4', url: '/ref.mp4', mime: 'video/mp4', sizeBytes: 1, createdAt: '2026-12-30T00:00:00.000Z' },
    ],
  });
  let preflightBody: Record<string, unknown> | null = null;
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/jobs/job-p127/plan') {
      return Response.json({ job: { ...editJob, plan: normalizedPlan, updatedAt: '2026-12-30T00:01:00.000Z' } });
    }
    if (url === '/api/jobs/job-p127/edit-preflight') {
      preflightBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return Response.json({
        preflight: {
          ticket: 'ticket-1',
          mode: 'quoted',
          currency: 'CNY',
          estimated: '1.20',
          reserve: '1.50',
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        },
      });
    }
    return Response.json({});
  });
  vi.stubGlobal('fetch', fetchMock);
  const onError = vi.fn();

  act(() =>
    root.render(
      createElement(
        ConfirmDialogProvider,
        null,
        createElement(Step2ReviewPlan, {
          job: editJob,
          config: { ...FALLBACK_CONFIG, baseUrl: 'https://maas.example', hasApiKey: true },
          models: { ...EMPTY_MODELS, video: ['vid-a'], all: ['vid-a'] },
          onJobUpdated: vi.fn(),
          onError,
        }),
      ),
    ),
  );

  act(() => btn('确认整段编辑与费用')!.click());
  const preflightBtn = btn('同意上传并预检')!;
  expect(preflightBtn).toBeTruthy();

  await act(async () => {
    preflightBtn.click();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(fetchMock.mock.calls.map(([u]) => u)).toEqual([
    '/api/jobs/job-p127/plan',
    '/api/jobs/job-p127/edit-preflight',
  ]);
  expect(preflightBody).not.toBeNull();
  expect(preflightBody!['planVersion']).toBe('v2');
  const confirmedPlan = preflightBody!['confirmedPlan'] as typeof normalizedPlan;
  expect(confirmedPlan.planVersion).toBe('v2');
  expect(confirmedPlan.shots[0]!.prompt).toBe('把杯子换成陶瓷杯');
  expect(onError).toHaveBeenLastCalledWith('');
});

it('[P1-28] MultiLayerPlanReview sends selectionContext and aborts when job context or disabled state changes during confirm', async () => {
  const { createRecipeForPreset } = await import('../../../shared/recipe.ts');
  const { selectionContext } = await import('../../../shared/types.ts');
  const { MultiLayerPlanReview } = await import('../components/MultiLayerPlanReview.tsx');
  const recipe = createRecipeForPreset('portrait_and_product');
  const basePlan = {
    shotCount: 1,
    referenceDurationSec: 6,
    hasSplitScreen: false,
    anchorPrompt: '',
    planVersion: 'v1',
    layerStrategyResolved: 'layered_mux' as const,
    layerConflictPolicy: 'z_order' as const,
    beats: [],
    shots: [{ id: 'clip1', kind: 'host_talk' as const, seconds: 6, aspect: '9:16', prompt: 'edit' }],
  };
  const job1 = makeJob({
    id: 'job-p128',
    status: 'awaiting_confirm',
    stage: 'plan',
    anchorStrategy: 'source_edit',
    updatedAt: '2026-12-30T00:00:00.000Z',
    recipe,
    plan: basePlan,
  });
  const patches: Array<Record<string, unknown>> = [];
  const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    patches.push(body);
    return Response.json({
      job: {
        ...job1,
        recipe: body['recipe'],
        updatedAt: '2026-12-30T00:01:00.000Z',
        plan: null,
        status: 'draft',
        stage: 'upload',
      },
    });
  });
  vi.stubGlobal('fetch', fetchMock);
  const onJobUpdated = vi.fn();
  const onError = vi.fn();

  const renderPanel = (jobProp: JobRecord, disabled = false) =>
    root.render(
      createElement(
        ConfirmDialogProvider,
        null,
        createElement(MultiLayerPlanReview, {
          job: jobProp,
          plan: jobProp.plan ?? basePlan,
          disabled,
          onJobUpdated,
          onError,
        }),
      ),
    );

  act(() => renderPanel(job1));

  // 1. Confirmed conflict policy change sends selectionContext matching job1
  const conflictSelect = container.querySelector<HTMLSelectElement>('select[name="step2ConflictPolicy"]')!;
  act(() => {
    conflictSelect.value = 'source_wins';
    conflictSelect.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await act(async () => {
    btn('确认切换并重分析')!.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(patches).toHaveLength(1);
  expect(patches[0]!['selectionContext']).toBe(selectionContext(job1));
  expect((patches[0]!['recipe'] as typeof recipe).conflictPolicy).toBe('source_wins');
  expect(onJobUpdated).toHaveBeenCalledTimes(1);

  // 2. Concurrent updatedAt change while confirm dialog is open aborts without PATCH
  act(() => renderPanel(job1));
  act(() => btn('改为单次联合编辑（需重分析）')!.click());
  const concurrentJob = { ...job1, updatedAt: '2026-12-30T00:05:00.000Z' };
  act(() => renderPanel(concurrentJob));
  await act(async () => {
    btn('确认切换并重分析')!.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(patches).toHaveLength(1);
  expect(onError).toHaveBeenLastCalledWith('任务已更新，请核对最新分层方案后重试。');

  // 3. Becoming disabled while confirm dialog is open aborts without PATCH
  act(() => renderPanel(concurrentJob));
  act(() => btn('改为单次联合编辑（需重分析）')!.click());
  act(() => renderPanel(concurrentJob, true));
  await act(async () => {
    btn('确认切换并重分析')!.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(patches).toHaveLength(1);
});

it('[Batch 6d] Step3Progress discloses vision-to-local downgrade on re-decompose and guards mid-dialog mode flip', async () => {
  const { selectionContext } = await import('../../../shared/types.ts');
  const onGoStep = vi.fn();
  const onError = vi.fn();
  const visionJob = makeJob({
    id: 'job-b6d-vision',
    status: 'failed',
    stage: 'video_gen',
    anchorStrategy: 'source_edit',
    editTarget: 'person',
    assets: [
      { id: 'rv-1', jobId: 'job-b6d-vision', role: 'ref_video', filename: 'clip.mp4', relPath: 'inputs/clip.mp4', url: '/clip.mp4', mime: 'video/mp4', sizeBytes: 100, createdAt: '2026-12-30T00:00:00Z' },
    ],
    plan: {
      shotCount: 1,
      referenceDurationSec: 8,
      hasSplitScreen: false,
      anchorPrompt: '',
      portraitEdit: true,
      director: { mode: 'vision', model: 'provider/vlm-1', summary: 'vision plan', scenes: [] },
      beats: [],
      shots: [{ id: 'source-edit', kind: 'host_talk', seconds: 8, aspect: '9:16', prompt: '换人' }],
    },
  });

  // Helper message explicitly discloses the vision -> local downgrade for both reanalyze and retry_analyze
  const msg = getStep3ActionConfirmMessage('reanalyze', visionJob);
  expect(msg).toContain('provider/vlm-1');
  expect(msg).toContain('仅本地轨迹分析');
  const retryMsg = getStep3ActionConfirmMessage('retry_analyze', visionJob);
  expect(retryMsg).toContain('provider/vlm-1');
  expect(retryMsg).toContain('重试拆解');
  expect(retryMsg).toContain('仅本地轨迹分析');
  const studioRetryMsg = getStep3ActionConfirmMessage('retry_analyze', {
    ...visionJob,
    result: { studioModifiedAt: '2026-12-30T00:05:00Z' },
  });
  expect(studioRetryMsg).toContain('Studio');
  expect(studioRetryMsg).toContain('重试拆解');
  expect(studioRetryMsg).toContain('provider/vlm-1');

  // Stage 1 non-source_edit retry_analyze with stale Vision plan discloses downgrade in confirm dialog
  const staleVisionRemake = {
    ...visionJob,
    id: 'job-b6d-vision-retry',
    anchorStrategy: 'faithful_bg' as const,
    stage: 'plan' as const,
  };
  const analyzeBodies: unknown[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/jobs/job-b6d-vision/analyze' && init?.method === 'POST') {
      analyzeBodies.push(JSON.parse(String(init.body)));
      return Response.json({ job: { ...visionJob, status: 'analyzing' } });
    }
    return Response.json({ job: visionJob });
  }));

  act(() => root.render(createElement(
    ConfirmDialogProvider,
    null,
    createElement(Step3Progress, { job: staleVisionRemake, onJobUpdated: vi.fn(), onError, onGoStep }),
  )));
  await act(async () => btn('断点续跑 / 重试')!.click());
  const retryDlg = container.querySelector('dialog.wb-confirm-dialog')!;
  expect(retryDlg.textContent).toContain('provider/vlm-1');
  expect(retryDlg.textContent).toContain('重试拆解');
  expect(retryDlg.textContent).toContain('仅本地轨迹分析');
  act(() => Array.from(retryDlg.querySelectorAll('button')).find((b) => b.textContent?.includes('取消'))!.click());

  act(() => root.render(createElement(
    ConfirmDialogProvider,
    null,
    createElement(Step3Progress, { job: visionJob, onJobUpdated: vi.fn(), onError, onGoStep }),
  )));

  // Visible banner warns about downgrade and offers return to Step 1
  expect(container.textContent).toContain('provider/vlm-1');
  expect(container.textContent).toContain('仅本地轨迹分析');
  const goBackBtn = btn('返回步骤 ① 重选视觉分析');
  expect(goBackBtn).toBeDefined();
  act(() => goBackBtn!.click());
  expect(onGoStep).toHaveBeenCalledWith(1);

  const reanalyzeBtn = btn('重新拆解规划（仅本地）');
  expect(reanalyzeBtn).toBeDefined();
  await act(async () => reanalyzeBtn!.click());
  const dlg = container.querySelector('dialog.wb-confirm-dialog')!;
  expect(dlg.textContent).toContain('确认切换为仅本地重新拆解？');
  expect(dlg.textContent).toContain('provider/vlm-1');
  expect(dlg.textContent).toContain('仅本地轨迹分析');
  const confirmBtn = Array.from(dlg.querySelectorAll('button')).find((b) => b.textContent?.includes('仅本地重新拆解'))!;
  await act(async () => {
    confirmBtn.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(analyzeBodies).toEqual([{
    portraitEdit: true,
    director: true,
    directorContext: selectionContext(visionJob),
  }]);

  // Mid-dialog flip local -> vision aborts without posting analyze
  const localJob = {
    ...visionJob,
    plan: {
      ...visionJob.plan!,
      director: { mode: 'local' as const, summary: 'local plan', scenes: [] },
    },
  };
  act(() => root.render(createElement(
    ConfirmDialogProvider,
    null,
    createElement(Step3Progress, { job: localJob, onJobUpdated: vi.fn(), onError, onGoStep }),
  )));
  await act(async () => btn('重新拆解规划')!.click());
  const dlg2 = container.querySelector('dialog.wb-confirm-dialog')!;
  act(() => root.render(createElement(
    ConfirmDialogProvider,
    null,
    createElement(Step3Progress, { job: visionJob, onJobUpdated: vi.fn(), onError, onGoStep }),
  )));
  const confirmBtn2 = Array.from(dlg2.querySelectorAll('button')).find((b) => b.textContent?.includes('确认重新拆解'))!;
  await act(async () => {
    confirmBtn2.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(analyzeBodies).toHaveLength(1);
  expect(onError).toHaveBeenCalledWith(expect.stringContaining('任务状态已变更'));
});

it('[Batch 6d] Step2ReviewPlan disables native_host when narration is required with accessible hint and keeps recovery available', async () => {
  const { createRecipeForPreset } = await import('../../../shared/recipe.ts');
  const fetchMock = vi.fn(async () => Response.json({ job: makeJob() }));
  vi.stubGlobal('fetch', fetchMock);

  const dubRecipe = createRecipeForPreset('overseas_dub');
  dubRecipe.audioMix.mode = 'replace_voice_keep_bgm';
  const requiredJob = makeJob({
    id: 'job-b6d-voice',
    status: 'awaiting_confirm',
    stage: 'plan',
    anchorStrategy: 'source_edit',
    voiceMode: 'native_host',
    recipe: dubRecipe,
    plan: {
      shotCount: 1,
      referenceDurationSec: 6,
      hasSplitScreen: false,
      anchorPrompt: '',
      planVersion: 'v1',
      editInputKey: 'b'.repeat(64),
      beats: [{ index: 0, startSec: 0, endSec: 6, originalText: 'hi', newText: '你好' }],
      shots: [{ id: 'source-edit', kind: 'host_talk', seconds: 6, aspect: '9:16', prompt: 'dub' }],
    },
    assets: [
      { id: 'p1', jobId: 'job-b6d-voice', role: 'person_image', filename: 'p.png', relPath: 'inputs/p.png', url: '/p.png', mime: 'image/png', sizeBytes: 1, createdAt: '2026-12-30T00:00:00Z' },
      { id: 'r1', jobId: 'job-b6d-voice', role: 'ref_clip', filename: 'ref.mp4', relPath: 'inputs/ref.mp4', url: '/ref.mp4', mime: 'video/mp4', sizeBytes: 1, createdAt: '2026-12-30T00:00:00Z' },
    ],
  });

  act(() => root.render(createElement(
    ConfirmDialogProvider,
    null,
    createElement(Step2ReviewPlan, {
      job: requiredJob,
      config: { ...FALLBACK_CONFIG, baseUrl: 'https://maas.example', hasApiKey: true },
      models: { ...EMPTY_MODELS, video: ['vid-a'], all: ['vid-a'] },
      onJobUpdated: vi.fn(),
      onError: vi.fn(),
    }),
  )));

  const nativeRadio = container.querySelector<HTMLInputElement>('#step2-voice-mode-native-job-b6d-voice')!;
  const cloneRadio = container.querySelector<HTMLInputElement>('#step2-voice-mode-clone-job-b6d-voice')!;
  expect(nativeRadio.disabled).toBe(true);
  expect(cloneRadio.disabled).toBe(false);
  const describedBy = nativeRadio.getAttribute('aria-describedby');
  expect(describedBy).toBeTruthy();
  const hintEl = container.querySelector(`#${describedBy}`);
  expect(hintEl?.textContent).toContain('需要克隆旁白');

  // Even a synthetic change event on native_host must NOT send PATCH
  await act(async () => {
    nativeRadio.dispatchEvent(new Event('change', { bubbles: true }));
    await Promise.resolve();
  });
  expect(fetchMock).not.toHaveBeenCalled();

  // When narration is NOT required (faithful_bg + full_narration_replace without custom BGM), native_host stays enabled
  const optionalRecipe = createRecipeForPreset('viral_remake');
  const optionalJob = makeJob({
    id: 'job-b6d-voice-opt',
    status: 'awaiting_confirm',
    stage: 'plan',
    anchorStrategy: 'faithful_bg',
    voiceMode: 'clone_narration',
    recipe: optionalRecipe,
    plan: {
      shotCount: 1,
      referenceDurationSec: 5,
      hasSplitScreen: false,
      anchorPrompt: 'portrait',
      beats: [{ index: 0, startSec: 0, endSec: 5, originalText: 'hi', newText: '你好' }],
      shots: [{ id: 'host', kind: 'host_talk', seconds: 5, aspect: '9:16', prompt: 'host' }],
    },
    assets: [
      { id: 'p1', jobId: 'job-b6d-voice-opt', role: 'person_image', filename: 'p.png', relPath: 'inputs/p.png', url: '/p.png', mime: 'image/png', sizeBytes: 1, createdAt: '2026-12-30T00:00:00Z' },
      { id: 'r1', jobId: 'job-b6d-voice-opt', role: 'ref_clip', filename: 'ref.mp4', relPath: 'inputs/ref.mp4', url: '/ref.mp4', mime: 'video/mp4', sizeBytes: 1, createdAt: '2026-12-30T00:00:00Z' },
    ],
  });
  act(() => root.render(createElement(
    ConfirmDialogProvider,
    null,
    createElement(Step2ReviewPlan, {
      job: optionalJob,
      config: { ...FALLBACK_CONFIG, baseUrl: 'https://maas.example', hasApiKey: true },
      models: { ...EMPTY_MODELS, video: ['vid-a'], all: ['vid-a'] },
      onJobUpdated: vi.fn(),
      onError: vi.fn(),
    }),
  )));
  const optionalNativeRadio = container.querySelector<HTMLInputElement>('#step2-voice-mode-native-job-b6d-voice-opt')!;
  expect(optionalNativeRadio.disabled).toBe(false);
  expect(optionalNativeRadio.getAttribute('aria-describedby')).toBeNull();
});

it('[P0] SettingsDrawer shows Chrome, audioSep, and LaMa health badges and fallback hints', () => {
  const findBadge = (label: string) =>
    Array.from(container.querySelectorAll('.wb-badge')).find((el) => el.textContent?.includes(label));

  // All ready: ok badges, no corresponding fallback hints
  act(() => root.render(createElement(SettingsDrawer, {
    config: {
      ...FALLBACK_CONFIG,
      tools: { ...FALLBACK_CONFIG.tools, chrome: true, audioSep: true, lama: true },
    },
    models: EMPTY_MODELS,
    onClose: vi.fn(),
    onSaved: vi.fn(),
  })));
  expect(findBadge('Chrome 就绪')?.className).toContain('wb-badge-ok');
  expect(findBadge('本地音频分离 就绪')?.className).toContain('wb-badge-ok');
  expect(findBadge('本地 LaMa 就绪')?.className).toContain('wb-badge-ok');
  expect(container.textContent).not.toContain('POPOST_CHROME');
  expect(container.textContent).not.toContain('POPOST_AUDIO_PYTHON');
  expect(container.textContent).not.toContain('INPAINT_TELEA');

  // Missing Chrome + unconfigured audioSep / LaMa: err for Chrome, warn + fallback hints for optional tools
  act(() => root.render(createElement(SettingsDrawer, {
    config: {
      ...FALLBACK_CONFIG,
      tools: { ...FALLBACK_CONFIG.tools, chrome: false, audioSep: false, lama: false },
    },
    models: EMPTY_MODELS,
    onClose: vi.fn(),
    onSaved: vi.fn(),
  })));
  expect(findBadge('Chrome 缺失')?.className).toContain('wb-badge-err');
  expect(findBadge('本地音频分离 未配置')?.className).toContain('wb-badge-warn');
  expect(findBadge('本地 LaMa 未配置')?.className).toContain('wb-badge-warn');
  expect(container.textContent).toContain('缺少 Chrome / Chromium：渲染与 Studio 需要 Chrome/Chromium（请安装 Chrome 或设置 POPOST_CHROME）');
  expect(container.textContent).toContain('本地音频分离（Demucs）未配置：出海换声将自动降级为 FFmpeg 侧链闪避（可设置 POPOST_AUDIO_PYTHON 或 POPOST_AUDIO_SEP_CMD）');
  expect(container.textContent).toContain('本地 LaMa 权重未配置：擦字幕将自动降级为 OpenCV INPAINT_TELEA（需要 ~/.cache/popost/lama_fp32.onnx）');

  // Undefined (older backend / unset field): warn (not red error) and no POPOST_CHROME error hint
  act(() => root.render(createElement(SettingsDrawer, {
    config: {
      ...FALLBACK_CONFIG,
      tools: { ...FALLBACK_CONFIG.tools, chrome: undefined, audioSep: undefined, lama: undefined },
    },
    models: EMPTY_MODELS,
    onClose: vi.fn(),
    onSaved: vi.fn(),
  })));
  const chromeUnknown = findBadge('Chrome 未检测');
  expect(chromeUnknown?.className).toContain('wb-badge-warn');
  expect(chromeUnknown?.className).not.toContain('wb-badge-err');
  expect(findBadge('本地音频分离 未配置')?.className).toContain('wb-badge-warn');
  expect(findBadge('本地 LaMa 未配置')?.className).toContain('wb-badge-warn');
  expect(container.textContent).not.toContain('POPOST_CHROME');
  expect(container.textContent).toContain('POPOST_AUDIO_PYTHON');
  expect(container.textContent).toContain('lama_fp32.onnx');
});

it('[P0] Step1Inputs avoids duplicate section 3 numbering and updates 4-60s hint for recipe source_edit', async () => {
  const { createRecipeForPreset } = await import('../../../shared/recipe.ts');
  const getHeadings = () =>
    Array.from(container.querySelectorAll('.wb-card-title > span:first-child, .wb-advanced-title'))
      .map((el) => el.textContent?.trim() ?? '');

  // sourceEdit + overseas_dub (audio card shown): exactly one 3. and one 4., and 4–60s copy
  const dubRecipe = createRecipeForPreset('overseas_dub');
  act(() => root.render(createElement(ConfirmDialogProvider, null, createElement(Step1Inputs, {
    job: makeJob({ id: 'job-p0-dub', anchorStrategy: 'source_edit', recipe: dubRecipe }),
    config: FALLBACK_CONFIG,
    models: EMPTY_MODELS,
    onJobUpdated: vi.fn(),
    onError: vi.fn(),
  }))));
  const dubHeadings = getHeadings();
  expect(dubHeadings.filter((h) => h.startsWith('3.'))).toHaveLength(1);
  expect(dubHeadings.filter((h) => h.startsWith('4.'))).toHaveLength(1);
  expect(dubHeadings).toContain('3. 参考声音上传 & 实时克隆试听');
  expect(dubHeadings).toContain('4. 视频模型与分辨率（可选覆盖）');
  expect(container.textContent).toContain('支持 4–60 秒原视频编辑（超过 15 秒在步骤②自动分段），保留原声与背景，本地预分析免费');

  // sourceEdit + keep_original (audio card hidden): exactly one 3. and no 4.
  const keepRecipe = { ...dubRecipe, audioMix: { ...dubRecipe.audioMix, mode: 'keep_original' as const } };
  act(() => root.render(createElement(ConfirmDialogProvider, null, createElement(Step1Inputs, {
    job: makeJob({ id: 'job-p0-keep', anchorStrategy: 'source_edit', recipe: keepRecipe }),
    config: FALLBACK_CONFIG,
    models: EMPTY_MODELS,
    onJobUpdated: vi.fn(),
    onError: vi.fn(),
  }))));
  const keepHeadings = getHeadings();
  expect(keepHeadings.filter((h) => h.startsWith('3.'))).toHaveLength(1);
  expect(keepHeadings.filter((h) => h.startsWith('4.'))).toHaveLength(0);
  expect(keepHeadings).toContain('3. 视频模型与分辨率（可选覆盖）');
  expect(keepHeadings).not.toContain('3. 参考声音上传 & 实时克隆试听');

  // sourceEdit without recipe keeps 4–15s copy
  act(() => root.render(createElement(ConfirmDialogProvider, null, createElement(Step1Inputs, {
    job: makeJob({ id: 'job-p0-legacy', anchorStrategy: 'source_edit', recipe: null }),
    config: FALLBACK_CONFIG,
    models: EMPTY_MODELS,
    onJobUpdated: vi.fn(),
    onError: vi.fn(),
  }))));
  expect(container.textContent).toContain('支持 4–15 秒原视频整段直编，保留原声与背景，本地预分析免费');
});
