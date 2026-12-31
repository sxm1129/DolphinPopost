// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { selectionContext, sourceEditPrompt, type JobRecord, type QualityReport } from '../../../shared/types.ts';
import { createRecipeForPreset } from '../../../shared/recipe.ts';
import { ConfirmDialogProvider } from '../components/ConfirmDialog.tsx';
import { QualityReview } from '../components/QualityReview.tsx';
import { Step1Inputs } from '../components/Step1Inputs.tsx';
import { Step2ReviewPlan } from '../components/Step2ReviewPlan.tsx';
import { useRecipeActions } from '../hooks/useRecipeActions.ts';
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
  const video = container.querySelector<HTMLVideoElement>('.wb-edit-frame video')!;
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

it('keeps confirmed frames while seeking, removes one and saves all remaining marks atomically', async () => {
  renderInputs();
  await click('框选人物');
  const video = loadVideo();
  draw();
  await click('记下此框');
  for (const value of ['4', '6']) {
    seek(value);
    act(() => { video.dispatchEvent(new Event('seeked')); });
    draw();
    await click('记下此框');
  }
  expect(request).not.toHaveBeenCalled();
  await click('4.00s');
  act(() => { video.dispatchEvent(new Event('seeked')); });
  expect(video.currentTime).toBe(4);
  await click('移除此框');
  await click('保存框选');
  const first = { assetId: 'a', atSec: 2, x: .1, y: .2, w: .65, h: .55 };
  expect(JSON.parse(request.mock.calls[0]![1].body).editBox).toEqual({
    ...first, additional: [{ ...first, atSec: 6 }],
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

it('lets the user remove the final saved mark without discarding the plan until confirmed', async () => {
  trackedJob();
  renderInputs();
  await click('查看或重画');
  loadVideo();
  await click('移除此框');
  await click('保存并清除框选');
  expect(request).not.toHaveBeenCalled();
  confirm.mockReturnValue(true);
  await click('保存并清除框选');
  expect(JSON.parse(request.mock.calls[0]![1].body).editBox).toBeNull();
});

it('jumps to selected frames, cuts and the first recovered frame and keeps the manual prompt positions', async () => {
  trackedJob();
  const track = job.plan!.editTrack!;
  track.points[4]!.manual = true;
  track.points[6]!.cut = true;
  track.points[8]!.recovered = track.points[9]!.recovered = true;
  track.points[11]!.manual = true;
  act(() => root.render(createElement(Step2ReviewPlan, { ...props, job })));
  const video = loadVideo();
  await click('切镜 · 1.50s');
  expect(video.currentTime).toBe(1.5);
  await click('恢复 · 2.00s');
  expect(video.currentTime).toBe(2);
  expect(button('恢复 · 2.25s')).toBeUndefined();
  await click('框选 · 2.75s');
  expect(video.currentTime).toBe(2.75);
  expect(sourceEditPrompt('person', '', track)).toContain('2.75秒[');
});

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
  expect(text).toContain('0.25–0.50 秒');
  expect(button('确认并开始付费生成')?.disabled).toBe(true);
  await act(async () => container.querySelector<HTMLInputElement>('[role=dialog] input[type=checkbox]')!.click());
  expect(button('确认并开始付费生成')?.disabled).toBe(true);
  request.mockResolvedValueOnce(Response.json({ job })).mockResolvedValueOnce(Response.json({
    preflight: { mode: 'legacy', ticket: 'a' },
  }));
  await click('同意上传并预检');
  expect(button('确认并开始付费生成')?.disabled).toBe(false);
  expect(text).toContain('目标框内');
});

it('starts one-click portrait analysis from auto without a prompt or paid generation', async () => {
  job.editTarget = 'auto';
  renderInputs();
  await click('一键换人 · 先核对人物');
  expect(request.mock.calls.map(([url, init]) => [url, init.method, JSON.parse(init.body)])).toEqual([
    ['/api/jobs/j', 'PATCH', { editTarget: 'person' }],
    ['/api/jobs/j/analyze', 'POST', { portraitEdit: true }],
  ]);
  job = { ...job, editTarget: 'object' };
  renderInputs();
  expect(button('一键换人 · 先核对人物')).toBeUndefined();
});

it('reviews automatic portrait anchors and the outgoing dimensions before accepting payment', async () => {
  trackedJob();
  const plan = job.plan!;
  plan.portraitEdit = true;
  plan.editReference = { width: 720, height: 1280, sha256: 'a'.repeat(64) };
  plan.editTrack!.segmentation = 'sam2';
  plan.editTrack!.points[0]!.automatic = true;
  act(() => root.render(createElement(Step2ReviewPlan, { ...props, job })));
  expect(container.textContent).toContain('自动定位 1 处');
  expect(button('自动定位 · 0.00s')).toBeDefined();
  await click('核对换人费用');
  expect(container.querySelector('[role=dialog]')?.textContent).toContain('发送适配版 720×1280');
  expect(button('确认费用并一键换人')?.disabled).toBe(true);
  expect(request).not.toHaveBeenCalled();
  await act(async () => container.querySelector<HTMLInputElement>('[role=dialog] input[type=checkbox]')!.click());
  request.mockResolvedValueOnce(Response.json({ job })).mockResolvedValueOnce(Response.json({
    preflight: { mode: 'quoted', ticket: 'portrait', estimated: '1.502', reserve: '2.30', currency: 'CNY' },
  }));
  await click('同意上传并预检');
  expect(container.textContent).toContain('CNY 1.502');
  expect(button('确认费用并一键换人')?.disabled).toBe(false);
  act(() => root.render(createElement(Step2ReviewPlan, { ...props, models: {
    ...props.models, meta: { v: { maxDurationSec: 4 } },
  }, job })));
  expect(button('确认费用并一键换人')?.disabled).toBe(true);
  expect(container.textContent).not.toContain('CNY 1.502');
});

it('warns before one-click can discard an existing automatic edit and cancels without mutations', async () => {
  trackedJob();
  job.editTarget = 'auto';
  job.editBox = undefined;
  job.status = 'completed';
  renderInputs();
  await click('一键换人 · 先核对人物');
  expect(confirm).toHaveBeenCalledWith(expect.stringContaining(EDIT_RESET_WARNING));
  expect(request).not.toHaveBeenCalled();
});

const portraitCatalog = {
  ...props.models, all: ['v','dual','editor'], video: ['v','dual','editor'],
  meta: {
    v: { outputModality: 'video', supportsRealPersonAssets: false },
    dual: { outputModality: 'video', supportsRealPersonAssets: true,
      inputModalities: ['image','video'], resolutions: ['480P','720P'] },
    editor: { outputModality: 'video', supportsRealPersonAssets: true, supportsVideoEdit: true,
      inputModalities: ['image','video'], resolutions: ['480P','1080P'], maxDurationSec: 15 },
  },
};

it('offers a higher detail portrait model only on explicit request and leaves ordinary editing intact', async () => {
  act(() => root.render(createElement(Step1Inputs, { ...props, models: portraitCatalog, job })));
  expect(button('一键换人 · 先核对人物')?.disabled).toBe(true);
  expect(button('分析原视频')?.disabled).toBe(false);
  expect(request).not.toHaveBeenCalled();
  expect(container.querySelector('optgroup[label="换人候选"] option')?.textContent).toBe('editor');
  await click('应用 editor · 1080P');
  expect(request.mock.calls.map(([url, init]) => [url, init.method, JSON.parse(init.body)])).toEqual([
    ['/api/jobs/j', 'PATCH', { models: { video: 'editor', videoResolution: '1080P' } }],
  ]);
});

it('protects an unsaved prompt against caption rebind, and locks the prompt during a rebind', async () => {
  trackedJob();
  const recipe = createRecipeForPreset('portrait_swap');
  recipe.captionErase.enabled = true;
  recipe.captionErase.boxes = [{ id: 'c1', startFrame: 0, endFrame: 30, rect: [0, 0, .5, .5],
    text: 'text', role: 'caption', erase: true }];
  job.recipe = recipe;
  const renderJob = () => act(() => root.render(createElement(Step2ReviewPlan, { ...props, job, key: job.id })));
  renderJob();
  const box = () => container.querySelector<HTMLInputElement>('[name="eraseBox-c1"]')!;
  const prompt = () => container.querySelector<HTMLTextAreaElement>('[name="editPrompt"]')!;
  expect(box().disabled).toBe(false);
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(prompt(), '未保存提示词');
    prompt().dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(box().disabled).toBe(true);
  act(() => box().click());
  expect(request).not.toHaveBeenCalled();
  expect(prompt().value).toBe('未保存提示词');
  job = { ...job, id: 'new-job' };
  renderJob();
  let finish!: () => void;
  request.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(Response.json({ job })); }));
  await act(async () => box().click());
  expect(prompt().disabled).toBe(true);
  await act(async () => finish());
  expect(prompt().disabled).toBe(false);
});

it('never labels a cached video as a free narration retry', async () => {
  trackedJob();
  job.plan!.portraitEdit = true;
  job.models.video = 'dual';
  act(() => root.render(createElement(Step2ReviewPlan, { ...props, models: portraitCatalog, job })));
  await click('核对换人费用');
  await act(async () => container.querySelector<HTMLInputElement>('[role=dialog] input[type=checkbox]')!.click());
  request.mockResolvedValueOnce(Response.json({ job })).mockResolvedValueOnce(Response.json({
    preflight: { mode: 'cached', ticket: 'local', narrationModel: 'voice-test' },
  }));
  await click('同意上传并预检');
  const dialog = container.querySelector('[role=dialog]')!;
  expect(dialog.textContent).toContain('voice-test');
  expect(dialog.textContent).not.toContain('不发起新的付费生成');
  expect(button('确认视频和配音费用并继续')?.disabled).toBe(false);
});

it('allows cached portrait recovery even when a changed listing blocks new uploads', async () => {
  trackedJob();
  job.plan!.portraitEdit = true;
  job.models.video = 'dual';
  act(() => root.render(createElement(Step2ReviewPlan, { ...props, models: portraitCatalog, job })));
  await click('核对换人费用');
  const dialog = container.querySelector('[role=dialog]')!;
  expect(dialog.textContent).toContain('未声明整段编辑');
  expect(dialog.textContent).toContain('未声明时长上限');
  const updated = { ...portraitCatalog, meta: { ...portraitCatalog.meta, dual: { ...portraitCatalog.meta.dual, maxDurationSec: 4 } } };
  act(() => root.render(createElement(Step2ReviewPlan, { ...props, models: updated, job })));
  expect(button('核对换人费用')?.disabled).toBe(false);
  expect(request).not.toHaveBeenCalled();
  await act(async () => container.querySelector<HTMLInputElement>('[role=dialog] input[type=checkbox]')!.click());
  request.mockResolvedValueOnce(Response.json({ job })).mockResolvedValueOnce(Response.json({
    preflight: { mode: 'cached', ticket: 'local' },
  }));
  await click('同意上传并预检');
  expect(dialog.textContent).toContain('本地缓存');
  expect(button('确认费用并一键换人')).toBeUndefined();
  await click('使用缓存继续');
  expect(request.mock.calls.map(([url]) => url)).toEqual(['/api/jobs/j/plan', '/api/jobs/j/edit-preflight', '/api/jobs/j/produce']);
  expect(JSON.parse(request.mock.calls[2]![1].body)).toEqual({ ...JSON.parse(request.mock.calls[1]![1].body), editTicket: 'local' });
});

it('allows correcting an explicitly unsupported output tier without forcing a model switch', async () => {
  const models = { ...portraitCatalog, video: ['v'], meta: { v: { ...portraitCatalog.meta.editor,
    supportedResolutions: ['720P'] } } };
  act(() => root.render(createElement(Step1Inputs, { ...props, models, job })));
  expect(button('一键换人 · 先核对人物')?.disabled).toBe(true);
  expect(request).not.toHaveBeenCalled();
  await click('应用 v · 720P');
  expect(JSON.parse(request.mock.calls[0]![1].body)).toEqual({ models: { video: 'v', videoResolution: '720P' } });
});

it('sends the current selection context for presets that clear a box', async () => {
  renderInputs();
  await act(async () => container.querySelector<HTMLInputElement>('#step1-product-swap')!.click());
  expect(request).toHaveBeenCalledTimes(1);
  expect(request.mock.calls[0]![0]).toBe('/api/jobs/j');
  expect(request.mock.calls[0]![1].method).toBe('PATCH');
  expect(JSON.parse(request.mock.calls[0]![1].body)).toMatchObject({
    recipe: { preset: 'product_swap' }, editBox: null, editTarget: 'object', selectionContext: selectionContext(job),
  });
});

it('sends the same primary box in the recipe and job with the original selection context', async () => {
  job.recipe = createRecipeForPreset('product_swap');
  job.editTarget = 'object';
  renderInputs();
  await click('框选物品');
  loadVideo();
  draw();
  await click('保存框选');
  const editBox = { assetId: 'a', atSec: 2, x: .1, y: .2, w: .65, h: .55 };
  expect(JSON.parse(request.mock.calls[0]![1].body)).toMatchObject({
    editBox, recipe: { layers: [{ editBox }] }, selectionContext: selectionContext(job),
  });
});

it('discards a recipe box when the same job changes while awaiting confirmation', async () => {
  trackedJob();
  job.recipe = createRecipeForPreset('product_swap');
  job.editTarget = 'object';
  const render = () => act(() => root.render(createElement(ConfirmDialogProvider, null, createElement(Step1Inputs, { ...props, job }))));
  render();
  await click('清除框选');
  job = { ...job, updatedAt: 'later' };
  render();
  await click('确认继续');
  expect(request).not.toHaveBeenCalled();
});

it('saves a layer instruction from step 1 with the selection it belongs to', async () => {
  job.recipe = createRecipeForPreset('portrait_and_product');
  renderInputs();
  const input = container.querySelector<HTMLInputElement>('[name="layerInstruction_layer-product-1"]')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '保留瓶盖');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => input.dispatchEvent(new FocusEvent('focusout', { bubbles: true })));
  const patch = JSON.parse(request.mock.calls[0]![1].body);
  expect(patch.recipe.layers[1].instruction).toBe('保留瓶盖');
  expect(patch.selectionContext).toBe(selectionContext(job));
});

it.each([
  { prices: [12, 12], expected: '¥24.00' },
  { prices: [12, null], expected: '暂无报价' },
  { prices: [12], expected: '暂无报价' },
])('distinguishes the full layered output subtotal from a partial or legacy quote ($prices)', async ({ prices, expected }) => {
  trackedJob();
  job.recipe = createRecipeForPreset('portrait_and_product');
  job.assets!.push({ ...job.assets![1]!, id: 'd', role: 'layer_ref_image', url: '/prod.png' });
  job.recipe.layers[0]!.refAssetIds = ['b'];
  job.recipe.layers[1]!.refAssetIds = ['d'];
  job.plan!.layerStrategyResolved = 'layered_mux';
  job.estimate = { currency: 'CNY', totalCny: null, omittedCosts: ['原视频输入'],
    items: prices.map(estimatedCny => ({ clipId: 'source-edit', label: '输出单项', model: 'v', detail: '6s', estimatedCny })) };
  act(() => root.render(createElement(Step2ReviewPlan, { ...props, job })));
  if (prices.length === 1) expect(container.textContent).not.toContain('输出单项');
  await click('确认整段编辑与费用');
  const text = container.querySelector('[role=dialog]')!.textContent!;
  expect(text).toContain('分层编辑 2 层');
  expect(text).toContain(`全案视频输出预估 · ${expected}`);
  expect(text).not.toContain('整段编辑 1 次');
  expect(text).toContain('未含原视频输入');
});

it('shows the actual read-only layer prompts in review and confirmation only for layered mux', async () => {
  trackedJob();
  job.recipe = createRecipeForPreset('portrait_and_product');
  job.assets!.push({ ...job.assets![1]!, id: 'd', role: 'layer_ref_image', url: '/prod.png' });
  job.recipe.layers[0]!.refAssetIds = ['b'];
  job.recipe.layers[1]!.refAssetIds = ['d'];
  const plan = job.plan!;
  plan.layerStrategyResolved = 'layered_mux';
  plan.layerPrompts = { 'layer-person-1': '保持姿势', 'layer-product-1': '保留瓶盖' };
  plan.layerTracks = { 'layer-person-1': plan.editTrack!, 'layer-product-1': plan.editTrack! };
  job.result = { quality: { status: 'needs_review', checkedAt: job.createdAt, reasons: [], shots: [],
    issues: [{ shot: 1, fromSec: 0, toSec: 6, reason: '边缘', repairs: { 'source-edit': '修复边缘' } }] } };
  const render = () => act(() => root.render(createElement(Step2ReviewPlan, { ...props, job, key: job.plan!.planVersion })));
  render();
  expect(container.querySelector('#step2-edit-prompt')).toBeNull();
  expect(button('应用修复建议')).toBeUndefined();
  expect(container.textContent).toContain('该图层替换说明');
  const check = (text: string) => {
    expect(text).toContain(sourceEditPrompt('person', '保持姿势', plan.editTrack));
    expect(text).toContain(sourceEditPrompt('object', '保留瓶盖', plan.editTrack));
    expect(text).not.toContain(plan.shots[0]!.prompt);
  };
  check(container.textContent!);
  await click('确认整段编辑与费用');
  check(container.querySelector('[role=dialog]')!.textContent!);
  job = { ...job, plan: { ...plan, planVersion: 'v2', layerStrategyResolved: 'joint_single_call' } };
  render();
  expect(container.querySelector<HTMLTextAreaElement>('#step2-edit-prompt')?.value).toBe(plan.shots[0]!.prompt);
  expect(button('应用修复建议')).toBeTruthy();
});

it('never retargets queued recipe changes to a newly opened job', async () => {
  let actions!: ReturnType<typeof useRecipeActions>;
  function RecipeControls() {
    actions = useRecipeActions({ ...props, job, disabled: false, onSimpleChange: vi.fn() });
    return null;
  }
  let finish!: (response: Response) => void;
  request.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve; }));
  const original = job;
  const render = () => act(() => root.render(createElement(RecipeControls)));
  render();
  await act(async () => {
    void actions.selectScenarioPreset('product_swap');
    void actions.selectScenarioPreset('portrait_and_product');
  });
  expect(request).toHaveBeenCalledTimes(1);
  job = { ...job, id: 'next' };
  render();
  await act(async () => finish(Response.json({ job: original })));
  expect(request).toHaveBeenCalledTimes(1);
});
