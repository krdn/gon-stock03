import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';

const CAPTURE_DIR = process.env.PAPER_LENS_CAPTURE_DIR?.trim() || '';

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

function attachPaperLensGuards(page: Page) {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const mutatingRequests: string[] = [];
  const forbiddenResearchRequests: string[] = [];

  page.on('console', msg => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', err => {
    pageErrors.push(err.message);
  });
  page.on('request', req => {
    const url = req.url();
    if (url.includes('/api/') && !['GET', 'HEAD', 'OPTIONS'].includes(req.method())) {
      mutatingRequests.push(`${req.method()} ${url}`);
    }
    if (
      url.includes('/api/research/genomes') ||
      url.includes('/api/research/candidates')
    ) {
      forbiddenResearchRequests.push(`${req.method()} ${url}`);
    }
  });

  return () => {
    expect(mutatingRequests).toEqual([]);
    expect(forbiddenResearchRequests).toEqual([]);
    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  };
}

test('모의매매 사용법(/ontology?lens=paper): 기본 2D 5단계 흐름도·미조회 정직 배지·쉬운 용어 번역·1440px 넘침 0px', async ({
  page,
}) => {
  const assertClean = attachPaperLensGuards(page);

  await page.setViewportSize({ width: 1440, height: 960 });
  await page.goto('/ontology?lens=paper');

  // ?lens=paper 진입 시 2D 대화형 단계별 사용 흐름도가 기본 오픈되어야 함
  await expect(page.getByTestId('ontology-page')).toBeVisible();
  await expect(page.getByTestId('ontology-lens-paper')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('paper-guide-2d-view')).toBeVisible();
  await expect(page.getByTestId('paper-2d-flow-svg')).toBeVisible();
  await expect(page.locator('.ontology-canvas-el')).toHaveCount(0);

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

  assertClean();
});

test('모의매매 사용법(/ontology?lens=paper): 수동 실시간 소켓 충돌(socket-manual) 실시간 감지 및 해설', async ({
  page,
}) => {
  const assertClean = attachPaperLensGuards(page);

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

  await expect(page.getByTestId('paper-socket-conflict-badge')).toHaveClass(/is-conflict/);
  await expect(page.getByTestId('paper-socket-conflict-badge')).toContainText('충돌 감지');
  await expect(page.getByTestId('paper-diagnosis-card')).toContainText('소켓 충돌 감지');

  await page.getByTestId('paper-svg-node-pl-realtime-socket').click();
  await expect(page.getByTestId('paper-translation-box')).toContainText('socket-manual');
  await expect(page.getByTestId('paper-inspector-jump')).toContainText('#paper-realtime');
  await maybeCapture(page, '02-paper-lens-diagnosis-conflict.png');

  assertClean();
});

test('모의매매 사용법(/ontology?lens=paper): 4종 4D 가상 상황 재생(2D+3D)·원클릭 3D 전환·발표 모드 마스킹', async ({
  page,
}) => {
  const assertClean = attachPaperLensGuards(page);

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

  // 원클릭 3D/4D 입체 지도 전환 + 3D에서도 4D 시나리오 제어 유지 확인
  await page.getByTestId('paper-view-mode-3d').click();
  await expect(page.locator('.ontology-canvas-el')).toBeVisible({ timeout: 15000 });
  await expect(page.getByTestId('paper-guide-2d-view')).toHaveCount(0);
  await page.getByTestId('paper-scenario-stage-2').click();
  await expect(page.getByTestId('paper-scenario-slider')).toHaveValue('2');
  await page.locator('.ontology-stage-card').scrollIntoViewIfNeeded();
  await maybeCapture(page, '04-paper-lens-3d-spatial-toggle.png');

  // 다시 2D 사용 흐름도로 복귀 + 프레젠테이션 모드 마스킹 검증
  await page.getByTestId('paper-view-mode-2d').click();
  await expect(page.getByTestId('paper-guide-2d-view')).toBeVisible();

  const inspector = page.getByTestId('ontology-inspector');
  await page.getByTestId('ontology-presentation-toggle').click();
  await expect(page.getByTestId('ontology-presentation-toggle')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('ontology-live-equity')).toContainText('••••');
  await expect(page.getByTestId('paper-triple-limits-box')).toContainText('••••');
  await expect(page.getByTestId('paper-triple-limits-box')).toContainText('••주');
  await expect(inspector).toContainText('전략 #1');
  await expect(inspector).not.toContainText('추세를 따라가는');
  await expect(inspector).not.toContainText('삼성전자');
  await expect(inspector).not.toContainText('005930');

  // 프레젠테이션 모드 해제 시 복원
  await page.getByTestId('ontology-presentation-toggle').click();
  await expect(page.getByTestId('ontology-live-equity')).not.toContainText('••••');
  await expect(inspector).toContainText('추세를 따라가는');

  assertClean();
});

test('/paper ↔ /ontology?lens=paper 양방향 연결 및 /paper#구역 딥링크·스크롤 검증', async ({
  page,
}) => {
  const assertClean = attachPaperLensGuards(page);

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

  assertClean();
});

test('모의매매 사용법(/ontology?lens=paper): 모바일 390px·320px 가로 넘침 0px 및 렌즈 전환 기본뷰 불변', async ({
  page,
}) => {
  const assertClean = attachPaperLensGuards(page);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/ontology?lens=paper');

  await expect(page.getByTestId('paper-guide-2d-view')).toBeVisible();
  const overflow390 = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow390).toBeLessThanOrEqual(0);
  await page.locator('.paper-guide-head').evaluate(el => el.scrollIntoView({ block: 'start' }));
  await maybeCapture(page, '05-paper-lens-mobile-390.png');

  // 320px 초소형 모바일 가로 넘침 0px 검증
  await page.setViewportSize({ width: 320, height: 740 });
  const overflow320 = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow320).toBeLessThanOrEqual(0);

  // 모바일에서 3D 전환 시에도 가로 넘침 0px 유지
  await page.getByTestId('paper-view-mode-3d').click();
  await expect(page.locator('.ontology-canvas-el')).toBeVisible({ timeout: 15000 });
  const overflow320Three = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow320Three).toBeLessThanOrEqual(0);

  // 시스템 렌즈 전환 시 기본 3D 뷰 유지, 모의매매 탭 재클릭 시 기본 2D 복원 확인
  await page.getByTestId('ontology-lens-system').click();
  await expect(page.locator('.ontology-canvas-el')).toBeVisible({ timeout: 15000 });
  await page.getByTestId('ontology-lens-paper').click();
  await expect(page.getByTestId('paper-guide-2d-view')).toBeVisible();

  assertClean();
});

test('/paper 모바일 390px: 상단 시각 사용법 가이드 링크 줄바꿈 및 가로 넘침 0px 검증', async ({
  page,
}) => {
  const assertClean = attachPaperLensGuards(page);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/paper');
  await expect(page.getByTestId('paper-visual-guide-link')).toBeVisible();

  const paperOverflow390 = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(paperOverflow390).toBeLessThanOrEqual(0);

  assertClean();
});
