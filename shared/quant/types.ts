/**
 * 퀀트 코어 핵심 타입 계약 모듈.
 * 외부 의존성 0 · Node 24 네이티브 erasable TypeScript 전용으로 작성된다.
 * Plane L 실거래 영구 잠금 원칙에 따라 PromotionStage에는 실거래 단계 리터럴이 존재하지 않는다.
 */

/** 데이터셋 출처·등급 분류(승격 가드 판정 기준). */
export type DatasetKind =
  | 'observed_daily_adjusted'
  | 'observed_daily_raw'
  | 'synthetic_regime_benchmark'
  | 'demo_sine_fixture';

/**
 * 다중검정(DSR) 누적 시행 풀(`nCumulative`) 격리용 데이터셋 패밀리 분류.
 * - `'synthetic'`: 합성 벤치마크 및 데모 픽스처(`synthetic_regime_benchmark`, `demo_sine_fixture`)
 * - `'observed_daily'`: 로컬 관측 일봉 데이터셋(`observed_daily_adjusted`, `observed_daily_raw`)
 * - `'ai_alpha_warehouse'`: Point-in-Time 멀티모달 AI 데이터 웨어하우스
 */
export type DatasetFamily = 'synthetic' | 'observed_daily' | 'ai_alpha_warehouse';

/** 런타임 검증용 데이터셋 패밀리 상수 목록. */
export const DATASET_FAMILIES: readonly DatasetFamily[] = [
  'synthetic',
  'observed_daily',
  'ai_alpha_warehouse',
] as const;

/** Stage 1(이중 시세·기업행위 원장·B군 마찰 기반) 증거 출처 식별자. */
export const BACKTEST_DATA_INTEGRITY_SOURCE_ID =
  'isolated-research-ledger-and-raw-daily-bars' as const;

/** Stage 1+2(브로커 실체결 1:1 매칭 포함) 증거 출처 식별자. */
export const BROKER_EXECUTION_SOURCE_ID =
  'isolated-research-ledger-and-broker-executions' as const;

/** Stage 2(Plane P 실무장 직전) 최소 요구 전진 실체결·정산 건수. */
export const MIN_FORWARD_EXECUTION_SAMPLES = 10;

/** 전략 승격 수명주기 단계(Plane L 영구 잠금: 실거래 리터럴 부재). */
export type PromotionStage = 'research' | 'arena' | 'candidate' | 'paper_probation';

/** 런타임 검증용 승격 단계 상수 목록. */
export const PROMOTION_STAGES: readonly PromotionStage[] = [
  'research',
  'arena',
  'candidate',
  'paper_probation',
] as const;

/** 주문 방향. */
export type OrderSide = 'buy' | 'sell';

/** 단일 일봉 OHLCV 레코드. */
export interface Bar {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

/** 고저종가 최소 인터페이스(지표 계산 공용). */
export interface HlcBar {
  high: number;
  low: number;
  close: number;
}

/** 단일 종목 일봉 시계열 및 시장 구분 메타데이터. */
export interface AssetSeries {
  code: string;
  name?: string;
  isEtf: boolean;
  sector?: string;
  bars: readonly Bar[];
}

/** 공통 거래일 축으로 정렬된 다종목 유니버스 시계열. */
export interface UniverseSeries {
  datasetKind: DatasetKind;
  datasetId?: string;
  datasetSha?: string;
  dates: readonly string[];
  assets: readonly AssetSeries[];
  benchmarkCode?: string;
}

/** 목표 포지션 비중 신호. */
export interface TargetPosition {
  kind: 'target';
  code: string;
  targetWeight: number;
  sideHint?: OrderSide;
  entryPriceHint?: number;
  reason: string;
  confidence?: number;
}

/** 진입·청산 보류(기권) 신호. */
export interface Abstain {
  kind: 'abstain';
  code?: string;
  reason: string;
}

/** 신호 평가 결과 유니온. */
export type SignalDecision = TargetPosition | Abstain;

/** 5종 포지션 사이징 명세. */
export type SizingSpec =
  | {
      kind: 'all_in';
      maxAllocationPct?: number;
    }
  | {
      kind: 'fixed_fraction';
      fraction: number;
    }
  | {
      kind: 'vol_target';
      volLookback: number;
      targetAnnualVolPct: number;
      maxAllocationPct: number;
    }
  | {
      kind: 'atr_risk';
      atrPeriod: number;
      riskPerTradeBps: number;
      atrStopMultiple: number;
      maxAllocationPct?: number;
    }
  | {
      kind: 'fractional_kelly';
      /** 켈리 축소 계수(최대 0.5 이하). */
      lambda: number;
      lookbackTrades: number;
      minFraction?: number;
      maxFraction: number;
    };

/** A군 선택 리스크 가드레일 15종 식별자. */
export type GuardrailKind =
  | 'stop_pct'
  | 'stop_atr'
  | 'trailing_chandelier'
  | 'time_stop'
  | 'portfolio_daily_loss'
  | 'drawdown_throttle'
  | 'max_concurrent'
  | 'max_weight'
  | 'vol_target'
  | 'regime_block'
  | 'liquidity_cap'
  | 'gap_block'
  | 'limit_proximity_block'
  | 'loss_streak_cooldown'
  | 'max_trades_per_day';

/** 런타임 검증용 15종 가드레일 상수 목록. */
export const GUARDRAIL_KINDS: readonly GuardrailKind[] = [
  'stop_pct',
  'stop_atr',
  'trailing_chandelier',
  'time_stop',
  'portfolio_daily_loss',
  'drawdown_throttle',
  'max_concurrent',
  'max_weight',
  'vol_target',
  'regime_block',
  'liquidity_cap',
  'gap_block',
  'limit_proximity_block',
  'loss_streak_cooldown',
  'max_trades_per_day',
] as const;

/** 결정론 실패 부검 군집 6종 식별자. */
export type FailureClusterId =
  | 'TAIL'
  | 'DD_CLUST'
  | 'RUIN'
  | 'OVERTRADE'
  | 'FRICTION'
  | 'GAP';

/** 가드레일 채택·유지 통계 근거 원장. */
export interface GuardrailEvidence {
  metric: 'cvar95' | 'maxDrawdown' | 'calmar' | 'dsr' | 'netReturn';
  deltaMean: number;
  ciLow: number;
  ciHigh: number;
  folds: number;
  bootstrapB: number;
  datasetSha: string;
  /** 근거 산출 분할(선택 OOS 검증 vs 봉인 홀드아웃). */
  split?: 'selection_oos' | 'holdout_eval';
}

/** 가드레일 규칙 생성 출처. */
export type GuardrailOrigin =
  | 'manual_preset'
  | 'legacy_overlay'
  | 'induced'
  | 'ablated_survivor';

/** 개별 적응형 가드레일 규칙 명세. */
export interface AdaptiveGuardrailRule {
  kind: GuardrailKind;
  params: Record<string, number | string | boolean>;
  provenance: {
    origin: GuardrailOrigin;
    failureClusterId?: FailureClusterId;
    evidence?: GuardrailEvidence;
  };
}

/** A군 리스크 정책 게놈(unconstrained: true 시 Plane R에서 선택 리스크 전면 해제). */
export interface RiskPolicyGenome {
  unconstrained: boolean;
  rules: AdaptiveGuardrailRule[];
}

/** 기존 단일 종목 전략 규칙 11종. */
export type LegacySingleSignalSpec =
  | {
      kind: 'volatility_breakout';
      k: number;
      useAdaptiveNoise: boolean;
      noiseLookback: number;
      trendMaPeriod: number;
      holdDays: number;
    }
  | {
      kind: 'ma_crossover';
      maType: 'sma' | 'ema';
      fast: number;
      slow: number;
      regimePeriod?: number | null;
      minRelativeVolume?: number;
    }
  | {
      kind: 'donchian_breakout';
      entryLookback: number;
      exitLookback: number;
      volumeMultiplier: number;
    }
  | {
      kind: 'rsi2_pullback';
      rsiPeriod: number;
      oversoldThreshold: number;
      longTrendMa: number;
      exitShortMa: number;
      maxHoldingDays: number;
    }
  | {
      kind: 'macd_momentum';
      fastPeriod: number;
      slowPeriod: number;
      signalPeriod: number;
      requireZeroLineAbove: boolean;
    }
  | {
      kind: 'adx_dmi_trend';
      diPeriod: number;
      adxThreshold: number;
    }
  | {
      kind: 'bollinger_squeeze';
      period: number;
      stdDevMultiplier: number;
      squeezeLookback: number;
      squeezePercentile: number;
    }
  | {
      kind: 'ttm_squeeze';
      period: number;
      bbMult: number;
      kcMult: number;
    }
  | {
      kind: 'bollinger_percent_b';
      bbPeriod: number;
      bbStdDev: number;
      rsiPeriod: number;
      rsiOversold: number;
      exitPercentB: number;
    }
  | {
      kind: 'low_volume_pullback';
      pullbackDays: number;
      maxVolumeRatio: number;
      trendFastMa: number;
      trendSlowMa: number;
    }
  | {
      kind: 'disparity_reversion';
      maPeriod: number;
      buyDisparity: number;
      sellDisparity: number;
      stopLossPct: number;
    };

/** 기존 다종목 자산배분 규칙 5종. */
export type LegacyPortfolioSignalSpec =
  | {
      kind: 'dual_momentum';
      assets: string[];
      safeAsset: string | null;
      rebalanceDays: number;
      lookbackDays: number;
    }
  | {
      kind: 'faber_gtaa';
      assets: string[];
      safeAsset: string | null;
      rebalanceDays: number;
      smaPeriod: number;
    }
  | {
      kind: 'krx_sector_rs';
      assets: string[];
      safeAsset: string | null;
      rebalanceDays: number;
      rsLookbackDays: number;
      topK: number;
      maxWeightPct: number;
    }
  | {
      kind: 'clenow_momentum';
      assets: string[];
      safeAsset: string | null;
      rebalanceDays: number;
      regressionDays: number;
      atrPeriod: number;
      regimeSmaPeriod: number;
      topK: number;
      riskPerAssetBps: number;
    }
  | {
      kind: 'price_regime';
      assets: string[];
      safeAsset: string | null;
      rebalanceDays: number;
      trendSmaPeriod: number;
      volLookback: number;
      maxAnnualVolPct: number;
      cautionExposurePct: number;
    };

/** 앙상블 4분면 레짐 가중 설정(과거 데이터 전용). */
export interface EnsembleRegimeWeighting {
  enabled: boolean;
  trendMaPeriod: number;
  volLookback: number;
  volThresholdAnnualPct: number;
  quadrantMultipliers?: {
    bullLowVol: number;
    bullHighVol: number;
    bearLowVol: number;
    bearHighVol: number;
  };
}

/** 앙상블 개별 구성원 명세. */
export interface EnsembleMemberSpec {
  id?: string;
  weight: number;
  signal: SignalSpec;
}

/** 신규 P1 알파 신호 4종. */
export type P1SignalSpec =
  | {
      kind: 'ts_momentum';
      lookbackDays: number;
      skipDays: number;
      volLookback: number;
      targetAnnualVolPct: number;
      threshold: number;
    }
  | {
      kind: 'zscore_reversion';
      lookback: number;
      entryZ: number;
      exitZ: number;
      trendMaPeriod: number;
      stopZ?: number;
    }
  | {
      kind: 'ibs_reversion';
      entryIbs: number;
      exitIbs: number;
      trendMaPeriod: number;
      maxHoldDays: number;
    }
  | {
      kind: 'ensemble';
      members: EnsembleMemberSpec[];
      threshold: number;
      regimeWeighting?: EnsembleRegimeWeighting;
    };

/** 전체 신호 명세 유니온(레거시 단일 11 + P1 4 + 레거시 다종목 5 = 20종). */
export type SignalSpec =
  | LegacySingleSignalSpec
  | P1SignalSpec
  | LegacyPortfolioSignalSpec;

/** 전략 패밀리 구분. */
export type StrategyFamily =
  | 'single_rule'
  | 'portfolio_allocation'
  | 'p1_alpha'
  | 'ensemble';

/** 전략 대상 유니버스 명세. */
export interface UniverseSpec {
  codes: string[];
  safeAsset?: string | null;
  maxAssets?: number;
}

/** 주문 체결 타이밍 명세. */
export interface ExecutionSpec {
  timing: 'next_open' | 'intraday_breakout' | 'next_close';
  rebalanceDays?: number;
}

/** 전략 계보 및 메타데이터. */
export interface StrategyProvenance {
  origin: string;
  createdAt?: string;
  notes?: string;
  tags?: string[];
}

/** 전략 게놈 표준 스키마 v1. */
export interface StrategyGenomeV1 {
  schemaVersion: 'strategy-genome/1';
  id: string;
  parentId: string | null;
  family: StrategyFamily;
  signal: SignalSpec;
  universe: UniverseSpec;
  execution: ExecutionSpec;
  sizing: SizingSpec;
  risk: RiskPolicyGenome;
  parents: string[];
  provenance: StrategyProvenance;
}

/** 레거시 ExitOverlay 구조 호환 인터페이스(외부 import 없이 구조적 호환). */
export interface LegacyExitOverlay {
  volatilityParity?: {
    volLookback: number;
    targetAnnualVolPct: number;
    maxAllocationPct: number;
  };
  chandelier?: {
    atrPeriod: number;
    atrMultiplier: number;
  };
}

/** 게놈 → 레거시 전략 규칙 프로젝션 결과. */
export type LegacyProjectionResult =
  | {
      compatible: true;
      kind: 'single';
      code: string;
      rule: LegacySingleSignalSpec;
      overlay?: LegacyExitOverlay;
    }
  | {
      compatible: true;
      kind: 'portfolio';
      code: string;
      rule: LegacyPortfolioSignalSpec;
    }
  | {
      compatible: false;
      reason: 'research_only';
      details: string[];
    };

/** B군 시장 물리 마찰 설정. */
export interface FrictionConfig {
  commissionBps: number;
  halfSpreadBps: number;
  etfHalfSpreadBps: number;
  impactCoeff: number;
  advLookback: number;
  volLookback: number;
  applyTickRounding: boolean;
  applySellTax: boolean;
  applyPriceLimits: boolean;
  costMultiplier: number;
  /** 일평균 거래대금(ADV) 대비 단일 체결 최대 참여율 상한(B군 기본 0.20 = 20%). */
  maxAdvParticipation: number;
}

/** 실행일 원주가·조정계수 및 KRX 호가/가격제한/세금 검증 표본 1건. */
export interface RawExecutionCheckSample {
  date: string;
  code: string;
  side: OrderSide;
  isEtf: boolean;
  /** 실행일 원주가(미수정 체결 기준가). */
  rawPrice: number;
  /** 실행일 수정주가(신호 산출 기준가). */
  adjustedPrice: number;
  /** 수정계수(adjustedPrice / rawPrice, 유한 양수). */
  adjustmentFactor: number;
  /** 전일 원주가 종가(KRX ±30% 가격제한 검증 기준). */
  prevRawClose: number;
  /** 체결 수량(양의 유한 정수 필수; evalTrades (date, code, side, qty) 4-튜플 실대조 키 포함). */
  qty: number;
  /** 기록된 매도 증권거래세(매수 또는 ETF는 0). */
  reportedSellTax: number;
}

/** 원가격 검증 대조 및 독립 왕복 재검산용 평가 구간 체결 원장 항목. */
export interface ExecutionTradeRef {
  date: string;
  code: string;
  side: OrderSide;
  /** 체결 수량(양의 유한 정수 필수). */
  qty: number;
  /** 선택적 바 인덱스(지정 시 유한 비음수 정수이며 원장 전체 비감소 순서 필수). */
  bar?: number;
}

/** 실행일 원가격/조정계수 및 KRX 시장 물리 대조 증거 객체. */
export interface RawExecutionEvidence {
  samples: readonly RawExecutionCheckSample[];
  sourceId?: string;
}

/** 구조화된 원가격/KRX 물리 검증 결과. */
export interface RawExecutionVerificationResult {
  passed: boolean;
  checkedSamples: number;
  requiredSamples: number;
  matchedEvalTradeCount: number;
  tickAlignedCount: number;
  priceLimitValidCount: number;
  sellTaxValidCount: number;
  failures: string[];
}

/** 거래 1건의 비용 내역. */
export interface CostBreakdown {
  commission: number;
  tax: number;
  slippage: number;
  totalCost: number;
  impactBps: number;
  spreadBps: number;
  frictionVersion: string;
}

/** 개별 체결 기록. */
export interface TradeRecord {
  bar: number;
  date: string;
  signalDate: string;
  code: string;
  side: OrderSide;
  qty: number;
  referencePrice: number;
  fillPrice: number;
  notional: number;
  cost: CostBreakdown;
  reason: string;
  positionAfter: number;
  realizedPnl?: number;
}

/** A군 가드레일 발동 텔레메트리 이벤트. */
export interface GuardrailTriggerEvent {
  bar: number;
  date: string;
  code?: string;
  kind: GuardrailKind;
  action: 'exit' | 'block_entry' | 'scale_down' | 'halt_day';
  detail: string;
  scaleFactor?: number;
}

/** 시뮬레이터 실행 옵션. */
export interface SimulateOptions {
  initialCapital: number;
  friction?: Partial<FrictionConfig>;
  /** 레거시 backtestRules 패리티 비교 전용 모드(기본값 false: B군 전체 마찰 강제). */
  parityMode?: boolean;
  parityFeeBps?: number;
  paritySlippageBps?: number;
  parityExecution?: 'open' | 'close';
  /** 시뮬레이션 성과 집계 시작 바 인덱스 덮어쓰기(OOS 폴드 평가용). */
  evalStartIndex?: number;
}

/** 시뮬레이터 실행 결과. */
export interface SimulationResult {
  genomeId: string;
  datasetKind: DatasetKind;
  frictionVersion: string;
  /** 시뮬레이션에 실제 적용된 B군 마찰 설정 스냅샷. */
  frictionConfig: FrictionConfig;
  initialCapital: number;
  finalEquity: number;
  warmupBars: number;
  /** 성과·거래·비용 평가 시작 바 인덱스(Math.max(warmupBars, options.evalStartIndex ?? warmupBars)). */
  evalStartIndex: number;
  dates: string[];
  /** evalStartIndex 이후 일간 수익률에 1:1 대응하는 거래일 배열. */
  evalDates: string[];
  equityCurve: number[];
  /** 워밍업(또는 evalStartIndex) 이후 일간 수익률 벡터. */
  dailyReturns: number[];
  /** 워밍업(또는 evalStartIndex) 이후 일별 자본노출 비중 [0, 1]. */
  exposureSeries: number[];
  trades: TradeRecord[];
  /** 포지션 진입 → 완전 청산 에피소드별 누적 실현손익(진입/청산 수수료·매도세 전부 반영). */
  episodePnls: number[];
  guardrailTriggers: GuardrailTriggerEvent[];
  blockedByPriceLimit: number;
  /** ADV 참여율 상한으로 절사·차단된 체결 건수. */
  cappedByAdvParticipation: number;
  totalCommission: number;
  totalTax: number;
  totalSlippage: number;
  totalCost: number;
  /** 평가 창(bar >= evalStartIndex) 누적 수수료. */
  evalTotalCommission: number;
  /** 평가 창(bar >= evalStartIndex) 누적 매도세. */
  evalTotalTax: number;
  /** 평가 창(bar >= evalStartIndex) 누적 슬리피지. */
  evalTotalSlippage: number;
  /** 평가 창(bar >= evalStartIndex) 누적 총비용. */
  evalTotalCost: number;
  ruinBreached: boolean;
  invariantsVerified: boolean;
  invariantViolationReason?: string;
  /** 종료 시점 현금 잔액(독립 TradeRecord[] shadow 원장 재검산 대조용). */
  finalCash?: number;
  /** 종료 시점 종목별 보유 수량(독립 TradeRecord[] shadow 원장 재검산 대조용). */
  finalPositions?: Record<string, number>;
  /** 종료 봉 종가 기준 종목별 평가 단가(독립 TradeRecord[] shadow 원장 재검산 대조용). */
  finalMarkPrices?: Record<string, number>;
  parityMode: boolean;
}

/** 6대 불변 스칼라 품질 벡터(각 항목 [0, 1], 높을수록 좋음). */
export interface MetricVector6 {
  dsrQuality: number;
  netEdgeQuality: number;
  tailRiskQuality: number;
  stressRobustQuality: number;
  stabilityQuality: number;
  activityParsimonyQuality: number;
}

/** 성과 및 통계 지표 집합(비율 필드는 소수, *Pct 필드는 백분율). */
export interface PerformanceMetrics {
  totalReturnPct: number;
  /** 연복리수익률(소수, 예: 0.12 = 12%). */
  cagr: number;
  /** 연율화 샤프 비율. */
  sharpe: number;
  /** 연율화 소르티노 비율. */
  sortino: number;
  /** 칼마 비율(cagr / maxDrawdown). */
  calmar: number;
  /** 최대 낙폭(소수 [0, 1], 예: 0.15 = 15%). */
  maxDrawdown: number;
  /** 95% 조건부 위험가치(일간 손실 크기 양수 소수, 예: 0.03 = 3%). */
  cvar95: number;
  /** 연율화 회전율(총 거래대금 / 평균 자본 / 연수). */
  turnover: number;
  /** 시간가중 자본노출 비중 [0, 1]. */
  timeWeightedExposure: number;
  /** 동일 포지션 분할 주문을 합산한 독립 왕복 거래 수. */
  independentRoundTrips: number;
  /** 거래가 발생한 서로 다른 거래일 수. */
  distinctTradeDays: number;
  totalCost: number;
  grossProfit: number;
  costRatioToGrossProfit: number;
  skewness: number;
  /** 일반 첨도(정규분포 = 3). */
  kurtosis: number;
  sampleDays: number;
  winRate: number;
  profitFactor: number;
  psr: number;
  dsrBudget: number;
  dsrCumulative: number;
  expectedMaxSharpeBudget: number;
  expectedMaxSharpeCumulative: number;
  /** DSR 계산에 사용된 시행 간 분산 출처(실측 vs 보수적 기본 추정치). */
  trialsVarianceSource: 'empirical' | 'default_conservative';
  /** DSR 계산에 실제 적용된 시행 간 일간 샤프 분산 값. */
  trialsVarianceUsed: number;
}

/** C군 안전 Hard Gate 실패 사유 코드. */
export type HardGateFailureCode =
  | 'NON_FINITE_VALUE'
  | 'NON_FINITE_METRIC'
  | 'INVALID_THRESHOLD'
  | 'INVARIANT_VIOLATION'
  | 'FRICTION_RELAXED'
  | 'RUIN_BREACHED'
  | 'MISSING_COST_BREAKDOWN'
  | 'INSUFFICIENT_SAMPLE'
  | 'MIN_ROUND_TRIPS'
  | 'MIN_TRADE_DAYS'
  | 'MIN_EXPOSURE';

/** 전략 평가 결과. */
export interface EvaluationResult {
  metrics: PerformanceMetrics;
  metricVector: MetricVector6;
  hardGatesPassed: boolean;
  gateFailures: HardGateFailureCode[];
  totalScore: number;
  deterministicScore: number;
  nBudget: number;
  nCumulative: number;
  trialsVarianceSource: 'empirical' | 'default_conservative';
  stressExpectedReturnPct?: number;
  oosPositiveFoldRatio?: number;
}

/** Expanding Purged Walk-Forward 단일 폴드 경계. */
export interface WalkForwardFold {
  foldIndex: number;
  trainStart: number;
  trainEnd: number;
  purgeStart: number;
  purgeEnd: number;
  embargoStart: number;
  embargoEnd: number;
  testStart: number;
  testEnd: number;
  trainStartDate: string;
  trainEndDate: string;
  testStartDate: string;
  testEndDate: string;
}

/** Walk-Forward 폴드별 OOS 결과. */
export interface WalkForwardFoldResult {
  fold: WalkForwardFold;
  oosReturnPct: number;
  oosSharpe: number;
  oosMaxDrawdown: number;
  oosCvar95: number;
  oosTrades: number;
  positive: boolean;
  dailyDates: string[];
  dailyReturns: number[];
}

/** Walk-Forward 집계 리포트. */
export interface WalkForwardReport {
  folds: WalkForwardFoldResult[];
  holdoutStart: number;
  holdoutEnd: number;
  oosPositiveFoldRatio: number;
  meanOosReturnPct: number;
  medianOosReturnPct: number;
  combinedOosDates: string[];
  combinedOosReturns: number[];
}

/** CPCV 경로별 상세 진단 항목. */
export interface CpcvPathDetail {
  testGroups: number[];
  trainCount: number;
  oosCount: number;
  purgedCount: number;
  embargoedCount: number;
  trainSharpe: number;
  oosSharpe: number;
}

/** CPCV 진단 전용 리포트(승격 기준이 아닌 과적합 진단 지표). */
export interface CpcvDiagnosticReport {
  kind: 'diagnostic_cpcv';
  status: 'ok' | 'INSUFFICIENT_DATA';
  nGroups: number;
  kTestGroups: number;
  totalPaths: number;
  purgeBars: number;
  embargoBars: number;
  totalSamples: number;
  groupBounds: { start: number; end: number }[];
  meanOosSharpe: number;
  meanTrainSharpe: number;
  /** 전체 조합 경로 중 OOS 샤프 비율이 0 이하인 경로 비율(오해 방지를 위해 pboProxy 대신 명시 명칭 사용). */
  negativeOosPathRatio: number;
  pathSharpes: number[];
  pathDetails: CpcvPathDetail[];
}

/** 승격 가드(PromotionGuard) 거부 사유 코드. */
export type PromotionRejectionCode =
  | 'SYNTHETIC_NOT_PROMOTABLE'
  | 'RAW_NOT_PROMOTABLE'
  | 'DEMO_FIXTURE_NOT_PROMOTABLE'
  | 'UNSUPPORTED_DATASET_KIND'
  | 'INVALID_SPLIT_COUNTS'
  | 'INVALID_THRESHOLD'
  | 'INVALID_METRIC_RANGE'
  | 'INVALID_TRIAL_COUNTS'
  | 'INSUFFICIENT_DATA'
  | 'INSUFFICIENT_FOR_PROMOTION'
  | 'MISSING_RAW_EXECUTION_BASIS'
  | 'HALTED_BLOCKED'
  | 'LOW_DSR_CUMULATIVE'
  | 'LOW_OOS_POSITIVE_FOLD_RATIO'
  | 'MIN_ROUND_TRIPS'
  | 'MIN_TRADE_DAYS'
  | 'MIN_EXPOSURE'
  | 'FAILED_2X_COST_STRESS'
  | 'HARD_GATES_FAILED';

/**
 * 1단계(Plane R/A 연구 후보 승격 통과 조건):
 * raw+adjusted 이중 시세 무결성, 독립 기업행위 원장 교차검증, B군 마찰·독립 Shadow 원장 100% 일치 검증 결과.
 */
export interface BacktestDataIntegrityVerification {
  /** 1단계 백테스트 데이터 무결성 통과 여부. */
  passed: boolean;
  /** 원주가(raw) + 수정주가(adjusted) 이중 시세 무결성 통과 여부. */
  dualPriceIntegrityPassed: boolean;
  /** 독립 기업행위(corporate action) 원장 교차검증·커버리지·단위 정합성 통과 여부. */
  corporateActionVerified: boolean;
  /** B군 마찰(KRX 호가·±30% 가격제한·매도세) 및 독립 Shadow 원장 100% 일치 통과 여부. */
  frictionAndShadowLedgerVerified: boolean;
  /** 검증한 표본 수. */
  checkedSamples: number;
  /** 최소 요구 표본 수. */
  requiredSamples: number;
  /** 평가 체결(evalTrades)과 1:1 일치한 표본 수. */
  matchedEvalTradeCount: number;
  /** 실패 사유 목록(통과 시 빈 배열). */
  failures: string[];
}

/** 2단계(Plane P 실무장 직전 조건) 전진 실체결 검증 원천. */
export type ForwardExecutionVerificationSource =
  | 'alpha_forward_paper'
  | 'kis_vts_broker_executions'
  | 'none';

/**
 * 2단계(Plane P 실무장 직전 조건):
 * 18:15 무주문 전진검증 원장(`alpha-forward-paper`) 또는 KIS VTS `broker_executions` ≥ 10건 실체결 대조 결과.
 */
export interface ForwardExecutionVerification {
  /** 2단계 전진 실체결 대조 통과 여부(Plane P 실무장 필수 조건). */
  passed: boolean;
  /** 통과 또는 점검된 전진 실체결 원천. */
  source: ForwardExecutionVerificationSource;
  /** 확인된 전진 실체결 또는 정산 완료 건수. */
  verifiedExecutions: number;
  /** 최소 요구 건수(기본 10건 이상). */
  requiredExecutions: number;
  /** KIS VTS 브로커 실체결 검증 건수. */
  brokerMatchedCount: number;
  /** 18:15 무주문 전진검증(`alpha-forward-paper`) 정산 완료 거래일 수. */
  forwardPaperSettlementCount: number;
  /** 18:15 무주문 전진검증 해시체인 무결성 통과 여부. */
  forwardPaperChainValid: boolean;
  /** 미충족 또는 손상 사유 목록(통과 시 빈 배열). */
  failures: string[];
}

/** 승격 가드 판정 입력. */
export interface PromotionGuardInput {
  datasetKind: DatasetKind;
  tradingDays: number;
  trainDays: number;
  holdoutDays: number;
  /** 실행일 원가격/조정계수·KRX 호가/가격제한/세금 대조 증거 객체(필수). */
  rawExecutionEvidence?: RawExecutionEvidence;
  /** 1단계(Plane R/A) 백테스트 데이터·기업행위·B군 마찰·Shadow 원장 무결성 검증 결과(선택). */
  backtestDataIntegrity?: BacktestDataIntegrityVerification;
  /** 2단계(Plane P 실무장 직전) 전진 실체결 대조 결과(선택). */
  forwardExecutionVerification?: ForwardExecutionVerification;
  /** 독립 Shadow 원장 불변식(`SimulationResult.invariantsVerified`) 통과 여부(명시적 false 시 Stage 1 즉시 실패). */
  shadowLedgerVerified?: boolean;
  /** 평가 구간 총 체결 건수(선택: 지정 시 evalTrades.length와 정확히 일치해야 함). */
  evalTradeCount?: number;
  /** 평가 구간 체결 목록((date, code, side, qty) 실대조 및 독립 왕복 실재계산 필수). */
  evalTrades?: readonly ExecutionTradeRef[];
  /** 평가창 시작 직전 종목별 보유 수량(선택, 기본 0; 지정 시 모든 값은 유한 비음수 정수 필수). */
  initialPositions?: Readonly<Record<string, number>>;
  /** 레거시 불리언 플래그(단독 true로는 우회 불가하며 rawExecutionEvidence 실검증 통과가 필수). */
  rawExecutionCheckPassed?: boolean;
  riskHalted: boolean;
  hardGatesPassed: boolean;
  dsrBudget: number;
  dsrCumulative: number;
  nBudget: number;
  nCumulative: number;
  oosPositiveFoldRatio: number;
  independentRoundTrips: number;
  distinctTradeDays: number;
  timeWeightedExposure: number;
  stress2xExpectedReturnPct: number;
  minRoundTrips?: number;
  minTradeDays?: number;
  minExposure?: number;
}

/** 단일 승격 가드 판정 결과. */
export interface PromotionVerdict {
  eligible: boolean;
  recommendedStage: PromotionStage;
  /** Plane P 실무장 자격 충족 여부(Stage 1 + Stage 2 모두 통과 시에만 true). */
  armingEligible: boolean;
  /** Stage 1은 통과했으나 Plane P 실무장 전 Stage 2 전진 실체결 대조가 추가로 필요한지 여부. */
  stage2RequiredForArming: boolean;
  reasons: PromotionRejectionCode[];
  primaryReason: PromotionRejectionCode | null;
  nBudget: number;
  nCumulative: number;
  dsrBudget: number;
  dsrCumulative: number;
  rawExecutionVerification: RawExecutionVerificationResult;
  /** 1단계 백테스트 데이터·기업행위·B군 마찰·Shadow 원장 무결성 검증 결과. */
  backtestDataIntegrity: BacktestDataIntegrityVerification;
  /** 2단계 전진 실체결 대조 검증 결과(Plane P 실무장 직전 조건). */
  forwardExecutionVerification: ForwardExecutionVerification;
}

/** 부트스트랩 신뢰구간 통계. */
export interface BootstrapCi {
  mean: number;
  std: number;
  ciLow: number;
  ciHigh: number;
  b: number;
  pValueOneSided: number;
}

/** 두 정책(armA - armB) 간 Paired 부트스트랩 지표 차이. */
export interface PairedMetricDiffs {
  /** cvar95(A) - cvar95(B) (음수일수록 꼬리위험 감소). */
  cvar95: BootstrapCi;
  /** mdd(A) - mdd(B) (음수일수록 최대낙폭 감소). */
  mdd: BootstrapCi;
  /** cvar95(B) - cvar95(A) (양수 ciLow > 0 시 꼬리위험 유의미 개선). */
  cvar95Improvement: BootstrapCi;
  /** mdd(B) - mdd(A) (양수 ciLow > 0 시 최대낙폭 유의미 개선). */
  mddImprovement: BootstrapCi;
  /** calmar(A) - calmar(B). */
  calmar: BootstrapCi;
  /** dsr(A) - dsr(B). */
  dsr: BootstrapCi;
  /** netReturn(A) - netReturn(B) (%p). */
  netReturn: BootstrapCi;
}

/** 3팔 비교 식별자(U=무제한, H=수동 프리셋, E=자율 진화). */
export type AblationArmId = 'U' | 'H' | 'E';

/** 개별 팔 실행 결과 요약. */
export interface AblationArmResult {
  arm: AblationArmId;
  genomeId: string;
  ruleCount: number;
  unconstrained: boolean;
  simulation: SimulationResult;
  evaluation: EvaluationResult;
}

/** U/H/E 3팔 Paired Ablation 비교 리포트. */
export interface AblationReport {
  seed: string;
  bootstrapB: number;
  avgBlockLength: number;
  arms: {
    U: AblationArmResult;
    H: AblationArmResult;
    E: AblationArmResult;
  };
  eMinusU: PairedMetricDiffs;
  eMinusH: PairedMetricDiffs;
}

/** 개별 실패 군집 부검 항목. */
export interface FailureClusterReport {
  id: FailureClusterId;
  severity: number;
  count: number;
  summary: string;
}

/** 무제한(U) 실행 기반 결정론 실패 부검 결과. */
export interface FailureAutopsy {
  clusters: FailureClusterReport[];
  totalFailures: number;
  worstDailyReturn: number;
  maxDrawdown: number;
  maxDrawdownDuration: number;
  cvar95: number;
  costRatio: number;
  gapLossCount: number;
}

/** Failure-Driven Guardrail Induction 설정. */
export interface GuardrailInductionConfig {
  initialCapital: number;
  friction?: Partial<FrictionConfig>;
  seed?: string;
  bootstrapB?: number;
  avgBlockLength?: number;
  maxTrials?: number;
  maxRules?: number;
  complexityPenaltyPerRule?: number;
  minTrainBars?: number;
  testBars?: number;
  purgeBars?: number;
  embargoBars?: number;
  /** 최종 U/H/E 평가 전용 미접촉 홀드아웃 구간 길이(기본값 전체 길이의 20%, 양수 필수). */
  holdoutBars?: number;
  manualPresetRisk?: RiskPolicyGenome;
  priorCumulativeTrials?: number;
}

/** 가드레일 유도 3분할(Train / Selection-OOS / Holdout-Eval) 경계 메타데이터. */
export interface GuardrailSplitBoundaries {
  trainStart: number;
  trainEnd: number;
  selectionOosStart: number;
  selectionOosEnd: number;
  holdoutStart: number;
  holdoutEnd: number;
}

/** Failure-Driven Guardrail Induction 최종 결과. */
export type GuardrailInductionResult =
  | {
      status: 'ok';
      unconstrainedWinner: boolean;
      adoptedPolicy: RiskPolicyGenome;
      candidateRulesTested: number;
      trialsConsumed: number;
      prunedRules: AdaptiveGuardrailRule[];
      autopsy: FailureAutopsy;
      ablationReport: AblationReport;
      oosFoldsUsed: number;
      datasetSha: string;
      splitBoundaries: GuardrailSplitBoundaries;
    }
  | {
      status: 'INSUFFICIENT_DATA' | 'INSUFFICIENT_TRIAL_BUDGET';
      rejectionReason: string;
      unconstrainedWinner: true;
      adoptedPolicy: RiskPolicyGenome;
      candidateRulesTested: 0;
      trialsConsumed: 0;
      prunedRules: AdaptiveGuardrailRule[];
      autopsy: null;
      ablationReport: null;
      oosFoldsUsed: 0;
      datasetSha: string;
      splitBoundaries: GuardrailSplitBoundaries;
    };
