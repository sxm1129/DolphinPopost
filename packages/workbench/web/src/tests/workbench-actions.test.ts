// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { productionQuoteKey, type JobRecord } from '../../../shared/types.ts';
import { Step1Inputs } from '../components/Step1Inputs.tsx';
import { Step2ReviewPlan } from '../components/Step2ReviewPlan.tsx';
import { Step3Progress } from '../components/Step3Progress.tsx';
import { Step4Deliver } from '../components/Step4Deliver.tsx';

const models = { llm: [], image: [], video: [], tts: [], all: [] };
const props = { models, onError: vi.fn(), onJobUpdated: vi.fn() };
const request = vi.fn();
const confirm = vi.fn();
let container: HTMLElement;
let root: Root;
let job: JobRecord;

beforeEach(() => {
  props.onError.mockClear();
  props.onJobUpdated.mockClear();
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

function withOutput() {
  job.status = 'completed';
  job.result = { outputMp4Url: '/final.mp4', refClipMp4Url: '/ref.mp4' };
  job.plan!.planVersion = 'plan-a';
  job.plan!.referenceShots = [{ shot: 1, fromSec: 0, toSec: 10, cue: '轻微推近', clipIds: ['host'] }];
}

it('keeps the reference clock separate from generated seconds and confirms every mapped request', async () => {
  withOutput();
  const plan = job.plan!;
  plan.referenceDurationSec = 59;
  plan.shotCount = 7;
  plan.shots = Array.from({ length: 7 }, (_, i) => ({
    id: 'clip-' + i, kind: 'host_talk', seconds: 9, prompt: '街景', aspect: '9:16',
    timelineStartSec: i * 8.5, timelineEndSec: Math.min((i + 1) * 8.5, 59),
  }));
  plan.referenceShots = plan.shots.map((clip, i) => ({
    shot: i + 1, clipIds: [clip.id], cue: '轻微推近', fromSec: clip.timelineStartSec!, toSec: clip.timelineEndSec!,
  }));
  act(() => root.render(createElement(Step2ReviewPlan, { ...props, job })));
  expect(container.textContent).toContain('轻微推近');
  expect(container.textContent).toContain('参考镜头 7');
  await click('一键生成成片');
  expect(request).not.toHaveBeenCalled();
  const dialog = container.querySelector('[role=dialog]');
  expect(dialog?.textContent).toContain('63');
  expect(dialog?.textContent).toContain('59');
  await click('确认并开始付费生成');
  expect(request.mock.calls.map(([url]) => url)).toEqual(['/api/jobs/j/plan', '/api/jobs/j/produce']);
  expect(JSON.parse(request.mock.calls.at(-1)![1].body)).toEqual({
    planVersion: 'plan-a', confirmClips: true, confirmedPlan: plan, confirmedQuote: productionQuoteKey(job),
  });
});

it('only submits selected active clips for redo, after confirmation, and resets on replacement', async () => {
  withOutput();
  job.plan!.shots.push(
    { id: 'cut', kind: 'broll', mode: 'cutaway', seconds: 4, aspect: '9:16', prompt: '展示产品', splitStartSec: 2, splitEndSec: 5 },
    { id: 'idle', kind: 'broll', seconds: 4, aspect: '9:16', prompt: '未启用' },
  );
  const render = () => act(() => root.render(createElement(Step2ReviewPlan, { ...props, job })));
  render();
  const redo = () => container.querySelector<HTMLInputElement>('[aria-label="重做 cut"]')!;
  expect(container.querySelector('[aria-label="重做 idle"]')).toBeNull();
  act(() => redo().click());
  await click('重做所选');
  const dialog = container.querySelector('[role=dialog]');
  expect(dialog?.textContent).toContain('cut');
  expect(dialog?.textContent).not.toContain('host');
  expect(dialog?.textContent).toContain('配音');
  await click('返回修改');
  expect(request).not.toHaveBeenCalled();
  await click('重做所选');
  await click('确认并开始付费生成');
  expect(JSON.parse(request.mock.calls.at(-1)![1].body)).toEqual({
    planVersion: 'plan-a', confirmClips: true, confirmedPlan: job.plan, confirmedQuote: productionQuoteKey(job), redoClipIds: ['cut'],
  });
  job = { ...job, plan: { ...job.plan!, planVersion: 'plan-b' } };
  render();
  expect(redo().checked).toBe(false);
});

it('routes a mapped single-clip retry to the confirmation page too', async () => {
  withOutput();
  job.status = 'failed';
  const onGoStep = vi.fn();
  act(() => root.render(createElement(Step3Progress, { ...props, job, onGoStep })));
  await click('重试');
  expect(onGoStep).toHaveBeenCalledWith(2);
  expect(request).not.toHaveBeenCalled();
});

it('shows only the selected video price and requires a fresh confirmation if the quote changes', async () => {
  withOutput();
  job.estimate = {
    currency: 'CNY', totalCny: 23,
    items: [
      { clipId: 'host', label: '主轨', model: 'v', detail: '10s', estimatedCny: 20 },
      { label: '定妆', model: 'image', detail: '1 张', estimatedCny: 3 },
    ],
  };
  request.mockResolvedValueOnce(Response.json({
    job: { ...job, estimate: { ...job.estimate, totalCny: 24, items: [{ ...job.estimate.items[0], estimatedCny: 21 }] } },
  }));
  act(() => root.render(createElement(Step2ReviewPlan, { ...props, job })));
  act(() => container.querySelector<HTMLInputElement>('[aria-label="重做 host"]')!.click());
  await click('重做所选');
  const dialog = container.querySelector('[role=dialog]');
  expect(dialog?.textContent).toContain('¥20.00');
  expect(dialog?.textContent).not.toContain('¥23.00');
  await click('确认并开始付费生成');
  expect(request.mock.calls.map(([url]) => url)).toEqual(['/api/jobs/j/plan']);
  expect(props.onError).toHaveBeenCalledWith(expect.stringContaining('费用预估已更新'));
});

it('keeps legacy output available for local recheck without claiming acceptance or triggering paid generation', async () => {
  withOutput();
  act(() => root.render(createElement(Step4Deliver, { ...props, job })));
  expect(container.textContent).toContain('待复核');
  expect(container.textContent).not.toContain('验收通过');
  expect(container.textContent).toContain('下载成片');
  request.mockResolvedValueOnce(Response.json({ error: '成片已变动' }, { status: 409 }));
  await click('重新质检');
  expect(props.onError).toHaveBeenCalledWith('成片已变动');
  await click('重新质检');
  expect(request.mock.calls.map(([url]) => url)).toEqual(['/api/jobs/j/quality/recheck', '/api/jobs/j/quality/recheck']);
  expect(props.onJobUpdated).toHaveBeenCalledTimes(1);
});

it('exposes scores, timing and correction entry for failed shots without approving a hard failure', async () => {
  withOutput();
  job.result!.quality = {
    status: 'needs_iteration', checkedAt: job.updatedAt, reasons: ['切点偏移'], composite: 0.42,
    dimensions: { structure: 0.2, rhythm: 0.4 }, cuts: { matched: 0, reference: 2, actual: 2 },
    issues: [{ shot: 1, fromSec: 1.25, toSec: 2, reason: '镜头静止' }],
  };
  const onGoStep = vi.fn();
  act(() => root.render(createElement(Step4Deliver, { ...props, job, onGoStep })));
  expect(container.textContent).toContain('需修改');
  expect(container.textContent).toContain('0/2');
  expect(container.textContent).toContain('结构');
  expect(container.textContent).toContain('镜头静止');
  expect(container.textContent).not.toContain('人工验收通过');
  const videos = Array.from(container.querySelectorAll('video'));
  for (const video of videos) Object.defineProperty(video, 'duration', { value: 10 });
  await click('定位镜头 1');
  expect(videos.map((video) => video.currentTime)).toEqual([1.25, 1.25]);
  await click('修改分镜');
  expect(onGoStep).toHaveBeenCalledWith(2);
  expect(request).not.toHaveBeenCalled();
});

it('does not apply a late quality response to a different job', async () => {
  withOutput();
  let complete!: (result: Response) => void;
  request.mockImplementationOnce(() => new Promise<Response>((resolve) => { complete = resolve; }));
  act(() => root.render(createElement(Step4Deliver, { ...props, job })));
  await click('重新质检');
  expect(container.textContent).toContain('质检中');
  act(() => root.render(createElement(Step4Deliver, { ...props, job: { ...job, id: 'other' } })));
  await act(async () => complete(Response.json({ job })));
  expect(props.onJobUpdated).not.toHaveBeenCalled();
  expect(container.textContent).toContain('重新质检');
});

it('separates missed events from motion amount and seeks both players to the worst moment', async () => {
  withOutput();
  const motionEvents = { reference: 3, other: 2, matched: 0 };
  job.result!.quality = {
    status: 'needs_iteration', canApprove: true, artifactHash: 'film-a', checkedAt: job.updatedAt,
    composite: 0.646, dimensions: { motion: 0, picture: 0.71 }, motionEvents,
    reasons: ['运动事件未命中'],
    shots: [{ shot: 1, fromSec: 0, toSec: 10, atSec: 6.25, score: 0.48, status: 'needs_iteration',
      scores: { motion: 0.42, picture: 0.31 }, motionRatio: 1.03, motionEvents }],
    issues: [{ shot: 1, fromSec: 0, toSec: 10, atSec: 6.25, reason: '抬手过早' }],
  };
  act(() => root.render(createElement(Step4Deliver, { ...props, job })));
  const review = container.querySelector('[aria-label="成片质检"]')!;
  expect(review.textContent).toContain('综合相似度 64.6%');
  expect(review.textContent).toContain('自动通过线 85%');
  expect(review.textContent).toContain('运动事件命中 0/3');
  expect(review.textContent).toContain('运动事件未命中');
  expect(review.textContent).not.toContain('验收通过');
  const shots = review.querySelector('details')!;
  expect(shots.textContent).toContain('分镜诊断');
  expect(shots.textContent).toContain('画面 31%');
  expect(shots.textContent).toContain('运动量为参考片的 1.03 倍');
  expect(shots.textContent).toContain('运动事件命中 0/3');
  expect(review.textContent?.match(/抬手过早/g)).toHaveLength(1);
  expect(shots.textContent).toContain('定位镜头 1 · 6.25s');
  await click('定位镜头 1');
  expect(Array.from(container.querySelectorAll('video'), (video) => video.currentTime)).toEqual([6.25, 6.25]);
  expect(request).not.toHaveBeenCalled();
});

it('explains paired visual evidence and seeks directly to the affected clip', async () => {
  withOutput();
  job.result!.quality = {
    status: 'needs_iteration', checkedAt: job.updatedAt, reasons: ['视觉检查未通过'], issues: [],
    shots: [{ shot: 2, fromSec: 2, toSec: 6, atSec: 3, outputAtSec: 2.9, status: 'needs_iteration',
      score: 0.96, scores: {}, visual: [{ clipId: 'host-seg-02', target: 'anchor', subject: 0.53, semantic: 0.89,
        direction: 'right', otherDirection: 'left', action: '行走', otherAction: '跑步', atSec: 5.1, outputAtSec: 4.6, reversed: false,
        status: 'needs_iteration' }] }],
  };
  act(() => root.render(createElement(Step4Deliver, { ...props, job })));
  const text = container.querySelector('[aria-label="成片质检"]')!.textContent;
  for (const label of ['主体外观 53%', '指定人物图', '场景语义 89%', '向右 → 向左', '行走 → 跑步']) {
    expect(text).toContain(label);
  }
  await click('定位片段');
  expect(Array.from(container.querySelectorAll('video'), v => v.currentTime)).toEqual([5.1, 4.6]);
  expect(request).not.toHaveBeenCalled();
});

it('keeps separate diagnostic positions after delayed seek events and clears the offset on restart', async () => {
  withOutput();
  job.result!.quality = {
    status: 'needs_review', checkedAt: job.updatedAt, reasons: ['缺少证据'],
    shots: [{ shot: 2, fromSec: 9.5, toSec: 10, atSec: 9.75, outputAtSec: 8.97,
      score: 0.92, scores: { picture: 1 }, status: 'needs_review' }],
    issues: [{ shot: 2, fromSec: 9.5, toSec: 10, reason: '缺少证据' }],
  };
  act(() => root.render(createElement(Step4Deliver, { ...props, job })));
  const videos = Array.from(container.querySelectorAll('video'));
  const times = () => videos.map(v => v.currentTime);
  for (const [i, video] of videos.entries()) {
    Object.defineProperties(video, { duration: { value: i ? 9.2 : 11 }, readyState: { value: 4 } });
    vi.spyOn(video, 'play').mockResolvedValue();
  }
  await click('定位镜头 2');
  expect(times()).toEqual([9.75, 8.97]);
  const panel = container.querySelector('[aria-label="成片质检"]')!;
  expect(panel.textContent).toContain('1 镜需检查');
  expect(panel.textContent).toContain('成片 8.97s');
  expect(panel.textContent).not.toContain('单镜达标');
  await new Promise(resolve => window.setTimeout(resolve, 230));
  act(() => { videos[1]!.dispatchEvent(new Event('seeked')); });
  expect(times()).toEqual([9.75, 8.97]);
  videos[0]!.currentTime = 11;
  act(() => { videos[0]!.dispatchEvent(new Event('seeked')); });
  expect(times()).toEqual([11, 9.2]);
  await new Promise(resolve => window.setTimeout(resolve, 230));
  act(() => { videos[1]!.dispatchEvent(new Event('seeked')); });
  expect(times()).toEqual([11, 9.2]);
  videos[0]!.currentTime = 0;
  act(() => { videos[0]!.dispatchEvent(new Event('seeked')); });
  expect(times()).toEqual([0, 0]);
  await new Promise(resolve => window.setTimeout(resolve, 230));
  act(() => { videos[1]!.dispatchEvent(new Event('seeked')); });
  expect(times()).toEqual([0, 0]);
  videos[0]!.currentTime = 10;
  act(() => { videos[0]!.dispatchEvent(new Event('seeked')); });
  expect(times()).toEqual([10, 9.2]);
  await new Promise(resolve => window.setTimeout(resolve, 230));
  act(() => { videos[1]!.dispatchEvent(new Event('seeked')); });
  expect(times()).toEqual([10, 9.2]);
  await click('定位镜头 2');
  expect(times()).toEqual([9.75, 8.97]);
  await click('同步从头播放');
  expect(times()).toEqual([0, 0]);
  await new Promise(resolve => window.setTimeout(resolve, 250));
  videos[0]!.currentTime = 3;
  act(() => { videos[0]!.dispatchEvent(new Event('seeked')); });
  expect(times()).toEqual([3, 3]);
  expect(request).not.toHaveBeenCalled();
});

it('does not show a zero match score when neither video has motion events', () => {
  withOutput();
  job.result!.quality = {
    status: 'needs_review', checkedAt: job.updatedAt, dimensions: { motion: 0 },
    motionEvents: { reference: 0, other: 0, matched: 0 }, reasons: ['请复核画面'], issues: [],
  };
  act(() => root.render(createElement(Step4Deliver, { ...props, job })));
  const review = container.querySelector('[aria-label="成片质检"]')!;
  expect(review.textContent).toContain('两片均未检测到运动事件');
  expect(review.textContent).not.toContain('0/0');
  expect(review.textContent).not.toContain('0%');
  expect(review.textContent).toContain('待复核');
});

it('appends only the mapped repair to the edited prompt once and leaves paid redo to the user', async () => {
  withOutput();
  job.plan!.shots.push({ id: 'second', kind: 'host_talk', seconds: 5, aspect: '9:16', prompt: '原文' });
  job.plan!.shots[0]!.seconds = 5;
  job.plan!.referenceShots![0]!.clipIds.push('second');
  job.result!.quality = {
    status: 'needs_iteration', checkedAt: job.updatedAt, reasons: [],
    issues: [{ shot: 1, fromSec: 0, toSec: 10, atSec: 8, reason: '动作中断', repairs: { second: '手臂继续向右移动' } }],
  };
  act(() => root.render(createElement(Step2ReviewPlan, { ...props, job })));
  const prompt = container.querySelector<HTMLTextAreaElement>('#step2-shot-second')!;
  const redo = container.querySelector<HTMLInputElement>('[aria-label="重做 second"]')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(prompt, '手动编辑');
    prompt.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(container.textContent).toContain('动作中断');
  expect(container.textContent).toContain('手臂继续向右移动');
  await click('应用修复建议');
  expect(prompt.value).toBe('手动编辑\n手臂继续向右移动');
  expect(container.querySelector<HTMLTextAreaElement>('#step2-shot-host')!.value).toBe('已修改');
  expect(container.textContent).toContain('已应用');
  expect(Array.from(container.querySelectorAll('button'), (b) => b.textContent)).not.toContain('应用修复建议');
  expect(redo.checked).toBe(false);
  expect(request).not.toHaveBeenCalled();
  act(() => redo.click());
  await click('重做所选');
  expect(request).not.toHaveBeenCalled();
  await click('确认并开始付费生成');
  expect(JSON.parse(request.mock.calls[0]![1].body).plan.shots[1].prompt).toBe('手动编辑\n手臂继续向右移动');
  expect(JSON.parse(request.mock.calls[1]![1].body).redoClipIds).toEqual(['second']);
});

it('offers a cutaway correction only on its visible secondary clip across multiple shots', async () => {
  withOutput();
  job.plan!.shotCount = 2;
  job.plan!.shots.push({ id: 'insert', kind: 'broll', mode: 'cutaway', seconds: 4, aspect: '9:16', prompt: '产品',
    splitStartSec: 2, splitEndSec: 6 });
  job.result!.quality = {
    status: 'needs_iteration', checkedAt: job.updatedAt, reasons: [],
    issues: [{ shot: 1, fromSec: 2, toSec: 6, reason: '运动反向', repairs: { insert: '向右横移' } }],
  };
  act(() => root.render(createElement(Step2ReviewPlan, { ...props, job })));
  await click('应用修复建议');
  expect(container.querySelector<HTMLTextAreaElement>('#step2-shot-insert')!.value).toBe('产品\n向右横移');
  expect(container.querySelector<HTMLTextAreaElement>('#step2-shot-host')!.value).toBe('已修改');
  expect(request).not.toHaveBeenCalled();
});

it('respects the exact prompt limit on a single-shot job without a reference map', async () => {
  withOutput();
  delete job.plan!.referenceShots;
  const original = '左'.repeat(1998);
  job.plan!.shots[0]!.prompt = original;
  job.result!.quality = { status: 'needs_review', checkedAt: job.updatedAt, reasons: [],
    issues: [{ shot: 1, fromSec: 0, toSec: 10, reason: '方向有误', repairs: { host: '向右' } }] };
  act(() => root.render(createElement(Step2ReviewPlan, { ...props, job })));
  const button = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === '应用修复建议');
  expect(button?.disabled).toBe(true);
  expect(container.textContent).toContain('超过 2000 字');
  const prompt = container.querySelector<HTMLTextAreaElement>('#step2-shot-host')!;
  expect(prompt.value).toBe(original);
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(prompt, original.slice(1));
    prompt.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await click('应用修复建议');
  expect(prompt.value).toBe(original.slice(1) + '\n向右');
  expect(prompt.value.length).toBe(2000);
  expect(request).not.toHaveBeenCalled();
});

it('invalidates the playback and inspection URLs after an in-place recheck without a new asset row', () => {
  withOutput();
  job.assets!.push({ ...job.assets![0]!, id: 'film', role: 'final_mp4' });
  job.result!.reviewSheetUrl = '/sheet.jpg';
  const media = (version: string) => {
    const quality = { status: 'accepted' as const, artifactHash: version, checkedAt: version, reasons: [], issues: [] };
    const current = { ...job, result: { ...job.result, quality } };
    act(() => root.render(createElement(Step4Deliver, { ...props, job: current })));
    return [container.querySelector('video[src^="/final"]')?.getAttribute('src'),
      container.querySelector('img[alt="成片抽帧质检"]')?.getAttribute('src')];
  };
  const first = media('2026-12-22T01:01:01Z');
  const next = media('2026-12-23T01:01:01Z');
  expect(next[0]).not.toEqual(first[0]);
  expect(next[1]).not.toEqual(first[1]);
});

it('requires explicit review before approving and binds the decision to the displayed report', async () => {
  withOutput();
  job.result!.quality = { status: 'needs_review', checkedAt: job.updatedAt, artifactHash: 'film-a',
    canApprove: true, reasons: ['请查看画面'], issues: [] };
  act(() => root.render(createElement(Step4Deliver, { ...props, job })));
  await click('人工验收通过');
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(request).not.toHaveBeenCalled();
  confirm.mockReturnValue(true);
  await click('人工验收通过');
  expect(request.mock.calls[0]![0]).toBe('/api/jobs/j/quality/approve');
  expect(JSON.parse(request.mock.calls[0]![1].body)).toEqual({ artifactHash: 'film-a', checkedAt: job.updatedAt });
});
