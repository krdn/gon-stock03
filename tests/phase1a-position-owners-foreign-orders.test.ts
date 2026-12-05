import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createCipheriv, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { KisClient, KisNotSent } from '../server/kis.ts';
import { Store } from '../server/store.ts';
import {
  AUTOPILOT_SUBMIT_CAPABILITY,
  PaperBroker,
  computeAutopilotProtectiveSellQty,
  resolveLocalLinkedBrokerOrderMap,
} from '../server/paper.ts';
import { projectAuditTimeline } from '../server/order-history.ts';
import { parseAuditTimelineStrict } from '../src/pages/orders-helpers.ts';
import type { StrategyContract } from '../server/strategy-contract.ts';
import {
  computeAutopilotSignalKey,
  planAutopilotBuyOrder,
} from '../server/autopilot/execution-planner.ts';
import { PaperAutopilot } from '../server/autopilot/service.ts';
import { Realtime, type SocketFactory } from '../server/realtime.ts';
import { MarketData } from '../server/market-data.ts';
import { MarketDataSync } from '../server/market-sync.ts';
import { stateSnapshotSchema } from '../shared/contracts.ts';
import type { StoredBar } from '../shared/market-data.ts';
import { DEFAULT_PAPER_AUTOPILOT_POLICY } from '../shared/paper-autopilot.ts';
import type { KisOrderbook, KisQuote } from '../shared/model.ts';
import { startTestServer } from './test-server.ts';

const AES_KEY = '0123456789abcdef0123456789abcdef';
const AES_IV = '0123456789abcdef';

const DAY1_ISO = '2026-12-03';
const DAY1_YMD = '20261203';
const DAY2_ISO = '2026-12-04';
const DAY2_YMD = '20261204';
const TEST_NOW_ISO = '2026-12-04T01:05:00.000Z'; // 2026-12-04 10:05:00 KST
const TEST_NOW_MS = Date.parse(TEST_NOW_ISO);

function makeOrderbook(params: {
  code: string;
  ask1: number;
  bid1: number;
  tick: number;
  observedAt?: string;
  askQty?: number;
  bidQty?: number;
}): KisOrderbook {
  const {
    code,
    ask1,
    bid1,
    tick,
    observedAt = TEST_NOW_ISO,
    askQty = 50,
    bidQty = 50,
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
      { level: 2, price: bid1 - tick, qty: bidQty },
      { level: 3, price: bid1 - tick * 2, qty: bidQty },
    ],
    totalAskQty: askQty * 3,
    totalBidQty: bidQty * 3,
    asprTime: '100500',
    observedAt,
  };
}

function makeQuote(params: {
  code: string;
  price: number;
  tick: number;
  receivedAt?: string;
}): KisQuote {
  const { code, price, tick, receivedAt = TEST_NOW_ISO } = params;
  return {
    code,
    price,
    change: 0.5,
    lower: Math.floor(price * 0.7),
    upper: Math.floor(price * 1.3),
    tickSize: tick,
    stopped: false,
    liquidation: false,
    receivedAt,
  };
}

class FakeRealtimeSocket extends EventEmitter {
  sentPayloads: string[] = [];
  pongs: string[] = [];

  send(data: string): void {
    this.sentPayloads.push(data);
  }

  pong(data: string): void {
    this.pongs.push(data);
  }

  terminate(): void {
    this.emit('close');
  }

  close(): void {
    this.emit('close');
  }

  frame(raw: string): void {
    this.emit('message', Buffer.from(raw), false);
  }

  acknowledgeAll(codes: readonly string[], htsId = 'mock-hts'): void {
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
    void createCipheriv;
  }

  pushPriceTick(code: string, price: number, qty: number, hhmmss: string, yyyymmdd: string): void {
    const row = new Array<string>(47).fill('0');
    row[0] = code;
    row[1] = hhmmss;
    row[2] = String(price);
    row[13] = String(qty);
    row[33] = yyyymmdd;
    row[35] = 'N';
    this.frame(`0|H0STCNT0|001|${row.join('^')}`);
  }
}

function seedDailyBarsForAutopilot(store: Store, codes: readonly string[], beforeYmd = DAY2_YMD): void {
  const endDate = new Date(
    `${beforeYmd.slice(0, 4)}-${beforeYmd.slice(4, 6)}-${beforeYmd.slice(6, 8)}T00:00:00Z`,
  );
  const cursor = new Date(endDate);
  cursor.setUTCDate(cursor.getUTCDate() - 160);
  const dates: string[] = [];
  while (dates.length < 75) {
    cursor.setUTCDate(cursor.getUTCDate() + 1);
    const wd = cursor.getUTCDay();
    const compact = cursor.toISOString().slice(0, 10).replaceAll('-', '');
    if (compact >= beforeYmd) break;
    if (wd >= 1 && wd <= 5) dates.push(compact);
  }

  for (const code of codes) {
    const bars: StoredBar[] = dates.map((date, idx) => {
      const isLast = idx === dates.length - 1;
      const base = 60_000 + idx * 120 + (isLast ? 1_800 : 0);
      const close = Math.round(base / 100) * 100;
      return {
        code,
        date,
        open: close - 200,
        high: close + 200,
        low: close - 400,
        close,
        volume: isLast ? 2_500_000 : 800_000,
        adjustment: 'raw',
        source: 'kis-rest',
        collectedAt: '2026-12-01T10:00:00.000Z',
      };
    });
    store.saveMorningScanSymbol(code, bars.at(-1)!.date, 'cal-hash-v1', 'passed', bars);
  }
}

function createPhase1bHarness(options?: { dbPath?: string; initialNowMs?: number }) {
  let currentNowMs = options?.initialNowMs ?? TEST_NOW_MS;
  const sockets: FakeRealtimeSocket[] = [];

  const state = {
    cash: '50000000',
    totalEquity: '50000000',
    nonCreditCash: '50000000',
    nonCreditQty: '500',
    failDailyOrdersAlways: false,
    failRangeQueriesOnly: false,
    failPriorDayQueriesOnly: false,
    dailyOrdersCalls: 0,
    queriedDailyRanges: [] as Array<{ start: string; end: string }>,
    priceByCode: {
      '005930': { price: '70000', lower: '49000', upper: '91000', tick: '100' },
      '000660': { price: '100000', lower: '70000', upper: '130000', tick: '100' },
      '069500': { price: '40000', lower: '28000', upper: '52000', tick: '5' },
    } as Record<string, { price: string; lower: string; upper: string; tick: string }>,
    orderbookByCode: {
      '005930': makeOrderbook({ code: '005930', ask1: 70_000, bid1: 69_900, tick: 100 }),
      '000660': makeOrderbook({ code: '000660', ask1: 100_000, bid1: 99_900, tick: 100 }),
      '069500': makeOrderbook({ code: '069500', ask1: 40_000, bid1: 39_995, tick: 5 }),
    } as Record<string, KisOrderbook>,
    positions: [] as Record<string, string>[],
    rows: [] as Record<string, string | undefined>[],
    submittedOrders: [] as Array<{ trId: string; body: Record<string, unknown>; odno: string }>,
    nextOdno: 3001,
    submitMode: 'ok' as 'ok' | 'timeout',
  };

  const transport: typeof fetch = async (url, init) => {
    const parsedUrl = new URL(String(url));
    const path = parsedUrl.pathname;
    const nowIso = new Date(currentNowMs).toISOString();
    const nowHttpDate = new Date(currentNowMs).toUTCString();

    if (path.endsWith('/tokenP')) {
      return Response.json({ access_token: 'mock-access-token', expires_in: 86400 });
    }
    if (path.endsWith('/Approval')) {
      return Response.json({ approval_key: 'mock-approval-key-123456' });
    }
    if (path.endsWith('/inquire-balance')) {
      return new Response(
        JSON.stringify({
          rt_cd: '0',
          output1: state.positions,
          output2: [{ dnca_tot_amt: state.cash, tot_evlu_amt: state.totalEquity }],
        }),
        { status: 200, headers: { 'content-type': 'application/json', date: nowHttpDate } },
      );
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
            temp_stop_yn: 'N',
            sltr_yn: 'N',
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json', date: nowHttpDate } },
      );
    }
    if (path.endsWith('/inquire-asking-price-exp-ccn')) {
      const code = parsedUrl.searchParams.get('FID_INPUT_ISCD') ?? '005930';
      const baseBook = state.orderbookByCode[code] ?? state.orderbookByCode['005930']!;
      const output1: Record<string, string> = {
        aspr_acpt_hour: baseBook.asprTime ?? '100500',
        total_askp_rsqn: String(baseBook.totalAskQty),
        total_bidp_rsqn: String(baseBook.totalBidQty),
      };
      for (let i = 1; i <= 10; i++) {
        const ask = baseBook.asks.find((a) => a.level === i);
        const bid = baseBook.bids.find((b) => b.level === i);
        output1[`askp${i}`] = ask ? String(ask.price) : '0';
        output1[`askp_rsqn${i}`] = ask ? String(ask.qty) : '0';
        output1[`bidp${i}`] = bid ? String(bid.price) : '0';
        output1[`bidp_rsqn${i}`] = bid ? String(bid.qty) : '0';
      }
      return new Response(
        JSON.stringify({ rt_cd: '0', output1, output2: { antc_cnpr: '0', observedAt: nowIso } }),
        { status: 200, headers: { 'content-type': 'application/json', date: nowHttpDate } },
      );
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
      state.dailyOrdersCalls += 1;
      const startDt = parsedUrl.searchParams.get('INQR_STRT_DT') ?? '';
      const endDt = parsedUrl.searchParams.get('INQR_END_DT') ?? startDt;
      state.queriedDailyRanges.push({ start: startDt, end: endDt });
      if (state.failDailyOrdersAlways) {
        return new Response('upstream gateway timeout', { status: 502 });
      }
      if (state.failRangeQueriesOnly && startDt !== endDt) {
        return new Response('range query upstream timeout', { status: 502 });
      }
      if (
        state.failPriorDayQueriesOnly &&
        startDt === endDt &&
        startDt < new Date(currentNowMs + 9 * 3_600_000).toISOString().slice(0, 10).replaceAll('-', '')
      ) {
        return new Response('prior day query upstream timeout', { status: 502 });
      }
      const filtered = state.rows.filter((r) => {
        const d = r.ord_dt ?? '';
        return d >= startDt && d <= endDt;
      });
      return new Response(
        JSON.stringify({
          rt_cd: '0',
          output1: filtered,
          ctx_area_fk100: '',
          ctx_area_nk100: '',
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json', tr_cont: '', date: nowHttpDate },
        },
      );
    }
    if (path.endsWith('/order-cash')) {
      const headers = new Headers(init?.headers);
      const trId = headers.get('tr_id') ?? '';
      const rawBody = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (state.submitMode === 'timeout') {
        throw new TypeError('network timeout after dispatch');
      }
      const odno = String(state.nextOdno++).padStart(7, '0');
      state.submittedOrders.push({ trId, body: rawBody, odno });
      const dayCompact = new Date(currentNowMs + 9 * 3_600_000)
        .toISOString()
        .slice(0, 10)
        .replaceAll('-', '');
      state.rows.push({
        odno,
        ord_gno_brno: '01234',
        ord_dt: dayCompact,
        ord_tmd: '100500',
        pdno: String(rawBody.PDNO ?? '005930'),
        prdt_name: String(rawBody.PDNO ?? '005930'),
        sll_buy_dvsn_cd: trId === 'VTTC0011U' ? '01' : '02',
        ord_qty: String(rawBody.ORD_QTY ?? '1'),
        ord_unpr: String(rawBody.ORD_UNPR ?? '0'),
        ord_dvsn_cd: String(rawBody.ORD_DVSN ?? '00'),
        tot_ccld_qty: '0',
        tot_ccld_amt: '0',
        rmn_qty: String(rawBody.ORD_QTY ?? '1'),
        cncl_yn: 'N',
      });
      return Response.json({
        rt_cd: '0',
        output: { ODNO: odno, KRX_FWDG_ORD_ORGNO: '01234' },
      });
    }
    if (path.endsWith('/inquire-component-stock-price')) {
      return Response.json({
        rt_cd: '0',
        output1: { stck_prpr: '40000' },
        output2: [{ stck_shrn_iscd: '005930', etf_cnfg_issu_avls_ration: '25.0' }],
      });
    }
    throw new Error(`예상치 못한 KIS 요청 경로: ${path}`);
  };

  const store = new Store(options?.dbPath ?? ':memory:');
  store.update((s) => {
    s.risk.maxOrder = 2_000_000;
    s.risk.maxPosition = 5_000_000;
  });
  store.saveMasters([
    {
      exchange: 'KOSPI',
      source: 'synthetic',
      sha256: 'b'.repeat(64),
      collectedAt: '2026-12-03T00:00:00.000Z',
      rows: [
        {
          code: '005930',
          isin: 'KR7005930003',
          name: '삼성전자',
          exchange: 'KOSPI',
          kind: 'stock',
          group: 'ST',
          sector: '반도체',
        },
        {
          code: '000660',
          isin: 'KR7000660001',
          name: 'SK하이닉스',
          exchange: 'KOSPI',
          kind: 'stock',
          group: 'ST',
          sector: '반도체',
        },
        {
          code: '069500',
          isin: 'KR7069500007',
          name: 'KODEX 200',
          exchange: 'KOSPI',
          kind: 'etf',
          group: 'EF',
          sector: '지수',
        },
      ],
    },
  ]);

  const kis = new KisClient(
    { key: 'test-app-key', secret: 'test-app-secret', account: '12345678', product: '01' },
    transport,
    0,
    undefined,
    () => currentNowMs,
  );
  const broker = new PaperBroker(store, kis);
  const connectWs = (() => {
    const sock = new FakeRealtimeSocket();
    sockets.push(sock);
    return sock;
  }) as unknown as SocketFactory;

  return {
    store,
    kis,
    broker,
    state,
    sockets,
    connectWs,
    now: () => currentNowMs,
    setNow: (ms: number) => {
      currentNowMs = ms;
    },
  };
}

function seedVerifiedAutopilotOpening(store: Store, accountFp: string, dayIso: string, equity = 50_000_000): void {
  store.seedOrRaiseAutopilotBaseline({
    account: accountFp,
    day: dayIso,
    currentEquity: equity,
    candidateBaselineEquity: equity,
    dailyLossLimit: 1_000_000,
    nowIso: `${dayIso}T00:10:00.000Z`,
  });
  store.saveAutopilotBaselineState(accountFp, dayIso, {
    unverified: false,
    preOpenVerified: true,
    reason: null,
    updatedAt: `${dayIso}T00:10:00.000Z`,
  });
}

test('1. [#5·#7] 레거시 autopilot_positions + autopilot_position_tracking -> position_owners 마이그레이션 수량 100% 동치 및 단일 BEGIN IMMEDIATE 트랜잭션 원자 롤백', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(TEST_NOW_ISO) });
  const tmpDir = mkdtempSync(join(tmpdir(), 'phase1b-mig-tx-'));
  const dbPath = join(tmpDir, 'legacy.sqlite');

  try {
    // 1) Store 초기화 후 position_owners를 비우고 구형 데이터(전량 관리·혼합 보유·비관리 수동·tracking 기반) 주입
    const initStore = new Store(dbPath);
    const accountFp = 'f'.repeat(64);
    initStore.close();

    const rawDb = new DatabaseSync(dbPath);
    rawDb.exec('DELETE FROM position_owners');
    const insertPos = rawDb.prepare(
      'INSERT INTO autopilot_positions (account, code, body, updated_at) VALUES (?, ?, ?, ?)',
    );
    const insertTrack = rawDb.prepare(
      'INSERT INTO autopilot_position_tracking (account, code, managed_qty, sell_fills_json, ap_buy_fills_json, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    );
    const updatedIso = '2026-12-03T06:00:00.000Z';

    // 종목 A(005930): 총 10주 중 autopilot 6주 + 잔여 비관리 4주(manual 4주로 시드되어야 함)
    insertPos.run(
      accountFp,
      '005930',
      JSON.stringify({
        code: '005930',
        name: '삼성전자',
        kind: 'stock',
        qty: 10,
        sellableQty: 10,
        averagePrice: 70_000,
        currentPrice: 70_000,
        highestPrice: 70_000,
        atrValue: 1_200,
        stopLossPrice: 67_550,
        chandelierStopPrice: null,
        effectiveStopPrice: 67_550,
        takeProfitPrice: 75_600,
        distanceToStopPct: 3.6,
        entryDay: '2026-12-03',
        carriedOver: false,
        managedByAutopilot: true,
        managedQty: 6,
        updatedAt: updatedIso,
      }),
      updatedIso,
    );
    insertTrack.run(accountFp, '005930', 6, '{}', '{"req-1":6}', updatedIso);

    // 종목 B(000660): managedQty 필드가 없는 구형 레코드(총 8주, tracking.managed_qty = 5주 -> autopilot 5주 + manual 3주)
    insertPos.run(
      accountFp,
      '000660',
      JSON.stringify({
        code: '000660',
        name: 'SK하이닉스',
        kind: 'stock',
        qty: 8,
        sellableQty: 8,
        averagePrice: 100_000,
        currentPrice: 100_000,
        highestPrice: 100_000,
        atrValue: null,
        stopLossPrice: 96_500,
        chandelierStopPrice: null,
        effectiveStopPrice: 96_500,
        takeProfitPrice: 108_000,
        distanceToStopPct: 3.6,
        entryDay: '2026-12-03',
        carriedOver: false,
        managedByAutopilot: true,
        updatedAt: updatedIso,
      }),
      updatedIso,
    );
    insertTrack.run(accountFp, '000660', 5, '{}', '{"req-2":5}', updatedIso);

    // 종목 C(069500): 비관리 수동 보유 7주(managedByAutopilot=false -> autopilot 0주 + manual 7주)
    insertPos.run(
      accountFp,
      '069500',
      JSON.stringify({
        code: '069500',
        name: 'KODEX 200',
        kind: 'etf',
        qty: 7,
        sellableQty: 7,
        averagePrice: 40_000,
        currentPrice: 40_000,
        highestPrice: 40_000,
        atrValue: null,
        stopLossPrice: 38_600,
        chandelierStopPrice: null,
        effectiveStopPrice: 38_600,
        takeProfitPrice: 43_200,
        distanceToStopPct: 3.6,
        entryDay: '2026-12-03',
        carriedOver: false,
        managedByAutopilot: false,
        managedQty: 0,
        updatedAt: updatedIso,
      }),
      updatedIso,
    );
    rawDb.close();

    // 2) Store 재기동 시 자동 무손실 마이그레이션 및 100% 수량 동치 검증
    const migratedStore = new Store(dbPath);
    const owners005930 = migratedStore.symbolPositionOwners(accountFp, '005930');
    assert.equal(owners005930.autopilot, 6);
    assert.equal(owners005930.manual, 4);
    assert.equal(owners005930.probation, 0);
    assert.equal(owners005930.total, 10);

    const owners000660 = migratedStore.symbolPositionOwners(accountFp, '000660');
    assert.equal(owners000660.autopilot, 5);
    assert.equal(owners000660.manual, 3);
    assert.equal(owners000660.probation, 0);
    assert.equal(owners000660.total, 8);
    assert.equal(
      migratedStore.autopilotPositions(accountFp).find((p) => p.code === '000660')?.managedQty,
      5,
      '구형 포지션의 managedQty도 tracking과 100% 동치로 보강되어야 한다',
    );

    const owners069500 = migratedStore.symbolPositionOwners(accountFp, '069500');
    assert.equal(owners069500.autopilot, 0);
    assert.equal(owners069500.manual, 7);
    assert.equal(owners069500.total, 7);

    // 멱등 재호출 시 추가 변이 0건 확인 + SQLite CHECK 제약(owner 열거형 · qty >= 0) 직접 검증
    assert.equal(migratedStore.migrateLegacyPositionOwners(accountFp), 0);
    const verifyDb = new DatabaseSync(dbPath);
    assert.throws(
      () =>
        verifyDb
          .prepare(
            "INSERT INTO position_owners (account_fingerprint, code, owner, qty, updated_at) VALUES ('acc', '005930', 'hacker', 1, '2026-12-04T00:00:00Z')",
          )
          .run(),
      /CHECK constraint failed/,
    );
    assert.throws(
      () =>
        verifyDb
          .prepare(
            "INSERT INTO position_owners (account_fingerprint, code, owner, qty, updated_at) VALUES ('acc', '005930', 'manual', -1, '2026-12-04T00:00:00Z')",
          )
          .run(),
      /CHECK constraint failed/,
    );
    verifyDb.close();
    migratedStore.close();

    // 3) 단일 BEGIN IMMEDIATE 트랜잭션: paper_orders + broker_executions + position_owners 갱신 도중 실패 시 100% 원자 롤백 검증
    const h = createPhase1bHarness({ dbPath: join(tmpDir, 'atomic.sqlite') });
    const fp = h.kis.accountFingerprint();
    h.broker.setAutopilotBalanceObserver((conn, orders, meta, contradicted) => {
      if (conn.balance) {
        h.store.reconcileDisarmedAutopilotPositions(
          fp,
          conn.balance.positions,
          TEST_NOW_ISO,
          orders,
          meta,
          contradicted,
        );
      }
    });

    const submitted = await h.broker.submit({
      requestId: randomUUID(),
      code: '005930',
      side: 'buy',
      qty: 3,
      price: 70_000,
    });
    assert.equal(submitted.status, 'accepted');

    h.state.rows[0]!.tot_ccld_qty = '3';
    h.state.rows[0]!.tot_ccld_amt = '210000';
    h.state.rows[0]!.rmn_qty = '0';
    h.state.positions = [
      {
        pdno: '005930',
        prdt_name: '삼성전자',
        hldg_qty: '3',
        ord_psbl_qty: '3',
        pchs_avg_pric: '70000',
        prpr: '70000',
      },
    ];

    h.broker.setDebugReconcileStepHookForTest((stage) => {
      if (stage === 'after_position_owners') {
        throw new Error('INJECTED_TX_ABORT_AFTER_OWNERS');
      }
    });

    await assert.rejects(() => h.broker.refresh(true), /INJECTED_TX_ABORT_AFTER_OWNERS/);
    assert.equal(h.store.findPaperOrder(submitted.requestId)?.status, 'accepted');
    assert.equal(h.store.brokerExecutions(fp).length, 0);
    assert.equal(h.store.positionOwners(fp).length, 0);

    h.broker.setDebugReconcileStepHookForTest(undefined);
    await h.broker.refresh(true);
    assert.equal(h.store.findPaperOrder(submitted.requestId)?.status, 'filled');
    assert.equal(h.store.brokerExecutions(fp).length, 1);
    assert.equal(h.store.symbolPositionOwners(fp, '005930').manual, 3);
    h.store.close();
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('2. [#5·#7] position_owners 불변식 위반(autopilot != managedQty, SUM(owner) > brokerHeldQty, brokerHeldQty < autopilot.managedQty) 시 reconcile_contradiction 경보 + 신규 매수 Fail-Closed', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(TEST_NOW_ISO) });

  // 케이스 A: position_owners[autopilot].qty !== autopilot_positions.managedQty 불일치 감지
  {
    const h = createPhase1bHarness();
    const fp = h.kis.accountFingerprint();
    h.store.saveAutopilotPosition(fp, {
      code: '005930',
      name: '삼성전자',
      kind: 'stock',
      qty: 5,
      sellableQty: 5,
      averagePrice: 70_000,
      currentPrice: 70_000,
      highestPrice: 70_000,
      atrValue: 1_000,
      stopLossPrice: 67_550,
      chandelierStopPrice: null,
      effectiveStopPrice: 67_550,
      takeProfitPrice: 75_600,
      distanceToStopPct: 3.6,
      entryDay: DAY2_ISO,
      carriedOver: false,
      managedByAutopilot: true,
      managedQty: 5,
      updatedAt: TEST_NOW_ISO,
    });
    // 강제로 position_owners[autopilot] 수량을 3으로 변조해 불변식 깨뜨림
    h.store.setPositionOwnerQty(fp, '005930', 'autopilot', 3, TEST_NOW_ISO);
    h.state.positions = [
      {
        pdno: '005930',
        prdt_name: '삼성전자',
        hldg_qty: '5',
        ord_psbl_qty: '5',
        pchs_avg_pric: '70000',
        prpr: '70000',
      },
    ];

    await h.broker.refresh(true);
    assert.equal(h.store.isExecutionContradictionBuyHalted(fp), true);
    assert.equal(
      h.store.paperAudit(`owner:${fp}:005930`).some((a) => a.action === 'reconcile_contradiction'),
      true,
    );
    assert.equal(
      h.store.events().some((e) => e.level === 'error' && e.title.includes('포지션 소유자 원장 불변식 모순')),
      true,
    );
    await assert.rejects(
      () =>
        h.broker.submit({
          requestId: randomUUID(),
          code: '069500',
          side: 'buy',
          qty: 1,
          price: 40_000,
        }),
      (err: unknown) =>
        err instanceof KisNotSent && /reconcile_contradiction/.test(err.message),
    );
    assert.equal(h.state.submittedOrders.length, 0);
    h.store.close();
  }

  // 케이스 B: SUM(owner.qty) > brokerHeldQty (autopilot 4 + manual 4 = 8주 > 브로커 실보유 6주, 매도 체결 0건)
  {
    const h = createPhase1bHarness();
    const fp = h.kis.accountFingerprint();
    h.store.saveAutopilotPosition(fp, {
      code: '005930',
      name: '삼성전자',
      kind: 'stock',
      qty: 8,
      sellableQty: 8,
      averagePrice: 70_000,
      currentPrice: 70_000,
      highestPrice: 70_000,
      atrValue: 1_000,
      stopLossPrice: 67_550,
      chandelierStopPrice: null,
      effectiveStopPrice: 67_550,
      takeProfitPrice: 75_600,
      distanceToStopPct: 3.6,
      entryDay: DAY2_ISO,
      carriedOver: false,
      managedByAutopilot: true,
      managedQty: 4,
      updatedAt: TEST_NOW_ISO,
    });
    assert.equal(h.store.symbolPositionOwners(fp, '005930').total, 8);
    // manual 수량을 5주로 올려 SUM=9 > pos.qty(8) 및 브로커 보유(6) 초과 유발
    h.store.setPositionOwnerQty(fp, '005930', 'manual', 5, TEST_NOW_ISO);
    h.state.positions = [
      {
        pdno: '005930',
        prdt_name: '삼성전자',
        hldg_qty: '6',
        ord_psbl_qty: '6',
        pchs_avg_pric: '70000',
        prpr: '70000',
      },
    ];

    await h.broker.refresh(true);
    assert.equal(h.store.isExecutionContradictionBuyHalted(fp), true);
    h.store.close();
  }

  // 케이스 C: brokerHeldQty < autopilot.managedQty (매도 주문 없이 브로커 실보유가 6주 -> 3주로 급감)
  {
    const h = createPhase1bHarness();
    const fp = h.kis.accountFingerprint();
    h.store.replaceAutopilotPositions(
      fp,
      [
        {
          code: '000660',
          name: 'SK하이닉스',
          kind: 'stock',
          qty: 6,
          sellableQty: 6,
          averagePrice: 100_000,
          currentPrice: 100_000,
          highestPrice: 100_000,
          atrValue: 2_000,
          stopLossPrice: 96_500,
          chandelierStopPrice: null,
          effectiveStopPrice: 96_500,
          takeProfitPrice: 108_000,
          distanceToStopPct: 3.6,
          entryDay: DAY2_ISO,
          carriedOver: false,
          managedByAutopilot: true,
          managedQty: 6,
          updatedAt: TEST_NOW_ISO,
        },
      ],
      {
        trackingByCode: new Map([
          ['000660', { managedQty: 6, sellFills: {}, apBuyFills: { 'req-ap': 6 } }],
        ]),
      },
    );
    h.state.positions = [
      {
        pdno: '000660',
        prdt_name: 'SK하이닉스',
        hldg_qty: '3',
        ord_psbl_qty: '3',
        pchs_avg_pric: '100000',
        prpr: '100000',
      },
    ];

    await h.broker.refresh(true);
    assert.equal(h.store.isExecutionContradictionBuyHalted(fp), true);
    assert.match(
      h.store.executionContradictionBuyHalt(fp)?.reason ?? '',
      /브로커 실보유\(3주\) < autopilot 관리 수량\(6주\)/,
    );
    h.store.close();
  }
});

test('3. [#7] probation·manual 수량 자동 손절 완전 제외 + 미해소 probation > 0 존재 시 Autopilot 신규 매수 Fail-Closed 차단', async () => {
  const h = createPhase1bHarness({ initialNowMs: TEST_NOW_MS });
  const fp = h.kis.accountFingerprint();
  seedDailyBarsForAutopilot(h.store, ['005930', '000660', '069500']);
  seedVerifiedAutopilotOpening(h.store, fp, DAY2_ISO, 50_000_000);

  // 005930 총 10주 보유 중: probation = 3주, autopilot = 3주, manual = 4주
  // 069500 총 5주 보유 중: 전량 probation = 5주 (명시 인수 시도해도 autopilot 편입 금지!)
  h.state.positions = [
    {
      pdno: '005930',
      prdt_name: '삼성전자',
      hldg_qty: '10',
      ord_psbl_qty: '10',
      pchs_avg_pric: '70000',
      prpr: '70000',
    },
    {
      pdno: '069500',
      prdt_name: 'KODEX 200',
      hldg_qty: '5',
      ord_psbl_qty: '5',
      pchs_avg_pric: '40000',
      prpr: '40000',
    },
  ];

  // 사전 소유자 설정: 005930은 기존 autopilot 3주 + manual 4주 + probation 3주 = 10주, 069500은 probation 5주
  h.store.replaceAutopilotPositions(
    fp,
    [
      {
        code: '005930',
        name: '삼성전자',
        kind: 'stock',
        qty: 10,
        sellableQty: 10,
        averagePrice: 70_000,
        currentPrice: 70_000,
        highestPrice: 70_000,
        atrValue: 1_000,
        stopLossPrice: 67_550,
        chandelierStopPrice: null,
        effectiveStopPrice: 67_550,
        takeProfitPrice: 75_600,
        distanceToStopPct: 3.6,
        entryDay: DAY2_ISO,
        carriedOver: false,
        managedByAutopilot: true,
        managedQty: 3,
        updatedAt: TEST_NOW_ISO,
      },
    ],
    {
      trackingByCode: new Map([
        ['005930', { managedQty: 3, sellFills: {}, apBuyFills: { 'seed-buy': 3 } }],
      ]),
    },
  );
  h.store.setPositionOwnerQty(fp, '005930', 'probation', 3, TEST_NOW_ISO);
  h.store.setPositionOwnerQty(fp, '005930', 'manual', 4, TEST_NOW_ISO);
  h.store.setPositionOwnerQty(fp, '069500', 'probation', 5, TEST_NOW_ISO);

  const realtime = new Realtime(
    h.store,
    h.broker,
    {
      approvalKey: '',
      htsId: 'mock-hts',
      session: { date: DAY2_ISO, open: '09:00', close: '15:30', verified: true as const },
    },
    h.connectWs,
    h.now,
  );
  const market = new MarketData(h.store, h.kis, fetch, () => false);
  const sync = new MarketDataSync(h.store, h.kis, market, () => false);
  const autopilot = new PaperAutopilot({
    store: h.store,
    kis: h.kis,
    paper: h.broker,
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

    // adoptExistingHoldings로 069500을 넘겨도 전량 probation(5주)이므로 managedQty=0으로 격리되어야 한다
    const snap = await autopilot.arm({ adoptExistingHoldings: ['069500'] });
    assert.equal(snap.effectiveLimits.ledgerBuyAllowed, false, 'probation > 0 존재 시 ledgerBuyAllowed=false');
    const pos069500 = snap.positions.find((p) => p.code === '069500');
    assert.equal(pos069500?.managedByAutopilot, false);
    assert.equal(pos069500?.managedQty, 0);
    const pos005930 = snap.positions.find((p) => p.code === '005930');
    assert.equal(pos005930?.managedByAutopilot, true);
    assert.equal(pos005930?.managedQty, 3);

    const ws = h.sockets.at(-1)!;
    ws.emit('open');
    ws.acknowledgeAll(snap.signalBook!.subscribedCodes);
    await new Promise((r) => setTimeout(r, 25));

    // 1) 미해소 probation > 0 상태에서 Autopilot 신규 매수 제출 시 Fail-Closed 차단 검증
    const latestCfg = h.store.autopilotConfig();
    await assert.rejects(
      () =>
        h.broker.submit(
          {
            requestId: randomUUID(),
            code: '000660',
            side: 'buy',
            qty: 1,
            price: 100_000,
          },
          () => {},
          undefined,
          undefined,
          {
            capability: AUTOPILOT_SUBMIT_CAPABILITY,
            account: fp,
            day: DAY2_ISO,
            signalKey: computeAutopilotSignalKey({
              account: fp,
              day: DAY2_ISO,
              code: '000660',
              intent: 'entry',
              signalBucket: 'probation-block-test',
            }),
            intent: 'entry',
            assetKind: 'stock',
            policy: latestCfg.policy,
            expectedPolicyRevision: latestCfg.revision,
            bestAsk1: 100_000,
          },
        ),
      (err: unknown) => err instanceof KisNotSent && /probation/.test(err.message),
    );
    assert.equal(h.state.submittedOrders.length, 0);

    // 2) 069500(전량 probation 5주) 손절선 이하 급락 -> 자동 매도 0건!
    h.state.priceByCode['069500'] = { price: '35000', lower: '28000', upper: '52000', tick: '5' };
    h.setNow(TEST_NOW_MS + 1_000);
    ws.pushPriceTick('069500', 35_000, 20, '100501', DAY2_YMD);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(h.state.submittedOrders.length, 0, 'probation 수량은 손절에서 100% 제외되어야 한다');

    // 3) 005930(autopilot 3 + manual 4 + probation 3 = 10주) 손절선 이하 급락 -> 정확히 autopilot 몫 3주만 보호매도!
    h.state.priceByCode['005930'] = { price: '66000', lower: '49000', upper: '91000', tick: '100' };
    h.setNow(TEST_NOW_MS + 2_000);
    ws.pushPriceTick('005930', 66_000, 20, '100502', DAY2_YMD);
    await new Promise((r) => setTimeout(r, 60));

    assert.equal(h.state.submittedOrders.length, 1);
    assert.equal(h.state.submittedOrders[0]!.trId, 'VTTC0011U');
    assert.equal(h.state.submittedOrders[0]!.body.PDNO, '005930');
    assert.equal(
      h.state.submittedOrders[0]!.body.ORD_QTY,
      '3',
      'manual(4주)과 probation(3주)을 제외한 autopilot 소유 3주만 매도되어야 한다',
    );
  } finally {
    autopilot.close();
    realtime.stop(true);
    h.store.close();
  }
});

test('4. [#8] 보호매도 수량 상한 min(owner[autopilot], max(0, brokerHeldQty - openExternalSellQty), brokerSellableQty) 이중 검증(미체결 외부 매도 + 외부 매도 보유 감소)', async () => {
  // 순수 공식 검증
  assert.equal(
    computeAutopilotProtectiveSellQty({
      autopilotOwnerQty: 8,
      brokerHeldQty: 10,
      openExternalSellQty: 4,
      brokerSellableQty: 10,
    }),
    6,
  );
  assert.equal(
    computeAutopilotProtectiveSellQty({
      autopilotOwnerQty: 8,
      brokerHeldQty: 5,
      openExternalSellQty: 0,
      brokerSellableQty: 5,
    }),
    5,
  );

  // 시나리오 A: autopilot=8주, 브로커 보유=10주, 당일 미체결 외부 매도 4주 대기 중 -> 보호매도 정확히 6주로 발주 & 7주 강제 제출 시 차단
  const h = createPhase1bHarness({ initialNowMs: TEST_NOW_MS });
  const fp = h.kis.accountFingerprint();
  seedDailyBarsForAutopilot(h.store, ['005930']);
  seedVerifiedAutopilotOpening(h.store, fp, DAY2_ISO, 50_000_000);

  h.state.positions = [
    {
      pdno: '005930',
      prdt_name: '삼성전자',
      hldg_qty: '10',
      ord_psbl_qty: '10',
      pchs_avg_pric: '70000',
      prpr: '66000',
    },
  ];
  h.state.priceByCode['005930'] = { price: '66000', lower: '49000', upper: '91000', tick: '100' };
  // 당일 브로커에 미체결 외부 매도 4주가 걸려 있음
  h.state.rows = [
    {
      odno: '0009001',
      ord_gno_brno: '01234',
      ord_dt: DAY2_YMD,
      ord_tmd: '093000',
      pdno: '005930',
      prdt_name: '삼성전자',
      sll_buy_dvsn_cd: '01',
      ord_qty: '4',
      ord_unpr: '72000',
      ord_dvsn_cd: '00',
      tot_ccld_qty: '0',
      tot_ccld_amt: '0',
      rmn_qty: '4',
      cncl_yn: 'N',
    },
  ];

  h.store.replaceAutopilotPositions(
    fp,
    [
      {
        code: '005930',
        name: '삼성전자',
        kind: 'stock',
        qty: 10,
        sellableQty: 10,
        averagePrice: 70_000,
        currentPrice: 70_000,
        highestPrice: 70_000,
        atrValue: 1_000,
        stopLossPrice: 67_550,
        chandelierStopPrice: null,
        effectiveStopPrice: 67_550,
        takeProfitPrice: 75_600,
        distanceToStopPct: 3.6,
        entryDay: DAY2_ISO,
        carriedOver: false,
        managedByAutopilot: true,
        managedQty: 8,
        updatedAt: TEST_NOW_ISO,
      },
    ],
    {
      trackingByCode: new Map([
        ['005930', { managedQty: 8, sellFills: {}, apBuyFills: { 'seed-8': 8 } }],
      ]),
    },
  );

  const realtime = new Realtime(
    h.store,
    h.broker,
    {
      approvalKey: '',
      htsId: '',
      session: { date: DAY2_ISO, open: '09:00', close: '15:30', verified: true as const },
    }, // DEFENSE_ONLY 모드로도 검증
    h.connectWs,
    h.now,
  );
  const market = new MarketData(h.store, h.kis, fetch, () => false);
  const sync = new MarketDataSync(h.store, h.kis, market, () => false);
  const autopilot = new PaperAutopilot({
    store: h.store,
    kis: h.kis,
    paper: h.broker,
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
    await autopilot.arm({});

    // 1) 제출 경계(PaperBroker.submit)에서 상한(6주)을 초과하는 7주 보호매도 요청 시 KisNotSent 차단 확인
    const cfg = h.store.autopilotConfig();
    await assert.rejects(
      () =>
        h.broker.submit(
          {
            requestId: randomUUID(),
            code: '005930',
            side: 'sell',
            qty: 7,
            price: 0,
            orderType: 'market',
          },
          () => {},
          undefined,
          undefined,
          {
            capability: AUTOPILOT_SUBMIT_CAPABILITY,
            account: fp,
            day: DAY2_ISO,
            signalKey: 'over-cap-7',
            intent: 'protective_exit',
            assetKind: 'stock',
            policy: cfg.policy,
            expectedPolicyRevision: cfg.revision,
          },
        ),
      (err: unknown) => err instanceof KisNotSent,
    );
    assert.equal(h.state.submittedOrders.length, 0);

    // 2) PaperAutopilot 방어 폴링 실행 시 min(8, 10 - 4, 10) = 6주로 정확히 보호매도 전송!
    h.setNow(TEST_NOW_MS + 35_000);
    await autopilot.runDefensePollOnce();
    await autopilot.flushQueue();
    assert.equal(
      h.state.submittedOrders.length,
      1,
      `events=${JSON.stringify(autopilot.snapshot().events.map((e) => `${e.title}:${e.detail}`))}`,
    );
    assert.equal(h.state.submittedOrders[0]!.trId, 'VTTC0011U');
    assert.equal(h.state.submittedOrders[0]!.body.ORD_QTY, '6');

    // 시나리오 B: 외부 매도 체결로 브로커 실보유 수량이 감소(000660 autopilot=6주였으나 외부 매도 2주 체결로 브로커 보유=4주)
    h.store.replaceAutopilotPositions(
      fp,
      [
        {
          code: '000660',
          name: 'SK하이닉스',
          kind: 'stock',
          qty: 6,
          sellableQty: 6,
          averagePrice: 100_000,
          currentPrice: 100_000,
          highestPrice: 100_000,
          atrValue: 1_000,
          stopLossPrice: 96_500,
          chandelierStopPrice: null,
          effectiveStopPrice: 96_500,
          takeProfitPrice: 108_000,
          distanceToStopPct: 3.6,
          entryDay: DAY2_ISO,
          carriedOver: false,
          managedByAutopilot: true,
          managedQty: 6,
          updatedAt: TEST_NOW_ISO,
        },
      ],
      {
        trackingByCode: new Map([
          ['000660', { managedQty: 6, sellFills: {}, apBuyFills: { 'seed-6': 6 } }],
        ]),
      },
    );
    h.state.positions = [
      {
        pdno: '000660',
        prdt_name: 'SK하이닉스',
        hldg_qty: '4',
        ord_psbl_qty: '4',
        pchs_avg_pric: '100000',
        prpr: '94000',
      },
    ];
    h.state.priceByCode['000660'] = { price: '94000', lower: '70000', upper: '130000', tick: '100' };
    h.state.rows.push({
      odno: '0009002',
      ord_gno_brno: '01234',
      ord_dt: DAY2_YMD,
      ord_tmd: '100600',
      pdno: '000660',
      prdt_name: 'SK하이닉스',
      sll_buy_dvsn_cd: '01',
      ord_qty: '2',
      ord_unpr: '99000',
      ord_dvsn_cd: '00',
      tot_ccld_qty: '2',
      tot_ccld_amt: '198000',
      rmn_qty: '0',
      cncl_yn: 'N',
    });

    h.setNow(TEST_NOW_MS + 60_000);
    await autopilot.runDefensePollOnce();
    await autopilot.flushQueue();

    const hynixSells = h.state.submittedOrders.filter((o) => o.body.PDNO === '000660');
    assert.equal(hynixSells.length, 1);
    assert.equal(
      hynixSells[0]!.body.ORD_QTY,
      '4',
      '외부 매도 2주 체결로 감소한 실보유(4주) 이내로 보호매도 수량이 상한 제한되어야 한다',
    );
  } finally {
    autopilot.close();
    realtime.stop(true);
    h.store.close();
  }
});

test('5. [#4] orgn_odno(originalBrokerId) 정정·취소 연쇄 브로커 행(활성 + 아카이브 원주문)은 foreign_order로 오탐하지 않고 로컬 연계 행으로 정상 귀속된다', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(TEST_NOW_ISO) });
  const h = createPhase1bHarness();
  const fp = h.kis.accountFingerprint();

  try {
    // 1) 로컬 원주문(odno = 0003001) 제출
    const rootOrder = await h.broker.submit({
      requestId: randomUUID(),
      code: '005930',
      side: 'buy',
      qty: 4,
      price: 70_000,
    });
    assert.equal(rootOrder.brokerId, '0003001');

    // 원주문은 1주 체결 후 3주 취소되었고, KIS 앱에서 정정(0003002, orgn_odno=0003001) -> 재정정(0003003, orgn_odno=0003002)으로 3주 체결 완료
    h.state.rows = [
      {
        odno: '0003001',
        ord_gno_brno: '01234',
        ord_dt: DAY2_YMD,
        ord_tmd: '100500',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02',
        ord_qty: '4',
        ord_unpr: '70000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        tot_ccld_amt: '70000',
        cncl_cfrm_qty: '3',
        rmn_qty: '0',
        cncl_yn: 'Y',
      },
      {
        odno: '0003002',
        orgn_odno: '0003001',
        ord_gno_brno: '01234',
        ord_dt: DAY2_YMD,
        ord_tmd: '100510',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02',
        ord_qty: '3',
        ord_unpr: '70100',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '0',
        tot_ccld_amt: '0',
        cncl_cfrm_qty: '3',
        rmn_qty: '0',
        cncl_yn: 'Y',
      },
      {
        odno: '0003003',
        orgn_odno: '0003002',
        ord_gno_brno: '01234',
        ord_dt: DAY2_YMD,
        ord_tmd: '100520',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02',
        ord_qty: '3',
        ord_unpr: '70200',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '3',
        tot_ccld_amt: '210600',
        rmn_qty: '0',
        cncl_yn: 'N',
      },
    ];

    await h.broker.refresh(true);
    assert.equal(h.store.foreignOrders(fp).length, 0, '정정·취소 하위 odno는 foreign_orders에 적재되면 안 된다');
    assert.equal(h.broker.foreignOrdersSnapshot().foreignOrderBuyBlocked, false);

    // 하위 정정 행(0003003)의 체결도 루트 로컬 주문(rootOrder.requestId)으로 broker_executions에 정상 귀속되었는지 확인
    const execs = h.store.brokerExecutions(fp);
    const childExec = execs.find((e) => e.brokerId === '3003');
    assert.ok(childExec);
    assert.equal(childExec.requestId, rootOrder.requestId);
    assert.equal(childExec.originalBrokerId, '3002');

    // 2) 회전 아카이브(paper_orders_archive)에 보관된 원주문의 orgn_odno 취소·정정 행 역시 비오탐 처리 확인
    const rawArchiveInsert = (h.store as unknown as { db: DatabaseSync }).db;
    const archivedReqId = randomUUID();
    rawArchiveInsert
      .prepare('INSERT INTO paper_orders_archive (request_id, archived_at, body) VALUES (?, ?, ?)')
      .run(
        archivedReqId,
        TEST_NOW_ISO,
        JSON.stringify({
          requestId: archivedReqId,
          code: '069500',
          side: 'buy',
          qty: 2,
          price: 40_000,
          createdAt: TEST_NOW_ISO,
          tradeDate: DAY2_YMD,
          status: 'cancelled',
          filled: 0,
          remaining: 0,
          brokerId: '0004100',
          organization: '01234',
          message: '아카이브 원주문',
        }),
      );
    h.state.rows.push({
      odno: '0004101',
      orgn_odno: '0004100',
      ord_gno_brno: '01234',
      ord_dt: DAY2_YMD,
      ord_tmd: '100530',
      pdno: '069500',
      prdt_name: 'KODEX 200',
      sll_buy_dvsn_cd: '02',
      ord_qty: '2',
      ord_unpr: '40005',
      ord_dvsn_cd: '00',
      tot_ccld_qty: '2',
      tot_ccld_amt: '80010',
      rmn_qty: '0',
      cncl_yn: 'N',
    });

    await h.broker.refresh(true);
    assert.equal(h.store.foreignOrders(fp).length, 0, '아카이브 원주문의 정정 행도 오탐되면 안 된다');
  } finally {
    h.store.close();
  }
});

test('6. [#9] 번호 미확정 sending/unknown 경합 시 pending_match 유예 및 복구 매칭 시 정상 해소 + 연속조회 미완료 시 판정·해제 금지', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(TEST_NOW_ISO) });
  const h = createPhase1bHarness();
  const fp = h.kis.accountFingerprint();

  try {
    // 1) 전송 중 네트워크 타임아웃으로 brokerId 미확정 unknown 로컬 주문 생성
    h.state.submitMode = 'timeout';
    const unknownOrder = await h.broker.submit({
      requestId: randomUUID(),
      code: '005930',
      side: 'buy',
      qty: 2,
      price: 70_000,
    });
    assert.equal(unknownOrder.status, 'unknown');
    assert.equal(unknownOrder.brokerId, undefined);
    h.state.submitMode = 'ok';

    // 브로커에는 실제로 해당 주문(#0005500)이 접수되어 체결 대기 중(종목·방향·수량·시각 창 일치)
    h.state.rows = [
      {
        odno: '0005500',
        ord_gno_brno: '01234',
        ord_dt: DAY2_YMD,
        ord_tmd: '100505',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02',
        ord_qty: '2',
        ord_unpr: '70000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        tot_ccld_amt: '70000',
        rmn_qty: '1',
        cncl_yn: 'N',
      },
    ];

    // 2) 연속조회 미완료(dailyOrders 중간 실패) 회차에서는 foreign_orders 판정·적재가 0건이어야 함!
    h.state.failDailyOrdersAlways = true;
    await assert.rejects(() => h.broker.refresh(true));
    h.state.failDailyOrdersAlways = false;
    assert.equal(h.store.foreignOrders(fp).length, 0, '미완료 조회 회차에서는 foreign_orders 판정 금지');

    // 3) 정상 대조 시 확정 unacknowledged 대신 pending_match 유예(foreign_order error 오탐 경보 0건!)
    await h.broker.refresh(true);
    const pendingRows = h.store.foreignOrders(fp);
    assert.equal(pendingRows.length, 1);
    assert.equal(pendingRows[0]!.status, 'pending_match');
    assert.equal(h.store.hasUnacknowledgedForeignOrders(fp), false);
    assert.equal(
      h.store.events().some((e) => e.title.includes('미확인 외부 브로커 주문 감지')),
      false,
      'pending_match 유예 중에는 확정 foreign_order 에러 오탐을 발행하지 않아야 한다',
    );
    // 단 유예 중에도 로컬 unknown 주문 Fail-Closed에 의해 신규 매수는 안전하게 차단 유지됨
    await assert.rejects(
      () =>
        h.broker.submit({
          requestId: randomUUID(),
          code: '069500',
          side: 'buy',
          qty: 1,
          price: 40_000,
        }),
      /응답 불명 주문이 있습니다/,
    );

    // 4) inspectRecovery -> confirmRecovery로 로컬 주문이 #0005500에 복구 매칭되면 pending_match 즉시 정상 해소!
    const inspected = await h.broker.inspectRecovery(unknownOrder.requestId);
    assert.equal(inspected.candidates.length, 1);
    const recovered = await h.broker.confirmRecovery({
      id: unknownOrder.requestId,
      evidenceId: inspected.evidenceId,
      brokerId: '0005500',
      organization: '01234',
      confirmed: true,
    });
    assert.equal(recovered.status, 'partial');
    assert.equal(
      h.store.foreignOrders(fp).length,
      0,
      '로컬 주문 복구 매칭 시 pending_match 행이 즉시 제거되어야 한다',
    );
  } finally {
    h.store.close();
  }
});

test('7. [#4·#9·#10] POST /api/kis/foreign-orders/acknowledge 통합 검증: CSRF 403 · 일괄해제/빈배열 400 · digest 불일치 409 · 개별 확인 해제 & paper_audit 기록 · 멱등 · 보호매도 허용 · 추가 체결 재잠금', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(TEST_NOW_ISO) });
  const h = createPhase1bHarness();
  const fp = h.kis.accountFingerprint();
  seedDailyBarsForAutopilot(h.store, ['005930', '000660', '069500']);
  seedVerifiedAutopilotOpening(h.store, fp, DAY2_ISO, 50_000_000);

  // 기존 autopilot 보유 종목(005930 2주) 시드 -> 미확인 외부 주문 차단 중에도 보호매도는 허용되는지 확인
  h.state.positions = [
    {
      pdno: '005930',
      prdt_name: '삼성전자',
      hldg_qty: '2',
      ord_psbl_qty: '2',
      pchs_avg_pric: '70000',
      prpr: '66000',
    },
  ];
  h.store.replaceAutopilotPositions(
    fp,
    [
      {
        code: '005930',
        name: '삼성전자',
        kind: 'stock',
        qty: 2,
        sellableQty: 2,
        averagePrice: 70_000,
        currentPrice: 66_000,
        highestPrice: 70_000,
        atrValue: 1_000,
        stopLossPrice: 67_550,
        chandelierStopPrice: null,
        effectiveStopPrice: 67_550,
        takeProfitPrice: 75_600,
        distanceToStopPct: -2.3,
        entryDay: DAY2_ISO,
        carriedOver: false,
        managedByAutopilot: true,
        managedQty: 2,
        updatedAt: TEST_NOW_ISO,
      },
    ],
    {
      trackingByCode: new Map([
        ['005930', { managedQty: 2, sellFills: {}, apBuyFills: { 'seed-prot': 2 } }],
      ]),
    },
  );

  // 외부 주문 2건(부분체결 1건 + 미체결 1건) 브로커 관측
  h.state.rows = [
    {
      odno: '0006001',
      ord_gno_brno: '01234',
      ord_dt: DAY2_YMD,
      ord_tmd: '095000',
      pdno: '000660',
      prdt_name: 'SK하이닉스',
      sll_buy_dvsn_cd: '02',
      ord_qty: '5',
      ord_unpr: '100000',
      ord_dvsn_cd: '00',
      tot_ccld_qty: '2',
      tot_ccld_amt: '200000',
      rmn_qty: '3',
      cncl_yn: 'N',
    },
    {
      odno: '0006002',
      ord_gno_brno: '01234',
      ord_dt: DAY2_YMD,
      ord_tmd: '095100',
      pdno: '069500',
      prdt_name: 'KODEX 200',
      sll_buy_dvsn_cd: '02',
      ord_qty: '3',
      ord_unpr: '40000',
      ord_dvsn_cd: '00',
      tot_ccld_qty: '0',
      tot_ccld_amt: '0',
      rmn_qty: '3',
      cncl_yn: 'N',
    },
  ];

  const srv = await startTestServer(h.store, h.kis, undefined, {
    config: {
      approvalKey: '',
      htsId: 'mock-hts',
      session: { date: DAY2_ISO, open: '09:00', close: '15:30', verified: true as const },
    },
    connect: h.connectWs,
    now: h.now,
  });
  try {
    // 1) 주문 대조 실행 -> 확정 foreign_order 2건 감지 + foreign_order error 이벤트 + GET /api/state 스키마 검증
    const refreshRes = await fetch(`${srv.url}/api/kis/orders`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-workbench': 'local' },
      body: JSON.stringify({}),
    });
    assert.equal(refreshRes.status, 200);

    const stateRes1 = await fetch(`${srv.url}/api/state`);
    assert.equal(stateRes1.status, 200);
    const snap1 = stateSnapshotSchema.parse(await stateRes1.json());
    assert.equal(snap1.foreignOrderBuyBlocked, true);
    assert.equal(snap1.foreignOrders?.length, 2);
    assert.equal(typeof snap1.foreignOrdersDigest, 'string');
    assert.equal(snap1.autopilot?.effectiveLimits.ledgerBuyAllowed, false);
    assert.equal(
      snap1.events.some((e) => e.level === 'error' && e.title.includes('미확인 외부 브로커 주문 감지')),
      true,
    );
    assert.equal(
      snap1.autopilot?.events.some((e) => e.kind === 'foreign_order' && e.level === 'error'),
      true,
    );

    const fo1 = snap1.foreignOrders!.find((r) => r.brokerId === '6001')!;
    const fo2 = snap1.foreignOrders!.find((r) => r.brokerId === '6002')!;
    const digest1 = snap1.foreignOrdersDigest!;

    // 2) 미확인 foreign_order 존재 시: Autopilot 신규 매수는 차단되지만 기존 autopilot 소유(005930 2주) 보호매도는 정상 허용!
    const { revision, policy } = h.store.updateAutopilotPolicy(1, { executionMode: 'live_paper' });
    await assert.rejects(
      () =>
        h.broker.submit(
          {
            requestId: randomUUID(),
            code: '069500',
            side: 'buy',
            qty: 1,
            price: 40_000,
          },
          () => {},
          undefined,
          undefined,
          {
            capability: AUTOPILOT_SUBMIT_CAPABILITY,
            account: fp,
            day: DAY2_ISO,
            signalKey: 'fo-block-buy',
            intent: 'entry',
            assetKind: 'etf',
            policy,
            expectedPolicyRevision: revision,
            bestAsk1: 40_000,
          },
        ),
      (err: unknown) => err instanceof KisNotSent && /foreign_order/.test(err.message),
    );

    const allowedProtectiveSell = await h.broker.submit(
      {
        requestId: randomUUID(),
        code: '005930',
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
        account: fp,
        day: DAY2_ISO,
        signalKey: 'fo-allow-prot-sell',
        intent: 'protective_exit',
        assetKind: 'stock',
        policy,
        expectedPolicyRevision: revision,
      },
    );
    assert.equal(
      allowedProtectiveSell.status,
      'accepted',
      '미확인 foreign_order가 있어도 기존 autopilot 소유 수량 보호매도는 정상 집행되어야 한다',
    );

    // 2-b) 비-Autopilot 자동 경로(장전 morning 자동 매수) 역시 미확인 foreign_order 존재 시 즉시 차단되어야 함!
    const morningCandidate = {
      code: '069500',
      name: 'KODEX 200',
      held: 0,
      closes: [39_500, 39_700, 39_900],
      asOf: DAY1_YMD,
      reference: 39_900,
      exit: 38_500,
      limit: 500_000,
      relativeVolume: 1.4,
    };
    const morningReport = {
      id: randomUUID(),
      day: DAY2_ISO,
      createdAt: `${DAY2_ISO}T08:20:00.000+09:00`,
      cutoff: `${DAY2_ISO}T08:20:00.000+09:00`,
      approvedAt: `${DAY2_ISO}T08:30:00.000+09:00`,
      cash: 50_000_000,
      equity: 50_000_000,
      holdings: [],
      conclusion: '정상 장전 계획',
      exposureComplete: true,
      universe: 10,
      evaluated: 10,
      watch: [],
      candidates: [morningCandidate],
      retainedCash: 10_000_000,
      dailyLoss: 500_000,
      news: [],
      indicators: [],
      gaps: [],
    };
    await assert.rejects(
      () =>
        h.broker.submit(
          {
            requestId: randomUUID(),
            code: '069500',
            side: 'buy',
            qty: 1,
            price: 40_000,
          },
          () => {},
          undefined,
          { report: morningReport, candidate: morningCandidate, account: fp },
        ),
      (err: unknown) => err instanceof KisNotSent && /foreign_order/.test(err.message),
    );

    // 2-c) 운영자 전역 긴급정지(risk.halted = true)가 켜지면 보호매도(protective_exit)까지도 최우선 전면 차단!
    h.store.update((s) => {
      s.risk.halted = true;
    });
    await assert.rejects(
      () =>
        h.broker.submit(
          {
            requestId: randomUUID(),
            code: '005930',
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
            account: fp,
            day: DAY2_ISO,
            signalKey: 'fo-halted-prot-sell',
            intent: 'protective_exit',
            assetKind: 'stock',
            policy,
            expectedPolicyRevision: revision,
          },
        ),
      (err: unknown) => err instanceof KisNotSent && /정지 상태/.test(err.message),
    );
    h.store.update((s) => {
      s.risk.halted = false;
    });

    // 3) CSRF / Origin 가드 검증 (누락 또는 교차 Origin 시 403)
    const noWorkbenchRes = await fetch(`${srv.url}/api/kis/foreign-orders/acknowledge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ids: [fo1.id], snapshotDigest: digest1, reason: '확인 완료' }),
    });
    assert.equal(noWorkbenchRes.status, 403);

    const badOriginRes = await fetch(`${srv.url}/api/kis/foreign-orders/acknowledge`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-workbench': 'local',
        origin: 'https://evil.example',
      },
      body: JSON.stringify({ ids: [fo1.id], snapshotDigest: digest1, reason: '확인 완료' }),
    });
    assert.equal(badOriginRes.status, 403);

    // 4) 입력 스키마 검증: 빈 배열, 일괄 해제('*', 'all'), 짧은 reason -> 400
    for (const invalidBody of [
      { ids: [], snapshotDigest: digest1, reason: '빈 배열 금지' },
      { ids: ['*'], snapshotDigest: digest1, reason: '와일드카드 일괄 해제 금지' },
      { ids: ['all'], snapshotDigest: digest1, reason: '전체 일괄 해제 금지' },
      { ids: [fo1.id], snapshotDigest: digest1, reason: '짧' },
      { all: true, ids: [fo1.id], snapshotDigest: digest1, reason: '추가 필드 금지' },
    ]) {
      const badReq = await fetch(`${srv.url}/api/kis/foreign-orders/acknowledge`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-workbench': 'local' },
        body: JSON.stringify(invalidBody),
      });
      assert.equal(badReq.status, 400);
    }

    // 5) snapshotDigest 불일치 시 409 Conflict 반환 검증
    const staleDigestRes = await fetch(`${srv.url}/api/kis/foreign-orders/acknowledge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-workbench': 'local' },
      body: JSON.stringify({
        ids: [fo1.id],
        snapshotDigest: '0'.repeat(64),
        reason: 'KIS 모의 앱 수동 발주 확인',
      }),
    });
    assert.equal(staleDigestRes.status, 409);
    const staleBody = (await staleDigestRes.json()) as { code: string; currentDigest: string };
    assert.equal(staleBody.code, 'SNAPSHOT_DIGEST_MISMATCH');
    assert.equal(staleBody.currentDigest, digest1);

    // 6) 첫 번째 외부 주문(fo1)만 개별 확인 해제 -> fo2가 미확인이므로 여전히 매수 차단 유지 + 새 digest 발급
    const ack1Res = await fetch(`${srv.url}/api/kis/foreign-orders/acknowledge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-workbench': 'local' },
      body: JSON.stringify({
        ids: [fo1.id],
        snapshotDigest: digest1,
        reason: 'SK하이닉스 수동 테스트 매수 확인',
      }),
    });
    assert.equal(ack1Res.status, 200);
    const ack1Body = (await ack1Res.json()) as {
      acknowledged: boolean;
      alreadyAcknowledged: boolean;
      acknowledgedIds: string[];
      foreignOrderBuyBlocked: boolean;
      foreignOrdersDigest: string;
    };
    assert.equal(ack1Body.acknowledged, true);
    assert.equal(ack1Body.alreadyAcknowledged, false);
    assert.deepEqual(ack1Body.acknowledgedIds, [fo1.id]);
    assert.equal(ack1Body.foreignOrderBuyBlocked, true, '남은 미확인 주문(fo2) 때문에 차단 유지');
    assert.notEqual(ack1Body.foreignOrdersDigest, digest1);

    // 멱등 재호출: 직전 요청(digest1) 또는 현재 요청(ack1Body.foreignOrdersDigest)으로 fo1 재호출 시 200 alreadyAcknowledged=true
    const idempRes = await fetch(`${srv.url}/api/kis/foreign-orders/acknowledge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-workbench': 'local' },
      body: JSON.stringify({
        ids: [fo1.id],
        snapshotDigest: ack1Body.foreignOrdersDigest,
        reason: 'SK하이닉스 수동 테스트 매수 확인',
      }),
    });
    assert.equal(idempRes.status, 200);
    const idempBody = (await idempRes.json()) as {
      acknowledged: boolean;
      alreadyAcknowledged: boolean;
      alreadyAcknowledgedIds: string[];
    };
    assert.equal(idempBody.acknowledged, false);
    assert.equal(idempBody.alreadyAcknowledged, true);
    assert.deepEqual(idempBody.alreadyAcknowledgedIds, [fo1.id]);

    // paper_audit 영구 기록 및 GET /api/kis/audit 조회 검증
    const auditRes = await fetch(
      `${srv.url}/api/kis/audit?requestId=${encodeURIComponent(fo1.id)}`,
    );
    assert.equal(auditRes.status, 200);
    const auditJson = (await auditRes.json()) as {
      audit: Array<{ action: string; actor: string; foreignAcknowledge?: { reason: string } }>;
    };
    const ackAudits = auditJson.audit.filter((a) => a.action === 'foreign-order-acknowledge');
    assert.equal(ackAudits.length, 1);
    assert.equal(ackAudits[0]!.actor, 'local-user');
    assert.equal(ackAudits[0]!.foreignAcknowledge?.reason, 'SK하이닉스 수동 테스트 매수 확인');

    // 7) 두 번째 외부 주문(fo2)까지 최신 snapshotDigest로 확인 해제 -> 매수 차단 해제 & Autopilot 신규 매수 정상 접수!
    const ack2Res = await fetch(`${srv.url}/api/kis/foreign-orders/acknowledge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-workbench': 'local' },
      body: JSON.stringify({
        ids: [fo2.id],
        snapshotDigest: ack1Body.foreignOrdersDigest,
        reason: 'KODEX 200 수동 지정가 확인',
      }),
    });
    assert.equal(ack2Res.status, 200);
    const ack2Body = (await ack2Res.json()) as { foreignOrderBuyBlocked: boolean };
    assert.equal(ack2Body.foreignOrderBuyBlocked, false);

    const buyPlan = await planAutopilotBuyOrder({
      code: '069500',
      kind: 'etf',
      policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
      risk: h.store.read().risk,
      quote: makeQuote({ code: '069500', price: 40_000, tick: 5 }),
      orderbook: h.state.orderbookByCode['069500']!,
      nowMs: TEST_NOW_MS,
      baselineEquity: 50_000_000,
      balanceCash: 50_000_000,
      heldQty: 0,
      activePositionCodes: new Set(['005930', '000660']),
      brokerOrders: [],
      candidateBudget: 120_000,
      exposureRoom: 2_000_000,
      fetchBuyingPower: async () => ({ qty: 100, cash: 50_000_000 }),
    });
    assert.equal(buyPlan.ok, true);

    // 8) 추가 체결 재잠금: fo1(확인 당시 cum_filled_qty = 2)이 브로커에서 5주로 추가 체결되면 즉시 unacknowledged로 재잠금 + 새 경보 발행!
    const foRow1 = h.state.rows.find((r) => r.odno === '0006001')!;
    foRow1.tot_ccld_qty = '5';
    foRow1.tot_ccld_amt = '500000';
    foRow1.rmn_qty = '0';

    const eventsBeforeRelock = h.store
      .events()
      .filter((e) => e.level === 'error' && e.title.includes('추가 체결 감지(재잠금)')).length;

    await h.broker.refresh(true);
    assert.equal(h.store.hasUnacknowledgedForeignOrders(fp), true, '추가 체결 시 즉시 재잠금');
    const relockedFo1 = h.store.foreignOrders(fp).find((r) => r.id === fo1.id)!;
    assert.equal(relockedFo1.status, 'unacknowledged');
    assert.equal(relockedFo1.cumFilledQty, 5);
    assert.equal(relockedFo1.acknowledgedAt, null);

    const eventsAfterRelock = h.store
      .events()
      .filter((e) => e.level === 'error' && e.title.includes('추가 체결 감지(재잠금)')).length;
    assert.equal(eventsAfterRelock, eventsBeforeRelock + 1, '재잠금 시 새 foreign_order error 경보 발행');

    await assert.rejects(
      () =>
        h.broker.submit(
          {
            requestId: randomUUID(),
            code: '069500',
            side: 'buy',
            qty: 1,
            price: 40_000,
          },
          () => {},
          undefined,
          undefined,
          {
            capability: AUTOPILOT_SUBMIT_CAPABILITY,
            account: fp,
            day: DAY2_ISO,
            signalKey: 'fo-relocked-buy',
            intent: 'entry',
            assetKind: 'etf',
            policy,
            expectedPolicyRevision: revision,
            bestAsk1: 40_000,
          },
        ),
      (err: unknown) => err instanceof KisNotSent && /foreign_order/.test(err.message),
    );
  } finally {
    await srv.close();
    h.store.close();
  }
});

test('8. [#10] 익일 거래일 전환 자동 복귀 제한: 체결 0건 만료 + 시초 대조 100% 통과 시에만 expired_zero_fill 복귀, 1주 이상 체결 행은 거래일 변경 후에도 차단 유지', async () => {
  // DAY1(2026-12-03 15:00 KST)에서 시작
  const day1Ms = Date.parse('2026-12-03T06:00:00.000Z');
  const h = createPhase1bHarness({ initialNowMs: day1Ms });
  const fp = h.kis.accountFingerprint();

  try {
    // 전일(20261203) 외부 주문 2건:
    // - #0007001: 체결 0건 + 취소 만료(cum_filled_qty = 0, remaining_qty = 0)
    // - #0007002: 1주 부분체결 후 장마감 만료(cum_filled_qty = 1, remaining_qty = 0)
    h.state.rows = [
      {
        odno: '0007001',
        ord_gno_brno: '01234',
        ord_dt: DAY1_YMD,
        ord_tmd: '140000',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02',
        ord_qty: '3',
        ord_unpr: '68000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '0',
        tot_ccld_amt: '0',
        cncl_cfrm_qty: '3',
        rmn_qty: '0',
        cncl_yn: 'Y',
      },
      {
        odno: '0007002',
        ord_gno_brno: '01234',
        ord_dt: DAY1_YMD,
        ord_tmd: '141000',
        pdno: '069500',
        prdt_name: 'KODEX 200',
        sll_buy_dvsn_cd: '02',
        ord_qty: '2',
        ord_unpr: '40000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        tot_ccld_amt: '40000',
        cncl_cfrm_qty: '1',
        rmn_qty: '0',
        cncl_yn: 'Y',
      },
    ];
    h.state.positions = [
      {
        pdno: '069500',
        prdt_name: 'KODEX 200',
        hldg_qty: '1',
        ord_psbl_qty: '1',
        pchs_avg_pric: '40000',
        prpr: '40000',
      },
    ];

    await h.broker.refresh(true);
    assert.equal(h.store.unacknowledgedForeignOrders(fp).length, 2);

    // 익일(DAY2 = 2026-12-04 09:05 KST)로 시간 전진
    h.setNow(Date.parse('2026-12-04T00:05:00.000Z'));

    // 0) 과거일 연속조회(dailyOrders(DAY1))가 실패(미완료)하는 회차에서는 0체결 외부 주문(#7001) 해제가 절대 수행되면 안 됨!
    const origRowsFilter = h.state.rows;
    h.state.failDailyOrdersAlways = true;
    await assert.rejects(() => h.broker.refresh(true));
    h.state.failDailyOrdersAlways = false;
    assert.equal(
      h.store.foreignOrders(fp).find((r) => r.brokerId === '7001')?.status,
      'unacknowledged',
      '연속조회 미완료 시 기존 foreign_orders 해제가 수행되면 안 된다',
    );
    void origRowsFilter;

    // 1) 시초에 로컬 unknown 미결 주문이 남아 있으면(시초 대조 미통과) 0체결 주문(#7001)조차 자동 만료되지 않아야 함!
    const tempUnknownId = randomUUID();
    h.store.savePaper({
      requestId: tempUnknownId,
      code: '000660',
      side: 'buy',
      qty: 1,
      price: 100_000,
      createdAt: '2026-12-04T00:04:00.000Z',
      tradeDate: DAY2_YMD,
      status: 'unknown',
      filled: 0,
      remaining: 1,
      message: '시초 미결 테스트',
    });

    await h.broker.refresh(true);
    const beforeClean = h.store.foreignOrders(fp);
    assert.equal(
      beforeClean.find((r) => r.brokerId === '7001')?.status,
      'unacknowledged',
      '시초 대조 불일치(unknown 주문 존재) 시 0체결 외부 주문도 자동 복귀하면 안 된다',
    );

    // 2) 미결 주문 정리 후 시초 계좌·포지션·미결 대조 100% 통과 -> #7001만 expired_zero_fill로 자동 복귀, 1주 체결된 #7002는 unacknowledged 유지!
    h.store.savePaper({
      requestId: tempUnknownId,
      code: '000660',
      side: 'buy',
      qty: 1,
      price: 100_000,
      createdAt: '2026-12-04T00:04:00.000Z',
      tradeDate: DAY2_YMD,
      status: 'rejected',
      notSent: true,
      filled: 0,
      remaining: 0,
      message: '정리 완료',
    });

    await h.broker.refresh(true);
    const afterClean = h.store.foreignOrders(fp);
    assert.equal(
      afterClean.find((r) => r.brokerId === '7001')?.status,
      'expired_zero_fill',
      '체결 0건 만료 + 시초 대조 통과 시 expired_zero_fill로 자동 복귀해야 한다',
    );
    assert.equal(
      afterClean.find((r) => r.brokerId === '7002')?.status,
      'unacknowledged',
      '1주 이상 체결된 외부 주문은 거래일 변경 후에도 개별 acknowledge 전까지 차단 유지되어야 한다',
    );
    assert.equal(h.store.hasUnacknowledgedForeignOrders(fp), true);
  } finally {
    h.store.close();
  }
});

test('9. [PR #348 Minor r1] clearExecutionBuyHalt 수동 해제 후 동일 모순 서명으로 재래치(unlocked -> locked)될 때 새 reconcile_contradiction 경보·감사가 억제 없이 재발행된다', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(TEST_NOW_ISO) });
  const tmpDir = mkdtempSync(join(tmpdir(), 'phase1b-minor-r1-'));
  const dbPath = join(tmpDir, 'r1.sqlite');
  const h = createPhase1bHarness({ dbPath });
  const fp = h.kis.accountFingerprint();

  try {
    const order = await h.broker.submit({
      requestId: randomUUID(),
      code: '005930',
      side: 'buy',
      qty: 3,
      price: 70_000,
    });
    assert.equal(order.status, 'accepted');

    // 1차 정상 체결 적재(3주, 210,000원)
    h.state.rows[0]!.tot_ccld_qty = '3';
    h.state.rows[0]!.tot_ccld_amt = '210000';
    h.state.rows[0]!.rmn_qty = '0';
    await h.broker.refresh(true);
    assert.equal(h.store.isExecutionContradictionBuyHalted(fp), false);

    // 브로커가 동일 수량(3주)에 변조된 체결금액(195,000원) 응답 -> 1차 모순 래치!
    h.state.rows[0]!.tot_ccld_amt = '195000';
    await h.broker.refresh(true);
    assert.equal(h.store.isExecutionContradictionBuyHalted(fp), true);

    const auditsAfterFirst = h.store
      .paperAudit(order.requestId)
      .filter((a) => a.action === 'reconcile_contradiction').length;
    assert.equal(auditsAfterFirst, 1);

    // 운영자가 clearExecutionBuyHalt로 수동 해제 -> paper_contradiction_guard 초기화 확인
    const cleared = await h.broker.clearExecutionBuyHalt({
      reason: '1차 모순 원인 조사 및 수동 잠금 해제',
      requestId: order.requestId,
    });
    assert.equal(cleared.cleared, true);
    assert.equal(h.store.isExecutionContradictionBuyHalted(fp), false);

    // 프로세스 재시작 시나리오(새 PaperBroker 생성)에서도 동일 모순 서명 재관측 시 unlocked -> locked 전이와 함께 새 경보·감사가 발행되어야 함!
    const restartedBroker = new PaperBroker(h.store, h.kis);
    await restartedBroker.refresh(true);
    assert.equal(h.store.isExecutionContradictionBuyHalted(fp), true);

    const auditsAfterRelock = h.store
      .paperAudit(order.requestId)
      .filter((a) => a.action === 'reconcile_contradiction').length;
    assert.equal(
      auditsAfterRelock,
      2,
      '수동 해제 후 재래치(unlocked -> locked) 시 동일 서명이어도 새 reconcile_contradiction 감사가 발행되어야 한다',
    );
  } finally {
    h.store.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('10. [R2 M1] 과거 구간 조회 실패(rangeQueryFailed = true) 회차에서도 오늘자 신규 외부 주문 unacknowledged 기록 · 기존 acknowledged 당일 추가 체결 재잠금 · submit preflight 자동 매수 Fail-Closed 차단', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(TEST_NOW_ISO) });
  const h = createPhase1bHarness({ initialNowMs: TEST_NOW_MS });
  const fp = h.kis.accountFingerprint();
  seedDailyBarsForAutopilot(h.store, ['005930', '000660', '069500']);
  seedVerifiedAutopilotOpening(h.store, fp, DAY2_ISO, 50_000_000);

  try {
    // 전일(DAY1 = 2026-12-03) 관측 포지션을 시드하여 earliestManagedObservationPlan이 20261203~20261204 범위 조회를 유발하게 설정
    const day1Iso = '2026-12-03T06:00:00.000Z';
    h.store.replaceAutopilotPositions(
      fp,
      [
        {
          code: '005930',
          name: '삼성전자',
          kind: 'stock',
          qty: 2,
          sellableQty: 2,
          averagePrice: 70_000,
          currentPrice: 70_000,
          highestPrice: 70_000,
          atrValue: 1_000,
          stopLossPrice: 67_550,
          chandelierStopPrice: null,
          effectiveStopPrice: 67_550,
          takeProfitPrice: 75_600,
          distanceToStopPct: 3.6,
          entryDay: DAY1_ISO,
          carriedOver: true,
          managedByAutopilot: true,
          managedQty: 2,
          updatedAt: day1Iso,
        },
      ],
      {
        trackingByCode: new Map([
          ['005930', { managedQty: 2, sellFills: {}, apBuyFills: { 'carry-buy': 2 } }],
        ]),
      },
    );
    // tracking.updated_at을 DAY1으로 맞춰 범위 조회(20261203~20261204) 유도
    const rawDb = (h.store as unknown as { db: DatabaseSync }).db;
    rawDb
      .prepare('UPDATE autopilot_position_tracking SET updated_at = ? WHERE account = ? AND code = ?')
      .run(day1Iso, fp, '005930');

    h.state.positions = [
      {
        pdno: '005930',
        prdt_name: '삼성전자',
        hldg_qty: '2',
        ord_psbl_qty: '2',
        pchs_avg_pric: '70000',
        prpr: '70000',
      },
    ];

    // 먼저 오늘자 외부 주문 #0008102(1주 부분체결)를 정상 관측 후 개별 확인 해제(acknowledged_filled_qty = 1) 상태로 준비
    h.state.rows = [
      {
        odno: '0008102',
        ord_gno_brno: '01234',
        ord_dt: DAY2_YMD,
        ord_tmd: '093000',
        pdno: '000660',
        prdt_name: 'SK하이닉스',
        sll_buy_dvsn_cd: '02',
        ord_qty: '4',
        ord_unpr: '100000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        tot_ccld_amt: '100000',
        rmn_qty: '3',
        cncl_yn: 'N',
      },
    ];
    await h.broker.refresh(true);
    // refresh 후 tracking.updated_at을 다시 전일로 되돌려 다음 회차에도 과거 범위 조회가 실행되도록 고정
    rawDb
      .prepare('UPDATE autopilot_position_tracking SET updated_at = ? WHERE account = ? AND code = ?')
      .run(day1Iso, fp, '005930');

    const fo8102 = h.store.foreignOrders(fp).find((r) => r.brokerId === '8102')!;
    const ackInit = await h.broker.acknowledgeForeignOrders({
      ids: [fo8102.id],
      snapshotDigest: h.store.foreignOrdersDigest(fp),
      reason: '1주 부분체결 시점 수동 확인',
    });
    assert.equal(ackInit.foreignOrderBuyBlocked, false);

    // 이제 과거 구간 조회만 502로 실패(rangeQueryFailed = true)하는 상황에서:
    // ① 오늘자 신규 외부 주문(#0008101) 등장 + ② 기존 acknowledged 주문(#0008102) 당일 추가 체결(1주 -> 3주)!
    h.state.failRangeQueriesOnly = true;
    h.state.rows[0]!.tot_ccld_qty = '3';
    h.state.rows[0]!.tot_ccld_amt = '300000';
    h.state.rows[0]!.rmn_qty = '1';
    h.state.rows.push({
      odno: '0008101',
      ord_gno_brno: '01234',
      ord_dt: DAY2_YMD,
      ord_tmd: '100200',
      pdno: '069500',
      prdt_name: 'KODEX 200',
      sll_buy_dvsn_cd: '02',
      ord_qty: '2',
      ord_unpr: '40000',
      ord_dvsn_cd: '00',
      tot_ccld_qty: '0',
      tot_ccld_amt: '0',
      rmn_qty: '2',
      cncl_yn: 'N',
    });

    const refreshedDuringRangeFail = await h.broker.refresh(true);
    assert.equal(
      refreshedDuringRangeFail.autopilotRangeMeta.rangeQueryFailed,
      true,
      '과거 구간 조회가 실제로 실패(rangeQueryFailed=true)한 회차여야 한다',
    );

    // ① 오늘자 신규 외부 주문(#8101)이 unacknowledged로 즉시 기록되었는지 검증
    const fo8101After = h.store.foreignOrders(fp).find((r) => r.brokerId === '8101');
    assert.ok(fo8101After, 'rangeQueryFailed=true 회차에서도 오늘자 신규 외부 주문이 기록되어야 한다');
    assert.equal(fo8101After.status, 'unacknowledged');

    // ② 기존 acknowledged 행(#8102)의 당일 추가 체결이 unacknowledged로 재잠금되었는지 검증
    const fo8102After = h.store.foreignOrders(fp).find((r) => r.brokerId === '8102');
    assert.ok(fo8102After);
    assert.equal(
      fo8102After.status,
      'unacknowledged',
      'rangeQueryFailed=true 회차에서도 오늘자 추가 체결 재잠금이 누락되면 안 된다',
    );
    assert.equal(fo8102After.cumFilledQty, 3);
    assert.equal(h.store.hasUnacknowledgedForeignOrders(fp), true);

    // ③ submit preflight 회차에서 자동 신규 매수 Fail-Open 차단 검증(외부 주문 차단 + rangeQueryFailed 자체 차단 이중 확인)
    const { revision, policy } = h.store.updateAutopilotPolicy(1, { executionMode: 'live_paper' });
    await assert.rejects(
      () =>
        h.broker.submit(
          {
            requestId: randomUUID(),
            code: '069500',
            side: 'buy',
            qty: 1,
            price: 40_000,
          },
          () => {},
          undefined,
          undefined,
          {
            capability: AUTOPILOT_SUBMIT_CAPABILITY,
            account: fp,
            day: DAY2_ISO,
            signalKey: 'm1-preflight-block-1',
            intent: 'entry',
            assetKind: 'etf',
            policy,
            expectedPolicyRevision: revision,
            bestAsk1: 40_000,
          },
        ),
      (err: unknown) => err instanceof KisNotSent && /foreign_order/.test(err.message),
    );

    // 외부 주문 2건을 모두 개별 확인 해제하더라도 rangeQueryFailed=true인 preflight 회차에서는 자동 매수가 Fail-Closed 차단되어야 함!
    await h.broker.acknowledgeForeignOrders({
      ids: [fo8101After.id, fo8102After.id],
      snapshotDigest: h.store.foreignOrdersDigest(fp),
      reason: '두 건 모두 수동 확인 완료',
    });
    assert.equal(h.store.hasUnacknowledgedForeignOrders(fp), false);
    // 직전 disarmed refresh가 결함 A 방어로 해제한 전일 관측 포지션을 다시 시드하여 submit preflight에서도 범위 조회 실패가 재현되게 설정
    h.store.replaceAutopilotPositions(
      fp,
      [
        {
          code: '005930',
          name: '삼성전자',
          kind: 'stock',
          qty: 2,
          sellableQty: 2,
          averagePrice: 70_000,
          currentPrice: 70_000,
          highestPrice: 70_000,
          atrValue: 1_000,
          stopLossPrice: 67_550,
          chandelierStopPrice: null,
          effectiveStopPrice: 67_550,
          takeProfitPrice: 75_600,
          distanceToStopPct: 3.6,
          entryDay: DAY1_ISO,
          carriedOver: true,
          managedByAutopilot: true,
          managedQty: 2,
          updatedAt: day1Iso,
        },
      ],
      {
        trackingByCode: new Map([
          ['005930', { managedQty: 2, sellFills: {}, apBuyFills: { 'carry-buy': 2 } }],
        ]),
      },
    );
    rawDb
      .prepare('UPDATE autopilot_position_tracking SET updated_at = ? WHERE account = ? AND code = ?')
      .run(day1Iso, fp, '005930');

    await assert.rejects(
      () =>
        h.broker.submit(
          {
            requestId: randomUUID(),
            code: '069500',
            side: 'buy',
            qty: 1,
            price: 40_000,
          },
          () => {},
          undefined,
          undefined,
          {
            capability: AUTOPILOT_SUBMIT_CAPABILITY,
            account: fp,
            day: DAY2_ISO,
            signalKey: 'm1-preflight-range-fail-block',
            intent: 'entry',
            assetKind: 'etf',
            policy,
            expectedPolicyRevision: revision,
            bestAsk1: 40_000,
          },
        ),
      (err: unknown) => err instanceof KisNotSent && /과거 구간 브로커 체결·외부 주문 조회가 미완료/.test(err.message),
    );

    // ④ priorForeignQueryFailed 단독 실패(전일 pending_match 외부 주문의 익일 확인 재조회 실패) 시에도 자동 매수 Fail-Closed 차단 검증
    h.state.failRangeQueriesOnly = false;
    h.state.failPriorDayQueriesOnly = true;
    h.store.runInImmediateTx(() => {
      h.store.upsertForeignOrderObservationInTx({
        accountFingerprint: fp,
        row: {
          brokerId: '7777',
          organization: '01234',
          code: '000660',
          name: 'SK하이닉스',
          side: 'buy',
          qty: 2,
          price: 100_000,
          filled: 0,
          remaining: 2,
          cancelled: false,
          date: DAY1_YMD,
        },
        pendingMatch: true,
        observedAt: day1Iso,
      });
    });
    assert.equal(h.store.hasUnacknowledgedForeignOrders(fp), false);

    await assert.rejects(
      () =>
        h.broker.submit(
          {
            requestId: randomUUID(),
            code: '069500',
            side: 'buy',
            qty: 1,
            price: 40_000,
          },
          () => {},
          undefined,
          undefined,
          {
            capability: AUTOPILOT_SUBMIT_CAPABILITY,
            account: fp,
            day: DAY2_ISO,
            signalKey: 'm1-preflight-prior-foreign-fail-block',
            intent: 'entry',
            assetKind: 'etf',
            policy,
            expectedPolicyRevision: revision,
            bestAsk1: 40_000,
          },
        ),
      (err: unknown) => err instanceof KisNotSent && /과거 구간 브로커 체결·외부 주문 조회가 미완료/.test(err.message),
    );
    assert.equal(h.state.submittedOrders.length, 0);
  } finally {
    h.store.close();
  }
});

test('11. [R2 m2] probation 보유 시 autopilot·morning·strategy·contract 전 자동 매수 경로 일관 차단 + 수동 매수 허용 + 보호매도 허용', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(TEST_NOW_ISO) });
  const tmpDir = mkdtempSync(join(tmpdir(), 'phase1b-r2-m2-'));
  const contractDbPath = join(tmpDir, 'contract.sqlite');
  const h = createPhase1bHarness({ initialNowMs: TEST_NOW_MS });
  const fp = h.kis.accountFingerprint();
  seedVerifiedAutopilotOpening(h.store, fp, DAY2_ISO, 50_000_000);

  try {
    // 005930: probation 2주를 먼저 설정한 뒤 autopilot 2주(총 보유 4주, manual 0주)로 정합 시드
    h.state.positions = [
      {
        pdno: '005930',
        prdt_name: '삼성전자',
        hldg_qty: '4',
        ord_psbl_qty: '4',
        pchs_avg_pric: '70000',
        prpr: '66000',
      },
    ];
    h.store.setPositionOwnerQty(fp, '005930', 'probation', 2, TEST_NOW_ISO);
    h.store.replaceAutopilotPositions(
      fp,
      [
        {
          code: '005930',
          name: '삼성전자',
          kind: 'stock',
          qty: 4,
          sellableQty: 4,
          averagePrice: 70_000,
          currentPrice: 66_000,
          highestPrice: 70_000,
          atrValue: 1_000,
          stopLossPrice: 67_550,
          chandelierStopPrice: null,
          effectiveStopPrice: 67_550,
          takeProfitPrice: 75_600,
          distanceToStopPct: -2.3,
          entryDay: DAY2_ISO,
          carriedOver: false,
          managedByAutopilot: true,
          managedQty: 2,
          updatedAt: TEST_NOW_ISO,
        },
      ],
      {
        trackingByCode: new Map([
          ['005930', { managedQty: 2, sellFills: {}, apBuyFills: { 'seed-ap-2': 2 } }],
        ]),
      },
    );

    // 1) morning 자동 매수 차단 확인
    const morningCand = {
      code: '069500',
      name: 'KODEX 200',
      held: 0,
      closes: [39_500, 39_800, 40_000],
      asOf: DAY1_YMD,
      reference: 39_900,
      exit: 38_500,
      limit: 500_000,
      relativeVolume: 1.5,
    };
    const morningRep = {
      id: randomUUID(),
      day: DAY2_ISO,
      createdAt: `${DAY2_ISO}T08:20:00.000+09:00`,
      cutoff: `${DAY2_ISO}T08:20:00.000+09:00`,
      approvedAt: `${DAY2_ISO}T08:30:00.000+09:00`,
      cash: 50_000_000,
      equity: 50_000_000,
      holdings: [],
      conclusion: '장전 계획',
      exposureComplete: true,
      universe: 10,
      evaluated: 10,
      watch: [],
      candidates: [morningCand],
      retainedCash: 10_000_000,
      dailyLoss: 500_000,
      news: [],
      indicators: [],
      gaps: [],
    };
    await assert.rejects(
      () =>
        h.broker.submit(
          { requestId: randomUUID(), code: '069500', side: 'buy', qty: 1, price: 40_000 },
          () => {},
          undefined,
          { report: morningRep, candidate: morningCand, account: fp },
        ),
      (err: unknown) => err instanceof KisNotSent && /probation/.test(err.message),
    );

    // 2) 일반 broker에서 strategy 인자 자동 매수 차단 확인
    await assert.rejects(
      () =>
        h.broker.submit(
          { requestId: randomUUID(), code: '069500', side: 'buy', qty: 1, price: 40_000 },
          () => {},
          { id: 'strat-1', revision: 1, event: 'evt-1', signal: 'buy' },
        ),
      (err: unknown) => err instanceof KisNotSent && /probation/.test(err.message),
    );

    // 3) 전용 StrategyContract가 바인딩된 PaperBroker에서도 probation 존재 시 자동 매수 차단 확인
    const contractStore = new Store(contractDbPath);
    contractStore.update((s) => {
      s.risk.maxOrder = 2_000_000;
      s.risk.maxPosition = 5_000_000;
      s.strategies.push({
        id: 'strat-contract',
        name: '계약 전략',
        code: '069500',
        fast: 5,
        slow: 20,
        qty: 1,
        environment: 'kis-paper',
        active: true,
        lastSignal: 'buy',
        lastTick: 1,
        revision: 1,
        run: 1,
        evaluations: [],
      });
    });
    const contractDef: StrategyContract = {
      contractId: randomUUID(),
      ledgerPath: contractDbPath,
      accountFingerprint: fp,
      strategyId: 'strat-contract',
      revision: 1,
      code: '069500',
      fast: 5,
      slow: 20,
      qty: 1,
      startsAt: `${DAY2_ISO}T09:00:00+09:00`,
      endsAt: `${DAY2_ISO}T15:20:00+09:00`,
      maxOrderAmount: 500_000,
      maxAttempts: 5,
      maxTotalAmount: 2_000_000,
      sellPolicy: 'deny',
    };
    const contractBroker = new PaperBroker(contractStore, h.kis, undefined, contractDef);
    contractBroker.setRealtimeGuard(() => () => {}, () => TEST_NOW_MS);
    contractStore.setPositionOwnerQty(fp, '005930', 'probation', 1, TEST_NOW_ISO);

    await assert.rejects(
      () =>
        contractBroker.submit(
          { requestId: randomUUID(), code: '069500', side: 'buy', qty: 1, price: 40_000 },
          () => {},
          { id: 'strat-contract', revision: 1, event: 'bar-1', signal: 'buy' },
        ),
      (err: unknown) => err instanceof KisNotSent && /probation/.test(err.message),
    );
    contractStore.close();

    // 4) 반면 운영자 수동 매수(!isAutomatedOrder)와 기존 autopilot 보유분(2주) 보호매도는 정상 허용!
    const manualBuy = await h.broker.submit({
      requestId: randomUUID(),
      code: '069500',
      side: 'buy',
      qty: 1,
      price: 40_000,
    });
    assert.equal(manualBuy.status, 'accepted');

    const { revision, policy } = h.store.updateAutopilotPolicy(1, { executionMode: 'live_paper' });
    const protSell = await h.broker.submit(
      {
        requestId: randomUUID(),
        code: '005930',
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
        account: fp,
        day: DAY2_ISO,
        signalKey: 'm2-prot-sell-allowed',
        intent: 'protective_exit',
        assetKind: 'stock',
        policy,
        expectedPolicyRevision: revision,
      },
    );
    assert.equal(protSell.status, 'accepted');
  } finally {
    h.store.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('12. [R2 m3·n4] pending_match 단일 경로 해소의 교차 계좌·교차 조직 오삭제 방지 및 resolveLocalLinkedBrokerOrderMap 조직 구분 보존 + 레거시 무조직 폴백', () => {
  const h = createPhase1bHarness();
  const fpA = h.kis.accountFingerprint();
  const fpB = 'b'.repeat(64);

  try {
    // 1) 동일 (tradeDate, brokerId='5500')에 대해 계좌 A(조직 01234), 계좌 A(타 조직 05678), 계좌 B(조직 01234) 3개의 pending_match 행 생성
    const baseRow = {
      brokerId: '0005500',
      date: DAY2_YMD,
      code: '005930',
      name: '삼성전자',
      side: 'buy' as const,
      qty: 2,
      price: 70_000,
      filled: 0,
      remaining: 2,
      cancelled: false,
    };
    h.store.upsertForeignOrderObservationInTx({
      accountFingerprint: fpA,
      row: { ...baseRow, organization: '01234' },
      pendingMatch: true,
      observedAt: TEST_NOW_ISO,
    });
    h.store.upsertForeignOrderObservationInTx({
      accountFingerprint: fpA,
      row: { ...baseRow, organization: '05678' },
      pendingMatch: true,
      observedAt: TEST_NOW_ISO,
    });
    h.store.upsertForeignOrderObservationInTx({
      accountFingerprint: fpB,
      row: { ...baseRow, organization: '01234' },
      pendingMatch: true,
      observedAt: TEST_NOW_ISO,
    });

    // savePaper 단독 호출(organization 미포함 포함)로는 어떤 계좌의 pending_match도 무분별하게 삭제되면 안 됨!
    h.store.savePaper({
      requestId: randomUUID(),
      code: '005930',
      side: 'buy',
      qty: 2,
      price: 70_000,
      createdAt: TEST_NOW_ISO,
      tradeDate: DAY2_YMD,
      status: 'accepted',
      filled: 0,
      remaining: 2,
      brokerId: '0005500',
      message: '접수',
    });
    assert.equal(h.store.foreignOrders(fpA).length, 2, 'savePaper 내 무계좌 DELETE 제거 확인');
    assert.equal(h.store.foreignOrders(fpB).length, 1, '타 계좌 pending_match 보존 확인');

    // 단일 경로 resolvePendingForeignOrderMatchInTx(fpA, DAY2_YMD, '01234', '0005500') 호출 시 오직 해당 1건만 삭제!
    const deletedCount = h.store.resolvePendingForeignOrderMatchInTx({
      accountFingerprint: fpA,
      tradeDate: DAY2_YMD,
      organization: '01234',
      brokerId: '0005500',
    });
    assert.equal(deletedCount, 1);
    assert.equal(h.store.foreignOrders(fpA).length, 1);
    assert.equal(h.store.foreignOrders(fpA)[0]!.organization, '5678', '타 조직(05678) 행은 보존되어야 한다');
    assert.equal(h.store.foreignOrders(fpB).length, 1, '타 계좌(fpB) 행은 100% 보존되어야 한다');

    // 2) n4: resolveLocalLinkedBrokerOrderMap 조직 구분 보존 및 레거시 무조직 폴백 검증
    const localWithOrg = {
      requestId: 'req-org-1234',
      code: '005930',
      side: 'buy' as const,
      qty: 3,
      price: 70_000,
      createdAt: TEST_NOW_ISO,
      tradeDate: DAY2_YMD,
      status: 'accepted' as const,
      filled: 0,
      remaining: 3,
      brokerId: '0001001',
      organization: '01234',
      message: '정상',
    };
    const legacyLocalNoOrg = {
      requestId: 'req-legacy-no-org',
      code: '069500',
      side: 'buy' as const,
      qty: 2,
      price: 40_000,
      createdAt: TEST_NOW_ISO,
      tradeDate: DAY2_YMD,
      status: 'accepted' as const,
      filled: 0,
      remaining: 2,
      brokerId: '0002001',
      message: '레거시 무조직',
    };
    const linked = resolveLocalLinkedBrokerOrderMap(
      [localWithOrg, legacyLocalNoOrg],
      [
        // 동일 조직(01234) 정정 주문 -> 귀속되어야 함
        { ...baseRow, code: '005930', brokerId: '0001002', originalBrokerId: '0001001', organization: '01234' },
        // 다른 조직(09999)에서 우연히 orgn_odno='0001001'인 외부 주문 -> 귀속되면 안 됨!
        { ...baseRow, code: '005930', brokerId: '0001003', originalBrokerId: '0001001', organization: '09999' },
        // 조직 미기록 레거시 로컬 주문의 정정 하위 행 -> 폴백으로 정상 귀속되어야 함
        { ...baseRow, code: '069500', brokerId: '0002002', originalBrokerId: '0002001', organization: '01234' },
      ],
    );
    assert.equal(linked.get(`${DAY2_YMD}:1234:1002`)?.requestId, 'req-org-1234');
    assert.equal(
      linked.has(`${DAY2_YMD}:9999:1003`),
      false,
      '조직이 다른 브로커 정정 행은 타 조직 로컬 원주문에 오귀속되면 안 된다',
    );
    assert.equal(
      linked.get(`${DAY2_YMD}:1234:2002`)?.requestId,
      'req-legacy-no-org',
      '조직 누락 레거시 로컬 주문은 폴백으로 호환 유지되어야 한다',
    );
  } finally {
    h.store.close();
  }
});

test('13. [R2 m4] 자동 만료 불가 과거 거래일 종결 행(unacknowledged & cum_filled_qty > 0 & remaining_qty === 0)만 존재할 때 refresh에서 과거일 dailyOrders 호출이 0건이다', async () => {
  const day1Ms = Date.parse('2026-12-03T06:00:00.000Z');
  const h = createPhase1bHarness({ initialNowMs: day1Ms });
  const fp = h.kis.accountFingerprint();

  try {
    h.state.rows = [
      {
        odno: '0008301',
        ord_gno_brno: '01234',
        ord_dt: DAY1_YMD,
        ord_tmd: '142000',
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
      },
    ];
    h.state.positions = [
      {
        pdno: '005930',
        prdt_name: '삼성전자',
        hldg_qty: '2',
        ord_psbl_qty: '2',
        pchs_avg_pric: '70000',
        prpr: '70000',
      },
    ];

    await h.broker.refresh(true);
    const fo = h.store.foreignOrders(fp)[0]!;
    assert.equal(fo.status, 'unacknowledged');
    assert.equal(fo.cumFilledQty, 2);
    assert.equal(fo.remainingQty, 0);

    // 익일(DAY2) 전환 후 priorForeignOrderDatesNeedingCheck가 빈 배열을 반환하고 과거일 조회가 0건인지 검증
    h.setNow(TEST_NOW_MS);
    assert.deepEqual(h.store.priorForeignOrderDatesNeedingCheck(fp, DAY2_YMD), []);

    h.state.queriedDailyRanges.length = 0;
    await h.broker.refresh(true);
    await h.broker.refresh(true);

    const priorDayQueries = h.state.queriedDailyRanges.filter(
      (q) => q.start === DAY1_YMD || q.end === DAY1_YMD,
    );
    assert.equal(
      priorDayQueries.length,
      0,
      '자동 만료 및 추가 체결이 불가능한 과거 종결 행에 대해 과거일 dailyOrders 반복 조회가 0건이어야 한다',
    );
    assert.equal(h.store.hasUnacknowledgedForeignOrders(fp), true, '매수 차단은 그대로 유지되어야 한다');
  } finally {
    h.store.close();
  }
});

test('14. [R2 m5] 당일 매도 반영 직후 SUM(owners) > brokerHeldQty 모순이 기반영 매도 이중 차감으로 가려지지 않고 즉시 탐지된다', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(TEST_NOW_ISO) });
  const h = createPhase1bHarness();
  const fp = h.kis.accountFingerprint();
  // PaperAutopilot 잔고 옵저버 연결(수동 보유 종목도 position_owners 동기화)
  h.broker.setAutopilotBalanceObserver((conn, orders, meta, contradicted) => {
    if (conn.balance) {
      h.store.reconcileDisarmedAutopilotPositions(
        fp,
        conn.balance.positions,
        TEST_NOW_ISO,
        orders,
        meta,
        contradicted,
      );
    }
  });

  try {
    // 1) 초기 10주 보유(manual = 10주) 동기화
    h.state.positions = [
      {
        pdno: '005930',
        prdt_name: '삼성전자',
        hldg_qty: '10',
        ord_psbl_qty: '10',
        pchs_avg_pric: '70000',
        prpr: '70000',
      },
    ];
    await h.broker.refresh(true);
    assert.equal(h.store.symbolPositionOwners(fp, '005930').total, 10);

    // 2) 당일 오전 외부 매도 4주 체결(#0008401) -> 실보유 6주로 감소 -> 1차 대조 시 모순 없이 total=6 반영 및 매도 커서(4주) 기록!
    h.state.rows = [
      {
        odno: '0008401',
        ord_gno_brno: '01234',
        ord_dt: DAY2_YMD,
        ord_tmd: '100000',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '01',
        ord_qty: '6',
        ord_unpr: '70000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '4',
        tot_ccld_amt: '280000',
        rmn_qty: '2',
        cncl_yn: 'N',
      },
    ];
    h.state.positions[0]!.hldg_qty = '6';
    h.state.positions[0]!.ord_psbl_qty = '4';

    await h.broker.refresh(true);
    assert.equal(h.store.isExecutionContradictionBuyHalted(fp), false);
    assert.equal(h.store.symbolPositionOwners(fp, '005930').total, 6);

    // 3) 정상 증분 매도 확인: 같은 주문(#0008401)에서 2주가 추가 체결(4 -> 6주)되어 실보유가 4주가 되면 미반영 증분(2주)만 정확히 차감되어 정상 통과!
    h.state.rows[0]!.tot_ccld_qty = '6';
    h.state.rows[0]!.tot_ccld_amt = '420000';
    h.state.rows[0]!.rmn_qty = '0';
    h.state.positions[0]!.hldg_qty = '4';
    h.state.positions[0]!.ord_psbl_qty = '4';

    await h.broker.refresh(true);
    assert.equal(h.store.isExecutionContradictionBuyHalted(fp), false);
    assert.equal(h.store.symbolPositionOwners(fp, '005930').total, 4);

    // 4) 핵심 회귀(m5): 이미 당일 6주 매도가 모두 반영된 직후(owners.total = 4), 추가 매도 체결은 0건인데 브로커 실보유가 3주로 감소!
    // 만약 당일 매도(6주)를 이중 차감하면 4 - 6 = -2 <= 3이 되어 모순을 놓치겠지만, 커서 기반 미반영 매도는 0주이므로 4 - 0 > 3 모순을 즉시 탐지해야 함!
    h.state.positions[0]!.hldg_qty = '3';
    h.state.positions[0]!.ord_psbl_qty = '3';

    await h.broker.refresh(true);
    assert.equal(
      h.store.isExecutionContradictionBuyHalted(fp),
      true,
      '당일 기반영 매도가 이중 차감되지 않아 SUM(owners)=4 > held=3 모순이 즉시 탐지되어야 한다',
    );
    assert.match(
      h.store.executionContradictionBuyHalt(fp)?.reason ?? '',
      /포지션 소유자 합계 초과\(005930\)/,
    );
  } finally {
    h.store.close();
  }
});

test('15. [R2 n2·n3] clearExecutionBuyHalt 타 계좌 레거시 NULL 가드 비삭제 격리, acknowledge 감사 before=unacknowledged 기록, pending_match->unacknowledged 승격과 재잠금 분리', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(TEST_NOW_ISO) });
  const h = createPhase1bHarness();
  const fpA = h.kis.accountFingerprint();

  try {
    // 1) n2: 타 계좌의 레거시(account_fingerprint IS NULL) paper_contradiction_guard 행 주입 후 fpA 잠금 해제 시 보존되는지 검증
    const rawDb = (h.store as unknown as { db: DatabaseSync }).db;
    rawDb
      .prepare(
        'INSERT INTO paper_contradiction_guard (request_id, signature, updated_at, account_fingerprint) VALUES (?, ?, ?, NULL)',
      )
      .run('other-account-legacy-req', '["legacy_sig"]', TEST_NOW_ISO);

    h.store.latchExecutionContradictionBuyHaltInTx({
      accountFingerprint: fpA,
      reason: '계좌 A 모순 잠금',
      tradeDate: DAY2_YMD,
      brokerId: '9999',
      requestId: 'fpA-own-req',
      nowIso: TEST_NOW_ISO,
    });
    rawDb
      .prepare(
        'INSERT INTO paper_contradiction_guard (request_id, signature, updated_at, account_fingerprint) VALUES (?, ?, ?, NULL)',
      )
      .run('fpA-own-req', '["fpA_legacy_sig"]', TEST_NOW_ISO);

    const cleared = await h.broker.clearExecutionBuyHalt({ reason: '계좌 A 단독 해제' });
    assert.equal(cleared.cleared, true);

    const otherGuardStillExists = rawDb
      .prepare('SELECT 1 FROM paper_contradiction_guard WHERE request_id = ?')
      .get('other-account-legacy-req');
    const ownLegacyGuardDeleted = rawDb
      .prepare('SELECT 1 FROM paper_contradiction_guard WHERE request_id = ?')
      .get('fpA-own-req');
    assert.ok(otherGuardStillExists, '타 계좌의 레거시 NULL 서명 가드는 삭제되면 안 된다');
    assert.equal(ownLegacyGuardDeleted, undefined, '현재 계좌 잠금의 requestId 가드는 정상 초기화되어야 한다');

    // 2) n3: pending_match -> unacknowledged 승격 이벤트가 재잠금(relocked)과 명확히 분리되고, acknowledge 감사 before='unacknowledged'가 기록되는지 검증
    const tempUnknown = randomUUID();
    h.store.savePaper({
      requestId: tempUnknown,
      code: '005930',
      side: 'buy',
      qty: 2,
      price: 70_000,
      createdAt: TEST_NOW_ISO,
      tradeDate: DAY2_YMD,
      status: 'unknown',
      filled: 0,
      remaining: 2,
      message: '일시 불명',
    });
    h.state.rows = [
      {
        odno: '0008501',
        ord_gno_brno: '01234',
        ord_dt: DAY2_YMD,
        ord_tmd: '100505',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02',
        ord_qty: '2',
        ord_unpr: '70000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        tot_ccld_amt: '70000',
        rmn_qty: '1',
        cncl_yn: 'N',
      },
    ];
    await h.broker.refresh(true);
    assert.equal(h.store.foreignOrders(fpA)[0]!.status, 'pending_match');

    // 로컬 unknown 주문이 미전송 거부(다른 원인으로 정리)되어 더 이상 겹치지 않게 되면 다음 대조에서 pending_match -> unacknowledged 승격!
    h.store.savePaper({
      requestId: tempUnknown,
      code: '005930',
      side: 'buy',
      qty: 2,
      price: 70_000,
      createdAt: TEST_NOW_ISO,
      tradeDate: DAY2_YMD,
      status: 'rejected',
      notSent: true,
      filled: 0,
      remaining: 0,
      message: '미전송 종결',
    });
    await h.broker.refresh(true);

    const promotedFo = h.store.foreignOrders(fpA)[0]!;
    assert.equal(promotedFo.status, 'unacknowledged');
    assert.equal(
      h.store.events().some((e) => e.title === '유예 외부 브로커 주문 미확인 확정'),
      true,
      'pending_match 승격은 재잠금(추가 체결)이 아닌 유예 미확인 확정 제목으로 기록되어야 한다',
    );
    assert.equal(
      h.store.events().some((e) => e.title.includes('추가 체결 감지(재잠금)')),
      false,
    );

    const promoteAudit = h.store
      .paperAudit(promotedFo.id)
      .find((a) => a.action === 'foreign_order');
    assert.equal(promoteAudit?.before, 'pending_match');

    // 개별 확인 해제 시 before === 'unacknowledged' 기록 및 감사 타임라인 파서 호환 검증
    await h.broker.acknowledgeForeignOrders({
      ids: [promotedFo.id],
      snapshotDigest: h.store.foreignOrdersDigest(fpA),
      reason: '유예 승격 외부 주문 수동 확인',
    });
    const rawAudits = h.store.paperAudit(promotedFo.id);
    const ackAudit = rawAudits.find((a) => a.action === 'foreign-order-acknowledge');
    assert.equal(ackAudit?.before, 'unacknowledged');

    const projected = projectAuditTimeline(rawAudits, promotedFo.id);
    const uiParsed = parseAuditTimelineStrict(projected);
    assert.equal(uiParsed.ok, true);
    if (uiParsed.ok) {
      const ackUi = uiParsed.entries.find((e) => e.action === 'foreign-order-acknowledge');
      assert.equal(ackUi?.beforeLabel, '미확인 외부 주문');
    }
  } finally {
    h.store.close();
  }
});

test('16. [R3 MJ-1] 잔고·주문 조회 간 경합(회차 N held=100·sell=30 -> 회차 N+1 held=70·sell=30, 완전 청산 noPos, 동시 매수·매도, 오염 탐지 및 수동 해제 복구) 전 시나리오 무오탐·무고착 검증', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(TEST_NOW_ISO) });
  const h = createPhase1bHarness({ initialNowMs: TEST_NOW_MS });
  const fp = h.kis.accountFingerprint();
  h.broker.setAutopilotBalanceObserver((conn, orders, meta, contradicted) => {
    if (conn.balance) {
      h.store.reconcileDisarmedAutopilotPositions(
        fp,
        conn.balance.positions,
        new Date(TEST_NOW_MS).toISOString(),
        orders,
        meta,
        contradicted,
      );
    }
  });

  try {
    // === 시나리오 1 (Opus 5.5 재현): 회차 N(held=100, 매도 30 체결 행이 주문 목록에 먼저 포함) -> 회차 N+1(held=70, 동일 매도 30 행) ===
    h.state.positions = [
      {
        pdno: '005930',
        prdt_name: '삼성전자',
        hldg_qty: '100',
        ord_psbl_qty: '100',
        pchs_avg_pric: '70000',
        prpr: '70000',
      },
    ];
    h.store.replaceAutopilotPositions(
      fp,
      [
        {
          code: '005930',
          name: '삼성전자',
          kind: 'stock',
          qty: 100,
          sellableQty: 100,
          averagePrice: 70_000,
          currentPrice: 70_000,
          highestPrice: 70_000,
          atrValue: 1_000,
          stopLossPrice: 67_550,
          chandelierStopPrice: null,
          effectiveStopPrice: 67_550,
          takeProfitPrice: 75_600,
          distanceToStopPct: 3.6,
          entryDay: DAY1_ISO,
          carriedOver: true,
          managedByAutopilot: true,
          managedQty: 60,
          updatedAt: TEST_NOW_ISO,
        },
      ],
      {
        trackingByCode: new Map([
          ['005930', { managedQty: 60, sellFills: {}, apBuyFills: { 'seed-ap-60': 60 } }],
        ]),
      },
    );
    await h.broker.refresh(true);
    assert.equal(h.store.symbolPositionOwners(fp, '005930').total, 100);

    // 회차 N: balance() 시점에는 잔고가 아직 100주인데, 직후 dailyOrders()에는 매도 30주 체결(#0009001)이 이미 잡힘!
    h.state.rows = [
      {
        odno: '0009001',
        ord_gno_brno: '01234',
        ord_dt: DAY2_YMD,
        ord_tmd: '101000',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '01',
        ord_qty: '30',
        ord_unpr: '70000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '30',
        tot_ccld_amt: '2100000',
        rmn_qty: '0',
        cncl_yn: 'N',
      },
    ];
    await h.broker.refresh(true);
    assert.equal(h.store.isExecutionContradictionBuyHalted(fp), false, '경합 회차 N에서 모순 잠금이 없어야 한다');
    assert.equal(h.store.symbolPositionOwners(fp, '005930').total, 100, '회차 N에서는 브로커 잔고(100주)와 일치');

    const rawDb = (h.store as unknown as { db: DatabaseSync }).db;
    const cursorAfterRoundN = JSON.parse(
      String(
        (
          rawDb
            .prepare('SELECT sell_fills_json FROM position_owner_sync_cursors WHERE account_fingerprint = ? AND code = ?')
            .get(fp, '005930') as { sell_fills_json: string }
        ).sell_fills_json,
      ),
    ) as Record<string, number>;
    assert.equal(
      Object.keys(cursorAfterRoundN).length,
      0,
      '회차 N에서는 잔고가 아직 100주이므로 미반영 매도 30주가 커서에 앞질러 기록되면 안 된다',
    );

    // 회차 N+1: 이제 브로커 잔고가 70주로 내려오고 dailyOrders()에는 동일한 매도 30주 행이 조회됨!
    h.state.positions[0]!.hldg_qty = '70';
    h.state.positions[0]!.ord_psbl_qty = '70';
    await h.broker.refresh(true);
    assert.equal(
      h.store.isExecutionContradictionBuyHalted(fp),
      false,
      '회차 N+1에서 POSITION_OWNER_SUM_EXCEEDS_HELD 오탐이 0건이어야 한다',
    );
    assert.equal(
      h.store.symbolPositionOwners(fp, '005930').total,
      70,
      '회차 N+1에서 owners 합계가 70주로 정상 동기화되어야 한다',
    );
    const cursorAfterRoundNPlus1 = JSON.parse(
      String(
        (
          rawDb
            .prepare('SELECT sell_fills_json FROM position_owner_sync_cursors WHERE account_fingerprint = ? AND code = ?')
            .get(fp, '005930') as { sell_fills_json: string }
        ).sell_fills_json,
      ),
    ) as Record<string, number>;
    assert.equal(
      cursorAfterRoundNPlus1['b:20261204:1234:9001'],
      30,
      '회차 N+1에서 잔고 감소(100->70)가 확인된 직후 커서가 30으로 정상 전진해야 한다',
    );

    // === 시나리오 2 (완전 청산 noPos 경합): 회차 N(held=100, 매도 100 행) -> 회차 N+1(held=0 / noPos, 매도 100 행) ===
    h.state.positions.push({
      pdno: '000660',
      prdt_name: 'SK하이닉스',
      hldg_qty: '100',
      ord_psbl_qty: '100',
      pchs_avg_pric: '100000',
      prpr: '100000',
    });
    await h.broker.refresh(true);
    assert.equal(h.store.symbolPositionOwners(fp, '000660').manual, 100);
    assert.equal(
      h.store.autopilotPositions(fp).some((p) => p.code === '000660'),
      false,
      '000660은 autopilot_positions가 없는 순수 noPos 종목이어야 한다',
    );

    // 경합 회차 N: 잔고는 100주이나 주문 목록에는 100주 전량 매도 체결(#0009002) 포함
    h.state.rows.push({
      odno: '0009002',
      ord_gno_brno: '01234',
      ord_dt: DAY2_YMD,
      ord_tmd: '102000',
      pdno: '000660',
      prdt_name: 'SK하이닉스',
      sll_buy_dvsn_cd: '01',
      ord_qty: '100',
      ord_unpr: '100000',
      ord_dvsn_cd: '00',
      tot_ccld_qty: '100',
      tot_ccld_amt: '10000000',
      rmn_qty: '0',
      cncl_yn: 'N',
    });
    await h.broker.refresh(true);
    assert.equal(h.store.isExecutionContradictionBuyHalted(fp), false);
    assert.equal(h.store.symbolPositionOwners(fp, '000660').total, 100);

    // 다음 회차 N+1: 000660 잔고 0주(완전 청산, positions에서 제거) + 동일 매도 100주 행
    h.state.positions = h.state.positions.filter((p) => p.pdno !== '000660');
    await h.broker.refresh(true);
    assert.equal(
      h.store.isExecutionContradictionBuyHalted(fp),
      false,
      '완전 청산 noPos 경합 회차 N+1에서도 오탐이 0건이어야 한다',
    );
    assert.equal(
      h.store.symbolPositionOwners(fp, '000660').hasRows,
      false,
      '완전 청산 후 000660의 position_owners 행이 깨끗이 정리되어야 한다',
    );
    assert.equal(
      rawDb
        .prepare('SELECT 1 FROM position_owner_sync_cursors WHERE account_fingerprint = ? AND code = ?')
        .get(fp, '000660'),
      undefined,
      '완전 청산 후 000660의 동기화 커서도 정리되어야 한다',
    );

    // === 시나리오 3 (동일 회차 매수 30 + 매도 30 동시 체결 일관 스냅샷): 순 잔고 변동 0이어도 매수·매도 커서 모두 30 전진 및 오염 탐지 유지 ===
    h.state.positions.push({
      pdno: '069500',
      prdt_name: 'KODEX 200',
      hldg_qty: '100',
      ord_psbl_qty: '100',
      pchs_avg_pric: '40000',
      prpr: '40000',
    });
    await h.broker.refresh(true);
    assert.equal(h.store.symbolPositionOwners(fp, '069500').total, 100);

    // 동일 회차에 매수 30주(#0009003) + 매도 30주(#0009004) 모두 체결되어 잔고가 그대로 100주인 일관 스냅샷!
    h.state.rows.push(
      {
        odno: '0009003',
        ord_gno_brno: '01234',
        ord_dt: DAY2_YMD,
        ord_tmd: '103000',
        pdno: '069500',
        prdt_name: 'KODEX 200',
        sll_buy_dvsn_cd: '02',
        ord_qty: '30',
        ord_unpr: '40000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '30',
        tot_ccld_amt: '1200000',
        rmn_qty: '0',
        cncl_yn: 'N',
      },
      {
        odno: '0009004',
        ord_gno_brno: '01234',
        ord_dt: DAY2_YMD,
        ord_tmd: '103100',
        pdno: '069500',
        prdt_name: 'KODEX 200',
        sll_buy_dvsn_cd: '01',
        ord_qty: '30',
        ord_unpr: '40000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '30',
        tot_ccld_amt: '1200000',
        rmn_qty: '0',
        cncl_yn: 'N',
      },
    );
    await h.broker.refresh(true);
    assert.equal(h.store.isExecutionContradictionBuyHalted(fp), false);
    const cursor069500 = rawDb
      .prepare('SELECT sell_fills_json, buy_fills_json FROM position_owner_sync_cursors WHERE account_fingerprint = ? AND code = ?')
      .get(fp, '069500') as { sell_fills_json: string; buy_fills_json: string };
    assert.equal(
      (JSON.parse(cursor069500.sell_fills_json) as Record<string, number>)['b:20261204:1234:9004'],
      30,
      '동일 회차 매수 30 + 매도 30 동시 체결 시 매도 커서도 30으로 정상 전진해야 한다',
    );
    assert.equal(
      (JSON.parse(cursor069500.buy_fills_json) as Record<string, number>)['b:20261204:1234:9003'],
      30,
      '동일 회차 매수 30 + 매도 30 동시 체결 시 매수 커서도 30으로 정상 전진해야 한다',
    );

    // === 시나리오 4 (m5 오염 탐지 유지 + clearExecutionBuyHalt 수동 해제 후 영구 고착 해소 확인) ===
    // 시나리오 1의 005930(현재 held=70, 매도 30 반영 완료)에서 owners를 100으로 강제 오염 주입!
    rawDb
      .prepare("UPDATE position_owners SET qty = 70 WHERE account_fingerprint = ? AND code = '005930' AND owner = 'manual'")
      .run(fp);
    // autopilot(30) + manual(70) = 100 > held(70) -> 추가 매도가 없으므로 이중 차감 없이 100% 탐지되어야 함!
    await h.broker.refresh(true);
    assert.equal(
      h.store.isExecutionContradictionBuyHalted(fp),
      true,
      '일관 스냅샷 반영 완료 직후 owners 오염(SUM=100 > held=70)은 이중 차감 없이 즉시 탐지되어야 한다',
    );
    assert.match(
      h.store.executionContradictionBuyHalt(fp)?.reason ?? '',
      /포지션 소유자 합계 초과\(005930\)/,
    );

    // 운영자가 사유를 확인하고 clearExecutionBuyHalt로 수동 해제하면 다음 refresh에서 브로커 실잔고(70)로 재앵커링되어 고착 없이 복구!
    const cleared = await h.broker.clearExecutionBuyHalt({
      reason: '포지션 소유자 불일치 원인 조사 및 실잔고 기준 복구 확인',
    });
    assert.equal(cleared.cleared, true);
    await h.broker.refresh(true);
    assert.equal(
      h.store.isExecutionContradictionBuyHalted(fp),
      false,
      'clearExecutionBuyHalt 수동 해제 후 다음 대조에서 영구 재잠금 고착이 발생하면 안 된다',
    );
    assert.equal(h.store.symbolPositionOwners(fp, '005930').total, 70);

    // === 시나리오 5 (저수준 store.syncPositionOwnersWithBalanceInTx + inspectPositionOwnerContradictionsInTx 직접 호출 경합 검증) ===
    const fpDirect = 'd'.repeat(64);
    const directSellRow = {
      brokerId: '9901',
      organization: '01234',
      date: DAY2_YMD,
      code: '005930',
      name: '삼성전자',
      side: 'sell' as const,
      qty: 40,
      price: 70_000,
      filled: 40,
      remaining: 0,
      cancelled: false,
    };
    h.store.runInImmediateTx(() => {
      h.store.syncPositionOwnersWithBalanceInTx({
        accountFingerprint: fpDirect,
        heldPositions: [{ code: '005930', qty: 100 }],
        brokerOrders: [],
        nowIso: TEST_NOW_ISO,
      });
    });
    // 회차 N: held=100, sell=40 경합
    h.store.runInImmediateTx(() => {
      const issuesN = h.store.inspectPositionOwnerContradictionsInTx({
        accountFingerprint: fpDirect,
        heldPositions: [{ code: '005930', qty: 100 }],
        brokerOrders: [directSellRow],
      });
      assert.equal(issuesN.length, 0);
      h.store.syncPositionOwnersWithBalanceInTx({
        accountFingerprint: fpDirect,
        heldPositions: [{ code: '005930', qty: 100 }],
        brokerOrders: [directSellRow],
        nowIso: TEST_NOW_ISO,
      });
    });
    // 회차 N+1: held=60 (부분 청산 noPos), sell=40
    h.store.runInImmediateTx(() => {
      const issuesN1 = h.store.inspectPositionOwnerContradictionsInTx({
        accountFingerprint: fpDirect,
        heldPositions: [{ code: '005930', qty: 60 }],
        brokerOrders: [directSellRow],
      });
      assert.equal(issuesN1.length, 0, '저수준 직접 호출 경로에서도 noPos 경합 오탐이 0건이어야 한다');
      h.store.syncPositionOwnersWithBalanceInTx({
        accountFingerprint: fpDirect,
        heldPositions: [{ code: '005930', qty: 60 }],
        brokerOrders: [directSellRow],
        nowIso: TEST_NOW_ISO,
      });
    });
    assert.equal(h.store.symbolPositionOwners(fpDirect, '005930').total, 60);
  } finally {
    h.store.close();
  }
});

test('17. [R3 m-a] 외부 매도 커서 기록 후 무브로커 호출(saveAutopilotPosition 틱 저장 · setPositionOwnerQty) 시에도 외부 매도 커서가 보존되고 이후 SUM > held 오염을 100% 탐지한다', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(TEST_NOW_ISO) });
  const h = createPhase1bHarness({ initialNowMs: TEST_NOW_MS });
  const fp = h.kis.accountFingerprint();
  h.broker.setAutopilotBalanceObserver((conn, orders, meta, contradicted) => {
    if (conn.balance) {
      h.store.reconcileDisarmedAutopilotPositions(
        fp,
        conn.balance.positions,
        new Date(TEST_NOW_MS).toISOString(),
        orders,
        meta,
        contradicted,
      );
    }
  });

  try {
    h.state.positions = [
      {
        pdno: '005930',
        prdt_name: '삼성전자',
        hldg_qty: '100',
        ord_psbl_qty: '100',
        pchs_avg_pric: '70000',
        prpr: '70000',
      },
    ];
    h.store.replaceAutopilotPositions(
      fp,
      [
        {
          code: '005930',
          name: '삼성전자',
          kind: 'stock',
          qty: 100,
          sellableQty: 100,
          averagePrice: 70_000,
          currentPrice: 70_000,
          highestPrice: 70_000,
          atrValue: 1_000,
          stopLossPrice: 67_550,
          chandelierStopPrice: null,
          effectiveStopPrice: 67_550,
          takeProfitPrice: 75_600,
          distanceToStopPct: 3.6,
          entryDay: DAY2_ISO,
          carriedOver: false,
          managedByAutopilot: true,
          managedQty: 80,
          updatedAt: TEST_NOW_ISO,
        },
      ],
      {
        trackingByCode: new Map([
          ['005930', { managedQty: 80, sellFills: {}, apBuyFills: { 'ap-init': 80 } }],
        ]),
      },
    );
    await h.broker.refresh(true);

    // 외부 매도 30주(#0009101) 체결 및 잔고 70주 수렴 -> 외부 매도 키 b:20261204:1234:9101 = 30 커서 기록
    h.state.rows = [
      {
        odno: '0009101',
        ord_gno_brno: '01234',
        ord_dt: DAY2_YMD,
        ord_tmd: '104000',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '01',
        ord_qty: '30',
        ord_unpr: '70000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '30',
        tot_ccld_amt: '2100000',
        rmn_qty: '0',
        cncl_yn: 'N',
      },
    ];
    h.state.positions[0]!.hldg_qty = '70';
    h.state.positions[0]!.ord_psbl_qty = '70';
    await h.broker.refresh(true);
    assert.equal(h.store.isExecutionContradictionBuyHalted(fp), false);
    assert.equal(h.store.symbolPositionOwners(fp, '005930').total, 70);

    // 실시간 WS 틱 저장 시뮬레이션: brokerOrders 인자 없이 saveAutopilotPosition 호출!
    const currentPos = h.store.autopilotPositions(fp).find((p) => p.code === '005930')!;
    h.store.saveAutopilotPosition(fp, {
      ...currentPos,
      currentPrice: 71_500,
      highestPrice: 71_500,
      chandelierStopPrice: 69_000,
      effectiveStopPrice: 69_000,
      updatedAt: '2026-12-04T01:45:00.000Z',
    });
    // setPositionOwnerQty 무브로커 호출 시뮬레이션도 병행
    const curManual = h.store.positionOwnerQty(fp, '005930', 'manual');
    h.store.setPositionOwnerQty(fp, '005930', 'manual', curManual, '2026-12-04T01:45:01.000Z');

    const rawDb = (h.store as unknown as { db: DatabaseSync }).db;
    const preservedCursor = JSON.parse(
      String(
        (
          rawDb
            .prepare('SELECT sell_fills_json FROM position_owner_sync_cursors WHERE account_fingerprint = ? AND code = ?')
            .get(fp, '005930') as { sell_fills_json: string }
        ).sell_fills_json,
      ),
    ) as Record<string, number>;
    assert.equal(
      preservedCursor['b:20261204:1234:9101'],
      30,
      'saveAutopilotPosition / setPositionOwnerQty 무브로커 호출 후에도 외부 매도 커서 키가 그대로 보존되어야 한다',
    );

    // 이제 브로커 실보유가 설명 없이 60주로 감소(SUM(owners)=70 > held=60)했을 때,
    // 보존된 외부 매도 커서 덕분에 30주 재차감(70 - 30 = 40 <= 60 미탐)이 일어나지 않고 즉시 모순이 탐지되어야 함!
    h.state.positions[0]!.hldg_qty = '60';
    h.state.positions[0]!.ord_psbl_qty = '60';
    await h.broker.refresh(true);
    assert.equal(
      h.store.isExecutionContradictionBuyHalted(fp),
      true,
      '틱 저장 이후에도 외부 매도 커서가 보존되어 SUM(70) > held(60) 오염을 이중 차감 없이 탐지해야 한다',
    );
  } finally {
    h.store.close();
  }
});

test('18. [R3 m-b] 과거 거래일 rem > 0 행(acknowledged · unacknowledged cum>0 · unacknowledged cum===0)의 무한 반복 dailyOrders 조회 방지 및 cum===0·rem===0 자동 만료 유지', async () => {
  const day1Ms = Date.parse('2026-12-03T06:00:00.000Z');
  const h = createPhase1bHarness({ initialNowMs: day1Ms });
  const fp = h.kis.accountFingerprint();

  try {
    // 1) 과거 거래일(DAY1)에 두 종류의 rem > 0 행 준비:
    // - #0009201: acknowledged · cum === 0 · rem === 2
    // - #0009202: unacknowledged · cum === 1 · rem === 2
    h.state.rows = [
      {
        odno: '0009201',
        ord_gno_brno: '01234',
        ord_dt: DAY1_YMD,
        ord_tmd: '140000',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02',
        ord_qty: '2',
        ord_unpr: '70000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '0',
        tot_ccld_amt: '0',
        rmn_qty: '2',
        cncl_yn: 'N',
      },
      {
        odno: '0009202',
        ord_gno_brno: '01234',
        ord_dt: DAY1_YMD,
        ord_tmd: '141000',
        pdno: '069500',
        prdt_name: 'KODEX 200',
        sll_buy_dvsn_cd: '02',
        ord_qty: '3',
        ord_unpr: '40000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        tot_ccld_amt: '40000',
        rmn_qty: '2',
        cncl_yn: 'N',
      },
    ];
    h.state.positions = [
      {
        pdno: '069500',
        prdt_name: 'KODEX 200',
        hldg_qty: '1',
        ord_psbl_qty: '1',
        pchs_avg_pric: '40000',
        prpr: '40000',
      },
    ];
    await h.broker.refresh(true);
    const fo9201 = h.store.foreignOrders(fp).find((r) => r.brokerId === '9201')!;
    await h.broker.acknowledgeForeignOrders({
      ids: [fo9201.id],
      snapshotDigest: h.store.foreignOrdersDigest(fp),
      reason: '전일 미체결 외부 주문 확인 완료',
    });

    // 익일(DAY2) 전환: acknowledged·rem>0 행(#9201)과 unacknowledged·cum>0·rem>0 행(#9202) 모두 과거일 dailyOrders 호출이 0건이어야 함!
    h.setNow(TEST_NOW_MS);
    assert.deepEqual(
      h.store.priorForeignOrderDatesNeedingCheck(fp, DAY2_YMD),
      [],
      '과거 거래일 acknowledged(rem>0) 및 unacknowledged(cum>0, rem>0) 행은 과거일 재조회 대상에서 제외되어야 한다',
    );
    h.state.queriedDailyRanges.length = 0;
    await h.broker.refresh(true);
    const priorQueriesCase12 = h.state.queriedDailyRanges.filter(
      (q) => q.start === DAY1_YMD || q.end === DAY1_YMD,
    );
    assert.equal(priorQueriesCase12.length, 0, '과거일 dailyOrders 호출이 0건이어야 한다');
    assert.equal(
      h.store.hasUnacknowledgedForeignOrders(fp),
      true,
      '#9202(unacknowledged·cum>0·rem>0)에 의한 매수 차단은 그대로 유지되어야 한다',
    );

    // 2) 과거 거래일(DAY1)에 unacknowledged · cum === 0 인 두 행 추가 테스트:
    // - #0009203: cum === 0 · rem === 3 (KIS 과거일 응답에서도 만료 주문 rmn_qty=3이 그대로 남은 경우)
    // - #0009204: cum === 0 · rem === 0 (정상 만료/취소 행 -> expired_zero_fill 자동 만료 대상)
    const day1Iso = '2026-12-03T06:30:00.000Z';
    h.state.rows.push(
      {
        odno: '0009203',
        ord_gno_brno: '01234',
        ord_dt: DAY1_YMD,
        ord_tmd: '150000',
        pdno: '000660',
        prdt_name: 'SK하이닉스',
        sll_buy_dvsn_cd: '02',
        ord_qty: '3',
        ord_unpr: '100000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '0',
        tot_ccld_amt: '0',
        rmn_qty: '3',
        cncl_yn: 'N',
      },
      {
        odno: '0009204',
        ord_gno_brno: '01234',
        ord_dt: DAY1_YMD,
        ord_tmd: '150500',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02',
        ord_qty: '1',
        ord_unpr: '68000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '0',
        tot_ccld_amt: '0',
        cncl_cfrm_qty: '1',
        rmn_qty: '0',
        cncl_yn: 'Y',
      },
    );
    h.store.runInImmediateTx(() => {
      h.store.upsertForeignOrderObservationInTx({
        accountFingerprint: fp,
        row: {
          brokerId: '9203',
          organization: '01234',
          code: '000660',
          name: 'SK하이닉스',
          side: 'buy',
          qty: 3,
          price: 100_000,
          filled: 0,
          remaining: 3,
          cancelled: false,
          date: DAY1_YMD,
        },
        pendingMatch: false,
        observedAt: day1Iso,
      });
      h.store.upsertForeignOrderObservationInTx({
        accountFingerprint: fp,
        row: {
          brokerId: '9204',
          organization: '01234',
          code: '005930',
          name: '삼성전자',
          side: 'buy',
          qty: 1,
          price: 68_000,
          filled: 0,
          remaining: 0,
          cancelled: true,
          date: DAY1_YMD,
        },
        pendingMatch: false,
        observedAt: day1Iso,
      });
    });

    assert.deepEqual(
      h.store.priorForeignOrderDatesNeedingCheck(fp, DAY2_YMD),
      [DAY1_YMD],
      '초기에는 미검증 0체결 과거 행(#9203, #9204) 확인을 위해 DAY1이 1회 포함되어야 한다',
    );

    // 1회 과거일 완전 조회 실행!
    h.state.queriedDailyRanges.length = 0;
    await h.broker.refresh(true);
    const firstCheckPriorQueries = h.state.queriedDailyRanges.filter(
      (q) => q.start === DAY1_YMD && q.end === DAY1_YMD,
    );
    assert.equal(firstCheckPriorQueries.length, 1, '최초 1회 과거일 dailyOrders 조회가 수행되어야 한다');

    const fo9203After = h.store.foreignOrders(fp).find((r) => r.brokerId === '9203')!;
    const fo9204After = h.store.foreignOrders(fp).find((r) => r.brokerId === '9204')!;
    assert.equal(
      fo9203After.status,
      'unacknowledged',
      'KIS 응답에 rem > 0이 남은 #9203은 보수적으로 unacknowledged 상태를 유지해야 한다',
    );
    assert.equal(
      fo9204After.status,
      'expired_zero_fill',
      'cum === 0 && rem === 0이 확인된 #9204는 기존대로 expired_zero_fill로 자동 만료되어야 한다',
    );

    // 이후 반복 refresh에서는 #9203에 prior_date_verified_on이 기록되어 과거일 dailyOrders 호출이 0건이어야 함!
    assert.deepEqual(
      h.store.priorForeignOrderDatesNeedingCheck(fp, DAY2_YMD),
      [],
      '1회 과거일 완전 조회 확인 후에는 #9203이 점검 집합에서 제외되어야 한다',
    );
    h.state.queriedDailyRanges.length = 0;
    h.state.failPriorDayQueriesOnly = true; // 설령 과거일 API가 장애 상태여도 호출 자체가 없으므로 영향 0!
    await h.broker.refresh(true);
    await h.broker.refresh(true);
    const repeatedPriorQueries = h.state.queriedDailyRanges.filter(
      (q) => q.start === DAY1_YMD || q.end === DAY1_YMD,
    );
    assert.equal(
      repeatedPriorQueries.length,
      0,
      '1회 검증 완료 후 반복 refresh에서 과거일 dailyOrders 호출이 0건이어야 한다',
    );

    // 운영자가 남은 미확인 행(#9202, #9203)을 acknowledge하면 과거일 장애(failPriorDayQueriesOnly=true)와 무관하게 자동 매수가 정상 통과!
    const fo9202 = h.store.foreignOrders(fp).find((r) => r.brokerId === '9202')!;
    await h.broker.acknowledgeForeignOrders({
      ids: [fo9202.id, fo9203After.id],
      snapshotDigest: h.store.foreignOrdersDigest(fp),
      reason: '과거 미확인 주문 일괄 검토 후 개별 ID 지정 확인',
    });
    assert.equal(h.store.hasUnacknowledgedForeignOrders(fp), false);
  } finally {
    h.store.close();
  }
});
