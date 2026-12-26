import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';

const CAPTURE_DIR = process.env.PAPER_LENS_CAPTURE_DIR?.trim() || '';

const PAPER_ALLOWED_API_PATHS = new Set([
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

function attachPaperLensGuards(page: Page, options?: { enforceStrictPaperAllowlist?: boolean }) {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const mutatingRequests: string[] = [];
  const forbiddenResearchRequests: string[] = [];
  const disallowedPaperApiRequests: string[] = [];
  let strictPaperMode = options?.enforceStrictPaperAllowlist ?? false;

  page.on('console', msg => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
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
    if (strictPaperMode && !PAPER_ALLOWED_API_PATHS.has(pathname)) {
      disallowedPaperApiRequests.push(`${req.method()} ${pathname}`);
    }
  });

  return {
    releaseStrictPaperAllowlist: () => {
      strictPaperMode = false;
    },
    assertClean: () => {
      expect(mutatingRequests).toEqual([]);
      expect(forbiddenResearchRequests).toEqual([]);
      expect(disallowedPaperApiRequests).toEqual([]);
      expect(consoleErrors).toEqual([]);
      expect(pageErrors).toEqual([]);
    },
  };
}

test('모의매매 사용법(/ontology?lens=paper): 기본 2D 5단계·DEMO 비혼입·허용 GET 화이트리스트·ARIA·1440px 넘침 0px', async ({
  page,
}) => {
  const guards = attachPaperLensGuards(page, { enforceStrictPaperAllowlist: true });

  await page.setViewportSize({ width: 1440, height: 960 });
  await page.goto('/ontology?lens=paper');

  // ?lens=paper 진입 시 2D 대화형 단계별 사용 흐름도가 기본 오픈되어야 함
  await expect(page.getByTestId('ontology-page')).toBeVisible();
  await expect(page.getByTestId('ontology-lens-paper')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('paper-guide-2d-view')).toBeVisible();
  const flowSvg = page.getByTestId('paper-2d-flow-svg');
  await expect(flowSvg).toBeVisible();
  // Minor 6: 대화형 노드를 감싸는 SVG에 role="img" 중첩 금지 -> role="group"
  await expect(flowSvg).toHaveAttribute('role', 'group');
  await expect(page.locator('.ontology-canvas-el')).toHaveCount(0);

  // Major 1: KIS 계좌 미조회 시 DEMO 자산·보유 종목 비혼입 정직 표기 검증
  const equityPill = page.getByTestId('ontology-live-equity');
  await expect(equityPill).toContainText('수동 조회 전');
  await expect(equityPill).not.toContainText('12,211,500');
  await expect(equityPill).not.toContainText('8,341,000');
  const holdingsBox = page.getByTestId('paper-inspector-holdings');
  await expect(holdingsBox).toContainText('KIS 계좌 수동 조회 전');
  await expect(holdingsBox).not.toContainText('삼성전자');
  await expect(holdingsBox).not.toContainText('30주');

  // 5단계 카드(L1~L5)·진단 카드·미조회 정직 배지·소켓 충돌 주의 카드 확인
  for (const layer of ['L1', 'L2', 'L3', 'L4', 'L5']) {
    await expect(page.getByTestId(`paper-step-card-${layer}`)).toBeVisible();
  }
  await expect(page.getByTestId('paper-diagnosis-card')).toBeVisible();
  await expect(page.getByTestId('paper-socket-conflict-badge')).toContainText('socket-manual');
  await expect(page.getByTestId('paper-balance-unqueried-badge')).toContainText('수동 조회 전');
  await expect(page.getByTestId('paper-orders-unqueried-badge')).toContainText('수동 조회 전');

  // 1440px 가로 넘침 0px 검증 + 기본 2D 흐름도 전체 화면 캡처
  const desktopOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(desktopOverflow).toBeLessThanOrEqual(0);
  await page.locator('.ontology-hud-bar').evaluate(el => el.scrollIntoView({ block: 'start' }));
  await maybeCapture(page, '01-paper-lens-2d-default-1440.png');

  // 2D SVG 노드 클릭 시 우측 인스펙터에 실제 화면 용어 + 한 줄 쉬운 번역 + /paper 딥링크 표시
  await page.getByTestId('paper-svg-node-pl-account-freshness').click();
  await expect(page.getByTestId('paper-translation-box')).toContainText('실제 화면 용어');
  await expect(page.getByTestId('paper-translation-box')).toContainText('한 줄 쉬운 번역');
  await expect(page.getByTestId('paper-inspector-jump')).toContainText('#paper-broker');

  guards.assertClean();
});

test('모의매매 사용법(/ontology?lens=paper): 수동 소켓 충돌(socket-manual) 실시간 감지 및 해설', async ({
  page,
}) => {
  const guards = attachPaperLensGuards(page, { enforceStrictPaperAllowlist: true });

  await page.route('**/api/state', async route => {
    const response = await route.fetch();
    const body = await response.json();
    if (body && typeof body === 'object' && body.autopilot && typeof body.autopilot === 'object') {
      body.autopilot.session = {
        ...body.autopilot.session,
        hasKisCredentials: true,
        wsOwned: false,
        socketOwner: 'manual',
      };
    }
    await route.fulfill({ response, json: body });
  });

  await page.setViewportSize({ width: 1440, height: 960 });
  await page.goto('/ontology?lens=paper');

  await expect(page.getByTestId('ontology-paper-socket-pill')).toContainText('socket-manual');
  await expect(page.getByTestId('paper-socket-conflict-badge')).toHaveClass(/is-conflict/);
  await expect(page.getByTestId('paper-socket-conflict-badge')).toContainText('충돌 감지');
  await expect(page.getByTestId('paper-diagnosis-card')).toContainText('소켓 충돌 감지');

  await page.getByTestId('paper-svg-node-pl-realtime-socket').click();
  await expect(page.getByTestId('paper-translation-box')).toContainText('socket-manual');
  await expect(page.getByTestId('paper-inspector-jump')).toContainText('#paper-realtime');
  await maybeCapture(page, '02-paper-lens-diagnosis-conflict.png');

  guards.assertClean();
});

test('모의매매 사용법(/ontology?lens=paper): 장전 보호 소켓(socket-morning)은 수동 중지 지시 없이 장전 계획 경로 안내', async ({
  page,
}) => {
  const guards = attachPaperLensGuards(page, { enforceStrictPaperAllowlist: true });

  await page.route('**/api/state', async route => {
    const response = await route.fetch();
    const body = await response.json();
    if (body && typeof body === 'object' && body.autopilot && typeof body.autopilot === 'object') {
      body.autopilot.session = {
        ...body.autopilot.session,
        hasKisCredentials: true,
        wsOwned: false,
        socketOwner: 'morning',
      };
    }
    await route.fulfill({ response, json: body });
  });

  await page.setViewportSize({ width: 1440, height: 960 });
  await page.goto('/ontology?lens=paper');

  await expect(page.getByTestId('ontology-paper-socket-pill')).toContainText('socket-morning');
  await expect(page.getByTestId('ontology-paper-socket-pill')).not.toContainText('socket-manual');
  await expect(page.getByTestId('paper-socket-conflict-badge')).toContainText('장전·이월 보호');
  await expect(page.getByTestId('paper-socket-conflict-jump')).toContainText('장전 운용 계획 확인');
  await expect(page.getByTestId('paper-step-jump-L3')).toContainText('장전 운용 계획 확인');
  await expect(page.getByTestId('paper-step-jump-L3')).not.toContainText('실시간 중지');

  guards.assertClean();
});

test('모의매매 사용법(/ontology?lens=paper): 4종 4D 가상 상황(2D+최종 안착 3D)·발표 모드 전수 마스킹', async ({
  page,
}) => {
  const guards = attachPaperLensGuards(page, { enforceStrictPaperAllowlist: true });

  await page.setViewportSize({ width: 1440, height: 960 });
  await page.goto('/ontology?lens=paper');

  await expect(page.getByTestId('paper-guide-2d-view')).toBeVisible();

  // 4D 가상 상황 4종 전환 및 2D 콜아웃 배너·단계 스크러버 동작 검증
  await page.getByTestId('paper-mode-scenario').click();
  await expect(page.getByTestId('paper-scenario-panel')).toBeVisible();
  await expect(page.getByTestId('paper-4d-callout-banner')).toBeVisible();

  for (const scenarioId of [
    'autopilot-first-buy',
    'profit-chandelier-exit',
    'manual-order-11-gates',
    'unknown-halt-recovery',
  ]) {
    await page.getByTestId(`paper-scenario-${scenarioId}`).click();
    await expect(page.getByTestId(`paper-scenario-${scenarioId}`)).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('paper-4d-callout-banner')).toBeVisible();
  }

  // 2번 시나리오(추적손절 익절) 2단계로 이동 + 재생/일시정지 검증
  await page.getByTestId('paper-scenario-profit-chandelier-exit').click();
  await page.getByTestId('paper-scenario-stage-1').click();
  await expect(page.getByTestId('paper-scenario-slider')).toHaveValue('1');
  await expect(page.getByTestId('paper-4d-callout-banner')).toContainText('샹들리에');
  await page.locator('.paper-4d-deck').evaluate(el => el.scrollIntoView({ block: 'start' }));
  await maybeCapture(page, '03-paper-lens-4d-scenario-callout.png');

  await page.getByTestId('paper-scenario-play').click();
  await expect(page.getByTestId('paper-scenario-play')).toContainText('일시정지');
  await page.getByTestId('paper-scenario-play').click();
  await expect(page.getByTestId('paper-scenario-play')).toContainText('4단계 자동 재생');

  // Minor 7: 원클릭 3D 전환 후 fallback-25d-loading이 아닌 최종 렌더러 안착 확인 + 4D 단계 스크러빙 반영 검증
  await page.getByTestId('paper-view-mode-3d').click();
  const settledStage = page.locator(SETTLED_3D_RENDERER_SELECTOR);
  await expect(settledStage).toBeVisible({ timeout: 15000 });
  await expect(page.locator('[data-renderer="fallback-25d-loading"]')).toHaveCount(0);
  await expect(settledStage.locator('.ontology-canvas-el')).toBeVisible();
  await expect(page.getByTestId('paper-guide-2d-view')).toHaveCount(0);

  await page.getByTestId('paper-scenario-stage-2').click();
  await expect(page.getByTestId('paper-scenario-slider')).toHaveValue('2');
  await expect(page.getByTestId('paper-scenario-narrative')).toContainText('모의 매도 주문을 접수하고 체결을 기다립니다');
  await page.locator('.ontology-stage-card').scrollIntoViewIfNeeded();
  await maybeCapture(page, '04-paper-lens-3d-spatial-toggle.png');

  // 다시 2D 사용 흐름도로 복귀 + 프레젠테이션 모드 전수 마스킹(Minor 5 범위 안내 포함) 검증
  await page.getByTestId('paper-view-mode-2d').click();
  await expect(page.getByTestId('paper-guide-2d-view')).toBeVisible();

  const inspector = page.getByTestId('ontology-inspector');
  await page.getByTestId('ontology-presentation-toggle').click();
  await expect(page.getByTestId('ontology-presentation-toggle')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('ontology-live-equity')).toContainText('••••');
  await expect(page.getByTestId('paper-triple-limits-box')).toContainText('••••');
  await expect(page.getByTestId('paper-triple-limits-box')).toContainText('••주');
  await expect(page.getByTestId('paper-manual-gates-note')).toContainText('••건');
  await expect(page.getByTestId('paper-mask-scope-note')).toContainText('/paper');
  await expect(inspector).toContainText('전략 #1');
  await expect(inspector).not.toContainText('추세를 따라가는');
  await expect(inspector).not.toContainText('삼성전자');
  await expect(inspector).not.toContainText('005930');

  // 프레젠테이션 모드 해제 시 복원
  await page.getByTestId('ontology-presentation-toggle').click();
  await expect(page.getByTestId('ontology-live-equity')).toContainText('수동 조회 전');
  await expect(inspector).toContainText('추세를 따라가는');

  guards.assertClean();
});

test('/paper ↔ /ontology?lens=paper 양방향 연결 및 /paper#구역 딥링크·스크롤 검증', async ({
  page,
}) => {
  const guards = attachPaperLensGuards(page, { enforceStrictPaperAllowlist: false });

  await page.setViewportSize({ width: 1440, height: 960 });
  await page.goto('/paper');

  // /paper 상단 기존 버튼 불변 + 신규 시각 사용법 가이드 링크(.paper-quick-nav 바깥 형제) 확인
  await expect(page.getByRole('button', { name: 'KIS 모의 매매 사용방법', exact: true })).toBeVisible();
  const guideLink = page.getByTestId('paper-visual-guide-link');
  await expect(guideLink).toBeVisible();
  await expect(guideLink).toHaveText('시각 사용법 가이드 (2D/3D)');
  const insideQuickNav = await page.locator('.paper-quick-nav [data-testid="paper-visual-guide-link"]').count();
  expect(insideQuickNav).toBe(0);
  await maybeCapture(page, '06-paper-entry-button-1440.png');

  // /paper → /ontology?lens=paper 이동 시 2D 기본 흐름도 자동 오픈
  await guideLink.click();
  await expect(page).toHaveURL(/\/ontology\?lens=paper/);
  await expect(page.getByTestId('ontology-lens-paper')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('paper-guide-2d-view')).toBeVisible();

  // 가이드 → /paper#paper-ledger 딥링크 이동 및 섹션 자동 스크롤·포커스
  await page.getByTestId('paper-deeplink-paper-ledger').click();
  await expect(page).toHaveURL(/\/paper#paper-ledger/);
  await expect(page.locator('#paper-ledger')).toBeFocused();

  // 다시 가이드 → /paper#paper-realtime 딥링크 이동 검증
  await page.getByTestId('paper-visual-guide-link').click();
  await expect(page.getByTestId('paper-guide-2d-view')).toBeVisible();
  await page.getByTestId('paper-socket-conflict-jump').click();
  await expect(page).toHaveURL(/\/paper#paper-realtime/);
  await expect(page.locator('#paper-realtime')).toBeFocused();

  guards.assertClean();
});

test('모의매매 사용법(/ontology?lens=paper): 모바일 390px·320px 세로 흐름 전환·가로 넘침 0px 및 렌즈 전환 기본뷰 불변', async ({
  page,
}) => {
  const guards = attachPaperLensGuards(page, { enforceStrictPaperAllowlist: true });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/ontology?lens=paper');

  await expect(page.getByTestId('paper-guide-2d-view')).toBeVisible();
  // Minor 6: 모바일(<=700px)에서는 축소 SVG 대신 선명한 모바일 세로 단계 흐름 표시
  await expect(page.getByTestId('paper-mobile-flow')).toBeVisible();
  await expect(page.getByTestId('paper-2d-flow-svg')).toBeHidden();

  const overflow390 = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow390).toBeLessThanOrEqual(0);
  await page.locator('.paper-guide-head').evaluate(el => el.scrollIntoView({ block: 'start' }));
  await maybeCapture(page, '05-paper-lens-mobile-390.png');

  // 320px 초소형 모바일 가로 넘침 0px 검증 + 모바일 노드 탭 인터랙션 확인
  await page.setViewportSize({ width: 320, height: 740 });
  const overflow320 = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow320).toBeLessThanOrEqual(0);
  await page.getByTestId('paper-mobile-node-pl-realtime-socket').click();
  await expect(page.getByTestId('paper-translation-box')).toContainText('socket-manual');

  // 모바일에서 3D 전환 후 최종 렌더러 안착 및 가로 넘침 0px 유지
  await page.getByTestId('paper-view-mode-3d').click();
  await expect(page.locator(SETTLED_3D_RENDERER_SELECTOR)).toBeVisible({ timeout: 15000 });
  const overflow320Three = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow320Three).toBeLessThanOrEqual(0);

  // 시스템 렌즈 전환 시 연구 보조 GET 허용 + 기본 3D 뷰 유지, 모의매매 탭 재클릭 시 기본 2D 복원 확인
  guards.releaseStrictPaperAllowlist();
  await page.getByTestId('ontology-lens-system').click();
  await expect(page.locator(SETTLED_3D_RENDERER_SELECTOR)).toBeVisible({ timeout: 15000 });
  await page.getByTestId('ontology-lens-paper').click();
  await expect(page.getByTestId('paper-guide-2d-view')).toBeVisible();

  guards.assertClean();
});

test('/paper 모바일 390px: 상단 시각 사용법 가이드 링크 줄바꿈 및 가로 넘침 0px 검증', async ({
  page,
}) => {
  const guards = attachPaperLensGuards(page, { enforceStrictPaperAllowlist: false });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/paper');
  await expect(page.getByTestId('paper-visual-guide-link')).toBeVisible();

  const paperOverflow390 = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(paperOverflow390).toBeLessThanOrEqual(0);

  guards.assertClean();
});
