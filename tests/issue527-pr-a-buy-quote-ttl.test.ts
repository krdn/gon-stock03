import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { test, type TestContext } from 'node:test';
import { isKrxTradingDay } from '../shared/krx-calendar.ts';
import type { StoredBar } from '../shared/market-data.ts';
import type { BrokerOrder, KisQuote, PaperOrder } from '../shared/model.ts';
import {
  DEFAULT_PAPER_AUTOPILOT_POLICY,
  krxTickSize,
  type PaperAutopilotCandidate,
  type PaperAutopilotPolicy,
  type PaperAutopilotSignalBook,
} from '../shared/paper-autopilot.ts';
import {
  MAX_BUY_QUOTE_AGE_MS,
  MAX_ORDERBOOK_AGE_MS,
  computeAutopilotSignalKey,
} from '../server/autopilot/execution-planner.ts';
import { PaperAutopilot } from '../server/autopilot/service.ts';
import {
  resolveAutopilotTradableCash,
  resolveAutopilotTradableCashSource,
} from '../server/autopilot/tradable-cash.ts';
import { KisClient, KisNotSent } from '../server/kis.ts';
import { MarketData } from '../server/market-data.ts';
import { MarketDataSync } from '../server/market-sync.ts';
import {
  AUTOPILOT_SUBMIT_CAPABILITY,
  PaperBroker,
  canReusePrefetchedBuyingPower,
  computeTodayFilledBuyAmountSnapshot,
  shouldRefreshEntryQuoteOrderbookPair,
  type AutopilotPrefetchedBuyingPower,
  type AutopilotSignalCheckContext,
  type AutopilotSubmitContext,
  type TodayFilledBuySnapshot,
} from '../server/paper.ts';
import {
  Realtime,
  assertPaperKisWsEndpoint,
  type SocketFactory,
} from '../server/realtime.ts';
import { Store } from '../server/store.ts';

const TEST_DAY_ISO = '2026-12-10';
const TEST_DAY_COMPACT = '20261210';
const TEST_NOW_MS = Date.parse('2026-12-10T10:15:00+09:00');
const WS_AES_KEY = '0123456789abcdef0123456789abcdef';
const WS_AES_IV = 'abcdef0123456789';
const TEST_HTS_ID = 'hts527pra';
const KRX_NOTICE = {
  date: TEST_DAY_ISO,
  open: '09:00',
  close: '15:30',
  source: 'krx-calendar',
} as const;

const mockedDateTimers = new WeakSet<TestContext['mock']['timers']>();

/**
 * 결정론적 단위 테스트를 위해 `Date.now()`와 테스트 시계를 동기화한다.
 */
function syncClock(t: TestContext, nowMs: number): void {
  if (!mockedDateTimers.has(t.mock.timers)) {
    t.mock.timers.enable({ apis: ['Date'], now: nowMs });
    mockedDateTimers.add(t.mock.timers);
  } else {
    t.mock.timers.setTime(nowMs);
  }
}

/** KIS 실시간 WebSocket 모의 소켓. */
class FakeWsSocket extends EventEmitter {
  sent: string[] = [];
  closed = false;

  send(raw: string): void {
    this.sent.push(raw);
  }

  pong(): void {}

  terminate(): void {
    this.closed = true;
    this.emit('close');
  }

  frame(raw: string): void {
    this.emit('message', Buffer.from(raw), false);
  }

  acknowledgeAll(codes: readonly string[], htsId: string): void {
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

/**
 * KIS `H0STCNT0` 실시간 체결 프레임을 조립한다.
 */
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

/** epoch ms를 KST `HHMMSS` 문자열로 변환한다. */
function kstHmsFromMs(ms: number): string {
  return new Date(ms + 9 * 3_600_000).toISOString().slice(11, 19).replaceAll(':', '');
}

/**
 * `SignalBook` 사전 조건을 충족하는 확정 원시 일봉 배열을 생성한다.
 */
function buildDailyBars(
  code: string,
  endDayCompact: string,
  closePrice = 70_000,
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
  const step = krxTickSize(closePrice, 'stock');
  for (let i = 0; i < dates.length; i++) {
    const isLast = i === dates.length - 1;
    const c = isLast ? closePrice + step * 3 : closePrice;
    bars.push({
      code,
      date: dates[i]!,
      open: c - step,
      high: c + step,
      low: c - step * 2,
      close: c,
      volume: isLast ? 2_200_000 : 800_000,
      adjustment: 'raw',
      source: 'kis-rest',
      collectedAt: '2026-12-09T10:00:00.000Z',
    });
  }
  return bars;
}

/** 테스트용 자율 매수 후보를 생성한다. */
function makeCandidate(
  overrides: Partial<PaperAutopilotCandidate> & { code: string },
): PaperAutopilotCandidate {
  const lastClose = overrides.lastClose ?? 70_000;
  const entryTriggerPrice = overrides.entryTriggerPrice ?? 69_500;
  return {
    name: `종목_${overrides.code}`,
    kind: 'stock',
    sector: '전기·전자',
    heldQty: 0,
    asOfDate: '20261209',
    lastClose,
    entryTriggerPrice,
    breakoutOnly: false,
    stopPrice: Math.floor(lastClose * 0.965),
    takeProfitPrice: Math.ceil(lastClose * 1.08),
    chandelierStop: null,
    atrValue: 1_000,
    relativeVolume: 1.8,
    votes: {
      trend: 1,
      squeeze: 1,
      meanReversion: 0,
      breakout: 1,
      studio: 0,
      totalScore: 3,
    },
    studioEvidence: null,
    vetoed: false,
    vetoReasons: [],
    allocatedBudget: 500_000,
    originalAllocatedBudget: 500_000,
    exposureRoom: 2_500_000,
    subscribed: true,
    sources: ['watchlist'],
    reasons: ['issue527-pr-a-test'],
    ...overrides,
  };
}

interface SymbolMockQuote {
  price: number;
  upper: number;
  lower: number;
  tickSize: number;
  stopped: boolean;
  liquidation?: boolean;
  volume: number;
}

interface SymbolMockBook {
  asks: Array<{ price: number; qty: number }>;
  bids: Array<{ price: number; qty: number }>;
}

/**
 * 이슈 #527 PR-A 회귀 검증용 격리 모의 하네스를 생성한다.
 */
function createIssue527PrAHarness(t: TestContext, initialNow = TEST_NOW_MS) {
  let nowMs = initialNow;
  syncClock(t, nowMs);
  const store = new Store(':memory:');
  const submittedOrders: Array<{ tr: string | null; body: Record<string, string>; atMs: number }> = [];
  const restTrace: Array<{
    endpoint: string;
    code: string | null;
    ordUnpr: string | null;
    tr: string | null;
    atMs: number;
  }> = [];
  const sockets: FakeWsSocket[] = [];

  const mockState = {
    cash: 10_000_000,
    settlementCash: 10_000_000 as number | undefined,
    totalEquity: 10_000_000,
    quoteDelayMs: 0,
    orderbookDelayMs: 0,
    buyingPowerDelayMs: 0,
    balanceDelayMs: 0,
    dailyOrdersDelayMs: 0,
    quoteCallCount: 0,
    orderbookCallCount: 0,
    buyingPowerCallCount: 0,
    realtimeHalted: false,
    positions: [] as Array<{
      pdno: string;
      prdt_name: string;
      hldg_qty: string;
      ord_psbl_qty: string;
      pchs_avg_pric: string;
      prpr: string;
    }>,
    brokerOrders: [] as Array<Record<string, string>>,
    quotesByCode: new Map<string, SymbolMockQuote>(),
    booksByCode: new Map<string, SymbolMockBook>(),
    defaultQuote: {
      price: 70_000,
      upper: 91_000,
      lower: 49_000,
      tickSize: 100,
      stopped: false,
      liquidation: false,
      volume: 600_000,
    } as SymbolMockQuote,
    buyingPowerQty: 100,
    buyingPowerCash: 10_000_000,
    onQuoteCall: undefined as undefined | ((callIndex: number, code: string) => void),
    onOrderbookCall: undefined as undefined | ((callIndex: number, code: string) => void),
    onBalanceCall: undefined as undefined | ((callIndex: number) => void),
    onBeforeEndpoint: undefined as undefined | ((endpoint: string, code: string | null) => void | Promise<void>),
  };

  let balanceCallCount = 0;

  const advanceMs = (deltaMs: number) => {
    nowMs += deltaMs;
    syncClock(t, nowMs);
  };

  const resolveQuoteFor = (code: string): SymbolMockQuote =>
    mockState.quotesByCode.get(code) ?? mockState.defaultQuote;

  const resolveBookFor = (code: string): SymbolMockBook => {
    const custom = mockState.booksByCode.get(code);
    if (custom) return custom;
    const q = resolveQuoteFor(code);
    return {
      asks: [
        { price: q.price + q.tickSize, qty: 30 },
        { price: q.price + q.tickSize * 2, qty: 30 },
      ],
      bids: [
        { price: q.price, qty: 30 },
        { price: q.price - q.tickSize, qty: 30 },
      ],
    };
  };

  const transport: typeof fetch = async (input, init) => {
    const parsedUrl = new URL(String(input));
    const pathname = parsedUrl.pathname;
    const headers = new Headers(init?.headers);
    const tr = headers.get('tr_id');
    const queryCode =
      parsedUrl.searchParams.get('FID_INPUT_ISCD') ?? parsedUrl.searchParams.get('PDNO');
    const ordUnpr = parsedUrl.searchParams.get('ORD_UNPR');
    restTrace.push({ endpoint: pathname, code: queryCode, ordUnpr, tr, atMs: nowMs });

    await mockState.onBeforeEndpoint?.(pathname, queryCode);

    if (pathname === '/oauth2/tokenP') {
      return Response.json({ access_token: 'MOCK_TOKEN_527A', expires_in: 86_400 });
    }
    if (pathname === '/oauth2/Approval') {
      return Response.json({ approval_key: 'MOCK_APPROVAL_527A' });
    }
    if (pathname.endsWith('/inquire-balance')) {
      balanceCallCount += 1;
      mockState.onBalanceCall?.(balanceCallCount);
      if (mockState.balanceDelayMs > 0) advanceMs(mockState.balanceDelayMs);
      return Response.json({
        rt_cd: '0',
        output1: mockState.positions,
        output2: [
          {
            dnca_tot_amt: String(mockState.cash),
            ...(mockState.settlementCash !== undefined
              ? { prvs_rcdl_excc_amt: String(mockState.settlementCash) }
              : {}),
            tot_evlu_amt: String(mockState.totalEquity),
          },
        ],
      });
    }
    if (pathname.endsWith('/inquire-daily-ccld')) {
      if (mockState.dailyOrdersDelayMs > 0) advanceMs(mockState.dailyOrdersDelayMs);
      return Response.json({ rt_cd: '0', output1: mockState.brokerOrders });
    }
    if (pathname.endsWith('/inquire-price')) {
      mockState.quoteCallCount += 1;
      const code = queryCode ?? '005930';
      mockState.onQuoteCall?.(mockState.quoteCallCount, code);
      if (mockState.quoteDelayMs > 0) advanceMs(mockState.quoteDelayMs);
      const q = resolveQuoteFor(code);
      const payload: Record<string, string> = {
        stck_prpr: String(q.price),
        prdy_ctrt: '1.50',
        stck_mxpr: String(q.upper),
        stck_llam: String(q.lower),
        aspr_unit: String(q.tickSize),
        temp_stop_yn: q.stopped ? 'Y' : 'N',
        acml_vol: String(q.volume),
        bstp_kor_isnm: '전기·전자',
        stck_shrn_iscd: code,
      };
      if (q.liquidation !== undefined) {
        payload.sltr_yn = q.liquidation ? 'Y' : 'N';
      }
      return Response.json({ rt_cd: '0', output: payload });
    }
    if (pathname.endsWith('/inquire-asking-price-exp-ccn')) {
      mockState.orderbookCallCount += 1;
      const code = queryCode ?? '005930';
      mockState.onOrderbookCall?.(mockState.orderbookCallCount, code);
      if (mockState.orderbookDelayMs > 0) advanceMs(mockState.orderbookDelayMs);
      const book = resolveBookFor(code);
      const output1: Record<string, string> = { aspr_acpt_hour: kstHmsFromMs(nowMs) };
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
      mockState.buyingPowerCallCount += 1;
      if (mockState.buyingPowerDelayMs > 0) advanceMs(mockState.buyingPowerDelayMs);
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
      submittedOrders.push({ tr, body: rawBody, atMs: nowMs });
      const odno = `0052700${submittedOrders.length}`.slice(-8);
      mockState.brokerOrders.push({
        odno,
        ord_dt: TEST_DAY_COMPACT,
        pdno: rawBody.PDNO,
        prdt_name: `종목_${rawBody.PDNO}`,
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
      key: 'TEST_KEY_527A',
      secret: 'TEST_SECRET_527A',
      account: '87654527',
      product: '01',
    },
    transport,
    0,
    undefined,
    () => nowMs,
    { ipc: false },
  );
  const paper = new PaperBroker(store, kis, undefined, undefined, undefined, KRX_NOTICE);
  const account = kis.accountFingerprint();

  const preOpenIso = `${TEST_DAY_ISO}T08:30:00.000+09:00`;
  store.seedOrRaiseAutopilotBaseline({
    account,
    day: TEST_DAY_ISO,
    currentEquity: 10_000_000,
    candidateBaselineEquity: 10_000_000,
    dailyLossLimit: 300_000,
    nowIso: preOpenIso,
  });
  store.saveAutopilotBaselineState(account, TEST_DAY_ISO, {
    preOpenVerified: true,
    unverified: false,
    reason: null,
    updatedAt: preOpenIso,
  });
  store.updateAutopilotPolicy(store.autopilotConfig().revision, {
    executionMode: 'live_paper',
  });

  const connect = ((url: string) => {
    assertPaperKisWsEndpoint(url);
    const sock = new FakeWsSocket();
    sockets.push(sock);
    return sock;
  }) as unknown as SocketFactory;
  const rtConfig = {
    approvalKey: 'INIT_APPROVAL_527A',
    htsId: TEST_HTS_ID,
    session: { date: TEST_DAY_ISO, open: '09:00', close: '15:30', verified: true as const },
  };
  const realtime = new Realtime(store, paper, rtConfig, connect, () => nowMs);
  const noExtFetch: typeof fetch = async () => {
    throw new Error('offline test fetch');
  };
  const sync = new MarketDataSync(
    store,
    kis,
    new MarketData(store, kis, noExtFetch, () => false),
    () => false,
  );

  const makeBuyContext = (
    bucket: string,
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
        code: '005930',
        intent: 'entry',
        signalBucket: bucket,
      }),
      intent: 'entry',
      assetKind: 'stock',
      policy: cfg.policy,
      expectedPolicyRevision: cfg.revision,
      exchangeNotice: KRX_NOTICE,
      isRealtimeHalted: () => mockState.realtimeHalted,
      ...extra,
    };
  };

  return {
    store,
    kis,
    paper,
    realtime,
    sync,
    account,
    sockets,
    mockState,
    submittedOrders,
    restTrace,
    now: () => nowMs,
    advanceMs,
    makeBuyContext,
    cleanup: () => {
      realtime.stop();
      kis.close();
      store.close();
    },
  };
}

test('이슈 #527 PR-A [1]: usedPrefetchedBuyQuote === false 경로에서 buyingPower·orderbook 지연으로 초기 quote가 8.5초 경과해도 1회 quote·orderbook 복구 재조회로 정상 주문 실행에 도달한다', async (t) => {
  const h = createIssue527PrAHarness(t);
  try {
    // 1-A) 사후 복구(paper.ts:5101 일반화): buyingPower(4,500ms) + 1차 orderbook(4,000ms) = 8,500ms 경과(> 8,000ms)
    //      -> 1회 quote 재조회 후 2차 orderbook(1,000ms <= 2,000ms) 조회로 정상 체결 접수
    h.mockState.buyingPowerDelayMs = 4_500;
    h.mockState.onOrderbookCall = (callIndex) => {
      h.mockState.orderbookDelayMs = callIndex === 1 ? 4_000 : 1_000;
    };

    const afterQuoteStages: string[] = [];
    const accepted = await h.paper.submit(
      {
        requestId: randomUUID(),
        code: '005930',
        side: 'buy',
        qty: 2,
        price: 70_100,
      },
      (_waitMs?: number, signalCtx?: AutopilotSignalCheckContext) => {
        if (signalCtx?.stage) afterQuoteStages.push(signalCtx.stage);
      },
      undefined,
      undefined,
      h.makeBuyContext('non-prefetch-8500ms-postbook-recovery'),
    );

    assert.equal(accepted.status, 'accepted');
    assert.equal(h.submittedOrders.length, 1);
    assert.equal(h.mockState.quoteCallCount, 2, '초기 quote 1회 + 8.5초 만료 후 복구 quote 1회');
    assert.equal(h.mockState.orderbookCallCount, 2, '초기 orderbook 1회 + quote 복구 후 신선 orderbook 1회');
    assert.equal(
      afterQuoteStages.filter((s) => s === 'after_quote').length,
      2,
      '복구 quote 재조회 직후에도 runSignalCheck(after_quote)가 빠짐없이 실행되어야 한다',
    );

    // 전송 직전 시장 데이터 조회 순서가 quote -> orderbook 인지 확인
    const orderIdx = h.restTrace.findIndex((r) => r.endpoint.endsWith('/order-cash'));
    const marketCalls = h.restTrace
      .slice(0, orderIdx)
      .filter(
        (r) =>
          r.endpoint.endsWith('/inquire-price') ||
          r.endpoint.endsWith('/inquire-asking-price-exp-ccn'),
      )
      .map((r) => r.endpoint);
    assert.deepEqual(marketCalls, [
      '/uapi/domestic-stock/v1/quotations/inquire-price',
      '/uapi/domestic-stock/v1/quotations/inquire-asking-price-exp-ccn',
      '/uapi/domestic-stock/v1/quotations/inquire-price',
      '/uapi/domestic-stock/v1/quotations/inquire-asking-price-exp-ccn',
    ]);

    // 1-B) 사전 RTT 여유(+1,500ms, paper.ts:5092): buyingPower가 7,000ms(<= 8s이나 +1,500ms 가산 시 8,500ms > 8s) 지연될 때
    //      orderbook을 2번 호출하지 않고 orderbook 직전에 quote를 선제 1회 재조회하여 통과
    h.mockState.brokerOrders[0]!.tot_ccld_qty = '2';
    h.mockState.brokerOrders[0]!.rmn_qty = '0';
    await h.paper.refresh(true);
    h.advanceMs(5_000);

    h.mockState.quoteCallCount = 0;
    h.mockState.orderbookCallCount = 0;
    h.mockState.onOrderbookCall = undefined;
    h.mockState.buyingPowerDelayMs = 7_000;
    h.mockState.orderbookDelayMs = 1_200;

    const preBookRecovered = await h.paper.submit(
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
      h.makeBuyContext('non-prefetch-7000ms-prebook-rtt-margin'),
    );
    assert.equal(preBookRecovered.status, 'accepted');
    assert.equal(h.mockState.quoteCallCount, 2, '초기 quote 1회 + 사전 RTT 여유(+1.5s) 기반 선제 복구 1회');
    assert.equal(h.mockState.orderbookCallCount, 1, '선제 quote 복구 덕분에 불필요한 이중 orderbook 조회 없이 1회만 실행');
  } finally {
    h.cleanup();
  }
});

test('이슈 #527 PR-A [2]: 1회 복구 재조회 후에도 quote 8초 초과 또는 orderbook 2초 초과 시 즉시 KisNotSent Fail-Closed 차단되고 2회 이상 복구 루프가 발생하지 않는다', async (t) => {
  const h = createIssue527PrAHarness(t);
  try {
    // 2-A) 사후 1회 복구 후에도 2차 orderbook이 8,500ms 지연되어 quote가 다시 8초 초과 -> 즉시 KisNotSent & 복구 1회 상한
    h.mockState.buyingPowerDelayMs = 4_500;
    h.mockState.onOrderbookCall = (callIndex) => {
      h.mockState.orderbookDelayMs = callIndex === 1 ? 4_000 : 8_500;
    };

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
          h.makeBuyContext('fail-closed-quote-still-over-8s'),
        ),
      (err: unknown) =>
        err instanceof KisNotSent &&
        err.message === '현재가 수신 시각이 8초 유효기간을 초과했습니다.',
    );
    assert.equal(h.mockState.quoteCallCount, 2, '초기 1회 + 복구 1회(총 2회), 추가 재시도 루프 0회');
    assert.equal(h.mockState.orderbookCallCount, 2);
    assert.equal(h.submittedOrders.length, 0);

    // 2-B) 1회 복구 재조회 후 quote는 8초 이내(2,500ms)이나 orderbook이 2초(MAX_ORDERBOOK_AGE_MS)를 초과 -> ORDERBOOK_STALE 차단
    h.advanceMs(15_000);
    h.mockState.quoteCallCount = 0;
    h.mockState.orderbookCallCount = 0;
    h.mockState.buyingPowerDelayMs = 4_500;
    h.mockState.onOrderbookCall = (callIndex) => {
      h.mockState.orderbookDelayMs = callIndex === 1 ? 4_000 : 200;
    };
    let advancedAfterSecondBook = false;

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
          h.makeBuyContext('fail-closed-orderbook-over-2s', {
            isRealtimeHalted: () => {
              if (!advancedAfterSecondBook && h.mockState.orderbookCallCount === 2) {
                advancedAfterSecondBook = true;
                h.advanceMs(MAX_ORDERBOOK_AGE_MS + 300);
              }
              return false;
            },
          }),
        ),
      (err: unknown) =>
        err instanceof KisNotSent &&
        err.message === '호가창 수신 시각이 2초 유효기간을 초과했습니다.',
    );
    assert.equal(h.mockState.quoteCallCount, 2, 'orderbook 2초 만료 시에도 복구는 1회 상한');
    assert.equal(h.submittedOrders.length, 0);

    // 2-C) 사전 검사(5094)에서 이미 1회 복구가 소비된 뒤 orderbook(5097)이 8,500ms 지연될 때 사후 검사(5101) 이중 복구 미발생 확인
    h.advanceMs(15_000);
    h.mockState.booksByCode.delete('005930');
    h.mockState.quoteCallCount = 0;
    h.mockState.orderbookCallCount = 0;
    h.mockState.onOrderbookCall = undefined;
    h.mockState.buyingPowerDelayMs = 7_000;
    h.mockState.orderbookDelayMs = 8_500;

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
          h.makeBuyContext('single-recovery-cap-across-pre-and-post'),
        ),
      (err: unknown) =>
        err instanceof KisNotSent &&
        err.message === '현재가 수신 시각이 8초 유효기간을 초과했습니다.',
    );
    assert.equal(h.mockState.quoteCallCount, 2, '사전+사후 합산 복구 재조회는 최대 1회(초기 1 + 복구 1)');
    assert.equal(h.mockState.orderbookCallCount, 1);
    assert.equal(h.submittedOrders.length, 0);

    // 2-D) [R2 Major-1 회귀] 1회 복구 직후 2차 orderbook이 7,900ms에 도착해 validateOrderbookForExecution을 통과한 뒤
    //      pre_reserve/savePaper 구간에서 시계가 +200ms 전진해 quote가 8,100ms(> 8,000ms, orderbook은 200ms <= 2,000ms)가 되었을 때:
    //      beforeDispatch에서 추가 복구 재조회 없이 즉시 KisNotSent로 미전송 종결(POST 0건 · 로컬 청구 해제 · 쿼터 환불)!
    h.advanceMs(15_000);
    h.mockState.quoteCallCount = 0;
    h.mockState.orderbookCallCount = 0;
    h.mockState.buyingPowerDelayMs = 4_500;
    h.mockState.onOrderbookCall = (callIndex) => {
      h.mockState.orderbookDelayMs = callIndex === 1 ? 4_000 : 7_900;
    };
    const dispatchExpireCtx = h.makeBuyContext('fail-closed-dispatch-quote-over-8s-after-recovery');
    const expiredAtDispatch = await h.paper.submit(
      {
        requestId: randomUUID(),
        code: '005930',
        side: 'buy',
        qty: 1,
        price: 70_100,
      },
      (_waitMs?: number, signalCtx?: AutopilotSignalCheckContext) => {
        if (signalCtx?.stage === 'pre_reserve') {
          h.advanceMs(200);
        }
      },
      undefined,
      undefined,
      dispatchExpireCtx,
    );
    assert.equal(expiredAtDispatch.status, 'rejected');
    assert.equal(expiredAtDispatch.notSent, true);
    assert.equal(expiredAtDispatch.quotaRefunded, true);
    assert.match(expiredAtDispatch.message, /전송 직전 현재가 유효기간\(8초\)이 만료/);
    assert.equal(h.mockState.quoteCallCount, 2, 'beforeDispatch 만료 시 추가 quote 복구 재조회 없이 종결');
    assert.equal(h.mockState.orderbookCallCount, 2);
    assert.equal(h.submittedOrders.length, 0, '브로커 /order-cash POST 0건 보장');
    assert.equal(
      h.store.hasAutopilotClaim(dispatchExpireCtx.signalKey),
      false,
      '전송 직전 시세 만료 미전송 종결 시 예약된 autopilot claim이 반드시 해제되어야 한다',
    );
  } finally {
    h.cleanup();
  }
});

test('이슈 #527 PR-A [3]: 기존 보유분 추가 매수 시 복구 재조회된 quote.price 상승으로 effectiveMaxPosition을 초과하면 즉시 차단한다', async (t) => {
  const h = createIssue527PrAHarness(t);
  try {
    // 종목별 한도 5,060,000원, 기보유 100주:
    // - 초기 quote.price = 50,000원 -> 100 * 50,000 + 50,200 = 5,050,200 <= 5,060,000 (초기 통과)
    // - 8.5초 경과 복구 재조회 시 quote.price = 50,150원 -> 100 * 50,150 + 50,200 = 5,065,200 > 5,060,000 (차단!)
    h.store.update((s) => {
      s.risk.maxPosition = 5_060_000;
      s.risk.maxOrder = 500_000;
    });
    h.store.updateAutopilotPolicy(h.store.autopilotConfig().revision, {
      maxPositionAmount: 5_060_000,
      maxOrderAmount: 500_000,
      maxSlippageTicks: 5,
    });
    h.mockState.positions = [
      {
        pdno: '005930',
        prdt_name: '삼성전자',
        hldg_qty: '100',
        ord_psbl_qty: '100',
        pchs_avg_pric: '49500',
        prpr: '50000',
      },
    ];
    h.mockState.quotesByCode.set('005930', {
      price: 50_000,
      upper: 65_000,
      lower: 35_000,
      tickSize: 50,
      stopped: false,
      liquidation: false,
      volume: 400_000,
    });
    h.mockState.booksByCode.set('005930', {
      asks: [{ price: 50_200, qty: 20 }],
      bids: [{ price: 50_150, qty: 20 }],
    });
    h.mockState.buyingPowerDelayMs = 4_500;
    h.mockState.onOrderbookCall = (callIndex) => {
      h.mockState.orderbookDelayMs = callIndex === 1 ? 4_000 : 500;
    };
    h.mockState.onQuoteCall = (callIndex) => {
      if (callIndex === 2) {
        h.mockState.quotesByCode.set('005930', {
          price: 50_150,
          upper: 65_000,
          lower: 35_000,
          tickSize: 50,
          stopped: false,
          liquidation: false,
          volume: 450_000,
        });
      }
    };

    await assert.rejects(
      () =>
        h.paper.submit(
          {
            requestId: randomUUID(),
            code: '005930',
            side: 'buy',
            qty: 1,
            price: 50_200,
          },
          () => {},
          undefined,
          undefined,
          h.makeBuyContext('recovery-quote-exceeds-effective-max-position'),
        ),
      (err: unknown) =>
        err instanceof KisNotSent && err.message === 'KIS 종목별 투자 한도를 초과했습니다.',
    );
    assert.equal(h.mockState.quoteCallCount, 2);
    assert.equal(h.submittedOrders.length, 0);
  } finally {
    h.cleanup();
  }
});

test('이슈 #527 PR-A [4]: 복구 재조회 시 quote.stopped === true 또는 orderbook 재조회 직후 isRealtimeHalted === true 감지 시 즉시 차단한다', async (t) => {
  const h = createIssue527PrAHarness(t);
  try {
    // 4-A) 복구 재조회된 quote.stopped === true -> 거래정지 즉시 차단
    h.mockState.buyingPowerDelayMs = 4_500;
    h.mockState.onOrderbookCall = (callIndex) => {
      h.mockState.orderbookDelayMs = callIndex === 1 ? 4_000 : 500;
    };
    h.mockState.onQuoteCall = (callIndex) => {
      if (callIndex === 2) {
        h.mockState.quotesByCode.set('005930', {
          ...h.mockState.defaultQuote,
          stopped: true,
        });
      }
    };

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
          h.makeBuyContext('recovery-quote-stopped'),
        ),
      (err: unknown) =>
        err instanceof KisNotSent && err.message === '거래정지 종목은 주문할 수 없습니다.',
    );
    assert.equal(h.submittedOrders.length, 0);
    assert.equal(h.mockState.orderbookCallCount, 1, 'quote.stopped 확정 즉시 중단되어 2차 orderbook 조회 불필요');

    // 4-B) 복구 quote는 정상이나 2차 orderbook 재조회 도중 실시간 WS VI/거래정지(isRealtimeHalted=true) 유입 시 즉시 차단
    h.advanceMs(15_000);
    h.mockState.quotesByCode.delete('005930');
    h.mockState.onQuoteCall = undefined;
    h.mockState.quoteCallCount = 0;
    h.mockState.orderbookCallCount = 0;
    h.mockState.realtimeHalted = false;
    h.mockState.onOrderbookCall = (callIndex) => {
      if (callIndex === 1) {
        h.mockState.orderbookDelayMs = 4_000;
      } else {
        h.mockState.orderbookDelayMs = 500;
        h.mockState.realtimeHalted = true;
      }
    };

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
          h.makeBuyContext('recovery-orderbook-realtime-halted'),
        ),
      (err: unknown) =>
        err instanceof KisNotSent && /변동성완화장치\(VI\)/.test(err.message),
    );
    assert.equal(h.mockState.quoteCallCount, 2);
    assert.equal(h.mockState.orderbookCallCount, 2);
    assert.equal(h.submittedOrders.length, 0);
  } finally {
    h.cleanup();
  }
});

test('이슈 #527 PR-A [5]: service.ts executeEntrySignal에서 1차 orderbook 조회 후 quote 만료 임박 시 quote -> orderbook 쌍 1회 갱신으로 2초 호가 TTL 및 8초 시세 TTL을 동시 충족한다', async (t) => {
  const h = createIssue527PrAHarness(t);
  store.seedBarsFor527(h);
  const autopilot = new PaperAutopilot({
    store: h.store,
    kis: h.kis,
    paper: h.paper,
    realtime: h.realtime,
    sync: h.sync,
    dedicatedRun: false,
    now: h.now,
    notice: KRX_NOTICE,
  });

  try {
    await autopilot.arm({});
    const sock = h.sockets.at(-1)!;
    sock.emit('open');
    sock.acknowledgeAll(
      autopilot.snapshot().signalBook!.subscribedCodes,
      TEST_HTS_ID,
    );
    await new Promise((r) => setImmediate(r));
    await autopilot.flushQueue();
    assert.equal(autopilot.snapshot().phase, 'live_ws');

    const bookRow = h.store.autopilotSignalBook(h.account, TEST_DAY_ISO)!;
    const seededBook: PaperAutopilotSignalBook = {
      ...bookRow.book,
      subscribedCodes: ['005930'],
      candidates: [
        makeCandidate({
          code: '005930',
          lastClose: 70_000,
          entryTriggerPrice: 69_500,
          stopPrice: 67_500,
          allocatedBudget: 500_000,
          originalAllocatedBudget: 500_000,
          exposureRoom: 2_000_000,
        }),
      ],
    };
    h.store.saveAutopilotSignalBook(
      h.account,
      TEST_DAY_ISO,
      bookRow.inputsHash,
      seededBook,
      new Date(h.now()).toISOString(),
    );

    // 1차 orderbook이 7,000ms 지연(quote 잔여 수명 1,000ms < 1,500ms 안전 여유 -> 만료 임박!),
    // 이어지는 갱신 quote가 2,200ms(> 2,000ms: 만약 quote만 단독 재조회했다면 기존 orderbook이 2.2s > 2s ORDERBOOK_STALE로 실패!),
    // 갱신 orderbook이 1,100ms(<= 2,000ms) 소요되는 시나리오
    h.mockState.onQuoteCall = (callIndex) => {
      h.mockState.quoteDelayMs = callIndex === 1 ? 500 : 2_200;
    };
    h.mockState.onOrderbookCall = (callIndex) => {
      h.mockState.orderbookDelayMs = callIndex === 1 ? 7_000 : 1_100;
    };
    h.mockState.buyingPowerDelayMs = 800;
    h.mockState.balanceDelayMs = 400;
    h.mockState.dailyOrdersDelayMs = 400;

    let streamVol = 1_000_000;
    h.mockState.onBeforeEndpoint = () => {
      streamVol += 20;
      sock.frame(
        buildWsPriceFrame('005930', 70_000, streamVol, kstHmsFromMs(h.now()), TEST_DAY_COMPACT),
      );
    };

    assert.equal(
      shouldRefreshEntryQuoteOrderbookPair({
        quote: { receivedAt: new Date(h.now() - 7_000).toISOString() },
        orderbook: { observedAt: new Date(h.now()).toISOString() },
        nowMs: h.now(),
        minimumRequestWaitMs: 0,
      }),
      true,
      'quote 경과 7,000ms(만료 임박) 시 쌍 갱신 판정이 true여야 한다',
    );

    h.mockState.quoteCallCount = 0;
    h.mockState.orderbookCallCount = 0;
    h.mockState.buyingPowerCallCount = 0;
    h.restTrace.length = 0;

    streamVol += 20;
    sock.frame(
      buildWsPriceFrame('005930', 70_000, streamVol, kstHmsFromMs(h.now()), TEST_DAY_COMPACT),
    );
    await autopilot.flushQueue();

    assert.equal(h.submittedOrders.length, 1, '쌍 갱신 후 2초 호가 TTL·8초 시세 TTL을 모두 충족해 정상 접수');
    assert.equal(h.mockState.quoteCallCount, 2, 'service.ts 1차 quote + 쌍 갱신 quote(paper.ts는 신선 prefetchedQuote 재사용)');
    assert.equal(
      h.mockState.orderbookCallCount,
      3,
      'service.ts 1차 orderbook + 쌍 갱신 orderbook + paper.ts 전송 직전 orderbook',
    );
    assert.equal(
      h.mockState.buyingPowerCallCount,
      1,
      '조건부 prefetchedBuyingPower 재사용으로 매수 전체 경로에서 buyingPower REST 호출은 총 1회',
    );

    // 5-B) 쌍 1회 갱신 후에도 2차 orderbook이 8,500ms 지연되어 재초과 시 무한 루프 없이 매수 보류로 안전 종료(주문 POST 추가 0건)
    h.mockState.brokerOrders[0]!.tot_ccld_qty = h.mockState.brokerOrders[0]!.ord_qty;
    h.mockState.brokerOrders[0]!.rmn_qty = '0';
    await h.paper.refresh(true);
    h.advanceMs(65_000);
    h.store.saveAutopilotSignalBook(
      h.account,
      TEST_DAY_ISO,
      bookRow.inputsHash,
      {
        ...seededBook,
        candidates: [
          makeCandidate({
            code: '005930',
            asOfDate: '20261208',
            lastClose: 70_000,
            entryTriggerPrice: 69_500,
            stopPrice: 67_500,
            allocatedBudget: 500_000,
            originalAllocatedBudget: 500_000,
            exposureRoom: 2_000_000,
          }),
        ],
      },
      new Date(h.now()).toISOString(),
    );
    h.mockState.onQuoteCall = undefined;
    h.mockState.onOrderbookCall = undefined;
    h.mockState.quoteDelayMs = 500;
    h.mockState.orderbookDelayMs = 8_500;
    h.mockState.quoteCallCount = 0;
    h.mockState.orderbookCallCount = 0;
    const submittedBeforeHold = h.submittedOrders.length;

    streamVol += 20;
    sock.frame(
      buildWsPriceFrame('005930', 70_000, streamVol, kstHmsFromMs(h.now()), TEST_DAY_COMPACT),
    );
    await autopilot.flushQueue();

    assert.equal(h.submittedOrders.length, submittedBeforeHold, '재초과 시 매수 주문 미전송');
    assert.equal(h.mockState.quoteCallCount, 2, '1차 조회 + 쌍 갱신 1회(총 2회), 무한 재조회 루프 없음');
    assert.equal(h.mockState.orderbookCallCount, 2);
    assert.ok(
      autopilot
        .snapshot()
        .events.some(
          (e) =>
            e.title === '매수 보류 (005930)' &&
            e.detail.includes('현재가 수신 시각이 8초 유효기간을 초과했습니다.'),
        ),
      '쌍 1회 갱신 후 재초과 시 기존 매수 보류 이벤트가 유지되어야 한다',
    );
  } finally {
    h.mockState.onBeforeEndpoint = undefined;
    autopilot.close();
    h.cleanup();
  }
});

test('이슈 #527 PR-A [6]: 조건부 prefetchedBuyingPower 재사용 — 전 조건 일치 시 중복 호출 0회, 가용현금·미체결·단가·종목·TTL·미해결 주문 중 1건이라도 위반 시 실시간 kis.buyingPower 폴백', async (t) => {
  const h = createIssue527PrAHarness(t);
  try {
    await h.paper.refresh(true);
    const settleLastOrder = async () => {
      const last = h.mockState.brokerOrders.at(-1);
      if (last) {
        last.tot_ccld_qty = last.ord_qty;
        last.tot_ccld_amt = String(Number(last.ord_qty) * Number(last.ord_unpr || '91000'));
        last.rmn_qty = '0';
        if (last.sll_buy_dvsn_cd === '02') {
          const addedQty = Number(last.ord_qty);
          const existing = h.mockState.positions.find((p) => p.pdno === last.pdno);
          if (existing) {
            const nextQty = Number(existing.hldg_qty) + addedQty;
            existing.hldg_qty = String(nextQty);
            existing.ord_psbl_qty = String(nextQty);
          } else {
            h.mockState.positions.push({
              pdno: last.pdno,
              prdt_name: last.prdt_name,
              hldg_qty: String(addedQty),
              ord_psbl_qty: String(addedQty),
              pchs_avg_pric: last.ord_unpr || '70100',
              prpr: last.ord_unpr || '70100',
            });
          }
        }
      }
      await h.paper.refresh(true);
      h.advanceMs(2_000);
    };

    const requireConfirmedFilledBuySnapshot = (): TodayFilledBuySnapshot => {
      const snap = computeTodayFilledBuyAmountSnapshot({
        dayCompact: TEST_DAY_COMPACT,
        brokerOrders: h.paper.peekLatestDayBrokerOrders(TEST_DAY_COMPACT),
        localOrders: h.store.paperOrdersAll(),
        claimsByReq: h.store.autopilotClaimsByRequestId(h.account),
      });
      assert.notEqual(snap, null, '선행 refresh 이후 확정 체결 스냅샷은 null이 아니어야 한다');
      return snap!;
    };

    const makeSnapshot = (
      overrides?: Partial<AutopilotPrefetchedBuyingPower>,
    ): AutopilotPrefetchedBuyingPower => {
      const settlement = h.mockState.settlementCash ?? h.mockState.cash;
      const bal = { cash: h.mockState.cash, settlementCash: settlement };
      const filledSnap = requireConfirmedFilledBuySnapshot();
      return {
        code: '005930',
        queriedPrice: 70_100,
        qty: 100,
        cash: 10_000_000,
        observedAtMs: h.now() - 1_000,
        snapshotTradableCash: resolveAutopilotTradableCash(bal),
        snapshotTradableCashSource: 'settlement',
        snapshotBalanceCash: h.mockState.cash,
        snapshotSettlementCash: settlement,
        snapshotOpenBuyReserve: 0,
        snapshotFilledBuyAmount: filledSnap.totalAmount,
        snapshotFilledBuyFingerprint: filledSnap.fingerprint,
        ...overrides,
      };
    };

    // 6-A) 전 조건 일치 시 kis.buyingPower 중복 호출 0회
    h.mockState.buyingPowerCallCount = 0;
    const reusedOrder = await h.paper.submit(
      { requestId: randomUUID(), code: '005930', side: 'buy', qty: 2, price: 70_100 },
      () => {},
      undefined,
      undefined,
      h.makeBuyContext('prefetch-bp-all-matched', {
        prefetchedBuyingPower: makeSnapshot(),
      }),
    );
    assert.equal(reusedOrder.status, 'accepted');
    assert.equal(h.mockState.buyingPowerCallCount, 0, '전 조건 일치 시 paper.submit 중복 buyingPower 호출 0회');
    await settleLastOrder();

    // 6-B) 전 조건 일치하더라도 브로커 직전 power.qty / power.cash 하드 캡은 100% 보존되어 초과 주문을 차단
    h.mockState.buyingPowerCallCount = 0;
    await assert.rejects(
      () =>
        h.paper.submit(
          { requestId: randomUUID(), code: '005930', side: 'buy', qty: 5, price: 70_100 },
          () => {},
          undefined,
          undefined,
          h.makeBuyContext('prefetch-bp-hard-cap-preserved', {
            prefetchedBuyingPower: makeSnapshot({ qty: 4 }),
          }),
        ),
      (err: unknown) =>
        err instanceof KisNotSent && /매수 가능 수량 또는 현금이 부족/.test(err.message),
    );
    assert.equal(h.mockState.buyingPowerCallCount, 0);
    h.advanceMs(12_000);

    // 6-C) 가용현금(settlementCash) 변동 시 실시간 kis.buyingPower 폴백
    const snapBeforeCashChange = makeSnapshot();
    h.mockState.settlementCash = 9_500_000;
    h.mockState.buyingPowerCallCount = 0;
    const cashChangedOrder = await h.paper.submit(
      { requestId: randomUUID(), code: '005930', side: 'buy', qty: 1, price: 70_100 },
      () => {},
      undefined,
      undefined,
      h.makeBuyContext('prefetch-bp-fallback-cash-changed', {
        prefetchedBuyingPower: snapBeforeCashChange,
      }),
    );
    assert.equal(cashChangedOrder.status, 'accepted');
    assert.equal(h.mockState.buyingPowerCallCount, 1, '가용현금 변동 시 kis.buyingPower 실조회 폴백 필수');
    await settleLastOrder();

    // 6-D) 미체결 매수 예약금 변동 시 실시간 kis.buyingPower 폴백
    h.mockState.buyingPowerCallCount = 0;
    const reserveMismatchOrder = await h.paper.submit(
      { requestId: randomUUID(), code: '005930', side: 'buy', qty: 1, price: 70_100 },
      () => {},
      undefined,
      undefined,
      h.makeBuyContext('prefetch-bp-fallback-reserve-changed', {
        prefetchedBuyingPower: makeSnapshot({ snapshotOpenBuyReserve: 70_100 }),
      }),
    );
    assert.equal(reserveMismatchOrder.status, 'accepted');
    assert.equal(h.mockState.buyingPowerCallCount, 1, '미체결 매수 예약금 불일치 시 kis.buyingPower 실조회 폴백 필수');
    await settleLastOrder();

    // 6-E) 단가 불일치(주문단가 70,100원 > 프리페치 조회단가 70,000원) 시 실시간 kis.buyingPower 폴백
    h.mockState.buyingPowerCallCount = 0;
    const priceMismatchOrder = await h.paper.submit(
      { requestId: randomUUID(), code: '005930', side: 'buy', qty: 1, price: 70_100 },
      () => {},
      undefined,
      undefined,
      h.makeBuyContext('prefetch-bp-fallback-price-mismatch', {
        prefetchedBuyingPower: makeSnapshot({ queriedPrice: 70_000 }),
      }),
    );
    assert.equal(priceMismatchOrder.status, 'accepted');
    assert.equal(h.mockState.buyingPowerCallCount, 1, '더 비싼 주문단가 요청 시 보수적으로 kis.buyingPower 실조회 폴백');
    await settleLastOrder();

    // 6-F) 단기 TTL(> 8,000ms) 만료 시 실시간 kis.buyingPower 폴백
    h.mockState.buyingPowerCallCount = 0;
    const ttlExpiredOrder = await h.paper.submit(
      { requestId: randomUUID(), code: '005930', side: 'buy', qty: 1, price: 70_100 },
      () => {},
      undefined,
      undefined,
      h.makeBuyContext('prefetch-bp-fallback-ttl-expired', {
        prefetchedBuyingPower: makeSnapshot({
          observedAtMs: h.now() - (MAX_BUY_QUOTE_AGE_MS + 1),
        }),
      }),
    );
    assert.equal(ttlExpiredOrder.status, 'accepted');
    assert.equal(h.mockState.buyingPowerCallCount, 1, '8초 TTL 초과 시 kis.buyingPower 실조회 폴백');
    await settleLastOrder();

    // 6-G) 미해결 로컬 주문(unknown / sending) 존재 및 타 종목 스냅샷 시 canReusePrefetchedBuyingPower === false 검증
    const validSnap = makeSnapshot();
    const validFilledSnap: TodayFilledBuySnapshot = {
      totalAmount: validSnap.snapshotFilledBuyAmount,
      fingerprint: validSnap.snapshotFilledBuyFingerprint,
    };
    assert.equal(
      canReusePrefetchedBuyingPower({
        prefetched: validSnap,
        code: '005930',
        requiredUnitPrice: 70_100,
        orderQty: 1,
        orderAmount: 70_100,
        nowMs: h.now(),
        refreshedBalance: {
          cash: h.mockState.cash,
          totalEquity: h.mockState.totalEquity,
          positions: [],
          ...(h.mockState.settlementCash !== undefined
            ? { settlementCash: h.mockState.settlementCash }
            : {}),
        },
        postOrderBalanceRefetched: false,
        refreshedOpenBuyReserve: 0,
        refreshedFilledBuySnapshot: validFilledSnap,
        hasUnresolvedLocalOrder: true,
      }),
      false,
      '미해결 로컬 주문(unknown/sending)이 1건이라도 있으면 재사용 불가',
    );
    assert.equal(
      canReusePrefetchedBuyingPower({
        prefetched: { ...validSnap, code: '000660' },
        code: '005930',
        requiredUnitPrice: 70_100,
        orderQty: 1,
        orderAmount: 70_100,
        nowMs: h.now(),
        refreshedBalance: {
          cash: h.mockState.cash,
          totalEquity: h.mockState.totalEquity,
          positions: [],
          ...(h.mockState.settlementCash !== undefined
            ? { settlementCash: h.mockState.settlementCash }
            : {}),
        },
        postOrderBalanceRefetched: false,
        refreshedOpenBuyReserve: 0,
        refreshedFilledBuySnapshot: validFilledSnap,
        hasUnresolvedLocalOrder: false,
      }),
      false,
      '종목코드 불일치 시 재사용 불가',
    );
    assert.equal(
      canReusePrefetchedBuyingPower({
        prefetched: { ...validSnap, queriedPrice: 70_200, qty: 5 },
        code: '005930',
        requiredUnitPrice: 70_100,
        orderQty: 5,
        orderAmount: 350_500,
        nowMs: h.now(),
        refreshedBalance: {
          cash: h.mockState.cash,
          totalEquity: h.mockState.totalEquity,
          positions: [],
          ...(h.mockState.settlementCash !== undefined
            ? { settlementCash: h.mockState.settlementCash }
            : {}),
        },
        postOrderBalanceRefetched: false,
        refreshedOpenBuyReserve: 0,
        refreshedFilledBuySnapshot: validFilledSnap,
        hasUnresolvedLocalOrder: false,
      }),
      true,
      '보수적 상단 단가(70,200원 >= 70,100원)로 조회된 스냅샷 한도 내에서는 안전 재사용 가능',
    );
    assert.equal(
      canReusePrefetchedBuyingPower({
        prefetched: { ...validSnap, queriedPrice: 70_200, qty: 4 },
        code: '005930',
        requiredUnitPrice: 70_100,
        orderQty: 5,
        orderAmount: 350_500,
        nowMs: h.now(),
        refreshedBalance: {
          cash: h.mockState.cash,
          totalEquity: h.mockState.totalEquity,
          positions: [],
          ...(h.mockState.settlementCash !== undefined
            ? { settlementCash: h.mockState.settlementCash }
            : {}),
        },
        postOrderBalanceRefetched: false,
        refreshedOpenBuyReserve: 0,
        refreshedFilledBuySnapshot: validFilledSnap,
        hasUnresolvedLocalOrder: false,
      }),
      false,
      '상단 단가 조회 스냅샷 수량을 초과하면 오거절 방지를 위해 실시간 buyingPower 폴백(false) 반환',
    );

    // 6-H) [1R Major-1 회귀 1] dnca_fallback(settlementCash 미확정/undefined) 출처일 때:
    //      가용현금 수치(10,000,000원)·종목·단가·TTL·잔고 cash·미체결 0·체결액이 100% 동일해도
    //      출처가 dnca_fallback으로 강등된 것만으로 재사용을 차단하고 실시간 kis.buyingPower로 폴백!
    h.mockState.settlementCash = h.mockState.cash;
    await h.paper.refresh(true);
    const snapBeforeDncaFallback = makeSnapshot();
    const prevSettlement = h.mockState.settlementCash;
    h.mockState.settlementCash = undefined;
    h.mockState.buyingPowerQty = 1;
    h.mockState.buyingPowerCash = 80_000;
    h.mockState.buyingPowerCallCount = 0;
    const submittedBeforeDncaBlock = h.submittedOrders.length;
    await assert.rejects(
      () =>
        h.paper.submit(
          { requestId: randomUUID(), code: '005930', side: 'buy', qty: 2, price: 70_100 },
          () => {},
          undefined,
          undefined,
          h.makeBuyContext('prefetch-bp-dnca-fallback-must-query-live', {
            prefetchedBuyingPower: snapBeforeDncaFallback,
          }),
        ),
      (err: unknown) =>
        err instanceof KisNotSent && /매수 가능 수량 또는 현금이 부족/.test(err.message),
    );
    assert.equal(
      h.mockState.buyingPowerCallCount,
      1,
      'dnca_fallback(settlementCash undefined) 구간은 항상 실시간 kis.buyingPower로 Fail-Closed 폴백해야 한다',
    );
    assert.equal(h.submittedOrders.length, submittedBeforeDncaBlock);

    h.mockState.settlementCash = prevSettlement;
    h.mockState.buyingPowerQty = 100;
    h.mockState.buyingPowerCash = 10_000_000;
    await h.paper.refresh(true);
    h.advanceMs(12_000);

    // 6-I) [1R Major-1 회귀 2] 프리페치 직후 8초 내 다른 매수 주문이 전량 체결(filled > 0, remaining === 0)되고
    //      balance -> dailyOrders read-skew / settlementStale로 balance.cash·settlementCash·openBuyReserve가 모두 불변으로 보이는 상황:
    //      refreshedFilledBuyAmount !== snapshotFilledBuyAmount 불일치로 즉시 실시간 kis.buyingPower 폴백 후 하드 캡 차단!
    const snapBeforeInterveningFill = makeSnapshot();
    const manualFilledReqId = randomUUID();
    const manualBrokerId = '00998877';
    const manualFilledLocal: PaperOrder = {
      requestId: manualFilledReqId,
      code: '000660',
      side: 'buy',
      qty: 90,
      price: 100_000,
      createdAt: new Date(h.now()).toISOString(),
      tradeDate: TEST_DAY_COMPACT,
      status: 'filled',
      brokerId: manualBrokerId,
      organization: '01234',
      filled: 90,
      remaining: 0,
      fillAmount: 9_000_000,
      signalSource: 'manual',
      message: '수동 지정가 매수 전량 체결',
    };
    h.store.savePaper(manualFilledLocal, { actor: 'local-user', action: 'response', before: 'sending' });
    h.mockState.brokerOrders.push({
      odno: manualBrokerId,
      ord_gno_brno: '01234',
      ord_dt: TEST_DAY_COMPACT,
      pdno: '000660',
      prdt_name: 'SK하이닉스',
      sll_buy_dvsn_cd: '02',
      ord_qty: '90',
      ord_unpr: '100000',
      ord_dvsn_cd: '00',
      tot_ccld_qty: '90',
      tot_ccld_amt: '9000000',
      avg_prvs: '100000',
      rmn_qty: '0',
      cncl_yn: 'N',
    });
    // read-skew 가정: inquire-balance의 cash·settlementCash는 프리페치 시점과 1원도 바뀌지 않았고 openBuyReserve도 0이나,
    // 실제 KIS VTTC8908R(buyingPower)은 직전 9,000,000원 체결을 반영해 100,000원(1주)만 가능!
    h.mockState.buyingPowerQty = 1;
    h.mockState.buyingPowerCash = 100_000;
    h.mockState.buyingPowerCallCount = 0;
    const submittedBeforeReadSkewBlock = h.submittedOrders.length;

    await assert.rejects(
      () =>
        h.paper.submit(
          { requestId: randomUUID(), code: '005930', side: 'buy', qty: 2, price: 70_100 },
          () => {},
          undefined,
          undefined,
          h.makeBuyContext('prefetch-bp-readskew-intervening-fill-must-fallback', {
            prefetchedBuyingPower: snapBeforeInterveningFill,
          }),
        ),
      (err: unknown) =>
        err instanceof KisNotSent && /매수 가능 수량 또는 현금이 부족/.test(err.message),
    );
    assert.equal(
      h.mockState.buyingPowerCallCount,
      1,
      '전량 체결(remaining=0) read-skew 구간에서도 refreshedFilledBuyAmount 불일치로 즉시 실시간 kis.buyingPower를 호출해야 한다',
    );
    assert.equal(h.submittedOrders.length, submittedBeforeReadSkewBlock);
  } finally {
    h.cleanup();
  }
});

test('이슈 #527 PR-A [6-J]: service.ts executeEntrySignal 통합 경로 — marketable_limit 다단계 호가 수량 축소(chosenPrice > finalPrice) 시 보수적 재사용(1회) 및 dnca_fallback 시 실조회 폴백(2회)', async (t) => {
  // 1) 확정 settlement 출처 + 다단계 호가(ask1=70,100원 3주, ask2=70,200원 10주):
  //    예산 500,000원으로는 7주(chosenPrice=70,200원) 계획 진입 후 kis.buyingPower('005930', 70200)가
  //    { qty: 3, cash: 250_000 }을 반환해 3주로 축소 & finalPrice=70,100원으로 재정렬!
  //    PaperBroker.submit에서는 queriedPrice(70,200) >= requiredUnitPrice(70,100) 및 한도 이내이므로 중복 호출 0회(총 1회)로 통과!
  const h = createIssue527PrAHarness(t);
  store.seedBarsFor527(h);
  h.store.updateAutopilotPolicy(h.store.autopilotConfig().revision, {
    executionMode: 'live_paper',
    buyOrderMode: 'marketable_limit',
    maxSlippageTicks: 3,
  });
  const autopilot = new PaperAutopilot({
    store: h.store,
    kis: h.kis,
    paper: h.paper,
    realtime: h.realtime,
    sync: h.sync,
    dedicatedRun: false,
    now: h.now,
    notice: KRX_NOTICE,
  });

  try {
    await autopilot.arm({});
    const sock = h.sockets.at(-1)!;
    sock.emit('open');
    sock.acknowledgeAll(autopilot.snapshot().signalBook!.subscribedCodes, TEST_HTS_ID);
    await new Promise((r) => setImmediate(r));
    await autopilot.flushQueue();
    assert.equal(autopilot.snapshot().phase, 'live_ws');

    const bookRow = h.store.autopilotSignalBook(h.account, TEST_DAY_ISO)!;
    h.store.saveAutopilotSignalBook(
      h.account,
      TEST_DAY_ISO,
      bookRow.inputsHash,
      {
        ...bookRow.book,
        subscribedCodes: ['005930'],
        candidates: [
          makeCandidate({
            code: '005930',
            lastClose: 70_000,
            entryTriggerPrice: 69_500,
            stopPrice: 67_500,
            allocatedBudget: 500_000,
            originalAllocatedBudget: 500_000,
            exposureRoom: 2_000_000,
          }),
        ],
      },
      new Date(h.now()).toISOString(),
    );

    h.mockState.booksByCode.set('005930', {
      asks: [
        { price: 70_100, qty: 3 },
        { price: 70_200, qty: 10 },
      ],
      bids: [
        { price: 70_000, qty: 20 },
        { price: 69_900, qty: 20 },
      ],
    });
    h.mockState.buyingPowerQty = 3;
    h.mockState.buyingPowerCash = 250_000;
    h.mockState.buyingPowerCallCount = 0;
    h.restTrace.length = 0;

    sock.frame(
      buildWsPriceFrame('005930', 70_000, 1_000_100, kstHmsFromMs(h.now()), TEST_DAY_COMPACT),
    );
    await autopilot.flushQueue();

    assert.equal(h.submittedOrders.length, 1);
    assert.equal(h.submittedOrders[0]!.body.ORD_QTY, '3');
    assert.equal(h.submittedOrders[0]!.body.ORD_UNPR, '70100');
    assert.equal(
      h.mockState.buyingPowerCallCount,
      1,
      '다단계 호가 수량 축소(chosenPrice 70,200 > finalPrice 70,100) 시 보수적 단가 재사용으로 buyingPower 총 1회만 호출',
    );
    const bpCalls1 = h.restTrace.filter((r) => r.endpoint.endsWith('/inquire-psbl-order'));
    assert.equal(bpCalls1.length, 1);
    assert.equal(bpCalls1[0]!.ordUnpr, '70200');
  } finally {
    autopilot.close();
    h.cleanup();
  }

  // 2) dnca_fallback(settlementCash = undefined) 격리 통합 경로:
  //    executeEntrySignal 계획 1회 + PaperBroker.submit 실시간 폴백 1회 = 총 2회 호출 확인
  const h2 = createIssue527PrAHarness(t);
  h2.mockState.settlementCash = undefined;
  store.seedBarsFor527(h2);
  const autopilot2 = new PaperAutopilot({
    store: h2.store,
    kis: h2.kis,
    paper: h2.paper,
    realtime: h2.realtime,
    sync: h2.sync,
    dedicatedRun: false,
    now: h2.now,
    notice: KRX_NOTICE,
  });

  try {
    await autopilot2.arm({});
    const sock2 = h2.sockets.at(-1)!;
    sock2.emit('open');
    sock2.acknowledgeAll(autopilot2.snapshot().signalBook!.subscribedCodes, TEST_HTS_ID);
    await new Promise((r) => setImmediate(r));
    await autopilot2.flushQueue();
    assert.equal(autopilot2.snapshot().phase, 'live_ws');

    const bookRow2 = h2.store.autopilotSignalBook(h2.account, TEST_DAY_ISO)!;
    h2.store.saveAutopilotSignalBook(
      h2.account,
      TEST_DAY_ISO,
      bookRow2.inputsHash,
      {
        ...bookRow2.book,
        subscribedCodes: ['005930'],
        candidates: [
          makeCandidate({
            code: '005930',
            lastClose: 70_000,
            entryTriggerPrice: 69_500,
            stopPrice: 67_500,
            allocatedBudget: 500_000,
            originalAllocatedBudget: 500_000,
            exposureRoom: 2_000_000,
          }),
        ],
      },
      new Date(h2.now()).toISOString(),
    );

    h2.mockState.buyingPowerCallCount = 0;
    sock2.frame(
      buildWsPriceFrame('005930', 70_000, 1_000_200, kstHmsFromMs(h2.now()), TEST_DAY_COMPACT),
    );
    await autopilot2.flushQueue();

    assert.equal(h2.submittedOrders.length, 1);
    assert.equal(
      h2.mockState.buyingPowerCallCount,
      2,
      'dnca_fallback 구간에서는 executeEntrySignal 계획 1회 + PaperBroker.submit 실시간 폴백 1회 총 2회 호출',
    );
  } finally {
    autopilot2.close();
    h2.cleanup();
  }
});

test('이슈 #527 PR-A [7]: 시장가 매수 복구 재조회 시 quote.upper 평가 불변식이 보존되며, 상한가 기준 불일치 시 Fail-Closed 차단한다', async (t) => {
  const h = createIssue527PrAHarness(t);
  try {
    const marketPolicy: PaperAutopilotPolicy = {
      ...DEFAULT_PAPER_AUTOPILOT_POLICY,
      executionMode: 'live_paper',
      buyOrderMode: 'market',
    };
    h.store.updateAutopilotPolicy(h.store.autopilotConfig().revision, {
      executionMode: 'live_paper',
      buyOrderMode: 'market',
    });

    // 7-A) 시장가 매수 8.5초 지연 복구 재조회 후 동일 상한가(91,000원) 유지 -> quote.upper * qty(182,000원) 예약 불변 보존 & 정상 접수
    h.mockState.buyingPowerDelayMs = 4_500;
    h.mockState.onOrderbookCall = (callIndex) => {
      h.mockState.orderbookDelayMs = callIndex === 1 ? 4_000 : 800;
    };

    const marketSignalKey = computeAutopilotSignalKey({
      account: h.account,
      day: TEST_DAY_ISO,
      code: '005930',
      intent: 'entry',
      signalBucket: 'market-buy-upper-invariant-ok',
    });
    const marketOrder = await h.paper.submit(
      {
        requestId: randomUUID(),
        code: '005930',
        side: 'buy',
        qty: 2,
        price: 0,
        orderType: 'market',
      },
      () => {},
      undefined,
      undefined,
      h.makeBuyContext('market-buy-upper-invariant-ok', {
        signalKey: marketSignalKey,
        policy: marketPolicy,
        expectedPolicyRevision: h.store.autopilotConfig().revision,
      }),
    );
    assert.equal(marketOrder.status, 'accepted');
    assert.equal(h.submittedOrders.length, 1);
    assert.equal(h.submittedOrders[0]!.body.ORD_DVSN, '01');
    assert.equal(h.submittedOrders[0]!.body.ORD_UNPR, '0');
    const claim = h.store.autopilotClaimsByRequestId(h.account).get(marketOrder.requestId);
    assert.equal(
      claim?.reservedAmount,
      91_000 * 2,
      '시장가 매수 복구 후에도 예약 금액은 반드시 quote.upper * qty 불변식을 유지해야 한다',
    );
    const bpReq = h.restTrace.find((r) => r.endpoint.endsWith('/inquire-psbl-order'));
    assert.equal(bpReq?.ordUnpr, '91000', '시장가 매수 buyingPower 검증 단가는 quote.upper여야 한다');

    // 체결 정리
    h.mockState.brokerOrders[0]!.tot_ccld_qty = '2';
    h.mockState.brokerOrders[0]!.tot_ccld_amt = '182000';
    h.mockState.brokerOrders[0]!.rmn_qty = '0';
    await h.paper.refresh(true);
    h.advanceMs(5_000);

    // 7-B) 복구 재조회 시 quote.upper가 선행 buyingPower 검증 기준(91,000원)과 달라지면(예: 95,000원) 즉시 Fail-Closed 차단
    h.mockState.quoteCallCount = 0;
    h.mockState.orderbookCallCount = 0;
    h.mockState.onQuoteCall = (callIndex) => {
      if (callIndex === 2) {
        h.mockState.quotesByCode.set('005930', {
          ...h.mockState.defaultQuote,
          upper: 95_000,
        });
      }
    };
    const submittedBefore = h.submittedOrders.length;

    await assert.rejects(
      () =>
        h.paper.submit(
          {
            requestId: randomUUID(),
            code: '005930',
            side: 'buy',
            qty: 2,
            price: 0,
            orderType: 'market',
          },
          () => {},
          undefined,
          undefined,
          h.makeBuyContext('market-buy-upper-changed-blocked', {
            policy: marketPolicy,
            expectedPolicyRevision: h.store.autopilotConfig().revision,
          }),
        ),
      (err: unknown) =>
        err instanceof KisNotSent && /시장가 상한가가 승인 금액을 초과하거나 유효하지 않습니다/.test(err.message),
    );
    assert.equal(h.submittedOrders.length, submittedBefore);
  } finally {
    h.cleanup();
  }
});

test('이슈 #527 PR-A [8 — R2 Major-2 · Major-3 · Major-4 · Minor-1]: 2차 잔고 조회 Fail-Closed · 추정액 제외 및 상쇄 반례 차단 · buyingPower 응답 직후 시각 캡처 · 체결 스냅샷 경계 검증', async (t) => {
  // 8-A) [R2 Minor-1] computeTodayFilledBuyAmountSnapshot 경계 단위 검증:
  //      미관측(undefined), 수량손상, 근거없는 시장가, 지정가/평균가/claim 추정치 의존 -> 전부 null;
  //      매도만 체결 -> 0원/""; 부분체결 후 취소 및 취소 후 추가 체결 -> 확정 fillAmount 및 지문 정밀 변화
  const makeBrokerRow = (overrides: Partial<BrokerOrder> & { brokerId: string }): BrokerOrder => ({
    date: TEST_DAY_COMPACT,
    code: '005930',
    name: '삼성전자',
    side: 'buy',
    qty: 10,
    price: 70_000,
    filled: 0,
    remaining: 10,
    cancelled: false,
    organization: '01234',
    ...overrides,
  });

  assert.equal(
    computeTodayFilledBuyAmountSnapshot({
      dayCompact: TEST_DAY_COMPACT,
      brokerOrders: undefined,
      localOrders: [],
    }),
    null,
    '당일 브로커 주문 미관측(undefined) 시 null 반환',
  );
  assert.equal(
    computeTodayFilledBuyAmountSnapshot({
      dayCompact: TEST_DAY_COMPACT,
      brokerOrders: [
        makeBrokerRow({
          brokerId: '00001001',
          filled: 5,
          remaining: 5,
          fillAmount: 350_000,
          quantityInconsistent: true,
        }),
      ],
      localOrders: [],
    }),
    null,
    '수량 손상(quantityInconsistent=true) 매수 주문 존재 시 null 반환',
  );
  assert.equal(
    computeTodayFilledBuyAmountSnapshot({
      dayCompact: TEST_DAY_COMPACT,
      brokerOrders: [
        makeBrokerRow({
          brokerId: '00001002',
          price: 0,
          orderType: 'market',
          filled: 2,
          remaining: 0,
        }),
      ],
      localOrders: [],
    }),
    null,
    '금액·평균가·claim이 모두 없는 시장가 체결 시 null 반환',
  );
  assert.equal(
    computeTodayFilledBuyAmountSnapshot({
      dayCompact: TEST_DAY_COMPACT,
      brokerOrders: [
        makeBrokerRow({
          brokerId: '00001003',
          price: 100_000,
          filled: 10,
          remaining: 0,
          avgFillPrice: 100_000,
        }),
      ],
      localOrders: [],
      claimsByReq: new Map([['req-est', { reservedAmount: 1_000_000 }]]),
    }),
    null,
    '지정가·평균체결가·claim이 있어도 확정 fillAmount가 누락된 추정 체결은 null 반환',
  );
  assert.deepEqual(
    computeTodayFilledBuyAmountSnapshot({
      dayCompact: TEST_DAY_COMPACT,
      brokerOrders: [
        makeBrokerRow({
          brokerId: '00001004',
          side: 'sell',
          filled: 10,
          remaining: 0,
          fillAmount: 700_000,
        }),
      ],
      localOrders: [],
    }),
    { totalAmount: 0, fingerprint: '' },
    '매도 체결만 존재할 때 매수 체결 스냅샷은 0원 및 빈 지문 반환',
  );
  const partialCancelledSnap = computeTodayFilledBuyAmountSnapshot({
    dayCompact: TEST_DAY_COMPACT,
    brokerOrders: [
      makeBrokerRow({
        brokerId: '00001005',
        qty: 10,
        filled: 4,
        remaining: 0,
        cancelled: true,
        confirmedCancelQty: 6,
        fillAmount: 280_000,
      }),
    ],
    localOrders: [],
  });
  assert.deepEqual(partialCancelledSnap, {
    totalAmount: 280_000,
    fingerprint: `brk:${TEST_DAY_COMPACT}:1234:1005:005930:4:280000`,
  });
  const lateFillAfterCancelSnap = computeTodayFilledBuyAmountSnapshot({
    dayCompact: TEST_DAY_COMPACT,
    brokerOrders: [
      makeBrokerRow({
        brokerId: '00001005',
        qty: 10,
        filled: 6,
        remaining: 0,
        cancelled: true,
        confirmedCancelQty: 4,
        fillAmount: 420_000,
      }),
    ],
    localOrders: [],
  });
  assert.deepEqual(lateFillAfterCancelSnap, {
    totalAmount: 420_000,
    fingerprint: `brk:${TEST_DAY_COMPACT}:1234:1005:005930:6:420000`,
  });
  assert.notEqual(partialCancelledSnap?.fingerprint, lateFillAfterCancelSnap?.fingerprint);

  // 8-B) [R2 Major-3 반례 회귀] 주문 A(지정가 100,000원 × 10주 = 추정 1,000,000원, 초기 fillAmount 누락)가
  //      실체결액 900,000원으로 보강되는 동시에 신규 매수 B(100,000원 × 1주 전량 체결, fillAmount 100,000원)가 발생하여
  //      스칼라 총액이 1,000,000원으로 정확히 상쇄되더라도:
  //      (1) 초기 추정 상태 자체가 null로 제외되고, (2) 스칼라 총액 1,000,000원 스냅샷이 주입되더라도 주문별 지문 불일치로
  //      재사용이 차단되어 실시간 kis.buyingPower(1회) 호출 및 한도 초과 시 POST 0건 차단!
  const hCancel = createIssue527PrAHarness(t);
  try {
    const orderAReqId = randomUUID();
    const orderABrokerId = '00110001';
    hCancel.store.savePaper(
      {
        requestId: orderAReqId,
        code: '000660',
        side: 'buy',
        qty: 10,
        price: 100_000,
        createdAt: new Date(hCancel.now()).toISOString(),
        tradeDate: TEST_DAY_COMPACT,
        status: 'filled',
        brokerId: orderABrokerId,
        organization: '01234',
        filled: 10,
        remaining: 0,
        signalSource: 'manual',
        message: '수동 지정가 매수 A 전량 체결(초기 체결금액 미수신)',
      },
      { actor: 'local-user', action: 'response', before: 'sending' },
    );
    hCancel.mockState.brokerOrders.push({
      odno: orderABrokerId,
      ord_gno_brno: '01234',
      ord_dt: TEST_DAY_COMPACT,
      pdno: '000660',
      prdt_name: 'SK하이닉스',
      sll_buy_dvsn_cd: '02',
      ord_qty: '10',
      ord_unpr: '100000',
      ord_dvsn_cd: '00',
      tot_ccld_qty: '10',
      rmn_qty: '0',
      cncl_yn: 'N',
    });
    await hCancel.paper.refresh(true);

    // (1) 초기 A가 fillAmount 미수신(지정가 추정) 상태이면 스냅샷은 반드시 null이어야 한다.
    assert.equal(
      computeTodayFilledBuyAmountSnapshot({
        dayCompact: TEST_DAY_COMPACT,
        brokerOrders: hCancel.paper.peekLatestDayBrokerOrders(TEST_DAY_COMPACT),
        localOrders: hCancel.store.paperOrdersAll(),
      }),
      null,
      '확정 fillAmount가 없는 주문 A가 존재하면 프리페치 스냅샷 생성 자체가 차단(null)되어야 한다',
    );

    // (2) 설령 주문 A 단독 1,000,000원 스냅샷이 존재했다고 가정하더라도,
    //     A에 실체결액 900,000원이 보강되고 신규 수동 매수 B(100,000원 1주 전량 체결)가 추가되어 합계가 1,000,000원으로 동일할 때
    //     주문별 지문 불일치로 재사용을 거부하고 실조회(1회) 하드 캡으로 차단해야 한다.
    const forgedScalarMatchedPrefetch: AutopilotPrefetchedBuyingPower = {
      code: '005930',
      queriedPrice: 70_100,
      qty: 3,
      cash: 200_000,
      observedAtMs: hCancel.now() - 500,
      snapshotTradableCash: 10_000_000,
      snapshotTradableCashSource: 'settlement',
      snapshotBalanceCash: 10_000_000,
      snapshotSettlementCash: 10_000_000,
      snapshotOpenBuyReserve: 0,
      snapshotFilledBuyAmount: 1_000_000,
      snapshotFilledBuyFingerprint: `req:${orderAReqId}|brk:${TEST_DAY_COMPACT}:1234:110001:000660:10:1000000`,
    };

    hCancel.mockState.brokerOrders[0]!.tot_ccld_amt = '900000';
    hCancel.mockState.brokerOrders[0]!.avg_prvs = '90000';
    const orderBReqId = randomUUID();
    const orderBBrokerId = '00110002';
    hCancel.store.savePaper(
      {
        requestId: orderBReqId,
        code: '035720',
        side: 'buy',
        qty: 1,
        price: 100_000,
        createdAt: new Date(hCancel.now()).toISOString(),
        tradeDate: TEST_DAY_COMPACT,
        status: 'filled',
        brokerId: orderBBrokerId,
        organization: '01234',
        filled: 1,
        remaining: 0,
        fillAmount: 100_000,
        signalSource: 'manual',
        message: '수동 매수 B 1주 전량 체결',
      },
      { actor: 'local-user', action: 'response', before: 'sending' },
    );
    hCancel.mockState.brokerOrders.push({
      odno: orderBBrokerId,
      ord_gno_brno: '01234',
      ord_dt: TEST_DAY_COMPACT,
      pdno: '035720',
      prdt_name: '카카오',
      sll_buy_dvsn_cd: '02',
      ord_qty: '1',
      ord_unpr: '100000',
      ord_dvsn_cd: '00',
      tot_ccld_qty: '1',
      tot_ccld_amt: '100000',
      avg_prvs: '100000',
      rmn_qty: '0',
      cncl_yn: 'N',
    });
    hCancel.mockState.buyingPowerQty = 1;
    hCancel.mockState.buyingPowerCash = 100_000;
    hCancel.mockState.buyingPowerCallCount = 0;

    await assert.rejects(
      () =>
        hCancel.paper.submit(
          { requestId: randomUUID(), code: '005930', side: 'buy', qty: 2, price: 70_100 },
          () => {},
          undefined,
          undefined,
          hCancel.makeBuyContext('major3-cancelling-sum-must-fallback', {
            prefetchedBuyingPower: forgedScalarMatchedPrefetch,
          }),
        ),
      (err: unknown) =>
        err instanceof KisNotSent && /매수 가능 수량 또는 현금이 부족/.test(err.message),
    );
    assert.equal(hCancel.mockState.buyingPowerCallCount, 1, '스칼라 합계 상쇄 시에도 주문 지문 불일치로 실조회 1회 필수');
    assert.equal(hCancel.submittedOrders.length, 0, '실조회 하드 캡 초과로 POST 0건 보장');
  } finally {
    hCancel.cleanup();
  }

  // 8-C) [R2 Major-2 반례 회귀] 타 종목(000660) 최초 시드 + 로컬 매도 1주 체결로 refreshInsideQueue가
  //      2차 잔고 조회(postOrderConnection)를 실행할 때, 1차 응답은 settlement=10,000,000원이나
  //      2차 응답에서 settlementCash가 누락(dnca_fallback)되거나 감소한 경우 재사용을 차단하고 실조회(1회)·POST 0건 보장!
  for (const secondBalanceMode of ['drop_settlement', 'decrease_settlement'] as const) {
    const hPostBal = createIssue527PrAHarness(t);
    try {
      hPostBal.mockState.positions = [
        {
          pdno: '000660',
          prdt_name: 'SK하이닉스',
          hldg_qty: '5',
          ord_psbl_qty: '5',
          pchs_avg_pric: '95000',
          prpr: '100000',
        },
      ];
      const sellReqId = randomUUID();
      const sellBrokerId = '00220001';
      hPostBal.store.savePaper(
        {
          requestId: sellReqId,
          code: '000660',
          side: 'sell',
          qty: 1,
          price: 100_000,
          createdAt: new Date(hPostBal.now()).toISOString(),
          tradeDate: TEST_DAY_COMPACT,
          status: 'filled',
          brokerId: sellBrokerId,
          organization: '01234',
          filled: 1,
          remaining: 0,
          fillAmount: 100_000,
          signalSource: 'manual',
          message: '타 종목 수동 매도 1주 체결',
        },
        { actor: 'local-user', action: 'response', before: 'sending' },
      );
      hPostBal.mockState.brokerOrders.push({
        odno: sellBrokerId,
        ord_gno_brno: '01234',
        ord_dt: TEST_DAY_COMPACT,
        pdno: '000660',
        prdt_name: 'SK하이닉스',
        sll_buy_dvsn_cd: '01',
        ord_qty: '1',
        ord_unpr: '100000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        tot_ccld_amt: '100000',
        rmn_qty: '0',
        cncl_yn: 'N',
      });

      let localBalanceCalls = 0;
      hPostBal.mockState.onBalanceCall = () => {
        localBalanceCalls += 1;
        if (localBalanceCalls === 1) {
          hPostBal.mockState.cash = 10_000_000;
          hPostBal.mockState.settlementCash = 10_000_000;
        } else if (secondBalanceMode === 'drop_settlement') {
          hPostBal.mockState.settlementCash = undefined;
        } else {
          hPostBal.mockState.settlementCash = 100_000;
        }
      };
      hPostBal.mockState.buyingPowerQty = 1;
      hPostBal.mockState.buyingPowerCash = 100_000;
      hPostBal.mockState.buyingPowerCallCount = 0;

      const prefetchedFromFirstBalance: AutopilotPrefetchedBuyingPower = {
        code: '005930',
        queriedPrice: 70_100,
        qty: 100,
        cash: 10_000_000,
        observedAtMs: hPostBal.now() - 500,
        snapshotTradableCash: 10_000_000,
        snapshotTradableCashSource: 'settlement',
        snapshotBalanceCash: 10_000_000,
        snapshotSettlementCash: 10_000_000,
        snapshotOpenBuyReserve: 0,
        snapshotFilledBuyAmount: 0,
        snapshotFilledBuyFingerprint: '',
      };

      await assert.rejects(
        () =>
          hPostBal.paper.submit(
            { requestId: randomUUID(), code: '005930', side: 'buy', qty: 2, price: 70_100 },
            () => {},
            undefined,
            undefined,
            hPostBal.makeBuyContext(`major2-post-order-balance-${secondBalanceMode}`, {
              prefetchedBuyingPower: prefetchedFromFirstBalance,
            }),
          ),
        (err: unknown) =>
          err instanceof KisNotSent && /매수 가능 수량 또는 현금이 부족/.test(err.message),
      );
      assert.equal(localBalanceCalls, 2, 'postOrderVerificationCodes 경로에서 실제로 2차 잔고 조회가 발생해야 한다');
      assert.equal(
        hPostBal.mockState.buyingPowerCallCount,
        1,
        `2차 잔고 조회(${secondBalanceMode}) 발생 시 1차 잔고 스냅샷을 재사용하지 않고 실시간 kis.buyingPower로 폴백해야 한다`,
      );
      assert.equal(hPostBal.submittedOrders.length, 0);
    } finally {
      hPostBal.cleanup();
    }
  }

  // 8-D) [R2 Major-4 반례 통합 회귀] kis.buyingPower 응답 직후(0ms) 동기 원장 조회 도중 시계가 +150ms 전진하고,
  //      이후 PaperBroker.submit의 balance/dailyOrders에서 +7,900ms가 경과해 실제 응답 경과가 8,050ms(> 8,000ms)가 되었을 때:
  //      응답 직후 캡처한 observedAtMs 기준으로 정확히 TTL 만료 판정되어 실시간 kis.buyingPower(총 2회)로 폴백!
  const hTtl = createIssue527PrAHarness(t);
  store.seedBarsFor527(hTtl);
  const autopilotTtl = new PaperAutopilot({
    store: hTtl.store,
    kis: hTtl.kis,
    paper: hTtl.paper,
    realtime: hTtl.realtime,
    sync: hTtl.sync,
    dedicatedRun: false,
    now: hTtl.now,
    notice: KRX_NOTICE,
  });
  try {
    await autopilotTtl.arm({});
    const sockTtl = hTtl.sockets.at(-1)!;
    sockTtl.emit('open');
    sockTtl.acknowledgeAll(autopilotTtl.snapshot().signalBook!.subscribedCodes, TEST_HTS_ID);
    await new Promise((r) => setImmediate(r));
    await autopilotTtl.flushQueue();
    assert.equal(autopilotTtl.snapshot().phase, 'live_ws');

    const bookRowTtl = hTtl.store.autopilotSignalBook(hTtl.account, TEST_DAY_ISO)!;
    hTtl.store.saveAutopilotSignalBook(
      hTtl.account,
      TEST_DAY_ISO,
      bookRowTtl.inputsHash,
      {
        ...bookRowTtl.book,
        subscribedCodes: ['005930'],
        candidates: [
          makeCandidate({
            code: '005930',
            lastClose: 70_000,
            entryTriggerPrice: 69_500,
            stopPrice: 67_500,
            allocatedBudget: 500_000,
            originalAllocatedBudget: 500_000,
            exposureRoom: 2_000_000,
          }),
        ],
      },
      new Date(hTtl.now()).toISOString(),
    );

    let streamVolTtl = 2_000_000;
    const origPeekLatestDay = hTtl.paper.peekLatestDayBrokerOrders.bind(hTtl.paper);
    let injectedLedgerLagAfterPower = false;
    hTtl.paper.peekLatestDayBrokerOrders = (dayArg?: string) => {
      // 1차 buyingPower 응답이 방금 도착한 직후 실행되는 동기 원장 조회에서만 +150ms 지연을 주입
      if (!injectedLedgerLagAfterPower && hTtl.mockState.buyingPowerCallCount === 1) {
        injectedLedgerLagAfterPower = true;
        hTtl.advanceMs(150);
      }
      return origPeekLatestDay(dayArg);
    };
    hTtl.mockState.balanceDelayMs = 4_000;
    hTtl.mockState.dailyOrdersDelayMs = 3_900;
    hTtl.mockState.onBeforeEndpoint = () => {
      streamVolTtl += 10;
      sockTtl.frame(
        buildWsPriceFrame('005930', 70_000, streamVolTtl, kstHmsFromMs(hTtl.now()), TEST_DAY_COMPACT),
      );
    };

    hTtl.mockState.buyingPowerCallCount = 0;
    streamVolTtl += 10;
    sockTtl.frame(
      buildWsPriceFrame('005930', 70_000, streamVolTtl, kstHmsFromMs(hTtl.now()), TEST_DAY_COMPACT),
    );
    await autopilotTtl.flushQueue();

    assert.equal(injectedLedgerLagAfterPower, true);
    assert.equal(hTtl.submittedOrders.length, 1);
    assert.equal(
      hTtl.mockState.buyingPowerCallCount,
      2,
      'buyingPower 응답 직후 캡처 시각 기준 150ms + 7,900ms = 8,050ms(> 8,000ms) 경과로 TTL 만료 폴백(총 2회 호출)되어야 한다',
    );
  } finally {
    hTtl.mockState.onBeforeEndpoint = undefined;
    autopilotTtl.close();
    hTtl.cleanup();
  }
});

/**
 * `PaperAutopilot.arm` 진입에 필요한 마스터 종목 및 확정 원시 일봉을 시드한다.
 */
const store = {
  seedBarsFor527(h: ReturnType<typeof createIssue527PrAHarness>): void {
    h.store.saveMasters([
      {
        exchange: 'KOSPI',
        source: 'https://new.real.download.dws.co.kr/common/master/kospi_code.mst.zip',
        sha256: 'a'.repeat(64),
        collectedAt: '2026-12-09T08:00:00.000Z',
        rows: [
          {
            code: '005930',
            isin: 'KR7005930003',
            name: '삼성전자',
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
    const bars = buildDailyBars('005930', TEST_DAY_COMPACT, 70_000, 75);
    h.store.saveMorningScanSymbol('005930', bars.at(-1)!.date, 'cal-527-pra', 'passed', bars);
  },
};
