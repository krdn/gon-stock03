import { test, expect } from '@playwright/test';
import { DEFAULT_PAPER_AUTOPILOT_POLICY } from '../../shared/paper-autopilot';
import { snapshot } from '../snapshot';

function dashboardState() {
  const state = snapshot(); const at = state.status.lastSuccessAt!;
  state.cash = 1000; state.positions = [{ code: '005930', qty: 2, average: 100 }]; state.instruments[0].price = 150;
  state.connection = { ...state.connection, configured: true, connected: true, balance: { cash: 2000, totalEquity: 9999, positions: [{ code: '005930', name: '삼성전자', qty: 3, average: 100, price: 200 }] }, status: { ...state.connection.status, phase: 'ready', complete: true, observedAt: at, lastSuccessAt: at, pages: 1 } };
  state.paperRisk = { day: '20261116', baselineEquity: null, unresolvedCount: 1, orders: { observedAt: at, rows: [{ code: '005930', side: 'buy', price: 200, remaining: 2, cancelled: false }, { code: '005930', side: 'sell', price: 200, remaining: 1, cancelled: true }] } };
  state.events = [{ id: 'risk', time: at, title: '위험 경고', detail: '한도를 확인하세요', level: 'warning', read: false, target: 'risk', environment: 'shared' }];
  return state;
}

test('dashboard separates account arithmetic, reservations, pending orders and cause links without mutations', async ({ page }) => {
  const state = dashboardState(); const posts: string[] = [];
  page.on('request', r => { if (r.method() === 'POST') posts.push(r.url()); });
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.goto('/dashboard');

  // 기본 주 환경은 KIS 모의 히어로, DEMO는 금액 미노출 저채도 1줄 보조 스트립
  const kis = page.getByRole('region', { name: 'KIS 계좌 요약' });
  const demo = page.getByRole('region', { name: 'DEMO 계좌 요약' });
  await expect(kis).toContainText('2,600원');
  await expect(kis).toContainText('+300원');
  await expect(kis).not.toContainText('9,999원');
  await expect(kis).toContainText('미체결 1건');
  await expect(kis).toContainText('불명·전송 중 1건');
  await expect(demo).toContainText('[DEMO 합성]');
  await expect(demo).not.toContainText('1,300원');
  await expect(demo).not.toContainText('0원');
  await expect(page.getByRole('link', { name: 'DEMO 주문 확인', exact: true })).toHaveAttribute('href', '/orders?view=demo');
  await expect(page.getByRole('link', { name: 'KIS 주문 대조', exact: true })).toHaveAttribute('href', '/paper');

  // DEMO 전환 시 DEMO 합성 배지 고정 + 산식/예약 문구 확인 + KIS 안전 스트립 대칭 유지(금액 미노출 + KST 시각·/settings 근거)
  await page.getByRole('button', { name: 'DEMO로 전환', exact: true }).click();
  await expect(demo).toContainText('DEMO 합성');
  await expect(demo).toContainText('1,300원');
  await expect(demo).toContainText('+100원');
  await expect(demo).toContainText('예약액은 현금에서 아직 차감되지 않음');
  await expect(kis).toContainText('[KIS 모의]');
  await expect(kis).toContainText('불명·전송 중 1건');
  await expect(kis).toContainText('주문 대조 필요');
  await expect(kis).toContainText('잔고 최종 전체 성공');
  await expect(kis).toContainText('주문 최종 전체 성공');
  await expect(kis.getByRole('link', { name: 'KIS 연결 설정', exact: true })).toHaveAttribute('href', '/settings');
  await expect(kis).not.toContainText('2,600원');
  await expect(kis).not.toContainText('9,999원');
  await expect(kis).not.toContainText(/\d[\d,]*원/);

  // M1: DEMO 전환 후 새로고침 시 localStorage 영속 없이 항상 KIS 모의 기본 복귀
  await page.reload();
  await expect(kis).toContainText('2,600원');
  await expect(demo).toContainText('[DEMO 합성]');

  await page.getByRole('link', { name: '위험 경고 · 원인 화면' }).click();
  await expect(page).toHaveURL(/\/risk/);
  expect(posts).toEqual([]);
});

test('dashboard shows disconnected and failed account without inventing zero balances or promoting DEMO', async ({ page }) => {
  const state = snapshot(); await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.goto('/dashboard');
  const kis = page.getByRole('region', { name: 'KIS 계좌 요약' });
  const demo = page.getByRole('region', { name: 'DEMO 계좌 요약' });
  // KIS 단절 시 DEMO 자동 승격 절대 금지: KIS가 히어로 유지, 잔고 미확인 + /settings 링크 표기
  await expect(kis).toContainText('잔고 미확인');
  await expect(kis).toContainText('미연결');
  await expect(kis).not.toContainText('0원');
  await expect(kis).toContainText('미체결 미확인');
  await expect(kis.getByRole('link', { name: 'KIS 연결 점검' })).toHaveAttribute('href', '/settings');
  await expect(demo).toContainText('[DEMO 합성]');

  state.connection.status.phase = 'error'; state.connection.status.error = '잔고 조회 실패'; state.revision++;
  await page.reload();
  await expect(kis).toContainText('잔고 조회 실패');
  await expect(kis).not.toContainText('0원');
  await expect(demo).toContainText('[DEMO 합성]');
});

test('dashboard preserves previous balance on partial failure and marks stale orders and halt', async ({ page }) => {
  const state = dashboardState(); state.connection.status.phase = 'partial'; state.connection.status.complete = false;
  state.connection.status.error = '2페이지 조회 실패'; state.risk.halted = true;
  state.paperRisk!.orders!.observedAt = new Date(Date.now() - 61000).toISOString();
  await page.route('**/api/state', route => route.fulfill({ json: state })); await page.goto('/dashboard');
  const kis = page.getByRole('region', { name: 'KIS 계좌 요약' });
  await expect(kis).toContainText('2,600원'); await expect(kis).toContainText('이전 전체 성공값 · 최신 아님');
  await expect(kis).toContainText('최종 전체 성공'); await expect(kis).toContainText('미체결 미확인');
  await expect(page.getByLabel('대시보드 거래 상태')).toContainText('신규 주문 정지');
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('dashboard missing price is not zero and broker zero requires a known snapshot', async ({ page }) => {
  const state = dashboardState(); state.connection.balance!.positions[0].price = null; state.paperRisk!.unresolvedCount = 0; state.paperRisk!.orders!.rows = [];
  await page.route('**/api/state', route => route.fulfill({ json: state })); await page.goto('/dashboard');
  const kis = page.getByRole('region', { name: 'KIS 계좌 요약' }); await expect(kis).toContainText('평가 불가'); await expect(kis).toContainText('미체결 0건');
  state.connection.balance = { cash: 0, totalEquity: 0, positions: [] }; state.revision++;
  await page.reload(); await expect(kis).toContainText('0원'); await expect(kis).not.toContainText('평가 불가');
});

test('dashboard does not call preview ready when the local server is unavailable', async ({ page }) => {
  await page.route('**/api/state', route => route.abort()); await page.goto('/dashboard');
  await expect(page.getByLabel('대시보드 거래 상태')).toContainText('상태 미확인');
  await expect(page.getByRole('region', { name: 'DEMO 계좌 요약' })).toContainText('DEMO 서버 미확인');
  await expect(page.getByText('합성 시세와 관심종목을 확인할 수 없습니다.', { exact: false })).toBeVisible();
  await expect(page.getByText('현재 표시할 중요 알림 없음')).toHaveCount(0);
});

test('dashboard refreshes loading and recovered balances and expires order evidence without a broker call', async ({ page }, testInfo) => {
  await page.clock.install(); const state = dashboardState();
  const posts: string[] = []; let morningGets = 0;
  page.on('request', r => { if (r.method() === 'POST') posts.push(r.url()); });
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.route('**/api/morning', route => { morningGets++; return route.fulfill({ json: { report: null, signals: [] } }); });
  await page.goto('/dashboard');
  const kis = page.getByRole('region', { name: 'KIS 계좌 요약' });
  await expect(kis).toContainText('미체결 1건');
  state.connection.status.phase = 'loading'; state.connection.status.complete = false;
  let polled = page.waitForResponse('**/api/state'); await page.clock.fastForward(3500); await polled;
  await expect(kis).toContainText('로딩'); await expect(kis).toContainText('이전 전체 성공값 · 최신 아님');
  state.connection.status.phase = 'ready'; state.connection.status.complete = true; state.connection.balance!.cash = 3000;
  polled = page.waitForResponse('**/api/state'); await page.clock.fastForward(3500); await polled;
  await expect(kis).toContainText('3,600원'); await expect(kis).not.toContainText('이전 전체 성공값');
  await page.screenshot({ path: testInfo.outputPath('kis-fixture-desktop.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(() => page.locator('.sidebar').evaluate(el => el.getBoundingClientRect().right)).toBeLessThanOrEqual(0);
  await kis.screenshot({ path: testInfo.outputPath('kis-fixture-mobile.png') });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  state.status.lastSuccessAt = new Date(Date.parse(state.status.lastSuccessAt!) + 65000).toISOString(); state.status.observedAt = state.status.lastSuccessAt;
  const morningPoll = page.waitForResponse(res => res.url().includes('/api/morning') && res.request().method() === 'GET');
  polled = page.waitForResponse('**/api/state'); await page.clock.fastForward(61000); await Promise.all([polled, morningPoll]);
  expect(morningGets).toBeGreaterThanOrEqual(2);
  await expect(kis.getByText('이전 전체 성공값 · 최신 아님')).toBeVisible();
  await expect(kis.getByText('미체결 미확인', { exact: false })).toBeVisible();
  await page.getByRole('link', { name: 'KIS 주문 대조', exact: true }).click(); await expect(page).toHaveURL(/\/paper/);
  expect(posts).toEqual([]);
});

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  test(`dashboard account paths, warning and keyboard disclosure at ${viewport.width}px`, async ({ page }) => {
    const state = dashboardState();
    state.strategies.push({ ...state.strategies[0], id: 'example-kis', name: '예시 KIS 평가', environment: 'kis-paper',
      evaluations: [{ event: 'example-evaluation', at: state.status.lastSuccessAt!, revision: 1, signal: 'hold', status: 'hold', reason: '예시 표본 부족' }] });
    const writes: string[] = [];
    page.on('request', request => { if (request.method() !== 'GET') writes.push(request.method()); });
    await page.clock.setFixedTime(new Date(state.status.lastSuccessAt!));
    await page.setViewportSize(viewport);
    await page.route('**/api/kis/ledger', route => route.fulfill({ json: { orders: [] } }));
    await page.route('**/api/state', route => route.fulfill({ json: state }));
    await page.goto('/dashboard');
    const kis = page.getByRole('region', { name: 'KIS 계좌 요약' });
    const demo = page.getByRole('region', { name: 'DEMO 계좌 요약' });
    await expect(kis.getByText('2,600원', { exact: true })).toBeInViewport();
    await expect(demo).not.toContainText('1,300원');
    const warning = page.getByRole('link', { name: '위험 경고 · 원인 화면' });
    // B1: 1440px 및 390px 양쪽 모두 위험 경고 · 원인 화면 첫 뷰포트 가시성(ratio: 1) 완전 복원
    await expect(warning).toBeInViewport({ ratio: 1 });
    for (const [label, environment] of [['KIS 전략 평가 확인', 'kis-paper'], ['DEMO 전략 확인', 'demo']] as const) {
      const link = page.getByRole('link', { name: label, exact: true });
      if (viewport.width >= 1440) {
        await expect(link).toBeInViewport({ ratio: 1 });
      }
      await link.focus();
      await page.keyboard.press('Enter');
      await expect(page).toHaveURL(new RegExp('strategies\\?environment=' + environment + '$'));
      await expect(page.getByLabel('전략 환경')).toHaveValue(environment);
      if (environment === 'kis-paper') {
        const reason = page.getByText('예시 표본 부족', { exact: true });
        await expect(reason).toBeVisible();
        await reason.scrollIntoViewIfNeeded();
        await expect(reason).toBeInViewport({ ratio: 1 });
        await expect(page.getByRole('button', { name: '전략 시작', exact: true })).toBeDisabled();
        await expect(page.getByRole('button', { name: '자동 재생 시작' })).toHaveCount(0);
      }
      await page.reload();
      await expect(page.getByLabel('전략 환경')).toHaveValue(environment);
      await page.goBack();
      await expect(page).toHaveURL(/\/dashboard$/);
      await expect(kis.getByText('2,600원', { exact: true })).toBeVisible();
    }
    await demo.getByRole('link', { name: 'DEMO 주문 확인' }).click();
    await expect(page.getByRole('button', { name: 'DEMO 주문', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await page.reload();
    await expect(page.getByRole('button', { name: 'DEMO 주문', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await page.goBack();
    await kis.getByRole('link', { name: 'KIS 주문 대조', exact: true }).click();
    await expect(page).toHaveURL(/\/paper$/);
    await expect(page.getByText('앱의 KIS 주문 기록 없음', { exact: true })).toBeVisible();
    await page.reload();
    await expect(page.getByText('앱의 KIS 주문 기록 없음', { exact: true })).toBeVisible();
    await page.goBack();
    const summary = kis.locator('summary');
    await summary.focus(); await page.keyboard.press('Space');
    await expect(kis.getByLabel('대시보드 KIS 조회 상태')).toBeVisible();
    await expect(kis.getByText('예시 표본 부족', { exact: false })).toBeVisible();
    await page.keyboard.press('Enter');
    await expect(kis.getByLabel('대시보드 KIS 조회 상태')).toBeHidden();
    await expect(summary).toBeFocused();
    await warning.click(); await expect(page).toHaveURL(/\/risk$/);
    await page.goBack(); await expect(kis).toContainText('2,600원');
    expect(writes).toEqual([]);
  });
}

test('empty market and unavailable evidence stay distinct from a confirmed empty account', async ({ page }) => {
  const state = dashboardState();
  state.instruments = []; state.watchlist = []; state.events = [];
  state.connection.balance = { cash: 0, totalEquity: 0, positions: [] };
  state.paperRisk!.orders = null;
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.goto('/dashboard');
  const kis = page.getByRole('region', { name: 'KIS 계좌 요약' });
  const demo = page.getByRole('region', { name: 'DEMO 계좌 요약' });
  await expect(kis.getByText('0원', { exact: true }).first()).toBeVisible();
  await expect(kis.getByText('미체결 미확인', { exact: false })).toBeVisible();
  await expect(kis.getByText('주문 최종 전체 성공 없음')).toBeVisible();
  await expect(page.getByText('현재 표시할 중요 알림 없음')).toBeVisible();
  await expect(demo).toContainText('현재가 누락 1종목');
  await page.getByRole('button', { name: 'DEMO로 전환', exact: true }).click();
  await expect(demo.getByText('현재가 누락 1종목 · 전체 합계 평가 불가')).toBeVisible();
});

test('중요 알림 중복 압축(×3)으로 밀려난 4번째 긴급정지 경보를 노출하고 단건 문구를 보존한다', async ({ page }) => {
  const state = dashboardState();
  const base = Date.parse(state.status.lastSuccessAt!);
  state.events = [
    { id: 'dup-1', time: new Date(base - 3000).toISOString(), title: '반복 시세 경고', detail: '1차 경고', level: 'warning', read: false, target: 'risk', environment: 'demo' },
    { id: 'dup-2', time: new Date(base - 2000).toISOString(), title: '반복 시세 경고', detail: '2차 경고', level: 'warning', read: false, target: 'risk', environment: 'demo' },
    { id: 'dup-3', time: new Date(base - 1000).toISOString(), title: '반복 시세 경고', detail: '최신 3차 경고', level: 'warning', read: false, target: 'risk', environment: 'demo' },
    { id: 'halt-4', time: new Date(base - 4000).toISOString(), title: '긴급정지 경보', detail: '신규 주문이 정지되었습니다', level: 'error', read: false, target: 'risk', environment: 'shared' },
  ];
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.goto('/dashboard');

  const alerts = page.getByRole('region', { name: '중요 알림' });
  await expect(alerts).toBeVisible();
  // error 우선 정렬로 4번째에 있던 긴급정지 경보가 최상단 노출되며 단건 문구 보존 (×1 배지 없음)
  const items = alerts.locator('.dash-alert');
  await expect(items).toHaveCount(2);
  await expect(items.nth(0).getByRole('link', { name: '긴급정지 경보 · 원인 화면', exact: true })).toBeVisible();
  await expect(items.nth(0).locator('.dash-alert-repeat')).toHaveCount(0);
  // 반복 경고 3건은 ×3 배지와 최신 상세 1건으로 압축
  await expect(items.nth(1).getByRole('link', { name: '반복 시세 경고 · 원인 화면', exact: true })).toBeVisible();
  await expect(items.nth(1).locator('.dash-alert-repeat')).toHaveText('×3');
  await expect(items.nth(1)).toContainText('최신 3차 경고');
});

test('4탭 WAI-ARIA 도움말은 Tab 1회 진입·화살표/Home/End 탐색·Escape 토글 포커스 복귀를 지원한다', async ({ page }) => {
  const state = dashboardState();
  const nonGets: string[] = [];
  page.on('request', req => { if (req.method() !== 'GET') nonGets.push(`${req.method()} ${req.url()}`); });
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.goto('/dashboard');

  const toggle = page.getByRole('button', { name: '사용방법 도움말', exact: true });
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByRole('region', { name: '대시보드 사용방법 도움말' })).toHaveCount(0);

  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  const panel = page.getByRole('region', { name: '대시보드 사용방법 도움말' });
  await expect(panel).toBeVisible();
  const controlsId = await toggle.getAttribute('aria-controls');
  expect(controlsId).toBeTruthy();
  await expect(panel).toHaveAttribute('id', controlsId!);

  // 토글 버튼에서 Tab 1회로 도움말 패널 내부(닫기) 진입, 다음 Tab으로 첫 탭 포커스
  await toggle.focus();
  await page.keyboard.press('Tab');
  await expect(panel.getByRole('button', { name: '닫기', exact: true })).toBeFocused();
  await page.keyboard.press('Tab');

  const tab1 = panel.getByRole('tab', { name: '처음부터 따라하기', exact: true });
  const tab2 = panel.getByRole('tab', { name: 'DEMO vs KIS 계좌·산식 사전', exact: true });
  const tab3 = panel.getByRole('tab', { name: '위험·실시간·전략 안전장치 사전', exact: true });
  const tab4 = panel.getByRole('tab', { name: '화면 연동·진단 백업·FAQ', exact: true });
  await expect(tab1).toBeFocused();
  await expect(tab1).toHaveAttribute('aria-selected', 'true');

  await page.keyboard.press('ArrowRight');
  await expect(tab2).toBeFocused();
  await expect(panel.getByRole('tabpanel')).toContainText('totalEquity');

  await page.keyboard.press('ArrowRight');
  await expect(tab3).toBeFocused();
  await expect(panel.getByRole('tabpanel')).toContainText('serverNow');

  await page.keyboard.press('ArrowRight');
  await expect(tab4).toBeFocused();
  await expect(panel.getByRole('tabpanel')).toContainText('undated');

  await page.keyboard.press('ArrowRight');
  await expect(tab1).toBeFocused();

  await page.keyboard.press('ArrowLeft');
  await expect(tab4).toBeFocused();

  await page.keyboard.press('Home');
  await expect(tab1).toBeFocused();

  await page.keyboard.press('End');
  await expect(tab4).toBeFocused();

  // Escape로 닫기 및 토글 버튼 포커스 복귀
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(toggle).toBeFocused();
  expect(nonGets).toEqual([]);
});

test('Phase 1 65:35 히어로·보유 상위·오늘 할 일·장전 계획 1줄·보조 스트립 대칭 전환·관심종목 요약이 100% 읽기 전용(POST 0건)으로 동작한다', async ({ page }) => {
  const state = dashboardState();
  state.connection.balance!.positions = [
    { code: '005930', name: '삼성전자', qty: 3, average: 100, price: 200 },
    { code: '000660', name: 'SK하이닉스', qty: 5, average: 150, price: 180 },
    { code: '069500', name: 'KODEX 200', qty: 4, average: 120, price: 110 },
    { code: '035420', name: 'NAVER', qty: 1, average: 100, price: 105 },
  ];
  state.watchlist = ['005930', '000660', '036930'];

  const apiPaths: string[] = [];
  const nonGets: string[] = [];
  page.on('request', req => {
    const url = new URL(req.url());
    if (url.pathname.startsWith('/api/')) apiPaths.push(`${req.method()} ${url.pathname}`);
    if (req.method() !== 'GET') nonGets.push(`${req.method()} ${url.pathname}`);
  });
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.route('**/api/morning', route => route.fulfill({
    json: {
      approval: { allowed: false, reasons: ['장전 마감 후 열람용 보고서 · 당일 승인 불가'] },
      report: {
        id: 'm-test',
        day: '2026-11-30',
        createdAt: state.status.lastSuccessAt!,
        cutoff: state.status.lastSuccessAt!,
        cash: 1_000_000,
        equity: 1_000_000,
        holdings: [],
        conclusion: '검토 필요',
        exposureComplete: true,
        universe: 2000,
        evaluated: 1500,
        watch: [],
        candidates: [{ code: '005930', name: '삼성전자', held: 0, closes: [70000, 71000], asOf: '20261129', reference: 71000, exit: 66000, limit: 80000, relativeVolume: 1.5 }],
        retainedCash: 920_000,
        dailyLoss: 10_000,
        indicators: [],
        news: [],
        gaps: ['장전 마감 후 열람용 보고서 · 당일 승인 불가'],
        approvalBlocked: true,
        approvalBlockReasons: ['장전 마감 후 열람용 보고서 · 당일 승인 불가'],
        approvedAt: null,
      },
      signals: [],
    },
  }));
  await page.goto('/dashboard');

  // 1) 제거된 블록(HUD 4카드·Quick Nav·시장 관찰·MorningPortfolio 직접 승인 버튼·관심종목 별표 토글) 미존재
  await expect(page.getByRole('region', { name: '통합 관제 HUD' })).toHaveCount(0);
  await expect(page.getByRole('navigation', { name: '대시보드 빠른 이동' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '오늘 모의 운용 승인' })).toHaveCount(0);
  await expect(page.locator('#dash-watchlist .star-button')).toHaveCount(0);

  // 2) 좌 65% KIS 히어로: 보유 상위 3행 (데스크톱) + 전체 보유 보기 링크
  const kis = page.getByRole('region', { name: 'KIS 계좌 요약' });
  await expect(kis.locator('.dash-holding-row')).toHaveCount(3);
  await expect(kis.locator('.dash-holding-row').nth(0)).toContainText('SK하이닉스');
  await expect(kis.getByRole('link', { name: '전체 보유 보기' })).toHaveAttribute('href', '/portfolio?environment=kis-paper');
  await expect(kis).not.toContainText('9,999원');

  // 3) 우 35% 오늘 할 일: 최대 3건 통합 + 장전 계획 1줄 차단 승격(<section> 랜드마크) + /portfolio?environment=kis-paper 위임 + 빠른 진입 2버튼
  const rail = page.getByRole('complementary', { name: '오늘 할 일' });
  await expect(rail.locator('.dash-todo-item')).toHaveCount(3);
  await expect(rail).toContainText('불명·전송 중 KIS 주문 1건');
  await expect(rail).toContainText('장전 운용 계획 승인 차단');
  const morningLine = page.getByRole('region', { name: '장전 운용 계획 요약' });
  await expect(morningLine).toContainText('승인 차단');
  await expect(morningLine.getByRole('link', { name: '계획 검토' })).toHaveAttribute('href', '/portfolio?environment=kis-paper');
  const quickCta = page.getByRole('group', { name: '빠른 진입' });
  await expect(quickCta.getByRole('link', { name: '트레이딩' })).toHaveAttribute('href', '/trade');
  await expect(quickCta.getByRole('link', { name: 'KIS 모의 매매' })).toHaveAttribute('href', '/paper');

  // 4) 보조 스트립 금액 미노출 + KIS ↔ DEMO 대칭 전환 + 선택 환경 무관 불명 경고·KST 시각·/settings 링크 상시 노출
  const demo = page.getByRole('region', { name: 'DEMO 계좌 요약' });
  await expect(demo).toContainText('[DEMO 합성]');
  await expect(demo).not.toContainText(/\d[\d,]*원/);

  await page.getByRole('button', { name: 'DEMO로 전환', exact: true }).click();
  await expect(demo).toContainText('DEMO 합성');
  await expect(demo).toContainText('1,300원');
  await expect(kis).toContainText('[KIS 모의]');
  await expect(kis).toContainText('불명·전송 중 1건');
  await expect(kis).toContainText('잔고 최종 전체 성공');
  await expect(kis).toContainText('주문 최종 전체 성공');
  await expect(kis.getByRole('link', { name: 'KIS 연결 설정', exact: true })).toHaveAttribute('href', '/settings');
  await expect(kis).not.toContainText(/\d[\d,]*원/);
  await expect(quickCta.getByRole('link', { name: 'DEMO 트레이딩' })).toHaveAttribute('href', '/trade?mode=demo');
  await expect(rail).toContainText('불명·전송 중 KIS 주문 1건');

  await page.getByRole('button', { name: 'KIS로 돌아가기', exact: true }).click();
  await expect(kis).toContainText('KIS 모의 계좌');

  // 5) 2단 읽기 전용 관심종목 요약 (보유 배지 + 실제 마스터 코드)
  const watch = page.locator('#dash-watchlist');
  const samsungWatchRow = watch.locator('.dash-watch-row').filter({ hasText: '삼성전자' });
  await expect(samsungWatchRow).toContainText('DEMO 보유');
  await expect(samsungWatchRow).toContainText('KIS 보유');
  await expect(watch.getByRole('group', { name: '합성 미수록 관심종목' })).toContainText('036930');

  // 6) 단일 접힘 <details> 진단·백업 상세에만 API 총평가 9,999원 대조 표기
  await page.locator('.dash-backup-details summary').click();
  const diag = page.getByRole('article', { name: '계좌 자산 배분 대조 카드' });
  await expect(diag).toContainText('API 총평가 9,999원');

  // 7) 모바일 390px에서는 보유 상위 2행만 가시
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(kis.locator('.dash-holding-row:visible')).toHaveCount(2);

  expect(nonGets).toEqual([]);
  expect(
    apiPaths.every(
      entry =>
        entry === 'GET /api/state'
        || entry === 'GET /api/morning'
        || entry === 'GET /api/data/master',
    ),
  ).toBe(true);
});

test('로컬 진단 백업(JSON·Markdown·클립보드)은 카나리 0바이트·undated·오프라인 미확인·클립보드 실패 방어를 보장한다', async ({ page }) => {
  const SECRET = 'CANARY_SECRET_TOKEN_9911';
  const ACCOUNT_NO = '50123456-01';
  const BROKER_ID = '9876543210';
  const REQUEST_ID = '99998888-7777-4666-8555-444433332222';

  const state = dashboardState();
  const at = state.status.lastSuccessAt!;
  state.connection.message = `${SECRET} ${ACCOUNT_NO}`;
  state.connection.status.error = `${SECRET} ${ACCOUNT_NO}`;
  state.events = [
    { id: 'ev-canary', time: at, level: 'error', title: `경보 ${SECRET}`, detail: `계좌 ${ACCOUNT_NO} 주문 ${BROKER_ID}`, read: false, target: 'risk', environment: 'kis-paper', requestId: REQUEST_ID },
  ];
  state.orders = [
    { id: 'o-canary', code: '005930', side: 'buy', qty: 1, price: 70000, status: 'pending', createdAt: at, source: SECRET, fee: 0, requestId: REQUEST_ID },
  ];
  state.strategies.push({
    ...state.strategies[0],
    id: 'st-canary',
    name: `전략 ${SECRET}`,
    environment: 'kis-paper',
    evaluations: [{ event: 'e1', at, revision: 1, signal: 'buy', status: 'blocked', reason: `차단 ${SECRET} ${BROKER_ID}`, requestId: REQUEST_ID, brokerId: BROKER_ID }],
  });
  state.journal = [{ id: 'j-canary', date: at, code: '005930', text: `${SECRET} ${ACCOUNT_NO}` }];

  await page.addInitScript(() => {
    const store = { copied: '', deny: false };
    (window as Window & { __dashClip?: typeof store }).__dashClip = store;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          if (store.deny) throw new DOMException('denied', 'NotAllowedError');
          store.copied = text;
        },
      },
    });
  });

  const nonGets: string[] = [];
  page.on('request', req => { if (req.method() !== 'GET') nonGets.push(`${req.method()} ${req.url()}`); });
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.goto('/dashboard');

  // 양성 대조: 카나리가 /api/state로 실제 주입되어 화면 DOM에 로드되었음을 먼저 검증
  await expect(page.getByRole('region', { name: '중요 알림' })).toContainText(SECRET);
  await expect(page.getByRole('region', { name: '중요 알림' })).toContainText(ACCOUNT_NO);
  await expect(page.getByRole('region', { name: '중요 알림' })).toContainText(BROKER_ID);

  await page.locator('.dash-backup-details summary').click();
  const { readFile } = await import('node:fs/promises');

  // 1) 진단 JSON 저장
  const [jsonDl] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: '진단 JSON 저장', exact: true }).click(),
  ]);
  expect(jsonDl.suggestedFilename()).toMatch(/^gon-stock03-dashboard-diagnostic-\d{8}-\d{6}\.json$/);
  const jsonText = await readFile((await jsonDl.path())!, 'utf8');

  // 2) 진단 Markdown 저장
  const [mdDl] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: '진단 Markdown 저장', exact: true }).click(),
  ]);
  expect(mdDl.suggestedFilename()).toMatch(/^gon-stock03-dashboard-diagnostic-\d{8}-\d{6}\.md$/);
  const mdFileText = await readFile((await mdDl.path())!, 'utf8');

  // 3) 진단 요약 복사 (Markdown)
  await page.getByRole('button', { name: '진단 요약 복사 (Markdown)', exact: true }).click();
  const clipText = await page.evaluate(
    () => (window as Window & { __dashClip?: { copied: string } }).__dashClip?.copied ?? '',
  );
  expect(clipText).toContain('# GON Stock 대시보드 통합 관제 진단 요약');

  // 3종 모두 카나리 0바이트 검증
  for (const out of [jsonText, mdFileText, clipText]) {
    expect(out).not.toContain(SECRET);
    expect(out).not.toContain(ACCOUNT_NO);
    expect(out).not.toContain(BROKER_ID);
    expect(out).not.toContain(REQUEST_ID);
  }

  // 클립보드 거부 시 안전 포착 및 안내
  await page.evaluate(() => {
    const store = (window as Window & { __dashClip?: { deny: boolean } }).__dashClip;
    if (store) store.deny = true;
  });
  await page.getByRole('button', { name: '진단 요약 복사 (Markdown)', exact: true }).click();
  await expect(page.locator('#dash-backup .dash-live-note')).toContainText('클립보드 복사에 실패');

  // 4) 오프라인(serverNow 무효) 시 파일명 undated + JSON null/"unknown" + Markdown 미확인
  await page.route('**/api/state', route => route.abort());
  await page.reload();
  await expect(page.getByLabel('대시보드 거래 상태')).toContainText('상태 미확인');
  await page.locator('.dash-backup-details summary').click();

  const [undatedJsonDl] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: '진단 JSON 저장', exact: true }).click(),
  ]);
  expect(undatedJsonDl.suggestedFilename()).toBe('gon-stock03-dashboard-diagnostic-undated.json');
  const offlineJson = JSON.parse(await readFile((await undatedJsonDl.path())!, 'utf8'));
  expect(offlineJson.available).toBe(false);
  expect(offlineJson.clockValid).toBe(false);
  expect(offlineJson.localStatus.phase).toBe('unknown');
  expect(offlineJson.risk.halted).toBeNull();
  expect(offlineJson.accounts.demo).toBeNull();
  expect(offlineJson.accounts.kis).toBeNull();

  const [undatedMdDl] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: '진단 Markdown 저장', exact: true }).click(),
  ]);
  expect(undatedMdDl.suggestedFilename()).toBe('gon-stock03-dashboard-diagnostic-undated.md');
  const offlineMd = await readFile((await undatedMdDl.path())!, 'utf8');
  expect(offlineMd).toContain('기준 시각 미확인');
  expect(offlineMd).toContain('DEMO 계좌: 미확인');
  expect(offlineMd).toContain('KIS 모의 계좌: 미확인');
  expect(nonGets).toEqual([]);
});

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  test(`대시보드 ${viewport.width}px 로드 완료 후 첫 뷰포트 가시성·가로 오버플로 0px·모바일 터치 높이·POST 0건을 유지한다`, async ({ page }) => {
    const state = dashboardState();
    const errors: string[] = [];
    const nonGets: string[] = [];
    const apiPaths: string[] = [];
    page.on('pageerror', e => errors.push(e.message));
    page.on('request', req => {
      const url = new URL(req.url());
      if (url.pathname.startsWith('/api/')) apiPaths.push(`${req.method()} ${url.pathname}`);
      if (req.method() !== 'GET') nonGets.push(`${req.method()} ${url.pathname}`);
    });
    await page.setViewportSize(viewport);
    await page.route('**/api/state', route => route.fulfill({ json: state }));
    await page.goto('/dashboard');

    const kis = page.getByRole('region', { name: 'KIS 계좌 요약' });
    // B1: 1440px 및 390px 양쪽 모두 위험 경고 · 원인 화면 + 거래 상태 + 총 평가자산 + 보유 상위 첫 뷰포트(ratio: 1) 완전 복원
    await expect(page.getByLabel('대시보드 거래 상태')).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole('link', { name: '위험 경고 · 원인 화면' })).toBeInViewport({ ratio: 1 });
    await expect(kis.getByText('2,600원', { exact: true })).toBeInViewport({ ratio: 1 });
    await expect(kis.locator('.dash-holding-row').first()).toBeInViewport({ ratio: 1 });

    if (viewport.width >= 1440) {
      await expect(page.getByRole('region', { name: 'DEMO 계좌 요약' })).toBeInViewport({ ratio: 1 });
    } else {
      const switchBtn = page.getByRole('button', { name: 'DEMO로 전환', exact: true });
      const box = await switchBtn.boundingBox();
      expect(box).not.toBeNull();
      expect(box!.height).toBeGreaterThanOrEqual(44);

      // R1: Ubuntu CI 폰트 차이를 흡수하도록 390×844 첫 보유 종목 하단 y + height <= 785px(여유 >= 59px) 확인
      const firstHoldingBox = await kis.locator('.dash-holding-row').first().boundingBox();
      expect(firstHoldingBox).not.toBeNull();
      expect(firstHoldingBox!.y + firstHoldingBox!.height).toBeLessThanOrEqual(785);

      // M1·P4: 390×844에서 잔고·주문 최종 전체 성공 KST 시각 2개 모두 수평 클리핑 0px·ratio:1 가시성 보장
      await expect(kis.locator('.dash-hero-stamps > span', { hasText: '잔고 최종 전체 성공' })).toBeInViewport({ ratio: 1 });
      await expect(kis.locator('.dash-hero-stamps > span', { hasText: '주문 최종 전체 성공' })).toBeInViewport({ ratio: 1 });
      const stampLayout = await page.evaluate(() => {
        const container = document.querySelector('section[aria-label="KIS 계좌 요약"] .dash-hero-stamps');
        if (!container) return null;
        const containerRect = container.getBoundingClientRect();
        const spans = [...container.querySelectorAll(':scope > span')].map(span => ({
          right: span.getBoundingClientRect().right,
        }));
        return {
          scrollWidth: container.scrollWidth,
          clientWidth: container.clientWidth,
          containerRight: containerRect.right,
          spans,
        };
      });
      expect(stampLayout).not.toBeNull();
      expect(stampLayout!.spans.length).toBe(2);
      expect(stampLayout!.scrollWidth).toBeLessThanOrEqual(stampLayout!.clientWidth);
      for (const span of stampLayout!.spans) {
        expect(span.right).toBeLessThanOrEqual(stampLayout!.containerRight + 0.5);
        expect(span.right).toBeLessThanOrEqual(390);
      }

      // R4·N3: 390×844 가시 요소 querySelectorAll 전수 최소 폰트 >= 11px · 안전 링크 전수 터치 높이 >= 24px 검증
      const mobileMetrics = await page.evaluate(() => {
        const isVisuallyHidden = (el: Element) => {
          const r = el.getBoundingClientRect();
          return r.width <= 1 && r.height <= 1;
        };
        const fontTargets = [
          ...document.querySelectorAll(
            '.dash-hero-stamps, .dash-hero-stamps > span, .dash-hero-metrics dt, .dash-hero-metrics dd, .dash-rail-status, .dash-todo-sev, .dash-todo-env, .dash-todo-time, .dash-todo-alert-link, .dash-todo-body strong, .dash-morning-badge, .dash-held-badge',
          ),
        ].filter(el => !isVisuallyHidden(el));
        const minFontPx = fontTargets.length > 0
          ? Math.min(...fontTargets.map(el => Number.parseFloat(getComputedStyle(el).fontSize)))
          : 0;
        const linkTargets = [
          ...document.querySelectorAll(
            '.dash-rail-status a, .dash-todo-alert-link, .dash-todo-link, .dash-todo-more a, .dash-hero-links a, .dash-subhead a, .dash-morning-link',
          ),
        ].filter(el => !isVisuallyHidden(el));
        const minLinkHeightPx = linkTargets.length > 0
          ? Math.min(...linkTargets.map(el => el.getBoundingClientRect().height))
          : 0;
        return {
          fontCount: fontTargets.length,
          minFontPx,
          linkCount: linkTargets.length,
          minLinkHeightPx,
        };
      });
      expect(mobileMetrics.fontCount).toBeGreaterThan(0);
      expect(mobileMetrics.minFontPx).toBeGreaterThanOrEqual(11);
      expect(mobileMetrics.linkCount).toBeGreaterThan(0);
      expect(mobileMetrics.minLinkHeightPx).toBeGreaterThanOrEqual(24);

      // DEMO 전환 시에도 390×844 첫 화면에 [KIS 모의] 불명·전송 중 경고 및 시각 근거 가시성 유지
      await switchBtn.click();
      await expect(kis).toContainText('불명·전송 중 1건');
      await expect(kis).toContainText('잔고 최종 전체 성공');
      await expect(kis).toBeInViewport({ ratio: 1 });
      await page.getByRole('button', { name: 'KIS로 돌아가기', exact: true }).click();
    }

    // 도움말 열림 상태 포함 가로 오버플로 0px 확인
    const overflowClosed = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflowClosed).toBeLessThanOrEqual(0);

    await page.getByRole('button', { name: '사용방법 도움말', exact: true }).click();
    await expect(page.getByRole('region', { name: '대시보드 사용방법 도움말' })).toBeVisible();
    const overflowOpen = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflowOpen).toBeLessThanOrEqual(0);

    expect(errors).toEqual([]);
    expect(nonGets).toEqual([]);
    expect(apiPaths.every(entry => entry === 'GET /api/state' || entry === 'GET /api/morning')).toBe(true);
  });
}

test('최신 아님(!currentBalance) KIS 잔고는 KIS 이전 보유 배지·단일 진단 상세 경고·백업 stale-previous로 명확히 구분한다', async ({ page }) => {
  const fixedAt = '2026-11-20T01:00:00.000Z';
  const state = dashboardState();
  state.status.observedAt = fixedAt;
  state.status.lastSuccessAt = fixedAt;
  state.connection.connected = false;
  state.connection.status = {
    ...state.connection.status,
    phase: 'stale',
    complete: false,
    observedAt: fixedAt,
    lastSuccessAt: fixedAt,
  };
  await page.clock.setFixedTime(new Date(fixedAt));
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.goto('/dashboard');

  // 1) 1스크린 KIS 히어로 경고 자동 노출 + 관심종목 'KIS 이전 보유' 배지 표시 + 단독 'KIS 보유' 미표시
  const kis = page.getByRole('region', { name: 'KIS 계좌 요약' });
  await expect(kis).toContainText('이전 전체 성공값 · 최신 아님');
  await expect(kis).not.toContainText('9,999원');
  const samsungRow = page.locator('#dash-watchlist .dash-watch-row').filter({ hasText: '삼성전자' });
  const staleBadge = samsungRow.getByText('KIS 이전 보유', { exact: true });
  await expect(staleBadge).toBeVisible();
  await expect(staleBadge).toHaveAttribute('title', '이전 전체 성공 KIS 잔고 기준 · 최신 아님');
  await expect(samsungRow.getByText('KIS 보유', { exact: true })).toHaveCount(0);

  // 2) 단일 접힘 <details> 내부 진단 대조: 배분·totalEquity 대조 모두 '이전 전체 성공값 · 최신 아님' 및 KST 시각 표시
  await page.locator('.dash-backup-details summary').click();
  const allocCard = page.getByRole('article', { name: '계좌 자산 배분 대조 카드' });
  await expect(allocCard).toContainText('이전 전체 성공값 · 최신 아님');
  await expect(allocCard).toContainText('2026-11-20 10:00:00 KST');
  await expect(allocCard.locator('.dash-diag-list dd').first()).toContainText('API 총평가 9,999원');
  await expect(allocCard.locator('.dash-diag-list dd').first()).toContainText('이전 전체 성공값 · 최신 아님');
  await expect(allocCard.locator('.dash-diag-list dd').first()).toContainText('2026-11-20 10:00:00 KST');

  // 3) 로컬 진단 백업 JSON(stale-previous) & Markdown 경고 문구 검증
  const { readFile } = await import('node:fs/promises');
  const [jsonDl] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: '진단 JSON 저장', exact: true }).click(),
  ]);
  const jsonPayload = JSON.parse(await readFile((await jsonDl.path())!, 'utf8'));
  expect(jsonPayload.accounts.kis.isCurrent).toBe(false);
  expect(jsonPayload.accounts.kis.freshness).toBe('stale-previous');
  expect(jsonPayload.accounts.kis.phase).toBe('stale');
  expect(jsonPayload.accounts.kis.lastSuccessAtKst).toBe('2026-11-20 10:00:00 KST');

  const [mdDl] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: '진단 Markdown 저장', exact: true }).click(),
  ]);
  const mdText = await readFile((await mdDl.path())!, 'utf8');
  expect(mdText).toContain('[이전 전체 성공값 · 최신 아님, 기준 2026-11-20 10:00:00 KST]');

  // partial 상태에서도 동일하게 KIS 이전 보유·stale-previous 유지 확인
  state.connection.status.phase = 'partial';
  state.revision += 1;
  await page.reload();
  await expect(samsungRow.getByText('KIS 이전 보유', { exact: true })).toBeVisible();
  await expect(samsungRow.getByText('KIS 보유', { exact: true })).toHaveCount(0);
  await page.locator('.dash-backup-details summary').click();
  const [partialJsonDl] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: '진단 JSON 저장', exact: true }).click(),
  ]);
  const partialPayload = JSON.parse(await readFile((await partialJsonDl.path())!, 'utf8'));
  expect(partialPayload.accounts.kis.isCurrent).toBe(false);
  expect(partialPayload.accounts.kis.freshness).toBe('stale-previous');
  expect(partialPayload.accounts.kis.phase).toBe('partial');
});

test('N1: 390×844에서 알림 0건 + KIS 당일 손실 한도 도달 시 오늘 할 일 긴급 항목이 첫 뷰포트(ratio: 1)에 노출된다', async ({ page }) => {
  const state = dashboardState();
  const at = state.status.lastSuccessAt!;
  state.events = [];
  state.risk.halted = false;
  state.risk.dailyLoss = 1000;
  state.connection.balance = { cash: 1000, totalEquity: 1000, positions: [] };
  state.paperRisk = {
    day: '20261116',
    baselineEquity: 3000,
    unresolvedCount: 0,
    orders: { observedAt: at, rows: [] },
  };
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.goto('/dashboard');

  const urgentItem = page.getByRole('complementary', { name: '오늘 할 일' }).getByText('KIS 당일 손실 한도 도달');
  await expect(urgentItem).toBeInViewport({ ratio: 1 });
  // R5: 모바일 긴급 승격 시 DOM 순서상 '오늘 할 일' <aside>가 'KIS 계좌 요약'보다 앞서야 함
  const asidePrecedesKis = await page.evaluate(() => {
    const aside = document.querySelector('aside[aria-label="오늘 할 일"]');
    const kisRegion = document.querySelector('section[aria-label="KIS 계좌 요약"]');
    if (!aside || !kisRegion) return false;
    return (aside.compareDocumentPosition(kisRegion) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
  });
  expect(asidePrecedesKis).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('N5: DEMO 보기에서 열화 KIS(잔고 미확인·이전 전체 성공값) 스트립은 KST 시각·KIS 연결 점검(/settings)·금액 미노출을 유지한다', async ({ page }) => {
  const fixedAt = '2026-11-20T01:00:00.000Z';
  // 1) 미연결(잔고 미확인) 상태에서 DEMO 전환
  const disconnectedState = snapshot();
  await page.route('**/api/state', route => route.fulfill({ json: disconnectedState }));
  await page.goto('/dashboard');
  await page.getByRole('button', { name: 'DEMO로 전환', exact: true }).click();

  const kis = page.getByRole('region', { name: 'KIS 계좌 요약' });
  await expect(kis).toContainText('[KIS 모의]');
  await expect(kis).toContainText('잔고 미확인');
  await expect(kis).toContainText('잔고 최종 전체 성공 없음');
  await expect(kis).toContainText('주문 최종 전체 성공 없음');
  await expect(kis.getByRole('link', { name: 'KIS 연결 점검', exact: true })).toHaveAttribute('href', '/settings');
  await expect(kis).not.toContainText(/\d[\d,]*원/);

  // 2) 오래됨(stale) 이전 전체 성공값 상태에서 DEMO 전환
  const staleState = dashboardState();
  staleState.status.observedAt = fixedAt;
  staleState.status.lastSuccessAt = fixedAt;
  staleState.connection.connected = false;
  staleState.connection.status = {
    ...staleState.connection.status,
    phase: 'stale',
    complete: false,
    observedAt: fixedAt,
    lastSuccessAt: fixedAt,
  };
  staleState.paperRisk!.orders!.observedAt = fixedAt;
  await page.clock.setFixedTime(new Date(fixedAt));
  await page.route('**/api/state', route => route.fulfill({ json: staleState }));
  await page.reload();
  await page.getByRole('button', { name: 'DEMO로 전환', exact: true }).click();

  await expect(kis).toContainText('이전 전체 성공값 · 최신 아님');
  await expect(kis).toContainText('2026-11-20 10:00:00 KST');
  await expect(kis.getByRole('link', { name: 'KIS 연결 점검', exact: true })).toHaveAttribute('href', '/settings');
  await expect(kis).not.toContainText(/\d[\d,]*원/);
});

test('N7: 1440×900에서 우측 오늘 할 일에 긴 알림 3건이 들어가도 좌측 DEMO 계좌 요약 스트립이 첫 뷰포트(ratio: 1)를 유지한다', async ({ page }) => {
  const state = dashboardState();
  const at = state.status.lastSuccessAt!;
  state.paperRisk!.unresolvedCount = 0;
  state.events = [
    {
      id: 'long-1',
      time: at,
      level: 'error',
      title: '장문 오류 경보 1 — KIS 모의 계좌 연속조회 검증 지연 발생',
      detail: '연속조회 응답이 평소보다 지연되어 직전 완료 스냅샷과 주문 원장을 함께 확인해야 합니다. 연결·설정에서 상태를 점검하세요.',
      read: false,
      target: 'settings',
      environment: 'kis-paper',
    },
    {
      id: 'long-2',
      time: at,
      level: 'error',
      title: '장문 오류 경보 2 — 공통 위험 한도 사전 점검 필요',
      detail: '1회 주문 한도와 종목별 최대 노출 한도가 기준치에 근접했습니다. 신규 주문을 진행하기 전에 위험관리 화면에서 한도를 확인하세요.',
      read: false,
      target: 'risk',
      environment: 'shared',
    },
    {
      id: 'long-3',
      time: at,
      level: 'warning',
      title: '장문 경고 3 — 실시간 WebSocket 시세 대조 만료 안내',
      detail: '실시간 시세 수신이 일시 중단되어 전략 자동 평가가 보류되었습니다. 모의 매매 화면에서 REST 대조를 다시 실행해 주세요.',
      read: false,
      target: 'paper',
      environment: 'kis-paper',
    },
  ];
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.goto('/dashboard');

  await expect(page.getByRole('region', { name: 'DEMO 계좌 요약' })).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole('region', { name: 'KIS 계좌 요약' }).getByText('2,600원', { exact: true })).toBeInViewport({ ratio: 1 });
});

test('대시보드 KIS 카드 보조 영역은 관측 누적 수익률·당일 손익과 /portfolio?tab=performance 링크를 POST 0건으로 표시한다', async ({ page }) => {
  const state = dashboardState();
  state.performanceSummary = {
    baselineEquity: 10_000_000,
    baselineDay: '2026-12-10',
    currentEquity: 10_250_000,
    totalPnlWon: 250_000,
    totalReturnPct: 2.5,
    twrReturnPct: 2.48,
    dailyPnlWon: 85_000,
    dailyReturnPct: 0.84,
    observedDays: 4,
    isCashFlowAdjusted: false,
  };
  const apiPaths: string[] = [];
  let posts = 0;
  page.on('request', req => {
    const url = new URL(req.url());
    if (url.pathname.startsWith('/api/')) apiPaths.push(`${req.method()} ${url.pathname}`);
    if (req.method() === 'POST') posts++;
  });

  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.goto('/dashboard');

  const perfBar = page.getByLabel('KIS 관측 누적 성과 요약');
  await expect(perfBar).toBeVisible();
  await expect(perfBar).toContainText('+2.50%');
  await expect(perfBar).toContainText('+85,000원');
  await expect(perfBar).toContainText('4거래일 · 입출금 미조정');
  await expect(perfBar.getByRole('link', { name: /수익·추이/ })).toHaveAttribute('href', '/portfolio?tab=performance');
  expect(posts).toBe(0);
  expect(
    apiPaths.every(
      entry =>
        entry === 'GET /api/state'
        || entry === 'GET /api/morning'
        || entry === 'GET /api/performance',
    ),
  ).toBe(true);
});

test('대시보드는 D+2 정산금 분해·음수 경계·WS 실시간가 오버라이드·격리 배너를 모바일 390x844 오버플로 0px로 표시한다', async ({ page }) => {
  const pageErrors: string[] = [];
  let posts = 0;
  page.on('pageerror', err => pageErrors.push(err.message));
  page.on('request', req => { if (req.method() === 'POST') posts++; });

  const state = dashboardState();
  const now = state.status.lastSuccessAt!;
  state.isolated = true;
  state.connection.balance = {
    cash: 1_200_000,
    settlementCash: -150_000,
    nextDayCash: 400_000,
    totalEquity: 1_050_000,
    positions: [
      { code: '005930', name: '삼성전자', qty: 10, average: 100_000, price: 110_000 },
    ],
  };
  state.autopilot = {
    revision: 1,
    armed: true,
    armedAt: now,
    phase: 'live_ws',
    wsMode: 'live_ws',
    haltReason: null,
    day: '2026-12-15',
    calendarFresh: true,
    calendarWarning: null,
    policy: { ...DEFAULT_PAPER_AUTOPILOT_POLICY },
    effectiveLimits: {
      maxOrderAmount: 1_000_000,
      maxPositionAmount: 3_000_000,
      dailyLossLimit: 300_000,
      minCashReservePct: 20,
      maxPositions: 5,
      ledgerOrderCount: 0,
      ledgerBuyAllowed: true,
      ledgerProtectiveExitSlotsRemaining: 50,
    },
    lossLatch: {
      day: '2026-12-15',
      baselineEquity: 1_000_000,
      currentEquity: 1_050_000,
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
      reconciledAt: now,
      lastDefensePollAt: null,
    },
    signalBook: null,
    positions: [
      {
        code: '005930',
        name: '삼성전자',
        kind: 'stock',
        qty: 10,
        sellableQty: 10,
        averagePrice: 100_000,
        currentPrice: 120_000,
        highestPrice: 120_000,
        atrValue: null,
        stopLossPrice: 97_000,
        chandelierStopPrice: null,
        effectiveStopPrice: 97_000,
        takeProfitPrice: 108_000,
        distanceToStopPct: 19.1,
        entryDay: '2026-12-15',
        carriedOver: false,
        managedByAutopilot: true,
        lastPriceObservedAt: now,
        updatedAt: now,
      },
    ],
    dailyClose: null,
    events: [],
    message: '실시간 운용 중',
  };

  await page.setViewportSize({ width: 390, height: 844 });
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.goto('/dashboard');

  // 격리 개발 배너 + topbar badge 무충돌
  await expect(page.getByRole('status', { name: '격리 개발 환경 안내' })).toBeVisible();
  await expect(page.locator('.topbar .top-actions > .badge')).toHaveText('DEMO / KIS 모의 · 계좌 요약');

  // WS 실시간가 적용(10 × 120,000 = 1,200,000원) + 음수 D+2 정산(-150,000원) = 1,050,000원
  const kis = page.getByRole('region', { name: 'KIS 계좌 요약' });
  await expect(kis).toContainText('WS 실시간');
  await expect(kis).toContainText('1,050,000원');
  await expect(kis).toContainText('-150,000원');
  await expect(kis).toContainText('예수금(D+0) 1,200,000원');
  await expect(kis).toContainText('미수·정산 부족');
  await expect(kis).toContainText('주문가용 0원');

  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(posts).toBe(0);
  expect(pageErrors).toEqual([]);
});

test('대시보드 KIS가 ws_partial 상태여도 DEMO로 전환 시 DEMO 보유 종목 리스트에 KIS WS/REST 출처 태그가 누출되지 않는다', async ({ page }) => {
  const pageErrors: string[] = [];
  let posts = 0;
  page.on('pageerror', err => pageErrors.push(err.message));
  page.on('request', req => { if (req.method() === 'POST') posts++; });

  const state = dashboardState();
  const now = state.status.lastSuccessAt!;
  state.connection.balance = {
    cash: 500_000,
    settlementCash: 500_000,
    totalEquity: 2_300_000,
    positions: [
      { code: '005930', name: '삼성전자', qty: 10, average: 100_000, price: 110_000 },
      { code: '000660', name: 'SK하이닉스', qty: 5, average: 150_000, price: 120_000 },
    ],
  };
  state.positions = [
    { code: '005930', qty: 3, average: 70_000 },
    { code: '000660', qty: 2, average: 120_000 },
  ];
  state.autopilot = {
    revision: 1,
    armed: true,
    armedAt: now,
    phase: 'live_ws',
    wsMode: 'live_ws',
    haltReason: null,
    day: '2026-12-15',
    calendarFresh: true,
    calendarWarning: null,
    policy: { ...DEFAULT_PAPER_AUTOPILOT_POLICY },
    effectiveLimits: {
      maxOrderAmount: 1_000_000,
      maxPositionAmount: 3_000_000,
      dailyLossLimit: 300_000,
      minCashReservePct: 20,
      maxPositions: 5,
      ledgerOrderCount: 0,
      ledgerBuyAllowed: true,
      ledgerProtectiveExitSlotsRemaining: 50,
    },
    lossLatch: {
      day: '2026-12-15',
      baselineEquity: 2_200_000,
      currentEquity: 2_300_000,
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
      reconciledAt: now,
      lastDefensePollAt: null,
    },
    signalBook: null,
    positions: [
      {
        code: '005930',
        name: '삼성전자',
        kind: 'stock',
        qty: 10,
        sellableQty: 10,
        averagePrice: 100_000,
        currentPrice: 120_000,
        highestPrice: 120_000,
        atrValue: null,
        stopLossPrice: 97_000,
        chandelierStopPrice: null,
        effectiveStopPrice: 97_000,
        takeProfitPrice: 108_000,
        distanceToStopPct: 19.1,
        entryDay: '2026-12-15',
        carriedOver: false,
        managedByAutopilot: true,
        lastPriceObservedAt: now,
        updatedAt: now,
      },
    ],
    dailyClose: null,
    events: [],
    message: '실시간 운용 중',
  };

  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.goto('/dashboard');

  // KIS ws_partial 상태에서는 KIS 보유 종목 리스트에 종목별 WS 실시간 / REST 스냅샷 태그가 구분 표시된다.
  const kisList = page.getByRole('list', { name: 'KIS 보유 종목 상위' });
  await expect(kisList.locator('li', { hasText: '삼성전자' })).toContainText('WS 실시간');
  await expect(kisList.locator('li', { hasText: 'SK하이닉스' })).toContainText('REST 스냅샷');

  // DEMO로 전환 시 DEMO 보유 종목 리스트에는 KIS WS/REST 출처 태그가 절대 누출되지 않아야 한다.
  await page.getByRole('button', { name: 'DEMO로 전환', exact: true }).click();
  const demoList = page.getByRole('list', { name: 'DEMO 보유 종목 상위' });
  await expect(demoList).toBeVisible();
  await expect(demoList).not.toContainText('WS 실시간');
  await expect(demoList).not.toContainText('REST 스냅샷');

  expect(posts).toBe(0);
  expect(pageErrors).toEqual([]);
});
