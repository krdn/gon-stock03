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
  classifyCandidateStatus,
  describeDailyCloseCash,
  filterAutopilotEvents,
  resolveCandidateLiveHolding,
  summarizeCockpitHoldingsAndOrders,
} from '../src/components/paper-autopilot-helpers.ts';
import { initialState } from '../shared/fixtures.ts';
import { portfolioValue } from '../shared/portfolio.ts';
import { emptyStatus } from '../shared/status.ts';
import { computeKisExposure } from '../src/pages/dashboard-helpers.ts';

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

test('⑥ #480: 최소 5필드 및 확장 7필드 paperRisk.orders.rows 픽스처에서 summarizePaperRiskTodayOrders(filled===0 && remaining===0 중립 종결 유지) · describeDailyCloseCash · computeKisExposure가 무회귀 동작한다', () => {
  const nameMap = buildSymbolNameMap({
    positions: [{ code: '015760', name: '한국전력' }],
    instruments: [{ code: '005930', name: '삼성전자' }],
  });

  const mixedPaperRisk: PaperRiskSnapshot = {
    day: '20261216',
    baselineEquity: 9_900_000,
    unresolvedCount: 0,
    orders: {
      observedAt: FIXED_ISO,
      rows: [
        // (a) 최소 5필드만 가진 구 형식 호환 행
        { code: '005930', side: 'buy', price: 70_000, remaining: 2, cancelled: false },
        // (b) filled === 0 && remaining === 0 && !cancelled (거부·취소 확정 등) -> 절대 체결 완료로 오표시하지 않고 중립 '종결 (잔량 0)' 유지
        { code: '005930', side: 'buy', price: 70_000, remaining: 0, cancelled: false, qty: 3, filled: 0 },
        // (c) 신규 7개 optional 필드 전수 포함 정상 체결 행(015760 89주 매도, 실측 오차 28원 추정비용 포함)
        {
          code: '015760',
          side: 'sell',
          price: 27_350,
          remaining: 0,
          cancelled: false,
          qty: 89,
          filled: 89,
          fillAmount: 2_443_000,
          avgFillPrice: 2_443_000 / 89,
          estimatedFeeWon: 367,
          estimatedTaxWon: 4_886,
          costSource: 'estimated',
        },
      ],
    },
  };

  const summary = summarizePaperRiskTodayOrders(mixedPaperRisk, nameMap);
  assert.equal(summary.totalCount, 3);
  assert.equal(summary.openCount, 1);
  assert.equal(summary.zeroRemainingCount, 2);
  assert.equal(summary.rows[1].status, 'closed_zero_remaining');
  assert.equal(summary.rows[1].statusLabel, '종결 (잔량 0)');
  assert.equal(summary.rows[1].statusLabel.includes('체결 완료'), false);
  assert.equal(summary.rows[2].status, 'closed_zero_remaining');
  assert.equal(summary.rows[2].statusLabel, '종결 (잔량 0)');

  // describeDailyCloseCash: 추정 비용(5,253원)을 정산금 역산·덮어쓰기에 절대 사용하지 않고 closingSettlementCash / closingCash 계약을 보존한다
  const dailyCloseWith480 = {
    closingEquity: 9_896_805,
    closingCash: 7_459_030,
    closingSettlementCash: 9_896_805,
    closingNextDayCash: 7_459_030,
    estimatedCostWon: 5_253,
  };
  const closeCashDisplay = describeDailyCloseCash(dailyCloseWith480);
  assert.equal(closeCashDisplay.label, '마감 자산 / D+2 정산예정금');
  assert.equal(closeCashDisplay.cashText, '9,896,805원');
  assert.equal(closeCashDisplay.subNote, '(예수금 D+0 7,459,030원)');

  // computeKisExposure: 최소 5필드 행과 확장 7필드 행이 공존해도 미체결 매수 예약액(remaining * price) 계산이 동일해야 한다
  const state = initialState();
  const readyConn: ConnectionState = {
    ...disconnectedConnection(true),
    configured: true,
    connected: true,
    checkedAt: FIXED_ISO,
    status: {
      ...emptyStatus('kis-paper'),
      phase: 'ready',
      complete: true,
      observedAt: FIXED_ISO,
      lastSuccessAt: FIXED_ISO,
    },
    balance: {
      cash: 7_459_030,
      totalEquity: 9_896_805,
      settlementCash: 9_896_805,
      nextDayCash: 7_459_030,
      positions: [{ code: '005930', name: '삼성전자', qty: 5, sellable: 5, average: 68_000, price: 70_000 }],
    },
  };
  const kisVal = portfolioValue(readyConn.balance!.cash, readyConn.balance!.positions);
  const minimalOnlyRisk: PaperRiskSnapshot = {
    day: '20261216',
    baselineEquity: 9_900_000,
    unresolvedCount: 0,
    orders: {
      observedAt: FIXED_ISO,
      rows: [{ code: '005930', side: 'buy', price: 70_000, remaining: 2, cancelled: false }],
    },
  };
  const expMinimal = computeKisExposure(true, state, readyConn, kisVal, minimalOnlyRisk, true);
  const expExtended = computeKisExposure(true, state, readyConn, kisVal, mixedPaperRisk, true);
  assert.deepEqual(expExtended, expMinimal);
  assert.equal(expExtended.status, 'ok');
  assert.equal(expExtended.maxAmount, 5 * 70_000 + 2 * 70_000);
});

test('⑦ item:717 classifyCandidateStatus는 allocatedBudget<=0 구간을 장중 진입 완료·보유 중 제외·예산 미배정으로 구분하고 기존 판정 순위를 유지한다', () => {
  const zeroBudgetCand = { vetoed: false, votes: { totalScore: 3 }, allocatedBudget: 0 };

  // 1) 당일 장중 매수 완료(boughtIntraday: true) + allocatedBudget: 0 → 장중 진입 완료 (ok)
  const intraday = classifyCandidateStatus(zeroBudgetCand, { isHeld: true, boughtIntraday: true });
  assert.deepEqual(intraday, {
    kind: 'entered_intraday',
    label: '장중 진입 완료',
    tone: 'ok',
    reason: '당일 매수 체결 완료로 잔여 배정 회수',
  });

  // 2) 이월 보유 중(isHeld: true, boughtIntraday: false) + allocatedBudget: 0 → 보유 중 제외 (neutral)
  const carried = classifyCandidateStatus(zeroBudgetCand, { isHeld: true, boughtIntraday: false });
  assert.deepEqual(carried, {
    kind: 'held_excluded',
    label: '보유 중 제외',
    tone: 'neutral',
    reason: '이미 보유 중으로 신규 매수 배정 제외',
  });

  // 3) 미보유(isHeld: false) 또는 liveHolding 미전달 + allocatedBudget: 0 → 기존 예산 미배정 (warn)
  const expectedNoBudget = {
    kind: 'no_budget',
    label: '예산 미배정',
    tone: 'warn',
    reason: '종목·동시보유 한도 또는 예산 여력 소진',
  };
  assert.deepEqual(
    classifyCandidateStatus(zeroBudgetCand, { isHeld: false, boughtIntraday: false }),
    expectedNoBudget,
  );
  assert.deepEqual(classifyCandidateStatus(zeroBudgetCand), expectedNoBudget);
  assert.deepEqual(classifyCandidateStatus(zeroBudgetCand, null), expectedNoBudget);

  // 4) vetoed / low_score / eligible 기존 판정 순위 및 결과 불변 확인
  assert.deepEqual(
    classifyCandidateStatus(
      { vetoed: true, votes: { totalScore: 4 }, allocatedBudget: 0 },
      { isHeld: true, boughtIntraday: true },
    ),
    { kind: 'vetoed', label: '거부됨', tone: 'danger' },
  );
  assert.deepEqual(
    classifyCandidateStatus(
      { vetoed: false, votes: { totalScore: 0 }, allocatedBudget: 0 },
      { isHeld: true, boughtIntraday: true },
    ),
    {
      kind: 'low_score',
      label: '점수 미달',
      tone: 'neutral',
      reason: '합산 점수 1점 미만 관망',
    },
  );
  assert.deepEqual(
    classifyCandidateStatus(
      { vetoed: false, votes: { totalScore: 2 }, allocatedBudget: 1_000_000 },
      { isHeld: true, boughtIntraday: true },
    ),
    { kind: 'eligible', label: '진입 후보', tone: 'ok' },
  );
  assert.deepEqual(
    classifyCandidateStatus(
      { vetoed: false, votes: { totalScore: 2 }, allocatedBudget: 1_000_000 },
      { isHeld: false, boughtIntraday: false },
    ),
    { kind: 'eligible', label: '진입 후보', tone: 'ok' },
  );

  // 5) resolveCandidateLiveHolding 연계 통합 확인 (장중 신규/추가 매수 vs 이월 보유 vs 미보유)
  const positionByCode = new Map([
    ['207940', { qty: 1 }],
    ['005930', { qty: 10 }],
  ]);
  const liveIntraday = resolveCandidateLiveHolding({ code: '207940', heldQty: 0 }, positionByCode);
  const liveCarried = resolveCandidateLiveHolding({ code: '005930', heldQty: 10 }, positionByCode);
  const liveUnheld = resolveCandidateLiveHolding({ code: '035720', heldQty: 0 }, positionByCode);

  assert.equal(classifyCandidateStatus(zeroBudgetCand, liveIntraday).kind, 'entered_intraday');
  assert.equal(classifyCandidateStatus(zeroBudgetCand, liveCarried).kind, 'held_excluded');
  assert.equal(classifyCandidateStatus(zeroBudgetCand, liveUnheld).kind, 'no_budget');
});
