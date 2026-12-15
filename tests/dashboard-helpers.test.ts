import { test } from 'node:test';
import assert from 'node:assert/strict';
import { initialState } from '../shared/fixtures.ts';
import type { ConnectionState, DataStatus, Event, PaperRiskSnapshot, State } from '../shared/model.ts';
import { portfolioValue } from '../shared/portfolio.ts';
import type { RealtimeStatus } from '../shared/realtime.ts';
import { disconnectedConnection, emptyStatus } from '../shared/status.ts';
import {
  MAX_VALID_SERVER_NOW_MS,
  MORNING_CUTOFF_IMMINENT_MS,
  buildActionRadar,
  buildDashboardDiagnosticMarkdown,
  buildDashboardDiagnosticPayload,
  buildDashboardHud,
  buildOperatingWorkflow,
  buildTodayTodoItems,
  computeAllocationSummary,
  computeDemoExposure,
  computeDemoRiskMetrics,
  computeKisExposure,
  computeMarketBreadth,
  computeMarketRangeStats,
  computeStrategySummary,
  dedupeImportantAlerts,
  evaluateOrdersFreshness,
  evaluateRealtimeGate,
  filterAndSortWatchlist,
  formatAccountMoneyState,
  formatServerFileStamp,
  formatServerNowKst,
  formatSignedPct,
  formatSignedWon,
  formatTodayTodoOverflowSummary,
  getValidServerNow,
  selectTopHoldings,
  summarizeMorningPlan,
  type DashboardHudInput,
} from '../src/pages/dashboard-helpers.ts';

function makeBaseContext(overrides: Partial<{
  available: boolean;
  validServerNow: number | null;
  state: State;
  status: DataStatus;
  connection: ConnectionState;
  realtime: RealtimeStatus | undefined;
  paperRisk: PaperRiskSnapshot | undefined;
}> = {}): DashboardHudInput {
  const fixedIso = '2026-11-29T01:02:03.000Z';
  const fixedMs = Date.parse(fixedIso);
  const available = overrides.available ?? true;
  const validServerNow = overrides.validServerNow !== undefined ? overrides.validServerNow : fixedMs;
  const state = overrides.state ?? initialState();
  const status: DataStatus = overrides.status ?? {
    ...emptyStatus('demo'),
    phase: available ? 'ready' : 'disconnected',
    complete: available,
    observedAt: available ? fixedIso : null,
    lastSuccessAt: available ? fixedIso : null,
  };
  const connection: ConnectionState = overrides.connection ?? disconnectedConnection();
  const realtime = overrides.realtime;
  const paperRisk = overrides.paperRisk;

  const demoPortfolio = portfolioValue(
    state.cash,
    state.positions.map(p => ({ ...p, name: state.instruments.find(s => s.code === p.code)?.name ?? p.code, price: state.instruments.find(s => s.code === p.code)?.price ?? null })),
  );
  const kisPortfolio = connection.balance
    ? portfolioValue(connection.balance.cash, connection.balance.positions)
    : null;
  const realtimeGate = evaluateRealtimeGate(available, realtime, validServerNow);
  const ordersFresh = evaluateOrdersFreshness(available, paperRisk, validServerNow);
  const demoRisk = computeDemoRiskMetrics(available, state);
  const demoExposure = computeDemoExposure(available, state, demoPortfolio);
  const kisExposure = computeKisExposure(available, state, connection, kisPortfolio, paperRisk, ordersFresh.ordersKnown);
  const strategySummary = computeStrategySummary(state);
  const dedupedAlerts = dedupeImportantAlerts(state.events);
  const totalImportantCount = state.events.filter(e => e.level !== 'info').length;

  return {
    available,
    validServerNow,
    state,
    status,
    connection,
    realtime,
    paperRisk,
    realtimeGate,
    ordersFresh,
    demoRisk,
    demoExposure,
    kisExposure,
    strategySummary,
    dedupedAlerts,
    totalImportantCount,
  };
}

test('getValidServerNow 및 formatServerFileStamp는 정상값·경계값·무효값·10000년 상한 초과를 정확히 처리한다', () => {
  const validMs = Date.parse('2026-11-29T01:02:03.000Z');
  assert.equal(getValidServerNow(validMs), validMs);
  assert.equal(formatServerFileStamp(validMs), '20261129-100203');
  assert.equal(formatServerNowKst(validMs), '2026-11-29 10:02:03 KST');

  const maxKst = Date.UTC(9999, 11, 31, 14, 59, 59, 999);
  assert.equal(MAX_VALID_SERVER_NOW_MS, maxKst);
  assert.equal(getValidServerNow(maxKst), maxKst);
  assert.equal(formatServerFileStamp(maxKst), '99991231-235959');

  assert.equal(getValidServerNow(MAX_VALID_SERVER_NOW_MS + 1), null);
  assert.equal(formatServerFileStamp(MAX_VALID_SERVER_NOW_MS + 1), 'undated');
  assert.equal(formatServerNowKst(MAX_VALID_SERVER_NOW_MS + 1), '기준 시각 미확인');

  const year10000 = Date.UTC(10000, 0, 1);
  assert.equal(getValidServerNow(year10000), null);
  assert.equal(formatServerFileStamp(year10000), 'undated');
  assert.equal(formatServerNowKst(year10000), '기준 시각 미확인');

  for (const bad of [0, -1, -5000, NaN, Infinity, -Infinity, null, undefined, '2026-11-29T00:00:00Z']) {
    assert.equal(getValidServerNow(bad), null);
    assert.equal(formatServerFileStamp(bad), 'undated');
    assert.equal(formatServerNowKst(bad), '기준 시각 미확인');
  }
});

test('dedupeImportantAlerts는 동일 경보를 최신 1건으로 압축하고 error 우선·최신순 정렬하며 단건과 info를 구분한다', () => {
  const events: Event[] = [
    { id: 'info-1', time: '2026-11-29T05:00:00Z', level: 'info', title: '일반 안내', detail: '무시 대상', read: false },
    { id: 'w1', time: '2026-11-29T01:00:00Z', level: 'warning', title: '한도 경고', detail: '이전 경고', read: false, environment: 'demo', target: 'risk' },
    { id: 'w2', time: '2026-11-29T03:00:00Z', level: 'warning', title: '한도 경고', detail: '최신 경고', read: false, environment: 'demo', target: 'risk' },
    { id: 'w3', time: '2026-11-29T02:00:00Z', level: 'warning', title: '한도 경고', detail: '중간 경고', read: false, environment: 'demo', target: 'risk' },
    { id: 'e1', time: '2026-11-29T00:30:00Z', level: 'error', title: '긴급정지 발동', detail: '신규 주문 정지', read: false, environment: 'shared', target: 'risk' },
    { id: 'w-kis', time: '2026-11-29T04:00:00Z', level: 'warning', title: 'KIS 전략 차단', detail: '표본 부족', read: false, environment: 'kis-paper', target: 'strategies' },
  ];

  const deduped = dedupeImportantAlerts(events);
  assert.equal(deduped.length, 3);
  // error가 가장 최신이 아니어도 최우선 정렬
  assert.equal(deduped[0].event.id, 'e1');
  assert.equal(deduped[0].count, 1);
  assert.equal(deduped[0].levelLabel, '오류');
  assert.equal(deduped[0].envLabel, '공통 위험');
  assert.equal(deduped[0].targetPath, '/risk');

  // warning 중 최신순: w-kis (04:00) -> 한도 경고 (최신 w2 03:00, count=3)
  assert.equal(deduped[1].event.id, 'w-kis');
  assert.equal(deduped[1].count, 1);
  assert.equal(deduped[1].targetPath, '/strategies?environment=kis-paper');

  assert.equal(deduped[2].event.id, 'w2');
  assert.equal(deduped[2].event.detail, '최신 경고');
  assert.equal(deduped[2].count, 3);
  assert.equal(deduped[2].targetPath, '/risk');
});

test('통합 HUD·위험 소진율·종목별 최대 노출은 온라인 정상, dailyLoss<=0 방어, 오프라인 미확인을 엄격히 분리한다', () => {
  // 1) 오프라인: 모든 HUD 카드가 미확인
  const offlineCtx = makeBaseContext({ available: false, validServerNow: null });
  const offlineHud = buildDashboardHud(offlineCtx);
  assert.equal(offlineHud.length, 4);
  for (const card of offlineHud) {
    assert.equal(card.value, '미확인');
    assert.equal(card.tone, 'neutral');
  }
  assert.equal(offlineCtx.demoExposure.status, 'unknown');
  assert.equal(offlineCtx.kisExposure.status, 'unknown');

  // 2) dailyLoss <= 0 방어 (NaN/Infinity/허위 도달 금지)
  const zeroLimitState = initialState();
  zeroLimitState.risk.dailyLoss = 0;
  const zeroRisk = computeDemoRiskMetrics(true, zeroLimitState);
  assert.equal(zeroRisk.dailyLossPct, null);
  assert.equal(zeroRisk.dailyLossBarPct, null);
  assert.equal(zeroRisk.dailyLossHit, false);

  zeroLimitState.risk.dailyLoss = -50_000;
  const negRisk = computeDemoRiskMetrics(true, zeroLimitState);
  assert.equal(negRisk.dailyLossPct, null);
  assert.equal(negRisk.dailyLossHit, false);

  // 3) DEMO + KIS 보유 및 미체결 매수 예약 노출 합산
  const fixedIso = '2026-11-29T01:02:03.000Z';
  const state = initialState();
  state.risk.maxPosition = 10_000;
  state.positions = [{ code: '005930', qty: 2, average: 100 }];
  state.instruments[0].price = 150;
  state.orders = [
    { id: 'o1', code: '005930', side: 'buy', qty: 10, price: 200, status: 'pending', createdAt: fixedIso, source: 'manual', fee: 0, requestId: 'r1' },
  ];
  const connection: ConnectionState = {
    ...disconnectedConnection(true),
    connected: true,
    status: { ...emptyStatus('kis-paper'), phase: 'ready', complete: true, observedAt: fixedIso, lastSuccessAt: fixedIso, pages: 1 },
    balance: {
      cash: 5000,
      totalEquity: 9999,
      positions: [{ code: '005930', name: '삼성전자', qty: 3, average: 100, price: 200 }],
    },
  };
  const paperRisk: PaperRiskSnapshot = {
    day: '20261129',
    baselineEquity: 10_000,
    unresolvedCount: 0,
    orders: {
      observedAt: fixedIso,
      rows: [{ code: '005930', side: 'buy', price: 200, remaining: 12, cancelled: false }],
    },
  };
  const onlineCtx = makeBaseContext({ state, connection, paperRisk });
  // DEMO: 2*150 + 10*200 = 2,300 / 10,000 = 23%
  assert.equal(onlineCtx.demoExposure.status, 'ok');
  assert.equal(onlineCtx.demoExposure.maxAmount, 2300);
  assert.equal(onlineCtx.demoExposure.pct, 23);
  // KIS: 3*200 + 12*200 = 3,000 / 10,000 = 30%
  assert.equal(onlineCtx.kisExposure.status, 'ok');
  assert.equal(onlineCtx.kisExposure.maxAmount, 3000);
  assert.equal(onlineCtx.kisExposure.pct, 30);

  // KIS 불명 주문 > 0 이면 노출 미확인
  const unresolvedCtx = makeBaseContext({
    state,
    connection,
    paperRisk: { ...paperRisk, unresolvedCount: 1 },
  });
  assert.equal(unresolvedCtx.kisExposure.status, 'unknown');
  assert.match(unresolvedCtx.kisExposure.text, /노출 미확인/);

  // serverNow 무효 시 연결 HUD는 '신선도 미확인'
  const badClockCtx = makeBaseContext({ state, connection, paperRisk, validServerNow: null });
  const badClockHud = buildDashboardHud(badClockCtx);
  assert.equal(badClockHud[0].value, '신선도 미확인');
});

test('buildActionRadar는 우선순위 정렬(긴급→주의→안내→정상)과 오프라인 분기를 결정론적으로 반환한다', () => {
  // 1) 오프라인: 정상 금지, 미확인 주의 1건
  const offlineRadar = buildActionRadar(makeBaseContext({ available: false, validServerNow: null }));
  assert.equal(offlineRadar.length, 1);
  assert.equal(offlineRadar[0].id, 'offline-local');
  assert.equal(offlineRadar[0].severity, 'warn');
  assert.notEqual(offlineRadar[0].severityLabel, '정상');

  // 2) 긴급정지 + KIS 불명 + 잔고 미연결 + 미체결 대기 -> 긴급 먼저 정렬
  const fixedIso = '2026-11-29T01:02:03.000Z';
  const state = initialState();
  state.risk.halted = true;
  state.orders = [
    { id: 'p1', code: '005930', side: 'buy', qty: 1, price: 70000, status: 'pending', createdAt: fixedIso, source: 'manual', fee: 0, requestId: 'r-p1' },
  ];
  const radar = buildActionRadar(makeBaseContext({
    state,
    paperRisk: { day: '20261129', baselineEquity: null, unresolvedCount: 2, orders: null },
  }));
  assert.equal(radar[0].severity, 'urgent');
  assert.equal(radar[0].id, 'risk-halted');
  assert.equal(radar[1].severity, 'urgent');
  assert.equal(radar[1].id, 'kis-unresolved');
  const severities = radar.map(i => i.severity);
  const rank = { urgent: 0, warn: 1, info: 2, ok: 3 };
  for (let i = 1; i < severities.length; i++) {
    assert.ok(rank[severities[i - 1]] <= rank[severities[i]]);
  }

  // 3) 완전 정상 온라인 -> 'ok' 항목 포함
  const clearState = initialState();
  clearState.events = [];
  clearState.journal = [{ id: 'j1', date: fixedIso, code: '005930', text: '원칙 준수' }];
  const clearConn: ConnectionState = {
    ...disconnectedConnection(true),
    connected: true,
    status: { ...emptyStatus('kis-paper'), phase: 'ready', complete: true, observedAt: fixedIso, lastSuccessAt: fixedIso, pages: 1 },
    balance: { cash: 100_000, totalEquity: 100_000, positions: [] },
  };
  const clearRadar = buildActionRadar(makeBaseContext({
    state: clearState,
    connection: clearConn,
    paperRisk: { day: '20261129', baselineEquity: 100_000, unresolvedCount: 0, orders: { observedAt: fixedIso, rows: [] } },
  }));
  assert.ok(clearRadar.some(i => i.severity === 'ok' && i.id === 'all-clear'));
});

test('시장 구간 통계(30/100/전체)·SMA20/60 표본 부족·-0.00% 방지·시장 브레드스를 정확히 계산한다', () => {
  assert.equal(computeMarketRangeStats([], 30), null);
  assert.equal(formatSignedPct(-0.004).text, '0.00%');
  assert.equal(formatSignedPct(-0.004).tone, '');
  assert.equal(formatSignedWon(-0.4).text, '0원');

  const shortHist = Array.from({ length: 15 }, (_, i) => 10_000 + i * 10);
  const shortStats = computeMarketRangeStats(shortHist, 30)!;
  assert.equal(shortStats.sampleCount, 15);
  assert.equal(shortStats.sma20, null);
  assert.equal(shortStats.sma60, null);
  assert.equal(shortStats.trendLabel, '표본 부족');

  const longHist = Array.from({ length: 120 }, (_, i) => 10_000 + i * 50);
  const stats30 = computeMarketRangeStats(longHist, 30)!;
  const stats100 = computeMarketRangeStats(longHist, 100)!;
  const statsAll = computeMarketRangeStats(longHist, 'all')!;
  assert.equal(stats30.sampleCount, 30);
  assert.equal(stats100.sampleCount, 100);
  assert.equal(statsAll.sampleCount, 120);
  assert.ok(stats30.sma20 !== null && stats30.sma60 !== null);
  assert.match(stats30.trendLabel, /상승 추세/);
  assert.equal(stats30.high, longHist.at(-1));
  assert.equal(stats30.low, longHist[90]);

  const instruments = initialState().instruments;
  const snapshotCopy = instruments.map(i => i.code);
  const breadth = computeMarketBreadth(instruments);
  assert.equal(breadth.total, instruments.length);
  assert.equal(breadth.rising + breadth.falling + breadth.flat, instruments.length);
  assert.equal(breadth.topGainer?.code, '000660');
  assert.equal(breadth.topLoser?.code, '035720');
  assert.deepEqual(instruments.map(i => i.code), snapshotCopy);
});

test('filterAndSortWatchlist는 검색·5종 정렬(원본 무변이)·합성 미수록 종목 분류를 정확히 수행한다', () => {
  const instruments = initialState().instruments;
  const watchlist = ['005930', '000660', '035420', '036930', '009150'];
  const beforeCodes = instruments.map(i => i.code);
  const beforeWatch = [...watchlist];

  const base = filterAndSortWatchlist(watchlist, instruments, '', 'default');
  assert.equal(base.totalWatchlistCount, 5);
  assert.equal(base.syntheticTotalCount, 3);
  assert.deepEqual(base.filteredSynthetic.map(i => i.code), ['005930', '000660', '035420']);
  assert.deepEqual(base.missingSyntheticCodes, ['036930', '009150']);

  const changeDesc = filterAndSortWatchlist(watchlist, instruments, '', 'change-desc');
  assert.deepEqual(changeDesc.filteredSynthetic.map(i => i.code), ['000660', '005930', '035420']);

  const changeAsc = filterAndSortWatchlist(watchlist, instruments, '', 'change-asc');
  assert.deepEqual(changeAsc.filteredSynthetic.map(i => i.code), ['035420', '005930', '000660']);

  const priceDesc = filterAndSortWatchlist(watchlist, instruments, '', 'price-desc');
  assert.deepEqual(priceDesc.filteredSynthetic.map(i => i.code), ['000660', '035420', '005930']);

  const volumeDesc = filterAndSortWatchlist(watchlist, instruments, '', 'volume-desc');
  assert.deepEqual(volumeDesc.filteredSynthetic.map(i => i.code), ['005930', '000660', '035420']);

  const searchMissing = filterAndSortWatchlist(watchlist, instruments, '036930', 'default');
  assert.equal(searchMissing.filteredSynthetic.length, 0);
  assert.deepEqual(searchMissing.filteredMissingCodes, ['036930']);

  // 원본 배열 무변이 검증
  assert.deepEqual(instruments.map(i => i.code), beforeCodes);
  assert.deepEqual(watchlist, beforeWatch);
});

test('계좌 자산 배분·5단계 운영 워크플로는 현재가 누락·오프라인 상태를 정직하게 분리한다', () => {
  const unpriced = portfolioValue(1000, [{ code: '005930', name: '삼성전자', qty: 2, average: 100, price: null }]);
  const allocUnpriced = computeAllocationSummary(true, unpriced);
  assert.equal(allocUnpriced.available, false);
  assert.equal(allocUnpriced.segments, null);
  assert.match(allocUnpriced.allocReason ?? '', /현재가 누락/);

  const allocOffline = computeAllocationSummary(false, unpriced);
  assert.equal(allocOffline.available, false);
  assert.equal(allocOffline.allocReason, '미확인');

  const wfOffline = buildOperatingWorkflow(makeBaseContext({ available: false, validServerNow: null }));
  assert.equal(wfOffline.length, 5);
  for (const step of wfOffline) {
    assert.equal(step.statusLabel, '미확인');
  }
});

test('로컬 진단 백업(JSON·Markdown)은 비밀값·계좌번호·brokerId·requestId 0바이트와 오프라인/undated 계약을 보장한다', () => {
  const SECRET = 'CANARY_SECRET_TOKEN_9911';
  const ACCOUNT_NO = '50123456-01';
  const BROKER_ID = '9876543210';
  const REQUEST_ID = 'REQ-CANARY-8822';
  const fixedIso = '2026-11-29T01:02:03.000Z';

  const state = initialState();
  state.events = [
    {
      id: 'ev-canary',
      time: fixedIso,
      level: 'error',
      title: `경보 ${SECRET}`,
      detail: `계좌 ${ACCOUNT_NO} 주문 ${BROKER_ID}`,
      read: false,
      environment: 'kis-paper',
      target: 'paper',
      requestId: REQUEST_ID,
    },
  ];
  state.orders = [
    {
      id: 'ord-1',
      code: '005930',
      side: 'buy',
      qty: 1,
      price: 70_000,
      status: 'pending',
      createdAt: fixedIso,
      source: SECRET,
      fee: 0,
      requestId: REQUEST_ID,
    },
  ];
  state.strategies = [
    {
      ...state.strategies[0],
      name: `전략 ${SECRET} ${ACCOUNT_NO}`,
      environment: 'kis-paper',
      evaluations: [
        {
          event: 'e1',
          at: fixedIso,
          revision: 1,
          signal: 'buy',
          status: 'blocked',
          reason: `사유 ${SECRET} ${BROKER_ID}`,
          requestId: REQUEST_ID,
          brokerId: BROKER_ID,
        },
      ],
    },
  ];
  state.journal = [{ id: 'j1', date: fixedIso, code: '005930', text: `${SECRET} ${ACCOUNT_NO}` }];

  const connection: ConnectionState = {
    ...disconnectedConnection(true),
    connected: true,
    message: `${SECRET} ${ACCOUNT_NO}`,
    failure: { kind: 'upstream', message: `${SECRET} ${BROKER_ID}` },
    status: {
      ...emptyStatus('kis-paper'),
      phase: 'ready',
      complete: true,
      observedAt: fixedIso,
      lastSuccessAt: fixedIso,
      error: `${SECRET} ${ACCOUNT_NO}`,
      pages: 1,
    },
    balance: {
      cash: 100_000,
      totalEquity: 250_000,
      positions: [{ code: '005930', name: '삼성전자', qty: 2, average: 70_000, price: 75_000 }],
    },
  };
  const realtime: RealtimeStatus = {
    phase: 'ready',
    required: true,
    ordersAllowed: true,
    fresh: true,
    message: `${SECRET} ${ACCOUNT_NO}`,
    code: '005930',
    lastQuoteAt: fixedIso,
    lastNoticeAt: null,
    reconciledAt: fixedIso,
    price: 75_000,
    quoteSeconds: 5,
  };
  const paperRisk: PaperRiskSnapshot = {
    day: '20261129',
    baselineEquity: 250_000,
    unresolvedCount: 0,
    orders: { observedAt: fixedIso, rows: [] },
  };

  const ctx = makeBaseContext({ state, connection, realtime, paperRisk });
  const demoPortfolio = portfolioValue(
    state.cash,
    state.positions.map(p => ({ ...p, name: p.code, price: state.instruments.find(s => s.code === p.code)?.price ?? null })),
  );
  const kisPortfolio = portfolioValue(connection.balance!.cash, connection.balance!.positions);

  const payload = buildDashboardDiagnosticPayload({
    ...ctx,
    hasObservedSnapshot: true,
    demoPortfolio,
    kisPortfolio,
    radarItems: buildActionRadar(ctx),
    missingSyntheticWatchlistCount: 0,
  });
  const jsonText = JSON.stringify(payload, null, 2);
  const mdText = buildDashboardDiagnosticMarkdown(payload);

  for (const out of [jsonText, mdText]) {
    assert.equal(out.includes(SECRET), false, '비밀값 카나리가 유출되지 않아야 함');
    assert.equal(out.includes(ACCOUNT_NO), false, '계좌번호 카나리가 유출되지 않아야 함');
    assert.equal(out.includes(BROKER_ID), false, 'brokerId 카나리가 유출되지 않아야 함');
    assert.equal(out.includes(REQUEST_ID), false, 'requestId 카나리가 유출되지 않아야 함');
  }
  assert.equal(payload.securityBoundary.secretBytesExported, 0);
  assert.equal(payload.securityBoundary.accountNumberBytesExported, 0);
  assert.equal(payload.securityBoundary.brokerIdBytesExported, 0);
  assert.equal(payload.securityBoundary.requestIdBytesExported, 0);
  assert.equal(payload.accounts.kis?.isCurrent, true);
  assert.equal(payload.accounts.kis?.freshness, 'current');
  assert.equal(payload.accounts.kis?.phase, 'ready');
  assert.equal(payload.accounts.kis?.lastSuccessAtKst, '2026-11-29 10:02:03 KST');
  assert.equal(mdText.includes('이전 전체 성공값 · 최신 아님'), false);

  // stale / partial / loading / error KIS 이전 잔고 -> isCurrent: false, freshness: 'stale-previous', Markdown 경고 문구 포함 + 카나리 0바이트 유지
  const stalePhaseCases: ReadonlyArray<{ phase: 'stale' | 'partial' | 'loading' | 'error'; connected: boolean }> = [
    { phase: 'stale', connected: false },
    { phase: 'partial', connected: false },
    { phase: 'loading', connected: true },
    { phase: 'error', connected: false },
  ];
  for (const { phase: stalePhase, connected } of stalePhaseCases) {
    const staleConn: ConnectionState = {
      ...connection,
      connected,
      status: {
        ...connection.status,
        phase: stalePhase,
        complete: false,
      },
    };
    const staleCtx = makeBaseContext({ state, connection: staleConn, realtime, paperRisk });
    const stalePayload = buildDashboardDiagnosticPayload({
      ...staleCtx,
      hasObservedSnapshot: true,
      demoPortfolio,
      kisPortfolio,
      radarItems: buildActionRadar(staleCtx),
      missingSyntheticWatchlistCount: 0,
    });
    assert.equal(stalePayload.accounts.kis?.isCurrent, false);
    assert.equal(stalePayload.accounts.kis?.freshness, 'stale-previous');
    assert.equal(stalePayload.accounts.kis?.phase, stalePhase);
    assert.equal(stalePayload.accounts.kis?.lastSuccessAtKst, '2026-11-29 10:02:03 KST');
    assert.equal(stalePayload.securityBoundary.secretBytesExported, 0);
    assert.equal(stalePayload.securityBoundary.accountNumberBytesExported, 0);
    assert.equal(stalePayload.securityBoundary.brokerIdBytesExported, 0);
    assert.equal(stalePayload.securityBoundary.requestIdBytesExported, 0);

    const staleJson = JSON.stringify(stalePayload, null, 2);
    const staleMd = buildDashboardDiagnosticMarkdown(stalePayload);
    assert.match(staleMd, /\[이전 전체 성공값 · 최신 아님, 기준 2026-11-29 10:02:03 KST\]/);
    for (const out of [staleJson, staleMd]) {
      assert.equal(out.includes(SECRET), false);
      assert.equal(out.includes(ACCOUNT_NO), false);
      assert.equal(out.includes(BROKER_ID), false);
      assert.equal(out.includes(REQUEST_ID), false);
    }
  }

  // 오프라인 + serverNow 무효 -> null / "unknown" / "미확인" / "undated"
  const offlineCtx = makeBaseContext({ available: false, validServerNow: null });
  const offlinePayload = buildDashboardDiagnosticPayload({
    ...offlineCtx,
    hasObservedSnapshot: false,
    demoPortfolio,
    kisPortfolio: null,
    radarItems: buildActionRadar(offlineCtx),
    missingSyntheticWatchlistCount: 0,
  });
  assert.equal(offlinePayload.snapshotState, 'unobserved');
  assert.equal(offlinePayload.clockValid, false);
  assert.equal(offlinePayload.exportedAtKst, '기준 시각 미확인');
  assert.equal(offlinePayload.localStatus.phase, 'unknown');
  assert.equal(offlinePayload.kisConnection.phase, 'unknown');
  assert.equal(offlinePayload.realtime.phase, 'unknown');
  assert.equal(offlinePayload.risk.halted, null);
  assert.equal(offlinePayload.accounts.demo, null);
  assert.equal(offlinePayload.accounts.kis, null);
  assert.equal(offlinePayload.strategies.demoTotal, null);
  assert.equal(offlinePayload.alerts.importantUniqueCount, null);
  assert.equal(offlinePayload.actionRadar.urgent, null);
  assert.equal(formatServerFileStamp(null), 'undated');

  const offlineMd = buildDashboardDiagnosticMarkdown(offlinePayload);
  assert.match(offlineMd, /생성 기준 시각 \(KST\): 기준 시각 미확인/);
  assert.match(offlineMd, /공통 위험 제어: 미확인/);
  assert.match(offlineMd, /DEMO 계좌: 미확인/);
  assert.match(offlineMd, /KIS 모의 계좌: 미확인/);
  assert.match(offlineMd, /액션 레이더: 미확인/);
  assert.equal(offlineMd.includes('0원'), false);
  assert.equal(offlineMd.includes('0건'), false);
});

test('formatAccountMoneyState는 0원·미확인·평가 불가 3상태와 상승/하락/보합 부호를 엄격히 분리한다', () => {
  // 1) 미확인 (스냅샷 없음 -> 0원 오표시 금지)
  const unconfirmed = formatAccountMoneyState(false, 0, { unconfirmedLabel: '잔고 미확인' });
  assert.equal(unconfirmed.kind, 'unconfirmed');
  assert.equal(unconfirmed.text, '잔고 미확인');
  assert.equal(unconfirmed.tone, '');

  // 2) 평가 불가 (스냅샷은 있으나 현재가 누락 등 null/NaN)
  for (const bad of [null, undefined, NaN, Infinity]) {
    const unpriced = formatAccountMoneyState(true, bad);
    assert.equal(unpriced.kind, 'unpriced');
    assert.equal(unpriced.text, '평가 불가');
    assert.equal(unpriced.tone, '');
  }

  // 3) 확인된 실제 0원
  const zero = formatAccountMoneyState(true, 0);
  assert.equal(zero.kind, 'confirmed');
  assert.equal(zero.text, '0원');
  assert.equal(zero.tone, '');

  // 4) 부호 손익 (상승 빨강 +, 하락 파랑 −, -0원 방지 보합 중립)
  const up = formatAccountMoneyState(true, 12340, { signed: true });
  assert.equal(up.kind, 'confirmed');
  assert.equal(up.text, '+12,340원');
  assert.equal(up.tone, 'up');

  const down = formatAccountMoneyState(true, -5600, { signed: true });
  assert.equal(down.kind, 'confirmed');
  assert.equal(down.text, '−5,600원');
  assert.equal(down.tone, 'down');

  const flat = formatAccountMoneyState(true, -0.3, { signed: true });
  assert.equal(flat.kind, 'confirmed');
  assert.equal(flat.text, '0원');
  assert.equal(flat.tone, '');
});

test('selectTopHoldings는 평가액 순 상위 N행을 원본 무변이로 추출하고 현재가 누락을 평가 불가로 분리한다', () => {
  assert.deepEqual(selectTopHoldings(null, 3), { rows: [], totalCount: 0 });

  const portfolio = portfolioValue(50_000, [
    { code: '005930', name: '삼성전자', qty: 2, average: 70_000, price: 75_000 }, // 150,000 (+7.14%)
    { code: '000660', name: 'SK하이닉스', qty: 3, average: 150_000, price: 140_000 }, // 420,000 (−6.67%)
    { code: '069500', name: 'KODEX 200', qty: 10, average: 30_000, price: 30_000 }, // 300,000 (0.00%)
    { code: '035420', name: 'NAVER', qty: 5, average: 200_000, price: null }, // 평가 불가
  ]);
  const beforeCodes = portfolio.positions.map(p => p.code);

  const top3 = selectTopHoldings(portfolio, 3);
  assert.equal(top3.totalCount, 4);
  assert.deepEqual(top3.rows.map(r => r.code), ['000660', '069500', '005930']);
  assert.equal(top3.rows[0].returnRateText, '−6.67%');
  assert.equal(top3.rows[0].returnTone, 'down');
  assert.equal(top3.rows[1].returnRateText, '0.00%');
  assert.equal(top3.rows[1].returnTone, '');
  assert.equal(top3.rows[2].returnRateText, '+7.14%');
  assert.equal(top3.rows[2].returnTone, 'up');

  const top4 = selectTopHoldings(portfolio, 4);
  assert.equal(top4.rows[3].code, '035420');
  assert.equal(top4.rows[3].value, null);
  assert.equal(top4.rows[3].returnRateText, '평가 불가');

  assert.deepEqual(portfolio.positions.map(p => p.code), beforeCodes);
});

test('summarizeMorningPlan은 오프라인·승인 대기·마감 임박·차단·장후 마감·준비 완료를 정확히 분류한다', () => {
  const baseNow = Date.parse('2026-11-30T00:00:00.000Z');
  const baseReport = {
    id: 'm1',
    day: '2026-11-30',
    createdAt: '2026-11-29T23:40:00.000Z',
    cutoff: new Date(baseNow + MORNING_CUTOFF_IMMINENT_MS - 60_000).toISOString(),
    cash: 1_000_000,
    equity: 1_000_000,
    holdings: [],
    conclusion: '확인 완료',
    exposureComplete: true,
    universe: 2000,
    evaluated: 1500,
    watch: [],
    candidates: [
      {
        code: '005930',
        name: '삼성전자',
        held: 0,
        closes: [70_000, 71_000],
        asOf: '20261129',
        reference: 71_000,
        exit: 66_000,
        limit: 80_000,
        relativeVolume: 1.5,
      },
    ],
    retainedCash: 920_000,
    dailyLoss: 10_000,
    indicators: [],
    news: [],
    gaps: [],
    approvedAt: null,
  };

  // 오프라인
  const offline = summarizeMorningPlan({ available: false, loaded: false, loadError: false, view: { report: null }, validServerNow: null });
  assert.equal(offline.badgeLabel, '미확인');
  assert.equal(offline.promoteToTodo, false);
  assert.equal(offline.to, '/portfolio?environment=kis-paper');

  // 마감 임박 -> 오늘 할 일 승격
  const imminent = summarizeMorningPlan({
    available: true,
    loaded: true,
    loadError: false,
    view: { report: baseReport },
    validServerNow: baseNow,
  });
  assert.equal(imminent.status, 'pending-approval');
  assert.equal(imminent.promoteToTodo, true);
  assert.match(imminent.badgeLabel, /마감 임박/);

  // 승인 차단 -> 오늘 할 일 승격
  const blocked = summarizeMorningPlan({
    available: true,
    loaded: true,
    loadError: false,
    view: {
      report: baseReport,
      approval: { allowed: false, reasons: ['긴급정지가 켜져 있어 당일 승인을 차단했습니다.'] },
    },
    validServerNow: baseNow,
  });
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.promoteToTodo, true);
  assert.equal(blocked.badgeLabel, '승인 차단');

  // 승인 완료 -> 준비 완료 (비승격)
  const ready = summarizeMorningPlan({
    available: true,
    loaded: true,
    loadError: false,
    view: {
      report: { ...baseReport, approvedAt: '2026-11-29T23:45:00.000Z' },
      run: { armed: true, buyId: 'm1', subscriptions: 1, phase: 'ready', session: '2026-11-30' },
    },
    validServerNow: baseNow,
  });
  assert.equal(ready.status, 'ready');
  assert.equal(ready.badgeLabel, '준비 완료');
  assert.equal(ready.promoteToTodo, false);
});

test('buildTodayTodoItems는 알림·레이더·장전 계획을 원인 중복 제거해 최대 3건으로 통합하고 overflowAlertCount를 계산한다', () => {
  const fixedIso = '2026-11-29T01:02:03.000Z';
  const state = initialState();
  state.risk.halted = true;
  state.events = [
    { id: 'h1', time: fixedIso, level: 'error', title: '신규 주문 긴급정지', detail: '신규 주문이 정지되었습니다', read: false, target: 'risk', environment: 'shared' },
    { id: 's1', time: fixedIso, level: 'warning', title: 'KIS 연결 확인 실패', detail: '조회 거부', read: false, target: 'settings', environment: 'kis-paper' },
    { id: 's2', time: fixedIso, level: 'warning', title: 'KIS 연결 확인 실패', detail: '조회 거부 2', read: false, target: 'settings', environment: 'kis-paper' },
    { id: 'w2', time: fixedIso, level: 'warning', title: '주문 한도 경고', detail: '한도 임박', read: false, target: 'risk', environment: 'demo' },
    { id: 'w3', time: fixedIso, level: 'warning', title: '전략 차단 경고', detail: '표본 부족', read: false, target: 'strategies', environment: 'kis-paper' },
  ];

  const ctx = makeBaseContext({
    state,
    paperRisk: { day: '20261129', baselineEquity: null, unresolvedCount: 1, orders: null },
  });
  const radarItems = buildActionRadar(ctx);
  const todo = buildTodayTodoItems({
    available: true,
    radarItems,
    dedupedAlerts: ctx.dedupedAlerts,
    maxItems: 3,
  });

  // 최대 3건 상한
  assert.equal(todo.items.length, 3);
  // 중복 제거 확인: important-alerts, 중복 risk-halted, 중복 kis-balance-check 제외
  assert.equal(todo.items.some(i => i.id === 'radar:important-alerts'), false);
  assert.equal(todo.items.some(i => i.id === 'radar:risk-halted'), false);
  assert.equal(todo.items[0].id, 'radar:kis-unresolved');
  assert.equal(todo.items[1].kind, 'alert');
  assert.equal(todo.items[1].title, '신규 주문 긴급정지');
  assert.equal(todo.items[2].kind, 'alert');
  assert.equal(todo.items[2].alertCount, 2);
  // 고유 경보 4종 중 2종 표시 -> 외 2종 overflow (비중복 정확한 건수 검증)
  assert.equal(todo.visibleAlertCount, 2);
  assert.equal(todo.overflowAlertCount, 2);
  assert.equal(todo.overflowRadarUrgentCount, 0);
  assert.equal(todo.overflowUrgentCount, 0);
  assert.equal(todo.overflowTotalCount, 3);
});

test('buildTodayTodoItems는 warning 등급 긴급정지 알림을 rank 0으로 승격하고 error 알림·긴급 레이더 동시 절단 시 2중 집계하지 않는다', () => {
  const fixedIso = '2026-11-29T01:02:03.000Z';
  const state = initialState();
  state.risk.halted = true;
  state.journal = [{ id: 'j1', date: fixedIso, code: '005930', text: '원칙 준수' }];
  state.strategies.push({
    ...state.strategies[0],
    id: 'st-unk',
    name: 'KIS 불명 전략',
    environment: 'kis-paper',
    evaluations: [{ event: 'e1', at: fixedIso, revision: 1, signal: 'buy', status: 'unknown', reason: '응답 불명' }],
  });
  state.events = [
    // warning 등급 긴급정지 알림이어도 state.risk.halted=true이면 rank 0 승격되어 절단되지 않아야 함
    { id: 'h-warn', time: fixedIso, level: 'warning', title: '긴급정지 경고', detail: '신규 주문 차단', read: false, target: 'risk', environment: 'shared' },
    { id: 'err-1', time: fixedIso, level: 'error', title: '오류 1', detail: '오류 상세 1', read: false, target: 'paper', environment: 'kis-paper' },
    { id: 'err-2', time: fixedIso, level: 'error', title: '오류 2', detail: '오류 상세 2', read: false, target: 'paper', environment: 'kis-paper' },
  ];
  const connection: ConnectionState = {
    ...disconnectedConnection(true),
    connected: true,
    status: { ...emptyStatus('kis-paper'), phase: 'ready', complete: true, observedAt: fixedIso, lastSuccessAt: fixedIso, pages: 1 },
    balance: { cash: 100_000, totalEquity: 100_000, positions: [] },
  };
  const ctx = makeBaseContext({
    state,
    connection,
    paperRisk: { day: '20261129', baselineEquity: 1_000_000, unresolvedCount: 2, orders: { observedAt: fixedIso, rows: [] } },
  });
  const todo = buildTodayTodoItems({
    available: true,
    radarItems: buildActionRadar(ctx),
    dedupedAlerts: ctx.dedupedAlerts,
    maxItems: 3,
  });

  // 1) 상위 3건: kis-unresolved (rank 0), strategy-unknown (rank 0), 긴급정지 경고 (rank 0 승격)
  //    (kis-daily-loss는 unresolvedCount=2로 인해 발생하지 않음; 절단 항목은 err-1, err-2 = error 알림 2건)
  assert.equal(todo.items.length, 3);
  assert.deepEqual(todo.items.map(i => i.title), [
    '불명·전송 중 KIS 주문 2건',
    '전략 최근 평가 불명 1건',
    '긴급정지 경고',
  ]);
  // 2) 잘린 error 알림 2건은 overflowAlertCount=2, overflowRadarUrgentCount=0(비중복), overflowUrgentCount=2(부분집합)
  assert.equal(todo.overflowAlertCount, 2);
  assert.equal(todo.overflowRadarUrgentCount, 0);
  assert.equal(todo.overflowUrgentCount, 2);
  assert.equal(todo.overflowTotalCount, 2);

  // 3) error 알림 1건 + 긴급 레이더(demo-daily-loss) 1건 동시 절단 시 비중복 합계 검증
  const stateBoth = initialState();
  stateBoth.cash = 1_000;
  stateBoth.risk.halted = true;
  stateBoth.journal = [{ id: 'j1', date: fixedIso, code: '005930', text: '원칙 준수' }];
  stateBoth.strategies.push({
    ...stateBoth.strategies[0],
    id: 'st-unk',
    name: 'KIS 불명 전략',
    environment: 'kis-paper',
    evaluations: [{ event: 'e1', at: fixedIso, revision: 1, signal: 'buy', status: 'unknown', reason: '응답 불명' }],
  });
  stateBoth.events = [
    { id: 'h-warn', time: fixedIso, level: 'warning', title: '긴급정지 경고', detail: '신규 주문 차단', read: false, target: 'risk', environment: 'shared' },
    { id: 'err-1', time: fixedIso, level: 'error', title: '오류 1', detail: '오류 상세 1', read: false, target: 'paper', environment: 'kis-paper' },
  ];
  const ctxBoth = makeBaseContext({
    state: stateBoth,
    connection,
    paperRisk: { day: '20261129', baselineEquity: 1_000_000, unresolvedCount: 2, orders: { observedAt: fixedIso, rows: [] } },
  });
  const todoBoth = buildTodayTodoItems({
    available: true,
    radarItems: buildActionRadar(ctxBoth),
    dedupedAlerts: ctxBoth.dedupedAlerts,
    maxItems: 3,
  });
  // 절단 항목: err-1(alert, urgent) + demo-daily-loss(radar, urgent) -> 비중복 1 + 1 = 2 (overflowUrgentCount=2)
  assert.equal(todoBoth.overflowAlertCount, 1);
  assert.equal(todoBoth.overflowRadarUrgentCount, 1);
  assert.equal(todoBoth.overflowUrgentCount, 2);
  assert.equal(todoBoth.overflowTotalCount, 2);
  assert.equal(formatTodayTodoOverflowSummary(todoBoth), '외 1종 경보 · 긴급 조치 1건 더 있음');
});

test('R3: formatTodayTodoOverflowSummary는 경보·긴급 레이더·기타 주의 넘침을 이중계산과 누락 없이 조합한다', () => {
  assert.equal(
    formatTodayTodoOverflowSummary({
      overflowAlertCount: 0,
      overflowRadarUrgentCount: 0,
      overflowUrgentCount: 0,
      overflowTotalCount: 0,
    }),
    '',
  );
  assert.equal(
    formatTodayTodoOverflowSummary({
      overflowAlertCount: 2,
      overflowRadarUrgentCount: 0,
      overflowUrgentCount: 2,
      overflowTotalCount: 2,
    }),
    '외 2종 경보(긴급 2건 포함) 더 있음',
  );
  assert.equal(
    formatTodayTodoOverflowSummary({
      overflowAlertCount: 0,
      overflowRadarUrgentCount: 0,
      overflowUrgentCount: 0,
      overflowTotalCount: 2,
    }),
    '외 기타 주의 2건 더 있음',
  );
  assert.equal(
    formatTodayTodoOverflowSummary({
      overflowAlertCount: 1,
      overflowRadarUrgentCount: 1,
      overflowUrgentCount: 2,
      overflowTotalCount: 4,
    }),
    '외 1종 경보 · 긴급 조치 1건 · 기타 주의 2건 더 있음',
  );
  assert.equal(
    formatTodayTodoOverflowSummary({
      overflowAlertCount: 0,
      overflowRadarUrgentCount: 1,
      overflowUrgentCount: 1,
      overflowTotalCount: 2,
    }),
    '외 긴급 조치 1건 · 기타 주의 1건 더 있음',
  );
});

test('computeAllocationSummary는 음수 총자산·음수 정산금(미수)과 총자산 0원을 명확히 구분하고 비중 산출을 보류한다', () => {
  const negativeTotal = portfolioValue(-1_500_000, [
    { code: '005930', name: '삼성전자', qty: 10, average: 100_000, price: 100_000 },
  ]);
  const negSummary = computeAllocationSummary(true, negativeTotal);
  assert.equal(negSummary.available, false);
  assert.equal(negSummary.allocReason, '음수 총자산 · 비중 산출 불가');
  assert.equal(negSummary.cashWeight, null);
  assert.equal(negSummary.segments, null);

  const deficitCash = portfolioValue(-300_000, [
    { code: '005930', name: '삼성전자', qty: 10, average: 100_000, price: 100_000 },
  ]);
  const deficitSummary = computeAllocationSummary(true, deficitCash);
  assert.equal(deficitSummary.available, false);
  assert.equal(deficitSummary.allocReason, 'D+2 정산 부족(음수 현금) · 비중 산출 보류');
  assert.equal(deficitSummary.cashWeight, null);
  assert.equal(deficitSummary.investedWeight, null);
  assert.equal(deficitSummary.segments, null);

  const zeroTotal = portfolioValue(0, []);
  const zeroSummary = computeAllocationSummary(true, zeroTotal);
  assert.equal(zeroSummary.available, false);
  assert.equal(zeroSummary.allocReason, '총자산 0원 · 비중 산출 불가');
});

test('buildDashboardDiagnosticPayload·Markdown은 D+2 정산예정금과 D+0 예수금 라벨을 구분 표기한다 (#472)', () => {
  const fixedIso = '2026-12-14T01:02:03.000Z';
  const baseState = initialState();
  const baseConn: ConnectionState = {
    ...disconnectedConnection(true),
    connected: true,
    checkedAt: fixedIso,
    balance: {
      cash: 2_000_000,
      settlementCash: 1_450_000,
      nextDayCash: 1_700_000,
      totalEquity: 2_450_000,
      positions: [{ code: '005930', name: '삼성전자', qty: 10, average: 95_000, price: 100_000 }],
    },
    authentication: { phase: 'ready', lastSuccessAt: fixedIso, validUntil: '2026-12-14T13:02:03.000Z', retryAt: null, failure: null },
    injection: { phase: 'present', missing: [] },
    status: { ...emptyStatus('kis-paper'), phase: 'ready', complete: true, pages: 1, observedAt: fixedIso, lastSuccessAt: fixedIso, error: null },
    failure: null,
    checkStartedAt: null,
  };
  const demoPortfolio = portfolioValue(baseState.cash, []);
  const kisPortfolioD2 = portfolioValue(1_450_000, baseConn.balance!.positions);
  const ctxD2 = makeBaseContext({ state: baseState, connection: baseConn });

  const d2Payload = buildDashboardDiagnosticPayload({
    ...ctxD2,
    hasObservedSnapshot: true,
    demoPortfolio,
    kisPortfolio: kisPortfolioD2,
    radarItems: buildActionRadar(ctxD2),
    missingSyntheticWatchlistCount: 0,
  });
  assert.equal(d2Payload.accounts.kis?.cashSource, 'settlement');
  assert.equal(d2Payload.accounts.kis?.settlementCash, 1_450_000);
  assert.equal(d2Payload.accounts.kis?.depositCash, 2_000_000);
  assert.equal(d2Payload.accounts.kis?.tradableCash, 1_450_000);

  const d2Md = buildDashboardDiagnosticMarkdown(d2Payload);
  assert.match(d2Md, /D\+2 정산예정금 1,450,000원 \(예수금 D\+0 2,000,000원 · 주문가용 1,450,000원\)/);

  // D+2 미제공(D+0 폴백) 케이스
  const d0Conn: ConnectionState = {
    ...baseConn,
    balance: {
      cash: 2_000_000,
      totalEquity: 3_000_000,
      positions: baseConn.balance!.positions,
    },
  };
  const kisPortfolioD0 = portfolioValue(2_000_000, d0Conn.balance!.positions);
  const ctxD0 = makeBaseContext({ state: baseState, connection: d0Conn });
  const d0Payload = buildDashboardDiagnosticPayload({
    ...ctxD0,
    hasObservedSnapshot: true,
    demoPortfolio,
    kisPortfolio: kisPortfolioD0,
    radarItems: buildActionRadar(ctxD0),
    missingSyntheticWatchlistCount: 0,
  });
  assert.equal(d0Payload.accounts.kis?.cashSource, 'dnca_fallback');
  assert.equal(d0Payload.accounts.kis?.settlementCash, null);
  const d0Md = buildDashboardDiagnosticMarkdown(d0Payload);
  assert.match(d0Md, /예수금\(D\+0\) 2,000,000원/);
});
