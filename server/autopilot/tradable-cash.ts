/**
 * item:570 PR-A2 보완된 설계 B·C 공용 가용현금 헬퍼.
 *
 * - `balance.cash`(`dnca_tot_amt`, D+0 예수금)의 기존 의미는 그대로 보존한다.
 * - 자율 매수 경로(신호북 배분·재클램프·실행 계획·진입 신호·PaperBroker 자율 사전검사)만
 *   `settlementCash`(`prvs_rcdl_excc_amt`, D+2 가수도정산금)를 단일 헬퍼로 일관 사용한다.
 */

/** 가용현금 판정에 필요한 최소 잔고 형태. */
export interface AutopilotTradableCashBalance {
  /** `dnca_tot_amt`(D+0 예수금). 기존 의미 100% 보존. */
  cash: number;
  /** `prvs_rcdl_excc_amt`(D+2 가수도정산금). 누락·파싱 불가 시 `undefined`로 강등된다. */
  settlementCash?: number;
}

/** 자율 가용현금 출처 구분. */
export type AutopilotTradableCashSource = 'settlement' | 'dnca_fallback';

/**
 * `settlementCash`가 유한 숫자로 확정되었는지 판별한다.
 * @param balance 잔고 스냅샷
 * @returns 유한 숫자면 `true`
 */
export function hasConfirmedSettlementCash(
  balance: AutopilotTradableCashBalance | undefined | null,
): boolean {
  return (
    balance !== undefined &&
    balance !== null &&
    typeof balance.settlementCash === 'number' &&
    Number.isFinite(balance.settlementCash)
  );
}

/**
 * 자율 매수 경로 전용 단일 가용현금 헬퍼(Fail-Closed).
 *
 * - `settlementCash`가 유한 숫자이면: 음수는 `0`으로 클램프(절대 D+0 `cash`로 폴백하지 않음 · 미수 차단),
 *   0 이상이면 그대로 반환한다.
 * - `settlementCash === undefined`(누락·파싱 불가 강등)일 때만 `Math.max(0, cash)`로 보수 폴백한다.
 * - `settlementCash`가 숫자 형식이지만 비유한(`NaN`/`Infinity`)이면 미수 위험을 피하기 위해 `0`을 반환한다.
 *
 * @param balance 잔고 스냅샷(`cash`, 선택 `settlementCash`)
 * @returns 자율 매수에 사용할 비음수 가용현금(원)
 */
export function resolveAutopilotTradableCash(
  balance: AutopilotTradableCashBalance | undefined | null,
): number {
  if (!balance) return 0;
  const settlement = balance.settlementCash;
  if (typeof settlement === 'number') {
    if (!Number.isFinite(settlement)) return 0;
    return settlement < 0 ? 0 : settlement;
  }
  if (settlement !== undefined) return 0;
  return Number.isFinite(balance.cash) ? Math.max(0, balance.cash) : 0;
}

/**
 * 가용현금 출처를 반환한다(`settlement`: D+2 확정, `dnca_fallback`: D+0 보수 폴백).
 * @param balance 잔고 스냅샷
 */
export function resolveAutopilotTradableCashSource(
  balance: AutopilotTradableCashBalance | undefined | null,
): AutopilotTradableCashSource {
  return hasConfirmedSettlementCash(balance) ? 'settlement' : 'dnca_fallback';
}

/** 미체결 매수 예약액 계산용 주문 형태(`BrokerOrder` 부분집합). */
export interface OpenBuyReserveOrder {
  brokerId: string;
  side: 'buy' | 'sell';
  price: number;
  remaining: number;
  cancelled: boolean;
}

/**
 * 미체결 매수 예약액(`pendingBuyReserved`)을 계산한다.
 * - 지정가: `price * remaining`
 * - 시장가(`price <= 0`): `knownMarketBuyReserves`(상한가 기준 claim 예약액 비례분)로 100% 차감
 * - 예약액을 확정할 수 없는 시장가 미체결 매수가 1건이라도 있으면 `null`(Fail-Closed)
 *
 * @param orders 미체결 후보 주문 목록
 * @param knownMarketBuyReserves 정규화 brokerId(또는 `req:<requestId>`) → 잔여 예약액
 * @returns 예약액 합계(원) 또는 확정 불가 시 `null`
 */
export function computeOpenBuyReserve(
  orders: readonly OpenBuyReserveOrder[],
  knownMarketBuyReserves?: ReadonlyMap<string, number>,
): number | null {
  let total = 0;
  for (const o of orders) {
    if (o.side !== 'buy' || o.remaining <= 0 || o.cancelled) continue;
    if (o.price > 0) {
      total += o.remaining * o.price;
      continue;
    }
    const known =
      knownMarketBuyReserves?.get(o.brokerId.replace(/^0+(?=\d)/, '')) ??
      knownMarketBuyReserves?.get(o.brokerId);
    if (known === undefined || !Number.isFinite(known) || known <= 0) return null;
    total += Math.ceil(known);
  }
  return total;
}

/** 당일 체결 매수 금액 계산용 주문 형태. */
export interface FilledBuyOrder {
  side: 'buy' | 'sell';
  filled: number;
  price: number;
  fillAmount?: number;
  avgFillPrice?: number;
}

/**
 * 당일 체결 매수 금액 합계를 보수적으로 계산한다(`dnca_tot_amt` 폴백·stale 잔고 구간 차감용).
 * - `fillAmount` → `avgFillPrice * filled` → 지정가 `price * filled` 순으로 확정 금액을 채택한다.
 * - 체결 금액을 확정할 수 없는 시장가 체결이 있으면 `null`(Fail-Closed)을 반환한다.
 *
 * @param orders 당일 주문 목록
 * @returns 체결 매수 금액 합계 또는 확정 불가 시 `null`
 */
export function computeFilledBuyAmount(orders: readonly FilledBuyOrder[]): number | null {
  let total = 0;
  for (const o of orders) {
    if (o.side !== 'buy' || !(o.filled > 0)) continue;
    if (typeof o.fillAmount === 'number' && Number.isFinite(o.fillAmount) && o.fillAmount > 0) {
      total += o.fillAmount;
    } else if (
      typeof o.avgFillPrice === 'number' &&
      Number.isFinite(o.avgFillPrice) &&
      o.avgFillPrice > 0
    ) {
      total += Math.ceil(o.avgFillPrice * o.filled);
    } else if (o.price > 0) {
      total += o.price * o.filled;
    } else {
      return null;
    }
  }
  return total;
}
