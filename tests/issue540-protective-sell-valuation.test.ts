import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { isKrxTradingDay } from '../shared/krx-calendar.ts';
import type { StoredBar } from '../shared/market-data.ts';
import type { KisOrderbook, KisQuote, Risk } from '../shared/model.ts';
import {
  DEFAULT_PAPER_AUTOPILOT_POLICY,
  paperAutopilotSnapshotSchema,
} from '../shared/paper-autopilot.ts';
import {
  MAX_BUY_QUOTE_AGE_MS,
  MAX_SELL_QUOTE_AGE_MS,
  SINGLE_SHARE_LIQUIDATION_CAP_EXEMPTION_NOTE,
  computeAutopilotSignalKey,
  inspectProtectiveOrderbook,
  planAutopilotBuyOrder,
  planAutopilotSellOrder,
  resolveProtectiveMarketSellCaps,
  resolveProtectiveMarketSellValuationPrice,
} from '../server/autopilot/execution-planner.ts';
import { PaperAutopilot } from '../server/autopilot/service.ts';
import { KisClient, KisNotSent } from '../server/kis.ts';
import { MarketData } from '../server/market-data.ts';
import { MarketDataSync } from '../server/market-sync.ts';
import {
  AUTOPILOT_SUBMIT_CAPABILITY,
  PaperBroker,
  PaperLocalRejectedError,
  type AutopilotSignalCheckContext,
  type AutopilotSubmitContext,
} from '../server/paper.ts';
import {
  Realtime,
  assertPaperKisWsEndpoint,
  type SocketFactory,
} from '../server/realtime.ts';
import { Store } from '../server/store.ts';
import { strategyContractSchema } from '../server/strategy-contract.ts';

const TEST_DAY_ISO = '2026-12-24';
const TEST_DAY_COMPACT = '20261224';
const TEST_NOW_MS = Date.parse('2026-12-24T14:06:26+09:00');

const mockedDateTimers = new WeakSet<TestContext['mock']['timers']>();

function syncClock(t: TestContext, nowMs: number) {
  if (!mockedDateTimers.has(t.mock.timers)) {
    t.mock.timers.enable({ apis: ['Date'], now: nowMs });
    mockedDateTimers.add(t.mock.timers);
  } else {
    t.mock.timers.setTime(nowMs);
  }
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

function buildDailyBars(
  code: string,
  endDayCompact: string,
  closePrice: number,
  count = 75,
): StoredBar[] {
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
    bars.push({
      code,
      date: dates[i],
      open: closePrice - 2_000,
      high: closePrice + 3_000,
      low: closePrice - 3_000,
      close: closePrice,
      volume: 500_000,
      adjustment: 'raw',
      source: 'kis-rest',
      collectedAt: '2026-12-23T10:00:00.000Z',
    });
  }
  return bars;
}

function makeSamyangQuote(nowMs: number, overrides?: Partial<KisQuote>): KisQuote {
  return {
    code: '003230',
    price: 1_083_000,
    change: -55_000,
    upper: 1_479_000,
    lower: 797_000,
    tickSize: 1_000,
    stopped: false,
    liquidation: false,
    receivedAt: new Date(nowMs).toISOString(),
    ...overrides,
  };
}

function makeOrderbook(
  code: string,
  nowMs: number,
  bid1: number,
  ask1: number,
  qty = 10,
): KisOrderbook {
  const tick = 1_000;
  return {
    code,
    asprTime: '140626',
    observedAt: new Date(nowMs).toISOString(),
    asks: [
      { level: 1, price: ask1, qty },
      { level: 2, price: ask1 + tick, qty },
    ],
    bids: [
      { level: 1, price: bid1, qty },
      { level: 2, price: Math.max(tick, bid1 - tick), qty },
    ],
    totalAskQty: qty * 2,
    totalBidQty: qty * 2,
  };
}

function createIssue540Harness(t: TestContext, initialNow = TEST_NOW_MS) {
  let nowMs = initialNow;
  syncClock(t, nowMs);
  const store = new Store(':memory:');
  const submittedOrders: Array<{ tr: string | null; body: Record<string, string> }> = [];

  const mockState = {
    cash: 15_000_000,
    totalEquity: 20_000_000,
    positions: [
      {
        pdno: '003230',
        prdt_name: '삼양식품',
        hldg_qty: '2',
        ord_psbl_qty: '2',
        pchs_avg_pric: '1123000',
        prpr: '1083000',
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
    quoteByCode: new Map<
      string,
      {
        price: number | string;
        upper: number | string;
        lower: number | string;
        tickSize: number | string;
        stopped: boolean;
        liquidation: boolean;
      }
    >([
      [
        '003230',
        {
          price: 1_083_000,
          upper: 1_479_000,
          lower: 797_000,
          tickSize: 1_000,
          stopped: false,
          liquidation: false,
        },
      ],
    ]),
    orderbookByCode: new Map<
      string,
      {
        asks: Array<{ price: number; qty: number }>;
        bids: Array<{ price: number; qty: number }>;
      }
    >([
      [
        '003230',
        {
          asks: [
            { price: 1_084_000, qty: 15 },
            { price: 1_085_000, qty: 15 },
          ],
          bids: [
            { price: 1_083_000, qty: 15 },
            { price: 1_082_000, qty: 15 },
          ],
        },
      ],
    ]),
    buyingPowerQty: 10,
    buyingPowerCash: 15_000_000,
    onQuoteRequest: undefined as undefined | ((code: string, callIndex: number) => void),
    quoteCallCount: 0,
  };

  const transport: typeof fetch = async (input, init) => {
    const parsedUrl = new URL(String(input));
    const pathname = parsedUrl.pathname;
    const headers = new Headers(init?.headers);
    const tr = headers.get('tr_id');

    if (pathname === '/oauth2/tokenP') {
      return Response.json({ access_token: 'MOCK_TOKEN_540', expires_in: 86_400 });
    }
    if (pathname === '/oauth2/Approval') {
      return Response.json({ approval_key: 'MOCK_APPROVAL_540' });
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
      const code = parsedUrl.searchParams.get('FID_INPUT_ISCD') ?? '003230';
      mockState.quoteCallCount += 1;
      mockState.onQuoteRequest?.(code, mockState.quoteCallCount);
      const q = mockState.quoteByCode.get(code) ?? mockState.quoteByCode.get('003230')!;
      return Response.json({
        rt_cd: '0',
        output: {
          stck_prpr: String(q.price),
          prdy_ctrt: '-4.83',
          stck_mxpr: String(q.upper),
          stck_llam: String(q.lower),
          aspr_unit: String(q.tickSize),
          temp_stop_yn: q.stopped ? 'Y' : 'N',
          acml_vol: '300000',
          bstp_kor_isnm: '음식료·담배',
          sltr_yn: q.liquidation ? 'Y' : 'N',
          stck_shrn_iscd: code,
        },
      });
    }
    if (pathname.endsWith('/inquire-asking-price-exp-ccn')) {
      const code = parsedUrl.searchParams.get('FID_INPUT_ISCD') ?? '003230';
      const book = mockState.orderbookByCode.get(code) ?? { asks: [], bids: [] };
      const output1: Record<string, string> = { aspr_acpt_hour: '140626' };
      for (let i = 1; i <= 10; i++) {
        const ask = book.asks[i - 1];
        const bid = book.bids[i - 1];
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
      const odno = `0054000${submittedOrders.length}`.slice(-8);
      mockState.brokerOrders.push({
        odno,
        ord_dt: TEST_DAY_COMPACT,
        pdno: rawBody.PDNO,
        prdt_name: '삼양식품',
        sll_buy_dvsn_cd: tr === 'VTTC0012U' ? '02' : '01',
        ord_qty: rawBody.ORD_QTY,
        ord_unpr: rawBody.ORD_UNPR,
        ord_dvsn_cd: rawBody.ORD_DVSN,
        tot_ccld_qty: '0',
        rmn_qty: rawBody.ORD_QTY,
        cncl_yn: 'N',
        ord_gno_brno: '00950',
      });
      return Response.json({
        rt_cd: '0',
        output: { ODNO: odno, KRX_FWDG_ORD_ORGNO: '00950' },
      });
    }
    throw new Error(`Unexpected mock KIS endpoint: ${pathname}`);
  };

  const kis = new KisClient(
    {
      key: 'TEST_KEY_540',
      secret: 'TEST_SECRET_540',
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
    cash: 15_000_000,
    equity: 20_000_000,
    holdings: [],
    conclusion: '개장 전 기준자산 시드',
    exposureComplete: true,
    universe: 1,
    evaluated: 1,
    watch: [],
    candidates: [],
    retainedCash: 15_000_000,
    dailyLoss: 300_000,
    indicators: [],
    news: [],
    gaps: [],
    approvalBlocked: false,
    approvalBlockReasons: [],
    approvedAt: null,
  });

  const seedManagedHolding = (params: {
    code?: string;
    name?: string;
    qty: number;
    avgPrice?: number;
    currentPrice?: number;
    effectiveStopPrice?: number;
  }) => {
    const code = params.code ?? '003230';
    const name = params.name ?? '삼양식품';
    const avgPrice = params.avgPrice ?? 1_123_000;
    const currentPrice = params.currentPrice ?? 1_083_000;
    const effectiveStopPrice = params.effectiveStopPrice ?? 1_083_695;
    const nowIso = new Date(nowMs).toISOString();
    if (params.qty <= 0) {
      mockState.positions = [];
      store.setPositionOwnerQty(account, code, 'autopilot', 0, nowIso);
      store.setPositionOwnerQty(account, code, 'manual', 0, nowIso);
      return;
    }
    mockState.positions = [
      {
        pdno: code,
        prdt_name: name,
        hldg_qty: String(params.qty),
        ord_psbl_qty: String(params.qty),
        pchs_avg_pric: String(avgPrice),
        prpr: String(currentPrice),
      },
    ];
    store.saveAutopilotPosition(account, {
      code,
      name,
      kind: 'stock',
      qty: params.qty,
      sellableQty: params.qty,
      averagePrice: avgPrice,
      currentPrice,
      highestPrice: avgPrice,
      atrValue: 48_000,
      stopLossPrice: effectiveStopPrice,
      chandelierStopPrice: null,
      effectiveStopPrice,
      takeProfitPrice: Math.round(avgPrice * 1.08),
      distanceToStopPct: ((currentPrice - effectiveStopPrice) / effectiveStopPrice) * 100,
      entryDay: TEST_DAY_ISO,
      carriedOver: false,
      managedByAutopilot: true,
      managedQty: params.qty,
      updatedAt: nowIso,
    });
  };

  const makeSubmitContext = (
    intent: AutopilotSubmitContext['intent'],
    bucket: string,
    managedSellCap: number,
    extra?: Partial<AutopilotSubmitContext>,
  ): AutopilotSubmitContext => {
    const cfg = store.autopilotConfig();
    return {
      capability: AUTOPILOT_SUBMIT_CAPABILITY,
      account,
      day: TEST_DAY_ISO,
      signalKey: computeAutopilotSignalKey({
        account,
        day: TEST_DAY_ISO,
        code: '003230',
        intent,
        signalBucket: bucket,
      }),
      intent,
      assetKind: 'stock',
      policy: cfg.policy,
      expectedPolicyRevision: cfg.revision,
      managedSellCap,
      baselineSellFills:
        store.autopilotPositionTracking(account, '003230')?.sellFills ??
        store.computeSymbolOrderFillSnapshot(account, '003230').sellFills,
      exchangeNotice: {
        date: TEST_DAY_ISO,
        open: '09:00',
        close: '15:30',
        source: 'krx-calendar',
      },
      ...extra,
    };
  };

  const connect = ((url: string) => {
    assertPaperKisWsEndpoint(url);
    return new FakeWsSocket();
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
    makeSubmitContext,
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
// 0. 공유 순수 헬퍼 단위 검증 (resolveProtectiveMarketSellValuationPrice · Caps)
// ============================================================================

test('resolveProtectiveMarketSellValuationPrice & resolveProtectiveMarketSellCaps: 정상·호가우선·폴백·NaN 차단 및 risk.maxPosition 클램프를 보장한다', () => {
  const quote = makeSamyangQuote(TEST_NOW_MS);

  // 1) validBid1 미전달 시 quote.price 채택
  assert.deepEqual(resolveProtectiveMarketSellValuationPrice(quote, undefined), {
    valuationPrice: 1_083_000,
    source: 'quote_price',
  });

  // 2) validBid1 > quote.price 이면 bid1 채택, validBid1 <= quote.price 이면 quote_price 채택
  assert.deepEqual(resolveProtectiveMarketSellValuationPrice(quote, 1_085_000), {
    valuationPrice: 1_085_000,
    source: 'bid1',
  });
  assert.deepEqual(resolveProtectiveMarketSellValuationPrice(quote, 1_083_000), {
    valuationPrice: 1_083_000,
    source: 'quote_price',
  });
  assert.deepEqual(resolveProtectiveMarketSellValuationPrice(quote, 1_082_000), {
    valuationPrice: 1_083_000,
    source: 'quote_price',
  });

  // 3) 명시 전달된 validBid1 비정상(0, NaN, 비정수, 하한 미만, 상한 초과) → quote.upper 폴백
  for (const badBid of [0, -1000, Number.NaN, 1_083_000.5, 796_000, 1_480_000]) {
    assert.deepEqual(resolveProtectiveMarketSellValuationPrice(quote, badBid), {
      valuationPrice: 1_479_000,
      source: 'upper_fallback',
    });
  }

  // 4) quote.price 비정상 또는 역전 밴드이되 quote.upper가 유효하면 quote.upper 폴백
  for (const badQuote of [
    { ...quote, price: 0 },
    { ...quote, price: Number.NaN },
    { ...quote, price: 1_083_000.25 },
    { ...quote, price: 700_000 },
    { ...quote, price: 1_500_000 },
    { ...quote, lower: 1_500_000, price: 1_490_000, upper: 1_479_000 },
  ]) {
    assert.deepEqual(resolveProtectiveMarketSellValuationPrice(badQuote, 1_084_000), {
      valuationPrice: 1_479_000,
      source: 'upper_fallback',
    });
  }

  // 5) quote.upper까지 비정상(0, 음수, NaN, Infinity, 비정수)이면 0이 아닌 NaN 반환
  for (const badUpper of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1_479_000.5]) {
    const res = resolveProtectiveMarketSellValuationPrice(
      { ...quote, price: 0, upper: badUpper },
      undefined,
    );
    assert.equal(Number.isNaN(res.valuationPrice), true);
    assert.equal(res.source, 'upper_fallback');
  }

  // 6) 보호매도 한도 산출: risk.maxPosition 우회 차단 확인
  const caps = resolveProtectiveMarketSellCaps(
    { maxOrderAmount: 2_500_000, maxPositionAmount: 8_000_000 },
    { maxOrder: 5_000_000, maxPosition: 3_500_000 },
  );
  assert.deepEqual(caps, {
    effectiveMaxOrder: 2_500_000,
    effectiveMaxPosition: 3_500_000,
    effectiveProtectiveMaxOrder: 3_500_000,
    globalUpperOrderCap: 5_000_000,
  });

  // 7) inspectProtectiveOrderbook 단일 호가 분류: 정상 비교차 · 잠김/결측 · 양측/단측 밴드 이탈 · 만료 폴백
  const freshValidBook = makeOrderbook('003230', TEST_NOW_MS, 1_085_000, 1_086_000, 12);
  assert.deepEqual(
    inspectProtectiveOrderbook({
      code: '003230',
      quote,
      orderbook: freshValidBook,
      nowMs: TEST_NOW_MS,
      fallbackBestBid1: 1_083_000,
    }),
    {
      valuationBid1Input: 1_085_000,
      validBestBid1: 1_085_000,
      validBestMidPrice: 1_085_500,
    },
  );
  // 정규 밴드 내 잠김/교차 또는 잔량 0/한쪽 결측은 undefined(quote_price)
  assert.deepEqual(
    inspectProtectiveOrderbook({
      code: '003230',
      quote,
      orderbook: makeOrderbook('003230', TEST_NOW_MS, 1_085_000, 1_085_000, 12),
      nowMs: TEST_NOW_MS,
      fallbackBestBid1: 1_100_000,
    }),
    { valuationBid1Input: undefined },
  );
  assert.deepEqual(
    inspectProtectiveOrderbook({
      code: '003230',
      quote,
      orderbook: { ...freshValidBook, asks: [] },
      nowMs: TEST_NOW_MS,
    }),
    { valuationBid1Input: undefined },
  );
  // 양측 또는 단측이라도 가격제한폭을 이탈한 최우선 호가는 NaN -> upper_fallback
  for (const outOfBandBook of [
    makeOrderbook('003230', TEST_NOW_MS, 1_480_000, 1_481_000, 10),
    { ...freshValidBook, asks: [], bids: [{ level: 1, price: 1_480_000, qty: 10 }] },
    { ...freshValidBook, bids: [], asks: [{ level: 1, price: 796_000, qty: 10 }] },
  ]) {
    const inspected = inspectProtectiveOrderbook({
      code: '003230',
      quote,
      orderbook: outOfBandBook,
      nowMs: TEST_NOW_MS,
    });
    assert.equal(Number.isNaN(inspected.valuationBid1Input), true);
    assert.deepEqual(
      resolveProtectiveMarketSellValuationPrice(quote, inspected.valuationBid1Input),
      { valuationPrice: 1_479_000, source: 'upper_fallback' },
    );
  }
  // 만료(>2s) 또는 타 종목 호가는 fallbackBestBid1 유지
  assert.deepEqual(
    inspectProtectiveOrderbook({
      code: '003230',
      quote,
      orderbook: freshValidBook,
      nowMs: TEST_NOW_MS + 2_500,
      fallbackBestBid1: 1_084_000,
    }),
    { valuationBid1Input: 1_084_000 },
  );
});

// ============================================================================
// 1. 시나리오 1: 003230(삼양식품) 2026-12-24 실측 픽스처 2주 일괄 청산
// ============================================================================

test('시나리오 1 (003230 실측 픽스처): lastClose 1,138,000 · upper 1,479,000 · price 1,083,000 · 2주 보유 시 플래너와 브로커 전 구간에서 2주 1회 시장가 일괄 청산된다', async (t) => {
  const h = createIssue540Harness(t);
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
        sha256: 'd'.repeat(64),
        collectedAt: '2026-12-23T08:00:00.000Z',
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
            code: '003230',
            isin: 'KR7003230000',
            name: '삼양식품',
            exchange: 'KOSPI',
            kind: 'stock',
            group: 'ST',
            sector: '음식료·담배',
            tradingHalted: false,
            liquidation: false,
          },
        ],
      },
    ]);
    for (const [code, close] of [
      ['069500', 80_000],
      ['003230', 1_138_000],
    ] as const) {
      const bars = buildDailyBars(code, TEST_DAY_COMPACT, close, 75);
      h.store.saveMorningScanSymbol(code, bars.at(-1)!.date, 'cal-540', 'passed', bars);
    }

    h.store.update((s) => {
      s.risk.maxOrder = 5_000_000;
      s.risk.maxPosition = 10_000_000;
    });
    const initCfg = h.store.autopilotConfig();
    autopilot.updatePolicy({
      expectedRevision: initCfg.revision,
      policy: {
        executionMode: 'live_paper',
        maxOrderAmount: 2_500_000,
        maxPositionAmount: 5_000_000,
        useChandelierTrail: false,
        stopLossPct: 3.5,
      },
    });

    // 1) 스냅샷 effectiveLimits 하위 호환 스키마(z.strictObject) 불변 검증
    const snapBefore = paperAutopilotSnapshotSchema.parse(autopilot.snapshot());
    assert.equal(snapBefore.effectiveLimits.maxOrderAmount, 2_500_000);
    assert.equal(snapBefore.effectiveLimits.maxPositionAmount, 5_000_000);

    // 2) planAutopilotSellOrder 직접 검증 (무호가 상태에서도 quote_price 기준 2주 전량 청산)
    const cfg = h.store.autopilotConfig();
    const quote = makeSamyangQuote(h.now());
    const plan = planAutopilotSellOrder({
      code: '003230',
      kind: 'stock',
      intent: 'protective_exit',
      policy: cfg.policy,
      risk: h.store.read().risk,
      quote,
      nowMs: h.now(),
      sellableQty: 2,
    });
    assert.equal(plan.ok, true);
    if (plan.ok) {
      assert.equal(plan.order.qty, 2);
      assert.equal('orderType' in plan.order ? plan.order.orderType : undefined, 'market');
      assert.equal(plan.order.price, 0);
      assert.equal(plan.valuationPrice, 1_083_000);
      assert.equal(plan.tranche, false);
      assert.equal(plan.remainingAfterOrder, 0);
      assert.equal(plan.singleShareLiquidationOverride, undefined);
      assert.match(plan.reason, /quote_price/);
      assert.match(plan.reason, /5000000/);
      assert.equal(plan.reason.includes(SINGLE_SHARE_LIQUIDATION_CAP_EXEMPTION_NOTE), false);
    }

    // 3) PaperAutopilot -> PaperBroker.submit 통합 실행: 2주 단일 시장가 주문 접수 및 reservedAmount 정합성
    await autopilot.arm({ adoptExistingHoldings: ['003230'] });
    await autopilot.runDefensePollOnce();
    await autopilot.flushQueue();

    assert.equal(h.submittedOrders.length, 1);
    assert.equal(h.submittedOrders[0]!.tr, 'VTTC0011U');
    assert.equal(h.submittedOrders[0]!.body.PDNO, '003230');
    assert.equal(h.submittedOrders[0]!.body.ORD_DVSN, '01');
    assert.equal(h.submittedOrders[0]!.body.ORD_QTY, '2');

    const localOrders = h.store.paperOrders();
    assert.equal(localOrders.length, 1);
    assert.equal(localOrders[0]!.status, 'accepted');
    assert.equal(localOrders[0]!.qty, 2);
    assert.equal(
      localOrders[0]!.message.includes(SINGLE_SHARE_LIQUIDATION_CAP_EXEMPTION_NOTE),
      false,
    );

    const claims = h.store.autopilotClaimsByRequestId(h.account);
    const claim = claims.get(localOrders[0]!.requestId);
    assert.ok(claim);
    assert.equal(claim.reservedAmount, 2_166_000);

    const submittedEvent = h.store
      .autopilotEvents(h.account)
      .find((e) => e.kind === 'order_submitted' && e.code === '003230');
    assert.ok(submittedEvent);
    assert.match(submittedEvent.detail, /2주/);
    assert.match(submittedEvent.detail, /quote_price/);
    assert.match(submittedEvent.detail, /5000000/);
    assert.equal(
      submittedEvent.detail.includes(SINGLE_SHARE_LIQUIDATION_CAP_EXEMPTION_NOTE),
      false,
    );
  } finally {
    autopilot.close();
    h.cleanup();
  }
});

// ============================================================================
// 2. 시나리오 2: 2.5M~5.0M 분할진입/추적손절 1회 청산 & risk.maxPosition 클램프
// ============================================================================

test('시나리오 2: 2.5M~5.0M 보유 포지션은 effectiveProtectiveMaxOrder까지 1회 일괄 청산하되 risk.maxPosition 클램프를 우회하지 못한다', async (t) => {
  const h = createIssue540Harness(t);
  try {
    h.store.update((s) => {
      s.risk.maxOrder = 5_000_000;
      s.risk.maxPosition = 10_000_000;
    });
    const initCfg = h.store.autopilotConfig();
    h.store.updateAutopilotPolicy(initCfg.revision, {
      maxOrderAmount: 2_500_000,
      maxPositionAmount: 5_000_000,
    });

    // 1) 4주 @ 1,084,000원 = 4,336,000원 (<= 5M), 상한가 1,240,000원 × 4 = 4,960,000원 (<= 5M) → 4주 1회 청산
    h.mockState.quoteByCode.set('003230', {
      price: 1_084_000,
      upper: 1_240_000,
      lower: 740_000,
      tickSize: 1_000,
      stopped: false,
      liquidation: false,
    });
    h.seedManagedHolding({
      qty: 4,
      avgPrice: 950_000,
      currentPrice: 1_084_000,
      effectiveStopPrice: 1_090_000,
    });

    const cfg1 = h.store.autopilotConfig();
    const plan4 = planAutopilotSellOrder({
      code: '003230',
      kind: 'stock',
      intent: 'protective_exit',
      policy: cfg1.policy,
      risk: h.store.read().risk,
      quote: makeSamyangQuote(h.now(), { price: 1_084_000, upper: 1_240_000, lower: 740_000 }),
      nowMs: h.now(),
      sellableQty: 4,
    });
    assert.equal(plan4.ok, true);
    if (plan4.ok) {
      assert.equal(plan4.order.qty, 4);
      assert.equal(plan4.tranche, false);
      assert.equal(plan4.singleShareLiquidationOverride, undefined);
    }

    const order4 = await h.paper.submit(
      {
        requestId: randomUUID(),
        code: '003230',
        side: 'sell',
        qty: 4,
        price: 0,
        orderType: 'market',
      },
      () => {},
      undefined,
      undefined,
      h.makeSubmitContext('protective_exit', 'trail-4-shares', 4),
    );
    assert.equal(order4.status, 'accepted');
    assert.equal(order4.qty, 4);
    assert.equal(
      h.store.autopilotClaimsByRequestId(h.account).get(order4.requestId)?.reservedAmount,
      4_336_000,
    );

    // 체결 정리 후 risk.maxPosition = 3,500,000원 클램프 검증 (policy.maxPositionAmount = 8,000,000이어도 3.5M로 제한)
    h.mockState.brokerOrders[0]!.tot_ccld_qty = '4';
    h.mockState.brokerOrders[0]!.rmn_qty = '0';
    h.seedManagedHolding({
      qty: 4,
      avgPrice: 1_050_000,
      currentPrice: 1_000_000,
      effectiveStopPrice: 1_010_000,
    });
    await h.paper.refresh(true);
    h.mockState.quoteByCode.set('003230', {
      price: 1_000_000,
      upper: 1_200_000,
      lower: 700_000,
      tickSize: 1_000,
      stopped: false,
      liquidation: false,
    });

    h.store.update((s) => {
      s.risk.maxOrder = 5_000_000;
      s.risk.maxPosition = 3_500_000;
    });
    const cfgBeforeClamp = h.store.autopilotConfig();
    h.store.updateAutopilotPolicy(cfgBeforeClamp.revision, {
      maxOrderAmount: 2_000_000,
      maxPositionAmount: 8_000_000,
    });

    const cfgClamped = h.store.autopilotConfig();
    const clampedPlan = planAutopilotSellOrder({
      code: '003230',
      kind: 'stock',
      intent: 'protective_exit',
      policy: cfgClamped.policy,
      risk: h.store.read().risk,
      quote: makeSamyangQuote(h.now(), { price: 1_000_000, upper: 1_200_000, lower: 700_000 }),
      nowMs: h.now(),
      sellableQty: 4,
    });
    assert.equal(clampedPlan.ok, true);
    if (clampedPlan.ok) {
      assert.equal(clampedPlan.order.qty, 3);
      assert.equal(clampedPlan.tranche, true);
      assert.equal(clampedPlan.remainingAfterOrder, 1);
    }

    // 브로커에 직접 4주(4,000,000 > effectiveProtectiveMaxOrder 3,500,000) 제출 시 차단
    await assert.rejects(
      () =>
        h.paper.submit(
          {
            requestId: randomUUID(),
            code: '003230',
            side: 'sell',
            qty: 4,
            price: 0,
            orderType: 'market',
          },
          () => {},
          undefined,
          undefined,
          h.makeSubmitContext('protective_exit', 'reject-clamped-4', 4),
        ),
      (err: unknown) => err instanceof KisNotSent,
    );
  } finally {
    h.cleanup();
  }
});

// ============================================================================
// 3. 시나리오 3: quote.upper * qty > risk.maxOrder 이중 상한 분할 경계
// ============================================================================

test('시나리오 3 (이중 상한): 현재가 240만·상한가 300만·2주·risk.maxOrder 500만이면 정책 평가(480만<=500만)를 통과해도 전역 상한가(600만>500만) 가드로 1/2주 분할하며 브로커 qty=2 직접 제출을 차단한다', async (t) => {
  const h = createIssue540Harness(t);
  try {
    h.store.update((s) => {
      s.risk.maxOrder = 5_000_000;
      s.risk.maxPosition = 10_000_000;
    });
    const initCfg = h.store.autopilotConfig();
    h.store.updateAutopilotPolicy(initCfg.revision, {
      maxOrderAmount: 2_500_000,
      maxPositionAmount: 5_000_000,
    });
    h.mockState.quoteByCode.set('003230', {
      price: 2_400_000,
      upper: 3_000_000,
      lower: 1_800_000,
      tickSize: 1_000,
      stopped: false,
      liquidation: false,
    });
    h.seedManagedHolding({
      qty: 2,
      avgPrice: 2_500_000,
      currentPrice: 2_400_000,
      effectiveStopPrice: 2_412_500,
    });

    const cfg = h.store.autopilotConfig();
    const plan = planAutopilotSellOrder({
      code: '003230',
      kind: 'stock',
      intent: 'protective_exit',
      policy: cfg.policy,
      risk: h.store.read().risk,
      quote: makeSamyangQuote(h.now(), {
        price: 2_400_000,
        upper: 3_000_000,
        lower: 1_800_000,
      }),
      nowMs: h.now(),
      sellableQty: 2,
    });
    assert.equal(plan.ok, true);
    if (plan.ok) {
      assert.equal(plan.order.qty, 1);
      assert.equal(plan.tranche, true);
      assert.equal(plan.remainingAfterOrder, 1);
      // 1주(240만 <= 500만 && 상한가 300만 <= 500만)는 정상 한도 이내이므로 1주 예외 플래그 미적용!
      assert.equal(plan.singleShareLiquidationOverride, undefined);
      assert.equal(plan.reason.includes(SINGLE_SHARE_LIQUIDATION_CAP_EXEMPTION_NOTE), false);
    }

    // 브로커 직접 qty=2 제출 차단 (override 미지정 및 강제 주입 모두 차단)
    await assert.rejects(
      () =>
        h.paper.submit(
          {
            requestId: randomUUID(),
            code: '003230',
            side: 'sell',
            qty: 2,
            price: 0,
            orderType: 'market',
          },
          () => {},
          undefined,
          undefined,
          h.makeSubmitContext('protective_exit', 'dual-cap-reject-2', 2),
        ),
      (err: unknown) =>
        err instanceof KisNotSent && /시장가 상한가가 승인 금액을 초과/.test(err.message),
    );
    await assert.rejects(
      () =>
        h.paper.submit(
          {
            requestId: randomUUID(),
            code: '003230',
            side: 'sell',
            qty: 2,
            price: 0,
            orderType: 'market',
          },
          () => {},
          undefined,
          undefined,
          h.makeSubmitContext('protective_exit', 'dual-cap-reject-2-override', 2, {
            singleShareLiquidationOverride: true,
          }),
        ),
      (err: unknown) => err instanceof KisNotSent,
    );

    // qty=1 제출은 override 없이 정상 접수 + 예외 문구 미부착 + reservedAmount === 2,400,000
    const accepted1 = await h.paper.submit(
      {
        requestId: randomUUID(),
        code: '003230',
        side: 'sell',
        qty: 1,
        price: 0,
        orderType: 'market',
      },
      () => {},
      undefined,
      undefined,
      h.makeSubmitContext('protective_exit', 'dual-cap-accept-1', 2),
    );
    assert.equal(accepted1.status, 'accepted');
    assert.equal(accepted1.qty, 1);
    assert.equal(accepted1.message.includes(SINGLE_SHARE_LIQUIDATION_CAP_EXEMPTION_NOTE), false);
    assert.equal(
      h.store.autopilotClaimsByRequestId(h.account).get(accepted1.requestId)?.reservedAmount,
      2_400_000,
    );
  } finally {
    h.cleanup();
  }
});

// ============================================================================
// 4. 시나리오 4: 비정상 시세 / NaN Fail-Closed 및 브로커 신선 호가 우선 재평가
// ============================================================================

test('시나리오 4: 비정상 시세·NaN·역전 밴드 시 1주 예외 분기 유입을 원천 차단(Fail-Closed)하고 브로커는 신선 호가 우선·교차호가 무시·오염 bestBid1 상한가 폴백으로 재평가한다', async (t) => {
  const h = createIssue540Harness(t);
  try {
    h.store.update((s) => {
      s.risk.maxOrder = 5_000_000;
      s.risk.maxPosition = 10_000_000;
    });
    const initCfg = h.store.autopilotConfig();
    h.store.updateAutopilotPolicy(initCfg.revision, {
      maxOrderAmount: 2_500_000,
      maxPositionAmount: 5_000_000,
    });
    h.seedManagedHolding({ qty: 2 });
    const cfg = h.store.autopilotConfig();
    const risk = h.store.read().risk;

    // 1) 플래너: NaN / 0 / 역전 밴드 / upper NaN 시 절대 else(1주 예외) 분기로 빠지지 않고 ok: false 반환
    for (const invalidQuote of [
      makeSamyangQuote(h.now(), { price: 0 }),
      makeSamyangQuote(h.now(), { price: Number.NaN }),
      makeSamyangQuote(h.now(), { upper: Number.NaN }),
      makeSamyangQuote(h.now(), { lower: Number.NaN }),
      makeSamyangQuote(h.now(), { lower: 1_500_000, price: 1_200_000, upper: 1_479_000 }),
    ]) {
      const res = planAutopilotSellOrder({
        code: '003230',
        kind: 'stock',
        intent: 'protective_exit',
        policy: cfg.policy,
        risk,
        quote: invalidQuote,
        nowMs: h.now(),
        sellableQty: 2,
      });
      assert.equal(res.ok, false);
    }

    // 2) 브로커: kis.quote가 price=NaN 또는 역전 밴드를 반환하도록 스텁했을 때 NaN 비교식 우회 없이 즉시 KisNotSent
    const origQuoteFn = h.kis.quote.bind(h.kis);
    const badBrokerQuotes: KisQuote[] = [
      makeSamyangQuote(h.now(), { price: Number.NaN }),
      makeSamyangQuote(h.now(), { price: 0 }),
      makeSamyangQuote(h.now(), { upper: Number.NaN }),
      makeSamyangQuote(h.now(), { lower: 1_500_000, price: 1_480_000, upper: 1_479_000 }),
    ];
    try {
      for (let i = 0; i < badBrokerQuotes.length; i++) {
        const stubbed = badBrokerQuotes[i]!;
        h.kis.quote = async () => stubbed;
        await assert.rejects(
          () =>
            h.paper.submit(
              {
                requestId: randomUUID(),
                code: '003230',
                side: 'sell',
                qty: 1,
                price: 0,
                orderType: 'market',
              },
              () => {},
              undefined,
              undefined,
              h.makeSubmitContext('protective_exit', `nan-quote-${i}`, 2, {
                singleShareLiquidationOverride: true,
              }),
            ),
          (err: unknown) => err instanceof KisNotSent,
        );
      }
    } finally {
      h.kis.quote = origQuoteFn;
    }
    assert.equal(h.submittedOrders.length, 0);

    // 3) 브로커 신선 호가 우선 재평가 (독립 하네스로 선행 실패 preflight의 position_owners 잔류 영향 격리):
    // 3-a) 신선 비교차 호가(bid1=1,100,000 > quote.price=1,083,000)가 캐시에 있으면 플래너 bestBid1(1,083,000) 대신 1,100,000(bid1)으로 평가·예약
    const hBook = createIssue540Harness(t);
    try {
      hBook.store.update((s) => {
        s.risk.maxOrder = 5_000_000;
        s.risk.maxPosition = 10_000_000;
      });
      const initBookCfg = hBook.store.autopilotConfig();
      hBook.store.updateAutopilotPolicy(initBookCfg.revision, {
        maxOrderAmount: 2_500_000,
        maxPositionAmount: 5_000_000,
      });
      hBook.seedManagedHolding({ qty: 3 });
      hBook.mockState.orderbookByCode.set('003230', {
        asks: [{ price: 1_101_000, qty: 10 }],
        bids: [{ price: 1_100_000, qty: 10 }],
      });
      await hBook.kis.orderbook('003230', true);
      let resolvedSource: string | undefined;
      const orderWithFreshBid = await hBook.paper.submit(
        {
          requestId: randomUUID(),
          code: '003230',
          side: 'sell',
          qty: 1,
          price: 0,
          orderType: 'market',
        },
        () => {},
        undefined,
        undefined,
        hBook.makeSubmitContext('protective_exit', 'fresh-bid1-priority', 3, {
          bestBid1: 1_083_000,
          onProtectiveValuationResolved: (meta) => {
            resolvedSource = meta.valuationSource;
          },
        }),
      );
      assert.equal(orderWithFreshBid.status, 'accepted');
      assert.equal(resolvedSource, 'bid1');
      assert.equal(
        hBook.store.autopilotClaimsByRequestId(hBook.account).get(orderWithFreshBid.requestId)
          ?.reservedAmount,
        1_100_000,
      );

      // 체결 정리(3 -> 2주) 후 3-b) 신선 호가가 잠김/교차(ask1 <= bid1)일 때는 플래너 bestBid1(1,120,000)도 무시하고 undefined(quote_price=1,083,000) 적용
      hBook.mockState.brokerOrders.at(-1)!.tot_ccld_qty = '1';
      hBook.mockState.brokerOrders.at(-1)!.rmn_qty = '0';
      hBook.mockState.positions[0]!.hldg_qty = '2';
      hBook.mockState.positions[0]!.ord_psbl_qty = '2';
      await hBook.paper.refresh(true);

      hBook.mockState.orderbookByCode.set('003230', {
        asks: [{ price: 1_120_000, qty: 10 }],
        bids: [{ price: 1_120_000, qty: 10 }],
      });
      await hBook.kis.orderbook('003230', true);
      resolvedSource = undefined;
      const orderWithCrossedBook = await hBook.paper.submit(
        {
          requestId: randomUUID(),
          code: '003230',
          side: 'sell',
          qty: 1,
          price: 0,
          orderType: 'market',
        },
        () => {},
        undefined,
        undefined,
        hBook.makeSubmitContext('protective_exit', 'crossed-book-undefined', 2, {
          bestBid1: 1_120_000,
          onProtectiveValuationResolved: (meta) => {
            resolvedSource = meta.valuationSource;
          },
        }),
      );
      assert.equal(orderWithCrossedBook.status, 'accepted');
      assert.equal(resolvedSource, 'quote_price');
      assert.equal(
        hBook.store.autopilotClaimsByRequestId(hBook.account).get(orderWithCrossedBook.requestId)
          ?.reservedAmount,
        1_083_000,
      );

      // 체결 정리(2 -> 1주) 후 3-c) 신선 호가 만료(>2s) 상태에서 범위 이탈 bestBid1(9,999,999) 전달 시 upper_fallback(1,479,000)으로 폴백
      hBook.mockState.brokerOrders.at(-1)!.tot_ccld_qty = '1';
      hBook.mockState.brokerOrders.at(-1)!.rmn_qty = '0';
      hBook.mockState.positions[0]!.hldg_qty = '1';
      hBook.mockState.positions[0]!.ord_psbl_qty = '1';
      await hBook.paper.refresh(true);
      hBook.advanceMs(3_000);

      resolvedSource = undefined;
      const orderWithFallback = await hBook.paper.submit(
        {
          requestId: randomUUID(),
          code: '003230',
          side: 'sell',
          qty: 1,
          price: 0,
          orderType: 'market',
        },
        () => {},
        undefined,
        undefined,
        hBook.makeSubmitContext('protective_exit', 'invalid-bestbid-upper-fallback', 1, {
          bestBid1: 9_999_999,
          onProtectiveValuationResolved: (meta) => {
            resolvedSource = meta.valuationSource;
          },
        }),
      );
      assert.equal(orderWithFallback.status, 'accepted');
      assert.equal(resolvedSource, 'upper_fallback');
      assert.equal(
        hBook.store.autopilotClaimsByRequestId(hBook.account).get(orderWithFallback.requestId)
          ?.reservedAmount,
        1_479_000,
      );
    } finally {
      hBook.cleanup();
    }
  } finally {
    h.cleanup();
  }
});

// ============================================================================
// 5. 시나리오 5: 1주 예외 경계 · 시세 드리프트 예외 해소/한도 초과 · 예약 후 시세 만료 환급
// ============================================================================

test('시나리오 5: effectiveMaxOrder < 평가가 <= effectiveProtectiveMaxOrder 구간 예외 미적용, 드리프트 시 구 예외 문구 제거·상승 초과 차단, 예약 후 시세 만료 시 claim 해제 및 쿼터 환급을 보장한다', async (t) => {
  const h = createIssue540Harness(t);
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
        sha256: 'e'.repeat(64),
        collectedAt: '2026-12-23T08:00:00.000Z',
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
            code: '003230',
            isin: 'KR7003230000',
            name: '삼양식품',
            exchange: 'KOSPI',
            kind: 'stock',
            group: 'ST',
            sector: '음식료·담배',
            tradingHalted: false,
            liquidation: false,
          },
        ],
      },
    ]);
    for (const [code, close] of [
      ['069500', 80_000],
      ['003230', 3_500_000],
    ] as const) {
      const bars = buildDailyBars(code, TEST_DAY_COMPACT, close, 75);
      h.store.saveMorningScanSymbol(code, bars.at(-1)!.date, 'cal-540-s5', 'passed', bars);
    }

    // risk.maxOrder = 5.0M, risk.maxPosition = 3.5M, policy.maxOrderAmount = 2.5M, policy.maxPositionAmount = 3.5M
    // -> effectiveMaxOrder = 2.5M, effectiveProtectiveMaxOrder = 3.5M, globalUpperOrderCap = 5.0M
    h.store.update((s) => {
      s.risk.maxOrder = 5_000_000;
      s.risk.maxPosition = 3_500_000;
    });
    const initCfg = h.store.autopilotConfig();
    autopilot.updatePolicy({
      expectedRevision: initCfg.revision,
      policy: {
        executionMode: 'live_paper',
        maxOrderAmount: 2_500_000,
        maxPositionAmount: 3_500_000,
        useChandelierTrail: false,
        stopLossPct: 3.5,
      },
    });

    // 5-1) effectiveMaxOrder(2.5M) < 평가가(3.0M) <= effectiveProtectiveMaxOrder(3.5M), upper(3.9M) <= 5.0M:
    //      1주 예외 플래그 및 예외 문구 미적용 확인
    const midHighPlan = planAutopilotSellOrder({
      code: '003230',
      kind: 'stock',
      intent: 'protective_exit',
      policy: h.store.autopilotConfig().policy,
      risk: h.store.read().risk,
      quote: makeSamyangQuote(h.now(), {
        price: 3_000_000,
        upper: 3_900_000,
        lower: 2_100_000,
      }),
      nowMs: h.now(),
      sellableQty: 1,
    });
    assert.equal(midHighPlan.ok, true);
    if (midHighPlan.ok) {
      assert.equal(midHighPlan.order.qty, 1);
      assert.equal(midHighPlan.singleShareLiquidationOverride, undefined);
      assert.equal(midHighPlan.reason.includes(SINGLE_SHARE_LIQUIDATION_CAP_EXEMPTION_NOTE), false);
    }

    // 5-2) 플래너-브로커 시세 하락 드리프트로 1주 예외가 해소된 경우:
    //      폴링/플래너 시점에는 price=3,600,000(> 3.5M, 손절선 3,667,000 이하)이어서 1주 예외가 켜졌으나,
    //      브로커 quote 재조회 시점에 price=3,400,000(<= 3.5M, upper=4,500,000 <= 5.0M)으로 하락하면
    //      접수된 주문 message와 order_submitted 이벤트 모두 구 예외 문구를 남기지 않아야 한다!
    h.mockState.positions = [
      {
        pdno: '003230',
        prdt_name: '삼양식품',
        hldg_qty: '1',
        ord_psbl_qty: '1',
        pchs_avg_pric: '3800000',
        prpr: '3600000',
      },
    ];
    h.mockState.quoteByCode.set('003230', {
      price: 3_600_000,
      upper: 4_500_000,
      lower: 2_700_000,
      tickSize: 1_000,
      stopped: false,
      liquidation: false,
    });

    await autopilot.arm({ adoptExistingHoldings: ['003230'] });
    const quoteCallsBeforePoll = h.mockState.quoteCallCount;
    h.mockState.onQuoteRequest = (_code, callIdx) => {
      // runDefensePollOnce의 1차 quote에서는 3,600,000(> 3.5M)을 반환해 플래너가 singleShareLiquidationOverride=true를 세우고,
      // PaperBroker.submit 내부 quote 재조회에서는 3,400,000(<= 3.5M)으로 드리프트!
      if (callIdx >= quoteCallsBeforePoll + 2) {
        h.mockState.quoteByCode.set('003230', {
          price: 3_400_000,
          upper: 4_500_000,
          lower: 2_700_000,
          tickSize: 1_000,
          stopped: false,
          liquidation: false,
        });
      }
    };

    await autopilot.runDefensePollOnce();
    await autopilot.flushQueue();
    h.mockState.onQuoteRequest = undefined;

    assert.equal(h.submittedOrders.length, 1);
    const driftOrder = h.store.paperOrders()[0]!;
    assert.equal(driftOrder.status, 'accepted');
    assert.equal(driftOrder.message.includes(SINGLE_SHARE_LIQUIDATION_CAP_EXEMPTION_NOTE), false);
    assert.equal(
      h.store.autopilotClaimsByRequestId(h.account).get(driftOrder.requestId)?.reservedAmount,
      3_400_000,
    );
    const driftSubmittedEv = h.store
      .autopilotEvents(h.account)
      .find((e) => e.kind === 'order_submitted' && e.code === '003230');
    assert.ok(driftSubmittedEv);
    assert.match(driftSubmittedEv.detail, /3400000/);
    assert.equal(
      driftSubmittedEv.detail.includes(SINGLE_SHARE_LIQUIDATION_CAP_EXEMPTION_NOTE),
      false,
    );

    await autopilot.disarm({ reason: 'prepare-subtest-5-3' });

    // 체결 정리(refresh 먼저 수행 후 새 2주 보유 시드) 후 5-3) 평가 상승으로 한도 초과 시 KisNotSent 차단 · claim 미점유 · 쿼터 미소모
    h.mockState.brokerOrders.at(-1)!.tot_ccld_qty = '1';
    h.mockState.brokerOrders.at(-1)!.rmn_qty = '0';
    h.mockState.positions = [];
    await h.paper.refresh(true);
    h.seedManagedHolding({
      qty: 2,
      avgPrice: 1_900_000,
      currentPrice: 1_800_000,
      effectiveStopPrice: 1_833_500,
    });

    // 플래너가 1,700,000 × 2 = 3,400,000(<= 3.5M)으로 qty=2를 계획했으나 브로커 시점에 1,800,000 × 2 = 3,600,000(> 3.5M)으로 상승한 경우
    h.mockState.quoteByCode.set('003230', {
      price: 1_800_000,
      upper: 2_300_000,
      lower: 1_300_000,
      tickSize: 1_000,
      stopped: false,
      liquidation: false,
    });
    const attemptsBeforeDriftUp = h.store.autopilotDailyAttemptCount(
      h.account,
      TEST_DAY_ISO,
      'protective_exit',
    );
    const driftUpCtx = h.makeSubmitContext('protective_exit', 'drift-up-exceeds-cap', 2);
    await assert.rejects(
      () =>
        h.paper.submit(
          {
            requestId: randomUUID(),
            code: '003230',
            side: 'sell',
            qty: 2,
            price: 0,
            orderType: 'market',
          },
          () => {},
          undefined,
          undefined,
          driftUpCtx,
        ),
      (err: unknown) => err instanceof KisNotSent,
    );
    assert.equal(h.store.hasAutopilotClaim(driftUpCtx.signalKey), false);
    assert.equal(
      h.store.autopilotDailyAttemptCount(h.account, TEST_DAY_ISO, 'protective_exit'),
      attemptsBeforeDriftUp,
    );

    // 5-4) 예약(savePaper('sending')) 완료 후 beforeDispatch 단계에서 시세 유효기간(10초) 만료 시:
    //      KIS 미전송(notSent: true) + claim 해제 + 보호청산 일일 시도 쿼터 환급(quotaRefunded: true) 보장
    const attemptsBeforeExpire = h.store.autopilotDailyAttemptCount(
      h.account,
      TEST_DAY_ISO,
      'protective_exit',
    );
    const expireCtx = h.makeSubmitContext('protective_exit', 'post-reserve-quote-expired', 2);
    const expiredOrder = await h.paper.submit(
      {
        requestId: randomUUID(),
        code: '003230',
        side: 'sell',
        qty: 1,
        price: 0,
        orderType: 'market',
      },
      (_waitMs?: number, signalCtx?: AutopilotSignalCheckContext) => {
        if (signalCtx?.stage === 'dispatch') {
          h.advanceMs(MAX_SELL_QUOTE_AGE_MS + 50);
        }
      },
      undefined,
      undefined,
      expireCtx,
    );
    assert.equal(expiredOrder.status, 'rejected');
    assert.equal(expiredOrder.notSent, true);
    assert.equal(expiredOrder.quotaRefunded, true);
    assert.equal(h.submittedOrders.length, 1);
    assert.equal(h.store.hasAutopilotClaim(expireCtx.signalKey), false);
    assert.equal(
      h.store.autopilotDailyAttemptCount(h.account, TEST_DAY_ISO, 'protective_exit'),
      attemptsBeforeExpire,
    );
  } finally {
    autopilot.close();
    h.cleanup();
  }
});

// ============================================================================
// 6. 시나리오 6: 비보호 경로(시장가 매수 · take_profit/rule_exit · approval · contract · managedSellCap) 100% 불변
// ============================================================================

test('시나리오 6: 시장가 매수(quote.upper 평가), take_profit_exit/rule_exit(effectiveMaxOrder 유지), approval/contract/managedSellCap 가드는 100% 불변이다', async (t) => {
  const h = createIssue540Harness(t);
  try {
    h.store.update((s) => {
      s.risk.maxOrder = 5_000_000;
      s.risk.maxPosition = 10_000_000;
    });
    const initCfg = h.store.autopilotConfig();
    h.store.updateAutopilotPolicy(initCfg.revision, {
      buyOrderMode: 'market',
      maxOrderAmount: 2_500_000,
      maxPositionAmount: 5_000_000,
    });
    const cfg = h.store.autopilotConfig();
    const risk = h.store.read().risk;

    // 6-1) 시장가 매수(buyOrderMode: 'market'): 현재가 1,083,000 × 2 = 2,166,000 <= 2.5M 이어도
    //      상한가 1,479,000 평가가 그대로 유지되어 플래너는 1주만 계획하고 브로커는 qty=2 시장가 매수를 차단!
    const quote = makeSamyangQuote(h.now());
    const book = makeOrderbook('003230', h.now(), 1_083_000, 1_084_000, 15);
    const marketBuyPlan = await planAutopilotBuyOrder({
      code: '003230',
      kind: 'stock',
      policy: cfg.policy,
      risk,
      quote,
      orderbook: book,
      nowMs: h.now(),
      baselineEquity: 20_000_000,
      balanceCash: 15_000_000,
      heldQty: 0,
      activePositionCodes: new Set(),
      brokerOrders: [],
      candidateBudget: 2_500_000,
      exposureRoom: 5_000_000,
      fetchBuyingPower: async () => ({ qty: 10, cash: 15_000_000 }),
    });
    assert.equal(marketBuyPlan.ok, true);
    if (marketBuyPlan.ok) {
      assert.equal(marketBuyPlan.order.qty, 1);
      assert.equal(marketBuyPlan.valuationPrice, 1_479_000);
    }

    h.seedManagedHolding({ qty: 0 });
    await h.kis.orderbook('003230', true);
    await assert.rejects(
      () =>
        h.paper.submit(
          {
            requestId: randomUUID(),
            code: '003230',
            side: 'buy',
            qty: 2,
            price: 0,
            orderType: 'market',
          },
          () => {},
          undefined,
          undefined,
          h.makeSubmitContext('entry', 'market-buy-qty2-blocked', 0),
        ),
      (err: unknown) =>
        err instanceof KisNotSent && /시장가 상한가가 승인 금액을 초과/.test(err.message),
    );

    // 시장가 매수 1주는 reservedAmount === quote.upper(1,479,000)로 예약 불변
    const marketBuy1 = await h.paper.submit(
      {
        requestId: randomUUID(),
        code: '003230',
        side: 'buy',
        qty: 1,
        price: 0,
        orderType: 'market',
      },
      () => {},
      undefined,
      undefined,
      h.makeSubmitContext('entry', 'market-buy-qty1-upper-reserve', 0),
    );
    assert.equal(marketBuy1.status, 'accepted');
    assert.equal(
      h.store.autopilotClaimsByRequestId(h.account).get(marketBuy1.requestId)?.reservedAmount,
      1_479_000,
    );

    // 독립 하네스에서 6-2 ~ 6-4 검증 (앞선 매수 체결 mockState와의 원장 차분 간섭 완전 분리)
    const h2 = createIssue540Harness(t);
    try {
      h2.store.update((s) => {
        s.risk.maxOrder = 5_000_000;
        s.risk.maxPosition = 10_000_000;
      });
      const initCfg2 = h2.store.autopilotConfig();
      h2.store.updateAutopilotPolicy(initCfg2.revision, {
        maxOrderAmount: 2_500_000,
        maxPositionAmount: 5_000_000,
      });
      const cfg2 = h2.store.autopilotConfig();
      const risk2 = h2.store.read().risk;

      // 6-2) take_profit_exit / rule_exit은 effectiveMaxOrder(2.5M) 한도를 그대로 적용 (5.0M으로 완화되지 않음)
      h2.seedManagedHolding({
        qty: 2,
        avgPrice: 1_200_000,
        currentPrice: 1_500_000,
        effectiveStopPrice: 1_158_000,
      });
      h2.mockState.quoteByCode.set('003230', {
        price: 1_500_000,
        upper: 1_950_000,
        lower: 1_050_000,
        tickSize: 1_000,
        stopped: false,
        liquidation: false,
      });
      h2.mockState.orderbookByCode.set('003230', {
        asks: [{ price: 1_501_000, qty: 15 }],
        bids: [{ price: 1_500_000, qty: 15 }],
      });

      for (const nonProtIntent of ['take_profit_exit', 'rule_exit'] as const) {
        const limitExitPlan = planAutopilotSellOrder({
          code: '003230',
          kind: 'stock',
          intent: nonProtIntent,
          policy: cfg2.policy,
          risk: risk2,
          quote: makeSamyangQuote(h2.now(), {
            price: 1_500_000,
            upper: 1_950_000,
            lower: 1_050_000,
          }),
          orderbook: makeOrderbook('003230', h2.now(), 1_500_000, 1_501_000, 15),
          nowMs: h2.now(),
          sellableQty: 2,
        });
        assert.equal(limitExitPlan.ok, true);
        if (limitExitPlan.ok) {
          assert.equal(limitExitPlan.order.qty, 1);
          assert.equal(limitExitPlan.tranche, true);
        }

        await assert.rejects(
          () =>
            h2.paper.submit(
              {
                requestId: randomUUID(),
                code: '003230',
                side: 'sell',
                qty: 2,
                price: 1_500_000,
              },
              () => {},
              undefined,
              undefined,
              h2.makeSubmitContext(nonProtIntent, `limit-exit-qty2-${nonProtIntent}`, 2),
            ),
          (err: unknown) => err instanceof KisNotSent && /1회 주문 한도를 초과/.test(err.message),
        );
      }

      // 6-3) managedSellCap 초과 매도(보유 2주이나 자율관리 1주) 보호매도 차단 불변
      h2.store.setPositionOwnerQty(
        h2.account,
        '003230',
        'autopilot',
        1,
        new Date(h2.now()).toISOString(),
      );
      h2.store.setPositionOwnerQty(
        h2.account,
        '003230',
        'manual',
        1,
        new Date(h2.now()).toISOString(),
      );
      const curPos = h2.store.autopilotPosition(h2.account, '003230')!;
      h2.store.saveAutopilotPosition(h2.account, { ...curPos, managedQty: 1 }, { syncOwners: false });
      await assert.rejects(
        () =>
          h2.paper.submit(
            {
              requestId: randomUUID(),
              code: '003230',
              side: 'sell',
              qty: 2,
              price: 0,
              orderType: 'market',
            },
            () => {},
            undefined,
            undefined,
            h2.makeSubmitContext('protective_exit', 'managed-cap-exceeded', 1),
          ),
        (err: unknown) => err instanceof KisNotSent && /자율 관리 가능 수량/.test(err.message),
      );

      // 6-4) 1회 승인(approval) 및 저장 전략 계약(contract) 시장가 상한가(quote.upper) 평가 불변
      const approvalStore = new Store(':memory:');
      try {
        const approvalReqId = randomUUID();
        const approvalBroker = new PaperBroker(approvalStore, h2.kis, {
          date: TEST_DAY_ISO,
          requestId: approvalReqId,
          code: '005930',
          maxQty: 1,
          maxAmount: 300_000,
          orderType: 'market',
        });
        h2.mockState.quoteByCode.set('005930', {
          price: 250_000,
          upper: 325_000,
          lower: 175_000,
          tickSize: 500,
          stopped: false,
          liquidation: false,
        });
        await assert.rejects(
          () =>
            approvalBroker.submit({
              requestId: approvalReqId,
              code: '005930',
              side: 'buy',
              qty: 1,
              price: 0,
              orderType: 'market',
            }),
          (err: unknown) =>
            err instanceof PaperLocalRejectedError &&
            /시장가 상한가가 승인 금액을 초과/.test(err.message),
        );
      } finally {
        approvalStore.close();
      }

      const tmpDir = mkdtempSync(join(tmpdir(), 'issue540-contract-'));
      const ledgerPath = join(tmpDir, 'contract.sqlite');
      const contract = strategyContractSchema.parse({
        contractId: randomUUID(),
        ledgerPath,
        accountFingerprint: h2.account,
        strategyId: 'strat-market-540',
        revision: 1,
        code: '003230',
        qty: 1,
        fast: 5,
        slow: 20,
        startsAt: '2026-12-24T09:00:00+09:00',
        endsAt: '2026-12-24T15:30:00+09:00',
        maxOrderAmount: 1_600_000,
        maxAttempts: 3,
        maxTotalAmount: 3_200_000,
        sellPolicy: 'account',
        policy: {
          requestSeconds: 5,
          balanceSeconds: 30,
          extraSpacingMs: 0,
          masterDays: 7,
          reconnects: 3,
          silenceSeconds: 30,
          recoverySeconds: 120,
          orderType: 'market',
          quoteSeconds: 5,
          signalSeconds: 5,
          session: { open: '09:00', close: '15:30' },
          exchangeNotice: {
            date: TEST_DAY_ISO,
            open: '09:00',
            close: '15:30',
            source: 'https://global.krx.co.kr/contents/GLB/05/0501/0501110000/GLB0501110000.jsp',
          },
        },
        exchangeNoticeOrigin: 'policy',
      });
      const contractStore = new Store(ledgerPath);
      try {
        contractStore.requireRealtime();
        contractStore.update((s) => {
          s.risk.maxOrder = 5_000_000;
          s.risk.maxPosition = 10_000_000;
          s.strategies.push({
            id: 'strat-market-540',
            revision: 1,
            name: '계약 시장가 매도 불변 테스트',
            code: '003230',
            qty: 1,
            fast: 5,
            slow: 20,
            active: true,
            environment: 'kis-paper',
            lastSignal: 'hold',
            lastTick: 0,
          });
        });
        const contractBroker = new PaperBroker(contractStore, h2.kis, undefined, contract);
        contractBroker.setRealtimeGuard(() => () => {}, () => h2.now());
        h2.mockState.positions = [
          {
            pdno: '003230',
            prdt_name: '삼양식품',
            hldg_qty: '1',
            ord_psbl_qty: '1',
            pchs_avg_pric: '1400000',
            prpr: '1500000',
          },
        ];
        // contract 시장가 매도는 현재가 1,500,000 <= contract.maxOrderAmount(1,600,000)이어도 기존대로 quote.upper(1,950,000 > 1,600,000)로 평가되어 차단됨!
        await assert.rejects(
          () =>
            contractBroker.submit(
              {
                requestId: randomUUID(),
                code: '003230',
                side: 'sell',
                qty: 1,
                price: 0,
                orderType: 'market',
              },
              () => {},
              {
                id: 'strat-market-540',
                revision: 1,
                signal: 'sell',
                event: '2026-12-24T14:06:26.000Z',
              },
            ),
          (err: unknown) =>
            err instanceof PaperLocalRejectedError &&
            /시장가 상한가가 승인 금액을 초과/.test(err.message),
        );
      } finally {
        contractStore.close();
        rmSync(tmpDir, { recursive: true, force: true });
      }
    } finally {
      h2.cleanup();
    }
  } finally {
    h.cleanup();
  }
});

// ============================================================================
// 7. PR #545 R1 감사 보완 회귀 (Major 1 · Major 2 · Major 3)
// ============================================================================

test('R1 Major 1 회귀: 시장가 매수(유효 시세 <= 8초 정상 접수 및 > 8초 전송 직전 Fail-Closed 차단)와 지정가 청산은 새 보호매도 전용 만료 가드에 오차단되지 않는다', async (t) => {
  // 1-a) 시장가 매수(buyOrderMode: 'market', MAX_BUY_QUOTE_AGE_MS = 8,000ms):
  //      선행 조회된 prefetchedQuote(6,500ms 경과)와 신선 호가창(0ms)이 검증을 통과한 뒤
  //      pre_reserve 단계에서 1,200ms 전진해 quote 경과(7,700ms <= 8,000ms)·호가창(1,200ms <= 2,000ms)이 유효하면
  //      보호매도 전용 가드 영향 없이 상한가(quote.upper) 평가 불변식을 유지하며 정상 접수
  const hBuy = createIssue540Harness(t);
  try {
    hBuy.store.update((s) => {
      s.risk.maxOrder = 5_000_000;
      s.risk.maxPosition = 10_000_000;
    });
    const initCfg = hBuy.store.autopilotConfig();
    hBuy.store.updateAutopilotPolicy(initCfg.revision, {
      buyOrderMode: 'market',
      maxOrderAmount: 2_500_000,
      maxPositionAmount: 5_000_000,
    });
    hBuy.seedManagedHolding({ qty: 0 });
    await hBuy.kis.orderbook('003230', true);
    const prefetchedQuote = makeSamyangQuote(hBuy.now() - (MAX_BUY_QUOTE_AGE_MS - 1_500));

    const buyOrder = await hBuy.paper.submit(
      {
        requestId: randomUUID(),
        code: '003230',
        side: 'buy',
        qty: 1,
        price: 0,
        orderType: 'market',
      },
      (_waitMs?: number, signalCtx?: AutopilotSignalCheckContext) => {
        if (signalCtx?.stage === 'pre_reserve') {
          hBuy.advanceMs(1_200);
        }
      },
      undefined,
      undefined,
      hBuy.makeSubmitContext('entry', 'r1-major1-market-buy-reserve-ttl', 0, {
        prefetchedQuote,
      }),
    );
    assert.equal(buyOrder.status, 'accepted');
    assert.equal(hBuy.submittedOrders.length, 1);

    // 1-b) 이슈 #527 PR-A R2 Major-1 정합 계약:
    //      pre_reserve 단계 대기(+1,200ms)로 전송 직전(beforeDispatch) 매수 quote 경과가 8,200ms(> MAX_BUY_QUOTE_AGE_MS = 8,000ms)를 넘기면
    //      호가창(1,200ms <= 2,000ms)이 유효하더라도 추가 복구 없이 즉시 KisNotSent(notSent: true)로 미전송 종결(POST 추가 0건 · 청구 해제)
    hBuy.mockState.brokerOrders[0]!.tot_ccld_qty = '1';
    hBuy.mockState.brokerOrders[0]!.rmn_qty = '0';
    await hBuy.paper.refresh(true);
    hBuy.advanceMs(65_000);
    await hBuy.kis.orderbook('003230', true);
    const expiringPrefetchedQuote = makeSamyangQuote(hBuy.now() - (MAX_BUY_QUOTE_AGE_MS - 1_000));
    const expiredBuyCtx = hBuy.makeSubmitContext('entry', 'r1-major1-market-buy-dispatch-over-8s', 0, {
      prefetchedQuote: expiringPrefetchedQuote,
    });
    const expiredBuyOrder = await hBuy.paper.submit(
      {
        requestId: randomUUID(),
        code: '003230',
        side: 'buy',
        qty: 1,
        price: 0,
        orderType: 'market',
      },
      (_waitMs?: number, signalCtx?: AutopilotSignalCheckContext) => {
        if (signalCtx?.stage === 'pre_reserve') {
          hBuy.advanceMs(1_200);
        }
      },
      undefined,
      undefined,
      expiredBuyCtx,
    );
    assert.equal(expiredBuyOrder.status, 'rejected');
    assert.equal(expiredBuyOrder.notSent, true);
    assert.match(expiredBuyOrder.message, /전송 직전 현재가 유효기간\(8초\)이 만료/);
    assert.equal(hBuy.submittedOrders.length, 1);
    assert.equal(hBuy.store.hasAutopilotClaim(expiredBuyCtx.signalKey), false);
  } finally {
    hBuy.cleanup();
  }

  // 2) 지정가 익절 청산(take_profit_exit, MAX_SELL_QUOTE_AGE_MS = 10,000ms):
  //    quote 조회 후 orderbook 응답까지 9,000ms가 경과해 L4245를 통과(quote 9.0s <= 10s, orderbook 0s <= 2s)한 뒤
  //    reserve 콜백 진입 시 1,200ms 추가 경과(quote 10.2s > 10s, orderbook 1.2s <= 2s)해도 차단되지 않고 정상 접수
  const hSell = createIssue540Harness(t);
  try {
    hSell.store.update((s) => {
      s.risk.maxOrder = 5_000_000;
      s.risk.maxPosition = 10_000_000;
    });
    const initCfg2 = hSell.store.autopilotConfig();
    hSell.store.updateAutopilotPolicy(initCfg2.revision, {
      maxOrderAmount: 2_500_000,
      maxPositionAmount: 5_000_000,
    });
    hSell.seedManagedHolding({
      qty: 1,
      avgPrice: 1_000_000,
      currentPrice: 1_083_000,
      effectiveStopPrice: 965_000,
    });
    const origOrderbook = hSell.kis.orderbook.bind(hSell.kis);
    hSell.kis.orderbook = async (code: string, fresh?: boolean) => {
      // L4245에서는 quoteAge > 2s이면 quote를 먼저 1회 재조회한 직후 orderbook을 호출하므로,
      // orderbook 응답 시점에 시계를 9,000ms 전진시키면 quoteAge=9,000ms(<=10s), bookAge=0ms(<=2s)가 된다.
      hSell.advanceMs(9_000);
      return origOrderbook(code, fresh);
    };

    const tpOrder = await hSell.paper.submit(
      {
        requestId: randomUUID(),
        code: '003230',
        side: 'sell',
        qty: 1,
        price: 1_083_000,
      },
      (_waitMs?: number, signalCtx?: AutopilotSignalCheckContext) => {
        if (signalCtx?.stage === 'reserve') {
          hSell.advanceMs(1_200);
        }
      },
      undefined,
      undefined,
      hSell.makeSubmitContext('take_profit_exit', 'r1-major1-limit-exit-reserve-ttl', 1),
    );
    assert.equal(tpOrder.status, 'accepted');
    assert.equal(hSell.submittedOrders.length, 1);
  } finally {
    hSell.cleanup();
  }
});

test('R1 Major 2 회귀: 동일한 신선 밴드 이탈 호가(current=1,083,000 · upper=1,479,000 · bid1=1,480,000 · ask1=1,481,000 · protectiveMax=2.5M · globalMax=5M · 보유 2주)에서 플래너와 브로커가 동일하게 upper_fallback(1,479,000원) 1주 청산으로 일치한다', async (t) => {
  const h = createIssue540Harness(t);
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
        sha256: 'f'.repeat(64),
        collectedAt: '2026-12-23T08:00:00.000Z',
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
            code: '003230',
            isin: 'KR7003230000',
            name: '삼양식품',
            exchange: 'KOSPI',
            kind: 'stock',
            group: 'ST',
            sector: '음식료·담배',
            tradingHalted: false,
            liquidation: false,
          },
        ],
      },
    ]);
    for (const [code, close] of [
      ['069500', 80_000],
      ['003230', 1_138_000],
    ] as const) {
      const bars = buildDailyBars(code, TEST_DAY_COMPACT, close, 75);
      h.store.saveMorningScanSymbol(code, bars.at(-1)!.date, 'cal-540-m2', 'passed', bars);
    }

    h.store.update((s) => {
      s.risk.maxOrder = 5_000_000;
      s.risk.maxPosition = 10_000_000;
    });
    const initCfg = h.store.autopilotConfig();
    autopilot.updatePolicy({
      expectedRevision: initCfg.revision,
      policy: {
        executionMode: 'live_paper',
        maxOrderAmount: 2_500_000,
        maxPositionAmount: 2_500_000,
        useChandelierTrail: false,
        stopLossPct: 3.5,
      },
    });

    // KIS 호가 캐시에 상한가(1,479,000)를 이탈한 신선 1호가(bid1=1,480,000, ask1=1,481,000) 적재
    h.mockState.orderbookByCode.set('003230', {
      asks: [{ price: 1_481_000, qty: 10 }],
      bids: [{ price: 1_480_000, qty: 10 }],
    });
    const cachedOutOfBandBook = await h.kis.orderbook('003230', true);

    // 1) 플래너 직접 검증: quote_price(2주)로 오판하지 않고 upper_fallback(1,479,000원) 1/2주 계획
    const cfg = h.store.autopilotConfig();
    const quote = makeSamyangQuote(h.now());
    const plan = planAutopilotSellOrder({
      code: '003230',
      kind: 'stock',
      intent: 'protective_exit',
      policy: cfg.policy,
      risk: h.store.read().risk,
      quote,
      orderbook: cachedOutOfBandBook,
      nowMs: h.now(),
      sellableQty: 2,
    });
    assert.equal(plan.ok, true);
    if (plan.ok) {
      assert.equal(plan.valuationPrice, 1_479_000);
      assert.equal(plan.valuationSource, 'upper_fallback');
      assert.equal(plan.order.qty, 1);
      assert.equal(plan.tranche, true);
      assert.equal(plan.remainingAfterOrder, 1);
      assert.equal(plan.bestBid1, undefined);
      assert.equal(plan.bestMidPrice, undefined);
    }

    // 2) PaperAutopilot -> PaperBroker 통합 실행: 동일 신선 캐시를 양쪽이 공유해 거부/보류 없이 1주 즉시 청산 접수
    await autopilot.arm({ adoptExistingHoldings: ['003230'] });
    await h.kis.orderbook('003230', true);
    await autopilot.runDefensePollOnce();
    await autopilot.flushQueue();

    assert.equal(h.submittedOrders.length, 1);
    assert.equal(h.submittedOrders[0]!.body.ORD_QTY, '1');
    const submittedLocal = h.store.paperOrders()[0]!;
    assert.equal(submittedLocal.status, 'accepted');
    assert.equal(
      h.store.autopilotClaimsByRequestId(h.account).get(submittedLocal.requestId)?.reservedAmount,
      1_479_000,
    );
    const ev = h.store
      .autopilotEvents(h.account)
      .find((e) => e.kind === 'order_submitted' && e.code === '003230');
    assert.ok(ev);
    assert.match(ev.detail, /1\/2주/);
    assert.match(ev.detail, /평가 1479000원\[upper_fallback\]/);
  } finally {
    autopilot.close();
    h.cleanup();
  }
});

test('R1 Major 3 회귀: 예약 커밋 이후 전송 직전(beforeDispatch · TTL 이내) 호가 변동 시 (1) 1주 예외->정상 복귀 및 (2) 한도 내 상승 드리프트에서 원장 예약액·접수 메시지·order_submitted 감사 이벤트 3자가 원자적으로 일치하며 한도 초과 상승은 미전송·환급된다', async (t) => {
  // 1) 예약 시 1주 예외(3,600,000 bid > 보호한도 3,500,000)로 커밋 후,
  //    전송 직전(stage === 'dispatch', TTL 이내) 신선 잠김 호가(3,600,000 / 3,600,000)로 정상 한도(quote_price 3,400,000 <= 3,500,000) 복귀
  const h1 = createIssue540Harness(t);
  const rt1 = new Realtime(h1.store, h1.paper, h1.rtConfig, h1.connect, h1.now);
  const mkt1 = new MarketData(h1.store, h1.kis, fetch, () => false);
  const sync1 = new MarketDataSync(h1.store, h1.kis, mkt1, () => false);
  const ap1 = new PaperAutopilot({
    store: h1.store,
    kis: h1.kis,
    paper: h1.paper,
    realtime: rt1,
    sync: sync1,
    dedicatedRun: false,
    now: h1.now,
  });

  try {
    h1.store.saveMasters([
      {
        exchange: 'KOSPI',
        source: 'https://new.real.download.dws.co.kr/common/master/kospi_code.mst.zip',
        sha256: 'a'.repeat(64),
        collectedAt: '2026-12-23T08:00:00.000Z',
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
            code: '003230',
            isin: 'KR7003230000',
            name: '삼양식품',
            exchange: 'KOSPI',
            kind: 'stock',
            group: 'ST',
            sector: '음식료·담배',
            tradingHalted: false,
            liquidation: false,
          },
        ],
      },
    ]);
    for (const [code, close] of [
      ['069500', 80_000],
      ['003230', 3_500_000],
    ] as const) {
      const bars = buildDailyBars(code, TEST_DAY_COMPACT, close, 75);
      h1.store.saveMorningScanSymbol(code, bars.at(-1)!.date, 'cal-540-m3a', 'passed', bars);
    }

    h1.store.update((s) => {
      s.risk.maxOrder = 5_000_000;
      s.risk.maxPosition = 3_500_000;
    });
    const initCfg1 = h1.store.autopilotConfig();
    ap1.updatePolicy({
      expectedRevision: initCfg1.revision,
      policy: {
        executionMode: 'live_paper',
        maxOrderAmount: 2_500_000,
        maxPositionAmount: 3_500_000,
        useChandelierTrail: false,
        stopLossPct: 3.5,
      },
    });
    h1.mockState.positions = [
      {
        pdno: '003230',
        prdt_name: '삼양식품',
        hldg_qty: '1',
        ord_psbl_qty: '1',
        pchs_avg_pric: '3800000',
        prpr: '3400000',
      },
    ];
    h1.mockState.quoteByCode.set('003230', {
      price: 3_400_000,
      upper: 4_500_000,
      lower: 2_700_000,
      tickSize: 1_000,
      stopped: false,
      liquidation: false,
    });
    // 예약 시점까지 유효한 비교차 호가(bid1=3,600,000 > 3,500,000 -> 1주 예외로 예약 커밋)
    h1.mockState.orderbookByCode.set('003230', {
      asks: [{ price: 3_601_000, qty: 10 }],
      bids: [{ price: 3_600_000, qty: 10 }],
    });

    await ap1.arm({ adoptExistingHoldings: ['003230'] });
    await h1.kis.orderbook('003230', true);

    // PaperBroker.submit의 savePaper('sending') 직후(beforeDispatch 진입 시) 신선 잠김 호가(3,600,000 / 3,600,000)로 교체
    const origPeek1 = h1.kis.peekFreshOrderbook.bind(h1.kis);
    let sawSendingWith3600k = false;
    h1.kis.peekFreshOrderbook = (code: string, maxAgeMs?: number) => {
      const sendingOrder = h1.store.paperOrders().find((o) => o.code === code && o.status === 'sending');
      if (sendingOrder) {
        const currentReserved = h1.store
          .autopilotClaimsByRequestId(h1.account)
          .get(sendingOrder.requestId)?.reservedAmount;
        if (currentReserved === 3_600_000) {
          sawSendingWith3600k = true;
        }
        return {
          code,
          asprTime: '140626',
          observedAt: new Date(h1.now()).toISOString(),
          asks: [{ level: 1, price: 3_600_000, qty: 10 }],
          bids: [{ level: 1, price: 3_600_000, qty: 10 }],
          totalAskQty: 10,
          totalBidQty: 10,
        };
      }
      return origPeek1(code, maxAgeMs);
    };

    await ap1.runDefensePollOnce();
    await ap1.flushQueue();
    h1.kis.peekFreshOrderbook = origPeek1;

    assert.equal(sawSendingWith3600k, true, '예약 시점에는 3,600,000원으로 커밋되었어야 함');
    assert.equal(h1.submittedOrders.length, 1);
    const order1 = h1.store.paperOrders()[0]!;
    assert.equal(order1.status, 'accepted');
    assert.equal(order1.message.includes(SINGLE_SHARE_LIQUIDATION_CAP_EXEMPTION_NOTE), false);
    assert.equal(
      h1.store.autopilotClaimsByRequestId(h1.account).get(order1.requestId)?.reservedAmount,
      3_400_000,
    );
    const ev1 = h1.store
      .autopilotEvents(h1.account)
      .find((e) => e.kind === 'order_submitted' && e.code === '003230');
    assert.ok(ev1);
    assert.match(ev1.detail, /평가 3400000원\[quote_price\]/);
    assert.equal(ev1.detail.includes(SINGLE_SHARE_LIQUIDATION_CAP_EXEMPTION_NOTE), false);
  } finally {
    ap1.close();
    h1.cleanup();
  }

  // 2) 예약 시 정상가(2주 × 1,600,000 = 3,200,000 quote_price)로 커밋 후,
  //    전송 직전(stage === 'dispatch', TTL 이내) 한도 내 상승 호가(bid1 = 1,700,000 -> 3,400,000 <= 3,500,000) 유입 시
  //    과소 예약(3,200,000)으로 전송되지 않고 원장 예약액(3,400,000)과 감사 콜백(1,700,000[bid1])이 일관 갱신된 뒤 전송
  const h2 = createIssue540Harness(t);
  try {
    h2.store.update((s) => {
      s.risk.maxOrder = 5_000_000;
      s.risk.maxPosition = 3_500_000;
    });
    const initCfg2 = h2.store.autopilotConfig();
    h2.store.updateAutopilotPolicy(initCfg2.revision, {
      maxOrderAmount: 2_500_000,
      maxPositionAmount: 3_500_000,
    });
    h2.mockState.quoteByCode.set('003230', {
      price: 1_600_000,
      upper: 2_080_000,
      lower: 1_120_000,
      tickSize: 1_000,
      stopped: false,
      liquidation: false,
    });
    h2.seedManagedHolding({
      qty: 2,
      avgPrice: 1_750_000,
      currentPrice: 1_600_000,
      effectiveStopPrice: 1_688_750,
    });

    const origPeek2 = h2.kis.peekFreshOrderbook.bind(h2.kis);
    let injectHigherBidAtDispatch = false;
    let initialCommittedReserve: number | undefined;
    const resolvedAudits: Array<{ price: number; source: string }> = [];
    h2.kis.peekFreshOrderbook = (code: string, maxAgeMs?: number) => {
      if (injectHigherBidAtDispatch) {
        return makeOrderbook(code, h2.now(), 1_700_000, 1_701_000, 15);
      }
      return origPeek2(code, maxAgeMs);
    };

    const reqUpWithinCap = randomUUID();
    const orderUp = await h2.paper.submit(
      {
        requestId: reqUpWithinCap,
        code: '003230',
        side: 'sell',
        qty: 2,
        price: 0,
        orderType: 'market',
      },
      (_waitMs?: number, signalCtx?: AutopilotSignalCheckContext) => {
        if (signalCtx?.stage === 'dispatch') {
          initialCommittedReserve = h2.store
            .autopilotClaimsByRequestId(h2.account)
            .get(reqUpWithinCap)?.reservedAmount;
          h2.advanceMs(150);
          injectHigherBidAtDispatch = true;
        }
      },
      undefined,
      undefined,
      h2.makeSubmitContext('protective_exit', 'r1-major3-upward-within-cap', 2, {
        onProtectiveValuationResolved: (audit) => {
          resolvedAudits.push({
            price: audit.valuationPrice,
            source: audit.valuationSource,
          });
        },
      }),
    );
    h2.kis.peekFreshOrderbook = origPeek2;

    assert.equal(initialCommittedReserve, 3_200_000);
    assert.equal(orderUp.status, 'accepted');
    assert.equal(
      h2.store.autopilotClaimsByRequestId(h2.account).get(reqUpWithinCap)?.reservedAmount,
      3_400_000,
    );
    assert.deepEqual(resolvedAudits.at(-1), { price: 1_700_000, source: 'bid1' });
  } finally {
    h2.cleanup();
  }

  // 3) 예약 커밋(3,200,000) 이후 전송 직전 호가 상승이 보호 한도(3,500,000)를 초과(bid1=1,800,000 -> 3,600,000)하면
  //    미전송 차단(notSent: true) + claim 해제 + 보호청산 일일 쿼터 1회 환급
  const h3 = createIssue540Harness(t);
  try {
    h3.store.update((s) => {
      s.risk.maxOrder = 5_000_000;
      s.risk.maxPosition = 3_500_000;
    });
    const initCfg3 = h3.store.autopilotConfig();
    h3.store.updateAutopilotPolicy(initCfg3.revision, {
      maxOrderAmount: 2_500_000,
      maxPositionAmount: 3_500_000,
    });
    h3.mockState.quoteByCode.set('003230', {
      price: 1_600_000,
      upper: 2_080_000,
      lower: 1_120_000,
      tickSize: 1_000,
      stopped: false,
      liquidation: false,
    });
    h3.seedManagedHolding({
      qty: 2,
      avgPrice: 1_750_000,
      currentPrice: 1_600_000,
      effectiveStopPrice: 1_688_750,
    });

    const origPeek3 = h3.kis.peekFreshOrderbook.bind(h3.kis);
    let injectOverCapBidAtDispatch = false;
    h3.kis.peekFreshOrderbook = (code: string, maxAgeMs?: number) => {
      if (injectOverCapBidAtDispatch) {
        return makeOrderbook(code, h3.now(), 1_800_000, 1_801_000, 15);
      }
      return origPeek3(code, maxAgeMs);
    };

    const overCapCtx = h3.makeSubmitContext('protective_exit', 'r1-major3-upward-over-cap', 2);
    const blockedOverCap = await h3.paper.submit(
      {
        requestId: randomUUID(),
        code: '003230',
        side: 'sell',
        qty: 2,
        price: 0,
        orderType: 'market',
      },
      (_waitMs?: number, signalCtx?: AutopilotSignalCheckContext) => {
        if (signalCtx?.stage === 'dispatch') {
          h3.advanceMs(150);
          injectOverCapBidAtDispatch = true;
        }
      },
      undefined,
      undefined,
      overCapCtx,
    );
    h3.kis.peekFreshOrderbook = origPeek3;

    assert.equal(blockedOverCap.status, 'rejected');
    assert.equal(blockedOverCap.notSent, true);
    assert.equal(blockedOverCap.quotaRefunded, true);
    assert.equal(h3.submittedOrders.length, 0);
    assert.equal(h3.store.hasAutopilotClaim(overCapCtx.signalKey), false);
    assert.equal(
      h3.store.autopilotDailyAttemptCount(h3.account, TEST_DAY_ISO, 'protective_exit'),
      0,
    );
  } finally {
    h3.cleanup();
  }
});
