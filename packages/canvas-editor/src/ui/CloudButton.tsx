import { useCallback, useEffect, useRef, useState } from 'react';
import type { CloudAdapter, CloudMode, CloudStatus, EditorSnapshot } from '../contracts';
import { Icon } from './icons';
import { dictionaries, useLang, useT } from './i18n';
import type { MessageKey, TFunction } from './i18n';

const POLL_MS = 2000;

export interface CloudViewProps {
  mode: CloudMode;
  status: CloudStatus | null;
  /** The approval page of a started connection, shown in a field when no window could be opened. */
  link: string | null;
  copied: boolean;
  /** `push`: an upload is running; `start`: the connection is being started. */
  busy: 'push' | 'start' | null;
  onStart(): void;
  onPush(force: boolean): void;
  onRetry(): void;
  onCopy(): void;
}

/** User-readable text for a failure code; an unknown code gets the generic text (the raw message goes to the tooltip). */
export function failureText(t: TFunction, code: string | undefined): string {
  const key = `cloud.error.${code ?? ''}` as MessageKey;
  return key in dictionaries.en ? t(key) : t('cloud.error.generic');
}

function OpenLink({ href, t }: { href: string | undefined; t: TFunction }) {
  if (!href) return null;
  return <a className="cloud-link" href={href} target="_blank" rel="noopener noreferrer" title={t('cloud.openTitle')}>{t('cloud.open')}</a>;
}

/** What the button area shows for a status; pure, so every state can be rendered without a server. */
export function CloudView({ mode, status, link, copied, busy, onStart, onPush, onRetry, onCopy }: CloudViewProps) {
  const t = useT();
  const state = busy === 'push' ? 'uploading' : busy === 'start' ? 'starting' : (status?.state ?? 'idle');
  const label = (key: MessageKey) => <span className="tb-label">{t(key)}</span>;
  if (state === 'uploading')
    return <span className="cloud-state" role="status"><i className="spinner small" />{t(mode === 'keyed' ? 'cloud.syncing' : 'cloud.uploading')}</span>;
  if (state === 'starting')
    return <span className="cloud-state" role="status"><i className="spinner small" />{t('cloud.waiting')}</span>;
  // Paused: connected, but the account's switch is off. Nothing is in progress (an upload still running was shown above);
  // the control leads to the switch.
  if (mode === 'paused')
    return status?.manageUrl ? (
      <a className="tb-btn outlined cloud-btn cloud-off" href={status.manageUrl} target="_blank" rel="noopener noreferrer" title={t('cloud.offTitle')} aria-label={t('cloud.off')}><Icon name="cloudOff" />{label('cloud.off')}</a>
    ) : (
      <span className="cloud-state cloud-off" role="status" title={t('cloud.offTitle')}><Icon name="cloudOff" size={14} /><span className="cloud-text">{t('cloud.off')}</span></span>
    );
  if (state === 'waiting')
    return (
      <>
        <span className="cloud-state" role="status"><i className="spinner small" /><span className="cloud-text">{t('cloud.waiting')}</span></span>
        {status?.connect?.userCode && <code className="cloud-code" title={t('cloud.codeTitle')}>{status.connect.userCode}</code>}
        <button type="button" className="tb-btn outlined cloud-copy" onClick={onCopy}>{copied ? t('cloud.linkCopied') : t('cloud.copyLink')}</button>
        {link && <input className="cloud-link-input" readOnly value={link} aria-label={t('cloud.loginLink')} onFocus={(e) => e.currentTarget.select()} />}
      </>
    );
  if (state === 'saved')
    return (
      <>
        <span className="cloud-state" role="status" title={mode === 'keyed' ? t('cloud.onTitle') : undefined}><Icon name="check" size={14} /><span className="cloud-text">{t(mode === 'keyed' ? 'cloud.on' : 'cloud.saved')}</span></span>
        <OpenLink href={status?.webUrl} t={t} />
      </>
    );
  if (state === 'failed')
    return (
      <>
        <span className="cloud-state cloud-error" role="status" title={status?.error?.message}>{failureText(t, status?.error?.code)}</span>
        <button type="button" className="tb-btn outlined" onClick={onRetry}>{t('cloud.retry')}</button>
      </>
    );
  if (state === 'conflict')
    return (
      <>
        <span className="cloud-state cloud-error" role="status">{t('cloud.conflict')}<OpenLink href={status?.webUrl} t={t} /></span>
        {mode === 'keyed' ? <button type="button" className="tb-btn outlined" title={t('cloud.overwriteTitle')} onClick={() => onPush(true)}>{t('cloud.overwrite')}</button> : null}
      </>
    );
  if (mode === 'keyed')
    return <button type="button" className="tb-btn outlined cloud-btn" title={t('cloud.syncNow')} aria-label={t('cloud.syncNow')} onClick={() => onPush(false)}><Icon name="cloud" />{label('cloud.syncNow')}</button>;
  const pendingChanges = Boolean(status?.webUrl && status.dirty);
  return (
    <button type="button" className="tb-btn outlined cloud-btn" title={t('cloud.tooltip')} aria-label={t('cloud.save')} onClick={onStart}>
      <Icon name="cloud" />
      <span className="tb-label">{t(pendingChanges ? 'cloud.dirty' : 'cloud.save')}</span>
    </button>
  );
}

/** A refusal of the local server carries its HTTP status and, when it has one, a code; anything else never reached it. */
const failureOf = (error: unknown): CloudStatus['error'] => {
  const code = (error as { code?: unknown } | null)?.code;
  return { code: typeof code === 'string' ? code : error instanceof Error && 'status' in error ? 'ERROR' : 'NETWORK', message: error instanceof Error ? error.message : String(error) };
};

/**
 * The cloud control at the right of the top bar: "Save to Cloud" connects the user's popost.ai account (no account yet),
 * "Cloud sync is on" once it is connected, "Cloud sync is off" when the account's switch is off. Rendered only when the
 * store offers cloud sync. It polls the local server every 2 s while a connection or an upload is in progress.
 */
export function CloudButton({ cloud, saveState, saveLocal }: {
  cloud: CloudAdapter;
  saveState: EditorSnapshot['saveState'];
  saveLocal(): Promise<boolean>;
}) {
  const lang = useLang();
  const [status, setStatus] = useState<CloudStatus | null>(null);
  const [failure, setFailure] = useState<CloudStatus['error']>();
  const [busy, setBusy] = useState<CloudViewProps['busy']>(null);
  const [link, setLink] = useState<string | null>(null);
  const [showLink, setShowLink] = useState(false);
  const [copied, setCopied] = useState(false);
  const alive = useRef(true);
  const busyRef = useRef(false);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const refresh = useCallback(async () => {
    try {
      const next = await cloud.status();
      if (alive.current) setStatus(next);
    } catch {
      /* the next poll or action reports it */
    }
  }, [cloud]);
  // after every save of the editor: the local server marks the project as having changes (and a keyed one starts syncing)
  useEffect(() => void refresh(), [refresh, saveState]);
  // back from popost.ai (the approval page, or the switch): what the user did there shows without another edit
  useEffect(() => {
    const onFocus = () => void refresh();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [refresh]);

  // The mode of the page's boot object is the one at load; connecting the account or the switch changes it while it runs.
  const mode: CloudMode = status && status.mode !== 'off' ? status.mode : cloud.mode;
  const active = busy !== null || status?.state === 'waiting' || status?.state === 'uploading' || (mode === 'keyed' && status?.state === 'idle' && status.dirty);
  useEffect(() => {
    if (!active) return undefined;
    const timer = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(timer);
  }, [active, refresh]);

  const start = useCallback(async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    let win: Window | null = null;
    try {
      // The local service opens the approval page in the system browser when it can: the editor may be shown in an agent's
      // side panel, where a new window would open inside the panel and the user would not be signed in. Otherwise a window is
      // opened inside the click, so a popup blocker allows it, and pointed at the approval page once the address is known.
      const viaService = status?.canOpenExternal === true;
      win = viaService ? null : window.open('about:blank', '_blank');
      setFailure(undefined);
      setCopied(false);
      setBusy('start');
      if (!await saveLocal()) {
        win?.close();
        setFailure({ code: 'LOCAL_SAVE_FAILED', message: '' });
        return;
      }
      const started = await (viaService ? cloud.start(lang, { open: true }) : cloud.start(lang));
      if (started.connected) {
        win?.close(); // an approval given earlier was found: nothing to open
        await refresh();
        return;
      }
      setLink(started.authorizeUrl);
      setShowLink(viaService ? started.opened !== true : !win);
      if (win) {
        win.opener = null;
        win.location.href = started.authorizeUrl;
      }
      await refresh();
    } catch (error) {
      win?.close();
      setFailure(failureOf(error));
    } finally {
      busyRef.current = false;
      setBusy(null);
    }
  }, [cloud, lang, refresh, saveLocal, status?.canOpenExternal]);

  const push = useCallback(async (force: boolean) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setFailure(undefined);
    setBusy('push');
    let handedOff = false;
    try {
      if (!await saveLocal()) {
        setFailure({ code: 'LOCAL_SAVE_FAILED', message: '' });
        return;
      }
      const next = await cloud.push({ force, lang });
      if (next.ok === false && next.error?.code === 'LOGIN_REQUIRED') {
        busyRef.current = false;
        setBusy(null);
        handedOff = true;
        await start();
        return;
      }
      if (alive.current) setStatus(next);
    } catch (error) {
      setFailure(failureOf(error));
    } finally {
      if (!handedOff) {
        busyRef.current = false;
        setBusy(null);
      }
    }
  }, [cloud, lang, saveLocal, start]);

  // A page loaded while a connection is waiting (a reload, a second editor) learns its address from the status.
  const address = status?.connect?.authorizeUrl ?? link;
  const copy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(address ?? '');
      setCopied(true);
    } catch {
      setShowLink(true); // the address is shown in a field for a manual copy
    }
  }, [address]);

  const base: CloudStatus = status ?? { ok: false, mode, state: 'idle', dirty: true };
  const shown: CloudStatus | null = failure ? { ...base, state: 'failed', error: failure } : status;
  // Without an account nothing can be pushed: every retry is a new connection. With one, a retry is a push.
  const retry = () => void (mode === 'anonymous' ? start() : push(false));
  return (
    <div className="cloud">
      <CloudView mode={mode} status={shown} link={showLink && status?.state === 'waiting' ? address : null} copied={copied} busy={busy} onStart={() => void start()} onPush={(force) => void push(force)} onRetry={retry} onCopy={() => void copy()} />
    </div>
  );
}
