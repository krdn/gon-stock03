/**
 * 2024-2026 3개년 연 40%+ 목표 다중자산·양방향·앙상블 알파 리서치 공용 타입 정의.
 */
import type { MacroObservation, MacroSeriesId } from '../macro-history.ts';
import type {
  AlphaUniverseCandidateSpec,
  AlphaUniverseTier,
  EtfTaxCategory,
} from './alpha-2024-2026-universe.ts';

export interface ResearchDailyBar {
  readonly date: string; // 'YYYYMMDD'
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
  readonly volume: number;
  readonly tradingValue: number;
}

export interface AlignedAssetSeries {
  readonly spec: AlphaUniverseCandidateSpec;
  readonly actualName: string;
  readonly firstBarDate: string;
  readonly lastBarDate: string;
  readonly median2023TradingValueWon: number;
  readonly mean2023TradingValueWon: number;
  readonly warmupBarsBefore2023: number;
  readonly warmupBarsBefore2024: number;
  /** 마스터 KRX 거래일 달력(`calendarDates`)과 동일한 길이의 정렬 배열 (`null`이면 해당 일자 미상장/결측). */
  readonly alignedBars: readonly (ResearchDailyBar | null)[];
}

export type MacroSeriesMap = Readonly<Record<MacroSeriesId, readonly MacroObservation[]>>;

/**
 * 한국 거래일 `T` 아침 `09:00 KST` 장 시작 전 시점에 합법적으로 관측 가능한 거시 스냅샷.
 * - `SP500`, `NASDAQCOM`, `VIXCLS`: `obs.date < T`인 최신 확정치(`u_{-1}`) 및 직전 시계열만 포함.
 * - `DGS10`: 연준 H.15 1영업일 공표 지연으로 인해 `obs.date < T` 최신 1영업일(`u_{-1}`)을 반드시 건너뛰고
 *   `u_{-2}` 이하 확정치만 노출한다.
 */
export interface PointInTimeMacroSnapshot {
  readonly evalDate: string;
  readonly spxLatest: MacroObservation | null;
  readonly spxPrev: MacroObservation | null;
  readonly spxSma20: number | null;
  readonly spxRet20Pct: number | null;
  readonly ndxLatest: MacroObservation | null;
  readonly ndxPrev: MacroObservation | null;
  readonly ndxRet20Pct: number | null;
  readonly vixLatest: MacroObservation | null;
  readonly vixPrev: MacroObservation | null;
  readonly vixSma20: number | null;
  readonly dgs10Latest: MacroObservation | null;
  readonly dgs10Prev: MacroObservation | null;
  /** 감사 증명용: `obs.date < T`이지만 H.15 공표 지연 때문에 의도적으로 제외한 `u_{-1}` 관측일. */
  readonly dgs10SkippedUnpublishedDate: string | null;
  readonly dgs10Change20PctPt: number | null;
}

/** 세금 회계 모드. */
export type TaxAccountingMode =
  | 'pretax' // 마찰비용(수수료+슬리피지+5원 불리호가) 차감 완료 세전 순수익률
  | 'general_15_4' // 일반 위탁계좌: 비과세 국내주식형 제외 매도 차익 발생 건마다 15.4% 즉시 원천징수 (손실 상계 없음)
  | 'isa_9_9'; // ISA 계좌: 연간 과세대상 순손익 통산 후 200만 원 비과세 초과분 연말 9.9% 분리과세 차감

export interface BacktestCostAndTaxConfig {
  readonly initialCapitalWon: number;
  /** 편도 수수료 (bps, 기본 2 = 0.02%). */
  readonly feeBps: number;
  /** 편도 슬리피지 (bps, 기본 5 = 0.05%, 스트레스 10 / 15). */
  readonly slippageBps: number;
  /** KRX ETF 5원 불리 호가 라운딩 적용 여부 (기본 true). */
  readonly adverseEtfTickRounding: boolean;
  /** 세금 회계 기준. */
  readonly taxMode: TaxAccountingMode;
  /** ISA 연간 비과세 한도 (원, 기본 2,000,000원 일반형 보수적 기준). */
  readonly isaAnnualExemptionWon?: number;
}

export interface ExecutedTradeRecord {
  readonly date: string;
  readonly code: string;
  readonly side: 'buy' | 'sell';
  readonly executionTiming: 'open' | 'intraday_stop' | 'close_terminal';
  readonly refPrice: number;
  readonly execPrice: number;
  readonly qty: number;
  readonly grossNotionalWon: number;
  readonly feeWon: number;
  readonly slippageWon: number;
  readonly taxWithheldWon: number;
  readonly realizedPreTaxPnlWon: number;
  readonly realizedAfterTaxPnlWon: number;
  readonly taxCategory: EtfTaxCategory;
  readonly dailyTradingValueWon: number;
  /** 당일 해당 종목 거래대금 대비 체결금액 비중 (%). */
  readonly participationPct: number;
  readonly sleeveId?: string;
}

export interface CompletedRoundTripStat {
  readonly code: string;
  readonly entryDate: string;
  readonly exitDate: string;
  readonly holdingDays: number;
  readonly investedWon: number;
  readonly netProceedsAfterTaxWon: number;
  readonly netPnlWon: number;
  readonly returnPct: number;
}

export interface DailyEquityPoint {
  readonly date: string;
  readonly cashWon: number;
  readonly marketValueWon: number;
  readonly equityWon: number;
  readonly drawdownPct: number;
  readonly grossExposurePct: number;
}

export interface MonthlyReturnCell {
  readonly yearMonth: string; // 'YYYY-MM'
  readonly returnPct: number;
  readonly endEquityWon: number;
  readonly maxDrawdownPct: number;
  readonly tradeFillsCount: number;
}

export interface AnnualPeriodMetrics {
  readonly year: number;
  readonly fromDate: string;
  readonly toDate: string;
  readonly tradingDays: number;
  readonly startEquityWon: number;
  readonly endEquityWon: number;
  readonly returnPct: number;
  readonly maxDrawdownPct: number;
  readonly sharpe: number;
  readonly sortino: number;
  readonly calmar: number;
  readonly buyFillCount: number;
  readonly sellFillCount: number;
  readonly roundTripCount: number;
  readonly winRatePct: number;
  readonly payoffRatio: number | null;
  readonly profitFactor: number | null;
  readonly totalFeeWon: number;
  readonly totalSlippageWon: number;
  readonly totalTaxWon: number;
}

export interface CapacityAuditSummary {
  readonly initialCapitalWon: number;
  readonly totalExecutedFills: number;
  readonly maxParticipationPct: number;
  readonly p99ParticipationPct: number;
  readonly medianParticipationPct: number;
  readonly exceeds1PctFillCount: number;
  readonly worstFill: {
    readonly date: string;
    readonly code: string;
    readonly grossNotionalWon: number;
    readonly dailyTradingValueWon: number;
    readonly participationPct: number;
  } | null;
}

export interface PortfolioSimulationResult {
  readonly strategyId: string;
  readonly label: string;
  readonly axis: 'axis1_breakout' | 'axis2_momentum' | 'axis3_reversion' | 'axis4_ensemble' | 'benchmark';
  readonly tierScope: AlphaUniverseTier | 'AB';
  readonly allowsLeverageAndInverse: boolean;
  readonly evalFrom: string;
  readonly evalTo: string;
  readonly config: BacktestCostAndTaxConfig;
  readonly startEquityWon: number;
  readonly finalEquityWon: number;
  readonly totalReturnPct: number;
  readonly cagrPct: number;
  readonly maxDrawdownPct: number;
  readonly sharpe: number;
  readonly sortino: number;
  readonly calmar: number;
  readonly annualMetrics: Readonly<Record<string, AnnualPeriodMetrics>>;
  readonly monthlyReturns: readonly MonthlyReturnCell[];
  readonly roundTripCount: number;
  readonly annualTurnoverTradesPerYear: number;
  readonly winRatePct: number;
  readonly payoffRatio: number | null;
  readonly profitFactor: number | null;
  readonly totalFeeWon: number;
  readonly totalSlippageWon: number;
  readonly totalTaxWon: number;
  readonly cashFloorViolations: number;
  readonly capacityAudit: CapacityAuditSummary;
  readonly equityCurve: readonly DailyEquityPoint[];
  readonly trades: readonly ExecutedTradeRecord[];
}
