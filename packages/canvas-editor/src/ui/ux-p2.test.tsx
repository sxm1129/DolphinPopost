// @vitest-environment happy-dom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEditorController } from '../app';
import { FakeFrame, FakeStore, flush } from '../app/fakes';
import type { HostParams } from '../contracts';
import { dismissTop, hasDismissable } from './dismiss';
import { ExportPanel } from './ExportPanel';
import { FormatToolbar } from './FormatToolbar';
import { specifiedBoxLayout } from './frame-dom';
import * as projectTools from '../host/project-tools';
import { I18nProvider } from './i18n';
import { parseColorWithAlpha, toHexWithAlpha } from './logic/colors';
import { PageResize, preservedBackground } from './PageResize';
import { ColorSwatches } from './panels/ColorSwatches';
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

  it('Topbar hides save-state dot on load error, and ColorSwatches parses rgba and emits live on slider drag', async () => {
    const controller = createEditorController({ store: new FakeStore(), frame: new FakeFrame(), params: PARAMS });
    await controller.start();
    await flush();
    const errorSnap = { ...controller.getSnapshot(), docState: 'error' as const, error: 'boom' };
    const noop = () => undefined;
    await act(async () => {
      root.render(
        <I18nProvider lang="en">
          <ToastProvider>
            <Topbar controller={controller} snap={errorSnap} onSize={noop} comparing={false} onCompare={noop} local />
          </ToastProvider>
        </I18nProvider>,
      );
    });
    expect(container.querySelector('.save-state')).toBeNull();

    expect(parseColorWithAlpha('rgba(255, 0, 0, 0.5)')).toEqual({ hex: '#ff0000', alpha: 0.5 });
    const picks: Array<[string, string]> = [];
    await act(async () => {
      root.render(
        <I18nProvider lang="en">
          <ColorSwatches expanded docColors={[]} current="rgba(255, 0, 0, 0.5)" onPick={(c, phase) => picks.push([c, phase])} />
        </I18nProvider>,
      );
    });
    const hexInput = container.querySelector<HTMLInputElement>('input[aria-label="HEX"]')!;
    expect(hexInput.value).toBe('#FF0000');
    const hueSlider = container.querySelector<HTMLInputElement>('.color-hue')!;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setter.call(hueSlider, '120');
      hueSlider.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(picks.at(-1)?.[1]).toBe('live');
    await act(async () => {
      hueSlider.dispatchEvent(new Event('pointerup', { bubbles: true }));
    });
    expect(picks.at(-1)?.[1]).toBe('commit');
  });

  it('ColorSwatches preserves RGB across live opacity drag to 0%, pins hue on gray field drag, and resets on external current change', async () => {
    expect(toHexWithAlpha('rgba(255, 0, 0, 0.5)')).toBe('#ff000080');
    expect(toHexWithAlpha('rgb(255, 0, 0)')).toBe('#ff0000');

    const picks: Array<[string, string]> = [];
    // Use a stateful wrapper so every onPick echoes back through controlled `current`
    const Controlled = ({ initial, onUpdate }: { initial: string; onUpdate(c: string, p: string): void }) => {
      const [cur, setCur] = useState<string | null>(initial);
      (Controlled as unknown as { setExternal?: (v: string | null) => void }).setExternal = setCur;
      return (
        <I18nProvider lang="en">
          <ColorSwatches
            expanded
            allowNone
            docColors={[]}
            current={cur}
            onPick={(c, phase) => {
              onUpdate(c, phase);
              setCur(c.length === 9 && c.endsWith('00') ? 'transparent' : toHexWithAlpha(c));
            }}
          />
        </I18nProvider>
      );
    };

    await act(async () => {
      root.render(<Controlled initial="#ff0000" onUpdate={(c, p) => picks.push([c, p])} />);
    });
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
    const alphaSlider = container.querySelector<HTMLInputElement>('.color-alpha')!;
    await act(async () => {
      setter.call(alphaSlider, '90');
      alphaSlider.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      setter.call(alphaSlider, '0');
      alphaSlider.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      setter.call(alphaSlider, '50');
      alphaSlider.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(picks.map((p) => p[0])).toEqual(['#ff0000e6', '#ff000000', '#ff000080']);

    // External selection switch to blue (#0000ff): hue must be 240, and dragging to gray (s=0, v=0.5) must keep hue=240
    await act(async () => {
      (Controlled as unknown as { setExternal: (v: string | null) => void }).setExternal('#0000ff');
    });
    const hueSlider = container.querySelector<HTMLInputElement>('.color-hue')!;
    expect(Number(hueSlider.value)).toBe(240);
    const field = container.querySelector<HTMLDivElement>('.color-field')!;
    vi.spyOn(field, 'getBoundingClientRect').mockReturnValue({
      left: 0, top: 0, width: 100, height: 100, right: 100, bottom: 100, x: 0, y: 0, toJSON: () => ({}),
    });
    field.setPointerCapture = vi.fn();
    field.hasPointerCapture = vi.fn(() => true);
    await act(async () => {
      field.dispatchEvent(new window.PointerEvent('pointerdown', { bubbles: true, clientX: 0, clientY: 50, pointerId: 1 }));
    });
    expect(Number(container.querySelector<HTMLInputElement>('.color-hue')!.value)).toBe(240);
    // Dragging right from gray must stay blue (#404080), not snap to red!
    await act(async () => {
      field.dispatchEvent(new window.PointerEvent('pointermove', { bubbles: true, clientX: 50, clientY: 50, pointerId: 1 }));
    });
    expect(picks.at(-1)?.[0]).toBe('#404080');
  });

  it('specifiedBoxLayout respects declaration order (right:auto after inset-inline-end) and ignores non-matching @media rules', () => {
    const iframe = document.createElement('iframe');
    iframe.id = 'frame';
    iframe.srcdoc = `<!doctype html><html><head><style>
        .badge { position: absolute; left: 40px; top: 40px; }
        @media print { .badge { right: 0; bottom: 0; } }
      </style></head><body>
        <div class="badge" data-pp-id="n-media"></div>
        <div data-pp-id="n-logical" style="position: absolute; inset-inline-end: 24px; left: 801px; right: auto; top: 20px;"></div>
      </body></html>`;
    document.body.appendChild(iframe);
    try {
      expect(specifiedBoxLayout('n-media')).toEqual({
        left: true,
        right: false,
        top: true,
        bottom: false,
        width: false,
        height: false,
      });
      expect(specifiedBoxLayout('n-logical')).toEqual({
        left: true,
        right: false,
        top: true,
        bottom: false,
        width: false,
        height: false,
      });
    } finally {
      iframe.remove();
    }
  });

  it('PageResize cancel, unmount, or page change during pending decode does not commit stale resize state', async () => {
    const controller = createEditorController({ store: new FakeStore(), frame: new FakeFrame(), params: PARAMS });
    await controller.start();
    await flush();
    const pageId = controller.getSnapshot().currentPageId!;
    const frameNode = document.createElement('iframe');
    frameNode.id = 'frame';
    frameNode.srcdoc = `<!doctype html><html><body><div data-pp-id="${pageId}" style="background-image:url('https://example.com/bg.jpg');background-size:cover;background-position:50% 50%;width:600px;height:600px;"></div></body></html>`;
    document.body.append(frameNode);
    const applyBatchSpy = vi.spyOn(controller, 'applyBatch');
    const OriginalImage = globalThis.Image;
    let resolveDecode!: () => void;
    class DeferredImage {
      naturalWidth = 1000;
      naturalHeight = 1000;
      src = '';
      decode = () => new Promise<void>((resolve) => { resolveDecode = resolve; });
    }
    vi.stubGlobal('Image', DeferredImage);
    const onClose = vi.fn();
    try {
      // Cancel while decode is pending (even if parent does not unmount synchronously).
      await act(async () => {
        root.render(
          <I18nProvider lang="en">
            <PageResize request={{ pageId, width: 400, height: 400 }} controller={controller} scale={1} onClose={onClose} />
          </I18nProvider>,
        );
      });
      await act(async () => {
        container.querySelector<HTMLButtonElement>('.page-resize-actions .btn.primary')!.click();
      });
      await act(async () => {
        container.querySelector<HTMLButtonElement>('.page-resize-actions .btn:not(.primary)')!.click();
      });
      expect(onClose).toHaveBeenCalledTimes(1);
      await act(async () => {
        resolveDecode();
        await flush();
      });
      expect(applyBatchSpy).not.toHaveBeenCalled();
      expect(onClose).toHaveBeenCalledTimes(1);

      // Unmount while decode is pending.
      onClose.mockClear();
      await act(async () => {
        container.querySelector<HTMLButtonElement>('.page-resize-actions .btn.primary')!.click();
      });
      await act(async () => {
        root.render(<div />);
      });
      await act(async () => {
        resolveDecode();
        await flush();
      });
      expect(applyBatchSpy).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();

      // Switch page while decode is pending.
      await act(async () => {
        root.render(
          <I18nProvider lang="en">
            <PageResize request={{ pageId, width: 400, height: 400 }} controller={controller} scale={1} onClose={onClose} />
          </I18nProvider>,
        );
      });
      const origGetSnapshot = controller.getSnapshot.bind(controller);
      const snapSpy = vi.spyOn(controller, 'getSnapshot');
      await act(async () => {
        container.querySelector<HTMLButtonElement>('.page-resize-actions .btn.primary')!.click();
      });
      snapSpy.mockImplementation(() => ({ ...origGetSnapshot(), currentPageId: 'other-page' }));
      await act(async () => {
        resolveDecode();
        await flush();
      });
      expect(applyBatchSpy).not.toHaveBeenCalled();
      expect(onClose).toHaveBeenCalledTimes(1);
      snapSpy.mockRestore();
    } finally {
      vi.stubGlobal('Image', OriginalImage);
      frameNode.remove();
    }
  });

  it('ExportPanel ignores NaN/Infinity host progress and clamps out-of-range values', async () => {
    const controller = createEditorController({ store: new FakeStore(), frame: new FakeFrame(), params: PARAMS });
    await controller.start();
    await flush();
    vi.spyOn(projectTools, 'hostProject').mockReturnValue('proj-1');
    vi.spyOn(projectTools, 'projectRequest').mockImplementation(() => new Promise(() => undefined));

    const noop = () => undefined;
    await act(async () => {
      root.render(
        <I18nProvider lang="en">
          <ToastProvider>
            <ExportPanel local={false} controller={controller} snap={controller.getSnapshot()} customName="Deck" onNameChange={noop} onClose={noop} />
          </ToastProvider>
        </I18nProvider>,
      );
    });

    await act(async () => {
      document.querySelector<HTMLButtonElement>('.export-start')!.click();
    });

    const sendProgress = async (completed: unknown, total: unknown, fraction: unknown) => {
      await act(async () => {
        window.dispatchEvent(new MessageEvent('message', {
          source: window.parent,
          origin: window.location.origin,
          data: { source: 'popost-workspace', type: 'export-progress', id: 'proj-1', completed, total, fraction },
        }));
      });
    };
    const bar = () => document.querySelector<HTMLElement>('.export-start > i');
    const label = () => document.querySelector<HTMLElement>('.export-start > span')?.textContent ?? '';

    await sendProgress(1, 4, 0.5);
    expect(bar()?.style.width).toBe('50%');
    expect(label()).toContain('50%');
    expect(label()).toContain('1/4');

    // Non-finite messages must be ignored without corrupting the last valid progress.
    await sendProgress(2, 4, Number.NaN);
    await sendProgress(2, 4, Number.POSITIVE_INFINITY);
    await sendProgress(Number.NEGATIVE_INFINITY, 4, 0.75);
    await sendProgress(2, Number.POSITIVE_INFINITY, 0.75);
    expect(bar()?.style.width).toBe('50%');
    expect(label()).toContain('50%');
    expect(label()).toContain('1/4');

    // Out-of-range finite values clamp to [0, 1] and [0, total].
    await sendProgress(-3, 4, -0.5);
    expect(bar()?.style.width).toBe('0%');
    expect(label()).toContain('0%');
    expect(label()).toContain('0/4');

    await sendProgress(9, 4, 1.8);
    expect(bar()?.style.width).toBe('100%');
    expect(label()).toContain('100%');
    expect(label()).toContain('4/4');
  });
});
