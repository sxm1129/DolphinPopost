// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { assessDirectEdit, assessPortraitModel } from '../../../shared/portrait-model.ts';
import type { GroupedModels, JobRecord } from '../../../shared/types.ts';
import { App } from '../App.tsx';
import { DEFAULT_JOB_TITLE, EMPTY_MODELS, FALLBACK_CONFIG } from '../api.ts';
import { PortraitModel, portraitChoice } from '../components/PortraitModel.tsx';

const ordinary = 'test/video-default';
const candidate = { inputModalities: ['image', 'video'], supportsRealPersonAssets: true,
  resolutions: ['720P', '1080P'] };
const success = { model: 'proven', resolution: '720P', seconds: 6, aspect: '9:16', completedAt: '2026-10-01T00:00:00Z' };
const models: GroupedModels = {
  ...EMPTY_MODELS, video: [ordinary, 'editor', 'proven'], all: [ordinary, 'editor', 'proven'],
  meta: {
    [ordinary]: { ...candidate, isDefault: true, supportsRealPersonAssets: false },
    editor: { ...candidate, supportsVideoEdit: true }, proven: candidate,
  },
  editHistory: [{ ...success, model: ordinary }, success],
};
let container: HTMLElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

it.each([[true,false,false],[false,false,false],[true,true,false],[false,true,true]])('sends only the platform-declared default video on creation when available=%s, delayed=%s, refreshed=%s', async (available, delayed, refreshed) => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release=resolve; });
  const video = ['test/video-prime', 'test/video-alt', 'test/video-extra', ordinary, 'manual', 'fallback'];
  const defaults = { ...FALLBACK_CONFIG.defaults, video: '' };
  const previous: JobRecord = {
    id: 'previous', title: 'existing', status: 'draft', stage: 'upload', autoRun: false, topic: '',
    trimStartSec: 0, trimEndSec: 6, refVideoDurationSec: null, anchorStrategy: 'source_edit',
    voiceMode: 'native_host', refAudioText: '', models: { ...defaults, video: 'manual' },
    plan: null, estimate: null, result: null, errorMessage: null, workDir: '',
    createdAt: success.completedAt, updatedAt: success.completedAt,
  };
  const jobs = [previous];
  let catalogCalls = 0;
  const request = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/config') return Response.json({ ...FALLBACK_CONFIG, defaults, baseUrl: 'https://example.invalid', hasApiKey: true });
    if (url === '/api/maas/models') {
      if (delayed && ++catalogCalls === 1) {
        await gate;
        if (refreshed) return Response.json(models);
      }
      return Response.json({ ...models, video, all: video,
      meta: { [ordinary]: { available, isDefault: true, supportsRealPersonAssets: false } } });
    }
    if (url === '/api/jobs/previous') return Response.json({ job: previous, events: [] });
    if (init?.method === 'POST') {
      const job = { ...previous, id: 'created', models: { ...defaults, ...JSON.parse(String(init.body)).models } };
      jobs.unshift(job);
      return Response.json({ job });
    }
    return Response.json({ jobs, total: jobs.length });
  });
  vi.stubGlobal('fetch', request);
  vi.stubGlobal('EventSource', class extends EventTarget { close() {} });
  await act(async () => root.render(createElement(App)));
  const picker = () => container.querySelector<HTMLSelectElement>('#step1-model-video')?.value;
  if (delayed) expect(container.querySelector<HTMLInputElement>('input[aria-label="step1-model-video 自定义模型 ID"]')?.value).toBe('manual');
  else expect(picker()).toBe('manual');
  if (refreshed) {
    for (const label of ['模型与密钥设置', '保存配置']) {
      const button = [...container.querySelectorAll('button')].find(b => b.textContent?.trim() === label);
      await act(async () => button!.click());
    }
    expect(catalogCalls).toBe(2);
  }
  const create = [...container.querySelectorAll('button')].find(b => b.textContent?.trim() === '+ 新建');
  await act(async () => create!.click());
  if (refreshed) {
    expect(request.mock.calls.some(([url,init]) => url === '/api/jobs' && init?.method === 'POST')).toBe(true);
    await act(async () => release());
  } else if (delayed) {
    expect(request.mock.calls.some(([,init]) => init?.method === 'POST')).toBe(false);
    await act(async () => release());
  }
  expect(picker()).toBe(available ? ordinary : '');
  expect(request.mock.calls.some(([url, init]) => url !== '/api/config' && init?.method === 'PATCH')).toBe(false);
  const posts = request.mock.calls.filter(([, init]) => init?.method === 'POST');
  expect(posts.map(([url, init]) => [url, JSON.parse(String(init!.body))])).toEqual([
    ['/api/jobs', { title: DEFAULT_JOB_TITLE, ...(available && { models: { video: ordinary } }) }],
  ]);
});

it('offers a proven configuration ahead of advertised tiers, keeps blocked models blocked and waits for a click', () => {
  const choice = portraitChoice(models, ordinary, '720P', 6, '9:16');
  expect(choice.current.status).toBe('blocked');
  expect(choice.candidates.map(row => row.id)).toEqual(['proven', 'editor']);
  const onApply = vi.fn();
  act(() => root.render(createElement(PortraitModel, { choice, onApply })));
  expect(container.textContent).toContain('未开放真人资产库');
  expect(container.textContent).toContain('换人成功');
  expect(container.textContent).toContain('9:16');
  expect(onApply).not.toHaveBeenCalled();
  act(() => container.querySelector('button')!.click());
  expect(onApply).toHaveBeenCalledExactlyOnceWith('proven', '720P');
  expect(portraitChoice(models, 'proven', '720P', 6, '9:16').suggestion).toBeNull();
});

it('ignores conflicting history and never recommends a removed model', () => {
  for (const delta of [{ seconds: 7 }, { aspect: '16:9' }, { resolution: '480P' }, { model: 'removed' }]) {
    const catalog = { ...models, editHistory: [{ ...success, ...delta }] };
    expect(portraitChoice(catalog, ordinary, '720P', 6, '9:16').suggestion)
      .toMatchObject({ id: 'editor', size: '1080P' });
  }
});

const direct = { ...candidate, outputModality: 'video', supportsRealPersonAssets: false };

it('keeps library access blocked while allowing a direct upload preflight, without suggesting a speculative switch', () => {
  expect(assessPortraitModel(direct, '720P', 6).status).toBe('blocked');
  const catalog = { ...models, meta: { ...models.meta, [ordinary]: direct }, editHistory: [] };
  const choice = portraitChoice(catalog, ordinary, '720P', 6);
  expect(choice.current).toMatchObject({ status: 'unknown', direct: true });
  expect(choice.suggestion).toBeNull();
  act(() => root.render(createElement(PortraitModel, { choice })));
  expect(container.textContent).toContain('仅可预检直传图片与视频，未开放真人资产库');
  expect(container.textContent).not.toContain('换人成功');
  expect(portraitChoice({ ...catalog, editHistory: [success] }, ordinary, '720P', 6).suggestion)
    .toMatchObject({ id: 'proven', size: '720P' });
});

it.each([
  { available: false }, { outputModality: undefined }, { outputModality: 'text' },
  { inputModalities: ['video'] }, { inputModalities: ['image'] }, { supportsImageInput: false },
  { supportsVideoInput: false }, { supportsVideoEdit: false }, { minDurationSec: 7 },
  { maxDurationSec: 5 }, { supportedResolutions: ['480P'] },
])('does not allow direct preflight with conflicting or incomplete declarations %j', delta => {
  expect(assessDirectEdit({ ...direct, ...delta }, '720P', 6).status).toBe('blocked');
});

it('uses a matching success for an incomplete current catalog only while the model remains available', () => {
  const catalog = { ...models,meta: { ...models.meta, proven:{ inputModalities:['image','video'] } } };
  expect(portraitChoice(catalog,ordinary,'720P',6,'9:16').success?.model).toBe('proven');
  expect(portraitChoice({ ...catalog,video:[ordinary] },'proven','720P',6,'9:16').success).toBeUndefined();
});
