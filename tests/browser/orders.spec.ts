import { test, expect } from '@playwright/test';
import { snapshot } from '../snapshot';

const paper = { requestId: '11111111-1111-4111-8111-111111111111', code: '005930', side: 'buy', qty: 3, price: 70000, createdAt: '2026-11-15T01:00:00.000Z', tradeDate: '20261115', status: 'partial', brokerId: '00001234', filled: 1, remaining: 2, message: 'not for display' };

test('orders searches DEMO name/code together with status and displays fills and reservations separately', async ({ page }) => {
  const state = snapshot(); state.orders = [
    { id: 'pending-id', requestId: 'pending-request', code: '005930', side: 'buy', qty: 2, price: 70000, status: 'pending', createdAt: '2026-11-15T01:00:00Z', source: 'manual', fee: 0 },
    { id: 'filled-id', requestId: 'filled-request', code: '000660', side: 'sell', qty: 1, price: 100000, filledPrice: 101000, status: 'filled', createdAt: '2026-11-15T01:00:00Z', filledAt: '2026-11-15T01:01:00Z', source: 'manual', fee: 16 },
  ];
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.goto('/orders?view=demo');
  await page.getByLabel('주문 종목 검색').fill('삼성');
  await expect(page.getByRole('table')).toContainText('pending-id'); await expect(page.getByRole('table')).not.toContainText('filled-id');
  await expect(page.getByRole('table')).toContainText('접수 · 미체결');
  await page.getByLabel('상태 필터').selectOption('filled');
  await expect(page.getByText('검색 조건에 맞는 주문이 없습니다')).toBeVisible();
  await page.getByLabel('주문 종목 검색').fill('000660');
  await expect(page.getByRole('table')).toContainText('101,000');
  await page.locator('tbody summary').click(); await expect(page.getByText('16원', { exact: true })).toBeVisible();
  await expect(page.getByRole('table').getByRole('button', { name: '취소', exact: true })).toHaveCount(0);
});

test('KIS ledger is read-only, separates status and dates and links without any POST', async ({ page }) => {
  const state = snapshot(); const posts: string[] = []; let reads = 0;
  page.on('request', r => { if (r.method() === 'POST') posts.push(r.url()); });
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.route('**/api/kis/ledger', route => { reads++; return route.fulfill({ json: { orders: [
    paper,
    { ...paper, requestId: '22222222-2222-4222-8222-222222222222', status: 'unknown', brokerId: undefined, filled: 0, remaining: 3 },
    { ...paper, requestId: '33333333-3333-4333-8333-333333333334', status: 'filled', filled: 2, remaining: 0, qty: 2, fillAmount: 141_000, executionObservedAt: '2026-11-15T01:05:00.000Z' },
  ] } }); });
  await page.goto('/orders'); await expect(page.getByRole('button', { name: 'KIS 모의 원장', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('table')).toContainText('부분체결');
  await expect(page.getByRole('table')).toContainText('70,500원');
  await page.locator('tbody summary').first().click();
  await expect(page.getByText('20261115', { exact: true }).first()).toBeVisible();
  await expect(page.getByRole('table')).toContainText('00001234');
  await expect(page.getByRole('table').getByRole('row').filter({ hasText: paper.requestId })).toContainText('미확인');
  await page.locator('summary').filter({ hasText: '원장 정보' }).click();
  await expect(page.getByText('수수료는 현재 KIS 원장에 미제공입니다.')).toBeVisible();
  await expect(page.getByText('로컬 원장 읽기 완료', { exact: false })).toBeVisible();
  await expect(page.getByRole('table')).not.toContainText('not for display');
  await page.getByLabel('상태 필터').selectOption('unknown');
  await expect(page.getByRole('table').getByRole('row')).toHaveCount(2);
  await expect(page.getByRole('table').getByRole('button', {name: /취소|전송|정정/})).toHaveCount(0);
  await page.getByRole('button', { name: '원장 다시 읽기' }).click(); expect(reads).toBeGreaterThanOrEqual(2);
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.getByRole('link', { name: 'KIS 원장·복구 화면' }).click();
  await expect(page).toHaveURL(/\/paper\?code=005930/); expect(posts).toEqual([]);
});

test('ledger errors and malformed responses keep last rows without claiming empty or live confirmation', async ({ page }) => {
  let mode = 'ok';
  await page.route('**/api/state', route => route.fulfill({ json: snapshot() }));
  await page.route('**/api/kis/ledger', route => mode === 'fail' ? route.fulfill({ status: 500, json: { error: 'private-server-text' } }) : route.fulfill({ json: mode === 'bad' ? { orders: [{ ...paper, remaining: -1 }] } : mode === 'empty' ? { orders: [] } : { orders: [paper] } }));
  await page.goto('/orders'); await page.getByRole('button', { name: 'KIS 모의 원장', exact: true }).click();
  await expect(page.getByRole('table')).toContainText('00001234');
  for (const next of ['fail', 'bad']) {
    mode = next; await page.getByRole('button', { name: '원장 다시 읽기' }).click();
    await expect(page.getByRole('alert')).toContainText('원장을 읽지 못했습니다');
    await expect(page.getByRole('table')).toContainText('00001234');
    await expect(page.getByText('이전에 읽은 원장')).toBeVisible();
    await expect(page.getByText('저장된 KIS 주문이 없습니다')).toHaveCount(0);
    await expect(page.getByText('private-server-text')).toHaveCount(0);
  }
  mode = 'empty'; await page.getByRole('button', { name: '원장 다시 읽기' }).click();
  await expect(page.getByText('저장된 KIS 주문이 없습니다')).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
  mode = 'fail'; await page.getByRole('button', { name: '원장 다시 읽기' }).click();
  await expect(page.getByRole('alert')).toContainText('원장을 읽지 못했습니다');
  await expect(page.getByText('이전에 읽은 범위는 0건입니다. 현재 건수는 미확인입니다.')).toBeVisible();
  await expect(page.getByText('저장된 KIS 주문이 없습니다')).toHaveCount(0);
});

test('duplicate DEMO cancel sends once and a fill racing ahead is shown after the server refuses cancellation', async ({ page }) => {
  const state = snapshot(); state.orders = [{ id: 'race-order', requestId: 'race-request', code: '005930', side: 'buy', qty: 1, price: 80000, status: 'pending', createdAt: new Date().toISOString(), source: 'manual', fee: 0 }];
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  let posts = 0; let release!: () => void; const pending = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/orders/cancel', async route => { posts++; await pending; await route.fulfill({ status: 400, json: { error: '미체결 주문만 취소할 수 있습니다.' } }); });
  await page.goto('/orders?view=demo');
  await page.getByRole('table').getByRole('button', { name: '취소', exact: true }).evaluate((button: HTMLButtonElement) => { button.click(); button.click(); });
  await expect.poll(() => posts).toBe(1);
  state.orders[0].status = 'filled'; state.orders[0].filledPrice = 75000; state.orders[0].fee = 12; state.revision++;
  release();
  await expect(page.getByRole('alert')).toContainText('미체결 주문만');
  await expect(page.getByRole('table')).toContainText('75,000');
  await expect(page.getByRole('table').getByRole('button', { name: '취소', exact: true })).toHaveCount(0);
  expect(posts).toBe(1);
});

test('switching environments discards an older ledger response and first-read failure never looks empty', async ({ page }) => {
  await page.route('**/api/state', route => route.fulfill({ json: snapshot() }));
  let reads = 0; let release!: () => void; const pending = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/kis/ledger', async route => {
    reads++;
    if (reads === 1) { await route.fulfill({ status: 503, json: {} }); return; }
    if (reads === 2) { await pending; await route.fulfill({ json: { orders: [paper] } }); return; }
    await route.fulfill({ json: { orders: [{ ...paper, brokerId: '00005678', status: 'filled', filled: 3, remaining: 0 }] } });
  });
  await page.goto('/orders?view=demo');
  await expect(page.getByText('아직 주문이 없습니다')).toBeVisible();
  await page.getByRole('button', { name: 'KIS 모의 원장', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('원장을 읽지 못했습니다');
  await expect(page.getByText('저장된 KIS 주문이 없습니다')).toHaveCount(0);
  await page.getByRole('button', { name: '원장 다시 읽기' }).click(); await expect.poll(() => reads).toBe(2);
  await page.getByRole('button', { name: 'DEMO 주문', exact: true }).click();
  await page.getByRole('button', { name: 'KIS 모의 원장', exact: true }).click();
  await expect(page.getByRole('table')).toContainText('00005678'); release();
  await expect(page.getByRole('table')).not.toContainText('00001234');
  await expect(page.getByRole('table')).toContainText('00005678');
});

test('past runs show a separate read-only list and stored check time, including partial archive failure', async ({ page }) => {
  const posts: string[] = [];
  page.on('request', r => { if (r.method() === 'POST') posts.push(r.url()); });
  await page.route('**/api/state', route => route.fulfill({ json: snapshot() }));
  await page.route('**/api/kis/ledger', route => route.fulfill({ json: { orders: [] } }));
  await page.route('**/api/kis/history', route => route.fulfill({ json: { sourceCount: 1, unavailable: ['옛 실행'],
    orders: [{ ...paper, sourceLabel: '테스트 실행', sourceId: '0', lastMatchedAt: '2026-11-15T01:05:20.000Z' }] } }));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/orders'); await page.getByRole('button', { name: 'KIS 모의 원장', exact: true }).click();
  const historyLink = page.getByRole('button', { name: '지난 실행 기록 보기' });
  await expect(historyLink).toBeVisible();
  expect(await historyLink.evaluate(el => el.getBoundingClientRect().bottom + window.scrollY)).toBeLessThanOrEqual(844);
  await historyLink.click();
  const list = page.getByRole('list', { name: '지난 주문 목록' });
  await expect(list.getByText('테스트 실행')).toBeHidden();
  await expect(list.locator('time')).toContainText('10:05:20');
  await expect(page.getByRole('alert')).toContainText('옛 실행');
  await list.locator('summary').click();
  await expect(list.getByText('테스트 실행')).toBeVisible();
  await expect(list.getByRole('link')).toHaveCount(0);
  await expect(list.getByRole('button', { name: /취소|전송|복구/ })).toHaveCount(0);
  await page.getByRole('button', { name: 'KIS 모의 원장', exact: true }).click();
  await expect(page.getByText('저장된 KIS 주문이 없습니다')).toBeVisible();
  await expect(page.getByText('테스트 실행')).toHaveCount(0); expect(posts).toEqual([]);
});

test('history restores navigation, supports private identifier search and shows the first order without scrolling', async ({ page, context }) => {
  const writes: string[] = [];
  page.on('request', r => { if (r.method() !== 'GET') writes.push(r.method()); });
  await page.route('**/api/state', r => r.fulfill({ json: snapshot() }));
  await page.route('**/api/kis/history', r => r.fulfill({ json: { sourceCount: 1, unavailable: [],
    orders: [{ ...paper, code: '069500', qty: 2, price: 77755, filled: 2, remaining: 0, status: 'filled', tradeDate: '20261120',
      createdAt: '2026-11-20T01:20:00Z', sourceLabel: '예시 원장', sourceId: '0', lastMatchedAt: '2026-11-20T01:20:55Z' },
      { ...paper, requestId: 'other-request', sourceId: '0', tradeDate: '20261114', status: 'unknown', brokerId: undefined }] } }));
  await page.goto('/orders?view=history');
  const list = page.getByRole('list', { name: '지난 주문 목록' }), first = list.getByRole('listitem').first();
  await expect(first.locator('time')).toHaveText(/10:20:55/);
  await expect(first).toContainText('지정가 77,755원');
  await expect(first).toContainText('체결 2주');
  await expect(first).toContainText('전량 체결');
  await expect(first).toContainText('잔량 0주');
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    await page.setViewportSize({ width, height });
    expect(await first.evaluate(el => el.getBoundingClientRect().bottom)).toBeLessThanOrEqual(height);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  }
  await expect(first.getByText(paper.requestId)).toBeHidden();
  const detailsToggle = first.locator('summary');
  await detailsToggle.focus(); await page.keyboard.press('Enter');
  await expect(first.getByText(paper.requestId)).toBeVisible();
  await page.keyboard.press('Space'); await expect(first.getByText(paper.requestId)).toBeHidden();
  const search = page.getByRole('searchbox');
  for (const q of ['KODEX 200','069500','2026-11-20',paper.brokerId,paper.requestId]) {
    await search.fill(q);
    await expect(first.locator('time')).toHaveText(/10:20:55/);
    expect(page.url()).not.toContain(q);
  }
  await expect(first.getByText(paper.requestId)).toBeVisible();
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await first.getByRole('button', { name: '앱 요청 ID 복사' }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(paper.requestId);
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => { throw new Error('denied'); } } }));
  await first.getByRole('button', { name: '앱 요청 ID 복사' }).click();
  await expect(first.getByRole('status')).toContainText('복사 실패');
  await search.fill(''); await expect(first.getByText(paper.requestId)).toBeHidden();
  await page.getByLabel('상태 필터').selectOption('unknown');
  await expect(list.getByText('미확인', { exact: true }).first()).toBeVisible();
  await page.reload();
  await expect(page.getByLabel('상태 필터')).toHaveValue('unknown');
  await expect(list.getByRole('listitem')).toHaveCount(1);
  await page.getByRole('button', { name: 'DEMO 주문', exact: true }).click();
  await page.goBack(); await expect(page.getByLabel('상태 필터')).toHaveValue('unknown');
  await search.fill('없는주문'); await page.getByRole('button', { name: '조건 지우기' }).click();
  await expect(list.getByRole('listitem')).toHaveCount(2);
  await expect(search).toHaveValue(''); expect(page.url()).not.toContain('status=');
  await page.goto('/orders?view=bad&status=bad');
  await expect(page.getByRole('button', { name: 'KIS 모의 원장', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('button', { name: '현재 원장', exact: true })).toHaveAttribute('aria-pressed', 'true');
  expect(writes).toEqual([]);
});

test('history keeps health failures, active halt and stale rows visible outside the order details', async ({ page }) => {
  const s = snapshot();
  s.risk.halted = true;
  s.connection.status = { ...s.connection.status, phase: 'error', error: '모의 조회 실패' };
  await page.route('**/api/state', route => route.fulfill({ json: s }));
  let fail = false;
  await page.route('**/api/kis/history', route => fail ? route.fulfill({ status: 503, json: {} })
    : route.fulfill({ json: { sourceCount: 1, unavailable: [], orders: [paper] } }));
  await page.goto('/orders?view=history');
  await expect(page.getByLabel('긴급정지 상태', { exact: true })).toBeVisible();
  await expect(page.getByText('모의 조회 실패', { exact: true })).toBeVisible();
  const row=page.getByRole('listitem').filter({hasText:'005930'});
  await expect(row.locator('.history-unknown')).toHaveText('미확인');
  fail = true; await page.getByRole('button',{name:'원장 다시 읽기'}).click();
  await expect(page.getByText('이전에 읽은 원장')).toBeVisible();
  await expect(page.getByRole('alert')).toContainText('원장을 읽지 못했습니다');
  await expect(row).toBeVisible();
  await expect(page.getByText('등록된 지난 실행에 저장된 주문이 없습니다')).toHaveCount(0);
  await page.getByRole('searchbox').fill('없는종목');
  await expect(page.getByText('이전에 읽은 원장')).toBeVisible();
  await page.getByRole('button', {name: '조건 지우기'}).click();
  await expect(row).toBeVisible(); await expect(page.getByRole('searchbox')).toBeFocused();
});

test('a current-session reconciliation refreshes current orders but leaves the archive snapshot alone', async ({ page }) => {
  const s = snapshot();
  s.realtime = { phase: 'ready', required: false, ordersAllowed: false, message: '', code: null,
    lastQuoteAt: null, lastNoticeAt: null, reconciledAt: null, price: null, fresh: false };
  let historyReads = 0, currentReads = 0;
  await page.clock.install();
  await page.route('**/api/state', r => r.fulfill({ json: s }));
  await page.route('**/api/kis/history', r => { historyReads++; return r.fulfill({ json: { orders: [paper], sourceCount: 1, unavailable: [] } }); });
  await page.route('**/api/kis/ledger', r => { currentReads++; return r.fulfill({ json: { orders: [paper] } }); });
  await page.goto('/orders');
  await expect(page.locator('.connection-link')).toHaveText('로컬 서버 연결');
  await page.getByRole('button', {name:'지난 KIS 실행 기록',exact:true}).click();
  await expect(page.getByRole('list', {name: '지난 주문 목록'})).toBeVisible();
  const loaded = historyReads;
  s.risk.halted = true; s.realtime.reconciledAt = '2026-11-15T01:00:00Z';
  await page.clock.fastForward(3100);
  await expect(page.getByLabel('긴급정지 상태', {exact:true})).toContainText('긴급정지 켜짐');
  expect(historyReads).toBe(loaded);
  await page.getByRole('button',{name:'KIS 모의 원장',exact:true}).click(); await expect(page.getByRole('table')).toBeVisible();
  const initial = currentReads; s.realtime.reconciledAt = '2026-11-15T01:00:03Z';
  await page.clock.fastForward(3100);
  await expect.poll(() => currentReads).toBeGreaterThan(initial);
});

test('DEMO distinguishes first-read failure, confirmed empty and stale orders, and blocks stale cancellation', async ({ page }) => {
  const state = snapshot();
  let online = false;
  const writes: string[] = [];
  page.on('request', r => { if (r.method() !== 'GET') writes.push(r.method()); });
  let release!: () => void;
  const firstResponse = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/state', async r => {
    await firstResponse;
    return online ? r.fulfill({ json: state }) : r.fulfill({ status: 503, json: {} });
  });
  await page.goto('/orders?view=demo&status=pending');
  await expect(page.getByText('DEMO 주문 확인 중…')).toBeVisible();
  await expect(page.getByText(/DEMO 주문 내역 미확인/)).toHaveCount(0);
  await expect(page.getByRole('searchbox')).toHaveCount(0);
  release();
  await expect(page.getByText(/DEMO 주문 내역 미확인/)).toBeVisible();
  await expect(page.getByText('아직 주문이 없습니다')).toHaveCount(0);
  await expect(page.getByText(/전체 0건/)).toHaveCount(0);
  online = true;
  await page.getByRole('button', { name: '다시 확인' }).click();
  await expect(page.getByLabel('상태 필터')).toHaveValue('pending');
  await page.getByLabel('상태 필터').selectOption('all');
  await expect(page.getByText('아직 주문이 없습니다')).toBeVisible();
  await expect(page.getByRole('searchbox')).toHaveCount(0);
  state.orders = [{ id: 'demo-fixture', requestId: 'demo-request', code: '005930', side: 'buy', qty: 2,
    price: 70000, status: 'pending', createdAt: paper.createdAt, source: 'manual', fee: 0 }];
  await page.reload();
  const cancel = page.getByRole('table').getByRole('button', { name: '취소', exact: true });
  await expect(cancel).toBeEnabled();
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    await page.setViewportSize({ width, height });
    const pos = await cancel.boundingBox();
    expect(pos!.x + pos!.width).toBeLessThanOrEqual(width);
    expect(pos!.y + pos!.height).toBeLessThanOrEqual(height);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  }
  online = false;
  await expect(page.getByText(/이전에 확인한 DEMO 주문/)).toBeVisible({ timeout: 8000 });
  await expect(cancel).toBeDisabled();
  await expect(page.getByRole('button', { name: '다음 데모 봉 재생' })).toBeDisabled();
  expect(writes).toEqual([]);
});

test('current order actions, keyboard details and read time stay separate from the saved KIS match', async ({ page }) => {
  const matched = '2026-11-15T01:05:20Z';
  const demo = snapshot(); const requests: string[] = [];
  let reads = 0;
  await page.clock.install();
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    requests.push(route.request().method() + ' ' + path);
    if (path === '/api/state') return route.fulfill({ json: demo });
    if (path === '/api/kis/ledger') {
      reads++;
      return route.fulfill({ json: { orders: [{ ...paper, lastMatchedAt: matched }] } });
    }
    return route.abort();
  });
  await page.goto('/orders?view=demo');
  await expect(page.getByText('아직 주문이 없습니다')).toBeVisible();
  const view = page.getByRole('button', { name: 'KIS 모의 원장', exact: true });
  await view.focus(); await page.keyboard.press('Enter');
  const table = page.getByRole('table', { name: '현재 KIS 주문 목록' });
  const time = table.locator('time'), toggle = table.locator('summary');
  await expect(time).toHaveAttribute('datetime', matched);
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    await page.setViewportSize({ width, height });
    for (const el of [time, table.getByRole('link'), toggle]) {
      const rect = await el.boundingBox();
      expect(rect!.x + rect!.width).toBeLessThanOrEqual(width);
      expect(rect!.y + rect!.height).toBeLessThanOrEqual(height);
    }
  }
  await expect(table.getByText(paper.requestId)).toBeHidden();
  const closedPosition = await toggle.boundingBox();
  await toggle.focus(); await page.keyboard.press('Space'); await expect(table.getByText(paper.requestId)).toBeVisible();
  expect(await toggle.boundingBox()).toEqual(closedPosition);
  await page.keyboard.press('Enter'); await expect(table.getByText(paper.requestId)).toBeHidden();
  const filter = page.getByLabel('상태 필터');
  await filter.focus(); await filter.press('Home'); await filter.press('ArrowDown');
  await expect(page).toHaveURL(/status=sending/);
  await filter.selectOption('partial');
  await page.reload(); await expect(filter).toHaveValue('partial');
  await page.getByRole('button', { name: 'DEMO 주문', exact: true }).click(); await page.goBack();
  await expect(filter).toHaveValue('partial'); await expect(time).toHaveAttribute('datetime', matched);
  const beforeReads = reads, readStatus = page.getByRole('status').filter({ hasText: '로컬 원장 읽기 완료' });
  const previous = await readStatus.textContent();
  await page.clock.fastForward(1200);
  await page.getByRole('button', { name: '원장 다시 읽기' }).click();
  await expect(readStatus).not.toHaveText(previous!);
  expect(reads).toBe(beforeReads + 1);
  await expect(time).toHaveAttribute('datetime', matched);
  await page.setViewportSize({ width: 320, height: 844 });
  await table.locator('*').evaluateAll(elements => {
    const sizes = elements.map(el => parseFloat(getComputedStyle(el).fontSize));
    elements.forEach((el, i) => (el as HTMLElement).style.fontSize = sizes[i] * 2 + 'px');
  });
  const recovery = await table.getByRole('link').boundingBox();
  expect(recovery!.x + recovery!.width).toBeLessThanOrEqual((await toggle.boundingBox())!.x);
  await toggle.focus(); await page.keyboard.press('Enter');
  const detail = await table.locator('dl').boundingBox();
  expect(detail!.x).toBeGreaterThanOrEqual(0);
  expect(detail!.x + detail!.width).toBeLessThanOrEqual(320);
  expect([...new Set(requests)].sort()).toEqual(['GET /api/kis/ledger','GET /api/state']);
});

test('orders 4-tab WAI-ARIA help supports keyboard navigation, restores focus and stays open across environment tabs', async ({ page }) => {
  await page.route('**/api/state', route => route.fulfill({ json: snapshot() }));
  await page.route('**/api/kis/ledger', route => route.fulfill({ json: { orders: [paper] } }));
  await page.route('**/api/kis/history', route => route.fulfill({ json: { sourceCount: 1, unavailable: [], orders: [paper] } }));
  await page.goto('/orders?view=demo');

  const toggle = page.getByRole('button', { name: '사용방법 도움말' });
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByRole('region', { name: '주문·체결 사용방법 도움말' })).toHaveCount(0);

  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  const help = page.getByRole('region', { name: '주문·체결 사용방법 도움말' });
  await expect(help).toBeVisible();

  // Minor 5: 토글 버튼 클릭 후 Tab 키로 도움말 패널 내부(닫기 버튼)로 자연 진입
  await page.keyboard.press('Tab');
  await expect(help.getByRole('button', { name: '닫기' })).toBeFocused();

  // Minor 6: 거래일 필터링과 개인 식별자 자동 펼침 분리 안내
  await expect(help).toContainText('해당 거래일 주문만 필터링되며');

  const tab1 = help.getByRole('tab', { name: '처음부터 따라하기' });
  const tab2 = help.getByRole('tab', { name: '상태·수량·체결 사전' });
  const tab3 = help.getByRole('tab', { name: '원장 대조·안전장치 사전' });
  const tab4 = help.getByRole('tab', { name: '환경별 차이·FAQ' });
  await expect(tab1).toHaveAttribute('aria-selected', 'true');

  await tab1.focus();
  await page.keyboard.press('ArrowRight');
  await expect(tab2).toBeFocused();
  await expect(tab2).toHaveAttribute('aria-selected', 'true');
  await expect(help.getByRole('tabpanel')).toContainText('filled + remaining <= qty');

  await page.keyboard.press('End');
  await expect(tab4).toBeFocused();
  await expect(tab4).toHaveAttribute('aria-selected', 'true');
  await expect(help.getByRole('tabpanel')).toContainText('demo-order-pending');

  await page.keyboard.press('ArrowLeft');
  await expect(tab3).toBeFocused();
  await expect(tab3).toHaveAttribute('aria-selected', 'true');
  await expect(help.getByRole('tabpanel')).toContainText('Zero-Mutation Read');

  await page.keyboard.press('Home');
  await expect(tab1).toBeFocused();
  await expect(tab1).toHaveAttribute('aria-selected', 'true');

  // 환경 탭 전환 시 도움말 열림 상태 유지
  await page.getByRole('button', { name: 'KIS 모의 원장', exact: true }).click();
  await expect(help).toBeVisible();
  await page.getByRole('button', { name: '지난 KIS 실행 기록', exact: true }).click();
  await expect(help).toBeVisible();

  // 닫기 클릭 시 토글 버튼으로 포커스 복귀
  await help.getByRole('button', { name: '닫기' }).click();
  await expect(help).toHaveCount(0);
  await expect(page.getByRole('button', { name: '사용방법 도움말' })).toBeFocused();
  await expect(page.getByRole('button', { name: '사용방법 도움말' })).toHaveAttribute('aria-expanded', 'false');
});

test('DEMO supports side/source sub-filters, pagination over 20 rows, pending request reconciliation and 3-card hub', async ({ page }) => {
  const matchedReqId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const missingReqId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const state = snapshot();
  state.cash = 10_000_000;
  state.strategies = [
    { id: 'strat-1', name: '골든크로스', code: '005930', fast: 5, slow: 20, qty: 1, active: true, lastSignal: 'hold', lastTick: 1, environment: 'demo' },
  ];
  state.orders = [
    { id: 'demo-1', requestId: matchedReqId, code: '005930', side: 'buy', qty: 2, price: 70000, status: 'pending', createdAt: '2026-11-15T01:00:00Z', source: 'manual', fee: 0 },
    { id: 'demo-2', requestId: 'req-filled-buy', code: '005930', side: 'buy', qty: 2, price: 71000, filledPrice: 70000, status: 'filled', createdAt: '2026-11-15T01:01:00Z', filledAt: '2026-11-15T01:02:00Z', source: 'strat-1', fee: 21 },
    { id: 'demo-3', requestId: 'req-pending-sell', code: '000660', side: 'sell', qty: 3, price: 120000, status: 'pending', createdAt: '2026-11-15T01:03:00Z', source: 'strat-1', fee: 0 },
    ...Array.from({ length: 22 }, (_, i) => ({
      id: `demo-extra-${i + 1}`,
      requestId: `req-extra-${i + 1}`,
      code: i % 2 === 0 ? '005930' : '000660',
      side: (i % 2 === 0 ? 'buy' : 'sell') as 'buy' | 'sell',
      qty: 1,
      price: 70000,
      status: 'cancelled' as const,
      createdAt: '2026-11-15T01:04:00Z',
      source: i % 3 === 0 ? 'strat-1' : 'manual',
      fee: 0,
    })),
  ];

  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.addInitScript(input => {
    if (sessionStorage.getItem('demo-order-pending') === null) {
      sessionStorage.setItem('demo-order-pending', JSON.stringify(input));
    }
  }, {
    code: '005930', side: 'buy', qty: 2, price: 70000, requestId: matchedReqId,
  });
  await page.goto('/orders?view=demo');

  // 페이지네이션: 기본 20건씩 (thead 1 + tbody 20 = 21 rows)
  const table = page.getByRole('table', { name: 'DEMO 주문 목록' });
  await expect(table.getByRole('row')).toHaveCount(21);
  const subToolbar = page.getByRole('region', { name: '주문 세부 필터 및 표시 제어' });
  await expect(subToolbar).toContainText('1–20 / 총 25건');

  await subToolbar.getByRole('button', { name: '다음 페이지' }).click();
  await expect(table.getByRole('row')).toHaveCount(6);
  await expect(subToolbar).toContainText('21–25 / 총 25건');

  await subToolbar.getByLabel('페이지당 표시 건수').selectOption('all');
  await expect(table.getByRole('row')).toHaveCount(26);
  await expect(subToolbar).toContainText('1–25 / 총 25건');

  // 상세 <dl> 검증 (체결 금액 · 지정가 대비 체결 차액 · 앱 요청 ID)
  const filledRow = table.getByRole('row').filter({ hasText: 'demo-2' });
  await filledRow.locator('summary').click();
  await expect(filledRow).toContainText('req-filled-buy');
  await expect(filledRow).toContainText('140,000원');
  await expect(filledRow).toContainText('+2,000원 유리 (주당 1,000원)');

  // 세부 필터 (매매 방향 + 주문 출처) 및 조건 지우기 통합 초기화
  await subToolbar.getByRole('group', { name: '매매 방향 필터' }).getByRole('button', { name: '매도' }).click();
  await subToolbar.getByRole('group', { name: '주문 출처 필터' }).getByRole('button', { name: '전략 주문' }).click();
  await expect(table).toContainText('demo-3');
  await expect(table).not.toContainText('demo-1');
  await expect(table).not.toContainText('demo-2');
  await page.getByRole('button', { name: '조건 지우기' }).click();
  await expect(subToolbar.getByRole('group', { name: '매매 방향 필터' }).getByRole('button', { name: '전체' })).toHaveAttribute('aria-pressed', 'true');
  await expect(subToolbar.getByRole('group', { name: '주문 출처 필터' }).getByRole('button', { name: '전체' })).toHaveAttribute('aria-pressed', 'true');

  // 보존된 DEMO 요청 자동 원장 대조 (일치 케이스)
  const pendingBanner = page.getByRole('region', { name: '보존된 DEMO 요청 원장 대조' });
  await expect(pendingBanner).toContainText(matchedReqId);
  await expect(pendingBanner).toContainText('원장 접수 확인됨 · 상태: 접수 · 미체결');

  // DEMO 3카드 인텔리전스 허브
  const hub = page.getByRole('region', { name: '주문·체결 분석 및 원장 진단 허브' });
  await expect(hub).toContainText('총 주문 25건');
  await expect(hub).toContainText('140,021원');
  await expect(hub).toContainText('예약 제외 가용 현금 9,859,979원');
  await expect(hub).toContainText('누적 수수료 21원 · 지정가 대비 유리 차액 +2,000원');
  await expect(hub).toContainText('활성 DEMO 전략 1개');

  // 미접수 케이스 검증
  await page.evaluate(input => sessionStorage.setItem('demo-order-pending', JSON.stringify(input)), {
    code: '000660', side: 'sell', qty: 1, price: 110000, requestId: missingReqId,
  });
  await page.reload();
  await expect(page.getByRole('region', { name: '보존된 DEMO 요청 원장 대조' })).toContainText('원장 미접수 확인 · 트레이딩 화면에서 재시도 가능');
});

test('KIS current ledger and archive restore priceCeiling/strategy/minimumRun, guard paperRisk and keep zero POSTs', async ({ page }) => {
  const posts: string[] = [];
  page.on('request', req => { if (req.method() === 'POST') posts.push(req.url()); });

  const state = snapshot();
  let includePaperRisk = false;
  await page.route('**/api/state', route => route.fulfill({
    json: includePaperRisk
      ? { ...state, paperRisk: { day: '20261120', baselineEquity: 10000000, unresolvedCount: 2, orders: null } }
      : state,
  }));

  const cappedStrategyOrder = {
    ...paper,
    requestId: '33333333-3333-4333-8333-333333333333',
    price: 70500,
    priceCeiling: 71000,
    status: 'accepted',
    filled: 0,
    remaining: 3,
    lastMatchedAt: '2026-11-15T01:10:00Z',
    strategy: { id: 'ma-cross', revision: 2, event: 'signal-1', signalBarDate: '20261114', signal: 'buy' },
  };
  const marketOrder = {
    ...paper,
    requestId: '44444444-4444-4444-8444-444444444444',
    code: '000660',
    side: 'sell',
    qty: 1,
    price: 0,
    orderType: 'market',
    status: 'filled',
    filled: 1,
    remaining: 0,
    lastMatchedAt: '2026-11-15T01:15:00Z',
  };

  await page.route('**/api/kis/ledger', route => route.fulfill({
    json: {
      minimumRun: { active: true, requestId: '55555555-5555-4555-8555-555555555555', code: '005930', maxQty: 2 },
      orders: [cappedStrategyOrder, marketOrder],
    },
  }));
  await page.route('**/api/kis/history', route => route.fulfill({
    json: {
      sourceCount: 2,
      unavailable: [],
      orders: [
        { ...cappedStrategyOrder, sourceId: 'run-a', sourceLabel: '비밀 아카이브 라벨', tradeDate: '20261115' },
        { ...marketOrder, sourceId: 'run-b', sourceLabel: '다른 아카이브 라벨', tradeDate: '20261120' },
      ],
    },
  }));

  await page.goto('/orders?view=kis');
  const table = page.getByRole('table', { name: '현재 KIS 주문 목록' });
  await expect(table).toContainText('상한 캡 71,000원');
  await expect(table).toContainText('전략 ma-cross');

  const strategyRow = table.getByRole('row').filter({ hasText: cappedStrategyOrder.requestId });
  await strategyRow.locator('summary').click();
  await expect(strategyRow).toContainText('상한 지정가 캡');
  await expect(strategyRow).toContainText('71,000원');
  await expect(strategyRow).toContainText('주문 기준 금액');
  await expect(strategyRow).toContainText('211,500원');
  await expect(strategyRow).toContainText('전략 ma-cross (rev.2 · 매수 신호 · 기준일 20261114)');

  const marketRow = table.getByRole('row').filter({ hasText: marketOrder.requestId });
  await marketRow.locator('summary').click();
  await expect(marketRow).toContainText('시장가');
  await expect(marketRow).not.toContainText('0원');

  const kisHub = page.getByRole('region', { name: '주문·체결 분석 및 원장 진단 허브' });
  await expect(kisHub).toContainText('불명·전송 중 미확인');
  await expect(kisHub).toContainText('활성 (005930 · 상한 2주)');
  await expect(kisHub.getByRole('link', { name: 'KIS 모의 매매·복구 이동' })).toBeVisible();

  // paperRisk 제공 시 건수 표시 확인
  includePaperRisk = true;
  await page.reload();
  await expect(page.getByRole('region', { name: '주문·체결 분석 및 원장 진단 허브' })).toContainText('불명·전송 중 2건');

  // 지난 KIS 실행 기록 검증 (아카이브 sourceLabel 비노출 + 3카드 허브 + priceCeiling/strategy)
  await page.getByRole('button', { name: '지난 KIS 실행 기록', exact: true }).click();
  const historyList = page.getByRole('list', { name: '지난 주문 목록' });
  await expect(historyList).toContainText('상한 캡 71,000원');
  await expect(page.getByText('비밀 아카이브 라벨')).toBeHidden();
  await expect(page.getByText('다른 아카이브 라벨')).toBeHidden();

  const historyHub = page.getByRole('region', { name: '주문·체결 분석 및 원장 진단 허브' });
  await expect(historyHub).toContainText('2026-11-15 ~ 2026-11-20 (2거래일)');
  await expect(historyHub).toContainText('지정가 1건 (상한 캡 1건) · 시장가 1건');
  await expect(historyHub).toContainText('2개 실행 세션 아카이브');
  await expect(historyHub).not.toContainText('비밀 아카이브 라벨');

  await historyList.locator('summary').first().click();
  await expect(historyList).toContainText('ma-cross · rev.2 · 매수 (20261114)');
  expect(posts).toEqual([]);
});

test('orders page has zero horizontal overflow across 1440, 768, 390 and 320 viewports', async ({ page }) => {
  const state = snapshot();
  state.orders = [
    { id: 'ov-1', requestId: 'req-ov-1', code: '005930', side: 'buy', qty: 2, price: 70000, filledPrice: 69500, status: 'filled', createdAt: '2026-11-15T01:00:00Z', filledAt: '2026-11-15T01:05:00Z', source: 'manual', fee: 21 },
  ];
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.route('**/api/kis/ledger', route => route.fulfill({ json: { orders: [paper] } }));
  await page.route('**/api/kis/history', route => route.fulfill({ json: { sourceCount: 1, unavailable: [], orders: [paper] } }));

  await page.goto('/orders?view=demo');
  await page.getByRole('button', { name: '사용방법 도움말' }).click();

  for (const [width, height] of [[1440, 900], [768, 1024], [390, 844], [320, 740]]) {
    await page.setViewportSize({ width, height });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
  await page.getByRole('button', { name: 'KIS 모의 원장', exact: true }).click();
  for (const [width, height] of [[1440, 900], [768, 1024], [390, 844], [320, 740]]) {
    await page.setViewportSize({ width, height });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
});

test('DEMO guards unpriced fills, cancelled residual filledPrice, daily loss block, pending request conflict and clamped pagination', async ({ page }) => {
  const conflictReqId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const state = snapshot();
  state.startingEquity = 10_000_000;
  state.cash = 9_600_000; // loss = 400,000 >= dailyLoss 300,000
  state.positions = [];
  state.risk.halted = false;
  state.risk.dailyLoss = 300_000;

  let orderCount = 45;
  const makeOrders = (total: number) => [
    // Major 1: filled without filledPrice (must NOT use fake limit price 999,000)
    { id: 'filled-unpriced', requestId: 'req-unpriced', code: '005930', side: 'buy' as const, qty: 2, price: 999000, status: 'filled' as const, createdAt: '2026-11-15T01:00:00Z', filledAt: '2026-11-15T01:01:00Z', source: 'manual', fee: 300 },
    // Major 1: cancelled order with stale filledPrice (must NOT expose 체결 금액 / 차액)
    { id: 'cancelled-stale', requestId: 'req-cancelled-stale', code: '000660', side: 'sell' as const, qty: 1, price: 70000, filledPrice: 70000, status: 'cancelled' as const, createdAt: '2026-11-15T01:02:00Z', source: 'manual', fee: 0 },
    // Major 3: same requestId as pending storage, but qty differs (5 vs 2)
    { id: 'conflict-order', requestId: conflictReqId, code: '005930', side: 'buy' as const, qty: 5, price: 70000, status: 'pending' as const, createdAt: '2026-11-15T01:03:00Z', source: 'manual', fee: 0 },
    ...Array.from({ length: Math.max(0, total - 3) }, (_, i) => ({
      id: `pg-order-${i + 1}`,
      requestId: `req-pg-${i + 1}`,
      code: '005930',
      side: 'buy' as const,
      qty: 1,
      price: 70000,
      status: 'cancelled' as const,
      createdAt: '2026-11-15T01:04:00Z',
      source: 'manual',
      fee: 0,
    })),
  ];

  await page.clock.install();
  await page.route('**/api/state', route => route.fulfill({
    json: { ...state, orders: makeOrders(orderCount) },
  }));
  await page.addInitScript(input => {
    sessionStorage.setItem('demo-order-pending', JSON.stringify(input));
  }, {
    code: '005930', side: 'buy', qty: 2, price: 70000, requestId: conflictReqId,
  });

  await page.goto('/orders?view=demo');

  // Major 1: unpriced filled order excluded from total + explicit note
  const hub = page.getByRole('region', { name: '주문·체결 분석 및 원장 진단 허브' });
  await expect(hub).toContainText('매수 체결 0원 · 매도 체결 0원 (체결가 미확인 1건 제외)');

  // Major 1: cancelled row with residual filledPrice hides 체결 금액 / 지정가 대비 체결 차액
  const cancelledRow = page.getByRole('table').getByRole('row').filter({ hasText: 'cancelled-stale' });
  await cancelledRow.locator('summary').click();
  await expect(cancelledRow).not.toContainText('체결 금액');
  await expect(cancelledRow).not.toContainText('지정가 대비 체결 차액');

  // Major 2: dailyLoss limit reached while halted=false -> 일일 손실 한도 도달 (차단)
  await expect(hub).toContainText('일일 손실 한도 도달 (차단)');

  // Major 3: same requestId with mismatched qty -> 요청 ID 충돌 경고
  const pendingBanner = page.getByRole('region', { name: '보존된 DEMO 요청 원장 대조' });
  await expect(pendingBanner).toContainText('요청 ID 충돌 (주문 조건 불일치) · 원장: 005930 매수 5주 × 70,000원');

  // Minor 2: page clamped from 3 -> 2 when dataset shrinks, then clicking 이전 페이지 moves directly to page 1
  const subToolbar = page.getByRole('region', { name: '주문 세부 필터 및 표시 제어' });
  await expect(subToolbar).toContainText('1–20 / 총 45건');
  await subToolbar.getByRole('button', { name: '다음 페이지' }).click();
  await subToolbar.getByRole('button', { name: '다음 페이지' }).click();
  await expect(subToolbar).toContainText('41–45 / 총 45건');

  orderCount = 25;
  await page.clock.fastForward(3500);
  await expect(subToolbar).toContainText('21–25 / 총 25건');
  await subToolbar.getByRole('button', { name: '이전 페이지' }).click();
  await expect(subToolbar).toContainText('1–20 / 총 25건');
});

test('KIS ledger distinguishes missing vs inactive minimumRun and history exposes sub-filter counts, clear button and partial separation', async ({ page }) => {
  await page.route('**/api/state', route => route.fulfill({ json: snapshot() }));

  let minimumRunMode: 'missing' | 'inactive' = 'missing';
  await page.route('**/api/kis/ledger', route => route.fulfill({
    json: minimumRunMode === 'missing'
      ? { orders: [paper] }
      : { orders: [paper], minimumRun: { active: false } },
  }));
  await page.route('**/api/kis/history', route => route.fulfill({
    json: {
      sourceCount: 1,
      unavailable: [],
      orders: [
        { ...paper, requestId: 'hist-partial-strat', side: 'buy', status: 'partial', filled: 1, remaining: 2, strategy: { id: 's1', revision: 1, event: 'e1', signal: 'buy' } },
        { ...paper, requestId: 'hist-filled-manual', code: '000660', side: 'sell', status: 'filled', filled: 3, remaining: 0 },
      ],
    },
  }));

  // Minor 4: minimumRun undefined -> 미확인, active: false -> 비활성
  await page.goto('/orders?view=kis');
  const kisHub = page.getByRole('region', { name: '주문·체결 분석 및 원장 진단 허브' });
  await expect(kisHub).toContainText('다음 한정 실행 계약미확인');

  minimumRunMode = 'inactive';
  await page.getByRole('button', { name: '원장 다시 읽기' }).click();
  await expect(kisHub).toContainText('다음 한정 실행 계약비활성');

  // Minor 1 & Minor 3: history sub-filter count + clear button + partial separation
  await page.getByRole('button', { name: '지난 KIS 실행 기록', exact: true }).click();
  const historyHub = page.getByRole('region', { name: '주문·체결 분석 및 원장 진단 허브' });
  await expect(historyHub).toContainText('전량 체결 1건 · 부분체결 1건 · 취소·거부 0건 · 불명·미체결 0건');

  const subToolbar = page.getByRole('region', { name: '주문 세부 필터 및 표시 제어' });
  await subToolbar.getByRole('group', { name: '주문 출처 필터' }).getByRole('button', { name: '전략 주문' }).click();
  await expect(page.getByRole('status').filter({ hasText: '검색 결과 1건 / 전체 2건' })).toBeVisible();
  await page.getByRole('button', { name: '조건 지우기' }).click();
  await expect(page.getByRole('list', { name: '지난 주문 목록' }).getByRole('listitem')).toHaveCount(2);
  await expect(subToolbar.getByRole('group', { name: '주문 출처 필터' }).getByRole('button', { name: '전체' })).toHaveAttribute('aria-pressed', 'true');
});

test('P2 DEMO order ledger displays MARKET badge, revisedAt timestamp, and sell tax details cleanly', async ({ page }) => {
  const state = snapshot();
  state.orders = [
    {
      id: 'demo-mkt-sell',
      requestId: 'req-mkt-sell',
      code: '005930',
      side: 'sell',
      qty: 10,
      price: 72_800,
      filledPrice: 72_800,
      status: 'filled',
      createdAt: '2026-11-30T01:00:00.000Z',
      filledAt: '2026-11-30T01:00:00.000Z',
      source: 'manual',
      fee: 110,
      tax: 1_456,
      orderType: 'MARKET',
    },
    {
      id: 'demo-rev-buy',
      requestId: 'req-rev-buy',
      code: '000660',
      side: 'buy',
      qty: 2,
      price: 181_000,
      status: 'pending',
      createdAt: '2026-11-30T01:01:00.000Z',
      revisedAt: '2026-11-30T01:02:00.000Z',
      source: 'manual',
      fee: 0,
      orderType: 'LIMIT',
    },
  ];
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.goto('/orders?view=demo');

  const mktRow = page.getByRole('row').filter({ hasText: '삼성전자' });
  await expect(mktRow).toContainText('시장가');
  await expect(mktRow).toContainText('거래세 1,456원');
  await mktRow.locator('summary').click();
  await expect(mktRow).toContainText('시장가 (즉시 체결)');
  await expect(mktRow).toContainText('1,456원');

  const revRow = page.getByRole('row').filter({ hasText: 'SK하이닉스' });
  await expect(revRow).toContainText('정정됨');
  await revRow.locator('summary').click();
  await expect(revRow).toContainText('최근 정정 (KST)');

  await expect(page.getByRole('region', { name: '주문·체결 분석 및 원장 진단 허브' })).toContainText('누적 거래세 1,456원');
});


test('PR-2 DEMO inline revise pins expectedRevisedAt, handles both 409 codes, blocks duplicate submits and marks network failure unconfirmed', async ({ page }) => {
  const initialCreatedAt = '2026-11-30T01:00:00.000Z';
  const state = snapshot();
  state.orders = [
    {
      id: 'demo-rev-target',
      requestId: 'req-rev-target',
      code: '005930',
      side: 'buy',
      qty: 2,
      price: 70_000,
      status: 'pending',
      createdAt: initialCreatedAt,
      source: 'manual',
      fee: 0,
      orderType: 'LIMIT',
    },
  ];

  const revisePayloads: Record<string, unknown>[] = [];
  let reviseMode: 'ok' | 'conflict' | 'not-pending' | 'network-fail' = 'ok';
  let releasePending!: () => void;
  let holdPending = false;

  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.route('**/api/orders/revise', async route => {
    const body = route.request().postDataJSON() as Record<string, unknown>;
    revisePayloads.push(body);
    if (holdPending) {
      await new Promise<void>(resolve => { releasePending = resolve; });
    }
    if (reviseMode === 'network-fail') {
      await route.abort('failed');
      return;
    }
    if (reviseMode === 'conflict') {
      await route.fulfill({ status: 409, json: { code: 'demo-order-revision-conflict', error: '이미 변경된 주문입니다.' } });
      return;
    }
    if (reviseMode === 'not-pending') {
      await route.fulfill({ status: 409, json: { code: 'demo-order-not-pending', error: '미체결 지정가 주문만 정정할 수 있습니다.' } });
      return;
    }
    state.orders[0] = {
      ...state.orders[0],
      price: Number(body.price),
      qty: Number(body.qty),
      revisedAt: '2026-11-30T01:05:00.000Z',
    };
    state.revision += 1;
    await route.fulfill({ json: { order: state.orders[0], message: '미체결 데모 주문을 정정했습니다.' } });
  });

  await page.goto('/orders?view=demo');
  const table = page.getByRole('table', { name: 'DEMO 주문 목록' });
  const reviseBtn = table.getByRole('button', { name: '정정', exact: true });

  // Esc 키로 인라인 정정 닫고 정정 버튼으로 포커스 복귀
  await reviseBtn.click();
  await expect(page.getByRole('form', { name: /인라인 정정/ })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('form', { name: /인라인 정정/ })).toHaveCount(0);
  await expect(reviseBtn).toBeFocused();

  // 1) 동기 이중 클릭 차단 + 토큰 고정 전송 + 성공
  await reviseBtn.click();
  await page.getByLabel('정정 가격 (원)').fill('71000');
  await page.getByLabel('정정 수량 (주)').fill('3');
  holdPending = true;
  await page.getByRole('button', { name: '정정 확인', exact: true }).evaluate((btn: HTMLButtonElement) => {
    btn.click();
    btn.click();
  });
  await expect.poll(() => revisePayloads.length).toBe(1);
  holdPending = false;
  releasePending();
  await expect(page.getByText('미체결 데모 주문을 정정했습니다.')).toBeVisible();
  expect(revisePayloads[0].expectedRevisedAt).toBe(initialCreatedAt);
  expect(typeof revisePayloads[0].requestId).toBe('string');
  expect(revisePayloads.length).toBe(1);

  // 2) 409 demo-order-revision-conflict: 편집 닫기 + 이유 표시 + 자동 재시도 0회
  reviseMode = 'conflict';
  await reviseBtn.click();
  await page.getByLabel('정정 가격 (원)').fill('72000');
  await page.getByRole('button', { name: '정정 확인', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('이미 변경된 주문');
  await expect(page.getByRole('alert')).toContainText('동시 정정 충돌(409)');
  await expect(page.getByRole('form', { name: /인라인 정정/ })).toHaveCount(0);
  expect(revisePayloads.length).toBe(2);
  expect(revisePayloads[1].expectedRevisedAt).toBe('2026-11-30T01:05:00.000Z');

  // 3) 409 demo-order-not-pending 구분
  reviseMode = 'not-pending';
  await reviseBtn.click();
  await page.getByLabel('정정 가격 (원)').fill('73000');
  await page.getByRole('button', { name: '정정 확인', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('미체결 지정가 주문만 정정');
  await expect(page.getByRole('form', { name: /인라인 정정/ })).toHaveCount(0);
  expect(revisePayloads.length).toBe(3);

  // 4) 네트워크 실패: '정정 결과 미확인 (확인 필요)' 표시 + 편집 닫기 + 자동 재전송 0회
  reviseMode = 'network-fail';
  await reviseBtn.click();
  await page.getByLabel('정정 가격 (원)').fill('74000');
  await page.getByRole('button', { name: '정정 확인', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('정정 결과 미확인 (확인 필요)');
  await expect(page.getByRole('alert')).not.toContainText('정정하지 못했습니다');
  await expect(page.getByRole('form', { name: /인라인 정정/ })).toHaveCount(0);
  expect(revisePayloads.length).toBe(4);
});

test('PR-2 KIS on-demand audit timeline uses view=timeline, rejects raw responses strictly and never calls audit in history', async ({ page }) => {
  const auditRequests: string[] = [];
  const posts: string[] = [];
  page.on('request', req => {
    if (req.method() === 'POST') posts.push(req.url());
  });

  const morningOrder = {
    ...paper,
    requestId: '77777777-7777-4777-8777-777777777777',
    code: '005930',
    instrumentName: '삼성전자',
    origin: 'morning',
    status: 'filled',
    filled: 3,
    remaining: 0,
    fillAmount: 211_500,
    lastMatchedAt: '2026-11-15T01:05:20.000Z',
    executionObservedAt: '2026-11-15T01:05:18.000Z',
  };
  const legacyOrder = {
    ...paper,
    requestId: '88888888-8888-4888-8888-888888888888',
    code: '000660',
    status: 'filled',
    filled: 2,
    remaining: 0,
    qty: 2,
  };

  let auditMode: 'valid' | 'raw-leak' = 'valid';
  await page.route('**/api/state', route => route.fulfill({ json: snapshot() }));
  await page.route('**/api/kis/ledger', route => route.fulfill({ json: { orders: [morningOrder, legacyOrder] } }));
  await page.route('**/api/kis/history', route => route.fulfill({ json: { sourceCount: 1, unavailable: [], orders: [morningOrder] } }));
  await page.route('**/api/kis/audit*', route => {
    auditRequests.push(route.request().url());
    if (auditMode === 'raw-leak') {
      return route.fulfill({
        json: {
          total: 1,
          audit: [
            {
              id: 'aud-leak',
              at: '2026-11-15T01:05:20.000Z',
              actor: 'system',
              action: 'reconcile',
              before: 'accepted',
              after: 'filled',
              recovered: false,
              evidence: { secret: 'CANARY_AUDIT_RAW_LEAK' },
            },
          ],
        },
      });
    }
    return route.fulfill({
      json: {
        total: 25,
        audit: [
          {
            id: 'aud-1',
            at: '2026-11-15T01:05:20.000Z',
            actor: 'system',
            action: 'reconcile',
            before: 'accepted',
            after: 'filled',
            observedAt: '2026-11-15T01:05:18.000Z',
            tradeDate: '20261115',
            recovered: false,
          },
        ],
      },
    });
  });

  await page.goto('/orders');
  const table = page.getByRole('table', { name: '현재 KIS 주문 목록' });
  const morningRow = table.getByRole('row').filter({ hasText: morningOrder.requestId });
  const legacyRow = table.getByRole('row').filter({ hasText: legacyOrder.requestId });

  // 평균 체결단가(70,500원), 장전 포트폴리오, 구형 DB 출처 미확인 표시
  await expect(morningRow).toContainText('70,500원');
  await expect(morningRow).toContainText('장전 포트폴리오');
  await expect(legacyRow).toContainText('출처 미확인');
  await expect(legacyRow).toContainText('미확인');

  // 화면 진입 및 상세 펼치기만으로는 감사 API 호출 0회
  await morningRow.locator('summary').click();
  expect(auditRequests).toEqual([]);

  // 명시적 '감사 이력 보기' 클릭 시에만 view=timeline 호출
  const auditBtn = morningRow.getByRole('button', { name: '감사 이력 보기', exact: true });
  await auditBtn.click();
  await expect.poll(() => auditRequests.length).toBe(1);
  expect(auditRequests[0]).toContain('view=timeline');
  expect(auditRequests[0]).toContain(encodeURIComponent(morningOrder.requestId));
  await expect(morningRow.getByRole('region', { name: /단건 감사 타임라인/ })).toContainText('전체 25건 중 최신 1건');
  await expect(morningRow.getByRole('region', { name: /단건 감사 타임라인/ })).toContainText('KIS 원장 대조');

  // Esc로 감사 타임라인 닫기 및 트리거 버튼 포커스 복귀
  await page.keyboard.press('Escape');
  await expect(morningRow.getByRole('region', { name: /단건 감사 타임라인/ })).toHaveCount(0);
  await expect(auditBtn).toBeFocused();

  // strict 검증 실패 응답(raw evidence 포함) 차단: 카나리 DOM 비노출 + raw 재조회 0회
  auditMode = 'raw-leak';
  await legacyRow.locator('summary').click();
  await legacyRow.getByRole('button', { name: '감사 이력 보기', exact: true }).click();
  await expect(legacyRow.getByRole('alert')).toContainText('감사 이력 조회 불가');
  await expect(page.locator('body')).not.toContainText('CANARY_AUDIT_RAW_LEAK');
  expect(auditRequests.length).toBe(2);

  // 지난 KIS 실행 기록에서는 감사 버튼·호출 0회
  await page.getByRole('button', { name: '지난 KIS 실행 기록', exact: true }).click();
  const historyList = page.getByRole('list', { name: '지난 주문 목록' });
  await historyList.locator('summary').first().click();
  await expect(historyList).toContainText('이 실행의 감사 이력은 조회할 수 없습니다.');
  await expect(historyList.getByRole('button', { name: /감사 이력/ })).toHaveCount(0);
  expect(auditRequests.length).toBe(2);
  expect(posts).toEqual([]);
});

test('PR-2 local CSV/JSON export keeps zero canaries, zero POSTs, keyboard shortcuts and 4-viewport 3-2-1 hub layout', async ({ page }) => {
  const posts: string[] = [];
  page.on('request', req => {
    if (req.method() === 'POST') posts.push(req.url());
  });

  const state = snapshot();
  state.orders = [
    {
      id: 'demo-exp-1',
      requestId: 'CANARY_DEMO_REQ_ID',
      code: '005930',
      side: 'buy',
      qty: 2,
      price: 70_000,
      status: 'pending',
      createdAt: '2026-11-15T01:00:00.000Z',
      source: 'manual',
      fee: 0,
      orderType: 'LIMIT',
    },
  ];
  const poisonedPaper = {
    ...paper,
    requestId: 'CANARY_KIS_REQ_ID',
    brokerId: '00998877',
    organization: 'CANARY_ORG_NUM',
    message: 'CANARY_RAW_MSG',
    sourceLabel: 'CANARY_PATH_LABEL',
    instrumentName: '=CMD_TEST',
    origin: 'morning',
    status: 'filled',
    filled: 2,
    remaining: 0,
    qty: 2,
    fillAmount: 140_000,
  };

  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.route('**/api/kis/ledger', route => route.fulfill({ json: { orders: [poisonedPaper] } }));
  await page.route('**/api/kis/history', route => route.fulfill({ json: { sourceCount: 1, unavailable: ['CANARY_UNAVAIL'], orders: [poisonedPaper] } }));

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/orders');
  await expect(page.locator('.connection-link')).toHaveText('로컬 서버 연결');
  await expect(page.getByRole('searchbox')).toBeVisible();

  // `/` 키로 검색창 포커스, `?` 키로 도움말 열기, `Esc`로 도움말 닫기 및 포커스 복귀
  await page.keyboard.press('/');
  await expect(page.getByRole('searchbox')).toBeFocused();
  await page.getByRole('searchbox').blur();
  await page.keyboard.press('?');
  await expect(page.getByRole('region', { name: '주문·체결 사용방법 도움말' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('region', { name: '주문·체결 사용방법 도움말' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '사용방법 도움말' })).toBeFocused();

  // CSV / JSON 다운로드 검증 (카나리 0건 + 수식 방어 + POST 0건)
  const [csvDownload] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: '필터 결과 CSV 내보내기' }).click(),
  ]);
  expect(csvDownload.suggestedFilename()).toMatch(/^orders-kis-\d{8}-\d{6}\.csv$/);
  const csvPath = await csvDownload.path();
  const fs = await import('node:fs');
  const csvText = fs.readFileSync(csvPath!, 'utf8');
  for (const canary of ['CANARY_KIS_REQ_ID', '00998877', 'CANARY_ORG_NUM', 'CANARY_RAW_MSG', 'CANARY_PATH_LABEL']) {
    expect(csvText).not.toContain(canary);
  }
  expect(csvText).toContain(`"'=CMD_TEST"`);

  const [jsonDownload] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: '필터 결과 JSON 내보내기' }).click(),
  ]);
  expect(jsonDownload.suggestedFilename()).toMatch(/^orders-kis-\d{8}-\d{6}\.json$/);
  const jsonText = fs.readFileSync((await jsonDownload.path())!, 'utf8');
  for (const canary of ['CANARY_KIS_REQ_ID', '00998877', 'CANARY_ORG_NUM', 'CANARY_RAW_MSG', 'CANARY_PATH_LABEL']) {
    expect(jsonText).not.toContain(canary);
  }

  // 1440px 3개 환경 모두 하단 진단 허브 3열 확인
  const getHubCols = () =>
    page.locator('.orders-hub-grid').evaluate(el => getComputedStyle(el).gridTemplateColumns.split(' ').length);

  expect(await getHubCols()).toBe(3);
  await page.getByRole('button', { name: '지난 KIS 실행 기록', exact: true }).click();
  await expect(page.getByRole('list', { name: '지난 주문 목록' })).toBeVisible();
  expect(await getHubCols()).toBe(3);
  await page.getByRole('button', { name: 'DEMO 주문', exact: true }).click();
  await expect(page.getByRole('table', { name: 'DEMO 주문 목록' })).toBeVisible();
  expect(await getHubCols()).toBe(3);

  // 768px -> 2열, 390px -> 1열, 320px -> 1열 + 가로 오버플로 0px + 폰트 >= 11px + 모바일 터치 >= 44px
  for (const [width, height, expectedCols] of [
    [1440, 900, 3],
    [768, 1024, 2],
    [390, 844, 1],
    [320, 740, 1],
  ] as const) {
    await page.setViewportSize({ width, height });
    expect(await getHubCols()).toBe(expectedCols);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    const minFontInfo = await page.locator('main.compact-orders').evaluate(main => {
      let min = Infinity;
      let sample = '';
      const walker = document.createTreeWalker(main, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const node = walker.currentNode;
        if (!node.textContent?.trim()) continue;
        const el = node.parentElement;
        if (!el || el.closest('.sr-only, [hidden]')) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) continue;
        const size = parseFloat(getComputedStyle(el).fontSize);
        if (Number.isFinite(size) && size < min) {
          min = size;
          sample = `${el.tagName}.${el.className}:${node.textContent.trim().slice(0, 20)}`;
        }
      }
      return { min, sample };
    });
    expect(minFontInfo.min, `width=${width} smallest=${minFontInfo.sample}`).toBeGreaterThanOrEqual(11);
  }

  // 390px 모바일 주요 버튼 터치 높이 >= 44px 확인
  await page.setViewportSize({ width: 390, height: 844 });
  for (const btn of [
    page.getByRole('button', { name: 'KIS 모의 원장', exact: true }),
    page.getByRole('button', { name: 'DEMO 주문', exact: true }),
    page.getByRole('button', { name: '사용방법 도움말' }),
    page.getByRole('table').getByRole('button', { name: '취소', exact: true }),
  ]) {
    const box = await btn.boundingBox();
    expect(box!.height).toBeGreaterThanOrEqual(44);
  }

  expect(posts).toEqual([]);
});

test('PR-2 M1 DEMO mutation shares global lock, Esc lock during submit, navigation feedback persistence and freshness gate', async ({ page }) => {
  const state = snapshot();
  state.orders = [
    {
      id: 'demo-m1-1',
      requestId: 'req-demo-m1-1',
      code: '005930',
      side: 'buy',
      qty: 2,
      price: 70_000,
      status: 'pending',
      createdAt: '2026-11-30T01:00:00.000Z',
      source: 'manual',
      fee: 0,
      orderType: 'LIMIT',
    },
  ];

  let revisePosts = 0;
  let cancelPosts = 0;
  let holdState = false;
  const stateResolvers: Array<() => void> = [];
  let releaseRevise!: () => void;
  const revisePending = new Promise<void>(resolve => { releaseRevise = resolve; });

  await page.route('**/api/state', async route => {
    if (holdState) {
      await new Promise<void>(resolve => { stateResolvers.push(resolve); });
    }
    await route.fulfill({ json: state });
  });
  await page.route('**/api/kis/ledger', route => route.fulfill({ json: { orders: [paper] } }));
  await page.route('**/api/orders/revise', async route => {
    revisePosts += 1;
    await revisePending;
    await route.abort('failed');
  });
  await page.route('**/api/orders/cancel', async route => {
    cancelPosts += 1;
    await route.fulfill({ json: { message: '미체결 주문을 취소했습니다.' } });
  });

  await page.goto('/orders?view=demo');
  const table = page.getByRole('table', { name: 'DEMO 주문 목록' });
  await table.getByRole('button', { name: '정정', exact: true }).click();
  await page.getByLabel('정정 가격 (원)').fill('71000');
  await page.getByRole('button', { name: '정정 확인', exact: true }).click();
  await expect.poll(() => revisePosts).toBe(1);

  // 전송 중 Esc는 인라인 정정 폼을 닫지 않음
  await page.keyboard.press('Escape');
  await expect(page.getByRole('form', { name: /인라인 정정/ })).toBeVisible();

  // 응답 보류 중 KIS -> DEMO 재진입해도 전역 잠금 유지, 취소 중복 POST 0건
  await page.getByRole('button', { name: 'KIS 모의 원장', exact: true }).click();
  await expect(page.getByRole('table', { name: '현재 KIS 주문 목록' })).toBeVisible();
  await page.getByRole('button', { name: 'DEMO 주문', exact: true }).click();
  await expect(table).toBeVisible();
  const cancelBtn = table.getByRole('button', { name: '취소', exact: true });
  await expect(cancelBtn).toBeDisabled();
  await cancelBtn.evaluate((btn: HTMLButtonElement) => btn.click());
  expect(cancelPosts).toBe(0);
  expect(revisePosts).toBe(1);

  // /risk 화면 이탈 중 네트워크 실패 시 전역 토스트 표시 + SPA 복귀 시 결과 안내 유지(중복 alert 없음)
  await page.getByRole('link', { name: '긴급정지 관리' }).click();
  await expect(page).toHaveURL(/\/risk$/);
  releaseRevise();
  await expect(page.getByRole('alert')).toContainText('정정 결과 미확인 (확인 필요)');

  await page.goBack();
  await expect(page).toHaveURL(/\/orders\?view=demo/);
  await expect(page.getByRole('alert')).toHaveCount(1);
  await expect(page.getByRole('alert')).toContainText('정정 결과 미확인 (확인 필요)');
  await expect(cancelBtn).toBeEnabled();

  // visibilitychange 직후(React 재렌더 전 동기 클릭 포함) stale 신선도 게이트로 POST 0건 차단
  holdState = true;
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
    const tableEl = document.querySelector('table[aria-label="DEMO 주문 목록"]');
    const buttons = Array.from(tableEl?.querySelectorAll('button') ?? []) as HTMLButtonElement[];
    const cancel = buttons.find(b => b.textContent?.trim() === '취소');
    cancel?.click();
  });
  await expect(page.getByRole('alert')).toContainText('최신 로컬 상태를 확인한 뒤 다시 시도하세요.');
  expect(cancelPosts).toBe(0);
  holdState = false;
  for (const resolve of stateResolvers) resolve();
});

test('PR-2 M2 KIS concurrent audit timelines resolve out-of-order, time out at 8s, interrupt on ledger reload and ignore collapsed details on Esc', async ({ page }) => {
  await page.clock.install();
  const reqA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const reqB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const orderA = { ...paper, requestId: reqA, code: '005930', instrumentName: '삼성전자', brokerId: '00001001' };
  const orderB = { ...paper, requestId: reqB, code: '000660', instrumentName: 'SK하이닉스', brokerId: '00002002' };

  let stateNow = Date.now();
  let stateRev = 1;
  await page.route('**/api/state', route => {
    stateNow += 1000;
    const base = snapshot();
    base.revision = ++stateRev;
    base.status.observedAt = new Date(stateNow).toISOString();
    base.status.lastSuccessAt = new Date(stateNow).toISOString();
    return route.fulfill({ json: base });
  });
  await page.route('**/api/kis/ledger', route => route.fulfill({ json: { orders: [orderA, orderB] } }));

  let modeA: 'deferred' | 'hang' = 'deferred';
  let releaseA!: () => void;
  let releaseB!: () => void;
  const pendingA = new Promise<void>(resolve => { releaseA = resolve; });
  const pendingB = new Promise<void>(resolve => { releaseB = resolve; });
  const hangResolvers: Array<() => void> = [];

  await page.route('**/api/kis/audit*', async route => {
    const url = new URL(route.request().url());
    const reqId = url.searchParams.get('requestId');
    if (reqId === reqA) {
      if (modeA === 'hang') {
        await new Promise<void>(resolve => { hangResolvers.push(resolve); });
        await route.abort('aborted').catch(() => {});
        return;
      }
      await pendingA;
      await route.fulfill({
        json: {
          total: 1,
          audit: [
            {
              id: 'aud-a-1',
              at: '2026-11-15T01:05:20.000Z',
              actor: 'system',
              action: 'reconcile',
              before: 'accepted',
              after: 'filled',
              recovered: false,
            },
          ],
        },
      });
      return;
    }
    await pendingB;
    await route.fulfill({
      json: {
        total: 1,
        audit: [
          {
            id: 'aud-b-1',
            at: '2026-11-15T01:06:00.000Z',
            actor: 'local-user',
            action: 'cancel-attempt',
            before: 'accepted',
            after: 'cancelled',
            recovered: false,
          },
        ],
      },
    });
  });

  try {
    await page.goto('/orders');
    const table = page.getByRole('table', { name: '현재 KIS 주문 목록' });
    const rowA = table.getByRole('row').filter({ hasText: reqA });
    const rowB = table.getByRole('row').filter({ hasText: reqB });

    // A·B 동시 감사 조회 후 B 먼저, A 나중(역순) 응답 -> 둘 다 정상 완료(영구 로딩 없음)
    await rowA.locator('summary').click();
    await rowB.locator('summary').click();
    await rowA.getByRole('button', { name: '감사 이력 보기', exact: true }).click();
    await rowB.getByRole('button', { name: '감사 이력 보기', exact: true }).click();
    await expect(rowA.getByText('감사 이력 읽는 중…')).toBeVisible();
    await expect(rowB.getByText('감사 이력 읽는 중…')).toBeVisible();

    releaseB();
    await expect(rowB.getByRole('region', { name: /단건 감사 타임라인/ })).toContainText('한정 잔량 취소 시도');
    releaseA();
    await expect(rowA.getByRole('region', { name: /단건 감사 타임라인/ })).toContainText('KIS 원장 대조');
    await expect(rowA.getByText('감사 이력 읽는 중…')).toHaveCount(0);

    // Nit 1: A·B 상세를 접은 뒤 도움말 열고 Esc -> 접힌 상세 안의 감사 패널이 Esc를 가로채지 않음
    await rowA.locator('summary').click();
    await rowB.locator('summary').click();
    await page.getByRole('button', { name: '사용방법 도움말' }).click();
    await expect(page.getByRole('region', { name: '주문·체결 사용방법 도움말' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('region', { name: '주문·체결 사용방법 도움말' })).toHaveCount(0);

    // A 8초 타임아웃 검증
    modeA = 'hang';
    await rowA.locator('summary').click();
    await page.getByRole('button', { name: '원장 다시 읽기' }).click();
    await rowA.getByRole('button', { name: '감사 이력 보기', exact: true }).click();
    await expect(rowA.getByText('감사 이력 읽는 중…')).toBeVisible();
    await page.clock.fastForward(8100);
    await expect(rowA.getByRole('alert')).toContainText('감사 이력 조회 시간이 초과되었습니다(8초)');
    await expect(rowA.getByRole('button', { name: '감사 이력 다시 조회' })).toBeVisible();

    // 원장 재조회 시 로딩 중이던 감사 패널 유지 + 중단 안내 및 재조회 버튼 노출
    await rowA.getByRole('button', { name: '감사 이력 다시 조회' }).click();
    await expect(rowA.getByText('감사 이력 읽는 중…')).toBeVisible();
    await page.getByRole('button', { name: '원장 다시 읽기' }).click();
    await expect(rowA.getByRole('alert')).toContainText('원장이 갱신되어 감사 조회를 중단했습니다. 다시 조회해 주세요.');
    await expect(rowA.getByRole('button', { name: '감사 이력 다시 조회' })).toBeVisible();
  } finally {
    for (const resolve of hangResolvers) resolve();
  }
});

test('PR-2 M3 disconnected state guards KST period filter, disables export and marks KIS export as stale', async ({ page }) => {
  const state = snapshot();
  state.orders = [
    {
      id: 'demo-m3-1',
      requestId: 'req-demo-m3-1',
      code: '005930',
      side: 'buy',
      qty: 1,
      price: 70_000,
      status: 'pending',
      createdAt: '2026-11-15T01:00:00.000Z',
      source: 'manual',
      fee: 0,
      orderType: 'LIMIT',
    },
  ];
  let online = true;
  await page.route('**/api/state', route =>
    online ? route.fulfill({ json: state }) : route.fulfill({ status: 503, json: {} }),
  );
  await page.route('**/api/kis/ledger', route => route.fulfill({ json: { orders: [paper] } }));

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/orders');
  await expect(page.locator('.connection-link')).toHaveText('로컬 서버 연결');
  await expect(page.getByRole('table', { name: '현재 KIS 주문 목록' })).toBeVisible();

  // /api/state 503 단절 전환 (visibilitychange로 즉시 재조회 유도)
  online = false;
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect(page.locator('.connection-link')).toHaveText('화면 미리보기');

  // 단절 상태에서 KIS JSON/CSV 내보내기는 반드시 stale('이전 스냅샷') 표기
  const fs = await import('node:fs');
  const [jsonDownload] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: '필터 결과 JSON 내보내기' }).click(),
  ]);
  const exportedJson = JSON.parse(fs.readFileSync((await jsonDownload.path())!, 'utf8')) as {
    snapshotState: string;
    snapshotStateLabel: string;
    periodFilter: string;
  };
  expect(exportedJson.snapshotState).toBe('stale');
  expect(exportedJson.snapshotStateLabel).toBe('이전 스냅샷');
  expect(exportedJson.periodFilter).toBe('all');

  const [csvDownload] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: '필터 결과 CSV 내보내기' }).click(),
  ]);
  const exportedCsv = fs.readFileSync((await csvDownload.path())!, 'utf8');
  expect(exportedCsv).toContain('스냅샷상태=이전 스냅샷(stale)');
  expect(exportedCsv).toContain('기간필터=전체 기간(all)');

  // 기준 시각 미확인 상태에서 '오늘 (KST)' 선택 시 전체 통과/0건 오표시 차단 + 내보내기 비활성화
  await page.getByLabel('KST 기간 필터').selectOption('today');
  await expect(page.getByText('기준 시각 미확인 — 서버 연결 확인 후 기간 필터를 적용할 수 있습니다.')).toBeVisible();
  await expect(page.getByRole('table', { name: '현재 KIS 주문 목록' })).toHaveCount(0);
  await expect(page.getByText('검색 조건에 맞는 주문이 없습니다')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '필터 결과 CSV 내보내기' })).toBeDisabled();
  await expect(page.getByRole('button', { name: '필터 결과 JSON 내보내기' })).toBeDisabled();

  // 전체 기간으로 복귀 시 정상 복구
  await page.getByRole('button', { name: '전체 기간으로 보기' }).click();
  await expect(page.getByRole('table', { name: '현재 KIS 주문 목록' })).toBeVisible();
  await expect(page.getByRole('button', { name: '필터 결과 CSV 내보내기' })).toBeEnabled();

  // DEMO 단절 상태에서도 동일 보호 확인
  await page.getByRole('button', { name: 'DEMO 주문', exact: true }).click();
  await expect(page.getByRole('table', { name: 'DEMO 주문 목록' })).toBeVisible();
  await page.getByLabel('KST 기간 필터').selectOption('today');
  await expect(page.getByText('기준 시각 미확인 — 서버 연결 확인 후 기간 필터를 적용할 수 있습니다.')).toBeVisible();
  await expect(page.getByRole('button', { name: '필터 결과 CSV 내보내기' })).toBeDisabled();
  await expect(page.getByRole('button', { name: '필터 결과 JSON 내보내기' })).toBeDisabled();
});

test('PR-2 Astra M2 DEMO revise/cancel enforces strict HTTP 200 contract, restores focus and distinguishes refresh failure', async ({ page }) => {
  const state = snapshot();
  state.orders = [
    {
      id: 'demo-m2-1',
      requestId: 'req-demo-m2-1',
      code: '005930',
      side: 'buy',
      qty: 2,
      price: 70_000,
      status: 'pending',
      createdAt: '2026-11-30T01:00:00.000Z',
      source: 'manual',
      fee: 0,
      orderType: 'LIMIT',
    },
  ];

  let stateOnline = true;
  let reviseMode: 'malformed-error' | 'empty-obj' | 'valid-refresh-fail' = 'malformed-error';
  let revisePosts = 0;
  let cancelPosts = 0;

  await page.route('**/api/state', route =>
    stateOnline ? route.fulfill({ json: state }) : route.fulfill({ status: 503, json: {} }),
  );
  await page.route('**/api/orders/revise', async route => {
    revisePosts += 1;
    const req = route.request().postDataJSON() as { id: string; qty: number; price: number };
    if (reviseMode === 'malformed-error') {
      await route.fulfill({ status: 200, json: { error: 'malformed' } });
      return;
    }
    if (reviseMode === 'empty-obj') {
      await route.fulfill({ status: 200, json: {} });
      return;
    }
    stateOnline = false;
    await route.fulfill({
      status: 200,
      json: {
        message: '미체결 데모 주문을 정정했습니다.',
        order: { ...state.orders[0], id: req.id, qty: req.qty, price: req.price },
      },
    });
  });
  await page.route('**/api/orders/cancel', async route => {
    cancelPosts += 1;
    await route.fulfill({ status: 200, json: { error: 'malformed' } });
  });

  await page.goto('/orders?view=demo');
  const table = page.getByRole('table', { name: 'DEMO 주문 목록' });
  const reviseBtn = table.getByRole('button', { name: '정정', exact: true });
  const cancelBtn = table.getByRole('button', { name: '취소', exact: true });

  // 1) HTTP 200 {"error":"malformed"} -> 성공 미표시 + 결과 미확인 + 자동 재전송 0회 + 포커스 BODY 이탈 방지
  await reviseBtn.click();
  await page.getByLabel('정정 가격 (원)').fill('71000');
  await page.getByRole('button', { name: '정정 확인', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('정정 결과 미확인 (확인 필요)');
  await expect(page.getByRole('alert')).not.toContainText('정정했습니다');
  expect(revisePosts).toBe(1);
  expect(await page.evaluate(() => document.activeElement?.tagName)).not.toBe('BODY');

  // 2) HTTP 200 {} -> 결과 미확인 + 자동 재전송 0회
  reviseMode = 'empty-obj';
  await reviseBtn.click();
  await page.getByLabel('정정 가격 (원)').fill('72000');
  await page.getByRole('button', { name: '정정 확인', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('정정 결과 미확인 (확인 필요)');
  expect(revisePosts).toBe(2);

  // 3) 취소 HTTP 200 {"error":"malformed"} -> 결과 미확인 + 자동 재전송 0회 + 포커스 BODY 이탈 방지
  await cancelBtn.click();
  await expect(page.getByRole('alert')).toContainText('취소 결과 미확인 (확인 필요)');
  expect(cancelPosts).toBe(1);
  expect(await page.evaluate(() => document.activeElement?.tagName)).not.toBe('BODY');

  // 4) 유효 HTTP 200 직후 후속 refresh 실패(503) -> 확인 불가 구분 안내 + 자동 재전송 0회
  reviseMode = 'valid-refresh-fail';
  await reviseBtn.click();
  await page.getByLabel('정정 가격 (원)').fill('73000');
  await page.getByRole('button', { name: '정정 확인', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('정정 응답은 받았으나 최신 상태를 다시 확인하지 못했습니다');
  expect(revisePosts).toBe(3);
});

test('PR-2 R2 non-200 2xx(202) returns unconfirmed without retry, and submit disables orphan close button', async ({ page }) => {
  const state = snapshot();
  state.orders = [
    {
      id: 'demo-r2-202',
      requestId: 'req-demo-r2-202',
      code: '005930',
      side: 'buy',
      qty: 2,
      price: 70_000,
      status: 'pending',
      createdAt: '2026-11-30T01:00:00.000Z',
      source: 'manual',
      fee: 0,
      orderType: 'LIMIT',
    },
  ];

  let revisePosts = 0;
  let cancelPosts = 0;
  let holdRevise = true;
  let releaseRevise!: () => void;
  const revisePending = new Promise<void>(resolve => { releaseRevise = resolve; });

  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.route('**/api/orders/revise', async route => {
    revisePosts += 1;
    const req = route.request().postDataJSON() as { id: string; qty: number; price: number };
    if (holdRevise) await revisePending;
    await route.fulfill({
      status: 202,
      json: {
        message: '미체결 데모 주문을 정정했습니다.',
        order: { ...state.orders[0], id: req.id, qty: req.qty, price: req.price },
      },
    });
  });
  await page.route('**/api/orders/cancel', async route => {
    cancelPosts += 1;
    await route.fulfill({
      status: 202,
      json: { message: '미체결 주문을 취소했습니다.' },
    });
  });

  await page.goto('/orders?view=demo');
  const table = page.getByRole('table', { name: 'DEMO 주문 목록' });
  const reviseBtn = table.getByRole('button', { name: '정정', exact: true });
  const cancelBtn = table.getByRole('button', { name: '취소', exact: true });

  // 1) 정정 전송 중에는 인라인 '정정 취소' 및 필터 밖 '정정 닫기' 버튼 모두 비활성화(Opus N-4)
  await reviseBtn.click();
  await page.getByLabel('정정 가격 (원)').fill('71000');
  await page.getByRole('button', { name: '정정 확인', exact: true }).click();
  await expect.poll(() => revisePosts).toBe(1);
  await expect(page.getByRole('button', { name: '정정 취소', exact: true })).toBeDisabled();
  await page.getByLabel('주문 종목 검색').fill('없는종목');
  await expect(page.getByRole('button', { name: '정정 닫기', exact: true })).toBeDisabled();
  await page.getByLabel('주문 종목 검색').fill('');

  // 2) 정정 HTTP 202 Accepted + 비어있지 않은 message -> 성공 미표시 + 결과 미확인 + 재전송 0회
  holdRevise = false;
  releaseRevise();
  await expect(page.getByRole('alert')).toContainText('정정 결과 미확인 (확인 필요)');
  await expect(page.getByRole('alert')).not.toContainText('정정했습니다');
  expect(revisePosts).toBe(1);

  // 3) 취소 HTTP 202 Accepted + 비어있지 않은 message -> 성공 미표시 + 결과 미확인 + 재전송 0회
  await cancelBtn.click();
  await expect(page.getByRole('alert')).toContainText('취소 결과 미확인 (확인 필요)');
  await expect(page.getByRole('alert')).not.toContainText('취소했습니다');
  expect(cancelPosts).toBe(1);
});

test('PR-2 R2 overtaken post-action refresh reflects actual overtaking GET outcome (503 fail vs 200 ok)', async ({ page }) => {
  const baseTime = Date.UTC(2026, 10, 30, 1, 0, 0);
  await page.clock.install({ time: baseTime });
  await page.clock.pauseAt(baseTime + 1000);
  let stateNow = baseTime + 1000;
  let stateRev = 1;
  const order = {
    id: 'demo-r2-race',
    requestId: 'req-demo-r2-race',
    code: '005930',
    side: 'buy' as const,
    qty: 2,
    price: 70_000,
    status: 'pending' as const,
    createdAt: '2026-11-30T01:00:00.000Z',
    source: 'manual',
    fee: 0,
    orderType: 'LIMIT' as const,
  };
  const makeFreshState = () => {
    stateNow += 2000;
    const base = snapshot();
    base.revision = ++stateRev;
    base.orders = [{ ...order }];
    base.status.observedAt = new Date(stateNow).toISOString();
    base.status.lastSuccessAt = new Date(stateNow).toISOString();
    return base;
  };

  let racePhase: 'normal' | 'overtake-fail' | 'overtake-ok' = 'normal';
  let armed = false;
  let postRefreshCount = 0;
  let heldResolvers: Array<() => void> = [];

  await page.route('**/api/state', async route => {
    if (racePhase === 'normal' || !armed) {
      await route.fulfill({ json: makeFreshState() });
      return;
    }
    postRefreshCount += 1;
    const myIndex = postRefreshCount;
    if (myIndex === 1) {
      // 변경 직후 시작된 1차 GET을 보류시켜 3초 뒤 2차 폴링 GET에 추월당하게 만든다.
      await new Promise<void>(resolve => { heldResolvers.push(resolve); });
      if (racePhase === 'overtake-fail') {
        await route.fulfill({ json: makeFreshState() });
      } else {
        await route.fulfill({ status: 503, json: {} });
      }
      return;
    }
    if (racePhase === 'overtake-fail') {
      await route.fulfill({ status: 503, json: {} });
      return;
    }
    await route.fulfill({ json: makeFreshState() });
  });

  await page.route('**/api/orders/revise', async route => {
    const req = route.request().postDataJSON() as { id: string; qty: number; price: number };
    order.price = req.price;
    order.qty = req.qty;
    postRefreshCount = 0;
    armed = true;
    await route.fulfill({
      status: 200,
      json: {
        message: '미체결 데모 주문을 정정했습니다.',
        order: { ...order },
      },
    });
  });

  try {
    await page.goto('/orders?view=demo');
    const table = page.getByRole('table', { name: 'DEMO 주문 목록' });
    const reviseBtn = table.getByRole('button', { name: '정정', exact: true });
    await expect(reviseBtn).toBeEnabled();

    // 케이스 1: 추월한 최신 GET이 503 실패 -> 1차 GET이 ignored 되어도 refreshFailed=true 경고 표시
    racePhase = 'overtake-fail';
    await reviseBtn.click();
    await page.getByLabel('정정 가격 (원)').fill('71000');
    await page.getByRole('button', { name: '정정 확인', exact: true }).click();
    await expect.poll(() => postRefreshCount).toBe(1);
    await page.clock.fastForward(3100);
    await expect.poll(() => postRefreshCount).toBe(2);
    // 2차 추월 GET(503)이 브라우저 DOM에 반영된 뒤에도 1차 GET 해제 전에는 액션 피드백과 실패 경고가 아직 확정되지 않았음을 검증한다.
    await expect(page.getByRole('button', { name: '다시 확인' })).toBeVisible();
    await expect(page.locator('.orders-action-feedback')).toHaveCount(0);
    await expect(page.getByRole('alert').filter({ hasText: '정정 응답은 받았으나 최신 상태를 다시 확인하지 못했습니다' })).toHaveCount(0);
    await expect(page.getByRole('alert')).toHaveCount(0);
    for (const resolve of heldResolvers.splice(0)) resolve();
    armed = false;
    await expect(page.getByRole('alert')).toContainText('정정 응답은 받았으나 최신 상태를 다시 확인하지 못했습니다');

    // 정상 연결 복구
    racePhase = 'normal';
    await page.getByRole('button', { name: '다시 확인' }).click();
    await expect(reviseBtn).toBeEnabled();

    // 케이스 2: 추월한 최신 GET이 200 성공 -> 1차 GET이 ignored 되어도 refreshFailed=false 정상 완료 표시
    racePhase = 'overtake-ok';
    await reviseBtn.click();
    await page.getByLabel('정정 가격 (원)').fill('72000');
    await page.getByRole('button', { name: '정정 확인', exact: true }).click();
    await expect.poll(() => postRefreshCount).toBe(1);
    await page.clock.fastForward(3100);
    await expect.poll(() => postRefreshCount).toBe(2);
    // 2차 추월 GET(200)이 브라우저 DOM에 반영된 뒤에도 1차 GET 해제 전에는 액션 피드백과 실패 경고가 아직 확정되지 않았음을 검증한다.
    await expect(table).toContainText('72,000원');
    await expect(page.locator('.orders-action-feedback')).toHaveCount(0);
    await expect(page.getByRole('alert').filter({ hasText: '정정 응답은 받았으나 최신 상태를 다시 확인하지 못했습니다' })).toHaveCount(0);
    await expect(page.getByRole('alert')).toHaveCount(0);
    for (const resolve of heldResolvers.splice(0)) resolve();
    armed = false;
    await expect(page.locator('.orders-action-feedback.is-success')).toContainText('미체결 데모 주문을 정정했습니다.');
    await expect(page.getByRole('alert')).toHaveCount(0);
  } finally {
    armed = false;
    for (const resolve of heldResolvers) resolve();
  }
});

test('PR-2 R3 early-failed post-action refresh waits for in-flight newer GET (200 ok recovery vs 503 chained fail)', async ({ page }) => {
  const baseTime = Date.UTC(2026, 10, 30, 1, 0, 0);
  await page.clock.install({ time: baseTime });
  await page.clock.pauseAt(baseTime + 1000);
  let stateNow = baseTime + 1000;
  let stateRev = 1;
  const order = {
    id: 'demo-r3-early-fail-race',
    requestId: 'req-demo-r3-early-fail-race',
    code: '005930',
    side: 'buy' as const,
    qty: 2,
    price: 70_000,
    status: 'pending' as const,
    createdAt: '2026-11-30T01:00:00.000Z',
    source: 'manual',
    fee: 0,
    orderType: 'LIMIT' as const,
  };
  const makeFreshState = () => {
    stateNow += 2000;
    const base = snapshot();
    base.revision = ++stateRev;
    base.orders = [{ ...order }];
    base.status.observedAt = new Date(stateNow).toISOString();
    base.status.lastSuccessAt = new Date(stateNow).toISOString();
    return base;
  };

  let scenario: 'normal' | 's1-fail-s2-ok' | 's1-fail-s2-fail' = 'normal';
  let armed = false;
  let postRefreshCount = 0;
  let unexpectedRefreshIndices: number[] = [];
  let s1Resolver: (() => void) | null = null;
  let s2Resolver: (() => void) | null = null;

  await page.route('**/api/state', async route => {
    if (scenario === 'normal' || !armed) {
      await route.fulfill({ json: makeFreshState() });
      return;
    }
    postRefreshCount += 1;
    const myIndex = postRefreshCount;
    if (myIndex === 1) {
      await new Promise<void>(resolve => { s1Resolver = resolve; });
      await route.fulfill({ status: 503, json: {} });
      return;
    }
    if (myIndex === 2) {
      await new Promise<void>(resolve => { s2Resolver = resolve; });
      if (scenario === 's1-fail-s2-ok') {
        await route.fulfill({ json: makeFreshState() });
      } else {
        await route.fulfill({ status: 503, json: {} });
      }
      return;
    }
    // 예상 외 3차 이후 GET은 200으로 숨기지 않고 명시적으로 기록·실패시켜 추가 재시도 회귀를 차단한다.
    unexpectedRefreshIndices.push(myIndex);
    await route.fulfill({ status: 500, json: { error: `unexpected extra /api/state #${myIndex}` } });
  });

  await page.route('**/api/orders/revise', async route => {
    const req = route.request().postDataJSON() as { id: string; qty: number; price: number };
    order.price = req.price;
    order.qty = req.qty;
    postRefreshCount = 0;
    unexpectedRefreshIndices = [];
    s1Resolver = null;
    s2Resolver = null;
    armed = true;
    await route.fulfill({
      status: 200,
      json: {
        message: '미체결 데모 주문을 정정했습니다.',
        order: { ...order },
      },
    });
  });

  try {
    await page.goto('/orders?view=demo');
    const table = page.getByRole('table', { name: 'DEMO 주문 목록' });
    const reviseBtn = table.getByRole('button', { name: '정정', exact: true });
    await expect(reviseBtn).toBeEnabled();

    // 시나리오 1: S1(503)이 먼저 실패해 처리 완료되더라도 이미 진행 중인 S2(200 OK)가 성공하면 최종 성공으로 수렴한다.
    scenario = 's1-fail-s2-ok';
    await reviseBtn.click();
    await page.getByLabel('정정 가격 (원)').fill('71000');
    await page.getByRole('button', { name: '정정 확인', exact: true }).click();
    await expect.poll(() => s1Resolver !== null).toBe(true);
    await page.clock.fastForward(3100);
    await expect.poll(() => s2Resolver !== null).toBe(true);

    // S2를 보류한 상태에서 S1(503)을 먼저 해제하고 브라우저가 S1 실패를 처리 완료할 때까지 대기한다.
    const releaseS1Ok = s1Resolver!;
    s1Resolver = null;
    releaseS1Ok();
    await expect(page.getByRole('button', { name: '다시 확인' })).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
    await expect(page.locator('.orders-action-feedback')).toHaveCount(0);

    // S1 실패 처리 완료 후 진행 중인 S2(200 OK)를 해제하되, 최종 UI·요청 수 단언까지 armed 감시를 유지한다.
    const releaseS2Ok = s2Resolver!;
    s2Resolver = null;
    releaseS2Ok();

    await expect(page.locator('.orders-action-feedback.is-success')).toContainText('미체결 데모 주문을 정정했습니다.');
    await expect(page.getByRole('alert')).toHaveCount(0);
    await expect(table).toContainText('71,000원');
    await expect(page.getByRole('button', { name: '다시 확인' })).toHaveCount(0);
    expect(postRefreshCount).toBe(2);
    expect(unexpectedRefreshIndices).toEqual([]);
    armed = false;

    // 시나리오 2: S1(503) 실패 처리 후 진행 중인 S2도 503으로 연쇄 실패하면 fail-closed 경고를 유지한다.
    await expect(reviseBtn).toBeEnabled();
    scenario = 's1-fail-s2-fail';
    await reviseBtn.click();
    await page.getByLabel('정정 가격 (원)').fill('72000');
    await page.getByRole('button', { name: '정정 확인', exact: true }).click();
    await expect.poll(() => s1Resolver !== null).toBe(true);
    await page.clock.fastForward(3100);
    await expect.poll(() => s2Resolver !== null).toBe(true);

    const releaseS1Fail = s1Resolver!;
    s1Resolver = null;
    releaseS1Fail();
    await expect(page.getByRole('button', { name: '다시 확인' })).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
    await expect(page.locator('.orders-action-feedback')).toHaveCount(0);

    const releaseS2Fail = s2Resolver!;
    s2Resolver = null;
    releaseS2Fail();

    await expect(page.getByRole('alert')).toContainText('정정 응답은 받았으나 최신 상태를 다시 확인하지 못했습니다');
    await expect(page.locator('.orders-action-feedback.is-success')).toHaveCount(0);
    await expect(page.getByRole('button', { name: '다시 확인' })).toBeVisible();
    expect(postRefreshCount).toBe(2);
    expect(unexpectedRefreshIndices).toEqual([]);
    armed = false;
  } finally {
    armed = false;
    const pendingS1 = s1Resolver as (() => void) | null;
    const pendingS2 = s2Resolver as (() => void) | null;
    s1Resolver = null;
    s2Resolver = null;
    pendingS1?.();
    pendingS2?.();
  }
});

test('PR-2 R2 closed loading audit panel stays closed on ledger reload (Opus N-1 / N-7)', async ({ page }) => {
  const reqA = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const orderInitial = {
    ...paper,
    requestId: reqA,
    code: '005930',
    instrumentName: '삼성전자',
    brokerId: '00003003',
    status: 'accepted' as const,
    filled: 0,
    remaining: 3,
  };
  const orderReloaded = {
    ...orderInitial,
    brokerId: '00003099',
    status: 'filled' as const,
    filled: 3,
    remaining: 0,
  };
  const hangResolvers: Array<() => void> = [];
  let holdNextReload = false;
  let reloadFetchStarted = 0;
  let releaseReloadLedger: (() => void) | null = null;

  await page.route('**/api/state', route => route.fulfill({ json: snapshot() }));
  await page.route('**/api/kis/ledger', async route => {
    if (!holdNextReload) {
      await route.fulfill({ json: { orders: [orderInitial] } });
      return;
    }
    holdNextReload = false;
    reloadFetchStarted += 1;
    await new Promise<void>(resolve => { releaseReloadLedger = resolve; });
    await route.fulfill({ json: { orders: [orderReloaded] } });
  });
  await page.route('**/api/kis/audit*', async route => {
    await new Promise<void>(resolve => { hangResolvers.push(resolve); });
    await route.abort('aborted').catch(() => {});
  });

  try {
    await page.goto('/orders');
    await expect(page.locator('.connection-link')).toHaveText('로컬 서버 연결');
    const rowA = page.getByRole('table', { name: '현재 KIS 주문 목록' }).getByRole('row').filter({ hasText: reqA });
    await expect(rowA).toContainText('00003003');
    await rowA.locator('summary').click();
    await rowA.getByRole('button', { name: '감사 이력 보기', exact: true }).click();
    await expect(rowA.getByText('감사 이력 읽는 중…')).toBeVisible();

    // 로딩 중 사용자가 감사 패널을 닫은 뒤 원장 재조회
    await rowA.getByRole('button', { name: '감사 이력 닫기', exact: true }).click();
    await expect(rowA.getByRole('region', { name: /단건 감사 타임라인/ })).toHaveCount(0);

    // [N-7] 새 원장 응답 수신 완료 + DOM 반영 완료를 결정론적으로 대기한 뒤 닫힘 유지를 단언한다.
    holdNextReload = true;
    const reloadResponse = page.waitForResponse(
      res => res.url().includes('/api/kis/ledger') && res.status() === 200,
    );
    await page.getByRole('button', { name: '원장 다시 읽기' }).click();
    await expect.poll(() => reloadFetchStarted).toBe(1);
    await expect.poll(() => releaseReloadLedger !== null).toBe(true);
    await expect(page.getByText('로컬 원장 읽는 중…')).toBeVisible();

    const release = releaseReloadLedger!;
    releaseReloadLedger = null;
    release();
    await reloadResponse;

    await expect(rowA).toContainText('00003099');
    await expect(page.getByText('로컬 원장 읽는 중…')).toHaveCount(0);
    await expect(page.getByRole('button', { name: '원장 다시 읽기' })).toBeEnabled();

    // 새 원장 상태 반영 후에도 닫아 둔 감사 패널이 강제 재오픈되거나 중단 경고가 뜨지 않아야 한다.
    await expect(rowA.getByRole('region', { name: /단건 감사 타임라인/ })).toHaveCount(0);
    await expect(rowA.getByText('원장이 갱신되어 감사 조회를 중단했습니다')).toHaveCount(0);
    await expect(rowA.getByRole('button', { name: '감사 이력 보기', exact: true })).toHaveAttribute('aria-expanded', 'false');
  } finally {
    const pendingReload = releaseReloadLedger as (() => void) | null;
    releaseReloadLedger = null;
    pendingReload?.();
    for (const resolve of hangResolvers) resolve();
  }
});

test('N-6 syncStateAfterAction enforces 15s total timeout cap on chained overtaken refresh, shows unconfirmed alert and releases busy', async ({ page }) => {
  const baseTime = Date.UTC(2026, 10, 30, 1, 0, 0);
  await page.clock.install({ time: baseTime });
  await page.clock.pauseAt(baseTime + 1000);
  let stateNow = baseTime + 1000;
  let stateRev = 1;
  const order = {
    id: 'demo-n6-budget',
    requestId: 'req-demo-n6-budget',
    code: '005930',
    side: 'buy' as const,
    qty: 2,
    price: 70_000,
    status: 'pending' as const,
    createdAt: '2026-11-30T01:00:00.000Z',
    source: 'manual',
    fee: 0,
    orderType: 'LIMIT' as const,
  };
  const makeFreshState = () => {
    stateNow += 2000;
    const base = snapshot();
    base.revision = ++stateRev;
    base.orders = [{ ...order }];
    base.status.observedAt = new Date(stateNow).toISOString();
    base.status.lastSuccessAt = new Date(stateNow).toISOString();
    return base;
  };

  let armed = false;
  let postRefreshCount = 0;
  let s1Resolver: (() => void) | null = null;
  let s2Resolver: (() => void) | null = null;
  const heldAfterS2: Array<() => void> = [];

  await page.route('**/api/state', async route => {
    if (!armed) {
      await route.fulfill({ json: makeFreshState() });
      return;
    }
    postRefreshCount += 1;
    const idx = postRefreshCount;
    if (idx === 1) {
      await new Promise<void>(resolve => { s1Resolver = resolve; });
      await route.fulfill({ status: 503, json: {} });
      return;
    }
    if (idx === 2) {
      await new Promise<void>(resolve => { s2Resolver = resolve; });
      await route.fulfill({ status: 503, json: {} });
      return;
    }
    // 3차 이후 추월 GET은 무응답 상태로 유지해 총량 타임아웃(15초) 발화를 검증한다.
    await new Promise<void>(resolve => { heldAfterS2.push(resolve); });
    await route.abort('aborted').catch(() => {});
  });

  await page.route('**/api/orders/revise', async route => {
    const req = route.request().postDataJSON() as { id: string; qty: number; price: number };
    order.price = req.price;
    order.qty = req.qty;
    postRefreshCount = 0;
    s1Resolver = null;
    s2Resolver = null;
    armed = true;
    await route.fulfill({
      status: 200,
      json: {
        message: '미체결 데모 주문을 정정했습니다.',
        order: { ...order },
      },
    });
  });

  try {
    await page.goto('/orders?view=demo');
    const table = page.getByRole('table', { name: 'DEMO 주문 목록' });
    const reviseBtn = table.getByRole('button', { name: '정정', exact: true });
    await expect(reviseBtn).toBeEnabled();

    await reviseBtn.click();
    await page.getByLabel('정정 가격 (원)').fill('71500');
    await page.getByRole('button', { name: '정정 확인', exact: true }).click();

    await expect.poll(() => s1Resolver !== null).toBe(true);
    await page.clock.fastForward(3100);
    await expect.poll(() => s2Resolver !== null).toBe(true);

    // S1(503) 조기 실패 후 S2가 추월 대기 중 6.2s 시점에 S3 진입
    const releaseS1 = s1Resolver!;
    s1Resolver = null;
    releaseS1();
    await page.clock.fastForward(3100);
    await expect.poll(() => heldAfterS2.length).toBeGreaterThanOrEqual(1);

    // S2도 503 실패해 S3 무응답을 대기하지만 아직 총량 15초 미만(6.2초)이므로 미확인 전환 전
    const releaseS2 = s2Resolver!;
    s2Resolver = null;
    releaseS2();
    await expect(page.getByRole('alert')).toHaveCount(0);

    // 총 경과가 15초 상한을 넘도록 9.0초 추가 진행(총 15.2초) -> S3가 계속 무응답이어도 즉시 미확인 경고 전환 + busy 해제
    await page.clock.fastForward(9000);
    await expect(page.getByRole('alert')).toContainText('정정 결과 미확인 (확인 필요)');
    await expect(page.getByRole('alert')).toContainText('정정 응답은 받았으나 최신 상태를 다시 확인하지 못했습니다');

    // busy 해제 확인: 연결 정상 복구 직후 추가 대기 없이 즉시 '정정' 버튼이 다시 활성화된다.
    armed = false;
    for (const resolve of heldAfterS2.splice(0)) resolve();
    await page.getByRole('button', { name: '다시 확인' }).click();
    await expect(reviseBtn).toBeEnabled();
  } finally {
    armed = false;
    const p1 = s1Resolver as (() => void) | null;
    const p2 = s2Resolver as (() => void) | null;
    s1Resolver = null;
    s2Resolver = null;
    p1?.();
    p2?.();
    for (const resolve of heldAfterS2.splice(0)) resolve();
  }
});

test('N-2 visibilitychange tab return during active period filter preserves table, open details and focus while locking export, then fails closed on error', async ({ page }) => {
  let stateNow = Date.parse('2026-11-15T02:00:00.000Z'); // KST 20261115
  let stateRev = 1;
  let demoRevisedAt: string | undefined;
  const makeState = () => {
    stateNow += 2000;
    const iso = new Date(stateNow).toISOString();
    const base = snapshot();
    base.revision = ++stateRev;
    base.status.observedAt = iso;
    base.status.lastSuccessAt = iso;
    base.orders = [
      {
        id: 'demo-n2-today',
        requestId: 'req-demo-n2-today',
        code: '005930',
        side: 'buy',
        qty: 1,
        price: 70_000,
        status: 'pending',
        createdAt: '2026-11-15T01:00:00.000Z',
        ...(demoRevisedAt ? { revisedAt: demoRevisedAt } : {}),
        source: 'manual',
        fee: 0,
        orderType: 'LIMIT',
      },
    ];
    return base;
  };

  let stateMode: 'ok' | 'hold-ok' | 'hold-fail' = 'ok';
  let holdResolvers: Array<() => void> = [];

  await page.route('**/api/state', async route => {
    if (stateMode === 'ok') {
      await route.fulfill({ json: makeState() });
      return;
    }
    const modeAtEntry = stateMode;
    await new Promise<void>(resolve => { holdResolvers.push(resolve); });
    if (modeAtEntry === 'hold-fail') {
      await route.fulfill({ status: 503, json: {} });
    } else {
      await route.fulfill({ json: makeState() });
    }
  });
  await page.route('**/api/kis/ledger', route =>
    route.fulfill({ json: { orders: [{ ...paper, tradeDate: '20261115', instrumentName: '삼성전자' }] } }),
  );

  const dispatchResume = () =>
    page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));
    });

  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/orders');
    const kisTable = page.getByRole('table', { name: '현재 KIS 주문 목록' });
    await expect(kisTable).toBeVisible();

    // 1) KIS 기간 필터 'today' 활성 + 행 <details> 펼침 + 내부 버튼('감사 이력 보기') 포커스
    await page.getByLabel('KST 기간 필터').selectOption('today');
    const kisRow = kisTable.getByRole('row').filter({ hasText: paper.requestId });
    const kisDetails = kisRow.locator('details');
    await kisRow.locator('summary').click();
    await expect(kisDetails).toHaveAttribute('open', '');
    const auditBtn = kisRow.getByRole('button', { name: '감사 이력 보기', exact: true });
    await auditBtn.focus();
    await expect(auditBtn).toBeFocused();

    // 2) 탭 복귀(visibilitychange) 중 서버 시각 재관측 지연 구간: 표 유지 + <details> 열림 유지 + 포커스 유지 + aria-busy + 내보내기 잠금
    stateMode = 'hold-ok';
    await dispatchResume();
    await expect.poll(() => holdResolvers.length).toBeGreaterThanOrEqual(1);

    await expect(page.getByText('기준 시각 재확인 중', { exact: true })).toBeVisible();
    await expect(kisTable).toBeVisible();
    await expect(page.locator('.current-order-table.kis-orders')).toHaveAttribute('aria-busy', 'true');
    await expect(kisDetails).toHaveAttribute('open', '');
    await expect(auditBtn).toBeFocused();
    await expect(page.getByRole('button', { name: '필터 결과 CSV 내보내기' })).toBeDisabled();
    await expect(page.getByRole('button', { name: '필터 결과 JSON 내보내기' })).toBeDisabled();

    // 3) 재관측 성공 복귀: 재확인 안내 해제 + aria-busy 해제 + 내보내기 재활성화 + <details>/포커스 계속 유지
    stateMode = 'ok';
    for (const resolve of holdResolvers.splice(0)) resolve();
    await expect(page.getByText('기준 시각 재확인 중', { exact: true })).toHaveCount(0);
    await expect(page.locator('.current-order-table.kis-orders')).not.toHaveAttribute('aria-busy', 'true');
    await expect(kisDetails).toHaveAttribute('open', '');
    await expect(auditBtn).toBeFocused();
    await expect(page.getByRole('button', { name: '필터 결과 CSV 내보내기' })).toBeEnabled();

    // 4) 재관측 실패(503) 확정 시: 즉시 Fail-Closed 차단(표 숨김 + 기준 시각 미확인 경고 + 내보내기 잠금)
    stateMode = 'hold-fail';
    await dispatchResume();
    await expect.poll(() => holdResolvers.length).toBeGreaterThanOrEqual(1);
    for (const resolve of holdResolvers.splice(0)) resolve();
    await expect(page.getByText('기준 시각 미확인 — 서버 연결 확인 후 기간 필터를 적용할 수 있습니다.')).toBeVisible();
    await expect(kisTable).toHaveCount(0);
    await expect(page.getByRole('button', { name: '필터 결과 CSV 내보내기' })).toBeDisabled();
    await expect(page.getByRole('button', { name: '필터 결과 JSON 내보내기' })).toBeDisabled();

    // 5) 연결 복구 후 DEMO 뷰에서도 동일하게 <details> 열림 + <summary> 포커스 유지 및 변경 버튼(정정·취소·최신값으로 다시 불러오기) 잠금 확인
    stateMode = 'ok';
    await page.getByRole('button', { name: '다시 확인' }).click();
    await expect(page.locator('.connection-link')).toHaveText('로컬 서버 연결');
    await page.getByRole('button', { name: 'DEMO 주문', exact: true }).click();
    const demoTable = page.getByRole('table', { name: 'DEMO 주문 목록' });
    await expect(demoTable).toBeVisible();
    await page.getByLabel('KST 기간 필터').selectOption('today');
    const demoRow = demoTable.locator('tbody tr').first();
    const demoReviseBtn = demoRow.getByRole('button', { name: '정정', exact: true });
    const demoCancelBtn = demoRow.getByRole('button', { name: '취소', exact: true });
    const demoDetails = demoRow.locator('details');
    const demoSummary = demoRow.locator('summary');

    // 인라인 정정 폼을 연 상태에서 원장 revisedAt 변경을 반영해 '최신값으로 다시 불러오기' 버튼을 노출한다.
    await demoReviseBtn.click();
    const reviseConfirmBtn = demoTable.getByRole('button', { name: '정정 확인', exact: true });
    await expect(reviseConfirmBtn).toBeVisible();
    demoRevisedAt = '2026-11-15T01:30:00.000Z';
    const staleRefresh = page.waitForResponse(
      res => res.url().includes('/api/state') && res.status() === 200,
    );
    await dispatchResume();
    await staleRefresh;
    const reloadLatestBtn = demoTable.getByRole('button', { name: '최신값으로 다시 불러오기', exact: true });
    await expect(reloadLatestBtn).toBeEnabled();

    await demoSummary.click();
    await expect(demoDetails).toHaveAttribute('open', '');
    await demoSummary.focus();
    await expect(demoSummary).toBeFocused();

    stateMode = 'hold-ok';
    await dispatchResume();
    await expect.poll(() => holdResolvers.length).toBeGreaterThanOrEqual(1);
    await expect(page.getByText('기준 시각 재확인 중', { exact: true })).toBeVisible();
    await expect(demoTable).toBeVisible();
    await expect(page.locator('.current-order-table.demo-orders')).toHaveAttribute('aria-busy', 'true');
    await expect(demoDetails).toHaveAttribute('open', '');
    await expect(demoSummary).toBeFocused();
    await expect(page.getByRole('button', { name: '필터 결과 CSV 내보내기' })).toBeDisabled();
    await expect(demoReviseBtn).toBeDisabled();
    await expect(demoCancelBtn).toBeDisabled();
    await expect(reloadLatestBtn).toBeDisabled();
    await expect(reviseConfirmBtn).toBeDisabled();

    stateMode = 'ok';
    for (const resolve of holdResolvers.splice(0)) resolve();
    await expect(page.getByText('기준 시각 재확인 중', { exact: true })).toHaveCount(0);
    await expect(demoDetails).toHaveAttribute('open', '');
    await expect(demoSummary).toBeFocused();
    await expect(page.getByRole('button', { name: '필터 결과 CSV 내보내기' })).toBeEnabled();
    await expect(demoReviseBtn).toBeEnabled();
    await expect(demoCancelBtn).toBeEnabled();
    await expect(reloadLatestBtn).toBeEnabled();
    await expect(reviseConfirmBtn).toBeEnabled();
  } finally {
    stateMode = 'ok';
    for (const resolve of holdResolvers.splice(0)) resolve();
  }
});

test('orders maps autopilot origin cleanly and renders FIFO realized PnL strip and sell chips without extra HTTP calls', async ({ page }) => {
  const state = snapshot();
  const requests: string[] = [];
  const errors: string[] = [];
  let posts = 0;

  page.on('pageerror', e => errors.push(e.message));
  page.on('request', req => {
    const url = new URL(req.url());
    if (url.pathname.startsWith('/api/')) requests.push(`${req.method()} ${url.pathname}`);
    if (req.method() === 'POST') posts++;
  });

  const kisOrders = [
    {
      requestId: 'req-auto-buy-1',
      code: '005930',
      instrumentName: '삼성전자',
      side: 'buy',
      qty: 5,
      price: 70_000,
      createdAt: '2026-12-10T01:00:00.000Z',
      tradeDate: '20261210',
      status: 'filled',
      brokerId: '00001111',
      filled: 5,
      remaining: 0,
      fillAmount: 350_000,
      origin: 'autopilot',
      signalSource: 'autopilot',
      lastMatchedAt: '2026-12-10T01:05:00.000Z',
    },
    {
      requestId: 'req-auto-sell-1',
      code: '005930',
      instrumentName: '삼성전자',
      side: 'sell',
      qty: 5,
      price: 74_000,
      createdAt: '2026-12-11T01:00:00.000Z',
      tradeDate: '20261211',
      status: 'filled',
      brokerId: '00002222',
      filled: 5,
      remaining: 0,
      fillAmount: 370_000,
      signalSource: 'autopilot',
      lastMatchedAt: '2026-12-11T01:05:00.000Z',
    },
    {
      requestId: 'req-carry-sell-1',
      code: '000660',
      instrumentName: 'SK하이닉스',
      side: 'sell',
      qty: 2,
      price: 200_000,
      createdAt: '2026-12-11T02:00:00.000Z',
      tradeDate: '20261211',
      status: 'filled',
      brokerId: '00003333',
      filled: 2,
      remaining: 0,
      fillAmount: 400_000,
      origin: 'manual',
      lastMatchedAt: '2026-12-11T02:05:00.000Z',
    },
  ];

  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.route('**/api/kis/ledger', route => route.fulfill({ json: { orders: kisOrders } }));

  await page.goto('/orders?view=kis');

  // 상단 미니 실현손익 요약 스트립 + /portfolio?tab=trades 링크 + 집계 범위 안내(#470)
  const perfStrip = page.getByRole('region', { name: 'KIS 매칭 실현손익 요약' });
  await expect(perfStrip).toBeVisible();
  await expect(perfStrip).toContainText('승률 100.0% (1승 0패)');
  await expect(perfStrip).toContainText('이월·원가 미확인 1건 제외');
  await expect(perfStrip).toContainText('현재 탭 로컬 원장 기준');
  await expect(perfStrip.getByRole('link', { name: '매매 손익·승률 상세' })).toHaveAttribute('href', '/portfolio?tab=trades');

  // signalSource='autopilot' 행이 '출처 미확인' 대신 '전략 자동(자율)'으로 표시
  const sellRow = page.getByRole('row').filter({ hasText: '삼성전자' }).filter({ hasText: '매도' });
  await expect(sellRow).toContainText('전략 자동(자율)');
  await expect(sellRow).not.toContainText('출처 미확인');
  await expect(sellRow.getByTestId('order-realized-pnl-chip')).toContainText('+');
  await expect(sellRow.getByTestId('order-realized-pnl-chip')).toContainText('%');

  // 이월 매도 행은 '이월·원가 미확인' 칩 표시
  const carryRow = page.getByRole('row').filter({ hasText: 'SK하이닉스' });
  await expect(carryRow.getByTestId('order-realized-pnl-chip')).toHaveText('이월·원가 미확인');

  expect(posts).toBe(0);
  expect(errors).toEqual([]);
  expect(requests.every(r => r === 'GET /api/state' || r === 'GET /api/kis/ledger')).toBe(true);
});
