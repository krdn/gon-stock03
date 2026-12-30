import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { test, type TestContext } from 'node:test';
import { isKrxTradingDay, krxTradingDates } from '../shared/krx-calendar.ts';
import type { StoredBar } from '../shared/market-data.ts';
import {
  AUTOPILOT_WS_INITIAL_RECONNECT_MAX_MS,
  AUTOPILOT_WS_INITIAL_RECONNECT_MS,
  AUTOPILOT_WS_INITIAL_YIELD_MAX_MS,
  AUTOPILOT_WS_YIELD_QUOTE_FRESH_MS,
  AUTOPILOT_WS_YIELD_STOP_BUFFER_PCT,
} from '../shared/paper-autopilot.ts';
import {
  PaperAutopilot,
  computeWsInitialReconnectDelayMs,
} from '../server/autopilot/service.ts';
import { KisClient, KisFailure } from '../server/kis.ts';
import { MarketData } from '../server/market-data.ts';
import { MarketDataSync } from '../server/market-sync.ts';
import type { P0AlertNotifier } from '../server/notifier.ts';
import { PaperBroker } from '../server/paper.ts';
import { Realtime, assertPaperKisWsEndpoint, type SocketFactory } from '../server/realtime.ts';
import { Store } from '../server/store.ts';

const AES_KEY = '0123456789abcdef0123456789abcdef';
const AES_IV = '0123456789abcdef';

const FIXTURE_SECRETS = {
  appKey: 'FIXTURE_491_APP_KEY_SYN',
  appSecret: 'FIXTURE_491_APP_SECRET_SYN',
  cano: '00000000',
  product: '01',
  htsId: 'FIXTURE_491_HTS_SYN',
  approvalPrefix: 'FIXTURE_491_WS_APPROVAL_SYN',
} as const;

class FakeIssue491Socket extends EventEmitter {
  sent: string[] = [];
  closed = false;
  readyState = 1;

  send(raw: string) {
    this.sent.push(raw);
  }
  pong() {}
  ping() {}
  terminate() {
    this.closed = true;
    this.readyState = 3;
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

async function flushMicrotasks(turns = 12): Promise<void> {
  const stepCount = Math.max(4, Math.ceil(turns / 3));
  for (let i = 0; i < stepCount; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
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

function buildConfirmedBars(code: string, beforeDayCompact: string, count = 75): StoredBar[] {
  const endDate = new Date(
    `${beforeDayCompact.slice(0, 4)}-${beforeDayCompact.slice(4, 6)}-${beforeDayCompact.slice(6)}T00:00:00Z`,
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
  return dates.map((date, i) => {
    const isLast = i === dates.length - 1;
    const close = Math.round((80_000 + i * 120 + (isLast ? 1_800 : 0)) / 100) * 100;
    return {
      code,
      date,
      open: close - 200,
      high: close + (isLast ? 100 : 200),
      low: close - 400,
      close,
      volume: isLast ? 2_500_000 : 900_000,
      adjustment: 'raw',
      source: 'kis-rest',
      collectedAt: '2026-12-09T08:00:00.000Z',
    };
  });
}

function seedMasterAndHistory(
  store: Store,
  symbols: ReadonlyArray<{ code: string; name: string; kind?: 'stock' | 'etf'; sector?: string }>,
  beforeDayCompact = '20261210',
) {
  const allSymbols = [
    { code: '069500', name: 'KODEX 200', kind: 'etf' as const, sector: '지수' },
    { code: '229200', name: 'KODEX 코스닥150', kind: 'etf' as const, sector: '지수' },
    ...symbols.filter((s) => s.code !== '069500' && s.code !== '229200'),
  ];
  store.saveMasters([
    {
      exchange: 'KOSPI',
      source: 'https://new.real.download.dws.co.kr/common/master/kospi_code.mst.zip',
      sha256: 'c'.repeat(64),
      collectedAt: '2026-12-09T08:00:00.000Z',
      rows: allSymbols.map((s, idx) => ({
        code: s.code,
        isin: `KR7${s.code}${String(idx).padStart(3, '0')}`.slice(0, 12),
        name: s.name,
        exchange: 'KOSPI' as const,
        kind: s.kind ?? 'stock',
        group: s.kind === 'etf' ? 'EF' : 'ST',
        ...(s.sector ? { sector: s.sector } : {}),
        tradingHalted: false,
        liquidation: false,
      })),
    },
  ]);
  for (const sym of symbols) {
    const bars = buildConfirmedBars(sym.code, beforeDayCompact, 75);
    store.saveMorningScanSymbol(sym.code, bars.at(-1)!.date, 'cal-hash-491', 'passed', bars);
  }
}

function seedPreOpenBaseline(store: Store, account: string, day: string, equity = 10_000_000) {
  const createdAt = `${day}T08:30:00.000+09:00`;
  store.saveMorning(account, {
    id: `morning-${day}-${randomUUID().slice(0, 8)}`,
    day,
    createdAt,
    cutoff: createdAt,
    cash: equity,
    equity,
    holdings: [],
    conclusion: '개장 전 검증 기준자산',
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

function createIssue491Harness(opts: {
  t: TestContext;
  initialNowMs: number;
  sessionDate?: string;
  fakeAllTimers?: boolean;
  random?: () => number;
}) {
  let nowMs = opts.initialNowMs;
  opts.t.mock.timers.reset();
  if (opts.fakeAllTimers) {
    opts.t.mock.timers.enable({
      apis: ['Date', 'setTimeout', 'setInterval'],
      now: nowMs,
    });
  } else {
    opts.t.mock.timers.enable({
      apis: ['Date'],
      now: nowMs,
    });
  }
  const readNow = () => (opts.fakeAllTimers ? Date.now() : nowMs);

  const store = new Store(':memory:');
  const sockets: FakeIssue491Socket[] = [];
  const restCalls: Array<{ path: string; tr: string | null; code: string | null }> = [];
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
    quotes: new Map<string, { price: number; upper: number; lower: number; tickSize: number }>(),
    approvalKeySeq: 0,
    beforeEndpoint: null as ((pathname: string) => Promise<void> | void) | null,
  };

  const transport: typeof fetch = async (input, init) => {
    const parsedUrl = new URL(String(input));
    const pathname = parsedUrl.pathname;
    const headers = new Headers(init?.headers);
    const tr = headers.get('tr_id');
    const code = parsedUrl.searchParams.get('FID_INPUT_ISCD');
    restCalls.push({ path: pathname, tr, code });

    if (mockState.beforeEndpoint) {
      await mockState.beforeEndpoint(pathname);
    }
    if (pathname === '/oauth2/tokenP') {
      return Response.json({ access_token: 'MOCK_491_ACCESS_TOKEN', expires_in: 86_400 });
    }
    if (pathname === '/oauth2/Approval') {
      mockState.approvalKeySeq += 1;
      return Response.json({
        approval_key: `${FIXTURE_SECRETS.approvalPrefix}_${mockState.approvalKeySeq}`,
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
          },
        ],
      });
    }
    if (pathname.endsWith('/inquire-daily-ccld')) {
      return Response.json({ rt_cd: '0', output1: mockState.brokerOrders });
    }
    if (pathname.endsWith('/inquire-price')) {
      const sym = code ?? '000660';
      const q = mockState.quotes.get(sym) ?? {
        price: 90_000,
        upper: 117_000,
        lower: 63_000,
        tickSize: 100,
      };
      return Response.json({
        rt_cd: '0',
        output: {
          stck_prpr: String(q.price),
          prdy_ctrt: '0.50',
          stck_mxpr: String(q.upper),
          stck_llam: String(q.lower),
          aspr_unit: String(q.tickSize),
          temp_stop_yn: 'N',
          acml_vol: '1500000',
          bstp_kor_isnm: '반도체',
          sltr_yn: 'N',
          stck_shrn_iscd: sym,
        },
      });
    }
    if (pathname.endsWith('/inquire-asking-price-exp-ccn')) {
      const sym = code ?? '000660';
      const q = mockState.quotes.get(sym) ?? {
        price: 90_000,
        upper: 117_000,
        lower: 63_000,
        tickSize: 100,
      };
      const kstHms = new Date(readNow() + 9 * 3_600_000)
        .toISOString()
        .slice(11, 19)
        .replaceAll(':', '');
      const output1: Record<string, string> = { aspr_acpt_hour: kstHms };
      for (let i = 1; i <= 10; i++) {
        output1[`askp${i}`] = String(q.price + (i - 1) * q.tickSize);
        output1[`askp_rsqn${i}`] = '100';
        output1[`bidp${i}`] = String(q.price - i * q.tickSize);
        output1[`bidp_rsqn${i}`] = '100';
      }
      return Response.json({
        rt_cd: '0',
        output1,
        output2: { antc_cnpr: '0' },
      });
    }
    if (pathname.endsWith('/inquire-psbl-order')) {
      return Response.json({
        rt_cd: '0',
        output: {
          nrcvb_buy_qty: '1000',
          nrcvb_buy_amt: String(mockState.cash),
          ord_psbl_cash: String(mockState.cash),
        },
      });
    }
    if (pathname.endsWith('/inquire-component-stock-price')) {
      return Response.json({
        rt_cd: '0',
        output2: [
          { stck_shrn_iscd: '005930', etf_cnfg_issu_rlim: '50' },
          { stck_shrn_iscd: '000660', etf_cnfg_issu_rlim: '50' },
        ],
      });
    }
    if (pathname.endsWith('/inquire-daily-itemchartprice')) {
      const from = parsedUrl.searchParams.get('FID_INPUT_DATE_1') ?? '20261001';
      const to = parsedUrl.searchParams.get('FID_INPUT_DATE_2') ?? '20261210';
      const dates = krxTradingDates(from, to);
      return Response.json({
        rt_cd: '0',
        output2: dates.map((d) => ({
          stck_bsop_date: d,
          stck_oprc: '90000',
          stck_hgpr: '90500',
          stck_lwpr: '89500',
          stck_clpr: '90200',
          acml_vol: '100000',
        })),
      });
    }
    if (pathname.endsWith('/order-cash')) {
      const rawBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, string>;
      submittedOrders.push({ tr, body: rawBody });
      const odno = String(191_000 + submittedOrders.length).padStart(10, '0');
      const tradeDate = new Date(readNow() + 9 * 3_600_000)
        .toISOString()
        .slice(0, 10)
        .replaceAll('-', '');
      mockState.brokerOrders.push({
        odno,
        ord_dt: tradeDate,
        pdno: rawBody.PDNO,
        prdt_name: rawBody.PDNO,
        sll_buy_dvsn_cd: tr === 'VTTC0012U' ? '02' : '01',
        ord_qty: rawBody.ORD_QTY,
        ord_unpr: rawBody.ORD_UNPR,
        ord_dvsn_cd: rawBody.ORD_DVSN,
        tot_ccld_qty: rawBody.ORD_QTY,
        rmn_qty: '0',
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
      key: FIXTURE_SECRETS.appKey,
      secret: FIXTURE_SECRETS.appSecret,
      account: FIXTURE_SECRETS.cano,
      product: FIXTURE_SECRETS.product,
    },
    transport,
    0,
    undefined,
    readNow,
    { ipc: false },
  );
  const paper = new PaperBroker(store, kis);
  const sessionDate = opts.sessionDate ?? '2026-12-10';
  const connect = ((url: string) => {
    assertPaperKisWsEndpoint(url);
    const sock = new FakeIssue491Socket();
    sockets.push(sock);
    return sock;
  }) as unknown as SocketFactory;
  const realtime = new Realtime(
    store,
    paper,
    {
      approvalKey: '',
      htsId: FIXTURE_SECRETS.htsId,
      session: { date: sessionDate, open: '09:00', close: '15:30', verified: true },
    },
    connect,
    readNow,
  );
  const market = new MarketData(store, kis);
  const sync = new MarketDataSync(store, kis, market, () => false);
  const notifier = {
    notifyP0: () => {},
  } as unknown as P0AlertNotifier;

  let capturedHooks: Parameters<Realtime['setAutopilotHooks']>[0] | undefined;
  const origSetHooks = realtime.setAutopilotHooks.bind(realtime);
  realtime.setAutopilotHooks = (hooks) => {
    capturedHooks = hooks;
    origSetHooks(hooks);
  };

  const autopilot = new PaperAutopilot({
    store,
    kis,
    paper,
    realtime,
    sync,
    dedicatedRun: false,
    now: readNow,
    ...(opts.random ? { random: opts.random } : {}),
    notifier,
  });

  return {
    store,
    kis,
    paper,
    realtime,
    market,
    sync,
    autopilot,
    sockets,
    restCalls,
    submittedOrders,
    mockState,
    getCapturedHooks: () => capturedHooks,
    now: readNow,
    setNow: (nextMs: number) => {
      nowMs = nextMs;
      opts.t.mock.timers.setTime(nextMs);
    },
    advanceMs: (deltaMs: number) => {
      nowMs += deltaMs;
      if (opts.fakeAllTimers) {
        opts.t.mock.timers.tick(deltaMs);
      } else {
        opts.t.mock.timers.setTime(nowMs);
      }
    },
    cleanup: async () => {
      autopilot.close();
      sync.close();
      await sync.waitForIdle();
      realtime.stop(true);
      store.close();
      opts.t.mock.timers.reset();
    },
  };
}

test('#491-1: 상수 계약 및 computeWsInitialReconnectDelayMs 지터·클램프·NaN/예외/범위외 1,000ms 폴백 + 단절당 1회 샘플링·heldCount===0(2,500ms 창) 무회귀', async (t) => {
  assert.equal(AUTOPILOT_WS_INITIAL_RECONNECT_MS, 1_000);
  assert.equal(AUTOPILOT_WS_INITIAL_RECONNECT_MAX_MS, 2_500);
  assert.equal(AUTOPILOT_WS_INITIAL_YIELD_MAX_MS, 3_000);
  assert.equal(AUTOPILOT_WS_YIELD_QUOTE_FRESH_MS, 5_000);
  assert.equal(AUTOPILOT_WS_YIELD_STOP_BUFFER_PCT, 1.0);

  assert.equal(computeWsInitialReconnectDelayMs(0), 1_000);
  assert.equal(computeWsInitialReconnectDelayMs(0.2), 1_300);
  assert.equal(computeWsInitialReconnectDelayMs(0.5), 1_750);
  assert.equal(computeWsInitialReconnectDelayMs(0.8), 2_200);
  assert.equal(computeWsInitialReconnectDelayMs(1), 2_500);

  assert.equal(computeWsInitialReconnectDelayMs(Number.NaN), 1_000);
  assert.equal(computeWsInitialReconnectDelayMs(Number.POSITIVE_INFINITY), 1_000);
  assert.equal(computeWsInitialReconnectDelayMs(Number.NEGATIVE_INFINITY), 1_000);
  assert.equal(computeWsInitialReconnectDelayMs(-0.01), 1_000);
  assert.equal(computeWsInitialReconnectDelayMs(1.01), 1_000);
  assert.equal(computeWsInitialReconnectDelayMs(undefined as unknown as number), 1_000);
  assert.equal(computeWsInitialReconnectDelayMs(null as unknown as number), 1_000);
  assert.equal(computeWsInitialReconnectDelayMs('0.5' as unknown as number), 1_000);

  // 단절당 1회 샘플링 + random() 예외 시 1,000ms 폴백 + heldCount === 0 2,500ms 양보 창 정합성 검증
  let rngCalls = 0;
  const rngQueue: Array<() => number> = [
    () => 1, // 1차 단절: 2,500ms 샘플링
    () => {
      throw new Error('rng-boom');
    }, // 2차 단절: 예외 -> 1,000ms 폴백
  ];
  const h = createIssue491Harness({
    t,
    initialNowMs: Date.parse('2026-12-10T09:59:50+09:00'),
    sessionDate: '2026-12-10',
    fakeAllTimers: true,
    random: () => {
      const fn = rngQueue[Math.min(rngCalls, rngQueue.length - 1)]!;
      rngCalls += 1;
      return fn();
    },
  });
  try {
    seedMasterAndHistory(
      h.store,
      [{ code: '000660', name: 'SK하이닉스', sector: '반도체' }],
      '20261210',
    );
    seedPreOpenBaseline(h.store, h.kis.accountFingerprint(), '2026-12-10', 10_000_000);

    await h.autopilot.arm({});
    const subscribedCodes = h.autopilot.snapshot().signalBook!.subscribedCodes;
    const ws1 = h.sockets[0]!;
    ws1.emit('open');
    ws1.acknowledgeAll(subscribedCodes, FIXTURE_SECRETS.htsId);
    await flushMicrotasks(25);
    await h.autopilot.flushQueue();
    assert.equal(h.autopilot.snapshot().wsMode, 'live_ws');
    assert.equal(rngCalls, 0);

    // heldCount === 0 + accepted 활성 로컬 미체결 주문 등록
    h.mockState.brokerOrders.push({
      odno: '0000491001',
      ord_dt: '20261210',
      pdno: '000660',
      prdt_name: 'SK하이닉스',
      sll_buy_dvsn_cd: '02',
      ord_qty: '1',
      ord_unpr: '85000',
      ord_dvsn_cd: '00',
      tot_ccld_qty: '0',
      rmn_qty: '1',
      cncl_yn: 'N',
      ord_gno_brno: '01234',
    });
    h.store.savePaper({
      requestId: randomUUID(),
      brokerId: '0000491001',
      organization: '01234',
      code: '000660',
      side: 'buy',
      price: 85_000,
      qty: 1,
      status: 'accepted',
      tradeDate: '20261210',
      createdAt: new Date(h.now()).toISOString(),
      filled: 0,
      remaining: 1,
      message: '접수 미체결',
    });

    h.advanceMs(11_000);
    const disconnectAtMs = h.now();
    ws1.terminate();

    const internal = h.autopilot as unknown as {
      nextWsReconnectAtMs: number;
      wsInitialReconnectDelayMs: number;
      wsDisconnectStartedAtMs: number;
    };
    assert.equal(rngCalls, 1, '단절 시 정확히 1회만 난수를 샘플링해야 한다');
    assert.equal(internal.wsInitialReconnectDelayMs, 2_500);
    assert.equal(internal.nextWsReconnectAtMs - disconnectAtMs, 2_500);
    assert.equal(internal.wsDisconnectStartedAtMs, disconnectAtMs);

    // remainingMs = 1,800ms (> 1,000ms이나 <= 2,500ms)에서 heldCount === 0 경로도 회귀 없이 양보해야 한다
    const balanceBeforeYield = h.restCalls.filter((c) => c.path.endsWith('/inquire-balance')).length;
    h.advanceMs(700);
    await h.autopilot.runSupervisorTick();
    await flushMicrotasks(15);
    assert.equal(rngCalls, 1, '양보 평가 중 추가 난수 샘플링이 발생하면 안 된다');
    assert.equal(
      h.restCalls.filter((c) => c.path.endsWith('/inquire-balance')).length,
      balanceBeforeYield,
      '2,500ms 초기 지터 창 내부(remainingMs=1,800ms)에서 heldCount===0 경로가 정상 양보해야 한다',
    );
    assert.equal(h.sockets.length, 1);

    // 2,499ms까지는 미발화, 정확히 2,500ms에 wsReconnectTimer 발화
    h.advanceMs(1_799);
    await flushMicrotasks(10);
    assert.equal(h.sockets.length, 1);
    h.advanceMs(1);
    await flushMicrotasks(25);
    assert.equal(h.sockets.length, 2);

    const ws2 = h.sockets[1]!;
    ws2.emit('open');
    ws2.acknowledgeAll(subscribedCodes, FIXTURE_SECRETS.htsId);
    await flushMicrotasks(25);
    await h.autopilot.flushQueue();
    assert.equal(h.autopilot.snapshot().wsMode, 'live_ws');
    assert.equal(internal.wsDisconnectStartedAtMs, -Infinity, 'onReady 시 wsDisconnectStartedAtMs 리셋');

    // 2차 단절: random() 예외 발생 시 1,000ms 폴백으로 정확히 1,000ms 후 재연결
    h.advanceMs(7_000);
    const secondDisconnectMs = h.now();
    ws2.terminate();
    assert.equal(rngCalls, 2);
    assert.equal(internal.wsInitialReconnectDelayMs, 1_000);
    assert.equal(internal.nextWsReconnectAtMs - secondDisconnectMs, 1_000);
    h.advanceMs(1_000);
    await flushMicrotasks(25);
    assert.equal(h.sockets.length, 3);
  } finally {
    await h.cleanup();
  }
});

test('#491-2: heldCount>0 신선 시세 1차 양보(fresh_yield) 시 0ms DEFENSE_ONLY 전환·양보 중 신규 매수 후보 평가 0건·lastDefensePollMs 보존·무비밀정보 이벤트를 보장한다', async (t) => {
  const h = createIssue491Harness({
    t,
    initialNowMs: Date.parse('2026-12-10T09:59:50+09:00'),
    sessionDate: '2026-12-10',
    fakeAllTimers: true,
    random: () => 0.5, // 1,750ms 지터
  });
  try {
    h.mockState.positions = [
      {
        pdno: '000660',
        prdt_name: 'SK하이닉스',
        hldg_qty: '2',
        ord_psbl_qty: '2',
        pchs_avg_pric: '80000',
        prpr: '85000',
      },
    ];
    seedMasterAndHistory(
      h.store,
      [
        { code: '000660', name: 'SK하이닉스', sector: '반도체' },
        { code: '005930', name: '삼성전자', sector: '전자' },
      ],
      '20261210',
    );
    seedPreOpenBaseline(h.store, h.kis.accountFingerprint(), '2026-12-10', 10_000_000);
    h.autopilot.updatePolicy({
      expectedRevision: 1,
      policy: { useChandelierTrail: false, stopLossPct: 3.5, takeProfitPct: 8.0 },
    });

    await h.autopilot.arm({ adoptExistingHoldings: ['000660'] });
    const accountFp = h.kis.accountFingerprint();
    const subscribedCodes = h.autopilot.snapshot().signalBook!.subscribedCodes;
    assert.ok(subscribedCodes.includes('000660'));
    assert.ok(subscribedCodes.includes('005930'));

    const ws1 = h.sockets[0]!;
    ws1.emit('open');
    ws1.acknowledgeAll(subscribedCodes, FIXTURE_SECRETS.htsId);
    await flushMicrotasks(25);
    await h.autopilot.flushQueue();
    assert.equal(h.autopilot.snapshot().wsMode, 'live_ws');

    // 10:00:00 KST 직전 신선한 보유 종목 WS 틱 수신 (손절선 77,200원 대비 +10.1% > 1.0%)
    h.setNow(Date.parse('2026-12-10T10:00:00.000+09:00'));
    ws1.frame(buildWsPriceFrame('000660', 85_000, 120_000, '100000', '20261210'));
    await flushMicrotasks(15);

    const internal = h.autopilot as unknown as {
      lastDefensePollMs: number;
      wsDisconnectStartedAtMs: number;
      executeEntrySignal: (...args: unknown[]) => Promise<void>;
    };
    const prevLastDefensePollMs = internal.lastDefensePollMs;
    let entryEvaluationsDuringYield = 0;
    const origExecuteEntry = internal.executeEntrySignal.bind(h.autopilot);
    internal.executeEntrySignal = async (...args: unknown[]) => {
      entryEvaluationsDuringYield += 1;
      return origExecuteEntry(...args);
    };

    // 10:00:01.000 KST 정각 WS 종료 -> 0ms 동기 DEFENSE_ONLY 전환
    h.setNow(Date.parse('2026-12-10T10:00:01.000+09:00'));
    ws1.terminate();
    assert.equal(h.autopilot.snapshot().wsMode, 'defense_only_rest');
    assert.equal(h.autopilot.snapshot().phase, 'defense_only_rest');

    const balanceBeforeYield = h.restCalls.filter((c) => c.path.endsWith('/inquire-balance')).length;
    const orderbookBeforeYield = h.restCalls.filter((c) =>
      c.path.endsWith('/inquire-asking-price-exp-ccn'),
    ).length;

    // 10:00:01.600 KST (+600ms, remainingMs = 1,150ms <= 1,750ms, obsAge = 1,600ms <= 5,000ms): fresh_yield 양보!
    h.advanceMs(600);
    await h.autopilot.runSupervisorTick();
    await flushMicrotasks(15);

    assert.equal(
      h.restCalls.filter((c) => c.path.endsWith('/inquire-balance')).length,
      balanceBeforeYield,
      '신선 보유 시세 1차 창에서는 runDefensePollOnce를 호출하지 않고 양보해야 한다',
    );
    assert.equal(
      internal.lastDefensePollMs,
      prevLastDefensePollMs,
      '양보 틱에서는 lastDefensePollMs를 갱신하면 안 된다',
    );

    // 양보 창 도중 돌파 매수 가격 틱이 유입되어도 DEFENSE_ONLY Fail-Closed로 매수 후보 평가·주문이 0건이어야 한다
    const cand005930 = h.autopilot
      .snapshot()
      .signalBook!.candidates.find((c) => c.code === '005930')!;
    h.getCapturedHooks()?.onTick?.({
      code: '005930',
      price: Math.ceil(cand005930.entryTriggerPrice) + 2_000,
      volume: 500_000,
      time: h.now(),
      receivedAtMs: h.now(),
      event: 'H0STCNT0',
      stopped: false,
      generation: 1,
      revision: 1,
      reconciledRevision: 1,
    });
    await flushMicrotasks(20);
    await h.autopilot.flushQueue();
    assert.equal(entryEvaluationsDuringYield, 0, '양보 중 신규 매수 후보 평가가 0건이어야 한다');
    assert.equal(
      h.restCalls.filter((c) => c.path.endsWith('/inquire-asking-price-exp-ccn')).length,
      orderbookBeforeYield,
    );
    assert.equal(
      h.submittedOrders.filter((o) => o.tr === 'VTTC0012U').length,
      0,
      '양보 중 신규 매수 발주가 0건이어야 한다',
    );

    // fresh_yield 이벤트 기록 및 비밀값 무노출 검증
    const yieldEv = h.autopilot
      .snapshot()
      .events.find((ev) => ev.kind === 'ws_mode' && ev.detail.includes('[fresh_yield]'));
    assert.ok(yieldEv, 'recordEvent에 [fresh_yield] 사유가 기록되어야 한다');
    for (const secret of Object.values(FIXTURE_SECRETS)) {
      if (secret.length >= 6) {
        assert.equal(yieldEv.title.includes(secret), false);
        assert.equal(yieldEv.detail.includes(secret), false);
      }
    }

    // 남은 1,150ms 경과(총 1,750ms) 시 당일 approval_key 재사용으로 즉시 복구
    h.advanceMs(1_150);
    await flushMicrotasks(25);
    assert.equal(h.sockets.length, 2);
    assert.equal(h.mockState.approvalKeySeq, 1);
    const ws2 = h.sockets[1]!;
    ws2.emit('open');
    ws2.acknowledgeAll(subscribedCodes, FIXTURE_SECRETS.htsId);
    await flushMicrotasks(25);
    await h.autopilot.flushQueue();
    assert.equal(h.autopilot.snapshot().wsMode, 'live_ws');
    assert.equal(internal.wsDisconnectStartedAtMs, -Infinity);
  } finally {
    await h.cleanup();
  }
});

test('#491-3: 보유 관리 종목 전수 검사 — 30,000ms 생존 경계(#527 조건 4)·updatedAt 단독·미래 시각·당일 lastWsExchangeAtMs 노후 착시·미구독(18종목 초과)·손절 근접/이탈(<=1.0%)·익절 근접 허용을 정밀 판별한다', async (t) => {
  const h = createIssue491Harness({
    t,
    initialNowMs: Date.parse('2026-12-10T10:30:00+09:00'),
    sessionDate: '2026-12-10',
    fakeAllTimers: true,
    random: () => 0.5, // 1,750ms
  });
  try {
    h.mockState.positions = [
      {
        pdno: '000660',
        prdt_name: 'SK하이닉스',
        hldg_qty: '2',
        ord_psbl_qty: '2',
        pchs_avg_pric: '100000',
        prpr: '105000',
      },
    ];
    h.mockState.quotes.set('000660', {
      price: 105_000,
      upper: 130_000,
      lower: 70_000,
      tickSize: 100,
    });
    seedMasterAndHistory(
      h.store,
      [{ code: '000660', name: 'SK하이닉스', sector: '반도체' }],
      '20261210',
    );
    seedPreOpenBaseline(h.store, h.kis.accountFingerprint(), '2026-12-10', 10_000_000);
    h.autopilot.updatePolicy({
      expectedRevision: 1,
      policy: { useChandelierTrail: false, stopLossPct: 3.5, takeProfitPct: 5.0 },
    });

    await h.autopilot.arm({ adoptExistingHoldings: ['000660'] });
    const account = h.kis.accountFingerprint();
    const subscribedCodes = h.autopilot.snapshot().signalBook!.subscribedCodes;
    const ws1 = h.sockets[0]!;
    ws1.emit('open');
    ws1.acknowledgeAll(subscribedCodes, FIXTURE_SECRETS.htsId);
    await flushMicrotasks(25);
    await h.autopilot.flushQueue();
    assert.equal(h.autopilot.snapshot().wsMode, 'live_ws');

    const internal = h.autopilot as unknown as {
      lastDefensePollMs: number;
      enterDefenseOnly(reason: string): void;
      onReady?: () => void;
    };
    const countBalance = () =>
      h.restCalls.filter((c) => c.path.endsWith('/inquire-balance')).length;

    const resetDisconnectedCycle = (nowMs: number) => {
      h.setNow(nowMs);
      h.getCapturedHooks()?.onReady?.();
      internal.lastDefensePollMs = -Infinity;
      internal.enterDefenseOnly('정각 세션 리셋 테스트');
    };

    const basePos = () => h.store.autopilotPosition(account, '000660')!;

    // (a) 정확히 5,000ms 및 30,000ms 상한 경계 + 익절선 돌파(currentPrice=108,000 >= takeProfitPrice=105,000, effectiveStop=100,000 대비 +8.0%) -> fresh_yield 허용(#527 조건 4)!
    let cursorMs = Date.parse('2026-12-10T10:31:00.000+09:00');
    resetDisconnectedCycle(cursorMs);
    h.store.saveAutopilotPosition(
      account,
      {
        ...basePos(),
        currentPrice: 108_000,
        effectiveStopPrice: 100_000,
        takeProfitPrice: 105_000,
        lastPriceObservedAt: new Date(cursorMs - 4_500).toISOString(), // +500ms 틱 시 정확히 5,000ms!
        lastWsExchangeAtMs: cursorMs - 4_500,
        lastWsExchangeDay: '2026-12-10',
      },
      { syncOwners: false, bumpPriceObsSeq: false },
    );
    const beforeExact5s = countBalance();
    h.setNow(cursorMs + 500);
    await h.autopilot.runSupervisorTick();
    await h.autopilot.flushQueue();
    assert.equal(
      countBalance(),
      beforeExact5s,
      '5,000ms 및 take_profit 근접/돌파 상태에서는 fresh_yield로 양보해야 한다',
    );

    cursorMs = Date.parse('2026-12-10T10:31:30.000+09:00');
    resetDisconnectedCycle(cursorMs);
    h.store.saveAutopilotPosition(
      account,
      {
        ...basePos(),
        currentPrice: 108_000,
        effectiveStopPrice: 100_000,
        takeProfitPrice: 105_000,
        lastPriceObservedAt: new Date(cursorMs - 29_500).toISOString(), // +500ms 틱 시 정확히 30,000ms!
        lastWsExchangeAtMs: cursorMs - 29_500,
        lastWsExchangeDay: '2026-12-10',
      },
      { syncOwners: false, bumpPriceObsSeq: false },
    );
    const beforeExact30s = countBalance();
    h.setNow(cursorMs + 500);
    await h.autopilot.runSupervisorTick();
    await h.autopilot.flushQueue();
    assert.equal(
      countBalance(),
      beforeExact30s,
      '정확히 30,000ms 상한 경계(손절 여유 > 1.0%)에서는 fresh_yield로 양보해야 한다',
    );

    // (b) 30,001ms 노후 시세 -> stale_no_yield 즉시 폴링
    cursorMs = Date.parse('2026-12-10T10:32:00.000+09:00');
    resetDisconnectedCycle(cursorMs);
    h.store.saveAutopilotPosition(
      account,
      {
        ...basePos(),
        currentPrice: 105_000,
        effectiveStopPrice: 100_000,
        lastPriceObservedAt: new Date(cursorMs - 29_501).toISOString(), // +500ms 시 30,001ms
        lastWsExchangeAtMs: cursorMs - 29_501,
        lastWsExchangeDay: '2026-12-10',
      },
      { syncOwners: false, bumpPriceObsSeq: false },
    );
    const before30001 = countBalance();
    h.setNow(cursorMs + 500);
    await h.autopilot.runSupervisorTick();
    await h.autopilot.flushQueue();
    assert.equal(countBalance(), before30001 + 1, '30,001ms 노후 시세는 즉시 방어 폴링해야 한다');
    assert.ok(
      h.autopilot
        .snapshot()
        .events.some((e) => e.kind === 'ws_mode' && e.detail.includes('[stale_no_yield]')),
    );

    // (c) updatedAt만 신선하고 lastPriceObservedAt 누락(updatedAt 폴백 금지!) -> stale_no_yield
    cursorMs = Date.parse('2026-12-10T10:33:00.000+09:00');
    resetDisconnectedCycle(cursorMs);
    const withoutExplicitObs = { ...basePos(), updatedAt: new Date(cursorMs).toISOString() };
    delete withoutExplicitObs.lastPriceObservedAt;
    delete withoutExplicitObs.lastWsExchangeAtMs;
    delete withoutExplicitObs.lastWsExchangeDay;
    h.store.saveAutopilotPosition(account, withoutExplicitObs, {
      syncOwners: false,
      bumpPriceObsSeq: false,
    });
    const beforeUpdatedAtOnly = countBalance();
    h.setNow(cursorMs + 500);
    await h.autopilot.runSupervisorTick();
    await h.autopilot.flushQueue();
    assert.equal(
      countBalance(),
      beforeUpdatedAtOnly + 1,
      'updatedAt만 존재하고 lastPriceObservedAt이 없으면 양보하면 안 된다',
    );

    // (d) 미래 시각(lastPriceObservedAt > nowMs) -> stale_no_yield
    cursorMs = Date.parse('2026-12-10T10:34:00.000+09:00');
    resetDisconnectedCycle(cursorMs);
    h.store.saveAutopilotPosition(
      account,
      {
        ...basePos(),
        currentPrice: 105_000,
        effectiveStopPrice: 100_000,
        lastPriceObservedAt: new Date(cursorMs + 2_000).toISOString(), // +500ms 기준 미래(+1,500ms)
      },
      { syncOwners: false, bumpPriceObsSeq: false },
    );
    const beforeFutureObs = countBalance();
    h.setNow(cursorMs + 500);
    await h.autopilot.runSupervisorTick();
    await h.autopilot.flushQueue();
    assert.equal(countBalance(), beforeFutureObs + 1, '미래 관측 시각은 양보를 거부해야 한다');

    // (e) 잔고 동기화로 lastPriceObservedAt은 신선하나 동일 거래일 lastWsExchangeAtMs가 허용 상한(30,000ms) 초과 또는 미래 시각(<0) -> stale_no_yield
    cursorMs = Date.parse('2026-12-10T10:35:00.000+09:00');
    resetDisconnectedCycle(cursorMs);
    h.store.saveAutopilotPosition(
      account,
      {
        ...basePos(),
        currentPrice: 105_000,
        effectiveStopPrice: 100_000,
        lastPriceObservedAt: new Date(cursorMs).toISOString(),
        lastWsExchangeAtMs: cursorMs - 29_501, // +500ms 시 30,001ms > 30,000ms
        lastWsExchangeDay: '2026-12-10',
      },
      { syncOwners: false, bumpPriceObsSeq: false },
    );
    const beforeStaleExch = countBalance();
    h.setNow(cursorMs + 500);
    await h.autopilot.runSupervisorTick();
    await h.autopilot.flushQueue();
    assert.equal(
      countBalance(),
      beforeStaleExch + 1,
      '당일 lastWsExchangeAtMs가 30,000ms를 초과하면 nowIso 덮어쓰기 착시를 차단해야 한다',
    );

    // (f) 손절 근접·이탈 경계: +1.0% 이하(101,000 / 100,000 / 99,500)는 near_stop_no_yield, +1.1%(101,100)는 fresh_yield
    for (const [idx, price] of [101_000, 100_000, 99_500].entries()) {
      cursorMs = Date.parse(`2026-12-10T10:3${6 + idx}:00.000+09:00`);
      h.mockState.positions = [
        {
          pdno: '000660',
          prdt_name: 'SK하이닉스',
          hldg_qty: '2',
          ord_psbl_qty: '2',
          pchs_avg_pric: '100000',
          prpr: '105000',
        },
      ];
      h.mockState.quotes.set('000660', {
        price: 105_000,
        upper: 130_000,
        lower: 70_000,
        tickSize: 100,
      });
      resetDisconnectedCycle(cursorMs);
      h.store.saveAutopilotPosition(
        account,
        {
          ...basePos(),
          currentPrice: price,
          effectiveStopPrice: 100_000,
          lastPriceObservedAt: new Date(cursorMs).toISOString(),
          lastWsExchangeAtMs: cursorMs,
          lastWsExchangeDay: '2026-12-10',
        },
        { syncOwners: false, bumpPriceObsSeq: false },
      );
      const beforeNearStop = countBalance();
      h.setNow(cursorMs + 400);
      await h.autopilot.runSupervisorTick();
      await h.autopilot.flushQueue();
      assert.equal(
        countBalance(),
        beforeNearStop + 1,
        `currentPrice=${price}(<= +1.0%)에서는 near_stop_no_yield로 즉시 폴링해야 한다`,
      );
    }
    assert.ok(
      h.autopilot
        .snapshot()
        .events.some((e) => e.kind === 'ws_mode' && e.detail.includes('[near_stop_no_yield]')),
    );

    // +1.1%(101,100 > 100,000 * 1.01) -> fresh_yield
    cursorMs = Date.parse('2026-12-10T10:40:00.000+09:00');
    resetDisconnectedCycle(cursorMs);
    h.store.saveAutopilotPosition(
      account,
      {
        ...basePos(),
        currentPrice: 101_100,
        effectiveStopPrice: 100_000,
        lastPriceObservedAt: new Date(cursorMs).toISOString(),
        lastWsExchangeAtMs: cursorMs,
        lastWsExchangeDay: '2026-12-10',
      },
      { syncOwners: false, bumpPriceObsSeq: false },
    );
    const beforeSafeBuffer = countBalance();
    h.setNow(cursorMs + 400);
    await h.autopilot.runSupervisorTick();
    await h.autopilot.flushQueue();
    assert.equal(
      countBalance(),
      beforeSafeBuffer,
      '손절 버퍼 +1.1%(> 1.0%)에서는 fresh_yield로 양보해야 한다',
    );

    // (g) 재연결 구독 codes 집합에 포함되지 않은 관리 보유분(18종목 초과 미구독 보유분 등) 존재 시 양보 금지
    cursorMs = Date.parse('2026-12-10T10:41:00.000+09:00');
    resetDisconnectedCycle(cursorMs);
    h.store.saveAutopilotPosition(
      account,
      {
        code: '900019',
        name: '미구독초과보유',
        kind: 'stock',
        qty: 1,
        sellableQty: 1,
        managedQty: 1,
        managedByAutopilot: true,
        averagePrice: 50_000,
        currentPrice: 55_000,
        highestPrice: 55_000,
        atrValue: 1_000,
        stopLossPrice: 48_000,
        chandelierStopPrice: null,
        effectiveStopPrice: 48_000,
        takeProfitPrice: 60_000,
        distanceToStopPct: 14.58,
        entryDay: '2026-12-10',
        carriedOver: false,
        lastPriceObservedAt: new Date(cursorMs).toISOString(),
        updatedAt: new Date(cursorMs).toISOString(),
      },
      { syncOwners: false, bumpPriceObsSeq: false },
    );
    h.store.saveAutopilotPosition(
      account,
      {
        ...basePos(),
        currentPrice: 105_000,
        effectiveStopPrice: 100_000,
        lastPriceObservedAt: new Date(cursorMs).toISOString(),
        lastWsExchangeAtMs: cursorMs,
        lastWsExchangeDay: '2026-12-10',
      },
      { syncOwners: false, bumpPriceObsSeq: false },
    );
    const beforeUnsubscribed = countBalance();
    h.setNow(cursorMs + 400);
    await h.autopilot.runSupervisorTick();
    await h.autopilot.flushQueue();
    assert.equal(
      countBalance(),
      beforeUnsubscribed + 1,
      '미구독 관리 보유 종목이 1개라도 존재하면 양보 없이 즉시 방어 폴링해야 한다',
    );
  } finally {
    await h.cleanup();
  }
});

test('#491-4: unknown/sending 주문·attempts>=2·타이머 부재·시계 역행 양보 금지 및 connecting 정체 합산 단일 절대 데드라인(<= minIntervalMs) + 라이프사이클 리셋을 검증한다', async (t) => {
  const h = createIssue491Harness({
    t,
    initialNowMs: Date.parse('2026-12-10T11:00:00+09:00'),
    sessionDate: '2026-12-10',
    fakeAllTimers: true,
    random: () => 1, // 최대 초기 지터 2,500ms
  });
  try {
    h.mockState.positions = [
      { pdno: '000660', prdt_name: 'SK하이닉스', hldg_qty: '1', ord_psbl_qty: '1', pchs_avg_pric: '80000', prpr: '85000' },
      { pdno: '005930', prdt_name: '삼성전자', hldg_qty: '1', ord_psbl_qty: '1', pchs_avg_pric: '70000', prpr: '74000' },
      { pdno: '069500', prdt_name: 'KODEX 200', hldg_qty: '1', ord_psbl_qty: '1', pchs_avg_pric: '40000', prpr: '42000' },
    ];
    seedMasterAndHistory(
      h.store,
      [
        { code: '000660', name: 'SK하이닉스', sector: '반도체' },
        { code: '005930', name: '삼성전자', sector: '전자' },
        { code: '069500', name: 'KODEX 200', kind: 'etf', sector: '지수' },
      ],
      '20261210',
    );
    seedPreOpenBaseline(h.store, h.kis.accountFingerprint(), '2026-12-10', 10_000_000);
    h.autopilot.updatePolicy({
      expectedRevision: 1,
      policy: { useChandelierTrail: false, stopLossPct: 3.5, takeProfitPct: 8.0 },
    });

    await h.autopilot.arm({ adoptExistingHoldings: ['000660', '005930', '069500'] });
    const account = h.kis.accountFingerprint();
    const subscribedCodes = h.autopilot.snapshot().signalBook!.subscribedCodes;
    const ws1 = h.sockets[0]!;
    ws1.emit('open');
    ws1.acknowledgeAll(subscribedCodes, FIXTURE_SECRETS.htsId);
    await flushMicrotasks(25);
    await h.autopilot.flushQueue();
    assert.equal(h.autopilot.snapshot().wsMode, 'live_ws');
    assert.equal(h.store.autopilotPositions(account).length, 3); // heldCount = 3 -> minIntervalMs = 7,500ms

    const refreshAllFreshQuotes = (hms: string, vol = 1_600_000) => {
      ws1.frame(buildWsPriceFrame('000660', 85_000, vol, hms, '20261210'));
      ws1.frame(buildWsPriceFrame('005930', 74_000, vol, hms, '20261210'));
      ws1.frame(buildWsPriceFrame('069500', 42_000, vol, hms, '20261210'));
    };
    const countBalance = () =>
      h.restCalls.filter((c) => c.path.endsWith('/inquire-balance')).length;

    const internal = h.autopilot as unknown as {
      lastDefensePollMs: number;
      wsDisconnectStartedAtMs: number;
      rolloverToNewTradingDay(day: string, expectedGen: number): Promise<void>;
      armGeneration: number;
    };

    // 1) sending / unknown 활성 로컬 주문 존재 시 신선 시세여도 양보 금지
    h.advanceMs(10_000);
    refreshAllFreshQuotes('110010');
    await flushMicrotasks(15);
    const sendingReqId = randomUUID();
    h.mockState.brokerOrders.push({
      odno: '0000491099',
      ord_dt: '20261210',
      pdno: '000660',
      prdt_name: 'SK하이닉스',
      sll_buy_dvsn_cd: '02',
      ord_qty: '1',
      ord_unpr: '85000',
      ord_dvsn_cd: '00',
      tot_ccld_qty: '0',
      rmn_qty: '1',
      cncl_yn: 'N',
      ord_gno_brno: '01234',
    });
    h.store.savePaper({
      requestId: sendingReqId,
      brokerId: '0000491099',
      organization: '01234',
      code: '000660',
      side: 'buy',
      price: 85_000,
      qty: 1,
      status: 'sending',
      tradeDate: '20261210',
      createdAt: new Date(h.now()).toISOString(),
      filled: 0,
      remaining: 1,
      message: '전송 중 미확정 주문',
    });
    ws1.terminate();
    internal.lastDefensePollMs = -Infinity;
    const beforeSendingPoll = countBalance();
    h.advanceMs(500);
    await h.autopilot.runSupervisorTick();
    await h.autopilot.flushQueue();
    assert.equal(
      countBalance(),
      beforeSendingPoll + 1,
      'sending 활성 로컬 주문이 있으면 양보하지 않고 즉시 대조 폴링을 실행해야 한다',
    );
    // unknown 상태 로컬 주문에서도 동일하게 양보 금지(다층 방어: checkRuntimeSafetyGuards 통과 후 defense_only_rest 도달 시에도 양보 거부 확인)
    h.store.savePaper({
      ...h.store.findPaperOrder(sendingReqId)!,
      status: 'unknown',
    });
    let unknownPollTriggered = 0;
    const guardBypass = t.mock.method(
      h.autopilot as unknown as { checkRuntimeSafetyGuards: (d: string) => void },
      'checkRuntimeSafetyGuards',
      () => {},
    );
    const pollSpyForUnknown = t.mock.method(h.autopilot, 'runDefensePollOnce', async () => {
      unknownPollTriggered += 1;
    });
    internal.lastDefensePollMs = -Infinity;
    await h.autopilot.runSupervisorTick();
    pollSpyForUnknown.mock.restore();
    guardBypass.mock.restore();
    assert.equal(unknownPollTriggered, 1, 'unknown 활성 로컬 주문이 있으면 양보하지 않고 즉시 runDefensePollOnce를 호출해야 한다');

    // 주문 종결 정리 후 타이머 부재(hasActiveWsReconnectTimer()===false) 및 wsReconnectAttempts>=2 양보 금지 확인
    h.mockState.brokerOrders = [];
    h.store.savePaper({
      ...h.store.findPaperOrder(sendingReqId)!,
      status: 'cancelled',
      remaining: 0,
    });
    const noTimerStub = t.mock.method(h.autopilot, 'hasActiveWsReconnectTimer', () => false);
    internal.lastDefensePollMs = -Infinity;
    const beforeNoTimerHeld = countBalance();
    await h.autopilot.runSupervisorTick();
    await h.autopilot.flushQueue();
    noTimerStub.mock.restore();
    assert.equal(
      countBalance(),
      beforeNoTimerHeld + 1,
      'heldCount>0에서도 활성 wsReconnectTimer가 없으면 양보하지 않고 방어 폴링해야 한다',
    );

    const internalAttempts = h.autopilot as unknown as { wsReconnectAttempts: number };
    internalAttempts.wsReconnectAttempts = 2;
    internal.lastDefensePollMs = -Infinity;
    const beforeAttempt2Held = countBalance();
    await h.autopilot.runSupervisorTick();
    await h.autopilot.flushQueue();
    assert.equal(
      countBalance(),
      beforeAttempt2Held + 1,
      'heldCount>0에서도 wsReconnectAttempts >= 2이면 양보하지 않고 방어 폴링해야 한다',
    );
    internalAttempts.wsReconnectAttempts = 1;

    h.advanceMs(2_000);
    await flushMicrotasks(25);
    const ws2 = h.sockets[1]!;
    ws2.emit('open');
    ws2.acknowledgeAll(subscribedCodes, FIXTURE_SECRETS.htsId);
    await flushMicrotasks(25);
    await h.autopilot.flushQueue();
    assert.equal(h.autopilot.snapshot().wsMode, 'live_ws');

    // 2) 시계 역행(elapsed < 0) 시 양보 금지
    h.setNow(Date.parse('2026-12-10T11:01:00.000+09:00'));
    ws2.frame(buildWsPriceFrame('000660', 85_000, 1_700_000, '110100', '20261210'));
    ws2.frame(buildWsPriceFrame('005930', 74_000, 1_700_000, '110100', '20261210'));
    ws2.frame(buildWsPriceFrame('069500', 42_000, 1_700_000, '110100', '20261210'));
    await flushMicrotasks(15);
    ws2.terminate();
    internal.lastDefensePollMs = -Infinity;
    const beforeClockSkew = countBalance();
    h.setNow(Date.parse('2026-12-10T11:00:59.900+09:00')); // elapsed = -100ms < 0
    await h.autopilot.runSupervisorTick();
    await h.autopilot.flushQueue();
    assert.equal(countBalance(), beforeClockSkew + 1, '시계 역행(elapsed < 0) 시 양보를 금지해야 한다');

    h.setNow(Date.parse('2026-12-10T11:01:02.500+09:00'));
    await h.autopilot.runSupervisorTick();
    await flushMicrotasks(25);
    const ws3 = h.sockets[2]!;
    ws3.emit('open');
    ws3.acknowledgeAll(subscribedCodes, FIXTURE_SECRETS.htsId);
    await flushMicrotasks(25);
    await h.autopilot.flushQueue();
    assert.equal(h.autopilot.snapshot().wsMode, 'live_ws');

    // 3) 1차 양보(2,500ms) + wsMode === 'connecting' 정체 합산 단일 절대 데드라인(heldCount=3 -> minIntervalMs=7,500ms)
    const t0 = Date.parse('2026-12-10T12:00:01.000+09:00');
    h.setNow(t0);
    ws3.frame(buildWsPriceFrame('000660', 85_000, 1_800_000, '120001', '20261210'));
    ws3.frame(buildWsPriceFrame('005930', 74_000, 1_800_000, '120001', '20261210'));
    ws3.frame(buildWsPriceFrame('069500', 42_000, 1_800_000, '120001', '20261210'));
    await flushMicrotasks(15);

    internal.lastDefensePollMs = t0 - 7_500;
    ws3.terminate(); // t0 단절 -> wsDisconnectStartedAtMs = t0, nextWsReconnectAtMs = t0 + 2,500ms

    const beforeCombinedYield = countBalance();
    h.advanceMs(1_000); // t0 + 1,000ms: fresh_yield
    await h.autopilot.runSupervisorTick();
    await flushMicrotasks(10);
    assert.equal(countBalance(), beforeCombinedYield, 't0+1,000ms에서는 1차 양보해야 한다');

    h.advanceMs(1_500); // t0 + 2,500ms: wsReconnectTimer 발화 -> ws4 생성(open/ACK 미수신으로 wsMode === 'connecting' 정체!)
    await flushMicrotasks(25);
    assert.equal(h.sockets.length, 4);
    assert.equal(h.autopilot.snapshot().wsMode, 'connecting');

    // t0 + 7,499ms (connectElapsedMs = 4,999ms, 합산 경과 = 7,499ms < 7,500ms): 아직 데드라인 직전
    h.advanceMs(4_999);
    await h.autopilot.runSupervisorTick();
    await h.autopilot.flushQueue();
    assert.equal(countBalance(), beforeCombinedYield, '합산 경과 7,499ms(< 7,500ms)에서는 대기해야 한다');

    // t0 + 7,500ms (connectElapsedMs = 5,000ms < 7,500ms이나 nowMs - wsDisconnectStartedAtMs = 7,500ms >= 7,500ms!):
    // 단일 절대 데드라인 도달로 10,000ms(2,500+7,500)까지 밀리지 않고 즉시 runDefensePollOnce 재개 + [deadline_expired] 기록!
    h.advanceMs(1);
    await h.autopilot.runSupervisorTick();
    await h.autopilot.flushQueue();
    assert.equal(
      countBalance(),
      beforeCombinedYield + 1,
      '단절 시점 기준 정확히 minIntervalMs(7,500ms)에 단일 절대 데드라인으로 즉시 방어 폴링이 재개되어야 한다',
    );
    assert.ok(
      h.autopilot
        .snapshot()
        .events.some((e) => e.kind === 'ws_mode' && e.detail.includes('[deadline_expired]')),
      '[deadline_expired] 종료 이벤트가 기록되어야 한다',
    );

    // 양보 종료 후에도 lastDefensePollMs 간격(7,500ms) 준수 확인
    h.advanceMs(2_000);
    await h.autopilot.runSupervisorTick();
    await h.autopilot.flushQueue();
    assert.equal(countBalance(), beforeCombinedYield + 1, 'lastDefensePollMs 간격 미도달 시 중복 폴링 금지');

    const countDeadlineExpired = () =>
      h.store
        .autopilotEvents(account)
        .filter((e) => e.kind === 'ws_mode' && e.detail.includes('[deadline_expired]')).length;
    assert.equal(countDeadlineExpired(), 1, '실제 양보 후 만료된 1건만 [deadline_expired]로 기록되어야 한다');

    const ws4 = h.sockets[3]!;
    ws4.emit('open');
    ws4.acknowledgeAll(subscribedCodes, FIXTURE_SECRETS.htsId);
    await flushMicrotasks(25);
    await h.autopilot.flushQueue();
    assert.equal(h.autopilot.snapshot().wsMode, 'live_ws');

    // 3-b) 미양보(wsYieldedInCurrentDisconnect === false) 상태에서 데드라인 경과 시 [deadline_expired] 오기록 방지 및 runDefensePollOnce 재개 안전 보존
    const tNoYieldRest = Date.parse('2026-12-10T12:10:01.000+09:00');
    h.setNow(tNoYieldRest);
    ws4.terminate(); // wsInitialFastReconnectPending=true, wsReconnectAttempts=1, wsYieldedInCurrentDisconnect=false
    internal.lastDefensePollMs = tNoYieldRest - 7_500;
    h.setNow(tNoYieldRest + 3_500); // elapsed = 3,500ms > AUTOPILOT_WS_INITIAL_YIELD_MAX_MS(3,000ms)
    const queueRef = (
      h.autopilot as unknown as { queue: { hasHighPriorityPendingOrActive: () => boolean } }
    ).queue;
    let blockReconnectGateOnce = true;
    const highPriStub = t.mock.method(queueRef, 'hasHighPriorityPendingOrActive', () => {
      if (blockReconnectGateOnce) {
        blockReconnectGateOnce = false;
        return true;
      }
      return false;
    });
    const beforeNoYieldRest = countBalance();
    await h.autopilot.runSupervisorTick();
    await h.autopilot.flushQueue();
    highPriStub.mock.restore();
    assert.equal(
      countBalance(),
      beforeNoYieldRest + 1,
      '미양보 defense_only_rest 데드라인 경과 시에도 runDefensePollOnce는 즉시 실행되어야 한다',
    );
    assert.equal(
      countDeadlineExpired(),
      1,
      '실제 양보를 하지 않은 defense_only_rest에서는 wsInitialFastReconnectPending=true여도 [deadline_expired] 경고를 기록하면 안 된다',
    );

    await h.autopilot.runSupervisorTick();
    await flushMicrotasks(25);
    const ws5 = h.sockets[4]!;
    ws5.emit('open');
    ws5.acknowledgeAll(subscribedCodes, FIXTURE_SECRETS.htsId);
    await flushMicrotasks(25);
    await h.autopilot.flushQueue();
    assert.equal(h.autopilot.snapshot().wsMode, 'live_ws');

    const tNoYieldConn = Date.parse('2026-12-10T12:20:01.000+09:00');
    h.setNow(tNoYieldConn);
    internal.lastDefensePollMs = tNoYieldConn - 5_500; // t+1,000ms 시점에는 6,500ms < 7,500ms로 폴링 미도래(미양보)
    ws5.terminate();
    h.advanceMs(1_000);
    await h.autopilot.runSupervisorTick();
    await flushMicrotasks(10);
    h.advanceMs(1_500); // t+2,500ms: wsReconnectTimer 발화 -> ws6 connecting 진입
    await flushMicrotasks(25);
    assert.equal(h.autopilot.snapshot().wsMode, 'connecting');
    const beforeNoYieldConn = countBalance();
    h.advanceMs(5_000); // t+7,500ms: connectElapsedMs=5,000ms < 7,500ms이나 disconnectElapsedMs=7,500ms >= 7,500ms 도달
    await h.autopilot.runSupervisorTick();
    await h.autopilot.flushQueue();
    assert.equal(
      countBalance(),
      beforeNoYieldConn + 1,
      '미양보 connecting 정체 시에도 단일 절대 데드라인 도달 즉시 runDefensePollOnce가 실행되어야 한다',
    );
    assert.equal(
      countDeadlineExpired(),
      1,
      '실제 양보를 하지 않은 connecting 데드라인 도달 시에도 [deadline_expired] 경고를 기록하면 안 된다',
    );
    const ws6 = h.sockets[5]!;
    ws6.emit('open');
    ws6.acknowledgeAll(subscribedCodes, FIXTURE_SECRETS.htsId);
    await flushMicrotasks(25);
    await h.autopilot.flushQueue();
    assert.equal(h.autopilot.snapshot().wsMode, 'live_ws');

    // 4) rollover 및 disarm/close 시 wsDisconnectStartedAtMs === -Infinity 리셋 검증
    seedPreOpenBaseline(h.store, account, '2026-12-11', 10_000_000);
    h.setNow(Date.parse('2026-12-11T08:45:00.000+09:00'));
    await internal.rolloverToNewTradingDay('2026-12-11', internal.armGeneration);
    assert.equal(internal.wsDisconnectStartedAtMs, -Infinity, 'rollover 시 wsDisconnectStartedAtMs 리셋');

    (h.autopilot as unknown as { enterDefenseOnly(r: string): void }).enterDefenseOnly('리셋 점검');
    assert.ok(Number.isFinite(internal.wsDisconnectStartedAtMs));
    h.autopilot.disarm({ reason: '해제 리셋 점검' });
    assert.equal(internal.wsDisconnectStartedAtMs, -Infinity, 'disarm 시 wsDisconnectStartedAtMs 리셋');
  } finally {
    await h.cleanup();
  }
});

test('#491-5: #484 Minor 1 정합화 — 양보 틱·내부 handleSupervisorError 백오프 보존, 백오프 중 양보 금지 및 wsReconnectTimer 조기 발화 재예약 무유실을 보장한다', async (t) => {
  const h = createIssue491Harness({
    t,
    initialNowMs: Date.parse('2026-12-10T13:00:00+09:00'),
    sessionDate: '2026-12-10',
    fakeAllTimers: true,
    random: () => 0.2, // 초기 지터 1,300ms, 수퍼바이저 백오프(count=0, u=0.2) = round(5000 * 0.88) = 4,400ms
  });
  try {
    h.mockState.positions = [
      { pdno: '000660', prdt_name: 'SK하이닉스', hldg_qty: '2', ord_psbl_qty: '2', pchs_avg_pric: '80000', prpr: '85000' },
    ];
    seedMasterAndHistory(
      h.store,
      [{ code: '000660', name: 'SK하이닉스', sector: '반도체' }],
      '20261210',
    );
    seedPreOpenBaseline(h.store, h.kis.accountFingerprint(), '2026-12-10', 10_000_000);
    h.autopilot.updatePolicy({
      expectedRevision: 1,
      policy: { useChandelierTrail: false, stopLossPct: 3.5, takeProfitPct: 8.0 },
    });

    await h.autopilot.arm({ adoptExistingHoldings: ['000660'] });
    const account = h.kis.accountFingerprint();
    const subscribedCodes = h.autopilot.snapshot().signalBook!.subscribedCodes;
    const ws1 = h.sockets[0]!;
    ws1.emit('open');
    ws1.acknowledgeAll(subscribedCodes, FIXTURE_SECRETS.htsId);
    await flushMicrotasks(25);
    await h.autopilot.flushQueue();
    assert.equal(h.autopilot.snapshot().wsMode, 'live_ws');

    const internal = h.autopilot as unknown as {
      supervisorFailureCount: number;
      nextSupervisorRetryAtMs: number;
      nextWsReconnectAtMs: number;
      wsInitialFastReconnectPending: boolean;
      lastDefensePollMs: number;
      handleSupervisorError(err: unknown, context?: string): void;
    };
    const countBalance = () =>
      h.restCalls.filter((c) => c.path.endsWith('/inquire-balance')).length;

    // 1) 양보 틱은 성공이 아니므로 기존 supervisorFailureCount > 0 상태를 0으로 덮어쓰지 않아야 한다
    h.advanceMs(10_000);
    ws1.frame(buildWsPriceFrame('000660', 85_000, 150_000, '130010', '20261210'));
    await flushMicrotasks(15);
    ws1.terminate(); // nextWsReconnectAtMs = now + 1,300ms
    internal.lastDefensePollMs = -Infinity;
    internal.supervisorFailureCount = 2;
    internal.nextSupervisorRetryAtMs = h.now() - 1; // 방금 백오프 만료된 직후 양보 틱 진입

    const beforeYieldWithPriorFail = countBalance();
    h.advanceMs(300);
    await h.autopilot.runSupervisorTick();
    await flushMicrotasks(10);
    assert.equal(countBalance(), beforeYieldWithPriorFail, '양보 조건 충족 시 양보 수행');
    assert.equal(
      internal.supervisorFailureCount,
      2,
      '양보 틱은 실제 성공이 아니므로 supervisorFailureCount를 0으로 초기화하면 안 된다',
    );

    // 2) 동시 비동기 오류로 handleSupervisorError가 호출되어 nextSupervisorRetryAtMs > nextWsReconnectAtMs가 설정된 경우:
    //    - 백오프 활성(nowMs < nextSupervisorRetryAtMs) 중에는 수퍼바이저 조기 반환,
    //    - wsReconnectTimer가 fireNowMs < nextSupervisorRetryAtMs에 발화해도 유실되지 않고 wsInitialFastReconnectPending=false 정리 + 백오프 종료 시각으로 재예약됨!
    internal.handleSupervisorError(
      new KisFailure('원장에서 허용 가능한 초당 거래건수를 초과하였습니다.', 'rate-limit', {
        httpStatus: 500,
        code: 'EGW00215',
      }),
      '실시간 틱 처리 예외',
    );
    const expectedRetryAtMs = internal.nextSupervisorRetryAtMs;
    assert.ok(expectedRetryAtMs > internal.nextWsReconnectAtMs);
    assert.equal(internal.supervisorFailureCount, 3);

    // 원래 1,300ms 타이머 시점(남은 1,000ms 전진 -> fireNowMs < expectedRetryAtMs) 발화!
    h.advanceMs(1_000);
    await flushMicrotasks(20);
    assert.equal(h.sockets.length, 1, '수퍼바이저 백오프 만료 전에는 소켓 재연결을 유예해야 한다');
    assert.equal(
      internal.wsInitialFastReconnectPending,
      false,
      '백오프 중 조기 발화된 1차 타이머는 wsInitialFastReconnectPending을 false로 정리해야 한다',
    );
    assert.equal(
      h.autopilot.hasActiveWsReconnectTimer(),
      true,
      '재연결이 유실되지 않도록 nextSupervisorRetryAtMs 이후로 타이머가 재예약되어야 한다',
    );

    // 백오프 만료 시각까지 전진하면 외부 수동 틱 없이 재예약된 wsReconnectTimer가 자동 발화해 ws2 재연결 완수!
    const waitToRetryMs = expectedRetryAtMs - h.now();
    assert.ok(waitToRetryMs > 0);
    h.advanceMs(waitToRetryMs);
    await flushMicrotasks(30);
    assert.equal(
      h.sockets.length,
      2,
      '백오프 만료 즉시 재예약된 wsReconnectTimer가 발화하여 재연결 유실 없이 소켓을 열어야 한다',
    );
    const ws2 = h.sockets[1]!;
    ws2.emit('open');
    ws2.acknowledgeAll(subscribedCodes, FIXTURE_SECRETS.htsId);
    await flushMicrotasks(25);
    await h.autopilot.flushQueue();
    assert.equal(h.autopilot.snapshot().wsMode, 'live_ws');
    assert.equal(internal.supervisorFailureCount, 0, '실제 재연결 성공 시 백오프 카운터가 정상 해제된다');

    // 3) runSupervisorTick 내부(tryEstablishWsOrFallback 빈 구독 집합 reserveAutopilot 예외)에서 handleSupervisorError가 호출될 때
    //    틱 종료부가 supervisorFailureCount / nextSupervisorRetryAtMs를 0/-Infinity로 덮어쓰지 않고 보존하는지 검증!
    const storedBook = h.store.autopilotSignalBook(account, '2026-12-10')!;
    h.store.saveAutopilotSignalBook(
      account,
      '2026-12-10',
      storedBook.inputsHash,
      { ...storedBook.book, subscribedCodes: [] },
      storedBook.createdAt,
    );
    h.realtime.stop(true);
    await flushMicrotasks(20);
    await h.autopilot.flushQueue();
    const reserveStub = t.mock.method(h.realtime, 'reserveAutopilot', () => {
      throw new Error('simulated reserveAutopilot conflict');
    });
    (h.autopilot as unknown as { phase: string }).phase = 'pre_open_ready';
    internal.lastDefensePollMs = h.now(); // 방어 폴링 간격 내로 고정하여 순수 reserveAutopilot 예외 보존만 검증
    await h.autopilot.runSupervisorTick();
    reserveStub.mock.restore();

    assert.equal(
      internal.supervisorFailureCount,
      1,
      'runSupervisorTick 도중 handleSupervisorError 호출 시 말미가 supervisorFailureCount를 0으로 덮어쓰면 안 된다',
    );
    assert.ok(
      Number.isFinite(internal.nextSupervisorRetryAtMs) && internal.nextSupervisorRetryAtMs > h.now(),
      'runSupervisorTick 도중 설정된 nextSupervisorRetryAtMs 백오프가 보존되어야 한다',
    );
  } finally {
    await h.cleanup();
  }
});
