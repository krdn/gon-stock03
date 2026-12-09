import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
}) {
  let nowMs = opts.initialNowMs;
  setMockDate(opts.t, nowMs);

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
      const tradeDate = new Date(nowMs + 9 * 3_600_000)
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
    () => nowMs,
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
    () => nowMs,
  );
  const market = new MarketData(store, kis);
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
    now: () => nowMs,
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
    now: () => nowMs,
    setNow: (nextMs: number) => {
      nowMs = nextMs;
      setMockDate(opts.t, nowMs);
    },
    advanceMs: (deltaMs: number) => {
      nowMs += deltaMs;
      setMockDate(opts.t, nowMs);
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

test('#400-2: 재사용 approval_key 재연결 연속 실패 시 2차 시도에서 새 키를 재발급하며, 제어 프레임 ping/pong 생존 갱신과 진짜 시세 단절 시 Fail-Closed DEFENSE_ONLY 손절 보호가 모두 유지된다', async (t) => {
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

    // 1) 초기 시세 수신 후 25초간 체결 틱이 없어도 클라이언트 ping 송신 + 서버 pong 응답 시 소켓은 유지되되,
    //    5초 시세 신선도 가드(fresh=false / autopilotTick=null)는 절대 완화되지 않음을 검증
    ws1.frame(buildWsPriceFrame('005930', 70_200, 10, '100000', '20261208'));
    assert.notEqual(h.realtime.autopilotTick('005930'), null);

    h.advanceMs(25_000);
    t.mock.timers.tick(25_000);
    assert.ok(ws1.pings >= 1, '20초 이상 프레임 무음 시 클라이언트 WS ping 제어 프레임을 송신해야 한다');
    ws1.emit('pong');

    h.advanceMs(25_000);
    t.mock.timers.tick(25_000);
    // 총 50초(> 45초 silenceSeconds)가 지났으나 25초 시점 pong 수신으로 소켓은 끊기지 않음
    assert.equal(h.autopilot.snapshot().wsMode, 'live_ws');
    // 그러나 마지막 체결 시세(quoteTime)는 50초 전이므로 시세 신선도는 반드시 false(Fail-Closed)!
    assert.equal(h.realtime.status().fresh, false);
    assert.equal(h.realtime.status().ordersAllowed, false);
    assert.equal(h.realtime.autopilotTick('005930'), null);

    // 2) 진짜 네트워크 단절(46초간 아무 프레임·pong도 없음) → watchdog이 소켓을 종료하고 즉시 Fail-Closed DEFENSE_ONLY 전환
    h.advanceMs(46_000);
    t.mock.timers.tick(46_000);
    await new Promise<void>((r) => setImmediate(r));
    assert.equal(ws1.closed, true);
    assert.equal(h.autopilot.snapshot().wsMode, 'defense_only_rest');
    assert.equal(h.autopilot.snapshot().phase, 'defense_only_rest');

    // 1.5초 경과 후 1차 재연결 시도(기존 당일 approval_key 재사용)
    h.advanceMs(1_500);
    const reconnect1Promise = h.autopilot.runSupervisorTick();
    await flushMockedAsync();
    await reconnect1Promise;
    const ws2 = h.sockets.at(-1)!;
    assert.notEqual(ws2, ws1);
    assert.equal(h.autopilot.snapshot().wsMode, 'connecting');
    assert.equal(h.autopilot.snapshot().phase, 'defense_only_rest');
    assert.equal(h.mockState.approvalKeySeq, 1, '1차 재연결은 기존 키 재사용');

    // connecting 상태로 핸드셰이크가 6초 이상 지연되더라도 보유 종목 REST 손절 감시가 굶주리지 않고 실행된다
    const balanceBeforeConnectingStall = h.restCalls.filter((c) =>
      c.path.endsWith('/inquire-balance'),
    ).length;
    h.advanceMs(6_500);
    const tickDuringStall = h.autopilot.runSupervisorTick();
    await flushMockedAsync();
    await tickDuringStall;
    assert.ok(
      h.restCalls.filter((c) => c.path.endsWith('/inquire-balance')).length >
        balanceBeforeConnectingStall,
      'connecting 지연(>=6초) 중에도 autoReconcile 미진행 시 REST 방어 폴링이 실행되어야 한다',
    );

    // 3) 1차 재연결(기존 키 재사용)이 서버 측 키 만료·거절로 실패하면 2차 재연결에서는 새 approval_key를 발급한다
    ws2.terminate();
    assert.equal(h.autopilot.snapshot().wsMode, 'defense_only_rest');

    // 단절 상태에서 보유 종목 가격이 손절선(67,900원) 이하(67,000원)로 급락하면 REST 방어 감시가 보호매도를 정상 집행한다
    h.mockState.quotes.set('005930', {
      price: 67_000,
      upper: 91_000,
      lower: 49_000,
      tickSize: 100,
    });
    const defensePromise = h.autopilot.runDefensePollOnce();
    await flushMockedAsync();
    await defensePromise;
    assert.equal(
      h.submittedOrders.filter((o) => o.tr === 'VTTC0011U' && o.body.PDNO === '005930').length,
      1,
      'DEFENSE_ONLY 상태에서 손절선 이탈 보유 종목의 REST 보호매도가 정상 집행되어야 한다',
    );
    assert.equal(
      h.submittedOrders.filter((o) => o.tr === 'VTTC0012U').length,
      0,
      'DEFENSE_ONLY 상태에서 신규 매수는 0건이어야 한다',
    );

    // 최초 발급 후 이미 60초 이상 경과했으므로 지수 백오프(5초) 경과 직후 2차 재연결에서 새 approval_key(#2) 발급 및 복구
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

    // 4) 새 approval_key(#2) 발급 직후 10초 만에 연속 2회 단절되면, 2차 키 재발급 시도는 잔여 60초 쿨다운(~50초)을 정확히 준수한다
    h.advanceMs(10_000);
    ws3.terminate();
    h.advanceMs(1_500);
    const fastRetry = h.autopilot.runSupervisorTick();
    await flushMockedAsync();
    await fastRetry;
    const ws4 = h.sockets.at(-1)!;
    assert.notEqual(ws4, ws3);
    assert.equal(h.mockState.approvalKeySeq, 2, '1차 재시도는 키 #2 재사용');

    // 키 #2 재사용까지 즉시 실패 → 직전 키 발급으로부터 ~11.5초만 지났으므로 잔여 ~48.5초 쿨다운 전에는 재발급을 시도하지 않음
    ws4.terminate();
    h.advanceMs(10_000);
    const prematureRetry = h.autopilot.runSupervisorTick();
    await flushMockedAsync();
    await prematureRetry;
    assert.equal(h.sockets.at(-1), ws4, '60초 접속키 재발급 쿨다운 미경과 시 조기 재연결을 보류해야 한다');
    assert.equal(h.mockState.approvalKeySeq, 2);

    // 잔여 쿨다운(40초 추가 경과 → 총 61.5초) 도달 후에는 정상적으로 키 #3을 발급해 복구한다
    h.advanceMs(40_000);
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
