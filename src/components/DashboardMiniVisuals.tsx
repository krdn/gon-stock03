import type {
  AccountAllocationBarModel,
  PerformanceMiniCurveModel,
  WatchlistSparklineModel,
} from '../pages/dashboard-visual-helpers';
import './dashboard-mini-visuals.css';

/**
 * KIS/DEMO 계좌 요약 카드용 경량 자산 구성 비중 미니 바.
 * - 장식용 막대 트랙에는 `aria-hidden="true"`를 부여하고, 텍스트 범례로 정확한 비중(%)을 제공한다.
 */
export function AccountAllocationMiniBar({
  model,
  testId,
}: {
  model: AccountAllocationBarModel;
  testId?: string;
}) {
  const ariaLabel = model.env === 'kis' ? 'KIS 자산 구성 비중' : 'DEMO 자산 구성 비중';

  if (!model.available) {
    return (
      <div
        className={`dash-alloc-mini is-empty is-${model.env}`}
        role="group"
        aria-label={ariaLabel}
        data-testid={testId}
      >
        <span className="dash-alloc-title">자산 구성</span>
        <span className="dash-alloc-empty-text">{model.emptyMessage}</span>
      </div>
    );
  }

  return (
    <div
      className={`dash-alloc-mini is-${model.env}`}
      role="group"
      aria-label={ariaLabel}
      data-testid={testId}
    >
      <div className="dash-alloc-head">
        <span className="dash-alloc-title">자산 구성</span>
        <div className="dash-alloc-legend">
          {model.segments.map(seg => (
            <span key={seg.key} className="dash-alloc-legend-item">
              <span className={`dash-alloc-dot is-${seg.key}`} aria-hidden="true" />
              <span>{seg.label}</span>
              <strong className="number">{seg.pctText}</strong>
            </span>
          ))}
        </div>
      </div>
      <div className="dash-alloc-track" aria-hidden="true">
        {model.segments.map(seg => (
          <span
            key={seg.key}
            className={`dash-alloc-seg is-${seg.key}`}
            style={{ width: `${seg.pct}%` }}
            data-seg={seg.key}
          />
        ))}
      </div>
    </div>
  );
}

/**
 * KIS 관측 누적 성과 요약용 경량 2D 누적 수익·고점 대비 드로다운(MDD) 미니 SVG 곡선.
 * - 관측 시계열이 2개 이상(`curve.renderable === true`)일 때만 SVG를 렌더링한다.
 */
export function PerformanceMiniCurveSvg({
  curve,
  testId,
}: {
  curve: PerformanceMiniCurveModel;
  testId?: string;
}) {
  if (!curve.renderable || !curve.lastPoint) return null;

  const strokeColor = curve.latestTone === 'up'
    ? '#b23b44'
    : curve.latestTone === 'down'
      ? '#2f62ad'
      : '#087d72';
  const fillColor = curve.latestTone === 'up'
    ? 'rgba(178, 59, 68, 0.12)'
    : curve.latestTone === 'down'
      ? 'rgba(47, 98, 173, 0.12)'
      : 'rgba(8, 125, 114, 0.12)';
  const periodText = curve.startDay && curve.endDay
    ? `${curve.startDay.slice(5)}~${curve.endDay.slice(5)}`
    : '';

  return (
    <div className="dash-perf-curve-wrap" data-testid={testId}>
      <svg
        className="dash-perf-curve-svg"
        viewBox={`0 0 ${curve.width} ${curve.height}`}
        preserveAspectRatio="xMidYMid meet"
        aria-hidden="true"
        focusable="false"
      >
        {curve.zeroLineY !== null && (
          <line
            x1={5}
            x2={curve.width - 5}
            y1={curve.zeroLineY}
            y2={curve.zeroLineY}
            stroke="#cfd9df"
            strokeWidth="1"
            strokeDasharray="3 3"
          />
        )}
        <path d={curve.returnAreaPath} fill={fillColor} />
        <polyline
          points={curve.returnPolyline}
          fill="none"
          stroke={strokeColor}
          strokeWidth="1.9"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <circle
          cx={curve.lastPoint.x}
          cy={curve.lastPoint.returnY}
          r="3.2"
          fill={strokeColor}
        />
        <line
          x1={5}
          x2={curve.width - 5}
          y1={curve.drawdownBaselineY}
          y2={curve.drawdownBaselineY}
          stroke="#dde5ea"
          strokeWidth="0.9"
        />
        {curve.drawdownAvailable && curve.hasDrawdown && (
          <path d={curve.drawdownAreaPath} fill="rgba(47, 98, 173, 0.16)" />
        )}
        {curve.drawdownAvailable && curve.drawdownPolyline && (
          <polyline
            points={curve.drawdownPolyline}
            fill="none"
            stroke={curve.hasDrawdown ? '#3b669c' : '#9eb0bc'}
            strokeWidth="1.2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        )}
      </svg>
      <div className="dash-perf-curve-meta">
        <span>누적 수익 · 드로다운(MDD)</span>
        <span className="dash-perf-curve-stats">
          {periodText && <span>{periodText}</span>}
          <strong className={curve.hasDrawdown ? 'down' : undefined}>
            MDD {curve.maxDrawdownText}
          </strong>
        </span>
      </div>
    </div>
  );
}

/**
 * 관심종목 시세 요약 행용 경량 인라인 SVG 스파크라인 + 보유 평균 매입단가 기준선.
 * - 장식용 SVG는 `aria-hidden="true"`로 스크린 리더 중복을 방지한다.
 */
export function WatchlistSparklineSvg({
  model,
  avgLabel,
  code,
}: {
  model: WatchlistSparklineModel;
  avgLabel?: string | null;
  code: string;
}) {
  if (!model.renderable || !model.lastPoint) {
    return (
      <div className="dash-watch-spark is-empty" data-testid={`watchlist-sparkline-${code}`}>
        <span className="dash-watch-spark-empty" aria-hidden="true">—</span>
      </div>
    );
  }

  const strokeColor = model.trend === 'up'
    ? '#b23b44'
    : model.trend === 'down'
      ? '#2f62ad'
      : '#087d72';
  const clampHint = model.avgClamped === 'top'
    ? ' ↑'
    : model.avgClamped === 'bottom'
      ? ' ↓'
      : '';

  return (
    <div className="dash-watch-spark" data-testid={`watchlist-sparkline-${code}`}>
      <svg
        className="dash-watch-spark-svg"
        viewBox={`0 0 ${model.width} ${model.height}`}
        width={model.width}
        height={model.height}
        aria-hidden="true"
        focusable="false"
      >
        {model.avgLineY !== null && (
          <line
            x1={3}
            x2={model.width - 3}
            y1={model.avgLineY}
            y2={model.avgLineY}
            stroke="#9a6719"
            strokeWidth="1.15"
            strokeDasharray="2.5 2"
            data-testid={`watchlist-sparkline-avg-line-${code}`}
          />
        )}
        <polyline
          points={model.polyline}
          fill="none"
          stroke={strokeColor}
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <circle
          cx={model.lastPoint.x}
          cy={model.lastPoint.y}
          r="2.3"
          fill={strokeColor}
        />
      </svg>
      {model.avgLineY !== null && avgLabel && (
        <span className="dash-watch-avg-tag" title="합성 시세 대비 DEMO 보유 평균 매입단가 기준선">
          {avgLabel}{clampHint}
        </span>
      )}
    </div>
  );
}
