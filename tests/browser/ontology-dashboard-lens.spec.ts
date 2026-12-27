import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { DEFAULT_PAPER_AUTOPILOT_POLICY } from '../../shared/paper-autopilot';

const CAPTURE_DIR = process.env.DASHBOARD_LENS_CAPTURE_DIR?.trim() || '';

const DASHBOARD_ALLOWED_API_PATHS = new Set([
  '/api/state',
  '/api/kis/ledger',
  '/api/trading-settings',
]);

const SETTLED_3D_RENDERER_SELECTOR =
  '[data-renderer="three-webgpu"], [data-renderer="three-webgl2"], [data-renderer="fallback-25d"]';

async function maybeCapture(page: Page, filename: string) {
  if (!CAPTURE_DIR) return;
  await page.evaluate(
    () =>
      new Promise<void>(resolve =>
        window.requestAnimationFrame(() => window.requestAnimationFrame(() => resolve())),
      ),
  );
  await page.screenshot({ path: path.join(CAPTURE_DIR, filename), fullPage: false });
}

function attachDashboardLensGuards(
  page: Page,
  options?: { enforceStrictAllowlist?: boolean; allowedAbortedPathname?: string },
) {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const mutatingRequests: string[] = [];
  const forbiddenResearchRequests: string[] = [];
  const disallowedApiRequests: string[] = [];
  const unexpectedFailedRequests: string[] = [];
  let abortedAllowedCount = 0;
  let strictMode = options?.enforceStrictAllowlist ?? false;

  page.on('requestfailed', req => {
    const pathname = new URL(req.url()).pathname;
    if (options?.allowedAbortedPathname && pathname === options.allowedAbortedPathname) {
      abortedAllowedCount += 1;
      return;
    }
    unexpectedFailedRequests.push(`${req.method()} ${pathname}`);
  });
  page.on('console', msg => {
    if (msg.type() !== 'error') return;
    const text = msg.text();
    const locUrl = msg.location()?.url ?? '';
    let locPathname = '';
    if (locUrl) {
      try {
        locPathname = new URL(locUrl).pathname;
      } catch {
        locPathname = '';
      }
    }
    // Nit 1: 오프라인 테스트에서도 의도적으로 차단한 지정 경로(/api/state)의 리소스 중단 오류만 정확히 허용한다.
    if (
      options?.allowedAbortedPathname &&
      locPathname === options.allowedAbortedPathname &&
      text.includes('ERR_FAILED')
    ) {
      return;
    }
    consoleErrors.push(text);
  });
  page.on('pageerror', err => {
    pageErrors.push(err.message);
  });
  page.on('request', req => {
    const url = req.url();
    if (!url.includes('/api/')) return;
    const pathname = new URL(url).pathname;

    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method())) {
      mutatingRequests.push(`${req.method()} ${pathname}`);
    }
    if (
      pathname.includes('/api/research/genomes') ||
      pathname.includes('/api/research/candidates')
    ) {
      forbiddenResearchRequests.push(`${req.method()} ${pathname}`);
    }
    if (strictMode && !DASHBOARD_ALLOWED_API_PATHS.has(pathname)) {
      disallowedApiRequests.push(`${req.method()} ${pathname}`);
    }
  });

  return {
    releaseStrictAllowlist: () => {
      strictMode = false;
    },
    assertClean: () => {
      if (options?.allowedAbortedPathname) {
        expect(abortedAllowedCount).toBeGreaterThan(0);
      }
      expect(mutatingRequests).toEqual([]);
      expect(forbiddenResearchRequests).toEqual([]);
      expect(disallowedApiRequests).toEqual([]);
      expect(unexpectedFailedRequests).toEqual([]);
      expect(consoleErrors).toEqual([]);
      expect(pageErrors).toEqual([]);
    },
  };
}

test('대시보드 관제(/ontology?lens=dashboard): 기본 2D 보드·6단계 타임라인·5중 방어막·KIS/DEMO 분리·1440px 넘침 0px', async ({
  page,
}) => {
  const guards = attachDashboardLensGuards(page, { enforceStrictAllowlist: true });

  await page.setViewportSize({ width: 1440, height: 960 });
  await page.goto('/ontology?lens=dashboard');

  await expect(page.getByTestId('ontology-page')).toBeVisible();
  await expect(page.getByTestId('ontology-lens-dashboard')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('dashboard-control-2d-view')).toBeVisible();
  await expect(page.getByTestId('dashboard-2d-flow-svg')).toHaveAttribute('role', 'group');
  await expect(page.locator('.ontology-canvas-el')).toHaveCount(0);

  // ① 하루 6단계 운용 타임라인
  await expect(page.getByTestId('dashboard-6stage-timeline')).toBeVisible();
  for (const stageId of [
    'preopen-arm',
    'open-eval',
    'intraday-gates',
    'close-reconcile',
    'online-backup',
    'alpha-scoring',
  ]) {
    await expect(page.getByTestId(`dashboard-timeline-stage-${stageId}`)).toBeVisible();
  }

  // ② 5중 안전 방어막
  for (const shieldId of [
    'kill-switch',
    'execution-buy-halt',
    'protective-only-latch',
    'foreign-order-block',
    'ws-rest-reconcile',
  ]) {
    await expect(page.getByTestId(`dashboard-shield-${shieldId}`)).toBeVisible();
  }

  // KIS 미조회 시 DEMO 폴백 금지 · 엄격 분리 확인
  const kisCard = page.getByTestId('dashboard-kis-account-card');
  const demoCard = page.getByTestId('dashboard-demo-account-card');
  await expect(kisCard).toContainText('미조회 / 확인 전');
  await expect(kisCard).not.toContainText('12,211,500');
  await expect(kisCard).not.toContainText('8,341,000');
  await expect(demoCard).toContainText('DEMO 합성');
  await expect(demoCard).toContainText('원');

  // 1440px 가로 넘침 0px 확인 + 캡처 1
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
  await page.locator('.ontology-hud-bar').evaluate(el => el.scrollIntoView({ block: 'start' }));
  await maybeCapture(page, '01-dashboard-lens-2d-1440.png');

  // SVG 노드 클릭 시 우측 인스펙터 상세 풀이 연동 확인
  await page.getByTestId('dashboard-svg-node-db-shield-buy-halt').click();
  await expect(page.getByTestId('dashboard-inspector-detail')).toBeVisible();
  await expect(page.getByTestId('dashboard-translation-box')).toContainText('executionBuyHalt');

  guards.assertClean();
});

test('대시보드 관제(/ontology?lens=dashboard): 5중 방어막 잠금 & 반복 경보(×23·×4) 인과 압축 진단', async ({
  page,
}) => {
  const guards = attachDashboardLensGuards(page, { enforceStrictAllowlist: true });

  await page.route('**/api/state', async route => {
    const response = await route.fetch();
    const body = await response.json();
    const now = Date.parse(body?.status?.observedAt || '2026-12-24T01:30:00.000Z');
    const injectedEvents = [];
    for (let i = 0; i < 23; i++) {
      injectedEvents.push({
        id: `e2e-ws-${i}`,
        time: new Date(now - (23 - i) * 1000).toISOString(),
        level: 'warning',
        title: '실시간 WebSocket 시세 단절',
        detail: '재연결 대기 중',
        read: false,
        target: 'paper',
        environment: 'kis-paper',
      });
    }
    for (let i = 0; i < 4; i++) {
      injectedEvents.push({
        id: `e2e-unk-${i}`,
        time: new Date(now - (4 - i) * 1000).toISOString(),
        level: 'error',
        title: '응답 불명 주문 감지 (unknown)',
        detail: '원장 대조가 필요합니다',
        read: false,
        target: 'paper',
        environment: 'kis-paper',
      });
    }
    body.events = injectedEvents;
    body.executionBuyHalt = {
      locked: true,
      reason: 'unknown_order',
      tradeDate: '20261224',
      brokerId: null,
      requestId: null,
      lockedAt: new Date(now).toISOString(),
    };
    body.foreignOrderBuyBlocked = true;
    body.protectiveOnlyLatch = true;
    body.paperRisk = {
      day: '20261224',
      baselineEquity: 10_000_000,
      unresolvedCount: 1,
      orders: null,
    };
    body.autopilot = {
      revision: 3,
      armed: true,
      armedAt: new Date(now).toISOString(),
      phase: 'defense_only_rest',
      wsMode: 'defense_only_rest',
      haltReason: null,
      day: '2026-12-24',
      calendarFresh: true,
      calendarWarning: null,
      policy: { ...DEFAULT_PAPER_AUTOPILOT_POLICY, executionMode: 'live_paper' },
      effectiveLimits: {
        maxOrderAmount: 1_000_000,
        maxPositionAmount: 2_500_000,
        dailyLossLimit: 300_000,
        minCashReservePct: 15,
        maxPositions: 5,
        ledgerOrderCount: 3,
        ledgerBuyAllowed: false,
        ledgerProtectiveExitSlotsRemaining: 50,
      },
      lossLatch: {
        day: '2026-12-24',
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
        reconciledAt: new Date(now).toISOString(),
        lastDefensePollAt: new Date(now).toISOString(),
      },
      signalBook: null,
      positions: [],
      dailyClose: null,
      events: [],
      message: '방어 전용 REST 전환',
    };
    await route.fulfill({ response, json: body });
  });

  await page.setViewportSize({ width: 1440, height: 960 });
  await page.goto('/ontology?lens=dashboard');

  await expect(page.getByTestId('dashboard-shield-execution-buy-halt')).toContainText('잠금');
  await expect(page.getByTestId('dashboard-shield-protective-only-latch')).toContainText('잠금');
  await expect(page.getByTestId('dashboard-shield-foreign-order-block')).toContainText('잠금');
  await expect(page.getByTestId('dashboard-shield-ws-rest-reconcile')).toContainText('방어 전용 REST 전환');

  const compressor = page.getByTestId('dashboard-alert-compressor');
  await expect(compressor).toContainText('×4');
  await expect(compressor).toContainText('×23');
  await expect(page.getByTestId('dashboard-alert-card-0')).toContainText('executionBuyHalt 매수 잠금 활성');
  await expect(page.getByTestId('dashboard-alert-card-1')).toContainText('방어 전용 REST 전환 활성');

  await page.setViewportSize({ width: 1440, height: 1120 });
  await page.getByTestId('dashboard-5-shields').evaluate(el => el.scrollIntoView({ block: 'start' }));
  await maybeCapture(page, '02-shields-and-alert-compressor.png');

  guards.assertClean();
});

test('대시보드 관제(/ontology?lens=dashboard): 4종 4D 시나리오 재생 콜아웃 및 3D/4D 5층 입체 지도 전환 동기화', async ({
  page,
}) => {
  const guards = attachDashboardLensGuards(page, { enforceStrictAllowlist: true });

  await page.setViewportSize({ width: 1440, height: 960 });
  await page.goto('/ontology?lens=dashboard');

  await page.getByTestId('dashboard-mode-scenario').click();
  await expect(page.getByTestId('dashboard-scenario-panel')).toBeVisible();
  await expect(page.getByTestId('dashboard-virtual-scenario-badge')).toContainText('가상 시나리오 재생');

  for (const scenarioId of [
    'normal-day-cycle',
    'ws-disconnect-block',
    'unknown-order-buy-halt',
    'daily-loss-protective-sell',
  ]) {
    await page.getByTestId(`dashboard-scenario-${scenarioId}`).click();
    await expect(page.getByTestId(`dashboard-scenario-${scenarioId}`)).toHaveAttribute('aria-pressed', 'true');
  }

  // 3번 시나리오(unknown_order → executionBuyHalt) 3단계 육각 쉴드 발동 콜아웃 확인 + 캡처 3
  await page.getByTestId('dashboard-scenario-unknown-order-buy-halt').click();
  await page.getByTestId('dashboard-scenario-stage-2').click();
  await expect(page.getByTestId('dashboard-scenario-slider')).toHaveValue('2');
  await expect(page.getByTestId('dashboard-4d-callout-banner')).toContainText('executionBuyHalt');
  await page.locator('.paper-4d-deck').evaluate(el => el.scrollIntoView({ block: 'start' }));
  await maybeCapture(page, '03-4d-scenario-callout.png');

  // 원클릭 3D/4D 5층 입체 지도 전환 + 최종 렌더러 안착 + 시나리오 단계 동기화 확인 + 캡처 4
  await page.getByTestId('dashboard-view-mode-3d').click();
  const settledStage = page.locator(SETTLED_3D_RENDERER_SELECTOR);
  await expect(settledStage).toBeVisible({ timeout: 15000 });
  await expect(page.locator('[data-renderer="fallback-25d-loading"]')).toHaveCount(0);
  await expect(settledStage.locator('.ontology-canvas-el')).toBeVisible();
  await expect(page.getByTestId('dashboard-control-2d-view')).toHaveCount(0);
  await expect(page.getByTestId('dashboard-scenario-slider')).toHaveValue('2');

  await page.locator('.ontology-stage-card').scrollIntoViewIfNeeded();
  await maybeCapture(page, '04-dashboard-lens-3d-5tier.png');

  // 2D 보드 복귀
  await page.getByTestId('dashboard-view-mode-2d').click();
  await expect(page.getByTestId('dashboard-control-2d-view')).toBeVisible();

  guards.assertClean();
});

test('대시보드 관제(/ontology?lens=dashboard): 발표 모드 완전 비식별화 및 armed 비-live_ws 문구 중립화', async ({
  page,
}) => {
  const guards = attachDashboardLensGuards(page, { enforceStrictAllowlist: true });

  await page.route('**/api/state', async route => {
    const response = await route.fetch();
    const body = await response.json();
    const at = body?.status?.observedAt || '2026-12-24T07:00:00.000Z';
    body.connection = {
      ...body.connection,
      configured: true,
      connected: true,
      status: { ...body.connection.status, phase: 'ready', complete: true, observedAt: at, lastSuccessAt: at },
      balance: {
        cash: 7_654_321,
        totalEquity: 12_345_678,
        positions: [{ code: '005930', name: '삼성전자', qty: 10, average: 70_000, price: 75_000 }],
      },
    };
    body.performanceSummary = {
      baselineEquity: 12_000_000,
      baselineDay: '2026-12-24',
      currentEquity: 12_345_678,
      totalPnlWon: 345_678,
      totalReturnPct: 2.88,
      twrReturnPct: 2.88,
      dailyPnlWon: 123_456,
      dailyReturnPct: 1.03,
      observedDays: 5,
      isCashFlowAdjusted: false,
    };
    body.events = [
      {
        id: 'mask-alert-1',
        time: at,
        level: 'warning',
        title: '비밀경보 삼성전자 005930 경고',
        detail: '민감 상세 원문',
        read: false,
        target: 'paper',
        environment: 'kis-paper',
      },
    ];
    // Nit 1: autopilot 부재 시 건너뛰지 않고 장후(post_close_done) + 무장(armed=true) 상태를 명시 주입한다.
    body.autopilot = {
      revision: 4,
      armed: true,
      armedAt: at,
      phase: 'post_close_done',
      wsMode: 'idle',
      haltReason: null,
      day: '2026-12-24',
      calendarFresh: true,
      calendarWarning: null,
      policy: { ...DEFAULT_PAPER_AUTOPILOT_POLICY, executionMode: 'live_paper' },
      effectiveLimits: {
        maxOrderAmount: 1_000_000,
        maxPositionAmount: 2_500_000,
        dailyLossLimit: 300_000,
        minCashReservePct: 15,
        maxPositions: 5,
        ledgerOrderCount: 2,
        ledgerBuyAllowed: true,
        ledgerProtectiveExitSlotsRemaining: 50,
      },
      lossLatch: {
        day: '2026-12-24',
        baselineEquity: 12_000_000,
        currentEquity: 12_345_678,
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
        reconciledAt: at,
        lastDefensePollAt: null,
      },
      signalBook: null,
      positions: [],
      dailyClose: null,
      events: [],
      message: '장후 마감 완료',
    };
    await route.fulfill({ response, json: body });
  });

  await page.setViewportSize({ width: 1440, height: 960 });
  await page.goto('/ontology?lens=dashboard');

  await expect(page.getByTestId('dashboard-phase-plain-badge')).toContainText('장후 마감 완료');
  await expect(page.getByTestId('dashboard-kis-account-card')).toContainText('+2.88%');
  await expect(page.getByTestId('dashboard-alert-compressor')).toContainText('비밀경보');

  await page.getByTestId('ontology-presentation-toggle').click();
  await expect(page.getByTestId('ontology-presentation-toggle')).toHaveAttribute('aria-pressed', 'true');

  const board = page.getByTestId('dashboard-control-2d-view');
  await expect(board).toContainText('•••%');
  await expect(board).toContainText('••••');
  await expect(board).toContainText('••회');
  await expect(board).not.toContainText('12,345,678');
  await expect(board).not.toContainText('+2.88%');
  await expect(board).not.toContainText('비밀경보');
  await expect(board).not.toContainText('삼성전자');
  await expect(board).not.toContainText('005930');
  const banner = page.getByTestId('dashboard-diagnosis-banner');
  await expect(banner).toContainText('장후 마감 완료');
  await expect(banner).not.toContainText('실시간 감시 중');
  await expect(banner).not.toContainText('장중 실시간 운용 중');

  guards.assertClean();
});

test('대시보드 관제(/ontology?lens=dashboard): 오프라인 전환 시 전 카드 확인 대기 (오프라인) Fail-Closed 통일', async ({
  page,
}) => {
  const guards = attachDashboardLensGuards(page, {
    enforceStrictAllowlist: true,
    allowedAbortedPathname: '/api/state',
  });

  await page.route('**/api/state', route => route.abort());
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.goto('/ontology?lens=dashboard');

  await expect(page.getByTestId('ontology-dashboard-status-pill')).toContainText('확인 대기 (오프라인)');
  await expect(page.getByTestId('ontology-dashboard-shield-pill')).toContainText('확인 대기 (오프라인)');
  await expect(page.getByTestId('ontology-live-equity')).toContainText('확인 대기 (오프라인)');
  await expect(page.getByTestId('dashboard-diagnosis-banner')).toContainText('확인 대기 (오프라인)');
  // Minor 3: live 모드 하단 안내 문구도 오프라인 Fail-Closed 통일 확인
  await expect(page.getByTestId('dashboard-live-strip-summary')).toContainText('확인 대기 (오프라인)');
  await expect(page.getByTestId('dashboard-live-strip-summary')).not.toContainText('실시간 총괄 관제 중');

  for (const stageId of [
    'preopen-arm',
    'open-eval',
    'intraday-gates',
    'close-reconcile',
    'online-backup',
    'alpha-scoring',
  ]) {
    await expect(page.getByTestId(`dashboard-timeline-stage-${stageId}`)).toContainText(
      '확인 대기 (오프라인)',
    );
  }

  for (const shieldId of [
    'kill-switch',
    'execution-buy-halt',
    'protective-only-latch',
    'foreign-order-block',
    'ws-rest-reconcile',
  ]) {
    const shield = page.getByTestId(`dashboard-shield-${shieldId}`);
    await expect(shield).toContainText('확인 대기 (오프라인)');
    await expect(shield).not.toContainText('열림 ·');
  }

  await expect(page.getByTestId('dashboard-kis-account-card')).toContainText('확인 대기 (오프라인)');
  await expect(page.getByTestId('dashboard-demo-account-card')).toContainText('확인 대기 (오프라인)');
  await expect(page.getByTestId('dashboard-alert-compressor')).toContainText('확인 대기 (오프라인)');
  await expect(page.getByTestId('dashboard-alert-compressor')).not.toContainText('중요 경보 0건 · 정상');

  guards.assertClean();
});

test('대시보드 관제(/ontology?lens=dashboard): 모바일 390px·320px 세로 카드 전환·가로 넘침 0px 및 렌즈 기본뷰 불변', async ({
  page,
}) => {
  const guards = attachDashboardLensGuards(page, { enforceStrictAllowlist: true });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/ontology?lens=dashboard');

  await expect(page.getByTestId('dashboard-control-2d-view')).toBeVisible();
  await expect(page.getByTestId('dashboard-mobile-flow')).toBeVisible();
  await expect(page.getByTestId('dashboard-2d-flow-svg')).toBeHidden();

  const overflow390 = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow390).toBeLessThanOrEqual(0);
  await page.locator('.dash-lens-head').evaluate(el => el.scrollIntoView({ block: 'start' }));
  await maybeCapture(page, '05-dashboard-lens-mobile-390.png');

  await page.setViewportSize({ width: 320, height: 740 });
  const overflow320 = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow320).toBeLessThanOrEqual(0);

  await page.getByTestId('dashboard-mobile-node-db-shield-kill-switch').click();
  await expect(page.getByTestId('dashboard-translation-box')).toContainText('Kill Switch');

  await page.getByTestId('dashboard-view-mode-3d').click();
  await expect(page.locator(SETTLED_3D_RENDERER_SELECTOR)).toBeVisible({ timeout: 15000 });
  const overflow320Three = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow320Three).toBeLessThanOrEqual(0);

  // system 전환 시 3D 기본값 유지, dashboard 복귀 시 2D 기본값 복원
  guards.releaseStrictAllowlist();
  await page.getByTestId('ontology-lens-system').click();
  await expect(page.locator(SETTLED_3D_RENDERER_SELECTOR)).toBeVisible({ timeout: 15000 });
  await page.getByTestId('ontology-lens-dashboard').click();
  await expect(page.getByTestId('dashboard-control-2d-view')).toBeVisible();

  guards.assertClean();
});

test('/dashboard ↔ /ontology?lens=dashboard 양방향 바로가기 진입 및 가로 넘침 0px 검증', async ({
  page,
}) => {
  const guards = attachDashboardLensGuards(page, { enforceStrictAllowlist: false });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/dashboard');

  const shortcut = page.getByTestId('dashboard-visual-control-link');
  await expect(shortcut).toBeVisible();
  await expect(shortcut).toContainText('대시보드 시각 관제 지도');
  await expect(shortcut).toHaveAttribute('href', '/ontology?lens=dashboard');

  // 본체 카드 바깥 안전한 상단 형제 위치 확인
  const insideHeroCard = await page
    .locator('.dash-hero-card [data-testid="dashboard-visual-control-link"]')
    .count();
  expect(insideHeroCard).toBe(0);

  const dashOverflow1440 = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(dashOverflow1440).toBeLessThanOrEqual(0);
  await maybeCapture(page, '06-dashboard-shortcut-entry-1440.png');

  // 바로가기 클릭 → /ontology?lens=dashboard 2D 보드 자동 진입
  await shortcut.click();
  await expect(page).toHaveURL(/\/ontology\?lens=dashboard/);
  await expect(page.getByTestId('ontology-lens-dashboard')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('dashboard-control-2d-view')).toBeVisible();

  // 관제 보드 인스펙터 딥링크(/risk) 이동 검증
  await page.getByTestId('dashboard-deeplink-risk').click();
  await expect(page).toHaveURL(/\/risk/);

  guards.assertClean();
});
