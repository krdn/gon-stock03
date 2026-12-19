/**
 * AI Alpha Lab 읽기 전용 탭 경량 시각화 컴포넌트 모음.
 *
 * - 신규 외부 차트 패키지 없이 순수 React + CSS/SVG로 구현한다.
 * - 색각 다양성·접근성(WCAG 2.2 AA)을 위해 모든 막대에 명시적 숫자/부호 텍스트와 `aria-label`을 병기한다.
 * - 320px/390px 모바일 뷰포트에서 가로 오버플로 0px, 가시 글자 >= 11px를 보장한다.
 */
import { Badge } from '../ui';
import {
  buildHeadToHeadChartModel,
  buildPhaseDispersionChartModel,
  buildPortfolioAllocationModel,
  buildWfoFoldChartModel,
  type NormalizedLatestScoreRow,
} from './ai-alpha-helpers';
import type {
  AiAlphaHeadToHeadMetricRow,
  AiAlphaPhaseDispersionRow,
} from './research-api';

const MISSING_VALUE = '미제공';

function fmtSignedPct(value: number | null, digits = 2): string {
  if (value === null || !Number.isFinite(value)) return MISSING_VALUE;
  const sign = value > 0 ? '+' : '';
  return `${sign}${value.toFixed(digits)}%`;
}

function fmtPct(value: number | null, digits = 2, suffix = '%'): string {
  if (value === null || !Number.isFinite(value)) return MISSING_VALUE;
  return `${value.toFixed(digits)}${suffix}`;
}

function fmtNum(value: number | null, digits = 3): string {
  if (value === null || !Number.isFinite(value)) return MISSING_VALUE;
  return value.toFixed(digits);
}

function categoryMeta(category: string): { readonly label: string; readonly tone: string; readonly cls: string } {
  switch (category) {
    case 'ai':
      return { label: 'AI', tone: 'teal', cls: 'is-ai' };
    case 'human':
      return { label: '인간 전략', tone: 'dark', cls: 'is-human' };
    case 'benchmark':
      return { label: '벤치마크', tone: 'neutral', cls: 'is-benchmark' };
    case 'baseline':
      return { label: '베이스라인', tone: 'neutral', cls: 'is-baseline' };
    default:
      return { label: category || '기타', tone: 'neutral', cls: 'is-other' };
  }
}

/**
 * 시각화 1-A — AI vs 인간 전략 정면 승부 차트.
 * - `1× 기본` ↔ `2× 스트레스` 토글 전환 시 전달되는 `rows`에 맞춰 즉시 갱신된다.
 * - 전략별 누적 수익률(%)·최대낙폭(MDD)·샤프비율(Sharpe)을 가로 막대로 직관 비교한다.
 */
export function HeadToHeadComparisonChart({
  rows,
  costMultiplier,
}: {
  readonly rows: readonly AiAlphaHeadToHeadMetricRow[];
  readonly costMultiplier: 1 | 2;
}) {
  if (rows.length === 0) return null;
  const model = buildHeadToHeadChartModel(rows);
  const costLabel = costMultiplier === 1 ? '1× 기본 비용' : '2× 스트레스 비용';

  return (
    <section
      className="sv2-aialpha-viz-card"
      aria-label={`AI vs 인간 전략 정면 승부 차트 (${costLabel})`}
      data-testid="ai-alpha-h2h-chart"
    >
      <div className="sv2-aialpha-viz-head">
        <div className="sv2-stack-xs">
          <h3 className="sv2-aialpha-viz-title">
            AI vs 인간 전략 한눈에 비교 ({costLabel})
          </h3>
          <p className="sv2-aialpha-viz-sub">
            누적 수익률과 샤프비율은 길수록 좋고, 최대낙폭(MDD)은 짧을수록 하락 방어가 우수합니다.
          </p>
        </div>
        <div className="sv2-aialpha-legend" aria-label="차트 범례">
          <span className="sv2-aialpha-legend-item">
            <span className="sv2-aialpha-swatch is-ai" aria-hidden="true" />
            AI 전략
          </span>
          <span className="sv2-aialpha-legend-item">
            <span className="sv2-aialpha-swatch is-human" aria-hidden="true" />
            인간·벤치마크
          </span>
          <span className="sv2-aialpha-legend-item">
            <span className="sv2-aialpha-swatch is-mdd" aria-hidden="true" />
            최대낙폭(MDD)
          </span>
        </div>
      </div>

      <div className="sv2-aialpha-h2h-list">
        {model.rows.map(row => {
          const cat = categoryMeta(row.category);
          return (
            <div
              key={row.key}
              className={`sv2-aialpha-h2h-row ${cat.cls}`}
              data-testid="ai-alpha-h2h-chart-row"
            >
              <div className="sv2-aialpha-h2h-label">
                <span className="sv2-aialpha-h2h-name">{row.label}</span>
                <Badge tone={cat.tone}>{cat.label}</Badge>
              </div>

              <div className="sv2-aialpha-h2h-bars">
                {/* 1) 누적 수익률(%) */}
                <div className="sv2-aialpha-metric-bar-row">
                  <span className="sv2-aialpha-metric-bar-label">누적 수익률</span>
                  <div
                    className="sv2-aialpha-bar-track"
                    role="img"
                    aria-label={`${row.label} 누적 수익률 ${fmtSignedPct(row.totalReturnPct)}`}
                  >
                    {model.hasAnyReturn && (
                      <span
                        className="sv2-aialpha-zero-line"
                        style={{ left: `${model.returnZeroPct}%` }}
                        aria-hidden="true"
                      />
                    )}
                    {row.returnDirection !== 'none' && (
                      <span
                        className={`sv2-aialpha-bar-fill ${
                          row.returnDirection === 'neg'
                            ? 'is-neg'
                            : row.category === 'ai'
                              ? 'is-ai'
                              : 'is-human'
                        }`}
                        style={{
                          left: `${row.returnOffsetPct}%`,
                          width: `${Math.max(row.returnWidthPct, 1.5)}%`,
                        }}
                      />
                    )}
                  </div>
                  <span
                    className={`sv2-aialpha-metric-bar-val sv2-aialpha-num${
                      row.returnDirection === 'neg' ? ' is-neg-text' : ''
                    }`}
                  >
                    {fmtSignedPct(row.totalReturnPct)}
                  </span>
                </div>

                {/* 2) 최대낙폭 MDD(%) */}
                <div className="sv2-aialpha-metric-bar-row">
                  <span className="sv2-aialpha-metric-bar-label">최대낙폭(MDD)</span>
                  <div
                    className="sv2-aialpha-bar-track"
                    role="img"
                    aria-label={`${row.label} 최대낙폭 ${fmtPct(row.maxDrawdownPct)}`}
                  >
                    {row.maxDrawdownPct !== null && model.hasAnyMdd && (
                      <span
                        className="sv2-aialpha-bar-fill is-mdd"
                        style={{
                          left: '0%',
                          width: `${Math.max(row.mddWidthPct, 1.5)}%`,
                        }}
                      />
                    )}
                  </div>
                  <span className="sv2-aialpha-metric-bar-val sv2-aialpha-num">
                    {fmtPct(row.maxDrawdownPct)}
                  </span>
                </div>

                {/* 3) 샤프비율 */}
                <div className="sv2-aialpha-metric-bar-row">
                  <span className="sv2-aialpha-metric-bar-label">샤프비율</span>
                  <div
                    className="sv2-aialpha-bar-track"
                    role="img"
                    aria-label={`${row.label} 샤프비율 ${fmtNum(row.sharpe, 3)}`}
                  >
                    {model.hasAnySharpe && (
                      <span
                        className="sv2-aialpha-zero-line"
                        style={{ left: `${model.sharpeZeroPct}%` }}
                        aria-hidden="true"
                      />
                    )}
                    {row.sharpeDirection !== 'none' && (
                      <span
                        className={`sv2-aialpha-bar-fill ${
                          row.sharpeDirection === 'neg'
                            ? 'is-neg'
                            : row.category === 'ai'
                              ? 'is-sharpe-ai'
                              : 'is-sharpe-human'
                        }`}
                        style={{
                          left: `${row.sharpeOffsetPct}%`,
                          width: `${Math.max(row.sharpeWidthPct, 1.5)}%`,
                        }}
                      />
                    )}
                  </div>
                  <span className="sv2-aialpha-metric-bar-val sv2-aialpha-num">
                    {fmtNum(row.sharpe, 3)}
                  </span>
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}

/**
 * 시각화 1-B — 5요일 위상 분산(요일 운 편차) 범위 바 차트.
 * - 인간 전략(`B-5a`, `A-1B` 등)의 넓은 요일별 수익률 편차와 AI 5일 분할(`0%p` 편차)을 대조한다.
 */
export function PhaseDispersionChart({
  rows,
}: {
  readonly rows: readonly AiAlphaPhaseDispersionRow[];
}) {
  if (rows.length === 0) return null;
  const model = buildPhaseDispersionChartModel(rows);
  if (!model.hasValidData) return null;

  return (
    <section
      className="sv2-aialpha-viz-card"
      aria-label="5요일 위상 분산(요일 운 편차) 범위 비교 차트"
      data-testid="ai-alpha-phase-chart"
    >
      <div className="sv2-aialpha-viz-head">
        <div className="sv2-stack-xs">
          <h3 className="sv2-aialpha-viz-title">5요일 위상 분산 (요일 운 편차) 비교</h3>
          <p className="sv2-aialpha-viz-sub">
            리밸런싱 요일(월~금)에 따라 수익률이 얼마나 흔들리는지 보여줍니다. 범위가 좁을수록(0%p에 가까울수록)
            요일 운에 덜 흔들립니다.
          </p>
        </div>
        <div className="sv2-aialpha-axis-hint" aria-hidden="true">
          <span>{fmtSignedPct(model.domainMinPct, 1)}</span>
          <span>수익률 분포 범위</span>
          <span>{fmtSignedPct(model.domainMaxPct, 1)}</span>
        </div>
      </div>

      <div className="sv2-aialpha-phase-list">
        {model.rows.map(row => {
          const rangeText = row.rangePct !== null ? fmtPct(row.rangePct, 2, '%p') : MISSING_VALUE;
          const minText = fmtSignedPct(row.minPct, 1);
          const maxText = fmtSignedPct(row.maxPct, 1);
          const medText = fmtSignedPct(row.medianPct, 2);
          return (
            <div
              key={row.strategyId}
              className={`sv2-aialpha-phase-row${row.isAiLike ? ' is-ai' : ''}`}
              data-testid="ai-alpha-phase-chart-row"
            >
              <div className="sv2-aialpha-phase-meta">
                <span className="sv2-aialpha-phase-name">{row.label}</span>
                <div className="sv2-chip-row">
                  <span className={`sv2-pill ${row.isZeroDispersion ? 'teal' : 'neutral'}`}>
                    편차 {rangeText}
                  </span>
                  <span className="sv2-aialpha-phase-med sv2-aialpha-num">중앙 {medText}</span>
                </div>
              </div>

              <div
                className="sv2-aialpha-range-track"
                role="img"
                aria-label={`${row.label}: 최저 ${minText}, 최고 ${maxText}, 중앙값 ${medText}, 요일 편차 ${rangeText}`}
              >
                {row.minPct !== null && row.maxPct !== null && (
                  <span
                    className={`sv2-aialpha-range-span ${row.isAiLike ? 'is-ai' : 'is-human'}`}
                    style={{
                      left: `${row.barStartPct}%`,
                      width: `${Math.max(row.barWidthPct, 1.2)}%`,
                    }}
                  />
                )}
                {row.dotPositionsPct.map((pos, idx) => (
                  <span
                    key={`${row.strategyId}-dot-${idx}`}
                    className={`sv2-aialpha-range-dot ${row.isAiLike ? 'is-ai' : 'is-human'}`}
                    style={{ left: `${pos}%` }}
                    aria-hidden="true"
                  />
                ))}
                {row.medianPosPct !== null && (
                  <span
                    className="sv2-aialpha-range-median"
                    style={{ left: `${row.medianPosPct}%` }}
                    title={`중앙값 ${medText}`}
                    aria-hidden="true"
                  />
                )}
              </div>

              <div className="sv2-aialpha-phase-minmax">
                <span>최저 {minText}</span>
                <span>최고 {maxText}</span>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}

/**
 * 시각화 2 — 오늘의 AI 포트폴리오 배분 차트.
 * - 주식 투자 비중 합계 vs 현금 방어 비중(`1 - 합계`) 스택 바.
 * - 선정된 상위 종목(`목표 비중 > 0`)의 가로 막대 차트 + 종목당 상한 `12%` 기준선 표시.
 */
export function PortfolioAllocationChart({
  rows,
  targetWeights,
  singleStockCapPct = 12,
  isMergedDualView = false,
}: {
  readonly rows: readonly NormalizedLatestScoreRow[];
  readonly targetWeights: Readonly<Record<string, number>> | null;
  readonly singleStockCapPct?: number;
  readonly isMergedDualView?: boolean;
}) {
  const model = buildPortfolioAllocationModel(rows, targetWeights, singleStockCapPct, {
    isMergedDualView,
  });

  if (!model.hasExplicitWeights) {
    return (
      <section
        className="sv2-aialpha-viz-card"
        aria-label="오늘의 AI 포트폴리오 배분 차트"
        data-testid="ai-alpha-allocation-chart"
      >
        <div className="sv2-aialpha-viz-head">
          <h3 className="sv2-aialpha-viz-title">오늘의 AI 포트폴리오 배분</h3>
        </div>
        <p className="sv2-muted">
          {model.mixedTracksWithoutUnifiedWeights
            ? '듀얼 트랙(dual_ab) 통합 목표 비중 맵이 제공되지 않아 개별 트랙 비중을 임의로 합산하지 않았습니다. 상단 트랙 선택 버튼에서 트랙별 포트폴리오 배분을 확인하세요.'
            : `목표 비중 정보가 제공되지 않아 주식·현금 배분을 산출할 수 없습니다(${MISSING_VALUE}).`}
        </p>
      </section>
    );
  }

  const equityPct = model.equityPct ?? 0;
  const cashPct = model.cashPct ?? 100;

  return (
    <section
      className="sv2-aialpha-viz-card"
      aria-label={`오늘의 AI 포트폴리오 배분: 주식 ${equityPct.toFixed(1)}%, 현금 방어 ${cashPct.toFixed(1)}%`}
      data-testid="ai-alpha-allocation-chart"
    >
      <div className="sv2-aialpha-viz-head">
        <div className="sv2-stack-xs">
          <h3 className="sv2-aialpha-viz-title">오늘의 AI 포트폴리오 배분</h3>
          <p className="sv2-aialpha-viz-sub">
            주식 투자 비중 합계와 현금 방어 비중(100% − 주식 비중)을 한눈에 보여줍니다.
          </p>
        </div>
        <div className="sv2-chip-row" data-testid="ai-alpha-allocation-summary">
          <span className="sv2-pill teal">주식 {equityPct.toFixed(1)}%</span>
          <span className="sv2-pill neutral">현금 방어 {cashPct.toFixed(1)}%</span>
          <Badge tone="neutral">선정 {model.holdings.length}종목</Badge>
        </div>
      </div>

      {/* 주식 vs 현금 스택 바 */}
      <div
        className="sv2-aialpha-stack-bar"
        role="img"
        aria-label={`포트폴리오 비중 스택 바: 주식 ${equityPct.toFixed(1)}%, 현금 ${cashPct.toFixed(1)}%`}
      >
        {equityPct > 0 && (
          <div
            className="sv2-aialpha-stack-seg is-equity"
            style={{ width: `${equityPct}%` }}
          >
            {equityPct >= 18 ? `주식 ${equityPct.toFixed(1)}%` : ''}
          </div>
        )}
        {cashPct > 0 && (
          <div
            className="sv2-aialpha-stack-seg is-cash"
            style={{ width: `${cashPct}%` }}
          >
            {cashPct >= 18 ? `현금 ${cashPct.toFixed(1)}%` : ''}
          </div>
        )}
      </div>

      {/* 선정된 상위 종목(목표 비중 > 0) 가로 막대 + 12% 상한선 */}
      {model.holdings.length === 0 ? (
        <div className="sv2-status-note info sv2-mt-sm" role="status">
          현재 기준일에는 목표 비중이 0%를 초과하는 선정 종목이 없어 <strong>전량 현금 방어(100.0%)</strong> 상태입니다.
        </div>
      ) : (
        <div className="sv2-aialpha-holdings-wrap" data-testid="ai-alpha-holdings-chart">
          <div className="sv2-aialpha-holdings-head">
            <span className="sv2-aialpha-holdings-title">
              선정 종목 목표 비중 ({model.holdings.length}종목 · 상위 {Math.min(model.holdings.length, 12)}개 표시)
            </span>
            <span className="sv2-aialpha-cap-legend">
              <span className="sv2-aialpha-cap-swatch" aria-hidden="true" />
              종목당 상한 {model.singleStockCapPct}% 기준선
            </span>
          </div>

          <div className="sv2-aialpha-holdings-list">
            {model.holdings.slice(0, 12).map(holding => (
              <div
                key={holding.code}
                className="sv2-aialpha-holding-row"
                data-testid="ai-alpha-holding-bar"
              >
                <span className="sv2-aialpha-holding-label" title={holding.displayLabel}>
                  {holding.displayLabel}
                </span>
                <div
                  className="sv2-aialpha-holding-track"
                  role="img"
                  aria-label={`${holding.displayLabel} 목표 비중 ${holding.weightPct.toFixed(2)}% (상한 ${model.singleStockCapPct}%)`}
                >
                  <span
                    className="sv2-aialpha-cap-line"
                    style={{ left: `${model.capLinePosPct}%` }}
                    title={`종목당 상한 ${model.singleStockCapPct}%`}
                    aria-hidden="true"
                  />
                  <span
                    className={`sv2-aialpha-holding-fill${holding.exceedsCap ? ' is-warn' : ''}`}
                    style={{ width: `${Math.max(holding.barWidthPct, 1.5)}%` }}
                  />
                </div>
                <span className="sv2-aialpha-holding-val sv2-aialpha-num">
                  {holding.weightPct.toFixed(2)}%
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}

/**
 * 시각화 4 — 과거 구간 검증(WFO Fold) 수익률 막대 차트.
 * - 양수/음수 0% 기준선 위아래 막대로 폴드별 수익률을 표시하고 수익 구간 비율 배지(예: `8/10 구간 수익`)를 제공한다.
 */
export function WfoFoldReturnsChart({
  fileName,
  folds,
}: {
  readonly fileName: string;
  readonly folds: readonly Readonly<Record<string, unknown>>[];
}) {
  if (folds.length === 0) return null;
  const model = buildWfoFoldChartModel(folds);

  return (
    <section
      className="sv2-aialpha-wfo-chart"
      aria-label={`${fileName} 과거 ${model.totalCount}구간 검증 수익률 막대 차트`}
      data-testid="ai-alpha-wfo-chart"
    >
      <div className="sv2-aialpha-wfo-head">
        <span className="sv2-aialpha-wfo-title">
          과거 {model.totalCount}구간 검증(WFO Fold) 수익률 흐름
        </span>
        <span
          className={`sv2-pill ${
            model.validCount === 0
              ? 'neutral'
              : model.positiveCount * 2 >= model.validCount
                ? 'teal'
                : 'warn'
          }`}
          data-testid="ai-alpha-wfo-win-badge"
        >
          {model.validCount > 0
            ? `${model.positiveCount}/${model.validCount} 구간 수익`
            : '수익 구간 미확인'}
        </span>
      </div>

      <div className="sv2-aialpha-wfo-scroll">
        <div
          className="sv2-aialpha-wfo-bars"
          role="list"
          aria-label="폴드별 수익률 막대 목록"
        >
          {model.bars.map(bar => {
            const retText = fmtSignedPct(bar.totalReturnPct, 1);
            const periodText =
              bar.testStart && bar.testEnd ? `${bar.testStart}~${bar.testEnd}` : '기간 미제공';
            const titleText = `${bar.foldLabel} (${periodText}): 수익률 ${retText}${
              bar.sharpe !== null ? `, Sharpe ${bar.sharpe.toFixed(2)}` : ''
            }`;
            return (
              <div
                key={bar.key}
                className="sv2-aialpha-wfo-col"
                role="listitem"
                title={titleText}
                aria-label={titleText}
                data-testid="ai-alpha-wfo-bar"
              >
                <span
                  className={`sv2-aialpha-wfo-val sv2-aialpha-num${
                    bar.direction === 'pos'
                      ? ' is-pos-text'
                      : bar.direction === 'neg'
                        ? ' is-neg-text'
                        : ''
                  }`}
                >
                  {bar.totalReturnPct === null
                    ? '—'
                    : `${bar.totalReturnPct > 0 ? '+' : ''}${bar.totalReturnPct.toFixed(1)}%`}
                </span>
                <div className="sv2-aialpha-wfo-well" aria-hidden="true">
                  <div className="sv2-aialpha-wfo-half is-pos-half">
                    {bar.direction === 'pos' && (
                      <span
                        className="sv2-aialpha-wfo-rect is-pos"
                        style={{ height: `${bar.barHeightPct}%` }}
                      />
                    )}
                  </div>
                  <div className="sv2-aialpha-wfo-zero" />
                  <div className="sv2-aialpha-wfo-half is-neg-half">
                    {bar.direction === 'neg' && (
                      <span
                        className="sv2-aialpha-wfo-rect is-neg"
                        style={{ height: `${bar.barHeightPct}%` }}
                      />
                    )}
                  </div>
                </div>
                <span className="sv2-aialpha-wfo-fold">{bar.foldLabel}</span>
              </div>
            );
          })}
        </div>
      </div>
    </section>
  );
}
