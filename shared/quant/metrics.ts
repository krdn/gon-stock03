/**
 * 성과·위험 지표, Bailey & López de Prado PSR/DSR, 6대 불변 스칼라 점수(MetricVector6),
 * 및 C군 안전 Hard Gate 평가 모듈.
 *
 * - 비정규 수익률 분포(표본 왜도 γ3, 일반 첨도 γ4 — 정규분포 = 3)를 반영한 Sharpe 표준오차를 사용한다.
 * - 독립 왕복 거래(independentRoundTrips)·거래일·회전율·비용 합계는 모두 평가 창(trade.bar >= evalStartIndex)만 집계한다.
 * - 마찰 완화(parityMode 또는 B군 표준 미만 설정·버전 불일치), 거래별 비용 NaN/음수/총액 불일치,
 *   DSR 비정상 시행 수·분산, 장부 불변식 위반 시 즉시 Hard Gate 실패(6키 모두 0)를 강제한다.
 */
import { isFrictionRelaxed } from './friction.ts';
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

/** 비용·장부 합계 검산 허용 오차. */
const COST_EPS = 1e-6;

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
 *
 * Fail-Closed: numTrials가 1 이상의 유한 정수가 아니거나, trialsVarianceDaily가 비유한·음수
 * (또는 numTrials > 1에서 0 이하)이면 조용히 0으로 폴백하지 않고 명시적 Error를 던진다.
 */
export function computeExpectedMaxSharpe(numTrials: number, trialsVarianceDaily: number): number {
  if (typeof numTrials !== 'number' || !Number.isInteger(numTrials) || numTrials < 1) {
    throw new Error(`DSR 입력 오류: numTrials는 1 이상의 유한 정수여야 합니다(actual=${String(numTrials)}).`);
  }
  if (
    typeof trialsVarianceDaily !== 'number' ||
    !Number.isFinite(trialsVarianceDaily) ||
    trialsVarianceDaily < 0
  ) {
    throw new Error(
      `DSR 입력 오류: trialsVarianceDaily는 0 이상의 유한 숫자여야 합니다(actual=${String(trialsVarianceDaily)}).`,
    );
  }
  if (numTrials === 1) return 0;
  if (trialsVarianceDaily <= 0) {
    throw new Error(
      `DSR 입력 오류: numTrials(${numTrials}) > 1일 때 trialsVarianceDaily는 양의 유한 숫자여야 합니다(actual=${trialsVarianceDaily}).`,
    );
  }
  const p1 = Math.min(1 - 1e-12, Math.max(0.5, 1 - 1 / numTrials));
  const p2 = Math.min(1 - 1e-12, Math.max(0.5, 1 - 1 / (numTrials * Math.E)));
  const term = (1 - EULER_MASCHERONI) * normalInvCdf(p1) + EULER_MASCHERONI * normalInvCdf(p2);
  return Math.sqrt(trialsVarianceDaily) * Math.max(0, term);
}

/** DSR 계산 입력. */
export interface DeflatedSharpeInput {
  dailyReturns: readonly number[];
  /** 시행 횟수 N(>= 1 정수 필수). */
  numTrials: number;
  /** 시행 간 일간 샤프 분산(양의 유한 숫자; 미지정 시 표본 기반 보수적 기본 추정치 사용). */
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
  trialsVarianceSource: 'empirical' | 'default_conservative';
  trialsVarianceUsed: number;
}

/**
 * Bailey & López de Prado(2014) Deflated Sharpe Ratio(DSR)를 계산한다.
 * 비정상 시행 수(numTrials)나 비정상 분산(trialsVarianceDaily)에 대해 Fail-Closed로 즉시 예외를 던진다.
 */
export function computeDeflatedSharpeRatio(input: DeflatedSharpeInput): DeflatedSharpeOutput {
  if (typeof input.numTrials !== 'number' || !Number.isInteger(input.numTrials) || input.numTrials < 1) {
    throw new Error(
      `DSR 입력 오류: numTrials는 1 이상의 유한 정수여야 합니다(actual=${String(input.numTrials)}).`,
    );
  }
  const hasExplicitVariance = input.trialsVarianceDaily !== undefined;
  if (hasExplicitVariance) {
    const v = input.trialsVarianceDaily!;
    if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) {
      throw new Error(
        `DSR 입력 오류: 명시적 trialsVarianceDaily는 양의 유한 숫자여야 합니다(actual=${String(v)}).`,
      );
    }
  }

  const { n, mean, std, skewness, kurtosis } = computeReturnMoments(input.dailyReturns);
  // 시행 간 일간 샤프 분산 기본 보수 추정치: 연율화 SR 표준편차 0.8 수준(0.8^2 / 252 ≈ 0.00254)과 1/(n-1) 중 큰 값
  const defaultTrialsVar =
    n > 1 ? Math.max(1 / (n - 1), (0.8 * 0.8) / 252) : (0.8 * 0.8) / 252;
  const trialsVarianceSource: 'empirical' | 'default_conservative' = hasExplicitVariance
    ? 'empirical'
    : 'default_conservative';
  const trialsVarianceUsed = hasExplicitVariance ? input.trialsVarianceDaily! : defaultTrialsVar;

  if (n < 3 || std <= 1e-12 || !Number.isFinite(mean) || !Number.isFinite(std)) {
    return {
      dailySharpe: 0,
      annualizedSharpe: 0,
      skewness: Number.isFinite(skewness) ? skewness : 0,
      kurtosis: Number.isFinite(kurtosis) ? kurtosis : 3,
      psr: 0,
      expectedMaxSharpeDaily: 0,
      dsr: 0,
      trialsVarianceSource,
      trialsVarianceUsed,
    };
  }
  const dailySharpe = mean / std;
  const annualizedSharpe = dailySharpe * Math.sqrt(252);
  const psr = computeProbabilisticSharpeRatio(dailySharpe, 0, n, skewness, kurtosis);
  const expectedMaxSharpeDaily = computeExpectedMaxSharpe(input.numTrials, trialsVarianceUsed);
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
    trialsVarianceSource,
    trialsVarianceUsed,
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
    if (trade.realizedPnl !== undefined && state.opened) {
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

/**
 * 시뮬레이션 체결 기록의 구조적 현물 장부 불변식(정수 수량·체결대금·보유수량 연속성·비음수 현금 흐름)을 독립 검산한다.
 */
function checkTradeLedgerIntegrity(sim: SimulationResult): boolean {
  if (sim.invariantsVerified !== true || sim.invariantViolationReason !== undefined) {
    return false;
  }
  if (!Number.isFinite(sim.initialCapital) || sim.initialCapital <= 0) {
    return false;
  }
  let runningCash = sim.initialCapital;
  const holdings = new Map<string, number>();

  for (const tr of sim.trades) {
    if (!Number.isInteger(tr.qty) || tr.qty <= 0) return false;
    if (!Number.isFinite(tr.fillPrice) || tr.fillPrice <= 0) return false;
    if (!Number.isFinite(tr.notional) || Math.abs(tr.notional - tr.fillPrice * tr.qty) > COST_EPS) {
      return false;
    }
    if (!Number.isInteger(tr.positionAfter) || tr.positionAfter < 0) return false;

    const prevHeld = holdings.get(tr.code) ?? 0;
    if (tr.side === 'buy') {
      const nextHeld = prevHeld + tr.qty;
      if (tr.positionAfter !== nextHeld) return false;
      runningCash -= tr.notional + (Number.isFinite(tr.cost.commission) ? tr.cost.commission : 0);
      holdings.set(tr.code, nextHeld);
    } else if (tr.side === 'sell') {
      if (tr.qty > prevHeld) return false;
      const nextHeld = prevHeld - tr.qty;
      if (tr.positionAfter !== nextHeld) return false;
      const fee = Number.isFinite(tr.cost.commission) ? tr.cost.commission : 0;
      const tax = Number.isFinite(tr.cost.tax) ? tr.cost.tax : 0;
      runningCash += tr.notional - fee - tax;
      holdings.set(tr.code, nextHeld);
    } else {
      return false;
    }
    if (runningCash < -COST_EPS) return false;
  }
  return true;
}

/** 전략 평가 추가 옵션. */
export interface EvaluateSimulationOptions {
  /** 단일 세션/예산 시행 횟수 N_budget(>= 1 정수). */
  nBudget?: number;
  /** 누적 전 시행 횟수 N_cumulative(>= nBudget 정수). */
  nCumulative?: number;
  /** 시행 간 일간 샤프 분산(양의 유한 숫자, 선택). */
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
 * 시뮬레이션 결과에 대해 평가 창(bar >= evalStartIndex) 기반 성과 지표, PSR/DSR(이중 집계),
 * C군 Hard Gate(마찰 우회·비용 정합성·DSR 입력·장부 불변식 포함) 및 6대 불변 스칼라 점수를 산출한다.
 */
export function evaluateSimulation(
  sim: SimulationResult,
  options: EvaluateSimulationOptions = {},
): EvaluationResult {
  const nBudgetRaw = options.nBudget ?? 1;
  const nCumulativeRaw = options.nCumulative ?? nBudgetRaw;
  const dsrInputsInvalid =
    typeof nBudgetRaw !== 'number' ||
    !Number.isInteger(nBudgetRaw) ||
    nBudgetRaw < 1 ||
    typeof nCumulativeRaw !== 'number' ||
    !Number.isInteger(nCumulativeRaw) ||
    nCumulativeRaw < 1 ||
    nCumulativeRaw < nBudgetRaw ||
    (options.trialsVarianceDaily !== undefined &&
      (typeof options.trialsVarianceDaily !== 'number' ||
        !Number.isFinite(options.trialsVarianceDaily) ||
        options.trialsVarianceDaily <= 0));

  const nBudget = dsrInputsInvalid ? 1 : nBudgetRaw;
  const nCumulative = dsrInputsInvalid ? 1 : nCumulativeRaw;
  const safeTrialsVariance = dsrInputsInvalid ? undefined : options.trialsVarianceDaily;

  const minSampleDays = options.minSampleDays ?? 20;
  const minRoundTrips = options.minRoundTrips ?? 3;
  const minTradeDays = options.minTradeDays ?? 4;
  const minExposure = options.minExposure ?? 0.05;

  const evalStartIndex =
    Number.isInteger(sim.evalStartIndex) && sim.evalStartIndex >= 0
      ? sim.evalStartIndex
      : Math.max(0, sim.warmupBars);

  const dailyReturns = sim.dailyReturns;
  const sampleDays = dailyReturns.length;
  const evalTrades = sim.trades.filter((t) => t.bar >= evalStartIndex);

  let hasNonFiniteCost =
    !Number.isFinite(sim.totalCommission) ||
    !Number.isFinite(sim.totalTax) ||
    !Number.isFinite(sim.totalSlippage) ||
    !Number.isFinite(sim.totalCost) ||
    !Number.isFinite(sim.evalTotalCommission) ||
    !Number.isFinite(sim.evalTotalTax) ||
    !Number.isFinite(sim.evalTotalSlippage) ||
    !Number.isFinite(sim.evalTotalCost);

  let hasInvalidCostBreakdown =
    sim.totalCommission < 0 ||
    sim.totalTax < 0 ||
    sim.totalSlippage < 0 ||
    sim.totalCost < 0 ||
    sim.evalTotalCommission < 0 ||
    sim.evalTotalTax < 0 ||
    sim.evalTotalSlippage < 0 ||
    sim.evalTotalCost < 0 ||
    Math.abs(sim.totalCommission + sim.totalTax + sim.totalSlippage - sim.totalCost) > COST_EPS ||
    Math.abs(
      sim.evalTotalCommission + sim.evalTotalTax + sim.evalTotalSlippage - sim.evalTotalCost,
    ) > COST_EPS;

  let evalNotional = 0;
  let evalTradeCostSum = 0;
  for (const t of evalTrades) {
    const c = t.cost;
    const finiteFields =
      Number.isFinite(c.commission) &&
      Number.isFinite(c.tax) &&
      Number.isFinite(c.slippage) &&
      Number.isFinite(c.totalCost) &&
      Number.isFinite(c.impactBps) &&
      Number.isFinite(c.spreadBps);
    if (!finiteFields) {
      hasNonFiniteCost = true;
      hasInvalidCostBreakdown = true;
    } else {
      if (
        c.commission < 0 ||
        c.tax < 0 ||
        c.slippage < 0 ||
        c.totalCost < 0 ||
        Math.abs(c.commission + c.tax + c.slippage - c.totalCost) > COST_EPS ||
        c.frictionVersion !== sim.frictionVersion
      ) {
        hasInvalidCostBreakdown = true;
      }
      evalTradeCostSum += c.totalCost;
    }
    evalNotional += t.notional;
  }

  if (
    !hasNonFiniteCost &&
    Math.abs(evalTradeCostSum - sim.evalTotalCost) > COST_EPS
  ) {
    hasInvalidCostBreakdown = true;
  }

  const hasNonFinite =
    hasNonFiniteCost ||
    !Number.isFinite(sim.initialCapital) ||
    !Number.isFinite(sim.finalEquity) ||
    sim.equityCurve.some((v) => !Number.isFinite(v)) ||
    dailyReturns.some((v) => !Number.isFinite(v)) ||
    sim.exposureSeries.some((v) => !Number.isFinite(v)) ||
    sim.trades.some(
      (t) =>
        !Number.isFinite(t.fillPrice) ||
        !Number.isFinite(t.notional) ||
        !Number.isFinite(t.cost.commission) ||
        !Number.isFinite(t.cost.tax) ||
        !Number.isFinite(t.cost.slippage) ||
        !Number.isFinite(t.cost.totalCost),
    );

  const ddStats = computeDrawdownAndCvar(dailyReturns);
  const dsrBudgetRes = computeDeflatedSharpeRatio({
    dailyReturns,
    numTrials: nBudget,
    trialsVarianceDaily: safeTrialsVariance,
  });
  const dsrCumRes = computeDeflatedSharpeRatio({
    dailyReturns,
    numTrials: nCumulative,
    trialsVarianceDaily: safeTrialsVariance,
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

  // 평가 창(bar >= evalStartIndex) 전용 거래·노출·회전율·비용 지표
  const { independentRoundTrips, episodePnls } = countIndependentRoundTrips(evalTrades);
  const distinctTradeDays = new Set(evalTrades.map((t) => t.date)).size;
  const timeWeightedExposure =
    sim.exposureSeries.length > 0
      ? sim.exposureSeries.reduce((s, v) => s + v, 0) / sim.exposureSeries.length
      : 0;

  const evalEquitySlice = sim.equityCurve.slice(evalStartIndex);
  const avgEquity =
    evalEquitySlice.length > 0
      ? evalEquitySlice.reduce((s, v) => s + v, 0) / evalEquitySlice.length
      : sim.initialCapital;
  const years = Math.max(1 / 252, sampleDays / 252);
  const turnover = avgEquity > 0 ? evalNotional / avgEquity / years : 0;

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
  const evalCostForRatio = Number.isFinite(sim.evalTotalCost) && sim.evalTotalCost >= 0 ? sim.evalTotalCost : 0;
  const preCostGrossProfit = grossProfit + evalCostForRatio;
  const costRatioToGrossProfit =
    preCostGrossProfit > 1e-9 ? Math.min(2, evalCostForRatio / preCostGrossProfit) : (evalCostForRatio > 0 ? 1 : 0);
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
    totalCost: sim.evalTotalCost,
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
    trialsVarianceSource: dsrCumRes.trialsVarianceSource,
    trialsVarianceUsed: dsrCumRes.trialsVarianceUsed,
  };

  // C군 안전 Hard Gate 판정
  const gateFailures: HardGateFailureCode[] = [];
  const pushFailure = (code: HardGateFailureCode) => {
    if (!gateFailures.includes(code)) gateFailures.push(code);
  };

  if (hasNonFinite) pushFailure('NON_FINITE_VALUE');
  if (dsrInputsInvalid || hasNonFiniteCost) pushFailure('NON_FINITE_METRIC');
  if (!checkTradeLedgerIntegrity(sim)) pushFailure('INVARIANT_VIOLATION');
  if (sim.parityMode === true || isFrictionRelaxed(sim.frictionConfig, sim.frictionVersion).relaxed) {
    pushFailure('FRICTION_RELAXED');
  }
  if (sim.ruinBreached || ddStats.maxDrawdown >= 0.7 || sim.finalEquity < sim.initialCapital * 0.3) {
    pushFailure('RUIN_BREACHED');
  }
  if (sampleDays < minSampleDays) pushFailure('INSUFFICIENT_SAMPLE');
  if (independentRoundTrips < minRoundTrips) pushFailure('MIN_ROUND_TRIPS');
  if (distinctTradeDays < minTradeDays) pushFailure('MIN_TRADE_DAYS');
  if (timeWeightedExposure < minExposure) pushFailure('MIN_EXPOSURE');
  if (evalTrades.length === 0 || evalTradeCostSum <= 0 || hasInvalidCostBreakdown) {
    pushFailure('MISSING_COST_BREAKDOWN');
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
      trialsVarianceSource: dsrCumRes.trialsVarianceSource,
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
  const parsimonyPenalty =
    Math.min(0.4, ruleCount * 0.05) + Math.min(0.3, Math.max(0, turnover - 12) * 0.02);
  const activityParsimonyQuality = clamp01(
    0.55 * activityTerm + 0.45 * exposureTerm - parsimonyPenalty,
  );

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
    trialsVarianceSource: dsrCumRes.trialsVarianceSource,
    ...(options.stressExpectedReturnPct !== undefined
      ? { stressExpectedReturnPct: options.stressExpectedReturnPct }
      : {}),
    ...(options.oosPositiveFoldRatio !== undefined
      ? { oosPositiveFoldRatio: options.oosPositiveFoldRatio }
      : {}),
  };
}
