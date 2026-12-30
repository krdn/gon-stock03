import path from 'node:path';
import { expect, test, type APIResponse, type Page, type Route } from '@playwright/test';

const CAPTURE_DIR = process.env.STRATEGY_LENS_CAPTURE_DIR?.trim() || '';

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

const PINNED_KRX_DAY = '2026-12-24';

const TEARDOWN_ROUTE_ERROR_PATTERN =
  /Response has been disposed|Target page, context or browser has been closed|Target .*closed|has been closed|Request context disposed/i;

const DISPOSED_ROUTE_ERROR_PATTERN = /Route is already handled|ERR_ABORTED|aborted|Test ended/i;

/** teardown 중 페이지·컨텍스트·응답 종료 경합으로 발생하는 Playwright 라우트 오류인지 판별한다. */
function isTeardownRouteError(error: unknown, disposed = false): boolean {
  const message = error instanceof Error ? error.message : String(error);
  if (TEARDOWN_ROUTE_ERROR_PATTERN.test(message)) {
    return true;
  }
  return disposed && DISPOSED_ROUTE_ERROR_PATTERN.test(message);
}

const activeRouteCleanups = new WeakMap<Page, Array<() => Promise<void>>>();

test.afterEach(async ({ page }) => {
  const cleanups = activeRouteCleanups.get(page);
  if (!cleanups || cleanups.length === 0) return;
  activeRouteCleanups.delete(page);
  let firstError: unknown;
  for (const cleanup of cleanups) {
    try {
      await cleanup();
    } catch (error) {
      firstError ??= error;
    }
  }
  if (firstError !== undefined) throw firstError;
});

/**
 * M3: 브라우저 시계 및 `GET /api/state` 평면 스냅샷의 기준일자(`updatedAt`·`autopilot.day` 등)를
 * 결정적 KRX 거래일로 고정해 거래일·연도 롤오버 플레이크를 제거한다.
 * - `GET /api/state`는 `{ state }` 래퍼가 없는 평면 `StateSnapshot`이며,
 *   `buildStrategyLensGraph`는 `autopilot?.day ?? toKstIsoDay(state.updatedAt)` 순으로 타임라인 기준일을 해석한다.
 * - `status.observedAt`·`status.lastSuccessAt`는 `App.tsx`의 HTTP `Date` 헤더 기반 단조 시계 검증을 위해 원본을 보존한다.
 * - 테스트 종료 시 활성 `/api/state` 라우트를 명시 해제하고 teardown 경합 오류만 제한적으로 무시(fail-closed)한다.
 */
async function pinStrategyLensClockAndState(
  page: Page,
  options?: { isoDay?: string; timestamp?: string },
) {
  const isoDay = options?.isoDay ?? PINNED_KRX_DAY;
  const compactDay = isoDay.replaceAll('-', '');
  const timestamp = options?.timestamp ?? `${isoDay}T06:00:00.000Z`;
  let pinnedResponses = 0;
  let disposed = false;
  const inFlight = new Set<Promise<void>>();

  const isClosing = () => disposed || page.isClosed();
  const markDisposed = () => {
    disposed = true;
  };
  const abortIfOpen = async (route: Route, response?: APIResponse) => {
    if (page.isClosed()) return;
    if (response) {
      await response.dispose().catch(() => {});
    }
    await route.abort().catch(() => {});
  };

  await page.clock.setFixedTime(new Date(timestamp));

  const stateRouteHandler = (route: Route) => {
    let tracked!: Promise<void>;
    tracked = (async () => {
      if (isClosing()) {
        await abortIfOpen(route);
        return;
      }
      try {
        const response = await route.fetch();
        if (isClosing()) {
          await abortIfOpen(route, response);
          return;
        }
        if (!response.ok()) {
          await route.fulfill({ response });
          return;
        }
        const body = await response.json();
        if (isClosing()) {
          await abortIfOpen(route, response);
          return;
        }
        let isFlatPinned = false;
        if (body && typeof body === 'object') {
          const hasFlatUpdatedAt = typeof body.updatedAt === 'string';
          const hasAutopilotDay =
            Boolean(body.autopilot) &&
            typeof body.autopilot === 'object' &&
            typeof body.autopilot.day === 'string';

          body.updatedAt = timestamp;
          if (body.paperRisk && typeof body.paperRisk === 'object') {
            body.paperRisk.day = compactDay;
          }
          if (body.autopilot && typeof body.autopilot === 'object') {
            body.autopilot.day = isoDay;
            body.autopilot.calendarFresh = true;
            body.autopilot.calendarWarning = null;
            if (body.autopilot.lossLatch && typeof body.autopilot.lossLatch === 'object') {
              body.autopilot.lossLatch.day = isoDay;
            }
            if (body.autopilot.signalBook && typeof body.autopilot.signalBook === 'object') {
              body.autopilot.signalBook.day = isoDay;
            }
          }
          isFlatPinned = hasFlatUpdatedAt && hasAutopilotDay;
        }
        await route.fulfill({ response, json: body });
        if (isFlatPinned) {
          pinnedResponses += 1;
        }
      } catch (error) {
        if (page.isClosed() || isTeardownRouteError(error, disposed)) {
          await abortIfOpen(route);
          return;
        }
        throw error;
      }
    })().finally(() => {
      inFlight.delete(tracked);
    });
    inFlight.add(tracked);
    return tracked;
  };

  page.on('close', markDisposed);
  try {
    await page.route('**/api/state', stateRouteHandler);
  } catch (error) {
    page.off('close', markDisposed);
    throw error;
  }

  const cleanup = async () => {
    disposed = true;
    page.off('close', markDisposed);
    if (!page.isClosed()) {
      await page.unroute('**/api/state', stateRouteHandler).catch(error => {
        if (!isTeardownRouteError(error, true)) throw error;
      });
    }
    if (inFlight.size > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.allSettled([...inFlight]),
          new Promise<void>(resolve => {
            timer = setTimeout(resolve, 1000);
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    }
  };

  const pageCleanups = activeRouteCleanups.get(page) ?? [];
  pageCleanups.push(cleanup);
  activeRouteCleanups.set(page, pageCleanups);

  return () => {
    expect(pinnedResponses).toBeGreaterThan(0);
  };
}

function attachStrategyLensGuards(page: Page) {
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

test('전략 렌즈(/ontology): 5층 기본·클러스터 펼침·관통 경로·미제공 4건·프레젠테이션 마스킹·스튜디오 열기', async ({
  page,
}) => {
  const assertClean = attachStrategyLensGuards(page);

  await page.setViewportSize({ width: 1440, height: 960 });
  await page.goto('/ontology');

  await expect(page.getByTestId('ontology-page')).toBeVisible();
  await expect(page.locator('.ontology-canvas-el')).toBeVisible({ timeout: 15000 });

  // 시스템 → 전략 렌즈 전환 + 1440px 가로 넘침 0px 검증
  await page.getByTestId('ontology-lens-strategy').click();
  await expect(page.getByTestId('ontology-lens-strategy')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('ontology-strategy-catalog-pill')).toContainText('카탈로그 20종 · 프리셋 5종');

  const desktopOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(desktopOverflow).toBeLessThanOrEqual(0);

  await page.locator('.ontology-stage-card').scrollIntoViewIfNeeded();
  await maybeCapture(page, 'strategy-lens-5deck.png');

  // 기본 접힘 상태 확인 후 저장 사용자 전략 클러스터 펼침 + 전략 선택
  const userClusterToggle = page.getByTestId('ontology-cluster-toggle-user');
  await expect(userClusterToggle).toHaveAttribute('aria-pressed', 'false');
  await userClusterToggle.click();
  await expect(userClusterToggle).toHaveAttribute('aria-pressed', 'true');

  await page.getByTestId('ontology-node-btn-sl-user-0').click();
  const inspector = page.getByTestId('ontology-inspector');
  await expect(inspector).toContainText('추세를 따라가는 5·20');
  await expect(page.getByTestId('ontology-strategy-live-badges')).toContainText('환경 demo');
  await expect(page.getByTestId('ontology-strategy-through-path')).toContainText('L1');
  await expect(page.getByTestId('ontology-strategy-through-path')).toContainText('L5');
  await expect(page.getByTestId('ontology-unavailable-badges')).toContainText('전략별 보유·손익');
  await expect(page.getByTestId('ontology-unavailable-badges')).toContainText('미제공');
  await maybeCapture(page, 'strategy-lens-focus-path.png');

  // 프레젠테이션 모드 ON: 전략명·ID·파라미터·유니버스·금액·집계 건수·계약 배지·환경 전수 마스킹 (M2)
  await page.getByTestId('ontology-presentation-toggle').click();
  await expect(inspector).toContainText('전략 #');
  await expect(inspector).not.toContainText('추세를 따라가는');
  await expect(inspector).not.toContainText('ma-01');
  await expect(page.getByTestId('ontology-strategy-user-count-pill')).toContainText('저장 전략 ••/•• (실가동 ••)');
  await expect(page.getByTestId('ontology-strategy-live-badges')).toContainText('환경 비공개');
  await expect(page.getByTestId('ontology-strategy-live-badges')).toContainText('계약 상태 비공개');
  await expect(page.getByTestId('ontology-strategy-live-badges')).not.toContainText('환경 demo');
  await expect(page.getByTestId('ontology-strategy-live-badges')).not.toContainText('환경 kis-paper');
  await expect(page.getByTestId('ontology-node-btn-sl-l1-single-code')).toContainText('등록 ••종목');
  await expect(page.getByTestId('ontology-node-btn-sl-l1-signalbook-pool')).toContainText('구독 ••/••');
  await expect(page.getByTestId('ontology-node-btn-sl-l5-demo-sim')).toContainText('DEMO 주문 ••건');
  await expect(page.getByTestId('ontology-node-btn-sl-l5-strategy-contract')).toContainText('계약 상태 비공개');
  await expect(page.getByTestId('ontology-strategy-params')).toContainText('•••');
  await expect(page.getByTestId('ontology-strategy-universe')).not.toContainText('069500');
  await expect(page.getByTestId('ontology-live-equity')).toContainText('••••');

  // 프레젠테이션 모드 해제 후 '전략 스튜디오에서 열기' 링크 이동 확인
  await page.getByTestId('ontology-presentation-toggle').click();
  await page.getByTestId('ontology-strategy-open-studio').click();
  await expect(page).toHaveURL(/\/strategies\?tab=operations/);

  assertClean();
});

test('전략 렌즈(/ontology): 4D 최근 5거래일 신호 타임라인(결정적 시계)·직교 CAD 층간 분해·전체화면 복귀', async ({
  page,
}) => {
  const assertClean = attachStrategyLensGuards(page);

  // M3: 브라우저 시계 및 /api/state 기준일자(updatedAt·autopilot.day)를 결정적 KRX 거래일(2026-12-24 15:00 KST)로 고정해 롤오버 플레이크 제거
  const assertPinned = await pinStrategyLensClockAndState(page);

  await page.setViewportSize({ width: 1440, height: 960 });
  await page.goto('/ontology?lens=strategy');

  await expect(page.getByTestId('ontology-page')).toBeVisible();
  await expect(page.locator('.ontology-canvas-el')).toBeVisible({ timeout: 15000 });
  await expect(page.getByTestId('ontology-lens-strategy')).toHaveAttribute('aria-selected', 'true');

  // 4D 최근 5거래일 신호 타임라인 스크러버 전환 + 결정적 5개 KRX 거래일 슬롯(12-18 ~ 12-24) 확인
  await page.getByTestId('ontology-strategy-mode-timeline').click();
  const timelinePanel = page.getByTestId('ontology-strategy-timeline-panel');
  await expect(timelinePanel).toBeVisible();
  await expect(page.getByTestId('ontology-timeline-day-0')).toContainText('12-18');
  await expect(page.getByTestId('ontology-timeline-day-4')).toContainText('12-24');
  await expect(page.getByTestId('ontology-strategy-timeline-date')).toContainText('2026-12-24 KRX');
  await expect(page.getByTestId('ontology-timeline-empty-slot')).toContainText('빈 칸');

  await page.getByTestId('ontology-timeline-day-2').click();
  await expect(page.getByTestId('ontology-strategy-timeline-slider')).toHaveValue('2');
  await expect(page.getByTestId('ontology-strategy-timeline-date')).toContainText('2026-12-22 KRX');
  await page.locator('.ontology-4d-deck').scrollIntoViewIfNeeded();
  await maybeCapture(page, 'strategy-lens-4d-timeline.png');

  // 라이브 모드 복귀 + 단일 규칙 클러스터 펼침 + 직교 CAD + 층간 분해 1.9x 캡처
  await page.getByTestId('ontology-strategy-mode-live').click();
  await page.getByTestId('ontology-cluster-toggle-single').click();
  await page.getByTestId('ontology-node-btn-sl-single-ma_crossover').click();
  await page.getByTestId('ontology-camera-toggle').click();
  await expect(page.getByTestId('ontology-camera-toggle')).toContainText('직교 CAD');
  await page.getByTestId('ontology-explode-slider').fill('1.9');
  await expect(page.getByTestId('ontology-explode-value')).toHaveText('1.9x');
  await page.locator('.ontology-stage-card').scrollIntoViewIfNeeded();
  await maybeCapture(page, 'strategy-lens-exploded-cad.png');

  // 전체화면 브리핑 + Escape 복귀
  await page.getByTestId('ontology-fullscreen-toggle').click();
  await expect(page.getByTestId('ontology-page')).toHaveClass(/is-fullscreen/);
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('ontology-page')).not.toHaveClass(/is-fullscreen/);

  assertPinned();
  assertClean();
});

test('전략 렌즈(/ontology): 연말·연초 롤오버(2027-01-04) KRX 휴장일 제외 5거래일 타임라인 결정성 검증', async ({
  page,
}) => {
  const assertClean = attachStrategyLensGuards(page);
  const assertPinned = await pinStrategyLensClockAndState(page, { isoDay: '2027-01-04' });

  await page.setViewportSize({ width: 1440, height: 960 });
  await page.goto('/ontology?lens=strategy');

  await expect(page.getByTestId('ontology-page')).toBeVisible();
  await expect(page.locator('.ontology-canvas-el')).toBeVisible({ timeout: 15000 });

  // 2026-12-25(성탄절)·12-31(연말휴장)·2027-01-01(신정)·주말을 건너뛴 5거래일(12-24 ~ 01-04) 검증
  await page.getByTestId('ontology-strategy-mode-timeline').click();
  await expect(page.getByTestId('ontology-strategy-timeline-panel')).toBeVisible();
  await expect(page.getByTestId('ontology-timeline-day-0')).toContainText('12-24');
  await expect(page.getByTestId('ontology-timeline-day-1')).toContainText('12-28');
  await expect(page.getByTestId('ontology-timeline-day-2')).toContainText('12-29');
  await expect(page.getByTestId('ontology-timeline-day-3')).toContainText('12-30');
  await expect(page.getByTestId('ontology-timeline-day-4')).toContainText('01-04');
  await expect(page.getByTestId('ontology-strategy-timeline-date')).toContainText('2027-01-04 KRX');

  assertPinned();
  assertClean();
});

test('전략 렌즈(/ontology): 전략 탐색 필터·Micro 2D SVG 정밀 회로도 전환 및 프레젠테이션 마스킹 검증', async ({
  page,
}) => {
  const assertClean = attachStrategyLensGuards(page);
  const assertPinned = await pinStrategyLensClockAndState(page);

  await page.setViewportSize({ width: 1440, height: 960 });
  await page.goto('/ontology?lens=strategy');

  await expect(page.getByTestId('ontology-page')).toBeVisible();
  await expect(page.locator('.ontology-canvas-el')).toBeVisible({ timeout: 15000 });

  // 전략 스튜디오 탐색 필터 (6계통 선택 → 자동 펼침 + 호환성 필터)
  await page.getByTestId('ontology-filter-cluster').selectOption('user');
  await expect(page.getByTestId('ontology-node-btn-sl-user-0')).toBeVisible();
  await page.getByTestId('ontology-filter-compat').selectOption('demo');
  await expect(page.getByTestId('ontology-node-btn-sl-user-0')).toBeVisible();
  await page.getByTestId('ontology-node-btn-sl-user-0').click();

  // 원클릭 Micro 2D SVG 정밀 회로도 전환 + L1~L5 & Plane L 영구 잠금 검증
  await page.getByTestId('ontology-lod-2d-toggle').click();
  await expect(page.getByTestId('ontology-lod-2d-toggle')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('ontology-lod-indicator')).toContainText('LOD · Micro 2D');
  const microSvg = page.getByTestId('ontology-micro-2d-svg');
  await expect(microSvg).toBeVisible();
  await expect(microSvg).toContainText('L1 시장데이터·유니버스');
  await expect(microSvg).toContainText('L3 전략 코어·파라미터');
  await expect(microSvg).toContainText('Plane L 실거래');
  await expect(microSvg).toContainText('추세를 따라가는');
  await expect(page.getByTestId('ontology-micro-day-0')).toContainText('12-18');
  await expect(page.getByTestId('ontology-micro-day-4')).toContainText('12-24');
  await expect(microSvg).toContainText('KRX 타임라인 · 2026-12-24');

  const desktopOverflow2d = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(desktopOverflow2d).toBeLessThanOrEqual(0);
  await maybeCapture(page, 'strategy-lens-micro-2d-circuit.png');

  // 프레젠테이션 모드 ON: 2D SVG 회로도 및 검색 필터 전수 마스킹 검증
  await page.getByTestId('ontology-search-input').fill('추세를 따라가는');
  await page.getByTestId('ontology-presentation-toggle').click();
  await expect(page.getByTestId('ontology-search-input')).toHaveValue('');
  await expect(microSvg).toContainText('전략 #');
  await expect(microSvg).not.toContainText('추세를 따라가는');
  await expect(microSvg).not.toContainText('069500');
  await expect(microSvg).toContainText('•••');

  // 모바일 390px 및 320px에서도 2D SVG 정밀 회로도 가로 넘침 0px 검증
  await page.setViewportSize({ width: 390, height: 844 });
  const overflow390 = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow390).toBeLessThanOrEqual(0);

  await page.setViewportSize({ width: 320, height: 740 });
  const overflow320 = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow320).toBeLessThanOrEqual(0);

  // 3D 디오라마 복귀 확인
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.getByTestId('ontology-micro-back-3d').click();
  await expect(page.locator('.ontology-canvas-el')).toBeVisible({ timeout: 15000 });

  assertPinned();
  assertClean();
});

test('전략 렌즈(/ontology): 모바일 390px 및 320px 뷰포트 가로 넘침 0px 검증', async ({ page }) => {
  const assertClean = attachStrategyLensGuards(page);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/ontology?lens=strategy');

  await expect(page.getByTestId('ontology-page')).toBeVisible();
  await expect(page.locator('.ontology-canvas-el')).toBeVisible({ timeout: 15000 });
  await expect(page.getByTestId('ontology-lens-strategy')).toHaveAttribute('aria-selected', 'true');
  await page.locator('.ontology-stage-card').scrollIntoViewIfNeeded();

  const overflow390 = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow390).toBeLessThanOrEqual(0);
  await maybeCapture(page, 'strategy-lens-mobile-390.png');

  // 320px 초소형 모바일 가로 넘침 0px 확인
  await page.setViewportSize({ width: 320, height: 740 });
  const overflow320 = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow320).toBeLessThanOrEqual(0);

  assertClean();
});

test('전략 렌즈(/ontology): prefers-reduced-motion 2.5D 폴백 클러스터 펼침·비노드 드래그·양방향 휠 차단 검증', async ({
  page,
}) => {
  const assertClean = attachStrategyLensGuards(page);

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
  await page.goto('/ontology?lens=strategy');

  await expect(page.getByTestId('ontology-page')).toBeVisible();
  await expect(page.locator('[data-renderer="fallback-25d"]')).toBeVisible({ timeout: 15000 });

  // 2.5D 폴백 상태에서 클러스터 펼침 + 2D 정밀 회로도 전환 호환성 확인
  await page.getByTestId('ontology-cluster-toggle-preset').click();
  await expect(page.getByTestId('ontology-node-btn-sl-preset-preset-stable-kodex200-ma')).toBeVisible();
  await page.getByTestId('ontology-lod-2d-toggle').click();
  await expect(page.getByTestId('ontology-micro-2d-svg')).toBeVisible();
  await page.getByTestId('ontology-micro-back-3d').click();
  await expect(page.locator('[data-renderer="fallback-25d"]')).toBeVisible();

  const canvas = page.locator('[data-renderer="fallback-25d"] .ontology-canvas-el');
  await canvas.scrollIntoViewIfNeeded();
  const readCanvasDataUrl = () => canvas.evaluate(el => (el as HTMLCanvasElement).toDataURL());

  // PM-12: 비노드 좌표(좌상단 여백)로 이동 후 기준 스냅샷 채취 → 순수 드래그 재그리기 단언
  const box = await canvas.boundingBox();
  expect(box).not.toBeNull();
  const dragX = box!.x + box!.width * 0.14;
  const dragY = box!.y + box!.height * 0.16;
  await page.mouse.move(dragX, dragY);
  await page.evaluate(
    () =>
      new Promise<void>(resolve =>
        window.requestAnimationFrame(() => window.requestAnimationFrame(() => resolve())),
      ),
  );
  const beforeDrag = await readCanvasDataUrl();

  await page.mouse.down();
  await page.mouse.move(dragX + 130, dragY + 50, { steps: 6 });
  await page.mouse.up();
  await expect.poll(readCanvasDataUrl).not.toBe(beforeDrag);
  const afterDrag = await readCanvasDataUrl();

  // PM-12: 스크롤 가능 위치에서 양방향 휠 defaultPrevented 및 페이지 스크롤 불변 직접 검증
  await page.evaluate(() => window.scrollTo(0, 120));
  const scrollYBefore = await page.evaluate(() => window.scrollY);
  const boxAfterScroll = await canvas.boundingBox();
  expect(boxAfterScroll).not.toBeNull();
  const wheelX = boxAfterScroll!.x + boxAfterScroll!.width * 0.14;
  const wheelY = boxAfterScroll!.y + boxAfterScroll!.height * 0.35;
  await page.mouse.move(wheelX, wheelY);
  await page.mouse.wheel(0, -220);
  await expect.poll(readCanvasDataUrl).not.toBe(afterDrag);
  const scrollYAfterUp = await page.evaluate(() => window.scrollY);
  expect(scrollYAfterUp).toBe(scrollYBefore);

  const wheelPreventedBoth = await canvas.evaluate(el => {
    const up = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -120 });
    const down = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 120 });
    el.dispatchEvent(up);
    el.dispatchEvent(down);
    return up.defaultPrevented && down.defaultPrevented;
  });
  expect(wheelPreventedBoth).toBe(true);

  const contextMenuPrevented = await canvas.evaluate(el => {
    const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 });
    el.dispatchEvent(ev);
    return ev.defaultPrevented;
  });
  expect(contextMenuPrevented).toBe(true);

  assertClean();
});
