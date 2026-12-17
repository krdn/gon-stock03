import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { KisClient, KisNotSent } from '../server/kis.ts';
import { Store } from '../server/store.ts';
import {
  AUTOPILOT_SUBMIT_CAPABILITY,
  PaperBroker,
  PaperLocalRejectedError,
} from '../server/paper.ts';
import {
  computeAutopilotSignalKey,
  planAutopilotBuyOrder,
  planAutopilotSellOrder,
} from '../server/autopilot/execution-planner.ts';
import {
  aggregateRealizedSlippageSamples,
  computeMidSlippageBps,
  computeRealizedSlippageBps,
} from '../server/research/execution-slippage.ts';
import { DEFAULT_PAPER_AUTOPILOT_POLICY } from '../shared/paper-autopilot.ts';
import type { KisOrderbook, KisQuote } from '../shared/model.ts';

const TEST_DAY_ISO = '2026-12-04'; // 금요일 KRX 정규 거래일
const TEST_DAY_YMD = '20261204';
const TEST_REGULAR_NOW_ISO = '2026-12-04T00:02:14.000Z'; // 2026-12-04 09:02:14 KST
const TEST_REGULAR_NOW_MS = Date.parse(TEST_REGULAR_NOW_ISO);

function makeOrderbook(params: {
  code: string;
  ask1: number;
  bid1: number;
  tick: number;
  observedAt?: string;
  expectedPrice?: number;
  askQty?: number;
  bidQty?: number;
}): KisOrderbook {
  const {
    code,
    ask1,
    bid1,
    tick,
    observedAt = TEST_REGULAR_NOW_ISO,
    expectedPrice,
    askQty = 100,
    bidQty = 100,
  } = params;
  return {
    code,
    asks: [
      { level: 1, price: ask1, qty: askQty },
      { level: 2, price: ask1 + tick, qty: askQty },
      { level: 3, price: ask1 + tick * 2, qty: askQty },
    ],
    bids: [
      { level: 1, price: bid1, qty: bidQty },
      { level: 2, price: Math.max(tick, bid1 - tick), qty: bidQty },
      { level: 3, price: Math.max(tick, bid1 - tick * 2), qty: bidQty },
    ],
    totalAskQty: askQty * 3,
    totalBidQty: bidQty * 3,
    asprTime: '090214',
    observedAt,
    ...(expectedPrice !== undefined ? { expectedPrice } : {}),
  };
}

function makeQuote(params: {
  code: string;
  price: number;
  tick: number;
  lower?: number;
  upper?: number;
  stopped?: boolean;
  receivedAt?: string;
}): KisQuote {
  const {
    code,
    price,
    tick,
    lower = Math.floor((price * 0.7) / tick) * tick,
    upper = Math.floor((price * 1.3) / tick) * tick,
    stopped = false,
    receivedAt = TEST_REGULAR_NOW_ISO,
  } = params;
  return {
    code,
    price,
    change: 0.5,
    lower,
    upper,
    tickSize: tick,
    stopped,
    liquidation: false,
    receivedAt,
  };
}

function createIssue490Harness(readNowMs: () => number) {
  const state = {
    cash: '50000000',
    totalEquity: '50000000',
    nonCreditCash: '50000000',
    nonCreditQty: '500',
    priceByCode: {
      '005930': { price: '70100', lower: '49000', upper: '91000', tick: '100', stopped: false },
      '069500': { price: '40005', lower: '28000', upper: '52000', tick: '5', stopped: false },
    } as Record<string, { price: string; lower: string; upper: string; tick: string; stopped: boolean }>,
    orderbookByCode: {
      '005930': makeOrderbook({
        code: '005930',
        ask1: 70_100,
        bid1: 70_000,
        tick: 100,
        expectedPrice: 69_800,
      }),
      '069500': makeOrderbook({
        code: '069500',
        ask1: 40_005,
        bid1: 40_000,
        tick: 5,
        expectedPrice: 39_950,
      }),
    } as Record<string, KisOrderbook>,
    positions: [] as Record<string, string>[],
    rows: [] as Record<string, string | undefined>[],
    nextSeq: 1,
  };

  const transport: typeof fetch = async (url) => {
    const parsedUrl = new URL(String(url));
    const path = parsedUrl.pathname;
    const nowIso = new Date(readNowMs()).toUTCString();
    if (path.endsWith('/tokenP')) {
      return Response.json({ access_token: 'synthetic-token', expires_in: 86_400 });
    }
    if (path.endsWith('/inquire-balance')) {
      return Response.json({
        rt_cd: '0',
        output1: state.positions,
        output2: [{ dnca_tot_amt: state.cash, tot_evlu_amt: state.totalEquity }],
      });
    }
    if (path.endsWith('/inquire-price')) {
      const code = parsedUrl.searchParams.get('FID_INPUT_ISCD') ?? '005930';
      const q = state.priceByCode[code] ?? state.priceByCode['005930']!;
      return new Response(
        JSON.stringify({
          rt_cd: '0',
          output: {
            stck_shrn_iscd: code,
            stck_prpr: q.price,
            prdy_ctrt: '0.5',
            stck_mxpr: q.upper,
            stck_llam: q.lower,
            aspr_unit: q.tick,
            temp_stop_yn: q.stopped ? 'Y' : 'N',
            sltr_yn: 'N',
          },
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json', date: nowIso },
        },
      );
    }
    if (path.endsWith('/inquire-asking-price-exp-ccn')) {
      const code = parsedUrl.searchParams.get('FID_INPUT_ISCD') ?? '005930';
      const book = state.orderbookByCode[code] ?? state.orderbookByCode['005930']!;
      const output1: Record<string, string> = {
        aspr_acpt_hour: book.asprTime ?? '090214',
        total_askp_rsqn: String(book.totalAskQty),
        total_bidp_rsqn: String(book.totalBidQty),
      };
      for (let i = 1; i <= 10; i++) {
        const ask = book.asks.find((a) => a.level === i);
        const bid = book.bids.find((b) => b.level === i);
        output1[`askp${i}`] = ask ? String(ask.price) : '0';
        output1[`askp_rsqn${i}`] = ask ? String(ask.qty) : '0';
        output1[`bidp${i}`] = bid ? String(bid.price) : '0';
        output1[`bidp_rsqn${i}`] = bid ? String(bid.qty) : '0';
      }
      const output2: Record<string, string> =
        book.expectedPrice !== undefined
          ? { antc_cnpr: String(book.expectedPrice) }
          : { antc_cnpr: '0' };
      return new Response(JSON.stringify({ rt_cd: '0', output1, output2 }), {
        status: 200,
        headers: { 'content-type': 'application/json', date: nowIso },
      });
    }
    if (path.endsWith('/inquire-psbl-order')) {
      return Response.json({
        rt_cd: '0',
        output: {
          nrcvb_buy_qty: state.nonCreditQty,
          nrcvb_buy_amt: state.nonCreditCash,
          ord_psbl_cash: state.cash,
        },
      });
    }
    if (path.endsWith('/inquire-daily-ccld')) {
      const targetDt = parsedUrl.searchParams.get('INQR_STRT_DT');
      return new Response(
        JSON.stringify({
          rt_cd: '0',
          output1: state.rows.filter((r) => r.ord_dt === targetDt),
          ctx_area_fk100: '',
          ctx_area_nk100: '',
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json', tr_cont: '', date: nowIso },
        },
      );
    }
    if (path.endsWith('/order-cash')) {
      const odno = String(1000 + state.nextSeq++);
      return Response.json({
        rt_cd: '0',
        output: { ODNO: odno, KRX_FWDG_ORD_ORGNO: '01234' },
      });
    }
    throw new Error(`예상치 못한 KIS 요청 경로: ${path}`);
  };

  const store = new Store(':memory:');
  store.saveMasters([
    {
      exchange: 'KOSPI',
      source: 'synthetic',
      sha256: 'a'.repeat(64),
      collectedAt: '2026-12-04T00:00:00.000Z',
      rows: [
        {
          code: '005930',
          isin: 'KR7005930003',
          name: '삼성전자',
          exchange: 'KOSPI',
          kind: 'stock',
          group: 'ST',
        },
        {
          code: '069500',
          isin: 'KR7069500007',
          name: 'KODEX 200',
          exchange: 'KOSPI',
          kind: 'etf',
          group: 'EF',
        },
      ],
    },
  ]);

  const kis = new KisClient(
    { key: 'synthetic-key', secret: 'synthetic-secret', account: '00000000', product: '01' },
    transport,
    0,
    undefined,
    readNowMs,
    { ipc: false },
  );
  const broker = new PaperBroker(store, kis);
  return { store, kis, broker, state };
}

test('#490-1: execution-planner 4개 경로 모두 expectedPrice > 0 잔류 시 1호가·중간가를 정상 산출하고 잠김·교차 호가(bid1 >= ask1) 오염을 차단한다', async () => {
  const risk = {
    halted: false,
    maxOrder: 5_000_000,
    maxPosition: 10_000_000,
    dailyLoss: 500_000,
    updatedAt: TEST_REGULAR_NOW_ISO,
  };
  const quoteStock = makeQuote({ code: '005930', price: 70_100, tick: 100 });
  const residualAntcBook = makeOrderbook({
    code: '005930',
    ask1: 70_100,
    bid1: 70_000,
    tick: 100,
    expectedPrice: 69_700, // KIS FHKST01010200 시초 예상체결가 상시 잔류 재현
  });

  // 1) planAutopilotBuyOrder - market 모드
  const marketBuyPlan = await planAutopilotBuyOrder({
    code: '005930',
    kind: 'stock',
    policy: { ...DEFAULT_PAPER_AUTOPILOT_POLICY, buyOrderMode: 'market' },
    risk,
    quote: quoteStock,
    orderbook: residualAntcBook,
    nowMs: TEST_REGULAR_NOW_MS,
    candidateBudget: 1_000_000,
    exposureRoom: 5_000_000,
    baselineEquity: 20_000_000,
    balanceCash: 20_000_000,
    heldQty: 0,
    activePositionCodes: new Set(),
    brokerOrders: [],
    fetchBuyingPower: async () => ({ qty: 100, cash: 20_000_000 }),
  });
  assert.equal(marketBuyPlan.ok, true);
  if (marketBuyPlan.ok) {
    assert.equal(marketBuyPlan.bestAsk1, 70_100);
    assert.equal(marketBuyPlan.bestMidPrice, 70_050);
  }

  // 2) planAutopilotBuyOrder - marketable_limit 모드
  const limitBuyPlan = await planAutopilotBuyOrder({
    code: '005930',
    kind: 'stock',
    policy: { ...DEFAULT_PAPER_AUTOPILOT_POLICY, buyOrderMode: 'marketable_limit' },
    risk,
    quote: quoteStock,
    orderbook: residualAntcBook,
    nowMs: TEST_REGULAR_NOW_MS,
    candidateBudget: 1_000_000,
    exposureRoom: 5_000_000,
    baselineEquity: 20_000_000,
    balanceCash: 20_000_000,
    heldQty: 0,
    activePositionCodes: new Set(),
    brokerOrders: [],
    fetchBuyingPower: async () => ({ qty: 100, cash: 20_000_000 }),
  });
  assert.equal(limitBuyPlan.ok, true);
  if (limitBuyPlan.ok) {
    assert.equal(limitBuyPlan.bestAsk1, 70_100);
    assert.equal(limitBuyPlan.bestMidPrice, 70_050);
  }

  // 3) planAutopilotSellOrder - protective_exit (정상 비교차 양방향 1호가 + expectedPrice 잔류)
  const protectiveNormal = planAutopilotSellOrder({
    code: '005930',
    kind: 'stock',
    intent: 'protective_exit',
    policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
    risk,
    quote: quoteStock,
    orderbook: residualAntcBook,
    nowMs: TEST_REGULAR_NOW_MS,
    sellableQty: 2,
  });
  assert.equal(protectiveNormal.ok, true);
  if (protectiveNormal.ok) {
    assert.equal(protectiveNormal.bestBid1, 70_000);
    assert.equal(protectiveNormal.bestMidPrice, 70_050);
  }

  // 3-b) protective_exit에서 잠김(ask1 === bid1) 및 교차(bid1 > ask1) 호가는 시장가 청산은 허용하되 bestBid1·bestMidPrice 오염을 차단(엄격한 > 검증)
  for (const [ask1, bid1] of [
    [70_000, 70_000],
    [70_000, 70_100],
  ] as const) {
    const crossedProtective = planAutopilotSellOrder({
      code: '005930',
      kind: 'stock',
      intent: 'protective_exit',
      policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
      risk,
      quote: quoteStock,
      orderbook: makeOrderbook({ code: '005930', ask1, bid1, tick: 100 }),
      nowMs: TEST_REGULAR_NOW_MS,
      sellableQty: 2,
    });
    assert.equal(crossedProtective.ok, true);
    if (crossedProtective.ok) {
      assert.equal(crossedProtective.bestBid1, undefined);
      assert.equal(crossedProtective.bestMidPrice, undefined);
    }
  }

  // 4) planAutopilotSellOrder - take_profit_exit (expectedPrice 잔류)
  const quoteEtf = makeQuote({ code: '069500', price: 40_005, tick: 5 });
  const residualEtfBook = makeOrderbook({
    code: '069500',
    ask1: 40_005,
    bid1: 40_000,
    tick: 5,
    expectedPrice: 39_900,
  });
  const takeProfitPlan = planAutopilotSellOrder({
    code: '069500',
    kind: 'etf',
    intent: 'take_profit_exit',
    policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
    risk,
    quote: quoteEtf,
    orderbook: residualEtfBook,
    nowMs: TEST_REGULAR_NOW_MS,
    sellableQty: 3,
  });
  assert.equal(takeProfitPlan.ok, true);
  if (takeProfitPlan.ok) {
    assert.equal(takeProfitPlan.bestBid1, 40_000);
    assert.equal(takeProfitPlan.bestMidPrice, 40_002.5);
  }
});

test('#490-2: 정규장 중 orderbook.expectedPrice > 0 상시 잔류 시에도 decisionQuotePrice·decisionMidPrice 정상 기록 및 폴백 3곳·슬리피지 표본 복구 검증', async (t) => {
  let currentNowMs = TEST_REGULAR_NOW_MS;
  t.mock.timers.enable({ apis: ['Date'], now: new Date(TEST_REGULAR_NOW_ISO) });
  const h = createIssue490Harness(() => currentNowMs);
  const advanceTo = (iso: string) => {
    currentNowMs = Date.parse(iso);
    t.mock.timers.setTime(currentNowMs);
    h.state.orderbookByCode['005930'] = makeOrderbook({
      code: '005930',
      ask1: 70_100,
      bid1: 70_000,
      tick: 100,
      observedAt: iso,
      expectedPrice: 69_800,
    });
    h.state.orderbookByCode['069500'] = makeOrderbook({
      code: '069500',
      ask1: 40_005,
      bid1: 40_000,
      tick: 5,
      observedAt: iso,
      expectedPrice: 39_950,
    });
  };

  try {
    advanceTo(TEST_REGULAR_NOW_ISO);
    const accountFp = h.kis.accountFingerprint();
    h.store.seedOrRaiseAutopilotBaseline({
      account: accountFp,
      day: TEST_DAY_ISO,
      currentEquity: 50_000_000,
      candidateBaselineEquity: 50_000_000,
      dailyLossLimit: 1_000_000,
      nowIso: TEST_REGULAR_NOW_ISO,
    });
    h.store.saveAutopilotBaselineState(accountFp, TEST_DAY_ISO, {
      unverified: false,
      preOpenVerified: true,
      reason: null,
      updatedAt: TEST_REGULAR_NOW_ISO,
    });
    const { revision, policy } = h.store.updateAutopilotPolicy(1, {
      executionMode: 'live_paper',
      buyOrderMode: 'marketable_limit',
    });

    // (a) 정규장 매수 (planner bestAsk1/bestMidPrice 주입 + freshAutopilotBook.expectedPrice = 69_800 상시 잔류)
    const buyPlan = await planAutopilotBuyOrder({
      code: '005930',
      kind: 'stock',
      policy,
      risk: h.store.read().risk,
      quote: await h.kis.quote('005930'),
      orderbook: await h.kis.orderbook('005930', true),
      nowMs: currentNowMs,
      candidateBudget: 300_000,
      exposureRoom: 2_500_000,
      baselineEquity: 50_000_000,
      balanceCash: 50_000_000,
      heldQty: 0,
      activePositionCodes: new Set(),
      brokerOrders: [],
      fetchBuyingPower: (c, p) => h.kis.buyingPower(c, p),
    });
    assert.equal(buyPlan.ok, true);
    if (!buyPlan.ok) return;

    const submittedBuy = await h.broker.submit(
      buyPlan.order,
      () => {},
      undefined,
      undefined,
      {
        capability: AUTOPILOT_SUBMIT_CAPABILITY,
        account: accountFp,
        day: TEST_DAY_ISO,
        signalKey: computeAutopilotSignalKey({
          account: accountFp,
          day: TEST_DAY_ISO,
          code: '005930',
          intent: 'entry',
          signalBucket: '490-buy-planned',
        }),
        intent: 'entry',
        assetKind: 'stock',
        policy,
        expectedPolicyRevision: revision,
        bestAsk1: buyPlan.bestAsk1,
        bestMidPrice: buyPlan.bestMidPrice,
      },
    );
    assert.equal(submittedBuy.decisionQuoteUnavailableReason, undefined);
    assert.equal(submittedBuy.decisionQuotePrice, 70_100);
    assert.equal(submittedBuy.decisionMidPrice, 70_050);
    assert.equal(submittedBuy.decisionQuoteSource, 'orderbook_ask1');

    h.state.rows.push({
      odno: submittedBuy.brokerId!,
      ord_gno_brno: '01234',
      ord_dt: TEST_DAY_YMD,
      pdno: '005930',
      prdt_name: '삼성전자',
      sll_buy_dvsn_cd: '02',
      ord_qty: String(submittedBuy.qty),
      ord_unpr: String(submittedBuy.price),
      ord_dvsn_cd: '00',
      tot_ccld_qty: String(submittedBuy.qty),
      tot_ccld_amt: String(submittedBuy.qty * 70_100),
      rmn_qty: '0',
      cncl_yn: 'N',
    });
    await h.broker.refresh();

    // (b) paper.ts 폴백 경로(bestAsk1·bestMidPrice 미전달) 검증: expectedPrice > 0 잔류 시에도 freshAutopilotBook 비교차 1호가로 정상 기록
    advanceTo('2026-12-04T00:05:00.000Z'); // 09:05:00 KST
    const fallbackBuy = await h.broker.submit(
      { requestId: randomUUID(), code: '005930', side: 'buy', qty: 1, price: 70_100 },
      () => {},
      undefined,
      undefined,
      {
        capability: AUTOPILOT_SUBMIT_CAPABILITY,
        account: accountFp,
        day: TEST_DAY_ISO,
        signalKey: computeAutopilotSignalKey({
          account: accountFp,
          day: TEST_DAY_ISO,
          code: '005930',
          intent: 'entry',
          signalBucket: '490-buy-fallback',
        }),
        intent: 'entry',
        assetKind: 'stock',
        policy,
        expectedPolicyRevision: revision,
      },
    );
    assert.equal(fallbackBuy.decisionQuoteUnavailableReason, undefined);
    assert.equal(fallbackBuy.decisionQuotePrice, 70_100);
    assert.equal(fallbackBuy.decisionMidPrice, 70_050);
    assert.equal(fallbackBuy.decisionQuoteSource, 'orderbook_ask1');

    h.state.rows.push({
      odno: fallbackBuy.brokerId!,
      ord_gno_brno: '01234',
      ord_dt: TEST_DAY_YMD,
      pdno: '005930',
      prdt_name: '삼성전자',
      sll_buy_dvsn_cd: '02',
      ord_qty: '1',
      ord_unpr: '70100',
      ord_dvsn_cd: '00',
      tot_ccld_qty: '1',
      tot_ccld_amt: '70100',
      rmn_qty: '0',
      cncl_yn: 'N',
    });
    await h.broker.refresh();

    // (c) paper.ts 매도 폴백 경로(protective_exit · bestBid1/bestMidPrice 미전달 + peekFreshOrderbook expectedPrice > 0 잔류)
    advanceTo('2026-12-04T01:10:00.000Z'); // 10:10:00 KST
    h.state.positions = [
      {
        pdno: '069500',
        prdt_name: 'KODEX 200',
        hldg_qty: '4',
        ord_psbl_qty: '4',
        pchs_avg_pric: '40000',
        prpr: '40005',
      },
    ];
    h.store.saveAutopilotPosition(accountFp, {
      code: '069500',
      name: 'KODEX 200',
      kind: 'etf',
      qty: 4,
      sellableQty: 4,
      averagePrice: 40_000,
      currentPrice: 40_005,
      highestPrice: 40_100,
      atrValue: 150,
      stopLossPrice: 39_000,
      chandelierStopPrice: null,
      effectiveStopPrice: 39_000,
      takeProfitPrice: 41_500,
      distanceToStopPct: 2.57,
      entryDay: TEST_DAY_ISO,
      carriedOver: false,
      managedByAutopilot: true,
      managedQty: 4,
      updatedAt: '2026-12-04T01:10:00.000Z',
    });
    // 인메모리 호가 캐시 예열(expectedPrice: 39_950 잔류)
    const cachedEtfBook = await h.kis.orderbook('069500', true);
    assert.equal(cachedEtfBook.expectedPrice, 39_950);

    const fallbackSell = await h.broker.submit(
      {
        requestId: randomUUID(),
        code: '069500',
        side: 'sell',
        qty: 1,
        price: 0,
        orderType: 'market',
      },
      () => {},
      undefined,
      undefined,
      {
        capability: AUTOPILOT_SUBMIT_CAPABILITY,
        account: accountFp,
        day: TEST_DAY_ISO,
        signalKey: computeAutopilotSignalKey({
          account: accountFp,
          day: TEST_DAY_ISO,
          code: '069500',
          intent: 'protective_exit',
          signalBucket: '490-sell-fallback',
        }),
        intent: 'protective_exit',
        assetKind: 'etf',
        policy,
        expectedPolicyRevision: revision,
        managedSellCap: 4,
      },
    );
    assert.equal(fallbackSell.decisionQuoteUnavailableReason, undefined);
    assert.equal(fallbackSell.decisionQuotePrice, 40_000);
    assert.equal(fallbackSell.decisionMidPrice, 40_002.5);
    assert.equal(fallbackSell.decisionQuoteSource, 'orderbook_bid1');

    h.state.rows.push({
      odno: fallbackSell.brokerId!,
      ord_gno_brno: '01234',
      ord_dt: TEST_DAY_YMD,
      pdno: '069500',
      prdt_name: 'KODEX 200',
      sll_buy_dvsn_cd: '01',
      ord_qty: '1',
      ord_unpr: '0',
      ord_dvsn_cd: '01',
      tot_ccld_qty: '1',
      tot_ccld_amt: '40000',
      rmn_qty: '0',
      cncl_yn: 'N',
    });
    await h.broker.refresh();

    // (d) 원장 broker_executions 및 실측 슬리피지 표본 수집 복구 검증
    const execRows = h.store.brokerExecutions(accountFp);
    assert.equal(execRows.length, 3);
    for (const row of execRows) {
      assert.equal(row.decisionQuoteUnavailableReason, null);
      assert.ok(row.decisionQuotePrice !== null && row.decisionQuotePrice > 0);
      assert.ok(row.decisionMidPrice !== null && row.decisionMidPrice > 0);
      assert.notEqual(
        computeRealizedSlippageBps({
          side: row.side,
          decisionQuotePrice: row.decisionQuotePrice,
          avgFillPrice: row.derivedAvgPrice,
        }),
        null,
      );
      assert.notEqual(
        computeMidSlippageBps({
          side: row.side,
          decisionMidPrice: row.decisionMidPrice,
          avgFillPrice: row.derivedAvgPrice,
        }),
        null,
      );
    }
    const aggregated = aggregateRealizedSlippageSamples(
      execRows.map((row) => ({
        side: row.side,
        assetKind: row.assetKind,
        filledQty: row.deltaFilledQty,
        filledAmtWon: row.deltaFilledAmtWon,
        decisionQuotePrice: row.decisionQuotePrice!,
        decisionQuoteSource: row.decisionQuoteSource,
        decisionMidPrice: row.decisionMidPrice,
      })),
    );
    assert.equal(aggregated.sampleCount, 3);
    assert.equal(aggregated.midSampleCount, 3);
  } finally {
    h.store.close();
  }
});

test('#490-3: 개장 전·장마감 동시호가·실시간 정지/VI(isRealtimeHalted·quote.stopped)·교차/잠김 호가(bid1 >= ask1)에서는 PRE_OPEN_OR_AUCTION 기록 또는 주문 차단이 유지된다', async (t) => {
  let currentNowMs = TEST_REGULAR_NOW_MS;
  t.mock.timers.enable({ apis: ['Date'], now: new Date(TEST_REGULAR_NOW_ISO) });
  const h = createIssue490Harness(() => currentNowMs);
  const setClock = (iso: string) => {
    currentNowMs = Date.parse(iso);
    t.mock.timers.setTime(currentNowMs);
  };

  try {
    const accountFp = h.kis.accountFingerprint();
    h.store.seedOrRaiseAutopilotBaseline({
      account: accountFp,
      day: TEST_DAY_ISO,
      currentEquity: 50_000_000,
      candidateBaselineEquity: 50_000_000,
      dailyLossLimit: 1_000_000,
      nowIso: TEST_REGULAR_NOW_ISO,
    });
    h.store.saveAutopilotBaselineState(accountFp, TEST_DAY_ISO, {
      unverified: false,
      preOpenVerified: true,
      reason: null,
      updatedAt: TEST_REGULAR_NOW_ISO,
    });
    const { revision, policy } = h.store.updateAutopilotPolicy(1, {
      executionMode: 'live_paper',
      buyOrderMode: 'marketable_limit',
    });
    h.state.positions = [
      {
        pdno: '069500',
        prdt_name: 'KODEX 200',
        hldg_qty: '6',
        ord_psbl_qty: '6',
        pchs_avg_pric: '40000',
        prpr: '40005',
      },
    ];
    h.store.saveAutopilotPosition(accountFp, {
      code: '069500',
      name: 'KODEX 200',
      kind: 'etf',
      qty: 6,
      sellableQty: 6,
      averagePrice: 40_000,
      currentPrice: 40_005,
      highestPrice: 40_100,
      atrValue: 150,
      stopLossPrice: 39_000,
      chandelierStopPrice: null,
      effectiveStopPrice: 39_000,
      takeProfitPrice: 41_500,
      distanceToStopPct: 2.57,
      entryDay: TEST_DAY_ISO,
      carriedOver: false,
      managedByAutopilot: true,
      managedQty: 6,
      updatedAt: TEST_REGULAR_NOW_ISO,
    });

    // 1) 개장 전 동시호가(08:55:00 KST, decisionNowMs < openMs): PRE_OPEN_OR_AUCTION 기록, 자율 주문은 정규장 밖으로 차단
    h.store.seedOrRaiseAutopilotBaseline({
      account: accountFp,
      day: TEST_DAY_ISO,
      currentEquity: 50_000_000,
      candidateBaselineEquity: 50_000_000,
      dailyLossLimit: 1_000_000,
      nowIso: '2026-12-03T23:50:00.000Z',
    });
    h.store.saveAutopilotBaselineState(accountFp, TEST_DAY_ISO, {
      unverified: false,
      preOpenVerified: true,
      reason: null,
      updatedAt: '2026-12-03T23:50:00.000Z',
    });
    setClock('2026-12-03T23:55:00.000Z'); // 2026-12-04 08:55:00 KST
    h.state.orderbookByCode['005930'] = makeOrderbook({
      code: '005930',
      ask1: 70_100,
      bid1: 70_000,
      tick: 100,
      observedAt: '2026-12-03T23:55:00.000Z',
    });
    const preOpenOrder = await h.broker.submit({
      requestId: randomUUID(),
      code: '005930',
      side: 'buy',
      qty: 1,
      price: 70_100,
    });
    assert.equal(preOpenOrder.decisionQuoteUnavailableReason, 'PRE_OPEN_OR_AUCTION');
    assert.equal(preOpenOrder.decisionQuotePrice, undefined);
    assert.equal(preOpenOrder.decisionMidPrice, undefined);
    h.state.rows.push({
      odno: preOpenOrder.brokerId!,
      ord_gno_brno: '01234',
      ord_dt: TEST_DAY_YMD,
      pdno: '005930',
      prdt_name: '삼성전자',
      sll_buy_dvsn_cd: '02',
      ord_qty: '1',
      ord_unpr: '70100',
      ord_dvsn_cd: '00',
      tot_ccld_qty: '1',
      tot_ccld_amt: '70100',
      rmn_qty: '0',
      cncl_yn: 'N',
    });
    await h.broker.refresh();

    await assert.rejects(
      () =>
        h.broker.submit(
          { requestId: randomUUID(), code: '005930', side: 'buy', qty: 1, price: 70_100 },
          () => {},
          undefined,
          undefined,
          {
            capability: AUTOPILOT_SUBMIT_CAPABILITY,
            account: accountFp,
            day: TEST_DAY_ISO,
            signalKey: computeAutopilotSignalKey({
              account: accountFp,
              day: TEST_DAY_ISO,
              code: '005930',
              intent: 'entry',
              signalBucket: 'preopen-blocked',
            }),
            intent: 'entry',
            assetKind: 'stock',
            policy,
            expectedPolicyRevision: revision,
          },
        ),
      (err: unknown) => err instanceof KisNotSent && /정규장 개장 시간창 밖/.test(err.message),
    );

    // 2) 장마감 동시호가(15:20:00 KST 및 15:25:00 KST, closingAuctionStartMs <= decisionNowMs < closeMs): PRE_OPEN_OR_AUCTION 기록
    setClock('2026-12-04T06:20:00.000Z'); // 2026-12-04 15:20:00 KST
    h.state.orderbookByCode['069500'] = makeOrderbook({
      code: '069500',
      ask1: 40_005,
      bid1: 40_000,
      tick: 5,
      observedAt: '2026-12-04T06:20:00.000Z',
    });
    await h.kis.orderbook('069500', true);
    const closingAuctionProtective = await h.broker.submit(
      {
        requestId: randomUUID(),
        code: '069500',
        side: 'sell',
        qty: 1,
        price: 0,
        orderType: 'market',
      },
      () => {},
      undefined,
      undefined,
      {
        capability: AUTOPILOT_SUBMIT_CAPABILITY,
        account: accountFp,
        day: TEST_DAY_ISO,
        signalKey: computeAutopilotSignalKey({
          account: accountFp,
          day: TEST_DAY_ISO,
          code: '069500',
          intent: 'protective_exit',
          signalBucket: 'closing-auction-prot',
        }),
        intent: 'protective_exit',
        assetKind: 'etf',
        policy,
        expectedPolicyRevision: revision,
        managedSellCap: 6,
        bestBid1: 40_000,
        bestMidPrice: 40_002.5,
      },
    );
    assert.equal(closingAuctionProtective.decisionQuoteUnavailableReason, 'PRE_OPEN_OR_AUCTION');
    assert.equal(closingAuctionProtective.decisionQuotePrice, undefined);
    assert.equal(closingAuctionProtective.decisionMidPrice, undefined);
    h.state.rows.push({
      odno: closingAuctionProtective.brokerId!,
      ord_gno_brno: '01234',
      ord_dt: TEST_DAY_YMD,
      pdno: '069500',
      prdt_name: 'KODEX 200',
      sll_buy_dvsn_cd: '01',
      ord_qty: '1',
      ord_unpr: '0',
      ord_dvsn_cd: '01',
      tot_ccld_qty: '1',
      tot_ccld_amt: '40000',
      rmn_qty: '0',
      cncl_yn: 'N',
    });
    await h.broker.refresh();

    // 3) 실시간 정지·VI(isRealtimeHalted() === true 및 quote.stopped === true)
    setClock('2026-12-04T02:00:00.000Z'); // 2026-12-04 11:00:00 KST
    h.state.orderbookByCode['005930'] = makeOrderbook({
      code: '005930',
      ask1: 70_100,
      bid1: 70_000,
      tick: 100,
      observedAt: '2026-12-04T02:00:00.000Z',
    });
    // 3-a) 자율 매수 중 isRealtimeHalted === true -> 즉시 차단
    await assert.rejects(
      () =>
        h.broker.submit(
          { requestId: randomUUID(), code: '005930', side: 'buy', qty: 1, price: 70_100 },
          () => {},
          undefined,
          undefined,
          {
            capability: AUTOPILOT_SUBMIT_CAPABILITY,
            account: accountFp,
            day: TEST_DAY_ISO,
            signalKey: computeAutopilotSignalKey({
              account: accountFp,
              day: TEST_DAY_ISO,
              code: '005930',
              intent: 'entry',
              signalBucket: 'vi-buy-blocked',
            }),
            intent: 'entry',
            assetKind: 'stock',
            policy,
            expectedPolicyRevision: revision,
            isRealtimeHalted: () => true,
          },
        ),
      (err: unknown) => err instanceof KisNotSent && /변동성완화장치\(VI\)/.test(err.message),
    );

    // 3-b) 자율 보호매도 중 isRealtimeHalted === true -> 긴급 청산은 허용하되 PRE_OPEN_OR_AUCTION 기록
    h.state.orderbookByCode['069500'] = makeOrderbook({
      code: '069500',
      ask1: 40_005,
      bid1: 40_000,
      tick: 5,
      observedAt: '2026-12-04T02:00:00.000Z',
    });
    await h.kis.orderbook('069500', true);
    const viProtective = await h.broker.submit(
      {
        requestId: randomUUID(),
        code: '069500',
        side: 'sell',
        qty: 1,
        price: 0,
        orderType: 'market',
      },
      () => {},
      undefined,
      undefined,
      {
        capability: AUTOPILOT_SUBMIT_CAPABILITY,
        account: accountFp,
        day: TEST_DAY_ISO,
        signalKey: computeAutopilotSignalKey({
          account: accountFp,
          day: TEST_DAY_ISO,
          code: '069500',
          intent: 'protective_exit',
          signalBucket: 'vi-prot-auction',
        }),
        intent: 'protective_exit',
        assetKind: 'etf',
        policy,
        expectedPolicyRevision: revision,
        managedSellCap: 6,
        isRealtimeHalted: () => true,
        bestBid1: 40_000,
        bestMidPrice: 40_002.5,
      },
    );
    assert.equal(viProtective.decisionQuoteUnavailableReason, 'PRE_OPEN_OR_AUCTION');
    assert.equal(viProtective.decisionQuotePrice, undefined);
    assert.equal(viProtective.decisionMidPrice, undefined);
    h.state.rows.push({
      odno: viProtective.brokerId!,
      ord_gno_brno: '01234',
      ord_dt: TEST_DAY_YMD,
      pdno: '069500',
      prdt_name: 'KODEX 200',
      sll_buy_dvsn_cd: '01',
      ord_qty: '1',
      ord_unpr: '0',
      ord_dvsn_cd: '01',
      tot_ccld_qty: '1',
      tot_ccld_amt: '40000',
      rmn_qty: '0',
      cncl_yn: 'N',
    });
    await h.broker.refresh();

    // 3-c) quote.stopped === true -> 자율(KisNotSent) 및 수동(PaperLocalRejectedError) 주문 즉시 차단
    setClock('2026-12-04T02:01:00.000Z');
    h.state.priceByCode['005930'] = {
      price: '70100',
      lower: '49000',
      upper: '91000',
      tick: '100',
      stopped: true,
    };
    await assert.rejects(
      () =>
        h.broker.submit(
          { requestId: randomUUID(), code: '005930', side: 'buy', qty: 1, price: 70_100 },
          () => {},
          undefined,
          undefined,
          {
            capability: AUTOPILOT_SUBMIT_CAPABILITY,
            account: accountFp,
            day: TEST_DAY_ISO,
            signalKey: computeAutopilotSignalKey({
              account: accountFp,
              day: TEST_DAY_ISO,
              code: '005930',
              intent: 'entry',
              signalBucket: 'stopped-buy-blocked',
            }),
            intent: 'entry',
            assetKind: 'stock',
            policy,
            expectedPolicyRevision: revision,
          },
        ),
      (err: unknown) => err instanceof KisNotSent && /거래정지/.test(err.message),
    );
    await assert.rejects(
      () =>
        h.broker.submit({
          requestId: randomUUID(),
          code: '005930',
          side: 'buy',
          qty: 1,
          price: 70_100,
        }),
      (err: unknown) => err instanceof PaperLocalRejectedError && /거래정지/.test(err.message),
    );
    h.state.priceByCode['005930']!.stopped = false;

    // 4) 단일가 교차·잠김 호가창(bids[0].price >= asks[0].price): 매수 차단 + 보호매도 PRE_OPEN_OR_AUCTION 기록
    setClock('2026-12-04T02:05:00.000Z');
    h.state.orderbookByCode['005930'] = makeOrderbook({
      code: '005930',
      ask1: 70_000,
      bid1: 70_100, // 교차 호가
      tick: 100,
      observedAt: '2026-12-04T02:05:00.000Z',
    });
    await assert.rejects(
      () =>
        h.broker.submit(
          { requestId: randomUUID(), code: '005930', side: 'buy', qty: 1, price: 70_100 },
          () => {},
          undefined,
          undefined,
          {
            capability: AUTOPILOT_SUBMIT_CAPABILITY,
            account: accountFp,
            day: TEST_DAY_ISO,
            signalKey: computeAutopilotSignalKey({
              account: accountFp,
              day: TEST_DAY_ISO,
              code: '005930',
              intent: 'entry',
              signalBucket: 'crossed-buy-blocked',
            }),
            intent: 'entry',
            assetKind: 'stock',
            policy,
            expectedPolicyRevision: revision,
          },
        ),
      (err: unknown) => err instanceof KisNotSent && /교차/.test(err.message),
    );

    // 잠김 호가(bid1 === ask1 === 40_000) 및 교차 호가(bid1 = 40_010 > ask1 = 40_000)에서 보호매도 PRE_OPEN_OR_AUCTION 기록
    for (const [idx, [ask1, bid1]] of (
      [
        [40_000, 40_000],
        [40_000, 40_010],
      ] as const
    ).entries()) {
      const obsIso = `2026-12-04T02:0${6 + idx}:00.000Z`;
      setClock(obsIso);
      h.state.orderbookByCode['069500'] = makeOrderbook({
        code: '069500',
        ask1,
        bid1,
        tick: 5,
        observedAt: obsIso,
      });
      await h.kis.orderbook('069500', true);
      const lockedOrCrossedProt = await h.broker.submit(
        {
          requestId: randomUUID(),
          code: '069500',
          side: 'sell',
          qty: 1,
          price: 0,
          orderType: 'market',
        },
        () => {},
        undefined,
        undefined,
        {
          capability: AUTOPILOT_SUBMIT_CAPABILITY,
          account: accountFp,
          day: TEST_DAY_ISO,
          signalKey: computeAutopilotSignalKey({
            account: accountFp,
            day: TEST_DAY_ISO,
            code: '069500',
            intent: 'protective_exit',
            signalBucket: `crossed-prot-${idx}`,
          }),
          intent: 'protective_exit',
          assetKind: 'etf',
          policy,
          expectedPolicyRevision: revision,
          managedSellCap: 6,
          bestBid1: bid1,
          bestMidPrice: (ask1 + bid1) / 2,
        },
      );
      assert.equal(lockedOrCrossedProt.decisionQuoteUnavailableReason, 'PRE_OPEN_OR_AUCTION');
      assert.equal(lockedOrCrossedProt.decisionQuotePrice, undefined);
      assert.equal(lockedOrCrossedProt.decisionMidPrice, undefined);
      h.state.rows.push({
        odno: lockedOrCrossedProt.brokerId!,
        ord_gno_brno: '01234',
        ord_dt: TEST_DAY_YMD,
        pdno: '069500',
        prdt_name: 'KODEX 200',
        sll_buy_dvsn_cd: '01',
        ord_qty: '1',
        ord_unpr: '0',
        ord_dvsn_cd: '01',
        tot_ccld_qty: '1',
        tot_ccld_amt: '40000',
        rmn_qty: '0',
        cncl_yn: 'N',
      });
      await h.broker.refresh();
    }
  } finally {
    h.store.close();
  }
});
