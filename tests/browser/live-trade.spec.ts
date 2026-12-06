import { test, expect, type Page } from '@playwright/test';
import { snapshot } from '../snapshot';

const market = (code = '005930', price = 190300) => ({
  quote: { code, price, change: -3.3, upper: 255800, lower: 137800, tickSize: 100, stopped: false, volume: 15771834, receivedAt: new Date().toISOString() },
  bars: [{ date: '20261113', close: 206000 }, { date: '20261116', close: 196800 }, { date: '20261117', close: price }],
});
const orderbook = (code = '005930', midPrice = 190300) => ({
  code,
  asks: Array.from({ length: 10 }, (_, idx) => ({
    level: idx + 1,
    price: midPrice + (idx + 1) * 100,
    qty: (idx + 1) * 1000,
  })),
  bids: Array.from({ length: 10 }, (_, idx) => ({
    level: idx + 1,
    price: midPrice - idx * 100,
    qty: (idx + 1) * 1200,
  })),
  totalAskQty: 55_000,
  totalBidQty: 66_000,
  asprTime: '101530',
  observedAt: new Date().toISOString(),
  expectedPrice: midPrice,
});
const intraday = (code = '005930', basePrice = 190300) => ({
  code,
  sessionDate: '20261117',
  clampedHour: '103000',
  bars: [
    { date: '20261117', time: '102700', open: basePrice - 300, high: basePrice - 100, low: basePrice - 400, close: basePrice - 200, volume: 12_000 },
    { date: '20261117', time: '102800', open: basePrice - 200, high: basePrice + 100, low: basePrice - 300, close: basePrice, volume: 18_500 },
    { date: '20261117', time: '102900', open: basePrice, high: basePrice + 300, low: basePrice - 100, close: basePrice + 200, volume: 21_000 },
  ],
  observedAt: new Date().toISOString(),
});
async function mockAuxKis(page: Page) {
  await page.route('**/api/kis/orderbook', route => {
    const { code } = route.request().postDataJSON() as { code: string };
    return route.fulfill({ json: orderbook(code) });
  });
  await page.route('**/api/kis/intraday', route => {
    const { code } = route.request().postDataJSON() as { code: string };
    return route.fulfill({ json: intraday(code) });
  });
}
async function local(page: Page) {
  await page.route('**/api/state', async route => {
    const state = snapshot();
    state.status.staleAfterMs = 3_600_000;
    await route.fulfill({ json: state });
  });
  await mockAuxKis(page);
}

test('trade defaults to actual KIS quote and dated bars without demo money or order transmission', async ({ page }) => {
  await local(page); const posts: string[] = [];
  page.on('request', r => { if (r.method() === 'POST') posts.push(new URL(r.url()).pathname); });
  await page.route('**/api/kis/market', route => route.fulfill({ json: market() }));
  await page.goto('/trade');
  await expect(page.getByLabel('실제 현재가')).toHaveText('190,300원');
  await expect(page.getByRole('img', { name: '005930 KIS 수정 일봉 종가 3개' })).toBeVisible();
  await expect(page.getByRole('region', { name: '실시간 10단계 호가·잔량' })).toContainText('총 매도 잔량');
  await expect(page.getByText('2026-11-17', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '실제 시세', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('link', { name: 'KIS 모의 주문 화면' })).toHaveAttribute('href', '/paper?code=005930');
  await expect(page.getByLabel('주문 가격 (원)')).toHaveCount(0);
  await expect(page.locator('main')).not.toContainText('72,800');
  await expect(page.locator('main')).not.toContainText('8,341,000');
  expect(posts).toEqual(['/api/kis/market', '/api/kis/orderbook']);
});

test('initial quote failure has no synthetic fallback and manual retry recovers', async ({ page }) => {
  await local(page); let fail = true;
  await page.route('**/api/kis/market', route => fail ? route.fulfill({ status: 503, body: 'private-upstream-detail' }) : route.fulfill({ json: market() }));
  await page.goto('/trade');
  await expect(page.getByRole('alert')).toContainText('현재가·일봉을 조회하지 못했습니다');
  await expect(page.getByLabel('실제 시세 상태')).toContainText('수신값 없음');
  await expect(page.getByLabel('실제 현재가')).toHaveCount(0);
  await expect(page.locator('main')).not.toContainText('72,800');
  await expect(page.locator('main')).not.toContainText('private-upstream-detail');
  fail = false; await page.getByRole('button', { name: '시세 다시 조회' }).click();
  await expect(page.getByLabel('실제 현재가')).toHaveText('190,300원');
});

test('polling updates the actual quote and a failed refresh preserves a visibly old value', async ({ page }) => {
  await page.clock.install(); await local(page); let price = 190300; let fail = false; let calls = 0;
  await page.route('**/api/kis/market', route => { calls++; return fail ? route.fulfill({ status: 500, json: {} }) : route.fulfill({ json: market('005930', price) }); });
  await page.goto('/trade'); await expect(page.getByLabel('실제 현재가')).toHaveText('190,300원');
  price = 191000; await page.clock.fastForward(16000);
  await expect(page.getByLabel('실제 현재가')).toHaveText('191,000원');
  fail = true; await page.clock.fastForward(16000);
  await expect(page.getByRole('alert')).toContainText('현재가·일봉을 조회하지 못했습니다');
  await expect(page.getByLabel('실제 현재가')).toHaveText('191,000원');
  await expect(page.getByLabel('실제 시세 상태')).toContainText('이전 수신값 · 최신 아님');
  const failedCalls = calls; await page.clock.fastForward(60000); expect(calls).toBe(failedCalls);
});

test('late response from a previous code cannot replace the selected stock', async ({ page }) => {
  await local(page); let release!: () => void; let oldFinished = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/kis/market', async route => {
    const { code } = route.request().postDataJSON();
    if (code === '005930') { await gate; await route.fulfill({ json: market() }).catch(() => {}); oldFinished = true; }
    else await route.fulfill({ json: market(code, 1080000) });
  });
  const first = page.waitForRequest('**/api/kis/market');
  await page.goto('/trade'); await first;
  await page.getByLabel('실제 시세 종목', { exact: true }).selectOption('000660');
  await expect(page.getByLabel('실제 현재가')).toHaveText('1,080,000원'); release();
  await expect.poll(() => oldFinished).toBe(true);
  await expect(page.getByRole('link', { name: 'KIS 모의 주문 화면' })).toHaveAttribute('href', '/paper?code=000660');
  await expect(page.getByLabel('실제 현재가')).toHaveText('1,080,000원');
});

for (const invalid of ['code', 'bars']) {
  test(`trade rejects mismatched ${invalid} data without showing demo prices`, async ({ page }) => {
    await local(page); const result = market();
    if (invalid === 'code') result.quote.code = '000660'; else result.bars[1].date = result.bars[0].date;
    await page.route('**/api/kis/market', route => route.fulfill({ json: result }));
    await page.goto('/trade');
    await expect(page.getByRole('alert')).toContainText('시세 응답의 종목·가격·일봉을 확인하지 못했습니다');
    await expect(page.getByLabel('실제 현재가')).toHaveCount(0);
  });
}

test('invalid code does not silently switch or call KIS and a direct valid code is preserved', async ({ page }) => {
  await local(page); const calls: string[] = [];
  await page.route('**/api/kis/market', route => { const { code } = route.request().postDataJSON(); calls.push(code); return route.fulfill({ json: market(code) }); });
  await page.goto('/trade?code=wrong');
  await expect(page.getByText('숫자 6자리 종목코드를 입력하세요.', { exact: true })).toBeVisible();
  expect(calls).toEqual([]);
  await page.getByLabel('실제 시세 종목코드').fill('012345');
  await page.getByRole('button', { name: '종목 조회', exact: true }).click();
  await expect(page.getByLabel('실제 현재가')).toHaveText('190,300원');
  expect(calls).toEqual(['012345']);
  await expect(page.getByRole('link', { name: 'KIS 모의 주문 화면' })).toHaveAttribute('href', '/paper?code=012345');
});

test('hidden page pauses price requests and re-entry fetches fresh data', async ({ page }) => {
  await page.clock.install(); await local(page); let calls = 0;
  await page.route('**/api/kis/market', route => { calls++; return route.fulfill({ json: market() }); });
  await page.goto('/trade'); await expect(page.getByLabel('실제 현재가')).toHaveText('190,300원');
  await page.evaluate(() => { Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' }); document.dispatchEvent(new Event('visibilitychange')); });
  const before = calls; await page.clock.fastForward(60000); expect(calls).toBe(before);
  await expect(page.getByLabel('실제 시세 상태')).toContainText('자동 조회 일시정지');
  await page.evaluate(() => { Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' }); document.dispatchEvent(new Event('visibilitychange')); });
  await expect.poll(() => calls).toBe(before + 1);
});

test('demo is explicit, keeps its environment on stock changes and never requests KIS', async ({ page }) => {
  await local(page); let calls = 0;
  await page.route('**/api/kis/market', route => { calls++; return route.fulfill({ json: market() }); });
  await page.goto('/trade?mode=demo');
  await expect(page.getByRole('button', { name: 'DEMO 연습', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await page.getByLabel('트레이딩 종목').selectOption('000660');
  await expect(page).toHaveURL(/mode=demo/);
  await expect(page.getByLabel('주문 가격 (원)')).toBeVisible(); expect(calls).toBe(0);
  await page.getByRole('button', { name: '실제 시세', exact: true }).click();
  await expect(page.getByLabel('주문 가격 (원)')).toHaveCount(0);
});

for (const width of [320, 1440]) {
  test(`actual trade fits ${width}px without horizontal overflow`, async ({ page }) => {
    await local(page); await page.route('**/api/kis/market', route => route.fulfill({ json: market() }));
    await page.setViewportSize({ width, height: 900 }); await page.goto('/trade');
    await expect(page.getByLabel('실제 현재가')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  });
}

test('trusted API client errors preserve rate-limit recovery instructions', async ({ page }) => {
  await local(page);
  await page.route('**/api/kis/market', route => route.fulfill({ status: 400, json: { error: '인증 재시도 대기 중입니다. 1분 후 다시 확인하세요.' } }));
  await page.goto('/trade');
  await expect(page.getByRole('alert')).toContainText('1분 후 다시 확인하세요.');
  await expect(page.getByLabel('실제 현재가')).toHaveCount(0);
});

test('local connection loss pauses quotes and recovery resumes without orders', async ({ page }) => {
  await page.clock.install(); let failed = false; let calls = 0;
  await page.route('**/api/state', route => failed ? route.fulfill({ status: 503, json: {} }) : route.fulfill({ json: snapshot() }));
  await mockAuxKis(page);
  await page.route('**/api/kis/market', route => { calls++; return route.fulfill({ json: market() }); });
  await page.goto('/trade'); await expect(page.getByLabel('실제 현재가')).toHaveText('190,300원');
  failed = true; const response = page.waitForResponse('**/api/state'); await page.clock.fastForward(3500); await response;
  await expect(page.getByLabel('실제 시세 상태')).toHaveText('로컬 서버 연결 대기');
  await expect(page.getByRole('button', { name: '시세 다시 조회' })).toBeDisabled(); expect(calls).toBe(1);
  failed = false; await page.getByRole('button', { name: '다시 확인', exact: true }).click();
  await expect.poll(() => calls).toBe(2);
  await expect(page.getByLabel('실제 시세 상태')).toHaveText('수신 완료');
});

for (const offset of [-120_000, 120_000]) {
  test(`uses server time for fresh and aged KRX quotes with device offset ${offset}`, async ({ page }) => {
    const state = snapshot();
    // Keep common availability independent from the quote clock under test (#157).
    state.status.staleAfterMs = 3_600_000;
    const serverTime = Date.parse(state.status.observedAt!);
    await page.clock.install({ time: new Date(serverTime + offset) });
    await page.route('**/api/state', route => route.fulfill({ json: state }));
    await mockAuxKis(page);
    const value = market();
    value.quote.receivedAt = new Date(serverTime - 26_000).toISOString();
    await page.route('**/api/kis/market', route => route.fulfill({ json: value }));
    await page.goto('/trade');
    await expect(page.getByLabel('실제 시세 상태')).toHaveText('수신 완료');
    await expect(page.locator('.trade-quote-time time')).toHaveAttribute('datetime', value.quote.receivedAt);
    await page.clock.fastForward(5500);
    await expect(page.getByLabel('실제 시세 상태')).toHaveText('이전 수신값 · 최신 아님');
    value.quote.receivedAt = new Date(serverTime - 45_000).toISOString();
    await page.getByRole('button', { name: '시세 다시 조회' }).click();
    await expect(page.locator('.trade-quote-time time')).toHaveAttribute('datetime', value.quote.receivedAt);
    await expect(page.getByLabel('실제 시세 상태')).toHaveText('이전 수신값 · 최신 아님');
  });
}

test('keyboard range preserves actual count, code and return URL without extra market reads', async ({ page }) => {
  await local(page);
  const posts: string[] = [];
  page.on('request', r => { if (r.method() === 'POST') posts.push(new URL(r.url()).pathname); });
  await page.route('**/api/kis/market', route => route.fulfill({ json: market(route.request().postDataJSON().code) }));
  await page.goto('/trade?code=000660&range=bad');
  const range = page.getByRole('group', { name: '일봉 범위' });
  await expect(range.getByRole('button', { name: '60일봉' })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('region', { name: '실시간 10단계 호가·잔량' })).toContainText('총 매도 잔량');
  await range.getByRole('button', { name: '60일봉' }).press('Enter');
  await expect(page).toHaveURL(/range=60/);
  for (const n of [20, 60, 100]) {
    const button = range.getByRole('button', { name: n + '일봉' });
    await button.focus(); await page.keyboard.press('Space');
    await expect(button).toBeFocused();
    await expect(page).toHaveURL(new RegExp('range=' + n));
    await expect(page.getByText(`KIS 수정 종가 · 3개 거래일 (선택 ${n}일) · 마지막 거래일 2026-11-17`)).toBeVisible();
  }
  expect(posts).toEqual(['/api/kis/market', '/api/kis/orderbook']);
  await page.reload();
  await expect(range.getByRole('button', { name: '100일봉' })).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('link', { name: 'KIS 모의 주문 화면' }).press('Enter');
  await expect(page).toHaveURL(/\/paper\?code=000660$/);
  await page.goBack();
  await expect(range.getByRole('button', { name: '100일봉' })).toHaveAttribute('aria-pressed', 'true');
  expect(posts.every(path => path === '/api/kis/market' || path === '/api/kis/orderbook')).toBe(true);
  expect(posts).not.toContain('/api/kis/intraday');
});

test('partial local state retains labeled previous quote and blocks retry', async ({ page }) => {
  const state = snapshot();
  await page.clock.install();
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await mockAuxKis(page);
  await page.route('**/api/kis/market', route => route.fulfill({ json: market() }));
  await page.goto('/trade'); await expect(page.getByLabel('실제 현재가')).toBeVisible();
  state.status.phase = 'partial'; state.status.complete = false;
  const response = page.waitForResponse('**/api/state'); await page.clock.fastForward(3500); await response;
  await expect(page.getByLabel('실제 시세 상태')).toHaveText('로컬 서버 연결 대기');
  await expect(page.locator('.quote').getByText('이전 수신값')).toBeVisible();
  await expect(page.getByRole('button', { name: '시세 다시 조회' })).toBeDisabled();
});

test('trade help panel toggles 4 WAI-ARIA tabs with keyboard and restores focus on close', async ({ page }) => {
  await local(page);
  await page.route('**/api/kis/market', route => route.fulfill({ json: market() }));
  await page.goto('/trade');
  const toggle = page.getByRole('button', { name: '사용방법 도움말', exact: true });
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  const region = page.getByRole('region', { name: '트레이딩 사용방법 도움말' });
  await expect(region).toBeVisible();
  const tablist = region.getByRole('tablist', { name: '트레이딩 도움말 분류' });
  const tabs = ['처음부터 따라하기', '시세·호가·차트 사전', '주문·한도·체결 사전', '환경별 차이·FAQ'];
  const firstTab = tablist.getByRole('tab', { name: tabs[0] });
  await expect(firstTab).toHaveAttribute('aria-selected', 'true');
  await firstTab.focus();
  await page.keyboard.press('ArrowRight');
  await expect(tablist.getByRole('tab', { name: tabs[1] })).toBeFocused();
  await expect(tablist.getByRole('tab', { name: tabs[1] })).toHaveAttribute('aria-selected', 'true');
  await expect(region.getByRole('tabpanel')).toContainText('가격제한폭 위치');
  await page.keyboard.press('ArrowRight');
  await expect(tablist.getByRole('tab', { name: tabs[2] })).toHaveAttribute('aria-selected', 'true');
  await expect(region.getByRole('tabpanel')).toContainText('공통 4대 위험 한도');
  await page.keyboard.press('End');
  await expect(tablist.getByRole('tab', { name: tabs[3] })).toBeFocused();
  await expect(tablist.getByRole('tab', { name: tabs[3] })).toHaveAttribute('aria-selected', 'true');
  await expect(region.getByRole('tabpanel')).toContainText('Zero-Synthetic-Fallback');
  await page.keyboard.press('Home');
  await expect(firstTab).toBeFocused();
  await expect(firstTab).toHaveAttribute('aria-selected', 'true');
  await region.getByRole('button', { name: '닫기', exact: true }).click();
  await expect(region).toHaveCount(0);
  await expect(toggle).toBeFocused();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
});

test('live trade renders quote band metrics, trend/SMA summary, and explicit watchlist actions without extra initial POSTs', async ({ page }) => {
  const state = snapshot();
  state.status.staleAfterMs = 3_600_000;
  state.watchlist = ['005930', '000660', '069500', '035420', '00088K'];
  const posts: { path: string; body: unknown }[] = [];
  page.on('request', r => {
    if (r.method() === 'POST') posts.push({ path: new URL(r.url()).pathname, body: r.postDataJSON() });
  });
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await mockAuxKis(page);
  await page.route('**/api/watchlist', async route => {
    const { code } = route.request().postDataJSON();
    state.watchlist = state.watchlist.includes(code)
      ? state.watchlist.filter(c => c !== code)
      : [...state.watchlist, code];
    state.revision++;
    await route.fulfill({ json: { state } });
  });
  const bars65 = Array.from({ length: 65 }, (_, i) => {
    const d = new Date(Date.UTC(2026, 7, 1 + i));
    const date = d.toISOString().slice(0, 10).replaceAll('-', '');
    return { date, close: 150000 + i * 500 };
  });
  await page.route('**/api/kis/market', route => {
    const { code } = route.request().postDataJSON();
    if (code === '005930') {
      return route.fulfill({
        json: {
          quote: { code, price: 182000, change: 1.25, upper: 234000, lower: 126000, tickSize: 100, stopped: false, liquidation: false, volume: 12345678, sector: '전기전자', receivedAt: new Date().toISOString() },
          bars: bars65,
        },
      });
    }
    if (code === '035420') {
      return route.fulfill({
        json: {
          quote: { code, price: 187200, change: 0, upper: 0, lower: 0, tickSize: 500, stopped: false, receivedAt: new Date().toISOString() },
          bars: [{ date: '20261116', close: 187200 }, { date: '20261117', close: 187200 }],
        },
      });
    }
    return route.fulfill({ json: market(code, 210000) });
  });
  await page.goto('/trade');
  await expect(page.getByLabel('실제 현재가')).toHaveText('182,000원');
  await expect(page.getByRole('region', { name: '실시간 10단계 호가·잔량' })).toContainText('총 매도 잔량');
  expect(posts.map(p => p.path)).toEqual(['/api/kis/market', '/api/kis/orderbook']);
  await expect(page.locator('main')).not.toContainText('72,800');
  await expect(page.locator('main')).not.toContainText('8,341,000');

  const metrics = page.getByLabel('실제 호가 및 가격제한폭 요약');
  await expect(metrics).toContainText('234,000원');
  await expect(metrics).toContainText('126,000원');
  await expect(metrics).toContainText('100원');
  await expect(metrics).toContainText('52%');
  await expect(metrics.locator('.trade-band-meter')).toHaveCount(1);
  await expect(metrics).toContainText('12,345,678주');
  await expect(metrics).toContainText('전기전자 · 정상 거래');

  const trend = page.getByLabel('선택 구간 일봉 추세 요약');
  await expect(trend).toContainText('선택 구간 수익률');
  await expect(trend).toContainText('최고 182,000원');
  await expect(trend).toContainText('20일 이동평균 (SMA 20)');
  await expect(trend).not.toContainText('표본 부족 (20거래일 미만)');
  await expect(trend).toContainText('60일 이동평균 (SMA 60)');
  await expect(trend).not.toContainText('표본 부족 (60거래일 미만)');

  const chips = page.getByRole('group', { name: '관심종목 빠른 선택' });
  await expect(chips.getByRole('button', { name: /삼성전자/ })).toHaveAttribute('aria-pressed', 'true');
  const nonNumericChip = chips.getByRole('button', { name: /00088K/ });
  await expect(nonNumericChip).toBeDisabled();
  await expect(nonNumericChip).toContainText('숫자 코드만 조회');

  // liquidation 미제공(undefined) 시 '정리매매 미제공' 구분 확인
  await chips.getByRole('button', { name: /SK하이닉스/ }).click();
  await expect(page).toHaveURL(/code=000660/);
  await expect(page.getByLabel('실제 현재가')).toHaveText('210,000원');
  await expect(metrics).toContainText('미제공 · 정리매매 미제공');
  await expect(trend).toContainText('표본 부족 (20거래일 미만)');
  await expect(trend).toContainText('표본 부족 (60거래일 미만)');

  // 무효 가격제한폭(upper=0, lower=0) 시 '계산 불가' 표시 및 게이지 바 미노출 확인
  await chips.getByRole('button', { name: /NAVER/ }).click();
  await expect(page).toHaveURL(/code=035420/);
  await expect(page.getByLabel('실제 현재가')).toHaveText('187,200원');
  await expect(metrics).toContainText('계산 불가');
  await expect(metrics.locator('.trade-band-meter')).toHaveCount(0);
  await expect(metrics).not.toContainText('상단 여유');
  await expect(metrics).not.toContainText('하단 여유');

  const watchToggle = page.getByRole('button', { name: '관심종목 해제', exact: true });
  await watchToggle.click();
  await expect(page.getByRole('button', { name: '관심종목 등록', exact: true })).toBeVisible();
  expect(posts.some(p => p.path === '/api/watchlist')).toBe(true);
  expect(posts.filter(p => p.path === '/api/kis/market').every(p => /^\d{6}$/.test((p.body as { code: string }).code))).toBe(true);
});

test('live trade workspace diagnostic hub renders KIS holdings, paperRisk fallback, links, and fits 320-1440px', async ({ page }) => {
  const state = snapshot();
  state.status.staleAfterMs = 3_600_000;
  state.connection.balance = {
    cash: 5_000_000,
    totalEquity: 7_000_000,
    positions: [{ code: '005930', name: '삼성전자', qty: 10, sellable: 8, average: 185000.5, price: 190300 }],
  };
  state.strategies.push({
    id: 'kis-1', name: 'KIS 모의 삼성 전략', code: '005930', fast: 5, slow: 20, qty: 1,
    active: true, lastSignal: 'hold', lastTick: 0, environment: 'kis-paper',
  });
  state.journal.push({ id: 'j-1', date: new Date().toISOString(), code: '005930', text: '실제 시세 점검 메모' });
  let offline = false;
  await page.route('**/api/state', route => offline ? route.fulfill({ status: 503, json: {} }) : route.fulfill({ json: state }));
  await mockAuxKis(page);
  await page.route('**/api/kis/market', route => route.fulfill({ json: market('005930', 190300) }));

  await page.goto('/trade');
  await expect(page.getByLabel('실제 현재가')).toHaveText('190,300원');
  const hub = page.getByLabel('선택 종목 KIS 모의 매매 및 워크스페이스 현황');
  await expect(hub).toContainText('보유 10주 · 주문가능 8주 · 평단 185,000.5원');
  await expect(hub).toContainText('+52,995원');
  await expect(hub).toContainText('긴급정지 꺼짐 (정상)');
  await expect(hub).toContainText('불명·전송 중 미확인');
  await expect(hub).toContainText('저장 1개 · 실행 중 1개');
  await expect(hub).toContainText('기록 1건');
  await expect(hub.getByRole('link', { name: 'KIS 모의 매매·원장 대조 ↗' })).toHaveAttribute('href', '/paper?code=005930');
  await expect(hub.getByRole('link', { name: 'KIS 전략 스튜디오 ↗' })).toHaveAttribute('href', '/strategies?environment=kis-paper');
  await expect(hub.getByRole('link', { name: '일봉 백테스트 ↗' })).toHaveAttribute('href', '/backtest');
  await expect(hub.getByRole('link', { name: '매매일지 기록 ↗' })).toHaveAttribute('href', '/journal');
  await expect(page.getByRole('link', { name: 'KIS 모의 주문 화면' })).toHaveCount(1);

  state.paperRisk = { day: '20261117', baselineEquity: 7_000_000, unresolvedCount: 2, orders: null };
  state.revision++;
  await page.reload();
  await expect(hub).toContainText('불명·전송 중 2건');

  for (const width of [320, 390, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `live-${width}`).toBe(true);
  }

  offline = true;
  await page.reload();
  await expect(hub).toContainText('상태 미확인');
  await expect(hub).not.toContainText('불명·전송 중 2건');
});

test('live trade shows KRX session badge, KIS holdings quick chips, tick reference bar, and pre-trade guards without demo cash', async ({ page }) => {
  const state = snapshot();
  state.status.staleAfterMs = 3_600_000;
  state.status.observedAt = '2026-11-30T08:30:00.000Z'; // 17:30 KST (장후·장외)
  state.status.lastSuccessAt = state.status.observedAt;
  state.connection.balance = {
    cash: 5_000_000,
    totalEquity: 7_000_000,
    positions: [
      { code: '005930', name: '삼성전자', qty: 10, sellable: 10, average: 185000, price: 190300 },
      { code: '000660', name: 'SK하이닉스', qty: 2, sellable: 2, average: 200000, price: 210000 },
    ],
  };
  await page.clock.install({ time: new Date('2026-11-30T08:30:00.000Z') });
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await mockAuxKis(page);
  await page.route('**/api/kis/market', route => {
    const { code } = route.request().postDataJSON();
    return route.fulfill({ json: market(code, code === '000660' ? 210000 : 190300) });
  });

  await page.goto('/trade');
  await expect(page.getByLabel('실제 현재가')).toHaveText('190,300원');
  await expect(page.getByLabel('KRX 장 상태')).toHaveText('장후 · 장외');
  await expect(page.getByRole('region', { name: 'KIS 거래 전 안전 점검' })).toContainText('정규장(09:00~15:30 KST)이 종료');

  const tickGuide = page.getByRole('group', { name: '호가 단위 지정가 참고' });
  await expect(tickGuide).toContainText('190,100원');
  await expect(tickGuide).toContainText('190,300원');
  await expect(tickGuide).toContainText('190,500원');

  const hub = page.getByLabel('선택 종목 KIS 모의 매매 및 워크스페이스 현황');
  await expect(hub).toContainText('5,000,000원');
  await expect(hub).toContainText('1회 한도·수동 상한 내 최대 5주');
  await expect(page.locator('main')).not.toContainText('8,341,000');

  const holdingsBar = page.getByRole('group', { name: 'KIS 보유 종목 빠른 선택' });
  await holdingsBar.getByRole('button', { name: /SK하이닉스/ }).click();
  await expect(page).toHaveURL(/code=000660/);
  await expect(page.getByLabel('실제 현재가')).toHaveText('210,000원');
});

test('inline tooltips, contextual quote error cause/solution, help shortcuts, and compact-help persistence work', async ({ page }) => {
  await local(page);
  let failQuote = false;
  await page.route('**/api/kis/market', route =>
    failQuote
      ? route.fulfill({ status: 400, json: { error: '인증 재시도 대기 중입니다. 1분 후 다시 확인하세요.' } })
      : route.fulfill({ json: market() }),
  );
  await page.goto('/trade');
  await expect(page.getByLabel('실제 현재가')).toHaveText('190,300원');

  // 1) 인라인 툴팁: 클릭/키보드 열기 및 Escape 닫기
  const tickTipBtn = page.getByRole('button', { name: '호가 단위 도움말', exact: true });
  await expect(tickTipBtn).toBeVisible();
  await tickTipBtn.click();
  await expect(page.getByRole('tooltip')).toContainText('지정가 주문 시 허용되는 최소 가격 간격');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('tooltip')).toHaveCount(0);

  // 2) 도움말 패널 내 단축키 안내 확인 및 Escape 닫기 + 포커스 복원
  const helpToggle = page.getByRole('button', { name: '사용방법 도움말', exact: true });
  await helpToggle.click();
  const helpRegion = page.getByRole('region', { name: '트레이딩 사용방법 도움말' });
  await expect(helpRegion.getByRole('region', { name: '트레이딩 키보드 단축키 안내' })).toBeVisible();
  await helpRegion.getByRole('tab', { name: '처음부터 따라하기' }).focus();
  await page.keyboard.press('Escape');
  await expect(helpRegion).toHaveCount(0);
  await expect(helpToggle).toBeFocused();

  // 3) 힌트 간소화 토글 ON -> 인라인 툴팁 숨김 & 새로고침 후 영속화 유지
  const compactToggle = page.getByRole('button', { name: /힌트 간소화/ });
  await expect(compactToggle).toHaveAttribute('aria-pressed', 'false');
  await compactToggle.click();
  await expect(compactToggle).toHaveAttribute('aria-pressed', 'true');
  await expect(tickTipBtn).toHaveCount(0);
  await page.reload();
  await expect(page.getByLabel('실제 현재가')).toHaveText('190,300원');
  await expect(page.getByRole('button', { name: /힌트 간소화/ })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('button', { name: '호가 단위 도움말', exact: true })).toHaveCount(0);

  // 4) 시세 오류 시 원인 + 해결 방법 맥락형 안내 표시
  failQuote = true;
  await page.getByRole('button', { name: '시세 다시 조회' }).click();
  const alertBox = page.getByRole('alert');
  await expect(alertBox).toContainText('원인');
  await expect(alertBox).toContainText('호출량 제한');
  await expect(alertBox).toContainText('해결');
});

test('live trade terminal KPI strip, keyboard shortcuts (R/1/2/3/?), input focus guard, and responsive fit work', async ({ page }) => {
  await local(page);
  let calls = 0;
  await page.route('**/api/kis/market', route => {
    calls++;
    return route.fulfill({ json: market() });
  });
  await page.goto('/trade');
  await expect(page.getByLabel('실제 현재가')).toHaveText('190,300원');
  expect(calls).toBe(1);

  const kpiStrip = page.getByRole('region', { name: '실제 시세 핵심 지표 요약' });
  await expect(kpiStrip).toBeVisible();
  await expect(kpiStrip).toContainText('190,300원');
  const tabular = await page.getByLabel('실제 현재가').evaluate(el => getComputedStyle(el).fontVariantNumeric);
  expect(tabular).toContain('tabular-nums');

  // 종목코드 입력창 포커스 중에는 R/1/? 단축키 차단
  await page.locator('.trade-stock-picker summary').click();
  const codeInput = page.getByLabel('실제 시세 종목코드');
  await codeInput.focus();
  await page.keyboard.press('r');
  await page.keyboard.press('?');
  expect(calls).toBe(1);
  await expect(page.getByRole('region', { name: '트레이딩 사용방법 도움말' })).toHaveCount(0);

  // 비입력 영역에서 R 재조회, 1/3 일봉 범위, ? 도움말 토글 동작
  await page.locator('main h1').click();
  await page.keyboard.press('1');
  await expect(page.getByRole('button', { name: '20일봉', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('3');
  await expect(page.getByRole('button', { name: '100일봉', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('r');
  await expect.poll(() => calls).toBe(2);
  await page.keyboard.press('?');
  await expect(page.getByRole('region', { name: '트레이딩 사용방법 도움말' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('region', { name: '트레이딩 사용방법 도움말' })).toHaveCount(0);

  for (const width of [320, 390, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `live-ui-${width}`).toBe(true);
  }
});

test('audit fixes: KRX boundary ticks, manualMaxQty cap, IME/repeat shortcuts, and WCAG 24px/320px hover+Esc tooltip', async ({ page }) => {
  const state = snapshot();
  state.status.staleAfterMs = 3_600_000;
  state.paperManualMaxQty = 3;
  state.connection.balance = {
    cash: 5_000_000,
    totalEquity: 7_000_000,
    positions: [],
  };
  let calls = 0;
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await mockAuxKis(page);
  await page.route('**/api/kis/market', route => {
    calls++;
    return route.fulfill({
      json: {
        quote: { code: '005930', price: 200_000, change: 1.0, upper: 260_000, lower: 140_000, tickSize: 500, stopped: false, liquidation: false, volume: 1000, sector: '전기·전자', receivedAt: new Date().toISOString() },
        bars: [{ date: '20261116', close: 198_000 }, { date: '20261117', close: 200_000 }],
      },
    });
  });

  await page.goto('/trade');
  await expect(page.getByLabel('실제 현재가')).toHaveText('200,000원');
  expect(calls).toBe(1);

  // M2: 200,000원 구간 경계 호가 (-2=199,800 / -1=199,900 / 0=200,000 / +1=200,500 / +2=201,000)
  const tickGuide = page.getByRole('group', { name: '호가 단위 지정가 참고' });
  await expect(tickGuide).toContainText('199,800원');
  await expect(tickGuide).toContainText('199,900원');
  await expect(tickGuide).toContainText('200,500원');
  await expect(tickGuide).toContainText('201,000원');

  // m1: paperManualMaxQty=3이 매수가능 참고 수량에도 일관 반영
  await expect(page.getByRole('region', { name: '실제 시세 핵심 지표 요약' })).toContainText('1회 한도·수동 상한 내 최대 3주');

  // m4: role="note" 단축키 힌트 바 및 24x24px 터치 타깃 + hover 후 Escape 닫기
  await expect(page.getByRole('note', { name: '단축키 빠른 힌트' })).toBeVisible();
  const tickTipBtn = page.getByRole('button', { name: '호가 단위 도움말', exact: true });
  const triggerBox = await tickTipBtn.boundingBox();
  expect(triggerBox!.width).toBeGreaterThanOrEqual(24);
  expect(triggerBox!.height).toBeGreaterThanOrEqual(24);
  await tickTipBtn.hover();
  await expect(page.getByRole('tooltip')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('tooltip')).toHaveCount(0);

  // m3: repeat=true 차단 및 한글 IME KeyR 재조회
  await page.evaluate(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', code: 'KeyR', repeat: true, bubbles: true }));
  });
  expect(calls).toBe(1);
  await page.evaluate(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ㄱ', code: 'KeyR', bubbles: true }));
  });
  await expect.poll(() => calls).toBe(2);

  // m4: 320px/390px 좁은 뷰포트에서 툴팁 팝오버가 뷰포트 [0, width] 안으로 완전히 클램프됨
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await tickTipBtn.click();
    const popBox = await page.getByRole('tooltip').boundingBox();
    expect(popBox!.x, `tooltip-left-${width}`).toBeGreaterThanOrEqual(0);
    expect(popBox!.x + popBox!.width, `tooltip-right-${width}`).toBeLessThanOrEqual(width);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `overflow-${width}`).toBe(true);
    await page.keyboard.press('Escape');
  }
});

test('N1: open clamped tooltip stays inside viewport after height-only resize with unchanged horizontal delta', async ({ page }) => {
  await local(page);
  await page.route('**/api/kis/market', route => route.fulfill({ json: market('005930', 190_300) }));
  await page.setViewportSize({ width: 320, height: 844 });
  await page.goto('/trade');
  await expect(page.getByLabel('실제 현재가')).toHaveText('190,300원');

  const tickTipBtn = page.getByRole('button', { name: '호가 단위 도움말', exact: true });
  await tickTipBtn.click();
  const tooltip = page.getByRole('tooltip');
  await expect(tooltip).toBeVisible();

  const readTransformTx = () => tooltip.evaluate(el => {
    const t = getComputedStyle(el).transform;
    if (!t || t === 'none') return 0;
    const match = t.match(/matrix\(([^)]+)\)/);
    return match ? Number(match[1].split(',')[4]) : 0;
  });

  const beforeBox = await tooltip.boundingBox();
  const beforeTx = await readTransformTx();
  expect(beforeTx, 'clamped tooltip must have non-zero horizontal shift before resize').not.toBe(0);
  expect(beforeBox!.x).toBeGreaterThanOrEqual(0);
  expect(beforeBox!.x + beforeBox!.width).toBeLessThanOrEqual(320);

  // 높이만 변경되는 리사이즈(가로 폭 320 유지 -> 동일 delta 계산, React 리렌더 생략 조건)
  await page.setViewportSize({ width: 320, height: 680 });

  await expect(tooltip).toBeVisible();
  const afterBox = await tooltip.boundingBox();
  const afterTx = await readTransformTx();
  expect(afterTx, 'clamped transform must not reset to 0 after height-only resize').toBe(beforeTx);
  expect(afterBox!.x).toBeGreaterThanOrEqual(0);
  expect(afterBox!.x + afterBox!.width).toBeLessThanOrEqual(320);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('P2 orderbook renders 10 levels with tabular-nums, handles empty after-hours without synthetic depth, and isolates 429/503 errors', async ({ page }) => {
  await local(page);
  let obMode: 'normal' | 'empty' | 'rate-limit' | 'server-error' = 'normal';
  await page.route('**/api/kis/market', route => route.fulfill({ json: market('005930', 190_300) }));
  await page.route('**/api/kis/orderbook', route => {
    if (obMode === 'empty') {
      return route.fulfill({
        json: {
          code: '005930',
          asks: [],
          bids: [],
          totalAskQty: 0,
          totalBidQty: 0,
          asprTime: null,
          observedAt: new Date().toISOString(),
        },
      });
    }
    if (obMode === 'rate-limit') {
      return route.fulfill({ status: 429, json: { error: 'KIS 모의 호출 한도를 초과했습니다.', code: 'kis-rate-limit' } });
    }
    if (obMode === 'server-error') {
      return route.fulfill({ status: 503, body: 'private-ob-upstream-secret' });
    }
    return route.fulfill({ json: orderbook('005930', 190_300) });
  });

  await page.goto('/trade');
  await expect(page.getByLabel('실제 현재가')).toHaveText('190,300원');

  const ob = page.getByRole('region', { name: '실시간 10단계 호가·잔량' });
  await expect(ob).toBeVisible();
  await expect(ob.getByRole('list', { name: '매도 호가 10단계' }).getByRole('listitem')).toHaveCount(10);
  await expect(ob.getByRole('list', { name: '매수 호가 10단계' }).getByRole('listitem')).toHaveCount(10);
  await expect(ob).toContainText('매도 10');
  await expect(ob).toContainText('매수 10');
  await expect(ob).toContainText('총 매도 잔량');
  await expect(ob).toContainText('55,000주');
  await expect(ob).toContainText('66,000주');
  await expect(ob).toContainText('기준 10:15:30 KST');
  const obTabular = await ob.evaluate(el => getComputedStyle(el).fontVariantNumeric);
  expect(obTabular).toContain('tabular-nums');

  // 장외·호가 공백(빈 배열) -> 가짜 잔량 미합성 + 미제공 안내 + 지정가 호가 가이드 보조 유지
  obMode = 'empty';
  await page.getByRole('button', { name: '시세 다시 조회' }).click();
  await expect(ob).toContainText('실시간 호가 잔량 미제공 (장외·호가 공백 또는 조회 실패)');
  await expect(ob.getByRole('list', { name: '매도 호가 10단계' })).toHaveCount(0);
  await expect(page.getByRole('group', { name: '호가 단위 지정가 참고' })).toBeVisible();
  await expect(page.getByLabel('실제 현재가')).toHaveText('190,300원');

  // 429 호가 오류 격리: 현재가·일봉 정상 유지
  obMode = 'rate-limit';
  await page.getByRole('button', { name: '시세 다시 조회' }).click();
  await expect(ob).toContainText('실시간 호가 잔량 미제공 (장외·호가 공백 또는 조회 실패)');
  await expect(ob).toContainText('호출 한도를 초과');
  await expect(page.getByLabel('실제 현재가')).toHaveText('190,300원');
  await expect(page.getByRole('img', { name: '005930 KIS 수정 일봉 종가 3개' })).toBeVisible();

  // 503 호가 오류 격리 + 내부 원문 비노출
  obMode = 'server-error';
  await page.getByRole('button', { name: '시세 다시 조회' }).click();
  await expect(ob).toContainText('실시간 호가 잔량 미제공 (장외·호가 공백 또는 조회 실패)');
  await expect(page.locator('main')).not.toContainText('private-ob-upstream-secret');
  await expect(page.getByLabel('실제 현재가')).toHaveText('190,300원');
});

test('P2 intraday tab calls /api/kis/intraday only when explicitly activated, handles empty bars, blocks rapid-switch race, and fits 320-1440px', async ({ page }) => {
  await local(page);
  const intradayCodes: string[] = [];
  let intraMode: 'normal' | 'empty' | 'race' = 'normal';
  let releaseOld!: () => void;
  let oldResolved = false;
  const oldGate = new Promise<void>(resolve => { releaseOld = resolve; });

  await page.route('**/api/kis/market', route => {
    const { code } = route.request().postDataJSON() as { code: string };
    return route.fulfill({ json: market(code, code === '000660' ? 210_000 : 190_300) });
  });
  await page.route('**/api/kis/intraday', async route => {
    const { code } = route.request().postDataJSON() as { code: string };
    intradayCodes.push(code);
    if (intraMode === 'empty') {
      await route.fulfill({
        json: { code, sessionDate: '20261117', clampedHour: '085000', bars: [], observedAt: new Date().toISOString() },
      });
      return;
    }
    if (intraMode === 'race' && code === '005930') {
      await oldGate;
      await route.fulfill({ json: intraday('005930', 190_300) }).catch(() => {});
      oldResolved = true;
      return;
    }
    await route.fulfill({ json: intraday(code, code === '000660' ? 210_000 : 190_300) });
  });

  // 1) 일봉 기본 진입 시 /api/kis/intraday 호출 0회
  await page.goto('/trade');
  await expect(page.getByLabel('실제 현재가')).toHaveText('190,300원');
  await expect(page.getByRole('region', { name: '실시간 10단계 호가·잔량' })).toContainText('총 매도 잔량');
  expect(intradayCodes).toEqual([]);

  // 2) '당일 분봉' 탭 명시 활성화 시에만 호출 + 차트·요약 표시
  const rangeGroup = page.getByRole('group', { name: '일봉 범위' });
  await rangeGroup.getByRole('button', { name: '당일 분봉', exact: true }).click();
  await expect(rangeGroup.getByRole('button', { name: '당일 분봉', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('img', { name: '005930 KIS 당일 분봉 종가 3개' })).toBeVisible();
  await expect(page.getByLabel('당일 분봉 구간 요약')).toContainText('51,500주');
  expect(intradayCodes).toEqual(['005930']);

  // 3) 320~1440px 뷰포트에서 10단계 호가 + 당일 분봉 탭 가로 오버플로 0px
  for (const width of [320, 390, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `intraday-ob-${width}`).toBe(true);
  }
  await page.setViewportSize({ width: 1440, height: 900 });

  // 4) 장전·휴장 200 빈 응답(bars: []) -> 에러(role="alert")가 아니라 빈 상태 표시
  intraMode = 'empty';
  await page.getByRole('button', { name: '시세 다시 조회' }).click();
  await expect(page.getByText('당일 정규장 체결 분봉이 아직 없습니다 (최대 30개 · 당일 제공)')).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);

  // 5) 빠른 종목 전환 시 이전 종목 지연 분봉 응답 역전 차단
  intraMode = 'race';
  await rangeGroup.getByRole('button', { name: '60일봉', exact: true }).click();
  const pendingSamsung = page.waitForRequest('**/api/kis/intraday');
  await rangeGroup.getByRole('button', { name: '당일 분봉', exact: true }).click();
  await pendingSamsung;
  await page.getByLabel('실제 시세 종목', { exact: true }).selectOption('000660');
  await expect(page.getByRole('img', { name: '000660 KIS 당일 분봉 종가 3개' })).toBeVisible();
  releaseOld();
  await expect.poll(() => oldResolved).toBe(true);
  await expect(page.getByRole('img', { name: '000660 KIS 당일 분봉 종가 3개' })).toBeVisible();
  await expect(page.getByRole('img', { name: '005930 KIS 당일 분봉 종가 3개' })).toHaveCount(0);
});

test('P2 audit: intraday 429/503 isolation, error reset on retry, strict orderbook->intraday serial chain, stale orderbook badge, and ARIA roles', async ({ page }) => {
  await local(page);
  let failMarket = false;
  let intraMode: '429' | '503' | 'gated-ok' | 'ok' = '429';
  let intraCalls = 0;
  let holdOrderbook = false;
  let releaseOrderbook!: () => void;
  let releaseIntraday!: () => void;
  const orderbookGate = new Promise<void>(resolve => { releaseOrderbook = resolve; });
  const intradayGate = new Promise<void>(resolve => { releaseIntraday = resolve; });

  await page.route('**/api/kis/market', route =>
    failMarket
      ? route.fulfill({ status: 500, json: {} })
      : route.fulfill({ json: market('005930', 190_300) }),
  );
  await page.route('**/api/kis/orderbook', async route => {
    if (holdOrderbook) await orderbookGate;
    await route.fulfill({ json: orderbook('005930', 190_300) });
  });
  await page.route('**/api/kis/intraday', async route => {
    intraCalls++;
    if (intraMode === '429') {
      await route.fulfill({ status: 429, json: { error: 'KIS 분봉 호출 한도를 초과했습니다.', code: 'kis-rate-limit' } });
      return;
    }
    if (intraMode === '503') {
      await route.fulfill({ status: 503, body: 'private-intraday-upstream-secret' });
      return;
    }
    if (intraMode === 'gated-ok') {
      await intradayGate;
    }
    await route.fulfill({ json: intraday('005930', 190_300) });
  });

  await page.goto('/trade');
  await expect(page.getByLabel('실제 현재가')).toHaveText('190,300원');

  // 1) 호가 요약 ARIA role="group" 및 비율 바 role="img" 확인
  const ob = page.getByRole('region', { name: '실시간 10단계 호가·잔량' });
  await expect(ob.getByRole('group', { name: '매도·매수 총 잔량 요약' })).toBeVisible();
  await expect(ob.getByRole('img', { name: /총 잔량 비율 매도 .* 대 매수/ })).toBeVisible();
  expect(intraCalls).toBe(0);

  // 2) 분봉 429 격리: 오류 표출 + 현재가/호가 정상 유지
  const rangeGroup = page.getByRole('group', { name: '일봉 범위' });
  await rangeGroup.getByRole('button', { name: '당일 분봉', exact: true }).click();
  await expect(page.locator('.trade-intraday-error')).toContainText('KIS 분봉 호출 한도를 초과했습니다.');
  await expect(page.getByLabel('실제 현재가')).toHaveText('190,300원');

  // 3) 분봉 503 격리: 내부 원문 미노출 + 일봉 전환 정상 동작
  intraMode = '503';
  await page.getByRole('button', { name: '당일 분봉 다시 조회', exact: true }).click();
  await expect(page.locator('.trade-intraday-error')).toContainText('당일 분봉을 조회하지 못했습니다.');
  await expect(page.locator('main')).not.toContainText('private-intraday-upstream-secret');
  await rangeGroup.getByRole('button', { name: '60일봉', exact: true }).click();
  await expect(page.getByRole('img', { name: '005930 KIS 수정 일봉 종가 3개' })).toBeVisible();

  // 4) 분봉 재조회 시작 시 이전 오류 배너 즉시 초기화
  await rangeGroup.getByRole('button', { name: '당일 분봉', exact: true }).click();
  await expect(page.locator('.trade-intraday-error')).toBeVisible();
  intraMode = 'gated-ok';
  const retryReq = page.waitForRequest('**/api/kis/intraday');
  await page.getByRole('button', { name: '당일 분봉 다시 조회', exact: true }).click();
  await retryReq;
  await expect(page.locator('.trade-intraday-error')).toHaveCount(0);
  releaseIntraday();
  await expect(page.getByRole('img', { name: '005930 KIS 당일 분봉 종가 3개' })).toBeVisible();

  // 5) 호가 완료 전 분봉 동시 호출 차단 (직렬 체인 검증)
  intraMode = 'ok';
  holdOrderbook = true;
  const beforeIntraCalls = intraCalls;
  const obReq = page.waitForRequest('**/api/kis/orderbook');
  await page.getByRole('button', { name: '시세 다시 조회', exact: true }).click();
  await obReq;
  await page.waitForTimeout(150);
  expect(intraCalls).toBe(beforeIntraCalls);
  releaseOrderbook();
  await expect.poll(() => intraCalls).toBe(beforeIntraCalls + 1);

  // 6) 이후 현재가 조회 실패(500) 시 직전 호가에도 '이전 수신값' 배지 표식
  holdOrderbook = false;
  failMarket = true;
  await page.getByRole('button', { name: '시세 다시 조회', exact: true }).click();
  await expect(page.getByLabel('실제 시세 상태')).toContainText('이전 수신값 · 최신 아님');
  await expect(ob).toContainText('이전 수신값');
});

test('이슈 #312 항목 9: 호가 비행 중 cleanup abort + 직후 시세 실패 시 orderbookLoading이 잔존하지 않고 분봉 오발사도 차단된다', async ({ page }) => {
  await local(page);
  let failMarket = false;
  let holdOrderbook = true;
  let releaseOrderbook: () => void = () => {};
  let orderbookGate = new Promise<void>(resolve => { releaseOrderbook = resolve; });
  let intradayCalls = 0;

  await page.route('**/api/kis/market', route =>
    failMarket
      ? route.fulfill({ status: 500, json: {} })
      : route.fulfill({ json: market('005930', 190_300) }),
  );
  await page.route('**/api/kis/orderbook', async route => {
    if (holdOrderbook) await orderbookGate;
    await route.fulfill({ json: orderbook('005930', 190_300) }).catch(() => {});
  });
  await page.route('**/api/kis/intraday', async route => {
    intradayCalls++;
    await route.fulfill({ json: intraday('005930', 190_300) });
  });

  try {
    // 1) 초기 진입: 현재가 수신 직후 호가 요청이 비행 중인 상태(로딩 문구 표시)
    const firstObReq = page.waitForRequest('**/api/kis/orderbook');
    await page.goto('/trade');
    await firstObReq;
    const ob = page.getByRole('region', { name: '실시간 10단계 호가·잔량' });
    await expect(ob).toContainText('실시간 10단계 호가·잔량을 조회하고 있습니다...');

    // 2) 호가 비행 중 '시세 다시 조회'로 cleanup abort 유발 + 직후 시세 조회 500 실패
    failMarket = true;
    const failedMarketReq = page.waitForRequest('**/api/kis/market');
    await page.getByRole('button', { name: '시세 다시 조회', exact: true }).click();
    await failedMarketReq;
    await expect(page.getByLabel('실제 시세 상태')).toContainText('이전 수신값 · 최신 아님');

    // orderbookLoading이 true로 잔존하지 않고 즉시 미제공 안내로 정리되어야 한다.
    await expect(ob).not.toContainText('실시간 10단계 호가·잔량을 조회하고 있습니다...');
    await expect(ob).toContainText('실시간 호가 잔량 미제공 (장외·호가 공백 또는 조회 실패)');
    releaseOrderbook();

    // 3) C-m2 회귀: 1차 호가 완료 후(60일봉 상태) 2차 호가 비행 중 처음으로 '당일 분봉' 탭을 열고
    //    호가 abort + 직후 시세 실패가 발생해도 이전 완료 주기(1차)로 분봉이 1회 오발사되지 않아야 한다.
    failMarket = false;
    holdOrderbook = false;
    await page.getByRole('button', { name: '시세 다시 조회', exact: true }).click();
    await expect(ob).toContainText('총 매도 잔량');
    expect(intradayCalls).toBe(0);

    holdOrderbook = true;
    orderbookGate = new Promise<void>(resolve => { releaseOrderbook = resolve; });
    const secondObReq = page.waitForRequest('**/api/kis/orderbook');
    await page.getByRole('button', { name: '시세 다시 조회', exact: true }).click();
    await secondObReq;

    const rangeGroup = page.getByRole('group', { name: '일봉 범위' });
    await rangeGroup.getByRole('button', { name: '당일 분봉', exact: true }).click();
    await page.waitForTimeout(100);
    expect(intradayCalls).toBe(0);

    failMarket = true;
    const failedMarketReq2 = page.waitForRequest('**/api/kis/market');
    await page.getByRole('button', { name: '시세 다시 조회', exact: true }).click();
    await failedMarketReq2;
    await expect(page.getByLabel('실제 시세 상태')).toContainText('이전 수신값 · 최신 아님');
    await page.waitForTimeout(150);
    expect(intradayCalls).toBe(0);
    releaseOrderbook();

    // 4) 이후 정상 복구 시 새 호가 완료와 함께 당일 분봉이 정확히 1회 호출된다.
    failMarket = false;
    holdOrderbook = false;
    await page.getByRole('button', { name: '시세 다시 조회', exact: true }).click();
    await expect(page.getByRole('img', { name: '005930 KIS 당일 분봉 종가 3개' })).toBeVisible();
    expect(intradayCalls).toBe(1);
  } finally {
    releaseOrderbook();
  }
});
