import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store, type BrokerExecutionRecord } from '../server/store.ts';
import { KisClient } from '../server/kis.ts';
import { PaperBroker, projectPaperRiskOrderRow } from '../server/paper.ts';
import { computeDailyCloseEstimatedCostWon } from '../server/autopilot/service.ts';
import { buildPerformanceSnapshot } from '../server/performance.ts';
import { paperRiskSnapshotSchema, stateSnapshotSchema } from '../shared/contracts.ts';
import {
  DEFAULT_PAPER_AUTOPILOT_POLICY,
  paperAutopilotDailyCloseSchema,
  paperAutopilotSnapshotSchema,
} from '../shared/paper-autopilot.ts';
import type { BrokerOrder } from '../shared/model.ts';
import { startTestServer } from './test-server.ts';

const FORBIDDEN_SENSITIVE_ROW_KEYS = [
  'brokerId',
  'originalBrokerId',
  'organization',
  'requestId',
  'accountFingerprint',
] as const;

const ALLOWED_PAPER_RISK_ORDER_ROW_KEYS = new Set([
  'code',
  'side',
  'price',
  'remaining',
  'cancelled',
  'qty',
  'filled',
  'fillAmount',
  'avgFillPrice',
  'estimatedFeeWon',
  'estimatedTaxWon',
  'costSource',
]);

/**
 * 객체 트리 전체를 재귀 순회하여 금지된 민감 키가 어느 깊이에도 존재하지 않는지 검증한다.
 */
function assertNoForbiddenKeysDeep(value: unknown, label: string): void {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    value.forEach((item, idx) => assertNoForbiddenKeysDeep(item, `${label}[${idx}]`));
    return;
  }
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    for (const forbidden of FORBIDDEN_SENSITIVE_ROW_KEYS) {
      assert.notEqual(key, forbidden, `${label} 경로에 민감 식별자 키(${forbidden})가 노출되면 안 된다`);
    }
    assertNoForbiddenKeysDeep(child, `${label}.${key}`);
  }
}

test('#480 조건 1·2·3·5: paperRisk.orders.rows 정규화 조인(선행 0 normId)·화이트리스트 민감정보 차단·Fail-Closed 생략·riskSnapshot() 무쓰기/무호출·stateSnapshotSchema.parse 보존', async (t) => {
  const fixedNowMs = Date.parse('2026-12-16T15:45:00+09:00');
  t.mock.timers.enable({ apis: ['Date'], now: fixedNowMs });
  t.after(() => t.mock.timers.reset());

  const tmpDir = mkdtempSync(join(tmpdir(), 'gon-issue480-observability-'));
  const dbPath = join(tmpDir, 'workspace.sqlite');
  const store = new Store(dbPath);

  const CANARY_BROKER_ID = '0012345';
  const CANARY_ORIG_BROKER_ID = '0011111';
  const CANARY_ORG = '09125';
  const CANARY_REQ_ID = 'a1b2c3d4-e5f6-4789-89ab-cdef01234567';

  let kisFetchCalls = 0;
  let brokerOrdersPayload: Array<Record<string, string>> = [];

  const mockTransport: typeof fetch = async (input) => {
    kisFetchCalls += 1;
    const pathname = new URL(String(input)).pathname;
    if (pathname === '/oauth2/tokenP') {
      return Response.json({ access_token: 'MOCK_TOKEN_480', expires_in: 86_400 });
    }
    if (pathname.endsWith('/inquire-balance')) {
      return Response.json({
        rt_cd: '0',
        output1: [],
        output2: [
          {
            dnca_tot_amt: '7459030',
            nxdy_excc_amt: '7459030',
            prvs_rcdl_excc_amt: '9896805',
            tot_evlu_amt: '9896805',
          },
        ],
      });
    }
    if (pathname.endsWith('/inquire-daily-ccld')) {
      return Response.json({
        rt_cd: '0',
        output1: brokerOrdersPayload,
      });
    }
    throw new Error(`예상치 못한 KIS 호출: ${pathname}`);
  };

  const kis = new KisClient(
    { key: 'KIS_KEY_480_TEST', secret: 'KIS_SEC_480_TEST', account: '50123456', product: '01' },
    mockTransport,
    0,
    undefined,
    () => fixedNowMs,
  );
  const accountFp = kis.accountFingerprint();

  // 한국전력(015760, KOSPI 주식) 마스터 등록 -> 매도 거래세 20bps(4,886원), 수수료 1.5bps(367원)
  store.saveMasters([
    {
      exchange: 'KOSPI',
      source: 'https://new.real.download.dws.co.kr/common/master/kospi_code.mst.zip',
      sha256: 'b'.repeat(64),
      collectedAt: '2026-12-15T08:00:00.000Z',
      rows: [
        {
          code: '015760',
          isin: 'KR7015760002',
          name: '한국전력',
          exchange: 'KOSPI',
          kind: 'stock',
          group: 'ST',
          sector: '전력',
          tradingHalted: false,
          liquidation: false,
        },
        {
          code: '005930',
          isin: 'KR7005930003',
          name: '삼성전자',
          exchange: 'KOSPI',
          kind: 'stock',
          group: 'ST',
          sector: '반도체',
          tradingHalted: false,
          liquidation: false,
        },
        {
          code: '000660',
          isin: 'KR7000660001',
          name: 'SK하이닉스',
          exchange: 'KOSPI',
          kind: 'stock',
          group: 'ST',
          sector: '반도체',
          tradingHalted: false,
          liquidation: false,
        },
        {
          code: '035420',
          isin: 'KR7035420009',
          name: 'NAVER',
          exchange: 'KOSPI',
          kind: 'stock',
          group: 'ST',
          sector: '서비스',
          tradingHalted: false,
          liquidation: false,
        },
      ],
    },
  ]);

  // 로컬 원장에 requestId·brokerId·organization 귀속 주문을 저장해 broker_executions에 requestId가 채워지게 구성
  store.savePaper({
    requestId: CANARY_REQ_ID,
    code: '015760',
    side: 'sell',
    qty: 89,
    price: 27_350,
    createdAt: '2026-12-16T00:00:30.000Z',
    tradeDate: '20261216',
    status: 'accepted',
    brokerId: '12345', // 선행 0 없는 정규화 ID
    organization: '9125', // 선행 0 없는 정규화 조직번호
    filled: 0,
    remaining: 89,
    message: '접수',
  });

  // pending_match 유예 케이스 재현용: brokerId 미확정 로컬 sending 주문(035420 매수 4주)
  store.savePaper({
    requestId: 'b2c3d4e5-f6a7-4890-8abc-def012345678',
    code: '035420',
    side: 'buy',
    qty: 4,
    price: 200_000,
    createdAt: '2026-12-16T06:44:00.000Z',
    tradeDate: '20261216',
    status: 'sending',
    filled: 0,
    remaining: 4,
    message: '전송 중',
  });

  store.saveAutopilotDailyClose(
    accountFp,
    '2026-12-16',
    {
      day: '2026-12-16',
      completedAt: '2026-12-16T06:45:00.000Z',
      completeness: 'complete',
      completenessNote: null,
      baselineUnverified: false,
      baselineEquity: 9_900_000,
      closingEquity: 9_896_805,
      closingCash: 7_459_030,
      closingSettlementCash: 9_896_805,
      closingNextDayCash: 7_459_030,
      estimatedCostWon: 5_253,
      pnlAmount: -3_195,
      pnlPct: -0.03227,
      ordersCount: 1,
      filledBuyCount: 0,
      filledSellCount: 1,
      carriedPositions: [],
      syncTriggered: false,
      syncStatus: 'skipped',
      journalId: null,
    },
    '2026-12-16T06:45:00.000Z',
  );

  const srv = await startTestServer(store, kis);
  try {
    brokerOrdersPayload = [
      // (1) 정상 전량 체결 + 선행 0(odno="0012345", ord_gno_brno="09125", orgn_odno="0011111") 매칭
      {
        odno: CANARY_BROKER_ID,
        orgn_odno: CANARY_ORIG_BROKER_ID,
        ord_dt: '20261216',
        ord_tmd: '090039',
        pdno: '015760',
        prdt_name: '한국전력',
        sll_buy_dvsn_cd: '01',
        ord_qty: '89',
        ord_unpr: '27350',
        tot_ccld_qty: '89',
        tot_ccld_amt: '2443000',
        avg_prvs: '27449', // KIS 반올림 값 대신 exec.derivedAvgPrice(2443000/89)가 우선 채택되어야 함
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: CANARY_ORG,
      },
      // (2) 미체결 주문(filled === 0) -> qty, filled=0만 노출하고 fillAmount/avgFillPrice/비용 3종 모두 생략
      {
        odno: '0022222',
        ord_dt: '20261216',
        ord_tmd: '101500',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02',
        ord_qty: '5',
        ord_unpr: '70000',
        tot_ccld_qty: '0',
        rmn_qty: '5',
        cncl_yn: 'N',
        ord_gno_brno: CANARY_ORG,
      },
      // (3) tot_ccld_amt="0" 유예(pending_zero_amt) -> 체결 원장 미기록 및 비용/체결가/체결금액 0원 위장 없이 모두 생략
      {
        odno: '0033333',
        ord_dt: '20261216',
        ord_tmd: '111000',
        pdno: '000660',
        prdt_name: 'SK하이닉스',
        sll_buy_dvsn_cd: '02',
        ord_qty: '2',
        ord_unpr: '170000',
        tot_ccld_qty: '2',
        tot_ccld_amt: '0',
        avg_prvs: '170000',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: CANARY_ORG,
      },
      // (4) pending_match 외부 유예 행(로컬 sending 주문과 시각·수량 겹침) -> broker_executions 미기록이므로 비용 3종 생략
      {
        odno: '0044444',
        ord_dt: '20261216',
        ord_tmd: '154410',
        pdno: '035420',
        prdt_name: 'NAVER',
        sll_buy_dvsn_cd: '02',
        ord_qty: '4',
        ord_unpr: '200000',
        tot_ccld_qty: '4',
        tot_ccld_amt: '800000',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: CANARY_ORG,
      },
    ];

    // 수동 계좌·주문 대조(POST /api/kis/orders) 실행으로 server 내부 paper.refresh() 트리거
    const refreshRes = await fetch(`${srv.url}/api/kis/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Workbench': 'local' },
      body: '{}',
    });
    assert.equal(refreshRes.status, 200);

    // broker_executions에는 정규화된 organization="9125", broker_id="12345"로 015760 1건만 기록되어야 함
    const storedExecs = store.listLatestBrokerExecutionsByDay(accountFp, '20261216');
    assert.equal(storedExecs.length, 1);
    assert.equal(storedExecs[0]!.organization, '9125');
    assert.equal(storedExecs[0]!.brokerId, '12345');
    assert.equal(storedExecs[0]!.requestId, CANARY_REQ_ID);

    // riskSnapshot() / GET /api/state 호출 전후 외부 KIS 호출 0건 · SQLite DB 쓰기 0건 검증
    const callsBeforeRead = kisFetchCalls;
    const inspectorDb = new DatabaseSync(dbPath, { readOnly: true });
    let dataVersionBefore = 0;
    let dataVersionAfter = 0;
    try {
      const dvRowBefore = inspectorDb.prepare('PRAGMA data_version').get() as { data_version: number };
      dataVersionBefore = dvRowBefore.data_version;

      const stateHttpRes = await fetch(`${srv.url}/api/state`);
      assert.equal(stateHttpRes.status, 200);
      const rawStateJson = (await stateHttpRes.json()) as Record<string, unknown>;

      const autopilotHttpRes = await fetch(`${srv.url}/api/autopilot`);
      assert.equal(autopilotHttpRes.status, 200);
      const rawAutopilotJson = (await autopilotHttpRes.json()) as Record<string, unknown>;

      const dvRowAfter = inspectorDb.prepare('PRAGMA data_version').get() as { data_version: number };
      dataVersionAfter = dvRowAfter.data_version;
      assert.equal(kisFetchCalls, callsBeforeRead, 'GET /api/state 및 riskSnapshot()은 외부 KIS 호출이 0건이어야 한다');
      assert.equal(dataVersionAfter, dataVersionBefore, 'riskSnapshot()은 SQLite 쓰기 트랜잭션이 0건이어야 한다');

      // [조건 1] 민감 식별자 키(brokerId, originalBrokerId, organization, requestId, accountFingerprint) 부재 검증
      const rawPaperRisk = rawStateJson.paperRisk as { orders: { rows: Array<Record<string, unknown>> } };
      assert.ok(rawPaperRisk?.orders?.rows);
      assert.equal(rawPaperRisk.orders.rows.length, 4);

      assertNoForbiddenKeysDeep(rawPaperRisk.orders.rows, 'GET /api/state -> paperRisk.orders.rows');
      assertNoForbiddenKeysDeep(rawStateJson.autopilot, 'GET /api/state -> autopilot');
      assertNoForbiddenKeysDeep(rawAutopilotJson, 'GET /api/autopilot');

      for (const row of rawPaperRisk.orders.rows) {
        for (const k of Object.keys(row)) {
          assert.equal(
            ALLOWED_PAPER_RISK_ORDER_ROW_KEYS.has(k),
            true,
            `화이트리스트 외 필드(${k})가 paperRisk.orders.rows에 포함되면 안 된다`,
          );
        }
      }
      const serializedRows = JSON.stringify(rawPaperRisk.orders.rows);
      assert.equal(serializedRows.includes('12345'), false);
      assert.equal(serializedRows.includes('11111'), false);
      assert.equal(serializedRows.includes('9125'), false);
      assert.equal(serializedRows.includes(CANARY_REQ_ID), false);
      assert.equal(serializedRows.includes(accountFp), false);

      // [조건 3 & 5-4] 프론트엔드 App.tsx와 동일하게 stateSnapshotSchema.parse 통과 및 7개 신규 optional 필드 무손실 보존 확인
      const parsedState = stateSnapshotSchema.parse(rawStateJson);
      const parsedAutopilot = paperAutopilotSnapshotSchema.parse(rawAutopilotJson);
      assert.equal(parsedAutopilot.dailyClose?.closingNextDayCash, 7_459_030);
      assert.equal(parsedAutopilot.dailyClose?.estimatedCostWon, 5_253);

      const rows = parsedState.paperRisk!.orders!.rows;
      // 행 (1): 015760 89주 정상 매도 체결 + 선행 0 normId 조인
      assert.deepEqual(rows[0], {
        code: '015760',
        side: 'sell',
        price: 27_350,
        remaining: 0,
        cancelled: false,
        qty: 89,
        filled: 89,
        fillAmount: 2_443_000,
        avgFillPrice: 2_443_000 / 89, // 조기 반올림 없는 derivedAvgPrice 우선
        estimatedFeeWon: 367,
        estimatedTaxWon: 4_886,
        costSource: 'estimated',
      });

      // 행 (2): 005930 미체결(filled === 0)
      assert.deepEqual(rows[1], {
        code: '005930',
        side: 'buy',
        price: 70_000,
        remaining: 5,
        cancelled: false,
        qty: 5,
        filled: 0,
      });
      assert.equal('fillAmount' in rows[1]!, false);
      assert.equal('avgFillPrice' in rows[1]!, false);
      assert.equal('estimatedFeeWon' in rows[1]!, false);
      assert.equal('estimatedTaxWon' in rows[1]!, false);
      assert.equal('costSource' in rows[1]!, false);

      // 행 (3): 000660 pending_zero_amt -> 체결금액 0원 위장 없이 체결가·체결금액·비용 모두 생략
      assert.deepEqual(rows[2], {
        code: '000660',
        side: 'buy',
        price: 170_000,
        remaining: 0,
        cancelled: false,
        qty: 2,
        filled: 2,
      });

      // 행 (4): 035420 pending_match -> 체결 원장 스냅샷 미확정이므로 비용 3종 모두 생략, 단 자체 체결금액·평균단가 폴백은 조기 반올림 없이 보존
      assert.deepEqual(rows[3], {
        code: '035420',
        side: 'buy',
        price: 200_000,
        remaining: 0,
        cancelled: false,
        qty: 4,
        filled: 4,
        fillAmount: 800_000,
        avgFillPrice: 200_000,
      });
      assert.equal('estimatedFeeWon' in rows[3]!, false);
      assert.equal('estimatedTaxWon' in rows[3]!, false);
      assert.equal('costSource' in rows[3]!, false);
    } finally {
      inspectorDb.close();
    }
  } finally {
    await srv.close();
    store.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('#480 조건 2·3·5: projectPaperRiskOrderRow 순수 계약 — quantityInconsistent(malformed qty<=0 포함), 부분/미완 원장(cumFilledQty !== row.filled), contradiction 차단, avgFillPrice 3단 우선순위 및 직접 riskSnapshot() DB 무쓰기', () => {
  const sampleExec: BrokerExecutionRecord = {
    id: 1,
    accountFingerprint: 'fp-secret-canary',
    requestId: 'req-secret-canary',
    tradeDate: '20261216',
    organization: '9125',
    brokerId: '12345',
    originalBrokerId: '11111',
    code: '015760',
    side: 'sell',
    assetKind: 'stock',
    orderType: 'limit',
    orderPrice: 27_350,
    cumFilledQty: 40, // 부분체결 중간 스냅샷(40주)
    deltaFilledQty: 40,
    cumFilledAmtWon: 1_098_000,
    deltaFilledAmtWon: 1_098_000,
    derivedAvgPrice: 27_450,
    priceSource: 'derived_avg',
    cumEstimatedFeeWon: 165,
    deltaEstimatedFeeWon: 165,
    cumEstimatedTaxWon: 2_196,
    deltaEstimatedTaxWon: 2_196,
    costSource: 'estimated',
    decisionQuotePrice: null,
    decisionMidPrice: null,
    decisionQuoteSource: null,
    decisionQuoteUnavailableReason: 'MANUAL_ORDER',
    strategyId: null,
    signalSource: 'manual',
    observedAt: '2026-12-16T00:00:39.000Z',
  };

  // (a) 부분/미완 원장 스냅샷(exec.cumFilledQty=40 !== row.filled=89): 구 부분체결 비용(165/2,196) 절대 혼합 금지!
  const row89MissingAmt: BrokerOrder = {
    brokerId: '0012345',
    originalBrokerId: '0011111',
    organization: '09125',
    date: '20261216',
    code: '015760',
    name: '한국전력',
    side: 'sell',
    qty: 89,
    price: 27_350,
    filled: 89,
    remaining: 0,
    cancelled: false,
    avgFillPrice: 27_449.44, // exec 불일치 + fillAmount 부재 시 3순위 row.avgFillPrice 폴백
  };
  const partialMismatchProjected = projectPaperRiskOrderRow(row89MissingAmt, sampleExec);
  assert.deepEqual(partialMismatchProjected, {
    code: '015760',
    side: 'sell',
    price: 27_350,
    remaining: 0,
    cancelled: false,
    qty: 89,
    filled: 89,
    avgFillPrice: 27_449.44,
  });
  assertNoForbiddenKeysDeep(partialMismatchProjected, 'partialMismatchProjected');

  // (b) quantityInconsistent === true (malformedRequiredField로 qty === 0 및 filled > 0 오염 포함) -> 7개 확장 필드 전수 생략 및 스키마 파싱 통과
  const malformedRow: BrokerOrder = {
    brokerId: '0012345',
    organization: '09125',
    date: '20261216',
    code: '015760',
    name: '한국전력',
    side: 'sell',
    qty: 0,
    price: 27_350,
    filled: 40,
    fillAmount: 1_098_000,
    avgFillPrice: 27_450,
    remaining: 0,
    cancelled: false,
    quantityInconsistent: true,
  };
  const malformedProjected = projectPaperRiskOrderRow(malformedRow, sampleExec);
  assert.deepEqual(malformedProjected, {
    code: '015760',
    side: 'sell',
    price: 27_350,
    remaining: 0,
    cancelled: false,
  });
  const parsedSnap = paperRiskSnapshotSchema.parse({
    day: '20261216',
    baselineEquity: null,
    unresolvedCount: 0,
    orders: {
      observedAt: '2026-12-16T00:01:00.000Z',
      rows: [malformedProjected, partialMismatchProjected],
    },
  });
  assert.equal(parsedSnap.orders?.rows.length, 2);

  // (c) 동일 수량(40주)이나 금액 모순(CUM_AMT_MISMATCH_AT_SAME_QTY: row.fillAmount !== exec.cumFilledAmtWon) -> Fail-Closed 전수 생략
  const amtMismatchRow: BrokerOrder = {
    ...row89MissingAmt,
    qty: 40,
    filled: 40,
    fillAmount: 999_000, // exec.cumFilledAmtWon(1_098_000)과 불일치
  };
  const amtMismatchProjected = projectPaperRiskOrderRow(amtMismatchRow, sampleExec);
  assert.deepEqual(amtMismatchProjected, {
    code: '015760',
    side: 'sell',
    price: 27_350,
    remaining: 0,
    cancelled: false,
    qty: 40,
    filled: 40,
  });

  // (d) costSource가 'estimated'가 아닌 원장 행은 비용 3종을 모두 생략해야 함
  const nonEstimatedExec: BrokerExecutionRecord = {
    ...sampleExec,
    costSource: 'unknown_source',
  };
  const exactQtyRow: BrokerOrder = {
    ...row89MissingAmt,
    qty: 40,
    filled: 40,
    fillAmount: 1_098_000,
  };
  const nonEstProjected = projectPaperRiskOrderRow(exactQtyRow, nonEstimatedExec);
  assert.equal(nonEstProjected.fillAmount, 1_098_000);
  assert.equal(nonEstProjected.avgFillPrice, 27_450);
  assert.equal('estimatedFeeWon' in nonEstProjected, false);
  assert.equal('estimatedTaxWon' in nonEstProjected, false);
  assert.equal('costSource' in nonEstProjected, false);

  // (e) computeDailyCloseEstimatedCostWon: cumFilledQty !== row.filled 불완전 스냅샷 1건 존재 및 정규화 키 중복(#483 Nit 2) 시 Fail-Closed null
  assert.equal(computeDailyCloseEstimatedCostWon([row89MissingAmt], [sampleExec]), null);
  assert.equal(computeDailyCloseEstimatedCostWon([], []), 0);
  assert.equal(computeDailyCloseEstimatedCostWon([exactQtyRow], [sampleExec]), 165 + 2_196);
  assert.equal(
    computeDailyCloseEstimatedCostWon([exactQtyRow], [sampleExec, { ...sampleExec, id: 2, organization: '09125', brokerId: '0012345' }]),
    null,
  );

  // (f) [#483 Minor 1] projectPaperRiskOrderRow 단독 호출 시 비동일수량 모순(수량 감소·증분 금액 비증가·거래일 불일치·취소+잔량 모순) Fail-Closed 생략
  assert.deepEqual(projectPaperRiskOrderRow({ ...exactQtyRow, qty: 40, filled: 20, remaining: 20, fillAmount: 549_000, avgFillPrice: 27_450 }, sampleExec), {
    code: '015760', side: 'sell', price: 27_350, remaining: 20, cancelled: false, qty: 40, filled: 20,
  });
  assert.deepEqual(projectPaperRiskOrderRow({ ...exactQtyRow, qty: 89, filled: 50, remaining: 39, fillAmount: 1_098_000, avgFillPrice: 21_960 }, sampleExec), {
    code: '015760', side: 'sell', price: 27_350, remaining: 39, cancelled: false, qty: 89, filled: 50,
  });
  assert.deepEqual(projectPaperRiskOrderRow({ ...exactQtyRow, date: '20261215' }, sampleExec), {
    code: '015760', side: 'sell', price: 27_350, remaining: 0, cancelled: false, qty: 40, filled: 40,
  });
  assert.deepEqual(projectPaperRiskOrderRow({ ...exactQtyRow, remaining: 5, cancelled: true }, undefined), {
    code: '015760', side: 'sell', price: 27_350, remaining: 5, cancelled: true, qty: 40, filled: 40,
  });
});

test('#483(#482 후속): 미결 !matched 모순 행 blockedRiskRowExecKeys 차단 · riskOrders.rows o.date===day 대칭 가드 · sqlite_autoindex_broker_executions_1 플랜 확인', async (t) => {
  const fixedNowMs = Date.parse('2026-12-16T11:30:00+09:00');
  t.mock.timers.enable({ apis: ['Date'], now: fixedNowMs });
  t.after(() => t.mock.timers.reset());

  const tmpDir = mkdtempSync(join(tmpdir(), 'gon-issue483-paper-risk-'));
  const store = new Store(join(tmpDir, 'workspace.sqlite'));
  let dailyPayload: Array<Record<string, string>> = [];
  const kis = new KisClient(
    { key: 'K483', secret: 'S483', account: '50123456', product: '01' },
    async (input) => {
      const pathname = new URL(String(input)).pathname;
      if (pathname === '/oauth2/tokenP') return Response.json({ access_token: 'T483', expires_in: 86_400 });
      if (pathname.endsWith('/inquire-balance')) return Response.json({ rt_cd: '0', output1: [], output2: [{ dnca_tot_amt: '9000000', tot_evlu_amt: '9000000' }] });
      if (pathname.endsWith('/inquire-daily-ccld')) return Response.json({ rt_cd: '0', output1: dailyPayload });
      throw new Error(`Unexpected: ${pathname}`);
    },
    0, undefined, () => fixedNowMs,
  );
  const paper = new PaperBroker(store, kis);

  try {
    const rawDb = (store as unknown as { db: DatabaseSync }).db;
    const planRows = rawDb.prepare(
      `EXPLAIN QUERY PLAN SELECT * FROM (
         SELECT *, ROW_NUMBER() OVER (PARTITION BY organization, broker_id ORDER BY cum_filled_qty DESC, id DESC) AS rn
         FROM broker_executions WHERE account_fingerprint = ? AND trade_date = ?
       ) WHERE rn = 1 ORDER BY id ASC`,
    ).all('fp', '20261216') as Array<{ detail?: string }>;
    assert.ok(planRows.some((r) => String(r.detail ?? '').includes('sqlite_autoindex_broker_executions_1')));

    store.savePaper({
      requestId: 'c3d4e5f6-a7b8-4901-8cde-f01234567891', code: '005930', side: 'buy', qty: 10, price: 70_000,
      createdAt: '2026-12-16T01:00:00.000Z', tradeDate: '20261216', status: 'accepted',
      brokerId: '55555', organization: '9125', filled: 0, remaining: 10, message: '접수',
    });

    dailyPayload = [{
      odno: '0055555', ord_dt: '20261216', ord_tmd: '100000', pdno: '005930', prdt_name: '삼성전자',
      sll_buy_dvsn_cd: '02', ord_qty: '10', ord_unpr: '70000', tot_ccld_qty: '4', tot_ccld_amt: '280000',
      rmn_qty: '6', cncl_yn: 'N', ord_gno_brno: '09125',
    }];
    await paper.refresh(true);
    const firstRows = paper.riskSnapshot().orders?.rows ?? [];
    assert.equal(firstRows.length, 1);
    assert.equal(firstRows[0]?.fillAmount, 280_000);
    assert.equal(firstRows[0]?.costSource, 'estimated');

    dailyPayload = [
      {
        odno: '0055555', ord_dt: '20261216', ord_tmd: '100000', pdno: '005930', prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02', ord_qty: '10', ord_unpr: '71000', tot_ccld_qty: '4', tot_ccld_amt: '280000',
        avg_prvs: '70000', rmn_qty: '6', cncl_yn: 'N', ord_gno_brno: '09125',
      },
      {
        odno: '0055555', ord_dt: '20261215', ord_tmd: '140000', pdno: '005930', prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02', ord_qty: '4', ord_unpr: '70000', tot_ccld_qty: '4', tot_ccld_amt: '280000',
        avg_prvs: '70000', rmn_qty: '0', cncl_yn: 'N', ord_gno_brno: '09125',
      },
    ];
    await paper.refresh(true);
    assert.equal(store.paperOrders()[0]?.status, 'unknown');
    const secondRows = paper.riskSnapshot().orders?.rows ?? [];
    assert.equal(secondRows.length, 2);
    for (const projectedRow of secondRows) {
      assert.equal('fillAmount' in projectedRow, false);
      assert.equal('avgFillPrice' in projectedRow, false);
      assert.equal('estimatedFeeWon' in projectedRow, false);
      assert.equal('estimatedTaxWon' in projectedRow, false);
      assert.equal('costSource' in projectedRow, false);
    }
  } finally {
    kis.close();
    store.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('#480 조건 5-4: buildPerformanceSnapshot은 최소 필드 paperRisk.orders.rows 및 신규 dailyClose(closingNextDayCash, estimatedCostWon) 포함 시 무회귀 동작한다', () => {
  const store = new Store(':memory:');
  const kis = new KisClient(
    { key: 'K', secret: 'S', account: '50123456', product: '01' },
    async () => {
      throw new Error('buildPerformanceSnapshot must not call KIS');
    },
    0,
  );
  const fp = kis.accountFingerprint();
  const closeRecord = paperAutopilotDailyCloseSchema.parse({
    day: '2026-12-16',
    completedAt: '2026-12-16T06:45:00.000Z',
    completeness: 'complete',
    completenessNote: null,
    baselineUnverified: false,
    baselineEquity: 9_900_000,
    closingEquity: 9_896_805,
    closingCash: 7_459_030,
    closingSettlementCash: 9_896_805,
    closingNextDayCash: 7_459_030,
    estimatedCostWon: 5_253,
    pnlAmount: -3_195,
    pnlPct: -0.03227,
    ordersCount: 1,
    filledBuyCount: 0,
    filledSellCount: 1,
    carriedPositions: [],
    syncTriggered: false,
    syncStatus: 'skipped',
    journalId: null,
  });
  store.saveAutopilotDailyClose(fp, '2026-12-16', closeRecord, '2026-12-16T06:45:00.000Z');

  try {
    const snap = buildPerformanceSnapshot(
      {
        store,
        getAccountFingerprint: () => fp,
        getConnection: () => ({
          ...kis.connection(),
          configured: true,
          connected: true,
          balance: {
            cash: 7_459_030,
            totalEquity: 9_896_805,
            settlementCash: 9_896_805,
            nextDayCash: 7_459_030,
            positions: [],
          },
        }),
        getAutopilotSnapshot: () => ({
          revision: 1,
          armed: false,
          armedAt: null,
          phase: 'post_close_done',
          wsMode: 'idle',
          haltReason: null,
          day: '2026-12-16',
          calendarFresh: true,
          calendarWarning: null,
          policy: { ...DEFAULT_PAPER_AUTOPILOT_POLICY },
          effectiveLimits: {
            maxOrderAmount: 1_000_000,
            maxPositionAmount: 2_500_000,
            dailyLossLimit: 300_000,
            minCashReservePct: 15,
            maxPositions: 3,
            ledgerOrderCount: 1,
            ledgerBuyAllowed: false,
            ledgerProtectiveExitSlotsRemaining: 50,
          },
          lossLatch: {
            day: '2026-12-16',
            baselineEquity: 9_900_000,
            currentEquity: 9_896_805,
            drawdown: 3_195,
            dailyLossLimit: 300_000,
            locked: false,
          },
          session: {
            hasKisCredentials: true,
            hasHtsId: false,
            wsOwned: false,
            socketOwner: null,
            subscribedCodes: [],
            reconciledAt: null,
            lastDefensePollAt: null,
          },
          signalBook: null,
          positions: [],
          dailyClose: closeRecord,
          events: [],
          message: '',
        }),
        getPaperRiskSnapshot: () => ({
          day: '20261216',
          baselineEquity: 9_900_000,
          unresolvedCount: 0,
          orders: {
            observedAt: '2026-12-16T06:45:00.000Z',
            // 최소 5필드 픽스처
            rows: [{ code: '015760', side: 'sell', price: 27_350, remaining: 0, cancelled: false }],
          },
        }),
        now: () => new Date('2026-12-16T06:46:00.000Z'),
      },
      { mode: 'kis', range: 'all' },
    );
    assert.equal(snap.mode, 'kis');
    assert.equal(snap.summary.currentEquity, 9_896_805);
    assert.equal(snap.summary.baselineEquity, 9_900_000);
  } finally {
    store.close();
  }
});
