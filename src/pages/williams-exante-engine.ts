/**
 * 래리 윌리엄스 변동성 돌파 2단계: 장전 3대 정량 사전정보(Ex-Ante Conditioning) 조건부 알파 실험실 연산 엔진.
 *
 * 핵심 설계 불변식:
 * 1. 기기 시계 직접 호출 0건: 브라우저 및 런타임 시계 API를 일절 호출하지 않으며 순수 정수 달력 산술만 사용한다.
 * 2. 엄격한 Point-in-Time 시차 무결성:
 *    - `SP500`, `NASDAQCOM`, `VIXCLS`: 한국 평가일 `T`에 대해 `obs.date < T`인 최신 확정치(`u_{-1}`)와 직전 확정치(`u_{-2}`)만 참조한다.
 *    - `DGS10` (연준 H.15 1영업일 사후 공표 시차 보정): `obs.date < T` 배열에서 미공표 최신 1영업일(`u_{-1}`)을 건너뛰고
 *      `u_{-2}`(최신 확정 금리)와 `u_{-3}`(일간 금리 변화 비교용)만 참조한다.
 *    - 10일 신선도 가드: 매칭된 최신 관측일과 `T`의 달력일 차이가 `> 10`일이면 지연(stale)으로 판정해 기여도를 `0`(중립)으로 처리한다.
 *    - `261240` (달러선물 ETF) 및 `069500` 미시구조(`NR4`, `NR7`, `Inside Day`, `Wide Range`, `IBS`, `RelVol20`): 오직 `date < T` 확정 봉만 참조한다.
 *    - 당일 시가 갭(`gapPct`): 오직 `today.open`과 `prev.close`만 입력받으며, 당일 `high/low/close/volume`은 사전 점수·동적 K·비중·스위칭 판정에 단 1비트도 개입하지 않는다.
 * 3. 동일 표본 집합(Common Eligible Sample) 위에서 6단계 Ablation, 4개 레짐 버킷 단조성(Bucket Monotonicity),
 *    전반기/후반기 하위 기간 안정성(Sub-period Stability), 축별 정직한 채택/기각 판정(`signalJudgments`)을 단일 파이프라인으로 산출한다.
 */
import type { MacroObservation, MacroSeriesId } from '../../shared/macro-history';
import {
  applyTickCeil,
  computeAnnualizedSharpeFromEquity,
  computeDailyNoiseRatio,
  computeSafeBuyOrder,
  computeTrailingSma,
  formatYmdIso,
  normalizeYmd,
  preprocessWilliamsBars,
  ymdToEpochDays,
  type WilliamsBar,
  type WilliamsBarInput,
  type WilliamsEquityPoint,
  type WilliamsMonthlyReturn,
  type WilliamsTickMode,
} from './williams-research-engine';

/** 신선도 허용 최대 달력일 차이 (`> 10`일이면 지연 중립 처리). */
export const EXANTE_FRESH_MAX_CALENDAR_DAYS = 10;

/** 기준 베이스라인 프리셋 식별자. */
export type ExAnteBaselineId =
  | 'baseline_a_sma60'
  | 'baseline_b_raw'
  | 'baseline_c_adaptive_sma20';

/** 기준 베이스라인 프리셋 메타데이터. */
export interface ExAnteBaselinePreset {
  id: ExAnteBaselineId;
  label: string;
  shortLabel: string;
  description: string;
  baseK: number;
  useAdaptiveNoise: boolean;
  noiseLookback: number;
  trendMaPeriod: number | null;
}

/** 화면 드롭다운 및 실측 리포트에서 사용하는 3종 기준 베이스라인 정의. */
export const EXANTE_BASELINE_PRESETS: readonly ExAnteBaselinePreset[] = [
  {
    id: 'baseline_a_sma60',
    label: 'Baseline A (권장 기본: 고정 K=0.5 · SMA 60 중기 추세 · 1일 보유 · 현금 100%)',
    shortLabel: 'Baseline A (K=0.5 · SMA 60)',
    description: '1차 리서치에서 검증된 최강 중기 추세 기준선 위에 장전 사전정보 알파가 추가 기여하는지 엄격 검증',
    baseK: 0.5,
    useAdaptiveNoise: false,
    noiseLookback: 20,
    trendMaPeriod: 60,
  },
  {
    id: 'baseline_b_raw',
    label: 'Baseline B (순수 원형: 고정 K=0.5 · 추세 필터 없음 · 1일 보유 · 현금 100%)',
    shortLabel: 'Baseline B (K=0.5 · 순수 원형)',
    description: '추세 필터가 전혀 없는 래리 윌리엄스 순수 원형 돌파 위에 장전 사전정보만을 얹었을 때의 순수 방어·공격 효과 검증',
    baseK: 0.5,
    useAdaptiveNoise: false,
    noiseLookback: 20,
    trendMaPeriod: null,
  },
  {
    id: 'baseline_c_adaptive_sma20',
    label: 'Baseline C (단기 개량형: 적응형 Noise 20 · SMA 20 · 1일 보유 · 현금 100%)',
    shortLabel: 'Baseline C (Noise 20 · SMA 20)',
    description: '적응형 노이즈 비율 K와 20일 단기 이동평균 필터 조합 기준선',
    baseK: 0.5,
    useAdaptiveNoise: true,
    noiseLookback: 20,
    trendMaPeriod: 20,
  },
] as const;

/** 장전 3대 정량 사전정보 축 식별자. */
export type ExAnteAxisId = 'macro' | 'micro' | 'gap';

/** 4단계 장전 레짐 등급. */
export type ExAnteRegime = 'aggressive' | 'normal' | 'cautious' | 'veto';

/** 레짐별 한글 표시 라벨. */
export const EXANTE_REGIME_LABELS: Readonly<Record<ExAnteRegime, string>> = {
  aggressive: '적극 공격 (≥ +1.5)',
  normal: '표준 순항 (0.0 ~ +1.5 미만)',
  cautious: '소극 방어 (-1.5 초과 ~ 0.0 미만)',
  veto: '위험 차단 (≤ -1.5 · 진입 금지)',
};

/** 6단계 순차 기여도 분해(Ablation) 단계 식별자. */
export type ExAnteStepId =
  | 'step0_baseline'
  | 'step1_macro_only'
  | 'step2_micro_only'
  | 'step3_gap_only'
  | 'step4_combined_1x'
  | 'step5_combined_leverage';

/** 매크로 시계열 묶음 입력 (`date`는 `'YYYYMMDD'` 또는 `'YYYY-MM-DD'`). */
export interface ExAnteMacroInputs {
  SP500?: readonly MacroObservation[];
  NASDAQCOM?: readonly MacroObservation[];
  VIXCLS?: readonly MacroObservation[];
  DGS10?: readonly MacroObservation[];
}

/** 장전 조건부 리서치 실행 설정. */
export interface WilliamsExAnteConfig {
  /** 평가 시작일 (`'YYYYMMDD'` 또는 `'YYYY-MM-DD'`, 기본 `'20260101'`). */
  evalFrom: string;
  /** 평가 종료일 (`'YYYYMMDD'` 또는 `'YYYY-MM-DD'`, 기본 `'20261130'`). */
  evalTo: string;
  /** 기준 베이스라인 프리셋 (기본 `'baseline_a_sma60'`). */
  baselineId: ExAnteBaselineId;
  /** 초기 자본금 (원, 기본 `10_000_000`). */
  capital: number;
  /** 편도 수수료 (bps, 기본 `2`). */
  feeBps: number;
  /** 편도 슬리피지 (bps, 기본 `5`). */
  slippageBps: number;
  /** 매도 증권거래세 (bps, 기본 `0` = 국내 ETF 면세). */
  taxBps: number;
  /** 호가단위 올림 보정 방식 (기본 `'etf'`). */
  tickMode: WilliamsTickMode;
  /** `aggressive` 레짐에서 목표 보유 기간을 2거래일로 연장할지 여부 (기본 `true`). */
  enableAggressiveHoldExtension: boolean;
  /** `Step 5`에서 `aggressive` 레짐일 때 `122630` (`KODEX 레버리지`) 스위칭 활성화 여부 (기본 `true`). */
  enableLeverageSwitching: boolean;
  /** 기준 종목 표시 코드 (기본 `'069500'`). */
  baseSymbolCode?: string;
  /** 스위칭 레버리지 종목 표시 코드 (기본 `'122630'`). */
  leverageSymbolCode?: string;
  /** 시가 청산 당일 즉시 재진입 허용 여부 (기본 `false`). */
  allowSameDayReentry?: boolean;
}

/** 기본 장전 조건부 리서치 설정 상수. */
export const DEFAULT_EXANTE_CONFIG: Readonly<WilliamsExAnteConfig> = {
  evalFrom: '20260101',
  evalTo: '20261130',
  baselineId: 'baseline_a_sma60',
  capital: 10_000_000,
  feeBps: 2,
  slippageBps: 5,
  taxBps: 0,
  tickMode: 'etf',
  enableAggressiveHoldExtension: true,
  enableLeverageSwitching: true,
  baseSymbolCode: '069500',
  leverageSymbolCode: '122630',
  allowSameDayReentry: false,
};

/** 당일 고가·저가·종가·거래량을 구조적으로 원천 배제한 개장 시가 전용 입력. */
export interface TodayOpenOnlyBar {
  readonly date: string;
  readonly open: number;
}

/** 개별 평가일 아침(`09:00 KST` 시가 확정 직후)의 순수 사전(Ex-Ante) 신호 평가 결과. */
export interface ExAnteDailySignal {
  date: string;
  /** 축 1: 글로벌 매크로 점수 (`[-2.0, +2.0]`). */
  macroScore: number;
  usMomentumPart: number;
  vixPart: number;
  rateFxPart: number;
  /** 축 2: 전일 KRX 미시구조 점수 (`[-2.0, +2.0]`). */
  microScore: number;
  rangeContractionPart: number;
  closeStrengthPart: number;
  /** 축 3: 당일 개장 시가 갭 점수 (`[-1.5, +0.5]`). */
  gapScore: number;
  gapPct: number;
  /** 3대 축 합산 총점. */
  totalScore: number;
  /** 3대 축 합산 기준 4단계 레짐. */
  combinedRegime: ExAnteRegime;
  /** 시차 검증용 매칭 관측일 메타데이터 (`obs.date < date` 및 `DGS10` 추가 1영업일 래그 확인용). */
  matchedDates: {
    spxDate: string | null;
    ndxDate: string | null;
    vixDate: string | null;
    dgs10Date: string | null;
    dgs10SkippedLatestBeforeT: string | null;
    fxDate: string | null;
    priorBaseDate: string;
  };
  /** 지연(`> 10` 달력일) 여부 플래그. */
  staleFlags: {
    spxStale: boolean;
    ndxStale: boolean;
    vixStale: boolean;
    dgs10Stale: boolean;
    fxStale: boolean;
  };
  /** 미시구조 원시 측정값. */
  microMetrics: {
    isNr7: boolean;
    isNr4: boolean;
    isInsideDay: boolean;
    isWideRangeExhaustion: boolean;
    prevIbs: number;
    prevRelVol20: number;
  };
}

/** 주어진 활성 축 부분집합에 대해 도출된 조건부 실행 파라미터(당일 `high/low/close` 무참조). */
export interface ExAnteExecutionPlan {
  activeScore: number;
  regime: ExAnteRegime;
  dynamicK: number;
  allocationWeightPct: number;
  targetHoldDays: number;
  targetAsset: 'base' | 'leverage' | 'none';
}

/** 조건부 알파 실험실 개별 체결 레코드. */
export interface ExAnteTrade {
  entryDate: string;
  exitDate: string;
  isOpen: boolean;
  executedCode: string;
  isLeverageAsset: boolean;
  regimeAtEntry: ExAnteRegime;
  scoreAtEntry: number;
  macroScoreAtEntry: number;
  microScoreAtEntry: number;
  gapScoreAtEntry: number;
  prevRange: number;
  effectiveK: number;
  rawTargetPrice: number;
  triggerPrice: number;
  buyExecPrice: number;
  exitRefPrice: number;
  sellExecPrice: number;
  qty: number;
  allocationWeightPct: number;
  targetHoldDays: number;
  holdingDays: number;
  buyFeeWon: number;
  sellFeeWon: number;
  sellTaxWon: number;
  buySlippageWon: number;
  sellSlippageWon: number;
  roundTripCostWon: number;
  estimatedExitFrictionWon: number;
  netProfitWon: number;
  returnPct: number;
}

/** 하위 기간(전반기/후반기) 단일 단계 성과 요약. */
export interface ExAnteSubPeriodMetrics {
  periodId: 'first_half' | 'second_half';
  label: string;
  fromDate: string;
  toDate: string;
  tradingDays: number;
  startEquity: number;
  endEquity: number;
  returnPct: number;
  maxDrawdownPct: number;
  sharpeRatio: number;
  tradeCount: number;
}

/** 6단계 Ablation 중 단일 단계 시뮬레이션 결과. */
export interface ExAnteStepResult {
  id: ExAnteStepId;
  stepNumber: 0 | 1 | 2 | 3 | 4 | 5;
  label: string;
  shortLabel: string;
  description: string;
  activeAxes: readonly ExAnteAxisId[];
  usesLeverageSwitching: boolean;
  eligibleTradingDays: number;
  finalEquity: number;
  estimatedNetLiquidationEquity: number;
  netProfitWon: number;
  returnPct: number;
  deltaReturnPctVsBaseline: number;
  maxDrawdownPct: number;
  deltaMddPctVsBaseline: number;
  sharpeRatio: number;
  deltaSharpeVsBaseline: number;
  tradeCount: number;
  leverageTradeCount: number;
  skippedMissingLeverageBars: number;
  winCount: number;
  lossCount: number;
  flatCount: number;
  winRatePct: number;
  avgTradeReturnPct: number;
  payoffRatio: number | null;
  profitFactor: number | null;
  exposureDaysPct: number;
  totalFeeWon: number;
  totalSlippageWon: number;
  totalTaxWon: number;
  totalFrictionWon: number;
  openPositionAtEnd: boolean;
  equityCurve: WilliamsEquityPoint[];
  monthlyReturns: WilliamsMonthlyReturn[];
  subPeriods: [ExAnteSubPeriodMetrics, ExAnteSubPeriodMetrics];
  trades: ExAnteTrade[];
}

/** 4개 레짐 버킷별 실제 무조건 `K=0.5` 돌파 사후 검증 행 (Bucket Monotonicity). */
export interface ExAnteRegimeBucketRow {
  regime: ExAnteRegime;
  label: string;
  /** 해당 아침 레짐으로 분류된 유효 평가 거래일 수. */
  dayCount: number;
  /** 전체 유효 평가 거래일 대비 비중 (%). */
  daySharePct: number;
  /** 만약 그날 무조건 `K=0.5` 돌파로 진입했을 때(순수 원형 상태머신 기준) 실제 체결 건수. */
  unconditionalTradeCount: number;
  /** 실제 체결 건 중 수익(`netProfitWon > 0`) 건수. */
  unconditionalWinCount: number;
  /** 무조건 돌파 실제 승률 (%). */
  unconditionalWinRatePct: number;
  /** 무조건 돌파 평균 거래당 순수익률 (%). */
  unconditionalAvgTradeReturnPct: number;
  /** 무조건 돌파 누적 순손익 기여도 (원, 4개 버킷 합산 === 순수 `K=0.5` 원형 총순손익). */
  unconditionalCumulativeNetProfitWon: number;
  /** 이전 날 보유 여부와 무관하게 해당 아침 단독으로 `K=0.5` 돌파를 평가했을 때의 독립 체결 건수. */
  independentBreakoutCount: number;
  /** 독립 일별 돌파 기준 평균 거래당 순수익률 (%). */
  independentAvgReturnPct: number;
}

/**
 * 개별 사전정보 축(`Step 1, 2, 3`) 및 통합 단계(`Step 4, 5`)에 대한 사전 고정 임계 규칙 채택/기각 판정.
 * - `verdictCode`는 과최적화 방지를 위해 사전 고정된 수익률·MDD·샤프 변화량 임계 규칙으로 결정되며,
 *   `meanDailyExcessBps` 및 `bootstrapOutperformProbPct`(일별 차이 i.i.d. 재표본)는 보조 참고 지표로 함께 제공된다.
 */
export interface ExAnteSignalJudgment {
  targetId: 'macro' | 'micro' | 'gap' | 'combined_1x' | 'combined_leverage';
  stepId: ExAnteStepId;
  title: string;
  verdictCode: 'adopt_both' | 'adopt_defensive' | 'reject_noise';
  verdictLabel: string;
  lowSampleWarning: boolean;
  baselineReturnPct: number;
  stepReturnPct: number;
  deltaReturnPct: number;
  baselineMddPct: number;
  stepMddPct: number;
  deltaMddPct: number;
  mddRelativeChangePct: number;
  baselineSharpe: number;
  stepSharpe: number;
  deltaSharpe: number;
  tradeCount: number;
  /** 일별 초과수익률 평균 (bps/day). */
  meanDailyExcessBps: number;
  /** 결정론적 부트스트랩(1,000회)에서 누적 초과수익 > 0일 확률 (%). */
  bootstrapOutperformProbPct: number;
  rationale: string;
}

/** 시리즈별 신선도·결측·지연 집계 요약. */
export interface ExAnteSeriesFreshnessStat {
  id: MacroSeriesId | 'FX_261240';
  label: string;
  provided: boolean;
  totalObservations: number;
  matchedDays: number;
  staleNeutralDays: number;
  missingNeutralDays: number;
  maxCalendarLagDays: number;
}

/** 장전 조건부 알파 실험실 전체 산출 리포트. */
export interface WilliamsExAnteReport {
  config: WilliamsExAnteConfig;
  baselinePreset: ExAnteBaselinePreset;
  dataSummary: {
    baseTotalBars: number;
    leverageBarsProvided: boolean;
    leverageTotalBars: number;
    fxBarsProvided: boolean;
    fxTotalBars: number;
    warmupBaseBars: number;
    evalTotalBars: number;
    eligibleTradingDays: number;
    excludedWarmupEvalDays: number;
    postEvalBaseBars: number;
    firstEligibleDate: string;
    lastEligibleDate: string;
    subPeriodSplitDate: string;
    freshness: ExAnteSeriesFreshnessStat[];
  };
  steps: [
    ExAnteStepResult,
    ExAnteStepResult,
    ExAnteStepResult,
    ExAnteStepResult,
    ExAnteStepResult,
    ExAnteStepResult,
  ];
  stepMap: Record<ExAnteStepId, ExAnteStepResult>;
  bucketMonotonicity: ExAnteRegimeBucketRow[];
  bucketMonotonicitySummary: {
    aggressiveMinusVetoAvgReturnPctPt: number;
    aggressiveMinusVetoWinRatePctPt: number;
    vetoSavedLossWon: number;
    isDirectionallyMonotonic: boolean;
    headline: string;
  };
  signalJudgments: ExAnteSignalJudgment[];
  overallVerdict: {
    tone: 'alpha_confirmed' | 'defensive_only' | 'rejected_keep_baseline';
    badgeLabel: string;
    headline: string;
    summaryPoints: string[];
  };
  chartDates: string[];
  months: string[];
  dailySignals: ExAnteDailySignal[];
}

/** 값을 `[min, max]` 구간으로 클램프한다. */
function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * 오름차순 정렬된 `{ date: 'YYYYMMDD' }` 배열에서 `item.date < targetDate`를 만족하는
 * 가장 마지막 인덱스를 이진 탐색(`O(log N)`)으로 반환한다. 없으면 `-1`.
 */
export function findLastIndexStrictlyBefore<T extends { readonly date: string }>(
  sortedItems: readonly T[],
  targetDate: string,
): number {
  let lo = 0;
  let hi = sortedItems.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sortedItems[mid].date < targetDate) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo - 1;
}

/** 매크로 관측치 입력 배열을 `'YYYYMMDD'` 정규화·유한값 필터링·중복 제거·오름차순 정렬한다. */
export function preprocessMacroObservations(
  raw: readonly MacroObservation[] | undefined,
): MacroObservation[] {
  if (!raw || raw.length === 0) return [];
  const byDate = new Map<string, number>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const norm = normalizeYmd(item.date);
    if (!norm || !Number.isFinite(item.value)) continue;
    byDate.set(norm, item.value);
  }
  return [...byDate.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, value]) => ({ date, value }));
}

/** 기준 베이스라인 ID에 대응하는 프리셋 객체를 반환한다. */
export function getExAnteBaselinePreset(id: ExAnteBaselineId): ExAnteBaselinePreset {
  return EXANTE_BASELINE_PRESETS.find(p => p.id === id) ?? EXANTE_BASELINE_PRESETS[0];
}

/** 합산 점수(`score`)를 4단계 장전 레짐 등급으로 매핑한다. */
export function classifyExAnteRegime(score: number): ExAnteRegime {
  if (score >= 1.5) return 'aggressive';
  if (score >= 0.0) return 'normal';
  if (score > -1.5) return 'cautious';
  return 'veto';
}

/**
 * 한국 평가일 `T`(`todayOpenOnly.date`) 아침 `09:00 KST` 시가 확정 시점의 3대 사전정보 점수를 계산한다.
 * - 당일 시가 전용 `TodayOpenOnlyBar`(`open`만 포함)와 `date < T` 확정 과거 슬라이스(`priorBaseBars`)만 전달받으므로,
 *   타입과 런타임 양쪽 모두에서 당일 `high/low/close/volume` 및 미래 봉 참조가 구조적으로 불가능하다.
 */
export function evaluateExAnteDailySignal(params: {
  todayOpenOnly: TodayOpenOnlyBar;
  priorBaseBars: readonly WilliamsBar[];
  priorBaseRanges: readonly number[];
  priorBaseVolumes: readonly number[];
  spxObs: readonly MacroObservation[];
  spxValues: readonly number[];
  ndxObs: readonly MacroObservation[];
  vixObs: readonly MacroObservation[];
  dgs10Obs: readonly MacroObservation[];
  fxBars: readonly WilliamsBar[];
  fxCloses: readonly number[];
}): ExAnteDailySignal {
  const {
    todayOpenOnly,
    priorBaseBars,
    priorBaseRanges,
    priorBaseVolumes,
    spxObs,
    spxValues,
    ndxObs,
    vixObs,
    dgs10Obs,
    fxBars,
    fxCloses,
  } = params;

  const evalDate = todayOpenOnly.date;
  const priorCount = priorBaseBars.length;
  if (
    priorCount < 1 ||
    priorBaseRanges.length !== priorCount ||
    priorBaseVolumes.length !== priorCount
  ) {
    throw new Error('사전 신호 평가에는 최소 1개 이상의 정렬된 직전 확정 일봉 슬라이스가 필요합니다.');
  }
  if (priorBaseBars[priorCount - 1].date >= evalDate) {
    throw new Error(
      `Point-in-Time 시차 무결성 위반: priorBaseBars 마지막 날짜(${priorBaseBars[priorCount - 1].date})는 평가일(${evalDate}) 이전이어야 합니다.`,
    );
  }
  const evalEpochDays = ymdToEpochDays(evalDate);

  // -------------------------------------------------------------------------
  // 축 1: 글로벌 매크로 점수 [-2.0, +2.0]
  // -------------------------------------------------------------------------
  // 1-A. SP500 & NASDAQCOM (거래소 마감 즉시 확정 -> obs.date < T 최신 u_0, 직전 u_1)
  const spxIdx = findLastIndexStrictlyBefore(spxObs, evalDate);
  const spxDate = spxIdx >= 0 ? spxObs[spxIdx].date : null;
  const spxLag = spxDate ? evalEpochDays - ymdToEpochDays(spxDate) : Number.POSITIVE_INFINITY;
  const spxStale = spxDate !== null && spxLag > EXANTE_FRESH_MAX_CALENDAR_DAYS;
  const spxFresh = spxIdx >= 1 && !spxStale;
  const spxRetPct =
    spxFresh && spxObs[spxIdx - 1].value > 0
      ? (spxObs[spxIdx].value / spxObs[spxIdx - 1].value - 1) * 100
      : null;
  const spxSma20 =
    spxFresh && spxIdx >= 19 ? computeTrailingSma(spxValues, 20, spxIdx + 1) : null;

  const ndxIdx = findLastIndexStrictlyBefore(ndxObs, evalDate);
  const ndxDate = ndxIdx >= 0 ? ndxObs[ndxIdx].date : null;
  const ndxLag = ndxDate ? evalEpochDays - ymdToEpochDays(ndxDate) : Number.POSITIVE_INFINITY;
  const ndxStale = ndxDate !== null && ndxLag > EXANTE_FRESH_MAX_CALENDAR_DAYS;
  const ndxFresh = ndxIdx >= 1 && !ndxStale;
  const ndxRetPct =
    ndxFresh && ndxObs[ndxIdx - 1].value > 0
      ? (ndxObs[ndxIdx].value / ndxObs[ndxIdx - 1].value - 1) * 100
      : null;

  let usRetPct: number | null = null;
  if (spxRetPct !== null && ndxRetPct !== null) {
    usRetPct = (spxRetPct + ndxRetPct) / 2;
  } else if (spxRetPct !== null) {
    usRetPct = spxRetPct;
  } else if (ndxRetPct !== null) {
    usRetPct = ndxRetPct;
  }

  let usMomentumPart = 0;
  if (usRetPct !== null) {
    if (usRetPct >= 0.4 && spxFresh && spxSma20 !== null && spxObs[spxIdx].value > spxSma20) {
      usMomentumPart = 1.0;
    } else if (usRetPct <= -0.8) {
      usMomentumPart = -1.0;
    }
  }

  // 1-B. VIXCLS 공포 레짐 (위험 조건 vix >= 25 || vixChangePct >= +10.0 우선 판정 후 안정 조건 적용)
  const vixIdx = findLastIndexStrictlyBefore(vixObs, evalDate);
  const vixDate = vixIdx >= 0 ? vixObs[vixIdx].date : null;
  const vixLag = vixDate ? evalEpochDays - ymdToEpochDays(vixDate) : Number.POSITIVE_INFINITY;
  const vixStale = vixDate !== null && vixLag > EXANTE_FRESH_MAX_CALENDAR_DAYS;
  const vixFresh = vixIdx >= 0 && !vixStale;
  let vixPart = 0;
  if (vixFresh) {
    const vix = vixObs[vixIdx].value;
    const vixChangePct =
      vixIdx >= 1 && vixObs[vixIdx - 1].value > 0
        ? (vix / vixObs[vixIdx - 1].value - 1) * 100
        : null;
    if (vix >= 25 || (vixChangePct !== null && vixChangePct >= 10.0)) {
      vixPart = -1.0;
    } else if (vix < 18 || (vixChangePct !== null && vixChangePct <= -5.0)) {
      vixPart = 0.5;
    }
  }

  // 1-C. 연준 H.15 DGS10 (1영업일 공표 시차 보정: obs.date < T 중 최신 u_{-1} 건너뛰고 u_{-2}, u_{-3} 사용)
  //      & 261240 KODEX 미국달러선물 (fxBar.date < T 확정 봉 참조)
  const dgsLastBeforeT = findLastIndexStrictlyBefore(dgs10Obs, evalDate);
  const dgs10SkippedLatestBeforeT =
    dgsLastBeforeT >= 0 ? dgs10Obs[dgsLastBeforeT].date : null;
  const dgsIdx = dgsLastBeforeT - 1; // H.15 1영업일 추가 래그 적용 확정 인덱스 (u_{-2})
  const dgs10Date = dgsIdx >= 0 ? dgs10Obs[dgsIdx].date : null;
  const dgsLag = dgs10Date ? evalEpochDays - ymdToEpochDays(dgs10Date) : Number.POSITIVE_INFINITY;
  const dgs10Stale = dgs10Date !== null && dgsLag > EXANTE_FRESH_MAX_CALENDAR_DAYS;
  const dgsFresh = dgsIdx >= 1 && !dgs10Stale;
  const dgs10DiffPctPt = dgsFresh ? dgs10Obs[dgsIdx].value - dgs10Obs[dgsIdx - 1].value : null;

  const fxIdx = findLastIndexStrictlyBefore(fxBars, evalDate);
  const fxDate = fxIdx >= 0 ? fxBars[fxIdx].date : null;
  const fxLag = fxDate ? evalEpochDays - ymdToEpochDays(fxDate) : Number.POSITIVE_INFINITY;
  const fxStale = fxDate !== null && fxLag > EXANTE_FRESH_MAX_CALENDAR_DAYS;
  const fxFresh = fxIdx >= 19 && !fxStale;
  const fxClose = fxFresh ? fxBars[fxIdx].close : null;
  const fxSma20 = fxFresh ? computeTrailingSma(fxCloses, 20, fxIdx + 1) : null;
  const fxRetPct =
    fxFresh && fxBars[fxIdx - 1].close > 0
      ? (fxBars[fxIdx].close / fxBars[fxIdx - 1].close - 1) * 100
      : null;

  let rateFxPart = 0;
  const fxSpike =
    fxClose !== null &&
    fxSma20 !== null &&
    fxRetPct !== null &&
    (fxRetPct >= 0.7 || (fxClose > fxSma20 && fxRetPct > 0.25));
  const rateSpike = dgs10DiffPctPt !== null && dgs10DiffPctPt >= 0.08;

  if (fxSpike || rateSpike) {
    rateFxPart = -0.5;
  } else if (
    fxClose !== null &&
    fxSma20 !== null &&
    fxClose < fxSma20 &&
    dgs10DiffPctPt !== null &&
    dgs10DiffPctPt <= 0.05
  ) {
    rateFxPart = 0.5;
  }

  const macroScore = clamp(usMomentumPart + vixPart + rateFxPart, -2.0, 2.0);

  // -------------------------------------------------------------------------
  // 축 2: 전일 KRX 미시구조·에너지 응축 점수 [-2.0, +2.0] (오직 T-1 이하 확정 슬라이스만 참조)
  // -------------------------------------------------------------------------
  const prev = priorBaseBars[priorCount - 1];
  const prev2 = priorCount >= 2 ? priorBaseBars[priorCount - 2] : null;
  const prevRange = priorBaseRanges[priorCount - 1];
  const meanRange20 =
    priorCount >= 20 ? computeTrailingSma(priorBaseRanges, 20, priorCount) : prevRange;

  let isNr4 = false;
  if (priorCount >= 4) {
    isNr4 = true;
    for (let k = priorCount - 4; k < priorCount - 1; k++) {
      if (prevRange > priorBaseRanges[k]) {
        isNr4 = false;
        break;
      }
    }
  }

  let isNr7 = false;
  if (priorCount >= 7) {
    isNr7 = true;
    for (let k = priorCount - 7; k < priorCount - 1; k++) {
      if (prevRange > priorBaseRanges[k]) {
        isNr7 = false;
        break;
      }
    }
  }

  const isInsideDay =
    prev2 !== null && prev.high < prev2.high && prev.low > prev2.low;
  const isWideRangeExhaustion = meanRange20 > 0 && prevRange >= 1.8 * meanRange20;

  let rangeContractionPart = 0;
  if (isWideRangeExhaustion) {
    rangeContractionPart = -1.0;
  } else if (isNr7 || isNr4 || isInsideDay) {
    rangeContractionPart = 1.0;
  }

  const prevIbs = prevRange > 0 ? (prev.close - prev.low) / prevRange : 0.5;
  const volSma20 =
    priorCount >= 20 ? computeTrailingSma(priorBaseVolumes, 20, priorCount) : prev.volume;
  const prevRelVol20 = volSma20 > 0 ? prev.volume / volSma20 : 1.0;

  let closeStrengthPart = 0;
  if (prevIbs >= 0.65 && prevRelVol20 >= 1.0) {
    closeStrengthPart = 1.0;
  } else if (prevIbs <= 0.3 && prevRelVol20 >= 1.1) {
    closeStrengthPart = -1.0;
  }

  const microScore = clamp(rangeContractionPart + closeStrengthPart, -2.0, 2.0);

  // -------------------------------------------------------------------------
  // 축 3: 개장 동시호가 시가 갭 점수 [-1.5, +0.5] (today.open & prev.close만 참조)
  // -------------------------------------------------------------------------
  const gapPct = prev.close > 0 ? (todayOpenOnly.open / prev.close - 1) * 100 : 0;
  let gapScore = 0;
  if (gapPct >= 0.0 && gapPct <= 1.0) {
    gapScore = 0.5;
  } else if (gapPct > 2.0) {
    gapScore = -1.5;
  } else if (gapPct < -1.5) {
    gapScore = -1.0;
  }

  const totalScore = macroScore + microScore + gapScore;
  const combinedRegime = classifyExAnteRegime(totalScore);

  return {
    date: evalDate,
    macroScore,
    usMomentumPart,
    vixPart,
    rateFxPart,
    microScore,
    rangeContractionPart,
    closeStrengthPart,
    gapScore,
    gapPct,
    totalScore,
    combinedRegime,
    matchedDates: {
      spxDate,
      ndxDate,
      vixDate,
      dgs10Date,
      dgs10SkippedLatestBeforeT,
      fxDate,
      priorBaseDate: prev.date,
    },
    staleFlags: {
      spxStale,
      ndxStale,
      vixStale,
      dgs10Stale,
      fxStale,
    },
    microMetrics: {
      isNr7,
      isNr4,
      isInsideDay,
      isWideRangeExhaustion,
      prevIbs,
      prevRelVol20,
    },
  };
}

/**
 * 사전 계산된 `ExAnteDailySignal`과 활성 축 설정만으로 당일 아침의 동적 K·배정 비중·보유일·집행 종목을 결정한다.
 * 당일 장중 고가/저가/종가는 전혀 입력받지 않는다.
 */
export function buildExAnteExecutionPlan(params: {
  signal: ExAnteDailySignal;
  activeAxes: readonly ExAnteAxisId[];
  baseKToday: number;
  enableAggressiveHoldExtension: boolean;
  usesLeverageSwitching: boolean;
}): ExAnteExecutionPlan {
  const {
    signal,
    activeAxes,
    baseKToday,
    enableAggressiveHoldExtension,
    usesLeverageSwitching,
  } = params;

  // Step 0: 활성 축이 비어 있으면 무조건 Baseline 실행 계획 반환
  if (activeAxes.length === 0) {
    return {
      activeScore: 0,
      regime: 'normal',
      dynamicK: baseKToday,
      allocationWeightPct: 100,
      targetHoldDays: 1,
      targetAsset: 'base',
    };
  }

  let activeScore = 0;
  for (const axis of activeAxes) {
    if (axis === 'macro') activeScore += signal.macroScore;
    else if (axis === 'micro') activeScore += signal.microScore;
    else if (axis === 'gap') activeScore += signal.gapScore;
  }

  const regime = classifyExAnteRegime(activeScore);
  switch (regime) {
    case 'aggressive':
      return {
        activeScore,
        regime,
        dynamicK: Math.max(0.25, baseKToday - 0.12),
        allocationWeightPct: 100,
        targetHoldDays: enableAggressiveHoldExtension ? 2 : 1,
        targetAsset: usesLeverageSwitching ? 'leverage' : 'base',
      };
    case 'normal':
      return {
        activeScore,
        regime,
        dynamicK: baseKToday,
        allocationWeightPct: 80,
        targetHoldDays: 1,
        targetAsset: 'base',
      };
    case 'cautious':
      return {
        activeScore,
        regime,
        dynamicK: Math.min(0.85, baseKToday + 0.15),
        allocationWeightPct: 35,
        targetHoldDays: 1,
        targetAsset: 'base',
      };
    case 'veto':
      return {
        activeScore,
        regime,
        dynamicK: baseKToday,
        allocationWeightPct: 0,
        targetHoldDays: 1,
        targetAsset: 'none',
      };
  }
}

/** 월별 성과 분해 행을 산출한다 (유효 평가 거래일 구간 기준). */
function buildExAnteMonthlyReturns(
  capital: number,
  eligibleBars: readonly WilliamsBar[],
  finalEquity: number,
  equityCurve: readonly WilliamsEquityPoint[],
  trades: readonly ExAnteTrade[],
): WilliamsMonthlyReturn[] {
  const months: string[] = [];
  for (const bar of eligibleBars) {
    const ym = `${bar.date.slice(0, 4)}-${bar.date.slice(4, 6)}`;
    if (months.at(-1) !== ym) {
      months.push(ym);
    }
  }
  if (months.length === 0) return [];

  const monthSet = new Set(months);
  const lastEquityByMonth = new Map<string, number>();
  for (const pt of equityCurve) {
    const ym = `${pt.date.slice(0, 4)}-${pt.date.slice(4, 6)}`;
    if (monthSet.has(ym)) {
      lastEquityByMonth.set(ym, pt.equity);
    }
  }
  lastEquityByMonth.set(months[months.length - 1], finalEquity);

  const tradesByMonth = new Map<string, number>();
  for (const t of trades) {
    const ym = `${t.entryDate.slice(0, 4)}-${t.entryDate.slice(4, 6)}`;
    tradesByMonth.set(ym, (tradesByMonth.get(ym) ?? 0) + 1);
  }

  const rows: WilliamsMonthlyReturn[] = [];
  let startEq = capital;
  for (const month of months) {
    const endEq = lastEquityByMonth.get(month) ?? startEq;
    const profitWon = endEq - startEq;
    const returnPct = startEq > 0 ? (endEq / startEq - 1) * 100 : 0;
    rows.push({
      month,
      returnPct,
      tradeCount: tradesByMonth.get(month) ?? 0,
      profitWon,
    });
    startEq = endEq;
  }
  return rows;
}

/** 구간 시작 자산과 일별 자산 포인트로 최대 낙폭(%)을 계산한다. */
function computeMaxDrawdownFromPoints(
  startEquity: number,
  points: readonly WilliamsEquityPoint[],
): number {
  let peak = startEquity;
  let maxDd = 0;
  for (const pt of points) {
    peak = Math.max(peak, pt.equity);
    const dd = peak > 0 ? ((peak - pt.equity) / peak) * 100 : 0;
    maxDd = Math.max(maxDd, dd);
  }
  return maxDd;
}

/**
 * 유효 평가 구간을 거래일 중앙값으로 전반기(`Sub-period 1`)와 후반기(`Sub-period 2`)로 동적 분할하여
 * 경계일 보유 연장 포지션도 일별 마크투마켓 자산곡선 기준 이중 집계·누락 0건으로 정산한다.
 */
function buildSubPeriodStability(
  capital: number,
  eligibleBars: readonly WilliamsBar[],
  equityCurve: readonly WilliamsEquityPoint[],
  finalEquity: number,
  trades: readonly ExAnteTrade[],
): [ExAnteSubPeriodMetrics, ExAnteSubPeriodMetrics] {
  const n = eligibleBars.length;
  const splitIdx = Math.max(1, Math.ceil(n / 2));
  const firstBars = eligibleBars.slice(0, splitIdx);
  const secondBars = eligibleBars.slice(splitIdx);

  const eqByDate = new Map(equityCurve.map(pt => [pt.date, pt]));

  let runningEq = capital;
  const firstPoints: WilliamsEquityPoint[] = firstBars.map(b => {
    const hit = eqByDate.get(b.date);
    if (hit) runningEq = hit.equity;
    return { date: b.date, equity: runningEq, drawdownPct: hit?.drawdownPct ?? 0 };
  });

  const firstStartEq = capital;
  const firstEndEq =
    secondBars.length === 0
      ? finalEquity
      : (firstPoints.at(-1)?.equity ?? firstStartEq);
  if (secondBars.length === 0 && firstPoints.length > 0) {
    firstPoints[firstPoints.length - 1] = {
      ...firstPoints[firstPoints.length - 1],
      equity: finalEquity,
    };
  }

  const firstFrom = firstBars[0].date;
  const firstTo = firstBars[firstBars.length - 1].date;
  const firstTrades = trades.filter(t => t.entryDate <= firstTo).length;

  const firstMetrics: ExAnteSubPeriodMetrics = {
    periodId: 'first_half',
    label: `전반기 (${formatYmdIso(firstFrom)} ~ ${formatYmdIso(firstTo)})`,
    fromDate: firstFrom,
    toDate: firstTo,
    tradingDays: firstBars.length,
    startEquity: firstStartEq,
    endEquity: firstEndEq,
    returnPct: firstStartEq > 0 ? (firstEndEq / firstStartEq - 1) * 100 : 0,
    maxDrawdownPct: computeMaxDrawdownFromPoints(firstStartEq, firstPoints),
    sharpeRatio: computeAnnualizedSharpeFromEquity(firstStartEq, firstPoints),
    tradeCount: firstTrades,
  };

  if (secondBars.length === 0) {
    return [
      firstMetrics,
      {
        periodId: 'second_half',
        label: '후반기 (해당 없음)',
        fromDate: firstTo,
        toDate: firstTo,
        tradingDays: 0,
        startEquity: firstEndEq,
        endEquity: finalEquity,
        returnPct: 0,
        maxDrawdownPct: 0,
        sharpeRatio: 0,
        tradeCount: 0,
      },
    ];
  }

  const secondStartEq = firstEndEq;
  let runningEq2 = secondStartEq;
  const secondPoints: WilliamsEquityPoint[] = secondBars.map(b => {
    const hit = eqByDate.get(b.date);
    if (hit) runningEq2 = hit.equity;
    return { date: b.date, equity: runningEq2, drawdownPct: hit?.drawdownPct ?? 0 };
  });

  // 기간 말(evalTo) 진입 포지션의 후속 봉 시가 완결 손익을 후반기 종료 자산에 정확히 귀속시켜
  // (1 + R1) * (1 + R2) === (1 + R_total) 복리 항등식을 엄격히 보존한다.
  const postEvalPoints = equityCurve.filter(pt => pt.date > secondBars[secondBars.length - 1].date);
  for (const postPt of postEvalPoints) {
    secondPoints.push(postPt);
  }
  if (secondPoints.length > 0 && secondPoints[secondPoints.length - 1].equity !== finalEquity) {
    secondPoints[secondPoints.length - 1] = {
      ...secondPoints[secondPoints.length - 1],
      equity: finalEquity,
    };
  }

  const secondFrom = secondBars[0].date;
  const secondTo = secondBars[secondBars.length - 1].date;
  const secondTrades = trades.filter(t => t.entryDate > firstTo).length;

  const secondMetrics: ExAnteSubPeriodMetrics = {
    periodId: 'second_half',
    label: `후반기 (${formatYmdIso(secondFrom)} ~ ${formatYmdIso(secondTo)})`,
    fromDate: secondFrom,
    toDate: secondTo,
    tradingDays: secondBars.length,
    startEquity: secondStartEq,
    endEquity: finalEquity,
    returnPct: secondStartEq > 0 ? (finalEquity / secondStartEq - 1) * 100 : 0,
    maxDrawdownPct: computeMaxDrawdownFromPoints(secondStartEq, secondPoints),
    sharpeRatio: computeAnnualizedSharpeFromEquity(secondStartEq, secondPoints),
    tradeCount: secondTrades,
  };

  return [firstMetrics, secondMetrics];
}

interface StepSimulationSpec {
  id: ExAnteStepId;
  stepNumber: 0 | 1 | 2 | 3 | 4 | 5;
  label: string;
  shortLabel: string;
  description: string;
  activeAxes: readonly ExAnteAxisId[];
  usesLeverageSwitching: boolean;
}

/**
 * 단일 Ablation 단계를 동일 유효 평가일 집합(`eligibleMask`) 위에서 단일 포지션 상태머신으로 시뮬레이션한다.
 */
function simulateExAnteStep(params: {
  spec: StepSimulationSpec;
  config: WilliamsExAnteConfig;
  baseline: ExAnteBaselinePreset;
  baseBars: readonly WilliamsBar[];
  baseCloses: readonly number[];
  baseNoises: readonly number[];
  levBarByDate: ReadonlyMap<string, WilliamsBar>;
  evalStartIndex: number;
  evalEndIndex: number;
  eligibleMask: readonly boolean[];
  eligibleBars: readonly WilliamsBar[];
  signalByIndex: ReadonlyMap<number, ExAnteDailySignal>;
}): Omit<
  ExAnteStepResult,
  'deltaReturnPctVsBaseline' | 'deltaMddPctVsBaseline' | 'deltaSharpeVsBaseline'
> {
  const {
    spec,
    config,
    baseline,
    baseBars,
    baseCloses,
    baseNoises,
    levBarByDate,
    evalStartIndex,
    evalEndIndex,
    eligibleMask,
    eligibleBars,
    signalByIndex,
  } = params;

  const { capital, feeBps, slippageBps, taxBps, tickMode } = config;
  const baseCode = (config.baseSymbolCode ?? '069500').trim().toUpperCase() || '069500';
  const levCode = (config.leverageSymbolCode ?? '122630').trim().toUpperCase() || '122630';
  const allowSameDayReentry = config.allowSameDayReentry === true;

  let cash = capital;
  let peak = capital;
  let maxDrawdownPct = 0;
  let totalFeeWon = 0;
  let totalSlippageWon = 0;
  let totalTaxWon = 0;
  let exposedEligibleDays = 0;
  let skippedMissingLeverageBars = 0;
  let openPositionAtEnd = false;

  interface OpenExAntePosition {
    entryIndex: number;
    entryDate: string;
    executedCode: string;
    isLeverageAsset: boolean;
    regimeAtEntry: ExAnteRegime;
    scoreAtEntry: number;
    macroScoreAtEntry: number;
    microScoreAtEntry: number;
    gapScoreAtEntry: number;
    prevRange: number;
    effectiveK: number;
    rawTargetPrice: number;
    triggerPrice: number;
    buyExecPrice: number;
    qty: number;
    buyFeeWon: number;
    buySlippageWon: number;
    allocationWeightPct: number;
    targetHoldDays: number;
    lastMarkPrice: number;
  }

  let openPos: OpenExAntePosition | null = null;
  const equityCurve: WilliamsEquityPoint[] = [];
  const trades: ExAnteTrade[] = [];

  for (let i = evalStartIndex; i < baseBars.length; i++) {
    const todayBase = baseBars[i];
    const inEvalWindow = i <= evalEndIndex;

    if (!inEvalWindow && openPos === null) {
      break;
    }

    let exitedToday = false;

    // 1) 보유 포지션 만기 도래 시 시가(open) 청산
    if (openPos !== null && i - openPos.entryIndex >= openPos.targetHoldDays) {
      const exitAssetBar = openPos.isLeverageAsset
        ? levBarByDate.get(todayBase.date)
        : todayBase;

      // 만약 레버리지 보유 중 해당 거래일 레버리지 봉이 일시 결측이면 다음 가용 거래일 시가까지 청산을 이연
      if (exitAssetBar !== undefined) {
        const sellRef = exitAssetBar.open;
        const sellExecPrice = sellRef * (1 - slippageBps / 10_000);
        const sellFeeWon = Math.round((openPos.qty * sellExecPrice * feeBps) / 10_000);
        const sellTaxWon = Math.round((openPos.qty * sellExecPrice * taxBps) / 10_000);
        const sellSlippageWon = Math.abs(sellRef - sellExecPrice) * openPos.qty;
        const netProceeds = openPos.qty * sellExecPrice - sellFeeWon - sellTaxWon;
        cash = cash + netProceeds;
        if (cash < 0) cash = 0;

        totalFeeWon += sellFeeWon;
        totalSlippageWon += sellSlippageWon;
        totalTaxWon += sellTaxWon;

        const invested = openPos.qty * openPos.buyExecPrice + openPos.buyFeeWon;
        const netProfitWon = netProceeds - invested;
        trades.push({
          entryDate: openPos.entryDate,
          exitDate: todayBase.date,
          isOpen: false,
          executedCode: openPos.executedCode,
          isLeverageAsset: openPos.isLeverageAsset,
          regimeAtEntry: openPos.regimeAtEntry,
          scoreAtEntry: openPos.scoreAtEntry,
          macroScoreAtEntry: openPos.macroScoreAtEntry,
          microScoreAtEntry: openPos.microScoreAtEntry,
          gapScoreAtEntry: openPos.gapScoreAtEntry,
          prevRange: openPos.prevRange,
          effectiveK: openPos.effectiveK,
          rawTargetPrice: openPos.rawTargetPrice,
          triggerPrice: openPos.triggerPrice,
          buyExecPrice: openPos.buyExecPrice,
          exitRefPrice: sellRef,
          sellExecPrice,
          qty: openPos.qty,
          allocationWeightPct: openPos.allocationWeightPct,
          targetHoldDays: openPos.targetHoldDays,
          holdingDays: i - openPos.entryIndex,
          buyFeeWon: openPos.buyFeeWon,
          sellFeeWon,
          sellTaxWon,
          buySlippageWon: openPos.buySlippageWon,
          sellSlippageWon,
          roundTripCostWon:
            openPos.buyFeeWon +
            sellFeeWon +
            sellTaxWon +
            openPos.buySlippageWon +
            sellSlippageWon,
          estimatedExitFrictionWon: 0,
          netProfitWon,
          returnPct: invested > 0 ? (netProfitWon / invested) * 100 : 0,
        });

        openPos = null;
        exitedToday = true;
      }
    }

    // 2) 동일 유효 표본 거래일(eligibleMask[i])에서만 신규 진입 판정 (단일 포지션 상태머신: openPos === null 필수)
    if (
      inEvalWindow &&
      eligibleMask[i] &&
      openPos === null &&
      (!exitedToday || allowSameDayReentry)
    ) {
      const prevBase = baseBars[i - 1];
      let trendOk = true;
      if (baseline.trendMaPeriod !== null) {
        const smaVal = computeTrailingSma(baseCloses, baseline.trendMaPeriod, i);
        trendOk = prevBase.close > smaVal;
      }

      if (trendOk) {
        const signal = signalByIndex.get(i)!;
        const baseKToday = baseline.useAdaptiveNoise
          ? computeTrailingSma(baseNoises, baseline.noiseLookback, i)
          : baseline.baseK;

        const plan = buildExAnteExecutionPlan({
          signal,
          activeAxes: spec.activeAxes,
          baseKToday,
          enableAggressiveHoldExtension: config.enableAggressiveHoldExtension,
          usesLeverageSwitching: spec.usesLeverageSwitching && config.enableLeverageSwitching,
        });

        if (plan.targetAsset !== 'none' && plan.allocationWeightPct > 0) {
          let execTodayBar: WilliamsBar | null = todayBase;
          let execPrevBar: WilliamsBar | null = prevBase;
          let executedCode = baseCode;
          let isLeverageAsset = false;

          if (plan.targetAsset === 'leverage') {
            isLeverageAsset = true;
            executedCode = levCode;
            const todayLev = levBarByDate.get(todayBase.date) ?? null;
            const prevLev = levBarByDate.get(prevBase.date) ?? null;
            if (!todayLev || !prevLev) {
              // 122630 당일/직전 봉 결측 시 069500으로 대체하지 않고 스킵하며 카운트 기록
              skippedMissingLeverageBars += 1;
              execTodayBar = null;
              execPrevBar = null;
            } else {
              execTodayBar = todayLev;
              execPrevBar = prevLev;
            }
          }

          if (execTodayBar !== null && execPrevBar !== null) {
            const prevRange = execPrevBar.high - execPrevBar.low;
            if (prevRange > 0) {
              const rawTargetPrice = execTodayBar.open + plan.dynamicK * prevRange;
              const triggerPrice = applyTickCeil(
                Math.max(execTodayBar.open, rawTargetPrice),
                tickMode,
              );

              if (execTodayBar.high >= triggerPrice) {
                const buyExecPrice = triggerPrice * (1 + slippageBps / 10_000);
                const allocationWeight = plan.allocationWeightPct / 100;
                const budget = cash * allocationWeight;
                const { qty, buyFeeWon } = computeSafeBuyOrder(
                  cash,
                  budget,
                  buyExecPrice,
                  feeBps,
                );

                if (qty > 0) {
                  const buySlippageWon = Math.abs(buyExecPrice - triggerPrice) * qty;
                  cash = cash - (qty * buyExecPrice + buyFeeWon);
                  if (cash < 0) cash = 0;
                  totalFeeWon += buyFeeWon;
                  totalSlippageWon += buySlippageWon;

                  openPos = {
                    entryIndex: i,
                    entryDate: todayBase.date,
                    executedCode,
                    isLeverageAsset,
                    regimeAtEntry: plan.regime,
                    scoreAtEntry: plan.activeScore,
                    macroScoreAtEntry: signal.macroScore,
                    microScoreAtEntry: signal.microScore,
                    gapScoreAtEntry: signal.gapScore,
                    prevRange,
                    effectiveK: plan.dynamicK,
                    rawTargetPrice,
                    triggerPrice,
                    buyExecPrice,
                    qty,
                    buyFeeWon,
                    buySlippageWon,
                    allocationWeightPct: plan.allocationWeightPct,
                    targetHoldDays: plan.targetHoldDays,
                    lastMarkPrice: execTodayBar.close,
                  };
                }
              }
            }
          }
        }
      }
    }

    // 3) 일별 마크투마켓 자산 평가
    if (inEvalWindow && eligibleMask[i] && openPos !== null) {
      exposedEligibleDays += 1;
    }

    let equity = cash;
    if (openPos !== null) {
      const markBar = openPos.isLeverageAsset
        ? levBarByDate.get(todayBase.date)
        : todayBase;
      if (markBar) {
        openPos.lastMarkPrice = markBar.close;
      }
      equity = cash + openPos.qty * openPos.lastMarkPrice;
    }

    if (!inEvalWindow || eligibleMask[i]) {
      peak = Math.max(peak, equity);
      const drawdownPct = peak > 0 ? ((peak - equity) / peak) * 100 : 0;
      maxDrawdownPct = Math.max(maxDrawdownPct, drawdownPct);
      equityCurve.push({ date: todayBase.date, equity, drawdownPct });
    }

    if (!inEvalWindow && openPos === null) {
      break;
    }
  }

  const finalEquity = equityCurve.at(-1)?.equity ?? capital;
  let estimatedNetLiquidationEquity = finalEquity;

  if (openPos !== null) {
    openPositionAtEnd = true;
    const lastBaseBar = baseBars[baseBars.length - 1];
    const markPrice = openPos.lastMarkPrice;
    const invested = openPos.qty * openPos.buyExecPrice + openPos.buyFeeWon;
    const markValue = openPos.qty * markPrice;
    const estSellExec = markPrice * (1 - slippageBps / 10_000);
    const estSellFee = Math.round((openPos.qty * estSellExec * feeBps) / 10_000);
    const estSellTax = Math.round((openPos.qty * estSellExec * taxBps) / 10_000);
    const estSellSlippage = Math.abs(markPrice - estSellExec) * openPos.qty;
    const estimatedExitFrictionWon = estSellFee + estSellTax + estSellSlippage;
    estimatedNetLiquidationEquity = Math.max(0, finalEquity - estimatedExitFrictionWon);

    const netProfitWon = markValue - invested;
    trades.push({
      entryDate: openPos.entryDate,
      exitDate: lastBaseBar.date,
      isOpen: true,
      executedCode: openPos.executedCode,
      isLeverageAsset: openPos.isLeverageAsset,
      regimeAtEntry: openPos.regimeAtEntry,
      scoreAtEntry: openPos.scoreAtEntry,
      macroScoreAtEntry: openPos.macroScoreAtEntry,
      microScoreAtEntry: openPos.microScoreAtEntry,
      gapScoreAtEntry: openPos.gapScoreAtEntry,
      prevRange: openPos.prevRange,
      effectiveK: openPos.effectiveK,
      rawTargetPrice: openPos.rawTargetPrice,
      triggerPrice: openPos.triggerPrice,
      buyExecPrice: openPos.buyExecPrice,
      exitRefPrice: markPrice,
      sellExecPrice: markPrice,
      qty: openPos.qty,
      allocationWeightPct: openPos.allocationWeightPct,
      targetHoldDays: openPos.targetHoldDays,
      holdingDays: baseBars.length - 1 - openPos.entryIndex,
      buyFeeWon: openPos.buyFeeWon,
      sellFeeWon: 0,
      sellTaxWon: 0,
      buySlippageWon: openPos.buySlippageWon,
      sellSlippageWon: 0,
      roundTripCostWon: openPos.buyFeeWon + openPos.buySlippageWon,
      estimatedExitFrictionWon,
      netProfitWon,
      returnPct: invested > 0 ? (netProfitWon / invested) * 100 : 0,
    });
  }

  const netProfitWon = finalEquity - capital;
  const returnPct = (finalEquity / capital - 1) * 100;
  const sharpeRatio = computeAnnualizedSharpeFromEquity(capital, equityCurve);

  const tradeCount = trades.length;
  const leverageTradeCount = trades.filter(t => t.isLeverageAsset).length;
  const wins = trades.filter(t => t.netProfitWon > 0);
  const losses = trades.filter(t => t.netProfitWon < 0);
  const winCount = wins.length;
  const lossCount = losses.length;
  const flatCount = tradeCount - winCount - lossCount;
  const winRatePct = tradeCount > 0 ? (winCount / tradeCount) * 100 : 0;
  const avgTradeReturnPct =
    tradeCount > 0 ? trades.reduce((s, t) => s + t.returnPct, 0) / tradeCount : 0;

  const avgWinPct = winCount > 0 ? wins.reduce((s, t) => s + t.returnPct, 0) / winCount : 0;
  const avgLossPct = lossCount > 0 ? losses.reduce((s, t) => s + t.returnPct, 0) / lossCount : 0;
  const payoffRatio =
    lossCount > 0 && Math.abs(avgLossPct) > 1e-12
      ? avgWinPct / Math.abs(avgLossPct)
      : winCount > 0
        ? null
        : 0;

  const grossProfit = wins.reduce((s, t) => s + t.netProfitWon, 0);
  const grossLoss = Math.abs(losses.reduce((s, t) => s + t.netProfitWon, 0));
  const profitFactor =
    grossLoss > 1e-9 ? grossProfit / grossLoss : grossProfit > 0 ? null : 0;

  const exposureDaysPct =
    eligibleBars.length > 0 ? (exposedEligibleDays / eligibleBars.length) * 100 : 0;
  const monthlyReturns = buildExAnteMonthlyReturns(
    capital,
    eligibleBars,
    finalEquity,
    equityCurve,
    trades,
  );
  const subPeriods = buildSubPeriodStability(
    capital,
    eligibleBars,
    equityCurve,
    finalEquity,
    trades,
  );

  return {
    id: spec.id,
    stepNumber: spec.stepNumber,
    label: spec.label,
    shortLabel: spec.shortLabel,
    description: spec.description,
    activeAxes: spec.activeAxes,
    usesLeverageSwitching: spec.usesLeverageSwitching,
    eligibleTradingDays: eligibleBars.length,
    finalEquity,
    estimatedNetLiquidationEquity,
    netProfitWon,
    returnPct,
    maxDrawdownPct,
    sharpeRatio,
    tradeCount,
    leverageTradeCount,
    skippedMissingLeverageBars,
    winCount,
    lossCount,
    flatCount,
    winRatePct,
    avgTradeReturnPct,
    payoffRatio,
    profitFactor,
    exposureDaysPct,
    totalFeeWon,
    totalSlippageWon,
    totalTaxWon,
    totalFrictionWon: totalFeeWon + totalSlippageWon + totalTaxWon,
    openPositionAtEnd,
    equityCurve,
    monthlyReturns,
    subPeriods,
    trades,
  };
}

/**
 * 4개 레짐 버킷별 실제 무조건 `K=0.5` 돌파 사후 검증표(Bucket Monotonicity)를 산출한다.
 * - 순수 무조건 `K=0.5` 무필터 1일 보유 상태머신 결과와 독립 일별 돌파 결과를 함께 집계하여
 *   각 아침 레짐 등급의 사후 승률·평균 수익률·누적 손익 인과성을 증명한다.
 */
function computeRegimeBucketMonotonicity(params: {
  baseBars: readonly WilliamsBar[];
  evalStartIndex: number;
  evalEndIndex: number;
  eligibleMask: readonly boolean[];
  dailySignals: readonly ExAnteDailySignal[];
  signalByIndex: ReadonlyMap<number, ExAnteDailySignal>;
  config: WilliamsExAnteConfig;
}): {
  rows: ExAnteRegimeBucketRow[];
  summary: WilliamsExAnteReport['bucketMonotonicitySummary'];
} {
  const {
    baseBars,
    evalStartIndex,
    evalEndIndex,
    eligibleMask,
    dailySignals,
    signalByIndex,
    config,
  } = params;

  const rawBaselinePreset = getExAnteBaselinePreset('baseline_b_raw');
  const baseCloses = baseBars.map(b => b.close);
  const baseNoises = baseBars.map(b => computeDailyNoiseRatio(b));

  // 1) 동일 표본 위에서 순수 무조건 K=0.5 (무필터 · 1일 보유 · 100%) 실제 체결 시뮬레이션
  const unconditionalSim = simulateExAnteStep({
    spec: {
      id: 'step0_baseline',
      stepNumber: 0,
      label: '무조건 K=0.5 원형',
      shortLabel: '무조건 K=0.5',
      description: '',
      activeAxes: [],
      usesLeverageSwitching: false,
    },
    config,
    baseline: rawBaselinePreset,
    baseBars,
    baseCloses,
    baseNoises,
    levBarByDate: new Map(),
    evalStartIndex,
    evalEndIndex,
    eligibleMask,
    eligibleBars: baseBars.filter((_, idx) => idx >= evalStartIndex && idx <= evalEndIndex && eligibleMask[idx]),
    signalByIndex,
  });

  const regimeByDate = new Map(dailySignals.map(s => [s.date, s.combinedRegime]));

  // 2) 독립 일별 K=0.5 1일 돌파 반사실(counterfactual) 수익률 집계
  const independentReturnsByRegime: Record<ExAnteRegime, number[]> = {
    aggressive: [],
    normal: [],
    cautious: [],
    veto: [],
  };

  for (let i = evalStartIndex; i <= evalEndIndex; i++) {
    if (!eligibleMask[i]) continue;
    const sig = signalByIndex.get(i)!;
    const today = baseBars[i];
    const prev = baseBars[i - 1];
    const prevRange = prev.high - prev.low;
    if (prevRange <= 0) continue;

    const rawTarget = today.open + 0.5 * prevRange;
    const triggerPrice = applyTickCeil(Math.max(today.open, rawTarget), config.tickMode);
    if (today.high >= triggerPrice) {
      const buyExec = triggerPrice * (1 + config.slippageBps / 10_000);
      const { qty, buyFeeWon } = computeSafeBuyOrder(
        config.capital,
        config.capital,
        buyExec,
        config.feeBps,
      );
      if (qty > 0) {
        const hasNext = i + 1 < baseBars.length;
        const sellRef = hasNext ? baseBars[i + 1].open : today.close;
        const sellExec = hasNext
          ? sellRef * (1 - config.slippageBps / 10_000)
          : sellRef;
        const sellFee = hasNext
          ? Math.round((qty * sellExec * config.feeBps) / 10_000)
          : 0;
        const sellTax = hasNext
          ? Math.round((qty * sellExec * config.taxBps) / 10_000)
          : 0;
        const invested = qty * buyExec + buyFeeWon;
        const proceeds = qty * sellExec - sellFee - sellTax;
        const retPct = invested > 0 ? ((proceeds - invested) / invested) * 100 : 0;
        independentReturnsByRegime[sig.combinedRegime].push(retPct);
      }
    }
  }

  const regimes: readonly ExAnteRegime[] = ['aggressive', 'normal', 'cautious', 'veto'];
  const totalDays = dailySignals.length;

  const rows: ExAnteRegimeBucketRow[] = regimes.map(regime => {
    const dayCount = dailySignals.filter(s => s.combinedRegime === regime).length;
    const daySharePct = totalDays > 0 ? (dayCount / totalDays) * 100 : 0;

    const bucketTrades = unconditionalSim.trades.filter(
      t => regimeByDate.get(t.entryDate) === regime,
    );
    const tradeCount = bucketTrades.length;
    const winCount = bucketTrades.filter(t => t.netProfitWon > 0).length;
    const winRatePct = tradeCount > 0 ? (winCount / tradeCount) * 100 : 0;
    const avgReturnPct =
      tradeCount > 0
        ? bucketTrades.reduce((s, t) => s + t.returnPct, 0) / tradeCount
        : 0;
    const cumProfitWon = bucketTrades.reduce((s, t) => s + t.netProfitWon, 0);

    const indList = independentReturnsByRegime[regime];
    const indAvg =
      indList.length > 0 ? indList.reduce((s, v) => s + v, 0) / indList.length : 0;

    return {
      regime,
      label: EXANTE_REGIME_LABELS[regime],
      dayCount,
      daySharePct,
      unconditionalTradeCount: tradeCount,
      unconditionalWinCount: winCount,
      unconditionalWinRatePct: winRatePct,
      unconditionalAvgTradeReturnPct: avgReturnPct,
      unconditionalCumulativeNetProfitWon: cumProfitWon,
      independentBreakoutCount: indList.length,
      independentAvgReturnPct: indAvg,
    };
  });

  const aggRow = rows[0];
  const vetoRow = rows[3];
  const spreadRet =
    aggRow.unconditionalAvgTradeReturnPct - vetoRow.unconditionalAvgTradeReturnPct;
  const spreadWin = aggRow.unconditionalWinRatePct - vetoRow.unconditionalWinRatePct;
  const vetoSavedLossWon =
    vetoRow.unconditionalCumulativeNetProfitWon < 0
      ? Math.abs(vetoRow.unconditionalCumulativeNetProfitWon)
      : -vetoRow.unconditionalCumulativeNetProfitWon;

  const isDirectionallyMonotonic =
    aggRow.unconditionalTradeCount > 0 &&
    (vetoRow.unconditionalTradeCount === 0
      ? aggRow.unconditionalAvgTradeReturnPct > 0
      : aggRow.unconditionalAvgTradeReturnPct > vetoRow.unconditionalAvgTradeReturnPct);

  const worstLossBucket = [...rows].sort(
    (a, b) => a.unconditionalCumulativeNetProfitWon - b.unconditionalCumulativeNetProfitWon,
  )[0];

  const headline =
    vetoRow.unconditionalTradeCount > 0 && vetoRow.unconditionalCumulativeNetProfitWon < 0
      ? `위험 차단(veto) ${vetoRow.dayCount}일 중 무조건 K=0.5 돌파 ${vetoRow.unconditionalTradeCount}건은 실제 평균 ${vetoRow.unconditionalAvgTradeReturnPct.toFixed(2)}% 손실(누적 ${Math.round(vetoRow.unconditionalCumulativeNetProfitWon).toLocaleString('ko-KR')}원)을 기록한 반면, 적극 공격(aggressive) ${aggRow.dayCount}일의 돌파 ${aggRow.unconditionalTradeCount}건은 승률 ${aggRow.unconditionalWinRatePct.toFixed(1)}% · 평균 ${aggRow.unconditionalAvgTradeReturnPct >= 0 ? '+' : ''}${aggRow.unconditionalAvgTradeReturnPct.toFixed(2)}%를 기록했습니다.`
      : `단조성 역전(V자 반등 특성) 감지: 적극 공격(${aggRow.dayCount}일·${aggRow.unconditionalTradeCount}건) 평균 ${aggRow.unconditionalAvgTradeReturnPct >= 0 ? '+' : ''}${aggRow.unconditionalAvgTradeReturnPct.toFixed(2)}% vs 위험 차단(${vetoRow.dayCount}일·${vetoRow.unconditionalTradeCount}건) 평균 ${vetoRow.unconditionalAvgTradeReturnPct >= 0 ? '+' : ''}${vetoRow.unconditionalAvgTradeReturnPct.toFixed(2)}% — 돌파 매수(Stop-Buy) 특성상 급락 지속일은 미체결로 자동 회피되고 체결된 날은 장중 V자 리버설이 발생했으며, 실제 누적 손실은 [${worstLossBucket.label}] 버킷(${Math.round(worstLossBucket.unconditionalCumulativeNetProfitWon).toLocaleString('ko-KR')}원)에 집중되었습니다.`;

  return {
    rows,
    summary: {
      aggressiveMinusVetoAvgReturnPctPt: spreadRet,
      aggressiveMinusVetoWinRatePctPt: spreadWin,
      vetoSavedLossWon,
      isDirectionallyMonotonic,
      headline,
    },
  };
}

/**
 * 결정론적 `xorshift32` PRNG 기반 날짜 정렬 일별 초과수익률 페어드 부트스트랩(1,000회) 보조 참고 지표를 계산한다.
 * - 두 자산 곡선의 날짜 합집합을 오름차순 정렬하여 기간 말 후속 청산 포인트(`date > evalTo`)가 한쪽에만 존재하더라도
 *   절단 누락 없이 먼저 청산 완료된 곡선의 최종 확정 자산을 유지(`일별 수익률 0%`)하며 일대일 페어링한다.
 * - `Math.random()`을 전혀 사용하지 않아 동일 입력에서 항상 비트 단위로 동일한 수치를 반환한다.
 */
function computePairedDailyExcessStats(
  capital: number,
  baseCurve: readonly WilliamsEquityPoint[],
  stepCurve: readonly WilliamsEquityPoint[],
  seed = 0x5eed_2026,
): { meanDailyExcessBps: number; bootstrapOutperformProbPct: number } {
  if (baseCurve.length < 2 || stepCurve.length < 2 || capital <= 0) {
    return { meanDailyExcessBps: 0, bootstrapOutperformProbPct: 50 };
  }

  const dateSet = new Set<string>();
  for (const pt of baseCurve) dateSet.add(pt.date);
  for (const pt of stepCurve) dateSet.add(pt.date);
  const alignedDates = [...dateSet].sort();
  if (alignedDates.length < 2) {
    return { meanDailyExcessBps: 0, bootstrapOutperformProbPct: 50 };
  }

  const baseByDate = new Map(baseCurve.map(pt => [pt.date, pt.equity]));
  const stepByDate = new Map(stepCurve.map(pt => [pt.date, pt.equity]));

  const diffs: number[] = [];
  let prevBase = capital;
  let prevStep = capital;
  for (const d of alignedDates) {
    const curBase = baseByDate.get(d) ?? prevBase;
    const curStep = stepByDate.get(d) ?? prevStep;
    const rBase = prevBase > 0 ? curBase / prevBase - 1 : 0;
    const rStep = prevStep > 0 ? curStep / prevStep - 1 : 0;
    diffs.push(rStep - rBase);
    prevBase = curBase;
    prevStep = curStep;
  }

  let sum = 0;
  for (const d of diffs) sum += d;
  const meanDailyExcessBps = (sum / diffs.length) * 10_000;

  // 모든 일별 차이가 정확히 0이면 중립 50%
  if (diffs.every(d => Math.abs(d) <= 1e-15)) {
    return { meanDailyExcessBps: 0, bootstrapOutperformProbPct: 50 };
  }

  let state = seed >>> 0 || 1;
  const nextUint32 = () => {
    let x = state;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    state = x >>> 0;
    return state;
  };

  const iterations = 1000;
  let positiveCount = 0;
  const n = diffs.length;
  for (let it = 0; it < iterations; it++) {
    let sampleSum = 0;
    for (let j = 0; j < n; j++) {
      const pick = nextUint32() % n;
      sampleSum += diffs[pick];
    }
    if (sampleSum > 0) positiveCount += 1;
  }

  return {
    meanDailyExcessBps,
    bootstrapOutperformProbPct: (positiveCount / iterations) * 100,
  };
}

/** 단일 단계와 Baseline(Step 0)을 비교해 정직한 채택/기각 판정을 생성한다. */
function judgeStepAgainstBaseline(
  targetId: ExAnteSignalJudgment['targetId'],
  title: string,
  base: ExAnteStepResult,
  step: ExAnteStepResult,
  capital: number,
): ExAnteSignalJudgment {
  const deltaReturnPct = step.returnPct - base.returnPct;
  const deltaMddPct = step.maxDrawdownPct - base.maxDrawdownPct; // 음수일수록 MDD 개선(축소)
  const mddRelativeChangePct =
    base.maxDrawdownPct > 1e-9
      ? ((step.maxDrawdownPct - base.maxDrawdownPct) / base.maxDrawdownPct) * 100
      : 0;
  const deltaSharpe = step.sharpeRatio - base.sharpeRatio;
  const lowSampleWarning = step.tradeCount < 30;

  const { meanDailyExcessBps, bootstrapOutperformProbPct } = computePairedDailyExcessStats(
    capital,
    base.equityCurve,
    step.equityCurve,
    0x2026_0100 + step.stepNumber * 7919,
  );

  let verdictCode: ExAnteSignalJudgment['verdictCode'];
  let baseLabel: string;
  let rationale: string;

  const significantMddCut = mddRelativeChangePct <= -10.0 || deltaMddPct <= -1.5;
  const sharpeImproved = deltaSharpe >= 0.05;
  const returnImproved = deltaReturnPct > 0.1;
  const returnDefended =
    step.returnPct > 0 &&
    (base.returnPct <= 0 || step.returnPct >= base.returnPct * 0.65 || deltaReturnPct >= -5.0);

  if (returnImproved && (sharpeImproved || deltaMddPct <= 0.25)) {
    verdictCode = 'adopt_both';
    baseLabel = '채택 (절대·위험조정 동반 개선)';
    rationale = `[사전 고정 임계 규칙] Baseline 대비 수익률(${deltaReturnPct >= 0 ? '+' : ''}${deltaReturnPct.toFixed(2)}%p)과 위험조정 성과(샤프 ${deltaSharpe >= 0 ? '+' : ''}${deltaSharpe.toFixed(2)}, MDD ${deltaMddPct >= 0 ? '+' : ''}${deltaMddPct.toFixed(2)}%p)가 동반 개선되었습니다 (부트스트랩은 참고 지표이며 단일 구간 표본 한계 유의).`;
  } else if ((sharpeImproved || significantMddCut) && (returnDefended || deltaReturnPct >= 0)) {
    verdictCode = 'adopt_defensive';
    baseLabel = '채택 (방어/위험조정 알파 유효)';
    rationale = `[사전 고정 임계 규칙] 절대수익 변화(${deltaReturnPct >= 0 ? '+' : ''}${deltaReturnPct.toFixed(2)}%p) 대비 최대낙폭(${mddRelativeChangePct.toFixed(1)}%) 축소 또는 샤프지수(${deltaSharpe >= 0 ? '+' : ''}${deltaSharpe.toFixed(2)}) 방어 알파가 기준 임계를 충족했습니다 (부트스트랩은 참고 지표이며 단일 구간 표본 한계 유의).`;
  } else if (returnImproved) {
    verdictCode = 'reject_noise';
    baseLabel = '기각 권장 (노이즈 / 역효과)';
    rationale = `[사전 고정 임계 규칙] 절대수익률은 +${deltaReturnPct.toFixed(2)}%p 상승했으나 최대낙폭 확대(+${deltaMddPct.toFixed(2)}%p) 및 샤프지수 하락(${deltaSharpe.toFixed(2)})으로 위험조정 효율이 악화되어 보수적 기준에서 기각합니다.`;
  } else {
    verdictCode = 'reject_noise';
    baseLabel = '기각 권장 (노이즈 / 역효과)';
    rationale = `[사전 고정 임계 규칙] Baseline 대비 수익률(${deltaReturnPct >= 0 ? '+' : ''}${deltaReturnPct.toFixed(2)}%p) 및 샤프지수(${deltaSharpe >= 0 ? '+' : ''}${deltaSharpe.toFixed(2)})에서 고정 임계 이상의 개선이 확인되지 않아 과최적화 방지를 위해 단독 채택을 기각합니다.`;
  }

  const verdictLabel = lowSampleWarning ? `${baseLabel} · 표본 부족 주의` : baseLabel;

  return {
    targetId,
    stepId: step.id,
    title,
    verdictCode,
    verdictLabel,
    lowSampleWarning,
    baselineReturnPct: base.returnPct,
    stepReturnPct: step.returnPct,
    deltaReturnPct,
    baselineMddPct: base.maxDrawdownPct,
    stepMddPct: step.maxDrawdownPct,
    deltaMddPct,
    mddRelativeChangePct,
    baselineSharpe: base.sharpeRatio,
    stepSharpe: step.sharpeRatio,
    deltaSharpe,
    tradeCount: step.tradeCount,
    meanDailyExcessBps,
    bootstrapOutperformProbPct,
    rationale,
  };
}

/**
 * 장전 3대 정량 사전정보 조건부 알파 실험실 메인 순수 연산 파이프라인.
 */
export function runWilliamsExAnteResearch(params: {
  baseBars: readonly WilliamsBarInput[];
  leverageBars?: readonly WilliamsBarInput[];
  fxBars?: readonly WilliamsBarInput[];
  macro?: ExAnteMacroInputs;
  config?: Partial<WilliamsExAnteConfig>;
}): WilliamsExAnteReport {
  const merged: WilliamsExAnteConfig = {
    ...DEFAULT_EXANTE_CONFIG,
    ...params.config,
  };

  const evalFrom = normalizeYmd(merged.evalFrom);
  const evalTo = normalizeYmd(merged.evalTo);
  if (!evalFrom || !evalTo || evalFrom > evalTo) {
    throw new Error('평가 시작일과 종료일 형식을 확인하세요 (시작일 <= 종료일).');
  }
  if (!Number.isFinite(merged.capital) || merged.capital < 100_000) {
    throw new Error('초기 자본금은 최소 100,000원 이상이어야 합니다.');
  }
  if (
    !Number.isFinite(merged.feeBps) ||
    merged.feeBps < 0 ||
    merged.feeBps >= 1000 ||
    !Number.isFinite(merged.slippageBps) ||
    merged.slippageBps < 0 ||
    merged.slippageBps >= 2000 ||
    !Number.isFinite(merged.taxBps) ||
    merged.taxBps < 0 ||
    merged.taxBps >= 1000
  ) {
    throw new Error('수수료·슬리피지·거래세(bps)는 0 이상의 유효 범위여야 합니다.');
  }

  const config: WilliamsExAnteConfig = {
    ...merged,
    evalFrom,
    evalTo,
  };
  const baselinePreset = getExAnteBaselinePreset(config.baselineId);

  const preBase = preprocessWilliamsBars(params.baseBars);
  const baseBars = preBase.bars;
  if (baseBars.length < 2) {
    throw new Error('분석 가능한 기준 종목 유효 일봉이 최소 2개 이상 필요합니다.');
  }

  const preLev = preprocessWilliamsBars(params.leverageBars ?? []);
  const levBars = preLev.bars;
  const levBarByDate = new Map(levBars.map(b => [b.date, b]));

  const preFx = preprocessWilliamsBars(params.fxBars ?? []);
  const fxBars = preFx.bars;
  const fxCloses = fxBars.map(b => b.close);

  const spxObs = preprocessMacroObservations(params.macro?.SP500);
  const spxValues = spxObs.map(o => o.value);
  const ndxObs = preprocessMacroObservations(params.macro?.NASDAQCOM);
  const vixObs = preprocessMacroObservations(params.macro?.VIXCLS);
  const dgs10Obs = preprocessMacroObservations(params.macro?.DGS10);

  let evalStartIndex = -1;
  let evalEndIndex = -1;
  for (let i = 0; i < baseBars.length; i++) {
    const d = baseBars[i].date;
    if (d >= evalFrom && d <= evalTo) {
      if (evalStartIndex === -1) evalStartIndex = i;
      evalEndIndex = i;
    }
  }
  if (evalStartIndex === -1 || evalEndIndex === -1) {
    throw new Error('선택한 평가 기간 내에 기준 종목의 유효 거래일 일봉이 없습니다.');
  }

  const baseCloses = baseBars.map(b => b.close);
  const baseNoises = baseBars.map(b => computeDailyNoiseRatio(b));
  const baseRanges = baseBars.map(b => b.high - b.low);
  const baseVolumes = baseBars.map(b => b.volume);

  // 동일 표본 집합(Common Eligible Sample) 판정:
  // 기준 종목 미시구조(최소 20봉) + 선택된 Baseline 추세/노이즈 요구 봉 + 제공된 매크로/환율 워밍업을 동시에 충족하는 날만 평가
  const minRequiredBasePrior = Math.max(
    20,
    baselinePreset.trendMaPeriod ?? 0,
    baselinePreset.useAdaptiveNoise ? baselinePreset.noiseLookback : 0,
  );

  const eligibleMask = new Array<boolean>(baseBars.length).fill(false);
  const signalByIndex = new Map<number, ExAnteDailySignal>();
  const dailySignals: ExAnteDailySignal[] = [];

  for (let i = evalStartIndex; i <= evalEndIndex; i++) {
    if (i < minRequiredBasePrior) continue;

    const d = baseBars[i].date;
    // 제공된 시계열이 있을 경우 해당 시계열의 최소 워밍업(SP500 20봉, NASDAQ 2봉, VIX 2봉, DGS10 H.15 래그 포함 3봉, FX 20봉) 충족 확인
    if (spxObs.length >= 20 && findLastIndexStrictlyBefore(spxObs, d) < 19) continue;
    if (ndxObs.length >= 2 && findLastIndexStrictlyBefore(ndxObs, d) < 1) continue;
    if (vixObs.length >= 2 && findLastIndexStrictlyBefore(vixObs, d) < 1) continue;
    if (dgs10Obs.length >= 3 && findLastIndexStrictlyBefore(dgs10Obs, d) < 2) continue;
    if (fxBars.length >= 20 && findLastIndexStrictlyBefore(fxBars, d) < 19) continue;

    eligibleMask[i] = true;
    const signal = evaluateExAnteDailySignal({
      todayOpenOnly: { date: baseBars[i].date, open: baseBars[i].open },
      priorBaseBars: baseBars.slice(0, i),
      priorBaseRanges: baseRanges.slice(0, i),
      priorBaseVolumes: baseVolumes.slice(0, i),
      spxObs,
      spxValues,
      ndxObs,
      vixObs,
      dgs10Obs,
      fxBars,
      fxCloses,
    });
    signalByIndex.set(i, signal);
    dailySignals.push(signal);
  }

  const eligibleBars = baseBars.filter(
    (_, idx) => idx >= evalStartIndex && idx <= evalEndIndex && eligibleMask[idx],
  );
  if (eligibleBars.length === 0) {
    throw new Error(
      '평가 기간 내에 사전 워밍업(미시구조 20봉·추세선·매크로 20봉)을 충족하는 적격 거래일이 없습니다. 수집 시작일을 앞당겨 주세요.',
    );
  }

  const evalTotalBars = evalEndIndex - evalStartIndex + 1;
  const excludedWarmupEvalDays = evalTotalBars - eligibleBars.length;

  // 신선도·지연·결측 통계 집계
  const buildFreshnessStat = (
    id: ExAnteSeriesFreshnessStat['id'],
    label: string,
    totalObs: number,
    pickDate: (s: ExAnteDailySignal) => string | null,
    pickStale: (s: ExAnteDailySignal) => boolean,
  ): ExAnteSeriesFreshnessStat => {
    let matchedDays = 0;
    let staleNeutralDays = 0;
    let missingNeutralDays = 0;
    let maxCalendarLagDays = 0;

    for (const sig of dailySignals) {
      const mDate = pickDate(sig);
      if (!mDate) {
        missingNeutralDays += 1;
        continue;
      }
      const lag = ymdToEpochDays(sig.date) - ymdToEpochDays(mDate);
      if (lag > maxCalendarLagDays) maxCalendarLagDays = lag;
      if (pickStale(sig)) {
        staleNeutralDays += 1;
      } else {
        matchedDays += 1;
      }
    }

    return {
      id,
      label,
      provided: totalObs > 0,
      totalObservations: totalObs,
      matchedDays,
      staleNeutralDays,
      missingNeutralDays,
      maxCalendarLagDays,
    };
  };

  const freshness: ExAnteSeriesFreshnessStat[] = [
    buildFreshnessStat(
      'SP500',
      '미국 S&P 500 (SP500)',
      spxObs.length,
      s => s.matchedDates.spxDate,
      s => s.staleFlags.spxStale,
    ),
    buildFreshnessStat(
      'NASDAQCOM',
      '미국 나스닥 (NASDAQCOM)',
      ndxObs.length,
      s => s.matchedDates.ndxDate,
      s => s.staleFlags.ndxStale,
    ),
    buildFreshnessStat(
      'VIXCLS',
      'CBOE 변동성 (VIXCLS)',
      vixObs.length,
      s => s.matchedDates.vixDate,
      s => s.staleFlags.vixStale,
    ),
    buildFreshnessStat(
      'DGS10',
      '미 10년 국채금리 (DGS10 · H.15 T-2 보정)',
      dgs10Obs.length,
      s => s.matchedDates.dgs10Date,
      s => s.staleFlags.dgs10Stale,
    ),
    buildFreshnessStat(
      'FX_261240',
      'KODEX 미국달러선물 (261240)',
      fxBars.length,
      s => s.matchedDates.fxDate,
      s => s.staleFlags.fxStale,
    ),
  ];

  // 6단계 순차 Ablation 스펙 정의
  const stepSpecs: readonly StepSimulationSpec[] = [
    {
      id: 'step0_baseline',
      stepNumber: 0,
      label: `0. 무조건 기준선 (${baselinePreset.shortLabel})`,
      shortLabel: '0. 무조건 Baseline',
      description: '장전 사전정보를 전혀 사용하지 않는 기준 돌파 전략 (1일 보유 · 현금 100%)',
      activeAxes: [],
      usesLeverageSwitching: false,
    },
    {
      id: 'step1_macro_only',
      stepNumber: 1,
      label: '1. +글로벌 매크로 단독 (SP500·NASDAQ·VIX·DGS10·달러선물)',
      shortLabel: '1. +글로벌 매크로 단독',
      description: '축 1(미 증시 모멘텀·VIX 공포·H.15 금리 및 원/달러 유동성) 점수만으로 동적 K·비중·보유일 조절',
      activeAxes: ['macro'],
      usesLeverageSwitching: false,
    },
    {
      id: 'step2_micro_only',
      stepNumber: 2,
      label: '2. +전일 KRX 미시구조 단독 (NR4/NR7·Inside Day·IBS·RelVol)',
      shortLabel: '2. +전일 미시구조 단독',
      description: '축 2(Toby Crabel 변동성 수축/소진 및 전일 종가 매집 강도) 점수만으로 조건부 조절',
      activeAxes: ['micro'],
      usesLeverageSwitching: false,
    },
    {
      id: 'step3_gap_only',
      stepNumber: 3,
      label: '3. +09:00 개장 시가 갭 단독 (순풍 갭 vs 과대 갭 소진/충격)',
      shortLabel: '3. +09:00 시가 갭 단독',
      description: '축 3(당일 09:00 시가 갭 순풍·과열 소진·하락 충격) 점수만으로 조건부 조절',
      activeAxes: ['gap'],
      usesLeverageSwitching: false,
    },
    {
      id: 'step4_combined_1x',
      stepNumber: 4,
      label: '4. 3대 축 통합 1배수 다차원 조절 (동적 K · 비중 0/35/80/100% · 강세 2일 보유)',
      shortLabel: '4. 3대 축 통합 (1배수)',
      description: '매크로 + 미시구조 + 시가 갭 3축 합산 4단계 레짐으로 1배수 종목을 다차원 조절',
      activeAxes: ['macro', 'micro', 'gap'],
      usesLeverageSwitching: false,
    },
    {
      id: 'step5_combined_leverage',
      stepNumber: 5,
      label: '5. 3대 축 통합 + 최상위 강세일 KODEX 레버리지(122630) 실제 OHLC 스위칭',
      shortLabel: '5. 통합 + 레버리지 스위칭',
      description: '적극 공격(≥ +1.5) 레짐 당일에 한해 122630 실제 전일 변동폭·시가·5원 호가 돌파·만기 시가 청산으로 전환',
      activeAxes: ['macro', 'micro', 'gap'],
      usesLeverageSwitching: true,
    },
  ];

  const rawSims = stepSpecs.map(spec =>
    simulateExAnteStep({
      spec,
      config,
      baseline: baselinePreset,
      baseBars,
      baseCloses,
      baseNoises,
      levBarByDate,
      evalStartIndex,
      evalEndIndex,
      eligibleMask,
      eligibleBars,
      signalByIndex,
    }),
  );

  const baseSim = rawSims[0];
  const finalizedSteps = rawSims.map(sim => ({
    ...sim,
    deltaReturnPctVsBaseline: sim.returnPct - baseSim.returnPct,
    deltaMddPctVsBaseline: sim.maxDrawdownPct - baseSim.maxDrawdownPct,
    deltaSharpeVsBaseline: sim.sharpeRatio - baseSim.sharpeRatio,
  })) as WilliamsExAnteReport['steps'];

  const stepMap: Record<ExAnteStepId, ExAnteStepResult> = {
    step0_baseline: finalizedSteps[0],
    step1_macro_only: finalizedSteps[1],
    step2_micro_only: finalizedSteps[2],
    step3_gap_only: finalizedSteps[3],
    step4_combined_1x: finalizedSteps[4],
    step5_combined_leverage: finalizedSteps[5],
  };

  // 레짐 버킷 단조성(Bucket Monotonicity) 산출
  const bucketMono = computeRegimeBucketMonotonicity({
    baseBars,
    evalStartIndex,
    evalEndIndex,
    eligibleMask,
    dailySignals,
    signalByIndex,
    config,
  });

  // 축별 및 통합 단계 정직한 채택/기각 판정
  const signalJudgments: ExAnteSignalJudgment[] = [
    judgeStepAgainstBaseline(
      'macro',
      '축 1: 글로벌 매크로 (SP500·NASDAQ·VIX·DGS10·달러선물)',
      stepMap.step0_baseline,
      stepMap.step1_macro_only,
      config.capital,
    ),
    judgeStepAgainstBaseline(
      'micro',
      '축 2: 전일 KRX 미시구조 (NR4/NR7·Inside Day·IBS·RelVol)',
      stepMap.step0_baseline,
      stepMap.step2_micro_only,
      config.capital,
    ),
    judgeStepAgainstBaseline(
      'gap',
      '축 3: 09:00 개장 동시호가 시가 갭 (순풍 vs 갭 소진/충격)',
      stepMap.step0_baseline,
      stepMap.step3_gap_only,
      config.capital,
    ),
    judgeStepAgainstBaseline(
      'combined_1x',
      '통합 트랙 A: 3대 축 통합 1배수 다차원 조절 (Step 4)',
      stepMap.step0_baseline,
      stepMap.step4_combined_1x,
      config.capital,
    ),
    judgeStepAgainstBaseline(
      'combined_leverage',
      '통합 트랙 B: 3대 축 통합 + 최상위 강세일 122630 레버리지 스위칭 (Step 5)',
      stepMap.step0_baseline,
      stepMap.step5_combined_leverage,
      config.capital,
    ),
  ];

  const jStep4 = signalJudgments[3];
  const jStep5 = signalJudgments[4];
  const adoptedAxes = signalJudgments
    .slice(0, 3)
    .filter(j => j.verdictCode !== 'reject_noise');
  const rejectedAxes = signalJudgments
    .slice(0, 3)
    .filter(j => j.verdictCode === 'reject_noise');

  let overallTone: WilliamsExAnteReport['overallVerdict']['tone'];
  let badgeLabel: string;
  let headline: string;

  if (jStep4.verdictCode === 'adopt_both' || jStep5.verdictCode === 'adopt_both') {
    overallTone = 'alpha_confirmed';
    badgeLabel = '조건부 사전정보 알파 실증 (절대·위험조정 개선)';
    const bestCombined =
      stepMap.step5_combined_leverage.returnPct >= stepMap.step4_combined_1x.returnPct &&
      jStep5.verdictCode !== 'reject_noise'
        ? stepMap.step5_combined_leverage
        : stepMap.step4_combined_1x;
    headline = `${baselinePreset.shortLabel} 기준선(${stepMap.step0_baseline.returnPct >= 0 ? '+' : ''}${stepMap.step0_baseline.returnPct.toFixed(2)}%, MDD -${stepMap.step0_baseline.maxDrawdownPct.toFixed(2)}%, 샤프 ${stepMap.step0_baseline.sharpeRatio.toFixed(2)}) 대비 [${bestCombined.shortLabel}]이 수익률 ${bestCombined.returnPct >= 0 ? '+' : ''}${bestCombined.returnPct.toFixed(2)}% · MDD -${bestCombined.maxDrawdownPct.toFixed(2)}% · 샤프 ${bestCombined.sharpeRatio.toFixed(2)}로 개선되었습니다.`;
  } else if (
    jStep4.verdictCode === 'adopt_defensive' ||
    jStep5.verdictCode === 'adopt_defensive'
  ) {
    overallTone = 'defensive_only';
    badgeLabel = '방어·위험조정 알파 유효 (낙폭 제어 우위)';
    headline = `${baselinePreset.shortLabel} 기준선(${stepMap.step0_baseline.returnPct >= 0 ? '+' : ''}${stepMap.step0_baseline.returnPct.toFixed(2)}%, MDD -${stepMap.step0_baseline.maxDrawdownPct.toFixed(2)}%, 샤프 ${stepMap.step0_baseline.sharpeRatio.toFixed(2)}) 대비 3축 통합 조절(Step 4)이 수익률 ${stepMap.step4_combined_1x.returnPct >= 0 ? '+' : ''}${stepMap.step4_combined_1x.returnPct.toFixed(2)}% · MDD -${stepMap.step4_combined_1x.maxDrawdownPct.toFixed(2)}% · 샤프 ${stepMap.step4_combined_1x.sharpeRatio.toFixed(2)}로 위험조정 방어력을 개선했습니다.`;
  } else {
    overallTone = 'rejected_keep_baseline';
    badgeLabel = '통합 조건부 조절 기각 권장 (기준선 유지 우위)';
    headline = `${baselinePreset.shortLabel} 기준선(${stepMap.step0_baseline.returnPct >= 0 ? '+' : ''}${stepMap.step0_baseline.returnPct.toFixed(2)}%, MDD -${stepMap.step0_baseline.maxDrawdownPct.toFixed(2)}%, 샤프 ${stepMap.step0_baseline.sharpeRatio.toFixed(2)})이 이미 충분히 강력하여 3축 통합 조절(Step 4 ${stepMap.step4_combined_1x.returnPct >= 0 ? '+' : ''}${stepMap.step4_combined_1x.returnPct.toFixed(2)}%, Step 5 ${stepMap.step5_combined_leverage.returnPct >= 0 ? '+' : ''}${stepMap.step5_combined_leverage.returnPct.toFixed(2)}%)의 추가 알파가 기각되었습니다.`;
  }

  const summaryPoints: string[] = [
    `동일 표본 정렬: 총 평가 구간 ${evalTotalBars}거래일 중 공통 워밍업을 충족한 ${eligibleBars.length}거래일(${formatYmdIso(eligibleBars[0].date)} ~ ${formatYmdIso(eligibleBars[eligibleBars.length - 1].date)}) 동일 집합에서 6단계를 대조했습니다.`,
    bucketMono.summary.headline,
    `단독 축 채택/기각: 유효 채택 ${adoptedAxes.length}개(${adoptedAxes.map(a => a.title.split(':')[0]).join(', ') || '없음'}) · 노이즈/역효과 기각 ${rejectedAxes.length}개(${rejectedAxes.map(a => a.title.split(':')[0]).join(', ') || '없음'}).`,
    `레버리지 스위칭(Step 5): 적극 공격 일자에 122630 실제 OHLC 돌파 ${stepMap.step5_combined_leverage.leverageTradeCount}회 집행(결측 스킵 ${stepMap.step5_combined_leverage.skippedMissingLeverageBars}회) → 수익률 ${stepMap.step5_combined_leverage.returnPct >= 0 ? '+' : ''}${stepMap.step5_combined_leverage.returnPct.toFixed(2)}%, MDD -${stepMap.step5_combined_leverage.maxDrawdownPct.toFixed(2)}%, 샤프 ${stepMap.step5_combined_leverage.sharpeRatio.toFixed(2)}.`,
  ];

  const dateSet = new Set<string>();
  for (const b of eligibleBars) dateSet.add(b.date);
  for (const s of finalizedSteps) {
    for (const pt of s.equityCurve) dateSet.add(pt.date);
  }
  const chartDates = [...dateSet].sort();
  const months = finalizedSteps[0].monthlyReturns.map(m => m.month);
  const splitIdx = Math.max(1, Math.ceil(eligibleBars.length / 2));
  const subPeriodSplitDate =
    splitIdx < eligibleBars.length
      ? eligibleBars[splitIdx].date
      : eligibleBars[eligibleBars.length - 1].date;

  return {
    config,
    baselinePreset,
    dataSummary: {
      baseTotalBars: baseBars.length,
      leverageBarsProvided: levBars.length > 0,
      leverageTotalBars: levBars.length,
      fxBarsProvided: fxBars.length > 0,
      fxTotalBars: fxBars.length,
      warmupBaseBars: evalStartIndex,
      evalTotalBars,
      eligibleTradingDays: eligibleBars.length,
      excludedWarmupEvalDays,
      postEvalBaseBars: baseBars.length - 1 - evalEndIndex,
      firstEligibleDate: eligibleBars[0].date,
      lastEligibleDate: eligibleBars[eligibleBars.length - 1].date,
      subPeriodSplitDate,
      freshness,
    },
    steps: finalizedSteps,
    stepMap,
    bucketMonotonicity: bucketMono.rows,
    bucketMonotonicitySummary: bucketMono.summary,
    signalJudgments,
    overallVerdict: {
      tone: overallTone,
      badgeLabel,
      headline,
      summaryPoints,
    },
    chartDates,
    months,
    dailySignals,
  };
}
