// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { GroupedModels, JobEvent, JobRecord, QualityReport, WorkbenchPublicConfig } from '../../../shared/types.ts';
import { EMPTY_MODELS, FALLBACK_CONFIG } from '../api.ts';
import { QualityReview } from '../components/QualityReview.tsx';
import { RightPreviewPanel } from '../components/RightPreviewPanel.tsx';
import { ModelPicker, SettingsDrawer } from '../components/SettingsDrawer.tsx';
import { SidebarJobs } from '../components/SidebarJobs.tsx';
import { Step1Inputs } from '../components/Step1Inputs.tsx';
import { Step2ReviewPlan } from '../components/Step2ReviewPlan.tsx';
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
    id: 'job-w2',
    title: 'Wave 2 测试任务',
    status: 'completed',
    stage: 'done',
    autoRun: false,
    topic: '',
    trimStartSec: 0,
    trimEndSec: 10,
    refVideoDurationSec: 25,
    anchorStrategy: 'source_edit',
    editTarget: 'person',
    voiceMode: 'native_host',
    refAudioText: '',
    models: { llm: '', image: '', video: 'vid-a', videoResolution: '480P', tts: '' },
    plan: {
      referenceDurationSec: 10,
      shotCount: 1,
      anchorPrompt: '',
      hasSplitScreen: false,
      beats: [],
      shots: [{ id: 'source-edit', kind: 'host_talk', seconds: 10, aspect: '9:16', prompt: 'replace host' }],
      portraitEdit: true,
      editInputKey: 'k1',
      planVersion: 'v1',
      aspect: '9:16',
      director: {
        mode: 'local',
        summary: '',
        scenes: [{ startSec: 0, endSec: 10, sampleSec: 2, action: '', preserve: '', risk: '转头' }],
      },
    },
    estimate: null,
    assets: [
      { id: 'a-vid', jobId: 'job-w2', role: 'ref_video', filename: 'src.mp4', relPath: 'inputs/src.mp4', mime: 'video/mp4', sizeBytes: 1024, url: '/src.mp4', createdAt: now },
      { id: 'a-clip', jobId: 'job-w2', role: 'ref_clip', filename: 'trim.mp4', relPath: 'inputs/trim.mp4', mime: 'video/mp4', sizeBytes: 1024, url: '/trim.mp4', createdAt: now },
      { id: 'a-img', jobId: 'job-w2', role: 'person_image', filename: 'face.png', relPath: 'inputs/face.png', mime: 'image/png', sizeBytes: 512, url: '/face.png', createdAt: now },
    ],
    result: {
      outputMp4Url: '/out.mp4',
      refClipMp4Url: '/clip.mp4',
      quality: {
        status: 'needs_review',
        checkedAt: now,
        reasons: ['请确认转头帧'],
        canApprove: true,
        artifactHash: 'hash-w2',
        composite: 0.86,
        cuts: { reference: 2, actual: 2, matched: 2 },
        dimensions: { picture: 0.88, colour: 0.84, motion: 0.85, camera: 0.82, transitions: 0.9, rhythm: 0.87, structure: 0.89 },
        shots: [{ shot: 1, fromSec: 0, toSec: 10, atSec: 2, score: 0.86, scores: {}, status: 'needs_review' }],
        issues: [{ shot: 1, fromSec: 0, toSec: 10, atSec: 2, reason: '转头帧差异' }],
      },
    },
    errorMessage: null,
    workDir: '',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

it('surfaces approve, edit, and Studio actions directly on DirectorDelivery while keeping QualityReview collapsed', () => {
  const onGoStep = vi.fn();
  act(() => root.render(createElement(Step4Deliver, { job: makeJob(), onGoStep, onError: vi.fn() })));

  const actionBar = container.querySelector('.wb-director-actions')!;
  expect(actionBar).not.toBeNull();
  expect(actionBar.closest('details')).toBeNull();
  const labels = Array.from(actionBar.querySelectorAll('button'), (b) => b.textContent?.trim());
  expect(labels).toContain('人工验收通过');
  expect(labels).toContain('返回②修改整段编辑指令');
  expect(labels).toContain('在 Studio 精修 ↗');

  const details = container.querySelector('[aria-label="成片质检"]')!.closest('details')!;
  expect(details.open).toBe(false);

  act(() => Array.from(actionBar.querySelectorAll('button')).find((b) => b.textContent?.includes('返回②'))!.click());
  expect(onGoStep).toHaveBeenCalledWith(2);
});

it('supports SidebarJobs split + 新建 menu for remake and portrait jobs', () => {
  const onCreate = vi.fn();
  act(() => root.render(createElement(SidebarJobs, {
    jobs: [],
    activeJobId: null,
    onSelect: vi.fn(),
    onCreate,
    onDelete: vi.fn(),
  })));

  act(() => Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim() === '+ 新建')!.click());
  expect(onCreate).toHaveBeenLastCalledWith('remake');

  const toggle = container.querySelector<HTMLButtonElement>('button[aria-label="选择新建任务类型"]')!;
  act(() => toggle.click());
  expect(toggle.getAttribute('aria-expanded')).toBe('true');

  const portraitItem = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'))
    .find((b) => b.textContent?.includes('一键换人'))!;
  act(() => portraitItem.click());
  expect(onCreate).toHaveBeenLastCalledWith('portrait');
  expect(container.querySelector('[role="menu"]')).toBeNull();

  act(() => toggle.click());
  expect(container.querySelector('[role="menu"]')).not.toBeNull();
  act(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
  expect(container.querySelector('[role="menu"]')).toBeNull();
});

it('unifies Step 1 mode switcher and shows inline trim sliders inside DirectorStart for >15s clips', () => {
  const job = makeJob({ status: 'draft', stage: 'upload', plan: null, result: null, trimStartSec: 0, trimEndSec: 20, refVideoDurationSec: 25 });
  act(() => root.render(createElement(Step1Inputs, {
    directorDefault: true,
    job,
    config: FALLBACK_CONFIG,
    models: EMPTY_MODELS,
    onJobUpdated: vi.fn(),
    onError: vi.fn(),
  })));

  expect(container.querySelector('[aria-label="创作模式"]')).not.toBeNull();
  expect(container.querySelector('[aria-label="复刻方式"]')).toBeNull();
  expect(container.querySelector('#step1-remake')).not.toBeNull();
  expect(container.querySelector('#step1-source-edit')).not.toBeNull();
  expect(container.querySelector('#dir-trim-start')).not.toBeNull();
  expect(container.querySelector('#dir-trim-end')).not.toBeNull();
});

it('exposes video model/resolution pickers in Step 2 for source_edit jobs and applies PortraitModel suggestion', async () => {
  const catalog: GroupedModels = {
    ...EMPTY_MODELS,
    video: ['vid-a', 'vid-editor'],
    all: ['vid-a', 'vid-editor'],
    meta: {
      'vid-a': { available: true, outputModality: 'video', inputModalities: ['image', 'video'], supportsRealPersonAssets: true, supportedResolutions: ['480P'] },
      'vid-editor': { available: true, outputModality: 'video', inputModalities: ['image', 'video'], supportsRealPersonAssets: true, supportsVideoEdit: true, supportedResolutions: ['720P'], maxDurationSec: 15 },
    },
  };
  const request = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/plan') && init?.method === 'PATCH') return Response.json({ job: makeJob() });
    return Response.json({ job: makeJob({ models: { ...makeJob().models, video: 'vid-editor', videoResolution: '720P' } }) });
  });
  vi.stubGlobal('fetch', request);

  act(() => root.render(createElement(Step2ReviewPlan, {
    job: makeJob({
      status: 'awaiting_confirm',
      stage: 'plan',
      plan: {
        ...makeJob().plan!,
        editTrack: { label: 1, fps: 24, points: [{ t: 0, box: [0.1, 0.1, 0.4, 0.6], others: [] }] },
      },
    }),
    config: { ...FALLBACK_CONFIG, baseUrl: 'https://example.invalid', hasApiKey: true },
    models: catalog,
    onJobUpdated: vi.fn(),
    onError: vi.fn(),
  })));

  expect(container.querySelector('#step2-model-video')).not.toBeNull();
  expect(container.querySelector('#step2-video-resolution')).not.toBeNull();

  await act(async () => Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('核对换人费用'))!.click());
  const applyBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'))
    .find((b) => b.textContent?.includes('应用 vid-editor · 720P'))!;
  expect(applyBtn).toBeTruthy();
  await act(async () => applyBtn.click());
  expect(request.mock.calls.map(([url, init]) => [url, init?.method, init?.body])).toContainEqual([
    '/api/jobs/job-w2',
    'PATCH',
    JSON.stringify({ models: { video: 'vid-editor', videoResolution: '720P' } }),
  ]);
});

it('hides empty RightPreviewPanel, collapses duplicate media on Step 4, filters logs, and dims stale errors', () => {
  act(() => root.render(createElement(RightPreviewPanel, { job: null, events: [], step: 1 })));
  expect(container.innerHTML).toBe('');

  const events: JobEvent[] = [
    { id: 1, jobId: 'job-w2', level: 'error', stage: 'plan', message: '旧轮失败错误', createdAt: '2026-12-25T10:00:00Z' },
    { id: 2, jobId: 'job-w2', level: 'info', stage: 'trim', message: '正在裁切参考片段 0.0s - 10.0s...', createdAt: '2026-12-25T10:01:00Z' },
    { id: 3, jobId: 'job-w2', level: 'info', stage: 'done', message: '本轮已完成', createdAt: '2026-12-25T10:02:00Z' },
  ];
  act(() => root.render(createElement(RightPreviewPanel, { job: makeJob(), events, step: 4 })));

  expect(container.querySelector('video')).toBeNull();
  expect(container.querySelector('.wb-log-divider')?.textContent).toContain('新一轮运行');
  expect(container.querySelector('.wb-log-stale')?.textContent).toContain('[错误] [plan] 旧轮失败错误');

  const issuesBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('.wb-log-filter-btn'))
    .find((b) => b.textContent?.includes('警报'))!;
  act(() => issuesBtn.click());
  const logBody = container.querySelector('#wb-logs-body')!;
  expect(logBody.textContent).toContain('旧轮失败错误');
  expect(logBody.textContent).not.toContain('本轮已完成');
});

it('renders plain-language QualityReview summary and collapses technical metrics by default', () => {
  const report = makeJob().result!.quality as QualityReport;
  act(() => root.render(createElement(QualityReview, {
    report,
    disabled: false,
    pending: null,
    onCheck: vi.fn(),
    onSeek: vi.fn(),
  })));

  expect(container.querySelector('.wb-quality-summary')?.textContent).toContain('有 1 个镜头建议人工快速复核');
  const tech = container.querySelector<HTMLDetailsElement>('.wb-quality-tech')!;
  expect(tech).not.toBeNull();
  expect(tech.open).toBe(false);

  const missingReport: QualityReport = {
    status: 'needs_review',
    checkedAt: '2026-12-25T10:00:00Z',
    reasons: ['缺少对比证据'],
    shots: [],
    issues: [{ shot: 9, fromSec: 1, toSec: 2, reason: '独立待定位问题' }],
  };
  act(() => root.render(createElement(QualityReview, {
    report: missingReport,
    disabled: false,
    pending: null,
    onCheck: vi.fn(),
    onSeek: vi.fn(),
  })));
  expect(container.querySelector('.wb-quality-summary')?.textContent).toContain('暂不可人工验收');
  expect(container.querySelector('.wb-quality-issues')?.closest('details')).toBeNull();
});

it('blocks DirectorStart submit and vision consent while trim is dirty, and supports ArrowRight focus across role=group mode cards', () => {
  const job = makeJob({
    status: 'draft',
    stage: 'upload',
    plan: null,
    result: null,
    trimStartSec: 0,
    trimEndSec: 15,
    refVideoDurationSec: 25,
  });
  const catalog: GroupedModels = {
    ...EMPTY_MODELS,
    llm: ['vlm-1'],
    video: ['vid-1'],
    all: ['vlm-1', 'vid-1'],
    directorScope: 'frames',
    meta: {
      'vlm-1': { available: true, supportsJsonMode: true, inputModalities: ['image'], outputModality: 'text' },
      'vid-1': { available: true, outputModality: 'video', inputModalities: ['image', 'video'], supportsRealPersonAssets: true, supportsVideoEdit: true, supportedResolutions: ['480P'], maxDurationSec: 15 },
    },
  };
  act(() => root.render(createElement(Step1Inputs, {
    directorDefault: true,
    job,
    config: { ...FALLBACK_CONFIG, baseUrl: 'https://example.invalid', hasApiKey: true },
    models: catalog,
    onJobUpdated: vi.fn(),
    onError: vi.fn(),
  })));
  expect(container.querySelector('[aria-label="创作模式"]')?.getAttribute('role')).toBe('radiogroup');
  const remakeRadio = container.querySelector<HTMLInputElement>('#step1-remake')!;
  remakeRadio.focus();
  act(() => remakeRadio.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })));
  expect(document.activeElement?.id).toBe('step1-portrait');

  const endSlider = container.querySelector<HTMLInputElement>('#dir-trim-end')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(endSlider, '10');
    endSlider.dispatchEvent(new Event('input', { bubbles: true }));
    endSlider.dispatchEvent(new Event('change', { bubbles: true }));
  });
  expect(container.querySelector<HTMLInputElement>('#director-vision')?.disabled).toBe(true);
  expect(container.querySelector<HTMLButtonElement>('.dir-start-btn')?.disabled).toBe(true);
});

it('prevents Enter in ModelPicker search from submitting SettingsDrawer form and clears stale filter on custom mode', () => {
  const many = Array.from({ length: 15 }, (_, i) => `model-${String(i).padStart(2, '0')}`);
  const catalog: GroupedModels = { ...EMPTY_MODELS, video: many, all: many };
  const fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  act(() => root.render(createElement(SettingsDrawer, {
    config: { ...FALLBACK_CONFIG, baseUrl: 'https://example.invalid', hasApiKey: true, maskedApiKey: 'sk-***' },
    models: catalog,
    onClose: vi.fn(),
    onSaved: vi.fn(),
  })));
  const search = container.querySelector<HTMLInputElement>('input[aria-label="settings-model-video 搜索模型"]')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, 'model-14');
    search.dispatchEvent(new Event('input', { bubbles: true }));
    search.dispatchEvent(new Event('change', { bubbles: true }));
  });
  fetchMock.mockClear();
  const enterEvt = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
  act(() => search.dispatchEvent(enterEvt));
  expect(enterEvt.defaultPrevented).toBe(true);
  expect(fetchMock).not.toHaveBeenCalled();

  const sel = container.querySelector<HTMLSelectElement>('#settings-model-video')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(sel, '__popost_custom_model__');
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const opts = Array.from(container.querySelectorAll('#settings-model-video option'), (o) => (o as HTMLOptionElement).value);
  expect(opts).toContain('model-01');
  expect(opts).toContain('model-14');
});

it('wraps SettingsDrawer in a form with password toggle, inline key-clear confirm, and searchable ModelPicker', async () => {
  const prevConfirm = Object.getOwnPropertyDescriptor(window, 'confirm');
  const confirmSpy = vi.fn(() => false);
  Object.defineProperty(window, 'confirm', { configurable: true, writable: true, value: confirmSpy });
  try {
    const many = Array.from({ length: 15 }, (_, i) => `model-${String(i).padStart(2, '0')}`);
    const catalog: GroupedModels = { ...EMPTY_MODELS, video: many, all: many };
    const cfg: WorkbenchPublicConfig = {
      ...FALLBACK_CONFIG,
      baseUrl: 'https://example.invalid',
      hasApiKey: true,
      maskedApiKey: 'sk-***123',
    };

    act(() => root.render(createElement(SettingsDrawer, {
      config: cfg,
      models: catalog,
      onClose: vi.fn(),
      onSaved: vi.fn(),
    })));

    expect(container.querySelector('form.wb-drawer-form')).not.toBeNull();
    const keyInput = container.querySelector<HTMLInputElement>('#settings-api-key')!;
    expect(keyInput.type).toBe('password');
    const toggleBtn = container.querySelector<HTMLButtonElement>('button[aria-label="显示 API Key"]')!;
    act(() => toggleBtn.click());
    expect(keyInput.type).toBe('text');

    const clearBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim() === '清除已存 API Key')!;
    act(() => clearBtn.click());
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(container.textContent).toContain('确认清除');

    const saveBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim() === '保存配置')!;
    expect(saveBtn.className).not.toContain('wb-btn-primary');

    const search = container.querySelector<HTMLInputElement>('input[aria-label="settings-model-video 搜索模型"]')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, 'model-14');
      search.dispatchEvent(new Event('input', { bubbles: true }));
      search.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(container.querySelector('.wb-model-search-count')?.textContent).toContain('1/15');
    const opts = Array.from(container.querySelectorAll('#settings-model-video option'), (o) => (o as HTMLOptionElement).value);
    expect(opts).toContain('model-14');
    expect(opts).not.toContain('model-01');

    // Verify standalone ModelPicker preserves currently selected value during filtering
    act(() => root.render(createElement(ModelPicker, {
      id: 'pick-keep',
      value: 'model-01',
      primaryOptions: many,
      allOptions: many,
      onChange: vi.fn(),
    })));
    const pSearch = container.querySelector<HTMLInputElement>('input[aria-label="pick-keep 搜索模型"]')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(pSearch, 'model-14');
      pSearch.dispatchEvent(new Event('input', { bubbles: true }));
      pSearch.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const pOpts = Array.from(container.querySelectorAll('#pick-keep option'), (o) => (o as HTMLOptionElement).value);
    expect(pOpts).toContain('model-01');
    expect(pOpts).toContain('model-14');
  } finally {
    if (prevConfirm) {
      Object.defineProperty(window, 'confirm', prevConfirm);
    } else {
      Reflect.deleteProperty(window, 'confirm');
    }
  }
});
