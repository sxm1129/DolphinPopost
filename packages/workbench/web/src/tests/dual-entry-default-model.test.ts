// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { selectionContext, type GroupedModels, type JobRecord, type WorkbenchPublicConfig } from '../../../shared/types.ts';
import { App } from '../App.tsx';
import { DEFAULT_JOB_TITLE, EMPTY_MODELS, FALLBACK_CONFIG } from '../api.ts';
import { DirectorStart } from '../components/DirectorStart.tsx';
import { EditPreflightReview } from '../components/EditPreflightReview.tsx';
import { SettingsDrawer } from '../components/SettingsDrawer.tsx';
import { Step1Inputs } from '../components/Step1Inputs.tsx';
import { computeConfirmBlockers, Step2ReviewPlan } from '../components/Step2ReviewPlan.tsx';
import { Step3Progress } from '../components/Step3Progress.tsx';

let container: HTMLElement;
let root: Root;

function makeConfig(overrides: Partial<WorkbenchPublicConfig> = {}): WorkbenchPublicConfig {
  return {
    ...FALLBACK_CONFIG,
    baseUrl: 'https://maas.example.test',
    hasApiKey: true,
    maskedApiKey: 'sk-***',
    defaults: { llm: '', image: '', video: '', videoResolution: '480P', tts: '' },
    tools: {
      cliBuilt: true,
      ffmpeg: true,
      genAdapter: true,
      ttsAdapter: true,
      asr: false,
      ocr: false,
      vision: false,
    },
    ...overrides,
  };
}

function makeJob(overrides: Partial<JobRecord> = {}): JobRecord {
  return {
    id: 'job-1',
    title: '测试任务',
    status: 'draft',
    stage: 'upload',
    autoRun: false,
    topic: '',
    trimStartSec: 0,
    trimEndSec: 8,
    refVideoDurationSec: 12,
    anchorStrategy: 'faithful_bg',
    voiceMode: 'native_host',
    refAudioText: '',
    models: { llm: '', image: '', video: '', videoResolution: '480P', tts: '' },
    plan: null,
    estimate: null,
    result: null,
    errorMessage: null,
    workDir: '/tmp/job-1',
    createdAt: '2026-12-20T00:00:00Z',
    updatedAt: '2026-12-20T00:00:00Z',
    assets: [],
    ...overrides,
  };
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('confirm', vi.fn(() => true));
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe('dual entry cards, metadata default video model & P2 UI regressions', () => {
  it('renders dual entry cards in App empty state and creates shot-by-shot vs portrait jobs cleanly', async () => {
    const defaultVid = 'provider/video-default';
    const catalog: GroupedModels = {
      ...EMPTY_MODELS,
      video: [defaultVid],
      all: [defaultVid],
      meta: { [defaultVid]: { available: true, isDefault: true } },
    };
    const jobs: JobRecord[] = [];
    const request = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/config') return Response.json(makeConfig());
      if (url === '/api/maas/models') return Response.json(catalog);
      if (url.startsWith('/api/jobs') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body));
        const created = makeJob({
          id: `job-${jobs.length + 1}`,
          title: body.title ?? DEFAULT_JOB_TITLE,
          anchorStrategy: body.anchorStrategy ?? 'faithful_bg',
          editTarget: body.editTarget,
          voiceMode: body.voiceMode ?? 'native_host',
          models: { ...makeConfig().defaults, ...body.models },
        });
        jobs.unshift(created);
        return Response.json({ job: created });
      }
      return Response.json({ jobs, total: jobs.length });
    });
    vi.stubGlobal('fetch', request);
    vi.stubGlobal('EventSource', class extends EventTarget { close() {} });

    await act(async () => root.render(createElement(App)));
    expect(container.textContent).toContain('按镜头爆款复刻');
    expect(container.textContent).toContain('一键换人');

    // Primary entry: creates shot-by-shot remake task (not hijacked into DirectorStart)
    const remakeBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('新建爆款复刻任务'),
    );
    await act(async () => remakeBtn!.click());
    expect(container.querySelector('#step1-topic')).not.toBeNull();
    expect(container.querySelector('section[aria-label="AI 导演"]')).toBeNull();

    const postBodies = request.mock.calls
      .filter(([url, init]) => url === '/api/jobs' && init?.method === 'POST')
      .map(([, init]) => JSON.parse(String(init!.body)));
    expect(postBodies[0]).toEqual({ title: DEFAULT_JOB_TITLE, models: { video: defaultVid } });
  });

  it('creates an explicit portrait task from the second empty-state entry card and opens DirectorStart', async () => {
    const defaultVid = 'provider/video-default';
    const catalog: GroupedModels = {
      ...EMPTY_MODELS,
      video: [defaultVid],
      all: [defaultVid],
      meta: { [defaultVid]: { available: true, isDefault: true } },
    };
    const request = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/config') return Response.json(makeConfig());
      if (url === '/api/maas/models') return Response.json(catalog);
      if (url === '/api/jobs' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body));
        return Response.json({
          job: makeJob({
            id: 'job-portrait',
            title: body.title,
            anchorStrategy: body.anchorStrategy,
            editTarget: body.editTarget,
            voiceMode: body.voiceMode,
            models: { ...makeConfig().defaults, ...body.models },
          }),
        });
      }
      return Response.json({ jobs: [], total: 0 });
    });
    vi.stubGlobal('fetch', request);
    vi.stubGlobal('EventSource', class extends EventTarget { close() {} });

    await act(async () => root.render(createElement(App)));
    const portraitBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('新建一键换人任务'),
    );
    await act(async () => portraitBtn!.click());
    expect(container.querySelector('section[aria-label="AI 导演"]')).not.toBeNull();
    const postCall = request.mock.calls.find(([url, init]) => url === '/api/jobs' && init?.method === 'POST');
    expect(JSON.parse(String(postCall![1]!.body))).toEqual({
      title: '一键换人任务',
      anchorStrategy: 'source_edit',
      editTarget: 'person',
      voiceMode: 'native_host',
      models: { video: defaultVid },
    });
  });

  it('auto-selects and persists platform-default video + compatible resolution on initial SettingsDrawer connect', async () => {
    const defaultVid = 'provider/video-default';
    const initialCfg = makeConfig({ baseUrl: '', hasApiKey: false });
    const savedInitial = makeConfig();
    const savedWithDefault = makeConfig({
      defaults: { llm: '', image: '', video: defaultVid, videoResolution: '720P', tts: '' },
    });
    const catalog: GroupedModels = {
      ...EMPTY_MODELS,
      video: [defaultVid],
      all: [defaultVid],
      meta: { [defaultVid]: { available: true, isDefault: true, supportedResolutions: ['720P', '1080P'] } },
    };

    const putPayloads: unknown[] = [];
    let putCount = 0;
    const request = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/config' && init?.method === 'PUT') {
        putPayloads.push(JSON.parse(String(init.body)));
        putCount += 1;
        return Response.json(putCount === 1 ? savedInitial : savedWithDefault);
      }
      if (url === '/api/maas/models') return Response.json(catalog);
      return Response.json({});
    });
    vi.stubGlobal('fetch', request);

    const onSaved = vi.fn();
    const onClose = vi.fn();
    act(() =>
      root.render(
        createElement(SettingsDrawer, {
          config: initialCfg,
          models: EMPTY_MODELS,
          onClose,
          onSaved,
        }),
      ),
    );

    const urlInput = container.querySelector<HTMLInputElement>('#settings-base-url')!;
    const keyInput = container.querySelector<HTMLInputElement>('#settings-api-key')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        urlInput,
        'https://maas.example.test',
      );
      urlInput.dispatchEvent(new Event('input', { bubbles: true }));
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(keyInput, 'sk-new-key');
      keyInput.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const saveBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === '保存配置');
    await act(async () => saveBtn!.click());

    expect(putPayloads).toEqual([
      { baseUrl: 'https://maas.example.test', apiKey: 'sk-new-key' },
      { defaults: { video: defaultVid, videoResolution: '720P' } },
    ]);
    expect(onSaved).toHaveBeenLastCalledWith(savedWithDefault, catalog, 'connected', '');
    expect(container.textContent).toContain(`已连接并自动设为默认视频模型 ${defaultVid}`);
  });

  it('auto-selects all 4 default model groups (isDefault priority + sole available fallback for llm/image/tts) on initial connect', async () => {
    const initialCfg = makeConfig({ baseUrl: '', hasApiKey: false });
    const savedInitial = makeConfig();
    const expectedDefaults = {
      llm: 'provider/llm-sole',
      image: 'provider/img-default',
      video: 'provider/video-default',
      videoResolution: '720P' as const,
      tts: 'provider/tts-default',
    };
    const savedWithAll = makeConfig({ defaults: expectedDefaults });
    const catalog: GroupedModels = {
      llm: ['provider/llm-sole'],
      image: ['provider/img-other', 'provider/img-default'],
      video: ['provider/video-other', 'provider/video-default'],
      tts: ['provider/tts-default', 'provider/tts-other'],
      all: [
        'provider/llm-sole',
        'provider/img-other',
        'provider/img-default',
        'provider/video-other',
        'provider/video-default',
        'provider/tts-default',
        'provider/tts-other',
      ],
      meta: {
        'provider/llm-sole': { available: true },
        'provider/img-other': { available: true },
        'provider/img-default': { available: true, isDefault: true },
        'provider/video-other': { available: true },
        'provider/video-default': { available: true, isDefault: true, supportedResolutions: ['720P', '1080P'] },
        'provider/tts-default': { available: true, isDefault: true },
        'provider/tts-other': { available: true },
      },
    };
    const putPayloads: unknown[] = [];
    let putCount = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === '/api/config' && init?.method === 'PUT') {
          putPayloads.push(JSON.parse(String(init.body)));
          putCount += 1;
          return Response.json(putCount === 1 ? savedInitial : savedWithAll);
        }
        if (url === '/api/maas/models') return Response.json(catalog);
        return Response.json({});
      }),
    );

    const onSaved = vi.fn();
    const onClose = vi.fn();
    act(() =>
      root.render(
        createElement(SettingsDrawer, {
          config: initialCfg,
          models: EMPTY_MODELS,
          onClose,
          onSaved,
        }),
      ),
    );
    const urlInput = container.querySelector<HTMLInputElement>('#settings-base-url')!;
    const keyInput = container.querySelector<HTMLInputElement>('#settings-api-key')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        urlInput,
        'https://maas.example.test',
      );
      urlInput.dispatchEvent(new Event('input', { bubbles: true }));
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(keyInput, 'sk-new-key');
      keyInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const saveBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === '保存配置');
    await act(async () => saveBtn!.click());

    expect(putPayloads).toEqual([
      { baseUrl: 'https://maas.example.test', apiKey: 'sk-new-key' },
      { defaults: expectedDefaults },
    ]);
    expect(onSaved).toHaveBeenLastCalledWith(savedWithAll, catalog, 'connected', '');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('auto-binds platform-default video before analyze in Step1Inputs and falls back cleanly in DirectorStart', async () => {
    const defaultVid = 'provider/video-default';
    const catalog: GroupedModels = {
      ...EMPTY_MODELS,
      video: [defaultVid],
      all: [defaultVid],
      meta: { [defaultVid]: { available: true, isDefault: true } },
    };
    const job = makeJob({
      assets: [
        {
          id: 'ref-1',
          jobId: 'job-1',
          role: 'ref_video',
          filename: 'clip.mp4',
          relPath: 'inputs/clip.mp4',
          mime: 'video/mp4',
          sizeBytes: 1024,
          url: '/api/jobs/job-1/assets/ref-1',
          createdAt: '2026-12-20T00:00:00Z',
        },
      ],
    });
    const request = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/jobs/job-1' && init?.method === 'PATCH') {
        const body = JSON.parse(String(init.body));
        return Response.json({ job: { ...job, models: { ...job.models, ...body.models } } });
      }
      if (url === '/api/jobs/job-1/analyze') {
        return Response.json({ job: { ...job, status: 'analyzing' } });
      }
      return Response.json({ job });
    });
    vi.stubGlobal('fetch', request);

    act(() =>
      root.render(
        createElement(Step1Inputs, {
          job,
          config: makeConfig(),
          models: catalog,
          onJobUpdated: vi.fn(),
          onError: vi.fn(),
        }),
      ),
    );

    const analyzeBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('开始本地拆解'),
    );
    await act(async () => analyzeBtn!.click());
    expect(request.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
      ['/api/jobs/job-1', 'PATCH'],
      ['/api/jobs/job-1/analyze', 'POST'],
    ]);
    expect(JSON.parse(String(request.mock.calls[0]![1]!.body))).toEqual({
      models: { video: defaultVid },
    });

    const portraitCard = container.querySelector<HTMLInputElement>('#step1-portrait');
    await act(async () => portraitCard!.click());
    expect(request.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
      ['/api/jobs/job-1', 'PATCH'],
      ['/api/jobs/job-1/analyze', 'POST'],
      ['/api/jobs/job-1', 'PATCH'],
    ]);
    expect(JSON.parse(String(request.mock.calls[2]![1]!.body))).toEqual({
      anchorStrategy: 'source_edit',
      voiceMode: 'native_host',
      editTarget: 'person',
    });
    const directorSelect = container.querySelector<HTMLSelectElement>('#director-video');
    expect(directorSelect?.value).toBe(defaultVid);
    expect(container.textContent).toContain('平台默认视频模型');
  });

  it('does not clobber recovered video default on SettingsDrawer refresh and preserves explicit clear across saves', async () => {
    const defaultVid = 'provider/video-default';
    const savedOnDisk = makeConfig({
      defaults: { llm: 'llm-1', image: 'img-1', video: 'provider/video-alt', videoResolution: '1080P', tts: 'tts-1' },
    });
    const catalog: GroupedModels = {
      ...EMPTY_MODELS,
      video: [defaultVid, 'provider/video-alt'],
      all: [defaultVid, 'provider/video-alt'],
      meta: { [defaultVid]: { available: true, isDefault: true, supportedResolutions: ['720P', '1080P'] } },
    };

    const request = vi.fn(async (url: string) => {
      if (url === '/api/config') return Response.json(savedOnDisk);
      if (url === '/api/maas/models') return Response.json(catalog);
      return Response.json({});
    });
    vi.stubGlobal('fetch', request);

    act(() =>
      root.render(
        createElement(SettingsDrawer, {
          config: FALLBACK_CONFIG,
          models: EMPTY_MODELS,
          configLoadFailed: true,
          onClose: vi.fn(),
          onSaved: vi.fn(),
        }),
      ),
    );

    const refreshBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('刷新'));
    await act(async () => refreshBtn!.click());
    expect(container.querySelector<HTMLSelectElement>('#settings-model-video')?.value).toBe('provider/video-alt');
    expect(container.querySelector<HTMLSelectElement>('#settings-video-resolution')?.value).toBe('1080P');

    // Explicit clear of video default must survive a second save in the same open drawer
    const clearedCfg = makeConfig({
      defaults: { llm: 'llm-1', image: 'img-1', video: '', videoResolution: '1080P', tts: 'tts-1' },
    });
    const putBodies: unknown[] = [];
    const requestClear = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/config' && init?.method === 'PUT') {
        putBodies.push(JSON.parse(String(init.body)));
        return Response.json(clearedCfg);
      }
      if (url === '/api/maas/models') return Response.json(catalog);
      return Response.json({});
    });
    vi.stubGlobal('fetch', requestClear);

    act(() =>
      root.render(
        createElement(SettingsDrawer, {
          config: savedOnDisk,
          models: catalog,
          onClose: vi.fn(),
          onSaved: vi.fn(),
        }),
      ),
    );
    const videoSelect = container.querySelector<HTMLSelectElement>('#settings-model-video')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(videoSelect, '');
      videoSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const saveBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === '保存配置')!;
    await act(async () => saveBtn.click());
    const resSelect = container.querySelector<HTMLSelectElement>('#settings-video-resolution')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(resSelect, '720P');
      resSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => saveBtn.click());
    expect(putBodies).toEqual([
      { defaults: { video: '' } },
      { defaults: { videoResolution: '720P' } },
    ]);
  });

  it('P2-4: preserves explicitly cleared defaults.video across reopen AND configLoadFailed recovery on refresh/save', async () => {
    const defaultVid = 'provider/video-default';
    const clearedOnDisk = makeConfig({
      defaults: { llm: 'llm-1', image: 'img-1', video: '', videoResolution: '1080P', tts: 'tts-1' },
    });
    const catalog: GroupedModels = {
      ...EMPTY_MODELS,
      llm: ['llm-1', 'llm-2'],
      video: [defaultVid, 'provider/video-alt'],
      all: ['llm-1', 'llm-2', defaultVid, 'provider/video-alt'],
      meta: { [defaultVid]: { available: true, isDefault: true, supportedResolutions: ['720P', '1080P'] } },
    };

    const putBodies: unknown[] = [];
    const request = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/config' && init?.method === 'PUT') {
        const body = JSON.parse(String(init.body));
        putBodies.push(body);
        return Response.json({
          ...clearedOnDisk,
          defaults: { ...clearedOnDisk.defaults, ...body.defaults },
        });
      }
      if (url === '/api/config') return Response.json(clearedOnDisk);
      if (url === '/api/maas/models') return Response.json(catalog);
      return Response.json({});
    });
    vi.stubGlobal('fetch', request);

    // Case A: Reopened SettingsDrawer with cleared defaults.video === ""
    act(() =>
      root.render(
        createElement(SettingsDrawer, {
          config: clearedOnDisk,
          models: catalog,
          onClose: vi.fn(),
          onSaved: vi.fn(),
        }),
      ),
    );

    const refreshBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('刷新'))!;
    await act(async () => refreshBtn.click());
    expect(container.querySelector<HTMLSelectElement>('#settings-model-video')?.value).toBe('');

    const llmSelect = container.querySelector<HTMLSelectElement>('#settings-model-llm')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(llmSelect, 'llm-2');
      llmSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const saveBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === '保存配置')!;
    await act(async () => saveBtn.click());
    expect(putBodies).toEqual([{ defaults: { llm: 'llm-2' } }]);

    // Case B: configLoadFailed=true recovers configured gateway whose defaults.video === ""
    putBodies.length = 0;
    act(() => root.unmount());
    root = createRoot(container);
    act(() =>
      root.render(
        createElement(SettingsDrawer, {
          config: FALLBACK_CONFIG,
          models: EMPTY_MODELS,
          configLoadFailed: true,
          onClose: vi.fn(),
          onSaved: vi.fn(),
        }),
      ),
    );
    const recoverRefreshBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('刷新'))!;
    await act(async () => recoverRefreshBtn.click());
    expect(container.querySelector<HTMLSelectElement>('#settings-model-video')?.value).toBe('');

    const recoverLlm = container.querySelector<HTMLSelectElement>('#settings-model-llm')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(recoverLlm, 'llm-2');
      recoverLlm.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const recoverSaveBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === '保存配置')!;
    await act(async () => recoverSaveBtn.click());
    expect(putBodies).toEqual([{ defaults: { llm: 'llm-2' } }]);
  });

  it('[R1-3] App.handleCreateJob does not override user defaults before GET /api/config resolves', async () => {
    const defaultVid = 'provider/video-default';
    const catalog: GroupedModels = {
      ...EMPTY_MODELS,
      video: [defaultVid, 'user/custom-vid'],
      all: [defaultVid, 'user/custom-vid'],
      meta: { [defaultVid]: { available: true, isDefault: true, supportedResolutions: ['720P'] } },
    };
    const postedBodies: unknown[] = [];
    vi.stubGlobal(
      'EventSource',
      class {
        addEventListener() {}
        close() {}
      },
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === '/api/config') {
          // Keep GET /api/config pending while user clicks "+ 新建"
          return await new Promise<Response>(() => {});
        }
        if (url === '/api/jobs' && init?.method === 'POST') {
          postedBodies.push(JSON.parse(String(init.body)));
          return Response.json({ job: makeJob({ models: { llm: '', image: '', video: 'user/custom-vid', videoResolution: '1080P', tts: '' } }) });
        }
        if (url.startsWith('/api/jobs')) return Response.json({ jobs: [], total: 0 });
        if (url === '/api/maas/models') return Response.json(catalog);
        return Response.json({});
      }),
    );

    await act(async () => {
      root.render(createElement(App));
      await Promise.resolve();
    });

    const createBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('新建'));
    expect(createBtn).toBeDefined();
    await act(async () => createBtn!.click());
    expect(postedBodies).toHaveLength(1);
    expect((postedBodies[0] as Record<string, unknown>).models).toBeUndefined();
  });

  it('auto-binds platform-default video when user switches back to empty default in Step2ReviewPlan', async () => {
    const defaultVid = 'provider/video-default';
    const catalog: GroupedModels = {
      ...EMPTY_MODELS,
      video: [defaultVid, 'provider/alt-vid'],
      all: [defaultVid, 'provider/alt-vid'],
      meta: { [defaultVid]: { available: true, isDefault: true, supportedResolutions: ['720P', '1080P'] } },
    };
    const plan = {
      planVersion: 'v1',
      referenceDurationSec: 6,
      shotCount: 1,
      hasSplitScreen: false,
      anchorPrompt: '测试定妆提示词',
      beats: [{ index: 0, startSec: 0, endSec: 6, originalText: '原句', newText: '新句', maxChars: 20 }],
      shots: [{ id: 'host-01', kind: 'host_talk' as const, seconds: 6, aspect: '9:16' as const, prompt: '画面' }],
    };
    const job = makeJob({ status: 'awaiting_confirm', stage: 'plan', plan });
    const patches: unknown[] = [];
    const request = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/jobs/job-1' && init?.method === 'PATCH') {
        const body = JSON.parse(String(init.body));
        patches.push(body);
        return Response.json({ job: { ...job, models: { ...job.models, ...body.models } } });
      }
      if (url === '/api/jobs/job-1/plan' && init?.method === 'PATCH') {
        return Response.json({
          job: { ...job, models: { ...job.models, video: defaultVid, videoResolution: '720P' } },
        });
      }
      return Response.json({ job });
    });
    vi.stubGlobal('fetch', request);

    act(() =>
      root.render(
        createElement(Step2ReviewPlan, {
          job,
          config: makeConfig(),
          models: catalog,
          onJobUpdated: vi.fn(),
          onError: vi.fn(),
        }),
      ),
    );

    const videoSelect = container.querySelector<HTMLSelectElement>('#step2-model-video')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(videoSelect, 'provider/alt-vid');
      videoSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(videoSelect, '');
      videoSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });

    const openConfirm = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('确认脚本与定妆照'),
    )!;
    await act(async () => openConfirm.click());
    const confirmProduce = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('确认并开始付费生成'),
    )!;
    await act(async () => confirmProduce.click());

    expect(patches).toEqual([{ models: { video: defaultVid, videoResolution: '720P' } }]);
    expect(request.mock.calls.some(([url]) => url === '/api/jobs/job-1/produce')).toBe(false);
  });

  it('returns to DirectorStart on an existing portrait job without false mode-reset confirmation', async () => {
    const defaultVid = 'provider/video-default';
    const catalog: GroupedModels = {
      ...EMPTY_MODELS,
      video: [defaultVid],
      all: [defaultVid],
      meta: { [defaultVid]: { available: true, isDefault: true } },
    };
    const portraitJob = makeJob({
      anchorStrategy: 'source_edit',
      editTarget: 'person',
      trimStartSec: 0,
      trimEndSec: 10,
      plan: {
        planVersion: 'p1',
        referenceDurationSec: 10,
        shotCount: 1,
        hasSplitScreen: false,
        anchorPrompt: '',
        beats: [],
        shots: [{ id: 'source-edit', kind: 'host_talk', seconds: 10, aspect: '9:16', prompt: '换人' }],
      },
      assets: [
        {
          id: 'ref-1',
          jobId: 'job-1',
          role: 'ref_video',
          filename: 'clip.mp4',
          relPath: 'inputs/clip.mp4',
          mime: 'video/mp4',
          sizeBytes: 1024,
          url: '/api/jobs/job-1/assets/ref-1',
          createdAt: '2026-12-20T00:00:00Z',
        },
      ],
    });
    const confirmMock = vi.fn(() => true);
    vi.stubGlobal('confirm', confirmMock);
    const request = vi.fn(async () => Response.json({ job: portraitJob }));
    vi.stubGlobal('fetch', request);

    act(() =>
      root.render(
        createElement(Step1Inputs, {
          directorDefault: false,
          job: portraitJob,
          config: makeConfig(),
          models: catalog,
          onJobUpdated: vi.fn(),
          onError: vi.fn(),
        }),
      ),
    );

    const portraitCard = container.querySelector<HTMLInputElement>('#step1-portrait')!;
    await act(async () => portraitCard.click());
    expect(confirmMock).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    expect(container.querySelector('section[aria-label="AI 导演"]')).not.toBeNull();
  });

  it('supports inline video model/resolution selection and fallbackVideoModel in Step2ReviewPlan', async () => {
    const defaultVid = 'provider/video-default';
    const catalog: GroupedModels = {
      ...EMPTY_MODELS,
      video: [defaultVid, 'provider/alt-vid'],
      all: [defaultVid, 'provider/alt-vid'],
      meta: { [defaultVid]: { available: true, isDefault: true, supportedResolutions: ['720P', '1080P'] } },
    };
    const plan = {
      referenceDurationSec: 6,
      shotCount: 1,
      hasSplitScreen: false,
      anchorPrompt: '测试定妆提示词',
      beats: [{ index: 0, startSec: 0, endSec: 6, originalText: '原句', newText: '新句', maxChars: 20 }],
      shots: [{ id: 'host-01', kind: 'host_talk' as const, seconds: 6, aspect: '9:16' as const, prompt: '画面' }],
    };

    const gate = computeConfirmBlockers({
      hasPersonImage: false,
      hasAnchorAsset: false,
      anchorStrategy: 'faithful_bg',
      voiceMode: 'native_host',
      hasRefAudio: false,
      plan,
      rewriteWarningAcked: true,
      config: makeConfig(),
      videoModel: '',
      fallbackVideoModel: defaultVid,
      ttsModel: '',
    });
    expect(gate.blockers).toEqual([]);

    const job = makeJob({ status: 'awaiting_confirm', stage: 'plan', plan });
    const request = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/jobs/job-1' && init?.method === 'PATCH') {
        const body = JSON.parse(String(init.body));
        return Response.json({ job: { ...job, models: { ...job.models, ...body.models } } });
      }
      if (url === '/api/jobs/job-1/plan' && init?.method === 'PATCH') {
        return Response.json({ job: { ...job, models: { ...job.models, video: defaultVid, videoResolution: '720P' } } });
      }
      return Response.json({ job });
    });
    vi.stubGlobal('fetch', request);

    act(() =>
      root.render(
        createElement(Step2ReviewPlan, {
          job,
          config: makeConfig(),
          models: catalog,
          onJobUpdated: vi.fn(),
          onError: vi.fn(),
        }),
      ),
    );

    expect(container.querySelector('#step2-model-video')).not.toBeNull();
    expect(container.querySelector('#step2-video-resolution')).not.toBeNull();
    const applyBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes(`应用 ${defaultVid} 并刷新报价`),
    );
    await act(async () => applyBtn!.click());
    expect(request.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
      ['/api/jobs/job-1', 'PATCH'],
      ['/api/jobs/job-1/plan', 'PATCH'],
    ]);
    expect(JSON.parse(String(request.mock.calls[0]![1]!.body))).toEqual({
      models: { video: defaultVid, videoResolution: '720P' },
    });
  });

  it('P2-3: EditPreflightReview aborts in-flight /edit-preflight on cancel or unmount and clamps >24.85d expiry timer', async () => {
    const signals: AbortSignal[] = [];
    const request = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.signal) signals.push(init.signal);
      return await new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
      });
    });
    vi.stubGlobal('fetch', request);
    const cancel = vi.fn();
    const mkProps = () => ({
      jobId: 'job-1',
      portrait: true,
      disabled: false,
      prepare: async () => ({
        confirmClips: true as const,
        confirmSourceEdit: true as const,
        planVersion: 'v1',
        confirmedQuote: 'q1',
        confirmedPlan: makeJob().plan ?? ({} as NonNullable<JobRecord['plan']>),
      }),
      submit: vi.fn(),
      cancel,
      children: createElement('div', null, 'summary'),
    });

    act(() => root.render(createElement(EditPreflightReview, mkProps())));

    const checkBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('同意上传并预检'))!;
    await act(async () => {
      checkBtn.click();
      await Promise.resolve();
    });
    expect(signals[0]?.aborted).toBe(false);

    // 1. Clicking 返回修改 aborts without flashing an AbortError alert
    const backBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('返回修改'))!;
    await act(async () => backBtn.click());
    expect(signals[0]?.aborted).toBe(true);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[role="alert"]')).toBeNull();

    // 2. Unmounting while preflight is in-flight also aborts the request
    await act(async () => {
      checkBtn.click();
      await Promise.resolve();
    });
    expect(signals[1]?.aborted).toBe(false);
    act(() => root.unmount());
    expect(signals[1]?.aborted).toBe(true);

    // 3. Far-future expiresAt (> 24.85 days) clamps setTimeout delay to <= 2_147_483_647 and does not immediately expire
    root = createRoot(container);
    vi.useFakeTimers();
    try {
      const setTimeoutSpy = vi.spyOn(window, 'setTimeout');
      const farFuture = new Date(Date.now() + 30 * 86_400_000).toISOString();
      vi.stubGlobal(
        'fetch',
        vi.fn(async () =>
          Response.json({
            preflight: { mode: 'quoted', ticket: 't-far', estimated: '1.20', currency: 'CNY', expiresAt: farFuture },
          }),
        ),
      );
      act(() => root.render(createElement(EditPreflightReview, mkProps())));
      const btn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('同意上传并预检'))!;
      await act(async () => {
        btn.click();
        await Promise.resolve();
        await Promise.resolve();
      });
      const scheduledDelays = setTimeoutSpy.mock.calls.map(([, ms]) => Number(ms));
      expect(scheduledDelays.some((ms) => ms > 0 && ms <= 2_147_483_647)).toBe(true);
      expect(scheduledDelays.every((ms) => ms <= 2_147_483_647)).toBe(true);
      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(container.textContent).toContain('MaaS 实时报价');
      setTimeoutSpy.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });

  it('P2-5: Step3Progress handleReanalyze preserves AI Director mode without triggering paid Vision', async () => {
    const job = makeJob({
      status: 'failed',
      stage: 'video_gen',
      anchorStrategy: 'source_edit',
      editTarget: 'person',
      assets: [
        {
          id: 'rv-1',
          jobId: 'job-1',
          role: 'ref_video',
          filename: 'clip.mp4',
          relPath: 'inputs/clip.mp4',
          mime: 'video/mp4',
          sizeBytes: 1024,
          url: '/api/jobs/job-1/assets/rv-1',
          createdAt: '2026-12-20T00:00:00Z',
        },
      ],
      plan: {
        referenceDurationSec: 8,
        shotCount: 1,
        hasSplitScreen: false,
        anchorPrompt: '',
        portraitEdit: true,
        director: { mode: 'vision', model: 'provider/vlm-1', summary: '测试视觉导演方案', scenes: [] },
        beats: [],
        shots: [{ id: 'source-edit', kind: 'host_talk', seconds: 8, aspect: '9:16', prompt: '换人' }],
      },
    });
    const bodies: unknown[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === '/api/jobs/job-1/analyze' && init?.method === 'POST') {
          bodies.push(JSON.parse(String(init.body)));
          return Response.json({ job: { ...job, status: 'analyzing' } });
        }
        return Response.json({ job });
      }),
    );

    act(() =>
      root.render(
        createElement(Step3Progress, {
          job,
          onJobUpdated: vi.fn(),
          onError: vi.fn(),
        }),
      ),
    );

    const reanalyzeBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('重新拆解规划'))!;
    await act(async () => reanalyzeBtn.click());
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toEqual({
      portraitEdit: true,
      director: true,
      directorContext: selectionContext(job),
    });
  });

  it('P2-6: DirectorStart rounds IEEE-754 trim subtraction (1.1-16.1s) to exact 15s instead of 16s', () => {
    // Sanity proof: raw float subtraction overflows 15s to 15.000000000000002 (Math.ceil === 16)
    expect(Math.ceil(16.1 - 1.1)).toBe(16);
    const clipAsset = {
      id: 'rv-1',
      jobId: 'job-1',
      role: 'ref_video' as const,
      filename: 'clip.mp4',
      relPath: 'inputs/clip.mp4',
      mime: 'video/mp4',
      sizeBytes: 1024,
      url: '/api/jobs/job-1/assets/rv-1',
      createdAt: '2026-12-20T00:00:00Z',
    };
    const job = makeJob({
      anchorStrategy: 'source_edit',
      editTarget: 'person',
      trimStartSec: 1.1,
      trimEndSec: 16.1,
      refVideoDurationSec: 20,
      assets: [clipAsset],
    });
    const catalog: GroupedModels = {
      ...EMPTY_MODELS,
      video: ['provider/vid-15s'],
      all: ['provider/vid-15s'],
      meta: {
        'provider/vid-15s': {
          available: true,
          outputModality: 'video',
          inputModalities: ['video', 'image'],
          supportsVideoEdit: true,
          supportsRealPersonAssets: true,
          maxDurationSec: 15,
          supportedResolutions: ['720P'],
        },
      },
    };

    act(() =>
      root.render(
        createElement(DirectorStart, {
          job,
          models: catalog,
          blocked: false,
          errors: [],
          uploading: null,
          progress: 0,
          starting: false,
          onCancel: vi.fn(),
          onUpload: vi.fn(),
          onStart: vi.fn(),
          onAdvanced: vi.fn(),
        }),
      ),
    );

    const select = container.querySelector<HTMLSelectElement>('#director-video');
    expect(select?.value).toBe('provider/vid-15s');
  });
});
