import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_PAPER_AUTOPILOT_POLICY,
  paperAutopilotSnapshotSchema,
  type PaperAutopilotSnapshot,
} from '../shared/paper-autopilot.ts';
import {
  AUTOPILOT_EXECUTION_MODE_LABELS,
  AUTOPILOT_POLICY_ANCHOR_ID,
  AUTOPILOT_POLICY_ROUTE,
  isAutopilotPolicyHash,
  summarizeAutopilotLimits,
} from '../src/components/paper-autopilot-helpers.ts';

function sampleAutopilot(overrides: Partial<PaperAutopilotSnapshot> = {}): PaperAutopilotSnapshot {
  const base: PaperAutopilotSnapshot = {
    revision: 4,
    armed: false,
    armedAt: null,
    phase: 'disarmed',
    wsMode: 'idle',
    haltReason: null,
    day: '2026-12-10',
    calendarFresh: true,
    calendarWarning: null,
    policy: {
      ...DEFAULT_PAPER_AUTOPILOT_POLICY,
      executionMode: 'live_paper',
      maxOrderAmount: 2_500_000,
      maxPositionAmount: 4_000_000,
      dailyLossLimit: 500_000,
    },
    effectiveLimits: {
      maxOrderAmount: 2_500_000,
      maxPositionAmount: 3_000_000,
      dailyLossLimit: 300_000,
      minCashReservePct: 15,
      maxPositions: 5,
      ledgerOrderCount: 0,
      ledgerBuyAllowed: true,
      ledgerProtectiveExitSlotsRemaining: 1000,
    },
    lossLatch: {
      day: '2026-12-10',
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
      reconciledAt: '2026-12-10T01:00:00.000Z',
      lastDefensePollAt: null,
    },
    signalBook: null,
    positions: [],
    dailyClose: null,
    events: [],
    message: '비가동 대기 상태',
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

test('summarizeAutopilotLimits returns null when autopilot snapshot is absent', () => {
  assert.equal(summarizeAutopilotLimits(undefined), null);
});

test('summarizeAutopilotLimits formats revision, effective/policy limits, execution mode, and link route', () => {
  const summary = summarizeAutopilotLimits(sampleAutopilot());
  assert.ok(summary);
  assert.equal(summary.revision, 4);
  assert.equal(summary.title, '자율 모의매매 정책 한도 (현재 r4)');
  assert.equal(summary.executionMode, 'live_paper');
  assert.equal(summary.executionModeLabel, 'KIS 모의 자동발주');
  assert.equal(summary.armedLabel, '비가동 대기');
  assert.equal(summary.effectiveMaxOrderAmount, 2_500_000);
  assert.equal(summary.policyMaxOrderAmount, 2_500_000);
  assert.equal(summary.effectiveMaxPositionAmount, 3_000_000);
  assert.equal(summary.policyMaxPositionAmount, 4_000_000);
  assert.equal(summary.effectiveDailyLossLimit, 300_000);
  assert.equal(summary.policyDailyLossLimit, 500_000);
  assert.equal(summary.hudOrderLimitText, '자율 1회 2,500,000원');
  assert.equal(summary.guidance, '실효 한도 = 전역 공통 한도와 자율 정책 중 작은 값 적용');
  assert.equal(summary.policyHref, '/paper#paper-autopilot-policy');
});

test('summarizeAutopilotLimits reflects shadow execution mode and armed state', () => {
  const summary = summarizeAutopilotLimits(
    sampleAutopilot({
      revision: 7,
      armed: true,
      policy: {
        ...DEFAULT_PAPER_AUTOPILOT_POLICY,
        executionMode: 'shadow',
        maxOrderAmount: 1_200_000,
      },
      effectiveLimits: {
        maxOrderAmount: 1_200_000,
        maxPositionAmount: 2_500_000,
        dailyLossLimit: 300_000,
        minCashReservePct: 15,
        maxPositions: 5,
        ledgerOrderCount: 3,
        ledgerBuyAllowed: true,
        ledgerProtectiveExitSlotsRemaining: 997,
      },
    }),
  );
  assert.ok(summary);
  assert.equal(summary.title, '자율 모의매매 정책 한도 (현재 r7)');
  assert.equal(summary.executionModeLabel, AUTOPILOT_EXECUTION_MODE_LABELS.shadow);
  assert.equal(summary.executionModeLabel, 'Shadow 관찰');
  assert.equal(summary.armedLabel, '가동 중');
  assert.equal(summary.hudOrderLimitText, '자율 1회 1,200,000원');
});

test('isAutopilotPolicyHash strictly matches #paper-autopilot-policy anchor', () => {
  assert.equal(AUTOPILOT_POLICY_ANCHOR_ID, 'paper-autopilot-policy');
  assert.equal(AUTOPILOT_POLICY_ROUTE, '/paper#paper-autopilot-policy');
  assert.equal(isAutopilotPolicyHash('#paper-autopilot-policy'), true);
  assert.equal(isAutopilotPolicyHash('#paper-autopilot'), false);
  assert.equal(isAutopilotPolicyHash('paper-autopilot-policy'), false);
  assert.equal(isAutopilotPolicyHash(''), false);
  assert.equal(isAutopilotPolicyHash(null), false);
  assert.equal(isAutopilotPolicyHash(undefined), false);
});
