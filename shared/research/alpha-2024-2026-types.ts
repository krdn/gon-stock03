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
  readonly median2022TradingValueWon?: number;
  readonly mean2022TradingValueWon?: number;
  readonly rank2022StockMedianTv?: number | null;
  readonly rank2022StockMeanTv?: number | null;
  readonly delistedOrMergedBeforeEnd?: boolean;
  readonly median2023TradingValueWon: number;
  readonly mean2023TradingValueWon: number;
  readonly warmupBarsBefore2023: number;
  readonly warmupBarsBefore2024: number;
  /** 마스터 KRX 거래일 달력(`calendarDates`)과 동일한 길이의 정렬 배열 (`null`이면 해당 일자 미상장/결측/상장폐지 이후). */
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
  | 'pretax' // 마찰비용(수수료+슬리피지+증권거래세+불리호가) 차감 완료 세전 순수익률 (연금저축펀드 과세이연 기준선)
  | 'general_15_4' // 일반 위탁계좌(원천징수만): 국내주식/국내주식형ETF 0%, 과세형 ETF 매도 차익 건별 15.4% 원천징수 (손실 상계 없음)
  | 'general_comp_26_4' // 일반계좌 + 금융소득종합과세(지방세 포함 한계세율 26.4%): 연 2,000만 원 초과 과세 ETF 양(+)의 차익에 +11.0%p 연말 정산
  | 'general_comp_38_5' // 일반계좌 + 금융소득종합과세(지방세 포함 한계세율 38.5%): 연 2,000만 원 초과 과세 ETF 양(+)의 차익에 +23.1%p 연말 정산
  | 'isa_9_9'; // ISA 계좌: 계좌 전 기간 단 1회 200만 원 비과세 한도 적용 + 손익통산 후 초과분 9.9% 분리과세

export interface BacktestCostAndTaxConfig {
  readonly initialCapitalWon: number;
  /** 편도 수수료 (bps, 기본 2 = 0.02%). */
  readonly feeBps: number;
  /** 편도 슬리피지 (bps, 기본 5 = 0.05%, 스트레스 10 / 15). */
  readonly slippageBps: number;
  /** KRX 증권별(ETF 5원/1원, 국내주식 가격대별 호가표) 불리 호가 라운딩 적용 여부 (기본 true). */
  readonly adverseEtfTickRounding: boolean;
  /** 세금 회계 기준. */
  readonly taxMode: TaxAccountingMode;
  /**
   * ISA 계좌 전 기간(3년 만기 통산) 단 1회만 적용되는 비과세 한도 (원, 기본 2,000,000원 일반형).
   * (주의: 매년 200만 원 중복 차감이 아니라 시뮬레이션 전체 기간 동안 합산 최대 200만 원만 비과세!)
   */
  readonly isaLifetimeExemptionWon?: number;
  /** 하위 호환 별칭 (지정 시에도 계좌 전체 단 1회 한도로만 처리됨). */
  readonly isaAnnualExemptionWon?: number;
  /**
   * 체결 용량 하드 캡 활성화 여부 (Stage 3 기본값: `true`).
   * - 1회 주문 금액 <= `T-1` 20거래일 중앙값 거래대금의 `maxOrderPctOf20dMedianAdv`(기본 1.0%).
   * - 신규 진입/비중 확대 시 `T-1` 60거래일 중앙값 거래대금 < `minEntry60dMedianAdvWon`(기본 20억 원)이면 진입 차단.
   */
  readonly enforceAdvCapacityCap?: boolean;
  /** 1회 최대 주문 금액 비율 (`T-1` 20거래일 중앙값 거래대금 대비 %, 기본 1.0). */
  readonly maxOrderPctOf20dMedianAdv?: number;
  /** 신규 진입 허용 최소 `T-1` 60거래일 중앙값 거래대금 (원, 기본 2,000,000,000 = 20억 원; 0이면 비활성). */
  readonly minEntry60dMedianAdvWon?: number;
  /** 신호 지연 일수 (기본 0 = `T-1` 종가 신호 -> `T` 시가 체결; 1 = `T-2` 종가 신호 -> `T` 시가 체결). */
  readonly signalLagDays?: number;
}

export type TerminalSettlementReason =
  | 'isa_tax_cover'
  | 'comp_tax_cover'
  | 'delisting_merger_settlement'
  | 'same_day_close'
  | 'eval_end_liquidation';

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
  /** 국내 상장 개별주식 매도 시 증권거래세·농특세 (보수적 20 bps; ETF는 0원). */
  readonly sellTransactionTaxWon: number;
  readonly slippageWon: number;
  readonly taxWithheldWon: number;
  readonly realizedPreTaxPnlWon: number;
  readonly realizedAfterTaxPnlWon: number;
  readonly taxCategory: EtfTaxCategory;
  readonly dailyTradingValueWon: number;
  /** 당일 해당 종목 실제 거래대금 대비 체결금액 비중 (%, 사후 참고치). */
  readonly participationPct: number;
  /** 사전(`T-1` 기준 최근 20거래일 중앙값 거래대금) 원화 금액. */
  readonly exAnte20dMedianAdvWon: number;
  /** 사전(`T-1` 20일 중앙값 거래대금) 대비 체결금액 비중 (%, 하드 캡 활성 시 <= 1.0%). */
  readonly exAnte20dAdvParticipationPct: number;
  /** 다중 슬리브 전략에서 주문을 발생시킨 실제 슬리브 식별자 (정산 사유와 분리). */
  readonly sleeveId?: string;
  /** 기말·세금충당·합병상폐·당일종가 등 비자발/종단 정산 사유 (`sleeveId` 오염 방지용 별도 필드). */
  readonly settlementReason?: TerminalSettlementReason;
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
  /** 자발적 시장 주문(`open` / `intraday_stop`) 기준 `(date, code)` 일간 합산 최대 사전 20일 ADV 비중 (%). */
  readonly maxExAnte20dAdvPct: number;
  /** 자발적 시장 주문 기준 `(date, code)` 일간 합산 > 1.0% 사전 20일 ADV 위반 건수. */
  readonly exceeds1PctExAnte20dAdvCount: number;
  /** 참고용: 기말·상폐·당일종가 등 `close_terminal` 종단 정산 체결의 최대 사전 20일 ADV 비중 (%). */
  readonly maxTerminalExAnte20dAdvPct?: number;
  readonly advCapTrimmedOrBlockedOrderCount: number;
  readonly worstFill: {
    readonly date: string;
    readonly code: string;
    readonly grossNotionalWon: number;
    readonly voluntaryGrossNotionalWon?: number;
    readonly terminalGrossNotionalWon?: number;
    readonly dailyTradingValueWon: number;
    readonly participationPct: number;
    readonly exAnte20dMedianAdvWon: number;
    /** 자발적 시장 주문(`voluntaryGrossNotionalWon`) 기준 사전 20일 ADV 비중 (위반 판정 기준과 100% 일치). */
    readonly exAnte20dAdvParticipationPct: number;
    /** `close_terminal` 종단 정산 체결분만의 사전 20일 ADV 비중 (%). */
    readonly terminalExAnte20dAdvParticipationPct?: number;
  } | null;
}

export type StrategyTierScope = AlphaUniverseTier | 'AB' | 'STOCK_HYBRID';

export interface PortfolioSimulationResult {
  readonly strategyId: string;
  readonly label: string;
  readonly axis:
    | 'axis1_breakout'
    | 'axis2_momentum'
    | 'axis3_reversion'
    | 'axis4_ensemble'
    | 'expA_etf_master'
    | 'expB_stock_hybrid'
    | 'benchmark';
  readonly tierScope: StrategyTierScope;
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
  readonly totalSellTransactionTaxWon: number;
  readonly totalSlippageWon: number;
  readonly totalTaxWon: number;
  /** 연도별 금융소득종합과세 대상 과세형 ETF 양(+)의 실현 매매차익 합계 (원). */
  readonly annualTaxableDividendIncomeWon: Readonly<Record<string, number>>;
  readonly cashFloorViolations: number;
  readonly capacityAudit: CapacityAuditSummary;
  readonly equityCurve: readonly DailyEquityPoint[];
  readonly trades: readonly ExecutedTradeRecord[];
}
