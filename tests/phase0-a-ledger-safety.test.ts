import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { paperLedgerSchema, stateSnapshotSchema } from '../shared/contracts.ts';
import { isKrxTradingDay } from '../shared/krx-calendar.ts';
import type { DailyRun, StoredBar } from '../shared/market-data.ts';
import type { PaperOrder } from '../shared/model.ts';
import type { MorningReport } from '../shared/morning.ts';
import {
  AUTOPILOT_DAILY_ATTEMPT_CAP,
  AUTOPILOT_LEDGER_BUY_CAP,
  AUTOPILOT_LEDGER_HARD_CAP,
  AUTOPILOT_PROTECTIVE_EXIT_DAILY_CAP,
} from '../shared/paper-autopilot.ts';
import {
  AccountLeaseConflictError,
  AccountLeaseManager,
  activeLeaseInstances,
  defaultGetProcessStartTime,
  resolveDefaultAccountLeaseDir,
} from '../server/account-lease.ts';
import { PaperAutopilot } from '../server/autopilot/service.ts';
import { makeServer } from '../server/http.ts';
import { KisClient, KisNotSent } from '../server/kis.ts';
import { MarketData } from '../server/market-data.ts';
import { MarketDataSync } from '../server/market-sync.ts';
import { displayOrders, orderHistory } from '../server/order-history.ts';
import {
  PaperBroker,
  AUTOPILOT_SUBMIT_CAPABILITY,
  evaluateManualResolutionEligibility,
  findUniqueManualResolutionBrokerRow,
  mergeBrokerOrderSnapshots,
} from '../server/paper.ts';
import {
  Realtime,
  assertPaperKisWsEndpoint,
  type SocketFactory,
} from '../server/realtime.ts';
import {
  clearObservedDatasetCache,
  deriveServerRawExecutionBasis,
  loadObservedDailyDataset,
} from '../server/research/datasets.ts';
import { readPaperFeedback } from '../server/research/paper-feedback-reader.ts';
import { ResearchStore } from '../server/research/research-store.ts';
import { Store } from '../server/store.ts';

const AES_KEY = '0123456789abcdef0123456789abcdef';
const AES_IV = '0123456789abcdef';

const CANARY = {
  appKey: 'PHASE0A_KIS_APP_KEY_1001',
  appSecret: 'PHASE0A_KIS_APP_SECRET_2002',
  cano: '87654321',
  product: '01',
  htsId: 'PHASE0A_HTS_USER_3003',
  approvalKey: 'PHASE0A_WS_APPROVAL_4004',
  brokerOrderNo: '8090100',
} as const;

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
): string {
  const row = Array(47).fill('0');
  row[0] = code;
  row[1] = hms;
  row[2] = String(price);
  row[13] = String(volume);
  row[33] = yyyymmdd;
  row[35] = 'N';
  return `0|H0STCNT0|001|${row.join('^')}`;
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
            tradingHalted: false,
            liquidation: false,
          })),
      ],
    },
  ]);

  for (const sym of symbols) {
    const bars = buildConfirmedBars(sym.code, beforeDayCompact, 75, sym.barsMode ?? 'uptrend_breakout');
    store.saveMorningScanSymbol(sym.code, bars.at(-1)!.date, 'cal-hash-v1', 'passed', bars);
  }
}

function seedPreOpenBaseline(store: Store, account: string, day: string, equity = 10_000_000) {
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

const mockedTimers = new WeakSet<TestContext['mock']['timers']>();
function syncClock(t: TestContext, nowMs: number) {
  if (!mockedTimers.has(t.mock.timers)) {
    t.mock.timers.enable({ apis: ['Date'], now: nowMs });
    mockedTimers.add(t.mock.timers);
  } else {
    t.mock.timers.setTime(nowMs);
  }
}

function createPhase0Harness(opts: {
  t: TestContext;
  dbPath?: string;
  leaseDir?: string;
  initialNow?: number;
  htsId?: string;
}) {
  let nowMs = opts.initialNow ?? Date.parse('2026-12-03T10:00:00+09:00');
  syncClock(opts.t, nowMs);
  const store = new Store(
    opts.dbPath ?? ':memory:',
    opts.leaseDir ? { leaseOptions: { leaseDir: opts.leaseDir } } : undefined,
  );
  const sockets: FakeWsSocket[] = [];
  const submittedOrders: Array<{ tr: string | null; body: Record<string, string> }> = [];
  const dailyOrderQueries: Array<{ start: string | null; end: string | null }> = [];

  const mockState = {
    cash: 10_000_000,
    totalEquity: 10_000_000,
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
        volume?: number;
      }
    >(),
    orderbooks: new Map<
      string,
      {
        asks: Array<{ price: number; qty: number }>;
        bids: Array<{ price: number; qty: number }>;
        asprAcptHour?: string;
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
    orderBehavior: 'accept' as 'accept' | 'reject' | 'unknown_network',
    onBeforeOrderbook: undefined as undefined | ((code: string) => void),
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
    const headers = new Headers(init?.headers);
    const tr = headers.get('tr_id');

    if (pathname === '/oauth2/tokenP') {
      return Response.json({ access_token: 'MOCK_TOKEN', expires_in: 86_400 });
    }
    if (pathname === '/oauth2/Approval') {
      mockState.approvalKeySeq += 1;
      return Response.json({ approval_key: `${CANARY.approvalKey}_${mockState.approvalKeySeq}` });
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
      const startDt = parsedUrl.searchParams.get('INQR_STRT_DT');
      const endDt = parsedUrl.searchParams.get('INQR_END_DT') ?? startDt;
      dailyOrderQueries.push({ start: startDt, end: endDt });
      const filtered =
        startDt && endDt
          ? mockState.brokerOrders.filter((r) => r.ord_dt >= startDt && r.ord_dt <= endDt)
          : mockState.brokerOrders;
      return Response.json({ rt_cd: '0', output1: filtered });
    }
    if (pathname.endsWith('/inquire-price')) {
      const code = parsedUrl.searchParams.get('FID_INPUT_ISCD') ?? '005930';
      const q = getQuoteFor(code);
      return Response.json({
        rt_cd: '0',
        output: {
          stck_prpr: String(q.price),
          prdy_ctrt: '1.00',
          stck_mxpr: String(q.upper),
          stck_llam: String(q.lower),
          aspr_unit: String(q.tickSize),
          temp_stop_yn: q.stopped ? 'Y' : 'N',
          ...('volume' in q && q.volume !== undefined ? { acml_vol: String(q.volume) } : {}),
          bstp_kor_isnm: '반도체',
          sltr_yn: q.liquidation ? 'Y' : 'N',
          stck_shrn_iscd: code,
        },
      });
    }
    if (pathname.endsWith('/inquire-asking-price-exp-ccn')) {
      const code = parsedUrl.searchParams.get('FID_INPUT_ISCD') ?? '005930';
      mockState.onBeforeOrderbook?.(code);
      const book = getBookFor(code);
      const output1: Record<string, string> = {
        aspr_acpt_hour: book.asprAcptHour ?? '100000',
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
      if (!weights) return Response.json({ rt_cd: '1', msg_cd: 'ETF_UNAVAILABLE' });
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
      if (mockState.orderBehavior === 'reject') {
        return Response.json({ rt_cd: '1', msg_cd: 'APBK0918' });
      }
      if (mockState.orderBehavior === 'unknown_network') {
        throw new Error('simulated transport drop');
      }
      const odno = `${CANARY.brokerOrderNo}${submittedOrders.length}`.slice(-8);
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
    throw new Error(`Unexpected mock endpoint: ${pathname}`);
  };

  const kis = new KisClient(
    {
      key: CANARY.appKey,
      secret: CANARY.appSecret,
      account: CANARY.cano,
      product: CANARY.product,
    },
    transport,
    0,
    undefined,
    () => nowMs,
  );

  const rtConfig = {
    approvalKey: '',
    htsId: opts.htsId ?? CANARY.htsId,
    session: {
      date: '2026-12-03',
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
    sockets,
    submittedOrders,
    dailyOrderQueries,
    mockState,
    rtConfig,
    connect,
    now: () => nowMs,
    setNow: (nextMs: number) => {
      nowMs = nextMs;
      syncClock(opts.t, nowMs);
    },
    advanceMs: (deltaMs: number) => {
      nowMs += deltaMs;
      syncClock(opts.t, nowMs);
    },
    startHttpServer: async () => {
      const server = makeServer(
        store,
        kis,
        [0],
        undefined,
        { config: rtConfig, connect, now: () => nowMs },
      );
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const port = (server.address() as AddressInfo).port;
      const base = `http://127.0.0.1:${port}`;
      return {
        server,
        base,
        async getJson(path: string) {
          const res = await fetch(`${base}${path}`);
          return { status: res.status, body: await res.json() };
        },
        async postJson(path: string, payload: unknown) {
          const res = await fetch(`${base}${path}`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Origin: base,
              'X-Workbench': 'local',
            },
            body: JSON.stringify(payload),
          });
          return { status: res.status, body: await res.json() };
        },
        async closeServer() {
          await new Promise<void>((resolve) => server.close(() => resolve()));
        },
      };
    },
    cleanup: () => {
      try {
        store.close();
      } catch {
        // ignore already closed
      }
    },
  };
}

// ============================================================================
// 1. [P0-1] paper_orders_archive 회전 · 미결 비회전 · 통합 requestId 유일성 · notSent 제외 · 보호매도 예외 · 연구/원장 통합 조회
// ============================================================================

test('[P0-1] paper_orders_archive 회전은 대조 완료된 종결 행만 원자적으로 이동하며, 통합 requestId 멱등/충돌·미전송(notSent) 상한 제외·보호매도 1,000건 예외·통합 원장/연구 조회를 보장한다', async (t) => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'phase0a-p01-'));
  const wsDbPath = join(tmpDir, 'workspace.sqlite');
  const resDbPath = join(tmpDir, 'research.sqlite');

  try {
    const h = createPhase0Harness({
      t,
      dbPath: wsDbPath,
      initialNow: Date.parse('2026-12-03T10:00:00+09:00'),
    });
    const acct = h.kis.accountFingerprint();
    seedMasterAndBars(h.store, [
      { code: '005930', name: '삼성전자', sector: '반도체' },
      { code: '000660', name: 'SK하이닉스', sector: '반도체' },
    ]);
    seedPreOpenBaseline(h.store, acct, '2026-12-03', 10_000_000);

    // 1) 이전 거래일(20261202) 대조 완료 종결 행(filled/cancelled/rejected) vs 미결 행(accepted/partial/unknown) 적재
    const settledFilledId = randomUUID();
    const settledCancelledId = randomUUID();
    const settledRejectedId = randomUUID();
    const unresolvedAcceptedId = randomUUID();
    const unresolvedPartialId = randomUUID();
    const unresolvedUnknownId = randomUUID();

    const saveReconciledPrior = (order: PaperOrder) => {
      h.store.savePaper(order, {
        actor: 'system',
        action: 'reconcile',
        before: 'accepted',
        evidence: {
          observedAt: '2026-12-02T06:00:00.000Z',
          tradeDate: '20261202',
          orders: [
            {
              brokerId: order.brokerId ?? '10001',
              organization: '01234',
              date: '20261202',
              code: order.code,
              name: '삼성전자',
              side: order.side,
              qty: order.qty,
              price: order.price,
              filled: order.filled,
              remaining: order.remaining,
              cancelled: order.status === 'cancelled',
              fillAmount: order.fillAmount,
              confirmedCancelQty: order.confirmedCancelQty,
            },
          ],
          balance: { cash: 9_000_000, totalEquity: 10_000_000, positions: [] },
        },
      });
      h.store.recordOrderChecks([{ id: order.requestId, at: '2026-12-02T06:00:00.000Z' }]);
    };

    saveReconciledPrior({
      requestId: settledFilledId,
      code: '005930',
      side: 'buy',
      qty: 2,
      price: 70_000,
      createdAt: '2026-12-02T01:00:00.000Z',
      tradeDate: '20261202',
      status: 'filled',
      brokerId: '20001',
      organization: '01234',
      filled: 2,
      remaining: 0,
      fillAmount: 140_200,
      message: '전일 체결 완료',
    });
    // 자율 피드백 리더 통합 조회 검증을 위해 autopilot_claims 연결
    h.store.reserveAutopilotClaim({
      signalKey: 'sig-prior-filled',
      requestId: settledFilledId,
      account: acct,
      day: '2026-12-02',
      code: '005930',
      side: 'buy',
      intent: 'entry',
      reservedAmount: 140_000,
      createdAt: '2026-12-02T01:00:00.000Z',
    });
    h.store.updateAutopilotClaimStatus(settledFilledId, 'filled');

    saveReconciledPrior({
      requestId: settledCancelledId,
      code: '005930',
      side: 'buy',
      qty: 3,
      price: 70_000,
      createdAt: '2026-12-02T01:10:00.000Z',
      tradeDate: '20261202',
      status: 'cancelled',
      brokerId: '20002',
      organization: '01234',
      filled: 1,
      remaining: 0,
      fillAmount: 70_000,
      confirmedCancelQty: 2,
      message: '전일 부분체결 취소 완료',
    });

    h.store.savePaper({
      requestId: settledRejectedId,
      code: '005930',
      side: 'buy',
      qty: 1,
      price: 70_000,
      createdAt: '2026-12-02T01:15:00.000Z',
      tradeDate: '20261202',
      status: 'rejected',
      filled: 0,
      remaining: 1,
      notSent: true,
      message: '전일 로컬 미전송 거절',
    });

    // 미결(accepted / partial / unknown) 행 적재 → 절대 아카이브로 회전되면 안 됨!
    h.store.savePaper({
      requestId: unresolvedAcceptedId,
      code: '000660',
      side: 'buy',
      qty: 1,
      price: 90_000,
      createdAt: '2026-12-02T02:00:00.000Z',
      tradeDate: '20261202',
      status: 'accepted',
      brokerId: '20003',
      organization: '01234',
      filled: 0,
      remaining: 1,
      message: '미체결 접수',
    });
    h.store.savePaper({
      requestId: unresolvedPartialId,
      code: '000660',
      side: 'buy',
      qty: 2,
      price: 90_000,
      createdAt: '2026-12-02T02:05:00.000Z',
      tradeDate: '20261202',
      status: 'partial',
      brokerId: '20004',
      organization: '01234',
      filled: 1,
      remaining: 1,
      message: '부분체결 진행 중',
    });
    h.store.savePaper({
      requestId: unresolvedUnknownId,
      code: '000660',
      side: 'buy',
      qty: 1,
      price: 90_000,
      createdAt: '2026-12-02T02:10:00.000Z',
      tradeDate: '20261202',
      status: 'unknown',
      filled: 0,
      remaining: 1,
      message: '응답 불명',
    });

    const rotatedCount = h.store.rotateSettledPaperOrders('20261203');
    assert.equal(rotatedCount, 3, '대조 완료된 전일 종결 행 3건만 회전되어야 한다');
    assert.equal(h.store.archivedPaperOrders().length, 3);
    assert.deepEqual(
      h.store.paperOrders().map((o) => o.requestId).sort(),
      [unresolvedAcceptedId, unresolvedPartialId, unresolvedUnknownId].sort(),
      '미결(accepted/partial/unknown) 행은 활성 paper_orders에 그대로 보존되어야 한다',
    );
    assert.equal(h.store.paperOrdersAll().length, 6, '통합 조회(paperOrdersAll)는 6건 전부를 누락 없이 반환해야 한다');

    // 2) 아카이브된 requestId 통합 유일성: 동일 의도 재제출 시 브로커 재발주 없이 멱등 반환, 상이한 의도는 충돌 예외!
    const paper = new PaperBroker(h.store, h.kis);
    const idempotentReplay = await paper.submit({
      requestId: settledFilledId,
      code: '005930',
      side: 'buy',
      qty: 2,
      price: 70_000,
    });
    assert.equal(idempotentReplay.status, 'filled');
    assert.equal(h.submittedOrders.length, 0, '아카이브된 requestId 재제출 시 브로커 재발주(POST)는 0건이어야 한다');

    await assert.rejects(
      () =>
        paper.submit({
          requestId: settledFilledId,
          code: '005930',
          side: 'buy',
          qty: 5, // 수량 불일치!
          price: 70_000,
        }),
      /동일 요청 ID의 주문 내용이 다릅니다/,
    );
    assert.throws(
      () =>
        h.store.savePaper({
          requestId: settledFilledId,
          code: '005930',
          side: 'buy',
          qty: 2,
          price: 70_000,
          createdAt: '2026-12-03T01:00:00.000Z',
          tradeDate: '20261203',
          status: 'sending',
          filled: 0,
          remaining: 2,
          message: '재전송 시도',
        }),
      /이미 아카이브된 주문 요청 ID/,
    );

    // 3) 원장 표시(displayOrders) 및 모의 피드백 리더(readPaperFeedback)가 회전 후에도 아카이브 주문을 누락 없이 읽음
    const allDisplay = displayOrders(h.store['db']);
    const archivedDisp = allDisplay.find((o) => o.requestId === settledFilledId);
    assert.ok(archivedDisp, 'displayOrders도 아카이브된 과거 종결 주문을 반환해야 한다');
    assert.equal(archivedDisp.fillAmount, 140_200);
    const archivedCancelDisp = allDisplay.find((o) => o.requestId === settledCancelledId);
    assert.ok(archivedCancelDisp, 'displayOrders는 아카이브된 취소 주문도 반환해야 한다');
    assert.equal(archivedCancelDisp.confirmedCancelQty, 2);
    void orderHistory;

    const feedback = readPaperFeedback({ workspaceDbPath: wsDbPath });
    assert.equal(feedback.state, 'ok');
    assert.equal(feedback.summary?.filledOrdersCount, 1, '아카이브된 자율 체결 주문도 paper-feedback 집계에서 누락되지 않아야 한다');
    assert.equal(feedback.summary?.fillAmountCoverageRate, 1);

    // 4) 연구 데이터셋(deriveServerRawExecutionBasis) 역시 paper_orders_archive에 회전된 브로커 실체결 증빙을 누락 없이 읽음
    const dsWsDbPath = join(tmpDir, 'dataset-ws.sqlite');
    const rawDatasetBars = buildConfirmedBars('005930', '20261203', 65, 'flat');
    const adjDatasetBars = rawDatasetBars.map((b) => ({ ...b, adjustment: 'adjusted' as const }));
    const dailyRunRaw: DailyRun = {
      id: 'daily-phase0a-raw-005930',
      code: '005930',
      from: rawDatasetBars[0]!.date,
      to: rawDatasetBars.at(-1)!.date,
      adjustment: 'raw',
      source: 'kis-rest',
      exchange: 'KRX',
      endpoint: '/uapi/domestic-stock/v1/quotations/inquire-daily-itemchartprice',
      startedAt: '2026-12-02T10:00:00.000Z',
      captureDate: '20261202',
      nextDate: null,
      coverageComplete: true,
      quality: {
        state: 'unverified',
        missingDates: [],
        unexpectedDates: [],
        candidateMissingDates: [],
        duplicates: 0,
        emptyWindows: [],
      },
      status: {
        environment: 'kis-paper',
        source: 'kis-rest',
        phase: 'ready',
        complete: true,
        observedAt: '2026-12-02T10:00:05.000Z',
        lastSuccessAt: '2026-12-02T10:00:05.000Z',
        staleAfterMs: 60_000,
        error: null,
        pages: 1,
      },
    };
    const dailyRunAdj: DailyRun = {
      ...dailyRunRaw,
      id: 'daily-phase0a-adj-005930',
      adjustment: 'adjusted',
    };
    const execBar = rawDatasetBars.at(-2)!;
    const archivedExecReqId = 'req-archived-exec-basis-1';
    const dsStore = new Store(dsWsDbPath);
    try {
      dsStore.saveDaily(dailyRunAdj, adjDatasetBars);
      dsStore.saveDaily(dailyRunRaw, rawDatasetBars);
      // 먼저 paper_orders에 적재한 뒤 rotateSettledPaperOrders로 실제 paper_orders_archive 회전 수행!
      dsStore.savePaper({
        requestId: archivedExecReqId,
        code: '005930',
        side: 'buy',
        qty: 2,
        filled: 2,
        remaining: 0,
        price: execBar.open,
        fillAmount: execBar.open * 2,
        tradeDate: execBar.date,
        status: 'filled',
        brokerId: 'ORD-ARCH-901',
        organization: '01234',
        createdAt: '2026-11-25T00:05:00.000Z',
        message: '체결 완료',
        ...({
          filledPrice: execBar.open,
          filledAt: `${execBar.date.slice(0, 4)}-${execBar.date.slice(4, 6)}-${execBar.date.slice(6, 8)}T09:00:05+09:00`,
          executionId: 'EXEC-ARCH-901',
          reportedSellTax: 0,
        } as Record<string, unknown>),
      } as PaperOrder);
      dsStore.recordOrderChecks([{ id: archivedExecReqId, at: '2026-11-25T06:00:00.000Z' }]);
      assert.equal(dsStore.rotateSettledPaperOrders('20261203'), 1);
      assert.equal(dsStore.paperOrders().length, 0);
      assert.equal(dsStore.archivedPaperOrders().length, 1);
    } finally {
      dsStore.close();
    }
    clearObservedDatasetCache();
    const loadedObs = loadObservedDailyDataset(dsWsDbPath);
    assert.ok(loadedObs.universe);
    const lastUnivBar = loadedObs.universe.assets[0]!.bars.at(-1)!;
    const lastUnivIso = `${lastUnivBar.date.slice(0, 4)}-${lastUnivBar.date.slice(4, 6)}-${lastUnivBar.date.slice(6, 8)}`;
    const firstUnivIso = `${loadedObs.universe.dates[0]!.slice(0, 4)}-${loadedObs.universe.dates[0]!.slice(4, 6)}-${loadedObs.universe.dates[0]!.slice(6, 8)}`;
    const caStore = new ResearchStore({ researchDbPath: resDbPath, workspaceDbPath: dsWsDbPath });
    try {
      caStore.importCorporateActions({
        status: 'verified',
        coverage: { symbols: [{ code: '005930', fromDate: firstUnivIso, toDate: lastUnivIso }] },
        events: [],
        crossCheck: {
          asOf: lastUnivIso,
          symbols: [
            {
              code: '005930',
              observations: [{ date: lastUnivIso, rawClose: lastUnivBar.close, adjustedClose: lastUnivBar.close }],
            },
          ],
        },
      });
      const basis = deriveServerRawExecutionBasis(
        dsWsDbPath,
        loadedObs.universe,
        [{ date: execBar.date, code: '005930', side: 'buy', qty: 2 }],
        { store: caStore },
      );
      assert.equal(
        basis.rawExecutionDiagnostics.status,
        'VERIFIED_OK',
        'paper_orders_archive로 회전된 실체결 행도 연구 데이터셋 검증에서 VERIFIED_OK로 읽혀야 한다',
      );
    } finally {
      caStore.close();
    }

    // 5) 미전송(notSent: true) 행 1,050건은 용량 상한 집계에서 완전히 제외되어 정상 매수가 통과함!
    // 앞선 미결 3건을 정리한 뒤 당일 notSent 행 1,050건 적재
    h.store['db'].exec('DELETE FROM paper_orders');
    for (let i = 0; i < 1_050; i++) {
      h.store.savePaper({
        requestId: `unsent-${i}`,
        code: '005930',
        side: 'buy',
        qty: 1,
        price: 70_000,
        createdAt: '2026-12-03T00:30:00.000Z',
        tradeDate: '20261203',
        status: 'rejected',
        filled: 0,
        remaining: 1,
        notSent: true,
        message: '로컬 사전 차단 미전송',
      });
    }
    assert.equal(h.store.paperOrders().length, 1_050);
    assert.equal(h.store.paperOrdersCapacityCount(), 0, 'notSent 행은 용량 상한 집계에서 제외되어야 한다');

    const manualAfterUnsent = await paper.submit({
      requestId: randomUUID(),
      code: '005930',
      side: 'buy',
      qty: 1,
      price: 70_000,
    });
    assert.equal(manualAfterUnsent.status, 'accepted', 'notSent 1,050건이 있어도 실제 전송 건수가 0건이므로 수동 매수가 통과해야 한다');
    // 방금 수동 주문을 체결 처리
    h.mockState.brokerOrders[0].tot_ccld_qty = '1';
    h.mockState.brokerOrders[0].rmn_qty = '0';
    await paper.refresh(true);

    // 6-a) 당일 종결(rejected, 비-notSent) 주문이 1,000건 쌓이더라도 용량 임계치 근접 자동 회전으로 아카이브 이동 → 평생 1,000건 상한 제거 입증!
    for (let i = 0; i < AUTOPILOT_LEDGER_HARD_CAP; i++) {
      h.store.savePaper({
        requestId: `today-settled-cap-${i}`,
        code: '069500',
        side: 'buy',
        qty: 1,
        price: 35_000,
        createdAt: `2026-12-03T00:40:${String(i % 60).padStart(2, '0')}.000Z`,
        tradeDate: '20261203',
        status: 'rejected',
        filled: 0,
        remaining: 1,
        message: '당일 브로커 거절',
      });
    }
    const manualAfterAutoRotate = await paper.submit({
      requestId: randomUUID(),
      code: '005930',
      side: 'buy',
      qty: 1,
      price: 70_000,
    });
    assert.equal(manualAfterAutoRotate.status, 'accepted', '용량 임계치 근접 시 오래된 종결 행이 아카이브로 자동 회전되어 1,000건 상한에 걸리지 않아야 한다');
    assert.ok(h.store.archivedPaperOrders().length > 100, '오래된 종결 행들이 paper_orders_archive로 회전되어야 한다');
    h.mockState.brokerOrders.at(-1)!.tot_ccld_qty = '1';
    h.mockState.brokerOrders.at(-1)!.rmn_qty = '0';
    await paper.refresh(true);

    // 6-b) 미결(accepted, 절대 회전 불가!) 주문이 1,000건(HARD_CAP) 채워진 극한 상황에서는 일반 주문은 차단되나 보호매도(protective_exit)는 예외로 허용!
    for (let i = 0; i < AUTOPILOT_LEDGER_HARD_CAP; i++) {
      const openOdno = String(500_000 + i);
      h.store.savePaper({
        requestId: `today-open-cap-${i}`,
        code: '069500',
        side: 'sell',
        qty: 1,
        price: 36_000,
        createdAt: '2026-12-03T00:50:00.000Z',
        tradeDate: '20261203',
        status: 'accepted',
        brokerId: openOdno,
        organization: '01234',
        filled: 0,
        remaining: 1,
        message: '타 종목 미체결 대기',
      });
      h.mockState.brokerOrders.push({
        odno: openOdno,
        ord_dt: '20261203',
        pdno: '069500',
        prdt_name: 'KODEX 200',
        sll_buy_dvsn_cd: '01',
        ord_qty: '1',
        ord_unpr: '36000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '0',
        rmn_qty: '1',
        cncl_yn: 'N',
        ord_gno_brno: '01234',
      });
    }
    assert.ok(h.store.paperOrdersCapacityCount() >= AUTOPILOT_LEDGER_HARD_CAP);

    // 일반 수동 매수는 미결 HARD_CAP 도달로 차단
    await assert.rejects(
      () =>
        paper.submit({
          requestId: randomUUID(),
          code: '005930',
          side: 'buy',
          qty: 1,
          price: 70_000,
        }),
      /KIS 주문 기록 한도에 도달했습니다/,
    );

    // 반면 자율운용 보호매도(protective_exit)는 HARD_CAP(>= 1,000건) 상태에서도 정상 발주 허용!
    h.mockState.positions = [
      { pdno: '000660', prdt_name: 'SK하이닉스', hldg_qty: '3', ord_psbl_qty: '3', pchs_avg_pric: '100000', prpr: '94000' },
    ];
    h.mockState.quotes.set('000660', { price: 94_000, upper: 130_000, lower: 70_000, tickSize: 100 });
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
      const snapAtHardCap = await ap.arm({ adoptExistingHoldings: ['000660'] });
      assert.equal(snapAtHardCap.effectiveLimits.ledgerBuyAllowed, false);
      assert.ok(snapAtHardCap.effectiveLimits.ledgerOrderCount >= AUTOPILOT_LEDGER_HARD_CAP);

      const postBeforeProt = h.submittedOrders.length;
      await ap.runDefensePollOnce();
      await ap.flushQueue();
      assert.equal(
        h.submittedOrders.length,
        postBeforeProt + 1,
        'HARD_CAP(1,000건) 도달 상태에서도 보호매도(protective_exit)는 예외로 허용되어야 한다',
      );
      assert.equal(h.submittedOrders.at(-1)?.tr, 'VTTC0011U');
      assert.equal(h.submittedOrders.at(-1)?.body.PDNO, '000660');

      // 운영자 긴급정지(risk.halted = true) 시에는 보호매도 예외도 즉시 차단!
      h.mockState.brokerOrders.at(-1)!.tot_ccld_qty = '3';
      h.mockState.brokerOrders.at(-1)!.rmn_qty = '0';
      h.mockState.positions = [
        { pdno: '000660', prdt_name: 'SK하이닉스', hldg_qty: '2', ord_psbl_qty: '2', pchs_avg_pric: '100000', prpr: '92000' },
      ];
      h.store.update((s) => {
        s.risk.halted = true;
      });
      ap.onRiskHalt();
      const postBeforeHalt = h.submittedOrders.length;
      await ap.runDefensePollOnce();
      await ap.flushQueue();
      assert.equal(h.submittedOrders.length, postBeforeHalt, 'risk.halted 시에는 보호매도도 전면 차단되어야 한다');
    } finally {
      ap.close();
      rt.stop(true);
      h.cleanup();
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 2. [P0-2] 자율운용 KisNotSent 일일·보호청산 쿼터 원자적 환급 · requestId당 1회 멱등 · KisRejected/unknown 비환급
// ============================================================================

test('[P0-2] 자율운용 KisNotSent 발생 시 releaseUnsentAutopilotClaim과 같은 트랜잭션에서 일반/보호 쿼터를 정확히 1회 환급하며, KisRejected·unknown은 절대 환급하지 않는다', async (t) => {
  const h = createPhase0Harness({
    t,
    initialNow: Date.parse('2026-12-03T10:00:00+09:00'),
  });
  const acct = h.kis.accountFingerprint();
  seedMasterAndBars(h.store, [
    { code: '005930', name: '삼성전자', sector: '반도체' },
    { code: '000660', name: 'SK하이닉스', sector: '반도체' },
  ]);
  seedPreOpenBaseline(h.store, acct, '2026-12-03', 10_000_000);

  const paper = new PaperBroker(h.store, h.kis);
  const cfg = h.store.autopilotConfig();

  try {
    // 1) 일반 매수(entry) 전송 직전 호가창 2초 만료(KisNotSent) 유도 → 일반 쿼터 +1 소비 후 즉시 0으로 원자적 환급!
    let advanceClockAfterBook = false;
    h.mockState.onBeforeOrderbook = () => {
      // 호가창 수신 시각은 10:00:00 KST이나, 주문 전송 직전(beforeDispatch)에는 시계가 +2,500ms 흘러 2초 유효기간 만료!
    };
    const origMinWait = h.kis.minimumRequestWaitMs.bind(h.kis);
    let injectStaleDispatch = true;
    h.kis.minimumRequestWaitMs = () => {
      if (injectStaleDispatch && advanceClockAfterBook) {
        injectStaleDispatch = false;
        h.advanceMs(2_500);
      }
      return origMinWait();
    };

    // savePaper('sending') 직후(이미 incrementAutopilotDailyAttempt로 attempt_count=1이 된 뒤!) beforeDispatch에서 호가 2초 만료 유도
    const origSavePaper = h.store.savePaper.bind(h.store);
    let capturedDuringSendingCount = -1;
    h.store.savePaper = (order, audit, contract, checkReservation, marketAmount) => {
      const res = origSavePaper(order, audit, contract, checkReservation, marketAmount);
      if (audit?.action === 'sending' && order.requestId === 'req-not-sent-entry') {
        capturedDuringSendingCount = h.store.autopilotDailyAttemptCount(acct, '2026-12-03', 'entry');
        h.advanceMs(2_500); // 호가창 2초 유효기간 만료!
      }
      return res;
    };
    advanceClockAfterBook = false;

    const unsentEntry = await paper.submit(
      {
        requestId: 'req-not-sent-entry',
        code: '005930',
        side: 'buy',
        qty: 1,
        price: 70_000,
      },
      () => {},
      undefined,
      undefined,
      {
        capability: AUTOPILOT_SUBMIT_CAPABILITY,
        account: acct,
        day: '2026-12-03',
        signalKey: 'sig-not-sent-entry',
        intent: 'entry',
        assetKind: 'stock',
        policy: cfg.policy,
        expectedPolicyRevision: cfg.revision,
      },
    );
    h.store.savePaper = origSavePaper;

    assert.equal(capturedDuringSendingCount, 1, 'sending 예약 직후에는 일반 쿼터가 1 소비되어 있어야 한다');
    assert.equal(unsentEntry.status, 'rejected');
    assert.equal(unsentEntry.notSent, true);
    assert.equal(unsentEntry.quotaRefunded, true, 'KisNotSent 시 quotaRefunded 플래그가 영속 기록되어야 한다');
    assert.equal(h.submittedOrders.length, 0, 'KisNotSent이므로 브로커 POST는 0건이어야 한다');
    assert.equal(h.store.hasAutopilotClaim('sig-not-sent-entry'), false, '미전송 청구(claim)도 함께 해제되어야 한다');
    assert.equal(
      h.store.autopilotDailyAttemptCount(acct, '2026-12-03', 'entry'),
      0,
      'KisNotSent 후 일반 일일 쿼터(attempt_count)가 0으로 환급되어야 한다',
    );

    // 2) 중복 환급 방지: 동일 requestId로 refundAutopilotDailyAttemptInTx를 재호출해도 추가 차감이 절대 발생하지 않음!
    h.store.incrementAutopilotDailyAttempt(acct, '2026-12-03', new Date(h.now()).toISOString(), 'entry');
    assert.equal(h.store.autopilotDailyAttemptCount(acct, '2026-12-03', 'entry'), 1);
    const dupRefund = h.store.refundAutopilotDailyAttemptInTx({
      requestId: 'req-not-sent-entry',
      account: acct,
      day: '2026-12-03',
      intent: 'entry',
      nowIso: new Date(h.now()).toISOString(),
    });
    assert.equal(dupRefund, false, '동일 requestId의 2차 환급 시도는 거부되어야 한다');
    assert.equal(
      h.store.autopilotDailyAttemptCount(acct, '2026-12-03', 'entry'),
      1,
      '중복 환급 시도로 타 주문의 쿼터가 차감되면 안 된다',
    );

    // 3) 보호매도(protective_exit) 버킷 분리 및 KisNotSent 환급 확인(일반 쿼터 1은 건드리지 않고 보호 쿼터만 1 -> 0 환급!)
    h.mockState.positions = [
      { pdno: '000660', prdt_name: 'SK하이닉스', hldg_qty: '2', ord_psbl_qty: '2', pchs_avg_pric: '100000', prpr: '95000' },
    ];
    h.mockState.quotes.set('000660', { price: 95_000, upper: 130_000, lower: 70_000, tickSize: 100 });
    let capturedProtCount = -1;
    h.store.savePaper = (order, audit, contract, checkReservation, marketAmount) => {
      const res = origSavePaper(order, audit, contract, checkReservation, marketAmount);
      if (audit?.action === 'sending' && order.requestId === 'req-not-sent-prot') {
        capturedProtCount = h.store.autopilotDailyAttemptCount(acct, '2026-12-03', 'protective_exit');
        // 전송 직전 정책을 shadow로 바꿔 beforeDispatch에서 KisNotSent 발생 유도
        h.store.updateAutopilotPolicy(cfg.revision, { executionMode: 'shadow' });
      }
      return res;
    };

    const unsentProt = await paper.submit(
      {
        requestId: 'req-not-sent-prot',
        code: '000660',
        side: 'sell',
        qty: 2,
        price: 0,
        orderType: 'market',
      },
      () => {},
      undefined,
      undefined,
      {
        capability: AUTOPILOT_SUBMIT_CAPABILITY,
        account: acct,
        day: '2026-12-03',
        signalKey: 'sig-not-sent-prot',
        intent: 'protective_exit',
        assetKind: 'stock',
        policy: cfg.policy,
        expectedPolicyRevision: cfg.revision,
      },
    );
    h.store.savePaper = origSavePaper;
    // 다시 live_paper로 복원
    const restoredCfg = h.store.updateAutopilotPolicy(
      h.store.autopilotConfig().revision,
      { executionMode: 'live_paper' },
    );

    assert.equal(capturedProtCount, 1);
    assert.equal(unsentProt.notSent, true);
    assert.equal(unsentProt.quotaRefunded, true);
    assert.equal(
      h.store.autopilotDailyAttemptCount(acct, '2026-12-03', 'protective_exit'),
      0,
      '보호청산 KisNotSent는 보호청산 쿼터 버킷만 정확히 환급해야 한다',
    );
    assert.equal(
      h.store.autopilotDailyAttemptCount(acct, '2026-12-03', 'entry'),
      1,
      '보호청산 환급이 일반 일일 쿼터 버킷을 건드리면 안 된다',
    );

    // 4) 브로커 거절(KisRejected) 시에는 절대 쿼터를 환급하지 않고 소비를 유지!
    h.setNow(Date.parse('2026-12-03T10:05:00+09:00'));
    h.mockState.orderBehavior = 'reject';
    const rejectedOrder = await paper.submit(
      {
        requestId: 'req-broker-rejected',
        code: '005930',
        side: 'buy',
        qty: 1,
        price: 70_000,
      },
      () => {},
      undefined,
      undefined,
      {
        capability: AUTOPILOT_SUBMIT_CAPABILITY,
        account: acct,
        day: '2026-12-03',
        signalKey: 'sig-broker-rejected',
        intent: 'entry',
        assetKind: 'stock',
        policy: restoredCfg.policy,
        expectedPolicyRevision: restoredCfg.revision,
      },
    );
    assert.equal(rejectedOrder.status, 'rejected');
    assert.equal(rejectedOrder.notSent, undefined);
    assert.equal(rejectedOrder.quotaRefunded, undefined, '브로커 거절(KisRejected)은 절대 환급하면 안 된다');
    assert.equal(
      h.store.autopilotDailyAttemptCount(acct, '2026-12-03', 'entry'),
      2,
      '브로커 거절 후 일반 쿼터 소비(1 -> 2)가 그대로 유지되어야 한다',
    );

    // 5) 네트워크 타임아웃/불명(unknown) 시에도 절대 쿼터를 환급하지 않고 소비 유지!
    h.setNow(Date.parse('2026-12-03T10:10:00+09:00'));
    h.mockState.orderBehavior = 'unknown_network';
    const unknownOrder = await paper.submit(
      {
        requestId: 'req-network-unknown',
        code: '000660',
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
        account: acct,
        day: '2026-12-03',
        signalKey: 'sig-network-unknown',
        intent: 'protective_exit',
        assetKind: 'stock',
        policy: restoredCfg.policy,
        expectedPolicyRevision: restoredCfg.revision,
      },
    );
    assert.equal(unknownOrder.status, 'unknown');
    assert.equal(unknownOrder.quotaRefunded, undefined, '응답 불명(unknown)은 절대 환급하면 안 된다');
    assert.equal(
      h.store.autopilotDailyAttemptCount(acct, '2026-12-03', 'protective_exit'),
      1,
      '응답 불명 후 보호 쿼터 소비(0 -> 1)가 그대로 유지되어야 한다',
    );
    void AUTOPILOT_DAILY_ATTEMPT_CAP;
    void AUTOPILOT_PROTECTIVE_EXIT_DAILY_CAP;
    void AUTOPILOT_LEDGER_BUY_CAP;
  } finally {
    h.cleanup();
  }
});

// ============================================================================
// 3. [P0-6a / D4-7] 가동(armed) 중 executionMode 변경 409 불변 차단 및 해제 후 전환 허용
// ============================================================================

test('[P0-6a / D4-7] 가동(armed) 중에는 executionMode 전환 요청을 409(EXECUTION_MODE_LOCKED) 한국어 오류로 거부하고, 동일 모드의 기타 정책 변경 및 해제 후 모드 전환만 허용한다', async (t) => {
  const h = createPhase0Harness({
    t,
    initialNow: Date.parse('2026-12-03T10:00:00+09:00'),
  });
  seedMasterAndBars(h.store, [{ code: '005930', name: '삼성전자', sector: '반도체' }]);
  seedPreOpenBaseline(h.store, h.kis.accountFingerprint(), '2026-12-03', 10_000_000);

  const srv = await h.startHttpServer();
  try {
    // 초기 모드를 shadow로 설정한 뒤 가동
    const initPol = await srv.postJson('/api/autopilot/policy', {
      expectedRevision: 1,
      policy: { executionMode: 'shadow' },
    });
    assert.equal(initPol.status, 200);

    const armRes = await srv.postJson('/api/autopilot/arm', {});
    assert.equal(armRes.status, 200);
    assert.equal(armRes.body.autopilot.armed, true);
    assert.equal(armRes.body.autopilot.policy.executionMode, 'shadow');

    // 1) 가동 중 shadow -> live_paper 전환 시도: HTTP 409 EXECUTION_MODE_LOCKED 차단!
    const blockedSwitch = await srv.postJson('/api/autopilot/policy', {
      expectedRevision: armRes.body.autopilot.revision,
      policy: { executionMode: 'live_paper' },
    });
    assert.equal(blockedSwitch.status, 409);
    assert.equal(blockedSwitch.body.code, 'EXECUTION_MODE_LOCKED');
    assert.match(blockedSwitch.body.error, /가동 중에는 실행 모드를 변경할 수 없습니다/);
    assert.match(blockedSwitch.body.error, /해제/);

    // 리비전 및 executionMode가 전혀 바뀌지 않았는지 확인
    const afterBlockedSnap = (await srv.getJson('/api/autopilot')).body;
    assert.equal(afterBlockedSnap.revision, armRes.body.autopilot.revision);
    assert.equal(afterBlockedSnap.policy.executionMode, 'shadow');

    // 2) 가동 중이라도 executionMode를 바꾸지 않는 일반 정책(stopLossPct 등) 갱신은 정상 통과!
    const allowedPatch = await srv.postJson('/api/autopilot/policy', {
      expectedRevision: afterBlockedSnap.revision,
      policy: { stopLossPct: 4.0 },
    });
    assert.equal(allowedPatch.status, 200);
    assert.equal(allowedPatch.body.autopilot.policy.stopLossPct, 4.0);
    assert.equal(allowedPatch.body.autopilot.policy.executionMode, 'shadow');

    // 3) 가동 해제(disarm) 후에는 live_paper로 전환 가능하며, live_paper 가동 중 shadow 전환 역시 409로 차단!
    await srv.postJson('/api/autopilot/disarm', {});
    const switchAfterDisarm = await srv.postJson('/api/autopilot/policy', {
      expectedRevision: allowedPatch.body.autopilot.revision,
      policy: { executionMode: 'live_paper' },
    });
    assert.equal(switchAfterDisarm.status, 200);
    assert.equal(switchAfterDisarm.body.autopilot.policy.executionMode, 'live_paper');

    const reArmLive = await srv.postJson('/api/autopilot/arm', {});
    assert.equal(reArmLive.status, 200);
    const blockedLiveToShadow = await srv.postJson('/api/autopilot/policy', {
      expectedRevision: reArmLive.body.autopilot.revision,
      policy: { executionMode: 'shadow' },
    });
    assert.equal(blockedLiveToShadow.status, 409);
    assert.equal(blockedLiveToShadow.body.code, 'EXECUTION_MODE_LOCKED');
  } finally {
    await srv.closeServer();
    h.cleanup();
  }
});

// ============================================================================
// 4. [P1-1 / P1-8a] 취소 오분류 수정(unknown 유지) · fillAmount/confirmedCancelQty 영속 보존 · 사후 모순 reconcile_contradiction 경보
// ============================================================================

test('[P1-1 / P1-8a] 취소 확인 증거 없는 rmn_qty=0 부분체결은 unknown으로 유지하고, 확정 취소 증거 시에만 cancelled로 종결하며, fillAmount 영속 보존 및 사후 종결 모순(reconcile_contradiction) 경보를 기록한다', async (t) => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'phase0a-p11-'));
  const dbPath = join(tmpDir, 'ledger.sqlite');

  try {
    const h = createPhase0Harness({
      t,
      dbPath,
      initialNow: Date.parse('2026-12-03T10:20:00+09:00'),
    });
    const paper = new PaperBroker(h.store, h.kis);

    try {
      const submitted = await paper.submit({
        requestId: 'req-partial-cancel-check',
        code: '005930',
        side: 'buy',
        qty: 5,
        price: 70_000,
      });
      assert.equal(submitted.status, 'accepted');
      const odno = submitted.brokerId!;

      // 1) 2주 부분체결(잔량 3주, 체결총액 140,100원) → partial + fillAmount 영속 저장
      h.mockState.brokerOrders = [
        {
          odno,
          ord_dt: '20261203',
          pdno: '005930',
          prdt_name: '삼성전자',
          sll_buy_dvsn_cd: '02',
          ord_qty: '5',
          ord_unpr: '70000',
          ord_dvsn_cd: '00',
          tot_ccld_qty: '2',
          tot_ccld_amt: '140100',
          rmn_qty: '3',
          cncl_yn: 'N',
          cncl_cfrm_qty: '0',
          ord_gno_brno: '01234',
        },
      ];
      const afterPartial = (await paper.refresh(true)).orders[0]!;
      assert.equal(afterPartial.status, 'partial');
      assert.equal(afterPartial.filled, 2);
      assert.equal(afterPartial.remaining, 3);
      assert.equal(afterPartial.fillAmount, 140_100);

      // 2) 취소 증거 없이 rmn_qty='0', cncl_yn='N', cncl_cfrm_qty='0' 응답(장중 과도기) → 성급히 cancelled로 닫지 않고 unknown 유지!
      h.mockState.brokerOrders[0].rmn_qty = '0';
      const unconfirmedZeroRem = (await paper.refresh(true)).orders[0]!;
      assert.equal(
        unconfirmedZeroRem.status,
        'unknown',
        '취소 확인 증거 없이 filled < qty && remaining === 0이면 반드시 unknown을 유지해야 한다',
      );

      // 수량 보존 불일치(cncl_yn='Y'이나 cncl_cfrm_qty='1' → 2 + 1 + 0 !== 5) 역시 unknown 유지!
      h.mockState.brokerOrders[0].cncl_yn = 'Y';
      h.mockState.brokerOrders[0].cncl_cfrm_qty = '1';
      const mismatchedCancelQty = (await paper.refresh(true)).orders[0]!;
      assert.equal(mismatchedCancelQty.status, 'unknown', '확인된 취소수량 합계가 원주문 수량과 맞지 않으면 unknown이어야 한다');

      // 3) 명시적 취소 확인 증거(cncl_yn='Y' 및 filled(2) + cncl_cfrm_qty(3) + rmn_qty(0) === 5) 도착 → 비로소 cancelled 종결!
      h.mockState.brokerOrders[0].cncl_cfrm_qty = '3';
      const confirmedCancelled = (await paper.refresh(true)).orders[0]!;
      assert.equal(confirmedCancelled.status, 'cancelled');
      assert.equal(confirmedCancelled.filled, 2);
      assert.equal(confirmedCancelled.remaining, 0);
      assert.equal(confirmedCancelled.fillAmount, 140_100);
      assert.equal(confirmedCancelled.confirmedCancelQty, 3);

      // DB 재오픈 후에도 fillAmount 및 confirmedCancelQty가 영속 보존되는지 확인
      const checkDb = new Store(dbPath);
      try {
        const persisted = checkDb.findPaperOrder('req-partial-cancel-check')!;
        assert.equal(persisted.status, 'cancelled');
        assert.equal(persisted.fillAmount, 140_100);
        assert.equal(persisted.confirmedCancelQty, 3);
      } finally {
        checkDb.close();
      }

      // 4) 사후 종결 모순(reconcile_contradiction): 이미 cancelled로 종결된 주문에 대해 브로커가 뒤늦게 tot_ccld_qty='5'(전량체결) 모순 응답을 반환!
      h.mockState.brokerOrders[0].tot_ccld_qty = '5';
      h.mockState.brokerOrders[0].tot_ccld_amt = '350000';
      h.mockState.brokerOrders[0].cncl_yn = 'N';
      h.mockState.brokerOrders[0].cncl_cfrm_qty = '0';

      const afterContradiction = (await paper.refresh(true)).orders[0]!;
      assert.equal(afterContradiction.status, 'cancelled', '이미 종결된 로컬 주문을 조용히 덮어쓰면 안 된다');
      assert.equal(afterContradiction.filled, 2, '종결 당시 확정된 체결 수량이 보존되어야 한다');

      const audits = h.store.paperAudit('req-partial-cancel-check');
      const contradictionAudits = audits.filter((a) => a.action === 'reconcile_contradiction');
      assert.equal(contradictionAudits.length, 1, '종결 주문 사후 모순 시 reconcile_contradiction 감사가 기록되어야 한다');

      const wsEvents = h.store.read().events.filter((e) => e.title.includes('종결 주문 사후 대조 모순'));
      assert.equal(wsEvents.length, 1, '워크스페이스 error 경보 이벤트도 즉시 생성되어야 한다');
      assert.equal(wsEvents[0].level, 'error');

      // 동일 모순 응답이 반복 폴링되어도 감사 로그가 무한 중복 증식하지 않음
      await paper.refresh(true);
      assert.equal(
        h.store.paperAudit('req-partial-cancel-check').filter((a) => a.action === 'reconcile_contradiction').length,
        1,
      );
    } finally {
      h.cleanup();
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 5. [P1-2 / D4-4] 단일 계좌·거래일 손실 래치 통합 + 보유분 위험감축 매도 허용 + risk.halted 최우선 전면 차단
// ============================================================================

test('[P1-2 / D4-4] 수동·장전·자율 어느 한 경로에서 일일 손실 한도 도달 시 전 경로의 신규 매수가 즉시 영속 차단되며, 보유분 위험감축 매도는 허용되나 risk.halted 시에는 매수·매도 모두 전면 차단된다', async (t) => {
  const h = createPhase0Harness({
    t,
    initialNow: Date.parse('2026-12-03T10:00:00+09:00'),
  });
  const acct = h.kis.accountFingerprint();
  seedMasterAndBars(h.store, [
    { code: '005930', name: '삼성전자', sector: '반도체' },
    { code: '000660', name: 'SK하이닉스', sector: '반도체' },
  ]);

  // 장전 승인 포트폴리오 리포트 준비(005930 매수 후보 + 000660 보유 매도 테스트용)
  const morningReport: MorningReport = {
    id: 'morning-approved-20261203',
    day: '2026-12-03',
    createdAt: '2026-12-03T08:20:00.000+09:00',
    cutoff: '2026-12-03T08:20:00.000+09:00',
    cash: 9_000_000,
    equity: 10_000_000,
    holdings: [],
    conclusion: '통합 손실 래치 검증용 승인 리포트',
    exposureComplete: true,
    universe: 2,
    evaluated: 2,
    watch: [],
    candidates: [
      {
        code: '005930',
        name: '삼성전자',
        sector: '반도체',
        held: 0,
        closes: [69_000, 70_000],
        asOf: '20261202',
        reference: 70_000,
        exit: 67_500,
        limit: 500_000,
        relativeVolume: 1.5,
      },
      {
        code: '000660',
        name: 'SK하이닉스',
        sector: '반도체',
        held: 4,
        closes: [98_000, 100_000],
        asOf: '20261202',
        reference: 100_000,
        exit: 96_500,
        limit: 500_000,
        relativeVolume: 1.4,
      },
    ],
    retainedCash: 5_000_000,
    dailyLoss: 300_000,
    indicators: [],
    news: [],
    gaps: [],
    approvalBlocked: false,
    approvalBlockReasons: [],
    approvedAt: null,
  };
  h.store.saveMorning(acct, morningReport);
  h.store.approveMorning(acct, '2026-12-03', morningReport.id, '2026-12-03T08:40:00.000+09:00');

  // 계좌 초기 기준자산 1,000만원 설정 후 평가자산이 965만원(-35만원 <= -30만원 한도 이탈)으로 하락한 상황
  h.store.paperBaseline('20261203', 10_000_000);
  h.mockState.cash = 9_270_000;
  h.mockState.totalEquity = 9_650_000;
  h.mockState.positions = [
    { pdno: '000660', prdt_name: 'SK하이닉스', hldg_qty: '4', ord_psbl_qty: '4', pchs_avg_pric: '100000', prpr: '95000' },
  ];
  h.mockState.quotes.set('005930', { price: 70_000, upper: 91_000, lower: 49_000, tickSize: 100 });
  h.mockState.quotes.set('000660', { price: 95_000, upper: 130_000, lower: 70_000, tickSize: 100 });

  const paper = new PaperBroker(h.store, h.kis);
  const cfg = h.store.autopilotConfig();

  try {
    // 1) 수동 매수 시도 → 수동 경로(paper_baseline)에서 손실 한도 감지 및 통합 account_loss_latch 잠금!
    await assert.rejects(
      () =>
        paper.submit({
          requestId: randomUUID(),
          code: '005930',
          side: 'buy',
          qty: 1,
          price: 70_000,
        }),
      /손실 한도에 도달/,
    );
    assert.equal(h.store.isAccountLossLatched(acct, '2026-12-03'), true);
    assert.equal(h.store.morningStopped(acct, '2026-12-03'), true, '수동 손실 래치 발동 시 장전(morningStopped)도 즉시 동기화 잠금되어야 한다');

    // 2) 평가자산이 1,020만원으로 반등하더라도 당일 수동·장전·자율 모든 경로의 신규 매수는 래치로 계속 차단!
    h.mockState.totalEquity = 10_200_000;

    // 2-a) 수동 재매수 차단
    await assert.rejects(
      () =>
        paper.submit({
          requestId: randomUUID(),
          code: '005930',
          side: 'buy',
          qty: 1,
          price: 70_000,
        }),
      /손실 한도에 도달/,
    );

    // 2-b) 장전(morning) 신규 매수 차단 (realtimeRequired 활성화 상태)
    h.store.requireRealtime();
    const approvedMorning = h.store.morning(acct, '2026-12-03')!;
    await assert.rejects(
      () =>
        paper.submit(
          {
            requestId: randomUUID(),
            code: '005930',
            side: 'buy',
            qty: 1,
            price: 70_000,
          },
          () => {},
          undefined,
          { report: approvedMorning, candidate: approvedMorning.candidates[0], account: acct },
        ),
      /포트폴리오 승인 범위를 벗어났습니다|손실 한도/,
    );

    // 2-c) 자율(autopilot) 신규 매수 차단 (KisNotSent)
    h.store['db'].exec('DELETE FROM realtime_guard');
    await assert.rejects(
      () =>
        paper.submit(
          {
            requestId: randomUUID(),
            code: '005930',
            side: 'buy',
            qty: 1,
            price: 70_000,
          },
          () => {},
          undefined,
          undefined,
          {
            capability: AUTOPILOT_SUBMIT_CAPABILITY,
            account: acct,
            day: '2026-12-03',
            signalKey: 'sig-unified-latch-buy',
            intent: 'entry',
            assetKind: 'stock',
            policy: cfg.policy,
            expectedPolicyRevision: cfg.revision,
          },
        ),
      (err: unknown) => err instanceof KisNotSent && /손실 한도 영속 래치/.test(err.message),
    );
    assert.equal(h.submittedOrders.length, 0, '손실 래치 통합 차단으로 세 경로 모두 브로커 매수 POST가 0건이어야 한다');

    // 3) 반면 손실 한도 도달(심지어 평가자산 950만원 추가 하락) 상태에서도 보유 수량 이내 위험감축 매도는 전 경로 허용!
    h.mockState.totalEquity = 9_500_000;

    // 3-a) 수동 손절 매도(2주 <= 보유 4주) 허용!
    const manualRiskReducingSell = await paper.submit({
      requestId: randomUUID(),
      code: '000660',
      side: 'sell',
      qty: 2,
      price: 95_000,
    });
    assert.equal(manualRiskReducingSell.status, 'accepted', '일일 손실 래치 중에도 기존 보유분 위험감축 수동 매도는 허용되어야 한다');
    h.mockState.brokerOrders.at(-1)!.tot_ccld_qty = '2';
    h.mockState.brokerOrders.at(-1)!.rmn_qty = '0';
    h.mockState.positions = [
      { pdno: '000660', prdt_name: 'SK하이닉스', hldg_qty: '2', ord_psbl_qty: '2', pchs_avg_pric: '100000', prpr: '95000' },
    ];

    // 보유 매도가능 수량(2주)을 초과하는 매도(3주, 공매도/과매도)는 당연히 차단!
    await assert.rejects(
      () =>
        paper.submit({
          requestId: randomUUID(),
          code: '000660',
          side: 'sell',
          qty: 3,
          price: 95_000,
        }),
      /매도 가능 보유 수량이 부족/,
    );

    // 3-b) 장전(morning) 손절 매도(1주) 허용!
    h.store.requireRealtime();
    paper.setRealtimeGuard(() => () => {});
    const morningRiskReducingSell = await paper.submit(
      {
        requestId: randomUUID(),
        code: '000660',
        side: 'sell',
        qty: 1,
        price: 95_000,
      },
      () => {},
      undefined,
      { report: approvedMorning, candidate: approvedMorning.candidates[1], account: acct },
    );
    assert.equal(morningRiskReducingSell.status, 'accepted', '일일 손실 래치 중에도 장전 보유분 매도는 허용되어야 한다');
    h.mockState.brokerOrders.at(-1)!.tot_ccld_qty = '1';
    h.mockState.brokerOrders.at(-1)!.rmn_qty = '0';
    h.mockState.positions = [
      { pdno: '000660', prdt_name: 'SK하이닉스', hldg_qty: '1', ord_psbl_qty: '1', pchs_avg_pric: '100000', prpr: '95000' },
    ];
    h.store['db'].exec('DELETE FROM realtime_guard');

    // 4) 운영자 긴급정지(state.risk.halted === true) 시에는 최우선으로 위험감축 매도까지 전면 차단!
    h.store.update((s) => {
      s.risk.halted = true;
    });
    const sentBeforeHalt = h.submittedOrders.length;
    await assert.rejects(
      () =>
        paper.submit({
          requestId: randomUUID(),
          code: '000660',
          side: 'sell',
          qty: 1,
          price: 95_000,
        }),
      /신규 주문 정지 상태입니다/,
    );
    await assert.rejects(
      () =>
        paper.submit(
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
          {
            capability: AUTOPILOT_SUBMIT_CAPABILITY,
            account: acct,
            day: '2026-12-03',
            signalKey: 'sig-halted-prot-sell',
            intent: 'protective_exit',
            assetKind: 'stock',
            policy: cfg.policy,
            expectedPolicyRevision: cfg.revision,
          },
        ),
      (err: unknown) => err instanceof KisNotSent && /신규 주문 정지 상태입니다/.test(err.message),
    );
    assert.equal(h.submittedOrders.length, sentBeforeHalt, 'risk.halted 중에는 매수·매도 모두 브로커 POST가 0건이어야 한다');
  } finally {
    h.cleanup();
  }
});

// ============================================================================
// 6. [P0-3 Phase 0] 단일 호스트 계좌 배타 Lease(409 충돌 · 죽은 PID 회수 · DB 격리) + arm 기존 보유분 명시 인수(adoptExistingHoldings)
// ============================================================================

test('[P0-3 Phase 0] AccountLeaseManager는 살아 있는 타 프로세스 점유 시 409(ACCOUNT_LEASE_CONFLICT)로 KIS 주문·자율 가동을 Fail-Closed 차단하고 죽은 PID stale lease를 회수하며, arm 시 명시 선택한 기존 보유분만 손절 관리한다', async (t) => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'phase0a-p03-'));
  const sharedLeaseDir = join(tmpDir, 'shared-leases');
  const dbPathA = join(tmpDir, 'inst-a.sqlite');
  const dbPathB = join(tmpDir, 'inst-b.sqlite');

  try {
    // 1) DB 경로 기준 기본 leaseDir 스코핑 검증(병렬 테스트 비충돌)
    const dirA = resolveDefaultAccountLeaseDir(dbPathA);
    const dirB = resolveDefaultAccountLeaseDir(dbPathB);
    assert.notEqual(dirA.leaseDir, dirB.leaseDir, '서로 다른 테스트 DB 파일은 기본 leaseDir가 분리되어야 한다');

    const fp = createHash('sha256').update('test-account-fp').digest('hex');
    const alivePids = new Set<number>([41_001, 41_002]);
    const lease1 = new AccountLeaseManager(dbPathA, {
      leaseDir: sharedLeaseDir,
      pid: 41_001,
      instanceId: 'inst-1',
      isProcessAlive: (pid) => alivePids.has(pid),
    });
    const lease2 = new AccountLeaseManager(dbPathB, {
      leaseDir: sharedLeaseDir,
      pid: 41_002,
      instanceId: 'inst-2',
      isProcessAlive: (pid) => alivePids.has(pid),
    });

    try {
      const rec1 = lease1.acquire(fp);
      assert.equal(rec1.pid, 41_001);
      assert.equal(rec1.instanceId, 'inst-1');

      // 살아 있는 PID 41001 점유 중 → PID 41002의 acquire는 409 AccountLeaseConflictError!
      assert.throws(
        () => lease2.acquire(fp),
        (err: unknown) =>
          err instanceof AccountLeaseConflictError &&
          err.status === 409 &&
          err.reasonCode === 'ACCOUNT_LEASE_CONFLICT',
      );

      // PID 41001 비정상 종료(죽은 PID → stale lease) 시뮬레이션 → lease2가 안전하게 회수!
      alivePids.delete(41_001);
      const reclaimed = lease2.acquire(fp);
      assert.equal(reclaimed.pid, 41_002);
      assert.equal(reclaimed.instanceId, 'inst-2');

      // 정상 종료(close) 시 SQLite lease 레코드 즉시 해제
      lease2.close();
      assert.equal(lease2.inspect(fp), null);
      assert.equal(existsSync(join(sharedLeaseDir, 'account-leases.sqlite')), true);
    } finally {
      lease1.close();
      lease2.close();
    }

    // 2) HTTP 서버 통합 검증: 타 살아 있는 프로세스가 계좌 Lease 점유 중일 때 POST /api/kis/order 및 POST /api/autopilot/arm 모두 409 차단!
    const h = createPhase0Harness({
      t,
      dbPath: join(tmpDir, 'http-server.sqlite'),
      leaseDir: sharedLeaseDir,
      initialNow: Date.parse('2026-12-03T10:00:00+09:00'),
    });
    const acct = h.kis.accountFingerprint();
    seedMasterAndBars(h.store, [
      { code: '005930', name: '삼성전자', sector: '반도체' },
      { code: '000660', name: 'SK하이닉스', sector: '반도체' },
      { code: '035420', name: 'NAVER', sector: '인터넷' },
    ]);
    seedPreOpenBaseline(h.store, acct, '2026-12-03', 10_000_000);

    // 현재 process.pid는 실제로 살아 있으므로 다른 instanceId로 lease 파일을 선점하면 살아 있는 타 인스턴스 충돌이 재현됨!
    const foreignHolder = new AccountLeaseManager(dbPathA, {
      leaseDir: sharedLeaseDir,
      pid: process.pid,
      instanceId: 'foreign-live-server-instance',
    });
    foreignHolder.acquire(acct);

    const srv = await h.startHttpServer();
    try {
      const orderConflict = await srv.postJson('/api/kis/order', {
        requestId: randomUUID(),
        code: '005930',
        side: 'buy',
        qty: 1,
        price: 70_000,
      });
      assert.equal(orderConflict.status, 409);
      assert.equal(orderConflict.body.code, 'ACCOUNT_LEASE_CONFLICT');
      assert.equal(h.submittedOrders.length, 0);

      const armConflict = await srv.postJson('/api/autopilot/arm', {});
      assert.equal(armConflict.status, 409);
      assert.equal(armConflict.body.code, 'ACCOUNT_LEASE_CONFLICT');

      // 외부 인스턴스가 정상 종료(release)하면 즉시 가동 및 주문 가능!
      foreignHolder.close();

      // 죽은 PID(999,999,991)가 남긴 stale lease 레코드 직접 기록 → arm 시 자동 회수 검증!
      h.store.accountLease.seedRawLeaseRecord({
        accountFingerprint: acct,
        pid: 999_999_991,
        instanceId: 'crashed-old-server',
        processStartTime: null,
        startedAt: '2026-12-03T00:00:00.000Z',
        heartbeatAt: '2026-12-03T00:01:00.000Z',
      });

      // 3) 기존 보유분 2종목(000660, 035420) 중 000660만 명시 인수(adoptExistingHoldings: ['000660'])하고 035420은 미선택 보호!
      h.mockState.positions = [
        { pdno: '000660', prdt_name: 'SK하이닉스', hldg_qty: '3', ord_psbl_qty: '3', pchs_avg_pric: '100000', prpr: '100000' },
        { pdno: '035420', prdt_name: 'NAVER', hldg_qty: '4', ord_psbl_qty: '4', pchs_avg_pric: '100000', prpr: '100000' },
      ];
      h.mockState.quotes.set('000660', { price: 100_000, upper: 130_000, lower: 70_000, tickSize: 100 });
      h.mockState.quotes.set('035420', { price: 100_000, upper: 130_000, lower: 70_000, tickSize: 100 });
      h.mockState.quotes.set('005930', { price: 70_000, upper: 91_000, lower: 49_000, tickSize: 100 });

      await srv.postJson('/api/autopilot/policy', {
        expectedRevision: 1,
        policy: { useChandelierTrail: false, stopLossPct: 3.5 },
      });

      const armOk = await srv.postJson('/api/autopilot/arm', {
        adoptExistingHoldings: ['000660'],
      });
      assert.equal(armOk.status, 200, '죽은 PID stale lease를 안전 회수하여 arm이 성공해야 한다');
      const posHynix = armOk.body.autopilot.positions.find((p: { code: string }) => p.code === '000660');
      const posNaver = armOk.body.autopilot.positions.find((p: { code: string }) => p.code === '035420');
      assert.equal(posHynix?.managedByAutopilot, true, '명시 선택한 000660은 managedByAutopilot=true여야 한다');
      assert.equal(posNaver?.managedByAutopilot, false, '미선택 기보유 035420은 managedByAutopilot=false(비관리 보호)여야 한다');

      const ws = h.sockets.at(-1)!;
      ws.emit('open');
      ws.acknowledgeAll(armOk.body.autopilot.signalBook.subscribedCodes, CANARY.htsId);
      await new Promise((r) => setTimeout(r, 30));

      // 3-a) 미인수 보유 종목(035420)이 손절선(96,500원) 아래인 90,000원으로 급락해도 자동 손절 매도가 절대 나가면 안 됨!
      h.mockState.quotes.set('035420', { price: 90_000, upper: 130_000, lower: 70_000, tickSize: 100 });
      h.setNow(Date.parse('2026-12-03T10:00:02+09:00'));
      ws.frame(buildWsPriceFrame('035420', 90_000, 20, '100001', '20261203'));
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(
        h.submittedOrders.filter((o) => o.body.PDNO === '035420').length,
        0,
        '미인수 기존 보유 종목(035420)은 손절선 이탈 시에도 자동 손절 매도가 차단되어야 한다',
      );

      // 3-b) 반면 명시 인수한 보유 종목(000660)이 94,000원으로 하락하면 즉시 보호매도 발주!
      h.mockState.quotes.set('000660', { price: 94_000, upper: 130_000, lower: 70_000, tickSize: 100 });
      h.setNow(Date.parse('2026-12-03T10:00:03+09:00'));
      ws.frame(buildWsPriceFrame('000660', 94_000, 25, '100002', '20261203'));
      await new Promise((r) => setTimeout(r, 70));
      const hynixSells = h.submittedOrders.filter((o) => o.body.PDNO === '000660' && o.tr === 'VTTC0011U');
      assert.equal(hynixSells.length, 1, '명시 인수한 보유 종목(000660)은 손절선 이탈 시 보호매도가 집행되어야 한다');

      // 3-c) Autopilot이 가동 중 새로 매수해 진입한 종목(005930)은 자동으로 managedByAutopilot=true로 설정되어 손절 관리됨!
      h.mockState.quotes.set('005930', { price: 74_000, upper: 91_000, lower: 49_000, tickSize: 100 });
      h.setNow(Date.parse('2026-12-03T10:00:05+09:00'));
      ws.frame(buildWsPriceFrame('005930', 74_000, 30, '100004', '20261203'));
      await new Promise((r) => setTimeout(r, 80));
      const samsungBuys = h.submittedOrders.filter((o) => o.body.PDNO === '005930' && o.tr === 'VTTC0012U');
      assert.equal(samsungBuys.length, 1, '신규 돌파 종목(005930) 매수가 집행되어야 한다');

      // 005930 매수 체결 및 잔고 반영 후 대조
      const buyRow = h.mockState.brokerOrders.find((r) => r.pdno === '005930')!;
      buyRow.tot_ccld_qty = buyRow.ord_qty;
      buyRow.rmn_qty = '0';
      h.mockState.positions.push({
        pdno: '005930',
        prdt_name: '삼성전자',
        hldg_qty: buyRow.ord_qty,
        ord_psbl_qty: buyRow.ord_qty,
        pchs_avg_pric: '74000',
        prpr: '74000',
      });
      await srv.postJson('/api/kis/orders', {});
      const snapAfterEntry = (await srv.getJson('/api/autopilot')).body;
      const posSamsung = snapAfterEntry.positions.find((p: { code: string }) => p.code === '005930');
      assert.equal(
        posSamsung?.managedByAutopilot,
        true,
        'Autopilot이 새로 매수해 진입한 종목은 자동으로 managedByAutopilot=true가 되어야 한다',
      );
    } finally {
      foreignHolder.close();
      await srv.closeServer();
      // 서버 종료(close) 시 계좌 Lease가 안전 해제되었는지 확인
      assert.equal(h.store.accountLease.inspect(acct), null);
      h.cleanup();
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 7. [R2-B1] disarm → 기본값(adoptExistingHoldings: []) 재 arm 시 자체 진입·이월 관리 종목 보존
// ============================================================================

test('[R2-B1] Autopilot 신규 매수(005930) + 최초 인수(000660) + 비관리 외부보유(035420) 상태에서 disarm 후 기본값(adoptExistingHoldings: [])으로 재가동해도 005930·000660은 managedByAutopilot=true(손절 정상 발주)로 보존되고 035420만 false(손절 제외)로 유지된다', async (t) => {
  const h = createPhase0Harness({
    t,
    initialNow: Date.parse('2026-12-03T09:50:00+09:00'),
  });
  const acct = h.kis.accountFingerprint();
  seedMasterAndBars(h.store, [
    { code: '005930', name: '삼성전자', sector: '반도체' },
    { code: '000660', name: 'SK하이닉스', sector: '반도체' },
    { code: '035420', name: 'NAVER', sector: '인터넷' },
  ]);
  seedPreOpenBaseline(h.store, acct, '2026-12-03', 10_000_000);

  // 초기 기보유: 000660(인수 예정), 035420(비관리 외부 보유)
  h.mockState.positions = [
    { pdno: '000660', prdt_name: 'SK하이닉스', hldg_qty: '3', ord_psbl_qty: '3', pchs_avg_pric: '100000', prpr: '100000' },
    { pdno: '035420', prdt_name: 'NAVER', hldg_qty: '4', ord_psbl_qty: '4', pchs_avg_pric: '100000', prpr: '100000' },
  ];
  h.mockState.quotes.set('005930', { price: 70_000, upper: 91_000, lower: 49_000, tickSize: 100 });
  h.mockState.quotes.set('000660', { price: 100_000, upper: 130_000, lower: 70_000, tickSize: 100 });
  h.mockState.quotes.set('035420', { price: 100_000, upper: 130_000, lower: 70_000, tickSize: 100 });

  const srv = await h.startHttpServer();
  try {
    await srv.postJson('/api/autopilot/policy', {
      expectedRevision: 1,
      policy: { useChandelierTrail: false, stopLossPct: 3.5 },
    });

    // 1) 최초 arm: 000660만 명시 인수하고 035420은 미인수
    const firstArm = await srv.postJson('/api/autopilot/arm', {
      adoptExistingHoldings: ['000660'],
    });
    assert.equal(firstArm.status, 200);
    const ws1 = h.sockets.at(-1)!;
    ws1.emit('open');
    ws1.acknowledgeAll(firstArm.body.autopilot.signalBook.subscribedCodes, CANARY.htsId);
    await new Promise((r) => setTimeout(r, 30));

    // 2) 가동 중 Autopilot이 005930을 신규 돌파 매수 체결!
    h.mockState.quotes.set('005930', { price: 74_000, upper: 91_000, lower: 49_000, tickSize: 100 });
    h.setNow(Date.parse('2026-12-03T09:50:03+09:00'));
    ws1.frame(buildWsPriceFrame('005930', 74_000, 30, '095002', '20261203'));
    await new Promise((r) => setTimeout(r, 80));
    const entryBuy = h.submittedOrders.filter((o) => o.body.PDNO === '005930' && o.tr === 'VTTC0012U');
    assert.equal(entryBuy.length, 1);

    const buyRow = h.mockState.brokerOrders.find((r) => r.pdno === '005930')!;
    buyRow.tot_ccld_qty = buyRow.ord_qty;
    buyRow.rmn_qty = '0';
    h.mockState.positions.push({
      pdno: '005930',
      prdt_name: '삼성전자',
      hldg_qty: buyRow.ord_qty,
      ord_psbl_qty: buyRow.ord_qty,
      pchs_avg_pric: '74000',
      prpr: '74000',
    });
    await srv.postJson('/api/kis/orders', {});

    // 3) disarm 후 기본값(adoptExistingHoldings: [])으로 재가동!
    await srv.postJson('/api/autopilot/disarm', {});
    h.setNow(Date.parse('2026-12-03T10:00:00+09:00'));
    const reArm = await srv.postJson('/api/autopilot/arm', {
      adoptExistingHoldings: [],
    });
    assert.equal(reArm.status, 200);

    const rePositions = reArm.body.autopilot.positions as Array<{ code: string; managedByAutopilot: boolean }>;
    assert.equal(
      rePositions.find((p) => p.code === '005930')?.managedByAutopilot,
      true,
      'Autopilot이 직접 매수한 005930은 기본값 재가동 후에도 managedByAutopilot=true여야 한다',
    );
    assert.equal(
      rePositions.find((p) => p.code === '000660')?.managedByAutopilot,
      true,
      '이전에 명시 인수한 000660도 기본값 재가동 후 managedByAutopilot=true로 유지되어야 한다',
    );
    assert.equal(
      rePositions.find((p) => p.code === '035420')?.managedByAutopilot,
      false,
      '비관리 외부보유 035420은 여전히 managedByAutopilot=false여야 한다',
    );

    const ws2 = h.sockets.at(-1)!;
    ws2.emit('open');
    ws2.acknowledgeAll(reArm.body.autopilot.signalBook.subscribedCodes, CANARY.htsId);
    await new Promise((r) => setTimeout(r, 30));

    // 4) 3개 종목 모두 손절선 이하로 급락 시: 035420은 매도 0건, 005930·000660은 보호매도 정상 집행!
    h.mockState.quotes.set('035420', { price: 90_000, upper: 130_000, lower: 70_000, tickSize: 100 });
    h.setNow(Date.parse('2026-12-03T10:00:02+09:00'));
    ws2.frame(buildWsPriceFrame('035420', 90_000, 20, '100001', '20261203'));
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(
      h.submittedOrders.filter((o) => o.body.PDNO === '035420' && o.tr === 'VTTC0011U').length,
      0,
      '비관리 외부보유 035420은 손절 발주에서 제외되어야 한다',
    );

    // 005930 (평균 74,000, 손절선 71,410) -> 70,000 하락 시 손절 매도 발주!
    h.mockState.quotes.set('005930', { price: 70_000, upper: 91_000, lower: 49_000, tickSize: 100 });
    h.setNow(Date.parse('2026-12-03T10:00:04+09:00'));
    ws2.frame(buildWsPriceFrame('005930', 70_000, 25, '100003', '20261203'));
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(
      h.submittedOrders.filter((o) => o.body.PDNO === '005930' && o.tr === 'VTTC0011U').length,
      1,
      'Autopilot 자체 진입 종목 005930은 재가동 후에도 손절 보호매도가 집행되어야 한다',
    );

    // 000660 (평균 100,000, 손절선 96,500) -> 94,000 하락 시 손절 매도 발주!
    h.mockState.quotes.set('000660', { price: 94_000, upper: 130_000, lower: 70_000, tickSize: 100 });
    h.setNow(Date.parse('2026-12-03T10:00:06+09:00'));
    ws2.frame(buildWsPriceFrame('000660', 94_000, 25, '100005', '20261203'));
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(
      h.submittedOrders.filter((o) => o.body.PDNO === '000660' && o.tr === 'VTTC0011U').length,
      1,
      '이전 인수 종목 000660도 재가동 후 손절 보호매도가 집행되어야 한다',
    );
  } finally {
    await srv.closeServer();
    h.cleanup();
  }
});

// ============================================================================
// 8. [R2-M1 & M2 & m2 & Nit] 호스트 전역 Lease 디렉터리 · TTL/PID시작시각/인프로세스 레지스트리 · TOCTOU · close 재획득 차단
// ============================================================================

test('[R2-M1·M2·m2·Nit] 프로덕션 기본 leaseDir는 호스트 전역 경로로 통합되어 서로 다른 워크트리/전략 원장 간 409 충돌을 보장하며, 하트비트 TTL·프로세스 시작시각·인프로세스 레지스트리·TOCTOU 방어·close 후 재획득 차단이 동작한다', (t) => {
  void t;
  const tmpDir = mkdtempSync(join(tmpdir(), 'phase0a-r2-lease-'));
  const fakeStateHome = join(tmpDir, 'xdg-state');
  const dirA = join('/srv/checkout-a/.local', 'workspace.sqlite');
  const dirB = join('/srv/checkout-b/.local/trading-ledgers', 'strategy-1.sqlite');

  try {
    // 1) [M1] 프로덕션 환경(비-테스트 env)에서 서로 다른 두 DB 경로가 동일한 호스트 전역 leaseDir로 수렴!
    const prodEnvA = resolveDefaultAccountLeaseDir(dirA, {
      XDG_STATE_HOME: fakeStateHome,
      HOME: join(tmpDir, 'home'),
    });
    const prodEnvB = resolveDefaultAccountLeaseDir(dirB, {
      XDG_STATE_HOME: fakeStateHome,
      HOME: join(tmpDir, 'home'),
    });
    assert.equal(prodEnvA.leaseDir, join(fakeStateHome, 'gon-stock03', 'account-leases'));
    assert.equal(prodEnvB.leaseDir, prodEnvA.leaseDir, '서로 다른 워크트리·전용 원장도 동일한 호스트 전역 leaseDir를 공유해야 한다');

    const fallbackHomeEnv = resolveDefaultAccountLeaseDir(dirA, {
      HOME: join(tmpDir, 'home-fallback'),
    });
    assert.equal(
      fallbackHomeEnv.leaseDir,
      join(tmpDir, 'home-fallback', '.local', 'state', 'gon-stock03', 'account-leases'),
    );

    const fp = createHash('sha256').update('r2-global-account-fp').digest('hex');
    const dbFileA = join(tmpDir, 'dirA', 'workspace.sqlite');
    const dbFileB = join(tmpDir, 'dirB', 'strategy-1.sqlite');
    const globalLeaseDir = prodEnvA.leaseDir;

    // 서로 다른 두 DB 경로(dirA/workspace.sqlite vs dirB/strategy-1.sqlite)가 동일 전역 leaseDir 사용 시 2번째 인스턴스 409 차단!
    // 또한 [M2-(c)] 동일 프로세스(process.pid) 내 살아있는 2개 AccountLeaseManager 인스턴스 간 정상 409 검증!
    let clockMs = Date.parse('2026-12-03T10:00:00.000Z');
    const mgrA = new AccountLeaseManager(dbFileA, {
      leaseDir: globalLeaseDir,
      heartbeatIntervalMs: 1_000,
      now: () => clockMs,
    });
    const mgrB = new AccountLeaseManager(dbFileB, {
      leaseDir: globalLeaseDir,
      heartbeatIntervalMs: 1_000,
      now: () => clockMs,
    });

    try {
      assert.equal(activeLeaseInstances.has(mgrA.instanceId), true);
      assert.equal(activeLeaseInstances.has(mgrB.instanceId), true);
      mgrA.acquire(fp);

      assert.throws(
        () => mgrB.acquire(fp),
        (err: unknown) =>
          err instanceof AccountLeaseConflictError &&
          err.status === 409 &&
          err.reasonCode === 'ACCOUNT_LEASE_CONFLICT',
        '동일 전역 leaseDir 및 동일 프로세스 내 활성 타 인스턴스 점유 시 409 ACCOUNT_LEASE_CONFLICT로 차단되어야 한다',
      );

      // [M2-(a)] 살아있는 PID이나 하트비트 TTL(> 3 * 1,000ms = 3,000ms) 초과 시 stale로 안전 회수!
      clockMs += 2_500; // <= 3,000ms 이내에는 여전히 충돌 차단
      assert.throws(() => mgrB.acquire(fp), AccountLeaseConflictError);

      clockMs += 1_000; // 총 +3,500ms > 3,000ms → TTL 만료 stale 회수 성공!
      const reclaimedByTtl = mgrB.acquire(fp);
      assert.equal(reclaimedByTtl.instanceId, mgrB.instanceId);

      // [M2-(b)] 동일 PID(process.pid)이지만 activeLeaseInstances에 미등록된(이전 죽은 인스턴스/컨테이너 재기동) 레코드는 신선한 하트비트여도 즉시 회수!
      mgrA.seedRawLeaseRecord({
        accountFingerprint: fp,
        pid: process.pid,
        instanceId: 'dead-unregistered-same-pid-instance',
        processStartTime: mgrA.processStartTime,
        startedAt: new Date(clockMs).toISOString(),
        heartbeatAt: new Date(clockMs).toISOString(),
      });
      assert.equal(activeLeaseInstances.has('dead-unregistered-same-pid-instance'), false);
      const reclaimedSamePidDeadInst = mgrA.acquire(fp);
      assert.equal(reclaimedSamePidDeadInst.instanceId, mgrA.instanceId);

      // [M2 프로세스 시작시각 검증] 살아있는 타 PID + 신선한 하트비트여도 processStartTime이 다르면(PID 재사용) stale로 안전 회수!
      if (process.platform === 'linux') {
        assert.match(defaultGetProcessStartTime(process.pid) ?? '', /^\d+$/);
      }
      const mgrPidReuse = new AccountLeaseManager(dbFileB, {
        leaseDir: globalLeaseDir,
        pid: 55_777,
        instanceId: 'pid-reuse-checker',
        isProcessAlive: () => true,
        getProcessStartTime: (pid) => (pid === 55_888 ? '99999999' : '11111111'),
        now: () => clockMs,
      });
      try {
        mgrPidReuse.seedRawLeaseRecord({
          accountFingerprint: fp,
          pid: 55_888,
          instanceId: 'old-boot-holder',
          processStartTime: '22222222', // 현재 PID 55888의 시작시각(99999999)과 불일치 → PID 재사용!
          startedAt: new Date(clockMs).toISOString(),
          heartbeatAt: new Date(clockMs).toISOString(),
        });
        const reclaimedPidReuse = mgrPidReuse.acquire(fp);
        assert.equal(reclaimedPidReuse.instanceId, 'pid-reuse-checker');
      } finally {
        mgrPidReuse.close();
      }

      // account-leases.sqlite 단일 SQLite 원자적 잠금으로 커스텀 .lease.lock 파일 없이 동작 확인!
      const afterSqlAcquire = mgrA.acquire(fp);
      assert.equal(afterSqlAcquire.instanceId, mgrA.instanceId);
      assert.equal(existsSync(join(globalLeaseDir, 'account-leases.sqlite')), true);
      assert.equal(existsSync(join(globalLeaseDir, `${fp}.lease.lock`)), false);
    } finally {
      mgrA.close();
      mgrB.close();
    }

    // [Nit] close() 호출 이후에는 acquire / acquireTransient 재획득이 되살아나지 않고 명시적 에러로 거부됨!
    assert.equal(activeLeaseInstances.has(mgrA.instanceId), false);
    assert.throws(() => mgrA.acquire(fp), /이미 종료\(close\)된 AccountLeaseManager/);
    assert.throws(() => mgrA.acquireTransient(fp), /이미 종료\(close\)된 AccountLeaseManager/);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 9. [R2-M3] rjct_qty 자동 거부 분류 및 잔량 0·취소 증거 미비 unknown의 recovery/inspect -> recovery/confirm 운영자 탈출
// ============================================================================

test('[R2-M3] dailyOrders의 rjct_qty 수량 보존식 일치 시 rejected로 종결하며, 취소·거부 증거 없는 잔량 0 unknown 주문은 recovery/inspect -> recovery/confirm(cancelled/rejected + 사유)으로 안전 종결 후 신규 주문·arm이 정상 재개된다', async (t) => {
  const h = createPhase0Harness({
    t,
    initialNow: Date.parse('2026-12-03T10:15:00+09:00'),
  });
  const acct = h.kis.accountFingerprint();
  seedMasterAndBars(h.store, [{ code: '005930', name: '삼성전자', sector: '반도체' }]);
  seedPreOpenBaseline(h.store, acct, '2026-12-03', 10_000_000);

  const srv = await h.startHttpServer();
  try {
    // 1) [M3-1] 부분체결(2주) 후 잔량(3주) 브로커 거부(rjct_qty='3', rmn_qty='0') → 자동 rejected 종결 및 감사 기록!
    const orderRejRes = await srv.postJson('/api/kis/order', {
      requestId: randomUUID(),
      code: '005930',
      side: 'buy',
      qty: 5,
      price: 70_000,
    });
    assert.equal(orderRejRes.status, 200);
    const rejReqId = orderRejRes.body.order.requestId as string;
    const rejOdno = orderRejRes.body.order.brokerId as string;

    h.mockState.brokerOrders = [
      {
        odno: rejOdno,
        ord_dt: '20261203',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02',
        ord_qty: '5',
        ord_unpr: '70000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '2',
        tot_ccld_amt: '140000',
        rmn_qty: '0',
        cncl_yn: 'N',
        cncl_cfrm_qty: '0',
        rjct_qty: '3',
        ord_gno_brno: '01234',
      },
    ];
    const refreshRej = await srv.postJson('/api/kis/orders', {});
    assert.equal(refreshRej.status, 200);
    const reconciledRej = h.store.findPaperOrder(rejReqId)!;
    assert.equal(reconciledRej.status, 'rejected', '수량 보존식을 만족하는 rjct_qty는 rejected로 종결되어야 한다');
    assert.equal(reconciledRej.filled, 2);
    assert.equal(reconciledRej.rejectedQty, 3);
    assert.match(reconciledRej.message, /부분체결\(2주\) 후 잔량\(3주\) 거부/);

    // 2) [M3-2 & M3-3] 취소·거부 증거가 전혀 없는 잔량 0 부분체결(ord_qty=4, tot_ccld_qty=1, rmn_qty=0, cncl_yn='N')
    h.mockState.brokerOrders = [];
    const orderUnkRes = await srv.postJson('/api/kis/order', {
      requestId: randomUUID(),
      code: '005930',
      side: 'buy',
      qty: 4,
      price: 70_000,
    });
    assert.equal(orderUnkRes.status, 200);
    const unkReqId = orderUnkRes.body.order.requestId as string;
    const unkOdno = orderUnkRes.body.order.brokerId as string;

    h.mockState.brokerOrders = [
      {
        odno: unkOdno,
        ord_dt: '20261203',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02',
        ord_qty: '4',
        ord_unpr: '70000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        tot_ccld_amt: '70000',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '01234',
      },
    ];

    // 대조 실행 → 성급히 cancelled로 닫지 않고 자동 unknown 유지!
    await srv.postJson('/api/kis/orders', {});
    assert.equal(h.store.findPaperOrder(unkReqId)?.status, 'unknown');

    // unknown 상태에서는 신규 수동 주문 및 autopilot.arm 모두 차단됨!
    const blockedNewOrder = await srv.postJson('/api/kis/order', {
      requestId: randomUUID(),
      code: '005930',
      side: 'buy',
      qty: 1,
      price: 70_000,
    });
    assert.equal(blockedNewOrder.status, 400);
    const blockedArm = await srv.postJson('/api/autopilot/arm', {});
    assert.equal(blockedArm.status, 409);
    assert.equal(blockedArm.body.code, 'UNKNOWN_ORDER');

    // 운영자 탈출 경로 1단계: recovery/inspect 조회 노출 확인!
    const inspectRes = await srv.postJson('/api/kis/recovery/inspect', { id: unkReqId });
    assert.equal(inspectRes.status, 200);
    assert.equal(inspectRes.body.manualResolutionRequired, true);
    assert.equal(inspectRes.body.candidates.length, 1);
    const evidenceId = inspectRes.body.evidenceId as string;

    // 사유 메모 없이 resolution만 보내거나, resolution 없이 보내면 Fail-Closed 거부(400)!
    const missingReason = await srv.postJson('/api/kis/recovery/confirm', {
      id: unkReqId,
      evidenceId,
      brokerId: unkOdno,
      organization: '01234',
      confirmed: true,
      resolution: 'cancelled',
    });
    assert.equal(missingReason.status, 400);

    const missingResolution = await srv.postJson('/api/kis/recovery/confirm', {
      id: unkReqId,
      evidenceId,
      brokerId: unkOdno,
      organization: '01234',
      confirmed: true,
    });
    assert.equal(missingResolution.status, 400);

    // 운영자 탈출 경로 2단계: 브로커 앱 대조 결과(cancelled + 사유 메모) 명시해 recovery/confirm 확정!
    const confirmRes = await srv.postJson('/api/kis/recovery/confirm', {
      id: unkReqId,
      evidenceId,
      brokerId: unkOdno,
      organization: '01234',
      confirmed: true,
      resolution: 'cancelled',
      reason: 'KIS 모의 앱에서 1주 체결 후 미체결 3주 취소 완료 직접 확인',
    });
    assert.equal(confirmRes.status, 200);
    assert.equal(confirmRes.body.order.status, 'cancelled');
    assert.equal(confirmRes.body.order.filled, 1);
    assert.equal(confirmRes.body.order.remaining, 0);
    assert.equal(confirmRes.body.order.confirmedCancelQty, 3);

    // 영구 감사 로그(paper_audit)에 recovery-confirm + resolution + reason 기록 확인
    const confirmAudits = h.store
      .paperAudit(unkReqId)
      .filter((a) => a.action === 'recovery-confirm');
    assert.equal(confirmAudits.length, 1);
    assert.equal(confirmAudits[0].recovery?.resolution, 'cancelled');
    assert.match(confirmAudits[0].recovery?.reason ?? '', /KIS 모의 앱/);

    // 종결 직후 후속 신규 수동 주문 및 autopilot.arm 정상 재개 확인!
    h.mockState.brokerOrders = [];
    const resumedOrder = await srv.postJson('/api/kis/order', {
      requestId: randomUUID(),
      code: '005930',
      side: 'buy',
      qty: 1,
      price: 70_000,
    });
    assert.equal(resumedOrder.status, 200);
    assert.equal(resumedOrder.body.order.status, 'accepted');
    h.mockState.brokerOrders[0].tot_ccld_qty = '1';
    h.mockState.brokerOrders[0].rmn_qty = '0';

    const resumedArm = await srv.postJson('/api/autopilot/arm', {});
    assert.equal(resumedArm.status, 200);
    assert.equal(resumedArm.body.autopilot.armed, true);
  } finally {
    await srv.closeServer();
    h.cleanup();
  }
});

// ============================================================================
// 10. [R2-m1 & m3] reconcile_contradiction 재시작 영속 중복 억제 및 rotateSettledPaperOrders 장애 격리
// ============================================================================

test('[R2-m1·m3] reconcile_contradiction 경보는 서버 재시작 후에도 동일 브로커 서명에 대해 중복 폭주하지 않으며, rotateSettledPaperOrders 중 DB UNIQUE 충돌이 발생해도 보호매도와 주문 경로를 차단하지 않는다', async (t) => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'phase0a-r2-m1m3-'));
  const dbPath = join(tmpDir, 'ledger.sqlite');

  try {
    // 1) [m1] 서버 1차 기동: 체결 종결된 주문에 사후 모순 응답 발생 → 1회 기록
    const reqId = 'req-restart-contradiction-1';
    const h1 = createPhase0Harness({
      t,
      dbPath,
      initialNow: Date.parse('2026-12-03T10:30:00+09:00'),
    });
    const paper1 = new PaperBroker(h1.store, h1.kis);
    try {
      const sub = await paper1.submit({
        requestId: reqId,
        code: '005930',
        side: 'buy',
        qty: 2,
        price: 70_000,
      });
      const odno = sub.brokerId!;
      h1.mockState.brokerOrders = [
        {
          odno,
          ord_dt: '20261203',
          pdno: '005930',
          prdt_name: '삼성전자',
          sll_buy_dvsn_cd: '02',
          ord_qty: '2',
          ord_unpr: '70000',
          ord_dvsn_cd: '00',
          tot_ccld_qty: '2',
          tot_ccld_amt: '140000',
          rmn_qty: '0',
          cncl_yn: 'N',
          ord_gno_brno: '01234',
        },
      ];
      assert.equal((await paper1.refresh(true)).orders[0]!.status, 'filled');

      // 사후 모순(tot_ccld_qty='1', cncl_yn='Y', cncl_cfrm_qty='1') 주입 → 1차 기록
      h1.mockState.brokerOrders[0].tot_ccld_qty = '1';
      h1.mockState.brokerOrders[0].cncl_yn = 'Y';
      h1.mockState.brokerOrders[0].cncl_cfrm_qty = '1';
      await paper1.refresh(true);
      assert.equal(
        h1.store.paperAudit(reqId).filter((a) => a.action === 'reconcile_contradiction').length,
        1,
      );
    } finally {
      h1.cleanup();
    }

    // 서버 재시작(새 Store + 새 PaperBroker 인스턴스, 인메모리 Map 완전 초기화!) 후 동일 모순 응답 재조회 → 중복 폭주 0건!
    const h2 = createPhase0Harness({
      t,
      dbPath,
      initialNow: Date.parse('2026-12-03T10:35:00+09:00'),
    });
    const paper2 = new PaperBroker(h2.store, h2.kis);
    try {
      const persistedOrder = h2.store.findPaperOrder(reqId)!;
      h2.mockState.brokerOrders = [
        {
          odno: persistedOrder.brokerId!,
          ord_dt: '20261203',
          pdno: '005930',
          prdt_name: '삼성전자',
          sll_buy_dvsn_cd: '02',
          ord_qty: '2',
          ord_unpr: '70000',
          ord_dvsn_cd: '00',
          tot_ccld_qty: '1',
          tot_ccld_amt: '140000',
          rmn_qty: '0',
          cncl_yn: 'Y',
          cncl_cfrm_qty: '1',
          ord_gno_brno: '01234',
        },
      ];
      await paper2.refresh(true);
      assert.equal(
        h2.store.paperAudit(reqId).filter((a) => a.action === 'reconcile_contradiction').length,
        1,
        '서버 재시작 후에도 동일 모순 서명에 대해 중복 reconcile_contradiction 감사가 쌓이면 안 된다',
      );

      // 반면 전혀 다른 새로운 모순 서명(tot_ccld_qty='0', cncl_cfrm_qty='2')으로 바뀌면 그때는 신규 1건 기록!
      h2.mockState.brokerOrders[0].tot_ccld_qty = '0';
      h2.mockState.brokerOrders[0].cncl_cfrm_qty = '2';
      await paper2.refresh(true);
      assert.equal(
        h2.store.paperAudit(reqId).filter((a) => a.action === 'reconcile_contradiction').length,
        2,
      );

      // 2) [m3] 수동 DB 편집 등으로 paper_orders와 paper_orders_archive에 동일 전일 종결 request_id가 동시 존재해
      //    회전 시 UNIQUE 제약 충돌이 터져도 예외를 격리하고 보호매도·수동 주문이 정상 집행됨!
      h2.mockState.brokerOrders = [];
      const acct2 = h2.kis.accountFingerprint();
      seedMasterAndBars(h2.store, [
        { code: '005930', name: '삼성전자', sector: '반도체' },
        { code: '000660', name: 'SK하이닉스', sector: '반도체' },
      ]);
      seedPreOpenBaseline(h2.store, acct2, '2026-12-03', 10_000_000);

      const corruptDupId = 'dup-archive-collision-id';
      const corruptOrderBody = JSON.stringify({
        requestId: corruptDupId,
        code: '069500',
        side: 'buy',
        qty: 1,
        price: 35_000,
        createdAt: '2026-12-01T01:00:00.000Z',
        tradeDate: '20261201',
        status: 'rejected',
        filled: 0,
        remaining: 1,
        notSent: true,
        message: '전일 거절',
      });
      h2.store['db']
        .prepare('INSERT INTO paper_orders (request_id, body) VALUES (?, ?)')
        .run(corruptDupId, corruptOrderBody);
      h2.store['db']
        .prepare('INSERT INTO paper_orders_archive (request_id, body, archived_at) VALUES (?, ?, ?)')
        .run(corruptDupId, corruptOrderBody, '2026-12-02T00:00:00.000Z');

      // 직접 회전 호출 시 예외 throw 없이 0 반환 + 경보 이벤트 생성!
      assert.equal(h2.store.rotateSettledPaperOrders('20261203'), 0);
      assert.equal(
        h2.store.read().events.some((e) => e.title.includes('아카이브 회전 예외 격리')),
        true,
      );

      // 그 상태에서도 자율운용 가동 및 보호매도(protective_exit)가 회전 오류에 막히지 않고 정상 발주!
      h2.mockState.positions = [
        { pdno: '000660', prdt_name: 'SK하이닉스', hldg_qty: '2', ord_psbl_qty: '2', pchs_avg_pric: '100000', prpr: '94000' },
      ];
      h2.mockState.quotes.set('000660', { price: 94_000, upper: 130_000, lower: 70_000, tickSize: 100 });
      const rt2 = new Realtime(h2.store, paper2, { ...h2.rtConfig, htsId: '' }, h2.connect, h2.now);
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
        ap2.updatePolicy({ expectedRevision: 1, policy: { useChandelierTrail: false, stopLossPct: 3.5 } });
        await ap2.arm({ adoptExistingHoldings: ['000660'] });
        await ap2.runDefensePollOnce();
        await ap2.flushQueue();
        assert.equal(
          h2.submittedOrders.filter((o) => o.body.PDNO === '000660' && o.tr === 'VTTC0011U').length,
          1,
          '아카이브 회전 예외가 있어도 보호매도는 절대 차단되지 않고 정상 발주되어야 한다',
        );
      } finally {
        ap2.close();
        rt2.stop(true);
      }
    } finally {
      h2.cleanup();
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 11. [R3-B1] 전량 청산 완료 후 외부 수동 재매수를 과거 매수 claim만으로 자동 손절 인수하지 않도록 보호
// ============================================================================

test('[R3-B1] Autopilot 매수 포지션은 청산 전 disarm -> 재 arm 시 managedByAutopilot=true가 유지되나(Case A), 전량 청산(보유 0 동기화) 완료 후 사용자가 외부/수동 재매수한 동일 종목은 기본값 재 arm 시 managedByAutopilot=false로 보호된다(Case B)', async (t) => {
  const h = createPhase0Harness({
    t,
    initialNow: Date.parse('2026-12-03T09:30:00+09:00'),
  });
  const acct = h.kis.accountFingerprint();
  seedMasterAndBars(h.store, [{ code: '005930', name: '삼성전자', sector: '반도체' }]);
  seedPreOpenBaseline(h.store, acct, '2026-12-03', 10_000_000);
  h.mockState.quotes.set('005930', { price: 70_000, upper: 91_000, lower: 49_000, tickSize: 100 });

  const srv = await h.startHttpServer();
  try {
    await srv.postJson('/api/autopilot/policy', {
      expectedRevision: 1,
      policy: { useChandelierTrail: false, stopLossPct: 3.5 },
    });

    // 1) 최초 arm 및 Autopilot 005930 신규 매수 체결
    const arm1 = await srv.postJson('/api/autopilot/arm', {});
    assert.equal(arm1.status, 200);
    const ws1 = h.sockets.at(-1)!;
    ws1.emit('open');
    ws1.acknowledgeAll(arm1.body.autopilot.signalBook.subscribedCodes, CANARY.htsId);
    await new Promise((r) => setTimeout(r, 30));

    h.mockState.quotes.set('005930', { price: 74_000, upper: 91_000, lower: 49_000, tickSize: 100 });
    h.setNow(Date.parse('2026-12-03T09:30:03+09:00'));
    ws1.frame(buildWsPriceFrame('005930', 74_000, 30, '093002', '20261203'));
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(h.submittedOrders.filter((o) => o.body.PDNO === '005930' && o.tr === 'VTTC0012U').length, 1);

    const buyRow = h.mockState.brokerOrders.find((r) => r.pdno === '005930')!;
    buyRow.tot_ccld_qty = buyRow.ord_qty;
    buyRow.rmn_qty = '0';
    h.mockState.positions = [
      {
        pdno: '005930',
        prdt_name: '삼성전자',
        hldg_qty: buyRow.ord_qty,
        ord_psbl_qty: buyRow.ord_qty,
        pchs_avg_pric: '74000',
        prpr: '74000',
      },
    ];
    await srv.postJson('/api/kis/orders', {});

    // [Case A] 청산되지 않은 상태에서 disarm -> 기본값(adoptExistingHoldings: []) 재 arm -> managedByAutopilot=true 유지 및 손절 정상 발주!
    await srv.postJson('/api/autopilot/disarm', {});
    h.setNow(Date.parse('2026-12-03T09:40:00+09:00'));
    const armCaseA = await srv.postJson('/api/autopilot/arm', { adoptExistingHoldings: [] });
    assert.equal(armCaseA.status, 200);
    const posCaseA = armCaseA.body.autopilot.positions.find((p: { code: string }) => p.code === '005930');
    assert.equal(posCaseA?.managedByAutopilot, true, 'Case A: 미청산 기존 관리 포지션은 기본값 재가동 시 true로 보존되어야 한다');

    const ws2 = h.sockets.at(-1)!;
    ws2.emit('open');
    ws2.acknowledgeAll(armCaseA.body.autopilot.signalBook.subscribedCodes, CANARY.htsId);
    await new Promise((r) => setTimeout(r, 30));

    // 가격 급락(70,000원 < 손절선 71,410원) 시 보호매도 발주 및 전량 청산 체결(계좌 보유 0 동기화)!
    h.mockState.quotes.set('005930', { price: 70_000, upper: 91_000, lower: 49_000, tickSize: 100 });
    h.setNow(Date.parse('2026-12-03T09:40:04+09:00'));
    ws2.frame(buildWsPriceFrame('005930', 70_000, 25, '094003', '20261203'));
    await new Promise((r) => setTimeout(r, 70));
    const caseASells = h.submittedOrders.filter((o) => o.body.PDNO === '005930' && o.tr === 'VTTC0011U');
    assert.equal(caseASells.length, 1, 'Case A: 관리 포지션은 손절 보호매도가 집행되어야 한다');

    const sellRow = h.mockState.brokerOrders.find((r) => r.pdno === '005930' && r.sll_buy_dvsn_cd === '01')!;
    sellRow.tot_ccld_qty = sellRow.ord_qty;
    sellRow.tot_ccld_amt = String(Number(sellRow.ord_qty) * 70_000);
    sellRow.rmn_qty = '0';
    const remainingAfterFirstSell = Number(buyRow.ord_qty) - Number(sellRow.ord_qty);
    if (remainingAfterFirstSell > 0) {
      // 시장가 상한가 기준 1회 주문금액 한도로 분할 매도된 잔여 수량까지 실제 2차 보호매도로 전량 청산 완료
      h.mockState.positions = [
        {
          pdno: '005930',
          prdt_name: '삼성전자',
          hldg_qty: String(remainingAfterFirstSell),
          ord_psbl_qty: String(remainingAfterFirstSell),
          pchs_avg_pric: '74000',
          prpr: '70_000'.replace('_', ''),
        },
      ];
      await srv.postJson('/api/kis/orders', {});
      h.setNow(Date.parse('2026-12-03T09:41:10+09:00'));
      ws2.frame(buildWsPriceFrame('005930', 70_000, 55, '094109', '20261203'));
      await new Promise((r) => setTimeout(r, 80));
      const allSells = h.mockState.brokerOrders.filter(
        (r) => r.pdno === '005930' && r.sll_buy_dvsn_cd === '01',
      );
      assert.equal(allSells.length, 2, '잔여 수량에 대한 2차 손절 보호매도가 발주되어야 한다');
      const secondSellRow = allSells.at(-1)!;
      secondSellRow.tot_ccld_qty = secondSellRow.ord_qty;
      secondSellRow.tot_ccld_amt = String(Number(secondSellRow.ord_qty) * 70_000);
      secondSellRow.rmn_qty = '0';
    }
    h.mockState.positions = []; // 전량 청산 완료 (보유 수량 0)!
    await srv.postJson('/api/kis/orders', {});
    assert.equal(h.store.autopilotPositions(acct).length, 0, '전량 청산 완료 시 autopilot_positions에서 제거되어야 한다');

    // [Case B] disarm -> 사용자가 외부/수동으로 동일 종목(005930) 신규 매수 보유 -> 기본값(adoptExistingHoldings: [])으로 재 arm!
    await srv.postJson('/api/autopilot/disarm', {});
    h.mockState.positions = [
      {
        pdno: '005930',
        prdt_name: '삼성전자',
        hldg_qty: '5',
        ord_psbl_qty: '5',
        pchs_avg_pric: '72000',
        prpr: '72000',
      },
    ];
    h.mockState.quotes.set('005930', { price: 72_000, upper: 91_000, lower: 49_000, tickSize: 100 });
    h.setNow(Date.parse('2026-12-03T10:10:00+09:00'));

    const armCaseB = await srv.postJson('/api/autopilot/arm', { adoptExistingHoldings: [] });
    assert.equal(armCaseB.status, 200);
    const posCaseB = armCaseB.body.autopilot.positions.find((p: { code: string }) => p.code === '005930');
    assert.equal(
      posCaseB?.managedByAutopilot,
      false,
      'Case B: 전량 청산 완료 후 외부에서 새로 매수한 동일 종목은 과거 매수 claim이 있어도 managedByAutopilot=false여야 한다',
    );

    const ws3 = h.sockets.at(-1)!;
    ws3.emit('open');
    ws3.acknowledgeAll(armCaseB.body.autopilot.signalBook.subscribedCodes, CANARY.htsId);
    await new Promise((r) => setTimeout(r, 30));

    // 손절선(69,480원) 아래인 65,000원으로 급락해도 자동 손절 매도가 절대 발주되면 안 됨!
    const sellsBeforeDrop = h.submittedOrders.filter((o) => o.body.PDNO === '005930' && o.tr === 'VTTC0011U').length;
    h.mockState.quotes.set('005930', { price: 65_000, upper: 91_000, lower: 49_000, tickSize: 100 });
    h.setNow(Date.parse('2026-12-03T10:10:05+09:00'));
    ws3.frame(buildWsPriceFrame('005930', 65_000, 40, '101004', '20261203'));
    await new Promise((r) => setTimeout(r, 70));
    const sellsAfterDrop = h.submittedOrders.filter((o) => o.body.PDNO === '005930' && o.tr === 'VTTC0011U').length;
    assert.equal(
      sellsAfterDrop,
      sellsBeforeDrop,
      'Case B: 전량 청산 후 외부 수동 재매수 종목은 가격 급락 시에도 자동 손절에서 완전히 보호되어야 한다',
    );
  } finally {
    await srv.closeServer();
    h.cleanup();
  }
});

// ============================================================================
// 12. [R3-B2 & M1] recovery/confirm 수동 종결 4조건 엄격화 및 부분체결(filled/fillAmount) 보존
// ============================================================================

test('[R3-B2·M1] recovery/confirm 수동 종결은 (a) numberlessUnknown 우회 거부, (b) 브로커 행 부재 거부, (c) remaining>0 거부, (d) 취소/거부 근거 모순 거부, (e) 부분체결(filled=1, fillAmount=70000) 보존을 모두 보장한다', async (t) => {
  const h = createPhase0Harness({
    t,
    initialNow: Date.parse('2026-12-03T10:20:00+09:00'),
  });
  const srv = await h.startHttpServer();
  try {
    // (a) brokerId 없는 numberlessUnknown 주문은 resolution 지정 수동 종결을 원천 거부해야 함!
    const numberlessId = randomUUID();
    h.store.savePaper({
      requestId: numberlessId,
      code: '005930',
      side: 'buy',
      qty: 2,
      price: 70_000,
      createdAt: '2026-12-03T01:00:00.000Z',
      tradeDate: '20261203',
      status: 'unknown',
      filled: 0,
      remaining: 2,
      message: '응답 불명(주문번호 미수신)',
    });
    h.mockState.brokerOrders = [];
    const inspNumberless = await srv.postJson('/api/kis/recovery/inspect', { id: numberlessId });
    assert.equal(inspNumberless.status, 200);
    assert.equal(inspNumberless.body.manualResolutionRequired, false);

    const bypassNumberless = await srv.postJson('/api/kis/recovery/confirm', {
      id: numberlessId,
      evidenceId: inspNumberless.body.evidenceId,
      brokerId: '99901',
      organization: '01234',
      confirmed: true,
      resolution: 'cancelled',
      reason: '수동 우회 시도',
    });
    assert.equal(bypassNumberless.status, 400);
    assert.match(bypassNumberless.body.error, /주문번호\(brokerId\)가 없는/);
    assert.equal(h.store.findPaperOrder(numberlessId)?.status, 'unknown');

    // (b) brokerId 존재 + 브로커 행 부재(dailyOrders=[]) 시 manualResolutionRequired=false 및 confirm 거부!
    const missingBrokerRowId = randomUUID();
    h.store.savePaper({
      requestId: missingBrokerRowId,
      code: '005930',
      side: 'buy',
      qty: 2,
      price: 70_000,
      createdAt: '2026-12-03T01:01:00.000Z',
      tradeDate: '20261203',
      status: 'unknown',
      brokerId: '88801',
      organization: '01234',
      filled: 0,
      remaining: 2,
      message: '브로커 행 부재 불명',
    });
    h.mockState.brokerOrders = [];
    const inspMissing = await srv.postJson('/api/kis/recovery/inspect', { id: missingBrokerRowId });
    assert.equal(inspMissing.status, 200);
    assert.equal(inspMissing.body.manualResolutionRequired, false);
    assert.equal(inspMissing.body.candidates.length, 0);

    const confirmMissing = await srv.postJson('/api/kis/recovery/confirm', {
      id: missingBrokerRowId,
      evidenceId: inspMissing.body.evidenceId,
      brokerId: '88801',
      organization: '01234',
      confirmed: true,
      resolution: 'cancelled',
      reason: '브로커 행 부재 상태에서 강제 종결 시도',
    });
    assert.equal(confirmMissing.status, 400);
    assert.equal(h.store.findPaperOrder(missingBrokerRowId)?.status, 'unknown');

    // (c) brokerId 존재 + remaining > 0 상태에서 수동 종결 거부!
    const openRemainingId = randomUUID();
    h.store.savePaper({
      requestId: openRemainingId,
      code: '005930',
      side: 'buy',
      qty: 3,
      price: 70_000,
      createdAt: '2026-12-03T01:02:00.000Z',
      tradeDate: '20261203',
      status: 'unknown',
      brokerId: '88802',
      organization: '01234',
      filled: 1,
      remaining: 2,
      message: '미체결 잔량 존재 불명',
    });
    h.mockState.brokerOrders = [
      {
        odno: '88802',
        ord_dt: '20261203',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02',
        ord_qty: '3',
        ord_unpr: '70000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        tot_ccld_amt: '70000',
        rmn_qty: '2',
        cncl_yn: 'N',
        ord_gno_brno: '01234',
      },
    ];
    const inspRem = await srv.postJson('/api/kis/recovery/inspect', { id: openRemainingId });
    assert.equal(inspRem.status, 200);
    assert.equal(inspRem.body.manualResolutionRequired, false);

    const confirmRem = await srv.postJson('/api/kis/recovery/confirm', {
      id: openRemainingId,
      evidenceId: inspRem.body.evidenceId,
      brokerId: '88802',
      organization: '01234',
      confirmed: true,
      resolution: 'cancelled',
      reason: '잔량 양수인데 수동 종결 시도',
    });
    assert.equal(confirmRem.status, 400);
    assert.equal(h.store.findPaperOrder(openRemainingId)?.status, 'unknown');

    // (d) 확정 취소 근거(confirmedCancelQty=2, rejectedQty=0)가 있는 행에 반대 상태(rejected) 요청 시 거부,
    //     확정 거부 근거(rejectedQty=2, confirmedCancelQty=0)가 있는 행에 반대 상태(cancelled) 요청 시 거부!
    const contradictCancelId = randomUUID();
    h.store.savePaper({
      requestId: contradictCancelId,
      code: '005930',
      side: 'buy',
      qty: 3,
      price: 70_000,
      createdAt: '2026-12-03T01:03:00.000Z',
      tradeDate: '20261203',
      status: 'unknown',
      brokerId: '88803',
      organization: '01234',
      filled: 0,
      remaining: 3,
      message: '취소 근거 보유 불명',
    });
    h.mockState.brokerOrders = [
      {
        odno: '88803',
        ord_dt: '20261203',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02',
        ord_qty: '3',
        ord_unpr: '70000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        tot_ccld_amt: '70000',
        rmn_qty: '0',
        cncl_yn: 'Y',
        cncl_cfrm_qty: '2',
        rjct_qty: '0',
        ord_gno_brno: '01234',
      },
    ];
    const inspCancelEv = await srv.postJson('/api/kis/recovery/inspect', { id: contradictCancelId });
    assert.equal(inspCancelEv.status, 200);
    assert.equal(inspCancelEv.body.manualResolutionRequired, false);

    const wrongRejected = await srv.postJson('/api/kis/recovery/confirm', {
      id: contradictCancelId,
      evidenceId: inspCancelEv.body.evidenceId,
      brokerId: '88803',
      organization: '01234',
      confirmed: true,
      resolution: 'rejected',
      reason: '취소 근거를 무시하고 거부로 종결 시도',
    });
    assert.equal(wrongRejected.status, 400);
    assert.match(wrongRejected.body.error, /취소 확인 근거/);

    h.mockState.brokerOrders = [
      {
        odno: '88803',
        ord_dt: '20261203',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02',
        ord_qty: '3',
        ord_unpr: '70000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        tot_ccld_amt: '70000',
        rmn_qty: '0',
        cncl_yn: 'N',
        cncl_cfrm_qty: '0',
        rjct_qty: '2',
        ord_gno_brno: '01234',
      },
    ];
    const inspRejEv = await srv.postJson('/api/kis/recovery/inspect', { id: contradictCancelId });
    const wrongCancelled = await srv.postJson('/api/kis/recovery/confirm', {
      id: contradictCancelId,
      evidenceId: inspRejEv.body.evidenceId,
      brokerId: '88803',
      organization: '01234',
      confirmed: true,
      resolution: 'cancelled',
      reason: '거부 근거를 무시하고 취소로 종결 시도',
    });
    assert.equal(wrongCancelled.status, 400);
    assert.match(wrongCancelled.body.error, /거부 수량 근거/);

    // (e) 부분체결(filled=1, fillAmount=70000, remaining=0, 취소·거부 증거 미비) 주문의
    //     선행 refresh 없이도 inspect 응답과 confirm 저장 결과 모두 filled=1, fillAmount=70000을 온전히 보존!
    const partialUnkId = randomUUID();
    h.store.savePaper({
      requestId: partialUnkId,
      code: '005930',
      side: 'buy',
      qty: 4,
      price: 70_000,
      createdAt: '2026-12-03T01:04:00.000Z',
      tradeDate: '20261203',
      status: 'unknown',
      brokerId: '88805',
      organization: '01234',
      filled: 0, // 아직 로컬에는 부분체결 반영 전
      remaining: 4,
      message: '취소 검증 후 불명 전환',
    });
    h.mockState.brokerOrders = [
      {
        odno: '88805',
        ord_dt: '20261203',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02',
        ord_qty: '4',
        ord_unpr: '70000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        tot_ccld_amt: '70000',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '01234',
      },
    ];

    const inspPartial = await srv.postJson('/api/kis/recovery/inspect', { id: partialUnkId });
    assert.equal(inspPartial.status, 200);
    assert.equal(inspPartial.body.manualResolutionRequired, true);
    assert.equal(inspPartial.body.order.filled, 1, 'inspect 응답의 order에도 최신 부분체결 수량(1)이 보존되어야 한다');
    assert.equal(inspPartial.body.order.fillAmount, 70_000, 'inspect 응답의 order에도 최신 체결총액(70000)이 보존되어야 한다');
    assert.equal(inspPartial.body.order.remaining, 0);
    assert.equal(inspPartial.body.candidates[0].filled, 1);
    assert.equal(inspPartial.body.candidates[0].fillAmount, 70_000);

    const confirmPartial = await srv.postJson('/api/kis/recovery/confirm', {
      id: partialUnkId,
      evidenceId: inspPartial.body.evidenceId,
      brokerId: '88805',
      organization: '01234',
      confirmed: true,
      resolution: 'cancelled',
      reason: 'KIS 모의 앱에서 1주(70,000원) 체결 및 잔량 3주 취소 확정 확인',
    });
    assert.equal(confirmPartial.status, 200);
    assert.equal(confirmPartial.body.order.status, 'cancelled');
    assert.equal(confirmPartial.body.order.filled, 1);
    assert.equal(confirmPartial.body.order.fillAmount, 70_000);
    assert.equal(confirmPartial.body.order.remaining, 0);
    assert.equal(confirmPartial.body.order.confirmedCancelQty, 3);

    const savedPartial = h.store.findPaperOrder(partialUnkId)!;
    assert.equal(savedPartial.status, 'cancelled');
    assert.equal(savedPartial.filled, 1);
    assert.equal(savedPartial.fillAmount, 70_000);
    assert.equal(savedPartial.remaining, 0);
    assert.equal(savedPartial.confirmedCancelQty, 3);
  } finally {
    await srv.closeServer();
    h.cleanup();
  }
});

// ============================================================================
// 13. [R3-M2] KIS 주문 수량 합계 초과·불일치 모순 시 필드 삭제/오분류 금지 (Fail-Closed unknown)
// ============================================================================

test('[R3-M2] KIS 응답에서 체결+취소+거부+잔량 합계가 주문 수량을 초과하거나 불일치하면 필드를 undefined로 뭉개지 않고 quantityInconsistent=true 및 unknown으로 Fail-Closed 유지한다', async (t) => {
  const h = createPhase0Harness({
    t,
    initialNow: Date.parse('2026-12-03T10:40:00+09:00'),
  });
  const paper = new PaperBroker(h.store, h.kis);
  try {
    const cases: Array<{
      label: string;
      qty: number;
      rowOverride: Partial<(typeof h.mockState.brokerOrders)[number]>;
    }> = [
      {
        label: 'cncl_cfrm_qty 초과 + cncl_yn=Y (cancelled 오분류 차단)',
        qty: 5,
        rowOverride: {
          ord_qty: '5',
          tot_ccld_qty: '2',
          tot_ccld_amt: '140000',
          rmn_qty: '0',
          cncl_yn: 'Y',
          cncl_cfrm_qty: '4', // 2 + 4 = 6 > 5!
        },
      },
      {
        label: 'cncl_cfrm_qty + rjct_qty 합산 초과 (cancelled/rejected 오분류 차단)',
        qty: 5,
        rowOverride: {
          ord_qty: '5',
          tot_ccld_qty: '2',
          tot_ccld_amt: '140000',
          rmn_qty: '0',
          cncl_yn: 'N',
          cncl_cfrm_qty: '3',
          rjct_qty: '3', // 2 + 3 + 3 = 8 > 5!
        },
      },
      {
        label: '전량 체결(5주) + rjct_qty=1 초과 (filled 오분류 차단)',
        qty: 5,
        rowOverride: {
          ord_qty: '5',
          tot_ccld_qty: '5',
          tot_ccld_amt: '350000',
          rmn_qty: '0',
          cncl_yn: 'N',
          rjct_qty: '1', // 5 + 1 = 6 > 5!
        },
      },
      {
        label: '잔량 0 부분체결에서 cncl_cfrm_qty 과소 불일치(1+1 != 5)',
        qty: 5,
        rowOverride: {
          ord_qty: '5',
          tot_ccld_qty: '1',
          tot_ccld_amt: '70000',
          rmn_qty: '0',
          cncl_yn: 'Y',
          cncl_cfrm_qty: '1', // 1 + 1 = 2 != 5!
        },
      },
    ];

    for (let idx = 0; idx < cases.length; idx++) {
      const c = cases[idx]!;
      const reqId = randomUUID();
      const odno = String(77001 + idx);
      h.store.savePaper({
        requestId: reqId,
        code: '005930',
        side: 'buy',
        qty: c.qty,
        price: 70_000,
        createdAt: '2026-12-03T01:10:00.000Z',
        tradeDate: '20261203',
        status: 'accepted',
        brokerId: odno,
        organization: '01234',
        filled: 0,
        remaining: c.qty,
        message: '접수',
      });
      h.mockState.brokerOrders = [
        {
          odno,
          ord_dt: '20261203',
          pdno: '005930',
          prdt_name: '삼성전자',
          sll_buy_dvsn_cd: '02',
          ord_qty: String(c.qty),
          ord_unpr: '70000',
          ord_dvsn_cd: '00',
          tot_ccld_qty: '0',
          rmn_qty: '0',
          cncl_yn: 'N',
          ord_gno_brno: '01234',
          ...c.rowOverride,
        },
      ];

      const refreshed = await paper.refresh(true);
      const parsedBrokerRow = refreshed.brokerOrders.find((r) => r.brokerId === odno)!;
      assert.equal(parsedBrokerRow.quantityInconsistent, true, `${c.label}: quantityInconsistent=true여야 한다`);
      if (c.rowOverride.cncl_cfrm_qty !== undefined) {
        assert.equal(
          parsedBrokerRow.confirmedCancelQty,
          Number(c.rowOverride.cncl_cfrm_qty),
          `${c.label}: confirmedCancelQty 원시값이 undefined로 삭제되면 안 된다`,
        );
      }
      if (c.rowOverride.rjct_qty !== undefined) {
        assert.equal(
          parsedBrokerRow.rejectedQty,
          Number(c.rowOverride.rjct_qty),
          `${c.label}: rejectedQty 원시값이 undefined로 삭제되면 안 된다`,
        );
      }

      const saved = h.store.findPaperOrder(reqId)!;
      assert.equal(saved.status, 'unknown', `${c.label}: cancelled/rejected/filled로 오분류되지 않고 unknown이어야 한다`);
      assert.match(saved.message, /수량 합계 불일치·모순/);
      // 다음 케이스를 위해 종결 전 정리
      h.store['db'].prepare('DELETE FROM paper_orders WHERE request_id = ?').run(reqId);
    }
  } finally {
    h.cleanup();
  }
});

// ============================================================================
// 14. [R3-M3 & M4] os.tmpdir() 운영 DB 호스트 전역 Lease 통합 및 account-leases.sqlite BEGIN IMMEDIATE 원자성
// ============================================================================

test('[R3-M3·M4] 비-테스트 운영 환경(NODE_ENV!==test)에서는 os.tmpdir() 하위 서로 다른 두 DB 경로도 기본 규칙만으로 동일한 호스트 전역 account-leases.sqlite에 수렴해 다중 프로세스 동시 획득 시 정확히 1개만 성공하고 나머지는 409 충돌로 차단된다', async (t) => {
  void t;
  const tmpDir = mkdtempSync(join(tmpdir(), 'phase0a-r3-sqlite-lease-'));
  const fakeXdgState = join(tmpDir, 'host-xdg-state');
  const tmpProdDbA = join(tmpdir(), `prod-tmp-db-a-${randomUUID()}.sqlite`);
  const tmpProdDbB = join(tmpdir(), `prod-tmp-db-b-${randomUUID()}.sqlite`);
  const prodEnv: NodeJS.ProcessEnv = {
    XDG_STATE_HOME: fakeXdgState,
    HOME: join(tmpDir, 'host-home'),
  };

  try {
    // (a) os.tmpdir() 하위 DB 경로라도 비-테스트 러너 환경에서는 호스트 전역 경로로 동일 수렴!
    const resolvedTmpA = resolveDefaultAccountLeaseDir(tmpProdDbA, prodEnv);
    const resolvedTmpB = resolveDefaultAccountLeaseDir(tmpProdDbB, prodEnv);
    const expectedGlobalDir = join(fakeXdgState, 'gon-stock03', 'account-leases');
    assert.equal(resolvedTmpA.leaseDir, expectedGlobalDir);
    assert.equal(resolvedTmpB.leaseDir, expectedGlobalDir);

    const fp = createHash('sha256').update('r3-tmpdir-global-lease').digest('hex');
    let clockMs = Date.parse('2026-12-03T11:00:00.000Z');

    // leaseDir 명시 주입 없이 기본 규칙(env=prodEnv)만으로 생성한 두 AccountLeaseManager가 동일 account-leases.sqlite에서 충돌!
    const mgrA = new AccountLeaseManager(tmpProdDbA, {
      env: prodEnv,
      heartbeatIntervalMs: 1_000,
      now: () => clockMs,
    });
    const mgrB = new AccountLeaseManager(tmpProdDbB, {
      env: prodEnv,
      heartbeatIntervalMs: 1_000,
      now: () => clockMs,
    });

    try {
      assert.equal(mgrA.leaseDbPath, join(expectedGlobalDir, 'account-leases.sqlite'));
      assert.equal(mgrB.leaseDbPath, mgrA.leaseDbPath);

      const recA = mgrA.acquire(fp);
      assert.equal(recA.instanceId, mgrA.instanceId);

      // (b) BEGIN IMMEDIATE SQLite 원자적 잠금 충돌(409) 검증
      assert.throws(
        () => mgrB.acquire(fp),
        (err: unknown) =>
          err instanceof AccountLeaseConflictError &&
          err.status === 409 &&
          err.reasonCode === 'ACCOUNT_LEASE_CONFLICT',
      );

      // 하트비트 TTL 초과(> 3,000ms) 시 BEGIN IMMEDIATE 단일 트랜잭션으로 stale 원자 회수!
      clockMs += 3_500;
      const recB = mgrB.acquire(fp);
      assert.equal(recB.instanceId, mgrB.instanceId);
      assert.equal(mgrA.inspect(fp)?.instanceId, mgrB.instanceId);
    } finally {
      mgrA.close();
      mgrB.close();
    }

    assert.equal(mgrB.inspect(fp), null, 'close() 후 SQLite 테이블에서 점유 행이 삭제되어야 한다');
    assert.throws(() => mgrB.acquire(fp), /이미 종료\(close\)된 AccountLeaseManager/);

    // (c) 실제 비-테스트 자식 OS 프로세스 2개가 /tmp 하위 서로 다른 DB 경로로 동시에 acquire 경합 시
    //     커널 SQLite BEGIN IMMEDIATE 잠금으로 정확히 1개만 성공하고 1개는 409로 차단됨을 검증!
    const workerScript = [
      "import { AccountLeaseManager, AccountLeaseConflictError } from './server/account-lease.ts';",
      'const mgr = new AccountLeaseManager(process.env.TARGET_DB);',
      'try {',
      '  mgr.acquire(process.env.TARGET_FP);',
      "  process.stdout.write('ACQUIRED\\n');",
      '  await new Promise(r => setTimeout(r, 250));',
      '} catch (err) {',
      '  if (err instanceof AccountLeaseConflictError && err.status === 409) {',
      "    process.stdout.write('CONFLICT_409\\n');",
      '  } else {',
      '    throw err;',
      '  }',
      '} finally {',
      '  mgr.close();',
      '}',
    ].join('\n');

    const runProdWorker = (targetDb: string) =>
      new Promise<string>((resolveOut, rejectOut) => {
        const cleanEnv: NodeJS.ProcessEnv = {
          PATH: process.env.PATH,
          XDG_STATE_HOME: fakeXdgState,
          HOME: join(tmpDir, 'host-home'),
          TARGET_DB: targetDb,
          TARGET_FP: fp,
        };
        const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', workerScript], {
          cwd: process.cwd(),
          env: cleanEnv,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (d) => {
          stdout += String(d);
        });
        child.stderr.on('data', (d) => {
          stderr += String(d);
        });
        child.on('error', rejectOut);
        child.on('close', (code) => {
          if (code !== 0) {
            rejectOut(new Error(`child failed (${code}): ${stderr}`));
          } else {
            resolveOut(stdout.trim());
          }
        });
      });

    const raceOutputs = await Promise.all([runProdWorker(tmpProdDbA), runProdWorker(tmpProdDbB)]);
    assert.deepEqual(
      raceOutputs.sort(),
      ['ACQUIRED', 'CONFLICT_409'],
      '실제 별도 OS 프로세스 2개가 /tmp 하위 서로 다른 DB로 동시 경합할 때 정확히 1개만 ACQUIRED, 1개는 CONFLICT_409여야 한다',
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 15. [R3-m1 & m3] 모순 서명·감사·이벤트 단일 트랜잭션 원자성 및 중첩 SAVEPOINT 롤백 시 회전 경보 생존
// ============================================================================

test('[R3-m1·m3] reconcile_contradiction 감사 실패 시 서명만 선커밋되지 않고 함께 롤백되어 재시도 시 정상 기록되며, 바깥 트랜잭션이 ROLLBACK되어도 rotateSettledPaperOrders 회전 예외 경보가 유실되지 않는다', async (t) => {
  const h = createPhase0Harness({
    t,
    initialNow: Date.parse('2026-12-03T11:15:00+09:00'),
  });
  const paper = new PaperBroker(h.store, h.kis);
  try {
    // 1) [m1] paper_audit INSERT 실패 시 paper_contradiction_guard 서명도 함께 롤백되어 영구 누락이 없어야 함!
    const reqId = randomUUID();
    const sub = await paper.submit({
      requestId: reqId,
      code: '005930',
      side: 'buy',
      qty: 2,
      price: 70_000,
    });
    const odno = sub.brokerId!;
    h.mockState.brokerOrders = [
      {
        odno,
        ord_dt: '20261203',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02',
        ord_qty: '2',
        ord_unpr: '70000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '2',
        tot_ccld_amt: '140000',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '01234',
      },
    ];
    assert.equal((await paper.refresh(true)).orders[0]!.status, 'filled');

    // 사후 모순 응답 설정 + paper_audit 강제 실패 트리거 설치
    h.mockState.brokerOrders[0].tot_ccld_qty = '1';
    h.mockState.brokerOrders[0].cncl_yn = 'Y';
    h.mockState.brokerOrders[0].cncl_cfrm_qty = '1';
    h.store['db'].exec(
      "CREATE TRIGGER fail_contradiction_audit BEFORE INSERT ON paper_audit BEGIN SELECT RAISE(FAIL, 'audit write failure'); END;",
    );

    await assert.rejects(() => paper.refresh(true), /audit write failure/);
    const guardDuringFailure = h.store['db']
      .prepare('SELECT signature FROM paper_contradiction_guard WHERE request_id = ?')
      .get(reqId);
    assert.equal(
      guardDuringFailure,
      undefined,
      '감사 기록 실패 시 paper_contradiction_guard 서명만 선커밋되어 남으면 안 된다',
    );

    // 트리거 제거 후 동일 모순 응답으로 재조회 → 인메모리 및 DB 모두 막히지 않고 정상 1회 기록!
    h.store['db'].exec('DROP TRIGGER fail_contradiction_audit;');
    await paper.refresh(true);
    assert.equal(
      h.store.paperAudit(reqId).filter((a) => a.action === 'reconcile_contradiction').length,
      1,
      '직전 롤백 후 재시도에서 reconcile_contradiction 감사 기록이 누락 없이 생성되어야 한다',
    );
    assert.equal(
      h.store.read().events.some((e) => e.title === '종결 주문 사후 대조 모순 감지'),
      true,
    );

    // 2) [m3] 바깥 트랜잭션(BEGIN IMMEDIATE) 내부에서 rotateSettledPaperOrders 실패 후 바깥 트랜잭션이 ROLLBACK되어도 경보 생존!
    const dupId = 'nested-tx-dup-archive-id';
    const dupBody = JSON.stringify({
      requestId: dupId,
      code: '069500',
      side: 'buy',
      qty: 1,
      price: 35_000,
      createdAt: '2026-12-01T01:00:00.000Z',
      tradeDate: '20261201',
      status: 'rejected',
      filled: 0,
      remaining: 1,
      notSent: true,
      message: '전일 거절',
    });
    h.store['db'].prepare('INSERT INTO paper_orders (request_id, body) VALUES (?, ?)').run(dupId, dupBody);
    h.store['db']
      .prepare('INSERT INTO paper_orders_archive (request_id, body, archived_at) VALUES (?, ?, ?)')
      .run(dupId, dupBody, '2026-12-02T00:00:00.000Z');

    h.store['db'].exec('BEGIN IMMEDIATE');
    try {
      const rotatedInNested = h.store.rotateSettledPaperOrders('20261203');
      assert.equal(rotatedInNested, 0);
      throw new Error('force outer rollback');
    } catch {
      h.store['db'].exec('ROLLBACK');
    }

    // 바깥 트랜잭션이 통째로 ROLLBACK된 직후에도 회전 예외 경보가 워크스페이스 이벤트에 살아 있어야 함!
    const warningEvents = h.store
      .read()
      .events.filter((e) => e.title === '주문 원장 아카이브 회전 예외 격리');
    assert.equal(
      warningEvents.length,
      1,
      '중첩 트랜잭션 내부 회전 실패 후 바깥 트랜잭션이 롤백되어도 경보 이벤트가 유실되지 않아야 한다',
    );
  } finally {
    h.cleanup();
  }
});

// ============================================================================
// 16. [R4-B1] 미결(accepted) 자체 매수 조기 봉인 금지 및 관측 사이 전량 청산+외부 재매수 분리
// ============================================================================

test('[R4-B1] (A) 보유 0 시점의 미체결 accepted 자체 매수는 재가동 시 봉인되지 않아 직후 체결 시 managedByAutopilot=true가 되며, (B) 잔고 관측 사이에 전량 매도 체결 후 외부 재매수된 종목은 managedByAutopilot=false로 리셋된다', async (t) => {
  const h = createPhase0Harness({
    t,
    initialNow: Date.parse('2026-12-03T09:20:00+09:00'),
  });
  const acct = h.kis.accountFingerprint();
  seedMasterAndBars(h.store, [{ code: '005930', name: '삼성전자', sector: '반도체' }]);
  seedPreOpenBaseline(h.store, acct, '2026-12-03', 10_000_000);
  h.mockState.quotes.set('005930', { price: 70_000, upper: 91_000, lower: 49_000, tickSize: 100 });

  const srv = await h.startHttpServer();
  try {
    await srv.postJson('/api/autopilot/policy', {
      expectedRevision: 1,
      policy: { useChandelierTrail: false, stopLossPct: 3.5 },
    });

    // --- [결함 A 검증]: 보유 0 + 미체결 accepted 자체 매수 존재 → disarm → 재가동(arm) → 직후 체결(보유 > 0 동기화) ---
    const arm1 = await srv.postJson('/api/autopilot/arm', {});
    assert.equal(arm1.status, 200);
    const ws1 = h.sockets.at(-1)!;
    ws1.emit('open');
    ws1.acknowledgeAll(arm1.body.autopilot.signalBook.subscribedCodes, CANARY.htsId);
    await new Promise((r) => setTimeout(r, 30));

    // Autopilot 매수 발주 (아직 미체결 accepted, 계좌 보유 수량 0!)
    h.mockState.quotes.set('005930', { price: 74_000, upper: 91_000, lower: 49_000, tickSize: 100 });
    h.setNow(Date.parse('2026-12-03T09:20:03+09:00'));
    ws1.frame(buildWsPriceFrame('005930', 74_000, 30, '092002', '20261203'));
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(h.submittedOrders.filter((o) => o.body.PDNO === '005930' && o.tr === 'VTTC0012U').length, 1);

    const openBuyRow = h.mockState.brokerOrders.find((r) => r.pdno === '005930')!;
    assert.equal(openBuyRow.tot_ccld_qty, '0');
    assert.equal(openBuyRow.rmn_qty, openBuyRow.ord_qty);
    h.mockState.positions = []; // 보유 0 유지!

    // 보유 0 + 미체결 accepted 상태에서 disarm 후 기본값(adoptExistingHoldings: []) 재가동!
    await srv.postJson('/api/autopilot/disarm', {});
    h.setNow(Date.parse('2026-12-03T09:25:00+09:00'));
    const reArmWhileAccepted = await srv.postJson('/api/autopilot/arm', { adoptExistingHoldings: [] });
    assert.equal(reArmWhileAccepted.status, 200);
    assert.equal(reArmWhileAccepted.body.autopilot.positions.length, 0);

    const ws2 = h.sockets.at(-1)!;
    ws2.emit('open');
    ws2.acknowledgeAll(reArmWhileAccepted.body.autopilot.signalBook.subscribedCodes, CANARY.htsId);
    await new Promise((r) => setTimeout(r, 30));

    // 재가동 직후 해당 미체결 자체 매수가 체결 완료(2주)되고 보유 > 0 동기화!
    const boughtQty = Number(openBuyRow.ord_qty);
    openBuyRow.tot_ccld_qty = String(boughtQty);
    openBuyRow.rmn_qty = '0';
    h.mockState.positions = [
      {
        pdno: '005930',
        prdt_name: '삼성전자',
        hldg_qty: String(boughtQty),
        ord_psbl_qty: String(boughtQty),
        pchs_avg_pric: '74000',
        prpr: '74000',
      },
    ];
    await srv.postJson('/api/kis/orders', {});

    const snapAfterFill = (await srv.getJson('/api/autopilot')).body;
    const posAfterFill = snapAfterFill.positions.find((p: { code: string }) => p.code === '005930');
    assert.equal(
      posAfterFill?.managedByAutopilot,
      true,
      '(A) 재가동 당시 미체결 accepted였던 자체 매수가 직후 체결되면 봉인되지 않고 managedByAutopilot=true여야 한다',
    );

    // 손절선(71,410원) 이탈 시 실제로 보호매도 발주 가능 확인!
    h.mockState.quotes.set('005930', { price: 70_000, upper: 91_000, lower: 49_000, tickSize: 100 });
    h.setNow(Date.parse('2026-12-03T09:25:05+09:00'));
    ws2.frame(buildWsPriceFrame('005930', 70_000, 25, '092504', '20261203'));
    await new Promise((r) => setTimeout(r, 70));
    const protSellsA = h.submittedOrders.filter((o) => o.body.PDNO === '005930' && o.tr === 'VTTC0011U');
    assert.equal(protSellsA.length, 1, '(A) 자체 매수 체결 포지션은 손절선 이탈 시 보호매도가 정상 발주되어야 한다');

    // --- [결함 B 검증]: 잔고 관측과 관측 사이에(중간 보유 0 관측 없이!) 전량 매도 체결 + 외부 수동 재매수 발생 ---
    // 방금 발주된 보호매도가 전량 체결(boughtQty주 매도 완료)됨과 동시에,
    // 다음 잔고 조회가 일어나기 전에 사용자가 외부(HTS 등)에서 동일 종목 2주를 수동 재매수해 잔고는 계속 > 0으로 관측됨!
    const fullSellRow = h.mockState.brokerOrders.find((r) => r.pdno === '005930' && r.sll_buy_dvsn_cd === '01')!;
    fullSellRow.tot_ccld_qty = fullSellRow.ord_qty;
    fullSellRow.rmn_qty = '0';
    const remainingToLiquidate = boughtQty - Number(fullSellRow.ord_qty);
    if (remainingToLiquidate > 0) {
      h.mockState.brokerOrders.push({
        odno: '998876',
        ord_dt: '20261203',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '01',
        ord_qty: String(remainingToLiquidate),
        ord_unpr: '70000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: String(remainingToLiquidate),
        tot_ccld_amt: String(remainingToLiquidate * 70_000),
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '01234',
      });
    }
    h.mockState.brokerOrders.push({
      odno: '998877',
      ord_dt: '20261203',
      pdno: '005930',
      prdt_name: '삼성전자',
      sll_buy_dvsn_cd: '02', // 외부 수동 매수(autopilot_claims에 없음)
      ord_qty: '2',
      ord_unpr: '72000',
      ord_dvsn_cd: '00',
      tot_ccld_qty: '2',
      tot_ccld_amt: '144000',
      rmn_qty: '0',
      cncl_yn: 'N',
      ord_gno_brno: '01234',
    });
    h.mockState.positions = [
      {
        pdno: '005930',
        prdt_name: '삼성전자',
        hldg_qty: '2',
        ord_psbl_qty: '2',
        pchs_avg_pric: '72000',
        prpr: '72000',
      },
    ];
    h.mockState.quotes.set('005930', { price: 72_000, upper: 91_000, lower: 49_000, tickSize: 100 });
    h.setNow(Date.parse('2026-12-03T09:30:00+09:00'));

    // 1) 다음 동기화에서 즉시 managedByAutopilot=false 리셋 검증
    await srv.postJson('/api/kis/orders', {});
    const snapAfterInterObs = (await srv.getJson('/api/autopilot')).body;
    const posAfterInterObs = snapAfterInterObs.positions.find((p: { code: string }) => p.code === '005930');
    assert.equal(
      posAfterInterObs?.managedByAutopilot,
      false,
      '(B) 잔고 관측 사이에 전량 매도 체결 후 외부 수동 재매수된 보유분은 managedByAutopilot=false로 리셋되어야 한다',
    );

    // 2) disarm -> 기본값(adoptExistingHoldings: []) 재가동 시에도 managedByAutopilot=false 유지 및 손절 제외 검증
    await srv.postJson('/api/autopilot/disarm', {});
    h.setNow(Date.parse('2026-12-03T09:35:00+09:00'));
    const reArmAfterExternalRebuy = await srv.postJson('/api/autopilot/arm', { adoptExistingHoldings: [] });
    assert.equal(reArmAfterExternalRebuy.status, 200);
    const posAfterReArmB = reArmAfterExternalRebuy.body.autopilot.positions.find(
      (p: { code: string }) => p.code === '005930',
    );
    assert.equal(posAfterReArmB?.managedByAutopilot, false);

    const ws3 = h.sockets.at(-1)!;
    ws3.emit('open');
    ws3.acknowledgeAll(reArmAfterExternalRebuy.body.autopilot.signalBook.subscribedCodes, CANARY.htsId);
    await new Promise((r) => setTimeout(r, 30));

    const sellCountBeforeDropB = h.submittedOrders.filter((o) => o.body.PDNO === '005930' && o.tr === 'VTTC0011U').length;
    h.mockState.quotes.set('005930', { price: 65_000, upper: 91_000, lower: 49_000, tickSize: 100 });
    h.setNow(Date.parse('2026-12-03T09:35:05+09:00'));
    ws3.frame(buildWsPriceFrame('005930', 65_000, 30, '093504', '20261203'));
    await new Promise((r) => setTimeout(r, 70));
    const sellCountAfterDropB = h.submittedOrders.filter((o) => o.body.PDNO === '005930' && o.tr === 'VTTC0011U').length;
    assert.equal(
      sellCountAfterDropB,
      sellCountBeforeDropB,
      '(B) 관측 사이 전량 청산 후 외부 수동 재매수된 종목은 급락 시에도 자동 손절 매도가 차단되어야 한다',
    );
  } finally {
    await srv.closeServer();
    h.cleanup();
  }
});

// ============================================================================
// 17. [R4-B2 & M1] 혼재 취소·거부 원수량 무손상 보존 및 자동 confirm 시 fillAmount 보존
// ============================================================================

test('[R4-B2·M1] (a) 취소 2주 + 거부 2주 혼재 행 수동 확정 시 브로커 원수량(confirmedCancelQty=2, rejectedQty=2)이 손상되지 않고 보존되며, (b) 자동 confirm에서도 동일 체결량의 fillAmount=70000이 누락 없이 영속화된다', async (t) => {
  const h = createPhase0Harness({
    t,
    initialNow: Date.parse('2026-12-03T10:00:00+09:00'),
  });
  const srv = await h.startHttpServer();
  try {
    // (a) 주문 5주 = 체결 1주(70,000원) + 취소 2주 + 거부 2주 혼재 불명 행 → 수동 rejected 확정 시 원수량(2, 2) 그대로 보존!
    const mixedId = randomUUID();
    h.store.savePaper({
      requestId: mixedId,
      code: '005930',
      side: 'buy',
      qty: 5,
      price: 70_000,
      createdAt: '2026-12-03T01:00:00.000Z',
      tradeDate: '20261203',
      status: 'unknown',
      brokerId: '66001',
      organization: '01234',
      filled: 0,
      remaining: 5,
      message: '응답 불명',
    });
    h.mockState.brokerOrders = [
      {
        odno: '66001',
        ord_dt: '20261203',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02',
        ord_qty: '5',
        ord_unpr: '70000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        tot_ccld_amt: '70000',
        rmn_qty: '0',
        cncl_yn: 'N',
        cncl_cfrm_qty: '2',
        rjct_qty: '2',
        ord_gno_brno: '01234',
      },
    ];

    const inspMixed = await srv.postJson('/api/kis/recovery/inspect', { id: mixedId });
    assert.equal(inspMixed.status, 200);
    assert.equal(inspMixed.body.manualResolutionRequired, true);

    const confirmMixed = await srv.postJson('/api/kis/recovery/confirm', {
      id: mixedId,
      evidenceId: inspMixed.body.evidenceId,
      brokerId: '66001',
      organization: '01234',
      confirmed: true,
      resolution: 'rejected',
      reason: 'KIS 모의 앱에서 1주 체결·2주 취소·2주 거부 내역 직접 확인',
    });
    assert.equal(confirmMixed.status, 200);
    assert.equal(confirmMixed.body.order.status, 'rejected');
    assert.equal(confirmMixed.body.order.filled, 1);
    assert.equal(confirmMixed.body.order.fillAmount, 70_000);
    assert.equal(
      confirmMixed.body.order.confirmedCancelQty,
      2,
      '(a) 브로커가 보고한 confirmedCancelQty=2가 삭제되거나 덮어써지면 안 된다',
    );
    assert.equal(
      confirmMixed.body.order.rejectedQty,
      2,
      '(a) 브로커가 보고한 rejectedQty=2가 4로 왜곡 덮어써지면 안 된다',
    );

    // (b-1) 주문번호 없는 numberlessUnknown 자동 confirm: inspect 시점 브로커 행의 fillAmount=70000이
    //       confirm 재조회에서 tot_ccld_amt가 생략되더라도 동일 체결량(1주)이면 누락 없이 보존!
    const numberlessAutoId = randomUUID();
    h.store.savePaper({
      requestId: numberlessAutoId,
      code: '005930',
      side: 'buy',
      qty: 1,
      price: 70_000,
      createdAt: '2026-12-03T01:05:00.000Z',
      tradeDate: '20261203',
      status: 'unknown',
      filled: 0,
      remaining: 1,
      message: '타임아웃 불명',
    });
    h.mockState.brokerOrders = [
      {
        odno: '66002',
        ord_dt: '20261203',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02',
        ord_qty: '1',
        ord_unpr: '70000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        tot_ccld_amt: '70000',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '01234',
      },
    ];
    const inspAuto1 = await srv.postJson('/api/kis/recovery/inspect', { id: numberlessAutoId });
    assert.equal(inspAuto1.status, 200);
    assert.equal(inspAuto1.body.candidates.length, 1);

    // confirm 시점 재조회에서는 tot_ccld_amt가 누락되어도 동일 체결량(1주)이므로 fillAmount=70000 보존!
    delete h.mockState.brokerOrders[0]!.tot_ccld_amt;
    const confirmAuto1 = await srv.postJson('/api/kis/recovery/confirm', {
      id: numberlessAutoId,
      evidenceId: inspAuto1.body.evidenceId,
      brokerId: '66002',
      organization: '01234',
      confirmed: true,
    });
    assert.equal(confirmAuto1.status, 200);
    assert.equal(confirmAuto1.body.order.status, 'filled');
    assert.equal(confirmAuto1.body.order.filled, 1);
    assert.equal(
      confirmAuto1.body.order.fillAmount,
      70_000,
      '(b) numberlessUnknown 자동 confirm 후에도 동일 체결량의 fillAmount=70000이 보존되어야 한다',
    );
    assert.equal(h.store.findPaperOrder(numberlessAutoId)?.fillAmount, 70_000);

    // (b-2) brokerId 보유 불명 주문의 자동 confirm 경로에서도 동일 체결량 fillAmount=70000 보존!
    const brokerAutoId = randomUUID();
    h.store.savePaper({
      requestId: brokerAutoId,
      code: '005930',
      side: 'buy',
      qty: 2,
      price: 70_000,
      createdAt: '2026-12-03T01:06:00.000Z',
      tradeDate: '20261203',
      status: 'unknown',
      brokerId: '66003',
      organization: '01234',
      filled: 0,
      remaining: 2,
      message: '불명',
    });
    h.mockState.brokerOrders = [
      {
        odno: '66003',
        ord_dt: '20261203',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02',
        ord_qty: '2',
        ord_unpr: '70000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        tot_ccld_amt: '70000',
        rmn_qty: '0',
        cncl_yn: 'Y',
        cncl_cfrm_qty: '1',
        ord_gno_brno: '01234',
      },
    ];
    const inspAuto2 = await srv.postJson('/api/kis/recovery/inspect', { id: brokerAutoId });
    assert.equal(inspAuto2.status, 200);
    assert.equal(inspAuto2.body.manualResolutionRequired, false);

    delete h.mockState.brokerOrders[0]!.tot_ccld_amt;
    const confirmAuto2 = await srv.postJson('/api/kis/recovery/confirm', {
      id: brokerAutoId,
      evidenceId: inspAuto2.body.evidenceId,
      brokerId: '66003',
      organization: '01234',
      confirmed: true,
    });
    assert.equal(confirmAuto2.status, 200);
    assert.equal(confirmAuto2.body.order.status, 'cancelled');
    assert.equal(confirmAuto2.body.order.filled, 1);
    assert.equal(
      confirmAuto2.body.order.fillAmount,
      70_000,
      '(b) brokerId 자동 confirm 후에도 동일 체결량의 fillAmount=70000이 보존되어야 한다',
    );
  } finally {
    await srv.closeServer();
    h.cleanup();
  }
});

// ============================================================================
// 18. [R4-M2] 수량 증발(remaining>0 과소합)·초과 행 개별 격리·음수 취소수량 Fail-Closed
// ============================================================================

test('[R4-M2] (a) 주문5·체결1·잔량2·취소0·거부0 수량 증발 행은 unknown 유지, (b) filled+remaining>qty 모순 행이 섞여도 dailyOrders가 throw하지 않고 정상 행은 대조 완료·모순 행만 unknown 격리, (c) cncl_cfrm_qty="-1"+cncl_yn="Y"는 cancelled 대신 unknown으로 차단된다', async (t) => {
  const h = createPhase0Harness({
    t,
    initialNow: Date.parse('2026-12-03T10:50:00+09:00'),
  });
  const paper = new PaperBroker(h.store, h.kis);
  try {
    const healthyReqId = randomUUID();
    const missingSharesReqId = randomUUID();
    const overflowReqId = randomUUID();
    const negCancelReqId = randomUUID();

    // 정상 주문 1건 + 모순 주문 3건 동시 등록
    h.store.savePaper({
      requestId: healthyReqId,
      code: '005930',
      side: 'buy',
      qty: 2,
      price: 70_000,
      createdAt: '2026-12-03T01:20:00.000Z',
      tradeDate: '20261203',
      status: 'accepted',
      brokerId: '51001',
      organization: '01234',
      filled: 0,
      remaining: 2,
      message: '정상 접수',
    });
    h.store.savePaper({
      requestId: missingSharesReqId,
      code: '005930',
      side: 'buy',
      qty: 5,
      price: 70_000,
      createdAt: '2026-12-03T01:21:00.000Z',
      tradeDate: '20261203',
      status: 'accepted',
      brokerId: '51002',
      organization: '01234',
      filled: 0,
      remaining: 5,
      message: '접수',
    });
    h.store.savePaper({
      requestId: overflowReqId,
      code: '005930',
      side: 'buy',
      qty: 3,
      price: 70_000,
      createdAt: '2026-12-03T01:22:00.000Z',
      tradeDate: '20261203',
      status: 'accepted',
      brokerId: '51003',
      organization: '01234',
      filled: 0,
      remaining: 3,
      message: '접수',
    });
    h.store.savePaper({
      requestId: negCancelReqId,
      code: '005930',
      side: 'buy',
      qty: 3,
      price: 70_000,
      createdAt: '2026-12-03T01:23:00.000Z',
      tradeDate: '20261203',
      status: 'accepted',
      brokerId: '51004',
      organization: '01234',
      filled: 0,
      remaining: 3,
      message: '접수',
    });

    h.mockState.brokerOrders = [
      // 정상 체결 행 -> filled로 정상 대조 완료되어야 함!
      {
        odno: '51001',
        ord_dt: '20261203',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02',
        ord_qty: '2',
        ord_unpr: '70000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '2',
        tot_ccld_amt: '140000',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '01234',
      },
      // (a) 주문 5 · 체결 1 · 잔량 2 · 취소 0 · 거부 0 (2주 증발!)
      {
        odno: '51002',
        ord_dt: '20261203',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02',
        ord_qty: '5',
        ord_unpr: '70000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        tot_ccld_amt: '70000',
        rmn_qty: '2',
        cncl_yn: 'N',
        cncl_cfrm_qty: '0',
        rjct_qty: '0',
        ord_gno_brno: '01234',
      },
      // (b) filled(2) + remaining(2) = 4 > qty(3) 초과 행!
      {
        odno: '51003',
        ord_dt: '20261203',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02',
        ord_qty: '3',
        ord_unpr: '70000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '2',
        tot_ccld_amt: '140000',
        rmn_qty: '2',
        cncl_yn: 'N',
        ord_gno_brno: '01234',
      },
      // (c) 음수 오염 취소수량 cncl_cfrm_qty: "-1" + cncl_yn: "Y"
      {
        odno: '51004',
        ord_dt: '20261203',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02',
        ord_qty: '3',
        ord_unpr: '70000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        tot_ccld_amt: '70000',
        rmn_qty: '0',
        cncl_yn: 'Y',
        cncl_cfrm_qty: '-1',
        ord_gno_brno: '01234',
      },
    ];

    // dailyOrders()가 전체 throw하지 않고 정상 완료되어야 함!
    const refreshed = await paper.refresh(true);
    // 프론트엔드 paperLedgerSchema 계약 검증도 깨지지 않아야 함!
    assert.doesNotThrow(() => paperLedgerSchema.parse({ orders: refreshed.orders }));

    // 정상 행(51001)은 방해받지 않고 filled 종결!
    assert.equal(h.store.findPaperOrder(healthyReqId)?.status, 'filled');

    // (a) 2주 증발 행 -> quantityInconsistent=true & unknown(partial 오분류 금지!)
    const brokerA = refreshed.brokerOrders.find((r) => r.brokerId === '51002')!;
    assert.equal(brokerA.quantityInconsistent, true);
    assert.equal(h.store.findPaperOrder(missingSharesReqId)?.status, 'unknown');

    // (b) filled+remaining > qty 행 -> quantityInconsistent=true & unknown 격리!
    const brokerB = refreshed.brokerOrders.find((r) => r.brokerId === '51003')!;
    assert.equal(brokerB.quantityInconsistent, true);
    assert.equal(h.store.findPaperOrder(overflowReqId)?.status, 'unknown');

    // (c) 음수 취소수량("-1") + cncl_yn="Y" -> quantityInconsistent=true, cancelled=false, unknown(cancelled 금지!)
    const brokerC = refreshed.brokerOrders.find((r) => r.brokerId === '51004')!;
    assert.equal(brokerC.quantityInconsistent, true);
    assert.equal(brokerC.cancelled, false);
    assert.equal(h.store.findPaperOrder(negCancelReqId)?.status, 'unknown');
  } finally {
    h.cleanup();
  }
});

// ============================================================================
// 19. [R4-M3 & m3] 비테스트 운영 런타임 :memory: 호스트 전역 Lease 및 경보 대기열 flush 실패 재시도 보존
// ============================================================================

test('[R4-M3·m3] (a) 비테스트 런타임에서는 :memory: DB 2개 인스턴스도 호스트 전역 Lease 경로에서 409 충돌하며, (b) 회전 경보 flush 1차 실패 시 대기열에서 삭제되지 않고 2차 flush 성공 시 정상 기록된다', (t) => {
  void t;
  const tmpDir = mkdtempSync(join(tmpdir(), 'phase0a-r4-m3-'));
  const fakeXdgState = join(tmpDir, 'prod-xdg-state');
  const prodEnv: NodeJS.ProcessEnv = {
    XDG_STATE_HOME: fakeXdgState,
    HOME: join(tmpDir, 'prod-home'),
  };

  try {
    // (a) 비테스트 운영 런타임(:memory:) 2개 인스턴스 호스트 전역 경로 수렴 및 409 충돌 검증
    const memLeaseA = resolveDefaultAccountLeaseDir(':memory:', prodEnv);
    const memLeaseB = resolveDefaultAccountLeaseDir(':memory:', prodEnv);
    const expectedGlobalDir = join(fakeXdgState, 'gon-stock03', 'account-leases');
    assert.equal(memLeaseA.leaseDir, expectedGlobalDir);
    assert.equal(memLeaseA.ephemeral, false);
    assert.equal(memLeaseB.leaseDir, expectedGlobalDir);
    assert.equal(memLeaseB.ephemeral, false);

    const fp = createHash('sha256').update('r4-prod-memory-lease').digest('hex');
    const mgrMem1 = new AccountLeaseManager(':memory:', { env: prodEnv });
    const mgrMem2 = new AccountLeaseManager(':memory:', { env: prodEnv });
    try {
      mgrMem1.acquire(fp);
      assert.throws(
        () => mgrMem2.acquire(fp),
        (err: unknown) =>
          err instanceof AccountLeaseConflictError &&
          err.status === 409 &&
          err.reasonCode === 'ACCOUNT_LEASE_CONFLICT',
      );
    } finally {
      mgrMem1.close();
      mgrMem2.close();
    }

    // (b) 회전 경보 대기열 flush 1차 실패(workspace UPDATE 실패) 시 항목 잔존 -> 2차 flush 성공 시 정상 기록 검증!
    const store = new Store(':memory:');
    try {
      const dupId = 'r4-flush-retry-dup-id';
      const dupBody = JSON.stringify({
        requestId: dupId,
        code: '069500',
        side: 'buy',
        qty: 1,
        price: 35_000,
        createdAt: '2026-12-01T01:00:00.000Z',
        tradeDate: '20261201',
        status: 'rejected',
        filled: 0,
        remaining: 1,
        notSent: true,
        message: '전일 거절',
      });
      store['db'].prepare('INSERT INTO paper_orders (request_id, body) VALUES (?, ?)').run(dupId, dupBody);
      store['db']
        .prepare('INSERT INTO paper_orders_archive (request_id, body, archived_at) VALUES (?, ?, ?)')
        .run(dupId, dupBody, '2026-12-02T00:00:00.000Z');

      // workspace UPDATE를 강제 차단하는 트리거 설치 → 1차 flush 실패 유발!
      store['db'].exec(
        "CREATE TRIGGER block_workspace_flush BEFORE UPDATE ON workspace BEGIN SELECT RAISE(FAIL, 'workspace locked'); END;",
      );

      // 회전 실행 → 내부 UNIQUE 충돌 후 1차 flush가 실패하지만 예외는 전파하지 않고 대기열에 보존되어야 함!
      assert.equal(store.rotateSettledPaperOrders('20261203'), 0);
      assert.equal(
        store['pendingRotationWarnings'].length,
        1,
        '(b) 1차 flush 실패 시 대기열 항목이 제거되지 않고 그대로 잔존해야 한다',
      );

      // 트리거 해제 후 2차 flush(read() 호출) 실행 → 대기열 항목이 정상 커밋되고 비워짐!
      store['db'].exec('DROP TRIGGER block_workspace_flush;');
      const eventsAfterRetry = store
        .read()
        .events.filter((e) => e.title === '주문 원장 아카이브 회전 예외 격리');
      assert.equal(
        eventsAfterRetry.length,
        1,
        '(b) 2차 flush 성공 시 유실 없이 회전 예외 경보 이벤트가 기록되어야 한다',
      );
      assert.equal(store['pendingRotationWarnings'].length, 0);
    } finally {
      store.close();
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 20. [R5-B1] managedQty 상한 보호매도 · 미체결(filled=0) 외부 보유 오인수 차단 · 매도 복합키 분리
// ============================================================================

test('[R5-B1] (a) 관리 1주 + 외부 3주(계좌 4주) 시 보호매도는 1주만 발주되며, (b) 자체 미체결 accepted(filled=0)만 있을 때 외부 보유 1주는 managedByAutopilot=false이고, (c) 서로 다른 orgNo의 동일 brokerId 매도 2건도 중복 제거 없이 합산 전량 청산된다', async (t) => {
  const h = createPhase0Harness({
    t,
    initialNow: Date.parse('2026-12-03T09:15:00+09:00'),
  });
  const acct = h.kis.accountFingerprint();
  seedMasterAndBars(h.store, [
    { code: '005930', name: '삼성전자', sector: '반도체' },
    { code: '000660', name: 'SK하이닉스', sector: '반도체' },
    { code: '035420', name: 'NAVER', sector: '인터넷' },
  ]);
  seedPreOpenBaseline(h.store, acct, '2026-12-03', 10_000_000);
  h.mockState.quotes.set('005930', { price: 70_000, upper: 91_000, lower: 49_000, tickSize: 100 });
  h.mockState.quotes.set('000660', { price: 100_000, upper: 130_000, lower: 70_000, tickSize: 100 });
  h.mockState.quotes.set('035420', { price: 100_000, upper: 130_000, lower: 70_000, tickSize: 100 });

  const srv = await h.startHttpServer();
  try {
    // 1회 매수 주문 상한을 100,000원으로 낮춰 Autopilot 자체 매수 시 005930을 정확히 1주만 매수하도록 설정
    await srv.postJson('/api/autopilot/policy', {
      expectedRevision: 1,
      policy: { useChandelierTrail: false, stopLossPct: 3.5, maxOrderAmount: 100_000 },
    });

    // 먼저 035420 2주와 000660 2주를 명시 인수(각 managedQty=2)로 가동 시작 (후속 (c) orgNo 및 requestId 테스트용)
    h.mockState.positions = [
      { pdno: '035420', prdt_name: 'NAVER', hldg_qty: '2', ord_psbl_qty: '2', pchs_avg_pric: '100000', prpr: '100000' },
      { pdno: '000660', prdt_name: 'SK하이닉스', hldg_qty: '2', ord_psbl_qty: '2', pchs_avg_pric: '100000', prpr: '100000' },
    ];
    const armRes = await srv.postJson('/api/autopilot/arm', { adoptExistingHoldings: ['035420', '000660'] });
    assert.equal(armRes.status, 200);
    const ws = h.sockets.at(-1)!;
    ws.emit('open');
    ws.acknowledgeAll(armRes.body.autopilot.signalBook.subscribedCodes, CANARY.htsId);
    await new Promise((r) => setTimeout(r, 30));

    // --- (b) 검증: 005930 자체 매수 accepted(filled=0) 발주 직후, 아직 미체결인데 외부에서 005930 1주 보유가 관측된 경우 ---
    h.mockState.quotes.set('005930', { price: 74_000, upper: 91_000, lower: 49_000, tickSize: 100 });
    h.setNow(Date.parse('2026-12-03T09:15:03+09:00'));
    ws.frame(buildWsPriceFrame('005930', 74_000, 30, '091502', '20261203'));
    await new Promise((r) => setTimeout(r, 80));

    const apBuyOrder = h.mockState.brokerOrders.find((r) => r.pdno === '005930' && r.sll_buy_dvsn_cd === '02')!;
    assert.equal(apBuyOrder.ord_qty, '1');
    assert.equal(apBuyOrder.tot_ccld_qty, '0'); // 아직 filled === 0!

    // 자체 매수는 미체결(filled=0)인 상태에서 외부 수동 보유 1주 등장
    h.mockState.positions = [
      { pdno: '035420', prdt_name: 'NAVER', hldg_qty: '2', ord_psbl_qty: '2', pchs_avg_pric: '100000', prpr: '100000' },
      { pdno: '000660', prdt_name: 'SK하이닉스', hldg_qty: '2', ord_psbl_qty: '2', pchs_avg_pric: '100000', prpr: '100000' },
      { pdno: '005930', prdt_name: '삼성전자', hldg_qty: '1', ord_psbl_qty: '1', pchs_avg_pric: '73000', prpr: '73000' },
    ];
    await srv.postJson('/api/kis/orders', {});
    const snapWhileZeroFill = (await srv.getJson('/api/autopilot')).body;
    const posSamsungZeroFill = snapWhileZeroFill.positions.find((p: { code: string }) => p.code === '005930');
    assert.equal(
      posSamsungZeroFill?.managedByAutopilot,
      false,
      '(b) 자체 미체결 accepted(filled=0)만 있을 때 외부 보유 1주는 managedByAutopilot=false여야 한다',
    );
    assert.equal(posSamsungZeroFill?.managedQty, 0);

    // 이제 maxOrderAmount를 500,000원으로 올려(4주 상한가 364,000원 <= 500,000원) 금액 상한이 아닌 오직 managedQty(1주) 상한만으로 1주 캡핑됨을 검증!
    const curRev = (await srv.getJson('/api/autopilot')).body.revision as number;
    await srv.postJson('/api/autopilot/policy', {
      expectedRevision: curRev,
      policy: { maxOrderAmount: 500_000 },
    });

    // --- (a) 검증: 이제 자체 매수 1주가 체결(filled=1)되고 외부 보유도 총 3주(계좌 합계 4주)인 상태에서 손절 발동 ---
    apBuyOrder.tot_ccld_qty = '1';
    apBuyOrder.rmn_qty = '0';
    h.mockState.positions = [
      { pdno: '035420', prdt_name: 'NAVER', hldg_qty: '2', ord_psbl_qty: '2', pchs_avg_pric: '100000', prpr: '100000' },
      { pdno: '000660', prdt_name: 'SK하이닉스', hldg_qty: '2', ord_psbl_qty: '2', pchs_avg_pric: '100000', prpr: '100000' },
      { pdno: '005930', prdt_name: '삼성전자', hldg_qty: '4', ord_psbl_qty: '4', pchs_avg_pric: '74000', prpr: '74000' },
    ];
    h.setNow(Date.parse('2026-12-03T09:15:06+09:00'));
    await srv.postJson('/api/kis/orders', {});

    const snapMixedHoldings = (await srv.getJson('/api/autopilot')).body;
    const posSamsungMixed = snapMixedHoldings.positions.find((p: { code: string }) => p.code === '005930');
    assert.equal(posSamsungMixed?.qty, 4);
    assert.equal(posSamsungMixed?.managedByAutopilot, true);
    assert.equal(posSamsungMixed?.managedQty, 1, '(a) 관리 1주 + 외부 3주 합산 잔고에서 managedQty는 정확히 1주여야 한다');

    // 가격 급락(70,000원 < 손절선 71,410원) 시 보호매도는 계좌 전체 4주가 아니라 관리분 1주만 발주!
    h.mockState.quotes.set('005930', { price: 70_000, upper: 91_000, lower: 49_000, tickSize: 100 });
    h.setNow(Date.parse('2026-12-03T09:15:08+09:00'));
    ws.frame(buildWsPriceFrame('005930', 70_000, 60, '091508', '20261203'));
    await new Promise((r) => setTimeout(r, 80));

    const samsungSells = h.submittedOrders.filter((o) => o.body.PDNO === '005930' && o.tr === 'VTTC0011U');
    assert.equal(samsungSells.length, 1, '(a) 관리 1주가 손절선에 도달하면 보호매도 1건이 정상 발주되어야 한다');
    assert.equal(
      samsungSells[0]!.body.ORD_QTY,
      '1',
      '(a) 관리 1주 + 외부 3주(계좌 4주) 상태에서 보호매도 발주 수량은 반드시 managedQty(1주)로 상한 캡핑되어야 한다',
    );

    // 보호매도 1주가 체결되어 남은 계좌 잔고 3주(전량 외부 보유분)가 되면 managedQty=0, managedByAutopilot=false로 전환되고 추가 보호매도가 0건이어야 함!
    const protSellBrokerRow = h.mockState.brokerOrders.find(
      (r) => r.pdno === '005930' && r.sll_buy_dvsn_cd === '01',
    )!;
    protSellBrokerRow.tot_ccld_qty = '1';
    protSellBrokerRow.rmn_qty = '0';
    h.mockState.positions = [
      { pdno: '035420', prdt_name: 'NAVER', hldg_qty: '2', ord_psbl_qty: '2', pchs_avg_pric: '100000', prpr: '100000' },
      { pdno: '000660', prdt_name: 'SK하이닉스', hldg_qty: '2', ord_psbl_qty: '2', pchs_avg_pric: '100000', prpr: '100000' },
      { pdno: '005930', prdt_name: '삼성전자', hldg_qty: '3', ord_psbl_qty: '3', pchs_avg_pric: '73667', prpr: '69500' },
    ];
    h.setNow(Date.parse('2026-12-03T09:16:00+09:00'));
    await srv.postJson('/api/kis/orders', {});
    const snapAfterProtFill = (await srv.getJson('/api/autopilot')).body;
    const posSamsungRemainingExternal = snapAfterProtFill.positions.find(
      (p: { code: string }) => p.code === '005930',
    );
    assert.equal(posSamsungRemainingExternal?.qty, 3);
    assert.equal(posSamsungRemainingExternal?.managedQty, 0);
    assert.equal(
      posSamsungRemainingExternal?.managedByAutopilot,
      false,
      '(a) 관리분 1주 청산 완료 후 남은 외부 3주는 managedByAutopilot=false로 전환되어 보호매도 대상에서 제외되어야 한다',
    );
    h.setNow(Date.parse('2026-12-03T09:16:05+09:00'));
    ws.frame(buildWsPriceFrame('005930', 68_000, 90, '091605', '20261203'));
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(
      h.submittedOrders.filter((o) => o.body.PDNO === '005930' && o.tr === 'VTTC0011U').length,
      1,
      '(a) managedQty <= 0인 남은 외부 3주에 대해서는 추가 급락 시에도 보호매도가 절대 추가 발주되지 않아야 한다',
    );

    // --- (c) 검증: (c-1) 브로커 행 서로 다른 orgNo('01234', '05678') 동일 brokerId('91001') 매도 2건 합산 전량 청산 + (c-2) 로컬 서로 다른 requestId 동일 brokerId('92001') 매도 2건 합산 전량 청산 ---
    h.store.savePaper({
      requestId: 'r5-b1-local-sell-req-1',
      code: '000660',
      side: 'sell',
      qty: 1,
      price: 99_000,
      createdAt: '2026-12-03T00:17:00.000Z',
      tradeDate: '20261203',
      status: 'filled',
      brokerId: '92001',
      organization: '01234',
      filled: 1,
      remaining: 0,
      message: '로컬 매도 1 체결',
    });
    h.store.savePaper({
      requestId: 'r5-b1-local-sell-req-2',
      code: '000660',
      side: 'sell',
      qty: 1,
      price: 99_000,
      createdAt: '2026-12-03T00:17:10.000Z',
      tradeDate: '20261203',
      status: 'filled',
      brokerId: '92001', // 동일 brokerId, 서로 다른 requestId & organization!
      organization: '05678',
      filled: 1,
      remaining: 0,
      message: '로컬 매도 2 체결',
    });
    h.mockState.brokerOrders.push(
      {
        odno: '91001',
        ord_dt: '20261203',
        pdno: '035420',
        prdt_name: 'NAVER',
        sll_buy_dvsn_cd: '01',
        ord_qty: '1',
        ord_unpr: '99000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        tot_ccld_amt: '99000',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '01234', // 조직 1
      },
      {
        odno: '91001', // 동일 brokerId!
        ord_dt: '20261203',
        pdno: '035420',
        prdt_name: 'NAVER',
        sll_buy_dvsn_cd: '01',
        ord_qty: '1',
        ord_unpr: '99000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        tot_ccld_amt: '99000',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '05678', // 서로 다른 조직 2!
      },
      {
        odno: '91002',
        ord_dt: '20261203',
        pdno: '035420',
        prdt_name: 'NAVER',
        sll_buy_dvsn_cd: '02', // 외부 재매수 1주
        ord_qty: '1',
        ord_unpr: '98000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        tot_ccld_amt: '98000',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '05678',
      },
      {
        odno: '92001',
        ord_dt: '20261203',
        pdno: '000660',
        prdt_name: 'SK하이닉스',
        sll_buy_dvsn_cd: '01',
        ord_qty: '1',
        ord_unpr: '99000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        tot_ccld_amt: '99000',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '01234',
      },
      {
        odno: '92001',
        ord_dt: '20261203',
        pdno: '000660',
        prdt_name: 'SK하이닉스',
        sll_buy_dvsn_cd: '01',
        ord_qty: '1',
        ord_unpr: '99000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        tot_ccld_amt: '99000',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '05678',
      },
    );
    h.mockState.positions = [
      { pdno: '035420', prdt_name: 'NAVER', hldg_qty: '1', ord_psbl_qty: '1', pchs_avg_pric: '98000', prpr: '98000' },
      { pdno: '000660', prdt_name: 'SK하이닉스', hldg_qty: '1', ord_psbl_qty: '1', pchs_avg_pric: '98000', prpr: '98000' },
      { pdno: '005930', prdt_name: '삼성전자', hldg_qty: '3', ord_psbl_qty: '3', pchs_avg_pric: '73667', prpr: '68000' },
    ];
    h.setNow(Date.parse('2026-12-03T09:18:00+09:00'));
    const refreshMultiOrg = await srv.postJson('/api/kis/orders', {});
    assert.equal(refreshMultiOrg.status, 200);

    const snapAfterMultiOrg = (await srv.getJson('/api/autopilot')).body;
    const posNaverAfter = snapAfterMultiOrg.positions.find((p: { code: string }) => p.code === '035420');
    assert.equal(
      posNaverAfter?.managedByAutopilot,
      false,
      '(c-1) 서로 다른 orgNo의 동일 brokerId 매도 2건(1주+1주)이 축소되지 않고 전량 청산(2주)으로 계산되어 외부 재매수 1주는 managedByAutopilot=false여야 한다',
    );
    assert.equal(posNaverAfter?.managedQty, 0);

    const posHynixAfter = snapAfterMultiOrg.positions.find((p: { code: string }) => p.code === '000660');
    assert.equal(
      posHynixAfter?.managedByAutopilot,
      false,
      '(c-2) 서로 다른 requestId의 동일 brokerId 로컬 매도 2건(1주+1주)도 축소되지 않고 전량 청산(2주)으로 계산되어 외부 재매수 1주는 managedByAutopilot=false여야 한다',
    );
    assert.equal(posHynixAfter?.managedQty, 0);
  } finally {
    await srv.closeServer();
    h.cleanup();
  }
});

// ============================================================================
// 21. [R5-B2 & M1] 체결량 변동 시 옛 fillAmount 복사 금지 및 수동 확정 동일 행 허위 모순 경보 0건
// ============================================================================

test('[R5-B2·M1] (a) 체결량 변동(1주/70000 -> 2주/금액생략) 시 자동·수동 확정 모두 옛 70000원으로 오염되지 않으며, (b) 취소·거부 혼재 행 수동 확정 직후 동일 브로커 행 재조회에서 허위 reconcile_contradiction이 발생하지 않고 실제 수량 변경 시에만 경보가 발생한다', async (t) => {
  const h = createPhase0Harness({
    t,
    initialNow: Date.parse('2026-12-03T10:10:00+09:00'),
  });
  const srv = await h.startHttpServer();
  try {
    // --- (a-1) 자동 확정: 로컬 1주/70,000 -> inspect 2주/140,000 -> 최신 2주/금액생략 => 140,000 보존 (절대 70,000 금지!) ---
    const autoInspectHasAmtId = randomUUID();
    h.store.savePaper({
      requestId: autoInspectHasAmtId,
      code: '005930',
      side: 'buy',
      qty: 2,
      price: 70_000,
      createdAt: '2026-12-03T01:00:00.000Z',
      tradeDate: '20261203',
      status: 'unknown',
      brokerId: '41001',
      organization: '01234',
      filled: 1,
      fillAmount: 70_000, // 옛 1주 체결 금액!
      remaining: 1,
      message: '불명',
    });
    h.mockState.brokerOrders = [
      {
        odno: '41001',
        ord_dt: '20261203',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02',
        ord_qty: '2',
        ord_unpr: '70000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '2',
        tot_ccld_amt: '140000', // inspect 시점 2주 금액 140,000원!
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '01234',
      },
    ];
    const inspA1 = await srv.postJson('/api/kis/recovery/inspect', { id: autoInspectHasAmtId });
    assert.equal(inspA1.status, 200);
    delete h.mockState.brokerOrders[0]!.tot_ccld_amt; // confirm 재조회 시 금액 생략!

    const confA1 = await srv.postJson('/api/kis/recovery/confirm', {
      id: autoInspectHasAmtId,
      evidenceId: inspA1.body.evidenceId,
      brokerId: '41001',
      organization: '01234',
      confirmed: true,
    });
    assert.equal(confA1.status, 200);
    assert.equal(confA1.body.order.filled, 2);
    assert.equal(confA1.body.order.fillAmount, 140_000, '(a-1) 로컬 옛 70,000원이 아니라 inspect 동일 체결량(2주)의 140,000원이 저장되어야 한다');

    // --- (a-2) 수동 확정: 로컬 1주/70,000 -> inspect 1주/70,000 -> 최신 2주/금액생략 => undefined 비움 (절대 70,000 금지!) ---
    const manualQtyChangedId = randomUUID();
    h.store.savePaper({
      requestId: manualQtyChangedId,
      code: '005930',
      side: 'buy',
      qty: 4,
      price: 70_000,
      createdAt: '2026-12-03T01:02:00.000Z',
      tradeDate: '20261203',
      status: 'unknown',
      brokerId: '41002',
      organization: '01234',
      filled: 1,
      fillAmount: 70_000, // 옛 1주 체결 금액!
      remaining: 3,
      message: '불명',
    });
    h.mockState.brokerOrders = [
      {
        odno: '41002',
        ord_dt: '20261203',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02',
        ord_qty: '4',
        ord_unpr: '70000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        tot_ccld_amt: '70000',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '01234',
      },
    ];
    const inspA2 = await srv.postJson('/api/kis/recovery/inspect', { id: manualQtyChangedId });
    assert.equal(inspA2.status, 200);

    // confirm 시점에는 2주 체결로 늘었으나 tot_ccld_amt가 누락됨!
    h.mockState.brokerOrders[0]!.tot_ccld_qty = '2';
    delete h.mockState.brokerOrders[0]!.tot_ccld_amt;

    const confA2 = await srv.postJson('/api/kis/recovery/confirm', {
      id: manualQtyChangedId,
      evidenceId: inspA2.body.evidenceId,
      brokerId: '41002',
      organization: '01234',
      confirmed: true,
      resolution: 'cancelled',
      reason: 'KIS 앱에서 2주 체결·2주 취소 확인',
    });
    assert.equal(confA2.status, 200);
    assert.equal(confA2.body.order.filled, 2);
    assert.equal(
      confA2.body.order.fillAmount,
      undefined,
      '(a-2) 체결량이 1주->2주로 변경되고 최신 금액이 생략되면 옛 1주 금액(70,000원)을 절대 이어붙이지 말고 undefined여야 한다',
    );

    // --- (b) 취소 2주·거부 2주 혼재 행 수동 확정 직후 동일 브로커 행 재조회 시 허위 모순 경보 0건 & 실제 변경 시 1건 ---
    const mixedId = randomUUID();
    h.store.savePaper({
      requestId: mixedId,
      code: '005930',
      side: 'buy',
      qty: 5,
      price: 70_000,
      createdAt: '2026-12-03T01:05:00.000Z',
      tradeDate: '20261203',
      status: 'unknown',
      brokerId: '41003',
      organization: '01234',
      filled: 0,
      remaining: 5,
      message: '불명',
    });
    h.mockState.brokerOrders = [
      {
        odno: '41003',
        ord_dt: '20261203',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02',
        ord_qty: '5',
        ord_unpr: '70000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        tot_ccld_amt: '70000',
        rmn_qty: '0',
        cncl_yn: 'N',
        cncl_cfrm_qty: '2',
        rjct_qty: '2',
        ord_gno_brno: '01234',
      },
    ];
    const inspB = await srv.postJson('/api/kis/recovery/inspect', { id: mixedId });
    const confB = await srv.postJson('/api/kis/recovery/confirm', {
      id: mixedId,
      evidenceId: inspB.body.evidenceId,
      brokerId: '41003',
      organization: '01234',
      confirmed: true,
      resolution: 'rejected',
      reason: '1주 체결·2주 취소·2주 거부 확인 후 거부 종결',
    });
    assert.equal(confB.status, 200);

    // 직후 수량 변화 없는 동일한 브로커 행으로 2회 연속 재조회 -> 허위 reconcile_contradiction 0건!
    await srv.postJson('/api/kis/orders', {});
    await srv.postJson('/api/kis/orders', {});
    assert.equal(
      h.store.paperAudit(mixedId).filter((a) => a.action === 'reconcile_contradiction').length,
      0,
      '(b) 수동 확정 직후 동일한 브로커 행 재조회에서는 허위 reconcile_contradiction 경보가 발생하면 안 된다',
    );

    // 이후 실제로 브로커 수량이 달라지면(예: tot_ccld_qty가 1 -> 2로 변동) 정상적으로 reconcile_contradiction 1건 기록!
    h.mockState.brokerOrders[0]!.tot_ccld_qty = '2';
    h.mockState.brokerOrders[0]!.cncl_cfrm_qty = '1';
    await srv.postJson('/api/kis/orders', {});
    assert.equal(
      h.store.paperAudit(mixedId).filter((a) => a.action === 'reconcile_contradiction').length,
      1,
      '(b) 수동 확정 이후 브로커 행의 실제 수량이 달라지면 reconcile_contradiction 경보가 정상 1건 발생해야 한다',
    );
  } finally {
    await srv.closeServer();
    h.cleanup();
  }
});

// ============================================================================
// 22. [R5-M2] 필수 수량 필드(tot_ccld_qty 소수 · rmn_qty 음수) 오염 시에도 정상 행 보호 및 개별 행 격리
// ============================================================================

test('[R5-M2] 정상 주문 행과 tot_ccld_qty="1.5" 소수 오염 행 · rmn_qty="-1" 음수 오염 행이 한 응답에 함께 왔을 때 dailyOrders가 throw하지 않고 정상 행은 대조 완료되며 오염 행만 quantityInconsistent=true 및 unknown으로 격리된다', async (t) => {
  const h = createPhase0Harness({
    t,
    initialNow: Date.parse('2026-12-03T11:00:00+09:00'),
  });
  const paper = new PaperBroker(h.store, h.kis);
  try {
    const okReqId = randomUUID();
    const decimalFillReqId = randomUUID();
    const negRemReqId = randomUUID();

    h.store.savePaper({
      requestId: okReqId,
      code: '005930',
      side: 'buy',
      qty: 2,
      price: 70_000,
      createdAt: '2026-12-03T01:30:00.000Z',
      tradeDate: '20261203',
      status: 'accepted',
      brokerId: '31001',
      organization: '01234',
      filled: 0,
      remaining: 2,
      message: '정상 접수',
    });
    h.store.savePaper({
      requestId: decimalFillReqId,
      code: '005930',
      side: 'buy',
      qty: 3,
      price: 70_000,
      createdAt: '2026-12-03T01:31:00.000Z',
      tradeDate: '20261203',
      status: 'accepted',
      brokerId: '31002',
      organization: '01234',
      filled: 0,
      remaining: 3,
      message: '접수',
    });
    h.store.savePaper({
      requestId: negRemReqId,
      code: '005930',
      side: 'buy',
      qty: 3,
      price: 70_000,
      createdAt: '2026-12-03T01:32:00.000Z',
      tradeDate: '20261203',
      status: 'accepted',
      brokerId: '31003',
      organization: '01234',
      filled: 0,
      remaining: 3,
      message: '접수',
    });

    h.mockState.brokerOrders = [
      {
        odno: '31001',
        ord_dt: '20261203',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02',
        ord_qty: '2',
        ord_unpr: '70000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '2',
        tot_ccld_amt: '140000',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '01234',
      },
      {
        odno: '31002',
        ord_dt: '20261203',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02',
        ord_qty: '3',
        ord_unpr: '70000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1.5', // 소수 오염!
        rmn_qty: '0',
        cncl_yn: 'Y',
        ord_gno_brno: '01234',
      },
      {
        odno: '31003',
        ord_dt: '20261203',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02',
        ord_qty: '3',
        ord_unpr: '70000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        rmn_qty: '-1', // 음수 오염!
        cncl_yn: 'Y',
        ord_gno_brno: '01234',
      },
    ];

    const refreshed = await paper.refresh(true);
    assert.doesNotThrow(() => paperLedgerSchema.parse({ orders: refreshed.orders }));

    // 동반된 정상 행(31001)은 정상 filled 종결!
    assert.equal(h.store.findPaperOrder(okReqId)?.status, 'filled');

    // 오염 행 2건은 quantityInconsistent=true, cancelled=false로 격리되며 unknown 유지!
    const decBroker = refreshed.brokerOrders.find((r) => r.brokerId === '31002')!;
    assert.equal(decBroker.quantityInconsistent, true);
    assert.equal(decBroker.cancelled, false);
    assert.equal(h.store.findPaperOrder(decimalFillReqId)?.status, 'unknown');

    const negBroker = refreshed.brokerOrders.find((r) => r.brokerId === '31003')!;
    assert.equal(negBroker.quantityInconsistent, true);
    assert.equal(negBroker.cancelled, false);
    assert.equal(h.store.findPaperOrder(negRemReqId)?.status, 'unknown');
  } finally {
    h.cleanup();
  }
});

// ============================================================================
// 23. [R6-B1] managedQty 시간순/합산-후-차감 정합화 및 제출 경계 관리수량 재검증 KisNotSent 차단
// ============================================================================

test('[R6-B1] (a) 관측 사이 관리 1주 + 자체 매수 1주 → 전량 매도 2주 → 외부 매수 1주 시 managedQty=0·managedByAutopilot=false가 되며(매도 이후 자체 매수는 복원), (b) 보호매도 제출 직전 대조에서 관리 수량이 주문 수량 미만으로 줄면 KisNotSent로 차단된다', async (t) => {
  const h = createPhase0Harness({
    t,
    initialNow: Date.parse('2026-12-03T09:20:00+09:00'),
  });
  const acct = h.kis.accountFingerprint();
  seedMasterAndBars(h.store, [
    { code: '005930', name: '삼성전자', sector: '반도체' },
    { code: '000660', name: 'SK하이닉스', sector: '반도체' },
    { code: '035420', name: 'NAVER', sector: '인터넷' },
  ]);
  seedPreOpenBaseline(h.store, acct, '2026-12-03', 10_000_000);
  h.mockState.quotes.set('005930', { price: 70_000, upper: 91_000, lower: 49_000, tickSize: 100 });
  h.mockState.quotes.set('000660', { price: 100_000, upper: 130_000, lower: 70_000, tickSize: 100 });
  h.mockState.quotes.set('035420', { price: 100_000, upper: 130_000, lower: 70_000, tickSize: 100 });

  const srv = await h.startHttpServer();
  try {
    // 1회 매수 한도 100,000원으로 설정하여 005930 돌파 시 정확히 1주만 자체 매수하도록 구성
    await srv.postJson('/api/autopilot/policy', {
      expectedRevision: 1,
      policy: { useChandelierTrail: false, stopLossPct: 3.5, maxOrderAmount: 100_000 },
    });

    // 005930 관리 1주, 000660 관리 1주, 035420은 관리 2주 + 이후 외부 3주 혼합용으로 먼저 2주 명시 인수
    h.mockState.positions = [
      { pdno: '005930', prdt_name: '삼성전자', hldg_qty: '1', ord_psbl_qty: '1', pchs_avg_pric: '70000', prpr: '70000' },
      { pdno: '000660', prdt_name: 'SK하이닉스', hldg_qty: '1', ord_psbl_qty: '1', pchs_avg_pric: '100000', prpr: '100000' },
      { pdno: '035420', prdt_name: 'NAVER', hldg_qty: '2', ord_psbl_qty: '2', pchs_avg_pric: '100000', prpr: '100000' },
    ];
    const armRes = await srv.postJson('/api/autopilot/arm', {
      adoptExistingHoldings: ['005930', '000660', '035420'],
    });
    assert.equal(armRes.status, 200);
    const ws = h.sockets.at(-1)!;
    ws.emit('open');
    ws.acknowledgeAll(armRes.body.autopilot.signalBook.subscribedCodes, CANARY.htsId);
    await new Promise((r) => setTimeout(r, 30));

    // --- (a-1) 관측 사이: 005930 관리 1주 + 자체 매수 1주 체결 → 전량 매도 2주 체결 → 외부 매수 1주 체결 (최종 계좌 1주) ---
    h.store.reserveAutopilotClaim({
      signalKey: 'r6-b1-samsung-window-ap-buy-sig',
      requestId: 'r6-b1-samsung-window-ap-buy',
      account: acct,
      day: '2026-12-03',
      code: '005930',
      side: 'buy',
      intent: 'entry',
      reservedAmount: 74_000,
      createdAt: '2026-12-03T00:20:02.000Z',
    });
    h.store.updateAutopilotClaimStatus('r6-b1-samsung-window-ap-buy', 'filled');
    h.store.savePaper({
      requestId: 'r6-b1-samsung-window-ap-buy',
      code: '005930',
      side: 'buy',
      qty: 1,
      price: 74_000,
      createdAt: '2026-12-03T00:20:02.000Z',
      tradeDate: '20261203',
      status: 'filled',
      brokerId: '91009',
      organization: '01234',
      filled: 1,
      remaining: 0,
      message: '관측 사이 자체 매수 1주 체결',
    });
    h.mockState.brokerOrders.push(
      {
        odno: '91009',
        ord_dt: '20261203',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02',
        ord_qty: '1',
        ord_unpr: '74000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        tot_ccld_amt: '74000',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '01234',
      },
      {
        odno: '91010',
        ord_dt: '20261203',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '01', // 전량 매도 2주 (1 + 1 - 2 = 0!)
        ord_qty: '2',
        ord_unpr: '74500',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '2',
        tot_ccld_amt: '149000',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '01234',
      },
      {
        odno: '91011',
        ord_dt: '20261203',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02', // 외부 수동 매수 1주
        ord_qty: '1',
        ord_unpr: '74200',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        tot_ccld_amt: '74200',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '01234',
      },
    );

    // --- (a-2) 역순 대조: 000660은 먼저 매도 1주(09:20:04) 체결 후 그 이후 시각(09:20:10)에 자체 매수 1주 체결 (최종 계좌 1주) ---
    h.store.savePaper({
      requestId: 'r6-b1-hynix-early-sell',
      code: '000660',
      side: 'sell',
      qty: 1,
      price: 100_000,
      createdAt: '2026-12-03T00:20:04.000Z',
      tradeDate: '20261203',
      status: 'filled',
      brokerId: '91020',
      organization: '01234',
      filled: 1,
      remaining: 0,
      message: '선행 매도 체결',
    });
    h.store.reserveAutopilotClaim({
      signalKey: 'r6-b1-hynix-later-ap-buy-sig',
      requestId: 'r6-b1-hynix-later-ap-buy',
      account: acct,
      day: '2026-12-03',
      code: '000660',
      side: 'buy',
      intent: 'entry',
      reservedAmount: 101_000,
      createdAt: '2026-12-03T00:20:10.000Z',
    });
    h.store.updateAutopilotClaimStatus('r6-b1-hynix-later-ap-buy', 'filled');
    h.store.savePaper({
      requestId: 'r6-b1-hynix-later-ap-buy',
      code: '000660',
      side: 'buy',
      qty: 1,
      price: 101_000,
      createdAt: '2026-12-03T00:20:10.000Z', // 매도(09:20:04) 이후 시각에 발생한 자체 매수!
      tradeDate: '20261203',
      status: 'filled',
      brokerId: '91021',
      organization: '01234',
      filled: 1,
      remaining: 0,
      message: '후행 자체 매수 체결',
    });
    h.mockState.brokerOrders.push(
      {
        odno: '91020',
        ord_dt: '20261203',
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
        ord_gno_brno: '01234',
      },
      {
        odno: '91021',
        ord_dt: '20261203',
        pdno: '000660',
        prdt_name: 'SK하이닉스',
        sll_buy_dvsn_cd: '02',
        ord_qty: '1',
        ord_unpr: '101000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        tot_ccld_amt: '101000',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '01234',
      },
    );

    // 035420은 관리 2주 + 외부 3주 추가되어 총 5주 보유로 설정 (후속 (b) 검증용)
    h.mockState.positions = [
      { pdno: '005930', prdt_name: '삼성전자', hldg_qty: '1', ord_psbl_qty: '1', pchs_avg_pric: '74200', prpr: '74200' },
      { pdno: '000660', prdt_name: 'SK하이닉스', hldg_qty: '1', ord_psbl_qty: '1', pchs_avg_pric: '101000', prpr: '101000' },
      { pdno: '035420', prdt_name: 'NAVER', hldg_qty: '5', ord_psbl_qty: '5', pchs_avg_pric: '100000', prpr: '100000' },
    ];
    h.setNow(Date.parse('2026-12-03T09:20:15+09:00'));
    await srv.postJson('/api/kis/orders', {});

    const snapAfterWindow = (await srv.getJson('/api/autopilot')).body;
    const posSamsung = snapAfterWindow.positions.find((p: { code: string }) => p.code === '005930');
    assert.equal(
      posSamsung?.managedQty,
      0,
      '(a-1) 관리 1주 + 자체 매수 1주 → 전량 매도 2주 → 외부 매수 1주 시 1+1-2=0으로 managedQty===0이어야 한다',
    );
    assert.equal(
      posSamsung?.managedByAutopilot,
      false,
      '(a-1) 전량 매도로 자체 보유분이 소진된 뒤 들어온 외부 매수 1주는 managedByAutopilot=false여야 한다',
    );

    const posHynix = snapAfterWindow.positions.find((p: { code: string }) => p.code === '000660');
    assert.equal(
      posHynix?.managedQty,
      1,
      '(a-2) 매도 이후 시각에 체결된 자체 매수 1주는 시간순 시계열에 따라 managedQty=1로 보존되어야 한다',
    );
    assert.equal(posHynix?.managedByAutopilot, true);

    // --- (b) 보호매도 제출 직전 대조에서 관리 수량이 주문 수량(2주) 미만(1주)으로 줄면 KisNotSent 차단 ---
    const curRev = snapAfterWindow.revision as number;
    await srv.postJson('/api/autopilot/policy', {
      expectedRevision: curRev,
      policy: { maxOrderAmount: 1_000_000 },
    });
    const posNaverBefore = ((await srv.getJson('/api/autopilot')).body.positions as Array<{
      code: string;
      qty: number;
      managedQty?: number;
    }>).find((p) => p.code === '035420');
    assert.equal(posNaverBefore?.qty, 5);
    assert.equal(posNaverBefore?.managedQty, 2);

    // 아직 로컬 DB에는 반영되지 않은 상태에서 브로커에서 035420 1주가 매도 체결됨 (계좌 잔고 4주 >= 2주지만 관리 수량은 2->1주로 감소!)
    h.mockState.brokerOrders.push({
      odno: '91030',
      ord_dt: '20261203',
      pdno: '035420',
      prdt_name: 'NAVER',
      sll_buy_dvsn_cd: '01',
      ord_qty: '1',
      ord_unpr: '99500',
      ord_dvsn_cd: '00',
      tot_ccld_qty: '1',
      tot_ccld_amt: '99500',
      rmn_qty: '0',
      cncl_yn: 'N',
      ord_gno_brno: '01234',
    });
    h.mockState.positions = [
      { pdno: '005930', prdt_name: '삼성전자', hldg_qty: '1', ord_psbl_qty: '1', pchs_avg_pric: '74200', prpr: '74200' },
      { pdno: '000660', prdt_name: 'SK하이닉스', hldg_qty: '1', ord_psbl_qty: '1', pchs_avg_pric: '101000', prpr: '101000' },
      { pdno: '035420', prdt_name: 'NAVER', hldg_qty: '4', ord_psbl_qty: '4', pchs_avg_pric: '100000', prpr: '100000' },
    ];

    const naverSellsBefore = h.submittedOrders.filter((o) => o.body.PDNO === '035420' && o.tr === 'VTTC0011U').length;
    const protQuotaBefore = h.store.autopilotDailyAttemptCount(acct, '2026-12-03', 'protective_exit');

    // 급락 틱(94,000원 < 손절선 96,500원) 발송 -> 계획 시점에는 2주 주문으로 진입하나 submit() 내부 대조 직후 remainingManagedCap(1) < 2로 KisNotSent 차단!
    h.mockState.quotes.set('035420', { price: 94_000, upper: 130_000, lower: 70_000, tickSize: 100 });
    h.setNow(Date.parse('2026-12-03T09:20:20+09:00'));
    ws.frame(buildWsPriceFrame('035420', 94_000, 50, '092020', '20261203'));
    await new Promise((r) => setTimeout(r, 90));

    const naverSellsAfter = h.submittedOrders.filter((o) => o.body.PDNO === '035420' && o.tr === 'VTTC0011U').length;
    assert.equal(
      naverSellsAfter,
      naverSellsBefore,
      '(b) 제출 직전 브로커 대조에서 관리 가능 수량이 1주로 줄어들면 2주 보호매도는 KisNotSent로 즉시 차단되어 외부 주식을 과매도하지 않아야 한다',
    );
    const snapAfterBlockedSell = (await srv.getJson('/api/autopilot')).body;
    assert.equal(
      snapAfterBlockedSell.events.some(
        (e: { kind: string; code?: string; detail: string }) =>
          e.kind === 'order_blocked' && e.code === '035420' && e.detail.includes('자율 관리 가능 수량(1주)'),
      ),
      true,
      '(b) KisNotSent 사유(최신 대조 결과 자율 관리 가능 수량 부족)가 자율운용 이벤트로 정확히 기록되어야 한다',
    );
    assert.equal(
      h.store.autopilotDailyAttemptCount(acct, '2026-12-03', 'protective_exit'),
      protQuotaBefore,
      '(b) KisNotSent로 차단된 보호매도는 보호청산 일일 쿼터를 소모하지 않아야 한다',
    );

    // 이어서 미전송 백오프 쿨다운(15초) 경과 후 다음 손절 틱에서는 갱신된 managedQty(1주)로 정확히 1주 보호매도가 정상 집행됨!
    h.setNow(Date.parse('2026-12-03T09:20:40+09:00'));
    ws.frame(buildWsPriceFrame('035420', 93_500, 80, '092040', '20261203'));
    await new Promise((r) => setTimeout(r, 90));
    const naverCapSells = h.submittedOrders.filter((o) => o.body.PDNO === '035420' && o.tr === 'VTTC0011U');
    assert.equal(
      naverCapSells.length,
      1,
      '(b) 미전송 백오프 경과 후 재시도에서는 갱신된 managedQty(1주)로 정확히 1주 보호매도가 발주되어야 한다',
    );
    assert.equal(naverCapSells[0]!.body.ORD_QTY, '1');
  } finally {
    await srv.closeServer();
    h.cleanup();
  }
});

// ============================================================================
// 24. [R6-M1] 구 체결키(b:YYYYMMDD:000123) -> 신 체결키(b:YYYYMMDD:orgNo:번호) 하위호환 중복 차감 방지
// ============================================================================

test('[R6-M1] DB에 R4 이전 구 포맷 키 b:YYYYMMDD:000123이 이미 저장된 상태에서 동일 매도 주문(orgNo 포함)이 다시 관측돼도 managedQty가 1->0으로 중복 차감되지 않는다', async (t) => {
  const h = createPhase0Harness({
    t,
    initialNow: Date.parse('2026-12-03T10:30:00+09:00'),
  });
  const acct = h.kis.accountFingerprint();
  seedMasterAndBars(h.store, [{ code: '005930', name: '삼성전자', sector: '반도체' }]);
  seedPreOpenBaseline(h.store, acct, '2026-12-03', 10_000_000);
  h.mockState.quotes.set('005930', { price: 70_000, upper: 91_000, lower: 49_000, tickSize: 100 });

  const srv = await h.startHttpServer();
  try {
    // 2주 중 1주는 이미 매도 체결되어 managedQty=1이 남은 상태이며, DB에는 구 포맷 키 b:20261203:000123이 저장되어 있음!
    h.store.saveAutopilotPosition(acct, {
      code: '005930',
      name: '삼성전자',
      kind: 'stock',
      qty: 1,
      sellableQty: 1,
      averagePrice: 70_000,
      currentPrice: 70_000,
      highestPrice: 70_000,
      atrValue: 700,
      stopLossPrice: 67_550,
      chandelierStopPrice: null,
      effectiveStopPrice: 67_550,
      takeProfitPrice: 75_600,
      distanceToStopPct: 3.62,
      entryDay: '2026-12-03',
      carriedOver: false,
      managedByAutopilot: true,
      managedQty: 1,
      updatedAt: '2026-12-03T01:25:00.000Z',
    });
    h.store['db']
      .prepare(
        `INSERT INTO autopilot_position_tracking (account, code, managed_qty, sell_fills_json, ap_buy_fills_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        acct,
        '005930',
        1,
        JSON.stringify({ 'b:20261203:000123': 1 }),
        JSON.stringify({}),
        '2026-12-03T01:25:00.000Z',
      );

    // 브로커 조회에 동일한 주문(org_gno_brno: '01234', odno: '000123', tot_ccld_qty: '1')이 계속 존재함
    h.mockState.positions = [
      { pdno: '005930', prdt_name: '삼성전자', hldg_qty: '1', ord_psbl_qty: '1', pchs_avg_pric: '70000', prpr: '70000' },
    ];
    h.mockState.brokerOrders = [
      {
        odno: '000123',
        ord_dt: '20261203',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '01',
        ord_qty: '1',
        ord_unpr: '70500',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        tot_ccld_amt: '70500',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '01234',
      },
    ];

    // 1) 비가동(disarmed) 상태 대조에서도 1 -> 0 중복 차감이 발생하지 않아야 함!
    await srv.postJson('/api/kis/orders', {});
    const posAfterDisarmedRefresh = h.store.autopilotPositions(acct).find((p) => p.code === '005930');
    assert.equal(
      posAfterDisarmedRefresh?.managedQty,
      1,
      '비가동 대조에서 구 포맷 키 b:20261203:000123과 동일 주문이 중복 차감되면 안 된다',
    );
    assert.equal(posAfterDisarmedRefresh?.managedByAutopilot, true);

    // 구 포맷 키를 다시 시드한 뒤 가동(arm -> syncPositionsFromConnection) 경로에서도 중복 차감 0건 검증!
    h.store['db']
      .prepare(
        'UPDATE autopilot_position_tracking SET managed_qty=1, sell_fills_json=? WHERE account=? AND code=?',
      )
      .run(JSON.stringify({ 'b:20261203:000123': 1 }), acct, '005930');

    const armRes = await srv.postJson('/api/autopilot/arm', { adoptExistingHoldings: [] });
    assert.equal(armRes.status, 200);
    const posAfterArm = armRes.body.autopilot.positions.find((p: { code: string }) => p.code === '005930');
    assert.equal(
      posAfterArm?.managedQty,
      1,
      '가동(syncPositionsFromConnection)에서도 구 포맷 키 b:20261203:000123이 중복 차감되지 않고 managedQty=1이 유지되어야 한다',
    );
    assert.equal(posAfterArm?.managedByAutopilot, true);
  } finally {
    await srv.closeServer();
    h.cleanup();
  }
});

// ============================================================================
// 25. [R6-M2] 수동 확정 후 실제 취소/거부 수량 변경 시 종결 원장 덮어쓰기 금지 및 reconcile_contradiction 경보
// ============================================================================

test('[R6-M2] 취소 2주 / 거부 2주 수동 rejected 확정 직후 브로커 응답이 취소 0주 / 거부 4주로 변경되면 종결 원장 원수량(2, 2)을 덮어쓰지 않고 reconcile_contradiction 경보를 정확히 1건 기록한다', async (t) => {
  const h = createPhase0Harness({
    t,
    initialNow: Date.parse('2026-12-03T11:15:00+09:00'),
  });
  const srv = await h.startHttpServer();
  try {
    const reqId = randomUUID();
    h.store.savePaper({
      requestId: reqId,
      code: '005930',
      side: 'buy',
      qty: 5,
      price: 70_000,
      createdAt: '2026-12-03T02:10:00.000Z',
      tradeDate: '20261203',
      status: 'unknown',
      brokerId: '61001',
      organization: '01234',
      filled: 0,
      remaining: 5,
      message: '응답 불명',
    });
    h.mockState.brokerOrders = [
      {
        odno: '61001',
        ord_dt: '20261203',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02',
        ord_qty: '5',
        ord_unpr: '70000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        tot_ccld_amt: '70000',
        rmn_qty: '0',
        cncl_yn: 'N',
        cncl_cfrm_qty: '2',
        rjct_qty: '2',
        ord_gno_brno: '01234',
      },
    ];

    const insp = await srv.postJson('/api/kis/recovery/inspect', { id: reqId });
    assert.equal(insp.status, 200);
    const conf = await srv.postJson('/api/kis/recovery/confirm', {
      id: reqId,
      evidenceId: insp.body.evidenceId,
      brokerId: '61001',
      organization: '01234',
      confirmed: true,
      resolution: 'rejected',
      reason: '취소 2주·거부 2주 수동 확인 종결',
    });
    assert.equal(conf.status, 200);
    assert.equal(h.store.findPaperOrder(reqId)?.confirmedCancelQty, 2);
    assert.equal(h.store.findPaperOrder(reqId)?.rejectedQty, 2);

    // 다음 refresh에서 브로커 응답이 취소 0주 / 거부 4주로 실제 변경됨! (동일 status='rejected'이지만 수량 분포가 변경!)
    h.mockState.brokerOrders = [
      {
        odno: '61001',
        ord_dt: '20261203',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02',
        ord_qty: '5',
        ord_unpr: '70000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        tot_ccld_amt: '70000',
        rmn_qty: '0',
        cncl_yn: 'N',
        cncl_cfrm_qty: '0',
        rjct_qty: '4',
        ord_gno_brno: '01234',
      },
    ];

    const refRes = await srv.postJson('/api/kis/orders', {});
    assert.equal(refRes.status, 200);

    // 1) 종결 원장의 기존 원수량(confirmedCancelQty=2, rejectedQty=2)은 절대 덮어써지지 않고 불변 보존!
    const preserved = h.store.findPaperOrder(reqId)!;
    assert.equal(preserved.status, 'rejected');
    assert.equal(preserved.filled, 1);
    assert.equal(
      preserved.confirmedCancelQty,
      2,
      '수동 확정된 종결 원장의 confirmedCancelQty=2가 0으로 덮어써지면 안 된다',
    );
    assert.equal(
      preserved.rejectedQty,
      2,
      '수동 확정된 종결 원장의 rejectedQty=2가 4로 덮어써지면 안 된다',
    );

    // 2) reconcile_contradiction 감사 및 에러 경보가 정확히 1건 기록되어야 함!
    const contradictions = h.store
      .paperAudit(reqId)
      .filter((a) => a.action === 'reconcile_contradiction');
    assert.equal(
      contradictions.length,
      1,
      '취소 2/거부 2에서 취소 0/거부 4로 변경되면 reconcile_contradiction 경보가 정확히 1건 기록되어야 한다',
    );
    assert.equal(
      h.store.read().events.some((e) => e.title === '종결 주문 사후 대조 모순 감지' && e.level === 'error'),
      true,
    );
  } finally {
    await srv.closeServer();
    h.cleanup();
  }
});

// ============================================================================
// 26. [R6-M3] 원장 외 외부 손상 브로커 주문(rmn_qty="-1") 위험 스냅샷 경고 및 신규 주문 Fail-Closed 차단
// ============================================================================

test('[R6-M3] 로컬 원장에 없는 외부 브로커 주문이 rmn_qty="-1"로 수신되면 위험 스냅샷에 손상·불명 경고가 노출되고 신규 주문이 Fail-Closed 차단된다', async (t) => {
  const h = createPhase0Harness({
    t,
    initialNow: Date.parse('2026-12-03T11:30:00+09:00'),
  });
  const acct = h.kis.accountFingerprint();
  seedMasterAndBars(h.store, [{ code: '005930', name: '삼성전자', sector: '반도체' }]);
  seedPreOpenBaseline(h.store, acct, '2026-12-03', 10_000_000);
  h.mockState.quotes.set('005930', { price: 70_000, upper: 91_000, lower: 49_000, tickSize: 100 });

  const srv = await h.startHttpServer();
  try {
    // 로컬 원장은 완전히 비어 있으나(unresolvedCount === 0), KIS 당일 조회에 외부 손상 주문(rmn_qty="-1") 1건이 존재!
    assert.equal(h.store.paperOrdersAll().length, 0);
    h.mockState.brokerOrders = [
      {
        odno: '71099',
        ord_dt: '20261203',
        pdno: '000660',
        prdt_name: 'SK하이닉스',
        sll_buy_dvsn_cd: '02',
        ord_qty: '3',
        ord_unpr: '100000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        rmn_qty: '-1', // 음수 손상 행 -> quantityInconsistent: true, remaining: 0
        cncl_yn: 'N',
        ord_gno_brno: '01234',
      },
    ];

    const refRes = await srv.postJson('/api/kis/orders', {});
    assert.equal(refRes.status, 200);

    // 1) GET /api/state의 paperRisk 위험 스냅샷 및 워크스페이스 이벤트에 외부 손상·불명 경고가 명시적으로 노출되어야 함!
    const stateRes = await srv.getJson('/api/state');
    assert.equal(stateRes.status, 200);
    const paperRisk = stateRes.body.paperRisk;
    assert.equal(paperRisk?.inconsistentBrokerOrderCount, 1);
    assert.equal(paperRisk?.inconsistentBrokerOrders?.length, 1);
    assert.equal(paperRisk?.inconsistentBrokerOrders?.[0]?.brokerId, '71099');
    assert.equal(typeof paperRisk?.warning === 'string' && paperRisk.warning.includes('손상'), true);
    assert.equal(
      h.store.read().events.some((e) => e.title === '외부 브로커 주문 수량 손상 감지' && e.level === 'error'),
      true,
    );

    // 2) 수동 신규 주문 제출 시도 -> 브로커 전송 0건으로 Fail-Closed 차단!
    const manualOrderRes = await srv.postJson('/api/kis/order', {
      requestId: randomUUID(),
      code: '005930',
      side: 'buy',
      qty: 1,
      price: 70_000,
    });
    assert.notEqual(manualOrderRes.status, 200);
    assert.equal(
      String(manualOrderRes.body.error ?? '').includes('손상'),
      true,
      '외부 손상 브로커 주문이 존재하면 수동 신규 주문이 Fail-Closed 차단되어야 한다',
    );
    assert.equal(h.submittedOrders.length, 0);

    // 3) 자율운용 신규 진입 매수도 브로커 전송 0건(KisNotSent)으로 Fail-Closed 차단!
    const armRes = await srv.postJson('/api/autopilot/arm', { adoptExistingHoldings: [] });
    assert.equal(armRes.status, 200);
    const ws = h.sockets.at(-1)!;
    ws.emit('open');
    ws.acknowledgeAll(armRes.body.autopilot.signalBook.subscribedCodes, CANARY.htsId);
    await new Promise((r) => setTimeout(r, 30));

    h.mockState.quotes.set('005930', { price: 74_000, upper: 91_000, lower: 49_000, tickSize: 100 });
    h.setNow(Date.parse('2026-12-03T11:30:05+09:00'));
    ws.frame(buildWsPriceFrame('005930', 74_000, 40, '113004', '20261203'));
    await new Promise((r) => setTimeout(r, 80));

    assert.equal(
      h.submittedOrders.length,
      0,
      '외부 손상 브로커 주문이 존재할 때 자율운용 신규 매수도 KisNotSent로 Fail-Closed 차단되어야 한다',
    );
  } finally {
    await srv.closeServer();
    h.cleanup();
  }
});

// ============================================================================
// 27. [R7-B1] 전일 마지막 관측 ~ 익일 재가동 관측 공백의 거래일 구간(D-1~D) 브로커 체결 조회
// ============================================================================

test('[R7-B1] 전일(D-1) 마지막 관측(관리 1주) 이후 전일 장마감 전 외부 전량 매도 1주 + 외부 재매수 1주가 발생하고 익일(D) 재가동하면 D-1~D 구간 브로커 체결이 조회되어 외부 1주는 managedQty=0·managedByAutopilot=false가 된다', async (t) => {
  const h = createPhase0Harness({
    t,
    initialNow: Date.parse('2026-12-03T14:00:00+09:00'),
  });
  const acct = h.kis.accountFingerprint();
  seedMasterAndBars(
    h.store,
    [{ code: '005930', name: '삼성전자', sector: '반도체' }],
    '20261203',
  );
  seedPreOpenBaseline(h.store, acct, '2026-12-03', 10_000_000);
  h.mockState.quotes.set('005930', { price: 70_000, upper: 91_000, lower: 49_000, tickSize: 100 });

  const srv = await h.startHttpServer();
  try {
    // 1) D-1(2026-12-03) 14:00 KST: 005930 1주를 명시 인수로 가동(마지막 관측)한 뒤 해제
    h.mockState.positions = [
      { pdno: '005930', prdt_name: '삼성전자', hldg_qty: '1', ord_psbl_qty: '1', pchs_avg_pric: '70000', prpr: '70000' },
    ];
    const armD1 = await srv.postJson('/api/autopilot/arm', { adoptExistingHoldings: ['005930'] });
    assert.equal(armD1.status, 200);
    assert.equal(armD1.body.autopilot.positions[0]?.managedQty, 1);
    assert.equal(armD1.body.autopilot.positions[0]?.managedByAutopilot, true);
    await srv.postJson('/api/autopilot/disarm', {});

    // 2) D-1 장마감 전(15:10 KST, 관측 공백 구간): 외부에서 전량 매도 1주 + 외부 재매수 1주 발생!
    //    (주의: ord_dt는 전일 '20261203'이므로 익일 '20261204' 단일일 조회만으로는 절대 보이지 않음!)
    h.mockState.brokerOrders.push(
      {
        odno: '88001',
        ord_dt: '20261203',
        ord_tmd: '151000',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '01',
        ord_qty: '1',
        ord_unpr: '70500',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        tot_ccld_amt: '70500',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '01234',
      },
      {
        odno: '88002',
        ord_dt: '20261203',
        ord_tmd: '151500',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02',
        ord_qty: '1',
        ord_unpr: '71000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        tot_ccld_amt: '71000',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '01234',
      },
    );
    h.mockState.positions = [
      { pdno: '005930', prdt_name: '삼성전자', hldg_qty: '1', ord_psbl_qty: '1', pchs_avg_pric: '71000', prpr: '71000' },
    ];

    // 3) 익일 D(2026-12-04) 개장 후 재가동 준비
    h.rtConfig.session.date = '2026-12-04';
    const barsD = buildConfirmedBars('005930', '20261204', 75, 'uptrend_breakout');
    h.store.saveMorningScanSymbol('005930', barsD.at(-1)!.date, 'cal-hash-v1', 'passed', barsD);
    seedPreOpenBaseline(h.store, acct, '2026-12-04', 10_000_000);
    h.setNow(Date.parse('2026-12-04T09:10:00+09:00'));
    h.dailyOrderQueries.length = 0;

    const armD2 = await srv.postJson('/api/autopilot/arm', { adoptExistingHoldings: [] });
    assert.equal(armD2.status, 200);

    // 실제로 INQR_STRT_DT='20261203', INQR_END_DT='20261204' 구간 조회가 호출되었는지 검증!
    assert.equal(
      h.dailyOrderQueries.some((q) => q.start === '20261203' && q.end === '20261204'),
      true,
      '직전 관측일(20261203) ~ 당일(20261204) 구간에 대한 KIS dailyOrders 기간 조회가 수행되어야 한다',
    );

    const posD2 = armD2.body.autopilot.positions.find((p: { code: string }) => p.code === '005930');
    assert.equal(
      posD2?.managedQty,
      0,
      '전일 관측 공백 중 발생한 전량 매도가 반영되어 외부 재매수 1주의 managedQty는 0이어야 한다',
    );
    assert.equal(
      posD2?.managedByAutopilot,
      false,
      '전일 전량 청산 후 외부 재매수된 1주는 익일 재가동 시 managedByAutopilot=false여야 한다',
    );

    // 익일 급락 틱에도 비관리 외부 보유 1주에 대해 보호매도가 발주되지 않아야 함!
    const ws = h.sockets.at(-1)!;
    ws.emit('open');
    ws.acknowledgeAll(armD2.body.autopilot.signalBook.subscribedCodes, CANARY.htsId);
    await new Promise((r) => setTimeout(r, 30));

    h.mockState.quotes.set('005930', { price: 65_000, upper: 91_000, lower: 49_000, tickSize: 100 });
    h.setNow(Date.parse('2026-12-04T09:10:05+09:00'));
    ws.frame(buildWsPriceFrame('005930', 65_000, 35, '091004', '20261204'));
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(
      h.submittedOrders.filter((o) => o.body.PDNO === '005930' && o.tr === 'VTTC0011U').length,
      0,
    );
  } finally {
    await srv.closeServer();
    h.cleanup();
  }
});

// ============================================================================
// 28. [R7-M1] ord_tmd 메타데이터 보존 및 동일 거래일 브로커 매도 Fail-Closed 하한
// ============================================================================

test('[R7-M1] dailyOrders는 ord_tmd 시각 메타데이터를 보존하되, 동일 거래일 내 브로커 매도는 ord_tmd 체결순을 가정하지 않고 Fail-Closed 하한(max(0, managed+apBuy-sell))을 적용한다', async (t) => {
  const h = createPhase0Harness({
    t,
    initialNow: Date.parse('2026-12-03T10:00:00+09:00'),
  });
  const acct = h.kis.accountFingerprint();
  seedMasterAndBars(h.store, [
    { code: '005930', name: '삼성전자', sector: '반도체' },
    { code: '000660', name: 'SK하이닉스', sector: '반도체' },
    { code: '035420', name: 'NAVER', sector: '인터넷' },
  ]);
  seedPreOpenBaseline(h.store, acct, '2026-12-03', 10_000_000);

  const srv = await h.startHttpServer();
  try {
    // 초기 포지션 시드:
    // - 005930: priorAcc=1, priorMgd=1, apBuy=1, sell=2 -> max(0, 1+1-2) = 0
    // - 000660: priorAcc=2(관리 1 + 외부 1), priorMgd=1, apBuy=1, sell=2(ord_tmd=091000) -> 동일일이므로 Fail-Closed 0
    // - 035420: priorAcc=1, priorMgd=1, apBuy=1, sell=1 -> 순서 무관 1+1-1 = 1 보존!
    const seedPos = (code: string, name: string, qty: number, managedQty: number) => {
      h.store.saveAutopilotPosition(acct, {
        code,
        name,
        kind: 'stock',
        qty,
        sellableQty: qty,
        averagePrice: 70_000,
        currentPrice: 70_000,
        highestPrice: 70_000,
        atrValue: 700,
        stopLossPrice: 67_550,
        chandelierStopPrice: null,
        effectiveStopPrice: 67_550,
        takeProfitPrice: 75_600,
        distanceToStopPct: 3.62,
        entryDay: '2026-12-03',
        carriedOver: false,
        managedByAutopilot: true,
        managedQty,
        updatedAt: '2026-12-03T00:01:00.000Z',
      });
      h.store['db']
        .prepare(
          `INSERT INTO autopilot_position_tracking (account, code, managed_qty, sell_fills_json, ap_buy_fills_json, updated_at)
           VALUES (?, ?, ?, '{}', '{}', '2026-12-03T00:01:00.000Z')`,
        )
        .run(acct, code, managedQty);
    };
    seedPos('005930', '삼성전자', 1, 1); // 케이스 X: priorAcc=1, priorMgd=1
    seedPos('000660', 'SK하이닉스', 2, 1); // 케이스 Y: priorAcc=2(관리1+외부1), priorMgd=1
    seedPos('035420', 'NAVER', 1, 1); // ord_tmd 검증

    // 세 종목 모두 당일 09:15 KST에 자체 매수 1주 체결 기록
    for (const [idx, code] of ['005930', '000660', '035420'].entries()) {
      const reqId = `r7-m1-ap-buy-${code}`;
      const odno = `8901${idx}`;
      h.store.reserveAutopilotClaim({
        signalKey: `r7-m1-sig-${code}`,
        requestId: reqId,
        account: acct,
        day: '2026-12-03',
        code,
        side: 'buy',
        intent: 'entry',
        reservedAmount: 72_000,
        createdAt: '2026-12-03T00:15:00.000Z', // 09:15:00 KST
      });
      h.store.updateAutopilotClaimStatus(reqId, 'filled');
      h.store.savePaper({
        requestId: reqId,
        code,
        side: 'buy',
        qty: 1,
        price: 72_000,
        createdAt: '2026-12-03T00:15:00.000Z',
        tradeDate: '20261203',
        status: 'filled',
        brokerId: odno,
        organization: '01234',
        filled: 1,
        remaining: 0,
        message: '자체 매수 1주 체결',
      });
      h.mockState.brokerOrders.push({
        odno,
        ord_dt: '20261203',
        ...(code === '035420' ? { ord_tmd: '091500' } : {}),
        pdno: code,
        prdt_name: code,
        sll_buy_dvsn_cd: '02',
        ord_qty: '1',
        ord_unpr: '72000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        tot_ccld_amt: '72000',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '01234',
      });
    }

    // - 케이스 X (005930): 시각 없는 브로커 매도 2주 + 외부 매수 1주 -> finalAcc=1
    // - 케이스 Y (000660): 시각 없는 브로커 매도 2주 (외부 추가매수 없음) -> finalAcc=1 (2 - 2 + 1 = 1!)
    // - ord_tmd 케이스 (035420): 브로커 매도 1주(ord_tmd='090500', 즉 자체매수 09:15보다 앞!) + 외부 매수 1주(ord_tmd='093000') -> finalAcc=2 (자체매수 1주 생존!)
    h.mockState.brokerOrders.push(
      {
        odno: '89101',
        ord_dt: '20261203',
        // ord_tmd 없음!
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '01',
        ord_qty: '2',
        ord_unpr: '72500',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '2',
        tot_ccld_amt: '145000',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '01234',
      },
      {
        odno: '89102',
        ord_dt: '20261203',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02', // 외부 재매수 1주
        ord_qty: '1',
        ord_unpr: '72200',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        tot_ccld_amt: '72200',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '01234',
      },
      {
        odno: '89201',
        ord_dt: '20261203',
        ord_tmd: '091000', // 자체매수(09:15:00) 이전 시각 명시!
        pdno: '000660',
        prdt_name: 'SK하이닉스',
        sll_buy_dvsn_cd: '01',
        ord_qty: '2',
        ord_unpr: '72500',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '2',
        tot_ccld_amt: '145000',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '01234',
      },
      {
        odno: '89301',
        ord_dt: '20261203',
        ord_tmd: '090500', // 자체매수(09:15:00) 이전 시각이 명시된 브로커 매도!
        pdno: '035420',
        prdt_name: 'NAVER',
        sll_buy_dvsn_cd: '01',
        ord_qty: '1',
        ord_unpr: '71000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        tot_ccld_amt: '71000',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '01234',
      },
      {
        odno: '89302',
        ord_dt: '20261203',
        ord_tmd: '093000',
        pdno: '035420',
        prdt_name: 'NAVER',
        sll_buy_dvsn_cd: '02', // 외부 추가 매수 1주
        ord_qty: '1',
        ord_unpr: '73000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        tot_ccld_amt: '73000',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '01234',
      },
    );

    h.mockState.positions = [
      { pdno: '005930', prdt_name: '삼성전자', hldg_qty: '1', ord_psbl_qty: '1', pchs_avg_pric: '72200', prpr: '72200' },
      { pdno: '000660', prdt_name: 'SK하이닉스', hldg_qty: '1', ord_psbl_qty: '1', pchs_avg_pric: '72000', prpr: '72000' },
      { pdno: '035420', prdt_name: 'NAVER', hldg_qty: '2', ord_psbl_qty: '2', pchs_avg_pric: '72500', prpr: '72500' },
    ];

    // dailyOrders가 ord_tmd를 orderTime으로 보존하는지 직접 확인
    const parsedDaily = await h.kis.dailyOrders('20261203');
    assert.equal(parsedDaily.find((r) => r.brokerId === '89301')?.orderTime, '090500');

    const armRes = await srv.postJson('/api/autopilot/arm', { adoptExistingHoldings: [] });
    assert.equal(armRes.status, 200);
    const positions = armRes.body.autopilot.positions as Array<{
      code: string;
      managedQty?: number;
      managedByAutopilot: boolean;
    }>;

    // 케이스 X: priorAcc=1, priorMgd=1, autoBuy=1, sell=2(시각없음), finalAcc=1 -> managedQty === 0
    const posX = positions.find((p) => p.code === '005930');
    assert.equal(posX?.managedQty, 0, '케이스 X: priorAcc(1) < sell(2)이므로 자체 매수 이후 매도로 차감되어 managedQty=0이어야 한다');
    assert.equal(posX?.managedByAutopilot, false);

    // 케이스 Y(동일 거래일): priorAcc=2(관리1+외부1), sell=2(ord_tmd=091000), autoBuy=1, finalAcc=1
    // KIS ord_tmd는 주문 제출 시각이지 체결 시각이 아니므로 동일일 Fail-Closed 하한 managedQty === 0, managedByAutopilot === false
    const posY = positions.find((p) => p.code === '000660');
    assert.equal(
      posY?.managedQty,
      0,
      '케이스 Y: 동일 거래일 내 혼합 보유 매도 2주 + 자체 매수 1주는 ord_tmd로 체결순 증명이 불가하므로 Fail-Closed managedQty=0이어야 한다',
    );
    assert.equal(posY?.managedByAutopilot, false);

    // 035420: priorMgd=1, autoBuy=1, sell=1 -> 순서 무관하게 1 + 1 - 1 = 1 보존!
    const posTimed = positions.find((p) => p.code === '035420');
    assert.equal(
      posTimed?.managedQty,
      1,
      '관리 1주 + 자체 매수 1주 - 매도 1주는 체결 순서와 무관하게 managedQty=1이 보존되어야 한다',
    );
    assert.equal(posTimed?.managedByAutopilot, true);
  } finally {
    await srv.closeServer();
    h.cleanup();
  }
});

// ============================================================================
// 29. [R7-M2] stateSnapshotSchema 파싱 시 paperRisk 외부 손상 주문 경고·목록·건수 무손실 보존
// ============================================================================

test('[R7-M2] stateSnapshotSchema.parse 실행 시 paperRisk의 inconsistentBrokerOrderCount·inconsistentBrokerOrders·warning이 strip되지 않고 100% 보존된다', async (t) => {
  const h = createPhase0Harness({
    t,
    initialNow: Date.parse('2026-12-03T11:40:00+09:00'),
  });
  const srv = await h.startHttpServer();
  try {
    h.mockState.brokerOrders = [
      {
        odno: '77001',
        ord_dt: '20261203',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02',
        ord_qty: '4',
        ord_unpr: '70000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        rmn_qty: '-1',
        cncl_yn: 'N',
        ord_gno_brno: '01234',
      },
    ];
    await srv.postJson('/api/kis/orders', {});
    const stateRes = await srv.getJson('/api/state');
    assert.equal(stateRes.status, 200);

    // 프론트엔드 App.tsx와 동일하게 stateSnapshotSchema.parse를 통과시켜 strip 여부 검증!
    const parsedSnapshot = stateSnapshotSchema.parse(stateRes.body);
    assert.equal(parsedSnapshot.paperRisk?.inconsistentBrokerOrderCount, 1);
    assert.deepEqual(parsedSnapshot.paperRisk?.inconsistentBrokerOrders, [
      {
        brokerId: '77001',
        organization: '01234',
        code: '005930',
        side: 'buy',
      },
    ]);
    assert.equal(
      typeof parsedSnapshot.paperRisk?.warning === 'string' &&
        parsedSnapshot.paperRisk.warning.includes('손상'),
      true,
    );
    assert.deepEqual(parsedSnapshot.paperRisk?.orders?.inconsistentBrokerOrders, [
      {
        brokerId: '77001',
        organization: '01234',
        code: '005930',
        side: 'buy',
      },
    ]);
  } finally {
    await srv.closeServer();
    h.cleanup();
  }
});

// ============================================================================
// 30. [R7-M3] 수동 확정 종결 행의 동일 체결수량 최초 fillAmount 보강 보존 및 불일치 시 모순 경보
// ============================================================================

test('[R7-M3] (a) 수동 확정(filled=1, fillAmount=undefined) 후 동일 수량 서명 + fillAmount=70000 최초 수신 시 원수량 불변을 유지하며 fillAmount=70000만 보강 저장(경보 0건)하고, (b) 이후 75000 수신 또는 수량 변경 시 원장 불변 + reconcile_contradiction 경보를 기록한다', async (t) => {
  const h = createPhase0Harness({
    t,
    initialNow: Date.parse('2026-12-03T11:50:00+09:00'),
  });
  const srv = await h.startHttpServer();
  try {
    const reqId = randomUUID();
    h.store.savePaper({
      requestId: reqId,
      code: '005930',
      side: 'buy',
      qty: 5,
      price: 70_000,
      createdAt: '2026-12-03T02:45:00.000Z',
      tradeDate: '20261203',
      status: 'unknown',
      brokerId: '68001',
      organization: '01234',
      filled: 0,
      remaining: 5,
      message: '응답 불명',
    });

    // 수동 확정 당시에는 tot_ccld_amt(fillAmount)가 제공되지 않은 상태(filled=1, cancel=2, reject=2)
    h.mockState.brokerOrders = [
      {
        odno: '68001',
        ord_dt: '20261203',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02',
        ord_qty: '5',
        ord_unpr: '70000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        rmn_qty: '0',
        cncl_yn: 'N',
        cncl_cfrm_qty: '2',
        rjct_qty: '2',
        ord_gno_brno: '01234',
      },
    ];

    const insp = await srv.postJson('/api/kis/recovery/inspect', { id: reqId });
    assert.equal(insp.status, 200);
    const conf = await srv.postJson('/api/kis/recovery/confirm', {
      id: reqId,
      evidenceId: insp.body.evidenceId,
      brokerId: '68001',
      organization: '01234',
      confirmed: true,
      resolution: 'rejected',
      reason: '체결 1·취소 2·거부 2 확인 종결(당시 체결금액 미제공)',
    });
    assert.equal(conf.status, 200);
    assert.equal(h.store.findPaperOrder(reqId)?.fillAmount, undefined);
    assert.equal(h.store.findPaperOrder(reqId)?.confirmedCancelQty, 2);
    assert.equal(h.store.findPaperOrder(reqId)?.rejectedQty, 2);

    // --- (a) 다음 조회에서 수량 서명(1/0/2/2)은 100% 동일하면서 tot_ccld_amt='70000'만 최초 수신! ---
    h.mockState.brokerOrders = [
      {
        odno: '68001',
        ord_dt: '20261203',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02',
        ord_qty: '5',
        ord_unpr: '70000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        tot_ccld_amt: '70000',
        rmn_qty: '0',
        cncl_yn: 'N',
        cncl_cfrm_qty: '2',
        rjct_qty: '2',
        ord_gno_brno: '01234',
      },
    ];
    await srv.postJson('/api/kis/orders', {});

    const backfilled = h.store.findPaperOrder(reqId)!;
    assert.equal(
      backfilled.fillAmount,
      70_000,
      '(a) 동일 수량 서명에서 최초 도착한 유효 fillAmount=70000은 보강 저장되어야 한다',
    );
    assert.equal(backfilled.status, 'rejected');
    assert.equal(backfilled.filled, 1);
    assert.equal(backfilled.confirmedCancelQty, 2);
    assert.equal(backfilled.rejectedQty, 2);
    assert.equal(
      h.store.paperAudit(reqId).filter((a) => a.action === 'reconcile_contradiction').length,
      0,
      '(a) 최초 동일 수량 fillAmount 보강 시 허위 reconcile_contradiction 경보가 발생하면 안 된다',
    );

    // --- (b-1) 이미 fillAmount=70000이 저장된 후 다른 금액(75000) 수신 시 원장 불변 + 경보 1건! ---
    h.mockState.brokerOrders[0]!.tot_ccld_amt = '75000';
    await srv.postJson('/api/kis/orders', {});

    const afterAmtMismatch = h.store.findPaperOrder(reqId)!;
    assert.equal(
      afterAmtMismatch.fillAmount,
      70_000,
      '(b-1) 이미 저장된 fillAmount=70000은 모순된 75000으로 덮어써지면 안 된다',
    );
    assert.equal(afterAmtMismatch.confirmedCancelQty, 2);
    assert.equal(afterAmtMismatch.rejectedQty, 2);
    assert.equal(
      h.store.paperAudit(reqId).filter((a) => a.action === 'reconcile_contradiction').length,
      1,
      '(b-1) 이미 저장된 fillAmount와 다른 금액 수신 시 reconcile_contradiction 경보 1건이 기록되어야 한다',
    );

    // --- (b-2) 이어서 수량 변경(취소 0 / 거부 4) 수신 시에도 원장(2, 2, 70000) 불변 + 추가 경보 1건! ---
    h.mockState.brokerOrders[0]!.tot_ccld_amt = '70000';
    h.mockState.brokerOrders[0]!.cncl_cfrm_qty = '0';
    h.mockState.brokerOrders[0]!.rjct_qty = '4';
    await srv.postJson('/api/kis/orders', {});

    const afterQtyMismatch = h.store.findPaperOrder(reqId)!;
    assert.equal(afterQtyMismatch.fillAmount, 70_000);
    assert.equal(afterQtyMismatch.confirmedCancelQty, 2);
    assert.equal(afterQtyMismatch.rejectedQty, 2);
    assert.equal(
      h.store.paperAudit(reqId).filter((a) => a.action === 'reconcile_contradiction').length,
      2,
    );
  } finally {
    await srv.closeServer();
    h.cleanup();
  }
});

// ============================================================================
// 31. [R8-B1] 관측 공백(>조회 창) Fail-Closed 해제 & 손상 범위 조회 시 lastObservedDate 전진 금지
// ============================================================================

test('[R8-B1] (a) 11-18 관측 후 12-04 재개(14일 조회 창 초과 공백) 시 외부 보유가 managedQty=0·managedByAutopilot=false로 Fail-Closed 해제되며, (b) 첫 범위 조회에 전일 quantityInconsistent 매도 포함 시 lastObservedDate를 전진시키지 않고 2차 정정 조회에서 전일 매도를 반영해 managedQty=0을 확정한다', async (t) => {
  // --- (a) 2026-11-18 관측 → 2026-12-04 재개 (16일 경과 > 14일 조회 창 2026-11-20) ---
  const hA = createPhase0Harness({
    t,
    initialNow: Date.parse('2026-11-18T14:00:00+09:00'),
  });
  const acctA = hA.kis.accountFingerprint();
  hA.rtConfig.session.date = '2026-11-18';
  seedMasterAndBars(
    hA.store,
    [{ code: '005930', name: '삼성전자', sector: '반도체' }],
    '20261118',
  );
  seedPreOpenBaseline(hA.store, acctA, '2026-11-18', 10_000_000);
  hA.mockState.quotes.set('005930', { price: 70_000, upper: 91_000, lower: 49_000, tickSize: 100 });

  const srvA = await hA.startHttpServer();
  try {
    hA.mockState.positions = [
      { pdno: '005930', prdt_name: '삼성전자', hldg_qty: '1', ord_psbl_qty: '1', pchs_avg_pric: '70000', prpr: '70000' },
    ];
    const armNov18 = await srvA.postJson('/api/autopilot/arm', { adoptExistingHoldings: ['005930'] });
    assert.equal(armNov18.status, 200);
    assert.equal(armNov18.body.autopilot.positions[0]?.managedQty, 1);
    await srvA.postJson('/api/autopilot/disarm', {});

    // 11-19에 외부 전량 매도 + 외부 재매수 발생 (14일 조회 창 11-20~12-04 밖!)
    hA.mockState.brokerOrders.push(
      {
        odno: '81001',
        ord_dt: '20261119',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '01',
        ord_qty: '1',
        ord_unpr: '70500',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        tot_ccld_amt: '70500',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '01234',
      },
      {
        odno: '81002',
        ord_dt: '20261119',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02',
        ord_qty: '1',
        ord_unpr: '71000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        tot_ccld_amt: '71000',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '01234',
      },
    );

    // 2026-12-04 재개
    hA.rtConfig.session.date = '2026-12-04';
    const barsDec04 = buildConfirmedBars('005930', '20261204', 75, 'uptrend_breakout');
    hA.store.saveMorningScanSymbol('005930', barsDec04.at(-1)!.date, 'cal-hash-v1', 'passed', barsDec04);
    seedPreOpenBaseline(hA.store, acctA, '2026-12-04', 10_000_000);
    hA.setNow(Date.parse('2026-12-04T09:10:00+09:00'));

    const obsPlanBefore = hA.store.earliestManagedObservationPlan(acctA, '20261204', 14);
    assert.equal(obsPlanBefore.earliestRawCompact, '20261118');
    assert.equal(obsPlanBefore.queryFromCompact, '20261120'); // 14일 창 클램프 확인

    const armDec04 = await srvA.postJson('/api/autopilot/arm', { adoptExistingHoldings: [] });
    assert.equal(armDec04.status, 200);
    const posAfterGap = armDec04.body.autopilot.positions.find((p: { code: string }) => p.code === '005930');
    assert.equal(
      posAfterGap?.managedQty,
      0,
      '(a) 직전 관측일(11-18)이 범위 조회 시작일(11-20)보다 이전이면 미조회 공백 Fail-Closed로 managedQty=0이어야 한다',
    );
    assert.equal(
      posAfterGap?.managedByAutopilot,
      false,
      '(a) 조회 창 초과 공백 포지션은 managedByAutopilot=false로 안전 해제되어야 한다',
    );
    assert.equal(
      hA.store.read().events.some((e) => e.title === '이월 포지션 관측 공백 안전 해제') ||
        armDec04.body.autopilot.events.some((e: { title: string }) => e.title === '이월 포지션 관측 공백 안전 해제'),
      true,
      '(a) 관측 공백 안전 해제 경고 이벤트가 기록되어야 한다',
    );
  } finally {
    await srvA.closeServer();
    hA.cleanup();
  }

  // --- (b) 2026-12-03 관측 → 익일 1차 범위 조회에서 전일 매도가 quantityInconsistent → 체크포인트 미전진 → 2차 정상 조회 반영 ---
  const hB = createPhase0Harness({
    t,
    initialNow: Date.parse('2026-12-03T14:30:00+09:00'),
  });
  const acctB = hB.kis.accountFingerprint();
  hB.rtConfig.session.date = '2026-12-03';
  seedMasterAndBars(
    hB.store,
    [{ code: '005930', name: '삼성전자', sector: '반도체' }],
    '20261203',
  );
  seedPreOpenBaseline(hB.store, acctB, '2026-12-03', 10_000_000);
  hB.mockState.quotes.set('005930', { price: 70_000, upper: 91_000, lower: 49_000, tickSize: 100 });

  const srvB = await hB.startHttpServer();
  try {
    hB.mockState.positions = [
      { pdno: '005930', prdt_name: '삼성전자', hldg_qty: '1', ord_psbl_qty: '1', pchs_avg_pric: '70000', prpr: '70000' },
    ];
    const armB1 = await srvB.postJson('/api/autopilot/arm', { adoptExistingHoldings: ['005930'] });
    assert.equal(armB1.status, 200);
    await srvB.postJson('/api/autopilot/disarm', {});

    // 전일(2026-12-03) 장마감 전 매도 1주가 첫 조회에서는 rmn_qty='-1'(quantityInconsistent: true) 손상 상태로 응답됨!
    const sellRowD1: Record<string, string> = {
      odno: '82001',
      ord_dt: '20261203',
      pdno: '005930',
      prdt_name: '삼성전자',
      sll_buy_dvsn_cd: '01',
      ord_qty: '1',
      ord_unpr: '70500',
      ord_dvsn_cd: '00',
      tot_ccld_qty: '1',
      rmn_qty: '-1', // 1차 조회: 손상(quantityInconsistent = true)!
      cncl_yn: 'N',
      ord_gno_brno: '01234',
    };
    hB.mockState.brokerOrders.push(sellRowD1, {
      odno: '82002',
      ord_dt: '20261203',
      pdno: '005930',
      prdt_name: '삼성전자',
      sll_buy_dvsn_cd: '02', // 외부 재매수 1주
      ord_qty: '1',
      ord_unpr: '71000',
      ord_dvsn_cd: '00',
      tot_ccld_qty: '1',
      tot_ccld_amt: '71000',
      rmn_qty: '0',
      cncl_yn: 'N',
      ord_gno_brno: '01234',
    });

    // 익일 2026-12-04 1차 재개 및 범위 조회
    hB.rtConfig.session.date = '2026-12-04';
    const barsB = buildConfirmedBars('005930', '20261204', 75, 'uptrend_breakout');
    hB.store.saveMorningScanSymbol('005930', barsB.at(-1)!.date, 'cal-hash-v1', 'passed', barsB);
    seedPreOpenBaseline(hB.store, acctB, '2026-12-04', 10_000_000);
    hB.setNow(Date.parse('2026-12-04T09:15:00+09:00'));

    const armB2 = await srvB.postJson('/api/autopilot/arm', { adoptExistingHoldings: [] });
    assert.equal(armB2.status, 200);
    const posDuringCorrupt = armB2.body.autopilot.positions.find((p: { code: string }) => p.code === '005930');
    assert.equal(posDuringCorrupt?.managedQty, 0);
    assert.equal(
      posDuringCorrupt?.managedByAutopilot,
      false,
      '(b) 전일 범위 조회에 손상 행이 포함된 동안에는 미증명 보호매도/관리 승계를 Fail-Closed 차단해야 한다',
    );

    // 핵심 검증: tracking 체크포인트(lastObservedDate)가 2026-12-04로 전진하지 않고 여전히 '20261203'을 가리켜야 함!
    const planAfterCorrupt = hB.store.earliestManagedObservationPlan(acctB, '20261204', 14);
    assert.equal(
      planAfterCorrupt.queryFromCompact,
      '20261203',
      '(b) 범위 조회에 quantityInconsistent 행이 포함됐을 때 lastObservedDate 체크포인트가 오늘로 전진하면 안 된다',
    );

    // 이제 브로커 응답에서 전일 매도 행이 정상(rmn_qty='0')으로 정정된 뒤 2차 대조 실행!
    sellRowD1.rmn_qty = '0';
    hB.dailyOrderQueries.length = 0;
    hB.setNow(Date.parse('2026-12-04T09:15:10+09:00'));
    await srvB.postJson('/api/kis/orders', {});

    assert.equal(
      hB.dailyOrderQueries.some((q) => q.start === '20261203' && q.end === '20261204'),
      true,
      '(b) 2차 대조에서도 전진되지 않은 20261203~20261204 구간 재조회가 수행되어야 한다',
    );
    const snapAfterHealed = (await srvB.getJson('/api/autopilot')).body;
    const posAfterHealed = snapAfterHealed.positions.find((p: { code: string }) => p.code === '005930');
    assert.equal(
      posAfterHealed?.managedQty,
      0,
      '(b) 2차 정상 정정 조회에서 전일 매도 1주가 반영되어 외부 재매수 1주의 managedQty=0이 확정되어야 한다',
    );
    assert.equal(posAfterHealed?.managedByAutopilot, false);
  } finally {
    await srvB.closeServer();
    hB.cleanup();
  }
});

// ============================================================================
// 32. [R8-B2] 전일 매도 후 익일 자체 매수(거래일 순 보존) vs 동일일 무시각 매도(Fail-Closed 하한)
// ============================================================================

test('[R8-B2] 혼합 2주(관리 1 + 외부 1) → 매도 2주 + 자체매수 1주 → 최종 1주에서 (a) 전일(2026-12-02) 매도 후 당일(2026-12-03) 자체매수면 managedQty=1을 보존하고, (b) 당일 ord_tmd 누락 매도면 Fail-Closed 하한 managedQty=0을 선택한다', async (t) => {
  const h = createPhase0Harness({
    t,
    initialNow: Date.parse('2026-12-03T10:05:00+09:00'),
  });
  const acct = h.kis.accountFingerprint();
  seedMasterAndBars(h.store, [
    { code: '005930', name: '삼성전자', sector: '반도체' },
    { code: '000660', name: 'SK하이닉스', sector: '반도체' },
  ]);
  seedPreOpenBaseline(h.store, acct, '2026-12-03', 10_000_000);

  const srv = await h.startHttpServer();
  try {
    // 두 종목 모두 직전 상태(2026-12-02): 혼합 2주 보유(관리 1주 + 외부 1주 -> qty=2, managedQty=1)
    for (const [code, name] of [
      ['005930', '삼성전자'],
      ['000660', 'SK하이닉스'],
    ] as const) {
      h.store.saveAutopilotPosition(acct, {
        code,
        name,
        kind: 'stock',
        qty: 2,
        sellableQty: 2,
        averagePrice: 70_000,
        currentPrice: 70_000,
        highestPrice: 70_000,
        atrValue: 700,
        stopLossPrice: 67_550,
        chandelierStopPrice: null,
        effectiveStopPrice: 67_550,
        takeProfitPrice: 75_600,
        distanceToStopPct: 3.62,
        entryDay: '2026-12-02',
        carriedOver: true,
        managedByAutopilot: true,
        managedQty: 1,
        updatedAt: '2026-12-02T05:00:00.000Z',
      });
      h.store['db']
        .prepare(
          `INSERT INTO autopilot_position_tracking (account, code, managed_qty, sell_fills_json, ap_buy_fills_json, updated_at)
           VALUES (?, ?, 1, '{}', '{}', '2026-12-02T05:00:00.000Z')`,
        )
        .run(acct, code);

      // 두 종목 모두 당일(2026-12-03) 10:00:00 KST에 자체 매수 1주 체결
      const reqId = `r8-b2-ap-buy-${code}`;
      const odno = code === '005930' ? '83011' : '83012';
      h.store.reserveAutopilotClaim({
        signalKey: `r8-b2-sig-${code}`,
        requestId: reqId,
        account: acct,
        day: '2026-12-03',
        code,
        side: 'buy',
        intent: 'entry',
        reservedAmount: 72_000,
        createdAt: '2026-12-03T01:00:00.000Z',
      });
      h.store.updateAutopilotClaimStatus(reqId, 'filled');
      h.store.savePaper({
        requestId: reqId,
        code,
        side: 'buy',
        qty: 1,
        price: 72_000,
        createdAt: '2026-12-03T01:00:00.000Z',
        tradeDate: '20261203',
        status: 'filled',
        brokerId: odno,
        organization: '01234',
        filled: 1,
        remaining: 0,
        message: '10:00 자체 매수 1주 체결',
      });
      h.mockState.brokerOrders.push({
        odno,
        ord_dt: '20261203',
        ord_tmd: '100000',
        pdno: code,
        prdt_name: name,
        sll_buy_dvsn_cd: '02',
        ord_qty: '1',
        ord_unpr: '72000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        tot_ccld_amt: '72000',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '01234',
      });
    }

    // (a) 005930: 전일(20261202) 매도 2주 완결 -> 익일(20261203) 자체매수 1주
    // (b) 000660: 당일(20261203) ord_tmd 누락 브로커 매도 2주 (동일일 순서 모호!)
    h.mockState.brokerOrders.push(
      {
        odno: '83101',
        ord_dt: '20261202',
        ord_tmd: '141000',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '01',
        ord_qty: '2',
        ord_unpr: '71000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '2',
        tot_ccld_amt: '142000',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '01234',
      },
      {
        odno: '83201',
        ord_dt: '20261203',
        // ord_tmd 누락 -> 동일 거래일 순서 모호!
        pdno: '000660',
        prdt_name: 'SK하이닉스',
        sll_buy_dvsn_cd: '01',
        ord_qty: '2',
        ord_unpr: '71000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '2',
        tot_ccld_amt: '142000',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '01234',
      },
    );
    h.mockState.positions = [
      { pdno: '005930', prdt_name: '삼성전자', hldg_qty: '1', ord_psbl_qty: '1', pchs_avg_pric: '72000', prpr: '72000' },
      { pdno: '000660', prdt_name: 'SK하이닉스', hldg_qty: '1', ord_psbl_qty: '1', pchs_avg_pric: '72000', prpr: '72000' },
    ];

    const armRes = await srv.postJson('/api/autopilot/arm', { adoptExistingHoldings: [] });
    assert.equal(armRes.status, 200);
    const positions = armRes.body.autopilot.positions as Array<{
      code: string;
      managedQty?: number;
      managedByAutopilot: boolean;
    }>;

    const posPriorDaySell = positions.find((p) => p.code === '005930');
    assert.equal(
      posPriorDaySell?.managedQty,
      1,
      '(a) 전일(20261202) 전량 매도 후 익일(20261203) 자체매수 1주는 거래일 순서가 보장되므로 managedQty=1이 보존되어야 한다',
    );
    assert.equal(posPriorDaySell?.managedByAutopilot, true);

    const posAmbiguousUntimed = positions.find((p) => p.code === '000660');
    assert.equal(
      posAmbiguousUntimed?.managedQty,
      0,
      '(b) 당일 ord_tmd가 누락되어 매수 전/후 결과(1 vs 0)가 모호한 브로커 매도는 Fail-Closed 보수적 하한 managedQty=0을 선택해야 한다',
    );
    assert.equal(posAmbiguousUntimed?.managedByAutopilot, false);
  } finally {
    await srv.closeServer();
    h.cleanup();
  }
});

// ============================================================================
// 33. [R8-M1] 당일 조회 + 후속 범위 조회 병합 시 최신/진행 체결량(filled=2) 우선 채택 및 손상 행 보존
// ============================================================================

test('[R8-M1] 당일 조회(filled=1) 직후 후속 범위 조회에서 동일 주문의 진행 체결(filled=2)이 수신되면 병합 결과 filled=2가 우선 채택되며 quantityInconsistent 행은 숨겨지지 않는다', async (t) => {
  // 1) 순수 병합 함수 단위 검증: 진행 수량 우선 + 동률 시 최신 응답/풍부한 메타 우선 + quantityInconsistent 영구 보존
  const mergedUnit = mergeBrokerOrderSnapshots(
    [
      {
        brokerId: '84001',
        organization: '01234',
        date: '20261204',
        code: '005930',
        name: '삼성전자',
        side: 'buy',
        qty: 2,
        price: 70_000,
        filled: 1,
        remaining: 1,
        cancelled: false,
        fillAmount: 70_000,
        orderTime: '091000',
      },
      {
        brokerId: '84002',
        organization: '01234',
        date: '20261204',
        code: '000660',
        name: 'SK하이닉스',
        side: 'buy',
        qty: 3,
        price: 100_000,
        filled: 1,
        remaining: 0,
        cancelled: false,
        quantityInconsistent: true,
      },
    ],
    [
      {
        brokerId: '84001',
        organization: '01234',
        date: '20261204',
        code: '005930',
        name: '삼성전자',
        side: 'buy',
        qty: 2,
        price: 70_000,
        filled: 2,
        remaining: 0,
        cancelled: false,
        fillAmount: 140_000,
      },
      {
        brokerId: '84002',
        organization: '01234',
        date: '20261204',
        code: '000660',
        name: 'SK하이닉스',
        side: 'buy',
        qty: 3,
        price: 100_000,
        filled: 1,
        remaining: 2,
        cancelled: false,
      },
    ],
  );
  const unitProgressed = mergedUnit.find((r) => r.brokerId === '84001')!;
  assert.equal(unitProgressed.filled, 2);
  assert.equal(unitProgressed.remaining, 0);
  assert.equal(unitProgressed.fillAmount, 140_000);
  assert.equal(unitProgressed.orderTime, '091000'); // 보조 시각 필드 유지
  const unitCorrupt = mergedUnit.find((r) => r.brokerId === '84002')!;
  assert.equal(unitCorrupt.quantityInconsistent, true);
  assert.equal(unitCorrupt.cancelled, false);

  // 2) PaperBroker.refresh(true) 실제 실행 검증: 당일 조회 시점에는 filled=1이었다가 후속 범위 조회 시점에 filled=2로 진행된 경우!
  let ccldCallIdx = 0;
  const customTransport: typeof fetch = async (input) => {
    const parsedUrl = new URL(String(input));
    const pathname = parsedUrl.pathname;
    if (pathname === '/oauth2/tokenP') {
      return Response.json({ access_token: 'MOCK_TOKEN', expires_in: 86_400 });
    }
    if (pathname.endsWith('/inquire-balance')) {
      return Response.json({
        rt_cd: '0',
        output1: [
          { pdno: '035420', prdt_name: 'NAVER', hldg_qty: '1', ord_psbl_qty: '1', pchs_avg_pric: '100000', prpr: '100000' },
          { pdno: '005930', prdt_name: '삼성전자', hldg_qty: '2', ord_psbl_qty: '2', pchs_avg_pric: '70000', prpr: '70000' },
        ],
        output2: [{ dnca_tot_amt: '9000000', tot_evlu_amt: '9240000' }],
      });
    }
    if (pathname.endsWith('/inquire-daily-ccld')) {
      ccldCallIdx += 1;
      const isRangeCall =
        parsedUrl.searchParams.get('INQR_STRT_DT') !== parsedUrl.searchParams.get('INQR_END_DT');
      // 1차 당일 조회: filled=1, remaining=1 / 2차 후속 범위 조회: filled=2, remaining=0!
      return Response.json({
        rt_cd: '0',
        output1: [
          {
            odno: '84901',
            ord_dt: '20261204',
            pdno: '005930',
            prdt_name: '삼성전자',
            sll_buy_dvsn_cd: '02',
            ord_qty: '2',
            ord_unpr: '70000',
            ord_dvsn_cd: '00',
            tot_ccld_qty: isRangeCall ? '2' : '1',
            tot_ccld_amt: isRangeCall ? '140000' : '70000',
            rmn_qty: isRangeCall ? '0' : '1',
            cncl_yn: 'N',
            ord_gno_brno: '01234',
          },
        ],
      });
    }
    throw new Error(`Unexpected endpoint: ${pathname}`);
  };

  const nowMs = Date.parse('2026-12-04T09:30:00+09:00');
  syncClock(t, nowMs);
  const store = new Store(':memory:');
  try {
    const kis = new KisClient(
      {
        key: CANARY.appKey,
        secret: CANARY.appSecret,
        account: CANARY.cano,
        product: CANARY.product,
      },
      customTransport,
      0,
      undefined,
      () => nowMs,
    );
    const acct = kis.accountFingerprint();
    // 전일(2026-12-03) 관측된 이월 관리 포지션을 시드하여 refresh() 시 당일 조회 + 범위 조회가 연속 실행되게 함
    store.saveAutopilotPosition(acct, {
      code: '035420',
      name: 'NAVER',
      kind: 'stock',
      qty: 1,
      sellableQty: 1,
      averagePrice: 100_000,
      currentPrice: 100_000,
      highestPrice: 100_000,
      atrValue: 800,
      stopLossPrice: 96_500,
      chandelierStopPrice: null,
      effectiveStopPrice: 96_500,
      takeProfitPrice: 108_000,
      distanceToStopPct: 3.62,
      entryDay: '2026-12-03',
      carriedOver: true,
      managedByAutopilot: true,
      managedQty: 1,
      updatedAt: '2026-12-03T06:00:00.000Z',
    });
    store['db']
      .prepare(
        `INSERT INTO autopilot_position_tracking (account, code, managed_qty, sell_fills_json, ap_buy_fills_json, updated_at)
         VALUES (?, '035420', 1, '{}', '{}', '2026-12-03T06:00:00.000Z')`,
      )
      .run(acct);

    const buyReqId = randomUUID();
    store.reserveAutopilotClaim({
      signalKey: 'r8-m1-ap-buy-sig',
      requestId: buyReqId,
      account: acct,
      day: '2026-12-04',
      code: '005930',
      side: 'buy',
      intent: 'entry',
      reservedAmount: 140_000,
      createdAt: '2026-12-04T00:25:00.000Z',
    });
    store.savePaper({
      requestId: buyReqId,
      code: '005930',
      side: 'buy',
      qty: 2,
      price: 70_000,
      createdAt: '2026-12-04T00:25:00.000Z',
      tradeDate: '20261204',
      status: 'partial',
      brokerId: '84901',
      organization: '01234',
      filled: 1,
      remaining: 1,
      fillAmount: 70_000,
      message: '부분체결 1주',
    });

    const paper = new PaperBroker(store, kis);
    const refreshed = await paper.refresh(true);
    assert.equal(ccldCallIdx, 2);

    const mergedSamsung = refreshed.autopilotBrokerOrders.find((r) => r.brokerId === '84901')!;
    assert.equal(
      mergedSamsung.filled,
      2,
      '당일 선행 조회(filled=1) 뒤 범위 조회(filled=2) 수신 시 후퇴하지 않고 최신 진행 체결량(filled=2)을 채택해야 한다',
    );
    assert.equal(mergedSamsung.remaining, 0);
    assert.equal(mergedSamsung.fillAmount, 140_000);

    const localAfter = store.findPaperOrder(buyReqId)!;
    assert.equal(localAfter.status, 'filled');
    assert.equal(localAfter.filled, 2);
    assert.equal(localAfter.fillAmount, 140_000);
  } finally {
    store.close();
  }
});

// ============================================================================
// 34. [R8-M2] 당일 회전으로 paper_orders_archive에 이동한 수동 확정 행의 최초 fillAmount 보강 저장
// ============================================================================

test('[R8-M2] 당일 회전으로 paper_orders_archive에 저장된 수동 확정 행(filled=1, fillAmount=undefined)에 동일 수량 fillAmount=70000이 도착하면 아카이브 행이 70000원으로 보강 저장되고 paperOrdersAll()에서 조회되며, 모순 금액 수신 시에는 불변+경보가 유지된다', async (t) => {
  const h = createPhase0Harness({
    t,
    initialNow: Date.parse('2026-12-03T12:10:00+09:00'),
  });
  const srv = await h.startHttpServer();
  try {
    const reqId = randomUUID();
    h.store.savePaper({
      requestId: reqId,
      code: '005930',
      side: 'buy',
      qty: 5,
      price: 70_000,
      createdAt: '2026-12-03T03:00:00.000Z',
      tradeDate: '20261203',
      status: 'unknown',
      brokerId: '85001',
      organization: '01234',
      filled: 0,
      remaining: 5,
      message: '응답 불명',
    });

    // 수동 확정 당시 fillAmount 미제공 (filled=1, cancel=2, reject=2)
    h.mockState.brokerOrders = [
      {
        odno: '85001',
        ord_dt: '20261203',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02',
        ord_qty: '5',
        ord_unpr: '70000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        rmn_qty: '0',
        cncl_yn: 'N',
        cncl_cfrm_qty: '2',
        rjct_qty: '2',
        ord_gno_brno: '01234',
      },
    ];

    const insp = await srv.postJson('/api/kis/recovery/inspect', { id: reqId });
    assert.equal(insp.status, 200);
    const conf = await srv.postJson('/api/kis/recovery/confirm', {
      id: reqId,
      evidenceId: insp.body.evidenceId,
      brokerId: '85001',
      organization: '01234',
      confirmed: true,
      resolution: 'rejected',
      reason: '1주 체결·2주 취소·2주 거부 확인(체결금액 미제공)',
    });
    assert.equal(conf.status, 200);
    assert.equal(h.store.findPaperOrder(reqId)?.fillAmount, undefined);

    // 용량 임계치 도달 상황을 만들어 rotateSettledPaperOrders로 해당 당일 수동 확정 행이 paper_orders_archive로 회전되도록 실행!
    const insertDummy = h.store['db'].prepare(
      'INSERT INTO paper_orders (request_id, body) VALUES (?, ?)',
    );
    const insertDummyCheck = h.store['db'].prepare(
      'INSERT INTO paper_order_checks (request_id, observed_at) VALUES (?, ?)',
    );
    h.store['db'].exec('BEGIN IMMEDIATE');
    for (let i = 0; i < 905; i++) {
      const dId = `r8-m2-cap-filler-${i}`;
      insertDummy.run(
        dId,
        JSON.stringify({
          requestId: dId,
          code: '069500',
          side: 'buy',
          qty: 1,
          price: 35_000,
          createdAt: '2026-12-03T03:05:00.000Z',
          tradeDate: '20261203',
          status: 'cancelled',
          brokerId: `${100000 + i}`,
          organization: '01234',
          filled: 0,
          remaining: 0,
          confirmedCancelQty: 1,
          message: '취소 종결',
        }),
      );
      insertDummyCheck.run(dId, '2026-12-03T03:05:01.000Z');
    }
    h.store['db'].exec('COMMIT');

    const rotatedCount = h.store.rotateSettledPaperOrders('20261203');
    assert.equal(rotatedCount > 0, true);
    // reqId가 가장 먼저 생성된 종결 행이므로 활성 paper_orders에서 빠져 paper_orders_archive로 이동했음을 확인!
    assert.equal(
      h.store.paperOrders().some((o) => o.requestId === reqId),
      false,
      '수동 확정 행이 활성 paper_orders에서 회전 제거되어야 한다',
    );
    assert.equal(
      h.store.archivedPaperOrders().some((o) => o.requestId === reqId),
      true,
      '수동 확정 행이 paper_orders_archive에 존재해야 한다',
    );
    assert.equal(h.store.findPaperOrder(reqId)?.fillAmount, undefined);

    // 이제 브로커 조회에서 동일 수량 서명(1/0/2/2) + tot_ccld_amt='70000' 최초 수신!
    h.mockState.brokerOrders = [
      {
        odno: '85001',
        ord_dt: '20261203',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02',
        ord_qty: '5',
        ord_unpr: '70000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        tot_ccld_amt: '70000',
        rmn_qty: '0',
        cncl_yn: 'N',
        cncl_cfrm_qty: '2',
        rjct_qty: '2',
        ord_gno_brno: '01234',
      },
    ];
    const refOk = await srv.postJson('/api/kis/orders', {});
    assert.equal(refOk.status, 200);

    // 아카이브 행의 fillAmount가 70,000원으로 보강되었고 paperOrdersAll()에서도 70,000원으로 조회되며 경보 0건!
    const fromArchive = h.store.archivedPaperOrders().find((o) => o.requestId === reqId)!;
    assert.equal(fromArchive.fillAmount, 70_000);
    assert.equal(fromArchive.confirmedCancelQty, 2);
    assert.equal(fromArchive.rejectedQty, 2);
    const fromAll = h.store.paperOrdersAll().find((o) => o.requestId === reqId)!;
    assert.equal(
      fromAll.fillAmount,
      70_000,
      'paperOrdersAll()에서도 아카이브 수동 확정 행의 보강된 fillAmount=70000이 조회되어야 한다',
    );
    assert.equal(
      h.store.paperAudit(reqId).filter((a) => a.action === 'reconcile_contradiction').length,
      0,
    );

    // 이어서 모순된 금액(75,000원) 수신 시 아카이브 행(70,000원) 불변 + reconcile_contradiction 경보 1건!
    h.mockState.brokerOrders[0]!.tot_ccld_amt = '75000';
    await srv.postJson('/api/kis/orders', {});
    assert.equal(h.store.findPaperOrder(reqId)?.fillAmount, 70_000);
    assert.equal(
      h.store.paperAudit(reqId).filter((a) => a.action === 'reconcile_contradiction').length,
      1,
    );
  } finally {
    await srv.closeServer();
    h.cleanup();
  }
});

// ============================================================================
// 35. [R9-B2] KIS ord_tmd 체결순 가정 폐기 — 동일일 Fail-Closed 하한 vs 이종 거래일 순서 보존
// ============================================================================

test('[R9-B2] (a) 동일 거래일 내 혼합 2주(관리 1+외부 1) + 지정가 매도 2주(ord_tmd=090500) + 자체 매수 1주(ord_tmd=093000) → 최종 1주일 때 ord_tmd를 체결순으로 믿지 않고 Fail-Closed 하한(managedQty=0, managedByAutopilot=false)을 반환하며, (b) 전일(D-1) 전량 매도 2주 → 익일(D) 자체 매수 1주일 때는 거래일 순서를 보존해 managedQty=1·managedByAutopilot=true를 반환한다', async (t) => {
  const h = createPhase0Harness({
    t,
    initialNow: Date.parse('2026-12-03T10:15:00+09:00'),
  });
  const acct = h.kis.accountFingerprint();
  seedMasterAndBars(h.store, [
    { code: '005930', name: '삼성전자', sector: '반도체' },
    { code: '000660', name: 'SK하이닉스', sector: '반도체' },
  ]);
  seedPreOpenBaseline(h.store, acct, '2026-12-03', 10_000_000);

  const srv = await h.startHttpServer();
  try {
    // 005930(동일일 케이스) · 000660(이종 거래일 케이스) 모두 혼합 2주(관리 1 + 외부 1) 시드
    for (const [code, name, entryDay, obsIso] of [
      ['005930', '삼성전자', '2026-12-03', '2026-12-03T00:01:00.000Z'],
      ['000660', 'SK하이닉스', '2026-12-02', '2026-12-02T05:30:00.000Z'],
    ] as const) {
      h.store.saveAutopilotPosition(acct, {
        code,
        name,
        kind: 'stock',
        qty: 2,
        sellableQty: 2,
        averagePrice: 70_000,
        currentPrice: 70_000,
        highestPrice: 70_000,
        atrValue: 700,
        stopLossPrice: 67_550,
        chandelierStopPrice: null,
        effectiveStopPrice: 67_550,
        takeProfitPrice: 75_600,
        distanceToStopPct: 3.62,
        entryDay,
        carriedOver: entryDay === '2026-12-02',
        managedByAutopilot: true,
        managedQty: 1,
        updatedAt: obsIso,
      });
      h.store['db']
        .prepare(
          `INSERT INTO autopilot_position_tracking (account, code, managed_qty, sell_fills_json, ap_buy_fills_json, updated_at)
           VALUES (?, ?, 1, '{}', '{}', ?)`,
        )
        .run(acct, code, obsIso);

      // 두 종목 모두 당일(2026-12-03) 09:30:00 KST에 자체 매수 1주 체결
      const reqId = `r9-b2-ap-buy-${code}`;
      const odno = code === '005930' ? '92011' : '92012';
      h.store.reserveAutopilotClaim({
        signalKey: `r9-b2-sig-${code}`,
        requestId: reqId,
        account: acct,
        day: '2026-12-03',
        code,
        side: 'buy',
        intent: 'entry',
        reservedAmount: 72_000,
        createdAt: '2026-12-03T00:30:00.000Z', // 09:30:00 KST
      });
      h.store.updateAutopilotClaimStatus(reqId, 'filled');
      h.store.savePaper({
        requestId: reqId,
        code,
        side: 'buy',
        qty: 1,
        price: 72_000,
        createdAt: '2026-12-03T00:30:00.000Z',
        tradeDate: '20261203',
        status: 'filled',
        brokerId: odno,
        organization: '01234',
        filled: 1,
        remaining: 0,
        message: '09:30 자체 매수 1주 체결',
      });
      h.mockState.brokerOrders.push({
        odno,
        ord_dt: '20261203',
        ord_tmd: '093000',
        pdno: code,
        prdt_name: name,
        sll_buy_dvsn_cd: '02',
        ord_qty: '1',
        ord_unpr: '72000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        tot_ccld_amt: '72000',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '01234',
      });
    }

    // (a) 005930: 당일(20261203) 09:05:00에 제출된 지정가 매도 2주(실제로는 10:00에 체결될 수 있음!)
    // (b) 000660: 전일(20261202) 전량 매도 2주 체결 완료 -> 당일(20261203) 자체 매수 1주
    h.mockState.brokerOrders.push(
      {
        odno: '92001',
        ord_dt: '20261203',
        ord_tmd: '090500', // 주문 제출 시각이 09:05더라도 09:30 매수 이후 10:00 체결 가능!
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '01',
        ord_qty: '2',
        ord_unpr: '73000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '2',
        tot_ccld_amt: '146000',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '01234',
      },
      {
        odno: '92002',
        ord_dt: '20261202', // 전일(D-1) 체결 완료!
        ord_tmd: '151000',
        pdno: '000660',
        prdt_name: 'SK하이닉스',
        sll_buy_dvsn_cd: '01',
        ord_qty: '2',
        ord_unpr: '71000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '2',
        tot_ccld_amt: '142000',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '01234',
      },
    );
    h.mockState.positions = [
      { pdno: '005930', prdt_name: '삼성전자', hldg_qty: '1', ord_psbl_qty: '1', pchs_avg_pric: '72000', prpr: '72000' },
      { pdno: '000660', prdt_name: 'SK하이닉스', hldg_qty: '1', ord_psbl_qty: '1', pchs_avg_pric: '72000', prpr: '72000' },
    ];

    const armRes = await srv.postJson('/api/autopilot/arm', { adoptExistingHoldings: [] });
    assert.equal(armRes.status, 200);
    const positions = armRes.body.autopilot.positions as Array<{
      code: string;
      managedQty?: number;
      managedByAutopilot: boolean;
    }>;

    const sameDayPos = positions.find((p) => p.code === '005930');
    assert.equal(
      sameDayPos?.managedQty,
      0,
      '(a) 동일 거래일 내 ord_tmd=090500 매도 2주 + ord_tmd=093000 자체매수 1주는 ord_tmd를 체결순으로 믿지 않고 Fail-Closed 하한 managedQty=0이어야 한다',
    );
    assert.equal(sameDayPos?.managedByAutopilot, false);

    const crossDayPos = positions.find((p) => p.code === '000660');
    assert.equal(
      crossDayPos?.managedQty,
      1,
      '(b) 전일(D-1) 매도 2주 후 익일(D) 자체매수 1주는 거래일 순서가 보장되므로 managedQty=1이 보존되어야 한다',
    );
    assert.equal(crossDayPos?.managedByAutopilot, true);
  } finally {
    await srv.closeServer();
    h.cleanup();
  }
});

// ============================================================================
// 36. [R9-M1] 범위 조회 손상 동결 중 updatePolicy 호출 시 lastObservedDate 체크포인트 불변 보존
// ============================================================================

test('[R9-M1] 범위 조회 손상으로 lastObservedDate 체크포인트(20261203)가 동결된 상태에서 정상 updatePolicy를 호출해도 체크포인트가 삭제·초기화되지 않고 20261203으로 보존되어 다음 재조회가 20261203부터 수행된다', async (t) => {
  const h = createPhase0Harness({
    t,
    initialNow: Date.parse('2026-12-03T14:30:00+09:00'),
  });
  const acct = h.kis.accountFingerprint();
  h.rtConfig.session.date = '2026-12-03';
  seedMasterAndBars(
    h.store,
    [{ code: '005930', name: '삼성전자', sector: '반도체' }],
    '20261203',
  );
  seedPreOpenBaseline(h.store, acct, '2026-12-03', 10_000_000);
  h.mockState.quotes.set('005930', { price: 70_000, upper: 91_000, lower: 49_000, tickSize: 100 });

  const srv = await h.startHttpServer();
  try {
    h.mockState.positions = [
      { pdno: '005930', prdt_name: '삼성전자', hldg_qty: '1', ord_psbl_qty: '1', pchs_avg_pric: '70000', prpr: '70000' },
    ];
    const armDay1 = await srv.postJson('/api/autopilot/arm', { adoptExistingHoldings: ['005930'] });
    assert.equal(armDay1.status, 200);
    await srv.postJson('/api/autopilot/disarm', {});

    // 전일(2026-12-03) 매도 1주가 손상(rmn_qty='-1' -> quantityInconsistent: true) 상태로 조회됨 + 외부 재매수 1주
    const corruptPriorSell: Record<string, string> = {
      odno: '93001',
      ord_dt: '20261203',
      pdno: '005930',
      prdt_name: '삼성전자',
      sll_buy_dvsn_cd: '01',
      ord_qty: '1',
      ord_unpr: '70500',
      ord_dvsn_cd: '00',
      tot_ccld_qty: '1',
      rmn_qty: '-1', // 손상 행!
      cncl_yn: 'N',
      ord_gno_brno: '01234',
    };
    h.mockState.brokerOrders.push(corruptPriorSell, {
      odno: '93002',
      ord_dt: '20261203',
      pdno: '005930',
      prdt_name: '삼성전자',
      sll_buy_dvsn_cd: '02',
      ord_qty: '1',
      ord_unpr: '71000',
      ord_dvsn_cd: '00',
      tot_ccld_qty: '1',
      tot_ccld_amt: '71000',
      rmn_qty: '0',
      cncl_yn: 'N',
      ord_gno_brno: '01234',
    });

    // 익일(2026-12-04) 재가동 -> 범위 조회 손상으로 managedByAutopilot=false, 체크포인트 20261203 동결
    h.rtConfig.session.date = '2026-12-04';
    const barsDec04 = buildConfirmedBars('005930', '20261204', 75, 'uptrend_breakout');
    h.store.saveMorningScanSymbol('005930', barsDec04.at(-1)!.date, 'cal-hash-v1', 'passed', barsDec04);
    seedPreOpenBaseline(h.store, acct, '2026-12-04', 10_000_000);
    h.setNow(Date.parse('2026-12-04T09:15:00+09:00'));

    const armDay2 = await srv.postJson('/api/autopilot/arm', { adoptExistingHoldings: [] });
    assert.equal(armDay2.status, 200);
    assert.equal(
      h.store.earliestManagedObservationPlan(acct, '20261204', 14).queryFromCompact,
      '20261203',
    );

    // 핵심: 동결 상태에서 정상적인 updatePolicy 호출!
    const curRev = armDay2.body.autopilot.revision as number;
    const polRes = await srv.postJson('/api/autopilot/policy', {
      expectedRevision: curRev,
      policy: { stopLossPct: 4.0, takeProfitPct: 9.0 },
    });
    assert.equal(polRes.status, 200);

    // updatePolicy 호출 직후에도 동결 체크포인트가 삭제(null)되지 않고 정확히 '20261203'으로 불변 보존되어야 함!
    const planAfterPolicy = h.store.earliestManagedObservationPlan(acct, '20261204', 14);
    assert.equal(
      planAfterPolicy.earliestRawCompact,
      '20261203',
      'updatePolicy 호출 후에도 동결된 직전 관측일(earliestRawCompact)이 20261203으로 보존되어야 한다',
    );
    assert.equal(
      planAfterPolicy.queryFromCompact,
      '20261203',
      'updatePolicy 호출 후에도 다음 재조회 시작일(queryFromCompact)이 null로 초기화되지 않고 20261203이어야 한다',
    );

    // 이어서 브로커 응답 치유 후 재조회 시 실제로 20261203~20261204 구간 조회가 수행됨을 검증!
    corruptPriorSell.rmn_qty = '0';
    h.dailyOrderQueries.length = 0;
    h.setNow(Date.parse('2026-12-04T09:15:20+09:00'));
    await srv.postJson('/api/kis/orders', {});
    assert.equal(
      h.dailyOrderQueries.some((q) => q.start === '20261203' && q.end === '20261204'),
      true,
      'updatePolicy 이후 치유 재조회 시 실제로 20261203~20261204 범위 조회가 실행되어야 한다',
    );
    const finalSnap = (await srv.getJson('/api/autopilot')).body;
    const finalPos = finalSnap.positions.find((p: { code: string }) => p.code === '005930');
    assert.equal(finalPos?.managedQty, 0);
    assert.equal(finalPos?.managedByAutopilot, false);
  } finally {
    await srv.closeServer();
    h.cleanup();
  }
});

// ============================================================================
// 37. [R9-M2] 두 브로커 조회 병합 결과의 수량 보존식 재검증(취소 4 + 거부 4 합계 초과 시 quantityInconsistent)
// ============================================================================

test('[R9-M2] 주문 5주·체결 1주·잔량 0에서 1차 조회(confirmedCancelQty=4)와 2차 조회(rejectedQty=4) 병합 시 수량 보존식 위반(1+0+4+4=9>5)을 탐지해 quantityInconsistent=true·cancelled=false로 마킹한다', async () => {
  // 케이스 1: 1차 { confirmedCancelQty: 4, cancelled: true } + 2차 { rejectedQty: 4, cancelled: false }
  const mergedA = mergeBrokerOrderSnapshots(
    [
      {
        brokerId: '94001',
        organization: '01234',
        date: '20261204',
        code: '005930',
        name: '삼성전자',
        side: 'buy',
        qty: 5,
        price: 70_000,
        filled: 1,
        remaining: 0,
        cancelled: true,
        confirmedCancelQty: 4,
      },
    ],
    [
      {
        brokerId: '94001',
        organization: '01234',
        date: '20261204',
        code: '005930',
        name: '삼성전자',
        side: 'buy',
        qty: 5,
        price: 70_000,
        filled: 1,
        remaining: 0,
        cancelled: false,
        rejectedQty: 4,
      },
    ],
  );
  assert.equal(mergedA.length, 1);
  assert.equal(
    mergedA[0]!.quantityInconsistent,
    true,
    '확정취소 4주와 거부 4주가 병합되어 합계가 주문수량(5주)을 초과하면 quantityInconsistent=true여야 한다',
  );
  assert.equal(mergedA[0]!.cancelled, false);

  // 케이스 2: 2차 조회가 confirmedCancelQty: 0을 명시하며 rejectedQty: 4로 뒤바뀐 모순 케이스까지 차단 검증
  const mergedB = mergeBrokerOrderSnapshots(
    [
      {
        brokerId: '94002',
        organization: '01234',
        date: '20261204',
        code: '005930',
        name: '삼성전자',
        side: 'buy',
        qty: 5,
        price: 70_000,
        filled: 1,
        remaining: 0,
        cancelled: true,
        confirmedCancelQty: 4,
      },
    ],
    [
      {
        brokerId: '94002',
        organization: '01234',
        date: '20261204',
        code: '005930',
        name: '삼성전자',
        side: 'buy',
        qty: 5,
        price: 70_000,
        filled: 1,
        remaining: 0,
        cancelled: false,
        confirmedCancelQty: 0,
        rejectedQty: 4,
      },
    ],
  );
  assert.equal(mergedB[0]!.quantityInconsistent, true);
  assert.equal(mergedB[0]!.cancelled, false);
});

// ============================================================================
// 38. [R10-B1] 구형 원장(추적 행 없음)에서 updatePolicy 빈 시드 금지 & 과거 자체 체결 중복 가산 원천 차단
// ============================================================================

test('[R10-B1] 구형 원장(관리 1주 + 기존 자체 체결 1주, 추적 행 없음)에서 updatePolicy 호출 시 빈 추적 행을 시드하지 않으며, 이후 외부 수동 매수 1주 추가(계좌 2주) 시 과거 자체 체결을 중복 가산하지 않아 managedQty=1 및 보호매도 한도 1주를 유지한다', async (t) => {
  const h = createPhase0Harness({
    t,
    initialNow: Date.parse('2026-12-03T09:30:00+09:00'),
  });
  const acct = h.kis.accountFingerprint();
  seedMasterAndBars(h.store, [{ code: '005930', name: '삼성전자', sector: '반도체' }]);
  seedPreOpenBaseline(h.store, acct, '2026-12-03', 10_000_000);
  h.mockState.quotes.set('005930', { price: 70_000, upper: 91_000, lower: 49_000, tickSize: 100 });

  const srv = await h.startHttpServer();
  try {
    // 1) 구형 원장 상태 시뮬레이션:
    //    - 과거 자체 매수 1주 체결(00:05Z)이 이미 원장에 존재하고
    //    - autopilot_positions에 관리 1주(managedQty=1, updatedAt=00:10Z)가 저장되어 있으나
    //    - 신규 autopilot_position_tracking 테이블에는 행이 없는 상태!
    const legacyBuyReqId = 'r10-b1-legacy-ap-buy';
    h.store.reserveAutopilotClaim({
      signalKey: 'r10-b1-legacy-sig',
      requestId: legacyBuyReqId,
      account: acct,
      day: '2026-12-03',
      code: '005930',
      side: 'buy',
      intent: 'entry',
      reservedAmount: 70_000,
      createdAt: '2026-12-03T00:05:00.000Z',
    });
    h.store.updateAutopilotClaimStatus(legacyBuyReqId, 'filled');
    h.store.savePaper({
      requestId: legacyBuyReqId,
      code: '005930',
      side: 'buy',
      qty: 1,
      price: 70_000,
      createdAt: '2026-12-03T00:05:00.000Z',
      tradeDate: '20261203',
      status: 'filled',
      brokerId: '96001',
      organization: '01234',
      filled: 1,
      remaining: 0,
      fillAmount: 70_000,
      message: '과거 자체 매수 1주 체결 완료',
    });
    h.store.saveAutopilotPosition(acct, {
      code: '005930',
      name: '삼성전자',
      kind: 'stock',
      qty: 1,
      sellableQty: 1,
      averagePrice: 70_000,
      currentPrice: 70_000,
      highestPrice: 70_000,
      atrValue: 700,
      stopLossPrice: 67_550,
      chandelierStopPrice: null,
      effectiveStopPrice: 67_550,
      takeProfitPrice: 75_600,
      distanceToStopPct: 3.62,
      entryDay: '2026-12-03',
      carriedOver: false,
      managedByAutopilot: true,
      managedQty: 1,
      updatedAt: '2026-12-03T00:10:00.000Z',
    });
    assert.equal(h.store.autopilotPositionTracking(acct, '005930'), null);

    // 2) 정책 변경(updatePolicy) 호출 -> 빈 체결 기준 행('{}')을 시드하면 안 됨!
    const polRes = await srv.postJson('/api/autopilot/policy', {
      expectedRevision: 1,
      policy: { useChandelierTrail: false, stopLossPct: 3.5, maxOrderAmount: 500_000 },
    });
    assert.equal(polRes.status, 200);
    assert.equal(
      h.store.autopilotPositionTracking(acct, '005930'),
      null,
      '추적 행이 없는 구형 포지션에 updatePolicy가 빈 체결 기준 행을 시드하면 안 된다',
    );

    // 3) 외부 수동 매수 1주가 추가되어 계좌 보유가 총 2주(관리 1주 + 외부 1주)가 된 상태에서 가동(arm)
    h.mockState.brokerOrders.push(
      {
        odno: '96001',
        ord_dt: '20261203',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02',
        ord_qty: '1',
        ord_unpr: '70000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        tot_ccld_amt: '70000',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '01234',
      },
      {
        odno: '96002',
        ord_dt: '20261203',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02', // 외부 수동 매수 1주
        ord_qty: '1',
        ord_unpr: '70000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        tot_ccld_amt: '70000',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '01234',
      },
    );
    h.mockState.positions = [
      { pdno: '005930', prdt_name: '삼성전자', hldg_qty: '2', ord_psbl_qty: '2', pchs_avg_pric: '70000', prpr: '70000' },
    ];

    const armRes = await srv.postJson('/api/autopilot/arm', { adoptExistingHoldings: [] });
    assert.equal(armRes.status, 200);
    const syncedPos = armRes.body.autopilot.positions.find((p: { code: string }) => p.code === '005930');
    assert.equal(syncedPos?.qty, 2);
    assert.equal(
      syncedPos?.managedQty,
      1,
      '이미 managedQty=1에 반영된 과거 자체 체결 1주가 중복 가산되어 2주가 되면 안 되며 정확히 1주여야 한다',
    );
    assert.equal(syncedPos?.managedByAutopilot, true);

    // 4) 실제 손절 발동 시 보호매도 주문 수량도 계좌 2주가 아닌 정확히 관리 한도 1주로 제한되는지 검증!
    const ws = h.sockets.at(-1)!;
    ws.emit('open');
    ws.acknowledgeAll(armRes.body.autopilot.signalBook.subscribedCodes, CANARY.htsId);
    await new Promise((r) => setTimeout(r, 30));

    h.mockState.quotes.set('005930', { price: 65_000, upper: 91_000, lower: 49_000, tickSize: 100 });
    h.setNow(Date.parse('2026-12-03T09:30:05+09:00'));
    ws.frame(buildWsPriceFrame('005930', 65_000, 60, '093005', '20261203'));
    await new Promise((r) => setTimeout(r, 80));

    const sellOrders = h.submittedOrders.filter(
      (o) => o.tr === 'VTTC0011U' && o.body.PDNO === '005930',
    );
    assert.equal(sellOrders.length, 1, '보호매도 주문이 1회 발주되어야 한다');
    assert.equal(
      sellOrders[0]!.body.ORD_QTY,
      '1',
      '보호매도 수량은 계좌 전체 2주가 아니라 관리 한도 1주여야 한다',
    );
  } finally {
    await srv.closeServer();
    h.cleanup();
  }
});

// ============================================================================
// 39. [R10-M1] 손상 병합(quantityInconsistent) 취소/거부 수량 영속 금지 & 수동 confirm 최종 수량 보존 검증
// ============================================================================

test('[R10-M1] 취소 4·거부 4 손상 병합(quantityInconsistent) 관측 시 로컬 PaperOrder에 오염 수량을 영속 저장하지 않으며, 설령 과거 오염 필드가 남아 있더라도 후속 깨끗한 조회(필드 생략, filled=1·remaining=0) 후 수동 confirm 시 오염값이 되살아나지 않고 수량 보존식(sum=qty)을 보장한다', async (t) => {
  let phase: 'corrupt_merge' | 'clean_omitted' = 'corrupt_merge';
  const customTransport: typeof fetch = async (input) => {
    const parsedUrl = new URL(String(input));
    const pathname = parsedUrl.pathname;
    if (pathname === '/oauth2/tokenP') {
      return Response.json({ access_token: 'MOCK_TOKEN', expires_in: 86_400 });
    }
    if (pathname.endsWith('/inquire-balance')) {
      return Response.json({
        rt_cd: '0',
        output1: [
          { pdno: '035420', prdt_name: 'NAVER', hldg_qty: '1', ord_psbl_qty: '1', pchs_avg_pric: '100000', prpr: '100000' },
        ],
        output2: [{ dnca_tot_amt: '9000000', tot_evlu_amt: '9100000' }],
      });
    }
    if (pathname.endsWith('/inquire-daily-ccld')) {
      const isRangeCall =
        parsedUrl.searchParams.get('INQR_STRT_DT') !== parsedUrl.searchParams.get('INQR_END_DT');
      if (phase === 'corrupt_merge') {
        // 1차(당일): 취소확인 4주 / 2차(범위): 거부 4주 -> 병합 시 1 + 0 + 4 + 4 = 9 > 5 손상 행!
        return Response.json({
          rt_cd: '0',
          output1: [
            {
              odno: '97001',
              ord_dt: '20261204',
              pdno: '005930',
              prdt_name: '삼성전자',
              sll_buy_dvsn_cd: '02',
              ord_qty: '5',
              ord_unpr: '70000',
              ord_dvsn_cd: '00',
              tot_ccld_qty: '1',
              tot_ccld_amt: '70000',
              rmn_qty: '0',
              cncl_yn: isRangeCall ? 'N' : 'Y',
              ...(isRangeCall ? { rjct_qty: '4' } : { cncl_cfrm_qty: '4' }),
              ord_gno_brno: '01234',
            },
          ],
        });
      }
      // 후속 깨끗한 조회: 취소/거부 필드 생략, filled=1, remaining=0, cncl_yn='N'
      return Response.json({
        rt_cd: '0',
        output1: [
          {
            odno: '97001',
            ord_dt: '20261204',
            pdno: '005930',
            prdt_name: '삼성전자',
            sll_buy_dvsn_cd: '02',
            ord_qty: '5',
            ord_unpr: '70000',
            ord_dvsn_cd: '00',
            tot_ccld_qty: '1',
            tot_ccld_amt: '70000',
            rmn_qty: '0',
            cncl_yn: 'N',
            ord_gno_brno: '01234',
          },
        ],
      });
    }
    throw new Error(`Unexpected endpoint: ${pathname}`);
  };

  const nowMs = Date.parse('2026-12-04T10:20:00+09:00');
  syncClock(t, nowMs);
  const store = new Store(':memory:');
  try {
    const kis = new KisClient(
      {
        key: CANARY.appKey,
        secret: CANARY.appSecret,
        account: CANARY.cano,
        product: CANARY.product,
      },
      customTransport,
      0,
      undefined,
      () => nowMs,
    );
    const acct = kis.accountFingerprint();
    // 전일 이월 관리 포지션을 시드해 refresh() 시 당일 조회 + 범위 조회 병합이 실행되게 함
    store.saveAutopilotPosition(acct, {
      code: '035420',
      name: 'NAVER',
      kind: 'stock',
      qty: 1,
      sellableQty: 1,
      averagePrice: 100_000,
      currentPrice: 100_000,
      highestPrice: 100_000,
      atrValue: 800,
      stopLossPrice: 96_500,
      chandelierStopPrice: null,
      effectiveStopPrice: 96_500,
      takeProfitPrice: 108_000,
      distanceToStopPct: 3.62,
      entryDay: '2026-12-03',
      carriedOver: true,
      managedByAutopilot: true,
      managedQty: 1,
      updatedAt: '2026-12-03T06:00:00.000Z',
    });
    store['db']
      .prepare(
        `INSERT INTO autopilot_position_tracking (account, code, managed_qty, sell_fills_json, ap_buy_fills_json, updated_at)
         VALUES (?, '035420', 1, '{}', '{}', '2026-12-03T06:00:00.000Z')`,
      )
      .run(acct);

    const reqId = randomUUID();
    store.savePaper({
      requestId: reqId,
      code: '005930',
      side: 'buy',
      qty: 5,
      price: 70_000,
      createdAt: '2026-12-04T01:10:00.000Z',
      tradeDate: '20261204',
      status: 'accepted',
      brokerId: '97001',
      organization: '01234',
      filled: 0,
      remaining: 5,
      message: '접수 완료',
    });

    const paper = new PaperBroker(store, kis);

    // 1) 손상 병합 관측 -> 로컬 PaperOrder에 오염된 confirmedCancelQty=4 · rejectedQty=4 영속 저장 금지 검증!
    const refCorrupt = await paper.refresh(true);
    const mergedBroker = refCorrupt.brokerOrders.find((r) => r.brokerId === '97001')!;
    assert.equal(mergedBroker.quantityInconsistent, true);
    const afterCorruptLocal = store.findPaperOrder(reqId)!;
    assert.equal(afterCorruptLocal.status, 'unknown');
    assert.equal(
      afterCorruptLocal.confirmedCancelQty,
      undefined,
      '손상 브로커 행의 오염된 confirmedCancelQty가 로컬 PaperOrder에 영속 저장되면 안 된다',
    );
    assert.equal(
      afterCorruptLocal.rejectedQty,
      undefined,
      '손상 브로커 행의 오염된 rejectedQty가 로컬 PaperOrder에 영속 저장되면 안 된다',
    );

    // 2) 심층 방어(Defense-in-Depth): 만약 기존 DB 로컬 행에 이미 { filled: 1, remaining: 0, confirmedCancelQty: 4, rejectedQty: 4 }가 오염 저장되어 있었다고 가정하더라도,
    //    후속 깨끗한 조회(필드 생략, filled=1, remaining=0) 후 수동 confirm 시 오염값이 되살아나지 않아야 함!
    store['db']
      .prepare('UPDATE paper_orders SET body = ? WHERE request_id = ?')
      .run(
        JSON.stringify({
          ...afterCorruptLocal,
          filled: 1,
          remaining: 0,
          confirmedCancelQty: 4,
          rejectedQty: 4,
        }),
        reqId,
      );

    phase = 'clean_omitted';
    const insp = await paper.inspectRecovery(reqId);
    const confirmed = await paper.confirmRecovery({
      id: reqId,
      evidenceId: insp.evidenceId,
      brokerId: '97001',
      organization: '01234',
      confirmed: true,
      resolution: 'rejected',
      reason: '부분체결 1주 후 잔량 4주 거부 확인 종결',
    });

    assert.equal(confirmed.status, 'rejected');
    assert.equal(confirmed.filled, 1);
    assert.equal(confirmed.remaining, 0);
    assert.equal(confirmed.confirmedCancelQty, undefined, '오염된 confirmedCancelQty=4 폴백이 되살아나면 안 된다');
    assert.equal(confirmed.rejectedQty, 4);
    assert.equal(
      confirmed.filled +
        confirmed.remaining +
        (confirmed.confirmedCancelQty ?? 0) +
        (confirmed.rejectedQty ?? 0) <=
        confirmed.qty,
      true,
      '수동 확정 종결 주문은 반드시 수량 보존식(<= qty)을 만족해야 한다',
    );
  } finally {
    store.close();
  }
});

// ============================================================================
// 40. [R10-M2] 브로커 행 병합 headerConflict에 price 충돌 추가(filled 오확정 차단)
// ============================================================================

test('[R10-M2] 동일 주문키의 1차 조회(price=70000)와 2차 조회(price=71000) 병합 시 가격 충돌을 headerConflict로 감지해 quantityInconsistent=true·cancelled=false로 격리하고 로컬 주문을 filled로 확정하지 않고 unknown으로 유지한다', async (t) => {
  // 1) 순수 병합 함수 양방향(70000->71000, 71000->70000) 검증
  for (const [firstPrice, secondPrice] of [
    [70_000, 71_000],
    [71_000, 70_000],
  ] as const) {
    const merged = mergeBrokerOrderSnapshots(
      [
        {
          brokerId: '98001',
          organization: '01234',
          date: '20261204',
          code: '005930',
          name: '삼성전자',
          side: 'buy',
          qty: 1,
          price: firstPrice,
          filled: 1,
          remaining: 0,
          cancelled: false,
        },
      ],
      [
        {
          brokerId: '98001',
          organization: '01234',
          date: '20261204',
          code: '005930',
          name: '삼성전자',
          side: 'buy',
          qty: 1,
          price: secondPrice,
          filled: 0,
          remaining: 1,
          cancelled: false,
        },
      ],
    );
    assert.equal(merged.length, 1);
    assert.equal(merged[0]!.quantityInconsistent, true);
    assert.equal(merged[0]!.cancelled, false);
  }

  // 2) PaperBroker.refresh(true) 통합 검증: 1차 당일 조회는 price=70000, filled=1이고 2차 범위 조회는 price=71000, filled=0일 때
  //    과거 행(filled=1, price=70000)으로 filled 확정되지 않고 unknown으로 차단됨을 검증!
  const customTransport: typeof fetch = async (input) => {
    const parsedUrl = new URL(String(input));
    const pathname = parsedUrl.pathname;
    if (pathname === '/oauth2/tokenP') {
      return Response.json({ access_token: 'MOCK_TOKEN', expires_in: 86_400 });
    }
    if (pathname.endsWith('/inquire-balance')) {
      return Response.json({
        rt_cd: '0',
        output1: [
          { pdno: '035420', prdt_name: 'NAVER', hldg_qty: '1', ord_psbl_qty: '1', pchs_avg_pric: '100000', prpr: '100000' },
        ],
        output2: [{ dnca_tot_amt: '9000000', tot_evlu_amt: '9100000' }],
      });
    }
    if (pathname.endsWith('/inquire-daily-ccld')) {
      const isRangeCall =
        parsedUrl.searchParams.get('INQR_STRT_DT') !== parsedUrl.searchParams.get('INQR_END_DT');
      return Response.json({
        rt_cd: '0',
        output1: [
          {
            odno: '98001',
            ord_dt: '20261204',
            pdno: '005930',
            prdt_name: '삼성전자',
            sll_buy_dvsn_cd: '02',
            ord_qty: '1',
            ord_unpr: isRangeCall ? '71000' : '70000',
            ord_dvsn_cd: '00',
            tot_ccld_qty: isRangeCall ? '0' : '1',
            rmn_qty: isRangeCall ? '1' : '0',
            cncl_yn: 'N',
            ord_gno_brno: '01234',
          },
        ],
      });
    }
    throw new Error(`Unexpected endpoint: ${pathname}`);
  };

  const nowMs = Date.parse('2026-12-04T10:30:00+09:00');
  syncClock(t, nowMs);
  const store = new Store(':memory:');
  try {
    const kis = new KisClient(
      {
        key: CANARY.appKey,
        secret: CANARY.appSecret,
        account: CANARY.cano,
        product: CANARY.product,
      },
      customTransport,
      0,
      undefined,
      () => nowMs,
    );
    const acct = kis.accountFingerprint();
    store.saveAutopilotPosition(acct, {
      code: '035420',
      name: 'NAVER',
      kind: 'stock',
      qty: 1,
      sellableQty: 1,
      averagePrice: 100_000,
      currentPrice: 100_000,
      highestPrice: 100_000,
      atrValue: 800,
      stopLossPrice: 96_500,
      chandelierStopPrice: null,
      effectiveStopPrice: 96_500,
      takeProfitPrice: 108_000,
      distanceToStopPct: 3.62,
      entryDay: '2026-12-03',
      carriedOver: true,
      managedByAutopilot: true,
      managedQty: 1,
      updatedAt: '2026-12-03T06:00:00.000Z',
    });
    store['db']
      .prepare(
        `INSERT INTO autopilot_position_tracking (account, code, managed_qty, sell_fills_json, ap_buy_fills_json, updated_at)
         VALUES (?, '035420', 1, '{}', '{}', '2026-12-03T06:00:00.000Z')`,
      )
      .run(acct);

    const reqId = randomUUID();
    store.savePaper({
      requestId: reqId,
      code: '005930',
      side: 'buy',
      qty: 1,
      price: 70_000,
      createdAt: '2026-12-04T01:25:00.000Z',
      tradeDate: '20261204',
      status: 'accepted',
      brokerId: '98001',
      organization: '01234',
      filled: 0,
      remaining: 1,
      message: '접수 완료',
    });

    const paper = new PaperBroker(store, kis);
    const refreshed = await paper.refresh(true);
    const mergedRow = refreshed.brokerOrders.find((r) => r.brokerId === '98001')!;
    assert.equal(mergedRow.quantityInconsistent, true);
    assert.equal(mergedRow.cancelled, false);

    const localAfter = store.findPaperOrder(reqId)!;
    assert.equal(
      localAfter.status,
      'unknown',
      '가격 충돌(70000 vs 71000) 브로커 행이 과거 행으로 filled 확정되면 안 되며 unknown으로 차단되어야 한다',
    );
    assert.equal(localAfter.filled, 0);
  } finally {
    store.close();
  }
});

// ============================================================================
// 41. [R11-B1] 추적 행 없는 구형 원장에서 partial -> filled 매도 기준량 산정 Fail-Closed
// ============================================================================

test('[R11-B1] 추적 행 없는 구형 원장(관리 1주, prior.updatedAt=T1)에서 T1 당시 partial(1/2주 체결)이던 매도 주문이 T2 > T1에 2주 전량 체결되고 외부 수동 매수 1주가 들어와 잔고 1주가 된 경우, 매도 기준량을 Fail-Closed(0)로 두어 managedQty=0·보호매도 한도 0주로 외부 재매수를 보호한다', async (t) => {
  const t1Ms = Date.parse('2026-12-03T09:10:00+09:00');
  const t2Ms = Date.parse('2026-12-03T09:25:00+09:00');
  syncClock(t, t1Ms);

  const h = createPhase0Harness({
    t,
    initialNow: t1Ms,
  });
  const acct = h.kis.accountFingerprint();
  seedMasterAndBars(h.store, [
    { code: '005930', name: '삼성전자', sector: '반도체' },
    { code: '000660', name: 'SK하이닉스', sector: '반도체' },
  ]);
  seedPreOpenBaseline(h.store, acct, '2026-12-03', 10_000_000);
  h.mockState.quotes.set('005930', { price: 70_000, upper: 91_000, lower: 49_000, tickSize: 100 });
  h.mockState.quotes.set('000660', { price: 100_000, upper: 130_000, lower: 70_000, tickSize: 100 });

  const srv = await h.startHttpServer();
  try {
    // 1) 구형 원장 시드(005930: refresh 대조 전이 경로 / 000660: T2에 이미 savePaper로 filled 갱신된 경로 동시 검증!)
    for (const [code, name, price, buyOdno, sellOdno] of [
      ['005930', '삼성전자', 70_000, '99001', '99002'],
      ['000660', 'SK하이닉스', 100_000, '99101', '99102'],
    ] as const) {
      const legacyBuyReq = `r11-b1-legacy-buy-${code}`;
      h.store.reserveAutopilotClaim({
        signalKey: `r11-b1-sig-${code}`,
        requestId: legacyBuyReq,
        account: acct,
        day: '2026-12-03',
        code,
        side: 'buy',
        intent: 'entry',
        reservedAmount: price * 2,
        createdAt: '2026-12-03T00:02:00.000Z',
      });
      h.store.updateAutopilotClaimStatus(legacyBuyReq, 'filled');
      h.store.savePaper({
        requestId: legacyBuyReq,
        code,
        side: 'buy',
        qty: 2,
        price,
        createdAt: '2026-12-03T00:02:00.000Z',
        tradeDate: '20261203',
        status: 'filled',
        brokerId: buyOdno,
        organization: '01234',
        filled: 2,
        remaining: 0,
        fillAmount: price * 2,
        message: '과거 자체 매수 2주 체결',
      });

      // T1(00:10Z) 시점: 2주 매도 주문 중 1주만 부분 체결(partial)되어 관리 수량이 1주 남은 상태!
      h.store.savePaper({
        requestId: `r11-b1-partial-sell-${code}`,
        code,
        side: 'sell',
        qty: 2,
        price,
        createdAt: '2026-12-03T00:05:00.000Z',
        tradeDate: '20261203',
        status: 'partial',
        brokerId: sellOdno,
        organization: '01234',
        filled: 1,
        remaining: 1,
        fillAmount: price,
        message: '1주 부분체결(잔량 1주)',
      });
      h.store.saveAutopilotPosition(acct, {
        code,
        name,
        kind: 'stock',
        qty: 1,
        sellableQty: 1,
        averagePrice: price,
        currentPrice: price,
        highestPrice: price,
        atrValue: 700,
        stopLossPrice: Math.floor(price * 0.965),
        chandelierStopPrice: null,
        effectiveStopPrice: Math.floor(price * 0.965),
        takeProfitPrice: Math.ceil(price * 1.08),
        distanceToStopPct: 3.62,
        entryDay: '2026-12-03',
        carriedOver: false,
        managedByAutopilot: true,
        managedQty: 1,
        updatedAt: new Date(t1Ms).toISOString(), // T1 = 2026-12-03T00:10:00.000Z
      });
      assert.equal(h.store.autopilotPositionTracking(acct, code), null);
    }

    // 2) 시계를 T2(09:25 KST > T1)로 진행:
    //    - 2주 매도 주문이 2주 전량 체결(filled)로 완료되었고
    //    - 외부 수동 매수 1주가 체결되어 두 종목 모두 계좌 최종 잔고 1주!
    syncClock(t, t2Ms);
    h.setNow(t2Ms);

    // 000660은 대조 전 이미 T2(> T1)에 savePaper로 status='filled', filled=2가 선반영된 경우도 함께 검증!
    h.store.savePaper({
      requestId: 'r11-b1-partial-sell-000660',
      code: '000660',
      side: 'sell',
      qty: 2,
      price: 100_000,
      createdAt: '2026-12-03T00:05:00.000Z',
      tradeDate: '20261203',
      status: 'filled',
      brokerId: '99102',
      organization: '01234',
      filled: 2,
      remaining: 0,
      fillAmount: 200_000,
      message: 'T2에 전량 체결 완료',
    });

    h.mockState.brokerOrders.push(
      {
        odno: '99001',
        ord_dt: '20261203',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02',
        ord_qty: '2',
        ord_unpr: '70000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '2',
        tot_ccld_amt: '140000',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '01234',
      },
      {
        odno: '99002',
        ord_dt: '20261203',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '01', // T2에 2주 전량 매도 체결!
        ord_qty: '2',
        ord_unpr: '70000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '2',
        tot_ccld_amt: '140000',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '01234',
      },
      {
        odno: '99003',
        ord_dt: '20261203',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02', // 외부 수동 재매수 1주
        ord_qty: '1',
        ord_unpr: '70500',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        tot_ccld_amt: '70500',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '01234',
      },
      {
        odno: '99101',
        ord_dt: '20261203',
        pdno: '000660',
        prdt_name: 'SK하이닉스',
        sll_buy_dvsn_cd: '02',
        ord_qty: '2',
        ord_unpr: '100000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '2',
        tot_ccld_amt: '200000',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '01234',
      },
      {
        odno: '99102',
        ord_dt: '20261203',
        pdno: '000660',
        prdt_name: 'SK하이닉스',
        sll_buy_dvsn_cd: '01',
        ord_qty: '2',
        ord_unpr: '100000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '2',
        tot_ccld_amt: '200000',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '01234',
      },
      {
        odno: '99103',
        ord_dt: '20261203',
        pdno: '000660',
        prdt_name: 'SK하이닉스',
        sll_buy_dvsn_cd: '02', // 외부 수동 재매수 1주
        ord_qty: '1',
        ord_unpr: '101000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        tot_ccld_amt: '101000',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '01234',
      },
    );
    h.mockState.positions = [
      { pdno: '005930', prdt_name: '삼성전자', hldg_qty: '1', ord_psbl_qty: '1', pchs_avg_pric: '70500', prpr: '70500' },
      { pdno: '000660', prdt_name: 'SK하이닉스', hldg_qty: '1', ord_psbl_qty: '1', pchs_avg_pric: '101000', prpr: '101000' },
    ];

    const armRes = await srv.postJson('/api/autopilot/arm', { adoptExistingHoldings: [] });
    assert.equal(armRes.status, 200);
    const positions = armRes.body.autopilot.positions as Array<{
      code: string;
      managedQty?: number;
      managedByAutopilot: boolean;
    }>;

    for (const code of ['005930', '000660'] as const) {
      const pos = positions.find((p) => p.code === code);
      assert.equal(
        pos?.managedQty,
        0,
        `${code}: T1 이후 partial -> filled 추가 체결된 매도는 기준량 0(Fail-Closed)으로 차감되어 외부 1주의 managedQty===0이어야 한다`,
      );
      assert.equal(pos?.managedByAutopilot, false);
    }

    // 3) 손절가 이하 WS 틱 유입 시에도 보호매도 한도가 0주이므로 매도 주문 발주가 0건이어야 함!
    const ws = h.sockets.at(-1)!;
    ws.emit('open');
    ws.acknowledgeAll(armRes.body.autopilot.signalBook.subscribedCodes, CANARY.htsId);
    await new Promise((r) => setTimeout(r, 30));

    h.mockState.quotes.set('005930', { price: 65_000, upper: 91_000, lower: 49_000, tickSize: 100 });
    ws.frame(buildWsPriceFrame('005930', 65_000, 60, '092505', '20261203'));
    await new Promise((r) => setTimeout(r, 80));

    const sellSubmissions = h.submittedOrders.filter((o) => o.tr === 'VTTC0011U');
    assert.equal(
      sellSubmissions.length,
      0,
      '외부 재매수 1주는 보호매도 한도가 0주이므로 손절가 이탈 시에도 매도 발주가 0건이어야 한다',
    );
  } finally {
    await srv.closeServer();
    h.cleanup();
  }
});

// ============================================================================
// 42. [R11-M1] 주문 5·체결 1·잔량 0 + 명시적 confirmedCancelQty=0·rejectedQty=0 시 inspect·confirm 계약 일치
// ============================================================================

test('[R11-M1] 주문 5주·체결 1주·잔량 0에서 브로커가 명시적으로 confirmedCancelQty=0·rejectedQty=0을 반환할 때 recovery/inspect는 수동 종결 가능을 안내하고 recovery/confirm은 원수량(0/0, filled=1)을 조작 없이 보존하며 정상 종결한다', async (t) => {
  const h = createPhase0Harness({
    t,
    initialNow: Date.parse('2026-12-03T11:30:00+09:00'),
  });
  const srv = await h.startHttpServer();
  try {
    const reqReject = randomUUID();
    const reqCancel = randomUUID();
    for (const [reqId, odno] of [
      [reqReject, '99501'],
      [reqCancel, '99502'],
    ] as const) {
      h.store.savePaper({
        requestId: reqId,
        code: '005930',
        side: 'buy',
        qty: 5,
        price: 70_000,
        createdAt: '2026-12-03T02:20:00.000Z',
        tradeDate: '20261203',
        status: 'unknown',
        brokerId: odno,
        organization: '01234',
        filled: 0,
        remaining: 5,
        message: '응답 불명',
      });
    }

    h.mockState.brokerOrders = [
      {
        odno: '99501',
        ord_dt: '20261203',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02',
        ord_qty: '5',
        ord_unpr: '70000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        rmn_qty: '0',
        cncl_yn: 'N',
        cncl_cfrm_qty: '0',
        rjct_qty: '0',
        ord_gno_brno: '01234',
      },
      {
        odno: '99502',
        ord_dt: '20261203',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02',
        ord_qty: '5',
        ord_unpr: '70000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        tot_ccld_amt: '70000',
        rmn_qty: '0',
        cncl_yn: 'N',
        cncl_cfrm_qty: '0',
        rjct_qty: '0',
        ord_gno_brno: '01234',
      },
    ];

    // 1) rejected 수동 종결 검증
    const inspRej = await srv.postJson('/api/kis/recovery/inspect', { id: reqReject });
    assert.equal(inspRej.status, 200);
    assert.equal(
      inspRej.body.manualResolutionRequired,
      true,
      'confirmedCancelQty=0·rejectedQty=0 잔량 0 미비 행은 inspect에서 수동 종결 가능(manualResolutionRequired=true)이어야 한다',
    );

    const confRej = await srv.postJson('/api/kis/recovery/confirm', {
      id: reqReject,
      evidenceId: inspRej.body.evidenceId,
      brokerId: '99501',
      organization: '01234',
      confirmed: true,
      resolution: 'rejected',
      reason: 'HTS 확인 결과 1주 체결 후 잔량 4주 거부 확인(브로커 응답 수량 0/0)',
    });
    assert.equal(confRej.status, 200);
    const savedRej = h.store.findPaperOrder(reqReject)!;
    assert.equal(savedRej.status, 'rejected');
    assert.equal(savedRej.filled, 1);
    assert.equal(savedRej.remaining, 0);
    assert.equal(savedRej.confirmedCancelQty, 0, '브로커 원수량 confirmedCancelQty=0이 조작 없이 보존되어야 한다');
    assert.equal(savedRej.rejectedQty, 0, '브로커 원수량 rejectedQty=0이 조작 없이 보존되어야 한다');

    // 2) cancelled 수동 종결 검증
    const inspCan = await srv.postJson('/api/kis/recovery/inspect', { id: reqCancel });
    assert.equal(inspCan.status, 200);
    assert.equal(inspCan.body.manualResolutionRequired, true);

    const confCan = await srv.postJson('/api/kis/recovery/confirm', {
      id: reqCancel,
      evidenceId: inspCan.body.evidenceId,
      brokerId: '99502',
      organization: '01234',
      confirmed: true,
      resolution: 'cancelled',
      reason: 'HTS 확인 결과 1주 체결 후 잔량 4주 취소 확인(브로커 응답 수량 0/0)',
    });
    assert.equal(confCan.status, 200);
    const savedCan = h.store.findPaperOrder(reqCancel)!;
    assert.equal(savedCan.status, 'cancelled');
    assert.equal(savedCan.filled, 1);
    assert.equal(savedCan.fillAmount, 70_000);
    assert.equal(savedCan.remaining, 0);
    assert.equal(savedCan.confirmedCancelQty, 0);
    assert.equal(savedCan.rejectedQty, 0);

    // 3) 후속 동일 브로커 응답(0/0 + 최초 fillAmount=70000 도착) 재조회 시 허위 모순 경보 0건 및 fillAmount 보강 검증!
    h.mockState.brokerOrders[0]!.tot_ccld_amt = '70000';
    await srv.postJson('/api/kis/orders', {});
    assert.equal(h.store.findPaperOrder(reqReject)?.fillAmount, 70_000);
    assert.equal(
      h.store.paperAudit(reqReject).filter((a) => a.action === 'reconcile_contradiction').length,
      0,
    );
    assert.equal(
      h.store.paperAudit(reqCancel).filter((a) => a.action === 'reconcile_contradiction').length,
      0,
    );
  } finally {
    await srv.closeServer();
    h.cleanup();
  }
});

// ============================================================================
// 43. [R12-B1] 추적 행 없는 구형 원장의 비대칭 Fail-Closed 기준선(매도 종결메타 필수 · 매수 createdAt<=prior 전량 반영)
// ============================================================================

test('[R12-B1] 추적 행 없는 구형 원장에서 (a) 종결 시각 메타·감사가 없는 매도 2주(createdAt<=prior.updatedAt) + 외부 재매수 1주는 기준량 0으로 차감해 managedQty=0·보호매도 0주가 되며, (b) 이미 체결 1주인 구형 자체 매수(createdAt<=prior.updatedAt)가 체크포인트 후 unknown->partial 상태 변이(updatedAt>prior.updatedAt) + 외부 매수 1주 추가돼도 중복 가산 없이 managedQty=1·보호매도 한도 1주를 유지한다', async (t) => {
  const t0Ms = Date.parse('2026-12-03T09:05:00+09:00');
  const t1Ms = Date.parse('2026-12-03T09:10:00+09:00');
  const t2Ms = Date.parse('2026-12-03T09:20:00+09:00');
  syncClock(t, t1Ms);

  const h = createPhase0Harness({
    t,
    initialNow: t1Ms,
  });
  const acct = h.kis.accountFingerprint();
  seedMasterAndBars(h.store, [
    { code: '005930', name: '삼성전자', sector: '반도체' },
    { code: '000660', name: 'SK하이닉스', sector: '반도체' },
  ]);
  seedPreOpenBaseline(h.store, acct, '2026-12-03', 10_000_000);
  h.mockState.quotes.set('005930', { price: 70_000, upper: 91_000, lower: 49_000, tickSize: 100 });
  h.mockState.quotes.set('000660', { price: 100_000, upper: 130_000, lower: 70_000, tickSize: 100 });

  const srv = await h.startHttpServer();
  try {
    await srv.postJson('/api/autopilot/policy', {
      expectedRevision: 1,
      policy: { useChandelierTrail: false, stopLossPct: 3.5, maxOrderAmount: 500_000 },
    });

    // --- (a) 005930 시드: 구형 관리 1주(T1) + 종결 시각 메타/감사 없는 매도 2주(createdAt=T0<=T1) ---
    h.store.saveAutopilotPosition(acct, {
      code: '005930',
      name: '삼성전자',
      kind: 'stock',
      qty: 1,
      sellableQty: 1,
      averagePrice: 70_000,
      currentPrice: 70_000,
      highestPrice: 70_000,
      atrValue: 700,
      stopLossPrice: 67_550,
      chandelierStopPrice: null,
      effectiveStopPrice: 67_550,
      takeProfitPrice: 75_600,
      distanceToStopPct: 3.62,
      entryDay: '2026-12-03',
      carriedOver: false,
      managedByAutopilot: true,
      managedQty: 1,
      updatedAt: new Date(t1Ms).toISOString(),
    });
    // 감사·paper_order_checks·reconciledAt 없이 단순 savePaper(createdAt=T0<=T1)로만 존재하는 매도 2주!
    h.store.savePaper({
      requestId: 'r12-b1-unproven-sell-005930',
      code: '005930',
      side: 'sell',
      qty: 2,
      price: 70_000,
      createdAt: new Date(t0Ms).toISOString(),
      tradeDate: '20261203',
      status: 'filled',
      brokerId: '99601',
      organization: '01234',
      filled: 2,
      remaining: 0,
      fillAmount: 140_000,
      message: '종결 시각 메타 없는 구형 매도 2주',
    });
    assert.equal(h.store.autopilotPositionTracking(acct, '005930'), null);

    // --- (b) 000660 시드: 구형 관리 1주(T1) + 이미 체결 1주인 자체 매수(qty=2, filled=1, status='unknown', createdAt=T0<=T1) ---
    const apBuyReqB = 'r12-b1-unknown-to-partial-000660';
    h.store.reserveAutopilotClaim({
      signalKey: 'r12-b1-sig-000660',
      requestId: apBuyReqB,
      account: acct,
      day: '2026-12-03',
      code: '000660',
      side: 'buy',
      intent: 'entry',
      reservedAmount: 200_000,
      createdAt: new Date(t0Ms).toISOString(),
    });
    h.store.savePaper({
      requestId: apBuyReqB,
      code: '000660',
      side: 'buy',
      qty: 2,
      price: 100_000,
      createdAt: new Date(t0Ms).toISOString(),
      tradeDate: '20261203',
      status: 'unknown',
      brokerId: '99701',
      organization: '01234',
      filled: 1,
      remaining: 1,
      fillAmount: 100_000,
      message: 'T1 이전에 이미 1주 체결되었으나 상태만 unknown인 구형 자체 매수',
    });
    h.store.saveAutopilotPosition(acct, {
      code: '000660',
      name: 'SK하이닉스',
      kind: 'stock',
      qty: 1,
      sellableQty: 1,
      averagePrice: 100_000,
      currentPrice: 100_000,
      highestPrice: 100_000,
      atrValue: 800,
      stopLossPrice: 96_500,
      chandelierStopPrice: null,
      effectiveStopPrice: 96_500,
      takeProfitPrice: 108_000,
      distanceToStopPct: 3.62,
      entryDay: '2026-12-03',
      carriedOver: false,
      managedByAutopilot: true,
      managedQty: 1,
      updatedAt: new Date(t1Ms).toISOString(),
    });
    assert.equal(h.store.autopilotPositionTracking(acct, '000660'), null);

    // 시계를 T2(> T1)로 진행:
    // - (a) 005930: 외부 수동 재매수 1주(계좌 1주)
    // - (b) 000660: 구형 자체 매수가 unknown(filled=1) -> partial(filled=1)로 상태만 변이(updatedAt=T2>T1) + 외부 매수 1주 추가(계좌 2주)
    syncClock(t, t2Ms);
    h.setNow(t2Ms);

    h.mockState.brokerOrders.push(
      {
        odno: '99601',
        ord_dt: '20261203',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '01',
        ord_qty: '2',
        ord_unpr: '70000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '2',
        tot_ccld_amt: '140000',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '01234',
      },
      {
        odno: '99602',
        ord_dt: '20261203',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02', // 외부 재매수 1주
        ord_qty: '1',
        ord_unpr: '70500',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        tot_ccld_amt: '70500',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '01234',
      },
      {
        odno: '99701',
        ord_dt: '20261203',
        pdno: '000660',
        prdt_name: 'SK하이닉스',
        sll_buy_dvsn_cd: '02', // 체결수량 변함없이 filled=1, remaining=1 -> unknown에서 partial로만 상태 전이!
        ord_qty: '2',
        ord_unpr: '100000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        tot_ccld_amt: '100000',
        rmn_qty: '1',
        cncl_yn: 'N',
        ord_gno_brno: '01234',
      },
      {
        odno: '99702',
        ord_dt: '20261203',
        pdno: '000660',
        prdt_name: 'SK하이닉스',
        sll_buy_dvsn_cd: '02', // 외부 수동 매수 1주 추가!
        ord_qty: '1',
        ord_unpr: '100000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        tot_ccld_amt: '100000',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '01234',
      },
    );
    h.mockState.positions = [
      { pdno: '005930', prdt_name: '삼성전자', hldg_qty: '1', ord_psbl_qty: '1', pchs_avg_pric: '70500', prpr: '70500' },
      { pdno: '000660', prdt_name: 'SK하이닉스', hldg_qty: '2', ord_psbl_qty: '2', pchs_avg_pric: '100000', prpr: '100000' },
    ];

    // 1차 대조(/api/kis/orders):
    // - 000660 구형 자체 매수가 unknown(filled=1) -> partial(filled=1)로 상태 전이(updatedAt=T2>T1)
    // - 비가동 구형 원장 대조(reconcileDisarmedAutopilotPositions)에서 005930=0, 000660=1 검증!
    const ordRefRes = await srv.postJson('/api/kis/orders', {});
    assert.equal(ordRefRes.status, 200);
    assert.equal(h.store.findPaperOrder(apBuyReqB)?.status, 'partial');

    const disarmedPositions = h.store.autopilotPositions(acct);
    assert.equal(disarmedPositions.find((p) => p.code === '005930')?.managedQty, 0);
    assert.equal(disarmedPositions.find((p) => p.code === '005930')?.managedByAutopilot, false);
    assert.equal(disarmedPositions.find((p) => p.code === '000660')?.managedQty, 1);
    assert.equal(disarmedPositions.find((p) => p.code === '000660')?.managedByAutopilot, true);

    // 가동 경로(syncPositionsFromConnection)에서도 추적 행 없는 구형 원장 + partial(updatedAt=T2>T1) 상태를 직접 검증하기 위해
    // 초기 시드 상태를 복원(000660 주문은 이미 unknown->partial로 갱신 완료된 상태!)한 뒤 arm 실행!
    h.store['db'].exec('DELETE FROM autopilot_position_tracking');
    h.store.saveAutopilotPosition(acct, {
      code: '005930',
      name: '삼성전자',
      kind: 'stock',
      qty: 1,
      sellableQty: 1,
      averagePrice: 70_000,
      currentPrice: 70_000,
      highestPrice: 70_000,
      atrValue: 700,
      stopLossPrice: 67_550,
      chandelierStopPrice: null,
      effectiveStopPrice: 67_550,
      takeProfitPrice: 75_600,
      distanceToStopPct: 3.62,
      entryDay: '2026-12-03',
      carriedOver: false,
      managedByAutopilot: true,
      managedQty: 1,
      updatedAt: new Date(t1Ms).toISOString(),
    });
    h.store.saveAutopilotPosition(acct, {
      code: '000660',
      name: 'SK하이닉스',
      kind: 'stock',
      qty: 1,
      sellableQty: 1,
      averagePrice: 100_000,
      currentPrice: 100_000,
      highestPrice: 100_000,
      atrValue: 800,
      stopLossPrice: 96_500,
      chandelierStopPrice: null,
      effectiveStopPrice: 96_500,
      takeProfitPrice: 108_000,
      distanceToStopPct: 3.62,
      entryDay: '2026-12-03',
      carriedOver: false,
      managedByAutopilot: true,
      managedQty: 1,
      updatedAt: new Date(t1Ms).toISOString(),
    });

    const armRes = await srv.postJson('/api/autopilot/arm', { adoptExistingHoldings: [] });
    assert.equal(armRes.status, 200);
    assert.equal(h.store.findPaperOrder(apBuyReqB)?.status, 'partial');

    const positions = armRes.body.autopilot.positions as Array<{
      code: string;
      qty: number;
      managedQty?: number;
      managedByAutopilot: boolean;
    }>;

    const posA = positions.find((p) => p.code === '005930')!;
    assert.equal(
      posA.managedQty,
      0,
      '(a) 종결 시각 메타/감사가 없는 구형 매도는 createdAt 폴백 없이 기준량 0으로 보수 차감되어 managedQty=0이어야 한다',
    );
    assert.equal(posA.managedByAutopilot, false);

    const posB = positions.find((p) => p.code === '000660')!;
    assert.equal(posB.qty, 2);
    assert.equal(
      posB.managedQty,
      1,
      '(b) createdAt<=prior.updatedAt인 구형 자체 매수가 unknown->partial로 상태만 변이돼도 중복 가산 없이 managedQty=1이어야 한다',
    );
    assert.equal(posB.managedByAutopilot, true);

    // 잔여 미체결 매수 1주(99701)가 취소 종결된 뒤 두 종목 모두 손절가 이하 WS 틱 유입 ->
    // 005930은 매도 0주, 000660은 정확히 1주만 보호매도 발주됨을 검증!
    const hynixBuyRow = h.mockState.brokerOrders.find((r) => r.odno === '99701')!;
    hynixBuyRow.rmn_qty = '0';
    hynixBuyRow.cncl_yn = 'Y';
    hynixBuyRow.cncl_cfrm_qty = '1';
    await srv.postJson('/api/kis/orders', {});

    const ws = h.sockets.at(-1)!;
    ws.emit('open');
    ws.acknowledgeAll(armRes.body.autopilot.signalBook.subscribedCodes, CANARY.htsId);
    await new Promise((r) => setTimeout(r, 30));

    const tickNowMs = Date.parse('2026-12-03T09:20:07+09:00');
    syncClock(t, tickNowMs);
    h.setNow(tickNowMs);
    h.mockState.quotes.set('005930', { price: 65_000, upper: 91_000, lower: 49_000, tickSize: 100 });
    h.mockState.quotes.set('000660', { price: 93_000, upper: 130_000, lower: 70_000, tickSize: 100 });
    ws.frame(buildWsPriceFrame('005930', 65_000, 60, '092005', '20261203'));
    ws.frame(buildWsPriceFrame('000660', 93_000, 60, '092006', '20261203'));
    await new Promise((r) => setTimeout(r, 100));

    const sellSamsung = h.submittedOrders.filter((o) => o.tr === 'VTTC0011U' && o.body.PDNO === '005930');
    assert.equal(sellSamsung.length, 0, '(a) 005930 보호매도 한도는 0주이므로 매도 발주가 0건이어야 한다');

    const sellHynix = h.submittedOrders.filter((o) => o.tr === 'VTTC0011U' && o.body.PDNO === '000660');
    assert.equal(sellHynix.length, 1, '(b) 000660은 보호매도 1건이 발주되어야 한다');
    assert.equal(sellHynix[0]!.body.ORD_QTY, '1', '(b) 000660 보호매도 한도는 2주가 아닌 정확히 1주여야 한다');
  } finally {
    await srv.closeServer();
    h.cleanup();
  }
});

// ============================================================================
// 44. [R12-M1] recovery/inspect · recovery/confirm 수동 복구 적합성 단일 함수(evaluateManualResolutionEligibility) 통합
// ============================================================================

test('[R12-M1] 주문 5·체결 1·취소 2·거부 2·cncl_yn=Y 혼재 행 및 단일 방향 확정 행에서 recovery/inspect의 allowedOutcomes·manualResolutionRequired와 recovery/confirm 수락/거부 계약이 단일 판정 함수로 100% 일치한다', async (t) => {
  const h = createPhase0Harness({
    t,
    initialNow: Date.parse('2026-12-03T11:45:00+09:00'),
  });
  const srv = await h.startHttpServer();
  try {
    const reqMixRej = randomUUID();
    const reqMixCan = randomUUID();
    const reqOnlyCan = randomUUID();
    const reqOnlyRej = randomUUID();

    for (const [reqId, odno] of [
      [reqMixRej, '99801'],
      [reqMixCan, '99802'],
      [reqOnlyCan, '99803'],
      [reqOnlyRej, '99804'],
    ] as const) {
      h.store.savePaper({
        requestId: reqId,
        code: '005930',
        side: 'buy',
        qty: 5,
        price: 70_000,
        createdAt: '2026-12-03T02:30:00.000Z',
        tradeDate: '20261203',
        status: 'unknown',
        brokerId: odno,
        organization: '01234',
        filled: 0,
        remaining: 5,
        message: '응답 불명',
      });
    }

    h.mockState.brokerOrders = [
      // (1) 주문 5 · 체결 1 · 취소 2 · 거부 2 · cncl_yn='Y' (rejected 확정용)
      {
        odno: '99801',
        ord_dt: '20261203',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02',
        ord_qty: '5',
        ord_unpr: '70000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        tot_ccld_amt: '70000',
        rmn_qty: '0',
        cncl_yn: 'Y',
        cncl_cfrm_qty: '2',
        rjct_qty: '2',
        ord_gno_brno: '01234',
      },
      // (2) 주문 5 · 체결 1 · 취소 2 · 거부 2 · cncl_yn='Y' (cancelled 확정용)
      {
        odno: '99802',
        ord_dt: '20261203',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02',
        ord_qty: '5',
        ord_unpr: '70000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        tot_ccld_amt: '70000',
        rmn_qty: '0',
        cncl_yn: 'Y',
        cncl_cfrm_qty: '2',
        rjct_qty: '2',
        ord_gno_brno: '01234',
      },
      // (3) 단일 취소 확정(취소 4 · 거부 0 · cncl_yn='Y') -> ['cancelled']만 허용
      {
        odno: '99803',
        ord_dt: '20261203',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02',
        ord_qty: '5',
        ord_unpr: '70000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        tot_ccld_amt: '70000',
        rmn_qty: '0',
        cncl_yn: 'Y',
        cncl_cfrm_qty: '4',
        rjct_qty: '0',
        ord_gno_brno: '01234',
      },
      // (4) 단일 거부 확정(취소 0 · 거부 4 · cncl_yn='N') -> ['rejected']만 허용
      {
        odno: '99804',
        ord_dt: '20261203',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02',
        ord_qty: '5',
        ord_unpr: '70000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        tot_ccld_amt: '70000',
        rmn_qty: '0',
        cncl_yn: 'N',
        cncl_cfrm_qty: '0',
        rjct_qty: '4',
        ord_gno_brno: '01234',
      },
    ];

    // 순수 단일 함수 직접 검증
    const parsedRows = await h.kis.dailyOrders('20261203');
    const directMixElig = evaluateManualResolutionEligibility(
      h.store.findPaperOrder(reqMixRej)!,
      parsedRows.find((r) => r.brokerId === '99801'),
    );
    assert.deepEqual(directMixElig, {
      eligible: true,
      allowedOutcomes: ['cancelled', 'rejected'],
    });

    // 1) 취소 2 · 거부 2 · cncl_yn='Y' 행: inspect가 manualResolutionRequired=true 및 ['cancelled', 'rejected']를 노출하고 confirm 양쪽 모두 수락!
    const inspMixRej = await srv.postJson('/api/kis/recovery/inspect', { id: reqMixRej });
    assert.equal(inspMixRej.status, 200);
    assert.equal(
      inspMixRej.body.manualResolutionRequired,
      true,
      'cncl_yn=Y이더라도 취소 2·거부 2 혼재 행은 자동 종결 불가하므로 inspect가 수동 복구 가능(true)을 노출해야 한다',
    );
    assert.deepEqual(inspMixRej.body.allowedOutcomes, ['cancelled', 'rejected']);

    const confMixRej = await srv.postJson('/api/kis/recovery/confirm', {
      id: reqMixRej,
      evidenceId: inspMixRej.body.evidenceId,
      brokerId: '99801',
      organization: '01234',
      confirmed: true,
      resolution: 'rejected',
      reason: '혼재 행 rejected 수동 확정',
    });
    assert.equal(confMixRej.status, 200);
    assert.equal(h.store.findPaperOrder(reqMixRej)?.status, 'rejected');
    assert.equal(h.store.findPaperOrder(reqMixRej)?.confirmedCancelQty, 2);
    assert.equal(h.store.findPaperOrder(reqMixRej)?.rejectedQty, 2);

    const inspMixCan = await srv.postJson('/api/kis/recovery/inspect', { id: reqMixCan });
    assert.equal(inspMixCan.status, 200);
    assert.equal(inspMixCan.body.manualResolutionRequired, true);
    assert.deepEqual(inspMixCan.body.allowedOutcomes, ['cancelled', 'rejected']);

    const confMixCan = await srv.postJson('/api/kis/recovery/confirm', {
      id: reqMixCan,
      evidenceId: inspMixCan.body.evidenceId,
      brokerId: '99802',
      organization: '01234',
      confirmed: true,
      resolution: 'cancelled',
      reason: '혼재 행 cancelled 수동 확정',
    });
    assert.equal(confMixCan.status, 200);
    assert.equal(h.store.findPaperOrder(reqMixCan)?.status, 'cancelled');
    assert.equal(h.store.findPaperOrder(reqMixCan)?.confirmedCancelQty, 2);
    assert.equal(h.store.findPaperOrder(reqMixCan)?.rejectedQty, 2);

    // 2) 단일 방향 근거 행: inspect.allowedOutcomes 외 상태는 confirm에서 즉시 거부(400)되고 허용 상태만 수락!
    const inspOnlyCan = await srv.postJson('/api/kis/recovery/inspect', { id: reqOnlyCan });
    assert.equal(inspOnlyCan.status, 200);
    assert.deepEqual(inspOnlyCan.body.allowedOutcomes, ['cancelled']);

    const rejectOnCancelOnly = await srv.postJson('/api/kis/recovery/confirm', {
      id: reqOnlyCan,
      evidenceId: inspOnlyCan.body.evidenceId,
      brokerId: '99803',
      organization: '01234',
      confirmed: true,
      resolution: 'rejected',
      reason: '허용 외 상태 시도',
    });
    assert.equal(rejectOnCancelOnly.status, 400);
    assert.match(String(rejectOnCancelOnly.body.error ?? ''), /취소 확인 근거/);

    const inspOnlyRej = await srv.postJson('/api/kis/recovery/inspect', { id: reqOnlyRej });
    assert.equal(inspOnlyRej.status, 200);
    assert.deepEqual(inspOnlyRej.body.allowedOutcomes, ['rejected']);

    const cancelOnRejectOnly = await srv.postJson('/api/kis/recovery/confirm', {
      id: reqOnlyRej,
      evidenceId: inspOnlyRej.body.evidenceId,
      brokerId: '99804',
      organization: '01234',
      confirmed: true,
      resolution: 'cancelled',
      reason: '허용 외 상태 시도',
    });
    assert.equal(cancelOnRejectOnly.status, 400);
    assert.match(String(cancelOnRejectOnly.body.error ?? ''), /거부 수량 근거/);
  } finally {
    await srv.closeServer();
    h.cleanup();
  }
});

// ============================================================================
// 45. [R13-B1] paper_order_checks.observed_at을 구형 매도 종결 수량 증거에서 완전 배제
// ============================================================================

test('[R13-B1] 추적 행 없는 구형 원장(관리 1주)에서 partial(1/2) 시점에 paper_order_checks.observed_at <= prior.updatedAt이 기록된 뒤 종결 시각·감사 없이 filled=2/2로 저장된 구형 매도 + 외부 재매수 1주 시, observed_at을 종결 증거로 오인하지 않고 managedQty=0·보호매도 한도 0주로 차감한다', async (t) => {
  const t0Ms = Date.parse('2026-12-03T09:05:00+09:00');
  const t1Ms = Date.parse('2026-12-03T09:10:00+09:00');
  const t2Ms = Date.parse('2026-12-03T09:20:00+09:00');
  syncClock(t, t0Ms);

  const h = createPhase0Harness({
    t,
    initialNow: t0Ms,
  });
  const acct = h.kis.accountFingerprint();
  seedMasterAndBars(h.store, [{ code: '005930', name: '삼성전자', sector: '반도체' }]);
  seedPreOpenBaseline(h.store, acct, '2026-12-03', 10_000_000);
  h.mockState.quotes.set('005930', { price: 70_000, upper: 91_000, lower: 49_000, tickSize: 100 });

  const srv = await h.startHttpServer();
  try {
    await srv.postJson('/api/autopilot/policy', {
      expectedRevision: 1,
      policy: { useChandelierTrail: false, stopLossPct: 3.5, maxOrderAmount: 500_000 },
    });

    // 1) T0(09:05 KST <= T1)에 매도 2주 주문이 partial(1/2 체결) 상태로 정상 refresh되어
    //    paper_order_checks.observed_at = T0(<= T1) 및 partial 감사가 실제로 남은 상태를 재현!
    const sellReqId = 'r13-b1-partial-checked-sell';
    h.store.savePaper({
      requestId: sellReqId,
      code: '005930',
      side: 'sell',
      qty: 2,
      price: 70_000,
      createdAt: '2026-12-03T00:03:00.000Z',
      tradeDate: '20261203',
      status: 'accepted',
      brokerId: '99901',
      organization: '01234',
      filled: 0,
      remaining: 2,
      message: '매도 접수',
    });
    h.mockState.positions = [
      { pdno: '005930', prdt_name: '삼성전자', hldg_qty: '1', ord_psbl_qty: '1', pchs_avg_pric: '70000', prpr: '70000' },
    ];
    h.mockState.brokerOrders = [
      {
        odno: '99901',
        ord_dt: '20261203',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '01',
        ord_qty: '2',
        ord_unpr: '70000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        tot_ccld_amt: '70000',
        rmn_qty: '1', // T0 당시에는 1/2 partial!
        cncl_yn: 'N',
        ord_gno_brno: '01234',
      },
    ];
    await srv.postJson('/api/kis/orders', {});
    assert.equal(h.store.findPaperOrder(sellReqId)?.status, 'partial');

    const chkRow = h.store['db']
      .prepare('SELECT observed_at FROM paper_order_checks WHERE request_id = ?')
      .get(sellReqId) as { observed_at?: string } | undefined;
    assert.equal(Boolean(chkRow?.observed_at), true, 'partial 조회 시 paper_order_checks.observed_at이 기록되어 있어야 한다');
    assert.equal(Date.parse(chkRow!.observed_at!) <= t1Ms, true);

    // 2) T1(09:10 KST) 기준 구형 원장 상태 시뮬레이션:
    //    - autopilot_positions에 관리 1주(prior.updatedAt = T1), autopilot_position_tracking 없음!
    //    - 매도 주문 본문만 종결 시각·감사 없이 status='filled', filled=2/2로 저장된 구형 원장 상태(paper_order_meta도 없음)!
    syncClock(t, t1Ms);
    h.setNow(t1Ms);
    h.store['db'].exec('DELETE FROM autopilot_position_tracking');
    h.store['db'].exec('DELETE FROM paper_order_meta');
    h.store['db']
      .prepare('UPDATE paper_orders SET body = ? WHERE request_id = ?')
      .run(
        JSON.stringify({
          requestId: sellReqId,
          code: '005930',
          side: 'sell',
          qty: 2,
          price: 70_000,
          createdAt: '2026-12-03T00:03:00.000Z',
          tradeDate: '20261203',
          status: 'filled',
          brokerId: '99901',
          organization: '01234',
          filled: 2,
          remaining: 0,
          fillAmount: 140_000,
          message: '종결 시각·감사 없이 2/2로 기록된 구형 매도',
        }),
        sellReqId,
      );
    h.store.saveAutopilotPosition(acct, {
      code: '005930',
      name: '삼성전자',
      kind: 'stock',
      qty: 1,
      sellableQty: 1,
      averagePrice: 70_000,
      currentPrice: 70_000,
      highestPrice: 70_000,
      atrValue: 700,
      stopLossPrice: 67_550,
      chandelierStopPrice: null,
      effectiveStopPrice: 67_550,
      takeProfitPrice: 75_600,
      distanceToStopPct: 3.62,
      entryDay: '2026-12-03',
      carriedOver: false,
      managedByAutopilot: true,
      managedQty: 1,
      updatedAt: new Date(t1Ms).toISOString(),
    });
    assert.equal(h.store.autopilotPositionTracking(acct, '005930'), null);

    // 3) T2(09:20 KST): 매도 2주 전량 체결 + 외부 재매수 1주(계좌 잔고 1주) 후 가동(arm)
    syncClock(t, t2Ms);
    h.setNow(t2Ms);
    h.mockState.brokerOrders = [
      {
        odno: '99901',
        ord_dt: '20261203',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '01',
        ord_qty: '2',
        ord_unpr: '70000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '2',
        tot_ccld_amt: '140000',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '01234',
      },
      {
        odno: '99902',
        ord_dt: '20261203',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02', // 외부 수동 재매수 1주
        ord_qty: '1',
        ord_unpr: '70500',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        tot_ccld_amt: '70500',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '01234',
      },
    ];
    h.mockState.positions = [
      { pdno: '005930', prdt_name: '삼성전자', hldg_qty: '1', ord_psbl_qty: '1', pchs_avg_pric: '70500', prpr: '70500' },
    ];

    const armRes = await srv.postJson('/api/autopilot/arm', { adoptExistingHoldings: [] });
    assert.equal(armRes.status, 200);
    const pos = armRes.body.autopilot.positions.find((p: { code: string }) => p.code === '005930');
    assert.equal(
      pos?.managedQty,
      0,
      'paper_order_checks.observed_at <= prior.updatedAt이 남아 있어도 종결 수량(2/2) 입증이 없으면 기준량 0으로 차감해 managedQty===0이어야 한다',
    );
    assert.equal(pos?.managedByAutopilot, false);

    // 4) 손절가 이하 WS 틱 유입 시 보호매도 한도 0주(발주 0건) 검증!
    const ws = h.sockets.at(-1)!;
    ws.emit('open');
    ws.acknowledgeAll(armRes.body.autopilot.signalBook.subscribedCodes, CANARY.htsId);
    await new Promise((r) => setTimeout(r, 30));

    const tickMs = Date.parse('2026-12-03T09:20:06+09:00');
    syncClock(t, tickMs);
    h.setNow(tickMs);
    h.mockState.quotes.set('005930', { price: 65_000, upper: 91_000, lower: 49_000, tickSize: 100 });
    ws.frame(buildWsPriceFrame('005930', 65_000, 60, '092005', '20261203'));
    await new Promise((r) => setTimeout(r, 80));

    const sellSubmissions = h.submittedOrders.filter((o) => o.tr === 'VTTC0011U');
    assert.equal(sellSubmissions.length, 0, '외부 재매수 1주에 대해 보호매도 발주가 0건이어야 한다');
  } finally {
    await srv.closeServer();
    h.cleanup();
  }
});

// ============================================================================
// 46. [R13-M1] recovery/inspect · recovery/confirm 후보 유일성 단일 함수(findUniqueManualResolutionBrokerRow) 통합
// ============================================================================

test('[R13-M1] 로컬 주문에 organization이 없고 브로커 스냅샷에 동일 brokerId(000123)의 조직 12·13 두 행이 공존할 때, recovery/inspect는 후보 0건·불가를 반환하고 recovery/confirm에 organization=12를 지정해도 모호성을 우회하지 못하며 동일하게 거부된다', async (t) => {
  const h = createPhase0Harness({
    t,
    initialNow: Date.parse('2026-12-03T12:00:00+09:00'),
  });
  const srv = await h.startHttpServer();
  try {
    const reqNoOrg = randomUUID();
    const reqWithOrg12 = randomUUID();

    // 1) 로컬 주문에 organization이 없는 불명 주문(brokerId='000123')만 존재하는 상태
    h.store.savePaper({
      requestId: reqNoOrg,
      code: '005930',
      side: 'buy',
      qty: 5,
      price: 70_000,
      createdAt: '2026-12-03T02:50:00.000Z',
      tradeDate: '20261203',
      status: 'unknown',
      brokerId: '000123',
      // organization 미지정!
      filled: 0,
      remaining: 5,
      message: '조직번호 미저장 응답 불명 주문',
    });

    // 브로커 스냅샷에 동일 brokerId('000123')로 조직 '00012'와 '00013' 2행 공존!
    h.mockState.brokerOrders = [
      {
        odno: '000123',
        ord_dt: '20261203',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02',
        ord_qty: '5',
        ord_unpr: '70000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        rmn_qty: '0',
        cncl_yn: 'N',
        rjct_qty: '4',
        ord_gno_brno: '00012',
      },
      {
        odno: '000123',
        ord_dt: '20261203',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02',
        ord_qty: '5',
        ord_unpr: '70000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        rmn_qty: '0',
        cncl_yn: 'N',
        cncl_cfrm_qty: '4',
        ord_gno_brno: '00013',
      },
    ];

    // 순수 공용 함수 직접 검증
    const parsedRows = await h.kis.dailyOrders('20261203');
    const lookupNoOrg = findUniqueManualResolutionBrokerRow(
      h.store.findPaperOrder(reqNoOrg)!,
      parsedRows,
    );
    assert.deepEqual(lookupNoOrg, {
      row: undefined,
      ambiguous: true,
      invalidMatch: false,
    });

    // (a) organization 없는 주문: inspect가 후보 0건 · manualResolutionRequired=false · allowedOutcomes=[] 반환!
    const inspNoOrg = await srv.postJson('/api/kis/recovery/inspect', { id: reqNoOrg });
    assert.equal(inspNoOrg.status, 200);
    assert.deepEqual(inspNoOrg.body.candidates, []);
    assert.equal(inspNoOrg.body.manualResolutionRequired, false);
    assert.deepEqual(inspNoOrg.body.allowedOutcomes, []);

    // (b) confirm 요청에 임의 organization('00012' 또는 '12')을 넘겨도 수동·자동 모두 모호성을 우회하지 못하고 거부(400)!
    const confBypassManual = await srv.postJson('/api/kis/recovery/confirm', {
      id: reqNoOrg,
      evidenceId: inspNoOrg.body.evidenceId,
      brokerId: '000123',
      organization: '00012',
      confirmed: true,
      resolution: 'rejected',
      reason: '조직 12 임의 지정 우회 시도',
    });
    assert.equal(confBypassManual.status, 400);
    assert.match(String(confBypassManual.body.error ?? ''), /유일하지 않거나/);
    assert.equal(h.store.findPaperOrder(reqNoOrg)?.status, 'unknown');

    const confBypassAuto = await srv.postJson('/api/kis/recovery/confirm', {
      id: reqNoOrg,
      evidenceId: inspNoOrg.body.evidenceId,
      brokerId: '000123',
      organization: '12',
      confirmed: true,
    });
    assert.equal(confBypassAuto.status, 400);
    assert.equal(h.store.findPaperOrder(reqNoOrg)?.status, 'unknown');

    // (c) 반면 로컬 주문에 이미 organization='00012'가 저장된 경우에는 유일하게 00012 행을 식별해 정상 종결!
    h.store['db'].prepare('DELETE FROM paper_orders WHERE request_id = ?').run(reqNoOrg);
    h.store.savePaper({
      requestId: reqWithOrg12,
      code: '005930',
      side: 'buy',
      qty: 5,
      price: 70_000,
      createdAt: '2026-12-03T02:51:00.000Z',
      tradeDate: '20261203',
      status: 'unknown',
      brokerId: '000123',
      organization: '00012',
      filled: 0,
      remaining: 5,
      message: '조직번호 00012 저장 불명 주문',
    });
    const inspWithOrg = await srv.postJson('/api/kis/recovery/inspect', { id: reqWithOrg12 });
    assert.equal(inspWithOrg.status, 200);
    assert.equal(inspWithOrg.body.candidates.length, 1);
    assert.deepEqual(inspWithOrg.body.allowedOutcomes, ['rejected']);

    const confWithOrg = await srv.postJson('/api/kis/recovery/confirm', {
      id: reqWithOrg12,
      evidenceId: inspWithOrg.body.evidenceId,
      brokerId: '000123',
      organization: '00012',
      confirmed: true,
      resolution: 'rejected',
      reason: '저장된 조직번호 00012 기준 유일 대조 확인',
    });
    assert.equal(confWithOrg.status, 200);
    assert.equal(h.store.findPaperOrder(reqWithOrg12)?.status, 'rejected');
  } finally {
    await srv.closeServer();
    h.cleanup();
  }
});

// ============================================================================
// 47. [R14-B1] reconciledFilled 수량이 없는 단순 reconciledAt 구형 매도의 기준량 0 Fail-Closed 차감
// ============================================================================

test('[R14-B1] 추적 행 없는 구형 원장(관리 1주)에서 reconciledAt <= prior.updatedAt은 본문에 존재하나 reconciledFilled 수량이 없고 종결 감사가 없는 구형 매도(filled=2/2) + 외부 재매수 1주 시, 수량 없는 reconciledAt을 전량 체결로 오인하지 않고 managedQty=0·보호매도 한도 0주로 차감한다', async (t) => {
  const t0Ms = Date.parse('2026-12-03T09:05:00+09:00');
  const t1Ms = Date.parse('2026-12-03T09:10:00+09:00');
  const t2Ms = Date.parse('2026-12-03T09:20:00+09:00');
  syncClock(t, t1Ms);

  const h = createPhase0Harness({
    t,
    initialNow: t1Ms,
  });
  const acct = h.kis.accountFingerprint();
  seedMasterAndBars(h.store, [{ code: '005930', name: '삼성전자', sector: '반도체' }]);
  seedPreOpenBaseline(h.store, acct, '2026-12-03', 10_000_000);
  h.mockState.quotes.set('005930', { price: 70_000, upper: 91_000, lower: 49_000, tickSize: 100 });

  const srv = await h.startHttpServer();
  try {
    await srv.postJson('/api/autopilot/policy', {
      expectedRevision: 1,
      policy: { useChandelierTrail: false, stopLossPct: 3.5, maxOrderAmount: 500_000 },
    });

    // 구형 원장 시뮬레이션:
    // - autopilot_positions에 관리 1주(prior.updatedAt = T1), 추적 행(autopilot_position_tracking) 없음!
    // - 매도 주문 본문에 reconciledAt = T0(<= T1)는 있으나 reconciledFilled 수량 필드가 없고 종결 감사도 없는 filled=2/2 구형 매도!
    const sellReqId = 'r14-b1-unquantified-reconciled-at-sell';
    h.store['db']
      .prepare('INSERT INTO paper_orders (request_id, body) VALUES (?, ?)')
      .run(
        sellReqId,
        JSON.stringify({
          requestId: sellReqId,
          code: '005930',
          side: 'sell',
          qty: 2,
          price: 70_000,
          createdAt: '2026-12-03T00:02:00.000Z',
          reconciledAt: new Date(t0Ms).toISOString(), // <= prior.updatedAt(T1), 단 reconciledFilled 없음!
          tradeDate: '20261203',
          status: 'filled',
          brokerId: '99951',
          organization: '01234',
          filled: 2,
          remaining: 0,
          fillAmount: 140_000,
          message: '부분체결 시점 reconciledAt만 남고 이후 2/2로 덮인 구형 매도',
        }),
      );
    h.store.saveAutopilotPosition(acct, {
      code: '005930',
      name: '삼성전자',
      kind: 'stock',
      qty: 1,
      sellableQty: 1,
      averagePrice: 70_000,
      currentPrice: 70_000,
      highestPrice: 70_000,
      atrValue: 700,
      stopLossPrice: 67_550,
      chandelierStopPrice: null,
      effectiveStopPrice: 67_550,
      takeProfitPrice: 75_600,
      distanceToStopPct: 3.62,
      entryDay: '2026-12-03',
      carriedOver: false,
      managedByAutopilot: true,
      managedQty: 1,
      updatedAt: new Date(t1Ms).toISOString(),
    });
    assert.equal(h.store.autopilotPositionTracking(acct, '005930'), null);

    // T2(09:20 KST): 매도 2주 체결 + 외부 수동 재매수 1주(계좌 잔고 1주) 후 가동(arm)
    syncClock(t, t2Ms);
    h.setNow(t2Ms);
    h.mockState.brokerOrders = [
      {
        odno: '99951',
        ord_dt: '20261203',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '01',
        ord_qty: '2',
        ord_unpr: '70000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '2',
        tot_ccld_amt: '140000',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '01234',
      },
      {
        odno: '99952',
        ord_dt: '20261203',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02', // 외부 수동 재매수 1주
        ord_qty: '1',
        ord_unpr: '70500',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        tot_ccld_amt: '70500',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '01234',
      },
    ];
    h.mockState.positions = [
      { pdno: '005930', prdt_name: '삼성전자', hldg_qty: '1', ord_psbl_qty: '1', pchs_avg_pric: '70500', prpr: '70500' },
    ];

    const armRes = await srv.postJson('/api/autopilot/arm', { adoptExistingHoldings: [] });
    assert.equal(armRes.status, 200);
    const pos = armRes.body.autopilot.positions.find((p: { code: string }) => p.code === '005930');
    assert.equal(
      pos?.managedQty,
      0,
      'reconciledFilled 수량 없는 단순 reconciledAt 단독으로는 과거 기준량을 인정하면 안 되며 managedQty===0이어야 한다',
    );
    assert.equal(pos?.managedByAutopilot, false);

    // 손절가 이하 WS 틱 유입 시 보호매도 한도 0주(발주 0건) 검증!
    const ws = h.sockets.at(-1)!;
    ws.emit('open');
    ws.acknowledgeAll(armRes.body.autopilot.signalBook.subscribedCodes, CANARY.htsId);
    await new Promise((r) => setTimeout(r, 30));

    const tickMs = Date.parse('2026-12-03T09:20:06+09:00');
    syncClock(t, tickMs);
    h.setNow(tickMs);
    h.mockState.quotes.set('005930', { price: 65_000, upper: 91_000, lower: 49_000, tickSize: 100 });
    ws.frame(buildWsPriceFrame('005930', 65_000, 60, '092005', '20261203'));
    await new Promise((r) => setTimeout(r, 80));

    const sellSubmissions = h.submittedOrders.filter((o) => o.tr === 'VTTC0011U');
    assert.equal(sellSubmissions.length, 0, '외부 재매수 1주에 대해 보호매도 발주가 0건이어야 한다');
  } finally {
    await srv.closeServer();
    h.cleanup();
  }
});
