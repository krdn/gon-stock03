/**
 * 현물 장부 물리 불변식 단언 시뮬레이터 모듈.
 * - 진입 시 게놈 유효성(validateStrategyGenome)과 유니버스 공통 날짜 격자 100% 정렬을 강제 검증한다.
 * - 매 체결 및 종가 평가 시 비동어반복 현금 보존식·독립 원장(shadow ledger) 대조·자본 일치를 검산해
 *   실제 invariantsVerified / invariantViolationReason으로 기록한다.
 * - 기본 경로(parityMode: false)는 항상 B군 시장 물리(KRX 호가단위·매도세·수수료·스프레드+충격 슬리피지·
 *   최종 체결가 ±30% 가격제한·ADV20 20% 참여율 상한)를 활성화한다.
 * - risk.unconstrained === true 시 A군 선택 리스크 규칙을 전부 우회하고, false 시 15종 가드레일을
 *   단일 및 포트폴리오 전략 모두에 실행·기록한다.
 */
import {
  DEFAULT_FRICTION_CONFIG,
  calcCommission,
  capQtyByAdvParticipation,
  computeFillPriceAndCost,
  computeFrictionVersion,
  isPriceLimitBlocked,
  isWithinKrxPriceLimitBand,
  resolveFrictionConfig,
} from './friction.ts';
import { validateStrategyGenome } from './genome.ts';
import { rollingAdvSeries } from './indicators.ts';
import {
  buildUniverseCaches,
  evaluateBreakoutEntry,
  evaluatePortfolioSignalAt,
  evaluateSingleSignalAt,
  genomeWarmup,
  isBreakoutArmed,
  isPortfolioSignal,
  validateUniverseDateAlignment,
  type AssetIndicatorCache,
} from './signals.ts';
import type {
  AdaptiveGuardrailRule,
  CostBreakdown,
  FrictionConfig,
  GuardrailTriggerEvent,
  OrderSide,
  SimulateOptions,
  SimulationResult,
  StrategyGenomeV1,
  TradeRecord,
  UniverseSeries,
} from './types.ts';

interface PositionBook {
  code: string;
  qty: number;
  /** 수수료 제외 평균 매입 단가(손절 기준가 참조). */
  avgPrice: number;
  /** 미상각 진입 수수료 잔액(원). */
  unamortizedEntryFee: number;
  /** 현재 포지션 에피소드 누적 투입 원가(매수 대금 + 진입 수수료). */
  episodeTotalCostBasis: number;
  /** 현재 포지션 에피소드 누적 실현 손익(진입/청산 수수료·매도세 전부 반영). */
  episodeRealizedPnl: number;
  entryBar: number;
  trailStop?: number;
}

const INVARIANT_EPS = 1e-6;

/** 매도 체결 기록의 realizedPnl 독립 재생 대조 허용 오차(원). */
const REALIZED_PNL_EPS = 1e-2;

/** 현물 장부 불변식 검산 입력. */
export interface SpotLedgerInvariantCheckInput {
  cash: number;
  shadowCash: number;
  prevCash?: number;
  side?: OrderSide;
  qty?: number;
  prevHoldingQty?: number;
  fillPrice?: number;
  notional?: number;
  commission?: number;
  tax?: number;
  positions: ReadonlyMap<string, Pick<PositionBook, 'code' | 'qty' | 'avgPrice'>>;
  shadowPositions: ReadonlyMap<string, number>;
  markPrices: ReadonlyMap<string, number>;
  equity: number;
}

/** 초기 현금과 TradeRecord[]만으로 독립 shadow 원장을 처음부터 재생·재검산하는 입력. */
export interface SpotLedgerReplayInput {
  initialCash: number;
  trades: readonly TradeRecord[];
  expectedCash?: number;
  expectedPositions?: ReadonlyMap<string, number> | Readonly<Record<string, number>>;
  finalMarkPrices?: ReadonlyMap<string, number> | Readonly<Record<string, number>>;
  expectedFinalEquity?: number;
  expectedTotalCommission?: number;
  expectedTotalTax?: number;
  expectedTotalSlippage?: number;
}

/** 현물 장부 불변식 검산 결과. */
export interface SpotLedgerInvariantCheckResult {
  ok: boolean;
  reason?: string;
  replayedCash?: number;
  replayedPositions?: Record<string, number>;
  replayedEquity?: number;
  /** 거래 인덱스별 독립 재생 실현손익(매도 체결만 유한 숫자, 매수는 undefined). */
  replayedTradeRealizedPnls?: (number | undefined)[];
}

function toNumericMap(
  input: ReadonlyMap<string, number> | Readonly<Record<string, number>> | undefined,
): Map<string, number> | undefined {
  if (input === undefined) return undefined;
  if (input instanceof Map) return new Map<string, number>(input);
  const out = new Map<string, number>();
  for (const [k, v] of Object.entries(input)) {
    out.set(k, v);
  }
  return out;
}

/**
 * 시뮬레이터 내부 변수를 신뢰하지 않고 초기 현금(initialCash)과 TradeRecord[]만으로
 * 처음부터 끝까지 독립 shadow 원장(현금·종목별 보유수량·체결별 현금 보존식·총비용·최종 자본)을
 * 재생·재계산하여 불변식 위반 여부를 검산한다.
 */
export function replaySpotLedgerFromTrades(
  input: SpotLedgerReplayInput,
): SpotLedgerInvariantCheckResult {
  if (!Number.isFinite(input.initialCash) || input.initialCash <= 0) {
    return {
      ok: false,
      reason: `독립 원장 재검산 실패: initialCash가 양의 유한 숫자가 아닙니다(${String(input.initialCash)}).`,
    };
  }
  if (!Array.isArray(input.trades)) {
    return { ok: false, reason: '독립 원장 재검산 실패: trades가 배열이 아닙니다.' };
  }

  let replayCash = input.initialCash;
  const replayBook = new Map<
    string,
    { qty: number; avgPrice: number; unamortizedEntryFee: number }
  >();
  const replayedTradeRealizedPnls: (number | undefined)[] = new Array(input.trades.length);
  let replayCommission = 0;
  let replayTax = 0;
  let replaySlippage = 0;

  for (let idx = 0; idx < input.trades.length; idx++) {
    const tr = input.trades[idx];
    const tag = `trades[${idx}](bar=${String(tr?.bar)}, code=${String(tr?.code)})`;
    if (!tr || typeof tr !== 'object') {
      return { ok: false, reason: `독립 원장 재검산 실패(${tag}): 유효한 체결 객체가 아닙니다.` };
    }
    if (typeof tr.code !== 'string' || tr.code.length === 0) {
      return { ok: false, reason: `독립 원장 재검산 실패(${tag}): 종목 코드가 비어 있습니다.` };
    }
    if (!Number.isInteger(tr.qty) || tr.qty <= 0) {
      return { ok: false, reason: `독립 원장 재검산 실패(${tag}): 수량이 양의 정수가 아닙니다(${String(tr.qty)}).` };
    }
    if (!Number.isFinite(tr.referencePrice) || tr.referencePrice <= 0) {
      return {
        ok: false,
        reason: `독립 원장 재검산 실패(${tag}): 기준가가 양의 유한 숫자가 아닙니다(${String(tr.referencePrice)}).`,
      };
    }
    if (!Number.isFinite(tr.fillPrice) || tr.fillPrice <= 0) {
      return {
        ok: false,
        reason: `독립 원장 재검산 실패(${tag}): 체결 단가가 양의 유한 숫자가 아닙니다(${String(tr.fillPrice)}).`,
      };
    }
    const expectedNotional = tr.fillPrice * tr.qty;
    if (!Number.isFinite(tr.notional) || Math.abs(tr.notional - expectedNotional) > INVARIANT_EPS) {
      return {
        ok: false,
        reason: `독립 원장 재검산 실패(${tag}): 체결 대금 불일치(notional=${String(tr.notional)}, fillPrice*qty=${expectedNotional}).`,
      };
    }
    if (!Number.isInteger(tr.positionAfter) || tr.positionAfter < 0) {
      return {
        ok: false,
        reason: `독립 원장 재검산 실패(${tag}): positionAfter가 음이 아닌 정수가 아닙니다(${String(tr.positionAfter)}).`,
      };
    }
    const c = tr.cost;
    if (
      !c ||
      typeof c !== 'object' ||
      !Number.isFinite(c.commission) ||
      c.commission < 0 ||
      !Number.isFinite(c.tax) ||
      c.tax < 0 ||
      !Number.isFinite(c.slippage) ||
      c.slippage < 0 ||
      !Number.isFinite(c.totalCost) ||
      c.totalCost < 0 ||
      !Number.isFinite(c.impactBps) ||
      c.impactBps < 0 ||
      !Number.isFinite(c.spreadBps) ||
      c.spreadBps < 0
    ) {
      return {
        ok: false,
        reason: `독립 원장 재검산 실패(${tag}): 비용/마찰 필드가 비유한이거나 음수입니다.`,
      };
    }
    if (Math.abs(c.commission + c.tax + c.slippage - c.totalCost) > INVARIANT_EPS) {
      return {
        ok: false,
        reason: `독립 원장 재검산 실패(${tag}): 비용 합계 불일치(sum=${c.commission + c.tax + c.slippage}, totalCost=${c.totalCost}).`,
      };
    }

    const prevBook = replayBook.get(tr.code) ?? { qty: 0, avgPrice: 0, unamortizedEntryFee: 0 };
    const prevHeld = prevBook.qty;
    const prevCash = replayCash;
    if (tr.side === 'buy') {
      if (c.tax > INVARIANT_EPS) {
        return {
          ok: false,
          reason: `독립 원장 재검산 실패(${tag}): 매수 체결에 매도세(${c.tax})가 기록되었습니다.`,
        };
      }
      if (tr.realizedPnl !== undefined) {
        return {
          ok: false,
          reason: `독립 원장 재검산 실패(${tag}): 매수 체결에 realizedPnl(${String(tr.realizedPnl)})이 기록되었습니다.`,
        };
      }
      const outlay = tr.notional + c.commission;
      if (outlay > prevCash + INVARIANT_EPS) {
        return {
          ok: false,
          reason: `독립 원장 재검산 실패(${tag}): 매수 총액(${outlay})이 가용 현금(${prevCash})을 초과했습니다.`,
        };
      }
      const nextCash = prevCash - outlay;
      replayCash = nextCash < 0 && nextCash >= -1e-9 ? 0 : nextCash;
      const nextHeld = prevHeld + tr.qty;
      if (tr.positionAfter !== nextHeld) {
        return {
          ok: false,
          reason: `독립 원장 재검산 실패(${tag}): 매수 후 보유 수량 불일치(recorded=${tr.positionAfter}, expected=${nextHeld}).`,
        };
      }
      const nextAvgPrice =
        prevHeld === 0
          ? tr.fillPrice
          : (prevHeld * prevBook.avgPrice + tr.notional) / nextHeld;
      const nextEntryFee = prevBook.unamortizedEntryFee + c.commission;
      replayBook.set(tr.code, {
        qty: nextHeld,
        avgPrice: nextAvgPrice,
        unamortizedEntryFee: nextEntryFee,
      });
      replayedTradeRealizedPnls[idx] = undefined;
    } else if (tr.side === 'sell') {
      if (tr.qty > prevHeld) {
        return {
          ok: false,
          reason: `독립 원장 재검산 실패(${tag}): 공매도 위반(매도 수량=${tr.qty} > 보유 수량=${prevHeld}).`,
        };
      }
      const proceeds = tr.notional - c.commission - c.tax;
      const allocatedEntryFee =
        tr.qty === prevHeld
          ? prevBook.unamortizedEntryFee
          : prevBook.unamortizedEntryFee * (tr.qty / prevHeld);
      const expectedCostBasis = prevBook.avgPrice * tr.qty + allocatedEntryFee;
      const expectedRealizedPnl = proceeds - expectedCostBasis;
      if (
        tr.realizedPnl === undefined ||
        !Number.isFinite(tr.realizedPnl) ||
        Math.abs(tr.realizedPnl - expectedRealizedPnl) > REALIZED_PNL_EPS
      ) {
        return {
          ok: false,
          reason: `독립 원장 재검산 실패(${tag}): 매도 실현손익(realizedPnl) 불일치(recorded=${String(tr.realizedPnl)}, expected=${expectedRealizedPnl}).`,
        };
      }

      replayCash = prevCash + proceeds;
      const nextHeld = prevHeld - tr.qty;
      if (tr.positionAfter !== nextHeld) {
        return {
          ok: false,
          reason: `독립 원장 재검산 실패(${tag}): 매도 후 보유 수량 불일치(recorded=${tr.positionAfter}, expected=${nextHeld}).`,
        };
      }
      if (nextHeld === 0) {
        replayBook.set(tr.code, { qty: 0, avgPrice: 0, unamortizedEntryFee: 0 });
      } else {
        replayBook.set(tr.code, {
          qty: nextHeld,
          avgPrice: prevBook.avgPrice,
          unamortizedEntryFee: Math.max(0, prevBook.unamortizedEntryFee - allocatedEntryFee),
        });
      }
      replayedTradeRealizedPnls[idx] = expectedRealizedPnl;
    } else {
      return {
        ok: false,
        reason: `독립 원장 재검산 실패(${tag}): 허용되지 않은 side('${String(tr.side)}')입니다.`,
      };
    }

    if (!Number.isFinite(replayCash) || replayCash < -INVARIANT_EPS) {
      return {
        ok: false,
        reason: `독립 원장 재검산 실패(${tag}): 체결 후 현금이 음수(${replayCash})가 되었습니다.`,
      };
    }

    replayCommission += c.commission;
    replayTax += c.tax;
    replaySlippage += c.slippage;
  }

  if (
    input.expectedTotalCommission !== undefined &&
    (!Number.isFinite(input.expectedTotalCommission) ||
      Math.abs(replayCommission - input.expectedTotalCommission) > INVARIANT_EPS)
  ) {
    return {
      ok: false,
      reason: `독립 원장 재검산 실패: 누적 수수료 불일치(replayed=${replayCommission}, expected=${String(input.expectedTotalCommission)}).`,
    };
  }
  if (
    input.expectedTotalTax !== undefined &&
    (!Number.isFinite(input.expectedTotalTax) ||
      Math.abs(replayTax - input.expectedTotalTax) > INVARIANT_EPS)
  ) {
    return {
      ok: false,
      reason: `독립 원장 재검산 실패: 누적 매도세 불일치(replayed=${replayTax}, expected=${String(input.expectedTotalTax)}).`,
    };
  }
  if (
    input.expectedTotalSlippage !== undefined &&
    (!Number.isFinite(input.expectedTotalSlippage) ||
      Math.abs(replaySlippage - input.expectedTotalSlippage) > INVARIANT_EPS)
  ) {
    return {
      ok: false,
      reason: `독립 원장 재검산 실패: 누적 슬리피지 불일치(replayed=${replaySlippage}, expected=${String(input.expectedTotalSlippage)}).`,
    };
  }

  if (
    input.expectedCash !== undefined &&
    (!Number.isFinite(input.expectedCash) || Math.abs(replayCash - input.expectedCash) > INVARIANT_EPS)
  ) {
    return {
      ok: false,
      reason: `독립 원장 재검산 실패: 최종 현금 불일치(replayed=${replayCash}, expected=${String(input.expectedCash)}).`,
    };
  }

  const expectedPosMap = toNumericMap(input.expectedPositions);
  if (expectedPosMap !== undefined) {
    const allCodes = new Set<string>([...replayBook.keys(), ...expectedPosMap.keys()]);
    for (const code of allCodes) {
      const rq = replayBook.get(code)?.qty ?? 0;
      const eq = expectedPosMap.get(code) ?? 0;
      if (!Number.isInteger(eq) || eq < 0 || rq !== eq) {
        return {
          ok: false,
          reason: `독립 원장 재검산 실패: 최종 보유 수량 불일치(${code}: replayed=${rq}, expected=${String(eq)}).`,
        };
      }
    }
  }

  const replayedPositionsObj: Record<string, number> = {};
  for (const [code, book] of replayBook) {
    if (book.qty > 0) replayedPositionsObj[code] = book.qty;
  }

  let replayedEquity: number | undefined;
  const markMap = toNumericMap(input.finalMarkPrices);
  if (markMap !== undefined) {
    let marketValue = 0;
    for (const [code, book] of replayBook) {
      const q = book.qty;
      if (q <= 0) continue;
      const px = markMap.get(code);
      if (px === undefined || !Number.isFinite(px) || px <= 0) {
        return {
          ok: false,
          reason: `독립 원장 재검산 실패: 최종 보유 종목(${code})의 평가 단가가 누락되었거나 무효입니다.`,
        };
      }
      marketValue += q * px;
    }
    replayedEquity = replayCash + marketValue;
    if (
      input.expectedFinalEquity !== undefined &&
      (!Number.isFinite(input.expectedFinalEquity) ||
        Math.abs(input.expectedFinalEquity - replayedEquity) > INVARIANT_EPS)
    ) {
      return {
        ok: false,
        reason: `독립 원장 재검산 실패: 최종 자본 불일치(replayed=${replayedEquity}, expected=${String(input.expectedFinalEquity)}).`,
      };
    }
  } else if (input.expectedFinalEquity !== undefined && Object.keys(replayedPositionsObj).length === 0) {
    replayedEquity = replayCash;
    if (
      !Number.isFinite(input.expectedFinalEquity) ||
      Math.abs(input.expectedFinalEquity - replayCash) > INVARIANT_EPS
    ) {
      return {
        ok: false,
        reason: `독립 원장 재검산 실패: 무포지션 최종 자본 불일치(replayedCash=${replayCash}, expected=${String(input.expectedFinalEquity)}).`,
      };
    }
  }

  return {
    ok: true,
    replayedCash: replayCash,
    replayedPositions: replayedPositionsObj,
    replayedTradeRealizedPnls,
    ...(replayedEquity !== undefined ? { replayedEquity } : {}),
  };
}

/**
 * 현물 장부 불변식 검산기:
 * 1) SimulationResult 또는 SpotLedgerReplayInput 전달 시 초기 현금과 TradeRecord[]만으로
 *    독립 shadow 원장을 처음부터 끝까지 재생·재검산한다.
 * 2) 단일 스텝 SpotLedgerInvariantCheckInput 전달 시 매 체결/정산 직후 현금 보존식·원장·자본을 검산한다.
 */
export function verifySpotLedgerInvariants(
  params: SpotLedgerInvariantCheckInput | SpotLedgerReplayInput | SimulationResult,
): SpotLedgerInvariantCheckResult {
  if ('trades' in params) {
    if ('initialCapital' in params) {
      if (params.invariantsVerified !== true || params.invariantViolationReason !== undefined) {
        return {
          ok: false,
          reason: params.invariantViolationReason ?? '시뮬레이션 결과의 invariantsVerified가 false입니다.',
        };
      }
      const hasEndSnapshot =
        params.finalCash !== undefined ||
        params.finalPositions !== undefined ||
        params.finalMarkPrices !== undefined;
      return replaySpotLedgerFromTrades({
        initialCash: params.initialCapital,
        trades: params.trades,
        expectedCash: params.finalCash,
        expectedPositions: params.finalPositions,
        finalMarkPrices: params.finalMarkPrices,
        expectedFinalEquity: hasEndSnapshot ? params.finalEquity : undefined,
        expectedTotalCommission: params.totalCommission,
        expectedTotalTax: params.totalTax,
        expectedTotalSlippage: params.totalSlippage,
      });
    }
    return replaySpotLedgerFromTrades(params);
  }
  if (!Number.isFinite(params.cash) || params.cash < -1e-9) {
    return { ok: false, reason: `현물 장부 불변식 위반: 가용 현금이 음수이거나 비유한입니다(${params.cash}).` };
  }
  if (!Number.isFinite(params.shadowCash) || Math.abs(params.cash - params.shadowCash) > INVARIANT_EPS) {
    return {
      ok: false,
      reason: `현물 장부 불변식 위반: 독립 현금 원장 불일치(cash=${params.cash}, shadowCash=${params.shadowCash}).`,
    };
  }

  if (params.side !== undefined) {
    if (params.qty === undefined || !Number.isInteger(params.qty) || params.qty <= 0) {
      return { ok: false, reason: `현물 장부 불변식 위반: 체결 수량이 양의 정수가 아닙니다(${String(params.qty)}).` };
    }
    if (params.fillPrice === undefined || !Number.isFinite(params.fillPrice) || params.fillPrice <= 0) {
      return { ok: false, reason: `현물 장부 불변식 위반: 체결 단가가 유한 양수가 아닙니다(${String(params.fillPrice)}).` };
    }
    const notional = params.notional ?? 0;
    const expectedNotional = params.fillPrice * params.qty;
    if (!Number.isFinite(notional) || Math.abs(notional - expectedNotional) > INVARIANT_EPS) {
      return {
        ok: false,
        reason: `현물 장부 불변식 위반: 체결 대금 불일치(notional=${notional}, fillPrice*qty=${expectedNotional}).`,
      };
    }
    const commission = params.commission ?? 0;
    const tax = params.tax ?? 0;
    const prevCash = params.prevCash ?? 0;
    const actualCashDelta = params.cash - prevCash;

    if (params.side === 'buy') {
      const spent = notional + commission;
      if (spent > prevCash + 1e-9) {
        return {
          ok: false,
          reason: `현물 장부 불변식 위반: 매수 총액(${spent})이 직전 현금(${prevCash})을 초과했습니다.`,
        };
      }
      const expectedDelta = -(notional + commission);
      if (Math.abs(actualCashDelta - expectedDelta) > INVARIANT_EPS) {
        return {
          ok: false,
          reason: `현물 장부 불변식 위반: 매수 현금 보존식 불일치(delta=${actualCashDelta}, expected=${expectedDelta}).`,
        };
      }
    } else {
      const prevHolding = params.prevHoldingQty ?? 0;
      if (params.qty > prevHolding) {
        return {
          ok: false,
          reason: `현물 장부 불변식 위반: 매도 수량(${params.qty})이 보유 수량(${prevHolding})을 초과했습니다.`,
        };
      }
      const expectedDelta = notional - commission - tax;
      if (Math.abs(actualCashDelta - expectedDelta) > INVARIANT_EPS) {
        return {
          ok: false,
          reason: `현물 장부 불변식 위반: 매도 현금 보존식 불일치(delta=${actualCashDelta}, expected=${expectedDelta}).`,
        };
      }
    }
  }

  let marketValue = 0;
  let shadowMarketValue = 0;
  for (const [code, pos] of params.positions) {
    if (!Number.isInteger(pos.qty) || pos.qty < 0) {
      return { ok: false, reason: `현물 장부 불변식 위반: 보유 수량 손상(${code}=${pos.qty}).` };
    }
    const shadowQty = params.shadowPositions.get(code) ?? 0;
    if (pos.qty !== shadowQty) {
      return {
        ok: false,
        reason: `현물 장부 불변식 위반: 독립 원장 보유 수량 불일치(${code}: book=${pos.qty}, shadow=${shadowQty}).`,
      };
    }
    if (pos.qty === 0) continue;
    const mark = params.markPrices.get(code) ?? pos.avgPrice;
    if (!Number.isFinite(mark) || mark <= 0) {
      return { ok: false, reason: `현물 장부 불변식 위반: 평가 가격 손상(${code}=${mark}).` };
    }
    marketValue += pos.qty * mark;
    shadowMarketValue += shadowQty * mark;
  }

  const expectedEquity = params.cash + marketValue;
  const shadowEquity = params.shadowCash + shadowMarketValue;
  if (
    !Number.isFinite(params.equity) ||
    Math.abs(params.equity - expectedEquity) > INVARIANT_EPS ||
    Math.abs(params.equity - shadowEquity) > INVARIANT_EPS
  ) {
    return {
      ok: false,
      reason: `현물 장부 불변식 위반: 평가 자본 불일치(actual=${params.equity}, expected=${expectedEquity}, shadow=${shadowEquity}).`,
    };
  }

  return { ok: true };
}

/**
 * 레거시 backtestRules 패리티 모드용 정수 수량 계산(server/engine.ts unitsAt과 동일).
 */
function parityUnitsAt(budget: number, price: number, feeBps: number): number {
  if (!Number.isFinite(budget) || budget <= 0 || !Number.isFinite(price) || price <= 0) return 0;
  let units = Math.floor(budget / (price * (1 + feeBps / 10_000)));
  if (units * price + calcCommission(units * price, feeBps) > budget) {
    units -= 1;
  }
  return Math.max(0, units);
}

/**
 * B군 시장 물리(제곱근 충격 슬리피지 + KRX 호가 반올림 + 수수료 + ADV 참여율 상한) 하에서
 * 예산과 ADV 참여율 상한을 절대 초과하지 않는 최대 정수 매수 수량을 이진 탐색으로 구한다.
 */
function affordableUnitsBPhysics(params: {
  budget: number;
  referencePrice: number;
  isEtf: boolean;
  dailyVol: number;
  advNotional: number;
  config: FrictionConfig;
}): number {
  const { budget, referencePrice, isEtf, dailyVol, advNotional, config } = params;
  if (!Number.isFinite(budget) || budget <= 0 || !Number.isFinite(referencePrice) || referencePrice <= 0) {
    return 0;
  }
  let upper = Math.floor(budget / referencePrice);
  if (upper <= 0) return 0;

  if (config.maxAdvParticipation > 0) {
    upper = capQtyByAdvParticipation(upper, referencePrice, advNotional, config.maxAdvParticipation);
    if (upper <= 0) return 0;
  }

  const maxAdvNotional =
    config.maxAdvParticipation > 0 && Number.isFinite(advNotional) && advNotional > 0
      ? advNotional * config.maxAdvParticipation
      : Number.POSITIVE_INFINITY;

  const isFeasible = (qty: number): boolean => {
    const res = computeFillPriceAndCost({
      side: 'buy',
      referencePrice,
      qty,
      isEtf,
      dailyVol,
      advNotional,
      config,
    });
    return res.notional + res.cost.commission <= budget && res.notional <= maxAdvNotional + 1e-6;
  };

  if (isFeasible(upper)) return upper;

  let lo = 0;
  let hi = upper;
  while (lo < hi) {
    const mid = lo + Math.ceil((hi - lo) / 2);
    if (isFeasible(mid)) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/**
 * 과거 종료 에피소드 수익률만으로 Fractional Kelly 비율을 추정한다(미래참조 0).
 */
function estimateFractionalKellyFraction(
  closedReturns: readonly number[],
  lambda: number,
  lookbackTrades: number,
  minFraction: number,
  maxFraction: number,
): number {
  if (closedReturns.length < 5) return Math.min(maxFraction, Math.max(minFraction, 0.25));
  const slice = closedReturns.slice(-lookbackTrades);
  let wins = 0;
  let winSum = 0;
  let lossSum = 0;
  let losses = 0;
  for (const r of slice) {
    if (r > 0) {
      wins += 1;
      winSum += r;
    } else if (r < 0) {
      losses += 1;
      lossSum += -r;
    }
  }
  if (wins === 0 || losses === 0) {
    return wins > 0 ? maxFraction : minFraction;
  }
  const p = wins / slice.length;
  const avgWin = winSum / wins;
  const avgLoss = lossSum / losses;
  const payoffRatio = avgLoss > 0 ? avgWin / avgLoss : 1;
  const kelly = p - (1 - p) / Math.max(1e-6, payoffRatio);
  const scaled = Math.min(0.5, lambda) * Math.max(0, kelly);
  return Math.min(maxFraction, Math.max(minFraction, scaled));
}

function getRulesByKind(rules: readonly AdaptiveGuardrailRule[], kind: AdaptiveGuardrailRule['kind']) {
  return rules.filter((r) => r.kind === kind);
}

/**
 * 전략 게놈을 주어진 유니버스 시계열 위에서 결정론적으로 시뮬레이션한다.
 */
export function simulateStrategy(
  universe: UniverseSeries,
  genome: StrategyGenomeV1,
  options: SimulateOptions,
): SimulationResult {
  const validation = validateStrategyGenome(genome);
  if (!validation.ok) {
    throw new Error(`유효하지 않은 전략 게놈입니다: ${validation.errors.join('; ')}`);
  }

  const initialCapital = options.initialCapital;
  if (!Number.isFinite(initialCapital) || initialCapital <= 0) {
    throw new Error('초기 자본은 양의 유한 숫자여야 합니다.');
  }

  if (
    options.parityExecution !== undefined &&
    options.parityExecution !== 'open' &&
    options.parityExecution !== 'close'
  ) {
    throw new Error(
      `유효하지 않은 parityExecution 옵션입니다(${String(options.parityExecution)}). 'open' 또는 'close'만 허용됩니다.`,
    );
  }
  if (genome.signal.kind === 'volatility_breakout' && options.parityExecution !== undefined) {
    throw new Error(
      `실행 타이밍 비호환: volatility_breakout 신호는 장중 돌파(intraday_breakout) 전용이므로 parityExecution('${options.parityExecution}')과 함께 실행할 수 없습니다.`,
    );
  }

  const parityMode = options.parityMode === true;
  const frictionConfig: FrictionConfig = parityMode
    ? resolveFrictionConfig({
        commissionBps: options.parityFeeBps ?? 1.5,
        halfSpreadBps: options.paritySlippageBps ?? 0,
        etfHalfSpreadBps: options.paritySlippageBps ?? 0,
        impactCoeff: 0,
        applyTickRounding: false,
        applySellTax: false,
        applyPriceLimits: false,
        costMultiplier: 1,
        maxAdvParticipation: 1,
      })
    : resolveFrictionConfig(options.friction);

  const frictionVersion = parityMode
    ? `parity-flat-bps:${options.parityFeeBps ?? 0}:${options.paritySlippageBps ?? 0}`
    : computeFrictionVersion(frictionConfig);

  // 커스텀 advLookback 지정 시에도 B군 마찰 상한에는 항상 ADV20 절대 상한(Math.min(advCustom, adv20))을 병행 강제
  // (frictionConfig 스냅샷은 원본 유지해 평가 단계에서 advLookback !== 20을 FRICTION_RELAXED로도 차단)
  const customAdvLookback =
    Number.isInteger(frictionConfig.advLookback) && frictionConfig.advLookback >= 1
      ? frictionConfig.advLookback
      : DEFAULT_FRICTION_CONFIG.advLookback;

  const portfolioRule = isPortfolioSignal(genome.signal) ? genome.signal : null;
  const effectiveSafeAsset: string | null = portfolioRule
    ? (genome.universe.safeAsset !== undefined ? genome.universe.safeAsset : portfolioRule.safeAsset)
    : (genome.universe.safeAsset ?? null);

  const riskyCodes: string[] = portfolioRule
    ? [...portfolioRule.assets]
    : [...genome.universe.codes];

  const targetCodes: string[] =
    effectiveSafeAsset && !riskyCodes.includes(effectiveSafeAsset)
      ? [...riskyCodes, effectiveSafeAsset]
      : [...riskyCodes];

  // 유니버스 공통 날짜 격자·전 종목 날짜 100% 정렬 검증 후 지표 캐시 생성
  validateUniverseDateAlignment(universe, targetCodes);
  const caches = buildUniverseCaches(universe);
  const assetMetaMap = new Map(universe.assets.map((a) => [a.code, a]));
  const advCacheMap = new Map<string, Map<number, number[]>>();

  const getAdvSeries = (code: string, period: number): readonly number[] => {
    let byPeriod = advCacheMap.get(code);
    if (!byPeriod) {
      byPeriod = new Map<number, number[]>();
      advCacheMap.set(code, byPeriod);
    }
    let arr = byPeriod.get(period);
    if (!arr) {
      const asset = assetMetaMap.get(code);
      arr = asset ? rollingAdvSeries(asset.bars, period) : [];
      byPeriod.set(period, arr);
    }
    return arr;
  };

  /**
   * 인덱스 t 시점의 인과적 ADV(0..t 구간만 참조)를 반환한다.
   * 초기 period 미만 봉에서도 실제 0..t 평균 거래대금을 산출해 ADV 참여율 상한을 일관 적용한다.
   */
  const getEffectiveAdvNotional = (code: string, period: number, t: number): number => {
    if (t < 0) return 0;
    const series = getAdvSeries(code, period);
    const val = series[t];
    if (Number.isFinite(val)) return val;
    const bars = caches.get(code)?.bars;
    if (!bars || bars.length === 0) return 0;
    const end = Math.min(t, bars.length - 1);
    let sum = 0;
    for (let k = 0; k <= end; k++) {
      sum += bars[k].close * bars[k].volume;
    }
    return sum / (end + 1);
  };

  /**
   * B군 마찰 참여율 상한 및 시장 충격 계산용 인과적 ADV(원)를 반환한다.
   * 커스텀 advLookback(예: 60일 또는 1일)을 지정하더라도 유동성 급감 봉에서 장기 평균으로 상한이 부풀려지지 않도록
   * 항상 ADV20 절대 상한 Math.min(advCustom, adv20)을 병행 강제한다.
   */
  const getBPhysicsAdvNotional = (code: string, t: number): number => {
    const adv20 = getEffectiveAdvNotional(code, DEFAULT_FRICTION_CONFIG.advLookback, t);
    if (customAdvLookback === DEFAULT_FRICTION_CONFIG.advLookback) {
      return adv20;
    }
    const advCustom = getEffectiveAdvNotional(code, customAdvLookback, t);
    if (!Number.isFinite(advCustom) || advCustom < 0) return adv20;
    if (!Number.isFinite(adv20) || adv20 <= 0) return 0;
    return Math.min(advCustom, adv20);
  };

  const activeRules: readonly AdaptiveGuardrailRule[] = genome.risk.unconstrained
    ? []
    : genome.risk.rules;

  const hasActiveRegimeBlock = getRulesByKind(activeRules, 'regime_block').length > 0;
  let benchmarkCache: AssetIndicatorCache | undefined;
  if (hasActiveRegimeBlock) {
    const rawBenchCode = universe.benchmarkCode;
    if (typeof rawBenchCode !== 'string' || rawBenchCode.trim().length === 0) {
      throw new Error(
        'regime_block 가드레일이 활성화되어 있으나 universe.benchmarkCode가 지정되지 않았습니다.',
      );
    }
    const foundBench = caches.get(rawBenchCode);
    if (!foundBench || foundBench.bars.length === 0) {
      throw new Error(
        `regime_block 가드레일에 지정된 벤치마크 종목(${rawBenchCode})이 유니버스에 없거나 시계열이 비어 있습니다.`,
      );
    }
    benchmarkCache = foundBench;
  } else {
    const fallbackBenchmarkCode = universe.benchmarkCode ?? targetCodes[0];
    benchmarkCache = caches.get(fallbackBenchmarkCode);
  }

  const totalBars = universe.dates.length;
  const warmupBars = genomeWarmup(genome);
  if (totalBars <= warmupBars) {
    throw new Error(`판정과 다음 봉 체결에 최소 ${warmupBars + 1}봉이 필요합니다(현재 ${totalBars}봉).`);
  }

  const execTiming =
    parityMode && options.parityExecution !== undefined
      ? (options.parityExecution === 'close' ? 'next_close' : 'next_open')
      : genome.execution.timing;
  const useCloseForExec = execTiming === 'next_close';

  const getExecPrice = (code: string, barIdx: number): number =>
    useCloseForExec ? caches.get(code)!.bars[barIdx].close : caches.get(code)!.bars[barIdx].open;

  const positions = new Map<string, PositionBook>();
  const shadowPositions = new Map<string, number>();
  for (const code of targetCodes) {
    positions.set(code, {
      code,
      qty: 0,
      avgPrice: 0,
      unamortizedEntryFee: 0,
      episodeTotalCostBasis: 0,
      episodeRealizedPnl: 0,
      entryBar: -1,
    });
    shadowPositions.set(code, 0);
  }

  let cash = initialCapital;
  let shadowCash = initialCapital;
  let peakEquity = initialCapital;
  let prevDayEquity = initialCapital;
  let totalCommission = 0;
  let totalTax = 0;
  let totalSlippage = 0;
  let evalTotalCommission = 0;
  let evalTotalTax = 0;
  let evalTotalSlippage = 0;
  let blockedByPriceLimit = 0;
  let cappedByAdvParticipation = 0;
  let ruinBreached = false;
  let invariantsVerified = true;
  let invariantViolationReason: string | undefined;
  let consecutiveLosses = 0;
  let cooldownUntilBar = -1;

  const closedTradeReturns: number[] = [];
  const episodePnls: number[] = [];
  const equityCurve: number[] = [];
  const evalDates: string[] = [];
  const dailyReturns: number[] = [];
  const exposureSeries: number[] = [];
  const trades: TradeRecord[] = [];
  const guardrailTriggers: GuardrailTriggerEvent[] = [];

  const evalStart = Math.max(warmupBars, options.evalStartIndex ?? warmupBars);

  const recordInvariantCheck = (result: SpotLedgerInvariantCheckResult): void => {
    if (!result.ok) {
      invariantsVerified = false;
      if (invariantViolationReason === undefined) {
        invariantViolationReason = result.reason;
      }
    }
  };

  const computeCurrentEquity = (
    barIdx: number,
    useOpen = false,
  ): { equity: number; markPrices: Map<string, number> } => {
    const markPrices = new Map<string, number>();
    let invested = 0;
    for (const code of targetCodes) {
      const bar = caches.get(code)!.bars[barIdx];
      const px = useOpen ? bar.open : bar.close;
      markPrices.set(code, px);
      const pos = positions.get(code)!;
      if (pos.qty > 0) invested += pos.qty * px;
    }
    return { equity: cash + invested, markPrices };
  };

  const executeOrder = (params: {
    barIdx: number;
    code: string;
    side: OrderSide;
    qty: number;
    referencePrice: number;
    reason: string;
    markPrices: Map<string, number>;
  }): boolean => {
    const { barIdx, code, side, qty, referencePrice, reason, markPrices } = params;
    if (!Number.isInteger(qty) || qty <= 0) return false;
    const asset = assetMetaMap.get(code)!;
    const cache = caches.get(code)!;
    const pos = positions.get(code)!;
    const t = barIdx - 1;

    // 1) B군 사전 ±30% 상하한가 근접/도달 차단
    if (!parityMode && frictionConfig.applyPriceLimits && t >= 0) {
      const prevClose = cache.bars[t].close;
      if (isPriceLimitBlocked(prevClose, referencePrice, side)) {
        blockedByPriceLimit += 1;
        return false;
      }
    }

    const prevCash = cash;
    const prevHoldingQty = pos.qty;
    let effectiveQty = qty;

    let fillPrice: number;
    let notional: number;
    let cost: CostBreakdown;

    if (parityMode) {
      const slipBps = options.paritySlippageBps ?? 0;
      const feeBps = options.parityFeeBps ?? 0;
      fillPrice = referencePrice * (1 + (side === 'buy' ? 1 : -1) * (slipBps / 10_000));
      notional = fillPrice * effectiveQty;
      const commission = calcCommission(notional, feeBps);
      const slippage = Math.abs(fillPrice - referencePrice) * effectiveQty;
      cost = {
        commission,
        tax: 0,
        slippage,
        totalCost: commission + slippage,
        impactBps: 0,
        spreadBps: slipBps,
        frictionVersion,
      };
    } else {
      const dailyVol = t >= 0 ? cache.rollingVol(frictionConfig.volLookback, false)[t] : 0.02;
      const advNotional = getBPhysicsAdvNotional(code, t);

      // 2) B군 물리 ADV 참여율 상한 적용(기본 ADV20의 20% 초과 수량 상한 절사)
      if (frictionConfig.maxAdvParticipation > 0) {
        const cappedQty = capQtyByAdvParticipation(
          effectiveQty,
          referencePrice,
          advNotional,
          frictionConfig.maxAdvParticipation,
        );
        if (cappedQty < effectiveQty) {
          cappedByAdvParticipation += 1;
          effectiveQty = cappedQty;
        }
        if (effectiveQty <= 0) return false;
      }

      const maxAdvNotional =
        frictionConfig.maxAdvParticipation > 0
          ? advNotional * frictionConfig.maxAdvParticipation
          : Number.POSITIVE_INFINITY;

      let filled = computeFillPriceAndCost({
        side,
        referencePrice,
        qty: effectiveQty,
        isEtf: asset.isEtf,
        dailyVol: Number.isFinite(dailyVol) ? dailyVol : 0.02,
        advNotional,
        config: frictionConfig,
      });

      // 매수 슬리피지·호가 반올림 후 최종 체결대금이 ADV 참여율 상한을 미세 초과하면 수량 보정
      while (effectiveQty > 0 && filled.notional > maxAdvNotional + 1e-6) {
        effectiveQty -= 1;
        cappedByAdvParticipation += 1;
        if (effectiveQty <= 0) return false;
        filled = computeFillPriceAndCost({
          side,
          referencePrice,
          qty: effectiveQty,
          isEtf: asset.isEtf,
          dailyVol: Number.isFinite(dailyVol) ? dailyVol : 0.02,
          advNotional,
          config: frictionConfig,
        });
      }

      // 3) 슬리피지 및 호가단위 반올림이 완료된 최종 체결가의 ±30% 가격제한폭 재검증
      if (frictionConfig.applyPriceLimits && t >= 0) {
        const prevClose = cache.bars[t].close;
        if (!isWithinKrxPriceLimitBand(prevClose, filled.fillPrice)) {
          blockedByPriceLimit += 1;
          return false;
        }
      }

      fillPrice = filled.fillPrice;
      notional = filled.notional;
      cost = filled.cost;
    }

    let realizedPnl: number | undefined;
    if (side === 'buy') {
      const outlay = notional + cost.commission;
      if (outlay > cash + 1e-9) return false;
      const nextCash = cash - outlay;
      cash = nextCash < 0 && nextCash >= -1e-9 ? 0 : nextCash;
      shadowCash -= outlay;
      if (shadowCash < 0 && shadowCash >= -1e-9) shadowCash = 0;

      const nextQty = pos.qty + effectiveQty;
      if (pos.qty === 0) {
        pos.avgPrice = fillPrice;
        pos.unamortizedEntryFee = cost.commission;
        pos.episodeTotalCostBasis = notional + cost.commission;
        pos.episodeRealizedPnl = 0;
        pos.entryBar = barIdx;
        pos.trailStop = undefined;
      } else {
        pos.avgPrice = (pos.qty * pos.avgPrice + notional) / nextQty;
        pos.unamortizedEntryFee += cost.commission;
        pos.episodeTotalCostBasis += notional + cost.commission;
      }
      pos.qty = nextQty;
      shadowPositions.set(code, (shadowPositions.get(code) ?? 0) + effectiveQty);
    } else {
      if (effectiveQty > pos.qty) return false;
      const proceeds = notional - cost.commission - cost.tax;
      if (cash + proceeds < -1e-9) return false;

      // 진입 수수료를 청산 수량 비율로 안분하여 실현손익에 정확히 차감
      const allocatedEntryFee =
        effectiveQty === pos.qty
          ? pos.unamortizedEntryFee
          : pos.unamortizedEntryFee * (effectiveQty / pos.qty);
      const tradeCostBasis = pos.avgPrice * effectiveQty + allocatedEntryFee;
      realizedPnl = proceeds - tradeCostBasis;

      cash += proceeds;
      shadowCash += proceeds;
      pos.unamortizedEntryFee = Math.max(0, pos.unamortizedEntryFee - allocatedEntryFee);
      pos.episodeRealizedPnl += realizedPnl;
      pos.qty -= effectiveQty;
      shadowPositions.set(code, (shadowPositions.get(code) ?? 0) - effectiveQty);

      if (pos.qty === 0) {
        const episodePnl = pos.episodeRealizedPnl;
        const episodeRet =
          pos.episodeTotalCostBasis > 0 ? episodePnl / pos.episodeTotalCostBasis : 0;
        episodePnls.push(episodePnl);
        closedTradeReturns.push(episodeRet);

        pos.avgPrice = 0;
        pos.unamortizedEntryFee = 0;
        pos.episodeTotalCostBasis = 0;
        pos.episodeRealizedPnl = 0;
        pos.entryBar = -1;
        pos.trailStop = undefined;

        // 포지션 에피소드 전체 누적 손익 기준으로 연패 카운트 갱신
        if (episodePnl < 0) {
          consecutiveLosses += 1;
        } else {
          consecutiveLosses = 0;
        }
        for (const rule of getRulesByKind(activeRules, 'loss_streak_cooldown')) {
          const maxStreak = Number(rule.params.maxConsecutiveLosses ?? 3);
          const cdBars = Number(rule.params.cooldownBars ?? 5);
          if (consecutiveLosses >= maxStreak) {
            cooldownUntilBar = Math.max(cooldownUntilBar, barIdx + cdBars);
            consecutiveLosses = 0;
            guardrailTriggers.push({
              bar: barIdx,
              date: universe.dates[barIdx],
              code,
              kind: 'loss_streak_cooldown',
              action: 'block_entry',
              detail: `${maxStreak}연패 도달 → ${cdBars}봉 신규 진입 쿨다운`,
            });
          }
        }
      }
    }

    totalCommission += cost.commission;
    totalTax += cost.tax;
    totalSlippage += cost.slippage;
    if (barIdx >= evalStart) {
      evalTotalCommission += cost.commission;
      evalTotalTax += cost.tax;
      evalTotalSlippage += cost.slippage;
    }

    // 비동어반복 현금 보존식 + 독립 원장 + 평가 자본 검산
    let postInvested = 0;
    for (const p of positions.values()) {
      if (p.qty > 0) postInvested += p.qty * (markPrices.get(p.code) ?? p.avgPrice);
    }
    const postMarkEquity = cash + postInvested;

    recordInvariantCheck(
      verifySpotLedgerInvariants({
        cash,
        shadowCash,
        prevCash,
        side,
        qty: effectiveQty,
        prevHoldingQty,
        fillPrice,
        notional,
        commission: cost.commission,
        tax: cost.tax,
        positions,
        shadowPositions,
        markPrices,
        equity: postMarkEquity,
      }),
    );

    trades.push({
      bar: barIdx,
      date: universe.dates[barIdx],
      signalDate: t >= 0 ? universe.dates[t] : universe.dates[barIdx],
      code,
      side,
      qty: effectiveQty,
      referencePrice,
      fillPrice,
      notional,
      cost,
      reason,
      positionAfter: pos.qty,
      ...(realizedPnl !== undefined ? { realizedPnl } : {}),
    });
    return true;
  };

  /**
   * 5종 사이징과 A군 가드레일(max_weight, vol_target, liquidity_cap)을 결합해
   * 단일 및 포트폴리오 전략 공용 목표 예산(원)을 산출한다.
   */
  const computeSizedBudget = (params: {
    barIdx: number;
    code: string;
    targetWeight: number;
    referencePrice: number;
    equityNow: number;
    ddScale: number;
    capToCash: boolean;
  }): number => {
    const { barIdx, code, referencePrice, equityNow, ddScale, capToCash } = params;
    const t = barIdx - 1;
    const cache = caches.get(code)!;
    let weight = Math.min(1, Math.max(0, params.targetWeight));
    if (weight <= 0) return 0;

    // A군 max_weight 가드레일
    for (const rule of getRulesByKind(activeRules, 'max_weight')) {
      const cap = Number(rule.params.maxWeightPct ?? 100) / 100;
      if (weight > cap) {
        weight = cap;
        guardrailTriggers.push({
          bar: barIdx,
          date: universe.dates[barIdx],
          code,
          kind: 'max_weight',
          action: 'scale_down',
          detail: `단일 비중 상한 ${(cap * 100).toFixed(0)}% 적용`,
          scaleFactor: cap,
        });
      }
    }

    // A군 vol_target 가드레일
    for (const rule of getRulesByKind(activeRules, 'vol_target')) {
      const lb = Number(rule.params.volLookback ?? 20);
      const targetVol = Number(rule.params.targetAnnualVolPct ?? 20);
      const maxScale = Number(rule.params.maxScale ?? 1);
      const annVolPct = t >= 0 ? cache.rollingVol(lb, true)[t] * 100 : Number.NaN;
      if (Number.isFinite(annVolPct) && annVolPct > 0) {
        const scale = Math.min(maxScale, targetVol / annVolPct);
        if (scale < 1) {
          weight *= scale;
          guardrailTriggers.push({
            bar: barIdx,
            date: universe.dates[barIdx],
            code,
            kind: 'vol_target',
            action: 'scale_down',
            detail: `변동성 목표 가드레일(연 ${annVolPct.toFixed(1)}% → 배수 ${scale.toFixed(2)})`,
            scaleFactor: scale,
          });
        }
      }
    }

    // 사이징 5종 계산
    let budget = 0;
    const sizing = genome.sizing;
    switch (sizing.kind) {
      case 'all_in': {
        const maxAlloc = (sizing.maxAllocationPct ?? 100) / 100;
        const rawBudget =
          parityMode && capToCash
            ? cash * Math.min(1, weight * maxAlloc * ddScale)
            : equityNow * weight * maxAlloc * ddScale;
        budget = capToCash ? Math.min(cash, rawBudget) : rawBudget;
        break;
      }
      case 'fixed_fraction': {
        const rawBudget = equityNow * sizing.fraction * weight * ddScale;
        budget = capToCash ? Math.min(cash, rawBudget) : rawBudget;
        break;
      }
      case 'vol_target': {
        const annVolPct = t >= 0 ? cache.rollingVol(sizing.volLookback, true)[t] * 100 : Number.NaN;
        const cap = sizing.maxAllocationPct / 100;
        const alloc =
          Number.isFinite(annVolPct) && annVolPct > 0
            ? Math.min(cap, sizing.targetAnnualVolPct / annVolPct)
            : cap;
        const base = parityMode && capToCash ? cash : equityNow;
        const rawBudget = base * alloc * weight * ddScale;
        budget = capToCash ? Math.min(cash, rawBudget) : rawBudget;
        break;
      }
      case 'atr_risk': {
        const atrVal = t >= 0 ? cache.atr(sizing.atrPeriod)[t] : Number.NaN;
        const maxAlloc = (sizing.maxAllocationPct ?? 100) / 100;
        const maxBudget = capToCash
          ? Math.min(cash, equityNow * maxAlloc * weight * ddScale)
          : equityNow * maxAlloc * weight * ddScale;
        if (Number.isFinite(atrVal) && atrVal > 0) {
          const riskAmount = equityNow * (sizing.riskPerTradeBps / 10_000) * ddScale;
          const stopDist = atrVal * sizing.atrStopMultiple;
          const targetUnits = Math.floor(riskAmount / stopDist);
          budget = Math.min(maxBudget, targetUnits * referencePrice);
        } else {
          budget = maxBudget;
        }
        break;
      }
      case 'fractional_kelly': {
        const frac = estimateFractionalKellyFraction(
          closedTradeReturns,
          sizing.lambda,
          sizing.lookbackTrades,
          sizing.minFraction ?? 0.05,
          sizing.maxFraction,
        );
        const rawBudget = equityNow * frac * weight * ddScale;
        budget = capToCash ? Math.min(cash, rawBudget) : rawBudget;
        break;
      }
    }

    // A군 liquidity_cap 가드레일
    for (const rule of getRulesByKind(activeRules, 'liquidity_cap')) {
      const lb = Number(rule.params.advLookback ?? 20);
      const maxPart = Number(rule.params.maxParticipationPct ?? 2) / 100;
      const advVal = getEffectiveAdvNotional(code, lb, t);
      if (Number.isFinite(advVal) && advVal > 0) {
        const capNotional = advVal * maxPart;
        if (budget > capNotional) {
          budget = capNotional;
          guardrailTriggers.push({
            bar: barIdx,
            date: universe.dates[barIdx],
            code,
            kind: 'liquidity_cap',
            action: 'scale_down',
            detail: `유동성 상한(ADV ${(maxPart * 100).toFixed(1)}%) 적용`,
          });
        }
      }
    }

    return Math.max(0, budget);
  };

  /**
   * 예산을 B군 물리(또는 패리티) 조건 하의 매수 가능 정수 수량으로 환산한다.
   */
  const budgetToBuyQty = (
    barIdx: number,
    code: string,
    budget: number,
    referencePrice: number,
  ): number => {
    if (budget <= 0) return 0;
    const t = barIdx - 1;
    const asset = assetMetaMap.get(code)!;
    const cache = caches.get(code)!;
    if (parityMode) {
      const slipBps = options.paritySlippageBps ?? 0;
      const feeBps = options.parityFeeBps ?? 0;
      const price = referencePrice * (1 + slipBps / 10_000);
      return parityUnitsAt(budget, price, feeBps);
    }
    const dailyVol = t >= 0 ? cache.rollingVol(frictionConfig.volLookback, false)[t] : 0.02;
    const advNotional = getBPhysicsAdvNotional(code, t);
    return affordableUnitsBPhysics({
      budget,
      referencePrice,
      isEtf: asset.isEtf,
      dailyVol: Number.isFinite(dailyVol) ? dailyVol : 0.02,
      advNotional,
      config: frictionConfig,
    });
  };

  const computeBuyQty = (params: {
    barIdx: number;
    code: string;
    targetWeight: number;
    referencePrice: number;
    equityNow: number;
    ddScale: number;
  }): number => {
    const budget = computeSizedBudget({ ...params, capToCash: true });
    return budgetToBuyQty(params.barIdx, params.code, budget, params.referencePrice);
  };

  for (let i = 0; i < totalBars; i++) {
    const t = i - 1;
    const { equity: execEquity, markPrices: execMarks } = computeCurrentEquity(i, !useCloseForExec);
    let tradesToday = 0;

    // 포트폴리오 단위 일간 손실 한도 & 낙폭 스로틀 & 레짐 차단 평가(전일 종가 t 기준)
    let entryBlockedGlobal = false;
    let flattenAll = false;
    let ddScale = 1;

    if (t >= 0 && activeRules.length > 0) {
      const lastCloseEquity = equityCurve[t];
      const prevCloseEquity = t >= 1 ? equityCurve[t - 1] : initialCapital;
      const dailyRetPct = prevCloseEquity > 0 ? ((lastCloseEquity / prevCloseEquity) - 1) * 100 : 0;

      for (const rule of getRulesByKind(activeRules, 'portfolio_daily_loss')) {
        const limit = Number(rule.params.maxDailyLossPct ?? 3);
        if (dailyRetPct <= -limit) {
          entryBlockedGlobal = true;
          if (rule.params.flattenOnTrigger === true) flattenAll = true;
          guardrailTriggers.push({
            bar: i,
            date: universe.dates[i],
            kind: 'portfolio_daily_loss',
            action: rule.params.flattenOnTrigger === true ? 'halt_day' : 'block_entry',
            detail: `일간 손실 ${dailyRetPct.toFixed(2)}% ≤ -${limit}%`,
          });
        }
      }

      const ddPct = peakEquity > 0 ? ((peakEquity - lastCloseEquity) / peakEquity) * 100 : 0;
      for (const rule of getRulesByKind(activeRules, 'drawdown_throttle')) {
        const thresh = Number(rule.params.ddThresholdPct ?? 10);
        const factor = Number(rule.params.scaleFactor ?? 0.5);
        if (ddPct >= thresh) {
          ddScale = Math.min(ddScale, factor);
          guardrailTriggers.push({
            bar: i,
            date: universe.dates[i],
            kind: 'drawdown_throttle',
            action: 'scale_down',
            detail: `낙폭 ${ddPct.toFixed(1)}% ≥ ${thresh}% → 비중 배수 ${factor}`,
            scaleFactor: factor,
          });
        }
      }

      for (const rule of getRulesByKind(activeRules, 'regime_block')) {
        if (!benchmarkCache || benchmarkCache.bars.length === 0) {
          throw new Error('regime_block 가드레일 실행 중 벤치마크 시계열이 누락되었습니다.');
        }
        const maPeriod = Number(rule.params.trendMaPeriod ?? 100);
        const volLb = Number(rule.params.volLookback ?? 20);
        const maxVol = Number(rule.params.maxAnnualVolPct ?? 30);
        const bClose = benchmarkCache.closes[t];
        const bMa = benchmarkCache.sma(maPeriod)[t];
        const bVolPct = benchmarkCache.rollingVol(volLb, true)[t] * 100;
        if (
          (Number.isFinite(bMa) && bClose <= bMa) ||
          (Number.isFinite(bVolPct) && bVolPct > maxVol)
        ) {
          entryBlockedGlobal = true;
          guardrailTriggers.push({
            bar: i,
            date: universe.dates[i],
            kind: 'regime_block',
            action: 'block_entry',
            detail: `레짐 차단(지수 추세 이탈 또는 변동성 ${Number.isFinite(bVolPct) ? bVolPct.toFixed(1) : 'N/A'}%)`,
          });
        }
      }
    }

    if (i < cooldownUntilBar) {
      entryBlockedGlobal = true;
    }

    // 전체 청산(portfolio_daily_loss flattenOnTrigger) 처리
    if (flattenAll) {
      for (const code of targetCodes) {
        const pos = positions.get(code)!;
        if (pos.qty > 0) {
          const refPx = getExecPrice(code, i);
          if (
            executeOrder({
              barIdx: i,
              code,
              side: 'sell',
              qty: pos.qty,
              referencePrice: refPx,
              reason: '일간 손실 한도 긴급 청산',
              markPrices: execMarks,
            })
          ) {
            tradesToday += 1;
          }
        }
      }
    }

    if (isPortfolioSignal(genome.signal)) {
      const pRule = genome.signal;
      const effectiveRule =
        effectiveSafeAsset === pRule.safeAsset
          ? pRule
          : { ...pRule, safeAsset: effectiveSafeAsset };
      const rebalDays = genome.execution.rebalanceDays ?? effectiveRule.rebalanceDays;

      // 1) 개별 보유 포지션 가드레일 손절/시간청산 먼저 점검
      if (t >= 0 && activeRules.length > 0) {
        for (const code of targetCodes) {
          const pos = positions.get(code)!;
          if (pos.qty <= 0) continue;
          const stopReason = checkPositionExitGuardrails({
            barIdx: i,
            t,
            pos,
            cache: caches.get(code)!,
            activeRules,
            date: universe.dates[i],
            guardrailTriggers,
          });
          if (stopReason) {
            const refPx = getExecPrice(code, i);
            if (
              executeOrder({
                barIdx: i,
                code,
                side: 'sell',
                qty: pos.qty,
                referencePrice: refPx,
                reason: stopReason,
                markPrices: execMarks,
              })
            ) {
              tradesToday += 1;
            }
          }
        }
      }

      // 2) 정기 리밸런싱 실행(사이징 5종 + A군 가드레일 + universe.maxAssets + execution.timing 적용)
      if (i >= warmupBars && (i - warmupBars) % rebalDays === 0 && !flattenAll) {
        const { weights: rawWeights, reason } = evaluatePortfolioSignalAt(caches, t, effectiveRule);
        const weights: Record<string, number> = { ...rawWeights };

        // universe.maxAssets 제한 적용(위험 자산 상위 maxAssets종만 유지, 잔여 비중은 safeAsset 배정)
        if (genome.universe.maxAssets !== undefined) {
          const rankedRisky = effectiveRule.assets
            .map((code, idx) => ({ code, idx, w: weights[code] ?? 0 }))
            .filter((item) => item.w > 0)
            .sort((a, b) => b.w - a.w || a.idx - b.idx);
          if (rankedRisky.length > genome.universe.maxAssets) {
            let droppedWeight = 0;
            for (let k = genome.universe.maxAssets; k < rankedRisky.length; k++) {
              droppedWeight += rankedRisky[k].w;
              weights[rankedRisky[k].code] = 0;
            }
            if (effectiveSafeAsset) {
              weights[effectiveSafeAsset] = Math.min(1, (weights[effectiveSafeAsset] ?? 0) + droppedWeight);
            }
          }
        }

        const { equity: curEq, markPrices: curMarks } = computeCurrentEquity(i, !useCloseForExec);

        const targetQtys = new Map<string, number>();
        for (const code of targetCodes) {
          let w = weights[code] ?? 0;
          if (entryBlockedGlobal && code !== effectiveSafeAsset) {
            w = 0;
          }
          const refPx = getExecPrice(code, i);
          const budget = computeSizedBudget({
            barIdx: i,
            code,
            targetWeight: w,
            referencePrice: refPx,
            equityNow: curEq,
            ddScale,
            capToCash: false,
          });
          const targetQty = budgetToBuyQty(i, code, budget, refPx);
          targetQtys.set(code, targetQty);
        }

        // 매도 먼저 실행 후 매수 실행(현물 현금 확보)
        for (const side of ['sell', 'buy'] as const) {
          for (const code of targetCodes) {
            const pos = positions.get(code)!;
            const targetQty = targetQtys.get(code) ?? 0;
            const diff = targetQty - pos.qty;
            const refPx = getExecPrice(code, i);
            if (side === 'sell' && diff < 0) {
              if (
                executeOrder({
                  barIdx: i,
                  code,
                  side: 'sell',
                  qty: -diff,
                  referencePrice: refPx,
                  reason,
                  markPrices: curMarks,
                })
              ) {
                tradesToday += 1;
              }
            } else if (side === 'buy' && diff > 0) {
              if (
                checkEntryBarGuardrails({
                  barIdx: i,
                  code,
                  cache: caches.get(code)!,
                  activeRules,
                  positions,
                  tradesToday,
                  date: universe.dates[i],
                  guardrailTriggers,
                })
              ) {
                continue;
              }
              const maxAff = budgetToBuyQty(i, code, cash, refPx);
              const buyQty = Math.min(diff, maxAff);
              if (
                buyQty > 0 &&
                executeOrder({
                  barIdx: i,
                  code,
                  side: 'buy',
                  qty: buyQty,
                  referencePrice: refPx,
                  reason,
                  markPrices: curMarks,
                })
              ) {
                tradesToday += 1;
              }
            }
          }
        }
      }
    } else {
      // 단일/P1/앙상블 신호 처리(복수 종목 유니버스·maxAssets·safeAsset·execution.timing 계약 적용)
      const maxAssetsLimit = genome.universe.maxAssets ?? riskyCodes.length;
      const perAssetSlotWeight = 1 / Math.max(1, Math.min(riskyCodes.length, maxAssetsLimit));

      const countOpenRisky = (): number => {
        let count = 0;
        for (const rc of riskyCodes) {
          if ((positions.get(rc)?.qty ?? 0) > 0) count += 1;
        }
        return count;
      };

      const liquidateSafeAssetIfHeld = (reason: string): void => {
        if (!effectiveSafeAsset) return;
        const safePos = positions.get(effectiveSafeAsset)!;
        if (safePos.qty > 0) {
          const safeRefPx = getExecPrice(effectiveSafeAsset, i);
          if (
            executeOrder({
              barIdx: i,
              code: effectiveSafeAsset,
              side: 'sell',
              qty: safePos.qty,
              referencePrice: safeRefPx,
              reason,
              markPrices: execMarks,
            })
          ) {
            tradesToday += 1;
          }
        }
      };

      if (genome.signal.kind === 'volatility_breakout') {
        const vbSignal = genome.signal;
        // Phase A (당일 시가 · 엄격 인과 구간): 전일(t = i - 1) 정보만으로 청산 및 안전자산 전환 결정
        // 당일 고가(bars[i].high)는 일절 참조하지 않는다.
        const heldAtOpen = new Set<string>();
        for (const code of riskyCodes) {
          if (positions.get(code)!.qty > 0) heldAtOpen.add(code);
        }

        for (const code of riskyCodes) {
          if (!heldAtOpen.has(code)) continue;
          const cache = caches.get(code)!;
          const pos = positions.get(code)!;
          const holding = { barsHeld: i - pos.entryBar, entryPrice: pos.avgPrice };
          const refExecutionPrice = getExecPrice(code, i);

          if (pos.qty > 0 && t >= 0 && activeRules.length > 0 && i >= warmupBars) {
            const stopReason = checkPositionExitGuardrails({
              barIdx: i,
              t,
              pos,
              cache,
              activeRules,
              date: universe.dates[i],
              guardrailTriggers,
            });
            if (stopReason) {
              if (
                executeOrder({
                  barIdx: i,
                  code,
                  side: 'sell',
                  qty: pos.qty,
                  referencePrice: refExecutionPrice,
                  reason: stopReason,
                  markPrices: execMarks,
                })
              ) {
                tradesToday += 1;
              }
              continue;
            }
          }

          if (t < 0 || i < warmupBars || pos.qty <= 0) continue;
          const decision = evaluateSingleSignalAt(cache, t, vbSignal, holding, benchmarkCache);
          if (decision.kind === 'target' && (decision.sideHint === 'sell' || decision.targetWeight <= 0)) {
            if (
              executeOrder({
                barIdx: i,
                code,
                side: 'sell',
                qty: pos.qty,
                referencePrice: refExecutionPrice,
                reason: decision.reason,
                markPrices: execMarks,
              })
            ) {
              tradesToday += 1;
            }
          }
        }

        // 전일(t = i - 1) 기준 변동성 돌파 대기(armed) 여부로 안전자산 시가 전환을 인과적으로 사전 처리
        const anyBreakoutArmed =
          i >= warmupBars &&
          !entryBlockedGlobal &&
          !flattenAll &&
          execTiming === 'intraday_breakout' &&
          countOpenRisky() < maxAssetsLimit &&
          riskyCodes.some(
            (code) =>
              !heldAtOpen.has(code) &&
              positions.get(code)!.qty === 0 &&
              isBreakoutArmed(caches.get(code)!, i, vbSignal),
          );

        if (effectiveSafeAsset && i >= warmupBars && !flattenAll) {
          const safePos = positions.get(effectiveSafeAsset)!;
          if (anyBreakoutArmed) {
            if (safePos.qty > 0) {
              liquidateSafeAssetIfHeld('변동성 돌파 대기 현금 확보를 위한 안전 자산 시가 청산');
            }
          } else if (countOpenRisky() === 0 && safePos.qty === 0 && cash > 0) {
            const { equity: safeEq } = computeCurrentEquity(i, true);
            const safeRefPx = getExecPrice(effectiveSafeAsset, i);
            const safeQty = computeBuyQty({
              barIdx: i,
              code: effectiveSafeAsset,
              targetWeight: 1,
              referencePrice: safeRefPx,
              equityNow: safeEq,
              ddScale,
            });
            if (
              safeQty > 0 &&
              executeOrder({
                barIdx: i,
                code: effectiveSafeAsset,
                side: 'buy',
                qty: safeQty,
                referencePrice: safeRefPx,
                reason: '유휴 현금 안전 자산(safeAsset) 대피 배치',
                markPrices: execMarks,
              })
            ) {
              tradesToday += 1;
            }
          }
        }

        // Phase B (당일 장중 돌파): 이미 가용한 현금만 사용하며 안전자산 시가 소급 매도/매수 절대 불가
        if (i >= warmupBars && !entryBlockedGlobal && !flattenAll && execTiming === 'intraday_breakout') {
          const { equity: postOpenEquity } = computeCurrentEquity(i, true);
          for (const code of riskyCodes) {
            if (heldAtOpen.has(code) || positions.get(code)!.qty > 0) continue;
            if (countOpenRisky() >= maxAssetsLimit) break;
            const cache = caches.get(code)!;
            const breakoutPx = evaluateBreakoutEntry(cache, i, vbSignal);
            if (breakoutPx !== undefined) {
              if (
                !checkEntryBarGuardrails({
                  barIdx: i,
                  code,
                  cache,
                  activeRules,
                  positions,
                  tradesToday,
                  date: universe.dates[i],
                  guardrailTriggers,
                })
              ) {
                const qty = computeBuyQty({
                  barIdx: i,
                  code,
                  targetWeight: perAssetSlotWeight,
                  referencePrice: breakoutPx,
                  equityNow: postOpenEquity,
                  ddScale,
                });
                if (
                  qty > 0 &&
                  executeOrder({
                    barIdx: i,
                    code,
                    side: 'buy',
                    qty,
                    referencePrice: breakoutPx,
                    reason: '전일 변동폭 기준 당일 목표가 상향 돌파',
                    markPrices: execMarks,
                  })
                ) {
                  tradesToday += 1;
                }
              }
            }
          }
        }
      } else {
        for (const code of riskyCodes) {
          const cache = caches.get(code)!;
          const pos = positions.get(code)!;
          const holding = pos.qty > 0 ? { barsHeld: i - pos.entryBar, entryPrice: pos.avgPrice } : undefined;
          const refExecutionPrice = getExecPrice(code, i);

          // 1) 보유 중 포지션 가드레일(샹들리에·비율손절·ATR손절·시간청산) 우선 점검
          if (pos.qty > 0 && t >= 0 && activeRules.length > 0 && i >= warmupBars) {
            const stopReason = checkPositionExitGuardrails({
              barIdx: i,
              t,
              pos,
              cache,
              activeRules,
              date: universe.dates[i],
              guardrailTriggers,
            });
            if (stopReason) {
              if (
                executeOrder({
                  barIdx: i,
                  code,
                  side: 'sell',
                  qty: pos.qty,
                  referencePrice: refExecutionPrice,
                  reason: stopReason,
                  markPrices: execMarks,
                })
              ) {
                tradesToday += 1;
              }
              continue;
            }
          }

          // 2) 전일 종가(t = i - 1) 기반 신호 평가 → execution.timing(next_open | next_close) 체결
          if (t < 0 || i < warmupBars) continue;
          const decision = evaluateSingleSignalAt(cache, t, genome.signal, holding, benchmarkCache);
          if (decision.kind === 'abstain') continue;

          if ((decision.sideHint === 'sell' || decision.targetWeight <= 0) && pos.qty > 0) {
            if (
              executeOrder({
                barIdx: i,
                code,
                side: 'sell',
                qty: pos.qty,
                referencePrice: refExecutionPrice,
                reason: decision.reason,
                markPrices: execMarks,
              })
            ) {
              tradesToday += 1;
            }
          } else if (decision.targetWeight > 0 && pos.qty === 0 && !entryBlockedGlobal && !flattenAll) {
            if (countOpenRisky() >= maxAssetsLimit) continue;
            if (
              checkEntryBarGuardrails({
                barIdx: i,
                code,
                cache,
                activeRules,
                positions,
                tradesToday,
                date: universe.dates[i],
                guardrailTriggers,
              })
            ) {
              continue;
            }
            liquidateSafeAssetIfHeld('위험 자산 진입을 위한 안전 자산 청산');
            const desiredWeight = Math.min(1, decision.targetWeight * perAssetSlotWeight);
            const qty = computeBuyQty({
              barIdx: i,
              code,
              targetWeight: desiredWeight,
              referencePrice: refExecutionPrice,
              equityNow: execEquity,
              ddScale,
            });
            if (
              qty > 0 &&
              executeOrder({
                barIdx: i,
                code,
                side: 'buy',
                qty,
                referencePrice: refExecutionPrice,
                reason: decision.reason,
                markPrices: execMarks,
              })
            ) {
              tradesToday += 1;
            }
          }
        }

        // 3) universe.safeAsset 계약: 위험 자산 보유가 0일 때 유휴 현금을 안전 자산에 배치
        if (effectiveSafeAsset && i >= warmupBars && !flattenAll && countOpenRisky() === 0) {
          const safePos = positions.get(effectiveSafeAsset)!;
          if (safePos.qty === 0 && cash > 0) {
            const safeRefPx = getExecPrice(effectiveSafeAsset, i);
            const safeQty = computeBuyQty({
              barIdx: i,
              code: effectiveSafeAsset,
              targetWeight: 1,
              referencePrice: safeRefPx,
              equityNow: execEquity,
              ddScale,
            });
            if (
              safeQty > 0 &&
              executeOrder({
                barIdx: i,
                code: effectiveSafeAsset,
                side: 'buy',
                qty: safeQty,
                referencePrice: safeRefPx,
                reason: '유휴 현금 안전 자산(safeAsset) 대피 배치',
                markPrices: execMarks,
              })
            ) {
              tradesToday += 1;
            }
          }
        }
      }
    }

    // 종가 기준 일일 평가 및 현물 장부 불변식 최종 검증
    const { equity: closeEquity, markPrices: closeMarks } = computeCurrentEquity(i, false);
    recordInvariantCheck(
      verifySpotLedgerInvariants({
        cash,
        shadowCash,
        positions,
        shadowPositions,
        markPrices: closeMarks,
        equity: closeEquity,
      }),
    );

    equityCurve.push(closeEquity);
    if (closeEquity > peakEquity) peakEquity = closeEquity;
    if (closeEquity < initialCapital * 0.3) ruinBreached = true;

    if (i >= evalStart) {
      const prevEq = i > 0 ? equityCurve[i - 1] : prevDayEquity;
      const dayRet = prevEq > 0 ? closeEquity / prevEq - 1 : 0;
      evalDates.push(universe.dates[i]);
      dailyReturns.push(dayRet);
      const investedValue = Math.max(0, closeEquity - cash);
      exposureSeries.push(closeEquity > 0 ? Math.min(1, investedValue / closeEquity) : 0);
    }
    prevDayEquity = closeEquity;
  }

  const finalEquity = equityCurve[equityCurve.length - 1] ?? initialCapital;
  const totalCost = totalCommission + totalTax + totalSlippage;
  const evalTotalCost = evalTotalCommission + evalTotalTax + evalTotalSlippage;

  // 시뮬레이션 종료 시 내부 변수를 신뢰하지 않고 초기 현금 + TradeRecord[]만으로 독립 shadow 원장 전수 재검산
  const lastIdx = totalBars - 1;
  const finalPositionsObj: Record<string, number> = {};
  const finalMarkPricesObj: Record<string, number> = {};
  for (const code of targetCodes) {
    const pos = positions.get(code)!;
    if (pos.qty > 0) finalPositionsObj[code] = pos.qty;
    finalMarkPricesObj[code] = caches.get(code)!.bars[lastIdx].close;
  }

  recordInvariantCheck(
    verifySpotLedgerInvariants({
      initialCash: initialCapital,
      trades,
      expectedCash: cash,
      expectedPositions: finalPositionsObj,
      finalMarkPrices: finalMarkPricesObj,
      expectedFinalEquity: finalEquity,
      expectedTotalCommission: totalCommission,
      expectedTotalTax: totalTax,
      expectedTotalSlippage: totalSlippage,
    }),
  );

  return {
    genomeId: genome.id,
    datasetKind: universe.datasetKind,
    frictionVersion,
    frictionConfig: { ...frictionConfig },
    initialCapital,
    finalEquity,
    warmupBars,
    evalStartIndex: evalStart,
    dates: [...universe.dates],
    evalDates,
    equityCurve,
    dailyReturns,
    exposureSeries,
    trades,
    episodePnls,
    guardrailTriggers,
    blockedByPriceLimit,
    cappedByAdvParticipation,
    totalCommission,
    totalTax,
    totalSlippage,
    totalCost,
    evalTotalCommission,
    evalTotalTax,
    evalTotalSlippage,
    evalTotalCost,
    ruinBreached,
    invariantsVerified,
    ...(invariantViolationReason !== undefined ? { invariantViolationReason } : {}),
    finalCash: cash,
    finalPositions: finalPositionsObj,
    finalMarkPrices: finalMarkPricesObj,
    parityMode,
  };
}

/**
 * 보유 포지션에 대한 청산형 A군 가드레일(trailing_chandelier, stop_pct, stop_atr, time_stop)을 검사한다.
 */
function checkPositionExitGuardrails(params: {
  barIdx: number;
  t: number;
  pos: PositionBook;
  cache: AssetIndicatorCache;
  activeRules: readonly AdaptiveGuardrailRule[];
  date: string;
  guardrailTriggers: GuardrailTriggerEvent[];
}): string | null {
  const { barIdx, t, pos, cache, activeRules, date, guardrailTriggers } = params;
  const close = cache.closes[t];
  const barsHeld = barIdx - pos.entryBar;

  // 1) 샹들리에 추적 손절(shared/strategy-rules.ts 단조성 규격 일치)
  for (const rule of getRulesByKind(activeRules, 'trailing_chandelier')) {
    const atrPeriod = Number(rule.params.atrPeriod ?? 14);
    const atrMult = Number(rule.params.atrMultiplier ?? 3);
    const atrVal = cache.atr(atrPeriod)[t];
    if (Number.isFinite(atrVal) && pos.entryBar >= 0) {
      let maxHigh = Number.NEGATIVE_INFINITY;
      for (let k = Math.max(0, pos.entryBar); k <= t; k++) {
        if (cache.bars[k].high > maxHigh) maxHigh = cache.bars[k].high;
      }
      const nextStop = Math.max(pos.trailStop ?? Number.NEGATIVE_INFINITY, maxHigh - atrMult * atrVal);
      pos.trailStop = nextStop;
      if (close <= nextStop) {
        guardrailTriggers.push({
          bar: barIdx,
          date,
          code: pos.code,
          kind: 'trailing_chandelier',
          action: 'exit',
          detail: `샹들리에 추적 손절선(${nextStop.toFixed(1)}) 도달`,
        });
        return '샹들리에 추적 손절선 도달';
      }
    }
  }

  // 2) 비율 손절(stop_pct)
  for (const rule of getRulesByKind(activeRules, 'stop_pct')) {
    const pct = Number(rule.params.pct ?? 5);
    if (pos.avgPrice > 0 && close <= pos.avgPrice * (1 - pct / 100)) {
      guardrailTriggers.push({
        bar: barIdx,
        date,
        code: pos.code,
        kind: 'stop_pct',
        action: 'exit',
        detail: `비율 손절(-${pct}%) 도달`,
      });
      return `비율 손절(-${pct}%) 도달`;
    }
  }

  // 3) ATR 손절(stop_atr)
  for (const rule of getRulesByKind(activeRules, 'stop_atr')) {
    const atrPeriod = Number(rule.params.atrPeriod ?? 14);
    const atrMult = Number(rule.params.atrMult ?? 2);
    const atrVal = cache.atr(atrPeriod)[t];
    if (Number.isFinite(atrVal) && pos.avgPrice > 0 && close <= pos.avgPrice - atrMult * atrVal) {
      guardrailTriggers.push({
        bar: barIdx,
        date,
        code: pos.code,
        kind: 'stop_atr',
        action: 'exit',
        detail: `ATR 손절(${atrMult}×ATR) 도달`,
      });
      return `ATR 손절(${atrMult}×ATR) 도달`;
    }
  }

  // 4) 시간 청산(time_stop)
  for (const rule of getRulesByKind(activeRules, 'time_stop')) {
    const maxBars = Number(rule.params.maxBars ?? 20);
    if (barsHeld >= maxBars) {
      guardrailTriggers.push({
        bar: barIdx,
        date,
        code: pos.code,
        kind: 'time_stop',
        action: 'exit',
        detail: `최대 보유 기간(${maxBars}봉) 만료`,
      });
      return `최대 보유 기간(${maxBars}봉) 만료`;
    }
  }

  return null;
}

/**
 * 신규 매수 직전 진입 차단형 A군 가드레일(max_concurrent, gap_block, limit_proximity_block, max_trades_per_day)을 검사한다.
 */
function checkEntryBarGuardrails(params: {
  barIdx: number;
  code: string;
  cache: AssetIndicatorCache;
  activeRules: readonly AdaptiveGuardrailRule[];
  positions: ReadonlyMap<string, PositionBook>;
  tradesToday: number;
  date: string;
  guardrailTriggers: GuardrailTriggerEvent[];
}): boolean {
  const { barIdx, code, cache, activeRules, positions, tradesToday, date, guardrailTriggers } = params;
  if (activeRules.length === 0) return false;

  // max_concurrent
  let openCount = 0;
  for (const p of positions.values()) {
    if (p.qty > 0) openCount += 1;
  }
  const alreadyHeld = (positions.get(code)?.qty ?? 0) > 0;
  if (!alreadyHeld) {
    for (const rule of getRulesByKind(activeRules, 'max_concurrent')) {
      const maxPos = Number(rule.params.maxPositions ?? 5);
      if (openCount >= maxPos) {
        guardrailTriggers.push({
          bar: barIdx,
          date,
          code,
          kind: 'max_concurrent',
          action: 'block_entry',
          detail: `동시 보유 종목 상한(${maxPos}) 도달`,
        });
        return true;
      }
    }
  }

  // max_trades_per_day
  for (const rule of getRulesByKind(activeRules, 'max_trades_per_day')) {
    const maxTrades = Number(rule.params.maxTrades ?? 4);
    if (tradesToday >= maxTrades) {
      guardrailTriggers.push({
        bar: barIdx,
        date,
        code,
        kind: 'max_trades_per_day',
        action: 'block_entry',
        detail: `일일 최대 거래 횟수(${maxTrades}) 도달`,
      });
      return true;
    }
  }

  // gap_block & limit_proximity_block
  if (barIdx > 0) {
    const prevClose = cache.bars[barIdx - 1].close;
    const open = cache.bars[barIdx].open;
    if (prevClose > 0) {
      const gapPct = ((open / prevClose) - 1) * 100;
      for (const rule of getRulesByKind(activeRules, 'gap_block')) {
        const maxGap = Number(rule.params.maxGapPct ?? 5);
        if (Math.abs(gapPct) > maxGap) {
          guardrailTriggers.push({
            bar: barIdx,
            date,
            code,
            kind: 'gap_block',
            action: 'block_entry',
            detail: `시가 갭 ${gapPct.toFixed(2)}% > 허용 ${maxGap}%`,
          });
          return true;
        }
      }
      for (const rule of getRulesByKind(activeRules, 'limit_proximity_block')) {
        const bufferPct = Number(rule.params.bufferPct ?? 5);
        if (gapPct >= 30 - bufferPct) {
          guardrailTriggers.push({
            bar: barIdx,
            date,
            code,
            kind: 'limit_proximity_block',
            action: 'block_entry',
            detail: `상한가 근접(시가 +${gapPct.toFixed(2)}%, 완충 ${bufferPct}%)`,
          });
          return true;
        }
      }
    }
  }

  return false;
}
