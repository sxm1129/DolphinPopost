import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CloudAdapter, CloudStatus } from '../contracts';
import { CloudButton, CloudView, failureText } from './CloudButton';
import type { CloudViewProps } from './CloudButton';
import { createT, I18nProvider } from './i18n';
import type { Lang } from './i18n';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const WEB = 'https://popost.ai/en/workspace/projects/d1';
const MANAGE = 'https://popost.ai/account/api-keys';
const LINK = 'https://popost.ai/workspace/device?code=BBBB-2222';
const CONNECT = { authorizeUrl: LINK, userCode: 'BBBB-2222', expiresAt: '2026-12-02T12:10:00Z' };
const base: CloudStatus = { ok: true, mode: 'anonymous', state: 'idle', dirty: true };
const noop = (): void => undefined;

const view = (props: Partial<CloudViewProps> & { status: CloudStatus | null }, lang: Lang = 'en'): string =>
  renderToStaticMarkup(
    <I18nProvider lang={lang}>
      <CloudView mode="anonymous" link={null} copied={false} busy={null} onStart={noop} onPush={noop} onRetry={noop} onCopy={noop} {...props} />
    </I18nProvider>,
  );

describe('CloudView states', () => {
  it('anonymous idle: the owner\'s copy, with the tooltip', () => {
    const en = view({ status: base });
    expect(en).toContain('Save to Cloud');
    expect(en).toContain('title="Manage all your assets on the Popost website"');
    const zh = view({ status: base }, 'zh');
    expect(zh).toContain('保存到云端');
    expect(zh).toContain('title="在popost网页端管理你的所有资产"');
    expect(view({ status: null })).toContain('Save to Cloud');
  });

  it('anonymous idle after an upload with later local changes: "Local changes not uploaded"', () => {
    expect(view({ status: { ...base, webUrl: WEB, deckId: 'd1' } })).toContain('Local changes not uploaded');
    expect(view({ status: { ...base, webUrl: WEB, deckId: 'd1' } }, 'zh')).toContain('本地改动未上传');
  });

  it('keyed idle offers a manual sync', () => {
    expect(view({ mode: 'keyed', status: { ...base, mode: 'keyed' } })).toContain('Sync now');
  });

  it('waiting: spinner, text, the device code, a copy button, and the link field only when it is needed', () => {
    const waiting: CloudStatus = { ...base, state: 'waiting', connect: CONNECT };
    const plain = view({ status: waiting });
    expect(plain).toContain('Waiting for approval…');
    expect(plain).toContain('<code class="cloud-code" title="Check that popost.ai shows this code, then allow the connection">BBBB-2222</code>');
    expect(plain).toContain('Copy link');
    expect(plain).toContain('class="spinner small"');
    expect(plain).not.toContain('<input');
    const withLink = view({ status: waiting, link: LINK });
    expect(withLink).toContain('<input');
    expect(withLink).toContain(`value="${LINK}"`);
    expect(view({ status: waiting, copied: true })).toContain('Link copied');
    const zh = view({ status: waiting }, 'zh');
    expect(zh).toContain('等待授权…');
    expect(zh).toContain('BBBB-2222');
    // a status from before the code is known still renders
    expect(view({ status: { ...base, state: 'waiting' } })).not.toContain('<code');
  });

  it('connected and synced: "Cloud sync is on", the hover says where to turn it off, and Open stays', () => {
    const on: CloudStatus = { ...base, mode: 'keyed', state: 'saved', dirty: false, webUrl: WEB, manageUrl: MANAGE };
    const en = view({ mode: 'keyed', status: on });
    expect(en).toContain('Cloud sync is on');
    expect(en).toContain('title="To turn it off, go to Connections &amp; API Key on the platform"');
    expect(en).toContain(`href="${WEB}"`);
    expect(en).toContain('>Open<');
    const zh = view({ mode: 'keyed', status: on }, 'zh');
    expect(zh).toContain('已打开云端同步');
    expect(zh).toContain('title="如需取消请到平台「连接与 API Key」处设置关闭"');
    expect(zh).toContain('>打开<');
  });

  it('paused: "Cloud sync is off" opens the page with the switch, and the hover says to turn it on there', () => {
    const off: CloudStatus = { ...base, mode: 'paused', state: 'idle', manageUrl: MANAGE, webUrl: WEB };
    const en = view({ mode: 'paused', status: off });
    expect(en).toContain('Cloud sync is off');
    expect(en).toContain(`<a class="tb-btn outlined cloud-btn cloud-off" href="${MANAGE}" target="_blank" rel="noopener noreferrer"`);
    expect(en).toContain('title="To turn it on, go to Connections &amp; API Key on the platform"');
    expect(en).not.toContain('Sync now');
    expect(en).not.toContain('<button');
    const zh = view({ mode: 'paused', status: off }, 'zh');
    expect(zh).toContain('云端同步已关闭');
    expect(zh).toContain('title="如需开启请到平台「连接与 API Key」处设置打开"');
    // nothing to link to: the text and its hover remain
    const bare = view({ mode: 'paused', status: { ...off, manageUrl: undefined } });
    expect(bare).toContain('Cloud sync is off');
    expect(bare).not.toContain('<a ');
    // a failure or conflict left from before the switch went off is not shown as something to retry
    expect(view({ mode: 'paused', status: { ...off, state: 'failed', error: { code: 'NETWORK', message: 'x' } } })).not.toContain('Retry');
  });

  it('uploading (and starting a push) shows a spinner and plain text', () => {
    expect(view({ status: { ...base, state: 'uploading' } })).toContain('Uploading…');
    expect(view({ mode: 'keyed', status: { ...base, mode: 'keyed', state: 'uploading' } })).toContain('Syncing…');
    expect(view({ status: base, busy: 'push' })).toContain('Uploading…');
    expect(view({ status: base, busy: 'start' })).toContain('Waiting for approval…');
  });

  it('saved without an account (a project uploaded by an earlier version): "Saved" with an Open link', () => {
    const saved = view({ status: { ...base, state: 'saved', dirty: false, webUrl: WEB } });
    expect(saved).toContain('Saved');
    expect(saved).toContain(`href="${WEB}"`);
    expect(saved).toContain('>Open<');
    expect(saved).toContain('rel="noopener noreferrer"');
    expect(view({ status: { ...base, state: 'saved', webUrl: WEB } }, 'zh')).toContain('已保存');
  });

  it('failed: a readable message by code, the raw text only in the tooltip, and Retry', () => {
    const failed = view({ status: { ...base, state: 'failed', error: { code: 'STORAGE_FULL', message: '云端存储空间已满 [STORAGE_FULL]' } } });
    expect(failed).toContain('Your cloud storage is full.');
    expect(failed).toContain('title="云端存储空间已满 [STORAGE_FULL]"');
    expect(failed).toContain('Retry');
    expect(view({ status: { ...base, state: 'failed', error: { code: 'WHO_KNOWS', message: 'x' } } })).toContain('Upload failed. Try again.');
    expect(view({ status: { ...base, state: 'failed' } })).toContain('Upload failed. Try again.');
    for (const code of ['UNAUTHORIZED', 'STORAGE_FULL', 'RATE_LIMITED', 'DECK_INVALID', 'NETWORK', 'CONNECT_DENIED', 'CONNECT_EXPIRED', 'CONNECT_UNAVAILABLE'])
      expect(failureText(createT('zh'), code), code).not.toBe(failureText(createT('zh'), 'other'));
  });

  it('conflict: "Edited on the web" with Open, and Overwrite only with a key', () => {
    const conflict = view({ status: { ...base, state: 'conflict', webUrl: WEB, error: { code: 'DECK_CONFLICT', message: 'x' } } });
    expect(conflict).toContain('Edited on the web');
    expect(conflict).toContain(`href="${WEB}"`);
    // overwriting needs the connected account
    expect(conflict).not.toContain('Overwrite');
    expect(view({ mode: 'keyed', status: { ...base, mode: 'keyed', state: 'conflict', webUrl: WEB } })).toContain('Overwrite');
    expect(view({ status: { ...base, state: 'conflict', webUrl: WEB } }, 'zh')).toContain('网页端已有修改');
  });

  it('never shows a pulsing dot or any glow in any state', () => {
    for (const mode of ['anonymous', 'keyed', 'paused'] as const)
      for (const state of ['idle', 'waiting', 'uploading', 'saved', 'failed', 'conflict'] as const) {
        const html = view({ mode, status: { ...base, mode, state, webUrl: WEB, manageUrl: MANAGE, connect: CONNECT } });
        expect(html, `${mode} ${state}`).not.toMatch(/state-dot|pulse|sparkle|glow|magic|star/);
      }
  });
});

const fake = (mode: CloudAdapter['mode'], statuses: CloudStatus[]) => {
  const adapter = {
    mode,
    statuses,
    statusCalls: 0,
    status: async (): Promise<CloudStatus> => adapter.statuses[Math.min(adapter.statusCalls++, adapter.statuses.length - 1)]!,
    start: vi.fn<CloudAdapter['start']>(async () => ({ connected: false, ...CONNECT })),
    push: vi.fn<CloudAdapter['push']>(async () => statuses.at(-1)!),
  };
  return adapter;
};

describe('CloudButton behaviour', () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  const opened: { location: { href: string }; opener: unknown; close: () => void }[] = [];

  beforeEach(() => {
    vi.useFakeTimers();
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    opened.length = 0;
    vi.stubGlobal('open', vi.fn(() => {
      const win = { location: { href: '' }, opener: 'x', close: vi.fn() };
      opened.push(win);
      return win;
    }));
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const mount = async (cloud: CloudAdapter, saveState: 'saved' | 'dirty' = 'saved', lang: Lang = 'en', saveLocal = async () => true) => {
    await act(async () => {
      root.render(<I18nProvider lang={lang}><CloudButton cloud={cloud} saveState={saveState} saveLocal={saveLocal} /></I18nProvider>);
    });
  };
  const click = async (text: string) => {
    const button = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes(text));
    if (!button) throw new Error(`no button "${text}" in ${host.innerHTML}`);
    await act(async () => {
      button.click();
    });
  };
  const tick = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

  it('no account: Save opens the approval page in the window made by the click, shows the code, and follows the service to "Cloud sync is on"', async () => {
    const waiting: CloudStatus = { ...base, state: 'waiting', connect: CONNECT };
    const saved: CloudStatus = { ...base, mode: 'keyed', state: 'saved', dirty: false, webUrl: WEB, deckId: 'd1', manageUrl: MANAGE };
    const cloud = fake('anonymous', [base, waiting, waiting, { ...base, mode: 'keyed', state: 'uploading' }, saved]);
    await mount(cloud);
    expect(host.textContent).toContain('Save to Cloud');
    await click('Save to Cloud');
    expect(cloud.start).toHaveBeenCalledWith('en');
    expect(window.open).toHaveBeenCalledWith('about:blank', '_blank');
    expect(opened[0]!.location.href).toBe(LINK);
    expect(opened[0]!.opener).toBeNull();
    expect(host.textContent).toContain('Waiting for approval…');
    expect(host.querySelector('code')?.textContent).toBe('BBBB-2222');
    expect(host.querySelector('input')).toBeNull();
    await tick(2000);
    expect(host.textContent).toContain('Waiting for approval…');
    await tick(2000);
    // approved: the service is keyed and uploads, although the page was served without an account
    expect(host.textContent).toContain('Syncing…');
    await tick(2000);
    expect(host.textContent).toContain('Cloud sync is on');
    expect(host.querySelector('code')).toBeNull();
    expect(host.querySelector('a')?.getAttribute('href')).toBe(WEB);
    const calls = cloud.statusCalls;
    await tick(10_000);
    expect(cloud.statusCalls).toBe(calls);
  });

  it('a service that can open the system browser is asked to: no window of the editor is opened (it may be an agent\'s side panel)', async () => {
    const able: CloudStatus = { ...base, canOpenExternal: true };
    const cloud = fake('anonymous', [able, { ...able, state: 'waiting', connect: CONNECT }]);
    cloud.start.mockResolvedValueOnce({ connected: false, ...CONNECT, opened: true });
    await mount(cloud);
    await click('Save to Cloud');
    expect(cloud.start).toHaveBeenCalledWith('en', { open: true });
    expect(window.open).not.toHaveBeenCalled();
    expect(host.querySelector('code')?.textContent).toBe('BBBB-2222');
    expect(host.querySelector('input')).toBeNull();
  });

  it('when the service could not launch a browser after all, the approval link is shown for copying', async () => {
    const able: CloudStatus = { ...base, canOpenExternal: true };
    const cloud = fake('anonymous', [able, { ...able, state: 'waiting', connect: CONNECT }]);
    cloud.start.mockResolvedValueOnce({ connected: false, ...CONNECT, opened: false });
    await mount(cloud);
    await click('Save to Cloud');
    expect(window.open).not.toHaveBeenCalled();
    expect(host.querySelector('input')?.getAttribute('value')).toBe(LINK);
  });

  it('saves local changes before connecting and starts nothing if saving fails', async () => {
    const cloud = fake('anonymous', [base, { ...base, state: 'waiting', connect: CONNECT }]);
    const save = vi.fn(async () => true).mockResolvedValueOnce(false);
    await mount(cloud, 'dirty', 'en', save);
    await click('Save to Cloud');
    expect(host.textContent).toContain('Could not save local edits');
    expect(opened[0]!.close).toHaveBeenCalled();
    expect(cloud.start).not.toHaveBeenCalled();
    await click('Retry');
    expect(save.mock.invocationCallOrder[1]).toBeLessThan(cloud.start.mock.invocationCallOrder[0]!);
  });

  it('shows the login link for copying when the browser blocks the window', async () => {
    vi.stubGlobal('open', vi.fn(() => null));
    const cloud = fake('anonymous', [base, { ...base, state: 'waiting', connect: CONNECT }]);
    await mount(cloud, 'saved', 'zh');
    await click('保存到云端');
    expect(cloud.start).toHaveBeenCalledWith('zh');
    expect(host.querySelector('input')?.getAttribute('value')).toBe(LINK);
  });

  it('copies the link, and falls back to the visible field when the clipboard refuses', async () => {
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const cloud = fake('anonymous', [base, { ...base, state: 'waiting', connect: CONNECT }]);
    await mount(cloud);
    await click('Save to Cloud');
    await click('Copy link');
    expect(writeText).toHaveBeenCalledWith(LINK);
    expect(host.textContent).toContain('Link copied');
    writeText.mockRejectedValueOnce(new Error('denied'));
    await click('Link copied');
    expect(host.querySelector('input')).not.toBeNull();
  });

  it('a failed start closes the blank window and offers Retry; Retry starts again', async () => {
    const cloud = fake('anonymous', [base]);
    cloud.start.mockRejectedValueOnce(new Error('offline'));
    await mount(cloud);
    await click('Save to Cloud');
    expect(host.textContent).toContain('Retry');
    expect((opened[0]!.close as ReturnType<typeof vi.fn>)).toHaveBeenCalled();
    await click('Retry');
    expect(cloud.start).toHaveBeenCalledTimes(2);
  });

  it('conflict: Overwrite pushes with force; Open links to the web copy', async () => {
    const conflict: CloudStatus = { ...base, mode: 'keyed', state: 'conflict', webUrl: WEB, error: { code: 'DECK_CONFLICT', message: 'x' } };
    const cloud = fake('keyed', [conflict, { ...conflict, state: 'saved', dirty: false, error: undefined }]);
    cloud.push.mockResolvedValue({ ...conflict, state: 'saved', dirty: false });
    await mount(cloud);
    expect(host.querySelector('a')?.getAttribute('href')).toBe(WEB);
    await click('Overwrite');
    expect(cloud.push).toHaveBeenCalledWith({ force: true, lang: 'en' });
    expect(host.textContent).toContain('Cloud sync is on');
  });

  it('a push from a page whose account went away falls back to connecting one', async () => {
    const cloud = fake('keyed', [{ ...base, mode: 'keyed', state: 'failed', error: { code: 'NETWORK', message: 'x' } }]);
    cloud.push.mockResolvedValue({ ...base, ok: false, error: { code: 'LOGIN_REQUIRED', message: 'x' } });
    await mount(cloud);
    await click('Retry');
    expect(cloud.push).toHaveBeenCalledWith({ force: false, lang: 'en' });
    expect(cloud.start).toHaveBeenCalledWith('en');
  });

  it('without an account every retry is a new connection: a declined or expired one never pushes', async () => {
    for (const code of ['CONNECT_DENIED', 'CONNECT_EXPIRED']) {
      const cloud = fake('anonymous', [{ ...base, state: 'failed', error: { code, message: 'x' } }]);
      await mount(cloud);
      expect(host.textContent).toContain(code === 'CONNECT_DENIED' ? 'declined' : 'expired');
      await click('Retry');
      expect(cloud.push).not.toHaveBeenCalled();
      expect(cloud.start).toHaveBeenCalledTimes(1);
    }
  });

  it('an approval given earlier is found by Save: the blank window closes and the status is read again', async () => {
    const cloud = fake('anonymous', [base, { ...base, mode: 'keyed', state: 'saved', dirty: false, webUrl: WEB, manageUrl: MANAGE }]);
    cloud.start.mockResolvedValueOnce({ connected: true });
    await mount(cloud);
    await click('Save to Cloud');
    expect(opened[0]!.close).toHaveBeenCalled();
    expect(opened[0]!.location.href).toBe('');
    expect(host.textContent).toContain('Cloud sync is on');
  });

  it('a place that cannot keep a connection says so in words, with the server\'s text in the tooltip', async () => {
    const cloud = fake('anonymous', [base]);
    cloud.start.mockRejectedValueOnce(Object.assign(new Error('Browser sign-in needs persistent user storage.'), { status: 400, code: 'CONNECT_UNAVAILABLE' }));
    await mount(cloud);
    await click('Save to Cloud');
    expect(host.textContent).toContain('An account cannot be connected from here');
    expect(host.querySelector('.cloud-error')?.getAttribute('title')).toContain('persistent user storage');
  });

  it('the switch: a page served while it was on shows "Cloud sync is off" once the service says paused, and a refused push ends there too', async () => {
    const on: CloudStatus = { ...base, mode: 'keyed', state: 'idle', dirty: true, manageUrl: MANAGE };
    const off: CloudStatus = { ...base, mode: 'paused', state: 'idle', dirty: true, manageUrl: MANAGE };
    const cloud = fake('keyed', [on]);
    cloud.push.mockResolvedValue({ ...off, ok: false, error: { code: 'CLOUD_SYNC_OFF', message: 'x' } });
    await mount(cloud);
    await click('Sync now');
    expect(host.textContent).toContain('Cloud sync is off');
    expect(host.querySelector('a')?.getAttribute('href')).toBe(MANAGE);
    expect(host.textContent).not.toContain('Retry');
    const calls = cloud.statusCalls;
    await tick(10_000);
    expect(cloud.statusCalls).toBe(calls);
    // coming back from popost.ai reads the status again
    cloud.statuses = [{ ...on, state: 'saved', dirty: false, webUrl: WEB }];
    cloud.statusCalls = 0;
    await act(async () => void window.dispatchEvent(new Event('focus')));
    expect(host.textContent).toContain('Cloud sync is on');
  });

  it('keyed: polls while changes wait to sync, shows Synced, and refreshes after each save of the editor', async () => {
    const pending: CloudStatus = { ...base, mode: 'keyed', state: 'idle', dirty: true };
    const synced: CloudStatus = { ...pending, state: 'saved', dirty: false, webUrl: WEB };
    const cloud = fake('keyed', [pending, pending, synced]);
    await mount(cloud);
    expect(cloud.statusCalls).toBe(1);
    await tick(2000);
    await tick(2000);
    expect(host.textContent).toContain('Cloud sync is on');
    const calls = cloud.statusCalls;
    await tick(10_000);
    expect(cloud.statusCalls).toBe(calls);
    await mount(cloud, 'dirty');
    expect(cloud.statusCalls).toBe(calls + 1);
  });
});
