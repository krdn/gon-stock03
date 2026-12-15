import { z } from 'zod';
import {
  calcDemoFee,
  calcKrStockTax,
  codeSchema,
  kisPerformanceSummarySchema,
} from './contracts.ts';
import type { KisPerformanceSummary } from './model.ts';
export { kisPerformanceSummarySchema };
export type { KisPerformanceSummary };

/** 성과 조회 대상 환경 모드 (`kis`: KIS 모의 로컬 원장, `demo`: 로컬 DEMO 합성 원장). */
export const performanceModeSchema = z.enum(['kis', 'demo']);
export type PerformanceMode = z.infer<typeof performanceModeSchema>;

/** 일별 수익률 추이 조회 기간 필터 (`all`: 전체, `5d`: 최근 5거래일, `20d`: 최근 20거래일, `mtd`: 이번 달). */
export const performanceRangeSchema = z.enum(['all', '5d', '20d', 'mtd']);
export type PerformanceRange = z.infer<typeof performanceRangeSchema>;

const isoDaySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/** FIFO 매칭 입력용 체결 이벤트 자산 분류. */
export const performanceAssetKindSchema = z.enum(['stock', 'etf', 'unknown']);
export type PerformanceAssetKind = z.infer<typeof performanceAssetKindSchema>;

/** 매매 비용 출처 (`actual`: 확정 원장 비용, `estimated`: 수수료·세율 추정 비용). */
export const performanceCostSourceSchema = z.enum(['actual', 'estimated']);
export type PerformanceCostSource = z.infer<typeof performanceCostSourceSchema>;

/** 매도 체결의 FIFO 원가 매칭 상태. */
export const tradeMatchStatusSchema = z.enum(['matched', 'partial', 'unmatched_carryover']);
export type TradeMatchStatus = z.infer<typeof tradeMatchStatusSchema>;

/** 일별 계좌 자산 스냅샷의 마감 완전성 구분. */
export const dailyPointCompletenessSchema = z.enum(['complete', 'partial', 'intraday']);
export type DailyPointCompleteness = z.infer<typeof dailyPointCompletenessSchema>;

/** 누적 수익률 기준자산 출처. */
export const performanceBaselineOriginSchema = z.enum([
  'autopilot_daily_close',
  'intraday_latch',
  'demo_starting_equity',
  'unobserved',
]);
export type PerformanceBaselineOrigin = z.infer<typeof performanceBaselineOriginSchema>;

/** FIFO 라운드트립 매매 손익 스키마. */
export const tradeRoundTripSchema = z.strictObject({
  id: z.string().min(1),
  code: codeSchema,
  name: z.string().min(1),
  assetKind: performanceAssetKindSchema,
  buyAt: z.string().nullable(),
  sellAt: z.string(),
  buyDay: isoDaySchema.nullable(),
  sellDay: isoDaySchema,
  holdingDays: z.number().int().nonnegative().nullable(),
  qty: z.number().int().positive(),
  buyAvgPrice: z.number().positive().nullable(),
  sellAvgPrice: z.number().positive(),
  buyAmount: z.number().positive().nullable(),
  sellAmount: z.number().positive(),
  grossPnlWon: z.number().nullable(),
  estimatedFeeWon: z.number().nonnegative(),
  estimatedTaxWon: z.number().nonnegative(),
  netPnlWon: z.number().nullable(),
  netReturnPct: z.number().nullable(),
  costSource: performanceCostSourceSchema,
  matchStatus: tradeMatchStatusSchema,
  buyRequestIds: z.array(z.string()),
  sellRequestId: z.string().nullable(),
  sellOrderId: z.string().min(1),
});
export type TradeRoundTrip = z.infer<typeof tradeRoundTripSchema>;

/** 일별 계좌 자산 및 누적·TWR 수익률 포인트 스키마. */
export const dailyEquityPointSchema = z.strictObject({
  day: isoDaySchema,
  completeness: dailyPointCompletenessSchema,
  baselineEquity: z.number().nonnegative().nullable(),
  closingEquity: z.number().nonnegative().nullable(),
  dailyPnlWon: z.number().nullable(),
  dailyReturnPct: z.number().nullable(),
  cumulativePnlWon: z.number().nullable(),
  cumulativeReturnPct: z.number().nullable(),
  twrReturnPct: z.number().nullable(),
  drawdownPct: z.number().max(0).nullable(),
  ordersCount: z.number().int().nonnegative(),
  filledBuyCount: z.number().int().nonnegative(),
  filledSellCount: z.number().int().nonnegative(),
});
export type DailyEquityPoint = z.infer<typeof dailyEquityPointSchema>;

/** 계좌 성과 종합 요약 스키마. */
export const performanceSummarySchema = z.strictObject({
  baselineEquity: z.number().nonnegative().nullable(),
  baselineDay: isoDaySchema.nullable(),
  baselineOrigin: performanceBaselineOriginSchema,
  currentEquity: z.number().nonnegative().nullable(),
  totalPnlWon: z.number().nullable(),
  totalReturnPct: z.number().nullable(),
  twrReturnPct: z.number().nullable(),
  dailyPnlWon: z.number().nullable(),
  dailyReturnPct: z.number().nullable(),
  maxDrawdownPct: z.number().max(0).nullable(),
  maxDrawdownDay: isoDaySchema.nullable(),
  observedDays: z.number().int().nonnegative(),
  positiveDays: z.number().int().nonnegative(),
  negativeDays: z.number().int().nonnegative(),
  flatDays: z.number().int().nonnegative(),
  partialDays: z.number().int().nonnegative(),
  matchedRealizedGrossPnlWon: z.number(),
  matchedRealizedNetPnlWon: z.number(),
  estimatedTotalCostWon: z.number().nonnegative(),
  unrealizedPnlWon: z.number().nullable(),
  unrealizedReturnPct: z.number().nullable(),
  combinedPnlWon: z.number().nullable(),
  closedTradesCount: z.number().int().nonnegative(),
  winCount: z.number().int().nonnegative(),
  lossCount: z.number().int().nonnegative(),
  flatCount: z.number().int().nonnegative(),
  winRatePct: z.number().min(0).max(100).nullable(),
  profitFactor: z.number().nonnegative().nullable(),
  avgWinWon: z.number().nullable(),
  avgLossWon: z.number().nullable(),
  unmatchedSellCount: z.number().int().nonnegative(),
  unmatchedSellQty: z.number().int().nonnegative(),
  unmatchedSellAmountWon: z.number().nonnegative(),
  isCashFlowAdjusted: z.literal(false),
  notices: z.array(z.string()),
});
export type PerformanceSummary = z.infer<typeof performanceSummarySchema>;

/** `GET /api/performance` 전체 응답 스키마. */
export const performanceSnapshotSchema = z.strictObject({
  mode: performanceModeSchema,
  range: performanceRangeSchema,
  observedAt: z.string(),
  summary: performanceSummarySchema,
  series: z.array(dailyEquityPointSchema),
  roundTrips: z.array(tradeRoundTripSchema),
});
export type PerformanceSnapshot = z.infer<typeof performanceSnapshotSchema>;

/** FIFO 엔진 입력 체결 이벤트. */
export interface PerformanceTradeEvent {
  id: string;
  requestId: string | null;
  code: string;
  name: string;
  side: 'buy' | 'sell';
  qty: number;
  amountWon: number;
  executedAt: string;
  tradeDay: string;
  assetKind?: PerformanceAssetKind;
  feeWon?: number | null;
  taxWon?: number | null;
  costSource?: PerformanceCostSource;
}

/** DEMO 초기 보유 등 사전 보유 로트 시드. */
export interface PerformanceSeedLot {
  code: string;
  name: string;
  qty: number;
  avgPrice: number;
  assetKind?: PerformanceAssetKind;
  seededAt: string;
  seededDay: string;
  costSource?: PerformanceCostSource;
}

/** FIFO 엔진 실행 옵션. */
export interface ComputeTradeRoundTripsOptions {
  seedLots?: readonly PerformanceSeedLot[];
}

/** FIFO 매칭 결과에 남은 미청산 매수 로트. */
export interface OpenBuyLot {
  code: string;
  name: string;
  assetKind: PerformanceAssetKind;
  requestId: string | null;
  buyAt: string;
  buyDay: string;
  remainingQty: number;
  remainingAmountWon: number;
  remainingFeeWon: number;
  costSource: PerformanceCostSource;
  isSeed: boolean;
}

/** `computeTradeRoundTrips` 반환 구조. */
export interface TradeRoundTripsResult {
  roundTrips: TradeRoundTrip[];
  openLots: OpenBuyLot[];
}

/** 일별 마감 스냅샷 입력(저장소 `PaperAutopilotDailyClose` 호환). */
export interface DailyCloseInput {
  day: string;
  completeness: 'complete' | 'partial';
  baselineEquity: number | null;
  closingEquity: number | null;
  pnlAmount: number | null;
  pnlPct: number | null;
  ordersCount: number;
  filledBuyCount: number;
  filledSellCount: number;
}

/** 장중 실시간(미마감) 자산 포인트 입력. */
export interface IntradayEquityPointInput {
  day: string;
  baselineEquity: number | null;
  closingEquity: number | null;
  ordersCount?: number;
  filledBuyCount?: number;
  filledSellCount?: number;
}

/** `computeDailyPerformanceSeries` 반환 구조. */
export interface DailyPerformanceSeriesResult {
  points: DailyEquityPoint[];
  baselineEquity: number | null;
  baselineDay: string | null;
  currentEquity: number | null;
  totalPnlWon: number | null;
  totalReturnPct: number | null;
  twrReturnPct: number | null;
  dailyPnlWon: number | null;
  dailyReturnPct: number | null;
  maxDrawdownPct: number | null;
  maxDrawdownDay: string | null;
  observedDays: number;
  positiveDays: number;
  negativeDays: number;
  flatDays: number;
  partialDays: number;
}

/** `summarizePerformance` 입력 구조. */
export interface SummarizePerformanceInput {
  mode: PerformanceMode;
  series: DailyPerformanceSeriesResult;
  roundTrips: readonly TradeRoundTrip[];
  baselineOrigin?: PerformanceBaselineOrigin;
  unrealizedPnlWon?: number | null;
  unrealizedReturnPct?: number | null;
  extraNotices?: readonly string[];
}

const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
const DAY_MS = 86_400_000;

/** 부동소수점 표시 노이즈(`-0`, `1.0000000000000002`)를 소수점 4자리로 정규화한다. */
function cleanFloat(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const rounded = Math.round(value * 10_000) / 10_000;
  return Object.is(rounded, -0) ? 0 : rounded;
}

/** 원 단위 정수로 정규화하며 `-0`을 방지한다. */
function cleanWon(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const rounded = Math.round(value);
  return Object.is(rounded, -0) ? 0 : rounded;
}

/** `YYYYMMDD` 또는 `YYYY-MM-DD` 문자열을 `YYYY-MM-DD`로 정규화한다. */
export function normalizeIsoDay(raw: string, fallback = '1970-01-01'): string {
  const trimmed = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
  if (/^\d{8}$/.test(trimmed)) {
    return `${trimmed.slice(0, 4)}-${trimmed.slice(4, 6)}-${trimmed.slice(6, 8)}`;
  }
  const ms = Date.parse(trimmed);
  if (Number.isFinite(ms)) {
    return toKstIsoDay(ms);
  }
  return fallback;
}

/** 타임스탬프(ms 또는 ISO 문자열)를 KST(`UTC+9`) 기준 `YYYY-MM-DD`로 변환한다. */
export function toKstIsoDay(input: number | string | Date): string {
  const ms =
    typeof input === 'number'
      ? input
      : input instanceof Date
        ? input.getTime()
        : Date.parse(input);
  if (!Number.isFinite(ms)) return '1970-01-01';
  const shifted = new Date(ms + KST_OFFSET_MS);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const d = String(shifted.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** 두 `YYYY-MM-DD` 날짜 사이의 보유 일수(0 이상 정수)를 계산한다. */
function diffCalendarDays(startDay: string, endDay: string): number {
  const startMs = Date.parse(`${startDay}T00:00:00Z`);
  const endMs = Date.parse(`${endDay}T00:00:00Z`);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return 0;
  return Math.max(0, Math.round((endMs - startMs) / DAY_MS));
}

/** 종목명·시장 정보로 주식/ETF 자산 분류를 추정한다. */
export function inferPerformanceAssetKind(
  name?: string | null,
  market?: string | null,
): PerformanceAssetKind {
  if (market === 'ETF') return 'etf';
  if (market === 'KOSPI' || market === 'KOSDAQ') return 'stock';
  if (name) {
    const upper = name.toUpperCase();
    if (
      upper.includes('ETF') ||
      /^(KODEX|TIGER|ACE|RISE|SOL|PLUS|ARIRANG|HANARO|KBSTAR|KOSEF|TIMEFOLIO|WOORI|KOACT|1Q)\b/.test(
        upper,
      )
    ) {
      return 'etf';
    }
  }
  return 'unknown';
}

function parseSortableMs(executedAt: string, tradeDay: string): number {
  const ms = Date.parse(executedAt);
  if (Number.isFinite(ms)) return ms;
  const dayMs = Date.parse(`${tradeDay}T00:00:00+09:00`);
  return Number.isFinite(dayMs) ? dayMs : 0;
}

function resolveEventFee(event: PerformanceTradeEvent): number {
  if (typeof event.feeWon === 'number' && Number.isFinite(event.feeWon) && event.feeWon >= 0) {
    return cleanWon(event.feeWon);
  }
  return calcDemoFee(event.amountWon);
}

function resolveSellTax(event: PerformanceTradeEvent): number {
  if (typeof event.taxWon === 'number' && Number.isFinite(event.taxWon) && event.taxWon >= 0) {
    return cleanWon(event.taxWon);
  }
  return calcKrStockTax(event.amountWon, event.assetKind === 'etf' ? 'ETF' : 'KOSPI');
}

/**
 * 종목별 FIFO(선입선출) 매수 로트 매칭을 수행해 라운드트립 매매 손익을 산출한다.
 * - 로컬 매수 로트가 없는 기보유 이월 매도는 `unmatched_carryover`로 분리하며 원가 0원 왜곡을 차단한다.
 * - 일부 수량만 매칭 가능한 매도는 매칭분(`partial`)과 미확인분(`unmatched_carryover`)으로 명확히 분리한다.
 */
export function computeTradeRoundTrips(
  events: readonly PerformanceTradeEvent[],
  options: ComputeTradeRoundTripsOptions = {},
): TradeRoundTripsResult {
  const queues = new Map<string, OpenBuyLot[]>();

  for (const seed of options.seedLots ?? []) {
    if (!Number.isFinite(seed.qty) || seed.qty <= 0 || !Number.isFinite(seed.avgPrice) || seed.avgPrice <= 0) {
      continue;
    }
    const qty = Math.floor(seed.qty);
    if (qty <= 0) continue;
    const lot: OpenBuyLot = {
      code: seed.code,
      name: seed.name || seed.code,
      assetKind: seed.assetKind ?? inferPerformanceAssetKind(seed.name),
      requestId: null,
      buyAt: seed.seededAt,
      buyDay: normalizeIsoDay(seed.seededDay),
      remainingQty: qty,
      remainingAmountWon: cleanWon(qty * seed.avgPrice),
      remainingFeeWon: 0,
      costSource: seed.costSource ?? 'actual',
      isSeed: true,
    };
    const list = queues.get(seed.code) ?? [];
    list.push(lot);
    queues.set(seed.code, list);
  }

  const validEvents = events
    .filter(
      (e) =>
        Number.isSafeInteger(e.qty) &&
        e.qty > 0 &&
        Number.isFinite(e.amountWon) &&
        e.amountWon > 0 &&
        /^\d{6}$/.test(e.code),
    )
    .map((e) => ({
      ...e,
      tradeDay: normalizeIsoDay(e.tradeDay),
      assetKind: e.assetKind ?? inferPerformanceAssetKind(e.name),
      costSource: e.costSource ?? 'estimated',
    }))
    .sort((a, b) => {
      const msDiff = parseSortableMs(a.executedAt, a.tradeDay) - parseSortableMs(b.executedAt, b.tradeDay);
      if (msDiff !== 0) return msDiff;
      const dayDiff = a.tradeDay.localeCompare(b.tradeDay);
      if (dayDiff !== 0) return dayDiff;
      if (a.side !== b.side) return a.side === 'buy' ? -1 : 1;
      return a.id.localeCompare(b.id);
    });

  const roundTrips: TradeRoundTrip[] = [];

  for (const event of validEvents) {
    const queue = queues.get(event.code) ?? [];
    if (!queues.has(event.code)) queues.set(event.code, queue);

    if (event.side === 'buy') {
      const buyFee = resolveEventFee(event);
      queue.push({
        code: event.code,
        name: event.name || event.code,
        assetKind: event.assetKind,
        requestId: event.requestId,
        buyAt: event.executedAt,
        buyDay: event.tradeDay,
        remainingQty: event.qty,
        remainingAmountWon: cleanWon(event.amountWon),
        remainingFeeWon: buyFee,
        costSource: event.costSource,
        isSeed: false,
      });
      continue;
    }

    // 매도 체결: FIFO 로트 소비
    const totalSellAmt = cleanWon(event.amountWon);
    const totalSellFee = resolveEventFee(event);
    const totalSellTax = resolveSellTax(event);
    const sellAvgPrice = cleanFloat(totalSellAmt / event.qty);

    let needQty = event.qty;
    let matchedQty = 0;
    let matchedBuyAmountWon = 0;
    let matchedBuyFeeWon = 0;
    let firstBuyAt: string | null = null;
    let firstBuyDay: string | null = null;
    const buyRequestIdSet = new Set<string>();
    let allActualCost = event.costSource === 'actual';

    while (needQty > 0 && queue.length > 0) {
      const lot = queue[0];
      const takeQty = Math.min(needQty, lot.remainingQty);
      const takeAmt =
        takeQty === lot.remainingQty
          ? lot.remainingAmountWon
          : cleanWon((lot.remainingAmountWon * takeQty) / lot.remainingQty);
      const takeFee =
        takeQty === lot.remainingQty
          ? lot.remainingFeeWon
          : cleanWon((lot.remainingFeeWon * takeQty) / lot.remainingQty);

      if (firstBuyAt === null) {
        firstBuyAt = lot.buyAt;
        firstBuyDay = lot.buyDay;
      }
      if (lot.requestId) buyRequestIdSet.add(lot.requestId);
      if (lot.costSource !== 'actual') allActualCost = false;

      matchedQty += takeQty;
      matchedBuyAmountWon += takeAmt;
      matchedBuyFeeWon += takeFee;

      lot.remainingQty -= takeQty;
      lot.remainingAmountWon = Math.max(0, lot.remainingAmountWon - takeAmt);
      lot.remainingFeeWon = Math.max(0, lot.remainingFeeWon - takeFee);
      needQty -= takeQty;

      if (lot.remainingQty <= 0) {
        queue.shift();
      }
    }

    const unmatchedQty = event.qty - matchedQty;
    const costSource: PerformanceCostSource = allActualCost ? 'actual' : 'estimated';

    if (matchedQty > 0) {
      const isPartial = unmatchedQty > 0;
      const matchedSellAmt = isPartial
        ? cleanWon((totalSellAmt * matchedQty) / event.qty)
        : totalSellAmt;
      const matchedSellFee = isPartial
        ? cleanWon((totalSellFee * matchedQty) / event.qty)
        : totalSellFee;
      const matchedSellTax = isPartial
        ? cleanWon((totalSellTax * matchedQty) / event.qty)
        : totalSellTax;

      const grossPnlWon = cleanWon(matchedSellAmt - matchedBuyAmountWon);
      const estimatedFeeWon = cleanWon(matchedBuyFeeWon + matchedSellFee);
      const estimatedTaxWon = cleanWon(matchedSellTax);
      const netPnlWon = cleanWon(grossPnlWon - estimatedFeeWon - estimatedTaxWon);
      const netReturnPct =
        matchedBuyAmountWon > 0 ? cleanFloat((netPnlWon / matchedBuyAmountWon) * 100) : null;

      roundTrips.push({
        id: isPartial ? `${event.id}:matched` : event.id,
        code: event.code,
        name: event.name || event.code,
        assetKind: event.assetKind,
        buyAt: firstBuyAt,
        sellAt: event.executedAt,
        buyDay: firstBuyDay,
        sellDay: event.tradeDay,
        holdingDays: firstBuyDay ? diffCalendarDays(firstBuyDay, event.tradeDay) : null,
        qty: matchedQty,
        buyAvgPrice: cleanFloat(matchedBuyAmountWon / matchedQty),
        sellAvgPrice,
        buyAmount: matchedBuyAmountWon,
        sellAmount: matchedSellAmt,
        grossPnlWon,
        estimatedFeeWon,
        estimatedTaxWon,
        netPnlWon,
        netReturnPct,
        costSource,
        matchStatus: isPartial ? 'partial' : 'matched',
        buyRequestIds: [...buyRequestIdSet],
        sellRequestId: event.requestId,
        sellOrderId: event.id,
      });

      if (isPartial) {
        const carrySellAmt = Math.max(1, totalSellAmt - matchedSellAmt);
        const carrySellFee = Math.max(0, totalSellFee - matchedSellFee);
        const carrySellTax = Math.max(0, totalSellTax - matchedSellTax);
        roundTrips.push({
          id: `${event.id}:carryover`,
          code: event.code,
          name: event.name || event.code,
          assetKind: event.assetKind,
          buyAt: null,
          sellAt: event.executedAt,
          buyDay: null,
          sellDay: event.tradeDay,
          holdingDays: null,
          qty: unmatchedQty,
          buyAvgPrice: null,
          sellAvgPrice,
          buyAmount: null,
          sellAmount: carrySellAmt,
          grossPnlWon: null,
          estimatedFeeWon: carrySellFee,
          estimatedTaxWon: carrySellTax,
          netPnlWon: null,
          netReturnPct: null,
          costSource: event.costSource,
          matchStatus: 'unmatched_carryover',
          buyRequestIds: [],
          sellRequestId: event.requestId,
          sellOrderId: event.id,
        });
      }
    } else {
      // 전량 로컬 매수 기록 없음(기보유 이월 매도): 원가 0원 왜곡 차단
      roundTrips.push({
        id: `${event.id}:carryover`,
        code: event.code,
        name: event.name || event.code,
        assetKind: event.assetKind,
        buyAt: null,
        sellAt: event.executedAt,
        buyDay: null,
        sellDay: event.tradeDay,
        holdingDays: null,
        qty: event.qty,
        buyAvgPrice: null,
        sellAvgPrice,
        buyAmount: null,
        sellAmount: totalSellAmt,
        grossPnlWon: null,
        estimatedFeeWon: totalSellFee,
        estimatedTaxWon: totalSellTax,
        netPnlWon: null,
        netReturnPct: null,
        costSource: event.costSource,
        matchStatus: 'unmatched_carryover',
        buyRequestIds: [],
        sellRequestId: event.requestId,
        sellOrderId: event.id,
      });
    }
  }

  const openLots: OpenBuyLot[] = [];
  for (const list of queues.values()) {
    for (const lot of list) {
      if (lot.remainingQty > 0) openLots.push(lot);
    }
  }

  return { roundTrips, openLots };
}

/**
 * 일별 마감 스냅샷과 당일 장중 포인트를 결합해 기간 필터별 누적 수익률·TWR·최대 낙폭(MDD) 시계열을 계산한다.
 */
export function computeDailyPerformanceSeries(
  dailyCloses: readonly DailyCloseInput[],
  intradayPoint: IntradayEquityPointInput | null,
  range: PerformanceRange = 'all',
): DailyPerformanceSeriesResult {
  type CombinedDailyRow = Omit<DailyCloseInput, 'completeness'> & {
    completeness: DailyPointCompleteness;
  };
  const byDay = new Map<string, CombinedDailyRow>();

  for (const row of dailyCloses) {
    const day = normalizeIsoDay(row.day, '');
    if (!day) continue;
    byDay.set(day, {
      ...row,
      day,
      completeness: row.completeness,
    });
  }

  const sortedCloses = [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day));
  const combined: CombinedDailyRow[] = [...sortedCloses];

  if (
    intradayPoint &&
    intradayPoint.closingEquity !== null &&
    Number.isFinite(intradayPoint.closingEquity) &&
    intradayPoint.closingEquity > 0
  ) {
    const intradayDay = normalizeIsoDay(intradayPoint.day, '');
    const lastCloseDay = sortedCloses.length > 0 ? sortedCloses[sortedCloses.length - 1].day : null;
    if (intradayDay && (lastCloseDay === null || intradayDay > lastCloseDay)) {
      combined.push({
        day: intradayDay,
        completeness: 'intraday',
        baselineEquity: intradayPoint.baselineEquity,
        closingEquity: intradayPoint.closingEquity,
        pnlAmount:
          intradayPoint.baselineEquity !== null && Number.isFinite(intradayPoint.baselineEquity)
            ? cleanWon(intradayPoint.closingEquity - intradayPoint.baselineEquity)
            : null,
        pnlPct:
          intradayPoint.baselineEquity !== null &&
          Number.isFinite(intradayPoint.baselineEquity) &&
          intradayPoint.baselineEquity > 0
            ? cleanFloat(
                ((intradayPoint.closingEquity - intradayPoint.baselineEquity) /
                  intradayPoint.baselineEquity) *
                  100,
              )
            : null,
        ordersCount: intradayPoint.ordersCount ?? 0,
        filledBuyCount: intradayPoint.filledBuyCount ?? 0,
        filledSellCount: intradayPoint.filledSellCount ?? 0,
      });
    }
  }

  let filtered = combined;
  if (range === '5d') {
    filtered = combined.slice(-5);
  } else if (range === '20d') {
    filtered = combined.slice(-20);
  } else if (range === 'mtd' && combined.length > 0) {
    const latestMonth = combined[combined.length - 1].day.slice(0, 7);
    filtered = combined.filter((p) => p.day.slice(0, 7) === latestMonth);
  }

  let anchorEquity: number | null = null;
  let anchorDay: string | null = null;
  for (const p of filtered) {
    if (p.baselineEquity !== null && Number.isFinite(p.baselineEquity) && p.baselineEquity > 0) {
      anchorEquity = p.baselineEquity;
      anchorDay = p.day;
      break;
    }
    if (p.closingEquity !== null && Number.isFinite(p.closingEquity) && p.closingEquity > 0) {
      anchorEquity = p.closingEquity;
      anchorDay = p.day;
      break;
    }
  }

  let prevClosingEquity: number | null = anchorEquity;
  let twrFactor = 1;
  let hasTwr = false;
  let peakEquity: number | null = anchorEquity;
  let maxDrawdownPct: number | null = null;
  let maxDrawdownDay: string | null = null;
  let positiveDays = 0;
  let negativeDays = 0;
  let flatDays = 0;
  let partialDays = 0;

  const points: DailyEquityPoint[] = [];

  for (const row of filtered) {
    const baseline =
      row.baselineEquity !== null && Number.isFinite(row.baselineEquity) && row.baselineEquity >= 0
        ? row.baselineEquity
        : null;
    const closing =
      row.closingEquity !== null && Number.isFinite(row.closingEquity) && row.closingEquity >= 0
        ? row.closingEquity
        : null;

    const effectiveBase =
      baseline !== null && baseline > 0
        ? baseline
        : prevClosingEquity !== null && prevClosingEquity > 0
          ? prevClosingEquity
          : null;

    const dailyPnlWon =
      row.pnlAmount !== null && Number.isFinite(row.pnlAmount)
        ? cleanWon(row.pnlAmount)
        : effectiveBase !== null && closing !== null
          ? cleanWon(closing - effectiveBase)
          : null;

    const dailyReturnPct =
      row.pnlPct !== null && Number.isFinite(row.pnlPct)
        ? cleanFloat(row.pnlPct)
        : dailyPnlWon !== null && effectiveBase !== null && effectiveBase > 0
          ? cleanFloat((dailyPnlWon / effectiveBase) * 100)
          : null;

    if (dailyReturnPct !== null && Number.isFinite(dailyReturnPct)) {
      twrFactor *= 1 + dailyReturnPct / 100;
      hasTwr = true;
    }

    if (dailyPnlWon !== null) {
      if (dailyPnlWon > 0) positiveDays += 1;
      else if (dailyPnlWon < 0) negativeDays += 1;
      else flatDays += 1;
    } else if (dailyReturnPct !== null) {
      if (dailyReturnPct > 0) positiveDays += 1;
      else if (dailyReturnPct < 0) negativeDays += 1;
      else flatDays += 1;
    }

    if (row.completeness === 'partial') {
      partialDays += 1;
    }

    const cumulativePnlWon =
      anchorEquity !== null && closing !== null ? cleanWon(closing - anchorEquity) : null;
    const cumulativeReturnPct =
      anchorEquity !== null && anchorEquity > 0 && closing !== null
        ? cleanFloat(((closing - anchorEquity) / anchorEquity) * 100)
        : null;
    const twrReturnPct = hasTwr ? cleanFloat((twrFactor - 1) * 100) : null;

    let drawdownPct: number | null = null;
    if (closing !== null && closing > 0) {
      if (peakEquity === null || closing > peakEquity) {
        peakEquity = closing;
      }
      if (peakEquity > 0) {
        const rawDd = ((closing - peakEquity) / peakEquity) * 100;
        drawdownPct = cleanFloat(Math.min(0, rawDd));
        if (maxDrawdownPct === null || drawdownPct < maxDrawdownPct) {
          maxDrawdownPct = drawdownPct;
          maxDrawdownDay = row.day;
        }
      }
    }

    points.push({
      day: row.day,
      completeness: row.completeness,
      baselineEquity: baseline,
      closingEquity: closing,
      dailyPnlWon,
      dailyReturnPct,
      cumulativePnlWon,
      cumulativeReturnPct,
      twrReturnPct,
      drawdownPct,
      ordersCount: Math.max(0, Math.floor(row.ordersCount)),
      filledBuyCount: Math.max(0, Math.floor(row.filledBuyCount)),
      filledSellCount: Math.max(0, Math.floor(row.filledSellCount)),
    });

    if (closing !== null && closing > 0) {
      prevClosingEquity = closing;
    }
  }

  const latestWithClosing = [...points].reverse().find((p) => p.closingEquity !== null) ?? null;
  const latestPoint = points.length > 0 ? points[points.length - 1] : null;

  return {
    points,
    baselineEquity: anchorEquity,
    baselineDay: anchorDay,
    currentEquity: latestWithClosing?.closingEquity ?? null,
    totalPnlWon: latestWithClosing?.cumulativePnlWon ?? null,
    totalReturnPct: latestWithClosing?.cumulativeReturnPct ?? null,
    twrReturnPct: latestPoint?.twrReturnPct ?? null,
    dailyPnlWon: latestPoint?.dailyPnlWon ?? null,
    dailyReturnPct: latestPoint?.dailyReturnPct ?? null,
    maxDrawdownPct,
    maxDrawdownDay,
    observedDays: points.length,
    positiveDays,
    negativeDays,
    flatDays,
    partialDays,
  };
}

/**
 * 일별 수익 시계열, FIFO 매매 라운드트립, 현재 보유 평가손익을 통합해 계좌 성과 요약을 생성한다.
 * - `unmatched_carryover` 매도는 실현손익 합계 및 승률 분모에서 엄격히 제외한다.
 */
export function summarizePerformance(input: SummarizePerformanceInput): PerformanceSummary {
  const { mode, series, roundTrips } = input;
  const matched = roundTrips.filter(
    (t) => t.matchStatus === 'matched' || t.matchStatus === 'partial',
  );
  const unmatched = roundTrips.filter((t) => t.matchStatus === 'unmatched_carryover');

  let matchedRealizedGrossPnlWon = 0;
  let matchedRealizedNetPnlWon = 0;
  let estimatedTotalCostWon = 0;
  let winCount = 0;
  let lossCount = 0;
  let flatCount = 0;
  let totalWinWon = 0;
  let totalLossAbsWon = 0;

  for (const trade of matched) {
    const gross = trade.grossPnlWon ?? 0;
    const net = trade.netPnlWon ?? 0;
    matchedRealizedGrossPnlWon += gross;
    matchedRealizedNetPnlWon += net;
    estimatedTotalCostWon += trade.estimatedFeeWon + trade.estimatedTaxWon;
    if (net > 0) {
      winCount += 1;
      totalWinWon += net;
    } else if (net < 0) {
      lossCount += 1;
      totalLossAbsWon += Math.abs(net);
    } else {
      flatCount += 1;
    }
  }

  matchedRealizedGrossPnlWon = cleanWon(matchedRealizedGrossPnlWon);
  matchedRealizedNetPnlWon = cleanWon(matchedRealizedNetPnlWon);
  estimatedTotalCostWon = cleanWon(estimatedTotalCostWon);

  const closedTradesCount = matched.length;
  const winRatePct =
    closedTradesCount > 0 ? cleanFloat((winCount / closedTradesCount) * 100) : null;
  const profitFactor =
    totalLossAbsWon > 0 ? cleanFloat(totalWinWon / totalLossAbsWon) : null;
  const avgWinWon = winCount > 0 ? cleanWon(totalWinWon / winCount) : null;
  const avgLossWon = lossCount > 0 ? cleanWon(-totalLossAbsWon / lossCount) : null;

  let unmatchedSellQty = 0;
  let unmatchedSellAmountWon = 0;
  for (const trade of unmatched) {
    unmatchedSellQty += trade.qty;
    unmatchedSellAmountWon += trade.sellAmount;
  }

  const unrealizedPnlWon =
    input.unrealizedPnlWon !== undefined && input.unrealizedPnlWon !== null && Number.isFinite(input.unrealizedPnlWon)
      ? cleanWon(input.unrealizedPnlWon)
      : null;
  const unrealizedReturnPct =
    input.unrealizedReturnPct !== undefined &&
    input.unrealizedReturnPct !== null &&
    Number.isFinite(input.unrealizedReturnPct)
      ? cleanFloat(input.unrealizedReturnPct)
      : null;
  const combinedPnlWon =
    unrealizedPnlWon !== null ? cleanWon(matchedRealizedNetPnlWon + unrealizedPnlWon) : null;

  const baselineOrigin: PerformanceBaselineOrigin =
    input.baselineOrigin ??
    (mode === 'demo'
      ? series.baselineEquity !== null
        ? 'demo_starting_equity'
        : 'unobserved'
      : series.points.some((p) => p.completeness !== 'intraday')
        ? 'autopilot_daily_close'
        : series.baselineEquity !== null
          ? 'intraday_latch'
          : 'unobserved');

  const notices: string[] = [];
  if (mode === 'kis') {
    notices.push(
      'KIS 누적 수익률은 최초 관측 기준자산 대비 단순 누적 수익률과 일별 수익률 복리 체이닝(TWR)을 함께 표시하며, 입출금 조정은 반영되지 않습니다(관측 시작일 기준 · 입출금 미조정).',
    );
  } else {
    notices.push(
      '로컬 DEMO 성과는 합성 시세·모의 체결 기록 기준이며, 입출금 조정은 반영되지 않습니다.',
    );
  }

  if (unmatched.length > 0) {
    notices.push(
      `로컬 매수 기록이 없는 이월 기보유 매도 ${unmatched.length}건(${unmatchedSellQty.toLocaleString('ko-KR')}주 · ${cleanWon(unmatchedSellAmountWon).toLocaleString('ko-KR')}원)은 원가 미확인으로 분리했으며, 실현손익 합계 및 승률 분모에서 제외했습니다.`,
    );
  }

  if (series.partialDays > 0) {
    notices.push(
      `부분 마감(${series.partialDays}거래일) 스냅샷이 포함되어 있으며, 해당 일자의 마감 자산은 불완전할 수 있습니다.`,
    );
  }

  for (const extra of input.extraNotices ?? []) {
    if (extra && !notices.includes(extra)) {
      notices.push(extra);
    }
  }

  return {
    baselineEquity: series.baselineEquity,
    baselineDay: series.baselineDay,
    baselineOrigin,
    currentEquity: series.currentEquity,
    totalPnlWon: series.totalPnlWon,
    totalReturnPct: series.totalReturnPct,
    twrReturnPct: series.twrReturnPct,
    dailyPnlWon: series.dailyPnlWon,
    dailyReturnPct: series.dailyReturnPct,
    maxDrawdownPct: series.maxDrawdownPct,
    maxDrawdownDay: series.maxDrawdownDay,
    observedDays: series.observedDays,
    positiveDays: series.positiveDays,
    negativeDays: series.negativeDays,
    flatDays: series.flatDays,
    partialDays: series.partialDays,
    matchedRealizedGrossPnlWon,
    matchedRealizedNetPnlWon,
    estimatedTotalCostWon,
    unrealizedPnlWon,
    unrealizedReturnPct,
    combinedPnlWon,
    closedTradesCount,
    winCount,
    lossCount,
    flatCount,
    winRatePct,
    profitFactor,
    avgWinWon,
    avgLossWon,
    unmatchedSellCount: unmatched.length,
    unmatchedSellQty,
    unmatchedSellAmountWon: cleanWon(unmatchedSellAmountWon),
    isCashFlowAdjusted: false,
    notices,
  };
}

/**
 * FIFO 라운드트립 1건을 JSON 내보내기 허용 필드 화이트리스트로 직렬화한다.
 * 내부 식별자(`id`, `buyRequestIds`, `sellRequestId`, `sellOrderId`, `brokerId`, `organization`, `exec:`, `paper:` 등)를 원천 제외한다.
 */
export function serializeSafeTradeRoundTrip(rt: TradeRoundTrip) {
  return {
    code: rt.code,
    name: rt.name,
    assetKind: rt.assetKind,
    buyAt: rt.buyAt,
    sellAt: rt.sellAt,
    buyDay: rt.buyDay,
    sellDay: rt.sellDay,
    holdingDays: rt.holdingDays,
    qty: rt.qty,
    buyAvgPrice: rt.buyAvgPrice,
    sellAvgPrice: rt.sellAvgPrice,
    buyAmount: rt.buyAmount,
    sellAmount: rt.sellAmount,
    grossPnlWon: rt.grossPnlWon,
    estimatedFeeWon: rt.estimatedFeeWon,
    estimatedTaxWon: rt.estimatedTaxWon,
    netPnlWon: rt.netPnlWon,
    netReturnPct: rt.netReturnPct,
    costSource: rt.costSource,
    matchStatus: rt.matchStatus,
  };
}

/** `/portfolio?tab=trades` JSON 내보내기용 안전 화이트리스트 페이로드를 구성한다. */
export function buildSafeTradeRoundTripsExportPayload(
  mode: PerformanceMode,
  summary: PerformanceSummary,
  visibleRows: readonly TradeRoundTrip[],
) {
  return {
    mode,
    exportedCount: visibleRows.length,
    summary: {
      closedTradesCount: summary.closedTradesCount,
      winCount: summary.winCount,
      lossCount: summary.lossCount,
      flatCount: summary.flatCount,
      winRatePct: summary.winRatePct,
      profitFactor: summary.profitFactor,
      matchedRealizedGrossPnlWon: summary.matchedRealizedGrossPnlWon,
      matchedRealizedNetPnlWon: summary.matchedRealizedNetPnlWon,
      estimatedTotalCostWon: summary.estimatedTotalCostWon,
      unmatchedSellCount: summary.unmatchedSellCount,
      unmatchedSellQty: summary.unmatchedSellQty,
      unmatchedSellAmountWon: summary.unmatchedSellAmountWon,
      isCashFlowAdjusted: summary.isCashFlowAdjusted,
    },
    roundTrips: visibleRows.map(serializeSafeTradeRoundTrip),
  };
}
