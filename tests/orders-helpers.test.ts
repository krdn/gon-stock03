import { test } from 'node:test';
import assert from 'node:assert/strict';
import { initialState } from '../shared/fixtures.ts';
import type { Order } from '../shared/model.ts';
import { emptyStatus } from '../shared/status.ts';
import {
  buildDemoExportCsv,
  buildDemoExportPayload,
  buildInstrumentNameIndex,
  buildKisExportCsv,
  buildKisExportPayload,
  buildOrdersExportFilename,
  buildOrdersSearchParams,
  computeDemoOrdersSummary,
  computeKisOrdersSummary,
  escapeCsvCell,
  filterAndSortDemoOrders,
  filterAndSortKisOrders,
  formatKisAverageFillPrice,
  formatKisOrderOrigin,
  formatKisOrderOriginDetail,
  formatKstDateTime,
  formatTradeDate,
  getOrdersTopBadgeLabel,
  getSnapshotStateLabel,
  isPeriodFilterUnavailable,
  isTradeDateWithinPeriod,
  paginateOrders,
  parseAuditTimelineStrict,
  parseOrderStatus,
  parseOrderView,
  parseOrderViewFromSearch,
  resolveKisOrderName,
  resolveKisOrderOrigin,
  resolveKisSnapshotState,
  resolveOrdersShortcutAction,
  resolvePeriodFilterState,
  selectDemoWorkspaceProps,
  selectKisWorkspaceProps,
  shallowPropsEqual,
  shiftKstTradeDate,
  toKstTradeDate,
  validateDemoCancelSuccessBody,
  validateDemoReviseSuccessBody,
  type LedgerOrder,
  type OrdersFilterCriteria,
  type OrdersSubscriberInput,
} from '../src/pages/orders-helpers.ts';

function makeKisOrder(overrides: Partial<LedgerOrder> = {}): LedgerOrder {
  return {
    requestId: '11111111-1111-4111-8111-111111111111',
    code: '005930',
    side: 'buy',
    qty: 3,
    price: 70_000,
    createdAt: '2026-11-15T01:00:00.000Z',
    tradeDate: '20261115',
    status: 'accepted',
    brokerId: '00001234',
    filled: 0,
    remaining: 3,
    ...overrides,
  };
}

function makeDemoOrder(overrides: Partial<Order> = {}): Order {
  return {
    id: 'demo-1',
    requestId: 'req-demo-1',
    code: '005930',
    side: 'buy',
    qty: 2,
    price: 70_000,
    status: 'pending',
    createdAt: '2026-11-15T01:00:00.000Z',
    source: 'manual',
    fee: 0,
    orderType: 'LIMIT',
    ...overrides,
  };
}

const defaultCriteria: OrdersFilterCriteria = {
  query: '',
  status: 'all',
  side: 'all',
  source: 'all',
  orderType: 'all',
  period: 'all',
  sort: 'default',
  referenceKstDate: '20261115',
};

test('URL view/status 파서와 직렬화는 KIS 기본과 DEMO view=demo 유지를 보장한다', () => {
  assert.equal(parseOrderView(null), 'kis');
  assert.equal(parseOrderView(undefined), 'kis');
  assert.equal(parseOrderView(''), 'kis');
  assert.equal(parseOrderView('bad'), 'kis');
  assert.equal(parseOrderView('kis'), 'kis');
  assert.equal(parseOrderView('history'), 'history');
  assert.equal(parseOrderView('demo'), 'demo');

  assert.equal(parseOrderViewFromSearch(''), 'kis');
  assert.equal(parseOrderViewFromSearch('?view=unknown&status=pending'), 'kis');
  assert.equal(parseOrderViewFromSearch('?view=demo&status=pending'), 'demo');
  assert.equal(parseOrderViewFromSearch('?view=history'), 'history');

  assert.equal(parseOrderStatus('demo', 'pending'), 'pending');
  assert.equal(parseOrderStatus('demo', 'partial'), 'all');
  assert.equal(parseOrderStatus('kis', 'partial'), 'partial');
  assert.equal(parseOrderStatus('kis', 'pending'), 'all');
  assert.equal(parseOrderStatus('history', 'unknown'), 'unknown');
  assert.equal(parseOrderStatus('history', 'bad'), 'all');

  // DEMO 내 status 변경·초기화 시에도 반드시 view=demo 유지
  const demoPending = buildOrdersSearchParams(new URLSearchParams('view=demo'), 'demo', 'pending');
  assert.equal(demoPending.toString(), 'view=demo&status=pending');

  const demoAll = buildOrdersSearchParams(demoPending, 'demo', 'all');
  assert.equal(demoAll.toString(), 'view=demo');

  const switchedToKis = buildOrdersSearchParams(demoPending, 'kis', 'all');
  assert.equal(switchedToKis.toString(), 'view=kis');

  const switchedToHistory = buildOrdersSearchParams(new URLSearchParams('view=kis&status=partial'), 'history', 'unknown');
  assert.equal(switchedToHistory.toString(), 'view=history&status=unknown');

  assert.equal(getOrdersTopBadgeLabel('kis'), 'KIS 모의 · 현재 원장');
  assert.equal(getOrdersTopBadgeLabel('history'), 'KIS 모의 · 지난 실행');
  assert.equal(getOrdersTopBadgeLabel('demo'), 'DEMO 연습 · 합성 원장');
});

test('KST 포맷터와 거래일 경계는 00시·무효값·윤년·자정 경계를 정확히 처리한다', () => {
  // UTC 15:00:00Z = 다음 날 KST 00:00:00 (24시가 아닌 00시)
  const midnightText = formatKstDateTime('2026-11-15T15:00:00.000Z');
  assert.match(midnightText, /2026\.\s*11\.\s*16\.\s*00:00:00/);
  assert.equal(toKstTradeDate('2026-11-15T14:59:59.999Z'), '20261115');
  assert.equal(toKstTradeDate('2026-11-15T15:00:00.000Z'), '20261116');

  // 무효 입력은 Invalid Date 대신 fallback 반환
  assert.equal(formatKstDateTime('not-a-date'), '미확인');
  assert.equal(formatKstDateTime(''), '미확인');
  assert.equal(formatKstDateTime(null), '미확인');
  assert.equal(formatKstDateTime(Number.NaN), '미확인');
  assert.equal(formatKstDateTime('not-a-date', '시각 미확인'), '시각 미확인');

  // YYYYMMDD 포맷 및 윤년/연도 경계 이동
  assert.equal(formatTradeDate('20261115'), '2026-11-15');
  assert.equal(formatTradeDate('invalid'), 'invalid');
  assert.equal(formatTradeDate(undefined), '미확인');
  assert.equal(shiftKstTradeDate('20240301', -1), '20240229');
  assert.equal(shiftKstTradeDate('20260101', -1), '20251231');
  assert.equal(shiftKstTradeDate('20260230', -1), null);

  // KST 기간 필터 경계(today / 7d / 30d)
  assert.equal(isTradeDateWithinPeriod('20261115', 'today', '20261115'), true);
  assert.equal(isTradeDateWithinPeriod('20261114', 'today', '20261115'), false);
  assert.equal(isTradeDateWithinPeriod('20261109', '7d', '20261115'), true);
  assert.equal(isTradeDateWithinPeriod('20261108', '7d', '20261115'), false);
  assert.equal(isTradeDateWithinPeriod('20261017', '30d', '20261115'), true);
  assert.equal(isTradeDateWithinPeriod('20261016', '30d', '20261115'), false);
});

test('평균 체결단가·종목명 우선순위·출처 판정은 미확인 근거를 추론하지 않는다', () => {
  // 근거 있는 소수점 평균은 표시 시점에만 반올림
  const avgFractional = formatKisAverageFillPrice({ filled: 2, fillAmount: 199 });
  assert.equal(avgFractional.raw, 99.5);
  assert.equal(avgFractional.rounded, 100);
  assert.equal(avgFractional.text, '100원');

  // 체결은 있으나 fillAmount 없으면 지정가로 대체하지 않고 미확인
  const avgUnconfirmed = formatKisAverageFillPrice({ filled: 2, fillAmount: undefined });
  assert.equal(avgUnconfirmed.raw, undefined);
  assert.equal(avgUnconfirmed.text, '미확인');

  // 미체결(filled=0)은 대시 표시
  const avgNoFill = formatKisAverageFillPrice({ filled: 0, fillAmount: undefined });
  assert.equal(avgNoFill.text, '—');

  // 종목명 우선순위: instrumentName > nameIndex > code
  const nameIndex = buildInstrumentNameIndex([{ code: '005930', name: '삼성전자(데모)' }]);
  assert.equal(resolveKisOrderName({ code: '005930', instrumentName: '삼성전자' }, nameIndex), '삼성전자');
  assert.equal(resolveKisOrderName({ code: '005930' }, nameIndex), '삼성전자(데모)');
  assert.equal(resolveKisOrderName({ code: '999999' }, nameIndex), '999999');

  // 출처 판정: 구형 DB(origin undefined + strategy 없음)는 manual 단정 금지 -> unknown
  assert.equal(resolveKisOrderOrigin({ origin: 'morning' }), 'morning');
  assert.equal(formatKisOrderOrigin({ origin: 'morning' }), '장전 포트폴리오');
  assert.equal(resolveKisOrderOrigin({ origin: 'strategy' }), 'strategy');
  assert.equal(
    resolveKisOrderOrigin({ strategy: { id: 's1', revision: 1, event: 'e1', signal: 'buy' } }),
    'strategy',
  );
  assert.equal(resolveKisOrderOrigin({ origin: 'manual' }), 'manual');
  assert.equal(formatKisOrderOrigin({ origin: 'manual' }), '수동·일반 모의 주문');
  assert.equal(resolveKisOrderOrigin({}), 'unknown');
  assert.equal(formatKisOrderOrigin({}), '출처 미확인');
});

test('다차원 필터·안정 정렬·페이지 clamp와 단일 순회 KPI 집계가 정확히 동작한다', () => {
  const nameIndex = buildInstrumentNameIndex([
    { code: '005930', name: '삼성전자' },
    { code: '000660', name: 'SK하이닉스' },
  ]);

  const kisOrders: LedgerOrder[] = [
    makeKisOrder({
      requestId: 'req-morning-1',
      code: '005930',
      side: 'buy',
      qty: 3,
      price: 70_000,
      status: 'filled',
      filled: 3,
      remaining: 0,
      fillAmount: 210_300,
      origin: 'morning',
      tradeDate: '20261115',
      createdAt: '2026-11-15T00:05:00.000Z',
    }),
    makeKisOrder({
      requestId: 'req-strat-2',
      code: '000660',
      side: 'sell',
      qty: 5,
      price: 0,
      orderType: 'market',
      status: 'partial',
      filled: 2,
      remaining: 3,
      origin: 'strategy',
      strategy: { id: 'ma-1', revision: 1, event: 'ev', signal: 'sell' },
      tradeDate: '20261110',
      createdAt: '2026-11-10T01:00:00.000Z',
    }),
    makeKisOrder({
      requestId: 'req-manual-3',
      code: '005930',
      side: 'buy',
      qty: 5,
      price: 72_000,
      status: 'unknown',
      filled: 0,
      remaining: 5,
      origin: 'manual',
      brokerId: '00009876',
      tradeDate: '20261001',
      createdAt: '2026-10-01T01:00:00.000Z',
    }),
  ];

  // 단일 순회 KIS 집계 검증 (체결 2건 중 금액 확인 1건)
  const kisSummary = computeKisOrdersSummary(kisOrders);
  assert.equal(kisSummary.total, 3);
  assert.equal(kisSummary.morning, 1);
  assert.equal(kisSummary.strategy, 1);
  assert.equal(kisSummary.manual, 1);
  assert.equal(kisSummary.confirmedFillAmount, 210_300);
  assert.equal(kisSummary.pricedFilledCount, 1);
  assert.equal(kisSummary.filledWithSharesCount, 2);
  assert.equal(kisSummary.unknown, 1);
  assert.equal(kisSummary.market, 1);
  assert.equal(kisSummary.limit, 2);

  // 출처(morning) + 기간(today) + 유형(limit) 조합 필터
  const morningFiltered = filterAndSortKisOrders(kisOrders, nameIndex, {
    ...defaultCriteria,
    source: 'morning',
    orderType: 'limit',
    period: 'today',
  });
  assert.deepEqual(morningFiltered.map(o => o.requestId), ['req-morning-1']);

  // KIS 식별자(brokerId) 및 거래일 검색
  const byBrokerId = filterAndSortKisOrders(kisOrders, nameIndex, {
    ...defaultCriteria,
    query: '00009876',
  });
  assert.deepEqual(byBrokerId.map(o => o.requestId), ['req-manual-3']);

  const byDate = filterAndSortKisOrders(kisOrders, nameIndex, {
    ...defaultCriteria,
    query: '2026-11-10',
  });
  assert.deepEqual(byDate.map(o => o.requestId), ['req-strat-2']);

  // 안정 정렬 (동일 수량 5주인 req-strat-2, req-manual-3 상대 순서 보존 + 원본 미변경)
  const snapshotBeforeSort = kisOrders.map(o => o.requestId);
  const byQtyDesc = filterAndSortKisOrders(kisOrders, nameIndex, {
    ...defaultCriteria,
    sort: 'qty-desc',
  });
  assert.deepEqual(byQtyDesc.map(o => o.requestId), ['req-strat-2', 'req-manual-3', 'req-morning-1']);
  assert.deepEqual(kisOrders.map(o => o.requestId), snapshotBeforeSort);

  // DEMO id/requestId 검색 + 단일 순회 요약
  const demoOrders: Order[] = [
    makeDemoOrder({ id: 'demo-a', requestId: 'req-alpha', qty: 2, price: 70_000, status: 'pending' }),
    makeDemoOrder({ id: 'demo-b', requestId: 'req-beta', code: '000660', side: 'sell', qty: 1, price: 100_000, filledPrice: 101_000, status: 'filled', fee: 16, tax: 202 }),
  ];
  const demoById = filterAndSortDemoOrders(demoOrders, nameIndex, { ...defaultCriteria, query: 'req-beta' });
  assert.deepEqual(demoById.map(o => o.id), ['demo-b']);
  const demoSummary = computeDemoOrdersSummary(demoOrders);
  assert.equal(demoSummary.pendingBuyReserved, 140_021);
  assert.equal(demoSummary.filledSellAmt, 101_000);
  assert.equal(demoSummary.totalFees, 16);
  assert.equal(demoSummary.totalTaxes, 202);
  assert.equal(demoSummary.totalImprovement, 1_000);

  // 페이지 clamp (45건 -> 25건 축소 시 3페이지에서 2페이지로 안전 보정)
  const items25 = Array.from({ length: 25 }, (_, i) => i + 1);
  const clamped = paginateOrders(items25, 3, '20');
  assert.equal(clamped.currentPage, 2);
  assert.equal(clamped.totalPages, 2);
  assert.equal(clamped.rangeStart, 21);
  assert.equal(clamped.rangeEnd, 25);
  assert.equal(clamped.rows.length, 5);
});

test('10회 idle 1초 tick 시 대량 주문(598건·10,000건) 필터·집계 재실행 0회 및 실제 상태 변경 시 즉시 갱신을 증명한다', () => {
  for (const count of [598, 10_000]) {
    const baseState = initialState();
    const bulkDemoOrders: Order[] = Array.from({ length: count }, (_, i) =>
      makeDemoOrder({
        id: `bulk-${i}`,
        requestId: `req-bulk-${i}`,
        code: i % 2 === 0 ? '005930' : '000660',
        side: i % 2 === 0 ? 'buy' : 'sell',
        qty: (i % 5) + 1,
        price: 70_000 + (i % 10) * 100,
        status: i % 3 === 0 ? 'pending' : i % 3 === 1 ? 'filled' : 'cancelled',
        filledPrice: i % 3 === 1 ? 70_200 : undefined,
        fee: i % 3 === 1 ? 20 : 0,
      }),
    );
    baseState.orders = bulkDemoOrders;
    const baseStatus = { ...emptyStatus('demo'), phase: 'ready' as const, complete: true, observedAt: '2026-11-15T01:00:00.000Z', lastSuccessAt: '2026-11-15T01:00:00.000Z' };
    const startServerNow = Date.parse('2026-11-15T01:00:00.000Z');

    const makeInput = (tickIdx: number, overrides: Partial<OrdersSubscriberInput> = {}): OrdersSubscriberInput => ({
      state: baseState,
      status: baseStatus,
      connectionPhase: 'ready',
      paperRiskUnresolved: 0,
      realtimeReconciledAt: '2026-11-15T01:00:00.000Z',
      urgentRealtime: false,
      serverInstanceId: 'inst-1',
      // App.tsx의 1초 tick처럼 매번 +1000ms 진행
      serverNow: startServerNow + tickIdx * 1000,
      busy: false,
      available: true,
      ...overrides,
    });

    // 초기 1회 계산
    let demoAggRuns = 0;
    let demoFilterRuns = 0;
    let kisPropRerenders = 0;

    let prevDemoProps = selectDemoWorkspaceProps(makeInput(0));
    let prevKisProps = selectKisWorkspaceProps('kis', makeInput(0));
    const nameIndex = buildInstrumentNameIndex(prevDemoProps.instruments);
    computeDemoOrdersSummary(prevDemoProps.orders);
    demoAggRuns += 1;
    filterAndSortDemoOrders(prevDemoProps.orders, nameIndex, defaultCriteria);
    demoFilterRuns += 1;

    // 10회 idle 1초 tick 시뮬레이션: React.memo 얕은 비교 결과 모두 동일 -> 재실행 0회!
    for (let t = 1; t <= 10; t++) {
      const nextDemoProps = selectDemoWorkspaceProps(makeInput(t));
      const nextKisProps = selectKisWorkspaceProps('kis', makeInput(t));
      if (!shallowPropsEqual(prevDemoProps, nextDemoProps)) {
        computeDemoOrdersSummary(nextDemoProps.orders);
        demoAggRuns += 1;
        filterAndSortDemoOrders(nextDemoProps.orders, nameIndex, defaultCriteria);
        demoFilterRuns += 1;
        prevDemoProps = nextDemoProps;
      }
      if (!shallowPropsEqual(prevKisProps, nextKisProps)) {
        kisPropRerenders += 1;
        prevKisProps = nextKisProps;
      }
    }

    assert.equal(demoAggRuns, 1, `${count}건 idle 10 tick 동안 집계 재실행 0회`);
    assert.equal(demoFilterRuns, 1, `${count}건 idle 10 tick 동안 필터 재실행 0회`);
    assert.equal(kisPropRerenders, 0, `${count}건 idle 10 tick 동안 KIS props 변경 0회`);

    // 실제 상태·체결·잔량 변경 시 즉시 감지 및 갱신
    const updatedOrders = [
      { ...bulkDemoOrders[0], status: 'filled' as const, filledPrice: 69_900, fee: 15 },
      ...bulkDemoOrders.slice(1),
    ];
    const afterFillProps = selectDemoWorkspaceProps(makeInput(11, { state: { ...baseState, orders: updatedOrders } }));
    assert.equal(shallowPropsEqual(prevDemoProps, afterFillProps), false);
    const updatedSummary = computeDemoOrdersSummary(afterFillProps.orders);
    assert.equal(updatedSummary.filled, computeDemoOrdersSummary(bulkDemoOrders).filled + 1);

    // 시간 지연(ready -> stale) 및 unknown/대조시각 변경 시 즉시 감지
    const afterStaleDemo = selectDemoWorkspaceProps(
      makeInput(12, { status: { ...baseStatus, phase: 'stale' }, available: false }),
    );
    assert.equal(shallowPropsEqual(prevDemoProps, afterStaleDemo), false);

    const afterUnknownKis = selectKisWorkspaceProps('kis', makeInput(12, { paperRiskUnresolved: 2 }));
    assert.equal(shallowPropsEqual(prevKisProps, afterUnknownKis), false);

    const afterReconcileKis = selectKisWorkspaceProps(
      'kis',
      makeInput(12, { realtimeReconciledAt: '2026-11-15T01:05:00.000Z' }),
    );
    assert.equal(shallowPropsEqual(prevKisProps, afterReconcileKis), false);

    // KST 자정 경계 넘김 시 referenceKstDate 즉시 갱신
    const afterMidnightKis = selectKisWorkspaceProps(
      'kis',
      makeInput(12, { serverNow: Date.parse('2026-11-15T15:00:01.000Z') }),
    );
    assert.equal(afterMidnightKis.referenceKstDate, '20261116');
    assert.equal(shallowPropsEqual(prevKisProps, afterMidnightKis), false);
  }
});

test('strict 감사 타임라인 파서는 허용 스키마만 통과시키고 raw evidence/recovery 포함 응답을 차단한다', () => {
  const valid = parseAuditTimelineStrict({
    total: 25,
    audit: [
      {
        id: 'aud-1',
        at: '2026-11-15T01:05:00.000Z',
        actor: 'system',
        action: 'reconcile',
        before: 'accepted',
        after: 'filled',
        observedAt: '2026-11-15T01:04:55.000Z',
        tradeDate: '20261115',
        recovered: false,
      },
    ],
  });
  assert.equal(valid.ok, true);
  if (valid.ok) {
    assert.equal(valid.total, 25);
    assert.equal(valid.truncated, true);
    assert.equal(valid.entries[0].actionLabel, 'KIS 원장 대조');
    assert.equal(valid.entries[0].beforeLabel, '접수 · 미체결');
    assert.equal(valid.entries[0].afterLabel, '체결');
  }

  // 구버전 서버의 raw 응답(evidence/recovery/total 누락)은 strict 검증 실패 + 카나리 비보존
  const rawLeak = parseAuditTimelineStrict({
    audit: [
      {
        id: 'aud-raw',
        at: '2026-11-15T01:05:00.000Z',
        actor: 'system',
        action: 'reconcile',
        before: 'accepted',
        after: 'filled',
        recovered: false,
        evidence: { secret: 'CANARY_EVIDENCE_SECRET' },
        recovery: { brokerId: 'CANARY_BROKER_SECRET' },
      },
    ],
    total: 1,
  });
  assert.equal(rawLeak.ok, false);
  assert.equal(JSON.stringify(rawLeak).includes('CANARY_'), false);
});

test('CSV 수식 인젝션 방어·JSON 카나리 0건·undated 파일명·stale/partial 메타데이터를 검증한다', () => {
  // CSV 수식 인젝션 경계 케이스
  for (const dangerous of ['=CMD()', '+1+2', '-10', '@SUM(A1)', '\t=1', '   =EVIL', '\r\n+1']) {
    const cell = escapeCsvCell(dangerous);
    assert.equal(cell.startsWith(`"'`), true, `${JSON.stringify(dangerous)} 는 선행 작은따옴표로 방어되어야 함`);
  }
  assert.equal(escapeCsvCell('005930'), '"005930"');
  assert.equal(escapeCsvCell('삼성, "전자"\n테스트'), '"삼성, ""전자""\n테스트"');

  // undated 파일명
  assert.equal(buildOrdersExportFilename('kis', Number.NaN, 'csv'), 'orders-kis-undated.csv');
  assert.equal(buildOrdersExportFilename('history', 0, 'json'), 'orders-history-undated.json');
  assert.equal(
    buildOrdersExportFilename('demo', Date.parse('2026-11-15T01:02:03.000Z'), 'csv'),
    'orders-demo-20261115-100203.csv',
  );

  // 카나리 주입 (화이트리스트 투영으로 CSV/JSON 모두 0바이트 유출 보장)
  const canaries = [
    'CANARY_ORG_999',
    'CANARY_MSG_SECRET',
    'CANARY_EVIDENCE_PAYLOAD',
    'CANARY_RECOVERY_ID',
    'CANARY_ARCHIVE_PATH_LABEL',
    'CANARY_BROKER_00999',
    'CANARY_REQUEST_UUID',
  ];
  const poisonedKisOrder = Object.assign(
    makeKisOrder({
      requestId: 'CANARY_REQUEST_UUID',
      brokerId: '00001234',
      code: '005930',
      instrumentName: '=HYPERLINK("evil")',
      status: 'filled',
      filled: 2,
      remaining: 0,
      qty: 2,
      sourceLabel: 'CANARY_ARCHIVE_PATH_LABEL',
    }),
    {
      organization: 'CANARY_ORG_999',
      message: 'CANARY_MSG_SECRET',
      evidence: 'CANARY_EVIDENCE_PAYLOAD',
      recovery: 'CANARY_RECOVERY_ID',
      extraBroker: 'CANARY_BROKER_00999',
    },
  );

  const kisExportInput = {
    view: 'history' as const,
    orders: [poisonedKisOrder],
    totalLedgerCount: 1,
    nameIndex: new Map<string, string>(),
    snapshotState: 'partial' as const,
    serverNow: Number.NaN,
    ledgerReadAt: '2026-11-15T01:00:00.000Z',
    filtered: true,
    sort: 'default' as const,
    sourceCount: 2,
    unavailableArchiveCount: 1,
  };

  const kisCsv = buildKisExportCsv(kisExportInput);
  const kisJson = JSON.stringify(buildKisExportPayload(kisExportInput));

  for (const canary of canaries) {
    assert.equal(kisCsv.includes(canary), false, `KIS CSV에 카나리 ${canary} 미노출`);
    assert.equal(kisJson.includes(canary), false, `KIS JSON에 카나리 ${canary} 미노출`);
  }
  assert.equal(kisCsv.includes('00001234'), false, 'KIS CSV에 brokerId 기본 미노출');
  assert.equal(kisJson.includes('00001234'), false, 'KIS JSON에 brokerId 기본 미노출');
  assert.equal(kisCsv.includes(`"'=HYPERLINK(""evil"")"`), true, '종목명 수식 인젝션 방어');
  assert.equal(kisCsv.includes('스냅샷상태=일부 누락(partial)'), true);
  assert.equal(kisCsv.includes('읽기실패원장수=1'), true);
  assert.equal(kisCsv.includes('"005930"'), true, '종목코드 선행 0 보존');
  // fillAmount 미제공 체결 주문은 0 대신 빈칸/null
  const parsedKisJson = JSON.parse(kisJson);
  assert.equal(parsedKisJson.orders[0].avgFillPrice, null);
  assert.equal(parsedKisJson.orders[0].feeStatus, '미제공');

  // DEMO 내보내기 (requestId/id 미노출 + stale 스냅샷 메타 보존)
  const demoOrder = makeDemoOrder({
    id: 'CANARY_DEMO_ID',
    requestId: 'CANARY_DEMO_REQ',
    status: 'filled',
    filledPrice: undefined,
  });
  const demoCsv = buildDemoExportCsv({
    orders: [demoOrder],
    totalLedgerCount: 1,
    nameIndex: new Map([['005930', '삼성전자']]),
    snapshotState: 'stale',
    serverNow: Date.parse('2026-11-15T01:02:03.000Z'),
    ledgerReadAt: '2026-11-15T01:00:00.000Z',
    filtered: false,
    sort: 'default',
  });
  const demoJson = JSON.stringify(
    buildDemoExportPayload({
      orders: [demoOrder],
      totalLedgerCount: 1,
      nameIndex: new Map([['005930', '삼성전자']]),
      snapshotState: 'stale',
      serverNow: Date.parse('2026-11-15T01:02:03.000Z'),
      ledgerReadAt: '2026-11-15T01:00:00.000Z',
      filtered: false,
      sort: 'default',
    }),
  );
  assert.equal(demoCsv.includes('CANARY_DEMO_REQ'), false);
  assert.equal(demoJson.includes('CANARY_DEMO_REQ'), false);
  assert.equal(demoCsv.includes('이전 스냅샷(stale)'), true);
  assert.equal(JSON.parse(demoJson).orders[0].avgFillPrice, null);
});

test('키보드 단축키 해석기는 입력 요소·IME 조합·조합키·반복 키를 안전하게 차단한다', () => {
  assert.equal(resolveOrdersShortcutAction({ key: '/', code: 'Slash' }), 'search');
  assert.equal(resolveOrdersShortcutAction({ key: '?', code: 'Slash', shiftKey: true }), 'help');
  assert.equal(resolveOrdersShortcutAction({ key: 'Escape', code: 'Escape' }), 'escape');

  // IME 조합 / 반복 / 수정자 키 차단
  assert.equal(resolveOrdersShortcutAction({ key: '/', isComposing: true }), null);
  assert.equal(resolveOrdersShortcutAction({ key: 'Escape', isComposing: true }), null);
  assert.equal(resolveOrdersShortcutAction({ key: '/', keyCode: 229 }), null);
  assert.equal(resolveOrdersShortcutAction({ key: '/', repeat: true }), null);
  assert.equal(resolveOrdersShortcutAction({ key: '/', ctrlKey: true }), null);
  assert.equal(resolveOrdersShortcutAction({ key: '?', metaKey: true, shiftKey: true }), null);

  // 입력 요소 안에서는 /·? 차단, Escape만 열린 레이어 닫기 허용
  const inputTarget = { tagName: 'INPUT' };
  assert.equal(resolveOrdersShortcutAction({ key: '/', target: inputTarget }), null);
  assert.equal(resolveOrdersShortcutAction({ key: '?', shiftKey: true, target: inputTarget }), null);
  assert.equal(resolveOrdersShortcutAction({ key: 'Escape', target: inputTarget }), 'escape');

  // Nit 5: 물리 키(event.code) 추론 제거 — 비미국 자판에서 code='Slash'여도 key가 다르면 무시하고 key 기준만 허용
  assert.equal(resolveOrdersShortcutAction({ key: '-', code: 'Slash' }), null);
  assert.equal(resolveOrdersShortcutAction({ key: '_', code: 'Slash', shiftKey: true }), null);
  assert.equal(resolveOrdersShortcutAction({ key: '/', code: 'Digit7' }), 'search');
  assert.equal(resolveOrdersShortcutAction({ key: '?', code: 'Minus', shiftKey: true }), 'help');
});

test('서버 단절(referenceKstDate=null / available=false) 기간 필터 보호 및 KIS 내보내기 상태 라벨을 검증한다', () => {
  // 기준 KST 날짜 미확인 시 기간 필터는 조용히 전체 통과시키지 않고 차단 + periodUnavailable 표시
  assert.equal(isPeriodFilterUnavailable('all', null), false);
  assert.equal(isPeriodFilterUnavailable('today', null), true);
  assert.equal(isPeriodFilterUnavailable('7d', null), true);
  assert.equal(isPeriodFilterUnavailable('30d', 'invalid'), true);
  assert.equal(isPeriodFilterUnavailable('today', '20261115'), false);

  assert.equal(isTradeDateWithinPeriod('20261115', 'all', null), true);
  assert.equal(isTradeDateWithinPeriod('20261115', 'today', null), false);
  assert.equal(isTradeDateWithinPeriod('20261115', '7d', null), false);
  assert.equal(isTradeDateWithinPeriod('20261115', '30d', null), false);

  const nameIndex = buildInstrumentNameIndex([{ code: '005930', name: '삼성전자' }]);
  const kisSample = [makeKisOrder({ tradeDate: '20261115' })];
  const demoSample = [makeDemoOrder({ createdAt: '2026-11-15T01:00:00.000Z' })];
  assert.equal(
    filterAndSortKisOrders(kisSample, nameIndex, { ...defaultCriteria, period: 'today', referenceKstDate: null }).length,
    0,
  );
  assert.equal(
    filterAndSortDemoOrders(demoSample, nameIndex, { ...defaultCriteria, period: '7d', referenceKstDate: null }).length,
    0,
  );

  // KIS available=false -> 반드시 stale, 정상 로컬 읽기 라벨은 '로컬 원장 읽기 완료'
  assert.equal(
    resolveKisSnapshotState({ hasOrders: true, ledgerPhase: 'ready', available: false, isHistory: false, unavailableCount: 0 }),
    'stale',
  );
  assert.equal(
    resolveKisSnapshotState({ hasOrders: true, ledgerPhase: 'ready', available: true, isHistory: false, unavailableCount: 0 }),
    'live',
  );
  assert.equal(
    resolveKisSnapshotState({ hasOrders: true, ledgerPhase: 'ready', available: true, isHistory: true, unavailableCount: 1 }),
    'partial',
  );
  assert.equal(
    resolveKisSnapshotState({ hasOrders: false, ledgerPhase: 'loading', available: true, isHistory: false, unavailableCount: 0 }),
    'unobserved',
  );
  assert.equal(getSnapshotStateLabel('kis', 'live'), '로컬 원장 읽기 완료');
  assert.equal(getSnapshotStateLabel('history', 'live'), '로컬 원장 읽기 완료');
  assert.equal(getSnapshotStateLabel('demo', 'live'), '최신');
  assert.equal(getSnapshotStateLabel('kis', 'stale'), '이전 스냅샷');

  // 내보내기 JSON/CSV에 periodFilter 및 정정된 상태 라벨 기록
  const liveKisPayload = buildKisExportPayload({
    view: 'kis',
    orders: kisSample,
    totalLedgerCount: 1,
    nameIndex,
    snapshotState: 'live',
    serverNow: Date.parse('2026-11-15T01:02:03.000Z'),
    ledgerReadAt: '2026-11-15T01:00:00.000Z',
    filtered: true,
    periodFilter: 'today',
    sort: 'default',
    sourceCount: 1,
    unavailableArchiveCount: 0,
  });
  assert.equal(liveKisPayload.snapshotStateLabel, '로컬 원장 읽기 완료');
  assert.equal(liveKisPayload.periodFilter, 'today');
  const liveKisCsv = buildKisExportCsv({
    view: 'kis',
    orders: kisSample,
    totalLedgerCount: 1,
    nameIndex,
    snapshotState: 'live',
    serverNow: Date.parse('2026-11-15T01:02:03.000Z'),
    ledgerReadAt: '2026-11-15T01:00:00.000Z',
    filtered: true,
    periodFilter: 'today',
    sort: 'default',
    sourceCount: 1,
    unavailableArchiveCount: 0,
  });
  assert.equal(liveKisCsv.includes('스냅샷상태=로컬 원장 읽기 완료(live)'), true);
  assert.equal(liveKisCsv.includes('기간필터=오늘 (KST)(today)'), true);
});

test('CSV 수식·제어문자 경계와 DEMO 정정/취소 HTTP 200 엄격 응답 계약을 검증한다', () => {
  // 선행 공백(일반/NBSP/전각/줄·단락 구분자 U+2028·U+2029/BOM/zero-width) 뒤 수식·전각 수식·제어문자 전 경계 방어
  const dangerousCells = [
    ' \t=1',
    '  \r+1',
    ' \n-1',
    '\x00payload',
    '  \x07bell',
    '\x1fctrl',
    ' \x7fdel',
    '\u3000＝SUM(A1)',
    '\uFEFF＋1',
    '\u200B－1',
    '\u2060＠CMD',
    '\u00A0=EVIL',
    '\u2028=SUM(1,1)',
    '\u2029=SUM(1,1)',
    ' \u2028+1',
    '\u2029\t=1',
  ];
  for (const raw of dangerousCells) {
    const escaped = escapeCsvCell(raw);
    assert.equal(escaped.startsWith(`"'`), true, `${JSON.stringify(raw)} 는 선행 작은따옴표로 방어되어야 함`);
  }
  assert.equal(escapeCsvCell('삼성전자 보통주'), '"삼성전자 보통주"');

  // POST /api/orders/revise 200 엄격 계약
  const expected = { id: 'ord-1', qty: 3, price: 71_000 };
  assert.equal(validateDemoReviseSuccessBody(null, expected).valid, false);
  assert.equal(validateDemoReviseSuccessBody([], expected).valid, false);
  assert.equal(validateDemoReviseSuccessBody({}, expected).valid, false);
  assert.equal(
    validateDemoReviseSuccessBody({ error: 'malformed', message: 'ok', order: expected }, expected).valid,
    false,
  );
  assert.equal(validateDemoReviseSuccessBody({ message: '   ', order: expected }, expected).valid, false);
  assert.equal(validateDemoReviseSuccessBody({ message: '정정 완료' }, expected).valid, false);
  assert.equal(
    validateDemoReviseSuccessBody({ message: '정정 완료', order: { id: 'ord-1', qty: 2, price: 71_000 } }, expected).valid,
    false,
  );
  const validRevise = validateDemoReviseSuccessBody(
    { message: '미체결 데모 주문을 정정했습니다.', order: { id: 'ord-1', qty: 3, price: 71_000 } },
    expected,
  );
  assert.equal(validRevise.valid, true);

  // POST /api/orders/cancel 200 엄격 계약
  assert.equal(validateDemoCancelSuccessBody(null).valid, false);
  assert.equal(validateDemoCancelSuccessBody([]).valid, false);
  assert.equal(validateDemoCancelSuccessBody({}).valid, false);
  assert.equal(validateDemoCancelSuccessBody({ error: 'malformed', message: 'ok' }).valid, false);
  assert.equal(validateDemoCancelSuccessBody({ message: '  ' }).valid, false);
  assert.equal(validateDemoCancelSuccessBody({ message: '미체결 주문을 취소했습니다.' }).valid, true);
});

test('N-2 기간 필터 상태 해석기는 loading 일시 재관측 동안 직전 검증 기준일을 유지하고 실패·만료·최초 미확인 시 즉시 Fail-Closed 차단한다', () => {
  // 1) 전체 기간('all')은 항상 inactive
  assert.deepEqual(
    resolvePeriodFilterState({
      period: 'all',
      referenceKstDate: null,
      lastVerifiedKstDate: '20261115',
      statusPhase: 'stale',
    }),
    { state: 'inactive', effectiveReferenceKstDate: null, unavailable: false, reobserving: false },
  );

  // 2) 현재 기준일이 유효하면 ready
  assert.deepEqual(
    resolvePeriodFilterState({
      period: 'today',
      referenceKstDate: '20261116',
      lastVerifiedKstDate: '20261115',
      statusPhase: 'ready',
    }),
    { state: 'ready', effectiveReferenceKstDate: '20261116', unavailable: false, reobserving: false },
  );

  // 3) 탭 복귀 등 일시 재관측(statusPhase='loading') + 직전 검증 기준일 보유 -> reobserving (DOM/포커스 유지 + 내보내기 잠금)
  assert.deepEqual(
    resolvePeriodFilterState({
      period: '7d',
      referenceKstDate: null,
      lastVerifiedKstDate: '20261115',
      statusPhase: 'loading',
    }),
    { state: 'reobserving', effectiveReferenceKstDate: '20261115', unavailable: false, reobserving: true },
  );

  // 4) 최초 미확인(직전 검증 기준일 없음) loading -> 즉시 Fail-Closed unavailable
  assert.deepEqual(
    resolvePeriodFilterState({
      period: 'today',
      referenceKstDate: null,
      lastVerifiedKstDate: null,
      statusPhase: 'loading',
    }),
    { state: 'unavailable', effectiveReferenceKstDate: null, unavailable: true, reobserving: false },
  );

  // 5) 재관측 실패/만료(stale·error·disconnected·partial) -> 직전 검증 기준일이 있어도 즉시 Fail-Closed unavailable
  for (const failedPhase of ['stale', 'error', 'disconnected', 'partial'] as const) {
    assert.deepEqual(
      resolvePeriodFilterState({
        period: '30d',
        referenceKstDate: null,
        lastVerifiedKstDate: '20261115',
        statusPhase: failedPhase,
      }),
      { state: 'unavailable', effectiveReferenceKstDate: null, unavailable: true, reobserving: false },
      `phase=${failedPhase}는 반드시 unavailable로 차단되어야 함`,
    );
  }
});

test('#470 Nit #2: strategy와 autopilot 출처 동시 존재 시 단일 우선순위(strategy > autopilot > morning > manual)를 일관 적용한다', () => {
  const strategyMeta = { id: 'strat-alpha', revision: 3, event: 'cross', signal: 'buy' as const, signalBarDate: '20261215' };

  // strategy 메타와 signalSource/origin='autopilot'이 공존해도 strategy가 우선한다.
  assert.equal(
    resolveKisOrderOrigin({ strategy: strategyMeta, signalSource: 'autopilot' }),
    'strategy',
  );
  assert.equal(
    resolveKisOrderOrigin({ strategy: strategyMeta, origin: 'autopilot', signalSource: 'autopilot' }),
    'strategy',
  );
  assert.match(
    formatKisOrderOriginDetail({ strategy: strategyMeta, signalSource: 'autopilot' }),
    /^전략 strat-alpha \(rev\.3 · 매수 신호 · 기준일 20261215\)$/,
  );

  // strategy 메타가 없더라도 signalSource='strategy'가 origin='autopilot'과 충돌할 때 strategy 우선
  assert.equal(
    resolveKisOrderOrigin({ origin: 'autopilot', signalSource: 'strategy' }),
    'strategy',
  );
  assert.equal(
    formatKisOrderOriginDetail({ origin: 'autopilot', signalSource: 'strategy' }),
    '전략 주문',
  );

  // strategy 근거가 없을 때는 autopilot > morning > manual 순서를 유지한다.
  assert.equal(resolveKisOrderOrigin({ signalSource: 'autopilot', origin: 'morning' }), 'autopilot');
  assert.equal(resolveKisOrderOrigin({ signalSource: 'morning', origin: 'manual' }), 'morning');
  assert.equal(resolveKisOrderOrigin({ signalSource: 'manual' }), 'manual');
  assert.equal(resolveKisOrderOrigin({}), 'unknown');
});
