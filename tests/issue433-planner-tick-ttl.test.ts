import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { test, type TestContext } from 'node:test';
import { isKrxTradingDay } from '../shared/krx-calendar.ts';
import type { StoredBar } from '../shared/market-data.ts';
import type { KisOrderbook, KisQuote, Risk } from '../shared/model.ts';
import { DEFAULT_PAPER_AUTOPILOT_POLICY, krxTickSize } from '../shared/paper-autopilot.ts';
import {
  MAX_BUY_QUOTE_AGE_MS,
  MAX_ORDERBOOK_AGE_MS,
  MAX_SELL_QUOTE_AGE_MS,
  SINGLE_SHARE_LIQUIDATION_CAP_EXEMPTION_NOTE,
  computeAutopilotSignalKey,
  isValidKrxExecutedQuotePrice,
  planAutopilotBuyOrder,
  planAutopilotSellOrder,
  validateOrderbookForExecution,
} from '../server/autopilot/execution-planner.ts';
import { PaperAutopilot } from '../server/autopilot/service.ts';
import { KisClient, KisNotSent } from '../server/kis.ts';
import { MarketData } from '../server/market-data.ts';
import { MarketDataSync } from '../server/market-sync.ts';
import {
  AUTOPILOT_SUBMIT_CAPABILITY,
  PaperBroker,
  type AutopilotSignalCheckContext,
  type AutopilotSubmitContext,
} from '../server/paper.ts';
import {
  Realtime,
  assertPaperKisWsEndpoint,
  type SocketFactory,
} from '../server/realtime.ts';
import { Store } from '../server/store.ts';

const TEST_DAY_ISO = '2026-12-10';
const TEST_DAY_COMPACT = '20261210';
const TEST_NOW_MS = Date.parse('2026-12-10T14:56:00+09:00');
const WS_AES_KEY = '0123456789abcdef0123456789abcdef';
const WS_AES_IV = 'abcdef0123456789';
const TEST_HTS_ID = 'hts433test';

const mockedDateTimers = new WeakSet<TestContext['mock']['timers']>();

function syncClock(t: TestContext, nowMs: number) {
  if (!mockedDateTimers.has(t.mock.timers)) {
    t.mock.timers.enable({ apis: ['Date'], now: nowMs });
    mockedDateTimers.add(t.mock.timers);
  } else {
    t.mock.timers.setTime(nowMs);
  }
}

function makeQuote(nowMs: number, overrides?: Partial<KisQuote>): KisQuote {
  return {
    code: '000660',
    price: 1_270_500,
    change: -3.75,
    upper: 1_653_000,
    lower: 891_000,
    tickSize: 1_000,
    stopped: false,
    liquidation: false,
    receivedAt: new Date(nowMs).toISOString(),
    ...overrides,
  };
}

function makeOrderbook(nowMs: number, overrides?: Partial<KisOrderbook>): KisOrderbook {
  return {
    code: '000660',
    asprTime: '145600',
    observedAt: new Date(nowMs).toISOString(),
    asks: [
      { level: 1, price: 1_271_000, qty: 15 },
      { level: 2, price: 1_272_000, qty: 20 },
    ],
    bids: [
      { level: 1, price: 1_270_000, qty: 15 },
      { level: 2, price: 1_269_000, qty: 20 },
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
  frame(raw: string) {
    this.emit('message', Buffer.from(raw), false);
  }
  acknowledgeAll(codes: readonly string[], htsId: string) {
    for (const code of codes) {
      this.frame(
        JSON.stringify({
          header: { tr_id: 'H0STCNT0', tr_key: code },
          body: { rt_cd: '0' },
        }),
      );
    }
    this.frame(
      JSON.stringify({
        header: { tr_id: 'H0STCNI9', tr_key: htsId },
        body: { rt_cd: '0', output: { key: WS_AES_KEY, iv: WS_AES_IV } },
      }),
    );
  }
}

function buildWsPriceFrame(
  code: string,
  price: number,
  volume: number,
  hms: string,
  yyyymmdd: string,
  stopped: 'Y' | 'N' = 'N',
): string {
  const row = Array(47).fill('0');
  row[0] = code;
  row[1] = hms;
  row[2] = String(price);
  row[13] = String(volume);
  row[33] = yyyymmdd;
  row[35] = stopped;
  return `0|H0STCNT0|001|${row.join('^')}`;
}

function buildDailyBars(code: string, endDayCompact: string, closePrice = 1_200_000, count = 75): StoredBar[] {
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
  const step = krxTickSize(closePrice, 'stock');
  for (let i = 0; i < dates.length; i++) {
    bars.push({
      code,
      date: dates[i]!,
      open: closePrice - step,
      high: closePrice + step * 2,
      low: closePrice - step * 2,
      close: closePrice,
      volume: 850_000,
      adjustment: 'raw',
      source: 'kis-rest',
      collectedAt: '2026-12-09T10:00:00.000Z',
    });
  }
  return bars;
}

function createIssue433Harness(t: TestContext, initialNow = TEST_NOW_MS) {
  let nowMs = initialNow;
  syncClock(t, nowMs);
  const store = new Store(':memory:');
  const submittedOrders: Array<{ tr: string | null; body: Record<string, string> }> = [];
  const restTrace: Array<{ endpoint: string; atMs: number }> = [];
  const sockets: FakeWsSocket[] = [];

  const mockState = {
    cash: 10_000_000,
    totalEquity: 11_270_000,
    orderbookDelayMs: 0,
    quoteCallCount: 0,
    orderbookCallCount: 0,
    positions: [
      {
        pdno: '000660',
        prdt_name: 'SK하이닉스',
        hldg_qty: '1',
        ord_psbl_qty: '1',
        pchs_avg_pric: '1150000',
        prpr: '1270500',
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
      price: 1_270_500,
      upper: 1_653_000,
      lower: 891_000,
      tickSize: 1_000,
      stopped: false,
      liquidation: false as boolean | undefined,
      volume: 520_000,
    },
    orderbook: {
      asks: [
        { price: 1_271_000, qty: 20 },
        { price: 1_272_000, qty: 20 },
      ],
      bids: [
        { price: 1_270_000, qty: 20 },
        { price: 1_269_000, qty: 20 },
      ],
    },
    buyingPowerQty: 5,
    buyingPowerCash: 10_000_000,
  };

  const advanceMs = (deltaMs: number) => {
    nowMs += deltaMs;
    syncClock(t, nowMs);
  };

  const transport: typeof fetch = async (input, init) => {
    const parsedUrl = new URL(String(input));
    const pathname = parsedUrl.pathname;
    const headers = new Headers(init?.headers);
    const tr = headers.get('tr_id');
    restTrace.push({ endpoint: pathname, atMs: nowMs });

    if (pathname === '/oauth2/tokenP') {
      return Response.json({ access_token: 'MOCK_TOKEN_433', expires_in: 86_400 });
    }
    if (pathname === '/oauth2/Approval') {
      return Response.json({ approval_key: 'MOCK_APPROVAL_433' });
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
      mockState.quoteCallCount += 1;
      const code = parsedUrl.searchParams.get('FID_INPUT_ISCD') ?? '000660';
      const payload: Record<string, string> = {
        stck_prpr: String(mockState.quote.price),
        prdy_ctrt: '2.45',
        stck_mxpr: String(mockState.quote.upper),
        stck_llam: String(mockState.quote.lower),
        aspr_unit: String(mockState.quote.tickSize),
        temp_stop_yn: mockState.quote.stopped ? 'Y' : 'N',
        acml_vol: String(mockState.quote.volume),
        bstp_kor_isnm: '전기·전자',
        stck_shrn_iscd: code,
      };
      if (mockState.quote.liquidation !== undefined) {
        payload.sltr_yn = mockState.quote.liquidation ? 'Y' : 'N';
      }
      return Response.json({
        rt_cd: '0',
        output: payload,
      });
    }
    if (pathname.endsWith('/inquire-asking-price-exp-ccn')) {
      mockState.orderbookCallCount += 1;
      if (mockState.orderbookDelayMs > 0) {
        advanceMs(mockState.orderbookDelayMs);
      }
      const output1: Record<string, string> = { aspr_acpt_hour: '145600' };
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
      const odno = `0043300${submittedOrders.length}`.slice(-8);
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
      key: 'TEST_KEY_433',
      secret: 'TEST_SECRET_433',
      account: '87654433',
      product: '01',
    },
    transport,
    0,
    undefined,
    () => nowMs,
    { ipc: false },
  );

  const paper = new PaperBroker(store, kis);
  const account = kis.accountFingerprint();

  const preOpenIso = `${TEST_DAY_ISO}T08:30:00.000+09:00`;
  store.saveMorning(account, {
    id: `morning-433-${randomUUID().slice(0, 8)}`,
    day: TEST_DAY_ISO,
    createdAt: preOpenIso,
    cutoff: preOpenIso,
    cash: 10_000_000,
    equity: 11_270_000,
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

  const seedManagedHolding = (qty: number, avgPrice = 1_150_000) => {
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
        pchs_avg_pric: String(avgPrice),
        prpr: String(mockState.quote.price),
      },
    ];
    store.saveAutopilotPosition(account, {
      code: '000660',
      name: 'SK하이닉스',
      kind: 'stock',
      qty,
      sellableQty: qty,
      averagePrice: avgPrice,
      currentPrice: mockState.quote.price,
      highestPrice: Math.max(avgPrice, mockState.quote.price),
      atrValue: 20_000,
      stopLossPrice: Math.round(avgPrice * 0.965),
      chandelierStopPrice: null,
      effectiveStopPrice: Math.round(avgPrice * 0.965),
      takeProfitPrice: Math.round(avgPrice * 1.08), // 1,150,000 * 1.08 = 1,242,000 (<= 1,270,500 익절 충족)
      distanceToStopPct: 10.5,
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

  const rtConfig = {
    approvalKey: 'MOCK_APPROVAL_433',
    htsId: TEST_HTS_ID,
    session: {
      date: TEST_DAY_ISO,
      open: '09:00',
      close: '15:30',
      verified: true as const,
    },
  };

  return {
    store,
    kis,
    paper,
    account,
    mockState,
    submittedOrders,
    restTrace,
    sockets,
    rtConfig,
    connect,
    seedManagedHolding,
    now: () => nowMs,
    advanceMs,
    cleanup: () => {
      kis.close();
      store.close();
    },
  };
}

// ============================================================================
// 1. 가격대별 정규틱 · KRX 중간가(1/2 틱 & 5원 원 미만 절사) · 오염값 · 호가창/지정가 불변식
// ============================================================================

test('안건 A-1: isValidKrxExecutedQuotePrice 및 validateOrderbookForExecution은 가격대별 KRX 중간가를 허용하고 비정규 오염값·호가창/지정가 비정규 틱은 100% 차단한다', async (t) => {
  syncClock(t, TEST_NOW_MS);
  const risk: Risk = {
    maxOrder: 1_000_000,
    maxPosition: 3_000_000,
    dailyLoss: 300_000,
    halted: false,
  };

  // (1) 000660 실관측 500원 단위 체결가 3종(1,270,500 · 1,271,500 · 1,265,500) 통과 + 지정가 1,000원 정규 틱 확인
  for (const observedPrice of [1_270_500, 1_271_500, 1_265_500]) {
    assert.equal(isValidKrxExecutedQuotePrice(observedPrice, 1_000), true);
    const quote = makeQuote(TEST_NOW_MS, { price: observedPrice, tickSize: 1_000 });
    const book = makeOrderbook(TEST_NOW_MS);

    for (const intent of ['rule_exit', 'take_profit_exit'] as const) {
      const sellPlan = planAutopilotSellOrder({
        code: '000660',
        kind: 'stock',
        intent,
        policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
        risk,
        quote,
        orderbook: book,
        nowMs: TEST_NOW_MS,
        sellableQty: 1,
      });
      assert.equal(sellPlan.ok, true);
      if (sellPlan.ok) {
        assert.equal(sellPlan.order.price, 1_270_000);
        assert.equal(sellPlan.order.price % 1_000, 0);
        assert.equal(sellPlan.order.qty, 1);
        assert.equal(sellPlan.singleShareLiquidationOverride, true);
      }
    }
  }

  // (2) 전 가격대(주식 10·50·100·500원 1/2 틱, 5원 구간 원 미만 절사 +2원, 1원 구간 정수) 매수·매도 검증 통과
  const validMidpointCases: Array<{
    label: string;
    kind: 'stock' | 'etf';
    price: number;
    expectedTick: number;
    bid1: number;
    ask1: number;
    lower: number;
    upper: number;
  }> = [
    {
      label: '주식 1원 구간(<2,000원) 정수',
      kind: 'stock',
      price: 1_501,
      expectedTick: 1,
      bid1: 1_500,
      ask1: 1_501,
      lower: 1_050,
      upper: 1_950,
    },
    {
      label: '주식 5원 구간([2,000, 5,000)) 원 미만 절사 +2원',
      kind: 'stock',
      price: 2_502,
      expectedTick: 5,
      bid1: 2_500,
      ask1: 2_505,
      lower: 1_750,
      upper: 3_250,
    },
    {
      label: 'ETF 5원 구간(>=2,000원, 069500) 원 미만 절사 +2원',
      kind: 'etf',
      price: 40_002,
      expectedTick: 5,
      bid1: 40_000,
      ask1: 40_005,
      lower: 28_000,
      upper: 52_000,
    },
    {
      label: '주식 10원 구간 1/2 틱(+5원)',
      kind: 'stock',
      price: 7_505,
      expectedTick: 10,
      bid1: 7_500,
      ask1: 7_510,
      lower: 5_250,
      upper: 9_750,
    },
    {
      label: '주식 50원 구간 1/2 틱(+25원)',
      kind: 'stock',
      price: 25_025,
      expectedTick: 50,
      bid1: 25_000,
      ask1: 25_050,
      lower: 17_500,
      upper: 32_500,
    },
    {
      label: '주식 100원 구간 1/2 틱(+50원)',
      kind: 'stock',
      price: 70_050,
      expectedTick: 100,
      bid1: 70_000,
      ask1: 70_100,
      lower: 49_000,
      upper: 91_000,
    },
    {
      label: '주식 500원 구간 1/2 틱(+250원)',
      kind: 'stock',
      price: 250_250,
      expectedTick: 500,
      bid1: 250_000,
      ask1: 250_500,
      lower: 175_000,
      upper: 325_000,
    },
  ];

  for (const c of validMidpointCases) {
    assert.equal(krxTickSize(c.price, c.kind), c.expectedTick, c.label);
    assert.equal(isValidKrxExecutedQuotePrice(c.price, c.expectedTick), true, c.label);
    const q = makeQuote(TEST_NOW_MS, {
      code: c.kind === 'etf' ? '069500' : '005930',
      price: c.price,
      tickSize: c.expectedTick,
      lower: c.lower,
      upper: c.upper,
    });
    const b = makeOrderbook(TEST_NOW_MS, {
      code: q.code,
      asks: [{ level: 1, price: c.ask1, qty: 30 }],
      bids: [{ level: 1, price: c.bid1, qty: 30 }],
    });
    for (const side of ['buy', 'sell'] as const) {
      const res = validateOrderbookForExecution({
        orderbook: b,
        quote: q,
        kind: c.kind,
        policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
        nowMs: TEST_NOW_MS,
        side,
      });
      assert.equal(res.ok, true, `${c.label} (${side})`);
    }
  }

  // 중간가(70,050원) 수신 시 신규 매수(planAutopilotBuyOrder)도 주문 지정가는 정규 호가(70,100원)로만 산출됨
  const buyOnMidpoint = await planAutopilotBuyOrder({
    code: '005930',
    kind: 'stock',
    policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
    risk,
    quote: makeQuote(TEST_NOW_MS, {
      code: '005930',
      price: 70_050,
      tickSize: 100,
      lower: 49_000,
      upper: 91_000,
    }),
    orderbook: makeOrderbook(TEST_NOW_MS, {
      code: '005930',
      asks: [{ level: 1, price: 70_100, qty: 20 }],
      bids: [{ level: 1, price: 70_000, qty: 20 }],
    }),
    nowMs: TEST_NOW_MS,
    baselineEquity: 10_000_000,
    balanceCash: 10_000_000,
    heldQty: 1,
    activePositionCodes: new Set(['005930']),
    brokerOrders: [],
    candidateBudget: 500_000,
    exposureRoom: 2_000_000,
    fetchBuyingPower: async () => ({ qty: 20, cash: 10_000_000 }),
  });
  assert.equal(buyOnMidpoint.ok, true);
  if (buyOnMidpoint.ok) {
    assert.equal(buyOnMidpoint.order.price, 70_100);
    assert.equal(buyOnMidpoint.order.price % 100, 0);
  }

  // (3) 비정규 오염값 차단 및 가격대 경계 횡단 실제 절사 중간가(499,500/501,000 → 500,250 · 4,995/5,010 → 5,002)의 보수적 Fail-Closed 거부
  const invalidPriceCases: Array<{
    kind: 'stock' | 'etf';
    price: number;
    tickSize: number;
    lower: number;
    upper: number;
    expectedCode: 'TICK_UNIT_MISMATCH' | 'QUOTE_STALE_OR_INVALID';
  }> = [
    { kind: 'stock', price: 1_270_100, tickSize: 1_000, lower: 891_000, upper: 1_653_000, expectedCode: 'TICK_UNIT_MISMATCH' },
    { kind: 'stock', price: 1_270_250, tickSize: 1_000, lower: 891_000, upper: 1_653_000, expectedCode: 'TICK_UNIT_MISMATCH' },
    { kind: 'etf', price: 40_001, tickSize: 5, lower: 28_000, upper: 52_000, expectedCode: 'TICK_UNIT_MISMATCH' },
    { kind: 'etf', price: 40_003, tickSize: 5, lower: 28_000, upper: 52_000, expectedCode: 'TICK_UNIT_MISMATCH' },
    { kind: 'etf', price: 40_004, tickSize: 5, lower: 28_000, upper: 52_000, expectedCode: 'TICK_UNIT_MISMATCH' },
    // 가격대 경계(500,000원 · 5,000원) 횡단 호가에서 발생 가능한 실제 절사 중간가이나 보수적 Fail-Closed 정책으로 거부(#442)
    { kind: 'stock', price: 500_250, tickSize: 1_000, lower: 350_000, upper: 650_000, expectedCode: 'TICK_UNIT_MISMATCH' },
    { kind: 'stock', price: 5_002, tickSize: 10, lower: 3_500, upper: 6_500, expectedCode: 'TICK_UNIT_MISMATCH' },
    { kind: 'stock', price: 1_270_500.5, tickSize: 1_000, lower: 891_000, upper: 1_653_000, expectedCode: 'QUOTE_STALE_OR_INVALID' },
  ];

  for (const bad of invalidPriceCases) {
    assert.equal(isValidKrxExecutedQuotePrice(bad.price, bad.tickSize), false);
    const res = validateOrderbookForExecution({
      orderbook: makeOrderbook(TEST_NOW_MS, {
        asks: [{ level: 1, price: bad.upper - bad.tickSize * 2, qty: 10 }],
        bids: [{ level: 1, price: bad.upper - bad.tickSize * 3, qty: 10 }],
      }),
      quote: makeQuote(TEST_NOW_MS, {
        price: bad.price,
        tickSize: bad.tickSize,
        lower: bad.lower,
        upper: bad.upper,
      }),
      kind: bad.kind,
      policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
      nowMs: TEST_NOW_MS,
      side: 'sell',
      maxQuoteAgeMs: MAX_SELL_QUOTE_AGE_MS,
    });
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.reasonCode, bad.expectedCode);
    }
  }

  // (4) 호가창 1호가 반틱 오염(bid1=1,270,500 / ask1=1,271,500) 및 quote.tickSize=500 오염 100% 차단
  const corruptTickSize = validateOrderbookForExecution({
    orderbook: makeOrderbook(TEST_NOW_MS),
    quote: makeQuote(TEST_NOW_MS, { price: 1_270_500, tickSize: 500 }),
    kind: 'stock',
    policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
    nowMs: TEST_NOW_MS,
    side: 'sell',
    maxQuoteAgeMs: MAX_SELL_QUOTE_AGE_MS,
  });
  assert.equal(corruptTickSize.ok, false);
  if (!corruptTickSize.ok) assert.equal(corruptTickSize.reasonCode, 'TICK_UNIT_MISMATCH');

  const corruptBid1 = validateOrderbookForExecution({
    orderbook: makeOrderbook(TEST_NOW_MS, {
      asks: [{ level: 1, price: 1_271_000, qty: 10 }],
      bids: [{ level: 1, price: 1_270_500, qty: 10 }],
    }),
    quote: makeQuote(TEST_NOW_MS, { price: 1_270_000 }),
    kind: 'stock',
    policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
    nowMs: TEST_NOW_MS,
    side: 'sell',
    maxQuoteAgeMs: MAX_SELL_QUOTE_AGE_MS,
  });
  assert.equal(corruptBid1.ok, false);
  if (!corruptBid1.ok) assert.equal(corruptBid1.reasonCode, 'TICK_UNIT_MISMATCH');

  const corruptAsk1 = validateOrderbookForExecution({
    orderbook: makeOrderbook(TEST_NOW_MS, {
      asks: [{ level: 1, price: 1_271_500, qty: 10 }],
      bids: [{ level: 1, price: 1_270_000, qty: 10 }],
    }),
    quote: makeQuote(TEST_NOW_MS, { price: 1_270_000 }),
    kind: 'stock',
    policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
    nowMs: TEST_NOW_MS,
    side: 'sell',
    maxQuoteAgeMs: MAX_SELL_QUOTE_AGE_MS,
  });
  assert.equal(corruptAsk1.ok, false);
  if (!corruptAsk1.ok) assert.equal(corruptAsk1.reasonCode, 'TICK_UNIT_MISMATCH');

  // (5) PaperBroker.submit에 반틱 지정가(1,270,500원) 직접 주입 시 KRX 호가단위 불일치로 100% 차단
  const h = createIssue433Harness(t);
  try {
    h.seedManagedHolding(1);
    const cfg = h.store.autopilotConfig();
    await assert.rejects(
      () =>
        h.paper.submit(
          {
            requestId: randomUUID(),
            code: '000660',
            side: 'sell',
            qty: 1,
            price: 1_270_500,
          },
          () => {},
          undefined,
          undefined,
          {
            capability: AUTOPILOT_SUBMIT_CAPABILITY,
            account: h.account,
            day: TEST_DAY_ISO,
            signalKey: computeAutopilotSignalKey({
              account: h.account,
              day: TEST_DAY_ISO,
              code: '000660',
              intent: 'rule_exit',
              signalBucket: 'reject-half-tick-limit-price',
            }),
            intent: 'rule_exit',
            assetKind: 'stock',
            policy: cfg.policy,
            expectedPolicyRevision: cfg.revision,
            managedSellCap: 1,
            singleShareLiquidationOverride: true,
            exchangeNotice: {
              date: TEST_DAY_ISO,
              open: '09:00',
              close: '15:30',
              source: 'krx-calendar',
            },
          },
        ),
      (err: unknown) =>
        err instanceof KisNotSent && /지정가\(1270500원\)가 KRX 호가단위\(1000원\)와 일치하지 않습니다/.test(err.message),
    );
    assert.equal(h.submittedOrders.length, 0);
  } finally {
    h.cleanup();
  }
});

// ============================================================================
// 2. 하락장 무체결 1틱 이동 반례 (quote.price > ask1 상태에서도 지정가 청산 매도 정상 통과)
// ============================================================================

test('안건 A-2 반례: 1,270,500원 중간가 체결 직후 추가 체결 없이 호가창만 1틱 하락(bid1=1,269,000, ask1=1,270,000)해도 지정가 청산 매도가 차단되지 않는다', (t) => {
  syncClock(t, TEST_NOW_MS);
  const risk: Risk = {
    maxOrder: 1_000_000,
    maxPosition: 3_000_000,
    dailyLoss: 300_000,
    halted: false,
  };
  const quote = makeQuote(TEST_NOW_MS, { price: 1_270_500, tickSize: 1_000 });
  const shiftedDownBook = makeOrderbook(TEST_NOW_MS, {
    asks: [
      { level: 1, price: 1_270_000, qty: 12 },
      { level: 2, price: 1_271_000, qty: 18 },
    ],
    bids: [
      { level: 1, price: 1_269_000, qty: 12 },
      { level: 2, price: 1_268_000, qty: 18 },
    ],
  });

  const sellPlan = planAutopilotSellOrder({
    code: '000660',
    kind: 'stock',
    intent: 'rule_exit',
    policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
    risk,
    quote,
    orderbook: shiftedDownBook,
    nowMs: TEST_NOW_MS,
    sellableQty: 1,
  });
  assert.equal(sellPlan.ok, true);
  if (sellPlan.ok) {
    assert.equal(sellPlan.order.price, 1_269_000);
    assert.equal(sellPlan.order.qty, 1);
    assert.equal(sellPlan.singleShareLiquidationOverride, true);
  }
});

// ============================================================================
// 3. 명시 옵션 TTL · 시계 역행 · 매수 2초 불변식 · PaperBroker L3847 가드
// ============================================================================

test('안건 B-1: validateOrderbookForExecution은 명시 maxQuoteAgeMs 주입 시에만 매도 10초 TTL을 허용하며 기본 호출·매수·호가창 2초·시계 역행 불변식을 유지한다', async (t) => {
  syncClock(t, TEST_NOW_MS);
  const risk: Risk = {
    maxOrder: 1_000_000,
    maxPosition: 3_000_000,
    dailyLoss: 300_000,
    halted: false,
  };
  const freshBook = makeOrderbook(TEST_NOW_MS - 100);

  // (1) 기본 호출(maxQuoteAgeMs 미지정)에서는 side === 'sell'이라도 2,001ms 경과 시 즉시 차단(묵시 완화 없음 증명)
  const defaultSellStale = validateOrderbookForExecution({
    orderbook: freshBook,
    quote: makeQuote(TEST_NOW_MS - 2_001),
    kind: 'stock',
    policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
    nowMs: TEST_NOW_MS,
    side: 'sell',
  });
  assert.equal(defaultSellStale.ok, false);
  if (!defaultSellStale.ok) {
    assert.equal(defaultSellStale.reasonCode, 'QUOTE_STALE_OR_INVALID');
    assert.equal(defaultSellStale.reason, '현재가 수신 시각이 2초 유효기간을 초과했습니다.');
  }

  // 비정상 maxQuoteAgeMs(0, 음수, NaN, ±Infinity) 주입 시에도 Fail-Closed 기본 2초 폴백 유지(#442)
  for (const invalidOpt of [
    0,
    -1,
    -1_000,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
  ]) {
    const within2s = validateOrderbookForExecution({
      orderbook: freshBook,
      quote: makeQuote(TEST_NOW_MS - 2_000),
      kind: 'stock',
      policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
      nowMs: TEST_NOW_MS,
      side: 'sell',
      maxQuoteAgeMs: invalidOpt,
    });
    assert.equal(within2s.ok, true);

    const res = validateOrderbookForExecution({
      orderbook: freshBook,
      quote: makeQuote(TEST_NOW_MS - 2_001),
      kind: 'stock',
      policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
      nowMs: TEST_NOW_MS,
      side: 'sell',
      maxQuoteAgeMs: invalidOpt,
    });
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.reasonCode, 'QUOTE_STALE_OR_INVALID');
      assert.equal(res.reason, '현재가 수신 시각이 2초 유효기간을 초과했습니다.');
    }
  }

  // 과대 maxQuoteAgeMs(예: 60,000ms) 주입 시에도 side === 'sell'은 MAX_SELL_QUOTE_AGE_MS(10,000ms)로 상한 클램핑(#442)
  const clampedSellAtBound = validateOrderbookForExecution({
    orderbook: freshBook,
    quote: makeQuote(TEST_NOW_MS - MAX_SELL_QUOTE_AGE_MS),
    kind: 'stock',
    policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
    nowMs: TEST_NOW_MS,
    side: 'sell',
    maxQuoteAgeMs: 60_000,
  });
  assert.equal(clampedSellAtBound.ok, true);

  const clampedSellOverBound = validateOrderbookForExecution({
    orderbook: freshBook,
    quote: makeQuote(TEST_NOW_MS - (MAX_SELL_QUOTE_AGE_MS + 1)),
    kind: 'stock',
    policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
    nowMs: TEST_NOW_MS,
    side: 'sell',
    maxQuoteAgeMs: 60_000,
  });
  assert.equal(clampedSellOverBound.ok, false);
  if (!clampedSellOverBound.ok) {
    assert.equal(clampedSellOverBound.reasonCode, 'QUOTE_STALE_OR_INVALID');
    assert.equal(clampedSellOverBound.reason, '현재가 수신 시각이 10초 유효기간을 초과했습니다.');
  }

  // (2) planAutopilotSellOrder 및 명시 maxQuoteAgeMs=MAX_SELL_QUOTE_AGE_MS(10,000ms): 9.9s·10.0s 통과 / 10.001s 차단 / -501ms·NaN 차단
  for (const validAgeMs of [2_001, 9_900, MAX_SELL_QUOTE_AGE_MS]) {
    const sellOk = planAutopilotSellOrder({
      code: '000660',
      kind: 'stock',
      intent: 'take_profit_exit',
      policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
      risk,
      quote: makeQuote(TEST_NOW_MS - validAgeMs),
      orderbook: freshBook,
      nowMs: TEST_NOW_MS,
      sellableQty: 1,
    });
    assert.equal(sellOk.ok, true, `age=${validAgeMs}ms should pass sell`);
  }

  const sellExpired = planAutopilotSellOrder({
    code: '000660',
    kind: 'stock',
    intent: 'take_profit_exit',
    policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
    risk,
    quote: makeQuote(TEST_NOW_MS - (MAX_SELL_QUOTE_AGE_MS + 1)),
    orderbook: freshBook,
    nowMs: TEST_NOW_MS,
    sellableQty: 1,
  });
  assert.equal(sellExpired.ok, false);
  if (!sellExpired.ok) {
    assert.equal(sellExpired.reasonCode, 'QUOTE_STALE_OR_INVALID');
    assert.equal(sellExpired.reason, '현재가 수신 시각이 10초 유효기간을 초과했습니다.');
  }

  const clockSkewSell = planAutopilotSellOrder({
    code: '000660',
    kind: 'stock',
    intent: 'rule_exit',
    policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
    risk,
    quote: makeQuote(TEST_NOW_MS + 501),
    orderbook: freshBook,
    nowMs: TEST_NOW_MS,
    sellableQty: 1,
  });
  assert.equal(clockSkewSell.ok, false);
  if (!clockSkewSell.ok) assert.equal(clockSkewSell.reasonCode, 'QUOTE_STALE_OR_INVALID');

  const nanQuoteSell = planAutopilotSellOrder({
    code: '000660',
    kind: 'stock',
    intent: 'rule_exit',
    policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
    risk,
    quote: makeQuote(TEST_NOW_MS, { receivedAt: 'not-an-iso-timestamp' }),
    orderbook: freshBook,
    nowMs: TEST_NOW_MS,
    sellableQty: 1,
  });
  assert.equal(nanQuoteSell.ok, false);
  if (!nanQuoteSell.ok) assert.equal(nanQuoteSell.reasonCode, 'QUOTE_STALE_OR_INVALID');

  // (3) 신규 매수(side === 'buy'): 기본 호출(maxQuoteAgeMs 미지정)은 2,001ms 차단 유지,
  //     planAutopilotBuyOrder는 MAX_BUY_QUOTE_AGE_MS(8,000ms) 이내 통과 / 8,001ms 차단(실수로 10,000ms 주입해도 8초 상한 강제)
  const defaultBuyStale = validateOrderbookForExecution({
    orderbook: freshBook,
    quote: makeQuote(TEST_NOW_MS - 2_001),
    kind: 'stock',
    policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
    nowMs: TEST_NOW_MS,
    side: 'buy',
  });
  assert.equal(defaultBuyStale.ok, false);
  if (!defaultBuyStale.ok) {
    assert.equal(defaultBuyStale.reasonCode, 'QUOTE_STALE_OR_INVALID');
    assert.equal(defaultBuyStale.reason, '현재가 수신 시각이 2초 유효기간을 초과했습니다.');
  }

  const buyPlanPacingOk = await planAutopilotBuyOrder({
    code: '005930',
    kind: 'stock',
    policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
    risk,
    quote: makeQuote(TEST_NOW_MS - 2_500, {
      code: '005930',
      price: 70_000,
      tickSize: 100,
      lower: 49_000,
      upper: 91_000,
    }),
    orderbook: makeOrderbook(TEST_NOW_MS - 100, {
      code: '005930',
      asks: [{ level: 1, price: 70_100, qty: 20 }],
      bids: [{ level: 1, price: 70_000, qty: 20 }],
    }),
    nowMs: TEST_NOW_MS,
    baselineEquity: 10_000_000,
    balanceCash: 10_000_000,
    heldQty: 0,
    activePositionCodes: new Set(),
    brokerOrders: [],
    candidateBudget: 500_000,
    exposureRoom: 2_000_000,
    fetchBuyingPower: async () => ({ qty: 10, cash: 10_000_000 }),
  });
  assert.equal(buyPlanPacingOk.ok, true);

  const buyPlanStale = await planAutopilotBuyOrder({
    code: '005930',
    kind: 'stock',
    policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
    risk,
    quote: makeQuote(TEST_NOW_MS - (MAX_BUY_QUOTE_AGE_MS + 1), {
      code: '005930',
      price: 70_000,
      tickSize: 100,
      lower: 49_000,
      upper: 91_000,
    }),
    orderbook: makeOrderbook(TEST_NOW_MS - 100, {
      code: '005930',
      asks: [{ level: 1, price: 70_100, qty: 20 }],
      bids: [{ level: 1, price: 70_000, qty: 20 }],
    }),
    nowMs: TEST_NOW_MS,
    baselineEquity: 10_000_000,
    balanceCash: 10_000_000,
    heldQty: 0,
    activePositionCodes: new Set(),
    brokerOrders: [],
    candidateBudget: 500_000,
    exposureRoom: 2_000_000,
    fetchBuyingPower: async () => ({ qty: 10, cash: 10_000_000 }),
  });
  assert.equal(buyPlanStale.ok, false);
  if (!buyPlanStale.ok) {
    assert.equal(buyPlanStale.reasonCode, 'QUOTE_STALE_OR_INVALID');
    assert.equal(buyPlanStale.reason, '현재가 수신 시각이 8초 유효기간을 초과했습니다.');
  }

  const accidentalBuyOverride = validateOrderbookForExecution({
    orderbook: freshBook,
    quote: makeQuote(TEST_NOW_MS - (MAX_BUY_QUOTE_AGE_MS + 1)),
    kind: 'stock',
    policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
    nowMs: TEST_NOW_MS,
    side: 'buy',
    maxQuoteAgeMs: MAX_SELL_QUOTE_AGE_MS,
  });
  assert.equal(accidentalBuyOverride.ok, false);
  if (!accidentalBuyOverride.ok) {
    assert.equal(accidentalBuyOverride.reasonCode, 'QUOTE_STALE_OR_INVALID');
  }

  // (4) 호가창(orderbook.observedAt) 2,001ms 만료 시 매수·매도 모두 ORDERBOOK_STALE 차단
  const staleBook = makeOrderbook(TEST_NOW_MS - (MAX_ORDERBOOK_AGE_MS + 1));
  for (const side of ['buy', 'sell'] as const) {
    const res = validateOrderbookForExecution({
      orderbook: staleBook,
      quote: makeQuote(TEST_NOW_MS - 100),
      kind: 'stock',
      policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
      nowMs: TEST_NOW_MS,
      side,
      ...(side === 'sell' ? { maxQuoteAgeMs: MAX_SELL_QUOTE_AGE_MS } : {}),
    });
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.reasonCode, 'ORDERBOOK_STALE');
  }
});

test('안건 B-2: PaperBroker.submit L3847 초기 시세 신선도 가드는 protective_exit 포함 NaN·-501ms·10.1s 매도·5.1s 매수를 차단하고 9.5s 매도는 통과시킨다', async (t) => {
  const h = createIssue433Harness(t);
  try {
    h.seedManagedHolding(2);
    const cfg = h.store.autopilotConfig();

    const origQuote = h.kis.quote.bind(h.kis);
    let nextFirstQuoteReceivedAt: string | null = null;
    h.kis.quote = async (code, fresh, signal) => {
      const q = await origQuote(code, fresh, signal);
      if (nextFirstQuoteReceivedAt !== null) {
        const injected = nextFirstQuoteReceivedAt;
        nextFirstQuoteReceivedAt = null;
        return { ...q, receivedAt: injected };
      }
      return q;
    };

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

    // 1) protective_exit 시장가 매도: quote.receivedAt NaN 차단
    nextFirstQuoteReceivedAt = 'invalid-received-at';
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
          makeCtx('protective_exit', 'l3847-nan', { singleShareLiquidationOverride: true }),
        ),
      (err: unknown) => err instanceof KisNotSent && /실시간 거래·호가 상태/.test(err.message),
    );

    // 2) protective_exit 시장가 매도: 시계 역행(-501ms) 차단
    nextFirstQuoteReceivedAt = new Date(h.now() + 501).toISOString();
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
          makeCtx('protective_exit', 'l3847-skew', { singleShareLiquidationOverride: true }),
        ),
      (err: unknown) => err instanceof KisNotSent && /실시간 거래·호가 상태/.test(err.message),
    );

    // 3) autopilot 매도: 10.1초(10,100ms) 경과 차단
    nextFirstQuoteReceivedAt = new Date(h.now() - 10_100).toISOString();
    await assert.rejects(
      () =>
        h.paper.submit(
          {
            requestId: randomUUID(),
            code: '000660',
            side: 'sell',
            qty: 1,
            price: 1_270_000,
          },
          () => {},
          undefined,
          undefined,
          makeCtx('rule_exit', 'l3847-sell-10100', { singleShareLiquidationOverride: true }),
        ),
      (err: unknown) => err instanceof KisNotSent && /실시간 거래·호가 상태/.test(err.message),
    );

    // 4) autopilot 매수: 8.1초(8,100ms > MAX_BUY_QUOTE_AGE_MS) 경과 차단
    h.mockState.quote = {
      price: 70_000,
      upper: 91_000,
      lower: 49_000,
      tickSize: 100,
      stopped: false,
      liquidation: false,
      volume: 500_000,
    };
    nextFirstQuoteReceivedAt = new Date(h.now() - (MAX_BUY_QUOTE_AGE_MS + 100)).toISOString();
    await assert.rejects(
      () =>
        h.paper.submit(
          {
            requestId: randomUUID(),
            code: '005930',
            side: 'buy',
            qty: 1,
            price: 70_100,
          },
          () => {},
          undefined,
          undefined,
          makeCtx('entry', 'l3847-buy-8100'),
        ),
      (err: unknown) => err instanceof KisNotSent && /실시간 거래·호가 상태/.test(err.message),
    );

    // 5) autopilot 매도: 9.5초(9,500ms <= 10,000ms) 통과 확인 (protective_exit)
    h.mockState.quote = {
      price: 1_270_500,
      upper: 1_653_000,
      lower: 891_000,
      tickSize: 1_000,
      stopped: false,
      liquidation: false,
      volume: 520_000,
    };
    nextFirstQuoteReceivedAt = new Date(h.now() - 9_500).toISOString();
    const accepted9500 = await h.paper.submit(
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
      makeCtx('protective_exit', 'l3847-sell-9500-ok', { singleShareLiquidationOverride: true }),
    );
    assert.equal(accepted9500.status, 'accepted');
    assert.equal(h.submittedOrders.length, 1);
  } finally {
    h.cleanup();
  }
});

// ============================================================================
// 4. PaperBroker L4010 2초 선행 리프레시 + 2.6초 페이싱 지연 통과 + beforeDispatch 2초 가드 + PaperAutopilot E2E 결합
// ============================================================================

test('안건 B-3: PaperBroker.submit L4010은 quote > 2s 시 orderbook 직전 1회 리프레시 후 orderbook 조회가 2.6s 지연되어도 매도를 통과시키며 beforeDispatch 호가창 2초 만료는 차단한다', async (t) => {
  const h = createIssue433Harness(t);
  try {
    h.seedManagedHolding(2);
    const cfg = h.store.autopilotConfig();

    const origQuote = h.kis.quote.bind(h.kis);
    let injectStaleInitialQuote = true;
    h.kis.quote = async (code, fresh, signal) => {
      const q = await origQuote(code, fresh, signal);
      if (injectStaleInitialQuote) {
        injectStaleInitialQuote = false;
        // L3654 초기 조회 시세가 3.5초(> 2s, <= 10s) 경과된 상태 시뮬레이션 → L4010 선행 리프레시 유도
        return { ...q, receivedAt: new Date(h.now() - 3_500).toISOString() };
      }
      return q;
    };

    // orderbook 조회 중 KIS 1.1s 직렬 페이싱 + 경합으로 2.6초가 소요되는 상황 재현
    h.mockState.orderbookDelayMs = 2_600;
    const stagesSeen: string[] = [];

    const sellOrder = await h.paper.submit(
      {
        requestId: randomUUID(),
        code: '000660',
        side: 'sell',
        qty: 1,
        price: 1_270_000,
      },
      (_waitMs?: number, signalCtx?: AutopilotSignalCheckContext) => {
        if (signalCtx?.stage) stagesSeen.push(signalCtx.stage);
      },
      undefined,
      undefined,
      {
        capability: AUTOPILOT_SUBMIT_CAPABILITY,
        account: h.account,
        day: TEST_DAY_ISO,
        signalKey: computeAutopilotSignalKey({
          account: h.account,
          day: TEST_DAY_ISO,
          code: '000660',
          intent: 'take_profit_exit',
          signalBucket: 'l4010-refresh-and-2600ms-delay',
        }),
        intent: 'take_profit_exit',
        assetKind: 'stock',
        policy: cfg.policy,
        expectedPolicyRevision: cfg.revision,
        managedSellCap: 2,
        singleShareLiquidationOverride: true,
        exchangeNotice: {
          date: TEST_DAY_ISO,
          open: '09:00',
          close: '15:30',
          source: 'krx-calendar',
        },
      },
    );

    // L3654(1회) + L4011 선행 리프레시(1회) = 정확히 2회 quote 호출 및 after_quote 단계 기록 확인
    assert.equal(h.mockState.quoteCallCount, 2);
    assert.equal(
      stagesSeen.filter((s) => s === 'after_quote').length,
      2,
      'L3654 및 L4011 선행 리프레시 직후 모두 after_quote 콜백이 실행되어야 함',
    );
    assert.equal(sellOrder.status, 'accepted');
    assert.equal(sellOrder.price, 1_270_000);
    assert.ok(sellOrder.message.includes(SINGLE_SHARE_LIQUIDATION_CAP_EXEMPTION_NOTE));
    assert.equal(h.submittedOrders.length, 1);

    // 1차 주문 체결 정리 후 beforeDispatch에서 호가창이 2,001ms 경과하면 미전송 종결되는지 검증
    h.mockState.brokerOrders[0]!.tot_ccld_qty = '1';
    h.mockState.brokerOrders[0]!.rmn_qty = '0';
    h.mockState.positions[0]!.hldg_qty = '1';
    h.mockState.positions[0]!.ord_psbl_qty = '1';
    await h.paper.refresh(true);

    const expiredAtDispatch = await h.paper.submit(
      {
        requestId: randomUUID(),
        code: '000660',
        side: 'sell',
        qty: 1,
        price: 1_270_000,
      },
      (_waitMs?: number, signalCtx?: AutopilotSignalCheckContext) => {
        if (signalCtx?.stage === 'dispatch') {
          h.advanceMs(MAX_ORDERBOOK_AGE_MS + 1);
        }
      },
      undefined,
      undefined,
      {
        capability: AUTOPILOT_SUBMIT_CAPABILITY,
        account: h.account,
        day: TEST_DAY_ISO,
        signalKey: computeAutopilotSignalKey({
          account: h.account,
          day: TEST_DAY_ISO,
          code: '000660',
          intent: 'rule_exit',
          signalBucket: 'before-dispatch-book-expired',
        }),
        intent: 'rule_exit',
        assetKind: 'stock',
        policy: cfg.policy,
        expectedPolicyRevision: cfg.revision,
        managedSellCap: 1,
        baselineSellFills:
          h.store.autopilotPositionTracking(h.account, '000660')?.sellFills ??
          h.store.computeSymbolOrderFillSnapshot(h.account, '000660').sellFills,
        singleShareLiquidationOverride: true,
        exchangeNotice: {
          date: TEST_DAY_ISO,
          open: '09:00',
          close: '15:30',
          source: 'krx-calendar',
        },
      },
    );
    assert.equal(expiredAtDispatch.status, 'rejected');
    assert.equal(expiredAtDispatch.notSent, true);
    assert.match(expiredAtDispatch.message, /전송 직전 호가창 유효기간\(2초\)이 만료/);
    assert.equal(h.submittedOrders.length, 1);

    // 신규 매수(side === 'buy')는 MAX_BUY_QUOTE_AGE_MS(8초) 이내에서는 중복 quote 재조회 없이 통과하고 8초 초과 지연 시 차단됨
    h.mockState.quote = {
      price: 70_000,
      upper: 91_000,
      lower: 49_000,
      tickSize: 100,
      stopped: false,
      liquidation: false,
      volume: 500_000,
    };
    h.mockState.orderbook = {
      asks: [{ price: 70_100, qty: 20 }],
      bids: [{ price: 70_000, qty: 20 }],
    };
    h.mockState.orderbookDelayMs = MAX_BUY_QUOTE_AGE_MS + 100;
    await assert.rejects(
      () =>
        h.paper.submit(
          {
            requestId: randomUUID(),
            code: '005930',
            side: 'buy',
            qty: 1,
            price: 70_100,
          },
          () => {},
          undefined,
          undefined,
          {
            capability: AUTOPILOT_SUBMIT_CAPABILITY,
            account: h.account,
            day: TEST_DAY_ISO,
            signalKey: computeAutopilotSignalKey({
              account: h.account,
              day: TEST_DAY_ISO,
              code: '005930',
              intent: 'entry',
              signalBucket: 'buy-strict-8s-in-broker',
            }),
            intent: 'entry',
            assetKind: 'stock',
            policy: cfg.policy,
            expectedPolicyRevision: cfg.revision,
            exchangeNotice: {
              date: TEST_DAY_ISO,
              open: '09:00',
              close: '15:30',
              source: 'krx-calendar',
            },
          },
        ),
      (err: unknown) =>
        err instanceof KisNotSent && err.message === '현재가 수신 시각이 8초 유효기간을 초과했습니다.',
    );
    assert.equal(h.submittedOrders.length, 1);
  } finally {
    h.cleanup();
  }
});

test('통합 회귀(PaperAutopilot + PR #431): 000660 1주 보유(1,270,500원 500원 중간가 + quote 3.5s 지연 + 단가 > 100만원 한도) 익절 청산이 1차 시도에서 즉시 접수되고 stopped·liquidation·halted·shadow에서는 실주문 0건을 유지한다', async (t) => {
  const h = createIssue433Harness(t);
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
        sha256: 'c'.repeat(64),
        collectedAt: '2026-12-09T08:00:00.000Z',
        rows: [
          {
            code: '000660',
            isin: 'KR7000660001',
            name: 'SK하이닉스',
            exchange: 'KOSPI',
            kind: 'stock',
            group: 'ST',
            sector: '전기·전자',
            tradingHalted: false,
            liquidation: false,
          },
        ],
      },
    ]);
    const bars = buildDailyBars('000660', TEST_DAY_COMPACT, 1_150_000, 75);
    h.store.saveMorningScanSymbol('000660', bars.at(-1)!.date, 'cal-433', 'passed', bars);
    h.store.update((s) => {
      s.risk.maxOrder = 1_000_000;
      s.risk.maxPosition = 3_000_000;
    });

    // 실운영 장애 조건 동시 주입: 1,270,500원(500원 중간가) + orderbook 조회 3,500ms 지연(> 2s) + 1주 단가 > 1,000,000원 한도
    h.mockState.quote.price = 1_270_500;
    h.mockState.quote.tickSize = 1_000;
    h.mockState.orderbookDelayMs = 3_500;
    h.mockState.positions = [
      {
        pdno: '000660',
        prdt_name: 'SK하이닉스',
        hldg_qty: '1',
        ord_psbl_qty: '1',
        pchs_avg_pric: '1150000',
        prpr: '1270500',
      },
    ];

    const emitMidpointWsTick = async (volume: number, hms: string) => {
      const sock = h.sockets.at(-1)!;
      sock.frame(buildWsPriceFrame('000660', 1_270_500, volume, hms, TEST_DAY_COMPACT));
      await autopilot.flushQueue();
    };

    // 1) shadow 모드: 500원 중간가 + 3.5s 지연 조건에서도 실주문 0건, shadow_signal만 기록
    const cfg0 = h.store.autopilotConfig();
    autopilot.updatePolicy({
      expectedRevision: cfg0.revision,
      policy: { executionMode: 'shadow' },
    });
    await autopilot.arm({ adoptExistingHoldings: ['000660'] });
    const shadowSock = h.sockets.at(-1)!;
    shadowSock.emit('open');
    shadowSock.acknowledgeAll(['000660'], TEST_HTS_ID);
    await new Promise((r) => setImmediate(r));
    await autopilot.flushQueue();

    await emitMidpointWsTick(600_100, '145600');
    assert.equal(h.submittedOrders.length, 0);
    assert.ok(
      h.store
        .autopilotEvents(h.account)
        .some((e) => e.kind === 'shadow_signal' && e.code === '000660'),
    );
    await autopilot.disarm({ reason: 'switch-to-live-paper' });

    // 2) live_paper 모드 + 비정상 거래 상태(stopped / liquidation true·undefined / halted)에서 각각 실주문 0건 확인
    const cfg1 = h.store.autopilotConfig();
    autopilot.updatePolicy({
      expectedRevision: cfg1.revision,
      policy: { executionMode: 'live_paper' },
    });
    await autopilot.arm({ adoptExistingHoldings: ['000660'] });
    const liveSock = h.sockets.at(-1)!;
    liveSock.emit('open');
    liveSock.acknowledgeAll(['000660'], TEST_HTS_ID);
    await new Promise((r) => setImmediate(r));
    await autopilot.flushQueue();

    // 2-a) 거래정지(quote.stopped = true) → 실주문 0건
    h.mockState.quote.stopped = true;
    await emitMidpointWsTick(600_200, '145600');
    assert.equal(h.submittedOrders.length, 0);
    h.mockState.quote.stopped = false;

    // 2-b) 정리매매(quote.liquidation = true 및 undefined) → 실주문 0건
    h.mockState.quote.liquidation = true;
    h.advanceMs(1_000);
    await emitMidpointWsTick(600_300, '145604');
    assert.equal(h.submittedOrders.length, 0);

    h.mockState.quote.liquidation = undefined;
    h.advanceMs(1_000);
    await emitMidpointWsTick(600_400, '145609');
    assert.equal(h.submittedOrders.length, 0);
    h.mockState.quote.liquidation = false;

    // 2-c) 전역 긴급정지(risk.halted = true) → 실주문 0건
    h.store.update((s) => {
      s.risk.halted = true;
    });
    h.advanceMs(1_000);
    await emitMidpointWsTick(600_500, '145614');
    assert.equal(h.submittedOrders.length, 0);
    h.store.update((s) => {
      s.risk.halted = false;
    });

    // 3) 정상 거래 상태에서 1,270,500원 중간가 WS 틱 수신 + quote→orderbook 3.5초 지연 → 1차 시도에 즉시 1주 @ 1,270,000원 지정가 매도 접수!
    h.advanceMs(1_000);
    const curHms = new Date(h.now() + 9 * 3_600_000).toISOString().slice(11, 19).replaceAll(':', '');
    await emitMidpointWsTick(600_600, curHms);

    assert.equal(h.submittedOrders.length, 1);
    assert.equal(h.submittedOrders[0]!.tr, 'VTTC0011U');
    assert.equal(h.submittedOrders[0]!.body.PDNO, '000660');
    assert.equal(h.submittedOrders[0]!.body.ORD_DVSN, '00');
    assert.equal(h.submittedOrders[0]!.body.ORD_QTY, '1');
    assert.equal(h.submittedOrders[0]!.body.ORD_UNPR, '1270000');

    const events = h.store.autopilotEvents(h.account);
    assert.ok(
      events.some(
        (e) =>
          e.kind === 'order_submitted' &&
          e.code === '000660' &&
          e.detail.includes(SINGLE_SHARE_LIQUIDATION_CAP_EXEMPTION_NOTE),
      ),
    );
    assert.equal(
      events.some(
        (e) =>
          e.kind === 'order_blocked' &&
          (e.detail.includes('KRX 호가단위') || e.detail.includes('유효기간을 초과')),
      ),
      false,
    );
  } finally {
    autopilot.close();
    h.cleanup();
  }
});

test('이슈 #437: planAutopilotSellOrder는 displayedBidQty < 1(NO_ELIGIBLE_BID_DEPTH) 및 비정수/NaN 산출 수량(INVALID_TARGET_QTY)을 직접 Fail-Closed로 차단한다', (t) => {
  syncClock(t, TEST_NOW_MS);
  const risk: Risk = {
    maxOrder: 1_000_000,
    maxPosition: 3_000_000,
    dailyLoss: 300_000,
    halted: false,
  };
  const midQuote = makeQuote(TEST_NOW_MS, {
    price: 400_000,
    tickSize: 500,
    lower: 280_000,
    upper: 520_000,
  });

  // 1) 호가 검증 이후 호가 깊이 합산 단계에서 유효 매수 호가가 비어 있으면(displayedBidQty === 0 < 1) NO_ELIGIBLE_BID_DEPTH 반환
  let emptyBidsReads = 0;
  const validBids = [{ level: 1, price: 400_000, qty: 10 }];
  const emptyOnDepthBook = {
    ...makeOrderbook(TEST_NOW_MS, {
      asks: [{ level: 1, price: 400_500, qty: 10 }],
      bids: validBids,
    }),
    get bids() {
      emptyBidsReads += 1;
      // validateOrderbookForExecution 내부 3회(length, bids[0], 루프) 통과 후 깊이 필터링에서 빈 배열 반환
      return emptyBidsReads <= 4 ? validBids : [];
    },
  } as KisOrderbook;

  const noDepthRes = planAutopilotSellOrder({
    code: '000660',
    kind: 'stock',
    intent: 'rule_exit',
    policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
    risk,
    quote: midQuote,
    orderbook: emptyOnDepthBook,
    nowMs: TEST_NOW_MS,
    sellableQty: 2,
  });
  assert.equal(noDepthRes.ok, false);
  if (!noDepthRes.ok) {
    assert.equal(noDepthRes.reasonCode, 'NO_ELIGIBLE_BID_DEPTH');
  }

  // 2) 산출 수량(targetQty)이 비정수(1.5) 또는 NaN으로 오염될 경우 INVALID_TARGET_QTY로 즉시 차단(단주 미만/비정수 발주 원천 봉쇄)
  for (const corruptedDepthQty of [1.5, Number.NaN]) {
    let qtyReads = 0;
    const dynamicBidLevel = {
      level: 1,
      price: 400_000,
      get qty() {
        qtyReads += 1;
        // validateOrderbookForExecution(bid1.qty, row.qty*2) 및 filter(l.qty > 0) 통과 후 reduce 합산 시 오염값 주입
        return qtyReads <= 4 ? 10 : corruptedDepthQty;
      },
    };
    const corruptedDepthBook = makeOrderbook(TEST_NOW_MS, {
      asks: [{ level: 1, price: 400_500, qty: 10 }],
      bids: [dynamicBidLevel],
    });

    const invalidTargetRes = planAutopilotSellOrder({
      code: '000660',
      kind: 'stock',
      intent: 'take_profit_exit',
      policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
      risk,
      quote: midQuote,
      orderbook: corruptedDepthBook,
      nowMs: TEST_NOW_MS,
      sellableQty: 3,
    });
    assert.equal(invalidTargetRes.ok, false);
    if (!invalidTargetRes.ok) {
      assert.equal(invalidTargetRes.reasonCode, 'INVALID_TARGET_QTY');
      assert.equal(
        invalidTargetRes.reason,
        '산출된 청산 주문 수량이 1주 미만이어서 자율 매도를 보류합니다.',
      );
    }
  }
});
