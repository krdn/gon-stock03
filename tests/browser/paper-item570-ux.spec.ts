import { test, expect } from '@playwright/test';
import {
  DEFAULT_PAPER_AUTOPILOT_POLICY,
  paperAutopilotSnapshotSchema,
  type PaperAutopilotEvent,
  type PaperAutopilotSnapshot,
} from '../../shared/paper-autopilot';
import type { StateSnapshot } from '../../shared/model';
import { snapshot } from '../snapshot';

const FIXED_DAY = '2026-12-11';
const NOW_ISO = '2026-12-11T00:15:00.000Z';
const STALE_BALANCE_ISO = '2026-12-11T00:02:00.000Z';
const FILL_ISO = '2026-12-11T00:02:10.000Z';

function buildItem569Autopilot(overrides: Partial<PaperAutopilotSnapshot> = {}): PaperAutopilotSnapshot {
  const events: PaperAutopilotEvent[] = [
    ...Array.from({ length: 25 }, (_, i) => ({
      id: `blk-${i + 1}`,
      at: `2026-12-11T00:${String(14 - Math.floor(i / 2)).padStart(2, '0')}:${String((59 - i) % 60).padStart(2, '0')}.000Z`,
      day: FIXED_DAY,
      level: 'warning' as const,
      kind: 'order_blocked' as const,
      code: '005930',
      title: `매수 보류 #${i + 1}`,
      detail: '스프레드 상한(50bps) 초과로 매수 보류',
    })),
    {
      id: 'fill-207940',
      at: FILL_ISO,
      day: FIXED_DAY,
      level: 'info',
      kind: 'order_submitted',
      code: '207940',
      title: '삼성바이오로직스 1주 매수 전송',
      detail: '980,000원 즉시체결 지정가 접수 및 체결',
    },
    ...Array.from({ length: 4 }, (_, i) => ({
      id: `init-${i + 1}`,
      at: `2026-12-11T00:00:0${4 - i}.000Z`,
      day: FIXED_DAY,
      level: 'info' as const,
      kind: i === 0 ? ('signal_book' as const) : ('armed' as const),
      title: `초기 가동 로그 #${i + 1}`,
      detail: '자율 모의매매 정상 초기화',
    })),
  ];

  const base: PaperAutopilotSnapshot = {
    revision: 4,
    armed: true,
    armedAt: '2026-12-11T00:00:00.000Z',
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
      reconciledAt: FILL_ISO,
      lastDefensePollAt: null,
    },
    signalBook: {
      day: FIXED_DAY,
      inputsHash: 'a'.repeat(64),
      generatedAt: '2026-12-10T23:00:00.000Z',
      midSession: false,
      cautiousMacro: false,
      studioCandidatesUsed: 1,
      subscribedCodes: ['207940', '005930', '000660'],
      warnings: [],
      candidates: [
        {
          code: '207940',
          name: '삼성바이오로직스',
          kind: 'stock',
          sector: '의약품',
          heldQty: 0, // 08:00 스냅샷 시점 보유수량 0주
          asOfDate: '20261210',
          lastClose: 975_000,
          entryTriggerPrice: 980_000,
          breakoutOnly: true,
          stopPrice: 945_700,
          takeProfitPrice: 1_058_400,
          chandelierStop: 953_000,
          atrValue: 18_000,
          relativeVolume: 1.75,
          votes: { trend: 1, squeeze: 1, meanReversion: 0, breakout: 1, studio: 1, totalScore: 4 },
          studioEvidence: null,
          vetoed: false,
          vetoReasons: [],
          allocatedBudget: 1_000_000,
          exposureRoom: 2_500_000,
          subscribed: true,
          sources: ['morning', 'studio'],
          reasons: ['20일 돌파 상방 추세'],
        },
        {
          code: '005930',
          name: '삼성전자',
          kind: 'stock',
          sector: '전기전자',
          heldQty: 0,
          asOfDate: '20261210',
          lastClose: 74_800,
          entryTriggerPrice: 75_500,
          breakoutOnly: false,
          stopPrice: 72_000,
          takeProfitPrice: 81_000,
          chandelierStop: null,
          atrValue: 1_100,
          relativeVolume: 1.1,
          votes: { trend: 1, squeeze: 0, meanReversion: 0, breakout: 1, studio: 0, totalScore: 2 },
          studioEvidence: null,
          vetoed: false,
          vetoReasons: [],
          allocatedBudget: 1_000_000,
          exposureRoom: 2_500_000,
          subscribed: true,
          sources: ['watchlist'],
          reasons: ['추세 관찰'],
        },
      ],
    },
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
        updatedAt: NOW_ISO,
      },
    ],
    dailyClose: null,
    events,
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

function buildItem569State(overrides: Partial<StateSnapshot> = {}): StateSnapshot {
  const base = snapshot();
  return {
    ...base,
    status: {
      ...base.status,
      phase: 'ready',
      complete: true,
      observedAt: NOW_ISO,
      lastSuccessAt: NOW_ISO,
    },
    connection: {
      ...base.connection,
      configured: true,
      connected: false,
      checkedAt: STALE_BALANCE_ISO,
      message: '이전 잔고 스냅샷 유지',
      balance: {
        cash: 9_020_000,
        totalEquity: 10_015_000,
        positions: [
          { code: '207940', name: '삼성바이오로직스', qty: 1, sellable: 1, average: 980_000, price: 995_000 },
        ],
      },
      status: {
        ...base.connection.status,
        phase: 'stale',
        complete: true,
        observedAt: STALE_BALANCE_ISO,
        lastSuccessAt: STALE_BALANCE_ISO,
        error: null,
      },
      authentication: {
        phase: 'ready',
        lastSuccessAt: '2026-12-11T00:00:00.000Z',
        validUntil: '2026-12-11T14:00:00.000Z',
        retryAt: null,
        failure: null,
      },
      failure: null,
    },
    paperRisk: {
      day: '20261211',
      baselineEquity: 10_000_000,
      unresolvedCount: 0,
      orders: {
        observedAt: FILL_ISO,
        rows: [
          { code: '207940', side: 'buy', price: 980_000, remaining: 0, cancelled: false },
          // 거부·취소확정·수량모순 가능성이 있는 잔량 0 + cancelled=false 행 회귀 검증용
          { code: '005930', side: 'buy', price: 60_000, remaining: 0, cancelled: false },
        ],
      },
    },
    realtime: {
      phase: 'ready',
      required: false,
      ordersAllowed: false,
      message: '신규 주문 차단 · 시세 지연/장외 또는 긴급정지를 확인하세요.',
      code: '207940',
      lastQuoteAt: STALE_BALANCE_ISO,
      lastNoticeAt: FILL_ISO,
      reconciledAt: FILL_ISO,
      price: 995_000,
      fresh: false,
      quoteSeconds: 5,
    },
    autopilot: buildItem569Autopilot(),
    ...overrides,
  };
}

test('item:570 /paper 자율 모의매매 포지션·당일 체결·REST stale·단건 WS 대기 오인 방지 UX 및 대조군을 검증한다', async ({
  page,
}, testInfo) => {
  await page.clock.install({ time: new Date(NOW_ISO) });
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', msg => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', err => pageErrors.push(err.message));

  let currentState = buildItem569State();

  await page.route('**/api/state', route => route.fulfill({ json: currentState }));
  await page.route('**/api/kis/ledger', route =>
    route.fulfill({
      json: {
        orders: [
          {
            requestId: 'req-207940-fill-1',
            code: '207940',
            side: 'buy',
            qty: 1,
            price: 980_000,
            createdAt: FILL_ISO,
            tradeDate: '20261211',
            status: 'filled',
            brokerId: '00090211',
            organization: '00123',
            filled: 1,
            remaining: 0,
            message: '체결 완료',
          },
        ],
      },
    }),
  );
  await page.route('**/api/chart/symbol**', route => {
    const code = new URL(route.request().url()).searchParams.get('code') ?? '207940';
    return route.fulfill({
      json: {
        code,
        name: code === '207940' ? '삼성바이오로직스' : '삼성전자',
        source: 'none',
        adjustment: 'raw',
        asOfDate: null,
        barScope: 'none',
        includesSessionDate: false,
        signalBookAligned: false,
        barCount: 0,
        truncated: false,
        unadjustedSplitWarning: false,
        reason: 'not_collected',
        bars: [],
        fills: [],
      },
    });
  });
  await page.route('**/api/kis/orders', route =>
    route.fulfill({
      json: {
        orders: [
          {
            requestId: 'req-207940-fill-1',
            code: '207940',
            side: 'buy',
            qty: 1,
            price: 980_000,
            createdAt: FILL_ISO,
            tradeDate: '20261211',
            status: 'filled',
            brokerId: '00090211',
            organization: '00123',
            filled: 1,
            remaining: 0,
            message: '체결 완료',
          },
        ],
        brokerOrders: [
          {
            brokerId: '90211',
            organization: '123',
            date: '20261211',
            code: '207940',
            name: '삼성바이오로직스',
            side: 'buy',
            qty: 1,
            price: 980_000,
            filled: 1,
            remaining: 0,
            cancelled: false,
          },
        ],
        connection: {
          ...currentState.connection,
          connected: true,
          status: {
            ...currentState.connection.status,
            phase: 'ready',
            observedAt: NOW_ISO,
            lastSuccessAt: NOW_ISO,
          },
        },
      },
    }),
  );

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/paper');

  const cockpit = page.locator('#paper-autopilot');
  await expect(cockpit).toBeVisible();

  // ① 상단 보유 포지션 · 당일 서버 대조 주문 요약 스트립 즉시 노출 (탭 전환 없이, 체결 단정 문구 금지)
  const summaryStrip = cockpit.getByTestId('autopilot-holdings-summary-strip');
  await expect(summaryStrip).toBeVisible();
  await expect(summaryStrip).toContainText('보유 1종목');
  await expect(summaryStrip).toContainText('당일 서버 대조 주문 2건 (취소 제외 잔량 0 · 2건)');
  await expect(summaryStrip).toContainText('계좌·주문 조회');
  await expect(summaryStrip).not.toContainText('당일 체결');
  await expect(summaryStrip).not.toContainText('체결 완료');
  const bioChip = summaryStrip.getByTestId('autopilot-holding-chip-207940');
  await expect(bioChip).toContainText('삼성바이오로직스 (207940)');
  await expect(bioChip).toContainText('1주');
  await expect(bioChip).toContainText('+15,000원');
  await expect(bioChip).toContainText('당일 진입');

  // ② 기회 큐 1행 207940: 08:00 스냅샷 heldQty=0이어도 실시간 보유 중 (1주) 배지 노출
  const candPanel = cockpit.getByRole('tabpanel', { name: /포착된 기회 큐/ });
  const row207940 = candPanel.locator('tbody tr[data-symbol-code="207940"]');
  await expect(row207940).toContainText('보유 중 (1주) · 장중 매수');

  // ④ 상단 계좌 HUD 및 브로커 계좌 카드: live_ws 중 정상 REST stale은 정보성 안내 표시
  const accountCard = page.getByLabel('KIS 모의 계좌 요약 카드');
  await expect(accountCard).toHaveClass(/tone-info/);
  await expect(accountCard).toContainText('자율 WS 실시간 감시 중 · REST 잔고 스냅샷 (발주 시 자동 갱신)');
  await expect(accountCard).not.toContainText('이전 조회값 · 최신 아님');

  const brokerPanel = page.locator('#paper-broker');
  await expect(brokerPanel).toContainText('자율 WS 실시간 감시 중 · REST 잔고 스냅샷 (발주 시 자동 갱신)');
  await expect(brokerPanel).toContainText('당일 서버 대조 주문 2건 (취소 제외 잔량 0 · 2건)');

  // ⑤ 수동 '계좌·주문 조회' 클릭 전에도 paperRisk.orders.rows가 중립 '종결 (잔량 0)'과 조회 안내로 표시됨
  await expect(brokerPanel).not.toContainText('계좌·주문을 아직 조회하지 않았습니다.');
  const initialOrdersBox = brokerPanel.getByTestId('paper-risk-reconciled-orders');
  await expect(initialOrdersBox).toBeVisible();
  await expect(initialOrdersBox).toContainText('삼성바이오로직스 (207940)');
  await expect(initialOrdersBox).toContainText('삼성전자 (005930)');
  await expect(initialOrdersBox).toContainText('60,000원');
  await expect(initialOrdersBox).toContainText('종결 (잔량 0)');
  await expect(initialOrdersBox).toContainText('계좌·주문 조회');
  await expect(initialOrdersBox).not.toContainText('체결 완료');

  // ⑥ RealtimeStatus 및 상단 HUD/배너: live_ws 장중 단건 무체결 시 수동 주문 차단 사실 명시 + 자율 WS 정상 감시 구분
  const realtimeCard = page.getByLabel('실시간 수신·대조 상태 카드');
  await expect(realtimeCard).toHaveClass(/tone-info/);
  await expect(realtimeCard).toContainText('수동 주문 차단 · 단건 시세 대기');
  await expect(realtimeCard).toContainText('자율 WS 3종목 감시 중');

  const topRealtimeBanner = page.locator('.notice.compact').filter({ hasText: 'KIS 실시간 · 수동 단건 주문 차단' });
  await expect(topRealtimeBanner).toBeVisible();
  await expect(topRealtimeBanner).toContainText('자율 WS 3종목 감시 중');

  const realtimeSection = page.locator('#paper-realtime');
  await expect(realtimeSection.getByTestId('realtime-status-summary')).toContainText(
    '207940 · 수동 단건 주문 차단 (단건 시세 대기 · 자율 WS 3종목 감시 중)',
  );
  await expect(realtimeSection).toContainText('수동 단건 주문은 차단됩니다');
  await expect(realtimeSection).not.toContainText('실시간 기준 신규 주문 차단');

  // 데스크톱 스크린샷 저장
  await page.screenshot({ path: testInfo.outputPath('item570-paper-desktop.png'), fullPage: true });
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);

  // ①-b 보유 종목 칩 클릭 → '자율 방어 포지션' 탭 전환 및 해당 종목 포지션 행으로 포커스 이동 (#451)
  await bioChip.click();
  await expect(cockpit.getByRole('tab', { name: /자율 방어 포지션/ })).toHaveAttribute('aria-selected', 'true');
  const positionsPanel = cockpit.getByRole('tabpanel', { name: /자율 방어 포지션/ });
  await expect(positionsPanel).toContainText('삼성바이오로직스');
  await expect(positionsPanel.locator('tbody tr[data-symbol-code="207940"]')).toBeFocused();

  // ③ '최근 판단 로그 · 마감' 탭: 당일 대조 주문 중립 요약 + '주문 차단 제외' 필터로 숨겨진 체결 이벤트 노출
  await cockpit.getByRole('tab', { name: /최근 판단 로그/ }).click();
  const logsPanel = cockpit.getByRole('tabpanel', { name: /최근 판단 로그/ });
  const logsOrdersBox = logsPanel.getByTestId('autopilot-logs-today-orders');
  await expect(logsOrdersBox).toContainText('당일 서버 대조 주문 2건 (취소 제외 잔량 0 · 2건)');
  await expect(logsOrdersBox).toContainText('삼성바이오로직스 (207940)');
  await expect(logsOrdersBox).toContainText('삼성전자 (005930)');
  await expect(logsOrdersBox).toContainText('종결 (잔량 0)');
  await expect(logsOrdersBox).toContainText('계좌·주문 조회');
  await expect(logsOrdersBox).not.toContainText('체결 완료');
  await expect(logsPanel.locator('.ap-event-item')).toHaveCount(20);
  await expect(logsPanel).not.toContainText('삼성바이오로직스 1주 매수 전송');

  await logsPanel.getByRole('button', { name: /주문 차단 제외/ }).click();
  await expect(logsPanel).toContainText('삼성바이오로직스 1주 매수 전송');

  // ⑤-b 수동 '계좌·주문 조회' 클릭 후에는 기존 수동 브로커 조회 테이블(주문번호 포함) 우선 표시
  await brokerPanel.getByRole('button', { name: '계좌·주문 조회' }).click();
  await expect(brokerPanel.getByTestId('paper-risk-reconciled-orders')).toHaveCount(0);
  await expect(brokerPanel.locator('table')).toContainText('90211');
  await expect(brokerPanel.locator('table')).toContainText('앱 원장 일치');

  // 모바일 390×844 레이아웃: 오버플로 0px + 모든 버튼·링크 44px 터치 타깃 검증 + 스크린샷 저장
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: testInfo.outputPath('item570-paper-mobile.png'), fullPage: true });
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);

  const mobileTargetViolations = await cockpit.evaluate(root => {
    const nodes = [...root.querySelectorAll<HTMLElement>('button, a, summary, label.ap-check-field')];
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
  expect(mobileTargetViolations).toEqual([]);

  // 대조군 검증 1 (Minor 1 + Minor 2): 시세 신선 상태에서 ordersAllowed=false(revision 불일치) 및 complete=false 시 경고/차단 복귀
  currentState = buildItem569State({
    connection: {
      ...currentState.connection,
      status: {
        ...currentState.connection.status,
        complete: false,
      },
    },
    realtime: {
      ...currentState.realtime!,
      phase: 'ready',
      fresh: true,
      lastQuoteAt: new Date(Date.parse(NOW_ISO) - 2000).toISOString(),
      ordersAllowed: false,
      message: '신규 주문 차단 · 시세 지연/장외 또는 긴급정지를 확인하세요.',
    },
  });
  await page.clock.fastForward(3500);
  await expect(accountCard).toHaveClass(/tone-warn/);
  await expect(accountCard).toContainText('이전 조회값 · 최신 아님');
  await expect(realtimeCard).not.toHaveClass(/tone-info/);
  await expect(realtimeSection.getByTestId('realtime-status-summary')).toContainText('실시간 기준 신규 주문 차단');

  // 대조군 검증 2: 실제 연결 장애(failure !== null) 및 realtime disconnected 전환 시 기존 경고 문구 복귀
  currentState = buildItem569State({
    connection: {
      ...currentState.connection,
      failure: { kind: 'network', message: '네트워크 오류' },
    },
    realtime: {
      ...currentState.realtime!,
      phase: 'disconnected',
      ordersAllowed: false,
      fresh: false,
      message: '실시간 연결끊김 · REST 대조 필요',
    },
  });
  await page.clock.fastForward(3500);
  await expect(accountCard).toHaveClass(/tone-warn/);
  await expect(accountCard).toContainText('이전 조회값 · 최신 아님');
  await expect(realtimeSection.getByTestId('realtime-status-summary')).toContainText('실시간 기준 신규 주문 차단');

  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});

test('item:717 SignalBook 기회 큐가 장중 진입 완료·보유 중 제외·예산 미배정과 기존 3상태를 구분 표시한다', async ({
  page,
}) => {
  await page.clock.install({ time: new Date(NOW_ISO) });
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', msg => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', err => pageErrors.push(err.message));

  const baseState = buildItem569State();
  const baseAutopilot = baseState.autopilot!;
  const baseCand = baseAutopilot.signalBook!.candidates[0];
  const basePos = baseAutopilot.positions[0];

  const stateWithSixStatuses: StateSnapshot = {
    ...baseState,
    autopilot: paperAutopilotSnapshotSchema.parse({
      ...baseAutopilot,
      signalBook: {
        ...baseAutopilot.signalBook!,
        candidates: [
          {
            ...baseCand,
            code: '207940',
            name: '삼성바이오로직스',
            heldQty: 0,
            votes: { trend: 1, squeeze: 1, meanReversion: 0, breakout: 1, studio: 1, totalScore: 4 },
            vetoed: false,
            vetoReasons: [],
            allocatedBudget: 0,
            exposureRoom: 0,
            reasons: ['20일 돌파 상방 추세'],
          },
          {
            ...baseCand,
            code: '005930',
            name: '삼성전자',
            heldQty: 5,
            votes: { trend: 1, squeeze: 0, meanReversion: 0, breakout: 1, studio: 0, totalScore: 2 },
            vetoed: false,
            vetoReasons: [],
            allocatedBudget: 0,
            exposureRoom: 0,
            sources: ['holding'],
            reasons: ['기존 보유 추세 유지'],
          },
          {
            ...baseCand,
            code: '035720',
            name: '카카오',
            heldQty: 0,
            votes: { trend: 1, squeeze: 1, meanReversion: 0, breakout: 0, studio: 0, totalScore: 2 },
            vetoed: false,
            vetoReasons: [],
            allocatedBudget: 0,
            exposureRoom: 0,
            sources: ['liquidity'],
            reasons: [],
          },
          {
            ...baseCand,
            code: '000660',
            name: 'SK하이닉스',
            heldQty: 0,
            votes: { trend: -1, squeeze: 0, meanReversion: 0, breakout: 0, studio: 0, totalScore: -1 },
            vetoed: true,
            vetoReasons: ['스프레드 상한(50bps) 초과 우려'],
            allocatedBudget: 0,
            exposureRoom: 2_500_000,
            sources: ['watchlist'],
            reasons: [],
          },
          {
            ...baseCand,
            code: '035420',
            name: 'NAVER',
            heldQty: 0,
            votes: { trend: 0, squeeze: 0, meanReversion: 0, breakout: 0, studio: 0, totalScore: 0 },
            vetoed: false,
            vetoReasons: [],
            allocatedBudget: 0,
            exposureRoom: 2_500_000,
            sources: ['watchlist'],
            reasons: [],
          },
          {
            ...baseCand,
            code: '051910',
            name: 'LG화학',
            heldQty: 0,
            votes: { trend: 1, squeeze: 1, meanReversion: 0, breakout: 1, studio: 0, totalScore: 3 },
            vetoed: false,
            vetoReasons: [],
            allocatedBudget: 1_000_000,
            exposureRoom: 2_500_000,
            sources: ['morning'],
            reasons: ['상방 추세 진입 후보'],
          },
        ],
      },
      positions: [
        {
          ...basePos,
          code: '207940',
          name: '삼성바이오로직스',
          qty: 1,
          sellableQty: 1,
          carriedOver: false,
        },
        {
          ...basePos,
          code: '005930',
          name: '삼성전자',
          qty: 5,
          sellableQty: 5,
          carriedOver: true,
        },
      ],
    }),
  };

  await page.route('**/api/state', route => route.fulfill({ json: stateWithSixStatuses }));
  await page.route('**/api/kis/ledger', route => route.fulfill({ json: { orders: [] } }));
  await page.route('**/api/chart/symbol**', route => {
    const code = new URL(route.request().url()).searchParams.get('code') ?? '207940';
    return route.fulfill({
      json: {
        code,
        name: code,
        source: 'none',
        adjustment: 'raw',
        asOfDate: null,
        barScope: 'none',
        includesSessionDate: false,
        signalBookAligned: false,
        barCount: 0,
        truncated: false,
        unadjustedSplitWarning: false,
        reason: 'not_collected',
        bars: [],
        fills: [],
      },
    });
  });

  await page.goto('/paper');
  const candPanel = page.locator('#paper-autopilot').getByRole('tabpanel', { name: /포착된 기회 큐/ });

  // 1) 당일 장중 매수 완료 + allocatedBudget: 0 → 장중 진입 완료 (tone-ok)
  const intradayCell = candPanel.locator('tbody tr[data-symbol-code="207940"] td[data-label="판정 · 사유"]');
  await expect(intradayCell.locator('.ap-pill')).toHaveText('장중 진입 완료');
  await expect(intradayCell.locator('.ap-pill')).toHaveClass(/tone-ok/);
  await expect(intradayCell).toContainText('당일 매수 체결 완료로 잔여 배정 회수');
  await expect(intradayCell).not.toContainText('예산 미배정');

  // 2) 이월 보유 중 + allocatedBudget: 0 → 보유 중 제외 (tone-neutral)
  const carriedCell = candPanel.locator('tbody tr[data-symbol-code="005930"] td[data-label="판정 · 사유"]');
  await expect(carriedCell.locator('.ap-pill')).toHaveText('보유 중 제외');
  await expect(carriedCell.locator('.ap-pill')).toHaveClass(/tone-neutral/);
  await expect(carriedCell).toContainText('이미 보유 중으로 신규 매수 배정 제외');
  await expect(carriedCell).not.toContainText('예산 미배정');

  // 3) 미보유 + allocatedBudget: 0 → 기존 예산 미배정 (tone-warn)
  const noBudgetCell = candPanel.locator('tbody tr[data-symbol-code="035720"] td[data-label="판정 · 사유"]');
  await expect(noBudgetCell.locator('.ap-pill')).toHaveText('예산 미배정');
  await expect(noBudgetCell.locator('.ap-pill')).toHaveClass(/tone-warn/);
  await expect(noBudgetCell).toContainText('종목·동시보유 한도 또는 예산 여력 소진');

  // 4) vetoed / low_score / eligible 기존 동작 불변
  const vetoedCell = candPanel.locator('tbody tr[data-symbol-code="000660"] td[data-label="판정 · 사유"]');
  await expect(vetoedCell.locator('.ap-pill')).toHaveText('거부됨');
  await expect(vetoedCell.locator('.ap-pill')).toHaveClass(/tone-danger/);
  await expect(vetoedCell).toContainText('스프레드 상한(50bps) 초과 우려');

  const lowScoreCell = candPanel.locator('tbody tr[data-symbol-code="035420"] td[data-label="판정 · 사유"]');
  await expect(lowScoreCell.locator('.ap-pill')).toHaveText('점수 미달');
  await expect(lowScoreCell.locator('.ap-pill')).toHaveClass(/tone-neutral/);
  await expect(lowScoreCell).toContainText('합산 점수 1점 미만 관망');

  const eligibleCell = candPanel.locator('tbody tr[data-symbol-code="051910"] td[data-label="판정 · 사유"]');
  await expect(eligibleCell.locator('.ap-pill')).toHaveText('진입 후보');
  await expect(eligibleCell.locator('.ap-pill')).toHaveClass(/tone-ok/);
  await expect(eligibleCell).toContainText('상방 추세 진입 후보');

  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});
