import { useEffect, useId, useRef, useState } from 'react';
import {
  MAX_TOPIC_LEN,
  type JobRecord,
  type PopostLinkAuthStatus,
  type PopostLinkParseResult,
  type PopostLinkQuoteResult,
} from '../../../shared/types.ts';
import { api } from '../api.ts';

interface Props {
  jobId: string;
  popostLink?: PopostLinkAuthStatus | null;
  disabled?: boolean;
  onJobUpdated?: (job: JobRecord) => void;
  onBeforeVideoImport?: () => Promise<boolean>;
  onVideoImported?: (job: JobRecord) => void;
  onBusyChange?: (busy: boolean) => void;
  onApplyReferenceText?: (text: string) => void;
  onError: (msg: string) => void;
}

const SOURCE_LABELS: Readonly<Record<PopostLinkAuthStatus['source'], string>> = {
  env: '环境变量 POPOST_API_KEY',
  device: 'popost auth 设备授权',
  credentials: '本地 popost 登录凭据',
  none: '未连接',
};

export function Step1LinkImportBox({
  jobId,
  popostLink,
  disabled = false,
  onJobUpdated,
  onBeforeVideoImport,
  onVideoImported,
  onBusyChange,
  onApplyReferenceText,
  onError,
}: Props) {
  const urlInputId = useId();
  const maxCreditsId = useId();
  const fallbackTextId = useId();

  const [url, setUrl] = useState('');
  const [maxCreditsText, setMaxCreditsText] = useState('');
  const [confirmPaid, setConfirmPaid] = useState(false);
  const [quoting, setQuoting] = useState(false);
  const [parsing, setParsing] = useState(false);
  const [quote, setQuote] = useState<PopostLinkQuoteResult | null>(null);
  const [parseResult, setParseResult] = useState<PopostLinkParseResult | null>(null);
  const [fallbackCopy, setFallbackCopy] = useState('');

  const mountedRef = useRef(true);
  const jobIdRef = useRef(jobId);
  const reqSeqRef = useRef(0);
  const busyReportedRef = useRef(false);
  const onBusyChangeRef = useRef(onBusyChange);
  onBusyChangeRef.current = onBusyChange;
  jobIdRef.current = jobId;

  const setBusyReported = (next: boolean) => {
    if (busyReportedRef.current !== next) {
      busyReportedRef.current = next;
      onBusyChangeRef.current?.(next);
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      reqSeqRef.current += 1;
      setBusyReported(false);
    };
  }, []);

  useEffect(() => {
    reqSeqRef.current += 1;
    setUrl('');
    setMaxCreditsText('');
    setConfirmPaid(false);
    setQuoting(false);
    setParsing(false);
    setQuote(null);
    setParseResult(null);
    setFallbackCopy('');
    setBusyReported(false);
  }, [jobId]);

  const connected = Boolean(popostLink?.connected);
  const cliBuilt = popostLink?.cliBuilt !== false;
  const busy = quoting || parsing;

  const handleQuote = async () => {
    if (disabled || busy || !connected || !cliBuilt) return;
    const startJobId = jobIdRef.current;
    const seq = ++reqSeqRef.current;
    setQuoting(true);
    setBusyReported(true);
    setQuote(null);
    onError('');
    try {
      const res = await api.quotePopostLink();
      if (!mountedRef.current || jobIdRef.current !== startJobId || reqSeqRef.current !== seq) return;
      setQuote(res);
      const price = res.linkParse?.creditsPerLink;
      if (typeof price === 'number' && Number.isFinite(price) && price >= 0 && !maxCreditsText.trim()) {
        setMaxCreditsText(String(Math.ceil(price)));
      }
    } catch (err) {
      if (mountedRef.current && jobIdRef.current === startJobId && reqSeqRef.current === seq) {
        onError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (mountedRef.current && jobIdRef.current === startJobId && reqSeqRef.current === seq) {
        setQuoting(false);
        setBusyReported(false);
      }
    }
  };

  const handleParse = async () => {
    if (disabled || busy || !connected || !cliBuilt) return;
    const trimmedUrl = url.trim();
    if (!trimmedUrl) {
      onError('请先粘贴社媒帖子链接。');
      return;
    }
    const maxCredits = Number(maxCreditsText.trim());
    if (!maxCreditsText.trim() || !Number.isSafeInteger(maxCredits) || maxCredits < 0) {
      onError('请先查询价格并填写有效的非负整数积分上限。');
      return;
    }
    if (!confirmPaid) {
      onError('请勾选确认通过 popost.ai 公开 OpenAPI 发起链接解析。');
      return;
    }
    const startJobId = jobIdRef.current;
    const seq = ++reqSeqRef.current;
    setParsing(true);
    setBusyReported(true);
    setParseResult(null);
    onError('');
    try {
      if (onBeforeVideoImport) {
        const proceed = await onBeforeVideoImport();
        if (!proceed || !mountedRef.current || jobIdRef.current !== startJobId || reqSeqRef.current !== seq) {
          return;
        }
      }
      const res = await api.importLinkToJob(startJobId, {
        url: trimmedUrl,
        confirm: true,
        maxCredits,
      });
      if (!mountedRef.current || jobIdRef.current !== startJobId || reqSeqRef.current !== seq) return;
      setParseResult(res);
      if (res.job) {
        if (res.hasVideo && onVideoImported) {
          onVideoImported(res.job);
        } else {
          onJobUpdated?.(res.job);
        }
      }
    } catch (err) {
      if (mountedRef.current && jobIdRef.current === startJobId && reqSeqRef.current === seq) {
        onError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (mountedRef.current && jobIdRef.current === startJobId && reqSeqRef.current === seq) {
        setParsing(false);
        setBusyReported(false);
      }
    }
  };

  if (!connected) {
    return (
      <section
        aria-label="可选链接解析桥接"
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
          padding: '10px 12px',
          borderRadius: 8,
          border: '1px dashed var(--border)',
          background: 'var(--bg-2)',
        }}
      >
        <div className="wb-row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
          <strong style={{ fontSize: 13 }}>可选：粘贴社媒链接拉取参考素材（当前为纯本地模式）</strong>
          <span className="wb-badge wb-badge-muted">未连接</span>
        </div>
        <span className="wb-muted" style={{ fontSize: 12 }}>
          未检测到可选 POPOST_API_KEY 或 popost auth 登录态。你可以直接将本地视频拖入上方区域，并在下方粘贴参考文案免费开始拆解。
        </span>
        {onApplyReferenceText && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <label className="wb-label" htmlFor={fallbackTextId} style={{ margin: 0, fontSize: 12 }}>
              粘贴参考文案（兜底 · {fallbackCopy.length}/{MAX_TOPIC_LEN}）
            </label>
            <textarea
              id={fallbackTextId}
              name="fallbackReferenceCopy"
              className="wb-input"
              rows={2}
              maxLength={MAX_TOPIC_LEN}
              placeholder="在此粘贴原帖标题、口播稿或卖点文案（≤ 500 字）…"
              value={fallbackCopy}
              disabled={disabled}
              onChange={(e) => setFallbackCopy(e.target.value.slice(0, MAX_TOPIC_LEN))}
            />
            <div className="wb-row" style={{ gap: 8 }}>
              <button
                type="button"
                className="wb-btn wb-btn-sm"
                disabled={disabled || !fallbackCopy.trim()}
                onClick={() => {
                  const text = fallbackCopy.trim().slice(0, MAX_TOPIC_LEN);
                  if (!text) return;
                  onApplyReferenceText(text);
                }}
              >
                填入参考文案到主题
              </button>
            </div>
          </div>
        )}
        <details className="wb-tech-details">
          <summary>如何可选启用社媒链接解析</summary>
          <span className="wb-muted" style={{ fontSize: 12 }}>
            在本机运行 <code>popost auth login</code> 或设置环境变量 <code>POPOST_API_KEY</code> 后刷新页面，即可通过 popost.ai 公开 OpenAPI 拉取参考视频与文案；密钥仅在本机 CLI 读取，不会返回给界面或写入任务记录。
          </span>
        </details>
      </section>
    );
  }

  return (
    <section
      aria-label="可选链接解析桥接"
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        padding: '10px 12px',
        borderRadius: 8,
        border: '1px solid var(--border)',
        background: 'var(--bg-2)',
      }}
    >
      <div className="wb-row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
        <strong style={{ fontSize: 13 }}>可选：粘贴社媒链接拉取参考素材</strong>
        <span className="wb-badge wb-badge-ok">
          已连接 · {SOURCE_LABELS[popostLink?.source ?? 'none']}
        </span>
      </div>
      <span className="wb-muted" style={{ fontSize: 12 }}>
        将通过本机 Popost CLI 调用 <strong>{popostLink?.baseOrigin || 'https://popost.ai'}</strong> 公开 OpenAPI 解析链接并下载参考素材（密钥不会暴露在界面、日志或任务文件中）；仅在解析返回视频时才会替换现有原视频。
      </span>
      {!cliBuilt && (
        <div className="wb-alert-warn" role="status">
          检测到已连接账号，但本地 Popost CLI 尚未构建，请先在仓库根目录运行 <code>npm run build:skill</code>。
        </div>
      )}
      <div className="wb-row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
        <label className="wb-label" htmlFor={urlInputId} style={{ margin: 0 }}>
          帖子链接
        </label>
        <input
          id={urlInputId}
          name="socialLinkUrl"
          type="url"
          className="wb-input"
          style={{ flex: '1 1 260px', minWidth: 200 }}
          placeholder="粘贴公开社媒视频帖子链接（https://...）"
          value={url}
          disabled={disabled || busy || !cliBuilt}
          onChange={(e) => setUrl(e.target.value)}
        />
        <button
          type="button"
          className="wb-btn wb-btn-sm"
          disabled={disabled || busy || !cliBuilt}
          onClick={() => void handleQuote()}
        >
          {quoting ? '询价中…' : '查询解析价格'}
        </button>
      </div>
      {quote && quote.ok && (
        <div className="wb-muted" role="status" style={{ fontSize: 12 }}>
          当前解析参考上限：<strong>{String(quote.linkParse?.creditsPerLink ?? '见账单')}</strong> 积分
          {quote.linkParse?.balance !== undefined && quote.linkParse?.balance !== null
            ? ` · 当前余额：${String(quote.linkParse.balance)}`
            : ''}
          （询价免费、未建任务）
        </div>
      )}
      <div className="wb-row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
        <label className="wb-label" htmlFor={maxCreditsId} style={{ margin: 0, fontSize: 12 }}>
          授权积分上限
        </label>
        <input
          id={maxCreditsId}
          name="socialLinkMaxCredits"
          type="number"
          min={0}
          step={1}
          className="wb-input wb-trim-num"
          style={{ width: 92 }}
          placeholder="整数"
          value={maxCreditsText}
          disabled={disabled || busy || !cliBuilt}
          onChange={(e) => setMaxCreditsText(e.target.value)}
        />
        <label className="wb-row" style={{ gap: 6, fontSize: 12, cursor: 'pointer' }}>
          <input
            type="checkbox"
            checked={confirmPaid}
            disabled={disabled || busy || !cliBuilt}
            onChange={(e) => setConfirmPaid(e.target.checked)}
          />
          <span>确认走 popost.ai 公开 OpenAPI 解析</span>
        </label>
        <button
          type="button"
          className="wb-btn wb-btn-primary wb-btn-sm"
          disabled={disabled || busy || !cliBuilt || !url.trim() || !confirmPaid}
          onClick={() => void handleParse()}
        >
          {parsing ? '解析导入中…' : '解析并导入参考素材'}
        </button>
      </div>
      {parseResult && parseResult.hasVideo && (
        <div className="wb-badge wb-badge-ok" role="status" style={{ alignSelf: 'flex-start' }}>
          已导入 {parseResult.platform} 原视频
          {parseResult.durationSec !== null ? `（${parseResult.durationSec.toFixed(1)}s）` : ''}
          {parseResult.chargedCredits !== undefined && parseResult.chargedCredits !== null
            ? ` · 净扣 ${parseResult.chargedCredits} 积分`
            : ''}
        </div>
      )}
      {parseResult && !parseResult.hasVideo && (
        <div className="wb-alert-warn" role="status" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <span>未改动当前已有视频与产物。{parseResult.warning || '该链接未返回视频文件，请拖入本地视频继续。'}</span>
          {parseResult.suggestedTopic && onApplyReferenceText && (
            <button
              type="button"
              className="wb-btn wb-btn-sm"
              style={{ alignSelf: 'flex-start' }}
              disabled={disabled}
              onClick={() => onApplyReferenceText(parseResult.suggestedTopic!.slice(0, MAX_TOPIC_LEN))}
            >
              应用已解析文案到主题
            </button>
          )}
        </div>
      )}
    </section>
  );
}
