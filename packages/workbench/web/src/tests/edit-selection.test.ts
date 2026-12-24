// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { selectionContext, sourceEditPrompt, type JobRecord, type QualityReport } from '../../../shared/types.ts';
import { QualityReview } from '../components/QualityReview.tsx';
import { Step1Inputs } from '../components/Step1Inputs.tsx';
import { Step2ReviewPlan } from '../components/Step2ReviewPlan.tsx';
import { EDIT_RESET_WARNING } from '../hooks/useJobDraft.ts';

const props = { models: { llm: [], image: [], video: [], tts: [], all: [] }, onError: vi.fn(), onJobUpdated: vi.fn() };
const request = vi.fn();
const confirm = vi.fn();
let root: Root;
let container: HTMLElement;
let job: JobRecord;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', request.mockReset().mockImplementation(() => Response.json({ job })));
  vi.stubGlobal('confirm', confirm.mockReset().mockReturnValue(false));
  container = document.createElement('div');
  root = createRoot(container);
  const createdAt = new Date().toISOString();
  const asset = { jobId: 'j', filename: 'ref.mp4', relPath: 'ref.mp4', mime: 'video/mp4', sizeBytes: 1, createdAt };
  job = {
    id: 'j', title: '测试', status: 'draft', stage: 'upload', autoRun: false, topic: '',
    trimStartSec: 2, trimEndSec: 8, refVideoDurationSec: 12, anchorStrategy: 'source_edit', editTarget: 'person',
    voiceMode: 'native_host', refAudioText: '', models: { llm: '', image: '', video: 'v', videoResolution: '480P', tts: '' },
    plan: null, estimate: null, result: null, errorMessage: null, workDir: '', createdAt, updatedAt: createdAt,
    assets: [{ ...asset, role: 'ref_video', id: 'a', url: '/ref.mp4' },
      { ...asset, role: 'person_image', id: 'b', url: '/person.png', mime: 'image/png' }],
  };
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

function renderInputs() {
  act(() => root.render(createElement(Step1Inputs, { ...props, job })));
}

it('distinguishes missing measurements from zero and labels whole-frame appearance as context', () => {
  const report: QualityReport = { status: 'needs_review', checkedAt: job.createdAt, reasons: [], issues: [],
    shots: [{ shot: 1, fromSec: 0, toSec: 4, atSec: 1, score: .96, scores: {}, status: 'needs_review',
      visual: [{ clipId: 'source-edit', status: 'needs_review', target: 'anchor', subject: .55, semantic: .95,
        editTarget: 'person', atSec: 1, outputAtSec: 1, direction: 'left', otherDirection: 'left', reversed: false,
        instance: { total: 8, tracked: 8, samples: 8, changed: .55, others: 1, outside: 0, collateral: null,
          before: .54, after: .78, targetFound: true, interrupted: false, improved: 1 } }] }] };
  act(() => root.render(createElement(QualityReview, { report, disabled: false, pending: null, onCheck: vi.fn(), onSeek: vi.fn() })));
  expect(container.textContent).toContain('框外变化峰值 0%');
  expect(container.textContent).toContain('区域变化待复核');
  expect(container.textContent).not.toContain('主体外观 ≥');
  const label = [...container.querySelectorAll('span')].find(s => s.textContent?.startsWith('整体前景参考值 55%'));
  expect(label?.className).toBe('');
});

function button(name: string) {
  return Array.from(container.querySelectorAll('button')).find(b => b.textContent === name);
}

async function click(name: string) {
  const el = button(name);
  expect(el?.disabled, name).toBe(false);
  await act(async () => el!.click());
}

function loadVideo() {
  const video = container.querySelector('video')!;
  Object.defineProperties(video, { duration: { value: 12 }, videoWidth: { value: 1080 }, videoHeight: { value: 1920 },
    readyState: { value: 4 } });
  act(() => {
    video.dispatchEvent(new Event('loadedmetadata'));
    video.dispatchEvent(new Event('loadeddata'));
    video.dispatchEvent(new Event('seeked'));
  });
  return video;
}

function draw(x = 60, y = 130) {
  const surface = container.querySelector<HTMLElement>('[aria-label="在原视频上框选目标"]')!;
  surface.getBoundingClientRect = () => new DOMRect(40, 50, 200, 400);
  surface.setPointerCapture = vi.fn();
  for (const [type, clientX, clientY] of [['pointerdown', 190, 350], ['pointermove', x, y], ['pointerup', x, y]] as const) {
    act(() => {
      surface.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 1, pointerType: 'touch', clientX, clientY, button: 0 }));
    });
  }
}

function seek(value: string) {
  const slider = container.querySelector<HTMLInputElement>('dialog input[type=range]')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(slider, value);
    slider.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

it('only offers selection for an explicit target, an uploaded video and a saved trim', () => {
  job.editTarget = 'auto';
  renderInputs();
  expect(button('框选人物')).toBeUndefined();
  expect(container.textContent).toContain('如需框选');
  job = { ...job, editTarget: 'object' };
  renderInputs();
  expect(button('框选物品')?.disabled).toBe(false);
  const input = container.querySelector<HTMLInputElement>('#step1-trim-start')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '3');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(button('框选物品')?.disabled).toBe(true);
  job = { ...job, assets: [] };
  renderInputs();
  expect(button('框选物品')).toBeUndefined();
});

it('saves a backwards drag on the video in normalized coordinates at absolute time, invalidating stale frames', async () => {
  renderInputs();
  await click('框选人物');
  const video = loadVideo();
  expect(video.currentTime).toBe(2);
  draw(188, 340);
  expect(button('保存框选')?.disabled).toBe(true);
  draw();
  expect(button('保存框选')?.disabled).toBe(false);
  await click('重画');
  expect(button('保存框选')?.disabled).toBe(true);
  draw();
  seek('3.5');
  expect(button('保存框选')?.disabled).toBe(true);
  act(() => { video.dispatchEvent(new Event('seeked')); });
  draw();
  await click('保存框选');
  expect(request).toHaveBeenCalledTimes(1);
  expect(request.mock.calls[0]![0]).toBe('/api/jobs/j');
  expect(JSON.parse(request.mock.calls[0]![1].body)).toEqual({
    selectionContext: selectionContext(job),
    editBox: { assetId: 'a', atSec: 3.5, x: .1, y: .2, w: .65, h: .55 },
  });
});

it('discards uncommitted selections on cancellation and changes to the task, asset, target or trim', async () => {
  renderInputs();
  await click('框选人物');
  loadVideo();
  draw();
  await click('取消');
  for (const change of [{ id: 'other' }, { trimStartSec: 3 }, { assets: [{ ...job.assets![0]!, id: 'other-video' }] },
    { editTarget: 'object' as const }]) {
    await click('框选人物');
    loadVideo();
    draw();
    job = { ...job, ...change };
    renderInputs();
    expect(container.querySelector('dialog[open]')).toBeNull();
  }
  expect(request).not.toHaveBeenCalled();
});

function trackedJob() {
  job.editBox = { assetId: 'a', atSec: 3, x: .1, y: .2, w: .65, h: .55 };
  job.assets!.push({ ...job.assets![0]!, id: 'c', role: 'ref_clip', url: '/trim.mp4' });
  job.plan = {
    referenceDurationSec: 6, shotCount: 1, hasSplitScreen: false, anchorPrompt: '', editInputKey: 'inputs-a',
    planVersion: 'version-a', beats: [],
    shots: [{ id: 'source-edit', kind: 'host_talk', seconds: 6, aspect: '9:16', prompt: '左边的行人' }],
    editTrack: { label: 0, points: Array.from({ length: 24 }, (_, i) => ({
      t: i / 4, box: i === 1 ? null : [.1, .2, .65, .55], others: [[.7, 0, .2, .2]],
    })) },
  };
}

it('requires confirmation to clear a selection when this invalidates a plan', async () => {
  trackedJob();
  renderInputs();
  await click('清除框选');
  expect(confirm).toHaveBeenCalledWith(expect.stringContaining(EDIT_RESET_WARNING));
  expect(request).not.toHaveBeenCalled();
  confirm.mockReturnValue(true);
  await click('清除框选');
  expect(JSON.parse(request.mock.calls[0]![1].body)).toEqual({ editBox: null, selectionContext: selectionContext(job) });
});

it('reopens the saved frame, clamps a drag outside the video and keeps the draft when save fails', async () => {
  trackedJob();
  renderInputs();
  await click('查看或重画');
  const video = loadVideo();
  expect(video.currentTime).toBe(3);
  expect(button('保存框选')?.disabled).toBe(true);
  draw(400, 500);
  await click('保存框选');
  expect(confirm).toHaveBeenCalledWith(expect.stringContaining(EDIT_RESET_WARNING));
  expect(request).not.toHaveBeenCalled();
  confirm.mockReturnValue(true);
  request.mockRejectedValueOnce(new Error('保存失败'));
  await click('保存框选');
  expect(container.textContent).toContain('框选未保存');
  await click('保存框选');
  expect(request).toHaveBeenCalledTimes(2);
  expect(JSON.parse(request.mock.calls[1]![1].body)).toEqual({
    selectionContext: selectionContext(job),
    editBox: { assetId: 'a', atSec: 3, x: .75, y: .75, w: .25, h: .25 },
  });
});

it('reviews clip-relative tracking, protected subjects and missing frames, then shows the exact quoted prompt', async () => {
  trackedJob();
  act(() => root.render(createElement(Step2ReviewPlan, { ...props, job })));
  const video = loadVideo();
  expect(video.src).toContain('/trim.mp4');
  expect(container.textContent).toContain('23 / 24');
  expect(container.querySelector('.wb-edit-box:not(.wb-edit-protected)')?.getAttribute('style')).toContain('10%');
  expect(container.querySelector('.wb-edit-protected')).not.toBeNull();
  act(() => {
    video.currentTime = .25;
    video.dispatchEvent(new Event('timeupdate'));
  });
  expect(container.querySelector('.wb-edit-box:not(.wb-edit-protected)')).toBeNull();
  expect(container.querySelector('.wb-edit-protected')?.getAttribute('style')).toContain('70%');
  expect(container.textContent).toContain('当前未跟踪到目标');
  await click('确认整段编辑与费用');
  const text = container.querySelector('[role=dialog]')!.textContent;
  expect(text).toContain(sourceEditPrompt(job.editTarget, '左边的行人', job.plan!.editTrack));
  expect(text).toContain('整段裁切原片');
  expect(text).toContain('目标框内');
});
