/**
 * Non-destructive crash-recovery boundary for Cure Mobile (`v1.0.0` GA).
 * Prevents a blank WebView on unexpected render exceptions while leaving IndexedDB vault data untouched.
 */

import { Component, type ErrorInfo, type ReactNode } from 'react';
import { CureLogo } from './CureLogo';

interface MobileErrorBoundaryProps {
  children: ReactNode;
}

interface MobileErrorBoundaryState {
  hasError: boolean;
  message: string;
}

export class MobileErrorBoundary extends Component<
  MobileErrorBoundaryProps,
  MobileErrorBoundaryState
> {
  state: MobileErrorBoundaryState = {
    hasError: false,
    message: ''
  };

  static getDerivedStateFromError(err: unknown): MobileErrorBoundaryState {
    return {
      hasError: true,
      message: err instanceof Error ? err.message : '界面渲染异常'
    };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[Cure Mobile ErrorBoundary]', error, info.componentStack);
  }

  private handleReload = (): void => {
    this.setState({ hasError: false, message: '' });
    if (typeof window !== 'undefined') {
      window.location.reload();
    }
  };

  render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    return (
      <div
        role="alert"
        style={{ backgroundColor: 'var(--surface-canvas)' }}
        className="cure-safe-top cure-safe-bottom flex min-h-full w-full flex-col items-center justify-center px-6 py-10 text-center"
      >
        <div
          style={{ backgroundColor: 'var(--surface-paper)' }}
          className="cure-paper-card w-full max-w-[380px] space-y-4 rounded-[16px] p-5"
        >
          <div className="flex items-center justify-center gap-2">
            <CureLogo size={22} />
            <span className="text-[16px] font-semibold text-ink">
              界面已进入安全恢复
            </span>
          </div>

          <p className="text-[13.5px] leading-relaxed text-ink-secondary">
            本地文库与离线附件均完好保存在设备中，重新加载即可继续书写。
          </p>

          {this.state.message && (
            <div className="truncate rounded-[8px] bg-sunken px-3 py-2 font-mono text-[12px] text-ink-muted">
              {this.state.message}
            </div>
          )}

          <button
            type="button"
            onClick={this.handleReload}
            className="inline-flex min-h-[44px] w-full items-center justify-center rounded-[10px] bg-[var(--accent-seal)] px-4 text-[14px] font-semibold text-[var(--ink-on-seal)] active:scale-[0.99]"
          >
            重新加载界面
          </button>
        </div>
      </div>
    );
  }
}
