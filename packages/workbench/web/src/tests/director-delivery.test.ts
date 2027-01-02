// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { JobRecord, QualityReport } from '../../../shared/types.ts';
import { Step4Deliver } from '../components/Step4Deliver.tsx';

const checkedAt = '2026-12-10T12:00:00Z';
const report: QualityReport = {
  status: 'needs_review', checkedAt, reasons: [], canApprove: true, artifactHash: 'hash', composite: .85,
  issues: [{ shot: 2, fromSec: 2, toSec: 5, atSec: 3.25, outputAtSec: 2.75, reason: '抬手过早' }],
};
const onGoStep = vi.fn();
let root: Root;
let container: HTMLElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

function render(quality?: QualityReport, director = true, limitations?: string[]) {
  const job: JobRecord = {
    id: 'job', title: '测试', status: 'completed', stage: 'done', autoRun: false, topic: '',
    trimStartSec: 2, trimEndSec: 8, refVideoDurationSec: 12, anchorStrategy: 'source_edit',
    voiceMode: 'native_host', refAudioText: '', models: { llm: '', image: '', video: 'v', videoResolution: '480P', tts: '' },
    plan: { referenceDurationSec: 6, shotCount: 2, anchorPrompt: '', hasSplitScreen: false, beats: [], shots: [],
      director: director ? { mode: 'local', summary: '', scenes: [
        { startSec: 0, endSec: 2, sampleSec: 1, action: '', preserve: '', risk: '可能遮挡' },
      ] } : undefined },
    estimate: null, result: { outputMp4Url: '/api/jobs/job/files/final.mp4?v=2', refClipMp4Url: '/api/jobs/job/files/ref.mp4', quality, limitations },
    errorMessage: null, workDir: '', createdAt: checkedAt, updatedAt: checkedAt,
  };
  act(() => root.render(createElement(Step4Deliver, { job, onGoStep, onError: vi.fn() })));
}

it('shows both players and a review download before the technical report, with paired seek and remediation', () => {
  render(report);
  const list = container.querySelector('[aria-label="重点复核"]')!;
  expect(list?.textContent).toContain('抬手过早');
  expect(list.textContent).not.toContain('可能遮挡');
  const seek = list.querySelector('button')!;
  expect(seek.textContent).toContain('00:02.75');
  act(() => seek.click());
  expect(Array.from(container.querySelectorAll('video[controls]'), v => (v as HTMLVideoElement).currentTime)).toEqual([3.25, 2.75]);
  const download = container.querySelector('a[download="remake-review.mp4"]')!;
  expect(download.getAttribute('href')).toBe('/api/jobs/job/files/final.mp4?download=1');
  expect(download.closest('details')).toBeNull();
  const details = container.querySelector('[aria-label="成片质检"]')!.closest('details')!;
  expect(details.open).toBe(false);
  expect(details.textContent).toContain('综合相似度 85%');
  expect(details.textContent).not.toContain('人工验收通过');
  expect(details.textContent).not.toContain('返回②');
  expect(details.querySelector('video')).toBeNull();
  const actions = container.querySelector('.wb-director-actions')!;
  expect(actions.textContent).toContain('人工验收通过');
  act(() => Array.from(actions.querySelectorAll('button')).find(b => b.textContent?.includes('返回②'))!.click());
  expect(onGoStep).toHaveBeenCalledWith(2);
});

it('keeps blocked cuts visible even for locally accepted shots and never offers a blocked download', () => {
  render({ status: 'needs_iteration', checkedAt, reasons: ['切点偏移'], issues: [],
    shots: [{ shot: 1, fromSec: 0, toSec: 4, atSec: 1.25, score: .8, scores: {}, status: 'accepted', cutIssue: true }] });
  expect(container.querySelector('a[download]')).toBeNull();
  const list = container.querySelector('[aria-label="重点复核"]')!;
  expect(list?.textContent).toContain('切点');
  act(() => list.querySelector('button')!.click());
  expect(Array.from(container.querySelectorAll('video'), v => v.currentTime)).toEqual([1.25, 1.25]);
});

it('distinguishes missing evidence, manual acceptance and legacy jobs', () => {
  render();
  expect(container.querySelector('a[download="remake-final.mp4"]')).toBeNull();
  expect(container.textContent).not.toContain('质检通过');
  render({ ...report, status: 'accepted', manual: true });
  expect(container.querySelector('a[download="remake-final.mp4"]')).toBeTruthy();
  expect(container.querySelector('[role="status"]')?.textContent).toContain('人工验收通过');
  expect(container.querySelector('[aria-label="重点复核"]')).toBeNull();
  render(report, false);
  expect(container.querySelector('[aria-label="成片质检"]')!.closest('details')).toBeNull();
});

it('keeps pre-render observations separate from the verdict and uses trim-relative sample times', () => {
  render({ status: 'accepted', checkedAt, issues: [], reasons: [] });
  const notes = container.querySelector('details[aria-label="原片观察"]')!;
  expect(notes?.textContent).toContain('可能遮挡');
  expect(container.querySelector('[aria-label="重点复核"]')).toBeNull();
  act(() => notes.querySelector('button')!.click());
  expect(Array.from(container.querySelectorAll('video'), v => v.currentTime)).toEqual([1, 1]);
});

it('distinguishes scene samples from transient evidence, preserving both player times', () => {
  render({ ...report, issues: [
    { ...report.issues[0]!, provenance: 'sample', reason: '场景语义' },
    { ...report.issues[0]!, atSec: 2.5, outputAtSec: 2.2, provenance: 'face', reason: '身份不稳定' },
    { ...report.issues[0]!, atSec: 2.55, outputAtSec: 2.25, provenance: 'rim', reason: '轮廓变化' },
    { ...report.issues[0]!, atSec: 2.58, outputAtSec: 2.28, provenance: 'occlusion', reason: '遮挡' },
  ] });
  const checks = container.querySelectorAll('[aria-label="重点复核"] li');
  expect(checks[0]?.textContent).toContain('首个冲突帧');
  expect(checks[1]?.textContent).toContain('发丝');
  expect(checks[2]?.textContent).toContain('重影');
  expect(checks[3]?.textContent).toContain('抽样');
  act(() => checks[2]!.querySelector('button')!.click());
  expect(Array.from(container.querySelectorAll('video'), v => v.currentTime)).toEqual([2.58, 2.28]);
});

it('folds only zero-caption diagnostics into director details, preserving other warnings', () => {
  const note = 'The fill has 0 caption lines; the template has 2 beats.';
  render(report, true, [note, '请核对原声']);
  const comparison = container.querySelector('.wb-director-delivery')!;
  expect(comparison.textContent).not.toContain(note);
  expect(comparison.textContent).toContain('请核对原声');
  expect(container.querySelector('.wb-director-advanced')?.textContent).toContain(note);
});

it('steps on the recorded frame grid, clamping each paused comparison independently', () => {
  const fps = 24000 / 1001;
  render({ ...report, basis: { shotCount: 2, spoken: false, strict: false, referenceDurationSec: 6,
    portraitFrames: { adapted: 144, total: 144, fps } } });
  const videos = Array.from(container.querySelectorAll('video'));
  const [ref, out] = videos;
  Object.defineProperty(ref, 'duration', { value: 5 / fps });
  Object.defineProperty(out, 'duration', { value: 144 / fps });
  ref!.currentTime = 4 / fps - .0001;
  out!.currentTime = 2 / fps - .0001;
  const step = (label: string) => act(() => Array.from(container.querySelectorAll('button'))
    .find(b => b.textContent === label)!.click());
  const frames = () => videos.map(v => Math.floor(v.currentTime * fps));
  step('下一帧');
  expect(frames()).toEqual([4, 3]);
  step('上一帧');
  step('上一帧');
  step('上一帧');
  step('上一帧');
  expect(frames()).toEqual([0, 0]);
  expect(videos.every(v => v.paused)).toBe(true);
});

it('steps from the currently presented frame even late in its display interval', () => {
  const fps = 24;
  render({ ...report, basis: { shotCount: 2, spoken: false, strict: false, referenceDurationSec: 6,
    portraitFrames: { adapted: 144, total: 144, fps } } });
  const videos = Array.from(container.querySelectorAll('video'));
  for (const [label, target] of [['上一帧', 23], ['下一帧', 25]] as const) {
    for (const video of videos) video.currentTime = 1.030;
    act(() => Array.from(container.querySelectorAll('button')).find(b => b.textContent === label)!.click());
    expect(videos.map(v => Math.floor(v.currentTime * fps))).toEqual([target, target]);
  }
});

it('[Batch 4 P1-10 & P2] exposes popup-blocked Studio link and sync/close controls outside collapsed director details, and warns on JobRelayBar when needs_iteration', async () => {
  const { api } = await import('../api.ts');
  const openSpy = vi.spyOn(api, 'openStudio').mockResolvedValue({ url: 'http://127.0.0.1:4444/', port: 4444 } as never);
  const popupSpy = vi.spyOn(window, 'open').mockReturnValue(null);
  try {
    const job: JobRecord = {
      id: 'job-dir-pop', title: '测试', status: 'completed', stage: 'done', autoRun: false, topic: '',
      trimStartSec: 0, trimEndSec: 6, refVideoDurationSec: 6, anchorStrategy: 'source_edit',
      voiceMode: 'native_host', refAudioText: '', models: { llm: '', image: '', video: 'v', videoResolution: '480P', tts: '' },
      plan: { referenceDurationSec: 6, shotCount: 1, anchorPrompt: '', hasSplitScreen: false, beats: [], shots: [],
        director: { mode: 'local', summary: '', scenes: [] } },
      estimate: null, result: { outputMp4Url: '/final.mp4', refClipMp4Url: '/ref.mp4',
        quality: { status: 'needs_iteration', checkedAt, reasons: ['切点偏差'], canApprove: false, artifactHash: 'h', composite: .4, issues: [] } },
      errorMessage: null,
      workDir: '/tmp/job', createdAt: checkedAt, updatedAt: checkedAt,
    };
    act(() => root.render(createElement(Step4Deliver, {
      job, config: null, studioSessionActive: false, isLocked: false, onJobUpdated: vi.fn(),
      onStudioSessionChange: vi.fn(), onDerivedJob: vi.fn(), onError: vi.fn(), onGoStep,
    })));
    // needs_iteration warning appears above JobRelayBar outside collapsed details
    expect(container.querySelector('.wb-director-delivery')).toBeTruthy();
    expect(container.textContent).toContain('继续接力派生可能将当前问题带入下游任务');

    const studioBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('.wb-director-actions button'))
      .find(b => b.textContent?.includes('在 Studio 精修'))!;
    await act(async () => {
      studioBtn.click();
    });
    const deliveryText = container.querySelector('.wb-director-delivery')!.textContent ?? '';
    expect(deliveryText).toContain('http://127.0.0.1:4444/');
    expect(deliveryText).toContain('弹窗已被浏览器拦截');
    const actionLabels = Array.from(container.querySelectorAll('.wb-director-actions button')).map(b => b.textContent ?? '');
    expect(actionLabels.some(t => t.includes('同步 Studio 最新导出'))).toBe(true);
    expect(actionLabels.some(t => t.includes('关闭 Studio 会话'))).toBe(true);
  } finally {
    openSpy.mockRestore();
    popupSpy.mockRestore();
  }
});
