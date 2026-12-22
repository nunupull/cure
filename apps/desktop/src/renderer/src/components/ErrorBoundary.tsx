import { Component, type ErrorInfo, type ReactNode } from 'react';

interface Props {
  children: ReactNode;
  scope?: string;
}

interface State {
  hasError: boolean;
  errorMessage: string;
  diagnosticText: string;
  copied: boolean;
}

function redactDiagnostic(text: string): string {
  return text
    .replace(/\b(?:sk-proj-|sk-svcacct-|sk-ant-|sk-)[A-Za-z0-9_-]{12,}\b/g, '[REDACTED_KEY]')
    .replace(/\b(?:gsk_[A-Za-z0-9]{12,}|AIza[0-9A-Za-z_-]{20,}|ghp_[A-Za-z0-9]{20,})\b/g, '[REDACTED_KEY]')
    .replace(/Bearer\s+[A-Za-z0-9._-]{12,}/gi, 'Bearer [REDACTED]')
    .replace(/[A-Za-z]:[\\/]Users[\\/][^\\/\s"':]+/gi, '<USER_HOME>')
    .replace(/\/Users\/[^/\s"':]+/g, '<USER_HOME>');
}

export class ErrorBoundary extends Component<Props, State> {
  override state: State = {
    hasError: false,
    errorMessage: '',
    diagnosticText: '',
    copied: false
  };

  static getDerivedStateFromError(error: Error): Partial<State> {
    return {
      hasError: true,
      errorMessage: error?.message || '发生未预期的界面渲染异常'
    };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    const raw = [
      `Scope: ${this.props.scope ?? 'Cure'}`,
      `Time: ${new Date().toISOString()}`,
      `Error: ${error?.name ?? 'Error'}: ${error?.message ?? String(error)}`,
      error?.stack ? `Stack:\n${error.stack}` : '',
      info?.componentStack ? `ComponentStack:${info.componentStack}` : ''
    ]
      .filter(Boolean)
      .join('\n');
    this.setState({ diagnosticText: redactDiagnostic(raw) });
  }

  private handleReload = (): void => {
    this.setState({ hasError: false, errorMessage: '', diagnosticText: '', copied: false });
  };

  private handleCopy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(this.state.diagnosticText || this.state.errorMessage);
      this.setState({ copied: true });
    } catch {
      // Clipboard may be unavailable
    }
  };

  override render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    return (
      <div className="flex min-h-screen items-center justify-center bg-paper p-6 text-ink">
        <div className="w-full max-w-lg rounded-lg border border-[var(--hairline-strong)] bg-[var(--surface-elevated,var(--paper))] p-6 shadow-sm">
          <h2 className="text-base font-semibold text-ink">界面渲染出现异常</h2>
          <p className="mt-2 break-words text-sm text-ink-muted">
            本地数据库与文稿内容未受影响。你可以尝试恢复当前视图，或复制脱敏后的诊断信息用于排查。
          </p>
          <pre className="mt-3 max-h-40 overflow-auto rounded border border-[var(--hairline)] bg-paper p-2.5 font-mono text-xs text-ink-muted">
            {redactDiagnostic(this.state.errorMessage)}
          </pre>
          <div className="mt-4 flex flex-wrap gap-2">
            <button
              type="button"
              onClick={this.handleReload}
              className="rounded border border-[var(--hairline-strong)] px-3 py-1.5 text-sm text-ink hover:bg-black/5"
            >
              重新加载视图
            </button>
            <button
              type="button"
              onClick={() => void this.handleCopy()}
              className="rounded border border-[var(--hairline-strong)] px-3 py-1.5 text-sm text-ink hover:bg-black/5"
            >
              {this.state.copied ? '已复制脱敏诊断信息' : '复制脱敏诊断信息'}
            </button>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="rounded border border-[var(--hairline-strong)] px-3 py-1.5 text-sm text-ink-muted hover:text-ink"
            >
              刷新整个窗口
            </button>
          </div>
        </div>
      </div>
    );
  }
}
