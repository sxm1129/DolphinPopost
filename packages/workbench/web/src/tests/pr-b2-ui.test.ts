// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRecipeForPreset } from '../../../shared/recipe.ts';
import type { JobRecord, WorkbenchPublicConfig } from '../../../shared/types.ts';
import { ConfirmDialogProvider } from '../components/ConfirmDialog.tsx';
import { SettingsDrawer } from '../components/SettingsDrawer.tsx';
import { Step3Progress } from '../components/Step3Progress.tsx';
import { Step4Deliver } from '../components/Step4Deliver.tsx';

let root: Root;
let container: HTMLElement;

function makeOverseasJob(overrides: Partial<JobRecord> = {}): JobRecord {
  const now = '2026-12-31T00:00:00.000Z';
  const recipe = createRecipeForPreset('overseas_dub');
  recipe.audioMix.mode = 'replace_voice_keep_bgm';
  recipe.captionErase.endCardCta = { enabled: true, title: '立即体验', subtitle: '', durationSec: 2 };
  return {
    id: 'job-b2-ui',
    title: 'Overseas Dub',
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
    recipe,
    models: { llm: '', image: '', video: '', videoResolution: '720P', tts: '' },
    plan: {
      referenceDurationSec: 8,
      shotCount: 1,
      hasSplitScreen: false,
      anchorPrompt: '',
      beats: [],
      shots: [{ id: 's1', kind: 'host_talk', seconds: 8, aspect: '9:16', prompt: 'p' }],
    },
    estimate: null,
    result: {
      outputMp4Url: '/api/jobs/job-b2-ui/files/project/out/final.mp4',
      studioExportAvailable: true,
      orphanedBudgetCount: 2,
    },
    errorMessage: null,
    workDir: '/tmp/job-b2-ui',
    createdAt: now,
    updatedAt: now,
    assets: [
      {
        id: 'voice-1',
        jobId: 'job-b2-ui',
        role: 'voice_track',
        filename: 'voice.m4a',
        relPath: 'project/assets/voice.m4a',
        mime: 'audio/mp4',
        sizeBytes: 100,
        url: '/api/jobs/job-b2-ui/files/project/assets/voice.m4a',
        createdAt: now,
      },
    ],
    ...overrides,
  };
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

describe('PR-B2 UI: Studio export notification banner & dual-track budget fuse', () => {
  it('renders top Studio export banner with post-processing checkbox and sends reapplyPostProcessing false when checked', async () => {
    const syncBodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/studio/sync')) {
        syncBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return new Response(JSON.stringify({
          job: makeOverseasJob({ result: { outputMp4Url: '/api/jobs/job-b2-ui/files/project/out/final.mp4', studioExportAvailable: false } }),
          reapplyPostProcessing: syncBodies.at(-1)?.reapplyPostProcessing,
          postProcessingReapplied: Boolean(syncBodies.at(-1)?.reapplyPostProcessing),
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    const onSynced = vi.fn();

    await act(async () => {
      root.render(
        createElement(
          ConfirmDialogProvider,
          null,
          createElement(Step4Deliver, {
            job: makeOverseasJob(),
            studioExportReady: {
              jobId: 'job-b2-ui',
              relPath: 'project/.studio/exports/dub.mp4',
              sizeBytes: 2 * 1024 * 1024,
              mtimeMs: Date.now(),
              sourceHash: 'abc123',
            },
            onStudioExportSynced: onSynced,
            onError: vi.fn(),
          }),
        ),
      );
    });

    expect(container.textContent).toContain('检测到 Studio 新导出成片');
    expect(container.textContent).toContain('仅使用 Studio 原始音画、不叠加片尾 CTA');
    expect(container.textContent).toContain('待核销未决预留');
    expect(container.textContent).not.toContain('orphaned_unknown');

    const checkbox = container.querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(checkbox.checked).toBe(false);
    await act(async () => {
      checkbox.click();
    });
    expect(checkbox.checked).toBe(true);

    const syncBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('一键同步并更新交付成片'),
    )!;
    await act(async () => {
      syncBtn.click();
    });

    expect(syncBodies).toEqual([{ reapplyPostProcessing: false }]);
    expect(onSynced).toHaveBeenCalledTimes(1);
  });

  it('shows orphaned budget warning in Step3Progress and calls /budget/resolve', async () => {
    const resolvedPayloads: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).endsWith('/budget/resolve')) {
          resolvedPayloads.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
          return new Response(JSON.stringify({
            ok: true,
            resolvedCount: 2,
            job: makeOverseasJob({ status: 'failed', stage: 'video_gen', result: {} }),
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response('{}', { status: 200 });
      }),
    );
    const onUpdated = vi.fn();

    await act(async () => {
      root.render(
        createElement(
          ConfirmDialogProvider,
          null,
          createElement(Step3Progress, {
            job: makeOverseasJob({ status: 'failed', stage: 'video_gen' }),
            onJobUpdated: onUpdated,
            onError: vi.fn(),
          }),
        ),
      );
    });

    expect(container.textContent).toContain('待核销未决预留');
    expect(container.textContent).not.toContain('orphaned_unknown');
    const releaseBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('确认未扣费并释放额度'),
    )!;
    await act(async () => {
      releaseBtn.click();
    });
    const confirmBtn = document.querySelector<HTMLButtonElement>('dialog[open] button.wb-btn-danger');
    expect(confirmBtn).not.toBeNull();
    expect(resolvedPayloads).toEqual([]);
    await act(async () => {
      confirmBtn!.click();
    });
    expect(resolvedPayloads).toEqual([{ resolution: 'released' }]);
    expect(onUpdated).toHaveBeenCalled();
  });

  it('renders budget fuse card and orphan badge in SettingsDrawer and submits parsed budget patch', async () => {
    let savedPatch: Record<string, unknown> | null = null;
    const config: WorkbenchPublicConfig = {
      baseUrl: 'https://maas.example',
      hasApiKey: false,
      maskedApiKey: '',
      defaults: { llm: '', image: '', video: '', videoResolution: '480P', tts: '' },
      budget: { maxBillableUnitsPerJob: 3, maxDailyBillableUnits: 10, maxDailyAmountByCurrency: { USD: 5 } },
      budgetSummary: {
        dayUtc: '2026-12-31',
        limits: { maxBillableUnitsPerJob: 3, maxDailyBillableUnits: 10, maxDailyAmountByCurrency: { USD: 5 } },
        dailyBillableUnitsUsed: 4,
        dailyBillableUnitsLimit: 10,
        dailyByCurrency: [{ currency: 'USD', used: 2.5, reserved: 1, committed: 1.5, orphanedUnknown: 0, limit: 5 }],
        orphanedCount: 1,
      },
      tools: { cliBuilt: true, ffmpeg: true, chrome: true, asr: false, ocr: false, genAdapter: true, ttsAdapter: true },
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).endsWith('/api/config') && init?.method === 'PUT') {
          savedPatch = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>;
          return new Response(JSON.stringify({ ...config, budget: savedPatch.budget }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response('{}', { status: 200 });
      }),
    );

    await act(async () => {
      root.render(
        createElement(SettingsDrawer, {
          config,
          models: { llm: [], image: [], video: [], tts: [], all: [] },
          onClose: vi.fn(),
          onSaved: vi.fn(),
        }),
      );
    });

    expect(container.textContent).toContain('本地预算保险丝（双轨上限）');
    expect(container.textContent).toContain('待核对中断预留 1 条');
    const amountsInput = container.querySelector('#settings-budget-daily-amounts') as HTMLInputElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(amountsInput, 'USD:12, CNY:40');
      amountsInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const saveBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('保存配置'),
    )!;
    await act(async () => {
      saveBtn.click();
    });

    expect(savedPatch).toEqual({
      budget: {
        maxDailyAmountByCurrency: { USD: 12, CNY: 40 },
      },
    });
  });
});

describe('PR-B2 R1 UI regression guards', () => {
  it('hides skip-post-processing checkbox when audioMix separationEngine is off and CTA is disabled', async () => {
    const job = makeOverseasJob({ result: { outputMp4Url: '/api/jobs/job-b2-ui/files/project/out/final.mp4', studioExportAvailable: true } });
    job.recipe!.audioMix.separationEngine = 'off';
    job.recipe!.captionErase.endCardCta!.enabled = false;
    await act(async () => {
      root.render(createElement(ConfirmDialogProvider, null, createElement(Step4Deliver, { job, onError: vi.fn() })));
    });
    expect(container.textContent).toContain('检测到 Studio 新导出成片');
    expect(container.textContent).not.toContain('仅使用 Studio 原始音画、不叠加片尾 CTA');
  });

  it('syncs budget inputs from freshCfg on configLoadFailed refresh so partial budget edit does not wipe daily caps', async () => {
    let savedPatch: Record<string, unknown> | null = null;
    const freshCfg: WorkbenchPublicConfig = {
      baseUrl: 'https://maas.example',
      hasApiKey: true,
      maskedApiKey: 'sk-1****',
      defaults: { llm: 'l', image: 'i', video: 'v', videoResolution: '480P', tts: 't' },
      budget: { maxBillableUnitsPerJob: 2, maxDailyBillableUnits: 10, maxDailyAmountByCurrency: { USD: 5 } },
      tools: { cliBuilt: true, ffmpeg: true, chrome: true, asr: false, ocr: false, genAdapter: true, ttsAdapter: true },
    };
    const fallbackCfg: WorkbenchPublicConfig = {
      baseUrl: '',
      hasApiKey: false,
      maskedApiKey: '',
      defaults: { llm: '', image: '', video: '', videoResolution: '480P', tts: '' },
      tools: { cliBuilt: false, ffmpeg: false, asr: false, ocr: false, genAdapter: false, ttsAdapter: false },
    };
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/config') && (!init?.method || init.method === 'GET')) {
        return new Response(JSON.stringify(freshCfg), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.endsWith('/api/maas/models')) {
        return new Response(JSON.stringify({ llm: ['l'], image: ['i'], video: ['v'], tts: ['t'], all: ['l', 'i', 'v', 't'] }), {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/api/config') && init?.method === 'PUT') {
        savedPatch = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>;
        return new Response(JSON.stringify({ ...freshCfg, budget: savedPatch.budget }), {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('{}', { status: 200 });
    }));
    await act(async () => {
      root.render(createElement(SettingsDrawer, {
        config: fallbackCfg,
        configLoadFailed: true,
        models: { llm: [], image: [], video: [], tts: [], all: [] },
        onClose: vi.fn(),
        onSaved: vi.fn(),
      }));
    });
    const refreshBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('刷新模型列表'))!;
    await act(async () => { refreshBtn.click(); });
    const jobUnitsInput = container.querySelector('#settings-budget-job-units') as HTMLInputElement;
    expect(jobUnitsInput.value).toBe('2');
    expect((container.querySelector('#settings-budget-daily-units') as HTMLInputElement).value).toBe('10');
    expect((container.querySelector('#settings-budget-daily-amounts') as HTMLInputElement).value).toBe('USD:5');
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(jobUnitsInput, '3');
      jobUnitsInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const saveBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('保存配置'))!;
    await act(async () => { saveBtn.click(); });
    expect(savedPatch).toEqual({
      budget: { maxBillableUnitsPerJob: 3 },
    });
  });

  it('sends only edited budget field when configLoadFailed user edits maxJobUnits BEFORE clicking refresh/save', async () => {
    let savedPatch: Record<string, unknown> | null = null;
    const freshCfg: WorkbenchPublicConfig = {
      baseUrl: 'https://maas.example',
      hasApiKey: true,
      maskedApiKey: 'sk-1****',
      defaults: { llm: 'l', image: 'i', video: 'v', videoResolution: '480P', tts: 't' },
      budget: { maxBillableUnitsPerJob: 2, maxDailyBillableUnits: 10, maxDailyAmountByCurrency: { USD: 5 } },
      tools: { cliBuilt: true, ffmpeg: true, chrome: true, asr: false, ocr: false, genAdapter: true, ttsAdapter: true },
    };
    const fallbackCfg: WorkbenchPublicConfig = {
      baseUrl: '',
      hasApiKey: false,
      maskedApiKey: '',
      defaults: { llm: '', image: '', video: '', videoResolution: '480P', tts: '' },
      tools: { cliBuilt: false, ffmpeg: false, asr: false, ocr: false, genAdapter: false, ttsAdapter: false },
    };
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/config') && (!init?.method || init.method === 'GET')) {
        return new Response(JSON.stringify(freshCfg), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.endsWith('/api/maas/models')) {
        return new Response(JSON.stringify({ llm: ['l'], image: ['i'], video: ['v'], tts: ['t'], all: ['l', 'i', 'v', 't'] }), {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/api/config') && init?.method === 'PUT') {
        savedPatch = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>;
        return new Response(JSON.stringify({ ...freshCfg, budget: { ...freshCfg.budget, ...(savedPatch.budget as Record<string, unknown>) } }), {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('{}', { status: 200 });
    }));
    await act(async () => {
      root.render(createElement(SettingsDrawer, {
        config: fallbackCfg,
        configLoadFailed: true,
        models: { llm: [], image: [], video: [], tts: [], all: [] },
        onClose: vi.fn(),
        onSaved: vi.fn(),
      }));
    });
    const jobUnitsInput = container.querySelector('#settings-budget-job-units') as HTMLInputElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(jobUnitsInput, '3');
      jobUnitsInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const refreshBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('刷新模型列表'))!;
    await act(async () => { refreshBtn.click(); });
    expect(jobUnitsInput.value).toBe('3');
    expect((container.querySelector('#settings-budget-daily-units') as HTMLInputElement).value).toBe('10');
    expect((container.querySelector('#settings-budget-daily-amounts') as HTMLInputElement).value).toBe('USD:5');
    const saveBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('保存配置'))!;
    await act(async () => { saveBtn.click(); });
    expect(savedPatch).toEqual({ budget: { maxBillableUnitsPerJob: 3 } });
  });

  it('does not send null for unseen server currencies when configLoadFailed user edits dailyAmounts BEFORE clicking refresh', async () => {
    let savedPatch: Record<string, unknown> | null = null;
    const freshCfg: WorkbenchPublicConfig = {
      baseUrl: 'https://maas.example',
      hasApiKey: true,
      maskedApiKey: 'sk-1****',
      defaults: { llm: 'l', image: 'i', video: 'v', videoResolution: '480P', tts: 't' },
      budget: { maxDailyAmountByCurrency: { USD: 5, CNY: 50 } },
      tools: { cliBuilt: true, ffmpeg: true, chrome: true, asr: false, ocr: false, genAdapter: true, ttsAdapter: true },
    };
    const fallbackCfg: WorkbenchPublicConfig = {
      baseUrl: '',
      hasApiKey: false,
      maskedApiKey: '',
      defaults: { llm: '', image: '', video: '', videoResolution: '480P', tts: '' },
      tools: { cliBuilt: false, ffmpeg: false, asr: false, ocr: false, genAdapter: false, ttsAdapter: false },
    };
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/config') && (!init?.method || init.method === 'GET')) {
        return new Response(JSON.stringify(freshCfg), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.endsWith('/api/maas/models')) {
        return new Response(JSON.stringify({ llm: ['l'], image: ['i'], video: ['v'], tts: ['t'], all: ['l', 'i', 'v', 't'] }), {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/api/config') && init?.method === 'PUT') {
        savedPatch = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>;
        return new Response(JSON.stringify({ ...freshCfg, budget: { maxDailyAmountByCurrency: { USD: 5, CNY: 50, EUR: 20 } } }), {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('{}', { status: 200 });
    }));
    await act(async () => {
      root.render(createElement(SettingsDrawer, {
        config: fallbackCfg,
        configLoadFailed: true,
        models: { llm: [], image: [], video: [], tts: [], all: [] },
        onClose: vi.fn(),
        onSaved: vi.fn(),
      }));
    });
    const amountsInput = container.querySelector('#settings-budget-daily-amounts') as HTMLInputElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(amountsInput, 'EUR:20');
      amountsInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const refreshBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('刷新模型列表'))!;
    await act(async () => { refreshBtn.click(); });
    expect(amountsInput.value).toBe('EUR:20');
    const saveBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('保存配置'))!;
    await act(async () => { saveBtn.click(); });
    expect(savedPatch).toEqual({ budget: { maxDailyAmountByCurrency: { EUR: 20 } } });
  });
});
