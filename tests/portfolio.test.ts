import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyKisLiveWsPrices,
  portfolioValue,
  resolveKisCashBreakdown,
} from '../shared/portfolio.ts';
import { connectionSchema } from '../shared/contracts.ts';
import {
  AUTOPILOT_LIVE_WS_STALE_HOLDING_MS,
  DEFAULT_PAPER_AUTOPILOT_POLICY,
  type PaperAutopilotSnapshot,
} from '../shared/paper-autopilot.ts';
import { disconnectedConnection } from '../shared/status.ts';

const holding = (code: string, qty: number, average: number, price: number | null) => ({ code, name: code, qty, average, price });

function makeAutopilot(overrides: Partial<PaperAutopilotSnapshot> = {}): PaperAutopilotSnapshot {
  const base: PaperAutopilotSnapshot = {
    revision: 1,
    armed: true,
    armedAt: '2026-12-15T00:00:00.000Z',
    phase: 'live_ws',
    wsMode: 'live_ws',
    haltReason: null,
    day: '2026-12-15',
    calendarFresh: true,
    calendarWarning: null,
    policy: { ...DEFAULT_PAPER_AUTOPILOT_POLICY },
    effectiveLimits: {
      maxOrderAmount: 1_000_000,
      maxPositionAmount: 3_000_000,
      dailyLossLimit: 300_000,
      minCashReservePct: 20,
      maxPositions: 5,
      ledgerOrderCount: 0,
      ledgerBuyAllowed: true,
      ledgerProtectiveExitSlotsRemaining: 50,
    },
    lossLatch: {
      day: '2026-12-15',
      baselineEquity: 10_000_000,
      currentEquity: 10_000_000,
      drawdown: 0,
      dailyLossLimit: 300_000,
      locked: false,
    },
    session: {
      hasKisCredentials: true,
      hasHtsId: true,
      wsOwned: true,
      socketOwner: 'autopilot',
      subscribedCodes: ['005930'],
      reconciledAt: '2026-12-15T01:00:00.000Z',
      lastDefensePollAt: null,
    },
    signalBook: null,
    positions: [
      {
        code: '005930',
        name: '삼성전자',
        kind: 'stock',
        qty: 2,
        sellableQty: 2,
        averagePrice: 100,
        currentPrice: 180,
        highestPrice: 180,
        atrValue: null,
        stopLossPrice: 97,
        chandelierStopPrice: null,
        effectiveStopPrice: 97,
        takeProfitPrice: 108,
        distanceToStopPct: 46.1,
        entryDay: '2026-12-15',
        carriedOver: false,
        managedByAutopilot: true,
        lastPriceObservedAt: '2026-12-15T01:00:20.000Z',
        updatedAt: '2026-12-15T01:00:20.000Z',
      },
    ],
    dailyClose: null,
    events: [],
    message: '실시간 운용 중',
  };
  return { ...base, ...overrides };
}

test('portfolio totals, weights and PnL share the same quantities and exclude zero holdings', () => {
  const p = portfolioValue(1000, [holding('005930', 2, 100, 150), holding('000660', 4, 200, 175), holding('069500', 0, 0, null)]);
  assert.equal(p.total, 2000); assert.equal(p.invested, 1000); assert.equal(p.profit, 0);
  assert.deepEqual(p.positions.map(p => [p.value, p.profit, p.weight]), [[300, 100, 15], [700, -100, 35]]);
  assert.equal(p.cashWeight, 50); assert.equal(p.investedWeight, 50);
  assert.equal(p.cashWeight! + p.positions.reduce((sum, p) => sum + p.weight!, 0), 100);
});

test('missing or zero prices do not turn into zero valuation or fabricated loss', () => {
  for (const price of [null, 0]) {
    const p = portfolioValue(1000, [holding('005930', 2, 100, price), holding('000660', 1, 200, 175)]);
    assert.equal(p.total, null); assert.equal(p.invested, null); assert.equal(p.profit, null); assert.equal(p.unpriced, 1);
    assert.equal(p.cashWeight, null); assert.equal(p.investedWeight, null);
    assert.deepEqual(p.positions.map(p => [p.value, p.profit, p.weight]), [[null, null, null], [175, -25, null]]);
  }
});

test('zero assets have no percentage and cash-only assets are 100 percent cash', () => {
  const zero = portfolioValue(0, [holding('005930', 0, 100, null)]);
  assert.equal(zero.total, 0); assert.equal(zero.cashWeight, null); assert.equal(zero.investedWeight, null); assert.deepEqual(zero.positions, []);
  const cash = portfolioValue(2000, []);
  assert.equal(cash.total, 2000); assert.equal(cash.cashWeight, 100); assert.equal(cash.investedWeight, 0); assert.equal(cash.profit, 0);
});

test('snapshot accepts an explicitly unavailable price and rejects invalid prices', () => {
  const connection = { ...disconnectedConnection(), balance: { cash: 0, totalEquity: 0, positions: [holding('005930', 1, 100, null)] } };
  assert.equal(connectionSchema.safeParse(connection).success, true);
  for (const price of [-1, Infinity, NaN, 'bad']) assert.equal(connectionSchema.safeParse({ ...connection, balance: { ...connection.balance, positions: [{ ...connection.balance.positions[0], price }] } }).success, false);
});

test('resolveKisCashBreakdown handles undefined fallback, 0원 valid settlementCash, positive and negative deficit guards', () => {
  const fallback = resolveKisCashBreakdown({ cash: 1_500_000 });
  assert.equal(fallback.hasSettlementCash, false);
  assert.equal(fallback.source, 'dnca_fallback');
  assert.equal(fallback.effectiveCash, 1_500_000);
  assert.equal(fallback.tradableCash, 1_500_000);
  assert.equal(fallback.isSettlementDeficit, false);

  const zeroSettlement = resolveKisCashBreakdown({ cash: 1_500_000, settlementCash: 0, nextDayCash: 500_000 });
  assert.equal(zeroSettlement.hasSettlementCash, true);
  assert.equal(zeroSettlement.source, 'settlement');
  assert.equal(zeroSettlement.effectiveCash, 0);
  assert.equal(zeroSettlement.settlementCash, 0);
  assert.equal(zeroSettlement.nextDayCash, 500_000);
  assert.equal(zeroSettlement.tradableCash, 0);
  assert.equal(zeroSettlement.isSettlementDeficit, false);

  const deficit = resolveKisCashBreakdown({ cash: 300_000, settlementCash: -450_000 });
  assert.equal(deficit.hasSettlementCash, true);
  assert.equal(deficit.effectiveCash, -450_000);
  assert.equal(deficit.settlementCash, -450_000);
  assert.equal(deficit.tradableCash, 0);
  assert.equal(deficit.isSettlementDeficit, true);

  const nonFinite = resolveKisCashBreakdown({ cash: 500_000, settlementCash: Number.NaN });
  assert.equal(nonFinite.hasSettlementCash, false);
  assert.equal(nonFinite.tradableCash, 0);
});

test('portfolioValue with negative cash or negative total withholds all weights to prevent negative/over-100% distortion', () => {
  const positiveTotalDeficit = portfolioValue(-300_000, [holding('005930', 10, 100_000, 100_000)]);
  assert.equal(positiveTotalDeficit.cash, -300_000);
  assert.equal(positiveTotalDeficit.invested, 1_000_000);
  assert.equal(positiveTotalDeficit.total, 700_000);
  assert.equal(positiveTotalDeficit.cashWeight, null);
  assert.equal(positiveTotalDeficit.investedWeight, null);
  assert.equal(positiveTotalDeficit.positions[0].weight, null);

  const negativeTotalDeficit = portfolioValue(-1_500_000, [holding('005930', 10, 100_000, 100_000)]);
  assert.equal(negativeTotalDeficit.total, -500_000);
  assert.equal(negativeTotalDeficit.cashWeight, null);
  assert.equal(negativeTotalDeficit.investedWeight, null);
  assert.equal(negativeTotalDeficit.positions[0].weight, null);

  const zeroCashPositiveHoldings = portfolioValue(0, [holding('005930', 10, 100_000, 100_000)]);
  assert.equal(zeroCashPositiveHoldings.total, 1_000_000);
  assert.equal(zeroCashPositiveHoldings.cashWeight, 0);
  assert.equal(zeroCashPositiveHoldings.investedWeight, 100);
  assert.equal(zeroCashPositiveHoldings.positions[0].weight, 100);
});

test('applyKisLiveWsPrices enforces all 5 strict conditions and monotonic serverNow freshness', () => {
  const restHoldings = [
    holding('005930', 2, 100, 150),
    holding('000660', 4, 200, 175),
  ];
  const serverNow = Date.parse('2026-12-15T01:00:35.000Z');
  const balanceLastSuccessAt = '2026-12-15T01:00:10.000Z';

  // 부분 적용: 005930만 구독·신선, 000660은 미구독 -> REST 폴백
  const partial = applyKisLiveWsPrices(restHoldings, makeAutopilot(), serverNow, balanceLastSuccessAt);
  assert.equal(partial.feedMode, 'ws_partial');
  assert.equal(partial.wsAppliedCount, 1);
  assert.equal(partial.activePositionCount, 2);
  assert.equal(partial.positions[0].price, 180);
  assert.equal(partial.positions[0].priceSource, 'ws');
  assert.equal(partial.positions[1].price, 175);
  assert.equal(partial.positions[1].priceSource, 'rest');

  // 전체 적용: 보유 1종목 모두 구독·신선
  const allWs = applyKisLiveWsPrices([restHoldings[0]], makeAutopilot(), serverNow, balanceLastSuccessAt);
  assert.equal(allWs.feedMode, 'ws_all');
  assert.equal(allWs.wsAppliedCount, 1);
  assert.equal(allWs.positions[0].price, 180);

  // 조건 위반 케이스들은 모두 Fail-Closed REST 폴백
  const untrustedClock = applyKisLiveWsPrices([restHoldings[0]], makeAutopilot(), Number.NaN, balanceLastSuccessAt);
  assert.equal(untrustedClock.feedMode, 'rest');
  assert.equal(untrustedClock.positions[0].price, 150);

  const staleServerNow = Date.parse('2026-12-15T01:00:20.000Z') + AUTOPILOT_LIVE_WS_STALE_HOLDING_MS + 1;
  const staleWs = applyKisLiveWsPrices([restHoldings[0]], makeAutopilot(), staleServerNow, balanceLastSuccessAt);
  assert.equal(staleWs.feedMode, 'rest');
  assert.equal(staleWs.positions[0].price, 150);

  // REST lastSuccessAt보다 과거 시각(역행)인 WS 가격은 거부
  const regressedWs = applyKisLiveWsPrices(
    [restHoldings[0]],
    makeAutopilot(),
    Date.parse('2026-12-15T01:00:40.000Z'),
    '2026-12-15T01:00:25.000Z',
  );
  assert.equal(regressedWs.feedMode, 'rest');
  assert.equal(regressedWs.positions[0].price, 150);

  // post_close_done / halted / disarmed / wsOwned=false / non-live_ws 거부
  for (const override of [
    { phase: 'post_close_done' as const },
    { phase: 'halted' as const },
    { armed: false },
    { wsMode: 'defense_only_rest' as const },
    { session: { ...makeAutopilot().session, wsOwned: false } },
  ]) {
    const blocked = applyKisLiveWsPrices([restHoldings[0]], makeAutopilot(override), serverNow, balanceLastSuccessAt);
    assert.equal(blocked.feedMode, 'rest');
    assert.equal(blocked.positions[0].price, 150);
  }
});

test('applyKisLiveWsPrices fails closed when balanceLastSuccessAt is missing/invalid or serverNow/price boundaries fail', () => {
  const restHoldings = [holding('005930', 2, 100, 150)];
  const obsMs = Date.parse('2026-12-15T01:00:20.000Z');
  const serverNow = obsMs + 10_000;

  // Major #2: balanceLastSuccessAt 누락·빈 문자열·파싱 불가 문자열은 예외 없이 Fail-Closed REST 폴백
  for (const invalidLastSuccess of [null, undefined, '', '   ', 'invalid-date']) {
    const res = applyKisLiveWsPrices(restHoldings, makeAutopilot(), serverNow, invalidLastSuccess);
    assert.equal(res.feedMode, 'rest');
    assert.equal(res.wsAppliedCount, 0);
    assert.equal(res.positions[0].price, 150);
    assert.equal(res.positions[0].priceSource, 'rest');
  }

  // serverNow 경계: 0·음수·Infinity·미래 WS 관측시각 차단
  for (const invalidNow of [0, -1, Number.POSITIVE_INFINITY, obsMs - 1]) {
    const res = applyKisLiveWsPrices(restHoldings, makeAutopilot(), invalidNow, '2026-12-15T01:00:10.000Z');
    assert.equal(res.feedMode, 'rest');
    assert.equal(res.positions[0].price, 150);
  }

  // 정확 경계 허용: obsMs === restSuccessMs 및 ageMs === AUTOPILOT_LIVE_WS_STALE_HOLDING_MS
  const exactBoundary = applyKisLiveWsPrices(
    restHoldings,
    makeAutopilot(),
    obsMs + AUTOPILOT_LIVE_WS_STALE_HOLDING_MS,
    '2026-12-15T01:00:20.000Z',
  );
  assert.equal(exactBoundary.feedMode, 'ws_all');
  assert.equal(exactBoundary.positions[0].price, 180);

  // 비정상 WS currentPrice(null/0/-1/NaN)는 REST 폴백
  for (const badPrice of [null, 0, -100, Number.NaN]) {
    const ap = makeAutopilot();
    ap.positions[0] = { ...ap.positions[0], currentPrice: badPrice as number | null };
    const res = applyKisLiveWsPrices(restHoldings, ap, serverNow, '2026-12-15T01:00:10.000Z');
    assert.equal(res.feedMode, 'rest');
    assert.equal(res.positions[0].price, 150);
  }
});
