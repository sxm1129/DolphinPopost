// @vitest-environment happy-dom
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { productionQuoteKey, selectionContext, type JobRecord } from '../../../shared/types.ts';
import { sourceEditPlan } from '../../../server/source-edit.ts';
import { getAssetReplaceConfirmMessage, Step1Inputs } from '../components/Step1Inputs.tsx';
import { getTrimInvalidationWarning } from '../hooks/useJobDraft.ts';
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
  await click('开始本地拆解');
  expect(confirm).toHaveBeenCalledWith(expect.stringContaining(warning));
  expect(request).not.toHaveBeenCalled();
  confirm.mockReturnValue(true);
  await click('开始本地拆解');
  expect(request.mock.calls.map(([url]) => url)).toEqual(['/api/jobs/j/analyze']);
});

it('keeps the destructive trim warning ahead of the general reanalysis warning', async () => {
  act(() => root.render(createElement(Step1Inputs, { ...props, job })));
  const trim = container.querySelector<HTMLInputElement>('#step1-trim-start')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(trim, '1');
    trim.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(container.querySelector<HTMLVideoElement>('[aria-label="裁切区间预览"]')!.currentTime).toBe(1);
  await click('开始本地拆解');
  expect(confirm).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('永久删除整个 project/'));
  expect(request).not.toHaveBeenCalled();
});

it('does not prompt for the first analysis', async () => {
  job.plan = null;
  job.status = 'draft';
  act(() => root.render(createElement(Step1Inputs, { ...props, job })));
  await click('开始本地拆解');
  expect(confirm).not.toHaveBeenCalled();
  expect(JSON.parse(request.mock.calls[0]![1].body)).toEqual({});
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
  expect(container.querySelector('[role=dialog]')?.textContent).toContain('生成费用确认');
  expect(request).not.toHaveBeenCalled();
  await click('确认并开始付费生成');
  expect(request.mock.calls.map(([url]) => url)).toContain('/api/jobs/j/produce');
});

it('routes single-shot retries through cost confirmation', async () => {
  const onGoStep = vi.fn();
  act(() => root.render(createElement(Step3Progress, { ...props, job, onGoStep })));
  await click('重试');
  expect(onGoStep).toHaveBeenCalledWith(2);
  expect(request).not.toHaveBeenCalled();
});

function withSourceEdit() {
  job.anchorStrategy = 'source_edit';
  job.autoRun = true;
  job.models.video = 'video-edit';
  const ref = job.assets![0]!;
  job.assets!.push(
    { ...ref, role: 'ref_clip', id: 'trimmed', filename: 'trim.mp4', url: '/trim.mp4' },
    { ...ref, role: 'person_image', id: 'target', filename: 'target.png', url: '/target.png', mime: 'image/png' },
  );
  job.plan!.shots[0]!.id = 'source-edit';
  job.plan!.editInputKey = 'inputs-a';
  job.plan!.planVersion = 'version-a';
}

it('opts in only in Step 1, warns in both directions and switches from clone narration atomically', async () => {
  job.voiceMode = 'clone_narration';
  const render = () => act(() => root.render(createElement(Step1Inputs, { ...props, job })));
  const toggle = () => container.querySelector<HTMLInputElement>('#step1-source-edit')!;
  render();
  expect(toggle()?.checked).toBe(false);
  await act(async () => toggle().click());
  expect(confirm).toHaveBeenCalledWith(expect.stringMatching(/清空.*重新分析/));
  expect(request).not.toHaveBeenCalled();
  confirm.mockReturnValue(true);
  await act(async () => toggle().click());
  expect(JSON.parse(request.mock.calls[0]![1].body)).toEqual({ anchorStrategy: 'source_edit', voiceMode: 'native_host' });
  job = { ...job, anchorStrategy: 'source_edit', voiceMode: 'native_host' };
  render();
  expect(toggle().checked).toBe(true);
  await act(async () => container.querySelector<HTMLInputElement>('#step1-remake')!.click());
  expect(confirm).toHaveBeenCalledTimes(3);
  expect(JSON.parse(request.mock.calls[1]![1].body)).toMatchObject({ anchorStrategy: 'faithful_bg' });
});

it('saves an explicit target in Step 1, warns before a reset and displays the protected role at confirmation', async () => {
  const render = () => act(() => root.render(createElement(Step1Inputs, { ...props, job })));
  const radio = (role: string) => container.querySelector<HTMLInputElement>('input[name="edit-target"][value="' + role + '"]');
  render();
  expect(radio('auto')).toBeNull();
  withSourceEdit();
  render();
  expect(radio('auto')?.checked).toBe(true);
  await act(async () => radio('person')!.click());
  expect(confirm).toHaveBeenCalledWith(expect.stringMatching(/替换对象.*重新分析/));
  expect(request).not.toHaveBeenCalled();
  confirm.mockReturnValue(true);
  await act(async () => radio('object')!.click());
  expect(JSON.parse(request.mock.calls[0]![1].body)).toEqual({ editTarget: 'object' });
  job = { ...job, editTarget: 'object' };
  render();
  expect(radio('object')?.checked).toBe(true);
  act(() => root.render(createElement(Step2ReviewPlan, { ...props, job })));
  expect(container.textContent).toContain('只替换物品');
  await click('确认整段编辑');
  expect(container.querySelector('[role=dialog]')?.textContent).toContain('保留原片人物');
});

it.each([3, 4, 15, 15.1])('checks the target and the %ss edit window before analysis, even with auto-run', async (seconds) => {
  withSourceEdit();
  job.status = 'draft';
  job.plan = null;
  job.refVideoDurationSec = 30;
  job.trimEndSec = seconds;
  const render = () => act(() => root.render(createElement(Step1Inputs, { ...props, job })));
  const analyze = () => Array.from(container.querySelectorAll('button')).find(b => b.textContent?.includes('分析原视频'));
  render();
  expect(container.textContent).toContain('人物或商品');
  expect(container.textContent).toContain('确认费用');
  expect(container.textContent).not.toMatch(/定妆照|克隆试听|改编 LLM|逐镜生成|自动付费/);
  expect(analyze()?.disabled).toBe(seconds < 4 || seconds > 15);
  job = { ...job, assets: job.assets!.filter(a => a.role !== 'person_image') };
  render();
  expect(analyze()?.disabled).toBe(true);
});

it('warns before invalidating a bound edit, including a sub-frame trim change or target replacement', async () => {
  withSourceEdit();
  job.result = { studioModifiedAt: job.updatedAt };
  expect(getTrimInvalidationWarning(job, 0.005, 10)).toMatch(/清空.*Studio/);
  expect(getTrimInvalidationWarning(job, 0, 10)).toBeNull();
  expect(getAssetReplaceConfirmMessage(job, 'person_image')).toMatch(/目标图.*重新分析/);
  act(() => root.render(createElement(Step1Inputs, { ...props, job })));
  await click('分析原视频');
  expect(confirm).toHaveBeenCalledWith(expect.stringContaining('Studio'));
  expect(confirm.mock.calls[0]![0]).toMatch(/旧成片.*质检.*下载/);
  expect(confirm.mock.calls[0]![0]).not.toMatch(/脚本|定妆/);
  expect(request).not.toHaveBeenCalled();
  confirm.mockReturnValue(true);
  await click('分析原视频');
  expect(request.mock.calls.map(([url]) => url)).toEqual(['/api/jobs/j/analyze']);
});

it.each([1, 8])('confirms a single source edit for %i reference shots, including the edited prompt and assets', async count => {
  withSourceEdit();
  job.plan!.shotCount = count;
  job.result = { outputMp4Url: '/final.mp4' };
  if (count > 1) job.estimate = { currency: 'CNY', totalCny: 1000, items: [
    { clipId: 'source-edit', label: '整段编辑', model: job.models.video, detail: '10s', estimatedCny: 1000 },
  ] };
  act(() => root.render(createElement(Step2ReviewPlan, { ...props, job })));
  expect(container.textContent).not.toMatch(/定妆|克隆旁白|重做所选|分屏|逐句/);
  expect(container.textContent).toContain(`原片 ${count} 镜`);
  expect(container.querySelectorAll('textarea')).toHaveLength(1);
  expect(container.querySelector('input[type="radio"], input[type="checkbox"], #step2-image-model, #step2-anchor-strategy')).toBeNull();
  expect(container.querySelector('#step2-model-video')).not.toBeNull();
  expect(container.querySelector('#step2-video-resolution')).not.toBeNull();
  const prompt = container.querySelector('textarea')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(prompt, '替换商品');
    prompt.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const edited = { ...job.plan!, shots: [{ ...job.plan!.shots[0]!, prompt: '替换商品' }] };
  await click('确认整段编辑');
  const dialog = container.querySelector('[role=dialog]');
  for (const s of ['裁切原片', '原声', 'trim.mp4', 'target.png', job.models.video, '10s',
    count === 1 ? '以平台账单为准' : '¥1000.00']) expect(dialog?.textContent).toContain(s);
  await click('返回修改');
  expect(request).not.toHaveBeenCalled();
  await click('确认整段编辑');
  request.mockResolvedValueOnce(Response.json({ job: { ...job, plan: { ...edited, planVersion: 'version-b' } } }));
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  request.mockResolvedValueOnce(Response.json({ preflight: {
    ticket: 'fresh', mode: 'quoted', currency: 'USD', estimated: '0.021', reserve: '0.023', expiresAt, warning: '价格浮动',
  } }));
  expect(dialog?.textContent).toMatch(/上传.*MaaS/);
  await click('同意上传并预检');
  expect(request.mock.calls.map(([url]) => url)).toEqual(['/api/jobs/j/plan', '/api/jobs/j/edit-preflight']);
  for (const s of ['USD 0.021', 'USD 0.023', '价格浮动', '有效期']) expect(container.textContent).toContain(s);
  await click('确认并开始付费生成');
  expect(request.mock.calls.map(([url]) => url)).toEqual(['/api/jobs/j/plan', '/api/jobs/j/edit-preflight', '/api/jobs/j/produce']);
  expect(JSON.parse(request.mock.calls[2]![1].body)).toEqual({ ...JSON.parse(request.mock.calls[1]![1].body), editTicket: 'fresh' });
  expect(JSON.parse(request.mock.calls[0]![1].body)).toEqual({ plan: edited, voiceMode: 'native_host' });
  expect(JSON.parse(request.mock.calls[1]![1].body)).toEqual({
    planVersion: 'version-b', confirmClips: true, confirmSourceEdit: true,
    confirmedPlan: { ...edited, planVersion: 'version-b' }, confirmedQuote: productionQuoteKey(job),
  });
});

it('expires a quote, discards a failed refresh and never submits a stale ticket', async () => {
  vi.useFakeTimers();
  try {
    withSourceEdit();
    act(() => root.render(createElement(Step2ReviewPlan, { ...props, job })));
    await click('确认整段编辑');
    const paid = () => [...container.querySelectorAll('button')].find(b => b.textContent === '确认并开始付费生成');
    expect(paid()?.disabled).toBe(true);
    request.mockResolvedValueOnce(Response.json({ job })).mockResolvedValueOnce(Response.json({
      preflight: { ticket: 'expired', mode: 'quoted', currency: 'USD', estimated: '1', expiresAt: new Date(Date.now() + 2000).toISOString() },
    }));
    await click('同意上传并预检');
    expect(paid()?.disabled).toBe(false);
    expect(container.textContent).toContain('预估和预留金额都不是扣费上限');
    act(() => vi.advanceTimersByTime(2100));
    expect(paid()?.disabled).toBe(true);
    request.mockResolvedValueOnce(Response.json({ job })).mockRejectedValueOnce(new Error('报价服务不可用'));
    await click('刷新预检');
    expect(container.textContent).toContain('报价服务不可用');
    expect(container.textContent).not.toContain('USD 1');
    expect(paid()?.disabled).toBe(true);
    expect(request.mock.calls.some(([url]) => url.endsWith('/produce'))).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

it.each(['save', 'quote'])('ignores a late %s after cancelling and reopening the review', async stage => {
  withSourceEdit();
  act(() => root.render(createElement(Step2ReviewPlan, { ...props, job })));
  await click('确认整段编辑');
  let finish!: (response: Response) => void;
  if (stage === 'quote') request.mockResolvedValueOnce(Response.json({ job }));
  request.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve; }));
  await click('同意上传并预检');
  await click('返回修改');
  if (stage === 'quote') await click('确认整段编辑');
  await act(async () => finish(Response.json(stage === 'save' ? { job } : { preflight: { ticket: 'old', mode: 'legacy' } })));
  if (stage === 'save') await click('确认整段编辑');
  expect(request.mock.calls.map(([url]) => url)).toEqual(stage === 'save' ?
    ['/api/jobs/j/plan'] : ['/api/jobs/j/plan', '/api/jobs/j/edit-preflight']);
  expect(container.textContent).not.toContain('兼容模式');
  expect([...container.querySelectorAll('button')].find(b => b.textContent === '确认并开始付费生成')?.disabled).toBe(true);
});

it('keeps the dialog through the matching save event but discards preflight on a model change', async () => {
  withSourceEdit();
  const render = () => act(() => root.render(createElement(Step2ReviewPlan, { ...props, job })));
  render();
  const prompt = container.querySelector('textarea')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(prompt, '局部替换');
    prompt.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await click('确认整段编辑');
  let finish!: (response: Response) => void;
  request.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve; }))
    .mockResolvedValueOnce(Response.json({ preflight: { ticket: 'a', mode: 'legacy' } }));
  await click('同意上传并预检');
  job = { ...job, plan: { ...JSON.parse(request.mock.calls[0]![1].body).plan, planVersion: 'save-b' } };
  render();
  await act(async () => finish(Response.json({ job })));
  expect(container.querySelector('[role=dialog]')?.textContent).toContain('兼容模式');
  job = { ...job, models: { ...job.models, video: 'new-model' } };
  render();
  expect(container.querySelector('[role=dialog]')).toBeNull();
  await click('确认整段编辑');
  expect(container.textContent).not.toContain('兼容模式');
  expect(request).toHaveBeenCalledTimes(2);
});

it('waits for a new source edit version before accepting another prompt', async () => {
  withSourceEdit();
  act(() => root.render(createElement(Step2ReviewPlan, { ...props, job })));
  const prompt = container.querySelector('textarea')!;
  const change = (value: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(prompt, value);
    prompt.dispatchEvent(new Event('input', { bubbles: true }));
  });
  let finish!: (response: Response) => void;
  request.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve; }));
  change('指令 A');
  await click('保存修改');
  expect(prompt.disabled).toBe(true);
  const submitted = JSON.parse(request.mock.calls[0]![1].body).plan;
  expect(submitted).toMatchObject({ planVersion: 'version-a', shots: [{ prompt: '指令 A' }] });
  job = { ...job, plan: { ...submitted, planVersion: 'version-b' } };
  await act(async () => finish(Response.json({ job })));
  expect(prompt.disabled).toBe(false);
  change('指令 B');
  await click('保存修改');
  expect(JSON.parse(request.mock.calls[1]![1].body).plan).toMatchObject({
    planVersion: 'version-b', shots: [{ prompt: '指令 B' }],
  });
});

it.each([false, true])('closes edit confirmation on a concurrent save and preserves local changes (dirty=%s)', async dirty => {
  withSourceEdit();
  const render = () => act(() => root.render(createElement(Step2ReviewPlan, { ...props, job })));
  render();
  if (dirty) {
    const prompt = container.querySelector('textarea')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(prompt, '本地修改');
      prompt.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }
  await click('确认整段编辑');
  expect(container.querySelector('[role=dialog]')).not.toBeNull();
  job = { ...job, plan: { ...job.plan!, planVersion: 'window-b', shots: [{ ...job.plan!.shots[0]!, prompt: '他处修改' }] } };
  render();
  expect(container.querySelector('[role=dialog]')).toBeNull();
  expect(container.querySelector('textarea')!.value).toBe(dirty ? '本地修改' : '他处修改');
  expect(request).not.toHaveBeenCalled();
});

it('blocks an edit if the confirmed source or target changes on save', async () => {
  withSourceEdit();
  act(() => root.render(createElement(Step2ReviewPlan, { ...props, job })));
  await click('确认整段编辑');
  request.mockResolvedValueOnce(Response.json({ job: { ...job, plan: { ...job.plan, editInputKey: 'inputs-b' } } }));
  await click('同意上传并预检');
  expect(request.mock.calls.map(([url]) => url)).toEqual(['/api/jobs/j/plan']);
  expect(props.onError).toHaveBeenCalledWith(expect.stringContaining('重新确认'));
});

it('round-trips a measured server plan and applies only the requested repair to its single prompt', async () => {
  withSourceEdit();
  job.workDir = mkdtempSync(join(tmpdir(), 'workbench-edit-ui-'));
  try {
    mkdirSync(join(job.workDir, 'inputs'));
    for (const [role, path] of [['ref_clip', 'inputs/ref-clip.mp4'], ['person_image', 'inputs/target.png']] as const) {
      job.assets!.find(a => a.role === role)!.relPath = path;
      writeFileSync(join(job.workDir, path), role);
    }
    job.trimEndSec = 9.4;
    job.topic = '替换左侧商品';
    job.plan = JSON.parse(JSON.stringify(sourceEditPlan(job, job.trimEndSec, 3, 1080, 1920, '9:16')));
    job.estimate = { currency: 'CNY', totalCny: null, omittedCosts: ['原视频输入'], items: [
      { clipId: 'source-edit', label: '视频输出', model: job.models.video, detail: '10s', estimatedCny: 678 },
    ] };
    const repair = '第 2 镜 4–6 秒，瓶子随手向右移动';
    job.result = { outputMp4Url: '/final.mp4', quality: {
      status: 'needs_iteration', checkedAt: job.updatedAt, reasons: [],
      issues: [{ shot: 2, fromSec: 4, toSec: 6, reason: '商品静止', repairs: { 'source-edit': repair } }],
    } };
    act(() => root.render(createElement(Step2ReviewPlan, { ...props, job })));
    expect(container.textContent).toContain('商品静止');
    await click('应用修复建议');
    const edited = structuredClone(job.plan!);
    edited.shots[0]!.prompt += '\n' + repair;
    expect(container.querySelector('textarea')!.value).toBe(edited.shots[0]!.prompt);
    expect(container.textContent).toContain('已应用修复建议');
    await click('确认整段编辑');
    const dialog = container.querySelector('[role=dialog]')!;
    expect(dialog.textContent).toContain('¥678.00');
    expect(dialog.textContent).toContain('原视频输入');
    expect(dialog.textContent).toContain('以平台账单为准');
    expect(dialog.querySelector('video')?.getAttribute('src')).toContain('/trim.mp4');
    expect(dialog.querySelector('img')?.getAttribute('src')).toContain('/target.png');
    expect(request).not.toHaveBeenCalled();
    const saved = { ...edited, planVersion: 'saved-edit' };
    request.mockResolvedValueOnce(Response.json({ job: { ...job, plan: saved } }));
    request.mockResolvedValueOnce(Response.json({ preflight: { ticket: 'legacy-edit', mode: 'legacy' } }));
    await click('同意上传并预检');
    expect(container.textContent).toMatch(/兼容模式.*账单/);
    await click('确认并开始付费生成');
    expect(request.mock.calls.map(([url]) => url)).toEqual(['/api/jobs/j/plan', '/api/jobs/j/edit-preflight', '/api/jobs/j/produce']);
    expect(JSON.parse(request.mock.calls[2]![1].body)).toStrictEqual({
      ...JSON.parse(request.mock.calls[1]![1].body), editTicket: 'legacy-edit',
    });
    expect(JSON.parse(request.mock.calls[0]![1].body).plan).toStrictEqual(edited);
    expect(JSON.parse(request.mock.calls[1]![1].body)).toStrictEqual({
      planVersion: saved.planVersion, confirmClips: true, confirmSourceEdit: true,
      confirmedPlan: saved, confirmedQuote: productionQuoteKey(job),
    });
  } finally {
    rmSync(job.workDir, { recursive: true, force: true });
  }
});

it('blocks an overlong source repair and dismisses the open confirmation when the target changes', async () => {
  withSourceEdit();
  job.plan!.shots[0]!.prompt = '左'.repeat(1999);
  job.result = { quality: { status: 'needs_iteration', checkedAt: job.updatedAt, reasons: [],
    issues: [{ shot: 1, fromSec: 0, toSec: 10, reason: '方向错误', repairs: { 'source-edit': '向右' } }] } };
  const render = () => act(() => root.render(createElement(Step2ReviewPlan, { ...props, job })));
  render();
  expect(Array.from(container.querySelectorAll('button')).find(b => b.textContent === '应用修复建议')?.disabled).toBe(true);
  await click('确认整段编辑');
  expect(container.querySelector('[role=dialog]')).not.toBeNull();
  job = { ...job, assets: job.assets!.map(a => a.role === 'person_image' ? { ...a, id: 'other' } : a) };
  render();
  expect(container.querySelector('[role=dialog]')).toBeNull();
  expect(request).not.toHaveBeenCalled();
});

it('guides a timed-out edit to check the existing task before any new payment', async () => {
  withSourceEdit();
  job.errorMessage = '主视频生成失败: Video job vid-original timed out after 900s';
  const onGoStep = vi.fn();
  act(() => root.render(createElement(Step3Progress, { ...props, job, onGoStep })));
  expect(container.textContent).toContain('使用缓存继续');
  await click('检查原任务');
  expect(onGoStep).toHaveBeenCalledWith(2);
  expect(request).not.toHaveBeenCalled();
});

it('routes a failed edit through confirmation and only offers whole-video revision after delivery', async () => {
  withSourceEdit();
  const onGoStep = vi.fn();
  act(() => root.render(createElement(Step3Progress, { ...props, job, onGoStep })));
  expect(container.textContent).not.toMatch(/定妆|LLM|分屏/);
  await click('重试');
  expect(onGoStep).toHaveBeenCalledWith(2);
  job.result = { outputMp4Url: '/final.mp4' };
  act(() => root.render(createElement(Step4Deliver, { ...props, job, onGoStep })));
  expect(container.textContent).not.toContain('指定重做');
  await click('修改整段');
  expect(onGoStep).toHaveBeenCalledTimes(2);
  expect(request).not.toHaveBeenCalled();
});

function withOutput() {
  job.status = 'completed';
  job.result = { outputMp4Url: '/api/jobs/j/files/final.mp4', refClipMp4Url: '/api/jobs/j/files/ref.mp4' };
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

it('does not send the portrait until its own model charge is approved', async () => {
  job.status = 'awaiting_confirm';
  job.models.image = 'image-test';
  job.assets!.push({ ...job.assets![0]!, role: 'person_image', id: 'target', filename: 'target.png' });
  act(() => root.render(createElement(Step2ReviewPlan, { ...props, job })));
  await click('生成定妆照（需确认费用）');
  expect(confirm).toHaveBeenCalledWith(expect.stringContaining('image-test'));
  expect(request).not.toHaveBeenCalled();
  confirm.mockReturnValue(true);
  await click('生成定妆照（需确认费用）');
  expect(request.mock.calls.map(([url]) => url)).toEqual(['/api/jobs/j/anchor/regenerate']);
  expect(JSON.parse(request.mock.calls[0]![1].body)).toMatchObject({ confirmImage: true, imageModel: 'image-test' });
});

it('requires cost confirmation before a single-shot produce', async () => {
  job.status = 'awaiting_confirm';
  job.plan!.planVersion = 'plan-a';
  act(() => root.render(createElement(Step2ReviewPlan, { ...props, job })));
  await click('一键生成成片');
  expect(request).not.toHaveBeenCalled();
  expect(container.querySelector('[role=dialog]')?.textContent).toContain('生成费用确认');
  await click('确认并开始付费生成');
  expect(request.mock.calls.map(([url]) => url)).toEqual(['/api/jobs/j/plan', '/api/jobs/j/produce']);
  expect(JSON.parse(request.mock.calls.at(-1)![1].body)).toMatchObject({
    planVersion: 'plan-a', confirmClips: true, confirmedQuote: productionQuoteKey(job),
  });
});

it('keeps legacy output available for local recheck without claiming acceptance or triggering paid generation', async () => {
  withOutput();
  act(() => root.render(createElement(Step4Deliver, { ...props, job })));
  expect(container.textContent).toContain('待复核');
  expect(container.textContent).not.toContain('验收通过');
  expect(container.textContent).toContain('下载待复核样片');
  expect(container.querySelector('a[download="remake-review.mp4"]')).toBeTruthy();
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
  expect(container.querySelector('a[download="remake-final.mp4"]')).toBeNull();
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

it('separates mean target improvement from the lowest individual frame match', () => {
  withSourceEdit();
  withOutput();
  job.result!.quality = {
    status: 'needs_review', checkedAt: job.updatedAt, reasons: [], issues: [],
    shots: [{ shot: 1, fromSec: 0, toSec: 5, atSec: 3, status: 'needs_review',
      score: .96, scores: {}, visual: [{ clipId: 'source-edit', target: 'anchor', subject: .86, semantic: .99,
        editMatch: { before: .913, after: .909 }, direction: 'left', otherDirection: 'left',
        atSec: 3, outputAtSec: 3, reversed: false, status: 'needs_review' }] }],
  };
  act(() => root.render(createElement(Step4Deliver, { ...props, job })));
  const text = container.querySelector('[aria-label="成片质检"]')!.textContent;
  expect(text).toContain('主体外观 86%');
  expect(text).toContain('目标图平均匹配度 91.3% → 90.9%');
  expect(text).toContain('-0.4 个百分点');
});

it('distinguishes a usable local replacement from the delivery cut and shows region evidence', () => {
  withSourceEdit();
  withOutput();
  const change = { before: .58, after: .73, retention: .82, floor: .7, improved: 1 };
  job.result!.quality = {
    status: 'needs_iteration', checkedAt: job.updatedAt, reasons: ['切点偏移'], issues: [],
    shots: [{ shot: 1, fromSec: 0, toSec: 5, atSec: 3, status: 'accepted', continuousEdit: true, cutIssue: true,
      score: .68, scores: { motion: .48 }, visual: [{ clipId: 'source-edit', target: 'anchor', subject: .66,
        semantic: .97, editTarget: 'object', direction: 'left', otherDirection: 'left',
        regions: { person: { retention: .9, floor: .81 }, masked: change, object: change,
          direction: 'left', otherDirection: 'left', paletteGain: 0, samples: 5, appearanceSamples: 6, displacement: .05,
          clock: { lag: .16, jitter: .03, backgroundError: .05, interrupted: false } },
        atSec: 3, outputAtSec: 3, reversed: false, status: 'accepted' }] }],
  };
  act(() => root.render(createElement(Step4Deliver, { ...props, job })));
  const text = container.querySelector('[aria-label="成片质检"]')!.textContent;
  for (const word of ['替换达标', '整片切点未对齐', '目标区域匹配 58% → 73%', '原人物保留相似度 90%', '跟拍滞后 160 毫秒']) {
    expect(text).toContain(word);
  }
  expect(text).not.toContain('质检通过');
  expect(text).toContain('排除人物遮挡后，物品匹配提升超过 1 个百分点的采样 6/6');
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

it('distinguishes verified motion order from an unmeasured direction and flags a frozen output', async () => {
  withOutput();
  job.result!.quality = {
    status: 'needs_iteration', checkedAt: job.updatedAt, reasons: [], issues: [],
    shots: [{ shot: 1, fromSec: 0, toSec: 4, atSec: 2, scores: {}, score: .96, status: 'needs_iteration',
      visual: (['aligned', 'frozen', 'mirrored'] as const).map(temporal => ({
        target: 'reference', subject: .97, semantic: .94, direction: 'unknown', otherDirection: 'unknown',
        temporal, reversed: false, status: temporal === 'aligned' ? 'accepted' : 'needs_iteration', atSec: 2, outputAtSec: 2,
      })) }],
  };
  act(() => root.render(createElement(Step4Deliver, { ...props, job })));
  const text = container.querySelector('[aria-label="成片质检"]')!.textContent;
  expect(text).toContain('运动时序一致');
  expect(text).toContain('成片定格');
  expect(text).toContain('左右镜像');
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
    return [container.querySelector('video[src^="/api/jobs/j/files/final"]')?.getAttribute('src'),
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

it('never silently retries an ambiguous portrait as an untracked ordinary edit', async () => {
  withSourceEdit();
  job.editTarget = 'person';
  const onGoStep = vi.fn();
  job.plan!.portraitEdit = true;
  confirm.mockReturnValue(true);
  act(() => root.render(createElement(Step3Progress, { ...props, job, onGoStep })));
  await click('重新拆解规划');
  expect(JSON.parse(request.mock.calls[0]![1].body)).toEqual({ portraitEdit: true });
  job = { ...job, status: 'failed', stage: 'plan', plan: null };
  act(() => root.render(createElement(Step3Progress, { ...props, job, onGoStep })));
  await click('重试');
  expect(onGoStep).toHaveBeenCalledWith(1);
  expect(request).toHaveBeenCalledTimes(1);
});


it.each([false,true])('uses one director plan, platform default video model and explicit vision consent=%s', async online => {
  withSourceEdit();
  job = { ...job, autoRun:false, status:'draft', stage:'upload', plan:null, editTarget:'person' };
  const video = 'public/video-default';
  const catalog = { ...models, directorScope:'account', video:[video], llm:['vision'], meta:{
    [video]:{ available:true, isDefault:true, inputModalities:['image','video'], outputModality:'video', supportsRealPersonAssets:false },
    vision:{ available:true, inputModalities:['image'], outputModality:'text', supportsJsonMode:true },
  } };
  const saved = { ...job, models:{...job.models,video,videoResolution:'720P'}, updatedAt:'fresh' };
  request.mockResolvedValueOnce(Response.json({ job:saved }));
  act(() => root.render(createElement(Step1Inputs, { ...props, job, models:catalog, directorDefault:true })));
  expect(container.textContent).toContain('AI 导演');
  expect(container.textContent).toContain('平台默认视频模型');
  if (online) act(() => container.querySelector<HTMLInputElement>('#director-vision')!.click());
  await click('生成复刻方案');
  expect(request.mock.calls.map(([url]) => url)).toEqual(['/api/jobs/j','/api/jobs/j/analyze']);
  expect(JSON.parse(request.mock.calls[0]![1].body).models).toEqual({ video, videoResolution:'720P' });
  expect(JSON.parse(request.mock.calls[0]![1].body).selectionContext).toBe(selectionContext(job));
  expect(JSON.parse(request.mock.calls[1]![1].body)).toEqual({ portraitEdit:true, director:true, directorContext:selectionContext(saved as JobRecord),
    ...(online && {confirmVision:{model:'vision',scope:'account',asset:'ref',start:0,end:10,updatedAt:'fresh'}}) });
});

it('keeps advanced editing accessible from the simple upload view', async () => {
  job = { ...job, status:'draft', stage:'upload', plan:null, assets:[] };
  act(() => root.render(createElement(Step1Inputs, { ...props, job, directorDefault:true })));
  expect(container.querySelectorAll('input[type=file]')).toHaveLength(2);
  await click('专业模式');
  expect(container.querySelector('#step1-trim-start') || container.textContent?.includes('参考视频')).toBeTruthy();
  expect(request).not.toHaveBeenCalled();
});
