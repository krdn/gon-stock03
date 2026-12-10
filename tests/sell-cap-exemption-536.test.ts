import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { test, type TestContext } from 'node:test';
import { isKrxTradingDay } from '../shared/krx-calendar.ts';
import type { StoredBar } from '../shared/market-data.ts';
import type { KisOrderbook, KisQuote, Risk } from '../shared/model.ts';
import { DEFAULT_PAPER_AUTOPILOT_POLICY } from '../shared/paper-autopilot.ts';
import {
  computeAutopilotSignalKey,
  planAutopilotBuyOrder,
  planAutopilotSellOrder,
} from '../server/autopilot/execution-planner.ts';
import { PaperAutopilot } from '../server/autopilot/service.ts';
import { KisClient, KisNotSent } from '../server/kis.ts';
import { MarketData } from '../server/market-data.ts';
import { MarketDataSync } from '../server/market-sync.ts';
import {
  AUTOPILOT_SUBMIT_CAPABILITY,
  PaperBroker,
  PaperLocalRejectedError,
  type AutopilotSubmitContext,
} from '../server/paper.ts';
import {
  Realtime,
  assertPaperKisWsEndpoint,
  type SocketFactory,
} from '../server/realtime.ts';
import { Store } from '../server/store.ts';

const EXPECTED_EXEMPTION_NOTE = '1주 보유 청산 예외 적용 (단가 > 1회 주문 한도)';

const TEST_DAY_ISO = '2026-12-10';
const TEST_DAY_COMPACT = '20261210';
const TEST_NOW_MS = Date.parse('2026-12-10T10:15:00+09:00');

const mockedDateTimers = new WeakSet<TestContext['mock']['timers']>();

function syncClock(t: TestContext, nowMs: number) {
  if (!mockedDateTimers.has(t.mock.timers)) {
    t.mock.timers.enable({ apis: ['Date'], now: nowMs });
    mockedDateTimers.add(t.mock.timers);
  } else {
    t.mock.timers.setTime(nowMs);
  }
}

function makeHighPriceQuote(nowMs: number, overrides?: Partial<KisQuote>): KisQuote {
  return {
    code: '000660',
    price: 1_272_000,
    change: -48_000,
    upper: 1_653_000,
    lower: 891_000,
    tickSize: 1_000,
    stopped: false,
    liquidation: false,
    receivedAt: new Date(nowMs).toISOString(),
    ...overrides,
  };
}

function makeHighPriceOrderbook(nowMs: number, overrides?: Partial<KisOrderbook>): KisOrderbook {
  return {
    code: '000660',
    asprTime: '101500',
    observedAt: new Date(nowMs).toISOString(),
    asks: [
      { level: 1, price: 1_273_000, qty: 15 },
      { level: 2, price: 1_274_000, qty: 20 },
    ],
    bids: [
      { level: 1, price: 1_272_000, qty: 15 },
      { level: 2, price: 1_271_000, qty: 20 },
    ],
    totalAskQty: 35,
    totalBidQty: 35,
    ...overrides,
  };
}

class FakeWsSocket extends EventEmitter {
  sent: string[] = [];
  closed = false;
  send(raw: string) {
    this.sent.push(raw);
  }
  pong() {}
  terminate() {
    this.closed = true;
    this.emit('close');
  }
}

function buildDailyBars(code: string, endDayCompact: string, count = 75): StoredBar[] {
  const bars: StoredBar[] = [];
  const endDate = new Date(
    `${endDayCompact.slice(0, 4)}-${endDayCompact.slice(4, 6)}-${endDayCompact.slice(6)}T00:00:00Z`,
  );
  const cursor = new Date(endDate);
  const dates: string[] = [];
  for (let guard = 0; guard < count * 4 + 60 && dates.length < count; guard++) {
    cursor.setUTCDate(cursor.getUTCDate() - 1);
    const iso = cursor.toISOString().slice(0, 10);
    if (isKrxTradingDay(iso)) {
      dates.push(iso.replaceAll('-', ''));
    }
  }
  dates.reverse();
  for (let i = 0; i < dates.length; i++) {
    const close = 1_320_000;
    bars.push({
      code,
      date: dates[i],
      open: close - 2_000,
      high: close + 3_000,
      low: close - 3_000,
      close,
      volume: 900_000,
      adjustment: 'raw',
      source: 'kis-rest',
      collectedAt: '2026-12-09T10:00:00.000Z',
    });
  }
  return bars;
}

function createHighPriceBrokerHarness(t: TestContext, initialNow = TEST_NOW_MS) {
  let nowMs = initialNow;
  syncClock(t, nowMs);
  const store = new Store(':memory:');
  const submittedOrders: Array<{ tr: string | null; body: Record<string, string> }> = [];
  const sockets: FakeWsSocket[] = [];

  const mockState = {
    cash: 10_000_000,
    totalEquity: 12_544_000,
    positions: [
      {
        pdno: '000660',
        prdt_name: 'SK하이닉스',
        hldg_qty: '1',
        ord_psbl_qty: '1',
        pchs_avg_pric: '1320000',
        prpr: '1272000',
      },
    ] as Array<{
      pdno: string;
      prdt_name: string;
      hldg_qty: string;
      ord_psbl_qty: string;
      pchs_avg_pric: string;
      prpr: string;
    }>,
    brokerOrders: [] as Array<Record<string, string>>,
    quote: {
      price: 1_272_000,
      upper: 1_653_000,
      lower: 891_000,
      tickSize: 1_000,
      stopped: false,
      liquidation: false,
    },
    orderbook: {
      asks: [
        { price: 1_273_000, qty: 20 },
        { price: 1_274_000, qty: 20 },
      ],
      bids: [
        { price: 1_272_000, qty: 20 },
        { price: 1_271_000, qty: 20 },
      ],
    },
    buyingPowerQty: 5,
    buyingPowerCash: 10_000_000,
  };

  const transport: typeof fetch = async (input, init) => {
    const parsedUrl = new URL(String(input));
    const pathname = parsedUrl.pathname;
    const headers = new Headers(init?.headers);
    const tr = headers.get('tr_id');

    if (pathname === '/oauth2/tokenP') {
      return Response.json({ access_token: 'MOCK_TOKEN_536', expires_in: 86_400 });
    }
    if (pathname === '/oauth2/Approval') {
      return Response.json({ approval_key: 'MOCK_APPROVAL_536' });
    }
    if (pathname.endsWith('/inquire-balance')) {
      return Response.json({
        rt_cd: '0',
        output1: mockState.positions,
        output2: [
          {
            dnca_tot_amt: String(mockState.cash),
            tot_evlu_amt: String(mockState.totalEquity),
          },
        ],
      });
    }
    if (pathname.endsWith('/inquire-daily-ccld')) {
      return Response.json({ rt_cd: '0', output1: mockState.brokerOrders });
    }
    if (pathname.endsWith('/inquire-price')) {
      const code = parsedUrl.searchParams.get('FID_INPUT_ISCD') ?? '000660';
      return Response.json({
        rt_cd: '0',
        output: {
          stck_prpr: String(mockState.quote.price),
          prdy_ctrt: '-3.64',
          stck_mxpr: String(mockState.quote.upper),
          stck_llam: String(mockState.quote.lower),
          aspr_unit: String(mockState.quote.tickSize),
          temp_stop_yn: mockState.quote.stopped ? 'Y' : 'N',
          acml_vol: '500000',
          bstp_kor_isnm: '반도체',
          sltr_yn: mockState.quote.liquidation ? 'Y' : 'N',
          stck_shrn_iscd: code,
        },
      });
    }
    if (pathname.endsWith('/inquire-asking-price-exp-ccn')) {
      const output1: Record<string, string> = { aspr_acpt_hour: '101500' };
      for (let i = 1; i <= 10; i++) {
        const ask = mockState.orderbook.asks[i - 1];
        const bid = mockState.orderbook.bids[i - 1];
        output1[`askp${i}`] = String(ask?.price ?? 0);
        output1[`askp_rsqn${i}`] = String(ask?.qty ?? 0);
        output1[`bidp${i}`] = String(bid?.price ?? 0);
        output1[`bidp_rsqn${i}`] = String(bid?.qty ?? 0);
      }
      return Response.json({ rt_cd: '0', output1 });
    }
    if (pathname.endsWith('/inquire-psbl-order')) {
      return Response.json({
        rt_cd: '0',
        output: {
          nrcvb_buy_qty: String(mockState.buyingPowerQty),
          nrcvb_buy_amt: String(mockState.buyingPowerCash),
          ord_psbl_cash: String(mockState.buyingPowerCash),
        },
      });
    }
    if (pathname.endsWith('/order-cash')) {
      const rawBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, string>;
      submittedOrders.push({ tr, body: rawBody });
      const odno = `0053600${submittedOrders.length}`.slice(-8);
      mockState.brokerOrders.push({
        odno,
        ord_dt: TEST_DAY_COMPACT,
        pdno: rawBody.PDNO,
        prdt_name: 'SK하이닉스',
        sll_buy_dvsn_cd: tr === 'VTTC0012U' ? '02' : '01',
        ord_qty: rawBody.ORD_QTY,
        ord_unpr: rawBody.ORD_UNPR,
        ord_dvsn_cd: rawBody.ORD_DVSN,
        tot_ccld_qty: '0',
        rmn_qty: rawBody.ORD_QTY,
        cncl_yn: 'N',
        ord_gno_brno: '01234',
      });
      return Response.json({
        rt_cd: '0',
        output: { ODNO: odno, KRX_FWDG_ORD_ORGNO: '01234' },
      });
    }
    throw new Error(`Unexpected mock KIS endpoint: ${pathname}`);
  };

  const kis = new KisClient(
    {
      key: 'TEST_KEY_536',
      secret: 'TEST_SECRET_536',
      account: '87654321',
      product: '01',
    },
    transport,
    0,
    undefined,
    () => nowMs,
  );

  const paper = new PaperBroker(store, kis);
  const account = kis.accountFingerprint();

  const rtConfig = {
    approvalKey: '',
    htsId: '',
    session: {
      date: TEST_DAY_ISO,
      open: '09:00',
      close: '15:30',
      verified: true as const,
    },
  };
  const preOpenIso = `${TEST_DAY_ISO}T08:30:00.000+09:00`;
  store.saveMorning(account, {
    id: `morning-seed-${randomUUID().slice(0, 8)}`,
    day: TEST_DAY_ISO,
    createdAt: preOpenIso,
    cutoff: preOpenIso,
    cash: 10_000_000,
    equity: 12_544_000,
    holdings: [],
    conclusion: '개장 전 기준자산 시드',
    exposureComplete: true,
    universe: 1,
    evaluated: 1,
    watch: [],
    candidates: [],
    retainedCash: 10_000_000,
    dailyLoss: 300_000,
    indicators: [],
    news: [],
    gaps: [],
    approvalBlocked: false,
    approvalBlockReasons: [],
    approvedAt: null,
  });

  const seedManagedHolding = (qty: number) => {
    const nowIso = new Date(nowMs).toISOString();
    if (qty <= 0) {
      mockState.positions = [];
      store.setPositionOwnerQty(account, '000660', 'autopilot', 0, nowIso);
      store.setPositionOwnerQty(account, '000660', 'manual', 0, nowIso);
      return;
    }
    mockState.positions = [
      {
        pdno: '000660',
        prdt_name: 'SK하이닉스',
        hldg_qty: String(qty),
        ord_psbl_qty: String(qty),
        pchs_avg_pric: '1320000',
        prpr: '1272000',
      },
    ];
    store.saveAutopilotPosition(account, {
      code: '000660',
      name: 'SK하이닉스',
      kind: 'stock',
      qty,
      sellableQty: qty,
      averagePrice: 1_320_000,
      currentPrice: 1_272_000,
      highestPrice: 1_320_000,
      atrValue: 20_000,
      stopLossPrice: 1_273_800,
      chandelierStopPrice: null,
      effectiveStopPrice: 1_273_800,
      takeProfitPrice: 1_425_600,
      distanceToStopPct: -0.14,
      entryDay: TEST_DAY_ISO,
      carriedOver: false,
      managedByAutopilot: true,
      managedQty: qty,
      updatedAt: nowIso,
    });
  };
  const connect = ((url: string) => {
    assertPaperKisWsEndpoint(url);
    const sock = new FakeWsSocket();
    sockets.push(sock);
    return sock;
  }) as unknown as SocketFactory;

  return {
    store,
    kis,
    paper,
    account,
    mockState,
    submittedOrders,
    rtConfig,
    connect,
    seedManagedHolding,
    now: () => nowMs,
    advanceMs: (deltaMs: number) => {
      nowMs += deltaMs;
      syncClock(t, nowMs);
    },
    cleanup: () => {
      store.close();
    },
  };
}

// ============================================================================
// 1. ExecutionPlanner: 고가주 1주 청산 예외 허용 및 분할·매수·호가 불변식 검증
// ============================================================================

test('planAutopilotSellOrder: protective_exit은 1주 단가 > effectiveMaxOrder일 때 1주 시장가 청산을 허용하고 2주 보유 시 1주만 계획한다', (t) => {
  syncClock(t, TEST_NOW_MS);
  const risk: Risk = {
    maxOrder: 1_000_000,
    maxPosition: 3_000_000,
    dailyLoss: 300_000,
    halted: false,
  };
  const quote = makeHighPriceQuote(TEST_NOW_MS);

  // 1) 1주 보유 시 1주 시장가 청산 허용
  const singlePlan = planAutopilotSellOrder({
    code: '000660',
    kind: 'stock',
    intent: 'protective_exit',
    policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
    risk,
    quote,
    nowMs: TEST_NOW_MS,
    sellableQty: 1,
  });
  assert.equal(singlePlan.ok, true);
  if (singlePlan.ok) {
    assert.equal(singlePlan.order.side, 'sell');
    assert.equal(singlePlan.order.qty, 1);
    assert.equal('orderType' in singlePlan.order ? singlePlan.order.orderType : undefined, 'market');
    assert.equal(singlePlan.order.price, 0);
    assert.equal(singlePlan.tranche, false);
    assert.equal(singlePlan.remainingAfterOrder, 0);
    assert.equal(singlePlan.singleShareLiquidationOverride, true);
    assert.match(singlePlan.reason, new RegExp(EXPECTED_EXEMPTION_NOTE.replace(/[()]/g, '\\$&')));
  }

  // 2) 2주 보유 시에도 한 번에 1주만 계획(순차 분할 청산)
  const twoSharePlan = planAutopilotSellOrder({
    code: '000660',
    kind: 'stock',
    intent: 'protective_exit',
    policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
    risk,
    quote,
    nowMs: TEST_NOW_MS,
    sellableQty: 2,
  });
  assert.equal(twoSharePlan.ok, true);
  if (twoSharePlan.ok) {
    assert.equal(twoSharePlan.order.qty, 1);
    assert.equal('orderType' in twoSharePlan.order ? twoSharePlan.order.orderType : undefined, 'market');
    assert.equal(twoSharePlan.order.price, 0);
    assert.equal(twoSharePlan.tranche, true);
    assert.equal(twoSharePlan.remainingAfterOrder, 1);
    assert.equal(twoSharePlan.singleShareLiquidationOverride, true);
    assert.match(twoSharePlan.reason, new RegExp(EXPECTED_EXEMPTION_NOTE.replace(/[()]/g, '\\$&')));
  }
});

test('planAutopilotSellOrder: rule_exit / take_profit_exit은 bid1.price > effectiveMaxOrder일 때 qty === 1 지정가 청산만 허용한다', (t) => {
  syncClock(t, TEST_NOW_MS);
  const risk: Risk = {
    maxOrder: 1_000_000,
    maxPosition: 3_000_000,
    dailyLoss: 300_000,
    halted: false,
  };
  const quote = makeHighPriceQuote(TEST_NOW_MS);
  const orderbook = makeHighPriceOrderbook(TEST_NOW_MS);

  for (const intent of ['rule_exit', 'take_profit_exit'] as const) {
    const oneShare = planAutopilotSellOrder({
      code: '000660',
      kind: 'stock',
      intent,
      policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
      risk,
      quote,
      orderbook,
      nowMs: TEST_NOW_MS,
      sellableQty: 1,
    });
    assert.equal(oneShare.ok, true);
    if (oneShare.ok) {
      assert.equal(oneShare.order.side, 'sell');
      assert.equal(oneShare.order.qty, 1);
      assert.equal(oneShare.order.price, 1_272_000);
      assert.equal('orderType' in oneShare.order ? oneShare.order.orderType : undefined, undefined);
      assert.equal(oneShare.tranche, false);
      assert.equal(oneShare.remainingAfterOrder, 0);
      assert.equal(oneShare.singleShareLiquidationOverride, true);
      assert.ok(oneShare.reason.includes(EXPECTED_EXEMPTION_NOTE));
    }

    // 2주 보유 시에도 한 번에 정확히 1주만 발주
    const twoShares = planAutopilotSellOrder({
      code: '000660',
      kind: 'stock',
      intent,
      policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
      risk,
      quote,
      orderbook,
      nowMs: TEST_NOW_MS,
      sellableQty: 2,
    });
    assert.equal(twoShares.ok, true);
    if (twoShares.ok) {
      assert.equal(twoShares.order.qty, 1);
      assert.equal(twoShares.order.price, 1_272_000);
      assert.equal(twoShares.tranche, true);
      assert.equal(twoShares.remainingAfterOrder, 1);
      assert.equal(twoShares.singleShareLiquidationOverride, true);
      assert.ok(twoShares.reason.includes(EXPECTED_EXEMPTION_NOTE));
    }
  }

  // 호가 스프레드 초과 시에는 고가주 1주 청산이라도 기존 호가 안전 가드 그대로 차단
  const wideSpreadBook = makeHighPriceOrderbook(TEST_NOW_MS, {
    asks: [{ level: 1, price: 1_290_000, qty: 10 }],
    bids: [{ level: 1, price: 1_272_000, qty: 10 }],
  });
  const blockedBySpread = planAutopilotSellOrder({
    code: '000660',
    kind: 'stock',
    intent: 'take_profit_exit',
    policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
    risk,
    quote,
    orderbook: wideSpreadBook,
    nowMs: TEST_NOW_MS,
    sellableQty: 1,
  });
  assert.equal(blockedBySpread.ok, false);
  if (!blockedBySpread.ok) {
    assert.equal(blockedBySpread.reasonCode, 'SPREAD_TOO_WIDE');
  }
});

test('planAutopilotBuyOrder & 일반 분할 매도 불변식: 매수 1주 한도 초과 차단 및 한도 이내 다수량 분할 규칙은 100% 유지된다', async (t) => {
  syncClock(t, TEST_NOW_MS);
  const risk: Risk = {
    maxOrder: 1_000_000,
    maxPosition: 5_000_000,
    dailyLoss: 300_000,
    halted: false,
  };
  const quote = makeHighPriceQuote(TEST_NOW_MS);
  const orderbook = makeHighPriceOrderbook(TEST_NOW_MS);

  // 1) 매수(side === 'buy')는 1주라도 단가 > effectiveMaxOrder이면 100% 차단
  const buyLimit = await planAutopilotBuyOrder({
    code: '000660',
    kind: 'stock',
    policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
    risk,
    quote,
    orderbook,
    nowMs: TEST_NOW_MS,
    baselineEquity: 10_000_000,
    balanceCash: 10_000_000,
    heldQty: 0,
    activePositionCodes: new Set(),
    brokerOrders: [],
    candidateBudget: 2_500_000,
    exposureRoom: 5_000_000,
    fetchBuyingPower: async () => ({ qty: 5, cash: 10_000_000 }),
  });
  assert.equal(buyLimit.ok, false);
  if (!buyLimit.ok) {
    assert.equal(buyLimit.reasonCode, 'INSUFFICIENT_BUDGET_FOR_1_SHARE');
  }

  // 2) 단가(400,000원) <= effectiveMaxOrder(1,000,000원)일 때 3주 보유 매도는 기존처럼 2주 분할(예외 미발동)
  const midQuote: KisQuote = {
    code: '000660',
    price: 400_000,
    change: 0,
    upper: 520_000,
    lower: 280_000,
    tickSize: 500,
    stopped: false,
    liquidation: false,
    receivedAt: new Date(TEST_NOW_MS).toISOString(),
  };
  const midBook: KisOrderbook = {
    code: '000660',
    asprTime: '101500',
    observedAt: new Date(TEST_NOW_MS).toISOString(),
    asks: [{ level: 1, price: 400_500, qty: 20 }],
    bids: [{ level: 1, price: 400_000, qty: 20 }],
    totalAskQty: 20,
    totalBidQty: 20,
  };
  const normalTranche = planAutopilotSellOrder({
    code: '000660',
    kind: 'stock',
    intent: 'rule_exit',
    policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
    risk,
    quote: midQuote,
    orderbook: midBook,
    nowMs: TEST_NOW_MS,
    sellableQty: 3,
  });
  assert.equal(normalTranche.ok, true);
  if (normalTranche.ok) {
    assert.equal(normalTranche.order.qty, 2);
    assert.equal(normalTranche.singleShareLiquidationOverride, undefined);
    assert.equal(normalTranche.reason.includes(EXPECTED_EXEMPTION_NOTE), false);
  }
});

// ============================================================================
// 2. PaperBroker.submit: 1주 보유 청산만 허용하고 매수·2주 이상·halted·미보유·수동은 전부 거부
// ============================================================================

test('PaperBroker.submit: Autopilot 1주 보유 청산(시장가 protective_exit · 지정가 rule_exit/take_profit_exit)만 한도 초과를 허용한다', async (t) => {
  const h = createHighPriceBrokerHarness(t);
  try {
    h.store.update((s) => {
      s.risk.maxOrder = 1_000_000;
      s.risk.maxPosition = 3_000_000;
    });
    h.seedManagedHolding(3);
    const cfg = h.store.autopilotConfig();

    const makeCtx = (
      intent: AutopilotSubmitContext['intent'],
      bucket: string,
      managedSellCap: number,
      extra?: Partial<AutopilotSubmitContext>,
    ): AutopilotSubmitContext => ({
      capability: AUTOPILOT_SUBMIT_CAPABILITY,
      account: h.account,
      day: TEST_DAY_ISO,
      signalKey: computeAutopilotSignalKey({
        account: h.account,
        day: TEST_DAY_ISO,
        code: '000660',
        intent,
        signalBucket: bucket,
      }),
      intent,
      assetKind: 'stock',
      policy: cfg.policy,
      expectedPolicyRevision: cfg.revision,
      managedSellCap,
      baselineSellFills:
        h.store.autopilotPositionTracking(h.account, '000660')?.sellFills ??
        h.store.computeSymbolOrderFillSnapshot(h.account, '000660').sellFills,
      exchangeNotice: {
        date: TEST_DAY_ISO,
        open: '09:00',
        close: '15:30',
        source: 'krx-calendar',
      },
      ...extra,
    });

    // 1) protective_exit 시장가 1주 보유 청산 허용 (quote.upper 1,653,000 > 1,000,000)
    const protectiveOrder = await h.paper.submit(
      {
        requestId: randomUUID(),
        code: '000660',
        side: 'sell',
        qty: 1,
        price: 0,
        orderType: 'market',
      },
      () => {},
      undefined,
      undefined,
      makeCtx('protective_exit', 'prot-1', 3, { singleShareLiquidationOverride: true }),
    );
    assert.equal(protectiveOrder.status, 'accepted');
    assert.equal(protectiveOrder.qty, 1);
    assert.ok(protectiveOrder.message.includes(EXPECTED_EXEMPTION_NOTE));
    assert.equal(h.submittedOrders.length, 1);
    assert.equal(h.submittedOrders[0].tr, 'VTTC0011U');
    assert.equal(h.submittedOrders[0].body.ORD_QTY, '1');

    // 1차 체결 반영(잔여 2주) 후 take_profit_exit 지정가 1주 청산 검증
    h.mockState.brokerOrders[0].tot_ccld_qty = '1';
    h.mockState.brokerOrders[0].rmn_qty = '0';
    h.mockState.positions[0].hldg_qty = '2';
    h.mockState.positions[0].ord_psbl_qty = '2';
    await h.paper.refresh(true);

    const tpLimitSellOrder = await h.paper.submit(
      {
        requestId: randomUUID(),
        code: '000660',
        side: 'sell',
        qty: 1,
        price: 1_272_000,
      },
      () => {},
      undefined,
      undefined,
      makeCtx('take_profit_exit', 'tp-1', 2, { singleShareLiquidationOverride: true }),
    );
    assert.equal(tpLimitSellOrder.status, 'accepted');
    assert.equal(tpLimitSellOrder.qty, 1);
    assert.equal(tpLimitSellOrder.price, 1_272_000);
    assert.ok(tpLimitSellOrder.message.includes(EXPECTED_EXEMPTION_NOTE));
    assert.equal(h.submittedOrders.length, 2);

    // 2차 체결 반영(잔여 1주) 후 rule_exit 지정가 마지막 1주 청산 검증
    h.mockState.brokerOrders[1].tot_ccld_qty = '1';
    h.mockState.brokerOrders[1].rmn_qty = '0';
    h.mockState.positions[0].hldg_qty = '1';
    h.mockState.positions[0].ord_psbl_qty = '1';
    await h.paper.refresh(true);

    const ruleLimitSellOrder = await h.paper.submit(
      {
        requestId: randomUUID(),
        code: '000660',
        side: 'sell',
        qty: 1,
        price: 1_272_000,
      },
      () => {},
      undefined,
      undefined,
      makeCtx('rule_exit', 'rule-1', 1, { singleShareLiquidationOverride: true }),
    );
    assert.equal(ruleLimitSellOrder.status, 'accepted');
    assert.equal(ruleLimitSellOrder.qty, 1);
    assert.equal(ruleLimitSellOrder.price, 1_272_000);
    assert.ok(ruleLimitSellOrder.message.includes(EXPECTED_EXEMPTION_NOTE));
    assert.equal(h.submittedOrders.length, 3);
  } finally {
    h.cleanup();
  }
});

test('PaperBroker.submit 불변식: qty >= 2 매도, buy(1주 포함), risk.halted === true, 미보유 1주 매도, 수동 매도는 한도 초과 시 100% 거부된다', async (t) => {
  const h = createHighPriceBrokerHarness(t);
  try {
    h.store.update((s) => {
      s.risk.maxOrder = 1_000_000;
      s.risk.maxPosition = 5_000_000;
    });
    h.seedManagedHolding(2);
    const cfg = h.store.autopilotConfig();

    const makeCtx = (
      intent: AutopilotSubmitContext['intent'],
      bucket: string,
      extra?: Partial<AutopilotSubmitContext>,
    ): AutopilotSubmitContext => ({
      capability: AUTOPILOT_SUBMIT_CAPABILITY,
      account: h.account,
      day: TEST_DAY_ISO,
      signalKey: computeAutopilotSignalKey({
        account: h.account,
        day: TEST_DAY_ISO,
        code: '000660',
        intent,
        signalBucket: bucket,
      }),
      intent,
      assetKind: 'stock',
      policy: cfg.policy,
      expectedPolicyRevision: cfg.revision,
      managedSellCap: 2,
      exchangeNotice: {
        date: TEST_DAY_ISO,
        open: '09:00',
        close: '15:30',
        source: 'krx-calendar',
      },
      ...extra,
    });

    // 1) side === 'sell' && qty === 1 이더라도 singleShareLiquidationOverride 미지정(undefined) 또는 false이면 한도 초과 거부(명시적 opt-in 필수)
    await assert.rejects(
      () =>
        h.paper.submit(
          {
            requestId: randomUUID(),
            code: '000660',
            side: 'sell',
            qty: 1,
            price: 1_272_000,
          },
          () => {},
          undefined,
          undefined,
          makeCtx('rule_exit', 'reject-qty1-without-override-limit'),
        ),
      (err: unknown) => err instanceof KisNotSent && /1회 주문 한도를 초과/.test(err.message),
    );
    await assert.rejects(
      () =>
        h.paper.submit(
          {
            requestId: randomUUID(),
            code: '000660',
            side: 'sell',
            qty: 1,
            price: 0,
            orderType: 'market',
          },
          () => {},
          undefined,
          undefined,
          makeCtx('protective_exit', 'reject-qty1-without-override-market'),
        ),
      (err: unknown) =>
        err instanceof KisNotSent && /시장가 상한가가 승인 금액을 초과/.test(err.message),
    );
    await assert.rejects(
      () =>
        h.paper.submit(
          {
            requestId: randomUUID(),
            code: '000660',
            side: 'sell',
            qty: 1,
            price: 1_272_000,
          },
          () => {},
          undefined,
          undefined,
          makeCtx('take_profit_exit', 'reject-qty1-override-false', {
            singleShareLiquidationOverride: false,
          }),
        ),
      (err: unknown) => err instanceof KisNotSent && /1회 주문 한도를 초과/.test(err.message),
    );

    // 1-a) side === 'sell' && qty >= 2 지정가 한도 초과 여전히 거부
    await assert.rejects(
      () =>
        h.paper.submit(
          {
            requestId: randomUUID(),
            code: '000660',
            side: 'sell',
            qty: 2,
            price: 1_272_000,
          },
          () => {},
          undefined,
          undefined,
          makeCtx('rule_exit', 'reject-qty2-limit'),
        ),
      (err: unknown) => err instanceof KisNotSent && /1회 주문 한도를 초과/.test(err.message),
    );

    // 1-b) side === 'sell' && qty >= 2 에 singleShareLiquidationOverride: true 강제 주입 시에도 거부
    await assert.rejects(
      () =>
        h.paper.submit(
          {
            requestId: randomUUID(),
            code: '000660',
            side: 'sell',
            qty: 2,
            price: 0,
            orderType: 'market',
          },
          () => {},
          undefined,
          undefined,
          makeCtx('protective_exit', 'reject-qty2-override', {
            singleShareLiquidationOverride: true,
          }),
        ),
      (err: unknown) => err instanceof KisNotSent,
    );

    // 1-c) 단가(600,000원) <= 한도(1,000,000원)인데 2주(1,200,000원 > 한도) 매도 시에도 여전히 거부
    h.mockState.quote = {
      price: 600_000,
      upper: 780_000,
      lower: 420_000,
      tickSize: 1_000,
      stopped: false,
      liquidation: false,
    };
    h.mockState.orderbook = {
      asks: [{ price: 601_000, qty: 20 }],
      bids: [{ price: 600_000, qty: 20 }],
    };
    await assert.rejects(
      () =>
        h.paper.submit(
          {
            requestId: randomUUID(),
            code: '000660',
            side: 'sell',
            qty: 2,
            price: 600_000,
          },
          () => {},
          undefined,
          undefined,
          makeCtx('rule_exit', 'reject-midprice-qty2'),
        ),
      (err: unknown) => err instanceof KisNotSent && /1회 주문 한도를 초과/.test(err.message),
    );
    h.mockState.quote = {
      price: 1_272_000,
      upper: 1_653_000,
      lower: 891_000,
      tickSize: 1_000,
      stopped: false,
      liquidation: false,
    };
    h.mockState.orderbook = {
      asks: [
        { price: 1_273_000, qty: 20 },
        { price: 1_274_000, qty: 20 },
      ],
      bids: [
        { price: 1_272_000, qty: 20 },
        { price: 1_271_000, qty: 20 },
      ],
    };

    // 2) side === 'buy' (1주라도: 지정가 및 시장가 모두) 한도 초과 여전히 거부
    await assert.rejects(
      () =>
        h.paper.submit(
          {
            requestId: randomUUID(),
            code: '000660',
            side: 'buy',
            qty: 1,
            price: 1_273_000,
          },
          () => {},
          undefined,
          undefined,
          makeCtx('entry', 'reject-buy-1'),
        ),
      (err: unknown) => err instanceof KisNotSent && /1회 주문 한도를 초과/.test(err.message),
    );

    // 2-b) side === 'buy' 에 singleShareLiquidationOverride: true 강제 주입 시에도 거부
    await assert.rejects(
      () =>
        h.paper.submit(
          {
            requestId: randomUUID(),
            code: '000660',
            side: 'buy',
            qty: 1,
            price: 1_273_000,
          },
          () => {},
          undefined,
          undefined,
          makeCtx('entry', 'reject-buy-override', {
            singleShareLiquidationOverride: true,
          }),
        ),
      (err: unknown) => err instanceof KisNotSent,
    );

    // 2-c) 시장가 매수(buyOrderMode === 'market') 1주 한도 초과도 여전히 거부
    await assert.rejects(
      () =>
        h.paper.submit(
          {
            requestId: randomUUID(),
            code: '000660',
            side: 'buy',
            qty: 1,
            price: 0,
            orderType: 'market',
          },
          () => {},
          undefined,
          undefined,
          makeCtx('entry', 'reject-buy-market-1', {
            policy: { ...cfg.policy, buyOrderMode: 'market' },
          }),
        ),
      (err: unknown) =>
        err instanceof KisNotSent &&
        /시장가 상한가가 승인 금액을 초과|정책 리비전|shadow|매수/.test(err.message),
    );

    // 2-d) 고가주 1주 지정가 매도라도 전송 직전 호가 슬리피지 이탈 시 기존 안전 가드 그대로 차단
    h.mockState.orderbook = {
      asks: [{ price: 1_266_000, qty: 20 }],
      bids: [{ price: 1_265_000, qty: 20 }],
    };
    await assert.rejects(
      () =>
        h.paper.submit(
          {
            requestId: randomUUID(),
            code: '000660',
            side: 'sell',
            qty: 1,
            price: 1_272_000,
          },
          () => {},
          undefined,
          undefined,
          makeCtx('take_profit_exit', 'reject-slippage-moved', {
            singleShareLiquidationOverride: true,
          }),
        ),
      (err: unknown) => err instanceof KisNotSent && /허용 슬리피지 밖|호가 깊이가 부족/.test(err.message),
    );
    h.mockState.orderbook = {
      asks: [
        { price: 1_273_000, qty: 20 },
        { price: 1_274_000, qty: 20 },
      ],
      bids: [
        { price: 1_272_000, qty: 20 },
        { price: 1_271_000, qty: 20 },
      ],
    };

    // 3) 수동 매도(autopilot 미지정)는 실보유 1주라도 기존 한도 가드 그대로 거부
    await assert.rejects(
      () =>
        h.paper.submit({
          requestId: randomUUID(),
          code: '000660',
          side: 'sell',
          qty: 1,
          price: 1_272_000,
        }),
      (err: unknown) =>
        (err instanceof PaperLocalRejectedError || err instanceof KisNotSent) &&
        /1회 주문 한도를 초과|실시간 대조|수동/.test(err.message),
    );

    // 4) risk.halted === true 일 때 1주 보호매도 청산도 100% 차단
    h.store.update((s) => {
      s.risk.halted = true;
    });
    await assert.rejects(
      () =>
        h.paper.submit(
          {
            requestId: randomUUID(),
            code: '000660',
            side: 'sell',
            qty: 1,
            price: 0,
            orderType: 'market',
          },
          () => {},
          undefined,
          undefined,
          makeCtx('protective_exit', 'reject-halted', {
            singleShareLiquidationOverride: true,
          }),
        ),
      (err: unknown) => err instanceof KisNotSent && /신규 주문 정지 상태/.test(err.message),
    );
    h.store.update((s) => {
      s.risk.halted = false;
    });

    // 5) 미보유 상태에서 1주 청산 매도 시 여전히 거부
    h.seedManagedHolding(0);
    await assert.rejects(
      () =>
        h.paper.submit(
          {
            requestId: randomUUID(),
            code: '000660',
            side: 'sell',
            qty: 1,
            price: 1_272_000,
          },
          () => {},
          undefined,
          undefined,
          makeCtx('rule_exit', 'reject-unheld-limit', {
            singleShareLiquidationOverride: true,
          }),
        ),
      (err: unknown) => err instanceof KisNotSent,
    );
    await assert.rejects(
      () =>
        h.paper.submit(
          {
            requestId: randomUUID(),
            code: '000660',
            side: 'sell',
            qty: 1,
            price: 0,
            orderType: 'market',
          },
          () => {},
          undefined,
          undefined,
          makeCtx('protective_exit', 'reject-unheld-market', {
            singleShareLiquidationOverride: true,
          }),
        ),
      (err: unknown) => err instanceof KisNotSent,
    );

    // 5-b) KIS 잔고에는 1주가 있으나 수동(manual) 소유여서 autopilot 관리 수량이 0주인 경우에도 1주 청산 거부
    h.mockState.positions = [
      {
        pdno: '000660',
        prdt_name: 'SK하이닉스',
        hldg_qty: '1',
        ord_psbl_qty: '1',
        pchs_avg_pric: '1320000',
        prpr: '1272000',
      },
    ];
    h.store.setPositionOwnerQty(h.account, '000660', 'manual', 1, new Date(h.now()).toISOString());
    h.store.setPositionOwnerQty(h.account, '000660', 'autopilot', 0, new Date(h.now()).toISOString());
    await assert.rejects(
      () =>
        h.paper.submit(
          {
            requestId: randomUUID(),
            code: '000660',
            side: 'sell',
            qty: 1,
            price: 0,
            orderType: 'market',
          },
          () => {},
          undefined,
          undefined,
          makeCtx('protective_exit', 'reject-manual-owned', {
            managedSellCap: 0,
            singleShareLiquidationOverride: true,
          }),
        ),
      (err: unknown) => err instanceof KisNotSent,
    );

    assert.equal(h.submittedOrders.length, 0);
  } finally {
    h.cleanup();
  }
});

// ============================================================================
// 3. PaperAutopilot 통합: 고가주 2주 보유 시 1주씩 순차 보호손절 청산 & shadow 미전송 보존
// ============================================================================

test('PaperAutopilot: 1주 단가 > effectiveMaxOrder인 고가주 2주 보유 시 protective_exit으로 1주씩 순차 청산하고 감사 이벤트를 기록하며 shadow 모드는 미전송을 유지한다', async (t) => {
  const h = createHighPriceBrokerHarness(t);
  const realtime = new Realtime(h.store, h.paper, h.rtConfig, h.connect, h.now);
  const market = new MarketData(h.store, h.kis, fetch, () => false);
  const sync = new MarketDataSync(h.store, h.kis, market, () => false);
  const autopilot = new PaperAutopilot({
    store: h.store,
    kis: h.kis,
    paper: h.paper,
    realtime,
    sync,
    dedicatedRun: false,
    now: h.now,
  });

  try {
    h.store.saveMasters([
      {
        exchange: 'KOSPI',
        source: 'https://new.real.download.dws.co.kr/common/master/kospi_code.mst.zip',
        sha256: 'b'.repeat(64),
        collectedAt: '2026-12-09T08:00:00.000Z',
        rows: [
          {
            code: '069500',
            isin: 'KR7069500007',
            name: 'KODEX 200',
            exchange: 'KOSPI',
            kind: 'etf',
            group: 'EF',
            sector: '지수',
            tradingHalted: false,
            liquidation: false,
          },
          {
            code: '000660',
            isin: 'KR7000660001',
            name: 'SK하이닉스',
            exchange: 'KOSPI',
            kind: 'stock',
            group: 'ST',
            sector: '반도체',
            tradingHalted: false,
            liquidation: false,
          },
        ],
      },
    ]);
    for (const code of ['069500', '000660']) {
      const bars = buildDailyBars(code, TEST_DAY_COMPACT, 75);
      h.store.saveMorningScanSymbol(code, bars.at(-1)!.date, 'cal-536', 'passed', bars);
    }
    const preOpenIso = `${TEST_DAY_ISO}T08:30:00.000+09:00`;
    h.store.saveMorning(h.account, {
      id: 'morning-536',
      day: TEST_DAY_ISO,
      createdAt: preOpenIso,
      cutoff: preOpenIso,
      cash: 10_000_000,
      equity: 12_640_000,
      holdings: [],
      conclusion: '개장 전 시드',
      exposureComplete: true,
      universe: 1,
      evaluated: 1,
      watch: [],
      candidates: [],
      retainedCash: 10_000_000,
      dailyLoss: 300_000,
      indicators: [],
      news: [],
      gaps: [],
      approvalBlocked: false,
      approvalBlockReasons: [],
      approvedAt: null,
    });

    h.store.update((s) => {
      s.risk.maxOrder = 1_000_000;
      s.risk.maxPosition = 5_000_000;
    });
    // 평균단가 1,350,000원 대비 현재가 1,272,000원(-5.78% <= -3.5% stopLossPct) 2주 보유
    h.mockState.positions = [
      {
        pdno: '000660',
        prdt_name: 'SK하이닉스',
        hldg_qty: '2',
        ord_psbl_qty: '2',
        pchs_avg_pric: '1350000',
        prpr: '1272000',
      },
    ];

    // A. shadow 모드에서는 고가주 손절 조건이어도 절대 실제 주문을 전송하지 않음
    const initCfg = h.store.autopilotConfig();
    autopilot.updatePolicy({
      expectedRevision: initCfg.revision,
      policy: { executionMode: 'shadow' },
    });
    await autopilot.arm({ adoptExistingHoldings: ['000660'] });
    await autopilot.runDefensePollOnce();
    await autopilot.flushQueue();
    assert.equal(h.submittedOrders.length, 0);
    const shadowEvents = h.store.autopilotEvents(h.account);
    assert.ok(shadowEvents.some((e) => e.kind === 'shadow_signal' && e.code === '000660'));
    await autopilot.disarm({ reason: 'switch-to-live-paper' });

    // B. live_paper 전환 후 2주 보유 포지션을 1주씩 순차 청산
    const shadowCfg = h.store.autopilotConfig();
    autopilot.updatePolicy({
      expectedRevision: shadowCfg.revision,
      policy: { executionMode: 'live_paper' },
    });
    await autopilot.arm({ adoptExistingHoldings: ['000660'] });

    // 1차 폴링: 2주 중 첫 1주만 시장가 발주
    await autopilot.runDefensePollOnce();
    await autopilot.flushQueue();
    assert.equal(h.submittedOrders.length, 1);
    assert.equal(h.submittedOrders[0].tr, 'VTTC0011U');
    assert.equal(h.submittedOrders[0].body.PDNO, '000660');
    assert.equal(h.submittedOrders[0].body.ORD_DVSN, '01');
    assert.equal(h.submittedOrders[0].body.ORD_QTY, '1');

    const eventsAfterFirst = h.store.autopilotEvents(h.account);
    assert.ok(
      eventsAfterFirst.some(
        (e) =>
          e.kind === 'order_submitted' &&
          e.code === '000660' &&
          e.detail.includes(EXPECTED_EXEMPTION_NOTE),
      ),
    );

    // 1차 미체결 동안 중복 발주 없음
    h.advanceMs(1_000);
    await autopilot.runDefensePollOnce();
    await autopilot.flushQueue();
    assert.equal(h.submittedOrders.length, 1);

    // 1차 1주 체결 완료 반영(잔여 1주 보유) → 2차 폴링에서 나머지 1주 순차 발주
    h.mockState.brokerOrders[0].tot_ccld_qty = '1';
    h.mockState.brokerOrders[0].rmn_qty = '0';
    h.mockState.positions[0].hldg_qty = '1';
    h.mockState.positions[0].ord_psbl_qty = '1';
    h.advanceMs(1_000);

    await autopilot.runDefensePollOnce();
    await autopilot.flushQueue();
    assert.equal(h.submittedOrders.length, 2);
    assert.equal(h.submittedOrders[1].tr, 'VTTC0011U');
    assert.equal(h.submittedOrders[1].body.ORD_QTY, '1');
  } finally {
    autopilot.close();
    h.cleanup();
  }
});
