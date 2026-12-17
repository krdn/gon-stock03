import { expect, test } from '@playwright/test';
import { snapshot } from '../snapshot';
import { DEFAULT_PAPER_AUTOPILOT_POLICY } from '../../shared/paper-autopilot';

test('상단바 사용 가이드 링크로 진입해 전 섹션 탐색 동안 POST/PUT/DELETE 0건·추가 fetch 0건·가로 오버플로 0px을 유지한다', async ({
  page,
}) => {
  const errors: string[] = [];
  const mutations: string[] = [];
  const extraFetches: string[] = [];

  page.on('pageerror', (err) => errors.push(err.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text());
  });
  page.on('request', (req) => {
    const url = new URL(req.url());
    if (req.method() !== 'GET' && req.method() !== 'HEAD') {
      mutations.push(`${req.method()} ${url.pathname}`);
    }
    if (url.pathname.startsWith('/api/') && url.pathname !== '/api/state') {
      extraFetches.push(`${req.method()} ${url.pathname}`);
    }
  });

  // 데스크톱 1440×900 진입
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/dashboard');
  const guideNavLink = page.locator('header.topbar').getByRole('link', { name: '사용 가이드', exact: true });
  await expect(guideNavLink).toBeVisible();
  await guideNavLink.click();

  await expect(page).toHaveURL(/\/guide$/);
  // `/dashboard` 초기 진입 시 발생한 읽기 요청(`/api/morning`)은 제외하고 `/guide` 자체 요청만 계측한다.
  extraFetches.length = 0;
  await expect(guideNavLink).toHaveAttribute('aria-current', 'page');
  await expect(page.locator('header.topbar')).toContainText('읽기 전용 · 실시간 상태');
  await expect(page.getByRole('heading', { name: '사용 가이드.', exact: true })).toBeVisible();

  // 6단계 흐름 버튼 전환
  const stepGroup = page.getByRole('group', { name: '운영 단계 선택' });
  await stepGroup.getByRole('button', { name: /STEP 4/ }).click();
  await expect(page.getByRole('heading', { name: 'Shadow 검증 후 KIS 모의 실행' })).toBeVisible();
  await stepGroup.getByRole('button', { name: /STEP 6/ }).click();
  await expect(page.getByRole('heading', { name: '장후 시세 동기화·매매일지 복기' })).toBeVisible();

  // 트러블슈팅 필터 & 검색
  await page.getByRole('group', { name: '트러블슈팅 분류 필터' }).getByRole('button', { name: '자율 모의매매' }).click();
  await page.getByPlaceholder(/증상·필드 검색/).fill('shadow');
  await expect(page.locator('.guide-ts-row')).toHaveCount(1);
  await page.getByRole('button', { name: '트러블슈팅 검색어 지우기' }).click();

  // 16개 화면 지도 필터 & 검색
  await page.getByRole('group', { name: '화면 그룹 필터' }).getByRole('button', { name: '운영' }).click();
  await page.getByPlaceholder(/화면명·경로·역할 검색/).fill('매매 설정');
  await expect(page.locator('.guide-screen-card')).toHaveCount(1);
  await expect(page.locator('.guide-screen-card')).toContainText('/settings/trading');
  await page.getByRole('button', { name: '화면 지도 검색어 지우기' }).click();
  await page.getByRole('group', { name: '화면 그룹 필터' }).getByRole('button', { name: '전체 (16)' }).click();
  await expect(page.locator('.guide-screen-card')).toHaveCount(16);

  // 데스크톱 가로 오버플로 0px
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);

  // 모바일 390×844 뷰포트에서도 상단 링크 가시 + 가로 오버플로 0px
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(guideNavLink).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);

  // 초소형 320×844 뷰포트 가로 오버플로 0px
  await page.setViewportSize({ width: 320, height: 844 });
  await expect(guideNavLink).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);

  expect(mutations).toEqual([]);
  expect(extraFetches).toEqual([]);
  expect(errors).toEqual([]);
});

test('GET /api/state 오류·미응답 시에도 정적 가이드 전체가 표시되고 배지가 녹색(ok)으로 오표시되지 않는다', async ({
  page,
}) => {
  await page.route('**/api/state', (route) => route.fulfill({ status: 500, json: { error: '일시 오류' } }));

  await page.goto('/guide');
  await expect(page.getByRole('heading', { name: 'GON Stock 한눈에 이해하기' })).toBeVisible();
  await expect(page.getByText(/아직 신뢰할 수 없어 실시간 배지를 미확인으로 표시합니다/)).toBeVisible();

  // 라이브 카드·게이트 중 어떤 항목도 tone-ok(정상 녹색)가 아니어야 한다
  await expect(page.locator('.guide-live-card.tone-ok')).toHaveCount(0);
  await expect(page.locator('.guide-gate-card.tone-ok')).toHaveCount(0);
  await expect(page.locator('.guide-live-grid')).toContainText('미확인');

  // 정적 콘텐츠(6단계 흐름도, 8중 게이트, 16개 화면 지도, 아키텍처 SVG)는 100% 정상 렌더링
  await expect(page.locator('.guide-flow-svg')).toBeVisible();
  await expect(page.locator('.guide-gate-card')).toHaveCount(8);
  await expect(page.locator('.guide-screen-card')).toHaveCount(16);
  await expect(page.locator('.guide-arch-svg')).toBeVisible();
});

test('모의 GET /api/state의 긴급정지·불명 주문·shadow·20만원 클램핑 상태가 배지와 자동 진단에 정확히 반영된다', async ({
  page,
}) => {
  const mocked = snapshot();
  mocked.risk = {
    maxOrder: 200_000,
    maxPosition: 4_000_000,
    dailyLoss: 1_000_000,
    halted: true,
  };
  mocked.paperRisk = {
    day: '20261204',
    baselineEquity: 10_000_000,
    unresolvedCount: 1,
    orders: null,
  };
  mocked.connection = {
    ...mocked.connection,
    configured: true,
    connected: false,
    injection: { phase: 'present', missing: [] },
  };
  mocked.autopilot = {
    revision: 3,
    armed: false,
    armedAt: null,
    phase: 'disarmed',
    wsMode: 'idle',
    haltReason: null,
    day: '2026-12-04',
    calendarFresh: true,
    calendarWarning: null,
    policy: {
      ...DEFAULT_PAPER_AUTOPILOT_POLICY,
      executionMode: 'shadow',
      maxOrderAmount: 1_000_000,
    },
    effectiveLimits: {
      maxOrderAmount: 200_000,
      maxPositionAmount: 2_500_000,
      dailyLossLimit: 300_000,
      minCashReservePct: 15,
      maxPositions: 5,
      ledgerOrderCount: 0,
      ledgerBuyAllowed: true,
      ledgerProtectiveExitSlotsRemaining: 1000,
    },
    lossLatch: {
      day: '2026-12-04',
      baselineEquity: 10_000_000,
      currentEquity: null,
      drawdown: null,
      dailyLossLimit: 300_000,
      locked: false,
    },
    session: {
      hasKisCredentials: true,
      hasHtsId: true,
      wsOwned: false,
      socketOwner: null,
      subscribedCodes: [],
      reconciledAt: null,
      lastDefensePollAt: null,
    },
    signalBook: null,
    positions: [],
    dailyClose: null,
    events: [],
    message: '비활성 대기 상태',
  };

  await page.route('**/api/state', (route) => route.fulfill({ json: mocked }));
  await page.goto('/guide');

  const liveBoard = page.locator('#guide-live');
  await expect(liveBoard).toContainText('정지 켜짐');
  await expect(liveBoard).toContainText('1건');
  await expect(liveBoard).toContainText('SHADOW');
  await expect(liveBoard).toContainText('200,000원');

  const blockers = page.getByLabel('현재 주문 차단 조건 자동 진단');
  await expect(blockers).toContainText('전역 긴급정지가 켜져 있습니다');
  await expect(blockers).toContainText('미해결(불명·전송 중) KIS 주문 1건');
  await expect(blockers).toContainText('자율 모의매매가 Shadow(가상 신호 기록) 모드입니다');
  await expect(blockers).toContainText('공통 1회 주문 한도(200,000원)가 자율 정책(1,000,000원)보다 낮습니다');
});

test('/guide 내부 바로가기 링크(/settings, /risk, /paper, /settings/trading, /strategies)와 /design 직접 라우트가 정상 이동한다', async ({
  page,
}) => {
  await page.goto('/guide');

  // 전 화면 공통 상단바 '화면 설계' 단축 버튼은 제거되었고, /guide 링크·/design 직접 라우트는 정상 유지된다.
  await expect(page.locator('.title-actions a.design-shortcut')).toHaveCount(0);
  await expect(page.locator('.topbar a.guide-nav-link')).toHaveAttribute('href', '/guide');
  await page.goto('/design');
  await expect(page).toHaveURL(/\/design$/);
  await expect(page.getByRole('heading', { name: '화면을 찾을 수 없습니다' })).toHaveCount(0);

  const targets = [
    { name: '연결·설정 열기', url: /\/settings$/ },
    { name: '위험관리 열기', url: /\/risk$/ },
    { name: 'KIS 모의 매매 열기', url: /\/paper$/ },
    { name: '매매 설정 열기', url: /\/settings\/trading(?:\/general)?$/ },
    { name: '전략 스튜디오 열기', url: /\/strategies$/ },
  ] as const;

  for (const target of targets) {
    await page.goto('/guide');
    await page.locator('#guide-screens').getByRole('link', { name: target.name, exact: true }).click();
    await expect(page).toHaveURL(target.url);
  }
});

test('[R2 Major 1·2] ledgerBuyAllowed=false 및 lossLatch.locked=true 상태에서 거짓 녹색 배너 없이 일치하는 차단 톤을 렌더링한다', async ({
  page,
}) => {
  const nowIso = new Date().toISOString();
  const base = snapshot();
  base.risk = { maxOrder: 1_000_000, maxPosition: 4_000_000, dailyLoss: 1_000_000, halted: false };
  base.connection = {
    ...base.connection,
    configured: true,
    connected: true,
    injection: { phase: 'present', missing: [] },
    status: { ...base.connection.status, phase: 'ready', complete: true, observedAt: nowIso, lastSuccessAt: nowIso },
  };
  base.paperRisk = { day: '20261204', baselineEquity: 10_000_000, unresolvedCount: 0, orders: null };
  base.realtime = {
    phase: 'ready',
    required: true,
    ordersAllowed: true,
    message: '실시간 대조 완료',
    code: '005930',
    lastQuoteAt: nowIso,
    lastNoticeAt: null,
    reconciledAt: nowIso,
    price: 75_000,
    fresh: true,
  };

  // 1) baselineUnverified 등으로 ledgerBuyAllowed=false인 경우
  const buyBlockedSnap = structuredClone(base);
  buyBlockedSnap.autopilot = {
    revision: 4,
    armed: true,
    armedAt: nowIso,
    phase: 'live_ws',
    wsMode: 'live_ws',
    haltReason: null,
    day: '2026-12-04',
    calendarFresh: true,
    calendarWarning: null,
    policy: { ...DEFAULT_PAPER_AUTOPILOT_POLICY, executionMode: 'live_paper', maxOrderAmount: 1_000_000 },
    effectiveLimits: {
      maxOrderAmount: 1_000_000,
      maxPositionAmount: 2_500_000,
      dailyLossLimit: 300_000,
      minCashReservePct: 15,
      maxPositions: 5,
      ledgerOrderCount: 5,
      ledgerBuyAllowed: false,
      ledgerProtectiveExitSlotsRemaining: 995,
    },
    lossLatch: {
      day: '2026-12-04',
      baselineEquity: 10_000_000,
      currentEquity: 10_000_000,
      drawdown: 0,
      dailyLossLimit: 300_000,
      locked: false,
    },
    session: {
      hasKisCredentials: true,
      hasHtsId: true,
      wsOwned: true,
      socketOwner: 'autopilot',
      subscribedCodes: ['005930'],
      reconciledAt: nowIso,
      lastDefensePollAt: null,
    },
    signalBook: null,
    positions: [],
    dailyClose: null,
    events: [],
    message: 'baselineUnverified: 개장 기준자산 미검증으로 보호매도만 허용합니다.',
  };

  await page.route('**/api/state', (route) => route.fulfill({ json: buyBlockedSnap }));
  await page.goto('/guide');

  await expect(page.getByText('사전 차단 조건이 감지되지 않았습니다')).toHaveCount(0);
  await expect(page.getByLabel('현재 주문 차단 조건 자동 진단')).toContainText('baselineUnverified');
  await expect(page.locator('.guide-live-card').filter({ hasText: '자율 모의매매' })).toHaveClass(/tone-warn/);
  await expect(page.locator('.guide-gate-card').filter({ hasText: 'GATE 4' })).toHaveClass(/tone-warn/);

  // 2) lossLatch.locked=true인 경우
  const lossLockedSnap = structuredClone(buyBlockedSnap);
  lossLockedSnap.autopilot = {
    ...buyBlockedSnap.autopilot,
    lossLatch: { ...buyBlockedSnap.autopilot.lossLatch, locked: true, drawdown: 350_000 },
  };
  await page.unroute('**/api/state');
  await page.route('**/api/state', (route) => route.fulfill({ json: lossLockedSnap }));
  await page.goto('/guide');

  await expect(page.getByText('사전 차단 조건이 감지되지 않았습니다')).toHaveCount(0);
  await expect(page.getByLabel('현재 주문 차단 조건 자동 진단')).toContainText('일일 손실 래치가 잠겼습니다');
  await expect(page.locator('.guide-live-card').filter({ hasText: '자율 모의매매' })).toHaveClass(/tone-danger/);
});

test('[R2 Minor 4] /dashboard와 /guide 모바일(390×844 · 320×568)에서 상단바 환경 배지가 잘리지 않고 오버플로 0px을 유지한다', async ({
  page,
}) => {
  for (const viewport of [
    { width: 390, height: 844 },
    { width: 320, height: 568 },
  ]) {
    await page.setViewportSize(viewport);
    for (const target of [
      { path: '/dashboard', badgeText: 'DEMO / KIS 모의 · 계좌 요약' },
      { path: '/guide', badgeText: '읽기 전용 · 실시간 상태' },
    ]) {
      await page.goto(target.path);
      const guideLink = page.locator('header.topbar').getByRole('link', { name: '사용 가이드', exact: true });
      await expect(guideLink).toBeVisible();

      const badge = page.locator('header.topbar .top-actions > .badge');
      await expect(badge).toContainText(target.badgeText);

      // 환경 배지에 guide.css 강제 말줄임(text-overflow: ellipsis / max-width 축소)이 적용되지 않아야 한다
      const badgeMetrics = await badge.evaluate((el) => {
        const style = getComputedStyle(el);
        return {
          textOverflow: style.textOverflow,
          overflowX: style.overflowX,
          clipped: el.scrollWidth > el.clientWidth + 1,
        };
      });
      expect(badgeMetrics.clipped, `${target.path} @ ${viewport.width}px badge clipped`).toBe(false);
      expect(badgeMetrics.textOverflow, `${target.path} @ ${viewport.width}px textOverflow`).not.toBe('ellipsis');

      const noHorizontalOverflow = await page.evaluate(
        () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
      );
      expect(noHorizontalOverflow, `${target.path} @ ${viewport.width}px horizontal overflow`).toBe(true);
    }
  }
});
