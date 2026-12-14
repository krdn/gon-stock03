import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { test, type TestContext } from 'node:test';
import { isKrxTradingDay } from '../shared/krx-calendar.ts';
import type { StoredBar } from '../shared/market-data.ts';
import type { BrokerOrder, ConnectionState, KisOrderbook, KisQuote, PaperOrder } from '../shared/model.ts';
import { connectionSchema } from '../shared/contracts.ts';
import {
  DEFAULT_PAPER_AUTOPILOT_POLICY,
  krxTickSize,
  type PaperAutopilotCandidate,
  type PaperAutopilotPolicy,
  type PaperAutopilotSignalBook,
} from '../shared/paper-autopilot.ts';
import {
  computeAutopilotSignalKey,
  computeMinOneShareRequiredBudget,
  planAutopilotBuyOrder,
} from '../server/autopilot/execution-planner.ts';
import {
  PaperAutopilot,
  type SettlementReallocationRun,
} from '../server/autopilot/service.ts';
import {
  allocateSignalBookBudgets,
  reallocateSignalBookAfterSettlement,
  reclampSignalBook,
  type SettlementReallocationOptions,
} from '../server/autopilot/signal-book.ts';
import {
  computeFilledBuyAmount,
  computeOpenBuyReserve,
  resolveAutopilotTradableCash,
  resolveAutopilotTradableCashSource,
} from '../server/autopilot/tradable-cash.ts';
import { KisClient, KisFailure, KisNotSent, parseSignedOptionalAmount } from '../server/kis.ts';
import { MarketData } from '../server/market-data.ts';
import { MarketDataSync } from '../server/market-sync.ts';
import { AUTOPILOT_SUBMIT_CAPABILITY, PaperBroker } from '../server/paper.ts';
import {
  Realtime,
  assertPaperKisWsEndpoint,
  type SocketFactory,
} from '../server/realtime.ts';
import { Store } from '../server/store.ts';

// item:570 PR-A2 (P1 자본 효율): 보완된 설계 B(settlementCash 단일 헬퍼) + 보완된 설계 C(체결 정산 재배분) 회귀 테스트.
// 모든 검증은 100% 오프라인(모의 transport · 인메모리 SQLite)이며 KIS 실호출·운영 DB 접근이 없다.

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
    /** item:570 PR-A2: `prvs_rcdl_excc_amt` 원시 문자열(undefined면 필드 생략). */
    settlementRaw: undefined as string | undefined,
    /** item:570 PR-A2: `nxdy_excc_amt` 원시 문자열(undefined면 필드 생략). */
    nextDayRaw: undefined as string | undefined,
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
            ...(mockState.settlementRaw !== undefined ? { prvs_rcdl_excc_amt: mockState.settlementRaw } : {}),
            ...(mockState.nextDayRaw !== undefined ? { nxdy_excc_amt: mockState.nextDayRaw } : {}),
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
      key: 'TEST_KEY_570B',
      secret: 'TEST_SECRET_570B',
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
// 공용 픽스처 (2026-12-11 16:58 KST 운영 모의 계좌 1회 읽기 실측값 재현)
// ============================================================================

const MEASURED = {
  /** `dnca_tot_amt` D+0 예수금 */
  cash: 6_632_775,
  /** `nxdy_excc_amt` D+1 익일정산금 */
  nextDayCash: 9_932_278,
  /** `prvs_rcdl_excc_amt` D+2 가수도정산금 */
  settlementCash: 8_476_078,
  /** `tot_evlu_amt` 총평가금액 */
  totalEquity: 9_923_078,
  /** 207940 당일 매수 체결액(1주) */
  filled207940: 1_456_000,
  /** 207940 평가액 */
  value207940: 1_447_000,
  /** `VTTC8908R` `nrcvb_buy_qty` */
  nrcvbBuyQty: 23,
  /** `min(nrcvb_buy_amt 8,474,878, ord_psbl_cash 8,433,697)` */
  buyingPowerCash: 8_433_697,
} as const;

const SECTORS: Record<string, string> = {
  '207940': '제약',
  '006800': '증권',
  '005380': '운수장비',
};

const SCENARIO_POLICY: PaperAutopilotPolicy = {
  ...DEFAULT_PAPER_AUTOPILOT_POLICY,
  maxOrderAmount: 2_500_000,
  maxPositionAmount: 3_000_000,
  maxPositions: 5,
  minCashReservePct: 15,
};
const SCENARIO_RISK = { maxOrder: 10_000_000, maxPosition: 10_000_000 };
/** ceil(9,923,078 × 15%) */
const SCENARIO_MIN_RESERVE = Math.ceil(MEASURED.totalEquity * 0.15);

function scenarioCandidates(): PaperAutopilotCandidate[] {
  return [
    makeCandidate({
      code: '207940',
      sector: SECTORS['207940'],
      lastClose: 1_450_000,
      entryTriggerPrice: 1_440_000,
      stopPrice: 1_390_000,
      takeProfitPrice: 1_560_000,
      votes: { trend: 1, squeeze: 1, meanReversion: 1, breakout: 1, studio: 0, totalScore: 4 },
      allocatedBudget: 2_500_000,
      originalAllocatedBudget: 2_500_000,
      exposureRoom: 3_000_000,
    }),
    makeCandidate({
      code: '006800',
      sector: SECTORS['006800'],
      lastClose: 25_000,
      entryTriggerPrice: 24_800,
      stopPrice: 24_000,
      takeProfitPrice: 27_000,
      votes: { trend: 1, squeeze: 1, meanReversion: 0, breakout: 1, studio: 0, totalScore: 3 },
      allocatedBudget: 2_500_000,
      originalAllocatedBudget: 2_500_000,
      exposureRoom: 3_000_000,
    }),
    makeCandidate({
      code: '005380',
      sector: SECTORS['005380'],
      lastClose: 271_500,
      entryTriggerPrice: 270_000,
      stopPrice: 262_000,
      takeProfitPrice: 293_000,
      votes: { trend: 1, squeeze: 0, meanReversion: 0, breakout: 1, studio: 0, totalScore: 2 },
      allocatedBudget: 0,
      originalAllocatedBudget: 0,
      exposureRoom: 3_000_000,
    }),
  ];
}

function makeBook(candidates: PaperAutopilotCandidate[], subscribedCodes?: string[]): PaperAutopilotSignalBook {
  return {
    day: TEST_DAY_ISO,
    inputsHash: 'a'.repeat(64),
    generatedAt: '2026-12-09T23:00:00.000Z',
    midSession: false,
    cautiousMacro: false,
    studioCandidatesUsed: 0,
    subscribedCodes: subscribedCodes ?? candidates.map((c) => c.code).slice(0, 18),
    candidates,
    warnings: [],
    etfBaskets: {},
    etfCashWeights: {},
    etfNonEquityWeights: {},
    unvaluedHeldEtf: false,
    constituentSectors: {},
  };
}

function reallocOptions(overrides: Partial<SettlementReallocationOptions> = {}): SettlementReallocationOptions {
  return {
    policy: SCENARIO_POLICY,
    risk: SCENARIO_RISK,
    holdings: [{ code: '207940', value: MEASURED.value207940, kind: 'stock', slotExempt: true }],
    totalEquity: MEASURED.totalEquity,
    balanceConfirmed: true,
    tradableCash: MEASURED.settlementCash,
    cashSource: 'settlement',
    settlementStale: false,
    todayFilledBuyAmount: MEASURED.filled207940,
    pendingBuyReserved: 0,
    heldCodes: new Set(['207940']),
    entryClaimedCodes: new Set(['207940']),
    pendingBuyCodes: new Set(),
    resolveSector: (code) => SECTORS[code],
    resolveKind: () => 'stock',
    ...overrides,
  };
}

const budgetOf = (book: PaperAutopilotSignalBook, code: string) =>
  book.candidates.find((c) => c.code === code)!.allocatedBudget;
const originalOf = (book: PaperAutopilotSignalBook, code: string) =>
  book.candidates.find((c) => c.code === code)!.originalAllocatedBudget;

// ============================================================================
// 1. prvs_rcdl_excc_amt 부호 허용 파서 · 클램프 · 다중 페이지 계약
// ============================================================================

test('item570-A2 [1-A]: 부호 허용 선택 숫자 파서와 resolveAutopilotTradableCash Fail-Closed 클램프(음수 0 · 누락만 D+0 폴백)', () => {
  assert.equal(parseSignedOptionalAmount('8476078'), 8_476_078);
  assert.equal(parseSignedOptionalAmount('0'), 0);
  assert.equal(parseSignedOptionalAmount('-150000'), -150_000);
  assert.equal(parseSignedOptionalAmount(' 9932278 '), 9_932_278);
  assert.equal(parseSignedOptionalAmount(undefined), undefined);
  assert.equal(parseSignedOptionalAmount(null), undefined);
  assert.equal(parseSignedOptionalAmount(''), undefined);
  assert.equal(parseSignedOptionalAmount('NaN'), undefined);
  assert.equal(parseSignedOptionalAmount('abc'), undefined);
  assert.equal(parseSignedOptionalAmount('1e9'), undefined);
  assert.equal(parseSignedOptionalAmount(12345), undefined, '문자열이 아닌 원시값은 강등');

  // 양수: settlementCash 그대로
  assert.equal(resolveAutopilotTradableCash({ cash: MEASURED.cash, settlementCash: MEASURED.settlementCash }), MEASURED.settlementCash);
  // 0: 0 (D+0으로 폴백 금지)
  assert.equal(resolveAutopilotTradableCash({ cash: MEASURED.cash, settlementCash: 0 }), 0);
  // 음수: 0 클램프 (D+0 6,632,775원으로 절대 폴백하지 않음 · 미수 차단)
  assert.equal(resolveAutopilotTradableCash({ cash: MEASURED.cash, settlementCash: -150_000 }), 0);
  // 비유한 숫자: 0 (Fail-Closed)
  assert.equal(resolveAutopilotTradableCash({ cash: MEASURED.cash, settlementCash: Number.NaN }), 0);
  // 누락(undefined 강등)일 때만 Math.max(0, cash) 보수 폴백
  assert.equal(resolveAutopilotTradableCash({ cash: MEASURED.cash }), MEASURED.cash);
  assert.equal(resolveAutopilotTradableCash({ cash: MEASURED.cash, settlementCash: undefined }), MEASURED.cash);
  assert.equal(resolveAutopilotTradableCash({ cash: -10 }), 0);
  assert.equal(resolveAutopilotTradableCash(undefined), 0);
  assert.equal(resolveAutopilotTradableCashSource({ cash: 1, settlementCash: -1 }), 'settlement');
  assert.equal(resolveAutopilotTradableCashSource({ cash: 1 }), 'dnca_fallback');
});

const kisCredentials = { key: 'fixture-key-570b', secret: 'fixture-secret-570b', account: '00000000', product: '01' };

function balanceClient(output2Rows: Array<Record<string, string>>, positions: Array<Record<string, string>> = []) {
  let page = 0;
  return new KisClient(
    kisCredentials,
    async (url) => {
      if (String(url).endsWith('/tokenP')) return Response.json({ access_token: 'token', expires_in: 86_400 });
      const row = output2Rows[Math.min(page, output2Rows.length - 1)];
      page += 1;
      const more = page < output2Rows.length;
      return Response.json(
        {
          rt_cd: '0',
          output1: page === 1 ? positions : [],
          output2: [row],
          ...(more ? { ctx_area_fk100: `fk${page}`, ctx_area_nk100: `nk${page}` } : {}),
        },
        { headers: { tr_cont: more ? 'M' : '' } },
      );
    },
    0,
  );
}

test('item570-A2 [1-B]: KIS 잔고 응답 prvs_rcdl_excc_amt 양수·0·음수·누락·빈 문자열·비숫자 파싱과 잔고 조회 비실패 안전 강등 · 다중 페이지 불일치 계약 오류', async () => {
  const base = { dnca_tot_amt: String(MEASURED.cash), tot_evlu_amt: String(MEASURED.totalEquity) };
  const cases: Array<{ label: string; raw: string | undefined; expected: number | undefined }> = [
    { label: '양수', raw: '8476078', expected: 8_476_078 },
    { label: '0', raw: '0', expected: 0 },
    { label: '음수', raw: '-150000', expected: -150_000 },
    { label: '누락', raw: undefined, expected: undefined },
    { label: '빈 문자열', raw: '', expected: undefined },
    { label: 'NaN', raw: 'NaN', expected: undefined },
    { label: 'abc', raw: 'abc', expected: undefined },
  ];
  for (const c of cases) {
    const client = balanceClient([
      { ...base, nxdy_excc_amt: String(MEASURED.nextDayCash), ...(c.raw !== undefined ? { prvs_rcdl_excc_amt: c.raw } : {}) },
    ]);
    try {
      const conn = await client.balance(true);
      assert.equal(conn.status.phase, 'ready', `${c.label}: 잔고 조회 전체 성공(계약 실패 없음)`);
      assert.equal(conn.balance!.cash, MEASURED.cash, `${c.label}: 기존 cash(dnca_tot_amt) 의미 100% 보존`);
      assert.equal(conn.balance!.settlementCash, c.expected, `${c.label}: settlementCash 파싱`);
      assert.equal(conn.balance!.nextDayCash, MEASURED.nextDayCash);
      if (c.expected === undefined) {
        assert.equal('settlementCash' in conn.balance!, false, `${c.label}: 강등 시 필드 생략`);
        assert.equal(resolveAutopilotTradableCash(conn.balance), MEASURED.cash, `${c.label}: 누락·강등만 D+0 보수 폴백`);
      } else if (c.expected < 0) {
        assert.equal(resolveAutopilotTradableCash(conn.balance), 0, '음수는 0 클램프 · D+0 6,632,775원 폴백 금지');
      } else {
        assert.equal(resolveAutopilotTradableCash(conn.balance), c.expected);
      }
      assert.equal(connectionSchema.shape.balance.safeParse(conn.balance).success, true, `${c.label}: 공유 계약(connectionSchema) 통과`);
    } finally {
      client.close();
    }
  }

  // 다중 페이지 일관(동일 settlementCash) → 성공
  const consistent = balanceClient([
    { ...base, prvs_rcdl_excc_amt: '8476078' },
    { ...base, prvs_rcdl_excc_amt: '8476078' },
  ]);
  try {
    const conn = await consistent.balance(true);
    assert.equal(conn.balance!.settlementCash, MEASURED.settlementCash);
    assert.equal(conn.status.pages, 2);
  } finally {
    consistent.close();
  }

  // 다중 페이지(page > 0) settlementCash 불일치 → 계약 오류(불완전 잔고 미표시)
  for (const [first, second] of [
    ['8476078', '8476079'],
    ['8476078', undefined],
    [undefined, '-150000'],
  ] as const) {
    const changed = balanceClient([
      { ...base, ...(first !== undefined ? { prvs_rcdl_excc_amt: first } : {}) },
      { ...base, ...(second !== undefined ? { prvs_rcdl_excc_amt: second } : {}) },
    ]);
    try {
      await assert.rejects(
        changed.balance(true),
        (err: unknown) => err instanceof KisFailure && err.kind === 'contract' && /합계가 바뀌/.test(err.message),
      );
      assert.equal(changed.connection().balance, undefined);
    } finally {
      changed.close();
    }
  }
});

// ============================================================================
// 2. 5개 지점 단일 헬퍼 정합성 & 미수 0% 하드 캡
// ============================================================================

test('item570-A2 [2-A]: signal-book 배분(allocateSignalBookBudgets)이 D+2 settlementCash로 단주 미만 절사 없이 005380에 배정하고 D+0이면 절사된다', () => {
  // 장전(207940 매수 전) 동일 후보: D+0(6,632,775) 풀 5,144,313원 → 005380 잔여 144,313원 < 1주 → 0원 절사
  const preCandidates = scenarioCandidates().map((c) =>
    c.code === '005380' ? c : { ...c, allocatedBudget: 0, originalAllocatedBudget: 0 },
  );
  const common = {
    candidates: preCandidates,
    policy: SCENARIO_POLICY,
    risk: SCENARIO_RISK,
    cautiousMacro: false,
    holdings: [],
    etfBaskets: {},
    unvaluedHeldEtf: false,
    resolveSector: (code: string) => SECTORS[code],
    totalEquity: MEASURED.totalEquity,
    balanceConfirmed: true,
    capByOriginalBudget: false,
    downwardOnly: false,
  };
  const dnca = allocateSignalBookBudgets({ ...common, availableCash: resolveAutopilotTradableCash({ cash: MEASURED.cash }) });
  assert.deepEqual(dnca.map((a) => a.allocatedBudget), [2_500_000, 2_500_000, 0], 'D+0 기준 005380 0원 절사(실전 재현)');
  const settlement = allocateSignalBookBudgets({
    ...common,
    availableCash: resolveAutopilotTradableCash({ cash: MEASURED.cash, settlementCash: MEASURED.nextDayCash }),
  });
  assert.deepEqual(settlement.map((a) => a.allocatedBudget), [2_500_000, 2_500_000, 2_500_000], 'D+2 기준 005380 정상 배정');
  // 음수 settlementCash는 신규 배정 0원(미수 차단)
  const negative = allocateSignalBookBudgets({
    ...common,
    availableCash: resolveAutopilotTradableCash({ cash: MEASURED.cash, settlementCash: -150_000 }),
  });
  assert.deepEqual(negative.map((a) => a.allocatedBudget), [0, 0, 0]);
});

function hyundaiQuote(nowMs: number): KisQuote {
  return {
    code: '005380',
    price: 271_500,
    change: 0.5,
    upper: 352_500,
    lower: 190_500,
    tickSize: 500,
    stopped: false,
    liquidation: false,
    receivedAt: new Date(nowMs - 300).toISOString(),
  };
}
function hyundaiBook(nowMs: number): KisOrderbook {
  return {
    code: '005380',
    asprTime: '101500',
    observedAt: new Date(nowMs - 300).toISOString(),
    asks: [
      { level: 1, price: 272_000, qty: 30 },
      { level: 2, price: 272_500, qty: 30 },
    ],
    bids: [
      { level: 1, price: 271_500, qty: 30 },
      { level: 2, price: 271_000, qty: 30 },
    ],
    totalAskQty: 60,
    totalBidQty: 60,
  };
}

test('item570-A2 [2-B]: execution-planner가 단일 헬퍼로 D+2 가용현금을 산출하되 buyingPower.cash·nrcvb_buy_qty 하드 캡을 유지한다', async () => {
  const policy = { ...SCENARIO_POLICY, maxOrderAmount: 6_000_000, maxPositionAmount: 6_000_000 };
  const plan = (settlementCash: number | undefined, power: { qty: number; cash: number }) =>
    planAutopilotBuyOrder({
      code: '005380',
      kind: 'stock',
      policy,
      risk: { ...SCENARIO_RISK, dailyLoss: 300_000, halted: false },
      quote: hyundaiQuote(TEST_NOW_MS),
      orderbook: hyundaiBook(TEST_NOW_MS),
      nowMs: TEST_NOW_MS,
      baselineEquity: 10_000_000,
      balanceCash: MEASURED.cash,
      ...(settlementCash !== undefined ? { settlementCash } : {}),
      heldQty: 0,
      activePositionCodes: new Set(),
      brokerOrders: [],
      candidateBudget: 5_500_000,
      exposureRoom: 6_000_000,
      fetchBuyingPower: async () => power,
    });

  const measuredPower = { qty: MEASURED.nrcvbBuyQty, cash: MEASURED.buyingPowerCash };
  // D+2: (8,476,078 - 1,500,000) → 예산 5,500,000원 → 20주(5,440,000원)
  const withSettlement = await plan(MEASURED.settlementCash, measuredPower);
  assert.equal(withSettlement.ok, true);
  if (withSettlement.ok) assert.equal(withSettlement.order.qty, 20);
  // D+0 폴백: (6,632,775 - 1,500,000) = 5,132,775원 → 18주
  const dncaOnly = await plan(undefined, measuredPower);
  assert.equal(dncaOnly.ok, true);
  if (dncaOnly.ok) assert.equal(dncaOnly.order.qty, 18);
  // 음수 settlementCash: 0 클램프 → D+0으로 폴백하지 않고 매수 보류
  const negative = await plan(-150_000, measuredPower);
  assert.equal(negative.ok, false);
  if (!negative.ok) assert.equal(negative.reasonCode, 'INSUFFICIENT_BUDGET_OR_RESERVE');
  // nrcvb_buy_qty 하드 캡(15주)
  const qtyCapped = await plan(MEASURED.settlementCash, { qty: 15, cash: MEASURED.buyingPowerCash });
  assert.equal(qtyCapped.ok, true);
  if (qtyCapped.ok) assert.equal(qtyCapped.order.qty, 15);
  // buyingPower.cash 하드 캡: min(tradableCash, buyingPower.cash) → floor(2,000,000 / 272,000) = 7주
  const cashCapped = await plan(MEASURED.settlementCash, { qty: MEASURED.nrcvbBuyQty, cash: 2_000_000 });
  assert.equal(cashCapped.ok, true);
  if (cashCapped.ok) {
    assert.equal(cashCapped.order.qty, 7);
    assert.ok(cashCapped.order.qty * cashCapped.order.price <= 2_000_000, '미수 0%: 매수가능 현금 초과 주문 0건');
  }
});

test('item570-A2 [2-C]: 계약 순수 함수 — 미체결 매수 예약액(지정가·시장가 상한가)·당일 체결 매수액 계산과 미확정 시장가 Fail-Closed', () => {
  const limit: Pick<BrokerOrder, 'brokerId' | 'side' | 'price' | 'remaining' | 'cancelled'> = {
    brokerId: '0001', side: 'buy', price: 100_000, remaining: 10, cancelled: false,
  };
  const market = { brokerId: '0002', side: 'buy' as const, price: 0, remaining: 4, cancelled: false };
  assert.equal(computeOpenBuyReserve([limit]), 1_000_000);
  assert.equal(
    computeOpenBuyReserve([limit, market], new Map([['2', 4 * 352_500]])),
    1_000_000 + 1_410_000,
    '시장가 미체결은 상한가 예약액(정규화 brokerId)으로 100% 차감',
  );
  assert.equal(computeOpenBuyReserve([limit, market]), null, '예약액 미확정 외부 시장가 매수는 null(Fail-Closed)');
  assert.equal(computeOpenBuyReserve([{ ...market, cancelled: true }]), 0);
  assert.equal(computeOpenBuyReserve([{ ...limit, side: 'sell' }]), 0);

  assert.equal(computeFilledBuyAmount([{ side: 'buy', filled: 1, price: 1_456_000 }]), 1_456_000);
  assert.equal(computeFilledBuyAmount([{ side: 'buy', filled: 2, price: 0, fillAmount: 500_000 }]), 500_000);
  assert.equal(computeFilledBuyAmount([{ side: 'buy', filled: 2, price: 0, avgFillPrice: 250_000.5 }]), 500_001);
  assert.equal(computeFilledBuyAmount([{ side: 'buy', filled: 2, price: 0 }]), null);
  assert.equal(computeFilledBuyAmount([{ side: 'sell', filled: 2, price: 0 }]), 0);
});

function configureMeasuredAccount(h: ReturnType<typeof createItem570Harness>, settlementRaw: string | undefined) {
  h.mockState.cash = MEASURED.cash;
  h.mockState.totalEquity = MEASURED.totalEquity;
  h.mockState.settlementRaw = settlementRaw;
  h.mockState.nextDayRaw = String(MEASURED.nextDayCash);
  h.mockState.buyingPowerQty = MEASURED.nrcvbBuyQty;
  h.mockState.buyingPowerCash = MEASURED.buyingPowerCash;
  h.mockState.quotesByCode.set('005380', {
    price: 271_500,
    upper: 352_500,
    lower: 190_500,
    tickSize: 500,
    stopped: false,
    liquidation: false,
    volume: 800_000,
  });
  h.mockState.booksByCode.set('005380', {
    asks: [
      { price: 272_000, qty: 30 },
      { price: 272_500, qty: 30 },
    ],
    bids: [
      { price: 271_500, qty: 30 },
      { price: 271_000, qty: 30 },
    ],
  });
  h.store.update((s) => {
    s.risk = { ...s.risk, maxOrder: 10_000_000, maxPosition: 10_000_000, dailyLoss: 300_000, halted: false };
  });
  const cfg = h.store.autopilotConfig();
  h.store.updateAutopilotPolicy(cfg.revision, {
    maxOrderAmount: 6_000_000,
    maxPositionAmount: 6_000_000,
    maxPositions: 5,
    minCashReservePct: 15,
  });
}

test('item570-A2 [2-D]: paper.ts 자율 사전검사 예비현금이 단일 헬퍼(settlementCash)로 정합화되어 어제 전량 매도 D+2 매도대금 매수를 차단하지 않는다 · 음수는 D+0 폴백 없이 차단', async (t) => {
  // 20주 × 272,000원 = 5,440,000원 · 기준자산 10,000,000원 × 15% = 1,500,000원 예비현금
  // D+0: 6,632,775 - 5,440,000 = 1,192,775 < 1,500,000 → 차단 / D+2: 8,476,078 - 5,440,000 = 3,036,078 ≥ 1,500,000 → 통과
  assert.ok(MEASURED.cash - 5_440_000 < 1_500_000 && MEASURED.settlementCash - 5_440_000 >= 1_500_000);
  const runSubmit = async (settlementRaw: string | undefined, qty: number, powerQty?: number) => {
    const h = createItem570Harness(t);
    try {
      configureMeasuredAccount(h, settlementRaw);
      if (powerQty !== undefined) h.mockState.buyingPowerQty = powerQty;
      const cfg = h.store.autopilotConfig();
      const order = await h.paper
        .submit(
        { requestId: randomUUID(), code: '005380', side: 'buy', qty, price: 272_000 },
        () => {},
        undefined,
        undefined,
        {
          capability: AUTOPILOT_SUBMIT_CAPABILITY,
          account: h.account,
          day: TEST_DAY_ISO,
          signalKey: computeAutopilotSignalKey({ account: h.account, day: TEST_DAY_ISO, code: '005380', intent: 'entry', signalBucket: 'entry:20261209' }),
          intent: 'entry',
          assetKind: 'stock',
          policy: cfg.policy,
          expectedPolicyRevision: cfg.revision,
          exchangeNotice: { date: TEST_DAY_ISO, open: '09:00', close: '15:30', source: 'krx-calendar' },
        },
      )
        .then(
          (value) => ({ status: value.status, message: value.message, notSent: Boolean(value.notSent) }),
          (err: unknown) => ({ status: 'thrown' as const, message: err instanceof Error ? err.message : String(err), notSent: err instanceof KisNotSent }),
        );
      return { order, submitted: h.submittedOrders.map((o) => o.body) };
    } finally {
      h.cleanup();
    }
  };

  const accepted = await runSubmit(String(MEASURED.settlementCash), 20);
  assert.equal(accepted.order.status, 'accepted', accepted.order.message);
  assert.equal(accepted.submitted.length, 1);
  assert.equal(accepted.submitted[0]!.ORD_QTY, '20');

  // settlementCash 누락(D+0 보수 폴백) 시 동일 규모 주문은 예비현금 검사로 차단된다
  const fallbackBlocked = await runSubmit(undefined, 20);
  assert.equal(fallbackBlocked.order.status, 'thrown');
  assert.equal(fallbackBlocked.order.notSent, true, 'KisNotSent 미전송 종결');
  assert.match(fallbackBlocked.order.message, /최소 예비현금/);
  assert.equal(fallbackBlocked.submitted.length, 0);

  // 음수 settlementCash(-150,000원)는 0 클램프 → D+0(6,632,775원)으로 폴백하지 않고 1주 매수도 차단(미수 0%)
  const negativeBlocked = await runSubmit('-150000', 1);
  assert.equal(negativeBlocked.order.status, 'thrown');
  assert.equal(negativeBlocked.order.notSent, true, 'KisNotSent 미전송 종결');
  assert.match(negativeBlocked.order.message, /최소 예비현금/);
  assert.equal(negativeBlocked.submitted.length, 0, '차단 주문의 /order-cash 전송 0건');

  // KIS 매수가능조회 하드 캡: settlementCash가 충분해도 nrcvb_buy_qty(19주) 초과 수량(20주)은 차단
  const overQty = await runSubmit(String(MEASURED.settlementCash), 20, 19);
  assert.equal(overQty.order.status, 'thrown');
  assert.match(overQty.order.message, /미수 없는 매수 가능 수량/);
  assert.equal(overQty.submitted.length, 0);
});

function createAutopilotFor(h: ReturnType<typeof createItem570Harness>) {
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
  return { autopilot, realtime };
}

function seedMasters(h: ReturnType<typeof createItem570Harness>, codes: Array<{ code: string; name: string; sector: string; close: number }>) {
  h.store.saveMasters([
    {
      exchange: 'KOSPI',
      source: 'https://new.real.download.dws.co.kr/common/master/kospi_code.mst.zip',
      sha256: 'e'.repeat(64),
      collectedAt: '2026-12-09T08:00:00.000Z',
      rows: codes.map((c) => ({
        code: c.code,
        isin: `KR7${c.code}00${c.code.slice(-1)}`,
        name: c.name,
        exchange: 'KOSPI' as const,
        kind: 'stock' as const,
        group: 'ST',
        sector: c.sector,
        tradingHalted: false,
        liquidation: false,
      })),
    },
  ]);
  for (const c of codes) {
    const bars = buildDailyBars(c.code, TEST_DAY_COMPACT, c.close, 75);
    h.store.saveMorningScanSymbol(c.code, bars.at(-1)!.date, `cal-570-a2-${c.code}`, 'passed', bars);
  }
}

test('item570-A2 [2-E]: service.ts buildReclampOptions·executeEntrySignal → planner → paper.ts 경로가 D+2 settlementCash로 일관 통과(20주 접수)하고 음수 settlementCash는 D+0 폴백 없이 0원 처리된다', async (t) => {
  const h = createItem570Harness(t);
  configureMeasuredAccount(h, String(MEASURED.settlementCash));
  seedMasters(h, [{ code: '005380', name: '현대차', sector: '운수장비', close: 271_500 }]);
  const { autopilot } = createAutopilotFor(h);
  try {
    await autopilot.arm({});
    const sock = h.sockets.at(-1)!;
    sock.emit('open');
    sock.acknowledgeAll(autopilot.snapshot().signalBook!.subscribedCodes, TEST_HTS_ID);
    await new Promise((r) => setImmediate(r));
    await autopilot.flushQueue();

    const internal = autopilot as unknown as {
      buildReclampOptions(
        account: string,
        day: string,
        book: PaperAutopilotSignalBook,
        policy: PaperAutopilotPolicy,
        connectionOverride?: ConnectionState,
      ): { availableCash: number | null; totalEquity: number | null };
    };
    const existingBookRow = h.store.autopilotSignalBook(h.account, TEST_DAY_ISO)!;
    const cfg = h.store.autopilotConfig();
    // 지점 3: buildReclampOptions 가용현금 = settlementCash(8,476,078) (D+0 6,632,775 아님)
    assert.equal(internal.buildReclampOptions(h.account, TEST_DAY_ISO, existingBookRow.book, cfg.policy).availableCash, MEASURED.settlementCash);
    const live = h.kis.connection();
    const newerIso = new Date(h.now() + 1_000).toISOString();
    // 최신성 비교에서 override 스냅샷이 채택되도록 관측 시각을 live보다 뒤로 둔다
    const conn: ConnectionState = { ...live, status: { ...live.status, observedAt: newerIso, lastSuccessAt: newerIso } };
    const negativeConn: ConnectionState = { ...conn, balance: { ...conn.balance!, settlementCash: -150_000 } };
    assert.equal(internal.buildReclampOptions(h.account, TEST_DAY_ISO, existingBookRow.book, cfg.policy, negativeConn).availableCash, 0, '음수 0 클램프(D+0 폴백 금지)');
    const missingConn: ConnectionState = { ...conn, balance: { cash: conn.balance!.cash, totalEquity: conn.balance!.totalEquity, positions: conn.balance!.positions } };
    assert.equal(internal.buildReclampOptions(h.account, TEST_DAY_ISO, existingBookRow.book, cfg.policy, missingConn).availableCash, MEASURED.cash, '누락 시에만 D+0 보수 폴백');

    h.store.saveAutopilotSignalBook(
      h.account,
      TEST_DAY_ISO,
      existingBookRow.inputsHash,
      {
        ...existingBookRow.book,
        subscribedCodes: ['005380'],
        candidates: [
          makeCandidate({
            code: '005380',
            sector: '운수장비',
            lastClose: 271_500,
            entryTriggerPrice: 270_000,
            stopPrice: 262_000,
            takeProfitPrice: 293_000,
            allocatedBudget: 5_500_000,
            originalAllocatedBudget: 5_500_000,
            exposureRoom: 6_000_000,
          }),
        ],
      },
      new Date(h.now()).toISOString(),
    );

    let vol = 2_000_000;
    h.mockState.onBeforeEndpoint = () => {
      vol += 50;
      sock.frame(buildWsPriceFrame('005380', 271_500, vol, kstHmsFromMs(h.now()), TEST_DAY_COMPACT));
    };
    vol += 50;
    sock.frame(buildWsPriceFrame('005380', 271_500, vol, kstHmsFromMs(h.now()), TEST_DAY_COMPACT));
    await autopilot.flushQueue();

    const blocked = h.store.autopilotEvents(h.account).filter((e) => e.kind === 'order_blocked');
    assert.equal(h.submittedOrders.length, 1, `D+2 매도대금 포함 신규 매수 정상 접수 (차단 이벤트: ${blocked.map((e) => `${e.title}:${e.detail}`).join(' | ')})`);
    assert.equal(h.submittedOrders[0]!.body.PDNO, '005380');
    // 지점 2·4·5: planner(D+2 tradableCash) 20주 → paper 예비현금 검사 통과(D+0이면 18주로 축소됐을 수량)
    assert.equal(h.submittedOrders[0]!.body.ORD_QTY, '20');
  } finally {
    h.mockState.onBeforeEndpoint = undefined;
    autopilot.close();
    h.cleanup();
  }
});

test('item570-A2 [2-F]: arm 시 buildAutopilotSignalBook(지점 1)이 단일 헬퍼로 D+2 settlementCash 배분 · 누락 시 D+0 보수 폴백 · 음수 시 0원 신규 배정', async (t) => {
  const armAndRead = async (settlementRaw: string | undefined) => {
    const h = createItem570Harness(t);
    configureMeasuredAccount(h, settlementRaw);
    seedMasters(h, [{ code: '005380', name: '현대차', sector: '운수장비', close: 271_500 }]);
    const { autopilot } = createAutopilotFor(h);
    try {
      await autopilot.arm({});
      await autopilot.flushQueue();
      const cand = h.store.autopilotSignalBook(h.account, TEST_DAY_ISO)!.book.candidates.find((c) => c.code === '005380')!;
      return cand;
    } finally {
      autopilot.close();
      h.cleanup();
    }
  };
  // 풀 = 가용현금 - ceil(9,923,078 × 15%) = 가용현금 - 1,488,462원, 1회 주문 상한 6,000,000원
  const settlement = await armAndRead(String(MEASURED.settlementCash));
  assert.ok(settlement.votes.totalScore >= 1 && !settlement.vetoed, '배분 대상 후보 전제');
  assert.equal(settlement.allocatedBudget, Math.min(6_000_000, MEASURED.settlementCash - SCENARIO_MIN_RESERVE));
  assert.equal(settlement.originalAllocatedBudget, settlement.allocatedBudget);
  const dnca = await armAndRead(undefined);
  assert.equal(dnca.allocatedBudget, MEASURED.cash - SCENARIO_MIN_RESERVE, '누락 시 D+0(6,632,775원) 보수 폴백 = 5,144,313원');
  const negative = await armAndRead('-150000');
  assert.equal(negative.allocatedBudget, 0, '음수 settlementCash는 0 클램프 → 신규 배정 0원(D+0 폴백 금지)');
});

// ============================================================================
// 3. 체결 정산 재배분 (207940 / 006800 / 005380 실전 재현)
// ============================================================================

test('item570-A2 [3-A]: 1순위 207940 체결 확정 후 풀 재점유 차단 · 2순위 006800 2,500,000원 잠금 유지(C2) · 3순위 005380(초기 0원 절사) 증액·상한 승격', () => {
  const book = makeBook(scenarioCandidates());
  const minOneShare005380 = computeMinOneShareRequiredBudget({
    buyOrderMode: SCENARIO_POLICY.buyOrderMode,
    kind: 'stock',
    entryTriggerPrice: 270_000,
    stopPrice: 262_000,
    lastClose: 271_500,
  });
  assert.ok(minOneShare005380 > 144_313, '초기 D+0 풀 잔여(144,313원)는 005380 1주 미만이었다');

  const result = reallocateSignalBookAfterSettlement(book, reallocOptions());
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.changed, true);
  // 207940: 보유 + 당일 entry claim 소비 → allocatedBudget 0, originalAllocatedBudget 0 (이후 재클램프 재점유 차단)
  assert.equal(budgetOf(result.book, '207940'), 0);
  assert.equal(originalOf(result.book, '207940'), 0);
  // 006800: 미진입 유효 상위 후보 예산 잠금 유지
  assert.equal(budgetOf(result.book, '006800'), 2_500_000);
  assert.equal(originalOf(result.book, '006800'), 2_500_000);
  // 005380: 남는 풀 = (8,476,078 - 1,488,462) - 미체결 0 - 잠금 2,500,000 = 4,487,616원 → maxOrderAmount 2,500,000원
  assert.equal(result.deduction, 0, 'settlementCash(D+2) 최신 반영 시 당일 체결액 재차감 없음(이중 차감 0)');
  assert.equal(result.pool, MEASURED.settlementCash - SCENARIO_MIN_RESERVE - 2_500_000);
  assert.equal(result.pool, 4_487_616);
  assert.equal(budgetOf(result.book, '005380'), 2_500_000);
  assert.equal(originalOf(result.book, '005380'), 2_500_000, '명시적 체결 정산 모드에서만 기준선 승격');
  assert.deepEqual(result.excludedCodes, ['207940']);
  assert.deepEqual(result.lockedCodes, ['006800']);
  assert.deepEqual(result.promotedCodes, ['005380']);
  // 입력 book 불변(순수 함수)
  assert.equal(budgetOf(book, '005380'), 0);
  assert.equal(budgetOf(book, '207940'), 2_500_000);
});

test('item570-A2 [3-B]: settlementCash 사용 시 체결금 이중 차감 없음 · D+0 폴백/stale 잔고 시 당일 체결금 보수 차감(이중 지출 0건)', () => {
  const book = makeBook(scenarioCandidates());
  // D+0 폴백: dnca_tot_amt에는 당일 매수 체결액이 아직 빠지지 않았으므로 1,456,000원 보수 차감
  const fallback = reallocateSignalBookAfterSettlement(
    book,
    reallocOptions({ tradableCash: MEASURED.cash, cashSource: 'dnca_fallback' }),
  );
  assert.equal(fallback.ok, true, fallback.reason);
  assert.equal(fallback.deduction, MEASURED.filled207940);
  assert.equal(fallback.pool, MEASURED.cash - SCENARIO_MIN_RESERVE - MEASURED.filled207940 - 2_500_000);
  assert.equal(budgetOf(fallback.book, '005380'), 1_188_313);
  // 이중 지출 0건: 당일 체결 + 잠금 + 신규 배정 합계가 (D+0 - 최소예비현금)을 초과하지 않는다
  assert.ok(
    MEASURED.filled207940 + budgetOf(fallback.book, '006800') + budgetOf(fallback.book, '005380') <=
      MEASURED.cash - SCENARIO_MIN_RESERVE,
  );

  // D+2 값이 체결 미반영(stale) 구간이면 settlementCash여도 당일 체결액을 보수 차감
  const stale = reallocateSignalBookAfterSettlement(
    book,
    reallocOptions({ tradableCash: MEASURED.nextDayCash, settlementStale: true }),
  );
  assert.equal(stale.ok, true, stale.reason);
  assert.equal(stale.deduction, MEASURED.filled207940);
  assert.equal(stale.pool, MEASURED.nextDayCash - SCENARIO_MIN_RESERVE - MEASURED.filled207940 - 2_500_000);

  // 최신 settlementCash 대비 체결액 이중 차감이 없으므로 풀은 stale 보수 차감보다 크거나 같다
  const fresh = reallocateSignalBookAfterSettlement(book, reallocOptions());
  assert.equal(fresh.deduction, 0);
  assert.ok(fresh.pool >= fallback.pool);

  // D+0 폴백인데 당일 체결액을 확정할 수 없으면 Fail-Closed(재배분 미실행)
  const unknownFill = reallocateSignalBookAfterSettlement(
    book,
    reallocOptions({ tradableCash: MEASURED.cash, cashSource: 'dnca_fallback', todayFilledBuyAmount: null }),
  );
  assert.equal(unknownFill.ok, false);
  assert.equal(unknownFill.book, book);
});

test('item570-A2 [3-C]: 지정가·시장가 미체결 매수 상한가 예약액(pendingBuyReserved) 차감 및 미확정 외부 시장가 매수 Fail-Closed(0원)', () => {
  const book = makeBook(scenarioCandidates());
  // 지정가 미체결 20주 × 100,000원 = 2,000,000원
  const limitReserve = computeOpenBuyReserve([{ brokerId: '00057009', side: 'buy', price: 100_000, remaining: 20, cancelled: false }]);
  assert.equal(limitReserve, 2_000_000);
  const withLimit = reallocateSignalBookAfterSettlement(
    book,
    reallocOptions({ pendingBuyReserved: limitReserve, pendingBuyCodes: new Set(['000660']) }),
  );
  assert.equal(withLimit.ok, true);
  assert.equal(withLimit.deduction, 2_000_000, 'settlementCash 모드: 미체결 예약액만 차감');
  assert.equal(budgetOf(withLimit.book, '005380'), 4_487_616 - 2_000_000);

  // 시장가(ORD_DVSN=01, price 0) 미체결 4주 → claim 상한가 예약액(352,500 × 4)으로 100% 차감
  const marketReserve = computeOpenBuyReserve(
    [{ brokerId: '00057010', side: 'buy', price: 0, remaining: 4, cancelled: false }],
    new Map([['57010', 352_500 * 4]]),
  );
  assert.equal(marketReserve, 1_410_000);
  const withMarket = reallocateSignalBookAfterSettlement(book, reallocOptions({ pendingBuyReserved: marketReserve }));
  assert.equal(budgetOf(withMarket.book, '005380'), 2_500_000);
  assert.equal(withMarket.pool, 4_487_616 - 1_410_000);

  // 예약액 미확정 외부 시장가 매수 → computeOpenBuyReserve null → 재배분 중단(입력 book 그대로 · 005380 0원)
  const unknownMarket = computeOpenBuyReserve([{ brokerId: '99999999', side: 'buy', price: 0, remaining: 3, cancelled: false }]);
  assert.equal(unknownMarket, null);
  const failClosed = reallocateSignalBookAfterSettlement(book, reallocOptions({ pendingBuyReserved: unknownMarket }));
  assert.equal(failClosed.ok, false);
  assert.equal(failClosed.changed, false);
  assert.equal(failClosed.book, book);
  assert.equal(budgetOf(failClosed.book, '005380'), 0);

  // 잔고 미확정·구 스냅샷도 Fail-Closed
  assert.equal(reallocateSignalBookAfterSettlement(book, reallocOptions({ balanceConfirmed: false })).ok, false);
  const legacy = { ...book, etfBaskets: undefined, unvaluedHeldEtf: undefined };
  assert.equal(reallocateSignalBookAfterSettlement(legacy, reallocOptions()).ok, false);
});

test('item570-A2 [3-D]: 당일 entry claim 소비(잔량 취소·무체결) 종목·거부·저점수 후보는 신규 배정 제외 · 슬롯/섹터 한도 내 배분', () => {
  const candidates = scenarioCandidates();
  candidates.push(
    makeCandidate({ code: '000270', sector: '운수장비', votes: { trend: 0, squeeze: 0, meanReversion: 0, breakout: 0, studio: 0, totalScore: 0 } }),
    makeCandidate({ code: '012330', sector: '운수장비', vetoed: true, vetoReasons: ['risk-disclosure'] }),
  );
  const book = makeBook(candidates);
  // 006800은 당일 entry claim이 소비(무체결 잔량 취소)되어 미보유여도 제외 → 잠금 해제분이 풀로 환원
  const result = reallocateSignalBookAfterSettlement(
    book,
    reallocOptions({ entryClaimedCodes: new Set(['207940', '006800']) }),
  );
  assert.equal(result.ok, true);
  assert.equal(budgetOf(result.book, '006800'), 0);
  assert.equal(originalOf(result.book, '006800'), 0);
  assert.deepEqual(result.excludedCodes, ['207940', '006800']);
  assert.equal(result.pool, MEASURED.settlementCash - SCENARIO_MIN_RESERVE);
  assert.equal(budgetOf(result.book, '005380'), 2_500_000);
  assert.equal(budgetOf(result.book, '000270'), 0, 'totalScore < 1 제외');
  assert.equal(budgetOf(result.book, '012330'), 0, '거부 후보 제외');

  // 슬롯 한도: maxPositions 2(보유 1 + 미체결 비보유 1) → 신규 슬롯 0 → 승격 0원
  const noSlot = reallocateSignalBookAfterSettlement(
    book,
    reallocOptions({ policy: { ...SCENARIO_POLICY, maxPositions: 2 }, pendingBuyCodes: new Set(['000660']), entryClaimedCodes: new Set(['207940', '006800']) }),
  );
  assert.equal(budgetOf(noSlot.book, '005380'), 0);

  // 섹터 한도: 보유 000270(운수장비) 노출 2,800,000원 → 섹터 여유 200,000원 < 1주 → 동일 섹터 005380 승격 불가
  const sectorBook = makeBook(scenarioCandidates());
  const sectorCapped = reallocateSignalBookAfterSettlement(
    sectorBook,
    reallocOptions({
      holdings: [
        { code: '207940', value: MEASURED.value207940, kind: 'stock', slotExempt: true },
        { code: '000270', value: 2_800_000, kind: 'stock', slotExempt: true },
      ],
      heldCodes: new Set(['207940', '000270']),
      resolveSector: (code) => (code === '000270' ? '운수장비' : SECTORS[code]),
    }),
  );
  assert.equal(budgetOf(sectorCapped.book, '005380'), 0, '운수장비 섹터 여유 200,000원 < 1주 최소 예산');
});

test('item570-A2 [3-E]: 재배분 상한 승격 후 일반 reclampSignalBook(downwardOnly·capByOriginalBudget)이 위험 한도 상향 복원·207940 재점유를 허용하지 않는다', () => {
  const promoted = reallocateSignalBookAfterSettlement(makeBook(scenarioCandidates()), reallocOptions()).book;
  const holdings = [{ code: '207940', value: MEASURED.value207940, kind: 'stock' as const, slotExempt: true }];
  // 1) 위험 한도 하향(1회 주문 1,000,000원) → 하향 클램프
  const lowered = reclampSignalBook(promoted, {
    policy: SCENARIO_POLICY,
    risk: { maxOrder: 1_000_000, maxPosition: 10_000_000 },
    holdings,
    totalEquity: MEASURED.totalEquity,
    availableCash: MEASURED.settlementCash,
    balanceConfirmed: true,
    resolveSector: (code) => SECTORS[code],
  });
  assert.equal(budgetOf(lowered, '005380'), 1_000_000);
  assert.equal(budgetOf(lowered, '006800'), 1_000_000);
  assert.equal(budgetOf(lowered, '207940'), 0);

  // 2) 위험 한도·현금 대폭 상향 → 승격 기준선(2,500,000원)을 넘지 못하고 207940(기준선 0원)은 재점유 불가
  const raised = reclampSignalBook(lowered, {
    policy: { ...SCENARIO_POLICY, maxOrderAmount: 50_000_000, maxPositionAmount: 50_000_000 },
    risk: { maxOrder: 100_000_000, maxPosition: 100_000_000 },
    holdings,
    totalEquity: 1_000_000_000,
    availableCash: 1_000_000_000,
    balanceConfirmed: true,
    resolveSector: (code) => SECTORS[code],
  });
  assert.equal(budgetOf(raised, '005380'), 2_500_000, '승격 기준선 초과 상향 복원 금지');
  assert.equal(budgetOf(raised, '006800'), 2_500_000);
  assert.equal(budgetOf(raised, '207940'), 0, '체결 정산 제외 종목 재점유 금지');

  // 3) 잔고 미확정 downwardOnly 재클램프 → 현재 배정 이하만 허용
  const downward = reclampSignalBook(lowered, {
    policy: { ...SCENARIO_POLICY, maxOrderAmount: 50_000_000, maxPositionAmount: 50_000_000 },
    risk: { maxOrder: 100_000_000, maxPosition: 100_000_000 },
    holdings,
    totalEquity: 1_000_000_000,
    availableCash: 1_000_000_000,
    balanceConfirmed: false,
    resolveSector: (code) => SECTORS[code],
  });
  assert.equal(budgetOf(downward, '005380'), 1_000_000);
  assert.equal(budgetOf(downward, '207940'), 0);
});

test('item570-A2 [3-F]: service 체결 정산 재배분 — 부분 체결 중 미실행 · ABA 위험 세대 경합 커밋 거부 · 종료 확정 시 1회 멱등 커밋 · WS 재구독 1회 · 당일 재진입 이중 차단 · 단일 직렬 큐 중복 적재 방지', async (t) => {
  const h = createItem570Harness(t);
  configureMeasuredAccount(h, String(MEASURED.settlementCash));
  {
    const cfg = h.store.autopilotConfig();
    h.store.updateAutopilotPolicy(cfg.revision, { maxOrderAmount: 2_500_000, maxPositionAmount: 3_000_000 });
  }
  seedMasters(h, [
    { code: '207940', name: '삼성바이오로직스', sector: '제약', close: 1_450_000 },
    { code: '006800', name: '미래에셋증권', sector: '증권', close: 25_000 },
    { code: '005380', name: '현대차', sector: '운수장비', close: 271_500 },
  ]);
  const { autopilot } = createAutopilotFor(h);
  try {
    await autopilot.arm({});
    const sock = h.sockets.at(-1)!;
    sock.emit('open');
    sock.acknowledgeAll(autopilot.snapshot().signalBook!.subscribedCodes, TEST_HTS_ID);
    await new Promise((r) => setImmediate(r));
    await autopilot.flushQueue();

    // 207940 1주 체결(1,456,000원) 후 실측 잔고: D+0 6,632,775 · D+2 8,476,078 · 총평가 9,923,078
    h.mockState.positions = [
      { pdno: '207940', prdt_name: '삼성바이오로직스', hldg_qty: '1', ord_psbl_qty: '1', pchs_avg_pric: '1456000', prpr: '1447000' },
    ];
    await h.kis.balance(true);
    assert.equal(h.kis.connection().balance!.settlementCash, MEASURED.settlementCash);

    // 18종목 구독 상한: 207940(보유)·006800(배정)·저점수 대기 16종목 → 005380(0원)은 구독 밖
    const fillers = Array.from({ length: 16 }, (_, i) =>
      makeCandidate({
        code: String(100_001 + i),
        sector: '기타',
        votes: { trend: 0, squeeze: 0, meanReversion: 0, breakout: 0, studio: 0, totalScore: 0 },
      }),
    );
    const [c207940, c006800, c005380] = scenarioCandidates();
    const initialCandidates = [c207940, ...fillers, c006800, c005380];
    const initialSubscribed = ['207940', '006800', ...fillers.map((f) => f.code)];
    const existingBookRow = h.store.autopilotSignalBook(h.account, TEST_DAY_ISO)!;
    h.store.saveAutopilotSignalBook(
      h.account,
      TEST_DAY_ISO,
      existingBookRow.inputsHash,
      {
        ...makeBook(initialCandidates, initialSubscribed),
        day: TEST_DAY_ISO,
        inputsHash: existingBookRow.inputsHash,
        generatedAt: existingBookRow.book.generatedAt,
      },
      new Date(h.now()).toISOString(),
    );

    // 207940 자율 entry claim(영속) + 로컬 원장 주문
    const entryKey = (code: string) =>
      computeAutopilotSignalKey({ account: h.account, day: TEST_DAY_ISO, code, intent: 'entry', signalBucket: 'entry:20261209' });
    h.store.reserveAutopilotClaim({
      signalKey: entryKey('207940'),
      requestId: 'req-a2-207940',
      account: h.account,
      day: TEST_DAY_ISO,
      code: '207940',
      side: 'buy',
      intent: 'entry',
      reservedAmount: 2_912_000,
      createdAt: new Date(h.now()).toISOString(),
    });
    let localOrders: PaperOrder[] = [
      {
        requestId: 'req-a2-207940',
        code: '207940',
        side: 'buy',
        qty: 2,
        price: 1_456_000,
        createdAt: new Date(h.now()).toISOString(),
        tradeDate: TEST_DAY_COMPACT,
        status: 'partial',
        brokerId: '00057001',
        organization: '01234',
        filled: 1,
        remaining: 1,
        message: '부분 체결',
      },
    ];
    h.store.paperOrders = () => localOrders.map((o) => ({ ...o }));

    const internal = autopilot as unknown as {
      runSettlementReallocation(
        account: string,
        day: string,
        connectionHint?: ConnectionState,
        brokerOrders?: readonly BrokerOrder[],
      ): SettlementReallocationRun;
      scheduleSettlementReallocation(day: string, connection: ConnectionState, brokerOrders?: readonly BrokerOrder[]): void;
      resubscribeWsIfSubscribedSetChanged(day: string, codes: readonly string[]): void;
    };
    const readBook = () => h.store.autopilotSignalBook(h.account, TEST_DAY_ISO)!.book;

    // (1) 부분 체결 진행 중 → 재배분 미실행
    const before = readBook();
    const partialRun = internal.runSettlementReallocation(h.account, TEST_DAY_ISO, undefined, []);
    assert.equal(partialRun.status, 'skipped_in_progress');
    assert.deepEqual(readBook(), before);

    // (2) 잔량 취소로 종료 확정되었으나 위험 한도가 관측만 되고 SignalBook 미반영(ABA 경합) → 커밋 거부
    localOrders = [{ ...localOrders[0], status: 'cancelled', remaining: 0, confirmedCancelQty: 1, message: '잔량 취소' }];
    h.store.update((s) => {
      s.risk = { ...s.risk, maxOrder: 9_000_000 };
    });
    const abaRun = internal.runSettlementReallocation(h.account, TEST_DAY_ISO, undefined, []);
    assert.equal(abaRun.status, 'rejected_risk_generation');
    assert.deepEqual(readBook(), before, 'ABA 거부 시 SignalBook 무변경');

    // 위험 한도 반영(일반 재클램프) 후 재시도 가능(거부 시 멱등 키 미소모)
    autopilot.onRiskUpdated();
    const afterRiskBook = readBook();
    assert.equal(budgetOf(afterRiskBook, '005380'), 0, '일반 재클램프는 originalAllocatedBudget 0원 후보를 상향하지 않는다');

    let resubscribeCalls = 0;
    const originalResubscribe = internal.resubscribeWsIfSubscribedSetChanged.bind(autopilot);
    internal.resubscribeWsIfSubscribedSetChanged = (day, codes) => {
      resubscribeCalls += 1;
      originalResubscribe(day, codes);
    };

    // (3) 종료 확정 → 1회 커밋
    const committed = internal.runSettlementReallocation(h.account, TEST_DAY_ISO, undefined, []);
    assert.equal(committed.status, 'committed', committed.reason);
    assert.deepEqual(committed.triggerRequestIds, ['req-a2-207940']);
    const saved = readBook();
    assert.equal(budgetOf(saved, '207940'), 0, '207940 풀 재점유 차단');
    assert.equal(originalOf(saved, '207940'), 0);
    assert.equal(budgetOf(saved, '006800'), 2_500_000, '006800 잠금 유지');
    assert.equal(budgetOf(saved, '005380'), 2_500_000, '005380 미사용 잔여 예산 배정');
    assert.equal(originalOf(saved, '005380'), 2_500_000);
    assert.equal(committed.result!.deduction, 0, 'D+2 최신 잔고: 체결액 재차감 없음');
    assert.equal(saved.subscribedCodes.length, 18);
    assert.ok(saved.subscribedCodes.includes('005380'), '재배분 후보 WS 구독 편입');
    assert.equal(committed.wsResubscribeRequested, true);
    assert.equal(resubscribeCalls, 1, '구독 집합 변경 시 WS 재구독 1회');
    assert.ok(
      h.store.autopilotEvents(h.account).some((e) => e.kind === 'signal_book' && e.title === '체결 정산 잔여 예산 재배분'),
    );
    // 당일 재진입 이중 차단: 영속 claim + 보유 배정 제외
    assert.equal(h.store.hasAutopilotClaim(entryKey('207940')), true);

    // (4) 동일 체결 ID 중복 호출 → 무변화
    const again = internal.runSettlementReallocation(h.account, TEST_DAY_ISO, undefined, []);
    assert.equal(again.status, 'skipped_no_trigger');
    assert.deepEqual(readBook(), saved);
    assert.equal(resubscribeCalls, 1);

    // (5) 단일 직렬 큐: 새 종료 주문에 대해 연속 적재 요청 2회 → 큐 적재·실행 1회
    h.store.reserveAutopilotClaim({
      signalKey: entryKey('100001'),
      requestId: 'req-a2-100001',
      account: h.account,
      day: TEST_DAY_ISO,
      code: '100001',
      side: 'buy',
      intent: 'entry',
      reservedAmount: 100_000,
      createdAt: new Date(h.now()).toISOString(),
    });
    localOrders = [
      ...localOrders,
      {
        requestId: 'req-a2-100001',
        code: '100001',
        side: 'buy',
        qty: 2,
        price: 50_000,
        createdAt: new Date(h.now()).toISOString(),
        tradeDate: TEST_DAY_COMPACT,
        status: 'cancelled',
        brokerId: '00057002',
        organization: '01234',
        filled: 0,
        remaining: 0,
        confirmedCancelQty: 2,
        message: '무체결 취소',
      },
    ];
    const runs: SettlementReallocationRun[] = [];
    const originalRun = internal.runSettlementReallocation.bind(autopilot);
    internal.runSettlementReallocation = (account, day, hint, orders) => {
      const run = originalRun(account, day, hint, orders);
      runs.push(run);
      return run;
    };
    const conn = h.kis.connection();
    // 체결 대조(syncPositionsFromConnection) 완료 지점이 자동 적재하고, 같은 틱의 추가 적재 요청은 무시된다
    (autopilot as unknown as {
      syncPositionsFromConnection(c: ConnectionState, day: string, options?: { brokerOrders?: readonly BrokerOrder[] }): unknown;
    }).syncPositionsFromConnection(conn, TEST_DAY_ISO, { brokerOrders: [] });
    internal.scheduleSettlementReallocation(TEST_DAY_ISO, conn, []);
    await autopilot.flushQueue();
    assert.equal(runs.length, 1, '중복 적재 방지(단일 직렬 큐 1회 실행)');
    assert.deepEqual(runs[0]!.triggerRequestIds, ['req-a2-100001']);
    internal.scheduleSettlementReallocation(TEST_DAY_ISO, conn, []);
    await autopilot.flushQueue();
    assert.equal(runs.length, 1, '처리 완료 체결 ID는 재적재되지 않음(멱등)');
    assert.equal(budgetOf(readBook(), '005380'), 2_500_000);
  } finally {
    autopilot.close();
    h.cleanup();
  }
});

// ============================================================================
// 4. R2 반전 교차 감사 회귀 검증 (Major-1 · Major-2 · Minor-1 · Minor-2 · Nit-1)
// ============================================================================

test('item570-A2 [R2-Major-1a]: 이월·기존 보유 종목(qty=20) 추가 매수(filled=15) 시 잔고 미반영(qty=20) stale 정확 감지·과다 배정 차단 후 최신 잔고(qty=35) 확정 시 1회 정확 재배분', async (t) => {
  const h = createItem570Harness(t);
  // 아침 무장 전 이월 보유: 006800 20주(단가 50,000원 = 1,000,000원), D+2 가수도정산금 6,500,000원, 총평가 7,500,000원
  h.mockState.cash = 6_500_000;
  h.mockState.totalEquity = 7_500_000;
  h.mockState.settlementRaw = '6500000';
  h.mockState.positions = [
    { pdno: '006800', prdt_name: '미래에셋증권', hldg_qty: '20', ord_psbl_qty: '20', pchs_avg_pric: '50000', prpr: '50000' },
  ];
  {
    h.store.update((s) => {
      s.risk = { ...s.risk, maxOrder: 10_000_000, maxPosition: 10_000_000, dailyLoss: 300_000, halted: false };
    });
    const cfg = h.store.autopilotConfig();
    h.store.updateAutopilotPolicy(cfg.revision, { maxOrderAmount: 2_500_000, maxPositionAmount: 3_000_000 });
  }
  seedMasters(h, [
    { code: '006800', name: '미래에셋증권', sector: '증권', close: 50_000 },
    { code: '207940', name: '삼성바이오로직스', sector: '제약', close: 1_450_000 },
    { code: '005380', name: '현대차', sector: '운수장비', close: 271_500 },
  ]);
  const { autopilot } = createAutopilotFor(h);
  try {
    await autopilot.arm({});
    const existingRow = h.store.autopilotSignalBook(h.account, TEST_DAY_ISO)!;
    const initialCandidates: PaperAutopilotCandidate[] = [
      makeCandidate({
        code: '006800',
        sector: '증권',
        heldQty: 20,
        lastClose: 50_000,
        entryTriggerPrice: 49_500,
        stopPrice: 48_000,
        takeProfitPrice: 54_000,
        allocatedBudget: 1_500_000,
        originalAllocatedBudget: 1_500_000,
        exposureRoom: 2_000_000,
      }),
      makeCandidate({
        code: '207940',
        sector: '제약',
        lastClose: 1_450_000,
        entryTriggerPrice: 1_440_000,
        stopPrice: 1_390_000,
        takeProfitPrice: 1_560_000,
        allocatedBudget: 2_500_000,
        originalAllocatedBudget: 2_500_000,
        exposureRoom: 3_000_000,
      }),
      makeCandidate({
        code: '005380',
        sector: '운수장비',
        lastClose: 271_500,
        entryTriggerPrice: 270_000,
        stopPrice: 262_000,
        takeProfitPrice: 293_000,
        allocatedBudget: 0,
        originalAllocatedBudget: 0,
        exposureRoom: 3_000_000,
      }),
    ];
    h.store.saveAutopilotSignalBook(
      h.account,
      TEST_DAY_ISO,
      existingRow.inputsHash,
      {
        ...makeBook(initialCandidates),
        day: TEST_DAY_ISO,
        inputsHash: existingRow.inputsHash,
        generatedAt: existingRow.book.generatedAt,
      },
      new Date(h.now()).toISOString(),
    );

    // 006800 자율 추가 진입 15주(750,000원) 전량 체결 · 그러나 잔고는 아직 체결 전(qty=20, settlementCash=6,500,000원 미차감)
    const entryKey006800 = computeAutopilotSignalKey({
      account: h.account,
      day: TEST_DAY_ISO,
      code: '006800',
      intent: 'entry',
      signalBucket: 'entry:20261209',
    });
    h.store.reserveAutopilotClaim({
      signalKey: entryKey006800,
      requestId: 'req-r2-m1a-006800',
      account: h.account,
      day: TEST_DAY_ISO,
      code: '006800',
      side: 'buy',
      intent: 'entry',
      reservedAmount: 750_000,
      createdAt: new Date(h.now()).toISOString(),
    });
    const localOrders: PaperOrder[] = [
      {
        requestId: 'req-r2-m1a-006800',
        code: '006800',
        side: 'buy',
        qty: 15,
        price: 50_000,
        fillAmount: 750_000,
        createdAt: new Date(h.now()).toISOString(),
        tradeDate: TEST_DAY_COMPACT,
        status: 'filled',
        brokerId: '00057101',
        organization: '01234',
        filled: 15,
        remaining: 0,
        message: '전량 체결',
      },
    ];
    h.store.paperOrders = () => localOrders.map((o) => ({ ...o }));

    const internal = autopilot as unknown as {
      runSettlementReallocation(
        account: string,
        day: string,
        connectionHint?: ConnectionState,
        brokerOrders?: readonly BrokerOrder[],
      ): SettlementReallocationRun;
    };
    const readBook = () => h.store.autopilotSignalBook(h.account, TEST_DAY_ISO)!.book;

    // (1) balanceQty(20) >= filled(15)이지만 openingQty(20) + todayBuy(15) = 35 > 20 이므로 stale 판정·보류
    const staleRun = internal.runSettlementReallocation(h.account, TEST_DAY_ISO, undefined, []);
    assert.equal(staleRun.status, 'skipped_stale_balance');
    assert.equal(budgetOf(readBook(), '005380'), 0, '잔고 미반영 구간 차순위 과다 배정 차단');

    // (2) 최신 잔고 확정: qty = 35주(1,750,000원), settlementCash = 5,750,000원(750,000원 차감 반영), 총평가 7,500,000원
    h.mockState.settlementRaw = '5750000';
    h.mockState.positions = [
      { pdno: '006800', prdt_name: '미래에셋증권', hldg_qty: '35', ord_psbl_qty: '35', pchs_avg_pric: '50000', prpr: '50000' },
    ];
    await h.kis.balance(true);

    const freshRun = internal.runSettlementReallocation(h.account, TEST_DAY_ISO, undefined, []);
    assert.equal(freshRun.status, 'committed', freshRun.reason);
    assert.equal(freshRun.result!.deduction, 0, '최신 D+2 잔고 반영 후 이중 차감 없음');
    // 잔여 풀 = 5,750,000 - ceil(7,500,000 * 0.15 = 1,125,000) - 잠금(207940 2,500,000) = 2,125,000원
    assert.equal(freshRun.result!.pool, 2_125_000);
    assert.equal(budgetOf(readBook(), '005380'), 2_125_000, '실제 차감 반영된 잔여 풀만 정확 배분');
    assert.equal(originalOf(readBook(), '005380'), 2_125_000);
    assert.equal(internal.runSettlementReallocation(h.account, TEST_DAY_ISO, undefined, []).status, 'skipped_no_trigger');
  } finally {
    autopilot.close();
    h.cleanup();
  }
});

test('item570-A2 [R2-Major-1b]: 선행 stale 체결 R1 직후 무체결 취소 R2 실행 시 보수 차감 역전·과다 배정 없음 + 최신 잔고 확정 시 1회 정확 재배분', async (t) => {
  const h = createItem570Harness(t);
  // 체결 전 초기 잔고(stale): settlementCash = 6,500,000원, 총평가 = 6,500,000원, 보유 0주
  h.mockState.cash = 6_500_000;
  h.mockState.totalEquity = 6_500_000;
  h.mockState.settlementRaw = '6500000';
  h.mockState.positions = [];
  {
    h.store.update((s) => {
      s.risk = { ...s.risk, maxOrder: 10_000_000, maxPosition: 10_000_000, dailyLoss: 300_000, halted: false };
    });
    const cfg = h.store.autopilotConfig();
    h.store.updateAutopilotPolicy(cfg.revision, { maxOrderAmount: 2_500_000, maxPositionAmount: 3_000_000 });
  }
  seedMasters(h, [
    { code: '207940', name: '삼성바이오로직스', sector: '제약', close: 1_450_000 },
    { code: '006800', name: '미래에셋증권', sector: '증권', close: 25_000 },
    { code: '005380', name: '현대차', sector: '운수장비', close: 271_500 },
  ]);
  const { autopilot } = createAutopilotFor(h);
  try {
    await autopilot.arm({});
    const existingRow = h.store.autopilotSignalBook(h.account, TEST_DAY_ISO)!;
    h.store.saveAutopilotSignalBook(
      h.account,
      TEST_DAY_ISO,
      existingRow.inputsHash,
      {
        ...makeBook(scenarioCandidates()),
        day: TEST_DAY_ISO,
        inputsHash: existingRow.inputsHash,
        generatedAt: existingRow.book.generatedAt,
      },
      new Date(h.now()).toISOString(),
    );
    const entryKey = (code: string) =>
      computeAutopilotSignalKey({ account: h.account, day: TEST_DAY_ISO, code, intent: 'entry', signalBucket: 'entry:20261209' });

    // 주문 1(207940, 2주 = 2,912,000원 체결) · 잔고는 아직 qty=0, settlementCash=6,500,000원(stale)
    h.store.reserveAutopilotClaim({
      signalKey: entryKey('207940'),
      requestId: 'req-r2-m1b-1',
      account: h.account,
      day: TEST_DAY_ISO,
      code: '207940',
      side: 'buy',
      intent: 'entry',
      reservedAmount: 2_912_000,
      createdAt: new Date(h.now()).toISOString(),
    });
    let localOrders: PaperOrder[] = [
      {
        requestId: 'req-r2-m1b-1',
        code: '207940',
        side: 'buy',
        qty: 2,
        price: 1_456_000,
        fillAmount: 2_912_000,
        createdAt: new Date(h.now()).toISOString(),
        tradeDate: TEST_DAY_COMPACT,
        status: 'filled',
        brokerId: '00057102',
        organization: '01234',
        filled: 2,
        remaining: 0,
        message: '전량 체결',
      },
    ];
    h.store.paperOrders = () => localOrders.map((o) => ({ ...o }));

    const internal = autopilot as unknown as {
      runSettlementReallocation(
        account: string,
        day: string,
        connectionHint?: ConnectionState,
        brokerOrders?: readonly BrokerOrder[],
      ): SettlementReallocationRun;
    };
    const readBook = () => h.store.autopilotSignalBook(h.account, TEST_DAY_ISO)!.book;

    // R1: stale 감지 → 커밋·markDone 보류
    const r1 = internal.runSettlementReallocation(h.account, TEST_DAY_ISO, undefined, []);
    assert.equal(r1.status, 'skipped_stale_balance');
    assert.equal(budgetOf(readBook(), '005380'), 0);

    // R2: 같은 stale 잔고 구간에서 주문 2(006800, filled=0 무체결 취소) 종료 → 여전히 207940 체결 미반영이므로 보류 유지(역전·과다 배정 0건)
    h.store.reserveAutopilotClaim({
      signalKey: entryKey('006800'),
      requestId: 'req-r2-m1b-2',
      account: h.account,
      day: TEST_DAY_ISO,
      code: '006800',
      side: 'buy',
      intent: 'entry',
      reservedAmount: 2_500_000,
      createdAt: new Date(h.now()).toISOString(),
    });
    localOrders = [
      ...localOrders,
      {
        requestId: 'req-r2-m1b-2',
        code: '006800',
        side: 'buy',
        qty: 100,
        price: 25_000,
        createdAt: new Date(h.now()).toISOString(),
        tradeDate: TEST_DAY_COMPACT,
        status: 'cancelled',
        brokerId: '00057103',
        organization: '01234',
        filled: 0,
        remaining: 0,
        confirmedCancelQty: 100,
        message: '무체결 취소',
      },
    ];
    const r2 = internal.runSettlementReallocation(h.account, TEST_DAY_ISO, undefined, []);
    assert.equal(r2.status, 'skipped_stale_balance');
    assert.equal(budgetOf(readBook(), '005380'), 0, '무체결 취소 R2가 선행 미반영 체결액을 풀어 과다 배정하지 않음');

    // R3: 최신 잔고 확정(207940 2주 반영, settlementCash = 6,500,000 - 2,912,000 = 3,588,000원, 총평가 = 6,500,000원)
    h.mockState.settlementRaw = '3588000';
    h.mockState.positions = [
      { pdno: '207940', prdt_name: '삼성바이오로직스', hldg_qty: '2', ord_psbl_qty: '2', pchs_avg_pric: '1456000', prpr: '1456000' },
    ];
    await h.kis.balance(true);

    const r3 = internal.runSettlementReallocation(h.account, TEST_DAY_ISO, undefined, []);
    assert.equal(r3.status, 'committed', r3.reason);
    assert.deepEqual(r3.triggerRequestIds, ['req-r2-m1b-1', 'req-r2-m1b-2']);
    // 잔여 풀 = 3,588,000 - ceil(6,500,000 * 0.15 = 975,000) = 2,613,000원 → maxOrderAmount 2,500,000원(만약 2,912,000원이 미차감됐으면 5,525,000원 풀 오산)
    assert.equal(r3.result!.pool, 2_613_000);
    assert.equal(r3.result!.deduction, 0);
    assert.equal(budgetOf(readBook(), '005380'), 2_500_000);
    assert.equal(internal.runSettlementReallocation(h.account, TEST_DAY_ISO, undefined, []).status, 'skipped_no_trigger');
  } finally {
    autopilot.close();
    h.cleanup();
  }
});

test('item570-A2 [R2-Major-1c]: 당일 2차 매수 체결 시 선행 기정산 체결액 이중 차감 없음 + markDone 조기 영구 소모 없음 + 당일 매수 후 보호매도 청산 시 이중 차감 없음', async (t) => {
  const h = createItem570Harness(t);
  // 초기 현금 7,000,000원, 총평가 7,000,000원(예비현금 15% = 1,050,000원)
  h.mockState.cash = 7_000_000;
  h.mockState.totalEquity = 7_000_000;
  h.mockState.settlementRaw = '7000000';
  h.mockState.positions = [];
  {
    h.store.update((s) => {
      s.risk = { ...s.risk, maxOrder: 10_000_000, maxPosition: 10_000_000, dailyLoss: 300_000, halted: false };
    });
    const cfg = h.store.autopilotConfig();
    h.store.updateAutopilotPolicy(cfg.revision, { maxOrderAmount: 2_500_000, maxPositionAmount: 3_000_000 });
  }
  seedMasters(h, [
    { code: '207940', name: '삼성바이오로직스', sector: '제약', close: 2_000_000 },
    { code: '006800', name: '미래에셋증권', sector: '증권', close: 50_000 },
    { code: '005380', name: '현대차', sector: '운수장비', close: 271_500 },
    { code: '035420', name: 'NAVER', sector: '서비스업', close: 200_000 },
  ]);
  const { autopilot } = createAutopilotFor(h);
  try {
    await autopilot.arm({});
    const existingRow = h.store.autopilotSignalBook(h.account, TEST_DAY_ISO)!;
    const candidates: PaperAutopilotCandidate[] = [
      makeCandidate({
        code: '207940',
        sector: '제약',
        lastClose: 2_000_000,
        entryTriggerPrice: 1_990_000,
        stopPrice: 1_920_000,
        takeProfitPrice: 2_160_000,
        allocatedBudget: 2_500_000,
        originalAllocatedBudget: 2_500_000,
        exposureRoom: 3_000_000,
      }),
      makeCandidate({
        code: '006800',
        sector: '증권',
        lastClose: 50_000,
        entryTriggerPrice: 49_500,
        stopPrice: 48_000,
        takeProfitPrice: 54_000,
        allocatedBudget: 2_500_000,
        originalAllocatedBudget: 2_500_000,
        exposureRoom: 3_000_000,
      }),
      makeCandidate({
        code: '005380',
        sector: '운수장비',
        lastClose: 271_500,
        entryTriggerPrice: 270_000,
        stopPrice: 262_000,
        takeProfitPrice: 293_000,
        allocatedBudget: 0,
        originalAllocatedBudget: 0,
        exposureRoom: 3_000_000,
      }),
      makeCandidate({
        code: '035420',
        sector: '서비스업',
        lastClose: 200_000,
        entryTriggerPrice: 199_000,
        stopPrice: 192_000,
        takeProfitPrice: 216_000,
        allocatedBudget: 0,
        originalAllocatedBudget: 0,
        exposureRoom: 3_000_000,
      }),
    ];
    h.store.saveAutopilotSignalBook(
      h.account,
      TEST_DAY_ISO,
      existingRow.inputsHash,
      {
        ...makeBook(candidates),
        day: TEST_DAY_ISO,
        inputsHash: existingRow.inputsHash,
        generatedAt: existingRow.book.generatedAt,
      },
      new Date(h.now()).toISOString(),
    );

    const entryKey = (code: string) =>
      computeAutopilotSignalKey({ account: h.account, day: TEST_DAY_ISO, code, intent: 'entry', signalBucket: 'entry:20261209' });
    const internal = autopilot as unknown as {
      runSettlementReallocation(
        account: string,
        day: string,
        connectionHint?: ConnectionState,
        brokerOrders?: readonly BrokerOrder[],
      ): SettlementReallocationRun;
    };
    const readBook = () => h.store.autopilotSignalBook(h.account, TEST_DAY_ISO)!.book;

    // 1차 매수 체결(207940 1주 = 2,000,000원) + 잔고 정산 완료(settlementCash = 5,000,000원)
    h.store.reserveAutopilotClaim({
      signalKey: entryKey('207940'),
      requestId: 'req-r2-m1c-1',
      account: h.account,
      day: TEST_DAY_ISO,
      code: '207940',
      side: 'buy',
      intent: 'entry',
      reservedAmount: 2_500_000,
      createdAt: new Date(h.now()).toISOString(),
    });
    let localOrders: PaperOrder[] = [
      {
        requestId: 'req-r2-m1c-1',
        code: '207940',
        side: 'buy',
        qty: 1,
        price: 2_000_000,
        fillAmount: 2_000_000,
        createdAt: new Date(h.now()).toISOString(),
        tradeDate: TEST_DAY_COMPACT,
        status: 'filled',
        brokerId: '00057111',
        organization: '01234',
        filled: 1,
        remaining: 0,
        message: '1차 체결',
      },
    ];
    h.store.paperOrders = () => localOrders.map((o) => ({ ...o }));
    h.mockState.settlementRaw = '5000000';
    h.mockState.positions = [
      { pdno: '207940', prdt_name: '삼성바이오로직스', hldg_qty: '1', ord_psbl_qty: '1', pchs_avg_pric: '2000000', prpr: '2000000' },
    ];
    await h.kis.balance(true);

    const r1 = internal.runSettlementReallocation(h.account, TEST_DAY_ISO, undefined, []);
    assert.equal(r1.status, 'committed', r1.reason);
    // 1차 후: 006800(2,500,000 잠금), 풀 = 5,000,000 - 1,050,000 - 2,500,000 = 1,450,000원 → 005380에 1,450,000원 배정
    assert.equal(budgetOf(readBook(), '005380'), 1_450_000);

    // 2차 매수 체결(006800 30주 = 1,500,000원) · 잔고는 아직 1차 직후 캐시(006800 미반영, settlementCash = 5,000,000원)
    h.advanceMs(1_000);
    h.store.reserveAutopilotClaim({
      signalKey: entryKey('006800'),
      requestId: 'req-r2-m1c-2',
      account: h.account,
      day: TEST_DAY_ISO,
      code: '006800',
      side: 'buy',
      intent: 'entry',
      reservedAmount: 2_500_000,
      createdAt: new Date(h.now()).toISOString(),
    });
    localOrders = [
      ...localOrders,
      {
        requestId: 'req-r2-m1c-2',
        code: '006800',
        side: 'buy',
        qty: 30,
        price: 50_000,
        fillAmount: 1_500_000,
        createdAt: new Date(h.now()).toISOString(),
        tradeDate: TEST_DAY_COMPACT,
        status: 'filled',
        brokerId: '00057112',
        organization: '01234',
        filled: 30,
        remaining: 0,
        message: '2차 체결',
      },
    ];

    // stale 구간: todayFilledBuyAmount(3,500,000원) 전체를 빼서 1차 체결액(2,000,000원)을 이중 차감+markDone 영구 고착시키지 않고 보류해야 한다!
    const r2Stale = internal.runSettlementReallocation(h.account, TEST_DAY_ISO, undefined, []);
    assert.equal(r2Stale.status, 'skipped_stale_balance');

    // 최신 잔고 도착: settlementCash = 3,500,000원(1차 2,000,000 + 2차 1,500,000 차감 완료), 207940 1주 + 006800 30주
    h.mockState.settlementRaw = '3500000';
    h.mockState.positions = [
      { pdno: '207940', prdt_name: '삼성바이오로직스', hldg_qty: '1', ord_psbl_qty: '1', pchs_avg_pric: '2000000', prpr: '2000000' },
      { pdno: '006800', prdt_name: '미래에셋증권', hldg_qty: '30', ord_psbl_qty: '30', pchs_avg_pric: '50000', prpr: '50000' },
    ];
    await h.kis.balance(true);

    const r2Fresh = internal.runSettlementReallocation(h.account, TEST_DAY_ISO, undefined, []);
    assert.equal(r2Fresh.status, 'committed', r2Fresh.reason);
    assert.equal(r2Fresh.result!.deduction, 0, '선행 기정산 체결액 이중 차감 0원');
    // 가용액 = 3,500,000 - 1,050,000 = 2,450,000원 · 005380이 1,450,000원 → 2,450,000원으로 증액(Minor-2 top-up)되어 2,000,000원 풀 상실 없음!
    assert.equal(budgetOf(readBook(), '005380'), 2_450_000);

    // 추가 검증: 이후 207940이 보호매도로 전량 청산(qty=0)된 뒤 005380 무체결 취소가 발생해도(todayBuy=1, todaySell=1 → expectedQty=0 === actualQty=0) 이중 차감 없음
    h.advanceMs(1_000);
    localOrders = [
      ...localOrders,
      {
        requestId: 'req-r2-m1c-sell-207940',
        code: '207940',
        side: 'sell',
        qty: 1,
        price: 2_000_000,
        fillAmount: 2_000_000,
        createdAt: new Date(h.now()).toISOString(),
        tradeDate: TEST_DAY_COMPACT,
        status: 'filled',
        brokerId: '00057113',
        organization: '01234',
        filled: 1,
        remaining: 0,
        message: '보호매도 청산',
      },
      {
        requestId: 'req-r2-m1c-cancel-005380',
        code: '005380',
        side: 'buy',
        qty: 9,
        price: 270_000,
        createdAt: new Date(h.now()).toISOString(),
        tradeDate: TEST_DAY_COMPACT,
        status: 'cancelled',
        brokerId: '00057114',
        organization: '01234',
        filled: 0,
        remaining: 0,
        confirmedCancelQty: 9,
        message: '무체결 취소',
      },
    ];
    h.store.reserveAutopilotClaim({
      signalKey: entryKey('005380'),
      requestId: 'req-r2-m1c-cancel-005380',
      account: h.account,
      day: TEST_DAY_ISO,
      code: '005380',
      side: 'buy',
      intent: 'entry',
      reservedAmount: 2_430_000,
      createdAt: new Date(h.now()).toISOString(),
    });
    h.mockState.settlementRaw = '5500000';
    h.mockState.positions = [
      { pdno: '006800', prdt_name: '미래에셋증권', hldg_qty: '30', ord_psbl_qty: '30', pchs_avg_pric: '50000', prpr: '50000' },
    ];
    await h.kis.balance(true);

    const r3AfterSell = internal.runSettlementReallocation(h.account, TEST_DAY_ISO, undefined, []);
    assert.equal(r3AfterSell.status, 'committed', r3AfterSell.reason);
    assert.equal(r3AfterSell.result!.deduction, 0, '보호매도 청산 후에도 기정산 매수액 재차감 없음');
    assert.equal(budgetOf(readBook(), '035420'), 2_500_000);
  } finally {
    autopilot.close();
    h.cleanup();
  }
});

test('item570-A2 [R2-Major-2a]: 전일(20261209) 또는 타 조직(org)에 동일 odno 로컬 주문이 있어도 당일 외부 미체결 시장가 매수 주문이 Fail-Closed로 차단됨', async (t) => {
  const h = createItem570Harness(t);
  configureMeasuredAccount(h, String(MEASURED.settlementCash));
  {
    const cfg = h.store.autopilotConfig();
    h.store.updateAutopilotPolicy(cfg.revision, { maxOrderAmount: 2_500_000, maxPositionAmount: 3_000_000 });
  }
  seedMasters(h, [
    { code: '207940', name: '삼성바이오로직스', sector: '제약', close: 1_450_000 },
    { code: '006800', name: '미래에셋증권', sector: '증권', close: 25_000 },
    { code: '005380', name: '현대차', sector: '운수장비', close: 271_500 },
  ]);
  const { autopilot } = createAutopilotFor(h);
  try {
    await autopilot.arm({});
    h.mockState.positions = [
      { pdno: '207940', prdt_name: '삼성바이오로직스', hldg_qty: '1', ord_psbl_qty: '1', pchs_avg_pric: '1456000', prpr: '1447000' },
    ];
    await h.kis.balance(true);

    const existingRow = h.store.autopilotSignalBook(h.account, TEST_DAY_ISO)!;
    h.store.saveAutopilotSignalBook(
      h.account,
      TEST_DAY_ISO,
      existingRow.inputsHash,
      {
        ...makeBook(scenarioCandidates()),
        day: TEST_DAY_ISO,
        inputsHash: existingRow.inputsHash,
        generatedAt: existingRow.book.generatedAt,
      },
      new Date(h.now()).toISOString(),
    );

    const entryKey207940 = computeAutopilotSignalKey({
      account: h.account,
      day: TEST_DAY_ISO,
      code: '207940',
      intent: 'entry',
      signalBucket: 'entry:20261209',
    });
    h.store.reserveAutopilotClaim({
      signalKey: entryKey207940,
      requestId: 'req-r2-m2a-today-org1234',
      account: h.account,
      day: TEST_DAY_ISO,
      code: '207940',
      side: 'buy',
      intent: 'entry',
      reservedAmount: 1_456_000,
      createdAt: new Date(h.now()).toISOString(),
    });
    // 동일 odno '00000002'를 가진 당일 타 조직('01234') 로컬 미체결 시장가 주문(claim 예약액 존재)도 함께 적재해 예약액 맵 키 충돌까지 검증
    const entryKey006800 = computeAutopilotSignalKey({
      account: h.account,
      day: TEST_DAY_ISO,
      code: '006800',
      intent: 'entry',
      signalBucket: 'entry:20261209',
    });
    h.store.reserveAutopilotClaim({
      signalKey: entryKey006800,
      requestId: 'req-r2-m2a-open-mkt-org1234',
      account: h.account,
      day: TEST_DAY_ISO,
      code: '006800',
      side: 'buy',
      intent: 'entry',
      reservedAmount: 325_000,
      createdAt: new Date(h.now()).toISOString(),
    });

    const localOrders: PaperOrder[] = [
      // (a) 미회전 전일(20261209) 동일 조직('01234')·동일 odno('00000001') 로컬 주문
      {
        requestId: 'req-r2-m2a-prevday',
        code: '006800',
        side: 'buy',
        qty: 10,
        price: 25_000,
        createdAt: '2026-12-09T01:00:00.000Z',
        tradeDate: '20261209',
        status: 'filled',
        brokerId: '00000001',
        organization: '01234',
        filled: 10,
        remaining: 0,
        message: '전일 체결',
      },
      // (b) 당일(20261210) 조직 '01234'의 odno '00000002' 로컬 미체결 시장가 주문
      {
        requestId: 'req-r2-m2a-open-mkt-org1234',
        code: '006800',
        side: 'buy',
        qty: 10,
        price: 0,
        orderType: 'market',
        createdAt: new Date(h.now()).toISOString(),
        tradeDate: TEST_DAY_COMPACT,
        status: 'accepted',
        brokerId: '00000002',
        organization: '01234',
        filled: 0,
        remaining: 10,
        message: '접수',
      },
      // (c) 당일(20261210) 트리거 종료 주문(조직 '01234', odno '00000003')
      {
        requestId: 'req-r2-m2a-today-org1234',
        code: '207940',
        side: 'buy',
        qty: 1,
        price: 1_456_000,
        fillAmount: 1_456_000,
        createdAt: new Date(h.now()).toISOString(),
        tradeDate: TEST_DAY_COMPACT,
        status: 'filled',
        brokerId: '00000003',
        organization: '01234',
        filled: 1,
        remaining: 0,
        message: '당일 체결',
      },
    ];
    h.store.paperOrders = () => localOrders.map((o) => ({ ...o }));

    const internal = autopilot as unknown as {
      runSettlementReallocation(
        account: string,
        day: string,
        connectionHint?: ConnectionState,
        brokerOrders?: readonly BrokerOrder[],
      ): SettlementReallocationRun;
    };
    const readBook = () => h.store.autopilotSignalBook(h.account, TEST_DAY_ISO)!.book;

    // 케이스 1: 전일 로컬 주문과 동일 조직('01234')·동일 odno('1')인 당일 외부 미체결 시장가 주문 → Fail-Closed
    const sameOdnoAsPrevDay: BrokerOrder[] = [
      {
        brokerId: '1',
        organization: '01234',
        date: TEST_DAY_COMPACT,
        code: '005930',
        name: '삼성전자',
        side: 'buy',
        qty: 5,
        price: 0,
        orderType: 'market',
        filled: 0,
        remaining: 5,
        cancelled: false,
      },
    ];
    const runPrevDayCollision = internal.runSettlementReallocation(
      h.account,
      TEST_DAY_ISO,
      undefined,
      sameOdnoAsPrevDay,
    );
    assert.equal(runPrevDayCollision.status, 'fail_closed');
    assert.equal(budgetOf(readBook(), '005380'), 0, '전일 동일 odno 충돌로 외부 시장가 Fail-Closed가 우회되지 않음');

    // 케이스 2: 당일 로컬 미체결 시장가 주문(org '01234', odno '00000002')과 동일 odno('2')를 쓰는 타 조직(org '09999') 외부 미체결 시장가 주문 → Fail-Closed
    const sameOdnoOtherOrg: BrokerOrder[] = [
      {
        brokerId: '00000002',
        organization: '01234',
        date: TEST_DAY_COMPACT,
        code: '006800',
        name: '미래에셋증권',
        side: 'buy',
        qty: 10,
        price: 0,
        orderType: 'market',
        filled: 0,
        remaining: 10,
        cancelled: false,
      },
      {
        brokerId: '2',
        organization: '09999',
        date: TEST_DAY_COMPACT,
        code: '005930',
        name: '삼성전자',
        side: 'buy',
        qty: 4,
        price: 0,
        orderType: 'market',
        filled: 0,
        remaining: 4,
        cancelled: false,
      },
    ];
    const runOtherOrgCollision = internal.runSettlementReallocation(
      h.account,
      TEST_DAY_ISO,
      undefined,
      sameOdnoOtherOrg,
    );
    assert.equal(runOtherOrgCollision.status, 'fail_closed');
    assert.equal(budgetOf(readBook(), '005380'), 0, '타 조직 동일 odno가 로컬 claim 예약액을 도용하지 않고 Fail-Closed 차단됨');
  } finally {
    autopilot.close();
    h.cleanup();
  }
});

test('item570-A2 [R2-Major-2b]: 14일 autopilotBrokerOrders에 과거 거래일 만료 미체결(지정가·시장가) 행이 남아 있어도 당일 예약액·슬롯·Fail-Closed에 영향 0건', async (t) => {
  const h = createItem570Harness(t);
  configureMeasuredAccount(h, String(MEASURED.settlementCash));
  {
    const cfg = h.store.autopilotConfig();
    h.store.updateAutopilotPolicy(cfg.revision, {
      maxOrderAmount: 2_500_000,
      maxPositionAmount: 3_000_000,
      maxPositions: 3,
    });
  }
  seedMasters(h, [
    { code: '207940', name: '삼성바이오로직스', sector: '제약', close: 1_450_000 },
    { code: '006800', name: '미래에셋증권', sector: '증권', close: 25_000 },
    { code: '005380', name: '현대차', sector: '운수장비', close: 271_500 },
  ]);
  const { autopilot } = createAutopilotFor(h);
  try {
    await autopilot.arm({});
    h.mockState.positions = [
      { pdno: '207940', prdt_name: '삼성바이오로직스', hldg_qty: '1', ord_psbl_qty: '1', pchs_avg_pric: '1456000', prpr: '1447000' },
    ];
    await h.kis.balance(true);

    const existingRow = h.store.autopilotSignalBook(h.account, TEST_DAY_ISO)!;
    h.store.saveAutopilotSignalBook(
      h.account,
      TEST_DAY_ISO,
      existingRow.inputsHash,
      {
        ...makeBook(scenarioCandidates()),
        day: TEST_DAY_ISO,
        inputsHash: existingRow.inputsHash,
        generatedAt: existingRow.book.generatedAt,
      },
      new Date(h.now()).toISOString(),
    );

    const entryKey207940 = computeAutopilotSignalKey({
      account: h.account,
      day: TEST_DAY_ISO,
      code: '207940',
      intent: 'entry',
      signalBucket: 'entry:20261209',
    });
    h.store.reserveAutopilotClaim({
      signalKey: entryKey207940,
      requestId: 'req-r2-m2b-207940',
      account: h.account,
      day: TEST_DAY_ISO,
      code: '207940',
      side: 'buy',
      intent: 'entry',
      reservedAmount: 1_456_000,
      createdAt: new Date(h.now()).toISOString(),
    });
    const localOrders: PaperOrder[] = [
      // 미회전 과거일 로컬 미체결 행도 함께 존재하더라도 당일 예약·슬롯에 산입되면 안 됨
      {
        requestId: 'req-r2-m2b-stale-local',
        code: '000660',
        side: 'buy',
        qty: 10,
        price: 150_000,
        createdAt: '2026-12-02T01:00:00.000Z',
        tradeDate: '20261202',
        status: 'accepted',
        brokerId: '00009001',
        organization: '01234',
        filled: 0,
        remaining: 10,
        message: '과거일 미회전',
      },
      {
        requestId: 'req-r2-m2b-207940',
        code: '207940',
        side: 'buy',
        qty: 1,
        price: 1_456_000,
        fillAmount: 1_456_000,
        createdAt: new Date(h.now()).toISOString(),
        tradeDate: TEST_DAY_COMPACT,
        status: 'filled',
        brokerId: '00057201',
        organization: '01234',
        filled: 1,
        remaining: 0,
        message: '당일 체결',
      },
    ];
    h.store.paperOrders = () => localOrders.map((o) => ({ ...o }));

    // 14일 기간 조회 결과에 장 마감 자연 만료된 과거 거래일 미체결(시장가 price=0 및 고액 지정가) 행 포함
    const rangeBrokerOrders: BrokerOrder[] = [
      {
        brokerId: '00008001',
        organization: '01234',
        date: '20261201',
        code: '005930',
        name: '삼성전자',
        side: 'buy',
        qty: 5,
        price: 0,
        orderType: 'market',
        filled: 0,
        remaining: 5,
        cancelled: false,
      },
      {
        brokerId: '00008002',
        organization: '01234',
        date: '20261205',
        code: '035420',
        name: 'NAVER',
        side: 'buy',
        qty: 20,
        price: 200_000,
        filled: 0,
        remaining: 20,
        cancelled: false,
      },
    ];

    const internal = autopilot as unknown as {
      runSettlementReallocation(
        account: string,
        day: string,
        connectionHint?: ConnectionState,
        brokerOrders?: readonly BrokerOrder[],
      ): SettlementReallocationRun;
    };
    const run = internal.runSettlementReallocation(h.account, TEST_DAY_ISO, undefined, rangeBrokerOrders);
    assert.equal(run.status, 'committed', run.reason);
    assert.equal(run.result!.deduction, 0, '과거일 만료 미체결 예약액 차감 0원');
    assert.equal(run.result!.pool, 4_487_616);
    // maxPositions=3(보유 207940 1 + 잠금 006800 1 + 신규 005380 1): 과거일 만료 주문이 슬롯을 잠식했다면 005380이 0원이 되었을 것
    const saved = h.store.autopilotSignalBook(h.account, TEST_DAY_ISO)!.book;
    assert.equal(budgetOf(saved, '005380'), 2_500_000, '과거일 만료 미체결이 당일 포지션 슬롯을 잠식하지 않음');
  } finally {
    autopilot.close();
    h.cleanup();
  }
});

test('item570-A2 [R2-Minor-1]: settlementReallocQueued 대기 중 후속 brokerOrders 스냅샷 도착 시 최신 스냅샷 병합 보존으로 신규 외부 미체결 누락 방지', async (t) => {
  const h = createItem570Harness(t);
  configureMeasuredAccount(h, String(MEASURED.settlementCash));
  {
    const cfg = h.store.autopilotConfig();
    h.store.updateAutopilotPolicy(cfg.revision, { maxOrderAmount: 2_500_000, maxPositionAmount: 3_000_000 });
  }
  seedMasters(h, [
    { code: '207940', name: '삼성바이오로직스', sector: '제약', close: 1_450_000 },
    { code: '006800', name: '미래에셋증권', sector: '증권', close: 25_000 },
    { code: '005380', name: '현대차', sector: '운수장비', close: 271_500 },
  ]);
  const { autopilot } = createAutopilotFor(h);
  try {
    await autopilot.arm({});
    h.mockState.positions = [
      { pdno: '207940', prdt_name: '삼성바이오로직스', hldg_qty: '1', ord_psbl_qty: '1', pchs_avg_pric: '1456000', prpr: '1447000' },
    ];
    await h.kis.balance(true);

    const existingRow = h.store.autopilotSignalBook(h.account, TEST_DAY_ISO)!;
    h.store.saveAutopilotSignalBook(
      h.account,
      TEST_DAY_ISO,
      existingRow.inputsHash,
      {
        ...makeBook(scenarioCandidates()),
        day: TEST_DAY_ISO,
        inputsHash: existingRow.inputsHash,
        generatedAt: existingRow.book.generatedAt,
      },
      new Date(h.now()).toISOString(),
    );

    const entryKey207940 = computeAutopilotSignalKey({
      account: h.account,
      day: TEST_DAY_ISO,
      code: '207940',
      intent: 'entry',
      signalBucket: 'entry:20261209',
    });
    h.store.reserveAutopilotClaim({
      signalKey: entryKey207940,
      requestId: 'req-r2-min1-207940',
      account: h.account,
      day: TEST_DAY_ISO,
      code: '207940',
      side: 'buy',
      intent: 'entry',
      reservedAmount: 1_456_000,
      createdAt: new Date(h.now()).toISOString(),
    });
    const localOrders: PaperOrder[] = [
      {
        requestId: 'req-r2-min1-207940',
        code: '207940',
        side: 'buy',
        qty: 1,
        price: 1_456_000,
        fillAmount: 1_456_000,
        createdAt: new Date(h.now()).toISOString(),
        tradeDate: TEST_DAY_COMPACT,
        status: 'filled',
        brokerId: '00057301',
        organization: '01234',
        filled: 1,
        remaining: 0,
        message: '당일 체결',
      },
    ];
    h.store.paperOrders = () => localOrders.map((o) => ({ ...o }));

    const internal = autopilot as unknown as {
      queue: { enqueue<T>(priority: 1 | 2, fn: () => Promise<T>): Promise<T> };
      scheduleSettlementReallocation(day: string, connection: ConnectionState, brokerOrders?: readonly BrokerOrder[]): void;
      runSettlementReallocation(
        account: string,
        day: string,
        connectionHint?: ConnectionState,
        brokerOrders?: readonly BrokerOrder[],
      ): SettlementReallocationRun;
    };
    const runs: SettlementReallocationRun[] = [];
    const origRun = internal.runSettlementReallocation.bind(autopilot);
    internal.runSettlementReallocation = (acc, day, hint, orders) => {
      const r = origRun(acc, day, hint, orders);
      runs.push(r);
      return r;
    };

    // 선행 우선순위-1 작업이 큐를 점유하는 동안 대조 #1(빈 주문) → 대조 #2(신규 외부 미체결 시장가 포함) 연속 도착
    let releaseBlocker!: () => void;
    const blocker = new Promise<void>((resolve) => {
      releaseBlocker = resolve;
    });
    const p1 = internal.queue.enqueue(1, () => blocker);

    const conn1 = h.kis.connection();
    internal.scheduleSettlementReallocation(TEST_DAY_ISO, conn1, []);
    internal.scheduleSettlementReallocation(TEST_DAY_ISO, conn1, [
      {
        brokerId: '00099901',
        organization: '01234',
        date: TEST_DAY_COMPACT,
        code: '005930',
        name: '삼성전자',
        side: 'buy',
        qty: 3,
        price: 0,
        orderType: 'market',
        filled: 0,
        remaining: 3,
        cancelled: false,
      },
    ]);
    // 후속 호출에서 brokerOrders가 undefined여도 직전 병합된 외부 미체결 주문이 소실되지 않아야 한다
    internal.scheduleSettlementReallocation(TEST_DAY_ISO, conn1, undefined);

    releaseBlocker();
    await p1;
    await autopilot.flushQueue();

    assert.equal(runs.length, 1, '단일 큐 1회 실행 유지');
    assert.equal(runs[0]!.status, 'fail_closed', '대기 중 도착한 최신 brokerOrders의 외부 미체결 시장가가 반영되어 Fail-Closed');
    const saved = h.store.autopilotSignalBook(h.account, TEST_DAY_ISO)!.book;
    assert.equal(budgetOf(saved, '005380'), 0);
  } finally {
    autopilot.close();
    h.cleanup();
  }
});

test('item570-A2 [R2-Minor-2]: 꼬리 예산(0 < allocatedBudget < 상한) 상위 잠금 후보 우선 증액(점수 역전·마지막 슬롯 잔여 풀 사장 해소) 및 C2·downwardOnly 불변식 보존', () => {
  // 1순위(207940, 체결 제외) · 2순위(006800, 2,500,000) · 3순위(035420, 2,500,000) · 4순위(051910, 아침 꼬리 예산 445,822원) · 5순위(005380, 0원)
  const makeFiveCandidates = (partialLegacyFourth = false): PaperAutopilotCandidate[] => {
    const fourth = makeCandidate({
      code: '051910',
      sector: '화학',
      lastClose: 300_000,
      entryTriggerPrice: 298_000,
      stopPrice: 288_000,
      takeProfitPrice: 324_000,
      votes: { trend: 1, squeeze: 1, meanReversion: 0, breakout: 1, studio: 0, totalScore: 3 },
      allocatedBudget: 445_822,
      originalAllocatedBudget: 445_822,
      exposureRoom: 3_000_000,
    });
    if (partialLegacyFourth) {
      delete fourth.originalAllocatedBudget;
    }
    return [
      makeCandidate({
        code: '207940',
        sector: '제약',
        lastClose: 1_450_000,
        entryTriggerPrice: 1_440_000,
        stopPrice: 1_390_000,
        takeProfitPrice: 1_560_000,
        votes: { trend: 1, squeeze: 1, meanReversion: 1, breakout: 1, studio: 0, totalScore: 4 },
        allocatedBudget: 2_500_000,
        originalAllocatedBudget: 2_500_000,
        exposureRoom: 3_000_000,
      }),
      makeCandidate({
        code: '006800',
        sector: '증권',
        lastClose: 25_000,
        entryTriggerPrice: 24_800,
        stopPrice: 24_000,
        takeProfitPrice: 27_000,
        votes: { trend: 1, squeeze: 1, meanReversion: 0, breakout: 1, studio: 0, totalScore: 3 },
        allocatedBudget: 2_500_000,
        originalAllocatedBudget: 2_500_000,
        exposureRoom: 3_000_000,
      }),
      makeCandidate({
        code: '035420',
        sector: '서비스업',
        lastClose: 200_000,
        entryTriggerPrice: 198_000,
        stopPrice: 192_000,
        takeProfitPrice: 216_000,
        votes: { trend: 1, squeeze: 1, meanReversion: 0, breakout: 1, studio: 0, totalScore: 3 },
        allocatedBudget: 2_500_000,
        originalAllocatedBudget: 2_500_000,
        exposureRoom: 3_000_000,
      }),
      fourth,
      makeCandidate({
        code: '005380',
        sector: '운수장비',
        lastClose: 271_500,
        entryTriggerPrice: 270_000,
        stopPrice: 262_000,
        takeProfitPrice: 293_000,
        votes: { trend: 1, squeeze: 0, meanReversion: 0, breakout: 1, studio: 0, totalScore: 2 },
        allocatedBudget: 0,
        originalAllocatedBudget: 0,
        exposureRoom: 3_000_000,
      }),
    ];
  };

  // 잠금 합 = 2,500,000 + 2,500,000 + 445,822 = 5,445,822원 · 잔여 풀 = 1,044,000원이 되도록 tradableCash 설정
  const totalEquity = 10_000_000;
  const minReserve = Math.ceil(totalEquity * 0.15); // 1,500,000원
  const tradableCash = minReserve + 5_445_822 + 1_044_000; // 7,989,822원
  const resolveSec = (code: string) =>
    ({ '207940': '제약', '006800': '증권', '035420': '서비스업', '051910': '화학', '005380': '운수장비' })[code];

  // (1) maxPositions = 4(보유 1 + 잠금 3 = 슬롯 만석): 4순위 051910이 마지막 슬롯을 보유한 채 445,822 + 1,044,000 = 1,489,822원으로 증액되어 잔여 풀 사장 해소
  const maxPos4 = reallocateSignalBookAfterSettlement(
    makeBook(makeFiveCandidates()),
    reallocOptions({
      policy: { ...SCENARIO_POLICY, maxPositions: 4 },
      totalEquity,
      tradableCash,
      resolveSector: resolveSec,
    }),
  );
  assert.equal(maxPos4.ok, true, maxPos4.reason);
  assert.equal(maxPos4.pool, 1_044_000);
  assert.equal(budgetOf(maxPos4.book, '006800'), 2_500_000, 'C2 잠금 비감액');
  assert.equal(budgetOf(maxPos4.book, '035420'), 2_500_000, 'C2 잠금 비감액');
  assert.equal(budgetOf(maxPos4.book, '051910'), 1_489_822, '상위 꼬리 예산 후보 증액(잔여 풀 사장 0원)');
  assert.equal(originalOf(maxPos4.book, '051910'), 1_489_822);
  assert.equal(budgetOf(maxPos4.book, '005380'), 0);

  // (2) maxPositions = 5이고 잔여 풀이 2,500,000원일 때: 4순위 051910이 먼저 상한(2,500,000원)까지 +2,054,178원 증액되고, 남은 445,822원이 5순위 005380에 배분(점수 역전 방지)
  const largerPool = reallocateSignalBookAfterSettlement(
    makeBook(makeFiveCandidates()),
    reallocOptions({
      policy: { ...SCENARIO_POLICY, maxPositions: 5 },
      totalEquity,
      tradableCash: minReserve + 5_445_822 + 2_500_000,
      resolveSector: resolveSec,
    }),
  );
  assert.equal(largerPool.ok, true);
  assert.equal(budgetOf(largerPool.book, '051910'), 2_500_000);
  assert.equal(budgetOf(largerPool.book, '005380'), 445_822);

  // (3) downwardOnly 불변식 100% 보존: originalAllocatedBudget이 누락된 부분 스냅샷 후보는 증액 금지, 이후 일반 reclampSignalBook(balanceConfirmed=false / 한도 상향)도 승격 기준선 초과 불가
  const partialSnap = reallocateSignalBookAfterSettlement(
    makeBook(makeFiveCandidates(true)),
    reallocOptions({
      policy: { ...SCENARIO_POLICY, maxPositions: 4 },
      totalEquity,
      tradableCash,
      resolveSector: resolveSec,
    }),
  );
  assert.equal(partialSnap.ok, true);
  assert.equal(budgetOf(partialSnap.book, '051910'), 445_822, 'originalAllocatedBudget 누락 부분 스냅샷은 하향 전용 유지');

  const reclampedUnconfirmed = reclampSignalBook(maxPos4.book, {
    policy: { ...SCENARIO_POLICY, maxPositions: 4, maxOrderAmount: 10_000_000, maxPositionAmount: 10_000_000 },
    risk: { maxOrder: 10_000_000, maxPosition: 10_000_000 },
    holdings: [{ code: '207940', value: MEASURED.value207940, kind: 'stock', slotExempt: true }],
    totalEquity: 50_000_000,
    availableCash: 50_000_000,
    balanceConfirmed: false,
    resolveSector: resolveSec,
  });
  assert.equal(budgetOf(reclampedUnconfirmed, '051910'), 1_489_822, 'downwardOnly 재클램프 상향 금지 보존');

  const reclampedConfirmedRaise = reclampSignalBook(maxPos4.book, {
    policy: { ...SCENARIO_POLICY, maxPositions: 4, maxOrderAmount: 10_000_000, maxPositionAmount: 10_000_000 },
    risk: { maxOrder: 10_000_000, maxPosition: 10_000_000 },
    holdings: [{ code: '207940', value: MEASURED.value207940, kind: 'stock', slotExempt: true }],
    totalEquity: 50_000_000,
    availableCash: 50_000_000,
    balanceConfirmed: true,
    resolveSector: resolveSec,
  });
  assert.equal(budgetOf(reclampedConfirmedRaise, '051910'), 1_489_822, 'capByOriginalBudget 상향 복원 금지 보존');
});

test('item570-A2 [R2-Nit-1]: 사후 거래소 거부(!notSent && status===rejected)로 entry claim이 소비된 주문이 단독 재배분 트리거로 포함되어 잠금 예산이 즉시 환원됨', async (t) => {
  const h = createItem570Harness(t);
  configureMeasuredAccount(h, String(MEASURED.settlementCash));
  {
    const cfg = h.store.autopilotConfig();
    h.store.updateAutopilotPolicy(cfg.revision, { maxOrderAmount: 2_500_000, maxPositionAmount: 3_000_000 });
  }
  seedMasters(h, [
    { code: '207940', name: '삼성바이오로직스', sector: '제약', close: 1_450_000 },
    { code: '006800', name: '미래에셋증권', sector: '증권', close: 25_000 },
    { code: '005380', name: '현대차', sector: '운수장비', close: 271_500 },
  ]);
  const { autopilot } = createAutopilotFor(h);
  try {
    await autopilot.arm({});
    await h.kis.balance(true);

    const existingRow = h.store.autopilotSignalBook(h.account, TEST_DAY_ISO)!;
    h.store.saveAutopilotSignalBook(
      h.account,
      TEST_DAY_ISO,
      existingRow.inputsHash,
      {
        ...makeBook(scenarioCandidates()),
        day: TEST_DAY_ISO,
        inputsHash: existingRow.inputsHash,
        generatedAt: existingRow.book.generatedAt,
      },
      new Date(h.now()).toISOString(),
    );

    const internal = autopilot as unknown as {
      runSettlementReallocation(
        account: string,
        day: string,
        connectionHint?: ConnectionState,
        brokerOrders?: readonly BrokerOrder[],
      ): SettlementReallocationRun;
    };
    const readBook = () => h.store.autopilotSignalBook(h.account, TEST_DAY_ISO)!.book;

    // (1) 전송 전 거부(notSent: true · claim 미보유/해제) 주문만 있을 때는 트리거되지 않는다
    let localOrders: PaperOrder[] = [
      {
        requestId: 'req-r2-nit1-unsent',
        code: '207940',
        side: 'buy',
        qty: 1,
        price: 1_456_000,
        notSent: true,
        createdAt: new Date(h.now()).toISOString(),
        tradeDate: TEST_DAY_COMPACT,
        status: 'rejected',
        filled: 0,
        remaining: 0,
        message: '전송 전 사전검사 거부',
      },
    ];
    h.store.paperOrders = () => localOrders.map((o) => ({ ...o }));
    assert.equal(internal.runSettlementReallocation(h.account, TEST_DAY_ISO, undefined, []).status, 'skipped_no_trigger');

    // (2) 접수 후 거래소 사후 거부(!notSent && status === 'rejected' · entry claim 소비 유지) → 단독 트리거로 재배분 커밋
    const entryKey207940 = computeAutopilotSignalKey({
      account: h.account,
      day: TEST_DAY_ISO,
      code: '207940',
      intent: 'entry',
      signalBucket: 'entry:20261209',
    });
    h.store.reserveAutopilotClaim({
      signalKey: entryKey207940,
      requestId: 'req-r2-nit1-post-reject',
      account: h.account,
      day: TEST_DAY_ISO,
      code: '207940',
      side: 'buy',
      intent: 'entry',
      reservedAmount: 2_500_000,
      createdAt: new Date(h.now()).toISOString(),
    });
    localOrders = [
      ...localOrders,
      {
        requestId: 'req-r2-nit1-post-reject',
        code: '207940',
        side: 'buy',
        qty: 1,
        price: 1_456_000,
        createdAt: new Date(h.now()).toISOString(),
        tradeDate: TEST_DAY_COMPACT,
        status: 'rejected',
        brokerId: '00057401',
        organization: '01234',
        filled: 0,
        remaining: 0,
        rejectedQty: 1,
        message: '거래소 사후 거부',
      },
    ];

    const rejectedRun = internal.runSettlementReallocation(h.account, TEST_DAY_ISO, undefined, []);
    assert.equal(rejectedRun.status, 'committed', rejectedRun.reason);
    assert.deepEqual(rejectedRun.triggerRequestIds, ['req-r2-nit1-post-reject']);
    assert.equal(budgetOf(readBook(), '207940'), 0, 'claim 소비된 사후 거부 종목 잠금 예산 해제');
    assert.equal(originalOf(readBook(), '207940'), 0);
    assert.equal(budgetOf(readBook(), '006800'), 2_500_000);
    assert.equal(budgetOf(readBook(), '005380'), 2_500_000, '해제된 예산이 차순위 005380에 즉시 환원됨');
    assert.equal(internal.runSettlementReallocation(h.account, TEST_DAY_ISO, undefined, []).status, 'skipped_no_trigger');
  } finally {
    autopilot.close();
    h.cleanup();
  }
});
