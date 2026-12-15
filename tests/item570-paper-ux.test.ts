import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_PAPER_AUTOPILOT_POLICY,
  paperAutopilotSnapshotSchema,
  type PaperAutopilotEvent,
  type PaperAutopilotSnapshot,
} from '../shared/paper-autopilot.ts';
import type { ConnectionState, PaperRiskSnapshot } from '../shared/model.ts';
import type { RealtimeStatus } from '../shared/realtime.ts';
import { disconnectedConnection } from '../shared/status.ts';
import {
  buildSymbolNameMap,
  describeAccountBalanceFreshness,
  describeRealtimeAutopilotDisplay,
  isAutopilotLiveWsNormalRestStale,
  isKrxRegularSessionOpen,
  summarizePaperRiskTodayOrders,
} from '../src/pages/paper-helpers.ts';
import {
  describeRealtimeAutopilotDisplay as describeRealtimeAutopilotDisplayFromLib,
  KRX_REGULAR_SESSION_CLOSE_MARGIN_MS,
} from '../src/lib/realtime-autopilot-display.ts';
import {
  filterAutopilotEvents,
  resolveCandidateLiveHolding,
  summarizeCockpitHoldingsAndOrders,
} from '../src/components/paper-autopilot-helpers.ts';

const FIXED_DAY = '2026-12-11';
const FIXED_ISO = '2026-12-11T00:02:30.000Z';

function buildSampleAutopilot(overrides: Partial<PaperAutopilotSnapshot> = {}): PaperAutopilotSnapshot {
  const base: PaperAutopilotSnapshot = {
    revision: 3,
    armed: true,
    armedAt: '2026-12-10T23:00:00.000Z',
    phase: 'live_ws',
    wsMode: 'live_ws',
    haltReason: null,
    day: FIXED_DAY,
    calendarFresh: true,
    calendarWarning: null,
    policy: { ...DEFAULT_PAPER_AUTOPILOT_POLICY },
    effectiveLimits: {
      maxOrderAmount: 1_000_000,
      maxPositionAmount: 2_500_000,
      dailyLossLimit: 300_000,
      minCashReservePct: 15,
      maxPositions: 5,
      ledgerOrderCount: 1,
      ledgerBuyAllowed: true,
      ledgerProtectiveExitSlotsRemaining: 999,
    },
    lossLatch: {
      day: FIXED_DAY,
      baselineEquity: 10_000_000,
      currentEquity: 10_015_000,
      drawdown: -15_000,
      dailyLossLimit: 300_000,
      locked: false,
    },
    session: {
      hasKisCredentials: true,
      hasHtsId: true,
      wsOwned: true,
      socketOwner: 'autopilot',
      subscribedCodes: ['207940', '005930', '000660'],
      reconciledAt: FIXED_ISO,
      lastDefensePollAt: null,
    },
    signalBook: null,
    positions: [],
    dailyClose: null,
    events: [],
    message: '실시간 WebSocket 시세 기반 자율 모의매매 감시 중입니다.',
  };

  return paperAutopilotSnapshotSchema.parse({
    ...base,
    ...overrides,
    policy: { ...base.policy, ...(overrides.policy ?? {}) },
    effectiveLimits: { ...base.effectiveLimits, ...(overrides.effectiveLimits ?? {}) },
    lossLatch: { ...base.lossLatch, ...(overrides.lossLatch ?? {}) },
    session: { ...base.session, ...(overrides.session ?? {}) },
  });
}

function buildStaleReadyConnection(overrides: Partial<ConnectionState> = {}): ConnectionState {
  const base = disconnectedConnection(true);
  return {
    ...base,
    configured: true,
    connected: false,
    checkedAt: '2026-12-10T23:55:00.000Z',
    balance: {
      cash: 9_000_000,
      totalEquity: 10_015_000,
      positions: [
        { code: '207940', name: '삼성바이오로직스', qty: 1, sellable: 1, average: 980_000, price: 995_000 },
      ],
    },
    status: {
      ...base.status,
      phase: 'stale',
      complete: true,
      observedAt: '2026-12-10T23:55:00.000Z',
      lastSuccessAt: '2026-12-10T23:55:00.000Z',
      error: null,
    },
    authentication: {
      phase: 'ready',
      lastSuccessAt: '2026-12-10T23:00:00.000Z',
      validUntil: '2026-12-11T14:00:00.000Z',
      retryAt: null,
      failure: null,
    },
    failure: null,
    ...overrides,
  };
}

test('① resolveCandidateLiveHolding은 08:00 스냅샷 heldQty=0과 실시간 positions 1주 보유를 결합해 장중 매수 배지를 생성한다', () => {
  const positionByCode = new Map([
    ['207940', { qty: 1 }],
    ['005930', { qty: 10 }],
  ]);

  const intradayBuy = resolveCandidateLiveHolding({ code: '207940', heldQty: 0 }, positionByCode);
  assert.equal(intradayBuy.liveHeldQty, 1);
  assert.equal(intradayBuy.snapshotHeldQty, 0);
  assert.equal(intradayBuy.isHeld, true);
  assert.equal(intradayBuy.boughtIntraday, true);
  assert.equal(intradayBuy.badgeLabel, '보유 중 (1주)');

  const carried = resolveCandidateLiveHolding({ code: '005930', heldQty: 10 }, positionByCode);
  assert.equal(carried.liveHeldQty, 10);
  assert.equal(carried.isHeld, true);
  assert.equal(carried.boughtIntraday, false);
  assert.equal(carried.badgeLabel, '보유 중 (10주)');

  const unheld = resolveCandidateLiveHolding({ code: '000660', heldQty: 0 }, positionByCode);
  assert.equal(unheld.liveHeldQty, 0);
  assert.equal(unheld.isHeld, false);
  assert.equal(unheld.boughtIntraday, false);
  assert.equal(unheld.badgeLabel, null);
});

test('② live_ws 중 정상 REST stale은 정보성 안내로 구분하고, 실제 장애·비-live_ws는 기존 stale 경고를 유지한다', () => {
  const liveAp = buildSampleAutopilot();
  const normalStaleConn = buildStaleReadyConnection();

  assert.equal(isAutopilotLiveWsNormalRestStale(normalStaleConn, liveAp), true);
  const infoView = describeAccountBalanceFreshness(true, normalStaleConn, liveAp);
  assert.equal(infoView.isNormalRestStale, true);
  assert.equal(infoView.hudTone, 'info');
  assert.equal(infoView.hudFreshLabel, '자율 WS 실시간 감시 중 · REST 잔고 스냅샷 (발주 시 자동 갱신)');
  assert.equal(infoView.statCashSub, '자율 WS 실시간 감시 중 · REST 잔고 스냅샷 (발주 시 자동 갱신)');

  // 실제 장애 또는 비-live_ws 대조군
  const failureConn = buildStaleReadyConnection({
    failure: { kind: 'network', message: 'KIS 연결 오류' },
  });
  assert.equal(isAutopilotLiveWsNormalRestStale(failureConn, liveAp), false);
  assert.equal(describeAccountBalanceFreshness(true, failureConn, liveAp).hudTone, 'warn');
  assert.equal(describeAccountBalanceFreshness(true, failureConn, liveAp).hudFreshLabel, '이전 조회값 · 최신 아님');

  const statusErrConn = buildStaleReadyConnection({
    status: { ...normalStaleConn.status, error: '조회 타임아웃' },
  });
  assert.equal(isAutopilotLiveWsNormalRestStale(statusErrConn, liveAp), false);

  const expiredAuthConn = buildStaleReadyConnection({
    authentication: { ...normalStaleConn.authentication, phase: 'expired' },
  });
  assert.equal(isAutopilotLiveWsNormalRestStale(expiredAuthConn, liveAp), false);

  // Minor 2 회귀 대조군: phase === 'stale'이더라도 complete !== true(부분 실패/미완료)이면 정상 완화 금지
  const incompleteStaleConn = buildStaleReadyConnection({
    status: { ...normalStaleConn.status, complete: false },
  });
  assert.equal(isAutopilotLiveWsNormalRestStale(incompleteStaleConn, liveAp), false);
  const incompleteView = describeAccountBalanceFreshness(true, incompleteStaleConn, liveAp);
  assert.equal(incompleteView.hudTone, 'warn');
  assert.equal(incompleteView.hudFreshLabel, '이전 조회값 · 최신 아님');

  const disarmedAp = buildSampleAutopilot({ armed: false, phase: 'disarmed', wsMode: 'idle' });
  assert.equal(isAutopilotLiveWsNormalRestStale(normalStaleConn, disarmedAp), false);
  assert.equal(describeAccountBalanceFreshness(true, normalStaleConn, disarmedAp).hudFreshLabel, '이전 조회값 · 최신 아님');

  const defenseAp = buildSampleAutopilot({ phase: 'defense_only_rest', wsMode: 'defense_only_rest' });
  assert.equal(isAutopilotLiveWsNormalRestStale(normalStaleConn, defenseAp), false);

  const freshReadyConn = buildStaleReadyConnection({
    connected: true,
    status: { ...normalStaleConn.status, phase: 'ready', complete: true },
  });
  const okView = describeAccountBalanceFreshness(true, freshReadyConn, liveAp);
  assert.equal(okView.hudTone, 'ok');
  assert.equal(okView.hudFreshLabel, '전체 성공값');
});

test('③ summarizePaperRiskTodayOrders는 paperRisk.orders.rows의 잔량 0 행을 체결 완료로 단정하지 않고 중립 종결·조회 안내로 분류한다', () => {
  const nameMap = buildSymbolNameMap({
    positions: [{ code: '207940', name: '삼성바이오로직스' }],
    instruments: [{ code: '005930', name: '삼성전자' }],
  });

  const paperRisk: PaperRiskSnapshot = {
    day: '20261211',
    baselineEquity: 10_000_000,
    unresolvedCount: 0,
    orders: {
      observedAt: FIXED_ISO,
      rows: [
        // 거부·취소 확정·수량 모순 주문이 포함될 수 있는 잔량 0 + cancelled=false 회귀 케이스
        { code: '005930', side: 'buy', price: 60_000, remaining: 0, cancelled: false },
        { code: '207940', side: 'buy', price: 980_000, remaining: 2, cancelled: false },
        { code: '000660', side: 'sell', price: 0, remaining: 0, cancelled: true },
      ],
    },
  };

  const summary = summarizePaperRiskTodayOrders(paperRisk, nameMap);
  assert.equal(summary.hasOrders, true);
  assert.equal(summary.observedAt, FIXED_ISO);
  assert.equal(summary.totalCount, 3);
  assert.equal(summary.zeroRemainingCount, 1);
  assert.equal('filledCount' in summary, false);
  assert.equal(summary.openCount, 1);
  assert.equal(summary.cancelledCount, 1);
  assert.equal(summary.summaryLabel, '당일 서버 대조 주문 3건 (취소 제외 잔량 0 · 1건)');
  assert.equal(summary.summaryLabel.includes('당일 체결'), false);
  assert.ok(summary.reconcileGuidance.includes('계좌·주문 조회'));

  assert.equal(summary.rows[0].displayTitle, '삼성전자 (005930)');
  assert.equal(summary.rows[0].status, 'closed_zero_remaining');
  assert.notEqual(summary.rows[0].status as string, 'filled');
  assert.equal(summary.rows[0].statusLabel, '종결 (잔량 0)');
  assert.equal(summary.rows[0].statusLabel.includes('체결 완료'), false);
  assert.equal(summary.rows[0].badgeTone, 'neutral');

  assert.equal(summary.rows[1].status, 'open');
  assert.equal(summary.rows[1].statusLabel, '미체결 잔량 2주');
  assert.equal(summary.rows[1].badgeTone, 'neutral');

  assert.equal(summary.rows[2].status, 'cancelled');
  assert.equal(summary.rows[2].displayTitle, '000660');
  assert.equal(summary.rows[2].priceText, '시장가/미기재');
  assert.equal(summary.rows[2].statusLabel, '취소');

  assert.equal(summarizePaperRiskTodayOrders(undefined, nameMap).hasOrders, false);
  assert.equal(summarizePaperRiskTodayOrders({ ...paperRisk, orders: null }, nameMap).hasOrders, false);
  assert.equal(
    summarizePaperRiskTodayOrders({ ...paperRisk, orders: { observedAt: FIXED_ISO, rows: [] } }, nameMap).hasOrders,
    false,
  );
});

test('④ describeRealtimeAutopilotDisplay는 live_ws 장중 단건 시세 지연을 수동 주문 차단 명시와 함께 구분하고 장외·revision 불일치·오류 시 기존 차단을 유지한다', () => {
  const nowMs = Date.parse('2026-12-11T00:10:00.000Z');
  const liveAp = buildSampleAutopilot();
  const readyButNoTickRealtime: RealtimeStatus = {
    phase: 'ready',
    required: false,
    ordersAllowed: false,
    message: '신규 주문 차단 · 시세 지연/장외 또는 긴급정지를 확인하세요.',
    code: '207940',
    lastQuoteAt: '2026-12-11T00:09:40.000Z',
    lastNoticeAt: null,
    reconciledAt: FIXED_ISO,
    price: 995_000,
    fresh: false,
    quoteSeconds: 5,
  };

  const view = describeRealtimeAutopilotDisplay({
    available: true,
    serverNow: nowMs,
    realtime: readyButNoTickRealtime,
    autopilot: liveAp,
    riskHalted: false,
  });
  assert.equal(view.isAutopilotSingleSymbolIdle, true);
  assert.equal(view.subscribedCount, 3);
  assert.equal(view.statusLine, '207940 · 수동 단건 주문 차단 (단건 시세 대기 · 자율 WS 3종목 감시 중)');
  assert.ok(view.messageLine.includes('수동 단건 주문은 차단'));
  assert.equal(view.hudSummary?.tone, 'info');
  assert.equal(view.hudSummary?.value, '수동 주문 차단 · 단건 시세 대기');
  assert.ok(view.hudSummary?.sub.includes('차단'));

  // 대조군 1: disconnected / reconciling / halted 시 기존 차단 문구 유지
  for (const rtPhase of ['disconnected', 'reconciling'] as const) {
    const broken = describeRealtimeAutopilotDisplay({
      available: true,
      serverNow: nowMs,
      realtime: { ...readyButNoTickRealtime, phase: rtPhase },
      autopilot: liveAp,
      riskHalted: false,
    });
    assert.equal(broken.isAutopilotSingleSymbolIdle, false);
    assert.equal(broken.hudSummary, null);
    assert.ok(broken.statusLine.includes('실시간 기준 신규 주문 차단'));
  }

  const haltedView = describeRealtimeAutopilotDisplay({
    available: true,
    serverNow: nowMs,
    realtime: readyButNoTickRealtime,
    autopilot: liveAp,
    riskHalted: true,
  });
  assert.equal(haltedView.isAutopilotSingleSymbolIdle, false);
  assert.equal(haltedView.hudSummary, null);
  assert.ok(haltedView.statusLine.includes('실시간 기준 신규 주문 차단'));

  // 대조군 2 (Minor 1): 장외 시간대(개장 전 08:30 KST / 폐장 후 16:00 KST)에서는 완화 배너 금지
  for (const offHoursIso of ['2026-12-10T23:30:00.000Z', '2026-12-11T07:00:00.000Z']) {
    const offHoursView = describeRealtimeAutopilotDisplay({
      available: true,
      serverNow: Date.parse(offHoursIso),
      realtime: readyButNoTickRealtime,
      autopilot: liveAp,
      riskHalted: false,
    });
    assert.equal(offHoursView.isAutopilotSingleSymbolIdle, false);
    assert.equal(offHoursView.hudSummary, null);
    assert.ok(offHoursView.statusLine.includes('실시간 기준 신규 주문 차단'));
  }

  // 대조군 3 (Minor 1): 시세 신선(fresh=true, 2초 전 틱)인데 ordersAllowed=false(revision 불일치 등) 시 완화 금지
  const revisionMismatchView = describeRealtimeAutopilotDisplay({
    available: true,
    serverNow: nowMs,
    realtime: {
      ...readyButNoTickRealtime,
      fresh: true,
      lastQuoteAt: '2026-12-11T00:09:58.000Z',
      ordersAllowed: false,
    },
    autopilot: liveAp,
    riskHalted: false,
  });
  assert.equal(revisionMismatchView.isAutopilotSingleSymbolIdle, false);
  assert.equal(revisionMismatchView.hudSummary, null);
  assert.ok(revisionMismatchView.statusLine.includes('실시간 기준 신규 주문 차단'));

  // 대조군 4 (Minor 1): 최근 틱 존재(2초 전)에도 서버 fresh=false(거래정지·세션 차단) 시 완화 금지
  const freshMismatchView = describeRealtimeAutopilotDisplay({
    available: true,
    serverNow: nowMs,
    realtime: {
      ...readyButNoTickRealtime,
      fresh: false,
      lastQuoteAt: '2026-12-11T00:09:58.000Z',
      ordersAllowed: false,
    },
    autopilot: liveAp,
    riskHalted: false,
  });
  assert.equal(freshMismatchView.isAutopilotSingleSymbolIdle, false);
  assert.equal(freshMismatchView.hudSummary, null);
  assert.ok(freshMismatchView.statusLine.includes('실시간 기준 신규 주문 차단'));

  // 대조군 5 (Minor 1): 오류·REST 미대조·WS 미소유 상태에서는 완화 금지
  const errorMessageView = describeRealtimeAutopilotDisplay({
    available: true,
    serverNow: nowMs,
    realtime: {
      ...readyButNoTickRealtime,
      phase: 'error',
      message: '실시간 응답 계약 오류 · REST 대조 필요',
    },
    autopilot: liveAp,
    riskHalted: false,
  });
  assert.equal(errorMessageView.isAutopilotSingleSymbolIdle, false);
  assert.equal(errorMessageView.hudSummary, null);

  const unreconciledView = describeRealtimeAutopilotDisplay({
    available: true,
    serverNow: nowMs,
    realtime: { ...readyButNoTickRealtime, reconciledAt: null },
    autopilot: liveAp,
    riskHalted: false,
  });
  assert.equal(unreconciledView.isAutopilotSingleSymbolIdle, false);
  assert.equal(unreconciledView.hudSummary, null);

  const unownedWsView = describeRealtimeAutopilotDisplay({
    available: true,
    serverNow: nowMs,
    realtime: readyButNoTickRealtime,
    autopilot: buildSampleAutopilot({
      session: { ...liveAp.session, wsOwned: false, subscribedCodes: [] },
    }),
    riskHalted: false,
  });
  assert.equal(unownedWsView.isAutopilotSingleSymbolIdle, false);
  assert.equal(unownedWsView.hudSummary, null);

  // #451 Nit 1·2·4 회귀 검증: 공용 계층 모듈(src/lib) 동일 참조, ready 상태 오류 문구 차단, 폐장 직전 10초 안전 여유 보수 차단
  assert.equal(describeRealtimeAutopilotDisplayFromLib, describeRealtimeAutopilotDisplay);
  assert.equal(KRX_REGULAR_SESSION_CLOSE_MARGIN_MS, 10_000);

  const readyErrorMessageView = describeRealtimeAutopilotDisplay({
    available: true,
    serverNow: nowMs,
    realtime: { ...readyButNoTickRealtime, phase: 'ready', message: '실시간 시세 처리 오류' },
    autopilot: liveAp,
    riskHalted: false,
  });
  assert.equal(readyErrorMessageView.isAutopilotSingleSymbolIdle, false);

  // 15:29:45 KST -> 정규장 내부(허용), 15:29:55 KST -> 폐장 10초 이내 안전 여유(Fail-Closed), 15:30:00 KST -> 장외
  assert.equal(isKrxRegularSessionOpen(Date.parse('2026-12-11T15:29:45+09:00')), true);
  assert.equal(isKrxRegularSessionOpen(Date.parse('2026-12-11T15:29:55+09:00')), false);
  assert.equal(isKrxRegularSessionOpen(Date.parse('2026-12-11T15:30:00+09:00')), false);

  const nearCloseView = describeRealtimeAutopilotDisplay({
    available: true,
    serverNow: Date.parse('2026-12-11T15:29:55+09:00'),
    realtime: readyButNoTickRealtime,
    autopilot: liveAp,
    riskHalted: false,
  });
  assert.equal(nearCloseView.isAutopilotSingleSymbolIdle, false);
  assert.equal(nearCloseView.hudSummary, null);
});

test('⑤ summarizeCockpitHoldingsAndOrders 및 filterAutopilotEvents가 보유 스트립과 차단 제외 로그 필터를 생성한다', () => {
  const events: PaperAutopilotEvent[] = [
    ...Array.from({ length: 22 }, (_, i) => ({
      id: `blk-${i}`,
      at: `2026-12-11T00:${String(30 - i).padStart(2, '0')}:00.000Z`,
      day: FIXED_DAY,
      level: 'warning' as const,
      kind: 'order_blocked' as const,
      code: '005930',
      title: `매수 보류 #${i}`,
      detail: '스프레드 상한 초과',
    })),
    {
      id: 'fill-1',
      at: '2026-12-11T00:02:00.000Z',
      day: FIXED_DAY,
      level: 'info',
      kind: 'order_submitted',
      code: '207940',
      title: '삼성바이오로직스 1주 매수 전송',
      detail: '980,000원 즉시체결 지정가',
    },
  ];

  const liveAp = buildSampleAutopilot({
    positions: [
      {
        code: '207940',
        name: '삼성바이오로직스',
        kind: 'stock',
        qty: 1,
        sellableQty: 1,
        averagePrice: 980_000,
        currentPrice: 995_000,
        highestPrice: 998_000,
        atrValue: 18_000,
        stopLossPrice: 945_700,
        chandelierStopPrice: 953_000,
        effectiveStopPrice: 953_000,
        takeProfitPrice: 1_058_400,
        distanceToStopPct: 4.22,
        entryDay: FIXED_DAY,
        carriedOver: false,
        managedByAutopilot: true,
        updatedAt: FIXED_ISO,
      },
    ],
    events,
  });

  const summary = summarizeCockpitHoldingsAndOrders({
    autopilot: liveAp,
    paperRisk: {
      day: '20261211',
      baselineEquity: 10_000_000,
      unresolvedCount: 0,
      orders: {
        observedAt: FIXED_ISO,
        rows: [{ code: '207940', side: 'buy', price: 980_000, remaining: 0, cancelled: false }],
      },
    },
  });
  assert.equal(summary.shouldShow, true);
  assert.equal(summary.holdings.length, 1);
  assert.equal(summary.holdings[0].displayTitle, '삼성바이오로직스 (207940)');
  assert.equal(summary.holdings[0].statusLabel, '당일 진입');
  assert.equal(summary.holdings[0].evalPnl.text, '+15,000원');
  assert.equal(summary.todayOrders.zeroRemainingCount, 1);
  assert.equal(summary.todayOrders.rows[0].status, 'closed_zero_remaining');
  assert.equal(summary.todayOrders.rows[0].statusLabel, '종결 (잔량 0)');

  const allRes = filterAutopilotEvents(events, 'all', 20);
  assert.equal(allRes.visibleEvents.length, 20);
  assert.equal(allRes.visibleEvents.some(ev => ev.id === 'fill-1'), false);

  const nonBlockedRes = filterAutopilotEvents(events, 'non_blocked', 20);
  assert.equal(nonBlockedRes.filteredCount, 1);
  assert.equal(nonBlockedRes.visibleEvents.map(ev => ev.id).includes('fill-1'), true);

  const nonWarningRes = filterAutopilotEvents(events, 'non_warning', 20);
  assert.equal(nonWarningRes.filteredCount, 1);
  assert.equal(nonWarningRes.visibleEvents[0].id, 'fill-1');
});
