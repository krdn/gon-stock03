import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { z } from 'zod';
import { isKrxTradingDay } from '../shared/krx-calendar.ts';
import type { DailyRun, StoredBar } from '../shared/market-data.ts';
import type { BrokerOrder } from '../shared/model.ts';
import {
  paperAutopilotDailyCloseSchema,
  paperAutopilotSnapshotSchema,
} from '../shared/paper-autopilot.ts';
import {
  PaperAutopilot,
  computeDailyCloseHoldBenchmark,
} from '../server/autopilot/service.ts';
import { KisClient } from '../server/kis.ts';
import { MarketData } from '../server/market-data.ts';
import { MarketDataSync } from '../server/market-sync.ts';
import { PaperBroker } from '../server/paper.ts';
import { Realtime } from '../server/realtime.ts';
import { Store } from '../server/store.ts';

const mockedTimers = new WeakSet<TestContext['mock']['timers']>();

/**
 * 테스트 가상 시계(`Date.now()` / `new Date()`)를 결정론적으로 고정·이동한다.
 */
function setFixedClock(t: TestContext, nowMs: number): void {
  if (!mockedTimers.has(t.mock.timers)) {
    t.mock.timers.enable({ apis: ['Date'], now: nowMs });
    mockedTimers.add(t.mock.timers);
  } else {
    t.mock.timers.setTime(nowMs);
  }
}

/**
 * 지정 기준일(`endDayCompact` 포함 이하)까지 KRX 영업일 원시 확정 일봉 시계열을 생성한다.
 */
function buildRawConfirmedBarsThrough(
  code: string,
  endDayCompact: string,
  closeByDate: Readonly<Record<string, number>> = {},
  count = 80,
): StoredBar[] {
  const endIso = `${endDayCompact.slice(0, 4)}-${endDayCompact.slice(4, 6)}-${endDayCompact.slice(6, 8)}`;
  const cursor = new Date(`${endIso}T00:00:00Z`);
  const dates: string[] = [];
  for (let guard = 0; guard < count * 4 + 60 && dates.length < count; guard++) {
    const iso = cursor.toISOString().slice(0, 10);
    if (isKrxTradingDay(iso)) {
      dates.push(iso.replaceAll('-', ''));
    }
    cursor.setUTCDate(cursor.getUTCDate() - 1);
  }
  dates.reverse();

  return dates.map((d, idx) => {
    const close = closeByDate[d] ?? 50_000 + idx * 100;
    return {
      code,
      date: d,
      open: close - 100,
      high: close + 200,
      low: Math.max(100, close - 200),
      close,
      volume: 500_000 + idx * 1_000,
      adjustment: 'raw',
      source: 'kis-rest',
      collectedAt: '2026-12-29T07:00:00.000Z',
    };
  });
}

/**
 * 종목 마스터 및 지정 직전 영업일까지의 확정 일봉을 저장소에 시드한다.
 */
function seedUniverseAndPriorBars(
  store: Store,
  symbols: ReadonlyArray<{
    code: string;
    name: string;
    kind?: 'stock' | 'etf';
    priorCloses?: Readonly<Record<string, number>>;
  }>,
  priorEndDayCompact: string,
): void {
  store.saveMasters([
    {
      exchange: 'KOSPI',
      source: 'https://new.real.download.dws.co.kr/common/master/kospi_code.mst.zip',
      sha256: 'b'.repeat(64),
      collectedAt: '2026-12-29T07:00:00.000Z',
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
            group: s.kind === 'etf' ? 'EF' : 'ST',
            sector: '일반',
            tradingHalted: false,
            liquidation: false,
          })),
      ],
    },
  ]);

  const allSymbols = [
    { code: '069500', name: 'KODEX 200', kind: 'etf' as const, priorCloses: {} },
    ...symbols.filter((s) => s.code !== '069500'),
  ];
  for (const sym of allSymbols) {
    const bars = buildRawConfirmedBarsThrough(
      sym.code,
      priorEndDayCompact,
      sym.priorCloses ?? {},
      75,
    );
    store.saveMorningScanSymbol(sym.code, bars.at(-1)!.date, 'cal-hash-572', 'passed', bars);
  }
}

/**
 * 이슈 #572 검증용 격리 KIS 모의 하네스를 생성한다.
 */
function createIssue572Harness(opts: {
  t: TestContext;
  initialNowMs: number;
  dbPath?: string;
}) {
  let nowMs = opts.initialNowMs;
  setFixedClock(opts.t, nowMs);

  const tmpDir = mkdtempSync(join(tmpdir(), 'gon-issue572-hold-benchmark-'));
  const dbPath = opts.dbPath ?? join(tmpDir, 'workspace.sqlite');
  const store = new Store(dbPath);

  const dailyPageCalls: Array<{ code: string; from: string; to: string; adj: string | null }> = [];
  const mockState = {
    cash: 10_000_000,
    totalEquity: 10_000_000,
    settlementCash: 10_000_000 as number | undefined,
    nextDayCash: 10_000_000 as number | undefined,
    positions: [] as Array<{
      pdno: string;
      prdt_name: string;
      hldg_qty: string;
      ord_psbl_qty: string;
      pchs_avg_pric: string;
      prpr: string;
    }>,
    brokerOrders: [] as Array<Record<string, string>>,
    dailyBarsByCodeAndDate: new Map<string, number>(),
    failDailyPageCodes: new Set<string>(),
    etfWeights: new Map<string, Array<{ stck_shrn_iscd: string; etf_cnfg_issu_rlim: string }>>([
      [
        '069500',
        [
          { stck_shrn_iscd: '005930', etf_cnfg_issu_rlim: '50' },
          { stck_shrn_iscd: '000660', etf_cnfg_issu_rlim: '50' },
        ],
      ],
      [
        '229200',
        [
          { stck_shrn_iscd: '247540', etf_cnfg_issu_rlim: '50' },
          { stck_shrn_iscd: '035720', etf_cnfg_issu_rlim: '50' },
        ],
      ],
    ]),
  };

  const transport: typeof fetch = async (input) => {
    const url = new URL(String(input));
    const pathname = url.pathname;
    if (pathname === '/oauth2/tokenP') {
      return Response.json({ access_token: 'MOCK_TOKEN_572', expires_in: 86_400 });
    }
    if (pathname === '/oauth2/Approval') {
      return Response.json({ approval_key: 'MOCK_APPROVAL_KEY_572' });
    }
    if (pathname.endsWith('/inquire-balance')) {
      return Response.json({
        rt_cd: '0',
        output1: mockState.positions,
        output2: [
          {
            dnca_tot_amt: String(mockState.cash),
            tot_evlu_amt: String(mockState.totalEquity),
            ...(mockState.settlementCash !== undefined
              ? { prvs_rcdl_excc_amt: String(mockState.settlementCash) }
              : {}),
            ...(mockState.nextDayCash !== undefined
              ? { nxdy_excc_amt: String(mockState.nextDayCash) }
              : {}),
          },
        ],
      });
    }
    if (pathname.endsWith('/inquire-daily-ccld')) {
      return Response.json({ rt_cd: '0', output1: mockState.brokerOrders });
    }
    if (pathname.endsWith('/inquire-component-stock-price')) {
      const code = url.searchParams.get('FID_INPUT_ISCD') ?? '';
      const weights = mockState.etfWeights.get(code);
      return weights
        ? Response.json({ rt_cd: '0', output2: weights })
        : Response.json({ rt_cd: '1', msg_cd: 'ETF_UNAVAILABLE' });
    }
    if (pathname.endsWith('/inquire-daily-itemchartprice')) {
      const code = url.searchParams.get('FID_INPUT_ISCD') ?? '';
      const from = url.searchParams.get('FID_INPUT_DATE_1') ?? '';
      const to = url.searchParams.get('FID_INPUT_DATE_2') ?? '';
      const adj = url.searchParams.get('FID_ORG_ADJ_PRC');
      dailyPageCalls.push({ code, from, to, adj });
      if (mockState.failDailyPageCodes.has(code)) {
        return new Response('upstream failure', { status: 503 });
      }
      const key = `${code}:${to}`;
      const explicitClose = mockState.dailyBarsByCodeAndDate.get(key);
      if (explicitClose !== undefined && from === to) {
        if (explicitClose <= 0) {
          return Response.json({ rt_cd: '0', output2: [] });
        }
        return Response.json({
          rt_cd: '0',
          output2: [
            {
              stck_bsop_date: to,
              stck_oprc: String(explicitClose),
              stck_hgpr: String(explicitClose + 100),
              stck_lwpr: String(Math.max(100, explicitClose - 100)),
              stck_clpr: String(explicitClose),
              acml_vol: '123456',
            },
          ],
        });
      }
      return Response.json({ rt_cd: '0', output2: [] });
    }
    throw new Error(`Unhandled mock KIS path: ${pathname}`);
  };

  const kis = new KisClient(
    { key: 'CANARY_KEY_572', secret: 'CANARY_SEC_572', account: '87654321', product: '01' },
    transport,
    0,
    undefined,
    () => nowMs,
  );
  const paper = new PaperBroker(store, kis);
  const market = new MarketData(store, kis);
  // post_close 비동기 백그라운드 동기화가 dailyPageCalls 집계를 오염시키지 않도록 scanning=true로 실제 MarketDataSync 409 가드를 사용한다.
  const sync = new MarketDataSync(store, kis, market, () => true);
  const realtime = new Realtime(store, paper, undefined, undefined, () => nowMs);
  const autopilot = new PaperAutopilot({
    store,
    kis,
    paper,
    realtime,
    sync,
    dedicatedRun: false,
    now: () => nowMs,
  });

  return {
    tmpDir,
    dbPath,
    store,
    kis,
    paper,
    realtime,
    sync,
    autopilot,
    mockState,
    dailyPageCalls,
    setNow(nextMs: number) {
      nowMs = nextMs;
      setFixedClock(opts.t, nextMs);
    },
    cleanup() {
      autopilot.close();
      realtime.stop(true);
      kis.close();
      store.close();
      rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

test('#572-1: 2026-12-30 실측 회계 항등식 재현 — 전량매도 기보유 2종목 dailyPage 단건 조회·신규진입 4종목 잔고 종가·estimatedCostWon 이중차감 방지 1원 단위 일치', async (t) => {
  const preOpenMs = Date.parse('2026-12-30T08:55:14.659+09:00');
  const h = createIssue572Harness({ t, initialNowMs: preOpenMs });

  try {
    seedUniverseAndPriorBars(
      h.store,
      [
        { code: '055550', name: '신한지주', priorCloses: { '20261229': 87_700 } },
        { code: '105560', name: 'KB금융', priorCloses: { '20261229': 144_800 } },
        { code: '034020', name: '두산에너빌리티', priorCloses: { '20261229': 55_000 } },
        { code: '035720', name: '카카오', priorCloses: { '20261229': 31_800 } },
        { code: '229200', name: 'KODEX 코스닥150', kind: 'etf', priorCloses: { '20261229': 12_300 } },
        { code: '247540', name: '에코프로비엠', priorCloses: { '20261229': 111_000 } },
      ],
      '20261229',
    );

    // 장전(08:55:14 KST): 기보유 055550 1주(@87,700) + 105560 7주(@144,800) = 1,101,300원, 정산현금 8,836,548원 -> 총평가 9,937,848원
    h.mockState.cash = 8_836_548;
    h.mockState.settlementCash = 8_836_548;
    h.mockState.nextDayCash = 8_836_548;
    h.mockState.totalEquity = 9_937_848;
    h.mockState.positions = [
      {
        pdno: '055550',
        prdt_name: '신한지주',
        hldg_qty: '1',
        ord_psbl_qty: '1',
        pchs_avg_pric: '87000',
        prpr: '87700',
      },
      {
        pdno: '105560',
        prdt_name: 'KB금융',
        hldg_qty: '7',
        ord_psbl_qty: '7',
        pchs_avg_pric: '145900',
        prpr: '144800',
      },
    ];

    await h.autopilot.arm({ adoptExistingHoldings: ['055550', '105560'] });

    // 장중 매도 2건(전량 청산) + 신규 매수 4건 및 마감(15:40:06 KST) 잔고
    h.setNow(Date.parse('2026-12-30T15:40:06.953+09:00'));
    h.mockState.cash = 6_375_730;
    h.mockState.nextDayCash = 8_836_548;
    h.mockState.settlementCash = 1_510_922; // KIS VTS 실정산 비용 3,526원 차감 완료
    h.mockState.totalEquity = 10_018_312;
    h.mockState.positions = [
      {
        pdno: '034020',
        prdt_name: '두산에너빌리티',
        hldg_qty: '18',
        ord_psbl_qty: '18',
        pchs_avg_pric: '55314',
        prpr: '55800',
      },
      {
        pdno: '035720',
        prdt_name: '카카오',
        hldg_qty: '77',
        ord_psbl_qty: '77',
        pchs_avg_pric: '32086',
        prpr: '31600',
      },
      {
        pdno: '229200',
        prdt_name: 'KODEX 코스닥150',
        hldg_qty: '202',
        ord_psbl_qty: '202',
        pchs_avg_pric: '12350',
        prpr: '12595',
      },
      {
        pdno: '247540',
        prdt_name: '에코프로비엠',
        hldg_qty: '22',
        ord_psbl_qty: '22',
        pchs_avg_pric: '111595',
        prpr: '114800',
      },
    ];
    h.mockState.brokerOrders = [
      {
        odno: '0030001',
        ord_dt: '20261230',
        pdno: '055550',
        prdt_name: '신한지주',
        sll_buy_dvsn_cd: '01',
        ord_qty: '1',
        ord_unpr: '86600',
        tot_ccld_qty: '1',
        tot_ccld_amt: '86700',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '09125',
      },
      {
        odno: '0030002',
        ord_dt: '20261230',
        pdno: '105560',
        prdt_name: 'KB금융',
        sll_buy_dvsn_cd: '01',
        ord_qty: '7',
        ord_unpr: '143800',
        tot_ccld_qty: '7',
        tot_ccld_amt: '1007300',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '09125',
      },
      {
        odno: '0030003',
        ord_dt: '20261230',
        pdno: '229200',
        prdt_name: 'KODEX 코스닥150',
        sll_buy_dvsn_cd: '02',
        ord_qty: '202',
        ord_unpr: '12350',
        tot_ccld_qty: '202',
        tot_ccld_amt: '2494700',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '09125',
      },
      {
        odno: '0030004',
        ord_dt: '20261230',
        pdno: '247540',
        prdt_name: '에코프로비엠',
        sll_buy_dvsn_cd: '02',
        ord_qty: '22',
        ord_unpr: '111700',
        tot_ccld_qty: '22',
        tot_ccld_amt: '2455100',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '09125',
      },
      {
        odno: '0030005',
        ord_dt: '20261230',
        pdno: '035720',
        prdt_name: '카카오',
        sll_buy_dvsn_cd: '02',
        ord_qty: '77',
        ord_unpr: '32100',
        tot_ccld_qty: '77',
        tot_ccld_amt: '2470650',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '09125',
      },
      {
        odno: '0030006',
        ord_dt: '20261230',
        pdno: '034020',
        prdt_name: '두산에너빌리티',
        sll_buy_dvsn_cd: '02',
        ord_qty: '18',
        ord_unpr: '55400',
        tot_ccld_qty: '18',
        tot_ccld_amt: '995650',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '09125',
      },
    ];
    // 장중 전량 매도되어 잔고에서 소멸한 기보유 2종목의 당일 확정 원시 일봉 종가
    h.mockState.dailyBarsByCodeAndDate.set('055550:20261230', 86_200);
    h.mockState.dailyBarsByCodeAndDate.set('105560:20261230', 143_200);

    h.dailyPageCalls.length = 0;
    const closed = await h.autopilot.runPostCloseIfDue('2026-12-30');
    assert.ok(closed);
    assert.equal(closed.completeness, 'complete');
    assert.equal(closed.baselineEquity, 9_937_848);
    assert.equal(closed.closingEquity, 10_018_312);
    assert.equal(closed.estimatedCostWon, 3_618);

    // holdEquity = 8,836,548 + (1 × 86,200) + (7 × 143,200) = 9,925,148원
    assert.equal(closed.holdEquity, 9_925_148);
    // tradingContribution = 10,018,312 - 9,925,148 = +93,164원 (총 매매차익 +96,690원 - KIS 실정산 비용 3,526원; estimatedCostWon 3,618원 이중차감 금지)
    assert.equal(closed.tradingContribution, 93_164);

    // 전량 매도되어 마감 잔고에 없는 기보유 2종목만 raw('1') 단건 일봉 조회되어야 함
    assert.deepEqual(
      h.dailyPageCalls.map((c) => `${c.code}:${c.from}-${c.to}:${c.adj}`).sort(),
      ['055550:20261230-20261230:1', '105560:20261230-20261230:1'],
    );

    const snap = h.autopilot.snapshot();
    const parsedSnap = paperAutopilotSnapshotSchema.parse(snap);
    assert.equal(parsedSnap.dailyClose?.holdEquity, 9_925_148);
    assert.equal(parsedSnap.dailyClose?.tradingContribution, 93_164);
    const serialized = JSON.stringify(parsedSnap);
    assert.equal(serialized.includes('87654321'), false);
    assert.equal(serialized.includes('0030001'), false);
  } finally {
    h.cleanup();
  }
});

test('#572-2: 전액 현금 출발(기보유 0종목) 시 시세 조회 0회로 holdEquity === baselineEquity 및 tradingContribution === pnlAmount, 음수 정산금 스키마 허용', async (t) => {
  const preOpenMs = Date.parse('2026-12-17T08:50:00+09:00');
  const h = createIssue572Harness({ t, initialNowMs: preOpenMs });

  try {
    seedUniverseAndPriorBars(
      h.store,
      [{ code: '005930', name: '삼성전자', priorCloses: { '20261216': 70_000 } }],
      '20261216',
    );

    h.mockState.cash = 10_000_000;
    h.mockState.settlementCash = 10_000_000;
    h.mockState.totalEquity = 10_000_000;
    h.mockState.positions = [];
    await h.autopilot.arm();

    h.setNow(Date.parse('2026-12-17T15:42:00+09:00'));
    h.mockState.cash = 9_299_895;
    h.mockState.settlementCash = 9_299_895;
    h.mockState.totalEquity = 10_014_895; // 9,299,895 + 10 * 71,500
    h.mockState.positions = [
      {
        pdno: '005930',
        prdt_name: '삼성전자',
        hldg_qty: '10',
        ord_psbl_qty: '10',
        pchs_avg_pric: '70000',
        prpr: '71500',
      },
    ];
    h.mockState.brokerOrders = [
      {
        odno: '0017001',
        ord_dt: '20261217',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02',
        ord_qty: '10',
        ord_unpr: '70000',
        tot_ccld_qty: '10',
        tot_ccld_amt: '700000',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '09125',
      },
    ];

    h.dailyPageCalls.length = 0;
    const closed = await h.autopilot.runPostCloseIfDue('2026-12-17');
    assert.ok(closed);
    assert.equal(h.dailyPageCalls.length, 0);
    assert.equal(closed.holdEquity, 10_000_000);
    assert.equal(closed.tradingContribution, 14_895);
    assert.equal(closed.tradingContribution, closed.pnlAmount);

    // 음수 정산 차감으로 holdEquity가 음수인 극단 케이스도 strictObject 파싱을 통과해야 한다(.nonnegative() 미사용 검증)
    const negativeParsed = paperAutopilotDailyCloseSchema.parse({
      ...closed,
      holdEquity: -150,
      tradingContribution: 10_015_045,
    });
    assert.equal(negativeParsed.holdEquity, -150);
  } finally {
    h.cleanup();
  }
});

test('#572-3: 부분매도·신규진입·비자율 외부주문(foreign_order) 혼합 및 당일 무거래 보유(tradingContribution === 0) 항등식 검증', async (t) => {
  const preOpenMs = Date.parse('2026-12-18T08:45:00+09:00');
  const h = createIssue572Harness({ t, initialNowMs: preOpenMs });

  try {
    seedUniverseAndPriorBars(
      h.store,
      [
        { code: '005930', name: '삼성전자', priorCloses: { '20261217': 70_000 } },
        { code: '000660', name: 'SK하이닉스', priorCloses: { '20261217': 200_000 } },
      ],
      '20261217',
    );

    // 장전: 005930 10주(@70,000 = 700,000원, 비채택 수동 보유 포함) + 정산현금 9,300,000원 = 10,000,000원
    h.mockState.cash = 9_300_000;
    h.mockState.settlementCash = 9_300_000;
    h.mockState.totalEquity = 10_000_000;
    h.mockState.positions = [
      {
        pdno: '005930',
        prdt_name: '삼성전자',
        hldg_qty: '10',
        ord_psbl_qty: '10',
        pchs_avg_pric: '69000',
        prpr: '70000',
      },
    ];
    // adoptExistingHoldings 없이 무장(비관리 보유분 포함 계좌 전체 범위 검증)
    await h.autopilot.arm({ adoptExistingHoldings: [] });

    // 장중: 005930 4주 외부 수동 부분매도(@72,000 = +288,000원, 잔류 6주 종가 71,000원) + 000660 5주 신규매수(@200,000 = -1,000,000원, 종가 202,000원), 실정산 비용 750원
    h.setNow(Date.parse('2026-12-18T15:43:00+09:00'));
    const closingSettlement = 9_300_000 + 288_000 - 1_000_000 - 750; // 8,587,250
    const closingHoldingsVal = 6 * 71_000 + 5 * 202_000; // 426,000 + 1,010,000 = 1,436,000
    h.mockState.cash = closingSettlement;
    h.mockState.settlementCash = closingSettlement;
    h.mockState.totalEquity = closingSettlement + closingHoldingsVal; // 10,023,250
    h.mockState.positions = [
      {
        pdno: '005930',
        prdt_name: '삼성전자',
        hldg_qty: '6',
        ord_psbl_qty: '6',
        pchs_avg_pric: '69000',
        prpr: '71000',
      },
      {
        pdno: '000660',
        prdt_name: 'SK하이닉스',
        hldg_qty: '5',
        ord_psbl_qty: '5',
        pchs_avg_pric: '200000',
        prpr: '202000',
      },
    ];
    h.mockState.brokerOrders = [
      {
        odno: '0018001',
        ord_dt: '20261218',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '01',
        ord_qty: '4',
        ord_unpr: '72000',
        tot_ccld_qty: '4',
        tot_ccld_amt: '288000',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '09125',
      },
      {
        odno: '0018002',
        ord_dt: '20261218',
        pdno: '000660',
        prdt_name: 'SK하이닉스',
        sll_buy_dvsn_cd: '02',
        ord_qty: '5',
        ord_unpr: '200000',
        tot_ccld_qty: '5',
        tot_ccld_amt: '1000000',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '09125',
      },
    ];

    h.dailyPageCalls.length = 0;
    const closed = await h.autopilot.runPostCloseIfDue('2026-12-18');
    assert.ok(closed);
    // 잔류 수량(6주 > 0)이 마감 잔고에 있으므로 dailyPage 호출 0회
    assert.equal(h.dailyPageCalls.length, 0);
    // holdEquity = 9,300,000 + 10 * 71,000 = 10,010,000원
    assert.equal(closed.holdEquity, 10_010_000);
    // tradingContribution = 10,023,250 - 10,010,000 = +13,250원 (= 4*(72,000-71,000) + 5*(202,000-200,000) - 750 = 4,000 + 10,000 - 750)
    assert.equal(closed.tradingContribution, 13_250);
  } finally {
    h.cleanup();
  }

  // (B) 기보유 종목 보유 상태에서 당일 무거래(체결 0건) + 종가 변동(70,000 -> 72,500) 시 holdEquity === closingEquity 및 tradingContribution === 0 정확 일치
  const hNoTrade = createIssue572Harness({
    t,
    initialNowMs: Date.parse('2026-12-21T08:45:00+09:00'),
  });
  try {
    seedUniverseAndPriorBars(
      hNoTrade.store,
      [{ code: '005930', name: '삼성전자', priorCloses: { '20261218': 70_000 } }],
      '20261218',
    );
    hNoTrade.mockState.cash = 9_300_000;
    hNoTrade.mockState.settlementCash = 9_300_000;
    hNoTrade.mockState.totalEquity = 10_000_000; // 9,300,000 + 10 * 70,000
    hNoTrade.mockState.positions = [
      {
        pdno: '005930',
        prdt_name: '삼성전자',
        hldg_qty: '10',
        ord_psbl_qty: '10',
        pchs_avg_pric: '69000',
        prpr: '70000',
      },
    ];
    await hNoTrade.autopilot.arm({ adoptExistingHoldings: ['005930'] });

    hNoTrade.setNow(Date.parse('2026-12-21T15:43:00+09:00'));
    hNoTrade.mockState.cash = 9_300_000;
    hNoTrade.mockState.settlementCash = 9_300_000;
    hNoTrade.mockState.totalEquity = 10_025_000; // 9,300,000 + 10 * 72,500 (당일 거래 0건)
    hNoTrade.mockState.positions = [
      {
        pdno: '005930',
        prdt_name: '삼성전자',
        hldg_qty: '10',
        ord_psbl_qty: '10',
        pchs_avg_pric: '69000',
        prpr: '72500',
      },
    ];
    hNoTrade.mockState.brokerOrders = [];

    const noTradeClose = await hNoTrade.autopilot.runPostCloseIfDue('2026-12-21');
    assert.ok(noTradeClose);
    assert.equal(noTradeClose.pnlAmount, 25_000);
    assert.equal(noTradeClose.holdEquity, 10_025_000);
    assert.equal(noTradeClose.holdEquity, noTradeClose.closingEquity);
    assert.equal(noTradeClose.tradingContribution, 0);
  } finally {
    hNoTrade.cleanup();
  }
});

test('#572-4: 저장소 당일 확정 원시 일봉 우선 사용(1단계) vs 애프터마켓 임시창(after_market_provisional)·dailyPage 실패·종가 결측 시 Fail-Closed null 및 마감 저장 보존', async (t) => {
  // (A) 애프터마켓(16:05 KST >= close + 25m) 마감 시: 확정 일봉이 저장소에 있으면 성공, provisional만 있으면 null
  const preOpenMs = Date.parse('2026-12-22T08:50:00+09:00');
  const h = createIssue572Harness({ t, initialNowMs: preOpenMs });

  try {
    seedUniverseAndPriorBars(
      h.store,
      [{ code: '005930', name: '삼성전자', priorCloses: { '20261221': 70_000 } }],
      '20261221',
    );
    h.mockState.cash = 9_300_000;
    h.mockState.settlementCash = 9_300_000;
    h.mockState.totalEquity = 10_000_000;
    h.mockState.positions = [
      {
        pdno: '005930',
        prdt_name: '삼성전자',
        hldg_qty: '10',
        ord_psbl_qty: '10',
        pchs_avg_pric: '70000',
        prpr: '70000',
      },
    ];
    await h.autopilot.arm({ adoptExistingHoldings: ['005930'] });

    // 장중 전량 매도 후 16:05 KST(정규장 확정창 15:55 경과)에 마감 + provisional 일봉만 저장된 상태
    const provisionalRunId = '11111111-1111-4111-8111-111111111111';
    const provisionalRun: DailyRun = {
      id: provisionalRunId,
      code: '005930',
      from: '20261221',
      to: '20261222',
      adjustment: 'raw',
      triggerSource: 'manual_sync',
      captureWindow: 'after_market_provisional',
      source: 'kis-rest',
      exchange: 'KRX',
      endpoint: '/uapi/domestic-stock/v1/quotations/inquire-daily-itemchartprice',
      startedAt: '2026-12-22T07:02:00.000Z',
      captureDate: '20261222',
      nextDate: null,
      coverageComplete: true,
      status: {
        environment: 'kis-paper',
        source: 'kis-rest',
        phase: 'ready',
        observedAt: '2026-12-22T07:02:05.000Z',
        lastSuccessAt: '2026-12-22T07:02:05.000Z',
        staleAfterMs: 60_000,
        complete: true,
        error: null,
        pages: 1,
      },
      quality: {
        state: 'passed',
        missingDates: [],
        unexpectedDates: [],
        candidateMissingDates: [],
        duplicates: 0,
        emptyWindows: [],
      },
    };
    h.store.saveDaily(provisionalRun, [
      {
        code: '005930',
        date: '20261222',
        open: 70_000,
        high: 72_000,
        low: 69_500,
        close: 71_900,
        volume: 900_000,
        adjustment: 'raw',
        source: 'kis-rest',
        collectedAt: '2026-12-22T07:02:05.000Z',
      },
    ]);

    h.setNow(Date.parse('2026-12-22T16:05:00+09:00'));
    h.mockState.cash = 10_008_000;
    h.mockState.settlementCash = 10_008_000;
    h.mockState.totalEquity = 10_008_000;
    h.mockState.positions = [];
    h.mockState.brokerOrders = [
      {
        odno: '0022001',
        ord_dt: '20261222',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '01',
        ord_qty: '10',
        ord_unpr: '71000',
        tot_ccld_qty: '10',
        tot_ccld_amt: '710000',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '09125',
      },
    ];
    h.mockState.dailyBarsByCodeAndDate.set('005930:20261222', 71_900);

    h.dailyPageCalls.length = 0;
    const closedProvisional = await h.autopilot.runPostCloseIfDue('2026-12-22');
    assert.ok(closedProvisional);
    assert.equal(h.dailyPageCalls.length, 0, '애프터마켓 임시창에서는 dailyPage를 호출하면 안 된다');
    assert.equal(closedProvisional.holdEquity, null);
    assert.equal(closedProvisional.tradingContribution, null);
  } finally {
    h.cleanup();
  }

  // (B) 저장소에 regular_post_close 확정 일봉이 이미 존재하면 16:05 KST에도 네트워크 호출 없이 1단계 확정 일봉으로 산출
  const h2 = createIssue572Harness({ t, initialNowMs: Date.parse('2026-12-23T08:50:00+09:00') });
  try {
    seedUniverseAndPriorBars(
      h2.store,
      [{ code: '005930', name: '삼성전자', priorCloses: { '20261222': 70_000 } }],
      '20261222',
    );
    h2.mockState.cash = 9_300_000;
    h2.mockState.settlementCash = 9_300_000;
    h2.mockState.totalEquity = 10_000_000;
    h2.mockState.positions = [
      {
        pdno: '005930',
        prdt_name: '삼성전자',
        hldg_qty: '10',
        ord_psbl_qty: '10',
        pchs_avg_pric: '70000',
        prpr: '70000',
      },
    ];
    await h2.autopilot.arm({ adoptExistingHoldings: ['005930'] });

    const confirmedRun: DailyRun = {
      id: '22222222-2222-4222-8222-222222222222',
      code: '005930',
      from: '20261222',
      to: '20261223',
      adjustment: 'raw',
      triggerSource: 'post_close_sync',
      captureWindow: 'regular_post_close',
      source: 'kis-rest',
      exchange: 'KRX',
      endpoint: '/uapi/domestic-stock/v1/quotations/inquire-daily-itemchartprice',
      startedAt: '2026-12-23T06:41:00.000Z',
      captureDate: '20261223',
      nextDate: null,
      coverageComplete: true,
      status: {
        environment: 'kis-paper',
        source: 'kis-rest',
        phase: 'ready',
        observedAt: '2026-12-23T06:41:05.000Z',
        lastSuccessAt: '2026-12-23T06:41:05.000Z',
        staleAfterMs: 60_000,
        complete: true,
        error: null,
        pages: 1,
      },
      quality: {
        state: 'passed',
        missingDates: [],
        unexpectedDates: [],
        candidateMissingDates: [],
        duplicates: 0,
        emptyWindows: [],
      },
    };
    h2.store.saveDaily(confirmedRun, [
      {
        code: '005930',
        date: '20261222',
        open: 69_800,
        high: 70_500,
        low: 69_500,
        close: 70_000,
        volume: 800_000,
        adjustment: 'raw',
        source: 'kis-rest',
        collectedAt: '2026-12-23T06:41:05.000Z',
      },
      {
        code: '005930',
        date: '20261223',
        open: 70_100,
        high: 71_500,
        low: 70_000,
        close: 71_200,
        volume: 850_000,
        adjustment: 'raw',
        source: 'kis-rest',
        collectedAt: '2026-12-23T06:41:05.000Z',
      },
    ]);

    h2.setNow(Date.parse('2026-12-23T16:05:00+09:00'));
    h2.mockState.cash = 10_008_000;
    h2.mockState.settlementCash = 10_008_000;
    h2.mockState.totalEquity = 10_008_000;
    h2.mockState.positions = [];
    h2.mockState.brokerOrders = [
      {
        odno: '0023001',
        ord_dt: '20261223',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '01',
        ord_qty: '10',
        ord_unpr: '71000',
        tot_ccld_qty: '10',
        tot_ccld_amt: '710000',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '09125',
      },
    ];

    h2.dailyPageCalls.length = 0;
    const closedFromStore = await h2.autopilot.runPostCloseIfDue('2026-12-23');
    assert.ok(closedFromStore);
    assert.equal(h2.dailyPageCalls.length, 0);
    assert.equal(closedFromStore.holdEquity, 9_300_000 + 10 * 71_200); // 10,012,000
    assert.equal(closedFromStore.tradingContribution, 10_008_000 - 10_012_000); // -4,000
  } finally {
    h2.cleanup();
  }

  // (C) 정규장 확정창(15:42 KST)에서 dailyPage 503 실패 시 마감 저장은 성공하되 holdEquity·tradingContribution 모두 null
  const h3 = createIssue572Harness({ t, initialNowMs: Date.parse('2026-12-24T08:50:00+09:00') });
  try {
    seedUniverseAndPriorBars(
      h3.store,
      [{ code: '005930', name: '삼성전자', priorCloses: { '20261223': 71_200 } }],
      '20261223',
    );
    h3.mockState.cash = 9_288_000;
    h3.mockState.settlementCash = 9_288_000;
    h3.mockState.totalEquity = 10_000_000;
    h3.mockState.positions = [
      {
        pdno: '005930',
        prdt_name: '삼성전자',
        hldg_qty: '10',
        ord_psbl_qty: '10',
        pchs_avg_pric: '71200',
        prpr: '71200',
      },
    ];
    await h3.autopilot.arm({ adoptExistingHoldings: ['005930'] });

    h3.setNow(Date.parse('2026-12-24T15:42:00+09:00'));
    h3.mockState.cash = 10_005_000;
    h3.mockState.settlementCash = 10_005_000;
    h3.mockState.totalEquity = 10_005_000;
    h3.mockState.positions = [];
    h3.mockState.brokerOrders = [
      {
        odno: '0024001',
        ord_dt: '20261224',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '01',
        ord_qty: '10',
        ord_unpr: '71800',
        tot_ccld_qty: '10',
        tot_ccld_amt: '718000',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '09125',
      },
    ];
    h3.mockState.failDailyPageCodes.add('005930');

    const closedOnFetchErr = await h3.autopilot.runPostCloseIfDue('2026-12-24');
    assert.ok(closedOnFetchErr, 'dailyPage 실패 시에도 장후 마감 레코드 저장은 절대 실패하면 안 된다');
    assert.equal(closedOnFetchErr.completeness, 'complete');
    assert.equal(closedOnFetchErr.holdEquity, null);
    assert.equal(closedOnFetchErr.tradingContribution, null);
  } finally {
    h3.cleanup();
  }
});

test('#572-5: 인메모리 스냅샷 소실(프로세스 재기동) 후 2순위 직전 영업일 확정 일봉 역산 폴백 및 |implied - prior| > 1 / baselineUnverified / 모순 Fail-Closed 검증', async (t) => {
  const preOpenMs = Date.parse('2026-12-29T08:50:00+09:00');
  const h = createIssue572Harness({ t, initialNowMs: preOpenMs });

  try {
    seedUniverseAndPriorBars(
      h.store,
      [{ code: '105560', name: 'KB금융', priorCloses: { '20261228': 144_000 } }],
      '20261228',
    );
    const account = h.kis.accountFingerprint();

    // 직전 영업일(2026-12-28) complete dailyClose 저장 (closingSettlementCash = 8,560,000, 105560 10주 @144,000 -> closingEquity = 10,000,000)
    h.store.saveAutopilotDailyClose(
      account,
      '2026-12-28',
      {
        day: '2026-12-28',
        completedAt: '2026-12-28T06:41:00.000Z',
        completeness: 'complete',
        completenessNote: null,
        baselineUnverified: false,
        baselineEquity: 9_950_000,
        closingEquity: 10_000_000,
        closingCash: 8_560_000,
        closingSettlementCash: 8_560_000,
        closingNextDayCash: 8_560_000,
        estimatedCostWon: 0,
        pnlAmount: 50_000,
        pnlPct: 0.5025,
        ordersCount: 0,
        filledBuyCount: 0,
        filledSellCount: 0,
        carriedPositions: [
          { code: '105560', qty: 10, highestPrice: 145_000, effectiveStopPrice: 138_000 },
        ],
        syncTriggered: true,
        syncStatus: 'succeeded',
        journalId: null,
      },
      '2026-12-28T06:41:00.000Z',
    );

    // 장중(10:30 KST) 프로세스 기동·무장 시뮬레이션 (인메모리 preOpenVerified 스냅샷 부재, 직전 complete 마감으로 baselineEquity = 10,000,000 검증)
    h.setNow(Date.parse('2026-12-29T10:30:00+09:00'));
    h.mockState.cash = 8_560_000;
    h.mockState.settlementCash = 8_560_000;
    h.mockState.totalEquity = 10_010_000;
    h.mockState.positions = [
      {
        pdno: '105560',
        prdt_name: 'KB금융',
        hldg_qty: '10',
        ord_psbl_qty: '10',
        pchs_avg_pric: '144000',
        prpr: '145000',
      },
    ];
    await h.autopilot.arm({ adoptExistingHoldings: ['105560'] });

    // 장후(15:42 KST): 105560 10주 전량 매도(@146,000 = 1,460,000원, 실정산 비용 3,140원 -> settlementCash = 10,016,860), 당일 종가 144,800원
    h.setNow(Date.parse('2026-12-29T15:42:00+09:00'));
    h.mockState.cash = 10_016_860;
    h.mockState.settlementCash = 10_016_860;
    h.mockState.totalEquity = 10_016_860;
    h.mockState.positions = [];
    h.mockState.brokerOrders = [
      {
        odno: '0029001',
        ord_dt: '20261229',
        pdno: '105560',
        prdt_name: 'KB금융',
        sll_buy_dvsn_cd: '01',
        ord_qty: '10',
        ord_unpr: '146000',
        tot_ccld_qty: '10',
        tot_ccld_amt: '1460000',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '09125',
      },
    ];
    h.mockState.dailyBarsByCodeAndDate.set('105560:20261229', 144_800);

    const closedFallback = await h.autopilot.runPostCloseIfDue('2026-12-29');
    assert.ok(closedFallback);
    // impliedOpeningSettlementCash = 10,000,000 - 10 * 144,000 = 8,560,000 (|8,560,000 - 8,560,000| <= 1 통과)
    // holdEquity = 8,560,000 + 10 * 144,800 = 10,008,000
    assert.equal(closedFallback.holdEquity, 10_008_000);
    assert.equal(closedFallback.tradingContribution, 10_016_860 - 10_008_000); // +8,860
  } finally {
    h.cleanup();
  }

  // 순수 헬퍼 단위 검증: 공통 선행 게이트 및 수량 모순·정산금 불일치 시 Fail-Closed null
  const baseOrder: BrokerOrder = {
    brokerId: '1001',
    organization: '09125',
    date: '20261230',
    code: '105560',
    name: 'KB금융',
    side: 'sell',
    qty: 10,
    price: 145_000,
    filled: 10,
    remaining: 0,
    cancelled: false,
  };

  // (a) baselineUnverified === true -> null
  assert.deepEqual(
    await computeDailyCloseHoldBenchmark({
      day: '2026-12-30',
      nowMs: Date.parse('2026-12-30T15:42:00+09:00'),
      baselineUnverified: true,
      preOpenVerified: false,
      baselineEquity: 10_000_000,
      closingEquity: 10_010_000,
      balance: { cash: 10_010_000, totalEquity: 10_010_000, positions: [] },
      balanceConfirmed: true,
      rangeQueryFailed: false,
      todayAccountBrokerOrders: [],
      hasUnresolvedLocalOrders: false,
      preOpenSnapshot: null,
      signalBook: null,
      priorCompleteDailyClose: null,
      priorConfirmedCloseByCode: new Map(),
      sameDayConfirmedCloseByCode: new Map(),
      fetchSameDayRawBarClose: async () => 145_000,
    }),
    { holdEquity: null, tradingContribution: null },
  );

  // (b) q_open < 0 (마감 보유 0주인데 당일 매수 5주 기록, 매도 0주 -> q_open = -5 모순) -> null
  assert.deepEqual(
    await computeDailyCloseHoldBenchmark({
      day: '2026-12-30',
      nowMs: Date.parse('2026-12-30T15:42:00+09:00'),
      baselineUnverified: false,
      preOpenVerified: true,
      baselineEquity: 10_000_000,
      closingEquity: 10_010_000,
      balance: { cash: 10_010_000, totalEquity: 10_010_000, positions: [] },
      balanceConfirmed: true,
      rangeQueryFailed: false,
      todayAccountBrokerOrders: [{ ...baseOrder, side: 'buy', qty: 5, filled: 5 }],
      hasUnresolvedLocalOrders: false,
      preOpenSnapshot: null,
      signalBook: null,
      priorCompleteDailyClose: null,
      priorConfirmedCloseByCode: new Map(),
      sameDayConfirmedCloseByCode: new Map(),
      fetchSameDayRawBarClose: async () => 145_000,
    }),
    { holdEquity: null, tradingContribution: null },
  );

  // (c) 2순위 폴백에서 |impliedOpeningSettlementCash - prior.closingSettlementCash| > 1 -> null
  assert.deepEqual(
    await computeDailyCloseHoldBenchmark({
      day: '2026-12-30',
      nowMs: Date.parse('2026-12-30T15:42:00+09:00'),
      baselineUnverified: false,
      preOpenVerified: false,
      baselineEquity: 10_000_000,
      closingEquity: 10_010_000,
      balance: { cash: 10_010_000, totalEquity: 10_010_000, positions: [] },
      balanceConfirmed: true,
      rangeQueryFailed: false,
      todayAccountBrokerOrders: [baseOrder],
      hasUnresolvedLocalOrders: false,
      preOpenSnapshot: null,
      signalBook: null,
      priorCompleteDailyClose: {
        day: '2026-12-29',
        completedAt: '2026-12-29T06:41:00.000Z',
        completeness: 'complete',
        completenessNote: null,
        baselineEquity: 9_900_000,
        closingEquity: 10_000_000,
        closingCash: 8_550_000,
        closingSettlementCash: 8_550_000, // implied = 10,000,000 - 10*144,000 = 8,560,000 (차이 10,000 > 1)
        pnlAmount: 100_000,
        pnlPct: 1,
        ordersCount: 0,
        filledBuyCount: 0,
        filledSellCount: 0,
        carriedPositions: [],
        syncTriggered: false,
        syncStatus: 'skipped',
        journalId: null,
      },
      priorConfirmedCloseByCode: new Map([['105560', 144_000]]),
      sameDayConfirmedCloseByCode: new Map([['105560', 145_000]]),
      fetchSameDayRawBarClose: async () => 145_000,
    }),
    { holdEquity: null, tradingContribution: null },
  );

  // (d) 미해결 로컬 주문(unknown/sending) · rangeQueryFailed · quantityInconsistent 각각 개별 Fail-Closed null 검증
  const validPreOpenSnapForGate = {
    preOpenVerified: true,
    heldByCode: new Map<string, number>(),
    armBuyFilledByCode: new Map<string, number>(),
    armSellFilledByCode: new Map<string, number>(),
    openingSettlementCash: 10_000_000,
    openingTotalEquity: 10_000_000,
  };
  assert.deepEqual(
    await computeDailyCloseHoldBenchmark({
      day: '2026-12-30',
      nowMs: Date.parse('2026-12-30T15:42:00+09:00'),
      baselineUnverified: false,
      preOpenVerified: true,
      baselineEquity: 10_000_000,
      closingEquity: 10_000_000,
      balance: { cash: 10_000_000, totalEquity: 10_000_000, positions: [] },
      balanceConfirmed: true,
      rangeQueryFailed: false,
      todayAccountBrokerOrders: [],
      hasUnresolvedLocalOrders: true,
      preOpenSnapshot: validPreOpenSnapForGate,
      signalBook: null,
      priorCompleteDailyClose: null,
      priorConfirmedCloseByCode: new Map(),
      sameDayConfirmedCloseByCode: new Map(),
      fetchSameDayRawBarClose: async () => null,
    }),
    { holdEquity: null, tradingContribution: null },
  );
  assert.deepEqual(
    await computeDailyCloseHoldBenchmark({
      day: '2026-12-30',
      nowMs: Date.parse('2026-12-30T15:42:00+09:00'),
      baselineUnverified: false,
      preOpenVerified: true,
      baselineEquity: 10_000_000,
      closingEquity: 10_000_000,
      balance: { cash: 10_000_000, totalEquity: 10_000_000, positions: [] },
      balanceConfirmed: true,
      rangeQueryFailed: true,
      todayAccountBrokerOrders: [],
      hasUnresolvedLocalOrders: false,
      preOpenSnapshot: validPreOpenSnapForGate,
      signalBook: null,
      priorCompleteDailyClose: null,
      priorConfirmedCloseByCode: new Map(),
      sameDayConfirmedCloseByCode: new Map(),
      fetchSameDayRawBarClose: async () => null,
    }),
    { holdEquity: null, tradingContribution: null },
  );
  assert.deepEqual(
    await computeDailyCloseHoldBenchmark({
      day: '2026-12-30',
      nowMs: Date.parse('2026-12-30T15:42:00+09:00'),
      baselineUnverified: false,
      preOpenVerified: true,
      baselineEquity: 10_000_000,
      closingEquity: 10_000_000,
      balance: { cash: 10_000_000, totalEquity: 10_000_000, positions: [] },
      balanceConfirmed: true,
      rangeQueryFailed: false,
      todayAccountBrokerOrders: [
        { ...baseOrder, filled: 2, remaining: 3, qty: 4, quantityInconsistent: true },
      ],
      hasUnresolvedLocalOrders: false,
      preOpenSnapshot: validPreOpenSnapForGate,
      signalBook: null,
      priorCompleteDailyClose: null,
      priorConfirmedCloseByCode: new Map(),
      sameDayConfirmedCloseByCode: new Map(),
      fetchSameDayRawBarClose: async () => null,
    }),
    { holdEquity: null, tradingContribution: null },
  );
});

test('#572-6: 구 저장 레코드 하위호환 · updateAutopilotDailyCloseSync 보존 · 구 바이너리 DAILY_CLOSE_ALLOWED_TOP_KEYS 롤백 투영 호환', async (t) => {
  const h = createIssue572Harness({
    t,
    initialNowMs: Date.parse('2026-12-30T08:50:00+09:00'),
  });

  try {
    seedUniverseAndPriorBars(h.store, [], '20261229');
    const account = h.kis.accountFingerprint();

    h.mockState.cash = 10_000_000;
    h.mockState.settlementCash = 10_000_000;
    h.mockState.totalEquity = 10_000_000;
    h.mockState.positions = [];
    await h.autopilot.arm();

    h.setNow(Date.parse('2026-12-30T15:42:00+09:00'));
    const closed = await h.autopilot.runPostCloseIfDue('2026-12-30');
    assert.ok(closed);
    assert.equal(closed.holdEquity, 10_000_000);
    assert.equal(closed.tradingContribution, 0);

    // sync 상태 갱신 후에도 holdEquity · tradingContribution이 무손실 보존되어야 함
    const updatedSync = h.store.updateAutopilotDailyCloseSync({
      account,
      day: '2026-12-30',
      syncTriggered: true,
      syncStatus: 'succeeded',
      syncRunId: 'run-572-sync',
      syncCompletedAt: '2026-12-30T06:43:00.000Z',
      syncReasonCode: null,
    });
    assert.ok(updatedSync);
    assert.equal(updatedSync.holdEquity, 10_000_000);
    assert.equal(updatedSync.tradingContribution, 0);

    // 구 레코드(holdEquity · tradingContribution 키 부재) 삽입 및 읽기·갱신 하위호환 확인
    const rawDb = new DatabaseSync(h.dbPath);
    try {
      const legacyBody = {
        day: '2026-12-29',
        completedAt: '2026-12-29T06:41:00.000Z',
        completeness: 'complete',
        completenessNote: null,
        baselineEquity: 9_900_000,
        closingEquity: 9_950_000,
        closingCash: 9_950_000,
        closingSettlementCash: 9_950_000,
        closingNextDayCash: 9_950_000,
        estimatedCostWon: 0,
        pnlAmount: 50_000,
        pnlPct: 0.505,
        ordersCount: 0,
        filledBuyCount: 0,
        filledSellCount: 0,
        carriedPositions: [],
        syncTriggered: false,
        syncStatus: 'skipped',
        journalId: null,
      };
      rawDb
        .prepare(
          'INSERT INTO autopilot_daily_close (account, day, body, created_at) VALUES (?, ?, ?, ?)',
        )
        .run(account, '2026-12-29', JSON.stringify(legacyBody), '2026-12-29T06:41:00.000Z');

      const newRow = rawDb
        .prepare('SELECT body FROM autopilot_daily_close WHERE account = ? AND day = ?')
        .get(account, '2026-12-30') as { body: string } | undefined;
      assert.ok(newRow);
      const parsedNewRaw = JSON.parse(newRow.body) as Record<string, unknown>;
      assert.equal(parsedNewRaw.holdEquity, 10_000_000);
      assert.equal(parsedNewRaw.tradingContribution, 0);

      // #572 이전 구 바이너리 strictObject 롤백 시뮬레이션
      const pre572StrictSchema = z.strictObject(
        Object.fromEntries(
          Object.entries(paperAutopilotDailyCloseSchema.shape).filter(
            ([k]) => k !== 'holdEquity' && k !== 'tradingContribution',
          ),
        ) as Omit<
          typeof paperAutopilotDailyCloseSchema.shape,
          'holdEquity' | 'tradingContribution'
        >,
      );
      const pre572AllowedKeys = new Set(Object.keys(pre572StrictSchema.shape));
      const projected = Object.fromEntries(
        Object.entries(parsedNewRaw).filter(([k]) => pre572AllowedKeys.has(k)),
      );
      assert.equal(pre572StrictSchema.safeParse(projected).success, true);
    } finally {
      rawDb.close();
    }

    const loadedLegacy = h.store.autopilotDailyClose(account, '2026-12-29');
    assert.ok(loadedLegacy);
    assert.equal(loadedLegacy.holdEquity, undefined);
    assert.equal(loadedLegacy.tradingContribution, undefined);
  } finally {
    h.cleanup();
  }
});

test('#572-7: 독립 리뷰 보강 — preOpenSnapshot·baselineEquity 괴리 시 Tier 2 우회 차단(Major 1), 원장 모순(Minor 1), next_day_confirmed 실시간 prpr 배제·콜백 예외 격리(Minor 2), 입력 방어(Nit 1)', async () => {
  const priorComplete = {
    day: '2026-12-29',
    completedAt: '2026-12-29T06:41:00.000Z',
    completeness: 'complete' as const,
    completenessNote: null,
    baselineEquity: 9_950_000,
    closingEquity: 10_000_000,
    closingCash: 8_560_000,
    closingSettlementCash: 8_560_000,
    pnlAmount: 50_000,
    pnlPct: 0.5025,
    ordersCount: 0,
    filledBuyCount: 0,
    filledSellCount: 0,
    carriedPositions: [
      { code: '105560', qty: 10, highestPrice: 145_000, effectiveStopPrice: 138_000 },
    ],
    syncTriggered: false,
    syncStatus: 'skipped',
    journalId: null,
  };

  // [Major 1-A] 장전 실관측 스냅샷(openingTotalEquity=9,900,000)이 보수 상향 baselineEquity(10,000,000)와 다를 때 Tier 2 우회 없이 즉시 null 반환
  assert.deepEqual(
    await computeDailyCloseHoldBenchmark({
      day: '2026-12-30',
      nowMs: Date.parse('2026-12-30T15:42:00+09:00'),
      baselineUnverified: false,
      preOpenVerified: true,
      baselineEquity: 10_000_000,
      closingEquity: 9_900_000,
      balance: {
        cash: 8_460_000,
        settlementCash: 8_460_000,
        totalEquity: 9_900_000,
        positions: [
          { code: '105560', name: 'KB금융', qty: 10, sellable: 10, average: 144_000, price: 144_000 },
        ],
      },
      balanceConfirmed: true,
      rangeQueryFailed: false,
      todayAccountBrokerOrders: [],
      hasUnresolvedLocalOrders: false,
      preOpenSnapshot: {
        preOpenVerified: true,
        heldByCode: new Map([['105560', 10]]),
        armBuyFilledByCode: new Map(),
        armSellFilledByCode: new Map(),
        openingSettlementCash: 8_460_000,
        openingTotalEquity: 9_900_000,
      },
      signalBook: null,
      priorCompleteDailyClose: priorComplete,
      priorConfirmedCloseByCode: new Map([['105560', 144_000]]),
      sameDayConfirmedCloseByCode: new Map(),
      fetchSameDayRawBarClose: async () => 144_000,
    }),
    { holdEquity: null, tradingContribution: null },
  );

  // [Major 1-B] 무보유(openingHoldings.length === 0) 중도가동(preOpenVerified=false) + 직전 complete 마감 부재 시 Step 4와 동일하게 null 반환
  assert.deepEqual(
    await computeDailyCloseHoldBenchmark({
      day: '2026-12-30',
      nowMs: Date.parse('2026-12-30T15:42:00+09:00'),
      baselineUnverified: false,
      preOpenVerified: false,
      baselineEquity: 10_000_000,
      closingEquity: 10_000_000,
      balance: { cash: 10_000_000, totalEquity: 10_000_000, positions: [] },
      balanceConfirmed: true,
      rangeQueryFailed: false,
      todayAccountBrokerOrders: [],
      hasUnresolvedLocalOrders: false,
      preOpenSnapshot: null,
      signalBook: null,
      priorCompleteDailyClose: null,
      priorConfirmedCloseByCode: new Map(),
      sameDayConfirmedCloseByCode: new Map(),
      fetchSameDayRawBarClose: async () => null,
    }),
    { holdEquity: null, tradingContribution: null },
  );

  // [Minor 1] 체결·소유자 원장 모순 플래그(hasLedgerContradiction === true) 활성 시 Fail-Closed null
  assert.deepEqual(
    await computeDailyCloseHoldBenchmark({
      day: '2026-12-30',
      nowMs: Date.parse('2026-12-30T15:42:00+09:00'),
      baselineUnverified: false,
      preOpenVerified: true,
      baselineEquity: 10_000_000,
      closingEquity: 10_000_000,
      balance: { cash: 10_000_000, totalEquity: 10_000_000, positions: [] },
      balanceConfirmed: true,
      rangeQueryFailed: false,
      todayAccountBrokerOrders: [],
      hasUnresolvedLocalOrders: false,
      hasLedgerContradiction: true,
      preOpenSnapshot: null,
      signalBook: null,
      priorCompleteDailyClose: null,
      priorConfirmedCloseByCode: new Map(),
      sameDayConfirmedCloseByCode: new Map(),
      fetchSameDayRawBarClose: async () => null,
    }),
    { holdEquity: null, tradingContribution: null },
  );

  // [Minor 2-A] 익일 확정창(next_day_confirmed, D+1 10:00 KST)에서는 qClose > 0이어도 실시간 잔고 prpr(150,000) 대신 대상일 원시 일봉(144,800)을 조회한다
  let nextDayFetchedCodes: string[] = [];
  const nextDayRes = await computeDailyCloseHoldBenchmark({
    day: '2026-12-30',
    nowMs: Date.parse('2026-12-31T10:00:00+09:00'),
    baselineUnverified: false,
    preOpenVerified: true,
    baselineEquity: 10_000_000,
    closingEquity: 10_008_000,
    balance: {
      cash: 8_560_000,
      settlementCash: 8_560_000,
      totalEquity: 10_060_000,
      positions: [
        { code: '105560', name: 'KB금융', qty: 10, sellable: 10, average: 144_000, price: 150_000 },
      ],
    },
    balanceConfirmed: true,
    rangeQueryFailed: false,
    todayAccountBrokerOrders: [],
    hasUnresolvedLocalOrders: false,
    preOpenSnapshot: {
      preOpenVerified: true,
      heldByCode: new Map([['105560', 10]]),
      armBuyFilledByCode: new Map(),
      armSellFilledByCode: new Map(),
      openingSettlementCash: 8_560_000,
      openingTotalEquity: 10_000_000,
    },
    signalBook: null,
    priorCompleteDailyClose: null,
    priorConfirmedCloseByCode: new Map(),
    sameDayConfirmedCloseByCode: new Map(),
    fetchSameDayRawBarClose: async (code) => {
      nextDayFetchedCodes.push(code);
      return 144_800;
    },
  });
  assert.deepEqual(nextDayFetchedCodes, ['105560']);
  assert.deepEqual(nextDayRes, {
    holdEquity: 8_560_000 + 10 * 144_800,
    tradingContribution: 0,
  });

  // [Minor 2-B] fetchSameDayRawBarClose 콜백이 직접 예외를 던져도 전파 없이 { holdEquity: null, tradingContribution: null } 반환
  assert.deepEqual(
    await computeDailyCloseHoldBenchmark({
      day: '2026-12-30',
      nowMs: Date.parse('2026-12-30T15:42:00+09:00'),
      baselineUnverified: false,
      preOpenVerified: true,
      baselineEquity: 10_000_000,
      closingEquity: 10_010_000,
      balance: { cash: 10_010_000, totalEquity: 10_010_000, positions: [] },
      balanceConfirmed: true,
      rangeQueryFailed: false,
      todayAccountBrokerOrders: [
        {
          brokerId: '1002',
          organization: '09125',
          date: '20261230',
          code: '105560',
          name: 'KB금융',
          side: 'sell',
          qty: 10,
          price: 145_000,
          filled: 10,
          remaining: 0,
          cancelled: false,
        },
      ],
      hasUnresolvedLocalOrders: false,
      preOpenSnapshot: {
        preOpenVerified: true,
        heldByCode: new Map([['105560', 10]]),
        armBuyFilledByCode: new Map(),
        armSellFilledByCode: new Map(),
        openingSettlementCash: 8_560_000,
        openingTotalEquity: 10_000_000,
      },
      signalBook: null,
      priorCompleteDailyClose: null,
      priorConfirmedCloseByCode: new Map(),
      sameDayConfirmedCloseByCode: new Map(),
      fetchSameDayRawBarClose: async () => {
        throw new Error('direct callback failure');
      },
    }),
    { holdEquity: null, tradingContribution: null },
  );

  // [Nit 1] 타 거래일 주문(row.date !== dayCompact) 또는 공백 brokerId 유입 시 즉시 null 반환
  assert.deepEqual(
    await computeDailyCloseHoldBenchmark({
      day: '2026-12-30',
      nowMs: Date.parse('2026-12-30T15:42:00+09:00'),
      baselineUnverified: false,
      preOpenVerified: true,
      baselineEquity: 10_000_000,
      closingEquity: 10_000_000,
      balance: { cash: 10_000_000, totalEquity: 10_000_000, positions: [] },
      balanceConfirmed: true,
      rangeQueryFailed: false,
      todayAccountBrokerOrders: [
        {
          brokerId: '   ',
          organization: '09125',
          date: '20261230',
          code: '105560',
          name: 'KB금융',
          side: 'buy',
          qty: 1,
          price: 145_000,
          filled: 0,
          remaining: 0,
          cancelled: true,
        },
      ],
      hasUnresolvedLocalOrders: false,
      preOpenSnapshot: {
        preOpenVerified: true,
        heldByCode: new Map(),
        armBuyFilledByCode: new Map(),
        armSellFilledByCode: new Map(),
        openingSettlementCash: 10_000_000,
        openingTotalEquity: 10_000_000,
      },
      signalBook: null,
      priorCompleteDailyClose: null,
      priorConfirmedCloseByCode: new Map(),
      sameDayConfirmedCloseByCode: new Map(),
      fetchSameDayRawBarClose: async () => null,
    }),
    { holdEquity: null, tradingContribution: null },
  );
});

test('#572-8: PR #573 1R 감사 보완 — 장중 재기동(preOpenVerified=true && preOpenSnapshot=null) Fail-Closed 강제, 당일 아카이브 선필터링·hasUnreflectedLocalFill, 종가 conflict·시간창 경계·비정상 row.qty 방어', async (t) => {
  const validPreOpenHeld10 = {
    day: '2026-12-29',
    completedAt: '2026-12-29T06:41:00.000Z',
    completeness: 'complete' as const,
    completenessNote: null,
    baselineEquity: 9_950_000,
    closingEquity: 10_000_000,
    closingCash: 8_560_000,
    closingSettlementCash: 8_560_000,
    pnlAmount: 50_000,
    pnlPct: 0.5025,
    ordersCount: 0,
    filledBuyCount: 0,
    filledSellCount: 0,
    carriedPositions: [
      { code: '105560', qty: 10, highestPrice: 145_000, effectiveStopPrice: 138_000 },
    ],
    syncTriggered: false,
    syncStatus: 'skipped',
    journalId: null,
  };

  // 1) [Major-1] 재기동(preOpenVerified=true, preOpenSnapshot=null) + priorCompleteDailyClose === null -> 보유 유무와 무관하게 null
  assert.deepEqual(
    await computeDailyCloseHoldBenchmark({
      day: '2026-12-30',
      nowMs: Date.parse('2026-12-30T15:42:00+09:00'),
      baselineUnverified: false,
      preOpenVerified: true,
      baselineEquity: 10_000_000,
      closingEquity: 10_010_000,
      balance: {
        cash: 8_560_000,
        settlementCash: 8_560_000,
        totalEquity: 10_010_000,
        positions: [
          { code: '105560', name: 'KB금융', qty: 10, sellable: 10, average: 144_000, price: 145_000 },
        ],
      },
      balanceConfirmed: true,
      rangeQueryFailed: false,
      todayAccountBrokerOrders: [],
      hasUnresolvedLocalOrders: false,
      preOpenSnapshot: null,
      signalBook: null,
      priorCompleteDailyClose: null,
      priorConfirmedCloseByCode: new Map([['105560', 144_000]]),
      sameDayConfirmedCloseByCode: new Map(),
      fetchSameDayRawBarClose: async () => 145_000,
    }),
    { holdEquity: null, tradingContribution: null },
  );
  assert.deepEqual(
    await computeDailyCloseHoldBenchmark({
      day: '2026-12-30',
      nowMs: Date.parse('2026-12-30T15:42:00+09:00'),
      baselineUnverified: false,
      preOpenVerified: true,
      baselineEquity: 10_000_000,
      closingEquity: 10_000_000,
      balance: { cash: 10_000_000, settlementCash: 10_000_000, totalEquity: 10_000_000, positions: [] },
      balanceConfirmed: true,
      rangeQueryFailed: false,
      todayAccountBrokerOrders: [],
      hasUnresolvedLocalOrders: false,
      preOpenSnapshot: null,
      signalBook: null,
      priorCompleteDailyClose: null,
      priorConfirmedCloseByCode: new Map(),
      sameDayConfirmedCloseByCode: new Map(),
      fetchSameDayRawBarClose: async () => null,
    }),
    { holdEquity: null, tradingContribution: null },
  );

  // 2) [Major-1] 재기동(preOpenVerified=true, preOpenSnapshot=null) + closingSettlementCash === null -> 보유 유무와 무관하게 null
  assert.deepEqual(
    await computeDailyCloseHoldBenchmark({
      day: '2026-12-30',
      nowMs: Date.parse('2026-12-30T15:42:00+09:00'),
      baselineUnverified: false,
      preOpenVerified: true,
      baselineEquity: 10_000_000,
      closingEquity: 10_010_000,
      balance: {
        cash: 8_560_000,
        settlementCash: 8_560_000,
        totalEquity: 10_010_000,
        positions: [
          { code: '105560', name: 'KB금융', qty: 10, sellable: 10, average: 144_000, price: 145_000 },
        ],
      },
      balanceConfirmed: true,
      rangeQueryFailed: false,
      todayAccountBrokerOrders: [],
      hasUnresolvedLocalOrders: false,
      preOpenSnapshot: null,
      signalBook: null,
      priorCompleteDailyClose: { ...validPreOpenHeld10, closingSettlementCash: null },
      priorConfirmedCloseByCode: new Map([['105560', 144_000]]),
      sameDayConfirmedCloseByCode: new Map(),
      fetchSameDayRawBarClose: async () => 145_000,
    }),
    { holdEquity: null, tradingContribution: null },
  );
  assert.deepEqual(
    await computeDailyCloseHoldBenchmark({
      day: '2026-12-30',
      nowMs: Date.parse('2026-12-30T15:42:00+09:00'),
      baselineUnverified: false,
      preOpenVerified: true,
      baselineEquity: 10_000_000,
      closingEquity: 10_000_000,
      balance: { cash: 10_000_000, settlementCash: 10_000_000, totalEquity: 10_000_000, positions: [] },
      balanceConfirmed: true,
      rangeQueryFailed: false,
      todayAccountBrokerOrders: [],
      hasUnresolvedLocalOrders: false,
      preOpenSnapshot: null,
      signalBook: null,
      priorCompleteDailyClose: {
        ...validPreOpenHeld10,
        carriedPositions: [],
        closingSettlementCash: null,
      },
      priorConfirmedCloseByCode: new Map(),
      sameDayConfirmedCloseByCode: new Map(),
      fetchSameDayRawBarClose: async () => null,
    }),
    { holdEquity: null, tradingContribution: null },
  );

  // 3) [Major-1] 재기동(preOpenVerified=true, preOpenSnapshot=null) + 보수 상향 baselineEquity 괴리 또는 야간 1:2 액면분할 오염 -> null
  assert.deepEqual(
    await computeDailyCloseHoldBenchmark({
      day: '2026-12-30',
      nowMs: Date.parse('2026-12-30T15:42:00+09:00'),
      baselineUnverified: false,
      preOpenVerified: true,
      baselineEquity: 10_050_000, // morning_report 등으로 보수 상향된 baseline (priorSettlement 8,560,000 + 1,440,000 = 10,000,000과 50,000원 괴리)
      closingEquity: 10_010_000,
      balance: {
        cash: 8_560_000,
        settlementCash: 8_560_000,
        totalEquity: 10_010_000,
        positions: [
          { code: '105560', name: 'KB금융', qty: 10, sellable: 10, average: 144_000, price: 145_000 },
        ],
      },
      balanceConfirmed: true,
      rangeQueryFailed: false,
      todayAccountBrokerOrders: [],
      hasUnresolvedLocalOrders: false,
      preOpenSnapshot: null,
      signalBook: null,
      priorCompleteDailyClose: validPreOpenHeld10,
      priorConfirmedCloseByCode: new Map([['105560', 144_000]]),
      sameDayConfirmedCloseByCode: new Map(),
      fetchSameDayRawBarClose: async () => 145_000,
    }),
    { holdEquity: null, tradingContribution: null },
  );
  assert.deepEqual(
    await computeDailyCloseHoldBenchmark({
      day: '2026-12-30',
      nowMs: Date.parse('2026-12-30T15:42:00+09:00'),
      baselineUnverified: false,
      preOpenVerified: true,
      baselineEquity: 10_000_000,
      closingEquity: 10_000_000,
      balance: {
        cash: 8_560_000,
        settlementCash: 8_560_000,
        totalEquity: 10_000_000,
        // 야간 1:2 액면분할로 수량이 10주 -> 20주(@72,000)로 증가했으나 D-1 원시 종가는 144,000인 경우 -> implied = 10,000,000 - 20*144,000 = 7,120,000 (!== 8,560,000)
        positions: [
          { code: '105560', name: 'KB금융', qty: 20, sellable: 20, average: 72_000, price: 72_000 },
        ],
      },
      balanceConfirmed: true,
      rangeQueryFailed: false,
      todayAccountBrokerOrders: [],
      hasUnresolvedLocalOrders: false,
      preOpenSnapshot: null,
      signalBook: null,
      priorCompleteDailyClose: validPreOpenHeld10,
      priorConfirmedCloseByCode: new Map([['105560', 144_000]]),
      sameDayConfirmedCloseByCode: new Map(),
      fetchSameDayRawBarClose: async () => 72_000,
    }),
    { holdEquity: null, tradingContribution: null },
  );
  // 기보유 0종목 재기동(preOpenVerified=true, preOpenSnapshot=null) + 보수 상향 baselineEquity 괴리 -> null
  assert.deepEqual(
    await computeDailyCloseHoldBenchmark({
      day: '2026-12-30',
      nowMs: Date.parse('2026-12-30T15:42:00+09:00'),
      baselineUnverified: false,
      preOpenVerified: true,
      baselineEquity: 10_050_000,
      closingEquity: 10_050_000,
      balance: { cash: 10_050_000, settlementCash: 10_050_000, totalEquity: 10_050_000, positions: [] },
      balanceConfirmed: true,
      rangeQueryFailed: false,
      todayAccountBrokerOrders: [],
      hasUnresolvedLocalOrders: false,
      preOpenSnapshot: null,
      signalBook: null,
      priorCompleteDailyClose: {
        ...validPreOpenHeld10,
        carriedPositions: [],
        closingSettlementCash: 10_000_000,
      },
      priorConfirmedCloseByCode: new Map(),
      sameDayConfirmedCloseByCode: new Map(),
      fetchSameDayRawBarClose: async () => null,
    }),
    { holdEquity: null, tradingContribution: null },
  );

  // 4) [Major-1 정상 유지] 재기동(preOpenVerified=true, preOpenSnapshot=null) + priorSettlement 정합 시(보유 1종목 및 기보유 0종목 모두) 정상 산출
  assert.deepEqual(
    await computeDailyCloseHoldBenchmark({
      day: '2026-12-30',
      nowMs: Date.parse('2026-12-30T15:42:00+09:00'),
      baselineUnverified: false,
      preOpenVerified: true,
      baselineEquity: 10_000_000,
      closingEquity: 10_010_000,
      balance: {
        cash: 8_560_000,
        settlementCash: 8_560_000,
        totalEquity: 10_010_000,
        positions: [
          { code: '105560', name: 'KB금융', qty: 10, sellable: 10, average: 144_000, price: 145_000 },
        ],
      },
      balanceConfirmed: true,
      rangeQueryFailed: false,
      todayAccountBrokerOrders: [],
      hasUnresolvedLocalOrders: false,
      preOpenSnapshot: null,
      signalBook: null,
      priorCompleteDailyClose: validPreOpenHeld10,
      priorConfirmedCloseByCode: new Map([['105560', 144_000]]),
      sameDayConfirmedCloseByCode: new Map(),
      fetchSameDayRawBarClose: async () => 145_000,
    }),
    { holdEquity: 10_010_000, tradingContribution: 0 },
  );
  assert.deepEqual(
    await computeDailyCloseHoldBenchmark({
      day: '2026-12-30',
      nowMs: Date.parse('2026-12-30T15:42:00+09:00'),
      baselineUnverified: false,
      preOpenVerified: true,
      baselineEquity: 10_000_000,
      closingEquity: 10_025_000,
      balance: { cash: 10_025_000, settlementCash: 10_025_000, totalEquity: 10_025_000, positions: [] },
      balanceConfirmed: true,
      rangeQueryFailed: false,
      todayAccountBrokerOrders: [],
      hasUnresolvedLocalOrders: false,
      preOpenSnapshot: null,
      signalBook: null,
      priorCompleteDailyClose: {
        ...validPreOpenHeld10,
        carriedPositions: [],
        closingSettlementCash: 10_000_000,
      },
      priorConfirmedCloseByCode: new Map(),
      sameDayConfirmedCloseByCode: new Map(),
      fetchSameDayRawBarClose: async () => null,
    }),
    { holdEquity: 10_000_000, tradingContribution: 25_000 },
  );

  // 5) [Minor-1 #4] sameDayConfirmedCloseByCode 원천 간 'conflict' 충돌 -> null
  assert.deepEqual(
    await computeDailyCloseHoldBenchmark({
      day: '2026-12-30',
      nowMs: Date.parse('2026-12-30T15:42:00+09:00'),
      baselineUnverified: false,
      preOpenVerified: true,
      baselineEquity: 10_000_000,
      closingEquity: 10_010_000,
      balance: {
        cash: 8_560_000,
        settlementCash: 8_560_000,
        totalEquity: 10_010_000,
        positions: [
          { code: '105560', name: 'KB금융', qty: 10, sellable: 10, average: 144_000, price: 145_000 },
        ],
      },
      balanceConfirmed: true,
      rangeQueryFailed: false,
      todayAccountBrokerOrders: [],
      hasUnresolvedLocalOrders: false,
      preOpenSnapshot: {
        preOpenVerified: true,
        heldByCode: new Map([['105560', 10]]),
        armBuyFilledByCode: new Map(),
        armSellFilledByCode: new Map(),
        openingSettlementCash: 8_560_000,
        openingTotalEquity: 10_000_000,
      },
      signalBook: null,
      priorCompleteDailyClose: null,
      priorConfirmedCloseByCode: new Map(),
      sameDayConfirmedCloseByCode: new Map([['105560', 'conflict']]),
      fetchSameDayRawBarClose: async () => 145_000,
    }),
    { holdEquity: null, tradingContribution: null },
  );

  // 6) [Minor-1 #5] fetchSameDayRawBarClose 응답 직후 확정창 경계 초과(15:54:59.5 -> 15:55:00.1) 재검증(readNowMs 2회 호출) -> null
  let readNowCallCount = 0;
  const clockSamples = [
    Date.parse('2026-12-30T15:54:59.500+09:00'),
    Date.parse('2026-12-30T15:55:00.100+09:00'),
  ];
  assert.deepEqual(
    await computeDailyCloseHoldBenchmark({
      day: '2026-12-30',
      nowMs: clockSamples[0]!,
      readNowMs: () => {
        const idx = Math.min(readNowCallCount, clockSamples.length - 1);
        readNowCallCount += 1;
        return clockSamples[idx]!;
      },
      baselineUnverified: false,
      preOpenVerified: true,
      baselineEquity: 10_000_000,
      closingEquity: 10_010_000,
      balance: { cash: 10_010_000, settlementCash: 10_010_000, totalEquity: 10_010_000, positions: [] },
      balanceConfirmed: true,
      rangeQueryFailed: false,
      todayAccountBrokerOrders: [
        {
          brokerId: '3001',
          organization: '09125',
          date: '20261230',
          code: '105560',
          name: 'KB금융',
          side: 'sell',
          qty: 10,
          price: 145_000,
          filled: 10,
          remaining: 0,
          cancelled: false,
        },
      ],
      hasUnresolvedLocalOrders: false,
      preOpenSnapshot: {
        preOpenVerified: true,
        heldByCode: new Map([['105560', 10]]),
        armBuyFilledByCode: new Map(),
        armSellFilledByCode: new Map(),
        openingSettlementCash: 8_560_000,
        openingTotalEquity: 10_000_000,
      },
      signalBook: null,
      priorCompleteDailyClose: null,
      priorConfirmedCloseByCode: new Map(),
      sameDayConfirmedCloseByCode: new Map(),
      fetchSameDayRawBarClose: async () => 145_000,
    }),
    { holdEquity: null, tradingContribution: null },
  );
  assert.equal(readNowCallCount, 2, 'fetchSameDayRawBarClose 전후로 readNowMs가 정확히 2회 호출되어야 한다');

  // 7) [Minor-2 / Minor-1 #7] 비정상 row.qty(NaN / -1 / 1.5) 입력 방어 -> null
  for (const invalidQty of [Number.NaN, -1, 1.5]) {
    assert.deepEqual(
      await computeDailyCloseHoldBenchmark({
        day: '2026-12-30',
        nowMs: Date.parse('2026-12-30T15:42:00+09:00'),
        baselineUnverified: false,
        preOpenVerified: true,
        baselineEquity: 10_000_000,
        closingEquity: 10_000_000,
        balance: { cash: 10_000_000, settlementCash: 10_000_000, totalEquity: 10_000_000, positions: [] },
        balanceConfirmed: true,
        rangeQueryFailed: false,
        todayAccountBrokerOrders: [
          {
            brokerId: '4001',
            organization: '09125',
            date: '20261230',
            code: '105560',
            name: 'KB금융',
            side: 'buy',
            qty: invalidQty,
            price: 145_000,
            filled: 0,
            remaining: 0,
            cancelled: true,
          },
        ],
        hasUnresolvedLocalOrders: false,
        preOpenSnapshot: {
          preOpenVerified: true,
          heldByCode: new Map(),
          armBuyFilledByCode: new Map(),
          armSellFilledByCode: new Map(),
          openingSettlementCash: 10_000_000,
          openingTotalEquity: 10_000_000,
        },
        signalBook: null,
        priorCompleteDailyClose: null,
        priorConfirmedCloseByCode: new Map(),
        sameDayConfirmedCloseByCode: new Map(),
        fetchSameDayRawBarClose: async () => null,
      }),
      { holdEquity: null, tradingContribution: null },
      `비정상 row.qty(${String(invalidQty)})는 Fail-Closed null이어야 한다`,
    );
  }

  // 8) [Minor-2 / Minor-1 #6] runPostCloseIfDue 통합: 당일 회전 아카이브(archivedPaperOrdersByTradeDate) 선필터링 사용 및 hasUnreflectedLocalFill(로컬 체결 > 브로커 체결) 시 null
  const hArchive = createIssue572Harness({
    t,
    initialNowMs: Date.parse('2026-12-30T08:50:00+09:00'),
  });
  try {
    seedUniverseAndPriorBars(
      hArchive.store,
      [{ code: '005930', name: '삼성전자', priorCloses: { '20261229': 70_000 } }],
      '20261229',
    );
    hArchive.mockState.cash = 10_000_000;
    hArchive.mockState.settlementCash = 10_000_000;
    hArchive.mockState.totalEquity = 10_000_000;
    hArchive.mockState.positions = [];
    await hArchive.autopilot.arm();

    // 당일 체결 완료 후 아카이브 테이블(paper_orders_archive)로 회전된 로컬 주문 주입(브로커 응답에는 tot_ccld_qty=4 < local filled=10으로 지연/불일치 시뮬레이션)
    hArchive.store.savePaper({
      requestId: '99999999-8888-4777-8666-555555555555',
      code: '005930',
      side: 'buy',
      qty: 10,
      price: 70_000,
      createdAt: '2026-12-30T01:10:00.000Z',
      tradeDate: '20261230',
      status: 'filled',
      brokerId: '0077001',
      organization: '09125',
      filled: 10,
      remaining: 0,
      message: '체결',
    });
    const rawArchiveDb = new DatabaseSync(hArchive.dbPath);
    try {
      const activeRow = rawArchiveDb
        .prepare('SELECT body FROM paper_orders WHERE request_id = ?')
        .get('99999999-8888-4777-8666-555555555555') as { body: string } | undefined;
      assert.ok(activeRow);
      rawArchiveDb
        .prepare(
          'INSERT INTO paper_orders_archive (request_id, body, archived_at) VALUES (?, ?, ?)',
        )
        .run('99999999-8888-4777-8666-555555555555', activeRow.body, '2026-12-30T02:00:00.000Z');
      rawArchiveDb
        .prepare('DELETE FROM paper_orders WHERE request_id = ?')
        .run('99999999-8888-4777-8666-555555555555');
    } finally {
      rawArchiveDb.close();
    }

    const archivedDateArgs: string[] = [];
    const origArchivedByDate = hArchive.store.archivedPaperOrdersByTradeDate.bind(hArchive.store);
    hArchive.store.archivedPaperOrdersByTradeDate = (tradeDateCompact: string) => {
      archivedDateArgs.push(tradeDateCompact);
      return origArchivedByDate(tradeDateCompact);
    };

    hArchive.setNow(Date.parse('2026-12-30T15:42:00+09:00'));
    hArchive.mockState.brokerOrders = [
      {
        odno: '0077001',
        ord_dt: '20261230',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02',
        ord_qty: '10',
        ord_unpr: '70000',
        tot_ccld_qty: '4', // 아카이브된 로컬 체결(10주)보다 브로커 체결(4주)이 적은 미반영 경계
        tot_ccld_amt: '280000',
        rmn_qty: '6',
        cncl_yn: 'N',
        ord_gno_brno: '09125',
      },
    ];

    const archiveLagClose = await hArchive.autopilot.runPostCloseIfDue('2026-12-30');
    assert.ok(archiveLagClose);
    assert.equal(archivedDateArgs.length >= 1, true, 'archivedPaperOrdersByTradeDate 당일 선필터링이 호출되어야 한다');
    assert.deepEqual([...new Set(archivedDateArgs)], ['20261230']);
    assert.equal(archiveLagClose.holdEquity, null);
    assert.equal(archiveLagClose.tradingContribution, null);
  } finally {
    hArchive.cleanup();
  }
});
