// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEditorController } from '../app';
import { FakeFrame, FakeStore, flush } from '../app/fakes';
import type { HostParams } from '../contracts';
import { dismissTop, hasDismissable } from './dismiss';
import { FormatToolbar } from './FormatToolbar';
import { I18nProvider } from './i18n';
import { preservedBackground } from './PageResize';
import { Topbar } from './Topbar';
import { ToastProvider } from './toasts';

const PARAMS: HostParams = {
  popost: true,
  file: 'p1.html',
  ratio: null,
  lang: 'en',
  name: null,
  embedded: true,
  theme: null,
  store: 'browser',
};

let container: HTMLElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

describe('Canvas Editor UX P2 regressions', () => {
  it('FormatToolbar commits #tb-size draft on blur and cancels on Escape', async () => {
    const controller = createEditorController({ store: new FakeStore(), frame: new FakeFrame(), params: PARAMS });
    await controller.start();
    await flush();
    const index = controller.index();
    const textNode = [...index.elements.values()].find((el) => el.tag === 'h1' || el.tag === 'p');
    expect(textNode).toBeDefined();
    controller.select([textNode!.id]);
    const formatSpy = vi.spyOn(controller, 'format');

    const noop = () => undefined;
    const actions = { copyStyle: noop, pasteStyle: noop } as unknown as Parameters<typeof FormatToolbar>[0]['actions'];
    await act(async () => {
      root.render(
        <I18nProvider lang="en">
          <FormatToolbar controller={controller} actions={actions} onOpenBlock={noop} crop={{ id: null, setId: noop }} />
        </I18nProvider>,
      );
    });

    const input = container.querySelector<HTMLInputElement>('#tb-size')!;
    expect(input).not.toBeNull();
    expect(input.disabled).toBe(false);

    // Type a new size and blur -> commits fontSize
    const setValue = (el: HTMLInputElement, val: string) => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
      setter.call(el, val);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    await act(async () => {
      input.focus();
      setValue(input, '34');
    });
    await act(async () => {
      input.blur();
    });
    expect(formatSpy).toHaveBeenCalledWith({ command: 'fontSize', value: '34px' });

    // Type another size then press Escape -> discards without calling format again
    formatSpy.mockClear();
    await act(async () => {
      input.focus();
      setValue(input, '88');
    });
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(formatSpy).not.toHaveBeenCalled();

    // Type a draft then click + (#tb-size-inc) -> clears draft so blur does not overwrite with stale draft
    formatSpy.mockClear();
    const incBtn = container.querySelector<HTMLButtonElement>('#tb-size-inc')!;
    await act(async () => {
      input.focus();
      setValue(input, '50');
    });
    await act(async () => {
      incBtn.click();
    });
    expect(formatSpy).toHaveBeenCalledTimes(1);
    const incCallArg = formatSpy.mock.calls[0]?.[0];
    expect(incCallArg).not.toEqual({ command: 'fontSize', value: '50px' });
    formatSpy.mockClear();
    await act(async () => {
      input.blur();
    });
    expect(formatSpy).not.toHaveBeenCalled();

    // Type a size and press Enter -> commits exactly ONCE (no synchronous blur double-commit)
    formatSpy.mockClear();
    await act(async () => {
      input.focus();
      setValue(input, '42');
    });
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(formatSpy).toHaveBeenCalledTimes(1);
    expect(formatSpy).toHaveBeenCalledWith({ command: 'fontSize', value: '42px' });
  });

  it('Topbar absorbs Escape while ExportPanel is busy and keeps Escape armed if export fails', async () => {
    const controller = createEditorController({ store: new FakeStore(), frame: new FakeFrame(), params: PARAMS });
    await controller.start();
    await flush();

    // Spy on window.postMessage / fetch: ExportPanel local=true calls exportDeck -> fails fast in happy-dom when loadExportStage rejects
    let rejectExport!: (err: Error) => void;
    const exportDeckMod = await import('../export-deck');
    vi.spyOn(exportDeckMod, 'exportDeck').mockImplementation(
      () => new Promise<void>((_res, rej) => { rejectExport = rej; }),
    );

    const noop = () => undefined;
    await act(async () => {
      root.render(
        <I18nProvider lang="en">
          <ToastProvider>
            <Topbar controller={controller} snap={controller.getSnapshot()} onSize={noop} comparing={false} onCompare={noop} local />
          </ToastProvider>
        </I18nProvider>,
      );
    });

    // Open export dialog
    await act(async () => {
      container.querySelector<HTMLButtonElement>('#btn-export')!.click();
    });
    expect(document.querySelector('#pop-export')).not.toBeNull();
    expect(hasDismissable()).toBe(true);

    // Start export (busy=true)
    await act(async () => {
      document.querySelector<HTMLButtonElement>('.export-start')!.click();
    });
    // Pressing Escape twice while busy must be absorbed and re-armed, keeping #pop-export open
    await act(async () => {
      expect(dismissTop()).toBe(true);
      expect(dismissTop()).toBe(true);
    });
    expect(document.querySelector('#pop-export')).not.toBeNull();
    expect(hasDismissable()).toBe(true);

    // Export fails (busy -> false, dialog stays open) -> next Escape must close #pop-export cleanly
    await act(async () => {
      rejectExport(new Error('export failed'));
      await flush();
    });
    expect(document.querySelector('#pop-export')).not.toBeNull();
    await act(async () => {
      expect(dismissTop()).toBe(true);
    });
    expect(document.querySelector('#pop-export')).toBeNull();
    expect(hasDismissable()).toBe(false);
  });

  it('preservedBackground scales cover backgrounds on expansion and preserves contain alignment', async () => {
    const el = document.createElement('div');
    el.style.backgroundImage = 'url("https://example.com/bg.jpg")';
    el.style.backgroundSize = 'cover';
    el.style.backgroundPositionX = '50%';
    el.style.backgroundPositionY = '50%';
    document.body.append(el);

    const OriginalImage = globalThis.Image;
    let imgW = 1000;
    let imgH = 1000;
    class StubImage {
      get naturalWidth() { return imgW; }
      get naturalHeight() { return imgH; }
      src = '';
      decode = async () => undefined;
    }
    vi.stubGlobal('Image', StubImage);
    try {
      // Expand cover from 600x600 to 1200x800 -> background-size covers full 1200px width
      const styles = await preservedBackground(el, { width: 600, height: 600 }, { width: 1200, height: 800 }, { x: 0, y: 0 });
      expect(styles['background-size']).toBe('1200px 1200px');
      expect(styles['background-position']).toBe('0px -200px');

      // Expand contain from 600x600 to 1200x600 (300x600 image at 50% 50%) -> stays at x=150px aligned with content
      imgW = 300;
      imgH = 600;
      el.style.backgroundSize = 'contain';
      const containStyles = await preservedBackground(el, { width: 600, height: 600 }, { width: 1200, height: 600 }, { x: 0, y: 0 });
      expect(containStyles['background-size']).toBe('300px 600px');
      expect(containStyles['background-position']).toBe('150px 0px');
    } finally {
      vi.stubGlobal('Image', OriginalImage);
      el.remove();
    }
  });
});
