/**
 * 연구 저장소·워커 테스트용 정식 `AblationReport` 공용 스텁 빌더.
 * - `shared/quant/types.ts` `AblationReport` 전체 필수 스키마와
 *   `GuardrailsTab` / `ResearchCharts` / `ValidationTab` UI 역참조 필드를 100% 충족하며,
 * - `undefined` 프로퍼티를 포함하지 않아 `JSON.parse(JSON.stringify(stub))` 왕복 동등성(`deepEqual`)을 보장한다.
 */
import { BASE_FRICTION_VERSION, DEFAULT_FRICTION_CONFIG } from '../shared/quant/friction.ts';
import type {
  AblationArmId,
  AblationArmResult,
  AblationReport,
  BootstrapCi,
  EvaluationResult,
  PairedMetricDiffs,
  PerformanceMetrics,
  SimulationResult,
} from '../shared/quant/types.ts';

function makeBootstrapCiStub(mean: number, b: number): BootstrapCi {
  return {
    mean,
    std: 0.005,
    ciLow: mean - 0.01,
    ciHigh: mean + 0.01,
    b,
    pValueOneSided: 0.04,
  };
}

function makePairedMetricDiffsStub(deltaBase: number, b: number): PairedMetricDiffs {
  return {
    cvar95: makeBootstrapCiStub(-deltaBase, b),
    mdd: makeBootstrapCiStub(-deltaBase * 2, b),
    cvar95Improvement: makeBootstrapCiStub(deltaBase, b),
    mddImprovement: makeBootstrapCiStub(deltaBase * 2, b),
    calmar: makeBootstrapCiStub(0.25, b),
    dsr: makeBootstrapCiStub(0.08, b),
    netReturn: makeBootstrapCiStub(1.5, b),
  };
}

function makeArmStub(arm: AblationArmId, seed: string): AblationArmResult {
  const unconstrained = arm === 'U';
  const ruleCount = arm === 'U' ? 0 : arm === 'H' ? 2 : 1;
  const totalReturnPct = arm === 'U' ? 4.2 : arm === 'H' ? 5.1 : 6.4;
  const maxDrawdown = arm === 'U' ? 0.14 : arm === 'H' ? 0.09 : 0.07;
  const cvar95 = arm === 'U' ? 0.032 : arm === 'H' ? 0.022 : 0.018;
  const calmar = totalReturnPct / 100 / maxDrawdown;

  const simulation: SimulationResult = {
    genomeId: `stub-genome-${arm}-${seed}`,
    datasetKind: 'synthetic_regime_benchmark',
    frictionVersion: BASE_FRICTION_VERSION,
    frictionConfig: { ...DEFAULT_FRICTION_CONFIG },
    initialCapital: 100_000_000,
    finalEquity: Math.round(100_000_000 * (1 + totalReturnPct / 100)),
    warmupBars: 5,
    evalStartIndex: 5,
    dates: [
      '20250102',
      '20250103',
      '20250106',
      '20250107',
      '20250108',
      '20250109',
      '20250110',
      '20250113',
      '20250114',
      '20250115',
    ],
    evalDates: ['20250109', '20250110', '20250113', '20250114', '20250115'],
    equityCurve: [
      100_000_000,
      100_000_000,
      100_000_000,
      100_000_000,
      100_000_000,
      101_000_000,
      102_000_000,
      101_500_000,
      103_000_000,
      Math.round(100_000_000 * (1 + totalReturnPct / 100)),
    ],
    dailyReturns: [0.01, 0.0099, -0.0049, 0.0148, 0.012],
    exposureSeries: [0.5, 0.5, 0.5, 0.5, 0.5],
    trades: [],
    episodePnls: [1_200_000, 950_000, 1_100_000],
    guardrailTriggers: [],
    blockedByPriceLimit: 0,
    cappedByAdvParticipation: 0,
    totalCommission: 30_000,
    totalTax: 120_000,
    totalSlippage: 50_000,
    totalCost: 200_000,
    evalTotalCommission: 30_000,
    evalTotalTax: 120_000,
    evalTotalSlippage: 50_000,
    evalTotalCost: 200_000,
    ruinBreached: false,
    invariantsVerified: true,
    parityMode: false,
  };

  const metrics: PerformanceMetrics = {
    totalReturnPct,
    cagr: totalReturnPct / 100,
    sharpe: 1.35,
    sortino: 1.9,
    calmar,
    maxDrawdown,
    cvar95,
    turnover: 2.4,
    timeWeightedExposure: 0.5,
    independentRoundTrips: 3,
    distinctTradeDays: 5,
    totalCost: 200_000,
    grossProfit: 3_250_000,
    costRatioToGrossProfit: 0.058,
    skewness: 0.12,
    kurtosis: 3.05,
    sampleDays: 5,
    winRate: 1,
    profitFactor: 10,
    psr: 0.88,
    dsrBudget: 0.84,
    dsrCumulative: 0.79,
    expectedMaxSharpeBudget: 0,
    expectedMaxSharpeCumulative: 0.15,
    trialsVarianceSource: 'default_conservative',
    trialsVarianceUsed: 0.00254,
  };

  const evaluation: EvaluationResult = {
    metrics,
    metricVector: {
      dsrQuality: 0.79,
      netEdgeQuality: 0.62,
      tailRiskQuality: 0.81,
      stressRobustQuality: 0.75,
      stabilityQuality: 0.72,
      activityParsimonyQuality: 0.68,
    },
    hardGatesPassed: true,
    gateFailures: [],
    totalScore: 73.5,
    deterministicScore: 73.5,
    nBudget: 1,
    nCumulative: 5,
    trialsVarianceSource: 'default_conservative',
  };

  return {
    arm,
    genomeId: simulation.genomeId,
    ruleCount,
    unconstrained,
    simulation,
    evaluation,
  };
}

export interface MakeAblationReportStubOptions {
  readonly seed?: string;
  readonly bootstrapB?: number;
  readonly avgBlockLength?: number;
}

/**
 * 쓰기(`serializeValidatedAblationInput`) 및 읽기(`parseStoredAblationRecord`) 스키마를 100% 만족하는
 * 결정론 `AblationReport` 테스트 픽스처를 생성한다.
 */
export function makeValidAblationReportStub(
  options: MakeAblationReportStubOptions = {},
): AblationReport {
  const seed = options.seed ?? 'valid-ablation-stub-v1';
  const bootstrapB = options.bootstrapB ?? 50;
  const avgBlockLength = options.avgBlockLength ?? 5;

  return {
    seed,
    bootstrapB,
    avgBlockLength,
    arms: {
      U: makeArmStub('U', seed),
      H: makeArmStub('H', seed),
      E: makeArmStub('E', seed),
    },
    eMinusU: makePairedMetricDiffsStub(0.014, bootstrapB),
    eMinusH: makePairedMetricDiffsStub(0.004, bootstrapB),
  };
}
