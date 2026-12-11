import { useMemo } from 'react';
import {
  buildDemoBacktestAnalystChartWithMeta,
  buildPortfolioBacktestAnalystChartWithMeta,
  buildSingleBacktestAnalystChartWithMeta,
  isPortfolioExperiment,
  type BacktestPortfolioChartBundle,
  type BacktestSingleChartBundle,
  type BuildDemoBacktestAnalystChartInput,
} from '../../../shared/analyst-chart/backtest-builder';
import type { Experiment } from '../../../shared/backtest';
import { AnalystChartWorkbench } from './AnalystChartWorkbench';
import { PortfolioAnalystChart } from './PortfolioAnalystChart';

export interface BacktestAnalystChartProps {
  /** KIS 저장 일봉 백테스트 실험(`v1`·`v2`·`v3`). */
  experiment?: Experiment;
  /** DEMO 합성 봉 백테스트 스냅샷 및 결과. */
  demo?: BuildDemoBacktestAnalystChartInput;
  /** 종목 코드 → 한국어 종목명 매핑(선택). */
  symbolNames?: Readonly<Record<string, string>>;
  /** 현재 선택된 거래 내역 행 인덱스(양방향 복기 연동). */
  selectedTradeIndex?: number | null;
  /** 현재 선택된 리밸런싱 행 인덱스(`v3` 다종목 양방향 복기 연동). */
  selectedRebalanceIndex?: number | null;
  /** 행 클릭 시 증가하는 초점 이동 트리거 시퀀스. */
  focusNonce?: number;
  /** 최근 사용자 선택 출처(`trade` | `rebalance`). */
  focusSource?: 'trade' | 'rebalance';
  /** 차트 말풍선/브리핑 단계 클릭 시 대응 거래 행을 선택하는 콜백. */
  onSelectTradeIndex?: (idx: number | null) => void;
  /** 다종목 비중 막대/브리핑 단계 클릭 시 대응 리밸런싱 행을 선택하는 콜백. */
  onSelectRebalanceIndex?: (idx: number | null) => void;
}

/**
 * `/backtest` 전용 애널리스트 통합 차트 본체(`React.lazy` 동적 청크).
 * - 단일(`v1`/`v2`/DEMO) 백테스트는 `AnalystChartWorkbench`로 캔들·지표·체결 마커·보유 손익 음영을 표시한다.
 * - 다종목(`v3`) 자산배분 백테스트는 `PortfolioAnalystChart`로 정규화 상대수익률과 리밸런싱 비중 막대를 표시한다.
 */
export default function BacktestAnalystChartBody({
  experiment,
  demo,
  symbolNames,
  selectedTradeIndex = null,
  selectedRebalanceIndex = null,
  focusNonce = 0,
  focusSource = 'trade',
  onSelectTradeIndex,
  onSelectRebalanceIndex,
}: BacktestAnalystChartProps) {
  const built = useMemo<{
    kind: 'single' | 'portfolio' | 'empty';
    singleBundle: BacktestSingleChartBundle | null;
    portfolioBundle: BacktestPortfolioChartBundle | null;
    errorMessage: string | null;
  }>(() => {
    try {
      if (experiment) {
        if (isPortfolioExperiment(experiment)) {
          const portfolioBundle = buildPortfolioBacktestAnalystChartWithMeta({
            experiment,
            assetNames: symbolNames,
          });
          return {
            kind: 'portfolio',
            singleBundle: null,
            portfolioBundle,
            errorMessage: null,
          };
        }
        const singleCode = experiment.snapshot.input.code;
        const singleBundle = buildSingleBacktestAnalystChartWithMeta({
          experiment,
          symbolName: symbolNames?.[singleCode] ?? singleCode,
        });
        return {
          kind: 'single',
          singleBundle,
          portfolioBundle: null,
          errorMessage: null,
        };
      }
      if (demo) {
        const singleBundle = buildDemoBacktestAnalystChartWithMeta(demo);
        return {
          kind: 'single',
          singleBundle,
          portfolioBundle: null,
          errorMessage: null,
        };
      }
      return {
        kind: 'empty',
        singleBundle: null,
        portfolioBundle: null,
        errorMessage: null,
      };
    } catch (err) {
      return {
        kind: 'empty',
        singleBundle: null,
        portfolioBundle: null,
        errorMessage:
          err instanceof Error && err.message
            ? err.message
            : '백테스트 애널리스트 차트를 생성하지 못했습니다.',
      };
    }
  }, [experiment, demo, symbolNames]);

  const singleExternalFocus = useMemo(() => {
    if (
      built.kind !== 'single' ||
      !built.singleBundle ||
      focusNonce <= 0 ||
      selectedTradeIndex === null ||
      selectedTradeIndex === undefined
    ) {
      return null;
    }
    const step = built.singleBundle.tradeIndexToStep[selectedTradeIndex] ?? null;
    const time = built.singleBundle.tradeTimes[selectedTradeIndex];
    return { step, time, nonce: focusNonce };
  }, [built, selectedTradeIndex, focusNonce]);

  const portfolioExternalFocus = useMemo(() => {
    if (built.kind !== 'portfolio' || !built.portfolioBundle || focusNonce <= 0) {
      return null;
    }
    let weightIndex: number | undefined;
    if (
      focusSource === 'rebalance' &&
      selectedRebalanceIndex !== null &&
      selectedRebalanceIndex !== undefined
    ) {
      weightIndex = selectedRebalanceIndex;
    } else if (
      focusSource === 'trade' &&
      selectedTradeIndex !== null &&
      selectedTradeIndex !== undefined
    ) {
      weightIndex = built.portfolioBundle.tradeIndexToRebalanceIndex[selectedTradeIndex];
    }
    if (weightIndex === undefined || weightIndex < 0) return null;
    const step = built.portfolioBundle.rebalanceIndexToStep[weightIndex] ?? null;
    const time = built.portfolioBundle.rebalanceDates[weightIndex];
    return { weightIndex, step, time, nonce: focusNonce };
  }, [built, focusSource, selectedRebalanceIndex, selectedTradeIndex, focusNonce]);

  if (built.errorMessage) {
    return (
      <div className="ac-banner tone-warn" role="status">
        <span>{built.errorMessage}</span>
      </div>
    );
  }

  if (built.kind === 'portfolio' && built.portfolioBundle) {
    const bundle = built.portfolioBundle;
    return (
      <PortfolioAnalystChart
        model={bundle.model}
        compact
        modeBadgeText="KIS 저장 일봉 다종목 배분 (v3)"
        subtitleNote="리밸런싱 행 클릭 시 차트 비중 막대와 양방향 연동"
        externalWeightFocus={portfolioExternalFocus}
        onWeightSelect={weightIdx => {
          onSelectRebalanceIndex?.(weightIdx);
        }}
      />
    );
  }

  if (built.kind === 'single' && built.singleBundle) {
    const bundle = built.singleBundle;
    const modeBadgeText = demo
      ? '합성 종가 시뮬레이션 (기능 검증용)'
      : 'KIS 저장 일봉 백테스트';
    const subtitleNote =
      bundle.roundTrips.length > 0
        ? '거래 행 클릭 시 차트 타점·보유 음영 강조 연동'
        : '조건 미충족 구간 · 관망 상태';

    return (
      <AnalystChartWorkbench
        model={bundle.model}
        timeframe="daily"
        dailyMeta={null}
        dailyLoading={false}
        dailyError={null}
        intradayLoading={false}
        intradayError={null}
        intradayCooldownActive={false}
        candidate={null}
        position={null}
        compact
        showTimeframeTabs={false}
        showRefreshButton={false}
        hidePaperMeta
        modeBadgeText={modeBadgeText}
        subtitleNote={subtitleNote}
        externalFocus={singleExternalFocus}
        diagnosisMetrics={bundle.diagnosisMetrics}
        onStepSelect={step => {
          const indices = bundle.stepToTradeIndices[step];
          onSelectTradeIndex?.(indices && indices.length > 0 ? indices[0]! : null);
        }}
      />
    );
  }

  return null;
}
