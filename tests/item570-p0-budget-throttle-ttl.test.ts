import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { isKrxTradingDay } from '../shared/krx-calendar.ts';
import type { StoredBar } from '../shared/market-data.ts';
import type { KisOrderbook, KisQuote, PaperOrder, Risk } from '../shared/model.ts';
import {
  AUTOPILOT_LEDGER_BUY_CAP,
  DEFAULT_PAPER_AUTOPILOT_POLICY,
  MAX_AUTOPILOT_EVENTS,
  krxTickSize,
  type PaperAutopilotCandidate,
  type PaperAutopilotEvent,
  type PaperAutopilotEventKind,
  type PaperAutopilotSignalBook,
} from '../shared/paper-autopilot.ts';
import {
  MAX_BUY_QUOTE_AGE_MS,
  MAX_ORDERBOOK_AGE_MS,
  computeAutopilotSignalKey,
  computeMinOneShareRequiredBudget,
  estimateKrxUpperLimitPrice,
  planAutopilotBuyOrder,
  validateOrderbookForExecution,
} from '../server/autopilot/execution-planner.ts';
import { PaperAutopilot } from '../server/autopilot/service.ts';
import {
  allocateSignalBookBudgets,
  reclampSignalBook,
} from '../server/autopilot/signal-book.ts';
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
const TEST_NOW_MS = Date.parse('2026-12-10T10:15:00+09:00');
const WS_AES_KEY = '0123456789abcdef0123456789abcdef';
const WS_AES_IV = 'abcdef0123456789';
const TEST_HTS_ID = 'hts570test';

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

function kstHmsFromMs(ms: number): string {
  return new Date(ms + 9 * 3_600_000).toISOString().slice(11, 19).replaceAll(':', '');
}

function buildDailyBars(
  code: string,
  endDayCompact: string,
  closePrice = 50_000,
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

function makeCandidate(overrides: Partial<PaperAutopilotCandidate> & { code: string }): PaperAutopilotCandidate {
  const lastClose = overrides.lastClose ?? 50_000;
  const entryTriggerPrice = overrides.entryTriggerPrice ?? 49_250;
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
    allocatedBudget: 0,
    originalAllocatedBudget: 0,
    exposureRoom: 2_500_000,
    subscribed: true,
    sources: ['watchlist'],
    reasons: ['item570-test'],
    ...overrides,
  };
}

interface SymbolMockQuote {
  price: number;
  upper: number;
  lower: number;
  tickSize: number;
  stopped: boolean;
  liquidation: boolean | undefined;
  volume: number;
}

interface SymbolMockBook {
  asks: Array<{ price: number; qty: number }>;
  bids: Array<{ price: number; qty: number }>;
}

function createItem570Harness(t: TestContext, initialNow = TEST_NOW_MS) {
  let nowMs = initialNow;
  syncClock(t, nowMs);
  const store = new Store(':memory:');
  const submittedOrders: Array<{ tr: string | null; body: Record<string, string>; atMs: number }> = [];
  const restTrace: Array<{ endpoint: string; code: string | null; tr: string | null; atMs: number }> = [];
  const sockets: FakeWsSocket[] = [];

  const mockState = {
    cash: 10_000_000,
    totalEquity: 10_000_000,
    quoteDelayMs: 0,
    orderbookDelayMs: 0,
    buyingPowerDelayMs: 0,
    balanceDelayMs: 0,
    dailyOrdersDelayMs: 0,
    failQuoteWithError: null as string | null,
    orderRejectMessage: null as string | null,
    quoteCallCount: 0,
    orderbookCallCount: 0,
    buyingPowerCallCount: 0,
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
      liquidation: false as boolean | undefined,
      volume: 600_000,
    } as SymbolMockQuote,
    buyingPowerQty: 100,
    buyingPowerCash: 10_000_000,
    onBeforeEndpoint: undefined as undefined | ((endpoint: string, code: string | null) => void | Promise<void>),
  };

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
    const queryCode = parsedUrl.searchParams.get('FID_INPUT_ISCD') ?? parsedUrl.searchParams.get('PDNO');
    restTrace.push({ endpoint: pathname, code: queryCode, tr, atMs: nowMs });

    await mockState.onBeforeEndpoint?.(pathname, queryCode);

    if (pathname === '/oauth2/tokenP') {
      return Response.json({ access_token: 'MOCK_TOKEN_570', expires_in: 86_400 });
    }
    if (pathname === '/oauth2/Approval') {
      return Response.json({ approval_key: 'MOCK_APPROVAL_570' });
    }
    if (pathname.endsWith('/inquire-balance')) {
      if (mockState.balanceDelayMs > 0) advanceMs(mockState.balanceDelayMs);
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
      if (mockState.dailyOrdersDelayMs > 0) advanceMs(mockState.dailyOrdersDelayMs);
      return Response.json({ rt_cd: '0', output1: mockState.brokerOrders });
    }
    if (pathname.endsWith('/inquire-price')) {
      mockState.quoteCallCount += 1;
      if (mockState.quoteDelayMs > 0) advanceMs(mockState.quoteDelayMs);
      if (mockState.failQuoteWithError) {
        throw new Error(mockState.failQuoteWithError);
      }
      const code = queryCode ?? '005930';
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
      if (mockState.orderbookDelayMs > 0) advanceMs(mockState.orderbookDelayMs);
      const code = queryCode ?? '005930';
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
      if (mockState.orderRejectMessage) {
        return Response.json({
          rt_cd: '1',
          msg_cd: 'APBK0999',
          msg1: mockState.orderRejectMessage,
        });
      }
      submittedOrders.push({ tr, body: rawBody, atMs: nowMs });
      const odno = `0057000${submittedOrders.length}`.slice(-8);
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
      key: 'TEST_KEY_570',
      secret: 'TEST_SECRET_570',
      account: '87654570',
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
    id: `morning-570-${randomUUID().slice(0, 8)}`,
    day: TEST_DAY_ISO,
    createdAt: preOpenIso,
    cutoff: preOpenIso,
    cash: 10_000_000,
    equity: 10_000_000,
    holdings: [],
    conclusion: 'item570 개장 전 기준자산 시드',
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

  const rtConfig = {
    approvalKey: 'MOCK_APPROVAL_570',
    htsId: TEST_HTS_ID,
    session: {
      date: TEST_DAY_ISO,
      open: '09:00',
      close: '15:30',
      verified: true as const,
    },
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
    restTrace,
    sockets,
    rtConfig,
    connect,
    now: () => nowMs,
    advanceMs,
    cleanup() {
      kis.close();
      store.close();
    },
  };
}

// ============================================================================
// 1. 단주 미만 절사 & 단일 공유 1주 최소 필요 예산 헬퍼 회귀 테스트
// ============================================================================

test('item570 [1]: 단일 공유 1주 최소 예산 헬퍼 및 allocateSignalBookBudgets 단주 미만 0원 절사·차순위 풀 이월 검증 (marketable_limit 돌파 및 market 상한가 기준)', () => {
  // 1-a) 단일 공유 헬퍼 computeMinOneShareRequiredBudget 계약 검증:
  // min(lastClose, entryTriggerPrice) 폐기 -> 돌파 후보(lastClose=50,000 < entryTriggerPrice=60,000)는 60,000원 요구!
  assert.equal(
    computeMinOneShareRequiredBudget({
      buyOrderMode: 'marketable_limit',
      kind: 'stock',
      lastClose: 50_000,
      entryTriggerPrice: 60_000,
      stopPrice: 48_250,
    }),
    60_000,
  );
  // stopPrice가 entryTriggerPrice보다 높은 특수 케이스는 Math.max(entryTriggerPrice, stopPrice) 적용
  assert.equal(
    computeMinOneShareRequiredBudget({
      buyOrderMode: 'marketable_limit',
      kind: 'stock',
      lastClose: 50_000,
      entryTriggerPrice: 49_000,
      stopPrice: 49_500,
    }),
    49_500,
  );
  // entryTriggerPrice 미존재 시 lastClose 폴백
  assert.equal(
    computeMinOneShareRequiredBudget({
      buyOrderMode: 'marketable_limit',
      kind: 'stock',
      lastClose: 50_000,
      entryTriggerPrice: null,
    }),
    50_000,
  );
  // market 모드: KRX 공식 2단계 호가단위 절사 상한가(주식 50,000 -> 65,000 / 호가 경계 횡단 45,050 -> 58,500 / ETF 52,418 -> 68,140)
  assert.equal(estimateKrxUpperLimitPrice(50_000, 'stock'), 65_000);
  assert.equal(estimateKrxUpperLimitPrice(45_050, 'stock'), 58_500);
  assert.equal(estimateKrxUpperLimitPrice(52_418, 'etf'), 68_140);
  assert.equal(
    computeMinOneShareRequiredBudget({
      buyOrderMode: 'market',
      kind: 'stock',
      lastClose: 50_000,
      entryTriggerPrice: 52_000,
      stopPrice: 48_250,
    }),
    65_000,
  );

  // 1-b) marketable_limit 돌파 후보: lastClose(50,000) < 잔여 풀(55,000) < entryTriggerPrice(60,000)
  // - 1순위 돌파 후보(000660, totalScore=4)는 0원 절사되고 remainingPool(55,000)·슬롯(maxPositions=1)·업종 노출을 차감하지 않아
  //   동일 업종의 2순위 저가 후보(005930, lastClose=25,000, entryTriggerPrice=24,625, totalScore=2)가 55,000원을 전액 배정받는다!
  const breakoutHigh = makeCandidate({
    code: '000660',
    sector: '전기·전자',
    lastClose: 50_000,
    entryTriggerPrice: 60_000,
    breakoutOnly: true,
    stopPrice: 48_250,
    votes: { trend: 0, squeeze: 0, meanReversion: 0, breakout: 1, studio: 1, totalScore: 2 },
    relativeVolume: 3.0,
  });
  const cheaperFollowUp = makeCandidate({
    code: '005930',
    sector: '전기·전자',
    lastClose: 25_000,
    entryTriggerPrice: 24_625,
    breakoutOnly: false,
    stopPrice: 24_125,
    votes: { trend: 1, squeeze: 0, meanReversion: 0, breakout: 0, studio: 0, totalScore: 1 },
    relativeVolume: 1.5,
  });

  // totalEquity=1,000,000, minCashReservePct=15% (150,000) -> availableCash=205,000 => remainingPool = 55,000원!
  const limitAllocations = allocateSignalBookBudgets({
    candidates: [breakoutHigh, cheaperFollowUp],
    policy: {
      buyOrderMode: 'marketable_limit',
      maxOrderAmount: 1_000_000,
      maxPositionAmount: 2_500_000,
      maxPositions: 1,
      minCashReservePct: 15,
    },
    risk: { maxOrder: 1_000_000, maxPosition: 2_500_000 },
    cautiousMacro: false,
    holdings: [],
    etfBaskets: {},
    unvaluedHeldEtf: false,
    resolveSector: () => '전기·전자',
    totalEquity: 1_000_000,
    availableCash: 205_000,
    balanceConfirmed: true,
  });
  assert.equal(limitAllocations[0]!.allocatedBudget, 0, '돌파 기준가(60,000원) 미만 예산(55,000원)은 0원 절사');
  assert.equal(limitAllocations[1]!.allocatedBudget, 55_000, '차감되지 않은 55,000원 풀과 슬롯·섹터 한도가 차순위 저가 후보에게 이월');

  // 1-c) market 모드 상한가 기준 절사:
  // remainingPool = 62,000원: breakoutHigh(entryTrigger=60,000 <= 62,000 < 상한가 65,000)는
  // marketable_limit에서는 62,000원을 배정받지만, market 모드에서는 상한가(65,000원) 미달로 0원 절사되고
  // 차순위 후보(25,000원 -> 상한가 32,500원 <= 62,000원)에게 62,000원이 정상 배정된다!
  const pool62kLimit = allocateSignalBookBudgets({
    candidates: [breakoutHigh, cheaperFollowUp],
    policy: {
      buyOrderMode: 'marketable_limit',
      maxOrderAmount: 1_000_000,
      maxPositionAmount: 2_500_000,
      maxPositions: 1,
      minCashReservePct: 15,
    },
    risk: { maxOrder: 1_000_000, maxPosition: 2_500_000 },
    cautiousMacro: false,
    holdings: [],
    etfBaskets: {},
    unvaluedHeldEtf: false,
    resolveSector: () => '전기·전자',
    totalEquity: 1_000_000,
    availableCash: 212_000, // remainingPool = 62,000
    balanceConfirmed: true,
  });
  assert.equal(pool62kLimit[0]!.allocatedBudget, 62_000);
  assert.equal(pool62kLimit[1]!.allocatedBudget, 0);

  const pool62kMarket = allocateSignalBookBudgets({
    candidates: [breakoutHigh, cheaperFollowUp],
    policy: {
      buyOrderMode: 'market',
      maxOrderAmount: 1_000_000,
      maxPositionAmount: 2_500_000,
      maxPositions: 1,
      minCashReservePct: 15,
    },
    risk: { maxOrder: 1_000_000, maxPosition: 2_500_000 },
    cautiousMacro: false,
    holdings: [],
    etfBaskets: {},
    unvaluedHeldEtf: false,
    resolveSector: () => '전기·전자',
    totalEquity: 1_000_000,
    availableCash: 212_000, // remainingPool = 62,000 < 65,000 (000660 상한가)
    balanceConfirmed: true,
  });
  assert.equal(pool62kMarket[0]!.allocatedBudget, 0, 'market 모드 상한가(65,000원) 미만 예산(62,000원) 0원 절사');
  assert.equal(pool62kMarket[1]!.allocatedBudget, 62_000, '차순위 저가 후보(상한가 32,500원)에게 62,000원 이월');

  // reclampSignalBook에서도 buyOrderMode 전환(marketable_limit -> market) 시 동일하게 단주 미만 절사·구독 재정렬 작동
  const initialBook: PaperAutopilotSignalBook = {
    day: TEST_DAY_ISO,
    inputsHash: 'a'.repeat(64),
    generatedAt: new Date(TEST_NOW_MS).toISOString(),
    midSession: false,
    cautiousMacro: false,
    studioCandidatesUsed: 0,
    subscribedCodes: ['000660', '005930'],
    candidates: [
      { ...breakoutHigh, allocatedBudget: 62_000, originalAllocatedBudget: 100_000, exposureRoom: 2_500_000 },
      { ...cheaperFollowUp, allocatedBudget: 0, originalAllocatedBudget: 100_000, exposureRoom: 2_500_000 },
    ],
    warnings: [],
    etfBaskets: {},
    unvaluedHeldEtf: false,
    constituentSectors: { '000660': '전기·전자', '005930': '전기·전자' },
  };
  const reclampedMarket = reclampSignalBook(initialBook, {
    policy: {
      buyOrderMode: 'market',
      maxOrderAmount: 1_000_000,
      maxPositionAmount: 2_500_000,
      maxPositions: 1,
      minCashReservePct: 15,
    },
    risk: { maxOrder: 1_000_000, maxPosition: 2_500_000 },
    holdings: [],
    totalEquity: 1_000_000,
    availableCash: 212_000,
    balanceConfirmed: true,
  });
  assert.equal(reclampedMarket.candidates[0]!.allocatedBudget, 0);
  assert.equal(reclampedMarket.candidates[1]!.allocatedBudget, 62_000);
});

// ============================================================================
// 2. WS 틱 진입 사전 가드(비보유 REST 0건) & 예산 0원 보유 종목 손절·익절 100% 보호 테스트
// ============================================================================

test('item570 [2]: handleWsTick에서 단주 미만 비보유 후보는 REST 조회 0건으로 원천 차단되고, 예산 0원 보유 종목은 손절·익절 WS 틱에서 100% 정상 청산된다', async (t) => {
  const h = createItem570Harness(t);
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
          { code: '000660', isin: 'KR7000660001', name: 'SK하이닉스', exchange: 'KOSPI', kind: 'stock', group: 'ST', sector: '전기·전자', tradingHalted: false, liquidation: false },
          { code: '035420', isin: 'KR7035420009', name: 'NAVER', exchange: 'KOSPI', kind: 'stock', group: 'ST', sector: 'IT서비스', tradingHalted: false, liquidation: false },
          { code: '005380', isin: 'KR7005380001', name: '현대차', exchange: 'KOSPI', kind: 'stock', group: 'ST', sector: '운송장비', tradingHalted: false, liquidation: false },
          { code: '005930', isin: 'KR7005930003', name: '삼성전자', exchange: 'KOSPI', kind: 'stock', group: 'ST', sector: '전기·전자', tradingHalted: false, liquidation: false },
        ],
      },
    ]);
    for (const [code, price] of [
      ['000660', 100_000],
      ['035420', 200_000],
      ['005380', 250_000],
      ['005930', 50_000],
    ] as const) {
      const bars = buildDailyBars(code, TEST_DAY_COMPACT, price, 75);
      h.store.saveMorningScanSymbol(code, bars.at(-1)!.date, 'cal-570', 'passed', bars);
    }

    // 보유 종목 3개(000660: 손절 대상, 035420: 익절 대상, 005380: 규칙 청산 대상) — 모두 신규 배정 예산은 0원!
    h.mockState.positions = [
      {
        pdno: '000660',
        prdt_name: 'SK하이닉스',
        hldg_qty: '2',
        ord_psbl_qty: '2',
        pchs_avg_pric: '100000',
        prpr: '100000',
      },
      {
        pdno: '035420',
        prdt_name: 'NAVER',
        hldg_qty: '1',
        ord_psbl_qty: '1',
        pchs_avg_pric: '200000',
        prpr: '200000',
      },
      {
        pdno: '005380',
        prdt_name: '현대차',
        hldg_qty: '1',
        ord_psbl_qty: '1',
        pchs_avg_pric: '250000',
        prpr: '250000',
      },
    ];
    h.mockState.quotesByCode.set('000660', {
      price: 95_000,
      upper: 130_000,
      lower: 70_000,
      tickSize: 100,
      stopped: false,
      liquidation: false,
      volume: 500_000,
    });
    h.mockState.quotesByCode.set('035420', {
      price: 218_000,
      upper: 260_000,
      lower: 140_000,
      tickSize: 500,
      stopped: false,
      liquidation: false,
      volume: 400_000,
    });
    h.mockState.booksByCode.set('035420', {
      asks: [{ price: 218_500, qty: 20 }],
      bids: [{ price: 218_000, qty: 20 }],
    });
    h.mockState.quotesByCode.set('005380', {
      price: 249_000,
      upper: 325_000,
      lower: 175_000,
      tickSize: 500,
      stopped: false,
      liquidation: false,
      volume: 300_000,
    });
    h.mockState.booksByCode.set('005380', {
      asks: [{ price: 249_500, qty: 20 }],
      bids: [{ price: 249_000, qty: 20 }],
    });

    await autopilot.arm({ adoptExistingHoldings: ['000660', '035420', '005380'] });
    const sock = h.sockets.at(-1)!;
    const snap = autopilot.snapshot();
    sock.emit('open');
    sock.acknowledgeAll(snap.signalBook!.subscribedCodes, TEST_HTS_ID);
    await new Promise((r) => setImmediate(r));
    await autopilot.flushQueue();

    // SignalBook을 명시 저장:
    // - 000660(보유 2주) & 035420(보유 1주) & 005380(보유 1주, totalScore=-3): 모두 allocatedBudget = 0원!
    // - 005930(비보유): allocatedBudget = 55,000원(entryTriggerPrice=50,000원은 넘지만 장중 갭상승 tick.price=58,000원에는 1주 미달!)
    const existingBookRow = h.store.autopilotSignalBook(h.account, TEST_DAY_ISO)!;
    const customBook: PaperAutopilotSignalBook = {
      ...existingBookRow.book,
      subscribedCodes: ['000660', '035420', '005380', '005930'],
      candidates: [
        makeCandidate({
          code: '000660',
          heldQty: 2,
          lastClose: 100_000,
          entryTriggerPrice: 98_500,
          stopPrice: 96_500,
          takeProfitPrice: 108_000,
          allocatedBudget: 0,
          originalAllocatedBudget: 0,
          exposureRoom: 0,
        }),
        makeCandidate({
          code: '035420',
          heldQty: 1,
          lastClose: 200_000,
          entryTriggerPrice: 197_000,
          stopPrice: 193_000,
          takeProfitPrice: 216_000,
          allocatedBudget: 0,
          originalAllocatedBudget: 0,
          exposureRoom: 0,
        }),
        makeCandidate({
          code: '005380',
          heldQty: 1,
          lastClose: 250_000,
          entryTriggerPrice: 246_000,
          stopPrice: 241_250,
          takeProfitPrice: 270_000,
          votes: { trend: -1, squeeze: -1, meanReversion: 0, breakout: -1, studio: 0, totalScore: -3 },
          allocatedBudget: 0,
          originalAllocatedBudget: 0,
          exposureRoom: 0,
        }),
        makeCandidate({
          code: '005930',
          heldQty: 0,
          lastClose: 50_000,
          entryTriggerPrice: 50_000,
          stopPrice: 48_250,
          takeProfitPrice: 54_000,
          allocatedBudget: 55_000,
          originalAllocatedBudget: 55_000,
          exposureRoom: 1_000_000,
        }),
      ],
    };
    h.store.saveAutopilotSignalBook(
      h.account,
      TEST_DAY_ISO,
      existingBookRow.inputsHash,
      customBook,
      new Date(h.now()).toISOString(),
    );

    // 2-a) 비보유 후보 005930: allocatedBudget(55,000원) < 실시간 틱 1주 가격(58,000원) → WS 틱 5회 연속 수신에도 REST 호출 0건!
    const restCountBeforeNonHeld = h.restTrace.length;
    const quoteCountBeforeNonHeld = h.mockState.quoteCallCount;
    const bookCountBeforeNonHeld = h.mockState.orderbookCallCount;
    for (let i = 0; i < 5; i++) {
      h.advanceMs(500);
      sock.frame(
        buildWsPriceFrame('005930', 58_000, 700_000 + i * 100, kstHmsFromMs(h.now()), TEST_DAY_COMPACT),
      );
      await autopilot.flushQueue();
    }
    assert.equal(h.mockState.quoteCallCount - quoteCountBeforeNonHeld, 0, '단주 미만 비보유 후보 시세 REST 호출 0건');
    assert.equal(h.mockState.orderbookCallCount - bookCountBeforeNonHeld, 0, '단주 미만 비보유 후보 호가 REST 호출 0건');
    assert.equal(h.restTrace.length - restCountBeforeNonHeld, 0, '단주 미만 비보유 후보 전체 KIS REST 호출 0건');
    assert.equal(h.submittedOrders.length, 0);

    // 2-b) 예산 0원 보유 종목 000660: 손절선(96,500원) 이하 WS 틱(95,000원) 수신 시 보호손절(protective_exit) 100% 정상 집행!
    h.advanceMs(1_000);
    sock.frame(buildWsPriceFrame('000660', 95_000, 810_000, kstHmsFromMs(h.now()), TEST_DAY_COMPACT));
    await autopilot.flushQueue();

    assert.equal(h.submittedOrders.length, 1, '예산 0원 보유 종목 보호손절 주문 즉시 접수');
    assert.equal(h.submittedOrders[0]!.tr, 'VTTC0011U');
    assert.equal(h.submittedOrders[0]!.body.PDNO, '000660');
    assert.equal(h.submittedOrders[0]!.body.ORD_DVSN, '01');
    assert.equal(h.submittedOrders[0]!.body.ORD_QTY, '2');

    // 000660 전량 체결 정리 후, 예산 0원 보유 종목 035420 익절선(216,000원) 이상 WS 틱(218,000원) 수신 시 익절(take_profit_exit) 100% 정상 집행!
    h.mockState.brokerOrders[0]!.tot_ccld_qty = '2';
    h.mockState.brokerOrders[0]!.rmn_qty = '0';
    h.mockState.positions = h.mockState.positions.filter((p) => p.pdno !== '000660');
    await h.paper.refresh(true);

    h.advanceMs(1_000);
    sock.frame(buildWsPriceFrame('035420', 218_000, 510_000, kstHmsFromMs(h.now()), TEST_DAY_COMPACT));
    await autopilot.flushQueue();

    assert.equal(h.submittedOrders.length, 2, '예산 0원 보유 종목 익절 매도 주문 즉시 접수');
    assert.equal(h.submittedOrders[1]!.tr, 'VTTC0011U');
    assert.equal(h.submittedOrders[1]!.body.PDNO, '035420');
    assert.equal(h.submittedOrders[1]!.body.ORD_DVSN, '00');
    assert.equal(h.submittedOrders[1]!.body.ORD_QTY, '1');
    assert.equal(h.submittedOrders[1]!.body.ORD_UNPR, '218000');

    // 035420 체결 정리 후, 예산 0원 보유 종목 005380 규칙 청산(totalScore=-3 <= -2) WS 틱에서도 정상 매도 집행!
    h.mockState.brokerOrders[1]!.tot_ccld_qty = '1';
    h.mockState.brokerOrders[1]!.rmn_qty = '0';
    h.mockState.positions = h.mockState.positions.filter((p) => p.pdno !== '035420');
    await h.paper.refresh(true);

    h.advanceMs(1_000);
    sock.frame(buildWsPriceFrame('005380', 249_000, 410_000, kstHmsFromMs(h.now()), TEST_DAY_COMPACT));
    await autopilot.flushQueue();

    assert.equal(h.submittedOrders.length, 3, '예산 0원 보유 종목 규칙 청산(rule_exit) 매도 주문 즉시 접수');
    assert.equal(h.submittedOrders[2]!.tr, 'VTTC0011U');
    assert.equal(h.submittedOrders[2]!.body.PDNO, '005380');
    assert.equal(h.submittedOrders[2]!.body.ORD_DVSN, '00');
    assert.equal(h.submittedOrders[2]!.body.ORD_QTY, '1');
    assert.equal(h.submittedOrders[2]!.body.ORD_UNPR, '249000');
  } finally {
    autopilot.close();
    h.cleanup();
  }
});

// ============================================================================
// 3. executeEntrySignal 7곳 쓰로틀링 & store.ts 200건 초과 핵심 감사 이벤트 보존 테스트
// ============================================================================

test('item570 [3-A]: executeEntrySignal 7개 차단·실패 분기 전수가 (day, code, intent, reasonKey) 60초 쓰로틀링(첫 기록·쿨다운 억제·60초 후 재기록)을 준수한다', async (t) => {
  const h = createItem570Harness(t);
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
          { code: '005930', isin: 'KR7005930003', name: '삼성전자', exchange: 'KOSPI', kind: 'stock', group: 'ST', sector: '전기·전자', tradingHalted: false, liquidation: false },
        ],
      },
    ]);
    const bars = buildDailyBars('005930', TEST_DAY_COMPACT, 70_000, 75);
    h.store.saveMorningScanSymbol('005930', bars.at(-1)!.date, 'cal-570-3a', 'passed', bars);

    await autopilot.arm({});
    const sock = h.sockets.at(-1)!;
    sock.emit('open');
    sock.acknowledgeAll(autopilot.snapshot().signalBook!.subscribedCodes, TEST_HTS_ID);
    await new Promise((r) => setImmediate(r));
    await autopilot.flushQueue();

    const existingBookRow = h.store.autopilotSignalBook(h.account, TEST_DAY_ISO)!;
    const baseBook: PaperAutopilotSignalBook = {
      ...existingBookRow.book,
      subscribedCodes: ['005930'],
      candidates: [
        makeCandidate({
          code: '005930',
          lastClose: 70_000,
          entryTriggerPrice: 69_000,
          stopPrice: 67_000,
          takeProfitPrice: 76_000,
          allocatedBudget: 500_000,
          originalAllocatedBudget: 500_000,
          exposureRoom: 2_000_000,
        }),
      ],
    };
    h.store.saveAutopilotSignalBook(
      h.account,
      TEST_DAY_ISO,
      existingBookRow.inputsHash,
      baseBook,
      new Date(h.now()).toISOString(),
    );

    const internal = autopilot as unknown as {
      armGeneration: number;
      executeEntrySignal(
        day: string,
        account: string,
        code: string,
        signalKey: string,
        expectedGen: number,
      ): Promise<void>;
    };

    let tickVolume = 900_000;
    const refreshFreshWsTick = () => {
      tickVolume += 100;
      sock.frame(buildWsPriceFrame('005930', 70_000, tickVolume, kstHmsFromMs(h.now()), TEST_DAY_COMPACT));
    };

    const countEventsByTitlePrefix = (prefix: string) =>
      h.store.autopilotEvents(h.account).filter((e) => e.kind === 'order_blocked' && e.title.startsWith(prefix)).length;

    const verify60sThrottle = async (
      label: string,
      titlePrefix: string,
      runOnce: (seq: number) => Promise<void>,
    ) => {
      await autopilot.flushQueue();
      const before = countEventsByTitlePrefix(titlePrefix);
      refreshFreshWsTick();
      await runOnce(1);
      await autopilot.flushQueue();
      assert.equal(countEventsByTitlePrefix(titlePrefix), before + 1, `${label}: 첫 발생 즉시 1건 기록`);

      h.advanceMs(15_000);
      refreshFreshWsTick();
      await runOnce(2);
      await autopilot.flushQueue();
      h.advanceMs(44_900); // 누적 59.9초 (< 60초)
      refreshFreshWsTick();
      await runOnce(3);
      await autopilot.flushQueue();
      assert.equal(countEventsByTitlePrefix(titlePrefix), before + 1, `${label}: 60초 쿨다운 내 중복 기록 억제`);

      h.advanceMs(200); // 누적 60.1초 (>= 60초)
      refreshFreshWsTick();
      await runOnce(4);
      await autopilot.flushQueue();
      assert.equal(countEventsByTitlePrefix(titlePrefix), before + 2, `${label}: 60초 경과 후 정상 재기록`);
    };

    // [분기 1/7] L5172: 재발주 보호 쿨다운·상한 차단 (!guard.ok)
    const origCheckGuard = h.store.checkAutopilotOrderGuard.bind(h.store);
    h.store.checkAutopilotOrderGuard = () => ({
      ok: false,
      reasonCode: 'REJECT_COOLDOWN',
      reason: '직전 거부 백오프 쿨다운 대기 중입니다.',
    });
    await verify60sThrottle('분기1(checkAutopilotOrderGuard)', '재발주 보호 쿨다운·상한 차단', async (seq) => {
      await internal.executeEntrySignal(TEST_DAY_ISO, h.account, '005930', `sig-b1-${seq}`, internal.armGeneration);
    });
    h.store.checkAutopilotOrderGuard = origCheckGuard;

    // [분기 2/7] L5179: 원장 용량 보호 950건 차단 (AUTOPILOT_LEDGER_BUY_CAP)
    const origPaperOrders = h.store.paperOrders.bind(h.store);
    const dummy950 = Array.from({ length: AUTOPILOT_LEDGER_BUY_CAP }, (_, idx) => ({
      requestId: `cap-${idx}`,
      code: '069500',
      side: 'buy',
      qty: 1,
      price: 30_000,
      createdAt: new Date(h.now()).toISOString(),
      tradeDate: TEST_DAY_COMPACT,
      status: 'filled',
      filled: 1,
      remaining: 0,
      message: 'filled',
    })) as PaperOrder[];
    h.store.paperOrders = () => dummy950;
    await verify60sThrottle('분기2(AUTOPILOT_LEDGER_BUY_CAP)', '원장 용량 보호로 매수 차단', async (seq) => {
      await internal.executeEntrySignal(TEST_DAY_ISO, h.account, '005930', `sig-b2-${seq}`, internal.armGeneration);
    });
    h.store.paperOrders = origPaperOrders;

    // [분기 3/7] L5192: 호가·시세 조회 실패 (kis.quote / kis.orderbook 예외 — 서킷브레이커 누적 없이 해당 분기 단독 검증)
    const origKisQuote = h.kis.quote.bind(h.kis);
    h.kis.quote = async () => {
      throw new Error('KIS 일시 게이트웨이 타임아웃');
    };
    await verify60sThrottle('분기3(호가·시세 조회 실패)', '호가·시세 조회 실패로 매수 보류', async (seq) => {
      await internal.executeEntrySignal(TEST_DAY_ISO, h.account, '005930', `sig-b3-${seq}`, internal.armGeneration);
    });
    h.kis.quote = origKisQuote;

    // [분기 4/7] L5265: 매수 보류 (!plan.ok — 예: 스프레드 초과 SPREAD_TOO_WIDE)
    h.mockState.booksByCode.set('005930', {
      asks: [{ price: 71_000, qty: 20 }],
      bids: [{ price: 70_000, qty: 20 }], // ~142bps > 50bps
    });
    await verify60sThrottle('분기4(!plan.ok 매수 보류)', '매수 보류', async (seq) => {
      await internal.executeEntrySignal(TEST_DAY_ISO, h.account, '005930', `sig-b4-${seq}`, internal.armGeneration);
    });
    h.mockState.booksByCode.delete('005930');

    // [분기 5/7] L5297: 매수 계획 폐기 (assertRiskAndBudgetStillCurrent 실패 — buyingPower 도중 SignalBook 예산 축소)
    h.mockState.onBeforeEndpoint = (endpoint) => {
      if (endpoint.endsWith('/inquire-psbl-order')) {
        const shrunkBook: PaperAutopilotSignalBook = {
          ...baseBook,
          candidates: baseBook.candidates.map((c) => ({ ...c, allocatedBudget: 10_000 })),
        };
        h.store.saveAutopilotSignalBook(
          h.account,
          TEST_DAY_ISO,
          existingBookRow.inputsHash,
          shrunkBook,
          new Date(h.now()).toISOString(),
        );
      }
    };
    await verify60sThrottle('분기5(매수 계획 폐기)', '매수 계획 폐기', async (seq) => {
      // 매 호출 시작 시 원래 예산(500,000원) 복원 후 진입 → buyingPower 중 10,000원으로 축소되어 L5297 발동
      h.store.saveAutopilotSignalBook(
        h.account,
        TEST_DAY_ISO,
        existingBookRow.inputsHash,
        baseBook,
        new Date(h.now()).toISOString(),
      );
      await internal.executeEntrySignal(TEST_DAY_ISO, h.account, '005930', `sig-b5-${seq}`, internal.armGeneration);
    });
    h.mockState.onBeforeEndpoint = undefined;
    h.store.saveAutopilotSignalBook(
      h.account,
      TEST_DAY_ISO,
      existingBookRow.inputsHash,
      baseBook,
      new Date(h.now()).toISOString(),
    );

    // [분기 6/7] L5371: 신규 매수 미접수 (paper.submit이 rejected 상태 주문을 반환하는 경우)
    const origSubmit = h.paper.submit.bind(h.paper);
    h.paper.submit = async (req) =>
      ({
        ...req,
        createdAt: new Date(h.now()).toISOString(),
        tradeDate: TEST_DAY_COMPACT,
        status: 'rejected',
        filled: 0,
        remaining: 0,
        message: '모의 브로커 주문 거부 응답',
      }) as PaperOrder;
    await verify60sThrottle('분기6(신규 매수 미접수)', '신규 매수 미접수', async (seq) => {
      await internal.executeEntrySignal(TEST_DAY_ISO, h.account, '005930', `sig-b6-${seq}`, internal.armGeneration);
    });

    // [분기 7/7] L5378: 신규 매수 차단 (paper.submit이 KisNotSent 예외를 던지는 경우)
    h.paper.submit = async () => {
      throw new KisNotSent('전송 직전 호가 슬리피지 이탈 차단');
    };
    await verify60sThrottle('분기7(신규 매수 차단 예외)', '신규 매수 차단', async (seq) => {
      await internal.executeEntrySignal(TEST_DAY_ISO, h.account, '005930', `sig-b7-${seq}`, internal.armGeneration);
    });
    h.paper.submit = origSubmit;
  } finally {
    autopilot.close();
    h.cleanup();
  }
});

test('item570 [3-B]: store.appendAutopilotEvent 200건 상한 정리 시 order_blocked 폭주로부터 핵심 감사 이벤트를 100% 보호하고 DDL 0건을 유지한다', () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'item570-retention-'));
  const dbPath = join(tempDir, 'workspace.sqlite');
  const store = new Store(dbPath);
  try {
    const account = 'acct-item570-retention';
    const baseMs = Date.parse('2026-12-10T09:00:00+09:00');

    // 1) 핵심 감사·상태 전환 이벤트 시드
    const criticalKinds: PaperAutopilotEventKind[] = [
      'armed',
      'signal_book',
      'policy_updated',
      'order_submitted',
      'ws_mode',
      'loss_latched',
      'foreign_order',
      'protective_resume',
      'halted',
      'daily_close',
      'disarmed',
    ];
    for (let i = 0; i < criticalKinds.length; i++) {
      const kind = criticalKinds[i]!;
      store.appendAutopilotEvent(account, {
        id: `crit-${kind}-${i}`,
        at: new Date(baseMs + i * 1_000).toISOString(),
        day: TEST_DAY_ISO,
        level: kind === 'halted' ? 'error' : 'info',
        kind,
        code: '005930',
        title: `핵심 감사 이벤트 (${kind})`,
        detail: `핵심 상태 기록 #${i}`,
      });
    }

    // 2) 이후 order_blocked 경고 이벤트 300건 폭주 주입 (200건 상한 대폭 초과)
    for (let i = 0; i < 300; i++) {
      store.appendAutopilotEvent(account, {
        id: `spam-blocked-${i}`,
        at: new Date(baseMs + (100 + i) * 1_000).toISOString(),
        day: TEST_DAY_ISO,
        level: 'warning',
        kind: 'order_blocked',
        code: '000660',
        title: `매수 보류 스팸 #${i}`,
        detail: `저중요도 차단 경고 #${i}`,
      });
    }

    const retained = store.autopilotEvents(account);
    assert.equal(retained.length, MAX_AUTOPILOT_EVENTS, '최대 200건 상한 유지');

    // 모든 핵심 감사 이벤트(11종 전수)가 증발하지 않고 100% 보존됨을 검증!
    for (let i = 0; i < criticalKinds.length; i++) {
      const kind = criticalKinds[i]!;
      assert.ok(
        retained.some((e) => e.id === `crit-${kind}-${i}` && e.kind === kind),
        `핵심 감사 이벤트(${kind})가 order_blocked 스팸에 밀려 삭제되면 안 된다`,
      );
    }
    // 남은 슬롯(200 - 11 = 189건)에는 가장 최신 order_blocked(spam-blocked-299 .. spam-blocked-111)만 유지됨
    assert.equal(retained[0]!.id, 'spam-blocked-299');
    assert.equal(retained.some((e) => e.id === 'spam-blocked-0'), false, '오래된 order_blocked가 우선 정리됨');

    // 3) 반대 경계: 이미 핵심 이벤트가 200건 가득 찬 상태에서 신규 order_blocked 1건 발생 시 신규 차단 이벤트도 즉시 증발하지 않고 보존됨
    const acctFullProtected = 'acct-full-protected';
    for (let i = 0; i < 200; i++) {
      const event: PaperAutopilotEvent = {
        id: `prot-${i}`,
        at: new Date(baseMs + i * 1_000).toISOString(),
        day: TEST_DAY_ISO,
        level: 'info',
        kind: 'order_submitted',
        code: '005930',
        title: `주문 접수 #${i}`,
        detail: `접수 기록 #${i}`,
      };
      store.appendAutopilotEvent(acctFullProtected, event);
    }
    store.appendAutopilotEvent(acctFullProtected, {
      id: 'latest-blocked-after-200',
      at: new Date(baseMs + 500_000).toISOString(),
      day: TEST_DAY_ISO,
      level: 'warning',
      kind: 'order_blocked',
      code: '005930',
      title: '최신 매수 보류',
      detail: '방금 발생한 차단 사유',
    });
    const afterNewBlocked = store.autopilotEvents(acctFullProtected);
    assert.equal(afterNewBlocked.length, 200);
    assert.equal(afterNewBlocked[0]!.id, 'latest-blocked-after-200');
    assert.equal(
      afterNewBlocked.filter((e) => e.kind === 'order_submitted').length,
      199,
      '최신 핵심 이벤트 199건 보존',
    );

    // 4) 스키마 DDL 0건 확인: schema_version=1 및 autopilot_events 5개 고정 컬럼(id, account, day, created_at, body) 불변
    const rawDb = new DatabaseSync(dbPath);
    try {
      const verRow = rawDb.prepare('SELECT schema_version FROM workspace WHERE id = 1').get() as {
        schema_version: number;
      };
      assert.equal(verRow.schema_version, 1);
      const cols = rawDb
        .prepare('PRAGMA table_info(autopilot_events)')
        .all() as Array<{ name: string }>;
      assert.deepEqual(
        cols.map((c) => c.name),
        ['id', 'account', 'day', 'created_at', 'body'],
      );
    } finally {
      rawDb.close();
    }
  } finally {
    store.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 4. 구조 수정된 설계 D: quote -> orderbook 순서 유지 + MAX_BUY_QUOTE_AGE_MS 분리 + 호가 2초 하드 불변식
// ============================================================================

test('item570 [4-A]: KIS 직렬 페이싱(1.1~2.5초 지연) 하에서 quote -> orderbook 매수가 paper.ts 중복 quote 재조회 0회로 통과한다', async (t) => {
  const h = createItem570Harness(t);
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
    assert.ok(
      MAX_BUY_QUOTE_AGE_MS >= 6_000 && MAX_BUY_QUOTE_AGE_MS <= 10_000,
      `MAX_BUY_QUOTE_AGE_MS(${MAX_BUY_QUOTE_AGE_MS})는 6,000~10,000ms 범위 내 명시 상수여야 한다`,
    );

    h.store.saveMasters([
      {
        exchange: 'KOSPI',
        source: 'https://new.real.download.dws.co.kr/common/master/kospi_code.mst.zip',
        sha256: 'd'.repeat(64),
        collectedAt: '2026-12-09T08:00:00.000Z',
        rows: [
          { code: '005930', isin: 'KR7005930003', name: '삼성전자', exchange: 'KOSPI', kind: 'stock', group: 'ST', sector: '전기·전자', tradingHalted: false, liquidation: false },
        ],
      },
    ]);
    const bars = buildDailyBars('005930', TEST_DAY_COMPACT, 70_000, 75);
    h.store.saveMorningScanSymbol('005930', bars.at(-1)!.date, 'cal-570-4a', 'passed', bars);

    await autopilot.arm({});
    const sock = h.sockets.at(-1)!;
    sock.emit('open');
    sock.acknowledgeAll(autopilot.snapshot().signalBook!.subscribedCodes, TEST_HTS_ID);
    await new Promise((r) => setImmediate(r));
    await autopilot.flushQueue();

    const existingBookRow = h.store.autopilotSignalBook(h.account, TEST_DAY_ISO)!;
    h.store.saveAutopilotSignalBook(
      h.account,
      TEST_DAY_ISO,
      existingBookRow.inputsHash,
      {
        ...existingBookRow.book,
        subscribedCodes: ['005930'],
        candidates: [
          makeCandidate({
            code: '005930',
            lastClose: 70_000,
            entryTriggerPrice: 69_500,
            stopPrice: 67_500,
            takeProfitPrice: 76_000,
            allocatedBudget: 500_000,
            originalAllocatedBudget: 500_000,
            exposureRoom: 2_000_000,
          }),
        ],
      },
      new Date(h.now()).toISOString(),
    );

    // KIS 직렬 페이싱(1,100~2,500ms) 모사:
    // service.ts quote -> orderbook(1,500ms 지연) -> buyingPower(1,100ms) -> paper.ts balance/orders(1,100ms) -> buyingPower(1,200ms) -> orderbook(1,200ms)
    // (진행 중 실시간 WS 틱이 정상 스트리밍되는 장중 환경)
    h.mockState.quoteDelayMs = 1_100;
    h.mockState.orderbookDelayMs = 1_500;
    h.mockState.buyingPowerDelayMs = 1_200;
    h.mockState.balanceDelayMs = 600;
    h.mockState.dailyOrdersDelayMs = 600;

    let streamVol = 1_000_000;
    h.mockState.onBeforeEndpoint = () => {
      streamVol += 50;
      sock.frame(buildWsPriceFrame('005930', 70_000, streamVol, kstHmsFromMs(h.now()), TEST_DAY_COMPACT));
    };

    const quoteCallsBefore = h.mockState.quoteCallCount;
    h.restTrace.length = 0;

    streamVol += 50;
    sock.frame(buildWsPriceFrame('005930', 70_000, streamVol, kstHmsFromMs(h.now()), TEST_DAY_COMPACT));
    await autopilot.flushQueue();

    assert.equal(h.submittedOrders.length, 1, '직렬 페이싱(1.1~2.5s) 환경에서 신규 매수 정상 접수');
    assert.equal(h.submittedOrders[0]!.tr, 'VTTC0012U');
    assert.equal(h.submittedOrders[0]!.body.PDNO, '005930');

    // service.ts에서 선행 조회한 quote 1회만 호출되고 paper.ts 내부 불필요 quote 재조회는 0회!
    assert.equal(
      h.mockState.quoteCallCount - quoteCallsBefore,
      1,
      'service.ts 선행 quote 1회 외 paper.ts 불필요 중복 quote 재조회 0회',
    );

    // quote -> orderbook 순서 불변 검증(첫 시세 조회가 항상 호가 조회보다 선행하고 전송 직전 마지막 시세성 조회는 orderbook!)
    const marketDataEndpoints = h.restTrace
      .map((r) => r.endpoint)
      .filter((ep) => ep.endsWith('/inquire-price') || ep.endsWith('/inquire-asking-price-exp-ccn'));
    assert.deepEqual(
      marketDataEndpoints,
      [
        '/uapi/domestic-stock/v1/quotations/inquire-price',
        '/uapi/domestic-stock/v1/quotations/inquire-asking-price-exp-ccn',
        '/uapi/domestic-stock/v1/quotations/inquire-asking-price-exp-ccn',
      ],
      'service(quote -> orderbook) 후 paper(재조회 0회 -> 직전 orderbook) 순서 100% 유지',
    );
  } finally {
    h.mockState.onBeforeEndpoint = undefined;
    autopilot.close();
    h.cleanup();
  }
});

test('item570 [4-B]: orderbook.observedAt > 2,000ms 시 ORDERBOOK_STALE 차단, beforeDispatch 2초 만료 Fail-Closed 차단, quote > MAX_BUY_QUOTE_AGE_MS 시 quote 재조회 -> orderbook 마지막 조회 및 거래정지/가격괴리 차단 검증', async (t) => {
  const h = createItem570Harness(t);
  try {
    const cfg = h.store.autopilotConfig();
    const risk: Risk = h.store.read().risk;

    const freshQuote: KisQuote = {
      code: '005930',
      price: 70_000,
      change: 1.2,
      upper: 91_000,
      lower: 49_000,
      tickSize: 100,
      stopped: false,
      liquidation: false,
      receivedAt: new Date(h.now() - 500).toISOString(),
    };
    const staleBook: KisOrderbook = {
      code: '005930',
      asprTime: '101500',
      observedAt: new Date(h.now() - (MAX_ORDERBOOK_AGE_MS + 1)).toISOString(),
      asks: [{ level: 1, price: 70_100, qty: 20 }],
      bids: [{ level: 1, price: 70_000, qty: 20 }],
      totalAskQty: 20,
      totalBidQty: 20,
    };

    // 1) quote가 신선(500ms)해도 orderbook.observedAt > 2,000ms(2,001ms)이면 ORDERBOOK_STALE 즉시 차단
    const staleBookCheck = validateOrderbookForExecution({
      orderbook: staleBook,
      quote: freshQuote,
      kind: 'stock',
      policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
      nowMs: h.now(),
      side: 'buy',
      maxQuoteAgeMs: MAX_BUY_QUOTE_AGE_MS,
    });
    assert.equal(staleBookCheck.ok, false);
    if (!staleBookCheck.ok) {
      assert.equal(staleBookCheck.reasonCode, 'ORDERBOOK_STALE');
    }

    const staleBookPlan = await planAutopilotBuyOrder({
      code: '005930',
      kind: 'stock',
      policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
      risk,
      quote: freshQuote,
      orderbook: staleBook,
      nowMs: h.now(),
      baselineEquity: 10_000_000,
      balanceCash: 10_000_000,
      heldQty: 0,
      activePositionCodes: new Set(),
      brokerOrders: [],
      candidateBudget: 500_000,
      exposureRoom: 2_000_000,
      fetchBuyingPower: async () => ({ qty: 10, cash: 10_000_000 }),
    });
    assert.equal(staleBookPlan.ok, false);
    if (!staleBookPlan.ok) {
      assert.equal(staleBookPlan.reasonCode, 'ORDERBOOK_STALE');
    }

    const makeBuyCtx = (bucket: string, prefetchedQuote?: KisQuote): AutopilotSubmitContext => ({
      capability: AUTOPILOT_SUBMIT_CAPABILITY,
      account: h.account,
      day: TEST_DAY_ISO,
      signalKey: computeAutopilotSignalKey({
        account: h.account,
        day: TEST_DAY_ISO,
        code: '005930',
        intent: 'entry',
        signalBucket: bucket,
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
      ...(prefetchedQuote ? { prefetchedQuote } : {}),
    });

    // 2) beforeDispatch 직전 호가창 2초 만료(2,001ms) 시 미전송 종결(Fail-Closed, /order-cash 전송 0건)
    const expiredAtDispatch = await h.paper.submit(
      {
        requestId: randomUUID(),
        code: '005930',
        side: 'buy',
        qty: 1,
        price: 70_100,
      },
      (_waitMs?: number, signalCtx?: AutopilotSignalCheckContext) => {
        if (signalCtx?.stage === 'dispatch') {
          h.advanceMs(MAX_ORDERBOOK_AGE_MS + 1);
        }
      },
      undefined,
      undefined,
      makeBuyCtx('buy-before-dispatch-2001ms'),
    );
    assert.equal(expiredAtDispatch.status, 'rejected');
    assert.equal(expiredAtDispatch.notSent, true);
    assert.match(expiredAtDispatch.message, /전송 직전 호가창 유효기간\(2초\)이 만료/);
    assert.equal(h.submittedOrders.length, 0);

    // 3) PaperBroker 직접 호출에서 buyingPower 지연이 2,200ms(> 2s, <= MAX_BUY_QUOTE_AGE_MS)일 때
    //    L4019 중복 quote 재조회 0회(총 quote 1회)로 통과!
    h.advanceMs(15_000); // 이전 미전송 백오프(10s) 경과
    h.mockState.buyingPowerDelayMs = 2_200;
    h.mockState.orderbookDelayMs = 1_500;
    h.mockState.quoteCallCount = 0;
    h.restTrace.length = 0;

    const directAccepted = await h.paper.submit(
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
      makeBuyCtx('buy-direct-2200ms-no-refetch'),
    );
    assert.equal(directAccepted.status, 'accepted');
    assert.equal(h.mockState.quoteCallCount, 1, 'L3655 초기 quote 1회 외 L4019 중복 재조회 0회');
    assert.equal(h.submittedOrders.length, 1);

    // 체결 완료 정리
    h.mockState.brokerOrders[0]!.tot_ccld_qty = '1';
    h.mockState.brokerOrders[0]!.rmn_qty = '0';
    await h.paper.refresh(true);

    // 4) quote가 MAX_BUY_QUOTE_AGE_MS(8,000ms)를 초과한 경우(buyingPower에서 8,500ms 지연):
    //    반드시 quote를 먼저 재조회한 뒤 orderbook을 가장 마지막에 조회하여 orderbook.observedAt <= 2,000ms를 유지하고 통과!
    h.advanceMs(2_000);
    h.mockState.buyingPowerDelayMs = MAX_BUY_QUOTE_AGE_MS + 500; // 8,500ms > 8,000ms
    h.mockState.orderbookDelayMs = 1_200; // <= 2,000ms
    h.mockState.quoteCallCount = 0;
    h.restTrace.length = 0;

    const refreshedAccepted = await h.paper.submit(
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
      makeBuyCtx(
        'buy-expired-quote-refetch-then-orderbook-last',
        { ...freshQuote, receivedAt: new Date(h.now() - 1_000).toISOString() },
      ),
    );
    assert.equal(refreshedAccepted.status, 'accepted');
    assert.equal(h.mockState.quoteCallCount, 1, 'prefetchedQuote 수명 초과 시 L4021에서 정확히 1회 quote 재조회');
    const orderIdx = h.restTrace.findIndex((r) => r.endpoint.endsWith('/order-cash'));
    const preOrderMarketCalls = h.restTrace
      .slice(0, orderIdx)
      .filter((r) => r.endpoint.endsWith('/inquire-price') || r.endpoint.endsWith('/inquire-asking-price-exp-ccn'));
    assert.deepEqual(
      preOrderMarketCalls.map((r) => r.endpoint),
      [
        '/uapi/domestic-stock/v1/quotations/inquire-price',
        '/uapi/domestic-stock/v1/quotations/inquire-asking-price-exp-ccn',
      ],
      'quote 재조회 시에도 반드시 quote -> orderbook 순서로 orderbook을 가장 마지막에 조회',
    );

    h.mockState.brokerOrders[1]!.tot_ccld_qty = '1';
    h.mockState.brokerOrders[1]!.rmn_qty = '0';
    await h.paper.refresh(true);
    h.mockState.buyingPowerDelayMs = 0;
    h.mockState.orderbookDelayMs = 0;

    // 5) quote 수명 초과 재조회 시 거래정지(stopped=true) / 정리매매(liquidation=true) 감지 즉시 Fail-Closed 차단
    h.mockState.quotesByCode.set('005930', {
      price: 70_000,
      upper: 91_000,
      lower: 49_000,
      tickSize: 100,
      stopped: true,
      liquidation: false,
      volume: 600_000,
    });
    const stalePrefetched: KisQuote = {
      ...freshQuote,
      receivedAt: new Date(h.now() - (MAX_BUY_QUOTE_AGE_MS + 500)).toISOString(),
    };
    await assert.rejects(
      () =>
        h.paper.submit(
          { requestId: randomUUID(), code: '005930', side: 'buy', qty: 1, price: 70_100 },
          () => {},
          undefined,
          undefined,
          makeBuyCtx('buy-refetch-halted-block', stalePrefetched),
        ),
      (err: unknown) => err instanceof KisNotSent && /거래정지/.test(err.message),
    );

    h.mockState.quotesByCode.set('005930', {
      price: 70_000,
      upper: 91_000,
      lower: 49_000,
      tickSize: 100,
      stopped: false,
      liquidation: true,
      volume: 600_000,
    });
    await assert.rejects(
      () =>
        h.paper.submit(
          { requestId: randomUUID(), code: '005930', side: 'buy', qty: 1, price: 70_100 },
          () => {},
          undefined,
          undefined,
          makeBuyCtx('buy-refetch-liquidation-block', {
            ...freshQuote,
            receivedAt: new Date(h.now() - (MAX_BUY_QUOTE_AGE_MS + 500)).toISOString(),
          }),
        ),
      (err: unknown) => err instanceof KisNotSent && /정리매매|실시간 거래·호가 상태/.test(err.message),
    );
    h.mockState.quotesByCode.delete('005930');

    // 6) quote.price(70,000원) vs ask1(72,600원, bid1=72,500원으로 호가 자체 스프레드는 13.8bps <= 50bps이나 현재가 대비 +3.7% 급등 괴리) 차단 검증!
    const divergedCheck = validateOrderbookForExecution({
      orderbook: {
        code: '005930',
        asprTime: '101600',
        observedAt: new Date(h.now() - 100).toISOString(),
        asks: [{ level: 1, price: 72_600, qty: 20 }],
        bids: [{ level: 1, price: 72_500, qty: 20 }],
        totalAskQty: 20,
        totalBidQty: 20,
      },
      quote: {
        ...freshQuote,
        price: 70_000,
        receivedAt: new Date(h.now() - 4_000).toISOString(),
      },
      kind: 'stock',
      policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
      nowMs: h.now(),
      side: 'buy',
      maxQuoteAgeMs: MAX_BUY_QUOTE_AGE_MS,
    });
    assert.equal(divergedCheck.ok, false);
    if (!divergedCheck.ok) {
      assert.equal(divergedCheck.reasonCode, 'QUOTE_ORDERBOOK_DIVERGENCE');
    }

    h.mockState.booksByCode.set('005930', {
      asks: [{ price: 72_600, qty: 20 }],
      bids: [{ price: 72_500, qty: 20 }],
    });
    await assert.rejects(
      () =>
        h.paper.submit(
          { requestId: randomUUID(), code: '005930', side: 'buy', qty: 1, price: 72_600 },
          () => {},
          undefined,
          undefined,
          makeBuyCtx('buy-quote-ask1-divergence-block', {
            ...freshQuote,
            price: 70_000,
            receivedAt: new Date(h.now() - 3_000).toISOString(),
          }),
        ),
      (err: unknown) => err instanceof KisNotSent && /가격 괴리/.test(err.message),
    );
    assert.equal(h.submittedOrders.length, 2, '차단 케이스들에서는 추가 주문 전송 0건');
  } finally {
    h.cleanup();
  }
});
