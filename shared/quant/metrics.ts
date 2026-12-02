/**
 * 성과·위험 지표, Bailey & López de Prado PSR/DSR, 6대 불변 스칼라 점수(MetricVector6),
 * 및 C군 안전 Hard Gate 평가 모듈.
 *
 * - 비정규 수익률 분포(표본 왜도 γ3, 일반 첨도 γ4 — 정규분포 = 3)를 반영한 Sharpe 표준오차를 사용한다.
 * - 독립 왕복 거래(independentRoundTrips)는 동일 포지션 분할 주문을 합산해 0 → >0 → 0 단위로만 카운트한다.
 * - Hard Gate가 1건이라도 실패하면 6대 메트릭 키를 누락하지 않고 모두 0으로 출력한다(METRIC_SET_CHANGED 방지).
 */
import type {
  EvaluationResult,
  HardGateFailureCode,
  MetricVector6,
  PerformanceMetrics,
  SimulationResult,
  TradeRecord,
} from './types.ts';

/** 오일러-마스케로니 상수 γ. */
const EULER_MASCHERONI = 0.5772156649015329;

/** 6대 불변 MetricVector6 가중치(합 = 1.00). */
export const METRIC_VECTOR_WEIGHTS: Readonly<MetricVector6> = {
  dsrQuality: 0.25,
  netEdgeQuality: 0.20,
  tailRiskQuality: 0.20,
  stressRobustQuality: 0.15,
  stabilityQuality: 0.10,
  activityParsimonyQuality: 0.10,
};

/** Hard Gate 실패 시 출력하는 0 채움 6대 메트릭 벡터. */
export const ZERO_METRIC_VECTOR: Readonly<MetricVector6> = {
  dsrQuality: 0,
  netEdgeQuality: 0,
  tailRiskQuality: 0,
  stressRobustQuality: 0,
  stabilityQuality: 0,
  activityParsimonyQuality: 0,
};

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function sigmoid(x: number): number {
  if (!Number.isFinite(x)) return 0.5;
  if (x >= 20) return 1;
  if (x <= -20) return 0;
  return 1 / (1 + Math.exp(-x));
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

/**
 * 표준정규 누적분포함수 Φ(z)를 고정밀 다항 근사(Abramowitz & Stegun 7.1.26)로 계산한다.
 */
export function normalCdf(z: number): number {
  if (!Number.isFinite(z)) return z > 0 ? 1 : 0;
  if (z <= -10) return 0;
  if (z >= 10) return 1;
  const sign = z < 0 ? -1 : 1;
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const poly =
    t *
    (0.254829592 +
      t *
        (-0.284496736 +
          t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
  const erfVal = 1 - poly * Math.exp(-x * x);
  return 0.5 * (1 + sign * erfVal);
}

/**
 * 표준정규 역누적분포함수 Φ⁻¹(p)를 Acklam 유리함수 근사(최대 오차 < 1.15e-9)로 계산한다.
 */
export function normalInvCdf(p: number): number {
  if (!Number.isFinite(p) || p <= 0) return -8;
  if (p >= 1) return 8;
  const a1 = -3.969683028665376e1;
  const a2 = 2.209460984245205e2;
  const a3 = -2.759285104469687e2;
  const a4 = 1.383577518672690e2;
  const a5 = -3.066479806614716e1;
  const a6 = 2.506628277459239e0;

  const b1 = -5.447609879822406e1;
  const b2 = 1.615858368580409e2;
  const b3 = -1.556989798598866e2;
  const b4 = 6.680131188771972e1;
  const b5 = -1.328068155288572e1;

  const c1 = -7.784894002430293e-3;
  const c2 = -3.223964580411365e-1;
  const c3 = -2.400758277161838e0;
  const c4 = -2.549732539343734e0;
  const c5 = 4.374664141464968e0;
  const c6 = 2.938163982698783e0;

  const d1 = 7.784695709041462e-3;
  const d2 = 3.224671290700398e-1;
  const d3 = 2.445134137142996e0;
  const d4 = 3.754408661907416e0;

  const pLow = 0.02425;
  const pHigh = 1 - pLow;

  if (p < pLow) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (
      (((((c1 * q + c2) * q + c3) * q + c4) * q + c5) * q + c6) /
      ((((d1 * q + d2) * q + d3) * q + d4) * q + 1)
    );
  }
  if (p <= pHigh) {
    const q = p - 0.5;
    const r = q * q;
    return (
      ((((((a1 * r + a2) * r + a3) * r + a4) * r + a5) * r + a6) * q) /
      (((((b1 * r + b2) * r + b3) * r + b4) * r + b5) * r + 1)
    );
  }
  const q = Math.sqrt(-2 * Math.log(1 - p));
  return -(
    (((((c1 * q + c2) * q + c3) * q + c4) * q + c5) * q + c6) /
    ((((d1 * q + d2) * q + d3) * q + d4) * q + 1)
  );
}

/**
 * 수익률 표본의 평균·표준편차·표본 왜도(γ3)·일반 첨도(γ4, 정규분포=3)를 계산한다.
 */
export function computeReturnMoments(returns: readonly number[]): {
  n: number;
  mean: number;
  std: number;
  skewness: number;
  /** 일반 첨도(정규분포 = 3). */
  kurtosis: number;
} {
  const n = returns.length;
  if (n === 0) return { n: 0, mean: 0, std: 0, skewness: 0, kurtosis: 3 };
  let sum = 0;
  for (let i = 0; i < n; i++) sum += returns[i];
  const mean = sum / n;
  if (n < 2) return { n, mean, std: 0, skewness: 0, kurtosis: 3 };

  let m2 = 0;
  let m3 = 0;
  let m4 = 0;
  for (let i = 0; i < n; i++) {
    const d = returns[i] - mean;
    const d2 = d * d;
    m2 += d2;
    m3 += d2 * d;
    m4 += d2 * d2;
  }
  const sampleVar = m2 / (n - 1);
  const std = Math.sqrt(Math.max(0, sampleVar));
  const popStd = Math.sqrt(Math.max(0, m2 / n));
  if (popStd <= 1e-12) {
    return { n, mean, std, skewness: 0, kurtosis: 3 };
  }
  const skewness = m3 / n / Math.pow(popStd, 3);
  const kurtosis = m4 / n / Math.pow(popStd, 4);
  return { n, mean, std, skewness, kurtosis };
}

/**
 * Bailey & López de Prado(2012) 비정규 보정 Probabilistic Sharpe Ratio(PSR)를 계산한다.
 * @param srObserved 관측 비연율화(일간) 샤프 비율
 * @param srBenchmark 기준 비연율화(일간) 샤프 비율(SR*)
 * @param sampleSize 수익률 표본 수 T
 * @param skewness 표본 왜도 γ3
 * @param kurtosis 일반 첨도 γ4(정규분포 = 3)
 */
export function computeProbabilisticSharpeRatio(
  srObserved: number,
  srBenchmark: number,
  sampleSize: number,
  skewness: number,
  kurtosis: number,
): number {
  if (
    sampleSize < 3 ||
    !Number.isFinite(srObserved) ||
    !Number.isFinite(srBenchmark) ||
    !Number.isFinite(skewness) ||
    !Number.isFinite(kurtosis)
  ) {
    return 0;
  }
  const numeratorVar = 1 - skewness * srObserved + ((kurtosis - 1) / 4) * srObserved * srObserved;
  const se = Math.sqrt(Math.max(1e-12, numeratorVar) / (sampleSize - 1));
  const z = (srObserved - srBenchmark) / se;
  return normalCdf(z);
}

/**
 * 시행 횟수 N과 시행 간 일간 샤프 분산 V에서 기대 최대 샤프 비율 SR*을 계산한다.
 * Bailey & López de Prado(2014) 공식:
 * SR* = sqrt(V) * ((1 - γ) * Φ⁻¹(1 - 1/N) + γ * Φ⁻¹(1 - 1/(N*e)))
 */
export function computeExpectedMaxSharpe(numTrials: number, trialsVarianceDaily: number): number {
  const n = Math.floor(numTrials);
  if (n <= 1 || !Number.isFinite(trialsVarianceDaily) || trialsVarianceDaily <= 0) return 0;
  const p1 = Math.min(1 - 1e-12, Math.max(0.5, 1 - 1 / n));
  const p2 = Math.min(1 - 1e-12, Math.max(0.5, 1 - 1 / (n * Math.E)));
  const term = (1 - EULER_MASCHERONI) * normalInvCdf(p1) + EULER_MASCHERONI * normalInvCdf(p2);
  return Math.sqrt(trialsVarianceDaily) * Math.max(0, term);
}

/** DSR 계산 입력. */
export interface DeflatedSharpeInput {
  dailyReturns: readonly number[];
  /** 시행 횟수 N(>= 1). */
  numTrials: number;
  /** 시행 간 일간 샤프 분산(미지정 시 표본 기반 보수적 기본값 사용). */
  trialsVarianceDaily?: number;
}

/** DSR 계산 출력. */
export interface DeflatedSharpeOutput {
  dailySharpe: number;
  annualizedSharpe: number;
  skewness: number;
  /** 일반 첨도(정규분포 = 3). */
  kurtosis: number;
  psr: number;
  expectedMaxSharpeDaily: number;
  dsr: number;
}

/**
 * Bailey & López de Prado(2014) Deflated Sharpe Ratio(DSR)를 계산한다.
 */
export function computeDeflatedSharpeRatio(input: DeflatedSharpeInput): DeflatedSharpeOutput {
  const { n, mean, std, skewness, kurtosis } = computeReturnMoments(input.dailyReturns);
  if (n < 3 || std <= 1e-12 || !Number.isFinite(mean)) {
    return {
      dailySharpe: 0,
      annualizedSharpe: 0,
      skewness,
      kurtosis,
      psr: 0,
      expectedMaxSharpeDaily: 0,
      dsr: 0,
    };
  }
  const dailySharpe = mean / std;
  const annualizedSharpe = dailySharpe * Math.sqrt(252);
  const psr = computeProbabilisticSharpeRatio(dailySharpe, 0, n, skewness, kurtosis);
  // 시행 간 일간 샤프 분산 기본값: 연율화 SR 표준편차 0.8 수준(0.8^2 / 252 ≈ 0.00254)과 1/(n-1) 중 큰 값
  const defaultTrialsVar = Math.max(1 / (n - 1), (0.8 * 0.8) / 252);
  const trialsVar = input.trialsVarianceDaily ?? defaultTrialsVar;
  const expectedMaxSharpeDaily = computeExpectedMaxSharpe(input.numTrials, trialsVar);
  const dsr = computeProbabilisticSharpeRatio(
    dailySharpe,
    expectedMaxSharpeDaily,
    n,
    skewness,
    kurtosis,
  );
  return {
    dailySharpe,
    annualizedSharpe,
    skewness,
    kurtosis,
    psr,
    expectedMaxSharpeDaily,
    dsr,
  };
}

/**
 * 일간 수익률 벡터로부터 최대 낙폭(소수 [0, 1])과 95% CVaR(일간 손실 크기 양수 소수)를 계산한다.
 */
export function computeDrawdownAndCvar(dailyReturns: readonly number[]): {
  maxDrawdown: number;
  cvar95: number;
  cagr: number;
  calmar: number;
  totalReturnPct: number;
} {
  const n = dailyReturns.length;
  if (n === 0) {
    return { maxDrawdown: 0, cvar95: 0, cagr: 0, calmar: 0, totalReturnPct: 0 };
  }
  let wealth = 1;
  let peak = 1;
  let maxDrawdown = 0;
  for (let i = 0; i < n; i++) {
    wealth *= 1 + dailyReturns[i];
    if (wealth > peak) peak = wealth;
    if (peak > 0) {
      const dd = (peak - wealth) / peak;
      if (dd > maxDrawdown) maxDrawdown = dd;
    }
  }
  const sorted = [...dailyReturns].sort((a, b) => a - b);
  const tailCount = Math.max(1, Math.ceil(0.05 * n));
  let tailSum = 0;
  for (let i = 0; i < tailCount; i++) tailSum += sorted[i];
  const cvar95 = Math.max(0, -(tailSum / tailCount));

  const totalReturnPct = (wealth - 1) * 100;
  const cagr = wealth > 0 ? Math.pow(wealth, 252 / n) - 1 : -1;
  const calmar = maxDrawdown > 1e-9 ? cagr / maxDrawdown : (cagr > 0 ? cagr / 0.01 : 0);

  return { maxDrawdown, cvar95, cagr, calmar, totalReturnPct };
}

/**
 * 동일 포지션 분할 주문을 합산하여 독립 왕복 거래 수(0 → >0 → 0 완결 기준)를 집계한다.
 * 한 포지션을 10번에 나누어 매수·매도해도 포지션이 완전히 청산(positionAfter === 0)될 때 1회로만 카운트한다.
 */
export function countIndependentRoundTrips(trades: readonly TradeRecord[]): {
  independentRoundTrips: number;
  episodePnls: number[];
} {
  const openState = new Map<string, { opened: boolean; accumPnl: number }>();
  let completed = 0;
  const episodePnls: number[] = [];

  for (const trade of trades) {
    let state = openState.get(trade.code);
    if (!state) {
      state = { opened: false, accumPnl: 0 };
      openState.set(trade.code, state);
    }
    if (trade.side === 'buy' && trade.positionAfter > 0 && !state.opened) {
      state.opened = true;
      state.accumPnl = 0;
    }
    if (trade.realizedPnl !== undefined) {
      state.accumPnl += trade.realizedPnl;
    }
    if (trade.side === 'sell' && trade.positionAfter === 0 && state.opened) {
      completed += 1;
      episodePnls.push(state.accumPnl);
      state.opened = false;
      state.accumPnl = 0;
    }
  }

  return { independentRoundTrips: completed, episodePnls };
}

/** 전략 평가 추가 옵션. */
export interface EvaluateSimulationOptions {
  /** 단일 세션/예산 시행 횟수 N_budget(>= 1). */
  nBudget?: number;
  /** 누적 전 시행 횟수 N_cumulative(>= nBudget). */
  nCumulative?: number;
  /** 시행 간 일간 샤프 분산(선택). */
  trialsVarianceDaily?: number;
  /** 비용×2 스트레스 기대수익률(%). */
  stressExpectedReturnPct?: number;
  /** OOS 양(+) 폴드 비율 [0, 1]. */
  oosPositiveFoldRatio?: number;
  /** 전략의 가드레일·복잡도 규칙 수(간결성 벌점용). */
  ruleComplexityCount?: number;
  /** C군 Hard Gate 하한 커스터마이즈(기본값 유지 권장). */
  minSampleDays?: number;
  minRoundTrips?: number;
  minTradeDays?: number;
  minExposure?: number;
}

/**
 * 시뮬레이션 결과에 대해 성과 지표, PSR/DSR(이중 집계), C군 Hard Gate 및
 * 6대 불변 스칼라 점수(MetricVector6)를 산출한다.
 */
export function evaluateSimulation(
  sim: SimulationResult,
  options: EvaluateSimulationOptions = {},
): EvaluationResult {
  const nBudget = Math.max(1, Math.floor(options.nBudget ?? 1));
  const nCumulative = Math.max(nBudget, Math.floor(options.nCumulative ?? nBudget));
  const minSampleDays = options.minSampleDays ?? 20;
  const minRoundTrips = options.minRoundTrips ?? 3;
  const minTradeDays = options.minTradeDays ?? 4;
  const minExposure = options.minExposure ?? 0.05;

  const dailyReturns = sim.dailyReturns;
  const sampleDays = dailyReturns.length;

  const hasNonFinite =
    !Number.isFinite(sim.initialCapital) ||
    !Number.isFinite(sim.finalEquity) ||
    !Number.isFinite(sim.totalCost) ||
    sim.equityCurve.some((v) => !Number.isFinite(v)) ||
    dailyReturns.some((v) => !Number.isFinite(v)) ||
    sim.exposureSeries.some((v) => !Number.isFinite(v)) ||
    sim.trades.some(
      (t) =>
        !Number.isFinite(t.fillPrice) ||
        !Number.isFinite(t.notional) ||
        !Number.isFinite(t.cost.totalCost),
    );

  const ddStats = computeDrawdownAndCvar(dailyReturns);
  const dsrBudgetRes = computeDeflatedSharpeRatio({
    dailyReturns,
    numTrials: nBudget,
    trialsVarianceDaily: options.trialsVarianceDaily,
  });
  const dsrCumRes = computeDeflatedSharpeRatio({
    dailyReturns,
    numTrials: nCumulative,
    trialsVarianceDaily: options.trialsVarianceDaily,
  });

  // Sortino 계산
  let downsideSqSum = 0;
  let meanDaily = 0;
  for (let i = 0; i < sampleDays; i++) {
    meanDaily += dailyReturns[i];
    if (dailyReturns[i] < 0) downsideSqSum += dailyReturns[i] * dailyReturns[i];
  }
  meanDaily = sampleDays > 0 ? meanDaily / sampleDays : 0;
  const downsideDev = sampleDays > 0 ? Math.sqrt(downsideSqSum / sampleDays) * Math.sqrt(252) : 0;
  const sortino = downsideDev > 1e-12 ? (meanDaily * 252) / downsideDev : (meanDaily > 0 ? 10 : 0);

  // 거래·노출·비용 지표
  const { independentRoundTrips, episodePnls } = countIndependentRoundTrips(sim.trades);
  const distinctTradeDays = new Set(sim.trades.map((t) => t.date)).size;
  const timeWeightedExposure =
    sim.exposureSeries.length > 0
      ? sim.exposureSeries.reduce((s, v) => s + v, 0) / sim.exposureSeries.length
      : 0;

  let totalNotional = 0;
  let tradeCostSum = 0;
  for (const t of sim.trades) {
    totalNotional += t.notional;
    tradeCostSum += t.cost.totalCost;
  }
  const avgEquity =
    sim.equityCurve.length > 0
      ? sim.equityCurve.reduce((s, v) => s + v, 0) / sim.equityCurve.length
      : sim.initialCapital;
  const years = Math.max(1 / 252, sampleDays / 252);
  const turnover = avgEquity > 0 ? totalNotional / avgEquity / years : 0;

  let grossProfit = 0;
  let grossLoss = 0;
  let winningEpisodes = 0;
  for (const pnl of episodePnls) {
    if (pnl > 0) {
      grossProfit += pnl;
      winningEpisodes += 1;
    } else if (pnl < 0) {
      grossLoss += -pnl;
    }
  }
  // 총이익은 비용 차감 전 실현 이익으로 환산해 비용 비중 계산
  const preCostGrossProfit = grossProfit + sim.totalCost;
  const costRatioToGrossProfit =
    preCostGrossProfit > 1e-9 ? Math.min(2, sim.totalCost / preCostGrossProfit) : (sim.totalCost > 0 ? 1 : 0);
  const winRate = episodePnls.length > 0 ? winningEpisodes / episodePnls.length : 0;
  const profitFactor = grossLoss > 1e-9 ? grossProfit / grossLoss : (grossProfit > 0 ? 10 : 0);

  const metrics: PerformanceMetrics = {
    totalReturnPct: ddStats.totalReturnPct,
    cagr: ddStats.cagr,
    sharpe: dsrCumRes.annualizedSharpe,
    sortino,
    calmar: ddStats.calmar,
    maxDrawdown: ddStats.maxDrawdown,
    cvar95: ddStats.cvar95,
    turnover,
    timeWeightedExposure,
    independentRoundTrips,
    distinctTradeDays,
    totalCost: sim.totalCost,
    grossProfit,
    costRatioToGrossProfit,
    skewness: dsrCumRes.skewness,
    kurtosis: dsrCumRes.kurtosis,
    sampleDays,
    winRate,
    profitFactor,
    psr: dsrCumRes.psr,
    dsrBudget: dsrBudgetRes.dsr,
    dsrCumulative: dsrCumRes.dsr,
    expectedMaxSharpeBudget: dsrBudgetRes.expectedMaxSharpeDaily,
    expectedMaxSharpeCumulative: dsrCumRes.expectedMaxSharpeDaily,
  };

  // C군 안전 Hard Gate 판정
  const gateFailures: HardGateFailureCode[] = [];
  if (hasNonFinite) gateFailures.push('NON_FINITE_VALUE');
  if (!sim.invariantsVerified) gateFailures.push('INVARIANT_VIOLATION');
  if (sim.ruinBreached || ddStats.maxDrawdown >= 0.7 || sim.finalEquity < sim.initialCapital * 0.3) {
    gateFailures.push('RUIN_BREACHED');
  }
  if (sampleDays < minSampleDays) gateFailures.push('INSUFFICIENT_SAMPLE');
  if (independentRoundTrips < minRoundTrips) gateFailures.push('MIN_ROUND_TRIPS');
  if (distinctTradeDays < minTradeDays) gateFailures.push('MIN_TRADE_DAYS');
  if (timeWeightedExposure < minExposure) gateFailures.push('MIN_EXPOSURE');
  if (
    sim.trades.length === 0 ||
    tradeCostSum <= 0 ||
    Math.abs(tradeCostSum - sim.totalCost) > 1e-4
  ) {
    gateFailures.push('MISSING_COST_BREAKDOWN');
  }

  if (gateFailures.length > 0) {
    return {
      metrics,
      metricVector: { ...ZERO_METRIC_VECTOR },
      hardGatesPassed: false,
      gateFailures,
      totalScore: 0,
      deterministicScore: 0,
      nBudget,
      nCumulative,
      ...(options.stressExpectedReturnPct !== undefined
        ? { stressExpectedReturnPct: options.stressExpectedReturnPct }
        : {}),
      ...(options.oosPositiveFoldRatio !== undefined
        ? { oosPositiveFoldRatio: options.oosPositiveFoldRatio }
        : {}),
    };
  }

  // 6대 불변 MetricVector6 산출 (각 [0, 1], 높을수록 좋음)
  const dsrQuality = clamp01(dsrCumRes.dsr);
  const netEdgeQuality = clamp01(
    0.55 * sigmoid(ddStats.cagr / 0.15) + 0.45 * sigmoid((ddStats.calmar - 0.5) / 1.0),
  );
  const tailRiskQuality = clamp01(
    0.6 * (1 - clamp01(ddStats.maxDrawdown / 0.35)) + 0.4 * (1 - clamp01(ddStats.cvar95 / 0.05)),
  );
  const stressRobustQuality =
    options.stressExpectedReturnPct !== undefined
      ? clamp01(
          0.7 * sigmoid(options.stressExpectedReturnPct / 15) +
            0.3 * (1 - clamp01(costRatioToGrossProfit)),
        )
      : clamp01(1 - clamp01(costRatioToGrossProfit));
  const stabilityQuality =
    options.oosPositiveFoldRatio !== undefined
      ? clamp01(0.75 * clamp01(options.oosPositiveFoldRatio) + 0.25 * clamp01(sortino / 2.5))
      : clamp01(0.6 * clamp01(sortino / 2.5) + 0.4 * clamp01(winRate));

  const ruleCount = Math.max(0, options.ruleComplexityCount ?? 0);
  const activityTerm = clamp01(independentRoundTrips / Math.max(10, minRoundTrips * 3));
  const exposureTerm = clamp01(timeWeightedExposure / 0.4);
  const parsimonyPenalty = Math.min(0.4, ruleCount * 0.05) + Math.min(0.3, Math.max(0, turnover - 12) * 0.02);
  const activityParsimonyQuality = clamp01(0.55 * activityTerm + 0.45 * exposureTerm - parsimonyPenalty);

  const metricVector: MetricVector6 = {
    dsrQuality: round4(dsrQuality),
    netEdgeQuality: round4(netEdgeQuality),
    tailRiskQuality: round4(tailRiskQuality),
    stressRobustQuality: round4(stressRobustQuality),
    stabilityQuality: round4(stabilityQuality),
    activityParsimonyQuality: round4(activityParsimonyQuality),
  };

  const weightedSum =
    METRIC_VECTOR_WEIGHTS.dsrQuality * metricVector.dsrQuality +
    METRIC_VECTOR_WEIGHTS.netEdgeQuality * metricVector.netEdgeQuality +
    METRIC_VECTOR_WEIGHTS.tailRiskQuality * metricVector.tailRiskQuality +
    METRIC_VECTOR_WEIGHTS.stressRobustQuality * metricVector.stressRobustQuality +
    METRIC_VECTOR_WEIGHTS.stabilityQuality * metricVector.stabilityQuality +
    METRIC_VECTOR_WEIGHTS.activityParsimonyQuality * metricVector.activityParsimonyQuality;

  const score = round4(100 * weightedSum);

  return {
    metrics,
    metricVector,
    hardGatesPassed: true,
    gateFailures: [],
    totalScore: score,
    deterministicScore: score,
    nBudget,
    nCumulative,
    ...(options.stressExpectedReturnPct !== undefined
      ? { stressExpectedReturnPct: options.stressExpectedReturnPct }
      : {}),
    ...(options.oosPositiveFoldRatio !== undefined
      ? { oosPositiveFoldRatio: options.oosPositiveFoldRatio }
      : {}),
  };
}
