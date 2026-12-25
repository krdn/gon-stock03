import path from 'node:path';
import { expect, test } from '@playwright/test';

const CAPTURE_DIR = process.env.ONTOLOGY_CAPTURE_DIR?.trim() || '';

async function maybeCapture(page: import('@playwright/test').Page, filename: string) {
  if (!CAPTURE_DIR) return;
  await page.screenshot({ path: path.join(CAPTURE_DIR, filename), fullPage: false });
}

test('온톨로지 3D/4D(/ontology): 5층 캔버스·프레젠테이션 마스킹·4D 시뮬레이션·이중 위성·화면 이동·모바일 390px 무넘침', async ({ page }) => {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const mutatingRequests: string[] = [];

  page.on('console', msg => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', err => {
    pageErrors.push(err.message);
  });
  page.on('request', req => {
    if (req.url().includes('/api/') && !['GET', 'HEAD', 'OPTIONS'].includes(req.method())) {
      mutatingRequests.push(`${req.method()} ${req.url()}`);
    }
  });

  await page.setViewportSize({ width: 1440, height: 960 });
  await page.goto('/ontology');

  // 1. 페이지 로드 및 3D WebGL 또는 2.5D 폴백 캔버스 렌더링 확인
  await expect(page.getByTestId('ontology-page')).toBeVisible();
  const canvas = page.locator('.ontology-canvas-el');
  await expect(canvas).toBeVisible({ timeout: 15000 });

  // 2. 사이드바 회귀 불변: 전략 연구 그룹 /strategies-easy 1순위 유지 + 프로젝트 그룹 /design 아래 /ontology 확인
  const nav = page.getByRole('navigation', { name: '주 메뉴' });
  const strategyOrder = await nav
    .locator('a[href="/strategies-easy"], a[href="/strategies"]')
    .evaluateAll(els => els.map(el => el.getAttribute('href')));
  expect(strategyOrder).toEqual(['/strategies-easy', '/strategies']);

  const projectOrder = await nav
    .locator('a[href="/design"], a[href="/ontology"]')
    .evaluateAll(els => els.map(el => el.getAttribute('href')));
  expect(projectOrder).toEqual(['/design', '/ontology']);

  // 1440px 데스크톱 가로 넘침 0px 검증
  const desktopOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(desktopOverflow).toBeLessThanOrEqual(0);

  // 캡처 1: 기본 5층 3D/4D 유리 데크 (캔버스가 한눈에 보이도록 스크롤 정렬)
  await page.locator('.ontology-hud-bar').scrollIntoViewIfNeeded();
  await page.waitForTimeout(350);
  await maybeCapture(page, 'gon-stock03-ontology-5deck.png');

  // 3. 노드 선택(포트폴리오·계좌) → 1홉 포커스 + 이중 3D 위성 전환 + 프레젠테이션 마스킹 검증
  await page.getByTestId('ontology-node-btn-portfolio-account').click();
  const inspector = page.getByTestId('ontology-inspector');
  await expect(inspector).toContainText('포트폴리오·계좌');
  await expect(page.getByTestId('ontology-sat-tab-live')).toHaveAttribute('aria-selected', 'true');

  // 캡처 2: 노드 선택 1홉 포커스 + 실시간 개체 위성
  await page.waitForTimeout(250);
  await maybeCapture(page, 'gon-stock03-ontology-focus-live.png');

  // 아키텍처 모듈 위성 탭 전환 검증
  await page.getByTestId('ontology-sat-tab-arch').click();
  await expect(page.getByTestId('ontology-sat-tab-arch')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('ontology-sat-list')).toContainText('src/pages/Workspace.tsx');

  // 프레젠테이션 모드 토글 시 금액/수량 마스킹 검증
  await page.getByTestId('ontology-sat-tab-live').click();
  const equityPill = page.getByTestId('ontology-live-equity');
  await expect(equityPill).not.toContainText('••••');
  await page.getByTestId('ontology-presentation-toggle').click();
  await expect(page.getByTestId('ontology-presentation-toggle')).toHaveAttribute('aria-pressed', 'true');
  await expect(equityPill).toContainText('••••');
  await expect(inspector).toContainText('••••');
  // 프레젠테이션 모드 해제
  await page.getByTestId('ontology-presentation-toggle').click();

  // 4. 4D 하루 장 운영 타임라인 전환
  await page.getByTestId('ontology-mode-day-cycle').click();
  await expect(page.getByTestId('ontology-day-cycle-panel')).toBeVisible();
  await expect(page.getByTestId('ontology-day-cycle-panel')).toContainText('08:40');
  await expect(page.getByTestId('ontology-day-cycle-panel')).toContainText('17:00~18:15');

  // 5. 4D 장애 파급 시뮬레이션(unknown-order-halt → 3단계 게이트 차단)
  await page.getByTestId('ontology-mode-kinetic').click();
  await expect(page.getByTestId('ontology-kinetic-panel')).toBeVisible();
  await page.getByTestId('ontology-scenario-unknown-order-halt').click();
  await expect(page.getByTestId('ontology-kinetic-panel')).toContainText('안전정지 Fail-Closed');

  // 캡처 3: 4D 장애 파급 + 게이트 쉴드 + 3D 콜아웃 핀
  await page.waitForTimeout(300);
  await maybeCapture(page, 'gon-stock03-ontology-4d-shield.png');

  // 6. 자유 노드 영향 반경(Blast) & 최단 경로 검증
  await page.getByTestId('ontology-mode-blast').click();
  await expect(page.getByTestId('ontology-blast-summary')).toContainText('영향 노드');
  await page.getByTestId('ontology-mode-path').click();
  await expect(page.getByTestId('ontology-path-hops')).toContainText('최단');

  // 7. 직교 CAD 전환 + 층간 분해 1.8x + 전체화면 브리핑(Escape 복귀)
  await page.getByTestId('ontology-mode-off').click();
  await page.getByTestId('ontology-camera-toggle').click();
  await expect(page.getByTestId('ontology-camera-toggle')).toContainText('직교 CAD');
  const slider = page.getByTestId('ontology-explode-slider');
  await slider.fill('1.8');
  await expect(page.getByTestId('ontology-explode-value')).toHaveText('1.8x');

  // 캡처 4: 직교 CAD + 층간 분해 1.8x
  await page.waitForTimeout(300);
  await maybeCapture(page, 'gon-stock03-ontology-exploded-cad.png');

  // 전체화면 브리핑 진입 & Escape 종료 검증
  const fsBtn = page.getByTestId('ontology-fullscreen-toggle');
  await fsBtn.click();
  await expect(page.getByTestId('ontology-page')).toHaveClass(/is-fullscreen/);
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('ontology-page')).not.toHaveClass(/is-fullscreen/);

  // 8. 모바일 390px 뷰포트 가로 넘침 0px 검증 + 캡처 5
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('.ontology-stage-card').scrollIntoViewIfNeeded();
  await page.waitForTimeout(300);
  const mobileOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(mobileOverflow).toBeLessThanOrEqual(0);
  await maybeCapture(page, 'gon-stock03-ontology-mobile-390.png');

  // 9. 양방향 실제 화면 원클릭 이동 검증 (/strategies-easy 및 /risk)
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.getByTestId('ontology-node-btn-easy-strategies').click();
  await page.getByTestId('ontology-jump-route').click();
  await expect(page).toHaveURL(/\/strategies-easy/);

  await page.goto('/ontology');
  await page.getByTestId('ontology-node-btn-risk-guard-latch').click();
  await page.getByTestId('ontology-jump-route').click();
  await expect(page).toHaveURL(/\/risk/);

  // 절대 안전 계약: 콘솔/페이지 오류 0건 및 변경(POST/PUT/DELETE) 요청 0건
  expect(mutatingRequests).toEqual([]);
  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});
