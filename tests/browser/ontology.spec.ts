import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';

const CAPTURE_DIR = process.env.ONTOLOGY_CAPTURE_DIR?.trim() || '';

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

function attachReadOnlyGuards(page: Page) {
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

  return () => {
    expect(mutatingRequests).toEqual([]);
    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  };
}

test('온톨로지 3D/4D(/ontology): 5층 데크·사이드바 불변·프레젠테이션 마스킹(보유종목+전략위성)·4D 시뮬레이션', async ({
  page,
}) => {
  const assertClean = attachReadOnlyGuards(page);

  await page.setViewportSize({ width: 1440, height: 960 });
  await page.goto('/ontology');

  await expect(page.getByTestId('ontology-page')).toBeVisible();
  await expect(page.locator('.ontology-canvas-el')).toBeVisible({ timeout: 15000 });

  // 사이드바 회귀 불변: 전략 연구 그룹 /strategies-easy 1순위 유지 + 프로젝트 그룹 /design 아래 /ontology 확인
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

  await page.locator('.ontology-hud-bar').scrollIntoViewIfNeeded();
  await maybeCapture(page, 'gon-stock03-ontology-5deck.png');

  // 포트폴리오 노드 선택 + 프레젠테이션 모드(보유종목 마스킹)
  await page.getByTestId('ontology-node-btn-portfolio-account').click();
  const inspector = page.getByTestId('ontology-inspector');
  await expect(inspector).toContainText('포트폴리오·계좌');
  await expect(page.getByTestId('ontology-sat-tab-live')).toHaveAttribute('aria-selected', 'true');
  await maybeCapture(page, 'gon-stock03-ontology-focus-live.png');

  const equityPill = page.getByTestId('ontology-live-equity');
  await expect(equityPill).not.toContainText('••••');
  await page.getByTestId('ontology-presentation-toggle').click();
  await expect(page.getByTestId('ontology-presentation-toggle')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('ontology-live-plane')).toContainText('활성 평면 비공개');
  await expect(equityPill).toContainText('••••');
  await expect(inspector).toContainText('••••');
  await expect(inspector).toContainText('보유 ••종목');
  await expect(page.getByTestId('ontology-sat-list')).toContainText('보유 종목 #1');

  // 프레젠테이션 모드 유지 상태에서 전략 위성 이름·환경·집계 건수·시그널·수량 마스킹 회귀 검증 (M2)
  await page.getByTestId('ontology-node-btn-easy-strategies').click();
  const satList = page.getByTestId('ontology-sat-list');
  await expect(inspector).toContainText('활성 ••/••');
  await expect(satList).toContainText('전략 #1');
  await expect(satList).toContainText('환경 비공개');
  await expect(satList).not.toContainText('DEMO');
  await expect(satList).not.toContainText('KIS 모의');
  await expect(satList).toContainText('최근 시그널: ••');
  await expect(satList).toContainText('••주');
  await expect(satList).not.toContainText('추세를 따라가는');

  // 프레젠테이션 모드 해제 시 전략명·금액 복원 검증
  await page.getByTestId('ontology-presentation-toggle').click();
  await expect(page.getByTestId('ontology-presentation-toggle')).toHaveAttribute('aria-pressed', 'false');
  await expect(equityPill).not.toContainText('••••');
  await expect(satList).toContainText('추세를 따라가는');

  // 4D 하루 장 운영 타임라인 전환
  await page.getByTestId('ontology-mode-day-cycle').click();
  await expect(page.getByTestId('ontology-day-cycle-panel')).toBeVisible();
  await expect(page.getByTestId('ontology-day-cycle-panel')).toContainText('08:40');
  await expect(page.getByTestId('ontology-day-cycle-panel')).toContainText('17:00~18:15');

  // 4D 장애 파급 시뮬레이션(unknown-order-halt → 3단계 게이트 차단)
  await page.getByTestId('ontology-mode-kinetic').click();
  await expect(page.getByTestId('ontology-kinetic-panel')).toBeVisible();
  await page.getByTestId('ontology-scenario-unknown-order-halt').click();
  await expect(page.getByTestId('ontology-kinetic-panel')).toContainText('안전정지 Fail-Closed');
  await maybeCapture(page, 'gon-stock03-ontology-4d-shield.png');

  // 원클릭 실제 화면 이동 검증 (/strategies-easy, 이미 선택된 쉬운 전략 노드 유지)
  await expect(inspector).toContainText('쉬운 전략');
  await page.getByTestId('ontology-jump-route').click();
  await expect(page).toHaveURL(/\/strategies-easy/);

  assertClean();
});

test('온톨로지 3D/4D(/ontology): 이중 위성·영향 반경·최단 경로·직교 CAD·전체화면·양방향 라우트 점프', async ({
  page,
}) => {
  const assertClean = attachReadOnlyGuards(page);

  await page.setViewportSize({ width: 1440, height: 960 });
  await page.goto('/ontology');

  await expect(page.getByTestId('ontology-page')).toBeVisible();
  await expect(page.locator('.ontology-canvas-el')).toBeVisible({ timeout: 15000 });

  // 아키텍처 모듈 위성 탭 전환 검증
  await page.getByTestId('ontology-node-btn-portfolio-account').click();
  await page.getByTestId('ontology-sat-tab-arch').click();
  await expect(page.getByTestId('ontology-sat-tab-arch')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('ontology-sat-list')).toContainText('src/pages/Workspace.tsx');

  // 자유 노드 영향 반경(Blast) & 최단 경로 검증
  await page.getByTestId('ontology-mode-blast').click();
  await expect(page.getByTestId('ontology-blast-summary')).toContainText('영향 노드');
  await page.getByTestId('ontology-mode-path').click();
  await expect(page.getByTestId('ontology-path-hops')).toContainText('최단');

  // 직교 CAD 전환 + 층간 분해 1.8x + 전체화면 브리핑(Escape 복귀)
  await page.getByTestId('ontology-mode-off').click();
  await page.getByTestId('ontology-camera-toggle').click();
  await expect(page.getByTestId('ontology-camera-toggle')).toContainText('직교 CAD');
  await page.getByTestId('ontology-explode-slider').fill('1.8');
  await expect(page.getByTestId('ontology-explode-value')).toHaveText('1.8x');
  await maybeCapture(page, 'gon-stock03-ontology-exploded-cad.png');

  await page.getByTestId('ontology-fullscreen-toggle').click();
  await expect(page.getByTestId('ontology-page')).toHaveClass(/is-fullscreen/);
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('ontology-page')).not.toHaveClass(/is-fullscreen/);

  // 원클릭 실제 화면 이동 검증 (/risk)
  const riskNodeBtn = page.getByTestId('ontology-node-btn-risk-guard-latch');
  await expect(riskNodeBtn).toBeVisible();
  await riskNodeBtn.click();
  await page.getByTestId('ontology-jump-route').click();
  await expect(page).toHaveURL(/\/risk/);

  assertClean();
});

test('온톨로지 3D/4D(/ontology): 모바일 390px 뷰포트 가로 넘침 0px 검증', async ({ page }) => {
  const assertClean = attachReadOnlyGuards(page);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/ontology');

  await expect(page.getByTestId('ontology-page')).toBeVisible();
  await expect(page.locator('.ontology-canvas-el')).toBeVisible({ timeout: 15000 });
  await page.locator('.ontology-stage-card').scrollIntoViewIfNeeded();

  const mobileOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(mobileOverflow).toBeLessThanOrEqual(0);
  await maybeCapture(page, 'gon-stock03-ontology-mobile-390.png');

  assertClean();
});

test('온톨로지 3D/4D(/ontology): prefers-reduced-motion 2.5D 폴백 드래그·휠 재그리기·우클릭 차단 검증', async ({
  page,
}) => {
  const assertClean = attachReadOnlyGuards(page);

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.addInitScript(() => {
    const origGetContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (
      this: HTMLCanvasElement,
      contextId: string,
      ...args: unknown[]
    ) {
      if (contextId === 'webgl' || contextId === 'webgl2' || contextId === 'experimental-webgl') {
        return null;
      }
      return origGetContext.apply(this, [contextId, ...args] as Parameters<typeof origGetContext>);
    } as typeof HTMLCanvasElement.prototype.getContext;
  });

  await page.setViewportSize({ width: 1440, height: 960 });
  await page.goto('/ontology');

  await expect(page.getByTestId('ontology-page')).toBeVisible();
  await expect(page.locator('[data-renderer="fallback-25d"]')).toBeVisible({ timeout: 15000 });
  const canvas = page.locator('[data-renderer="fallback-25d"] .ontology-canvas-el');
  await expect(canvas).toBeVisible();
  await canvas.scrollIntoViewIfNeeded();

  // 초기 1프레임 렌더 완료 대기 후 픽셀 스냅샷 확보
  const readCanvasDataUrl = () => canvas.evaluate(el => (el as HTMLCanvasElement).toDataURL());
  await page.evaluate(
    () =>
      new Promise<void>(resolve =>
        window.requestAnimationFrame(() => window.requestAnimationFrame(() => resolve())),
      ),
  );
  const beforeDrag = await readCanvasDataUrl();

  // reduced-motion 상태에서도 포인터 드래그 시 즉시 재그리기가 수행되어야 함
  const box = await canvas.boundingBox();
  expect(box).not.toBeNull();
  const cx = box!.x + box!.width * 0.5;
  const cy = box!.y + box!.height * 0.5;
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  await page.mouse.move(cx + 120, cy + 45, { steps: 6 });
  await page.mouse.up();

  await expect.poll(readCanvasDataUrl).not.toBe(beforeDrag);
  const afterDrag = await readCanvasDataUrl();

  // 네이티브 { passive: false } 휠 리스너로 페이지 스크롤 차단 + 즉시 줌 재그리기 검증
  const scrollYBefore = await page.evaluate(() => window.scrollY);
  await page.mouse.move(cx, cy);
  await page.mouse.wheel(0, -240);
  await expect.poll(readCanvasDataUrl).not.toBe(afterDrag);
  const scrollYAfter = await page.evaluate(() => window.scrollY);
  expect(scrollYAfter).toBe(scrollYBefore);

  // 우클릭 contextmenu 기본 메뉴 차단 검증
  const contextMenuPrevented = await canvas.evaluate(el => {
    const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 });
    el.dispatchEvent(ev);
    return ev.defaultPrevented;
  });
  expect(contextMenuPrevented).toBe(true);

  assertClean();
});
