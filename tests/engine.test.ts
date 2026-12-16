import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { initialState } from '../shared/fixtures.ts';
import { equity } from '../shared/model.ts';
import { placeOrder, cancelOrder, reviseOrder, DemoOrderError, advanceTick, signal, backtest, backtestDaily, backtestRules, fee } from '../server/engine.ts';
import { calcDemoFee, calcKrStockTax, DEMO_FEE_BPS, DEMO_FEE_RATE, KR_STOCK_REF_TAX_RATE, orderInput, orderReviseInput } from '../shared/contracts.ts';

const input = (patch = {}) => ({ code: '005930', side: 'buy' as const, qty: 1, price: 72800, requestId: randomUUID(), ...patch });
test('duplicate request ID returns one order, changed body with same ID is rejected', () => {
  const state = initialState(), order = input();
  placeOrder(state, order); placeOrder(state, order);
  assert.equal(state.orders.length, 1);
  assert.throws(() => placeOrder(state, { ...order, qty: 2 }), /동일 요청/);
});
test('pending buy reserves cash including fee and cancel releases it', () => {
  const state = initialState(); state.cash = 73000; state.startingEquity = equity(state);
  const order = placeOrder(state, input());
  assert.throws(() => placeOrder(state, input()), /현금/);
  cancelOrder(state, order.id); placeOrder(state, input());
  assert.equal(state.orders.filter(o => o.status === 'pending').length, 1);
});
test('pending sells reserve position and reject overselling', () => {
  const state = initialState(); state.risk.maxOrder = 5000000;
  placeOrder(state, input({ side: 'sell', qty: 30 }));
  assert.throws(() => placeOrder(state, input({ side: 'sell' })), /보유/);
});
test('halt, order limit, position exposure and loss limit are server rules', () => {
  const state = initialState(); state.risk.halted = true;
  assert.throws(() => placeOrder(state, input()), /정지/);
  state.risk.halted = false;
  assert.throws(() => placeOrder(state, input({ qty: 20 })), /주문 한도/);
  state.risk.maxPosition = 2185000;
  assert.throws(() => placeOrder(state, input()), /종목/);
  state.risk.maxPosition = 4000000; state.cash = 0;
  assert.throws(() => placeOrder(state, input()), /손실/);
});
test('invalid quantity and unknown instrument do not create orders', () => {
  assert.equal(orderInput.safeParse(input({ qty: 0 })).success, false);
  assert.equal(orderInput.safeParse(input({ qty: 1.1 })).success, false);
  assert.throws(() => placeOrder(initialState(), input({ code: '999999' })), /종목/);
});
test('acceptance does not fill immediately, next tick fills and fee is charged', () => {
  const state = initialState(), cash = state.cash;
  const order = placeOrder(state, input({ price: 80000 }));
  assert.equal(order.status, 'pending'); assert.equal(state.cash, cash);
  advanceTick(state);
  assert.equal(order.status, 'filled');
  assert.equal(state.positions.find(p => p.code === '005930')?.qty, 31);
  assert.ok(state.cash < cash - 70000);
  assert.throws(() => cancelOrder(state, order.id), /미체결/);
});
test('unfilled strategy orders expire after one bar while manual orders stay pending', () => {
  const state = initialState();
  const strategy = placeOrder(state, input({ price: 100 }), state.strategies[0].id);
  const manual = placeOrder(state, input({ price: 100 }));
  advanceTick(state);
  assert.equal(strategy.status, 'cancelled'); assert.equal(manual.status, 'pending');
});
test('crossover signals require a transition, not just above or below', () => {
  assert.equal(signal([10, 10, 10, 8, 7, 15], 2, 4), 'buy');
  assert.equal(signal([10, 10, 10, 12, 13, 5], 2, 4), 'sell');
  assert.equal(signal([1, 2, 3, 4, 5, 6], 2, 4), 'hold');
  assert.equal(signal([1, 2], 2, 4), 'hold');
});
test('backtest signals execute next bar, costs affect cash, future bars do not rewrite past trades', () => {
  const prices = [10, 10, 10, 8, 7, 15, 16, 18, 17, 5, 4, 6, 8, 12, 15];
  const config = { code: '005930', fast: 2, slow: 4, capital: 100000, feeBps: 10, slippageBps: 5 };
  const result = backtest(prices, config);
  assert.equal(result.trades[0]?.bar, 6);
  assert.ok(result.fees > 0); assert.equal(result.equity.length, prices.length);
  const prefix = backtest(prices.slice(0, 10), config);
  assert.deepEqual(result.trades.filter(t => t.bar < 10), prefix.trades);
  const free = backtest(prices, { ...config, feeBps: 0, slippageBps: 0 });
  assert.ok(result.finalEquity < free.finalEquity);
  assert.ok(result.maxDrawdown > 0);
});

test('shared fee and KR stock tax constants match exact boundary snapshots', () => {
  assert.equal(DEMO_FEE_BPS, 1.5);
  assert.equal(DEMO_FEE_RATE, 0.00015);
  assert.equal(KR_STOCK_REF_TAX_RATE, 0.002);
  assert.equal(fee, calcDemoFee);

  assert.equal(calcDemoFee(0), 0);
  assert.equal(calcDemoFee(-1000), 0);
  assert.equal(calcDemoFee(Number.NaN), 0);
  assert.equal(calcDemoFee(1), 1);
  assert.equal(calcDemoFee(20_000), 3);
  assert.equal(calcDemoFee(20_001), 4);
  assert.equal(calcDemoFee(72_800), 11);
  assert.equal(calcDemoFee(145_600), 22);
  assert.equal(calcDemoFee(700_000), 105);
  assert.equal(calcDemoFee(700_000, 0), 0);

  assert.equal(calcKrStockTax(0, 'KOSPI'), 0);
  assert.equal(calcKrStockTax(-5000, 'KOSPI'), 0);
  assert.equal(calcKrStockTax(499, 'KOSPI'), 0);
  assert.equal(calcKrStockTax(500, 'KOSPI'), 1);
  assert.equal(calcKrStockTax(72_800, 'KOSPI'), 145);
  assert.equal(calcKrStockTax(145_600, 'KOSPI'), 291);
  assert.equal(calcKrStockTax(700_000, 'KOSPI'), 1400);
  assert.equal(calcKrStockTax(700_000, 'KOSDAQ'), 1400);
  assert.equal(calcKrStockTax(700_000, undefined), 1400);
  assert.equal(calcKrStockTax(700_000, 'UNKNOWN'), 1400);
  assert.equal(calcKrStockTax(700_000, 'ETF'), 0);
  assert.equal(calcKrStockTax(145_600, 'ETF'), 0);
});

test('orderInput validates LIMIT vs MARKET strictly and placeOrder executes MARKET immediately with idempotency and guards', () => {
  const reqId = randomUUID();
  assert.equal(orderInput.safeParse({ code: '005930', side: 'buy', qty: 1, requestId: reqId }).success, false);
  assert.equal(orderInput.safeParse({ code: '005930', side: 'buy', qty: 1, price: 0, requestId: reqId }).success, false);
  assert.equal(orderInput.safeParse({ code: '005930', side: 'buy', qty: 1, price: 0, orderType: 'LIMIT', requestId: reqId }).success, false);
  assert.equal(orderInput.safeParse({ code: '005930', side: 'buy', qty: 1, orderType: 'MARKET', requestId: reqId }).success, true);
  assert.equal(orderInput.safeParse({ code: '005930', side: 'buy', qty: 1, price: 0, orderType: 'MARKET', requestId: reqId }).success, true);
  assert.equal(orderInput.safeParse({ code: '005930', side: 'buy', qty: 1, price: 72800, orderType: 'MARKET', requestId: reqId }).success, true);
  assert.equal(orderInput.safeParse({ code: '005930', side: 'buy', qty: 1, price: -1, orderType: 'MARKET', requestId: reqId }).success, false);
  assert.equal(orderInput.safeParse({ code: '005930', side: 'buy', qty: 1, orderType: 'MARKET', extra: 1, requestId: reqId }).success, false);
  assert.equal(orderInput.safeParse({ code: '005930', side: 'buy', qty: 1, price: 0, orderType: 'market', requestId: reqId }).success, false);

  const state = initialState();
  const initialCash = state.cash;
  const buyReq = { code: '005930', side: 'buy' as const, qty: 2, orderType: 'MARKET' as const, requestId: randomUUID() };
  const filledBuy = placeOrder(state, buyReq);
  assert.equal(filledBuy.status, 'filled');
  assert.equal(filledBuy.orderType, 'MARKET');
  assert.equal(filledBuy.price, 72_800);
  assert.equal(filledBuy.filledPrice, 72_800);
  assert.ok(filledBuy.filledAt);
  assert.equal(filledBuy.fee, 22);
  assert.equal(filledBuy.tax, 0);
  assert.equal(state.cash, initialCash - 145_600 - 22);
  assert.equal(state.positions.find(p => p.code === '005930')?.qty, 32);

  // 동일 requestId 시장가 재전송은 중복 체결 없이 동일 주문을 반환하고 다른 본문은 거부한다.
  assert.equal(placeOrder(state, buyReq).id, filledBuy.id);
  assert.equal(state.cash, initialCash - 145_600 - 22);
  assert.throws(() => placeOrder(state, { ...buyReq, qty: 3 }), /동일 요청/);
  assert.throws(() => placeOrder(state, { code: '005930', side: 'buy', qty: 2, price: 72_800, orderType: 'LIMIT', requestId: buyReq.requestId }), /동일 요청/);

  // 주식(KOSPI) 시장가 매도 즉시 체결 시 수수료 + 증권거래세(0.20% 절사)가 차감된다.
  const cashBeforeSell = state.cash;
  const filledStockSell = placeOrder(state, { code: '005930', side: 'sell', qty: 2, orderType: 'MARKET', requestId: randomUUID() });
  assert.equal(filledStockSell.status, 'filled');
  assert.equal(filledStockSell.fee, 22);
  assert.equal(filledStockSell.tax, 291);
  assert.equal(state.cash, cashBeforeSell + 145_600 - 22 - 291);
  assert.equal(state.positions.find(p => p.code === '005930')?.qty, 30);

  // ETF('069500') 시장가 매도 즉시 체결 시 증권거래세는 면제(0원)된다.
  const cashBeforeEtfSell = state.cash;
  const filledEtfSell = placeOrder(state, { code: '069500', side: 'sell', qty: 5, orderType: 'MARKET', requestId: randomUUID() });
  const etfAmount = 36_200 * 5;
  const etfFee = calcDemoFee(etfAmount);
  assert.equal(filledEtfSell.tax, 0);
  assert.equal(filledEtfSell.fee, etfFee);
  assert.equal(state.cash, cashBeforeEtfSell + etfAmount - etfFee);

  // 유효하지 않은 기준가(<=0), 미체결 예약 차감 후 현금 부족, 미체결 매도 예약 차감 후 수량 부족 검사
  const badPriceState = initialState();
  badPriceState.instruments[0].price = 0;
  assert.throws(() => placeOrder(badPriceState, { code: '005930', side: 'buy', qty: 1, orderType: 'MARKET', requestId: randomUUID() }), /시세/);

  const reservedState = initialState();
  reservedState.cash = 150_000;
  reservedState.startingEquity = equity(reservedState);
  placeOrder(reservedState, { code: '005930', side: 'buy', qty: 2, price: 72_800, requestId: randomUUID() });
  assert.throws(() => placeOrder(reservedState, { code: '005930', side: 'buy', qty: 1, orderType: 'MARKET', requestId: randomUUID() }), /현금/);

  reservedState.risk.maxOrder = 5_000_000;
  placeOrder(reservedState, { code: '005930', side: 'sell', qty: 29, price: 72_800, requestId: randomUUID() });
  assert.throws(() => placeOrder(reservedState, { code: '005930', side: 'sell', qty: 2, orderType: 'MARKET', requestId: randomUUID() }), /보유/);
});

test('advanceTick and backtest engines charge 0.20% sell tax on non-ETF fills, exempt ETFs, and never mutate past orders', () => {
  const state = initialState();
  state.risk.maxOrder = 10_000_000;
  // 과거 체결 주문(tax 미기록) 삽입 — 이후 틱에서 소급 변경되지 않아야 한다.
  state.orders.push({
    id: 'legacy-filled',
    code: '005930',
    side: 'sell',
    qty: 1,
    price: 70_000,
    filledPrice: 70_000,
    status: 'filled',
    createdAt: '2026-11-01T00:00:00.000Z',
    filledAt: '2026-11-01T00:00:05.000Z',
    source: 'manual',
    fee: 11,
    requestId: 'legacy-req',
  });
  state.positions.push({ code: '247540', qty: 2, average: 160_000 });
  const kospiSell = placeOrder(state, { code: '005930', side: 'sell', qty: 2, price: 60_000, requestId: randomUUID() });
  const kosdaqSell = placeOrder(state, { code: '247540', side: 'sell', qty: 1, price: 100_000, requestId: randomUUID() });
  const etfSell = placeOrder(state, { code: '069500', side: 'sell', qty: 3, price: 30_000, requestId: randomUUID() });
  const cashBeforeTick = state.cash;

  advanceTick(state);

  assert.equal(kospiSell.status, 'filled');
  assert.equal(kosdaqSell.status, 'filled');
  assert.equal(etfSell.status, 'filled');
  const kospiAmt = kospiSell.filledPrice! * 2;
  const kosdaqAmt = kosdaqSell.filledPrice! * 1;
  const etfAmt = etfSell.filledPrice! * 3;
  assert.equal(kospiSell.tax, calcKrStockTax(kospiAmt, 'KOSPI'));
  assert.ok(kospiSell.tax! > 0);
  assert.equal(kosdaqSell.tax, calcKrStockTax(kosdaqAmt, 'KOSDAQ'));
  assert.ok(kosdaqSell.tax! > 0);
  assert.equal(etfSell.tax, 0);
  assert.equal(
    state.cash,
    cashBeforeTick
      + (kospiAmt - calcDemoFee(kospiAmt) - kospiSell.tax!)
      + (kosdaqAmt - calcDemoFee(kosdaqAmt) - kosdaqSell.tax!)
      + (etfAmt - calcDemoFee(etfAmt)),
  );
  const legacy = state.orders.find(o => o.id === 'legacy-filled')!;
  assert.equal(legacy.tax, undefined);
  assert.equal(legacy.fee, 11);

  // 백테스트 엔진(backtest, backtestDaily, backtestRules)은 주식 매도 0.20% 증권거래세를 차감하고 ETF는 면세한다.
  const prices = [1000, 1000, 1000, 800, 700, 1500, 1600, 1800, 1700, 500, 400, 600];
  const bt = backtest(prices, { code: '005930', fast: 2, slow: 4, capital: 100_000, feeBps: 1.5, slippageBps: 0 });
  assert.doesNotMatch(bt.source, /세금 미포함/);
  assert.match(bt.source, /주식 매도 증권거래세 0\.20% 반영/);
  assert.ok(bt.trades.some(t => t.side === 'sell'));
  let expectedCash = 100_000;
  let heldQty = 0;
  for (const trade of bt.trades) {
    const amount = trade.qty * trade.price;
    if (trade.side === 'buy') {
      assert.equal(trade.fee, calcDemoFee(amount, 1.5));
      expectedCash -= amount + trade.fee;
      heldQty = trade.qty;
    } else {
      assert.equal(trade.fee, calcDemoFee(amount, 1.5) + calcKrStockTax(amount, 'KOSPI'));
      expectedCash += amount - trade.fee;
      heldQty = 0;
    }
  }
  assert.equal(bt.finalEquity, expectedCash + heldQty * prices.at(-1)!);

  const btEtf = backtest(prices, { code: '069500', fast: 2, slow: 4, capital: 100_000, feeBps: 1.5, slippageBps: 0 });
  assert.match(btEtf.source, /ETF 매도 증권거래세 면세/);
  assert.ok(bt.finalEquity < btEtf.finalEquity);

  const dailyBars = prices.map((close, idx) => ({
    date: `202611${String(idx + 1).padStart(2, '0')}`,
    open: close,
    high: close + 10,
    low: close - 10,
    close,
    volume: 1000,
  }));
  const btDaily = backtestDaily(dailyBars, { code: '005930', fast: 2, slow: 4, capital: 100_000, feeBps: 1.5, slippageBps: 0 });
  assert.match(btDaily.source, /주식 매도 증권거래세 0\.20% 반영/);
  assert.equal(btDaily.finalEquity, bt.finalEquity);

  const btRule = backtestRules(
    dailyBars,
    prices,
    { code: '005930', capital: 100_000, feeBps: 1.5, slippageBps: 0, rule: { kind: 'ma_crossover', maType: 'sma', fast: 2, slow: 4 } },
    'demo',
  );
  assert.match(btRule.source, /주식 매도 증권거래세 0\.20% 반영/);
  assert.equal(btRule.finalEquity, bt.finalEquity);
});

test('reviseOrder enforces 404, 409, and 400 risk/reservation branches atomically with otherPending isolation', () => {
  assert.equal(orderReviseInput.safeParse({ id: 'o1', qty: 2, price: 70000 }).success, true);
  assert.equal(orderReviseInput.safeParse({ id: 'o1', qty: 2, price: 70000, extra: true }).success, false);

  const state = initialState();
  // 404: 존재하지 않는 주문 ID
  assert.throws(
    () => reviseOrder(state, { id: 'missing-id', qty: 1, price: 70000 }),
    (err: unknown) => err instanceof DemoOrderError && err.status === 404 && err.code === 'demo-order-not-found',
  );

  // 정상 매수 정정 및 expectedRevisedAt 낙관적 잠금 검증
  const buyOrder = placeOrder(state, { code: '005930', side: 'buy', qty: 2, price: 70_000, requestId: randomUUID() });
  assert.throws(
    () => reviseOrder(state, { id: buyOrder.id, qty: 3, price: 71_000, expectedRevisedAt: 'stale-token' }),
    (err: unknown) => err instanceof DemoOrderError && err.status === 409 && err.code === 'demo-order-revision-conflict',
  );
  const revisedBuy = reviseOrder(state, { id: buyOrder.id, qty: 3, price: 71_000, expectedRevisedAt: buyOrder.createdAt });
  assert.equal(revisedBuy.qty, 3);
  assert.equal(revisedBuy.price, 71_000);
  assert.ok(revisedBuy.revisedAt);
  assert.ok(state.events.some(e => e.title === '데모 주문 정정'));

  // 두 번째 정정 시 이전 createdAt 토큰은 충돌(409), 최신 revisedAt 토큰은 성공
  assert.throws(
    () => reviseOrder(state, { id: buyOrder.id, qty: 4, price: 71_000, expectedRevisedAt: buyOrder.createdAt }),
    (err: unknown) => err instanceof DemoOrderError && err.status === 409 && err.code === 'demo-order-revision-conflict',
  );
  reviseOrder(state, { id: buyOrder.id, qty: 4, price: 71_500, expectedRevisedAt: revisedBuy.revisedAt });
  assert.equal(buyOrder.qty, 4);
  assert.equal(buyOrder.price, 71_500);

  // 400: 무변이 요청
  assert.throws(
    () => reviseOrder(state, { id: buyOrder.id, qty: 4, price: 71_500 }),
    (err: unknown) => err instanceof DemoOrderError && err.status === 400 && err.code === 'demo-order-invalid' && /동일/.test(err.message),
  );

  // 400: 긴급정지(halted)
  state.risk.halted = true;
  assert.throws(
    () => reviseOrder(state, { id: buyOrder.id, qty: 2, price: 71_500 }),
    (err: unknown) => err instanceof DemoOrderError && err.status === 400 && /정지/.test(err.message),
  );
  state.risk.halted = false;

  // 400: 1회 주문 한도(maxOrder) 초과
  assert.throws(
    () => reviseOrder(state, { id: buyOrder.id, qty: 20, price: 71_500 }),
    (err: unknown) => err instanceof DemoOrderError && err.status === 400 && /주문 한도/.test(err.message),
  );

  // otherPending 기준 매수 가용 현금 재검증 (자기 자신의 기존 예약금은 해제하고 계산)
  const cashState = initialState();
  cashState.cash = 100_000;
  cashState.startingEquity = equity(cashState);
  const selfBuy = placeOrder(cashState, { code: '069500', side: 'buy', qty: 2, price: 35_000, requestId: randomUUID() }); // 70,000 + 11 = 70,011
  placeOrder(cashState, { code: '069500', side: 'buy', qty: 1, price: 20_000, requestId: randomUUID() }); // 타 미체결 20,000 + 3 = 20,003 -> 남는 현금 79,997
  // 자기 자신을 79,000원(1주)으로 올리는 것은 79,000 + 12 = 79,012 <= 79,997이므로 성공해야 한다!
  reviseOrder(cashState, { id: selfBuy.id, qty: 1, price: 79_000 });
  assert.equal(selfBuy.price, 79_000);
  // 80,000원으로 올리면 80,000 + 12 > 79,997이므로 400 거부되고 기존 79,000원이 보존된다.
  assert.throws(
    () => reviseOrder(cashState, { id: selfBuy.id, qty: 1, price: 80_000 }),
    (err: unknown) => err instanceof DemoOrderError && err.status === 400 && /현금/.test(err.message),
  );
  assert.equal(selfBuy.price, 79_000);

  // 400: 종목별 노출 한도(maxPosition) 초과 ('069500' 보유 20주 × 현재가 36,200 = 724,000 + 타 미체결 20,000 = 744,000)
  cashState.risk.maxPosition = 36_200 * 20 + 20_000 + 50_000;
  assert.throws(
    () => reviseOrder(cashState, { id: selfBuy.id, qty: 1, price: 60_000 }),
    (err: unknown) => err instanceof DemoOrderError && err.status === 400 && /투자금/.test(err.message),
  );

  // 400: 일일 손실 한도 도달
  const lossState = initialState();
  const lossOrder = placeOrder(lossState, { code: '069500', side: 'buy', qty: 1, price: 35_000, requestId: randomUUID() });
  lossState.cash -= lossState.risk.dailyLoss;
  assert.throws(
    () => reviseOrder(lossState, { id: lossOrder.id, qty: 1, price: 34_000 }),
    (err: unknown) => err instanceof DemoOrderError && err.status === 400 && /손실/.test(err.message),
  );

  // 매도 정정: otherPending 제외 가용 수량 내에서 정상 정정 및 초과 시 400
  const sellState = initialState();
  sellState.risk.maxOrder = 5_000_000;
  const sellA = placeOrder(sellState, { code: '005930', side: 'sell', qty: 20, price: 75_000, requestId: randomUUID() });
  placeOrder(sellState, { code: '005930', side: 'sell', qty: 5, price: 76_000, requestId: randomUUID() }); // 타 예약 5주 -> 가용 25주
  reviseOrder(sellState, { id: sellA.id, qty: 25, price: 74_000 });
  assert.equal(sellA.qty, 25);
  assert.throws(
    () => reviseOrder(sellState, { id: sellA.id, qty: 26, price: 74_000 }),
    (err: unknown) => err instanceof DemoOrderError && err.status === 400 && /보유/.test(err.message),
  );

  // 409: 취소·기체결·시장가 주문은 정정 불가
  cancelOrder(sellState, sellA.id);
  assert.throws(
    () => reviseOrder(sellState, { id: sellA.id, qty: 10, price: 74_000 }),
    (err: unknown) => err instanceof DemoOrderError && err.status === 409 && err.code === 'demo-order-not-pending',
  );
  const mktOrder = placeOrder(sellState, { code: '005930', side: 'sell', qty: 1, orderType: 'MARKET', requestId: randomUUID() });
  assert.throws(
    () => reviseOrder(sellState, { id: mktOrder.id, qty: 1, price: 72_800 }),
    (err: unknown) => err instanceof DemoOrderError && err.status === 409 && err.code === 'demo-order-not-pending',
  );
  const toFill = placeOrder(sellState, { code: '005930', side: 'buy', qty: 1, price: 90_000, requestId: randomUUID() });
  advanceTick(sellState);
  assert.equal(toFill.status, 'filled');
  assert.throws(
    () => reviseOrder(sellState, { id: toFill.id, qty: 1, price: 89_000 }),
    (err: unknown) => err instanceof DemoOrderError && err.status === 409 && err.code === 'demo-order-not-pending',
  );
});

