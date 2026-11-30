import { test, expect, type Page } from '@playwright/test';
import { snapshot } from '../snapshot';

const instruments = [
  { code: '00088K', name: '한화우', exchange: 'KOSPI', kind: 'stock' },
  { code: '005930', name: '삼성전자', exchange: 'KOSPI', kind: 'stock' },
  { code: '035420', name: 'NAVER', exchange: 'KOSPI', kind: 'stock' },
  { code: '069500', name: 'KODEX 200', exchange: 'KOSPI', kind: 'etf' },
  { code: '247540', name: '에코프로비엠', exchange: 'KOSDAQ', kind: 'stock', tradingHalted: true },
  ...Array.from({ length: 7 }, (_, i) => ({ code: String(300000 + i), name: `검증 종목 ${i}`, exchange: 'KOSDAQ', kind: 'stock' })),
].map(row => ({ ...row, isin: 'KR7000000000', group: row.kind === 'etf' ? 'EF' : 'ST' }));
const removed = [{ ...instruments[0], code: '999999', name: '이전 종목', removedAt: '2026-11-14T00:00:00.000Z' }];
const master = () => ({ instruments, removed, sources: ['KOSPI', 'KOSDAQ'].map(exchange => ({ exchange, source: 'https://example.test/master', phase: 'ready', observedAt: new Date().toISOString(), lastSuccessAt: new Date().toISOString(), sha256: 'fixture', count: 6, error: null })) });
const quote = (code: string) => ({ code, price: 70000, change: -1.25, upper: 91000, lower: 49000, tickSize: 100, stopped: false, volume: 123456, sector: '전기전자', liquidation: false, receivedAt: new Date().toISOString() });
async function setup(page: Page, state = snapshot()) {
  const calls: string[] = [];
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.route('**/api/data/master', route => route.fulfill({ json: master() }));
  await page.route('**/api/market/quote', async route => {
    const { code } = route.request().postDataJSON(); calls.push(code); await route.fulfill({ json: { quote: quote(code) } });
  });
  await page.route('**/api/watchlist', async route => {
    const { code } = route.request().postDataJSON(); state.watchlist = state.watchlist.includes(code) ? state.watchlist.filter(c => c !== code) : [...state.watchlist, code]; state.revision++;
    await route.fulfill({ json: {} });
  });
  return calls;
}

test('watchlist copies exact selected codes and ignores a late clipboard rejection after switching', async ({ page }) => {
  const state = snapshot();
  state.watchlist = ['00088K', '005930'];
  await setup(page, state);
  const orderRequests: string[] = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith('/api/') && /order/i.test(path) && request.method() !== 'GET') orderRequests.push(path);
  });
  await page.goto('/watchlist');
  await page.evaluate(() => {
    const clipboard = {
      writes: [] as string[],
      async writeText(code: string) {
        this.writes.push(code);
        if (this.writes.length === 2) {
          await new Promise<void>((_, reject) => window.addEventListener('deny-pending-copy', () => reject(new Error('denied')), { once: true }));
        }
      },
    };
    Object.defineProperty(navigator, 'clipboard', { value: clipboard });
  });
  const detail = page.getByRole('region', { name: '종목 상세' });
  const copy = detail.getByRole('button', { name: '종목코드 복사', exact: true });
  await page.getByRole('button', { name: '한화우 상세' }).click();
  await copy.click();
  await expect(detail.getByRole('status')).toContainText('00088K');
  await copy.click();
  await page.getByRole('button', { name: '삼성전자 상세' }).click();
  await expect(detail.getByRole('status')).toHaveCount(0);
  await copy.click();
  await expect(detail.getByRole('status')).toContainText('005930');
  await page.evaluate(() => { window.dispatchEvent(new Event('deny-pending-copy')); });
  await expect(detail.getByRole('alert')).toHaveCount(0);
  await expect(detail.getByRole('status')).toContainText('005930');
  expect(await page.evaluate(() => (navigator.clipboard as Clipboard & { writes: string[] }).writes)).toEqual(['00088K', '00088K', '005930']);
  await page.goto('/market');
  await page.getByRole('button', { name: '한화우 상세' }).click();
  await expect(detail).toBeVisible();
  await expect(copy).toHaveCount(0);
  expect(orderRequests).toEqual([]);
});

for (const failure of ['unavailable', 'denied'] as const) {
  test(`watchlist reports ${failure} clipboard in the selected detail`, async ({ page }) => {
    const state = snapshot();
    state.watchlist = ['00088K', '005930'];
    await setup(page, state);
    await page.goto('/watchlist');
    await page.evaluate(mode => {
      Object.defineProperty(navigator, 'clipboard', { value: mode === 'unavailable' ? undefined : {
        writeText: async () => { throw new DOMException('denied', 'NotAllowedError'); },
      } });
    }, failure);
    const detail = page.getByRole('region', { name: '종목 상세' });
    await page.getByRole('button', { name: '한화우 상세' }).click();
    await detail.getByRole('button', { name: '종목코드 복사', exact: true }).click();
    await expect(detail.getByRole('alert')).toBeVisible();
    await expect(detail.getByRole('alert')).toContainText('복사에 실패');
    await page.getByRole('button', { name: '삼성전자 상세' }).click();
    await expect(detail.getByRole('alert')).toHaveCount(0);
  });
}

test('market searches actual master with combined filters, limits quote reads, keeps codes and opens matching details', async ({ page }) => {
  const calls = await setup(page); await page.goto('/market');
  await expect(page.getByText('검색 결과 13개', { exact: true })).toBeVisible();
  await expect.poll(() => calls.length).toBe(8); expect(calls).toEqual([...instruments, ...removed].slice(0, 8).map(row => row.code));
  await page.getByRole('button', { name: '다음 페이지', exact: true }).click();
  await expect(page.getByRole('row').filter({ hasText: '이전 종목' })).toContainText('마스터 제외');
  await expect.poll(() => calls.length).toBe(12); expect(calls).not.toContain('999999');
  await page.getByRole('button', { name: 'ETF', exact: true }).click();
  await page.getByRole('textbox', { name: '종목명 또는 코드 검색' }).fill('0695');
  const etf = page.getByRole('row').filter({ hasText: 'KODEX 200' }); await expect(etf).toContainText('069500');
  await expect(page.locator('tbody tr')).toHaveCount(1);
  await page.getByRole('button', { name: 'KOSDAQ', exact: true }).click(); await expect(page.getByText('표시할 종목이 없습니다', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '전체', exact: true }).click();
  const search = page.getByRole('textbox', { name: '종목명 또는 코드 검색' }); await search.fill(' 00088k ');
  await expect(page.locator('tbody tr')).toHaveCount(1); await expect(page.locator('tbody')).toContainText('00088K');
  await page.getByRole('button', { name: '한화우 관심 등록', exact: true }).click(); await page.reload();
  await expect(page.getByRole('button', { name: '한화우 관심 해제', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '한화우 상세', exact: true }).click();
  await expect(page.getByRole('region', { name: '종목 상세' })).toBeFocused();
  await expect(page.getByRole('region', { name: '종목 상세' })).toContainText('00088K');
  await expect(page.getByRole('region', { name: '종목 상세' })).toContainText('전기전자');
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
});

test('empty combined filters and unavailable masters never imply the searched code was delisted', async ({ page }) => {
  await setup(page); await page.goto('/market');
  await page.getByRole('button', { name: 'ETF', exact: true }).click();
  await page.getByRole('textbox', { name: '종목명 또는 코드 검색' }).fill('005930');
  await expect(page.getByText('다른 시장 필터에 있는 종목입니다.', { exact: false })).toBeVisible();
  await expect(page.getByText('현재 마스터에 없는 코드입니다.', { exact: false })).toHaveCount(0);
  await page.getByRole('textbox', { name: '종목명 또는 코드 검색' }).fill('KODEX2');
  await expect(page.getByText('미등록·상장폐지 여부를 확인하세요.', { exact: false })).toHaveCount(0);
  await page.route('**/api/data/master', route => route.fulfill({ status: 503, body: 'unavailable' })); await page.reload();
  await page.getByRole('textbox', { name: '종목명 또는 코드 검색' }).fill('005930');
  await expect(page.getByText('마스터 확인 후 검색 결과를 판단할 수 있습니다.', { exact: false })).toBeVisible();
  await expect(page.getByText('현재 마스터에 없는 코드입니다.', { exact: false })).toHaveCount(0);
});

test('watchlist shares saved master entries with market and returns focus after closing details', async ({ page }) => {
  await setup(page); await page.goto('/market');
  await page.getByRole('button', { name: '한화우 관심 등록', exact: true }).click();
  await page.getByRole('button', { name: '한화우 상세', exact: true }).click();
  await expect(page.getByRole('region', { name: '종목 상세' })).toBeFocused();
  await page.getByRole('button', { name: '상세 닫기', exact: true }).click();
  await expect(page.getByRole('button', { name: '한화우 상세', exact: true })).toBeFocused();
  await page.goto('/watchlist'); await expect(page.getByRole('button', { name: '한화우 관심 해제', exact: true })).toBeVisible();
  await expect(page.getByRole('row').filter({ hasText: '한화우' })).toContainText('수신');
  await expect(page.getByText('마스터 전체 목록은 KIS 수집 단계에서 연결', { exact: false })).toHaveCount(0);
});

test('market distinguishes missing, delayed, halted, liquidation and removed data without fabricated zero prices', async ({ page }) => {
  await setup(page);
  await page.route('**/api/market/quote', async route => {
    const { code } = route.request().postDataJSON();
    if (code === '00088K') { await route.fulfill({ status: 400, json: { error: 'KIS 모의 호출 한도 초과' } }); return; }
    await route.fulfill({ json: { quote: { ...quote(code), ...(code === '005930' ? { receivedAt: new Date(Date.now() - 60_000).toISOString() } : {}), ...(code === '069500' ? { liquidation: true } : {}) } } });
  });
  await page.goto('/market');
  const row = (name: string) => page.getByRole('row').filter({ hasText: name });
  await expect(row('한화우')).toContainText('미수신'); await expect(row('한화우')).toContainText('—'); await expect(row('한화우')).not.toContainText('0.0%');
  await expect(row('삼성전자')).toContainText('지연'); await expect(row('삼성전자')).toContainText('70,000');
  await expect(row('에코프로비엠')).toContainText('거래정지'); await expect(row('KODEX 200')).toContainText('정리매매');
  await page.getByRole('textbox', { name: '종목명 또는 코드 검색' }).fill('이전 종목');
  await expect(row('이전 종목')).toContainText('상장폐지 확인 필요');
  await page.getByRole('textbox', { name: '종목명 또는 코드 검색' }).fill('123456');
  await expect(page.getByText('현재 마스터에 없는 코드입니다.', { exact: false })).toBeVisible();
  await expect(page.getByText('상장폐지로 단정할 수 없습니다.', { exact: false })).toBeVisible();
});

test('market pauses hidden reads and marks a failed refresh as previous data', async ({ page }) => {
  await page.clock.install(); const calls = await setup(page); await page.goto('/market'); await expect.poll(() => calls.length).toBe(8);
  const search = page.getByRole('textbox', { name: '종목명 또는 코드 검색' }); await search.fill('005930'); await page.clock.runFor(300);
  await expect(page.locator('tbody')).toContainText('삼성전자'); await expect(search).toBeFocused();
  await page.route('**/api/market/quote', route => route.fulfill({ status: 400, json: { error: 'KIS 연결 실패' } }));
  await page.clock.runFor(16_000); await expect(page.locator('tbody')).toContainText('지연 · 갱신 실패'); await expect(page.locator('tbody')).toContainText('70,000');
  await expect(search).toHaveValue('005930'); await expect(search).toBeFocused();
  let hiddenCalls = 0; await page.route('**/api/market/quote', async route => { hiddenCalls++; await route.fulfill({ json: { quote: quote('005930') } }); });
  await page.evaluate(() => { Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' }); document.dispatchEvent(new Event('visibilitychange')); });
  await page.clock.runFor(60_000); expect(hiddenCalls).toBe(0);
  await page.evaluate(() => { Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' }); document.dispatchEvent(new Event('visibilitychange')); });
  await page.clock.runFor(300); await expect.poll(() => hiddenCalls).toBe(1);
  await page.goto('/dashboard'); const stopped = hiddenCalls; await page.clock.runFor(60_000); expect(hiddenCalls).toBe(stopped);
});

test('market discards an in-flight previous page and rejects a mismatched quote without losing its prior value', async ({ page }) => {
  await setup(page); let release!: () => void, started = false;
  const gate = new Promise<void>(resolve => { release = resolve; }); const calls: string[] = [];
  await page.route('**/api/market/quote', async route => {
    const { code } = route.request().postDataJSON(); calls.push(code);
    if (code === '00088K') { started = true; await gate; }
    await route.fulfill({ json: { quote: quote(code) } }).catch(() => {});
  });
  await page.goto('/market'); await expect.poll(() => started).toBe(true);
  await page.getByRole('textbox', { name: '종목명 또는 코드 검색' }).fill('005930');
  await expect(page.locator('tbody')).toContainText('70,000'); release();
  await expect(page.locator('tbody tr')).toHaveCount(1); expect(calls).toEqual(['00088K', '005930']);
  await page.route('**/api/market/quote', route => route.fulfill({ json: { quote: { ...quote('000660'), price: 999999 } } }));
  await page.getByRole('button', { name: '표시 종목 시세 갱신', exact: true }).click();
  await expect(page.locator('tbody')).toContainText('종목코드가 일치하지 않습니다');
  await expect(page.locator('tbody')).toContainText('70,000'); await expect(page.locator('tbody')).not.toContainText('999,999');
});

test('market preserves previous master on refresh failure and provides an empty first-load retry', async ({ page }) => {
  await setup(page);
  await page.route('**/api/data/master/refresh', route => route.fulfill({ json: { ...master(), sources: master().sources.map(source => ({ ...source, phase: 'error', error: '전체 교체 보류' })) } }));
  await page.goto('/market');
  await page.getByText('마스터 출처와 시세 갱신 기준', { exact: true }).click();
  await page.getByRole('button', { name: '마스터 갱신', exact: true }).click();
  await expect(page.getByText('갱신 실패 · 이전 목록 13개', { exact: true })).toBeVisible();
  await expect(page.getByRole('alert').filter({ hasText: '마스터' })).toContainText('이전 목록'); await expect(page.locator('tbody')).toContainText('005930');
  await page.route('**/api/data/master', route => route.fulfill({ status: 503, body: 'not json' })); await page.reload();
  await expect(page.getByText('종목 마스터를 불러오지 못했습니다.', { exact: false })).toBeVisible();
  await expect(page.getByRole('button', { name: '마스터 갱신', exact: true })).toBeEnabled(); await expect(page.locator('tbody tr')).toHaveCount(0);
});


test('watchlist persists shared selections, shows received time and navigates with the exact code without ordering', async ({ page }, testInfo) => {
  const state = snapshot(); state.watchlist = ['00088K', '005930']; const calls = await setup(page, state);
  const orders: string[] = []; page.on('request', request => { if (/\/api\/(kis\/order|orders)$/.test(request.url())) orders.push(request.url()); });
  await page.goto('/watchlist'); await expect(page.locator('tbody tr')).toHaveCount(2);
  await expect(page.locator('header.topbar')).toContainText('종목 목록 · KIS 모의 시세');
  await expect.poll(() => calls.length).toBe(2); expect(calls).toEqual(['00088K', '005930']);
  const row = page.getByRole('row').filter({ hasText: '한화우' });
  await expect(row).toContainText('수신 완료'); await expect(row).toContainText('수신 ');
  await page.screenshot({ path: testInfo.outputPath('watchlist-desktop.png'), fullPage: true, animations: 'disabled' });
  await page.setViewportSize({ width: 390, height: 844 }); await page.screenshot({ path: testInfo.outputPath('watchlist-mobile.png'), fullPage: true, animations: 'disabled' });
  await page.setViewportSize({ width: 1440, height: 1050 });
  await page.reload(); await expect(page.locator('tbody tr')).toHaveCount(2);
  await page.getByRole('link', { name: '한화우 KIS 주문 화면', exact: true }).click();
  await expect(page).toHaveURL(/paper\?code=00088K/); await expect(page.getByLabel('KIS 종목코드')).toHaveValue('00088K');
  await expect(page.getByRole('button', { name: 'KIS 모의 주문 확인', exact: true })).toBeDisabled();
  await expect(page.getByText('현재 주문 화면은 숫자 6자리 종목만 지원합니다.', { exact: false })).toBeVisible();
  expect(orders).toEqual([]);
  await page.goto('/watchlist'); await page.getByRole('button', { name: '한화우 관심 해제', exact: true }).click();
  await expect(page.locator('tbody tr')).toHaveCount(1);
  await page.goto('/market'); await expect(page.getByRole('button', { name: '한화우 관심 등록', exact: true })).toBeVisible();
});

test('watchlist retains the saved list on write failure and offers exploration when empty', async ({ page }) => {
  const state = snapshot(); state.watchlist = ['00088K']; await setup(page, state);
  await page.route('**/api/watchlist', route => route.fulfill({ status: 500, json: { error: '저장 실패' } }));
  await page.goto('/watchlist'); await page.getByRole('button', { name: '한화우 관심 해제', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: '관심목록 저장 실패' })).toBeVisible();
  await expect(page.getByRole('button', { name: '한화우 관심 해제', exact: true })).toBeVisible();
  await page.reload(); await expect(page.locator('tbody tr')).toHaveCount(1);
  state.watchlist = []; state.revision++; await page.reload();
  await expect(page.getByText('관심종목이 없습니다', { exact: true })).toBeVisible();
  await page.getByRole('link', { name: '시장 탐색에서 추가', exact: true }).click(); await expect(page).toHaveURL(/market/);
});

test('watchlist keeps unknown and removed saved codes visible without quoting them', async ({ page }) => {
  const state = snapshot(); state.watchlist = ['888888', '999999']; const calls = await setup(page, state);
  await page.goto('/watchlist'); await expect(page.locator('tbody tr')).toHaveCount(2);
  await expect(page.getByRole('row').filter({ hasText: '888888' })).toContainText('마스터 미확인');
  await expect(page.getByRole('row').filter({ hasText: '999999' })).toContainText('마스터 제외');
  expect(calls).toEqual([]);
  await page.getByRole('button', { name: '888888 관심 해제', exact: true }).click(); await expect(page.locator('tbody tr')).toHaveCount(1);
  await page.route('**/api/data/master', route => route.fulfill({ status: 503, body: 'unavailable' })); await page.reload();
  await expect(page.getByRole('row').filter({ hasText: '999999' })).toContainText('마스터 미확인');
  await expect(page.getByText('종목 마스터를 불러오지 못했습니다.', { exact: false })).toBeVisible(); expect(calls).toEqual([]);
});

test('watchlist quotes only the visible page, stops on leave and keeps filters focused while polling', async ({ page }) => {
  const state = snapshot(); state.watchlist = instruments.map(row => row.code); const calls = await setup(page, state);
  await page.goto('/watchlist'); await expect.poll(() => calls.length).toBe(8);
  await page.getByRole('button', { name: '다음 페이지', exact: true }).click(); await expect.poll(() => calls.length).toBe(12);
  await page.clock.install(); const search = page.getByRole('textbox', { name: '종목명 또는 코드 검색' }); await search.fill('00088');
  await page.clock.runFor(400); await expect(page.locator('tbody tr')).toHaveCount(1); await expect(search).toBeFocused();
  const polled = page.waitForResponse('**/api/state'); await page.clock.fastForward(3500); await polled;
  await expect(search).toHaveValue('00088'); await expect(search).toBeFocused();
  await page.setViewportSize({ width: 390, height: 844 }); expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  await page.getByRole('link', { name: '한화우 KIS 주문 화면', exact: true }).click();
  await expect(page).toHaveURL(/paper\?code=00088K/); await expect(page.getByLabel('KIS 종목코드')).toHaveValue('00088K'); const count = calls.length;
  await page.clock.fastForward(20000); expect(calls.length).toBe(count);
});


test('watchlist distinguishes an unsaved master code from a market filter mismatch', async ({ page }) => {
  const state = snapshot(); state.watchlist = ['005930']; await setup(page, state);
  await page.goto('/watchlist'); await page.getByRole('textbox', { name: '종목명 또는 코드 검색' }).fill('00088K');
  await expect(page.getByText('관심목록에 없는 종목입니다.', { exact: false })).toBeVisible();
  await expect(page.getByText('다른 시장 필터에 있는 종목입니다.', { exact: false })).toHaveCount(0);
});

test('watchlist never presents preview selections as saved before the first state response', async ({ page }) => {
  const calls = await setup(page);
  await page.route('**/api/state', route => route.fulfill({ status: 503, body: 'unavailable' }));
  await page.clock.install();
  await page.goto('/watchlist');
  await expect(page.getByText('관심목록을 확인하지 못했습니다', { exact: true })).toBeVisible();
  await expect(page.getByText('저장된 관심종목 4개', { exact: false })).toHaveCount(0);
  await expect(page.locator('tbody tr')).toHaveCount(0);
  await page.clock.runFor(16_000);
  expect(calls).toEqual([]);
  const state = snapshot(); state.watchlist = [];
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.getByRole('button', { name: '다시 확인', exact: true }).click();
  await expect(page.getByText('관심종목이 없습니다', { exact: true })).toBeVisible();
});

test('watchlist retains confirmed selections when the connection later fails', async ({ page }) => {
  const state = snapshot(); state.watchlist = ['005930']; await setup(page, state);
  await page.clock.install();
  await page.goto('/watchlist'); await expect(page.locator('tbody tr')).toHaveCount(1);
  await page.route('**/api/state', route => route.fulfill({ status: 503, body: 'unavailable' }));
  await page.clock.runFor(4000);
  await expect(page.getByText('마지막 확인값입니다.', { exact: false })).toBeVisible();
  await expect(page.locator('tbody tr')).toHaveCount(1);
  await expect(page.getByRole('button', { name: '삼성전자 관심 해제', exact: true })).toBeDisabled();
});

for (const width of [1440, 390]) test(`watchlist repeated detail activation focuses the panel at width ${width}`, async ({ page }) => {
  await page.setViewportSize({ width, height: 844 });
  const state = snapshot(); state.watchlist = ['005930']; await setup(page, state);
  await page.clock.install();
  await page.goto('/watchlist');
  const detail = page.getByRole('region', { name: '종목 상세' });
  const trigger = page.getByRole('button', { name: '삼성전자 상세', exact: true });
  await trigger.click(); await expect(detail).toBeFocused();
  await trigger.click(); await expect(detail).toBeFocused();
  await page.getByRole('button', { name: '상세 닫기', exact: true }).click();
  await expect(trigger).toBeFocused();
});

test('watchlist distinguishes a pending first load from a confirmed empty list', async ({ page }) => {
  const state = snapshot(); state.watchlist = [];
  const calls = await setup(page, state);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/state', async route => { await gate; await route.fulfill({ json: state }); });
  await page.clock.install();
  await page.goto('/watchlist');
  await expect(page.getByText('관심목록을 확인하고 있습니다', { exact: true })).toBeVisible();
  await expect(page.getByText('관심종목이 없습니다', { exact: true })).toHaveCount(0);
  await page.clock.runFor(500);
  expect(calls).toEqual([]);
  release();
  await expect(page.getByText('관심종목이 없습니다', { exact: true })).toBeVisible();
});

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  test(`market at ${viewport.width}px opens the selected trading quote and restores keyboard context`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await setup(page);
    const writes: string[] = [];
    page.on('request', request => {
      if (request.method() !== 'GET') writes.push(new URL(request.url()).pathname);
    });
    await page.route('**/api/kis/market', route => route.fulfill({ status: 400, json: { error: '격리 예시 · 미연결' } }));
    await page.goto('/market');
    const search = page.getByRole('textbox', { name: '종목명 또는 코드 검색' });
    await expect(page.getByText('검색 결과 13개')).toBeVisible();
    const first = page.locator('tbody tr').first();
    await expect(first).toBeInViewport({ ratio: 0.95 });
    const bounds = await first.boundingBox();
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(viewport.width);
    await search.pressSequentially('0695');
    await expect(search).toHaveValue('0695');
    await search.press('Tab');
    await expect(page.getByRole('button', { name: '전체', exact: true })).toBeFocused();
    await page.getByRole('button', { name: 'ETF', exact: true }).press('Space');
    const trigger = page.getByRole('button', { name: 'KODEX 200 상세', exact: true });
    await trigger.focus();
    await page.keyboard.press('Tab');
    await expect(page.getByRole('button', { name: /KODEX 200 관심/ })).toBeFocused();
    const volumeHeader = page.getByRole('columnheader', { name: '거래량' });
    if (viewport.width === 390) await expect(volumeHeader).toHaveCount(0);
    else await expect(volumeHeader).toBeVisible();
    await trigger.press('Enter');
    const detail = page.getByRole('region', { name: '종목 상세' });
    await expect(detail).toBeFocused();
    await expect(detail.getByText('KIS 모의 REST 수신 시각')).toBeVisible();
    await detail.getByRole('link', { name: '트레이딩에서 시세 보기' }).press('Enter');
    await expect(page).toHaveURL(/\/trade\?code=069500$/);
    await expect(page.getByLabel('실제 시세 종목코드')).toHaveValue('069500');
    await page.goBack();
    await expect(detail).toBeFocused();
    await page.reload();
    await expect(detail).toBeFocused();
    await expect(search).toHaveValue('0695');
    await expect(page.getByRole('button', { name: 'ETF', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await detail.press('Escape');
    await expect(detail).toHaveCount(0);
    await expect(trigger).toBeFocused();
    expect(writes.filter(path => !['/api/market/quote', '/api/kis/market'].includes(path))).toEqual([]);
  });
}

test('market distinguishes incomplete master from confirmed empty and recovers search', async ({ page }) => {
  await setup(page);
  await page.goto('/market?market=KOSDAQ&q=069500');
  const search = page.getByRole('textbox', { name: '종목명 또는 코드 검색' });
  await expect(page.getByText('다른 시장 필터에 있는 종목입니다.', { exact: false })).toBeVisible();
  await page.getByRole('button', { name: '검색 조건 지우기' }).press('Enter');
  await expect(search).toBeFocused();
  await expect(page.getByText('검색 결과 13개')).toBeVisible();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/data/master', async route => {
    await gate;
    await route.fulfill({ json: { instruments: [], removed: [], sources: master().sources.slice(0, 1) } });
  });
  await page.goto('/market?q=123456');
  await expect(page.getByText('종목 마스터를 확인하고 있습니다')).toBeVisible();
  release();
  await expect(page.getByText('검색 결과 확인 전', { exact: true })).toBeVisible();
  await expect(page.getByText('현재 마스터에 없는 코드입니다.', { exact: false })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '마스터 갱신' })).toBeEnabled();
});

test('market deep links clamp pages, explain unavailable details and preserve unsupported codes', async ({ page }) => {
  await setup(page);
  await page.goto('/market?page=99');
  await expect(page.getByText('2 / 2페이지', { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('button', { name: '이전 종목 상세' })).toBeVisible();
  await page.getByRole('button', { name: '이전 종목 상세' }).click();
  const detail = page.getByRole('region', { name: '종목 상세' });
  await expect(detail).toContainText('마스터 제외');
  await expect(detail.getByRole('link', { name: /트레이딩/ })).toHaveCount(0);
  await page.goto('/market?detail=00088K&page=bad&market=unknown');
  await expect(detail).toContainText('숫자 6자리 종목을 지원');
  await expect(detail.getByRole('link', { name: /트레이딩/ })).toHaveCount(0);
  await detail.getByRole('button', { name: '상세 닫기' }).press('Space');
  await expect(page.getByRole('button', { name: '한화우 상세' })).toBeFocused();
  await page.goto('/market?detail=300006');
  await expect(detail).toContainText('300006');
  await detail.getByRole('button', { name: '상세 닫기' }).click();
  await expect(page.getByRole('button', { name: '검증 종목 6 상세' })).toBeFocused();
  await page.goto('/market?market=ETF&q=999999');
  await expect(page.getByText('현재 마스터에서 제외된 종목입니다.', { exact: false })).toBeVisible();
  await page.goto('/market?q=not-a-stock&detail=069500');
  await expect(page.getByText('이 목록에서 선택한 상세 종목을 확인하지 못했습니다.', { exact: false })).toBeVisible();
  await expect(detail).toHaveCount(0);
});

for (const width of [1440, 390]) {
  test(`market identifies the selected instrument's stored list source at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await setup(page);
    const data = master();
    Object.assign(data.sources[0], { source: 'https://new.real.download.dws.co.kr/common/master/kospi_code.mst.zip', sha256: 'a'.repeat(64) });
    await page.route('**/api/data/master', route => route.fulfill({ json: data }));
    await page.goto('/market');
    for (const [name, label] of [['KODEX 200', 'KIS 공개 종목 마스터'], ['에코프로비엠', '합성 예시 목록']]) {
      const button = page.getByRole('button', { name: name + ' 상세', exact: true });
      await expect(button).toContainText(label);
      await button.click();
      await expect(page.getByRole('region', { name: '종목 상세' })).toContainText(label);
      await page.getByRole('button', { name: '상세 닫기' }).click();
    }
    await page.locator('.market-provenance summary').click();
    await expect(page.locator('.market-sources')).toContainText('KOSDAQ · 합성 예시 목록');
    await expect(page.locator('.market-sources')).toContainText('KOSPI · KIS 공개 종목 마스터');
  });
}

test('4탭 WAI-ARIA 도움말은 열기·화살표/Home/End 탐색·Escape 토글 포커스 복귀와 읽기/쓰기 경계 문구를 제공한다', async ({ page }) => {
  await setup(page);
  const nonQuoteWrites: string[] = [];
  page.on('request', req => {
    const path = new URL(req.url()).pathname;
    if (req.method() !== 'GET' && path !== '/api/market/quote') nonQuoteWrites.push(`${req.method()} ${path}`);
  });
  await page.goto('/market');

  const toggle = page.getByRole('button', { name: '사용방법 도움말', exact: true });
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByRole('region', { name: '시장 탐색 사용방법 도움말' })).toHaveCount(0);

  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  const panel = page.getByRole('region', { name: '시장 탐색 사용방법 도움말' });
  await expect(panel).toBeVisible();
  const controlsId = await toggle.getAttribute('aria-controls');
  expect(controlsId).toBeTruthy();
  await expect(panel).toHaveAttribute('id', controlsId!);
  await expect(panel).toContainText('POST /api/watchlist');
  await expect(panel).toContainText('POST /api/data/master/refresh');
  await expect(panel).toContainText('POST /api/market/quote');

  const tab1 = panel.getByRole('tab', { name: '처음부터 따라하기', exact: true });
  const tab2 = panel.getByRole('tab', { name: '마스터·시세·신선도 사전', exact: true });
  const tab3 = panel.getByRole('tab', { name: '거래상태·코드·안전 경계 사전', exact: true });
  const tab4 = panel.getByRole('tab', { name: '읽기·쓰기 경계·백업·FAQ', exact: true });

  await tab1.focus();
  await expect(tab1).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('ArrowRight');
  await expect(tab2).toBeFocused();
  await expect(panel.getByRole('tabpanel')).toContainText('bstp_kor_isnm');

  await page.keyboard.press('ArrowRight');
  await expect(tab3).toBeFocused();
  await expect(panel.getByRole('tabpanel')).toContainText('거래정지 · 거래불가');
  await expect(panel.getByRole('tabpanel')).toContainText('공개 마스터 스냅샷 기준');
  await expect(panel.getByRole('tabpanel')).toContainText('수신된 KIS 시세를 즉시 반영');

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

  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(toggle).toBeFocused();
  expect(nonQuoteWrites).toEqual([]);
});

test('기본 접힘 고급 필터·정렬 드로어·페이지 이동과 기존 전체 버튼·Tab 순서 불변식을 함께 만족한다', async ({ page }) => {
  await setup(page);
  const enrichedMaster = master();
  enrichedMaster.instruments = enrichedMaster.instruments.map(row => ({
    ...row,
    isin: row.code === '035420' ? 'KR7035420009' : row.isin,
    sector: row.code === '005930' || row.code === '247540' ? '반도체·배터리' : row.code === '035420' ? '플랫폼' : undefined,
  }));
  await page.route('**/api/data/master', route => route.fulfill({ json: enrichedMaster }));

  await page.goto('/market');
  await expect(page.getByText('검색 결과 13개', { exact: true })).toBeVisible();

  // 기본 접힘 확인
  const filterToggle = page.getByRole('button', { name: /고급 필터 · 정렬/ });
  await expect(filterToggle).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByRole('region', { name: '고급 필터 및 정렬' })).toHaveCount(0);

  // 기존 Tab 순서 불변식: 검색창 -> 전체 버튼
  const search = page.getByRole('textbox', { name: '종목명 또는 코드 검색' });
  await search.focus();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: '전체', exact: true })).toBeFocused();

  // 고급 필터 드로어 열기 -> 거래정지 필터 -> 섹터 필터 -> 정렬 -> 초기화
  await filterToggle.click();
  const drawer = page.getByRole('region', { name: '고급 필터 및 정렬' });
  await expect(drawer).toBeVisible();
  await drawer.getByRole('combobox', { name: '상태 필터', exact: true }).selectOption('halted');
  await expect(page.locator('tbody tr')).toHaveCount(1);
  await expect(page.locator('tbody')).toContainText('에코프로비엠');

  await drawer.getByRole('button', { name: '필터 초기화', exact: true }).click();
  await expect(page.getByText('검색 결과 13개', { exact: true })).toBeVisible();

  // KRX 섹터 필터 & ISIN 검색
  await drawer.getByRole('combobox', { name: 'KRX 마스터 섹터 필터', exact: true }).selectOption('반도체·배터리');
  await expect(page.locator('tbody tr')).toHaveCount(2);
  await drawer.getByRole('combobox', { name: '정렬 기준', exact: true }).selectOption('name-asc');
  await expect(page.locator('tbody tr').first()).toContainText('삼성전자');
  await drawer.getByRole('button', { name: '필터 초기화', exact: true }).click();

  await search.fill('KR7035420009');
  await expect(page.locator('tbody tr')).toHaveCount(1);
  await expect(page.locator('tbody')).toContainText('NAVER');
  await search.fill('');

  // 처음 / 마지막 페이지 이동 확인
  await page.getByRole('button', { name: '마지막', exact: true }).click();
  await expect(page.getByText('2 / 2페이지', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '처음', exact: true }).click();
  await expect(page.getByText('1 / 2페이지', { exact: true })).toBeVisible();

  // 2페이지 초과(17개+)일 때 <select aria-label="페이지 이동"> 동작 및 추가 textbox 0건 확인
  const bigMaster = master();
  bigMaster.instruments = [
    ...bigMaster.instruments,
    ...Array.from({ length: 8 }, (_, i) => ({
      code: String(400000 + i),
      name: `확장 종목 ${i}`,
      exchange: 'KOSDAQ' as const,
      kind: 'stock' as const,
      isin: 'KR7000000000',
      group: 'ST',
    })),
  ];
  await page.route('**/api/data/master', route => route.fulfill({ json: bigMaster }));
  await page.reload();
  const pageJump = page.getByRole('combobox', { name: '페이지 이동', exact: true });
  await expect(pageJump).toBeVisible();
  await pageJump.selectOption('3');
  await expect(page.getByText('3 / 3페이지', { exact: true })).toBeVisible();
  await expect(page.getByRole('textbox')).toHaveCount(1);

  // 기존 전체 exact 버튼 유일성 확인
  await expect(page.getByRole('button', { name: '전체', exact: true })).toHaveCount(1);
});

test('종목 상세는 가격 밴드·호가단위·추정 거래대금·ISIN·증권그룹·마스터 섹터/KIS 업종 분리와 KIS 최신/이전 보유 맥락을 표시한다', async ({ page }) => {
  const fixedAt = '2026-11-20T01:00:00.000Z';
  const state = snapshot();
  state.status.observedAt = fixedAt;
  state.status.lastSuccessAt = fixedAt;
  state.positions = [{ code: '005930', qty: 5, average: 65_000 }];
  state.connection = {
    ...state.connection,
    configured: true,
    connected: false,
    status: { ...state.connection.status, phase: 'stale', complete: false, observedAt: fixedAt, lastSuccessAt: fixedAt, pages: 1 },
    balance: { cash: 500_000, totalEquity: 1_200_000, positions: [{ code: '005930', name: '삼성전자', qty: 3, average: 68_000, price: 70_000 }] },
  };
  await page.clock.setFixedTime(new Date(fixedAt));
  await setup(page, state);
  const enrichedMaster = master();
  enrichedMaster.instruments = enrichedMaster.instruments.map(row => (
    row.code === '005930' ? { ...row, isin: 'KR7005930003', sector: 'KRX반도체' } : row
  ));
  await page.route('**/api/data/master', route => route.fulfill({ json: enrichedMaster }));

  await page.goto('/market');

  // 테이블 행 배지: DEMO 보유 + KIS 이전 보유 (단독 KIS 보유 미표시)
  const samsungRow = page.locator('tbody tr').filter({ hasText: '삼성전자' });
  await expect(samsungRow.getByText('DEMO 보유', { exact: true })).toBeVisible();
  await expect(samsungRow.getByText('KIS 이전 보유', { exact: true })).toBeVisible();
  await expect(samsungRow.getByText('KIS 보유', { exact: true })).toHaveCount(0);

  // 상세 열기 -> 메타데이터·가격 밴드·추정 거래대금·계좌 맥락 검증
  await page.getByRole('button', { name: '삼성전자 상세', exact: true }).click();
  const detail = page.getByRole('region', { name: '종목 상세' });
  await expect(detail).toBeFocused();
  await expect(detail).toContainText('KR7005930003');
  await expect(detail).toContainText('ST · 주권');
  await expect(detail).toContainText('KRX반도체');
  await expect(detail).toContainText('전기전자');
  await expect(detail.getByRole('group', { name: '일일 가격 밴드 및 호가 구조' })).toContainText('100원');
  await expect(detail.getByRole('group', { name: '일일 가격 밴드 및 호가 구조' })).toContainText('현재가 × 누적거래량 추정치');
  const ctxBox = detail.getByRole('group', { name: '내 계좌 및 전략 연결 맥락' });
  await expect(ctxBox).toContainText('5주 · 평균 65,000원');
  await expect(ctxBox).toContainText('이전 전체 성공값 · 최신 아님');
  await expect(ctxBox).toContainText('2026-11-20 10:00:00 KST');
  // /market 상세에는 종목코드 복사 버튼 0건, role=status/alert 0건 유지
  await expect(detail.getByRole('button', { name: '종목코드 복사', exact: true })).toHaveCount(0);
  await expect(detail.getByRole('status')).toHaveCount(0);
  await expect(detail.getByRole('alert')).toHaveCount(0);

  // KIS 최신(ready + complete) 전환 시 'KIS 보유' 배지·'최신 전체 성공' 표기로 구분 확인
  state.connection.connected = true;
  state.connection.status = { ...state.connection.status, phase: 'ready', complete: true };
  state.revision += 1;
  await page.reload();
  await expect(samsungRow.getByText('KIS 보유', { exact: true })).toBeVisible();
  await expect(samsungRow.getByText('KIS 이전 보유', { exact: true })).toHaveCount(0);
  await expect(ctxBox).toContainText('최신 전체 성공');
});

test('하단 Quick Nav·HUD·레이더 원클릭 필터·진단 허브·로컬 백업(카나리 0바이트·undated)과 별표 토글 쓰기 경계를 검증한다', async ({ page }) => {
  const SECRET = 'CANARY_SECRET_TOKEN_9911';
  const ACCOUNT_NO = '50123456-01';
  const BROKER_ID = '9876543210';
  const REQUEST_ID = '99998888-7777-4666-8555-444433332222';
  const RAW_ERR = 'RAW_UPSTREAM_KIS_ERROR_TRACE_8844';

  const state = snapshot();
  const at = state.status.lastSuccessAt!;
  state.connection.message = `${SECRET} ${ACCOUNT_NO}`;
  state.connection.status.error = `${SECRET} ${RAW_ERR}`;
  state.events = [{ id: 'ev1', time: at, level: 'error', title: SECRET, detail: `${ACCOUNT_NO} ${BROKER_ID}`, read: false, requestId: REQUEST_ID }];
  state.orders = [{ id: 'o1', code: '005930', side: 'buy', qty: 1, price: 70_000, status: 'pending', createdAt: at, source: SECRET, fee: 0, requestId: REQUEST_ID }];
  state.strategies[0].name = `전략 ${SECRET}`;

  await page.addInitScript(() => {
    const store = { copied: '', deny: false };
    (window as Window & { __mktClip?: typeof store }).__mktClip = store;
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

  await setup(page, state);
  await page.route('**/api/market/quote', async route => {
    const { code } = route.request().postDataJSON();
    if (code === '00088K') {
      await route.fulfill({ status: 400, json: { error: `${RAW_ERR} ${SECRET} ${ACCOUNT_NO}` } });
      return;
    }
    await route.fulfill({ json: { quote: quote(code) } });
  });

  const writePosts: { path: string; body: unknown }[] = [];
  page.on('request', req => {
    const path = new URL(req.url()).pathname;
    if (req.method() !== 'GET' && path !== '/api/market/quote') {
      writePosts.push({ path, body: req.postDataJSON() });
    }
  });

  await page.goto('/market');

  // 양성 대조: 자유 오류 원문 카나리가 화면 행 오류에 실제로 주입·노출되었는지 먼저 검증
  await expect(page.locator('tbody tr').filter({ hasText: '한화우' })).toContainText(RAW_ERR);
  await expect(page.locator('tbody tr').filter({ hasText: '한화우' })).toContainText(SECRET);

  // Quick Nav 데드 #id 0건 + 포커스 이동
  const nav = page.getByRole('navigation', { name: '시장 탐색 빠른 이동' });
  const hrefs = await nav.locator('a').evaluateAll(els => els.map(el => el.getAttribute('href') ?? ''));
  expect(hrefs.length).toBeGreaterThan(0);
  for (const href of hrefs) {
    expect(href.startsWith('#')).toBe(true);
    await expect(page.locator(`#${href.slice(1)}`)).toHaveCount(1);
  }
  await nav.getByRole('link', { name: '진단 허브', exact: true }).click();
  await expect(page.locator('#market-diagnostics')).toBeFocused();

  // HUD 4카드
  await expect(page.locator('#market-hud .market-hud-card')).toHaveCount(4);

  // 레이더 원클릭 필터 (거래정지 -> 에코프로비엠 1건 -> 적용 필터 해제)
  const radar = page.locator('#market-radar');
  await radar.getByRole('button', { name: /^거래정지 \(1\)$/ }).click();
  await expect(page.locator('#market-search')).toBeFocused();
  await expect(page.locator('tbody tr')).toHaveCount(1);
  await expect(page.locator('tbody')).toContainText('에코프로비엠');
  await radar.getByRole('button', { name: '적용 필터 해제', exact: true }).click();
  await expect(page.getByText('검색 결과 13개', { exact: true })).toBeVisible();

  // 로컬 진단 백업 3종 카나리 0바이트 검증
  const { readFile } = await import('node:fs/promises');
  await nav.getByRole('link', { name: '진단 백업', exact: true }).click();
  await expect(page.locator('#market-backup details')).toHaveJSProperty('open', true);

  const [jsonDl] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: '진단 JSON 저장', exact: true }).click(),
  ]);
  expect(jsonDl.suggestedFilename()).toMatch(/^gon-stock03-market-diagnostic-\d{8}-\d{6}\.json$/);
  const jsonText = await readFile((await jsonDl.path())!, 'utf8');

  const [mdDl] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: '진단 Markdown 저장', exact: true }).click(),
  ]);
  expect(mdDl.suggestedFilename()).toMatch(/^gon-stock03-market-diagnostic-\d{8}-\d{6}\.md$/);
  const mdText = await readFile((await mdDl.path())!, 'utf8');

  await page.getByRole('button', { name: '진단 요약 복사 (Markdown)', exact: true }).click();
  const clipText = await page.evaluate(() => (window as Window & { __mktClip?: { copied: string } }).__mktClip?.copied ?? '');
  expect(clipText).toContain('# GON Stock 시장 탐색 진단 요약');

  for (const out of [jsonText, mdText, clipText]) {
    expect(out).not.toContain(SECRET);
    expect(out).not.toContain(ACCOUNT_NO);
    expect(out).not.toContain(BROKER_ID);
    expect(out).not.toContain(REQUEST_ID);
    expect(out).not.toContain(RAW_ERR);
  }

  // 클립보드 거부 안전 포착
  await page.evaluate(() => {
    const store = (window as Window & { __mktClip?: { deny: boolean } }).__mktClip;
    if (store) store.deny = true;
  });
  await page.getByRole('button', { name: '진단 요약 복사 (Markdown)', exact: true }).click();
  await expect(page.locator('#market-backup .market-live-note')).toContainText('클립보드 복사에 실패');

  // 여기까지 쓰기 POST 0건 확인
  expect(writePosts).toEqual([]);

  // 별표 토글 명시 클릭 -> POST /api/watchlist 정확히 1건
  await page.getByRole('button', { name: '한화우 관심 등록', exact: true }).click();
  await expect.poll(() => writePosts.length).toBe(1);
  expect(writePosts).toEqual([{ path: '/api/watchlist', body: { code: '00088K' } }]);

  // 오프라인(503) + 마스터 실패 시 미확인 분리 및 undated 파일명 확인
  await page.route('**/api/state', route => route.fulfill({ status: 503, body: 'unavailable' }));
  await page.route('**/api/data/master', route => route.fulfill({ status: 503, body: 'unavailable' }));
  await page.reload();
  await expect(page.getByText('종목 마스터를 불러오지 못했습니다.', { exact: false })).toBeVisible();
  await expect(page.locator('#market-hud .market-hud-card').nth(3)).toContainText('미확인');
  await page.locator('.market-backup-details summary').click();
  const [undatedDl] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: '진단 JSON 저장', exact: true }).click(),
  ]);
  expect(undatedDl.suggestedFilename()).toBe('gon-stock03-market-diagnostic-undated.json');
  const offlineJson = JSON.parse(await readFile((await undatedDl.path())!, 'utf8'));
  expect(offlineJson.available).toBe(false);
  expect(offlineJson.clockValid).toBe(false);
  expect(offlineJson.accounts.localStatusPhase).toBe('unknown');
  expect(offlineJson.accounts.watchlistCount).toBeNull();
  expect(offlineJson.accounts.kis).toBeNull();
});

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  test(`시장 탐색 ${viewport.width}px 로드 완료 후 첫 행 ratio:0.95·가로 오버플로 0px·도움말/필터 열림 무오버플로를 유지한다`, async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.setViewportSize(viewport);
    await setup(page);
    await page.goto('/market');

    await expect(page.getByText('검색 결과 13개', { exact: true })).toBeVisible();
    const first = page.locator('tbody tr').first();
    await expect(first).toBeInViewport({ ratio: 0.95 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);

    await page.getByRole('button', { name: '사용방법 도움말', exact: true }).click();
    await expect(page.getByRole('region', { name: '시장 탐색 사용방법 도움말' })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);

    await page.getByRole('button', { name: /고급 필터 · 정렬/ }).click();
    await expect(page.getByRole('region', { name: '고급 필터 및 정렬' })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);

    expect(errors).toEqual([]);
  });
}

test('시세 기반 정렬(등락률·거래량)은 1·2페이지 호출 상한(8건/4건)과 행 집합을 유지하며 되먹임 재조회 0건을 보장한다', async ({ page }) => {
  const quoteFixture: Record<string, { change: number; volume: number }> = {
    '00088K': { change: -0.001, volume: 150_000 }, // 극소 음수 -0.00% 방지 검증 포함
    '005930': { change: 3.4, volume: 800_000 },
    '035420': { change: -1.2, volume: 220_000 },
    '069500': { change: 1.1, volume: 950_000 },
    '247540': { change: -3.5, volume: 40_000 },
    '300000': { change: 0.2, volume: 300_000 },
    '300001': { change: 5.8, volume: 120_000 },
    '300002': { change: -0.4, volume: 500_000 },
    // 2페이지 활성 4종목 (999999는 마스터 제외로 조회 대상 아님)
    '300003': { change: -2.0, volume: 50_000 },
    '300004': { change: 4.5, volume: 10_000 },
    '300005': { change: 0.5, volume: 900_000 },
    '300006': { change: -0.5, volume: 300_000 },
  };
  await setup(page);
  const calls: string[] = [];
  await page.route('**/api/market/quote', async route => {
    const { code } = route.request().postDataJSON() as { code: string };
    calls.push(code);
    const fx = quoteFixture[code] ?? { change: 0, volume: 1000 };
    await route.fulfill({ json: { quote: { ...quote(code), change: fx.change, volume: fx.volume } } });
  });

  await page.goto('/market');
  await expect(page.getByText('검색 결과 13개', { exact: true })).toBeVisible();

  // 1페이지: change-desc 활성화 상태에서 1라운드(정확히 8건)로 수렴, 중복 재시작 0건
  await page.getByRole('button', { name: /고급 필터 · 정렬/ }).click();
  const drawer = page.getByRole('region', { name: '고급 필터 및 정렬' });
  await expect(drawer).toContainText('공개 마스터 스냅샷 기준');
  await expect(drawer).toContainText('수신된 KIS 시세를 즉시 반영');
  await expect(page.locator('#market-radar')).toContainText('공개 마스터 스냅샷 기준');
  const sortSelect = page.getByRole('combobox', { name: '정렬 기준', exact: true });
  await sortSelect.selectOption('change-desc');
  await expect(drawer).toContainText('현재 페이지 최대 8종목의 시세 도착 순서에 따라 행이 재정렬되며, 조회 대상 종목 집합은 바뀌지 않습니다.');
  await expect.poll(() => calls.length).toBe(8);
  await page.waitForTimeout(600);
  expect(calls.length).toBe(8);
  // 1페이지 최고 등락률 300001 (+5.80%)가 최상단, 극소 음수 -0.001은 -0.00% 대신 +0.00%(0.00%)로 표시됨
  await expect(page.locator('tbody tr').first()).toContainText('300001');
  const hanwhaRow = page.locator('tbody tr').filter({ hasText: '한화우' });
  await expect(hanwhaRow).not.toContainText('-0.00%');
  await expect(hanwhaRow.locator('.market-change')).toContainText('0.00%');
  await expect(hanwhaRow.locator('.market-change')).toContainText('+0.00%');

  // 2페이지로 이동 -> page 2 활성 4종목만 1라운드(정확히 4건) 조회, 1페이지로 밀림 0건
  calls.length = 0;
  await page.getByRole('button', { name: '다음 페이지', exact: true }).click();
  await expect(page.getByText('2 / 2페이지', { exact: true })).toBeVisible();
  await expect.poll(() => calls.length).toBe(4);
  await page.waitForTimeout(600);
  expect(calls.length).toBe(4);
  expect(calls).toEqual(['300003', '300004', '300005', '300006']);
  expect(calls).not.toContain('999999');

  // 2페이지 유지 및 행 코드 집합 불변 + change-desc 순서 검증
  await expect(page.getByText('2 / 2페이지', { exact: true })).toBeVisible();
  const page2ChangeOrder = await page.locator('tbody tr button.market-name').evaluateAll(els =>
    els.map(el => el.id.replace('market-open-', '')),
  );
  expect(page2ChangeOrder).toEqual(['300004', '300005', '300006', '300003', '999999']);

  // volume-desc 전환 시 추가 /api/market/quote 호출 0건 + 현재 페이지 거래량 내림차순 정렬
  await sortSelect.selectOption('volume-desc');
  await page.waitForTimeout(500);
  expect(calls.length).toBe(4);
  await expect(page.getByText('2 / 2페이지', { exact: true })).toBeVisible();
  const page2VolOrder = await page.locator('tbody tr button.market-name').evaluateAll(els =>
    els.map(el => el.id.replace('market-open-', '')),
  );
  expect(page2VolOrder).toEqual(['300005', '300006', '300003', '300004', '999999']);
});

test('/watchlist 390px 모바일은 가로 오버플로 0px·첫 행 95% 뷰포트·관심종목 고유 관제 UI 존재 및 /market 전용 ID 0건을 유지한다', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const state = snapshot();
  state.watchlist = ['00088K', '005930'];
  await setup(page, state);

  await page.goto('/watchlist');
  const first = page.locator('tbody tr').first();
  await expect(first).toBeVisible();
  await expect(first).toBeInViewport({ ratio: 0.95 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  expect(await page.locator('.table-scroll').evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);

  // /watchlist 고유 UI 존재 검증
  await expect(page.getByRole('button', { name: '사용방법 도움말', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '빠른 추가', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /고급 필터 · 정렬/ })).toBeVisible();
  await expect(page.getByRole('navigation', { name: '관심종목 빠른 이동' })).toBeVisible();
  await expect(page.locator('#watchlist-hud')).toBeVisible();
  await expect(page.locator('#watchlist-radar')).toBeVisible();
  await expect(page.locator('#watchlist-pulse')).toBeVisible();
  await expect(page.locator('#watchlist-diagnostics')).toBeVisible();
  await expect(page.locator('#watchlist-backup')).toBeVisible();

  // 도움말 열기 -> /watchlist 전용 도움말 노출 및 /market 전용 도움말 0건
  await page.getByRole('button', { name: '사용방법 도움말', exact: true }).click();
  await expect(page.getByRole('region', { name: '관심종목 사용방법 도움말' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);

  // /market 전용 위젯 및 ID 0건 부정 단언
  await expect(page.getByRole('region', { name: '시장 탐색 사용방법 도움말' })).toHaveCount(0);
  await expect(page.getByRole('navigation', { name: '시장 탐색 빠른 이동' })).toHaveCount(0);
  await expect(page.locator('#market-hud')).toHaveCount(0);
  await expect(page.locator('#market-radar')).toHaveCount(0);
  await expect(page.locator('#market-diagnostics')).toHaveCount(0);
  await expect(page.locator('#market-backup')).toHaveCount(0);
});
