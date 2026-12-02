/**
 * 시간축 검증 분할(Expanding Purged Walk-Forward · CPCV 진단) 및
 * 단일 승격 가드(PromotionGuard) 모듈.
 *
 * - 모든 분할은 전 종목 동일 거래일 경계를 공유한다.
 * - 학습 끝단에서 purgeBars(레이블·보유 수평)를 제거하고, OOS 시작 전 embargoBars를 띄워 누수를 차단한다.
 * - PromotionGuard는 오직 observed_daily_adjusted >= 756거래일(학습>=630 + 봉인 Holdout>=126)에서만
 *   승격을 허용하며, Plane L 영구 잠금 원칙에 따라 recommendedStage는 최대 'paper_probation'까지만 반환한다.
 */
import { computeDeflatedSharpeRatio, computeDrawdownAndCvar } from './metrics.ts';
import { genomeWarmup } from './signals.ts';
import { simulateStrategy } from './simulator.ts';
import type {
  CpcvDiagnosticReport,
  FrictionConfig,
  PromotionGuardInput,
  PromotionRejectionCode,
  PromotionVerdict,
  StrategyGenomeV1,
  UniverseSeries,
  WalkForwardFold,
  WalkForwardFoldResult,
  WalkForwardReport,
} from './types.ts';

/** Expanding Purged Walk-Forward 구성 옵션. */
export interface WalkForwardConfig {
  minTrainBars: number;
  testBars: number;
  stepBars?: number;
  purgeBars: number;
  embargoBars: number;
  /** 봉인 Holdout 구간 길이(마지막 holdoutBars는 Walk-Forward에서 완전 제외). */
  holdoutBars?: number;
}

/**
 * 전 종목 공통 거래일 배열을 기준으로 Expanding Purged Walk-Forward 폴드 경계를 생성한다.
 */
export function buildExpandingPurgedWalkForward(
  dates: readonly string[],
  config: WalkForwardConfig,
): { folds: WalkForwardFold[]; holdoutStart: number; holdoutEnd: number } {
  const totalBars = dates.length;
  const holdoutBars = Math.max(0, Math.floor(config.holdoutBars ?? 0));
  const inSampleEnd = totalBars - holdoutBars;
  const minTrain = Math.max(1, Math.floor(config.minTrainBars));
  const testBars = Math.max(1, Math.floor(config.testBars));
  const stepBars = Math.max(1, Math.floor(config.stepBars ?? testBars));
  const purgeBars = Math.max(0, Math.floor(config.purgeBars));
  const embargoBars = Math.max(0, Math.floor(config.embargoBars));

  const folds: WalkForwardFold[] = [];
  let rawTrainEnd = minTrain;
  let foldIndex = 0;

  while (rawTrainEnd + embargoBars + testBars <= inSampleEnd) {
    const trainStart = 0;
    const trainEnd = Math.max(trainStart + 1, rawTrainEnd - purgeBars);
    const purgeStart = trainEnd;
    const purgeEnd = rawTrainEnd;
    const embargoStart = rawTrainEnd;
    const embargoEnd = rawTrainEnd + embargoBars;
    const testStart = embargoEnd;
    const testEnd = Math.min(inSampleEnd, testStart + testBars);

    if (trainEnd > trainStart && testEnd > testStart) {
      folds.push({
        foldIndex,
        trainStart,
        trainEnd,
        purgeStart,
        purgeEnd,
        embargoStart,
        embargoEnd,
        testStart,
        testEnd,
        trainStartDate: dates[trainStart],
        trainEndDate: dates[trainEnd - 1],
        testStartDate: dates[testStart],
        testEndDate: dates[testEnd - 1],
      });
      foldIndex += 1;
    }
    rawTrainEnd += stepBars;
  }

  return {
    folds,
    holdoutStart: inSampleEnd,
    holdoutEnd: totalBars,
  };
}

/**
 * 유니버스 시계열을 전 종목 동일 거래일 인덱스 범위 [start, end)로 안전하게 절단한다.
 */
export function sliceUniverseByIndex(
  universe: UniverseSeries,
  start: number,
  end: number,
): UniverseSeries {
  const s = Math.max(0, Math.floor(start));
  const e = Math.min(universe.dates.length, Math.floor(end));
  return {
    ...universe,
    dates: universe.dates.slice(s, e),
    assets: universe.assets.map((asset) => ({
      ...asset,
      bars: asset.bars.slice(s, e),
    })),
  };
}

/**
 * Expanding Purged Walk-Forward의 각 OOS 폴드에서 전략을 평가하고 폴드별·집계 OOS 성과를 반환한다.
 * 각 폴드 시뮬레이션은 OOS 종료 시점까지만 절단한 데이터(미래 OOS 이후 구간 물리적 제거)에서
 * 필요한 최소 워밍업만 선행 실행하고, 성과 지표는 순수 OOS 창 [testStart, testEnd)에서만 집계한다.
 */
export function runWalkForwardEvaluation(
  universe: UniverseSeries,
  genome: StrategyGenomeV1,
  wfConfig: WalkForwardConfig,
  simParams: { initialCapital: number; friction?: Partial<FrictionConfig> },
): WalkForwardReport {
  const { folds, holdoutStart, holdoutEnd } = buildExpandingPurgedWalkForward(universe.dates, wfConfig);
  const warmup = genomeWarmup(genome);
  const foldResults: WalkForwardFoldResult[] = [];
  const combinedOosReturns: number[] = [];

  for (const fold of folds) {
    const prefixStart = Math.max(0, fold.testStart - warmup - 1);
    const foldSlice = sliceUniverseByIndex(universe, prefixStart, fold.testEnd);
    const localEvalStart = fold.testStart - prefixStart;
    if (foldSlice.dates.length <= warmup) continue;

    const sim = simulateStrategy(foldSlice, genome, {
      initialCapital: simParams.initialCapital,
      friction: simParams.friction,
      evalStartIndex: localEvalStart,
    });

    const stats = computeDrawdownAndCvar(sim.dailyReturns);
    const dsrOut = computeDeflatedSharpeRatio({ dailyReturns: sim.dailyReturns, numTrials: 1 });
    const oosTrades = sim.trades.filter((tr) => tr.bar >= localEvalStart).length;

    foldResults.push({
      fold,
      oosReturnPct: stats.totalReturnPct,
      oosSharpe: dsrOut.annualizedSharpe,
      oosMaxDrawdown: stats.maxDrawdown,
      oosCvar95: stats.cvar95,
      oosTrades,
      positive: stats.totalReturnPct > 0,
      dailyReturns: [...sim.dailyReturns],
    });
    for (const r of sim.dailyReturns) combinedOosReturns.push(r);
  }

  const positiveCount = foldResults.filter((f) => f.positive).length;
  const oosPositiveFoldRatio = foldResults.length > 0 ? positiveCount / foldResults.length : 0;
  const returns = foldResults.map((f) => f.oosReturnPct);
  const meanOosReturnPct =
    returns.length > 0 ? returns.reduce((s, v) => s + v, 0) / returns.length : 0;
  const sorted = [...returns].sort((a, b) => a - b);
  const medianOosReturnPct =
    sorted.length === 0
      ? 0
      : sorted.length % 2 === 1
        ? sorted[Math.floor(sorted.length / 2)]
        : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;

  return {
    folds: foldResults,
    holdoutStart,
    holdoutEnd,
    oosPositiveFoldRatio,
    meanOosReturnPct,
    medianOosReturnPct,
    combinedOosReturns,
  };
}

/**
 * 조합 생성기 C(n, k) (CPCV 진단 분할용).
 */
function combinations(n: number, k: number): number[][] {
  const out: number[][] = [];
  const current: number[] = [];
  const dfs = (start: number) => {
    if (current.length === k) {
      out.push([...current]);
      return;
    }
    for (let i = start; i <= n - (k - current.length); i++) {
      current.push(i);
      dfs(i + 1);
      current.pop();
    }
  };
  dfs(0);
  return out;
}

/**
 * CPCV(Combinatorial Purged Cross-Validation) 진단 전용 분할 평가 함수.
 * 반환 객체에 kind: 'diagnostic_cpcv'를 명시해 Walk-Forward 승격 기준과 엄격히 구분한다.
 */
export function runCpcvDiagnostic(
  dailyReturns: readonly number[],
  options: { nGroups?: number; kTestGroups?: number; purgeBars?: number; embargoBars?: number } = {},
): CpcvDiagnosticReport {
  const nGroups = Math.max(4, Math.min(10, Math.floor(options.nGroups ?? 6)));
  const kTestGroups = Math.max(1, Math.min(nGroups - 2, Math.floor(options.kTestGroups ?? 2)));
  const purgeBars = Math.max(0, Math.floor(options.purgeBars ?? 5));
  const embargoBars = Math.max(0, Math.floor(options.embargoBars ?? 5));
  const n = dailyReturns.length;

  const groupSize = Math.floor(n / nGroups);
  if (groupSize < 5) {
    return {
      kind: 'diagnostic_cpcv',
      nGroups,
      kTestGroups,
      totalPaths: 0,
      purgeBars,
      embargoBars,
      meanOosSharpe: 0,
      negativeOosRatio: 1,
      pboProxy: 1,
      pathSharpes: [],
    };
  }

  const combos = combinations(nGroups, kTestGroups);
  const pathSharpes: number[] = [];

  for (const testGroups of combos) {
    const oosSlice: number[] = [];
    for (const g of testGroups) {
      const start = g * groupSize + (g > 0 ? embargoBars : 0);
      const end = Math.min(n, (g + 1) * groupSize - (g < nGroups - 1 ? purgeBars : 0));
      for (let i = start; i < end; i++) {
        if (i >= 0 && i < n) oosSlice.push(dailyReturns[i]);
      }
    }
    const dsr = computeDeflatedSharpeRatio({ dailyReturns: oosSlice, numTrials: 1 });
    pathSharpes.push(dsr.annualizedSharpe);
  }

  const meanOosSharpe =
    pathSharpes.length > 0 ? pathSharpes.reduce((s, v) => s + v, 0) / pathSharpes.length : 0;
  const negativeCount = pathSharpes.filter((s) => s <= 0).length;
  const negativeOosRatio = pathSharpes.length > 0 ? negativeCount / pathSharpes.length : 1;

  return {
    kind: 'diagnostic_cpcv',
    nGroups,
    kTestGroups,
    totalPaths: pathSharpes.length,
    purgeBars,
    embargoBars,
    meanOosSharpe,
    negativeOosRatio,
    pboProxy: negativeOosRatio,
    pathSharpes,
  };
}

/**
 * 단일 승격 가드(PromotionGuard): 연구 전략이 KIS 모의 시범(paper_probation) 후보로
 * 승격 가능한지 모든 데이터 등급·표본·통계·스트레스·안전 조건을 검증한다.
 */
export function evaluatePromotionGuard(input: PromotionGuardInput): PromotionVerdict {
  const reasons: PromotionRejectionCode[] = [];

  // 1. 데이터셋 등급 판정(observed_daily_adjusted 외 영구 승격 불가)
  if (input.datasetKind === 'synthetic_regime_benchmark') {
    reasons.push('SYNTHETIC_NOT_PROMOTABLE');
  } else if (input.datasetKind === 'observed_daily_raw') {
    reasons.push('RAW_NOT_PROMOTABLE');
  } else if (input.datasetKind === 'demo_sine_fixture') {
    reasons.push('DEMO_FIXTURE_NOT_PROMOTABLE');
  }

  // 2. 거래일 표본 충분성(252 미만 INSUFFICIENT_DATA, 252..755 또는 train<630 / holdout<126은 INSUFFICIENT_FOR_PROMOTION)
  if (!Number.isFinite(input.tradingDays) || input.tradingDays < 252) {
    reasons.push('INSUFFICIENT_DATA');
  } else if (
    input.tradingDays < 756 ||
    !Number.isFinite(input.trainDays) ||
    input.trainDays < 630 ||
    !Number.isFinite(input.holdoutDays) ||
    input.holdoutDays < 126
  ) {
    reasons.push('INSUFFICIENT_FOR_PROMOTION');
  }

  // 3. 원주가 체결·호가 근거 검증 및 긴급정지(riskHalted) 검증
  if (input.rawExecutionCheckPassed !== true) {
    reasons.push('MISSING_RAW_EXECUTION_BASIS');
  }
  if (input.riskHalted === true) {
    reasons.push('HALTED_BLOCKED');
  }
  if (input.hardGatesPassed !== true) {
    reasons.push('HARD_GATES_FAILED');
  }

  // 4. 누적 시행 횟수 기반 DSR 및 OOS 폴드 안정성 검증
  if (!Number.isFinite(input.dsrCumulative) || input.dsrCumulative < 0.95) {
    reasons.push('LOW_DSR_CUMULATIVE');
  }
  if (!Number.isFinite(input.oosPositiveFoldRatio) || input.oosPositiveFoldRatio < 0.6) {
    reasons.push('LOW_OOS_POSITIVE_FOLD_RATIO');
  }

  // 5. 최소 활동성 및 비용×2 스트레스 검증
  const minRoundTrips = input.minRoundTrips ?? 10;
  const minTradeDays = input.minTradeDays ?? 10;
  const minExposure = input.minExposure ?? 0.05;
  if (!Number.isFinite(input.independentRoundTrips) || input.independentRoundTrips < minRoundTrips) {
    reasons.push('MIN_ROUND_TRIPS');
  }
  if (!Number.isFinite(input.distinctTradeDays) || input.distinctTradeDays < minTradeDays) {
    reasons.push('MIN_TRADE_DAYS');
  }
  if (!Number.isFinite(input.timeWeightedExposure) || input.timeWeightedExposure < minExposure) {
    reasons.push('MIN_EXPOSURE');
  }
  if (!Number.isFinite(input.stress2xExpectedReturnPct) || input.stress2xExpectedReturnPct <= 0) {
    reasons.push('FAILED_2X_COST_STRESS');
  }

  const eligible = reasons.length === 0;
  return {
    eligible,
    recommendedStage: eligible ? 'paper_probation' : 'research',
    reasons,
    primaryReason: reasons[0] ?? null,
    nBudget: Math.max(1, Math.floor(input.nBudget)),
    nCumulative: Math.max(1, Math.floor(input.nCumulative)),
    dsrBudget: input.dsrBudget,
    dsrCumulative: input.dsrCumulative,
  };
}
