import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { EditPreflight } from '../../../shared/types.ts';
import { api, type EditConfirmation, type TicketedEdit } from '../api.ts';

interface Props {
  jobId: string;
  portrait: boolean;
  disabled: boolean;
  topNotices?: ReactNode;
  onBusyChange?: (busy: boolean) => void;
  prepare: () => Promise<EditConfirmation | null>;
  submit: (confirmation: TicketedEdit) => void;
  cancel: () => void;
  children: ReactNode;
}

export function formatQuoteAmount(raw: string | undefined, currency: string): string {
  if (!raw) return '未提供';
  const trimmed = raw.trim();
  if (!trimmed) return '未提供';
  const cur = currency.trim();
  const m = /^(\d+)(?:\.(\d+))?$/.exec(trimmed);
  if (!m) return [cur, trimmed].filter(Boolean).join(' ');
  const intPart = m[1]!;
  const fracRaw = m[2] ?? '';
  const fracTrimmed = fracRaw.replace(/0+$/, '');
  const frac = fracTrimmed.length >= 2 ? fracTrimmed : fracTrimmed.padEnd(2, '0');
  return [cur, `${intPart}.${frac}`].filter(Boolean).join(' ');
}

function Result({ result }: { result: EditPreflight }) {
  const currency = result.currency || '币种未知';
  const strategyLabel =
    result.strategy === 'hybrid_windows'
      ? '混合多窗口编排'
      : result.strategy === 'layered_mux'
        ? '独立分层并行合成'
        : result.strategy === 'joint_single_call'
          ? '单次多图联合编辑（1 份费用）'
          : null;
  const breakdownHeading = result.strategy === 'hybrid_windows'
    ? `分段费用明细（共 ${result.layers?.length ?? 0} 项）`
    : `分层费用明细（共 ${result.layers?.length ?? 0} 层）`;
  const quotedHeading = result.layers && result.layers.length > 1
    ? result.strategy === 'hybrid_windows'
      ? 'MaaS 混合汇总报价'
      : 'MaaS 分层汇总报价'
    : 'MaaS 实时报价';
  return <div className="wb-field" role="status" style={{ overflowWrap: 'anywhere' }}>
    {strategyLabel && (
      <div className="wb-row" style={{ justifyContent: 'space-between' }}>
        <span className="wb-label">执行策略</span>
        <span className="wb-badge wb-badge-accent">{strategyLabel}</span>
      </div>
    )}
    {result.layers && result.layers.length > 1 && (
      <div className="wb-field" style={{ gap: 6, padding: '8px 10px', borderRadius: 8, background: 'rgba(255,255,255,0.03)' }}>
        <strong style={{ fontSize: 12 }}>{breakdownHeading}</strong>
        {result.layers.map((layer) => (
          <div key={layer.layerId} className="wb-row wb-price-num" style={{ justifyContent: 'space-between', fontSize: 12 }}>
            <span>{layer.label}</span>
            <span>
              {layer.mode === 'cached'
                ? result.strategy === 'hybrid_windows' ? '缓存 / 零费 · 免费' : '复用缓存 · 免费'
                : layer.mode === 'quoted'
                  ? `预估 ${formatQuoteAmount(layer.estimated, layer.currency || currency)} / 预留 ${formatQuoteAmount(layer.reserve, layer.currency || currency)}`
                  : '兼容模式（按账单）'}
            </span>
          </div>
        ))}
      </div>
    )}
    {result.mode === 'quoted' ? <>
      <strong>{quotedHeading}</strong>
      <div className="wb-row wb-price-num" style={{ justifyContent: 'space-between' }}>
        <span className="wb-label">预估费用</span>
        <strong>{result.estimated ? formatQuoteAmount(result.estimated, currency) : '未提供'}</strong>
      </div>
      <div className="wb-row wb-price-num" style={{ justifyContent: 'space-between' }}>
        <span className="wb-label">预留金额</span>
        <strong>{result.reserve ? formatQuoteAmount(result.reserve, currency) : '未提供'}</strong>
      </div>
      <span className="wb-alert-warn">输入视频也可能按秒计费。预估和预留金额都不是扣费上限，实际费用以平台结算为准。</span>
    </> : result.mode === 'cached'
      ? <strong>本地缓存或已有任务 · {result.narrationModel ? '仅复用视频' : '不发起新的付费生成'}</strong>
      : <strong className="wb-alert-warn">兼容模式 · 无实时报价，实际费用以平台账单为准。</strong>}
    {result.narrationModel && (
      <strong className="wb-alert-warn">
        {result.lipSyncRoute === 'audio_driven_edit'
          ? `已绑定前置目标配音驱动口型（${result.narrationModel}），生成后保留口型音轨；视频预检不含配音费用，未命中缓存时会单独计费。`
          : `视频预检不含配音。将使用 ${result.narrationModel} 合成旁白，配音未命中缓存时会单独计费。仅叠加声音，不驱动口型。`}
      </strong>
    )}
    {result.expiresAt && <span className="wb-price-num wb-label">有效期至 <time dateTime={result.expiresAt}>{new Date(result.expiresAt).toLocaleString()}</time></span>}
    {typeof result.supportsReferenceAudios === 'boolean' && (
      <div className={result.supportsReferenceAudios ? 'wb-muted' : 'wb-alert-warn'} style={{ fontSize: 12 }}>
        <div>
          {result.supportsReferenceAudios
            ? result.lipSyncRoute === 'audio_driven_edit' && result.dubAudioReady
              ? '口型能力：已启用目标配音真音驱口型。'
              : '口型能力：当前模型支持音驱口型。'
            : '口型能力：当前模型不支持音驱口型；若原片含正面口播且需换声，请留意口型可能不贴合。'}
        </div>
        <details className="wb-tech-details">
          <summary>技术详情</summary>
          <code>
            能力位：reference_audios={String(result.supportsReferenceAudios)}
            {result.lipSyncRoute ? ` · route=${result.lipSyncRoute}` : ''}
            {typeof result.dubAudioReady === 'boolean' ? ` · dubReady=${String(result.dubAudioReady)}` : ''}
            {result.strategy ? ` · strategy=${result.strategy}` : ''}
          </code>
        </details>
      </div>
    )}
    {result.warning && <span className="wb-alert-warn">{result.warning}</span>}
  </div>;
}

export function EditPreflightReview({ jobId, portrait, disabled, topNotices, onBusyChange, prepare, submit, cancel, children }: Props) {
  const [review, setReview] = useState<{ result: EditPreflight; confirmation: EditConfirmation } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const active = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const onBusyChangeRef = useRef(onBusyChange);
  onBusyChangeRef.current = onBusyChange;
  const result = review?.result;
  const expires = result?.expiresAt ? Date.parse(result.expiresAt) : Infinity;
  const expired = '预检已过期，请刷新预检。';

  useEffect(() => {
    onBusyChangeRef.current?.(busy);
  }, [busy]);

  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      abortRef.current?.abort();
      abortRef.current = null;
      onBusyChangeRef.current?.(false);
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
    <div className="wb-modal-body">
      {topNotices}
      {result ? <>
        <details className="wb-modal-details"><summary>查看提交素材、指令与本地估算</summary>{children}</details>
        <Result result={result} />
      </> : children}
    </div>
    <div className="wb-modal-foot">
      <div className="wb-muted" style={{ fontSize: 12 }}>
        <div>预检或刷新时会先保存修改。获取实时报价需要上传裁切原片（含原声）、目标图及编辑指令至已配置的模型服务，预检不会启动付费生成。</div>
        <details className="wb-tech-details">
          <summary>技术详情</summary>
          <span>上传目标为右上角配置的 MaaS 服务地址，仅用于报价预检与授权生成。</span>
        </details>
      </div>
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
          {result?.narrationModel ? '确认视频和配音费用并继续' : result?.mode === 'cached' ? '使用缓存继续' : portrait ? '确认费用并一键换人' : '确认并开始付费生成'}
        </button>
      </div>
    </div>
  </>;
}
