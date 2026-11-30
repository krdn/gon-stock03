import {
  DEMO_FEE_BPS,
  DEMO_FEE_RATE,
  KR_STOCK_REF_TAX_RATE,
  calcDemoFee,
  calcKrStockTax,
} from '../../shared/contracts.ts';
import { isCalendarSnapshotFresh, isKrxTradingDay, krxSessionNotice } from '../../shared/krx-calendar.ts';
import type { KisIntradayBar, KisOrderbook, KisOrderbookLevel, KisQuote, Market } from '../../shared/model.ts';

export { DEMO_FEE_BPS, DEMO_FEE_RATE, KR_STOCK_REF_TAX_RATE, calcDemoFee, calcKrStockTax };

/** 한국 표준시(UTC+9) 밀리초 오프셋. */
export const KST_OFFSET_MS = 9 * 60 * 60 * 1000;

/** 4자리 연도(`9999-12-31 23:59:59.999 KST`) 불변식을 보장하는 `serverNow` 상한 epoch ms. */
export const MAX_VALID_SERVER_NOW_MS = Date.UTC(9999, 11, 31, 23, 59, 59, 999) - KST_OFFSET_MS;

/** DEMO 수량 비중(%) 빠른 선택 옵션. */
export const DEMO_QTY_RATIOS = [10, 25, 50, 100] as const;

/** 주문 전 오입력 경고 항목. */
export interface TradeOrderGuard {
  id:
    | 'adverse-price-extreme'
    | 'adverse-price-warn'
    | 'passive-price-gap'
    | 'high-amount'
    | 'full-liquidation'
    | 'high-exposure';
  severity: 'high' | 'medium';
  title: string;
  detail: string;
  requiresAck: boolean;
}

/** 주문 전 오입력·리스크 가드 평가 결과. */
export interface DemoOrderGuardResult {
  priceDiffPct: number | null;
  warnings: TradeOrderGuard[];
  requiresExplicitAck: boolean;
}

/** KRX 장 상태 분류 결과. */
export interface KrxMarketSession {
  phase: 'regular' | 'pre' | 'after' | 'holiday' | 'unknown';
  label: string;
  detail: string;
  sessionHours: string | null;
  isRegular: boolean;
}

/** KIS 호가 단위 기반 지정가 참고 단계. */
export interface KisTickLevel {
  offset: number;
  label: string;
  price: number;
  isCurrent: boolean;
}

/** KIS 호가 단위 참고 및 주문가능 수량 요약. */
export interface KisTickPriceGuide {
  levels: KisTickLevel[];
  maxBuyableQty: number | null;
  estimatedOrderLimitQty: number | null;
}

/**
 * `useWorkbench().serverNow`에서 유효한 양수 유한 epoch ms만 추출한다.
 * 기기 시계 폴백 없이 무효·음수·상한 초과 값을 차단한다.
 */
export function getValidServerNow(serverNow: unknown): number | null {
  return (
    typeof serverNow === 'number'
    && Number.isFinite(serverNow)
    && serverNow > 0
    && serverNow <= MAX_VALID_SERVER_NOW_MS
  )
    ? serverNow
    : null;
}

/** 손익/차이 금액을 `-0원` 없이 부호·색상과 함께 포맷한다. */
export function formatSignedWon(value: number, invalidFallback = '—'): { text: string; tone: '' | 'up' | 'down' } {
  if (!Number.isFinite(value)) return { text: invalidFallback, tone: '' };
  const rounded = Math.round(value);
  if (rounded > 0) return { text: `+${rounded.toLocaleString('ko-KR')}원`, tone: 'up' };
  if (rounded < 0) return { text: `${rounded.toLocaleString('ko-KR')}원`, tone: 'down' };
  return { text: '0원', tone: '' };
}

/** 비율(%)을 `-0.00%` 없이 부호·색상과 함께 포맷한다. */
export function formatSignedPct(value: number): { text: string; tone: '' | 'up' | 'down' } {
  if (!Number.isFinite(value)) return { text: '—', tone: '' };
  const rounded = Math.round(value * 100) / 100;
  if (rounded > 0) return { text: `+${rounded.toFixed(2)}%`, tone: 'up' };
  if (rounded < 0) return { text: `${rounded.toFixed(2)}%`, tone: 'down' };
  return { text: '0.00%', tone: '' };
}

/** `HHMMSS` 6자리 시각 문자열을 `HH:MM:SS` 형식으로 변환한다. */
export function formatKstHhmmss(hhmmss: string | null | undefined): string {
  if (!hhmmss || !/^\d{6}$/.test(hhmmss)) return '—';
  return `${hhmmss.slice(0, 2)}:${hhmmss.slice(2, 4)}:${hhmmss.slice(4, 6)}`;
}

/** KIS 10단계 호가·잔량 표시용 요약 구조. */
export interface KisOrderbookSummary {
  hasDepth: boolean;
  asksDesc: KisOrderbookLevel[];
  bidsAsc: KisOrderbookLevel[];
  maxQty: number;
  spread: number | null;
  askRatioPct: number | null;
  bidRatioPct: number | null;
}

/**
 * KIS 10단계 호가 응답을 화면 래더 표시용 정렬·잔량 비율·스프레드로 요약한다.
 * 빈 호가는 절대 합성하지 않고 `hasDepth: false`로 구분한다.
 */
export function summarizeKisOrderbook(orderbook: KisOrderbook): KisOrderbookSummary {
  const asksDesc = [...orderbook.asks].sort((a, b) => b.level - a.level);
  const bidsAsc = [...orderbook.bids].sort((a, b) => a.level - b.level);
  const hasDepth = asksDesc.length > 0 || bidsAsc.length > 0;
  let maxQty = 0;
  for (const row of asksDesc) if (row.qty > maxQty) maxQty = row.qty;
  for (const row of bidsAsc) if (row.qty > maxQty) maxQty = row.qty;
  const bestAsk = asksDesc.at(-1);
  const bestBid = bidsAsc[0];
  const spread = bestAsk && bestBid ? bestAsk.price - bestBid.price : null;
  const total = orderbook.totalAskQty + orderbook.totalBidQty;
  const askRatioPct = total > 0 ? Math.round((orderbook.totalAskQty / total) * 1000) / 10 : null;
  const bidRatioPct = total > 0 && askRatioPct !== null ? Math.round((100 - askRatioPct) * 10) / 10 : null;
  return {
    hasDepth,
    asksDesc,
    bidsAsc,
    maxQty: Math.max(1, maxQty),
    spread,
    askRatioPct,
    bidRatioPct,
  };
}

/** KIS 당일 분봉 구간 요약 구조. */
export interface KisIntradaySummary {
  open: number;
  high: number;
  low: number;
  close: number;
  totalVolume: number;
  changeDiff: { text: string; tone: '' | 'up' | 'down' };
  changePct: { text: string; tone: '' | 'up' | 'down' };
  firstTime: string;
  lastTime: string;
}

/**
 * KIS 당일 체결 분봉 배열에서 시가·고가·저가·종가·누적 체결량·구간 등락을 산출한다.
 */
export function summarizeKisIntraday(bars: readonly KisIntradayBar[]): KisIntradaySummary | null {
  if (bars.length === 0) return null;
  const first = bars[0];
  const last = bars[bars.length - 1];
  let high = first.high;
  let low = first.low;
  let totalVolume = 0;
  for (const bar of bars) {
    if (bar.high > high) high = bar.high;
    if (bar.low < low) low = bar.low;
    totalVolume += bar.volume;
  }
  const changeDiff = formatSignedWon(last.close - first.open);
  const changePct = first.open > 0
    ? formatSignedPct(((last.close - first.open) / first.open) * 100)
    : { text: '0.00%', tone: '' as const };
  return {
    open: first.open,
    high,
    low,
    close: last.close,
    totalVolume,
    changeDiff,
    changePct,
    firstTime: formatKstHhmmss(first.time),
    lastTime: formatKstHhmmss(last.time),
  };
}

/**
 * 주어진 예산과 단가로 예상 수수료(0.015% 올림)를 포함해 매수 가능한 최대 정수 수량을 O(1)로 계산한다.
 * 폐형식 초기 추정치에서 실제 `calcDemoFee` 기준 상·하 경계 보정만 수행한다.
 */
export function calcMaxBuyableQtyWithFee(budget: number, price: number, maxCap?: number): number {
  if (!Number.isFinite(budget) || budget <= 0 || !Number.isFinite(price) || price <= 0) return 0;
  const cap = maxCap !== undefined && Number.isFinite(maxCap) && maxCap >= 0
    ? Math.floor(maxCap)
    : Number.POSITIVE_INFINITY;
  if (cap <= 0) return 0;

  const fits = (qty: number): boolean => {
    if (qty <= 0) return true;
    const amount = qty * price;
    return amount + calcDemoFee(amount) <= budget;
  };

  let qty = Math.min(cap, Math.floor(budget / (price * (1 + DEMO_FEE_RATE))));
  while (qty < cap && fits(qty + 1)) {
    qty += 1;
  }
  while (qty > 0 && !fits(qty)) {
    qty -= 1;
  }
  return Math.max(0, qty);
}

/** 최대 주문 가능 수량과 비중(%)으로 정수 수량을 계산한다. */
export function calcRatioQty(maxOrderableQty: number, pct: number): number {
  if (!Number.isSafeInteger(maxOrderableQty) || maxOrderableQty < 1) return 0;
  if (!Number.isFinite(pct) || pct <= 0) return 0;
  if (pct >= 100) return maxOrderableQty;
  return Math.floor((maxOrderableQty * pct) / 100);
}

/**
 * DEMO 주문 예상 체결 금액·수수료·국내주식 매도 증권거래세(2026년 0.20%, ETF 면제)·정산 금액·예상 실현손익을 계산한다.
 */
export function calcDemoSettlement(input: {
  side: 'buy' | 'sell';
  qty: number;
  price: number;
  market: Market;
  averageCost?: number;
}): {
  orderAmount: number;
  estimatedFee: number;
  estimatedTax: number;
  netAmount: number;
  referenceKrTax: number;
  expectedRealizedPnl: number | null;
} {
  const orderAmount = input.qty * input.price;
  const estimatedFee = calcDemoFee(orderAmount);
  const estimatedTax = input.side === 'sell'
    ? calcKrStockTax(orderAmount, input.market)
    : 0;
  const netAmount = input.side === 'buy'
    ? orderAmount + estimatedFee
    : Math.max(0, orderAmount - estimatedFee - estimatedTax);
  const expectedRealizedPnl = input.side === 'sell'
    && input.averageCost !== undefined
    && Number.isFinite(input.averageCost)
    && input.averageCost >= 0
    ? (input.price - input.averageCost) * input.qty - estimatedFee - estimatedTax
    : null;
  return {
    orderAmount,
    estimatedFee,
    estimatedTax,
    netAmount,
    referenceKrTax: estimatedTax,
    expectedRealizedPnl,
  };
}

/** DEMO 주문 접수 전 가격 괴리·고액·전량 청산·집중 투자 위험을 판정한다. */
export function evaluateDemoOrderGuards(input: {
  side: 'buy' | 'sell';
  qty: number;
  price: number;
  currentPrice: number;
  holding: number;
  sellable: number;
  maxOrder: number;
  maxPosition: number;
  projectedExposure: number;
}): DemoOrderGuardResult {
  const {
    side,
    qty,
    price,
    currentPrice,
    holding,
    sellable,
    maxOrder,
    maxPosition,
    projectedExposure,
  } = input;

  if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(qty) || qty <= 0) {
    return { priceDiffPct: null, warnings: [], requiresExplicitAck: false };
  }

  const warnings: TradeOrderGuard[] = [];
  const priceDiffPct = currentPrice > 0
    ? Math.round((((price - currentPrice) / currentPrice) * 100) * 100) / 100
    : null;

  if (priceDiffPct !== null) {
    if (side === 'buy' && priceDiffPct > 10) {
      warnings.push({
        id: 'adverse-price-extreme',
        severity: 'high',
        title: `현재가 대비 +${priceDiffPct.toFixed(2)}% 높은 매수 지정가`,
        detail: '현재가보다 10% 넘게 높게 입력했습니다. 큰 가격 괴리 오입력 가능성이 있으며, 조건 충족 시 다음 봉 시세 기준으로 체결됩니다.',
        requiresAck: true,
      });
    } else if (side === 'sell' && priceDiffPct < -10) {
      warnings.push({
        id: 'adverse-price-extreme',
        severity: 'high',
        title: `현재가 대비 ${priceDiffPct.toFixed(2)}% 낮은 매도 지정가`,
        detail: '현재가보다 10% 넘게 낮게 입력했습니다. 큰 가격 괴리 오입력 가능성이 있으며, 조건 충족 시 다음 봉 시세 기준으로 체결됩니다.',
        requiresAck: true,
      });
    } else if ((side === 'buy' && priceDiffPct >= 5) || (side === 'sell' && priceDiffPct <= -5)) {
      warnings.push({
        id: 'adverse-price-warn',
        severity: 'medium',
        title: `현재가 대비 ${priceDiffPct > 0 ? `+${priceDiffPct.toFixed(2)}%` : `${priceDiffPct.toFixed(2)}%`} 불리한 지정가`,
        detail: '현재가 대비 큰 가격 괴리 오입력 가능성이 있습니다. 가격을 다시 확인하세요(조건 충족 시 다음 봉 시세 기준 체결).',
        requiresAck: false,
      });
    } else if ((side === 'buy' && priceDiffPct <= -5) || (side === 'sell' && priceDiffPct >= 5)) {
      warnings.push({
        id: 'passive-price-gap',
        severity: 'medium',
        title: `현재가 대비 ${priceDiffPct > 0 ? `+${priceDiffPct.toFixed(2)}%` : `${priceDiffPct.toFixed(2)}%`} 괴리`,
        detail: '현재가와 차이가 커서 다음 데모 봉에서 바로 체결되지 않고 미체결 대기할 가능성이 높습니다.',
        requiresAck: false,
      });
    }
  }

  const orderAmount = qty * price;
  if (maxOrder > 0 && orderAmount <= maxOrder && orderAmount >= maxOrder * 0.8) {
    const ratio = Math.round((orderAmount / maxOrder) * 100);
    warnings.push({
      id: 'high-amount',
      severity: 'high',
      title: `1회 주문 한도의 ${ratio}% 고액 주문`,
      detail: `주문 금액이 1회 한도(${maxOrder.toLocaleString('ko-KR')}원)의 80% 이상입니다. 수량과 가격을 다시 확인하세요.`,
      requiresAck: true,
    });
  }

  if (side === 'sell' && holding > 0 && sellable > 0 && qty === holding) {
    warnings.push({
      id: 'full-liquidation',
      severity: 'medium',
      title: '보유 수량 전량 매도',
      detail: `보유 중인 ${holding.toLocaleString('ko-KR')}주를 전량 매도하는 주문입니다.`,
      requiresAck: false,
    });
  }

  if (side === 'buy' && maxPosition > 0 && projectedExposure <= maxPosition && projectedExposure >= maxPosition * 0.8) {
    const ratio = Math.round((projectedExposure / maxPosition) * 100);
    warnings.push({
      id: 'high-exposure',
      severity: 'medium',
      title: `종목별 투자 한도 ${ratio}% 도달`,
      detail: '체결 시 종목별 최대 투자금의 80% 이상을 사용하므로 추가 분할 매수 여력이 줄어듭니다.',
      requiresAck: false,
    });
  }

  return {
    priceDiffPct,
    warnings,
    requiresExplicitAck: warnings.some(w => w.requiresAck),
  };
}

/** `HH:MM` 시각 문자열을 분 단위 정수로 변환한다. */
function parseMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

/**
 * 서버 기준 시각(`serverNow`)과 공식 KRX 휴장일 스냅샷으로 현재 장 상태를 판별한다.
 * 기기 시계로 대체하지 않으며, 시각 미확인 시 `'unknown'`을 반환한다.
 */
export function evaluateKrxMarketSession(serverNow: unknown): KrxMarketSession {
  const validNow = getValidServerNow(serverNow);
  if (validNow === null) {
    return {
      phase: 'unknown',
      label: '장 상태 미확인',
      detail: '서버 기준 시각 확인 후 정규장·장외 여부를 표시합니다.',
      sessionHours: null,
      isRegular: false,
    };
  }

  const kstIso = new Date(validNow + KST_OFFSET_MS).toISOString();
  const year = Number(kstIso.slice(0, 4));
  const yyyymmdd = `${kstIso.slice(0, 4)}${kstIso.slice(5, 7)}${kstIso.slice(8, 10)}`;

  if (!isCalendarSnapshotFresh(year)) {
    return {
      phase: 'unknown',
      label: '거래일 달력 범위 밖',
      detail: `${year}년 KRX 휴장일 달력이 반영되지 않아 장 상태를 확정할 수 없습니다.`,
      sessionHours: null,
      isRegular: false,
    };
  }

  if (!isKrxTradingDay(yyyymmdd)) {
    return {
      phase: 'holiday',
      label: '휴장일 · 주말',
      detail: 'KRX 비거래일입니다. 직전 거래일 최종 시세가 표시되며 정규장 주문은 개장 후 접수됩니다.',
      sessionHours: null,
      isRegular: false,
    };
  }

  const notice = krxSessionNotice(yyyymmdd);
  const open = notice?.open ?? '09:00';
  const close = notice?.close ?? '15:30';
  const sessionHours = `${open}~${close} KST`;
  const currentMinutes = Number(kstIso.slice(11, 13)) * 60 + Number(kstIso.slice(14, 16));
  const openMinutes = parseMinutes(open);
  const closeMinutes = parseMinutes(close);

  if (currentMinutes < openMinutes) {
    return {
      phase: 'pre',
      label: '장전 · 개장 전',
      detail: `정규장(${sessionHours}) 개장 전입니다. 직전 거래일 기준 시세가 표시됩니다.`,
      sessionHours,
      isRegular: false,
    };
  }

  if (currentMinutes < closeMinutes) {
    return {
      phase: 'regular',
      label: '정규장 거래 중',
      detail: `KRX 정규장(${sessionHours}) 시간입니다. REST 시세가 주기적으로 갱신됩니다.`,
      sessionHours,
      isRegular: true,
    };
  }

  return {
    phase: 'after',
    label: '장후 · 장외',
    detail: `정규장(${sessionHours})이 종료되었습니다. 마지막 정규장 시세가 표시됩니다.`,
    sessionHours,
    isRegular: false,
  };
}

/**
 * 현행 KRX 일반 주식 가격대별 최소 호가 단위(원)를 반환한다.
 * (`<2,000: 1`, `<5,000: 5`, `<20,000: 10`, `<50,000: 50`, `<200,000: 100`, `<500,000: 500`, `>=500,000: 1,000`)
 */
export function krxStockTickSize(price: number): number {
  if (price < 2_000) return 1;
  if (price < 5_000) return 5;
  if (price < 20_000) return 10;
  if (price < 50_000) return 50;
  if (price < 200_000) return 100;
  if (price < 500_000) return 500;
  return 1_000;
}

/**
 * KRX 호가 구간 경계 규칙 또는 고정 호가 단위(ETF/ETN 등)로 1틱 상향·하향 이동한다.
 * 하향 시 `price <= 1`이면 더 내려가지 않고 `0`을 반환한다.
 */
export function stepKrxPrice(
  price: number,
  direction: 1 | -1,
  useKrxTable: boolean,
  fixedTickSize: number,
): number {
  if (!Number.isFinite(price) || price <= 0) return 0;
  if (!useKrxTable) {
    const next = price + direction * fixedTickSize;
    return next > 0 ? next : 0;
  }
  if (direction === 1) {
    return price + krxStockTickSize(price);
  }
  if (price <= 1) return 0;
  const next = price - krxStockTickSize(price - 1);
  return next > 0 ? next : 0;
}

/** KIS 호가 단위 가이드 산출 시 ETF/ETN 고정 호가 여부를 판별하기 위한 보조 종목 메타. */
export interface KisTickGuideInstrumentMeta {
  isEtfOrEtn?: boolean;
  market?: Market;
  sector?: string;
  name?: string;
}

/** 종목 메타(`isEtfOrEtn`, `market`, `sector`, `name`)로 ETF/ETN 고정 호가 대상 여부를 판별한다. */
export function isEtfOrEtnInstrument(meta?: KisTickGuideInstrumentMeta): boolean {
  if (!meta) return false;
  if (typeof meta.isEtfOrEtn === 'boolean') return meta.isEtfOrEtn;
  if (meta.market === 'ETF') return true;
  if (meta.sector && /(?:^|[^A-Z])(?:ETF|ETN)(?:$|[^A-Z])|상장지수/i.test(meta.sector)) return true;
  if (
    meta.name
    && (
      /(?:^|[^A-Z])(?:ETF|ETN)(?:$|[^A-Z])/i.test(meta.name)
      || /^(?:KODEX|TIGER|KBSTAR|ARIRANG|HANARO|KOSEF|KINDEX|TIMEFOLIO|ACE|RISE|SOL|PLUS|KIWOOM|KOACT)\s/i.test(meta.name.trim())
    )
  ) {
    return true;
  }
  return false;
}

/**
 * KIS 현재가와 호가 단위(`tickSize`)로 지정가 참고 호가(-2~+2호가)와
 * KIS 현금·예상 수수료(0.015%)·1회 주문 한도·KIS 수동 주문 상한(`manualMaxQty`) 기준 매수가능 참고 수량을 산출한다.
 * DEMO 현금/가격은 절대 입력으로 받지 않는다.
 */
export function buildKisTickPriceGuide(
  quote: Pick<KisQuote, 'price' | 'upper' | 'lower' | 'tickSize'> & { sector?: string },
  balanceCash: number | undefined,
  maxOrder: number,
  manualMaxQty?: number,
  instrumentMeta?: KisTickGuideInstrumentMeta,
): KisTickPriceGuide {
  const levels: KisTickLevel[] = [];
  const hasValidBand = quote.lower > 0 && quote.upper > quote.lower;

  if (quote.price > 0 && quote.tickSize > 0) {
    // ETF/ETN은 2,000~4,999원 등 일반주식 호가단위와 우연히 겹치는 구간에서도 quote.tickSize 고정 단위를 우선 적용한다.
    const isFixedTick = isEtfOrEtnInstrument({
      ...instrumentMeta,
      sector: instrumentMeta?.sector ?? quote.sector,
    });
    const useKrxTable = !isFixedTick && quote.tickSize === krxStockTickSize(quote.price);
    const minus1 = stepKrxPrice(quote.price, -1, useKrxTable, quote.tickSize);
    const minus2 = minus1 > 0 ? stepKrxPrice(minus1, -1, useKrxTable, quote.tickSize) : 0;
    const plus1 = stepKrxPrice(quote.price, 1, useKrxTable, quote.tickSize);
    const plus2 = plus1 > 0 ? stepKrxPrice(plus1, 1, useKrxTable, quote.tickSize) : 0;

    // 상·하한가 클램프 중복 시 현재가(0)와 가까운 호가(|offset| 작은 순)를 우선 보존한 뒤 최종 표시 순으로 정렬한다.
    const candidates: { offset: number; price: number }[] = [
      { offset: 0, price: quote.price },
      { offset: -1, price: minus1 },
      { offset: 1, price: plus1 },
      { offset: -2, price: minus2 },
      { offset: 2, price: plus2 },
    ];

    const seen = new Set<number>();
    for (const item of candidates) {
      if (item.price <= 0) continue;
      const bounded = hasValidBand
        ? Math.min(quote.upper, Math.max(quote.lower, item.price))
        : item.price;
      if (seen.has(bounded)) continue;
      seen.add(bounded);
      levels.push({
        offset: item.offset,
        label: item.offset === 0 ? '현재가' : item.offset > 0 ? `+${item.offset}호가` : `${item.offset}호가`,
        price: bounded,
        isCurrent: item.offset === 0,
      });
    }
    levels.sort((a, b) => a.price - b.price || a.offset - b.offset);
  }

  let maxBuyableQty: number | null = null;
  if (balanceCash !== undefined && Number.isFinite(balanceCash) && balanceCash >= 0 && quote.price > 0) {
    maxBuyableQty = calcMaxBuyableQtyWithFee(balanceCash, quote.price);
  }

  const byOrderLimit =
    maxBuyableQty !== null && maxOrder > 0 && quote.price > 0
      ? Math.floor(maxOrder / quote.price)
      : null;
  const byManualLimit =
    manualMaxQty !== undefined && Number.isSafeInteger(manualMaxQty) && manualMaxQty > 0
      ? manualMaxQty
      : Number.POSITIVE_INFINITY;

  const estimatedOrderLimitQty =
    maxBuyableQty !== null && byOrderLimit !== null
      ? Math.max(0, Math.min(maxBuyableQty, byOrderLimit, byManualLimit))
      : null;

  return { levels, maxBuyableQty, estimatedOrderLimitQty };
}

/** 계좌 총평가액 대비 특정 종목 평가액 비중(%)을 계산한다. */
export function calcPositionWeightPct(qty: number, price: number, totalEquity: number | undefined): number | null {
  if (!totalEquity || !Number.isFinite(totalEquity) || totalEquity <= 0) return null;
  if (!Number.isFinite(qty) || qty <= 0 || !Number.isFinite(price) || price <= 0) return null;
  return Math.round(((qty * price) / totalEquity) * 1000) / 10;
}

/** 도움말/힌트 간소화 설정 localStorage 키. */
export const TRADE_COMPACT_HELP_STORAGE_KEY = 'gon-trade-help-compact';

/** 트레이딩 화면 단축키 안내 목록. */
export const TRADE_SHORTCUTS: { keys: string; scope: string; description: string }[] = [
  { keys: '?', scope: '공통', description: '사용방법 도움말 패널 열기 · 닫기' },
  { keys: 'Esc', scope: '공통', description: '열린 도움말 패널 또는 인라인 툴팁 닫기' },
  { keys: 'R', scope: '실제 시세', description: 'KIS 현재가 · 일봉 즉시 다시 조회' },
  { keys: 'B / S', scope: 'DEMO 연습', description: '매수(B) · 매도(S) 주문 방향 빠른 전환' },
  { keys: '1 / 2 / 3 / 4', scope: '차트 공통', description: '차트 구간 전환 (실제 20·60·100일·당일 분봉 / DEMO 30·60·120봉)' },
];

/** 맥락형 오류 원인 및 해결 안내 구조. */
export interface ContextualErrorGuide {
  cause: string;
  solution: string;
  actionTo?: string;
  actionLabel?: string;
}

/** localStorage에서 도움말 간소화 설정을 안전하게 읽는다. */
export function readCompactHelpPreference(storage?: Pick<Storage, 'getItem'> | null): boolean {
  try {
    const target = storage ?? (typeof window !== 'undefined' ? window.localStorage : null);
    return target?.getItem(TRADE_COMPACT_HELP_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

/** localStorage에 도움말 간소화 설정을 안전하게 저장한다. */
export function writeCompactHelpPreference(compact: boolean, storage?: Pick<Storage, 'setItem'> | null): boolean {
  try {
    const target = storage ?? (typeof window !== 'undefined' ? window.localStorage : null);
    target?.setItem(TRADE_COMPACT_HELP_STORAGE_KEY, compact ? '1' : '0');
    return true;
  } catch {
    return false;
  }
}

/** DEMO 주문 검증 실패·차단·거부 메시지에 대한 원인 + 해결 방법을 반환한다. */
export function explainDemoValidation(message: string): ContextualErrorGuide | null {
  const text = message.trim();
  if (!text) return null;

  if (text.includes('정수로 입력')) {
    return {
      cause: '주문 가격(1~10,000,000원) 또는 수량(1~100,000주)이 허용 정수 범위를 벗어났습니다.',
      solution: '가격과 수량을 1 이상의 정수로 입력하거나 현재가 적용 · 수량 비중 버튼을 사용하세요.',
    };
  }
  if (text.includes('손실 한도')) {
    return {
      cause: '현재 DEMO 계좌의 당일 평가손실이 설정된 일일 손실 한도에 도달했습니다.',
      solution: '위험관리 화면에서 당일 손실 현황과 한도를 점검한 뒤 거래를 재개하세요.',
      actionTo: '/risk',
      actionLabel: '위험관리 열기',
    };
  }
  if (text.includes('1회 주문 한도')) {
    return {
      cause: '주문 금액(가격 × 수량)이 공통 1회 주문 한도를 초과했습니다.',
      solution: '최대 가능 버튼이나 수량 비중(25%/50%)으로 한도 이내 수량을 자동 맞추거나 위험관리에서 한도를 조정하세요.',
      actionTo: '/risk',
      actionLabel: '한도 설정 확인',
    };
  }
  if (text.includes('유효한 현재 합성 시세를 확인할 수 없어')) {
    return {
      cause: '선택 종목의 현재 DEMO 합성 시세가 유효하지 않아 시장가 즉시 체결 단가를 확정할 수 없습니다.',
      solution: '상단 다시 확인 버튼으로 최신 로컬 상태를 동기화하거나 다음 데모 봉 재생 후 다시 시도하세요.',
    };
  }
  if (text.includes('체결 후 현금이 부족합니다')) {
    return {
      cause: '시장가 즉시 체결 금액과 수수료(매도 시 거래세 포함)를 정산하면 계좌 현금이 부족해집니다.',
      solution: '최대 가능 버튼으로 수량을 줄이거나 미체결 매수 주문을 취소해 가용 현금을 확보한 뒤 다시 주문하세요.',
    };
  }
  if (text.includes('예약 제외 현금') || text.includes('현금이 부족')) {
    return {
      cause: '미체결 매수 예약액과 예상 수수료(0.015% 올림)를 합산하면 주문 가능 현금을 초과합니다.',
      solution: '최대 가능 버튼으로 수량을 줄이거나 우측 미체결 목록에서 대기 주문을 취소해 예약 현금을 확보하세요.',
    };
  }
  if (text.includes('종목별 최대 투자금')) {
    return {
      cause: '기존 보유 평가액 + 미체결 매수액 + 신규 주문 금액 합계가 종목별 최대 투자금을 초과합니다.',
      solution: '주문 수량을 줄이거나 위험관리 화면에서 종목별 최대 투자금 한도를 확인하세요.',
      actionTo: '/risk',
      actionLabel: '위험관리 열기',
    };
  }
  if (text.includes('매도 가능 수량') || text.includes('보유 수량이 부족')) {
    return {
      cause: '현재 보유 수량에서 이미 대기 중인 매도 미체결 수량을 뺀 잔여 수량보다 많이 입력했습니다.',
      solution: '보유 매도 전환 또는 최대 가능 버튼으로 수량을 맞추거나 기존 매도 미체결을 먼저 취소하세요.',
    };
  }
  if (text.includes('신규 주문 정지')) {
    return {
      cause: '공통 긴급정지(Halt)가 켜져 모든 DEMO·KIS 모의 신규 주문이 차단된 상태입니다.',
      solution: '위험관리 화면에서 미체결·불명 주문을 확인한 뒤 긴급정지를 해제하세요.',
      actionTo: '/risk',
      actionLabel: '긴급정지 관리',
    };
  }
  if (text.includes('최신 로컬 상태')) {
    return {
      cause: '로컬 서버 연결이 일시 중단되었거나 마지막 상태 스냅샷 신선도가 만료되었습니다.',
      solution: '상단 상태 배너의 다시 확인 버튼을 눌러 최신 상태를 동기화한 뒤 주문하세요.',
    };
  }
  if (text.includes('미확인 DEMO 요청')) {
    return {
      cause: '직전 주문 응답을 받지 못해 중복 체결을 막기 위해 새 주문이 일시 잠겼습니다.',
      solution: '상단 복구 패널에서 DEMO 주문 대조로 원장 접수 여부를 먼저 확인하세요.',
      actionTo: '/orders?view=demo',
      actionLabel: 'DEMO 원장 보기',
    };
  }
  if (text.includes('요청 보존 저장소')) {
    return {
      cause: '브라우저 sessionStorage 접근이 차단되었거나 저장된 요청 데이터가 손상되었습니다.',
      solution: 'DEMO 주문 원장에서 기존 주문을 대조하고 브라우저 저장소 설정을 복구한 뒤 새로고침하세요.',
      actionTo: '/orders?view=demo',
      actionLabel: 'DEMO 원장 대조',
    };
  }
  if (text.includes('진행 중인 요청')) {
    return {
      cause: '이전 요청 응답을 처리하고 있어 중복 전송을 방지하고 있습니다.',
      solution: '처리가 끝날 때까지 잠시 기다린 뒤 다시 시도하세요.',
    };
  }

  return {
    cause: '서버 검증 또는 일시적 통신 문제로 주문이 접수되지 않았습니다.',
    solution: '입력 가격·수량과 DEMO 주문 원장 상태를 확인한 뒤 다시 시도하세요.',
    actionTo: '/orders?view=demo',
    actionLabel: 'DEMO 원장 확인',
  };
}

/** DEMO 미체결 취소 실패 메시지에 대한 취소 전용 원인 + 해결 방법을 반환한다. */
export function explainDemoCancelError(message: string): ContextualErrorGuide | null {
  const text = message.trim();
  if (!text) return null;

  if (text.includes('미체결 주문만 취소') || text.includes('체결') || text.includes('취소할 수 없습니다')) {
    return {
      cause: '취소 요청 직전에 해당 주문이 이미 체결되었거나 취소 처리되었을 수 있습니다.',
      solution: 'DEMO 주문 원장과 보유 수량을 새로고침해 최신 체결·취소 상태를 확인하세요.',
      actionTo: '/orders?view=demo',
      actionLabel: 'DEMO 원장 확인',
    };
  }
  if (text.includes('최신 로컬 상태')) {
    return {
      cause: '로컬 서버 연결이 끊어졌거나 상태 스냅샷 신선도가 만료되어 취소 요청이 차단되었습니다.',
      solution: '상단 다시 확인 버튼으로 최신 상태를 동기화한 뒤 미체결 목록을 다시 확인하세요.',
    };
  }
  return {
    cause: '일시적 통신 오류 또는 주문 상태 변경으로 미체결 취소가 완료되지 않았습니다.',
    solution: 'DEMO 주문 원장에서 해당 주문의 최종 상태(체결·취소·대기)를 확인한 뒤 필요 시 다시 시도하세요.',
    actionTo: '/orders?view=demo',
    actionLabel: 'DEMO 원장 확인',
  };
}

/**
 * DEMO 미체결 주문 원자적 정정(`POST /api/orders/revise`) 실패 시 HTTP 상태·오류 코드·메시지별
 * 원인 + 해결 방법 안내를 반환한다.
 */
export function explainDemoReviseError(
  message: string,
  code?: string,
  status?: number,
): ContextualErrorGuide | null {
  const text = message.trim();
  if (!text && !code && status === undefined) return null;

  if (status === 404 || code === 'demo-order-not-found' || text.includes('찾지 못했습니다')) {
    return {
      cause: '정정하려는 미체결 주문을 로컬 원장에서 찾을 수 없습니다. 이미 삭제되었거나 세션이 초기화되었을 수 있습니다.',
      solution: 'DEMO 주문 원장을 새로고침해 최신 주문 목록을 확인한 뒤 필요하면 새 주문을 접수하세요.',
      actionTo: '/orders?view=demo',
      actionLabel: 'DEMO 원장 확인',
    };
  }
  if (code === 'demo-order-revision-conflict' || text.includes('이미 변경')) {
    return {
      cause: '다른 요청이나 직전 정정으로 해당 주문의 최신 버전이 이미 바뀌어 동시 정정 충돌(409)이 발생했습니다.',
      solution: '자동 새로고침된 최신 가격·수량을 확인한 뒤 정정 버튼을 다시 눌러 조건을 적용하세요.',
    };
  }
  if (status === 409 || code === 'demo-order-not-pending' || text.includes('미체결 지정가 주문만 정정')) {
    return {
      cause: '정정 직전에 해당 주문이 이미 체결되었거나 취소되어 더 이상 미체결 지정가 상태가 아닙니다.',
      solution: '보유 현황과 DEMO 주문 원장에서 최종 체결·취소 상태를 확인하세요.',
      actionTo: '/orders?view=demo',
      actionLabel: 'DEMO 원장 확인',
    };
  }
  if (text.includes('동일합니다')) {
    return {
      cause: '입력한 정정 가격과 수량이 기존 미체결 주문과 동일해 변경 사항이 없습니다.',
      solution: '가격 또는 수량 중 하나 이상을 기존 값과 다르게 입력한 뒤 정정 확인을 누르세요.',
    };
  }
  if (text.includes('신규 주문 정지')) {
    return {
      cause: '공통 긴급정지(Halt)가 켜져 있어 미체결 주문 정정이 차단되었습니다.',
      solution: '위험관리 화면에서 긴급정지 상태를 점검하고 해제한 뒤 정정하세요.',
      actionTo: '/risk',
      actionLabel: '긴급정지 관리',
    };
  }
  if (text.includes('손실 한도')) {
    return {
      cause: '현재 DEMO 평가손실이 일일 손실 한도에 도달해 미체결 주문 정정이 차단되었습니다.',
      solution: '위험관리 화면에서 일일 손실 현황과 한도를 확인한 뒤 진행하세요.',
      actionTo: '/risk',
      actionLabel: '위험관리 열기',
    };
  }
  if (text.includes('1회 주문 한도')) {
    return {
      cause: '정정 후 주문 금액(가격 × 수량)이 공통 1회 주문 한도를 초과합니다.',
      solution: '정정 가격이나 수량을 낮춰 1회 주문 한도 이내로 맞추거나 위험관리에서 한도를 확인하세요.',
      actionTo: '/risk',
      actionLabel: '한도 설정 확인',
    };
  }
  if (text.includes('현금이 부족') || text.includes('예약액')) {
    return {
      cause: '다른 미체결 매수 예약액과 정정 후 예상 수수료(0.015% 올림)를 합하면 가용 현금을 초과합니다.',
      solution: '정정 가격·수량을 낮추거나 다른 미체결 매수 주문을 취소해 예약 현금을 확보하세요.',
    };
  }
  if (text.includes('종목별 최대 투자금')) {
    return {
      cause: '정정 후 보유 평가액과 미체결 매수액 합계가 종목별 최대 투자금 한도를 초과합니다.',
      solution: '정정 수량을 줄이거나 위험관리 화면에서 종목별 최대 투자금 한도를 확인하세요.',
      actionTo: '/risk',
      actionLabel: '위험관리 열기',
    };
  }
  if (text.includes('보유 수량이 부족') || text.includes('매도 가능')) {
    return {
      cause: '정정 매도 수량이 다른 미체결 매도 예약분을 제외한 보유 수량을 초과합니다.',
      solution: '정정 수량을 매도 가능 수량 이하로 줄이거나 다른 미체결 매도 주문을 먼저 취소하세요.',
    };
  }
  if (text.includes('범위를 확인') || text.includes('입력값을 확인')) {
    return {
      cause: '정정 가격(1~10,000,000원) 또는 정정 수량(1~100,000주)이 허용 정수 범위를 벗어났습니다.',
      solution: '가격과 수량을 허용 범위의 정수로 입력한 뒤 정정 확인을 누르세요.',
    };
  }
  if (text.includes('최신 로컬 상태')) {
    return {
      cause: '로컬 서버 연결이 일시 중단되었거나 상태 스냅샷 신선도가 만료되어 정정이 차단되었습니다.',
      solution: '상단 다시 확인 버튼으로 최신 상태를 동기화한 뒤 다시 정정하세요.',
    };
  }
  return {
    cause: '서버 검증 실패 또는 일시적 통신 오류로 미체결 주문 정정이 완료되지 않았습니다.',
    solution: '최신 미체결 목록과 DEMO 주문 원장 상태를 확인한 뒤 조건을 조정해 다시 시도하세요.',
    actionTo: '/orders?view=demo',
    actionLabel: 'DEMO 원장 확인',
  };
}

/** 실제 시세(KIS) 조회 오류 메시지에 대한 원인 + 해결 방법을 반환한다. */
export function explainLiveQuoteError(errorMessage: string): ContextualErrorGuide | null {
  const text = errorMessage.trim();
  if (!text) return null;

  if (text.includes('재시도 대기') || text.includes('1분') || text.includes('호출')) {
    return {
      cause: 'KIS 모의 API 인증·호출량 제한(Rate Limit)이 잠시 작동했습니다.',
      solution: '안내된 대기 시간이 지난 뒤 시세 다시 조회 버튼을 눌러 재시도하세요.',
    };
  }
  if (text.includes('종목·가격·일봉을 확인하지 못했습니다')) {
    return {
      cause: '수신된 시세의 종목코드·가격 또는 일봉 날짜 순서가 응답 계약과 일치하지 않습니다.',
      solution: '시세 다시 조회로 재요청하고 오류가 반복되면 데이터 상태 화면에서 수집 기록을 점검하세요.',
      actionTo: '/data',
      actionLabel: '데이터 상태 확인',
    };
  }
  return {
    cause: 'KIS 모의 인증 만료, API 키 미주입, 또는 일시적 네트워크·서버 응답 지연이 발생했습니다.',
    solution: '연결·설정에서 KIS 토큰과 잔고 연결 상태를 확인한 뒤 시세 다시 조회 버튼을 누르세요.',
    actionTo: '/settings',
    actionLabel: '연결·설정 열기',
  };
}

/**
 * 키보드 이벤트 대상이 입력·선택·편집 요소 또는 열린 모달 대화상자 내부인지 판별한다.
 * 입력 중 단축키 오동작을 원천 차단하기 위해 사용한다.
 */
export function isEditableShortcutTarget(target: unknown): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as {
    tagName?: string;
    isContentEditable?: boolean;
    getAttribute?: (name: string) => string | null;
    closest?: (selector: string) => unknown;
  };
  const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : '';
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (el.isContentEditable) return true;
  const contentEditable = el.getAttribute?.('contenteditable');
  if (contentEditable === '' || contentEditable === 'true' || contentEditable === 'plaintext-only') return true;
  const role = el.getAttribute?.('role');
  if (role === 'textbox' || role === 'combobox' || role === 'spinbutton') return true;
  if (typeof el.closest === 'function') {
    if (el.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"], dialog[open]')) {
      return true;
    }
  }
  return false;
}

/** 트레이딩 화면 단축키 동작 식별자. */
export type TradeShortcutAction = 'help' | 'escape' | 'refresh' | 'buy' | 'sell' | 'range1' | 'range2' | 'range3' | 'range4';

/**
 * 키보드 이벤트에서 트레이딩 단축키 동작을 해석한다.
 * 키 반복(`event.repeat`) 및 조합키(`Ctrl`/`Meta`/`Alt`, `?` 외 `Shift`)는 차단한다.
 * `event.key`가 ASCII 영문·숫자일 때는 비QWERTY 자판의 논리 문자를 우선 인식하고,
 * 비ASCII(한글 IME 등)일 때만 물리 키 `event.code`(`KeyR`, `KeyB`, `KeyS`, `Digit1~4`, `Shift+Slash`) 폴백을 적용한다.
 */
export function resolveTradeShortcutAction(event: {
  key: string;
  code?: string;
  shiftKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  repeat?: boolean;
}): TradeShortcutAction | null {
  if (event.repeat || event.ctrlKey || event.metaKey || event.altKey) return null;
  const key = event.key;
  const code = event.code ?? '';
  const isAsciiAlphaNum = /^[a-zA-Z0-9]$/.test(key);

  if (key === '?' || (code === 'Slash' && Boolean(event.shiftKey) && !isAsciiAlphaNum)) return 'help';
  if (event.shiftKey) return null;
  if (key === 'Escape' || code === 'Escape') return 'escape';

  if (isAsciiAlphaNum) {
    const lower = key.toLowerCase();
    if (lower === 'r') return 'refresh';
    if (lower === 'b') return 'buy';
    if (lower === 's') return 'sell';
    if (key === '1') return 'range1';
    if (key === '2') return 'range2';
    if (key === '3') return 'range3';
    if (key === '4') return 'range4';
    return null;
  }

  if (code === 'KeyR') return 'refresh';
  if (code === 'KeyB') return 'buy';
  if (code === 'KeyS') return 'sell';
  if (code === 'Digit1') return 'range1';
  if (code === 'Digit2') return 'range2';
  if (code === 'Digit3') return 'range3';
  if (code === 'Digit4') return 'range4';
  return null;
}


