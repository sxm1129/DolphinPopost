// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BudgetSummary, JobRecord, WorkbenchPublicConfig } from '../../../shared/types.ts';
import { App } from '../App.tsx';
import { api, ApiError, EMPTY_MODELS, FALLBACK_CONFIG, type OrphanedBudgetItem } from '../api.ts';
import { ConfirmDialogProvider } from '../components/ConfirmDialog.tsx';
import { ErrorBoundary } from '../components/ErrorBoundary.tsx';
import { SettingsDrawer } from '../components/SettingsDrawer.tsx';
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

function makeBudgetSummary(overrides: Partial<BudgetSummary> = {}): BudgetSummary {
  return {
    dayUtc: '2027-01-02',
    limits: {},
    dailyBillableUnitsUsed: 3,
    dailyBillableUnitsLimit: 20,
    dailyByCurrency: [{ currency: 'USD', used: 2.5, reserved: 0, committed: 1, limit: 10, orphanedUnknown: 1.5 }],
    orphanedCount: 2,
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
    createdAt: '2027-01-02T00:00:00Z',
    updatedAt: '2027-01-02T00:00:00Z',
    assets: [],
    ...overrides,
  };
}

function makeOrphanItem(overrides: Partial<OrphanedBudgetItem> = {}): OrphanedBudgetItem {
  return {
    id: 'res-1',
    jobId: 'job-orphan-1',
    unitId: 'shot-01',
    quoteId: 'q-1',
    amount: 1.5,
    currency: 'USD',
    billableUnits: 2,
    createdAt: '2027-01-02T00:00:00Z',
    updatedAt: '2027-01-02T00:00:00Z',
    jobExists: false,
    ...overrides,
  };
}

async function flushMicrotasks(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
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
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('r1-web-core fixes', () => {
  it('WEB-P1-01: ErrorBoundary catches render error, retries, calls onResetHome, resets on resetKey, and copies summary', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    let shouldThrow = true;
    const onResetHome = vi.fn();

    function Boom() {
      if (shouldThrow) throw new Error('渲染炸裂');
      return createElement('div', null, '恢复正常');
    }

    await act(async () => {
      root.render(
        createElement(
          ErrorBoundary,
          { title: '步骤错误', resetKey: 'job-a', onResetHome, children: createElement(Boom) },
        ),
      );
    });

    expect(consoleError).toHaveBeenCalled();
    expect(container.textContent).toContain('步骤错误');
    expect(container.textContent).toContain('渲染炸裂');

    // Copy summary via Clipboard API
    const copyBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('复制错误摘要'),
    )!;
    await act(async () => copyBtn.click());
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText.mock.calls[0]?.[0]).toContain('渲染炸裂');
    expect(writeText.mock.calls[0]?.[0]).toContain('Context: job-a');

    // Retry clears error and renders recovered child
    shouldThrow = false;
    const retryBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === '重试')!;
    await act(async () => retryBtn.click());
    expect(container.textContent).toContain('恢复正常');

    // Trigger error again and verify onResetHome
    shouldThrow = true;
    await act(async () => {
      root.render(
        createElement(
          ErrorBoundary,
          { title: '步骤错误', resetKey: 'job-a', onResetHome, children: createElement(Boom) },
        ),
      );
    });
    expect(container.textContent).toContain('渲染炸裂');

    shouldThrow = false;
    const homeBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('返回首页'),
    )!;
    await act(async () => homeBtn.click());
    expect(onResetHome).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('恢复正常');

    // Trigger error again and verify resetKey change automatically clears error
    shouldThrow = true;
    await act(async () => {
      root.render(
        createElement(
          ErrorBoundary,
          { title: '步骤错误', resetKey: 'job-a', onResetHome, children: createElement(Boom) },
        ),
      );
    });
    expect(container.textContent).toContain('渲染炸裂');

    shouldThrow = false;
    await act(async () => {
      root.render(
        createElement(
          ErrorBoundary,
          { title: '步骤错误', resetKey: 'job-b', onResetHome, children: createElement(Boom) },
        ),
      );
    });
    expect(container.textContent).toContain('恢复正常');
  });

  it('CMA-01: api.resolveGlobalOrphanedBudget sends scope: all and ApiError exposes HTTP status', async () => {
    const request = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/budget/resolve' && init?.method === 'POST') {
        return Response.json({
          ok: true,
          resolvedCount: 2,
          budgetSummary: makeBudgetSummary({ orphanedCount: 0 }),
        });
      }
      return Response.json({ error: '会话不存在' }, { status: 404 });
    });
    vi.stubGlobal('fetch', request);

    await api.resolveGlobalOrphanedBudget({ resolution: 'released', scope: 'all' });
    expect(request).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body))).toEqual({
      resolution: 'released',
      scope: 'all',
    });

    await expect(api.touchStudioSession('missing-job')).rejects.toSatisfy(
      (err: unknown) => err instanceof ApiError && err.status === 404 && err.message === '会话不存在',
    );
  });

  it('WEB-P1-03 + CMA-01 + CMA-02: SettingsDrawer confirms global release with scope: all and Escape does not close drawer while dialog is open', async () => {
    const items = [
      makeOrphanItem({ id: 'res-1', jobId: 'job-old', unitId: 'shot-01', amount: 1.5, currency: 'USD', billableUnits: 2, jobExists: false }),
      makeOrphanItem({ id: 'res-2', jobId: 'job-2', unitId: 'shot-02', amount: 0.5, currency: 'USD', billableUnits: 1, jobExists: true }),
    ];
    const resolveBodies: unknown[] = [];
    const request = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/budget/orphaned') {
        return Response.json({
          ok: true,
          items,
          budgetSummary: makeBudgetSummary({ orphanedCount: 2 }),
        });
      }
      if (url === '/api/budget/resolve' && init?.method === 'POST') {
        resolveBodies.push(JSON.parse(String(init.body)));
        return Response.json({
          ok: true,
          resolvedCount: 2,
          budgetSummary: makeBudgetSummary({ orphanedCount: 0 }),
        });
      }
      return Response.json({});
    });
    vi.stubGlobal('fetch', request);

    const onClose = vi.fn();
    await act(async () => {
      root.render(
        createElement(
          ConfirmDialogProvider,
          null,
          createElement(SettingsDrawer, {
            config: makeConfig({ budgetSummary: makeBudgetSummary({ orphanedCount: 2 }) }),
            models: EMPTY_MODELS,
            onClose,
            onSaved: vi.fn(),
          }),
        ),
      );
      await flushMicrotasks();
    });

    const releaseAllBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.trim() === '释放全部',
    )!;
    await act(async () => releaseAllBtn.click());

    const dialog = document.querySelector<HTMLDialogElement>('dialog[open]');
    expect(dialog).not.toBeNull();
    expect(dialog!.textContent).toContain('共 2 条');
    expect(dialog!.textContent).toContain('USD 2.00');
    expect(dialog!.textContent).toContain('1 条已删除任务');
    const dangerConfirmBtn = dialog!.querySelector<HTMLButtonElement>('button.wb-btn-danger');
    expect(dangerConfirmBtn).not.toBeNull();
    expect(resolveBodies).toHaveLength(0);

    // CMA-02: Escape while <dialog open> is present must NOT close SettingsDrawer
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(onClose).not.toHaveBeenCalled();

    // Tab while <dialog open> is present must NOT pull focus back into drawer
    const drawerEl = container.querySelector<HTMLElement>('.wb-modal[role="dialog"]');
    const firstBtn = drawerEl?.querySelector<HTMLElement>('button');
    const tabEvent = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    await act(async () => {
      drawerEl?.dispatchEvent(tabEvent);
    });
    expect(tabEvent.defaultPrevented).toBe(false);
    expect(document.activeElement).not.toBe(firstBtn);

    // Confirm release all -> sends scope: 'all'
    await act(async () => dangerConfirmBtn!.click());
    await act(async () => flushMicrotasks());
    expect(resolveBodies).toEqual([{ resolution: 'released', scope: 'all' }]);
    expect(document.querySelector('dialog[open]')).toBeNull();
  });

  it('WEB-P1-03: Step3Progress gates orphaned budget committed/released actions with ConfirmDialog', async () => {
    const resolveBodies: unknown[] = [];
    const job = makeJob({
      id: 'job-orphan',
      title: '中断任务',
      status: 'failed',
      stage: 'video_gen',
      result: {
        orphanedBudgetCount: 3,
      },
    });
    const request = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/jobs/job-orphan/budget/resolve' && init?.method === 'POST') {
        resolveBodies.push(JSON.parse(String(init.body)));
        return Response.json({
          ok: true,
          resolvedCount: 3,
          job: { ...job, result: { orphanedBudgetCount: 0 } },
          budgetSummary: makeBudgetSummary({ orphanedCount: 0 }),
        });
      }
      return Response.json({ job });
    });
    vi.stubGlobal('fetch', request);

    await act(async () => {
      root.render(
        createElement(
          ConfirmDialogProvider,
          null,
          createElement(Step3Progress, {
            job,
            onJobUpdated: vi.fn(),
            onError: vi.fn(),
          }),
        ),
      );
    });

    const releaseBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('确认未扣费并释放额度'),
    )!;
    await act(async () => releaseBtn.click());
    let dialog = document.querySelector<HTMLDialogElement>('dialog[open]')!;
    expect(dialog).not.toBeNull();
    expect(dialog.textContent).toContain('3 条');
    expect(dialog.textContent).toContain('中断任务');
    expect(dialog.querySelector('button.wb-btn-danger')).not.toBeNull();

    // Cancel first -> no API call
    const cancelBtn = [...dialog.querySelectorAll('button')].find((b) => b.textContent?.trim() === '取消')!;
    await act(async () => cancelBtn.click());
    expect(resolveBodies).toHaveLength(0);

    // Confirm committed -> non-danger button
    const commitBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('核对后记为已结算'),
    )!;
    await act(async () => commitBtn.click());
    dialog = document.querySelector<HTMLDialogElement>('dialog[open]')!;
    expect(dialog).not.toBeNull();
    expect(dialog.querySelector('button.wb-btn-danger')).toBeNull();
    const confirmCommitBtn = dialog.querySelector<HTMLButtonElement>('button.wb-btn-primary')!;
    await act(async () => confirmCommitBtn.click());
    await act(async () => flushMicrotasks());
    expect(resolveBodies).toEqual([{ resolution: 'committed' }]);
  });

  it('WEB-P1-06: EventSource.CLOSED refetches active job and advances out of generating', async () => {
    class MockEventSource extends EventTarget {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSED = 2;
      static instances: MockEventSource[] = [];
      readyState = MockEventSource.OPEN;
      onerror: ((ev: Event) => void) | null = null;
      onopen: ((ev: Event) => void) | null = null;
      constructor(public url: string) {
        super();
        MockEventSource.instances.push(this);
      }
      close() {
        this.readyState = MockEventSource.CLOSED;
      }
    }
    MockEventSource.instances = [];
    vi.stubGlobal('EventSource', MockEventSource);

    const generatingJob = makeJob({
      id: 'job-gen',
      title: '生成中任务',
      status: 'generating',
      stage: 'video_gen',
      updatedAt: '2027-01-02T00:01:00Z',
    });
    const completedJob = makeJob({
      id: 'job-gen',
      title: '生成中任务',
      status: 'completed',
      stage: 'done',
      updatedAt: '2027-01-02T00:02:00Z',
      result: { outputMp4Url: '/api/jobs/job-gen/output.mp4' },
    });
    let getJobCount = 0;
    const request = vi.fn(async (url: string) => {
      if (url === '/api/config') return Response.json(makeConfig());
      if (url === '/api/maas/models') return Response.json(EMPTY_MODELS);
      if (url.startsWith('/api/jobs?')) return Response.json({ jobs: [getJobCount > 1 ? completedJob : generatingJob], total: 1 });
      if (url === '/api/jobs/job-gen') {
        getJobCount += 1;
        return Response.json({
          job: getJobCount === 1 ? generatingJob : completedJob,
          events: getJobCount === 1
            ? [{ id: 1, jobId: 'job-gen', level: 'info', stage: 'video_gen', message: '开始生成', createdAt: '2027-01-02T00:01:00Z' }]
            : [{ id: 2, jobId: 'job-gen', level: 'info', stage: 'done', message: '已完成', createdAt: '2027-01-02T00:02:00Z' }],
        });
      }
      return Response.json({});
    });
    vi.stubGlobal('fetch', request);

    await act(async () => {
      root.render(createElement(App));
      await flushMicrotasks(8);
    });

    expect(MockEventSource.instances.length).toBeGreaterThan(0);
    const es = MockEventSource.instances[0]!;
    await act(async () => {
      es.readyState = MockEventSource.CLOSED;
      es.onerror?.(new Event('error'));
      await flushMicrotasks(8);
    });

    expect(getJobCount).toBeGreaterThanOrEqual(2);
    expect(container.querySelector('.wb-step-pill.active')?.textContent).toContain('④');
    expect(container.textContent).toContain('原片 vs 复刻成片并排同步对比');
    expect(container.textContent).toContain('[done] 已完成');
  });

  it('WEB-P1-07: stops Studio heartbeat polling immediately on 404 and after 3 consecutive transient failures', async () => {
    vi.useFakeTimers();
    class MockEventSource extends EventTarget {
      static CLOSED = 2;
      readyState = 1;
      onerror: ((ev: Event) => void) | null = null;
      onopen: ((ev: Event) => void) | null = null;
      close() {}
    }
    vi.stubGlobal('EventSource', MockEventSource);
    vi.stubGlobal('open', vi.fn(() => null));

    const completedJob = makeJob({
      id: 'job-studio',
      title: '精修任务',
      status: 'completed',
      stage: 'done',
      plan: {
        referenceDurationSec: 6,
        shotCount: 1,
        hasSplitScreen: false,
        anchorPrompt: '',
        beats: [],
        shots: [{ id: 's1', kind: 'host_talk', seconds: 6, aspect: '9:16', prompt: '画面' }],
      },
      result: {
        outputMp4Url: '/api/jobs/job-studio/output.mp4',
      },
    });

    let heartbeatMode: '404' | '500' = '404';
    let heartbeatCalls = 0;
    const request = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/config') return Response.json(makeConfig());
      if (url === '/api/maas/models') return Response.json(EMPTY_MODELS);
      if (url.startsWith('/api/jobs?')) return Response.json({ jobs: [completedJob], total: 1 });
      if (url === '/api/jobs/job-studio') return Response.json({ job: completedJob, events: [] });
      if (url === '/api/jobs/job-studio/studio' && init?.method === 'POST') {
        return Response.json({
          url: 'http://127.0.0.1:4321/studio',
          port: 4321,
          startedAt: '2027-01-02T00:00:00Z',
        });
      }
      if (url === '/api/jobs/job-studio/studio/heartbeat' && init?.method === 'POST') {
        heartbeatCalls += 1;
        return Response.json(
          { error: heartbeatMode === '404' ? 'Studio 不存在' : '临时故障' },
          { status: heartbeatMode === '404' ? 404 : 500 },
        );
      }
      return Response.json({});
    });
    vi.stubGlobal('fetch', request);

    await act(async () => {
      root.render(createElement(App));
      await flushMicrotasks(8);
    });

    // Open Studio to start heartbeat polling
    const openStudioBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('内嵌打开 Studio'),
    )!;
    await act(async () => {
      openStudioBtn.click();
      await flushMicrotasks(6);
    });

    // Advance 5s -> 1st heartbeat gets 404 -> immediately stops polling and surfaces notice
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
      await flushMicrotasks(6);
    });
    expect(heartbeatCalls).toBe(1);
    expect(container.textContent).toContain('HTTP 404');

    // Advancing more time must NOT poll the dead session again
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
      await flushMicrotasks(6);
    });
    expect(heartbeatCalls).toBe(1);

    // Reopen Studio and verify 3 consecutive 500 failures stop polling and surface notice
    heartbeatMode = '500';
    heartbeatCalls = 0;
    const reopenBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('内嵌打开 Studio'),
    )!;
    await act(async () => {
      reopenBtn.click();
      await flushMicrotasks(6);
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
      await flushMicrotasks(4);
    });
    expect(heartbeatCalls).toBe(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
      await flushMicrotasks(4);
    });
    expect(heartbeatCalls).toBe(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
      await flushMicrotasks(6);
    });
    expect(heartbeatCalls).toBe(3);
    expect(container.textContent).toContain('连续失败 3 次');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
      await flushMicrotasks(4);
    });
    expect(heartbeatCalls).toBe(3);
  });

  it('WEB-P2-06: handleLoadMoreJobs ignores stale error after refreshSeqRef advances', async () => {
    const instances: MockEventSource[] = [];
    class MockEventSource extends EventTarget {
      static CLOSED = 2;
      readyState = 1;
      onerror: ((ev: Event) => void) | null = null;
      onopen: ((ev: Event) => void) | null = null;
      constructor() {
        super();
        instances.push(this);
      }
      close() {}
    }
    vi.stubGlobal('EventSource', MockEventSource);

    const job1 = makeJob({ id: 'job-1', title: '任务一', status: 'draft' });
    let rejectLoadMore!: (err: Error) => void;
    const request = vi.fn(async (url: string) => {
      if (url === '/api/config') return Response.json(makeConfig());
      if (url === '/api/maas/models') return Response.json(EMPTY_MODELS);
      if (url.startsWith('/api/jobs?limit=50&offset=1')) {
        return await new Promise<Response>((_resolve, reject) => {
          rejectLoadMore = reject;
        });
      }
      if (url.startsWith('/api/jobs?')) {
        return Response.json({ jobs: [job1], total: 60 });
      }
      if (url === '/api/jobs/job-1') return Response.json({ job: job1, events: [] });
      return Response.json({});
    });
    vi.stubGlobal('fetch', request);

    await act(async () => {
      root.render(createElement(App));
      await flushMicrotasks(8);
    });

    const loadMoreBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('加载更多'),
    )!;
    expect(loadMoreBtn).toBeDefined();
    await act(async () => {
      loadMoreBtn.click();
      await flushMicrotasks(2);
    });

    // Trigger refreshJobList via snapshot event so refreshSeqRef increments
    await act(async () => {
      instances[0]!.dispatchEvent(
        new MessageEvent('snapshot', {
          data: JSON.stringify({
            job: { ...job1, updatedAt: '2027-01-02T00:05:00Z' },
            events: [],
          }),
        }),
      );
      await flushMicrotasks(6);
    });

    await act(async () => {
      rejectLoadMore(new Error('过期的分页加载失败'));
      await flushMicrotasks(6);
    });

    expect(container.textContent).not.toContain('过期的分页加载失败');
  });
});
