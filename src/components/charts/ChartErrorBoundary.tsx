import { Component, type ErrorInfo, type ReactNode } from 'react';
import { AlertTriangle, RotateCcw } from 'lucide-react';

interface ChartErrorBoundaryProps {
  /** 종목 전환 등 상태 변경 시 오류 상태를 자동 초기화하는 키. */
  resetKey?: string | null;
  /** 오류 카드에 표시할 종목 라벨. */
  symbolLabel?: string;
  children: ReactNode;
}

interface ChartErrorBoundaryState {
  hasError: boolean;
  errorMessage: string | null;
}

/**
 * `/paper` 관제판의 애널리스트 차트 영역을 독립 격리하는 오류 경계(`ErrorBoundary`).
 * - 차트 라이브러리나 캔버스 예외가 발생해도 상위 `PaperAutopilotCockpit` 가동·해제·정책 폼은 영향을 받지 않는다.
 */
export class ChartErrorBoundary extends Component<
  ChartErrorBoundaryProps,
  ChartErrorBoundaryState
> {
  override state: ChartErrorBoundaryState = {
    hasError: false,
    errorMessage: null,
  };

  static getDerivedStateFromError(error: Error): ChartErrorBoundaryState {
    return {
      hasError: true,
      errorMessage: error.message || '차트 렌더링 중 예기치 않은 오류가 발생했습니다.',
    };
  }

  override componentDidUpdate(prevProps: Readonly<ChartErrorBoundaryProps>): void {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false, errorMessage: null });
    }
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // 상위 관제판·콘솔 오염 없이 폴백 UI로만 격리
  }

  private handleReset = (): void => {
    this.setState({ hasError: false, errorMessage: null });
  };

  override render(): ReactNode {
    if (this.state.hasError) {
      return (
        <div
          className="ac-error-boundary"
          role="alert"
          data-testid="analyst-chart-error-boundary"
        >
          <div className="ac-error-boundary-head">
            <AlertTriangle size={16} aria-hidden="true" />
            <strong>
              {this.props.symbolLabel
                ? `${this.props.symbolLabel} 차트 패널 일시 오류`
                : '애널리스트 차트 패널 일시 오류'}
            </strong>
          </div>
          <p className="ac-error-boundary-desc">
            차트 렌더링 영역만 격리되었습니다. 자율 모의매매 가동·즉시 해제 및 수동 주문 기능은 정상 동작합니다.
            {this.state.errorMessage ? ` (${this.state.errorMessage})` : ''}
          </p>
          <button
            type="button"
            className="button secondary small-button ac-retry-btn"
            onClick={this.handleReset}
          >
            <RotateCcw size={14} aria-hidden="true" />
            차트 다시 표시
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}
