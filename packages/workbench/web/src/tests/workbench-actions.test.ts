// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { JobRecord } from '../../../shared/types.ts';
import { Step1Inputs } from '../components/Step1Inputs.tsx';
import { Step2ReviewPlan } from '../components/Step2ReviewPlan.tsx';
import { Step3Progress } from '../components/Step3Progress.tsx';

const models = { llm: [], image: [], video: [], tts: [], all: [] };
const props = { models, onError: vi.fn(), onJobUpdated: vi.fn() };
const request = vi.fn();
const confirm = vi.fn();
let container: HTMLElement;
let root: Root;
let job: JobRecord;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', request.mockReset().mockImplementation(() => Response.json({ job })));
  vi.stubGlobal('confirm', confirm.mockReset().mockReturnValue(false));
  container = document.createElement('div');
  root = createRoot(container);
  const createdAt = new Date().toISOString();
  job = {
    id: 'j', title: '测试', status: 'failed', stage: 'video_gen', autoRun: false,
    topic: '', trimStartSec: 0, trimEndSec: 10, refVideoDurationSec: 12,
    anchorStrategy: 'faithful_bg', voiceMode: 'native_host', refAudioText: '',
    models: { llm: '', image: '', video: 'v', videoResolution: '480P', tts: '' },
    plan: {
      referenceDurationSec: 10, shotCount: 1, hasSplitScreen: false, anchorPrompt: '',
      beats: [], shots: [{ id: 'host', kind: 'host_talk', seconds: 10, aspect: '9:16', prompt: '已修改' }],
    },
    estimate: null, result: null, errorMessage: null, workDir: '', createdAt, updatedAt: createdAt,
    assets: [{ id: 'ref', jobId: 'j', role: 'ref_video', filename: 'ref.mp4', relPath: 'ref.mp4',
      mime: 'video/mp4', sizeBytes: 1, url: '/ref.mp4', createdAt }],
  };
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

async function click(label: string) {
  const button = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes(label));
  expect(button?.disabled).toBe(false);
  await act(async () => button!.click());
}

it.each(['脚本方案', 'Studio'])('checks %s before Step 1 reanalysis even without a trim change', async (warning) => {
  if (warning === 'Studio') job.result = { studioModifiedAt: job.updatedAt };
  act(() => root.render(createElement(Step1Inputs, { ...props, job })));
  await click('拆解与规划');
  expect(confirm).toHaveBeenCalledWith(expect.stringContaining(warning));
  expect(request).not.toHaveBeenCalled();
  confirm.mockReturnValue(true);
  await click('拆解与规划');
  expect(request.mock.calls.map(([url]) => url)).toEqual(['/api/jobs/j/analyze']);
});

it('keeps the destructive trim warning ahead of the general reanalysis warning', async () => {
  act(() => root.render(createElement(Step1Inputs, { ...props, job })));
  const trim = container.querySelector<HTMLInputElement>('#step1-trim-start')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(trim, '1');
    trim.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await click('拆解与规划');
  expect(confirm).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('永久删除整个 project/'));
  expect(request).not.toHaveBeenCalled();
});

it('does not prompt for the first analysis', async () => {
  job.plan = null;
  job.status = 'draft';
  act(() => root.render(createElement(Step1Inputs, { ...props, job })));
  await click('拆解与规划');
  expect(confirm).not.toHaveBeenCalled();
  expect(request.mock.calls.map(([url]) => url)).toEqual(['/api/jobs/j/analyze']);
});

it.each(['failed', 'cancelled'] as const)('routes %s multi-shot retries through Studio and cost confirmation', async (status) => {
  job.status = status;
  job.plan!.shotCount = 2;
  job.plan!.shots.push({ id: 'cut', kind: 'broll', mode: 'cutaway', seconds: 4,
    aspect: '9:16', prompt: '新镜头', splitStartSec: 2, splitEndSec: 5 });
  if (status === 'failed') job.result = { studioModifiedAt: job.updatedAt };
  const onGoStep = vi.fn((step: number) => {
    if (step === 2) root.render(createElement(Step2ReviewPlan, { ...props, job }));
  });
  act(() => root.render(createElement(Step3Progress, { ...props, job, onGoStep })));
  await click('重试');
  expect(onGoStep).toHaveBeenCalledWith(2);
  if (job.result?.studioModifiedAt) {
    await click('一键生成成片');
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('Studio'));
    expect(container.querySelector('[role=dialog]')).toBeNull();
    confirm.mockReturnValue(true);
  }
  await click('一键生成成片');
  expect(container.querySelector('[role=dialog]')?.textContent).toContain('多镜生成费用确认');
  expect(request).not.toHaveBeenCalled();
  await click('确认并开始付费生成');
  expect(request.mock.calls.map(([url]) => url)).toContain('/api/jobs/j/produce');
});

it('retains direct single-shot retry', async () => {
  act(() => root.render(createElement(Step3Progress, { ...props, job })));
  await click('重试');
  expect(request.mock.calls.map(([url]) => url)).toEqual(['/api/jobs/j/produce']);
});
