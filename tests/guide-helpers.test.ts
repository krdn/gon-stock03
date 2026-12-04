import test from 'node:test';
import assert from 'node:assert/strict';
import { snapshot } from './snapshot.ts';
import {
  GUIDE_SCREEN_CARDS,
  GUIDE_TROUBLESHOOT_ROWS,
  GUIDE_WORKFLOW_STEPS,
  buildGuideLiveSummary,
  filterScreenCards,
  filterTroubleshootRows,
  formatGuideKst,
  formatGuideServerNowKst,
  isStateTrustworthy,
} from '../src/pages/guide-helpers.ts';
import { DEFAULT_PAPER_AUTOPILOT_POLICY, type PaperAutopilotSnapshot } from '../shared/paper-autopilot.ts';

function makeAutopilot(overrides: Partial<PaperAutopilotSnapshot> = {}): PaperAutopilotSnapshot {
  return {
    revision: 2,
    armed: false,
    armedAt: null,
    phase: 'disarmed',
    wsMode: 'idle',
    haltReason: null,
    day: '2026-12-04',
    calendarFresh: true,
    calendarWarning: null,
    policy: {
      ...DEFAULT_PAPER_AUTOPILOT_POLICY,
      executionMode: 'shadow',
    },
    effectiveLimits: {
      maxOrderAmount: 200_000,
      maxPositionAmount: 2_500_000,
      dailyLossLimit: 300_000,
      minCashReservePct: 15,
      maxPositions: 5,
      ledgerOrderCount: 0,
      ledgerBuyAllowed: true,
      ledgerProtectiveExitSlotsRemaining: 1000,
    },
    lossLatch: {
      day: '2026-12-04',
      baselineEquity: 10_000_000,
      currentEquity: 10_000_000,
      drawdown: 0,
      dailyLossLimit: 300_000,
      locked: false,
    },
    session: {
      hasKisCredentials: true,
      hasHtsId: true,
      wsOwned: false,
      socketOwner: null,
      subscribedCodes: [],
      reconciledAt: null,
      lastDefensePollAt: null,
    },
    signalBook: null,
    positions: [],
    dailyClose: null,
    events: [],
    message: '비활성(Disarmed) 대기 상태',
    ...overrides,
  };
}

test('오프라인·로딩·오래됨·오류 상태에서는 어떤 배지·게이트도 ok(녹색)로 오표시하지 않는다', () => {
  for (const phase of ['disconnected', 'loading', 'stale', 'error'] as const) {
    const snap = snapshot();
    snap.status = {
      ...snap.status,
      phase,
      complete: false,
      error: phase === 'error' ? '서버 오류' : null,
    };

    assert.equal(isStateTrustworthy(false, snap.status), false);
    const summary = buildGuideLiveSummary({
      state: snap,
      status: snap.status,
      connection: snap.connection,
      available: false,
      serverNow: Number.NaN,
    });

    assert.equal(summary.trustworthy, false);
    assert.equal(summary.serverNowLabel, '미확인');
    assert.equal(summary.summaryBadges.length, 6);
    assert.equal(summary.gates.length, 8);
    assert.equal(summary.stepStatuses.length, 6);
    assert.equal(summary.summaryBadges.some((b) => b.tone === 'ok'), false);
    assert.equal(summary.gates.some((g) => g.tone === 'ok'), false);
    assert.equal(summary.stepStatuses.some((s) => s.tone === 'ok'), false);
    assert.equal(summary.blockers.length, 1);
    assert.equal(summary.blockers[0].id, 'blocker-offline');
  }
});

test('위험 차단(halted · unresolvedCount · shadow · 달력 만료 · 한도 클램핑 · 손실 래치)을 정확히 진단한다', () => {
  const snap = snapshot();
  const nowIso = '2026-12-04T02:45:00.000Z';
  snap.revision = 42;
  snap.risk = {
    maxOrder: 200_000,
    maxPosition: 4_000_000,
    dailyLoss: 1_000_000,
    halted: true,
  };
  snap.paperRisk = {
    day: '20261204',
    baselineEquity: 10_000_000,
    unresolvedCount: 2,
    orders: null,
  };
  snap.connection = {
    ...snap.connection,
    configured: false,
    connected: false,
    injection: { phase: 'missing', missing: ['KIS_APP_KEY', 'KIS_APP_SECRET'] },
  };
  snap.autopilot = makeAutopilot({
    armed: false,
    phase: 'halted',
    haltReason: 'calendar_stale',
    calendarFresh: false,
    calendarWarning: '2028년 달력 미검증',
    lossLatch: {
      day: '2026-12-04',
      baselineEquity: 10_000_000,
      currentEquity: 9_650_000,
      drawdown: 350_000,
      dailyLossLimit: 300_000,
      locked: true,
    },
    effectiveLimits: {
      maxOrderAmount: 200_000,
      maxPositionAmount: 2_500_000,
      dailyLossLimit: 300_000,
      minCashReservePct: 15,
      maxPositions: 5,
      ledgerOrderCount: 955,
      ledgerBuyAllowed: false,
      ledgerProtectiveExitSlotsRemaining: 45,
    },
  });

  const summary = buildGuideLiveSummary({
    state: snap,
    status: { ...snap.status, observedAt: nowIso, lastSuccessAt: nowIso },
    connection: snap.connection,
    paperRisk: snap.paperRisk,
    realtime: snap.realtime,
    available: true,
    serverNow: Date.parse(nowIso),
  });

  assert.equal(summary.trustworthy, true);
  assert.match(summary.serverNowLabel, /^2026-12-04 11:45:00 KST$/);

  const blockerIds = new Set(summary.blockers.map((b) => b.id));
  assert.ok(blockerIds.has('risk-halted'));
  assert.ok(blockerIds.has('unresolved-orders'));
  assert.ok(blockerIds.has('kis-unconfigured'));
  assert.ok(blockerIds.has('calendar-stale'));
  assert.ok(blockerIds.has('autopilot-halted'));
  assert.ok(blockerIds.has('loss-latch'));
  assert.ok(blockerIds.has('shadow-mode'));
  assert.ok(blockerIds.has('ledger-cap'));
  assert.ok(blockerIds.has('clamped-max-order'));

  const limitBadge = summary.summaryBadges.find((b) => b.id === 'limits');
  assert.equal(limitBadge?.value, '200,000원');
  assert.equal(limitBadge?.tone, 'warn');

  const unresolvedBadge = summary.summaryBadges.find((b) => b.id === 'unresolved');
  assert.equal(unresolvedBadge?.value, '2건');
  assert.equal(unresolvedBadge?.tone, 'danger');
});

test('정상 가동(live_paper · live_ws · 잔고 확인 완료 · 한도 일치) 상태에서는 사전 차단 조건이 0건이다', () => {
  const snap = snapshot();
  const nowIso = '2026-12-04T01:30:00.000Z';
  snap.risk = {
    maxOrder: 1_000_000,
    maxPosition: 4_000_000,
    dailyLoss: 1_000_000,
    halted: false,
  };
  snap.connection = {
    ...snap.connection,
    configured: true,
    connected: true,
    injection: { phase: 'present', missing: [] },
    status: {
      ...snap.connection.status,
      phase: 'ready',
      complete: true,
      observedAt: nowIso,
      lastSuccessAt: nowIso,
    },
  };
  snap.paperRisk = {
    day: '20261204',
    baselineEquity: 10_000_000,
    unresolvedCount: 0,
    orders: null,
  };
  snap.realtime = {
    phase: 'ready',
    required: true,
    ordersAllowed: true,
    message: '실시간 대조 완료',
    code: '005930',
    lastQuoteAt: nowIso,
    lastNoticeAt: null,
    reconciledAt: nowIso,
    price: 75_000,
    fresh: true,
  };
  snap.autopilot = makeAutopilot({
    armed: true,
    armedAt: nowIso,
    phase: 'live_ws',
    wsMode: 'live_ws',
    policy: {
      ...DEFAULT_PAPER_AUTOPILOT_POLICY,
      executionMode: 'live_paper',
      maxOrderAmount: 1_000_000,
    },
    effectiveLimits: {
      maxOrderAmount: 1_000_000,
      maxPositionAmount: 2_500_000,
      dailyLossLimit: 300_000,
      minCashReservePct: 15,
      maxPositions: 5,
      ledgerOrderCount: 12,
      ledgerBuyAllowed: true,
      ledgerProtectiveExitSlotsRemaining: 988,
    },
  });

  const summary = buildGuideLiveSummary({
    state: snap,
    status: { ...snap.status, observedAt: nowIso, lastSuccessAt: nowIso },
    connection: snap.connection,
    paperRisk: snap.paperRisk,
    realtime: snap.realtime,
    available: true,
    serverNow: Date.parse(nowIso),
  });

  assert.equal(summary.blockers.length, 0);
  assert.equal(summary.gates.find((g) => g.id === 'gate-halt')?.tone, 'ok');
  assert.equal(summary.gates.find((g) => g.id === 'gate-realtime')?.tone, 'ok');
  assert.equal(summary.stepStatuses.find((s) => s.stepNumber === 4)?.tone, 'ok');
});

test('정적 16개 화면 지도·6단계 흐름·트러블슈팅 점검표의 라우트와 필터가 정확하다', () => {
  assert.equal(GUIDE_WORKFLOW_STEPS.length, 6);
  assert.equal(GUIDE_SCREEN_CARDS.length, 16);
  assert.ok(GUIDE_SCREEN_CARDS.some((card) => card.path === '/settings/trading'));
  assert.equal(GUIDE_SCREEN_CARDS.some((card) => card.path === '/trading-settings'), false);
  assert.equal(GUIDE_TROUBLESHOOT_ROWS.some((row) => row.to.includes('/trading-settings')), false);

  const shadowRows = filterTroubleshootRows(GUIDE_TROUBLESHOOT_ROWS, 'autopilot', 'shadow');
  assert.equal(shadowRows.length, 1);
  assert.equal(shadowRows[0].to, '/paper');

  const opsScreens = filterScreenCards(GUIDE_SCREEN_CARDS, '운영', '매매 설정');
  assert.equal(opsScreens.length, 1);
  assert.equal(opsScreens[0].path, '/settings/trading');

  assert.equal(formatGuideKst('2026-12-04T00:00:00.000Z'), '2026-12-04 09:00:00 KST');
  assert.equal(formatGuideKst(null), '미확인');
  assert.equal(formatGuideServerNowKst(Number.NaN), '미확인');
});

function makeHealthyLiveSnapshot() {
  const snap = snapshot();
  const nowIso = '2026-12-04T01:30:00.000Z';
  snap.risk = {
    maxOrder: 1_000_000,
    maxPosition: 4_000_000,
    dailyLoss: 1_000_000,
    halted: false,
  };
  snap.connection = {
    ...snap.connection,
    configured: true,
    connected: true,
    injection: { phase: 'present', missing: [] },
    status: {
      ...snap.connection.status,
      phase: 'ready',
      complete: true,
      observedAt: nowIso,
      lastSuccessAt: nowIso,
    },
  };
  snap.paperRisk = {
    day: '20261204',
    baselineEquity: 10_000_000,
    unresolvedCount: 0,
    orders: null,
  };
  snap.realtime = {
    phase: 'ready',
    required: true,
    ordersAllowed: true,
    message: '실시간 대조 완료',
    code: '005930',
    lastQuoteAt: nowIso,
    lastNoticeAt: null,
    reconciledAt: nowIso,
    price: 75_000,
    fresh: true,
  };
  snap.autopilot = makeAutopilot({
    armed: true,
    armedAt: nowIso,
    phase: 'live_ws',
    wsMode: 'live_ws',
    policy: {
      ...DEFAULT_PAPER_AUTOPILOT_POLICY,
      executionMode: 'live_paper',
      maxOrderAmount: 1_000_000,
    },
    effectiveLimits: {
      maxOrderAmount: 1_000_000,
      maxPositionAmount: 2_500_000,
      dailyLossLimit: 300_000,
      minCashReservePct: 15,
      maxPositions: 5,
      ledgerOrderCount: 12,
      ledgerBuyAllowed: true,
      ledgerProtectiveExitSlotsRemaining: 988,
    },
    message: '실시간 자율 운용 중',
  });
  return { snap, nowIso };
}

test('[R2 Major 1] armed + live_paper + live_ws + ledgerBuyAllowed=false(baselineUnverified) 시 ok를 제거하고 warn 강등 및 buy-blocked 사유를 노출한다', () => {
  const { snap, nowIso } = makeHealthyLiveSnapshot();
  snap.autopilot = {
    ...snap.autopilot!,
    effectiveLimits: {
      ...snap.autopilot!.effectiveLimits,
      ledgerBuyAllowed: false,
    },
    message: 'baselineUnverified: 개장 기준자산 미검증으로 보호매도만 허용합니다.',
  };

  const summary = buildGuideLiveSummary({
    state: snap,
    status: { ...snap.status, observedAt: nowIso, lastSuccessAt: nowIso },
    connection: snap.connection,
    paperRisk: snap.paperRisk,
    realtime: snap.realtime,
    available: true,
    serverNow: Date.parse(nowIso),
  });

  const buyBlocked = summary.blockers.find((b) => b.id === 'buy-blocked');
  assert.ok(buyBlocked, 'buy-blocked 차단 사유가 노출되어야 한다');
  assert.equal(buyBlocked.severity, 'warn');
  assert.match(buyBlocked.reason, /baselineUnverified/);

  assert.equal(summary.summaryBadges.find((b) => b.id === 'autopilot')?.tone, 'warn');
  assert.equal(summary.stepStatuses.find((s) => s.stepNumber === 4)?.tone, 'warn');
  assert.equal(summary.gates.find((g) => g.id === 'gate-ledger')?.tone, 'warn');
});

test('[R2 Major 2] armed + live_paper + lossLatch.locked=true 시 자율·4단계 배지가 danger이며 ok 모순이 0건이다', () => {
  const { snap, nowIso } = makeHealthyLiveSnapshot();
  snap.autopilot = {
    ...snap.autopilot!,
    lossLatch: {
      ...snap.autopilot!.lossLatch,
      locked: true,
      drawdown: 320_000,
    },
    effectiveLimits: {
      ...snap.autopilot!.effectiveLimits,
      ledgerBuyAllowed: false,
    },
  };

  const summary = buildGuideLiveSummary({
    state: snap,
    status: { ...snap.status, observedAt: nowIso, lastSuccessAt: nowIso },
    connection: snap.connection,
    paperRisk: snap.paperRisk,
    realtime: snap.realtime,
    available: true,
    serverNow: Date.parse(nowIso),
  });

  assert.ok(summary.blockers.some((b) => b.id === 'loss-latch' && b.severity === 'danger'));
  assert.equal(summary.summaryBadges.find((b) => b.id === 'autopilot')?.tone, 'danger');
  assert.equal(summary.stepStatuses.find((s) => s.stepNumber === 4)?.tone, 'danger');
  assert.notEqual(summary.gates.find((g) => g.id === 'gate-limits')?.tone, 'ok');
});

test('[R2 Major 2] armed + live_paper + calendarWarning 존재 시 자율·4단계 배지가 warn으로 강등된다', () => {
  const { snap, nowIso } = makeHealthyLiveSnapshot();
  snap.autopilot = {
    ...snap.autopilot!,
    calendarFresh: true,
    calendarWarning: 'KRX 거래일 달력 스냅샷 만료(2027-12-31)가 10일 남았습니다.',
  };

  const summary = buildGuideLiveSummary({
    state: snap,
    status: { ...snap.status, observedAt: nowIso, lastSuccessAt: nowIso },
    connection: snap.connection,
    paperRisk: snap.paperRisk,
    realtime: snap.realtime,
    available: true,
    serverNow: Date.parse(nowIso),
  });

  assert.ok(summary.blockers.some((b) => b.id === 'calendar-warning' && b.severity === 'warn'));
  assert.equal(summary.summaryBadges.find((b) => b.id === 'autopilot')?.tone, 'warn');
  assert.equal(summary.stepStatuses.find((s) => s.stepNumber === 4)?.tone, 'warn');
  assert.equal(summary.gates.find((g) => g.id === 'gate-calendar')?.tone, 'warn');
});

test('[R2 Minor 1] paperRisk === undefined일 때 미확인(neutral)으로 표시하며 ok로 Fail-Open하지 않는다', () => {
  const { snap, nowIso } = makeHealthyLiveSnapshot();
  delete snap.paperRisk;

  const summary = buildGuideLiveSummary({
    state: snap,
    status: { ...snap.status, observedAt: nowIso, lastSuccessAt: nowIso },
    connection: snap.connection,
    paperRisk: undefined,
    realtime: snap.realtime,
    available: true,
    serverNow: Date.parse(nowIso),
  });

  const unresolvedBadge = summary.summaryBadges.find((b) => b.id === 'unresolved');
  assert.equal(unresolvedBadge?.value, '미확인');
  assert.equal(unresolvedBadge?.badgeText, '미확인');
  assert.equal(unresolvedBadge?.tone, 'neutral');

  const ledgerGate = summary.gates.find((g) => g.id === 'gate-ledger');
  assert.equal(ledgerGate?.tone, 'neutral');
  assert.equal(summary.stepStatuses.find((s) => s.stepNumber === 5)?.tone, 'neutral');
  assert.ok(summary.blockers.some((b) => b.id === 'paper-risk-missing'));
});

test('[R2 Minor 2] autopilot 부재 시 gate-mode·gate-ledger를 미확인(neutral)으로 표기하고 무차단 녹색을 막는다', () => {
  const { snap, nowIso } = makeHealthyLiveSnapshot();
  delete snap.autopilot;

  const summary = buildGuideLiveSummary({
    state: snap,
    status: { ...snap.status, observedAt: nowIso, lastSuccessAt: nowIso },
    connection: snap.connection,
    paperRisk: snap.paperRisk,
    realtime: snap.realtime,
    available: true,
    serverNow: Date.parse(nowIso),
  });

  const modeGate = summary.gates.find((g) => g.id === 'gate-mode');
  assert.equal(modeGate?.statusLabel, '미확인');
  assert.equal(modeGate?.tone, 'neutral');

  const ledgerGate = summary.gates.find((g) => g.id === 'gate-ledger');
  assert.equal(ledgerGate?.tone, 'neutral');
  assert.match(ledgerGate?.summary ?? '', /원장 미확인/);

  assert.equal(summary.summaryBadges.find((b) => b.id === 'autopilot')?.tone, 'neutral');
  assert.ok(summary.blockers.some((b) => b.id === 'autopilot-missing' && b.severity === 'info'));
});

test('[R2 Minor 3] realtime.required === true && ordersAllowed === false일 때 realtime-blocked 경고 사유를 포함한다', () => {
  const { snap, nowIso } = makeHealthyLiveSnapshot();
  snap.realtime = {
    phase: 'reconciling',
    required: true,
    ordersAllowed: false,
    message: 'REST 대조 확인 전까지 신규 주문을 차단합니다.',
    code: '005930',
    lastQuoteAt: nowIso,
    lastNoticeAt: null,
    reconciledAt: null,
    price: 75_000,
    fresh: true,
  };

  const summary = buildGuideLiveSummary({
    state: snap,
    status: { ...snap.status, observedAt: nowIso, lastSuccessAt: nowIso },
    connection: snap.connection,
    paperRisk: snap.paperRisk,
    realtime: snap.realtime,
    available: true,
    serverNow: Date.parse(nowIso),
  });

  assert.ok(summary.blockers.some((b) => b.id === 'realtime-blocked' && b.severity === 'warn'));
  assert.equal(summary.gates.find((g) => g.id === 'gate-realtime')?.tone, 'warn');
  assert.equal(summary.stepStatuses.find((s) => s.stepNumber === 5)?.tone, 'warn');
});
