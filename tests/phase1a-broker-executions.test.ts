import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { KisClient, KisFailure } from '../server/kis.ts';
import { Store } from '../server/store.ts';
import {
  AUTOPILOT_SUBMIT_CAPABILITY,
  PaperBroker,
  type AutopilotSubmitContext,
} from '../server/paper.ts';
import {
  computeAutopilotSignalKey,
  planAutopilotBuyOrder,
  planAutopilotSellOrder,
} from '../server/autopilot/execution-planner.ts';
import { calcDemoFee, calcKrStockTax, paperLedgerSchema } from '../shared/contracts.ts';
import {
  aggregateRealizedSlippageSamples,
  computeBGroupFrictionComparisonBps,
  computeRealizedSlippageBps,
} from '../shared/quant/index.ts';
import { readPaperFeedback } from '../server/research/paper-feedback-reader.ts';
import { displayOrders } from '../server/order-history.ts';
import { dailyHolding } from '../server/realtime.ts';
import type { KisOrderbook, KisQuote, PaperOrder } from '../shared/model.ts';

const TEST_DAY_ISO = '2026-12-04'; // 금요일 KRX 정규 거래일
const TEST_DAY_YMD = '20261204';
const TEST_NOW_ISO = '2026-12-04T01:05:00.000Z'; // 2026-12-04 10:05:00 KST
const TEST_NOW_MS = Date.parse(TEST_NOW_ISO);

function makeOrderbook(params: {
  code: string;
  ask1: number;
  bid1: number;
  tick: number;
  observedAt?: string;
  expectedPrice?: number;
  askQty?: number;
  bidQty?: number;
}): KisOrderbook {
  const {
    code,
    ask1,
    bid1,
    tick,
    observedAt = TEST_NOW_ISO,
    expectedPrice,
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
    ...(expectedPrice !== undefined ? { expectedPrice } : {}),
  };
}

function makeQuote(params: {
  code: string;
  price: number;
  tick: number;
  lower?: number;
  upper?: number;
  receivedAt?: string;
}): KisQuote {
  const {
    code,
    price,
    tick,
    lower = Math.floor(price * 0.7),
    upper = Math.floor(price * 1.3),
    receivedAt = TEST_NOW_ISO,
  } = params;
  return {
    code,
    price,
    change: 0.5,
    lower,
    upper,
    tickSize: tick,
    stopped: false,
    liquidation: false,
    receivedAt,
  };
}

function createMockHarness(dbPath = ':memory:') {
  const state = {
    cash: '50000000',
    totalEquity: '50000000',
    nonCreditCash: '50000000',
    nonCreditQty: '500',
    priceByCode: {
      '005930': { price: '70000', lower: '49000', upper: '91000', tick: '100' },
      '069500': { price: '40000', lower: '28000', upper: '52000', tick: '5' },
      '999990': { price: '50000', lower: '35000', upper: '65000', tick: '50' },
    } as Record<string, { price: string; lower: string; upper: string; tick: string }>,
    orderbookByCode: {
      '005930': makeOrderbook({ code: '005930', ask1: 70_100, bid1: 70_000, tick: 100 }),
      '069500': makeOrderbook({ code: '069500', ask1: 40_005, bid1: 40_000, tick: 5 }),
      '999990': makeOrderbook({ code: '999990', ask1: 50_050, bid1: 50_000, tick: 50 }),
    } as Record<string, KisOrderbook>,
    positions: [] as Record<string, string>[],
    rows: [] as Record<string, string | undefined>[],
    nextOdno: 1001,
    submitPosts: 0,
  };

  const requests: { url: URL; init: RequestInit | undefined }[] = [];
  const transport: typeof fetch = async (url, init) => {
    const parsedUrl = new URL(String(url));
    requests.push({ url: parsedUrl, init });
    const path = parsedUrl.pathname;
    if (path.endsWith('/tokenP')) {
      return Response.json({ access_token: 'mock-access-token', expires_in: 86400 });
    }
    if (path.endsWith('/inquire-balance')) {
      return Response.json({
        rt_cd: '0',
        output1: state.positions,
        output2: [{ dnca_tot_amt: state.cash, tot_evlu_amt: state.totalEquity }],
      });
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
        {
          status: 200,
          headers: {
            'content-type': 'application/json',
            date: new Date(TEST_NOW_MS).toUTCString(),
          },
        },
      );
    }
    if (path.endsWith('/inquire-asking-price-exp-ccn')) {
      const code = parsedUrl.searchParams.get('FID_INPUT_ISCD') ?? '005930';
      const book = state.orderbookByCode[code] ?? state.orderbookByCode['005930']!;
      const output1: Record<string, string> = {
        aspr_acpt_hour: book.asprTime ?? '100500',
        total_askp_rsqn: String(book.totalAskQty),
        total_bidp_rsqn: String(book.totalBidQty),
      };
      for (let i = 1; i <= 10; i++) {
        const ask = book.asks.find(a => a.level === i);
        const bid = book.bids.find(b => b.level === i);
        output1[`askp${i}`] = ask ? String(ask.price) : '0';
        output1[`askp_rsqn${i}`] = ask ? String(ask.qty) : '0';
        output1[`bidp${i}`] = bid ? String(bid.price) : '0';
        output1[`bidp_rsqn${i}`] = bid ? String(bid.qty) : '0';
      }
      const output2: Record<string, string> = book.expectedPrice
        ? { antc_cnpr: String(book.expectedPrice) }
        : { antc_cnpr: '0' };
      return new Response(JSON.stringify({ rt_cd: '0', output1, output2 }), {
        status: 200,
        headers: {
          'content-type': 'application/json',
          date: new Date(TEST_NOW_MS).toUTCString(),
        },
      });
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
      const targetDt = parsedUrl.searchParams.get('INQR_STRT_DT');
      return new Response(
        JSON.stringify({
          rt_cd: '0',
          output1: state.rows.filter(r => r.ord_dt === targetDt),
          ctx_area_fk100: '',
          ctx_area_nk100: '',
        }),
        {
          status: 200,
          headers: {
            'content-type': 'application/json',
            tr_cont: '',
            date: new Date(TEST_NOW_MS).toUTCString(),
          },
        },
      );
    }
    if (path.endsWith('/order-cash')) {
      state.submitPosts += 1;
      const odno = String(state.nextOdno++);
      return Response.json({
        rt_cd: '0',
        output: { ODNO: odno, KRX_FWDG_ORD_ORGNO: '01234' },
      });
    }
    throw new Error(`예상치 못한 KIS 요청 경로: ${path}`);
  };

  const store = new Store(dbPath);
  store.saveMasters([
    {
      exchange: 'KOSPI',
      source: 'synthetic',
      sha256: 'a'.repeat(64),
      collectedAt: '2026-12-04T00:00:00.000Z',
      rows: [
        {
          code: '005930',
          isin: 'KR7005930003',
          name: '삼성전자',
          exchange: 'KOSPI',
          kind: 'stock',
          group: 'ST',
        },
        {
          code: '069500',
          isin: 'KR7069500007',
          name: 'KODEX 200',
          exchange: 'KOSPI',
          kind: 'etf',
          group: 'EF',
        },
      ],
    },
  ]);

  const kis = new KisClient(
    { key: 'test-app-key', secret: 'test-app-secret', account: '12345678', product: '01' },
    transport,
    0,
  );
  const broker = new PaperBroker(store, kis);
  const executionsForOrder = (requestId: string) =>
    store.brokerExecutions(kis.accountFingerprint()).filter(r => r.requestId === requestId);
  return { store, kis, broker, state, requests, executionsForOrder };
}

test('1. VTTC0081R 다중 페이지 연속조회 완주 + 50페이지 상한/중간 오류/커서 누락 차단 + orgn_odno·avg_prvs 파싱', async () => {
  // 1-a) 3페이지 연속조회('M' -> 'F' -> 'D') 완주 및 orgn_odno / avg_prvs 파싱 검증
  const seenCursors: { fk: string; nk: string; trContHeader: string }[] = [];
  let pageCall = 0;
  const multiPageKis = new KisClient(
    { key: 'k', secret: 's', account: '12345678', product: '01' },
    async (url, init) => {
      const parsed = new URL(String(url));
      if (parsed.pathname.endsWith('/tokenP')) {
        return Response.json({ access_token: 'tok', expires_in: 86400 });
      }
      assert.equal(parsed.pathname.endsWith('/inquire-daily-ccld'), true);
      const headers = new Headers(init?.headers);
      seenCursors.push({
        fk: parsed.searchParams.get('CTX_AREA_FK100') ?? '',
        nk: parsed.searchParams.get('CTX_AREA_NK100') ?? '',
        trContHeader: headers.get('tr_cont') ?? '',
      });
      pageCall += 1;
      if (pageCall === 1) {
        return new Response(
          JSON.stringify({
            rt_cd: '0',
            ctx_area_fk100: 'FK_P1',
            ctx_area_nk100: 'NK_P1',
            output1: [
              {
                odno: '0000001001',
                orgn_odno: '0000000000',
                ord_gno_brno: '01234',
                ord_dt: TEST_DAY_YMD,
                pdno: '005930',
                prdt_name: '삼성전자',
                sll_buy_dvsn_cd: '02',
                ord_qty: '2',
                ord_unpr: '70000',
                ord_dvsn_cd: '00',
                tot_ccld_qty: '2',
                tot_ccld_amt: '140300',
                avg_prvs: '70150',
                rmn_qty: '0',
                cncl_yn: 'N',
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json', tr_cont: 'M' } },
        );
      }
      if (pageCall === 2) {
        return new Response(
          JSON.stringify({
            rt_cd: '0',
            ctx_area_fk100: 'FK_P2',
            ctx_area_nk100: 'NK_P2',
            output1: [
              {
                odno: '0000001002',
                orgn_odno: '0000001001',
                ord_gno_brno: '01234',
                ord_dt: TEST_DAY_YMD,
                pdno: '005930',
                prdt_name: '삼성전자',
                sll_buy_dvsn_cd: '02',
                ord_qty: '1',
                ord_unpr: '70000',
                ord_dvsn_cd: '00',
                tot_ccld_qty: '0',
                tot_ccld_amt: '0',
                avg_prvs: '0',
                rmn_qty: '0',
                cncl_cfrm_qty: '1',
                cncl_yn: 'Y',
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json', tr_cont: 'f ' } },
        );
      }
      return new Response(
        JSON.stringify({
          rt_cd: '0',
          ctx_area_fk100: '',
          ctx_area_nk100: '',
          output1: [
            {
              odno: '0000001003',
              orgn_odno: '',
              ord_gno_brno: '01234',
              ord_dt: TEST_DAY_YMD,
              pdno: '069500',
              prdt_name: 'KODEX 200',
              sll_buy_dvsn_cd: '01',
              ord_qty: '3',
              ord_unpr: '40000',
              ord_dvsn_cd: '00',
              tot_ccld_qty: '3',
              tot_ccld_amt: '120015',
              avg_prvs: '40005',
              rmn_qty: '0',
              cncl_yn: 'N',
            },
            {
              odno: '0000001004',
              orgn_odno: 'BAD_ORGN',
              ord_gno_brno: '01234',
              ord_dt: TEST_DAY_YMD,
              pdno: '005930',
              prdt_name: '삼성전자',
              sll_buy_dvsn_cd: '02',
              ord_qty: '1',
              ord_unpr: '70000',
              ord_dvsn_cd: '00',
              tot_ccld_qty: '0',
              rmn_qty: '1',
              cncl_yn: 'N',
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json', tr_cont: 'D' } },
      );
    },
    0,
  );

  const completed = await multiPageKis.dailyOrders(TEST_DAY_YMD);
  assert.equal(pageCall, 3);
  assert.equal(completed.length, 4);
  assert.deepEqual(seenCursors, [
    { fk: '', nk: '', trContHeader: '' },
    { fk: 'FK_P1', nk: 'NK_P1', trContHeader: 'N' },
    { fk: 'FK_P2', nk: 'NK_P2', trContHeader: 'N' },
  ]);
  // 0000000000 제외 확인 + avg_prvs 파싱 확인
  assert.equal(completed[0]!.brokerId, '0000001001');
  assert.equal(completed[0]!.originalBrokerId, undefined);
  assert.equal(completed[0]!.avgFillPrice, 70_150);
  // 유효 orgn_odno 정규화('0000001001' -> '1001') 확인 + 미체결 주문 avgFillPrice 제외 확인
  assert.equal(completed[1]!.brokerId, '0000001002');
  assert.equal(completed[1]!.originalBrokerId, '1001');
  assert.equal(completed[1]!.avgFillPrice, undefined);
  // 빈 문자열 orgn_odno 제외 확인
  assert.equal(completed[2]!.originalBrokerId, undefined);
  assert.equal(completed[2]!.avgFillPrice, 40_005);
  // 비숫자 오염 orgn_odno -> quantityInconsistent 마킹 확인
  assert.equal(completed[3]!.originalBrokerId, undefined);
  assert.equal(completed[3]!.quantityInconsistent, true);

  // 1-b) 50페이지 상한 초과 시 명시적 예외 발생(부분 결과 반환 차단)
  let capPage = 0;
  const overflowKis = new KisClient(
    { key: 'k', secret: 's', account: '12345678', product: '01' },
    async url => {
      if (new URL(String(url)).pathname.endsWith('/tokenP')) {
        return Response.json({ access_token: 'tok', expires_in: 86400 });
      }
      capPage += 1;
      return new Response(
        JSON.stringify({
          rt_cd: '0',
          ctx_area_fk100: `FK_${capPage}`,
          ctx_area_nk100: `NK_${capPage}`,
          output1: [],
        }),
        { status: 200, headers: { 'content-type': 'application/json', tr_cont: 'M' } },
      );
    },
    0,
  );
  await assert.rejects(
    () => overflowKis.dailyOrders(TEST_DAY_YMD),
    (err: unknown) =>
      err instanceof KisFailure &&
      err.kind === 'contract' &&
      /전체 조회를 마치지 못했습니다|최대 연속 조회/.test(err.message),
  );
  assert.equal(capPage, 50);

  // 1-c) 중간 페이지(2페이지째) HTTP 500 오류 발생 시 전체 조회 실패(1페이지 오반영 원천 차단)
  let errPage = 0;
  const midErrorKis = new KisClient(
    { key: 'k', secret: 's', account: '12345678', product: '01' },
    async url => {
      if (new URL(String(url)).pathname.endsWith('/tokenP')) {
        return Response.json({ access_token: 'tok', expires_in: 86400 });
      }
      errPage += 1;
      if (errPage === 1) {
        return new Response(
          JSON.stringify({
            rt_cd: '0',
            ctx_area_fk100: 'FK_1',
            ctx_area_nk100: 'NK_1',
            output1: [
              {
                odno: '1',
                ord_gno_brno: '01234',
                ord_dt: TEST_DAY_YMD,
                pdno: '005930',
                prdt_name: '삼성전자',
                sll_buy_dvsn_cd: '02',
                ord_qty: '1',
                ord_unpr: '70000',
                ord_dvsn_cd: '00',
                tot_ccld_qty: '1',
                tot_ccld_amt: '70000',
                rmn_qty: '0',
                cncl_yn: 'N',
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json', tr_cont: 'M' } },
        );
      }
      return new Response('upstream 500 error', { status: 500 });
    },
    0,
  );
  await assert.rejects(() => midErrorKis.dailyOrders(TEST_DAY_YMD));
});

test('2. broker_executions 부분체결 0->2->5 누적·차분 기록, 누적 추정비용 반올림 무오차, 자산군 과세(매수 0 / 주식 매도 20bps / ETF 매도 0bps / 미식별 보수 과세) 및 기존 체결 기준선 정규화', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(TEST_NOW_ISO) });
  const h = createMockHarness();
  try {
    const accountFp = h.kis.accountFingerprint();

    // (A) 주식 매수 부분체결 0 -> 2 -> 5주
    const buyReqId = randomUUID();
    const buyOrder = await h.broker.submit({
      code: '005930',
      side: 'buy',
      qty: 5,
      price: 70_100,
      requestId: buyReqId,
    });
    assert.equal(buyOrder.status, 'accepted');

    // 0주 미체결 스냅샷 -> broker_executions 행 기록 금지(불변식 #1)
    h.state.rows = [
      {
        odno: buyOrder.brokerId!,
        ord_gno_brno: '01234',
        ord_dt: TEST_DAY_YMD,
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02',
        ord_qty: '5',
        ord_unpr: '70100',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '0',
        tot_ccld_amt: '0',
        rmn_qty: '5',
        cncl_yn: 'N',
      },
    ];
    await h.broker.refresh();
    assert.equal(h.executionsForOrder(buyReqId).length, 0);

    // 2주 부분체결 (금액 140,100원)
    h.state.rows = [
      {
        odno: buyOrder.brokerId!,
        ord_gno_brno: '01234',
        ord_dt: TEST_DAY_YMD,
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02',
        ord_qty: '5',
        ord_unpr: '70100',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '2',
        tot_ccld_amt: '140100',
        rmn_qty: '3',
        cncl_yn: 'N',
      },
    ];
    await h.broker.refresh();
    let buyExecs = h.executionsForOrder(buyReqId);
    assert.equal(buyExecs.length, 1);
    assert.equal(buyExecs[0]!.cumFilledQty, 2);
    assert.equal(buyExecs[0]!.deltaFilledQty, 2);
    assert.equal(buyExecs[0]!.cumFilledAmtWon, 140_100);
    assert.equal(buyExecs[0]!.deltaFilledAmtWon, 140_100);
    assert.equal(buyExecs[0]!.assetKind, 'stock');
    assert.equal(buyExecs[0]!.cumEstimatedTaxWon, 0, '매수 체결 세금은 항상 0원');
    assert.equal(buyExecs[0]!.deltaEstimatedTaxWon, 0);
    assert.equal(buyExecs[0]!.costSource, 'estimated');
    assert.equal(buyExecs[0]!.priceSource, 'derived_avg');

    // 5주 전량체결 (금액 350,250원 -> delta_qty=3, delta_amt=210,150원)
    h.state.rows = [
      {
        odno: buyOrder.brokerId!,
        ord_gno_brno: '01234',
        ord_dt: TEST_DAY_YMD,
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02',
        ord_qty: '5',
        ord_unpr: '70100',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '5',
        tot_ccld_amt: '350250',
        rmn_qty: '0',
        cncl_yn: 'N',
      },
    ];
    await h.broker.refresh();
    buyExecs = h.executionsForOrder(buyReqId);
    assert.equal(buyExecs.length, 2);
    assert.equal(buyExecs[1]!.cumFilledQty, 5);
    assert.equal(buyExecs[1]!.deltaFilledQty, 3);
    assert.equal(buyExecs[1]!.cumFilledAmtWon, 350_250);
    assert.equal(buyExecs[1]!.deltaFilledAmtWon, 210_150);
    assert.equal(buyExecs[1]!.derivedAvgPrice, 70_050);
    assert.equal(
      buyExecs[0]!.deltaEstimatedFeeWon + buyExecs[1]!.deltaEstimatedFeeWon,
      calcDemoFee(350_250),
      '부분체결 추정 수수료 차분 합계가 최종 누적 추정 수수료와 정확히 일치해야 함',
    );
    assert.equal(buyExecs[1]!.cumEstimatedTaxWon, 0);

    // (B) 주식 매도(20bps) · ETF 매도(0bps) · 마스터 미식별 종목 매도(unknown -> 보수적 20bps) + 반올림 무오차 검증
    h.state.positions = [
      { pdno: '005930', prdt_name: '삼성전자', hldg_qty: '5', ord_psbl_qty: '5', pchs_avg_pric: '69000', prpr: '70000' },
      { pdno: '069500', prdt_name: 'KODEX 200', hldg_qty: '5', ord_psbl_qty: '5', pchs_avg_pric: '39000', prpr: '40000' },
      { pdno: '999990', prdt_name: '미등록종목', hldg_qty: '5', ord_psbl_qty: '5', pchs_avg_pric: '49000', prpr: '50000' },
    ];

    // 주식 매도 3단계 부분체결(33,333 -> 66,666 -> 99,999원): 절사/올림 경계에서 누적 오차 0원 검증
    const stockSellId = randomUUID();
    const stockSell: PaperOrder = {
      requestId: stockSellId,
      code: '005930',
      side: 'sell',
      qty: 3,
      price: 33_333,
      createdAt: TEST_NOW_ISO,
      tradeDate: TEST_DAY_YMD,
      status: 'accepted',
      brokerId: '2001',
      organization: '01234',
      filled: 0,
      remaining: 3,
      message: '접수',
    };
    h.store.savePaper(stockSell);
    for (const [qtyStr, amtStr, remStr] of [
      ['1', '33333', '2'],
      ['2', '66666', '1'],
      ['3', '99999', '0'],
    ] as const) {
      h.state.rows = [
        ...h.state.rows.filter(r => r.odno !== '2001'),
        {
          odno: '2001',
          ord_gno_brno: '01234',
          ord_dt: TEST_DAY_YMD,
          pdno: '005930',
          prdt_name: '삼성전자',
          sll_buy_dvsn_cd: '01',
          ord_qty: '3',
          ord_unpr: '33333',
          ord_dvsn_cd: '00',
          tot_ccld_qty: qtyStr,
          tot_ccld_amt: amtStr,
          rmn_qty: remStr,
          cncl_yn: 'N',
        },
      ];
      await h.broker.refresh();
    }
    const stockSellExecs = h.executionsForOrder(stockSellId);
    assert.equal(stockSellExecs.length, 3);
    assert.equal(stockSellExecs[2]!.assetKind, 'stock');
    assert.equal(
      stockSellExecs.reduce((acc, r) => acc + r.deltaEstimatedFeeWon, 0),
      calcDemoFee(99_999),
    );
    assert.equal(
      stockSellExecs.reduce((acc, r) => acc + r.deltaEstimatedTaxWon, 0),
      calcKrStockTax(99_999, 'KOSPI'),
    );
    assert.equal(stockSellExecs[2]!.cumEstimatedTaxWon, Math.floor(99_999 * 0.002));

    // ETF 매도: 세금 0원
    const etfSellId = randomUUID();
    h.store.savePaper({
      requestId: etfSellId,
      code: '069500',
      side: 'sell',
      qty: 2,
      price: 40_000,
      createdAt: TEST_NOW_ISO,
      tradeDate: TEST_DAY_YMD,
      status: 'accepted',
      brokerId: '2002',
      organization: '01234',
      filled: 0,
      remaining: 2,
      message: '접수',
    });
    // 마스터 미식별 종목 매도: asset_kind='unknown' + 보수적 주식 세율(20bps)
    const unknownSellId = randomUUID();
    h.store.savePaper({
      requestId: unknownSellId,
      code: '999990',
      side: 'sell',
      qty: 2,
      price: 50_000,
      createdAt: TEST_NOW_ISO,
      tradeDate: TEST_DAY_YMD,
      status: 'accepted',
      brokerId: '2003',
      organization: '01234',
      filled: 0,
      remaining: 2,
      message: '접수',
    });
    // 배포 당일 기존 체결분 기준선 정규화: 이미 paper_orders에 filled=2로 저장되어 있으나 broker_executions 행이 없던 주문이 5주로 체결 진행될 때
    const preDeployId = randomUUID();
    h.store.savePaper({
      requestId: preDeployId,
      code: '005930',
      side: 'buy',
      qty: 5,
      price: 70_000,
      createdAt: TEST_NOW_ISO,
      tradeDate: TEST_DAY_YMD,
      status: 'partial',
      brokerId: '2004',
      organization: '01234',
      filled: 2,
      remaining: 3,
      message: '배포 전 부분체결',
    });

    h.state.rows = [
      ...h.state.rows,
      {
        odno: '2002',
        ord_gno_brno: '01234',
        ord_dt: TEST_DAY_YMD,
        pdno: '069500',
        prdt_name: 'KODEX 200',
        sll_buy_dvsn_cd: '01',
        ord_qty: '2',
        ord_unpr: '40000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '2',
        tot_ccld_amt: '80000',
        rmn_qty: '0',
        cncl_yn: 'N',
      },
      {
        odno: '2003',
        ord_gno_brno: '01234',
        ord_dt: TEST_DAY_YMD,
        pdno: '999990',
        prdt_name: '미등록종목',
        sll_buy_dvsn_cd: '01',
        ord_qty: '2',
        ord_unpr: '50000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '2',
        tot_ccld_amt: '100000',
        rmn_qty: '0',
        cncl_yn: 'N',
      },
      {
        odno: '2004',
        ord_gno_brno: '01234',
        ord_dt: TEST_DAY_YMD,
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02',
        ord_qty: '5',
        ord_unpr: '70000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '5',
        tot_ccld_amt: '350000',
        rmn_qty: '0',
        cncl_yn: 'N',
      },
    ];
    await h.broker.refresh();

    const etfExec = h.store.latestBrokerExecutionForOrder(etfSellId)!;
    assert.equal(etfExec.assetKind, 'etf');
    assert.equal(etfExec.cumEstimatedTaxWon, 0, 'ETF 매도 세금은 0원');

    const unkExec = h.store.latestBrokerExecutionForOrder(unknownSellId)!;
    assert.equal(unkExec.assetKind, 'unknown');
    assert.equal(unkExec.cumEstimatedTaxWon, 200, '미식별 종목 매도는 보수적 주식 세율(20bps) 적용');

    const baselineExecs = h.executionsForOrder(preDeployId);
    assert.equal(baselineExecs.length, 1);
    assert.equal(baselineExecs[0]!.cumFilledQty, 5);
    assert.equal(baselineExecs[0]!.deltaFilledQty, 5, '기존 미기록 주문은 중복 차분 없이 단일 기준선으로 정규화');
    assert.equal(baselineExecs[0]!.cumFilledAmtWon, 350_000);
    assert.equal(baselineExecs[0]!.decisionQuoteUnavailableReason, 'LEGACY_ORDER');
    assert.equal(h.store.isExecutionContradictionBuyHalted(accountFp), false);
  } finally {
    h.store.close();
  }
});

test('3. 멱등 재조회 통과 vs 금액 불일치·수량 감소·금액 감소·delta_amt<=0 차단 + reconcile_contradiction 경보 + 신규 매수 Fail-Closed', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(TEST_NOW_ISO) });

  const cases: {
    name: string;
    secondRow: { tot_ccld_qty: string; tot_ccld_amt: string; rmn_qty: string };
  }[] = [
    {
      name: '동일 cum_filled_qty=3인데 cum_filled_amt_won 불일치(210,000 -> 215,000)',
      secondRow: { tot_ccld_qty: '3', tot_ccld_amt: '215000', rmn_qty: '2' },
    },
    {
      name: '누적 체결수량 감소(3 -> 2)',
      secondRow: { tot_ccld_qty: '2', tot_ccld_amt: '140000', rmn_qty: '3' },
    },
    {
      name: '누적 체결금액 감소(수량 3->4인데 금액 210,000 -> 200,000)',
      secondRow: { tot_ccld_qty: '4', tot_ccld_amt: '200000', rmn_qty: '1' },
    },
    {
      name: 'delta_qty > 0(3->4)인데 delta_amt <= 0(210,000 -> 210,000)',
      secondRow: { tot_ccld_qty: '4', tot_ccld_amt: '210000', rmn_qty: '1' },
    },
  ];

  for (const c of cases) {
    const h = createMockHarness();
    try {
      const accountFp = h.kis.accountFingerprint();
      const reqId = randomUUID();
      const submitted = await h.broker.submit({
        code: '005930',
        side: 'buy',
        qty: 5,
        price: 70_000,
        requestId: reqId,
      });

      // 1차 부분체결 3주 (210,000원)
      h.state.rows = [
        {
          odno: submitted.brokerId!,
          ord_gno_brno: '01234',
          ord_dt: TEST_DAY_YMD,
          pdno: '005930',
          prdt_name: '삼성전자',
          sll_buy_dvsn_cd: '02',
          ord_qty: '5',
          ord_unpr: '70000',
          ord_dvsn_cd: '00',
          tot_ccld_qty: '3',
          tot_ccld_amt: '210000',
          rmn_qty: '2',
          cncl_yn: 'N',
        },
      ];
      await h.broker.refresh();
      assert.equal(h.executionsForOrder(reqId).length, 1, c.name);

      // 동일 스냅샷 재조회 -> 멱등 통과 (행 1건 유지, 경보 0건, 매수 차단 없음)
      await h.broker.refresh();
      assert.equal(h.executionsForOrder(reqId).length, 1, c.name);
      assert.equal(
        h.store.paperAudit(reqId).filter(a => a.action === 'reconcile_contradiction').length,
        0,
        c.name,
      );
      assert.equal(h.store.isExecutionContradictionBuyHalted(accountFp), false, c.name);

      // 2차 모순 스냅샷 수신 -> 기록 차단 + reconcile_contradiction 경보 + 계좌 신규 매수 Fail-Closed!
      h.state.rows = [
        {
          odno: submitted.brokerId!,
          ord_gno_brno: '01234',
          ord_dt: TEST_DAY_YMD,
          pdno: '005930',
          prdt_name: '삼성전자',
          sll_buy_dvsn_cd: '02',
          ord_qty: '5',
          ord_unpr: '70000',
          ord_dvsn_cd: '00',
          tot_ccld_qty: c.secondRow.tot_ccld_qty,
          tot_ccld_amt: c.secondRow.tot_ccld_amt,
          rmn_qty: c.secondRow.rmn_qty,
          cncl_yn: 'N',
        },
      ];
      await h.broker.refresh();

      assert.equal(
        h.executionsForOrder(reqId).length,
        1,
        `${c.name}: 오염 체결 행이 broker_executions에 기록되면 안 됨`,
      );
      assert.equal(
        h.store.paperAudit(reqId).filter(a => a.action === 'reconcile_contradiction').length,
        1,
        `${c.name}: reconcile_contradiction 경보가 발행되어야 함`,
      );
      assert.equal(
        h.store.isExecutionContradictionBuyHalted(accountFp),
        true,
        `${c.name}: 계좌 신규 매수 Fail-Closed 플래그가 잠겨야 함`,
      );

      // 후속 신규 매수 주문은 KIS POST 전송 없이 즉시 차단되어야 함
      const postsBefore = h.state.submitPosts;
      await assert.rejects(
        () =>
          h.broker.submit({
            code: '069500',
            side: 'buy',
            qty: 1,
            price: 40_000,
            requestId: randomUUID(),
          }),
        /체결 원장.*모순|신규 매수.*차단/,
      );
      assert.equal(h.state.submitPosts, postsBefore, `${c.name}: 신규 매수 KIS 전송은 0건이어야 함`);

      // 반면 unknown 격리 전이가 아닌 체결 금액 모순 잠금 상태에서는 기존 보유 주식 청산(매도)이 안전하게 허용되어야 함
      if (h.store.findPaperOrder(reqId)?.status !== 'unknown') {
        h.state.positions = [
          { pdno: '069500', prdt_name: 'KODEX 200', hldg_qty: '2', ord_psbl_qty: '2', pchs_avg_pric: '39000', prpr: '40000' },
        ];
        const sellOrder = await h.broker.submit({
          code: '069500',
          side: 'sell',
          qty: 1,
          price: 40_000,
          requestId: randomUUID(),
        });
        assert.equal(sellOrder.status, 'accepted', `${c.name}: 매수 차단 중에도 매도는 허용`);
      }
    } finally {
      h.store.close();
    }
  }
});

test('4. paper_orders + broker_executions + autopilot_positions 단일 BEGIN IMMEDIATE 트랜잭션 중간 실패 시 전체 롤백 검증', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(TEST_NOW_ISO) });
  const h = createMockHarness();
  try {
    const accountFp = h.kis.accountFingerprint();
    const reqId = randomUUID();
    const { revision, policy } = h.store.updateAutopilotPolicy(1, { executionMode: 'live_paper' });
    const signalKey = computeAutopilotSignalKey({
      account: accountFp,
      day: TEST_DAY_ISO,
      code: '005930',
      intent: 'entry',
      signalBucket: 'bucket-tx-rollback',
    });

    // 개장 기준자산 저장(자율 매수 선행 조건)
    h.store.seedOrRaiseAutopilotBaseline({
      account: accountFp,
      day: TEST_DAY_ISO,
      currentEquity: 50_000_000,
      candidateBaselineEquity: 50_000_000,
      dailyLossLimit: 1_000_000,
      nowIso: TEST_NOW_ISO,
    });
    h.store.saveAutopilotBaselineState(accountFp, TEST_DAY_ISO, {
      unverified: false,
      preOpenVerified: true,
      reason: null,
      updatedAt: TEST_NOW_ISO,
    });

    const context: AutopilotSubmitContext = {
      capability: AUTOPILOT_SUBMIT_CAPABILITY,
      account: accountFp,
      day: TEST_DAY_ISO,
      signalKey,
      intent: 'entry',
      assetKind: 'stock',
      policy,
      expectedPolicyRevision: revision,
      bestAsk1: 70_100,
    };

    const submitted = await h.broker.submit(
      { code: '005930', side: 'buy', qty: 2, price: 70_200, requestId: reqId },
      () => {},
      undefined,
      undefined,
      context,
    );
    assert.equal(submitted.status, 'accepted');
    assert.equal(submitted.decisionQuotePrice, 70_100);
    assert.equal(submitted.decisionQuoteSource, 'orderbook_ask1');

    // 브로커 전량 체결 응답 준비
    h.state.rows = [
      {
        odno: submitted.brokerId!,
        ord_gno_brno: '01234',
        ord_dt: TEST_DAY_YMD,
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02',
        ord_qty: '2',
        ord_unpr: '70200',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '2',
        tot_ccld_amt: '140200',
        rmn_qty: '0',
        cncl_yn: 'N',
      },
    ];

    // refreshInsideQueue 단일 트랜잭션 내부에서 autopilot_positions까지 기록한 직후 예외 주입 -> 전체 롤백 검증!
    let positionCallbackCalled = 0;
    h.broker.setAutopilotBalanceObserver(() => {
      positionCallbackCalled += 1;
      h.store.saveAutopilotPosition(accountFp, {
        code: '005930',
        name: '삼성전자',
        kind: 'stock',
        qty: 2,
        sellableQty: 2,
        averagePrice: 70_100,
        currentPrice: 70_100,
        highestPrice: 70_100,
        atrValue: 1_000,
        stopLossPrice: 68_000,
        chandelierStopPrice: null,
        effectiveStopPrice: 68_000,
        takeProfitPrice: 74_000,
        distanceToStopPct: 3.0,
        entryDay: TEST_DAY_ISO,
        carriedOver: false,
        managedByAutopilot: true,
        managedQty: 2,
        updatedAt: TEST_NOW_ISO,
      });
    });

    h.broker.setDebugReconcileStepHookForTest(stage => {
      if (stage === 'after_autopilot_positions') {
        throw new Error('SIMULATED_MID_TX_CRASH_AFTER_EXECUTION_AND_POSITION');
      }
    });
    try {
      await assert.rejects(
        () => h.broker.refresh(),
        /SIMULATED_MID_TX_CRASH_AFTER_EXECUTION_AND_POSITION/,
      );
    } finally {
      h.broker.setDebugReconcileStepHookForTest(undefined);
    }

    // 콜백까지 실행되었으나 단일 BEGIN IMMEDIATE 트랜잭션 롤백으로 3개 테이블 모두 변경 0건이어야 함!
    assert.equal(positionCallbackCalled, 1);
    const rolledBackOrder = h.store.findPaperOrder(reqId)!;
    assert.equal(rolledBackOrder.status, 'accepted', 'paper_orders 상태가 accepted로 완전히 롤백되어야 함');
    assert.equal(rolledBackOrder.filled, 0, 'paper_orders 체결수량이 0으로 롤백되어야 함');
    assert.equal(
      h.executionsForOrder(reqId).length,
      0,
      'broker_executions 행이 0건으로 완전히 롤백되어야 함',
    );
    assert.equal(
      h.store.autopilotPositions(accountFp).length,
      0,
      'autopilot_positions 갱신도 함께 원자 롤백되어야 함',
    );

    // 훅 해제 후 재실행 시 단일 트랜잭션으로 정상 원자 커밋 확인
    await h.broker.refresh();
    assert.equal(h.store.findPaperOrder(reqId)?.status, 'filled');
    assert.equal(h.executionsForOrder(reqId).length, 1);
    assert.equal(h.store.autopilotPositions(accountFp).length, 1);
  } finally {
    h.broker.setDebugReconcileStepHookForTest(undefined);
    h.store.close();
  }
});

test('5. 매수 bestAsk1·매도 bestBid1 영속화 + 실현 슬리피지·B군 비용 비교 부호 규약(양수=불리) 실측 + 구형 주문 null 하위호환', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(TEST_NOW_ISO) });

  // 5-a) 순수 함수 부호 규약 검증 (양수 = 불리/비용, 음수 = 유리)
  assert.equal(
    computeRealizedSlippageBps({ side: 'buy', decisionQuotePrice: 100_000, avgFillPrice: 100_100 }),
    10,
    '매수: 결정 호가보다 비싸게 체결되면 양수(+10bps)',
  );
  assert.equal(
    computeRealizedSlippageBps({ side: 'buy', decisionQuotePrice: 100_000, avgFillPrice: 99_950 }),
    -5,
    '매수: 결정 호가보다 싸게 체결되면 음수(-5bps)',
  );
  assert.equal(
    computeRealizedSlippageBps({ side: 'sell', decisionQuotePrice: 100_000, avgFillPrice: 99_900 }),
    10,
    '매도: 결정 호가보다 싸게 체결되면 양수(+10bps)',
  );
  assert.equal(
    computeRealizedSlippageBps({ side: 'sell', decisionQuotePrice: 100_000, avgFillPrice: 100_050 }),
    -5,
    '매도: 결정 호가보다 비싸게 체결되면 음수(-5bps)',
  );
  assert.equal(
    computeBGroupFrictionComparisonBps({ realizedSlippageBps: 10, assetKind: 'stock' }),
    5,
    '주식 B군 기대 편도 반스프레드(5bps) 대비 +10bps 슬리피지 -> +5bps 편차',
  );
  assert.equal(
    computeBGroupFrictionComparisonBps({ realizedSlippageBps: 5, assetKind: 'etf' }),
    3,
    'ETF B군 기대 편도 반스프레드(2bps) 대비 +5bps 슬리피지 -> +3bps 편차',
  );
  const agg = aggregateRealizedSlippageSamples([
    {
      side: 'buy',
      assetKind: 'stock',
      decisionQuotePrice: 100_000,
      filledQty: 1,
      filledAmtWon: 100_100, // +10bps
    },
    {
      side: 'sell',
      assetKind: 'etf',
      decisionQuotePrice: 50_000,
      filledQty: 2,
      filledAmtWon: 99_980, // 평균 49,990 -> +2bps
    },
  ]);
  assert.equal(agg.realizedSlippageBps, 6);
  assert.equal(agg.bGroupFrictionComparisonBps, 2.5); // ((10-5)*100k + (2-2)*100k) / 200k = 2.5

  // 5-b) planAutopilotBuyOrder / planAutopilotSellOrder -> PaperOrder 영속 저장 + paper-feedback-reader 통합 검증
  const tmpDir = mkdtempSync(join(tmpdir(), 'phase1a-feedback-'));
  const dbPath = join(tmpDir, 'workspace.sqlite');
  const h = createMockHarness(dbPath);
  try {
    const accountFp = h.kis.accountFingerprint();
    const { revision, policy } = h.store.updateAutopilotPolicy(1, { executionMode: 'live_paper' });
    const risk = h.store.read().risk;

    h.store.seedOrRaiseAutopilotBaseline({
      account: accountFp,
      day: TEST_DAY_ISO,
      currentEquity: 50_000_000,
      candidateBaselineEquity: 50_000_000,
      dailyLossLimit: 1_000_000,
      nowIso: TEST_NOW_ISO,
    });
    h.store.saveAutopilotBaselineState(accountFp, TEST_DAY_ISO, {
      unverified: false,
      preOpenVerified: true,
      reason: null,
      updatedAt: TEST_NOW_ISO,
    });

    // 매수 계획: ask1 = 70,100
    const buyPlan = await planAutopilotBuyOrder({
      code: '005930',
      kind: 'stock',
      policy,
      risk,
      quote: makeQuote({ code: '005930', price: 70_000, tick: 100 }),
      orderbook: h.state.orderbookByCode['005930']!,
      nowMs: TEST_NOW_MS,
      baselineEquity: 50_000_000,
      balanceCash: 50_000_000,
      heldQty: 0,
      activePositionCodes: new Set(),
      brokerOrders: [],
      candidateBudget: 200_000,
      exposureRoom: 5_000_000,
      fetchBuyingPower: async () => ({ qty: 100, cash: 50_000_000 }),
    });
    assert.equal(buyPlan.ok, true);
    assert.equal(buyPlan.bestAsk1, 70_100);

    const buyOrder = await h.broker.submit(
      buyPlan.order,
      () => {},
      undefined,
      undefined,
      {
        capability: AUTOPILOT_SUBMIT_CAPABILITY,
        account: accountFp,
        day: TEST_DAY_ISO,
        signalKey: computeAutopilotSignalKey({
          account: accountFp,
          day: TEST_DAY_ISO,
          code: '005930',
          intent: 'entry',
          signalBucket: 'b1',
        }),
        intent: 'entry',
        assetKind: 'stock',
        policy,
        expectedPolicyRevision: revision,
        bestAsk1: buyPlan.bestAsk1,
      },
    );
    assert.equal(buyOrder.decisionQuotePrice, 70_100);
    assert.equal(buyOrder.decisionQuoteSource, 'orderbook_ask1');
    assert.equal(buyOrder.signalSource, 'autopilot');
    assert.equal(paperLedgerSchema.parse({ orders: [buyOrder] }).orders[0]!.decisionQuotePrice, 70_100);

    // 매수 체결: 평균 70,240원 체결(ask1 70,100 대비 불리 -> 양수 슬리피지)
    h.state.rows = [
      {
        odno: buyOrder.brokerId!,
        ord_gno_brno: '01234',
        ord_dt: TEST_DAY_YMD,
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02',
        ord_qty: String(buyOrder.qty),
        ord_unpr: String(buyOrder.price),
        ord_dvsn_cd: '00',
        tot_ccld_qty: String(buyOrder.qty),
        tot_ccld_amt: String(buyOrder.qty * 70_240),
        rmn_qty: '0',
        cncl_yn: 'N',
      },
    ];
    await h.broker.refresh();

    // 매도 계획: KODEX 200 (ETF) bid1 = 40,000
    h.state.positions = [
      { pdno: '069500', prdt_name: 'KODEX 200', hldg_qty: '5', ord_psbl_qty: '5', pchs_avg_pric: '39500', prpr: '40000' },
    ];
    h.store.saveAutopilotPosition(accountFp, {
      code: '069500',
      name: 'KODEX 200',
      kind: 'etf',
      qty: 5,
      sellableQty: 5,
      averagePrice: 39_500,
      currentPrice: 40_000,
      highestPrice: 40_100,
      atrValue: 200,
      stopLossPrice: 38_500,
      chandelierStopPrice: null,
      effectiveStopPrice: 38_500,
      takeProfitPrice: 41_000,
      distanceToStopPct: 3.75,
      entryDay: TEST_DAY_ISO,
      carriedOver: false,
      managedByAutopilot: true,
      managedQty: 5,
      updatedAt: TEST_NOW_ISO,
    });

    const sellPlan = planAutopilotSellOrder({
      code: '069500',
      kind: 'etf',
      intent: 'take_profit_exit',
      policy,
      risk,
      quote: makeQuote({ code: '069500', price: 40_000, tick: 5 }),
      orderbook: h.state.orderbookByCode['069500']!,
      nowMs: TEST_NOW_MS,
      sellableQty: 2,
    });
    assert.equal(sellPlan.ok, true);
    assert.equal(sellPlan.bestBid1, 40_000);

    const sellOrder = await h.broker.submit(
      sellPlan.order,
      () => {},
      undefined,
      undefined,
      {
        capability: AUTOPILOT_SUBMIT_CAPABILITY,
        account: accountFp,
        day: TEST_DAY_ISO,
        signalKey: computeAutopilotSignalKey({
          account: accountFp,
          day: TEST_DAY_ISO,
          code: '069500',
          intent: 'take_profit_exit',
          signalBucket: 's1',
        }),
        intent: 'take_profit_exit',
        assetKind: 'etf',
        policy,
        expectedPolicyRevision: revision,
        bestBid1: sellPlan.bestBid1,
        managedSellCap: 5,
      },
    );
    assert.equal(sellOrder.decisionQuotePrice, 40_000);
    assert.equal(sellOrder.decisionQuoteSource, 'orderbook_bid1');

    // ETF 매도 체결: 평균 39,980원 (bid1 40,000 대비 +5.00 bps 불리, ETF 반스프레드 2bps 대비 +3.00 bps)
    h.state.rows = [
      ...h.state.rows,
      {
        odno: sellOrder.brokerId!,
        ord_gno_brno: '01234',
        ord_dt: TEST_DAY_YMD,
        pdno: '069500',
        prdt_name: 'KODEX 200',
        sll_buy_dvsn_cd: '01',
        ord_qty: String(sellOrder.qty),
        ord_unpr: String(sellOrder.price),
        ord_dvsn_cd: '00',
        tot_ccld_qty: String(sellOrder.qty),
        tot_ccld_amt: String(sellOrder.qty * 39_980),
        rmn_qty: '0',
        cncl_yn: 'N',
      },
    ];
    await h.broker.refresh();

    // 수동 주문은 억지 추정가 없이 MANUAL_ORDER 사유만 기록되는지 확인
    const manualOrder = await h.broker.submit({
      code: '005930',
      side: 'buy',
      qty: 1,
      price: 70_000,
      requestId: randomUUID(),
    });
    assert.equal(manualOrder.decisionQuotePrice, undefined);
    assert.equal(manualOrder.decisionQuoteUnavailableReason, 'MANUAL_ORDER');
    assert.equal(manualOrder.signalSource, 'manual');

    // paper_audit에 오염된 다른 금액(999,999,999원)을 추가 주입하더라도 broker_executions 단일 원천만 읽는지 확인!
    h.store.savePaper(h.store.findPaperOrder(buyOrder.requestId)!, {
      actor: 'system',
      action: 'reconcile',
      before: 'filled',
      evidence: {
        observedAt: '2026-12-04T10:10:00+09:00',
        tradeDate: TEST_DAY_YMD,
        balance: { cash: 50_000_000, totalEquity: 50_000_000, positions: [] },
        orders: [
          {
            brokerId: buyOrder.brokerId!,
            organization: '01234',
            date: TEST_DAY_YMD,
            code: '005930',
            name: '삼성전자',
            side: 'buy',
            qty: buyOrder.qty,
            price: buyOrder.price,
            filled: buyOrder.qty,
            remaining: 0,
            cancelled: false,
            fillAmount: 999_999_999,
          },
        ],
      },
    });

    const fbMeasured = readPaperFeedback({ workspaceDbPath: dbPath });
    assert.equal(fbMeasured.state, 'ok');
    assert.ok(fbMeasured.summary);
    assert.equal(fbMeasured.summary.slippageStatus, 'MEASURED');
    assert.equal(typeof fbMeasured.summary.realizedSlippageBps, 'number');
    assert.equal(fbMeasured.summary.realizedSlippageBps! > 0, true, '불리 체결 가중 평균 슬리피지는 양수');
    assert.equal(fbMeasured.summary.realizedSlippageBps! < 30, true, '오염 paper_audit(999,999,999) 혼합이 없어야 함');
    assert.equal(typeof fbMeasured.summary.bGroupFrictionComparisonBps, 'number');

    // 구형 주문(decisionQuotePrice 미기록) 추가 시 PARTIALLY_MEASURED 전환 확인
    const legacyAutopilotReq = randomUUID();
    h.store.reserveAutopilotClaim({
      signalKey: computeAutopilotSignalKey({
        account: accountFp,
        day: TEST_DAY_ISO,
        code: '005930',
        intent: 'entry',
        signalBucket: 'legacy-1',
      }),
      requestId: legacyAutopilotReq,
      account: accountFp,
      day: TEST_DAY_ISO,
      code: '005930',
      side: 'buy',
      intent: 'entry',
      reservedAmount: 70_000,
      createdAt: TEST_NOW_ISO,
    });
    h.store.savePaper(
      {
        requestId: legacyAutopilotReq,
        code: '005930',
        side: 'buy',
        qty: 1,
        price: 70_000,
        createdAt: TEST_NOW_ISO,
        tradeDate: TEST_DAY_YMD,
        status: 'filled',
        brokerId: '8888',
        organization: '01234',
        filled: 1,
        remaining: 0,
        fillAmount: 70_000,
        message: '구형 체결',
      },
      {
        actor: 'system',
        action: 'reconcile',
        before: 'accepted',
        evidence: {
          observedAt: TEST_NOW_ISO,
          tradeDate: TEST_DAY_YMD,
          balance: { cash: 50_000_000, totalEquity: 50_000_000, positions: [] },
          orders: [
            {
              brokerId: '8888',
              organization: '01234',
              date: TEST_DAY_YMD,
              code: '005930',
              name: '삼성전자',
              side: 'buy',
              qty: 1,
              price: 70_000,
              filled: 1,
              remaining: 0,
              cancelled: false,
              fillAmount: 70_000,
            },
          ],
        },
      },
    );

    const fbPartial = readPaperFeedback({ workspaceDbPath: dbPath });
    assert.equal(fbPartial.summary?.slippageStatus, 'PARTIALLY_MEASURED');
    assert.equal(fbPartial.summary?.realizedSlippageBps, fbMeasured.summary.realizedSlippageBps);
  } finally {
    h.store.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }

  // 5-c) 구형 주문만 존재하는 원장 하위호환: realizedSlippageBps = null, UNAVAILABLE_NO_DECISION_REF_PRICE
  const legacyDir = mkdtempSync(join(tmpdir(), 'phase1a-legacy-fb-'));
  const legacyDbPath = join(legacyDir, 'workspace.sqlite');
  const lh = createMockHarness(legacyDbPath);
  try {
    const accountFp = lh.kis.accountFingerprint();
    const legacyOnlyId = randomUUID();
    lh.store.reserveAutopilotClaim({
      signalKey: computeAutopilotSignalKey({
        account: accountFp,
        day: TEST_DAY_ISO,
        code: '005930',
        intent: 'entry',
        signalBucket: 'legacy-only',
      }),
      requestId: legacyOnlyId,
      account: accountFp,
      day: TEST_DAY_ISO,
      code: '005930',
      side: 'buy',
      intent: 'entry',
      reservedAmount: 70_000,
      createdAt: TEST_NOW_ISO,
    });
    lh.store.savePaper(
      {
        requestId: legacyOnlyId,
        code: '005930',
        side: 'buy',
        qty: 1,
        price: 70_000,
        createdAt: TEST_NOW_ISO,
        tradeDate: TEST_DAY_YMD,
        status: 'filled',
        brokerId: '9001',
        organization: '01234',
        filled: 1,
        remaining: 0,
        message: '구형 체결',
      },
      {
        actor: 'system',
        action: 'reconcile',
        before: 'accepted',
        evidence: {
          observedAt: TEST_NOW_ISO,
          tradeDate: TEST_DAY_YMD,
          balance: { cash: 50_000_000, totalEquity: 50_000_000, positions: [] },
          orders: [
            {
              brokerId: '9001',
              organization: '01234',
              date: TEST_DAY_YMD,
              code: '005930',
              name: '삼성전자',
              side: 'buy',
              qty: 1,
              price: 70_000,
              filled: 1,
              remaining: 0,
              cancelled: false,
              fillAmount: 70_000,
            },
          ],
        },
      },
    );
    const fbLegacy = readPaperFeedback({ workspaceDbPath: legacyDbPath });
    assert.equal(fbLegacy.state, 'ok');
    assert.equal(fbLegacy.summary?.realizedSlippageBps, null);
    assert.equal(fbLegacy.summary?.bGroupFrictionComparisonBps, null);
    assert.equal(fbLegacy.summary?.slippageStatus, 'UNAVAILABLE_NO_DECISION_REF_PRICE');
  } finally {
    lh.store.close();
    rmSync(legacyDir, { recursive: true, force: true });
  }
});

test('6. order-history(displayOrders) 및 realtime(dailyHolding)의 broker_executions 단일 조회원(혼합 금지) 검증', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(TEST_NOW_ISO) });
  const tmpDir = mkdtempSync(join(tmpdir(), 'phase1a-single-source-'));
  const dbPath = join(tmpDir, 'workspace.sqlite');
  const h = createMockHarness(dbPath);
  try {
    // 1) 신형 주문: broker_executions에 2주 140,400원(단가 70,200원) 기록 후, paper_audit에 가짜 999,999원 주입
    const modernId = randomUUID();
    const modernSubmitted = await h.broker.submit({
      code: '005930',
      side: 'buy',
      qty: 2,
      price: 70_300,
      requestId: modernId,
    });
    h.state.rows = [
      {
        odno: modernSubmitted.brokerId!,
        ord_gno_brno: '01234',
        ord_dt: TEST_DAY_YMD,
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02',
        ord_qty: '2',
        ord_unpr: '70300',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '2',
        tot_ccld_amt: '140400',
        rmn_qty: '0',
        cncl_yn: 'N',
      },
    ];
    await h.broker.refresh();

    // paper_audit에 다른 금액(999,999원)을 사후 삽입해도 단일 원천인 broker_executions(140,400원)만 반환해야 함!
    const modernLocal = h.store.findPaperOrder(modernId)!;
    h.store.savePaper(
      { ...modernLocal, fillAmount: 999_999 },
      {
        actor: 'system',
        action: 'reconcile',
        before: 'filled',
        evidence: {
          observedAt: '2026-12-04T11:00:00+09:00',
          tradeDate: TEST_DAY_YMD,
          balance: { cash: 50_000_000, totalEquity: 50_000_000, positions: [] },
          orders: [
            {
              brokerId: modernSubmitted.brokerId!,
              organization: '01234',
              date: TEST_DAY_YMD,
              code: '005930',
              name: '삼성전자',
              side: 'buy',
              qty: 2,
              price: 70_300,
              filled: 2,
              remaining: 0,
              cancelled: false,
              fillAmount: 999_999,
            },
          ],
        },
      },
    );

    // 2) 불일치 주문: broker_executions에는 1주만 있는데 paper_orders.filled=2, paper_audit에는 2주 80,000원이 있을 때 -> 절대 paper_audit 폴백 혼합 금지!
    const mismatchId = randomUUID();
    const mismatchSubmitted = await h.broker.submit({
      code: '069500',
      side: 'buy',
      qty: 2,
      price: 40_000,
      requestId: mismatchId,
    });
    h.state.rows = [
      ...h.state.rows,
      {
        odno: mismatchSubmitted.brokerId!,
        ord_gno_brno: '01234',
        ord_dt: TEST_DAY_YMD,
        pdno: '069500',
        prdt_name: 'KODEX 200',
        sll_buy_dvsn_cd: '02',
        ord_qty: '2',
        ord_unpr: '40_000'.replace('_', ''),
        ord_dvsn_cd: '00',
        tot_ccld_qty: '1',
        tot_ccld_amt: '40000',
        rmn_qty: '1',
        cncl_yn: 'N',
      },
    ];
    await h.broker.refresh();
    // 강제로 paper_orders만 filled=2로 변조하고 paper_audit에 80,000원 주입
    h.store.savePaper(
      {
        ...h.store.findPaperOrder(mismatchId)!,
        status: 'filled',
        filled: 2,
        remaining: 0,
        fillAmount: 80_000,
      },
      {
        actor: 'system',
        action: 'reconcile',
        before: 'partial',
        evidence: {
          observedAt: '2026-12-04T11:05:00+09:00',
          tradeDate: TEST_DAY_YMD,
          balance: { cash: 50_000_000, totalEquity: 50_000_000, positions: [] },
          orders: [
            {
              brokerId: mismatchSubmitted.brokerId!,
              organization: '01234',
              date: TEST_DAY_YMD,
              code: '069500',
              name: 'KODEX 200',
              side: 'buy',
              qty: 2,
              price: 40_000,
              filled: 2,
              remaining: 0,
              cancelled: false,
              fillAmount: 80_000,
            },
          ],
        },
      },
    );

    // 3) 구형 레거시 주문: broker_executions에 행이 없으므로 paper_audit 폴백 허용
    const legacyId = randomUUID();
    h.store.savePaper(
      {
        requestId: legacyId,
        code: '005930',
        side: 'buy',
        qty: 1,
        price: 68_000,
        createdAt: '2026-12-04T09:05:00+09:00',
        tradeDate: TEST_DAY_YMD,
        status: 'filled',
        brokerId: '7777',
        organization: '01234',
        filled: 1,
        remaining: 0,
        message: '구형 체결',
      },
      {
        actor: 'system',
        action: 'reconcile',
        before: 'accepted',
        evidence: {
          observedAt: '2026-12-04T09:06:00+09:00',
          tradeDate: TEST_DAY_YMD,
          balance: { cash: 50_000_000, totalEquity: 50_000_000, positions: [] },
          orders: [
            {
              brokerId: '7777',
              organization: '01234',
              date: TEST_DAY_YMD,
              code: '005930',
              name: '삼성전자',
              side: 'buy',
              qty: 1,
              price: 68_000,
              filled: 1,
              remaining: 0,
              cancelled: false,
              fillAmount: 67_900,
            },
          ],
        },
      },
    );

    const roDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const displayed = displayOrders(roDb);
      const dispModern = displayed.find(o => o.requestId === modernId)!;
      assert.equal(
        dispModern.fillAmount,
        140_400,
        'displayOrders는 broker_executions의 140,400원만 사용하고 paper_audit(999,999)과 혼합하지 않아야 함',
      );

      const dispMismatch = displayed.find(o => o.requestId === mismatchId)!;
      assert.equal(
        dispMismatch.fillAmount,
        undefined,
        'broker_executions 수량(1)과 주문 수량(2) 불일치 시 paper_audit(80,000)으로 폴백 혼합하면 안 됨',
      );

      const dispLegacy = displayed.find(o => o.requestId === legacyId)!;
      assert.equal(dispLegacy.fillAmount, 67_900, 'broker_executions 미존재 구형 행은 paper_audit 폴백 유지');
    } finally {
      roDb.close();
    }

    // realtime.ts dailyHolding 검증
    const holdingModern = dailyHolding(
      h.store,
      [h.store.findPaperOrder(modernId)!],
      [{ date: TEST_DAY_YMD, open: 70_000, high: 70_500, low: 69_900, close: 70_200, volume: 1000 }],
      1,
    );
    assert.equal(
      holdingModern?.entryPrice,
      70_200,
      'dailyHolding은 order.fillAmount(999,999)/paper_audit이 아니라 broker_executions(140,400 / 2 = 70,200)만 사용해야 함',
    );

    const holdingMismatch = dailyHolding(
      h.store,
      [h.store.findPaperOrder(mismatchId)!],
      [{ date: TEST_DAY_YMD, open: 40_000, high: 40_100, low: 39_900, close: 40_000, volume: 1000 }],
      1,
    );
    assert.equal(
      holdingMismatch?.entryPrice,
      undefined,
      'dailyHolding도 broker_executions 수량 불일치 시 paper_audit/order.fillAmount 혼합 금지',
    );
  } finally {
    h.store.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('7. 추가 경계 회귀: tr_cont 커서 누락·반복·비정상 헤더 차단, confirmRecovery 단일 트랜잭션 롤백, 동시호가(PRE_OPEN_OR_AUCTION)·호가공백(ORDERBOOK_EMPTY) 미측정 사유 기록', async t => {
  // 7-a) tr_cont='M'인데 커서 공백이거나 직전 커서 반복, 또는 비정상 tr_cont='Z' 시 예외 차단
  const emptyCursorKis = new KisClient(
    { key: 'k', secret: 's', account: '12345678', product: '01' },
    async url => {
      if (new URL(String(url)).pathname.endsWith('/tokenP')) {
        return Response.json({ access_token: 'tok', expires_in: 86400 });
      }
      return new Response(
        JSON.stringify({ rt_cd: '0', ctx_area_fk100: '   ', ctx_area_nk100: '', output1: [] }),
        { status: 200, headers: { 'content-type': 'application/json', tr_cont: 'M' } },
      );
    },
    0,
  );
  await assert.rejects(() => emptyCursorKis.dailyOrders(TEST_DAY_YMD), /연속조회 키가 누락되거나 반복/);

  let dupCall = 0;
  const dupCursorKis = new KisClient(
    { key: 'k', secret: 's', account: '12345678', product: '01' },
    async url => {
      if (new URL(String(url)).pathname.endsWith('/tokenP')) {
        return Response.json({ access_token: 'tok', expires_in: 86400 });
      }
      dupCall += 1;
      return new Response(
        JSON.stringify({ rt_cd: '0', ctx_area_fk100: 'SAME_FK', ctx_area_nk100: 'SAME_NK', output1: [] }),
        { status: 200, headers: { 'content-type': 'application/json', tr_cont: 'M' } },
      );
    },
    0,
  );
  await assert.rejects(() => dupCursorKis.dailyOrders(TEST_DAY_YMD), /연속조회 키가 누락되거나 반복/);
  assert.equal(dupCall, 2);

  const badHeaderKis = new KisClient(
    { key: 'k', secret: 's', account: '12345678', product: '01' },
    async url => {
      if (new URL(String(url)).pathname.endsWith('/tokenP')) {
        return Response.json({ access_token: 'tok', expires_in: 86400 });
      }
      return new Response(
        JSON.stringify({ rt_cd: '0', ctx_area_fk100: '', ctx_area_nk100: '', output1: [] }),
        { status: 200, headers: { 'content-type': 'application/json', tr_cont: 'Z' } },
      );
    },
    0,
  );
  await assert.rejects(() => badHeaderKis.dailyOrders(TEST_DAY_YMD), /tr_cont/);

  // 7-b) confirmRecovery 단일 BEGIN IMMEDIATE 트랜잭션 중간 실패 시 paper_orders + broker_executions 원자 롤백
  t.mock.timers.enable({ apis: ['Date'], now: new Date(TEST_NOW_ISO) });
  const h = createMockHarness();
  try {
    const unkReqId = randomUUID();
    h.store.savePaper({
      requestId: unkReqId,
      code: '005930',
      side: 'buy',
      qty: 2,
      price: 70_000,
      createdAt: TEST_NOW_ISO,
      tradeDate: TEST_DAY_YMD,
      status: 'unknown',
      brokerId: '5001',
      organization: '01234',
      filled: 0,
      remaining: 2,
      message: '응답 불명',
    });
    h.state.rows = [
      {
        odno: '5001',
        ord_gno_brno: '01234',
        ord_dt: TEST_DAY_YMD,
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
    const inspected = await h.broker.inspectRecovery(unkReqId);
    h.broker.setDebugReconcileStepHookForTest(stage => {
      if (stage === 'after_broker_executions') {
        throw new Error('CONFIRM_RECOVERY_MID_TX_ABORT');
      }
    });
    try {
      await assert.rejects(
        () =>
          h.broker.confirmRecovery({
            id: unkReqId,
            evidenceId: inspected.evidenceId,
            brokerId: '5001',
            organization: '01234',
            confirmed: true,
          }),
        /CONFIRM_RECOVERY_MID_TX_ABORT/,
      );
    } finally {
      h.broker.setDebugReconcileStepHookForTest(undefined);
    }
    assert.equal(h.store.findPaperOrder(unkReqId)?.status, 'unknown', 'confirmRecovery 롤백 시 unknown 유지');
    assert.equal(h.executionsForOrder(unkReqId).length, 0, 'confirmRecovery 롤백 시 broker_executions 0건');

    // 훅 제거 후 정상 복구 확정
    const confirmed = await h.broker.confirmRecovery({
      id: unkReqId,
      evidenceId: inspected.evidenceId,
      brokerId: '5001',
      organization: '01234',
      confirmed: true,
    });
    assert.equal(confirmed.status, 'filled');
    assert.equal(h.executionsForOrder(unkReqId).length, 1);

    // 7-c) 마감 동시호가(15:25 KST -> PRE_OPEN_OR_AUCTION) 및 보호매도 호가 공백(ORDERBOOK_EMPTY) 사유 기록 검증
    t.mock.timers.setTime(Date.parse('2026-12-04T06:25:00.000Z')); // 15:25:00 KST (마감 동시호가 구간)
    const auctionOrder = await h.broker.submit({
      code: '005930',
      side: 'buy',
      qty: 1,
      price: 70_000,
      requestId: randomUUID(),
    });
    assert.equal(auctionOrder.decisionQuotePrice, undefined);
    assert.equal(auctionOrder.decisionQuoteUnavailableReason, 'PRE_OPEN_OR_AUCTION');
    h.state.rows.push({
      odno: auctionOrder.brokerId!,
      ord_gno_brno: '01234',
      ord_dt: TEST_DAY_YMD,
      pdno: '005930',
      prdt_name: '삼성전자',
      sll_buy_dvsn_cd: '02',
      ord_qty: '1',
      ord_unpr: '70000',
      ord_dvsn_cd: '00',
      tot_ccld_qty: '1',
      tot_ccld_amt: '70000',
      rmn_qty: '0',
      cncl_yn: 'N',
    });

    // 보호매도(protective_exit)에서 호가창 잔량 0(빈 호가창)일 때 억지 추정가 없이 ORDERBOOK_EMPTY 기록 검증
    t.mock.timers.setTime(Date.parse('2026-12-04T02:00:00.000Z')); // 11:00:00 KST
    const accountFp = h.kis.accountFingerprint();
    const { revision, policy } = h.store.updateAutopilotPolicy(1, { executionMode: 'live_paper' });
    h.state.positions = [
      { pdno: '069500', prdt_name: 'KODEX 200', hldg_qty: '2', ord_psbl_qty: '2', pchs_avg_pric: '40000', prpr: '40000' },
    ];
    h.store.saveAutopilotPosition(accountFp, {
      code: '069500',
      name: 'KODEX 200',
      kind: 'etf',
      qty: 2,
      sellableQty: 2,
      averagePrice: 40_000,
      currentPrice: 40_000,
      highestPrice: 40_000,
      atrValue: 200,
      stopLossPrice: 39_000,
      chandelierStopPrice: null,
      effectiveStopPrice: 39_000,
      takeProfitPrice: 41_500,
      distanceToStopPct: 2.5,
      entryDay: TEST_DAY_ISO,
      carriedOver: false,
      managedByAutopilot: true,
      managedQty: 2,
      updatedAt: '2026-12-04T02:00:00.000Z',
    });
    h.state.orderbookByCode['069500'] = makeOrderbook({
      code: '069500',
      ask1: 40_005,
      bid1: 40_000,
      tick: 5,
      observedAt: '2026-12-04T02:00:00.000Z',
      bidQty: 0, // 매수1호가 잔량 공백!
    });

    const emptyBookProtective = await h.broker.submit(
      { code: '069500', side: 'sell', qty: 1, price: 0, orderType: 'market', requestId: randomUUID() },
      () => {},
      undefined,
      undefined,
      {
        capability: AUTOPILOT_SUBMIT_CAPABILITY,
        account: accountFp,
        day: TEST_DAY_ISO,
        signalKey: computeAutopilotSignalKey({
          account: accountFp,
          day: TEST_DAY_ISO,
          code: '069500',
          intent: 'protective_exit',
          signalBucket: 'prot-empty-book',
        }),
        intent: 'protective_exit',
        assetKind: 'etf',
        policy,
        expectedPolicyRevision: revision,
        managedSellCap: 2,
      },
    );
    assert.equal(emptyBookProtective.decisionQuotePrice, undefined);
    assert.equal(emptyBookProtective.decisionQuoteUnavailableReason, 'ORDERBOOK_EMPTY');
  } finally {
    h.broker.setDebugReconcileStepHookForTest(undefined);
    h.store.close();
  }
});
