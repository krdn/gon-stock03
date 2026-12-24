import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { isKrxTradingDay, krxTradingDates } from '../shared/krx-calendar.ts';
import type { StoredBar } from '../shared/market-data.ts';
import { paperAutopilotDailyCloseSchema } from '../shared/paper-autopilot.ts';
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
  appKey: 'FIXTURE_400_APP_KEY_1100',
  appSecret: 'FIXTURE_400_APP_SECRET_2200',
  cano: '12345678',
  product: '01',
  htsId: 'FIXTURE_400_HTS_3300',
  approvalPrefix: 'FIXTURE_400_WS_APPROVAL_4400',
} as const;

class FakeIssue400Socket extends EventEmitter {
  sent: string[] = [];
  pongs: string[] = [];
  pings = 0;
  closed = false;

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
    const close = Math.round((60_000 + i * 120 + (isLast ? 1_800 : 0)) / 100) * 100;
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
      collectedAt: '2026-12-07T08:00:00.000Z',
    };
  });
}

function seedMasterAndHistory(
  store: Store,
  symbols: ReadonlyArray<{ code: string; name: string; kind?: 'stock' | 'etf'; sector?: string }>,
  beforeDayCompact = '20261208',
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
      sha256: 'b'.repeat(64),
      collectedAt: '2026-12-07T08:00:00.000Z',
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
    store.saveMorningScanSymbol(sym.code, bars.at(-1)!.date, 'cal-hash-400', 'passed', bars);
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

const dateTimersEnabled = new WeakSet<TestContext['mock']['timers']>();
function setMockDate(t: TestContext, nowMs: number) {
  if (!dateTimersEnabled.has(t.mock.timers)) {
    t.mock.timers.enable({ apis: ['Date'], now: nowMs });
    dateTimersEnabled.add(t.mock.timers);
  } else {
    t.mock.timers.setTime(nowMs);
  }
}

function createIssue400Harness(opts: {
  t: TestContext;
  initialNowMs: number;
  dbPath?: string;
  sessionDate?: string;
  scanning?: () => boolean;
  useGlobalDateNow?: boolean;
  random?: () => number;
}) {
  let nowMs = opts.initialNowMs;
  if (!opts.useGlobalDateNow) {
    setMockDate(opts.t, nowMs);
  }
  const readNow = () => (opts.useGlobalDateNow ? Date.now() : nowMs);

  const store = new Store(opts.dbPath ?? ':memory:');
  const sockets: FakeIssue400Socket[] = [];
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
    dailyItemGate: null as Promise<void> | null,
    dailyItemFailCodes: new Set<string>(),
    dailyItemThrowCodes: new Set<string>(),
  };

  const transport: typeof fetch = async (input, init) => {
    const parsedUrl = new URL(String(input));
    const pathname = parsedUrl.pathname;
    const headers = new Headers(init?.headers);
    const tr = headers.get('tr_id');
    const code = parsedUrl.searchParams.get('FID_INPUT_ISCD');
    restCalls.push({ path: pathname, tr, code });

    if (pathname === '/oauth2/tokenP') {
      return Response.json({ access_token: 'MOCK_400_ACCESS_TOKEN', expires_in: 86_400 });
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
      const sym = code ?? '005930';
      const q = mockState.quotes.get(sym) ?? {
        price: 70_000,
        upper: 91_000,
        lower: 49_000,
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
          acml_vol: '1200000',
          bstp_kor_isnm: '반도체',
          sltr_yn: 'N',
          stck_shrn_iscd: sym,
        },
      });
    }
    if (pathname.endsWith('/inquire-asking-price-exp-ccn')) {
      const sym = code ?? '005930';
      const q = mockState.quotes.get(sym) ?? {
        price: 70_000,
        upper: 91_000,
        lower: 49_000,
        tickSize: 100,
      };
      const output1: Record<string, string> = { aspr_acpt_hour: '130000' };
      for (let i = 1; i <= 10; i++) {
        output1[`askp${i}`] = String(q.price + (i - 1) * q.tickSize);
        output1[`askp_rsqn${i}`] = '50';
        output1[`bidp${i}`] = String(q.price - i * q.tickSize);
        output1[`bidp_rsqn${i}`] = '50';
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
      if (mockState.dailyItemGate) {
        await mockState.dailyItemGate;
      }
      const sym = code ?? '069500';
      if (mockState.dailyItemThrowCodes.has(sym)) {
        throw new Error(`simulated network failure for ${sym}`);
      }
      if (mockState.dailyItemFailCodes.has(sym)) {
        return Response.json({ rt_cd: '1', msg_cd: 'MOCK_DAILY_FAIL' });
      }
      const from = parsedUrl.searchParams.get('FID_INPUT_DATE_1') ?? '20261001';
      const to = parsedUrl.searchParams.get('FID_INPUT_DATE_2') ?? '20261208';
      const dates = krxTradingDates(from, to);
      return Response.json({
        rt_cd: '0',
        output2: dates.map((d) => ({
          stck_bsop_date: d,
          stck_oprc: '70000',
          stck_hgpr: '70500',
          stck_lwpr: '69500',
          stck_clpr: '70200',
          acml_vol: '100000',
        })),
      });
    }
    if (pathname.endsWith('/order-cash')) {
      const rawBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, string>;
      submittedOrders.push({ tr, body: rawBody });
      const odno = String(80_000 + submittedOrders.length).padStart(8, '0');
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
  const sessionDate = opts.sessionDate ?? '2026-12-08';
  const connect = ((url: string) => {
    assertPaperKisWsEndpoint(url);
    const sock = new FakeIssue400Socket();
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
  const noExternalMasterFetch: typeof fetch = async () => {
    throw new Error('offline test fetch');
  };
  const market = new MarketData(store, kis, noExternalMasterFetch);
  market.syncMastersAtomic = async (syncId?: string) => {
    const current = store.masterData();
    const collectedAt = new Date(readNow()).toISOString();
    const kospiRows = current.instruments.filter((row) => row.exchange === 'KOSPI');
    if (kospiRows.length > 0) {
      store.saveMasters(
        [
          {
            exchange: 'KOSPI',
            source: 'https://new.real.download.dws.co.kr/common/master/kospi_code.mst.zip',
            sha256: 'b'.repeat(64),
            collectedAt,
            rows: kospiRows,
          },
        ],
        syncId,
      );
    }
  };
  const sync = new MarketDataSync(store, kis, market, opts.scanning ?? (() => false));
  const notifier = {
    notifyP0: (event: Parameters<P0AlertNotifier['notifyP0']>[0]) => {
      alerts.push(event);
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
    now: readNow,
    setNow: (nextMs: number) => {
      nowMs = nextMs;
      if (opts.useGlobalDateNow) {
        opts.t.mock.timers.setTime(nextMs);
      } else {
        setMockDate(opts.t, nowMs);
      }
    },
    advanceMs: (deltaMs: number) => {
      if (opts.useGlobalDateNow) {
        opts.t.mock.timers.tick(deltaMs);
        nowMs = Date.now();
      } else {
        nowMs += deltaMs;
        setMockDate(opts.t, nowMs);
      }
    },
    cleanup: async () => {
      autopilot.close();
      sync.close();
      await sync.waitForIdle();
      realtime.stop(true);
      store.close();
    },
  };
}

test('#400-1: 매 시각 정각(13:00:01 · 14:00:01 · 15:00:02 KST) 외부 WS 끊김 시 즉시 Fail-Closed DEFENSE_ONLY로 보호하고 당일 approval_key 재사용으로 60초 대기·중복 잔고 폭주 없이 즉시 복구된다', async (t) => {
  const h = createIssue400Harness({
    t,
    initialNowMs: Date.parse('2026-12-08T12:30:00+09:00'),
    sessionDate: '2026-12-08',
  });
  try {
    seedMasterAndHistory(
      h.store,
      [{ code: '005930', name: '삼성전자', sector: '반도체' }],
      '20261208',
    );
    seedPreOpenBaseline(h.store, h.kis.accountFingerprint(), '2026-12-08', 10_000_000);

    await h.autopilot.arm({});
    assert.equal(h.sockets.length, 1);
    assert.equal(h.mockState.approvalKeySeq, 1, '최초 arm 시 approval_key 1회 발급');

    const subscribedCodes = h.autopilot.snapshot().signalBook!.subscribedCodes;
    h.sockets[0]!.emit('open');
    h.sockets[0]!.acknowledgeAll(subscribedCodes, FIXTURE_SECRETS.htsId);
    await new Promise((r) => setTimeout(r, 30));
    await h.autopilot.flushQueue();
    assert.equal(h.autopilot.snapshot().wsMode, 'live_ws');
    assert.equal(h.autopilot.snapshot().phase, 'live_ws');

    for (const [idx, dropIso] of [
      '2026-12-08T13:00:01+09:00',
      '2026-12-08T14:00:01+09:00',
      '2026-12-08T15:00:02+09:00',
    ].entries()) {
      const prevSocket = h.sockets.at(-1)!;
      h.setNow(Date.parse(dropIso));

      // 1) 정각 직후 외부 소켓 단절 → 즉시 Fail-Closed DEFENSE_ONLY 진입 및 P0 경보 발행
      prevSocket.terminate();
      const droppedSnap = h.autopilot.snapshot();
      assert.equal(droppedSnap.wsMode, 'defense_only_rest');
      assert.equal(droppedSnap.phase, 'defense_only_rest');
      assert.equal(h.realtime.status().ordersAllowed, false);

      // 끊긴 이전 소켓으로 뒤늦은 시세가 들어와도 매수 발주 0건
      prevSocket.frame(buildWsPriceFrame('005930', 85_000, 100 + idx, '130001', '20261208'));
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(h.submittedOrders.length, 0);

      // 2) 60초 APPROVAL_COOLDOWN_MS를 기다리지 않고 1.5초 경과만으로 당일 approval_key 재사용 재연결 시작
      const balanceCallsBeforeReconnect = h.restCalls.filter((c) =>
        c.path.endsWith('/inquire-balance'),
      ).length;
      h.advanceMs(1_500);
      await h.autopilot.runSupervisorTick();

      const nextSocket = h.sockets.at(-1)!;
      assert.notEqual(nextSocket, prevSocket, `${dropIso} 단절 후 1.5초 내 신규 소켓 연결이 시작되어야 한다`);
      assert.equal(
        h.mockState.approvalKeySeq,
        1,
        `${dropIso} 일시 단절 시 /oauth2/Approval 재발급 없이 당일 유효 approval_key를 재사용해야 한다`,
      );
      // 구독 ACK 및 REST 대조(onReady) 완료 전까지는 connecting 중에도 phase가 Fail-Closed defense_only_rest를 유지해야 한다
      assert.equal(h.autopilot.snapshot().wsMode, 'connecting');
      assert.equal(h.autopilot.snapshot().phase, 'defense_only_rest');
      assert.equal(
        h.restCalls.filter((c) => c.path.endsWith('/inquire-balance')).length,
        balanceCallsBeforeReconnect,
        '비동기 재연결 직후 autoReconcile과 충돌하는 중복 runDefensePollOnce 잔고 조회가 발생하면 안 된다',
      );

      // 3) 구독 ACK + autoReconcile 완료 시 즉시 live_ws 복귀
      nextSocket.emit('open');
      nextSocket.acknowledgeAll(subscribedCodes, FIXTURE_SECRETS.htsId);
      await new Promise((r) => setTimeout(r, 30));
      await h.autopilot.flushQueue();

      const recoveredSnap = h.autopilot.snapshot();
      assert.equal(recoveredSnap.wsMode, 'live_ws');
      assert.equal(recoveredSnap.phase, 'live_ws');
    }

    assert.equal(
      h.alerts.filter((a) => a.eventType === 'feed_degraded').length,
      3,
      '3회 정각 단절마다 Fail-Closed feed_degraded 알림은 누락 없이 기록되어야 한다',
    );
  } finally {
    await h.cleanup();
  }
});

test('#400-2: 전송 계층 pong만 응답하고 앱 시세 틱이 46초간 0건인 좀비 세션에서도 45초 watchdog이 정상 발화해 DEFENSE_ONLY 전환·보호매도(VTTC0011U)를 집행하며, ping 무응답 조기 감지와 2차 키 재발급·쿨다운이 모두 유지된다', async (t) => {
  t.mock.timers.enable({
    apis: ['Date', 'setInterval', 'setTimeout'],
    now: Date.parse('2026-12-08T10:00:00+09:00'),
  });
  t.after(() => t.mock.timers.reset());
  dateTimersEnabled.add(t.mock.timers);

  const h = createIssue400Harness({
    t,
    initialNowMs: Date.parse('2026-12-08T10:00:00+09:00'),
    sessionDate: '2026-12-08',
    useGlobalDateNow: true,
  });
  try {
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
    seedMasterAndHistory(
      h.store,
      [{ code: '005930', name: '삼성전자', sector: '반도체' }],
      '20261208',
    );
    seedPreOpenBaseline(h.store, h.kis.accountFingerprint(), '2026-12-08', 10_000_000);

    h.autopilot.updatePolicy({
      expectedRevision: 1,
      policy: { useChandelierTrail: false, stopLossPct: 3.0 }, // 유효 손절선 67,900원
    });
    await h.autopilot.arm({ adoptExistingHoldings: ['005930'] });
    const flushMockedAsync = async () => {
      for (let i = 0; i < 8; i++) {
        t.mock.timers.tick(5);
        await new Promise<void>((r) => setImmediate(r));
      }
      await h.autopilot.flushQueue();
    };

    const subscribedCodes = h.autopilot.snapshot().signalBook!.subscribedCodes;
    const ws1 = h.sockets[0]!;
    ws1.emit('open');
    ws1.acknowledgeAll(subscribedCodes, FIXTURE_SECRETS.htsId);
    await flushMockedAsync();
    assert.equal(h.autopilot.snapshot().wsMode, 'live_ws');
    assert.equal(h.mockState.approvalKeySeq, 1);

    // 1) [M1 적대적 좀비 세션 시나리오]:
    //    초기 체결 1건 수신 후 46초 이상 앱 시세 틱은 0건이고 전송 계층 pong만 계속 돌아오는 좀비 게이트웨이 상태 +
    //    그 사이 실제 시장가가 손절선(67,900원) 이하(67,000원)로 급락한 상황!
    ws1.frame(buildWsPriceFrame('005930', 70_200, 10, '100000', '20261208'));
    assert.notEqual(h.realtime.autopilotTick('005930'), null);
    h.mockState.quotes.set('005930', {
      price: 67_000,
      upper: 91_000,
      lower: 49_000,
      tickSize: 100,
    });

    // 22초 경과: 클라이언트 ping이 나가고 서버가 전송 계층 pong만 응답(앱 메시지는 0건)
    h.advanceMs(22_000);
    assert.ok(ws1.pings >= 1, '20초 이상 앱 무음 시 클라이언트 WS ping 제어 프레임을 송신해야 한다');
    ws1.emit('pong');
    // 5초 시세 신선도 가드는 이미 닫혀 있어야 함(Fail-Closed)
    assert.equal(h.realtime.status().fresh, false);
    assert.equal(h.realtime.status().ordersAllowed, false);
    assert.equal(h.realtime.autopilotTick('005930'), null);

    // 24초 추가 경과(총 46초 > 45초 silenceSeconds): 중간에 pong이 또 돌아오더라도 앱 메시지가 0건이므로
    // 절대 live_ws에 고착되지 않고 45초 watchdog이 좀비 소켓을 종료해 DEFENSE_ONLY로 전환해야 한다!
    h.advanceMs(18_000);
    ws1.emit('pong');
    h.advanceMs(6_000);
    await flushMockedAsync();

    assert.equal(ws1.closed, true, 'pong만 오는 46초 앱 무음 좀비 세션은 반드시 종료되어야 한다');

    // 수퍼바이저 방어 폴링(또는 전환 직후 방어 감시)으로 손절선 이탈 보유 종목 보호매도(VTTC0011U) 1건 정확히 집행!
    if (
      h.submittedOrders.filter((o) => o.tr === 'VTTC0011U' && o.body.PDNO === '005930').length === 0
    ) {
      const defensePromise = h.autopilot.runDefensePollOnce();
      await flushMockedAsync();
      await defensePromise;
    }
    assert.equal(
      h.submittedOrders.filter((o) => o.tr === 'VTTC0011U' && o.body.PDNO === '005930').length,
      1,
      '좀비 세션 차단 후 손절선 이탈 보유 종목의 보호매도(VTTC0011U) 1건이 정확히 실행되어야 한다',
    );
    assert.equal(
      h.submittedOrders.filter((o) => o.tr === 'VTTC0012U').length,
      0,
      '신규 매수는 0건이어야 한다',
    );

    // 2) 1차 재연결 시도(기존 당일 approval_key 재사용) 및 connecting 지연 중 방어 폴링 확인
    if (h.sockets.length === 1) {
      h.advanceMs(1_500);
      const reconnect1Promise = h.autopilot.runSupervisorTick();
      await flushMockedAsync();
      await reconnect1Promise;
    }
    const ws2 = h.sockets.at(-1)!;
    assert.notEqual(ws2, ws1);
    assert.equal(h.autopilot.snapshot().wsMode, 'connecting');
    assert.equal(h.autopilot.snapshot().phase, 'defense_only_rest');
    assert.equal(h.mockState.approvalKeySeq, 1, '1차 재연결은 기존 키 재사용');

    // 보호매도 체결 반영 후 남은 보유분 가정(방어 폴링 동작 확인용)
    const balanceBeforeConnectingStall = h.restCalls.filter((c) =>
      c.path.endsWith('/inquire-balance'),
    ).length;
    h.advanceMs(10_500);
    const tickDuringStall = h.autopilot.runSupervisorTick();
    await flushMockedAsync();
    await tickDuringStall;
    assert.ok(
      h.restCalls.filter((c) => c.path.endsWith('/inquire-balance')).length >
        balanceBeforeConnectingStall,
      'connecting 지연 중에도 autoReconcile 미진행 시 REST 방어 폴링이 실행되어야 한다',
    );

    // 3) 1차 재연결(기존 키 재사용) 실패 → 2차 재연결에서 새 approval_key(#2) 발급 및 복구
    ws2.terminate();
    assert.equal(h.autopilot.snapshot().wsMode, 'defense_only_rest');

    h.advanceMs(6_000);
    const reconnect2Promise = h.autopilot.runSupervisorTick();
    await flushMockedAsync();
    await reconnect2Promise;
    const ws3 = h.sockets.at(-1)!;
    assert.notEqual(ws3, ws2);
    assert.equal(h.mockState.approvalKeySeq, 2, '2차 연속 재연결 실패 시 새 approval_key를 발급해야 한다');
    ws3.emit('open');
    ws3.acknowledgeAll(subscribedCodes, FIXTURE_SECRETS.htsId);
    await flushMockedAsync();
    assert.equal(h.autopilot.snapshot().wsMode, 'live_ws');
    assert.equal(h.autopilot.snapshot().phase, 'live_ws');

    // 4) [조기 죽은 TCP 소켓 감지 검증]:
    //    20초 유휴 후 socket.ping()을 보냈으나 pong도 앱 프레임도 13초간 오지 않으면 45초를 기다리지 않고 총 34초(< 45초) 시점에 조기 종료한다!
    h.advanceMs(21_000);
    assert.ok(ws3.pings >= 1, '20초 유휴 시 ping 송신');
    assert.equal(ws3.closed, false);

    h.advanceMs(13_000);
    await new Promise<void>((r) => setImmediate(r));
    assert.equal(
      ws3.closed,
      true,
      'socket.ping() 무응답(pong 미수신) 죽은 TCP 소켓은 45초 이전(34초 시점)에 조기 종료되어야 한다',
    );

    // 5) 키 #2 발급 후 60초 미경과 상태에서 연속 2회 단절 시 잔여 60초 쿨다운 준수 검증
    if (h.sockets.at(-1) === ws3) {
      h.advanceMs(1_500);
      const fastRetry = h.autopilot.runSupervisorTick();
      await flushMockedAsync();
      await fastRetry;
    }
    const ws4 = h.sockets.at(-1)!;
    assert.notEqual(ws4, ws3);
    assert.equal(h.mockState.approvalKeySeq, 2, '1차 재시도는 키 #2 재사용');

    // 키 #2 재사용까지 즉시 실패 → 직전 키 #2 발급으로부터 아직 60초 미만(~36초) 경과했으므로 조기 재발급 보류
    ws4.terminate();
    h.advanceMs(10_000);
    const prematureRetry = h.autopilot.runSupervisorTick();
    await flushMockedAsync();
    await prematureRetry;
    assert.equal(h.sockets.at(-1), ws4, '60초 접속키 재발급 쿨다운 미경과 시 조기 재연결을 보류해야 한다');
    assert.equal(h.mockState.approvalKeySeq, 2);

    // 잔여 쿨다운(20초 추가 경과 → 총 60초 초과) 도달 후에는 정상적으로 키 #3을 발급해 복구한다
    h.advanceMs(20_000);
    const cooledRetry = h.autopilot.runSupervisorTick();
    await flushMockedAsync();
    await cooledRetry;
    const ws5 = h.sockets.at(-1)!;
    assert.notEqual(ws5, ws4);
    assert.equal(h.mockState.approvalKeySeq, 3);
  } finally {
    await h.cleanup();
  }
});

test('#400-2b: [M1 이중 방어] 앱 PINGPONG으로 live_ws 소켓이 살아 있더라도 보유 종목 시세 틱이 30초 이상 멈추고 가격이 손절선을 이탈하면 live_ws 무틱 방어 폴링이 보호매도(VTTC0011U)를 집행한다', async (t) => {
  const h = createIssue400Harness({
    t,
    initialNowMs: Date.parse('2026-12-08T11:00:00+09:00'),
    sessionDate: '2026-12-08',
  });
  try {
    h.mockState.positions = [
      {
        pdno: '005930',
        prdt_name: '삼성전자',
        hldg_qty: '4',
        ord_psbl_qty: '4',
        pchs_avg_pric: '70000',
        prpr: '70000',
      },
    ];
    seedMasterAndHistory(
      h.store,
      [{ code: '005930', name: '삼성전자', sector: '반도체' }],
      '20261208',
    );
    seedPreOpenBaseline(h.store, h.kis.accountFingerprint(), '2026-12-08', 10_000_000);
    h.autopilot.updatePolicy({
      expectedRevision: 1,
      policy: { useChandelierTrail: false, stopLossPct: 3.0 }, // 유효 손절선 67,900원
    });

    await h.autopilot.arm({ adoptExistingHoldings: ['005930'] });
    const subscribedCodes = h.autopilot.snapshot().signalBook!.subscribedCodes;
    const ws = h.sockets[0]!;
    ws.emit('open');
    ws.acknowledgeAll(subscribedCodes, FIXTURE_SECRETS.htsId);
    await new Promise((r) => setTimeout(r, 30));
    await h.autopilot.flushQueue();
    assert.equal(h.autopilot.snapshot().wsMode, 'live_ws');

    // KIS 앱 계층 PINGPONG 메시지는 계속 도착해 소켓은 live_ws로 유지되지만 005930 체결 틱만 31초간 누락된 상황
    h.advanceMs(20_000);
    ws.frame(JSON.stringify({ header: { tr_id: 'PINGPONG' } }));
    h.mockState.quotes.set('005930', {
      price: 67_000,
      upper: 91_000,
      lower: 49_000,
      tickSize: 100,
    });

    h.advanceMs(12_000); // 총 32초 무틱(>= 30초 AUTOPILOT_LIVE_WS_STALE_HOLDING_MS)
    ws.frame(JSON.stringify({ header: { tr_id: 'PINGPONG' } }));
    assert.equal(h.autopilot.snapshot().wsMode, 'live_ws');

    await h.autopilot.runSupervisorTick();
    await h.autopilot.flushQueue();

    assert.equal(
      h.submittedOrders.filter((o) => o.tr === 'VTTC0011U' && o.body.PDNO === '005930').length,
      1,
      'live_ws 유지 중에도 보유 종목 무틱 30초 초과 + 손절선 이탈 시 REST 방어 폴링으로 보호매도 1건이 집행되어야 한다',
    );
  } finally {
    await h.cleanup();
  }
});

test('#400-3: 10종목 post_close_sync가 비동기로 완료(10/10 succeeded)되면 autopilot.dailyClose.syncStatus가 running에서 succeeded로 즉시 확정되고 완료 시각·runId 메타데이터가 기록된다', async (t) => {
  const h = createIssue400Harness({
    t,
    initialNowMs: Date.parse('2026-12-08T15:40:00+09:00'),
    sessionDate: '2026-12-08',
  });
  try {
    const tenSymbols = [
      { code: '069500', name: 'KODEX 200', kind: 'etf' as const, sector: '지수' },
      { code: '229200', name: 'KODEX 코스닥150', kind: 'etf' as const, sector: '지수' },
      { code: '005930', name: '삼성전자', sector: '반도체' },
      { code: '000660', name: 'SK하이닉스', sector: '반도체' },
      { code: '035420', name: 'NAVER', sector: '인터넷' },
      { code: '005380', name: '현대차', sector: '자동차' },
      { code: '051910', name: 'LG화학', sector: '화학' },
      { code: '006400', name: '삼성SDI', sector: '이차전지' },
      { code: '105560', name: 'KB금융', sector: '금융' },
      { code: '068270', name: '셀트리온', sector: '바이오' },
    ];
    seedMasterAndHistory(h.store, tenSymbols, '20261208');
    h.store.update((s) => {
      s.watchlist = tenSymbols.map((sym) => sym.code);
      s.strategies = [];
    });

    let releaseSync!: () => void;
    h.mockState.dailyItemGate = new Promise<void>((resolve) => {
      releaseSync = resolve;
    });

    // 15:40:00 KST 장후 마감 실행: 비동기 post_close_sync가 시작되어 초기에는 running 상태
    const initialClose = await h.autopilot.runPostCloseIfDue('2026-12-08');
    assert.ok(initialClose);
    assert.equal(initialClose.syncTriggered, true);
    assert.equal(initialClose.syncStatus, 'running');
    assert.ok(initialClose.syncRunId);
    assert.equal(initialClose.syncCompletedAt, null);
    assert.equal(h.autopilot.snapshot().dailyClose?.syncStatus, 'running');

    // 진행 중 중복 재진입해도 일지는 1건 멱등 유지되고 syncStatus는 아직 running
    const reenteredWhileRunning = await h.autopilot.runPostCloseIfDue('2026-12-08');
    assert.equal(reenteredWhileRunning?.syncStatus, 'running');
    assert.equal(h.store.read().journal.length, 1);

    // 15:41:20 KST 10종목 동기화 완료(10/10 passed)
    h.setNow(Date.parse('2026-12-08T15:41:20+09:00'));
    releaseSync();
    await h.sync.waitForIdle();
    await Promise.resolve();

    const latestRun = h.store.syncRuns(1, true)[0];
    assert.ok(latestRun);
    assert.equal(latestRun.status, 'succeeded');
    assert.equal(latestRun.masterRefreshed, true);
    assert.equal(latestRun.succeededSymbols, latestRun.totalSymbols);
    assert.ok(latestRun.totalSymbols >= 10);

    // 원장 영속 레코드와 autopilot.snapshot().dailyClose 모두 running이 아닌 succeeded로 확정 전이되어야 한다
    const persistedClose = h.store.autopilotDailyClose(h.kis.accountFingerprint(), '2026-12-08');
    assert.ok(persistedClose);
    assert.equal(persistedClose.syncTriggered, true);
    assert.equal(persistedClose.syncStatus, 'succeeded');
    assert.equal(persistedClose.syncRunId, latestRun.runId);
    assert.equal(persistedClose.syncCompletedAt, '2026-12-08T06:41:20.000Z');
    assert.equal(h.autopilot.snapshot().dailyClose?.syncStatus, 'succeeded');
    assert.equal(h.autopilot.snapshot().dailyClose?.syncCompletedAt, '2026-12-08T06:41:20.000Z');
  } finally {
    await h.cleanup();
  }
});

test('#400-4: post_close_sync 부분 실패(partial)·전체 실패/비동기 예외(failed)·동기 throw·수집 충돌 스킵(409)·기진행 중복 결합·재기동 복구 모든 경로에서 syncStatus가 running에 고착되지 않는다', async (t) => {
  // 1) 부분 실패 (partial): 비기준 종목 1개 HTTP 503 실패
  {
    const h = createIssue400Harness({
      t,
      initialNowMs: Date.parse('2026-12-08T15:42:00+09:00'),
      sessionDate: '2026-12-08',
    });
    try {
      seedMasterAndHistory(
        h.store,
        [{ code: '005930', name: '삼성전자', sector: '반도체' }],
        '20261208',
      );
      h.mockState.dailyItemFailCodes.add('229200');
      await h.autopilot.runPostCloseIfDue('2026-12-08');
      await h.sync.waitForIdle();
      await Promise.resolve();
      const close = h.autopilot.snapshot().dailyClose;
      assert.ok(close);
      assert.equal(close.syncTriggered, true);
      assert.equal(close.syncStatus, 'partial');
      assert.ok(close.syncCompletedAt);
    } finally {
      await h.cleanup();
    }
  }

  // 2) 전체 실패 (failed): 기준 종목 069500 수집 실패(REFERENCE_UNAVAILABLE) 및 collect 내부 비동기 throw(COLLECTION_FAILED)
  {
    const h = createIssue400Harness({
      t,
      initialNowMs: Date.parse('2026-12-08T15:43:00+09:00'),
      sessionDate: '2026-12-08',
    });
    try {
      seedMasterAndHistory(
        h.store,
        [{ code: '005930', name: '삼성전자', sector: '반도체' }],
        '20261208',
      );
      h.mockState.dailyItemFailCodes.add('069500');
      await h.autopilot.runPostCloseIfDue('2026-12-08');
      await h.sync.waitForIdle();
      await Promise.resolve();
      const close = h.autopilot.snapshot().dailyClose;
      assert.ok(close);
      assert.equal(close.syncTriggered, true);
      assert.equal(close.syncStatus, 'failed');
      assert.equal(close.syncReasonCode, 'REFERENCE_UNAVAILABLE');
      assert.ok(close.syncCompletedAt);
    } finally {
      await h.cleanup();
    }
  }

  // 2-b) MarketData.step 자체 비동기 throw 예외 시 COLLECTION_FAILED로 failed 확정
  {
    const h = createIssue400Harness({
      t,
      initialNowMs: Date.parse('2026-12-08T15:43:30+09:00'),
      sessionDate: '2026-12-08',
    });
    try {
      seedMasterAndHistory(
        h.store,
        [{ code: '005930', name: '삼성전자', sector: '반도체' }],
        '20261208',
      );
      t.mock.method(h.market, 'step', async () => {
        throw new Error('unexpected step failure');
      });
      await h.autopilot.runPostCloseIfDue('2026-12-08');
      await h.sync.waitForIdle();
      await Promise.resolve();
      const close = h.autopilot.snapshot().dailyClose;
      assert.ok(close);
      assert.equal(close.syncTriggered, true);
      assert.equal(close.syncStatus, 'failed');
      assert.equal(close.syncReasonCode, 'COLLECTION_FAILED');
      assert.ok(close.syncCompletedAt);
    } finally {
      await h.cleanup();
    }
  }

  // 3) sync.start() 동기 throw 예외 발생 시 failed 확정
  {
    const h = createIssue400Harness({
      t,
      initialNowMs: Date.parse('2026-12-08T15:44:00+09:00'),
      sessionDate: '2026-12-08',
    });
    try {
      seedMasterAndHistory(
        h.store,
        [{ code: '005930', name: '삼성전자', sector: '반도체' }],
        '20261208',
      );
      t.mock.method(h.sync, 'start', () => {
        throw new Error('sync start unexpected throw');
      });
      const close = await h.autopilot.runPostCloseIfDue('2026-12-08');
      assert.ok(close);
      assert.equal(close.syncTriggered, false);
      assert.equal(close.syncStatus, 'failed');
      assert.equal(close.syncReasonCode, 'SYNC_START_FAILED');
      assert.ok(close.syncCompletedAt);
    } finally {
      await h.cleanup();
    }
  }

  // 4) 타 수집 진행 중(409 COLLECTION_ACTIVE) 스킵 시 숫자 "409"나 "running"이 아닌 skipped + COLLECTION_ACTIVE 확정
  {
    const h = createIssue400Harness({
      t,
      initialNowMs: Date.parse('2026-12-08T15:45:00+09:00'),
      sessionDate: '2026-12-08',
      scanning: () => true,
    });
    try {
      seedMasterAndHistory(
        h.store,
        [{ code: '005930', name: '삼성전자', sector: '반도체' }],
        '20261208',
      );
      const close = await h.autopilot.runPostCloseIfDue('2026-12-08');
      assert.ok(close);
      assert.equal(close.syncTriggered, false);
      assert.equal(close.syncStatus, 'skipped');
      assert.equal(close.syncReasonCode, 'COLLECTION_ACTIVE');
      assert.ok(close.syncCompletedAt);
    } finally {
      await h.cleanup();
    }
  }

  // 5) 동일 거래일 동기화가 이미 실행 중(deduplicated: true)일 때 재결합하여 완료 시 succeeded 전이
  {
    const h = createIssue400Harness({
      t,
      initialNowMs: Date.parse('2026-12-08T15:46:00+09:00'),
      sessionDate: '2026-12-08',
    });
    try {
      seedMasterAndHistory(
        h.store,
        [{ code: '005930', name: '삼성전자', sector: '반도체' }],
        '20261208',
      );
      let releaseGate!: () => void;
      h.mockState.dailyItemGate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      const preStarted = h.sync.start({
        trigger: 'manual',
        targetDate: '20261208',
        includeMaster: false,
      });
      assert.equal(preStarted.code, 202);

      const closeDuringDedupe = await h.autopilot.runPostCloseIfDue('2026-12-08');
      assert.ok(closeDuringDedupe);
      assert.equal(closeDuringDedupe.syncTriggered, true);
      assert.equal(closeDuringDedupe.syncStatus, 'running');

      releaseGate();
      await h.sync.waitForIdle();
      await Promise.resolve();
      assert.equal(h.autopilot.snapshot().dailyClose?.syncStatus, 'succeeded');
    } finally {
      await h.cleanup();
    }
  }

  // 6) 영속 DB에 구버전/비정상 종료로 syncStatus="running" 잔류 레코드가 있을 때 Store 재기동 시 즉시 확정 상태로 복구
  const tmpDir = mkdtempSync(join(tmpdir(), 'gon-issue400-recover-'));
  try {
    const dbPath = join(tmpDir, 'workspace.sqlite');
    const h1 = createIssue400Harness({
      t,
      initialNowMs: Date.parse('2026-12-08T15:50:00+09:00'),
      dbPath,
      sessionDate: '2026-12-08',
    });
    const acct = h1.kis.accountFingerprint();
    // 케이스 A: market_sync_runs는 succeeded로 끝났으나 구버전 버그로 autopilot_daily_close만 running으로 남은 행
    h1.store.saveSync({
      runId: 'run-finished-20261207',
      trigger: 'post_close',
      sourceLabel: '장후 동기화',
      targetDate: '20261207',
      status: 'succeeded',
      reasonCode: null,
      calendarSource: 'https://global.krx.co.kr',
      calendarVerified: true,
      scopeLimit: 30,
      totalSymbols: 10,
      succeededSymbols: 10,
      failedSymbols: 0,
      masterRefreshed: false,
      startedAt: '2026-12-07T06:40:00.000Z',
      finishedAt: '2026-12-07T06:41:20.000Z',
      summary: {
        scopeNotice: '우선 범위 수집 기준(범위 밖 미검증)',
        tier1: 2,
        tier2: 8,
        tier1Truncated: false,
        omitted: [],
        halted: [],
        mismatch: [],
        failures: [],
      },
    });
    h1.store.saveAutopilotDailyClose(
      acct,
      '2026-12-07',
      {
        day: '2026-12-07',
        completedAt: '2026-12-07T06:40:01.000Z',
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
        syncTriggered: true,
        syncStatus: 'running',
        journalId: null,
      },
      '2026-12-07T06:40:01.000Z',
    );
    // 케이스 B: 동기화 도중 프로세스가 강제 종료되어 양쪽 모두 running이던 행
    h1.store.saveSync({
      runId: 'run-crashed-20261208',
      trigger: 'post_close',
      sourceLabel: '장후 동기화',
      targetDate: '20261208',
      status: 'running',
      reasonCode: null,
      calendarSource: 'https://global.krx.co.kr',
      calendarVerified: false,
      scopeLimit: 30,
      totalSymbols: 10,
      succeededSymbols: 0,
      failedSymbols: 0,
      masterRefreshed: false,
      startedAt: '2026-12-08T06:40:00.000Z',
      finishedAt: null,
      summary: {
        scopeNotice: '우선 범위 수집 기준(범위 밖 미검증)',
        tier1: 2,
        tier2: 8,
        tier1Truncated: false,
        omitted: [],
        halted: [],
        mismatch: [],
        failures: [],
      },
    });
    h1.store.saveAutopilotDailyClose(
      acct,
      '2026-12-08',
      {
        day: '2026-12-08',
        completedAt: '2026-12-08T06:40:01.000Z',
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
        syncTriggered: true,
        syncStatus: 'running',
        syncRunId: 'run-crashed-20261208',
        journalId: null,
      },
      '2026-12-08T06:40:01.000Z',
    );
    await h1.cleanup();

    const reopened = new Store(dbPath);
    try {
      const recoveredDec7 = reopened.autopilotDailyClose(acct, '2026-12-07');
      assert.ok(recoveredDec7);
      assert.equal(recoveredDec7.syncStatus, 'succeeded');
      assert.equal(recoveredDec7.syncRunId, 'run-finished-20261207');
      assert.equal(recoveredDec7.syncCompletedAt, '2026-12-07T06:41:20.000Z');

      const recoveredDec8 = reopened.autopilotDailyClose(acct, '2026-12-08');
      assert.ok(recoveredDec8);
      assert.equal(recoveredDec8.syncStatus, 'interrupted');
      assert.equal(recoveredDec8.syncReasonCode, 'SERVER_RESTART');
      assert.ok(recoveredDec8.syncCompletedAt);
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('#400-5: [R2 m1~m5] sync.start 후처리 예외 격리(m1)·saveSync SAVEPOINT 격리(m2)·기동 복구 손상 행 방어(m3)·waitForIdle 워처 단일화(m4)·레거시 post_close 정밀 매칭(m5)을 모두 보장한다', async (t) => {
  // 1) [m1 + m4] sync.start()가 202(runId)를 반환한 뒤 syncRunById에서 일시 예외가 발생해도
  //    SYNC_START_FAILED로 오분류하지 않고 running + syncRunId를 유지하며, 반복 재진입에도 waitForIdle 워처는 1회만 부착된다.
  {
    const h = createIssue400Harness({
      t,
      initialNowMs: Date.parse('2026-12-08T15:40:00+09:00'),
      sessionDate: '2026-12-08',
    });
    try {
      seedMasterAndHistory(
        h.store,
        [{ code: '005930', name: '삼성전자', sector: '반도체' }],
        '20261208',
      );
      let releaseGate!: () => void;
      h.mockState.dailyItemGate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });

      const origSyncRunById = h.store.syncRunById.bind(h.store);
      let throwOnce = true;
      t.mock.method(h.store, 'syncRunById', (runId: string) => {
        if (throwOnce) {
          throwOnce = false;
          throw new Error('transient post-start lookup error');
        }
        return origSyncRunById(runId);
      });

      const origWaitForIdle = h.sync.waitForIdle.bind(h.sync);
      let waitForIdleCalls = 0;
      t.mock.method(h.sync, 'waitForIdle', () => {
        waitForIdleCalls += 1;
        return origWaitForIdle();
      });

      const initialClose = await h.autopilot.runPostCloseIfDue('2026-12-08');
      assert.ok(initialClose);
      assert.equal(initialClose.syncTriggered, true);
      assert.equal(
        initialClose.syncStatus,
        'running',
        'sync.start(202) 성공 후 syncRunById 예외 시 SYNC_START_FAILED로 오분류되면 안 된다',
      );
      assert.ok(initialClose.syncRunId, '기동된 syncRunId가 보존되어야 한다');
      assert.equal(waitForIdleCalls, 1);

      // running 도중 수퍼바이저/재진입이 여러 번 호출되어도 waitForIdle 완료 워처는 중복 부착되지 않는다(m4)
      await h.autopilot.runPostCloseIfDue('2026-12-08');
      await h.autopilot.runPostCloseIfDue('2026-12-08');
      await h.autopilot.runPostCloseIfDue('2026-12-08');
      assert.equal(waitForIdleCalls, 1, '동일 account:day:runId에 대해 waitForIdle 워처는 단일 1개만 유지되어야 한다');

      h.setNow(Date.parse('2026-12-08T15:41:10+09:00'));
      releaseGate();
      await origWaitForIdle();
      await Promise.resolve();
      assert.equal(h.autopilot.snapshot().dailyClose?.syncStatus, 'succeeded');
    } finally {
      await h.cleanup();
    }
  }

  // 2) [m2 + m3 + m5] saveSync SAVEPOINT 롤백 격리, 손상 레거시 행이 섞인 DB 기동 방어,
  //    그리고 레거시(syncRunId=null) 행의 post_close 우선 매칭(무관한 manual 실패 및 KIS_UNCONFIGURED 스킵 제외) 검증
  const tmpDir = mkdtempSync(join(tmpdir(), 'gon-issue400-r2-m235-'));
  try {
    const dbPath = join(tmpDir, 'workspace.sqlite');
    const h = createIssue400Harness({
      t,
      initialNowMs: Date.parse('2026-12-08T16:00:00+09:00'),
      dbPath,
      sessionDate: '2026-12-08',
    });
    const acct = h.kis.accountFingerprint();
    const rawDb = (h.store as unknown as { db: DatabaseSync }).db;

    // [m2] 손상된 autopilot_daily_close 행(스키마 불일치 + 트리거 강제 오류 유도)이 있어도 saveSync 본체(market_sync_runs)는 커밋되어야 함
    rawDb.exec(`
      CREATE TEMP TRIGGER fail_corrupt_close_update
      BEFORE UPDATE ON autopilot_daily_close
      WHEN NEW.account = 'corrupt-acct'
      BEGIN
        SELECT RAISE(ABORT, 'simulated daily_close update failure');
      END;
    `);
    h.store.saveAutopilotDailyClose(
      'corrupt-acct',
      '2026-12-06',
      {
        day: '2026-12-06',
        completedAt: '2026-12-06T06:40:01.000Z',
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
        syncTriggered: true,
        syncStatus: 'running',
        syncRunId: 'run-m2-isolated',
        journalId: null,
      },
      '2026-12-06T06:40:01.000Z',
    );
    h.store.saveAutopilotDailyClose(
      acct,
      '2026-12-06',
      {
        day: '2026-12-06',
        completedAt: '2026-12-06T06:40:01.000Z',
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
        syncTriggered: true,
        syncStatus: 'running',
        syncRunId: 'run-m2-isolated',
        journalId: null,
      },
      '2026-12-06T06:40:01.000Z',
    );

    // corrupt-acct 행 UPDATE가 ABORT를 던져도 SAVEPOINT 격리로 market_sync_runs와 정상 계좌 마감 행은 모두 succeeded로 커밋됨!
    h.store.saveSync({
      runId: 'run-m2-isolated',
      trigger: 'post_close',
      sourceLabel: '장후 동기화',
      targetDate: '20261206',
      status: 'succeeded',
      reasonCode: null,
      calendarSource: 'https://global.krx.co.kr',
      calendarVerified: true,
      scopeLimit: 30,
      totalSymbols: 10,
      succeededSymbols: 10,
      failedSymbols: 0,
      masterRefreshed: false,
      startedAt: '2026-12-06T06:40:00.000Z',
      finishedAt: '2026-12-06T06:41:00.000Z',
      summary: {
        scopeNotice: '우선 범위 수집 기준(범위 밖 미검증)',
        tier1: 2,
        tier2: 8,
        tier1Truncated: false,
        omitted: [],
        halted: [],
        mismatch: [],
        failures: [],
      },
    });
    assert.equal(
      h.store.syncRunById('run-m2-isolated')?.status,
      'succeeded',
      '부가 마감 갱신 예외로 market_sync_runs 확정 저장이 롤백되면 안 된다',
    );
    assert.equal(h.store.autopilotDailyClose(acct, '2026-12-06')?.syncStatus, 'succeeded');

    // [m5] 2026-12-07: 장후 post_close 성공(15:41:20) 이후 무관한 manual 실패(16:30)와 KIS_UNCONFIGURED 스킵(16:40)이 추가된 상태
    for (const run of [
      {
        runId: 'run-20261207-post-close-ok',
        trigger: 'post_close' as const,
        sourceLabel: '장후 동기화',
        status: 'succeeded' as const,
        reasonCode: null,
        startedAt: '2026-12-07T06:40:00.000Z',
        finishedAt: '2026-12-07T06:41:20.000Z',
      },
      {
        runId: 'run-20261207-manual-fail',
        trigger: 'manual' as const,
        sourceLabel: '수동 실행',
        status: 'failed' as const,
        reasonCode: 'COLLECTION_FAILED',
        startedAt: '2026-12-07T07:30:00.000Z',
        finishedAt: '2026-12-07T07:31:00.000Z',
      },
      {
        runId: 'run-20261207-unconfigured-skip',
        trigger: 'post_close' as const,
        sourceLabel: '장후 동기화',
        status: 'skipped' as const,
        reasonCode: 'KIS_UNCONFIGURED',
        startedAt: '2026-12-07T07:40:00.000Z',
        finishedAt: '2026-12-07T07:40:00.000Z',
      },
    ]) {
      h.store.saveSync({
        ...run,
        targetDate: '20261207',
        calendarSource: 'https://global.krx.co.kr',
        calendarVerified: true,
        scopeLimit: 30,
        totalSymbols: 10,
        succeededSymbols: run.status === 'succeeded' ? 10 : 0,
        failedSymbols: run.status === 'failed' ? 10 : 0,
        masterRefreshed: false,
        summary: {
          scopeNotice: '우선 범위 수집 기준(범위 밖 미검증)',
          tier1: 2,
          tier2: 8,
          tier1Truncated: false,
          omitted: [],
          halted: [],
          mismatch: [],
          failures: [],
        },
      });
    }
    // syncRunId가 없는 레거시 running 레코드 삽입
    h.store.saveAutopilotDailyClose(
      acct,
      '2026-12-07',
      {
        day: '2026-12-07',
        completedAt: '2026-12-07T06:40:01.000Z',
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
        syncTriggered: true,
        syncStatus: 'running',
        journalId: null,
      },
      '2026-12-07T06:40:01.000Z',
    );

    // [m5 케이스 B] 2026-12-05: KIS_UNCONFIGURED 스킵과 시간대가 전혀 다른 후행 manual 실행만 존재할 때 오매칭 금지
    for (const run of [
      {
        runId: 'run-20261205-skip-only',
        trigger: 'post_close' as const,
        sourceLabel: '장후 동기화',
        status: 'skipped' as const,
        reasonCode: 'KIS_UNCONFIGURED',
        startedAt: '2026-12-05T06:40:00.000Z',
        finishedAt: '2026-12-05T06:40:00.000Z',
      },
      {
        runId: 'run-20261205-unrelated-manual',
        trigger: 'manual' as const,
        sourceLabel: '수동 실행',
        status: 'succeeded' as const,
        reasonCode: null,
        startedAt: '2026-12-05T08:00:00.000Z',
        finishedAt: '2026-12-05T08:01:00.000Z',
      },
    ]) {
      h.store.saveSync({
        ...run,
        targetDate: '20261205',
        calendarSource: 'https://global.krx.co.kr',
        calendarVerified: true,
        scopeLimit: 30,
        totalSymbols: 10,
        succeededSymbols: 10,
        failedSymbols: 0,
        masterRefreshed: false,
        summary: {
          scopeNotice: '우선 범위 수집 기준(범위 밖 미검증)',
          tier1: 2,
          tier2: 8,
          tier1Truncated: false,
          omitted: [],
          halted: [],
          mismatch: [],
          failures: [],
        },
      });
    }
    h.store.saveAutopilotDailyClose(
      acct,
      '2026-12-05',
      {
        day: '2026-12-05',
        completedAt: '2026-12-05T06:40:01.000Z',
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
        syncTriggered: true,
        syncStatus: 'running',
        journalId: null,
      },
      '2026-12-05T06:40:01.000Z',
    );

    // [m3] 비정상 레거시 손상 행(잘못된 JSON 및 비-ISO finished_at) 직접 주입 → Store 재기동이 죽지 않아야 함!
    rawDb
      .prepare('INSERT INTO autopilot_daily_close (account, day, body, created_at) VALUES (?, ?, ?, ?)')
      .run(
        'malformed-legacy-acct',
        '2026-12-04',
        JSON.stringify({ day: 'not-iso-day', syncStatus: 'running' }),
        '2026-12-04T06:40:00.000Z',
      );
    rawDb
      .prepare(
        `INSERT INTO market_sync_runs
         (id, trigger, source_label, target_date, status, reason_code, calendar_source, calendar_verified,
          scope_limit, total_symbols, succeeded_symbols, failed_symbols, master_refreshed, started_at, finished_at, summary_json)
         VALUES (?, 'post_close', '장후 동기화', '20261203', 'succeeded', NULL, 'https://global.krx.co.kr', 1,
                 30, 10, 10, 0, 0, '2026-12-03T06:40:00.000Z', 'NOT_AN_ISO_TIMESTAMP', '{}')`,
      )
      .run('run-bad-finished-ts');
    h.store.saveAutopilotDailyClose(
      acct,
      '2026-12-03',
      {
        day: '2026-12-03',
        completedAt: '2026-12-03T06:40:01.000Z',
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
        syncTriggered: true,
        syncStatus: 'running',
        syncRunId: 'run-bad-finished-ts',
        journalId: null,
      },
      '2026-12-03T06:40:01.000Z',
    );
    await h.cleanup();

    // Store 재기동: 손상 행에도 예외 없이 정상 오픈되며 m5 정밀 매칭 결과가 정확히 반영되어야 한다!
    const reopened = new Store(dbPath);
    try {
      const dec7 = reopened.autopilotDailyClose(acct, '2026-12-07');
      assert.ok(dec7);
      assert.equal(
        dec7.syncStatus,
        'succeeded',
        '후행 manual 실패나 KIS_UNCONFIGURED 스킵에 오염되지 않고 post_close 성공 run에 매칭되어야 한다',
      );
      assert.equal(dec7.syncRunId, 'run-20261207-post-close-ok');

      const dec5 = reopened.autopilotDailyClose(acct, '2026-12-05');
      assert.ok(dec5);
      assert.equal(
        dec5.syncStatus,
        'interrupted',
        'KIS_UNCONFIGURED 스킵 및 비겹침 후행 manual run만 존재할 때는 오매칭 없이 interrupted로 정리되어야 한다',
      );
      assert.equal(dec5.syncReasonCode, 'SERVER_RESTART');

      const dec3 = reopened.autopilotDailyClose(acct, '2026-12-03');
      assert.ok(dec3);
      assert.equal(dec3.syncStatus, 'succeeded');
      assert.ok(dec3.syncCompletedAt, '비-ISO finished_at 레거시 run도 bootNowIso 폴백으로 안전 복구되어야 한다');
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('#417-B (n7 · n8 · n9 · n3): disarm 워처 키 정리·레거시 post_close 우선순위 정렬·saveSync 잠금 재시도·롤백 strictObject 읽기 투영을 검증한다', async (t) => {
  // 1) [n7] disarm 직후 activePostCloseSyncWatchers 즉시 정리 및 구세대 지연 settle이 신세대 워처 키를 삭제하지 않음
  {
    const h = createIssue400Harness({
      t,
      initialNowMs: Date.parse('2026-12-08T15:40:00+09:00'),
      sessionDate: '2026-12-08',
    });
    try {
      seedMasterAndHistory(
        h.store,
        [{ code: '005930', name: '삼성전자', sector: '전기·전자' }],
        '20261208',
      );
      let releaseSyncGate!: () => void;
      const syncGate = new Promise<void>((resolve) => {
        releaseSyncGate = resolve;
      });
      h.mockState.dailyItemGate = syncGate;

      const origWaitForIdle = h.sync.waitForIdle.bind(h.sync);
      const pendingResolvers: Array<() => void> = [];
      const waitForIdleMock = t.mock.method(h.sync, 'waitForIdle', () => {
        return new Promise<void>((resolve) => {
          pendingResolvers.push(resolve);
        });
      });
      try {
        const firstClose = await h.autopilot.runPostCloseIfDue('2026-12-08');
        assert.equal(firstClose?.syncStatus, 'running');
        assert.equal(h.autopilot.activePostCloseSyncWatcherCount, 1);
        assert.equal(pendingResolvers.length, 1);

        // disarm 직후 완료 대기 워처 키가 즉시 정리되어야 한다(n7)
        h.autopilot.disarm({ reason: '워처 정리 검증' });
        assert.equal(h.autopilot.activePostCloseSyncWatcherCount, 0);

        // 재진입 시 새 세대 워처가 정상 재부착되고, 구세대 Promise가 뒤늦게 resolve되어도 신세대 키를 지우지 않아야 한다
        await h.autopilot.runPostCloseIfDue('2026-12-08');
        assert.equal(h.autopilot.activePostCloseSyncWatcherCount, 1);
        assert.equal(pendingResolvers.length, 2);

        pendingResolvers[0]!();
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(
          h.autopilot.activePostCloseSyncWatcherCount,
          1,
          '구세대 waitForIdle finally가 신세대 워처 키를 삭제하면 안 된다',
        );

        releaseSyncGate();
        await origWaitForIdle();
        pendingResolvers[1]!();
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(h.autopilot.activePostCloseSyncWatcherCount, 0);
        assert.equal(h.autopilot.snapshot().dailyClose?.syncStatus, 'succeeded');
      } finally {
        releaseSyncGate();
        for (const res of pendingResolvers) res();
        waitForIdleMock.mock.restore();
      }
    } finally {
      await h.cleanup();
    }
  }

  // 2) [n8 + n9 + n3] 레거시 post_close 우선순위 정렬, saveSync SQLITE_BUSY 유한 재시도, strictObject 롤백 읽기 투영
  const tmpDir = mkdtempSync(join(tmpdir(), 'gon-issue417b-store-'));
  const dbPath = join(tmpDir, 'workspace.sqlite');
  try {
    const store = new Store(dbPath);
    const baseSummary = {
      scopeNotice: '우선 범위 수집 기준(범위 밖 미검증)',
      tier1: 2,
      tier2: 8,
      tier1Truncated: false,
      omitted: [] as string[],
      halted: [] as string[],
      mismatch: [] as string[],
      failures: [] as { code: string; reason: string }[],
    };

    try {
      // [n8-A] 동일일 복수 post_close 실행: 마감 시각(06:40:01Z)과 겹치는 post_close 성공 run이 후행(08:00Z) 무관 post_close 실패 run보다 우선
      store.saveSync({
        runId: 'n8-post-close-at-close',
        trigger: 'post_close',
        sourceLabel: '장후 동기화',
        targetDate: '20261208',
        status: 'succeeded',
        reasonCode: null,
        calendarSource: 'https://global.krx.co.kr',
        calendarVerified: true,
        scopeLimit: 30,
        totalSymbols: 10,
        succeededSymbols: 10,
        failedSymbols: 0,
        masterRefreshed: false,
        startedAt: '2026-12-08T06:40:00.000Z',
        finishedAt: '2026-12-08T06:41:20.000Z',
        summary: baseSummary,
      });
      store.saveSync({
        runId: 'n8-post-close-later-unrelated',
        trigger: 'post_close',
        sourceLabel: '장후 동기화',
        targetDate: '20261208',
        status: 'failed',
        reasonCode: 'COLLECTION_FAILED',
        calendarSource: 'https://global.krx.co.kr',
        calendarVerified: false,
        scopeLimit: 30,
        totalSymbols: 10,
        succeededSymbols: 0,
        failedSymbols: 10,
        masterRefreshed: false,
        startedAt: '2026-12-08T08:00:00.000Z',
        finishedAt: '2026-12-08T08:01:00.000Z',
        summary: baseSummary,
      });
      assert.equal(
        store.findLegacyPostCloseSyncRun('20261208', '2026-12-08T06:40:01.000Z')?.runId,
        'n8-post-close-at-close',
      );

      // [n8-B] 동일 시각 겹침 시 manual보다 post_close가 우선 정렬됨
      store.saveSync({
        runId: 'n8-overlap-post-close',
        trigger: 'post_close',
        sourceLabel: '장후 동기화',
        targetDate: '20261207',
        status: 'succeeded',
        reasonCode: null,
        calendarSource: 'https://global.krx.co.kr',
        calendarVerified: true,
        scopeLimit: 30,
        totalSymbols: 10,
        succeededSymbols: 10,
        failedSymbols: 0,
        masterRefreshed: false,
        startedAt: '2026-12-07T06:40:00.000Z',
        finishedAt: '2026-12-07T06:41:00.000Z',
        summary: baseSummary,
      });
      store.saveSync({
        runId: 'n8-overlap-manual',
        trigger: 'manual',
        sourceLabel: '수동 실행',
        targetDate: '20261207',
        status: 'partial',
        reasonCode: null,
        calendarSource: 'https://global.krx.co.kr',
        calendarVerified: true,
        scopeLimit: 30,
        totalSymbols: 10,
        succeededSymbols: 5,
        failedSymbols: 5,
        masterRefreshed: false,
        startedAt: '2026-12-07T06:40:00.500Z',
        finishedAt: '2026-12-07T06:41:00.000Z',
        summary: baseSummary,
      });
      assert.equal(
        store.findLegacyPostCloseSyncRun('20261207', '2026-12-07T06:40:01.000Z')?.runId,
        'n8-overlap-post-close',
      );

      // [n8-C] 마감 시각(06:40:01Z)에 중복 결합된 진행 중 manual 실행이 2시간 뒤 무관한 post_close 실행보다 우선됨
      store.saveSync({
        runId: 'n8-dedup-manual-active',
        trigger: 'manual',
        sourceLabel: '수동 실행',
        targetDate: '20261204',
        status: 'succeeded',
        reasonCode: null,
        calendarSource: 'https://global.krx.co.kr',
        calendarVerified: true,
        scopeLimit: 30,
        totalSymbols: 10,
        succeededSymbols: 10,
        failedSymbols: 0,
        masterRefreshed: false,
        startedAt: '2026-12-04T06:39:50.000Z',
        finishedAt: '2026-12-04T06:40:40.000Z',
        summary: baseSummary,
      });
      store.saveSync({
        runId: 'n8-unrelated-late-post-close',
        trigger: 'post_close',
        sourceLabel: '장후 동기화',
        targetDate: '20261204',
        status: 'failed',
        reasonCode: 'COLLECTION_FAILED',
        calendarSource: 'https://global.krx.co.kr',
        calendarVerified: false,
        scopeLimit: 30,
        totalSymbols: 10,
        succeededSymbols: 0,
        failedSymbols: 10,
        masterRefreshed: false,
        startedAt: '2026-12-04T08:30:00.000Z',
        finishedAt: '2026-12-04T08:31:00.000Z',
        summary: baseSummary,
      });
      assert.equal(
        store.findLegacyPostCloseSyncRun('20261204', '2026-12-04T06:40:01.000Z')?.runId,
        'n8-dedup-manual-active',
      );

      // [n9] saveSync 일시 SQLITE_BUSY 경합 시 유한 재시도로 복구되고, 상한 초과 시 예외를 그대로 전파
      const origRunTx = store.runInImmediateTx.bind(store);
      let remainingBusyFailures = 2;
      const runTxMock = t.mock.method(store, 'runInImmediateTx', <T>(fn: () => T): T => {
        if (remainingBusyFailures > 0) {
          remainingBusyFailures -= 1;
          throw new Error('SQLITE_BUSY: database is locked');
        }
        return origRunTx(fn);
      });

      store.saveAutopilotDailyClose(
        'acct-n9',
        '2026-12-08',
        {
          day: '2026-12-08',
          completedAt: '2026-12-08T06:40:01.000Z',
          completeness: 'complete',
          completenessNote: null,
          baselineEquity: 10_000_000,
          closingEquity: 10_100_000,
          closingCash: 5_000_000,
          pnlAmount: 100_000,
          pnlPct: 1,
          ordersCount: 1,
          filledBuyCount: 1,
          filledSellCount: 0,
          carriedPositions: [],
          syncTriggered: true,
          syncStatus: 'running',
          syncRunId: 'n9-retry-ok',
          journalId: null,
        },
        '2026-12-08T06:40:01.000Z',
      );

      store.saveSync({
        runId: 'n9-retry-ok',
        trigger: 'post_close',
        sourceLabel: '장후 동기화',
        targetDate: '20261208',
        status: 'succeeded',
        reasonCode: null,
        calendarSource: 'https://global.krx.co.kr',
        calendarVerified: true,
        scopeLimit: 30,
        totalSymbols: 10,
        succeededSymbols: 10,
        failedSymbols: 0,
        masterRefreshed: false,
        startedAt: '2026-12-08T06:40:00.000Z',
        finishedAt: '2026-12-08T06:41:10.000Z',
        summary: baseSummary,
      });
      assert.equal(remainingBusyFailures, 0);
      assert.equal(store.syncRunById('n9-retry-ok')?.status, 'succeeded');
      assert.equal(store.autopilotDailyClose('acct-n9', '2026-12-08')?.syncStatus, 'succeeded');

      remainingBusyFailures = 10;
      assert.throws(
        () =>
          store.saveSync({
            runId: 'n9-retry-exhausted',
            trigger: 'post_close',
            sourceLabel: '장후 동기화',
            targetDate: '20261208',
            status: 'failed',
            reasonCode: 'COLLECTION_FAILED',
            calendarSource: 'https://global.krx.co.kr',
            calendarVerified: false,
            scopeLimit: 30,
            totalSymbols: 10,
            succeededSymbols: 0,
            failedSymbols: 10,
            masterRefreshed: false,
            startedAt: '2026-12-08T06:45:00.000Z',
            finishedAt: '2026-12-08T06:45:10.000Z',
            summary: baseSummary,
          }),
        /SQLITE_BUSY/,
      );
      runTxMock.mock.restore();

      // [n3] 쓰기 경계는 z.strictObject로 미선언 필드를 거부하고, 저장소 읽기·재기동 복구는 차기 버전 추가 필드를 안전 투영한다
      assert.throws(() =>
        store.saveAutopilotDailyClose(
          'acct-n3',
          '2026-12-07',
          {
            day: '2026-12-07',
            completedAt: '2026-12-07T06:40:01.000Z',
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
            futureExtraField: 'should-reject-on-write',
          } as unknown as Parameters<Store['saveAutopilotDailyClose']>[2],
          '2026-12-07T06:40:01.000Z',
        ),
      );
    } finally {
      store.close();
    }

    // 차기 버전이 추가 필드를 기록한 뒤 본 버전으로 코드 롤백된 SQLite 상태 시뮬레이션
    const rawDb = new DatabaseSync(dbPath);
    try {
      rawDb
        .prepare('INSERT INTO autopilot_daily_close (account, day, body, created_at) VALUES (?, ?, ?, ?)')
        .run(
          'acct-n3',
          '2026-12-07',
          JSON.stringify({
            day: '2026-12-07',
            completedAt: '2026-12-07T06:40:01.000Z',
            completeness: 'complete',
            completenessNote: null,
            baselineEquity: 10_000_000,
            closingEquity: 10_200_000,
            closingCash: 6_000_000,
            pnlAmount: 200_000,
            pnlPct: 2,
            ordersCount: 1,
            filledBuyCount: 1,
            filledSellCount: 0,
            carriedPositions: [
              {
                code: '005930',
                qty: 10,
                highestPrice: 73_000,
                effectiveStopPrice: 70_000,
                futurePositionTag: 'vNext',
              },
            ],
            syncTriggered: true,
            syncStatus: 'running',
            syncRunId: 'n8-overlap-post-close',
            journalId: null,
            futureDiagnosticField: { version: 2 },
          }),
          '2026-12-07T06:40:01.000Z',
        );
    } finally {
      rawDb.close();
    }

    const rolledBackStore = new Store(dbPath);
    try {
      const loaded = rolledBackStore.autopilotDailyClose('acct-n3', '2026-12-07');
      assert.ok(loaded);
      assert.equal(loaded.syncStatus, 'succeeded');
      assert.equal(loaded.closingEquity, 10_200_000);
      assert.equal(loaded.carriedPositions.length, 1);
      assert.equal('futureDiagnosticField' in loaded, false);
      assert.equal('futurePositionTag' in loaded.carriedPositions[0]!, false);

      const priorComplete = rolledBackStore.latestPriorAutopilotDailyClose('acct-n3', '2026-12-08');
      assert.ok(priorComplete);
      assert.equal(priorComplete.closingEquity, 10_200_000);
    } finally {
      rolledBackStore.close();
    }

    // [n2] 롤백 투영 읽기 후 기동 복구 재저장을 거친 SQLite 원시 JSON 본문에는 선언 필드만 남고 미선언 필드는 정리됨
    const verifyRawDb = new DatabaseSync(dbPath);
    try {
      const persistedRow = verifyRawDb
        .prepare('SELECT body FROM autopilot_daily_close WHERE account = ? AND day = ?')
        .get('acct-n3', '2026-12-07') as { body: string } | undefined;
      assert.ok(persistedRow);
      const rawPersistedObj = JSON.parse(persistedRow.body) as Record<string, unknown>;
      assert.equal('futureDiagnosticField' in rawPersistedObj, false);
      const rawCarried = (rawPersistedObj.carriedPositions as Array<Record<string, unknown>>)[0]!;
      assert.equal('futurePositionTag' in rawCarried, false);
      assert.deepEqual(
        Object.keys(rawCarried).sort(),
        Object.keys(paperAutopilotDailyCloseSchema.shape.carriedPositions.element.shape).sort(),
      );
    } finally {
      verifyRawDb.close();
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('#418 R2 (m1 · m2): saveSync 실측 잠금 대기 상한(<=1.8초)·busy_timeout(5000ms) 복원 및 saveSync 경로 레거시 버킷 우선순위(0>1>2) 일관성을 검증한다', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'gon-pr418-r2-store-'));
  const dbPath = join(tmpDir, 'workspace.sqlite');
  const baseSummary = {
    scopeNotice: '우선 범위 수집 기준(범위 밖 미검증)',
    tier1: 2,
    tier2: 8,
    tier1Truncated: false,
    omitted: [] as string[],
    halted: [] as string[],
    mismatch: [] as string[],
    failures: [] as { code: string; reason: string }[],
  };

  try {
    const store = new Store(dbPath);
    const lockerDb = new DatabaseSync(dbPath);
    try {
      const internalDb = (store as unknown as { db: DatabaseSync }).db;
      const beforePragma = internalDb.prepare('PRAGMA busy_timeout').get() as { timeout?: number };
      assert.equal(beforePragma.timeout, 5_000);

      // [m1] 별도 연결이 BEGIN IMMEDIATE 쓰기 잠금을 계속 쥐고 있을 때 ~20초가 아닌 1~2초 이내에 탈출하고 5000ms를 복원해야 함
      lockerDb.exec('BEGIN IMMEDIATE');
      const startMs = performance.now();
      assert.throws(
        () =>
          store.saveSync({
            runId: 'm1-real-locked',
            trigger: 'post_close',
            sourceLabel: '장후 동기화',
            targetDate: '20261209',
            status: 'succeeded',
            reasonCode: null,
            calendarSource: 'https://global.krx.co.kr',
            calendarVerified: true,
            scopeLimit: 30,
            totalSymbols: 10,
            succeededSymbols: 10,
            failedSymbols: 0,
            masterRefreshed: false,
            startedAt: '2026-12-09T06:40:00.000Z',
            finishedAt: '2026-12-09T06:41:00.000Z',
            summary: baseSummary,
          }),
        /SQLITE_BUSY|database is locked/i,
      );
      const elapsedMs = performance.now() - startMs;
      assert.ok(
        elapsedMs >= 180 && elapsedMs < 1_800,
        `saveSync 최악 잠금 블로킹이 1.8초 이내여야 한다(실측=${elapsedMs.toFixed(1)}ms)`,
      );
      lockerDb.exec('ROLLBACK');

      const afterPragma = internalDb.prepare('PRAGMA busy_timeout').get() as { timeout?: number };
      assert.equal(afterPragma.timeout, 5_000, 'saveSync 종료 후 기존 busy_timeout(5000ms)이 복원되어야 한다');

      // 잠금 해제 직후 정상 저장 확인
      store.saveSync({
        runId: 'm1-after-unlock',
        trigger: 'post_close',
        sourceLabel: '장후 동기화',
        targetDate: '20261209',
        status: 'succeeded',
        reasonCode: null,
        calendarSource: 'https://global.krx.co.kr',
        calendarVerified: true,
        scopeLimit: 30,
        totalSymbols: 10,
        succeededSymbols: 10,
        failedSymbols: 0,
        masterRefreshed: false,
        startedAt: '2026-12-09T06:40:00.000Z',
        finishedAt: '2026-12-09T06:41:00.000Z',
        summary: baseSummary,
      });
      assert.equal(store.syncRunById('m1-after-unlock')?.status, 'succeeded');

      // [m2-A] 버킷 1(마감 시각에 진행 중인 중복 결합 manual run)이 아직 running일 때,
      //        버킷 2(무관한 후행 post_close 실패 run)가 saveSync로 먼저 들어와도 레거시 마감을 오매칭으로 덮어쓰지 않아야 함
      store.saveSync({
        runId: 'm2-bucket1-active-manual',
        trigger: 'manual',
        sourceLabel: '수동 실행',
        targetDate: '20261206',
        status: 'running',
        reasonCode: null,
        calendarSource: 'https://global.krx.co.kr',
        calendarVerified: false,
        scopeLimit: 30,
        totalSymbols: 10,
        succeededSymbols: 0,
        failedSymbols: 0,
        masterRefreshed: false,
        startedAt: '2026-12-06T06:39:50.000Z',
        finishedAt: null,
        summary: baseSummary,
      });
      store.saveAutopilotDailyClose(
        'acct-m2',
        '2026-12-06',
        {
          day: '2026-12-06',
          completedAt: '2026-12-06T06:40:01.000Z',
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
          syncTriggered: true,
          syncStatus: 'running',
          journalId: null,
        },
        '2026-12-06T06:40:01.000Z',
      );
      store.saveSync({
        runId: 'm2-bucket2-late-post-close-fail',
        trigger: 'post_close',
        sourceLabel: '장후 동기화',
        targetDate: '20261206',
        status: 'failed',
        reasonCode: 'COLLECTION_FAILED',
        calendarSource: 'https://global.krx.co.kr',
        calendarVerified: false,
        scopeLimit: 30,
        totalSymbols: 10,
        succeededSymbols: 0,
        failedSymbols: 10,
        masterRefreshed: false,
        startedAt: '2026-12-06T08:30:00.000Z',
        finishedAt: '2026-12-06T08:31:00.000Z',
        summary: baseSummary,
      });
      assert.equal(
        store.autopilotDailyClose('acct-m2', '2026-12-06')?.syncStatus,
        'running',
        '상위 버킷(버킷 1)이 running인 동안 하위 버킷(버킷 2) 종료가 레거시 마감을 선점하면 안 된다',
      );

      // 버킷 1 manual 실행이 정상 완료되면 해당 run으로 정확히 확정 전이
      store.saveSync({
        runId: 'm2-bucket1-active-manual',
        trigger: 'manual',
        sourceLabel: '수동 실행',
        targetDate: '20261206',
        status: 'succeeded',
        reasonCode: null,
        calendarSource: 'https://global.krx.co.kr',
        calendarVerified: true,
        scopeLimit: 30,
        totalSymbols: 10,
        succeededSymbols: 10,
        failedSymbols: 0,
        masterRefreshed: false,
        startedAt: '2026-12-06T06:39:50.000Z',
        finishedAt: '2026-12-06T06:40:40.000Z',
        summary: baseSummary,
      });
      const settledDec6 = store.autopilotDailyClose('acct-m2', '2026-12-06');
      assert.equal(settledDec6?.syncStatus, 'succeeded');
      assert.equal(settledDec6?.syncRunId, 'm2-bucket1-active-manual');

      // [m2-B] 버킷 0(마감 시각 겹침 post_close 성공)이 이미 존재할 때 후행 버킷 2(post_close 실패) saveSync가 호출되면 버킷 0으로 귀속
      store.saveSync({
        runId: 'm2-bucket0-post-close-ok',
        trigger: 'post_close',
        sourceLabel: '장후 동기화',
        targetDate: '20261205',
        status: 'succeeded',
        reasonCode: null,
        calendarSource: 'https://global.krx.co.kr',
        calendarVerified: true,
        scopeLimit: 30,
        totalSymbols: 10,
        succeededSymbols: 10,
        failedSymbols: 0,
        masterRefreshed: false,
        startedAt: '2026-12-05T06:40:00.000Z',
        finishedAt: '2026-12-05T06:41:10.000Z',
        summary: baseSummary,
      });
      store.saveAutopilotDailyClose(
        'acct-m2',
        '2026-12-05',
        {
          day: '2026-12-05',
          completedAt: '2026-12-05T06:40:01.000Z',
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
          syncTriggered: true,
          syncStatus: 'running',
          journalId: null,
        },
        '2026-12-05T06:40:01.000Z',
      );
      store.saveSync({
        runId: 'm2-bucket2-post-close-fail',
        trigger: 'post_close',
        sourceLabel: '장후 동기화',
        targetDate: '20261205',
        status: 'failed',
        reasonCode: 'COLLECTION_FAILED',
        calendarSource: 'https://global.krx.co.kr',
        calendarVerified: false,
        scopeLimit: 30,
        totalSymbols: 10,
        succeededSymbols: 0,
        failedSymbols: 10,
        masterRefreshed: false,
        startedAt: '2026-12-05T08:00:00.000Z',
        finishedAt: '2026-12-05T08:01:00.000Z',
        summary: baseSummary,
      });
      const settledDec5 = store.autopilotDailyClose('acct-m2', '2026-12-05');
      assert.equal(settledDec5?.syncStatus, 'succeeded');
      assert.equal(settledDec5?.syncRunId, 'm2-bucket0-post-close-ok');
    } finally {
      try {
        if (lockerDb.isTransaction) lockerDb.exec('ROLLBACK');
      } catch {
        // ignore
      }
      lockerDb.close();
      store.close();
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
