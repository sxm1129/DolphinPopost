// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRecipeForPreset } from '../../../shared/recipe.ts';
import { MAX_TOPIC_LEN, type HookBatchDeriveResult, type JobRecord } from '../../../shared/types.ts';
import { api } from '../api.ts';
import { JobRelayBar } from '../components/JobRelayBar.tsx';
import { ShotStrategyMatrix } from '../components/ShotStrategyMatrix.tsx';
import { Step1LinkImportBox } from '../components/Step1LinkImportBox.tsx';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

function makeJob(): JobRecord {
  const recipe = createRecipeForPreset('product_swap');
  recipe.shotPolicies = [
    {
      shotIndex: 0,
      policy: 'local_edit',
      promptOverride: '震撼特写开箱',
      hookText: '别买旧款！',
    },
    { shotIndex: 1, policy: 'keep_original' },
  ];
  return {
    id: 'job-c3-ui',
    title: 'C3 UI test',
    status: 'completed',
    stage: 'done',
    autoRun: false,
    topic: '',
    trimStartSec: 0,
    trimEndSec: 12,
    refVideoDurationSec: 12,
    anchorStrategy: 'source_edit',
    editTarget: 'object',
    voiceMode: 'native_host',
    refAudioText: '',
    models: { llm: '', image: '', video: '', videoResolution: '720P', tts: '' },
    plan: null,
    recipe,
    estimate: null,
    result: { outputMp4Url: '/api/jobs/job-c3-ui/files/project/out/final.mp4', durationSec: 12 },
    errorMessage: null,
    workDir: '/tmp/job-c3-ui',
    createdAt: '',
    updatedAt: 'rev-1',
    assets: [],
  };
}

function setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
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

describe('PR-C3 UI: Hook A/B panel, ShotStrategyMatrix override preservation & Step1LinkImportBox', () => {
  it('expands hook batch A/B panel inside JobRelayBar and derives multiple variants with tail-cache badges', async () => {
    const parent = makeJob();
    const childA = { ...parent, id: 'var-a', title: '变体 A', status: 'awaiting_confirm' as const };
    const childB = { ...parent, id: 'var-b', title: '变体 B', status: 'draft' as const };
    const mockRes: HookBatchDeriveResult = {
      parentJobId: parent.id,
      hookEndSec: 3,
      variants: [
        { job: childA, sourceSha256: 's1', label: '钩子 A', hookEndSec: 3, tailMode: 'cached_hybrid', cachedTailUnits: 1, hookPolicy: 'ai_reshoot' },
        { job: childB, sourceSha256: 's2', label: '钩子 B', hookEndSec: 3, tailMode: 'keep_original', cachedTailUnits: 0, hookPolicy: 'ai_reshoot' },
      ],
    };
    const spy = vi.spyOn(api, 'deriveHookVariants').mockResolvedValue(mockRes);
    const onDerivedVariants = vi.fn();
    const onDerivedJob = vi.fn();

    act(() => {
      root.render(
        createElement(JobRelayBar, {
          jobId: parent.id,
          onDerivedJob,
          onDerivedVariants,
          onError: vi.fn(),
        }),
      );
    });

    const toggle = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('1 母版 × N 前 3s 钩子裂变'),
    )!;
    act(() => { toggle.click(); });
    expect(container.textContent).toContain('0 额外扣费');

    const text1 = container.querySelector<HTMLInputElement>('input[name="hookText-1"]')!;
    const prompt1 = container.querySelector<HTMLInputElement>('input[name="hookPrompt-1"]')!;
    const prompt2 = container.querySelector<HTMLInputElement>('input[name="hookPrompt-2"]')!;
    act(() => {
      setInputValue(text1, '别买普通款！');
      setInputValue(prompt1, '快速拉近特写');
      setInputValue(prompt2, '价格直接对比');
    });

    const submit = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('批量创建钩子变体（2 条）'),
    )!;
    await act(async () => { submit.click(); });

    expect(spy).toHaveBeenCalledWith(parent.id, {
      hookEndSec: 3,
      hookPolicy: 'ai_reshoot',
      variants: [
        { label: '钩子 A', hookPrompt: '快速拉近特写', hookText: '别买普通款！' },
        { label: '钩子 B', hookPrompt: '价格直接对比' },
      ],
    });
    expect(onDerivedVariants).toHaveBeenCalledWith([childA, childB]);
    expect(container.textContent).toContain('命中后段缓存 1 段');
    expect(container.textContent).toContain('后段保留原片段（0 费）');
    expect(container.textContent).not.toContain('keep_original');
  });

  it('displays hook override badge in ShotStrategyMatrix and preserves promptOverride/hookText on policy change', async () => {
    const job = makeJob();
    const updateSpy = vi.spyOn(api, 'updateJob').mockImplementation(async (_id, patch) => ({
      job: { ...job, ...patch, updatedAt: 'rev-2' } as JobRecord,
    }));

    act(() => {
      root.render(
        createElement(ShotStrategyMatrix, {
          job,
          shots: [
            { shotIndex: 0, fromSec: 0, toSec: 3 },
            { shotIndex: 1, fromSec: 3, toSec: 12 },
          ],
          sourceDurationSec: 12,
          onJobUpdated: vi.fn(),
          onError: vi.fn(),
        }),
      );
    });
    expect(container.textContent).toContain('钩子覆盖：别买旧款！');

    const sel = container.querySelector<HTMLSelectElement>('select[name="shotPolicy-0"]')!;
    await act(async () => {
      sel.value = 'ai_reshoot';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(updateSpy).toHaveBeenCalledTimes(1);
    expect(updateSpy.mock.calls[0]![1].recipe?.shotPolicies?.[0]).toEqual({
      shotIndex: 0,
      policy: 'ai_reshoot',
      promptOverride: '震撼特写开箱',
      hookText: '别买旧款！',
    });
  });

  it('renders graceful disconnected local fallback and connected OpenAPI quote/parse flow in Step1LinkImportBox', async () => {
    const onApply = vi.fn();
    act(() => {
      root.render(
        createElement(Step1LinkImportBox, {
          jobId: 'job-c3-ui',
          popostLink: { connected: false, source: 'none', baseOrigin: 'https://popost.ai', cliBuilt: true },
          onApplyReferenceText: onApply,
          onError: vi.fn(),
        }),
      );
    });
    expect(container.textContent).toContain('未检测到可选 POPOST_API_KEY');
    expect(container.querySelector('input[name="socialLinkUrl"]')).toBeNull();
    const ta = container.querySelector<HTMLTextAreaElement>('textarea[name="fallbackReferenceCopy"]')!;
    act(() => { setInputValue(ta, '本地粘贴参考卖点文案'); });
    const applyBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('填入参考文案到主题'),
    )!;
    act(() => { applyBtn.click(); });
    expect(onApply).toHaveBeenCalledWith('本地粘贴参考卖点文案');

    const updatedJob = makeJob();
    const quoteSpy = vi.spyOn(api, 'quotePopostLink').mockResolvedValue({
      ok: true,
      charged: false,
      linkParse: { creditsPerLink: 2, balance: 15, sufficient: true },
    });
    const impSpy = vi.spyOn(api, 'importLinkToJob').mockResolvedValue({
      ok: true,
      sourceUrl: 'https://www.douyin.com/video/1',
      platform: 'douyin',
      title: '演示视频',
      kind: 'video',
      hasVideo: true,
      durationSec: 12.5,
      job: updatedJob,
      chargedCredits: 2,
    });
    const onJobUpdated = vi.fn();
    act(() => {
      root.render(
        createElement(Step1LinkImportBox, {
          jobId: 'job-c3-ui',
          popostLink: { connected: true, source: 'env', baseOrigin: 'https://popost.ai', cliBuilt: true },
          onJobUpdated,
          onApplyReferenceText: onApply,
          onError: vi.fn(),
        }),
      );
    });
    expect(container.textContent).toContain('公开 OpenAPI');
    const urlInput = container.querySelector<HTMLInputElement>('input[name="socialLinkUrl"]')!;
    act(() => { setInputValue(urlInput, 'https://www.douyin.com/video/1'); });
    const qBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('查询解析价格'),
    )!;
    await act(async () => { qBtn.click(); });
    expect(quoteSpy).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('15');

    const checkbox = container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    act(() => { checkbox.click(); });
    const pBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('解析并导入参考素材'),
    )!;
    await act(async () => { pBtn.click(); });
    expect(impSpy).toHaveBeenCalledWith('job-c3-ui', {
      url: 'https://www.douyin.com/video/1',
      confirm: true,
      maxCredits: 2,
    });
    expect(onJobUpdated).toHaveBeenCalledWith(updatedJob);
    expect(container.textContent).toContain('已导入 douyin 原视频');
  });

  it('[R1 regressions] clamps fallback copy to MAX_TOPIC_LEN, runs replace-confirm/onVideoImported, and resets busy state on jobId switch', async () => {
    const onApply = vi.fn();
    act(() => {
      root.render(
        createElement(Step1LinkImportBox, {
          jobId: 'j-1',
          popostLink: { connected: false, source: 'none', baseOrigin: 'https://popost.ai', cliBuilt: true },
          onApplyReferenceText: onApply,
          onError: vi.fn(),
        }),
      );
    });
    const ta = container.querySelector<HTMLTextAreaElement>('textarea[name="fallbackReferenceCopy"]')!;
    act(() => { setInputValue(ta, '字'.repeat(MAX_TOPIC_LEN + 80)); });
    expect(ta.value.length).toBe(MAX_TOPIC_LEN);
    const applyBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('填入参考文案到主题'),
    )!;
    act(() => { applyBtn.click(); });
    expect(onApply).toHaveBeenCalledWith('字'.repeat(MAX_TOPIC_LEN));

    // When onBeforeVideoImport returns false, importLinkToJob must NOT be called
    const impSpy = vi.spyOn(api, 'importLinkToJob').mockResolvedValue({
      ok: true,
      sourceUrl: 'https://www.douyin.com/video/2',
      platform: 'douyin',
      title: 't',
      kind: 'video',
      hasVideo: true,
      durationSec: 5,
      job: makeJob(),
    });
    const onBefore = vi.fn(async () => false);
    const onVideoImported = vi.fn();
    const busyEvents: boolean[] = [];
    act(() => {
      root.render(
        createElement(Step1LinkImportBox, {
          jobId: 'j-2',
          popostLink: { connected: true, source: 'env', baseOrigin: 'https://popost.ai', cliBuilt: true },
          onBeforeVideoImport: onBefore,
          onVideoImported,
          onBusyChange: (b) => busyEvents.push(b),
          onError: vi.fn(),
        }),
      );
    });
    act(() => {
      setInputValue(container.querySelector<HTMLInputElement>('input[name="socialLinkUrl"]')!, 'https://www.douyin.com/video/2');
      setInputValue(container.querySelector<HTMLInputElement>('input[name="socialLinkMaxCredits"]')!, '3');
      container.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click();
    });
    const pBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('解析并导入参考素材'),
    )!;
    await act(async () => { pBtn.click(); });
    expect(onBefore).toHaveBeenCalledTimes(1);
    expect(impSpy).not.toHaveBeenCalled();
    expect(busyEvents.at(-1)).toBe(false);

    // Switching jobId mid-flight resets busy state and drops stale response
    let resolveLate!: (v: { ok: true; charged: false }) => void;
    vi.spyOn(api, 'quotePopostLink').mockImplementation(() => new Promise((r) => { resolveLate = r; }));
    act(() => {
      Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('查询解析价格'))!.click();
    });
    expect(busyEvents.at(-1)).toBe(true);
    act(() => {
      root.render(
        createElement(Step1LinkImportBox, {
          jobId: 'j-3',
          popostLink: { connected: true, source: 'env', baseOrigin: 'https://popost.ai', cliBuilt: true },
          onBusyChange: (b) => busyEvents.push(b),
          onError: vi.fn(),
        }),
      );
    });
    expect(busyEvents.at(-1)).toBe(false);
    await act(async () => { resolveLate({ ok: true, charged: false }); });
    expect(container.querySelector<HTMLInputElement>('input[name="socialLinkUrl"]')!.value).toBe('');
  });
});
