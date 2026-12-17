import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KisClient } from '../server/kis.ts';
import { Store } from '../server/store.ts';
import { PaperBroker } from '../server/paper.ts';
import {
  PaperAutopilot,
  evaluateStartupProtectiveResume,
} from '../server/autopilot/service.ts';
import { Realtime, type SocketFactory } from '../server/realtime.ts';
import { MarketData } from '../server/market-data.ts';
import { MarketDataSync } from '../server/market-sync.ts';
import { readSqliteSchemaSignature } from '../scripts/prod-ctl.ts';
import type { StoredBar } from '../shared/market-data.ts';
import type { BrokerOrder, KisOrderbook } from '../shared/model.ts';

const AES_KEY = '0123456789abcdef0123456789abcdef';
const AES_IV = '0123456789abcdef';

const DAY1_ISO = '2026-12-17';
const DAY1_YMD = '20261217';
const DAY2_ISO = '2026-12-18';
const DAY2_YMD = '20261218';

// 2026-12-17 09:02:19 KST
const DAY1_OPEN_MS = Date.parse('2026-12-17T00:02:19.000Z');
// 2026-12-18 08:40:00 KST (장전 08:40 pre-open-auto-arm 시각)
const DAY2_PREOPEN_0840_MS = Date.parse('2026-12-17T23:40:00.000Z');
// 2026-12-18 09:15:00 KST (정규장 중 보호매도·기동 평가 시각)
const DAY2_INTRADAY_MS = Date.parse('2026-12-18T00:15:00.000Z');

/** `origin/main` 기준 무DDL(`ddlChanges = 0`) `workspace.sqlite` 스키마 SHA-256 해시. */
const PINNED_WORKSPACE_SCHEMA_HASH =
  '89664e3ebda93f6815916c203eeddacb60e40de61666e43c1f842e0cf010aa19';

function makeOrderbook(params: {
  code: string;
  ask1: number;
  bid1: number;
  tick: number;
  observedAt?: string;
}): KisOrderbook {
  const { code, ask1, bid1, tick, observedAt = new Date(DAY1_OPEN_MS).toISOString() } = params;
  return {
    code,
    asks: [
      { level: 1, price: ask1, qty: 500 },
      { level: 2, price: ask1 + tick, qty: 500 },
      { level: 3, price: ask1 + tick * 2, qty: 500 },
    ],
    bids: [
      { level: 1, price: bid1, qty: 500 },
      { level: 2, price: bid1 - tick, qty: 500 },
      { level: 3, price: bid1 - tick * 2, qty: 500 },
    ],
    totalAskQty: 1500,
    totalBidQty: 1500,
    asprTime: '090219',
    observedAt,
  };
}

class FakeRealtimeSocket extends EventEmitter {
  sentPayloads: string[] = [];

  send(data: string): void {
    this.sentPayloads.push(data);
  }

  pong(_data: string): void {}

  terminate(): void {
    this.emit('close');
  }

  close(): void {
    this.emit('close');
  }

  frame(raw: string): void {
    this.emit('message', Buffer.from(raw), false);
  }

  acknowledgeAll(codes: readonly string[], htsId = 'syn-hts'): void {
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

/**
 * 자율 모의매매 ATR 계산 및 마스터 종목 검증을 위한 합성 일봉 픽스처를 시드한다.
 */
function seedSyntheticDailyBars(store: Store, codes: readonly string[], beforeYmd: string): void {
  const endDate = new Date(
    `${beforeYmd.slice(0, 4)}-${beforeYmd.slice(4, 6)}-${beforeYmd.slice(6, 8)}T00:00:00Z`,
  );
  const cursor = new Date(endDate);
  cursor.setUTCDate(cursor.getUTCDate() - 170);
  const dates: string[] = [];
  while (dates.length < 75) {
    cursor.setUTCDate(cursor.getUTCDate() + 1);
    const wd = cursor.getUTCDay();
    const compact = cursor.toISOString().slice(0, 10).replaceAll('-', '');
    if (compact >= beforeYmd) break;
    if (wd >= 1 && wd <= 5) dates.push(compact);
  }

  for (const code of codes) {
    const basePrice = code === '091170' ? 13_400 : 70_000;
    const step = code === '091170' ? 10 : 100;
    const bars: StoredBar[] = dates.map((date, idx) => {
      const close = basePrice + (idx % 10) * step;
      return {
        code,
        date,
        open: close - step,
        high: close + step * 2,
        low: close - step * 2,
        close,
        volume: 1_200_000,
        adjustment: 'raw',
        source: 'kis-rest',
        collectedAt: '2026-12-10T10:00:00.000Z',
      };
    });
    store.saveMorningScanSymbol(code, bars.at(-1)!.date, 'syn-cal-hash', 'passed', bars);
  }
}

/**
 * 이슈 #489 검증용 완전 격리 합성 하네스를 생성한다(외부 네트워크·운영 DB 접근 0건).
 */
function createIssue489Harness(options?: {
  dbPath?: string;
  leaseDir?: string;
  initialNowMs?: number;
}) {
  let currentNowMs = options?.initialNowMs ?? DAY1_OPEN_MS;
  const sockets: FakeRealtimeSocket[] = [];

  const state = {
    cash: '50000000',
    totalEquity: '50000000',
    nonCreditCash: '50000000',
    nonCreditQty: '2000',
    balanceCalls: 0,
    dailyOrdersCalls: 0,
    onBeforeBalance: undefined as ((callSeq: number) => void) | undefined,
    failPostOrderBalance: false,
    priceByCode: {
      '091170': { price: '13500', lower: '9450', upper: '17550', tick: '5' },
      '005930': { price: '70000', lower: '49000', upper: '91000', tick: '100' },
      '000660': { price: '100000', lower: '70000', upper: '130000', tick: '100' },
    } as Record<string, { price: string; lower: string; upper: string; tick: string }>,
    orderbookByCode: {
      '091170': makeOrderbook({ code: '091170', ask1: 13_505, bid1: 13_500, tick: 5 }),
      '005930': makeOrderbook({ code: '005930', ask1: 70_000, bid1: 69_900, tick: 100 }),
      '000660': makeOrderbook({ code: '000660', ask1: 100_000, bid1: 99_900, tick: 100 }),
    } as Record<string, KisOrderbook>,
    positions: [] as Record<string, string>[],
    rows: [] as Record<string, string | undefined>[],
    submittedOrders: [] as Array<{ trId: string; body: Record<string, unknown>; odno: string }>,
    nextOdno: 910001,
  };

  const transport: typeof fetch = async (url, init) => {
    const parsedUrl = new URL(String(url));
    const path = parsedUrl.pathname;
    const nowIso = new Date(currentNowMs).toISOString();
    const nowHttpDate = new Date(currentNowMs).toUTCString();

    if (path.endsWith('/tokenP')) {
      return Response.json({ access_token: 'syn-mock-token', expires_in: 86400 });
    }
    if (path.endsWith('/Approval')) {
      return Response.json({ approval_key: 'syn-approval-key-0001' });
    }
    if (path.endsWith('/inquire-balance')) {
      state.balanceCalls += 1;
      state.onBeforeBalance?.(state.balanceCalls);
      if (state.failPostOrderBalance && state.balanceCalls >= 2) {
        return new Response('synthetic post-order balance error', { status: 502 });
      }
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
      const code = parsedUrl.searchParams.get('FID_INPUT_ISCD') ?? '091170';
      const q = state.priceByCode[code] ?? state.priceByCode['091170']!;
      return new Response(
        JSON.stringify({
          rt_cd: '0',
          output: {
            stck_shrn_iscd: code,
            stck_prpr: q.price,
            prdy_ctrt: '0.4',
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
      const code = parsedUrl.searchParams.get('FID_INPUT_ISCD') ?? '091170';
      const baseBook = state.orderbookByCode[code] ?? state.orderbookByCode['091170']!;
      const output1: Record<string, string> = {
        aspr_acpt_hour: baseBook.asprTime ?? '090219',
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
      const odno = String(state.nextOdno++);
      state.submittedOrders.push({ trId, body: rawBody, odno });
      const dayCompact = new Date(currentNowMs + 9 * 3_600_000)
        .toISOString()
        .slice(0, 10)
        .replaceAll('-', '');
      state.rows.push({
        odno,
        ord_gno_brno: '00001',
        ord_dt: dayCompact,
        ord_tmd: '091500',
        pdno: String(rawBody.PDNO ?? '091170'),
        prdt_name: String(rawBody.PDNO ?? '091170'),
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
        output: { ODNO: odno, KRX_FWDG_ORD_ORGNO: '00001' },
      });
    }
    if (path.endsWith('/inquire-component-stock-price')) {
      return Response.json({
        rt_cd: '0',
        output1: { stck_prpr: '13500' },
        output2: [{ stck_shrn_iscd: '005930', etf_cnfg_issu_avls_ration: '10.0' }],
      });
    }
    throw new Error(`예상치 못한 합성 KIS 요청 경로: ${path}`);
  };

  const store = new Store(options?.dbPath ?? ':memory:', {
    now: () => currentNowMs,
    ...(options?.leaseDir ? { leaseOptions: { leaseDir: options.leaseDir } } : {}),
  });
  store.update((s) => {
    s.risk.maxOrder = 10_000_000;
    s.risk.maxPosition = 20_000_000;
    s.risk.dailyLoss = 2_000_000;
  });
  store.saveMasters([
    {
      exchange: 'KOSPI',
      source: 'synthetic',
      sha256: 'c'.repeat(64),
      collectedAt: '2026-12-10T00:00:00.000Z',
      rows: [
        {
          code: '091170',
          isin: 'KR7091170008',
          name: 'KODEX 은행',
          exchange: 'KOSPI',
          kind: 'etf',
          group: 'EF',
          sector: '금융',
        },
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
      ],
    },
  ]);

  const kis = new KisClient(
    {
      key: 'syn-test-app-key',
      secret: 'syn-test-app-secret',
      account: '11111111',
      product: '01',
    },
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
    account: kis.accountFingerprint(),
    now: () => currentNowMs,
    setNow: (ms: number) => {
      currentNowMs = ms;
    },
  };
}

function seedVerifiedOpening(store: Store, account: string, dayIso: string, equity = 50_000_000): void {
  store.seedOrRaiseAutopilotBaseline({
    account,
    day: dayIso,
    currentEquity: equity,
    candidateBaselineEquity: equity,
    dailyLossLimit: 1_500_000,
    nowIso: `${dayIso}T00:00:05.000Z`,
  });
  store.saveAutopilotBaselineState(account, dayIso, {
    unverified: false,
    preOpenVerified: true,
    reason: null,
    updatedAt: `${dayIso}T00:00:05.000Z`,
  });
}

function seedAutopilotBuyClaimAndOrder(params: {
  store: Store;
  account: string;
  requestId: string;
  signalKey: string;
  code: string;
  name?: string;
  dayIso: string;
  tradeDate: string;
  createdAt: string;
  qty: number;
  price: number;
  filled: number;
  status: 'sending' | 'accepted' | 'partial' | 'filled' | 'unknown' | 'cancelled';
  brokerId?: string;
  organization?: string;
}): void {
  const {
    store,
    account,
    requestId,
    signalKey,
    code,
    name = code,
    dayIso,
    tradeDate,
    createdAt,
    qty,
    price,
    filled,
    status,
    brokerId = '910001',
    organization = '00001',
  } = params;
  store.reserveAutopilotClaim({
    signalKey,
    requestId,
    account,
    day: dayIso,
    code,
    side: 'buy',
    intent: 'entry',
    reservedAmount: qty * price,
    createdAt,
  });
  store.updateAutopilotClaimStatus(requestId, status);
  store.savePaper({
    requestId,
    code,
    side: 'buy',
    qty,
    price,
    createdAt,
    tradeDate,
    status,
    brokerId,
    organization,
    filled,
    remaining: Math.max(0, qty - filled),
    fillAmount: filled > 0 ? filled * price : undefined,
    signalSource: 'autopilot',
    message: `${name} 합성 자율 매수`,
  });
}

test('1. [#489 시나리오 1] 091170 R1~R8 부분체결 Read-Skew 무손실 정상화(R4-B 타 종목 격리 포함) + 고착 상태(181->187주, paper_orders_archive 회전 후) 08:40 멱등 복구 및 후속 자율 손절 이중 차감 없음', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'gon-issue489-sc1-'));
  t.mock.timers.enable({ apis: ['Date'], now: new Date(DAY1_OPEN_MS) });

  // === Part 1A: R1~R8 부분체결 Read-Skew 전향 정상화 + R4-B 교차 종목 격리 ===
  const h1 = createIssue489Harness({
    leaseDir: join(root, 'leases-1a'),
    initialNowMs: DAY1_OPEN_MS,
  });
  seedSyntheticDailyBars(h1.store, ['091170', '005930'], DAY1_YMD);
  seedVerifiedOpening(h1.store, h1.account, DAY1_ISO);

  const rt1 = new Realtime(
    h1.store,
    h1.broker,
    {
      approvalKey: '',
      htsId: 'syn-hts',
      session: { date: DAY1_ISO, open: '09:00', close: '15:30', verified: true as const },
    },
    h1.connectWs,
    h1.now,
  );
  const market1 = new MarketData(h1.store, h1.kis, fetch, () => false);
  const sync1 = new MarketDataSync(h1.store, h1.kis, market1, () => false);
  const ap1 = new PaperAutopilot({
    store: h1.store,
    kis: h1.kis,
    paper: h1.broker,
    realtime: rt1,
    sync: sync1,
    dedicatedRun: false,
    now: h1.now,
  });

  try {
    // 타 보유 종목 S_existing(005930, manual 100주) 사전 시드
    h1.state.positions = [
      {
        pdno: '005930',
        prdt_name: '삼성전자',
        hldg_qty: '100',
        ord_psbl_qty: '100',
        pchs_avg_pric: '70000',
        prpr: '70000',
      },
    ];
    await ap1.arm({ adoptExistingHoldings: [] });
    assert.equal(h1.store.symbolPositionOwners(h1.account, '005930').manual, 100);

    const reqId = 'syn-ap-091170-r1r8';
    seedAutopilotBuyClaimAndOrder({
      store: h1.store,
      account: h1.account,
      requestId: reqId,
      signalKey: `${h1.account}:${DAY1_ISO}:091170:entry:r1r8`,
      code: '091170',
      name: 'KODEX 은행',
      dayIso: DAY1_ISO,
      tradeDate: DAY1_YMD,
      createdAt: new Date(DAY1_OPEN_MS - 4_000).toISOString(),
      qty: 187,
      price: 13_500,
      filled: 0,
      status: 'accepted',
      brokerId: '910101',
      organization: '00001',
    });

    // R1~R7에서는 사후 잔고 재조회 실패/지연을 주입해 선행 잔고 < 후행 주문 체결 Read-Skew가 그대로 대조에 유입되는 최악 조건 검증,
    // 동시에 R8에서는 사후 잔고 재조회가 성공하되 타 종목(005930)의 2차 잔고 매도 변동(100 -> 70)이 격리(R4-B)되는지 동시 검증
    const rounds: Array<{ held: number; filled: number }> = [
      { held: 14, filled: 20 }, // R1: +6주 시차 (실제 장애 재현)
      { held: 38, filled: 45 }, // R2: +7주 시차
      { held: 64, filled: 72 }, // R3: +8주 시차
      { held: 93, filled: 100 }, // R4: +7주 시차
      { held: 121, filled: 129 }, // R5: +8주 시차
      { held: 149, filled: 156 }, // R6: +7주 시차
      { held: 175, filled: 181 }, // R7: +6주 시차
      { held: 181, filled: 187 }, // R8: 1차 잔고 181 vs 체결 187 -> 2차 사후 잔고에서 091170=187 확인, 005930=70 교차 매도는 격리!
    ];

    for (let idx = 0; idx < rounds.length; idx++) {
      const r = rounds[idx]!;
      const isLast = idx === rounds.length - 1;
      const stepMs = DAY1_OPEN_MS + idx * 5_000;
      t.mock.timers.setTime(stepMs);
      h1.setNow(stepMs);

      h1.state.balanceCalls = 0;
      h1.state.failPostOrderBalance = !isLast;
      h1.state.rows = [
        {
          odno: '910101',
          ord_gno_brno: '00001',
          ord_dt: DAY1_YMD,
          ord_tmd: '090214',
          pdno: '091170',
          prdt_name: 'KODEX 은행',
          sll_buy_dvsn_cd: '02',
          ord_qty: '187',
          ord_unpr: '13500',
          ord_dvsn_cd: '00',
          tot_ccld_qty: String(r.filled),
          tot_ccld_amt: String(r.filled * 13_500),
          rmn_qty: String(187 - r.filled),
          cncl_yn: 'N',
        },
      ];
      h1.state.onBeforeBalance = (callSeq) => {
        if (callSeq === 1) {
          h1.state.positions = [
            {
              pdno: '005930',
              prdt_name: '삼성전자',
              hldg_qty: '100',
              ord_psbl_qty: '100',
              pchs_avg_pric: '70000',
              prpr: '70000',
            },
            {
              pdno: '091170',
              prdt_name: 'KODEX 은행',
              hldg_qty: String(r.held),
              ord_psbl_qty: String(r.held),
              pchs_avg_pric: '13500',
              prpr: '13500',
            },
          ];
        } else {
          // 2차 사후 잔고 재조회(R8): 091170은 187주로 반영 완료되었고, 동시에 005930이 70주로 변한 교차 시차 주입
          h1.state.positions = [
            {
              pdno: '005930',
              prdt_name: '삼성전자',
              hldg_qty: '70',
              ord_psbl_qty: '70',
              pchs_avg_pric: '70000',
              prpr: '70000',
            },
            {
              pdno: '091170',
              prdt_name: 'KODEX 은행',
              hldg_qty: '187',
              ord_psbl_qty: '187',
              pchs_avg_pric: '13500',
              prpr: '13500',
            },
          ];
        }
      };

      await h1.broker.refresh(true);
      assert.equal(
        h1.state.balanceCalls,
        isLast ? 2 : 3,
        `R${idx + 1}: 매수 Read-Skew 감지 시 사후 잔고 재조회가 호출되어야 한다(502 주입 회차는 재시도 포함 3회, 정상 회차는 2회)`,
      );
      assert.equal(
        h1.broker.executionBuyHaltSnapshot().locked,
        false,
        `R${idx + 1}: 당일 부분체결 Read-Skew 진행 중 오탐 executionBuyHalt가 발동하면 안 된다`,
      );

      if (!isLast) {
        const tr = h1.store.autopilotPositionTracking(h1.account, '091170');
        const pos = h1.store.autopilotPosition(h1.account, '091170');
        assert.equal(pos?.managedQty, r.held);
        assert.equal(
          tr?.apBuyFills[reqId],
          r.held,
          `R${idx + 1}: 워터마크 apBuyFills(${tr?.apBuyFills[reqId]})는 절사된 managedQty(${r.held})까지만 전진하고 미반영 ${r.filled - r.held}주를 보류해야 한다`,
        );
      }
    }

    // R8 완료 검증: 187주 전량 autopilot 귀속(manual 누락 0주) + 타 종목 005930 R4-B 격리(100주 유지, 오잠금 0건)
    const finalPos1A = h1.store.autopilotPosition(h1.account, '091170');
    const finalTr1A = h1.store.autopilotPositionTracking(h1.account, '091170');
    const finalOwners1A = h1.store.symbolPositionOwners(h1.account, '091170');
    assert.equal(finalPos1A?.managedByAutopilot, true);
    assert.equal(finalPos1A?.managedQty, 187);
    assert.equal(finalTr1A?.apBuyFills[reqId], 187);
    assert.deepEqual(
      {
        autopilot: finalOwners1A.autopilot,
        manual: finalOwners1A.manual,
        probation: finalOwners1A.probation,
        total: finalOwners1A.total,
      },
      { autopilot: 187, manual: 0, probation: 0, total: 187 },
    );
    assert.equal(
      h1.store.symbolPositionOwners(h1.account, '005930').total,
      100,
      'R4-B 격리: 매수 검증 대상이 아닌 타 보유 종목(005930)에는 2차 잔고가 섞이지 않아야 한다',
    );
  } finally {
    ap1.close();
    rt1.stop(true);
    h1.store.close();
  }

  // === Part 1B: 이미 고착된 상태(managed=181, manual=6, apBuyFills=187, paper_orders_archive 회전 후) 08:40 복구 + 후속 자율 손절 ===
  t.mock.timers.setTime(DAY1_OPEN_MS + 60_000);
  const h2 = createIssue489Harness({
    leaseDir: join(root, 'leases-1b'),
    initialNowMs: DAY1_OPEN_MS + 60_000,
  });
  seedSyntheticDailyBars(h2.store, ['091170'], DAY2_YMD);
  seedVerifiedOpening(h2.store, h2.account, DAY1_ISO);
  seedVerifiedOpening(h2.store, h2.account, DAY2_ISO);

  const rt2 = new Realtime(
    h2.store,
    h2.broker,
    {
      approvalKey: '',
      htsId: 'syn-hts',
      session: { date: DAY2_ISO, open: '09:00', close: '15:30', verified: true as const },
    },
    h2.connectWs,
    h2.now,
  );
  const market2 = new MarketData(h2.store, h2.kis, fetch, () => false);
  const sync2 = new MarketDataSync(h2.store, h2.kis, market2, () => false);
  const ap2 = new PaperAutopilot({
    store: h2.store,
    kis: h2.kis,
    paper: h2.broker,
    realtime: rt2,
    sync: sync2,
    dedicatedRun: false,
    now: h2.now,
  });

  try {
    const stuckReqId = 'syn-ap-091170-stuck';
    const day1FilledIso = '2026-12-17T00:02:59.000Z';
    seedAutopilotBuyClaimAndOrder({
      store: h2.store,
      account: h2.account,
      requestId: stuckReqId,
      signalKey: `${h2.account}:${DAY1_ISO}:091170:entry:stuck`,
      code: '091170',
      name: 'KODEX 은행',
      dayIso: DAY1_ISO,
      tradeDate: DAY1_YMD,
      createdAt: '2026-12-17T00:02:14.000Z',
      qty: 187,
      price: 13_500,
      filled: 187,
      status: 'filled',
      brokerId: '910201',
      organization: '00001',
    });
    h2.store.recordOrderChecks([{ id: stuckReqId, at: day1FilledIso }]);
    h2.store.appendPaperAudit({
      requestId: stuckReqId,
      actor: 'system',
      action: 'reconcile',
      before: 'partial',
      after: 'filled',
    });

    // 과거 버그로 고착된 원장 상태 시드: managed=181, apBuyFills=187, held=187, manual=6
    h2.store.replaceAutopilotPositions(
      h2.account,
      [
        {
          code: '091170',
          name: 'KODEX 은행',
          kind: 'etf',
          qty: 187,
          sellableQty: 187,
          averagePrice: 13_500,
          currentPrice: 13_500,
          highestPrice: 13_500,
          atrValue: 150,
          stopLossPrice: 12_815,
          chandelierStopPrice: null,
          effectiveStopPrice: 12_815,
          takeProfitPrice: 14_345,
          distanceToStopPct: 5.07,
          entryDay: DAY1_ISO,
          carriedOver: true,
          managedByAutopilot: true,
          managedQty: 181,
          updatedAt: day1FilledIso,
        },
      ],
      {
        trackingByCode: new Map([
          ['091170', { managedQty: 181, sellFills: {}, apBuyFills: { [stuckReqId]: 187 } }],
        ]),
      },
    );
    assert.deepEqual(
      {
        ap: h2.store.symbolPositionOwners(h2.account, '091170').autopilot,
        manual: h2.store.symbolPositionOwners(h2.account, '091170').manual,
      },
      { ap: 181, manual: 6 },
    );

    // 익일(2026-12-18) 주문 회전으로 활성 paper_orders -> paper_orders_archive 이동 확인
    const rotatedCount = h2.store.rotateSettledPaperOrders(DAY2_YMD);
    assert.equal(rotatedCount, 1, '종결된 전일 주문이 paper_orders_archive로 회전되어야 한다');
    assert.equal(h2.store.paperOrders().length, 0, '활성 paper_orders는 비어 있어야 한다');

    h2.state.positions = [
      {
        pdno: '091170',
        prdt_name: 'KODEX 은행',
        hldg_qty: '187',
        ord_psbl_qty: '187',
        pchs_avg_pric: '13500',
        prpr: '13500',
      },
    ];
    h2.state.rows = [
      {
        odno: '910201',
        ord_gno_brno: '00001',
        ord_dt: DAY1_YMD,
        ord_tmd: '090214',
        pdno: '091170',
        prdt_name: 'KODEX 은행',
        sll_buy_dvsn_cd: '02',
        ord_qty: '187',
        ord_unpr: '13500',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '187',
        tot_ccld_amt: String(187 * 13_500),
        rmn_qty: '0',
        cncl_yn: 'N',
      },
    ];

    // 익일 08:40 KST pre-open-auto-arm 경로 실행(내부에서 reconcileDisarmedAutopilotPositions -> syncPositionsFromConnection 순차 실행)
    t.mock.timers.setTime(DAY2_PREOPEN_0840_MS);
    h2.setNow(DAY2_PREOPEN_0840_MS);
    ap2.updatePolicy({
      expectedRevision: 1,
      policy: { useChandelierTrail: false, stopLossPct: 5.074, maxOrderAmount: 5_000_000 },
    });
    const armSnap = await ap2.arm({ adoptExistingHoldings: [] });
    const armed091170 = armSnap.positions.find((p) => p.code === '091170');
    assert.equal(armed091170?.managedByAutopilot, true);
    assert.equal(armed091170?.managedQty, 187, '08:40 가동 시 181 -> 187주로 자동 복구되어야 한다');
    const recoveredOwners = h2.store.symbolPositionOwners(h2.account, '091170');
    assert.equal(recoveredOwners.autopilot, 187);
    assert.equal(recoveredOwners.manual, 0, '오분류되었던 manual 6주가 0주로 복구되어야 한다');

    // 재실행 시 멱등성(변화 0) 검증
    t.mock.timers.setTime(DAY2_PREOPEN_0840_MS + 30_000);
    h2.setNow(DAY2_PREOPEN_0840_MS + 30_000);
    await h2.broker.refresh(true);
    assert.equal(h2.store.autopilotPosition(h2.account, '091170')?.managedQty, 187);
    assert.equal(h2.store.symbolPositionOwners(h2.account, '091170').autopilot, 187);
    assert.equal(h2.store.symbolPositionOwners(h2.account, '091170').manual, 0);

    // 5중+α 가드 부정 케이스(Fail-Closed 미복구) 전수 확인:
    // - Guard i(rangeQueryFailed), Guard ii(coveredFromCompact > earliestBuyDate), Guard iii(quantityInconsistent)
    assert.equal(
      h2.store.resolveAutopilotManagedReconcile({
        account: h2.account,
        code: '091170',
        heldQty: 187,
        baseManagedQty: 181,
        priorSellFills: {},
        priorApBuyFills: { [stuckReqId]: 187 },
        todayCompact: DAY2_YMD,
        brokerOrders: [],
        rangeMeta: {
          todayCompact: DAY2_YMD,
          coveredFromCompact: DAY1_YMD,
          rangeQueryFailed: true,
          hasInconsistentHistoricalRows: false,
        },
      }).provenMinAutopilotQty,
      null,
      'Guard i: rangeQueryFailed=true이면 하한 복구가 차단되어야 한다',
    );
    assert.equal(
      h2.store.resolveAutopilotManagedReconcile({
        account: h2.account,
        code: '091170',
        heldQty: 187,
        baseManagedQty: 181,
        priorSellFills: {},
        priorApBuyFills: { [stuckReqId]: 187 },
        todayCompact: DAY2_YMD,
        brokerOrders: [],
        rangeMeta: {
          todayCompact: DAY2_YMD,
          coveredFromCompact: DAY2_YMD, // earliestBuyDate(20261217) < coveredFromCompact(20261218) -> 공백!
          rangeQueryFailed: false,
          hasInconsistentHistoricalRows: false,
        },
      }).provenMinAutopilotQty,
      null,
      'Guard ii: earliestBuyDate < coveredFromCompact(조회 공백 존재)이면 하한 복구가 차단되어야 한다',
    );
    assert.equal(
      h2.store.resolveAutopilotManagedReconcile({
        account: h2.account,
        code: '091170',
        heldQty: 187,
        baseManagedQty: 181,
        priorSellFills: {},
        priorApBuyFills: { [stuckReqId]: 187 },
        todayCompact: DAY2_YMD,
        brokerOrders: [
          {
            brokerId: '910201',
            organization: '00001',
            date: DAY1_YMD,
            code: '091170',
            name: 'KODEX 은행',
            side: 'buy',
            qty: 187,
            price: 13_500,
            filled: 187,
            remaining: 0,
            cancelled: false,
            quantityInconsistent: true,
          },
        ],
        rangeMeta: {
          todayCompact: DAY2_YMD,
          coveredFromCompact: DAY1_YMD,
          rangeQueryFailed: false,
          hasInconsistentHistoricalRows: false,
        },
      }).provenMinAutopilotQty,
      null,
      'Guard iii: quantityInconsistent 주문이 존재하면 하한 복구가 차단되어야 한다',
    );
    // Guard iii: 활성 원장(paperOrders)에 unknown 주문이 있거나 unsealedBuyClaims에 로컬주문 없는 claim이 있을 때도 차단 검증
    h2.store.savePaper({
      requestId: 'syn-tmp-unknown-ord',
      code: '005930',
      side: 'buy',
      qty: 1,
      price: 70_000,
      createdAt: '2026-12-18T00:01:00.000Z',
      tradeDate: DAY2_YMD,
      status: 'unknown',
      filled: 0,
      remaining: 1,
      message: '일시 응답 불명',
    });
    assert.equal(
      h2.store.resolveAutopilotManagedReconcile({
        account: h2.account,
        code: '091170',
        heldQty: 187,
        baseManagedQty: 181,
        priorSellFills: {},
        priorApBuyFills: { [stuckReqId]: 187 },
        todayCompact: DAY2_YMD,
        brokerOrders: [],
        rangeMeta: {
          todayCompact: DAY2_YMD,
          coveredFromCompact: DAY1_YMD,
          rangeQueryFailed: false,
          hasInconsistentHistoricalRows: false,
        },
      }).provenMinAutopilotQty,
      null,
      'Guard iii: 활성 paperOrders()에 unknown 주문이 존재하면 하한 복구가 차단되어야 한다',
    );
    h2.store.savePaper({
      requestId: 'syn-tmp-unknown-ord',
      code: '005930',
      side: 'buy',
      qty: 1,
      price: 70_000,
      createdAt: '2026-12-18T00:01:00.000Z',
      tradeDate: DAY2_YMD,
      status: 'cancelled',
      filled: 0,
      remaining: 0,
      message: '취소 복구 완료',
    });
    // 로컬 주문이 없는 고아 unsealed claim(status='rejected'로 복원 전 일시 accepted 상태) 차단 검증
    h2.store.reserveAutopilotClaim({
      signalKey: `${h2.account}:${DAY2_ISO}:091170:entry:orphan`,
      requestId: 'syn-orphan-claim-no-local',
      account: h2.account,
      day: DAY2_ISO,
      code: '091170',
      side: 'buy',
      intent: 'entry',
      reservedAmount: 13_500,
      createdAt: '2026-12-18T00:01:00.000Z',
    });
    h2.store.updateAutopilotClaimStatus('syn-orphan-claim-no-local', 'accepted');
    assert.equal(
      h2.store.resolveAutopilotManagedReconcile({
        account: h2.account,
        code: '091170',
        heldQty: 187,
        baseManagedQty: 181,
        priorSellFills: {},
        priorApBuyFills: { [stuckReqId]: 187 },
        todayCompact: DAY2_YMD,
        brokerOrders: [],
        rangeMeta: {
          todayCompact: DAY2_YMD,
          coveredFromCompact: DAY1_YMD,
          rangeQueryFailed: false,
          hasInconsistentHistoricalRows: false,
        },
      }).provenMinAutopilotQty,
      null,
      'Guard iii: unsealedBuyClaims 중 로컬 주문이 부재한 claim이 있으면 하한 복구가 차단되어야 한다',
    );
    h2.store.updateAutopilotClaimStatus('syn-orphan-claim-no-local', 'rejected');

    // 정규장 진입(09:15 KST) 재가동 시에도 멱등 유지(187주, 변화 0) + 실시간 손절선(12,815원) 이하 급락(12,700원) 시 187주 보호매도 및 이중 차감 없음 검증
    t.mock.timers.setTime(DAY2_INTRADAY_MS);
    h2.setNow(DAY2_INTRADAY_MS);
    await ap2.disarm();
    const intradaySnap = await ap2.arm({ adoptExistingHoldings: [] });
    assert.equal(intradaySnap.positions.find((p) => p.code === '091170')?.managedQty, 187);

    const ws = h2.sockets.at(-1)!;
    ws.emit('open');
    ws.acknowledgeAll([
      ...new Set([
        ...(intradaySnap.signalBook?.subscribedCodes ?? []),
        ...rt2.autopilotSubscribedCodes(),
        '091170',
      ]),
    ]);
    await new Promise((resolve) => setTimeout(resolve, 40));
    h2.state.priceByCode['091170'] = {
      price: '12700',
      lower: '9450',
      upper: '17550',
      tick: '5',
    };
    h2.state.orderbookByCode['091170'] = makeOrderbook({
      code: '091170',
      ask1: 12_705,
      bid1: 12_700,
      tick: 5,
      observedAt: new Date(DAY2_INTRADAY_MS).toISOString(),
    });
    t.mock.timers.setTime(DAY2_INTRADAY_MS + 1_000);
    h2.setNow(DAY2_INTRADAY_MS + 1_000);
    ws.pushPriceTick('091170', 12_700, 100, '091501', DAY2_YMD);
    for (let wait = 0; wait < 20 && h2.state.submittedOrders.length === 0; wait++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    assert.equal(h2.state.submittedOrders.length, 1, '자율 보호매도 주문이 1건 제출되어야 한다');
    assert.equal(h2.state.submittedOrders[0]!.trId, 'VTTC0011U');
    assert.equal(
      h2.state.submittedOrders[0]!.body.ORD_QTY,
      '187',
      '누락 없는 187주 전량이 보호매도 주문 수량으로 제출되어야 한다',
    );

    // 보호매도 부분 체결(87주 체결 -> 잔여 100주) 대조 시 이중 차감 없이 정확히 100주 유지 검증
    const stopOdno = h2.state.submittedOrders[0]!.odno;
    const stopRow = h2.state.rows.find((r) => r.odno === stopOdno)!;
    stopRow.tot_ccld_qty = '87';
    stopRow.tot_ccld_amt = String(87 * 12_700);
    stopRow.rmn_qty = '0'; // 잔량 취소 종결된 부분 매도로 시뮬레이션
    stopRow.cncl_yn = 'Y';
    const localStop = h2.store.paperOrders().find((o) => o.brokerId === stopOdno)!;
    h2.store.savePaper({
      ...localStop,
      status: 'filled',
      qty: 87,
      filled: 87,
      remaining: 0,
      fillAmount: 87 * 12_700,
    });
    stopRow.ord_qty = '87';
    stopRow.cncl_yn = 'N';
    h2.state.positions = [
      {
        pdno: '091170',
        prdt_name: 'KODEX 은행',
        hldg_qty: '100',
        ord_psbl_qty: '100',
        pchs_avg_pric: '13500',
        prpr: '12700',
      },
    ];
    t.mock.timers.setTime(DAY2_INTRADAY_MS + 5_000);
    h2.setNow(DAY2_INTRADAY_MS + 5_000);
    await h2.broker.refresh(true);
    assert.equal(
      h2.store.autopilotPosition(h2.account, '091170')?.managedQty,
      100,
      '87주 보호매도 체결 후 이중 차감 없이 정확히 100주가 남아야 한다',
    );
    assert.equal(h2.store.symbolPositionOwners(h2.account, '091170').autopilot, 100);
    assert.equal(h2.store.symbolPositionOwners(h2.account, '091170').manual, 0);
  } finally {
    ap2.close();
    rt2.stop(true);
    h2.store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('2. [#489 시나리오 2] 당일 복수·다거래일 자율 매수 Read-Skew LIFO 보류(date DESC -> claimRowId DESC -> requestId DESC), 단조 비감소, 다음 대조 잔여분 정상 흡수 및 지속 불일치 시 executionBuyHalt 발동', async () => {
  const h = createIssue489Harness({ initialNowMs: DAY2_INTRADAY_MS });
  try {
    // 다거래일 + 당일 복수 주문 시드:
    // 1) reqA: DAY1(20261217), filled=30, prior=25 -> delta_A = 5 (전일 매수분은 이미 잔고에 포함되어야 함)
    // 2) reqB: DAY2(20261218), rowid 선행, filled=25, prior=10 -> delta_B = 15
    // 3) reqC: DAY2(20261218), rowid 후행, filled=20, prior=0  -> delta_C = 20
    seedAutopilotBuyClaimAndOrder({
      store: h.store,
      account: h.account,
      requestId: 'syn-lifo-A',
      signalKey: `${h.account}:${DAY1_ISO}:005930:entry:A`,
      code: '005930',
      dayIso: DAY1_ISO,
      tradeDate: DAY1_YMD,
      createdAt: '2026-12-17T01:00:00.000Z',
      qty: 30,
      price: 70_000,
      filled: 30,
      status: 'filled',
      brokerId: '920001',
    });
    seedAutopilotBuyClaimAndOrder({
      store: h.store,
      account: h.account,
      requestId: 'syn-lifo-B',
      signalKey: `${h.account}:${DAY2_ISO}:005930:scale_in:B`,
      code: '005930',
      dayIso: DAY2_ISO,
      tradeDate: DAY2_YMD,
      createdAt: '2026-12-18T00:05:00.000Z',
      qty: 25,
      price: 70_000,
      filled: 25,
      status: 'partial',
      brokerId: '920002',
    });
    seedAutopilotBuyClaimAndOrder({
      store: h.store,
      account: h.account,
      requestId: 'syn-lifo-C',
      signalKey: `${h.account}:${DAY2_ISO}:005930:scale_in:C`,
      code: '005930',
      dayIso: DAY2_ISO,
      tradeDate: DAY2_YMD,
      createdAt: '2026-12-18T00:10:00.000Z',
      qty: 20,
      price: 70_000,
      filled: 20,
      status: 'partial',
      brokerId: '920003',
    });

    const brokerOrders: BrokerOrder[] = [
      {
        brokerId: '920001',
        organization: '00001',
        date: DAY1_YMD,
        code: '005930',
        name: '삼성전자',
        side: 'buy',
        qty: 30,
        price: 70_000,
        filled: 30,
        remaining: 0,
        cancelled: false,
      },
      {
        brokerId: '920002',
        organization: '00001',
        date: DAY2_YMD,
        code: '005930',
        name: '삼성전자',
        side: 'buy',
        qty: 25,
        price: 70_000,
        filled: 25,
        remaining: 0,
        cancelled: false,
      },
      {
        brokerId: '920003',
        organization: '00001',
        date: DAY2_YMD,
        code: '005930',
        name: '삼성전자',
        side: 'buy',
        qty: 20,
        price: 70_000,
        filled: 20,
        remaining: 0,
        cancelled: false,
      },
    ];
    const rangeMeta = {
      todayCompact: DAY2_YMD,
      coveredFromCompact: DAY1_YMD,
      rangeQueryFailed: false,
      hasInconsistentHistoricalRows: false,
    };

    // 직전 상태: baseManagedQty = 35 (A=25, B=10), 총 deltaNewBuy = 5(A) + 15(B) + 20(C) = 40 -> unclamped = 75
    // 현재 브로커 잔고 heldQty = 45 (전일 A의 잔여 5주 반영 완료 = 30 + 금일 B 10 + 금일 추가 5 = 45; shortfall = 75 - 45 = 30)
    // LIFO 보류 순서: 최신 C(delta 20 전량 보류 -> 0) -> 그다음 B(delta 15 중 10 보류 -> prior 10 + 15 - 10 = 15 >= prior 10!) -> 가장 오래된 A(보류 0 -> 30)
    h.store.replaceAutopilotPositions(
      h.account,
      [
        {
          code: '005930',
          name: '삼성전자',
          kind: 'stock',
          qty: 35,
          sellableQty: 35,
          averagePrice: 70_000,
          currentPrice: 70_000,
          highestPrice: 70_000,
          atrValue: 1_000,
          stopLossPrice: 67_000,
          chandelierStopPrice: null,
          effectiveStopPrice: 67_000,
          takeProfitPrice: 75_000,
          distanceToStopPct: 4.2,
          entryDay: DAY1_ISO,
          carriedOver: true,
          managedByAutopilot: true,
          managedQty: 35,
          updatedAt: '2026-12-18T00:04:00.000Z',
        },
      ],
      {
        trackingByCode: new Map([
          [
            '005930',
            {
              managedQty: 35,
              sellFills: {},
              apBuyFills: { 'syn-lifo-A': 25, 'syn-lifo-B': 10 },
            },
          ],
        ]),
      },
    );

    const issuesRound1 = h.store.inspectPositionOwnerContradictionsInTx({
      accountFingerprint: h.account,
      heldPositions: [{ code: '005930', qty: 45 }],
      brokerOrders,
      rangeMeta,
      autopilotArmed: true,
    });
    assert.equal(issuesRound1.length, 0, '당일 신규 매수 증분(35주) 범위 내 30주 부족은 1회차 오탐이 없어야 한다');

    h.store.reconcileDisarmedAutopilotPositions(
      h.account,
      [{ code: '005930', qty: 45 }],
      '2026-12-18T00:10:05.000Z',
      brokerOrders,
      rangeMeta,
    );
    const trAfterHold = h.store.autopilotPositionTracking(h.account, '005930');
    assert.equal(h.store.autopilotPosition(h.account, '005930')?.managedQty, 45);
    assert.deepEqual(
      trAfterHold?.apBuyFills,
      {
        'syn-lifo-A': 30,
        'syn-lifo-B': 15,
      },
      'LIFO 보류: 최신 C(20주 전량 보류), 차신 B(15주 중 10주 보류 -> 15 >= prior 10), 최고령 A(30주 전량 반영)여야 한다',
    );

    // 또한 극단 shortfall(예: probation 혼재로 shortfall === deltaNewBuy 전체) 시에도 prior(15) 이하로 절대 후퇴하지 않음 검증
    const extremeHold = h.store.resolveAutopilotManagedReconcile({
      account: h.account,
      code: '005930',
      heldQty: 45,
      probationQty: 10, // maxClaimable = 35 < unclamped 75 -> shortfall = min(deltaNewBuy 30, 40) = 30
      baseManagedQty: 45,
      priorSellFills: {},
      priorApBuyFills: trAfterHold!.apBuyFills,
      todayCompact: DAY2_YMD,
      brokerOrders,
      rangeMeta,
    });
    assert.equal(extremeHold.nextApBuyFills['syn-lifo-A'], 30, 'prior 30 이하 후퇴 금지');
    assert.equal(extremeHold.nextApBuyFills['syn-lifo-B'], 15, 'prior 15 이하 후퇴 금지');
    assert.equal(extremeHold.nextApBuyFills['syn-lifo-C'], undefined);

    // 동일 (date, claimRowId) 조건에서 requestId DESC 타이브레이크 및 deltaNewBuy === 0 수동 감소 clamp 시 보류 금지 검증
    const tieBreakRes = h.store.resolveAutopilotManagedReconcile({
      account: h.account,
      code: '005930',
      heldQty: 25,
      baseManagedQty: 0,
      priorSellFills: {},
      priorApBuyFills: {},
      todayCompact: DAY2_YMD,
      fillSnap: {
        sellFills: {},
        sellDetails: {},
        buyFills: {},
        buyDetails: {},
        apBuyFills: { 'req-1': 20, 'req-2': 20 },
        apBuyDetails: {
          'req-1': { qty: 20, date: DAY2_YMD, claimRowId: 7 },
          'req-2': { qty: 20, date: DAY2_YMD, claimRowId: 7 },
        },
        earliestBuyDate: DAY2_YMD,
        unsealedBuyFilledTotal: 40,
        sellsAfterUnsealedBuyTotal: 0,
      },
    });
    assert.deepEqual(
      tieBreakRes.nextApBuyFills,
      { 'req-1': 20, 'req-2': 5 },
      '동일 date·claimRowId에서는 requestId DESC(req-2 우선 차감)가 결정론적으로 적용되어야 한다',
    );
    const noNewBuyClampRes = h.store.resolveAutopilotManagedReconcile({
      account: h.account,
      code: '005930',
      heldQty: 30, // baseManaged 45보다 작지만 deltaNewBuy === 0이므로 워터마크 후퇴·보류 절대 금지!
      baseManagedQty: 45,
      priorSellFills: {},
      priorApBuyFills: { 'syn-lifo-A': 30, 'syn-lifo-B': 15 },
      todayCompact: DAY2_YMD,
      fillSnap: {
        sellFills: {},
        sellDetails: {},
        buyFills: {},
        buyDetails: {},
        apBuyFills: { 'syn-lifo-A': 30, 'syn-lifo-B': 15 },
        apBuyDetails: {
          'syn-lifo-A': { qty: 30, date: DAY1_YMD, claimRowId: 1 },
          'syn-lifo-B': { qty: 15, date: DAY2_YMD, claimRowId: 2 },
        },
        earliestBuyDate: DAY1_YMD,
        unsealedBuyFilledTotal: 45,
        sellsAfterUnsealedBuyTotal: 0,
      },
    });
    assert.equal(noNewBuyClampRes.shortfallHeldQty, 0, '매도·수동 감소 clamp(deltaNewBuy=0)에서는 보류 금지');
    assert.deepEqual(noNewBuyClampRes.nextApBuyFills, { 'syn-lifo-A': 30, 'syn-lifo-B': 15 });

    // 다음 대조(Round 2 정상 흡수): 잔고가 75주로 따라잡히면 보류되었던 30주(B 잔여 10 + C 20) 전량 정상 흡수
    const issuesRound2CatchUp = h.store.inspectPositionOwnerContradictionsInTx({
      accountFingerprint: h.account,
      heldPositions: [{ code: '005930', qty: 75 }],
      brokerOrders,
      rangeMeta,
      autopilotArmed: true,
    });
    assert.equal(issuesRound2CatchUp.length, 0);
    h.store.reconcileDisarmedAutopilotPositions(
      h.account,
      [{ code: '005930', qty: 75 }],
      '2026-12-18T00:10:15.000Z',
      brokerOrders,
      rangeMeta,
    );
    assert.equal(h.store.autopilotPosition(h.account, '005930')?.managedQty, 75);
    assert.deepEqual(h.store.autopilotPositionTracking(h.account, '005930')?.apBuyFills, {
      'syn-lifo-A': 30,
      'syn-lifo-B': 25,
      'syn-lifo-C': 20,
    });

    // 지속 불일치 Fail-Closed 검증: 가동(armed) 상태에서 신규 매수 주문(000660, 20주 체결)이 연속 2회 재조회 후에도 held=14에 머물면 executionBuyHalt 발동!
    seedSyntheticDailyBars(h.store, ['005930', '000660'], DAY2_YMD);
    seedVerifiedOpening(h.store, h.account, DAY2_ISO);
    const rt2 = new Realtime(
      h.store,
      h.broker,
      {
        approvalKey: '',
        htsId: 'syn-hts',
        session: { date: DAY2_ISO, open: '09:00', close: '15:30', verified: true as const },
      },
      h.connectWs,
      h.now,
    );
    const market2 = new MarketData(h.store, h.kis, fetch, () => false);
    const sync2 = new MarketDataSync(h.store, h.kis, market2, () => false);
    const ap2 = new PaperAutopilot({
      store: h.store,
      kis: h.kis,
      paper: h.broker,
      realtime: rt2,
      sync: sync2,
      dedicatedRun: false,
      now: h.now,
    });
    try {
      h.state.positions = [
        {
          pdno: '005930',
          prdt_name: '삼성전자',
          hldg_qty: '75',
          ord_psbl_qty: '75',
          pchs_avg_pric: '70000',
          prpr: '70000',
        },
      ];
      h.state.rows = brokerOrders.map((bo) => ({
        odno: bo.brokerId,
        ord_gno_brno: bo.organization,
        ord_dt: bo.date,
        ord_tmd: '091000',
        pdno: bo.code,
        prdt_name: bo.name,
        sll_buy_dvsn_cd: '02',
        ord_qty: String(bo.qty),
        ord_unpr: String(bo.price),
        ord_dvsn_cd: '00',
        tot_ccld_qty: String(bo.filled),
        tot_ccld_amt: String(bo.filled * bo.price),
        rmn_qty: '0',
        cncl_yn: 'N',
      }));
      await ap2.arm({ adoptExistingHoldings: [] });

      seedAutopilotBuyClaimAndOrder({
        store: h.store,
        account: h.account,
        requestId: 'syn-persist-loss',
        signalKey: `${h.account}:${DAY2_ISO}:000660:entry:persist`,
        code: '000660',
        dayIso: DAY2_ISO,
        tradeDate: DAY2_YMD,
        createdAt: '2026-12-18T00:12:00.000Z',
        qty: 20,
        price: 100_000,
        filled: 20,
        status: 'filled',
        brokerId: '920099',
      });
      h.state.positions.push({
        pdno: '000660',
        prdt_name: 'SK하이닉스',
        hldg_qty: '14',
        ord_psbl_qty: '14',
        pchs_avg_pric: '100000',
        prpr: '100000',
      });
      h.state.rows.push({
        odno: '920099',
        ord_gno_brno: '00001',
        ord_dt: DAY2_YMD,
        ord_tmd: '091200',
        pdno: '000660',
        prdt_name: 'SK하이닉스',
        sll_buy_dvsn_cd: '02',
        ord_qty: '20',
        ord_unpr: '100000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '20',
        tot_ccld_amt: String(20 * 100_000),
        rmn_qty: '0',
        cncl_yn: 'N',
      });

      // 1회차 대조: 일시 Read-Skew로 간주하여 워터마크를 14주로 보류하고 잠금 미발동
      await h.broker.refresh(true);
      assert.equal(h.broker.executionBuyHaltSnapshot().locked, false);
      assert.equal(h.store.autopilotPosition(h.account, '000660')?.managedQty, 14);
      assert.equal(
        h.store.autopilotPositionTracking(h.account, '000660')?.apBuyFills['syn-persist-loss'],
        14,
      );

      // 2회차 연속 신선 재조회에서도 여전히 잔고 14주(< 종결 매수 20주)가 지속되면 실손실로 판정하여 executionBuyHalt 발동!
      h.setNow(DAY2_INTRADAY_MS + 10_000);
      await h.broker.refresh(true);
      const haltSnap = h.broker.executionBuyHaltSnapshot();
      assert.equal(
        haltSnap.locked,
        true,
        '연속 2회 재조회 후에도 잔고(14주) < 체결(20주)이 지속되면 Fail-Closed executionBuyHalt가 발동해야 한다',
      );
      assert.equal(haltSnap.brokerId, 'owner:000660');
    } finally {
      ap2.close();
      rt2.stop(true);
    }
  } finally {
    h.store.close();
  }
});

test('3. [#489 시나리오 3] 선행 수동 보유(50주) + 자율 매수(187주) = held 237주 시 managed=187·manual=50 보존 및 중간 수동 매도 6주 시 netAp=181 과다 복구 금지', async () => {
  const h = createIssue489Harness({ initialNowMs: DAY1_OPEN_MS });
  try {
    const reqId = 'syn-mix-ap-187';
    seedAutopilotBuyClaimAndOrder({
      store: h.store,
      account: h.account,
      requestId: reqId,
      signalKey: `${h.account}:${DAY1_ISO}:091170:entry:mix`,
      code: '091170',
      name: 'KODEX 은행',
      dayIso: DAY1_ISO,
      tradeDate: DAY1_YMD,
      createdAt: '2026-12-17T00:02:14.000Z',
      qty: 187,
      price: 13_500,
      filled: 187,
      status: 'filled',
      brokerId: '930001',
    });

    // 1) 선행 수동 50주 + 고착된 자율 181주(실제 자율 체결 187주) = held 237주(manual 56주로 오분류된 상태)
    h.store.replaceAutopilotPositions(
      h.account,
      [
        {
          code: '091170',
          name: 'KODEX 은행',
          kind: 'etf',
          qty: 237,
          sellableQty: 237,
          averagePrice: 13_500,
          currentPrice: 13_500,
          highestPrice: 13_500,
          atrValue: 150,
          stopLossPrice: 12_815,
          chandelierStopPrice: null,
          effectiveStopPrice: 12_815,
          takeProfitPrice: 14_345,
          distanceToStopPct: 5.07,
          entryDay: DAY1_ISO,
          carriedOver: false,
          managedByAutopilot: true,
          managedQty: 181,
          updatedAt: '2026-12-17T00:03:00.000Z',
        },
      ],
      {
        trackingByCode: new Map([
          ['091170', { managedQty: 181, sellFills: {}, apBuyFills: { [reqId]: 187 } }],
        ]),
      },
    );
    assert.deepEqual(
      {
        ap: h.store.symbolPositionOwners(h.account, '091170').autopilot,
        manual: h.store.symbolPositionOwners(h.account, '091170').manual,
      },
      { ap: 181, manual: 56 },
    );

    const buyBrokerOrder: BrokerOrder = {
      brokerId: '930001',
      organization: '00001',
      date: DAY1_YMD,
      code: '091170',
      name: 'KODEX 은행',
      side: 'buy',
      qty: 187,
      price: 13_500,
      filled: 187,
      remaining: 0,
      cancelled: false,
    };
    const rangeMeta = {
      todayCompact: DAY1_YMD,
      coveredFromCompact: DAY1_YMD,
      rangeQueryFailed: false,
      hasInconsistentHistoricalRows: false,
    };

    // 하한 복구 실행 -> netAp=187이므로 managed=187로만 복구되고 선행 수동 50주는 절대 침범하지 않아야 함
    h.store.reconcileDisarmedAutopilotPositions(
      h.account,
      [{ code: '091170', qty: 237 }],
      '2026-12-17T00:10:00.000Z',
      [buyBrokerOrder],
      rangeMeta,
    );
    const ownersAfterRecover = h.store.symbolPositionOwners(h.account, '091170');
    assert.equal(h.store.autopilotPosition(h.account, '091170')?.managedQty, 187);
    assert.equal(ownersAfterRecover.autopilot, 187);
    assert.equal(ownersAfterRecover.manual, 50, '선행 수동 50주가 100% 보존되어야 한다');

    // 2) 중간 수동 부분매도 6주 발생(held: 237 -> 231): KIS 주문 시각으로 체결 선후를 증명할 수 없으므로 Fail-Closed로 netAp = 187 - 6 = 181로 차감하며 187로 과다 복구 금지!
    const manualSellId = 'syn-manual-sell-6';
    h.store.savePaper({
      requestId: manualSellId,
      code: '091170',
      side: 'sell',
      qty: 6,
      price: 13_550,
      createdAt: '2026-12-17T00:20:00.000Z',
      tradeDate: DAY1_YMD,
      status: 'filled',
      brokerId: '930002',
      organization: '00001',
      filled: 6,
      remaining: 0,
      fillAmount: 6 * 13_550,
      signalSource: 'manual',
      message: '수동 부분매도 6주',
    });
    const sellBrokerOrder: BrokerOrder = {
      brokerId: '930002',
      organization: '00001',
      date: DAY1_YMD,
      code: '091170',
      name: 'KODEX 은행',
      side: 'sell',
      qty: 6,
      price: 13_550,
      filled: 6,
      remaining: 0,
      cancelled: false,
    };

    h.store.reconcileDisarmedAutopilotPositions(
      h.account,
      [{ code: '091170', qty: 231 }],
      '2026-12-17T00:21:00.000Z',
      [buyBrokerOrder, sellBrokerOrder],
      rangeMeta,
    );
    // 재실행해도 netAp=181을 넘어 187로 과다 복구되지 않아야 함
    h.store.reconcileDisarmedAutopilotPositions(
      h.account,
      [{ code: '091170', qty: 231 }],
      '2026-12-17T00:22:00.000Z',
      [buyBrokerOrder, sellBrokerOrder],
      rangeMeta,
    );
    const ownersAfterManualSell = h.store.symbolPositionOwners(h.account, '091170');
    assert.equal(
      h.store.autopilotPosition(h.account, '091170')?.managedQty,
      181,
      '동일일 수동 매도 6주는 Fail-Closed 차감되어 netAp=181을 초과 복구하면 안 된다',
    );
    assert.equal(ownersAfterManualSell.autopilot, 181);
    assert.equal(ownersAfterManualSell.manual, 50);

    // 날짜 미식별 tracking.sellFills 레거시 키가 존재하는 경우에도 Fail-Closed 전액 차감 검증(held=231 > 181 > 171 상태에서 netAp=171 산출 검증)
    const mysteryRes = h.store.resolveAutopilotManagedReconcile({
      account: h.account,
      code: '091170',
      heldQty: 231,
      baseManagedQty: 165,
      priorAccountQty: 231,
      priorSellFills: { [`r:${manualSellId}`]: 6, legacy_undated_sell_key: 10 },
      priorApBuyFills: { [reqId]: 187 },
      todayCompact: DAY1_YMD,
      brokerOrders: [buyBrokerOrder, sellBrokerOrder],
      rangeMeta,
    });
    assert.equal(
      mysteryRes.provenMinAutopilotQty,
      171,
      '날짜 미식별 tracking.sellFills 키(10주)도 Fail-Closed 전액 차감(187 - 6 - 10 = 171)되어야 한다',
    );
    assert.equal(mysteryRes.nextManagedQty, 171);
  } finally {
    h.store.close();
  }
});

test('4. [#489 시나리오 4] 동일일·익일 전량 청산 후 재진입 시 과거 봉인(closed_after_claim_rowid) 매수 청구가 신규 포지션 복구에 재합산되지 않음', async () => {
  const h = createIssue489Harness({ initialNowMs: DAY1_OPEN_MS });
  try {
    // 1) 1차 진입(187주) 후 동일일 전량 청산 및 봉인
    seedAutopilotBuyClaimAndOrder({
      store: h.store,
      account: h.account,
      requestId: 'syn-sealed-leg1',
      signalKey: `${h.account}:${DAY1_ISO}:091170:entry:leg1`,
      code: '091170',
      dayIso: DAY1_ISO,
      tradeDate: DAY1_YMD,
      createdAt: '2026-12-17T00:02:00.000Z',
      qty: 187,
      price: 13_500,
      filled: 187,
      status: 'filled',
      brokerId: '940001',
    });
    h.store.savePaper({
      requestId: 'syn-sealed-sell1',
      code: '091170',
      side: 'sell',
      qty: 187,
      price: 13_600,
      createdAt: '2026-12-17T01:00:00.000Z',
      tradeDate: DAY1_YMD,
      status: 'filled',
      brokerId: '940002',
      organization: '00001',
      filled: 187,
      remaining: 0,
      fillAmount: 187 * 13_600,
      signalSource: 'autopilot',
      message: '1차 전량 청산',
    });
    h.store.replaceAutopilotPositions(
      h.account,
      [
        {
          code: '091170',
          name: 'KODEX 은행',
          kind: 'etf',
          qty: 187,
          sellableQty: 187,
          averagePrice: 13_500,
          currentPrice: 13_600,
          highestPrice: 13_600,
          atrValue: 150,
          stopLossPrice: 12_900,
          chandelierStopPrice: null,
          effectiveStopPrice: 12_900,
          takeProfitPrice: 14_400,
          distanceToStopPct: 5.1,
          entryDay: DAY1_ISO,
          carriedOver: false,
          managedByAutopilot: true,
          managedQty: 187,
          updatedAt: '2026-12-17T00:03:00.000Z',
        },
      ],
      {
        trackingByCode: new Map([
          ['091170', { managedQty: 187, sellFills: {}, apBuyFills: { 'syn-sealed-leg1': 187 } }],
        ]),
      },
    );
    // 잔고 0주 대조 -> closed_after_claim_rowid 봉인!
    h.store.reconcileDisarmedAutopilotPositions(
      h.account,
      [],
      '2026-12-17T01:05:00.000Z',
      [],
      {
        todayCompact: DAY1_YMD,
        coveredFromCompact: DAY1_YMD,
        rangeQueryFailed: false,
        hasInconsistentHistoricalRows: false,
      },
    );
    assert.equal(h.store.autopilotPosition(h.account, '091170'), null);

    // 2) 동일일 재진입(자율 40주 + 수동 60주 = held 100주, 고착 상태 managed=35주)
    seedAutopilotBuyClaimAndOrder({
      store: h.store,
      account: h.account,
      requestId: 'syn-reentry-leg2',
      signalKey: `${h.account}:${DAY1_ISO}:091170:entry:leg2`,
      code: '091170',
      dayIso: DAY1_ISO,
      tradeDate: DAY1_YMD,
      createdAt: '2026-12-17T02:00:00.000Z',
      qty: 40,
      price: 13_500,
      filled: 40,
      status: 'filled',
      brokerId: '940003',
    });
    h.store.replaceAutopilotPositions(
      h.account,
      [
        {
          code: '091170',
          name: 'KODEX 은행',
          kind: 'etf',
          qty: 100,
          sellableQty: 100,
          averagePrice: 13_500,
          currentPrice: 13_500,
          highestPrice: 13_500,
          atrValue: 150,
          stopLossPrice: 12_815,
          chandelierStopPrice: null,
          effectiveStopPrice: 12_815,
          takeProfitPrice: 14_345,
          distanceToStopPct: 5.07,
          entryDay: DAY1_ISO,
          carriedOver: false,
          managedByAutopilot: true,
          managedQty: 35,
          updatedAt: '2026-12-17T02:01:00.000Z',
        },
      ],
      {
        trackingByCode: new Map([
          [
            '091170',
            {
              managedQty: 35,
              sellFills: { 'r:syn-sealed-sell1': 187 },
              apBuyFills: { 'syn-reentry-leg2': 40 },
            },
          ],
        ]),
      },
    );

    const allDay1Orders: BrokerOrder[] = [
      {
        brokerId: '940001',
        organization: '00001',
        date: DAY1_YMD,
        code: '091170',
        name: 'KODEX 은행',
        side: 'buy',
        qty: 187,
        price: 13_500,
        filled: 187,
        remaining: 0,
        cancelled: false,
      },
      {
        brokerId: '940002',
        organization: '00001',
        date: DAY1_YMD,
        code: '091170',
        name: 'KODEX 은행',
        side: 'sell',
        qty: 187,
        price: 13_600,
        filled: 187,
        remaining: 0,
        cancelled: false,
      },
      {
        brokerId: '940003',
        organization: '00001',
        date: DAY1_YMD,
        code: '091170',
        name: 'KODEX 은행',
        side: 'buy',
        qty: 40,
        price: 13_500,
        filled: 40,
        remaining: 0,
        cancelled: false,
      },
    ];

    // 동일일: 과거 187주 매도(940002)가 동일 거래일에 존재하므로 Fail-Closed 차감(40 - 187 <= 0)으로 과청구 0건, 기존 35주 유지
    h.store.reconcileDisarmedAutopilotPositions(
      h.account,
      [{ code: '091170', qty: 100 }],
      '2026-12-17T02:05:00.000Z',
      allDay1Orders,
      {
        todayCompact: DAY1_YMD,
        coveredFromCompact: DAY1_YMD,
        rangeQueryFailed: false,
        hasInconsistentHistoricalRows: false,
      },
    );
    assert.equal(h.store.autopilotPosition(h.account, '091170')?.managedQty, 35);
    assert.equal(h.store.symbolPositionOwners(h.account, '091170').manual, 65);

    // 3) 익일(DAY2) 재진입 시나리오: DAY1 봉인 완료 후 DAY2에 신규 자율 40주 + 수동 60주 = held 100주(고착 managed=35주)
    h.store.reconcileDisarmedAutopilotPositions(
      h.account,
      [],
      '2026-12-17T06:00:00.000Z',
      allDay1Orders,
      {
        todayCompact: DAY1_YMD,
        coveredFromCompact: DAY1_YMD,
        rangeQueryFailed: false,
        hasInconsistentHistoricalRows: false,
      },
    );
    seedAutopilotBuyClaimAndOrder({
      store: h.store,
      account: h.account,
      requestId: 'syn-reentry-day2',
      signalKey: `${h.account}:${DAY2_ISO}:091170:entry:day2`,
      code: '091170',
      dayIso: DAY2_ISO,
      tradeDate: DAY2_YMD,
      createdAt: '2026-12-18T00:05:00.000Z',
      qty: 40,
      price: 13_500,
      filled: 40,
      status: 'filled',
      brokerId: '940004',
    });
    h.store.replaceAutopilotPositions(
      h.account,
      [
        {
          code: '091170',
          name: 'KODEX 은행',
          kind: 'etf',
          qty: 100,
          sellableQty: 100,
          averagePrice: 13_500,
          currentPrice: 13_500,
          highestPrice: 13_500,
          atrValue: 150,
          stopLossPrice: 12_815,
          chandelierStopPrice: null,
          effectiveStopPrice: 12_815,
          takeProfitPrice: 14_345,
          distanceToStopPct: 5.07,
          entryDay: DAY2_ISO,
          carriedOver: false,
          managedByAutopilot: true,
          managedQty: 35,
          updatedAt: '2026-12-18T00:06:00.000Z',
        },
      ],
      {
        trackingByCode: new Map([
          ['091170', { managedQty: 35, sellFills: {}, apBuyFills: { 'syn-reentry-day2': 40 } }],
        ]),
      },
    );

    const day2BuyOrder: BrokerOrder = {
      brokerId: '940004',
      organization: '00001',
      date: DAY2_YMD,
      code: '091170',
      name: 'KODEX 은행',
      side: 'buy',
      qty: 40,
      price: 13_500,
      filled: 40,
      remaining: 0,
      cancelled: false,
    };
    h.store.reconcileDisarmedAutopilotPositions(
      h.account,
      [{ code: '091170', qty: 100 }],
      '2026-12-18T00:10:00.000Z',
      [...allDay1Orders, day2BuyOrder],
      {
        todayCompact: DAY2_YMD,
        coveredFromCompact: DAY1_YMD,
        rangeQueryFailed: false,
        hasInconsistentHistoricalRows: false,
      },
    );

    // 봉인된 DAY1 187주 청구는 절대 합산되지 않고 정확히 DAY2 신규 40주로만 복구(manual 60주 비침범!)
    assert.equal(
      h.store.autopilotPosition(h.account, '091170')?.managedQty,
      40,
      '봉인된 과거 187주 매수 청구가 재합산되면 절대 안 되며 신규 40주만 복구되어야 한다',
    );
    assert.equal(h.store.symbolPositionOwners(h.account, '091170').autopilot, 40);
    assert.equal(h.store.symbolPositionOwners(h.account, '091170').manual, 60);
  } finally {
    h.store.close();
  }
});

test('5. [#489 시나리오 5] 매도 진행 중 양방향 Read-Skew(잔고 선반영 / 주문 선반영 / 미체결 open·partial 매도)에서 하한 복구 보류 및 수동 보유 과청구 방지', async () => {
  const h = createIssue489Harness({ initialNowMs: DAY1_OPEN_MS });
  try {
    const reqId = 'syn-sell-skew-ap187';
    seedAutopilotBuyClaimAndOrder({
      store: h.store,
      account: h.account,
      requestId: reqId,
      signalKey: `${h.account}:${DAY1_ISO}:091170:entry:sellskew`,
      code: '091170',
      dayIso: DAY1_ISO,
      tradeDate: DAY1_YMD,
      createdAt: '2026-12-17T00:02:00.000Z',
      qty: 187,
      price: 13_500,
      filled: 187,
      status: 'filled',
      brokerId: '950001',
    });

    // 선행 수동 50주 + 고착 자율 181주(실제 자율 매수 187주) = 직전 held 237주(autopilot=181, manual=56)
    h.store.replaceAutopilotPositions(
      h.account,
      [
        {
          code: '091170',
          name: 'KODEX 은행',
          kind: 'etf',
          qty: 237,
          sellableQty: 237,
          averagePrice: 13_500,
          currentPrice: 13_500,
          highestPrice: 13_500,
          atrValue: 150,
          stopLossPrice: 12_815,
          chandelierStopPrice: null,
          effectiveStopPrice: 12_815,
          takeProfitPrice: 14_345,
          distanceToStopPct: 5.07,
          entryDay: DAY1_ISO,
          carriedOver: false,
          managedByAutopilot: true,
          managedQty: 181,
          updatedAt: '2026-12-17T00:03:00.000Z',
        },
      ],
      {
        trackingByCode: new Map([
          ['091170', { managedQty: 181, sellFills: {}, apBuyFills: { [reqId]: 187 } }],
        ]),
      },
    );

    const buyOrderRow: BrokerOrder = {
      brokerId: '950001',
      organization: '00001',
      date: DAY1_YMD,
      code: '091170',
      name: 'KODEX 은행',
      side: 'buy',
      qty: 187,
      price: 13_500,
      filled: 187,
      remaining: 0,
      cancelled: false,
    };
    const rangeMeta = {
      todayCompact: DAY1_YMD,
      coveredFromCompact: DAY1_YMD,
      rangeQueryFailed: false,
      hasInconsistentHistoricalRows: false,
    };

    // (A) 잔고 선반영 Read-Skew: 사용자가 50주 매도하여 잔고는 237 -> 187주로 먼저 줄었으나 dailyOrders에는 아직 매도 체결이 0건인 시점
    // 만약 하한 복구가 오작동하면 netAp=187로 오판해 managed=187(수동 잔여분 6주 탈취)이 되지만, Guard (g)가 보류해 managed=181 유지!
    const balanceFirstRes = h.store.resolveAutopilotManagedReconcile({
      account: h.account,
      code: '091170',
      heldQty: 187,
      priorAccountQty: 237,
      baseManagedQty: 181,
      priorSellFills: {},
      priorApBuyFills: { [reqId]: 187 },
      todayCompact: DAY1_YMD,
      brokerOrders: [buyOrderRow],
      rangeMeta,
    });
    assert.equal(
      balanceFirstRes.provenMinAutopilotQty,
      null,
      '잔고 선반영(잔고 감소 50 != 주문 매도 체결 0) 시 하한 복구가 보류(null)되어야 한다',
    );
    assert.equal(balanceFirstRes.nextManagedQty, 181);

    // (B) 미체결·부분체결(open/partial) 매도 주문 진행 중(잔고가 부분체결 20주와 일시 일치하는 217주여도 remaining=30 > 0이면 보류!)
    const partialSellOrderRow: BrokerOrder = {
      brokerId: '950002',
      organization: '00001',
      date: DAY1_YMD,
      code: '091170',
      name: 'KODEX 은행',
      side: 'sell',
      qty: 50,
      price: 13_500,
      filled: 20,
      remaining: 30,
      cancelled: false,
    };
    const partialOpenRes = h.store.resolveAutopilotManagedReconcile({
      account: h.account,
      code: '091170',
      heldQty: 217,
      priorAccountQty: 237,
      baseManagedQty: 181,
      priorSellFills: {},
      priorApBuyFills: { [reqId]: 187 },
      todayCompact: DAY1_YMD,
      brokerOrders: [buyOrderRow, partialSellOrderRow],
      rangeMeta,
    });
    assert.equal(
      partialOpenRes.provenMinAutopilotQty,
      null,
      '당일 비종결(partial, remaining > 0) 매도 주문이 있으면 하한 복구가 보류되어야 한다',
    );
    assert.equal(partialOpenRes.nextManagedQty, 161); // 181 - 20 = 161

    // (C) 주문 선반영 Read-Skew: 매도 50주가 전량 체결(remaining=0)되었으나 잔고는 아직 237주인 시점(잔고 감소 0 != 주문 매도 50)
    const settledSellOrderRow: BrokerOrder = {
      ...partialSellOrderRow,
      filled: 50,
      remaining: 0,
    };
    const orderFirstRes = h.store.resolveAutopilotManagedReconcile({
      account: h.account,
      code: '091170',
      heldQty: 237,
      priorAccountQty: 237,
      baseManagedQty: 181,
      priorSellFills: {},
      priorApBuyFills: { [reqId]: 187 },
      todayCompact: DAY1_YMD,
      brokerOrders: [buyOrderRow, settledSellOrderRow],
      rangeMeta,
    });
    assert.equal(
      orderFirstRes.provenMinAutopilotQty,
      null,
      '주문 선반영(잔고 감소 0 != 주문 매도 체결 50) 시에도 하한 복구가 보류되어야 한다',
    );
    assert.equal(orderFirstRes.nextManagedQty, 131); // 181 - 50 = 131

    // (D) 다음 회차에 잔고(187주)와 주문(매도 50주 종결)이 정합 수렴하면 netAp = 187 - 50 = 137로 안전 복구되고 manual 50주 완벽 보존!
    h.store.reconcileDisarmedAutopilotPositions(
      h.account,
      [{ code: '091170', qty: 187 }],
      '2026-12-17T00:30:00.000Z',
      [buyOrderRow, settledSellOrderRow],
      rangeMeta,
    );
    const settledOwners = h.store.symbolPositionOwners(h.account, '091170');
    assert.equal(h.store.autopilotPosition(h.account, '091170')?.managedQty, 137);
    assert.equal(settledOwners.autopilot, 137);
    assert.equal(settledOwners.manual, 50, '매도 정합 수렴 후 선행 수동 50주가 정확히 보존되어야 한다');
  } finally {
    h.store.close();
  }
});

test('6. [#489 시나리오 6] probation > 0 혼재 시 상한 캡(held - probation)·GATE_6_PROBATION_PRESENT 차단·owners 합계(autopilot + manual + probation === heldQty) 불변', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'gon-issue489-sc6-'));
  t.mock.timers.enable({ apis: ['Date'], now: new Date(DAY2_INTRADAY_MS) });
  const dbPath = join(root, 'sc6.sqlite');
  const leaseDir = join(root, 'leases-6');

  // 직전 프로세스 세션 상태 시드 후 재기동(Store 생성자에서 priorArmed=true 캡처)
  const seedH = createIssue489Harness({
    dbPath,
    leaseDir,
    initialNowMs: DAY2_INTRADAY_MS - 60_000,
  });
  try {
    seedSyntheticDailyBars(seedH.store, ['091170'], DAY2_YMD);
    seedVerifiedOpening(seedH.store, seedH.account, DAY2_ISO);
    const reqId = 'syn-probation-ap187';
    seedAutopilotBuyClaimAndOrder({
      store: seedH.store,
      account: seedH.account,
      requestId: reqId,
      signalKey: `${seedH.account}:${DAY2_ISO}:091170:entry:prob`,
      code: '091170',
      dayIso: DAY2_ISO,
      tradeDate: DAY2_YMD,
      createdAt: '2026-12-18T00:02:00.000Z',
      qty: 187,
      price: 13_500,
      filled: 187,
      status: 'filled',
      brokerId: '960001',
    });
    // held=200주 중 probation=30주(maxClaimable = 170주), 직전 autopilot=160주, manual=10주 -> 합계 200주
    seedH.store.replaceAutopilotPositions(
      seedH.account,
      [
        {
          code: '091170',
          name: 'KODEX 은행',
          kind: 'etf',
          qty: 200,
          sellableQty: 200,
          averagePrice: 13_500,
          currentPrice: 13_500,
          highestPrice: 13_500,
          atrValue: 150,
          stopLossPrice: 12_815,
          chandelierStopPrice: null,
          effectiveStopPrice: 12_815,
          takeProfitPrice: 14_345,
          distanceToStopPct: 5.07,
          entryDay: DAY2_ISO,
          carriedOver: false,
          managedByAutopilot: true,
          managedQty: 160,
          updatedAt: '2026-12-18T00:03:00.000Z',
        },
      ],
      {
        trackingByCode: new Map([
          ['091170', { managedQty: 160, sellFills: {}, apBuyFills: { [reqId]: 187 } }],
        ]),
      },
    );
    seedH.store.setPositionOwnerQty(seedH.account, '091170', 'probation', 30, '2026-12-18T00:03:00.000Z');
    seedH.store.setPositionOwnerQty(seedH.account, '091170', 'manual', 10, '2026-12-18T00:03:00.000Z');
    seedH.store.setAutopilotArmedState(true, '2026-12-18T00:01:00.000Z', {
      armedDay: DAY2_ISO,
      sessionId: 'syn-session-sc6',
    });
  } finally {
    seedH.store.close();
  }

  const h = createIssue489Harness({
    dbPath,
    leaseDir,
    initialNowMs: DAY2_INTRADAY_MS,
  });
  const rt = new Realtime(
    h.store,
    h.broker,
    {
      approvalKey: '',
      htsId: 'syn-hts',
      session: { date: DAY2_ISO, open: '09:00', close: '15:30', verified: true as const },
    },
    h.connectWs,
    h.now,
  );
  const market = new MarketData(h.store, h.kis, fetch, () => false);
  const sync = new MarketDataSync(h.store, h.kis, market, () => false);
  const ap = new PaperAutopilot({
    store: h.store,
    kis: h.kis,
    paper: h.broker,
    realtime: rt,
    sync,
    dedicatedRun: false,
    now: h.now,
  });

  try {
    h.state.positions = [
      {
        pdno: '091170',
        prdt_name: 'KODEX 은행',
        hldg_qty: '200',
        ord_psbl_qty: '200',
        pchs_avg_pric: '13500',
        prpr: '13500',
      },
    ];
    h.state.rows = [
      {
        odno: '960001',
        ord_gno_brno: '00001',
        ord_dt: DAY2_YMD,
        ord_tmd: '090200',
        pdno: '091170',
        prdt_name: 'KODEX 은행',
        sll_buy_dvsn_cd: '02',
        ord_qty: '187',
        ord_unpr: '13500',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '187',
        tot_ccld_amt: String(187 * 13_500),
        rmn_qty: '0',
        cncl_yn: 'N',
      },
    ];

    // 1) protective_only 기동 재개 평가: 초기 대조(reconcileDisarmedAutopilotPositions)에서 netAp=187이어도 held(200) - probation(30) = 170주로 상한 캡되고,
    //    GATE_6_PROBATION_PRESENT로 보호 재개가 Fail-Closed 차단되어야 함
    ap.updatePolicy({
      expectedRevision: 1,
      policy: { protectiveResumeOnRestart: true },
    });

    const evalRes = await evaluateStartupProtectiveResume(ap);
    assert.equal(evalRes.resumed, false);
    assert.ok(
      evalRes.blockReasons.some((r: string) => r.includes('GATE_6_PROBATION_PRESENT')),
      `GATE_6_PROBATION_PRESENT가 포함되어야 한다: ${evalRes.blockReasons.join(' | ')}`,
    );

    const ownersDisarmed = h.store.symbolPositionOwners(h.account, '091170');
    assert.equal(h.store.autopilotPosition(h.account, '091170')?.managedQty, 170);
    assert.equal(ownersDisarmed.autopilot, 170);
    assert.equal(ownersDisarmed.probation, 30);
    assert.equal(ownersDisarmed.manual, 0);
    assert.equal(
      ownersDisarmed.autopilot + ownersDisarmed.manual + ownersDisarmed.probation,
      200,
      'reconcileDisarmedAutopilotPositions 후 autopilot + manual + probation === heldQty 불변식이 유지되어야 한다',
    );

    // 2) 가동(arm -> syncPositionsFromConnection) 경로에서도 동일 상한 캡(170주) 및 owners 합계(200주) 불변 검증
    const snap = await ap.arm({ adoptExistingHoldings: [] });
    const pos = snap.positions.find((p) => p.code === '091170');
    assert.equal(pos?.managedQty, 170);
    const ownersArmed = h.store.symbolPositionOwners(h.account, '091170');
    assert.equal(ownersArmed.autopilot, 170);
    assert.equal(ownersArmed.probation, 30);
    assert.equal(ownersArmed.manual, 0);
    assert.equal(ownersArmed.autopilot + ownersArmed.manual + ownersArmed.probation, 200);
  } finally {
    ap.close();
    rt.stop(true);
    h.store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('7. [#489 시나리오 7] 하향 재앵커링(afterManagedQty < beforeManagedQty) 후 사용자가 수동 매수해도 하한 복구가 수동 물량을 재흡수하지 않음', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'gon-issue489-sc7-'));
  t.mock.timers.enable({ apis: ['Date'], now: new Date(DAY1_OPEN_MS) });
  const h = createIssue489Harness({
    leaseDir: join(root, 'leases-7'),
    initialNowMs: DAY1_OPEN_MS,
  });
  seedSyntheticDailyBars(h.store, ['005930'], DAY1_YMD);
  seedVerifiedOpening(h.store, h.account, DAY1_ISO);

  const rt = new Realtime(
    h.store,
    h.broker,
    {
      approvalKey: '',
      htsId: 'syn-hts',
      session: { date: DAY1_ISO, open: '09:00', close: '15:30', verified: true as const },
    },
    h.connectWs,
    h.now,
  );
  const market = new MarketData(h.store, h.kis, fetch, () => false);
  const sync = new MarketDataSync(h.store, h.kis, market, () => false);
  const ap = new PaperAutopilot({
    store: h.store,
    kis: h.kis,
    paper: h.broker,
    realtime: rt,
    sync,
    dedicatedRun: false,
    now: h.now,
  });

  try {
    const reqId = 'syn-reanchor-ap100';
    seedAutopilotBuyClaimAndOrder({
      store: h.store,
      account: h.account,
      requestId: reqId,
      signalKey: `${h.account}:${DAY1_ISO}:005930:entry:reanchor`,
      code: '005930',
      dayIso: DAY1_ISO,
      tradeDate: DAY1_YMD,
      createdAt: '2026-12-17T00:02:00.000Z',
      qty: 100,
      price: 70_000,
      filled: 100,
      status: 'filled',
      brokerId: '970001',
    });
    h.store.replaceAutopilotPositions(
      h.account,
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
          stopLossPrice: 67_000,
          chandelierStopPrice: null,
          effectiveStopPrice: 67_000,
          takeProfitPrice: 75_000,
          distanceToStopPct: 4.2,
          entryDay: DAY1_ISO,
          carriedOver: false,
          managedByAutopilot: true,
          managedQty: 100,
          updatedAt: '2026-12-17T00:03:00.000Z',
        },
      ],
      {
        trackingByCode: new Map([
          ['005930', { managedQty: 100, sellFills: {}, apBuyFills: { [reqId]: 100 } }],
        ]),
      },
    );

    h.state.rows = [
      {
        odno: '970001',
        ord_gno_brno: '00001',
        ord_dt: DAY1_YMD,
        ord_tmd: '090200',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02',
        ord_qty: '100',
        ord_unpr: '70000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '100',
        tot_ccld_amt: String(100 * 70_000),
        rmn_qty: '0',
        cncl_yn: 'N',
      },
    ];

    // 1) 미설명 잔고 감소(100 -> 60주) 발생 -> 즉시 executionBuyHalt 잠금
    h.state.positions = [
      {
        pdno: '005930',
        prdt_name: '삼성전자',
        hldg_qty: '60',
        ord_psbl_qty: '60',
        pchs_avg_pric: '70000',
        prpr: '70000',
      },
    ];
    t.mock.timers.setTime(DAY1_OPEN_MS + 10_000);
    h.setNow(DAY1_OPEN_MS + 10_000);
    await h.broker.refresh(true);
    assert.equal(h.broker.executionBuyHaltSnapshot().locked, true);

    // 2) 운영자 수동 잠금 해제 후 대조 -> consumePendingPositionOwnerReanchorInTx 하향 재앵커링(100 -> 60주) 및 paper_audit 기록
    h.broker.clearExecutionBuyHalt({ reason: '운영자 실잔고 확인 후 재앵커링 승인' });
    t.mock.timers.setTime(DAY1_OPEN_MS + 20_000);
    h.setNow(DAY1_OPEN_MS + 20_000);
    await h.broker.refresh(true);
    assert.equal(h.broker.executionBuyHaltSnapshot().locked, false);
    assert.equal(h.store.autopilotPosition(h.account, '005930')?.managedQty, 60);
    assert.equal(h.store.symbolPositionOwners(h.account, '005930').autopilot, 60);
    const reanchorAudits = h.store.paperAudit(`owner-reanchor:${h.account}:005930`);
    assert.equal(reanchorAudits.length, 1);
    assert.equal(reanchorAudits[0]!.ownerReanchor?.beforeManagedQty, 100);
    assert.equal(reanchorAudits[0]!.ownerReanchor?.afterManagedQty, 60);

    // 3) 이후 사용자가 수동으로 40주를 매수하여 held=100주가 됨(로컬 수동 매수 주문으로 연결)
    h.store.savePaper({
      requestId: 'syn-user-manual-buy40',
      code: '005930',
      side: 'buy',
      qty: 40,
      price: 70_000,
      createdAt: '2026-12-17T00:05:00.000Z',
      tradeDate: DAY1_YMD,
      status: 'filled',
      brokerId: '970002',
      organization: '00001',
      filled: 40,
      remaining: 0,
      fillAmount: 40 * 70_000,
      signalSource: 'manual',
      message: '사용자 수동 매수 40주',
    });
    h.state.rows.push({
      odno: '970002',
      ord_gno_brno: '00001',
      ord_dt: DAY1_YMD,
      ord_tmd: '090500',
      pdno: '005930',
      prdt_name: '삼성전자',
      sll_buy_dvsn_cd: '02',
      ord_qty: '40',
      ord_unpr: '70000',
      ord_dvsn_cd: '00',
      tot_ccld_qty: '40',
      tot_ccld_amt: String(40 * 70_000),
      rmn_qty: '0',
      cncl_yn: 'N',
    });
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

    // 비가동 대조(reconcileDisarmedAutopilotPositions) + 가동 대조(arm -> syncPositionsFromConnection) 모두에서 수동 40주 재흡수 금지 검증!
    t.mock.timers.setTime(DAY1_OPEN_MS + 30_000);
    h.setNow(DAY1_OPEN_MS + 30_000);
    await h.broker.refresh(true);
    assert.equal(
      h.store.autopilotPosition(h.account, '005930')?.managedQty,
      60,
      '하향 재앵커링 이력이 존재하면 비가동 대조에서 수동 매수 40주를 재흡수하면 안 된다',
    );
    assert.equal(h.store.symbolPositionOwners(h.account, '005930').manual, 40);

    const armSnap = await ap.arm({ adoptExistingHoldings: [] });
    assert.equal(
      armSnap.positions.find((p) => p.code === '005930')?.managedQty,
      60,
      '하향 재앵커링 이력이 존재하면 가동(syncPositionsFromConnection)에서도 수동 매수 40주를 재흡수하면 안 된다',
    );
    const finalOwners = h.store.symbolPositionOwners(h.account, '005930');
    assert.equal(finalOwners.autopilot, 60);
    assert.equal(finalOwners.manual, 40);
  } finally {
    ap.close();
    rt.stop(true);
    h.store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('8. [#489 시나리오 8] ddlChanges = 0 및 workspaceSchemaHash 불변 검증 + inspectPositionOwnerContradictionsInTx 양쪽 검사(BROKER_HELD_BELOW_AUTOPILOT_MANAGED · POSITION_OWNER_SUM_EXCEEDS_HELD · #2-d) 당일/과거일 분리 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-issue489-sc8-'));
  try {
    const dbPath = join(root, 'workspace.sqlite');
    const h = createIssue489Harness({
      dbPath,
      leaseDir: join(root, 'leases-8'),
      initialNowMs: DAY2_INTRADAY_MS,
    });

    try {
      // === Part 8A: 초기 생성 직후 workspaceSchemaHash 기준값 검증 ===
      const preSig = readSqliteSchemaSignature(root);
      assert.equal(preSig.workspaceUserVersion, 0);
      assert.equal(preSig.workspaceSchemaVersion, 1);
      assert.equal(
        preSig.workspaceSchemaHash,
        PINNED_WORKSPACE_SCHEMA_HASH,
        'ddlChanges = 0: workspaceSchemaHash가 origin/main 기준값과 100% 일치해야 한다',
      );

      // === Part 8B: inspectPositionOwnerContradictionsInTx 양쪽 검사 분리 검증 ===
      const rangeMeta = {
        todayCompact: DAY2_YMD,
        coveredFromCompact: DAY1_YMD,
        rangeQueryFailed: false,
        hasInconsistentHistoricalRows: false,
      };

      // (1) 당일(DAY2) 신규 매수 Read-Skew:
      // - 005930: baseManaged=50, probation=0, 당일 신규 매수 +20(unclamped=70) > held=50 (검사 1 경로: BROKER_HELD_BELOW_AUTOPILOT_MANAGED 후보) -> 비오탐!
      // - 000660: baseManaged=40, probation=20, 당일 신규 매수 +15(unclamped=55 <= held 60이지만 unclamped+probation=75 > held 60, 검사 2 경로: POSITION_OWNER_SUM_EXCEEDS_HELD 후보) -> 비오탐!
      seedAutopilotBuyClaimAndOrder({
        store: h.store,
        account: h.account,
        requestId: 'syn-sc8-today-5930',
        signalKey: `${h.account}:${DAY2_ISO}:005930:scale_in:sc8`,
        code: '005930',
        dayIso: DAY2_ISO,
        tradeDate: DAY2_YMD,
        createdAt: '2026-12-18T00:10:00.000Z',
        qty: 20,
        price: 70_000,
        filled: 20,
        status: 'partial',
        brokerId: '980001',
      });
      seedAutopilotBuyClaimAndOrder({
        store: h.store,
        account: h.account,
        requestId: 'syn-sc8-today-0660',
        signalKey: `${h.account}:${DAY2_ISO}:000660:scale_in:sc8`,
        code: '000660',
        dayIso: DAY2_ISO,
        tradeDate: DAY2_YMD,
        createdAt: '2026-12-18T00:10:00.000Z',
        qty: 15,
        price: 100_000,
        filled: 15,
        status: 'partial',
        brokerId: '980002',
      });
      h.store.replaceAutopilotPositions(
        h.account,
        [
          {
            code: '005930',
            name: '삼성전자',
            kind: 'stock',
            qty: 50,
            sellableQty: 50,
            averagePrice: 70_000,
            currentPrice: 70_000,
            highestPrice: 70_000,
            atrValue: 1_000,
            stopLossPrice: 67_000,
            chandelierStopPrice: null,
            effectiveStopPrice: 67_000,
            takeProfitPrice: 75_000,
            distanceToStopPct: 4.2,
            entryDay: DAY1_ISO,
            carriedOver: true,
            managedByAutopilot: true,
            managedQty: 50,
            updatedAt: '2026-12-18T00:05:00.000Z',
          },
          {
            code: '000660',
            name: 'SK하이닉스',
            kind: 'stock',
            qty: 60,
            sellableQty: 60,
            averagePrice: 100_000,
            currentPrice: 100_000,
            highestPrice: 100_000,
            atrValue: 1_500,
            stopLossPrice: 95_000,
            chandelierStopPrice: null,
            effectiveStopPrice: 95_000,
            takeProfitPrice: 108_000,
            distanceToStopPct: 5.0,
            entryDay: DAY1_ISO,
            carriedOver: true,
            managedByAutopilot: true,
            managedQty: 40,
            updatedAt: '2026-12-18T00:05:00.000Z',
          },
        ],
        {
          trackingByCode: new Map([
            ['005930', { managedQty: 50, sellFills: {}, apBuyFills: {} }],
            ['000660', { managedQty: 40, sellFills: {}, apBuyFills: {} }],
          ]),
        },
      );
      h.store.setPositionOwnerQty(h.account, '000660', 'probation', 20, '2026-12-18T00:05:00.000Z');
      h.store.setPositionOwnerQty(h.account, '000660', 'manual', 0, '2026-12-18T00:05:00.000Z');

      const todayOrders: BrokerOrder[] = [
        {
          brokerId: '980001',
          organization: '00001',
          date: DAY2_YMD,
          code: '005930',
          name: '삼성전자',
          side: 'buy',
          qty: 20,
          price: 70_000,
          filled: 20,
          remaining: 0,
          cancelled: false,
        },
        {
          brokerId: '980002',
          organization: '00001',
          date: DAY2_YMD,
          code: '000660',
          name: 'SK하이닉스',
          side: 'buy',
          qty: 15,
          price: 100_000,
          filled: 15,
          remaining: 0,
          cancelled: false,
        },
      ];

      const todaySkewIssues = h.store.inspectPositionOwnerContradictionsInTx({
        accountFingerprint: h.account,
        heldPositions: [
          { code: '005930', qty: 50 },
          { code: '000660', qty: 60 },
        ],
        brokerOrders: todayOrders,
        rangeMeta,
        autopilotArmed: true,
      });
      assert.deepEqual(
        todaySkewIssues,
        [],
        '당일 신규 매수 증분 이내의 Read-Skew는 검사 1(BROKER_HELD_BELOW_AUTOPILOT_MANAGED)과 검사 2(POSITION_OWNER_SUM_EXCEEDS_HELD) 모두에서 비오탐이어야 한다',
      );

      // (2) 기반영 수량이 단 1주라도 소실된 경우(expectedSettledManagedQty + probation > held): 당일 신규 매수가 공존해도 즉시 양쪽 검사 모두 모순 감지!
      const settledLossIssues = h.store.inspectPositionOwnerContradictionsInTx({
        accountFingerprint: h.account,
        heldPositions: [
          { code: '005930', qty: 49 }, // 기반영 50주 중 1주 소실 -> BROKER_HELD_BELOW_AUTOPILOT_MANAGED
          { code: '000660', qty: 59 }, // 기반영 40 + probation 20 = 60주 중 1주 소실 -> POSITION_OWNER_SUM_EXCEEDS_HELD
        ],
        brokerOrders: todayOrders,
        rangeMeta,
        autopilotArmed: true,
      });
      assert.equal(settledLossIssues.length, 2);
      assert.equal(
        settledLossIssues.find((i) => i.code === '005930')?.reasonCode,
        'BROKER_HELD_BELOW_AUTOPILOT_MANAGED',
      );
      assert.equal(
        settledLossIssues.find((i) => i.code === '000660')?.reasonCode,
        'POSITION_OWNER_SUM_EXCEEDS_HELD',
      );

      // (3) 과거 거래일(DAY1 < todayCompact DAY2) 미흡수 자율 매수 부족분(manual 혼재 #2-d 포함): 즉시 Fail-Closed executionBuyHalt 발동!
      seedAutopilotBuyClaimAndOrder({
        store: h.store,
        account: h.account,
        requestId: 'syn-sc8-pastday-091170',
        signalKey: `${h.account}:${DAY1_ISO}:091170:entry:past`,
        code: '091170',
        dayIso: DAY1_ISO,
        tradeDate: DAY1_YMD,
        createdAt: '2026-12-17T00:10:00.000Z',
        qty: 30,
        price: 13_500,
        filled: 30,
        status: 'filled',
        brokerId: '980003',
      });
      // 전일 30주 체결 중 24주만 반영(prior=24)되고 manual=10주(합계 34주)인 상태에서 금일 잔고가 여전히 34주(전일 미반영 6주 소실!)
      h.store.replaceAutopilotPositions(
        h.account,
        [
          {
            code: '091170',
            name: 'KODEX 은행',
            kind: 'etf',
            qty: 34,
            sellableQty: 34,
            averagePrice: 13_500,
            currentPrice: 13_500,
            highestPrice: 13_500,
            atrValue: 150,
            stopLossPrice: 12_815,
            chandelierStopPrice: null,
            effectiveStopPrice: 12_815,
            takeProfitPrice: 14_345,
            distanceToStopPct: 5.07,
            entryDay: DAY1_ISO,
            carriedOver: true,
            managedByAutopilot: true,
            managedQty: 24,
            updatedAt: '2026-12-17T06:00:00.000Z',
          },
        ],
        {
          trackingByCode: new Map([
            [
              '091170',
              { managedQty: 24, sellFills: {}, apBuyFills: { 'syn-sc8-pastday-091170': 24 } },
            ],
          ]),
        },
      );

      h.state.positions = [
        {
          pdno: '091170',
          prdt_name: 'KODEX 은행',
          hldg_qty: '34',
          ord_psbl_qty: '34',
          pchs_avg_pric: '13500',
          prpr: '13500',
        },
      ];
      h.state.rows = [
        {
          odno: '980003',
          ord_gno_brno: '00001',
          ord_dt: DAY1_YMD,
          ord_tmd: '091000',
          pdno: '091170',
          prdt_name: 'KODEX 은행',
          sll_buy_dvsn_cd: '02',
          ord_qty: '30',
          ord_unpr: '13500',
          ord_dvsn_cd: '00',
          tot_ccld_qty: '30',
          tot_ccld_amt: String(30 * 13_500),
          rmn_qty: '0',
          cncl_yn: 'N',
        },
      ];

      await h.broker.refresh(true);
      const pastHalt = h.broker.executionBuyHaltSnapshot();
      assert.equal(
        pastHalt.locked,
        true,
        '과거 거래일(d < todayCompact) 매수 미반영 부족분은 manual 보유분이 마스킹하더라도(#2-d) 즉시 1회차에 executionBuyHalt가 발동해야 한다',
      );
      assert.equal(pastHalt.brokerId, 'owner:091170');
    } finally {
      h.store.close();
    }

    // 모든 원장 쓰기·회전·모순 잠금 이후에도 DDL 변경 0건 및 workspaceSchemaHash 100% 불변 확인
    const postSig = readSqliteSchemaSignature(root);
    assert.equal(postSig.workspaceUserVersion, 0);
    assert.equal(postSig.workspaceSchemaVersion, 1);
    assert.equal(postSig.workspaceSchemaHash, PINNED_WORKSPACE_SCHEMA_HASH);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('9. [#489 R2 시나리오 9] held === 0 신규 종목 첫 진입(pos === undefined && !owners.hasRows)에서 1회차 일시 보류 후 2회차 지속 시 store.ts:5816-5870 분기에 도달해 POSITION_OWNER_SUM_EXCEEDS_HELD 및 Fail-Closed executionBuyHalt 승격 검증', async () => {
  const h = createIssue489Harness({ initialNowMs: DAY2_INTRADAY_MS });
  try {
    const rangeMeta = {
      todayCompact: DAY2_YMD,
      coveredFromCompact: DAY1_YMD,
      rangeQueryFailed: false,
      hasInconsistentHistoricalRows: false,
    };

    // (1) 저수준 직접 검증: brokerOrders 유효 매수 체결 경로 + brokerOrders 생략 시 당일 미봉인 autopilot_claims 경로 모두 5816-5870 도달
    seedAutopilotBuyClaimAndOrder({
      store: h.store,
      account: h.account,
      requestId: 'syn-sc9-first-5930',
      signalKey: `${h.account}:${DAY2_ISO}:005930:entry:sc9`,
      code: '005930',
      name: '삼성전자',
      dayIso: DAY2_ISO,
      tradeDate: DAY2_YMD,
      createdAt: '2026-12-18T00:11:00.000Z',
      qty: 20,
      price: 70_000,
      filled: 20,
      status: 'filled',
      brokerId: '980901',
    });
    seedAutopilotBuyClaimAndOrder({
      store: h.store,
      account: h.account,
      requestId: 'syn-sc9-claimonly-091170',
      signalKey: `${h.account}:${DAY2_ISO}:091170:entry:sc9`,
      code: '091170',
      name: 'KODEX 은행',
      dayIso: DAY2_ISO,
      tradeDate: DAY2_YMD,
      createdAt: '2026-12-18T00:11:05.000Z',
      qty: 10,
      price: 13_500,
      filled: 10,
      status: 'filled',
      brokerId: '980902',
    });

    assert.equal(h.store.autopilotPosition(h.account, '005930'), null);
    assert.equal(h.store.symbolPositionOwners(h.account, '005930').hasRows, false);
    assert.equal(h.store.autopilotPosition(h.account, '091170'), null);
    assert.equal(h.store.symbolPositionOwners(h.account, '091170').hasRows, false);

    const buyOrders5930: BrokerOrder[] = [
      {
        brokerId: '980901',
        organization: '00001',
        date: DAY2_YMD,
        code: '005930',
        name: '삼성전자',
        side: 'buy',
        qty: 20,
        price: 70_000,
        filled: 20,
        remaining: 0,
        cancelled: false,
      },
    ];

    // 1회차: 잔고 0주(heldPositions=[]) 일시 Read-Skew 보류 -> 모순 0건
    const round1Issues = h.store.inspectPositionOwnerContradictionsInTx({
      accountFingerprint: h.account,
      heldPositions: [],
      brokerOrders: buyOrders5930,
      rangeMeta,
      autopilotArmed: true,
    });
    assert.deepEqual(
      round1Issues,
      [],
      '신규 첫 진입(held=0, pos=undefined, !owners.hasRows) 1회차 Read-Skew는 일시 보류되어야 한다',
    );

    // 2회차: 잔고 0주가 연속 2회 지속 -> 5816-5870 분기에 도달해 두 종목 모두 POSITION_OWNER_SUM_EXCEEDS_HELD 반환!
    const round2Issues = h.store.inspectPositionOwnerContradictionsInTx({
      accountFingerprint: h.account,
      heldPositions: [],
      brokerOrders: buyOrders5930,
      rangeMeta,
      autopilotArmed: true,
    });
    assert.equal(round2Issues.length, 2);
    const issue5930 = round2Issues.find((i) => i.code === '005930');
    assert.equal(issue5930?.reasonCode, 'POSITION_OWNER_SUM_EXCEEDS_HELD');
    assert.match(
      issue5930?.detail ?? '',
      /포지션 소유자 합계 초과\(005930\): autopilot\(20주\)\+probation\(0주\) > 브로커 실보유\(0주\)/,
    );
    const issue091170 = round2Issues.find((i) => i.code === '091170');
    assert.equal(issue091170?.reasonCode, 'POSITION_OWNER_SUM_EXCEEDS_HELD');
    assert.match(
      issue091170?.detail ?? '',
      /포지션 소유자 합계 초과\(091170\): autopilot\(10주\)\+probation\(0주\) > 브로커 실보유\(0주\)/,
    );

    // 1회차 held=0 보류 후 2회차에 일부 잔고만 반영(0 < held=5 < required=20, 여전히 baseManagedQty=0)된 경우 5854행 BROKER_HELD_BELOW_AUTOPILOT_MANAGED 반환 검증
    const round2PartialHeldIssues = h.store.inspectPositionOwnerContradictionsInTx({
      accountFingerprint: h.account,
      heldPositions: [
        { code: '005930', qty: 5 },
        { code: '091170', qty: 10 },
      ],
      brokerOrders: buyOrders5930,
      rangeMeta,
      autopilotArmed: true,
    });
    assert.equal(round2PartialHeldIssues.length, 1);
    assert.equal(round2PartialHeldIssues[0]?.code, '005930');
    assert.equal(round2PartialHeldIssues[0]?.reasonCode, 'BROKER_HELD_BELOW_AUTOPILOT_MANAGED');
    assert.match(
      round2PartialHeldIssues[0]?.detail ?? '',
      /포지션 소유자 불변식 위반\(005930\): 브로커 실보유\(5주\) < autopilot 관리 수량\(20주\)/,
    );

    // (2) PaperAutopilot 무장 + PaperBroker.refresh(true) 통합 경로에서 2회차 executionBuyHalt 승격 검증
    const hE2e = createIssue489Harness({ initialNowMs: DAY2_INTRADAY_MS });
    seedSyntheticDailyBars(hE2e.store, ['000660'], DAY2_YMD);
    seedVerifiedOpening(hE2e.store, hE2e.account, DAY2_ISO);
    const rt = new Realtime(
      hE2e.store,
      hE2e.broker,
      {
        approvalKey: '',
        htsId: 'syn-hts',
        session: { date: DAY2_ISO, open: '09:00', close: '15:30', verified: true as const },
      },
      hE2e.connectWs,
      hE2e.now,
    );
    const market = new MarketData(hE2e.store, hE2e.kis, fetch, () => false);
    const sync = new MarketDataSync(hE2e.store, hE2e.kis, market, () => false);
    const ap = new PaperAutopilot({
      store: hE2e.store,
      kis: hE2e.kis,
      paper: hE2e.broker,
      realtime: rt,
      sync,
      dedicatedRun: false,
      now: hE2e.now,
    });
    try {
      await ap.arm({ adoptExistingHoldings: [] });

      seedAutopilotBuyClaimAndOrder({
        store: hE2e.store,
        account: hE2e.account,
        requestId: 'syn-sc9-e2e-0660',
        signalKey: `${hE2e.account}:${DAY2_ISO}:000660:entry:sc9e2e`,
        code: '000660',
        name: 'SK하이닉스',
        dayIso: DAY2_ISO,
        tradeDate: DAY2_YMD,
        createdAt: '2026-12-18T00:12:00.000Z',
        qty: 15,
        price: 100_000,
        filled: 15,
        status: 'filled',
        brokerId: '980903',
      });
      hE2e.state.positions = []; // 신규 첫 진입 체결 후 브로커 잔고 0주 지속!
      hE2e.state.rows = [
        {
          odno: '980903',
          ord_gno_brno: '00001',
          ord_dt: DAY2_YMD,
          ord_tmd: '091200',
          pdno: '000660',
          prdt_name: 'SK하이닉스',
          sll_buy_dvsn_cd: '02',
          ord_qty: '15',
          ord_unpr: '100000',
          ord_dvsn_cd: '00',
          tot_ccld_qty: '15',
          tot_ccld_amt: String(15 * 100_000),
          rmn_qty: '0',
          cncl_yn: 'N',
        },
      ];

      assert.equal(hE2e.store.autopilotPosition(hE2e.account, '000660'), null);
      assert.equal(hE2e.store.symbolPositionOwners(hE2e.account, '000660').hasRows, false);

      // 1회차 refresh: 사후 잔고 재조회 후에도 0주이지만 1회차 일시 지연 보류(locked=false)
      await hE2e.broker.refresh(true);
      assert.equal(hE2e.broker.executionBuyHaltSnapshot().locked, false);
      assert.equal(hE2e.store.autopilotPosition(hE2e.account, '000660'), null);
      assert.equal(hE2e.store.symbolPositionOwners(hE2e.account, '000660').hasRows, false);

      // 2회차 refresh: 여전히 잔고 0주가 지속되면 Fail-Closed executionBuyHalt 즉시 승격!
      hE2e.setNow(DAY2_INTRADAY_MS + 10_000);
      await hE2e.broker.refresh(true);
      const haltSnap = hE2e.broker.executionBuyHaltSnapshot();
      assert.equal(
        haltSnap.locked,
        true,
        'held=0 신규 종목 첫 진입에서 2회 연속 잔고 0주 지속 시 Fail-Closed executionBuyHalt가 발동해야 한다',
      );
      assert.equal(haltSnap.brokerId, 'owner:000660');
      assert.match(
        haltSnap.reason ?? '',
        /포지션 소유자 합계 초과\(000660\): autopilot\(15주\)\+probation\(0주\) > 브로커 실보유\(0주\)/,
      );
      const audits = hE2e.store.paperAudit(`owner:${hE2e.account}:000660`);
      assert.equal(
        audits.some((a) => a.action === 'reconcile_contradiction'),
        true,
        'reconcile_contradiction 감사 로그가 기록되어야 한다',
      );
    } finally {
      ap.close();
      rt.stop(true);
      hE2e.store.close();
    }
  } finally {
    h.store.close();
  }
});

test('10. [#489 R2 시나리오 10] runInImmediateTx(최외곽 및 중첩 SAVEPOINT) 롤백 시 pendingBuyShortfallBySymbol 상태 원복 및 정상 해소·봉인·잠금해제 시 맵 정리 검증', () => {
  const h = createIssue489Harness({ initialNowMs: DAY2_INTRADAY_MS });
  try {
    const rangeMeta = {
      todayCompact: DAY2_YMD,
      coveredFromCompact: DAY1_YMD,
      rangeQueryFailed: false,
      hasInconsistentHistoricalRows: false,
    };
    const pendingMap = () =>
      (h.store as unknown as { pendingBuyShortfallBySymbol: Map<string, unknown> })
        .pendingBuyShortfallBySymbol;

    seedAutopilotBuyClaimAndOrder({
      store: h.store,
      account: h.account,
      requestId: 'syn-sc10-5930',
      signalKey: `${h.account}:${DAY2_ISO}:005930:entry:sc10`,
      code: '005930',
      name: '삼성전자',
      dayIso: DAY2_ISO,
      tradeDate: DAY2_YMD,
      createdAt: '2026-12-18T00:11:00.000Z',
      qty: 20,
      price: 70_000,
      filled: 20,
      status: 'filled',
      brokerId: '981001',
    });
    seedAutopilotBuyClaimAndOrder({
      store: h.store,
      account: h.account,
      requestId: 'syn-sc10-0660',
      signalKey: `${h.account}:${DAY2_ISO}:000660:entry:sc10`,
      code: '000660',
      name: 'SK하이닉스',
      dayIso: DAY2_ISO,
      tradeDate: DAY2_YMD,
      createdAt: '2026-12-18T00:11:05.000Z',
      qty: 12,
      price: 100_000,
      filled: 12,
      status: 'filled',
      brokerId: '981002',
    });

    const orders5930: BrokerOrder[] = [
      {
        brokerId: '981001',
        organization: '00001',
        date: DAY2_YMD,
        code: '005930',
        name: '삼성전자',
        side: 'buy',
        qty: 20,
        price: 70_000,
        filled: 20,
        remaining: 0,
        cancelled: false,
      },
    ];
    const orders0660: BrokerOrder[] = [
      {
        brokerId: '981002',
        organization: '00001',
        date: DAY2_YMD,
        code: '000660',
        name: 'SK하이닉스',
        side: 'buy',
        qty: 12,
        price: 100_000,
        filled: 12,
        remaining: 0,
        cancelled: false,
      },
    ];

    // (1) 최외곽 runInImmediateTx 롤백 시 1회차 pending 기록이 완전 원복되어야 함
    assert.equal(pendingMap().size, 0);
    assert.throws(
      () =>
        h.store.runInImmediateTx(() => {
          const issues = h.store.inspectPositionOwnerContradictionsInTx({
            accountFingerprint: h.account,
            heldPositions: [],
            brokerOrders: [...orders5930, ...orders0660],
            rangeMeta,
            autopilotArmed: true,
          });
          assert.equal(issues.length, 0);
          assert.equal(pendingMap().size, 2);
          throw new Error('simulated-outer-rollback');
        }),
      /simulated-outer-rollback/,
    );
    assert.equal(
      pendingMap().size,
      0,
      '최외곽 runInImmediateTx 롤백 후 pendingBuyShortfallBySymbol 맵은 비어 있어야 한다',
    );

    // 롤백 이후 실제 첫 커밋 호출은 오탐 2회차 승격 없이 정상 1회차 보류로 동작해야 함
    const committedRound1 = h.store.runInImmediateTx(() =>
      h.store.inspectPositionOwnerContradictionsInTx({
        accountFingerprint: h.account,
        heldPositions: [{ code: '000660', qty: 12 }], // 000660은 정상 반영, 005930만 held=0 지연
        brokerOrders: [...orders5930, ...orders0660],
        rangeMeta,
        autopilotArmed: true,
      }),
    );
    assert.deepEqual(committedRound1, []);
    assert.equal(pendingMap().has(`${h.account}:005930`), true);
    assert.equal(pendingMap().has(`${h.account}:000660`), false);

    // (2) 중첩 SAVEPOINT 롤백 시 기존 항목 삭제 및 신규 항목 추가가 모두 직전 상태로 원복되어야 함
    h.store.runInImmediateTx(() => {
      assert.throws(
        () =>
          h.store.runInImmediateTx(() => {
            // 중첩 트랜잭션 안에서 005930 잔고 정상화(삭제 유발) + 000660 잔고 0주(신규 삽입 유발) 후 예외 발생!
            const nestedIssues = h.store.inspectPositionOwnerContradictionsInTx({
              accountFingerprint: h.account,
              heldPositions: [{ code: '005930', qty: 20 }],
              brokerOrders: [...orders5930, ...orders0660],
              rangeMeta,
              autopilotArmed: true,
            });
            assert.deepEqual(nestedIssues, []);
            assert.equal(pendingMap().has(`${h.account}:005930`), false);
            assert.equal(pendingMap().has(`${h.account}:000660`), true);
            throw new Error('simulated-savepoint-rollback');
          }),
        /simulated-savepoint-rollback/,
      );

      // 중첩 SAVEPOINT 롤백 직후: 005930 pending은 복원되고 000660 pending은 제거되어야 함
      assert.equal(pendingMap().has(`${h.account}:005930`), true);
      assert.equal(pendingMap().has(`${h.account}:000660`), false);
    });

    // (3) 잔고 정상 반영(catch-up) 시 해당 종목 엔트리 맵 정리 검증
    const catchUpIssues = h.store.runInImmediateTx(() =>
      h.store.inspectPositionOwnerContradictionsInTx({
        accountFingerprint: h.account,
        heldPositions: [
          { code: '005930', qty: 20 },
          { code: '000660', qty: 12 },
        ],
        brokerOrders: [...orders5930, ...orders0660],
        rangeMeta,
        autopilotArmed: true,
      }),
    );
    assert.deepEqual(catchUpIssues, []);
    assert.equal(
      pendingMap().size,
      0,
      '잔고가 체결 수량을 따라잡으면 pendingBuyShortfallBySymbol 엔트리가 정리되어야 한다',
    );

    // (4) 포지션 청산 봉인(sealLiquidatedAutopilotSymbol) 및 매수 잠금 수동 해제(clearExecutionBuyHalt) 시 맵 정리 검증
    h.store.inspectPositionOwnerContradictionsInTx({
      accountFingerprint: h.account,
      heldPositions: [],
      brokerOrders: [...orders5930, ...orders0660],
      rangeMeta,
      autopilotArmed: true,
    });
    assert.equal(pendingMap().size, 2);

    h.store.sealLiquidatedAutopilotSymbol(h.account, '005930', '2026-12-18T00:15:00.000Z');
    assert.equal(
      pendingMap().has(`${h.account}:005930`),
      false,
      '청산 봉인 시 해당 종목의 pendingBuyShortfallBySymbol 엔트리가 즉시 제거되어야 한다',
    );
    assert.equal(pendingMap().has(`${h.account}:000660`), true);

    h.store.runInImmediateTx(() => {
      h.store.clearExecutionContradictionBuyHaltInTx({
        accountFingerprint: h.account,
        nowIso: '2026-12-18T00:15:10.000Z',
      });
    });
    assert.equal(
      pendingMap().size,
      0,
      'clearExecutionContradictionBuyHaltInTx 시 해당 계좌의 pendingBuyShortfallBySymbol 엔트리가 모두 정리되어야 한다',
    );
  } finally {
    h.store.close();
  }
});

test('11. [#489 R2 시나리오 11] brokerHeldQty > 0 구간에서 requiredFromPrev <= brokerHeldQty < requiredFromPrev + owners.probation 지속 시 2회차 POSITION_OWNER_SUM_EXCEEDS_HELD 및 executionBuyHalt 승격 검증', async () => {
  const h = createIssue489Harness({ initialNowMs: DAY2_INTRADAY_MS });
  seedSyntheticDailyBars(h.store, ['000660'], DAY2_YMD);
  seedVerifiedOpening(h.store, h.account, DAY2_ISO);
  const rt = new Realtime(
    h.store,
    h.broker,
    {
      approvalKey: '',
      htsId: 'syn-hts',
      session: { date: DAY2_ISO, open: '09:00', close: '15:30', verified: true as const },
    },
    h.connectWs,
    h.now,
  );
  const market = new MarketData(h.store, h.kis, fetch, () => false);
  const sync = new MarketDataSync(h.store, h.kis, market, () => false);
  const ap = new PaperAutopilot({
    store: h.store,
    kis: h.kis,
    paper: h.broker,
    realtime: rt,
    sync,
    dedicatedRun: false,
    now: h.now,
  });

  try {
    // 기보유: autopilot 40주 + probation 20주 = 브로커 실보유 60주 (완전 정합 상태)
    h.store.replaceAutopilotPositions(
      h.account,
      [
        {
          code: '000660',
          name: 'SK하이닉스',
          kind: 'stock',
          qty: 60,
          sellableQty: 60,
          averagePrice: 100_000,
          currentPrice: 100_000,
          highestPrice: 100_000,
          atrValue: 1_500,
          stopLossPrice: 95_000,
          chandelierStopPrice: null,
          effectiveStopPrice: 95_000,
          takeProfitPrice: 108_000,
          distanceToStopPct: 5.0,
          entryDay: DAY1_ISO,
          carriedOver: true,
          managedByAutopilot: true,
          managedQty: 40,
          updatedAt: '2026-12-18T00:05:00.000Z',
        },
      ],
      {
        trackingByCode: new Map([
          ['000660', { managedQty: 40, sellFills: {}, apBuyFills: {} }],
        ]),
      },
    );
    h.store.setPositionOwnerQty(h.account, '000660', 'probation', 20, '2026-12-18T00:05:00.000Z');
    h.store.setPositionOwnerQty(h.account, '000660', 'manual', 0, '2026-12-18T00:05:00.000Z');

    h.state.positions = [
      {
        pdno: '000660',
        prdt_name: 'SK하이닉스',
        hldg_qty: '60',
        ord_psbl_qty: '60',
        pchs_avg_pric: '100000',
        prpr: '100000',
      },
    ];
    await ap.arm({ adoptExistingHoldings: ['000660'] });

    // 당일 신규 자율 매수 +15주 체결 -> requiredManagedQty = 55 <= brokerHeldQty(60) < 55 + probation(20) = 75!
    seedAutopilotBuyClaimAndOrder({
      store: h.store,
      account: h.account,
      requestId: 'syn-sc11-0660',
      signalKey: `${h.account}:${DAY2_ISO}:000660:scale_in:sc11`,
      code: '000660',
      name: 'SK하이닉스',
      dayIso: DAY2_ISO,
      tradeDate: DAY2_YMD,
      createdAt: '2026-12-18T00:12:00.000Z',
      qty: 15,
      price: 100_000,
      filled: 15,
      status: 'filled',
      brokerId: '981101',
    });
    const buyOrders: BrokerOrder[] = [
      {
        brokerId: '981101',
        organization: '00001',
        date: DAY2_YMD,
        code: '000660',
        name: 'SK하이닉스',
        side: 'buy',
        qty: 15,
        price: 100_000,
        filled: 15,
        remaining: 0,
        cancelled: false,
      },
    ];
    h.state.rows = [
      {
        odno: '981101',
        ord_gno_brno: '00001',
        ord_dt: DAY2_YMD,
        ord_tmd: '091200',
        pdno: '000660',
        prdt_name: 'SK하이닉스',
        sll_buy_dvsn_cd: '02',
        ord_qty: '15',
        ord_unpr: '100000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '15',
        tot_ccld_amt: String(15 * 100_000),
        rmn_qty: '0',
        cncl_yn: 'N',
      },
    ];

    // 1회차 refresh: 당일 신규 매수 증분(+15주) 범위 내 Read-Skew이므로 잠금 없이 워터마크 보류(managedQty=40 유지)
    await h.broker.refresh(true);
    assert.equal(h.broker.executionBuyHaltSnapshot().locked, false);
    assert.equal(h.store.autopilotPosition(h.account, '000660')?.managedQty, 40);
    assert.equal(h.store.symbolPositionOwners(h.account, '000660').probation, 20);

    // 2회차 직전 저수준 사유 코드 확인 및 refresh 통합 executionBuyHalt 승격 검증
    const rangeMeta = {
      todayCompact: DAY2_YMD,
      coveredFromCompact: DAY1_YMD,
      rangeQueryFailed: false,
      hasInconsistentHistoricalRows: false,
    };
    const previewIssues = h.store.runInImmediateTx(() =>
      h.store.inspectPositionOwnerContradictionsInTx({
        accountFingerprint: h.account,
        heldPositions: [{ code: '000660', qty: 60 }],
        brokerOrders: buyOrders,
        rangeMeta,
        autopilotArmed: true,
      }),
    );
    assert.equal(previewIssues.length, 1);
    assert.equal(previewIssues[0]?.code, '000660');
    assert.equal(previewIssues[0]?.reasonCode, 'POSITION_OWNER_SUM_EXCEEDS_HELD');
    assert.match(
      previewIssues[0]?.detail ?? '',
      /포지션 소유자 합계 초과\(000660\): autopilot\(55주\)\+probation\(20주\) > 브로커 실보유\(60주\)/,
    );

    // 2회차 refresh에서도 여전히 잔고가 60주(< 55 + 20 = 75주)에 머물면 POSITION_OWNER_SUM_EXCEEDS_HELD로 executionBuyHalt 승격!
    h.setNow(DAY2_INTRADAY_MS + 10_000);
    await h.broker.refresh(true);
    const haltSnap = h.broker.executionBuyHaltSnapshot();
    assert.equal(
      haltSnap.locked,
      true,
      'autopilot(55)+probation(20) > held(60) 불일치가 2회 연속 지속되면 POSITION_OWNER_SUM_EXCEEDS_HELD로 executionBuyHalt가 발동해야 한다',
    );
    assert.equal(haltSnap.brokerId, 'owner:000660');
    assert.match(
      haltSnap.reason ?? '',
      /포지션 소유자 합계 초과\(000660\): autopilot\(55주\)\+probation\(20주\) > 브로커 실보유\(60주\)/,
    );
    const audits = h.store.paperAudit(`owner:${h.account}:000660`);
    assert.equal(
      audits.some((a) => a.action === 'reconcile_contradiction'),
      true,
      'POSITION_OWNER_SUM_EXCEEDS_HELD 2회차 승격 시 reconcile_contradiction 감사가 기록되어야 한다',
    );
  } finally {
    ap.close();
    rt.stop(true);
    h.store.close();
  }
});
