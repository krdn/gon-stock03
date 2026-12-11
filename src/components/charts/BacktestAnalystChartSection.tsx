import { Suspense, lazy } from 'react';
import type { BuildDemoBacktestAnalystChartInput } from '../../../shared/analyst-chart/backtest-builder';
import type { Experiment } from '../../../shared/backtest';
import type { BacktestAnalystChartProps } from './BacktestAnalystChartBody';
import { ChartErrorBoundary } from './ChartErrorBoundary';

const LazyBacktestAnalystChartBody = lazy(() => import('./BacktestAnalystChartBody'));

function resolveResetKey(
  experiment?: Experiment,
  demo?: BuildDemoBacktestAnalystChartInput,
): string {
  if (experiment) return experiment.id;
  if (demo) return `demo-${demo.code}-${demo.result.trades.length}-${demo.result.finalEquity}`;
  return 'backtest-chart-empty';
}

function resolveSymbolLabel(
  experiment?: Experiment,
  demo?: BuildDemoBacktestAnalystChartInput,
): string {
  if (experiment) {
    return experiment.snapshot.engineVersion === 'daily-portfolio-next-open-v3'
      ? '다종목 자산배분 백테스트'
      : experiment.snapshot.input.code;
  }
  if (demo) return `${demo.code} 합성 백테스트`;
  return '백테스트';
}

/**
 * `/backtest` 결과 영역의 애널리스트 차트 동적 청크 래퍼.
 * - `React.lazy`로 `lightweight-charts` 및 백테스트 차트 빌더를 비동기 청크로 격리한다.
 * - 독립 `ChartErrorBoundary`로 감싸 차트 예외 시에도 기존 자산 곡선·거래 표·재현 검증을 보호한다.
 */
export function BacktestAnalystChartSection(props: BacktestAnalystChartProps) {
  if (!props.experiment && !props.demo) return null;

  return (
    <section
      className="ac-section-card bt-analyst-chart-section"
      aria-label="백테스트 애널리스트 차트"
      data-testid="backtest-analyst-chart-section"
    >
      <ChartErrorBoundary
        resetKey={resolveResetKey(props.experiment, props.demo)}
        symbolLabel={resolveSymbolLabel(props.experiment, props.demo)}
      >
        <Suspense
          fallback={
            <div className="ac-loading-box" role="status">
              백테스트 애널리스트 차트를 불러오는 중…
            </div>
          }
        >
          <LazyBacktestAnalystChartBody {...props} />
        </Suspense>
      </ChartErrorBoundary>
    </section>
  );
}
