import { test, expect, type Page } from '@playwright/test';
import {
  DEFAULT_PAPER_AUTOPILOT_POLICY,
  paperAutopilotSnapshotSchema,
  type PaperAutopilotEvent,
  type PaperAutopilotSnapshot,
} from '../../shared/paper-autopilot';
import type { StateSnapshot } from '../../shared/model';
import { snapshot } from '../snapshot';

const SAMPLE_HASH = 'a'.repeat(64);
const FIXED_ISO = '2026-12-03T01:15:00.000Z';
const FIXED_DAY = '2026-12-03';

/** 테스트용 유효 `PaperAutopilotSnapshot`을 스키마 검증과 함께 생성한다. */
function buildAutopilot(overrides: Partial<PaperAutopilotSnapshot> = {}): PaperAutopilotSnapshot {
  const base: PaperAutopilotSnapshot = {
    revision: 1,
    armed: false,
    armedAt: null,
    phase: 'disarmed',
    wsMode: 'idle',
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
      ledgerOrderCount: 12,
      ledgerBuyAllowed: true,
      ledgerProtectiveExitSlotsRemaining: 988,
    },
    lossLatch: {
      day: FIXED_DAY,
      baselineEquity: 10_000_000,
      currentEquity: 10_120_000,
      drawdown: -120_000,
      dailyLossLimit: 300_000,
      locked: false,
    },
    session: {
      hasKisCredentials: true,
      hasHtsId: true,
      wsOwned: false,
      socketOwner: null,
      subscribedCodes: [],
      reconciledAt: FIXED_ISO,
      lastDefensePollAt: null,
    },
    signalBook: null,
    positions: [],
    dailyClose: null,
    events: [],
    message: '비활성(Disarmed) 대기 상태 · 명시적 가동 전에는 주문을 전송하지 않습니다.',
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

/** 실시간 운용(`live_ws`) 복합 데이터(4상태 기회 큐·방어 포지션·25건 로그·장후 마감 요약)를 구성한다. */
function buildRichLiveAutopilot(overrides: Partial<PaperAutopilotSnapshot> = {}): PaperAutopilotSnapshot {
  const events: PaperAutopilotEvent[] = Array.from({ length: 25 }, (_, i) => ({
    id: `ev-${i + 1}`,
    at: `2026-12-03T01:${String(59 - i).padStart(2, '0')}:00.000Z`,
    day: FIXED_DAY,
    level: i === 0 ? 'warning' : i === 1 ? 'error' : 'info',
    kind: i === 0 ? 'order_blocked' : i === 1 ? 'ws_mode' : i === 2 ? 'order_submitted' : 'signal_book',
    code: i % 2 === 0 ? '005930' : '000660',
    title: `자율 판단 이벤트 #${i + 1}`,
    detail: `세부 판단 기록 #${i + 1} · 스프레드·호가 검증 완료`,
  }));

  return buildAutopilot({
    revision: 3,
    armed: true,
    armedAt: FIXED_ISO,
    phase: 'live_ws',
    wsMode: 'live_ws',
    session: {
      hasKisCredentials: true,
      hasHtsId: true,
      wsOwned: true,
      socketOwner: 'autopilot',
      subscribedCodes: ['005930', '000660', '069500'],
      reconciledAt: FIXED_ISO,
      lastDefensePollAt: null,
    },
    signalBook: {
      day: FIXED_DAY,
      inputsHash: SAMPLE_HASH,
      generatedAt: FIXED_ISO,
      midSession: true,
      cautiousMacro: true,
      studioCandidatesUsed: 2,
      subscribedCodes: ['005930', '000660', '069500'],
      warnings: ['거시 변동성 주의 레짐 적용 중'],
      candidates: [
        {
          code: '005930',
          name: '삼성전자',
          kind: 'stock',
          sector: '전기전자',
          heldQty: 10,
          asOfDate: '20261202',
          lastClose: 74_800,
          entryTriggerPrice: 75_500,
          breakoutOnly: true,
          stopPrice: 72_200,
          takeProfitPrice: 81_500,
          chandelierStop: 73_100,
          atrValue: 1_200,
          relativeVolume: 1.85,
          votes: { trend: 1, squeeze: 1, meanReversion: 0, breakout: 1, studio: 1, totalScore: 4 },
          studioEvidence: {
            candidateId: 'cand-studio-1',
            genomeId: 'gen-alpha-9',
            stage: 'paper_probation',
            artifactHash: 'b'.repeat(64),
            datasetSha: 'c'.repeat(64),
          },
          vetoed: false,
          vetoReasons: [],
          allocatedBudget: 950_000,
          exposureRoom: 1_750_000,
          subscribed: true,
          sources: ['morning', 'studio', 'holding'],
          reasons: ['20일 돌파 상방 추세', '전략 스튜디오 모의검증 승격'],
        },
        {
          code: '000660',
          name: 'SK하이닉스',
          kind: 'stock',
          sector: '전기전자',
          heldQty: 0,
          asOfDate: '20261202',
          lastClose: 185_000,
          entryTriggerPrice: 186_500,
          breakoutOnly: false,
          stopPrice: 179_000,
          takeProfitPrice: 201_000,
          chandelierStop: null,
          atrValue: 4_500,
          relativeVolume: 0.9,
          votes: { trend: -1, squeeze: 0, meanReversion: 1, breakout: -1, studio: 0, totalScore: -1 },
          studioEvidence: null,
          vetoed: true,
          vetoReasons: ['스프레드 상한(50bps) 초과 우려', '합산 점수 기준 미달'],
          allocatedBudget: 0,
          exposureRoom: 2_500_000,
          subscribed: true,
          sources: ['watchlist', 'liquidity'],
          reasons: [],
        },
        {
          code: '035420',
          name: 'NAVER',
          kind: 'stock',
          sector: '서비스업',
          heldQty: 0,
          asOfDate: '20261202',
          lastClose: 210_000,
          entryTriggerPrice: 212_000,
          breakoutOnly: false,
          stopPrice: 202_000,
          takeProfitPrice: 228_000,
          chandelierStop: null,
          atrValue: 3_500,
          relativeVolume: 1.0,
          votes: { trend: 0, squeeze: 0, meanReversion: 0, breakout: 0, studio: 0, totalScore: 0 },
          studioEvidence: null,
          vetoed: false,
          vetoReasons: [],
          allocatedBudget: 500_000,
          exposureRoom: 2_500_000,
          subscribed: false,
          sources: ['watchlist'],
          reasons: [],
        },
        {
          code: '035720',
          name: '카카오',
          kind: 'stock',
          sector: '서비스업',
          heldQty: 0,
          asOfDate: '20261202',
          lastClose: 45_000,
          entryTriggerPrice: 45_500,
          breakoutOnly: false,
          stopPrice: 43_400,
          takeProfitPrice: 49_000,
          chandelierStop: null,
          atrValue: 900,
          relativeVolume: 1.3,
          votes: { trend: 1, squeeze: 1, meanReversion: 0, breakout: 0, studio: 0, totalScore: 2 },
          studioEvidence: null,
          vetoed: false,
          vetoReasons: [],
          allocatedBudget: 0,
          exposureRoom: 0,
          subscribed: false,
          sources: ['liquidity'],
          reasons: [],
        },
      ],
    },
    positions: [
      {
        code: '005930',
        name: '삼성전자',
        kind: 'stock',
        qty: 10,
        sellableQty: 10,
        averagePrice: 72_000,
        currentPrice: 76_000,
        highestPrice: 77_200,
        atrValue: 1_100,
        stopLossPrice: 69_480,
        chandelierStopPrice: 74_450,
        effectiveStopPrice: 74_450,
        takeProfitPrice: 77_760,
        distanceToStopPct: 2.04,
        entryDay: '2026-12-02',
        carriedOver: true,
        managedByAutopilot: true,
        updatedAt: FIXED_ISO,
      },
      {
        code: '069500',
        name: 'KODEX 200',
        kind: 'etf',
        qty: 15,
        sellableQty: 12,
        averagePrice: 36_000,
        currentPrice: 36_400,
        highestPrice: 36_500,
        atrValue: 420,
        stopLossPrice: 34_740,
        chandelierStopPrice: 34_200,
        effectiveStopPrice: 34_740,
        takeProfitPrice: 38_880,
        distanceToStopPct: 4.56,
        entryDay: FIXED_DAY,
        carriedOver: false,
        managedByAutopilot: true,
        updatedAt: FIXED_ISO,
      },
      {
        code: '005380',
        name: '현대차',
        kind: 'stock',
        qty: 3,
        sellableQty: 3,
        averagePrice: 240_000,
        currentPrice: null,
        highestPrice: 242_000,
        atrValue: 4_000,
        stopLossPrice: 231_600,
        chandelierStopPrice: 232_000,
        effectiveStopPrice: 232_000,
        takeProfitPrice: 259_200,
        distanceToStopPct: 3.33,
        entryDay: FIXED_DAY,
        carriedOver: false,
        managedByAutopilot: true,
        updatedAt: FIXED_ISO,
      },
    ],
    dailyClose: {
      day: FIXED_DAY,
      completedAt: '2026-12-03T06:42:00.000Z',
      completeness: 'complete',
      completenessNote: null,
      baselineEquity: 10_000_000,
      closingEquity: 10_185_000,
      closingCash: 8_879_000,
      pnlAmount: 185_000,
      pnlPct: 1.85,
      ordersCount: 4,
      filledBuyCount: 2,
      filledSellCount: 1,
      carriedPositions: [
        { code: '005930', qty: 10, highestPrice: 77_200, effectiveStopPrice: 74_450 },
      ],
      syncTriggered: true,
      syncStatus: '동기화 완료',
      journalId: 'jrnl-20261203',
    },
    events,
    message: '실시간 WebSocket 시세 기반 자율 모의매매 감시 중입니다.',
    ...overrides,
  });
}

async function mockPaperRoutes(
  page: Page,
  getState: () => StateSnapshot,
  getLedgerOrders: () => unknown[] = () => [],
) {
  await page.route('**/api/state', route => route.fulfill({ json: getState() }));
  await page.route('**/api/kis/ledger', route => route.fulfill({ json: { orders: getLedgerOrders() } }));
}

test('가동·해제·정책 CAS(빈값 되돌리기·저장중 잠금·자동동기화·HTTP 409 충돌병합·비가동 shadow→live_paper 확인)를 검증한다', async ({
  page,
}) => {
  let currentAutopilot = buildAutopilot({ revision: 1, armed: false, phase: 'disarmed', wsMode: 'idle' });
  const armPayloads: unknown[] = [];
  const disarmRequests: { method: string; body: unknown }[] = [];
  const policyPayloads: unknown[] = [];

  let releasePolicySave: (() => void) | null = null;
  let holdNextPolicySave = false;
  let conflictNextPolicySave = false;

  await mockPaperRoutes(page, () => ({ ...snapshot(), autopilot: currentAutopilot }));

  await page.route('**/api/autopilot/arm', route => {
    const body = route.request().postDataJSON();
    armPayloads.push(body);
    currentAutopilot = buildAutopilot({
      ...currentAutopilot,
      armed: true,
      armedAt: FIXED_ISO,
      phase: 'live_ws',
      wsMode: 'live_ws',
      session: { ...currentAutopilot.session, wsOwned: true, socketOwner: 'autopilot', subscribedCodes: ['005930'] },
      message: '실시간 WebSocket 시세 기반 자율 모의매매 감시 중입니다.',
    });
    return route.fulfill({ json: { autopilot: currentAutopilot, message: '자율 모의매매 감시를 가동했습니다.' } });
  });

  await page.route('**/api/autopilot/disarm', route => {
    disarmRequests.push({ method: route.request().method(), body: route.request().postDataJSON() });
    currentAutopilot = buildAutopilot({
      ...currentAutopilot,
      armed: false,
      armedAt: null,
      phase: 'disarmed',
      wsMode: 'idle',
      session: { ...currentAutopilot.session, wsOwned: false, socketOwner: null, subscribedCodes: [] },
      message: '비활성(Disarmed) 대기 상태 · 명시적 가동 전에는 주문을 전송하지 않습니다.',
    });
    return route.fulfill({ json: { autopilot: currentAutopilot, message: '자율 모의매매를 즉시 해제했습니다.' } });
  });

  await page.route('**/api/autopilot/policy', async route => {
    const body = route.request().postDataJSON() as {
      expectedRevision: number;
      policy: Partial<PaperAutopilotSnapshot['policy']>;
    };
    policyPayloads.push(body);
    if (holdNextPolicySave) {
      holdNextPolicySave = false;
      await new Promise<void>(resolve => {
        releasePolicySave = resolve;
      });
    }
    if (conflictNextPolicySave) {
      conflictNextPolicySave = false;
      currentAutopilot = buildAutopilot({
        ...currentAutopilot,
        revision: currentAutopilot.revision + 1,
        policy: { ...currentAutopilot.policy, maxOrderAmount: 2_000_000 },
      });
      return route.fulfill({
        status: 409,
        json: {
          code: 'REVISION_CONFLICT',
          error: '다른 요청에서 자율 운용 정책이 변경되었습니다. 최신 리비전을 확인하세요.',
          currentRevision: currentAutopilot.revision,
        },
      });
    }
    currentAutopilot = buildAutopilot({
      ...currentAutopilot,
      revision: currentAutopilot.revision + 1,
      policy: { ...currentAutopilot.policy, ...body.policy },
    });
    return route.fulfill({ json: { autopilot: currentAutopilot, message: '자율 모의매매 정책을 저장했습니다.' } });
  });

  await page.goto('/paper');
  const cockpit = page.locator('#paper-autopilot');
  await expect(cockpit).toBeVisible();
  await expect(cockpit.getByTestId('autopilot-phase-badge')).toHaveText('대기');

  // 1) 가동(arm) → 해제(disarm)
  await cockpit.getByRole('button', { name: '자율 모의매매 가동', exact: true }).click();
  await expect.poll(() => armPayloads).toEqual([{ expectedRevision: 1 }]);
  await expect(cockpit.getByTestId('autopilot-phase-badge')).toHaveText('실시간 운용');

  await cockpit.getByRole('button', { name: '자율 모의매매 즉시 해제', exact: true }).click();
  await expect.poll(() => disarmRequests).toEqual([
    { method: 'POST', body: { reason: '사용자 수동 즉시 해제' } },
  ]);
  await expect(cockpit.getByTestId('autopilot-phase-badge')).toHaveText('대기');

  // 2) 정책 편집기 기본 접힘 확인 → 펼침
  const policyDetails = cockpit.locator('details.ap-policy-details');
  await expect(policyDetails).not.toHaveAttribute('open', '');
  await policyDetails.locator('summary').click();
  await expect(policyDetails).toHaveAttribute('open', '');

  const saveBtn = policyDetails.getByRole('button', { name: '정책 저장', exact: true });
  const resetBtn = policyDetails.getByRole('button', { name: '변경 되돌리기', exact: true });
  const armBtn = cockpit.getByRole('button', { name: '자율 모의매매 가동', exact: true });
  await expect(saveBtn).toBeDisabled();
  await expect(resetBtn).toBeDisabled();

  // 빈 문자열·음수 오류 입력 시: isDirty=true → 변경 되돌리기 활성 + 저장 차단 + 미저장 초안으로 가동 차단
  const maxPosInput = policyDetails.getByLabel('최대 동시 보유 종목 수');
  await maxPosInput.fill('');
  await expect(policyDetails.getByRole('alert')).toContainText('최대 동시 보유 종목 수 값을 입력하세요.');
  await expect(resetBtn).toBeEnabled();
  await expect(saveBtn).toBeDisabled();
  await expect(armBtn).toBeDisabled();
  await expect(cockpit.getByRole('note', { name: '자율 모의매매 가동 차단 사유' })).toContainText(
    '편집 중인 정책을 먼저 저장하거나 되돌린 뒤 가동하세요.',
  );

  await maxPosInput.fill('-2');
  await expect(policyDetails.getByRole('alert')).toContainText('최대 동시 보유 종목 수 범위는 1~10종목입니다.');
  await expect(resetBtn).toBeEnabled();
  await expect(saveBtn).toBeDisabled();

  // 최신 백엔드(PR #327) minCashReservePct 하한(15%) 정합 검증: 14 입력 시 범위 오류 + 저장 잠금
  const cashReserveInput = policyDetails.getByLabel('최소 현금 예비율 (%)');
  await expect(cashReserveInput).toHaveAttribute('min', '15');
  await expect(policyDetails).toContainText('허용 범위 15~80%');
  await cashReserveInput.fill('14');
  await expect(policyDetails.getByRole('alert').filter({ hasText: '최소 현금 예비율 범위는 15~80%입니다.' })).toBeVisible();
  await expect(cashReserveInput).toHaveAttribute('aria-invalid', 'true');
  await expect(saveBtn).toBeDisabled();

  await resetBtn.click();
  await expect(maxPosInput).toHaveValue('5');
  await expect(cashReserveInput).toHaveValue('15');
  await expect(resetBtn).toBeDisabled();
  await expect(armBtn).toBeEnabled();

  // 3) 정책 수정 후 POST 응답 대기 중 입력·버튼 잠금(aria-busy) 검증
  await policyDetails.getByLabel('실행 모드').selectOption('shadow');
  await policyDetails.getByLabel('매수 방식').selectOption('market');
  await policyDetails.getByLabel('1회 최대 주문금액 (원)').fill('1500000');
  await maxPosInput.fill('4');
  await policyDetails.getByLabel('손절률 (%)').fill('4.5');
  await policyDetails.getByLabel('샹들리에 ATR 추적손절 사용').uncheck();
  await expect(saveBtn).toBeEnabled();

  holdNextPolicySave = true;
  await saveBtn.click();
  await expect(policyDetails.locator('form')).toHaveAttribute('aria-busy', 'true');
  await expect(maxPosInput).toBeDisabled();
  await expect(policyDetails.getByLabel('실행 모드')).toBeDisabled();
  await expect(policyDetails.getByRole('button', { name: '정책 저장 중…' })).toBeDisabled();
  await expect(resetBtn).toBeDisabled();
  await expect(policyDetails.getByRole('button', { name: '기본값 채우기', exact: true })).toBeDisabled();

  releasePolicySave!();
  await expect(policyDetails.locator('form')).toHaveAttribute('aria-busy', 'false');
  await expect.poll(() => policyPayloads).toEqual([
    {
      expectedRevision: 1,
      policy: {
        executionMode: 'shadow',
        buyOrderMode: 'market',
        maxOrderAmount: 1_500_000,
        maxPositions: 4,
        stopLossPct: 4.5,
        useChandelierTrail: false,
      },
    },
  ]);
  await expect(policyDetails.locator('summary')).toContainText('리비전 r2');

  // 4) 미편집(!isDirty) 상태에서 외부 revision 증가 시 충돌 배너 0건 + 자동 동기화
  currentAutopilot = buildAutopilot({
    ...currentAutopilot,
    revision: 3,
    policy: { ...currentAutopilot.policy, maxPositions: 7 },
  });
  await expect(maxPosInput).toHaveValue('7', { timeout: 6000 });
  await expect(policyDetails.getByTestId('autopilot-policy-conflict')).toHaveCount(0);

  // 5) 편집 중 실제 서버 HTTP 409 충돌 응답 → 최신 상태 재조회 → 충돌 병합 배너 노출 → 병합 후 새 revision 저장
  await maxPosInput.fill('6');
  conflictNextPolicySave = true;
  await saveBtn.click();
  await expect(
    cockpit.getByRole('alert').filter({ hasText: '다른 요청에서 자율 운용 정책이 변경되었습니다. 최신 리비전을 확인하세요.' }),
  ).toBeVisible();
  await expect(policyDetails.getByTestId('autopilot-policy-conflict')).toBeVisible();
  await expect(maxPosInput).toHaveValue('6');
  await expect(saveBtn).toBeDisabled();

  await policyDetails.getByRole('button', { name: '내 변경 항목만 최신 정책 위에 적용', exact: true }).click();
  await expect(policyDetails.getByTestId('autopilot-policy-conflict')).toHaveCount(0);
  await expect(policyDetails.getByLabel('1회 최대 주문금액 (원)')).toHaveValue('2000000');
  await expect(maxPosInput).toHaveValue('6');
  await expect(saveBtn).toBeEnabled();

  await saveBtn.click();
  await expect.poll(() => policyPayloads.length).toBe(3);
  expect(policyPayloads[1]).toEqual({ expectedRevision: 3, policy: { maxPositions: 6 } });
  expect(policyPayloads[2]).toEqual({ expectedRevision: 4, policy: { maxPositions: 6 } });
  await expect(policyDetails.locator('summary')).toContainText('리비전 r5');

  // 6) 비가동(armed: false) 상태에서도 shadow → live_paper 전환(및 기본값 채우기) 시 확인 체크박스 필수 검증
  await expect(cockpit.getByRole('button', { name: '자율 모의매매 가동', exact: true })).toBeVisible();
  await policyDetails.getByLabel('실행 모드').selectOption('live_paper');
  const liveConfirm = policyDetails.getByTestId('autopilot-armed-live-confirm');
  await expect(liveConfirm).toBeVisible();
  await expect(saveBtn).toBeDisabled();

  // 기본값 채우기를 통한 shadow → live_paper 전환도 동일하게 확인 체크를 요구
  await resetBtn.click();
  await policyDetails.getByRole('button', { name: '기본값 채우기', exact: true }).click();
  await expect(liveConfirm).toBeVisible();
  await expect(saveBtn).toBeDisabled();

  await liveConfirm.getByRole('checkbox').check();
  await expect(saveBtn).toBeEnabled();
  await saveBtn.click();
  await expect.poll(() => policyPayloads.length).toBe(4);
  expect(policyPayloads[3]).toMatchObject({ expectedRevision: 5, policy: { executionMode: 'live_paper' } });
});

test('전역 busy(지연 시세 조회 진행 중)에서도 자율 모의매매 즉시 해제가 즉시 작동하고 중복 클릭은 1회로 억제된다', async ({
  page,
}) => {
  let currentAutopilot = buildRichLiveAutopilot();
  let releaseMarket!: () => void;
  const marketGate = new Promise<void>(resolve => {
    releaseMarket = resolve;
  });
  let releaseDisarm!: () => void;
  const disarmGate = new Promise<void>(resolve => {
    releaseDisarm = resolve;
  });
  const disarmCalls: { method: string; body: unknown }[] = [];

  await mockPaperRoutes(page, () => ({ ...snapshot(), autopilot: currentAutopilot }));
  await page.route('**/api/kis/market', async route => {
    await marketGate;
    return route.fulfill({
      json: {
        quote: {
          code: '005930',
          price: 75_000,
          change: 0,
          upper: 90_000,
          lower: 50_000,
          tickSize: 100,
          stopped: false,
          receivedAt: FIXED_ISO,
        },
        bars: [],
      },
    });
  });
  await page.route('**/api/autopilot/disarm', async route => {
    disarmCalls.push({ method: route.request().method(), body: route.request().postDataJSON() });
    await disarmGate;
    currentAutopilot = buildAutopilot({
      ...currentAutopilot,
      armed: false,
      armedAt: null,
      phase: 'disarmed',
      wsMode: 'idle',
      session: { ...currentAutopilot.session, wsOwned: false, socketOwner: null, subscribedCodes: [] },
    });
    return route.fulfill({ json: { autopilot: currentAutopilot, message: '자율 모의매매를 즉시 해제했습니다.' } });
  });

  await page.goto('/paper');
  const cockpit = page.locator('#paper-autopilot');
  const marketBtn = page.getByRole('button', { name: '시세·일봉 조회' });
  const disarmBtn = cockpit.getByRole('button', { name: '자율 모의매매 즉시 해제', exact: true });

  // 느린 시세 조회 시작 → 앱 전역 busy 활성화
  await marketBtn.click();
  await expect(marketBtn).toBeDisabled();

  // 전역 busy 중에도 즉시 해제 버튼은 활성 유지
  await expect(disarmBtn).toBeEnabled();
  await disarmBtn.click();
  await expect(cockpit.getByRole('button', { name: '해제 처리 중…' })).toBeDisabled();

  // 중복 클릭이 발생하지 않았는지 확인 후 해제 응답 방출
  expect(disarmCalls).toEqual([{ method: 'POST', body: { reason: '사용자 수동 즉시 해제' } }]);
  releaseDisarm();

  // /api/kis/market 완료 전에도 즉시 해제 결과가 반영됨
  await expect(cockpit.getByTestId('autopilot-phase-badge')).toHaveText('대기');
  await expect(cockpit.getByRole('button', { name: '자율 모의매매 가동', exact: true })).toBeVisible();
  expect(disarmCalls).toHaveLength(1);

  releaseMarket();
  await expect(marketBtn).toBeEnabled();
});

test('독립 disarm 응답이 HTML 200·네트워크/타임아웃 실패·선행 폴링 후 재조회 503일 때 거짓 성공과 영문 원문을 차단한다', async ({
  page,
}) => {
  const UNVERIFIED_MSG =
    '해제 응답을 확인하지 못했습니다. 상태를 새로고침해 실제 해제 여부를 확인하고 필요 시 다시 눌러 주세요.';
  let currentAutopilot = buildRichLiveAutopilot();
  let disarmMode: 'html200' | 'network_fail' | 'timedout' | 'poll_then_resync_fail' = 'html200';
  let failStateRefresh = false;
  let releaseDelayedDisarm: (() => void) | null = null;

  await page.route('**/api/state', route =>
    failStateRefresh
      ? route.fulfill({ status: 503, body: 'unavailable' })
      : route.fulfill({ json: { ...snapshot(), autopilot: currentAutopilot } }),
  );
  await page.route('**/api/kis/ledger', route => route.fulfill({ json: { orders: [] } }));
  await page.route('**/api/autopilot/disarm', async route => {
    if (disarmMode === 'html200') {
      return route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: '<!doctype html><html><body>SPA fallback</body></html>',
      });
    }
    if (disarmMode === 'network_fail') {
      return route.abort('failed');
    }
    if (disarmMode === 'timedout') {
      return route.abort('timedout');
    }
    await new Promise<void>(resolve => {
      releaseDelayedDisarm = resolve;
    });
    const disarmed = buildAutopilot({ ...currentAutopilot, armed: false, armedAt: null, phase: 'disarmed', wsMode: 'idle' });
    return route.fulfill({ json: { autopilot: disarmed, message: '자율 모의매매를 즉시 해제했습니다.' } });
  });

  await page.goto('/paper');
  const cockpit = page.locator('#paper-autopilot');
  const disarmBtn = cockpit.getByRole('button', { name: '자율 모의매매 즉시 해제', exact: true });

  // 1) HTTP 200 HTML 폴백 응답 → 거짓 성공 금지 + 한국어 미확인 경고 + 버튼 재활성화
  await disarmBtn.click();
  await expect(cockpit.getByRole('alert')).toContainText(UNVERIFIED_MSG);
  await expect(cockpit).not.toContainText('자율 모의매매를 즉시 해제했습니다.');
  await expect(disarmBtn).toBeEnabled();

  // 2) 네트워크 실패(TypeError: Failed to fetch) → 영문 원문 비노출 + 한국어 미확인 경고
  disarmMode = 'network_fail';
  await disarmBtn.click();
  await expect(cockpit.getByRole('alert')).toContainText(UNVERIFIED_MSG);
  await expect(page.locator('body')).not.toContainText('Failed to fetch');
  await expect(disarmBtn).toBeEnabled();

  // 3) 타임아웃/지연 중단 에러 복구 → 한국어 미확인 경고 + 버튼 재활성화
  disarmMode = 'timedout';
  await disarmBtn.click();
  await expect(cockpit.getByRole('alert')).toContainText(UNVERIFIED_MSG);
  await expect(disarmBtn).toBeEnabled();

  // 4) 별도 3초 폴링이 먼저 armed: false를 반영했더라도 해제 직후 syncStateAfterAction 재조회가 503 실패하면 거짓 성공 금지
  disarmMode = 'poll_then_resync_fail';
  await disarmBtn.click();
  await expect(cockpit.getByRole('button', { name: '해제 처리 중…' })).toBeDisabled();

  // disarm 요청이 응답하기 전에 별도 폴링이 armed: false 상태를 먼저 반영
  currentAutopilot = buildAutopilot({ ...currentAutopilot, armed: false, armedAt: null, phase: 'disarmed', wsMode: 'idle' });
  await expect(cockpit.getByTestId('autopilot-phase-badge')).toHaveText('대기', { timeout: 6000 });

  // 이제 disarm 직후 호출될 syncStateAfterAction의 /api/state 요청만 503 실패하도록 전환 후 disarm 200 응답 방출
  failStateRefresh = true;
  releaseDelayedDisarm!();
  await expect(cockpit.getByRole('alert')).toContainText(UNVERIFIED_MSG);
  await expect(cockpit).not.toContainText('자율 모의매매를 즉시 해제했습니다.');
});

test('live_ws 5단계 파이프라인(슬롯 임박·정직 상태)·기회 큐 4상태 배지·시세 미수신·키보드 탭을 검증한다', async ({
  page,
}) => {
  let currentAutopilot = buildRichLiveAutopilot();
  await mockPaperRoutes(page, () => ({ ...snapshot(), autopilot: currentAutopilot }));

  await page.goto('/paper');
  const cockpit = page.locator('#paper-autopilot');

  // 헤더 & 5단계 파이프라인
  await expect(cockpit.getByTestId('autopilot-phase-badge')).toHaveText('실시간 운용');
  await expect(cockpit.getByTestId('autopilot-wsmode-badge')).toContainText('실시간 WebSocket');

  const stages = cockpit.getByRole('list', { name: '5단계 자율 순환 파이프라인' }).locator('> li');
  await expect(stages).toHaveCount(5);
  await expect(stages.nth(0)).toContainText('① 세션·자격증명');
  await expect(stages.nth(1)).toContainText('전략 스튜디오 반영: 2건');
  await expect(stages.nth(2)).toContainText('신규 매수 활성');
  await expect(stages.nth(2)).toContainText('보호매도 잔여 988슬롯');
  await expect(stages.nth(3)).toContainText('WS 구독: 3 / 18종목');
  await expect(stages.nth(4)).toContainText('실시간 WS 방어 중 (보유 3종목)');

  // 탭 A: 기회 큐 4상태 배지 검증 (진입 후보 / 거부됨 / 점수 미달 / 예산 미배정)
  const tablist = cockpit.getByRole('tablist', { name: '자율 모의매매 상세 관제 탭' });
  const tabCandidates = tablist.getByRole('tab', { name: /포착된 기회 큐/ });
  const tabPositions = tablist.getByRole('tab', { name: /자율 방어 포지션/ });
  const tabLogs = tablist.getByRole('tab', { name: /최근 판단 로그/ });

  const candidatePanel = cockpit.getByRole('tabpanel', { name: /포착된 기회 큐/ });
  await expect(candidatePanel).toHaveAttribute('tabindex', '0');
  await expect(candidatePanel.getByRole('row').filter({ hasText: '삼성전자' })).toContainText('진입 후보');
  await expect(candidatePanel.getByRole('row').filter({ hasText: 'SK하이닉스' })).toContainText('거부됨');
  await expect(candidatePanel.getByRole('row').filter({ hasText: 'NAVER' })).toContainText('점수 미달');
  await expect(candidatePanel.getByRole('row').filter({ hasText: '카카오' })).toContainText('예산 미배정');

  // 키보드 탭 이동 전수 검증 (ArrowRight → ArrowRight → ArrowLeft → End → Home)
  await tabCandidates.focus();
  await page.keyboard.press('ArrowRight');
  await expect(tabPositions).toBeFocused();
  await expect(tabPositions).toHaveAttribute('aria-selected', 'true');

  const posPanel = cockpit.getByRole('tabpanel', { name: /자율 방어 포지션/ });
  await expect(posPanel).toHaveAttribute('tabindex', '0');
  await expect(posPanel).toContainText('실시간 WS 방어 중 (보유 3종목)');
  await expect(posPanel.getByRole('row').filter({ hasText: '삼성전자' })).toContainText('샹들리에 ATR 추적손절');
  await expect(posPanel.getByRole('row').filter({ hasText: '삼성전자' })).toContainText('손절까지 +2.04%');
  await expect(posPanel.getByRole('row').filter({ hasText: 'KODEX 200' })).toContainText('고정 손절선');
  // currentPrice === null인 현대차는 평균가 기준 +3.33% 대신 '시세 미수신' 표시
  const hyundaiRow = posPanel.getByRole('row').filter({ hasText: '현대차' });
  await expect(hyundaiRow).toContainText('시세 미수신');
  await expect(hyundaiRow).not.toContainText('+3.33%');

  await page.keyboard.press('ArrowRight');
  await expect(tabLogs).toBeFocused();
  const logsPanel = cockpit.getByRole('tabpanel', { name: /최근 판단 로그/ });
  await expect(logsPanel).toHaveAttribute('tabindex', '0');
  await expect(logsPanel).toContainText('+185,000원 (+1.85%)');
  await expect(logsPanel.getByRole('link', { name: /일지 기록됨 \(jrnl-20261203\)/ })).toHaveAttribute('href', '/journal');
  await expect(logsPanel.locator('.ap-event-item')).toHaveCount(20);

  await page.keyboard.press('ArrowLeft');
  await expect(tabPositions).toBeFocused();
  await page.keyboard.press('End');
  await expect(tabLogs).toBeFocused();
  await page.keyboard.press('Home');
  await expect(tabCandidates).toBeFocused();

  // 원장 보호매도 슬롯 임박(<= 25) 시 danger 톤 우선 적용 + 비가동 시 감시 비활성·매수 대기 정직 표시
  currentAutopilot = buildRichLiveAutopilot({
    armed: false,
    phase: 'disarmed',
    wsMode: 'idle',
    effectiveLimits: {
      ...currentAutopilot.effectiveLimits,
      ledgerOrderCount: 980,
      ledgerBuyAllowed: false,
      ledgerProtectiveExitSlotsRemaining: 20,
    },
  });
  await page.reload();
  await expect(stages.nth(2)).toHaveClass(/tone-danger/);
  await expect(stages.nth(2)).toContainText('원장 슬롯 임박');
  await expect(stages.nth(4)).toContainText('보유 3종목 · 감시 비활성(비가동)');

  // 가동 중(armed: true) + phase === 'post_close_done' → 장외 감시 비활성·익일 개장 대기 정직 표시
  currentAutopilot = buildRichLiveAutopilot({
    armed: true,
    phase: 'post_close_done',
    wsMode: 'idle',
  });
  await page.reload();
  await expect(stages.nth(2)).toContainText('당일 장마감');
  await expect(stages.nth(4)).toContainText('보유 3종목 · 당일 장후 마감 완료 (장외 감시 비활성 · 익일 개장 대기)');
  await cockpit.getByRole('tab', { name: /자율 방어 포지션/ }).click();
  await expect(cockpit.getByRole('tabpanel', { name: /자율 방어 포지션/ })).toContainText(
    '당일 장후 마감 완료 (장외 감시 비활성 · 익일 개장 대기)',
  );
});

test('강제 정지 해소 재가동·정지 중 정책피드백 보존·sending/unknown 점프·장전소켓 안내·라이브리전 정숙화를 검증한다', async ({
  page,
}) => {
  const unknownLedgerOrder = {
    requestId: '11111111-1111-4111-8111-111111111111',
    code: '005930',
    side: 'buy',
    qty: 2,
    price: 70_000,
    createdAt: '2026-12-03T01:00:00Z',
    tradeDate: '20261203',
    status: 'unknown',
    filled: 0,
    remaining: 2,
    message: '응답 불명',
  };
  const unknownWithBrokerOrder = {
    requestId: '33333333-3333-4333-8333-333333333333',
    code: '005930',
    side: 'buy',
    qty: 1,
    price: 71_000,
    createdAt: '2026-12-03T01:02:00Z',
    tradeDate: '20261203',
    status: 'unknown',
    brokerId: '9876',
    filled: 0,
    remaining: 1,
    message: '주문번호 확인됨 · 대조 필요',
  };
  const sendingLedgerOrder = {
    requestId: '44444444-4444-4444-8444-444444444444',
    code: '005930',
    side: 'buy',
    qty: 1,
    price: 72_000,
    createdAt: '2026-12-03T01:03:00Z',
    tradeDate: '20261203',
    status: 'sending',
    filled: 0,
    remaining: 1,
    message: 'KIS 모의 전송 중',
  };
  const filledLedgerOrder = {
    requestId: '22222222-2222-4222-8222-222222222222',
    code: '000660',
    side: 'buy',
    qty: 1,
    price: 180_000,
    createdAt: '2026-12-03T01:05:00Z',
    tradeDate: '20261203',
    status: 'filled',
    brokerId: '1234',
    filled: 1,
    remaining: 0,
    message: '체결',
  };

  let ledgerOrders: unknown[] = [];
  let ledgerFetchCount = 0;
  let currentState: StateSnapshot = {
    ...snapshot(),
    autopilot: buildAutopilot({
      armed: true,
      armedAt: FIXED_ISO,
      phase: 'defense_only_rest',
      wsMode: 'defense_only_rest',
      calendarWarning: 'KRX 거래일 달력이 15일 후 만료됩니다.',
      lossLatch: {
        day: FIXED_DAY,
        baselineEquity: 10_000_000,
        currentEquity: 9_650_000,
        drawdown: 350_000,
        dailyLossLimit: 300_000,
        locked: true,
      },
      session: {
        hasKisCredentials: true,
        hasHtsId: false,
        wsOwned: false,
        socketOwner: null,
        subscribedCodes: [],
        reconciledAt: FIXED_ISO,
        lastDefensePollAt: FIXED_ISO,
      },
    }),
  };

  const armCalls: unknown[] = [];
  await page.route('**/api/state', route => route.fulfill({ json: currentState }));
  await page.route('**/api/kis/ledger', route => {
    ledgerFetchCount++;
    return route.fulfill({ json: { orders: ledgerOrders } });
  });
  await page.route('**/api/autopilot/arm', route => {
    armCalls.push(route.request().postDataJSON());
    currentState = {
      ...currentState,
      autopilot: buildAutopilot({
        ...currentState.autopilot!,
        armed: true,
        armedAt: FIXED_ISO,
        phase: 'live_ws',
        wsMode: 'live_ws',
        haltReason: null,
      }),
    };
    return route.fulfill({ json: { autopilot: currentState.autopilot, message: '자율 모의매매 감시를 가동했습니다.' } });
  });
  await page.route('**/api/autopilot/policy', route => {
    const body = route.request().postDataJSON() as { policy: Partial<PaperAutopilotSnapshot['policy']> };
    currentState = {
      ...currentState,
      autopilot: buildAutopilot({
        ...currentState.autopilot!,
        revision: currentState.autopilot!.revision + 1,
        policy: { ...currentState.autopilot!.policy, ...body.policy },
      }),
    };
    return route.fulfill({ json: { autopilot: currentState.autopilot, message: '자율 모의매매 정책을 저장했습니다.' } });
  });

  await page.goto('/paper');
  const cockpit = page.locator('#paper-autopilot');

  // 1) 동적 폴링 시각/손실액은 라이브 리전 바깥에 배치되고, 정적 헤드라인 및 달력 경고 문구는 role="status"를 가짐
  await expect(cockpit.getByTestId('autopilot-defense-banner').locator('strong')).toHaveAttribute('role', 'status');
  await expect(cockpit.getByTestId('autopilot-loss-latch-banner').locator('strong')).toHaveAttribute('role', 'status');
  await expect(cockpit.getByTestId('autopilot-calendar-banner').locator('[role="status"]')).toContainText(
    'KRX 거래일 달력이 15일 후 만료됩니다.',
  );
  const dynamicInsideLive = await cockpit.evaluate(root => {
    const nodes = [
      root.querySelector('[data-testid="autopilot-defense-poll-meta"]'),
      root.querySelector('[data-testid="autopilot-loss-latch-meta"]'),
    ];
    return nodes.some(el => Boolean(el?.closest('[role="status"], [role="alert"], [aria-live]')));
  });
  expect(dynamicInsideLive).toBe(false);

  // 2) halted(risk_halted): 긴급정지 ON → 차단 + /risk 링크 / 긴급정지 OFF → 재가동 허용 + 정지 중 정책 저장 피드백 보존
  const riskHaltedState = snapshot();
  riskHaltedState.risk = { ...riskHaltedState.risk, halted: true };
  currentState = {
    ...riskHaltedState,
    autopilot: buildAutopilot({ armed: false, phase: 'halted', haltReason: 'risk_halted' }),
  };
  await page.reload();
  await expect(cockpit.getByTestId('autopilot-halt-banner')).toContainText('직전 강제 정지 이력 (전역 긴급정지)');
  await expect(cockpit.getByTestId('autopilot-halt-banner').locator('a[href="/risk"]')).toBeVisible();
  await expect(cockpit.getByRole('note', { name: '자율 모의매매 가동 차단 사유' }).locator('a[href="/risk"]')).toBeVisible();
  await expect(cockpit.getByRole('button', { name: '자율 모의매매 가동', exact: true })).toBeDisabled();

  // 정지 상태에서 정책 저장 시 완료 피드백이 증발하지 않고 유지됨
  const policyDetails = cockpit.locator('details.ap-policy-details');
  await policyDetails.locator('summary').click();
  await policyDetails.getByLabel('최대 동시 보유 종목 수').fill('4');
  await policyDetails.getByRole('button', { name: '정책 저장', exact: true }).click();
  await expect(cockpit.getByText('자율 모의매매 정책을 저장했습니다.')).toBeVisible();

  // 긴급정지 해제됨(risk.halted = false), 직전 haltReason/halted가 남아도 재가동 가능!
  currentState = {
    ...snapshot(),
    autopilot: buildAutopilot({ revision: 2, armed: false, phase: 'halted', haltReason: 'risk_halted' }),
  };
  await page.reload();
  const armBtn = cockpit.getByRole('button', { name: '자율 모의매매 가동', exact: true });
  await expect(armBtn).toBeEnabled();
  await armBtn.click();
  await expect.poll(() => armCalls).toEqual([{ expectedRevision: 2 }]);
  await expect(cockpit.getByText('자율 모의매매 감시를 가동했습니다.')).toBeVisible();

  // 가동('arm') 성공 피드백은 이후 halted(reconcile_failed) 전환 시 즉시 정리되고 #paper-broker 링크가 노출됨
  currentState = {
    ...snapshot(),
    autopilot: buildAutopilot({ revision: 2, armed: false, phase: 'halted', haltReason: 'reconcile_failed' }),
  };
  await expect(cockpit.getByText('자율 모의매매 감시를 가동했습니다.')).toHaveCount(0, { timeout: 6000 });
  await expect(cockpit.getByTestId('autopilot-halt-banner').locator('a[href="#paper-broker"]')).toBeVisible();

  // 3) unknown_order + brokerId 없는 unknown: 클릭 시 await loadLedger() 완료 후 새로 읽힌 행 기준으로 불명 복구 조회 포커스
  ledgerOrders = [filledLedgerOrder];
  const unresolvedState = snapshot();
  unresolvedState.paperRisk = { day: '20261203', baselineEquity: 10_000_000, unresolvedCount: 1, orders: null };
  currentState = {
    ...unresolvedState,
    autopilot: buildAutopilot({ armed: false, phase: 'halted', haltReason: 'unknown_order' }),
  };
  await page.reload();
  await expect(armBtn).toBeDisabled();
  const haltLink = cockpit.getByTestId('autopilot-halt-banner').locator('a');
  await expect(haltLink).toHaveAttribute('href', '#paper-ledger');

  await page.getByRole('group', { name: '앱 주문 원장 상태 필터' }).getByRole('button', { name: '완료(체결·취소)' }).click();
  // 클릭 시점의 loadLedger 재조회 결과에 비로소 unknown 주문이 포함되도록 설정 → await loadLedger() 순서 검증
  ledgerOrders = [unknownLedgerOrder, filledLedgerOrder];
  const fetchesBeforeJump = ledgerFetchCount;
  await haltLink.click();
  await expect.poll(() => ledgerFetchCount).toBeGreaterThan(fetchesBeforeJump);
  await expect(page.locator('.paper-orders tbody tr')).toHaveCount(2);
  await expect(page.getByRole('button', { name: '불명 복구 조회', exact: true })).toBeFocused();

  // 4) brokerId가 있는 unknown 주문 및 실제 status: 'sending' 주문 점프: 계좌·주문 조회 버튼 포커스
  ledgerOrders = [unknownWithBrokerOrder, filledLedgerOrder];
  await page.reload();
  await expect(armBtn).toBeDisabled();
  await cockpit.getByTestId('autopilot-halt-banner').locator('a').click();
  await expect(page.getByRole('button', { name: '계좌·주문 조회' })).toBeFocused();

  ledgerOrders = [sendingLedgerOrder, filledLedgerOrder];
  await page.reload();
  await expect(armBtn).toBeDisabled();
  await cockpit.getByTestId('autopilot-halt-banner').locator('a').click();
  await expect(page.getByRole('button', { name: '계좌·주문 조회' })).toBeFocused();

  // 5) paperRisk.unresolvedCount가 0으로 바뀌면 스테일 로컬 원장이 있어도 가동 해제 + loadLedger 자동 재조회
  const fetchesBeforeClear = ledgerFetchCount;
  const resolvedState = snapshot();
  resolvedState.paperRisk = { day: '20261203', baselineEquity: 10_000_000, unresolvedCount: 0, orders: null };
  ledgerOrders = [filledLedgerOrder];
  currentState = {
    ...resolvedState,
    autopilot: buildAutopilot({ armed: false, phase: 'halted', haltReason: 'unknown_order' }),
  };
  await expect(armBtn).toBeEnabled({ timeout: 6000 });
  await expect.poll(() => ledgerFetchCount).toBeGreaterThan(fetchesBeforeClear);

  // 6) socketOwner: 'morning'(보호 감시 정지 유도 제거 + /portfolio?environment=kis-paper) + restricted_disabled 차단 문구 검증
  currentState = {
    ...snapshot(),
    autopilot: buildAutopilot({
      armed: false,
      phase: 'restricted_disabled',
      calendarFresh: false,
      calendarWarning: 'KRX 달력 미검증 연도입니다.',
      session: {
        hasKisCredentials: false,
        hasHtsId: false,
        wsOwned: false,
        socketOwner: 'morning',
        subscribedCodes: [],
        reconciledAt: null,
        lastDefensePollAt: null,
      },
    }),
  };
  await page.reload();
  await expect(armBtn).toBeDisabled();
  const blockBox = cockpit.getByRole('note', { name: '자율 모의매매 가동 차단 사유' });
  await expect(blockBox).toContainText('전용 실행 모드(1회 승인·단일 전략 계약)에서는 자율 모의매매를 가동할 수 없습니다.');
  await expect(blockBox).toContainText(
    '장전·이월 운용이 실시간 소켓을 사용 중입니다. 당일 승인된 장전 계획이 있으면 수신을 정지해도 장 마감(폐장 + 10분) 전에는 가동할 수 없으니 기존 보호 감시를 유지하고 장 마감 이후 가동하세요.',
  );
  await expect(blockBox.locator('a[href="/portfolio?environment=kis-paper"]')).toContainText('장전 운용 계획 확인');
  await expect(blockBox.locator('a[href="#paper-realtime"]')).toHaveCount(0);
  await expect(blockBox.locator('a[href="/settings/trading"]')).toBeVisible();
  await expect(blockBox.locator('a[href="/settings"]')).toBeVisible();
  await expect(blockBox.locator('a[href="/data"]')).toBeVisible();
});

test('state.autopilot 미포함 구 스냅샷에서 추가 fetch·오류 토스트 없이 비활성 요약으로 하위 호환된다', async ({
  page,
}) => {
  const autopilotRequests: string[] = [];
  const pageErrors: string[] = [];
  page.on('request', req => {
    if (new URL(req.url()).pathname.startsWith('/api/autopilot')) {
      autopilotRequests.push(req.url());
    }
  });
  page.on('pageerror', err => pageErrors.push(err.message));

  await mockPaperRoutes(page, () => snapshot());
  await page.goto('/paper');

  const cockpit = page.locator('#paper-autopilot');
  await expect(cockpit).toBeVisible();
  await expect(cockpit).toContainText('자율 모의매매 미연결/대기 — 서버 최신 상태에서 활성화 가능');
  await expect(page.locator('.toast.error')).toHaveCount(0);
  expect(autopilotRequests).toEqual([]);
  expect(pageErrors).toEqual([]);

  await page.locator('.paper-quick-nav a[href="#paper-autopilot"]').click();
  await expect(cockpit).toBeFocused();
});

test('데스크톱(1440×900)과 모바일(390×844)에서 가로 오버플로 0px 및 모바일 전 인터랙티브 요소 44px 이상을 보장한다', async ({
  page,
}) => {
  let currentAutopilot = buildRichLiveAutopilot({
    calendarWarning: 'KRX 달력 만료 14일 전입니다.',
    lossLatch: {
      day: FIXED_DAY,
      baselineEquity: 10_000_000,
      currentEquity: 9_680_000,
      drawdown: 320_000,
      dailyLossLimit: 300_000,
      locked: true,
    },
  });
  const errors: string[] = [];
  page.on('pageerror', err => errors.push(err.message));

  await mockPaperRoutes(page, () => ({ ...snapshot(), autopilot: currentAutopilot }));

  const viewports = [
    { name: 'desktop', width: 1440, height: 900 },
    { name: 'mobile', width: 390, height: 844 },
  ];

  for (const vp of viewports) {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    await page.goto('/paper');

    const cockpit = page.locator('#paper-autopilot');
    await expect(cockpit).toBeVisible();

    let overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow, `${vp.name} collapsed tabA`).toBeLessThanOrEqual(0);

    await cockpit.getByRole('tab', { name: /자율 방어 포지션/ }).click();
    overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow, `${vp.name} tabB`).toBeLessThanOrEqual(0);

    await cockpit.getByRole('tab', { name: /최근 판단 로그/ }).click();
    overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow, `${vp.name} tabC`).toBeLessThanOrEqual(0);

    await cockpit.locator('details.ap-policy-details summary').click();
    await expect(cockpit.locator('details.ap-policy-details')).toHaveAttribute('open', '');
    overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow, `${vp.name} policy open`).toBeLessThanOrEqual(0);

    if (vp.name === 'mobile') {
      // 모바일에서 보이는 모든 클릭·터치 컨트롤(button, a, summary, 체크박스 라벨) >= 44px 검증
      const targetViolations = await cockpit.evaluate(root => {
        const selectors = 'button, a, summary, label.ap-check-field';
        const nodes = [...root.querySelectorAll<HTMLElement>(selectors)];
        const failed: string[] = [];
        for (const el of nodes) {
          const rect = el.getBoundingClientRect();
          if (rect.width === 0 && rect.height === 0) continue;
          if (rect.height < 44 || rect.width < 44) {
            failed.push(`${el.tagName}:${(el.textContent ?? '').trim().slice(0, 24)}=${Math.round(rect.width)}x${Math.round(rect.height)}`);
          }
        }
        return failed;
      });
      expect(targetViolations).toEqual([]);
    }
  }

  // 모바일에서 실제 HTTP 409 충돌 병합 배너 버튼(>= 44px) 및 차단 사유 인라인 링크(>= 44px) + 오버플로 0px 실측
  await page.route('**/api/autopilot/policy', route => {
    currentAutopilot = buildRichLiveAutopilot({
      ...currentAutopilot,
      revision: currentAutopilot.revision + 1,
      policy: { ...currentAutopilot.policy, maxOrderAmount: 1_800_000 },
    });
    return route.fulfill({
      status: 409,
      json: {
        code: 'REVISION_CONFLICT',
        error: '다른 요청에서 자율 운용 정책이 변경되었습니다. 최신 리비전을 확인하세요.',
        currentRevision: currentAutopilot.revision,
      },
    });
  });

  const mobileCockpit = page.locator('#paper-autopilot');
  const mobilePolicy = mobileCockpit.locator('details.ap-policy-details');
  await mobilePolicy.getByLabel('최대 동시 보유 종목 수').fill('4');
  await mobilePolicy.getByRole('button', { name: '정책 저장', exact: true }).click();
  const conflictBanner = mobilePolicy.getByTestId('autopilot-policy-conflict');
  await expect(conflictBanner).toBeVisible();

  const conflictBtnViolations = await conflictBanner.evaluate(root => {
    const nodes = [...root.querySelectorAll<HTMLElement>('button')];
    return nodes
      .map(el => ({ text: (el.textContent ?? '').trim(), rect: el.getBoundingClientRect() }))
      .filter(({ rect }) => rect.height < 44 || rect.width < 44)
      .map(({ text, rect }) => `${text}=${Math.round(rect.width)}x${Math.round(rect.height)}`);
  });
  expect(conflictBtnViolations).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);

  currentAutopilot = buildAutopilot({
    armed: false,
    phase: 'restricted_disabled',
    session: {
      hasKisCredentials: false,
      hasHtsId: false,
      wsOwned: false,
      socketOwner: 'morning',
      subscribedCodes: [],
      reconciledAt: null,
      lastDefensePollAt: null,
    },
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  const cockpit = page.locator('#paper-autopilot');
  await expect(cockpit.getByRole('note', { name: '자율 모의매매 가동 차단 사유' })).toBeVisible();
  const mobileBlockOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(mobileBlockOverflow).toBeLessThanOrEqual(0);
  const blockLinkViolations = await cockpit.evaluate(root => {
    const nodes = [...root.querySelectorAll<HTMLElement>('button, a, summary')];
    const failed: string[] = [];
    for (const el of nodes) {
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) continue;
      if (rect.height < 44 || rect.width < 44) {
        failed.push(`${el.tagName}:${(el.textContent ?? '').trim().slice(0, 24)}=${Math.round(rect.width)}x${Math.round(rect.height)}`);
      }
    }
    return failed;
  });
  expect(blockLinkViolations).toEqual([]);

  expect(errors).toEqual([]);
});

test('Phase 0-A 안전 UI: KIS 모의 자동발주(warn) 표기 · 가동 중 실행 모드 잠금 안내 · 기존 보유 종목 명시 인수 체크리스트(기본 미체크 보호) 및 모바일 44px 터치 타깃을 검증한다', async ({
  page,
}) => {
  let currentAutopilot = buildAutopilot({
    revision: 1,
    armed: false,
    phase: 'disarmed',
    wsMode: 'idle',
    policy: { ...DEFAULT_PAPER_AUTOPILOT_POLICY, executionMode: 'live_paper' },
  });
  const baseSnap = snapshot();
  const stateWithExistingHoldings = (): StateSnapshot => ({
    ...baseSnap,
    connection: {
      ...baseSnap.connection,
      configured: true,
      balance: {
        cash: 8_000_000,
        totalEquity: 10_000_000,
        positions: [
          { code: '000660', name: 'SK하이닉스', qty: 3, sellable: 3, average: 180_000, price: 182_000 },
          { code: '035420', name: 'NAVER', qty: 4, sellable: 4, average: 210_000, price: 208_000 },
        ],
      },
    },
    autopilot: currentAutopilot,
  });

  const armPayloads: unknown[] = [];
  await mockPaperRoutes(page, stateWithExistingHoldings);
  await page.route('**/api/autopilot/arm', route => {
    const body = route.request().postDataJSON() as {
      expectedRevision?: number;
      adoptExistingHoldings?: string[];
    };
    armPayloads.push(body);
    const adopted = new Set(body.adoptExistingHoldings ?? []);
    const priorManaged = new Set(
      currentAutopilot.positions.filter(p => p.managedByAutopilot).map(p => p.code),
    );
    currentAutopilot = buildRichLiveAutopilot({
      revision: 1,
      policy: { ...currentAutopilot.policy },
      positions: [
        {
          code: '000660',
          name: 'SK하이닉스',
          kind: 'stock',
          qty: 3,
          sellableQty: 3,
          averagePrice: 180_000,
          currentPrice: 182_000,
          highestPrice: 182_000,
          atrValue: 3_000,
          stopLossPrice: 173_700,
          chandelierStopPrice: 174_500,
          effectiveStopPrice: 174_500,
          takeProfitPrice: 194_400,
          distanceToStopPct: 4.3,
          entryDay: FIXED_DAY,
          carriedOver: false,
          managedByAutopilot: priorManaged.has('000660') || adopted.has('000660'),
          updatedAt: FIXED_ISO,
        },
        {
          code: '035420',
          name: 'NAVER',
          kind: 'stock',
          qty: 4,
          sellableQty: 4,
          averagePrice: 210_000,
          currentPrice: 208_000,
          highestPrice: 210_000,
          atrValue: 3_500,
          stopLossPrice: 202_650,
          chandelierStopPrice: 201_250,
          effectiveStopPrice: 202_650,
          takeProfitPrice: 226_800,
          distanceToStopPct: 2.64,
          entryDay: FIXED_DAY,
          carriedOver: false,
          managedByAutopilot: priorManaged.has('035420') || adopted.has('035420'),
          updatedAt: FIXED_ISO,
        },
      ],
    });
    return route.fulfill({ json: { autopilot: currentAutopilot, message: '자율 모의매매 감시를 가동했습니다.' } });
  });
  await page.route('**/api/autopilot/disarm', route => {
    currentAutopilot = buildAutopilot({
      revision: 1,
      armed: false,
      phase: 'disarmed',
      wsMode: 'idle',
      policy: { ...currentAutopilot.policy },
      positions: currentAutopilot.positions,
    });
    return route.fulfill({ json: { autopilot: currentAutopilot, message: '자율 모의매매를 즉시 해제했습니다.' } });
  });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/paper');
  const cockpit = page.locator('#paper-autopilot');

  // 1) live_paper 표기가 "KIS 모의 자동발주"(warn 톤)로 명확히 표시되고 "실전형" 모호 표현이 없음을 확인
  const modePill = cockpit.getByTestId('autopilot-execution-mode-badge');
  await expect(modePill).toHaveText('KIS 모의 자동발주');
  await expect(modePill).toHaveClass(/tone-warn/);
  await expect(cockpit).not.toContainText('실전형');

  // 2) 기존 보유 종목 2개 존재 시 arm 전 체크리스트가 노출되며 기본 미체크 상태임 + 모바일 44px 터치 타깃 & 가로 오버플로 0px
  const adoptBox = cockpit.getByTestId('autopilot-adopt-holdings-box');
  await expect(adoptBox).toBeVisible();
  const hynixCheck = adoptBox.getByRole('checkbox', { name: /SK하이닉스 \(000660\)/ });
  const naverCheck = adoptBox.getByRole('checkbox', { name: /NAVER \(035420\)/ });
  await expect(hynixCheck).not.toBeChecked();
  await expect(naverCheck).not.toBeChecked();

  const adoptTargetViolations = await adoptBox.evaluate(root => {
    const labels = [...root.querySelectorAll<HTMLElement>('label.ap-check-field')];
    return labels
      .map(el => ({ text: (el.textContent ?? '').trim().slice(0, 20), rect: el.getBoundingClientRect() }))
      .filter(({ rect }) => rect.height < 44 || rect.width < 44);
  });
  expect(adoptTargetViolations).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);

  // 기본 미체크 상태로 가동 클릭 → adoptExistingHoldings: [] 전송!
  await cockpit.getByRole('button', { name: '자율 모의매매 가동', exact: true }).click();
  await expect.poll(() => armPayloads).toEqual([
    { expectedRevision: 1, adoptExistingHoldings: [] },
  ]);

  // 3) 가동 중(armed: true)에는 실행 모드 select가 비활성화되고 이유 안내 문구(autopilot-mode-locked-hint)가 노출됨
  const policyDetails = cockpit.locator('details.ap-policy-details');
  await policyDetails.locator('summary').click();
  await expect(policyDetails.getByLabel('실행 모드')).toBeDisabled();
  await expect(policyDetails.getByTestId('autopilot-mode-locked-hint')).toContainText(
    '가동 중에는 실행 모드를 변경할 수 없습니다. 해제 후 모드를 변경하고 재가동하세요.',
  );

  // 포지션 탭에서 미인수 보유 종목에 '비관리 보호' 배지 노출 확인
  await cockpit.getByRole('tab', { name: /자율 방어 포지션/ }).click();
  const posPanel = cockpit.getByRole('tabpanel', { name: /자율 방어 포지션/ });
  await expect(posPanel.getByRole('row').filter({ hasText: 'SK하이닉스' })).toContainText('비관리 보호');
  await expect(posPanel.getByRole('row').filter({ hasText: 'NAVER' })).toContainText('비관리 보호');

  // 4) 해제 후 SK하이닉스(000660)만 체크하여 재가동 → adoptExistingHoldings: ['000660'] 전송 및 SK하이닉스만 관리 전환!
  await cockpit.getByRole('button', { name: '자율 모의매매 즉시 해제', exact: true }).click();
  await expect(adoptBox).toBeVisible();
  await adoptBox.getByRole('checkbox', { name: /SK하이닉스 \(000660\)/ }).check();
  await cockpit.getByRole('button', { name: '자율 모의매매 가동', exact: true }).click();
  await expect.poll(() => armPayloads.length).toBe(2);
  expect(armPayloads[1]).toEqual({
    expectedRevision: 1,
    adoptExistingHoldings: ['000660'],
  });
  await expect(posPanel.getByRole('row').filter({ hasText: 'SK하이닉스' })).not.toContainText('비관리 보호');
  await expect(posPanel.getByRole('row').filter({ hasText: 'NAVER' })).toContainText('비관리 보호');

  // 5) [R2-B1] 다시 해제 시 이미 관리 중인 SK하이닉스(000660)는 '자동 손절 관리 유지' 섹션으로 분리되고 비관리 NAVER(035420)만 인수 체크리스트에 노출!
  await cockpit.getByRole('button', { name: '자율 모의매매 즉시 해제', exact: true }).click();
  const retainedBox = cockpit.getByTestId('autopilot-retained-holdings-box');
  await expect(retainedBox).toBeVisible();
  await expect(retainedBox).toContainText('SK하이닉스 (000660)');
  await expect(retainedBox).toContainText('자동 손절 관리 유지');
  await expect(adoptBox).toBeVisible();
  await expect(adoptBox.getByRole('checkbox', { name: /SK하이닉스 \(000660\)/ })).toHaveCount(0);
  await expect(adoptBox.getByRole('checkbox', { name: /NAVER \(035420\)/ })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);

  // 체크 없이 기본값 재가동해도 SK하이닉스의 자동 손절 관리가 유지됨
  await cockpit.getByRole('button', { name: '자율 모의매매 가동', exact: true }).click();
  await expect.poll(() => armPayloads.length).toBe(3);
  expect(armPayloads[2]).toEqual({ expectedRevision: 1, adoptExistingHoldings: [] });
  await expect(posPanel.getByRole('row').filter({ hasText: 'SK하이닉스' })).not.toContainText('비관리 보호');
  await expect(posPanel.getByRole('row').filter({ hasText: 'NAVER' })).toContainText('비관리 보호');
});
