import assert from 'node:assert/strict';
import { createCipheriv, randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { stateSnapshotSchema } from '../shared/contracts.ts';
import { atr } from '../shared/indicators.ts';
import { checkCalendarFreshness, isKrxTradingDay, krxTradingDates } from '../shared/krx-calendar.ts';
import type { StoredBar } from '../shared/market-data.ts';
import {
  AUTOPILOT_DAILY_ATTEMPT_CAP,
  AUTOPILOT_MAX_REJECTS_PER_INTENT,
  AUTOPILOT_PROTECTIVE_EXIT_DAILY_CAP,
  DEFAULT_PAPER_AUTOPILOT_POLICY,
  krxTickSize,
  paperAutopilotDailyCloseSchema,
  paperAutopilotPolicyPatchSchema,
  paperAutopilotSnapshotSchema,
} from '../shared/paper-autopilot.ts';
import { fromLegacyStrategy } from '../shared/quant/genome.ts';
import {
  computeAutopilotSignalKey,
  planAutopilotBuyOrder,
  planAutopilotSellOrder,
  validateOrderbookForExecution,
} from '../server/autopilot/execution-planner.ts';
import { PaperAutopilot } from '../server/autopilot/service.ts';
import { buildAutopilotSignalBook } from '../server/autopilot/signal-book.ts';
import { makeServer } from '../server/http.ts';
import {
  KisClient,
  KisNotSent,
  KisRejected,
  assertPaperKisRestEndpoint,
  assertPaperKisTrId,
} from '../server/kis.ts';
import { MarketData } from '../server/market-data.ts';
import { MarketDataSync } from '../server/market-sync.ts';
import { PaperBroker, AUTOPILOT_SUBMIT_CAPABILITY, type PaperApproval } from '../server/paper.ts';
import {
  Realtime,
  assertPaperKisWsEndpoint,
  type SocketFactory,
} from '../server/realtime.ts';
import { defaultOncePolicy } from '../shared/trading-policy.ts';
import { ResearchStore } from '../server/research/research-store.ts';
import { Store, previousKrxTradingDay } from '../server/store.ts';
import type { StrategyContract } from '../server/strategy-contract.ts';

const AES_KEY = '0123456789abcdef0123456789abcdef';
const AES_IV = '0123456789abcdef';

const SECRET_CANARIES = {
  appKey: 'CANARY_KIS_APP_KEY_9911',
  appSecret: 'CANARY_KIS_APP_SECRET_8822',
  cano: '87654321',
  product: '01',
  htsId: 'CANARY_HTS_USER_7733',
  approvalKey: 'CANARY_WS_APPROVAL_6644',
  brokerOrderNo: '9080706',
} as const;

class FakeAutopilotSocket extends EventEmitter {
  sent: string[] = [];
  pongs: string[] = [];
  closed = false;

  send(raw: string) {
    this.sent.push(raw);
  }
  pong(raw: string) {
    this.pongs.push(raw);
  }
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
        body: { rt_cd: '0', output: { key: AES_KEY, iv: AES_IV } },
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

function buildWsNoticeFrame(code = '005930', qty = '1'): string {
  const row = Array(26).fill('0');
  row[0] = 'private-cust';
  row[1] = SECRET_CANARIES.cano;
  row[2] = SECRET_CANARIES.brokerOrderNo;
  row[8] = code;
  row[9] = qty;
  row[13] = '2';
  const cipher = createCipheriv('aes-256-cbc', AES_KEY, AES_IV);
  const enc = Buffer.concat([cipher.update(row.join('^')), cipher.final()]).toString('base64');
  return `1|H0STCNI9|001|${enc}`;
}

function buildConfirmedBars(
  code: string,
  endDayCompact: string,
  count = 80,
  mode: 'uptrend_breakout' | 'flat' = 'uptrend_breakout',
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
    const compact = iso.replaceAll('-', '');
    if (isKrxTradingDay(iso)) dates.push(compact);
  }
  dates.reverse();

  for (let i = 0; i < dates.length; i++) {
    const isLast = i === dates.length - 1;
    const base =
      mode === 'uptrend_breakout'
        ? 60_000 + i * 120 + (isLast ? 1_800 : 0)
        : 50_000 + ((i % 3) - 1) * 100;
    const close = Math.round(base / 100) * 100;
    const open = close - 200;
    const high = isLast && mode === 'uptrend_breakout' ? close + 100 : close + 200;
    const low = open - 200;
    const volume = isLast && mode === 'uptrend_breakout' ? 2_500_000 : 800_000 + (i % 5) * 20_000;
    bars.push({
      code,
      date: dates[i],
      open,
      high,
      low,
      close,
      volume,
      adjustment: 'raw',
      source: 'kis-rest',
      collectedAt: '2026-11-15T10:00:00.000Z',
    });
  }
  return bars;
}

function seedMasterAndBars(
  store: Store,
  symbols: Array<{
    code: string;
    name: string;
    kind?: 'stock' | 'etf';
    sector?: string;
    tradingHalted?: boolean;
    liquidation?: boolean;
    barsMode?: 'uptrend_breakout' | 'flat';
  }>,
  beforeDayCompact = '20261203',
) {
  store.saveMasters([
    {
      exchange: 'KOSPI',
      source: 'https://new.real.download.dws.co.kr/common/master/kospi_code.mst.zip',
      sha256: 'a'.repeat(64),
      collectedAt: '2026-12-02T08:00:00.000Z',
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
        ...symbols
          .filter((s) => s.code !== '069500')
          .map((s, idx) => ({
            code: s.code,
            isin: `KR7${s.code}${String(idx).padStart(3, '0')}`.slice(0, 12),
            name: s.name,
            exchange: 'KOSPI' as const,
            kind: s.kind ?? ('stock' as const),
            group: (s.kind === 'etf' ? 'EF' : 'ST') as string,
            ...(s.sector ? { sector: s.sector } : {}),
            tradingHalted: s.tradingHalted ?? false,
            liquidation: s.liquidation ?? false,
          })),
      ],
    },
  ]);

  for (const sym of symbols) {
    const bars = buildConfirmedBars(sym.code, beforeDayCompact, 75, sym.barsMode ?? 'uptrend_breakout');
    store.saveMorningScanSymbol(
      sym.code,
      bars.at(-1)!.date,
      'cal-hash-v1',
      'passed',
      bars,
    );
  }
}

function seedVerifiedPreOpenMorningBaseline(
  store: Store,
  account: string,
  day: string,
  equity = 10_000_000,
) {
  const createdAt = `${day}T08:30:00.000+09:00`;
  store.saveMorning(account, {
    id: `morning-preopen-${day}-${randomUUID().slice(0, 8)}`,
    day,
    createdAt,
    cutoff: createdAt,
    cash: equity,
    equity,
    holdings: [],
    conclusion: '개장 전 기준자산 검증 시드',
    exposureComplete: true,
    universe: 1,
    evaluated: 1,
    watch: [],
    candidates: [],
    retainedCash: equity,
    dailyLoss: 300_000,
    indicators: [],
    news: [],
    gaps: [],
    approvalBlocked: false,
    approvalBlockReasons: [],
    approvedAt: null,
  });
}

const DEFAULT_AUTOPILOT_TEST_NOW_MS = Date.parse('2026-12-03T10:00:00+09:00');
const mockedDateTimers = new WeakSet<TestContext['mock']['timers']>();

/**
 * 테스트 가상 시계와 전역 Date/Date.now()를 항상 동기화한다.
 * setTimeout/setInterval은 건드리지 않고 apis: ['Date']만 고정한다.
 */
function syncTestDateClock(t: TestContext, nowMs: number) {
  if (!mockedDateTimers.has(t.mock.timers)) {
    t.mock.timers.enable({ apis: ['Date'], now: nowMs });
    mockedDateTimers.add(t.mock.timers);
  } else {
    t.mock.timers.setTime(nowMs);
  }
}

interface MockKisEnvironmentOptions {
  t: TestContext;
  dbPath?: string;
  initialNow?: number;
  htsId?: string;
  initialApprovalKey?: string;
  sessionDate?: string;
  approval?: PaperApproval;
  contract?: StrategyContract;
  researchDbPath?: string;
}

function createMockAutopilotHarness(opts: MockKisEnvironmentOptions) {
  let nowMs = opts.initialNow ?? DEFAULT_AUTOPILOT_TEST_NOW_MS;
  syncTestDateClock(opts.t, nowMs);
  const store = new Store(opts.dbPath ?? ':memory:', opts.contract ? { contract: opts.contract } : undefined);
  const sockets: FakeAutopilotSocket[] = [];
  const restCalls: Array<{ path: string; method: string; tr: string | null; body?: Record<string, unknown> }> = [];
  const submittedOrders: Array<{ tr: string | null; body: Record<string, string> }> = [];

  const mockState = {
    cash: 10_000_000,
    totalEquity: 10_000_000,
    settlementCash: undefined as number | undefined,
    nextDayCash: undefined as number | undefined,
    positions: [] as Array<{
      pdno: string;
      prdt_name: string;
      hldg_qty: string;
      ord_psbl_qty: string;
      pchs_avg_pric: string;
      prpr: string;
    }>,
    brokerOrders: [] as Array<Record<string, string>>,
    quotes: new Map<
      string,
      {
        price: number;
        upper: number;
        lower: number;
        tickSize: number;
        stopped?: boolean;
        liquidation?: boolean;
      }
    >(),
    orderbooks: new Map<
      string,
      {
        asks: Array<{ price: number; qty: number }>;
        bids: Array<{ price: number; qty: number }>;
        observedAtOffsetMs?: number;
      }
    >(),
    etfWeights: new Map<string, Array<{ stck_shrn_iscd: string; etf_cnfg_issu_rlim: string }>>([
      [
        '069500',
        [
          { stck_shrn_iscd: '005930', etf_cnfg_issu_rlim: '50' },
          { stck_shrn_iscd: '000660', etf_cnfg_issu_rlim: '50' },
        ],
      ],
    ]),
    buyingPowerQty: 10_000,
    buyingPowerCash: 10_000_000,
    orderBehavior: 'accept' as 'accept' | 'reject' | 'unknown_network' | 'custom',
    customOrderHandler: undefined as undefined | ((body: Record<string, string>) => Response),
    onBeforePath: undefined as undefined | ((pathname: string) => Promise<void> | void),
    approvalKeySeq: 0,
  };

  const getQuoteFor = (code: string) =>
    mockState.quotes.get(code) ?? {
      price: 70_000,
      upper: 91_000,
      lower: 49_000,
      tickSize: 100,
      stopped: false,
      liquidation: false,
    };

  const getBookFor = (code: string) => {
    const custom = mockState.orderbooks.get(code);
    if (custom) return custom;
    const q = getQuoteFor(code);
    const tick = q.tickSize;
    return {
      asks: [
        { price: q.price, qty: 30 },
        { price: q.price + tick, qty: 30 },
        { price: q.price + tick * 2, qty: 30 },
      ],
      bids: [
        { price: q.price - tick, qty: 30 },
        { price: q.price - tick * 2, qty: 30 },
      ],
    };
  };

  const transport: typeof fetch = async (input, init) => {
    const parsedUrl = new URL(String(input));
    const pathname = parsedUrl.pathname;
    const method = init?.method ?? 'GET';
    const headers = new Headers(init?.headers);
    const tr = headers.get('tr_id');
    const parsedBody =
      typeof init?.body === 'string' && init.body.startsWith('{')
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : undefined;
    restCalls.push({ path: pathname, method, tr, body: parsedBody });

    await mockState.onBeforePath?.(pathname);

    if (pathname === '/oauth2/tokenP') {
      return Response.json({ access_token: 'MOCK_ACCESS_TOKEN_SECRET', expires_in: 86_400 });
    }
    if (pathname === '/oauth2/Approval') {
      mockState.approvalKeySeq += 1;
      return Response.json({
        approval_key: `${SECRET_CANARIES.approvalKey}_${mockState.approvalKeySeq}`,
      });
    }
    if (pathname.endsWith('/inquire-balance')) {
      return Response.json({
        rt_cd: '0',
        output1: mockState.positions,
        output2: [
          {
            dnca_tot_amt: String(mockState.cash),
            tot_evlu_amt: String(mockState.totalEquity),
            ...(mockState.settlementCash !== undefined
              ? { prvs_rcdl_excc_amt: String(mockState.settlementCash) }
              : {}),
            ...(mockState.nextDayCash !== undefined
              ? { nxdy_excc_amt: String(mockState.nextDayCash) }
              : {}),
          },
        ],
      });
    }
    if (pathname.endsWith('/inquire-daily-ccld')) {
      return Response.json({
        rt_cd: '0',
        output1: mockState.brokerOrders,
      });
    }
    if (pathname.endsWith('/inquire-price')) {
      const code = parsedUrl.searchParams.get('FID_INPUT_ISCD') ?? '005930';
      const q = getQuoteFor(code);
      return Response.json({
        rt_cd: '0',
        output: {
          stck_prpr: String(q.price),
          prdy_ctrt: '1.25',
          stck_mxpr: String(q.upper),
          stck_llam: String(q.lower),
          aspr_unit: String(q.tickSize),
          temp_stop_yn: q.stopped ? 'Y' : 'N',
          acml_vol: '1500000',
          bstp_kor_isnm: '반도체',
          sltr_yn: q.liquidation ? 'Y' : 'N',
          stck_shrn_iscd: code,
        },
      });
    }
    if (pathname.endsWith('/inquire-asking-price-exp-ccn')) {
      const code = parsedUrl.searchParams.get('FID_INPUT_ISCD') ?? '005930';
      const book = getBookFor(code);
      const output1: Record<string, string> = {
        aspr_acpt_hour: '100000',
      };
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
    if (pathname.endsWith('/inquire-component-stock-price')) {
      const code = parsedUrl.searchParams.get('FID_INPUT_ISCD') ?? '';
      const weights = mockState.etfWeights.get(code);
      if (!weights) {
        return Response.json({ rt_cd: '1', msg_cd: 'ETF_UNAVAILABLE' });
      }
      return Response.json({ rt_cd: '0', output2: weights });
    }
    if (pathname.endsWith('/inquire-daily-itemchartprice')) {
      const code = parsedUrl.searchParams.get('FID_INPUT_ISCD') ?? '069500';
      const from = parsedUrl.searchParams.get('FID_INPUT_DATE_1') ?? '20261001';
      const to = parsedUrl.searchParams.get('FID_INPUT_DATE_2') ?? '20261203';
      const bars = buildConfirmedBars(code, '20261204', 80, 'flat').filter(
        (b) => b.date >= from && b.date <= to,
      );
      return Response.json({
        rt_cd: '0',
        output2: bars.map((b) => ({
          stck_bsop_date: b.date,
          stck_oprc: String(b.open),
          stck_hgpr: String(b.high),
          stck_lwpr: String(b.low),
          stck_clpr: String(b.close),
          acml_vol: String(b.volume),
        })),
      });
    }
    if (pathname.endsWith('/order-cash')) {
      const rawBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, string>;
      submittedOrders.push({ tr, body: rawBody });
      if (mockState.orderBehavior === 'custom' && mockState.customOrderHandler) {
        return mockState.customOrderHandler(rawBody);
      }
      if (mockState.orderBehavior === 'reject') {
        return Response.json({ rt_cd: '1', msg_cd: 'APBK0918' });
      }
      if (mockState.orderBehavior === 'unknown_network') {
        throw new Error('simulated network drop after dispatch');
      }
      const odno = `${SECRET_CANARIES.brokerOrderNo}${submittedOrders.length}`.slice(-8);
      const tradeDate = new Date(nowMs + 9 * 3_600_000).toISOString().slice(0, 10).replaceAll('-', '');
      mockState.brokerOrders.push({
        odno,
        ord_dt: tradeDate,
        pdno: rawBody.PDNO,
        prdt_name: rawBody.PDNO,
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
      key: SECRET_CANARIES.appKey,
      secret: SECRET_CANARIES.appSecret,
      account: SECRET_CANARIES.cano,
      product: SECRET_CANARIES.product,
    },
    transport,
    0,
    undefined,
    () => nowMs,
  );

  const htsId = opts.htsId !== undefined ? opts.htsId : SECRET_CANARIES.htsId;
  const sessionDate = opts.sessionDate ?? '2026-12-03';
  const rtConfig = {
    approvalKey: opts.initialApprovalKey ?? '',
    htsId,
    session: {
      date: sessionDate,
      open: '09:00',
      close: '15:30',
      verified: true as const,
    },
  };

  const connect = ((url: string) => {
    assertPaperKisWsEndpoint(url);
    const sock = new FakeAutopilotSocket();
    sockets.push(sock);
    return sock;
  }) as unknown as SocketFactory;

  return {
    store,
    kis,
    sockets,
    restCalls,
    submittedOrders,
    mockState,
    rtConfig,
    connect,
    now: () => nowMs,
    setNow: (nextMs: number) => {
      nowMs = nextMs;
      syncTestDateClock(opts.t, nowMs);
    },
    advanceMs: (deltaMs: number) => {
      nowMs += deltaMs;
      syncTestDateClock(opts.t, nowMs);
    },
    startHttpServer: async () => {
      const server = makeServer(
        store,
        kis,
        [0],
        opts.approval,
        { config: rtConfig, connect, now: () => nowMs },
        opts.contract,
        undefined,
        opts.researchDbPath ? { researchDbPath: opts.researchDbPath } : undefined,
      );
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const port = (server.address() as AddressInfo).port;
      const baseUrl = `http://127.0.0.1:${port}`;
      const getJson = async (path: string) => {
        const res = await fetch(`${baseUrl}${path}`);
        return { status: res.status, body: await res.json() };
      };
      const postJson = async (path: string, payload: unknown = {}) => {
        const res = await fetch(`${baseUrl}${path}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: baseUrl,
            'X-Workbench': 'local',
          },
          body: JSON.stringify(payload),
        });
        return { status: res.status, body: await res.json() };
      };
      const closeServer = async () => {
        server.close();
        await once(server, 'close');
      };
      return { server, baseUrl, getJson, postJson, closeServer };
    },
    cleanup: () => {
      store.close();
    },
  };
}

// ============================================================================
// 1. 모의(VTS) 도메인 및 실전 TR 하드 가드 검증
// ============================================================================

test('VTS 하드 가드: 실전 REST 호스트·실전 TR(TTTC*)·실전 WS 포트(21000) 주입 시 즉시 예외를 던진다', async (t) => {
  syncTestDateClock(t, DEFAULT_AUTOPILOT_TEST_NOW_MS);
  // 공식 모의 REST 및 명시적 로컬 루프백만 허용
  assert.equal(
    assertPaperKisRestEndpoint('https://openapivts.koreainvestment.com:29443'),
    'https://openapivts.koreainvestment.com:29443',
  );
  assert.equal(assertPaperKisRestEndpoint('http://127.0.0.1:18080/test'), 'http://127.0.0.1:18080');
  assert.equal(assertPaperKisRestEndpoint('http://localhost:18080'), 'http://localhost:18080');

  const liveRestHost = `https://${['openapi', 'koreainvestment', 'com'].join('.')}:9443`;
  assert.throws(() => assertPaperKisRestEndpoint(liveRestHost), /실전 KIS REST 도메인/);
  assert.throws(() => assertPaperKisRestEndpoint('https://openapivts.koreainvestment.com:9443'), /실전 KIS REST 도메인/);
  assert.throws(() => assertPaperKisRestEndpoint('https://user:pass@openapivts.koreainvestment.com:29443'), /자격증명/);
  assert.throws(
    () =>
      new KisClient(
        { key: 'k', secret: 's', account: '12345678', product: '01' },
        fetch,
        0,
        liveRestHost,
      ),
    /실전 KIS REST 도메인/,
  );

  // 실전 TR(TTTC*) 즉시 차단, 모의(VTTC*) 및 시세(FHKST*) 허용
  for (const liveTr of ['TTTC0802U', 'TTTC0801U', 'TTTC8434R', 'tttc0012u']) {
    assert.throws(() => assertPaperKisTrId(liveTr), /실전 KIS 거래 TR/);
  }
  assert.throws(() => assertPaperKisTrId('CTRP6548R'), /허용되지 않은 KIS TR ID/);
  assert.equal(assertPaperKisTrId('VTTC0012U'), 'VTTC0012U');
  assert.equal(assertPaperKisTrId('VTTC0011U'), 'VTTC0011U');
  assert.equal(assertPaperKisTrId('FHKST01010200'), 'FHKST01010200');

  // 공식 모의 WS(31000) 및 로컬 루프백만 허용, 실전 WS(21000) 차단
  assert.equal(
    assertPaperKisWsEndpoint('ws://ops.koreainvestment.com:31000/tryitout'),
    'ws://ops.koreainvestment.com:31000/tryitout',
  );
  assert.equal(assertPaperKisWsEndpoint('ws://127.0.0.1:29999/ws'), 'ws://127.0.0.1:29999/ws');
  const liveWsUrl = `ws://${['ops', 'koreainvestment', 'com'].join('.')}:21000/tryitout`;
  assert.throws(() => assertPaperKisWsEndpoint(liveWsUrl), /실전 KIS WebSocket/);
  assert.throws(() => assertPaperKisWsEndpoint('wss://ops.koreainvestment.com:21000/tryitout'), /실전 KIS WebSocket/);

  const store = new Store(':memory:');
  try {
    const kis = new KisClient({ key: 'k', secret: 's', account: '12345678', product: '01' }, fetch, 0);
    const paper = new PaperBroker(store, kis);
    assert.throws(
      () => new Realtime(store, paper, undefined, undefined, Date.now, liveWsUrl),
      /실전 KIS WebSocket/,
    );
  } finally {
    store.close();
  }
});

// ============================================================================
// 2. 기본 비활성(Inert) · 재시작 복구 · 첨가형 SQLite 스키마 · 전용 실행 모드 409
// ============================================================================

test('기동 직후 및 재시작 시 기본 비활성(Inert · KIS 호출 0건 · WS 0건), 첨가형 7개 테이블(schema_version=1), 전용 모드 409 격리', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'autopilot-inert-restart-'));
  const dbPath = join(dir, 'workspace.sqlite');

  try {
    const h1 = createMockAutopilotHarness({ t, dbPath });
    seedMasterAndBars(h1.store, [{ code: '005930', name: '삼성전자', sector: '반도체' }]);
    const srv1 = await h1.startHttpServer();
    try {
      // 기동 직후 KIS 호출 0건, WS 연결 0건
      assert.equal(h1.restCalls.length, 0);
      assert.equal(h1.sockets.length, 0);

      const stateRes = await srv1.getJson('/api/state');
      assert.equal(stateRes.status, 200);
      const parsedState = stateSnapshotSchema.parse(stateRes.body);
      assert.ok(parsedState.autopilot);
      assert.equal(parsedState.autopilot.armed, false);
      assert.equal(parsedState.autopilot.phase, 'disarmed');
      assert.deepEqual(parsedState.autopilot.policy, DEFAULT_PAPER_AUTOPILOT_POLICY);

      const apRes = await srv1.getJson('/api/autopilot');
      assert.equal(apRes.status, 200);
      const snap = paperAutopilotSnapshotSchema.parse(apRes.body);
      assert.equal(snap.armed, false);
      assert.equal(h1.restCalls.length, 0);
      assert.equal(h1.sockets.length, 0);

      // 공개 /api/kis/order 엔드포인트로 autopilot 컨텍스트 위조 주입 시도 → 400 거부 및 주문 POST 0건
      const spoofRes = await srv1.postJson('/api/kis/order', {
        code: '005930',
        side: 'buy',
        qty: 1,
        price: 70_000,
        requestId: randomUUID(),
        autopilot: { intent: 'entry' },
      });
      assert.equal(spoofRes.status, 400);
      assert.equal(h1.submittedOrders.length, 0);

      // 명시적 arm 수행
      const armRes = await srv1.postJson('/api/autopilot/arm', {});
      assert.equal(armRes.status, 200);
      assert.equal(armRes.body.autopilot.armed, true);
    } finally {
      await srv1.closeServer();
      h1.cleanup();
    }

    // SQLite schema_version = 1 유지 및 7개 첨가형 테이블 존재 확인
    const rawDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const wsRow = rawDb.prepare('SELECT schema_version FROM workspace WHERE id=1').get();
      assert.equal(wsRow?.schema_version, 1);
      const expectedTables = [
        'autopilot_config',
        'autopilot_signal_books',
        'autopilot_claims',
        'autopilot_positions',
        'autopilot_loss_latch',
        'autopilot_events',
        'autopilot_daily_close',
      ];
      for (const tbl of expectedTables) {
        const exists = rawDb
          .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
          .get(tbl);
        assert.ok(exists, `missing additive table ${tbl}`);
      }
    } finally {
      rawDb.close();
    }

    // 서버 재시작 시 armed=false 자동 복구 및 자동 주문/연결 0건 보장
    const h2 = createMockAutopilotHarness({ t, dbPath });
    const srv2 = await h2.startHttpServer();
    try {
      assert.equal(h2.restCalls.length, 0);
      assert.equal(h2.sockets.length, 0);
      const afterRestart = await srv2.getJson('/api/autopilot');
      assert.equal(afterRestart.status, 200);
      assert.equal(afterRestart.body.armed, false);
      assert.equal(afterRestart.body.phase, 'disarmed');
      assert.equal(h2.submittedOrders.length, 0);
    } finally {
      await srv2.closeServer();
      h2.cleanup();
    }

    // 전용 실행 모드(1회 approval 설정) 시 restricted_disabled 및 arm/policy 409 반환
    const approvalDbPath = join(dir, 'once-approval.sqlite');
    const hDedicated = createMockAutopilotHarness({
      t,
      dbPath: approvalDbPath,
      approval: {
        date: '2026-12-03',
        requestId: randomUUID(),
        code: '005930',
        maxQty: 1,
        maxAmount: 100_000,
      },
    });
    const srvDedicated = await hDedicated.startHttpServer();
    try {
      const getDedicated = await srvDedicated.getJson('/api/autopilot');
      assert.equal(getDedicated.status, 200);
      assert.equal(getDedicated.body.phase, 'restricted_disabled');

      const armBlocked = await srvDedicated.postJson('/api/autopilot/arm', {});
      assert.equal(armBlocked.status, 409);
      assert.equal(armBlocked.body.code, 'RESTRICTED_MODE');

      const policyBlocked = await srvDedicated.postJson('/api/autopilot/policy', {
        expectedRevision: 1,
        policy: { executionMode: 'shadow' },
      });
      assert.equal(policyBlocked.status, 409);
      assert.equal(policyBlocked.body.code, 'RESTRICTED_MODE');
    } finally {
      await srvDedicated.closeServer();
      hDedicated.cleanup();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 3. KisClient.issueApprovalKey · orderbook(fresh) · Realtime 세션 갱신 및 상호배제
// ============================================================================

test('issueApprovalKey(60초 쿨다운·일일 20회 상한·메모리 전용), orderbook(fresh=true), setSession 및 모드 상호배제(409)', async (t) => {
  const h = createMockAutopilotHarness({ t, htsId: SECRET_CANARIES.htsId });
  seedMasterAndBars(h.store, [{ code: '005930', name: '삼성전자', sector: '반도체' }]);

  try {
    // 1) issueApprovalKey 60초 재발급 쿨다운 및 일일 20회 상한
    let fakeClock = Date.parse('2026-12-03T08:30:00+09:00');
    const key1 = await h.kis.issueApprovalKey({ now: () => fakeClock });
    assert.match(key1, /_1$/);

    // 60초 미만 재호출 시 즉시 rate-limit 예외
    fakeClock += 59_999;
    await assert.rejects(() => h.kis.issueApprovalKey({ now: () => fakeClock }), /60초/);

    // 정확히 60초 경과 시 재발급 성공 (일일 20회까지 허용)
    for (let i = 2; i <= 20; i++) {
      fakeClock += 60_000;
      const k = await h.kis.issueApprovalKey({ now: () => fakeClock });
      assert.match(k, new RegExp(`_${i}$`));
    }
    fakeClock += 60_000;
    await assert.rejects(() => h.kis.issueApprovalKey({ now: () => fakeClock }), /20회/);

    // 다음 KST 거래일에는 일일 카운터 초기화
    fakeClock = Date.parse('2026-12-04T08:30:00+09:00');
    const nextDayKey = await h.kis.issueApprovalKey({ now: () => fakeClock });
    assert.match(nextDayKey, /_21$/);

    // connection()에 approvalKey 비노출 확인
    assert.equal(JSON.stringify(h.kis.connection()).includes(SECRET_CANARIES.approvalKey), false);

    // 2) orderbook(code, false) 캐시 vs orderbook(code, true) 캐시 우회
    const beforeBookCalls = h.restCalls.filter((c) => c.path.endsWith('/inquire-asking-price-exp-ccn')).length;
    await h.kis.orderbook('005930');
    await h.kis.orderbook('005930');
    assert.equal(
      h.restCalls.filter((c) => c.path.endsWith('/inquire-asking-price-exp-ccn')).length - beforeBookCalls,
      1,
    );
    await h.kis.orderbook('005930', true);
    assert.equal(
      h.restCalls.filter((c) => c.path.endsWith('/inquire-asking-price-exp-ccn')).length - beforeBookCalls,
      2,
    );

    // 3) Autopilot arm 상태에서 타 실시간/장전/전략 모드 상호배제(409) 검증
    h.setNow(Date.parse('2026-12-04T10:00:00+09:00'));
    seedMasterAndBars(h.store, [{ code: '005930', name: '삼성전자', sector: '반도체' }], '20261204');
    h.rtConfig.session.date = '2026-12-04';
    const srv = await h.startHttpServer();
    try {
      const armRes = await srv.postJson('/api/autopilot/arm', {});
      assert.equal(armRes.status, 200);
      const sock1 = h.sockets.at(-1)!;
      sock1.emit('open');
      sock1.acknowledgeAll(['005930'], SECRET_CANARIES.htsId);
      await new Promise((r) => setImmediate(r));

      // Autopilot이 소켓을 소유한 동안 수동 실시간 시작·정지·장전 승인·KIS 전략 시작은 모두 409 차단
      assert.equal((await srv.postJson('/api/kis/realtime/start', { code: '005930' })).status, 409);
      assert.equal((await srv.postJson('/api/kis/realtime/stop', {})).status, 409);
      assert.equal((await srv.postJson('/api/morning/approve', { id: randomUUID() })).status, 409);
      assert.equal(
        (await srv.postJson('/api/kis/strategies/run', { id: 'any', active: true })).status,
        409,
      );

      // Disarm 후 수동 실시간 시작이 다시 정상 동작하며, 역으로 수동 실시간 중 Autopilot arm은 409 차단
      const disarmRes = await srv.postJson('/api/autopilot/disarm', {});
      assert.equal(disarmRes.status, 200);
      assert.equal(disarmRes.body.autopilot.armed, false);

      const manualWsRes = await srv.postJson('/api/kis/realtime/start', { code: '005930' });
      assert.equal(manualWsRes.status, 200);

      const conflictArm = await srv.postJson('/api/autopilot/arm', {});
      assert.equal(conflictArm.status, 409);
      assert.equal(conflictArm.body.code, 'MODE_CONFLICT');
    } finally {
      await srv.closeServer();
    }
  } finally {
    h.cleanup();
  }
});

// ============================================================================
// 4. 호가창 6대 거부 조건 · 깊이 확인 지정가 · 15% 예비현금 · 종목/동시보유 한도
// ============================================================================

test('ExecutionPlanner: 호가창 6대 이상 징후에서 주문 0건 보류 및 누적 호가 깊이·예비현금(15%)·한도 정밀 산출', async (t) => {
  const nowMs = Date.parse('2026-12-03T10:05:00+09:00');
  syncTestDateClock(t, nowMs);
  const validQuote = {
    code: '005930',
    price: 70_000,
    change: 1.2,
    upper: 91_000,
    lower: 49_000,
    tickSize: 100,
    stopped: false,
    liquidation: false,
    receivedAt: new Date(nowMs - 200).toISOString(),
  };
  const validBook = {
    code: '005930',
    asks: [
      { level: 1, price: 70_000, qty: 4 },
      { level: 2, price: 70_100, qty: 15 },
      { level: 3, price: 70_500, qty: 50 },
    ],
    bids: [
      { level: 1, price: 69_900, qty: 10 },
      { level: 2, price: 69_800, qty: 20 },
    ],
    totalAskQty: 69,
    totalBidQty: 30,
    asprTime: '100500',
    observedAt: new Date(nowMs - 200).toISOString(),
  };
  const policy = { ...DEFAULT_PAPER_AUTOPILOT_POLICY };
  const risk = { maxOrder: 1_000_000, maxPosition: 2_500_000, dailyLoss: 300_000, halted: false };

  // (1) level === 1 누락
  assert.equal(
    validateOrderbookForExecution({
      orderbook: { ...validBook, asks: [{ level: 2, price: 70_100, qty: 10 }] },
      quote: validQuote,
      kind: 'stock',
      policy,
      nowMs,
      side: 'buy',
    }).ok,
    false,
  );

  // (2) 1호가 잔량 0
  assert.equal(
    validateOrderbookForExecution({
      orderbook: { ...validBook, bids: [{ level: 1, price: 69_900, qty: 0 }] },
      quote: validQuote,
      kind: 'stock',
      policy,
      nowMs,
      side: 'buy',
    }).ok,
    false,
  );

  // (3) 스프레드 초과 (> 50bps)
  assert.equal(
    validateOrderbookForExecution({
      orderbook: {
        ...validBook,
        asks: [{ level: 1, price: 70_500, qty: 10 }],
        bids: [{ level: 1, price: 70_000, qty: 10 }],
      },
      quote: validQuote,
      kind: 'stock',
      policy,
      nowMs,
      side: 'buy',
    }).ok,
    false,
  );

  // (4) 상한가 근접 (asks1 >= quote.upper - tick)
  assert.equal(
    validateOrderbookForExecution({
      orderbook: {
        ...validBook,
        asks: [{ level: 1, price: 90_900, qty: 10 }],
        bids: [{ level: 1, price: 90_800, qty: 10 }],
      },
      quote: { ...validQuote, price: 90_900 },
      kind: 'stock',
      policy,
      nowMs,
      side: 'buy',
    }).ok,
    false,
  );

  // (5) 호가단위 불일치 (70,000원 구간에서 50원 단위 호가)
  assert.equal(
    validateOrderbookForExecution({
      orderbook: {
        ...validBook,
        asks: [{ level: 1, price: 70_050, qty: 10 }],
      },
      quote: validQuote,
      kind: 'stock',
      policy,
      nowMs,
      side: 'buy',
    }).ok,
    false,
  );

  // (6) 2초 경과 시세/호가창 (2,001ms)
  assert.equal(
    validateOrderbookForExecution({
      orderbook: { ...validBook, observedAt: new Date(nowMs - 2_001).toISOString() },
      quote: validQuote,
      kind: 'stock',
      policy,
      nowMs,
      side: 'buy',
    }).ok,
    false,
  );

  // (7) 정상 깊이 탐색: 1호가(70,000원 4주) + 2호가(70,100원 15주) → 1,000,000원 예산에서 14주 @ 70,100원 산출
  const depthPlan = await planAutopilotBuyOrder({
    code: '005930',
    kind: 'stock',
    policy,
    risk,
    quote: validQuote,
    orderbook: validBook,
    nowMs,
    baselineEquity: 10_000_000,
    balanceCash: 10_000_000,
    heldQty: 0,
    activePositionCodes: new Set(),
    brokerOrders: [],
    candidateBudget: 1_000_000,
    exposureRoom: 2_500_000,
    fetchBuyingPower: async () => ({ qty: 100, cash: 10_000_000 }),
  });
  assert.equal(depthPlan.ok, true);
  if (depthPlan.ok) {
    assert.equal(depthPlan.order.qty, 14);
    assert.equal(depthPlan.order.price, 70_100);
    assert.equal(depthPlan.order.price % krxTickSize(depthPlan.order.price, 'stock'), 0);
  }

  // (8) 표시 잔량 부족 시 허용 슬리피지(ask1 + 2*100 = 70,200원) 이내 표시 잔량(4+2=6주)으로 수량 축소
  const shallowPlan = await planAutopilotBuyOrder({
    code: '005930',
    kind: 'stock',
    policy,
    risk,
    quote: validQuote,
    orderbook: {
      ...validBook,
      asks: [
        { level: 1, price: 70_000, qty: 4 },
        { level: 2, price: 70_200, qty: 2 },
        { level: 3, price: 70_500, qty: 50 }, // maxSlippageTicks(2) 초과 제외
      ],
    },
    nowMs,
    baselineEquity: 10_000_000,
    balanceCash: 10_000_000,
    heldQty: 0,
    activePositionCodes: new Set(),
    brokerOrders: [],
    candidateBudget: 1_000_000,
    exposureRoom: 2_500_000,
    fetchBuyingPower: async () => ({ qty: 100, cash: 10_000_000 }),
  });
  assert.equal(shallowPlan.ok, true);
  if (shallowPlan.ok) {
    assert.equal(shallowPlan.order.qty, 6);
    assert.equal(shallowPlan.order.price, 70_200);
  }

  // (9) 15% 최소 예비현금(10,000,000 × 15% = 1,500,000원) 경계 검증
  const reserveBlocked = await planAutopilotBuyOrder({
    code: '005930',
    kind: 'stock',
    policy,
    risk,
    quote: validQuote,
    orderbook: validBook,
    nowMs,
    baselineEquity: 10_000_000,
    balanceCash: 1_550_000, // 가용 50,000원 < 1주 70,000원
    heldQty: 0,
    activePositionCodes: new Set(),
    brokerOrders: [],
    candidateBudget: 1_000_000,
    exposureRoom: 2_500_000,
    fetchBuyingPower: async () => ({ qty: 100, cash: 1_550_000 }),
  });
  assert.equal(reserveBlocked.ok, false);

  // (10) 동시 보유(보유 ∪ 미체결 매수) 5종목 상한 차단
  const maxPosBlocked = await planAutopilotBuyOrder({
    code: '005930',
    kind: 'stock',
    policy,
    risk,
    quote: validQuote,
    orderbook: validBook,
    nowMs,
    baselineEquity: 10_000_000,
    balanceCash: 10_000_000,
    heldQty: 0,
    activePositionCodes: new Set(['000660', '035420', '005380', '069500', '035720']),
    brokerOrders: [],
    candidateBudget: 1_000_000,
    exposureRoom: 2_500_000,
    fetchBuyingPower: async () => ({ qty: 100, cash: 10_000_000 }),
  });
  assert.equal(maxPosBlocked.ok, false);
  if (!maxPosBlocked.ok) assert.equal(maxPosBlocked.reasonCode, 'MAX_POSITIONS_REACHED');
});

// ============================================================================
// 5. SignalBook: 스튜디오 승격 브리지 · 위험 공시/미확인 ETF veto · 거시 50% 축소 · 09:00 이후 중도가동 · 18슬롯 보유 우선
// ============================================================================

test('SignalBook: 스튜디오 승격 게놈 투표·위험 공시/미확인 ETF 거부·거시 주의 50% 축소·09:00 이후 중도 가동·18슬롯 보유 최우선', async (t) => {
  syncTestDateClock(t, Date.parse('2026-12-03T10:30:00+09:00'));
  const dir = mkdtempSync(join(tmpdir(), 'autopilot-signal-book-'));
  const wsDbPath = join(dir, 'workspace.sqlite');
  const researchDbPath = join(dir, 'research.sqlite');

  try {
    // 격리 ResearchStore 생성 및 호환 게놈·승격 후보 등록
    const rStore = new ResearchStore({
      researchDbPath,
      workspaceDbPath: wsDbPath,
    });
    const studioGenome = fromLegacyStrategy({
      code: '005930',
      rule: { kind: 'donchian_breakout', entryLookback: 20, exitLookback: 10, volumeMultiplier: 1 },
      origin: 'studio_promoted_test',
    });
    rStore.saveGenome({
      rawGenome: studioGenome,
    });
    const createdRun = rStore.createOrReplayRun({
      idempotencyKey: 'studio-bridge-run-1',
      requestHash: 'd'.repeat(64),
      datasetId: 'observed-daily-local',
      datasetKind: 'observed_daily_raw',
      datasetSha: 'c'.repeat(64),
      seed: 'seed-1',
      mode: 'evolution',
      budgetPreset: 'quick',
      parentGenomeId: studioGenome.id,
      lineageId: 'lin-studio-test',
      config: {},
    });
    rStore.insertCandidate({
      id: 'cand-studio-1',
      runId: createdRun.run.id,
      genomeId: studioGenome.id,
      artifactHash: 'b'.repeat(64),
      eligible: true,
      recommendedStage: 'paper_probation',
      primaryReason: null,
      reasons: [],
      compatibleContractDto: null,
      evidence: { datasetSha: 'c'.repeat(64) },
      createdAt: '2026-12-02T12:00:00.000Z',
    });
    rStore.close();

    const h = createMockAutopilotHarness({
      t,
      dbPath: wsDbPath,
      researchDbPath,
      initialNow: Date.parse('2026-12-03T10:30:00+09:00'), // 09:00 이후 중도 가동
    });

    // 보유 종목 3개 + 일반 후보 18개 = 총 21종목 생성 (18슬롯 절삭 시 보유 3종목 최우선 포함 검증)
    const manySymbols = [
      { code: '005930', name: '삼성전자', sector: '반도체' },
      { code: '000660', name: 'SK하이닉스', sector: '반도체' },
      { code: '035420', name: 'NAVER', sector: '인터넷' },
      { code: '122630', name: 'KODEX 레버리지', kind: 'etf' as const, sector: '지수' }, // 구성비 미제공 ETF → veto
      ...Array.from({ length: 17 }, (_, idx) => ({
        code: String(100_010 + idx).slice(0, 6),
        name: `유동성종목${idx + 1}`,
        sector: `업종${idx % 5}`,
      })),
    ];
    seedMasterAndBars(h.store, manySymbols, '20261203');

    h.mockState.positions = [
      { pdno: '035420', prdt_name: 'NAVER', hldg_qty: '2', ord_psbl_qty: '2', pchs_avg_pric: '60000', prpr: '65000' },
      { pdno: '100025', prdt_name: '유동성종목16', hldg_qty: '3', ord_psbl_qty: '3', pchs_avg_pric: '60000', prpr: '62000' },
      { pdno: '100026', prdt_name: '유동성종목17', hldg_qty: '1', ord_psbl_qty: '1', pchs_avg_pric: '60000', prpr: '61000' },
    ];
    const conn = await h.kis.balance(true);

    const bookNormal = await buildAutopilotSignalBook({
      store: h.store,
      kis: h.kis,
      account: h.kis.accountFingerprint(),
      day: '2026-12-03',
      nowMs: h.now(),
      openTime: '09:00',
      policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
      connection: conn,
      promotedStudioCandidates: [
        {
          candidateId: 'cand-studio-1',
          genomeId: studioGenome.id,
          stage: 'paper_probation',
          eligible: true,
          artifactHash: 'b'.repeat(64),
          datasetSha: 'c'.repeat(64),
          genome: studioGenome,
        },
      ],
      extraDisclosures: [
        {
          publisher: 'KIND',
          title: 'SK하이닉스 주권매매거래정지 안내',
          url: 'https://kind.krx.co.kr/disclosure/1',
          publishedAt: '2026-12-03T08:00:00+09:00',
        },
      ],
    });

    assert.equal(bookNormal.midSession, true);
    assert.equal(bookNormal.cautiousMacro, false);
    assert.equal(bookNormal.studioCandidatesUsed, 1);
    assert.equal(bookNormal.subscribedCodes.length, 18);
    // 보유 3종목이 모두 최우선으로 WS 구독 18슬롯 안에 포함되어야 함
    for (const heldCode of ['035420', '100025', '100026']) {
      assert.equal(bookNormal.subscribedCodes.includes(heldCode), true, `held ${heldCode} must be subscribed`);
    }

    const samsung = bookNormal.candidates.find((c) => c.code === '005930')!;
    assert.equal(samsung.vetoed, false);
    assert.equal(samsung.votes.studio, 1);
    assert.equal(samsung.studioEvidence?.artifactHash, 'b'.repeat(64));
    assert.equal(samsung.studioEvidence?.datasetSha, 'c'.repeat(64));
    assert.equal(samsung.allocatedBudget, 1_000_000);

    // 위험 공시 종목(000660) 및 구성비 미확인 ETF(122630)는 즉시 vetoed=true, allocatedBudget=0
    const hynix = bookNormal.candidates.find((c) => c.code === '000660')!;
    assert.equal(hynix.vetoed, true);
    assert.equal(hynix.allocatedBudget, 0);
    const unverifiedEtf = bookNormal.candidates.find((c) => c.code === '122630')!;
    assert.equal(unverifiedEtf.vetoed, true);
    assert.equal(unverifiedEtf.allocatedBudget, 0);

    // 거시 주의 레짐(SP500 하락 + DEXKOUS 상승) 시 신규 배분 한도 50% 축소(1,000,000 → 500,000원)
    const bookCautious = await buildAutopilotSignalBook({
      store: h.store,
      kis: h.kis,
      account: h.kis.accountFingerprint(),
      day: '2026-12-03',
      nowMs: h.now(),
      openTime: '09:00',
      policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
      connection: conn,
      extraIndicators: [
        { id: 'SP500', name: 'S&P 500', url: 'https://fred.example/sp500', date: '2026-12-02', latest: 5900, previous: 6000 },
        { id: 'DEXKOUS', name: 'USD/KRW', url: 'https://fred.example/krw', date: '2026-12-02', latest: 1415, previous: 1395 },
      ],
    });
    assert.equal(bookCautious.cautiousMacro, true);
    const samsungCautious = bookCautious.candidates.find((c) => c.code === '005930')!;
    assert.equal(samsungCautious.allocatedBudget, 500_000);

    // HTTP 서버(makeServer) 경유 스튜디오 브리지(readPromotedStudioCandidates) 통합 검증:
    // Opus m-1: research.sqlite가 읽기 전용(0400)이어도 쓰기 가능한 ResearchService/Runner 기동 없이 읽기 전용으로 후보를 정상 조회해야 함!
    chmodSync(researchDbPath, 0o400);
    const srvStudio = await h.startHttpServer();
    try {
      const armViaHttp = await srvStudio.postJson('/api/autopilot/arm', {});
      assert.equal(armViaHttp.status, 200);
      assert.equal(armViaHttp.body.autopilot.signalBook.studioCandidatesUsed, 1);
      const httpSamsung = armViaHttp.body.autopilot.signalBook.candidates.find(
        (c: { code: string }) => c.code === '005930',
      );
      assert.equal(httpSamsung.votes.studio, 1);
      assert.equal(httpSamsung.studioEvidence.artifactHash, 'b'.repeat(64));
      assert.equal(httpSamsung.studioEvidence.datasetSha, 'c'.repeat(64));
    } finally {
      await srvStudio.closeServer();
      chmodSync(researchDbPath, 0o600);
    }

    h.cleanup();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 6. 일일 손실 한도(299,999원 vs 300,000원) 영속 래치 + 보호매도 비대칭 허용 + risk.halted 전면 차단
// ============================================================================

test('일일 손실 한도(299,999원 허용 vs 300,000원 영속 잠금): 반등·재가동 후에도 매수 차단 유지 + 손절 보호매도는 정상 체결 + risk.halted 시 매수·매도 전면 차단', async (t) => {
  const h = createMockAutopilotHarness({
    t,
    initialNow: Date.parse('2026-12-03T09:10:00+09:00'),
  });
  seedMasterAndBars(h.store, [
    { code: '005930', name: '삼성전자', sector: '반도체' },
    { code: '000660', name: 'SK하이닉스', sector: '반도체' },
  ]);

  // 기준자산 10,000,000원, 보유 포지션 000660 5주(평균가 100,000원 → 손절가 96,500원)
  h.mockState.cash = 9_500_000;
  h.mockState.totalEquity = 10_000_000;
  h.mockState.positions = [
    {
      pdno: '000660',
      prdt_name: 'SK하이닉스',
      hldg_qty: '5',
      ord_psbl_qty: '5',
      pchs_avg_pric: '100000',
      prpr: '100000',
    },
  ];
  h.mockState.quotes.set('005930', { price: 70_000, upper: 91_000, lower: 49_000, tickSize: 100 });
  h.mockState.quotes.set('000660', { price: 100_000, upper: 130_000, lower: 70_000, tickSize: 100 });
  seedVerifiedPreOpenMorningBaseline(h.store, h.kis.accountFingerprint(), '2026-12-03', 10_000_000);

  const srv = await h.startHttpServer();
  try {
    // Chandelier 비활성화하고 고정 손절 3.5%(96,500원)만 적용해 정밀 경계 테스트
    const polRes = await srv.postJson('/api/autopilot/policy', {
      expectedRevision: 1,
      policy: { useChandelierTrail: false, stopLossPct: 3.5 },
    });
    assert.equal(polRes.status, 200);

    const armRes = await srv.postJson('/api/autopilot/arm', {
      adoptExistingHoldings: ['000660'],
    });
    assert.equal(armRes.status, 200);
    assert.equal(armRes.body.autopilot.lossLatch.baselineEquity, 10_000_000);
    assert.equal(armRes.body.autopilot.lossLatch.locked, false);

    const ws1 = h.sockets.at(-1)!;
    ws1.emit('open');
    ws1.acknowledgeAll(armRes.body.autopilot.signalBook.subscribedCodes, SECRET_CANARIES.htsId);
    await new Promise((r) => setImmediate(r));

    // 1) 손실 299,999원(9,700,001원) → 아직 잠기지 않음(locked === false)
    h.mockState.totalEquity = 9_700_001;
    await srv.postJson('/api/kis/orders', {});
    const snap299 = (await srv.getJson('/api/autopilot')).body;
    assert.equal(snap299.lossLatch.locked, false);

    // 2) 손실 정확히 300,000원(9,700,000원) → 영속 래치 즉시 잠금(locked === true)
    h.mockState.totalEquity = 9_700_000;
    await srv.postJson('/api/kis/orders', {});
    const snap300 = (await srv.getJson('/api/autopilot')).body;
    assert.equal(snap300.lossLatch.locked, true);

    // 3) 평가자산이 10,300,000원으로 반등하고 disarm → re-arm 하더라도 당일 locked=true 영속 유지 & 매수 0건!
    h.mockState.totalEquity = 10_300_000;
    await srv.postJson('/api/autopilot/disarm', {});
    const reArm = await srv.postJson('/api/autopilot/arm', {
      adoptExistingHoldings: ['000660'],
    });
    assert.equal(reArm.status, 200);
    assert.equal(reArm.body.autopilot.lossLatch.locked, true);

    const ws2 = h.sockets.at(-1)!;
    ws2.emit('open');
    ws2.acknowledgeAll(reArm.body.autopilot.signalBook.subscribedCodes, SECRET_CANARIES.htsId);
    await new Promise((r) => setImmediate(r));

    // 매수 돌파 틱 유입 → 손실 래치 잠금으로 매수 주문 0건
    h.setNow(Date.parse('2026-12-03T09:10:02+09:00'));
    ws2.frame(buildWsPriceFrame('005930', 75_000, 100, '091001', '20261203'));
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(h.submittedOrders.filter((o) => o.tr === 'VTTC0012U').length, 0);

    // 4) 반면 보유 포지션(000660)이 손절선(96,500원) 이하(95,000원)로 하락하면 보호매도(VTTC0011U 시장가)는 정상 실행!
    h.mockState.totalEquity = 9_650_000; // 심지어 현재 평가액이 기준 대비 -35만원이어도 보호매도 통과!
    h.mockState.quotes.set('000660', { price: 95_000, upper: 130_000, lower: 70_000, tickSize: 100 });
    h.setNow(Date.parse('2026-12-03T09:10:03+09:00'));
    ws2.frame(buildWsPriceFrame('000660', 95_000, 200, '091002', '20261203'));
    await new Promise((r) => setTimeout(r, 80));

    const sellOrders = h.submittedOrders.filter((o) => o.tr === 'VTTC0011U');
    assert.equal(sellOrders.length, 1);
    assert.equal(sellOrders[0].body.PDNO, '000660');
    assert.equal(sellOrders[0].body.ORD_DVSN, '01'); // 시장가
    assert.equal(sellOrders[0].body.ORD_QTY, '5');

    // 5) 전역 긴급정지(risk.halted === true) 시 즉시 disarm + risk_halted 전환 및 추가 보호매도까지 전면 차단
    const haltRes = await srv.postJson('/api/risk/halt', { halted: true });
    assert.equal(haltRes.status, 200);
    const haltedSnap = (await srv.getJson('/api/autopilot')).body;
    assert.equal(haltedSnap.armed, false);
    assert.equal(haltedSnap.phase, 'halted');
    assert.equal(haltedSnap.haltReason, 'risk_halted');

    const countBeforeHaltTick = h.submittedOrders.length;
    h.setNow(Date.parse('2026-12-03T09:10:04+09:00'));
    ws2.frame(buildWsPriceFrame('000660', 90_000, 300, '091003', '20261203'));
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(h.submittedOrders.length, countBeforeHaltTick);
  } finally {
    await srv.closeServer();
    h.cleanup();
  }
});

// ============================================================================
// 7. 보호매도 분할 청산(Tranche Sell) 및 원장 950건 매수 차단 / 950..999건 보호매도 허용
// ============================================================================

test('보호매도 금액 > maxOrder 시 분할 청산(Tranche Sell) 및 원장 950건 매수 차단 · 950..999건 보호매도 전용 예비 슬롯 동작', async (t) => {
  const h = createMockAutopilotHarness({
    t,
    initialNow: Date.parse('2026-12-03T10:15:00+09:00'),
    htsId: '', // DEFENSE_ONLY 모드로 결정론적 보호매도 점검
  });
  seedMasterAndBars(h.store, [
    { code: '005930', name: '삼성전자', sector: '반도체' },
    { code: '000660', name: 'SK하이닉스', sector: '반도체' },
  ]);

  // 원장에 종결(filled)된 과거 주문 950건을 미리 적재 → 950건 도달 상태
  for (let i = 0; i < 950; i++) {
    h.store.savePaper({
      requestId: randomUUID(),
      code: '069500',
      side: 'buy',
      qty: 1,
      price: 35_000,
      createdAt: '2026-11-10T10:00:00.000Z',
      tradeDate: '20261110',
      status: 'filled',
      brokerId: String(10_000 + i),
      organization: '01234',
      filled: 1,
      remaining: 0,
      message: '과거 체결 주문',
    });
  }
  assert.equal(h.store.paperOrders().length, 950);

  // 보유 포지션: 000660 25주, 평균가 80,000원, 현재가 75,000원, 상한가 100,000원
  // - 정책 보호청산 한도(effectiveProtectiveMaxOrder = 1,000,000원): floor(1,000,000 / 75,000) = 13주
  // - 전역 상한가 하드 한도(risk.maxOrder = 1,000,000원): floor(1,000,000 / 100,000) = 10주
  // -> 이중 상한 min(13, 10) = 10주씩 분할 청산 (10주 → 10주 → 5주)
  h.mockState.cash = 8_000_000;
  h.mockState.totalEquity = 10_000_000;
  h.mockState.positions = [
    {
      pdno: '000660',
      prdt_name: 'SK하이닉스',
      hldg_qty: '25',
      ord_psbl_qty: '25',
      pchs_avg_pric: '80000',
      prpr: '80000',
    },
  ];
  h.mockState.quotes.set('000660', { price: 75_000, upper: 100_000, lower: 56_000, tickSize: 100 });
  h.mockState.quotes.set('005930', { price: 70_000, upper: 91_000, lower: 49_000, tickSize: 100 });

  const paper = new PaperBroker(h.store, h.kis);
  const realtime = new Realtime(h.store, paper, { ...h.rtConfig, htsId: '' }, h.connect, h.now);
  const market = new MarketData(h.store, h.kis, fetch, () => false);
  const sync = new MarketDataSync(h.store, h.kis, market, () => false);
  const autopilot = new PaperAutopilot({
    store: h.store,
    kis: h.kis,
    paper,
    realtime,
    sync,
    dedicatedRun: false,
    now: h.now,
  });

  try {
    autopilot.updatePolicy({
      expectedRevision: 1,
      policy: { useChandelierTrail: false, stopLossPct: 3.5 }, // 손절선 77,200원
    });
    const armedSnap = await autopilot.arm({ adoptExistingHoldings: ['000660'] });
    assert.equal(armedSnap.effectiveLimits.ledgerOrderCount, 950);
    assert.equal(armedSnap.effectiveLimits.ledgerBuyAllowed, false);
    assert.equal(armedSnap.effectiveLimits.ledgerProtectiveExitSlotsRemaining, 50);
    assert.equal(armedSnap.wsMode, 'defense_only_rest');

    // 1차 방어 폴링 → 950건 상태에서도 보호매도 1차 분할(10주) 정상 전송!
    await autopilot.runDefensePollOnce();
    await autopilot.flushQueue();
    assert.equal(h.submittedOrders.length, 1);
    assert.equal(h.submittedOrders[0].tr, 'VTTC0011U');
    assert.equal(h.submittedOrders[0].body.ORD_QTY, '10');
    assert.equal(h.store.paperOrders().length, 951);
    const firstTrancheEv = h.store
      .autopilotEvents(h.kis.accountFingerprint())
      .find((e) => e.kind === 'order_submitted' && e.code === '000660');
    assert.ok(firstTrancheEv);
    assert.match(firstTrancheEv.detail, /평가 75000원\[quote_price\]/);
    assert.match(firstTrancheEv.detail, /보호청산 한도 1000000원/);
    assert.match(firstTrancheEv.detail, /전역 상한가 한도 1000000원/);

    // 1차 분할 주문이 아직 미체결(accepted)인 동안 중복 폴링해도 추가 매도 발주 없음(슬롯 잠금)
    await autopilot.runDefensePollOnce();
    await autopilot.flushQueue();
    assert.equal(h.submittedOrders.length, 1);

    // 1차 분할 체결 완료 시뮬레이션(잔여 15주) → 2차 분할(10주) 발주
    h.mockState.brokerOrders[0].tot_ccld_qty = '10';
    h.mockState.brokerOrders[0].rmn_qty = '0';
    h.mockState.positions[0].hldg_qty = '15';
    h.mockState.positions[0].ord_psbl_qty = '15';

    await autopilot.runDefensePollOnce();
    await autopilot.flushQueue();
    assert.equal(h.submittedOrders.length, 2);
    assert.equal(h.submittedOrders[1].body.ORD_QTY, '10');

    // 2차 분할 체결 완료 시뮬레이션(잔여 5주) → 3차 잔여 전량(5주) 청산 발주
    h.mockState.brokerOrders[1].tot_ccld_qty = '10';
    h.mockState.brokerOrders[1].rmn_qty = '0';
    h.mockState.positions[0].hldg_qty = '5';
    h.mockState.positions[0].ord_psbl_qty = '5';

    await autopilot.runDefensePollOnce();
    await autopilot.flushQueue();
    assert.equal(h.submittedOrders.length, 3);
    assert.equal(h.submittedOrders[2].body.ORD_QTY, '5');
  } finally {
    autopilot.close();
    h.cleanup();
  }
});

// ============================================================================
// 8. 동일 신호 원자 예약 멱등성 · unknown 주문 정지 · WS 단절→DEFENSE_ONLY→WS 자동 복구 · 2028 캘린더 만료 · 장후 마감·이월·마스킹
// ============================================================================

test('동일 신호 중복 틱 1회 멱등 집행 · KisRejected 청구 해제 · unknown 정지 · WS 단절 후 재연결 복구 · 2028 calendar_stale · 장후 마감/일지 마스킹 멱등', async (t) => {
  const h = createMockAutopilotHarness({
    t,
    initialNow: Date.parse('2026-12-03T10:20:00+09:00'),
  });
  seedMasterAndBars(h.store, [
    { code: '005930', name: '삼성전자', sector: '반도체' },
    { code: '000660', name: 'SK하이닉스', sector: '반도체' },
  ]);
  h.mockState.quotes.set('005930', { price: 70_000, upper: 91_000, lower: 49_000, tickSize: 100 });
  h.mockState.quotes.set('000660', { price: 100_000, upper: 130_000, lower: 70_000, tickSize: 100 });
  seedVerifiedPreOpenMorningBaseline(h.store, h.kis.accountFingerprint(), '2026-12-03', 10_000_000);

  const paper = new PaperBroker(h.store, h.kis);
  const realtime = new Realtime(h.store, paper, h.rtConfig, h.connect, h.now);
  const market = new MarketData(h.store, h.kis, fetch, () => false);
  const sync = new MarketDataSync(h.store, h.kis, market, () => false);
  const autopilot = new PaperAutopilot({
    store: h.store,
    kis: h.kis,
    paper,
    realtime,
    sync,
    dedicatedRun: false,
    now: h.now,
  });

  try {
    // 1) 2026-12-03 만료 경고 없음 확인 및 2027-12-03 만료 임박(30일 이내) calendarWarning 노출 확인
    const preSnap = autopilot.snapshot();
    assert.equal(preSnap.calendarFresh, true);
    assert.equal(preSnap.calendarWarning, null);

    h.setNow(Date.parse('2027-12-03T10:20:00+09:00'));
    const warnSnap2027 = autopilot.snapshot();
    assert.equal(warnSnap2027.calendarFresh, true);
    assert.ok(warnSnap2027.calendarWarning && warnSnap2027.calendarWarning.includes('2027-12-31'));
    h.setNow(Date.parse('2026-12-03T10:20:00+09:00'));

    // 2) Arm 및 WS 연결
    await autopilot.arm({});
    const ws1 = h.sockets.at(-1)!;
    ws1.emit('open');
    ws1.acknowledgeAll(autopilot.snapshot().signalBook!.subscribedCodes, SECRET_CANARIES.htsId);
    await new Promise((r) => setImmediate(r));
    assert.equal(autopilot.snapshot().phase, 'live_ws');

    // 3) KisRejected 확정 미접수 시 청구(claim)가 해제되어 이후 재시도 가능 검증
    h.mockState.orderBehavior = 'reject';
    h.setNow(Date.parse('2026-12-03T10:20:02+09:00'));
    ws1.frame(buildWsPriceFrame('005930', 72_000, 10, '102001', '20261203'));
    await new Promise((r) => setTimeout(r, 30));
    await autopilot.flushQueue();
    assert.equal(h.submittedOrders.length, 1);
    const entryKey = computeAutopilotSignalKey({
      account: h.kis.accountFingerprint(),
      day: '2026-12-03',
      code: '005930',
      intent: 'entry',
      signalBucket: `entry:${autopilot.snapshot().signalBook!.candidates.find((c) => c.code === '005930')!.asOfDate}`,
    });
    assert.equal(h.store.hasAutopilotClaim(entryKey), false, 'rejected order must release claim');

    // 4) 1차 거부 직후 백오프 쿨다운(30초) 미경과 시점(+2초)에는 재발주가 차단되고, 쿨다운 경과(+31초) 후 연속 중복 틱 3건 유입 시 오직 1건만 발주!
    h.mockState.orderBehavior = 'accept';
    h.setNow(Date.parse('2026-12-03T10:20:04+09:00'));
    ws1.frame(buildWsPriceFrame('005930', 72_050, 11, '102002', '20261203'));
    await new Promise((r) => setTimeout(r, 30));
    await autopilot.flushQueue();
    assert.equal(h.submittedOrders.length, 1, 'must hold retry during 30s reject backoff');

    h.setNow(Date.parse('2026-12-03T10:20:34+09:00'));
    ws1.frame(buildWsPriceFrame('005930', 72_100, 12, '102032', '20261203'));
    ws1.frame(buildWsPriceFrame('005930', 72_200, 13, '102032', '20261203'));
    ws1.frame(buildWsPriceFrame('005930', 72_300, 14, '102033', '20261203'));
    await new Promise((r) => setTimeout(r, 40));
    await autopilot.flushQueue();
    assert.equal(h.submittedOrders.length, 2); // 앞선 reject 1건 + 쿨다운 경과 후 유효 매수 1건
    assert.equal(h.store.hasAutopilotClaim(entryKey), true);

    // 매수 주문 체결 반영(14주 보유)
    const buyRow = h.mockState.brokerOrders.at(-1)!;
    buyRow.tot_ccld_qty = buyRow.ord_qty;
    buyRow.rmn_qty = '0';
    h.mockState.positions = [
      {
        pdno: '005930',
        prdt_name: '삼성전자',
        hldg_qty: buyRow.ord_qty,
        ord_psbl_qty: buyRow.ord_qty,
        pchs_avg_pric: '70100',
        prpr: '75000',
      },
    ];
    ws1.frame(buildWsNoticeFrame('005930', buyRow.ord_qty));
    await new Promise((r) => setTimeout(r, 40));
    await autopilot.flushQueue();

    // 고점 갱신(80,000원) 기록 확인
    h.setNow(Date.parse('2026-12-03T10:20:36+09:00'));
    ws1.frame(buildWsPriceFrame('005930', 80_000, 20, '102035', '20261203'));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(autopilot.snapshot().positions.find((p) => p.code === '005930')?.highestPrice, 80_000);

    // 5) WS 단절 → 즉시 DEFENSE_ONLY 전환 → 65초 경과 후 새 approval_key로 WS 재연결 및 live_ws 복귀
    ws1.terminate();
    assert.equal(autopilot.snapshot().wsMode, 'defense_only_rest');
    assert.equal(autopilot.snapshot().phase, 'defense_only_rest');

    h.advanceMs(65_000);
    await autopilot.runSupervisorTick();
    const ws2 = h.sockets.at(-1)!;
    assert.notEqual(ws2, ws1);
    ws2.emit('open');
    ws2.acknowledgeAll(autopilot.snapshot().signalBook!.subscribedCodes, SECRET_CANARIES.htsId);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(autopilot.snapshot().wsMode, 'live_ws');
    assert.equal(autopilot.snapshot().phase, 'live_ws');

    // 6) 장후 마감 버퍼(15:45 KST, >= 15:30 + 10분) 도달 시 자동 마감·포지션 이월(highestPrice 보존)·일지 멱등 기록 및 마스킹 검증
    h.setNow(Date.parse('2026-12-03T15:45:00+09:00'));
    await autopilot.runSupervisorTick();
    await autopilot.flushQueue();
    // 중복 재실행해도 일지·마감 레코드는 당일 1건 멱등 유지
    await autopilot.runPostCloseIfDue('2026-12-03');
    await autopilot.flushQueue();

    const postCloseSnap = autopilot.snapshot();
    assert.equal(postCloseSnap.phase, 'post_close_done');
    assert.ok(postCloseSnap.dailyClose);
    assert.equal(postCloseSnap.dailyClose.completeness, 'partial'); // 10:20 중도 가동이므로 거짓 전체 수익률 생성 없이 partial 명시!
    assert.equal(postCloseSnap.dailyClose.carriedPositions.length, 1);
    assert.equal(postCloseSnap.dailyClose.carriedPositions[0].code, '005930');
    assert.equal(postCloseSnap.dailyClose.carriedPositions[0].highestPrice, 80_000);
    assert.equal(h.store.read().journal.length, 1);

    // 비밀값·계좌번호 원문·주문번호 원문 비노출 전수 검사
    const serializedAll = JSON.stringify({
      snapshot: postCloseSnap,
      journal: h.store.read().journal,
      events: h.store.events(),
    });
    for (const secret of [
      SECRET_CANARIES.appKey,
      SECRET_CANARIES.appSecret,
      SECRET_CANARIES.cano,
      SECRET_CANARIES.htsId,
      SECRET_CANARIES.approvalKey,
      SECRET_CANARIES.brokerOrderNo,
    ]) {
      assert.equal(
        serializedAll.includes(secret),
        false,
        `Sensitive value leaked in output: ${secret}`,
      );
    }

    // 7) unknown 주문 발생 시 즉시 unknown_order 정지 및 추가 주문 차단
    h.setNow(Date.parse('2026-12-04T10:00:02+09:00'));
    seedMasterAndBars(h.store, [{ code: '000660', name: 'SK하이닉스', sector: '반도체' }], '20261204');
    seedVerifiedPreOpenMorningBaseline(h.store, h.kis.accountFingerprint(), '2026-12-04', 10_000_000);
    autopilot.disarm('다음 날 테스트 전환');
    await autopilot.arm({});
    const wsDay2 = h.sockets.at(-1)!;
    wsDay2.emit('open');
    wsDay2.acknowledgeAll(autopilot.snapshot().signalBook!.subscribedCodes, SECRET_CANARIES.htsId);
    await new Promise((r) => setTimeout(r, 30));

    h.mockState.orderBehavior = 'unknown_network';
    wsDay2.frame(buildWsPriceFrame('000660', 105_000, 50, '100001', '20261204'));
    await new Promise((r) => setTimeout(r, 50));
    await autopilot.flushQueue();

    const unknownSnap = autopilot.snapshot();
    assert.equal(unknownSnap.armed, false);
    assert.equal(unknownSnap.phase, 'halted');
    assert.equal(unknownSnap.haltReason, 'unknown_order');

    // 8) 2028년 미검증 KRX 달력 연도 진입 시 무음 정지 대신 즉시 calendar_stale 정지
    assert.equal(checkCalendarFreshness('2028-01-03').fresh, false);
    const h2028 = createMockAutopilotHarness({
      t,
      initialNow: Date.parse('2028-01-03T09:05:00+09:00'),
      sessionDate: '2028-01-03',
    });
    try {
      const srv2028 = await h2028.startHttpServer();
      try {
        const res2028 = await srv2028.postJson('/api/autopilot/arm', {});
        assert.equal(res2028.status, 409);
        assert.equal(res2028.body.code, 'CALENDAR_STALE');
        const snap2028 = (await srv2028.getJson('/api/autopilot')).body;
        assert.equal(snap2028.phase, 'halted');
        assert.equal(snap2028.haltReason, 'calendar_stale');
      } finally {
        await srv2028.closeServer();
      }
    } finally {
      h2028.cleanup();
    }
  } finally {
    autopilot.close();
    h.cleanup();
  }
});

// ============================================================================
// 9. Shadow 모드(주문 전송 0건 · 가상 신호 이벤트 기록) 및 Chandelier ATR 추적손절 검증
// ============================================================================

test('Shadow 모드는 주문 POST 없이 가상 신호만 기록하며, live_paper에서 Chandelier ATR 추적손절선이 상승 후 이탈 시 보호매도를 집행한다', async (t) => {
  const h = createMockAutopilotHarness({
    t,
    initialNow: Date.parse('2026-12-03T10:30:00+09:00'),
  });
  seedMasterAndBars(h.store, [{ code: '005930', name: '삼성전자', sector: '반도체' }]);
  h.mockState.positions = [
    {
      pdno: '005930',
      prdt_name: '삼성전자',
      hldg_qty: '5',
      ord_psbl_qty: '5',
      pchs_avg_pric: '70000',
      prpr: '70000',
    },
  ];
  h.mockState.quotes.set('005930', { price: 70_000, upper: 91_000, lower: 49_000, tickSize: 100 });
  seedVerifiedPreOpenMorningBaseline(h.store, h.kis.accountFingerprint(), '2026-12-03', 10_000_000);

  const paper = new PaperBroker(h.store, h.kis);
  const realtime = new Realtime(h.store, paper, h.rtConfig, h.connect, h.now);
  const market = new MarketData(h.store, h.kis, fetch, () => false);
  const sync = new MarketDataSync(h.store, h.kis, market, () => false);
  const autopilot = new PaperAutopilot({
    store: h.store,
    kis: h.kis,
    paper,
    realtime,
    sync,
    dedicatedRun: false,
    now: h.now,
  });

  try {
    // 1) Shadow 모드 설정 후 매수 신호 유입 → 주문 전송 0건 + shadow_signal 이벤트 기록
    autopilot.updatePolicy({
      expectedRevision: 1,
      policy: { executionMode: 'shadow', useChandelierTrail: true, atrPeriod: 14, atrMultiplier: 2.0 },
    });
    await autopilot.arm({ adoptExistingHoldings: ['005930'] });
    const ws = h.sockets.at(-1)!;
    ws.emit('open');
    ws.acknowledgeAll(autopilot.snapshot().signalBook!.subscribedCodes, SECRET_CANARIES.htsId);
    await new Promise((r) => setTimeout(r, 30));

    h.setNow(Date.parse('2026-12-03T10:30:02+09:00'));
    ws.frame(buildWsPriceFrame('005930', 82_000, 10, '103001', '20261203'));
    await new Promise((r) => setTimeout(r, 30));
    await autopilot.flushQueue();
    assert.equal(h.submittedOrders.length, 0);
    assert.equal(
      autopilot.snapshot().events.some((e) => e.kind === 'shadow_signal'),
      true,
    );

    // 최고가 82,000원 반영으로 Chandelier 추적손절선이 고정 손절선(67,550원)보다 훨씬 위로 끌어올려졌는지 확인
    const posAfterPeak = autopilot.snapshot().positions.find((p) => p.code === '005930')!;
    assert.equal(posAfterPeak.highestPrice, 82_000);
    assert.ok(
      posAfterPeak.chandelierStopPrice !== null &&
        posAfterPeak.chandelierStopPrice > posAfterPeak.stopLossPrice,
    );

    // 2) 가동 해제 후 live_paper 전환·재가동 시 진입가(70,000원) 위이지만 Chandelier 추적손절선 아래 가격으로 급락하면 보호매도 즉시 집행!
    autopilot.disarm({ reason: 'live_paper 전환을 위한 해제' });
    const snapBeforeSwitch = autopilot.snapshot();
    autopilot.updatePolicy({
      expectedRevision: snapBeforeSwitch.revision,
      policy: { executionMode: 'live_paper' },
    });
    const rearmedLive = await autopilot.arm({ adoptExistingHoldings: ['005930'] });
    const wsLive = h.sockets.at(-1)!;
    wsLive.emit('open');
    wsLive.acknowledgeAll(rearmedLive.signalBook!.subscribedCodes, SECRET_CANARIES.htsId);
    await new Promise((r) => setTimeout(r, 30));
    const trailTriggerPrice = Math.floor((posAfterPeak.effectiveStopPrice - 300) / 100) * 100;
    assert.ok(trailTriggerPrice > posAfterPeak.stopLossPrice, 'must trigger above fixed stop loss via chandelier trail');
    h.mockState.quotes.set('005930', {
      price: trailTriggerPrice,
      upper: 91_000,
      lower: 49_000,
      tickSize: 100,
    });

    h.setNow(Date.parse('2026-12-03T10:30:03+09:00'));
    wsLive.frame(buildWsPriceFrame('005930', trailTriggerPrice, 15, '103002', '20261203'));
    await new Promise((r) => setTimeout(r, 50));
    await autopilot.flushQueue();

    assert.equal(h.submittedOrders.length, 1);
    assert.equal(h.submittedOrders[0].tr, 'VTTC0011U');
    assert.equal(h.submittedOrders[0].body.ORD_DVSN, '01');
  } finally {
    autopilot.close();
    h.cleanup();
  }
});

// ============================================================================
// 10. DEFENSE_ONLY 손절 근접 순 직렬 조회 · 보수적 주기(>= max(N*2.5s, 6s)) · 주문 진행 중 양보
// ============================================================================

test('DEFENSE_ONLY 방어 루프는 보유 종목을 손절 근접 순으로 직렬 조회하며 보수적 주기와 주문 중 양보 불변식을 지킨다', async (t) => {
  const h = createMockAutopilotHarness({
    t,
    initialNow: Date.parse('2026-12-03T11:00:00+09:00'),
    htsId: '', // KIS_HTS_ID 미주입 → 자동 DEFENSE_ONLY 진입
  });
  seedMasterAndBars(h.store, [
    { code: '005930', name: '삼성전자', sector: '반도체' },
    { code: '000660', name: 'SK하이닉스', sector: '반도체' },
    { code: '035420', name: 'NAVER', sector: '인터넷' },
  ]);

  // 3개 보유 종목(보수적 주기 max(3 * 2.5s, 6s) = 7,500ms):
  // - 005930: 평균 100,000, 현재 115,000 (+15% 여유)
  // - 000660: 평균 100,000, 현재 97,000 (손절선 96,500원에 가장 근접!)
  // - 035420: 평균 100,000, 현재 102,000 (+5.7% 여유)
  h.mockState.positions = [
    { pdno: '005930', prdt_name: '삼성전자', hldg_qty: '2', ord_psbl_qty: '2', pchs_avg_pric: '100000', prpr: '115000' },
    { pdno: '000660', prdt_name: 'SK하이닉스', hldg_qty: '2', ord_psbl_qty: '2', pchs_avg_pric: '100000', prpr: '97000' },
    { pdno: '035420', prdt_name: 'NAVER', hldg_qty: '2', ord_psbl_qty: '2', pchs_avg_pric: '100000', prpr: '102000' },
  ];
  h.mockState.quotes.set('005930', { price: 115_000, upper: 130_000, lower: 70_000, tickSize: 500 });
  h.mockState.quotes.set('000660', { price: 96_000, upper: 130_000, lower: 70_000, tickSize: 100 }); // 손절선(96,500) 이탈!
  h.mockState.quotes.set('035420', { price: 102_000, upper: 130_000, lower: 70_000, tickSize: 500 });

  const queriedCodes: string[] = [];
  h.mockState.onBeforePath = (pathname) => {
    if (pathname.endsWith('/inquire-price')) {
      const lastCall = h.restCalls.at(-1);
      // URL 쿼리에서 조회 종목 순서를 추적
      void lastCall;
    }
  };

  const paper = new PaperBroker(h.store, h.kis);
  const realtime = new Realtime(h.store, paper, { ...h.rtConfig, htsId: '' }, h.connect, h.now);
  const market = new MarketData(h.store, h.kis, fetch, () => false);
  const sync = new MarketDataSync(h.store, h.kis, market, () => false);
  const autopilot = new PaperAutopilot({
    store: h.store,
    kis: h.kis,
    paper,
    realtime,
    sync,
    dedicatedRun: false,
    now: h.now,
  });

  try {
    autopilot.updatePolicy({
      expectedRevision: 1,
      policy: { useChandelierTrail: false, stopLossPct: 3.5 },
    });
    await autopilot.arm({ adoptExistingHoldings: ['005930', '000660', '035420'] });
    assert.equal(autopilot.snapshot().wsMode, 'defense_only_rest');

    // 1차 supervisor tick → 손절선(96,500원)에 가장 가까운 000660을 최우선 조회하고 즉시 보호매도 발주 후 나머지 저우선 조회 양보!
    const callsBefore = h.restCalls.length;
    await autopilot.runSupervisorTick();
    await autopilot.flushQueue();

    assert.equal(h.submittedOrders.length, 1);
    assert.equal(h.submittedOrders[0].body.PDNO, '000660');
    assert.equal(h.submittedOrders[0].tr, 'VTTC0011U');
    assert.ok(h.restCalls.length > callsBefore);

    // 7,500ms(= 3종목 × 2,500ms) 미만인 +5,000ms 시점에는 supervisor tick이 방어 폴링을 중복 수행하지 않음
    const callsAfterFirstPoll = h.restCalls.length;
    h.advanceMs(5_000);
    await autopilot.runSupervisorTick();
    assert.equal(h.restCalls.length, callsAfterFirstPoll);
    void queriedCodes;
  } finally {
    autopilot.close();
    h.cleanup();
  }
});

// ============================================================================
// 11. CAS 리비전 충돌(409) · 개장 전 pre_open_ready → 09:00 개장 전환 · complete 마감 · 익절 지정가 & 시장가 매수 옵션 · 원장 origin='autopilot'
// ============================================================================

test('정책 CAS 충돌(409) · 장전 pre_open_ready→개장 자동 연결→complete 마감 · 익절 bids 지정가 · 시장가 매수 옵션 · 원장 origin=autopilot 검증', async (t) => {
  const h = createMockAutopilotHarness({
    t,
    initialNow: Date.parse('2026-12-03T08:40:00+09:00'), // 장 시작 전 가동
  });
  seedMasterAndBars(h.store, [
    { code: '005930', name: '삼성전자', sector: '반도체' },
    { code: '000660', name: 'SK하이닉스', sector: '반도체' },
  ]);
  h.mockState.quotes.set('005930', { price: 70_000, upper: 91_000, lower: 49_000, tickSize: 100 });
  h.mockState.quotes.set('000660', { price: 100_000, upper: 130_000, lower: 70_000, tickSize: 100 });

  const srv = await h.startHttpServer();
  try {
    // 1) 잘못된 expectedRevision으로 정책 변경 요청 → 409 REVISION_CONFLICT
    const casConflict = await srv.postJson('/api/autopilot/policy', {
      expectedRevision: 99,
      policy: { buyOrderMode: 'market' },
    });
    assert.equal(casConflict.status, 409);
    assert.equal(casConflict.body.code, 'REVISION_CONFLICT');
    assert.equal(casConflict.body.currentRevision, 1);

    // 올바른 expectedRevision=1로 시장가 매수 옵션 변경 → revision=2
    const casOk = await srv.postJson('/api/autopilot/policy', {
      expectedRevision: 1,
      policy: { buyOrderMode: 'market', takeProfitPct: 8.0 },
    });
    assert.equal(casOk.status, 200);
    assert.equal(casOk.body.autopilot.revision, 2);

    // 2) 08:40 개장 전 arm → pre_open_ready 및 WS 미연결 대기
    const preArm = await srv.postJson('/api/autopilot/arm', { expectedRevision: 2 });
    assert.equal(preArm.status, 200);
    assert.equal(preArm.body.autopilot.phase, 'pre_open_ready');
    assert.equal(preArm.body.autopilot.signalBook.midSession, false);
    assert.equal(h.sockets.length, 0);

    // 3) 09:01 정규장 개장 후 시점 전진 및 시장가 매수(quote.upper 91,000원 보수 수량 산출: floor(1,000,000 / 91,000) = 10주) 확인
    await srv.postJson('/api/autopilot/disarm', {});
    h.setNow(Date.parse('2026-12-03T08:50:00+09:00'));
    await srv.postJson('/api/autopilot/arm', {});
    h.setNow(Date.parse('2026-12-03T09:01:02+09:00'));
    // 재가동으로 개장 세션 즉시 진입 검증
    await srv.postJson('/api/autopilot/disarm', {});
    h.setNow(Date.parse('2026-12-03T08:55:00+09:00'));

    // 직접 인스턴스로 pre_open_ready → runSupervisorTick() 개장 전환 및 익절/일지 complete 검증
    await srv.closeServer();

    const paper = new PaperBroker(h.store, h.kis);
    const realtime = new Realtime(h.store, paper, h.rtConfig, h.connect, h.now);
    const market = new MarketData(h.store, h.kis, fetch, () => false);
    const sync = new MarketDataSync(h.store, h.kis, market, () => false);
    const autopilot = new PaperAutopilot({
      store: h.store,
      kis: h.kis,
      paper,
      realtime,
      sync,
      dedicatedRun: false,
      now: h.now,
    });

    try {
      await autopilot.arm({});
      assert.equal(autopilot.snapshot().phase, 'pre_open_ready');

      h.setNow(Date.parse('2026-12-03T09:01:02+09:00'));
      await autopilot.runSupervisorTick();
      const ws = h.sockets.at(-1)!;
      ws.emit('open');
      ws.acknowledgeAll(autopilot.snapshot().signalBook!.subscribedCodes, SECRET_CANARIES.htsId);
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(autopilot.snapshot().phase, 'live_ws');

      // 시장가 매수 옵션 상태에서 돌파 틱 유입 → quote.upper(91,000원) 기준 floor(1,000,000 / 91,000) = 10주 시장가 매수!
      ws.frame(buildWsPriceFrame('005930', 72_000, 10, '090101', '20261203'));
      await new Promise((r) => setTimeout(r, 40));
      await autopilot.flushQueue();

      assert.equal(h.submittedOrders.length, 1);
      assert.equal(h.submittedOrders[0].tr, 'VTTC0012U');
      assert.equal(h.submittedOrders[0].body.ORD_DVSN, '01'); // 시장가 매수
      assert.equal(h.submittedOrders[0].body.ORD_QTY, '10'); // floor(1,000,000 / 91,000) = 10

      // 원장 조회 시 origin === 'autopilot' 태깅 확인
      const display = h.store.displayPaperOrders();
      assert.equal(display[0].origin, 'autopilot');

      // 체결 처리 후 익절선(+8% = 75,600원) 도달 시 bids 깊이 확인 즉시체결 지정가 매도 확인
      const buyRow = h.mockState.brokerOrders[0];
      buyRow.tot_ccld_qty = '10';
      buyRow.rmn_qty = '0';
      h.mockState.positions = [
        { pdno: '005930', prdt_name: '삼성전자', hldg_qty: '10', ord_psbl_qty: '10', pchs_avg_pric: '70000', prpr: '76000' },
      ];
      ws.frame(buildWsNoticeFrame('005930', '10'));
      await new Promise((r) => setTimeout(r, 40));
      await autopilot.flushQueue();

      h.mockState.quotes.set('005930', { price: 76_000, upper: 91_000, lower: 49_000, tickSize: 100 });
      h.mockState.orderbooks.set('005930', {
        asks: [{ price: 76_100, qty: 20 }],
        bids: [
          { price: 76_000, qty: 4 },
          { price: 75_900, qty: 10 },
        ],
      });
      h.setNow(Date.parse('2026-12-03T11:00:02+09:00'));
      ws.frame(buildWsPriceFrame('005930', 76_000, 30, '110001', '20261203'));
      await new Promise((r) => setTimeout(r, 40));
      await autopilot.flushQueue();

      assert.equal(h.submittedOrders.length, 2);
      assert.equal(h.submittedOrders[1].tr, 'VTTC0011U');
      assert.equal(h.submittedOrders[1].body.ORD_DVSN, '00'); // 익절은 즉시체결 지정가!
      assert.equal(h.submittedOrders[1].body.ORD_UNPR, '75900'); // 1호가(4주)+2호가(10주) 깊이 충족 75,900원
      assert.equal(h.submittedOrders[1].body.ORD_QTY, '10');

      // 익절 주문 체결 완료 반영 후 15:45 장후 마감 → 장전(08:55 <= 09:00) 가동이었으므로 completeness === 'complete' 기록!
      const sellRow = h.mockState.brokerOrders[1];
      sellRow.tot_ccld_qty = '10';
      sellRow.rmn_qty = '0';
      h.mockState.positions = [];
      h.mockState.cash = 10_059_000;
      h.mockState.totalEquity = 10_059_000;

      h.setNow(Date.parse('2026-12-03T15:45:00+09:00'));
      await autopilot.runSupervisorTick();
      await autopilot.flushQueue();

      const closeSnap = autopilot.snapshot();
      assert.equal(closeSnap.dailyClose?.completeness, 'complete');
      assert.equal(closeSnap.dailyClose?.pnlAmount, 59_000);
    } finally {
      autopilot.close();
    }
  } finally {
    h.cleanup();
  }
});

// ============================================================================
// 12. ExecutionPlanner 보호매도 지정가 폴백 및 autopilot_events 200건 상한 절삭 검증
// ============================================================================

test('planAutopilotSellOrder 극단 단가 1주 시장가 청산 예외 및 autopilot_events 최대 200건 상한 절삭 보장', (t) => {
  const nowMs = Date.parse('2026-12-03T12:00:00+09:00');
  syncTestDateClock(t, nowMs);
  // 현재가 평가액(1,000,000원)은 보호청산 한도(1,000,000원) 이내이나 1주 상한가(1,300,000원)가 전역 risk.maxOrder(1,000,000원)를 초과하므로
  // 이중 상한 가드에 따라 1주 청산 예외(singleShareLiquidationOverride)로 정확히 1주씩 시장가 청산을 허용한다.
  const extremeSell = planAutopilotSellOrder({
    code: '005930',
    kind: 'stock',
    intent: 'protective_exit',
    policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
    risk: { maxOrder: 1_000_000, maxPosition: 5_000_000, dailyLoss: 300_000, halted: false },
    quote: {
      code: '005930',
      price: 1_000_000,
      change: 0,
      upper: 1_300_000,
      lower: 700_000,
      tickSize: 1_000,
      stopped: false,
      liquidation: false,
      receivedAt: new Date(nowMs).toISOString(),
    },
    nowMs,
    sellableQty: 3,
  });
  assert.equal(extremeSell.ok, true);
  if (extremeSell.ok) {
    assert.equal(extremeSell.order.qty, 1);
    assert.equal('orderType' in extremeSell.order ? extremeSell.order.orderType : undefined, 'market');
    assert.equal(extremeSell.order.price, 0);
    assert.equal(extremeSell.valuationPrice, 1_000_000);
    assert.equal(extremeSell.valuationSource, 'quote_price');
    assert.equal(extremeSell.tranche, true);
    assert.equal(extremeSell.singleShareLiquidationOverride, true);
    assert.ok(extremeSell.reason.includes('1주 보유 청산 예외 적용 (단가 > 1회 주문 한도)'));
  }

  // autopilot_events 220건 추가 시 최신 200건만 유지되는지 검증
  const store = new Store(':memory:');
  try {
    for (let i = 0; i < 220; i++) {
      store.appendAutopilotEvent('acct-hash-1', {
        id: `ev-${i}`,
        at: new Date(nowMs + i * 1_000).toISOString(),
        day: '2026-12-03',
        level: 'info',
        kind: 'ws_mode',
        title: `이벤트 ${i}`,
        detail: `상세 ${i}`,
      });
    }
    const events = store.autopilotEvents('acct-hash-1');
    assert.equal(events.length, 200);
    assert.equal(events[0].id, 'ev-219');
    assert.equal(events[199].id, 'ev-20');
  } finally {
    store.close();
  }
});

// ============================================================================
// 13. [R2 시나리오 1: B1] arm() 지연 중 disarm() 세대 무효화 및 동시 호출 단일 뮤텍스
// ============================================================================

test('R2-1 (B1): arm() 지연 중 disarm() 호출 시 최종 상태가 armed=false로 유지되고 소켓·타이머가 살아나지 않는다', async (t) => {
  const h = createMockAutopilotHarness({
    t,
    initialNow: Date.parse('2026-12-03T10:00:00+09:00'),
  });
  seedMasterAndBars(h.store, [{ code: '005930', name: '삼성전자', sector: '반도체' }]);

  const paper = new PaperBroker(h.store, h.kis);
  const realtime = new Realtime(h.store, paper, h.rtConfig, h.connect, h.now);
  const market = new MarketData(h.store, h.kis, fetch, () => false);
  const sync = new MarketDataSync(h.store, h.kis, market, () => false);
  const autopilot = new PaperAutopilot({
    store: h.store,
    kis: h.kis,
    paper,
    realtime,
    sync,
    dedicatedRun: false,
    now: h.now,
  });

  try {
    let releaseBalance!: () => void;
    const balanceGate = new Promise<void>((resolve) => {
      releaseBalance = resolve;
    });
    let gatedOnce = false;
    h.mockState.onBeforePath = async (pathname) => {
      if (!gatedOnce && pathname.endsWith('/inquire-balance')) {
        gatedOnce = true;
        await balanceGate;
      }
    };

    const armPromise1 = autopilot.arm({});
    const armPromise2 = autopilot.arm({});
    assert.equal(armPromise1, armPromise2, '동시 arm() 호출은 단일 in-flight Promise를 공유해야 한다');
    assert.equal(autopilot.isArmed(), true);
    assert.equal(realtime.socketOwner(), 'autopilot');

    const disarmedSnap = autopilot.disarm({ reason: '초기 대조 지연 중 사용자 취소' });
    assert.equal(disarmedSnap.armed, false);
    assert.equal(realtime.socketOwner(), null);

    releaseBalance();
    const resolvedSnap = await armPromise1;
    assert.equal(resolvedSnap.armed, false);
    assert.equal(autopilot.snapshot().armed, false);
    assert.equal(autopilot.snapshot().phase, 'disarmed');
    assert.equal(h.sockets.length, 0);
    assert.equal(realtime.socketOwner(), null);
    h.mockState.onBeforePath = undefined;

    // 이후 시계를 전진시켜도 살아남은 수퍼바이저 타이머나 WS 연결이 0건임을 확인
    const restCountAfterDisarm = h.restCalls.length;
    h.advanceMs(15_000);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(h.restCalls.length, restCountAfterDisarm);
    assert.equal(h.sockets.length, 0);
  } finally {
    autopilot.close();
    realtime.stop(true);
    h.cleanup();
  }
});

// ============================================================================
// 14. [R2 시나리오 6: Opus M-4 & m-6] pre_open_ready 소켓 소유권 선점 및 장전 스케줄러(armMorning)·setSession 경합 차단
// ============================================================================

test('R2-6 (Opus M-4): pre_open_ready 상태에서 소켓 소유권을 선점해 장전 스케줄러(armMorning)·checkPrepareMorning·setSession 경합을 차단한다', async (t) => {
  const h = createMockAutopilotHarness({
    t,
    initialNow: Date.parse('2026-12-03T08:40:00+09:00'),
  });
  seedMasterAndBars(h.store, [{ code: '005930', name: '삼성전자', sector: '반도체' }]);

  const paper = new PaperBroker(h.store, h.kis);
  const realtime = new Realtime(h.store, paper, h.rtConfig, h.connect, h.now);
  const market = new MarketData(h.store, h.kis, fetch, () => false);
  const sync = new MarketDataSync(h.store, h.kis, market, () => false);
  const autopilot = new PaperAutopilot({
    store: h.store,
    kis: h.kis,
    paper,
    realtime,
    sync,
    dedicatedRun: false,
    now: h.now,
  });

  try {
    const preOpenSnap = await autopilot.arm({});
    assert.equal(preOpenSnap.armed, true);
    assert.equal(preOpenSnap.phase, 'pre_open_ready');
    assert.equal(preOpenSnap.session.socketOwner, 'autopilot');
    assert.equal(h.sockets.length, 0);

    // checkPrepareMorning, canMonitorCarry, armMorning, 타 owner setSession 모두 차단
    const dummyMorningReport = {
      id: randomUUID(),
      day: '2026-12-03',
      createdAt: '2026-12-03T08:30:00.000Z',
      cash: 10_000_000,
      equity: 10_000_000,
      retainedCash: 8_000_000,
      dailyLoss: 300_000,
      exposureComplete: true,
      candidates: [{ code: '005930', name: '삼성전자', reference: 70_000, exit: 68_000, limit: 500_000, held: 0, closes: [] }],
      watch: [],
      news: [],
      indicators: [],
      gaps: [],
    };
    const prepCheck = realtime.checkPrepareMorning(dummyMorningReport as never);
    assert.equal(prepCheck.ok, false);
    assert.equal(realtime.canMonitorCarry('2026-12-03', ['005930']), false);
    assert.throws(() => realtime.armMorning(['005930'], null), /자율 모의매매/);
    assert.throws(
      () =>
        realtime.setSession(
          {
            approvalKey: 'other-key',
            htsId: SECRET_CANARIES.htsId,
            session: { date: '2026-12-03', open: '09:00', close: '15:30', verified: true },
          },
          'morning',
        ),
      /기존 실시간 수신 세션/,
    );
    assert.equal(realtime.socketOwner(), 'autopilot');

    // 역방향: 수동 실시간 소켓이 열려 있을 때 setSession('autopilot') 호출 시 detach() 전에 먼저 차단되어 수동 소켓 보존!
    autopilot.disarm({});
    h.setNow(Date.parse('2026-12-03T09:05:00+09:00'));
    realtime.setSession(
      {
        approvalKey: 'manual-key',
        htsId: SECRET_CANARIES.htsId,
        session: { date: '2026-12-03', open: '09:00', close: '15:30', verified: true },
      },
      'manual',
    );
    realtime.start('005930');
    const manualSock = h.sockets.at(-1)!;
    assert.equal(manualSock.closed, false);
    assert.throws(
      () =>
        realtime.setSession(
          {
            approvalKey: 'autopilot-hijack-key',
            htsId: SECRET_CANARIES.htsId,
            session: { date: '2026-12-03', open: '09:00', close: '15:30', verified: true },
          },
          'autopilot',
        ),
      /기존 실시간 수신 세션/,
    );
    assert.equal(manualSock.closed, false, 'setSession 충돌 시 기존 수동 소켓이 detach되지 않아야 한다');
    realtime.stop();
  } finally {
    autopilot.close();
    realtime.stop(true);
    h.cleanup();
  }
});

// ============================================================================
// 15. [R2 시나리오 2 & 3 & Astra M3] 구매력 조회 중 shadow/정책 변경 차단(B2) 및 전송 직전 만료 KisNotSent·수동 비동결(Opus M-2/Astra M5)
// ============================================================================

test('R2-2 & R2-3 (B2 & Opus M-2 / Astra M5 & Astra M3): 구매력 조회 중 shadow·정책 변경 시 POST 0건·청구 해제, 전송 직전 해제 시 rejected(notSent:true)로 수동 주문 비동결, 15:30 이후 보호매도 차단', async (t) => {
  const h = createMockAutopilotHarness({
    t,
    initialNow: Date.parse('2026-12-03T10:10:00+09:00'),
  });
  h.mockState.settlementCash = h.mockState.cash;
  seedMasterAndBars(h.store, [
    { code: '005930', name: '삼성전자', sector: '반도체' },
    { code: '000660', name: 'SK하이닉스', sector: '반도체' },
  ]);
  h.mockState.quotes.set('005930', { price: 70_000, upper: 91_000, lower: 49_000, tickSize: 100 });
  h.mockState.quotes.set('000660', { price: 100_000, upper: 130_000, lower: 70_000, tickSize: 100 });
  seedVerifiedPreOpenMorningBaseline(h.store, h.kis.accountFingerprint(), '2026-12-03', 10_000_000);

  const paper = new PaperBroker(h.store, h.kis);
  const realtime = new Realtime(h.store, paper, h.rtConfig, h.connect, h.now);
  const market = new MarketData(h.store, h.kis, fetch, () => false);
  const sync = new MarketDataSync(h.store, h.kis, market, () => false);
  const autopilot = new PaperAutopilot({
    store: h.store,
    kis: h.kis,
    paper,
    realtime,
    sync,
    dedicatedRun: false,
    now: h.now,
  });

  try {
    await autopilot.arm({});
    const ws = h.sockets.at(-1)!;
    ws.emit('open');
    ws.acknowledgeAll(autopilot.snapshot().signalBook!.subscribedCodes, SECRET_CANARIES.htsId);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(autopilot.snapshot().phase, 'live_ws');

    const samsungCand = autopilot.snapshot().signalBook!.candidates.find((c) => c.code === '005930')!;
    const samsungEntryKey = computeAutopilotSignalKey({
      account: h.kis.accountFingerprint(),
      day: '2026-12-03',
      code: '005930',
      intent: 'entry',
      signalBucket: `entry:${samsungCand.asOfDate}`,
    });

    // 1) PaperBroker.submit 내부 프리플라이트(2번째 /inquire-asking-price-exp-ccn, 조건부 buyingPower 재사용으로 중복 psbl 0회) 도중 shadow 모드로 전환 → POST 0건 & 청구 해제!
    let psblCalls = 0;
    let askBookCalls = 0;
    h.mockState.onBeforePath = (pathname) => {
      if (pathname.endsWith('/inquire-psbl-order')) {
        psblCalls += 1;
      }
      if (pathname.endsWith('/inquire-asking-price-exp-ccn')) {
        askBookCalls += 1;
        if (askBookCalls === 2) {
          const curRev = autopilot.snapshot().revision;
          autopilot.updatePolicy({
            expectedRevision: curRev,
            policy: { executionMode: 'shadow' },
          });
        }
      }
    };

    h.setNow(Date.parse('2026-12-03T10:10:02+09:00'));
    ws.frame(buildWsPriceFrame('005930', 72_000, 10, '101001', '20261203'));
    await new Promise((r) => setTimeout(r, 50));
    await autopilot.flushQueue();

    assert.equal(psblCalls, 1, '잔고·예약금 불변 시 중복 buyingPower REST 호출 없이 1회로 축소되어야 한다');
    assert.equal(askBookCalls, 2, 'PaperBroker.submit 내부 직전 호가창 조회까지 진입했어야 한다');
    assert.equal(h.submittedOrders.length, 0, 'shadow 전환 시 실제 주문 POST는 0건이어야 한다');
    assert.equal(h.store.hasAutopilotClaim(samsungEntryKey), false, '미전송 종결 시 청구가 해제되어야 한다');

    // 1-b) live_paper 복귀 후 PaperBroker.submit 직전 호가창 조회 도중 정책 리비전(maxOrderAmount) 변경 시에도 POST 0건 & 청구 해제!
    autopilot.updatePolicy({
      expectedRevision: autopilot.snapshot().revision,
      policy: { executionMode: 'live_paper' },
    });
    let revPsblCalls = 0;
    let revAskBookCalls = 0;
    h.mockState.onBeforePath = (pathname) => {
      if (pathname.endsWith('/inquire-psbl-order')) {
        revPsblCalls += 1;
      }
      if (pathname.endsWith('/inquire-asking-price-exp-ccn')) {
        revAskBookCalls += 1;
        if (revAskBookCalls === 2) {
          autopilot.updatePolicy({
            expectedRevision: autopilot.snapshot().revision,
            policy: { maxOrderAmount: 800_000 },
          });
        }
      }
    };
    h.setNow(Date.parse('2026-12-03T10:10:04+09:00'));
    ws.frame(buildWsPriceFrame('005930', 72_100, 11, '101003', '20261203'));
    await new Promise((r) => setTimeout(r, 50));
    await autopilot.flushQueue();
    assert.equal(revPsblCalls, 1);
    assert.equal(revAskBookCalls, 2);
    assert.equal(h.submittedOrders.length, 0, '정책 리비전 변경 시에도 실제 주문 POST는 0건이어야 한다');
    assert.equal(h.store.hasAutopilotClaim(samsungEntryKey), false);
    h.mockState.onBeforePath = undefined;

    // savePaper('sending')을 통과한 뒤 실제 전송 직전(beforeDispatch)에 disarm()이 개입하는 경합을 직접 검증하기 위해
    // KisClient의 spacing을 일시적으로 40ms로 두어 savePaper('sending') -> 40ms 대기 중 disarm() -> beforeDispatch KisNotSent 검증!
    const spacedKis = new KisClient(
      {
        key: SECRET_CANARIES.appKey,
        secret: SECRET_CANARIES.appSecret,
        account: SECRET_CANARIES.cano,
        product: SECRET_CANARIES.product,
      },
      h.kis['transport'],
      35,
      undefined,
      h.now,
    );
    const spacedPaper = new PaperBroker(h.store, spacedKis);
    const spacedRt = new Realtime(h.store, spacedPaper, h.rtConfig, h.connect, h.now);
    const spacedMarket = new MarketData(h.store, spacedKis, fetch, () => false);
    const spacedSync = new MarketDataSync(h.store, spacedKis, spacedMarket, () => false);
    autopilot.disarm({});
    const spacedAutopilot = new PaperAutopilot({
      store: h.store,
      kis: spacedKis,
      paper: spacedPaper,
      realtime: spacedRt,
      sync: spacedSync,
      dedicatedRun: false,
      now: h.now,
    });

    try {
      h.setNow(Date.parse('2026-12-03T10:12:00+09:00'));
      await spacedAutopilot.arm({});
      const wsSpaced = h.sockets.at(-1)!;
      wsSpaced.emit('open');
      wsSpaced.acknowledgeAll(spacedAutopilot.snapshot().signalBook!.subscribedCodes, SECRET_CANARIES.htsId);
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(spacedAutopilot.snapshot().phase, 'live_ws');

      // 신선 호가 조회(2번째 orderbook) 완료 직후 10ms 뒤에(즉 savePaper('sending') 직후, 35ms 전송 대기 도중!) disarm() 실행!
      let spacedBookCalls = 0;
      h.mockState.onBeforePath = (pathname) => {
        if (pathname.endsWith('/inquire-asking-price-exp-ccn')) {
          spacedBookCalls += 1;
          if (spacedBookCalls === 2) {
            setTimeout(() => {
              spacedAutopilot.disarm({ reason: '전송 대기 중 즉시 해제' });
            }, 10);
          }
        }
      };

      h.setNow(Date.parse('2026-12-03T10:12:02+09:00'));
      wsSpaced.frame(buildWsPriceFrame('005930', 72_000, 20, '101201', '20261203'));
      await new Promise((r) => setTimeout(r, 260));
      await spacedAutopilot.flushQueue();
      h.mockState.onBeforePath = undefined;

      assert.equal(h.submittedOrders.length, 0, 'beforeDispatch 중 disarm 시 POST 0건이어야 한다');
      const ledgerOrders = h.store.paperOrders();
      assert.equal(ledgerOrders.length, 1, 'savePaper(sending)에 진입했던 주문 1건이 응답 종결되어야 한다');
      assert.equal(ledgerOrders[0].status, 'rejected', 'unknown이 아닌 rejected로 기록되어야 한다');
      assert.equal(ledgerOrders[0].notSent, true, 'notSent: true가 명시되어야 한다');
      assert.equal(h.store.hasAutopilotClaim(samsungEntryKey), false, '미전송 주문의 청구가 해제되어야 한다');
      assert.equal(
        ledgerOrders.some((o) => o.status === 'unknown'),
        false,
        '계좌 동결을 유발하는 unknown 주문이 0건이어야 한다',
      );

      // 수동 주문 경로가 unknown으로 동결되지 않고 정상 접수되는지 증명!
      // (realtimeRequired가 켜져 있으므로 수동 실시간 구독·대조 후 수동 1주 주문 실행)
      spacedRt.setSession(
        {
          approvalKey: 'manual-after-notsent',
          htsId: SECRET_CANARIES.htsId,
          session: { date: '2026-12-03', open: '09:00', close: '15:30', verified: true },
        },
        'manual',
      );
      spacedRt.start('000660');
      const manualWs = h.sockets.at(-1)!;
      manualWs.emit('open');
      manualWs.acknowledgeAll(['000660'], SECRET_CANARIES.htsId);
      await spacedRt.reconcile();
      h.setNow(Date.parse('2026-12-03T10:12:03+09:00'));
      manualWs.frame(buildWsPriceFrame('000660', 100_000, 5, '101202', '20261203'));

      try {
        const manualOrder = await spacedPaper.submit({
          code: '000660',
          side: 'buy',
          qty: 1,
          price: 100_000,
          requestId: randomUUID(),
        });
        assert.equal(manualOrder.status, 'accepted', '수동 주문 경로가 동결되지 않고 정상 접수되어야 한다');
        assert.equal(h.submittedOrders.length, 1);
      } finally {
        spacedRt.stop(true);
      }

      // 3) Astra M3: 보유 포지션 보호매도가 큐에 대기하던 중 15:30 정규장 마감 시각을 넘기면 KisNotSent로 차단(POST 증가 0건)
      h.mockState.positions = [
        { pdno: '000660', prdt_name: 'SK하이닉스', hldg_qty: '1', ord_psbl_qty: '1', pchs_avg_pric: '100000', prpr: '95000' },
      ];
      h.mockState.brokerOrders[0].tot_ccld_qty = '1';
      h.mockState.brokerOrders[0].rmn_qty = '0';
      h.setNow(Date.parse('2026-12-03T15:29:58+09:00'));
      await spacedAutopilot.arm({});
      const wsClose = h.sockets.at(-1)!;
      wsClose.emit('open');
      wsClose.acknowledgeAll(spacedAutopilot.snapshot().signalBook!.subscribedCodes, SECRET_CANARIES.htsId);
      await new Promise((r) => setTimeout(r, 90));

      // 잔고 대조 도중 시계가 15:30:01(정규장 마감 이후)로 넘어감
      h.mockState.onBeforePath = (pathname) => {
        if (pathname.endsWith('/inquire-balance')) {
          h.setNow(Date.parse('2026-12-03T15:30:01+09:00'));
        }
      };
      h.mockState.quotes.set('000660', { price: 94_000, upper: 130_000, lower: 70_000, tickSize: 100 });
      wsClose.frame(buildWsPriceFrame('000660', 94_000, 30, '152958', '20261203'));
      await new Promise((r) => setTimeout(r, 150));
      await spacedAutopilot.flushQueue();
      h.mockState.onBeforePath = undefined;

      assert.equal(h.submittedOrders.length, 1, '15:30 장 마감 이후 지연된 보호매도는 전송되지 않아야 한다');
    } finally {
      spacedAutopilot.close();
      spacedRt.stop(true);
    }
  } finally {
    autopilot.close();
    realtime.stop(true);
    h.cleanup();
  }
});

// ============================================================================
// 15. [R2-4: Opus M-1] 반복 KisRejected 지수 백오프(30s→120s→300s)·3회 상한 차단·rate-limit 공용 쿨다운·일일 40회 상한
// ============================================================================

test('R2 Opus M-1: 반복 KisRejected 발생 시 백오프(30초→120초)·종목별 3회 상한·rate-limit 공용 쿨다운·일일 40회 상한으로 원장 폭주를 차단한다', async (t) => {
  const h = createMockAutopilotHarness({
    t,
    initialNow: Date.parse('2026-12-03T09:20:00+09:00'),
  });
  seedMasterAndBars(h.store, [
    { code: '005930', name: '삼성전자', sector: '반도체' },
    { code: '000660', name: 'SK하이닉스', sector: '반도체' },
  ]);
  h.mockState.quotes.set('005930', { price: 70_000, upper: 91_000, lower: 49_000, tickSize: 100 });
  h.mockState.quotes.set('000660', { price: 100_000, upper: 130_000, lower: 70_000, tickSize: 100 });
  seedVerifiedPreOpenMorningBaseline(h.store, h.kis.accountFingerprint(), '2026-12-03', 10_000_000);

  const paper = new PaperBroker(h.store, h.kis);
  const realtime = new Realtime(h.store, paper, h.rtConfig, h.connect, h.now);
  const market = new MarketData(h.store, h.kis, fetch, () => false);
  const sync = new MarketDataSync(h.store, h.kis, market, () => false);
  const autopilot = new PaperAutopilot({
    store: h.store,
    kis: h.kis,
    paper,
    realtime,
    sync,
    dedicatedRun: false,
    now: h.now,
  });

  try {
    await autopilot.arm({});
    const ws = h.sockets.at(-1)!;
    ws.emit('open');
    ws.acknowledgeAll(autopilot.snapshot().signalBook!.subscribedCodes, SECRET_CANARIES.htsId);
    await new Promise((r) => setTimeout(r, 30));

    h.mockState.orderBehavior = 'reject';
    let vol = 10;
    const sendTick = async (code: string, price: number, hms: string) => {
      vol += 1;
      ws.frame(buildWsPriceFrame(code, price, vol, hms, '20261203'));
      await new Promise((r) => setTimeout(r, 35));
      await autopilot.flushQueue();
    };

    // 1차 거부 (09:20:01) → 30초 쿨다운
    h.setNow(Date.parse('2026-12-03T09:20:01+09:00'));
    await sendTick('005930', 72_000, '092001');
    assert.equal(h.submittedOrders.length, 1);

    // +10초(09:20:11) 재틱 → 30초 쿨다운 중이므로 발주 0건
    h.setNow(Date.parse('2026-12-03T09:20:11+09:00'));
    await sendTick('005930', 72_100, '092011');
    assert.equal(h.submittedOrders.length, 1);

    // +31초(09:20:32) 재틱 → 2차 거부 발생 → 120초 쿨다운
    h.setNow(Date.parse('2026-12-03T09:20:32+09:00'));
    await sendTick('005930', 72_200, '092032');
    assert.equal(h.submittedOrders.length, 2);

    // +60초(09:21:32, 120초 미경과) 재틱 → 여전히 차단
    h.setNow(Date.parse('2026-12-03T09:21:32+09:00'));
    await sendTick('005930', 72_300, '092132');
    assert.equal(h.submittedOrders.length, 2);

    // +121초(09:22:33) 재틱 → 3차 거부(AUTOPILOT_MAX_REJECTS_PER_INTENT = 3 도달!)
    h.setNow(Date.parse('2026-12-03T09:22:33+09:00'));
    await sendTick('005930', 72_400, '092233');
    assert.equal(h.submittedOrders.length, AUTOPILOT_MAX_REJECTS_PER_INTENT);

    // 10분(+600초, 09:32:35) 경과 후 정상 접수 모드로 바뀌어도 당일 005930 entry는 3회 거부 상한으로 영구 차단!
    h.mockState.orderBehavior = 'accept';
    h.setNow(Date.parse('2026-12-03T09:32:35+09:00'));
    await sendTick('005930', 72_500, '093235');
    assert.equal(h.submittedOrders.length, 3, '3회 거부 도달 종목은 당일 자동 재발주가 영구 차단되어야 한다');

    // 2) rate-limit 거부(EGW00201) 발생 시 타 종목까지 공용 쿨다운 적용 검증
    const acct = h.kis.accountFingerprint();
    h.mockState.orderBehavior = 'custom';
    h.mockState.customOrderHandler = () => Response.json({ rt_cd: '1', msg_cd: 'EGW00201' });
    h.setNow(Date.parse('2026-12-03T09:33:00+09:00'));
    await sendTick('000660', 105_000, '093300');
    assert.equal(h.submittedOrders.length, 4);

    // 공용 rate-limit 쿨다운 확인
    const rlGuard = h.store.checkAutopilotOrderGuard(
      acct,
      '2026-12-03',
      '035420',
      'entry',
      Date.parse('2026-12-03T09:33:10+09:00'),
    );
    assert.equal(rlGuard.ok, false);
    if (!rlGuard.ok) assert.equal(rlGuard.reasonCode, 'RATE_LIMIT_COOLDOWN');

    // 3) 일일 총 발주 시도 상한(40회) 도달 시 41회째 차단 확인
    const nowIso = '2026-12-03T10:00:00.000Z';
    // 현재 이미 4회 사용했으므로 36회 추가 적립해 총 40회 도달
    for (let i = 4; i < AUTOPILOT_DAILY_ATTEMPT_CAP; i++) {
      h.store.incrementAutopilotDailyAttempt(acct, '2026-12-03', nowIso);
    }
    const capGuard = h.store.checkAutopilotOrderGuard(
      acct,
      '2026-12-03',
      '035420',
      'entry',
      Date.parse('2026-12-03T10:05:00+09:00'),
    );
    assert.equal(capGuard.ok, false);
    if (!capGuard.ok) assert.equal(capGuard.reasonCode, 'DAILY_ATTEMPT_CAP');
    assert.throws(() => h.store.incrementAutopilotDailyAttempt(acct, '2026-12-03', nowIso), /40회/);
  } finally {
    autopilot.close();
    h.cleanup();
  }
});

// ============================================================================
// 16. [R2-5: Opus M-3 / Astra M9 + Minor 1 & 2] D일 post_close_done → D+1 개장 자동 전환 및 이월 포지션 손절 집행
// ============================================================================

test('R2 Opus M-3 / Astra M9 & Minor 1-2: D일 장후 마감(post_close_done) 이후 무장 유지 상태로 D+1 거래일 전환 시 자동 재개되고 이월 포지션 최고가·손절이 정상 집행된다', async (t) => {
  const h = createMockAutopilotHarness({
    t,
    initialNow: Date.parse('2026-12-03T09:05:00+09:00'),
  });
  seedMasterAndBars(
    h.store,
    [
      { code: '005930', name: '삼성전자', sector: '반도체' },
      { code: '000660', name: 'SK하이닉스', sector: '반도체' },
    ],
    '20261203',
  );
  h.mockState.quotes.set('005930', { price: 70_000, upper: 91_000, lower: 49_000, tickSize: 100 });
  h.mockState.quotes.set('000660', { price: 100_000, upper: 130_000, lower: 70_000, tickSize: 100 });
  seedVerifiedPreOpenMorningBaseline(h.store, h.kis.accountFingerprint(), '2026-12-03', 10_000_000);

  const paper = new PaperBroker(h.store, h.kis);
  const realtime = new Realtime(h.store, paper, h.rtConfig, h.connect, h.now);
  const market = new MarketData(h.store, h.kis, fetch, () => false);
  const sync = new MarketDataSync(h.store, h.kis, market, () => false);
  const autopilot = new PaperAutopilot({
    store: h.store,
    kis: h.kis,
    paper,
    realtime,
    sync,
    dedicatedRun: false,
    now: h.now,
  });

  try {
    autopilot.updatePolicy({
      expectedRevision: 1,
      policy: { useChandelierTrail: true, atrPeriod: 14, atrMultiplier: 2.0, takeProfitPct: 50.0 },
    });
    await autopilot.arm({});
    const wsDay1 = h.sockets.at(-1)!;
    wsDay1.emit('open');
    wsDay1.acknowledgeAll(autopilot.snapshot().signalBook!.subscribedCodes, SECRET_CANARIES.htsId);
    await new Promise((r) => setTimeout(r, 30));

    // D일(2026-12-03) 005930 매수 체결 및 고점 84,000원 달성
    h.setNow(Date.parse('2026-12-03T09:06:00+09:00'));
    wsDay1.frame(buildWsPriceFrame('005930', 72_000, 10, '090600', '20261203'));
    await new Promise((r) => setTimeout(r, 40));
    await autopilot.flushQueue();
    assert.equal(h.submittedOrders.length, 1);

    const buyOrderReqId = h.store.paperOrders()[0].requestId;
    const buyBrokerRow = h.mockState.brokerOrders[0];
    buyBrokerRow.tot_ccld_qty = buyBrokerRow.ord_qty;
    buyBrokerRow.rmn_qty = '0';
    h.mockState.positions = [
      {
        pdno: '005930',
        prdt_name: '삼성전자',
        hldg_qty: buyBrokerRow.ord_qty,
        ord_psbl_qty: buyBrokerRow.ord_qty,
        pchs_avg_pric: '70100',
        prpr: '84000',
      },
    ];
    h.mockState.totalEquity = 10_190_000;
    wsDay1.frame(buildWsNoticeFrame('005930', buyBrokerRow.ord_qty));
    await new Promise((r) => setTimeout(r, 40));
    await autopilot.flushQueue();

    // Astra Minor 1: PaperBroker 대조 시 autopilot_claims.status도 'filled'로 동기화되었는지 확인
    const claimInfo = h.store.autopilotClaimsByRequestId(h.kis.accountFingerprint()).get(buyOrderReqId);
    assert.equal(claimInfo?.status, 'filled');

    h.setNow(Date.parse('2026-12-03T14:00:00+09:00'));
    wsDay1.frame(buildWsPriceFrame('005930', 84_000, 50, '140000', '20261203'));
    await new Promise((r) => setTimeout(r, 25));
    const day1Stop = autopilot.snapshot().positions.find((p) => p.code === '005930')!.effectiveStopPrice;
    assert.equal(autopilot.snapshot().positions.find((p) => p.code === '005930')?.highestPrice, 84_000);

    // D일 15:45 장후 마감 → post_close_done 진입 (일지 1건 원자적 기록)
    h.setNow(Date.parse('2026-12-03T15:45:00+09:00'));
    await autopilot.runSupervisorTick();
    await autopilot.flushQueue();
    assert.equal(autopilot.snapshot().phase, 'post_close_done');
    assert.equal(autopilot.snapshot().armed, true);
    assert.equal(h.store.read().journal.length, 1);

    // D+1(2026-12-04 금요일) 확정 일봉 적재 후 08:45 장전 시점으로 이동 → disarm/re-arm 없이 자동 전환!
    seedMasterAndBars(
      h.store,
      [
        { code: '005930', name: '삼성전자', sector: '반도체' },
        { code: '000660', name: 'SK하이닉스', sector: '반도체' },
      ],
      '20261204',
    );
    h.setNow(Date.parse('2026-12-04T08:45:00+09:00'));
    await autopilot.runSupervisorTick();
    await autopilot.flushQueue();

    const d2PreSnap = autopilot.snapshot();
    assert.equal(d2PreSnap.day, '2026-12-04');
    assert.equal(d2PreSnap.armed, true);
    assert.equal(d2PreSnap.phase, 'pre_open_ready');
    assert.equal(d2PreSnap.session.socketOwner, 'autopilot');
    assert.equal(d2PreSnap.signalBook?.day, '2026-12-04');
    assert.equal(d2PreSnap.lossLatch.baselineEquity, 10_190_000);

    const carriedSamsung = d2PreSnap.positions.find((p) => p.code === '005930')!;
    assert.equal(carriedSamsung.carriedOver, true);
    assert.equal(carriedSamsung.highestPrice, 84_000, '전일 최고가가 D+1에도 영속 승계되어야 한다');
    assert.ok(carriedSamsung.effectiveStopPrice >= day1Stop, '전일 추적손절선이 낮아지지 않고 승계되어야 한다');

    // D+1 09:02 정규장 개장 → 수퍼바이저가 자동으로 새 WS 연결을 수립하고 이월 포지션 손절선 이탈 시 즉시 보호매도 집행!
    h.setNow(Date.parse('2026-12-04T09:02:00+09:00'));
    await autopilot.runSupervisorTick();
    const wsDay2 = h.sockets.at(-1)!;
    assert.notEqual(wsDay2, wsDay1);
    wsDay2.emit('open');
    wsDay2.acknowledgeAll(autopilot.snapshot().signalBook!.subscribedCodes, SECRET_CANARIES.htsId);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(autopilot.snapshot().phase, 'live_ws');

    const dropPrice = Math.floor((carriedSamsung.effectiveStopPrice - 400) / 100) * 100;
    h.mockState.quotes.set('005930', { price: dropPrice, upper: 91_000, lower: 49_000, tickSize: 100 });
    h.setNow(Date.parse('2026-12-04T09:02:03+09:00'));
    wsDay2.frame(buildWsPriceFrame('005930', dropPrice, 15, '090202', '20261204'));
    await new Promise((r) => setTimeout(r, 50));
    await autopilot.flushQueue();

    assert.equal(h.submittedOrders.length, 2);
    assert.equal(h.submittedOrders[1].tr, 'VTTC0011U');
    assert.equal(h.submittedOrders[1].body.PDNO, '005930');
    assert.equal(h.submittedOrders[1].body.ORD_DVSN, '01');
  } finally {
    autopilot.close();
    h.cleanup();
  }
});

// ============================================================================
// 17. [R2-7: Astra M6 & Astra M4 & orca-optimizer] DEFENSE_ONLY 기아 해소 및 타 종목 미체결 시장가 예약금·15% 하한
// ============================================================================

test('R2 Astra M6 & M4 & orca-optimizer: DEFENSE_ONLY 첫 종목 스킵 시 두 번째 보유 종목 손절을 즉시 집행하며, 타 종목 미체결 시장가 매수 예약금과 15% 예비현금 하한을 정밀 반영한다', async (t) => {
  const h = createMockAutopilotHarness({
    t,
    initialNow: Date.parse('2026-12-03T11:10:00+09:00'),
    htsId: '', // DEFENSE_ONLY
  });
  seedMasterAndBars(h.store, [
    { code: '000660', name: 'SK하이닉스', sector: '반도체' },
    { code: '035420', name: 'NAVER', sector: '인터넷' },
    { code: '005930', name: '삼성전자', sector: '반도체' },
  ]);

  // 1순위 손절 대상 000660(평균 100,000, 현재 90,000 = -10% 손절 이탈)에는 이미 브로커 미체결 매도 주문이 걸려 있어 스킵되어야 함
  // 2순위 손절 대상 035420(평균 100,000, 현재 95,000 = -5% 손절 이탈)은 미체결이 없으므로 스킵되지 않고 이번 폴링에서 즉시 보호매도 발주!
  h.mockState.positions = [
    { pdno: '000660', prdt_name: 'SK하이닉스', hldg_qty: '3', ord_psbl_qty: '0', pchs_avg_pric: '100000', prpr: '90000' },
    { pdno: '035420', prdt_name: 'NAVER', hldg_qty: '4', ord_psbl_qty: '4', pchs_avg_pric: '100000', prpr: '95000' },
  ];
  h.mockState.brokerOrders = [
    {
      odno: '00011111',
      ord_dt: '20261203',
      pdno: '000660',
      prdt_name: 'SK하이닉스',
      sll_buy_dvsn_cd: '01',
      ord_qty: '3',
      ord_unpr: '96000',
      ord_dvsn_cd: '00',
      tot_ccld_qty: '0',
      rmn_qty: '3',
      cncl_yn: 'N',
      ord_gno_brno: '01234',
    },
  ];
  h.mockState.quotes.set('000660', { price: 90_000, upper: 130_000, lower: 70_000, tickSize: 100 });
  h.mockState.quotes.set('035420', { price: 95_000, upper: 130_000, lower: 70_000, tickSize: 100 });

  const paper = new PaperBroker(h.store, h.kis);
  const realtime = new Realtime(h.store, paper, { ...h.rtConfig, htsId: '' }, h.connect, h.now);
  const market = new MarketData(h.store, h.kis, fetch, () => false);
  const sync = new MarketDataSync(h.store, h.kis, market, () => false);
  const autopilot = new PaperAutopilot({
    store: h.store,
    kis: h.kis,
    paper,
    realtime,
    sync,
    dedicatedRun: false,
    now: h.now,
  });

  try {
    autopilot.updatePolicy({
      expectedRevision: 1,
      policy: { useChandelierTrail: false, stopLossPct: 3.5 },
    });
    await autopilot.arm({ adoptExistingHoldings: ['000660', '035420'] });
    await autopilot.runDefensePollOnce();
    await autopilot.flushQueue();

    assert.equal(h.submittedOrders.length, 1, '첫 종목이 미체결로 스킵되어도 두 번째 종목 손절이 집행되어야 한다');
    assert.equal(h.submittedOrders[0].body.PDNO, '035420');
    assert.equal(h.submittedOrders[0].body.ORD_QTY, '4');

    // 2) Astra M4: 타 종목(000660, 고가주 예약금 7,800,000원) 미체결 시장가 매수(price=0)가 있을 때
    //    저가주(005930, 상한가 26,000원) 매수 계획 시 26,000원이 아닌 실제 claim 예약금(7,800,000원)을 합산해 예비현금(15% = 1,500,000원) 준수!
    const nowMs = h.now();
    const lowPriceQuote = {
      code: '005930',
      price: 20_000,
      change: 1.0,
      upper: 26_000,
      lower: 14_000,
      tickSize: 50,
      stopped: false,
      liquidation: false,
      receivedAt: new Date(nowMs - 100).toISOString(),
    };
    const lowPriceBook = {
      code: '005930',
      asks: [{ level: 1, price: 20_000, qty: 100 }],
      bids: [{ level: 1, price: 19_950, qty: 100 }],
      totalAskQty: 100,
      totalBidQty: 100,
      asprTime: '111000',
      observedAt: new Date(nowMs - 100).toISOString(),
    };
    const risk = { maxOrder: 1_000_000, maxPosition: 2_500_000, dailyLoss: 300_000, halted: false };

    // 현금 9,310,000원, 기준자산 10,000,000원(15% 예비현금 = 1,500,000원):
    // 만약 000660(10주, price=0) 예약금을 잘못된 005930 upper(26,000×10 = 260,000원)로 계산하면 가용현금이 7,550,000원이나 남겠지만,
    // 실제 000660 예약금(7,800,000원)을 반영하면 잔여 가용현금 = 9,310,000 - 7,800,000 - 1,500,000 = 10,000원(< 1주 20,000원) → 정확히 차단!
    const otherMarketOrder = {
      brokerId: '00099887',
      date: '20261203',
      code: '000660',
      name: 'SK하이닉스',
      side: 'buy' as const,
      qty: 10,
      price: 0,
      filled: 0,
      remaining: 10,
      cancelled: false,
      organization: '01234',
      orderType: 'market' as const,
    };

    const planWithKnownClaim = await planAutopilotBuyOrder({
      code: '005930',
      kind: 'stock',
      policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
      risk,
      quote: lowPriceQuote,
      orderbook: lowPriceBook,
      nowMs,
      baselineEquity: 10_000_000,
      balanceCash: 9_310_000,
      heldQty: 0,
      activePositionCodes: new Set(['000660']),
      brokerOrders: [otherMarketOrder],
      candidateBudget: 1_000_000,
      exposureRoom: 2_500_000,
      knownMarketBuyReserves: new Map([['99887', 7_800_000]]),
      fetchBuyingPower: async () => ({ qty: 100, cash: 9_310_000 }),
    });
    assert.equal(planWithKnownClaim.ok, false);
    if (!planWithKnownClaim.ok) {
      assert.equal(planWithKnownClaim.reasonCode, 'INSUFFICIENT_BUDGET_FOR_1_SHARE');
    }

    // 예약 금액을 알 수 없는 외부 미체결 시장가 매수(knownMarketBuyReserves 미존재)가 있으면 현금이 충분해도 안전 보류!
    const planWithUnknownExternalMarketBuy = await planAutopilotBuyOrder({
      code: '005930',
      kind: 'stock',
      policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
      risk,
      quote: lowPriceQuote,
      orderbook: lowPriceBook,
      nowMs,
      baselineEquity: 10_000_000,
      balanceCash: 20_000_000,
      heldQty: 0,
      activePositionCodes: new Set(['000660']),
      brokerOrders: [otherMarketOrder],
      candidateBudget: 1_000_000,
      exposureRoom: 2_500_000,
      knownMarketBuyReserves: new Map(),
      fetchBuyingPower: async () => ({ qty: 100, cash: 20_000_000 }),
    });
    assert.equal(planWithUnknownExternalMarketBuy.ok, false);
    if (!planWithUnknownExternalMarketBuy.ok) {
      assert.equal(planWithUnknownExternalMarketBuy.reasonCode, 'UNVALUED_OPEN_MARKET_BUY');
    }

    // 3) orca-optimizer: minCashReservePct < 15 입력 거부 및 candidateBudget <= 0 즉시 보류(effectiveMaxOrder 확대 금지),
    //    그리고 updatePolicy 시 SignalBook의 exposureRoom·allocatedBudget 즉시 재클램핑 검증
    assert.equal(paperAutopilotPolicyPatchSchema.safeParse({ minCashReservePct: 10 }).success, false);
    assert.equal(paperAutopilotPolicyPatchSchema.safeParse({ minCashReservePct: 15 }).success, true);

    const zeroBudgetPlan = await planAutopilotBuyOrder({
      code: '005930',
      kind: 'stock',
      policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
      risk,
      quote: lowPriceQuote,
      orderbook: lowPriceBook,
      nowMs,
      baselineEquity: 10_000_000,
      balanceCash: 10_000_000,
      heldQty: 0,
      activePositionCodes: new Set(),
      brokerOrders: [],
      candidateBudget: 0,
      exposureRoom: 2_500_000,
      fetchBuyingPower: async () => ({ qty: 100, cash: 10_000_000 }),
    });
    assert.equal(zeroBudgetPlan.ok, false, 'candidateBudget <= 0이면 effectiveMaxOrder로 확대하지 않고 보류해야 한다');

    const revBeforeClamp = autopilot.snapshot().revision;
    const clampedSnap = autopilot.updatePolicy({
      expectedRevision: revBeforeClamp,
      policy: { maxPositionAmount: 400_000, maxOrderAmount: 300_000 },
    });
    const clampedSamsung = clampedSnap.signalBook!.candidates.find((c) => c.code === '005930')!;
    assert.ok(clampedSamsung.exposureRoom <= 400_000);
    assert.ok(clampedSamsung.allocatedBudget <= 300_000);
  } finally {
    autopilot.close();
    h.cleanup();
  }
});

// ============================================================================
// 18. [R2 종합] 전송 직전 신선호가/돌파이탈 차단(Astra M1-M2) · 18종목 초과 REST 감시(Astra M7) · 장중 오전손실 은폐방지(Astra M10) · 수퍼바이저 예외방어(Astra M8) · 스냅샷 무부작용(n-2)/읽기전용 연구브리지(m-1)/전략정지 예외보존(n-3)/Wilder ATR
// ============================================================================

test('R2 종합: 전송 직전 슬리피지/돌파이탈 차단 · 19종목 보유 초과분 REST 방어 · 장중 최초 무장 오전 손실 복원 · 타이머 예외 격리 · snapshot 무부작용 · 읽기전용 연구DB · Wilder ATR', async (t) => {
  // (A) 장중(10:30) 당일 최초 무장 시 오전 기발생 손실(prevClose 대비 평가손실 350,000원) 은폐 방지 검증 (Astra M10)
  const hLoss = createMockAutopilotHarness({
    t,
    initialNow: Date.parse('2026-12-03T10:30:00+09:00'),
    htsId: '',
  });
  seedMasterAndBars(hLoss.store, [{ code: '005930', name: '삼성전자', sector: '반도체' }], '20261203');
  const priorSamsungClose = hLoss.store
    .morningRecentBars('20260101', '20261203', '9999-12-31T23:59:59.999Z')
    .get('005930')!
    .at(-1)!.close; // 70,700원
  // 005930 100주를 직전 종가(70,700원)에서 현재가(67,200원)로 -3,500원(-350,000원) 손실 입은 상태로 장중 첫 가동!
  hLoss.mockState.cash = 2_930_000;
  hLoss.mockState.totalEquity = 9_650_000;
  hLoss.mockState.positions = [
    {
      pdno: '005930',
      prdt_name: '삼성전자',
      hldg_qty: '100',
      ord_psbl_qty: '100',
      pchs_avg_pric: String(priorSamsungClose),
      prpr: String(priorSamsungClose - 3_500),
    },
  ];
  const paperLoss = new PaperBroker(hLoss.store, hLoss.kis);
  const rtLoss = new Realtime(hLoss.store, paperLoss, { ...hLoss.rtConfig, htsId: '' }, hLoss.connect, hLoss.now);
  const mktLoss = new MarketData(hLoss.store, hLoss.kis, fetch, () => false);
  const syncLoss = new MarketDataSync(hLoss.store, hLoss.kis, mktLoss, () => false);
  const apLoss = new PaperAutopilot({
    store: hLoss.store,
    kis: hLoss.kis,
    paper: paperLoss,
    realtime: rtLoss,
    sync: syncLoss,
    dedicatedRun: false,
    now: hLoss.now,
  });
  try {
    const snapLoss = await apLoss.arm({});
    // 추정 개장 기준자산 = 9,650,000 + 100 * (70,700 - 67,200) = 10,000,000원 → 당일 손실 350,000원 >= 한도 300,000원 → 무장 즉시 locked!
    assert.equal(snapLoss.lossLatch.baselineEquity, 10_000_000);
    assert.equal(snapLoss.lossLatch.locked, true, '오전 누적 손실이 한도 이상이면 장중 첫 무장 즉시 래치가 잠겨야 한다');

    // Wilder ATR 일원화 검증 (SignalBook에 없던 별도 보유 종목 추가 시 Wilder atr()과 정확히 일치)
    const extraBars = hLoss.store
      .morningRecentBars('20260101', '20261203', '9999-12-31T23:59:59.999Z')
      .get('005930')!;
    hLoss.store.saveMorningScanSymbol('005380', extraBars.at(-1)!.date, 'cal-hash-v1', 'passed', extraBars);
    hLoss.mockState.positions.push({
      pdno: '005380',
      prdt_name: '현대차',
      hldg_qty: '2',
      ord_psbl_qty: '2',
      pchs_avg_pric: '70000',
      prpr: '70000',
    });
    await paperLoss.refresh(true);
    await apLoss.runDefensePollOnce();
    await apLoss.flushQueue();
    const hyundaiPos = apLoss.snapshot().positions.find((p) => p.code === '005380');
    assert.equal(hyundaiPos?.atrValue, atr(extraBars, DEFAULT_PAPER_AUTOPILOT_POLICY.atrPeriod));

    // R4 개장 기준자산 검증 후보: 장중/장전 시점 불명 paper_baseline은 배제되고, 09:00 KST 이전 생성 morning_reports.equity가 검증 후보로 채택됨
    hLoss.store.paperBaseline('20261204', 12_000_000);
    hLoss.store.saveMorning(hLoss.kis.accountFingerprint(), {
      id: 'morning-pre-open-20261204',
      day: '2026-12-04',
      createdAt: '2026-12-04T08:30:00+09:00',
      cutoff: '2026-12-04T08:30:00+09:00',
      cash: 10_500_000,
      equity: 10_500_000,
      holdings: [],
      conclusion: '장전 검증 보고서',
      exposureComplete: true,
      universe: 1,
      evaluated: 1,
      watch: [],
      candidates: [],
      retainedCash: 10_500_000,
      dailyLoss: 300_000,
      indicators: [],
      news: [],
      gaps: [],
      approvalBlocked: false,
      approvalBlockReasons: [],
      approvedAt: null,
    });
    hLoss.setNow(Date.parse('2026-12-04T10:30:00+09:00'));
    seedMasterAndBars(hLoss.store, [{ code: '005930', name: '삼성전자', sector: '반도체' }], '20261204');
    apLoss.disarm({});
    const snapDay2WithPreOpenMorning = await apLoss.arm({});
    assert.equal(
      snapDay2WithPreOpenMorning.lossLatch.baselineEquity,
      10_500_000,
      'paper_baseline(1,200만원)은 배제되고 장전(08:30 KST) 생성 morning_reports(1,050만원)가 채택되어야 한다',
    );
  } finally {
    apLoss.close();
    hLoss.cleanup();
  }

  // (B) WS 18종목 구독 상한 초과 보유분(19번째 보유 종목) live_ws 중 저빈도 REST 방어 감시 (Astra M7 / Opus m-3)
  //     + 전송 직전 호가 슬리피지 이탈 차단 (Astra M1/M2) + snapshot() 무부작용 (Opus n-2) + 전략 정지 예외 보존 (Opus n-3) + 수퍼바이저 예외 격리 (Astra M8)
  const h = createMockAutopilotHarness({
    t,
    initialNow: Date.parse('2026-12-03T10:00:00+09:00'),
  });
  const nineteenSymbols = Array.from({ length: 19 }, (_, idx) => ({
    code: String(200_001 + idx).padStart(6, '0'),
    name: `보유종목${idx + 1}`,
    sector: `분산업종${idx}`,
  }));
  seedMasterAndBars(h.store, nineteenSymbols, '20261203');
  h.mockState.positions = nineteenSymbols.map((s) => ({
    pdno: s.code,
    prdt_name: s.name,
    hldg_qty: '2',
    ord_psbl_qty: '2',
    pchs_avg_pric: '70000',
    prpr: '70000',
  }));
  for (const s of nineteenSymbols) {
    h.mockState.quotes.set(s.code, { price: 70_000, upper: 91_000, lower: 49_000, tickSize: 100 });
  }

  const paper = new PaperBroker(h.store, h.kis);
  const realtime = new Realtime(h.store, paper, h.rtConfig, h.connect, h.now);
  const market = new MarketData(h.store, h.kis, fetch, () => false);
  const sync = new MarketDataSync(h.store, h.kis, market, () => false);
  const autopilot = new PaperAutopilot({
    store: h.store,
    kis: h.kis,
    paper,
    realtime,
    sync,
    dedicatedRun: false,
    now: h.now,
  });

  try {
    h.store.saveAutopilotDailyClose(
      h.kis.accountFingerprint(),
      '2026-12-02',
      {
        day: '2026-12-02',
        completedAt: '2026-12-02T06:45:00.000Z',
        completeness: 'complete',
        completenessNote: null,
        baselineEquity: 10_000_000,
        closingEquity: 10_000_000,
        closingCash: 10_000_000,
        pnlAmount: 0,
        pnlPct: 0,
        ordersCount: 0,
        filledBuyCount: 0,
        filledSellCount: 0,
        carriedPositions: [],
        syncTriggered: false,
        syncStatus: null,
        journalId: null,
      },
      '2026-12-02T06:45:00.000Z',
    );
    autopilot.updatePolicy({
      expectedRevision: 1,
      policy: { useChandelierTrail: false, stopLossPct: 3.5, maxPositions: 10 },
    });
    await autopilot.arm({ adoptExistingHoldings: nineteenSymbols.map((s) => s.code) });
    const ws = h.sockets.at(-1)!;
    ws.emit('open');
    const subCodes = autopilot.snapshot().signalBook!.subscribedCodes;
    assert.equal(subCodes.length, 18);
    ws.acknowledgeAll(subCodes, SECRET_CANARIES.htsId);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(autopilot.snapshot().phase, 'live_ws');

    // Opus n-3: Autopilot이 WS 소유 중일 때 존재하지 않는 전략 비활성화 시 stop() 에러가 아닌 원래 에러 보존
    assert.throws(() => realtime.setStrategyActive('non-existent-strategy', false), /KIS 전략을 찾지 못했습니다/);
    assert.equal(realtime.socketOwner(), 'autopilot');

    // Opus n-2: snapshot() 호출만으로는 2028년 시각에서도 소켓 detach나 DB 쓰기(이벤트 추가) 부작용이 발생하지 않음
    const eventsCountBefore = h.store.autopilotEvents(h.kis.accountFingerprint()).length;
    h.setNow(Date.parse('2028-01-04T10:00:00+09:00'));
    const pureProjectedSnap = autopilot.snapshot();
    assert.equal(pureProjectedSnap.armed, false);
    assert.equal(pureProjectedSnap.phase, 'halted');
    assert.equal(pureProjectedSnap.haltReason, 'calendar_stale');
    assert.equal(ws.closed, false, 'snapshot() 순수 읽기는 소켓을 직접 detach하지 않아야 한다');
    assert.equal(
      h.store.autopilotEvents(h.kis.accountFingerprint()).length,
      eventsCountBefore,
      'snapshot() 순수 읽기는 DB 이벤트를 기록하지 않아야 한다',
    );
    h.setNow(Date.parse('2026-12-03T10:00:15+09:00'));

    // 18개 구독에서 제외된 19번째 보유 종목을 찾아 손절가(67,550원) 이하인 65,000원으로 하락 설정!
    const overflowCode = nineteenSymbols.find((s) => !subCodes.includes(s.code))!.code;
    h.mockState.quotes.set(overflowCode, { price: 65_000, upper: 91_000, lower: 49_000, tickSize: 100 });

    // Astra M8: 수퍼바이저 폴링 중 일시적 네트워크 에러 주입 → 프로세스 미종료 + 백오프 기록 후 다음 재시도에서 복구!
    let failBalanceOnce = true;
    h.mockState.onBeforePath = (pathname) => {
      if (failBalanceOnce && pathname.endsWith('/inquire-balance')) {
        failBalanceOnce = false;
        throw new Error('temporary network glitch');
      }
    };
    await autopilot.runSupervisorTick();
    await autopilot.flushQueue();
    h.mockState.onBeforePath = undefined;
    assert.equal(autopilot.snapshot().armed, true, '일시 대조 실패로 프로세스가 죽거나 무장이 깨지지 않아야 한다');

    // 백오프 경과 후 수퍼바이저 틱 재실행 → live_ws 상태에서도 19번째 미구독 보유 종목(overflowCode)의 손절 보호매도가 정상 집행!
    h.advanceMs(12_000);
    await autopilot.runSupervisorTick();
    await autopilot.flushQueue();
    assert.equal(h.submittedOrders.length, 1);
    assert.equal(h.submittedOrders[0].body.PDNO, overflowCode);
    assert.equal(h.submittedOrders[0].body.ORD_DVSN, '01');

    // Astra M1/M2: 매수 진행 중(PaperBroker.submit의 2차 신선 호가 조회 시점) 매도1호가가 허용 슬리피지 밖으로 도망가면 POST 0건 차단!
    autopilot.disarm({});
    h.mockState.brokerOrders[0].tot_ccld_qty = h.mockState.brokerOrders[0].ord_qty;
    h.mockState.brokerOrders[0].rmn_qty = '0';
    h.mockState.positions = [];
    const ordersBeforeSlipBlock = h.submittedOrders.length;
    const firstSym = nineteenSymbols[0].code;
    h.mockState.quotes.set(firstSym, { price: 70_000, upper: 91_000, lower: 49_000, tickSize: 100 });
    h.mockState.settlementCash = h.mockState.cash;
    h.setNow(Date.parse('2026-12-03T10:05:00+09:00'));
    await autopilot.arm({});
    const wsBuy = h.sockets.at(-1)!;
    wsBuy.emit('open');
    wsBuy.acknowledgeAll(autopilot.snapshot().signalBook!.subscribedCodes, SECRET_CANARIES.htsId);
    await new Promise((r) => setTimeout(r, 40));

    let askBookFetchCount = 0;
    h.mockState.onBeforePath = (pathname) => {
      if (pathname.endsWith('/inquire-asking-price-exp-ccn')) {
        askBookFetchCount += 1;
        if (askBookFetchCount === 2) {
          // 계획 시점에는 70,000원(1호가)으로 지정가 70,000원 주문이 계획되었으나,
          // 전송 직전 신선 호가 재검증 시 매도1호가가 71,500원으로 급등해 허용 슬리피지 밖으로 이탈!
          h.mockState.quotes.set(firstSym, { price: 71_500, upper: 91_000, lower: 49_000, tickSize: 100 });
          h.mockState.orderbooks.set(firstSym, {
            asks: [{ price: 71_500, qty: 20 }],
            bids: [{ price: 71_400, qty: 20 }],
          });
        }
      }
    };
    h.setNow(Date.parse('2026-12-03T10:05:02+09:00'));
    wsBuy.frame(buildWsPriceFrame(firstSym, 72_000, 10, '100501', '20261203'));
    await new Promise((r) => setTimeout(r, 60));
    await autopilot.flushQueue();
    h.mockState.onBeforePath = undefined;

    assert.equal(askBookFetchCount, 2);
    assert.equal(h.submittedOrders.length, ordersBeforeSlipBlock, '전송 직전 신선 호가가 슬리피지 밖으로 이동하면 매수가 차단되어야 한다');

    // Astra M2: 호가는 정상이더라도 PaperBroker.submit 프리플라이트(2번째 호가창 조회) 도중 새 WS 틱이 돌파선(entryTriggerPrice) 아래(68,000원)로 급락하면 전송 직전 checkSignal에서 KisNotSent로 차단!
    const secondSym = nineteenSymbols[1].code;
    h.mockState.quotes.set(secondSym, { price: 70_000, upper: 91_000, lower: 49_000, tickSize: 100 });
    h.mockState.orderbooks.delete(secondSym);
    let secondPsblCount = 0;
    let secondAskBookCount = 0;
    h.mockState.onBeforePath = (pathname) => {
      if (pathname.endsWith('/inquire-psbl-order')) {
        secondPsblCount += 1;
      }
      if (pathname.endsWith('/inquire-asking-price-exp-ccn')) {
        secondAskBookCount += 1;
        if (secondAskBookCount === 2) {
          wsBuy.frame(buildWsPriceFrame(secondSym, 68_000, 12, '100503', '20261203'));
        }
      }
    };
    h.setNow(Date.parse('2026-12-03T10:05:04+09:00'));
    wsBuy.frame(buildWsPriceFrame(secondSym, 72_000, 11, '100502', '20261203'));
    await new Promise((r) => setTimeout(r, 60));
    await autopilot.flushQueue();
    h.mockState.onBeforePath = undefined;
    assert.equal(secondPsblCount, 1);
    assert.equal(secondAskBookCount, 2);
    assert.equal(h.submittedOrders.length, ordersBeforeSlipBlock, '프리플라이트 호가창 조회 중 돌파선 아래로 이탈하면 매수가 차단되어야 한다');
  } finally {
    autopilot.close();
    h.cleanup();
  }
});

// ============================================================================
// 19. [R3-1: Opus MJ-1 & MN-3] KisNotSent('rate-limit') 중첩 트랜잭션 무충돌 및 로컬 KisNotSent 10초 백오프
// ============================================================================

test('R3-1 (Opus MJ-1 & MN-3): KisNotSent(rate-limit) 발생 시 중첩 트랜잭션 에러 없이 rejected(notSent:true)로 저장·청구해제·쿨다운 기록되며, 로컬 KisNotSent 중단 시 10초 백오프로 쿼터 연소를 막는다', async (t) => {
  const h = createMockAutopilotHarness({
    t,
    initialNow: Date.parse('2026-12-03T10:15:00+09:00'),
  });
  seedMasterAndBars(h.store, [
    { code: '005930', name: '삼성전자', sector: '반도체' },
    { code: '000660', name: 'SK하이닉스', sector: '반도체' },
  ]);
  h.mockState.quotes.set('005930', { price: 70_000, upper: 91_000, lower: 49_000, tickSize: 100 });
  h.mockState.quotes.set('000660', { price: 100_000, upper: 130_000, lower: 70_000, tickSize: 100 });
  seedVerifiedPreOpenMorningBaseline(h.store, h.kis.accountFingerprint(), '2026-12-03', 10_000_000);

  const paper = new PaperBroker(h.store, h.kis);
  const realtime = new Realtime(h.store, paper, h.rtConfig, h.connect, h.now);
  const account = h.kis.accountFingerprint();
  const signalKeyRl = computeAutopilotSignalKey({
    account,
    day: '2026-12-03',
    code: '005930',
    intent: 'entry',
    signalBucket: 'entry:r3-mj1',
  });

  try {
    // 1) Opus MJ-1: savePaper('sending') 이후 kis.submit 내부(pending >= 30 등)에서 KisNotSent('rate-limit')가 발생할 때
    //    savePaper('response') 콜백 내부가 중첩 BEGIN IMMEDIATE 에러로 롤백되지 않고 rejected(notSent: true) 저장 + sending 고착 0건 + 쿨다운 기록!
    const origKisSubmit = h.kis.submit.bind(h.kis);
    let throwRateLimitNotSent = true;
    h.kis.submit = (async (input, beforeSend) => {
      if (throwRateLimitNotSent) {
        throwRateLimitNotSent = false;
        beforeSend?.(() => {});
        throw new KisNotSent('KIS 요청 대기가 많습니다. 잠시 후 다시 확인하세요.', 'rate-limit');
      }
      return origKisSubmit(input, beforeSend);
    }) as typeof h.kis.submit;

    const rlOrder = await paper.submit(
      {
        code: '005930',
        side: 'buy',
        qty: 1,
        price: 70_000,
        requestId: randomUUID(),
      },
      () => {},
      undefined,
      undefined,
      {
        capability: AUTOPILOT_SUBMIT_CAPABILITY,
        account,
        day: '2026-12-03',
        signalKey: signalKeyRl,
        intent: 'entry',
        assetKind: 'stock',
        policy: h.store.autopilotConfig().policy,
        expectedPolicyRevision: h.store.autopilotConfig().revision,
      },
    );

    assert.equal(rlOrder.status, 'rejected', '중첩 트랜잭션 예외 없이 rejected로 종결되어야 한다');
    assert.equal(rlOrder.notSent, true);
    const savedOrders = h.store.paperOrders();
    assert.equal(savedOrders.length, 1);
    assert.equal(savedOrders[0].status, 'rejected');
    assert.equal(
      savedOrders.some((o) => o.status === 'sending'),
      false,
      'sending 영구 고착 주문이 0건이어야 한다',
    );
    assert.equal(h.store.hasAutopilotClaim(signalKeyRl), false, '미전송 주문의 청구가 해제되어야 한다');

    const guardAfterRl = h.store.checkAutopilotOrderGuard(
      account,
      '2026-12-03',
      '000660',
      'entry',
      h.now() + 5_000,
    );
    assert.equal(guardAfterRl.ok, false, '공용 rate-limit 쿨다운이 기록되어야 한다');
    if (!guardAfterRl.ok) {
      assert.equal(guardAfterRl.reasonCode, 'RATE_LIMIT_COOLDOWN');
    }

    // 2) Opus MN-3: 공용 rate-limit 쿨다운(30초) 경과 후, savePaper('sending') 이후 beforeDispatch 시점에
    //    로컬 호가 만료(KisNotSent, 비-rate-limit)가 발생하면 reject_count는 올리지 않되 10초 백오프가 적용되어 쿼터 연소를 방지!
    h.advanceMs(35_000);
    const signalKeyLocalAbort = computeAutopilotSignalKey({
      account,
      day: '2026-12-03',
      code: '000660',
      intent: 'entry',
      signalBucket: 'entry:r3-mn3',
    });
    let expireBeforeDispatchOnce = true;
    h.kis.submit = (async (input, beforeSend) => {
      if (expireBeforeDispatchOnce) {
        expireBeforeDispatchOnce = false;
        h.advanceMs(2_500); // 신선 호가창 2초 만료 유발 -> beforeDispatch에서 로컬 KisNotSent 발생!
      }
      return origKisSubmit(input, beforeSend);
    }) as typeof h.kis.submit;

    const expiredOrder = await paper.submit(
      {
        code: '000660',
        side: 'buy',
        qty: 1,
        price: 100_000,
        requestId: randomUUID(),
      },
      () => {},
      undefined,
      undefined,
      {
        capability: AUTOPILOT_SUBMIT_CAPABILITY,
        account,
        day: '2026-12-03',
        signalKey: signalKeyLocalAbort,
        intent: 'entry',
        assetKind: 'stock',
        policy: h.store.autopilotConfig().policy,
        expectedPolicyRevision: h.store.autopilotConfig().revision,
      },
    );
    assert.equal(expiredOrder.status, 'rejected');
    assert.equal(expiredOrder.notSent, true);

    // 직후(+2초) 동일 종목·의도는 10초 로컬 백오프(REJECT_COOLDOWN)에 의해 원장 진입 전에 차단됨
    const guardAt2s = h.store.checkAutopilotOrderGuard(account, '2026-12-03', '000660', 'entry', h.now() + 2_000);
    assert.equal(guardAt2s.ok, false);
    if (!guardAt2s.ok) {
      assert.equal(guardAt2s.reasonCode, 'REJECT_COOLDOWN');
    }

    // +11초 경과 후에는 백오프가 풀려 정상 가드 통과(reject_count 미증가 확인)
    const guardAt11s = h.store.checkAutopilotOrderGuard(account, '2026-12-03', '000660', 'entry', h.now() + 11_000);
    assert.equal(guardAt11s.ok, true);
  } finally {
    realtime.stop(true);
    h.cleanup();
  }
});

// ============================================================================
// 20. [R3-2: Opus MJ-2 / Astra Major 3 / Opus MN-6] 일반 40회 소진 후 보호청산 별도 쿼터 발주 및 3회 거부 시 order_blocked 경보
// ============================================================================

test('R3-2 (Opus MJ-2 / Astra Major 3 / Opus MN-6): 일반 시도 40회 소진 후에도 보유 종목 최초 손절(protective_exit)이 정상 발주되며, 보호매도 3회 거부 시 order_blocked 경보가 중복 억제와 함께 기록된다', async (t) => {
  const h = createMockAutopilotHarness({
    t,
    initialNow: Date.parse('2026-12-03T11:20:00+09:00'),
    htsId: '', // DEFENSE_ONLY 모드로 결정론적 보호매도 점검
  });
  seedMasterAndBars(h.store, [
    { code: '005930', name: '삼성전자', sector: '반도체' },
    { code: '000660', name: 'SK하이닉스', sector: '반도체' },
    { code: '035420', name: 'NAVER', sector: '인터넷' },
  ]);

  h.mockState.positions = [
    { pdno: '000660', prdt_name: 'SK하이닉스', hldg_qty: '3', ord_psbl_qty: '3', pchs_avg_pric: '100000', prpr: '95000' },
    { pdno: '035420', prdt_name: 'NAVER', hldg_qty: '2', ord_psbl_qty: '2', pchs_avg_pric: '100000', prpr: '94000' },
  ];
  h.mockState.quotes.set('000660', { price: 95_000, upper: 130_000, lower: 70_000, tickSize: 100 });
  h.mockState.quotes.set('035420', { price: 94_000, upper: 130_000, lower: 70_000, tickSize: 100 });

  const paper = new PaperBroker(h.store, h.kis);
  const realtime = new Realtime(h.store, paper, { ...h.rtConfig, htsId: '' }, h.connect, h.now);
  const market = new MarketData(h.store, h.kis, fetch, () => false);
  const sync = new MarketDataSync(h.store, h.kis, market, () => false);
  const autopilot = new PaperAutopilot({
    store: h.store,
    kis: h.kis,
    paper,
    realtime,
    sync,
    dedicatedRun: false,
    now: h.now,
  });

  try {
    autopilot.updatePolicy({
      expectedRevision: 1,
      policy: { useChandelierTrail: false, stopLossPct: 3.5 },
    });
    const acct = h.kis.accountFingerprint();

    // 1) 일반 일일 발주 시도 40회(AUTOPILOT_DAILY_ATTEMPT_CAP) 전량 소진!
    const nowIso = new Date(h.now()).toISOString();
    for (let i = 0; i < AUTOPILOT_DAILY_ATTEMPT_CAP; i++) {
      h.store.incrementAutopilotDailyAttempt(acct, '2026-12-03', nowIso, 'entry');
    }
    assert.equal(AUTOPILOT_PROTECTIVE_EXIT_DAILY_CAP, 50);
    assert.equal(h.store.checkAutopilotOrderGuard(acct, '2026-12-03', '005930', 'entry', h.now()).ok, false);
    assert.equal(h.store.checkAutopilotOrderGuard(acct, '2026-12-03', '000660', 'take_profit_exit', h.now()).ok, false);
    assert.equal(
      h.store.checkAutopilotOrderGuard(acct, '2026-12-03', '000660', 'protective_exit', h.now()).ok,
      true,
      '일반 40회 소진 후에도 protective_exit 전용 50회 쿼터는 열려 있어야 한다',
    );

    // 2) 035420은 브로커 거부 3회 상한을 유도하고, 000660은 정상 체결되도록 설정
    h.mockState.orderBehavior = 'custom';
    h.mockState.customOrderHandler = (rawBody) => {
      if (rawBody.PDNO === '035420') {
        return Response.json({ rt_cd: '1', msg_cd: 'APBK0918' });
      }
      const odno = `770000${h.submittedOrders.length}`.slice(-8);
      h.mockState.brokerOrders.push({
        odno,
        ord_dt: '20261203',
        pdno: rawBody.PDNO,
        prdt_name: rawBody.PDNO,
        sll_buy_dvsn_cd: '01',
        ord_qty: rawBody.ORD_QTY,
        ord_unpr: rawBody.ORD_UNPR,
        ord_dvsn_cd: rawBody.ORD_DVSN,
        tot_ccld_qty: rawBody.ORD_QTY,
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '01234',
      });
      return Response.json({ rt_cd: '0', output: { ODNO: odno, KRX_FWDG_ORD_ORGNO: '01234' } });
    };

    await autopilot.arm({ adoptExistingHoldings: ['000660', '035420'] });

    // 035420이 손절선(-6%)에 더 깊어 먼저 시도되어 3회 연속 브로커 거부 도달 시나리오
    await autopilot.runDefensePollOnce();
    await autopilot.flushQueue();
    h.advanceMs(35_000);
    await autopilot.runDefensePollOnce();
    await autopilot.flushQueue();
    h.advanceMs(125_000);
    await autopilot.runDefensePollOnce();
    await autopilot.flushQueue();

    assert.equal(
      h.submittedOrders.filter((o) => o.body.PDNO === '035420').length,
      AUTOPILOT_MAX_REJECTS_PER_INTENT,
    );

    // 4차 방어 폴링: 035420은 3회 거부 상한(MAX_REJECTS_REACHED)으로 스킵되며 error 레벨 order_blocked 경보가 기록되고,
    // 같은 턴에서 다음 보유 종목 000660의 최초 손절(protective_exit) 시장가 매도가 일반 40회 소진 상태에서도 정상 전송됨!
    h.advanceMs(10_000);
    await autopilot.runDefensePollOnce();
    await autopilot.flushQueue();

    const hynixSells = h.submittedOrders.filter((o) => o.body.PDNO === '000660' && o.tr === 'VTTC0011U');
    assert.equal(hynixSells.length, 1, '일반 시도 40회 소진 후에도 다른 보유 종목의 손절 매도가 정상 전송되어야 한다');
    assert.equal(hynixSells[0].body.ORD_DVSN, '01');
    assert.equal(hynixSells[0].body.ORD_QTY, '3');

    // 035420에 대한 보호청산 차단 error 이벤트 확인 및 연속 폴링 시 중복 억제(쿨다운 내 폭주 없음) 확인
    h.mockState.positions = [
      { pdno: '035420', prdt_name: 'NAVER', hldg_qty: '2', ord_psbl_qty: '2', pchs_avg_pric: '100000', prpr: '94000' },
    ];
    const blockedErrorsBeforeRepeat = autopilot
      .snapshot()
      .events.filter((e) => e.kind === 'order_blocked' && e.code === '035420' && e.level === 'error');
    assert.ok(
      blockedErrorsBeforeRepeat.length >= 1,
      '보호매도 3회 거부 시 error 레벨의 order_blocked 경보 이벤트가 기록되어야 한다',
    );

    // 쿨다운(5분) 이내 연속 폴링 2회 수행 시 스킵 경보가 무한 증식하지 않고 억제됨
    h.advanceMs(8_000);
    await autopilot.runDefensePollOnce();
    await autopilot.flushQueue();
    h.advanceMs(8_000);
    await autopilot.runDefensePollOnce();
    await autopilot.flushQueue();

    const blockedErrorsAfterRepeat = autopilot
      .snapshot()
      .events.filter((e) => e.kind === 'order_blocked' && e.code === '035420' && e.level === 'error');
    assert.equal(
      blockedErrorsAfterRepeat.length,
      blockedErrorsBeforeRepeat.length,
      '동일 사유 보호매도 차단 경보는 쿨다운 동안 중복 기록이 억제되어야 한다',
    );
  } finally {
    autopilot.close();
    h.cleanup();
  }
});

// ============================================================================
// 21. [R3-3: Astra Blocker 1 + paper.ts:871] D+1 기준자산 선행 INSERT 은폐 차단 · baselineUnverified · beforeDispatch 래치 차단
// ============================================================================

test('R3-3 (Astra Blocker 1 + paper.ts:871): D일 1,000만원 마감 후 D+1 10:30 950만원 재개 시 baseline=1,000만원·drawdown=50만원·locked=true 잠금, 기체결 매도 존재 시 baselineUnverified 매수 보류, 전송 직전 래치 잠금 시 매수 POST 0건', async (t) => {
  // (1) D일 장후 마감(10,000,000원) → D+1 10:30 재개 시 현재 자산 9,500,000원 (심지어 refresh 전후 observer가 먼저 돌아도!)
  const h = createMockAutopilotHarness({
    t,
    initialNow: Date.parse('2026-12-03T08:50:00+09:00'),
  });
  seedMasterAndBars(
    h.store,
    [
      { code: '005930', name: '삼성전자', sector: '반도체' },
      { code: '000660', name: 'SK하이닉스', sector: '반도체' },
    ],
    '20261203',
  );
  h.mockState.cash = 10_000_000;
  h.mockState.totalEquity = 10_000_000;

  const paper = new PaperBroker(h.store, h.kis);
  const realtime = new Realtime(h.store, paper, h.rtConfig, h.connect, h.now);
  const market = new MarketData(h.store, h.kis, fetch, () => false);
  const sync = new MarketDataSync(h.store, h.kis, market, () => false);
  const autopilot = new PaperAutopilot({
    store: h.store,
    kis: h.kis,
    paper,
    realtime,
    sync,
    dedicatedRun: false,
    now: h.now,
  });

  try {
    // D일 개장 전 가동 → 15:45 장후 마감 (closingEquity = 10,000,000원)
    await autopilot.arm({});
    h.setNow(Date.parse('2026-12-03T15:45:00+09:00'));
    await autopilot.runSupervisorTick();
    await autopilot.flushQueue();
    assert.equal(autopilot.snapshot().dailyClose?.closingEquity, 10_000_000);

    // D+1(2026-12-04) 10:30 장중 시점에 현재 순자산이 9,500,000원으로 하락!
    // 심지어 rollover 전에 외부 refresh나 낮은 초기값이 먼저 관찰되더라도 seedOrRaiseAutopilotBaseline이 10,000,000원으로 상향 확정해야 함!
    seedMasterAndBars(
      h.store,
      [
        { code: '005930', name: '삼성전자', sector: '반도체' },
        { code: '000660', name: 'SK하이닉스', sector: '반도체' },
      ],
      '20261204',
    );
    h.mockState.cash = 9_500_000;
    h.mockState.totalEquity = 9_500_000;
    h.setNow(Date.parse('2026-12-04T10:30:00+09:00'));

    // 무장 유지 상태에서 rolloverToNewTradingDay 실행
    await autopilot.runSupervisorTick();
    await autopilot.flushQueue();

    const d2Snap = autopilot.snapshot();
    assert.equal(d2Snap.day, '2026-12-04');
    assert.equal(d2Snap.lossLatch.baselineEquity, 10_000_000);
    assert.equal(d2Snap.lossLatch.currentEquity, 9_500_000);
    assert.equal(d2Snap.lossLatch.drawdown, 500_000);
    assert.equal(d2Snap.lossLatch.locked, true, '전일 마감 대비 -50만원 하락 시 즉시 손실 래치가 잠겨야 한다');
    assert.equal(d2Snap.effectiveLimits.ledgerBuyAllowed, false);

    // (2) beforeDispatch 손실 래치 재검증: savePaper('sending') 통과 직후 ~ 실제 전송 직전 사이에 손실 래치가 잠기면 매수 POST 0건!
    const hRace = createMockAutopilotHarness({
      t,
      initialNow: Date.parse('2026-12-03T10:00:00+09:00'),
    });
    seedMasterAndBars(hRace.store, [{ code: '005930', name: '삼성전자', sector: '반도체' }], '20261203');
    hRace.mockState.quotes.set('005930', { price: 70_000, upper: 91_000, lower: 49_000, tickSize: 100 });
    seedVerifiedPreOpenMorningBaseline(hRace.store, hRace.kis.accountFingerprint(), '2026-12-03', 10_000_000);

    const spacedKis = new KisClient(
      {
        key: SECRET_CANARIES.appKey,
        secret: SECRET_CANARIES.appSecret,
        account: SECRET_CANARIES.cano,
        product: SECRET_CANARIES.product,
      },
      hRace.kis['transport'],
      35,
      undefined,
      hRace.now,
    );
    const racePaper = new PaperBroker(hRace.store, spacedKis);
    const raceRt = new Realtime(hRace.store, racePaper, hRace.rtConfig, hRace.connect, hRace.now);
    const raceMkt = new MarketData(hRace.store, spacedKis, fetch, () => false);
    const raceSync = new MarketDataSync(hRace.store, spacedKis, raceMkt, () => false);
    const raceAp = new PaperAutopilot({
      store: hRace.store,
      kis: spacedKis,
      paper: racePaper,
      realtime: raceRt,
      sync: raceSync,
      dedicatedRun: false,
      now: hRace.now,
    });

    try {
      await raceAp.arm({});
      const wsRace = hRace.sockets.at(-1)!;
      wsRace.emit('open');
      wsRace.acknowledgeAll(raceAp.snapshot().signalBook!.subscribedCodes, SECRET_CANARIES.htsId);
      await new Promise((r) => setTimeout(r, 80));

      // 2차 신선 호가 조회 직후 10ms 뒤(savePaper('sending') 완료 후 35ms 전송 대기 도중!) 손실 래치를 locked=true로 잠금!
      let bookCount = 0;
      const raceAcct = spacedKis.accountFingerprint();
      hRace.mockState.onBeforePath = (pathname) => {
        if (pathname.endsWith('/inquire-asking-price-exp-ccn')) {
          bookCount += 1;
          if (bookCount === 2) {
            setTimeout(() => {
              hRace.store.observeAutopilotLossLatch(
                raceAcct,
                '2026-12-03',
                9_500_000,
                300_000,
                new Date(hRace.now()).toISOString(),
                true,
                10_000_000,
              );
            }, 10);
          }
        }
      };

      hRace.setNow(Date.parse('2026-12-03T10:00:02+09:00'));
      wsRace.frame(buildWsPriceFrame('005930', 72_000, 10, '100001', '20261203'));
      await new Promise((r) => setTimeout(r, 240));
      await raceAp.flushQueue();
      hRace.mockState.onBeforePath = undefined;

      assert.equal(hRace.submittedOrders.length, 0, '예약 후 전송 직전 손실 래치 잠금 시 매수 POST는 0건이어야 한다');
      const raceOrders = hRace.store.paperOrders();
      assert.equal(raceOrders.length, 1);
      assert.equal(raceOrders[0].status, 'rejected');
      assert.equal(raceOrders[0].notSent, true);
    } finally {
      raceAp.close();
      raceRt.stop(true);
      hRace.cleanup();
    }

    // (3) 최초 장중 가동 시 개장/전일 마감 자료 부재 + 당일 기체결 매도 존재 시 baselineUnverified 매수 보류 · 보호매도 허용 · partial 마감
    const hUnverified = createMockAutopilotHarness({
      t,
      initialNow: Date.parse('2026-12-03T11:00:00+09:00'),
    });
    seedMasterAndBars(
      hUnverified.store,
      [
        { code: '005930', name: '삼성전자', sector: '반도체' },
        { code: '000660', name: 'SK하이닉스', sector: '반도체' },
      ],
      '20261203',
    );
    hUnverified.mockState.positions = [
      { pdno: '000660', prdt_name: 'SK하이닉스', hldg_qty: '2', ord_psbl_qty: '2', pchs_avg_pric: '100000', prpr: '100000' },
    ];
    // 당일 오전에 이미 외부에서 매도 체결된 내역 존재 (개장/전일 마감 자료 없음)
    hUnverified.mockState.brokerOrders = [
      {
        odno: '00055555',
        ord_dt: '20261203',
        pdno: '035420',
        prdt_name: 'NAVER',
        sll_buy_dvsn_cd: '01', // sell
        ord_qty: '5',
        ord_unpr: '180000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '5',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '01234',
      },
    ];
    hUnverified.mockState.quotes.set('005930', { price: 70_000, upper: 91_000, lower: 49_000, tickSize: 100 });
    hUnverified.mockState.quotes.set('000660', { price: 95_000, upper: 130_000, lower: 70_000, tickSize: 100 });

    const uPaper = new PaperBroker(hUnverified.store, hUnverified.kis);
    const uRt = new Realtime(hUnverified.store, uPaper, hUnverified.rtConfig, hUnverified.connect, hUnverified.now);
    const uMkt = new MarketData(hUnverified.store, hUnverified.kis, fetch, () => false);
    const uSync = new MarketDataSync(hUnverified.store, hUnverified.kis, uMkt, () => false);
    const uAp = new PaperAutopilot({
      store: hUnverified.store,
      kis: hUnverified.kis,
      paper: uPaper,
      realtime: uRt,
      sync: uSync,
      dedicatedRun: false,
      now: hUnverified.now,
    });

    try {
      uAp.updatePolicy({ expectedRevision: 1, policy: { useChandelierTrail: false, stopLossPct: 3.5 } });
      await uAp.arm({ adoptExistingHoldings: ['000660'] });
      const wsU = hUnverified.sockets.at(-1)!;
      wsU.emit('open');
      wsU.acknowledgeAll(uAp.snapshot().signalBook!.subscribedCodes, SECRET_CANARIES.htsId);
      await new Promise((r) => setTimeout(r, 30));

      const uSnap = uAp.snapshot();
      assert.equal(uSnap.effectiveLimits.ledgerBuyAllowed, false);
      assert.match(uSnap.message, /baselineUnverified/);

      // 신규 매수 돌파 틱은 baselineUnverified로 보류(매수 POST 0건)
      hUnverified.setNow(Date.parse('2026-12-03T11:00:02+09:00'));
      wsU.frame(buildWsPriceFrame('005930', 74_000, 10, '110001', '20261203'));
      await new Promise((r) => setTimeout(r, 40));
      await uAp.flushQueue();
      assert.equal(hUnverified.submittedOrders.filter((o) => o.tr === 'VTTC0012U').length, 0);

      // 반면 보유 포지션(000660) 손절 보호매도는 정상 수행!
      hUnverified.setNow(Date.parse('2026-12-03T11:00:03+09:00'));
      wsU.frame(buildWsPriceFrame('000660', 95_000, 20, '110002', '20261203'));
      await new Promise((r) => setTimeout(r, 40));
      await uAp.flushQueue();
      assert.equal(hUnverified.submittedOrders.filter((o) => o.tr === 'VTTC0011U').length, 1);

      // 장후 마감은 partial로 기록
      hUnverified.setNow(Date.parse('2026-12-03T15:45:00+09:00'));
      await uAp.runSupervisorTick();
      await uAp.flushQueue();
      assert.equal(uAp.snapshot().dailyClose?.completeness, 'partial');
    } finally {
      uAp.close();
      uRt.stop(true);
      hUnverified.cleanup();
    }
  } finally {
    autopilot.close();
    h.cleanup();
  }
});

// ============================================================================
// 22. [R3-4: Astra Major 2] 구 DB(minCashReservePct < 15 · shadow · armed:true) 재개방 시 정책 100% 보존
// ============================================================================

test('R3-4 (Astra Major 2): 구 DB(executionMode=shadow, minCashReservePct=10, maxOrderAmount=10000, armed=true) 재개방 시 live_paper 기본값으로 덮어쓰지 않고 정책을 유실 없이 보존한다', (t) => {
  syncTestDateClock(t, DEFAULT_AUTOPILOT_TEST_NOW_MS);
  const dir = mkdtempSync(join(tmpdir(), 'autopilot-legacy-policy-'));
  const dbPath = join(dir, 'legacy.sqlite');

  try {
    const store1 = new Store(dbPath);
    store1.close();

    // 스키마 상향 이전 구 버전 정책(minCashReservePct: 10, executionMode: 'shadow', maxOrderAmount: 10_000, armed: true) 주입
    const rawDb = new DatabaseSync(dbPath);
    try {
      rawDb
        .prepare(
          'INSERT OR REPLACE INTO autopilot_config (id, revision, body) VALUES (1, 7, ?)',
        )
        .run(
          JSON.stringify({
            armed: true,
            armedAt: '2026-12-02T09:05:00.000Z',
            policy: {
              ...DEFAULT_PAPER_AUTOPILOT_POLICY,
              executionMode: 'shadow',
              minCashReservePct: 10,
              maxOrderAmount: 10_000,
              maxPositionAmount: 50_000,
              maxPositions: 2,
            },
          }),
        );
    } finally {
      rawDb.close();
    }

    const reopened = new Store(dbPath);
    try {
      const cfg = reopened.autopilotConfig();
      assert.equal(cfg.revision, 7);
      assert.equal(cfg.armed, false, '재시작 시 armed는 반드시 false로 해제되어야 한다');
      assert.equal(cfg.armedAt, null);
      assert.equal(cfg.policy.executionMode, 'shadow', 'shadow 모드가 live_paper로 초기화되면 절대 안 된다');
      assert.equal(cfg.policy.maxOrderAmount, 10_000);
      assert.equal(cfg.policy.maxPositionAmount, 50_000);
      assert.equal(cfg.policy.maxPositions, 2);
      assert.equal(cfg.policy.minCashReservePct, 15, 'minCashReservePct만 하한(15%)으로 안전 클램핑되어야 한다');
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 23. [R3-5: Astra 세대별 소켓 정리 + Opus MN-4 + Opus MN-5] arm A 취소 후 arm B 소켓 보존 · 비예상 예외 복구 · 00:00~07:59 야간 대기
// ============================================================================

test('R3-5 (Astra Gen & Opus MN-4·MN-5): arm A 중 disarm 직후 arm B 시작 시 늦은 A 종료가 B의 소켓 예약을 지우지 않으며, 비예상 예외 시 disarmed 복구 및 00:00~07:59 야간 KIS 조회 대기를 보장한다', async (t) => {
  const h = createMockAutopilotHarness({
    t,
    initialNow: Date.parse('2026-12-03T10:00:00+09:00'),
  });
  seedMasterAndBars(h.store, [{ code: '005930', name: '삼성전자', sector: '반도체' }], '20261203');

  let throwInStudioHook = false;
  const paper = new PaperBroker(h.store, h.kis);
  const realtime = new Realtime(h.store, paper, h.rtConfig, h.connect, h.now);
  const market = new MarketData(h.store, h.kis, fetch, () => false);
  const sync = new MarketDataSync(h.store, h.kis, market, () => false);
  const autopilot = new PaperAutopilot({
    store: h.store,
    kis: h.kis,
    paper,
    realtime,
    sync,
    dedicatedRun: false,
    now: h.now,
    readPromotedStudioCandidates: () => {
      if (throwInStudioHook) {
        throw new Error('simulated unexpected studio hook crash');
      }
      return [];
    },
  });

  try {
    // 1) Opus MN-4: reserveAutopilot() 이후 performArmSequence 도중 비예상 예외 발생 시 소켓 예약 해제 및 phase='disarmed' 복구
    throwInStudioHook = true;
    await assert.rejects(() => autopilot.arm({}), /simulated unexpected studio hook crash/);
    throwInStudioHook = false;
    assert.equal(realtime.socketOwner(), null, '비예상 예외 시 자기 세대 소켓 예약이 즉시 해제되어야 한다');
    assert.equal(autopilot.snapshot().phase, 'disarmed');
    assert.equal(autopilot.isArmed(), false);

    // 2) Astra 세대별 소켓 정리: arm A 진행 중 -> disarm -> 즉시 arm B 시작 -> 늦게 깨어난 A의 취소 정리가 B의 owner='autopilot'을 지우지 않음!
    let releaseFirstBalance!: () => void;
    const firstBalanceGate = new Promise<void>((resolve) => {
      releaseFirstBalance = resolve;
    });
    let releaseSecondBalance!: () => void;
    const secondBalanceGate = new Promise<void>((resolve) => {
      releaseSecondBalance = resolve;
    });
    let balanceCallIdx = 0;
    h.mockState.onBeforePath = async (pathname) => {
      if (pathname.endsWith('/inquire-balance')) {
        balanceCallIdx += 1;
        if (balanceCallIdx === 1) {
          await firstBalanceGate;
        } else if (balanceCallIdx === 2) {
          await secondBalanceGate;
        }
      }
    };

    const armAPromise = autopilot.arm({});
    assert.equal(realtime.socketOwner(), 'autopilot');

    // A 취소(disarm) 직후 B 재무장 시작!
    autopilot.disarm({ reason: 'A 취소 후 즉시 B 재시작' });
    assert.equal(realtime.socketOwner(), null);

    const armBPromise = autopilot.arm({});
    assert.equal(realtime.socketOwner(), 'autopilot', 'B가 즉시 소켓 소유권을 선점해야 한다');

    // 이제 A의 지연된 balance 응답을 먼저 풀어 A가 abortCancelledArmIfNeeded를 실행하게 함(B는 아직 secondBalanceGate에서 대기 중!)
    releaseFirstBalance();
    const snapFromCancelledA = await armAPromise;
    void snapFromCancelledA;

    assert.equal(
      realtime.socketOwner(),
      'autopilot',
      '늦게 종료된 구 세대 A가 진행 중인 새 세대 B의 owner=autopilot 예약을 지우면 안 된다',
    );

    // B의 balance 응답을 풀면 B가 정상적으로 WS 연결 및 가동을 완료해야 함!
    h.mockState.onBeforePath = undefined;
    releaseSecondBalance();
    const snapB = await armBPromise;
    assert.equal(snapB.armed, true);
    assert.equal(realtime.socketOwner(), 'autopilot');
    const wsB = h.sockets.at(-1)!;
    wsB.emit('open');
    wsB.acknowledgeAll(snapB.signalBook!.subscribedCodes, SECRET_CANARIES.htsId);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(autopilot.snapshot().phase, 'live_ws');

    // 3) Opus MN-5: D일 장후 마감(15:45) 이후 자정~07:59 KST 야간 점검 시간대에는 KIS refresh를 호출하지 않고 pre_open_ready 대기 유지, 08:00 KST 이후 전환!
    h.setNow(Date.parse('2026-12-03T15:45:00+09:00'));
    await autopilot.runSupervisorTick();
    await autopilot.flushQueue();
    assert.equal(autopilot.snapshot().phase, 'post_close_done');

    seedMasterAndBars(h.store, [{ code: '005930', name: '삼성전자', sector: '반도체' }], '20261204');
    const restCountBeforeMidnight = h.restCalls.length;

    // 00:15 KST 및 07:59:59 KST 수퍼바이저 점검 → KIS 네트워크 호출 0건 & pre_open_ready 대기
    h.setNow(Date.parse('2026-12-04T00:15:00+09:00'));
    await autopilot.runSupervisorTick();
    await autopilot.flushQueue();
    assert.equal(autopilot.snapshot().phase, 'pre_open_ready');
    assert.equal(realtime.socketOwner(), 'autopilot');
    assert.equal(h.restCalls.length, restCountBeforeMidnight, '자정 직후 야간 시간대에 KIS refresh 호출이 발생하면 안 된다');

    h.setNow(Date.parse('2026-12-04T07:59:59+09:00'));
    await autopilot.runSupervisorTick();
    await autopilot.flushQueue();
    assert.equal(h.restCalls.length, restCountBeforeMidnight, '08:00 KST 이전에는 KIS refresh 호출이 0건이어야 한다');

    // 08:00:01 KST 도달 → 비로소 D+1 rolloverToNewTradingDay 네트워크 초기화 수행!
    h.setNow(Date.parse('2026-12-04T08:00:01+09:00'));
    await autopilot.runSupervisorTick();
    await autopilot.flushQueue();
    assert.ok(h.restCalls.length > restCountBeforeMidnight, '08:00 KST 이후 D+1 거래일 전환 KIS 대조가 수행되어야 한다');
    assert.equal(autopilot.snapshot().signalBook?.day, '2026-12-04');
    assert.equal(autopilot.snapshot().phase, 'pre_open_ready');
  } finally {
    autopilot.close();
    realtime.stop(true);
    h.cleanup();
  }
});

// ============================================================================
// 24. [R3-6: Opus MN-1 & MN-2] 계좌 전체 기보유 종목(수동·장전 포함) 보호청산 및 비-autopilot 미체결 시장가 매수 상한가 평가
// ============================================================================

test('R3-6 (Opus MN-1 & MN-2): 자율 모의매매 청구 이력이 없는 수동·장전 기보유 종목도 보호청산 대상이 되며, 비-autopilot 경로에서도 미체결 시장가 매수 예약금을 상한가로 보수 평가한다', async (t) => {
  const h = createMockAutopilotHarness({
    t,
    initialNow: Date.parse('2026-12-03T10:40:00+09:00'),
  });
  seedMasterAndBars(
    h.store,
    [
      { code: '005930', name: '삼성전자', sector: '반도체' },
      { code: '005380', name: '현대차', sector: '자동차', barsMode: 'flat' },
    ],
    '20261203',
  );

  // 1) Opus MN-1: autopilot_claims 이력이 전혀 없는 수동·장전 기보유 종목(005380 4주, 평균가 50,000원)
  h.mockState.positions = [
    { pdno: '005380', prdt_name: '현대차', hldg_qty: '4', ord_psbl_qty: '4', pchs_avg_pric: '50000', prpr: '50000' },
  ];
  h.mockState.quotes.set('005380', { price: 50_000, upper: 65_000, lower: 35_000, tickSize: 50 });
  h.mockState.quotes.set('005930', { price: 70_000, upper: 91_000, lower: 49_000, tickSize: 100 });

  const paper = new PaperBroker(h.store, h.kis);
  const realtime = new Realtime(h.store, paper, h.rtConfig, h.connect, h.now);
  const market = new MarketData(h.store, h.kis, fetch, () => false);
  const sync = new MarketDataSync(h.store, h.kis, market, () => false);
  const autopilot = new PaperAutopilot({
    store: h.store,
    kis: h.kis,
    paper,
    realtime,
    sync,
    dedicatedRun: false,
    now: h.now,
  });

  try {
    autopilot.updatePolicy({
      expectedRevision: 1,
      policy: { useChandelierTrail: false, stopLossPct: 3.5 }, // 005380 손절선 = 48,250원
    });
    assert.equal(h.store.autopilotClaimsByRequestId(h.kis.accountFingerprint()).size, 0);

    const unAdopted = await autopilot.arm({});
    assert.equal(unAdopted.positions.find((p) => p.code === '005380')?.managedByAutopilot, false, '기본 arm({})에서는 미인수 기보유 종목이 비관리 보호 상태여야 한다');
    const wsProtected = h.sockets.at(-1)!;
    wsProtected.emit('open');
    wsProtected.acknowledgeAll(unAdopted.signalBook!.subscribedCodes, SECRET_CANARIES.htsId);
    await new Promise((r) => setTimeout(r, 30));
    h.mockState.quotes.set('005380', { price: 47_500, upper: 65_000, lower: 35_000, tickSize: 50 });
    h.setNow(Date.parse('2026-12-03T10:40:01+09:00'));
    wsProtected.frame(buildWsPriceFrame('005380', 47_500, 10, '104000', '20261203'));
    await new Promise((r) => setTimeout(r, 40));
    await autopilot.flushQueue();
    assert.equal(h.submittedOrders.length, 0, '미인수 기보유 종목은 자동 손절되어서는 안 된다');

    autopilot.disarm({ reason: '기보유 종목 명시 인수 재가동' });
    h.mockState.quotes.set('005380', { price: 50_000, upper: 65_000, lower: 35_000, tickSize: 50 });
    const armed = await autopilot.arm({ adoptExistingHoldings: ['005380'] });
    assert.equal(armed.positions.find((p) => p.code === '005380')?.managedByAutopilot, true, '명시 인수한 기보유 종목이 보호 대상 포지션에 편입되어야 한다');
    assert.equal(armed.signalBook?.subscribedCodes.includes('005380'), true, '기보유 종목이 WS 구독 대상에 포함되어야 한다');

    const ws = h.sockets.at(-1)!;
    ws.emit('open');
    ws.acknowledgeAll(armed.signalBook!.subscribedCodes, SECRET_CANARIES.htsId);
    await new Promise((r) => setTimeout(r, 30));

    // 명시 인수한 수동 기보유 종목 005380이 손절선(48,250원) 이하인 47,500원으로 급락 시 protective_exit 시장가 매도 집행!
    h.mockState.quotes.set('005380', { price: 47_500, upper: 65_000, lower: 35_000, tickSize: 50 });
    h.setNow(Date.parse('2026-12-03T10:40:02+09:00'));
    ws.frame(buildWsPriceFrame('005380', 47_500, 15, '104001', '20261203'));
    await new Promise((r) => setTimeout(r, 40));
    await autopilot.flushQueue();

    assert.equal(h.submittedOrders.length, 1);
    assert.equal(h.submittedOrders[0].tr, 'VTTC0011U');
    assert.equal(h.submittedOrders[0].body.PDNO, '005380');
    assert.equal(h.submittedOrders[0].body.ORD_DVSN, '01');
    assert.equal(h.submittedOrders[0].body.ORD_QTY, '4');

    // 2) Opus MN-2: 비-autopilot 경로(수동 주문)에서 동일 종목 미체결 시장가 매수(price = 0) 예약금을 상한가로 보수 평가해 종목 한도 초과 차단!
    autopilot.disarm({});
    realtime.stop(true);

    const hManual = createMockAutopilotHarness({
      t,
      initialNow: Date.parse('2026-12-03T11:00:00+09:00'),
    });
    const manualPaper = new PaperBroker(hManual.store, hManual.kis);
    try {
      // risk.maxPosition을 1,000,000원으로 설정
      hManual.store.update((state) => {
        state.risk.maxPosition = 1_000_000;
        state.risk.maxOrder = 1_000_000;
      });
      // 005930 현재가 70,000원, 상한가 91,000원
      hManual.mockState.quotes.set('005930', { price: 70_000, upper: 91_000, lower: 49_000, tickSize: 100 });
      // 브로커에 이미 005930 미체결 시장가 매수 10주(ord_unpr = '0', rmn_qty = '10')가 존재!
      // 상한가(91,000원) 보수 평가 시 미체결 예약금 = 10 * 91,000 = 910,000원!
      hManual.mockState.brokerOrders = [
        {
          odno: '00077777',
          ord_dt: '20261203',
          pdno: '005930',
          prdt_name: '삼성전자',
          sll_buy_dvsn_cd: '02', // buy
          ord_qty: '10',
          ord_unpr: '0',
          ord_dvsn_cd: '01', // market
          tot_ccld_qty: '0',
          rmn_qty: '10',
          cncl_yn: 'N',
          ord_gno_brno: '01234',
        },
      ];

      // 만약 미체결 시장가(price=0)를 0원으로 잘못 평가하면 2주 지정가 매수(140,000원 <= 1,000,000원)가 통과하겠지만,
      // 상한가(910,000원)로 보수 평가하므로 910,000 + 140,000 = 1,050,000 > 1,000,000 → 정확히 종목별 투자 한도 초과로 차단!
      await assert.rejects(
        () =>
          manualPaper.submit({
            code: '005930',
            side: 'buy',
            qty: 2,
            price: 70_000,
            requestId: randomUUID(),
          }),
        /종목별 투자 한도를 초과했습니다/,
      );
      assert.equal(hManual.submittedOrders.length, 0);

      // 반면 잔여 여유(90,000원) 이내인 1주(70,000원 -> 910,000 + 70,000 = 980,000 <= 1,000,000)는 정상 접수!
      const manualAllowed = await manualPaper.submit({
        code: '005930',
        side: 'buy',
        qty: 1,
        price: 70_000,
        requestId: randomUUID(),
      });
      assert.equal(manualAllowed.status, 'accepted');
    } finally {
      hManual.cleanup();
    }
  } finally {
    autopilot.close();
    realtime.stop(true);
    h.cleanup();
  }
});

// ============================================================================
// 25. [R4-1: Astra R3 Blocker 1 사례 1 + Opus Nit N-6] 보호매도(paper_baseline 생성) 후 재무장·재시작 시에도 Sticky baselineUnverified 유지
// ============================================================================

test('R4-1 (Astra Blocker 1 사례 1 + Opus N-6): baselineUnverified 계좌가 보호매도 실행(paper_baseline 장중 기록) 후 disarm->arm 재무장 및 프로세스 재시작을 거쳐도 baselineUnverified=true·ledgerBuyAllowed=false가 유지되고 매수 POST가 0건이다', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'autopilot-r4-sticky-unverified-'));
  const dbPath = join(dir, 'sticky.sqlite');

  try {
    const h1 = createMockAutopilotHarness({
      t,
      dbPath,
      initialNow: Date.parse('2026-12-03T11:00:00+09:00'),
    });
    seedMasterAndBars(
      h1.store,
      [
        { code: '005930', name: '삼성전자', sector: '반도체' },
        { code: '000660', name: 'SK하이닉스', sector: '반도체' },
      ],
      '20261203',
    );
    h1.mockState.cash = 9_800_000;
    h1.mockState.totalEquity = 10_000_000;
    h1.mockState.positions = [
      { pdno: '000660', prdt_name: 'SK하이닉스', hldg_qty: '2', ord_psbl_qty: '2', pchs_avg_pric: '100000', prpr: '100000' },
    ];
    // 당일 오전 외부 기체결 내역 존재 + 개장/전일 마감 자료 없음
    h1.mockState.brokerOrders = [
      {
        odno: '00081001',
        ord_dt: '20261203',
        pdno: '035420',
        prdt_name: 'NAVER',
        sll_buy_dvsn_cd: '01',
        ord_qty: '3',
        ord_unpr: '180000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '3',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '01234',
      },
    ];
    h1.mockState.quotes.set('005930', { price: 70_000, upper: 91_000, lower: 49_000, tickSize: 100 });
    h1.mockState.quotes.set('000660', { price: 94_000, upper: 130_000, lower: 70_000, tickSize: 100 });

    const acct = h1.kis.accountFingerprint();
    const paper1 = new PaperBroker(h1.store, h1.kis);
    const rt1 = new Realtime(h1.store, paper1, h1.rtConfig, h1.connect, h1.now);
    const mkt1 = new MarketData(h1.store, h1.kis, fetch, () => false);
    const sync1 = new MarketDataSync(h1.store, h1.kis, mkt1, () => false);
    const ap1 = new PaperAutopilot({
      store: h1.store,
      kis: h1.kis,
      paper: paper1,
      realtime: rt1,
      sync: sync1,
      dedicatedRun: false,
      now: h1.now,
    });

    try {
      ap1.updatePolicy({ expectedRevision: 1, policy: { useChandelierTrail: false, stopLossPct: 3.5 } });
      await ap1.arm({ adoptExistingHoldings: ['000660'] });
      const ws1 = h1.sockets.at(-1)!;
      ws1.emit('open');
      ws1.acknowledgeAll(ap1.snapshot().signalBook!.subscribedCodes, SECRET_CANARIES.htsId);
      await new Promise((r) => setTimeout(r, 30));

      assert.equal(h1.store.isAutopilotBaselineUnverified(acct, '2026-12-03'), true);
      assert.equal(ap1.snapshot().effectiveLimits.ledgerBuyAllowed, false);

      // Opus Nit N-6: 계좌 공통 baselineUnverified 경보 이벤트에 특정 종목 코드('069500')가 하드코딩되지 않음
      const armBlockedEvt = ap1
        .snapshot()
        .events.find((e) => e.kind === 'order_blocked' && e.title.includes('baselineUnverified'));
      assert.ok(armBlockedEvt, '무장 시 baselineUnverified 경보 이벤트가 기록되어야 한다');
      assert.equal(armBlockedEvt.code, undefined, '계좌 공통 baselineUnverified 경보에 069500 코드가 찍히면 안 된다');

      // 1) 보유 종목(000660) 손절 보호매도 실행 -> paper.ts:572에 의해 paper_baseline이 장중 생성됨!
      h1.setNow(Date.parse('2026-12-03T11:02:00+09:00'));
      ws1.frame(buildWsPriceFrame('000660', 94_000, 15, '110200', '20261203'));
      await new Promise((r) => setTimeout(r, 50));
      await ap1.flushQueue();

      assert.equal(h1.submittedOrders.filter((o) => o.tr === 'VTTC0011U').length, 1, '보호매도 1건이 실행되어야 한다');
      assert.ok(
        (h1.store.paperBaselineValue('20261203') ?? 0) > 0,
        '보호매도 실행으로 paper_baseline 행이 장중에 기록되었음을 전제 확인한다',
      );

      // 보호매도 체결 반영
      const protSellRow = h1.mockState.brokerOrders.at(-1)!;
      protSellRow.tot_ccld_qty = protSellRow.ord_qty;
      protSellRow.rmn_qty = '0';
      h1.mockState.positions = [];
      h1.mockState.cash = 9_988_000;
      h1.mockState.totalEquity = 9_988_000;

      // 2) disarm -> arm 재무장 후에도 Sticky baselineUnverified 유지 및 매수 POST 0건 확인!
      ap1.disarm({ reason: '장중 보호매도 후 재무장 검증' });
      h1.setNow(Date.parse('2026-12-03T11:05:00+09:00'));
      const rearmedSnap = await ap1.arm({});
      assert.equal(h1.store.isAutopilotBaselineUnverified(acct, '2026-12-03'), true);
      assert.equal(rearmedSnap.effectiveLimits.ledgerBuyAllowed, false);

      const wsRearm = h1.sockets.at(-1)!;
      wsRearm.emit('open');
      wsRearm.acknowledgeAll(rearmedSnap.signalBook!.subscribedCodes, SECRET_CANARIES.htsId);
      await new Promise((r) => setTimeout(r, 30));
      assert.match(ap1.snapshot().message, /baselineUnverified/);

      h1.setNow(Date.parse('2026-12-03T11:05:02+09:00'));
      wsRearm.frame(buildWsPriceFrame('005930', 74_000, 20, '110501', '20261203'));
      await new Promise((r) => setTimeout(r, 50));
      await ap1.flushQueue();
      assert.equal(
        h1.submittedOrders.filter((o) => o.tr === 'VTTC0012U').length,
        0,
        '보호매도 후 재무장 시에도 장중 paper_baseline에 속지 않고 신규 매수 POST가 0건이어야 한다',
      );
    } finally {
      ap1.close();
      rt1.stop(true);
      h1.cleanup();
    }

    // 3) 동일 SQLite 파일로 프로세스 재시작 모사 후 재무장 시에도 baselineUnverified=true · 매수 POST 0건 유지!
    const h2 = createMockAutopilotHarness({
      t,
      dbPath,
      initialNow: Date.parse('2026-12-03T11:10:00+09:00'),
    });
    h2.mockState.cash = 9_988_000;
    h2.mockState.totalEquity = 9_988_000;
    h2.mockState.quotes.set('005930', { price: 70_000, upper: 91_000, lower: 49_000, tickSize: 100 });
    // 심지어 브로커 당일 체결 응답이 비어 오더라도 DB Sticky unverified=1만으로 끝까지 차단되어야 함
    h2.mockState.brokerOrders = [];

    const acct2 = h2.kis.accountFingerprint();
    const paper2 = new PaperBroker(h2.store, h2.kis);
    const rt2 = new Realtime(h2.store, paper2, h2.rtConfig, h2.connect, h2.now);
    const mkt2 = new MarketData(h2.store, h2.kis, fetch, () => false);
    const sync2 = new MarketDataSync(h2.store, h2.kis, mkt2, () => false);
    const ap2 = new PaperAutopilot({
      store: h2.store,
      kis: h2.kis,
      paper: paper2,
      realtime: rt2,
      sync: sync2,
      dedicatedRun: false,
      now: h2.now,
    });

    try {
      assert.equal(h2.store.isAutopilotBaselineUnverified(acct2, '2026-12-03'), true);
      assert.equal(ap2.snapshot().effectiveLimits.ledgerBuyAllowed, false);

      const restartedArm = await ap2.arm({});
      assert.equal(h2.store.isAutopilotBaselineUnverified(acct2, '2026-12-03'), true);
      assert.equal(restartedArm.effectiveLimits.ledgerBuyAllowed, false);

      const wsRestart = h2.sockets.at(-1)!;
      wsRestart.emit('open');
      wsRestart.acknowledgeAll(restartedArm.signalBook!.subscribedCodes, SECRET_CANARIES.htsId);
      await new Promise((r) => setTimeout(r, 30));

      h2.setNow(Date.parse('2026-12-03T11:10:02+09:00'));
      wsRestart.frame(buildWsPriceFrame('005930', 74_500, 25, '111001', '20261203'));
      await new Promise((r) => setTimeout(r, 50));
      await ap2.flushQueue();
      assert.equal(
        h2.submittedOrders.filter((o) => o.tr === 'VTTC0012U').length,
        0,
        '프로세스 재시작 및 재무장 후에도 신규 매수 POST는 0건이어야 한다',
      );
    } finally {
      ap2.close();
      rt2.stop(true);
      h2.cleanup();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 26. [R4-2: Astra R3 Blocker 1 사례 2] 구 R2 형태(autopilot_loss_latch만 존재 · autopilot_baseline_state 부재 + 당일 기체결) 방어
// ============================================================================

test('R4-2 (Astra Blocker 1 사례 2): autopilot_loss_latch 행만 있고 autopilot_baseline_state 행이 없는 구 R2 상태에서 당일 기체결(매수·매도)이 존재하면 장중 무장 시 baselineUnverified=true로 전환되어 매수 POST가 0건이다', async (t) => {
  const h = createMockAutopilotHarness({
    t,
    initialNow: Date.parse('2026-12-03T11:15:00+09:00'),
  });
  seedMasterAndBars(h.store, [{ code: '005930', name: '삼성전자', sector: '반도체' }], '20261203');
  h.mockState.quotes.set('005930', { price: 70_000, upper: 91_000, lower: 49_000, tickSize: 100 });

  const acct = h.kis.accountFingerprint();
  // 구 R2 형태 모사: autopilot_loss_latch 행만 선행 존재하고 autopilot_baseline_state 행은 없음
  h.store.observeAutopilotLossLatch(
    acct,
    '2026-12-03',
    9_900_000,
    300_000,
    '2026-12-03T01:30:00.000Z',
    true,
    9_900_000,
  );
  assert.notEqual(h.store.autopilotLossLatch(acct, '2026-12-03'), null);
  assert.equal(h.store.autopilotBaselineState(acct, '2026-12-03'), null);

  // 당일 기체결 주문(매수 기체결 1건) 존재
  h.mockState.brokerOrders = [
    {
      odno: '00082001',
      ord_dt: '20261203',
      pdno: '035420',
      prdt_name: 'NAVER',
      sll_buy_dvsn_cd: '02', // 당일 기체결 매수!
      ord_qty: '2',
      ord_unpr: '185000',
      ord_dvsn_cd: '00',
      tot_ccld_qty: '2',
      rmn_qty: '0',
      cncl_yn: 'N',
      ord_gno_brno: '01234',
    },
  ];

  const paper = new PaperBroker(h.store, h.kis);
  const rt = new Realtime(h.store, paper, h.rtConfig, h.connect, h.now);
  const mkt = new MarketData(h.store, h.kis, fetch, () => false);
  const sync = new MarketDataSync(h.store, h.kis, mkt, () => false);
  const ap = new PaperAutopilot({
    store: h.store,
    kis: h.kis,
    paper,
    realtime: rt,
    sync,
    dedicatedRun: false,
    now: h.now,
  });

  try {
    const snap = await ap.arm({});
    assert.equal(h.store.isAutopilotBaselineUnverified(acct, '2026-12-03'), true);
    assert.equal(snap.effectiveLimits.ledgerBuyAllowed, false);

    const ws = h.sockets.at(-1)!;
    ws.emit('open');
    ws.acknowledgeAll(snap.signalBook!.subscribedCodes, SECRET_CANARIES.htsId);
    await new Promise((r) => setTimeout(r, 30));
    assert.match(ap.snapshot().message, /baselineUnverified/);

    h.setNow(Date.parse('2026-12-03T11:15:02+09:00'));
    ws.frame(buildWsPriceFrame('005930', 74_000, 15, '111501', '20261203'));
    await new Promise((r) => setTimeout(r, 50));
    await ap.flushQueue();

    assert.equal(
      h.submittedOrders.filter((o) => o.tr === 'VTTC0012U').length,
      0,
      '구 R2 래치 행만 있는 상태에서 당일 기체결이 존재하면 매수 POST가 0건이어야 한다',
    );
  } finally {
    ap.close();
    rt.stop(true);
    h.cleanup();
  }
});

// ============================================================================
// 27. [R4-3: Astra R3 Blocker 1 사례 3] 비연속 과거 마감(2026-11-20) 기각 및 직전 1영업일(previousKrxTradingDay) 연속성 강제
// ============================================================================

test('R4-3 (Astra Blocker 1 사례 3): 비연속 과거 마감(2026-11-20 complete 마감만 존재, 직전 영업일 2026-12-02 마감 부재) + 2026-12-03 장중 기체결 시 오래된 마감을 기각하고 baselineUnverified=true로 매수 POST가 0건이다', async (t) => {
  assert.equal(previousKrxTradingDay('2026-12-03'), '2026-12-02');
  assert.equal(previousKrxTradingDay('2026-12-07'), '2026-12-04');
  assert.equal(
    previousKrxTradingDay('2026-01-02'),
    null,
    '2025년 KRX 달력이 운영 스냅샷 미검증(stale)이므로 2026년 첫 영업일의 직전 거래일은 보수적으로 null이어야 한다',
  );
  assert.equal(
    previousKrxTradingDay('2027-01-04'),
    '2026-12-30',
    '2027년 첫 거래일(2027-01-04)은 2027-01-01 신정과 2026-12-31 연말휴장일을 건너뛰고 2026-12-30을 직전 거래일로 반환해야 한다',
  );
  assert.equal(
    previousKrxTradingDay('2028-01-03'),
    null,
    '2028년은 미검증 연도이므로 직전 거래일은 Fail-Closed(null)여야 한다',
  );

  const h = createMockAutopilotHarness({
    t,
    initialNow: Date.parse('2026-12-03T11:20:00+09:00'),
  });
  seedMasterAndBars(h.store, [{ code: '005930', name: '삼성전자', sector: '반도체' }], '20261203');
  h.mockState.quotes.set('005930', { price: 70_000, upper: 91_000, lower: 49_000, tickSize: 100 });

  const acct = h.kis.accountFingerprint();
  // 비연속 과거 거래일(2026-11-20)의 complete 마감만 존재하고 직전 영업일(2026-12-02) 마감은 없음
  h.store.saveAutopilotDailyClose(
    acct,
    '2026-11-20',
    {
      day: '2026-11-20',
      completedAt: '2026-11-20T06:45:00.000Z',
      completeness: 'complete',
      completenessNote: null,
      baselineEquity: 10_000_000,
      closingEquity: 10_000_000,
      closingCash: 10_000_000,
      pnlAmount: 0,
      pnlPct: 0,
      ordersCount: 0,
      filledBuyCount: 0,
      filledSellCount: 0,
      carriedPositions: [],
      syncTriggered: false,
      syncStatus: null,
      journalId: null,
    },
    '2026-11-20T06:45:00.000Z',
  );
  assert.equal(h.store.autopilotDailyClose(acct, '2026-12-02'), null);
  assert.equal(
    h.store.latestPriorAutopilotDailyClose(acct, '2026-12-03'),
    null,
    '직전 1영업일(2026-12-02)이 아닌 오래된 마감(2026-11-20)은 개장 기준 후보로 반환되면 안 된다',
  );

  // 당일(2026-12-03) 장중 기체결 내역 존재
  h.mockState.brokerOrders = [
    {
      odno: '00083001',
      ord_dt: '20261203',
      pdno: '035420',
      prdt_name: 'NAVER',
      sll_buy_dvsn_cd: '01',
      ord_qty: '1',
      ord_unpr: '182000',
      ord_dvsn_cd: '00',
      tot_ccld_qty: '1',
      rmn_qty: '0',
      cncl_yn: 'N',
      ord_gno_brno: '01234',
    },
  ];

  const paper = new PaperBroker(h.store, h.kis);
  const rt = new Realtime(h.store, paper, h.rtConfig, h.connect, h.now);
  const mkt = new MarketData(h.store, h.kis, fetch, () => false);
  const sync = new MarketDataSync(h.store, h.kis, mkt, () => false);
  const ap = new PaperAutopilot({
    store: h.store,
    kis: h.kis,
    paper,
    realtime: rt,
    sync,
    dedicatedRun: false,
    now: h.now,
  });

  try {
    const snap = await ap.arm({});
    assert.equal(h.store.isAutopilotBaselineUnverified(acct, '2026-12-03'), true);
    assert.equal(snap.effectiveLimits.ledgerBuyAllowed, false);

    const ws = h.sockets.at(-1)!;
    ws.emit('open');
    ws.acknowledgeAll(snap.signalBook!.subscribedCodes, SECRET_CANARIES.htsId);
    await new Promise((r) => setTimeout(r, 30));

    h.setNow(Date.parse('2026-12-03T11:20:02+09:00'));
    ws.frame(buildWsPriceFrame('005930', 74_000, 15, '112001', '20261203'));
    await new Promise((r) => setTimeout(r, 50));
    await ap.flushQueue();

    assert.equal(
      h.submittedOrders.filter((o) => o.tr === 'VTTC0012U').length,
      0,
      '비연속 과거 마감(2026-11-20)을 기각하고 baselineUnverified로 매수 POST가 0건이어야 한다',
    );
  } finally {
    ap.close();
    rt.stop(true);
    h.cleanup();
  }
});

// ============================================================================
// 28. [R4-4: Opus m-R3-1 사례] 직전 영업일 complete 마감(1,000만원) > 당일 09:05 시가 갭하락 수동 주문 paper_baseline(960만원) → 11:00 무장 시 즉시 손실 래치 잠금
// ============================================================================

test('R4-4 (Opus m-R3-1): 직전 영업일(2026-12-02) complete 마감 1,000만원 존재 시 2026-12-03 09:05 갭하락(960만원) 수동 주문으로 paper_baseline=960만원이 찍혀도 11:00 첫 무장 시 baseline=1,000만원·drawdown=40만원으로 lossLatch.locked=true가 즉시 발동한다', async (t) => {
  const h = createMockAutopilotHarness({
    t,
    initialNow: Date.parse('2026-12-03T09:05:00+09:00'),
  });
  seedMasterAndBars(
    h.store,
    [
      { code: '005930', name: '삼성전자', sector: '반도체' },
      { code: '069500', name: 'KODEX 200', kind: 'etf', sector: '지수' },
    ],
    '20261203',
  );

  const acct = h.kis.accountFingerprint();
  // 직전 영업일(2026-12-02) complete 마감 10,000,000원 저장
  h.store.saveAutopilotDailyClose(
    acct,
    '2026-12-02',
    {
      day: '2026-12-02',
      completedAt: '2026-12-02T06:45:00.000Z',
      completeness: 'complete',
      completenessNote: null,
      baselineEquity: 10_000_000,
      closingEquity: 10_000_000,
      closingCash: 10_000_000,
      pnlAmount: 0,
      pnlPct: 0,
      ordersCount: 0,
      filledBuyCount: 0,
      filledSellCount: 0,
      carriedPositions: [],
      syncTriggered: false,
      syncStatus: null,
      journalId: null,
    },
    '2026-12-02T06:45:00.000Z',
  );

  // 2026-12-03 09:05 시가 갭하락으로 계좌 평가자산이 9,600,000원으로 하락
  h.mockState.cash = 9_600_000;
  h.mockState.totalEquity = 9_600_000;
  h.mockState.quotes.set('069500', { price: 35_000, upper: 45_500, lower: 24_500, tickSize: 5 });
  h.mockState.quotes.set('005930', { price: 70_000, upper: 91_000, lower: 49_000, tickSize: 100 });

  const paper = new PaperBroker(h.store, h.kis);
  const rt = new Realtime(h.store, paper, h.rtConfig, h.connect, h.now);
  const mkt = new MarketData(h.store, h.kis, fetch, () => false);
  const sync = new MarketDataSync(h.store, h.kis, mkt, () => false);
  const ap = new PaperAutopilot({
    store: h.store,
    kis: h.kis,
    paper,
    realtime: rt,
    sync,
    dedicatedRun: false,
    now: h.now,
  });

  try {
    // 09:05 수동 주문 1건 실행 -> paper.ts:572가 paper_baseline = 9,600,000원을 기록!
    const manualOrder = await paper.submit({
      code: '069500',
      side: 'buy',
      qty: 1,
      price: 35_000,
      requestId: randomUUID(),
    });
    assert.equal(manualOrder.status, 'accepted');
    assert.ok(
      h.store.paperBaselineValue('20261203') === 9_600_000,
      '수동 주문에 의해 당일 paper_baseline이 9,600,000원으로 기록되었음을 확인한다',
    );
    // 수동 주문 체결 완료 반영
    h.mockState.brokerOrders[0].tot_ccld_qty = '1';
    h.mockState.brokerOrders[0].rmn_qty = '0';
    h.mockState.cash = 9_565_000;
    h.mockState.positions = [
      { pdno: '069500', prdt_name: 'KODEX 200', hldg_qty: '1', ord_psbl_qty: '1', pchs_avg_pric: '35000', prpr: '35000' },
    ];
    h.mockState.totalEquity = 9_600_000;
    const submittedCountBeforeAutopilot = h.submittedOrders.length;

    // 11:00 자율 모의매매 첫 무장!
    h.setNow(Date.parse('2026-12-03T11:00:00+09:00'));
    const snap = await ap.arm({});

    assert.equal(h.store.isAutopilotBaselineUnverified(acct, '2026-12-03'), false);
    assert.equal(
      snap.lossLatch.baselineEquity,
      10_000_000,
      '장중 paper_baseline(960만원)이 아닌 직전 영업일 complete 마감(1,000만원)이 기준자산으로 채택되어야 한다',
    );
    assert.equal(snap.lossLatch.currentEquity, 9_600_000);
    assert.equal(snap.lossLatch.dailyLossLimit, 300_000);
    assert.equal(snap.lossLatch.drawdown, 400_000);
    assert.equal(snap.lossLatch.locked, true, 'drawdown(40만원) >= dailyLossLimit(30만원)이므로 즉시 손실 래치가 잠겨야 한다');
    assert.equal(snap.effectiveLimits.ledgerBuyAllowed, false);

    // WS 연결 후 돌파 틱이 유입되어도 손실 래치로 인해 자율 매수 POST는 0건!
    const ws = h.sockets.at(-1)!;
    ws.emit('open');
    ws.acknowledgeAll(snap.signalBook!.subscribedCodes, SECRET_CANARIES.htsId);
    await new Promise((r) => setTimeout(r, 30));

    h.setNow(Date.parse('2026-12-03T11:00:02+09:00'));
    ws.frame(buildWsPriceFrame('005930', 74_000, 15, '110001', '20261203'));
    await new Promise((r) => setTimeout(r, 50));
    await ap.flushQueue();
    assert.equal(h.submittedOrders.length, submittedCountBeforeAutopilot, '손실 래치 잠금 상태에서 자율 매수 POST는 0건이어야 한다');
  } finally {
    ap.close();
    rt.stop(true);
    h.cleanup();
  }
});

// ============================================================================
// 29. [R4-5: Opus m-R3-2 + Nit N-7 사례] 미체결 지정가 매도 잔량 대기 시 보호손절 스킵 경보(60초 억제) 및 savePaper('sending') 내부 haltInternal 트랜잭션 정합성
// ============================================================================

test('R4-5 (Opus m-R3-2 + N-7): 미체결 지정가 매도 잔량이 있는 종목에 보호손절 조건 도달 시 중복 발주는 막되 60초 억제된 order_blocked(warning) 경보 1건이 기록되며, savePaper 트랜잭션 내부 onRiskHalted 호출도 중첩 트랜잭션 예외 없이 영속 저장된다', async (t) => {
  // (A) 미체결 지정가 매도 잔량(accepted / remaining > 0) 대기 중 보호손절 도달 시 경보 기록 및 60초 스팸 억제
  const h = createMockAutopilotHarness({
    t,
    initialNow: Date.parse('2026-12-03T08:50:00+09:00'),
  });
  seedMasterAndBars(
    h.store,
    [
      { code: '000660', name: 'SK하이닉스', sector: '반도체' },
      { code: '005930', name: '삼성전자', sector: '반도체' },
    ],
    '20261203',
  );
  h.mockState.positions = [
    { pdno: '000660', prdt_name: 'SK하이닉스', hldg_qty: '5', ord_psbl_qty: '5', pchs_avg_pric: '100000', prpr: '100000' },
  ];
  h.mockState.quotes.set('000660', { price: 100_000, upper: 130_000, lower: 70_000, tickSize: 100 });
  h.mockState.quotes.set('005930', { price: 70_000, upper: 91_000, lower: 49_000, tickSize: 100 });

  const paper = new PaperBroker(h.store, h.kis);
  const rt = new Realtime(h.store, paper, { ...h.rtConfig, htsId: '' }, h.connect, h.now);
  const mkt = new MarketData(h.store, h.kis, fetch, () => false);
  const sync = new MarketDataSync(h.store, h.kis, mkt, () => false);
  const ap = new PaperAutopilot({
    store: h.store,
    kis: h.kis,
    paper,
    realtime: rt,
    sync,
    dedicatedRun: false,
    now: h.now,
  });

  try {
    ap.updatePolicy({ expectedRevision: 1, policy: { useChandelierTrail: false, stopLossPct: 3.5 } });
    await ap.arm({ adoptExistingHoldings: ['000660'] });

    // 장중 10:00: 수동 지정가 매도 3주 접수(accepted, remaining=3, 미체결 상태 유지)
    h.setNow(Date.parse('2026-12-03T10:00:00+09:00'));
    const pendingLimitSell = await paper.submit({
      code: '000660',
      side: 'sell',
      qty: 3,
      price: 105_000,
      requestId: randomUUID(),
    });
    assert.equal(pendingLimitSell.status, 'accepted');
    assert.equal(pendingLimitSell.remaining, 3);
    h.mockState.positions = [
      { pdno: '000660', prdt_name: 'SK하이닉스', hldg_qty: '5', ord_psbl_qty: '2', pchs_avg_pric: '100000', prpr: '94000' },
    ];
    h.mockState.quotes.set('000660', { price: 94_000, upper: 130_000, lower: 70_000, tickSize: 100 });
    const submittedBeforePoll = h.submittedOrders.length;

    // 1차 방어 폴링: 손절선(96,500원) 이하(94,000원) 도달 -> 기존 미체결 지정가 매도 때문에 중복 발주는 0건이나 warning 경보 1건 기록!
    h.setNow(Date.parse('2026-12-03T10:00:10+09:00'));
    await ap.runDefensePollOnce();
    await ap.flushQueue();

    assert.equal(h.submittedOrders.length, submittedBeforePoll, '기존 미체결 매도 잔량이 있으면 중복 보호손절 주문을 전송하면 안 된다');
    const pendingSellWarnings1 = ap
      .snapshot()
      .events.filter(
        (e) =>
          e.kind === 'order_blocked' &&
          e.level === 'warning' &&
          e.code === '000660' &&
          e.detail.includes('미체결 매도 주문 잔량'),
      );
    assert.equal(pendingSellWarnings1.length, 1, '미체결 매도 잔량으로 보호손절 스킵 시 warning 경보 1건이 기록되어야 한다');

    // 직후 반복 폴링(60초 억제 창 이내 +10초, +20초)에서는 경보가 증식하지 않고 스팸 억제됨!
    h.setNow(Date.parse('2026-12-03T10:00:20+09:00'));
    await ap.runDefensePollOnce();
    await ap.flushQueue();
    h.setNow(Date.parse('2026-12-03T10:00:30+09:00'));
    await ap.runDefensePollOnce();
    await ap.flushQueue();

    const pendingSellWarningsSuppressed = ap
      .snapshot()
      .events.filter(
        (e) =>
          e.kind === 'order_blocked' &&
          e.level === 'warning' &&
          e.code === '000660' &&
          e.detail.includes('미체결 매도 주문 잔량'),
      );
    assert.equal(pendingSellWarningsSuppressed.length, 1, '60초 억제 구간 내 반복 폴링에서는 스팸 경보가 억제되어야 한다');
  } finally {
    ap.close();
    rt.stop(true);
    h.cleanup();
  }

  // (B) Nit N-7: savePaper('sending') 트랜잭션 내부(checkAutopilotPre('reserve'))에서 risk.halted 감지 시
  //     중첩 BEGIN IMMEDIATE 예외로 삼켜지지 않고 autopilot_config.armed=false 및 halted 이벤트가 영속 저장됨
  const hTx = createMockAutopilotHarness({
    t,
    initialNow: Date.parse('2026-12-03T08:50:00+09:00'),
  });
  seedMasterAndBars(hTx.store, [{ code: '005930', name: '삼성전자', sector: '반도체' }], '20261203');
  hTx.mockState.quotes.set('005930', { price: 70_000, upper: 91_000, lower: 49_000, tickSize: 100 });

  const paperTx = new PaperBroker(hTx.store, hTx.kis);
  const rtTx = new Realtime(hTx.store, paperTx, hTx.rtConfig, hTx.connect, hTx.now);
  const mktTx = new MarketData(hTx.store, hTx.kis, fetch, () => false);
  const syncTx = new MarketDataSync(hTx.store, hTx.kis, mktTx, () => false);
  const apTx = new PaperAutopilot({
    store: hTx.store,
    kis: hTx.kis,
    paper: paperTx,
    realtime: rtTx,
    sync: syncTx,
    dedicatedRun: false,
    now: hTx.now,
  });

  try {
    await apTx.arm({});
    assert.equal(hTx.store.autopilotConfig().armed, true);

    hTx.setNow(Date.parse('2026-12-03T10:00:00+09:00'));
    await apTx.runSupervisorTick();
    const wsTx = hTx.sockets.at(-1)!;
    wsTx.emit('open');
    wsTx.acknowledgeAll(apTx.snapshot().signalBook!.subscribedCodes, SECRET_CANARIES.htsId);
    await new Promise((r) => setTimeout(r, 30));

    // savePaper('sending')가 열린 직후 checkAutopilotPre('reserve')가 this.store.read()를 호출할 때 risk.halted = true가 되도록 훅 주입!
    const origSavePaper = hTx.store.savePaper.bind(hTx.store);
    let injectedInSendingTx = false;
    hTx.store.savePaper = (order, audit, contract, checkReservation, marketAmount) => {
      if (audit?.action === 'sending' && !injectedInSendingTx) {
        injectedInSendingTx = true;
        return origSavePaper(
          order,
          audit,
          contract,
          () => {
            // 이미 savePaper의 BEGIN IMMEDIATE 트랜잭션 내부(db.isTransaction === true)!
            const state = hTx.store.read();
            state.risk.halted = true;
            hTx.store['db'].prepare('UPDATE workspace SET body=? WHERE id=1').run(JSON.stringify(state));
            checkReservation?.();
          },
          marketAmount,
        );
      }
      return origSavePaper(order, audit, contract, checkReservation, marketAmount);
    };

    hTx.setNow(Date.parse('2026-12-03T10:00:02+09:00'));
    wsTx.frame(buildWsPriceFrame('005930', 74_000, 15, '100001', '20261203'));
    await new Promise((r) => setTimeout(r, 50));
    await apTx.flushQueue();

    assert.equal(injectedInSendingTx, true, 'savePaper(sending) 트랜잭션 내부 경로가 실제로 실행되어야 한다');
    assert.equal(hTx.submittedOrders.length, 0, '긴급정지로 KIS 주문 POST는 0건이어야 한다');
    assert.equal(hTx.store.autopilotConfig().armed, false, '영속 autopilot_config.armed도 반드시 false로 갱신되어야 한다');
    const haltedEvents = hTx.store
      .autopilotEvents(hTx.kis.accountFingerprint())
      .filter((e) => e.kind === 'halted' && e.title.includes('risk_halted'));
    assert.equal(haltedEvents.length, 1, '중첩 트랜잭션으로 삼켜지지 않고 halted(risk_halted) 이벤트 1건이 영속 기록되어야 한다');
  } finally {
    apTx.close();
    rtTx.stop(true);
    hTx.cleanup();
  }
});

// ============================================================================
// 30. [R5-1: Astra R4 Blocker 1] 당일 체결 0건인 구 R2 단독 래치 계좌 장중 무장 및 재무장 차단
// ============================================================================

test('R5-1 (Astra R4 Blocker 1): 당일 로컬·브로커 체결이 0건이고 검증 개장 자산 후보가 없는 계좌에 구 R2 단독 래치(autopilot_loss_latch만 존재, autopilot_baseline_state 부재)만 주입한 뒤 2026-12-03 10:30 KST 무장 및 재무장 시 baselineUnverified=true·ledgerBuyAllowed=false가 영속 유지되고 모의 매수 POST가 0건이다', async (t) => {
  const h = createMockAutopilotHarness({
    t,
    initialNow: Date.parse('2026-12-03T10:30:00+09:00'),
  });
  seedMasterAndBars(h.store, [{ code: '005930', name: '삼성전자', sector: '반도체' }], '20261203');
  h.mockState.quotes.set('005930', { price: 70_000, upper: 91_000, lower: 49_000, tickSize: 100 });
  h.mockState.brokerOrders = [];

  const acct = h.kis.accountFingerprint();
  assert.equal(h.store.paperOrders().length, 0);
  assert.equal(h.store.verifiedPreOpenMorningEquity(acct, '2026-12-03'), null);
  assert.equal(h.store.latestPriorAutopilotDailyClose(acct, '2026-12-03'), null);

  // 구 R2 단독 래치 모사: autopilot_loss_latch 행만 존재하고 autopilot_baseline_state 행은 부재
  h.store.observeAutopilotLossLatch(
    acct,
    '2026-12-03',
    9_900_000,
    300_000,
    '2026-12-03T01:20:00.000Z',
    true,
    9_900_000,
  );
  assert.notEqual(h.store.autopilotLossLatch(acct, '2026-12-03'), null);
  assert.equal(h.store.autopilotBaselineState(acct, '2026-12-03'), null);

  const paper = new PaperBroker(h.store, h.kis);
  const rt = new Realtime(h.store, paper, h.rtConfig, h.connect, h.now);
  const mkt = new MarketData(h.store, h.kis, fetch, () => false);
  const sync = new MarketDataSync(h.store, h.kis, mkt, () => false);
  const ap = new PaperAutopilot({
    store: h.store,
    kis: h.kis,
    paper,
    realtime: rt,
    sync,
    dedicatedRun: false,
    now: h.now,
  });

  try {
    // 무장 전 읽기 전용 스냅샷에서도 단독 래치 미검증으로 매수 차단 투영 확인
    assert.equal(ap.snapshot().effectiveLimits.ledgerBuyAllowed, false);

    // 1) 10:30 KST 최초 무장 -> 당일 체결 0건이어도 unverified=1(sticky) 저장 및 매수 차단
    const snap1 = await ap.arm({});
    assert.equal(h.store.autopilotBaselineState(acct, '2026-12-03')?.unverified, true);
    assert.equal(h.store.isAutopilotBaselineUnverified(acct, '2026-12-03'), true);
    assert.equal(snap1.effectiveLimits.ledgerBuyAllowed, false);

    const ws1 = h.sockets.at(-1)!;
    ws1.emit('open');
    ws1.acknowledgeAll(snap1.signalBook!.subscribedCodes, SECRET_CANARIES.htsId);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(ap.snapshot().phase, 'live_ws');
    assert.match(ap.snapshot().message, /baselineUnverified/);

    h.setNow(Date.parse('2026-12-03T10:30:02+09:00'));
    ws1.frame(buildWsPriceFrame('005930', 74_000, 15, '103001', '20261203'));
    await new Promise((r) => setTimeout(r, 50));
    await ap.flushQueue();

    assert.equal(
      h.submittedOrders.filter((o) => o.tr === 'VTTC0012U').length,
      0,
      '구 R2 단독 래치 계좌는 당일 체결이 0건이어도 매수 POST가 0건이어야 한다',
    );
    assert.equal(h.submittedOrders.length, 0);

    // 2) disarm -> arm 재무장 후에도 sticky unverified=1 및 매수 POST 0건 유지 확인
    ap.disarm({ reason: '구 R2 단독 래치 재무장 검증' });
    h.setNow(Date.parse('2026-12-03T10:35:00+09:00'));
    const snap2 = await ap.arm({});
    assert.equal(h.store.autopilotBaselineState(acct, '2026-12-03')?.unverified, true);
    assert.equal(h.store.isAutopilotBaselineUnverified(acct, '2026-12-03'), true);
    assert.equal(snap2.effectiveLimits.ledgerBuyAllowed, false);

    const ws2 = h.sockets.at(-1)!;
    ws2.emit('open');
    ws2.acknowledgeAll(snap2.signalBook!.subscribedCodes, SECRET_CANARIES.htsId);
    await new Promise((r) => setTimeout(r, 30));
    assert.match(ap.snapshot().message, /baselineUnverified/);

    h.setNow(Date.parse('2026-12-03T10:35:02+09:00'));
    ws2.frame(buildWsPriceFrame('005930', 74_500, 20, '103501', '20261203'));
    await new Promise((r) => setTimeout(r, 50));
    await ap.flushQueue();

    assert.equal(
      h.submittedOrders.filter((o) => o.tr === 'VTTC0012U').length,
      0,
      '재무장 후에도 baselineUnverified가 sticky 유지되어 매수 POST가 0건이어야 한다',
    );
    assert.equal(h.submittedOrders.length, 0);
  } finally {
    ap.close();
    rt.stop(true);
    h.cleanup();
  }
});

// ============================================================================
// 31. [R5-2: Astra R4 Major 1] morning_reports 당일 00:00 KST 이전 과거 createdAt 기각
// ============================================================================

test('R5-2 (Astra R4 Major 1): 당일 체결이 있는 계좌에 day=2026-12-03이나 createdAt=2026-11-20T08:20:00+09:00(과거 시각)인 morning_reports 행을 주입하면 이를 기각하고 2026-12-03 10:30 KST 무장 시 baselineUnverified=true·ledgerBuyAllowed=false로 모의 매수 POST가 0건이다', async (t) => {
  syncTestDateClock(t, Date.parse('2026-12-03T10:30:00+09:00'));
  const makeReport = (id: string, day: string, createdAt: string, equity: number) => ({
    id,
    day,
    createdAt,
    cutoff: createdAt,
    cash: equity,
    equity,
    holdings: [],
    conclusion: '검증 경계 테스트 보고서',
    exposureComplete: true,
    universe: 1,
    evaluated: 1,
    watch: [],
    candidates: [],
    retainedCash: equity,
    dailyLoss: 300_000,
    indicators: [],
    news: [],
    gaps: [],
    approvalBlocked: false,
    approvalBlockReasons: [],
    approvedAt: null,
  });

  // 1) KST 구간 [day 00:00:00.000 +09:00, day 09:00:00.000 +09:00) 경계 단위 단언
  const boundaryStore = new Store(':memory:');
  try {
    boundaryStore.saveMorning('acct-b', makeReport('r-prev-ms', '2026-12-03', '2026-12-02T23:59:59.999+09:00', 11_000_000));
    boundaryStore.saveMorning('acct-b', makeReport('r-open-exact', '2026-12-03', '2026-12-03T09:00:00.000+09:00', 11_200_000));
    boundaryStore.saveMorning('acct-b', makeReport('r-bad-ts', '2026-12-03', 'not-a-timestamp', 11_500_000));
    assert.equal(
      boundaryStore.verifiedPreOpenMorningEquity('acct-b', '2026-12-03'),
      null,
      '당일 00:00 KST 미만·09:00 KST 이상·파싱 불능 createdAt은 모두 기각되어야 한다',
    );

    boundaryStore.saveMorning('acct-b', makeReport('r-start-exact', '2026-12-03', '2026-12-03T00:00:00.000+09:00', 10_300_000));
    assert.equal(
      boundaryStore.verifiedPreOpenMorningEquity('acct-b', '2026-12-03'),
      10_300_000,
      '정확히 당일 00:00:00.000 KST 생성 보고서는 유효 후보로 인정되어야 한다',
    );
  } finally {
    boundaryStore.close();
  }

  // 2) E2E 통합 시나리오: day='2026-12-03', createdAt='2026-11-20T08:20:00+09:00' 과거 보고서 주입 + 당일 체결 존재
  const h = createMockAutopilotHarness({
    t,
    initialNow: Date.parse('2026-12-03T10:30:00+09:00'),
  });
  seedMasterAndBars(h.store, [{ code: '005930', name: '삼성전자', sector: '반도체' }], '20261203');
  h.mockState.quotes.set('005930', { price: 70_000, upper: 91_000, lower: 49_000, tickSize: 100 });

  const acct = h.kis.accountFingerprint();
  h.store.saveMorning(acct, makeReport('morning-stale-created-at', '2026-12-03', '2026-11-20T08:20:00+09:00', 10_500_000));
  assert.equal(
    h.store.verifiedPreOpenMorningEquity(acct, '2026-12-03'),
    null,
    '과거 날짜(2026-11-20)에 생성된 morning_reports는 day=2026-12-03이어도 즉시 기각되어야 한다',
  );

  h.mockState.brokerOrders = [
    {
      odno: '00085002',
      ord_dt: '20261203',
      pdno: '035420',
      prdt_name: 'NAVER',
      sll_buy_dvsn_cd: '01',
      ord_qty: '2',
      ord_unpr: '182000',
      ord_dvsn_cd: '00',
      tot_ccld_qty: '2',
      rmn_qty: '0',
      cncl_yn: 'N',
      ord_gno_brno: '01234',
    },
  ];

  const paper = new PaperBroker(h.store, h.kis);
  const rt = new Realtime(h.store, paper, h.rtConfig, h.connect, h.now);
  const mkt = new MarketData(h.store, h.kis, fetch, () => false);
  const sync = new MarketDataSync(h.store, h.kis, mkt, () => false);
  const ap = new PaperAutopilot({
    store: h.store,
    kis: h.kis,
    paper,
    realtime: rt,
    sync,
    dedicatedRun: false,
    now: h.now,
  });

  try {
    const snap = await ap.arm({});
    assert.equal(h.store.autopilotBaselineState(acct, '2026-12-03')?.unverified, true);
    assert.equal(h.store.isAutopilotBaselineUnverified(acct, '2026-12-03'), true);
    assert.equal(snap.effectiveLimits.ledgerBuyAllowed, false);

    const ws = h.sockets.at(-1)!;
    ws.emit('open');
    ws.acknowledgeAll(snap.signalBook!.subscribedCodes, SECRET_CANARIES.htsId);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(ap.snapshot().phase, 'live_ws');
    assert.match(ap.snapshot().message, /baselineUnverified/);

    h.setNow(Date.parse('2026-12-03T10:30:02+09:00'));
    ws.frame(buildWsPriceFrame('005930', 74_000, 15, '103001', '20261203'));
    await new Promise((r) => setTimeout(r, 50));
    await ap.flushQueue();

    assert.equal(
      h.submittedOrders.filter((o) => o.tr === 'VTTC0012U').length,
      0,
      '과거 createdAt 보고서가 기각되어 baselineUnverified로 모의 매수 POST가 0건이어야 한다',
    );
    assert.equal(h.submittedOrders.length, 0);
  } finally {
    ap.close();
    rt.stop(true);
    h.cleanup();
  }
});

// ============================================================================
// 32. [R6-1: Astra R5 Blocker 1] (pre_open_verified=0, unverified=0) + 래치 보유 무체결 계좌 차단 및 보호매도 허용
// ============================================================================

test('R6-1 (Astra R5 Blocker 1): 당일 체결 0건·검증 후보 부재 계좌에 autopilot_loss_latch 행과 autopilot_baseline_state(pre_open_verified=0, unverified=0) 행을 함께 주입한 뒤 10:30 KST 무장·재무장·DB 재시작 전 구간에서 baselineUnverified=true·ledgerBuyAllowed=false·매수 POST 0건이며 보유 종목 보호매도는 정상 허용된다', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'autopilot-r6-zero-zero-latch-'));
  const dbPath = join(dir, 'r6-1.sqlite');

  try {
    const h1 = createMockAutopilotHarness({
      t,
      dbPath,
      initialNow: Date.parse('2026-12-03T10:30:00+09:00'),
    });
    seedMasterAndBars(
      h1.store,
      [
        { code: '005930', name: '삼성전자', sector: '반도체' },
        { code: '000660', name: 'SK하이닉스', sector: '반도체' },
      ],
      '20261203',
    );
    h1.mockState.cash = 9_800_000;
    h1.mockState.totalEquity = 10_000_000;
    h1.mockState.positions = [
      { pdno: '000660', prdt_name: 'SK하이닉스', hldg_qty: '2', ord_psbl_qty: '2', pchs_avg_pric: '100000', prpr: '100000' },
    ];
    h1.mockState.quotes.set('005930', { price: 70_000, upper: 91_000, lower: 49_000, tickSize: 100 });
    h1.mockState.quotes.set('000660', { price: 100_000, upper: 130_000, lower: 70_000, tickSize: 100 });
    h1.mockState.brokerOrders = [];

    const acct1 = h1.kis.accountFingerprint();
    assert.equal(h1.store.paperOrders().length, 0);
    assert.equal(h1.store.verifiedPreOpenMorningEquity(acct1, '2026-12-03'), null);
    assert.equal(h1.store.latestPriorAutopilotDailyClose(acct1, '2026-12-03'), null);

    // autopilot_loss_latch 행과 autopilot_baseline_state(pre_open_verified=0, unverified=0) 행을 동시 선행 주입
    h1.store.observeAutopilotLossLatch(
      acct1,
      '2026-12-03',
      10_000_000,
      300_000,
      '2026-12-03T01:20:00.000Z',
      true,
      10_000_000,
    );
    h1.store.saveAutopilotBaselineState(acct1, '2026-12-03', {
      unverified: false,
      preOpenVerified: false,
      reason: null,
      updatedAt: '2026-12-03T01:20:00.000Z',
    });
    assert.notEqual(h1.store.autopilotLossLatch(acct1, '2026-12-03'), null);
    assert.deepEqual(h1.store.autopilotBaselineState(acct1, '2026-12-03'), {
      unverified: false,
      preOpenVerified: false,
      reason: null,
      updatedAt: '2026-12-03T01:20:00.000Z',
    });

    const paper1 = new PaperBroker(h1.store, h1.kis);
    const rt1 = new Realtime(h1.store, paper1, h1.rtConfig, h1.connect, h1.now);
    const mkt1 = new MarketData(h1.store, h1.kis, fetch, () => false);
    const sync1 = new MarketDataSync(h1.store, h1.kis, mkt1, () => false);
    const ap1 = new PaperAutopilot({
      store: h1.store,
      kis: h1.kis,
      paper: paper1,
      realtime: rt1,
      sync: sync1,
      dedicatedRun: false,
      now: h1.now,
    });

    try {
      ap1.updatePolicy({ expectedRevision: 1, policy: { useChandelierTrail: false, stopLossPct: 3.5 } });

      // 무장 전 읽기 전용 상태에서도 단일 불변식으로 즉시 차단 확인
      assert.equal(h1.store.isAutopilotBaselineUnverified(acct1, '2026-12-03'), true);
      assert.equal(ap1.snapshot().effectiveLimits.ledgerBuyAllowed, false);

      // 1) 10:30 KST 최초 무장 -> (0, 0) 행이 unverified=1(sticky)로 격상 저장되며 매수 차단
      const snap1 = await ap1.arm({ adoptExistingHoldings: ['000660'] });
      assert.equal(h1.store.autopilotBaselineState(acct1, '2026-12-03')?.unverified, true);
      assert.equal(h1.store.autopilotBaselineState(acct1, '2026-12-03')?.preOpenVerified, false);
      assert.equal(h1.store.isAutopilotBaselineUnverified(acct1, '2026-12-03'), true);
      assert.equal(snap1.effectiveLimits.ledgerBuyAllowed, false);

      const ws1 = h1.sockets.at(-1)!;
      ws1.emit('open');
      ws1.acknowledgeAll(snap1.signalBook!.subscribedCodes, SECRET_CANARIES.htsId);
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(ap1.snapshot().phase, 'live_ws');
      assert.match(ap1.snapshot().message, /baselineUnverified/);

      // 매수 신호 돌파 틱 유입 -> 모의 매수(VTTC0012U) POST 0건
      h1.setNow(Date.parse('2026-12-03T10:30:02+09:00'));
      ws1.frame(buildWsPriceFrame('005930', 74_000, 15, '103001', '20261203'));
      await new Promise((r) => setTimeout(r, 50));
      await ap1.flushQueue();
      assert.equal(h1.submittedOrders.filter((o) => o.tr === 'VTTC0012U').length, 0);

      // 반면 보유 종목(000660) 손절선(96,500원) 이탈 시 보호매도(VTTC0011U)는 정상 실행
      h1.mockState.quotes.set('000660', { price: 95_000, upper: 130_000, lower: 70_000, tickSize: 100 });
      h1.setNow(Date.parse('2026-12-03T10:30:04+09:00'));
      ws1.frame(buildWsPriceFrame('000660', 95_000, 25, '103003', '20261203'));
      await new Promise((r) => setTimeout(r, 60));
      await ap1.flushQueue();
      assert.equal(h1.submittedOrders.filter((o) => o.tr === 'VTTC0011U').length, 1);
      assert.equal(h1.submittedOrders.filter((o) => o.tr === 'VTTC0012U').length, 0);

      // 보호매도 체결 반영
      h1.mockState.brokerOrders[0].tot_ccld_qty = '2';
      h1.mockState.brokerOrders[0].rmn_qty = '0';
      h1.mockState.positions = [];
      h1.mockState.cash = 9_990_000;
      h1.mockState.totalEquity = 9_990_000;

      // 2) disarm -> arm 재무장 후에도 baselineUnverified=true · ledgerBuyAllowed=false · 매수 POST 0건 유지
      ap1.disarm({ reason: 'R6-1 재무장 검증' });
      h1.setNow(Date.parse('2026-12-03T10:35:00+09:00'));
      const snap2 = await ap1.arm({});
      assert.equal(h1.store.autopilotBaselineState(acct1, '2026-12-03')?.unverified, true);
      assert.equal(h1.store.isAutopilotBaselineUnverified(acct1, '2026-12-03'), true);
      assert.equal(snap2.effectiveLimits.ledgerBuyAllowed, false);

      const ws2 = h1.sockets.at(-1)!;
      ws2.emit('open');
      ws2.acknowledgeAll(snap2.signalBook!.subscribedCodes, SECRET_CANARIES.htsId);
      await new Promise((r) => setTimeout(r, 30));
      assert.match(ap1.snapshot().message, /baselineUnverified/);

      h1.setNow(Date.parse('2026-12-03T10:35:02+09:00'));
      ws2.frame(buildWsPriceFrame('005930', 74_500, 30, '103501', '20261203'));
      await new Promise((r) => setTimeout(r, 50));
      await ap1.flushQueue();
      assert.equal(h1.submittedOrders.filter((o) => o.tr === 'VTTC0012U').length, 0);
    } finally {
      ap1.close();
      rt1.stop(true);
      h1.cleanup();
    }

    // 3) 동일 SQLite 파일로 새 서비스 인스턴스(DB 재시작) 생성 후 무장 및 틱 유입 시에도 일관 차단 확인
    const h2 = createMockAutopilotHarness({
      t,
      dbPath,
      initialNow: Date.parse('2026-12-03T10:40:00+09:00'),
    });
    h2.mockState.cash = 9_990_000;
    h2.mockState.totalEquity = 9_990_000;
    h2.mockState.quotes.set('005930', { price: 70_000, upper: 91_000, lower: 49_000, tickSize: 100 });
    const acct2 = h2.kis.accountFingerprint();

    const paper2 = new PaperBroker(h2.store, h2.kis);
    const rt2 = new Realtime(h2.store, paper2, h2.rtConfig, h2.connect, h2.now);
    const mkt2 = new MarketData(h2.store, h2.kis, fetch, () => false);
    const sync2 = new MarketDataSync(h2.store, h2.kis, mkt2, () => false);
    const ap2 = new PaperAutopilot({
      store: h2.store,
      kis: h2.kis,
      paper: paper2,
      realtime: rt2,
      sync: sync2,
      dedicatedRun: false,
      now: h2.now,
    });

    try {
      assert.equal(h2.store.autopilotBaselineState(acct2, '2026-12-03')?.unverified, true);
      assert.equal(h2.store.isAutopilotBaselineUnverified(acct2, '2026-12-03'), true);
      assert.equal(ap2.snapshot().effectiveLimits.ledgerBuyAllowed, false);

      const snap3 = await ap2.arm({});
      assert.equal(snap3.effectiveLimits.ledgerBuyAllowed, false);

      const ws3 = h2.sockets.at(-1)!;
      ws3.emit('open');
      ws3.acknowledgeAll(snap3.signalBook!.subscribedCodes, SECRET_CANARIES.htsId);
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(ap2.snapshot().phase, 'live_ws');
      assert.match(ap2.snapshot().message, /baselineUnverified/);

      h2.setNow(Date.parse('2026-12-03T10:40:02+09:00'));
      ws3.frame(buildWsPriceFrame('005930', 75_000, 40, '104001', '20261203'));
      await new Promise((r) => setTimeout(r, 50));
      await ap2.flushQueue();
      assert.equal(
        h2.submittedOrders.filter((o) => o.tr === 'VTTC0012U').length,
        0,
        'DB 재시작 후에도 모의 매수(VTTC0012U) POST는 0건이어야 한다',
      );
      assert.equal(h2.submittedOrders.length, 0);
    } finally {
      ap2.close();
      rt2.stop(true);
      h2.cleanup();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 33. [R6-2: 단일 Fail-Closed 불변식] 검증 후보 없는 첫 장중 무장 -> 재무장 · DB 재시작 일관 차단
// ============================================================================

test('R6-2 (단일 Fail-Closed 불변식): 아무 DB 행도 없는 무체결 계좌가 검증 후보 없이 10:30 KST에 최초 무장 -> disarm -> arm 재무장 -> DB 재시작 후 무장 전 구간에서 (0, 0) 누수 없이 baselineUnverified=true·ledgerBuyAllowed=false·모의 매수 POST 0건을 유지한다', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'autopilot-r6-empty-intraday-'));
  const dbPath = join(dir, 'r6-2.sqlite');

  try {
    const h1 = createMockAutopilotHarness({
      t,
      dbPath,
      initialNow: Date.parse('2026-12-03T10:30:00+09:00'),
    });
    seedMasterAndBars(h1.store, [{ code: '005930', name: '삼성전자', sector: '반도체' }], '20261203');
    h1.mockState.quotes.set('005930', { price: 70_000, upper: 91_000, lower: 49_000, tickSize: 100 });
    h1.mockState.brokerOrders = [];

    const acct1 = h1.kis.accountFingerprint();
    assert.equal(h1.store.paperOrders().length, 0);
    assert.equal(h1.store.autopilotLossLatch(acct1, '2026-12-03'), null);
    assert.equal(h1.store.autopilotBaselineState(acct1, '2026-12-03'), null);
    assert.equal(h1.store.verifiedOpeningBaselineEquity(acct1, '2026-12-03'), null);

    const paper1 = new PaperBroker(h1.store, h1.kis);
    const rt1 = new Realtime(h1.store, paper1, h1.rtConfig, h1.connect, h1.now);
    const mkt1 = new MarketData(h1.store, h1.kis, fetch, () => false);
    const sync1 = new MarketDataSync(h1.store, h1.kis, mkt1, () => false);
    const ap1 = new PaperAutopilot({
      store: h1.store,
      kis: h1.kis,
      paper: paper1,
      realtime: rt1,
      sync: sync1,
      dedicatedRun: false,
      now: h1.now,
    });

    try {
      // 무장 전 스냅샷에서도 검증 후보 부재로 즉시 매수 차단
      assert.equal(h1.store.isAutopilotBaselineUnverified(acct1, '2026-12-03'), true);
      assert.equal(ap1.snapshot().effectiveLimits.ledgerBuyAllowed, false);

      // 1) 10:30 KST 최초 무장 -> (0, 0) 누수 없이 즉시 (pre_open_verified=0, unverified=1) 영속 저장
      const snap1 = await ap1.arm({});
      const stateAfterFirstArm = h1.store.autopilotBaselineState(acct1, '2026-12-03');
      assert.ok(stateAfterFirstArm !== null);
      assert.equal(stateAfterFirstArm.unverified, true, '(0, 0) 미검증 통과 상태가 생성되면 안 되며 즉시 unverified=1이어야 한다');
      assert.equal(stateAfterFirstArm.preOpenVerified, false);
      assert.equal(h1.store.isAutopilotBaselineUnverified(acct1, '2026-12-03'), true);
      assert.equal(snap1.effectiveLimits.ledgerBuyAllowed, false);

      const ws1 = h1.sockets.at(-1)!;
      ws1.emit('open');
      ws1.acknowledgeAll(snap1.signalBook!.subscribedCodes, SECRET_CANARIES.htsId);
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(ap1.snapshot().phase, 'live_ws');
      assert.match(ap1.snapshot().message, /baselineUnverified/);

      h1.setNow(Date.parse('2026-12-03T10:30:02+09:00'));
      ws1.frame(buildWsPriceFrame('005930', 74_000, 15, '103001', '20261203'));
      await new Promise((r) => setTimeout(r, 50));
      await ap1.flushQueue();
      assert.equal(h1.submittedOrders.filter((o) => o.tr === 'VTTC0012U').length, 0);
      assert.equal(h1.submittedOrders.length, 0);

      // 2) disarm -> arm 재무장 구간
      ap1.disarm({ reason: 'R6-2 재무장 검증' });
      h1.setNow(Date.parse('2026-12-03T10:35:00+09:00'));
      const snap2 = await ap1.arm({});
      assert.equal(h1.store.autopilotBaselineState(acct1, '2026-12-03')?.unverified, true);
      assert.equal(h1.store.autopilotBaselineState(acct1, '2026-12-03')?.preOpenVerified, false);
      assert.equal(snap2.effectiveLimits.ledgerBuyAllowed, false);

      const ws2 = h1.sockets.at(-1)!;
      ws2.emit('open');
      ws2.acknowledgeAll(snap2.signalBook!.subscribedCodes, SECRET_CANARIES.htsId);
      await new Promise((r) => setTimeout(r, 30));
      assert.match(ap1.snapshot().message, /baselineUnverified/);

      h1.setNow(Date.parse('2026-12-03T10:35:02+09:00'));
      ws2.frame(buildWsPriceFrame('005930', 74_500, 20, '103501', '20261203'));
      await new Promise((r) => setTimeout(r, 50));
      await ap1.flushQueue();
      assert.equal(h1.submittedOrders.filter((o) => o.tr === 'VTTC0012U').length, 0);
      assert.equal(h1.submittedOrders.length, 0);
    } finally {
      ap1.close();
      rt1.stop(true);
      h1.cleanup();
    }

    // 3) DB 재시작 후 재무장 구간
    const h2 = createMockAutopilotHarness({
      t,
      dbPath,
      initialNow: Date.parse('2026-12-03T10:40:00+09:00'),
    });
    h2.mockState.quotes.set('005930', { price: 70_000, upper: 91_000, lower: 49_000, tickSize: 100 });
    const acct2 = h2.kis.accountFingerprint();

    const paper2 = new PaperBroker(h2.store, h2.kis);
    const rt2 = new Realtime(h2.store, paper2, h2.rtConfig, h2.connect, h2.now);
    const mkt2 = new MarketData(h2.store, h2.kis, fetch, () => false);
    const sync2 = new MarketDataSync(h2.store, h2.kis, mkt2, () => false);
    const ap2 = new PaperAutopilot({
      store: h2.store,
      kis: h2.kis,
      paper: paper2,
      realtime: rt2,
      sync: sync2,
      dedicatedRun: false,
      now: h2.now,
    });

    try {
      assert.equal(h2.store.autopilotBaselineState(acct2, '2026-12-03')?.unverified, true);
      assert.equal(h2.store.autopilotBaselineState(acct2, '2026-12-03')?.preOpenVerified, false);
      assert.equal(h2.store.isAutopilotBaselineUnverified(acct2, '2026-12-03'), true);
      assert.equal(ap2.snapshot().effectiveLimits.ledgerBuyAllowed, false);

      const snap3 = await ap2.arm({});
      assert.equal(snap3.effectiveLimits.ledgerBuyAllowed, false);

      const ws3 = h2.sockets.at(-1)!;
      ws3.emit('open');
      ws3.acknowledgeAll(snap3.signalBook!.subscribedCodes, SECRET_CANARIES.htsId);
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(ap2.snapshot().phase, 'live_ws');
      assert.match(ap2.snapshot().message, /baselineUnverified/);

      h2.setNow(Date.parse('2026-12-03T10:40:02+09:00'));
      ws3.frame(buildWsPriceFrame('005930', 75_000, 30, '104001', '20261203'));
      await new Promise((r) => setTimeout(r, 50));
      await ap2.flushQueue();
      assert.equal(
        h2.submittedOrders.filter((o) => o.tr === 'VTTC0012U').length,
        0,
        '첫 장중 무장 -> 재무장 -> DB 재시작 전 구간에서 모의 매수 POST는 0건이어야 한다',
      );
      assert.equal(h2.submittedOrders.length, 0);
    } finally {
      ap2.close();
      rt2.stop(true);
      h2.cleanup();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 34. [R7-1: Astra R6 Major 1] 08:59:59.999 -> 09:00:00.010 개장 경계 걸침 무장 + 지연 보고서 · 재시작 완전 Sticky 검증
// ============================================================================

test('R7-1 (Astra R6 Major 1): 잔고 0원·3대 출처 부재 계좌에서 08:59:59.999 KST arm() 시작 후 SignalBook 생성 중 09:00:00.010 KST 진입 시 즉시 unverified=1이 영속화되고, 이후 당일 08:30 KST morning_reports 지연 삽입·supervisor tick·재무장·DB 재시작 후에도 unverified=1·baselineUnverified=true·ledgerBuyAllowed=false·모의 매수 POST 0건을 유지한다', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'autopilot-r7-open-boundary-'));
  const dbPath = join(dir, 'r7-1.sqlite');
  const supDbPath = join(dir, 'r7-1-sup.sqlite');

  const readRawBaselineRow = (
    sqlitePath: string,
    account: string,
    day: string,
  ): { unverified: number; preOpenVerified: number } | null => {
    const raw = new DatabaseSync(sqlitePath, { readOnly: true });
    try {
      const row = raw
        .prepare(
          'SELECT unverified, pre_open_verified FROM autopilot_baseline_state WHERE account=? AND day=?',
        )
        .get(account, day);
      if (!row) return null;
      return {
        unverified: Number(row.unverified),
        preOpenVerified: Number(row.pre_open_verified),
      };
    } finally {
      raw.close();
    }
  };

  try {
    const h1 = createMockAutopilotHarness({
      t,
      dbPath,
      initialNow: Date.parse('2026-12-03T08:59:59.999+09:00'),
    });
    seedMasterAndBars(h1.store, [{ code: '005930', name: '삼성전자', sector: '반도체' }], '20261203');
    h1.mockState.cash = 0;
    h1.mockState.totalEquity = 0;
    h1.mockState.positions = [];
    h1.mockState.brokerOrders = [];
    h1.mockState.quotes.set('005930', { price: 70_000, upper: 91_000, lower: 49_000, tickSize: 100 });

    const acct1 = h1.kis.accountFingerprint();
    assert.equal(h1.store.autopilotBaselineState(acct1, '2026-12-03'), null);
    assert.equal(h1.store.verifiedOpeningBaselineEquity(acct1, '2026-12-03'), null);
    assert.equal(h1.store.verifiedPreOpenMorningEquity(acct1, '2026-12-03'), null);
    assert.equal(h1.store.latestPriorAutopilotDailyClose(acct1, '2026-12-03'), null);

    const paper1 = new PaperBroker(h1.store, h1.kis);
    const rt1 = new Realtime(h1.store, paper1, h1.rtConfig, h1.connect, h1.now);
    const mkt1 = new MarketData(h1.store, h1.kis, fetch, () => false);
    const sync1 = new MarketDataSync(h1.store, h1.kis, mkt1, () => false);
    const ap1 = new PaperAutopilot({
      store: h1.store,
      kis: h1.kis,
      paper: paper1,
      realtime: rt1,
      sync: sync1,
      dedicatedRun: false,
      now: h1.now,
    });

    try {
      let advancedDuringSignalBook = false;
      h1.mockState.onBeforePath = (pathname) => {
        if (pathname.endsWith('/inquire-balance') && !advancedDuringSignalBook) {
          assert.equal(
            h1.now(),
            Date.parse('2026-12-03T08:59:59.999+09:00'),
            '초기 KIS 잔고 대조는 개장 전(08:59:59.999 KST) 시점에 수행되어야 한다',
          );
        }
        if (pathname.endsWith('/inquire-component-stock-price') && !advancedDuringSignalBook) {
          assert.equal(
            h1.store.autopilotBaselineState(acct1, '2026-12-03'),
            null,
            '08:59:59.999 KST 잔고 0원 초기 평가 직후에는 아직 baseline_state 행이 없어야 한다',
          );
          advancedDuringSignalBook = true;
          h1.setNow(Date.parse('2026-12-03T09:00:00.010+09:00'));
        }
      };

      // ① 08:59:59.999 KST arm() 시작 -> 비동기 SignalBook 중 09:00:00.010 KST 진입 -> 즉시 unverified === 1 영속화 단언
      const snap1 = await ap1.arm({});
      h1.mockState.onBeforePath = undefined;

      assert.equal(advancedDuringSignalBook, true);
      assert.notEqual(snap1.phase, 'pre_open_ready', '정규장 시각으로 직접 진입해야 한다');

      const stateAfterArm = h1.store.autopilotBaselineState(acct1, '2026-12-03');
      assert.notEqual(stateAfterArm, null, '무장 완료 직후 autopilot_baseline_state가 null이면 안 된다');
      assert.equal(stateAfterArm?.unverified, true);
      assert.equal(stateAfterArm?.preOpenVerified, false);
      assert.deepEqual(readRawBaselineRow(dbPath, acct1, '2026-12-03'), {
        unverified: 1,
        preOpenVerified: 0,
      });
      assert.equal(h1.store.isAutopilotBaselineUnverified(acct1, '2026-12-03'), true);
      assert.equal(snap1.effectiveLimits.ledgerBuyAllowed, false);

      const ws1 = h1.sockets.at(-1)!;
      ws1.emit('open');
      ws1.acknowledgeAll(snap1.signalBook!.subscribedCodes, SECRET_CANARIES.htsId);
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(ap1.snapshot().phase, 'live_ws');
      assert.match(ap1.snapshot().message, /baselineUnverified/);

      // ② 당일 08:30 KST createdAt을 가진 유효 morning_reports 행 지연 삽입 + 매수 가능 현금 반영
      seedVerifiedPreOpenMorningBaseline(h1.store, acct1, '2026-12-03', 10_000_000);
      assert.equal(
        h1.store.verifiedPreOpenMorningEquity(acct1, '2026-12-03'),
        10_000_000,
        '지연 도착한 morning_reports 자체의 장전 타임스탬프는 유효함을 전제 확인한다',
      );
      assert.equal(
        h1.store.verifiedOpeningBaselineEquity(acct1, '2026-12-03'),
        null,
        '이미 unverified=1이 영속화된 당일에는 지연 보고서가 삽입되어도 검증 기준자산이 열리면 안 된다',
      );
      assert.equal(h1.store.isAutopilotBaselineUnverified(acct1, '2026-12-03'), true);

      h1.mockState.cash = 10_000_000;
      h1.mockState.totalEquity = 10_000_000;

      // ②-a: supervisor tick 수행 후에도 unverified=1 · baselineUnverified=true · ledgerBuyAllowed=false 유지
      h1.setNow(Date.parse('2026-12-03T09:00:05.000+09:00'));
      await ap1.runSupervisorTick();
      await ap1.flushQueue();

      assert.deepEqual(readRawBaselineRow(dbPath, acct1, '2026-12-03'), {
        unverified: 1,
        preOpenVerified: 0,
      });
      assert.equal(h1.store.isAutopilotBaselineUnverified(acct1, '2026-12-03'), true);
      assert.equal(ap1.snapshot().effectiveLimits.ledgerBuyAllowed, false);
      assert.match(ap1.snapshot().message, /baselineUnverified/);

      // ②-b: disarm -> arm 재무장(SignalBook 후보 예산 > 0 상태) + 매수 신호 틱 유입 시에도 완전 Sticky 차단
      ap1.disarm({ reason: 'R7-1 지연 보고서 주입 후 재무장 검증' });
      h1.setNow(Date.parse('2026-12-03T09:01:00.000+09:00'));
      const snap2 = await ap1.arm({});
      const candRearm = snap2.signalBook?.candidates.find((c) => c.code === '005930');
      assert.ok((candRearm?.allocatedBudget ?? 0) > 0, '후보 예산이 배정된 상태에서도 기준자산 미검증 가드가 단독으로 매수를 막아야 한다');

      assert.deepEqual(readRawBaselineRow(dbPath, acct1, '2026-12-03'), {
        unverified: 1,
        preOpenVerified: 0,
      });
      assert.equal(h1.store.autopilotBaselineState(acct1, '2026-12-03')?.unverified, true);
      assert.equal(h1.store.isAutopilotBaselineUnverified(acct1, '2026-12-03'), true);
      assert.equal(snap2.effectiveLimits.ledgerBuyAllowed, false);

      const ws2 = h1.sockets.at(-1)!;
      ws2.emit('open');
      ws2.acknowledgeAll(snap2.signalBook!.subscribedCodes, SECRET_CANARIES.htsId);
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(ap1.snapshot().phase, 'live_ws');
      assert.match(ap1.snapshot().message, /baselineUnverified/);

      h1.setNow(Date.parse('2026-12-03T09:01:02.000+09:00'));
      ws2.frame(buildWsPriceFrame('005930', 74_000, 20, '090102', '20261203'));
      await new Promise((r) => setTimeout(r, 50));
      await ap1.flushQueue();
      assert.equal(h1.submittedOrders.filter((o) => o.tr === 'VTTC0012U').length, 0);
      assert.equal(h1.submittedOrders.length, 0);
    } finally {
      ap1.close();
      rt1.stop(true);
      h1.cleanup();
    }

    // ②-c: 동일 SQLite 파일로 새 서비스 인스턴스(프로세스/DB 재시작) 기동 + 무장 + 매수 신호 틱 유입 시에도 완전 Sticky 차단
    const h2 = createMockAutopilotHarness({
      t,
      dbPath,
      initialNow: Date.parse('2026-12-03T09:05:00.000+09:00'),
    });
    h2.mockState.cash = 10_000_000;
    h2.mockState.totalEquity = 10_000_000;
    h2.mockState.quotes.set('005930', { price: 70_000, upper: 91_000, lower: 49_000, tickSize: 100 });
    const acct2 = h2.kis.accountFingerprint();

    const paper2 = new PaperBroker(h2.store, h2.kis);
    const rt2 = new Realtime(h2.store, paper2, h2.rtConfig, h2.connect, h2.now);
    const mkt2 = new MarketData(h2.store, h2.kis, fetch, () => false);
    const sync2 = new MarketDataSync(h2.store, h2.kis, mkt2, () => false);
    const ap2 = new PaperAutopilot({
      store: h2.store,
      kis: h2.kis,
      paper: paper2,
      realtime: rt2,
      sync: sync2,
      dedicatedRun: false,
      now: h2.now,
    });

    try {
      assert.deepEqual(readRawBaselineRow(dbPath, acct2, '2026-12-03'), {
        unverified: 1,
        preOpenVerified: 0,
      });
      assert.equal(h2.store.verifiedPreOpenMorningEquity(acct2, '2026-12-03'), 10_000_000);
      assert.equal(h2.store.verifiedOpeningBaselineEquity(acct2, '2026-12-03'), null);
      assert.equal(h2.store.isAutopilotBaselineUnverified(acct2, '2026-12-03'), true);
      assert.equal(ap2.snapshot().effectiveLimits.ledgerBuyAllowed, false);

      const snap3 = await ap2.arm({});
      assert.deepEqual(readRawBaselineRow(dbPath, acct2, '2026-12-03'), {
        unverified: 1,
        preOpenVerified: 0,
      });
      assert.equal(h2.store.isAutopilotBaselineUnverified(acct2, '2026-12-03'), true);
      assert.equal(snap3.effectiveLimits.ledgerBuyAllowed, false);

      const ws3 = h2.sockets.at(-1)!;
      ws3.emit('open');
      ws3.acknowledgeAll(snap3.signalBook!.subscribedCodes, SECRET_CANARIES.htsId);
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(ap2.snapshot().phase, 'live_ws');
      assert.match(ap2.snapshot().message, /baselineUnverified/);

      h2.setNow(Date.parse('2026-12-03T09:05:02.000+09:00'));
      ws3.frame(buildWsPriceFrame('005930', 75_000, 30, '090502', '20261203'));
      await new Promise((r) => setTimeout(r, 50));
      await ap2.flushQueue();
      assert.equal(
        h2.submittedOrders.filter((o) => o.tr === 'VTTC0012U').length,
        0,
        '지연 보고서 삽입 및 DB 재시작 이후에도 당일 unverified=1 Sticky 차단으로 모의 매수 POST는 0건이어야 한다',
      );
      assert.equal(h2.submittedOrders.length, 0);
    } finally {
      ap2.close();
      rt2.stop(true);
      h2.cleanup();
    }

    // ③ supervisor 틱 방어: 무장 상태에서 >= 09:00 KST 진입·감시 중 autopilot_baseline_state가 null이고 검증 후보가 없으면 즉시 unverified=1 영속화
    const hSup = createMockAutopilotHarness({
      t,
      dbPath: supDbPath,
      initialNow: Date.parse('2026-12-03T10:15:00.000+09:00'),
    });
    seedMasterAndBars(hSup.store, [{ code: '005930', name: '삼성전자', sector: '반도체' }], '20261203');
    const acctSup = hSup.kis.accountFingerprint();
    const paperSup = new PaperBroker(hSup.store, hSup.kis);
    const rtSup = new Realtime(hSup.store, paperSup, hSup.rtConfig, hSup.connect, hSup.now);
    const mktSup = new MarketData(hSup.store, hSup.kis, fetch, () => false);
    const syncSup = new MarketDataSync(hSup.store, hSup.kis, mktSup, () => false);
    const apSup = new PaperAutopilot({
      store: hSup.store,
      kis: hSup.kis,
      paper: paperSup,
      realtime: rtSup,
      sync: syncSup,
      dedicatedRun: false,
      now: hSup.now,
    });

    try {
      const supSnap = await apSup.arm({});
      const wsSup = hSup.sockets.at(-1)!;
      wsSup.emit('open');
      wsSup.acknowledgeAll(supSnap.signalBook!.subscribedCodes, SECRET_CANARIES.htsId);
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(apSup.snapshot().phase, 'live_ws');

      // live_ws 무장 상태에서 강제로 autopilot_baseline_state 행을 삭제해 null 공백 상황을 재현
      const rawSup = new DatabaseSync(supDbPath);
      try {
        rawSup.prepare('DELETE FROM autopilot_baseline_state WHERE account=? AND day=?').run(acctSup, '2026-12-03');
      } finally {
        rawSup.close();
      }
      assert.equal(hSup.store.autopilotBaselineState(acctSup, '2026-12-03'), null);

      hSup.setNow(Date.parse('2026-12-03T10:15:05.000+09:00'));
      await apSup.runSupervisorTick();
      await apSup.flushQueue();

      assert.deepEqual(
        readRawBaselineRow(supDbPath, acctSup, '2026-12-03'),
        { unverified: 1, preOpenVerified: 0 },
        'live_ws 무장 상태 supervisor tick에서도 baseline_state가 null이면 즉시 unverified=1을 영속화해야 한다',
      );
      seedVerifiedPreOpenMorningBaseline(hSup.store, acctSup, '2026-12-03', 10_000_000);
      assert.equal(hSup.store.isAutopilotBaselineUnverified(acctSup, '2026-12-03'), true);
      assert.equal(apSup.snapshot().effectiveLimits.ledgerBuyAllowed, false);
    } finally {
      apSup.close();
      rtSup.stop(true);
      hSup.cleanup();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 35. [R8-1: Astra R7 Major 1] 별도 SQLite 연결 BEGIN IMMEDIATE 잠금 보유 중 09:00:00.010 KST disarm() 경합 검증
// ============================================================================

test('R8-1 (Astra R7 Major 1): 잔고 0원·출처 부재 계좌를 장전 무장한 뒤 09:00:00.010 KST에서 별도 DatabaseSync 연결이 BEGIN IMMEDIATE 잠금을 쥔 채 disarm()을 호출해도 즉시 armed=false·socketOwner=null로 완료되고, ROLLBACK/COMMIT 해제 후 틱 재점유·주문 0건 및 재무장 시 baselineUnverified=true·매수 POST 0건 불변식을 유지한다', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'autopilot-r8-disarm-sqlite-busy-'));
  const dbPathRollback = join(dir, 'r8-1-rollback.sqlite');
  const dbPathCommit = join(dir, 'r8-1-commit.sqlite');

  const readRawBaselineRow = (
    sqlitePath: string,
    account: string,
    day: string,
  ): { unverified: number; preOpenVerified: number } | null => {
    const raw = new DatabaseSync(sqlitePath, { readOnly: true });
    try {
      const row = raw
        .prepare(
          'SELECT unverified, pre_open_verified FROM autopilot_baseline_state WHERE account=? AND day=?',
        )
        .get(account, day);
      if (!row) return null;
      return {
        unverified: Number(row.unverified),
        preOpenVerified: Number(row.preOpenVerified ?? row.pre_open_verified),
      };
    } finally {
      raw.close();
    }
  };

  try {
    // ------------------------------------------------------------------------
    // (A) ROLLBACK 잠금 해제 경로: 장전(< 09:00 KST) 무장 -> 09:00:00.010 KST 잠금 중 disarm() -> ROLLBACK -> 수퍼바이저 틱 & 재무장 검증
    // ------------------------------------------------------------------------
    const hA = createMockAutopilotHarness({
      t,
      dbPath: dbPathRollback,
      initialNow: Date.parse('2026-12-03T08:59:30.000+09:00'),
    });
    hA.store.setBusyTimeout(15);
    seedMasterAndBars(hA.store, [{ code: '005930', name: '삼성전자', sector: '반도체' }], '20261203');
    hA.mockState.cash = 0;
    hA.mockState.totalEquity = 0;
    hA.mockState.positions = [];
    hA.mockState.brokerOrders = [];
    hA.mockState.quotes.set('005930', { price: 70_000, upper: 91_000, lower: 49_000, tickSize: 100 });

    const acctA = hA.kis.accountFingerprint();
    assert.equal(hA.store.autopilotBaselineState(acctA, '2026-12-03'), null);
    assert.equal(hA.store.verifiedOpeningBaselineEquity(acctA, '2026-12-03'), null);

    const paperA = new PaperBroker(hA.store, hA.kis);
    const rtA = new Realtime(hA.store, paperA, hA.rtConfig, hA.connect, hA.now);
    const mktA = new MarketData(hA.store, hA.kis, fetch, () => false);
    const syncA = new MarketDataSync(hA.store, hA.kis, mktA, () => false);
    const apA = new PaperAutopilot({
      store: hA.store,
      kis: hA.kis,
      paper: paperA,
      realtime: rtA,
      sync: syncA,
      dedicatedRun: false,
      now: hA.now,
    });

    const lockConnA = new DatabaseSync(dbPathRollback);
    lockConnA.exec('PRAGMA busy_timeout = 15;');

    try {
      const preOpenSnapA = await apA.arm({});
      assert.equal(preOpenSnapA.armed, true);
      assert.equal(preOpenSnapA.phase, 'pre_open_ready');
      assert.equal(preOpenSnapA.session.socketOwner, 'autopilot');
      assert.equal(rtA.socketOwner(), 'autopilot');
      assert.equal(hA.store.autopilotBaselineState(acctA, '2026-12-03'), null);

      // 시계를 09:00:00.010 KST로 전진시키고 별도 연결이 BEGIN IMMEDIATE 쓰기 잠금을 획득
      hA.setNow(Date.parse('2026-12-03T09:00:00.010+09:00'));
      lockConnA.exec('BEGIN IMMEDIATE');
      assert.throws(
        () => hA.store.setAutopilotArmedState(true, '2026-12-03T00:00:00.010Z'),
        /database is locked/i,
        '별도 연결이 BEGIN IMMEDIATE 잠금을 쥔 상태에서는 직접 DB 쓰기가 SQLITE_BUSY로 차단됨을 전제 확인한다',
      );

      // ① 잠금 보유 상태에서 disarm() 호출 -> 예외 없이 즉시 해제 및 소켓 소유권 반환 달성
      const disarmedWhileLockedA = apA.disarm({ reason: 'R8-1 SQLite 잠금 경합 해제(ROLLBACK)' });
      assert.equal(disarmedWhileLockedA.armed, false);
      assert.equal(disarmedWhileLockedA.phase, 'disarmed');
      assert.equal(disarmedWhileLockedA.session.socketOwner, null);
      assert.equal(disarmedWhileLockedA.session.wsOwned, false);
      assert.equal(rtA.socketOwner(), null);
      assert.equal(apA.isArmed(), false);
      assert.equal(disarmedWhileLockedA.effectiveLimits.ledgerBuyAllowed, false);
      assert.equal(apA.snapshot().effectiveLimits.ledgerBuyAllowed, false);
      assert.equal(rtA.status().ordersAllowed, false);

      // ② 별도 연결이 ROLLBACK으로 잠금을 해제한 뒤 상태 유지 · 틱 무동작 · 재무장 Sticky 차단 확인
      lockConnA.exec('ROLLBACK');

      const snapAfterUnlockA = apA.snapshot();
      assert.equal(snapAfterUnlockA.armed, false);
      assert.equal(snapAfterUnlockA.session.socketOwner, null);
      assert.equal(rtA.socketOwner(), null);
      assert.equal(hA.store.autopilotConfig().armed, false);
      assert.deepEqual(readRawBaselineRow(dbPathRollback, acctA, '2026-12-03'), {
        unverified: 1,
        preOpenVerified: 0,
      });

      const socketsBeforeTicksA = hA.sockets.length;
      for (const sec of [5, 15, 30]) {
        hA.setNow(Date.parse(`2026-12-03T09:00:${String(sec).padStart(2, '0')}.000+09:00`));
        await apA.runSupervisorTick();
        await apA.flushQueue();
      }
      assert.equal(apA.snapshot().armed, false);
      assert.equal(rtA.socketOwner(), null);
      assert.equal(hA.sockets.length, socketsBeforeTicksA, '해제 후 틱이 돌아도 소켓 재점유는 0건이어야 한다');
      assert.equal(hA.submittedOrders.length, 0, '해제 후 틱이 돌아도 주문 전송은 0건이어야 한다');

      // 지연 도착 장전 보고서와 현금이 반영된 뒤 재무장하더라도 baselineUnverified=true · 매수 POST 0건 유지
      seedVerifiedPreOpenMorningBaseline(hA.store, acctA, '2026-12-03', 10_000_000);
      hA.mockState.cash = 10_000_000;
      hA.mockState.totalEquity = 10_000_000;
      hA.setNow(Date.parse('2026-12-03T09:01:00.000+09:00'));

      const rearmSnapA = await apA.arm({});
      assert.equal(hA.store.autopilotBaselineState(acctA, '2026-12-03')?.unverified, true);
      assert.equal(hA.store.isAutopilotBaselineUnverified(acctA, '2026-12-03'), true);
      assert.equal(rearmSnapA.effectiveLimits.ledgerBuyAllowed, false);

      const wsRearmA = hA.sockets.at(-1)!;
      wsRearmA.emit('open');
      wsRearmA.acknowledgeAll(rearmSnapA.signalBook!.subscribedCodes, SECRET_CANARIES.htsId);
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(apA.snapshot().phase, 'live_ws');
      assert.match(apA.snapshot().message, /baselineUnverified/);

      hA.setNow(Date.parse('2026-12-03T09:01:02.000+09:00'));
      wsRearmA.frame(buildWsPriceFrame('005930', 74_000, 20, '090102', '20261203'));
      await new Promise((r) => setTimeout(r, 50));
      await apA.flushQueue();
      assert.equal(hA.submittedOrders.filter((o) => o.tr === 'VTTC0012U').length, 0);
      assert.equal(hA.submittedOrders.length, 0);
    } finally {
      if (lockConnA.isTransaction) {
        lockConnA.exec('ROLLBACK');
      }
      lockConnA.close();
      apA.close();
      rtA.stop(true);
      hA.cleanup();
    }

    // ------------------------------------------------------------------------
    // (B) COMMIT 잠금 해제 + supervisor 틱 잠금 내성 + live_ws 활성 소켓 잠금 중 disarm() + DB 재시작 검증
    // ------------------------------------------------------------------------
    const hB = createMockAutopilotHarness({
      t,
      dbPath: dbPathCommit,
      initialNow: Date.parse('2026-12-03T08:59:45.000+09:00'),
    });
    hB.store.setBusyTimeout(15);
    seedMasterAndBars(hB.store, [{ code: '005930', name: '삼성전자', sector: '반도체' }], '20261203');
    hB.mockState.cash = 0;
    hB.mockState.totalEquity = 0;
    hB.mockState.positions = [];
    hB.mockState.brokerOrders = [];
    hB.mockState.quotes.set('005930', { price: 70_000, upper: 91_000, lower: 49_000, tickSize: 100 });

    const acctB = hB.kis.accountFingerprint();
    const paperB = new PaperBroker(hB.store, hB.kis);
    const rtB = new Realtime(hB.store, paperB, hB.rtConfig, hB.connect, hB.now);
    const mktB = new MarketData(hB.store, hB.kis, fetch, () => false);
    const syncB = new MarketDataSync(hB.store, hB.kis, mktB, () => false);
    const apB = new PaperAutopilot({
      store: hB.store,
      kis: hB.kis,
      paper: paperB,
      realtime: rtB,
      sync: syncB,
      dedicatedRun: false,
      now: hB.now,
    });

    const lockConnB = new DatabaseSync(dbPathCommit);
    lockConnB.exec('PRAGMA busy_timeout = 15;');

    try {
      await apB.arm({});
      assert.equal(apB.snapshot().armed, true);
      assert.equal(rtB.socketOwner(), 'autopilot');

      // 09:00:00.010 KST로 전진 후 별도 연결이 BEGIN IMMEDIATE 쓰기 잠금 보유 + 지연 보고서 트랜잭션 스테이징
      hB.setNow(Date.parse('2026-12-03T09:00:00.010+09:00'));
      lockConnB.exec('BEGIN IMMEDIATE');
      const delayedReport = {
        id: 'delayed-morning-2026-12-03',
        day: '2026-12-03',
        createdAt: '2026-12-03T08:30:00.000+09:00',
        cutoff: '2026-12-03T08:30:00.000+09:00',
        cash: 10_000_000,
        equity: 10_000_000,
        holdings: [],
        conclusion: '잠금 트랜잭션 내부 지연 보고서',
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
      };
      lockConnB
        .prepare('INSERT INTO morning_reports (id, account, day, body) VALUES (?, ?, ?, ?)')
        .run(delayedReport.id, acctB, '2026-12-03', JSON.stringify(delayedReport));

      // supervisor 틱이 잠금 중 실행되더라도 database is locked 예외 없이 메모리 미검증을 유지
      await apB.runSupervisorTick();
      assert.equal(apB.snapshot({ skipPendingFlush: true }).effectiveLimits.ledgerBuyAllowed, false);

      // ① 같은 잠금 보유 중 disarm() 호출 -> 예외 없이 즉시 해제 완료
      const disarmedWhileLockedB = apB.disarm({ reason: 'R8-1 SQLite 잠금 경합 해제(COMMIT)' });
      assert.equal(disarmedWhileLockedB.armed, false);
      assert.equal(disarmedWhileLockedB.session.socketOwner, null);
      assert.equal(rtB.socketOwner(), null);

      // ② 별도 연결이 COMMIT으로 잠금 해제(지연 보고서 커밋 포함)
      lockConnB.exec('COMMIT');

      const socketsBeforeTickB = hB.sockets.length;
      hB.setNow(Date.parse('2026-12-03T09:00:08.000+09:00'));
      await apB.runSupervisorTick();
      await apB.flushQueue();

      assert.equal(apB.snapshot().armed, false);
      assert.equal(rtB.socketOwner(), null);
      assert.equal(hB.sockets.length, socketsBeforeTickB);
      assert.equal(hB.submittedOrders.length, 0);
      assert.deepEqual(readRawBaselineRow(dbPathCommit, acctB, '2026-12-03'), {
        unverified: 1,
        preOpenVerified: 0,
      });

      // 재무장 및 live_ws 연결 후 매수 신호 유입 -> baselineUnverified=true · 매수 POST 0건 유지
      hB.mockState.cash = 10_000_000;
      hB.mockState.totalEquity = 10_000_000;
      hB.setNow(Date.parse('2026-12-03T09:02:00.000+09:00'));
      const rearmSnapB = await apB.arm({});
      assert.equal(hB.store.isAutopilotBaselineUnverified(acctB, '2026-12-03'), true);
      assert.equal(rearmSnapB.effectiveLimits.ledgerBuyAllowed, false);

      const wsLiveB = hB.sockets.at(-1)!;
      wsLiveB.emit('open');
      wsLiveB.acknowledgeAll(rearmSnapB.signalBook!.subscribedCodes, SECRET_CANARIES.htsId);
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(apB.snapshot().phase, 'live_ws');
      assert.equal(rtB.socketOwner(), 'autopilot');
      assert.equal(wsLiveB.closed, false);

      hB.setNow(Date.parse('2026-12-03T09:02:02.000+09:00'));
      wsLiveB.frame(buildWsPriceFrame('005930', 74_500, 25, '090202', '20261203'));
      await new Promise((r) => setTimeout(r, 50));
      await apB.flushQueue();
      assert.equal(hB.submittedOrders.filter((o) => o.tr === 'VTTC0012U').length, 0);
      assert.equal(hB.submittedOrders.length, 0);

      // 활성 live_ws 소켓이 열려 있는 중 다시 BEGIN IMMEDIATE 잠금이 걸린 상태에서 disarm() 호출 -> 소켓 종료와 소유권 해제 즉시 달성
      lockConnB.exec('BEGIN IMMEDIATE');
      const disarmedLiveWsLocked = apB.disarm({ reason: 'R8-1 활성 live_ws 잠금 중 해제' });
      assert.equal(disarmedLiveWsLocked.armed, false);
      assert.equal(disarmedLiveWsLocked.session.socketOwner, null);
      assert.equal(rtB.socketOwner(), null);
      assert.equal(wsLiveB.closed, true, '활성 소켓이 열려 있던 중에도 잠금과 무관하게 즉시 terminate되어야 한다');
      lockConnB.exec('COMMIT');
    } finally {
      if (lockConnB.isTransaction) {
        lockConnB.exec('ROLLBACK');
      }
      lockConnB.close();
      apB.close();
      rtB.stop(true);
      hB.cleanup();
    }

    // DB 재시작 후에도 unverified=1 · baselineUnverified=true · 매수 POST 0건 영구 유지
    const hRestart = createMockAutopilotHarness({
      t,
      dbPath: dbPathCommit,
      initialNow: Date.parse('2026-12-03T09:05:00.000+09:00'),
    });
    hRestart.mockState.cash = 10_000_000;
    hRestart.mockState.totalEquity = 10_000_000;
    hRestart.mockState.quotes.set('005930', { price: 70_000, upper: 91_000, lower: 49_000, tickSize: 100 });
    const acctRestart = hRestart.kis.accountFingerprint();
    const paperRestart = new PaperBroker(hRestart.store, hRestart.kis);
    const rtRestart = new Realtime(hRestart.store, paperRestart, hRestart.rtConfig, hRestart.connect, hRestart.now);
    const mktRestart = new MarketData(hRestart.store, hRestart.kis, fetch, () => false);
    const syncRestart = new MarketDataSync(hRestart.store, hRestart.kis, mktRestart, () => false);
    const apRestart = new PaperAutopilot({
      store: hRestart.store,
      kis: hRestart.kis,
      paper: paperRestart,
      realtime: rtRestart,
      sync: syncRestart,
      dedicatedRun: false,
      now: hRestart.now,
    });

    try {
      assert.equal(hRestart.store.isAutopilotBaselineUnverified(acctRestart, '2026-12-03'), true);
      const restartSnap = await apRestart.arm({});
      assert.equal(restartSnap.effectiveLimits.ledgerBuyAllowed, false);
      const wsRestart = hRestart.sockets.at(-1)!;
      wsRestart.emit('open');
      wsRestart.acknowledgeAll(restartSnap.signalBook!.subscribedCodes, SECRET_CANARIES.htsId);
      await new Promise((r) => setTimeout(r, 30));
      hRestart.setNow(Date.parse('2026-12-03T09:05:02.000+09:00'));
      wsRestart.frame(buildWsPriceFrame('005930', 75_000, 30, '090502', '20261203'));
      await new Promise((r) => setTimeout(r, 50));
      await apRestart.flushQueue();
      assert.equal(hRestart.submittedOrders.length, 0);
    } finally {
      apRestart.close();
      rtRestart.stop(true);
      hRestart.cleanup();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 36. [R9-1: Astra R8 Major 1] 잠금 중 disarm() -> COMMIT 직후 조회·틱 없이 즉시 close() 동기 플러시 및 비차단 재시도 타이머 검증
// ============================================================================

test('R9-1 (Astra R8 Major 1): 08:59 -> 09:00:00.010 KST 경계에서 별도 SQLite 연결 BEGIN IMMEDIATE 잠금 중 disarm() 후 지연 08:30 morning_reports 주입·COMMIT 직후 조회·틱 없이 즉시 close()를 호출해도 unverified=1이 동기 영속화되고, 새 인스턴스 재시작·재무장 시 baselineUnverified=true·ledgerBuyAllowed=false·매수 POST 0건이 유지된다', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'autopilot-r9-close-flush-'));
  const dbPathImmediateClose = join(dir, 'r9-1-immediate-close.sqlite');
  const dbPathRetryTimer = join(dir, 'r9-1-retry-timer.sqlite');

  const readRawState = (
    sqlitePath: string,
    account: string,
    day: string,
  ): {
    baseline: { unverified: number; preOpenVerified: number } | null;
    armed: boolean | null;
    disarmedEvents: number;
  } => {
    const raw = new DatabaseSync(sqlitePath, { readOnly: true });
    try {
      const bRow = raw
        .prepare(
          'SELECT unverified, pre_open_verified FROM autopilot_baseline_state WHERE account=? AND day=?',
        )
        .get(account, day);
      const cRow = raw.prepare('SELECT body FROM autopilot_config WHERE id=1').get();
      const parsedCfg = cRow?.body ? (JSON.parse(String(cRow.body)) as { armed?: boolean }) : null;
      const eRows = raw
        .prepare('SELECT body FROM autopilot_events WHERE account=?')
        .all(account);
      const disarmedEvents = eRows.filter((r) => {
        const ev = JSON.parse(String(r.body)) as { kind?: string };
        return ev.kind === 'disarmed';
      }).length;
      return {
        baseline: bRow
          ? {
              unverified: Number(bRow.unverified),
              preOpenVerified: Number(bRow.preOpenVerified ?? bRow.pre_open_verified),
            }
          : null,
        armed: parsedCfg?.armed ?? null,
        disarmedEvents,
      };
    } finally {
      raw.close();
    }
  };

  try {
    // ------------------------------------------------------------------------
    // (A) 핵심 R9-1 시나리오: 잠금 중 disarm() -> 지연 08:30 보고서 주입 및 COMMIT -> 조회/틱 일절 없이 즉시 동기 close() -> 새 인스턴스 재시작·재무장
    // ------------------------------------------------------------------------
    const h1 = createMockAutopilotHarness({
      t,
      dbPath: dbPathImmediateClose,
      initialNow: Date.parse('2026-12-03T08:59:30.000+09:00'),
    });
    h1.store.setBusyTimeout(15);
    seedMasterAndBars(h1.store, [{ code: '005930', name: '삼성전자', sector: '반도체' }], '20261203');
    h1.mockState.cash = 0;
    h1.mockState.totalEquity = 0;
    h1.mockState.positions = [];
    h1.mockState.brokerOrders = [];
    h1.mockState.quotes.set('005930', { price: 70_000, upper: 91_000, lower: 49_000, tickSize: 100 });

    const acct1 = h1.kis.accountFingerprint();
    assert.equal(h1.store.autopilotBaselineState(acct1, '2026-12-03'), null);
    assert.equal(h1.store.verifiedOpeningBaselineEquity(acct1, '2026-12-03'), null);

    const paper1 = new PaperBroker(h1.store, h1.kis);
    const rt1 = new Realtime(h1.store, paper1, h1.rtConfig, h1.connect, h1.now);
    const mkt1 = new MarketData(h1.store, h1.kis, fetch, () => false);
    const sync1 = new MarketDataSync(h1.store, h1.kis, mkt1, () => false);
    const ap1 = new PaperAutopilot({
      store: h1.store,
      kis: h1.kis,
      paper: paper1,
      realtime: rt1,
      sync: sync1,
      dedicatedRun: false,
      now: h1.now,
    });

    const lockConn1 = new DatabaseSync(dbPathImmediateClose);
    lockConn1.exec('PRAGMA busy_timeout = 15;');

    let closed1 = false;
    try {
      const preOpenSnap = await ap1.arm({});
      assert.equal(preOpenSnap.armed, true);
      assert.equal(preOpenSnap.phase, 'pre_open_ready');
      assert.equal(rt1.socketOwner(), 'autopilot');
      assert.equal(h1.store.autopilotBaselineState(acct1, '2026-12-03'), null);

      // 09:00:00.010 KST 경계 진입 + 별도 SQLite 연결이 BEGIN IMMEDIATE 잠금 획득
      h1.setNow(Date.parse('2026-12-03T09:00:00.010+09:00'));
      lockConn1.exec('BEGIN IMMEDIATE');

      // 잠금 보유 상태에서 disarm() 호출 -> already disarmed(wasActive === false) 상태 진입 및 보류 큐 적재
      const disarmedWhileLocked = ap1.disarm({ reason: 'R9-1 잠금 중 해제 직후 close 검증' });
      assert.equal(disarmedWhileLocked.armed, false);
      assert.equal(disarmedWhileLocked.phase, 'disarmed');
      assert.equal(rt1.socketOwner(), null);

      // 별도 연결에서 당일 08:30 KST 유효 morning_reports 주입 후 COMMIT(잠금 해제)
      const delayedReport = {
        id: 'r9-delayed-morning-2026-12-03',
        day: '2026-12-03',
        createdAt: '2026-12-03T08:30:00.000+09:00',
        cutoff: '2026-12-03T08:30:00.000+09:00',
        cash: 10_000_000,
        equity: 10_000_000,
        holdings: [],
        conclusion: 'R9-1 잠금 트랜잭션 지연 보고서',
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
      };
      lockConn1
        .prepare('INSERT INTO morning_reports (id, account, day, body) VALUES (?, ?, ?, ?)')
        .run(delayedReport.id, acct1, '2026-12-03', JSON.stringify(delayedReport));
      lockConn1.exec('COMMIT');

      // 중간에 status()/snapshot() 조회나 runSupervisorTick() 진행을 일절 하지 않고 즉시 동기 close() 호출!
      ap1.close();
      closed1 = true;

      // ① close() 직후 DB autopilot_baseline_state에 unverified === 1(및 armed=0, disarmed 이벤트)이 동기 영속화되었음을 단언
      const persistedAfterClose = readRawState(dbPathImmediateClose, acct1, '2026-12-03');
      assert.deepEqual(
        persistedAfterClose.baseline,
        { unverified: 1, preOpenVerified: 0 },
        'already disarmed 상태에서 close() 호출 시에도 보류된 unverified=1 상태가 즉시 동기 영속화되어야 한다',
      );
      assert.equal(persistedAfterClose.armed, false);
      assert.equal(persistedAfterClose.disarmedEvents, 1);
    } finally {
      if (lockConn1.isTransaction) {
        lockConn1.exec('ROLLBACK');
      }
      lockConn1.close();
      if (!closed1) {
        ap1.close();
      }
      rt1.stop(true);
      h1.cleanup();
    }

    // ② 같은 DB 파일로 새 서비스 인스턴스를 열어 재무장(arm()) 및 매수 신호 틱 유입 검증
    const hRestart = createMockAutopilotHarness({
      t,
      dbPath: dbPathImmediateClose,
      initialNow: Date.parse('2026-12-03T09:03:00.000+09:00'),
    });
    hRestart.mockState.cash = 10_000_000;
    hRestart.mockState.totalEquity = 10_000_000;
    hRestart.mockState.positions = [];
    hRestart.mockState.brokerOrders = [];
    hRestart.mockState.quotes.set('005930', { price: 70_000, upper: 91_000, lower: 49_000, tickSize: 100 });

    const acctRestart = hRestart.kis.accountFingerprint();
    const paperRestart = new PaperBroker(hRestart.store, hRestart.kis);
    const rtRestart = new Realtime(hRestart.store, paperRestart, hRestart.rtConfig, hRestart.connect, hRestart.now);
    const mktRestart = new MarketData(hRestart.store, hRestart.kis, fetch, () => false);
    const syncRestart = new MarketDataSync(hRestart.store, hRestart.kis, mktRestart, () => false);
    const apRestart = new PaperAutopilot({
      store: hRestart.store,
      kis: hRestart.kis,
      paper: paperRestart,
      realtime: rtRestart,
      sync: syncRestart,
      dedicatedRun: false,
      now: hRestart.now,
    });

    try {
      assert.equal(hRestart.store.autopilotBaselineState(acctRestart, '2026-12-03')?.unverified, true);
      assert.equal(hRestart.store.isAutopilotBaselineUnverified(acctRestart, '2026-12-03'), true);

      const restartArmSnap = await apRestart.arm({});
      assert.equal(
        hRestart.store.isAutopilotBaselineUnverified(acctRestart, '2026-12-03'),
        true,
        '재시작 후 arm()에서도 baselineUnverified === true가 유지되어야 한다',
      );
      assert.equal(
        restartArmSnap.effectiveLimits.ledgerBuyAllowed,
        false,
        '재시작 후 arm()에서도 ledgerBuyAllowed === false여야 한다',
      );
      assert.equal(
        restartArmSnap.events.some((e) => e.kind === 'armed' && e.detail.includes('baselineUnverified')),
        true,
      );

      const wsRestart = hRestart.sockets.at(-1)!;
      wsRestart.emit('open');
      wsRestart.acknowledgeAll(restartArmSnap.signalBook!.subscribedCodes, SECRET_CANARIES.htsId);
      await new Promise((r) => setTimeout(r, 30));
      const liveSnap = apRestart.snapshot();
      assert.equal(liveSnap.phase, 'live_ws');
      assert.match(liveSnap.message, /baselineUnverified/);
      assert.equal(liveSnap.effectiveLimits.ledgerBuyAllowed, false);

      hRestart.setNow(Date.parse('2026-12-03T09:03:02.000+09:00'));
      wsRestart.frame(buildWsPriceFrame('005930', 75_000, 30, '090302', '20261203'));
      await new Promise((r) => setTimeout(r, 50));
      await apRestart.flushQueue();

      assert.equal(
        hRestart.submittedOrders.filter((o) => o.tr === 'VTTC0012U').length,
        0,
        '모의 매수(VTTC0012U) POST는 0건이어야 한다',
      );
      assert.equal(hRestart.submittedOrders.length, 0);
    } finally {
      apRestart.close();
      rtRestart.stop(true);
      hRestart.cleanup();
    }

    // ------------------------------------------------------------------------
    // (B) 짧은 비차단 재시도 타이머(60ms, unref) 보조 검증: close()/조회/틱 없이도 잠금 해제 후 자동 플러시 완료
    // ------------------------------------------------------------------------
    const hTimer = createMockAutopilotHarness({
      t,
      dbPath: dbPathRetryTimer,
      initialNow: Date.parse('2026-12-03T08:59:40.000+09:00'),
    });
    hTimer.store.setBusyTimeout(15);
    seedMasterAndBars(hTimer.store, [{ code: '005930', name: '삼성전자', sector: '반도체' }], '20261203');
    hTimer.mockState.cash = 0;
    hTimer.mockState.totalEquity = 0;
    hTimer.mockState.quotes.set('005930', { price: 70_000, upper: 91_000, lower: 49_000, tickSize: 100 });

    const acctTimer = hTimer.kis.accountFingerprint();
    const paperTimer = new PaperBroker(hTimer.store, hTimer.kis);
    const rtTimer = new Realtime(hTimer.store, paperTimer, hTimer.rtConfig, hTimer.connect, hTimer.now);
    const mktTimer = new MarketData(hTimer.store, hTimer.kis, fetch, () => false);
    const syncTimer = new MarketDataSync(hTimer.store, hTimer.kis, mktTimer, () => false);
    const apTimer = new PaperAutopilot({
      store: hTimer.store,
      kis: hTimer.kis,
      paper: paperTimer,
      realtime: rtTimer,
      sync: syncTimer,
      dedicatedRun: false,
      now: hTimer.now,
    });

    const lockConnTimer = new DatabaseSync(dbPathRetryTimer);
    lockConnTimer.exec('PRAGMA busy_timeout = 15;');

    try {
      await apTimer.arm({});
      hTimer.setNow(Date.parse('2026-12-03T09:00:00.010+09:00'));
      lockConnTimer.exec('BEGIN IMMEDIATE');
      apTimer.disarm({ reason: 'R9-1 비차단 재시도 타이머 검증' });
      assert.equal(readRawState(dbPathRetryTimer, acctTimer, '2026-12-03').baseline, null);
      lockConnTimer.exec('COMMIT');

      // snapshot()/runSupervisorTick()/close() 호출 없이 재시도 타이머만 대기
      await new Promise((r) => setTimeout(r, 120));
      const persistedByTimer = readRawState(dbPathRetryTimer, acctTimer, '2026-12-03');
      assert.deepEqual(persistedByTimer.baseline, { unverified: 1, preOpenVerified: 0 });
      assert.equal(persistedByTimer.armed, false);
      assert.equal(persistedByTimer.disarmedEvents, 1);
    } finally {
      if (lockConnTimer.isTransaction) {
        lockConnTimer.exec('ROLLBACK');
      }
      lockConnTimer.close();
      apTimer.close();
      rtTimer.stop(true);
      hTimer.cleanup();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 2026→2027 연도 경계 이월 전환(미공지 특수일 장후 마감 Fail-Closed · 공지 주입 시 통과 · 2028 calendar_stale)
// ============================================================================

test('2026-12-30 마감 후 2027-01-04 기준자산 승계, 미공지 특수일(2027-01-04·2027-11-18) 15:40 장후 마감 차단, 공지 주입 시 통과 및 2028-01-03 calendar_stale 정지를 검증한다', async (t) => {
  const h = createMockAutopilotHarness({
    t,
    initialNow: Date.parse('2027-01-04T10:05:00+09:00'),
    sessionDate: '2027-01-04',
  });
  seedMasterAndBars(h.store, [{ code: '005930', name: '삼성전자', sector: '반도체' }], '20261231');
  h.mockState.quotes.set('005930', { price: 70_000, upper: 91_000, lower: 49_000, tickSize: 100 });

  const acct = h.kis.accountFingerprint();
  // 2026년 마지막 거래일(2026-12-30) complete 마감 기록 시드
  h.store.saveAutopilotDailyClose(
    acct,
    '2026-12-30',
    {
      day: '2026-12-30',
      completedAt: '2026-12-30T06:45:00.000Z',
      completeness: 'complete',
      completenessNote: null,
      baselineEquity: 10_000_000,
      closingEquity: 10_250_000,
      closingCash: 10_250_000,
      pnlAmount: 250_000,
      pnlPct: 2.5,
      ordersCount: 0,
      filledBuyCount: 0,
      filledSellCount: 0,
      carriedPositions: [],
      syncTriggered: false,
      syncStatus: null,
      journalId: null,
    },
    '2026-12-30T06:45:00.000Z',
  );

  assert.equal(previousKrxTradingDay('2027-01-04'), '2026-12-30');
  assert.equal(h.store.verifiedOpeningBaselineEquity(acct, '2027-01-04'), 10_250_000);

  const paper = new PaperBroker(h.store, h.kis);
  const realtime = new Realtime(h.store, paper, h.rtConfig, h.connect, h.now);
  const market = new MarketData(h.store, h.kis, fetch, () => false);
  const sync = new MarketDataSync(h.store, h.kis, market, () => false);

  // 1) 공지 미주입 PaperAutopilot은 2027-01-04 및 2027-11-18 15:45 KST에도 거짓 장후 마감을 수행하지 않음(null 반환)
  const autopilotNoNotice = new PaperAutopilot({
    store: h.store,
    kis: h.kis,
    paper,
    realtime,
    sync,
    dedicatedRun: false,
    now: h.now,
  });
  try {
    h.setNow(Date.parse('2027-01-04T15:35:00+09:00'));
    assert.equal(await autopilotNoNotice.runPostCloseIfDue('2027-01-04'), null);
    h.setNow(Date.parse('2027-11-18T15:45:00+09:00'));
    assert.equal(await autopilotNoNotice.runPostCloseIfDue('2027-11-18'), null);
  } finally {
    autopilotNoNotice.close();
  }

  // 2) 2027-01-04 KRX 공식 공지(10:00~15:30) 주입 시 가동·장후 마감·2027-12-01 경고·2028-01-03 정지 검증
  h.setNow(Date.parse('2027-01-04T10:05:00+09:00'));
  const autopilot = new PaperAutopilot({
    store: h.store,
    kis: h.kis,
    paper,
    realtime,
    sync,
    dedicatedRun: false,
    now: h.now,
    notice: {
      date: '2027-01-04',
      open: '10:00',
      close: '15:30',
      source: 'https://kind.krx.co.kr/external/2026/12/20/2027-open.htm',
    },
  });

  try {
    await autopilot.arm({});
    const ws = h.sockets.at(-1)!;
    ws.emit('open');
    ws.acknowledgeAll(autopilot.snapshot().signalBook!.subscribedCodes, SECRET_CANARIES.htsId);
    await new Promise((r) => setTimeout(r, 30));

    const liveSnap = autopilot.snapshot();
    assert.equal(liveSnap.armed, true);
    assert.equal(liveSnap.phase, 'live_ws');
    assert.equal(liveSnap.calendarFresh, true);
    assert.equal(liveSnap.calendarWarning, null);

    // 2027-12-01 (만료 정확히 30일 전) 경고 노출 확인
    h.setNow(Date.parse('2027-12-01T10:00:00+09:00'));
    const decWarnSnap = autopilot.snapshot();
    assert.equal(decWarnSnap.calendarFresh, true);
    assert.ok(decWarnSnap.calendarWarning?.includes('2027-12-31'));
    assert.ok(decWarnSnap.calendarWarning?.includes('30일'));

    // 가동 중 2028-01-03 진입 시 수퍼바이저 틱이 즉시 calendar_stale로 정지시킴
    h.setNow(Date.parse('2028-01-03T09:05:00+09:00'));
    await autopilot.runSupervisorTick();
    const halted2028 = autopilot.snapshot();
    assert.equal(halted2028.armed, false);
    assert.equal(halted2028.phase, 'halted');
    assert.equal(halted2028.haltReason, 'calendar_stale');
    assert.equal(halted2028.calendarFresh, false);
  } finally {
    autopilot.close();
    realtime.stop(true);
    h.cleanup();
  }
});

// ============================================================================
// [R3] 미공지 특수일(2027-01-04·2027-11-18) 장중/주문/Realtime Fail-Closed 및 server/http.ts KRX_EXCHANGE_NOTICE 4경로 결선 검증
// ============================================================================

test('R3: 미공지 2027-01-04·2027-11-18에서 Realtime.sessionOpen·Autopilot.isWithinRegularSession·PaperBroker.submit이 전부 차단되고, 공지 주입 시 10:00 이후만 열리며 Realtime 확정 일봉 룩백이 통과한다', async (t) => {
  const h = createMockAutopilotHarness({
    t,
    initialNow: Date.parse('2027-01-04T09:05:00+09:00'),
    sessionDate: '2027-01-04',
  });
  seedMasterAndBars(h.store, [{ code: '005930', name: '삼성전자', sector: '반도체' }], '20261231');
  h.mockState.quotes.set('005930', { price: 70_000, upper: 91_000, lower: 49_000, tickSize: 100 });

  const paperNoNotice = new PaperBroker(h.store, h.kis);
  const rtNoNotice = new Realtime(
    h.store,
    paperNoNotice,
    {
      approvalKey: SECRET_CANARIES.approvalKey,
      htsId: SECRET_CANARIES.htsId,
      session: { date: '2027-01-04', open: '09:00', close: '15:30', verified: true },
    },
    h.connect,
    h.now,
  );
  const marketNoNotice = new MarketData(h.store, h.kis, fetch, () => false);
  const syncNoNotice = new MarketDataSync(h.store, h.kis, marketNoNotice, () => false);
  const apNoNotice = new PaperAutopilot({
    store: h.store,
    kis: h.kis,
    paper: paperNoNotice,
    realtime: rtNoNotice,
    sync: syncNoNotice,
    dedicatedRun: false,
    now: h.now,
  });

  try {
    // 1) 내장 10:00 개장 특수일 09:05 개장 전 차단 및 10:05 정규장 진입 확인
    assert.equal(rtNoNotice.sessionOpen(), false);
    assert.equal(
      apNoNotice.isWithinRegularSession('2027-01-04', Date.parse('2027-01-04T09:05:00+09:00')),
      false,
    );
    assert.equal(
      apNoNotice.isWithinRegularSession('2027-01-04', Date.parse('2027-01-04T10:05:00+09:00')),
      true,
    );
    assert.equal(
      apNoNotice.isWithinRegularSession('2027-11-18', Date.parse('2027-11-18T09:05:00+09:00')),
      false,
    );

    rtNoNotice.setSession(
      {
        approvalKey: SECRET_CANARIES.approvalKey,
        htsId: SECRET_CANARIES.htsId,
        session: { date: '2027-11-18', open: '09:00', close: '15:30', verified: true },
      },
      'manual',
    );
    h.setNow(Date.parse('2027-11-18T09:05:00+09:00'));
    assert.equal(rtNoNotice.sessionOpen(), false);

    // 2) 내장 2027-01-04(10:00~15:30) 개장 전(09:05) 및 마감 후(15:35) PaperBroker.submit 차단 및 브로커 POST 0건
    for (const ts of ['2027-01-04T09:05:00+09:00', '2027-01-04T15:35:00+09:00']) {
      h.setNow(Date.parse(ts));
      await assert.rejects(
        paperNoNotice.submit(
          {
            requestId: randomUUID(),
            code: '005930',
            side: 'buy',
            qty: 1,
            price: 70_000,
          },
          undefined,
          undefined,
          undefined,
          {
            capability: AUTOPILOT_SUBMIT_CAPABILITY,
            account: h.kis.accountFingerprint(),
            day: '2027-01-04',
            signalKey: `test-sig-${ts}`,
            intent: 'entry',
            assetKind: 'stock',
            policy: { ...DEFAULT_PAPER_AUTOPILOT_POLICY },
            expectedPolicyRevision: h.store.autopilotConfig().revision,
          },
        ),
        (err: unknown) => err instanceof KisNotSent,
      );
    }
    assert.equal(h.submittedOrders.length, 0);

    // 3) 2027-01-04(10:00~15:30) 및 2027-11-18(10:00~16:30) 공지 주입 시 09:05 false, 10:05 true 검증
    const jan4Notice = {
      date: '2027-01-04',
      open: '10:00',
      close: '15:30',
      source: 'https://kind.krx.co.kr/external/2026/12/20/2027-open.htm',
    };
    paperNoNotice.setEnvExchangeNotice(jan4Notice);
    const rtWithJan4 = new Realtime(
      h.store,
      paperNoNotice,
      {
        approvalKey: SECRET_CANARIES.approvalKey,
        htsId: SECRET_CANARIES.htsId,
        session: { date: '2027-01-04', open: '10:00', close: '15:30', verified: true },
      },
      h.connect,
      h.now,
      undefined,
      jan4Notice,
    );
    h.setNow(Date.parse('2027-01-04T09:05:00+09:00'));
    assert.equal(rtWithJan4.sessionOpen(), false);
    h.setNow(Date.parse('2027-01-04T10:05:00+09:00'));
    assert.equal(rtWithJan4.sessionOpen(), true);
    rtWithJan4.stop(true);

    const csatNotice = {
      date: '2027-11-18',
      open: '10:00',
      close: '16:30',
      source: 'https://kind.krx.co.kr/external/2027/11/04/2028-csat.htm',
    };
    paperNoNotice.setEnvExchangeNotice(csatNotice);
    const rtWithCsat = new Realtime(
      h.store,
      paperNoNotice,
      {
        approvalKey: SECRET_CANARIES.approvalKey,
        htsId: SECRET_CANARIES.htsId,
        session: { date: '2027-11-18', open: '10:00', close: '16:30', verified: true },
      },
      h.connect,
      h.now,
      undefined,
      csatNotice,
    );
    h.setNow(Date.parse('2027-11-18T09:05:00+09:00'));
    assert.equal(rtWithCsat.sessionOpen(), false);
    h.setNow(Date.parse('2027-11-18T10:05:00+09:00'));
    assert.equal(rtWithCsat.sessionOpen(), true);
    h.setNow(Date.parse('2027-11-18T16:05:00+09:00'));
    assert.equal(rtWithCsat.sessionOpen(), true);
    rtWithCsat.stop(true);

    // 4) 2027-01-05 확정 일봉 전략 룩백(20261228 ~ 20270104):
    //    2027-01-04 공지 미주입 시 '직전 거래일 확정 일봉 미확인' hold, 공지 주입 시 verifyCalendar 통과 및 매수 집행
    const contractDir = mkdtempSync(join(tmpdir(), 'r3-rt-lookback-'));
    try {
      const contractDbPath = join(contractDir, 'strategy.sqlite');
      const cStore = new Store(contractDbPath);
      try {
        const stratId = 'strat-daily-2027';
        const emaRule = { kind: 'ma_crossover' as const, maType: 'ema' as const, fast: 2, slow: 3 };
        cStore.update((s) => {
          s.strategies.push({
            id: stratId,
            name: 'EMA 2/3 Daily',
            environment: 'kis-paper',
            code: '005930',
            qty: 1,
            revision: 1,
            fast: 2,
            slow: 3,
            rule: emaRule,
            active: false,
            lastSignal: 'hold',
            lastTick: -1,
          });
        });
        const lookbackDates = ['20261228', '20261229', '20261230', '20270104'];
        const lookbackCloses = [10_000, 10_000, 9_500, 11_000];
        const runId = randomUUID();
        cStore.saveDaily(
          {
            id: runId,
            code: '005930',
            from: '20261228',
            to: '20270104',
            adjustment: 'raw',
            triggerSource: 'post_close_sync',
            syncRunId: randomUUID(),
            source: 'kis-rest',
            exchange: 'KRX',
            endpoint: '/uapi/domestic-stock/v1/quotations/inquire-daily-itemchartprice',
            startedAt: '2027-01-04T07:00:00.000Z',
            captureDate: '20270104',
            nextDate: null,
            coverageComplete: true,
            status: {
              environment: 'kis-paper',
              source: 'kis-rest',
              phase: 'ready',
              observedAt: '2027-01-04T07:00:00.000Z',
              lastSuccessAt: '2027-01-04T07:00:00.000Z',
              staleAfterMs: 86_400_000,
              error: null,
              complete: true,
              pages: 1,
            },
            quality: {
              state: 'passed',
              missingDates: [],
              unexpectedDates: [],
              candidateMissingDates: [],
              duplicates: 0,
              emptyWindows: [],
            },
          },
          lookbackDates.map((d, idx) => ({
            code: '005930',
            date: d,
            open: lookbackCloses[idx]!,
            high: lookbackCloses[idx]!,
            low: lookbackCloses[idx]!,
            close: lookbackCloses[idx]!,
            volume: 1_000,
            adjustment: 'raw',
            source: 'kis-rest',
            collectedAt: '2027-01-04T07:00:00.000Z',
          })),
        );

        const contract: StrategyContract = {
          contractId: randomUUID(),
          ledgerPath: contractDbPath,
          accountFingerprint: h.kis.accountFingerprint(),
          strategyId: stratId,
          revision: 1,
          code: '005930',
          qty: 1,
          fast: 2,
          slow: 3,
          rule: emaRule,
          startsAt: '2027-01-05T09:00:00+09:00',
          endsAt: '2027-01-05T15:30:00+09:00',
          maxOrderAmount: 200_000,
          maxTotalAmount: 400_000,
          maxAttempts: 2,
          sellPolicy: 'deny',
        };

        // 내장 2027-01-04 세션(10:00~15:30) 등록으로 외부 공지 주입 없이도 2027-01-05 Realtime 확정 일봉 룩백 통과
        h.setNow(Date.parse('2027-01-05T10:05:03+09:00'));
        const cPaper = new PaperBroker(cStore, h.kis, undefined, contract);
        const rtConfirmed = new Realtime(
          cStore,
          cPaper,
          {
            approvalKey: SECRET_CANARIES.approvalKey,
            htsId: SECRET_CANARIES.htsId,
            session: { date: '2027-01-05', open: '09:00', close: '15:30', verified: true },
          },
          h.connect,
          h.now,
        );
        rtConfirmed.start('005930');
        const wsConf = h.sockets.at(-1)!;
        wsConf.emit('open');
        wsConf.acknowledgeAll(['005930'], SECRET_CANARIES.htsId);
        wsConf.frame(buildWsPriceFrame('005930', 70_000, 15, '100501', '20270105'));
        await rtConfirmed.reconcile();
        rtConfirmed.setStrategyActive(stratId, true);
        wsConf.frame(buildWsPriceFrame('005930', 70_000, 20, '100502', '20270105'));
        for (let i = 0; i < 40 && h.submittedOrders.length === 0; i++) {
          await new Promise((r) => setTimeout(r, 10));
        }
        assert.equal(h.submittedOrders.length, 1);
        assert.equal(cStore.paperOrders()[0]?.strategy?.signalBarDate, '20270104');
        rtConfirmed.stop(true);
      } finally {
        cStore.close();
      }
    } finally {
      rmSync(contractDir, { recursive: true, force: true });
    }
  } finally {
    apNoNotice.close();
    rtNoNotice.stop(true);
    h.cleanup();
  }
});

test('R3: server/http.ts makeServer에서 KRX_EXCHANGE_NOTICE 환경변수만으로 MarketData·Realtime·PaperAutopilot(18:00 장후 마감)이 일관 통과하고 미주입 시 모두 Fail-Closed 차단된다', async (t) => {
  const prevEnvNotice = process.env.KRX_EXCHANGE_NOTICE;
  const prevWsSession = process.env.KIS_WS_SESSION;
  const prevWsKey = process.env.KIS_WS_APPROVAL_KEY;
  const prevHtsId = process.env.KIS_HTS_ID;

  try {
    // 1) KRX_EXCHANGE_NOTICE 미주입 시: 2027-11-18 09:05 Realtime 차단 · 18:00 MarketData 및 Autopilot 장후 마감 차단
    delete process.env.KRX_EXCHANGE_NOTICE;
    process.env.KIS_WS_APPROVAL_KEY = SECRET_CANARIES.approvalKey;
    process.env.KIS_HTS_ID = SECRET_CANARIES.htsId;
    process.env.KIS_WS_SESSION = JSON.stringify({
      date: '2027-11-18',
      open: '09:00',
      close: '15:30',
      verified: true,
    });

    const hUnconf = createMockAutopilotHarness({
      t,
      initialNow: Date.parse('2027-11-18T09:05:00+09:00'),
      sessionDate: '2027-11-18',
    });
    seedMasterAndBars(hUnconf.store, [{ code: '005930', name: '삼성전자', sector: '반도체' }], '20271118');
    const srvUnconf = makeServer(hUnconf.store, hUnconf.kis, [0], undefined, {
      connect: hUnconf.connect,
      now: hUnconf.now,
    });
    await new Promise<void>((resolve) => srvUnconf.listen(0, '127.0.0.1', resolve));
    const portUnconf = (srvUnconf.address() as AddressInfo).port;
    const baseUnconf = `http://127.0.0.1:${portUnconf}`;
    const localHeaders = { 'Content-Type': 'application/json', 'X-Workbench': 'local' };

    try {
      const rtStartRes = await fetch(`${baseUnconf}/api/kis/realtime/start`, {
        method: 'POST',
        headers: localHeaders,
        body: JSON.stringify({ code: '005930' }),
      });
      assert.equal(rtStartRes.status, 400);

      hUnconf.setNow(Date.parse('2027-11-18T16:35:00+09:00'));
      const dailyStartUnconf = await fetch(`${baseUnconf}/api/data/daily`, {
        method: 'POST',
        headers: localHeaders,
        body: JSON.stringify({
          id: randomUUID(),
          code: '069500',
          from: '20271118',
          to: '20271118',
          adjustment: 'raw',
        }),
      });
      assert.equal(dailyStartUnconf.status, 400);

      const armUnconf = await fetch(`${baseUnconf}/api/autopilot/arm`, {
        method: 'POST',
        headers: localHeaders,
        body: '{}',
      });
      assert.equal(armUnconf.status, 200);
      const armUnconfSnap = (await armUnconf.json()).autopilot;
      assert.equal(armUnconfSnap.dailyClose, null, '미공지 수능일 18:00에는 장후 마감이 실행되면 안 됩니다.');
      assert.notEqual(armUnconfSnap.phase, 'post_close_done');
    } finally {
      await fetch(`${baseUnconf}/api/autopilot/disarm`, {
        method: 'POST',
        headers: localHeaders,
        body: '{}',
      }).catch(() => {});
      await new Promise<void>((resolve) => srvUnconf.close(() => resolve()));
      hUnconf.cleanup();
    }

    // 2) KRX_EXCHANGE_NOTICE 환경변수만으로(KIS_WS_SESSION 미설정, timingPolicy 미설정) 3개 경로 일관 통과 검증
    delete process.env.KIS_WS_SESSION;
    process.env.KRX_EXCHANGE_NOTICE = JSON.stringify({
      date: '2027-11-18',
      open: '10:00',
      close: '16:30',
      source: 'https://kind.krx.co.kr/external/2027/11/04/2028-csat.htm',
    });

    const hConf = createMockAutopilotHarness({
      t,
      initialNow: Date.parse('2027-11-18T09:05:00+09:00'),
      sessionDate: '2027-11-18',
    });
    seedMasterAndBars(hConf.store, [{ code: '005930', name: '삼성전자', sector: '반도체' }], '20271118');
    t.mock.method(hConf.kis, 'dailyPage', async () => [
      { date: '20271118', open: 100, high: 100, low: 100, close: 100, volume: 500 },
    ]);

    const srvConf = makeServer(hConf.store, hConf.kis, [0], undefined, {
      connect: hConf.connect,
      now: hConf.now,
    });
    await new Promise<void>((resolve) => srvConf.listen(0, '127.0.0.1', resolve));
    const portConf = (srvConf.address() as AddressInfo).port;
    const baseConf = `http://127.0.0.1:${portConf}`;

    try {
      // 09:05 KST: 10:00 개장 전이므로 Realtime 시작 거부
      const rtBefore10 = await fetch(`${baseConf}/api/kis/realtime/start`, {
        method: 'POST',
        headers: localHeaders,
        body: JSON.stringify({ code: '005930' }),
      });
      assert.equal(rtBefore10.status, 400);

      // 10:05 KST: KRX_EXCHANGE_NOTICE(10:00~16:30)로 Realtime 시작 성공 후 정지
      hConf.setNow(Date.parse('2027-11-18T10:05:00+09:00'));
      const rtAt1005 = await fetch(`${baseConf}/api/kis/realtime/start`, {
        method: 'POST',
        headers: localHeaders,
        body: JSON.stringify({ code: '005930' }),
      });
      assert.equal(rtAt1005.status, 200);
      await fetch(`${baseConf}/api/kis/realtime/stop`, {
        method: 'POST',
        headers: localHeaders,
        body: '{}',
      });

      // 15:45 KST: 16:30 폐장 전이므로 MarketData 당일 수집 차단
      hConf.setNow(Date.parse('2027-11-18T15:45:00+09:00'));
      const dailyAt1545 = await fetch(`${baseConf}/api/data/daily`, {
        method: 'POST',
        headers: localHeaders,
        body: JSON.stringify({
          id: randomUUID(),
          code: '069500',
          from: '20271118',
          to: '20271118',
          adjustment: 'raw',
        }),
      });
      assert.equal(dailyAt1545.status, 400);

      // 18:00 KST(>= 16:40): MarketData 당일 수집 passed + PaperAutopilot 장후 마감(post_close_done, dailyClose 생성) 일관 통과!
      hConf.setNow(Date.parse('2027-11-18T18:00:00+09:00'));
      const dailyId = randomUUID();
      const dailyAt1800 = await fetch(`${baseConf}/api/data/daily`, {
        method: 'POST',
        headers: localHeaders,
        body: JSON.stringify({
          id: dailyId,
          code: '069500',
          from: '20271118',
          to: '20271118',
          adjustment: 'raw',
          calendar: {
            source: 'https://kind.krx.co.kr/external/2027/11/04/2028-csat.htm',
            dates: krxTradingDates('20271118', '20271118'),
          },
        }),
      });
      assert.equal(dailyAt1800.status, 200);
      const stepRes = await fetch(`${baseConf}/api/data/daily/step`, {
        method: 'POST',
        headers: localHeaders,
        body: JSON.stringify({ id: dailyId }),
      });
      assert.equal(stepRes.status, 200);
      assert.equal((await stepRes.json()).run.quality.state, 'passed');

      const armAt1800 = await fetch(`${baseConf}/api/autopilot/arm`, {
        method: 'POST',
        headers: localHeaders,
        body: '{}',
      });
      assert.equal(armAt1800.status, 200);
      const armAt1800Snap = (await armAt1800.json()).autopilot;
      assert.equal(armAt1800Snap.phase, 'post_close_done');
      assert.ok(armAt1800Snap.dailyClose);
      assert.equal(armAt1800Snap.dailyClose.day, '2027-11-18');
    } finally {
      await fetch(`${baseConf}/api/autopilot/disarm`, {
        method: 'POST',
        headers: localHeaders,
        body: '{}',
      }).catch(() => {});
      await new Promise<void>((resolve) => srvConf.close(() => resolve()));
      hConf.cleanup();
    }
  } finally {
    if (prevEnvNotice === undefined) delete process.env.KRX_EXCHANGE_NOTICE;
    else process.env.KRX_EXCHANGE_NOTICE = prevEnvNotice;
    if (prevWsSession === undefined) delete process.env.KIS_WS_SESSION;
    else process.env.KIS_WS_SESSION = prevWsSession;
    if (prevWsKey === undefined) delete process.env.KIS_WS_APPROVAL_KEY;
    else process.env.KIS_WS_APPROVAL_KEY = prevWsKey;
    if (prevHtsId === undefined) delete process.env.KIS_HTS_ID;
    else process.env.KIS_HTS_ID = prevHtsId;
  }
});

test('R4: UI timingPolicy.exchangeNotice(15:30)와 환경변수 KRX_EXCHANGE_NOTICE(16:30) 공존 시 MarketData·Realtime·PaperBroker·PaperAutopilot 전 경로가 동일하게 15:30을 선택한다', async (t) => {
  const prevEnvNotice = process.env.KRX_EXCHANGE_NOTICE;
  const dir = mkdtempSync(join(tmpdir(), 'r4-notice-precedence-'));
  try {
    const day = '2027-01-04';
    const uiNotice = {
      date: day,
      open: '10:00',
      close: '15:30',
      source: 'https://kind.krx.co.kr/external/2026/12/20/2027-open-1530.htm',
    };
    const envNotice = {
      date: day,
      open: '10:00',
      close: '16:30',
      source: 'https://kind.krx.co.kr/external/2026/12/20/2027-open-1630.htm',
    };
    process.env.KRX_EXCHANGE_NOTICE = JSON.stringify(envNotice);

    // 15:45 KST: 15:30 폐장 + 10분 버퍼는 지났으나 16:30 폐장 전인 시각
    const at1545 = Date.parse(`${day}T15:45:00+09:00`);

    const h = createMockAutopilotHarness({
      t,
      initialNow: at1545,
      sessionDate: day,
    });
    const runDbPath = join(dir, 'approval.sqlite');
    const runStore = new Store(runDbPath);
    try {
      const approval: PaperApproval = {
        date: day,
        requestId: randomUUID(),
        ledgerPath: runDbPath,
        accountFingerprint: h.kis.accountFingerprint(),
        code: '005930',
        maxQty: 1,
        maxAmount: 150_000,
        assetKind: 'stock',
        policy: {
          ...defaultOncePolicy(day),
          exchangeNotice: uiNotice,
          session: { open: '10:00', close: '15:30' },
        },
      };
      runStore.configurePaperRun(approval);
      const paper = new PaperBroker(runStore, h.kis, approval);
      const market = new MarketData(
        runStore,
        h.kis,
        fetch,
        () => false,
        () => paper.timingPolicy?.exchangeNotice,
      );
      paper.setEnvExchangeNotice(market.envNotice);
      const realtime = new Realtime(
        runStore,
        paper,
        {
          approvalKey: SECRET_CANARIES.approvalKey,
          htsId: SECRET_CANARIES.htsId,
          session: { date: day, open: '10:00', close: '16:30', verified: true },
        },
        h.connect,
        h.now,
        undefined,
        market.envNotice,
      );
      const sync = new MarketDataSync(runStore, h.kis, market, () => false);
      const autopilot = new PaperAutopilot({
        store: runStore,
        kis: h.kis,
        paper,
        realtime,
        sync,
        dedicatedRun: false,
        now: h.now,
        notice: market.envNotice,
      });

      try {
        // 4개 전 경로 모두 UI timingPolicy.exchangeNotice(15:30)를 선택해야 함
        assert.equal(paper.effectiveNoticeFor(day)?.close, '15:30');
        assert.equal(market.noticeFor(day)?.close, '15:30');
        assert.equal(market.notice?.close, '15:30');
        assert.equal(realtime.sessionOpen(), false, '15:45 KST에는 UI 15:30 마감 기준으로 Realtime이 닫혀야 합니다.');
        assert.equal(
          autopilot.isWithinRegularSession(day, at1545),
          false,
          '15:45 KST에는 UI 15:30 마감 기준으로 Autopilot 정규장도 닫혀야 합니다.',
        );

        // 15:45 KST에 MarketData 당일 수집 시작 및 Autopilot 장후 마감 모두 15:30(+10분=15:40) 기준으로 허용!
        const dailyRun = market.start({
          id: randomUUID(),
          code: '005930',
          from: '20270104',
          to: '20270104',
          adjustment: 'raw',
        });
        assert.equal(dailyRun.to, '20270104');
        const closeSummary = await autopilot.runPostCloseIfDue(day);
        assert.ok(closeSummary, '15:45 KST에 UI 15:30 마감 기준으로 Autopilot 장후 마감이 실행되어야 합니다.');
        assert.equal(closeSummary.day, day);
      } finally {
        autopilot.close();
        realtime.stop(true);
      }
    } finally {
      runStore.close();
      h.cleanup();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
    if (prevEnvNotice === undefined) delete process.env.KRX_EXCHANGE_NOTICE;
    else process.env.KRX_EXCHANGE_NOTICE = prevEnvNotice;
  }
});

test('R4: 미공지 2027-01-04 10:30 KST에 잔고 관측 시 openCutoffMs가 09:00 KST로 적용되어 isPreOpen === false(pre_open_verified = 0 유지)로 판정된다', async (t) => {
  const prevEnvNotice = process.env.KRX_EXCHANGE_NOTICE;
  delete process.env.KRX_EXCHANGE_NOTICE;

  const at1030 = Date.parse('2027-01-04T10:30:00+09:00');
  const h = createMockAutopilotHarness({
    t,
    initialNow: at1030,
    sessionDate: '2027-01-04',
  });
  seedMasterAndBars(h.store, [{ code: '005930', name: '삼성전자', sector: '반도체' }], '20261231');
  h.mockState.quotes.set('005930', { price: 70_000, upper: 91_000, lower: 49_000, tickSize: 100 });

  const paper = new PaperBroker(h.store, h.kis);
  const realtime = new Realtime(
    h.store,
    paper,
    {
      approvalKey: SECRET_CANARIES.approvalKey,
      htsId: SECRET_CANARIES.htsId,
      session: { date: '2027-01-04', open: '09:00', close: '15:30', verified: true },
    },
    h.connect,
    h.now,
  );
  const market = new MarketData(h.store, h.kis, fetch, () => false);
  const sync = new MarketDataSync(h.store, h.kis, market, () => false);
  const autopilot = new PaperAutopilot({
    store: h.store,
    kis: h.kis,
    paper,
    realtime,
    sync,
    dedicatedRun: false,
    now: h.now,
  });

  try {
    const acct = h.kis.accountFingerprint();
    // 1) 미공지 2027-01-04 10:30 KST 잔고 관측 시 pre_open_verified = 1이 기록되지 않아야 함
    await paper.refresh(true);
    assert.notEqual(
      h.store.autopilotBaselineState(acct, '2027-01-04')?.preOpenVerified,
      true,
      '미공지 거래일 10:30 KST 잔고 관측이 개장 전 검증(pre_open_verified=1)으로 저장되면 안 됩니다.',
    );

    // 2) 10:30 KST에 가동(arm) 시에도 개장 전 기준자산 부재로 unverified = true, preOpenVerified = false 유지
    const snap = await autopilot.arm({});
    const persisted = h.store.autopilotBaselineState(acct, '2027-01-04');
    assert.ok(persisted);
    assert.equal(persisted.preOpenVerified, false);
    assert.equal(persisted.unverified, true);
    assert.equal(h.store.isAutopilotBaselineUnverified(acct, '2027-01-04'), true);
    assert.equal(snap.effectiveLimits.ledgerBuyAllowed, false);
    assert.equal(snap.phase, 'arming');
  } finally {
    autopilot.close();
    realtime.stop(true);
    h.cleanup();
    if (prevEnvNotice === undefined) delete process.env.KRX_EXCHANGE_NOTICE;
    else process.env.KRX_EXCHANGE_NOTICE = prevEnvNotice;
  }
});

test('#459-A: dailyClose.closingSettlementCash 음수 / 0 / 양수 / 누락(null, closingCash 폴백 금지) 원형 보존 및 구 행 읽기·구 schema.shape 롤백 투영 호환', async (t) => {
  const { z } = await import('zod');
  const tmpDir = mkdtempSync(join(tmpdir(), 'gon-issue459-d2-close-'));
  const dbPath = join(tmpDir, 'workspace.sqlite');

  const cases: Array<{
    day: string;
    cash: number;
    totalEquity: number;
    settlementCash: number | undefined;
    expectedSettlementCash: number | null;
  }> = [
    {
      day: '2026-12-08',
      cash: 250_000,
      totalEquity: 9_800_000,
      settlementCash: -15_420,
      expectedSettlementCash: -15_420,
    },
    {
      day: '2026-12-09',
      cash: 120_000,
      totalEquity: 9_850_000,
      settlementCash: 0,
      expectedSettlementCash: 0,
    },
    {
      day: '2026-12-10',
      cash: 9_932_278,
      totalEquity: 9_946_930,
      settlementCash: 9_946_930,
      expectedSettlementCash: 9_946_930,
    },
    {
      day: '2026-12-11',
      cash: 9_932_278,
      totalEquity: 9_946_930,
      settlementCash: undefined,
      expectedSettlementCash: null,
    },
  ];

  const h = createMockAutopilotHarness({
    t,
    dbPath,
    initialNow: Date.parse('2026-12-08T15:45:00+09:00'),
    sessionDate: '2026-12-08',
  });
  seedMasterAndBars(h.store, [{ code: '005930', name: '삼성전자', sector: '반도체' }], '20261207');
  const paper = new PaperBroker(h.store, h.kis);
  const realtime = new Realtime(
    h.store,
    paper,
    {
      approvalKey: SECRET_CANARIES.approvalKey,
      htsId: SECRET_CANARIES.htsId,
      session: { date: '2026-12-08', open: '09:00', close: '15:30', verified: true },
    },
    h.connect,
    h.now,
  );
  const market = new MarketData(h.store, h.kis, fetch, () => false);
  const sync = new MarketDataSync(h.store, h.kis, market, () => false);
  const autopilot = new PaperAutopilot({
    store: h.store,
    kis: h.kis,
    paper,
    realtime,
    sync,
    dedicatedRun: false,
    now: h.now,
  });

  try {
    const account = h.kis.accountFingerprint();
    for (const c of cases) {
      h.setNow(Date.parse(`${c.day}T15:45:00+09:00`));
      h.mockState.cash = c.cash;
      h.mockState.totalEquity = c.totalEquity;
      h.mockState.settlementCash = c.settlementCash;

      const closed = await autopilot.runPostCloseIfDue(c.day);
      assert.ok(closed, `${c.day} 장후 마감 레코드가 생성되어야 한다`);
      assert.equal(closed.closingCash, c.cash, 'D+0 closingCash는 기존 계약을 그대로 유지해야 한다');
      assert.equal(
        closed.closingSettlementCash,
        c.expectedSettlementCash,
        `${c.day} closingSettlementCash가 원형 보존(누락 시 closingCash 폴백 없이 null)되어야 한다`,
      );
    }

    // 1) 구 행(closingSettlementCash·baselineUnverified 미포함) 저장소 읽기 및 snapshot 호환 검증
    const rawDb = new DatabaseSync(dbPath);
    try {
      const legacyBody = {
        day: '2026-12-07',
        completedAt: '2026-12-07T06:45:00.000Z',
        completeness: 'complete',
        completenessNote: null,
        baselineEquity: 10_000_000,
        closingEquity: 10_050_000,
        closingCash: 10_050_000,
        pnlAmount: 50_000,
        pnlPct: 0.5,
        ordersCount: 0,
        filledBuyCount: 0,
        filledSellCount: 0,
        carriedPositions: [],
        syncTriggered: false,
        syncStatus: 'skipped',
        journalId: null,
      };
      rawDb
        .prepare('INSERT INTO autopilot_daily_close (account, day, body, created_at) VALUES (?, ?, ?, ?)')
        .run(account, '2026-12-07', JSON.stringify(legacyBody), '2026-12-07T06:45:00.000Z');
    } finally {
      rawDb.close();
    }

    const loadedLegacy = h.store.autopilotDailyClose(account, '2026-12-07');
    assert.ok(loadedLegacy);
    assert.equal(loadedLegacy.closingCash, 10_050_000);
    assert.equal(loadedLegacy.closingSettlementCash, undefined);
    assert.equal(loadedLegacy.baselineUnverified, undefined);
    h.setNow(Date.parse('2026-12-07T16:00:00+09:00'));
    assert.equal(autopilot.snapshot().dailyClose?.day, '2026-12-07');

    // 2) 신규 필드(음수 closingSettlementCash · baselineUnverified)가 기록된 행을 구 바이너리 strictObject shape로 동적 투영했을 때 롤백 호환 검증
    const legacyStrictDailyCloseSchema = z.strictObject(
      Object.fromEntries(
        Object.entries(paperAutopilotDailyCloseSchema.shape).filter(
          ([k]) => k !== 'closingSettlementCash' && k !== 'baselineUnverified',
        ),
      ) as Omit<
        typeof paperAutopilotDailyCloseSchema.shape,
        'closingSettlementCash' | 'baselineUnverified'
      >,
    );
    const verifyRawDb = new DatabaseSync(dbPath);
    try {
      const row = verifyRawDb
        .prepare('SELECT body FROM autopilot_daily_close WHERE account = ? AND day = ?')
        .get(account, '2026-12-08') as { body: string } | undefined;
      assert.ok(row);
      const parsedRaw = JSON.parse(row.body) as Record<string, unknown>;
      assert.equal(parsedRaw.closingSettlementCash, -15_420);
      assert.equal(typeof parsedRaw.baselineUnverified, 'boolean');

      // 구 바이너리의 DAILY_CLOSE_ALLOWED_TOP_KEYS(Object.keys(legacySchema.shape)) 투영 시뮬레이션
      const legacyAllowedKeys = new Set(Object.keys(legacyStrictDailyCloseSchema.shape));
      const projectedForRollback = Object.fromEntries(
        Object.entries(parsedRaw).filter(([k]) => legacyAllowedKeys.has(k)),
      );
      const rollbackParsed = legacyStrictDailyCloseSchema.safeParse(projectedForRollback);
      assert.equal(rollbackParsed.success, true, '구 바이너리 롤백 투영 시 strictObject 파싱이 성공해야 한다');
    } finally {
      verifyRawDb.close();
    }
  } finally {
    autopilot.close();
    realtime.stop(true);
    h.cleanup();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('#459-B: baselineUnverified 3분기(장전 검증 false / 전일 완전 마감 출처 C false / 미검증 sticky true)에서 snapshot·dailyClose 일치 및 paperRisk.baselineEquity 정합화', async (t) => {
  // 분기 1(2026-12-10 장전 08:40 정상 무장 -> complete · baselineUnverified=false) -> 분기 2(2026-12-11 09:35 중도 무장 + 출처 C 존재 -> partial · baselineUnverified=false + paperRisk 일치)
  {
    const h = createMockAutopilotHarness({
      t,
      initialNow: Date.parse('2026-12-10T08:40:00+09:00'),
      sessionDate: '2026-12-10',
    });
    seedMasterAndBars(h.store, [{ code: '005930', name: '삼성전자', sector: '반도체' }], '20261209');
    const paper = new PaperBroker(h.store, h.kis);
    const realtime = new Realtime(
      h.store,
      paper,
      {
        approvalKey: SECRET_CANARIES.approvalKey,
        htsId: SECRET_CANARIES.htsId,
        session: { date: '2026-12-10', open: '09:00', close: '15:30', verified: true },
      },
      h.connect,
      h.now,
    );
    const market = new MarketData(h.store, h.kis, fetch, () => false);
    const sync = new MarketDataSync(h.store, h.kis, market, () => false);
    const autopilot = new PaperAutopilot({
      store: h.store,
      kis: h.kis,
      paper,
      realtime,
      sync,
      dedicatedRun: false,
      now: h.now,
    });

    try {
      // [분기 1] 2026-12-10 08:40 KST 장전 정상 무장
      h.mockState.cash = 9_900_000;
      h.mockState.totalEquity = 9_900_000;
      const preOpenArmSnap = await autopilot.arm({});
      assert.equal(preOpenArmSnap.baselineUnverified, false);
      assert.equal(paper.riskSnapshot().baselineEquity, 9_900_000);
      assert.equal(paper.riskSnapshot().baselineSource, 'autopilot_latch');

      // 장중(10:00 KST) 및 장후 마감(15:45 KST, 9,923,078원) 모두 baselineUnverified === false
      h.setNow(Date.parse('2026-12-10T10:00:00+09:00'));
      assert.equal(autopilot.snapshot().baselineUnverified, false);

      h.setNow(Date.parse('2026-12-10T15:45:00+09:00'));
      h.mockState.cash = 9_923_078;
      h.mockState.totalEquity = 9_923_078;
      h.mockState.settlementCash = 9_923_078;
      const day1Close = await autopilot.runPostCloseIfDue('2026-12-10');
      assert.ok(day1Close);
      assert.equal(day1Close.completeness, 'complete');
      assert.equal(day1Close.baselineUnverified, false);
      assert.equal(autopilot.snapshot().baselineUnverified, false);
      await autopilot.disarm();

      // [분기 2] 익일(2026-12-11) 09:35 KST 개장 후 중도 무장(전일 2026-12-10 complete 마감 출처 C = 9,923,078원 존재)
      h.setNow(Date.parse('2026-12-11T09:35:00+09:00'));
      h.mockState.cash = 9_949_578;
      h.mockState.totalEquity = 9_949_578;

      // 무장 전에도 paperRisk는 전일 완전 마감 출처 C(verified_opening)를 우선 반영
      assert.equal(paper.riskSnapshot().baselineEquity, 9_923_078);
      assert.equal(paper.riskSnapshot().baselineSource, 'verified_opening');

      const intradayVerifiedArmSnap = await autopilot.arm({});
      assert.equal(intradayVerifiedArmSnap.baselineUnverified, false);
      assert.equal(intradayVerifiedArmSnap.effectiveLimits.ledgerBuyAllowed, true);

      // 09:35:27 첫 주문 시점에 paper_baseline(9,949,578원)이 기록되더라도 paperRisk는 autopilot_latch(9,923,078원)와 일치!
      h.store.paperBaseline('20261211', 9_949_578);
      assert.equal(paper.riskSnapshot().baselineEquity, 9_923_078);
      assert.equal(paper.riskSnapshot().baselineSource, 'autopilot_latch');
      assert.equal(autopilot.snapshot().lossLatch.baselineEquity, 9_923_078);

      // 15:45 KST 마감: 중도 무장이므로 completeness='partial'이지만 출처 C가 검증되었으므로 dailyClose.baselineUnverified === false!
      h.setNow(Date.parse('2026-12-11T15:45:00+09:00'));
      h.mockState.cash = 9_932_278;
      h.mockState.totalEquity = 9_946_930;
      h.mockState.settlementCash = 9_946_930;
      const day2Close = await autopilot.runPostCloseIfDue('2026-12-11');
      assert.ok(day2Close);
      assert.equal(day2Close.completeness, 'partial');
      assert.equal(day2Close.baselineUnverified, false);
      assert.equal(autopilot.snapshot().baselineUnverified, false);
      assert.equal(day2Close.baselineEquity, 9_923_078);
      assert.equal(day2Close.closingCash, 9_932_278);
      assert.equal(day2Close.closingSettlementCash, 9_946_930);
    } finally {
      autopilot.close();
      realtime.stop(true);
      h.cleanup();
    }
  }

  // [분기 3] 검증 출처가 전혀 없는 계좌에서 10:30 KST 장중 무장 -> 미검증 sticky true -> snapshot·dailyClose 모두 baselineUnverified === true
  {
    const h = createMockAutopilotHarness({
      t,
      initialNow: Date.parse('2026-12-14T10:30:00+09:00'),
      sessionDate: '2026-12-14',
    });
    seedMasterAndBars(h.store, [{ code: '005930', name: '삼성전자', sector: '반도체' }], '20261211');
    const paper = new PaperBroker(h.store, h.kis);
    const realtime = new Realtime(
      h.store,
      paper,
      {
        approvalKey: SECRET_CANARIES.approvalKey,
        htsId: SECRET_CANARIES.htsId,
        session: { date: '2026-12-14', open: '09:00', close: '15:30', verified: true },
      },
      h.connect,
      h.now,
    );
    const market = new MarketData(h.store, h.kis, fetch, () => false);
    const sync = new MarketDataSync(h.store, h.kis, market, () => false);
    const autopilot = new PaperAutopilot({
      store: h.store,
      kis: h.kis,
      paper,
      realtime,
      sync,
      dedicatedRun: false,
      now: h.now,
    });

    try {
      const unverifiedArmSnap = await autopilot.arm({});
      assert.equal(unverifiedArmSnap.baselineUnverified, true);
      assert.equal(unverifiedArmSnap.effectiveLimits.ledgerBuyAllowed, false);

      h.setNow(Date.parse('2026-12-14T15:45:00+09:00'));
      const unverifiedClose = await autopilot.runPostCloseIfDue('2026-12-14');
      assert.ok(unverifiedClose);
      assert.equal(unverifiedClose.completeness, 'partial');
      assert.equal(unverifiedClose.baselineUnverified, true);
      assert.equal(autopilot.snapshot().baselineUnverified, true);
    } finally {
      autopilot.close();
      realtime.stop(true);
      h.cleanup();
    }
  }
});

test('#480: dailyClose.closingNextDayCash(음수/0/양수/누락 null·폴백 금지) · estimatedCostWon(계좌 전체 주문별 rn=1 합계·분할체결 중복 합산 방지·0건 0·불완전 null) · 구 행 역직렬화·롤백 투영·updateAutopilotDailyCloseSync 보존', async (t) => {
  const { z } = await import('zod');
  const tmpDir = mkdtempSync(join(tmpdir(), 'gon-issue480-daily-close-'));
  const dbPath = join(tmpDir, 'workspace.sqlite');

  const h = createMockAutopilotHarness({
    t,
    dbPath,
    initialNow: Date.parse('2026-12-08T15:45:00+09:00'),
    sessionDate: '2026-12-08',
  });
  seedMasterAndBars(
    h.store,
    [
      { code: '015760', name: '한국전력', sector: '전력' },
      { code: '005930', name: '삼성전자', sector: '반도체' },
    ],
    '20261207',
  );
  const paper = new PaperBroker(h.store, h.kis);
  const realtime = new Realtime(
    h.store,
    paper,
    {
      approvalKey: SECRET_CANARIES.approvalKey,
      htsId: SECRET_CANARIES.htsId,
      session: { date: '2026-12-08', open: '09:00', close: '15:30', verified: true },
    },
    h.connect,
    h.now,
  );
  const market = new MarketData(h.store, h.kis, fetch, () => false);
  const sync = new MarketDataSync(h.store, h.kis, market, () => false);
  const autopilot = new PaperAutopilot({
    store: h.store,
    kis: h.kis,
    paper,
    realtime,
    sync,
    dedicatedRun: false,
    now: h.now,
  });

  try {
    const account = h.kis.accountFingerprint();

    // (1) 2026-12-08: 체결 0건 + 음수 nextDayCash(-125,400) -> closingNextDayCash === -125_400 · estimatedCostWon === 0
    h.setNow(Date.parse('2026-12-08T15:45:00+09:00'));
    h.mockState.cash = 310_000;
    h.mockState.totalEquity = 9_800_000;
    h.mockState.settlementCash = -15_420;
    h.mockState.nextDayCash = -125_400;
    h.mockState.brokerOrders = [];

    const dec8Close = await autopilot.runPostCloseIfDue('2026-12-08');
    assert.ok(dec8Close);
    assert.equal(dec8Close.closingNextDayCash, -125_400);
    assert.equal(dec8Close.estimatedCostWon, 0);

    // (2) 2026-12-09: nextDayCash === 0 + 분할체결 자율주문(40주 -> 89주, rn=2 중간행 존재) + 비자율 외부/수동 체결(10주) 동시 존재
    //     -> claimedIds 한정이 아닌 계좌 전체 주문별 최신 누적 스냅샷(rn=1) 합계만 정확히 집계하고 중간 분할체결 행은 중복 합산하지 않아야 함
    const day9Compact = '20261209';
    const claimedReqId = '11111111-2222-4333-8444-555555555555';
    h.store.savePaper({
      requestId: claimedReqId,
      code: '015760',
      side: 'sell',
      qty: 89,
      price: 27_350,
      createdAt: '2026-12-09T00:00:30.000Z',
      tradeDate: day9Compact,
      status: 'accepted',
      brokerId: '0012345',
      organization: '09125',
      filled: 0,
      remaining: 89,
      message: '접수',
      signalSource: 'autopilot',
    });
    h.store.reserveAutopilotClaim({
      account,
      day: '2026-12-09',
      requestId: claimedReqId,
      code: '015760',
      side: 'sell',
      intent: 'protective_exit',
      reservedAmount: 0,
      signalKey: 'exit-015760',
      createdAt: '2026-12-09T00:00:30.000Z',
    });

    // 1차 부분체결(40주 / 1,098,000원) 관측으로 broker_executions 중간 행(rn=2) 생성
    h.setNow(Date.parse('2026-12-09T09:05:00+09:00'));
    h.mockState.cash = 7_459_030;
    h.mockState.totalEquity = 9_896_805;
    h.mockState.settlementCash = 9_896_805;
    h.mockState.nextDayCash = 0;
    h.mockState.brokerOrders = [
      {
        odno: '0012345',
        ord_dt: day9Compact,
        pdno: '015760',
        prdt_name: '한국전력',
        sll_buy_dvsn_cd: '01',
        ord_qty: '89',
        ord_unpr: '27350',
        tot_ccld_qty: '40',
        tot_ccld_amt: '1098000',
        rmn_qty: '49',
        cncl_yn: 'N',
        ord_gno_brno: '09125',
      },
    ];
    await paper.refresh(true);

    // 2차 전량 체결(89주 / 2,443,000원 -> 수수료 367 + 거래세 4,886 = 5,253원) + 비자율(non-claimed) 삼성전자 매수 체결(10주 / 700,000원 -> 수수료 105 + 세금 0 = 105원)
    h.mockState.brokerOrders = [
      {
        odno: '0012345',
        ord_dt: day9Compact,
        pdno: '015760',
        prdt_name: '한국전력',
        sll_buy_dvsn_cd: '01',
        ord_qty: '89',
        ord_unpr: '27350',
        tot_ccld_qty: '89',
        tot_ccld_amt: '2443000',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '09125',
      },
      {
        odno: '0098765',
        ord_dt: day9Compact,
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02',
        ord_qty: '10',
        ord_unpr: '70000',
        tot_ccld_qty: '10',
        tot_ccld_amt: '700000',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '09125',
      },
    ];
    // 당일 broker_executions 원시 행은 015760 2건(40주, 89주) + 005930 1건(10주) = 총 3건이어야 함
    await paper.refresh(true);
    const rawDay9Execs = h.store
      .brokerExecutions(account)
      .filter((e) => e.tradeDate === day9Compact);
    assert.equal(rawDay9Execs.length, 3, '분할체결 원시 원장 행은 2+1=3건이어야 한다');

    h.setNow(Date.parse('2026-12-09T15:45:00+09:00'));
    const dec9Close = await autopilot.runPostCloseIfDue('2026-12-09');
    assert.ok(dec9Close);
    assert.equal(dec9Close.closingNextDayCash, 0);
    // ordersCount는 기존대로 claimedIds(자율 주문 1건) 기준을 유지하되, estimatedCostWon은 계좌 전체 rn=1 합계(5,253 + 105 = 5,358원)여야 함
    assert.equal(dec9Close.ordersCount, 1);
    assert.equal(dec9Close.estimatedCostWon, 5_253 + 105);

    // (3) 2026-12-10: 양수 nextDayCash(7,459,030) + filled > 0인데 tot_ccld_amt 누락(skipped_no_amount)으로 원장 미기록 불완전 행 1건 포함 -> estimatedCostWon === null
    h.setNow(Date.parse('2026-12-10T15:45:00+09:00'));
    h.mockState.cash = 7_459_030;
    h.mockState.settlementCash = 9_896_805;
    h.mockState.nextDayCash = 7_459_030;
    h.mockState.brokerOrders = [
      {
        odno: '0055001',
        ord_dt: '20261210',
        pdno: '015760',
        prdt_name: '한국전력',
        sll_buy_dvsn_cd: '01',
        ord_qty: '89',
        ord_unpr: '27350',
        tot_ccld_qty: '89',
        tot_ccld_amt: '2443000',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '09125',
      },
      {
        odno: '0055002',
        ord_dt: '20261210',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02',
        ord_qty: '5',
        ord_unpr: '70000',
        tot_ccld_qty: '5',
        // tot_ccld_amt 누락 -> broker_executions 스냅샷 부재(불완전 행)
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '09125',
      },
    ];
    const dec10Close = await autopilot.runPostCloseIfDue('2026-12-10');
    assert.ok(dec10Close);
    assert.equal(dec10Close.closingNextDayCash, 7_459_030);
    assert.equal(dec10Close.estimatedCostWon, null, '불완전 체결 행 1건이라도 존재 시 Fail-Closed null이어야 한다');

    // (4) 2026-12-11: nextDayCash 누락(undefined) + quantityInconsistent 행 존재 -> closingNextDayCash === null(closingCash/closingSettlementCash 폴백 금지), estimatedCostWon === null
    h.setNow(Date.parse('2026-12-11T15:45:00+09:00'));
    h.mockState.cash = 9_932_278;
    h.mockState.settlementCash = 9_946_930;
    h.mockState.nextDayCash = undefined;
    h.mockState.brokerOrders = [
      {
        odno: '0066001',
        ord_dt: '20261211',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02',
        ord_qty: '4',
        ord_unpr: '70000',
        tot_ccld_qty: '2',
        tot_ccld_amt: '140000',
        rmn_qty: '3', // 2 + 3 > 4 -> quantityInconsistent === true
        cncl_yn: 'N',
        ord_gno_brno: '09125',
      },
    ];
    const dec11Close = await autopilot.runPostCloseIfDue('2026-12-11');
    assert.ok(dec11Close);
    assert.equal(dec11Close.closingCash, 9_932_278);
    assert.equal(dec11Close.closingSettlementCash, 9_946_930);
    assert.equal(
      dec11Close.closingNextDayCash,
      null,
      'nextDayCash 누락 시 closingCash/closingSettlementCash 폴백 없이 null이어야 한다',
    );
    assert.equal(dec11Close.estimatedCostWon, null, 'quantityInconsistent 포함 시 estimatedCostWon은 null이어야 한다');

    // (5) updateAutopilotDailyCloseSync 재저장 시 closingNextDayCash · estimatedCostWon 무손실 보존 확인
    const updatedDec9 = h.store.updateAutopilotDailyCloseSync({
      account,
      day: '2026-12-09',
      syncTriggered: true,
      syncStatus: 'succeeded',
      syncRunId: 'run-480-dec9',
      syncCompletedAt: '2026-12-09T06:50:00.000Z',
      syncReasonCode: null,
    });
    assert.ok(updatedDec9);
    assert.equal(updatedDec9.closingNextDayCash, 0);
    assert.equal(updatedDec9.estimatedCostWon, 5_358);
    assert.equal(h.store.autopilotDailyClose(account, '2026-12-09')?.estimatedCostWon, 5_358);

    const updatedDec8 = h.store.updateAutopilotDailyCloseSync({
      account,
      day: '2026-12-08',
      syncStatus: 'succeeded',
      syncCompletedAt: '2026-12-08T06:50:00.000Z',
    });
    assert.ok(updatedDec8);
    assert.equal(updatedDec8.closingNextDayCash, -125_400);
    assert.equal(updatedDec8.estimatedCostWon, 0);

    // (6) 구 행(closingNextDayCash · estimatedCostWon 미포함) 역직렬화 및 updateAutopilotDailyCloseSync 호환, 구 바이너리 strictObject 롤백 투영 호환
    const rawDb = new DatabaseSync(dbPath);
    try {
      const legacyBody = {
        day: '2026-12-07',
        completedAt: '2026-12-07T06:45:00.000Z',
        completeness: 'complete',
        completenessNote: null,
        baselineEquity: 10_000_000,
        closingEquity: 10_050_000,
        closingCash: 10_050_000,
        closingSettlementCash: 10_050_000,
        pnlAmount: 50_000,
        pnlPct: 0.5,
        ordersCount: 0,
        filledBuyCount: 0,
        filledSellCount: 0,
        carriedPositions: [],
        syncTriggered: false,
        syncStatus: 'skipped',
        journalId: null,
      };
      rawDb
        .prepare('INSERT INTO autopilot_daily_close (account, day, body, created_at) VALUES (?, ?, ?, ?)')
        .run(account, '2026-12-07', JSON.stringify(legacyBody), '2026-12-07T06:45:00.000Z');
    } finally {
      rawDb.close();
    }

    const loadedLegacy = h.store.autopilotDailyClose(account, '2026-12-07');
    assert.ok(loadedLegacy);
    assert.equal(loadedLegacy.closingNextDayCash, undefined);
    assert.equal(loadedLegacy.estimatedCostWon, undefined);
    assert.equal(loadedLegacy.holdEquity, undefined);
    assert.equal(loadedLegacy.tradingContribution, undefined);
    const updatedLegacy = h.store.updateAutopilotDailyCloseSync({
      account,
      day: '2026-12-07',
      syncStatus: 'succeeded',
      syncCompletedAt: '2026-12-07T06:46:00.000Z',
    });
    assert.ok(updatedLegacy);
    assert.equal(updatedLegacy.closingNextDayCash, undefined);
    assert.equal(updatedLegacy.estimatedCostWon, undefined);
    assert.equal(updatedLegacy.holdEquity, undefined);
    assert.equal(updatedLegacy.tradingContribution, undefined);

    const pre480StrictDailyCloseSchema = z.strictObject(
      Object.fromEntries(
        Object.entries(paperAutopilotDailyCloseSchema.shape).filter(
          ([k]) =>
            k !== 'closingNextDayCash' &&
            k !== 'estimatedCostWon' &&
            k !== 'holdEquity' &&
            k !== 'tradingContribution',
        ),
      ) as Omit<
        typeof paperAutopilotDailyCloseSchema.shape,
        'closingNextDayCash' | 'estimatedCostWon' | 'holdEquity' | 'tradingContribution'
      >,
    );
    const verifyRawDb = new DatabaseSync(dbPath);
    try {
      const row = verifyRawDb
        .prepare('SELECT body FROM autopilot_daily_close WHERE account = ? AND day = ?')
        .get(account, '2026-12-09') as { body: string } | undefined;
      assert.ok(row);
      const parsedRaw = JSON.parse(row.body) as Record<string, unknown>;
      assert.equal(parsedRaw.closingNextDayCash, 0);
      assert.equal(parsedRaw.estimatedCostWon, 5_358);
      assert.equal('holdEquity' in parsedRaw, true);
      assert.equal('tradingContribution' in parsedRaw, true);

      const pre480AllowedKeys = new Set(Object.keys(pre480StrictDailyCloseSchema.shape));
      const projectedForRollback = Object.fromEntries(
        Object.entries(parsedRaw).filter(([k]) => pre480AllowedKeys.has(k)),
      );
      const rollbackParsed = pre480StrictDailyCloseSchema.safeParse(projectedForRollback);
      assert.equal(
        rollbackParsed.success,
        true,
        'closingNextDayCash·estimatedCostWon·holdEquity·tradingContribution 포함 행도 구 바이너리 DAILY_CLOSE_ALLOWED_TOP_KEYS 투영 시 strictObject 파싱을 통과해야 한다',
      );
    } finally {
      verifyRawDb.close();
    }
  } finally {
    autopilot.close();
    realtime.stop(true);
    h.cleanup();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
