import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { EditPreflight } from '../../../shared/types.ts';
import { api, type EditConfirmation, type TicketedEdit } from '../api.ts';

interface Props {
  jobId: string;
  portrait: boolean;
  disabled: boolean;
  prepare: () => Promise<EditConfirmation | null>;
  submit: (confirmation: TicketedEdit) => void;
  cancel: () => void;
  children: ReactNode;
}

function Result({ result }: { result: EditPreflight }) {
  const currency = result.currency || '币种未知';
  return <div className="wb-field" role="status" style={{ overflowWrap: 'anywhere' }}>
    {result.mode === 'quoted' ? <>
      <strong>MaaS 实时报价</strong>
      <span>预估费用 · {result.estimated ? currency + ' ' + result.estimated : '未提供'}</span>
      <span>预留金额 · {result.reserve ? currency + ' ' + result.reserve : '未提供'}</span>
      <span className="wb-alert-warn">输入视频也可能按秒计费。预估和预留金额都不是扣费上限，实际费用以平台结算为准。</span>
    </> : result.mode === 'cached'
      ? <strong>本地缓存或已有任务 · 不发起新的付费生成</strong>
      : <strong className="wb-alert-warn">兼容模式 · 无实时报价，实际费用以平台账单为准。</strong>}
    {result.expiresAt && <span>有效期至 <time dateTime={result.expiresAt}>{new Date(result.expiresAt).toLocaleString()}</time></span>}
    {result.warning && <span className="wb-alert-warn">{result.warning}</span>}
  </div>;
}

export function EditPreflightReview({ jobId, portrait, disabled, prepare, submit, cancel, children }: Props) {
  const [review, setReview] = useState<{ result: EditPreflight; confirmation: EditConfirmation } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const active = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const result = review?.result;
  const expires = result?.expiresAt ? Date.parse(result.expiresAt) : Infinity;
  const expired = '预检已过期，请刷新预检。';

  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (expires === Infinity) return;
    const delay = Math.min(2_147_483_647, Math.max(0, expires - Date.now()));
    const timer = window.setTimeout(() => {
      setReview(null);
      setError(expired);
    }, delay);
    return () => window.clearTimeout(timer);
  }, [expires]);

  const check = async () => {
    if (busy || disabled) return;
    setBusy(true);
    setError('');
    setReview(null);
    const ac = new AbortController();
    abortRef.current?.abort();
    abortRef.current = ac;
    try {
      const confirmation = await prepare();
      if (!active.current || ac.signal.aborted || !confirmation) return;
      const { preflight } = await api.editPreflight(jobId, confirmation, ac.signal);
      if (!active.current || ac.signal.aborted) return;
      if (!preflight?.ticket || !['quoted', 'cached', 'legacy'].includes(preflight.mode)) {
        throw new Error('未收到有效的预检结果，请重试。');
      }
      if (preflight.expiresAt && !(Date.parse(preflight.expiresAt) > Date.now())) throw new Error(expired);
      setReview({ result: preflight, confirmation });
    } catch (e) {
      if (ac.signal.aborted || !active.current) return;
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (abortRef.current === ac) abortRef.current = null;
      if (active.current) setBusy(false);
    }
  };

  return <>
    {result ? <>
      <details><summary>查看提交素材、指令与本地估算</summary>{children}</details>
      <Result result={result} />
    </> : children}
    <span className="wb-muted">
      预检或刷新时会先保存修改。获取实时报价需要上传裁切原片（含原声）、目标图及编辑指令至 MaaS。预检不会启动付费生成。
    </span>
    {error && <div className="wb-alert-warn" role="alert">{error}</div>}
    <div className="wb-row" style={{ justifyContent: 'flex-end' }}>
      <button
        type="button"
        className="wb-btn"
        onClick={() => {
          abortRef.current?.abort();
          abortRef.current = null;
          cancel();
        }}
      >
        返回修改
      </button>
      <button type="button" className="wb-btn" disabled={disabled || busy} onClick={() => void check()}>
        {busy ? '预检中…' : result || error ? '刷新预检' : '同意上传并预检'}
      </button>
      <button type="button" className="wb-btn wb-btn-primary" disabled={disabled || busy || !review}
        onClick={() => {
          if (!review || disabled || busy) return;
          if (Date.now() >= expires) {
            setReview(null);
            setError(expired);
            return;
          }
          submit({ ...review.confirmation, editTicket: review.result.ticket });
        }}>
        {result?.mode === 'cached' ? '使用缓存继续' : portrait ? '确认费用并一键换人' : '确认并开始付费生成'}
      </button>
    </div>
  </>;
}
