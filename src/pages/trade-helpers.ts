import { isCalendarSnapshotFresh, isKrxTradingDay, krxSessionNotice } from '../../shared/krx-calendar.ts';
import type { KisQuote, Market } from '../../shared/model.ts';

/** 한국 표준시(UTC+9) 밀리초 오프셋. */
export const KST_OFFSET_MS = 9 * 60 * 60 * 1000;

/** 4자리 연도(`9999-12-31 23:59:59.999 KST`) 불변식을 보장하는 `serverNow` 상한 epoch ms. */
export const MAX_VALID_SERVER_NOW_MS = Date.UTC(9999, 11, 31, 23, 59, 59, 999) - KST_OFFSET_MS;

/** DEMO 수량 비중(%) 빠른 선택 옵션. */
export const DEMO_QTY_RATIOS = [10, 25, 50, 100] as const;

/** DEMO 지정가 예상 수수료율(0.015% 올림). */
export const DEMO_FEE_BPS = 1.5;

/** 실제 국내주식(코스피·코스닥) 매도 시 참고 추정 거래세율(0.15%, DEMO 미차감). */
export const KR_STOCK_REF_TAX_RATE = 0.0015;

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

/** DEMO 지정가 예상 수수료(0.015% 올림) 계산. */
export function calcDemoFee(amount: number): number {
  if (!Number.isFinite(amount) || amount <= 0) return 0;
  return Math.ceil((amount * DEMO_FEE_BPS) / 10000);
}

/** 최대 주문 가능 수량과 비중(%)으로 정수 수량을 계산한다. */
export function calcRatioQty(maxOrderableQty: number, pct: number): number {
  if (!Number.isSafeInteger(maxOrderableQty) || maxOrderableQty < 1) return 0;
  if (!Number.isFinite(pct) || pct <= 0) return 0;
  if (pct >= 100) return maxOrderableQty;
  return Math.floor((maxOrderableQty * pct) / 100);
}

/** DEMO 주문 예상 체결 금액·수수료·정산 금액·참고 세금을 계산한다. */
export function calcDemoSettlement(input: {
  side: 'buy' | 'sell';
  qty: number;
  price: number;
  market: Market;
}): {
  orderAmount: number;
  estimatedFee: number;
  netAmount: number;
  referenceKrTax: number;
} {
  const orderAmount = input.qty * input.price;
  const estimatedFee = calcDemoFee(orderAmount);
  const netAmount = input.side === 'buy'
    ? orderAmount + estimatedFee
    : Math.max(0, orderAmount - estimatedFee);
  const referenceKrTax = input.side === 'sell' && input.market !== 'ETF'
    ? Math.round(orderAmount * KR_STOCK_REF_TAX_RATE)
    : 0;
  return { orderAmount, estimatedFee, netAmount, referenceKrTax };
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
        detail: '현재가보다 10% 넘게 높게 입력되어 다음 봉에서 불리한 가격에 즉시 체결될 위험이 큽니다.',
        requiresAck: true,
      });
    } else if (side === 'sell' && priceDiffPct < -10) {
      warnings.push({
        id: 'adverse-price-extreme',
        severity: 'high',
        title: `현재가 대비 ${priceDiffPct.toFixed(2)}% 낮은 매도 지정가`,
        detail: '현재가보다 10% 넘게 낮게 입력되어 헐값에 즉시 체결될 위험이 큽니다.',
        requiresAck: true,
      });
    } else if ((side === 'buy' && priceDiffPct >= 5) || (side === 'sell' && priceDiffPct <= -5)) {
      warnings.push({
        id: 'adverse-price-warn',
        severity: 'medium',
        title: `현재가 대비 ${priceDiffPct > 0 ? `+${priceDiffPct.toFixed(2)}%` : `${priceDiffPct.toFixed(2)}%`} 불리한 지정가`,
        detail: '불리한 방향의 큰 가격 괴리입니다. 오입력 여부를 다시 확인하세요.',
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
 * KIS 현재가와 호가 단위(`tickSize`)로 지정가 참고 호가(-2~+2호가)와 KIS 현금 기준 매수가능 참고 수량을 산출한다.
 * DEMO 현금/가격은 절대 입력으로 받지 않는다.
 */
export function buildKisTickPriceGuide(
  quote: Pick<KisQuote, 'price' | 'upper' | 'lower' | 'tickSize'>,
  balanceCash: number | undefined,
  maxOrder: number,
): KisTickPriceGuide {
  const levels: KisTickLevel[] = [];
  const hasValidBand = quote.lower > 0 && quote.upper > quote.lower;

  if (quote.price > 0 && quote.tickSize > 0) {
    const seen = new Set<number>();
    for (const offset of [-2, -1, 0, 1, 2]) {
      const candidate = quote.price + offset * quote.tickSize;
      if (candidate <= 0) continue;
      const bounded = hasValidBand
        ? Math.min(quote.upper, Math.max(quote.lower, candidate))
        : candidate;
      if (seen.has(bounded)) continue;
      seen.add(bounded);
      levels.push({
        offset,
        label: offset === 0 ? '현재가' : offset > 0 ? `+${offset}호가` : `${offset}호가`,
        price: bounded,
        isCurrent: offset === 0,
      });
    }
  }

  const maxBuyableQty =
    balanceCash !== undefined && Number.isFinite(balanceCash) && balanceCash >= 0 && quote.price > 0
      ? Math.max(0, Math.floor(balanceCash / quote.price))
      : null;

  const estimatedOrderLimitQty =
    balanceCash !== undefined && Number.isFinite(balanceCash) && balanceCash >= 0 && quote.price > 0 && maxOrder > 0
      ? Math.max(0, Math.floor(Math.min(balanceCash, maxOrder) / quote.price))
      : null;

  return { levels, maxBuyableQty, estimatedOrderLimitQty };
}

/** 계좌 총평가액 대비 특정 종목 평가액 비중(%)을 계산한다. */
export function calcPositionWeightPct(qty: number, price: number, totalEquity: number | undefined): number | null {
  if (!totalEquity || !Number.isFinite(totalEquity) || totalEquity <= 0) return null;
  if (!Number.isFinite(qty) || qty <= 0 || !Number.isFinite(price) || price <= 0) return null;
  return Math.round(((qty * price) / totalEquity) * 1000) / 10;
}
