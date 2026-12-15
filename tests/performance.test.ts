import { test } from 'node:test';
import assert from 'node:assert/strict';
import { calcDemoFee, calcKrStockTax, stateSnapshotSchema } from '../shared/contracts.ts';
import {
  buildSafeTradeRoundTripsExportPayload,
  computeDailyPerformanceSeries,
  computeTradeRoundTrips,
  performanceSnapshotSchema,
  summarizePerformance,
  type DailyCloseInput,
  type PerformanceTradeEvent,
} from '../shared/performance.ts';
import { Store } from '../server/store.ts';
import { KisClient } from '../server/kis.ts';
import {
  buildKisPerformanceSummary,
  buildPerformanceSnapshot,
  makeNormalizedBrokerKey,
  normalizeBrokerOrderId,
} from '../server/performance.ts';
import {
  computeOrdersRealizedPnlForDemo,
  computeOrdersRealizedPnlForKis,
  formatKisOrderOrigin,
  resolveKisOrderOrigin,
} from '../src/pages/orders-helpers.ts';
import { startTestServer } from './test-server.ts';

function makeDailyClose(
  day: string,
  baselineEquity: number,
  closingEquity: number,
  completeness: 'complete' | 'partial' = 'complete',
): DailyCloseInput {
  const pnlAmount = closingEquity - baselineEquity;
  const pnlPct = baselineEquity > 0 ? Math.round(((pnlAmount / baselineEquity) * 100) * 10_000) / 10_000 : null;
  return {
    day,
    completeness,
    baselineEquity,
    closingEquity,
    pnlAmount,
    pnlPct,
    ordersCount: 2,
    filledBuyCount: 1,
    filledSellCount: 1,
  };
}

test('FIFO round-trips match multi-lot buys accurately and calculate stock vs ETF fee/tax', () => {
  const events: PerformanceTradeEvent[] = [
    {
      id: 'b1',
      requestId: 'req-b1',
      code: '005930',
      name: '삼성전자',
      side: 'buy',
      qty: 3,
      amountWon: 300_000, // 100,000원 × 3
      executedAt: '2026-12-01T01:00:00Z',
      tradeDay: '2026-12-01',
      assetKind: 'stock',
      costSource: 'estimated',
    },
    {
      id: 'b2',
      requestId: 'req-b2',
      code: '005930',
      name: '삼성전자',
      side: 'buy',
      qty: 2,
      amountWon: 240_000, // 120,000원 × 2
      executedAt: '2026-12-02T01:00:00Z',
      tradeDay: '2026-12-02',
      assetKind: 'stock',
      costSource: 'estimated',
    },
    {
      id: 's1',
      requestId: 'req-s1',
      code: '005930',
      name: '삼성전자',
      side: 'sell',
      qty: 4,
      amountWon: 520_000, // 130,000원 × 4 (FIFO: 3@100k + 1@120k = 420k)
      executedAt: '2026-12-04T05:00:00Z',
      tradeDay: '2026-12-04',
      assetKind: 'stock',
      costSource: 'estimated',
    },
    // ETF 매매: 거래세 0원(면제) 확인
    {
      id: 'eb1',
      requestId: 'req-eb1',
      code: '069500',
      name: 'KODEX 200',
      side: 'buy',
      qty: 10,
      amountWon: 360_000,
      executedAt: '2026-12-01T02:00:00Z',
      tradeDay: '2026-12-01',
      assetKind: 'etf',
      costSource: 'estimated',
    },
    {
      id: 'es1',
      requestId: 'req-es1',
      code: '069500',
      name: 'KODEX 200',
      side: 'sell',
      qty: 10,
      amountWon: 370_000,
      executedAt: '2026-12-03T02:00:00Z',
      tradeDay: '2026-12-03',
      assetKind: 'etf',
      costSource: 'estimated',
    },
  ];

  const { roundTrips, openLots } = computeTradeRoundTrips(events);
  assert.equal(roundTrips.length, 2);

  // 삼성전자 FIFO 확인
  const samsung = roundTrips.find((rt) => rt.code === '005930')!;
  assert.equal(samsung.matchStatus, 'matched');
  assert.equal(samsung.qty, 4);
  assert.equal(samsung.buyAmount, 420_000);
  assert.equal(samsung.buyAvgPrice, 105_000);
  assert.equal(samsung.sellAmount, 520_000);
  assert.equal(samsung.sellAvgPrice, 130_000);
  assert.equal(samsung.grossPnlWon, 100_000);
  assert.equal(samsung.holdingDays, 3);
  assert.deepEqual(samsung.buyRequestIds, ['req-b1', 'req-b2']);
  assert.equal(samsung.sellRequestId, 'req-s1');
  const expectedBuyFee = calcDemoFee(300_000) + Math.round(calcDemoFee(240_000) / 2);
  const expectedSellFee = calcDemoFee(520_000);
  const expectedSellTax = calcKrStockTax(520_000, 'KOSPI');
  assert.equal(samsung.estimatedFeeWon, expectedBuyFee + expectedSellFee);
  assert.equal(samsung.estimatedTaxWon, expectedSellTax);
  assert.equal(samsung.netPnlWon, 100_000 - samsung.estimatedFeeWon - expectedSellTax);

  // 남은 미청산 로트: 삼성전자 1주 @ 120,000원
  assert.equal(openLots.length, 1);
  assert.equal(openLots[0].code, '005930');
  assert.equal(openLots[0].remainingQty, 1);
  assert.equal(openLots[0].remainingAmountWon, 120_000);

  // ETF 거래세 면제 확인
  const etf = roundTrips.find((rt) => rt.code === '069500')!;
  assert.equal(etf.estimatedTaxWon, 0);
  assert.equal(etf.estimatedFeeWon, calcDemoFee(360_000) + calcDemoFee(370_000));
  assert.equal(etf.netPnlWon, 10_000 - etf.estimatedFeeWon);
  assert.equal(etf.holdingDays, 2);
});

test('Fail-Closed separates full and partial unmatched carryover sells from realized PnL and win rate', () => {
  const events: PerformanceTradeEvent[] = [
    // 전량 이월 기보유 매도 (로컬 매수 기록 없음)
    {
      id: 'carry-only',
      requestId: 'req-carry',
      code: '000660',
      name: 'SK하이닉스',
      side: 'sell',
      qty: 5,
      amountWon: 1_000_000,
      executedAt: '2026-12-01T01:00:00Z',
      tradeDay: '2026-12-01',
      assetKind: 'stock',
    },
    // 일부 매칭 + 일부 이월 (매수 4주 후 매도 10주)
    {
      id: 'b-part',
      requestId: 'req-b-part',
      code: '005930',
      name: '삼성전자',
      side: 'buy',
      qty: 4,
      amountWon: 400_000,
      executedAt: '2026-12-01T02:00:00Z',
      tradeDay: '2026-12-01',
      assetKind: 'stock',
      feeWon: 60,
      costSource: 'actual',
    },
    {
      id: 's-part',
      requestId: 'req-s-part',
      code: '005930',
      name: '삼성전자',
      side: 'sell',
      qty: 10,
      amountWon: 900_000, // 주당 90,000원 -> 매칭 4주는 손실(-40,000원), 나머지 6주는 이월 미확인
      executedAt: '2026-12-02T02:00:00Z',
      tradeDay: '2026-12-02',
      assetKind: 'stock',
      feeWon: 140,
      taxWon: 1800,
      costSource: 'actual',
    },
  ];

  const { roundTrips } = computeTradeRoundTrips(events);
  assert.equal(roundTrips.length, 3);

  const fullCarry = roundTrips.find((rt) => rt.sellRequestId === 'req-carry')!;
  assert.equal(fullCarry.matchStatus, 'unmatched_carryover');
  assert.equal(fullCarry.buyAmount, null);
  assert.equal(fullCarry.buyAvgPrice, null);
  assert.equal(fullCarry.grossPnlWon, null);
  assert.equal(fullCarry.netPnlWon, null);
  assert.equal(fullCarry.netReturnPct, null);

  const partialMatched = roundTrips.find(
    (rt) => rt.sellRequestId === 'req-s-part' && rt.matchStatus === 'partial',
  )!;
  const partialCarry = roundTrips.find(
    (rt) => rt.sellRequestId === 'req-s-part' && rt.matchStatus === 'unmatched_carryover',
  )!;
  assert.equal(partialMatched.qty, 4);
  assert.equal(partialMatched.buyAmount, 400_000);
  assert.equal(partialMatched.sellAmount, 360_000);
  assert.equal(partialMatched.grossPnlWon, -40_000);
  assert.equal(partialMatched.costSource, 'actual');
  assert.equal(partialCarry.qty, 6);
  assert.equal(partialCarry.sellAmount, 540_000);
  assert.equal(partialCarry.netPnlWon, null);

  const series = computeDailyPerformanceSeries([], null, 'all');
  const summary = summarizePerformance({ mode: 'kis', series, roundTrips });
  // 승률 분모는 매칭된 1건(손실)만 포함 -> 0%, 이월 2건(5주+6주=11주)은 제외
  assert.equal(summary.closedTradesCount, 1);
  assert.equal(summary.winCount, 0);
  assert.equal(summary.lossCount, 1);
  assert.equal(summary.winRatePct, 0);
  assert.equal(summary.unmatchedSellCount, 2);
  assert.equal(summary.unmatchedSellQty, 11);
  assert.equal(summary.unmatchedSellAmountWon, 1_540_000);
  assert.equal(summary.isCashFlowAdjusted, false);
  assert.ok(summary.notices.some((n) => n.includes('이월 기보유 매도 2건')));
});

test('daily performance series computes cumulative return, compounded TWR, MDD, range filters and intraday point', () => {
  const closes: DailyCloseInput[] = [
    makeDailyClose('2026-11-26', 10_000_000, 10_200_000, 'complete'), // +2.0%
    makeDailyClose('2026-11-27', 10_200_000, 10_506_000, 'complete'), // +3.0%
    makeDailyClose('2026-11-30', 10_506_000, 9_980_700, 'partial'),   // -5.0% (MDD)
    makeDailyClose('2026-12-01', 9_980_700, 10_180_314, 'complete'),  // +2.0%
    makeDailyClose('2026-12-02', 10_180_314, 10_180_314, 'complete'), // 0.0%
    makeDailyClose('2026-12-03', 10_180_314, 10_383_920, 'complete'), // +2.0%
  ];
  const intraday = {
    day: '2026-12-04',
    baselineEquity: 10_383_920,
    closingEquity: 10_487_759,
    ordersCount: 1,
    filledBuyCount: 1,
    filledSellCount: 0,
  };

  const allSeries = computeDailyPerformanceSeries(closes, intraday, 'all');
  assert.equal(allSeries.observedDays, 7);
  assert.equal(allSeries.points[6].completeness, 'intraday');
  assert.equal(allSeries.baselineEquity, 10_000_000);
  assert.equal(allSeries.baselineDay, '2026-11-26');
  assert.equal(allSeries.currentEquity, 10_487_759);
  assert.equal(allSeries.totalPnlWon, 487_759);
  assert.ok(Math.abs((allSeries.totalReturnPct ?? 0) - 4.8776) < 0.01);
  assert.ok(Math.abs((allSeries.twrReturnPct ?? 0) - 4.8776) < 0.02);
  assert.equal(allSeries.maxDrawdownDay, '2026-11-30');
  assert.ok(Math.abs((allSeries.maxDrawdownPct ?? 0) - -5) < 0.01);
  assert.equal(allSeries.positiveDays, 5);
  assert.equal(allSeries.negativeDays, 1);
  assert.equal(allSeries.flatDays, 1);
  assert.equal(allSeries.partialDays, 1);

  // 기간 필터: 5d, mtd
  const fiveDay = computeDailyPerformanceSeries(closes, intraday, '5d');
  assert.equal(fiveDay.observedDays, 5);
  assert.equal(fiveDay.points[0].day, '2026-11-30');

  const mtd = computeDailyPerformanceSeries(closes, intraday, 'mtd');
  assert.equal(mtd.observedDays, 4);
  assert.equal(mtd.points[0].day, '2026-12-01');
  assert.equal(mtd.points[3].day, '2026-12-04');

  // 동일 일자 마감 이미 존재 시 intraday 중복 부착 차단
  const noDupIntraday = computeDailyPerformanceSeries(closes, { ...intraday, day: '2026-12-03' }, 'all');
  assert.equal(noDupIntraday.observedDays, 6);
  assert.equal(noDupIntraday.points[5].completeness, 'complete');
});

test('Store helpers, buildPerformanceSnapshot (KIS + DEMO) and GET /api/performance run read-only with 0 KIS REST calls', async () => {
  const store = new Store(':memory:');
  let kisRestCalls = 0;
  const kis = new KisClient(
    { key: 'fixture-key', secret: 'fixture-secret', account: '50123456', product: '01' },
    async () => {
      kisRestCalls += 1;
      throw new Error('KIS REST 호출이 발생해서는 안 됩니다.');
    },
    0,
  );
  const accountFp = kis.accountFingerprint();

  // 일별 마감 2건 저장
  store.saveAutopilotDailyClose(
    accountFp,
    '2026-12-10',
    {
      day: '2026-12-10',
      completedAt: '2026-12-10T06:40:00.000Z',
      completeness: 'complete',
      completenessNote: null,
      baselineEquity: 10_000_000,
      closingEquity: 10_150_000,
      closingCash: 5_000_000,
      pnlAmount: 150_000,
      pnlPct: 1.5,
      ordersCount: 2,
      filledBuyCount: 1,
      filledSellCount: 1,
      carriedPositions: [],
      syncTriggered: false,
      syncStatus: null,
      journalId: null,
    },
    '2026-12-10T06:40:00.000Z',
  );
  store.saveAutopilotDailyClose(
    accountFp,
    '2026-12-11',
    {
      day: '2026-12-11',
      completedAt: '2026-12-11T06:40:00.000Z',
      completeness: 'complete',
      completenessNote: null,
      baselineEquity: 10_150_000,
      closingEquity: 10_250_000,
      closingCash: 6_000_000,
      pnlAmount: 100_000,
      pnlPct: 0.9852,
      ordersCount: 1,
      filledBuyCount: 0,
      filledSellCount: 1,
      carriedPositions: [],
      syncTriggered: false,
      syncStatus: null,
      journalId: null,
    },
    '2026-12-11T06:40:00.000Z',
  );

  const localBuyOrder = {
    requestId: 'req-kis-buy-1',
    code: '005930',
    side: 'buy' as const,
    qty: 5,
    price: 70_000,
    createdAt: '2026-12-10T01:00:00.000Z',
    tradeDate: '20261210',
    status: 'filled' as const,
    brokerId: '00001001',
    organization: '06010',
    filled: 5,
    remaining: 0,
    fillAmount: 350_000,
    signalSource: 'autopilot',
    message: '체결',
  };
  const localSellOrder = {
    requestId: 'req-kis-sell-1',
    code: '005930',
    side: 'sell' as const,
    qty: 5,
    price: 74_000,
    createdAt: '2026-12-11T02:00:00.000Z',
    tradeDate: '20261211',
    status: 'filled' as const,
    brokerId: '00002001',
    organization: '06010',
    filled: 5,
    remaining: 0,
    fillAmount: 370_000,
    signalSource: 'autopilot',
    message: '체결',
  };

  // broker_executions에 분할 체결(cum 2 -> cum 5) 매수 + 매도 기록
  store.reconcileBrokerExecutionInTx({
    accountFingerprint: accountFp,
    local: localBuyOrder,
    row: {
      brokerId: '00001001',
      organization: '06010',
      date: '20261210',
      code: '005930',
      name: '삼성전자',
      side: 'buy',
      qty: 5,
      price: 70_000,
      filled: 2,
      remaining: 3,
      cancelled: false,
      fillAmount: 140_000,
    },
    observedAt: '2026-12-10T01:00:00.000Z',
  });
  store.reconcileBrokerExecutionInTx({
    accountFingerprint: accountFp,
    local: localBuyOrder,
    row: {
      brokerId: '00001001',
      organization: '06010',
      date: '20261210',
      code: '005930',
      name: '삼성전자',
      side: 'buy',
      qty: 5,
      price: 70_000,
      filled: 5,
      remaining: 0,
      cancelled: false,
      fillAmount: 350_000,
    },
    observedAt: '2026-12-10T01:05:00.000Z',
  });
  store.reconcileBrokerExecutionInTx({
    accountFingerprint: accountFp,
    local: localSellOrder,
    row: {
      brokerId: '00002001',
      organization: '06010',
      date: '20261211',
      code: '005930',
      name: '삼성전자',
      side: 'sell',
      qty: 5,
      price: 74_000,
      filled: 5,
      remaining: 0,
      cancelled: false,
      fillAmount: 370_000,
    },
    observedAt: '2026-12-11T02:00:00.000Z',
  });

  // 중복 requestId 레거시 paper_order + 별도 이월 매도 paper_order 저장
  store.savePaper(localBuyOrder);
  store.savePaper({
    requestId: 'req-kis-carry-sell',
    code: '000660',
    side: 'sell',
    qty: 2,
    price: 200_000,
    createdAt: '2026-12-11T03:00:00.000Z',
    tradeDate: '20261211',
    status: 'filled',
    brokerId: '00002002',
    organization: '06010',
    filled: 2,
    remaining: 0,
    fillAmount: 400_000,
    signalSource: 'autopilot',
    message: '체결',
  });

  // Store 헬퍼 검증
  const dailyList = store.listAutopilotDailyCloses(accountFp);
  assert.equal(dailyList.length, 2);
  assert.equal(dailyList[0].day, '2026-12-10');
  assert.equal(dailyList[1].day, '2026-12-11');

  const latestExecs = store.listBrokerExecutions(accountFp);
  assert.equal(latestExecs.length, 2); // 분할 체결 2행이 최신 누적 1행으로 정규화됨
  assert.equal(latestExecs[0].cumFilledQty, 5);

  // order-history의 signalSource='autopilot' 매핑 검증
  const displayed = store.displayPaperOrders();
  const autoOrder = displayed.find((o) => o.requestId === 'req-kis-buy-1')!;
  assert.equal(autoOrder.origin, 'autopilot');
  assert.equal(resolveKisOrderOrigin(autoOrder), 'autopilot');
  assert.equal(formatKisOrderOrigin(autoOrder), '전략 자동(자율)');

  // DEMO 체결 추가 (초기 시드 30주 중 10주 매도 -> 원가 70,200원 매칭)
  store.update((state) => {
    const samsung = state.positions.find((p) => p.code === '005930')!;
    samsung.qty -= 10;
    state.orders.push({
      id: 'demo-sell-1',
      code: '005930',
      side: 'sell',
      qty: 10,
      price: 75_000,
      filledPrice: 75_000,
      status: 'filled',
      createdAt: '2026-12-11T01:00:00.000Z',
      filledAt: '2026-12-11T01:05:00.000Z',
      source: 'manual',
      fee: calcDemoFee(750_000),
      tax: calcKrStockTax(750_000, 'KOSPI'),
      requestId: 'demo-req-1',
    });
  });

  const { url: baseUrl, close } = await startTestServer(store, kis);
  try {
    // 1) KIS 성과 HTTP 200
    const kisRes = await fetch(`${baseUrl}/api/performance?mode=kis&range=all`);
    assert.equal(kisRes.status, 200);
    const kisPerf = performanceSnapshotSchema.parse(await kisRes.json());
    assert.equal(kisPerf.mode, 'kis');
    assert.equal(kisPerf.series.length, 2);
    assert.equal(kisPerf.summary.baselineEquity, 10_000_000);
    assert.equal(kisPerf.summary.currentEquity, 10_250_000);
    assert.equal(kisPerf.summary.totalReturnPct, 2.5);
    assert.equal(kisPerf.summary.closedTradesCount, 1);
    assert.equal(kisPerf.summary.winCount, 1);
    assert.equal(kisPerf.summary.winRatePct, 100);
    assert.equal(kisPerf.summary.unmatchedSellCount, 1);
    assert.equal(kisPerf.summary.unmatchedSellQty, 2);
    assert.equal(kisPerf.summary.isCashFlowAdjusted, false);

    // 2) DEMO 성과 HTTP 200 (초기 시드 로트 매칭)
    const demoRes = await fetch(`${baseUrl}/api/performance?mode=demo&range=all`);
    assert.equal(demoRes.status, 200);
    const demoPerf = performanceSnapshotSchema.parse(await demoRes.json());
    assert.equal(demoPerf.mode, 'demo');
    assert.equal(demoPerf.summary.closedTradesCount, 1);
    assert.equal(demoPerf.summary.unmatchedSellCount, 0);
    assert.equal(demoPerf.roundTrips[0].buyAvgPrice, 70_200);
    assert.equal(demoPerf.roundTrips[0].grossPnlWon, 48_000);
    assert.equal(demoPerf.summary.isCashFlowAdjusted, false);

    // 3) 기간 필터 HTTP 200
    const range5d = await fetch(`${baseUrl}/api/performance?mode=kis&range=5d`);
    assert.equal(range5d.status, 200);

    // 4) 잘못된 쿼리 HTTP 400
    assert.equal((await fetch(`${baseUrl}/api/performance?mode=live`)).status, 400);
    assert.equal((await fetch(`${baseUrl}/api/performance?range=999d`)).status, 400);
    assert.equal((await fetch(`${baseUrl}/api/performance?mode=kis&extra=1`)).status, 400);
    assert.equal((await fetch(`${baseUrl}/api/performance?mode=kis&mode=demo`)).status, 400);

    // 5) GET /api/state 경량 performanceSummary 포함 및 스키마 통과
    const stateRes = await fetch(`${baseUrl}/api/state`);
    assert.equal(stateRes.status, 200);
    const parsedState = stateSnapshotSchema.parse(await stateRes.json());
    assert.equal(parsedState.performanceSummary?.baselineEquity, 10_000_000);
    assert.equal(parsedState.performanceSummary?.totalReturnPct, 2.5);
    assert.equal(parsedState.performanceSummary?.observedDays, 2);
    assert.equal(parsedState.performanceSummary?.isCashFlowAdjusted, false);

    // 6) 외부 KIS REST API 호출 0건 확인
    assert.equal(kisRestCalls, 0);

    // 7) orders-helpers FIFO 칩 요약 확인
    const demoPnl = computeOrdersRealizedPnlForDemo(store.read());
    assert.equal(demoPnl.closedCount, 1);
    assert.equal(demoPnl.winCount, 1);
    assert.equal(demoPnl.bySellKey.get('demo-sell-1')?.tone, 'up');

    const kisPnl = computeOrdersRealizedPnlForKis(store.paperOrdersAll(), store.read().instruments);
    assert.equal(kisPnl.unmatchedSellCount, 1);
    assert.equal(kisPnl.bySellKey.get('req-kis-carry-sell')?.kind, 'carryover');
    assert.equal(kisPnl.bySellKey.get('req-kis-carry-sell')?.label, '이월·원가 미확인');
  } finally {
    await close();
    store.close();
  }
});

test('buildPerformanceSnapshot attaches intraday point when balance is newer than last daily close', () => {
  const store = new Store(':memory:');
  const kis = new KisClient({ key: 'k', secret: 's', account: '50123456', product: '01' }, fetch, 0);
  const fp = kis.accountFingerprint();
  store.saveAutopilotDailyClose(
    fp,
    '2026-12-10',
    {
      day: '2026-12-10',
      completedAt: '2026-12-10T06:40:00.000Z',
      completeness: 'complete',
      completenessNote: null,
      baselineEquity: 10_000_000,
      closingEquity: 10_100_000,
      closingCash: 5_000_000,
      pnlAmount: 100_000,
      pnlPct: 1,
      ordersCount: 0,
      filledBuyCount: 0,
      filledSellCount: 0,
      carriedPositions: [],
      syncTriggered: false,
      syncStatus: null,
      journalId: null,
    },
    '2026-12-10T06:40:00.000Z',
  );
  try {
    const snap = buildPerformanceSnapshot(
      {
        store,
        getAccountFingerprint: () => fp,
        getConnection: () => ({
          ...kis.connection(),
          configured: true,
          connected: true,
          balance: {
            cash: 5_200_000,
            totalEquity: 10_300_000,
            positions: [{ code: '005930', name: '삼성전자', qty: 50, average: 100_000, price: 102_000 }],
          },
        }),
        getAutopilotSnapshot: () => ({
          revision: 1,
          armed: false,
          armedAt: null,
          phase: 'disarmed',
          wsMode: 'idle',
          haltReason: null,
          day: '2026-12-11',
          calendarFresh: true,
          calendarWarning: null,
          policy: {
            executionMode: 'shadow',
            buyOrderMode: 'marketable_limit',
            maxOrderAmount: 1_000_000,
            maxPositionAmount: 2_500_000,
            maxPositions: 5,
            dailyLossLimit: 300_000,
            minCashReservePct: 15,
            maxSpreadBps: 50,
            maxSlippageTicks: 2,
            stopLossPct: 3.5,
            takeProfitPct: 8,
            useChandelierTrail: true,
            atrPeriod: 14,
            atrMultiplier: 2.5,
            useStudioCandidates: true,
            autoPostClose: true,
            protectiveResumeOnRestart: false,
          },
          effectiveLimits: {
            maxOrderAmount: 1_000_000,
            maxPositionAmount: 2_500_000,
            dailyLossLimit: 300_000,
            minCashReservePct: 15,
            maxPositions: 5,
            ledgerOrderCount: 0,
            ledgerBuyAllowed: true,
            ledgerProtectiveExitSlotsRemaining: 50,
          },
          lossLatch: {
            day: '2026-12-11',
            baselineEquity: 10_100_000,
            currentEquity: 10_300_000,
            drawdown: 0,
            dailyLossLimit: 300_000,
            locked: false,
          },
          session: {
            hasKisCredentials: true,
            hasHtsId: false,
            wsOwned: false,
            socketOwner: null,
            subscribedCodes: [],
            reconciledAt: null,
            lastDefensePollAt: null,
          },
          signalBook: null,
          positions: [],
          dailyClose: null,
          events: [],
          message: '',
        }),
        now: () => new Date('2026-12-11T03:00:00.000Z'),
      },
      { mode: 'kis', range: 'all' },
    );

    assert.equal(snap.series.length, 2);
    assert.equal(snap.series[1].day, '2026-12-11');
    assert.equal(snap.series[1].completeness, 'intraday');
    assert.equal(snap.summary.totalReturnPct, 3);
    assert.equal(snap.summary.unrealizedPnlWon, 100_000);
    assert.equal(snap.summary.unrealizedReturnPct, 2);
  } finally {
    store.close();
  }
});

function makeStubAutopilot(day: string, currentEquity: number | null = null) {
  return {
    revision: 1,
    armed: false,
    armedAt: null,
    phase: 'disarmed' as const,
    wsMode: 'idle' as const,
    haltReason: null,
    day,
    calendarFresh: true,
    calendarWarning: null,
    policy: {
      executionMode: 'shadow' as const,
      buyOrderMode: 'marketable_limit' as const,
      maxOrderAmount: 1_000_000,
      maxPositionAmount: 2_500_000,
      maxPositions: 5,
      dailyLossLimit: 300_000,
      minCashReservePct: 15,
      maxSpreadBps: 50,
      maxSlippageTicks: 2,
      stopLossPct: 3.5,
      takeProfitPct: 8,
      useChandelierTrail: true,
      atrPeriod: 14,
      atrMultiplier: 2.5,
      useStudioCandidates: true,
      autoPostClose: true,
      protectiveResumeOnRestart: false,
    },
    effectiveLimits: {
      maxOrderAmount: 1_000_000,
      maxPositionAmount: 2_500_000,
      dailyLossLimit: 300_000,
      minCashReservePct: 15,
      maxPositions: 5,
      ledgerOrderCount: 0,
      ledgerBuyAllowed: true,
      ledgerProtectiveExitSlotsRemaining: 50,
    },
    lossLatch: {
      day,
      baselineEquity: currentEquity,
      currentEquity,
      drawdown: 0,
      dailyLossLimit: 300_000,
      locked: false,
    },
    session: {
      hasKisCredentials: true,
      hasHtsId: false,
      wsOwned: false,
      socketOwner: null,
      subscribedCodes: [],
      reconciledAt: null,
      lastDefensePollAt: null,
    },
    signalBook: null,
    positions: [],
    dailyClose: null,
    events: [],
    message: '',
  };
}

test('M1 regression: unconfigured account returns empty trades and multi-account DB never leaks account A legacy orders into account B', () => {
  const store = new Store(':memory:');
  const kisA = new KisClient({ key: 'k', secret: 's', account: '50111111', product: '01' }, fetch, 0);
  const kisB = new KisClient({ key: 'k', secret: 's', account: '50222222', product: '01' }, fetch, 0);
  const fpA = kisA.accountFingerprint();
  const fpB = kisB.accountFingerprint();

  const orderABuy = {
    requestId: 'req-a-buy-1',
    code: '005930',
    side: 'buy' as const,
    qty: 5,
    price: 70_000,
    createdAt: '2026-12-10T01:00:00.000Z',
    tradeDate: '20261210',
    status: 'filled' as const,
    brokerId: '00001001',
    organization: '06010',
    filled: 5,
    remaining: 0,
    fillAmount: 350_000,
    message: '체결',
  };
  const orderASell = {
    requestId: 'req-a-sell-1',
    code: '005930',
    side: 'sell' as const,
    qty: 5,
    price: 75_000,
    createdAt: '2026-12-10T03:00:00.000Z',
    tradeDate: '20261210',
    status: 'filled' as const,
    brokerId: '00001002',
    organization: '06010',
    filled: 5,
    remaining: 0,
    fillAmount: 375_000,
    message: '체결',
  };

  store.reconcileBrokerExecutionInTx({
    accountFingerprint: fpA,
    local: orderABuy,
    row: {
      brokerId: '00001001',
      organization: '06010',
      date: '20261210',
      code: '005930',
      name: '삼성전자',
      side: 'buy',
      qty: 5,
      price: 70_000,
      filled: 5,
      remaining: 0,
      cancelled: false,
      fillAmount: 350_000,
    },
    observedAt: '2026-12-10T01:05:00.000Z',
  });
  store.reconcileBrokerExecutionInTx({
    accountFingerprint: fpA,
    local: orderASell,
    row: {
      brokerId: '00001002',
      organization: '06010',
      date: '20261210',
      code: '005930',
      name: '삼성전자',
      side: 'sell',
      qty: 5,
      price: 75_000,
      filled: 5,
      remaining: 0,
      cancelled: false,
      fillAmount: 375_000,
    },
    observedAt: '2026-12-10T03:05:00.000Z',
  });
  store.savePaper(orderABuy);
  store.savePaper(orderASell);

  try {
    // 1) unconfigured 계좌 조회 시 레거시 paper_orders 포함 0건 반환
    const snapUnconfigured = buildPerformanceSnapshot(
      {
        store,
        getAccountFingerprint: () => 'unconfigured',
        getConnection: () => kisB.connection(),
        getAutopilotSnapshot: () => makeStubAutopilot('2026-12-11'),
        now: () => new Date('2026-12-11T03:00:00.000Z'),
      },
      { mode: 'kis', range: 'all' },
    );
    assert.equal(snapUnconfigured.roundTrips.length, 0);
    assert.equal(snapUnconfigured.summary.closedTradesCount, 0);

    // 2) 계좌 B 조회 시 계좌 A의 레거시 paper_orders가 혼입되지 않음
    const snapB = buildPerformanceSnapshot(
      {
        store,
        getAccountFingerprint: () => fpB,
        getConnection: () => kisB.connection(),
        getAutopilotSnapshot: () => makeStubAutopilot('2026-12-11'),
        now: () => new Date('2026-12-11T03:00:00.000Z'),
      },
      { mode: 'kis', range: 'all' },
    );
    assert.equal(snapB.roundTrips.length, 0);
    assert.equal(snapB.summary.closedTradesCount, 0);
    assert.equal(snapB.summary.unmatchedSellCount, 0);

    // 3) 계좌 A 조회 시 정상 1건 매칭
    const snapA = buildPerformanceSnapshot(
      {
        store,
        getAccountFingerprint: () => fpA,
        getConnection: () => kisA.connection(),
        getAutopilotSnapshot: () => makeStubAutopilot('2026-12-11'),
        now: () => new Date('2026-12-11T03:00:00.000Z'),
      },
      { mode: 'kis', range: 'all' },
    );
    assert.equal(snapA.roundTrips.length, 1);
    assert.equal(snapA.summary.closedTradesCount, 1);
  } finally {
    store.close();
  }
});

test('M2 regression: broker_executions with null request_id deduplicates against zero-padded paper_orders via normalized brokerKey', () => {
  assert.equal(normalizeBrokerOrderId('06010'), '6010');
  assert.equal(normalizeBrokerOrderId('00001001'), '1001');
  assert.equal(
    makeNormalizedBrokerKey('20261210', '06010', '00001001'),
    makeNormalizedBrokerKey('2026-12-10', '6010', '1001'),
  );

  const store = new Store(':memory:');
  const kis = new KisClient({ key: 'k', secret: 's', account: '50123456', product: '01' }, fetch, 0);
  const fp = kis.accountFingerprint();

  // broker_executions에 request_id = NULL (local 미전달) + 선행 0 제거 저장 ('6010', '1001' / '1002')
  store.reconcileBrokerExecutionInTx({
    accountFingerprint: fp,
    row: {
      brokerId: '00001001',
      organization: '06010',
      date: '20261210',
      code: '005930',
      name: '삼성전자',
      side: 'buy',
      qty: 5,
      price: 70_000,
      filled: 5,
      remaining: 0,
      cancelled: false,
      fillAmount: 350_000,
    },
    observedAt: '2026-12-10T01:05:00.000Z',
  });
  store.reconcileBrokerExecutionInTx({
    accountFingerprint: fp,
    row: {
      brokerId: '00001002',
      organization: '06010',
      date: '20261210',
      code: '005930',
      name: '삼성전자',
      side: 'sell',
      qty: 5,
      price: 76_000,
      filled: 5,
      remaining: 0,
      cancelled: false,
      fillAmount: 380_000,
    },
    observedAt: '2026-12-10T02:05:00.000Z',
  });

  // paper_orders에는 zero-padded 원문('06010', '00001001', '00001002')이 저장되어 있음
  store.savePaper({
    requestId: 'req-padded-buy',
    code: '005930',
    side: 'buy',
    qty: 5,
    price: 70_000,
    createdAt: '2026-12-10T01:00:00.000Z',
    tradeDate: '20261210',
    status: 'filled',
    brokerId: '00001001',
    organization: '06010',
    filled: 5,
    remaining: 0,
    fillAmount: 350_000,
    message: '체결',
  });
  store.savePaper({
    requestId: 'req-padded-sell',
    code: '005930',
    side: 'sell',
    qty: 5,
    price: 76_000,
    createdAt: '2026-12-10T02:00:00.000Z',
    tradeDate: '20261210',
    status: 'filled',
    brokerId: '00001002',
    organization: '06010',
    filled: 5,
    remaining: 0,
    fillAmount: 380_000,
    message: '체결',
  });

  try {
    const snap = buildPerformanceSnapshot(
      {
        store,
        getAccountFingerprint: () => fp,
        getConnection: () => kis.connection(),
        getAutopilotSnapshot: () => makeStubAutopilot('2026-12-11'),
        now: () => new Date('2026-12-11T03:00:00.000Z'),
      },
      { mode: 'kis', range: 'all' },
    );
    // 이중 카운팅 없이 정확히 1건의 라운드트립만 산출되어야 함
    assert.equal(snap.roundTrips.length, 1);
    assert.equal(snap.summary.closedTradesCount, 1);
    assert.equal(snap.roundTrips[0].qty, 5);
    assert.equal(snap.roundTrips[0].grossPnlWon, 30_000);
  } finally {
    store.close();
  }
});

test('m1 & Nit regression: non-trading weekend and stale prior-day balance skip synthetic intraday point, and demo qty=0 residual stays 0%', () => {
  const store = new Store(':memory:');
  const kis = new KisClient({ key: 'k', secret: 's', account: '50123456', product: '01' }, fetch, 0);
  const fp = kis.accountFingerprint();

  store.saveAutopilotDailyClose(
    fp,
    '2026-12-11',
    {
      day: '2026-12-11',
      completedAt: '2026-12-11T06:40:00.000Z',
      completeness: 'complete',
      completenessNote: null,
      baselineEquity: 10_000_000,
      closingEquity: 10_100_000,
      closingCash: 5_000_000,
      pnlAmount: 100_000,
      pnlPct: 1,
      ordersCount: 0,
      filledBuyCount: 0,
      filledSellCount: 0,
      carriedPositions: [],
      syncTriggered: false,
      syncStatus: null,
      journalId: null,
    },
    '2026-12-11T06:40:00.000Z',
  );

  try {
    // 1) 토요일(2026-12-12, 비영업일) 캐시 잔고로 합성 intraday 포인트 생성 금지
    const weekendSnap = buildPerformanceSnapshot(
      {
        store,
        getAccountFingerprint: () => fp,
        getConnection: () => ({
          ...kis.connection(),
          configured: true,
          connected: true,
          balance: { cash: 5_000_000, totalEquity: 10_100_000, positions: [] },
        }),
        getAutopilotSnapshot: () => makeStubAutopilot('2026-12-12', 10_100_000),
        now: () => new Date('2026-12-12T03:00:00.000Z'),
      },
      { mode: 'kis', range: 'all' },
    );
    assert.equal(weekendSnap.series.length, 1);
    assert.equal(weekendSnap.series[0].day, '2026-12-11');

    // 2) 영업일(2026-12-14 월요일)이라도 전영업일(2026-12-11) 오래된 잔고 스냅샷만 있으면 합성 intraday 포인트 생성 금지
    const staleSnap = buildPerformanceSnapshot(
      {
        store,
        getAccountFingerprint: () => fp,
        getConnection: () => ({
          ...kis.connection(),
          configured: true,
          connected: true,
          status: {
            ...kis.connection().status,
            lastSuccessAt: '2026-12-11T06:30:00.000Z',
          },
          balance: { cash: 5_000_000, totalEquity: 10_100_000, positions: [] },
        }),
        getAutopilotSnapshot: () => makeStubAutopilot('2026-12-14', null),
        now: () => new Date('2026-12-14T03:00:00.000Z'),
      },
      { mode: 'kis', range: 'all' },
    );
    assert.equal(staleSnap.series.length, 1);

    // 3) DEMO qty=0 잔존 포지션만 남았을 때 unrealizedReturnPct가 null이 아닌 0으로 일관성 유지
    store.update((state) => {
      state.positions = [{ code: '005930', qty: 0, average: 70_200 }];
    });
    const demoSnap = buildPerformanceSnapshot(
      {
        store,
        getAccountFingerprint: () => fp,
        getConnection: () => kis.connection(),
        getAutopilotSnapshot: () => makeStubAutopilot('2026-12-14', null),
        now: () => new Date('2026-12-14T03:00:00.000Z'),
      },
      { mode: 'demo', range: 'all' },
    );
    assert.equal(demoSnap.summary.unrealizedPnlWon, 0);
    assert.equal(demoSnap.summary.unrealizedReturnPct, 0);
  } finally {
    store.close();
  }
});

test('#470 m4 regression: split buy (09:10 partial -> 09:30 sell -> 10:00 final buy fill) preserves firstObservedAt FIFO ordering', () => {
  const store = new Store(':memory:');
  const kis = new KisClient({ key: 'k', secret: 's', account: '50123456', product: '01' }, fetch, 0);
  const fp = kis.accountFingerprint();
  try {
    // 09:10 KST (00:10Z) 분할 매수 1차 체결 (5주 @ 50,000)
    store.reconcileBrokerExecutionInTx({
      accountFingerprint: fp,
      row: {
        brokerId: '00002001',
        organization: '06010',
        date: '20261215',
        code: '005930',
        name: '삼성전자',
        side: 'buy',
        qty: 10,
        price: 50_000,
        filled: 5,
        remaining: 5,
        cancelled: false,
        fillAmount: 250_000,
      },
      observedAt: '2026-12-15T00:10:00.000Z',
    });

    // 09:30 KST (00:30Z) 교차 매도 체결 (5주 @ 55,000)
    store.reconcileBrokerExecutionInTx({
      accountFingerprint: fp,
      row: {
        brokerId: '00002002',
        organization: '06010',
        date: '20261215',
        code: '005930',
        name: '삼성전자',
        side: 'sell',
        qty: 5,
        price: 55_000,
        filled: 5,
        remaining: 0,
        cancelled: false,
        fillAmount: 275_000,
      },
      observedAt: '2026-12-15T00:30:00.000Z',
    });

    // 10:00 KST (01:00Z) 동일 매수 주문 잔량 추가 체결 (누적 10주 @ 50,000)
    store.reconcileBrokerExecutionInTx({
      accountFingerprint: fp,
      row: {
        brokerId: '00002001',
        organization: '06010',
        date: '20261215',
        code: '005930',
        name: '삼성전자',
        side: 'buy',
        qty: 10,
        price: 50_000,
        filled: 10,
        remaining: 0,
        cancelled: false,
        fillAmount: 500_000,
      },
      observedAt: '2026-12-15T01:00:00.000Z',
    });

    const executions = store.listBrokerExecutions(fp);
    assert.equal(executions.length, 2);
    // 최초 체결 시각(00:10Z) 기준으로 매수가 매도(00:30Z)보다 앞서 정렬되어야 한다.
    assert.equal(executions[0].side, 'buy');
    assert.equal(executions[0].cumFilledQty, 10);
    assert.equal(executions[0].observedAt, '2026-12-15T01:00:00.000Z');
    assert.equal(executions[0].firstObservedAt, '2026-12-15T00:10:00.000Z');
    assert.equal(executions[1].side, 'sell');
    assert.equal(executions[1].firstObservedAt, '2026-12-15T00:30:00.000Z');

    const snap = buildPerformanceSnapshot(
      {
        store,
        getAccountFingerprint: () => fp,
        getConnection: () => kis.connection(),
        getAutopilotSnapshot: () => makeStubAutopilot('2026-12-15', null),
        now: () => new Date('2026-12-15T02:00:00.000Z'),
      },
      { mode: 'kis', range: 'all' },
    );
    assert.equal(snap.summary.closedTradesCount, 1);
    assert.equal(snap.summary.unmatchedSellCount, 0);
    assert.equal(snap.roundTrips[0].matchStatus, 'matched');
    assert.equal(snap.roundTrips[0].grossPnlWon, 25_000);
    assert.equal(snap.roundTrips[0].buyAt, '2026-12-15T00:10:00.000Z');
  } finally {
    store.close();
  }
});

test('#470 unconfigured guard: buildPerformanceSnapshot and buildKisPerformanceSummary return immediately before DB close lookup or intraday synthesis', () => {
  const store = new Store(':memory:');
  const kis = new KisClient({ key: 'k', secret: 's', account: '50123456', product: '01' }, fetch, 0);
  try {
    // DB에 'unconfigured' 잔존 일별 마감 행이 존재하더라도 절대 조회·노출되어서는 안 된다.
    store.saveAutopilotDailyClose('unconfigured', '2026-12-14', {
      day: '2026-12-14',
      completedAt: '2026-12-14T06:35:00.000Z',
      completeness: 'complete',
      completenessNote: null,
      baselineEquity: 10_000_000,
      closingEquity: 10_500_000,
      closingCash: 5_000_000,
      pnlAmount: 500_000,
      pnlPct: 5,
      ordersCount: 2,
      filledBuyCount: 1,
      filledSellCount: 1,
      carriedPositions: [],
      syncTriggered: false,
      syncStatus: null,
      journalId: null,
    }, '2026-12-14T06:35:00.000Z');

    let dailyCloseLookups = 0;
    const guardedStore = Object.assign(Object.create(Object.getPrototypeOf(store)), store, {
      listAutopilotDailyCloses(accountFingerprint: string) {
        dailyCloseLookups += 1;
        return store.listAutopilotDailyCloses(accountFingerprint);
      },
    }) as Store;

    const liveConn = {
      ...kis.connection(),
      configured: true,
      connected: true,
      status: { ...kis.connection().status, lastSuccessAt: '2026-12-15T01:00:00.000Z' },
      balance: { cash: 5_000_000, totalEquity: 11_000_000, positions: [] },
    };

    for (const acc of ['unconfigured', ' UNCONFIGURED ', '', '   ']) {
      const deps = {
        store: guardedStore,
        getAccountFingerprint: () => acc,
        getConnection: () => liveConn,
        getAutopilotSnapshot: () => makeStubAutopilot('2026-12-15', 11_000_000),
        now: () => new Date('2026-12-15T02:00:00.000Z'),
      };
      const snap = buildPerformanceSnapshot(deps, { mode: 'kis', range: 'all' });
      assert.equal(snap.series.length, 0);
      assert.equal(snap.roundTrips.length, 0);
      assert.equal(snap.summary.observedDays, 0);
      assert.equal(snap.summary.currentEquity, null);

      const summary = buildKisPerformanceSummary(deps);
      assert.equal(summary, null);
    }
    assert.equal(dailyCloseLookups, 0);
  } finally {
    store.close();
  }
});

test('#470 exportJson whitelist: serialized payload leaks 0 bytes of id, brokerId, organization, requestId, exec:, or paper:', () => {
  const { roundTrips } = computeTradeRoundTrips([
    {
      id: 'exec:20261215:06010:999888',
      requestId: 'req-buy-secret-111',
      code: '005930',
      name: '삼성전자',
      side: 'buy',
      qty: 5,
      amountWon: 350_000,
      executedAt: '2026-12-15T00:10:00.000Z',
      tradeDay: '2026-12-15',
      assetKind: 'stock',
      costSource: 'estimated',
    },
    {
      id: 'paper:req-sell-secret-222',
      requestId: 'req-sell-secret-222',
      code: '005930',
      name: '삼성전자',
      side: 'sell',
      qty: 5,
      amountWon: 375_000,
      executedAt: '2026-12-15T01:10:00.000Z',
      tradeDay: '2026-12-15',
      assetKind: 'stock',
      costSource: 'estimated',
    },
  ]);
  const summary = summarizePerformance({
    mode: 'kis',
    series: computeDailyPerformanceSeries([], null, 'all'),
    roundTrips,
    unrealizedPnlWon: null,
    unrealizedReturnPct: null,
  });

  // 임의의 내부 식별자 키가 붙어 있어도 화이트리스트 직렬화가 원천 제거해야 한다.
  const tainted = roundTrips.map((rt) => ({
    ...rt,
    brokerId: '999888',
    organization: '06010',
    requestId: 'req-extra-secret',
  }));
  const payload = buildSafeTradeRoundTripsExportPayload('kis', summary, tainted);
  const serialized = JSON.stringify(payload, null, 2);

  for (const forbidden of ['"id"', 'brokerId', 'organization', 'requestId', 'exec:', 'paper:', '999888', '06010', 'req-buy-secret-111', 'req-sell-secret-222']) {
    assert.equal(serialized.includes(forbidden), false, `금지 문자열(${forbidden})이 내보내기 JSON에 포함됨`);
  }
  assert.equal(payload.roundTrips.length, 1);
  assert.equal(payload.roundTrips[0].code, '005930');
  assert.equal(payload.roundTrips[0].grossPnlWon, 25_000);
});
