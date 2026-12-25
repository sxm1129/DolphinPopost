// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GroupedModels, JobRecord, WorkbenchPublicConfig } from '../../../shared/types.ts';
import { App } from '../App.tsx';
import { DEFAULT_JOB_TITLE, EMPTY_MODELS, FALLBACK_CONFIG } from '../api.ts';
import { SettingsDrawer } from '../components/SettingsDrawer.tsx';
import { Step1Inputs } from '../components/Step1Inputs.tsx';
import { computeConfirmBlockers, Step2ReviewPlan } from '../components/Step2ReviewPlan.tsx';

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

describe('dual entry cards & happywan default flows', () => {
  it('renders dual entry cards in App empty state and creates shot-by-shot vs portrait jobs cleanly', async () => {
    const happywan = 'provider/happywan';
    const catalog: GroupedModels = {
      ...EMPTY_MODELS,
      video: [happywan],
      all: [happywan],
      meta: { [happywan]: { available: true } },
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
    expect(container.textContent).toContain('按镜头爆款复刻（改脚本/配音/分屏，最长 60s）');
    expect(container.textContent).toContain('一键换人（4–15s）');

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
    expect(postBodies[0]).toEqual({ title: DEFAULT_JOB_TITLE, models: { video: happywan } });
  });

  it('creates an explicit portrait task from the second empty-state entry card and opens DirectorStart', async () => {
    const happywan = 'provider/happywan';
    const catalog: GroupedModels = {
      ...EMPTY_MODELS,
      video: [happywan],
      all: [happywan],
      meta: { [happywan]: { available: true } },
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
      models: { video: happywan },
    });
  });

  it('auto-selects and persists happywan + compatible resolution in SettingsDrawer when defaults.video is empty', async () => {
    const happywan = 'provider/happywan';
    const initialCfg = makeConfig({ baseUrl: '', hasApiKey: false });
    const savedInitial = makeConfig();
    const savedWithHappywan = makeConfig({
      defaults: { llm: '', image: '', video: happywan, videoResolution: '720P', tts: '' },
    });
    const catalog: GroupedModels = {
      ...EMPTY_MODELS,
      video: [happywan],
      all: [happywan],
      meta: { [happywan]: { available: true, supportedResolutions: ['720P', '1080P'] } },
    };

    const putPayloads: unknown[] = [];
    let putCount = 0;
    const request = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/config' && init?.method === 'PUT') {
        putPayloads.push(JSON.parse(String(init.body)));
        putCount += 1;
        return Response.json(putCount === 1 ? savedInitial : savedWithHappywan);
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
      { defaults: { video: happywan, videoResolution: '720P' } },
    ]);
    expect(onSaved).toHaveBeenLastCalledWith(savedWithHappywan, catalog, 'connected', '');
    expect(container.textContent).toContain(`已连接并自动设为默认视频模型 ${happywan}`);
  });

  it('auto-binds happywan before analyze in Step1Inputs and falls back to happywan in DirectorStart without custom metadata', async () => {
    const happywan = 'provider/happywan';
    const catalog: GroupedModels = {
      ...EMPTY_MODELS,
      video: [happywan],
      all: [happywan],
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

    // Click analyze without manually selecting a video model -> auto-binds happywan first
    const analyzeBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('开始本地拆解'),
    );
    await act(async () => analyzeBtn!.click());
    expect(request.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
      ['/api/jobs/job-1', 'PATCH'],
      ['/api/jobs/job-1/analyze', 'POST'],
    ]);
    expect(JSON.parse(String(request.mock.calls[0]![1]!.body))).toEqual({
      models: { video: happywan },
    });

    // Switch via Dual Entry Card to 一键换人 -> DirectorStart shows minimal-metadata happywan fallback
    const portraitCard = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('一键换人（4–15s）'),
    );
    await act(async () => portraitCard!.click());
    const directorSelect = container.querySelector<HTMLSelectElement>('#director-video');
    expect(directorSelect?.value).toBe(happywan);
    expect(container.textContent).toContain('默认普通版 HappyWan');
  });

  it('supports inline video model/resolution selection and fallbackVideoModel in Step2ReviewPlan', async () => {
    const happywan = 'provider/happywan';
    const catalog: GroupedModels = {
      ...EMPTY_MODELS,
      video: [happywan, 'provider/alt-vid'],
      all: [happywan, 'provider/alt-vid'],
      meta: { [happywan]: { available: true, supportedResolutions: ['720P', '1080P'] } },
    };
    const plan = {
      referenceDurationSec: 6,
      shotCount: 1,
      hasSplitScreen: false,
      anchorPrompt: '测试定妆提示词',
      beats: [{ index: 0, startSec: 0, endSec: 6, originalText: '原句', newText: '新句', maxChars: 20 }],
      shots: [{ id: 'host-01', kind: 'host_talk' as const, seconds: 6, aspect: '9:16' as const, prompt: '画面' }],
    };

    // Blocker unblocked when fallbackVideoModel is present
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
      fallbackVideoModel: happywan,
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
        return Response.json({ job: { ...job, models: { ...job.models, video: happywan, videoResolution: '720P' } } });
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
      b.textContent?.includes(`应用 ${happywan} 并刷新报价`),
    );
    await act(async () => applyBtn!.click());

    expect(request.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
      ['/api/jobs/job-1', 'PATCH'],
      ['/api/jobs/job-1/plan', 'PATCH'],
    ]);
    expect(JSON.parse(String(request.mock.calls[0]![1]!.body))).toEqual({
      models: { video: happywan, videoResolution: '720P' },
    });
  });
});
