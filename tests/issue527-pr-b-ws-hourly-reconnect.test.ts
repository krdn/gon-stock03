import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { test, type TestContext } from 'node:test';
import { isKrxTradingDay, krxTradingDates } from '../shared/krx-calendar.ts';
import type { StoredBar } from '../shared/market-data.ts';
import {
  PaperAutopilot,
  computeOpeningWsSweepJitterOffsetMs,
} from '../server/autopilot/service.ts';
import { KisClient } from '../server/kis.ts';
import { MarketData } from '../server/market-data.ts';
import { MarketDataSync } from '../server/market-sync.ts';
import type { P0AlertNotifier } from '../server/notifier.ts';
import { PaperBroker } from '../server/paper.ts';
import {
  Realtime,
  assertPaperKisWsEndpoint,
  formatWsDisconnectedMessage,
  normalizeRfc6455CloseCode,
  type AutopilotRealtimeHooks,
  type SocketFactory,
} from '../server/realtime.ts';
import { Store } from '../server/store.ts';

const AES_KEY = '0123456789abcdef0123456789abcdef';
const AES_IV = '0123456789abcdef';

const FIXTURE_SECRETS = {
  appKey: 'FIXTURE_527B_APP_KEY_SYN',
  appSecret: 'FIXTURE_527B_APP_SECRET_SYN',
  cano: '00000000',
  product: '01',
  htsId: 'FIXTURE_527B_HTS_SYN',
  approvalPrefix: 'FIXTURE_527B_WS_APPROVAL_SYN',
} as const;

/**
 * 이슈 #527 PR-B 결정론 테스트용 모의 WebSocket 구현체.
 * - `closeWithCode(code, reason)`으로 실제 KIS VTS 서버의 정각 `code=1006` 절단을 재현한다.
 */
class FakeIssue527Socket extends EventEmitter {
  sent: string[] = [];
  closed = false;
  readyState = 1;

  send(raw: string) {
    this.sent.push(raw);
  }
  pong() {}
  ping() {}
  terminate() {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.emit('close');
  }
  closeWithCode(code?: unknown, reason?: unknown) {
    this.closed = true;
    this.readyState = 3;
    this.emit('close', code, reason);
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

async function flushMicrotasks(turns = 15): Promise<void> {
  const stepCount = Math.max(5, Math.ceil(turns / 3));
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
      sha256: 'd'.repeat(64),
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
    store.saveMorningScanSymbol(sym.code, bars.at(-1)!.date, 'cal-hash-527b', 'passed', bars);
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

/**
 * 이슈 #527 PR-B 통합 결정론 하네스 생성기.
 */
function createIssue527PrBHarness(opts: {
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
  const sockets: FakeIssue527Socket[] = [];
  const socketOpenedAtMs: number[] = [];
  const restCalls: Array<{ path: string; tr: string | null; code: string | null }> = [];
  const submittedOrders: Array<{ tr: string | null; body: Record<string, string> }> = [];
  const alerts: Array<{ eventType: string; title: string; detail: string }> = [];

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
      return Response.json({ access_token: 'MOCK_527B_ACCESS_TOKEN', expires_in: 86_400 });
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
      const sym = code ?? '034020';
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
          bstp_kor_isnm: '기계',
          sltr_yn: 'N',
          stck_shrn_iscd: sym,
        },
      });
    }
    if (pathname.endsWith('/inquire-asking-price-exp-ccn')) {
      const sym = code ?? '034020';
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
      const odno = String(527_000 + submittedOrders.length).padStart(10, '0');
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

  const connect = ((url: string) => {
    assertPaperKisWsEndpoint(url);
    const s = new FakeIssue527Socket();
    sockets.push(s);
    socketOpenedAtMs.push(readNow());
    return s;
  }) as unknown as SocketFactory;
  const sessionDate =
    opts.sessionDate ?? new Date(nowMs + 9 * 3_600_000).toISOString().slice(0, 10);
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
  let capturedHooks: AutopilotRealtimeHooks | undefined;
  const origSetHooks = realtime.setAutopilotHooks.bind(realtime);
  realtime.setAutopilotHooks = (hooks) => {
    capturedHooks = hooks;
    origSetHooks(hooks);
  };

  const market = new MarketData(store, kis);
  const sync = new MarketDataSync(store, kis, market, () => false);
  const notifier = {
    notifyP0(payload: { eventType: string; title: string; detail: string }) {
      alerts.push({
        eventType: payload.eventType,
        title: payload.title,
        detail: payload.detail,
      });
    },
  } as unknown as P0AlertNotifier;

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

  const setNow = (nextMs: number) => {
    nowMs = nextMs;
    opts.t.mock.timers.setTime(nextMs);
  };
  const advanceMs = (deltaMs: number) => {
    nowMs += deltaMs;
    if (opts.fakeAllTimers) {
      opts.t.mock.timers.tick(deltaMs);
    } else {
      opts.t.mock.timers.setTime(nowMs);
    }
  };

  const cleanup = async () => {
    autopilot.close();
    await autopilot.flushQueue().catch(() => {});
    sync.close();
    await sync.waitForIdle();
    realtime.stop(true);
    opts.t.mock.timers.reset();
    store.close();
  };

  return {
    store,
    kis,
    paper,
    realtime,
    autopilot,
    sockets,
    socketOpenedAtMs,
    restCalls,
    submittedOrders,
    alerts,
    mockState,
    now: readNow,
    setNow,
    advanceMs,
    getCapturedHooks: () => capturedHooks,
    cleanup,
  };
}

// ============================================================================
// 1. 14:00 재현 테스트: 보유 4종목(손절 여유 +4.5%, 체결 경과 7.1s <= 30s) 정각 code=1006 단절 시
//    supervisorRunning === true(35초 방어 폴링 지연)에도 <= 2.5초 비차단 재개설 + 단일 autoReconcile 복구
// ============================================================================
test('#527-B1: [14:00:06 정각 재현] 보유 4종목(손절 여유 +4.5%, 체결 7.1초 전 <= 30s) code=1006 1차 단절 시 supervisorRunning===true(35초 지연)에도 <=2.5초 내 비차단 WS 재개설 및 단일 autoReconcile로 live_ws 복귀(중복 paper.refresh 0회)', async (t) => {
  const h = createIssue527PrBHarness({
    t,
    initialNowMs: Date.parse('2026-12-10T13:59:50.000+09:00'),
    sessionDate: '2026-12-10',
    fakeAllTimers: true,
    random: () => 0.8, // 초기 1차 재연결 지터 2,200ms (<= 2,500ms)
  });
  try {
    const heldSpecs = [
      { code: '034020', name: '두산에너빌리티', sector: '기계', price: 104_500 },
      { code: '035720', name: '카카오', sector: '플랫폼', price: 104_500 },
      { code: '229200', name: 'KODEX 코스닥150', kind: 'etf' as const, sector: '지수', price: 104_500 },
      { code: '247540', name: '에코프로비엠', sector: '2차전지', price: 104_500 },
    ];
    h.mockState.positions = heldSpecs.map((s) => ({
      pdno: s.code,
      prdt_name: s.name,
      hldg_qty: '2',
      ord_psbl_qty: '2',
      pchs_avg_pric: '103500',
      prpr: String(s.price),
    }));
    seedMasterAndHistory(h.store, heldSpecs, '20261210');
    seedPreOpenBaseline(h.store, h.kis.accountFingerprint(), '2026-12-10', 10_000_000);
    h.autopilot.updatePolicy({
      expectedRevision: 1,
      policy: { useChandelierTrail: false, stopLossPct: 3.38, takeProfitPct: 12.0 }, // 손절선 ~100,000원 -> 현재가 104,500원 (+4.5% 여유)
    });

    await h.autopilot.arm({ adoptExistingHoldings: heldSpecs.map((s) => s.code) });
    const account = h.kis.accountFingerprint();
    const subscribedCodes = h.autopilot.snapshot().signalBook!.subscribedCodes;
    const ws1 = h.sockets[0]!;
    ws1.emit('open');
    ws1.acknowledgeAll(subscribedCodes, FIXTURE_SECRETS.htsId);
    await flushMicrotasks(25);
    await h.autopilot.flushQueue();
    assert.equal(h.autopilot.snapshot().wsMode, 'live_ws');
    assert.equal(h.mockState.approvalKeySeq, 1);

    // 13:59:58.984 KST에 4종목 모두 마지막 WS 체결 수신(손절선 정확히 100,000원, 현재가 104,500원 = +4.5% 여유 고정)
    const lastTickMs = Date.parse('2026-12-10T13:59:58.984+09:00');
    h.setNow(lastTickMs);
    for (const s of heldSpecs) {
      ws1.frame(buildWsPriceFrame(s.code, 104_500, 300_000, '135958', '20261210'));
    }
    await flushMicrotasks(15);
    for (const pos of h.store.autopilotPositions(account)) {
      h.store.saveAutopilotPosition(
        account,
        {
          ...pos,
          currentPrice: 104_500,
          effectiveStopPrice: 100_000,
          distanceToStopPct: 4.5,
          lastPriceObservedAt: new Date(lastTickMs).toISOString(),
          lastWsExchangeAtMs: lastTickMs,
          lastWsExchangeDay: '2026-12-10',
        },
        { syncOwners: false, bumpPriceObsSeq: false },
      );
    }

    // (A) 14:00:06.084 KST (체결 경과 정확히 7,100ms <= 30,000ms) code=1006 1차 단절 + 직후 수퍼바이저 틱 발화 시 fresh_yield 확인
    const drop1Ms = Date.parse('2026-12-10T14:00:06.084+09:00');
    assert.equal(drop1Ms - lastTickMs, 7_100);
    h.setNow(drop1Ms);
    const internal = h.autopilot as unknown as {
      lastDefensePollMs: number;
      supervisorRunning: boolean;
    };
    internal.lastDefensePollMs = -Infinity;

    const balanceBeforeDrop1 = h.restCalls.filter((c) => c.path.endsWith('/inquire-balance')).length;
    ws1.closeWithCode(1006, Buffer.from('', 'utf8'));

    assert.equal(h.autopilot.snapshot().wsMode, 'defense_only_rest');
    assert.equal(h.autopilot.snapshot().phase, 'defense_only_rest');
    assert.ok(
      h.autopilot
        .snapshot()
        .events.some(
          (e) =>
            e.kind === 'ws_mode' &&
            e.detail.includes('(code=1006, trigger=close)'),
        ),
      '정각 code=1006 단절 시 autopilot.events에 화이트리스트 종료 태그가 기록되어야 한다',
    );

    // 단절 +1,500ms 시점에 2초 주기 수퍼바이저 틱이 먼저 도착해도 obsAgeMs=8.6s<=30s, exchAgeMs=8.6s<=30s, +4.5%>1.0%이므로 fresh_yield!
    h.advanceMs(1_500);
    await h.autopilot.runSupervisorTick();
    await flushMicrotasks(15);
    assert.equal(
      h.restCalls.filter((c) => c.path.endsWith('/inquire-balance')).length,
      balanceBeforeDrop1,
      '7.1~8.6초 체결 경과(<=30s) 및 +4.5% 손절 여유에서는 stale_no_yield 없이 fresh_yield로 방어 폴링을 양보해야 한다',
    );

    // 이제 supervisorRunning === true(방어 폴링 35초 지연 중 상황 시뮬레이션)로 점유된 상태에서
    // 남은 700ms(총 2,200ms <= 2,500ms) 경과하여 wsReconnectTimer 발화!
    internal.supervisorRunning = true;
    try {
      h.advanceMs(700);
      await flushMicrotasks(25);

      // 35초 방어 폴링 종료를 기다리지 않고 <= 2.5초(2.2초) 시점에 즉시 ws2 비차단 개설 착수!
      assert.equal(h.sockets.length, 2, 'supervisorRunning===true 중에도 <=2.5초 내 비차단으로 ws2가 열려야 한다');
      assert.equal(
        h.socketOpenedAtMs[1]! - drop1Ms,
        2_200,
        '단절 후 정확히 2,200ms(<=2,500ms)에 비차단 WS 재개설이 시작되어야 한다',
      );
      assert.equal(
        h.mockState.approvalKeySeq,
        1,
        '1차 비차단 재개설은 REST 호출 0회로 당일 메모리 approval_key를 재사용해야 한다',
      );

      // 구독 ACK 수신 -> 단일 autoReconcile(paper.refresh(true) 정확히 1회) -> live_ws 복귀
      const ws2 = h.sockets[1]!;
      ws2.emit('open');
      ws2.acknowledgeAll(subscribedCodes, FIXTURE_SECRETS.htsId);
      await flushMicrotasks(30);
      await h.autopilot.flushQueue();

      assert.equal(h.autopilot.snapshot().wsMode, 'live_ws');
      assert.equal(h.autopilot.snapshot().phase, 'live_ws');
      assert.equal(
        h.restCalls.filter((c) => c.path.endsWith('/inquire-balance')).length,
        balanceBeforeDrop1 + 1,
        '중복 paper.refresh(true) 없이 단일 autoReconcile(잔고 조회 정확히 1회)로 live_ws에 복귀해야 한다',
      );
    } finally {
      internal.supervisorRunning = false;
    }
  } finally {
    await h.cleanup();
  }
});

// ============================================================================
// 2. 안전 경계 테스트 (1): near_stop(0.8%<=1.0%), 미구독 보유, unknown 주문, 2차 단절,
//    exchAgeMs>30s(nowIso 덮어쓰기 착시), 음수/미래 exchAgeMs 각 조건에서 0ms 즉시 방어 폴링
// ============================================================================
test('#527-B2a: [안전 경계 0ms 즉시 폴링] near_stop(0.8%)·미구독 보유·unknown 주문·2차 단절·exchAgeMs>30s·음수/미래 exchAgeMs에서는 양보 없이 즉시 runDefensePollOnce를 실행한다', async (t) => {
  const h = createIssue527PrBHarness({
    t,
    initialNowMs: Date.parse('2026-12-10T11:10:00.000+09:00'),
    sessionDate: '2026-12-10',
    fakeAllTimers: true,
    random: () => 0.5, // 1,750ms
  });
  try {
    h.mockState.positions = [
      {
        pdno: '034020',
        prdt_name: '두산에너빌리티',
        hldg_qty: '2',
        ord_psbl_qty: '2',
        pchs_avg_pric: '100000',
        prpr: '105000',
      },
    ];
    h.mockState.quotes.set('034020', {
      price: 105_000,
      upper: 130_000,
      lower: 70_000,
      tickSize: 100,
    });
    seedMasterAndHistory(
      h.store,
      [{ code: '034020', name: '두산에너빌리티', sector: '기계' }],
      '20261210',
    );
    seedPreOpenBaseline(h.store, h.kis.accountFingerprint(), '2026-12-10', 10_000_000);
    await h.autopilot.arm({ adoptExistingHoldings: ['034020'] });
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
      wsReconnectAttempts: number;
      enterDefenseOnly(reason: string): void;
      checkRuntimeSafetyGuards(dayIso: string): void;
    };
    const countBalance = () =>
      h.restCalls.filter((c) => c.path.endsWith('/inquire-balance')).length;
    const basePos = () => h.store.autopilotPosition(account, '034020')!;

    const resetFirstDisconnect = (atMs: number) => {
      h.setNow(atMs);
      h.getCapturedHooks()?.onReady?.();
      internal.lastDefensePollMs = -Infinity;
      internal.enterDefenseOnly('정각 세션 리셋 (code=1006, trigger=close)');
    };

    // 1) near_stop (0.8% <= 1.0%: effectiveStop=100,000원, currentPrice=100,800원) -> near_stop_no_yield 즉시 폴링
    let tCursor = Date.parse('2026-12-10T11:11:00.000+09:00');
    resetFirstDisconnect(tCursor);
    h.store.saveAutopilotPosition(
      account,
      {
        ...basePos(),
        currentPrice: 100_800,
        effectiveStopPrice: 100_000,
        lastPriceObservedAt: new Date(tCursor).toISOString(),
        lastWsExchangeAtMs: tCursor,
        lastWsExchangeDay: '2026-12-10',
      },
      { syncOwners: false, bumpPriceObsSeq: false },
    );
    let before = countBalance();
    await h.autopilot.runSupervisorTick();
    await h.autopilot.flushQueue();
    assert.equal(countBalance(), before + 1, 'near_stop(0.8% <= 1.0%)에서는 0ms 즉시 방어 폴링을 실행해야 한다');

    // 2) exchAgeMs > 30s (lastPriceObservedAt은 nowIso 덮어쓰기로 0ms이나 lastWsExchangeAtMs가 30,500ms 전) -> 즉시 폴링
    tCursor = Date.parse('2026-12-10T11:12:00.000+09:00');
    resetFirstDisconnect(tCursor);
    h.store.saveAutopilotPosition(
      account,
      {
        ...basePos(),
        currentPrice: 105_000,
        effectiveStopPrice: 100_000,
        lastPriceObservedAt: new Date(tCursor).toISOString(),
        lastWsExchangeAtMs: tCursor - 30_500,
        lastWsExchangeDay: '2026-12-10',
      },
      { syncOwners: false, bumpPriceObsSeq: false },
    );
    before = countBalance();
    await h.autopilot.runSupervisorTick();
    await h.autopilot.flushQueue();
    assert.equal(countBalance(), before + 1, 'exchAgeMs > 30,000ms이면 nowIso 덮어쓰기 착시를 거부하고 즉시 폴링해야 한다');

    // 3) 음수/미래 exchAgeMs (lastWsExchangeAtMs = tCursor + 1,500ms -> exchAgeMs = -1,500ms < 0) -> 즉시 폴링
    tCursor = Date.parse('2026-12-10T11:13:00.000+09:00');
    resetFirstDisconnect(tCursor);
    h.store.saveAutopilotPosition(
      account,
      {
        ...basePos(),
        currentPrice: 105_000,
        effectiveStopPrice: 100_000,
        lastPriceObservedAt: new Date(tCursor).toISOString(),
        lastWsExchangeAtMs: tCursor + 1_500,
        lastWsExchangeDay: '2026-12-10',
      },
      { syncOwners: false, bumpPriceObsSeq: false },
    );
    before = countBalance();
    await h.autopilot.runSupervisorTick();
    await h.autopilot.flushQueue();
    assert.equal(countBalance(), before + 1, '음수/미래 exchAgeMs(< 0)는 양보를 거부하고 즉시 폴링해야 한다');

    // 4) 2차 단절(wsReconnectAttempts === 2) -> 즉시 폴링
    tCursor = Date.parse('2026-12-10T11:14:00.000+09:00');
    resetFirstDisconnect(tCursor);
    h.store.saveAutopilotPosition(
      account,
      {
        ...basePos(),
        currentPrice: 105_000,
        effectiveStopPrice: 100_000,
        lastPriceObservedAt: new Date(tCursor).toISOString(),
        lastWsExchangeAtMs: tCursor,
        lastWsExchangeDay: '2026-12-10',
      },
      { syncOwners: false, bumpPriceObsSeq: false },
    );
    internal.wsReconnectAttempts = 2;
    before = countBalance();
    await h.autopilot.runSupervisorTick();
    await h.autopilot.flushQueue();
    assert.equal(countBalance(), before + 1, '2차 이상 단절(wsReconnectAttempts >= 2)은 즉시 폴링해야 한다');

    // 5) 미해결 unknown 로컬 주문 존재 -> 즉시 폴링
    tCursor = Date.parse('2026-12-10T11:15:00.000+09:00');
    resetFirstDisconnect(tCursor);
    h.store.saveAutopilotPosition(
      account,
      {
        ...basePos(),
        currentPrice: 105_000,
        effectiveStopPrice: 100_000,
        lastPriceObservedAt: new Date(tCursor).toISOString(),
        lastWsExchangeAtMs: tCursor,
        lastWsExchangeDay: '2026-12-10',
      },
      { syncOwners: false, bumpPriceObsSeq: false },
    );
    const unknownOrderId = randomUUID();
    h.store.savePaper({
      requestId: unknownOrderId,
      brokerId: '0000527999',
      organization: '01234',
      code: '034020',
      side: 'buy',
      price: 105_000,
      qty: 1,
      status: 'unknown',
      tradeDate: '20261210',
      createdAt: new Date(tCursor).toISOString(),
      filled: 0,
      remaining: 1,
      message: '응답 불명 주문',
    });
    let unknownPollCalls = 0;
    const bypassSafety = t.mock.method(internal, 'checkRuntimeSafetyGuards', () => {});
    const pollSpy = t.mock.method(h.autopilot, 'runDefensePollOnce', async () => {
      unknownPollCalls += 1;
    });
    await h.autopilot.runSupervisorTick();
    pollSpy.mock.restore();
    bypassSafety.mock.restore();
    assert.equal(unknownPollCalls, 1, '미해결 unknown 주문 존재 시 양보 없이 즉시 runDefensePollOnce를 호출해야 한다');
    h.store.savePaper({
      ...h.store.findPaperOrder(unknownOrderId)!,
      status: 'cancelled',
      remaining: 0,
    });

    // 6) 미구독 관리 보유종목 존재 -> 즉시 폴링
    tCursor = Date.parse('2026-12-10T11:16:00.000+09:00');
    resetFirstDisconnect(tCursor);
    h.store.saveAutopilotPosition(
      account,
      {
        ...basePos(),
        code: '900099',
        name: '미구독보유',
        currentPrice: 105_000,
        effectiveStopPrice: 100_000,
        lastPriceObservedAt: new Date(tCursor).toISOString(),
        lastWsExchangeAtMs: tCursor,
        lastWsExchangeDay: '2026-12-10',
      },
      { syncOwners: false, bumpPriceObsSeq: false },
    );
    before = countBalance();
    await h.autopilot.runSupervisorTick();
    await h.autopilot.flushQueue();
    assert.equal(countBalance(), before + 1, '미구독 관리 보유종목이 존재하면 양보 없이 즉시 방어 폴링해야 한다');
  } finally {
    await h.cleanup();
  }
});

// ============================================================================
// 2. 안전 경계 테스트 (2): 비차단 1차 WS 재개설 도중 disarm() / haltInternal() / afterCloseBuffer
//    발생 시 wsEstablishSeq 무효화 및 stopAutopilot(expectedGen) 소켓 정리(좀비 연결 0건)
// ============================================================================
test('#527-B2b: [비차단 개설 무효화·소켓 정리] 비차단 1차 WS 재개설 도중 disarm()·haltInternal()·afterCloseBuffer 발생 시 wsEstablishSeq 무효화 및 좀비 소켓 0건을 보장한다', async (t) => {
  for (const mode of ['disarm', 'halt', 'afterCloseBuffer'] as const) {
    const h = createIssue527PrBHarness({
      t,
      initialNowMs: Date.parse('2026-12-10T15:25:00.000+09:00'),
      sessionDate: '2026-12-10',
      fakeAllTimers: true,
      random: () => 0, // 1,000ms
    });
    try {
      seedMasterAndHistory(
        h.store,
        [{ code: '034020', name: '두산에너빌리티', sector: '기계' }],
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

      const internal = h.autopilot as unknown as {
        supervisorRunning: boolean;
        wsEstablishSeq: number;
      };

      // startAutopilot으로 새 소켓(ws2)이 생성된 직후 비동기 경계 전에 disarm / halt / afterCloseBuffer 경합 유발!
      const origStartAutopilot = h.realtime.startAutopilot.bind(h.realtime);
      let triggerMidEstablishRace = false;
      h.realtime.startAutopilot = (codes, ownerGen) => {
        origStartAutopilot(codes, ownerGen);
        if (triggerMidEstablishRace) {
          triggerMidEstablishRace = false;
          if (mode === 'disarm') {
            h.autopilot.disarm({ reason: '비차단 WS 개설 중 해제 경합' });
          } else if (mode === 'halt') {
            h.autopilot.onRiskHalt();
          } else {
            // afterCloseBuffer: 15:40:05 KST 도달 후 동일 armGeneration 내에서 마감 소켓 종료
            h.setNow(Date.parse('2026-12-10T15:40:05.000+09:00'));
          }
        }
      };

      ws1.closeWithCode(1006, '');
      const seqBeforeTimer = internal.wsEstablishSeq;
      internal.supervisorRunning = true;
      triggerMidEstablishRace = true;
      try {
        h.advanceMs(1_000);
        await flushMicrotasks(25);
      } finally {
        internal.supervisorRunning = false;
      }

      if (mode === 'afterCloseBuffer') {
        await h.autopilot.runSupervisorTick();
        await flushMicrotasks(25);
      }

      assert.equal(h.sockets.length, 2, `${mode}: 비차단 재개설 소켓 생성 시도 자체는 진입했어야 한다`);
      const ws2 = h.sockets[1]!;
      assert.equal(ws2.closed, true, `${mode}: 무효화된 비차단 개설 소켓(ws2)은 즉시 닫혀 좀비 연결이 0건이어야 한다`);
      assert.equal(
        h.realtime.isSocketOpen(),
        false,
        `${mode}: Realtime에 열린 활성 소켓이 남아 있으면 안 된다`,
      );
      assert.equal(
        h.realtime.socketOwner(),
        null,
        `${mode}: stopAutopilot 정리 후 socketOwner가 null이어야 한다`,
      );
      assert.ok(
        internal.wsEstablishSeq > seqBeforeTimer,
        `${mode}: wsEstablishSeq가 증가·무효화되어야 한다`,
      );
      assert.equal(
        h.autopilot.snapshot().wsMode,
        'idle',
        `${mode}: 종료 후 wsMode가 connecting/defense_only_rest로 역전되지 않고 idle을 유지해야 한다`,
      );
    } finally {
      await h.cleanup();
    }
  }
});

// ============================================================================
// 2. 안전 경계 테스트 (3): isAutoReconciling() 중 소켓 닫힘(isSocketOpen()===false) 시 양보 거부,
//    활성 소켓 양보 시 lastDefensePollMs 미갱신(onReconcileFailed 직후 즉시 방어 폴링 재개),
//    near_stop/미구독 보유분의 kis.quote() 손절 점검 유지
// ============================================================================
test('#527-B2c: [isAutoReconciling 양보 안전성] 활성 열린 소켓에서만 양보·lastDefensePollMs 미갱신·onReconcileFailed 즉시 재개 및 소켓 닫힘(isSocketOpen===false)/near_stop 손절 점검 무공백을 보장한다', async (t) => {
  const h = createIssue527PrBHarness({
    t,
    initialNowMs: Date.parse('2026-12-10T10:20:00.000+09:00'),
    sessionDate: '2026-12-10',
    fakeAllTimers: true,
    random: () => 0,
  });
  try {
    h.mockState.positions = [
      {
        pdno: '034020',
        prdt_name: '두산에너빌리티',
        hldg_qty: '2',
        ord_psbl_qty: '2',
        pchs_avg_pric: '100000',
        prpr: '105000',
      },
    ];
    h.mockState.quotes.set('034020', {
      price: 105_000,
      upper: 130_000,
      lower: 70_000,
      tickSize: 100,
    });
    seedMasterAndHistory(
      h.store,
      [{ code: '034020', name: '두산에너빌리티', sector: '기계' }],
      '20261210',
    );
    seedPreOpenBaseline(h.store, h.kis.accountFingerprint(), '2026-12-10', 10_000_000);
    await h.autopilot.arm({ adoptExistingHoldings: ['034020'] });
    const account = h.kis.accountFingerprint();
    const subscribedCodes = h.autopilot.snapshot().signalBook!.subscribedCodes;
    const ws1 = h.sockets[0]!;
    ws1.emit('open');
    ws1.acknowledgeAll(subscribedCodes, FIXTURE_SECRETS.htsId);
    await flushMicrotasks(25);
    await h.autopilot.flushQueue();
    assert.equal(h.autopilot.snapshot().wsMode, 'live_ws');

    const internal = h.autopilot as unknown as { lastDefensePollMs: number };
    const countBalance = () =>
      h.restCalls.filter((c) => c.path.endsWith('/inquire-balance')).length;

    // 1) 단절 후 새 소켓(ws2)이 열려 autoReconcile(paper.refresh(true)) 진행 중일 때:
    //    - isAutoReconciling() === true && isSocketOpen() === true
    //    - runDefensePollOnce()는 중복 paper.refresh(true)를 양보하고 lastDefensePollMs를 절대 갱신하지 않음
    //    - 이어 autoReconcile이 실패(onReconcileFailed)하면 minIntervalMs 지연 없이 즉시 방어 폴링이 실행됨!
    h.advanceMs(10_000);
    const savedLastPollMs = h.now() - 10_000;
    internal.lastDefensePollMs = savedLastPollMs;
    ws1.closeWithCode(1006, '');

    let rejectReconcileBalance!: (err: Error) => void;
    let interceptReconcileOnce = true;
    h.mockState.beforeEndpoint = async (pathname) => {
      if (pathname.endsWith('/inquire-balance') && interceptReconcileOnce) {
        interceptReconcileOnce = false;
        await new Promise<void>((_, reject) => {
          rejectReconcileBalance = reject;
        });
      }
    };

    h.advanceMs(1_000);
    await flushMicrotasks(20);
    assert.equal(h.sockets.length, 2);
    const ws2 = h.sockets[1]!;
    ws2.emit('open');
    ws2.acknowledgeAll(subscribedCodes, FIXTURE_SECRETS.htsId);
    await flushMicrotasks(15);

    assert.equal(h.realtime.isAutoReconciling(), true);
    assert.equal(h.realtime.isSocketOpen(), true);
    const balanceDuringReconcile = countBalance();

    // 활성 열린 소켓 autoReconcile 중 runDefensePollOnce 호출 -> 양보!
    await h.autopilot.runDefensePollOnce();
    await h.autopilot.flushQueue();
    assert.equal(
      countBalance(),
      balanceDuringReconcile,
      '열린 활성 소켓 autoReconcile 진행 중에는 중복 paper.refresh(true)를 양보해야 한다',
    );
    assert.equal(
      internal.lastDefensePollMs,
      savedLastPollMs,
      '양보 시 lastDefensePollMs를 절대 선갱신하면 안 된다',
    );

    // autoReconcile 실패(onReconcileFailed) -> minIntervalMs 대기 없이 마이크로태스크에서 즉시 방어 폴링 재개!
    h.mockState.beforeEndpoint = null;
    rejectReconcileBalance(new Error('simulated VTS transient balance error'));
    await flushMicrotasks(40);
    await h.autopilot.flushQueue();
    assert.equal(h.autopilot.snapshot().wsMode, 'defense_only_rest');
    assert.equal(
      countBalance(),
      balanceDuringReconcile + 1,
      'lastDefensePollMs 미갱신 덕분에 onReconcileFailed 직후 minIntervalMs 추가 지연 없이 즉시 방어 폴링이 실행되어야 한다',
    );

    // 2) autoReconcile 도중 소켓이 끊겨(isSocketOpen() === false) 구세대 paper.refresh(true)만 잔류 중인 경우:
    //    runDefensePollOnce()가 양보를 거부하고 즉시 방어 폴링을 수행해야 한다!
    // 2차 백오프(60s) 경과로 ws3 재연결
    h.advanceMs(60_000);
    await h.autopilot.runSupervisorTick();
    await flushMicrotasks(20);
    const ws3 = h.sockets.at(-1)!;
    let releaseStaleReconcile!: () => void;
    let interceptStaleReconcileOnce = true;
    h.mockState.beforeEndpoint = async (pathname) => {
      if (pathname.endsWith('/inquire-balance') && interceptStaleReconcileOnce) {
        interceptStaleReconcileOnce = false;
        await new Promise<void>((resolve) => {
          releaseStaleReconcile = resolve;
        });
      }
    };
    ws3.emit('open');
    ws3.acknowledgeAll(subscribedCodes, FIXTURE_SECRETS.htsId);
    await flushMicrotasks(15);
    assert.equal(h.realtime.isAutoReconciling(), true);
    assert.equal(h.realtime.isSocketOpen(), true);

    // 09:00:02.194 유형: autoReconcile 진행 중 소켓 절단 -> isAutoReconciling()은 여전히 true이나 isSocketOpen() === false!
    ws3.closeWithCode(1006, '');
    assert.equal(h.realtime.isAutoReconciling(), true, '잔류 refresh 완료 전에는 isAutoReconciling()이 아직 true');
    assert.equal(h.realtime.isSocketOpen(), false, '소켓 단절 직후 isSocketOpen()은 즉시 false여야 한다');
    assert.equal(h.realtime.isActiveSocketAutoReconciling(), false);

    h.mockState.beforeEndpoint = null;
    releaseStaleReconcile();
    await flushMicrotasks(25);
    // 잔류 autoReconcile과 동일한 동기 시나리오 검증을 위해 isAutoReconciling=true & isSocketOpen=false 상태 모사
    const autoRecStub = t.mock.method(h.realtime, 'isAutoReconciling', () => true);
    assert.equal(h.realtime.isSocketOpen(), false);
    const beforeClosedSocketPoll = countBalance();
    await h.autopilot.runDefensePollOnce();
    await h.autopilot.flushQueue();
    autoRecStub.mock.restore();

    assert.equal(
      countBalance(),
      beforeClosedSocketPoll + 1,
      'isAutoReconciling()===true여도 isSocketOpen()===false이면 양보를 거부하고 즉시 방어 폴링을 실행해야 한다',
    );

    // 3) 활성 열린 소켓 autoReconcile 중에도 near_stop(<=1.0%) 보유 종목이 손절선을 이탈하면 중복 refresh 없이 kis.quote()로 보호매도 집행!
    h.advanceMs(60_000);
    await h.autopilot.runSupervisorTick();
    await flushMicrotasks(20);
    const ws4 = h.sockets.at(-1)!;
    let releaseNearStopReconcile!: () => void;
    let holdNearStopReconcile = true;
    h.mockState.beforeEndpoint = async (pathname) => {
      if (pathname.endsWith('/inquire-balance') && holdNearStopReconcile) {
        holdNearStopReconcile = false;
        await new Promise<void>((resolve) => {
          releaseNearStopReconcile = resolve;
        });
      }
    };
    ws4.emit('open');
    ws4.acknowledgeAll(subscribedCodes, FIXTURE_SECRETS.htsId);
    await flushMicrotasks(15);
    assert.equal(h.realtime.isActiveSocketAutoReconciling(), true);

    const posBeforeDrop = h.store.autopilotPosition(account, '034020')!;
    h.store.saveAutopilotPosition(
      account,
      {
        ...posBeforeDrop,
        currentPrice: 100_500, // 손절선 100,000원 대비 +0.5% (near_stop <= 1.0%)
        effectiveStopPrice: 100_000,
      },
      { syncOwners: false, bumpPriceObsSeq: false },
    );
    h.mockState.quotes.set('034020', {
      price: 99_200, // 손절선 이탈!
      upper: 130_000,
      lower: 70_000,
      tickSize: 100,
    });

    h.mockState.beforeEndpoint = null;
    const quoteBeforeNearStop = h.restCalls.filter((c) => c.path.endsWith('/inquire-price')).length;
    await h.autopilot.runDefensePollOnce();
    releaseNearStopReconcile();
    await flushMicrotasks(40);
    await h.autopilot.flushQueue();

    assert.ok(
      h.restCalls.filter((c) => c.path.endsWith('/inquire-price')).length > quoteBeforeNearStop,
      '활성 autoReconcile 중에도 near_stop(<=1.0%) 종목은 kis.quote() 손절 점검이 생략되면 안 된다',
    );
    assert.equal(
      h.submittedOrders.filter((o) => o.tr === 'VTTC0011U' && o.body.PDNO === '034020').length,
      1,
      'near_stop 보유 종목이 손절선 이하로 하락하면 autoReconcile 중에도 보호매도(VTTC0011U)가 즉시 발주되어야 한다',
    );
  } finally {
    await h.cleanup();
  }
});

// ============================================================================
// 3. 개장 스윕 지터 테스트: pre_open_ready -> 09:00:00 첫 연결만 09:00:07.0~08.5 지터 정렬 적용,
//    장중 11:00:06 단절 재연결은 <= 3,000ms 내 즉시 재연결 유지
// ============================================================================
test('#527-B3: [개장 스윕 지터 한정] 09:00:00 개장 첫 연결(pre_open_ready->09:00:00)만 09:00:07.0~08.5 KST로 정렬되고(허위 feed_degraded 0건), 장중 11:00:06 단절은 <=3,000ms 즉시 재연결을 유지한다', async (t) => {
  assert.equal(computeOpeningWsSweepJitterOffsetMs(0), 7_000);
  assert.equal(computeOpeningWsSweepJitterOffsetMs(0.5), 7_750);
  assert.equal(computeOpeningWsSweepJitterOffsetMs(1), 8_500);
  assert.equal(computeOpeningWsSweepJitterOffsetMs(Number.NaN), 7_000);
  assert.equal(computeOpeningWsSweepJitterOffsetMs(-1), 7_000);
  assert.equal(computeOpeningWsSweepJitterOffsetMs(2), 7_000);

  const h = createIssue527PrBHarness({
    t,
    initialNowMs: Date.parse('2026-12-10T08:50:00.000+09:00'),
    sessionDate: '2026-12-10',
    fakeAllTimers: true,
    random: () => 0.5, // 개장 지터 7,750ms (09:00:07.750), 장중 1차 단절 지터 1,750ms (<= 3,000ms)
  });
  try {
    seedMasterAndHistory(
      h.store,
      [{ code: '034020', name: '두산에너빌리티', sector: '기계' }],
      '20261210',
    );
    seedPreOpenBaseline(h.store, h.kis.accountFingerprint(), '2026-12-10', 10_000_000);

    const preSnap = await h.autopilot.arm({});
    assert.equal(preSnap.phase, 'pre_open_ready');
    assert.equal(h.sockets.length, 0);

    // 09:00:00.500 KST 개장 직후 수퍼바이저 틱: 09:00:07.750까지 개장 스윕 회피 지터 대기!
    h.setNow(Date.parse('2026-12-10T09:00:00.500+09:00'));
    await h.autopilot.runSupervisorTick();
    await flushMicrotasks(15);
    assert.equal(h.sockets.length, 0, '09:00:00.500에는 정각 스윕 창(00~06s) 회피를 위해 아직 소켓을 열지 않아야 한다');
    assert.equal(h.autopilot.hasActiveOpeningWsJitterTimer(), true);
    assert.equal(
      h.alerts.filter((a) => a.eventType === 'feed_degraded').length,
      0,
      '개장 지터 대기 중 허위 feed_degraded P0 알림이 발송되면 안 된다',
    );

    // 09:00:06.999 KST까지 여전히 미개설 (09:00:00.500에서 +6,499ms 타이머 전진)
    h.advanceMs(6_499);
    await flushMicrotasks(15);
    assert.equal(h.sockets.length, 0);

    // 09:00:07.750 KST (+751ms 전진, 09:00:07.0 ~ 09:00:08.5 창 내!) 도달 시 전용 타이머가 즉시 첫 WS 소켓 개설!
    h.advanceMs(751);
    await flushMicrotasks(30);
    assert.equal(h.sockets.length, 1, '09:00:07.750(07.0~08.5 창)에 정확히 개장 첫 WS 소켓이 열려야 한다');
    assert.equal(
      h.socketOpenedAtMs[0],
      Date.parse('2026-12-10T09:00:07.750+09:00'),
    );
    assert.equal(h.autopilot.hasActiveOpeningWsJitterTimer(), false);

    const subscribedCodes = h.autopilot.snapshot().signalBook!.subscribedCodes;
    const ws1 = h.sockets[0]!;
    ws1.emit('open');
    ws1.acknowledgeAll(subscribedCodes, FIXTURE_SECRETS.htsId);
    await flushMicrotasks(25);
    await h.autopilot.flushQueue();
    assert.equal(h.autopilot.snapshot().wsMode, 'live_ws');
    assert.equal(h.autopilot.snapshot().phase, 'live_ws');

    // 장중 11:00:06.000 KST 정각 단절: 개장 스윕 지터(7~8.5s)가 적용되지 않고 1,750ms(<= 3,000ms) 내 즉시 재연결!
    const intradayDropMs = Date.parse('2026-12-10T11:00:06.000+09:00');
    h.setNow(intradayDropMs);
    ws1.closeWithCode(1006, '');
    assert.equal(h.autopilot.snapshot().wsMode, 'defense_only_rest');

    h.advanceMs(1_750);
    await flushMicrotasks(25);
    assert.equal(h.sockets.length, 2, '장중 11:00:06 단절은 <=3,000ms(1,750ms) 내 즉시 재연결되어야 한다');
    assert.ok(
      h.socketOpenedAtMs[1]! - intradayDropMs <= 3_000,
      '장중 단절 재연결 지연은 3,000ms 이하여야 한다',
    );
  } finally {
    await h.cleanup();
  }
});

// ============================================================================
// 4. WS 종료 코드 화이트리스트 테스트 (realtime.ts):
//    code=1006, trigger=close 태그 노출 · safeReason 공개 메시지 완전 미포함 ·
//    code=null/범위 외 코드(999, 5000) 기본 문구 보존 · console.warn 예외 격리
// ============================================================================
test('#527-B4: [WS 종료 코드 화이트리스트] code=1006·trigger=close 태그 노출, safeReason(시크릿 유사 문자열 포함) 공개 메시지 완전 미포함, code=null·범위 외(999/5000) 기본 문구 유지 및 console.warn 예외 격리를 검증한다', async (t) => {
  // 순수 화이트리스트 헬퍼 경계 검증
  assert.equal(normalizeRfc6455CloseCode(1000), 1000);
  assert.equal(normalizeRfc6455CloseCode(1006), 1006);
  assert.equal(normalizeRfc6455CloseCode(4999), 4999);
  assert.equal(normalizeRfc6455CloseCode(999), null);
  assert.equal(normalizeRfc6455CloseCode(5000), null);
  assert.equal(normalizeRfc6455CloseCode(-1006), null);
  assert.equal(normalizeRfc6455CloseCode(1006.5), null);
  assert.equal(normalizeRfc6455CloseCode(null), null);
  assert.equal(normalizeRfc6455CloseCode(undefined), null);
  assert.equal(normalizeRfc6455CloseCode('1006'), null);

  assert.equal(
    formatWsDisconnectedMessage('close', 1006),
    '실시간 연결끊김 · REST 대조 필요 (code=1006, trigger=close)',
  );
  assert.equal(
    formatWsDisconnectedMessage('error', 1006),
    '실시간 연결끊김 · REST 대조 필요 (code=1006, trigger=error)',
  );
  assert.equal(
    formatWsDisconnectedMessage('injected_trigger', 1006),
    '실시간 연결끊김 · REST 대조 필요',
  );
  assert.equal(
    formatWsDisconnectedMessage('close', null),
    '실시간 연결끊김 · REST 대조 필요',
  );
  assert.equal(
    formatWsDisconnectedMessage('close', 999),
    '실시간 연결끊김 · REST 대조 필요',
  );
  assert.equal(
    formatWsDisconnectedMessage('close', 5000),
    '실시간 연결끊김 · REST 대조 필요',
  );
  assert.equal(
    formatWsDisconnectedMessage('close', 1006.5),
    '실시간 연결끊김 · REST 대조 필요',
  );
  assert.equal(
    formatWsDisconnectedMessage('close', Number.NaN),
    '실시간 연결끊김 · REST 대조 필요',
  );

  const h = createIssue527PrBHarness({
    t,
    initialNowMs: Date.parse('2026-12-10T12:00:00.000+09:00'),
    sessionDate: '2026-12-10',
    fakeAllTimers: true,
  });
  const warnLines: string[] = [];
  let throwOnWarn = false;
  const warnMock = t.mock.method(console, 'warn', (...args: unknown[]) => {
    if (throwOnWarn) {
      throw new Error('simulated console.warn sink failure');
    }
    warnLines.push(args.map(String).join(' '));
  });

  try {
    h.mockState.positions = [
      {
        pdno: '000660',
        prdt_name: 'SK하이닉스',
        hldg_qty: '1',
        ord_psbl_qty: '1',
        pchs_avg_pric: '80000',
        prpr: '85000',
      },
    ];
    seedMasterAndHistory(
      h.store,
      [
        { code: '000660', name: 'SK하이닉스', sector: '반도체' },
        { code: '034020', name: '두산에너빌리티', sector: '기계' },
      ],
      '20261210',
    );
    seedPreOpenBaseline(h.store, h.kis.accountFingerprint(), '2026-12-10', 10_000_000);
    await h.autopilot.arm({ adoptExistingHoldings: ['000660'] });
    const subscribedCodes = h.autopilot.snapshot().signalBook!.subscribedCodes;

    const connectReadySocket = async (): Promise<FakeIssue527Socket> => {
      if (h.sockets.length === 0 || h.sockets.at(-1)!.closed) {
        h.advanceMs(65_000);
        await h.autopilot.runSupervisorTick();
        await flushMicrotasks(20);
      }
      const sock = h.sockets.at(-1)!;
      sock.emit('open');
      sock.acknowledgeAll(subscribedCodes, FIXTURE_SECRETS.htsId);
      await flushMicrotasks(25);
      await h.autopilot.flushQueue();
      assert.equal(h.autopilot.snapshot().wsMode, 'live_ws');
      return sock;
    };

    // 1) code=1006 + 시크릿 유사/임의 문자열 reason -> 공개 메시지에는 (code=1006, trigger=close)만 노출되고 reason 문자열은 0글자!
    const secretLikeReason = `REMOTE_SECRET_REASON_MARKER Bearer=eyJhbGciOiJIUzI1NiJ9 approval=${FIXTURE_SECRETS.approvalPrefix}_1 hts=${FIXTURE_SECRETS.htsId} key=${AES_KEY}`;
    const ws1006 = await connectReadySocket();
    ws1006.closeWithCode(1006, Buffer.from(secretLikeReason, 'utf8'));

    assert.equal(
      h.realtime.status().message,
      '실시간 연결끊김 · REST 대조 필요 (code=1006, trigger=close)',
    );
    for (const ev of h.autopilot.snapshot().events) {
      assert.equal(ev.detail.includes('REMOTE_SECRET_REASON_MARKER'), false);
      assert.equal(ev.detail.includes('eyJhbGciOiJIUzI1NiJ9'), false);
      assert.equal(ev.detail.includes(FIXTURE_SECRETS.htsId), false);
      assert.equal(ev.detail.includes(AES_KEY), false);
    }
    for (const alert of h.alerts) {
      assert.equal(alert.detail.includes('REMOTE_SECRET_REASON_MARKER'), false);
      assert.equal(alert.detail.includes('eyJhbGciOiJIUzI1NiJ9'), false);
    }
    assert.equal(warnLines.length, 1);
    const logged1006 = JSON.parse(warnLines[0]!) as Record<string, unknown>;
    assert.equal(logged1006.code, 1006);
    assert.equal(logged1006.trigger, 'close');
    assert.equal(String(logged1006.reason).includes('REMOTE_SECRET_REASON_MARKER'), true);
    assert.equal(String(logged1006.reason).includes(FIXTURE_SECRETS.htsId), false);

    // 2) code=null / 범위 외 코드(999, 5000) -> 기존 기본 문구 100% 보존
    for (const invalidCode of [null, 999, 5000]) {
      const wsInvalid = await connectReadySocket();
      wsInvalid.closeWithCode(invalidCode, Buffer.from('OUT_OF_RANGE_REASON', 'utf8'));
      assert.equal(
        h.realtime.status().message,
        '실시간 연결끊김 · REST 대조 필요',
        `code=${String(invalidCode)}에서는 부가 태그 없이 기존 기본 문구를 유지해야 한다`,
      );
      assert.equal(h.realtime.status().message.includes('OUT_OF_RANGE_REASON'), false);
    }

    // 3) console.warn 예외 발생 시에도 예외 전파 없이 Fail-Closed 전이 및 화이트리스트 태그 보존
    const wsThrow = await connectReadySocket();
    throwOnWarn = true;
    assert.doesNotThrow(() => {
      wsThrow.closeWithCode(1006, Buffer.from('LOGGER_THROW_SECRET', 'utf8'));
    });
    throwOnWarn = false;
    assert.equal(h.realtime.status().phase, 'disconnected');
    assert.equal(h.realtime.status().ordersAllowed, false);
    assert.equal(
      h.realtime.status().message,
      '실시간 연결끊김 · REST 대조 필요 (code=1006, trigger=close)',
    );
    assert.equal(h.autopilot.snapshot().wsMode, 'defense_only_rest');
  } finally {
    warnMock.mock.restore();
    await h.cleanup();
  }
});

// ============================================================================
// 5. Fail-Closed 불변 테스트 (조건 1):
//    onReady() 수렴(양방향 구독 ACK 2종 + reconcileInternal 완료) 전 live_ws 승격·신규 매수 0건 불변
// ============================================================================
test('#527-B5: [Fail-Closed 불변] 구독 ACK 2종(H0STCNT0+H0STCNI9) 및 autoReconcile(onReady) 완전 수렴 전까지 live_ws 승격·신규 매수가 0건이며 protectiveOnlyLatch 캡이 유지된다', async (t) => {
  const h = createIssue527PrBHarness({
    t,
    initialNowMs: Date.parse('2026-12-10T10:00:00.000+09:00'),
    sessionDate: '2026-12-10',
    fakeAllTimers: true,
    random: () => 0,
  });
  try {
    h.mockState.positions = [
      {
        pdno: '000660',
        prdt_name: 'SK하이닉스',
        hldg_qty: '1',
        ord_psbl_qty: '1',
        pchs_avg_pric: '80000',
        prpr: '85000',
      },
    ];
    seedMasterAndHistory(
      h.store,
      [
        { code: '000660', name: 'SK하이닉스', sector: '반도체' },
        { code: '034020', name: '두산에너빌리티', sector: '기계' },
      ],
      '20261210',
    );
    seedPreOpenBaseline(h.store, h.kis.accountFingerprint(), '2026-12-10', 10_000_000);
    await h.autopilot.arm({ adoptExistingHoldings: ['000660'] });
    const subscribedCodes = h.autopilot.snapshot().signalBook!.subscribedCodes;
    const cand = h.autopilot.snapshot().signalBook!.candidates.find((c) => c.code === '034020')!;
    const breakoutPrice = Math.ceil(cand.entryTriggerPrice) + 3_000;

    // 1) 초기 연결 중 H0STCNT0 단일 ACK만 도착하고 H0STCNI9 미도착 상태 -> live_ws 승격 불가, 돌파 틱 매수 0건
    const ws1 = h.sockets[0]!;
    ws1.emit('open');
    for (const code of subscribedCodes) {
      ws1.frame(JSON.stringify({ header: { tr_id: 'H0STCNT0', tr_key: code }, body: { rt_cd: '0' } }));
    }
    ws1.frame(buildWsPriceFrame('034020', breakoutPrice, 800_000, '100001', '20261210'));
    await flushMicrotasks(25);
    await h.autopilot.flushQueue();
    assert.notEqual(h.autopilot.snapshot().wsMode, 'live_ws');
    assert.notEqual(h.autopilot.snapshot().phase, 'live_ws');
    assert.equal(h.realtime.status().ordersAllowed, false);
    assert.equal(h.submittedOrders.length, 0, 'H0STCNI9 ACK 전 신규 매수는 0건이어야 한다');

    // 2) H0STCNI9 ACK 도착으로 autoReconcile(paper.refresh(true)) 진행 중(onReady 전) -> 여전히 live_ws 승격 불가, 매수 0건!
    let releaseReconcile!: () => void;
    let blockReconcile = true;
    h.mockState.beforeEndpoint = async (pathname) => {
      if (pathname.endsWith('/inquire-balance') && blockReconcile) {
        blockReconcile = false;
        await new Promise<void>((resolve) => {
          releaseReconcile = resolve;
        });
      }
    };
    ws1.frame(
      JSON.stringify({
        header: { tr_id: 'H0STCNI9', tr_key: FIXTURE_SECRETS.htsId },
        body: { rt_cd: '0', output: { key: AES_KEY, iv: AES_IV } },
      }),
    );
    await flushMicrotasks(15);
    assert.equal(h.realtime.isAutoReconciling(), true);
    assert.notEqual(h.autopilot.snapshot().wsMode, 'live_ws');
    assert.notEqual(h.autopilot.snapshot().phase, 'live_ws');

    ws1.frame(buildWsPriceFrame('034020', breakoutPrice, 900_000, '100002', '20261210'));
    await flushMicrotasks(20);
    assert.equal(h.submittedOrders.length, 0, 'autoReconcile 수렴(onReady) 전 돌파 시세로 매수가 나가면 안 된다');

    // 3) autoReconcile 수렴 완료(onReady) 시점에야 비로소 live_ws 승격
    h.mockState.beforeEndpoint = null;
    releaseReconcile();
    await flushMicrotasks(30);
    await h.autopilot.flushQueue();
    assert.equal(h.autopilot.snapshot().wsMode, 'live_ws');
    assert.equal(h.autopilot.snapshot().phase, 'live_ws');
    assert.equal(h.realtime.status().phase, 'ready');
    ws1.frame(buildWsPriceFrame(subscribedCodes[0]!, 85_000, 910_000, '100000', '20261210'));
    assert.equal(h.realtime.status().ordersAllowed, true);

    // 4) protectiveOnlyLatch 활성화 상태에서 단절 후 비차단 1차 재연결 및 onReady 수렴 시에도 phase는 protective_only로 캡 고정!
    (h.autopilot as unknown as { protectiveOnlyLatch: boolean; phase: string }).protectiveOnlyLatch = true;
    (h.autopilot as unknown as { phase: string }).phase = 'protective_only';
    ws1.closeWithCode(1006, '');
    assert.equal(h.autopilot.snapshot().phase, 'protective_only');

    h.advanceMs(1_000);
    await flushMicrotasks(20);
    const ws2 = h.sockets[1]!;
    ws2.emit('open');
    ws2.acknowledgeAll(['000660'], FIXTURE_SECRETS.htsId);
    await flushMicrotasks(25);
    await h.autopilot.flushQueue();

    assert.equal(h.autopilot.snapshot().wsMode, 'live_ws');
    assert.equal(
      h.autopilot.snapshot().phase,
      'protective_only',
      'protectiveOnlyLatch===true인 동안 onReady가 호출되어도 phase는 절대 live_ws로 승격되면 안 된다',
    );
    ws2.frame(buildWsPriceFrame('000660', 120_000, 1_100_000, '100001', '20261210'));
    h.getCapturedHooks()?.onTick?.({
      code: '034020',
      price: breakoutPrice,
      volume: 1_100_000,
      time: h.now(),
      receivedAtMs: h.now(),
      seq: 99,
      event: '20261210:1100000',
      stopped: false,
      generation: 2,
      revision: 2,
      reconciledRevision: 2,
    });
    await flushMicrotasks(25);
    await h.autopilot.flushQueue();
    assert.equal(
      h.submittedOrders.filter((o) => o.tr === 'VTTC0012U').length,
      0,
      'protective_only 래치 중에는 live_ws 복구 후에도 신규 매수가 0건이어야 한다',
    );
  } finally {
    await h.cleanup();
  }
});

// ============================================================================
// 6. 추가 안전 불변식 검증: 비차단 1차 재개설 4대 공통 안전 가드(Lease 상실·고우선순위 큐·protectiveOnlyLatch 필터·단일비행 직렬화)
//    및 개장 지터(09:00:00~09:00:08.5) 중 이월 near_stop 보유종목 손절 보호매도 무공백 확인
// ============================================================================
test('#527-B6: [공통 안전 가드·직렬화·개장 이월 손절 무공백] 비차단 1차 재개설 시 Lease·고우선순위 큐·protectiveOnlyLatch·wsEstablishInFlight 직렬화를 강제하고, 개장 지터 대기 중 near_stop 이월 보유종목 손절을 즉시 집행한다', async (t) => {
  // (1) 비차단 1차 재개설 공통 안전 가드 & 단일-비행 직렬화
  {
    const h = createIssue527PrBHarness({
      t,
      initialNowMs: Date.parse('2026-12-10T10:30:00.000+09:00'),
      sessionDate: '2026-12-10',
      fakeAllTimers: true,
      random: () => 0, // 1,000ms
    });
    try {
      h.mockState.positions = [
        {
          pdno: '034020',
          prdt_name: '두산에너빌리티',
          hldg_qty: '2',
          ord_psbl_qty: '2',
          pchs_avg_pric: '100000',
          prpr: '105000',
        },
      ];
      seedMasterAndHistory(
        h.store,
        [
          { code: '034020', name: '두산에너빌리티', sector: '기계' },
          { code: '005930', name: '삼성전자', sector: '전자' },
        ],
        '20261210',
      );
      seedPreOpenBaseline(h.store, h.kis.accountFingerprint(), '2026-12-10', 10_000_000);
      await h.autopilot.arm({ adoptExistingHoldings: ['034020'] });
      const subscribedCodes = h.autopilot.snapshot().signalBook!.subscribedCodes;
      assert.ok(subscribedCodes.includes('034020'));
      assert.ok(subscribedCodes.includes('005930'));

      const ws1 = h.sockets[0]!;
      ws1.emit('open');
      ws1.acknowledgeAll(subscribedCodes, FIXTURE_SECRETS.htsId);
      await flushMicrotasks(25);
      await h.autopilot.flushQueue();
      assert.equal(h.autopilot.snapshot().wsMode, 'live_ws');

      const internal = h.autopilot as unknown as {
        supervisorRunning: boolean;
        wsEstablishInFlight: boolean;
        pendingReconnect: boolean;
        protectiveOnlyLatch: boolean;
        phase: string;
        queue: { hasHighPriorityPendingOrActive: () => boolean };
        accountLease: { verifyActiveOwnershipOnDisk: () => boolean };
      };

      // (a) wsEstablishInFlight === true 또는 queue.hasHighPriorityPendingOrActive() === true일 때는 비차단 중복 개설 없이 pendingReconnect로 위임
      ws1.closeWithCode(1006, '');
      internal.supervisorRunning = true;
      internal.wsEstablishInFlight = true;
      h.advanceMs(1_000);
      await flushMicrotasks(15);
      assert.equal(h.sockets.length, 1, 'wsEstablishInFlight===true 중에는 중복 소켓 개설을 차단해야 한다');
      assert.equal(internal.pendingReconnect, true, '직렬화 대기 시 pendingReconnect로 위임되어야 한다');
      internal.wsEstablishInFlight = false;
      internal.pendingReconnect = false;
      internal.supervisorRunning = false;

      await h.autopilot.runSupervisorTick();
      await flushMicrotasks(20);
      const ws2 = h.sockets[1]!;
      ws2.emit('open');
      ws2.acknowledgeAll(subscribedCodes, FIXTURE_SECRETS.htsId);
      await flushMicrotasks(25);
      await h.autopilot.flushQueue();
      assert.equal(h.autopilot.snapshot().wsMode, 'live_ws');

      // (b) protectiveOnlyLatch === true일 때 비차단 재개설은 비보유 후보(005930)를 제외하고 보유종목(034020)만 구독해야 한다
      internal.protectiveOnlyLatch = true;
      internal.phase = 'protective_only';
      ws2.closeWithCode(1006, '');
      internal.supervisorRunning = true;
      h.advanceMs(1_000);
      await flushMicrotasks(20);
      internal.supervisorRunning = false;

      assert.equal(h.sockets.length, 3);
      assert.deepEqual(
        h.realtime.autopilotSubscribedCodes(),
        ['034020'],
        'protectiveOnlyLatch 중 비차단 재개설은 관리 보유종목만 구독 필터링해야 한다',
      );
      const ws3 = h.sockets[2]!;
      ws3.emit('open');
      ws3.acknowledgeAll(['034020'], FIXTURE_SECRETS.htsId);
      await flushMicrotasks(25);
      await h.autopilot.flushQueue();

      // (c) 비차단 재개설 직전 accountLease 소유권 상실 감지 시 소켓을 열지 않고 즉시 무장 해제(lease_lost)해야 한다
      ws3.closeWithCode(1006, '');
      const leaseStub = t.mock.method(internal.accountLease, 'verifyActiveOwnershipOnDisk', () => false);
      internal.supervisorRunning = true;
      h.advanceMs(1_000);
      await flushMicrotasks(20);
      internal.supervisorRunning = false;
      leaseStub.mock.restore();

      assert.equal(h.sockets.length, 3, 'Lease 소유권 상실 시 비차단 소켓 개설이 0건이어야 한다');
      assert.equal(h.autopilot.snapshot().armed, false);
      assert.equal(h.realtime.socketOwner(), null);
    } finally {
      await h.cleanup();
    }
  }

  // (2) 개장 스윕 지터 대기(09:00:00~09:00:08.5) 중 이월 near_stop 보유종목 손절 보호매도 무공백
  {
    const h = createIssue527PrBHarness({
      t,
      initialNowMs: Date.parse('2026-12-10T08:50:00.000+09:00'),
      sessionDate: '2026-12-10',
      fakeAllTimers: true,
      random: () => 1, // 개장 지터 8,500ms (09:00:08.500)
    });
    try {
      h.mockState.positions = [
        {
          pdno: '034020',
          prdt_name: '두산에너빌리티',
          hldg_qty: '2',
          ord_psbl_qty: '2',
          pchs_avg_pric: '104000',
          prpr: '101000',
        },
      ];
      seedMasterAndHistory(
        h.store,
        [{ code: '034020', name: '두산에너빌리티', sector: '기계' }],
        '20261210',
      );
      seedPreOpenBaseline(h.store, h.kis.accountFingerprint(), '2026-12-10', 10_000_000);
      h.autopilot.updatePolicy({
        expectedRevision: 1,
        policy: { useChandelierTrail: false, stopLossPct: 3.5 }, // 손절선 100,360원 -> 장전가 101,000원(+0.64% <= 1.0% near_stop)
      });
      await h.autopilot.arm({ adoptExistingHoldings: ['034020'] });
      assert.equal(h.autopilot.snapshot().phase, 'pre_open_ready');

      // 개장 직후 시초가가 손절선(100,360원) 이하인 98,500원으로 갭하락한 상황
      h.mockState.quotes.set('034020', {
        price: 98_500,
        upper: 130_000,
        lower: 70_000,
        tickSize: 100,
      });

      h.setNow(Date.parse('2026-12-10T09:00:01.000+09:00'));
      await h.autopilot.runSupervisorTick();
      await flushMicrotasks(40);
      await h.autopilot.flushQueue();

      assert.equal(h.sockets.length, 0, '09:00:01.000 개장 지터 창 내부에서는 아직 WS 소켓을 열지 않아야 한다');
      assert.equal(
        h.submittedOrders.filter((o) => o.tr === 'VTTC0011U' && o.body.PDNO === '034020').length,
        1,
        '개장 지터 대기 중에도 near_stop 이월 보유종목이 손절선을 이탈하면 즉시 보호매도가 집행되어야 한다',
      );
      assert.equal(
        h.alerts.filter((a) => a.eventType === 'feed_degraded').length,
        0,
        '개장 지터 중 허위 feed_degraded 알림은 0건이어야 한다',
      );
    } finally {
      await h.cleanup();
    }
  }
});

// ============================================================================
// 7. PR #577 1R 독립 감사 보완 회귀 테스트 (Major 1 · Minor 1 · Minor 2):
//    - Major 1: 구세대 잔류 autoReconcile 뒤늦은 실패/완료 시 onReconcileFailed 미발화(1차 빠른 재연결 보존 및 신세대 소켓 상태 역전 방지)
//    - Minor 1: runSupervisorTick의 connecting 활성 autoReconcile 양보 시 yieldedToAutoReconcile=true 기록 -> onReconcileFailed 0ms 즉시 방어 폴링 재개
//    - Minor 2: tryEstablishWsOrFallback 중 15:30~15:40 정규장 종료 및 15:40+ 마감 버퍼 진입 시 즉시 wsMode='idle' 정리
// ============================================================================
test('#527-B7a: [PR #577 1R 감사 Major 1] 구세대 잔류 autoReconcile 지연 종료가 onReconcileFailed를 재발화하지 않아 1차 빠른 재연결(attempts=1)과 신세대 활성 소켓(connecting->live_ws)을 100% 보존한다', async (t) => {
  const h = createIssue527PrBHarness({
    t,
    initialNowMs: Date.parse('2026-12-10T10:00:00.000+09:00'),
    sessionDate: '2026-12-10',
    fakeAllTimers: true,
    random: () => 0.2, // 1차 재연결 지터 1,300ms
  });
  try {
    h.mockState.positions = [
      {
        pdno: '034020',
        prdt_name: '두산에너빌리티',
        hldg_qty: '2',
        ord_psbl_qty: '2',
        pchs_avg_pric: '100000',
        prpr: '105000',
      },
    ];
    h.mockState.quotes.set('034020', {
      price: 105_000,
      upper: 130_000,
      lower: 70_000,
      tickSize: 100,
    });
    seedMasterAndHistory(
      h.store,
      [{ code: '034020', name: '두산에너빌리티', sector: '기계' }],
      '20261210',
    );
    seedPreOpenBaseline(h.store, h.kis.accountFingerprint(), '2026-12-10', 10_000_000);
    await h.autopilot.arm({ adoptExistingHoldings: ['034020'] });
    const subscribedCodes = h.autopilot.snapshot().signalBook!.subscribedCodes;
    const internal = h.autopilot as unknown as {
      wsReconnectAttempts: number;
      wsInitialFastReconnectPending: boolean;
      nextWsReconnectAtMs: number;
    };

    // --- 반례 A: ws1이 autoReconcile 진행 중 단절되고, 재연결 타이머(1,300ms) 발화 전에 구세대 refresh가 실패/완료됨 ---
    const ws1 = h.sockets[0]!;
    let rejectGen1Balance!: (err: Error) => void;
    let holdGen1Once = true;
    h.mockState.beforeEndpoint = async (pathname) => {
      if (pathname.endsWith('/inquire-balance') && holdGen1Once) {
        holdGen1Once = false;
        await new Promise<void>((_, reject) => {
          rejectGen1Balance = reject;
        });
      }
    };
    ws1.emit('open');
    ws1.acknowledgeAll(subscribedCodes, FIXTURE_SECRETS.htsId);
    await flushMicrotasks(15);
    assert.equal(h.realtime.isAutoReconciling(), true);

    // t = +200ms: 정각 스윕(code=1006)으로 ws1 단절 -> wsReconnectAttempts = 1, 1,300ms 빠른 재연결 예약
    h.advanceMs(200);
    const dropAMs = h.now();
    ws1.closeWithCode(1006, '');
    assert.equal(internal.wsReconnectAttempts, 1);
    assert.equal(internal.wsInitialFastReconnectPending, true);
    assert.equal(internal.nextWsReconnectAtMs, dropAMs + 1_300);
    const alertsAfterDropA = h.alerts.filter((a) => a.eventType === 'feed_degraded').length;

    // t = +500ms(타이머 만료 전): 구세대 ws1의 잔류 refresh가 실패 반환!
    h.mockState.beforeEndpoint = null;
    h.advanceMs(300);
    rejectGen1Balance(new Error('stale gen1 balance failure after close'));
    await flushMicrotasks(30);

    assert.equal(
      internal.wsReconnectAttempts,
      1,
      '구세대 autoReconcile 실패가 onReconcileFailed를 중복 호출해 wsReconnectAttempts를 2(60초 백오프)로 올리면 안 된다',
    );
    assert.equal(internal.wsInitialFastReconnectPending, true);
    assert.equal(internal.nextWsReconnectAtMs, dropAMs + 1_300);
    assert.equal(h.alerts.filter((a) => a.eventType === 'feed_degraded').length, alertsAfterDropA);

    // 남은 1,000ms(총 1,300ms) 경과 시 예정대로 즉시 ws2 빠른 재연결 완수!
    h.advanceMs(1_000);
    await flushMicrotasks(25);
    assert.equal(h.sockets.length, 2, '1,300ms 빠른 재연결 타이머가 파괴되지 않고 정확히 ws2를 열어야 한다');
    const ws2 = h.sockets[1]!;
    ws2.emit('open');
    ws2.acknowledgeAll(subscribedCodes, FIXTURE_SECRETS.htsId);
    await flushMicrotasks(25);
    await h.autopilot.flushQueue();
    assert.equal(h.autopilot.snapshot().wsMode, 'live_ws');

    // --- 반례 B: ws2의 autoReconcile이 지연되는 중 단절 -> 비차단 1차 재개설로 신세대 ws3가 connecting 대기 -> 뒤늦게 ws2의 잔류 refresh 실패 ---
    h.advanceMs(5_000);
    let rejectGen2Balance!: (err: Error) => void;
    let holdGen2Once = true;
    h.mockState.beforeEndpoint = async (pathname) => {
      if (pathname.endsWith('/inquire-balance') && holdGen2Once) {
        holdGen2Once = false;
        await new Promise<void>((_, reject) => {
          rejectGen2Balance = reject;
        });
      }
    };
    (h.realtime as unknown as { autoReconcile(): Promise<unknown> }).autoReconcile();
    await flushMicrotasks(15);
    assert.equal(h.realtime.isAutoReconciling(), true);

    ws2.closeWithCode(1006, '');
    assert.equal(h.autopilot.snapshot().wsMode, 'defense_only_rest');
    const alertsAfterDropB = h.alerts.filter((a) => a.eventType === 'feed_degraded').length;

    // 구세대(ws2)의 refresh가 PaperBroker 직렬 큐를 아직 점유 중인 상태에서 +1,300ms 경과 -> 신세대 ws3 개설(connecting) 및 ACK 수신!
    h.mockState.beforeEndpoint = null;
    h.advanceMs(1_300);
    await flushMicrotasks(25);
    assert.equal(h.sockets.length, 3);
    const ws3 = h.sockets[2]!;
    ws3.emit('open');
    ws3.acknowledgeAll(subscribedCodes, FIXTURE_SECRETS.htsId);
    await flushMicrotasks(20);
    assert.equal(
      h.autopilot.snapshot().wsMode,
      'connecting',
      '구세대 refresh가 PaperBroker 큐를 점유 중일 때 신세대 ws3는 connecting 상태에서 자기 차례를 대기한다',
    );

    // 이제 뒤늦게 구세대 ws2의 잔류 refresh가 실패 반환되어도 onReconcileFailed로 역전되지 않고,
    // 직후 큐에서 풀린 신세대 ws3의 autoReconcile이 수렴해 정상 live_ws로 승격되어야 한다!
    rejectGen2Balance(new Error('delayed stale gen2 refresh failure while ws3 connecting'));
    await flushMicrotasks(40);
    await h.autopilot.flushQueue();

    assert.equal(
      h.autopilot.snapshot().wsMode,
      'live_ws',
      '구세대 잔류 autoReconcile 실패가 신세대 활성 소켓(ws3)을 defense_only_rest로 역전시키지 않고 live_ws 수렴을 보존해야 한다',
    );
    assert.equal(h.autopilot.snapshot().phase, 'live_ws');
    assert.equal(internal.wsReconnectAttempts, 0);
    assert.equal(
      h.alerts.filter((a) => a.eventType === 'feed_degraded').length,
      alertsAfterDropB,
      '구세대 잔류 대조 종료로 허위 feed_degraded 경보가 추가 발송되면 안 된다',
    );
  } finally {
    await h.cleanup();
  }
});

test('#527-B7b: [PR #577 1R 감사 Minor 1] runSupervisorTick의 connecting 활성 autoReconcile 양보 시 yieldedToAutoReconcile=true를 기록해 onReconcileFailed 직후 2초 타이머 대기 없이 0ms 즉시 방어 폴링을 재개한다', async (t) => {
  const h = createIssue527PrBHarness({
    t,
    initialNowMs: Date.parse('2026-12-10T11:00:00.000+09:00'),
    sessionDate: '2026-12-10',
    fakeAllTimers: true,
    random: () => 0, // 1,000ms
  });
  try {
    h.mockState.positions = [
      {
        pdno: '034020',
        prdt_name: '두산에너빌리티',
        hldg_qty: '2',
        ord_psbl_qty: '2',
        pchs_avg_pric: '100000',
        prpr: '105000',
      },
    ];
    h.mockState.quotes.set('034020', {
      price: 105_000,
      upper: 130_000,
      lower: 70_000,
      tickSize: 100,
    });
    seedMasterAndHistory(
      h.store,
      [{ code: '034020', name: '두산에너빌리티', sector: '기계' }],
      '20261210',
    );
    seedPreOpenBaseline(h.store, h.kis.accountFingerprint(), '2026-12-10', 10_000_000);
    await h.autopilot.arm({ adoptExistingHoldings: ['034020'] });
    const subscribedCodes = h.autopilot.snapshot().signalBook!.subscribedCodes;
    const ws1 = h.sockets[0]!;
    ws1.emit('open');
    ws1.acknowledgeAll(subscribedCodes, FIXTURE_SECRETS.htsId);
    await flushMicrotasks(25);
    await h.autopilot.flushQueue();
    assert.equal(h.autopilot.snapshot().wsMode, 'live_ws');

    const internal = h.autopilot as unknown as {
      lastDefensePollMs: number;
      yieldedToAutoReconcile: boolean;
    };
    const countBalance = () =>
      h.restCalls.filter((c) => c.path.endsWith('/inquire-balance')).length;

    const dropMs = Date.parse('2026-12-10T11:00:10.000+09:00');
    h.setNow(dropMs);
    internal.lastDefensePollMs = dropMs - 10_000;
    ws1.closeWithCode(1006, '');

    // +1,000ms: ws2 connecting 진입 및 ACK 수신 -> autoReconcile이 느린 잔고 조회에서 6,000ms 이상 대기 중
    let rejectConnectingReconcile!: (err: Error) => void;
    let holdConnectingOnce = true;
    h.mockState.beforeEndpoint = async (pathname) => {
      if (pathname.endsWith('/inquire-balance') && holdConnectingOnce) {
        holdConnectingOnce = false;
        await new Promise<void>((_, reject) => {
          rejectConnectingReconcile = reject;
        });
      }
    };
    h.advanceMs(1_000);
    await flushMicrotasks(20);
    const ws2 = h.sockets[1]!;
    ws2.emit('open');
    ws2.acknowledgeAll(subscribedCodes, FIXTURE_SECRETS.htsId);
    await flushMicrotasks(15);
    assert.equal(h.autopilot.snapshot().wsMode, 'connecting');
    assert.equal(h.realtime.isActiveSocketAutoReconciling(), true);

    // 단절 시점으로부터 6,500ms(>= minIntervalMs 6,000ms) 시점에 runSupervisorTick() 실행 -> connecting 양보!
    h.setNow(dropMs + 6_500);
    const balanceWhileYielding = countBalance();
    await h.autopilot.runSupervisorTick();
    await flushMicrotasks(15);
    assert.equal(countBalance(), balanceWhileYielding, 'connecting 중 활성 autoReconcile에 양보해야 한다');
    assert.equal(
      internal.yieldedToAutoReconcile,
      true,
      'connecting 분기 양보 시에도 yieldedToAutoReconcile=true가 기록되어야 한다',
    );

    // 시계 전진(advanceMs)이나 수동 runSupervisorTick() 호출 없이 autoReconcile 실패 즉시(0ms 마이크로태스크) 방어 폴링 재개!
    h.mockState.beforeEndpoint = null;
    rejectConnectingReconcile(new Error('connecting autoReconcile failed after supervisor yield'));
    await flushMicrotasks(40);
    await h.autopilot.flushQueue();

    assert.equal(h.autopilot.snapshot().wsMode, 'defense_only_rest');
    assert.equal(
      countBalance(),
      balanceWhileYielding + 1,
      'connecting 양보 후 onReconcileFailed 발생 시 2초 타이머 대기 없이 0ms 즉시 방어 폴링이 실행되어야 한다',
    );
  } finally {
    await h.cleanup();
  }
});

test('#527-B7c: [PR #577 1R 감사 Minor 2] tryEstablishWsOrFallback의 startAutopilot 직후 15:30 정규장 종료 및 15:40 마감 버퍼 진입 시 후속 틱 없이도 즉시 wsMode=idle로 정리한다', async (t) => {
  for (const [idx, boundaryIso] of [
    '2026-12-10T15:30:00.500+09:00',
    '2026-12-10T15:40:05.000+09:00',
  ].entries()) {
    await t.test(`boundary=${boundaryIso}`, async (subT) => {
      const h = createIssue527PrBHarness({
        t: subT,
        initialNowMs: Date.parse('2026-12-10T15:29:58.000+09:00'),
        sessionDate: '2026-12-10',
        fakeAllTimers: true,
        random: () => idx * 0, // 1,000ms
      });
      try {
        seedMasterAndHistory(
          h.store,
          [{ code: '034020', name: '두산에너빌리티', sector: '기계' }],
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

        const origStartAutopilot = h.realtime.startAutopilot.bind(h.realtime);
        let jumpToBoundary = false;
        h.realtime.startAutopilot = (codes, ownerGen) => {
          origStartAutopilot(codes, ownerGen);
          if (jumpToBoundary) {
            jumpToBoundary = false;
            h.setNow(Date.parse(boundaryIso));
          }
        };

        const internal = h.autopilot as unknown as { supervisorRunning: boolean };
        ws1.closeWithCode(1006, '');
        internal.supervisorRunning = true;
        jumpToBoundary = true;
        try {
          h.advanceMs(1_000);
          await flushMicrotasks(25);
        } finally {
          internal.supervisorRunning = false;
        }

        assert.equal(h.sockets[1]?.closed, true, `${boundaryIso}: 경계 이탈 소켓이 즉시 닫혀야 한다`);
        assert.equal(h.realtime.socketOwner(), null);
        assert.equal(
          h.autopilot.snapshot().wsMode,
          'idle',
          `${boundaryIso}: stopAutopilot 직후 wsMode가 'connecting'으로 잔류하지 않고 즉시 'idle'로 정리되어야 한다`,
        );
      } finally {
        await h.cleanup();
      }
    });
  }
});
