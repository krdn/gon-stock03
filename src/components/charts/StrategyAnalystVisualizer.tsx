import { Suspense, lazy } from 'react';
import { ChartErrorBoundary } from './ChartErrorBoundary';
import type { StrategyAnalystVisualizerProps } from './StrategyAnalystVisualizerBody';

const LazyStrategyAnalystVisualizerBody = lazy(
  () => import('./StrategyAnalystVisualizerBody'),
);

export type { StrategyAnalystVisualizerProps };

/**
 * `/strategies` 공용 애널리스트 전략 시각화 래퍼.
 * - `React.lazy`로 `lightweight-charts` 및 시뮬레이션 엔진을 비동기 청크로 격리해
 *   비차트 엔트리(`index-*.js`) 크기 증가를 0에 가깝게 유지한다.
 * - 독립 `ChartErrorBoundary`로 감싸 차트 오류가 상위 편집 폼·카드·탭을 깨뜨리지 않는다.
 */
export function StrategyAnalystVisualizer(props: StrategyAnalystVisualizerProps) {
  return (
    <ChartErrorBoundary
      resetKey={`${props.signal.kind}-${props.preferredCode ?? ''}`}
      symbolLabel={props.preferredCode ?? props.signal.kind}
    >
      <Suspense
        fallback={
          <div
            className="ac-loading-box"
            role="status"
            data-testid={props.dataTestId ?? 'strategy-analyst-visualizer'}
          >
            전략 원리 도해 차트를 불러오는 중…
          </div>
        }
      >
        <LazyStrategyAnalystVisualizerBody {...props} />
      </Suspense>
    </ChartErrorBoundary>
  );
}
