import { test } from 'node:test';
import assert from 'node:assert/strict';
import { initialState } from '../shared/fixtures.ts';
import type { ConnectionState, DataStatus, Event, PaperRiskSnapshot, State } from '../shared/model.ts';
import { portfolioValue } from '../shared/portfolio.ts';
import type { RealtimeStatus } from '../shared/realtime.ts';
import { disconnectedConnection, emptyStatus } from '../shared/status.ts';
import {
  MAX_VALID_SERVER_NOW_MS,
  buildActionRadar,
  buildDashboardDiagnosticMarkdown,
  buildDashboardDiagnosticPayload,
  buildDashboardHud,
  buildOperatingWorkflow,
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
  formatServerFileStamp,
  formatServerNowKst,
  formatSignedPct,
  formatSignedWon,
  getValidServerNow,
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
