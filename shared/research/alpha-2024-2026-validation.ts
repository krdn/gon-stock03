/**
 * 2024-2026 알파 리서치 과최적화 방지 3중 관문(고정 표준 규칙 · Rolling Walk-Forward OOS · ±20% 파라미터 섭동 고원)
 * 및 슬리피지(5/10/15 bps) · 세금(세전/ISA 9.9%/일반계좌 15.4%) · 용량(1억/5억) 민감도 검증 모듈.
 */
import { ymdToEpochDays } from '../../src/pages/williams-research-engine.ts';
import {
  runPortfolioSimulation,
  type MorningDecisionContext,
  type MorningExecutionPlan,
  type MultiAssetStrategyDefinition,
} from './alpha-2024-2026-engine.ts';
import type {
  AlignedAssetSeries,
  BacktestCostAndTaxConfig,
  CapacityAuditSummary,
  DailyEquityPoint,
  MacroSeriesMap,
  MonthlyReturnCell,
  PortfolioSimulationResult,
  TaxAccountingMode,
} from './alpha-2024-2026-types.ts';

export interface ResearchDatasetCoreView {
  readonly calendarDates: readonly string[];
  readonly allAssetsByCode: ReadonlyMap<string, AlignedAssetSeries>;
  readonly macro: MacroSeriesMap;
}

export const DEFAULT_REALISTIC_COST_CONFIG: BacktestCostAndTaxConfig = {
  initialCapitalWon: 100_000_000,
  feeBps: 2,
  slippageBps: 5,
  adverseEtfTickRounding: true,
  taxMode: 'pretax',
  isaLifetimeExemptionWon: 2_000_000,
  enforceAdvCapacityCap: true,
  maxOrderPctOf20dMedianAdv: 1.0,
  minEntry60dMedianAdvWon: 2_000_000_000,
  signalLagDays: 0,
};

export interface FourYearScorecard {
  readonly strategyId: string;
  readonly label: string;
  readonly axis: PortfolioSimulationResult['axis'];
  readonly tierScope: PortfolioSimulationResult['tierScope'];
  readonly allowsLeverageAndInverse: boolean;
  readonly taxMode: TaxAccountingMode;
  readonly slippageBps: number;
  /** 사전 기준선 연도(2023년 단독 순청산 수익률, %). */
  readonly return2023Pct: number;
  readonly mdd2023Pct: number;
  /** 2024, 2025, 2026 각 연도 단독 순청산 수익률 (%) — 연말 청산 마찰·세금 모두 차감. */
  readonly standalone2024Pct: number;
  readonly standalone2025Pct: number;
  readonly standalone2026Pct: number;
  /** 2024-01-02 ~ 2026-12-09 3개년 연속 복리 운용 시 각 연도 구간 수익률 (%). */
  readonly continuous2024Pct: number;
  readonly continuous2025Pct: number;
  readonly continuous2026Pct: number;
  /** 3개년 중 최저 연간 수익률 (단독 기준 / 연속 기준). */
  readonly min3YearStandalonePct: number;
  readonly min3YearContinuousPct: number;
  readonly passes40PctAll3YearsStandalone: boolean;
  readonly passes40PctAll3YearsContinuous: boolean;
  /** 2024-01-02 ~ 2026-12-09 3개년 연속 운용 종합 지표. */
  readonly cagr2024To2026Pct: number;
  readonly totalReturn2024To2026Pct: number;
  readonly maxDrawdown2024To2026Pct: number;
  readonly sharpe2024To2026: number;
  readonly sortino2024To2026: number;
  readonly calmar2024To2026: number;
  readonly annualTradesPerYear: number;
  readonly roundTripCount2024To2026: number;
  readonly winRatePct: number;
  readonly payoffRatio: number | null;
  readonly profitFactor: number | null;
  readonly totalFeeWon: number;
  readonly totalSellTransactionTaxWon: number;
  readonly totalSlippageWon: number;
  readonly totalTaxWon: number;
  readonly annualTaxableDividendIncomeWon: Readonly<Record<string, number>>;
  readonly monthlyReturns2024To2026: readonly MonthlyReturnCell[];
  readonly capacity100M: CapacityAuditSummary;
}

/**
 * 단일 전략에 대해 `2023`(사전 기준선), `2024`/`2025`/`2026` 단독 연도별 순청산 성적과
 * `2024-01-02 ~ 2026-12-09` 3개년 연속 복리 성적을 동시에 정밀 산출한다.
 */
export function evaluateFourYearScorecard(params: {
  dataset: ResearchDatasetCoreView;
  strategy: MultiAssetStrategyDefinition;
  eligibleCodes: readonly string[];
  costAndTax?: BacktestCostAndTaxConfig;
}): {
  scorecard: FourYearScorecard;
  continuous2024To2026: PortfolioSimulationResult;
  standaloneByYear: Readonly<Record<'2023' | '2024' | '2025' | '2026', PortfolioSimulationResult>>;
} {
  const { dataset, strategy, eligibleCodes } = params;
  const costAndTax = params.costAndTax ?? DEFAULT_REALISTIC_COST_CONFIG;

  const runWindow = (from: string, to: string) =>
    runPortfolioSimulation({
      calendarDates: dataset.calendarDates,
      assetsByCode: dataset.allAssetsByCode,
      eligibleCodes,
      macro: dataset.macro,
      strategy,
      evalFrom: from,
      evalTo: to,
      costAndTax,
      liquidateAtEnd: true,
    });

  const y2023 = runWindow('20230101', '20231231');
  const y2024 = runWindow('20240101', '20241231');
  const y2025 = runWindow('20250101', '20251231');
  const y2026 = runWindow('20260101', '20261209');
  const cont = runWindow('20240101', '20261209');

  const c2024 = cont.annualMetrics['2024']?.returnPct ?? y2024.totalReturnPct;
  const c2025 = cont.annualMetrics['2025']?.returnPct ?? y2025.totalReturnPct;
  const c2026 = cont.annualMetrics['2026']?.returnPct ?? y2026.totalReturnPct;

  const minStandalone = Math.min(
    y2024.totalReturnPct,
    y2025.totalReturnPct,
    y2026.totalReturnPct,
  );
  const minContinuous = Math.min(c2024, c2025, c2026);

  return {
    scorecard: {
      strategyId: strategy.id,
      label: strategy.label,
      axis: strategy.axis,
      tierScope: strategy.tierScope,
      allowsLeverageAndInverse: strategy.allowsLeverageAndInverse,
      taxMode: costAndTax.taxMode,
      slippageBps: costAndTax.slippageBps,
      return2023Pct: y2023.totalReturnPct,
      mdd2023Pct: y2023.maxDrawdownPct,
      standalone2024Pct: y2024.totalReturnPct,
      standalone2025Pct: y2025.totalReturnPct,
      standalone2026Pct: y2026.totalReturnPct,
      continuous2024Pct: c2024,
      continuous2025Pct: c2025,
      continuous2026Pct: c2026,
      min3YearStandalonePct: minStandalone,
      min3YearContinuousPct: minContinuous,
      passes40PctAll3YearsStandalone: minStandalone >= 40.0,
      passes40PctAll3YearsContinuous: minContinuous >= 40.0,
      cagr2024To2026Pct: cont.cagrPct,
      totalReturn2024To2026Pct: cont.totalReturnPct,
      maxDrawdown2024To2026Pct: cont.maxDrawdownPct,
      sharpe2024To2026: cont.sharpe,
      sortino2024To2026: cont.sortino,
      calmar2024To2026: cont.calmar,
      annualTradesPerYear: cont.annualTurnoverTradesPerYear,
      roundTripCount2024To2026: cont.roundTripCount,
      winRatePct: cont.winRatePct,
      payoffRatio: cont.payoffRatio,
      profitFactor: cont.profitFactor,
      totalFeeWon: cont.totalFeeWon,
      totalSellTransactionTaxWon: cont.totalSellTransactionTaxWon,
      totalSlippageWon: cont.totalSlippageWon,
      totalTaxWon: cont.totalTaxWon,
      annualTaxableDividendIncomeWon: cont.annualTaxableDividendIncomeWon,
      monthlyReturns2024To2026: cont.monthlyReturns,
      capacity100M: cont.capacityAudit,
    },
    continuous2024To2026: cont,
    standaloneByYear: {
      '2023': y2023,
      '2024': y2024,
      '2025': y2025,
      '2026': y2026,
    },
  };
}

// ============================================================================
// Gate 2: Rolling Expanding Walk-Forward Out-of-Sample (OOS) Validator
// ============================================================================

export interface WalkForwardCandidateEntry<TParam> {
  readonly paramId: string;
  readonly paramSummary: string;
  readonly params: TParam;
  readonly strategy: MultiAssetStrategyDefinition;
  /** 구조적 Walk-Forward 용: 후보별 허용 유니버스 코드(예: 상이한 유동성 컷). 미지정 시 상위 `eligibleCodes` 사용. */
  readonly candidateEligibleCodes?: readonly string[];
  /** 구조적 Walk-Forward 용: 후보별 최소 진입 60일 중앙값 거래대금 오버라이드. */
  readonly minEntry60dMedianAdvWonOverride?: number;
}

export interface WalkForwardFoldResult {
  readonly foldIndex: 1 | 2 | 3;
  readonly trainFrom: string;
  readonly trainTo: string;
  readonly oosYear: 2024 | 2025 | 2026;
  readonly oosFrom: string;
  readonly oosTo: string;
  readonly selectedParamId: string;
  readonly selectedParamSummary: string;
  readonly trainCagrPct: number;
  readonly trainMddPct: number;
  readonly trainSharpe: number;
  readonly trainObjectiveScore: number;
  /** 연초 시계·현금 리셋 없는 2024~2026 연속 OOS 운용 기준 해당 연도 수익률 (%). */
  readonly oosReturnPct: number;
  /** 연초 리셋 없는 연속 OOS 운용 기준 해당 연도 연중 최대낙폭 (%). */
  readonly oosMddPct: number;
  readonly oosSharpe: number;
  readonly oosSortino: number;
  readonly oosRoundTripCount: number;
  /** 참고 진단용: 매년 1월 2일 시계(`stepCounter=0`)와 현금을 리셋해 독립 실행했을 때의 단일 연도 수익률 (%). */
  readonly standaloneAnnualResetOosReturnPct: number;
}

export interface WalkForwardOosReport {
  readonly familyLabel: string;
  readonly candidateGridSize: number;
  readonly trainStartFrom: string;
  readonly folds: readonly [WalkForwardFoldResult, WalkForwardFoldResult, WalkForwardFoldResult];
  /** 연초 시계·현금 리셋 없는 2024-01-02 ~ 2026-12-09 연속 OOS 운용 연도별·복리 성적 (정식 기준). */
  readonly stitchedOos2024Pct: number;
  readonly stitchedOos2025Pct: number;
  readonly stitchedOos2026Pct: number;
  readonly stitchedOosCagrPct: number;
  readonly stitchedOosTotalReturnPct: number;
  readonly stitchedOosMaxDrawdownPct: number;
  readonly stitchedOosSharpe: number;
  readonly passes40PctAll3OosYears: boolean;
  /** 참고 진단용: 연초 리밸런싱 시계 리셋(`stepCounter=0`) 체이닝 시 발생하는 위상 착시 CAGR (%). */
  readonly annualResetArtifactCagrPct: number;
}

/**
 * 사전 학습(Train) 구간 성과만으로 최적 후보를 동결 선택해 다음 해(Test OOS)를 단 1회 평가한다.
 * - Fold 1: Train `20221001..20231231` -> OOS `20240101..20241231`
 * - Fold 2: Train `20221001..20241231` -> OOS `20250101..20251231`
 * - Fold 3: Train `20221001..20251231` -> OOS `20260101..20261209`
 * - 연초(`1월 2일`)에 리밸런싱 주기 카운터(`stepCounter`)나 포트폴리오를 인위적으로 초기화·청산하지 않고,
 *   `2024-01-02 ~ 2026-12-09` 단일 연속 포트폴리오 위에서 각 연도 시작 시점에 사전 동결된 Fold 선택 규칙만 적용하여
 *   연초 시계 리셋 위상 착시를 원천 제거한다.
 */
export function runExpandingWalkForwardOos<TParam>(params: {
  familyLabel: string;
  dataset: ResearchDatasetCoreView;
  eligibleCodes: readonly string[];
  candidates: readonly WalkForwardCandidateEntry<TParam>[];
  costAndTax?: BacktestCostAndTaxConfig;
  trainFrom?: string;
}): WalkForwardOosReport {
  const { familyLabel, dataset, eligibleCodes, candidates } = params;
  if (candidates.length === 0) {
    throw new Error('Walk-Forward 후보 그리드가 비어 있습니다.');
  }
  const costAndTax = params.costAndTax ?? DEFAULT_REALISTIC_COST_CONFIG;
  const trainFrom = params.trainFrom ?? '20221001';

  const foldSpecs: readonly {
    foldIndex: 1 | 2 | 3;
    trainTo: string;
    oosYear: 2024 | 2025 | 2026;
    oosFrom: string;
    oosTo: string;
  }[] = [
    { foldIndex: 1, trainTo: '20231231', oosYear: 2024, oosFrom: '20240101', oosTo: '20241231' },
    { foldIndex: 2, trainTo: '20241231', oosYear: 2025, oosFrom: '20250101', oosTo: '20251231' },
    { foldIndex: 3, trainTo: '20251231', oosYear: 2026, oosFrom: '20260101', oosTo: '20261209' },
  ];

  // 사전 고정 목적함수: 위험조정 수익(Sharpe + Calmar)과 연간 성장률 균형, 과도한 낙폭(>25%) 패널티
  const computeTrainObjective = (sim: PortfolioSimulationResult): number => {
    const cappedCalmar = Math.min(5.0, Math.max(-2.0, sim.calmar));
    const mddPenalty = Math.max(0, sim.maxDrawdownPct - 25.0) * 0.06;
    return 0.45 * sim.sharpe + 0.35 * cappedCalmar + 0.015 * sim.cagrPct - mddPenalty;
  };

  interface SelectedFoldEntry {
    readonly spec: (typeof foldSpecs)[number];
    readonly bestCand: WalkForwardCandidateEntry<TParam>;
    readonly bestTrainSim: PortfolioSimulationResult;
    readonly bestObj: number;
    readonly standaloneResetSim: PortfolioSimulationResult;
  }
  const selectedFolds: SelectedFoldEntry[] = [];
  let runningAnnualResetEquity = costAndTax.initialCapitalWon;

  for (const spec of foldSpecs) {
    let bestCand = candidates[0];
    let bestTrainSim: PortfolioSimulationResult | null = null;
    let bestObj = -Infinity;

    for (const cand of candidates) {
      const candCost: BacktestCostAndTaxConfig =
        cand.minEntry60dMedianAdvWonOverride !== undefined
          ? { ...costAndTax, minEntry60dMedianAdvWon: cand.minEntry60dMedianAdvWonOverride }
          : costAndTax;
      const trainSim = runPortfolioSimulation({
        calendarDates: dataset.calendarDates,
        assetsByCode: dataset.allAssetsByCode,
        eligibleCodes: cand.candidateEligibleCodes ?? eligibleCodes,
        macro: dataset.macro,
        strategy: cand.strategy,
        evalFrom: trainFrom,
        evalTo: spec.trainTo,
        costAndTax: candCost,
        liquidateAtEnd: true,
      });
      const obj = computeTrainObjective(trainSim);
      if (obj > bestObj) {
        bestObj = obj;
        bestCand = cand;
        bestTrainSim = trainSim;
      }
    }

    const bestCost: BacktestCostAndTaxConfig =
      bestCand.minEntry60dMedianAdvWonOverride !== undefined
        ? { ...costAndTax, minEntry60dMedianAdvWon: bestCand.minEntry60dMedianAdvWonOverride }
        : costAndTax;
    const standaloneResetSim = runPortfolioSimulation({
      calendarDates: dataset.calendarDates,
      assetsByCode: dataset.allAssetsByCode,
      eligibleCodes: bestCand.candidateEligibleCodes ?? eligibleCodes,
      macro: dataset.macro,
      strategy: bestCand.strategy,
      evalFrom: spec.oosFrom,
      evalTo: spec.oosTo,
      costAndTax: bestCost,
      liquidateAtEnd: true,
    });

    let prevFoldEq = costAndTax.initialCapitalWon;
    for (const pt of standaloneResetSim.equityCurve) {
      const dailyRet = prevFoldEq > 0 ? pt.equityWon / prevFoldEq - 1 : 0;
      prevFoldEq = pt.equityWon;
      runningAnnualResetEquity = runningAnnualResetEquity * (1 + dailyRet);
    }

    selectedFolds.push({
      spec,
      bestCand,
      bestTrainSim: bestTrainSim!,
      bestObj,
      standaloneResetSim,
    });
  }

  // 연초 시계·포트폴리오 리셋 없는 단일 연속 OOS 시뮬레이션 (2024-01-02 ~ 2026-12-09)
  // - a3: 미래 폴드의 minEntry60dMedianAdvWonOverride를 전 기간에 일괄(Math.min) 적용하지 않고,
  //       당일 활성 폴드가 사전 학습 구간(Train)에서만 확정한 임계치를 MorningExecutionPlan 오버라이드로 전달한다.
  // - a4: 비활성 폴드 러너에는 공유 ctx.holdings 대신 빈 보유 맵을 전달해 보유 상태 오염을 차단하고,
  //       oosRoundTripCount도 연속 OOS 실행의 연도별 실제 라운드트립 수로 통일한다.
  const unionEligibleSet = new Set<string>();
  for (const sf of selectedFolds) {
    for (const c of sf.bestCand.candidateEligibleCodes ?? eligibleCodes) {
      unionEligibleSet.add(c);
    }
  }

  const continuousPiecewiseOosStrategy: MultiAssetStrategyDefinition = {
    id: 'wf_continuous_no_reset_oos',
    label: `${familyLabel} (연속 무리셋 OOS)`,
    axis: selectedFolds[0].bestCand.strategy.axis,
    tierScope: selectedFolds[0].bestCand.strategy.tierScope,
    allowsLeverageAndInverse: selectedFolds.some(
      (sf) => sf.bestCand.strategy.allowsLeverageAndInverse,
    ),
    createRunner: () => {
      const runnerByParamId = new Map<
        string,
        ReturnType<MultiAssetStrategyDefinition['createRunner']>
      >();
      const allowedSetByParamId = new Map<string, ReadonlySet<string>>();
      const latestWeightsByParamId = new Map<string, Record<string, number>>();
      for (const sf of selectedFolds) {
        if (!runnerByParamId.has(sf.bestCand.paramId)) {
          runnerByParamId.set(sf.bestCand.paramId, sf.bestCand.strategy.createRunner());
          allowedSetByParamId.set(
            sf.bestCand.paramId,
            new Set(sf.bestCand.candidateEligibleCodes ?? eligibleCodes),
          );
        }
      }

      let prevActiveParamId: string | null = null;
      const emptyHoldings: MorningDecisionContext['holdings'] = new Map();

      return (ctx: MorningDecisionContext): MorningExecutionPlan => {
        const activeFold =
          ctx.evalDate <= foldSpecs[0].oosTo
            ? selectedFolds[0]
            : ctx.evalDate <= foldSpecs[1].oosTo
              ? selectedFolds[1]
              : selectedFolds[2];
        const activeParamId = activeFold.bestCand.paramId;
        const activeMinAdvOverride =
          activeFold.bestCand.minEntry60dMedianAdvWonOverride !== undefined
            ? activeFold.bestCand.minEntry60dMedianAdvWonOverride
            : costAndTax.minEntry60dMedianAdvWon;

        // 모든 선택 후보 러너를 2024년 첫 거래일부터 매 거래일 연속 진행시켜 연초 stepCounter 리셋을 원천 차단하되,
        // 비활성 러너는 실제 포트폴리오 보유(ctx.holdings)를 열람하지 못하도록 빈 맵으로 격리한다.
        const planByParamId = new Map<string, MorningExecutionPlan>();
        for (const [paramId, runner] of runnerByParamId.entries()) {
          const allowed = allowedSetByParamId.get(paramId)!;
          const subPlan = runner({
            ...ctx,
            holdings: paramId === activeParamId ? ctx.holdings : emptyHoldings,
            eligibleCodes: [...allowed],
          });
          planByParamId.set(paramId, subPlan);
          if (subPlan.openTargetWeights !== null) {
            latestWeightsByParamId.set(paramId, { ...subPlan.openTargetWeights });
          }
        }

        const activePlan = planByParamId.get(activeParamId)!;
        const switchedModel = prevActiveParamId !== null && prevActiveParamId !== activeParamId;
        prevActiveParamId = activeParamId;

        if (switchedModel && activePlan.openTargetWeights === null) {
          const cachedWeights = latestWeightsByParamId.get(activeParamId);
          if (cachedWeights !== undefined) {
            return {
              ...activePlan,
              openTargetWeights: { ...cachedWeights },
              rebalanceBandAbs: 0.05,
              minEntry60dMedianAdvWonOverride: activeMinAdvOverride,
            };
          }
        }
        return {
          ...activePlan,
          minEntry60dMedianAdvWonOverride: activeMinAdvOverride,
        };
      };
    },
  };

  const continuousOosSim = runPortfolioSimulation({
    calendarDates: dataset.calendarDates,
    assetsByCode: dataset.allAssetsByCode,
    eligibleCodes: [...unionEligibleSet],
    macro: dataset.macro,
    strategy: continuousPiecewiseOosStrategy,
    evalFrom: foldSpecs[0].oosFrom,
    evalTo: foldSpecs[2].oosTo,
    costAndTax,
    liquidateAtEnd: true,
  });

  const foldResults: WalkForwardFoldResult[] = selectedFolds.map((sf) => {
    const yKey = String(sf.spec.oosYear);
    const ann = continuousOosSim.annualMetrics[yKey];
    return {
      foldIndex: sf.spec.foldIndex,
      trainFrom,
      trainTo: sf.spec.trainTo,
      oosYear: sf.spec.oosYear,
      oosFrom: sf.standaloneResetSim.evalFrom,
      oosTo: sf.standaloneResetSim.evalTo,
      selectedParamId: sf.bestCand.paramId,
      selectedParamSummary: sf.bestCand.paramSummary,
      trainCagrPct: sf.bestTrainSim.cagrPct,
      trainMddPct: sf.bestTrainSim.maxDrawdownPct,
      trainSharpe: sf.bestTrainSim.sharpe,
      trainObjectiveScore: sf.bestObj,
      oosReturnPct: ann?.returnPct ?? sf.standaloneResetSim.totalReturnPct,
      oosMddPct: ann?.maxDrawdownPct ?? sf.standaloneResetSim.maxDrawdownPct,
      oosSharpe: ann?.sharpe ?? sf.standaloneResetSim.sharpe,
      oosSortino: ann?.sortino ?? sf.standaloneResetSim.sortino,
      oosRoundTripCount: ann?.roundTripCount ?? sf.standaloneResetSim.roundTripCount,
      standaloneAnnualResetOosReturnPct: sf.standaloneResetSim.totalReturnPct,
    };
  });

  const firstOosDate = foldResults[0].oosFrom;
  const lastOosDate = foldResults[2].oosTo;
  const years =
    Math.max(1, ymdToEpochDays(lastOosDate) - ymdToEpochDays(firstOosDate) + 1) / 365.25;
  const resetArtifactMult = runningAnnualResetEquity / costAndTax.initialCapitalWon;
  const annualResetArtifactCagrPct = (Math.pow(resetArtifactMult, 1 / years) - 1) * 100;

  return {
    familyLabel,
    candidateGridSize: candidates.length,
    trainStartFrom: trainFrom,
    folds: [foldResults[0], foldResults[1], foldResults[2]],
    stitchedOos2024Pct: foldResults[0].oosReturnPct,
    stitchedOos2025Pct: foldResults[1].oosReturnPct,
    stitchedOos2026Pct: foldResults[2].oosReturnPct,
    stitchedOosCagrPct: continuousOosSim.cagrPct,
    stitchedOosTotalReturnPct: continuousOosSim.totalReturnPct,
    stitchedOosMaxDrawdownPct: continuousOosSim.maxDrawdownPct,
    stitchedOosSharpe: continuousOosSim.sharpe,
    passes40PctAll3OosYears:
      foldResults[0].oosReturnPct >= 40.0 &&
      foldResults[1].oosReturnPct >= 40.0 &&
      foldResults[2].oosReturnPct >= 40.0,
    annualResetArtifactCagrPct,
  };
}

// ============================================================================
// Gate 3: ±10% & ±20% Parameter Perturbation Plateau Test
// ============================================================================

export interface PerturbationNeighborResult {
  readonly perturbationId: string;
  readonly description: string;
  readonly return2024Pct: number;
  readonly return2025Pct: number;
  readonly return2026Pct: number;
  readonly min3YearPct: number;
  readonly cagr2024To2026Pct: number;
  readonly mdd2024To2026Pct: number;
  readonly sharpe2024To2026: number;
}

export interface DistributionQuantiles {
  readonly min: number;
  readonly p10: number;
  readonly p25: number;
  readonly median: number;
  readonly mean: number;
  readonly max: number;
}

export interface PerturbationPlateauReport {
  readonly baseStrategyLabel: string;
  readonly totalPerturbedNeighbors: number;
  readonly pass40PctAll3YearsCount: number;
  readonly pass40PctAll3YearsRatioPct: number;
  readonly pass35PctAll3YearsCount: number;
  readonly pass35PctAll3YearsRatioPct: number;
  readonly positiveAll3YearsRatioPct: number;
  readonly dist2024Pct: DistributionQuantiles;
  readonly dist2025Pct: DistributionQuantiles;
  readonly dist2026Pct: DistributionQuantiles;
  readonly distMin3YearPct: DistributionQuantiles;
  readonly distCagrPct: DistributionQuantiles;
  readonly distMddPct: DistributionQuantiles;
  readonly neighbors: readonly PerturbationNeighborResult[];
}

function calcQuantiles(values: readonly number[]): DistributionQuantiles {
  if (values.length === 0) {
    return { min: 0, p10: 0, p25: 0, median: 0, mean: 0, max: 0 };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const pick = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))];
  const mean = sorted.reduce((s, v) => s + v, 0) / sorted.length;
  return {
    min: sorted[0],
    p10: pick(0.1),
    p25: pick(0.25),
    median: pick(0.5),
    mean,
    max: sorted[sorted.length - 1],
  };
}

export function runPerturbationPlateauTest(params: {
  baseStrategyLabel: string;
  dataset: ResearchDatasetCoreView;
  eligibleCodes: readonly string[];
  neighborStrategies: readonly {
    readonly id: string;
    readonly description: string;
    readonly strategy: MultiAssetStrategyDefinition;
  }[];
  costAndTax?: BacktestCostAndTaxConfig;
}): PerturbationPlateauReport {
  const { baseStrategyLabel, dataset, eligibleCodes, neighborStrategies } = params;
  const costAndTax = params.costAndTax ?? DEFAULT_REALISTIC_COST_CONFIG;

  const neighbors: PerturbationNeighborResult[] = [];
  for (const n of neighborStrategies) {
    const { scorecard } = evaluateFourYearScorecard({
      dataset,
      strategy: n.strategy,
      eligibleCodes,
      costAndTax,
    });
    neighbors.push({
      perturbationId: n.id,
      description: n.description,
      return2024Pct: scorecard.continuous2024Pct,
      return2025Pct: scorecard.continuous2025Pct,
      return2026Pct: scorecard.continuous2026Pct,
      min3YearPct: scorecard.min3YearContinuousPct,
      cagr2024To2026Pct: scorecard.cagr2024To2026Pct,
      mdd2024To2026Pct: scorecard.maxDrawdown2024To2026Pct,
      sharpe2024To2026: scorecard.sharpe2024To2026,
    });
  }

  const total = neighbors.length;
  const pass40 = neighbors.filter((x) => x.min3YearPct >= 40.0).length;
  const pass35 = neighbors.filter((x) => x.min3YearPct >= 35.0).length;
  const passPos = neighbors.filter((x) => x.min3YearPct > 0).length;

  return {
    baseStrategyLabel,
    totalPerturbedNeighbors: total,
    pass40PctAll3YearsCount: pass40,
    pass40PctAll3YearsRatioPct: total > 0 ? (pass40 / total) * 100 : 0,
    pass35PctAll3YearsCount: pass35,
    pass35PctAll3YearsRatioPct: total > 0 ? (pass35 / total) * 100 : 0,
    positiveAll3YearsRatioPct: total > 0 ? (passPos / total) * 100 : 0,
    dist2024Pct: calcQuantiles(neighbors.map((x) => x.return2024Pct)),
    dist2025Pct: calcQuantiles(neighbors.map((x) => x.return2025Pct)),
    dist2026Pct: calcQuantiles(neighbors.map((x) => x.return2026Pct)),
    distMin3YearPct: calcQuantiles(neighbors.map((x) => x.min3YearPct)),
    distCagrPct: calcQuantiles(neighbors.map((x) => x.cagr2024To2026Pct)),
    distMddPct: calcQuantiles(neighbors.map((x) => x.mdd2024To2026Pct)),
    neighbors,
  };
}

// ============================================================================
// Slippage (5 / 10 / 15 bps) × Tax (Pretax / ISA 9.9% / General 15.4%) × Capacity (1억 / 5억) Matrix
// ============================================================================

export interface FrictionTaxSensitivityRow {
  readonly slippageBps: 5 | 10 | 15;
  readonly taxMode: TaxAccountingMode;
  readonly return2023Pct: number;
  readonly standalone2024Pct: number;
  readonly standalone2025Pct: number;
  readonly standalone2026Pct: number;
  readonly continuous2024Pct: number;
  readonly continuous2025Pct: number;
  readonly continuous2026Pct: number;
  readonly cagr2024To2026Pct: number;
  readonly mdd2024To2026Pct: number;
  readonly sharpe2024To2026: number;
  readonly totalTaxWon: number;
  readonly totalSellTransactionTaxWon: number;
  readonly totalFrictionPlusTaxWon: number;
  readonly annualTaxableDividendIncomeWon: Readonly<Record<string, number>>;
  readonly passes40PctAll3YearsContinuous: boolean;
  readonly passes40PctAll3YearsStandalone: boolean;
}

export function evaluateFrictionTaxAndCapacityMatrix(params: {
  dataset: ResearchDatasetCoreView;
  strategy: MultiAssetStrategyDefinition;
  eligibleCodes: readonly string[];
  minEntry60dMedianAdvWon?: number;
  enforceAdvCapacityCap?: boolean;
}): {
  sensitivityRows: readonly FrictionTaxSensitivityRow[];
  capacity100M: CapacityAuditSummary;
  capacity500M: CapacityAuditSummary;
} {
  const { dataset, strategy, eligibleCodes } = params;
  const minAdv60 = params.minEntry60dMedianAdvWon ?? 2_000_000_000;
  const enforceCap = params.enforceAdvCapacityCap ?? true;
  const slippages: readonly (5 | 10 | 15)[] = [5, 10, 15];
  const taxModes: readonly TaxAccountingMode[] = [
    'pretax',
    'isa_9_9',
    'general_15_4',
    'general_comp_26_4',
    'general_comp_38_5',
  ];

  const rows: FrictionTaxSensitivityRow[] = [];
  let cap100M: CapacityAuditSummary | null = null;

  for (const slippageBps of slippages) {
    for (const taxMode of taxModes) {
      const { scorecard, continuous2024To2026 } = evaluateFourYearScorecard({
        dataset,
        strategy,
        eligibleCodes,
        costAndTax: {
          initialCapitalWon: 100_000_000,
          feeBps: 2,
          slippageBps,
          adverseEtfTickRounding: true,
          taxMode,
          isaLifetimeExemptionWon: 2_000_000,
          enforceAdvCapacityCap: enforceCap,
          maxOrderPctOf20dMedianAdv: 1.0,
          minEntry60dMedianAdvWon: minAdv60,
        },
      });
      if (slippageBps === 5 && taxMode === 'pretax') {
        cap100M = continuous2024To2026.capacityAudit;
      }
      rows.push({
        slippageBps,
        taxMode,
        return2023Pct: scorecard.return2023Pct,
        standalone2024Pct: scorecard.standalone2024Pct,
        standalone2025Pct: scorecard.standalone2025Pct,
        standalone2026Pct: scorecard.standalone2026Pct,
        continuous2024Pct: scorecard.continuous2024Pct,
        continuous2025Pct: scorecard.continuous2025Pct,
        continuous2026Pct: scorecard.continuous2026Pct,
        cagr2024To2026Pct: scorecard.cagr2024To2026Pct,
        mdd2024To2026Pct: scorecard.maxDrawdown2024To2026Pct,
        sharpe2024To2026: scorecard.sharpe2024To2026,
        totalTaxWon: scorecard.totalTaxWon,
        totalSellTransactionTaxWon: scorecard.totalSellTransactionTaxWon,
        totalFrictionPlusTaxWon:
          scorecard.totalFeeWon +
          scorecard.totalSellTransactionTaxWon +
          scorecard.totalSlippageWon +
          scorecard.totalTaxWon,
        annualTaxableDividendIncomeWon: scorecard.annualTaxableDividendIncomeWon,
        passes40PctAll3YearsContinuous: scorecard.passes40PctAll3YearsContinuous,
        passes40PctAll3YearsStandalone: scorecard.passes40PctAll3YearsStandalone,
      });
    }
  }

  // 5억 원 용량 감사
  const sim500M = runPortfolioSimulation({
    calendarDates: dataset.calendarDates,
    assetsByCode: dataset.allAssetsByCode,
    eligibleCodes,
    macro: dataset.macro,
    strategy,
    evalFrom: '20240101',
    evalTo: '20261209',
    costAndTax: {
      initialCapitalWon: 500_000_000,
      feeBps: 2,
      slippageBps: 5,
      adverseEtfTickRounding: true,
      taxMode: 'pretax',
      enforceAdvCapacityCap: enforceCap,
      maxOrderPctOf20dMedianAdv: 1.0,
      minEntry60dMedianAdvWon: minAdv60,
    },
    liquidateAtEnd: true,
  });

  return {
    sensitivityRows: rows,
    capacity100M: cap100M!,
    capacity500M: sim500M.capacityAudit,
  };
}

export interface SignalLagAuditResult {
  readonly strategyId: string;
  readonly label: string;
  readonly lag0: {
    readonly r2023: number;
    readonly r2024: number;
    readonly r2025: number;
    readonly r2026: number;
    readonly min3Year: number;
    readonly cagr: number;
    readonly mdd: number;
    readonly sharpe: number;
  };
  readonly lag1Day: {
    readonly r2023: number;
    readonly r2024: number;
    readonly r2025: number;
    readonly r2026: number;
    readonly min3Year: number;
    readonly cagr: number;
    readonly mdd: number;
    readonly sharpe: number;
  };
}

/** `T-1 -> T 시가`(0일 지연) vs `T-2 -> T 시가`(1일 신호 지연) 경로 의존성 비교 검증기. */
export function evaluateSignalLagAudit(params: {
  dataset: ResearchDatasetCoreView;
  strategy: MultiAssetStrategyDefinition;
  eligibleCodes: readonly string[];
  baseCostAndTax?: BacktestCostAndTaxConfig;
}): SignalLagAuditResult {
  const base = params.baseCostAndTax ?? DEFAULT_REALISTIC_COST_CONFIG;
  const s0 = evaluateFourYearScorecard({
    dataset: params.dataset,
    strategy: params.strategy,
    eligibleCodes: params.eligibleCodes,
    costAndTax: { ...base, signalLagDays: 0 },
  }).scorecard;
  const s1 = evaluateFourYearScorecard({
    dataset: params.dataset,
    strategy: params.strategy,
    eligibleCodes: params.eligibleCodes,
    costAndTax: { ...base, signalLagDays: 1 },
  }).scorecard;

  return {
    strategyId: params.strategy.id,
    label: params.strategy.label,
    lag0: {
      r2023: s0.return2023Pct,
      r2024: s0.continuous2024Pct,
      r2025: s0.continuous2025Pct,
      r2026: s0.continuous2026Pct,
      min3Year: s0.min3YearContinuousPct,
      cagr: s0.cagr2024To2026Pct,
      mdd: s0.maxDrawdown2024To2026Pct,
      sharpe: s0.sharpe2024To2026,
    },
    lag1Day: {
      r2023: s1.return2023Pct,
      r2024: s1.continuous2024Pct,
      r2025: s1.continuous2025Pct,
      r2026: s1.continuous2026Pct,
      min3Year: s1.min3YearContinuousPct,
      cagr: s1.cagr2024To2026Pct,
      mdd: s1.maxDrawdown2024To2026Pct,
      sharpe: s1.sharpe2024To2026,
    },
  };
}

export interface RebalancePhaseOffsetRow {
  readonly offset: number;
  readonly return2024Pct: number;
  readonly return2025Pct: number;
  readonly return2026Pct: number;
  readonly min3YearPct: number;
  readonly cagr2024To2026Pct: number;
  readonly mdd2024To2026Pct: number;
  readonly sharpe2024To2026: number;
}

export interface RebalancePhaseSensitivityReport {
  readonly label: string;
  readonly periodDays: number;
  readonly offset0CagrPct: number;
  readonly minCagrPct: number;
  readonly medianCagrPct: number;
  readonly meanCagrPct: number;
  readonly maxCagrPct: number;
  readonly median2024Pct: number;
  readonly median2025Pct: number;
  readonly median2026Pct: number;
  readonly medianMin3YearPct: number;
  readonly minMddPct: number;
  readonly medianMddPct: number;
  readonly maxMddPct: number;
  readonly pass40All3YearsCount: number;
  readonly rows: readonly RebalancePhaseOffsetRow[];
}

function exactStatisticalMedian(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * 주간(5거래일, offset 0..4) 또는 격주(10거래일, offset 0..9) 리밸런싱 요일·위상 전수 민감도 평가기.
 */
export function evaluateRebalancePhaseSensitivity(params: {
  label: string;
  periodDays: number;
  dataset: ResearchDatasetCoreView;
  eligibleCodes: readonly string[];
  buildStrategyAtOffset: (offset: number) => MultiAssetStrategyDefinition;
  costAndTax?: BacktestCostAndTaxConfig;
}): RebalancePhaseSensitivityReport {
  const { label, periodDays, dataset, eligibleCodes, buildStrategyAtOffset } = params;
  const costAndTax = params.costAndTax ?? DEFAULT_REALISTIC_COST_CONFIG;
  const rows: RebalancePhaseOffsetRow[] = [];

  for (let offset = 0; offset < periodDays; offset++) {
    const { scorecard } = evaluateFourYearScorecard({
      dataset,
      strategy: buildStrategyAtOffset(offset),
      eligibleCodes,
      costAndTax,
    });
    rows.push({
      offset,
      return2024Pct: scorecard.continuous2024Pct,
      return2025Pct: scorecard.continuous2025Pct,
      return2026Pct: scorecard.continuous2026Pct,
      min3YearPct: scorecard.min3YearContinuousPct,
      cagr2024To2026Pct: scorecard.cagr2024To2026Pct,
      mdd2024To2026Pct: scorecard.maxDrawdown2024To2026Pct,
      sharpe2024To2026: scorecard.sharpe2024To2026,
    });
  }

  const cagrs = rows.map((r) => r.cagr2024To2026Pct);
  const sortedCagrs = [...cagrs].sort((a, b) => a - b);
  const mdds = rows.map((r) => r.mdd2024To2026Pct);
  const sortedMdds = [...mdds].sort((a, b) => a - b);
  const meanCagr = cagrs.reduce((s, v) => s + v, 0) / Math.max(1, cagrs.length);

  return {
    label,
    periodDays,
    offset0CagrPct: rows[0]?.cagr2024To2026Pct ?? 0,
    minCagrPct: sortedCagrs[0] ?? 0,
    medianCagrPct: exactStatisticalMedian(cagrs),
    meanCagrPct: meanCagr,
    maxCagrPct: sortedCagrs[sortedCagrs.length - 1] ?? 0,
    median2024Pct: exactStatisticalMedian(rows.map((r) => r.return2024Pct)),
    median2025Pct: exactStatisticalMedian(rows.map((r) => r.return2025Pct)),
    median2026Pct: exactStatisticalMedian(rows.map((r) => r.return2026Pct)),
    medianMin3YearPct: exactStatisticalMedian(rows.map((r) => r.min3YearPct)),
    minMddPct: sortedMdds[0] ?? 0,
    medianMddPct: exactStatisticalMedian(mdds),
    maxMddPct: sortedMdds[sortedMdds.length - 1] ?? 0,
    pass40All3YearsCount: rows.filter((r) => r.min3YearPct >= 40.0).length,
    rows,
  };
}
