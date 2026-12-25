import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';

export interface ConfirmDialogOptions {
  title?: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
}

type ConfirmFn = (options: ConfirmDialogOptions) => Promise<boolean>;

interface PendingConfirm extends ConfirmDialogOptions {
  resolve: (accepted: boolean) => void;
}

const ConfirmDialogContext = createContext<ConfirmFn | null>(null);

export function useConfirmDialog(): ConfirmFn {
  const ctx = useContext(ConfirmDialogContext);
  return useCallback(
    (options: ConfirmDialogOptions) => {
      if (ctx) return ctx(options);
      return Promise.resolve(window.confirm(options.message));
    },
    [ctx],
  );
}

export function ConfirmDialogProvider({ children }: { children: ReactNode }) {
  const [pending, setPending] = useState<PendingConfirm | null>(null);
  const queueRef = useRef<PendingConfirm[]>([]);
  const activeRef = useRef<PendingConfirm | null>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const cancelBtnRef = useRef<HTMLButtonElement>(null);
  const prevFocusRef = useRef<HTMLElement | null>(null);
  const pointerDownTargetRef = useRef<EventTarget | null>(null);

  const flushNext = useCallback(() => {
    const next = queueRef.current.shift() ?? null;
    activeRef.current = next;
    setPending(next);
  }, []);

  const settle = useCallback(
    (item: PendingConfirm, accepted: boolean) => {
      if (activeRef.current !== item) return;
      activeRef.current = null;
      item.resolve(accepted);
      flushNext();
    },
    [flushNext],
  );

  const confirm = useCallback<ConfirmFn>((options) => {
    return new Promise<boolean>((resolve) => {
      const item: PendingConfirm = { ...options, resolve };
      if (!activeRef.current) {
        activeRef.current = item;
        setPending(item);
      } else {
        queueRef.current.push(item);
      }
    });
  }, []);

  useEffect(() => {
    const el = dialogRef.current;
    if (!pending || !el) return;
    if (!prevFocusRef.current) {
      prevFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    }
    if (typeof el.showModal === 'function') {
      if (!el.open) el.showModal();
    } else {
      el.setAttribute('open', '');
    }
    cancelBtnRef.current?.focus();
    return () => {
      if (typeof el.close === 'function' && el.open) el.close();
      else el.removeAttribute('open');
      if (!activeRef.current) {
        const toRestore = prevFocusRef.current;
        prevFocusRef.current = null;
        toRestore?.focus?.();
      }
    };
  }, [pending]);

  useEffect(() => {
    const queue = queueRef.current;
    return () => {
      const active = activeRef.current;
      activeRef.current = null;
      active?.resolve(false);
      while (queue.length > 0) {
        queue.shift()?.resolve(false);
      }
    };
  }, []);

  return (
    <ConfirmDialogContext.Provider value={confirm}>
      {children}
      {pending && (
        <dialog
          ref={dialogRef}
          className="wb-modal wb-confirm-dialog"
          aria-modal="true"
          aria-labelledby="wb-confirm-dialog-title"
          aria-describedby="wb-confirm-dialog-desc"
          onKeyDown={(e) => {
            e.stopPropagation();
          }}
          onPointerDown={(e) => {
            pointerDownTargetRef.current = e.target;
          }}
          onCancel={(e) => {
            e.preventDefault();
            settle(pending, false);
          }}
          onClick={(e) => {
            if (e.target === e.currentTarget && pointerDownTargetRef.current === e.currentTarget) {
              settle(pending, false);
            }
          }}
        >
          <div className="wb-modal-head">
            <span id="wb-confirm-dialog-title">{pending.title ?? '请确认操作'}</span>
            <button type="button" className="wb-btn wb-btn-sm" onClick={() => settle(pending, false)}>
              关闭
            </button>
          </div>
          <div className="wb-modal-body">
            <p id="wb-confirm-dialog-desc" className="wb-confirm-dialog-msg">
              {pending.message}
            </p>
          </div>
          <div className="wb-modal-foot">
            <div className="wb-row" style={{ justifyContent: 'flex-end', gap: 8 }}>
              <button
                ref={cancelBtnRef}
                type="button"
                className="wb-btn"
                onClick={() => settle(pending, false)}
              >
                {pending.cancelLabel ?? '取消'}
              </button>
              <button
                type="button"
                className={`wb-btn ${pending.danger ? 'wb-btn-danger' : 'wb-btn-primary'}`}
                onClick={() => settle(pending, true)}
              >
                {pending.confirmLabel ?? '确定'}
              </button>
            </div>
          </div>
        </dialog>
      )}
    </ConfirmDialogContext.Provider>
  );
}
