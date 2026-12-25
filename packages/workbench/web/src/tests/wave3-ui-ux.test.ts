// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { JobRecord, WorkbenchPublicConfig } from '../../../shared/types.ts';
import { EMPTY_MODELS, FALLBACK_CONFIG } from '../api.ts';
import { App } from '../App.tsx';
import { ConfirmDialogProvider, useConfirmDialog } from '../components/ConfirmDialog.tsx';
import { EditSelection } from '../components/EditSelection.tsx';
import { SettingsDrawer } from '../components/SettingsDrawer.tsx';
import { Step1Inputs } from '../components/Step1Inputs.tsx';
import { Step4Deliver } from '../components/Step4Deliver.tsx';

let root: Root;
let container: HTMLElement;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function makeJob(overrides: Partial<JobRecord> = {}): JobRecord {
  const now = '2026-12-25T10:00:00Z';
  return {
    id: 'job-w3',
    title: 'Wave 3 测试',
    status: 'draft',
    stage: 'upload',
    autoRun: false,
    topic: '',
    trimStartSec: 1,
    trimEndSec: 8,
    refVideoDurationSec: 20,
    anchorStrategy: 'faithful_bg',
    voiceMode: 'native_host',
    refAudioText: '',
    models: { llm: '', image: '', video: 'v', videoResolution: '480P', tts: '' },
    plan: null,
    estimate: null,
    result: null,
    errorMessage: null,
    workDir: '',
    createdAt: now,
    updatedAt: now,
    assets: [
      { id: 'vid-1', jobId: 'job-w3', role: 'ref_video', filename: 'src.mp4', relPath: 'inputs/src.mp4', mime: 'video/mp4', sizeBytes: 1024, url: '/src.mp4', createdAt: now },
    ],
    ...overrides,
  };
}

it('renders native ConfirmDialog, focuses cancel by default, and resolves confirm/cancel sequentially', async () => {
  const results: boolean[] = [];
  function Trigger() {
    const confirm = useConfirmDialog();
    return createElement(
      'button',
      {
        type: 'button',
        onClick: () => {
          void confirm({ title: '确认 1', message: '删除吗？', confirmLabel: '继续', cancelLabel: '返回', danger: true }).then((v) => results.push(v));
          void confirm({ title: '确认 2', message: '第二步？', confirmLabel: '确定', cancelLabel: '取消' }).then((v) => results.push(v));
        },
      },
      '触发确认',
    );
  }
  act(() => root.render(createElement(ConfirmDialogProvider, null, createElement(Trigger))));
  await act(async () => container.querySelector('button')!.click());
  const dialog1 = container.querySelector('dialog.wb-confirm-dialog')!;
  expect(dialog1).not.toBeNull();
  expect(dialog1.textContent).toContain('删除吗？');
  expect(document.activeElement?.textContent?.trim()).toBe('返回');
  await act(async () => Array.from(dialog1.querySelectorAll('button')).find((b) => b.textContent?.trim() === '继续')!.click());
  const dialog2 = container.querySelector('dialog.wb-confirm-dialog')!;
  expect(dialog2.textContent).toContain('第二步？');
  const winEsc = vi.fn();
  window.addEventListener('keydown', winEsc);
  act(() => dialog2.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
  window.removeEventListener('keydown', winEsc);
  expect(winEsc).not.toHaveBeenCalled();
  await act(async () => Array.from(dialog2.querySelectorAll('button')).find((b) => b.textContent?.trim() === '取消')!.click());
  await Promise.resolve();
  expect(results).toEqual([true, false]);
  expect(container.querySelector('dialog.wb-confirm-dialog')).toBeNull();
});

it('uses inline dirty-close confirmation in SettingsDrawer without calling window.confirm', () => {
  const confirmSpy = vi.spyOn(window, 'confirm');
  const onClose = vi.fn();
  const cfg: WorkbenchPublicConfig = { ...FALLBACK_CONFIG, baseUrl: 'https://example.invalid', hasApiKey: true, maskedApiKey: 'sk-***' };
  act(() => root.render(createElement(SettingsDrawer, { config: cfg, models: EMPTY_MODELS, onClose, onSaved: vi.fn() })));
  const urlInput = container.querySelector<HTMLInputElement>('#settings-base-url')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(urlInput, 'https://other.invalid');
    urlInput.dispatchEvent(new Event('input', { bubbles: true }));
    urlInput.dispatchEvent(new Event('change', { bubbles: true }));
  });
  act(() => Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim() === '关闭')!.click());
  expect(confirmSpy).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();
  expect(container.textContent).toContain('放弃并关闭');
  act(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
  expect(onClose).not.toHaveBeenCalled();
  expect(container.textContent).not.toContain('放弃并关闭');
  act(() => Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim() === '关闭')!.click());
  act(() => Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim() === '放弃并关闭')!.click());
  expect(onClose).toHaveBeenCalledTimes(1);
});

it('supports unified trim slider scale, numeric trim inputs, Mark In/Out buttons, and drag-over upload state', () => {
  act(() => root.render(createElement(Step1Inputs, {
    job: makeJob(),
    config: FALLBACK_CONFIG,
    models: EMPTY_MODELS,
    onJobUpdated: vi.fn(),
    onError: vi.fn(),
  })));
  const startRange = container.querySelector<HTMLInputElement>('#step1-trim-start')!;
  const endRange = container.querySelector<HTMLInputElement>('#step1-trim-end')!;
  expect(startRange.min).toBe('0');
  expect(startRange.max).toBe('20');
  expect(endRange.min).toBe('0');
  expect(endRange.max).toBe('20');
  expect(container.querySelector('input[aria-label="起始时间数值"]')).not.toBeNull();
  expect(container.querySelector('input[aria-label="结束时间数值"]')).not.toBeNull();
  const labels = Array.from(container.querySelectorAll('button'), (b) => b.textContent?.trim());
  expect(labels).toContain('设为起点');
  expect(labels).toContain('设为终点');

  const uploadBtn = container.querySelector<HTMLButtonElement>('.wb-upload-box')!;
  const fileDragOver = new Event('dragover', { bubbles: true, cancelable: true });
  Object.defineProperty(fileDragOver, 'dataTransfer', { value: { types: ['Files'] } });
  act(() => {
    uploadBtn.dispatchEvent(fileDragOver);
  });
  expect(uploadBtn.className).toContain('wb-upload-dragover');
  act(() => {
    uploadBtn.dispatchEvent(new Event('dragleave', { bubbles: true }));
  });
  expect(uploadBtn.className).not.toContain('wb-upload-dragover');
});

it('provides keyboard-accessible default box placement, arrow nudge, Shift+arrow resize, and numeric % coords in EditSelection', () => {
  const asset = makeJob().assets![0]!;
  act(() => root.render(createElement(EditSelection, {
    asset,
    target: 'person',
    start: 0,
    end: 10,
    disabled: false,
    trimDirty: false,
    rangeInvalid: false,
    onSave: vi.fn(async () => true),
  })));
  act(() => Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim() === '框选人物')!.click());
  const video = container.querySelector('video')!;
  Object.defineProperty(video, 'videoWidth', { value: 720, configurable: true });
  Object.defineProperty(video, 'videoHeight', { value: 1280, configurable: true });
  Object.defineProperty(video, 'duration', { value: 10, configurable: true });
  Object.defineProperty(video, 'readyState', { value: 4, configurable: true });
  Object.defineProperty(video, 'paused', { value: true, configurable: true });
  Object.defineProperty(video, 'seeking', { value: false, configurable: true });
  act(() => {
    video.dispatchEvent(new Event('loadedmetadata'));
    video.dispatchEvent(new Event('loadeddata'));
  });
  const placeBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim() === '放置默认框')!;
  act(() => placeBtn.click());
  const xInput = () => container.querySelector<HTMLInputElement>('input[aria-label="选框 X%"]')!;
  const wInput = () => container.querySelector<HTMLInputElement>('input[aria-label="选框 W%"]')!;
  expect(xInput().value).toBe('25');
  expect(wInput().value).toBe('50');

  const surface = container.querySelector<HTMLDivElement>('.wb-edit-surface')!;
  act(() => surface.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })));
  expect(xInput().value).toBe('26');
  act(() => surface.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', shiftKey: true, bubbles: true })));
  expect(wInput().value).toBe('55');

  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(wInput(), '20');
    wInput().dispatchEvent(new Event('input', { bubbles: true }));
    wInput().dispatchEvent(new Event('change', { bubbles: true }));
  });
  expect(wInput().value).toBe('20');
  act(() => wInput().dispatchEvent(new FocusEvent('focusout', { bubbles: true })));
  expect(wInput().value).toBe('20');
});

it('adds Step 4 resume-play, mutually exclusive A/B audio toggle, and keyboard frame step', () => {
  const job = makeJob({
    status: 'completed',
    stage: 'done',
    result: { outputMp4Url: '/out.mp4', refClipMp4Url: '/ref.mp4' },
  });
  act(() => root.render(createElement(Step4Deliver, { job, onError: vi.fn() })));
  const videos = container.querySelectorAll<HTMLVideoElement>('video');
  const [refVid, outVid] = [videos[0]!, videos[1]!];
  expect(refVid.muted).toBe(true);
  expect(outVid.muted).toBe(false);

  act(() => Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim() === '原片声')!.click());
  expect(refVid.muted).toBe(false);
  expect(outVid.muted).toBe(true);

  expect(Array.from(container.querySelectorAll('button')).some((b) => b.textContent?.includes('从当前位置播放'))).toBe(true);

  Object.defineProperty(refVid, 'duration', { value: 10, configurable: true });
  Object.defineProperty(outVid, 'duration', { value: 10, configurable: true });
  refVid.currentTime = 1;
  outVid.currentTime = 1;
  act(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: '.' })));
  expect(refVid.currentTime).toBeCloseTo(1.04, 2);
  expect(outVid.currentTime).toBeCloseTo(1.04, 2);
  // Cmd+. / Ctrl+. must NOT be hijacked
  act(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: '.', metaKey: true })));
  expect(refVid.currentTime).toBeCloseTo(1.04, 2);
});

it('renders empty hero h1 and prevents default navigation only for file drags on window drop', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/config') return Response.json(FALLBACK_CONFIG);
    if (url === '/api/maas/models') return Response.json({ ...EMPTY_MODELS, unconfigured: true });
    return Response.json({ jobs: [], total: 0 });
  }));
  await act(async () => root.render(createElement(App)));
  expect(container.querySelector('h1.wb-hero-title')?.textContent).toContain('选择爆款视频复刻入口');

  const textDrop = new Event('drop', { bubbles: true, cancelable: true });
  Object.defineProperty(textDrop, 'dataTransfer', { value: { types: ['text/plain'] } });
  act(() => window.dispatchEvent(textDrop));
  expect(textDrop.defaultPrevented).toBe(false);

  const fileDrop = new Event('drop', { bubbles: true, cancelable: true });
  Object.defineProperty(fileDrop, 'dataTransfer', { value: { types: ['Files'] } });
  act(() => window.dispatchEvent(fileDrop));
  expect(fileDrop.defaultPrevented).toBe(true);
});
