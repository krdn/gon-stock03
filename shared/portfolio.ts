import type { Connection } from './model.ts';
import {
  AUTOPILOT_LIVE_WS_STALE_HOLDING_MS,
  type PaperAutopilotSnapshot,
} from './paper-autopilot.ts';

type Holding = NonNullable<Connection['balance']>['positions'][number];
type BalanceLike = Pick<
  NonNullable<Connection['balance']>,
  'cash' | 'settlementCash' | 'nextDayCash'
>;

/** KIS 잔고의 D+0 예수금 · D+2 가수도정산금 · 주문 가용 현금 분해 결과. */
export interface KisCashBreakdown {
  /** 화면 합계 및 표시 기준 현금(`settlementCash`가 유한 숫자이면 0·음수 포함 채택, `undefined`일 때만 `cash` 폴백). */
  effectiveCash: number;
  /** KIS D+0 예수금(`dnca_tot_amt`). */
  depositCash: number;
  /** KIS D+2 가수도정산금(`prvs_rcdl_excc_amt`, 유한 숫자일 때만 설정 · 음수 가능). */
  settlementCash: number | undefined;
  /** KIS D+1 익일정산금(`nxdy_excc_amt`, 유한 숫자일 때만 설정 · 음수 가능). */
  nextDayCash: number | undefined;
  /** `settlementCash`가 유한 숫자로 제공되었는지 여부(`0원`·음수 포함 `true`). */
  hasSettlementCash: boolean;
  /** 주문 가용 현금(`server/autopilot/tradable-cash.ts` 규약과 동일하게 음수는 0원으로 클램프). */
  tradableCash: number;
  /** D+2 정산예정금이 음수(미수·정산 부족)인지 여부. */
  isSettlementDeficit: boolean;
  /** 기준 현금 출처(`settlement`: D+2 확정, `dnca_fallback`: D+0 폴백). */
  source: 'settlement' | 'dnca_fallback';
}

/**
 * KIS 잔고 스냅샷에서 D+2 가수도정산금(`settlementCash`)과 D+0 예수금(`cash`)의 관계를 분해한다.
 * - `typeof settlementCash === 'number' && Number.isFinite(settlementCash)`일 때만 `0원`·음수를 포함한 유효 D+2 정산금으로 채택한다.
 * - `settlementCash === undefined`(미제공)일 때만 기존 `balance.cash`(D+0 예수금)로 하위 호환 폴백한다.
 * - 주문 가용 현금(`tradableCash`)은 `0원` 하한으로 클램프하되, 화면 표시용 `effectiveCash`/`settlementCash`는 음수를 은닉하지 않는다.
 */
export function resolveKisCashBreakdown(balance: BalanceLike): KisCashBreakdown {
  const depositCash = Number.isFinite(balance.cash) ? balance.cash : 0;
  const settlementCash =
    typeof balance.settlementCash === 'number' && Number.isFinite(balance.settlementCash)
      ? balance.settlementCash
      : undefined;
  const nextDayCash =
    typeof balance.nextDayCash === 'number' && Number.isFinite(balance.nextDayCash)
      ? balance.nextDayCash
      : undefined;

  if (settlementCash !== undefined) {
    return {
      effectiveCash: settlementCash,
      depositCash,
      settlementCash,
      nextDayCash,
      hasSettlementCash: true,
      tradableCash: settlementCash < 0 ? 0 : settlementCash,
      isSettlementDeficit: settlementCash < 0,
      source: 'settlement',
    };
  }

  // `settlementCash`가 비유한 숫자(NaN/Infinity)로 잘못 전달된 경우 미수 방어 차원에서 가용 현금은 0으로 보수 클램프한다.
  const hasInvalidSettlement = balance.settlementCash !== undefined;
  return {
    effectiveCash: depositCash,
    depositCash,
    settlementCash: undefined,
    nextDayCash,
    hasSettlementCash: false,
    tradableCash: hasInvalidSettlement ? 0 : Math.max(0, depositCash),
    isSettlementDeficit: false,
    source: 'dnca_fallback',
  };
}

/** 종목별 현재가 적용 출처(`ws`: 신선한 자율 WS 실시간가, `rest`: KIS REST 스냅샷). */
export type PortfolioPriceSource = 'ws' | 'rest';

/** 포트폴리오 전체의 실시간가 적용 요약 상태. */
export type PortfolioPriceFeedMode = 'ws_all' | 'ws_partial' | 'rest';

/** 가격 출처 메타데이터가 부착된 보유종목 행. */
export interface LiveWsOverlayPosition extends Holding {
  priceSource: PortfolioPriceSource;
  wsPriceObservedAt?: string;
}

/** KIS 보유종목에 자율 WS 실시간가를 오버라이드한 결과. */
export interface KisLiveWsOverlayResult {
  positions: LiveWsOverlayPosition[];
  /** 양수 보유종목 중 WS 실시간가가 적용된 종목 수. */
  wsAppliedCount: number;
  /** 양수 보유종목 전체 수. */
  activePositionCount: number;
  /** 전체 적용 상태(`ws_all` | `ws_partial` | `rest`). */
  feedMode: PortfolioPriceFeedMode;
  /** 종목 코드별 가격 출처 맵. */
  sourceByCode: ReadonlyMap<string, PortfolioPriceSource>;
}

/**
 * 자율 모의매매(`autopilot`)의 신선한 WS 실시간가를 KIS REST 잔고 보유종목에 엄격한 조건 하에 오버라이드한다.
 * 아래 5가지 조건을 모두 충족하는 종목만 WS 실시간가를 적용하며, 하나라도 미충족 시 REST 스냅샷으로 폴백(Fail-Closed)한다.
 * 1. `autopilot.armed === true && autopilot.wsMode === 'live_ws' && autopilot.session.wsOwned === true`
 * 2. `autopilot.phase !== 'post_close_done' && autopilot.phase !== 'halted'`
 * 3. 해당 종목 코드가 `autopilot.session.subscribedCodes`에 포함됨
 * 4. `autopilot.positions`의 해당 종목 `currentPrice`가 유한 양수
 * 5. 서버 단조 시계(`serverNowMs`) 기준 `lastPriceObservedAt`이 `staleMs`(기본 30초) 이내이고 `balanceLastSuccessAt`보다 역행하지 않음
 */
export function applyKisLiveWsPrices(
  positions: readonly Holding[],
  autopilot: PaperAutopilotSnapshot | undefined | null,
  serverNowMs: number,
  balanceLastSuccessAt: string | null | undefined,
  staleMs: number = AUTOPILOT_LIVE_WS_STALE_HOLDING_MS,
): KisLiveWsOverlayResult {
  const sourceByCode = new Map<string, PortfolioPriceSource>();
  const activePositionCount = positions.filter((p) => p.qty > 0).length;

  const fallbackAll = (): KisLiveWsOverlayResult => {
    const restPositions: LiveWsOverlayPosition[] = positions.map((p) => {
      if (p.qty > 0) sourceByCode.set(p.code, 'rest');
      return { ...p, priceSource: 'rest' };
    });
    return {
      positions: restPositions,
      wsAppliedCount: 0,
      activePositionCount,
      feedMode: 'rest',
      sourceByCode,
    };
  };

  if (
    typeof serverNowMs !== 'number' ||
    !Number.isFinite(serverNowMs) ||
    !Number.isFinite(staleMs) ||
    staleMs <= 0
  ) {
    return fallbackAll();
  }

  if (
    !autopilot ||
    autopilot.armed !== true ||
    autopilot.wsMode !== 'live_ws' ||
    autopilot.session?.wsOwned !== true ||
    autopilot.phase === 'post_close_done' ||
    autopilot.phase === 'halted'
  ) {
    return fallbackAll();
  }

  // `balanceLastSuccessAt`이 제공되었으나 파싱 불가능한 문자열이면 역행 비교를 신뢰할 수 없으므로 Fail-Closed 처리한다.
  let restSuccessMs: number | null = null;
  if (typeof balanceLastSuccessAt === 'string' && balanceLastSuccessAt.trim().length > 0) {
    const parsed = Date.parse(balanceLastSuccessAt);
    if (!Number.isFinite(parsed)) {
      return fallbackAll();
    }
    restSuccessMs = parsed;
  }

  const subscribedSet = new Set(autopilot.session.subscribedCodes);
  const autopilotPosByCode = new Map(autopilot.positions.map((pos) => [pos.code, pos]));

  let wsAppliedCount = 0;
  const overlaid: LiveWsOverlayPosition[] = positions.map((pos) => {
    if (pos.qty <= 0) {
      return { ...pos, priceSource: 'rest' };
    }
    const apPos = subscribedSet.has(pos.code) ? autopilotPosByCode.get(pos.code) : undefined;
    const wsPrice = apPos?.currentPrice;
    const obsAt = apPos?.lastPriceObservedAt;
    const obsMs = typeof obsAt === 'string' && obsAt.trim().length > 0 ? Date.parse(obsAt) : NaN;
    const ageMs = Number.isFinite(obsMs) ? serverNowMs - obsMs : NaN;

    const validWs =
      typeof wsPrice === 'number' &&
      Number.isFinite(wsPrice) &&
      wsPrice > 0 &&
      Number.isFinite(ageMs) &&
      ageMs >= 0 &&
      ageMs <= staleMs &&
      (restSuccessMs === null || obsMs >= restSuccessMs);

    if (validWs) {
      wsAppliedCount += 1;
      sourceByCode.set(pos.code, 'ws');
      return {
        ...pos,
        price: wsPrice,
        priceSource: 'ws',
        wsPriceObservedAt: obsAt,
      };
    }

    sourceByCode.set(pos.code, 'rest');
    return { ...pos, priceSource: 'rest' };
  });

  const feedMode: PortfolioPriceFeedMode =
    wsAppliedCount === 0
      ? 'rest'
      : wsAppliedCount === activePositionCount && activePositionCount > 0
        ? 'ws_all'
        : 'ws_partial';

  return {
    positions: overlaid,
    wsAppliedCount,
    activePositionCount,
    feedMode,
    sourceByCode,
  };
}

/**
 * 보유 현금과 보유종목 목록으로부터 평가액·평가손익·총자산·자산 비중을 일관 산출한다.
 * - 현재가 누락(`price === null` 또는 `<= 0`) 종목이 1건이라도 있으면 합계·손익·비중을 `null`(Fail-Closed)로 유지한다.
 * - 현금이 음수(`cash < 0`, 예: D+2 미수·정산 부족)이거나 총자산이 `<= 0`이면 음수 비중·100% 초과 비중·도넛 SVG 왜곡을 막기 위해 모든 비중을 `null`로 보류한다.
 */
export function portfolioValue<T extends Holding>(cash: number, holdings: readonly T[]) {
  const positions = holdings.filter(p => p.qty > 0).map(p => {
    const value = p.price !== null && p.price > 0 ? p.price * p.qty : null;
    return { ...p, value, profit: value === null ? null : value - p.average * p.qty };
  });
  const unpriced = positions.filter(p => p.value === null).length;
  const invested = unpriced ? null : positions.reduce((sum, p) => sum + p.value!, 0);
  const profit = unpriced ? null : positions.reduce((sum, p) => sum + p.profit!, 0);
  const total = invested === null ? null : cash + invested;
  const weightsValid =
    Number.isFinite(cash) &&
    cash >= 0 &&
    total !== null &&
    Number.isFinite(total) &&
    total > 0;
  const weight = (value: number | null) =>
    weightsValid && value !== null && Number.isFinite(value) && value >= 0
      ? (value / total!) * 100
      : null;
  return {
    cash,
    positions: positions.map(p => ({ ...p, weight: weight(p.value) })),
    unpriced,
    invested,
    profit,
    total,
    cashWeight: weight(cash),
    investedWeight: weight(invested),
  };
}
