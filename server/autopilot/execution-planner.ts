import { createHash, randomUUID } from 'node:crypto';
import type { PaperOrderInput } from '../../shared/contracts.ts';
import type { BrokerOrder, KisOrderbook, KisQuote, Risk } from '../../shared/model.ts';
import { resolveAutopilotTradableCash } from './tradable-cash.ts';
import {
  AUTOPILOT_MIN_CASH_RESERVE_FLOOR_PCT,
  krxTickSize,
  stepDownKrxTicks,
  stepUpKrxTicks,
  type PaperAutopilotBuyOrderMode,
  type PaperAutopilotOrderIntent,
  type PaperAutopilotPolicy,
} from '../../shared/paper-autopilot.ts';

export const MAX_ORDERBOOK_AGE_MS = 2_000;

/** 신규 매수(`side === 'buy'`)에서 직렬 KIS 페이싱(`1,100~2,500ms`) 하의 시세 선행·호가창 직전 조회(`quote -> orderbook`) 시 허용하는 현재가(`quote.receivedAt`) 최대 유효기간(ms). */
export const MAX_BUY_QUOTE_AGE_MS = 8_000;

/** 보유 포지션 청산 매도(`side === 'sell'`)에서 직렬 KIS 페이싱(`1,100ms`) 하의 호가창 연속 조회 시 허용하는 현재가(`quote.receivedAt`) 최대 유효기간(ms). */
export const MAX_SELL_QUOTE_AGE_MS = 10_000;

/**
 * 기준가(`basePrice`)와 증권 종류(`kind`)로부터 KRX 공식 `±30%` 상한가(2단계 호가단위 절사)를 계산한다.
 */
export function estimateKrxUpperLimitPrice(
  basePrice: number,
  kind: 'stock' | 'etf' = 'stock',
): number {
  if (!Number.isFinite(basePrice) || basePrice <= 0) {
    return 0;
  }
  const cleanBase = Math.max(1, Math.ceil(basePrice));
  const baseTick = krxTickSize(cleanBase, kind);
  const delta = Math.floor((cleanBase * 0.3 + 1e-9) / baseTick) * baseTick;
  const rawUpper = cleanBase + delta;
  const upperTick = krxTickSize(rawUpper, kind);
  return Math.max(cleanBase, Math.floor((rawUpper + 1e-9) / upperTick) * upperTick);
}

export interface MinOneShareBudgetParams {
  buyOrderMode?: PaperAutopilotBuyOrderMode;
  kind?: 'stock' | 'etf';
  /** 후보 진입 트리거 단가(`cand.entryTriggerPrice`). */
  entryTriggerPrice?: number | null;
  /** 후보 손절 기준 단가(`cand.stopPrice`). */
  stopPrice?: number | null;
  /** 직전 거래일 종가(`cand.lastClose` — `entryTriggerPrice` 미존재 시 폴백 및 `market` 모드 상한가 추정 기준가). */
  lastClose?: number | null;
  /** 실시간 관측 체결가·매도1호가(`tick.price` 또는 `ask1.price`). 제공 시 실제 1주 매수 단가 하한으로 반영한다. */
  observedPrice?: number | null;
  /** 실시간 KIS 시세에서 확정된 당일 상한가(`quote.upper`). `market` 모드에서 제공 시 추정 상한가 대신 확정값을 우선 사용한다. */
  upperLimitPrice?: number | null;
}

/**
 * `signal-book.ts`·`service.ts`·`execution-planner.ts`가 단일 기준으로 공유하는 1주 매수 최소 필요 예산 산출 함수.
 * - `entryTriggerPrice > 0`이면 `Math.max(entryTriggerPrice, stopPrice > 0 ? stopPrice : 0)`를 기본 1주 기준가로 사용한다(`entryTriggerPrice` 미존재 시 `lastClose` 폴백).
 * - 실시간 관측가(`observedPrice`: WS `tick.price` 또는 호가창 `ask1.price`)가 주어지면 그 이상을 요구한다.
 * - `buyOrderMode === 'market'`이면 `execution-planner.ts`의 시장가 1주 비용 공식(`valuationPrice = quote.upper`)과 정합되도록
 *   확정 상한가(`upperLimitPrice`) 또는 KRX 공식 상한가 추정치(`estimateKrxUpperLimitPrice`)를 반영한다.
 */
export function computeMinOneShareRequiredBudget(params: MinOneShareBudgetParams): number {
  const mode = params.buyOrderMode ?? 'marketable_limit';
  const kind = params.kind ?? 'stock';
  const hasEntryTrigger =
    typeof params.entryTriggerPrice === 'number' &&
    Number.isFinite(params.entryTriggerPrice) &&
    params.entryTriggerPrice > 0;
  const hasStop =
    typeof params.stopPrice === 'number' &&
    Number.isFinite(params.stopPrice) &&
    params.stopPrice > 0;
  const hasLastClose =
    typeof params.lastClose === 'number' &&
    Number.isFinite(params.lastClose) &&
    params.lastClose > 0;
  const hasObserved =
    typeof params.observedPrice === 'number' &&
    Number.isFinite(params.observedPrice) &&
    params.observedPrice > 0;
  const hasUpper =
    typeof params.upperLimitPrice === 'number' &&
    Number.isFinite(params.upperLimitPrice) &&
    params.upperLimitPrice > 0;

  const baseTriggerPrice = hasEntryTrigger
    ? Math.max(params.entryTriggerPrice!, hasStop ? params.stopPrice! : 0)
    : hasLastClose
      ? params.lastClose!
      : 0;
  const effectiveRefPrice = Math.max(baseTriggerPrice, hasObserved ? params.observedPrice! : 0);

  if (mode === 'market') {
    if (hasUpper) {
      return Math.max(1, Math.ceil(Math.max(params.upperLimitPrice!, effectiveRefPrice)));
    }
    const upperRefBase = hasLastClose ? params.lastClose! : effectiveRefPrice;
    const estimatedUpper = estimateKrxUpperLimitPrice(upperRefBase, kind);
    const bestMarketPrice = Math.max(estimatedUpper, effectiveRefPrice);
    return bestMarketPrice > 0 ? Math.ceil(bestMarketPrice) : 0;
  }

  return effectiveRefPrice > 0 ? Math.ceil(effectiveRefPrice) : 0;
}

/**
 * 체결 현재가(`quote.price`)가 해당 가격대의 KRX 정규 호가단위(`expectedTick`) 또는
 * 동일 가격대 내 KRX/NXT 중간가호가 체결 단위(짝수 호가단위의 `1/2` 틱 및 `5원` 구간의 원 미만 절사 `+2원`)와 일치하는지 판정한다.
 * - `1원` 구간(`expectedTick === 1`)은 `halfTick = 0`이므로 정규 `1원` 정수만 허용한다.
 * - 비정규 오염값(소수점, 0 이하, `5원` 구간의 `+1/+3/+4원` 등)은 `false`로 차단하며,
 *   가격대 경계를 걸친 실제 절사 중간가(예: `4,995원`/`5,010원` → `5,002원`, `499,500원`/`501,000원` → `500,250원`)도
 *   보수적 Fail-Closed 정책으로 거부(`false`)한다.
 * - 본 함수는 오직 체결 관측가(`quote.price`) 검증에만 사용하며, 호가창 레벨(`asks`/`bids`)·`quote.tickSize`·주문 지정가(`limitPrice`)에는 절대 사용하지 않는다.
 */
export function isValidKrxExecutedQuotePrice(price: number, expectedTick: number): boolean {
  if (
    !Number.isSafeInteger(price) ||
    price <= 0 ||
    !Number.isSafeInteger(expectedTick) ||
    expectedTick <= 0
  ) {
    return false;
  }
  if (price % expectedTick === 0) return true;
  const halfTick = Math.floor(expectedTick / 2);
  return halfTick > 0 && price % expectedTick === halfTick;
}

/** 1주 단가가 1회 주문 한도를 초과하는 보유 포지션 청산 매도(`qty === 1`)에 기록하는 고정 감사 사유. */
export const SINGLE_SHARE_LIQUIDATION_CAP_EXEMPTION_NOTE =
  '1주 보유 청산 예외 적용 (단가 > 1회 주문 한도)';

/** 자율 시장가 보호매도(`protective_exit`) 단가 평가 출처 식별자. */
export type ProtectiveMarketSellValuationSource =
  | 'quote_price'
  | 'bid1'
  | 'upper_fallback';

/** 자율 시장가 보호매도 단가 평가 결과. */
export interface ProtectiveMarketSellValuationResult {
  readonly valuationPrice: number;
  readonly source: ProtectiveMarketSellValuationSource;
}

/** 자율 시장가 보호매도 유효 청산 한도 및 전역 상한가 한도 계산 결과. */
export interface ProtectiveMarketSellCaps {
  readonly effectiveMaxOrder: number;
  readonly effectiveMaxPosition: number;
  readonly effectiveProtectiveMaxOrder: number;
  readonly globalUpperOrderCap: number;
}

/** 브로커 재검증 후 확정된 보호매도 평가·한도·1주 예외 감사 메타데이터. */
export interface ResolvedProtectiveMarketSellAudit {
  readonly valuationPrice: number;
  readonly valuationSource: ProtectiveMarketSellValuationSource;
  readonly effectiveProtectiveMaxOrder: number;
  readonly globalUpperOrderCap: number;
  readonly quoteUpperPrice: number;
  readonly singleShareCapExemptionApplied: boolean;
}

/** 값이 1 이상의 안전한 양의 정수인지 판정한다(`NaN`·`0`·음수·소수·무한대 차단). */
export function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/**
 * 시세의 하한가·현재가·상한가가 모두 양의 안전정수이며 `lower <= price <= upper` 정규 밴드를 만족하는지 검증한다.
 * `NaN` 비교식 우회(`NaN < lower === false`) 및 상하한 역전(`lower > upper`)을 원천 차단한다.
 */
export function isValidQuotePriceBand(
  quote: Pick<KisQuote, 'price' | 'lower' | 'upper'> | null | undefined,
): quote is Pick<KisQuote, 'price' | 'lower' | 'upper'> {
  if (!quote) return false;
  return (
    isPositiveSafeInteger(quote.lower) &&
    isPositiveSafeInteger(quote.price) &&
    isPositiveSafeInteger(quote.upper) &&
    quote.lower <= quote.price &&
    quote.price <= quote.upper
  );
}

/**
 * 자율 시장가 보호매도(`autopilot && side === 'sell' && market && intent === 'protective_exit'`)의
 * 1주 예상 평가 단가와 출처를 결정한다(`#540` `opt1`).
 * - 정상 가격 밴드(`lower <= price <= upper`)에서 `validBid1 === undefined`이면 `quote.price`(`'quote_price'`),
 *   유효한 `validBid1`이 전달되면 `Math.max(quote.price, validBid1)`(`validBid1 > quote.price ? 'bid1' : 'quote_price'`)을 반환한다.
 * - `quote` 밴드 또는 명시 전달된 `validBid1`이 비정상(`0`/`NaN`/비정수/밴드 이탈)이면 검증된 `quote.upper`로 Fail-Closed 폴백(`'upper_fallback'`)하며,
 *   `quote.upper`까지 비정상이면 `0`이 아닌 `Number.NaN`을 반환해 하위 분기 유입을 즉시 차단한다.
 */
export function resolveProtectiveMarketSellValuationPrice(
  quote: Pick<KisQuote, 'price' | 'lower' | 'upper'> | null | undefined,
  validBid1?: number,
): ProtectiveMarketSellValuationResult {
  const upperFallback = (): ProtectiveMarketSellValuationResult => ({
    valuationPrice: quote && isPositiveSafeInteger(quote.upper) ? quote.upper : Number.NaN,
    source: 'upper_fallback',
  });

  if (!isValidQuotePriceBand(quote)) {
    return upperFallback();
  }
  if (validBid1 === undefined) {
    return {
      valuationPrice: quote.price,
      source: 'quote_price',
    };
  }
  if (
    !isPositiveSafeInteger(validBid1) ||
    validBid1 < quote.lower ||
    validBid1 > quote.upper
  ) {
    return upperFallback();
  }
  if (validBid1 > quote.price) {
    return {
      valuationPrice: validBid1,
      source: 'bid1',
    };
  }
  return {
    valuationPrice: quote.price,
    source: 'quote_price',
  };
}

/**
 * 자율 시장가 보호매도의 정책 평가 상한(`effectiveProtectiveMaxOrder`)과
 * 전역 상한가 하드 상한(`globalUpperOrderCap = risk.maxOrder`)을 산출한다.
 * - `effectiveMaxPosition = Math.min(policy.maxPositionAmount, risk.maxPosition)`을 반영해 `risk.maxPosition` 우회를 차단한다.
 */
export function resolveProtectiveMarketSellCaps(
  policy: Pick<PaperAutopilotPolicy, 'maxOrderAmount' | 'maxPositionAmount'>,
  risk: Pick<Risk, 'maxOrder' | 'maxPosition'>,
): ProtectiveMarketSellCaps {
  const effectiveMaxOrder = Math.min(policy.maxOrderAmount, risk.maxOrder);
  const effectiveMaxPosition = Math.min(policy.maxPositionAmount, risk.maxPosition);
  const effectiveProtectiveMaxOrder = Math.min(
    Math.max(effectiveMaxOrder, effectiveMaxPosition),
    risk.maxOrder,
  );
  return {
    effectiveMaxOrder,
    effectiveMaxPosition,
    effectiveProtectiveMaxOrder,
    globalUpperOrderCap: risk.maxOrder,
  };
}

/** 자율 시장가 보호매도(`protective_exit`)를 위한 신선 호가창 1호가 분류 결과. */
export interface ProtectiveOrderbookInspection {
  /**
   * `resolveProtectiveMarketSellValuationPrice(quote, valuationBid1Input)`에 전달할 1호가 입력값:
   * - 신선·비교차·정규 밴드 내 양수 잔량 1호가: `rawBid1.price`
   * - 호가 공백·잔량 0·정규 밴드 내 잠김/교차(`ask1 <= bid1`): `undefined` (`quote_price` 평가)
   * - 신선 호가 최우선 단가가 비정수·0 이하·가격제한폭(`[quote.lower, quote.upper]`) 이탈: `Number.NaN` (`upper_fallback` 강제)
   * - 신선 동일 종목 호가 미존재/만료(`> MAX_ORDERBOOK_AGE_MS`): `fallbackBestBid1`
   */
  readonly valuationBid1Input: number | undefined;
  /** 신선·비교차·정규 밴드 내 유효 매수 1호가(`plan.bestBid1`). 그 외 `undefined`. */
  readonly validBestBid1?: number;
  /** 신선·비교차·정규 밴드 내 유효 최우선 중간가(`plan.bestMidPrice`). 그 외 `undefined`. */
  readonly validBestMidPrice?: number;
}

/**
 * 플래너(`planAutopilotSellOrder`)와 브로커(`PaperBroker.submit`)가 단일 진실 원천으로 공유하는
 * 시장가 보호매도용 신선 호가창 분류 헬퍼(`#540` Major 2).
 * - 신선한 동일 종목 호가(`-500ms <= bookAgeMs <= MAX_ORDERBOOK_AGE_MS`)가 존재할 때:
 *   1) 존재하는 최우선 매수/매도 호가(`bids[0]` / `asks[0]`, 단 `price === 0 && qty === 0` 빈 슬롯 제외) 중 하나라도
 *      양의 안전정수가 아니거나 `[quote.lower, quote.upper]` 밴드를 벗어나면 `valuationBid1Input: Number.NaN`을 반환해
 *      플래너와 브로커가 동일하게 보수적 `upper_fallback`(Fail-Closed)으로 평가하도록 정렬한다.
 *   2) 밴드 이탈이 없으면서 1단계 호가 결측(`level !== 1`), 잔량 0 이하, 또는 밴드 내 잠김/교차(`ask1.price <= bid1.price`)이면
 *      `valuationBid1Input: undefined`를 반환해 `quote_price`로 평가한다.
 *   3) 밴드 내 정상 비교차(`ask1.price > bid1.price`) 양수 잔량 1호가이면 `rawBid1.price` 및 중간가를 반환한다.
 * - 신선 동일 종목 호가가 없거나 만료된 경우 `fallbackBestBid1`을 그대로 반환한다.
 */
export function inspectProtectiveOrderbook(params: {
  code: string;
  quote: Pick<KisQuote, 'price' | 'lower' | 'upper'> | null | undefined;
  orderbook?: KisOrderbook;
  nowMs: number;
  fallbackBestBid1?: number;
}): ProtectiveOrderbookInspection {
  const { code, quote, orderbook, nowMs, fallbackBestBid1 } = params;
  if (!isValidQuotePriceBand(quote)) {
    return { valuationBid1Input: Number.NaN };
  }
  if (!orderbook || orderbook.code !== code) {
    return { valuationBid1Input: fallbackBestBid1 };
  }
  const bookAgeMs = nowMs - Date.parse(orderbook.observedAt);
  if (!Number.isFinite(bookAgeMs) || bookAgeMs < -500 || bookAgeMs > MAX_ORDERBOOK_AGE_MS) {
    return { valuationBid1Input: fallbackBestBid1 };
  }

  const rawBid1 = orderbook.bids[0];
  const rawAsk1 = orderbook.asks[0];
  const isOutOfBandTopRow = (row: KisOrderbook['bids'][number] | undefined): boolean => {
    if (row === undefined) return false;
    if (row.price === 0 && row.qty === 0) return false;
    return (
      !isPositiveSafeInteger(row.price) ||
      row.price < quote.lower ||
      row.price > quote.upper
    );
  };
  if (isOutOfBandTopRow(rawBid1) || isOutOfBandTopRow(rawAsk1)) {
    return { valuationBid1Input: Number.NaN };
  }

  if (
    rawBid1 === undefined ||
    rawAsk1 === undefined ||
    rawBid1.level !== 1 ||
    rawAsk1.level !== 1 ||
    !isPositiveSafeInteger(rawBid1.qty) ||
    !isPositiveSafeInteger(rawAsk1.qty) ||
    rawAsk1.price <= rawBid1.price
  ) {
    return { valuationBid1Input: undefined };
  }

  return {
    valuationBid1Input: rawBid1.price,
    validBestBid1: rawBid1.price,
    validBestMidPrice: (rawAsk1.price + rawBid1.price) / 2,
  };
}

/**
 * 자율 시장가 보호매도의 계획·접수 감사 사유 문자열을 단일 형식으로 생성한다.
 * 평가 단가 출처(`quote_price` | `bid1` | `upper_fallback`), 적용 보호청산 한도, 전역 상한가 한도 및 1주 예외 적용 여부를 명시한다.
 */
export function formatProtectiveMarketSellReason(params: {
  qty: number;
  sellableQty: number;
  valuationPrice: number;
  valuationSource: ProtectiveMarketSellValuationSource;
  effectiveProtectiveMaxOrder: number;
  globalUpperOrderCap: number;
  quoteUpperPrice: number;
  singleShareExemptionApplied: boolean;
}): string {
  const {
    qty,
    sellableQty,
    valuationPrice,
    valuationSource,
    effectiveProtectiveMaxOrder,
    globalUpperOrderCap,
    quoteUpperPrice,
    singleShareExemptionApplied,
  } = params;
  const tranche = qty < sellableQty;
  const head = tranche
    ? `보호매도 시장가 분할 청산(${qty}/${sellableQty}주`
    : `보호매도 시장가 전량 청산(${qty}주`;
  const detail = `평가 ${valuationPrice}원[${valuationSource}] · 보호청산 한도 ${effectiveProtectiveMaxOrder}원 · 전역 상한가 한도 ${globalUpperOrderCap}원(상한가 ${quoteUpperPrice}원)`;
  return singleShareExemptionApplied
    ? `${head} · ${detail} · ${SINGLE_SHARE_LIQUIDATION_CAP_EXEMPTION_NOTE})`
    : `${head} · ${detail})`;
}

/**
 * 고정 구분자(`\x1f`)로 결합한 결정론적 `signal_key` 해시를 생성한다.
 */
export function computeAutopilotSignalKey(parts: {
  account: string;
  day: string;
  code: string;
  intent: PaperAutopilotOrderIntent;
  signalBucket: string;
}): string {
  const raw = [
    parts.account,
    parts.day,
    parts.code,
    parts.intent,
    parts.signalBucket,
  ].join('\x1f');
  return createHash('sha256').update(raw).digest('hex');
}

export type OrderbookValidationResult =
  | {
      ok: true;
      ask1: { level: number; price: number; qty: number };
      bid1: { level: number; price: number; qty: number };
      spreadBps: number;
    }
  | {
      ok: false;
      reasonCode:
        | 'QUOTE_STALE_OR_INVALID'
        | 'TRADING_HALTED'
        | 'LIQUIDATION'
        | 'TICK_UNIT_MISMATCH'
        | 'ORDERBOOK_STALE'
        | 'MISSING_LEVEL1'
        | 'ZERO_LIQUIDITY'
        | 'NON_MONOTONIC_BOOK'
        | 'SPREAD_TOO_WIDE'
        | 'NEAR_UPPER_LIMIT'
        | 'QUOTE_ORDERBOOK_DIVERGENCE';
      reason: string;
    };

/**
 * 호가창(`KisOrderbook`)과 현재가(`KisQuote`)의 신선도(기본 2초 이내, 명시 지정 시 매수 최대 `MAX_BUY_QUOTE_AGE_MS`·매도 최대 `MAX_SELL_QUOTE_AGE_MS` 이내),
 * 양방향 1호가 존재·양수 잔량, 단조성, KRX 호가단위 정합성(현재가 중간가 허용 포함), 스프레드(`<= maxSpreadBps`),
 * 매수 시 현재가 대비 매도1호가 과도 괴리 여부 및 상한가 근접 여부를 검증한다.
 */
export function validateOrderbookForExecution(params: {
  orderbook: KisOrderbook;
  quote: KisQuote;
  kind: 'stock' | 'etf';
  policy: PaperAutopilotPolicy;
  nowMs: number;
  side: 'buy' | 'sell';
  /** 명시 지정된 경우 현재가(`quote.receivedAt`) 유효기간(ms)을 분리 적용한다(미지정·비정상 값은 기본 2초 Fail-Closed, 매수는 최대 `MAX_BUY_QUOTE_AGE_MS`·매도는 최대 `MAX_SELL_QUOTE_AGE_MS`로 상한 고정). */
  maxQuoteAgeMs?: number;
}): OrderbookValidationResult {
  const { orderbook, quote, kind, policy, nowMs, side, maxQuoteAgeMs } = params;

  if (quote.stopped) {
    return { ok: false, reasonCode: 'TRADING_HALTED', reason: '거래정지 종목은 자율 주문을 보류합니다.' };
  }
  if (quote.liquidation !== false) {
    return { ok: false, reasonCode: 'LIQUIDATION', reason: '정리매매 또는 상태 미확인 종목은 자율 주문을 보류합니다.' };
  }
  if (!isValidQuotePriceBand(quote)) {
    return { ok: false, reasonCode: 'QUOTE_STALE_OR_INVALID', reason: '현재가 상하한 범위를 확인할 수 없습니다.' };
  }

  const expectedQuoteTick = krxTickSize(quote.price, kind);
  if (
    !Number.isSafeInteger(quote.tickSize) ||
    quote.tickSize <= 0 ||
    quote.tickSize !== expectedQuoteTick ||
    !isValidKrxExecutedQuotePrice(quote.price, expectedQuoteTick)
  ) {
    return {
      ok: false,
      reasonCode: 'TICK_UNIT_MISMATCH',
      reason: `현재가(${quote.price}원) 또는 호가단위(${quote.tickSize}원)가 KRX 호가단위(${expectedQuoteTick}원)와 일치하지 않습니다.`,
    };
  }

  const validRequestedQuoteAgeMs =
    typeof maxQuoteAgeMs === 'number' && Number.isFinite(maxQuoteAgeMs) && maxQuoteAgeMs > 0
      ? maxQuoteAgeMs
      : MAX_ORDERBOOK_AGE_MS;
  const effectiveMaxQuoteAgeMs =
    side === 'sell'
      ? Math.min(validRequestedQuoteAgeMs, MAX_SELL_QUOTE_AGE_MS)
      : Math.min(validRequestedQuoteAgeMs, MAX_BUY_QUOTE_AGE_MS);
  const quoteAgeMs = nowMs - Date.parse(quote.receivedAt);
  if (!Number.isFinite(quoteAgeMs) || quoteAgeMs < -500 || quoteAgeMs > effectiveMaxQuoteAgeMs) {
    const ttlSecondsLabel =
      effectiveMaxQuoteAgeMs === MAX_ORDERBOOK_AGE_MS
        ? '2'
        : String(effectiveMaxQuoteAgeMs / 1_000);
    return {
      ok: false,
      reasonCode: 'QUOTE_STALE_OR_INVALID',
      reason: `현재가 수신 시각이 ${ttlSecondsLabel}초 유효기간을 초과했습니다.`,
    };
  }

  const bookAgeMs = nowMs - Date.parse(orderbook.observedAt);
  if (
    orderbook.code !== quote.code ||
    !Number.isFinite(bookAgeMs) ||
    bookAgeMs < -500 ||
    bookAgeMs > MAX_ORDERBOOK_AGE_MS
  ) {
    return { ok: false, reasonCode: 'ORDERBOOK_STALE', reason: '호가창 수신 시각이 2초 유효기간을 초과했습니다.' };
  }

  if (orderbook.asks.length === 0 || orderbook.bids.length === 0) {
    return { ok: false, reasonCode: 'MISSING_LEVEL1', reason: '양방향 호가창이 비어 있어 주문을 보류합니다.' };
  }

  const ask1 = orderbook.asks[0];
  const bid1 = orderbook.bids[0];
  if (ask1.level !== 1 || bid1.level !== 1) {
    return { ok: false, reasonCode: 'MISSING_LEVEL1', reason: '실제 1호가(level=1) 매도·매수 호가가 누락되었습니다.' };
  }
  if (ask1.price <= 0 || bid1.price <= 0 || ask1.qty <= 0 || bid1.qty <= 0) {
    return { ok: false, reasonCode: 'ZERO_LIQUIDITY', reason: '1호가 매도·매수 잔량이 0주 이하입니다.' };
  }
  if (bid1.price >= ask1.price) {
    return { ok: false, reasonCode: 'NON_MONOTONIC_BOOK', reason: '매수1호가가 매도1호가 이상으로 교차되어 주문을 보류합니다.' };
  }

  for (let i = 0; i < orderbook.asks.length; i++) {
    const row = orderbook.asks[i];
    const tick = krxTickSize(row.price, kind);
    if (
      !Number.isSafeInteger(row.price) ||
      !Number.isSafeInteger(row.qty) ||
      row.qty < 0 ||
      row.price < quote.lower ||
      row.price > quote.upper ||
      row.price % tick !== 0
    ) {
      return { ok: false, reasonCode: 'TICK_UNIT_MISMATCH', reason: '매도 호가 단계의 가격 범위 또는 호가단위가 유효하지 않습니다.' };
    }
    if (i > 0 && (row.level <= orderbook.asks[i - 1].level || row.price <= orderbook.asks[i - 1].price)) {
      return { ok: false, reasonCode: 'NON_MONOTONIC_BOOK', reason: '매도 호가 단계의 단조 증가 불변식이 깨졌습니다.' };
    }
  }

  for (let i = 0; i < orderbook.bids.length; i++) {
    const row = orderbook.bids[i];
    const tick = krxTickSize(row.price, kind);
    if (
      !Number.isSafeInteger(row.price) ||
      !Number.isSafeInteger(row.qty) ||
      row.qty < 0 ||
      row.price < quote.lower ||
      row.price > quote.upper ||
      row.price % tick !== 0
    ) {
      return { ok: false, reasonCode: 'TICK_UNIT_MISMATCH', reason: '매수 호가 단계의 가격 범위 또는 호가단위가 유효하지 않습니다.' };
    }
    if (i > 0 && (row.level <= orderbook.bids[i - 1].level || row.price >= orderbook.bids[i - 1].price)) {
      return { ok: false, reasonCode: 'NON_MONOTONIC_BOOK', reason: '매수 호가 단계의 단조 감소 불변식이 깨졌습니다.' };
    }
  }

  if ((ask1.price - bid1.price) * 10_000 > policy.maxSpreadBps * bid1.price) {
    return {
      ok: false,
      reasonCode: 'SPREAD_TOO_WIDE',
      reason: `매수·매도 스프레드가 허용 상한(${policy.maxSpreadBps}bps)을 초과하여 주문을 보류합니다.`,
    };
  }

  if (side === 'buy') {
    if (ask1.price >= quote.upper - quote.tickSize) {
      return {
        ok: false,
        reasonCode: 'NEAR_UPPER_LIMIT',
        reason: '매도1호가가 상한가 근접 구간에 진입하여 신규 매수를 보류합니다.',
      };
    }
    const maxDivergenceBps = Math.max(policy.maxSpreadBps * 2, 150);
    const tickAllowance = Math.max(3, policy.maxSlippageTicks + 2);
    const maxAllowedAskFromQuote = Math.max(
      Math.floor((quote.price * (10_000 + maxDivergenceBps)) / 10_000),
      stepUpKrxTicks(quote.price, tickAllowance, kind),
    );
    const minAllowedAskFromQuote = Math.min(
      Math.ceil((quote.price * Math.max(0, 10_000 - maxDivergenceBps)) / 10_000),
      stepDownKrxTicks(quote.price, tickAllowance, kind),
    );
    if (ask1.price > maxAllowedAskFromQuote || ask1.price < minAllowedAskFromQuote) {
      return {
        ok: false,
        reasonCode: 'QUOTE_ORDERBOOK_DIVERGENCE',
        reason: `현재가(${quote.price}원)와 매도1호가(${ask1.price}원) 간 가격 괴리가 허용 범위를 초과하여 신규 매수를 보류합니다.`,
      };
    }
  }

  const spreadBps = ((ask1.price - bid1.price) * 10_000) / bid1.price;
  return { ok: true, ask1, bid1, spreadBps };
}

export interface BuyPlanningParams {
  code: string;
  kind: 'stock' | 'etf';
  policy: PaperAutopilotPolicy;
  risk: Risk;
  quote: KisQuote;
  orderbook: KisOrderbook;
  nowMs: number;
  baselineEquity: number;
  /** `dnca_tot_amt`(D+0 예수금) 원천값. 단독 전달 시 보수 폴백 기준으로만 사용된다. */
  balanceCash: number;
  /** item:570 PR-A2: `prvs_rcdl_excc_amt`(D+2 가수도정산금) 원천값. 존재 시 단일 헬퍼가 우선 채택(음수 0 클램프). */
  settlementCash?: number;
  heldQty: number;
  activePositionCodes: ReadonlySet<string>;
  brokerOrders: readonly BrokerOrder[];
  candidateBudget: number;
  exposureRoom: number;
  /** 로컬 autopilot_claims 등에서 확인된 미체결 시장가 매수 주문의 잔여 예약 금액 매핑 (키: 정규화된 brokerId 또는 requestId). */
  knownMarketBuyReserves?: ReadonlyMap<string, number>;
  fetchBuyingPower: (code: string, unitPrice: number) => Promise<{ qty: number; cash: number }>;
}

export type PlannedExecutionResult =
  | {
      ok: true;
      order: PaperOrderInput;
      valuationPrice: number;
      valuationSource?: ProtectiveMarketSellValuationSource;
      effectiveProtectiveMaxOrder?: number;
      bestAsk1?: number;
      bestBid1?: number;
      bestMidPrice?: number;
      tranche: boolean;
      remainingAfterOrder: number;
      /** 1주 단가가 적용 한도를 초과하여 1주 보유 청산 전용 상한 예외가 적용되었는지 여부(매수는 항상 미적용). */
      singleShareLiquidationOverride?: boolean;
      reason: string;
    }
  | {
      ok: false;
      reasonCode: string;
      reason: string;
    };

/**
 * 호가 깊이 확인 즉시체결 지정가(`marketable_limit`) 또는 시장가(`market`) 신규 매수 주문을 계획한다.
 */
export async function planAutopilotBuyOrder(
  params: BuyPlanningParams,
): Promise<PlannedExecutionResult> {
  const {
    code,
    kind,
    policy,
    risk,
    quote,
    orderbook,
    nowMs,
    baselineEquity,
    balanceCash,
    heldQty,
    activePositionCodes,
    brokerOrders,
    candidateBudget,
    exposureRoom,
    fetchBuyingPower,
  } = params;

  // item:570 PR-A2 설계 B: 단일 가용현금 헬퍼(settlementCash 우선 · 음수 0 클램프 · 누락 시 D+0 보수 폴백).
  // 최종 수량은 아래에서 KIS 매수가능조회 `buyingPower.cash`(미수 없는 현금)·`nrcvb_buy_qty`로 다시 하드 캡한다.
  const tradableCash = resolveAutopilotTradableCash({
    cash: balanceCash,
    ...(params.settlementCash !== undefined ? { settlementCash: params.settlementCash } : {}),
  });

  if (!activePositionCodes.has(code) && activePositionCodes.size >= policy.maxPositions) {
    return { ok: false, reasonCode: 'MAX_POSITIONS_REACHED', reason: '동시 보유 종목 수 한도에 도달했습니다.' };
  }

  if (
    !Number.isFinite(candidateBudget) ||
    candidateBudget <= 0 ||
    !Number.isFinite(exposureRoom) ||
    exposureRoom <= 0 ||
    !Number.isFinite(baselineEquity) ||
    baselineEquity < 0 ||
    !Number.isFinite(tradableCash) ||
    tradableCash <= 0
  ) {
    return {
      ok: false,
      reasonCode: 'INSUFFICIENT_BUDGET_OR_RESERVE',
      reason: '배정된 후보 예산 또는 가용 노출·현금 한도가 0원 이하이거나 유효하지 않아 신규 매수를 보류합니다.',
    };
  }

  const check = validateOrderbookForExecution({
    orderbook,
    quote,
    kind,
    policy,
    nowMs,
    side: 'buy',
    maxQuoteAgeMs: MAX_BUY_QUOTE_AGE_MS,
  });
  if (!check.ok) {
    return { ok: false, reasonCode: check.reasonCode, reason: check.reason };
  }

  const normalizeBrokerKey = (rawId: string) => rawId.replace(/^0+(?=\d)/, '');
  const effectiveMaxOrder = Math.min(policy.maxOrderAmount, risk.maxOrder);
  const effectiveMaxPosition = Math.min(policy.maxPositionAmount, risk.maxPosition);

  let pendingSymbolBuy = 0;
  let totalOpenBuyReserve = 0;
  for (const o of brokerOrders) {
    if (o.side !== 'buy' || o.remaining <= 0 || o.cancelled) continue;
    let orderReserve = 0;
    if (o.price > 0) {
      orderReserve = o.remaining * o.price;
    } else {
      const knownReserve =
        params.knownMarketBuyReserves?.get(normalizeBrokerKey(o.brokerId)) ??
        params.knownMarketBuyReserves?.get(o.brokerId);
      if (knownReserve === undefined || !Number.isFinite(knownReserve) || knownReserve <= 0) {
        return {
          ok: false,
          reasonCode: 'UNVALUED_OPEN_MARKET_BUY',
          reason: '예약 금액을 확정할 수 없는 외부 미체결 시장가 매수 주문이 존재하여 신규 매수를 안전 보류합니다.',
        };
      }
      orderReserve = Math.ceil(knownReserve);
    }
    totalOpenBuyReserve += orderReserve;
    if (o.code === code) {
      pendingSymbolBuy += orderReserve;
    }
  }

  const effectiveMinCashReservePct = Math.max(
    AUTOPILOT_MIN_CASH_RESERVE_FLOOR_PCT,
    policy.minCashReservePct,
  );
  const minCashReserve = Math.ceil(baselineEquity * (effectiveMinCashReservePct / 100));
  const cashAfterReserve = Math.max(0, tradableCash - totalOpenBuyReserve - minCashReserve);
  const conservativeHoldingVal = heldQty * Math.max(quote.price, check.ask1.price);
  const positionRoom = Math.max(0, effectiveMaxPosition - conservativeHoldingVal - pendingSymbolBuy);

  const rawBudget = Math.min(
    effectiveMaxOrder,
    positionRoom,
    exposureRoom,
    cashAfterReserve,
    candidateBudget,
  );
  if (!Number.isFinite(rawBudget) || rawBudget <= 0) {
    return {
      ok: false,
      reasonCode: 'INSUFFICIENT_BUDGET_OR_RESERVE',
      reason: '예비현금(minCashReservePct)·종목 한도·노출 한도 반영 후 가용 매수 예산이 부족합니다.',
    };
  }

  if (policy.buyOrderMode === 'market') {
    const valuationPrice = computeMinOneShareRequiredBudget({
      buyOrderMode: 'market',
      kind,
      upperLimitPrice: quote.upper,
    });
    const rawQty = Math.floor(rawBudget / valuationPrice);
    if (rawBudget < valuationPrice || rawQty < 1) {
      return {
        ok: false,
        reasonCode: 'INSUFFICIENT_BUDGET_FOR_UPPER',
        reason: '시장가 상한가 기준 예산 내 주문 가능 수량이 1주 미만입니다.',
      };
    }
    const power = await fetchBuyingPower(code, valuationPrice);
    const finalQty = Math.min(rawQty, power.qty, Math.floor(power.cash / valuationPrice));
    if (finalQty < 1) {
      return {
        ok: false,
        reasonCode: 'INSUFFICIENT_BUYING_POWER',
        reason: '미수 없는 주문 가능 수량·현금이 부족합니다.',
      };
    }
    return {
      ok: true,
      order: {
        code,
        side: 'buy',
        qty: finalQty,
        price: 0,
        orderType: 'market',
        requestId: randomUUID(),
      },
      valuationPrice,
      ...(check.ask1.price > check.bid1.price && check.ask1.qty > 0 && check.bid1.qty > 0
        ? { bestAsk1: check.ask1.price, bestMidPrice: (check.ask1.price + check.bid1.price) / 2 }
        : {}),
      tranche: false,
      remainingAfterOrder: 0,
      reason: `시장가 매수 계획(${finalQty}주 · 상한가 평가 ${valuationPrice}원)`,
    };
  }

  // marketable_limit: asks 누적 깊이 탐색 (ask1 + maxSlippageTicks * tick 이하 & 상한가 직전 미만)
  const maxSlippagePrice = stepUpKrxTicks(check.ask1.price, policy.maxSlippageTicks, kind);
  const upperCap = quote.upper - quote.tickSize - 1;
  const maxAllowedPrice = Math.min(maxSlippagePrice, upperCap);
  const eligibleAsks = orderbook.asks.filter((l) => l.price <= maxAllowedPrice && l.qty > 0);
  if (eligibleAsks.length === 0) {
    return {
      ok: false,
      reasonCode: 'NO_ELIGIBLE_ASK_DEPTH',
      reason: '허용 슬리피지·상한가 안전 여유 이내 유효 매도 호가가 없습니다.',
    };
  }

  let cumQty = 0;
  let chosenQty = 0;
  let chosenPrice = eligibleAsks[0].price;

  for (const level of eligibleAsks) {
    const affordableAtLevel = Math.floor(rawBudget / level.price);
    if (affordableAtLevel <= cumQty) {
      break;
    }
    const nextCum = cumQty + level.qty;
    chosenPrice = level.price;
    chosenQty = Math.min(nextCum, affordableAtLevel);
    cumQty = nextCum;
    if (cumQty >= affordableAtLevel) {
      break;
    }
  }

  const minOneShareLimitBudget = computeMinOneShareRequiredBudget({
    buyOrderMode: 'marketable_limit',
    kind,
    observedPrice: eligibleAsks[0].price,
  });
  if (rawBudget < minOneShareLimitBudget || chosenQty < 1) {
    return {
      ok: false,
      reasonCode: 'INSUFFICIENT_BUDGET_FOR_1_SHARE',
      reason: '가용 예산으로 매도1호가 1주를 매수할 수 없습니다.',
    };
  }

  const power = await fetchBuyingPower(code, chosenPrice);
  const cappedQty = Math.min(chosenQty, power.qty, Math.floor(power.cash / chosenPrice));
  if (cappedQty < 1) {
    return {
      ok: false,
      reasonCode: 'INSUFFICIENT_BUYING_POWER',
      reason: '미수 없는 매수 가능 수량·현금이 부족합니다.',
    };
  }

  // 수량이 축소된 경우 해당 수량을 덮는 최소 매도 호가 단계로 가격을 재정렬
  let coverCum = 0;
  let finalPrice = chosenPrice;
  for (const level of eligibleAsks) {
    coverCum += level.qty;
    if (coverCum >= cappedQty) {
      finalPrice = level.price;
      break;
    }
  }

  const expectedTick = krxTickSize(finalPrice, kind);
  if (finalPrice % expectedTick !== 0) {
    return {
      ok: false,
      reasonCode: 'TICK_UNIT_MISMATCH',
      reason: '산출된 매수 지정가가 KRX 호가단위와 일치하지 않습니다.',
    };
  }

  return {
    ok: true,
    order: {
      code,
      side: 'buy',
      qty: cappedQty,
      price: finalPrice,
      requestId: randomUUID(),
    },
    valuationPrice: finalPrice,
    ...(check.ask1.price > check.bid1.price && check.ask1.qty > 0 && check.bid1.qty > 0
      ? { bestAsk1: check.ask1.price, bestMidPrice: (check.ask1.price + check.bid1.price) / 2 }
      : {}),
    tranche: false,
    remainingAfterOrder: 0,
    reason: `즉시체결 지정가 매수(${cappedQty}주 @ ${finalPrice}원 · 1호가 ${check.ask1.price}원)`,
  };
}

export interface SellPlanningParams {
  code: string;
  kind: 'stock' | 'etf';
  intent: Exclude<PaperAutopilotOrderIntent, 'entry'>;
  policy: PaperAutopilotPolicy;
  risk: Risk;
  quote: KisQuote;
  orderbook?: KisOrderbook;
  nowMs: number;
  sellableQty: number;
}

/**
 * 보호 매도(`protective_exit` — 시장가 기본 + 1회 한도 초과 시 분할 청산) 및
 * 익절·일반 규칙 매도(`take_profit_exit` / `rule_exit` — 매수호가 깊이 확인 즉시체결 지정가 + 분할 청산)를 계획한다.
 */
export function planAutopilotSellOrder(params: SellPlanningParams): PlannedExecutionResult {
  const { code, kind, intent, policy, risk, quote, orderbook, nowMs, sellableQty } = params;

  if (!Number.isSafeInteger(sellableQty) || sellableQty < 1) {
    return { ok: false, reasonCode: 'NO_SELLABLE_SHARES', reason: '매도 가능한 보유 수량이 없습니다.' };
  }
  if (quote.stopped) {
    return { ok: false, reasonCode: 'TRADING_HALTED', reason: '거래정지 종목은 매도할 수 없습니다.' };
  }
  if (quote.liquidation !== false) {
    return { ok: false, reasonCode: 'LIQUIDATION', reason: '정리매매 또는 상태 미확인 종목은 자율 매도를 보류합니다.' };
  }
  if (!isValidQuotePriceBand(quote)) {
    return { ok: false, reasonCode: 'QUOTE_STALE_OR_INVALID', reason: '현재가 상하한 범위를 확인할 수 없습니다.' };
  }

  const effectiveMaxOrder = Math.min(policy.maxOrderAmount, risk.maxOrder);
  if (!Number.isFinite(effectiveMaxOrder) || effectiveMaxOrder <= 0) {
    return {
      ok: false,
      reasonCode: 'INVALID_MAX_ORDER',
      reason: '1회 주문 한도가 유효하지 않아 자율 매도를 보류합니다.',
    };
  }

  // 1) 보호 매도(손절 · ATR 추적손절): 시장가(orderType: 'market', price: 0) 기본 + 이중 상한(정책 보호청산 한도 + 전역 상한가 한도) 기반 청산 계획
  if (intent === 'protective_exit') {
    const protectiveCaps = resolveProtectiveMarketSellCaps(policy, risk);
    if (
      !Number.isFinite(protectiveCaps.effectiveMaxOrder) ||
      protectiveCaps.effectiveMaxOrder <= 0 ||
      !Number.isFinite(protectiveCaps.effectiveMaxPosition) ||
      protectiveCaps.effectiveMaxPosition <= 0 ||
      !Number.isFinite(protectiveCaps.effectiveProtectiveMaxOrder) ||
      protectiveCaps.effectiveProtectiveMaxOrder <= 0 ||
      !Number.isFinite(protectiveCaps.globalUpperOrderCap) ||
      protectiveCaps.globalUpperOrderCap <= 0
    ) {
      return {
        ok: false,
        reasonCode: 'INVALID_MAX_ORDER',
        reason: '보호청산 한도가 유효하지 않아 자율 매도를 보류합니다.',
      };
    }

    const bookInspection = inspectProtectiveOrderbook({
      code,
      quote,
      orderbook,
      nowMs,
    });
    const validProtectiveBid1 = bookInspection.validBestBid1;
    const validProtectiveMidPrice = bookInspection.validBestMidPrice;

    const { valuationPrice, source: valuationSource } =
      resolveProtectiveMarketSellValuationPrice(quote, bookInspection.valuationBid1Input);
    if (
      !isPositiveSafeInteger(valuationPrice) ||
      valuationPrice < quote.price ||
      !isPositiveSafeInteger(quote.upper)
    ) {
      return {
        ok: false,
        reasonCode: 'QUOTE_STALE_OR_INVALID',
        reason: '보호매도 시장가 평가 단가를 확정할 수 없습니다.',
      };
    }

    const maxByPolicyValuation = Math.floor(
      protectiveCaps.effectiveProtectiveMaxOrder / valuationPrice,
    );
    const maxByGlobalUpper = Math.floor(protectiveCaps.globalUpperOrderCap / quote.upper);
    const maxAllowedNormalQty = Math.min(maxByPolicyValuation, maxByGlobalUpper);

    if (Number.isSafeInteger(maxAllowedNormalQty) && maxAllowedNormalQty >= 1) {
      const trancheQty = Math.min(sellableQty, maxAllowedNormalQty);
      const tranche = trancheQty < sellableQty;
      return {
        ok: true,
        order: {
          code,
          side: 'sell',
          qty: trancheQty,
          price: 0,
          orderType: 'market',
          requestId: randomUUID(),
        },
        valuationPrice,
        valuationSource,
        effectiveProtectiveMaxOrder: protectiveCaps.effectiveProtectiveMaxOrder,
        ...(validProtectiveBid1 !== undefined ? { bestBid1: validProtectiveBid1 } : {}),
        ...(validProtectiveMidPrice !== undefined ? { bestMidPrice: validProtectiveMidPrice } : {}),
        tranche,
        remainingAfterOrder: sellableQty - trancheQty,
        reason: formatProtectiveMarketSellReason({
          qty: trancheQty,
          sellableQty,
          valuationPrice,
          valuationSource,
          effectiveProtectiveMaxOrder: protectiveCaps.effectiveProtectiveMaxOrder,
          globalUpperOrderCap: protectiveCaps.globalUpperOrderCap,
          quoteUpperPrice: quote.upper,
          singleShareExemptionApplied: false,
        }),
      };
    }

    // 1주 정책 평가액 > effectiveProtectiveMaxOrder 또는 1주 상한가 > risk.maxOrder여서 일반 분할이 불가능한 초고가주는
    // 지정가 호가 게이트(bid1 < quote.price / 스프레드 확대)로 손절이 불발되지 않도록 정확히 1주씩 시장가 청산을 허용한다.
    const tranche = sellableQty > 1;
    return {
      ok: true,
      order: {
        code,
        side: 'sell',
        qty: 1,
        price: 0,
        orderType: 'market',
        requestId: randomUUID(),
      },
      valuationPrice,
      valuationSource,
      effectiveProtectiveMaxOrder: protectiveCaps.effectiveProtectiveMaxOrder,
      ...(validProtectiveBid1 !== undefined ? { bestBid1: validProtectiveBid1 } : {}),
      ...(validProtectiveMidPrice !== undefined ? { bestMidPrice: validProtectiveMidPrice } : {}),
      tranche,
      remainingAfterOrder: sellableQty - 1,
      singleShareLiquidationOverride: true,
      reason: formatProtectiveMarketSellReason({
        qty: 1,
        sellableQty,
        valuationPrice,
        valuationSource,
        effectiveProtectiveMaxOrder: protectiveCaps.effectiveProtectiveMaxOrder,
        globalUpperOrderCap: protectiveCaps.globalUpperOrderCap,
        quoteUpperPrice: quote.upper,
        singleShareExemptionApplied: true,
      }),
    };
  }

  // 2) 익절 · 일반 규칙 청산: bids 깊이 확인 즉시체결 지정가 + 1회 한도 초과 시 분할 청산
  if (!orderbook) {
    return { ok: false, reasonCode: 'ORDERBOOK_REQUIRED', reason: '지정가 청산에는 실시간 호가창이 필요합니다.' };
  }
  const check = validateOrderbookForExecution({
    orderbook,
    quote,
    kind,
    policy,
    nowMs,
    side: 'sell',
    maxQuoteAgeMs: MAX_SELL_QUOTE_AGE_MS,
  });
  if (!check.ok) {
    return { ok: false, reasonCode: check.reasonCode, reason: check.reason };
  }

  const minSlippagePrice = stepDownKrxTicks(check.bid1.price, policy.maxSlippageTicks, kind);
  const minAllowedBidPrice = Math.max(quote.lower, minSlippagePrice);
  const eligibleBids = orderbook.bids.filter((l) => l.price >= minAllowedBidPrice && l.qty > 0);
  const displayedBidQty = eligibleBids.reduce((sum, l) => sum + l.qty, 0);
  if (displayedBidQty < 1) {
    return {
      ok: false,
      reasonCode: 'NO_ELIGIBLE_BID_DEPTH',
      reason: '허용 슬리피지 이내 유효 매수 호가가 없습니다.',
    };
  }

  const maxByOrderCap = Math.floor(effectiveMaxOrder / check.bid1.price);
  const singleShareCapExempt = maxByOrderCap < 1;
  const targetQty = singleShareCapExempt ? 1 : Math.min(sellableQty, displayedBidQty, maxByOrderCap);
  if (!Number.isSafeInteger(targetQty) || targetQty < 1) {
    return {
      ok: false,
      reasonCode: 'INVALID_TARGET_QTY',
      reason: '산출된 청산 주문 수량이 1주 미만이어서 자율 매도를 보류합니다.',
    };
  }

  let cumQty = 0;
  let limitPrice = eligibleBids[0].price;
  for (const level of eligibleBids) {
    cumQty += level.qty;
    limitPrice = level.price;
    if (cumQty >= targetQty) break;
  }

  const tranche = targetQty < sellableQty;
  return {
    ok: true,
    order: {
      code,
      side: 'sell',
      qty: targetQty,
      price: limitPrice,
      requestId: randomUUID(),
    },
    valuationPrice: limitPrice,
    ...(check.ask1.price > check.bid1.price && check.ask1.qty > 0 && check.bid1.qty > 0
      ? { bestBid1: check.bid1.price, bestMidPrice: (check.ask1.price + check.bid1.price) / 2 }
      : {}),
    tranche,
    remainingAfterOrder: sellableQty - targetQty,
    ...(singleShareCapExempt ? { singleShareLiquidationOverride: true } : {}),
    reason: singleShareCapExempt
      ? tranche
        ? `즉시체결 지정가 분할 매도(1/${sellableQty}주 @ ${limitPrice}원 > 1회 한도 ${effectiveMaxOrder}원 · ${SINGLE_SHARE_LIQUIDATION_CAP_EXEMPTION_NOTE})`
        : `즉시체결 지정가 전량 매도(1주 @ ${limitPrice}원 > 1회 한도 ${effectiveMaxOrder}원 · ${SINGLE_SHARE_LIQUIDATION_CAP_EXEMPTION_NOTE})`
      : tranche
        ? `즉시체결 지정가 분할 매도(${targetQty}/${sellableQty}주 @ ${limitPrice}원)`
        : `즉시체결 지정가 전량 매도(${targetQty}주 @ ${limitPrice}원)`,
  };
}
