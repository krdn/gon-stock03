import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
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
  resolveDefaultAccountLeaseDir,
} from '../server/account-lease.ts';
import { PaperAutopilot } from '../server/autopilot/service.ts';
import { makeServer } from '../server/http.ts';
import { KisClient, KisNotSent } from '../server/kis.ts';
import { MarketData } from '../server/market-data.ts';
import { MarketDataSync } from '../server/market-sync.ts';
import { displayOrders, orderHistory } from '../server/order-history.ts';
import { PaperBroker, AUTOPILOT_SUBMIT_CAPABILITY } from '../server/paper.ts';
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
  cursor.setUTCDate(cursor.getUTCDate() - count * 2);

  const dates: string[] = [];
  while (dates.length < count) {
    cursor.setUTCDate(cursor.getUTCDate() + 1);
    const wd = cursor.getUTCDay();
    const compact = cursor.toISOString().slice(0, 10).replaceAll('-', '');
    if (compact >= endDayCompact) break;
    if (wd >= 1 && wd <= 5) dates.push(compact);
  }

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
      return Response.json({ rt_cd: '0', output1: mockState.brokerOrders });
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
          acml_vol: '1500000',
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

      // 정상 종료(close) 시 디스크 lease 파일 즉시 해제
      lease2.close();
      assert.equal(lease2.inspect(fp), null);
      assert.equal(existsSync(join(sharedLeaseDir, `${fp}.lease.json`)), false);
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

      // 죽은 PID(999,999,991)가 남긴 stale lease 파일 직접 기록 → arm 시 자동 회수 검증!
      writeFileSync(
        join(sharedLeaseDir, `${acct}.lease.json`),
        JSON.stringify({
          accountFingerprint: acct,
          pid: 999_999_991,
          instanceId: 'crashed-old-server',
          startedAt: '2026-12-03T00:00:00.000Z',
          heartbeatAt: '2026-12-03T00:01:00.000Z',
        }),
        'utf8',
      );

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
      assert.equal(existsSync(join(sharedLeaseDir, `${acct}.lease.json`)), false);
      h.cleanup();
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
