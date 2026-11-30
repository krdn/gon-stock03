import { expect, test, type Page } from '@playwright/test';
import { snapshot } from '../snapshot';

const instruments = [
  { code: '069500', name: '예시 지수 ETF', exchange: 'KOSPI', kind: 'etf', isin: 'fixture-etf', group: 'EF' },
  { code: '005930', name: '예시 반도체', exchange: 'KOSPI', kind: 'stock', isin: 'fixture-stock', group: 'ST' },
];
const removed = [{ ...instruments[1], code: '999999', name: '예시 제외', removedAt: '2026-11-10T00:00:00.000Z' }];
async function fixture(page: Page, saved: string[], partial = false) {
  const state = snapshot();
  state.watchlist = saved;
  const at = new Date().toISOString();
  const sources = (partial ? ['KOSPI'] : ['KOSPI', 'KOSDAQ']).map(exchange => ({
    exchange, source: 'https://example.test/fixture', phase: 'ready', observedAt: at, lastSuccessAt: at, sha256: 'fixture', count: 2, error: null,
  }));
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.route('**/api/data/master', route => route.fulfill({ json: { instruments, removed, sources } }));
  await page.route('**/api/market/quote', route => route.fulfill({ status: 400, json: { error: '격리 예시 · 시세 미연결' } }));
  await page.route('**/api/kis/market', route => route.fulfill({ status: 400, json: { error: '격리 예시 · 시세 미연결' } }));
  return state;
}

for (const route of ['/watchlist', '/market']) {
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    test(`${route} 상세와 트레이딩의 Back/Forward 및 키보드 복귀 ${viewport.width}`, async ({ page, context }) => {
      await page.setViewportSize(viewport);
      await context.grantPermissions(['clipboard-read', 'clipboard-write']);
      await fixture(page, ['069500', '888888']);
      await page.goto(route);
      const first = page.locator('tbody tr').first();
      await expect(first).toContainText('미수신 · 조회 실패');
      await expect(first).toBeInViewport({ ratio: 0.95 });
      expect(await page.locator('.table-scroll').evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
      const search = page.getByRole('textbox', { name: '종목명 또는 코드 검색' });
      const etf = page.getByRole('button', { name: 'ETF', exact: true });
      const trigger = page.getByRole('button', { name: '예시 지수 ETF 상세' });
      const detail = page.getByRole('region', { name: '종목 상세' });
      await search.pressSequentially('0695');
      await etf.press('Space');
      const listURL = route + '?q=0695&market=ETF';
      const detailURL = listURL + '&detail=069500';
      async function expectList() {
        await expect(page).toHaveURL(listURL);
        await expect(detail).toHaveCount(0);
        await expect(trigger).toBeFocused();
        await expect(trigger).toHaveAttribute('aria-expanded', 'false');
        await expect(search).toHaveValue('0695');
        await expect(etf).toHaveAttribute('aria-pressed', 'true');
      }
      async function expectDetail() {
        await expect(page).toHaveURL(detailURL);
        await expect(detail).toBeFocused();
        await expect(trigger).toHaveAttribute('aria-expanded', 'true');
        await expect(detail).toContainText('예시 지수 ETF · 069500');
        await expect(search).toHaveValue('0695');
        await expect(etf).toHaveAttribute('aria-pressed', 'true');
      }
      await trigger.press('Enter');
      await expectDetail();
      if (route === '/watchlist') {
        await detail.getByRole('button', { name: '종목코드 복사' }).press('Enter');
        await expect(detail.getByRole('status')).toContainText('069500');
        expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('069500');
      }
      await detail.getByRole('link', { name: '트레이딩에서 시세 보기' }).press('Enter');
      await expect(page).toHaveURL('/trade?code=069500');
      await expect(page.getByLabel('실제 시세 종목코드')).toHaveValue('069500');
      await page.goBack();
      await expectDetail();
      await page.goForward();
      await expect(page).toHaveURL('/trade?code=069500');
      await expect(page.getByLabel('실제 시세 종목코드')).toHaveValue('069500');
      await page.goBack();
      await expectDetail();
      await page.reload();
      await expectDetail();
      await detail.press('Escape');
      await expectList();
      await trigger.press('Enter');
      await expect(detail).toBeFocused();
      await page.goBack();
      await expectList();
      await page.goForward();
      await expectDetail();
    });
  }
}

test('페이지를 떠날 때 시장·관심종목 이력 리스너를 해제한다', async ({ page, context, browserName }) => {
  test.skip(browserName !== 'chromium', 'Chromium DevTools의 활성 리스너 목록을 측정한다.');
  await fixture(page, ['069500']);
  await page.goto('/trade?code=069500');
  await expect(page.getByLabel('실제 시세 종목코드')).toHaveValue('069500');
  const cdp = await context.newCDPSession(page);
  async function listenerCount() {
    const { result } = await cdp.send('Runtime.evaluate', {
      expression: '(getEventListeners(window).popstate || []).length', includeCommandLineAPI: true, returnByValue: true,
    });
    return result.value as number;
  }
  const routerListeners = await listenerCount();
  for (const route of ['/watchlist', '/market']) {
    await page.locator(`nav a[href="${route}"]`).click();
    await expect(page.getByRole('button', { name: '예시 지수 ETF 상세' })).toBeVisible();
    await expect.poll(listenerCount).toBe(routerListeners + 1);
    await page.goBack();
    await expect(page.getByLabel('실제 시세 종목코드')).toHaveValue('069500');
    await expect.poll(listenerCount).toBe(routerListeners);
  }
  await cdp.detach();
});

test('관심에서 제외·미확인 종목의 검색과 직접 링크를 구분한다', async ({ page }) => {
  await fixture(page, ['888888'], true);
  await page.goto('/watchlist?detail=888888');
  const detail = page.getByRole('region', { name: '종목 상세' });
  await expect(detail).toContainText('마스터 미확인');
  await expect(detail.getByRole('link', { name: '트레이딩에서 시세 보기' })).toHaveCount(0);
  await detail.press('Escape');
  await expect(page.locator('#market-open-888888')).toBeFocused();
  const search = page.getByRole('textbox', { name: '종목명 또는 코드 검색' });
  await search.fill('999999');
  await expect(page.locator('.empty')).toContainText('관심종목으로 추가할 수 없습니다');
  await search.fill('777777');
  await expect(page.locator('.empty')).toContainText('전체 마스터를 확인하지 못했습니다');
  await page.getByRole('button', { name: '검색 조건 지우기' }).press('Space');
  await expect(search).toBeFocused();
  await expect(page.locator('tbody tr')).toHaveCount(1);
  await page.goto('/watchlist?detail=777777');
  await expect(page.getByText('이 목록에서 선택한 상세 종목을 확인하지 못했습니다.', { exact: false })).toBeVisible();
});

test('관심 해제 뒤 다음 행과 마지막 빈 목록에서 키보드를 이어 쓴다', async ({ page }) => {
  const state = await fixture(page, ['069500', '005930']);
  await page.route('**/api/watchlist', route => {
    const { code } = route.request().postDataJSON();
    state.watchlist = state.watchlist.filter(saved => saved !== code);
    state.revision++;
    return route.fulfill({ json: {} });
  });
  await page.goto('/watchlist');
  await page.getByRole('button', { name: '예시 지수 ETF 상세' }).press('Enter');
  await expect(page.getByRole('region', { name: '종목 상세' })).toBeFocused();
  await page.getByRole('button', { name: '예시 지수 ETF 관심 해제' }).press('Space');
  await expect(page).not.toHaveURL(/detail=/);
  await expect(page.getByText('이 목록에서 선택한 상세 종목을 확인하지 못했습니다.', { exact: false })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '예시 반도체 상세' })).toBeFocused();
  await page.getByRole('button', { name: '예시 반도체 관심 해제' }).press('Space');
  await expect(page.getByRole('textbox', { name: '종목명 또는 코드 검색' })).toBeFocused();
  await expect(page.getByText('관심종목이 없습니다', { exact: true })).toBeVisible();
});

test('마스터 첫 응답을 기다리는 동안 저장 코드의 분류와 상세를 확정하지 않는다', async ({ page }) => {
  await fixture(page, ['069500']);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/data/master', async route => { await gate; await route.fallback(); });
  try {
    await page.goto('/watchlist?detail=069500');
    await expect(page.getByRole('heading', { name: '종목 마스터를 확인하고 있습니다' })).toBeVisible();
    await expect(page.getByText('저장된 관심종목 1개 · 마스터 확인 중')).toBeVisible();
    await expect(page.getByRole('region', { name: '종목 상세' })).toHaveCount(0);
  } finally {
    release();
  }
  await expect(page.getByRole('region', { name: '종목 상세' })).toBeFocused();
});

test('관심목록이 0개면 마스터 실패·필터와 독립적으로 비어 있음을 알린다', async ({ page }) => {
  await fixture(page, []);
  await page.route('**/api/data/master', route => route.fulfill({ status: 503, body: 'fixture' }));
  await page.goto('/watchlist?market=KOSPI&q=777777');
  await expect(page.getByRole('alert').filter({ hasText: '마스터를 불러오지 못했습니다' })).toBeVisible();
  await expect(page.getByRole('heading', { name: '관심종목이 없습니다' })).toBeVisible();
  await page.getByRole('button', { name: '검색 조건 지우기' }).press('Enter');
  await expect(page.getByRole('textbox', { name: '종목명 또는 코드 검색' })).toBeFocused();
  await expect(page).toHaveURL(/\/watchlist$/);
});

test('관심종목 4탭 WAI-ARIA 도움말은 키보드 탐색·Escape 포커스 복귀·서버 호출 0건을 보장한다', async ({ page }) => {
  await fixture(page, ['069500', '005930']);
  await page.goto('/watchlist');
  await expect(page.locator('tbody tr')).toHaveCount(2);

  const apiCallsAfterLoad: string[] = [];
  page.on('request', req => {
    const path = new URL(req.url()).pathname;
    if (path.startsWith('/api/') && path !== '/api/state' && path !== '/api/market/quote') {
      apiCallsAfterLoad.push(`${req.method()} ${path}`);
    }
  });

  const helpBtn = page.getByRole('button', { name: '사용방법 도움말', exact: true });
  await expect(helpBtn).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByRole('region', { name: '관심종목 사용방법 도움말' })).toHaveCount(0);

  await helpBtn.click();
  await expect(helpBtn).toHaveAttribute('aria-expanded', 'true');
  const helpRegion = page.getByRole('region', { name: '관심종목 사용방법 도움말' });
  await expect(helpRegion).toBeVisible();

  const tab1 = helpRegion.getByRole('tab', { name: '처음부터 따라하기', exact: true });
  const tab2 = helpRegion.getByRole('tab', { name: '시세·보유·밴드·신선도 사전', exact: true });
  const tab3 = helpRegion.getByRole('tab', { name: '제외·미확인·거래제한·안전 경계', exact: true });
  const tab4 = helpRegion.getByRole('tab', { name: '읽기·쓰기 경계·백업·FAQ', exact: true });
  await expect(tab1).toHaveAttribute('aria-selected', 'true');

  await tab1.focus();
  await tab1.press('ArrowRight');
  await expect(tab2).toBeFocused();
  await expect(tab2).toHaveAttribute('aria-selected', 'true');
  await expect(helpRegion).toContainText('미실현 추정치');

  await tab2.press('ArrowRight');
  await expect(tab3).toBeFocused();
  await expect(tab3).toHaveAttribute('aria-selected', 'true');
  await expect(helpRegion).toContainText('마스터 기준 주의 건수');
  await expect(helpRegion).toContainText('수신 시세 기준 정지/정리매매');

  await tab3.press('End');
  await expect(tab4).toBeFocused();
  await expect(tab4).toHaveAttribute('aria-selected', 'true');
  await expect(helpRegion).toContainText('단방향 내보내기');

  await tab4.press('Home');
  await expect(tab1).toBeFocused();
  await expect(tab1).toHaveAttribute('aria-selected', 'true');

  await tab1.press('Escape');
  await expect(helpRegion).toHaveCount(0);
  await expect(helpBtn).toBeFocused();
  await expect(helpBtn).toHaveAttribute('aria-expanded', 'false');
  expect(apiCallsAfterLoad).toEqual([]);
});

test('관심종목 빠른 추가(메모리 검색 0 API·제외 차단·등록됨 표시)와 해제 1클릭 되돌리기가 동작한다', async ({ page }) => {
  const state = await fixture(page, ['069500']);
  const watchPosts: string[] = [];
  const masterRequests: string[] = [];
  await page.route('**/api/watchlist', route => {
    const { code } = route.request().postDataJSON() as { code: string };
    watchPosts.push(code);
    state.watchlist = state.watchlist.includes(code)
      ? state.watchlist.filter(c => c !== code)
      : [...state.watchlist, code];
    state.revision += 1;
    return route.fulfill({ json: {} });
  });
  await page.goto('/watchlist');
  await expect(page.locator('tbody tr')).toHaveCount(1);

  page.on('request', req => {
    const path = new URL(req.url()).pathname;
    if (path.startsWith('/api/data/master')) masterRequests.push(path);
  });

  // 기본 접힘 + 빠른 추가 열기
  const quickBtn = page.getByRole('button', { name: '빠른 추가', exact: true });
  await expect(quickBtn).toHaveAttribute('aria-expanded', 'false');
  await quickBtn.click();
  await expect(quickBtn).toHaveAttribute('aria-expanded', 'true');

  // 메인 검색창 유일성 유지
  await expect(page.getByRole('textbox', { name: '종목명 또는 코드 검색' })).toHaveCount(1);
  const quickInput = page.getByRole('textbox', { name: '빠른 추가 종목 검색' });
  await expect(quickInput).toBeVisible();

  // 제외 종목 차단
  await quickInput.fill('999999');
  await expect(page.getByRole('button', { name: '예시 제외 관심 빠른 추가' })).toBeDisabled();
  await expect(page.getByRole('region', { name: '관심종목 빠른 추가' })).toContainText('마스터 제외');

  // 이미 등록됨 표시 및 비활성
  await quickInput.fill('069500');
  await expect(page.getByRole('button', { name: '예시 지수 ETF 관심 빠른 추가' })).toBeDisabled();
  await expect(page.getByRole('region', { name: '관심종목 빠른 추가' })).toContainText('이미 등록됨');

  // 미등록 활성 종목 1클릭 추가
  await quickInput.fill('005930');
  await page.getByRole('button', { name: '예시 반도체 관심 빠른 추가' }).click();
  await expect(page.locator('tbody tr')).toHaveCount(2);
  expect(watchPosts).toEqual(['005930']);
  expect(masterRequests).toEqual([]);

  // 빠른 추가 Escape 닫기 -> 토글 버튼 포커스 복귀
  await quickInput.press('Escape');
  await expect(page.getByRole('region', { name: '관심종목 빠른 추가' })).toHaveCount(0);
  await expect(quickBtn).toBeFocused();

  // 관심 해제 -> 1클릭 되돌리기 바로 복구 및 해당 행 포커스 복귀(L3)
  await page.getByRole('button', { name: '예시 반도체 관심 해제' }).click();
  await expect(page.locator('tbody tr')).toHaveCount(1);
  await expect(page.getByRole('button', { name: '해제 되돌리기' })).toBeVisible();
  await page.getByRole('button', { name: '해제 되돌리기' }).click();
  await expect(page.locator('tbody tr')).toHaveCount(2);
  await expect(page.getByRole('button', { name: '예시 반도체 상세' })).toBeFocused();
  expect(watchPosts).toEqual(['005930', '005930', '005930']);
});

test('마스터 제외(999999)·미확인(888888) 해제 시 되돌리기 버튼 0건과 재등록 불가 안내를 표시하고, 되돌리기 실패 시 재시도 루프를 차단한다', async ({ page }) => {
  const state = await fixture(page, ['069500', '999999', '888888']);
  const watchPosts: string[] = [];
  let failNextWatchPost = false;
  await page.route('**/api/watchlist', route => {
    const { code } = route.request().postDataJSON() as { code: string };
    watchPosts.push(code);
    if (failNextWatchPost) {
      failNextWatchPost = false;
      return route.fulfill({ status: 400, json: { error: '지원하지 않는 종목입니다.' } });
    }
    state.watchlist = state.watchlist.includes(code)
      ? state.watchlist.filter(c => c !== code)
      : [...state.watchlist, code];
    state.revision += 1;
    return route.fulfill({ json: {} });
  });

  await page.goto('/watchlist');
  await expect(page.locator('tbody tr')).toHaveCount(3);
  await expect(page.locator('.watchlist-undo-bar')).toHaveCount(0);
  expect(await page.locator('.watchlist-live-bar-host').evaluate(el => el.getBoundingClientRect().height)).toBe(0);
  await expect(page.locator('[aria-live="polite"] button')).toHaveCount(0);

  // 1) 마스터 제외(999999) 해제 -> 해제 되돌리기 버튼 0건 + 불가 안내 + 닫기 포커스 복귀
  await page.getByRole('button', { name: '예시 제외 관심 해제' }).click();
  await expect(page.locator('tbody tr')).toHaveCount(2);
  await expect(page.getByRole('button', { name: '해제 되돌리기' })).toHaveCount(0);
  await expect(page.locator('.watchlist-undo-bar')).toContainText('마스터 제외 종목은 해제 후 다시 등록할 수 없습니다.');
  await expect(page.locator('[aria-live="polite"] button')).toHaveCount(0);
  expect(watchPosts).toEqual(['999999']);
  await page.getByRole('button', { name: '해제 안내 닫기' }).click();
  await expect(page.locator('.watchlist-undo-bar')).toHaveCount(0);
  expect(await page.locator('.watchlist-live-bar-host').evaluate(el => el.getBoundingClientRect().height)).toBe(0);
  await expect(page.getByRole('textbox', { name: '종목명 또는 코드 검색' })).toBeFocused();
  expect(watchPosts).toEqual(['999999']);

  // 2) 마스터 미확인(888888, state.instruments에도 없음) 해제 -> 해제 되돌리기 버튼 0건 + 불가 안내
  await page.getByRole('button', { name: '888888 관심 해제' }).click();
  await expect(page.locator('tbody tr')).toHaveCount(1);
  await expect(page.getByRole('button', { name: '해제 되돌리기' })).toHaveCount(0);
  await expect(page.locator('.watchlist-undo-bar')).toContainText('마스터 미확인 종목은 해제 후 다시 등록할 수 없습니다.');
  await expect(page.locator('[aria-live="polite"] button')).toHaveCount(0);
  expect(watchPosts).toEqual(['999999', '888888']);
  await page.getByRole('button', { name: '해제 안내 닫기' }).click();
  await expect(page.getByRole('textbox', { name: '종목명 또는 코드 검색' })).toBeFocused();
  expect(watchPosts).toEqual(['999999', '888888']);

  // 3) 활성 종목(069500) 해제 후 되돌리기 서버 실패 시 상단 role="alert" 중복 없이 undo 바 1곳에서만 실패 안내 + 재시도 루프 차단
  await page.getByRole('button', { name: '예시 지수 ETF 관심 해제' }).click();
  await expect(page.getByRole('button', { name: '해제 되돌리기' })).toBeVisible();
  await expect(page.locator('[aria-live="polite"] button')).toHaveCount(0);
  failNextWatchPost = true;
  await page.getByRole('button', { name: '해제 되돌리기' }).click();
  await expect(page.getByRole('button', { name: '해제 되돌리기' })).toHaveCount(0);
  await expect(page.getByRole('alert').filter({ hasText: '관심목록 저장 실패' })).toHaveCount(0);
  await expect(page.locator('.watchlist-undo-bar .watchlist-undo-message')).toContainText('해제 되돌리기에 실패했습니다.');
  await expect(page.locator('[aria-live="polite"] button')).toHaveCount(0);
  await page.getByRole('button', { name: '해제 안내 닫기' }).click();
  await expect(page.locator('.watchlist-undo-bar')).toHaveCount(0);
  expect(await page.locator('.watchlist-live-bar-host').evaluate(el => el.getBoundingClientRect().height)).toBe(0);
  await expect(page.getByRole('textbox', { name: '종목명 또는 코드 검색' })).toBeFocused();
});

test('관심종목 상세는 보유 평단 괴리·KIS 이전 잔고·일일 밴드·일지/미체결 맥락을 노출하고 #market-detail status 충돌이 없다', async ({ page }) => {
  const JOURNAL_CANARY = 'SECRET_JOURNAL_CANARY_TEXT_4488';
  const state = snapshot();
  const at = '2026-11-29T01:02:03.000Z';
  state.watchlist = ['005930', '069500', '999999', '888888'];
  state.positions = [{ code: '005930', qty: 10, average: 60_000 }];
  state.strategies = [{ ...state.strategies[0], id: 'st-1', code: '005930', active: true }];
  state.journal = [{ id: 'j-1', date: '2026-11-29', code: '005930', text: JOURNAL_CANARY }];
  state.connection = {
    ...state.connection,
    configured: true,
    connected: false,
    status: { ...state.connection.status, phase: 'stale', complete: false, observedAt: at, lastSuccessAt: at, pages: 1 },
    balance: { cash: 500_000, totalEquity: 1_200_000, positions: [{ code: '005930', name: '예시 반도체', qty: 4, average: 66_000, price: 68_000 }] },
  };
  state.paperRisk = {
    day: '20261129',
    baselineEquity: 1_200_000,
    unresolvedCount: 1,
    orders: {
      observedAt: at,
      rows: [{ code: '005930', side: 'buy', price: 69_000, remaining: 3, cancelled: false }],
    },
  };

  const richInstruments = [
    { code: '005930', name: '예시 반도체', exchange: 'KOSPI', kind: 'stock', isin: 'KR7005930003', group: 'ST', sector: '전기전자' },
    { code: '069500', name: '예시 지수 ETF', exchange: 'KOSPI', kind: 'etf', isin: 'KR7069500007', group: 'EF' },
  ];
  const sources = ['KOSPI', 'KOSDAQ'].map(exchange => ({
    exchange, source: 'https://example.test/fixture', phase: 'ready', observedAt: at, lastSuccessAt: at, sha256: 'a'.repeat(64), count: 2, error: null,
  }));
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.route('**/api/data/master', route => route.fulfill({ json: { instruments: richInstruments, removed, sources } }));
  await page.route('**/api/market/quote', async route => {
    const { code } = route.request().postDataJSON() as { code: string };
    await route.fulfill({
      json: {
        quote: {
          code,
          price: 72_000,
          change: 2.5,
          upper: 90_000,
          lower: 54_000,
          tickSize: 100,
          stopped: false,
          volume: 200_000,
          sector: '전기전자',
          liquidation: false,
          receivedAt: at,
        },
      },
    });
  });

  await page.goto('/watchlist');
  const semiRow = page.getByRole('row').filter({ hasText: '예시 반도체' });
  await expect(semiRow).toContainText('DEMO 보유');
  await expect(semiRow).toContainText('KIS 이전 보유');
  await expect(semiRow).toContainText('전략 1 (활성 1)');
  await expect(semiRow).toContainText('일지 1');
  await expect(semiRow).toContainText('미체결 1');

  // 키보드 Tab 순서 보존: 상세 버튼 다음 Tab -> 관심 해제 버튼
  const detailTrigger = page.getByRole('button', { name: '예시 반도체 상세', exact: true });
  await detailTrigger.focus();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: '예시 반도체 관심 해제', exact: true })).toBeFocused();

  // 상세 패널 확장 검증
  await detailTrigger.click();
  const detail = page.getByRole('region', { name: '종목 상세' });
  await expect(detail).toBeVisible();
  await expect(detail.getByRole('status')).toHaveCount(0);
  await expect(detail.getByRole('alert')).toHaveCount(0);
  await expect(detail).toContainText('KR7005930003');
  await expect(detail).toContainText('ST · 주권');
  await expect(detail).toContainText('일일 가격 밴드 50.0% 위치');
  await expect(detail).toContainText('100원');
  await expect(detail).toContainText('평단 괴리 +20.00%');
  await expect(detail).toContainText('추정 손익 +120,000원');
  await expect(detail).toContainText('이전 전체 성공값 · 최신 아님');
  await expect(detail).toContainText('미실현 추정치');
  await expect(detail).toContainText('일지 1건');
  await expect(detail).toContainText('KIS 미체결 1건');
  await expect(detail).toContainText('관측 2026-11-29 10:02:03 KST');
  await expect(detail).not.toContainText(JOURNAL_CANARY);
  await expect(detail.getByRole('link', { name: /KIS 모의 매매 열기/ })).toHaveCount(1);

  // L2: 하단 HUD 및 진단 허브에도 KIS 미체결 관측 KST 시각 표기
  await expect(page.locator('#watchlist-hud')).toContainText('관측 2026-11-29 10:02:03 KST');
  await expect(page.locator('#watchlist-diagnostics')).toContainText('관측 2026-11-29 10:02:03 KST');

  // L1: 미보유 종목 상세는 중립 표기 '미보유'만 사용('매수 대기 후보' 문구 미노출)
  await page.getByRole('button', { name: '예시 지수 ETF 상세' }).click();
  await expect(detail).toContainText('미보유');
  await expect(detail).not.toContainText('매수 대기');

  // 제외·미확인 상세에서는 트레이딩 시세 보기·KIS 모의 매매 열기 링크 모두 미노출
  await page.getByRole('button', { name: '예시 제외 상세' }).click();
  await expect(detail.getByRole('link', { name: /트레이딩에서 시세 보기/ })).toHaveCount(0);
  await expect(detail.getByRole('link', { name: /KIS 모의 매매 열기/ })).toHaveCount(0);
  await page.getByRole('button', { name: '888888 상세' }).click();
  await expect(detail.getByRole('link', { name: /트레이딩에서 시세 보기/ })).toHaveCount(0);
  await expect(detail.getByRole('link', { name: /KIS 모의 매매 열기/ })).toHaveCount(0);
});

test('관심종목 12종목 2페이지 시세 정렬은 1p 8건/2p 4건 상한·-0.00% 정규화·페이지 점프를 보장한다', async ({ page }) => {
  const at = '2026-11-29T01:02:03.000Z';
  const twelve = Array.from({ length: 12 }, (_, idx) => ({
    code: String(400001 + idx),
    name: `관심종목 ${idx + 1}`,
    exchange: idx < 6 ? 'KOSPI' : 'KOSDAQ',
    kind: 'stock',
    isin: `KR740000${String(idx).padStart(4, '0')}`,
    group: 'ST',
    sector: idx < 6 ? '전기전자' : '바이오',
  }));
  const state = snapshot();
  state.watchlist = [...twelve.map(r => r.code), '999999'];

  const quoteFixture: Record<string, { change: number; volume: number }> = {
    '400001': { change: -0.001, volume: 120_000 },
    '400002': { change: 4.5, volume: 800_000 },
    '400003': { change: -1.3, volume: 300_000 },
    '400004': { change: 1.8, volume: 950_000 },
    '400005': { change: -3.2, volume: 40_000 },
    '400006': { change: 0.4, volume: 220_000 },
    '400007': { change: 6.1, volume: 110_000 },
    '400008': { change: -0.6, volume: 510_000 },
    '400009': { change: -2.0, volume: 60_000 },
    '400010': { change: 5.2, volume: 15_000 },
    '400011': { change: 0.7, volume: 990_000 },
    '400012': { change: -0.3, volume: 330_000 },
  };
  const sources = ['KOSPI', 'KOSDAQ'].map(exchange => ({
    exchange, source: 'https://example.test/fixture', phase: 'ready', observedAt: at, lastSuccessAt: at, sha256: 'a'.repeat(64), count: 6, error: null,
  }));
  const calls: string[] = [];
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.route('**/api/data/master', route => route.fulfill({ json: { instruments: twelve, removed, sources } }));
  await page.route('**/api/market/quote', async route => {
    const { code } = route.request().postDataJSON() as { code: string };
    calls.push(code);
    const fx = quoteFixture[code] ?? { change: 0, volume: 1000 };
    await route.fulfill({
      json: {
        quote: {
          code,
          price: 50_000,
          change: fx.change,
          upper: 65_000,
          lower: 35_000,
          tickSize: 100,
          stopped: false,
          volume: fx.volume,
          sector: '전기전자',
          liquidation: false,
          receivedAt: at,
        },
      },
    });
  });

  await page.goto('/watchlist');
  await expect(page.getByText('1 / 2페이지', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: /고급 필터 · 정렬/ }).click();
  const sortSelect = page.getByRole('combobox', { name: '정렬 기준', exact: true });
  await sortSelect.selectOption('change-desc');

  await expect.poll(() => calls.length).toBe(8);
  await page.waitForTimeout(500);
  expect(calls.length).toBe(8);
  await expect(page.locator('tbody tr').first()).toContainText('400007');
  await expect(page.locator('tbody tr').filter({ hasText: '400001' })).not.toContainText('-0.00%');

  // 2페이지 점프 select로 이동 -> 2페이지 활성 4건만 조회 (999999 제외)
  calls.length = 0;
  await page.getByRole('combobox', { name: '페이지 이동', exact: true }).selectOption('2');
  await expect(page.getByText('2 / 2페이지', { exact: true })).toBeVisible();
  await expect.poll(() => calls.length).toBe(4);
  await page.waitForTimeout(500);
  expect(calls).toEqual(['400009', '400010', '400011', '400012']);
  expect(calls).not.toContain('999999');

  const page2ChangeOrder = await page.locator('tbody tr button.market-name').evaluateAll(els =>
    els.map(el => el.id.replace('market-open-', '')),
  );
  expect(page2ChangeOrder).toEqual(['400010', '400011', '400012', '400009', '999999']);

  await sortSelect.selectOption('volume-desc');
  await page.waitForTimeout(400);
  expect(calls.length).toBe(4);
  const page2VolOrder = await page.locator('tbody tr button.market-name').evaluateAll(els =>
    els.map(el => el.id.replace('market-open-', '')),
  );
  expect(page2VolOrder).toEqual(['400011', '400012', '400009', '400010', '999999']);
});

test('관심종목 하단 관제 워크벤치(HUD·레이더·펄스·진단·단방향 백업 보안)와 최초 연결 전/오프라인 정직 분리를 검증한다', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const JOURNAL_CANARY = 'WL_E2E_JOURNAL_SECRET_7799';
  const RAW_ERR_CANARY = 'WL_E2E_RAW_ERR_SECRET_6688';
  const at = '2026-11-29T01:02:03.000Z';

  // 1) 최초 연결 전(!server) -> 하단 워크벤치 포함 프리뷰 4종목 노출 0건
  const masterPayload = {
    instruments: [
      { code: '005930', name: '삼성전자', exchange: 'KOSPI', kind: 'stock', isin: 'KR7005930003', group: 'ST', sector: '전기전자' },
      { code: '000660', name: 'SK하이닉스', exchange: 'KOSPI', kind: 'stock', isin: 'KR7000660001', group: 'ST', sector: '전기전자' },
      { code: '069500', name: 'KODEX 200', exchange: 'KOSPI', kind: 'etf', isin: 'KR7069500007', group: 'EF' },
    ],
    removed,
    sources: ['KOSPI', 'KOSDAQ'].map(exchange => ({
      exchange, source: 'https://example.test/fixture', phase: 'ready', observedAt: at, lastSuccessAt: at, sha256: 'a'.repeat(64), count: 2, error: null,
    })),
  };
  await page.route('**/api/state', route => route.fulfill({ status: 503, body: 'offline' }));
  await page.route('**/api/data/master', route => route.fulfill({ json: masterPayload }));
  await page.route('**/api/market/quote', route => route.fulfill({ status: 400, json: { error: RAW_ERR_CANARY } }));

  await page.goto('/watchlist');
  await expect(page.getByText('관심목록을 확인하지 못했습니다', { exact: true })).toBeVisible();
  await expect(page.getByText('저장된 관심종목 4개', { exact: false })).toHaveCount(0);
  await expect(page.locator('#watchlist-hud')).toContainText('저장 목록 미확인');
  await expect(page.locator('#watchlist-hud')).toContainText('미확인');
  await expect(page.locator('input[type="file"]')).toHaveCount(0);

  // 2) 정상 연결 후 하단 워크벤치 전 기능 및 단방향 백업 카나리 0바이트 검증
  const state = snapshot();
  state.watchlist = ['005930', '000660', '069500'];
  state.positions = [{ code: '005930', qty: 5, average: 68_000 }];
  state.journal = [{ id: 'j1', date: '2026-11-29', code: '005930', text: JOURNAL_CANARY }];
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.route('**/api/market/quote', async route => {
    const { code } = route.request().postDataJSON() as { code: string };
    if (code === '069500') {
      await route.fulfill({ status: 400, json: { error: `조회 실패 ${RAW_ERR_CANARY}` } });
      return;
    }
    await route.fulfill({
      json: {
        quote: {
          code,
          price: 72_000,
          change: code === '005930' ? 2.4 : -1.1,
          upper: 90_000,
          lower: 50_000,
          tickSize: 100,
          stopped: false,
          volume: 150_000,
          sector: '전기전자',
          liquidation: false,
          receivedAt: at,
        },
      },
    });
  });

  await page.reload();
  await expect(page.locator('tbody tr')).toHaveCount(3);
  await expect(page.getByRole('navigation', { name: '관심종목 빠른 이동' })).toBeVisible();
  await expect(page.locator('#watchlist-hud')).toContainText('저장 3종목');
  await expect(page.locator('#watchlist-radar')).toContainText('편중 주의');

  // 펄스 카드 클릭 -> 종목 상세 포커스 이동
  await page.getByRole('button', { name: '삼성전자 시세 펄스 상세 열기' }).click();
  await expect(page.getByRole('region', { name: '종목 상세' })).toBeFocused();
  await expect(page.getByRole('region', { name: '종목 상세' })).toContainText('삼성전자 · 005930');

  // 단방향 백업: 코드 목록 복사 + Markdown 복사 카나리 0바이트
  const writePosts: string[] = [];
  page.on('request', req => {
    if (req.method() !== 'GET' && !req.url().includes('/api/market/quote')) {
      writePosts.push(new URL(req.url()).pathname);
    }
  });
  await page.locator('#watchlist-backup summary').click();
  await page.getByRole('button', { name: '관심 코드 목록 복사' }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('005930, 000660, 069500');

  await page.getByRole('button', { name: '진단 요약 복사 (Markdown)' }).click();
  const copiedMd = await page.evaluate(() => navigator.clipboard.readText());
  expect(copiedMd).toContain('# GON Stock 관심종목 진단 요약');
  expect(copiedMd).toContain('005930, 000660, 069500');
  expect(copiedMd).not.toContain(JOURNAL_CANARY);
  expect(copiedMd).not.toContain(RAW_ERR_CANARY);
  expect(writePosts).toEqual([]);

  // 레이더 원클릭 필터: 보유종목만 -> 1건
  await page.getByRole('button', { name: /보유종목 \(1\)/ }).click();
  await expect(page.locator('tbody tr')).toHaveCount(1);
  await expect(page.locator('tbody tr').first()).toContainText('삼성전자');

  // 390px 반응형: 무가로스크롤 + 거래량 columnheader 미노출 + 첫 행 95% 뷰포트
  await page.getByRole('button', { name: '적용 필터 해제' }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator('tbody tr').first()).toBeInViewport({ ratio: 0.95 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  expect(await page.locator('.table-scroll').evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
  await expect(page.getByRole('columnheader', { name: '거래량' })).toBeHidden();
});

test('연결 후 오프라인(!available) 전환 시 계좌·전략·일지 연계를 미확인으로 분리하고 빠른 추가·해제 쓰기를 비활성화한다', async ({ page }) => {
  const state = await fixture(page, ['069500', '005930']);
  state.positions = [{ code: '005930', qty: 3, average: 70_000 }];
  await page.clock.install();
  await page.goto('/watchlist');
  await expect(page.locator('tbody tr')).toHaveCount(2);
  await expect(page.locator('#watchlist-hud')).toContainText('보유 1');

  await page.route('**/api/state', route => route.fulfill({ status: 503, body: 'offline' }));
  await page.clock.runFor(4000);
  await expect(page.getByText('마지막 확인값입니다.', { exact: false })).toBeVisible();
  await expect(page.locator('#watchlist-hud')).toContainText('로컬 서버 오프라인');
  await expect(page.locator('#watchlist-radar').getByRole('button', { name: /보유종목 \(미확인\)/ })).toBeDisabled();
  await expect(page.getByRole('button', { name: '예시 반도체 관심 해제' })).toBeDisabled();

  await page.getByRole('button', { name: '빠른 추가', exact: true }).click();
  await page.getByRole('textbox', { name: '빠른 추가 종목 검색' }).fill('069500');
  await expect(page.getByRole('region', { name: '관심종목 빠른 추가' })).toContainText('오프라인');
});

