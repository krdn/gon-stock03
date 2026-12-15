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
  buildAutopilotPolicyLink,
  describeDailyCloseCash,
  formatPaperRiskBaselineSourceLabel,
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

test('buildAutopilotPolicyLink preserves ?code= and paperReturn state only when returning from /paper (#437)', () => {
  assert.deepEqual(
    buildAutopilotPolicyLink(AUTOPILOT_POLICY_ROUTE, {
      from: 'paper',
      code: '069500',
      paperKey: 'draft-key-1',
    }),
    {
      to: '/paper?code=069500#paper-autopilot-policy',
      state: { paperReturn: 'draft-key-1' },
    },
  );

  assert.deepEqual(
    buildAutopilotPolicyLink(AUTOPILOT_POLICY_ROUTE, {
      from: 'paper',
      code: null,
      paperKey: undefined,
    }),
    {
      to: '/paper?code=005930#paper-autopilot-policy',
    },
  );

  assert.deepEqual(
    buildAutopilotPolicyLink(AUTOPILOT_POLICY_ROUTE, {
      from: 'risk',
      code: '069500',
      paperKey: 'draft-key-1',
    }),
    {
      to: '/paper#paper-autopilot-policy',
    },
  );
});

test('formatPaperRiskBaselineSourceLabel maps all baselineSource tiers with legacy fallback (#467)', () => {
  assert.equal(formatPaperRiskBaselineSourceLabel('autopilot_latch'), '자율매매 개장 기준');
  assert.equal(formatPaperRiskBaselineSourceLabel('verified_opening'), '전일 마감 검증 기준');
  assert.equal(formatPaperRiskBaselineSourceLabel('paper_first_order'), '첫 주문 기준');
  assert.equal(formatPaperRiskBaselineSourceLabel(undefined), '첫 주문 기준');
});

test('describeDailyCloseCash displays D+2 closingSettlementCash without conflating null with D+0 closingCash (#467)', () => {
  const positive = describeDailyCloseCash({
    closingEquity: 10_050_000,
    closingCash: 9_800_000,
    closingSettlementCash: 9_946_930,
  });
  assert.equal(positive.label, '마감 자산 / D+2 정산예정금');
  assert.equal(positive.equityText, '10,050,000원');
  assert.equal(positive.cashText, '9,946,930원');
  assert.equal(positive.cashTone, '');
  assert.equal(positive.subNote, '(예수금 D+0 9,800,000원)');

  const deficit = describeDailyCloseCash({
    closingEquity: 500_000,
    closingCash: 100_000,
    closingSettlementCash: -15_420,
  });
  assert.equal(deficit.label, '마감 자산 / D+2 정산예정금');
  assert.equal(deficit.cashText, '-15,420원');
  assert.equal(deficit.cashTone, 'down');
  assert.equal(deficit.subNote, '(예수금 D+0 100,000원)');

  const explicitNull = describeDailyCloseCash({
    closingEquity: 10_000_000,
    closingCash: 9_500_000,
    closingSettlementCash: null,
  });
  assert.equal(explicitNull.label, '마감 자산 / 현금');
  assert.equal(explicitNull.cashText, '9,500,000원');
  assert.equal(explicitNull.subNote, '(D+2 정산예정금 미확인)');

  const legacyUndefined = describeDailyCloseCash({
    closingEquity: 10_000_000,
    closingCash: 9_500_000,
    closingSettlementCash: undefined,
  });
  assert.equal(legacyUndefined.label, '마감 자산 / 현금');
  assert.equal(legacyUndefined.cashText, '9,500,000원');
  assert.equal(legacyUndefined.subNote, null);
});
