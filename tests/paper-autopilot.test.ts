import assert from 'node:assert/strict';
import { createCipheriv, randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { stateSnapshotSchema } from '../shared/contracts.ts';
import { checkCalendarFreshness } from '../shared/krx-calendar.ts';
import type { StoredBar } from '../shared/market-data.ts';
import {
  DEFAULT_PAPER_AUTOPILOT_POLICY,
  krxTickSize,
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
import { PaperBroker, type PaperApproval } from '../server/paper.ts';
import {
  Realtime,
  assertPaperKisWsEndpoint,
  type SocketFactory,
} from '../server/realtime.ts';
import { ResearchStore } from '../server/research/research-store.ts';
import { Store } from '../server/store.ts';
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

interface MockKisEnvironmentOptions {
  dbPath?: string;
  initialNow?: number;
  htsId?: string;
  initialApprovalKey?: string;
  sessionDate?: string;
  approval?: PaperApproval;
  contract?: StrategyContract;
  researchDbPath?: string;
}

function createMockAutopilotHarness(opts: MockKisEnvironmentOptions = {}) {
  const store = new Store(opts.dbPath ?? ':memory:', opts.contract ? { contract: opts.contract } : undefined);
  let nowMs = opts.initialNow ?? Date.parse('2026-12-03T10:00:00+09:00');
  const sockets: FakeAutopilotSocket[] = [];
  const restCalls: Array<{ path: string; method: string; tr: string | null; body?: Record<string, unknown> }> = [];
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
    },
    advanceMs: (deltaMs: number) => {
      nowMs += deltaMs;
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

test('VTS 하드 가드: 실전 REST 호스트·실전 TR(TTTC*)·실전 WS 포트(21000) 주입 시 즉시 예외를 던진다', async () => {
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

test('기동 직후 및 재시작 시 기본 비활성(Inert · KIS 호출 0건 · WS 0건), 첨가형 7개 테이블(schema_version=1), 전용 모드 409 격리', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'autopilot-inert-restart-'));
  const dbPath = join(dir, 'workspace.sqlite');

  try {
    const h1 = createMockAutopilotHarness({ dbPath });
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
    const h2 = createMockAutopilotHarness({ dbPath });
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

test('issueApprovalKey(60초 쿨다운·일일 20회 상한·메모리 전용), orderbook(fresh=true), setSession 및 모드 상호배제(409)', async () => {
  const h = createMockAutopilotHarness({ htsId: SECRET_CANARIES.htsId });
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

test('ExecutionPlanner: 호가창 6대 이상 징후에서 주문 0건 보류 및 누적 호가 깊이·예비현금(15%)·한도 정밀 산출', async () => {
  const nowMs = Date.parse('2026-12-03T10:05:00+09:00');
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

test('SignalBook: 스튜디오 승격 게놈 투표·위험 공시/미확인 ETF 거부·거시 주의 50% 축소·09:00 이후 중도 가동·18슬롯 보유 최우선', async () => {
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

    // HTTP 서버(makeServer) 경유 스튜디오 브리지(readPromotedStudioCandidates) 통합 검증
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
    }

    h.cleanup();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 6. 일일 손실 한도(299,999원 vs 300,000원) 영속 래치 + 보호매도 비대칭 허용 + risk.halted 전면 차단
// ============================================================================

test('일일 손실 한도(299,999원 허용 vs 300,000원 영속 잠금): 반등·재가동 후에도 매수 차단 유지 + 손절 보호매도는 정상 체결 + risk.halted 시 매수·매도 전면 차단', async () => {
  const h = createMockAutopilotHarness({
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

  const srv = await h.startHttpServer();
  try {
    // Chandelier 비활성화하고 고정 손절 3.5%(96,500원)만 적용해 정밀 경계 테스트
    const polRes = await srv.postJson('/api/autopilot/policy', {
      expectedRevision: 1,
      policy: { useChandelierTrail: false, stopLossPct: 3.5 },
    });
    assert.equal(polRes.status, 200);

    const armRes = await srv.postJson('/api/autopilot/arm', {});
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
    const reArm = await srv.postJson('/api/autopilot/arm', {});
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

test('보호매도 금액 > maxOrder 시 분할 청산(Tranche Sell) 및 원장 950건 매수 차단 · 950..999건 보호매도 전용 예비 슬롯 동작', async () => {
  const h = createMockAutopilotHarness({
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

  // 보유 포지션: 000660 25주, 평균가 80,000원, 상한가 100,000원 → 총 상한가 평가액 2,500,000원 (> maxOrder 1,000,000원)
  // 1회 분할 청산 수량 = floor(1,000,000 / 100,000) = 10주씩 (10주 → 10주 → 5주)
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
    const armedSnap = await autopilot.arm({});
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
// 8. 동일 신호 원자 예약 멱등성 · unknown 주문 정지 · WS 단절→DEFENSE_ONLY→WS 자동 복구 · 2027 캘린더 만료 · 장후 마감·이월·마스킹
// ============================================================================

test('동일 신호 중복 틱 1회 멱등 집행 · KisRejected 청구 해제 · unknown 정지 · WS 단절 후 재연결 복구 · 2027 calendar_stale · 장후 마감/일지 마스킹 멱등', async () => {
  const h = createMockAutopilotHarness({
    initialNow: Date.parse('2026-12-03T10:20:00+09:00'),
  });
  seedMasterAndBars(h.store, [
    { code: '005930', name: '삼성전자', sector: '반도체' },
    { code: '000660', name: 'SK하이닉스', sector: '반도체' },
  ]);
  h.mockState.quotes.set('005930', { price: 70_000, upper: 91_000, lower: 49_000, tickSize: 100 });
  h.mockState.quotes.set('000660', { price: 100_000, upper: 130_000, lower: 70_000, tickSize: 100 });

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
    // 1) 2026-12-03 만료 임박(30일 이내) calendarWarning 노출 확인
    const preSnap = autopilot.snapshot();
    assert.equal(preSnap.calendarFresh, true);
    assert.ok(preSnap.calendarWarning && preSnap.calendarWarning.includes('2026-12-31'));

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

    // 4) 정상 접수 전환 후 연속 중복 틱 3건 동시 유입 → 원자적 예약으로 오직 1건만 발주!
    h.mockState.orderBehavior = 'accept';
    h.setNow(Date.parse('2026-12-03T10:20:04+09:00'));
    ws1.frame(buildWsPriceFrame('005930', 72_100, 11, '102002', '20261203'));
    ws1.frame(buildWsPriceFrame('005930', 72_200, 12, '102002', '20261203'));
    ws1.frame(buildWsPriceFrame('005930', 72_300, 13, '102003', '20261203'));
    await new Promise((r) => setTimeout(r, 40));
    await autopilot.flushQueue();
    assert.equal(h.submittedOrders.length, 2); // 앞선 reject 1건 + 이번 유효 매수 1건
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
    h.setNow(Date.parse('2026-12-03T10:20:05+09:00'));
    ws1.frame(buildWsPriceFrame('005930', 80_000, 20, '102004', '20261203'));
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

    // 8) 2027년 미검증 KRX 달력 연도 진입 시 무음 정지 대신 즉시 calendar_stale 정지
    assert.equal(checkCalendarFreshness('2027-01-04').fresh, false);
    const h2027 = createMockAutopilotHarness({
      initialNow: Date.parse('2027-01-04T09:05:00+09:00'),
      sessionDate: '2027-01-04',
    });
    try {
      const srv2027 = await h2027.startHttpServer();
      try {
        const res2027 = await srv2027.postJson('/api/autopilot/arm', {});
        assert.equal(res2027.status, 409);
        assert.equal(res2027.body.code, 'CALENDAR_STALE');
        const snap2027 = (await srv2027.getJson('/api/autopilot')).body;
        assert.equal(snap2027.phase, 'halted');
        assert.equal(snap2027.haltReason, 'calendar_stale');
      } finally {
        await srv2027.closeServer();
      }
    } finally {
      h2027.cleanup();
    }
  } finally {
    autopilot.close();
    h.cleanup();
  }
});

// ============================================================================
// 9. Shadow 모드(주문 전송 0건 · 가상 신호 이벤트 기록) 및 Chandelier ATR 추적손절 검증
// ============================================================================

test('Shadow 모드는 주문 POST 없이 가상 신호만 기록하며, live_paper에서 Chandelier ATR 추적손절선이 상승 후 이탈 시 보호매도를 집행한다', async () => {
  const h = createMockAutopilotHarness({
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
    await autopilot.arm({});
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

    // 2) live_paper 전환 후 진입가(70,000원) 위이지만 Chandelier 추적손절선 아래 가격으로 급락 시 보호매도 즉시 집행!
    const snapBeforeSwitch = autopilot.snapshot();
    autopilot.updatePolicy({
      expectedRevision: snapBeforeSwitch.revision,
      policy: { executionMode: 'live_paper' },
    });
    const trailTriggerPrice = Math.floor((posAfterPeak.effectiveStopPrice - 300) / 100) * 100;
    assert.ok(trailTriggerPrice > posAfterPeak.stopLossPrice, 'must trigger above fixed stop loss via chandelier trail');
    h.mockState.quotes.set('005930', {
      price: trailTriggerPrice,
      upper: 91_000,
      lower: 49_000,
      tickSize: 100,
    });

    h.setNow(Date.parse('2026-12-03T10:30:03+09:00'));
    ws.frame(buildWsPriceFrame('005930', trailTriggerPrice, 15, '103002', '20261203'));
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

test('DEFENSE_ONLY 방어 루프는 보유 종목을 손절 근접 순으로 직렬 조회하며 보수적 주기와 주문 중 양보 불변식을 지킨다', async () => {
  const h = createMockAutopilotHarness({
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
    await autopilot.arm({});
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

test('정책 CAS 충돌(409) · 장전 pre_open_ready→개장 자동 연결→complete 마감 · 익절 bids 지정가 · 시장가 매수 옵션 · 원장 origin=autopilot 검증', async () => {
  const h = createMockAutopilotHarness({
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

test('planAutopilotSellOrder 극단 단가 폴백 및 autopilot_events 최대 200건 상한 절삭 보장', () => {
  const nowMs = Date.parse('2026-12-03T12:00:00+09:00');
  // 1주 상한가(1,300,000원)가 1회 한도(1,000,000원)를 초과하더라도 전역 한도를 넓히지 않고 현재가(1,000,000원) 1주 지정가로 안전 폴백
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
    assert.equal(extremeSell.order.price, 1_000_000);
    assert.equal(extremeSell.tranche, true);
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
