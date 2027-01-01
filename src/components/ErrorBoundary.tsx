import { Component, type ErrorInfo, type ReactNode } from "react";
import { AlertTriangle, RotateCcw } from "lucide-react";

interface ErrorBoundaryProps {
  resetKey?: string | null;
  title?: string;
  description?: string;
  fallback?: ReactNode;
  children: ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

/**
 * Isolates rendering failures inside the main session/document pane so a single
 * malformed note can never freeze or unmount the left navigation sidebar.
 */
export class ErrorBoundary extends Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = {
    hasError: false,
    message: "",
  };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return {
      hasError: true,
      message: error?.message || "Lỗi hiển thị nội dung không xác định.",
    };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("[ErrorBoundary]", error, info.componentStack);
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps) {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false, message: "" });
    }
  }

  render() {
    if (!this.state.hasError) {
      return this.props.children;
    }

    if (this.props.fallback) {
      return this.props.fallback;
    }

    return (
      <div className="h-full flex items-center justify-center p-6">
        <div
          role="alert"
          className="glass-panel rounded-2xl max-w-lg w-full px-6 py-6 space-y-3"
        >
          <div className="flex items-start gap-3">
            <AlertTriangle
              className="w-5 h-5 shrink-0 mt-0.5 text-[var(--accent-record)]"
              strokeWidth={2}
            />
            <div className="space-y-1 min-w-0 flex-1">
              <h2 className="text-[15px] font-semibold text-[var(--ink-primary)]">
                {this.props.title ?? "Không thể hiển thị nội dung phiên này"}
              </h2>
              <p className="text-[12.5px] text-[var(--ink-secondary)] leading-relaxed break-words">
                {this.props.description ??
                  "Nội dung Markdown hoặc công thức toán học trong phiên này bị lỗi định dạng. Thanh bên trái vẫn hoạt động bình thường — bạn có thể chuyển sang phiên khác hoặc thử tải lại."}
              </p>
              {this.state.message ? (
                <p className="font-mono-data text-[11.5px] text-[var(--accent-record)] bg-[var(--accent-record-tint)] border border-[var(--accent-record-border)] rounded-lg px-2.5 py-1.5 break-words mt-2">
                  {this.state.message}
                </p>
              ) : null}
            </div>
          </div>

          <div className="flex items-center justify-end pt-1">
            <button
              type="button"
              onClick={() => this.setState({ hasError: false, message: "" })}
              className="h-8.5 px-3.5 rounded-xl text-[12.5px] font-semibold text-white btn-periwinkle inline-flex items-center gap-1.5"
            >
              <RotateCcw className="w-3.5 h-3.5" strokeWidth={2} />
              Thử hiển thị lại
            </button>
          </div>
        </div>
      </div>
    );
  }
}
