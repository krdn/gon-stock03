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

/** 실시간 운용(`live_ws`) 복합 데이터(기회 큐·방어 포지션·25건 로그·장후 마감 요약)를 구성한다. */
function buildRichLiveAutopilot(): PaperAutopilotSnapshot {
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
  });
}

async function mockPaperRoutes(page: Page, getState: () => StateSnapshot) {
  await page.route('**/api/state', route => route.fulfill({ json: getState() }));
  await page.route('**/api/kis/ledger', route => route.fulfill({ json: { orders: [] } }));
}

test('가동·해제·정책 CAS 편집(검증·저장·409 리비전 충돌) 왕복과 전송 페이로드를 검증한다', async ({ page }) => {
  let currentAutopilot = buildAutopilot({ revision: 1, armed: false, phase: 'disarmed', wsMode: 'idle' });
  const armPayloads: unknown[] = [];
  const disarmPayloads: unknown[] = [];
  const policyPayloads: unknown[] = [];
  let conflictNextPolicy = false;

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
    const body = route.request().postDataJSON();
    disarmPayloads.push(body);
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

  await page.route('**/api/autopilot/policy', route => {
    const body = route.request().postDataJSON() as { expectedRevision: number; policy: Partial<PaperAutopilotSnapshot['policy']> };
    policyPayloads.push(body);
    if (conflictNextPolicy) {
      conflictNextPolicy = false;
      currentAutopilot = buildAutopilot({
        ...currentAutopilot,
        revision: currentAutopilot.revision + 1,
        policy: { ...currentAutopilot.policy, maxPositions: 3 },
      });
      return route.fulfill({
        status: 409,
        json: { code: 'REVISION_CONFLICT', error: '정책 리비전이 변경되었습니다.', currentRevision: currentAutopilot.revision },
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

  // 1) 가동(arm)
  await cockpit.getByRole('button', { name: '자율 모의매매 가동', exact: true }).click();
  await expect.poll(() => armPayloads).toEqual([{ expectedRevision: 1 }]);
  await expect(cockpit.getByTestId('autopilot-phase-badge')).toHaveText('실시간 운용');
  await expect(cockpit.getByRole('button', { name: '자율 모의매매 즉시 해제', exact: true })).toBeVisible();

  // 2) 해제(disarm)
  await cockpit.getByRole('button', { name: '자율 모의매매 즉시 해제', exact: true }).click();
  await expect.poll(() => disarmPayloads.length).toBe(1);
  await expect(cockpit.getByTestId('autopilot-phase-badge')).toHaveText('대기');
  await expect(cockpit.getByRole('button', { name: '자율 모의매매 가동', exact: true })).toBeVisible();

  // 3) 정책 편집기 기본 접힘 확인 → 펼침 → 입력 오류 차단 → 정상 CAS 저장
  const policyDetails = cockpit.locator('details.ap-policy-details');
  await expect(policyDetails).not.toHaveAttribute('open', '');
  await policyDetails.locator('summary').click();
  await expect(policyDetails).toHaveAttribute('open', '');

  const saveBtn = policyDetails.getByRole('button', { name: '정책 저장', exact: true });
  await expect(saveBtn).toBeDisabled();

  // 잘못된 음수/범위 초과 입력 차단 검증
  await policyDetails.getByLabel('최대 동시 보유 종목 수').fill('-2');
  await expect(policyDetails.getByRole('alert')).toContainText('최대 동시 보유 종목 수 범위는 1~10종목입니다.');
  await expect(saveBtn).toBeDisabled();

  // 정상 정책 수정 및 CAS 저장
  await policyDetails.getByLabel('실행 모드').selectOption('shadow');
  await policyDetails.getByLabel('매수 방식').selectOption('market');
  await policyDetails.getByLabel('1회 최대 주문금액 (원)').fill('1500000');
  await policyDetails.getByLabel('최대 동시 보유 종목 수').fill('4');
  await policyDetails.getByLabel('손절률 (%)').fill('4.5');
  await policyDetails.getByLabel('샹들리에 ATR 추적손절 사용').uncheck();
  await expect(saveBtn).toBeEnabled();
  await saveBtn.click();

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
  await expect(saveBtn).toBeDisabled();

  // 4) 409 리비전 충돌 응답 처리 및 최신 정책 불러오기 복구 검증
  conflictNextPolicy = true;
  await policyDetails.getByLabel('최대 동시 보유 종목 수').fill('6');
  await saveBtn.click();
  await expect(cockpit.getByRole('alert').filter({ hasText: '정책 리비전이 변경되었습니다.' })).toBeVisible();
  await expect(policyDetails).toContainText('리비전 r3(으)로 갱신되었습니다.');
  await policyDetails.getByRole('button', { name: '최신 정책 불러오기', exact: true }).click();
  await expect(policyDetails.getByLabel('최대 동시 보유 종목 수')).toHaveValue('3');
});

test('live_ws 정상 운용 화면의 5단계 파이프라인·기회 큐·방어 포지션·판단 로그·장후 마감 요약을 검증한다', async ({
  page,
}) => {
  const liveAutopilot = buildRichLiveAutopilot();
  await mockPaperRoutes(page, () => ({ ...snapshot(), autopilot: liveAutopilot }));

  await page.goto('/paper');
  const cockpit = page.locator('#paper-autopilot');

  // 헤더 배지
  await expect(cockpit.getByTestId('autopilot-phase-badge')).toHaveText('실시간 운용');
  await expect(cockpit.getByTestId('autopilot-wsmode-badge')).toContainText('실시간 WebSocket');

  // 5단계 파이프라인 스트립
  const pipeline = cockpit.getByRole('list', { name: '5단계 자율 순환 파이프라인' });
  const stages = pipeline.locator('> li');
  await expect(stages).toHaveCount(5);
  await expect(stages.nth(0)).toContainText('① 세션·자격증명');
  await expect(stages.nth(0)).toContainText('KIS 자격증명: 설정됨');
  await expect(stages.nth(0)).toContainText('실시간 HTS ID: 주입됨');
  await expect(stages.nth(1)).toContainText('② 기회 발굴 (SignalBook)');
  await expect(stages.nth(1)).toContainText('장중 중도가동');
  await expect(stages.nth(1)).toContainText('거시 주의');
  await expect(stages.nth(1)).toContainText('전략 스튜디오 반영: 2건');
  await expect(stages.nth(2)).toContainText('③ 다중 전략·사이징');
  await expect(stages.nth(2)).toContainText('보호매도 잔여 988슬롯');
  await expect(stages.nth(3)).toContainText('④ VTS 즉시체결·대조');
  await expect(stages.nth(3)).toContainText('WS 구독: 3 / 18종목');
  await expect(stages.nth(4)).toContainText('⑤ 포지션 방어·장후 마감');
  await expect(stages.nth(4)).toContainText('보유 방어: 2종목 감시');
  await expect(stages.nth(4)).toContainText('일지 연결');

  // 탭 A: 포착된 기회 큐 (기본 활성)
  const tablist = cockpit.getByRole('tablist', { name: '자율 모의매매 상세 관제 탭' });
  const tabCandidates = tablist.getByRole('tab', { name: /포착된 기회 큐/ });
  const tabPositions = tablist.getByRole('tab', { name: /자율 방어 포지션/ });
  const tabLogs = tablist.getByRole('tab', { name: /최근 판단 로그/ });

  await expect(tabCandidates).toHaveAttribute('aria-selected', 'true');
  const candidatePanel = cockpit.getByRole('tabpanel', { name: /포착된 기회 큐/ });
  await expect(candidatePanel).toContainText('삼성전자');
  await expect(candidatePanel).toContainText('장전');
  await expect(candidatePanel).toContainText('전략스튜디오');
  await expect(candidatePanel).toContainText('보유');
  await expect(candidatePanel).toContainText('추세 +1');
  await expect(candidatePanel).toContainText('스퀴즈 +1');
  await expect(candidatePanel).toContainText('스튜디오 +1');
  await expect(candidatePanel).toContainText('합산 +4점');
  await expect(candidatePanel).toContainText('950,000원');
  await expect(candidatePanel).toContainText('진입 75,500원 (돌파전용)');
  await expect(candidatePanel).toContainText('SK하이닉스');
  await expect(candidatePanel).toContainText('관심종목');
  await expect(candidatePanel).toContainText('유동성');
  await expect(candidatePanel).toContainText('거부됨');
  await expect(candidatePanel).toContainText('스프레드 상한(50bps) 초과 우려');

  // 키보드(ArrowRight)로 탭 B 이동: 자율 방어 포지션
  await tabCandidates.focus();
  await page.keyboard.press('ArrowRight');
  await expect(tabPositions).toBeFocused();
  await expect(tabPositions).toHaveAttribute('aria-selected', 'true');

  const posPanel = cockpit.getByRole('tabpanel', { name: /자율 방어 포지션/ });
  await expect(posPanel).toContainText('삼성전자');
  await expect(posPanel).toContainText('이월 보유');
  await expect(posPanel).toContainText('유효 손절 74,450원');
  await expect(posPanel).toContainText('샹들리에 ATR 추적손절');
  await expect(posPanel).toContainText('손절까지 +2.04%');
  await expect(posPanel).toContainText('익절 목표 77,760원');
  await expect(posPanel).toContainText('KODEX 200');
  await expect(posPanel).toContainText('당일 진입');
  await expect(posPanel).toContainText('유효 손절 34,740원');
  await expect(posPanel).toContainText('고정 손절선');
  await expect(posPanel).toContainText('손절까지 +4.56%');

  // 키보드(ArrowRight)로 탭 C 이동: 최근 판단 로그 & 장후 마감 요약
  await page.keyboard.press('ArrowRight');
  await expect(tabLogs).toBeFocused();
  await expect(tabLogs).toHaveAttribute('aria-selected', 'true');

  const logsPanel = cockpit.getByRole('tabpanel', { name: /최근 판단 로그/ });
  await expect(logsPanel).toContainText('장후 마감 요약 (2026-12-03)');
  await expect(logsPanel).toContainText('+185,000원 (+1.85%)');
  await expect(logsPanel).toContainText('총 4건 (매수 2 · 매도 1)');
  await expect(logsPanel).toContainText('이월 포지션 (1종목)');
  await expect(logsPanel.getByRole('link', { name: /일지 기록됨 \(jrnl-20261203\)/ })).toHaveAttribute('href', '/journal');
  await expect(logsPanel.locator('.ap-event-item')).toHaveCount(20);
  await expect(logsPanel).toContainText('전체 25건 중 최근 20건 표시');
});

test('안전 배너(defense_only_rest·lossLatch·calendarWarning)와 가동 차단(halted·restricted·자격증명·소켓점유)을 검증한다', async ({
  page,
}) => {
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
      signalBook: {
        day: FIXED_DAY,
        inputsHash: SAMPLE_HASH,
        generatedAt: FIXED_ISO,
        midSession: false,
        cautiousMacro: false,
        studioCandidatesUsed: 0,
        subscribedCodes: [],
        candidates: [],
        warnings: [],
      },
    }),
  };

  await mockPaperRoutes(page, () => currentState);
  await page.goto('/paper');

  const cockpit = page.locator('#paper-autopilot');
  await expect(cockpit.getByTestId('autopilot-defense-banner')).toContainText(
    '방어 전용 모드(REST 폴백) — 신규 매수는 중단하고 보유 종목 손절·추적손절 방어만 수행 중입니다.',
  );
  await expect(cockpit.getByTestId('autopilot-loss-latch-banner')).toContainText(
    '당일 일일 손실 한도 도달 — 오늘 신규 매수는 잠겼으며 보유 종목 보호 청산만 허용됩니다.',
  );
  await expect(cockpit.getByTestId('autopilot-calendar-banner')).toContainText('KRX 거래일 달력이 15일 후 만료됩니다.');
  // 가동 중이면 방어/손실잠금 상태에서도 즉시 해제 버튼은 활성 유지
  await expect(cockpit.getByRole('button', { name: '자율 모의매매 즉시 해제', exact: true })).toBeEnabled();
  // 빈 SignalBook 후보 목록 상태 문구 확인
  await expect(cockpit).toContainText('포착된 기회 후보가 없습니다');

  // 1) halted: unknown_order -> #paper-cancel 링크 + 가동 차단
  currentState = {
    ...snapshot(),
    autopilot: buildAutopilot({ armed: false, phase: 'halted', haltReason: 'unknown_order' }),
  };
  await page.reload();
  await expect(cockpit.getByTestId('autopilot-halt-banner')).toContainText('응답 불명·미확정 주문 감지');
  await expect(cockpit.getByTestId('autopilot-halt-banner').locator('a')).toHaveAttribute('href', '#paper-cancel');
  await expect(cockpit.getByRole('button', { name: '자율 모의매매 가동', exact: true })).toBeDisabled();

  // 2) halted: calendar_stale -> /data 링크 + 가동 차단
  currentState = {
    ...snapshot(),
    autopilot: buildAutopilot({
      armed: false,
      phase: 'halted',
      haltReason: 'calendar_stale',
      calendarFresh: false,
      calendarWarning: 'KRX 달력 미검증 연도입니다.',
    }),
  };
  await page.reload();
  await expect(cockpit.getByTestId('autopilot-halt-banner')).toContainText('KRX 거래일 달력 스냅샷 만료');
  await expect(cockpit.getByTestId('autopilot-halt-banner').locator('a')).toHaveAttribute('href', '/data');
  await expect(cockpit.getByRole('button', { name: '자율 모의매매 가동', exact: true })).toBeDisabled();

  // 3) halted: risk_halted + state.risk.halted -> /risk 링크 + 가동 차단
  const haltedSnap = snapshot();
  haltedSnap.risk = { ...haltedSnap.risk, halted: true };
  currentState = {
    ...haltedSnap,
    autopilot: buildAutopilot({ armed: false, phase: 'halted', haltReason: 'risk_halted' }),
  };
  await page.reload();
  await expect(cockpit.getByTestId('autopilot-halt-banner')).toContainText('전역 긴급정지 활성');
  await expect(cockpit.getByTestId('autopilot-halt-banner').locator('a')).toHaveAttribute('href', '/risk');
  await expect(cockpit.getByRole('button', { name: '자율 모의매매 가동', exact: true })).toBeDisabled();

  // 4) restricted_disabled + 자격증명 미설정 + morning 소켓 점유 차단
  currentState = {
    ...snapshot(),
    autopilot: buildAutopilot({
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
    }),
  };
  await page.reload();
  await expect(cockpit.getByTestId('autopilot-phase-badge')).toHaveText('전용실행 비활성');
  await expect(cockpit.getByRole('button', { name: '자율 모의매매 가동', exact: true })).toBeDisabled();
  const blockBox = cockpit.getByRole('note', { name: '자율 모의매매 가동 차단 사유' });
  await expect(blockBox).toContainText('전용 실행 모드');
  await expect(blockBox).toContainText('KIS 모의 계좌 자격증명이 설정되지 않아');
  await expect(blockBox).toContainText('장전 승인 포트폴리오가 실시간 세션을 점유 중입니다.');
  await expect(blockBox.locator('a[href="/settings/trading"]')).toBeVisible();
  await expect(blockBox.locator('a[href="/settings"]')).toBeVisible();
  await expect(blockBox.locator('a[href="/dashboard"]')).toBeVisible();

  // 5) halted: reconcile_failed + manual 소켓 점유 차단
  currentState = {
    ...snapshot(),
    autopilot: buildAutopilot({
      armed: false,
      phase: 'halted',
      haltReason: 'reconcile_failed',
      session: {
        hasKisCredentials: true,
        hasHtsId: true,
        wsOwned: false,
        socketOwner: 'manual',
        subscribedCodes: [],
        reconciledAt: null,
        lastDefensePollAt: null,
      },
    }),
  };
  await page.reload();
  await expect(cockpit.getByTestId('autopilot-halt-banner')).toContainText('계좌·주문 대조 실패');
  await expect(cockpit.getByTestId('autopilot-halt-banner').locator('a')).toHaveAttribute('href', '#paper-broker');
  await expect(cockpit.getByRole('note', { name: '자율 모의매매 가동 차단 사유' }).locator('a[href="#paper-realtime"]')).toBeVisible();
  await expect(cockpit.getByRole('button', { name: '자율 모의매매 가동', exact: true })).toBeDisabled();

  // 6) halted: auth_failed -> /settings 링크 + 가동 차단
  currentState = {
    ...snapshot(),
    autopilot: buildAutopilot({
      armed: false,
      phase: 'halted',
      haltReason: 'auth_failed',
    }),
  };
  await page.reload();
  await expect(cockpit.getByTestId('autopilot-halt-banner')).toContainText('KIS 모의 인증 실패');
  await expect(cockpit.getByTestId('autopilot-halt-banner').locator('a')).toHaveAttribute('href', '/settings');
  await expect(cockpit.getByRole('button', { name: '자율 모의매매 가동', exact: true })).toBeDisabled();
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

  // 빠른 이동 바 #paper-autopilot 링크 포커스 확인
  await page.locator('.paper-quick-nav a[href="#paper-autopilot"]').click();
  await expect(cockpit).toBeFocused();
});

test('데스크톱(1440×900)과 모바일(390×844)에서 모든 탭·정책 편집기 펼침 포함 가로 오버플로 0px을 보장한다', async ({
  page,
}) => {
  const richAutopilot = buildAutopilot({
    ...buildRichLiveAutopilot(),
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

  await mockPaperRoutes(page, () => ({ ...snapshot(), autopilot: richAutopilot }));

  const viewports = [
    { name: 'desktop', width: 1440, height: 900 },
    { name: 'mobile', width: 390, height: 844 },
  ];

  for (const vp of viewports) {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    await page.goto('/paper');

    const cockpit = page.locator('#paper-autopilot');
    await expect(cockpit).toBeVisible();

    // 1) 기본 상태(정책 접힘, 탭 A)
    let overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow, `${vp.name} collapsed tabA`).toBeLessThanOrEqual(0);

    // 2) 탭 B (방어 포지션)
    await cockpit.getByRole('tab', { name: /자율 방어 포지션/ }).click();
    overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow, `${vp.name} tabB`).toBeLessThanOrEqual(0);

    // 3) 탭 C (판단 로그 · 장후 마감)
    await cockpit.getByRole('tab', { name: /최근 판단 로그/ }).click();
    overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow, `${vp.name} tabC`).toBeLessThanOrEqual(0);

    // 4) 정책 편집기 펼침 상태
    await cockpit.locator('details.ap-policy-details summary').click();
    await expect(cockpit.locator('details.ap-policy-details')).toHaveAttribute('open', '');
    overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow, `${vp.name} policy open`).toBeLessThanOrEqual(0);

    if (vp.name === 'mobile') {
      const masterBox = await cockpit.getByRole('button', { name: '자율 모의매매 즉시 해제' }).boundingBox();
      expect(masterBox?.height ?? 0).toBeGreaterThanOrEqual(44);
      const tabBox = await cockpit.getByRole('tab', { name: /포착된 기회 큐/ }).boundingBox();
      expect(tabBox?.height ?? 0).toBeGreaterThanOrEqual(44);
      const saveBox = await cockpit.getByRole('button', { name: '정책 저장', exact: true }).boundingBox();
      expect(saveBox?.height ?? 0).toBeGreaterThanOrEqual(44);
    }
  }

  expect(errors).toEqual([]);
});
