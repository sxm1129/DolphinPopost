// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { JobEvent, JobRecord, QualityReport } from '../../../shared/types.ts';
import { EMPTY_MODELS, FALLBACK_CONFIG } from '../api.ts';
import { ConfirmDialogProvider } from '../components/ConfirmDialog.tsx';
import { QualityReview } from '../components/QualityReview.tsx';
import { RightPreviewPanel } from '../components/RightPreviewPanel.tsx';
import { SettingsDrawer } from '../components/SettingsDrawer.tsx';
import { SidebarJobs } from '../components/SidebarJobs.tsx';
import { Step1Inputs } from '../components/Step1Inputs.tsx';
import { Step3Progress } from '../components/Step3Progress.tsx';
import { Step4Deliver } from '../components/Step4Deliver.tsx';

let root: Root;
let container: HTMLElement;

function makeJob(overrides: Partial<JobRecord> = {}): JobRecord {
  const now = new Date().toISOString();
  return {
    id: 'job-b4',
    title: '咖啡机卖点复刻',
    status: 'draft',
    stage: 'upload',
    autoRun: false,
    topic: '家用全自动意式咖啡机超长主题文案测试',
    trimStartSec: 0,
    trimEndSec: 11,
    refVideoDurationSec: 15,
    anchorStrategy: 'faithful_bg',
    voiceMode: 'native_host',
    refAudioText: '',
    models: { llm: '', image: 'img-a', video: 'vid-a', videoResolution: '720P', tts: '' },
    plan: null,
    estimate: null,
    result: null,
    errorMessage: null,
    workDir: '/tmp/job-b4',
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

it('SettingsDrawer renders supportedResolutions capability pill, saves+refreshes on dirty gateway, and focuses safe button on discard confirm', async () => {
  const onClose = vi.fn();
  const onSaved = vi.fn();
  const calls: Array<{ url: string; method: string }> = [];
  const nextModels = {
    ...EMPTY_MODELS,
    all: ['llm-1', 'img-1', 'vid-hd', 'tts-1'],
    llm: ['llm-1'],
    image: ['img-1'],
    video: ['vid-hd'],
    tts: ['tts-1'],
    meta: {
      'vid-hd': {
        available: true,
        isDefault: true,
        supportedResolutions: ['720P', '1080P'],
        supportsRealPersonAssets: true,
      },
    },
  };
  const savedCfg = {
    ...FALLBACK_CONFIG,
    baseUrl: 'https://maas.example',
    hasApiKey: true,
    maskedApiKey: 'sk-***',
    defaults: { llm: 'llm-1', image: 'img-1', video: 'vid-hd', videoResolution: '720P' as const, tts: 'tts-1' },
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method ?? 'GET' });
      if (url === '/api/config' && init?.method === 'PUT') return Response.json(savedCfg);
      if (url === '/api/maas/models') return Response.json(nextModels);
      return Response.json({});
    }),
  );

  act(() =>
    root.render(
      createElement(SettingsDrawer, {
        config: { ...FALLBACK_CONFIG, baseUrl: '', hasApiKey: false, defaults: savedCfg.defaults },
        models: EMPTY_MODELS,
        onClose,
        onSaved,
      }),
    ),
  );

  // Fill gateway URL & key -> refresh button updates to "保存并刷新模型列表"
  const urlInput = container.querySelector<HTMLInputElement>('#settings-base-url')!;
  const keyInput = container.querySelector<HTMLInputElement>('#settings-api-key')!;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => {
    setter.call(urlInput, 'https://maas.example');
    urlInput.dispatchEvent(new Event('input', { bubbles: true }));
    setter.call(keyInput, 'sk-live-secret');
    keyInput.dispatchEvent(new Event('input', { bubbles: true }));
  });

  const refreshBtn = btn('保存并刷新模型列表');
  expect(refreshBtn).toBeTruthy();

  await act(async () => {
    refreshBtn!.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  // Refreshes global orphaned budget on open, saves gateway first, fetches models, stays open (keepOpen), and renders supportedResolutions pill
  expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
    'GET /api/budget/orphaned',
    'PUT /api/config',
    'GET /api/maas/models',
  ]);
  expect(onClose).not.toHaveBeenCalled();
  expect(container.textContent).toContain('档位: 720P/1080P');

  // Make dirty again, press Escape -> opens discard alert and moves focus to safe "继续编辑" button
  urlInput.focus();
  act(() => {
    setter.call(urlInput, 'https://changed.example');
    urlInput.dispatchEvent(new Event('input', { bubbles: true }));
  });
  act(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));

  const keepBtn = btn('继续编辑');
  const discardBtn = btn('放弃并关闭');
  expect(keepBtn).toBeTruthy();
  expect(discardBtn).toBeTruthy();
  expect(document.activeElement).toBe(keepBtn);
  expect(keepBtn!.className).toContain('wb-btn-primary');
  expect(discardBtn!.className).toContain('wb-btn-danger');

  // Canceling discard alert via Escape restores focus inside drawer (does not fall back to document.body)
  act(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
  expect(btn('继续编辑')).toBeUndefined();
  expect(document.activeElement).toBe(urlInput);
});

it('QualityReview surfaces 1-click seek pills on needs_review while keeping technical metrics collapsed until needs_iteration', () => {
  const onSeek = vi.fn();
  const needsReviewReport: QualityReport = {
    status: 'needs_review',
    checkedAt: '2026-12-26T00:00:00Z',
    reasons: ['1 处画面待复核'],
    canApprove: true,
    composite: 0.72,
    issues: [],
    shots: [
      {
        shot: 1,
        fromSec: 0,
        toSec: 4,
        atSec: 1.5,
        score: 0.72,
        status: 'needs_review',
        scores: { picture: 0.72, colour: 0.85, motion: 0.88, camera: 0.9, transition: 0.9 },
      },
    ],
  };

  act(() =>
    root.render(
      createElement(QualityReview, {
        report: needsReviewReport,
        disabled: false,
        pending: null,
        onCheck: vi.fn(),
        onSeek,
      }),
    ),
  );
  const detailsReview = container.querySelector<HTMLDetailsElement>('.wb-quality-tech')!;
  expect(detailsReview.open).toBe(false);
  const jumpBtn = btn('定位镜头 1');
  expect(jumpBtn).toBeTruthy();
  expect(jumpBtn!.closest('.wb-quality-tech')).toBeNull();
  act(() => jumpBtn!.click());
  expect(onSeek).toHaveBeenCalledWith(1.5, undefined);

  const needsIterReport: QualityReport = { ...needsReviewReport, status: 'needs_iteration' };
  act(() =>
    root.render(
      createElement(QualityReview, {
        report: needsIterReport,
        disabled: false,
        pending: null,
        onCheck: vi.fn(),
        onSeek,
      }),
    ),
  );
  const detailsIter = container.querySelector<HTMLDetailsElement>('.wb-quality-tech')!;
  expect(detailsIter.open).toBe(true);
});

it('Step3Progress applies semantic failed/cancelled classes to progress fill', () => {
  const failedJob = makeJob({ status: 'failed', stage: 'video_gen', errorMessage: '网络超时' });
  act(() =>
    root.render(
      createElement(
        ConfirmDialogProvider,
        null,
        createElement(Step3Progress, { job: failedJob, onJobUpdated: vi.fn(), onError: vi.fn() }),
      ),
    ),
  );
  expect(container.querySelector('.wb-progress-fill')?.className).toContain('failed');

  const cancelledJob = makeJob({ status: 'cancelled', stage: 'video_gen' });
  act(() =>
    root.render(
      createElement(
        ConfirmDialogProvider,
        null,
        createElement(Step3Progress, { job: cancelledJob, onJobUpdated: vi.fn(), onError: vi.fn() }),
      ),
    ),
  );
  expect(container.querySelector('.wb-progress-fill')?.className).toContain('cancelled');
});

it('Step4Deliver handles missing output cleanly, elevates primary download on accepted, disables Studio sync when unavailable, and suppresses redundant notice', () => {
  const emptyCompleted = makeJob({ status: 'completed', stage: 'done', result: null });
  act(() =>
    root.render(
      createElement(
        ConfirmDialogProvider,
        null,
        createElement(Step4Deliver, { job: emptyCompleted, onError: vi.fn(), onGoStep: vi.fn() }),
      ),
    ),
  );
  expect(container.textContent).toContain('尚未生成复刻成片');

  const deliveredAccepted = makeJob({
    status: 'completed',
    stage: 'done',
    assets: [
      {
        id: 'a-ref',
        jobId: 'job-b4',
        role: 'ref_video',
        filename: 'ref.mp4',
        relPath: 'inputs/ref.mp4',
        sizeBytes: 1024,
        mime: 'video/mp4',
        url: '/api/jobs/job-b4/files/inputs/ref.mp4',
        createdAt: new Date().toISOString(),
      },
    ],
    result: {
      outputMp4Url: '/api/jobs/job-b4/files/final.mp4',
      quality: {
        status: 'accepted',
        checkedAt: '2026-12-26T00:00:00Z',
        reasons: [],
        composite: 0.96,
        issues: [],
        shots: [],
      },
    },
  });
  act(() =>
    root.render(
      createElement(
        ConfirmDialogProvider,
        null,
        createElement(Step4Deliver, { job: deliveredAccepted, onError: vi.fn(), onGoStep: vi.fn() }),
      ),
    ),
  );
  const downloadLink = Array.from(container.querySelectorAll('a')).find((a) => a.textContent?.includes('下载成片 MP4'));
  expect(downloadLink?.className).toContain('wb-btn-primary');
  expect(btn('同步从头播放')?.className).not.toContain('wb-btn-primary');
  const syncBtn = btn('同步 Studio 最新导出为成片');
  expect(syncBtn?.disabled).toBe(true);
  // Blue studio notice must not render when Studio is inactive and no export is available
  expect(container.querySelector('.wb-info-banner')).toBeNull();
  expect(container.textContent).not.toContain('Studio 导出路径说明');

  // When Studio session is active, banner renders exactly ONCE and sync button is enabled
  act(() =>
    root.render(
      createElement(
        ConfirmDialogProvider,
        null,
        createElement(Step4Deliver, {
          job: deliveredAccepted,
          studioSessionActive: true,
          onError: vi.fn(),
          onGoStep: vi.fn(),
        }),
      ),
    ),
  );
  expect(container.querySelectorAll('.wb-info-banner').length).toBe(1);
  expect(container.textContent).toContain('Studio 导出路径说明');
  expect(btn('同步 Studio 最新导出为成片')?.disabled).toBe(false);
});

it('SidebarJobs prefers concise job.title over long topic and preserves full topic in tooltip', () => {
  const job = makeJob({ title: '极简标题', topic: '这是一段很长的完整产品卖点文案用于悬浮提示展示' });
  act(() =>
    root.render(
      createElement(SidebarJobs, {
        jobs: [job],
        activeJobId: job.id,
        onSelect: vi.fn(),
        onCreate: vi.fn(),
        onDelete: vi.fn(),
      }),
    ),
  );
  const titleEl = container.querySelector('.wb-job-title')!;
  expect(titleEl.textContent?.trim()).toBe('极简标题');
  expect(titleEl.getAttribute('title')).toContain('这是一段很长的完整产品卖点文案');
});

it('RightPreviewPanel shows fallback when reference image fails to load and expands logs when media is absent', () => {
  const events: JobEvent[] = [
    { id: 1, jobId: 'job-b4', stage: 'video_gen', level: 'error', message: '生视频失败', createdAt: new Date().toISOString() },
  ];
  const noMediaJob = makeJob({ status: 'failed', stage: 'video_gen', assets: [] });
  act(() =>
    root.render(createElement(RightPreviewPanel, { job: noMediaJob, events, step: 3 })),
  );
  expect(container.querySelector('.wb-logs')?.className).toContain('wb-logs-expanded');

  const withBrokenRef = makeJob({
    assets: [
      {
        id: 'p-1',
        jobId: 'job-b4',
        role: 'person_image',
        filename: 'host.png',
        relPath: 'inputs/host.png',
        sizeBytes: 100,
        mime: 'image/png',
        url: '/api/jobs/job-b4/files/inputs/host.png',
        createdAt: new Date().toISOString(),
      },
    ],
  });
  act(() =>
    root.render(createElement(RightPreviewPanel, { job: withBrokenRef, events: [], step: 1, trimming: true })),
  );
  const img = container.querySelector<HTMLImageElement>('img')!;
  expect(img).toBeTruthy();
  act(() => img.dispatchEvent(new Event('error')));
  expect(container.textContent).toContain('参考图加载失败');
});

it('Step1Inputs preserves 3-mode group with roving keyboard focus, keeps trim video unmuted, and assigns id+name to all form controls', () => {
  const job = makeJob({
    assets: [
      {
        id: 'v-1',
        jobId: 'job-b4',
        role: 'ref_video',
        filename: 'ref.mp4',
        relPath: 'inputs/ref.mp4',
        sizeBytes: 2048,
        mime: 'video/mp4',
        url: '/api/jobs/job-b4/files/inputs/ref.mp4',
        createdAt: new Date().toISOString(),
      },
    ],
  });
  act(() =>
    root.render(
      createElement(
        ConfirmDialogProvider,
        null,
        createElement(Step1Inputs, {
          job,
          config: FALLBACK_CONFIG,
          models: EMPTY_MODELS,
          onJobUpdated: vi.fn(),
          onError: vi.fn(),
        }),
      ),
    ),
  );

  const modeGroup = container.querySelector('[role="radiogroup"][aria-label="创作模式"]');
  expect(modeGroup).toBeTruthy();
  expect(modeGroup!.querySelectorAll('.wb-entry-card').length).toBe(5);
  const modeRadios = Array.from(modeGroup!.querySelectorAll<HTMLInputElement>('input[type="radio"]'));
  expect(modeRadios.filter((r) => r.tabIndex === 0)).toHaveLength(1);
  expect(modeRadios.filter((r) => r.tabIndex === -1)).toHaveLength(modeRadios.length - 1);

  // Verify ArrowRight / ArrowLeft roving focus across all 5 scenario cards + free-edit radio
  const remake = container.querySelector<HTMLInputElement>('#step1-remake')!;
  remake.focus();
  act(() => remake.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })));
  expect(document.activeElement?.id).toBe('step1-portrait');
  act(() => document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })));
  expect(document.activeElement?.id).toBe('step1-product-swap');
  act(() => document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })));
  expect(document.activeElement?.id).toBe('step1-portrait-and-product');
  act(() => document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })));
  expect(document.activeElement?.id).toBe('step1-overseas-dub');
  act(() => document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })));
  expect(document.activeElement?.id).toBe('step1-source-edit');
  act(() => document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })));
  expect(document.activeElement?.id).toBe('step1-remake');
  act(() => document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true })));
  expect(document.activeElement?.id).toBe('step1-source-edit');

  const video = container.querySelector<HTMLVideoElement>('video');
  expect(video).toBeTruthy();
  expect(video!.muted).toBe(false);

  const controls = Array.from(container.querySelectorAll('input, select, textarea'));
  expect(controls.length).toBeGreaterThan(0);
  for (const el of controls) {
    expect(el.getAttribute('id'), `missing id on ${el.outerHTML.slice(0, 80)}`).toBeTruthy();
    expect(el.getAttribute('name'), `missing name on ${el.outerHTML.slice(0, 80)}`).toBeTruthy();
  }
});

it('[Batch 4 P2] disables SidebarJobs create controls while creatingJob is true', () => {
  act(() =>
    root.render(
      createElement(SidebarJobs, {
        jobs: [],
        activeJobId: null,
        creatingJob: true,
        onSelect: vi.fn(),
        onCreate: vi.fn(),
        onDelete: vi.fn(),
      }),
    ),
  );
  const mainBtn = container.querySelector<HTMLButtonElement>('.wb-split-main')!;
  const toggleBtn = container.querySelector<HTMLButtonElement>('.wb-split-toggle')!;
  expect(mainBtn.disabled).toBe(true);
  expect(toggleBtn.disabled).toBe(true);
  expect(mainBtn.textContent).toContain('创建中');
});

it('[Batch 4 P2] CaptionEraseControl deduplicates Enter+blur commits and ignores IME composing Enter', async () => {
  const { CaptionEraseControl } = await import('../components/CaptionEraseControl.tsx');
  const { createRecipeForPreset } = await import('../../../shared/recipe.ts');
  const recipe = createRecipeForPreset('overseas_dub');
  recipe.captionErase.endCardCta = { enabled: true, title: '原标题', subtitle: '原副标', durationSec: 2 };
  const onChange = vi.fn();
  act(() =>
    root.render(
      createElement(CaptionEraseControl, { recipe, config: FALLBACK_CONFIG, onChange }),
    ),
  );
  const titleInput = container.querySelector<HTMLInputElement>('input[name="endCardCtaTitle"]')!;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => {
    setter.call(titleInput, '新标题');
    titleInput.dispatchEvent(new Event('input', { bubbles: true }));
  });
  // Composing Enter must NOT commit
  const imeEnter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true });
  Object.defineProperty(imeEnter, 'isComposing', { value: true });
  act(() => titleInput.dispatchEvent(imeEnter));
  expect(onChange).not.toHaveBeenCalled();

  // Normal Enter commits once; immediately following blur must NOT fire a duplicate PATCH
  act(() => titleInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
  act(() => titleInput.dispatchEvent(new FocusEvent('blur', { bubbles: true })));
  expect(onChange).toHaveBeenCalledTimes(1);
  expect(onChange.mock.calls[0]![0].captionErase.endCardCta.title).toBe('新标题');

  // If parent did not update prop (e.g. PATCH failed / confirm cancelled), next Enter retries the same value cleanly
  act(() => titleInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
  expect(onChange).toHaveBeenCalledTimes(2);
  act(() => titleInput.dispatchEvent(new FocusEvent('blur', { bubbles: true })));
  expect(onChange).toHaveBeenCalledTimes(2);
});

it('[Batch 4 P2] Step3Progress keeps back-to-step-1 edit-mode action enabled even without ref_video or clone audio', () => {
  const job = makeJob({
    status: 'failed',
    stage: 'describe',
    anchorStrategy: 'source_edit',
    voiceMode: 'clone_narration',
    assets: [],
    errorMessage: '请先选择编辑方式（换人或原视频编辑）后再重试',
  });
  const onGoStep = vi.fn();
  act(() =>
    root.render(
      createElement(
        ConfirmDialogProvider,
        null,
        createElement(Step3Progress, {
          job,
          onJobUpdated: vi.fn(),
          onError: vi.fn(),
          onGoStep,
        }),
      ),
    ),
  );
  const backBtn = Array.from(container.querySelectorAll('button')).find((b) =>
    b.textContent?.includes('返回步骤①选择编辑方式后重试'),
  )!;
  expect(backBtn).toBeTruthy();
  expect(backBtn.disabled).toBe(false);
  act(() => backBtn.click());
  expect(onGoStep).toHaveBeenCalledWith(1);
});

it('[Opt residuals] Step1Inputs shows overseas_dub-specific upload heading', async () => {
  const { createRecipeForPreset } = await import('../../../shared/recipe.ts');
  const job = makeJob({
    anchorStrategy: 'faithful_bg',
    voiceMode: 'clone_narration',
    recipe: createRecipeForPreset('overseas_dub'),
  });
  act(() =>
    root.render(
      createElement(
        ConfirmDialogProvider,
        null,
        createElement(Step1Inputs, {
          job,
          config: FALLBACK_CONFIG,
          models: EMPTY_MODELS,
          onJobUpdated: vi.fn(),
          onError: vi.fn(),
        }),
      ),
    ),
  );
  expect(container.textContent).toContain('1. 上传原视频 & 选择翻译换声区间');
  expect(container.textContent).not.toContain('1. 上传爆款参考视频 & 选择复刻区间');
});

it('[P1-29] Step1Inputs blocks leave synchronously while savingRecipe is in flight on blur and unlocks in finally', async () => {
  const { createRecipeForPreset } = await import('../../../shared/recipe.ts');
  const recipe = createRecipeForPreset('overseas_dub');
  recipe.captionErase.endCardCta = { enabled: true, title: '原标题', subtitle: '原副标', durationSec: 2 };
  const job = makeJob({
    anchorStrategy: 'faithful_bg',
    voiceMode: 'clone_narration',
    recipe,
  });

  let resolvePatch!: (res: Response) => void;
  let rejectPatch!: (err: unknown) => void;
  let attempt = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn((_url: string, init?: RequestInit) => {
      attempt += 1;
      const body = JSON.parse(String(init?.body ?? '{}')) as { recipe?: typeof recipe };
      return new Promise<Response>((resolve, reject) => {
        resolvePatch = () =>
          resolve(
            Response.json({
              job: {
                ...job,
                recipe: body.recipe ?? recipe,
                updatedAt: `2026-12-30T00:0${attempt}:00.000Z`,
              },
            }),
          );
        rejectPatch = reject;
      });
    }),
  );

  let beforeLeave: (() => Promise<boolean | 'busy'>) | null = null;
  const onError = vi.fn();
  act(() =>
    root.render(
      createElement(
        ConfirmDialogProvider,
        null,
        createElement(Step1Inputs, {
          job,
          config: FALLBACK_CONFIG,
          models: EMPTY_MODELS,
          onJobUpdated: vi.fn(),
          onError,
          registerBeforeLeave: (fn) => {
            beforeLeave = fn;
          },
        }),
      ),
    ),
  );

  const titleInput = container.querySelector<HTMLInputElement>('input[name="endCardCtaTitle"]')!;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;

  // 1. Trigger onBlur recipe save -> immediately block leave before any re-render
  act(() => {
    setter.call(titleInput, '新标题');
    titleInput.dispatchEvent(new Event('input', { bubbles: true }));
  });
  let leaveResult: boolean | 'busy' | undefined;
  await act(async () => {
    titleInput.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    leaveResult = await beforeLeave!();
  });
  expect(leaveResult).toBe('busy');
  expect(onError).toHaveBeenCalledWith('正在保存替换方案或字幕设置，请稍后再离开当前步骤');

  // 2. Resolving PATCH unlocks leave cleanly in finally
  await act(async () => {
    resolvePatch(Response.json({}));
    await new Promise((r) => setTimeout(r, 0));
    leaveResult = await beforeLeave!();
  });
  expect(leaveResult).toBe(true);

  // 3. Failed PATCH also unlocks leave cleanly in finally
  act(() => {
    setter.call(titleInput, '失败标题');
    titleInput.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => {
    titleInput.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    leaveResult = await beforeLeave!();
  });
  expect(leaveResult).toBe('busy');
  await act(async () => {
    rejectPatch(new Error('网络错误'));
    await new Promise((r) => setTimeout(r, 0));
    leaveResult = await beforeLeave!();
  });
  expect(leaveResult).toBe(true);
});

it('[Batch 6a P2] SettingsDrawer preserves existing model list on transient refresh/save probe errors and resets only when endpoint/key changed', async () => {
  const existingModels = {
    ...EMPTY_MODELS,
    all: ['llm-1', 'img-1', 'vid-1', 'tts-1'],
    llm: ['llm-1'],
    image: ['img-1'],
    video: ['vid-1'],
    tts: ['tts-1'],
  };
  const cfg = {
    ...FALLBACK_CONFIG,
    baseUrl: 'https://maas.example',
    hasApiKey: true,
    maskedApiKey: 'sk-***',
    defaults: { llm: 'llm-1', image: 'img-1', video: 'vid-1', videoResolution: '720P' as const, tts: 'tts-1' },
  };
  const onSaved = vi.fn();
  const onClose = vi.fn();
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/config' && init?.method === 'PUT') {
      const body = JSON.parse(String(init.body ?? '{}')) as { baseUrl?: string; apiKey?: string };
      return Response.json({
        ...cfg,
        baseUrl: body.baseUrl ?? cfg.baseUrl,
        hasApiKey: true,
      });
    }
    if (url === '/api/maas/models') {
      return new Response('502 Bad Gateway', { status: 502 });
    }
    return Response.json({});
  });
  vi.stubGlobal('fetch', fetchMock);

  act(() =>
    root.render(
      createElement(SettingsDrawer, {
        config: cfg,
        models: existingModels,
        onClose,
        onSaved,
      }),
    ),
  );

  // 1. Transient refresh failure keeps dropdown options and notifies parent with existingModels
  await act(async () => {
    btn('刷新模型列表')!.click();
    await new Promise((r) => setTimeout(r, 0));
  });
  const videoOptsAfterRefresh = Array.from(
    container.querySelectorAll<HTMLOptionElement>('#settings-model-video option'),
    (o) => o.value,
  );
  expect(videoOptsAfterRefresh).toContain('vid-1');
  expect(onSaved).toHaveBeenLastCalledWith(null, existingModels, 'error', expect.stringContaining('502'));
  expect(container.querySelector('[role="alert"]')?.textContent).toContain('已保留当前模型列表');

  // 2. Saving defaults without changing endpoint/key on transient 502 also preserves existingModels
  const resSelect = container.querySelector<HTMLSelectElement>('#settings-video-resolution')!;
  act(() => {
    resSelect.value = '480P';
    resSelect.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await act(async () => {
    btn('保存配置')!.click();
    await new Promise((r) => setTimeout(r, 0));
  });
  const videoOptsAfterSave = Array.from(
    container.querySelectorAll<HTMLOptionElement>('#settings-model-video option'),
    (o) => o.value,
  );
  expect(videoOptsAfterSave).toContain('vid-1');
  expect(onSaved).toHaveBeenLastCalledWith(
    expect.objectContaining({ baseUrl: 'https://maas.example' }),
    existingModels,
    'error',
    expect.stringContaining('502'),
  );
  expect(container.querySelector('[role="alert"]')?.textContent).toContain('已保留当前模型列表');

  // 3. Explicitly changing endpoint and failing model fetch resets catalog to EMPTY_MODELS
  const urlInput = container.querySelector<HTMLInputElement>('#settings-base-url')!;
  const keyInput = container.querySelector<HTMLInputElement>('#settings-api-key')!;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => {
    setter.call(urlInput, 'https://other-maas.example');
    urlInput.dispatchEvent(new Event('input', { bubbles: true }));
    setter.call(keyInput, 'sk-new-secret');
    keyInput.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => {
    btn('保存配置')!.click();
    await new Promise((r) => setTimeout(r, 0));
  });
  const videoOptsAfterEndpointChange = Array.from(
    container.querySelectorAll<HTMLOptionElement>('#settings-model-video option'),
    (o) => o.value,
  );
  expect(videoOptsAfterEndpointChange).not.toContain('vid-1');
  expect(onSaved).toHaveBeenLastCalledWith(
    expect.objectContaining({ baseUrl: 'https://other-maas.example' }),
    EMPTY_MODELS,
    'error',
    expect.stringContaining('502'),
  );
  expect(onClose).not.toHaveBeenCalled();
});

it('[Batch 6a P2] SettingsDrawer backdrop ignores drag-out clicks from inside drawer and closes on clean backdrop click', () => {
  const onClose = vi.fn();
  const cfg = {
    ...FALLBACK_CONFIG,
    baseUrl: 'https://maas.example',
    hasApiKey: true,
    maskedApiKey: 'sk-***',
  };
  act(() =>
    root.render(
      createElement(SettingsDrawer, {
        config: cfg,
        models: EMPTY_MODELS,
        onClose,
        onSaved: vi.fn(),
      }),
    ),
  );

  const backdrop = container.querySelector<HTMLDivElement>('.wb-drawer-backdrop')!;
  const keyInput = container.querySelector<HTMLInputElement>('#settings-api-key')!;

  // Drag starting inside an input and releasing on the backdrop must NOT close
  act(() => {
    keyInput.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
    backdrop.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0 }));
    backdrop.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }));
  });
  expect(onClose).not.toHaveBeenCalled();

  // Drag starting on backdrop and releasing inside the drawer must NOT close
  act(() => {
    backdrop.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
    keyInput.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0 }));
    backdrop.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }));
  });
  expect(onClose).not.toHaveBeenCalled();

  // Right-click on backdrop must NOT close
  act(() => {
    backdrop.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 2 }));
    backdrop.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 2 }));
    backdrop.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 2 }));
  });
  expect(onClose).not.toHaveBeenCalled();

  // Clean primary click directly on backdrop closes drawer
  act(() => {
    backdrop.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
    backdrop.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0 }));
    backdrop.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }));
  });
  expect(onClose).toHaveBeenCalledTimes(1);
});

it('[Batch 7b P1-13] Step1Inputs queues valid upload during savingRecipe, rejects invalid preflight, queues post-confirm save race, and clears queue on job switch', async () => {
  const { api } = await import('../api.ts');
  const { createRecipeForPreset } = await import('../../../shared/recipe.ts');
  const recipe = createRecipeForPreset('overseas_dub');
  recipe.captionErase.endCardCta = { enabled: true, title: '原标题', subtitle: '原副标', durationSec: 2 };
  const baseJob = makeJob({
    anchorStrategy: 'faithful_bg',
    voiceMode: 'clone_narration',
    recipe,
  });

  const makeDeferredPatch = (targetJob: JobRecord) => {
    let resolvePatch!: (nextTitle?: string) => void;
    const promise = new Promise<Response>((resolve) => {
      resolvePatch = () =>
        resolve(
          Response.json({
            job: {
              ...targetJob,
              updatedAt: `2026-12-30T10:00:0${Math.floor(Math.random() * 9) + 1}.000Z`,
            },
          }),
        );
    });
    return { promise, resolvePatch };
  };

  let patchQueue: Array<{ promise: Promise<Response>; resolvePatch: () => void }> = [];
  let currentJob = baseJob;
  const onError = vi.fn();
  const renderStep1 = (jobProp: JobRecord) => {
    currentJob = jobProp;
    root.render(
      createElement(
        ConfirmDialogProvider,
        null,
        createElement(Step1Inputs, {
          job: jobProp,
          config: FALLBACK_CONFIG,
          models: EMPTY_MODELS,
          onJobUpdated: (next) => {
            currentJob = next;
          },
          onError,
        }),
      ),
    );
  };

  vi.stubGlobal(
    'fetch',
    vi.fn((_url: string, init?: RequestInit) => {
      if (init?.method === 'PATCH') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { recipe?: typeof recipe };
        const d = makeDeferredPatch({ ...currentJob, recipe: body.recipe ?? currentJob.recipe });
        patchQueue.push(d);
        return d.promise;
      }
      return Promise.resolve(Response.json({ job: currentJob }));
    }),
  );

  const uploadSpy = vi.spyOn(api, 'uploadAsset').mockImplementation(async (jobId, role, file) => ({
    asset: {
      id: `asset-${role}-${file.name}`,
      jobId,
      role,
      filename: file.name,
      relPath: `inputs/${file.name}`,
      sizeBytes: file.size,
      mime: file.type || 'application/octet-stream',
      url: `/api/jobs/${jobId}/files/inputs/${file.name}`,
      createdAt: new Date().toISOString(),
    },
    durationSec: null,
    job: currentJob,
  }));

  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  const pickFile = (input: HTMLInputElement, file: File) => {
    Object.defineProperty(input, 'files', { value: [file], configurable: true });
    input.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const triggerRecipeSave = (title: string) => {
    const titleInput = container.querySelector<HTMLInputElement>('input[name="endCardCtaTitle"]')!;
    setter.call(titleInput, title);
    titleInput.dispatchEvent(new Event('input', { bubbles: true }));
    titleInput.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
  };
  const flushMicrotasks = async () => {
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
  };

  try {
    // (a) Valid upload picked while savingRecipe is in flight is queued and flushed after save settles
    patchQueue = [];
    onError.mockClear();
    uploadSpy.mockClear();
    act(() => renderStep1(baseJob));
    const audioInputA = container.querySelector<HTMLInputElement>('#step1-upload-audio')!;
    const validAudio = new File(['wav-bytes'], 'queued.wav', { type: 'audio/wav' });
    await act(async () => {
      triggerRecipeSave('保存中标题A');
      pickFile(audioInputA, validAudio);
      await flushMicrotasks();
    });
    expect(patchQueue).toHaveLength(1);
    expect(uploadSpy).not.toHaveBeenCalled();

    await act(async () => {
      patchQueue[0]!.resolvePatch();
      await flushMicrotasks();
    });
    expect(uploadSpy).toHaveBeenCalledTimes(1);
    expect(uploadSpy).toHaveBeenCalledWith(
      'job-b4',
      'ref_audio',
      validAudio,
      expect.any(Object),
    );

    // (b) Invalid file picked during savingRecipe fails preflight via onError instead of queueing
    patchQueue = [];
    onError.mockClear();
    uploadSpy.mockClear();
    await act(async () => {
      triggerRecipeSave('保存中标题B');
      pickFile(audioInputA, new File(['bad'], 'bad.txt', { type: 'text/plain' }));
      await flushMicrotasks();
    });
    expect(onError).toHaveBeenCalledWith(expect.stringContaining('不支持的文件格式'));
    await act(async () => {
      patchQueue[0]!.resolvePatch();
      await flushMicrotasks();
    });
    expect(uploadSpy).not.toHaveBeenCalled();

    // (c) Recipe save starting while confirmDialog is open queues confirmed upload instead of dropping/colliding
    patchQueue = [];
    onError.mockClear();
    uploadSpy.mockClear();
    const confirmJob = makeJob({
      anchorStrategy: 'faithful_bg',
      voiceMode: 'clone_narration',
      recipe,
      assets: [
        {
          id: 'a-audio-old',
          jobId: 'job-b4',
          role: 'ref_audio',
          filename: 'old.wav',
          relPath: 'inputs/old.wav',
          sizeBytes: 128,
          mime: 'audio/wav',
          url: '/api/jobs/job-b4/files/inputs/old.wav',
          createdAt: new Date().toISOString(),
        },
        {
          id: 'a-preview-old',
          jobId: 'job-b4',
          role: 'cloned_preview',
          filename: 'preview.wav',
          relPath: 'inputs/preview.wav',
          sizeBytes: 128,
          mime: 'audio/wav',
          url: '/api/jobs/job-b4/files/inputs/preview.wav',
          createdAt: new Date().toISOString(),
        },
      ],
    });
    act(() => renderStep1(confirmJob));
    const audioInputC = container.querySelector<HTMLInputElement>('#step1-upload-audio')!;
    const replacementAudio = new File(['new-wav'], 'replace.wav', { type: 'audio/wav' });
    await act(async () => {
      pickFile(audioInputC, replacementAudio);
      await flushMicrotasks();
    });
    expect(btn('确认替换')).toBeTruthy();

    await act(async () => {
      triggerRecipeSave('弹窗期间保存');
      btn('确认替换')!.click();
      await flushMicrotasks();
    });
    expect(patchQueue).toHaveLength(1);
    expect(uploadSpy).not.toHaveBeenCalled();

    await act(async () => {
      patchQueue[0]!.resolvePatch();
      await flushMicrotasks();
    });
    // Re-prompts cleanly against post-save state, then executes queued upload once confirmed
    expect(btn('确认替换')).toBeTruthy();
    expect(uploadSpy).not.toHaveBeenCalled();
    await act(async () => {
      btn('确认替换')!.click();
      await flushMicrotasks();
    });
    expect(uploadSpy).toHaveBeenCalledTimes(1);
    expect(uploadSpy).toHaveBeenCalledWith(
      'job-b4',
      'ref_audio',
      replacementAudio,
      expect.any(Object),
    );

    // (d) Switching job.id while an upload is queued clears pendingUploadRef so old job's file never uploads to new job
    patchQueue = [];
    onError.mockClear();
    uploadSpy.mockClear();
    const jobD1 = makeJob({
      id: 'job-d1',
      anchorStrategy: 'faithful_bg',
      voiceMode: 'clone_narration',
      recipe,
    });
    const jobD2 = makeJob({
      id: 'job-d2',
      anchorStrategy: 'faithful_bg',
      voiceMode: 'clone_narration',
      recipe,
    });
    act(() => renderStep1(jobD1));
    const audioInputD = container.querySelector<HTMLInputElement>('#step1-upload-audio')!;
    const staleAudio = new File(['stale-wav'], 'stale.wav', { type: 'audio/wav' });
    await act(async () => {
      triggerRecipeSave('切任务前保存');
      pickFile(audioInputD, staleAudio);
      await flushMicrotasks();
    });
    expect(patchQueue).toHaveLength(1);
    expect(uploadSpy).not.toHaveBeenCalled();

    await act(async () => {
      renderStep1(jobD2);
      patchQueue[0]!.resolvePatch();
      await flushMicrotasks();
    });
    expect(uploadSpy).not.toHaveBeenCalled();
  } finally {
    uploadSpy.mockRestore();
  }
});

it('[Batch 10b P2-12] Step1Inputs clears queued upload when job enters locked state so unlocking on failure never auto-uploads stale file', async () => {
  const { api } = await import('../api.ts');
  const { createRecipeForPreset } = await import('../../../shared/recipe.ts');
  const recipe = createRecipeForPreset('overseas_dub');
  recipe.captionErase.endCardCta = { enabled: true, title: '原标题', subtitle: '原副标', durationSec: 2 };
  const draftJob = makeJob({
    id: 'job-p2-12',
    status: 'draft',
    anchorStrategy: 'faithful_bg',
    voiceMode: 'clone_narration',
    recipe,
    assets: [
      {
        id: 'v-existing',
        jobId: 'job-p2-12',
        role: 'ref_video',
        filename: 'existing.mp4',
        relPath: 'inputs/existing.mp4',
        sizeBytes: 2048,
        mime: 'video/mp4',
        url: '/api/jobs/job-p2-12/files/inputs/existing.mp4',
        createdAt: new Date().toISOString(),
      },
    ],
  });

  let currentJob = draftJob;
  let resolvePatch!: () => void;
  let patchCount = 0;
  const renderStep1 = (jobProp: JobRecord) => {
    currentJob = jobProp;
    root.render(
      createElement(
        ConfirmDialogProvider,
        null,
        createElement(Step1Inputs, {
          job: jobProp,
          config: FALLBACK_CONFIG,
          models: EMPTY_MODELS,
          onJobUpdated: (next) => {
            currentJob = next;
          },
          onError: vi.fn(),
        }),
      ),
    );
  };

  vi.stubGlobal(
    'fetch',
    vi.fn((_url: string, init?: RequestInit) => {
      if (init?.method === 'PATCH') {
        patchCount += 1;
        const body = JSON.parse(String(init?.body ?? '{}')) as { recipe?: typeof recipe };
        return new Promise<Response>((resolve) => {
          resolvePatch = () =>
            resolve(
              Response.json({
                job: {
                  ...currentJob,
                  recipe: body.recipe ?? currentJob.recipe,
                  updatedAt: '2026-12-31T01:00:00.000Z',
                },
              }),
            );
        });
      }
      return Promise.resolve(Response.json({ job: currentJob }));
    }),
  );

  const uploadSpy = vi.spyOn(api, 'uploadAsset').mockImplementation(async (jobId, role, file) => ({
    asset: {
      id: `asset-${role}-${file.name}`,
      jobId,
      role,
      filename: file.name,
      relPath: `inputs/${file.name}`,
      sizeBytes: file.size,
      mime: file.type || 'application/octet-stream',
      url: `/api/jobs/${jobId}/files/inputs/${file.name}`,
      createdAt: new Date().toISOString(),
    },
    durationSec: null,
    job: currentJob,
  }));

  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  const flushMicrotasks = async () => {
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
  };

  try {
    act(() => renderStep1(draftJob));
    const titleInput = container.querySelector<HTMLInputElement>('input[name="endCardCtaTitle"]')!;
    const videoInput = container.querySelector<HTMLInputElement>('#step1-upload-video')!;
    const staleVideo = new File(['video-bytes'], 'stale-replace.mp4', { type: 'video/mp4' });

    // Queue a valid video upload while savingRecipe is in flight
    await act(async () => {
      setter.call(titleInput, '保存中标题');
      titleInput.dispatchEvent(new Event('input', { bubbles: true }));
      titleInput.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
      Object.defineProperty(videoInput, 'files', { value: [staleVideo], configurable: true });
      videoInput.dispatchEvent(new Event('change', { bubbles: true }));
      await flushMicrotasks();
    });
    expect(patchCount).toBe(1);
    expect(uploadSpy).not.toHaveBeenCalled();

    // Job transitions to locked state (analyzing) before recipe save resolves
    await act(async () => {
      renderStep1({ ...draftJob, status: 'analyzing', stage: 'describe' });
      await flushMicrotasks();
    });
    expect(uploadSpy).not.toHaveBeenCalled();

    // Recipe save resolves while locked
    await act(async () => {
      resolvePatch();
      await flushMicrotasks();
    });
    expect(uploadSpy).not.toHaveBeenCalled();

    // Job fails and unlocks (isLocked: true -> false, no plan/deliverables): stale queued video must NOT auto-upload
    await act(async () => {
      renderStep1({ ...draftJob, status: 'failed', stage: 'describe', errorMessage: '拆解失败' });
      await flushMicrotasks();
    });
    expect(uploadSpy).not.toHaveBeenCalled();
  } finally {
    uploadSpy.mockRestore();
  }
});
