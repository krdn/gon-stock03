import { test, expect } from '@playwright/test';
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
  const demo = page.getByRole('region', { name: 'DEMO 계좌 요약' });
  const kis = page.getByRole('region', { name: 'KIS 계좌 요약' });
  await expect(demo).toContainText('1,300원'); await expect(demo).toContainText('+100원');
  await expect(demo).toContainText('예약액은 현금에서 아직 차감되지 않음');
  await expect(kis).toContainText('2,600원'); await expect(kis).toContainText('+300원'); await expect(kis).not.toContainText('9,999원');
  await expect(kis).toContainText('미체결 1건'); await expect(kis).toContainText('불명·전송 중 1건');
  await expect(page.getByRole('link', { name: 'DEMO 주문 확인', exact: true })).toHaveAttribute('href', '/orders');
  await expect(page.getByRole('link', { name: 'KIS 주문 대조', exact: true })).toHaveAttribute('href', '/paper');
  await page.getByRole('link', { name: '위험 경고 · 원인 화면' }).click(); await expect(page).toHaveURL(/\/risk/);
  expect(posts).toEqual([]);
});

test('dashboard shows disconnected and failed account without inventing zero balances', async ({ page }) => {
  const state = snapshot(); await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.goto('/dashboard'); const kis = page.getByRole('region', { name: 'KIS 계좌 요약' });
  await expect(kis).toContainText('미연결'); await expect(kis).not.toContainText('0원'); await expect(kis).toContainText('미체결 미확인');
  state.connection.status.phase = 'error'; state.connection.status.error = '잔고 조회 실패'; state.revision++;
  await page.reload(); await expect(kis).toContainText('잔고 조회 실패'); await expect(kis).not.toContainText('0원');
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
  const posts: string[] = []; page.on('request', r => { if (r.method() === 'POST') posts.push(r.url()); });
  await page.route('**/api/state', route => route.fulfill({ json: state })); await page.goto('/dashboard');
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
  polled = page.waitForResponse('**/api/state'); await page.clock.fastForward(61000); await polled;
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
    await expect(demo.getByText('1,300원', { exact: true })).toBeInViewport();
    const warning = page.getByRole('link', { name: '위험 경고 · 원인 화면' });
    await expect(warning).toBeInViewport({ ratio: 1 });
    for (const [label, environment] of [['KIS 전략 평가 확인', 'kis-paper'], ['DEMO 전략 확인', 'demo']] as const) {
      const link = page.getByRole('link', { name: label, exact: true });
      await expect(link).toBeInViewport({ ratio: 1 });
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
  await expect(demo.getByText('현재가 누락 1종목 · 전체 합계 평가 불가')).toBeVisible();
  await expect(kis.getByText('0원', { exact: true }).first()).toBeVisible();
  await expect(kis.getByText('미체결 미확인', { exact: false })).toBeVisible();
  await expect(kis.getByText('주문 최종 전체 성공 없음')).toBeVisible();
  await expect(page.getByText('현재 표시할 중요 알림 없음')).toBeVisible();
  await expect(page.getByRole('heading', { name: '합성 시세 없음' })).toBeVisible();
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

test('Quick Nav는 데드 #id 0건·포커스 이동을 보장하고 오프라인 시 미렌더링 칩을 숨긴다', async ({ page }) => {
  const state = dashboardState();
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.goto('/dashboard');

  const nav = page.getByRole('navigation', { name: '대시보드 빠른 이동' });
  const onlineHrefs = await nav.locator('a').evaluateAll(els => els.map(el => el.getAttribute('href') ?? ''));
  expect(onlineHrefs.length).toBe(6);
  for (const href of onlineHrefs) {
    expect(href.startsWith('#')).toBe(true);
    const id = href.slice(1);
    await expect(page.locator(`#${id}`)).toHaveCount(1);
  }

  // 클릭 시 대상 섹션으로 포커스 이동
  await nav.getByRole('link', { name: '진단 허브', exact: true }).click();
  await expect(page.locator('#dash-diagnostics')).toBeFocused();
  await nav.getByRole('link', { name: '진단 백업', exact: true }).click();
  await expect(page.locator('#dash-backup')).toBeFocused();
  await expect(page.locator('#dash-backup details')).toHaveJSProperty('open', true);

  // 오프라인 시 #dash-market·#dash-watchlist 미렌더링에 맞춰 해당 칩 숨김 + 남은 칩 데드 #id 0건
  await page.route('**/api/state', route => route.abort());
  await page.reload();
  await expect(page.getByLabel('대시보드 거래 상태')).toContainText('상태 미확인');
  const offlineHrefs = await nav.locator('a').evaluateAll(els => els.map(el => el.getAttribute('href') ?? ''));
  expect(offlineHrefs.length).toBeGreaterThan(0);
  expect(offlineHrefs).not.toContain('#dash-market');
  expect(offlineHrefs).not.toContain('#dash-watchlist');
  for (const href of offlineHrefs) {
    const id = href.slice(1);
    await expect(page.locator(`#${id}`)).toHaveCount(1);
  }
});

test('관제 HUD·액션 레이더·시장 관찰·듀얼 매매 준비·관심종목 탐색·진단 허브가 Zero-Mutation으로 동작한다', async ({ page }) => {
  const state = dashboardState();
  state.watchlist = ['005930', '000660', '069500', '036930', '009150'];
  const apiPaths: string[] = [];
  const nonGets: string[] = [];
  page.on('request', req => {
    const url = new URL(req.url());
    if (url.pathname.startsWith('/api/')) apiPaths.push(`${req.method()} ${url.pathname}`);
    if (req.method() !== 'GET') nonGets.push(`${req.method()} ${url.pathname}`);
  });
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.goto('/dashboard');

  // 1) 관제 HUD 4카드
  const hud = page.getByRole('region', { name: '통합 관제 HUD' });
  await expect(hud.locator('.dash-hud-card')).toHaveCount(4);
  await expect(hud).toContainText('로컬 원장 · KIS REST');
  await expect(hud).toContainText('공통 한도');

  // 2) 액션 레이더 (불명·전송 중 1건 -> 긴급 조치 노출)
  const radar = page.getByRole('region', { name: '우선순위 액션 레이더' });
  await expect(radar).toContainText('긴급');
  await expect(radar).toContainText('불명·전송 중 KIS 주문 1건');

  // 3) 시장 관찰: 종목 전환 + 30봉/100봉/전체 구간 + 브레드스
  const market = page.locator('#dash-market');
  await expect(market).toContainText('KODEX 200 · 069500');
  await market.getByRole('group', { name: '합성 종목 선택' }).getByRole('button', { name: 'SK하이닉스', exact: true }).click();
  await expect(market).toContainText('SK하이닉스 · 000660');
  await market.getByRole('group', { name: '시장 차트 구간 선택' }).getByRole('button', { name: '30봉', exact: true }).click();
  await expect(market).toContainText('표시 30봉');
  await market.getByRole('group', { name: '시장 차트 구간 선택' }).getByRole('button', { name: '100봉', exact: true }).click();
  await expect(market).toContainText('표시 100봉');
  await market.getByRole('group', { name: '시장 차트 구간 선택' }).getByRole('button', { name: '전체', exact: true }).click();
  await expect(market).toContainText('표시 120봉');
  await expect(market.getByRole('group', { name: '합성 시장 브레드스' })).toContainText('최고 상승:');

  // 4) 듀얼 환경 매매 준비 상태
  await expect(market).toContainText('예약 제외 가용 현금');
  await expect(market).toContainText('KIS 모의 환경');
  await expect(market.getByRole('link', { name: 'KIS 모의 매매 열기' })).toHaveAttribute('href', '/paper');

  // 5) 관심종목 검색·5종 정렬·보유 배지·합성 미수록 카드
  const watch = page.locator('#dash-watchlist');
  const search = watch.getByRole('searchbox', { name: '관심종목 검색' });
  const sort = watch.getByRole('combobox', { name: '관심종목 정렬' });
  const rows = watch.locator('tbody tr');
  await expect(rows).toHaveCount(3);
  await expect(rows.filter({ hasText: '삼성전자' })).toContainText('DEMO 보유');
  await expect(rows.filter({ hasText: '삼성전자' })).toContainText('KIS 보유');

  await sort.selectOption('change-desc');
  await expect(rows.first()).toContainText('SK하이닉스');
  await sort.selectOption('volume-desc');
  await expect(rows.first()).toContainText('삼성전자');

  await search.fill('SK하이닉스');
  await expect(rows).toHaveCount(1);
  await watch.getByRole('button', { name: '조건 지우기', exact: true }).click();
  await expect(search).toHaveValue('');
  await expect(rows).toHaveCount(3);

  const missingCard = watch.getByRole('group', { name: '합성 미수록 관심종목' });
  await expect(missingCard).toContainText('036930');
  await expect(missingCard).toContainText('009150');
  await expect(missingCard.getByRole('link', { name: 'KIS 모의' }).first()).toHaveAttribute('href', '/paper?code=036930');

  // 6) 통합 진단 허브: KIS 계좌 요약에는 9,999원 미노출, 진단 허브에서만 API 총평가 대조
  await expect(page.getByRole('region', { name: 'KIS 계좌 요약' })).not.toContainText('9,999원');
  const diag = page.getByRole('region', { name: '통합 계좌·위험·전략 진단 허브' });
  await expect(diag).toContainText('API 총평가 9,999원');
  await expect(diag).toContainText('불명·전송 중 주문 대조 필요');

  expect(nonGets).toEqual([]);
  // 기존 <MorningPortfolio hideEmpty />의 GET /api/morning 외 대시보드 신규 추가 API 호출 0건
  expect(apiPaths.every(entry => entry === 'GET /api/state' || entry === 'GET /api/morning')).toBe(true);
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
  test(`대시보드 ${viewport.width}px 로드 완료 후 첫 뷰포트 ratio:1 및 가로 오버플로 0px와 POST 0건을 유지한다`, async ({ page }) => {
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

    // 로드 완료 랜드마크 대기
    const demo = page.getByRole('region', { name: 'DEMO 계좌 요약' });
    const kis = page.getByRole('region', { name: 'KIS 계좌 요약' });
    await expect(demo.getByText('1,300원', { exact: true })).toBeInViewport({ ratio: 1 });
    await expect(kis.getByText('2,600원', { exact: true })).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole('link', { name: '위험 경고 · 원인 화면' })).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole('link', { name: 'DEMO 전략 확인', exact: true })).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole('link', { name: 'KIS 전략 평가 확인', exact: true })).toBeInViewport({ ratio: 1 });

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

test('진입·폴링·도움말·필터·정렬·백업은 POST 0건이고 관심종목 별표 명시 클릭 시 POST /api/watchlist 1건만 전송한다', async ({ page }) => {
  await page.clock.install();
  const state = dashboardState();
  const posts: { path: string; body: unknown }[] = [];
  page.on('request', req => {
    if (req.method() !== 'GET') {
      posts.push({ path: new URL(req.url()).pathname, body: req.postDataJSON() });
    }
  });
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.route('**/api/watchlist', async route => {
    const body = route.request().postDataJSON() as { code: string };
    state.watchlist = state.watchlist.includes(body.code)
      ? state.watchlist.filter(c => c !== body.code)
      : [...state.watchlist, body.code];
    state.revision += 1;
    await route.fulfill({ json: { message: '관심종목을 업데이트했습니다.' } });
  });

  await page.goto('/dashboard');
  await expect(page.getByRole('region', { name: '통합 관제 HUD' })).toBeVisible();

  // 3초 폴링 + 도움말 정정 문구 확인 + Quick Nav + 필터·정렬 + 로컬 진단 백업 => POST 0건
  const polled = page.waitForResponse('**/api/state');
  await page.clock.fastForward(3500);
  await polled;

  await page.getByRole('button', { name: '사용방법 도움말', exact: true }).click();
  const help = page.getByRole('region', { name: '대시보드 사용방법 도움말' });
  await expect(help).toContainText('POST /api/watchlist');
  await expect(help).toContainText('MorningPortfolio');
  await page.keyboard.press('Escape');

  await page.getByRole('navigation', { name: '대시보드 빠른 이동' }).getByRole('link', { name: '관심종목·워크플로', exact: true }).click();
  const watch = page.locator('#dash-watchlist');
  await watch.getByRole('searchbox', { name: '관심종목 검색' }).fill('삼성');
  await watch.getByRole('combobox', { name: '관심종목 정렬' }).selectOption('price-desc');
  await watch.getByRole('button', { name: '조건 지우기', exact: true }).click();

  await page.locator('.dash-backup-details summary').click();
  const [dl] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: '진단 JSON 저장', exact: true }).click(),
  ]);
  expect(dl.suggestedFilename()).toMatch(/^gon-stock03-dashboard-diagnostic-/);
  expect(posts).toEqual([]);

  // 관심종목 별표 버튼 명시 클릭 -> POST /api/watchlist 정확히 1건만 전송
  await watch.getByRole('button', { name: '삼성전자 관심 해제', exact: true }).click();
  await expect.poll(() => posts.length).toBe(1);
  expect(posts).toEqual([{ path: '/api/watchlist', body: { code: '005930' } }]);
});

test('최신 아님(!currentBalance) KIS 잔고는 KIS 이전 보유 배지·진단 허브 경고·백업 stale-previous로 명확히 구분한다', async ({ page }) => {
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

  // 1) InstrumentTable: 'KIS 이전 보유' 배지 표시 + 단독 'KIS 보유' 미표시
  const samsungRow = page.locator('#dash-watchlist tbody tr').filter({ hasText: '삼성전자' });
  const staleBadge = samsungRow.getByText('KIS 이전 보유', { exact: true });
  await expect(staleBadge).toBeVisible();
  await expect(staleBadge).toHaveAttribute('title', '이전 전체 성공 KIS 잔고 기준 · 최신 아님');
  await expect(samsungRow.getByText('KIS 보유', { exact: true })).toHaveCount(0);

  // 2) #dash-diagnostics: 배분·totalEquity 대조 모두 '이전 전체 성공값 · 최신 아님' 및 KST 시각 표시 (KIS 계좌 요약은 9,999원 미노출 유지)
  await expect(page.getByRole('region', { name: 'KIS 계좌 요약' })).not.toContainText('9,999원');
  const allocCard = page.getByRole('article', { name: '계좌 자산 배분 대조 카드' });
  await expect(allocCard).toContainText('이전 전체 성공값 · 최신 아님');
  await expect(allocCard).toContainText('2026-11-20 10:00:00 KST');
  await expect(allocCard.locator('.dash-diag-list dd')).toContainText('API 총평가 9,999원');
  await expect(allocCard.locator('.dash-diag-list dd')).toContainText('이전 전체 성공값 · 최신 아님');
  await expect(allocCard.locator('.dash-diag-list dd')).toContainText('2026-11-20 10:00:00 KST');

  // 3) 로컬 진단 백업 JSON(stale-previous) & Markdown 경고 문구 검증
  const { readFile } = await import('node:fs/promises');
  await page.locator('.dash-backup-details summary').click();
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
