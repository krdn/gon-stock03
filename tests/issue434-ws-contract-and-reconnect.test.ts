import assert from 'node:assert/strict';
import { createCipheriv, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { test, type TestContext } from 'node:test';
import { isKrxTradingDay, krxTradingDates } from '../shared/krx-calendar.ts';
import type { StoredBar } from '../shared/market-data.ts';
import { PaperAutopilot } from '../server/autopilot/service.ts';
import { KisClient } from '../server/kis.ts';
import { MarketData } from '../server/market-data.ts';
import { MarketDataSync } from '../server/market-sync.ts';
import type { P0AlertNotifier } from '../server/notifier.ts';
import { PaperBroker } from '../server/paper.ts';
import { Realtime, assertPaperKisWsEndpoint, type SocketFactory } from '../server/realtime.ts';
import { Store } from '../server/store.ts';

const AES_KEY = '0123456789abcdef0123456789abcdef';
const AES_IV = '0123456789abcdef';

const FIXTURE_SECRETS = {
  appKey: 'FIXTURE_434_APP_KEY_1100',
  appSecret: 'FIXTURE_434_APP_SECRET_2200',
  cano: '87654321',
  product: '01',
  htsId: 'FIXTURE_434_HTS_3300',
  approvalPrefix: 'FIXTURE_434_WS_APPROVAL_4400',
} as const;

class FakeIssue434Socket extends EventEmitter {
  sent: string[] = [];
  pongs: string[] = [];
  pings = 0;
  closed = false;
  readyState = 1; // WebSocket.OPEN

  send(raw: string) {
    this.sent.push(raw);
  }
  pong(raw: string) {
    this.pongs.push(raw);
  }
  ping() {
    this.pings += 1;
  }
  terminate() {
    this.closed = true;
    this.readyState = 3; // WebSocket.CLOSED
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

async function flushMicrotasks(turns = 10, tickZero?: () => void): Promise<void> {
  const stepCount = Math.max(4, Math.ceil(turns / 3));
  for (let i = 0; i < stepCount; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    tickZero?.();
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

function buildEncryptedNoticeFrame(
  rows: string[][],
  countOverride?: string,
  trailingPlainSuffix = '',
): string {
  const plain = rows.map((r) => r.join('^')).join('^') + trailingPlainSuffix;
  const cipher = createCipheriv('aes-256-cbc', AES_KEY, AES_IV);
  const b64 = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]).toString('base64');
  const countStr = countOverride ?? String(rows.length).padStart(3, '0');
  return `1|H0STCNI9|${countStr}|${b64}`;
}

function makeKisNoticeRow(
  width: number,
  opts: {
    custId?: string;
    acntNo?: string;
    orderNo?: string;
    symbol?: string;
    qty?: string;
    noticeKind?: string;
  } = {},
): string[] {
  const row = Array(width).fill('0');
  row[0] = opts.custId ?? FIXTURE_SECRETS.htsId;
  row[1] = opts.acntNo ?? `${FIXTURE_SECRETS.cano}${FIXTURE_SECRETS.product}`;
  row[2] = opts.orderNo ?? '0000161300';
  row[8] = opts.symbol ?? 'A000660  ';
  row[9] = opts.qty ?? '2';
  row[13] = opts.noticeKind ?? '1';
  if (width >= 23) {
    row[22] = '';
  }
  return row;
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
    store.saveMorningScanSymbol(sym.code, bars.at(-1)!.date, 'cal-hash-434', 'passed', bars);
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

function createIssue434Harness(opts: {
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
  const sockets: FakeIssue434Socket[] = [];
  const restCalls: Array<{ path: string; tr: string | null; code: string | null }> = [];
  const submittedOrders: Array<{ tr: string | null; body: Record<string, string> }> = [];
  const alerts: Array<Parameters<P0AlertNotifier['notifyP0']>[0]> = [];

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
      return Response.json({ access_token: 'MOCK_434_ACCESS_TOKEN', expires_in: 86_400 });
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
      return Response.json({ rt_cd: '0', output1 });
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
      const odno = String(161_300 + submittedOrders.length).padStart(10, '0');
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
    const sock = new FakeIssue434Socket();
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
    notifyP0: (event: Parameters<P0AlertNotifier['notifyP0']>[0]) => {
      alerts.push(event);
    },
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
    random: opts.random ?? (() => 0),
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
    alerts,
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

test('#434-1: [15:13:27 KST 재현] 23/25필드 패딩·접두어 H0STCNI9 접수(CNTG_YN=1) 20ms 직후 체결(CNTG_YN=2) 연속 도착 시 DEFENSE_ONLY 오발동 0회·중간 ordersAllowed 미개방·중복 refresh 없이 최신 리비전으로 수렴한다', async (t) => {
  const h = createIssue434Harness({
    t,
    initialNowMs: Date.parse('2026-12-10T15:13:20+09:00'),
    sessionDate: '2026-12-10',
  });
  try {
    h.mockState.positions = [
      {
        pdno: '000660',
        prdt_name: 'SK하이닉스',
        hldg_qty: '2',
        ord_psbl_qty: '2',
        pchs_avg_pric: '90000',
        prpr: '90000',
      },
    ];
    seedMasterAndHistory(
      h.store,
      [{ code: '000660', name: 'SK하이닉스', sector: '반도체' }],
      '20261210',
    );
    seedPreOpenBaseline(h.store, h.kis.accountFingerprint(), '2026-12-10', 10_000_000);

    await h.autopilot.arm({ adoptExistingHoldings: ['000660'] });
    const subscribedCodes = h.autopilot.snapshot().signalBook!.subscribedCodes;
    const ws = h.sockets[0]!;
    ws.emit('open');
    ws.acknowledgeAll(subscribedCodes, FIXTURE_SECRETS.htsId);
    await flushMicrotasks(30);
    await h.autopilot.flushQueue();

    assert.equal(h.autopilot.snapshot().wsMode, 'live_ws');
    assert.equal(h.realtime.status().ordersAllowed, false); // 아직 신선한 시세 전
    h.setNow(Date.parse('2026-12-10T15:13:27+09:00'));
    ws.frame(buildWsPriceFrame('000660', 90_500, 10_000, '151327', '20261210'));

    const balanceCallsBefore = h.restCalls.filter((c) => c.path.endsWith('/inquire-balance')).length;
    const midFlightOrdersAllowedSnapshots: boolean[] = [];
    let ccldCallCount = 0;

    let releaseFirstRefreshCcld!: () => void;
    const firstRefreshCcldGate = new Promise<void>((resolve) => {
      releaseFirstRefreshCcld = resolve;
    });

    h.mockState.beforeEndpoint = async (pathname) => {
      if (pathname.endsWith('/inquire-daily-ccld')) {
        ccldCallCount += 1;
        if (ccldCallCount === 1) {
          await firstRefreshCcldGate;
          midFlightOrdersAllowedSnapshots.push(h.realtime.status().ordersAllowed);
        }
      }
    };

    // 1) 15:13:27.000 접수 통보(CNTG_YN='1', 23필드 + A000660 패딩 + 10B 주문번호 패딩) 수신
    ws.frame(
      buildEncryptedNoticeFrame([
        makeKisNoticeRow(23, {
          orderNo: '0000161300',
          symbol: 'A000660  ',
          qty: '2',
          noticeKind: '1',
        }),
      ]),
    );
    await flushMicrotasks(15);
    assert.equal(h.realtime.status().ordersAllowed, false);
    assert.equal(h.autopilot.snapshot().wsMode, 'live_ws', '계약 오류 DEFENSE_ONLY 오발동 금지');

    // 2) 20ms 뒤 1차 REST 대조 진행 중 체결 통보(CNTG_YN='2', 25필드) 연속 수신 + 잔고 0주 청산 완료 반영
    h.advanceMs(20);
    h.mockState.positions = [];
    h.mockState.cash = 10_181_000;
    ws.frame(
      buildEncryptedNoticeFrame([
        makeKisNoticeRow(25, {
          orderNo: '0000161300',
          symbol: '000660   ',
          qty: '2',
          noticeKind: '2',
        }),
      ]),
    );
    assert.equal(h.realtime.status().ordersAllowed, false);

    // 1차 대조 해제 → noticeRevision 전진 감지 후 중간 ordersAllowed 개방 없이 즉시 2차 재대조로 수렴
    releaseFirstRefreshCcld();
    await flushMicrotasks(60);
    await h.autopilot.flushQueue();

    assert.deepEqual(
      midFlightOrdersAllowedSnapshots,
      [false],
      '중간 회차 대조 중에는 ordersAllowed가 절대 개방되면 안 된다',
    );
    assert.equal(h.autopilot.snapshot().wsMode, 'live_ws');
    assert.equal(h.autopilot.snapshot().phase, 'live_ws');
    assert.equal(
      h.alerts.filter((a) => a.eventType === 'feed_degraded').length,
      0,
      '연속 정상 체결통보에서 feed_degraded DEFENSE_ONLY 전환이 0건이어야 한다',
    );
    assert.equal(h.realtime.status().phase, 'ready');
    assert.equal(
      h.store.autopilotPositions(h.kis.accountFingerprint()).length,
      0,
      'onNotice(reconcilePromise) 합류 후 syncPositionsFromConnection으로 청산 포지션이 동기화되어야 한다',
    );

    const balanceCallsDelta =
      h.restCalls.filter((c) => c.path.endsWith('/inquire-balance')).length - balanceCallsBefore;
    assert.equal(
      balanceCallsDelta,
      2,
      'autoReconcile 2회 수렴 외에 onNotice에서 중복 paper.refresh(true) 잔고 조회가 추가 발생하면 안 된다',
    );
  } finally {
    await h.cleanup();
  }
});

test('#434-2: 연속 통보 3회 상한 소진 시 Fail-Closed 차단 및 실제 REST 오류·unknown/sending 주문은 재시도 0회 1회차 즉시 DEFENSE_ONLY로 전환한다', async (t) => {
  // Case A: 4건 연속 통보로 3회 상한 소진 → ordersAllowed=false + DEFENSE_ONLY
  {
    const h = createIssue434Harness({
      t,
      initialNowMs: Date.parse('2026-12-10T11:00:00+09:00'),
      sessionDate: '2026-12-10',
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
      const ws = h.sockets[0]!;
      ws.emit('open');
      ws.acknowledgeAll(subscribedCodes, FIXTURE_SECRETS.htsId);
      await flushMicrotasks(30);
      await h.autopilot.flushQueue();
      assert.equal(h.autopilot.snapshot().wsMode, 'live_ws');

      let autoReconcileCcldCount = 0;
      let injectedExtraNotices = 0;
      h.mockState.beforeEndpoint = (pathname) => {
        if (pathname.endsWith('/inquire-daily-ccld')) {
          if (h.realtime.isAutoReconciling()) {
            autoReconcileCcldCount += 1;
          }
          if (injectedExtraNotices < 3) {
            injectedExtraNotices += 1;
            // 매 회차(1, 2, 3회차) 도중 신규 통보 주입 → 3회 상한 모두 stale_revision
            ws.frame(
              buildEncryptedNoticeFrame([
                makeKisNoticeRow(25, {
                  orderNo: String(5000 + injectedExtraNotices).padStart(10, '0'),
                  symbol: '000660',
                  noticeKind: '2',
                }),
              ]),
            );
          }
        }
      };

      ws.frame(
        buildEncryptedNoticeFrame([
          makeKisNoticeRow(25, { orderNo: '0000005000', symbol: '000660', noticeKind: '1' }),
        ]),
      );
      await flushMicrotasks(80);
      await h.autopilot.flushQueue();

      assert.equal(autoReconcileCcldCount, 3, '최대 3회 상한까지만 재대조를 시도해야 한다');
      assert.equal(h.realtime.status().ordersAllowed, false);
      assert.equal(h.autopilot.snapshot().wsMode, 'defense_only_rest');
    } finally {
      await h.cleanup();
    }
  }

  // Case B: 실제 REST 오류 발생 시 재시도 0회(1회차 즉시) DEFENSE_ONLY 전환
  {
    const h = createIssue434Harness({
      t,
      initialNowMs: Date.parse('2026-12-10T11:10:00+09:00'),
      sessionDate: '2026-12-10',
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
      const ws = h.sockets[0]!;
      ws.emit('open');
      ws.acknowledgeAll(subscribedCodes, FIXTURE_SECRETS.htsId);
      await flushMicrotasks(30);
      await h.autopilot.flushQueue();
      assert.equal(h.autopilot.snapshot().wsMode, 'live_ws');

      let autoReconcileCcldOnError = 0;
      h.mockState.beforeEndpoint = (pathname) => {
        if (pathname.endsWith('/inquire-daily-ccld') && h.realtime.isAutoReconciling()) {
          autoReconcileCcldOnError += 1;
          throw new Error('simulated KIS REST failure');
        }
      };

      ws.frame(
        buildEncryptedNoticeFrame([
          makeKisNoticeRow(25, { orderNo: '0000006001', symbol: '000660', noticeKind: '1' }),
        ]),
      );
      await flushMicrotasks(50);
      await h.autopilot.flushQueue();

      assert.equal(
        autoReconcileCcldOnError,
        1,
        '실제 REST 오류는 autoReconcile 재시도 없이 1회차 즉시 종료되어야 한다',
      );
      assert.equal(h.realtime.status().ordersAllowed, false);
      assert.equal(h.autopilot.snapshot().wsMode, 'defense_only_rest');
    } finally {
      await h.cleanup();
    }
  }

  // Case C: 미해결(sending / unknown) 주문 존재 시 재시도 0회(1회차 즉시) 종료 및 방어/정지 전환
  for (const unresolvedStatus of ['sending', 'unknown'] as const) {
    const h = createIssue434Harness({
      t,
      initialNowMs: Date.parse('2026-12-10T11:20:00+09:00'),
      sessionDate: '2026-12-10',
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
      const ws = h.sockets[0]!;
      ws.emit('open');
      ws.acknowledgeAll(subscribedCodes, FIXTURE_SECRETS.htsId);
      await flushMicrotasks(30);
      await h.autopilot.flushQueue();

      h.store.savePaper({
        requestId: randomUUID(),
        code: '000660',
        side: 'buy',
        price: 90_000,
        qty: 1,
        status: unresolvedStatus,
        tradeDate: '20261210',
        createdAt: new Date(h.now()).toISOString(),
        filled: 0,
        remaining: 1,
        message: `미해결(${unresolvedStatus}) 테스트 주문`,
      });

      let autoReconcileBalanceAttempts = 0;
      h.mockState.beforeEndpoint = (pathname) => {
        if (pathname.endsWith('/inquire-balance') && h.realtime.isAutoReconciling()) {
          autoReconcileBalanceAttempts += 1;
        }
      };

      ws.frame(
        buildEncryptedNoticeFrame([
          makeKisNoticeRow(25, { orderNo: '0000007001', symbol: '000660', noticeKind: '1' }),
        ]),
      );
      await flushMicrotasks(50);
      await h.autopilot.flushQueue();

      assert.equal(
        autoReconcileBalanceAttempts,
        1,
        `${unresolvedStatus} 주문 시 autoReconcile은 재시도 없이 1회차 즉시 종료되어야 한다`,
      );
      assert.equal(h.realtime.status().ordersAllowed, false);
      if (unresolvedStatus === 'sending') {
        assert.equal(h.autopilot.snapshot().wsMode, 'defense_only_rest');
      } else {
        assert.equal(h.autopilot.snapshot().phase, 'halted');
        assert.equal(h.autopilot.snapshot().haltReason, 'unknown_order');
      }
    } finally {
      await h.cleanup();
    }
  }
});

test('#434-3: onNotice에서 reconcilePromise가 undefined 또는 reject를 반환하면 paper.refresh(true) + syncPositionsFromConnection 폴백을 수행해 노후 포지션을 방지한다', async (t) => {
  const h = createIssue434Harness({
    t,
    initialNowMs: Date.parse('2026-12-10T13:30:00+09:00'),
    sessionDate: '2026-12-10',
  });
  try {
    h.mockState.positions = [
      {
        pdno: '000660',
        prdt_name: 'SK하이닉스',
        hldg_qty: '3',
        ord_psbl_qty: '3',
        pchs_avg_pric: '90000',
        prpr: '90000',
      },
    ];
    seedMasterAndHistory(
      h.store,
      [{ code: '000660', name: 'SK하이닉스', sector: '반도체' }],
      '20261210',
    );
    seedPreOpenBaseline(h.store, h.kis.accountFingerprint(), '2026-12-10', 10_000_000);

    await h.autopilot.arm({ adoptExistingHoldings: ['000660'] });
    const subscribedCodes = h.autopilot.snapshot().signalBook!.subscribedCodes;
    const ws = h.sockets[0]!;
    ws.emit('open');
    ws.acknowledgeAll(subscribedCodes, FIXTURE_SECRETS.htsId);
    await flushMicrotasks(30);
    await h.autopilot.flushQueue();
    assert.equal(h.store.autopilotPositions(h.kis.accountFingerprint())[0]?.qty, 3);

    // 1차 autoReconcile이 비동기 지연 중 실패하여 reconcilePromise가 지연 후 undefined로 결정되더라도 onNotice 폴백 refresh가 최신 포지션(1주 잔량)을 동기화해야 한다.
    let failOnce = true;
    let releaseDelayedCcldFail!: () => void;
    const delayedCcldFailGate = new Promise<void>((resolve) => {
      releaseDelayedCcldFail = resolve;
    });
    h.mockState.positions = [
      {
        pdno: '000660',
        prdt_name: 'SK하이닉스',
        hldg_qty: '1',
        ord_psbl_qty: '1',
        pchs_avg_pric: '90000',
        prpr: '90000',
      },
    ];
    h.mockState.beforeEndpoint = async (pathname) => {
      if (pathname.endsWith('/inquire-daily-ccld') && failOnce) {
        failOnce = false;
        await delayedCcldFailGate;
        throw new Error('transient async delayed ccld failure on autoReconcile');
      }
    };

    ws.frame(
      buildEncryptedNoticeFrame([
        makeKisNoticeRow(25, { orderNo: '0000008001', symbol: '000660', noticeKind: '2' }),
      ]),
    );
    // onNotice 큐 태스크가 이미 시작되어 미결 reconcilePromise를 실제로 await하고 있는 상태에서 지연 실패 해제
    await flushMicrotasks(15);
    assert.equal(
      h.store.autopilotPositions(h.kis.accountFingerprint())[0]?.qty,
      3,
      '지연 대조 완료 전에는 아직 이전 포지션(3주) 상태여야 한다',
    );
    releaseDelayedCcldFail();
    await flushMicrotasks(60);
    await h.autopilot.flushQueue();

    assert.equal(h.autopilot.snapshot().wsMode, 'defense_only_rest');
    assert.equal(
      h.store.autopilotPositions(h.kis.accountFingerprint())[0]?.qty,
      1,
      '비동기 지연 후 autoReconcile 실패(undefined) 시 onNotice 폴백 refresh로 포지션 수량이 최신(1주)으로 갱신되어야 한다',
    );

    // reconcilePromise가 큐 진입 후 비동기 지연 끝에 undefined로 resolve되거나 reject되는 두 경로 모두 폴백 refresh가 실행되어야 한다(m2 보강)
    h.mockState.beforeEndpoint = null;
    h.mockState.positions = [
      {
        pdno: '000660',
        prdt_name: 'SK하이닉스',
        hldg_qty: '4',
        ord_psbl_qty: '4',
        pchs_avg_pric: '90000',
        prpr: '90000',
      },
    ];
    let resolveDelayedUndefined!: (val: undefined) => void;
    const delayedUndefinedPromise = new Promise<undefined>((resolve) => {
      resolveDelayedUndefined = resolve;
    });
    h.getCapturedHooks()?.onNotice?.(delayedUndefinedPromise);
    await flushMicrotasks(10);
    resolveDelayedUndefined(undefined);
    await flushMicrotasks(40);
    await h.autopilot.flushQueue();
    assert.equal(
      h.store.autopilotPositions(h.kis.accountFingerprint())[0]?.qty,
      4,
      '비동기 지연 후 undefined 반환 시에도 onNotice 폴백 refresh로 포지션 수량이 최신(4주)으로 동기화되어야 한다',
    );

    h.mockState.positions = [
      {
        pdno: '000660',
        prdt_name: 'SK하이닉스',
        hldg_qty: '2',
        ord_psbl_qty: '2',
        pchs_avg_pric: '90000',
        prpr: '90000',
      },
    ];
    let rejectDelayedPromise!: (err: Error) => void;
    const delayedRejectPromise = new Promise<undefined>((_, reject) => {
      rejectDelayedPromise = reject;
    });
    h.getCapturedHooks()?.onNotice?.(delayedRejectPromise);
    await flushMicrotasks(10);
    rejectDelayedPromise(new Error('delayed synthetic reconcile rejection'));
    await flushMicrotasks(40);
    await h.autopilot.flushQueue();
    assert.equal(
      h.store.autopilotPositions(h.kis.accountFingerprint())[0]?.qty,
      2,
      '비동기 지연 후 reject 시에도 미처리 거부 없이 onNotice 폴백 refresh로 포지션 수량이 최신(2주)으로 동기화되어야 한다',
    );
  } finally {
    await h.cleanup();
  }
});

test('#434-4: [15:00:01 KST 정각 단절 재현] Priority 2 일반 청산(take_profit_exit/rule_exit) 3개 체크포인트 0ms 조기 종료 + wsReconnectTimer 1초 당일 approval_key 재사용 즉시 복구 + pendingReconnect 핸드오프 및 타이머 정리', async (t) => {
  const h = createIssue434Harness({
    t,
    initialNowMs: Date.parse('2026-12-10T14:59:55+09:00'),
    sessionDate: '2026-12-10',
    fakeAllTimers: true,
  });
  try {
    h.mockState.positions = [
      {
        pdno: '000660',
        prdt_name: 'SK하이닉스',
        hldg_qty: '4',
        ord_psbl_qty: '4',
        pchs_avg_pric: '80000',
        prpr: '80000',
      },
    ];
    seedMasterAndHistory(
      h.store,
      [{ code: '000660', name: 'SK하이닉스', sector: '반도체' }],
      '20261210',
    );
    seedPreOpenBaseline(h.store, h.kis.accountFingerprint(), '2026-12-10', 10_000_000);
    h.autopilot.updatePolicy({
      expectedRevision: 1,
      policy: { useChandelierTrail: false, stopLossPct: 3.0, takeProfitPct: 5.0 }, // 익절선 84,000원, 손절선 77,600원
    });

    await h.autopilot.arm({ adoptExistingHoldings: ['000660'] });
    const subscribedCodes = h.autopilot.snapshot().signalBook!.subscribedCodes;
    const ws1 = h.sockets[0]!;
    ws1.emit('open');
    ws1.acknowledgeAll(subscribedCodes, FIXTURE_SECRETS.htsId);
    await flushMicrotasks(30);
    await h.autopilot.flushQueue();
    assert.equal(h.autopilot.snapshot().wsMode, 'live_ws');
    assert.equal(h.mockState.approvalKeySeq, 1);

    // 체크포인트 1 검증: 큐 대기 중(kis.quote 진입 전) WS가 끊긴 rule_exit는 executeExitSignal 최상단에서 0ms 조기 반환(시세·호가 조회 0건)
    const accountFp = h.kis.accountFingerprint();
    const existingBookRow = h.store.autopilotSignalBook(accountFp, '2026-12-10')!;
    const existingBook = existingBookRow.book;
    const ruleExitBook = {
      ...existingBook,
      candidates: existingBook.candidates.map((c) =>
        c.code === '000660'
          ? {
              ...c,
              votes: { ...c.votes, totalScore: -3 },
            }
          : c,
      ),
    };
    h.store.saveAutopilotSignalBook(
      accountFp,
      '2026-12-10',
      existingBookRow.inputsHash,
      ruleExitBook,
      new Date(h.now()).toISOString(),
    );

    let releaseNoticeHold!: () => void;
    const noticeHoldGate = new Promise<void>((resolve) => {
      releaseNoticeHold = resolve;
    });
    // Priority 1 작업을 먼저 점유시켜 뒤따르는 rule_exit(Priority 2)가 큐에 대기하도록 구성
    h.getCapturedHooks()?.onNotice?.(
      noticeHoldGate.then(() => undefined),
    );
    await flushMicrotasks(5);

    ws1.frame(buildWsPriceFrame('000660', 81_000, 40_000, '145955', '20261210'));
    await flushMicrotasks(10);

    const quoteCallsBeforeTopAbort = h.restCalls.filter((c) =>
      c.path.endsWith('/inquire-price'),
    ).length;
    ws1.terminate();
    assert.equal(h.autopilot.snapshot().wsMode, 'defense_only_rest');

    releaseNoticeHold();
    await flushMicrotasks(30);
    await h.autopilot.flushQueue();
    assert.equal(
      h.restCalls.filter((c) => c.path.endsWith('/inquire-price')).length,
      quoteCallsBeforeTopAbort,
      '큐 대기 중 WS가 끊긴 rule_exit는 최상단 체크포인트에서 조기 반환되어 inquire-price를 호출하면 안 된다',
    );
    assert.equal(h.submittedOrders.length, 0);

    // 1초 타이머로 복구 후 원래 SignalBook 복원
    h.store.saveAutopilotSignalBook(
      accountFp,
      '2026-12-10',
      existingBookRow.inputsHash,
      existingBook,
      new Date(h.now()).toISOString(),
    );
    h.advanceMs(1_000);
    await flushMicrotasks(30);
    assert.equal(h.sockets.length, 2);
    const wsRecovered1 = h.sockets[1]!;
    wsRecovered1.emit('open');
    wsRecovered1.acknowledgeAll(subscribedCodes, FIXTURE_SECRETS.htsId);
    await flushMicrotasks(30);
    await h.autopilot.flushQueue();
    assert.equal(h.autopilot.snapshot().wsMode, 'live_ws');

    // 15:00:00.800 익절(take_profit_exit, 85,000원 >= 84,000원) 신호 발생 → kis.quote 진행 중 15:00:01.000 WS 단절!
    let releaseQuote!: () => void;
    const quoteGate = new Promise<void>((resolve) => {
      releaseQuote = resolve;
    });
    let interceptQuote = true;
    h.mockState.quotes.set('000660', {
      price: 85_000,
      upper: 104_000,
      lower: 56_000,
      tickSize: 100,
    });
    h.mockState.beforeEndpoint = async (pathname) => {
      if (pathname.endsWith('/inquire-price') && interceptQuote) {
        interceptQuote = false;
        await quoteGate;
      }
    };

    h.setNow(Date.parse('2026-12-10T15:00:00.800+09:00'));
    wsRecovered1.frame(buildWsPriceFrame('000660', 85_000, 50_000, '150000', '20261210'));
    await flushMicrotasks(15);

    const orderbookCallsBeforeDrop = h.restCalls.filter((c) =>
      c.path.endsWith('/inquire-asking-price-exp-ccn'),
    ).length;

    // 15:00:01.000 정각 WS 끊김 → 즉시 DEFENSE_ONLY + wsReconnectTimer(1,000ms) 예약
    h.setNow(Date.parse('2026-12-10T15:00:01.000+09:00'));
    wsRecovered1.terminate();
    assert.equal(h.autopilot.snapshot().wsMode, 'defense_only_rest');
    assert.equal(h.autopilot.hasActiveWsReconnectTimer(), true);

    // kis.quote 완료 직후 체크포인트 2에서 0ms 조기 반환(kis.orderbook 및 주문 발주 0건!)
    releaseQuote();
    await flushMicrotasks(25);
    await h.autopilot.flushQueue();
    assert.equal(
      h.restCalls.filter((c) => c.path.endsWith('/inquire-asking-price-exp-ccn')).length,
      orderbookCallsBeforeDrop,
      'DEFENSE_ONLY 전환 직후 비보호 청산(take_profit_exit)은 kis.quote 직후 조기 종료되어 호가 조회를 호출하면 안 된다',
    );
    assert.equal(h.submittedOrders.length, 0);

    // 999ms 경과 시점: 아직 1,000ms 백오프 전이므로 재연결 미발화
    h.advanceMs(999);
    await flushMicrotasks(15);
    assert.equal(h.sockets.length, 2);

    // +1ms (정확히 1,000ms 경과, 2,000ms supervisorTimer 발화 전!): 전용 wsReconnectTimer가 발화하여 당일 approval_key 재사용 재연결!
    h.advanceMs(1);
    await flushMicrotasks(30);
    assert.equal(h.sockets.length, 3, '1,000ms 시점에 wsReconnectTimer로 즉시 신규 소켓이 생성되어야 한다');
    assert.equal(
      h.mockState.approvalKeySeq,
      1,
      '당일 유효 approval_key를 재사용하여 /oauth2/Approval 재발급이 0건이어야 한다',
    );

    const ws2 = h.sockets[2]!;
    ws2.emit('open');
    ws2.acknowledgeAll(subscribedCodes, FIXTURE_SECRETS.htsId);
    await flushMicrotasks(30);
    await h.autopilot.flushQueue();
    assert.equal(h.autopilot.snapshot().wsMode, 'live_ws');
    assert.equal(
      h.autopilot.hasActiveWsReconnectTimer(),
      false,
      'onReady 복구 직후 wsReconnectTimer 잔류가 0건이어야 한다',
    );

    // 체크포인트 3 검증: kis.orderbook 진행 중 WS 단절 시에도 주문 전송 없이 조기 반환되며 복구 후 익절 신호가 소실되지 않고 정상 집행됨
    let releaseOrderbook!: () => void;
    const orderbookGate = new Promise<void>((resolve) => {
      releaseOrderbook = resolve;
    });
    let interceptOrderbook = true;
    h.mockState.beforeEndpoint = async (pathname) => {
      if (pathname.endsWith('/inquire-asking-price-exp-ccn') && interceptOrderbook) {
        interceptOrderbook = false;
        await orderbookGate;
      }
    };

    h.advanceMs(6_200);
    ws2.frame(buildWsPriceFrame('000660', 85_200, 51_000, '150008', '20261210'));
    await flushMicrotasks(20);
    ws2.terminate();
    assert.equal(h.autopilot.snapshot().wsMode, 'defense_only_rest');
    releaseOrderbook();
    await flushMicrotasks(25);
    await h.autopilot.flushQueue();
    assert.equal(
      h.submittedOrders.length,
      0,
      'kis.orderbook 직후 WS가 끊긴 상태이면 비보호 청산 주문을 제출하면 안 된다',
    );

    // pendingReconnect 검증: supervisorRunning === true인 동안 wsReconnectTimer(1,000ms)가 발화해도 스킵되지 않고 종료 직후 재연결 수행
    let releaseDefenseBalance!: () => void;
    const defenseBalanceGate = new Promise<void>((resolve) => {
      releaseDefenseBalance = resolve;
    });
    let interceptDefenseBalance = true;
    h.mockState.beforeEndpoint = async (pathname) => {
      if (pathname.endsWith('/inquire-balance') && interceptDefenseBalance) {
        interceptDefenseBalance = false;
        await defenseBalanceGate;
      }
    };

    // 백오프 직전(500ms): 직전 시세가 생존 범위(<=30s, #527 조건 4)이면 1차 재연결에 양보하며,
    // 시세가 노후(>30s)하고 2차 이상 재연결(또는 비차단 제외 조건)이면 runDefensePollOnce 내부 paper.refresh(/inquire-balance) 실행 중
    // pendingReconnect 핸드오프로 유실 없이 재연결됨을 검증한다.
    h.advanceMs(500);
    await h.autopilot.runSupervisorTick();
    await flushMicrotasks(10);
    assert.equal(interceptDefenseBalance, true, '#491/#527: 생존 범위 내 보유 시세(500ms)에서는 1차 재연결에 양보해야 한다');

    const heldBeforePending = h.store.autopilotPosition(accountFp, '000660')!;
    h.store.saveAutopilotPosition(
      accountFp,
      {
        ...heldBeforePending,
        lastPriceObservedAt: new Date(h.now() - 6_000).toISOString(),
        lastWsExchangeAtMs: h.now() - 6_000,
      },
      { syncOwners: false, bumpPriceObsSeq: false },
    );
    await h.autopilot.runSupervisorTick();
    await flushMicrotasks(10);
    assert.equal(
      interceptDefenseBalance,
      true,
      '#527 조건 4: 손절 여유(>1.0%)가 충분한 6,000ms(<=30,000ms) 보유 시세도 fresh_yield로 양보해야 한다',
    );

    h.store.saveAutopilotPosition(
      accountFp,
      {
        ...heldBeforePending,
        lastPriceObservedAt: new Date(h.now() - 31_000).toISOString(),
        lastWsExchangeAtMs: h.now() - 31_000,
      },
      { syncOwners: false, bumpPriceObsSeq: false },
    );
    // 단일-비행(wsEstablishInFlight) 진행 중에는 수퍼바이저 실행 중 wsReconnectTimer가 발화해도 중복 진입하지 않고 pendingReconnect로 위임됨(#527 조건 2)
    const establishGuard = h.autopilot as unknown as { wsEstablishInFlight: boolean };
    establishGuard.wsEstablishInFlight = true;
    const inFlightTick = h.autopilot.runSupervisorTick();
    await flushMicrotasks(10);
    assert.equal(interceptDefenseBalance, false, '30초 초과 노후 시세 전환 시 runDefensePollOnce가 실행 중이어야 한다');

    // 남은 500ms 경과(총 1,000ms) → supervisorRunning=true & wsEstablishInFlight=true 상태에서 wsReconnectTimer 발화 → pendingReconnect 예약
    h.advanceMs(500);
    await flushMicrotasks(10);
    assert.equal(h.sockets.length, 3, '단일-비행 잠금 중에는 중복 진입하지 않고 pendingReconnect로 대기');

    // 진행 중이던 수퍼바이저 틱 완료 시 pendingReconnect 마이크로태스크가 즉시 1회 재실행하여 ws3 재연결!
    establishGuard.wsEstablishInFlight = false;
    h.mockState.beforeEndpoint = null;
    releaseDefenseBalance();
    await inFlightTick;
    await flushMicrotasks(40);
    assert.equal(
      h.sockets.length,
      4,
      'supervisorRunning 종료 직후 pendingReconnect로 2초 주기 대기 없이 즉시 재연결되어야 한다',
    );

    const ws3 = h.sockets[3]!;
    ws3.emit('open');
    ws3.acknowledgeAll(subscribedCodes, FIXTURE_SECRETS.htsId);
    await flushMicrotasks(30);
    await h.autopilot.flushQueue();
    assert.equal(h.autopilot.snapshot().wsMode, 'live_ws');

    // 복구 후 새 익절 틱 수신 시 이전 조기 종료에서 DB 클레임이 남지 않았으므로 정상 익절 매도 집행
    h.advanceMs(1_000);
    ws3.frame(buildWsPriceFrame('000660', 85_500, 1_550_000, '150010', '20261210'));
    await flushMicrotasks(40);
    await h.autopilot.flushQueue();
    assert.equal(
      h.submittedOrders.filter((o) => o.tr === 'VTTC0011U' && o.body.PDNO === '000660').length,
      1,
      'live_ws 복구 후 익절 신호가 소실 없이 정상 재평가·집행되어야 한다',
    );

    // disarm / haltInternal / close 타이머 정리 검증
    ws3.terminate();
    assert.equal(h.autopilot.hasActiveWsReconnectTimer(), true);
    h.autopilot.disarm({ reason: '타이머 해제 검증' });
    assert.equal(
      h.autopilot.hasActiveWsReconnectTimer(),
      false,
      'disarm 직후 wsReconnectTimer가 즉시 해제되어야 한다',
    );
  } finally {
    await h.cleanup();
    assert.equal(
      h.autopilot.hasActiveWsReconnectTimer(),
      false,
      'close 직후 wsReconnectTimer 잔류가 0건이어야 한다',
    );
  }
});

test('#434-5: [보호손절 비역전 회귀] DEFENSE_ONLY 중 Priority 1 protective_exit는 절대 조기 종료되지 않고 VTTC0011U를 집행하며, 진행 중에는 !hasHighPriorityPendingOrActive() 가드로 autoReconcile이 앞지르지 못한다', async (t) => {
  const h = createIssue434Harness({
    t,
    initialNowMs: Date.parse('2026-12-10T14:00:00+09:00'),
    sessionDate: '2026-12-10',
    fakeAllTimers: true,
  });
  try {
    h.mockState.positions = [
      {
        pdno: '000660',
        prdt_name: 'SK하이닉스',
        hldg_qty: '3',
        ord_psbl_qty: '3',
        pchs_avg_pric: '80000',
        prpr: '80000',
      },
    ];
    seedMasterAndHistory(
      h.store,
      [{ code: '000660', name: 'SK하이닉스', sector: '반도체' }],
      '20261210',
    );
    seedPreOpenBaseline(h.store, h.kis.accountFingerprint(), '2026-12-10', 10_000_000);
    h.autopilot.updatePolicy({
      expectedRevision: 1,
      policy: { useChandelierTrail: false, stopLossPct: 3.0 }, // 유효 손절선 77,600원
    });

    await h.autopilot.arm({ adoptExistingHoldings: ['000660'] });
    const subscribedCodes = h.autopilot.snapshot().signalBook!.subscribedCodes;
    const ws1 = h.sockets[0]!;
    ws1.emit('open');
    ws1.acknowledgeAll(subscribedCodes, FIXTURE_SECRETS.htsId);
    await flushMicrotasks(30);
    await h.autopilot.flushQueue();
    assert.equal(h.autopilot.snapshot().wsMode, 'live_ws');

    // 손절선 이탈 틱(76,000원 <= 77,600원) 수신 → protective_exit(Priority 1) 진입 후 kis.quote 대기 중 WS 단절!
    let releaseProtectiveQuote!: () => void;
    const protectiveQuoteGate = new Promise<void>((resolve) => {
      releaseProtectiveQuote = resolve;
    });
    let interceptProtectiveQuote = true;
    h.mockState.quotes.set('000660', {
      price: 76_000,
      upper: 104_000,
      lower: 56_000,
      tickSize: 100,
    });
    const criticalEndpointOrder: string[] = [];
    h.mockState.beforeEndpoint = async (pathname) => {
      if (pathname.endsWith('/order-cash')) {
        criticalEndpointOrder.push('order-cash');
      }
      if (pathname.endsWith('/inquire-price') && interceptProtectiveQuote) {
        interceptProtectiveQuote = false;
        await protectiveQuoteGate;
      }
    };

    h.advanceMs(500);
    ws1.frame(buildWsPriceFrame('000660', 76_000, 30_000, '140000', '20261210'));
    await flushMicrotasks(15);

    // WS 단절 → DEFENSE_ONLY 전환 + 1,000ms wsReconnectTimer 예약
    ws1.terminate();
    assert.equal(h.autopilot.snapshot().wsMode, 'defense_only_rest');

    const balanceCountDuringProtectiveWait = h.restCalls.filter((c) =>
      c.path.endsWith('/inquire-balance'),
    ).length;

    // 1,000ms 경과하여 wsReconnectTimer가 발화하더라도 Priority 1 protective_exit가 활성 중이므로
    // !hasHighPriorityPendingOrActive() 가드가 유지되어 WS 재연결/autoReconcile이 먼저 시작되면 안 된다!
    h.advanceMs(1_000);
    await flushMicrotasks(20);
    assert.equal(
      h.sockets.length,
      1,
      'Priority 1 보호손절 진행 중에는 WS 재연결(autoReconcile -> paper.refresh)이 큐를 우회해 시작되면 안 된다',
    );
    assert.equal(
      h.restCalls.filter((c) => c.path.endsWith('/inquire-balance')).length,
      balanceCountDuringProtectiveWait,
      '보호손절 대기 중 재연결 autoReconcile 잔고 조회가 끼어들면 안 된다',
    );

    // protective_exit의 kis.quote 해제 → DEFENSE_ONLY 상태에서도 조기 반환 없이 VTTC0011U 시장가 손절 주문 정상 집행!
    releaseProtectiveQuote();
    await flushMicrotasks(40);
    await h.autopilot.flushQueue();

    assert.equal(
      h.submittedOrders.filter((o) => o.tr === 'VTTC0011U' && o.body.PDNO === '000660').length,
      1,
      'DEFENSE_ONLY 중에도 protective_exit(보호손절)는 100% 정상 집행되어야 한다',
    );
    assert.equal(
      criticalEndpointOrder[0],
      'order-cash',
      '보호손절 주문 전송이 재연결보다 먼저 완료되어야 한다',
    );
    assert.equal(
      h.sockets.length,
      1,
      '보호손절 완료 시점까지 WS 재연결이 앞질러 실행되지 않았어야 한다',
    );

    // haltInternal 타이머 정리도 함께 검증: 단절 상태에서 risk.halted 활성화 시 wsReconnectTimer 잔류 0건
    h.store.update((s) => {
      s.risk.halted = true;
    });
    await h.autopilot.runSupervisorTick();
    assert.equal(h.autopilot.snapshot().phase, 'halted');
    assert.equal(
      h.autopilot.hasActiveWsReconnectTimer(),
      false,
      'haltInternal 정지 직후 wsReconnectTimer가 해제되어야 한다',
    );
  } finally {
    await h.cleanup();
  }
});

test('#434-6: 자율 운용 live_ws 중 다건(count=2) H0STCNI9 부분 손상 시 이벤트·onNotice 0건 원자 거부 + 즉시 DEFENSE_ONLY 전환 및 무민감정보 로깅을 보장한다', async (t) => {
  const warnLines: string[] = [];
  t.mock.method(console, 'warn', (...args: unknown[]) => {
    warnLines.push(args.map((a) => String(a)).join(' '));
  });

  const h = createIssue434Harness({
    t,
    initialNowMs: Date.parse('2026-12-10T14:30:00+09:00'),
    sessionDate: '2026-12-10',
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
    const ws = h.sockets[0]!;
    ws.emit('open');
    ws.acknowledgeAll(subscribedCodes, FIXTURE_SECRETS.htsId);
    await flushMicrotasks(30);
    await h.autopilot.flushQueue();
    assert.equal(h.autopilot.snapshot().wsMode, 'live_ws');

    const balanceCallsBefore = h.restCalls.filter((c) => c.path.endsWith('/inquire-balance')).length;
    const noticeEventsBefore = h.store
      .events()
      .filter((e) => e.title === 'KIS 체결통보 수신').length;

    // 1번째 레코드 정상, 2번째 레코드 손상(CNTG_YN='9')
    const validRow1 = makeKisNoticeRow(25, {
      custId: 'PRIVATE_HTS_999',
      acntNo: '9988776601',
      orderNo: '0000987654',
      symbol: 'A000660',
      noticeKind: '1',
    });
    const invalidRow2 = makeKisNoticeRow(25, {
      custId: 'PRIVATE_HTS_999',
      acntNo: '9988776601',
      orderNo: '0000987655',
      symbol: 'A000660',
      noticeKind: '9',
    });
    ws.frame(buildEncryptedNoticeFrame([validRow1, invalidRow2], '002'));
    await flushMicrotasks(25);
    await h.autopilot.flushQueue();

    assert.equal(h.autopilot.snapshot().wsMode, 'defense_only_rest');
    assert.equal(h.realtime.status().phase, 'disconnected');
    assert.equal(
      h.store.events().filter((e) => e.title === 'KIS 체결통보 수신').length,
      noticeEventsBefore,
      '2번째 레코드 손상 시 1번째 레코드 이벤트도 기록되면 안 된다',
    );
    assert.equal(
      h.restCalls.filter((c) => c.path.endsWith('/inquire-balance')).length,
      balanceCallsBefore,
      '손상 프레임에서 onNotice / autoReconcile이 호출되면 안 된다',
    );

    assert.equal(warnLines.length, 1);
    const serialized = JSON.stringify({
      warnLines,
      storeEvents: h.store.events(),
      autopilotEvents: h.autopilot.snapshot().events,
    });
    for (const secret of [
      'PRIVATE_HTS_999',
      '9988776601',
      '0000987654',
      '0000987655',
      'A000660',
      AES_KEY,
      AES_IV,
      FIXTURE_SECRETS.cano,
      FIXTURE_SECRETS.htsId,
    ]) {
      assert.equal(serialized.includes(secret), false, `민감정보(${secret}) 노출 금지`);
    }
  } finally {
    await h.cleanup();
  }
});

function makeSqliteBusyError(): Error {
  return Object.assign(new Error('database is locked'), {
    code: 'ERR_SQLITE_ERROR',
    errcode: 5,
    errstr: 'database is locked',
  });
}

function seedActiveKisStrategyForPause(store: Store, code = '000660'): string {
  const id = `kis-m1-${randomUUID().slice(0, 8)}`;
  store.update((s) => {
    s.strategies.push({
      id,
      name: 'M1 잠금 격리 검증 전략',
      code,
      fast: 2,
      slow: 3,
      qty: 1,
      active: true,
      lastTick: -1,
      lastSignal: 'hold',
      environment: 'kis-paper',
      revision: 1,
      run: 1,
    });
  });
  return id;
}

test('#434-7: [R2 M1 회귀] 구독 ACK 및 체결통보(H0STCNI9) 경로에서 REST 대조 실패/unknown 주문/3회 상한 소진과 pauseStrategies SQLITE_BUSY가 동시에 발생해도 unhandledRejection 0건·ordersAllowed=false·morningArmed=false·DEFENSE_ONLY 전이를 보장한다', async (t) => {
  const unhandledRejections: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandledRejections.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  t.after(() => {
    process.off('unhandledRejection', onUnhandled);
  });

  // 1) Autopilot 구독 ACK 경로(void this.autoReconcile()): REST 실패 + pauseStrategies SQLITE_BUSY 동시 발생
  {
    const h = createIssue434Harness({
      t,
      initialNowMs: Date.parse('2026-12-10T10:10:00+09:00'),
      sessionDate: '2026-12-10',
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
      const ws = h.sockets[0]!;
      ws.emit('open');

      seedActiveKisStrategyForPause(h.store);
      let throwBusyOnUpdate = false;
      const origUpdate = h.store.update.bind(h.store);
      t.mock.method(h.store, 'update', ((fn: Parameters<Store['update']>[0]) => {
        if (throwBusyOnUpdate) {
          throw makeSqliteBusyError();
        }
        return origUpdate(fn);
      }) as Store['update']);

      h.mockState.beforeEndpoint = (pathname) => {
        if (pathname.endsWith('/inquire-daily-ccld')) {
          throwBusyOnUpdate = true;
          throw new Error('simulated REST error during ACK autoReconcile');
        }
      };

      ws.acknowledgeAll(subscribedCodes, FIXTURE_SECRETS.htsId);
      await flushMicrotasks(50);
      throwBusyOnUpdate = false;
      await h.autopilot.flushQueue();

      assert.equal(unhandledRejections.length, 0, 'ACK 경로에서 미처리 Promise 거부 0건이어야 한다');
      assert.equal(h.realtime.status().ordersAllowed, false);
      assert.equal(
        h.autopilot.snapshot().wsMode,
        'defense_only_rest',
        'pauseStrategies SQLITE_BUSY 발생 시에도 onReconcileFailed -> DEFENSE_ONLY 전이가 생략되면 안 된다',
      );
    } finally {
      await h.cleanup();
    }
  }

  // 2) Autopilot 체결통보(H0STCNI9) 경로: REST 실패 및 3회 상한 소진 각각에서 pauseStrategies SQLITE_BUSY 동시 발생
  for (const mode of ['rest_error', 'exhaust_3_attempts'] as const) {
    const h = createIssue434Harness({
      t,
      initialNowMs: Date.parse('2026-12-10T10:20:00+09:00'),
      sessionDate: '2026-12-10',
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
      const ws = h.sockets[0]!;
      ws.emit('open');
      ws.acknowledgeAll(subscribedCodes, FIXTURE_SECRETS.htsId);
      await flushMicrotasks(30);
      await h.autopilot.flushQueue();
      ws.frame(buildWsPriceFrame('000660', 90_000, 10_000, '102000', '20261210'));
      assert.equal(h.autopilot.snapshot().wsMode, 'live_ws');
      assert.equal(h.realtime.status().ordersAllowed, true);

      seedActiveKisStrategyForPause(h.store);
      let throwBusyOnPause = false;
      const origUpdate = h.store.update.bind(h.store);
      t.mock.method(h.store, 'update', ((fn: Parameters<Store['update']>[0]) => {
        if (throwBusyOnPause) {
          throw makeSqliteBusyError();
        }
        return origUpdate(fn);
      }) as Store['update']);

      let injected = 0;
      h.mockState.beforeEndpoint = (pathname) => {
        if (!pathname.endsWith('/inquire-daily-ccld') || !h.realtime.isAutoReconciling()) return;
        if (mode === 'rest_error') {
          throwBusyOnPause = true;
          throw new Error('simulated REST error during notice autoReconcile');
        }
        if (injected < 3) {
          injected += 1;
          ws.frame(
            buildEncryptedNoticeFrame([
              makeKisNoticeRow(25, {
                orderNo: String(9100 + injected).padStart(10, '0'),
                symbol: '000660',
                noticeKind: '2',
              }),
            ]),
          );
          if (injected === 3) {
            // 3회 상한 소진 직후 runLoop Fail-Closed 블록의 pauseStrategies()에서 SQLITE_BUSY 유발
            throwBusyOnPause = true;
          }
        }
      };

      ws.frame(
        buildEncryptedNoticeFrame([
          makeKisNoticeRow(25, { orderNo: '0000009100', symbol: '000660', noticeKind: '1' }),
        ]),
      );
      await flushMicrotasks(70);
      throwBusyOnPause = false;
      h.mockState.beforeEndpoint = null;
      await h.autopilot.flushQueue();

      assert.equal(
        unhandledRejections.length,
        0,
        `체결통보(${mode}) 경로에서 미처리 Promise 거부 0건이어야 한다`,
      );
      assert.equal(h.realtime.status().ordersAllowed, false);
      assert.equal(
        h.autopilot.snapshot().wsMode,
        'defense_only_rest',
        `체결통보(${mode}) + SQLITE_BUSY 시에도 DEFENSE_ONLY 전이가 보장되어야 한다`,
      );
    } finally {
      await h.cleanup();
    }
  }

  // 3) Morning(장전 운용) 구독 ACK(unknown 주문) 및 체결통보(REST 실패) 경로: onNotice 소비자 없이도 unhandledRejection 0건 및 morningArmed=false 보장
  for (const morningPath of ['ack_unknown_order', 'notice_rest_error'] as const) {
    const h = createIssue434Harness({
      t,
      initialNowMs: Date.parse('2026-12-10T09:15:00+09:00'),
      sessionDate: '2026-12-10',
    });
    try {
      h.realtime.setSession(
        {
          approvalKey: `${FIXTURE_SECRETS.approvalPrefix}_MORNING`,
          htsId: FIXTURE_SECRETS.htsId,
          session: { date: '2026-12-10', open: '09:00', close: '15:30', verified: true },
        },
        'morning',
      );
      seedActiveKisStrategyForPause(h.store);
      let throwBusyOnPause = false;
      const origUpdate = h.store.update.bind(h.store);
      t.mock.method(h.store, 'update', ((fn: Parameters<Store['update']>[0]) => {
        if (throwBusyOnPause) {
          throw makeSqliteBusyError();
        }
        return origUpdate(fn);
      }) as Store['update']);

      if (morningPath === 'ack_unknown_order') {
        h.store.savePaper({
          requestId: randomUUID(),
          code: '000660',
          side: 'buy',
          price: 90_000,
          qty: 1,
          status: 'unknown',
          tradeDate: '20261210',
          createdAt: new Date(h.now()).toISOString(),
          filled: 0,
          remaining: 1,
          message: 'morning unknown order',
        });
        h.mockState.beforeEndpoint = (pathname) => {
          if (pathname.endsWith('/inquire-daily-ccld')) {
            throwBusyOnPause = true;
          }
        };
        h.realtime.armMorning(['000660'], null);
        assert.equal(h.realtime.morningRun().armed, true);
        const ws = h.sockets[0]!;
        ws.emit('open');
        ws.acknowledgeAll(['000660'], FIXTURE_SECRETS.htsId);
        await flushMicrotasks(50);
        throwBusyOnPause = false;

        assert.equal(
          unhandledRejections.length,
          0,
          'Morning ACK + unknown 주문 + SQLITE_BUSY 경로에서 unhandledRejection 0건이어야 한다',
        );
        assert.equal(h.realtime.status().ordersAllowed, false);
        assert.equal(
          h.realtime.morningRun().armed,
          false,
          'pauseStrategies SQLITE_BUSY 발생 시에도 morningArmed=false Fail-Closed 전이가 완료되어야 한다',
        );
      } else {
        h.realtime.armMorning(['000660'], null);
        const ws = h.sockets[0]!;
        ws.emit('open');
        ws.acknowledgeAll(['000660'], FIXTURE_SECRETS.htsId);
        await flushMicrotasks(40);
        ws.frame(buildWsPriceFrame('000660', 90_000, 10_000, '091500', '20261210'));
        assert.equal(h.realtime.morningRun().armed, true);
        assert.equal(h.realtime.status().ordersAllowed, true);

        h.mockState.beforeEndpoint = (pathname) => {
          if (pathname.endsWith('/inquire-daily-ccld')) {
            throwBusyOnPause = true;
            throw new Error('simulated morning notice REST error');
          }
        };
        ws.frame(
          buildEncryptedNoticeFrame([
            makeKisNoticeRow(25, { orderNo: '0000009500', symbol: '000660', noticeKind: '1' }),
          ]),
        );
        await flushMicrotasks(50);
        throwBusyOnPause = false;

        assert.equal(
          unhandledRejections.length,
          0,
          'Morning 체결통보 + REST 실패 + SQLITE_BUSY 경로에서 unhandledRejection 0건이어야 한다',
        );
        assert.equal(h.realtime.status().ordersAllowed, false);
        assert.equal(
          h.realtime.morningRun().armed,
          false,
          'Morning 체결통보 대조 실패 + SQLITE_BUSY 시에도 morningArmed=false 전이가 보장되어야 한다',
        );
      }
    } finally {
      await h.cleanup();
    }
  }
});

test('#444: [R2 Nit n1~n4] autoReconcile 실패(REST 예외·unknown 주문·3회 상한 소진·onReady 예외) 시 반환 Promise는 undefined로 안전 resolve되고 동일 세대 pauseStrategies·invalidate Fail-Closed 불변식을 보장한다', async (t) => {
  for (const failureCase of [
    'rest_error',
    'unknown_order',
    'exhaust_3_attempts',
    'on_ready_throw',
  ] as const) {
    const h = createIssue434Harness({
      t,
      initialNowMs: Date.parse('2026-12-10T10:25:00+09:00'),
      sessionDate: '2026-12-10',
    });
    try {
      const capturedPromises: Array<Promise<unknown> | undefined> = [];
      let reconcileFailedCount = 0;
      let throwInOnReady = false;

      h.realtime.setAutopilotHooks({
        isArmed: () => true,
        onReady: () => {
          if (throwInOnReady) {
            throw new Error('simulated onReady callback throw');
          }
        },
        onNotice: (reconcilePromise) => {
          capturedPromises.push(reconcilePromise);
        },
        onReconcileFailed: () => {
          reconcileFailedCount += 1;
        },
      });
      h.realtime.setSession(
        {
          approvalKey: `${FIXTURE_SECRETS.approvalPrefix}_N444`,
          htsId: FIXTURE_SECRETS.htsId,
          session: { date: '2026-12-10', open: '09:00', close: '15:30', verified: true },
        },
        'autopilot',
      );
      h.realtime.startAutopilot(['000660']);
      const ws = h.sockets[0]!;
      ws.emit('open');
      ws.acknowledgeAll(['000660'], FIXTURE_SECRETS.htsId);
      await flushMicrotasks(40);
      ws.frame(buildWsPriceFrame('000660', 90_000, 10_000, '102500', '20261210'));
      assert.equal(h.realtime.status().phase, 'ready');
      assert.equal(h.realtime.status().ordersAllowed, true);

      const strategyId = seedActiveKisStrategyForPause(h.store);
      assert.equal(
        h.store.read().strategies.find((s) => s.id === strategyId)?.active,
        true,
      );

      let injectedNotices = 0;
      if (failureCase === 'rest_error') {
        h.mockState.beforeEndpoint = (pathname) => {
          if (pathname.endsWith('/inquire-daily-ccld')) {
            throw new Error('simulated REST failure for n3 promise check');
          }
        };
      } else if (failureCase === 'unknown_order') {
        h.store.savePaper({
          requestId: randomUUID(),
          code: '000660',
          side: 'buy',
          price: 90_000,
          qty: 1,
          status: 'unknown',
          tradeDate: '20261210',
          createdAt: new Date(h.now()).toISOString(),
          filled: 0,
          remaining: 1,
          message: 'unresolved unknown order for n3',
        });
      } else if (failureCase === 'exhaust_3_attempts') {
        h.mockState.beforeEndpoint = (pathname) => {
          if (!pathname.endsWith('/inquire-daily-ccld') || !h.realtime.isAutoReconciling()) return;
          if (injectedNotices < 3) {
            injectedNotices += 1;
            ws.frame(
              buildEncryptedNoticeFrame([
                makeKisNoticeRow(25, {
                  orderNo: String(9600 + injectedNotices).padStart(10, '0'),
                  symbol: '000660',
                  noticeKind: '2',
                }),
              ]),
            );
          }
        };
      } else if (failureCase === 'on_ready_throw') {
        throwInOnReady = true;
      }

      ws.frame(
        buildEncryptedNoticeFrame([
          makeKisNoticeRow(25, { orderNo: '0000009600', symbol: '000660', noticeKind: '1' }),
        ]),
      );

      assert.equal(capturedPromises.length >= 1, true, `${failureCase}: onNotice에 Promise가 전달되어야 한다`);
      const primaryPromise = capturedPromises[0];
      assert.ok(primaryPromise instanceof Promise, `${failureCase}: 전달된 인자는 Promise 인스턴스여야 한다`);

      // n3: 모든 실패 경로에서 반환 Promise가 reject 없이 정확히 undefined로 안전 resolve됨을 직접 단언
      const resolvedValue = await primaryPromise;
      assert.strictEqual(
        resolvedValue,
        undefined,
        `${failureCase}: autoReconcile 실패 시 반환 Promise는 정확히 undefined로 resolve되어야 한다`,
      );
      for (const extraPromise of capturedPromises.slice(1)) {
        assert.strictEqual(await extraPromise, undefined);
      }

      // n1·n2·n4: status().ordersAllowed=false, phase='reconciling', 실패 안내 문구 정합화, 동일 세대 pauseStrategies 및 onReconcileFailed 보장
      const statusAfter = h.realtime.status();
      assert.equal(statusAfter.ordersAllowed, false, `${failureCase}: ordersAllowed=false 보장`);
      assert.equal(statusAfter.phase, 'reconciling', `${failureCase}: phase='reconciling' 유지`);
      assert.equal(
        statusAfter.message,
        'REST 대조 실패 또는 대조 중 통보 수신 · 다시 대조 필요',
        `${failureCase}: Fail-Closed 상태 문구 정합화`,
      );
      assert.equal(
        h.store.read().strategies.find((s) => s.id === strategyId)?.active,
        false,
        `${failureCase}: 동일 세대 autoReconcile 실패 시 활성 KIS 전략이 일시정지되어야 한다`,
      );
      assert.equal(reconcileFailedCount, 1, `${failureCase}: onReconcileFailed 1회 호출 보장`);
    } finally {
      await h.cleanup();
    }
  }
});

test('#460-1: [10:00:01 KST 정각 단절 재현 · heldCount=0 · 미체결 0건] 1차 1초 창 및 장기 방어 대기 중 runDefensePollOnce를 0회 생략하고 1초 만에 블로킹 없이 재연결한다', async (t) => {
  const h = createIssue434Harness({
    t,
    initialNowMs: Date.parse('2026-12-10T09:59:50+09:00'),
    sessionDate: '2026-12-10',
    fakeAllTimers: true,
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
    await flushMicrotasks(30);
    await h.autopilot.flushQueue();
    assert.equal(h.autopilot.snapshot().wsMode, 'live_ws');
    assert.equal(h.store.autopilotPositions(h.kis.accountFingerprint()).length, 0);

    // 종결 주문(filled/cancelled/rejected)과 미전송 주문(notSent: true)만 존재 → 활성 로컬 미체결 주문 0건
    for (const status of ['filled', 'cancelled', 'rejected'] as const) {
      h.store.savePaper({
        requestId: randomUUID(),
        code: '000660',
        side: 'buy',
        price: 85_000,
        qty: 1,
        status,
        tradeDate: '20261210',
        createdAt: new Date(h.now()).toISOString(),
        filled: status === 'filled' ? 1 : 0,
        remaining: 0,
        message: `${status} 종결 주문`,
      });
    }
    h.store.savePaper({
      requestId: randomUUID(),
      code: '000660',
      side: 'buy',
      price: 85_000,
      qty: 1,
      status: 'sending',
      notSent: true,
      tradeDate: '20261210',
      createdAt: new Date(h.now()).toISOString(),
      filled: 0,
      remaining: 0,
      message: '전송 전 차단된 notSent 주문',
    });

    // 11초 경과(10:00:01 KST, lastDefensePollMs로부터 6초 이상 경과 보장) 후 정시 외부 WS 단절
    h.advanceMs(11_000);
    await flushMicrotasks(15);
    ws1.terminate();
    assert.equal(h.autopilot.snapshot().wsMode, 'defense_only_rest');
    assert.equal(h.autopilot.hasActiveWsReconnectTimer(), true);

    const balanceCallsAtDisconnect = h.restCalls.filter((c) =>
      c.path.endsWith('/inquire-balance'),
    ).length;

    // 1초 재연결 창 내부(+500ms)에서 수퍼바이저 틱 발화 → heldCount=0 & 활성 미체결 0건이므로 runDefensePollOnce 0회
    h.advanceMs(500);
    await h.autopilot.runSupervisorTick();
    await flushMicrotasks(15);
    assert.equal(
      h.restCalls.filter((c) => c.path.endsWith('/inquire-balance')).length,
      balanceCallsAtDisconnect,
      'heldCount=0·미체결 0건일 때 1초 창 내부 수퍼바이저 틱이 runDefensePollOnce를 호출하면 안 된다',
    );
    assert.equal(h.sockets.length, 1);

    // 남은 500ms(총 1,000ms = AUTOPILOT_WS_INITIAL_RECONNECT_MS) 경과 즉시 블로킹 없이 ws2 재연결 시작
    h.advanceMs(500);
    await flushMicrotasks(25);
    assert.equal(h.sockets.length, 2, '1,000ms 정각에 pendingReconnect 지연 없이 즉시 ws2가 열려야 한다');
    assert.equal(h.mockState.approvalKeySeq, 1, '1차 재연결은 당일 approval_key를 재사용해야 한다');

    // 2차 장기 백오프 구간에서도 heldCount=0 & 미체결 0건이면 6초 이상 경과 후에도 불필요한 방어 폴링 0회 유지
    const ws2 = h.sockets[1]!;
    ws2.terminate();
    assert.equal(h.autopilot.snapshot().wsMode, 'defense_only_rest');
    const balanceCallsInSecondBackoff = h.restCalls.filter((c) =>
      c.path.endsWith('/inquire-balance'),
    ).length;
    h.advanceMs(7_000);
    await h.autopilot.runSupervisorTick();
    await flushMicrotasks(15);
    assert.equal(
      h.restCalls.filter((c) => c.path.endsWith('/inquire-balance')).length,
      balanceCallsInSecondBackoff,
      'heldCount=0·미체결 0건이면 2차+ 백오프에서도 불필요한 runDefensePollOnce를 생략해야 한다',
    );
  } finally {
    await h.cleanup();
  }
});

test('#460-2: [heldCount=0 · 활성 미체결 > 0건] 1차 1초 창에서는 재연결·autoReconcile에 양보하고, 2차+ 장기 백오프·approvalCooldown(60초)·재연결 불가(codes=0·타이머 부재) 및 heldCount>0(#434-4 비회귀)에서는 정상 실행한다', async (t) => {
  // (1) 1차 1초 창 양보 vs 2차+ 장기 백오프 vs 재연결 불가(codes.length === 0) 정상 실행
  {
    const h = createIssue434Harness({
      t,
      initialNowMs: Date.parse('2026-12-10T11:00:00+09:00'),
      sessionDate: '2026-12-10',
    });
    try {
      seedMasterAndHistory(
        h.store,
        [{ code: '000660', name: 'SK하이닉스', sector: '반도체' }],
        '20261210',
      );
      seedPreOpenBaseline(h.store, h.kis.accountFingerprint(), '2026-12-10', 10_000_000);

      await h.autopilot.arm({});
      const account = h.kis.accountFingerprint();
      const subscribedCodes = h.autopilot.snapshot().signalBook!.subscribedCodes;
      const ws1 = h.sockets[0]!;
      ws1.emit('open');
      ws1.acknowledgeAll(subscribedCodes, FIXTURE_SECRETS.htsId);
      await flushMicrotasks(30);
      await h.autopilot.flushQueue();
      assert.equal(h.autopilot.snapshot().wsMode, 'live_ws');

      // 활성 로컬 미체결 주문(accepted, notSent 아님) 등록 + 브로커 미체결 행 유지
      const openReqId = randomUUID();
      h.mockState.brokerOrders.push({
        odno: '0000460001',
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
        requestId: openReqId,
        brokerId: '0000460001',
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
        message: '접수 상태 활성 미체결 주문',
      });

      h.advanceMs(10_000);
      ws1.terminate();
      assert.equal(h.autopilot.snapshot().wsMode, 'defense_only_rest');
      assert.equal(h.autopilot.hasActiveWsReconnectTimer(), true);

      const balanceBefore1sWindow = h.restCalls.filter((c) =>
        c.path.endsWith('/inquire-balance'),
      ).length;

      // (a) 1차 1초 창 내부(+500ms, remainingMs=500 <= AUTOPILOT_WS_INITIAL_RECONNECT_MS): 양보하여 방어 폴링 0회
      h.advanceMs(500);
      await h.autopilot.runSupervisorTick();
      await h.autopilot.flushQueue();
      assert.equal(
        h.restCalls.filter((c) => c.path.endsWith('/inquire-balance')).length,
        balanceBefore1sWindow,
        'heldCount=0·활성 미체결 존재 시 1차 1초 재연결 창 내부에서는 autoReconcile에 양보해야 한다',
      );

      // 1초 경과 후 1차 재연결 시도(ws2) → 연결 중 다시 끊겨 2차 백오프(wsReconnectAttempts=2, 60초 쿨다운) 진입
      h.advanceMs(600);
      await h.autopilot.runSupervisorTick();
      assert.equal(h.sockets.length, 2);
      const ws2 = h.sockets[1]!;
      ws2.terminate();
      assert.equal(h.autopilot.snapshot().wsMode, 'defense_only_rest');

      // (b) 2차+ 장기 백오프 구간(remainingMs > 1s 및 마지막 500ms 잔여 창 모두): 양보하지 않고 정상 방어 폴링 실행
      const balanceBefore2ndBackoff = h.restCalls.filter((c) =>
        c.path.endsWith('/inquire-balance'),
      ).length;
      h.advanceMs(6_500);
      await h.autopilot.runSupervisorTick();
      await h.autopilot.flushQueue();
      assert.equal(
        h.restCalls.filter((c) => c.path.endsWith('/inquire-balance')).length,
        balanceBefore2ndBackoff + 1,
        '2차+ 장기 백오프에서는 미체결 대조를 위해 runDefensePollOnce가 정상 실행되어야 한다',
      );

      // 2차 백오프 만료 500ms 직전(t=59,500ms, remainingMs=500 <= 1000이나 wsReconnectAttempts === 2)에도 양보하지 않고 정상 실행
      h.advanceMs(41_900);
      const balanceNearEndOf2ndBackoff = h.restCalls.filter((c) =>
        c.path.endsWith('/inquire-balance'),
      ).length;
      await h.autopilot.runSupervisorTick();
      await h.autopilot.flushQueue();
      assert.equal(
        h.restCalls.filter((c) => c.path.endsWith('/inquire-balance')).length,
        balanceNearEndOf2ndBackoff + 1,
        '2차 백오프 말미(remainingMs <= 1000)라도 wsReconnectAttempts >= 2이면 정상 실행되어야 한다',
      );

      // 2차 재연결 복구(ws3)로 wsReconnectAttempts=0 리셋
      h.advanceMs(1_000);
      await h.autopilot.runSupervisorTick();
      const ws3 = h.sockets[2]!;
      ws3.emit('open');
      ws3.acknowledgeAll(subscribedCodes, FIXTURE_SECRETS.htsId);
      await flushMicrotasks(30);
      await h.autopilot.flushQueue();
      assert.equal(h.autopilot.snapshot().wsMode, 'live_ws');

      // (c) 타이머 부재(hasActiveWsReconnectTimer() === false) 상태에서는 1차 1초 창 내부(+400ms)라도 정상 실행
      h.advanceMs(7_000);
      ws3.terminate();
      assert.equal(h.autopilot.snapshot().wsMode, 'defense_only_rest');
      const timerStub = t.mock.method(h.autopilot, 'hasActiveWsReconnectTimer', () => false);
      const balanceBeforeNoTimer = h.restCalls.filter((c) =>
        c.path.endsWith('/inquire-balance'),
      ).length;
      h.advanceMs(400);
      await h.autopilot.runSupervisorTick();
      await h.autopilot.flushQueue();
      timerStub.mock.restore();
      assert.equal(
        h.restCalls.filter((c) => c.path.endsWith('/inquire-balance')).length,
        balanceBeforeNoTimer + 1,
        '활성 wsReconnectTimer가 없을 때는 1초 창 내에서도 양보하지 않고 정상 실행되어야 한다',
      );

      // 타이머 복원 후 1초 경과하여 ws4 복구 → wsReconnectAttempts=0 리셋
      h.advanceMs(700);
      await h.autopilot.runSupervisorTick();
      const ws4 = h.sockets[3]!;
      ws4.emit('open');
      ws4.acknowledgeAll(subscribedCodes, FIXTURE_SECRETS.htsId);
      await flushMicrotasks(30);
      await h.autopilot.flushQueue();
      assert.equal(h.autopilot.snapshot().wsMode, 'live_ws');

      // (d) 재연결 불가(codes.length === 0) 상태에서는 1차 1초 창 내부(+500ms)라도 양보하지 않고 즉시 정상 실행
      h.advanceMs(7_000);
      ws4.terminate();
      assert.equal(h.autopilot.snapshot().wsMode, 'defense_only_rest');
      const storedBook = h.store.autopilotSignalBook(account, '2026-12-10')!;
      h.store.saveAutopilotSignalBook(
        account,
        '2026-12-10',
        storedBook.inputsHash,
        { ...storedBook.book, subscribedCodes: [] },
        storedBook.createdAt,
      );
      const balanceBeforeEmptyCodes = h.restCalls.filter((c) =>
        c.path.endsWith('/inquire-balance'),
      ).length;
      h.advanceMs(500);
      await h.autopilot.runSupervisorTick();
      await h.autopilot.flushQueue();
      assert.equal(
        h.restCalls.filter((c) => c.path.endsWith('/inquire-balance')).length,
        balanceBeforeEmptyCodes + 1,
        '구독 대상 종목이 0건(codes.length === 0)이어서 WS 재연결이 불가능할 때는 1초 창 내에서도 정상 실행되어야 한다',
      );
    } finally {
      await h.cleanup();
    }
  }

  // (2) 1차 시도이나 당일 재사용 키 부재로 approvalCooldown(60초)이 적용된 경우(wsReconnectAttempts=1, remainingMs > 1000) 정상 실행
  {
    const h = createIssue434Harness({
      t,
      initialNowMs: Date.parse('2026-12-10T12:00:00+09:00'),
      sessionDate: '2026-12-10',
    });
    try {
      seedMasterAndHistory(
        h.store,
        [{ code: '000660', name: 'SK하이닉스', sector: '반도체' }],
        '20261210',
      );
      seedPreOpenBaseline(h.store, h.kis.accountFingerprint(), '2026-12-10', 10_000_000);

      let failFirstApproval = true;
      h.mockState.beforeEndpoint = (pathname) => {
        if (pathname === '/oauth2/Approval' && failFirstApproval) {
          failFirstApproval = false;
          throw new Error('simulated initial approval failure');
        }
      };
      t.mock.method(h.kis, 'approvalCooldownRemainingMs', () => 60_000);

      await h.autopilot.arm({});
      h.mockState.beforeEndpoint = null;
      assert.equal(h.autopilot.snapshot().wsMode, 'defense_only_rest');
      assert.equal(h.autopilot.hasActiveWsReconnectTimer(), true);

      h.store.savePaper({
        requestId: randomUUID(),
        code: '000660',
        side: 'buy',
        price: 85_000,
        qty: 1,
        status: 'sending',
        tradeDate: '20261210',
        createdAt: new Date(h.now()).toISOString(),
        filled: 0,
        remaining: 1,
        message: '60초 approvalCooldown 중 sending 주문',
      });

      const balanceBeforeCooldownPoll = h.restCalls.filter((c) =>
        c.path.endsWith('/inquire-balance'),
      ).length;
      h.advanceMs(6_500); // remainingMs = 53,500 > AUTOPILOT_WS_INITIAL_RECONNECT_MS(1,000)
      await h.autopilot.runSupervisorTick();
      await h.autopilot.flushQueue();
      assert.equal(
        h.restCalls.filter((c) => c.path.endsWith('/inquire-balance')).length,
        balanceBeforeCooldownPoll + 1,
        'wsReconnectAttempts=1이더라도 60초 approvalCooldown 대기 중에는 양보하지 않고 runDefensePollOnce를 실행해야 한다',
      );
    } finally {
      await h.cleanup();
    }
  }

  // (3) #434-4 / #491 / #527 정렬: heldCount > 0이고 보유 종목 시세가 생존 한도(> 30,000ms)를 초과해 노후하면 미체결 주문이 0건이고 1차 창 내부(+500ms)여도 즉시 runDefensePollOnce 실행
  {
    const h = createIssue434Harness({
      t,
      initialNowMs: Date.parse('2026-12-10T13:00:00+09:00'),
      sessionDate: '2026-12-10',
    });
    try {
      seedMasterAndHistory(
        h.store,
        [{ code: '000660', name: 'SK하이닉스', sector: '반도체' }],
        '20261210',
      );
      seedPreOpenBaseline(h.store, h.kis.accountFingerprint(), '2026-12-10', 10_000_000);
      h.mockState.positions = [
        {
          pdno: '000660',
          prdt_name: 'SK하이닉스',
          hldg_qty: '2',
          ord_psbl_qty: '2',
          pchs_avg_pric: '85000',
          prpr: '85500',
        },
      ];

      await h.autopilot.arm({ adoptExistingHoldings: ['000660'] });
      const subscribedCodes = h.autopilot.snapshot().signalBook!.subscribedCodes;
      const ws1 = h.sockets[0]!;
      ws1.emit('open');
      ws1.acknowledgeAll(subscribedCodes, FIXTURE_SECRETS.htsId);
      await flushMicrotasks(30);
      await h.autopilot.flushQueue();
      assert.equal(h.autopilot.snapshot().wsMode, 'live_ws');
      assert.equal(h.store.autopilotPositions(h.kis.accountFingerprint()).length, 1);
      assert.equal(h.store.paperOrders().length, 0);

      h.advanceMs(31_000);
      ws1.terminate();
      assert.equal(h.autopilot.snapshot().wsMode, 'defense_only_rest');

      const balanceBeforeHeldPoll = h.restCalls.filter((c) =>
        c.path.endsWith('/inquire-balance'),
      ).length;
      h.advanceMs(500);
      await h.autopilot.runSupervisorTick();
      await h.autopilot.flushQueue();
      assert.equal(
        h.restCalls.filter((c) => c.path.endsWith('/inquire-balance')).length,
        balanceBeforeHeldPoll + 1,
        'heldCount > 0이고 직전 시세가 노후(>30s)할 때는 1차 창 내부여도 방어 폴링이 즉시 실행되어야 한다',
      );
    } finally {
      await h.cleanup();
    }
  }
});
