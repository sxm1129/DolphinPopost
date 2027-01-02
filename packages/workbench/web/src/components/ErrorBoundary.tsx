import { Component, type ErrorInfo, type ReactNode } from 'react';

export interface ErrorBoundaryProps {
  children: ReactNode;
  title?: string;
  resetKey?: string | number | null;
  onResetHome?: () => void;
  onRetry?: () => void;
}

interface ErrorBoundaryState {
  hasError: boolean;
  error: Error | null;
  copyStatus: 'idle' | 'copied' | 'failed';
}

function buildErrorSummary(
  title: string,
  error: Error | null,
  resetKey: string | number | null | undefined,
  componentStack: string,
): string {
  const lines = [
    '[Popost Workbench UI Error]',
    `Title: ${title}`,
    `Error: ${error?.name || 'Error'}: ${error?.message || '未知渲染错误'}`,
  ];
  if (resetKey !== undefined && resetKey !== null && String(resetKey).trim() !== '') {
    lines.push(`Context: ${String(resetKey)}`);
  }
  if (error?.stack) {
    lines.push(`Stack:\n${error.stack.split('\n').slice(0, 8).join('\n')}`);
  }
  if (componentStack.trim()) {
    lines.push(`ComponentStack:\n${componentStack.trim().split('\n').slice(0, 8).join('\n')}`);
  }
  return lines.join('\n');
}

async function copyTextSafely(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fallback below when Clipboard API is denied or unavailable.
    }
  }
  if (typeof document === 'undefined' || !document.body) return false;
  let textarea: HTMLTextAreaElement | null = null;
  try {
    textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.left = '-9999px';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    if (typeof document.execCommand !== 'function') return false;
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    textarea?.remove();
  }
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = {
    hasError: false,
    error: null,
    copyStatus: 'idle',
  };

  private componentStack = '';
  private mounted = true;
  private copyTimer: number | null = null;

  static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryState> {
    return {
      hasError: true,
      error,
      copyStatus: 'idle',
    };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    this.componentStack = info.componentStack ?? '';
    console.error('[ErrorBoundary]', error, this.componentStack);
  }

  componentDidMount(): void {
    this.mounted = true;
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.clearErrorState();
    }
  }

  componentWillUnmount(): void {
    this.mounted = false;
    if (this.copyTimer !== null) {
      window.clearTimeout(this.copyTimer);
      this.copyTimer = null;
    }
  }

  private clearErrorState(): void {
    if (this.copyTimer !== null) {
      window.clearTimeout(this.copyTimer);
      this.copyTimer = null;
    }
    this.componentStack = '';
    this.setState({
      hasError: false,
      error: null,
      copyStatus: 'idle',
    });
  }

  private handleRetry = (): void => {
    this.clearErrorState();
    this.props.onRetry?.();
  };

  private handleResetHome = (): void => {
    this.clearErrorState();
    this.props.onResetHome?.();
  };

  private handleCopySummary = async (): Promise<void> => {
    const title = this.props.title ?? '页面渲染异常';
    const summary = buildErrorSummary(title, this.state.error, this.props.resetKey, this.componentStack);
    const ok = await copyTextSafely(summary);
    if (!this.mounted || !this.state.hasError) return;
    if (this.copyTimer !== null) {
      window.clearTimeout(this.copyTimer);
    }
    this.setState({ copyStatus: ok ? 'copied' : 'failed' });
    this.copyTimer = window.setTimeout(() => {
      this.copyTimer = null;
      if (this.mounted && this.state.hasError) {
        this.setState({ copyStatus: 'idle' });
      }
    }, 2500);
  };

  render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    const title = this.props.title ?? '页面渲染异常';
    const summary = buildErrorSummary(title, this.state.error, this.props.resetKey, this.componentStack);

    return (
      <section className="wb-card" role="alert" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div className="wb-card-title">
          <span>{title}</span>
          <span className="wb-badge wb-badge-err">渲染中断</span>
        </div>
        <div className="wb-alert-err" style={{ margin: 0 }}>
          界面渲染时遇到意外错误，当前视图已安全暂停。您可以先重试恢复，或返回首页重新选择任务。
          {this.state.error?.message ? `（${this.state.error.message}）` : ''}
        </div>
        <div className="wb-row" style={{ gap: 8, flexWrap: 'wrap' }}>
          <button type="button" className="wb-btn wb-btn-primary wb-btn-sm" onClick={this.handleRetry}>
            重试
          </button>
          {this.props.onResetHome && (
            <button type="button" className="wb-btn wb-btn-sm" onClick={this.handleResetHome}>
              返回首页
            </button>
          )}
          <button type="button" className="wb-btn wb-btn-sm" onClick={() => void this.handleCopySummary()}>
            {this.state.copyStatus === 'copied'
              ? '已复制错误摘要'
              : this.state.copyStatus === 'failed'
                ? '复制失败，请手动复制'
                : '复制错误摘要'}
          </button>
        </div>
        <details>
          <summary className="wb-muted" style={{ cursor: 'pointer', fontSize: 12 }}>
            查看错误摘要详情
          </summary>
          <pre
            style={{
              marginTop: 8,
              padding: 10,
              borderRadius: 6,
              overflowX: 'auto',
              fontSize: 11,
              lineHeight: 1.5,
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
              fontFamily: 'var(--font-mono)',
            }}
          >
            {summary}
          </pre>
        </details>
      </section>
    );
  }
}
