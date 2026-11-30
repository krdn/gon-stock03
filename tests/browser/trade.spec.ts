import { test, expect } from '@playwright/test';
import { snapshot } from '../snapshot';

test('changed quote requires explicit reconfirmation and halt blocks an open confirmation', async ({ page }) => {
  await page.clock.install(); const state = snapshot();
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.goto('/trade?mode=demo'); await page.getByLabel('주문 가격 (원)').fill('70000');
  await page.getByRole('button', { name: '매수 주문 확인' }).click();
  state.instruments[0].price += 1000; state.revision++;
  let polled = page.waitForResponse('**/api/state'); await page.clock.fastForward(3500); await polled;
  await expect(page.getByRole('button', { name: '데모 주문 접수', exact: true })).toBeDisabled();
  await expect(page.getByRole('dialog')).toContainText('70,000원');
  await page.getByRole('button', { name: '변경된 시세 재확인' }).click();
  await expect(page.getByRole('button', { name: '데모 주문 접수', exact: true })).toBeEnabled();
  state.risk.halted = true; state.revision++;
  polled = page.waitForResponse('**/api/state'); await page.clock.fastForward(3500); await polled;
  await expect(page.getByRole('button', { name: '데모 주문 접수', exact: true })).toBeDisabled();
  await expect(page.getByRole('dialog')).toContainText('신규 주문 정지');
});

test('trade shows reserved sells and preserves the code when moving to paper without broker POST', async ({ page }) => {
  const state = snapshot(); state.orders = [{ id: 'sell', requestId: 'sell', code: '005930', side: 'sell', qty: 7, price: 70000, status: 'pending', createdAt: new Date().toISOString(), source: 'manual', fee: 0 }];
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  const posts: string[] = []; page.on('request', r => { if (r.method() === 'POST') posts.push(r.url()); });
  await page.goto('/trade?mode=demo&code=005930');
  await expect(page.getByRole('group', { name: '매도 가능 수량' }).locator('strong')).toHaveText('23주');
  await page.getByLabel('트레이딩 종목').selectOption('000660');
  const link = page.getByRole('link', { name: '선택 종목 KIS 모의 매매' });
  await expect(link).toHaveAttribute('href', '/paper?code=000660');
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await link.click(); await expect(page).toHaveURL(/\/paper\?code=000660/);
  expect(posts).toEqual([]);
});

test('lost DEMO response blocks new requests across reload and reconciles by request ID', async ({ page }) => {
  const state = snapshot(); let body: any; let posts = 0;
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.route('**/api/orders', route => { body = route.request().postDataJSON(); posts++; return route.abort(); });
  await page.goto('/trade?mode=demo'); await page.getByRole('button', { name: '매수 주문 확인' }).click();
  await page.getByRole('button', { name: '데모 주문 접수', exact: true }).evaluate((b: HTMLButtonElement) => { b.click(); b.click(); });
  await expect(page.getByText('DEMO 주문 응답 미확인', { exact: true })).toBeVisible();
  expect(posts).toBe(1);
  await expect(page.getByRole('button', { name: '매수 주문 확인' })).toHaveAccessibleDescription(/미확인 DEMO 요청/);
  await page.reload(); await expect(page.getByRole('button', { name: '매수 주문 확인' })).toBeDisabled();
  state.orders = [{ ...body, id: 'accepted', status: 'pending', source: 'manual', createdAt: new Date().toISOString(), fee: 0 }]; state.revision++;
  await page.getByRole('button', { name: 'DEMO 주문 대조' }).click();
  await expect(page.getByText('접수 · 미체결', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '매수 주문 확인' })).toBeEnabled();
  expect(posts).toBe(1);
});

test('definitive rejection keeps editable inputs and a lost response retries only the original DEMO request', async ({ page }) => {
  await page.clock.install(); const state = snapshot(); const bodies: unknown[] = []; let mode = 'reject';
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.route('**/api/orders', route => {
    const body = route.request().postDataJSON(); bodies.push(body);
    if (mode === 'reject') return route.fulfill({ status: 400, json: { error: '매도 가능한 보유 수량이 부족합니다.' } });
    if (mode === 'lost') return route.abort();
    return route.fulfill({ json: { order: { ...body, status: 'pending' } } });
  });
  await page.goto('/trade?mode=demo'); await page.getByLabel('주문 가격 (원)').fill('70000');
  await page.getByRole('button', { name: '매수 주문 확인' }).click(); await page.getByRole('button', { name: '데모 주문 접수', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('보유 수량이 부족');
  await expect(page.getByRole('button', { name: '매수 주문 확인' })).toBeEnabled();
  await expect(page.getByLabel('주문 가격 (원)')).toHaveValue('70000');
  mode = 'lost';
  await page.getByRole('button', { name: '매수 주문 확인' }).click(); await page.getByRole('button', { name: '데모 주문 접수', exact: true }).click();
  await expect(page.getByText('DEMO 주문 응답 미확인', { exact: true })).toBeVisible();
  await page.getByLabel('주문 가격 (원)').fill('80000'); mode = 'success';
  await expect(page.getByRole('button', { name: '같은 DEMO 요청 재시도' })).toBeDisabled();
  await page.getByRole('button', { name: '재시도 시세 확인' }).click();
  await expect(page.getByRole('button', { name: '같은 DEMO 요청 재시도' })).toBeEnabled();
  state.instruments[0].price += 1000; state.revision++;
  const polled = page.waitForResponse('**/api/state'); await page.clock.fastForward(3500); await polled;
  await expect(page.getByRole('button', { name: '같은 DEMO 요청 재시도' })).toBeDisabled();
  await page.getByRole('button', { name: '재시도 시세 확인' }).click();
  await page.getByRole('button', { name: '같은 DEMO 요청 재시도' }).click();
  await expect(page.getByText('접수 · 미체결', { exact: true })).toBeVisible();
  expect(bodies).toHaveLength(3); expect(bodies[2]).toEqual(bodies[1]);
});

test('connection loss blocks confirmation until fresh state and edited price is reviewed again', async ({ page }) => {
  await page.clock.install(); const state = snapshot(); let fail = false;
  await page.route('**/api/state', route => fail ? route.fulfill({ status: 503, json: {} }) : route.fulfill({ json: state }));
  await page.goto('/trade?mode=demo'); await page.getByRole('button', { name: '매수 주문 확인' }).click();
  fail = true; const polled = page.waitForResponse('**/api/state'); await page.clock.fastForward(3500); await polled;
  await expect(page.getByRole('button', { name: '데모 주문 접수', exact: true })).toBeDisabled();
  await expect(page.getByRole('dialog')).toContainText('최신 로컬 상태 확인');
  await page.getByRole('button', { name: '돌아가기', exact: true }).click();
  state.status.observedAt = state.status.lastSuccessAt = new Date(Date.parse(state.status.observedAt!) + 7000).toISOString();
  fail = false; const fresh = page.waitForResponse('**/api/state'); await page.clock.fastForward(3500); await fresh;
  await page.getByLabel('주문 가격 (원)').fill('65000'); await page.getByLabel('주문 수량 (주)').fill('2');
  await page.getByRole('button', { name: '매수 주문 확인' }).click();
  await expect(page.getByRole('dialog')).toContainText('2주 × 65,000원');
});


test('freshness expiry between render and submit is a definitive local refusal without a pending request', async ({ page }) => {
  const state = snapshot(); await page.clock.install({ time: new Date(state.status.observedAt!) });
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  let posts = 0; page.on('request', r => { if (r.method() === 'POST') posts++; });
  await page.goto('/trade?mode=demo'); await page.getByRole('button', { name: '매수 주문 확인' }).click();
  await page.evaluate(elapsed => {
    const tick = performance.now.bind(performance);
    Object.defineProperty(performance, 'now', { value: () => tick() + elapsed });
  }, state.status.staleAfterMs);
  await page.getByRole('button', { name: '데모 주문 접수', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('최신 로컬 상태');
  await expect(page.getByText('DEMO 주문 응답 미확인', { exact: true })).toHaveCount(0);
  expect(await page.evaluate(() => sessionStorage.getItem('demo-order-pending'))).toBeNull(); expect(posts).toBe(0);
});

test('a locally blocked retry retains the original unknown request across reload', async ({ page }) => {
  const state = snapshot(); await page.clock.install({ time: new Date(state.status.observedAt!) });
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  let posts = 0; await page.route('**/api/orders', route => { posts++; return route.abort(); });
  await page.goto('/trade?mode=demo'); await page.getByRole('button', { name: '매수 주문 확인' }).click();
  await page.getByRole('button', { name: '데모 주문 접수', exact: true }).click();
  await expect(page.getByText('DEMO 주문 응답 미확인', { exact: true })).toBeVisible();
  const pending = await page.evaluate(() => sessionStorage.getItem('demo-order-pending'));
  await page.getByRole('button', { name: '재시도 시세 확인' }).click();
  await page.evaluate(elapsed => {
    const tick = performance.now.bind(performance);
    Object.defineProperty(performance, 'now', { value: () => tick() + elapsed });
  }, state.status.staleAfterMs);
  await page.getByRole('button', { name: '같은 DEMO 요청 재시도' }).click();
  await expect(page.getByRole('alert')).toContainText('최신 로컬 상태');
  await expect(page.getByText('DEMO 주문 응답 미확인', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => sessionStorage.getItem('demo-order-pending'))).toBe(pending);
  await page.reload(); await expect(page.getByRole('button', { name: '매수 주문 확인' })).toBeDisabled(); expect(posts).toBe(1);
});

test('unknown instrument and empty snapshot never silently select Samsung', async ({ page }) => {
  const state = snapshot();
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.goto('/trade?mode=demo&code=999999');
  await expect(page.getByText('지원하지 않는 DEMO 종목입니다')).toBeVisible();
  await expect(page.getByRole('button', { name: '매수 주문 확인' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: '선택 종목 KIS 모의 매매' })).toHaveAttribute('href', '/paper?code=999999');
  state.instruments = []; state.revision++;
  await page.reload();
  await expect(page.getByText('DEMO 종목이 없습니다')).toBeVisible();
});

test('initial state failure does not present fixture cash or order inputs', async ({ page }) => {
  await page.route('**/api/state', route => route.fulfill({ status: 503, json: {} }));
  await page.goto('/trade?mode=demo');
  await expect(page.getByText('DEMO 상태를 확인하지 못했습니다')).toBeVisible();
  await expect(page.getByLabel('주문 가격 (원)')).toHaveCount(0);
});

for (const failure of ['corrupt', 'read', 'write', 'remove']) {
  test(`pending storage ${failure} failure blocks new orders without losing the page`, async ({ page }) => {
    const state = snapshot(); let posts = 0; const errors: string[] = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.route('**/api/state', route => route.fulfill({ json: state }));
    await page.route('**/api/orders', route => { posts++; return route.fulfill({ json: { order: { status: 'pending' } } }); });
    await page.addInitScript(mode => {
      if (mode === 'corrupt') sessionStorage.setItem('demo-order-pending', '{broken');
      const method = mode === 'read' ? 'getItem' : mode === 'write' ? 'setItem' : mode === 'remove' ? 'removeItem' : null;
      if (method) {
        const original = Storage.prototype[method];
        Object.defineProperty(Storage.prototype, method, { value: function (this: Storage, key: string, ...args: string[]) {
          if (key === 'demo-order-pending') throw new DOMException('storage unavailable', 'SecurityError');
          return Reflect.apply(original, this, [key, ...args]);
        } });
      }
    }, failure);
    await page.goto('/trade?mode=demo');
    if (failure === 'write' || failure === 'remove') {
      await page.getByRole('button', { name: '매수 주문 확인' }).click();
      await page.getByRole('button', { name: '데모 주문 접수', exact: true }).click();
    }
    await expect(page.getByRole('alert').filter({ hasText: '요청 보존 저장소' })).toBeVisible();
    await expect(page.getByRole('button', { name: '매수 주문 확인' })).toBeDisabled();
    await expect(page.getByRole('button', { name: '매수 주문 확인' })).toHaveAccessibleDescription(/요청 보존 저장소/);
    expect(posts).toBe(failure === 'remove' ? 1 : 0); expect(errors).toEqual([]);
    if (failure === 'remove') {
      await expect(page.getByText('DEMO 요청 보존 확인 필요', { exact: true })).toBeVisible();
      await expect(page.getByText('저장소 문제를 해결하기 전에는 같은 요청 재시도도 차단합니다.', { exact: false })).toBeVisible();
      expect(await page.evaluate(() => sessionStorage.getItem('demo-order-pending'))).not.toBeNull();
      await page.reload();
      await expect(page.getByText('DEMO 주문 응답 미확인', { exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: '매수 주문 확인' })).toBeDisabled();
      expect(posts).toBe(1);
    }
  });
}

test('order limits, fee-inclusive cash and reserved sells are explained before confirmation', async ({ page }) => {
  const state = snapshot(); state.startingEquity -= state.cash - 70000; state.cash = 70000;
  state.orders = [{ id: 'reserved', requestId: 'reserved', code: '005930', side: 'sell', qty: 29, price: 70000, status: 'pending', source: 'manual', fee: 0, createdAt: new Date().toISOString() }];
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.goto('/trade?mode=demo');
  await page.getByLabel('주문 가격 (원)').fill('70000');
  await expect(page.getByRole('status').filter({ hasText: '수수료를 포함한 주문 금액이 예약 제외 현금을 초과합니다' })).toBeVisible();
  await expect(page.getByRole('button', { name: '매수 주문 확인' })).toBeDisabled();
  await page.getByLabel('주문 수량 (주)').fill('100');
  await expect(page.getByRole('status').filter({ hasText: '1회 주문 한도를 초과합니다.' })).toBeVisible();
  await page.getByRole('button', { name: '매도', exact: true }).click();
  await page.getByLabel('주문 수량 (주)').fill('2');
  await expect(page.getByRole('status').filter({ hasText: '예약 제외 매도 가능 수량을 초과합니다.' })).toBeVisible();
  await page.getByLabel('주문 수량 (주)').fill('1');
  await expect(page.getByRole('button', { name: '매도 주문 확인' })).toBeEnabled();
  await expect(page.getByRole('button', { name: '매도', exact: true })).toHaveAttribute('aria-pressed', 'true');
});

test('limits refreshed while dialog is open block submission', async ({ page }) => {
  await page.clock.install(); const state = snapshot(); let posts = 0;
  page.on('request', r => { if (r.method() === 'POST') posts++; });
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.goto('/trade?mode=demo'); await page.getByRole('button', { name: '매수 주문 확인' }).click();
  state.risk.maxOrder = 10000; state.revision++;
  const polled = page.waitForResponse('**/api/state'); await page.clock.fastForward(3500); await polled;
  await expect(page.getByRole('dialog')).toContainText('1회 주문 한도를 초과합니다.');
  await expect(page.getByRole('button', { name: '데모 주문 접수', exact: true })).toBeDisabled();
  expect(posts).toBe(0);
});

for (const width of [320, 390, 768, 1440]) {
  test(`trade controls and confirmation fit a ${width}px viewport`, async ({ page }) => {
    const state = snapshot();
    await page.route('**/api/state', route => route.fulfill({ json: state }));
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/trade?mode=demo');
    await page.getByLabel('트레이딩 종목').selectOption('229200');
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await expect(page.getByRole('button', { name: '60봉', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await page.getByRole('button', { name: '매수 주문 확인' }).click();
    const bounds = await page.getByRole('dialog').boundingBox();
    expect(bounds!.x).toBeGreaterThanOrEqual(0);
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
    await page.getByRole('button', { name: '돌아가기', exact: true }).click();
    await expect(page.getByRole('dialog')).not.toBeVisible();
  });
}

for (const limit of ['position', 'loss']) {
  test(`trade explains the ${limit} risk limit before submission`, async ({ page }) => {
    const state = snapshot();
    if (limit === 'position') state.risk.maxPosition = 10000;
    else state.startingEquity += state.risk.dailyLoss;
    await page.route('**/api/state', route => route.fulfill({ json: state }));
    await page.goto('/trade?mode=demo');
    await expect(page.getByRole('status').filter({ hasText: limit === 'position' ? '종목별 최대 투자금을 초과합니다.' : '손실 한도를 초과했습니다.' })).toBeVisible();
    await expect(page.getByRole('button', { name: '매수 주문 확인' })).toBeDisabled();
  });
}

test('mobile DEMO review returns focus and opens the accepted order in its own ledger', async ({ page }) => {
  const state = snapshot();
  const posts: string[] = [];
  page.on('request', r => { if (r.method() === 'POST') posts.push(new URL(r.url()).pathname); });
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.route('**/api/orders', route => {
    const order = { ...route.request().postDataJSON(), id: 'fixture', status: 'pending', createdAt: state.startedAt, source: 'manual', fee: 0 };
    state.orders.unshift(order); state.revision++;
    return route.fulfill({ json: { order } });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/trade?mode=demo&code=000660');
  const price = page.getByLabel('주문 가격 (원)');
  await expect(price).toBeInViewport();
  await price.fill('65000'); await page.keyboard.press('Tab');
  const quantity = page.getByLabel('주문 수량 (주)'); await expect(quantity).toBeFocused();
  await quantity.fill('2');
  const review = page.getByRole('button', { name: '매수 주문 확인' });
  await review.press('Enter'); await expect(page.getByRole('dialog')).toContainText('2주 × 65,000원');
  await page.keyboard.press('Escape'); await expect(review).toBeFocused(); expect(posts).toEqual([]);
  await review.press('Enter'); await page.getByRole('button', { name: '데모 주문 접수', exact: true }).press('Enter');
  await expect(page.getByText('접수 · 미체결', { exact: true })).toBeVisible();
  await page.getByRole('link', { name: 'DEMO 주문 원장' }).press('Enter');
  await expect(page).toHaveURL(/\/orders\?view=demo$/);
  const row = page.getByRole('row').filter({ hasText: 'SK하이닉스' });
  await expect(row).toContainText('65,000'); await expect(row).toContainText('접수 · 미체결');
  expect(posts).toEqual(['/api/orders']);
});


test('DEMO chart labels only the available samples and shows an empty chart state', async ({ page }) => {
  const state = snapshot();
  state.instruments[0].history = [65000, 65100, 65200];
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.goto('/trade?mode=demo');
  await page.getByRole('button', { name: '120봉' }).click();
  await expect(page.getByRole('img', { name: '삼성전자 합성 3봉 종가' })).toBeVisible();
  state.instruments[0].history = []; state.revision++;
  await page.reload();
  await expect(page.getByText('합성 종가 표본이 부족합니다')).toBeVisible();
  await expect(page.getByRole('img', { name: /합성 .*봉 종가/ })).toHaveCount(0);
});

test('DEMO price quick adjust and max orderable quantity reflect fee, limits, and sellable shares', async ({ page }) => {
  const state = snapshot();
  state.startingEquity -= state.cash - 145600;
  state.cash = 145600;
  state.orders = [{
    id: 'sell-r', requestId: 'sell-r', code: '005930', side: 'sell', qty: 24, price: 72800,
    status: 'pending', createdAt: new Date().toISOString(), source: 'manual', fee: 0,
  }];
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.goto('/trade?mode=demo&code=005930');

  const priceInput = page.getByLabel('주문 가격 (원)');
  const qtyInput = page.getByLabel('주문 수량 (주)');
  const adjust = page.getByRole('group', { name: '주문 가격 빠른 조정' });
  await expect(priceInput).toHaveValue('72800');
  await adjust.getByRole('button', { name: '-1%', exact: true }).click();
  await expect(priceInput).toHaveValue(String(Math.round(72800 * 0.99)));
  await adjust.getByRole('button', { name: '현재가 적용', exact: true }).click();
  await expect(priceInput).toHaveValue('72800');
  await adjust.getByRole('button', { name: '+1%', exact: true }).click();
  await expect(priceInput).toHaveValue(String(Math.round(72800 * 1.01)));
  await adjust.getByRole('button', { name: '현재가 적용', exact: true }).click();

  // 2주×72,800=145,600원은 수수료 22원 포함 시 현금 145,600원 초과 -> 최대 가능 1주
  const maxBuy = page.getByRole('button', { name: '최대 가능 (1주)', exact: true });
  await expect(maxBuy).toBeEnabled();
  await maxBuy.click();
  await expect(qtyInput).toHaveValue('1');
  await expect(page.getByRole('button', { name: '매수 주문 확인' })).toBeEnabled();

  // 매도 전환: 보유 30주 - 예약 매도 24주 = 6주 (6×72,800 <= 1회 한도 1,000,000원)
  await page.getByRole('button', { name: '매도', exact: true }).click();
  const maxSell = page.getByRole('button', { name: '최대 가능 (6주)', exact: true });
  await expect(maxSell).toBeEnabled();
  await maxSell.click();
  await expect(qtyInput).toHaveValue('6');
  await expect(page.getByRole('button', { name: '매도 주문 확인' })).toBeEnabled();
});

test('DEMO order impact simulation, chart range stats, holding/pending summary, and tick playback work', async ({ page }) => {
  const state = snapshot();
  state.startingEquity += 100_000;
  state.positions[0].average = 70200.25;
  state.orders = [
    { id: 'p-b', requestId: 'p-b', code: '005930', side: 'buy', qty: 2, price: 70000, status: 'pending', createdAt: new Date().toISOString(), source: 'manual', fee: 0 },
    { id: 'p-s', requestId: 'p-s', code: '005930', side: 'sell', qty: 3, price: 75000, status: 'pending', createdAt: new Date().toISOString(), source: 'manual', fee: 0 },
  ];
  let tickCalls = 0;
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.route('**/api/tick', route => {
    tickCalls++;
    state.tick += 1;
    state.revision += 1;
    return route.fulfill({ json: { state } });
  });
  await page.goto('/trade?mode=demo&code=005930');

  const impact = page.getByLabel('DEMO 주문 영향 및 한도 진단');
  await page.getByLabel('주문 수량 (주)').fill('2');
  // 매수 2주: 보유 30×72,800(2,184,000) + 미체결매수 140,000 + 신규 145,600 = 2,469,600원 (62%)
  await expect(impact).toContainText('30주 → 32주');
  await expect(impact).toContainText('체결 후 예상 평균 매입가');
  await expect(impact).toContainText('2,469,600원 / 4,000,000원 (62%)');
  await expect(impact).toContainText('일일 손실 한도 여유액');
  await expect(impact).toContainText('200,000원 / 300,000원');

  // 매도 전환: 부분 매도 10주 -> 남는 보유 20×72,800(1,456,000) + 미체결매수 140,000 = 1,596,000원 (40%)
  // 2주 매도 예상 실현손익: (72,800 - 70,200.25)×2 - 수수료 22 - 거래세 291(0.20% 절사) = +4,886.5 -> +4,887원
  await page.getByRole('button', { name: '매도', exact: true }).click();
  await expect(impact).toContainText('예상 실현손익 (수수료·세금 반영)');
  await expect(impact).toContainText('+4,887원');
  await page.getByLabel('주문 수량 (주)').fill('10');
  await expect(impact).toContainText('1,596,000원 / 4,000,000원 (40%)');
  // 전량 매도 30주 -> 남는 보유 0 + 미체결매수 140,000 = 140,000원 (4%)
  await page.getByLabel('주문 수량 (주)').fill('30');
  await expect(impact).toContainText('140,000원 / 4,000,000원 (4%)');

  const chartStats = page.getByLabel('합성 차트 구간 통계');
  await expect(chartStats).toContainText('구간 최고가');
  await expect(chartStats).toContainText('구간 최저가');
  await expect(chartStats).toContainText('구간 등락률');
  await expect(chartStats).toContainText('구간 평균가');

  const posSummary = page.getByLabel('선택 종목 DEMO 보유 및 미체결 현황');
  await expect(posSummary).toContainText('30주');
  await expect(posSummary).toContainText('70,200.25원');
  await expect(posSummary).toContainText('매수 대기 1건 · 매도 대기 1건');
  await posSummary.getByRole('button', { name: '다음 데모 봉 재생', exact: true }).click();
  await expect.poll(() => tickCalls).toBe(1);
});

test('DEMO trade with help open fits 320-1440px and preserves 390x844 input viewport and Tab order', async ({ page }) => {
  const state = snapshot();
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/trade?mode=demo&code=000660');
  const priceInput = page.getByLabel('주문 가격 (원)');
  await expect(priceInput).toBeInViewport({ ratio: 1 });
  await priceInput.focus();
  await page.keyboard.press('Tab');
  await expect(page.getByLabel('주문 수량 (주)')).toBeFocused();

  await page.getByRole('button', { name: '사용방법 도움말', exact: true }).click();
  for (const width of [320, 390, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `demo-${width}`).toBe(true);
  }
});

test('DEMO ratio buttons, settlement net amount, high-risk guard ack, inline pending cancel/reload, and quick sell switch work', async ({ page }) => {
  const state = snapshot();
  state.orders = [
    { id: 'ord-pending-1', requestId: 'req-1', code: '005930', side: 'buy', qty: 2, price: 71000, status: 'pending', createdAt: new Date().toISOString(), source: 'manual', fee: 0 },
    { id: 'ord-pending-2', requestId: 'req-2', code: '005930', side: 'sell', qty: 3, price: 76000, status: 'pending', createdAt: new Date().toISOString(), source: 'manual', fee: 0 },
  ];
  const cancelledIds: string[] = [];
  const revisedPayloads: { id: string; qty: number; price: number; expectedRevisedAt?: string }[] = [];
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.route('**/api/orders/cancel', route => {
    const { id } = route.request().postDataJSON();
    cancelledIds.push(id);
    const target = state.orders.find(o => o.id === id);
    if (target) target.status = 'cancelled';
    state.revision++;
    return route.fulfill({ json: { message: '미체결 주문을 취소했습니다.' } });
  });
  await page.route('**/api/orders/revise', route => {
    const body = route.request().postDataJSON() as { id: string; qty: number; price: number; expectedRevisedAt?: string };
    revisedPayloads.push(body);
    const target = state.orders.find(o => o.id === body.id);
    if (target) {
      target.price = body.price;
      target.qty = body.qty;
      target.revisedAt = '2026-11-30T02:00:00.000Z';
    }
    state.revision++;
    return route.fulfill({ json: { order: target, message: '미체결 데모 주문을 정정했습니다.' } });
  });
  await page.route('**/api/orders', route => {
    const body = route.request().postDataJSON();
    const order = { ...body, id: 'ord-new', status: 'pending', createdAt: new Date().toISOString(), source: 'manual', fee: 0 };
    state.orders.unshift(order);
    state.revision++;
    return route.fulfill({ json: { order } });
  });

  await page.goto('/trade?mode=demo&code=005930');

  // 1) 비중 버튼(50%) 및 정산 금액 확인 (최대 가능 13주 -> 50% = 6주)
  const ratioGroup = page.getByRole('group', { name: '주문 수량 비중 빠른 선택' });
  await ratioGroup.getByRole('button', { name: /50%/ }).click();
  await expect(page.getByLabel('주문 수량 (주)')).toHaveValue('6');
  await expect(page.locator('.trade-settlement-row')).toContainText('예상 총 필요금액 (수수료 포함)');

  // 2) 고위험 가드 (현재가 72,800 대비 +15% = 84,000원, 10주 = 840,000원 -> 한도의 84%) -> 모달 체크박스 확인 전 비활성화
  await page.getByLabel('주문 가격 (원)').fill('84000');
  await page.getByLabel('주문 수량 (주)').fill('10');
  const guardRegion = page.getByRole('region', { name: '주문 전 위험 경고' });
  await expect(guardRegion).toContainText('높은 매수 지정가');
  await expect(guardRegion).toContainText('고액 주문');
  await page.getByRole('button', { name: '매수 주문 확인' }).click();
  const submitBtn = page.getByRole('button', { name: '데모 주문 접수', exact: true });
  await expect(submitBtn).toBeDisabled();
  await page.getByRole('dialog').getByRole('checkbox').check();
  await expect(submitBtn).toBeEnabled();
  await page.getByRole('button', { name: '돌아가기', exact: true }).click();

  // 3) 인라인 미체결 빠른 취소 및 인라인 원자적 정정
  const pendingSection = page.getByRole('region', { name: '선택 종목 DEMO 미체결 빠른 관리' });
  await expect(pendingSection).toContainText('2주 × 71,000원');
  await expect(pendingSection).toContainText('3주 × 76,000원');
  await pendingSection.getByRole('button', { name: '주문 취소', exact: true }).first().click();
  await expect.poll(() => cancelledIds).toEqual(['ord-pending-1']);

  await pendingSection.getByRole('button', { name: '정정', exact: true }).first().click();
  const reviseForm = pendingSection.getByRole('form', { name: '미체결 주문 인라인 정정' });
  await expect(reviseForm).toBeVisible();
  await reviseForm.getByLabel('정정 가격 (원)').fill('77000');
  await reviseForm.getByLabel('정정 수량 (주)').fill('4');
  await reviseForm.getByRole('button', { name: '정정 확인', exact: true }).click();
  await expect.poll(() => revisedPayloads.length).toBe(1);
  expect(revisedPayloads[0]).toMatchObject({ id: 'ord-pending-2', price: 77000, qty: 4 });
  await expect(pendingSection).toContainText('4주 × 77,000원');
  await expect(pendingSection).toContainText('정정됨');

  // 4) 보유 종목 빠른 매도 전환 (SK하이닉스 5주 보유 -> 매도 탭 & 수량 5주 자동 세팅)
  const holdingsSection = page.getByRole('region', { name: 'DEMO 보유 종목 빠른 전환' });
  await holdingsSection.locator('li', { hasText: 'SK하이닉스' }).getByRole('button', { name: '매도 전환', exact: true }).click();
  await expect(page).toHaveURL(/code=000660/);
  await expect(page).toHaveURL(/mode=demo/);
  await expect(page.getByRole('button', { name: '매도', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByLabel('주문 수량 (주)')).toHaveValue('5');
});

test('DEMO contextual validation guide shows cause and solution and inline tooltips respect compact-help toggle', async ({ page }) => {
  const state = snapshot();
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.goto('/trade?mode=demo&code=005930');

  // 1) 인라인 툴팁 확인
  const feeTip = page.getByRole('button', { name: '예상 수수료 도움말', exact: true });
  await feeTip.click();
  await expect(page.getByRole('tooltip')).toContainText('0.015%');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('tooltip')).toHaveCount(0);

  // 2) 입력 검증 실패 시 원인 + 해결 방법 표시
  await page.getByLabel('주문 수량 (주)').fill('100');
  const guide = page.getByLabel('입력 검증 원인 및 해결 안내');
  await expect(guide).toContainText('원인');
  await expect(guide).toContainText('1회 주문 한도를 초과');
  await expect(guide).toContainText('해결');
  await expect(guide.getByRole('link', { name: '한도 설정 확인 ↗' })).toHaveAttribute('href', '/risk');

  // 3) 힌트 간소화 토글 ON 시 인라인 툴팁 숨김, 핵심 검증 원인은 유지
  await page.getByRole('button', { name: /힌트 간소화/ }).click();
  await expect(feeTip).toHaveCount(0);
  await expect(guide).toBeVisible();
});

test('DEMO keyboard shortcuts switch side/range/help, block while typing in inputs, and keep tabular-nums & side visual cues', async ({ page }) => {
  const state = snapshot();
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.goto('/trade?mode=demo&code=005930');

  const ticket = page.locator('.demo-ticket');
  await expect(ticket).toHaveAttribute('data-side', 'buy');
  const tabular = await page.locator('.demo-ticket .order-total strong').evaluate(el => getComputedStyle(el).fontVariantNumeric);
  expect(tabular).toContain('tabular-nums');

  // 입력창 포커스 중에는 단축키(s, 1, ?)가 오동작하지 않아야 함
  const qtyInput = page.getByLabel('주문 수량 (주)');
  await qtyInput.focus();
  await page.keyboard.press('s');
  await page.keyboard.press('?');
  await expect(ticket).toHaveAttribute('data-side', 'buy');
  await expect(page.getByRole('region', { name: '트레이딩 사용방법 도움말' })).toHaveCount(0);

  // 입력창 밖에서는 단축키가 즉시 동작
  await page.locator('main h1').click();
  await page.keyboard.press('s');
  await expect(ticket).toHaveAttribute('data-side', 'sell');
  await expect(page.getByRole('button', { name: '매도', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('b');
  await expect(ticket).toHaveAttribute('data-side', 'buy');
  await page.keyboard.press('1');
  await expect(page.getByRole('button', { name: '30봉', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('3');
  await expect(page.getByRole('button', { name: '120봉', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('?');
  await expect(page.getByRole('region', { name: '트레이딩 사용방법 도움말' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('region', { name: '트레이딩 사용방법 도움말' })).toHaveCount(0);
});

test('DEMO audit fixes: 2026 0.20% reference tax, cancel-specific error guide, Korean IME shortcut, and accurate guard text', async ({ page }) => {
  const state = snapshot();
  state.orders = [
    { id: 'ord-filled-race', requestId: 'req-race', code: '005930', side: 'buy', qty: 2, price: 72000, status: 'pending', createdAt: new Date().toISOString(), source: 'manual', fee: 0 },
  ];
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.route('**/api/orders/cancel', route =>
    route.fulfill({ status: 400, json: { error: '미체결 주문만 취소할 수 있습니다.' } }),
  );
  await page.goto('/trade?mode=demo&code=005930');

  // m5: 고괴리 가드 문구가 DEMO 다음 봉 시세 기준 체결 동작을 정확히 안내
  await page.getByLabel('주문 가격 (원)').fill('84000');
  await expect(page.getByRole('region', { name: '주문 전 위험 경고' })).toContainText('큰 가격 괴리 오입력 가능성');
  await page.getByRole('button', { name: '현재가 적용', exact: true }).click();

  // m3: 한글 IME KeyS로 매도 전환 + M1: 2026년 0.20% 참고 세율 표기 (10주×72,800 = 728,000 × 0.002 = 1,456원)
  await page.locator('main h1').click();
  await page.evaluate(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ㄴ', code: 'KeyS', bubbles: true }));
  });
  await expect(page.getByRole('button', { name: '매도', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await page.getByLabel('주문 수량 (주)').fill('10');
  await expect(page.locator('.trade-tax-ref')).toContainText('2026년 기준 0.20%');
  await expect(page.locator('.trade-tax-ref')).toContainText('1,456원');

  // m2: 미체결 취소 실패 시 일반 주문 미접수가 아닌 취소 전용 원인·해결 안내 표시
  const pendingSection = page.getByRole('region', { name: '선택 종목 DEMO 미체결 빠른 관리' });
  await pendingSection.getByRole('button', { name: '주문 취소', exact: true }).click();
  const errorGuide = page.getByLabel('주문 오류 원인 및 해결 안내');
  await expect(errorGuide).toContainText('이미 체결되었거나 취소');
  await expect(errorGuide).not.toContainText('주문이 접수되지 않았습니다');
  await expect(page.getByRole('note', { name: 'DEMO 단축키 빠른 힌트' })).toBeVisible();
});

test('P2 DEMO market order fills immediately, shows tax/market badges, and preserves LIMIT Tab flow', async ({ page }) => {
  const state = snapshot();
  const orderBodies: Record<string, unknown>[] = [];
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.route('**/api/orders', route => {
    const body = route.request().postDataJSON() as { code: string; side: 'buy' | 'sell'; qty: number; price: number; orderType?: 'LIMIT' | 'MARKET'; requestId: string };
    orderBodies.push(body);
    const inst = state.instruments.find(i => i.code === body.code)!;
    const fillPrice = inst.price;
    const amount = fillPrice * body.qty;
    const fee = Math.ceil((amount * 1.5) / 10_000);
    const tax = body.side === 'sell' && inst.market !== 'ETF' ? Math.floor(amount * 0.002) : 0;
    const filledOrder = {
      id: `mkt-${orderBodies.length}`,
      code: body.code,
      side: body.side,
      qty: body.qty,
      price: fillPrice,
      filledPrice: fillPrice,
      status: 'filled' as const,
      createdAt: new Date().toISOString(),
      filledAt: new Date().toISOString(),
      source: 'manual',
      fee,
      tax,
      orderType: 'MARKET' as const,
      requestId: body.requestId,
    };
    state.orders.unshift(filledOrder);
    state.revision++;
    return route.fulfill({ json: { order: filledOrder, message: '데모 시장가 주문을 현재 합성 시세로 즉시 체결했습니다.' } });
  });

  await page.goto('/trade?mode=demo&code=005930');
  const typeGroup = page.getByRole('group', { name: 'DEMO 주문 유형' });
  await expect(typeGroup.getByRole('button', { name: '지정가', exact: true })).toHaveAttribute('aria-pressed', 'true');

  // 시장가 전환 -> 가격 읽기 전용 + 즉시 체결 안내 + 가격 빠른 조정 비활성
  await typeGroup.getByRole('button', { name: '시장가', exact: true }).click();
  await expect(typeGroup.getByRole('button', { name: '시장가', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('note').filter({ hasText: '현재 합성 시세 기준 즉시 체결(지정가 미체결 대기 없음)' })).toBeVisible();
  const priceInput = page.getByLabel('주문 가격 (원)');
  await expect(priceInput).toHaveAttribute('readonly', '');
  await expect(page.getByRole('group', { name: '주문 가격 빠른 조정' }).getByRole('button', { name: '+1%', exact: true })).toBeDisabled();

  // 매도 시장가 2주 주문 -> POST /api/orders에 orderType: 'MARKET' 전달 & 즉시 체결 내역에 시장가·거래세 표시
  await page.getByRole('button', { name: '매도', exact: true }).click();
  await page.getByLabel('주문 수량 (주)').fill('2');
  await page.getByRole('button', { name: '매도 주문 확인' }).click();
  const dlg = page.getByRole('dialog');
  await expect(dlg).toContainText('시장가 · 2주');
  await expect(dlg).toContainText('거래세 291원');
  await dlg.getByRole('button', { name: '데모 시장가 즉시 체결', exact: true }).click();

  await expect.poll(() => orderBodies.length).toBe(1);
  expect(orderBodies[0]).toMatchObject({ code: '005930', side: 'sell', qty: 2, orderType: 'MARKET' });
  const filledSection = page.getByRole('region', { name: '선택 종목 최근 DEMO 체결 내역' });
  await expect(filledSection).toContainText('시장가');
  await expect(filledSection).toContainText('거래세 291원');

  // 지정가 복귀 시 가격 편집 및 키보드 Tab(가격 -> 수량) 흐름 복원
  await typeGroup.getByRole('button', { name: '지정가', exact: true }).click();
  await expect(priceInput).not.toHaveAttribute('readonly', '');
  await priceInput.focus();
  await page.keyboard.press('Tab');
  await expect(page.getByLabel('주문 수량 (주)')).toBeFocused();
});

test('P2 DEMO sell tax 0.20% vs ETF 0원 exemption is reflected in net settlement and expected realized PnL', async ({ page }) => {
  const state = snapshot();
  await page.route('**/api/state', route => route.fulfill({ json: state }));

  // 1) 코스피 삼성전자(005930, 평단 70,200) 매도: 10주 × 72,800 = 728,000, 수수료 110원, 거래세 1,456원
  //    실수령액 726,434원, 예상 실현손익 (72,800 - 70,200)×10 - 110 - 1,456 = +24,434원
  await page.goto('/trade?mode=demo&code=005930');
  await page.getByRole('button', { name: '매도', exact: true }).click();
  await page.getByLabel('주문 수량 (주)').fill('10');
  await expect(page.locator('.trade-tax-ref')).toContainText('국내주식 매도 거래세 (2026년 기준 0.20% · DEMO 정산 반영)');
  await expect(page.locator('.trade-tax-ref')).toContainText('1,456원');
  await expect(page.locator('.trade-settlement-row')).toContainText('726,434원');
  await expect(page.getByLabel('DEMO 주문 영향 및 한도 진단')).toContainText('+24,434원');

  // 2) ETF KODEX 200(069500, 평단 35,100) 매도: 10주 × 36,200 = 362,000, 수수료 55원, 거래세 0원
  //    실수령액 361,945원, 예상 실현손익 (36,200 - 35,100)×10 - 55 = +10,945원
  await page.getByLabel('트레이딩 종목').selectOption('069500');
  await page.getByLabel('주문 수량 (주)').fill('10');
  await expect(page.locator('.trade-tax-ref')).toContainText('ETF 매도 거래세 (면제 · 0원)');
  await expect(page.locator('.trade-tax-ref')).toContainText('0원');
  await expect(page.locator('.trade-settlement-row')).toContainText('361,945원');
  await expect(page.getByLabel('DEMO 주문 영향 및 한도 진단')).toContainText('+10,945원');
});

test('P2 DEMO inline atomic revise handles 200, 409 conflict/not-pending, 404, 400 validation, and 320-1440px fit', async ({ page }) => {
  const state = snapshot();
  state.orders = [
    {
      id: 'rev-1',
      requestId: 'req-rev-1',
      code: '005930',
      side: 'buy',
      qty: 2,
      price: 71_000,
      status: 'pending',
      createdAt: '2026-11-30T01:00:00.000Z',
      revisedAt: '2026-11-30T01:05:00.000Z',
      source: 'manual',
      fee: 0,
    },
  ];
  let mode: 'ok' | '400-same' | '400-limit' | '409-conflict' | '409-not-pending' | '404' = '400-same';
  const sentTokens: (string | undefined)[] = [];
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.route('**/api/orders/revise', route => {
    const body = route.request().postDataJSON() as { id: string; qty: number; price: number; expectedRevisedAt?: string };
    sentTokens.push(body.expectedRevisedAt);
    if (mode === '400-same') {
      return route.fulfill({ status: 400, json: { error: '기존 주문과 가격·수량이 동일합니다.', code: 'demo-order-invalid' } });
    }
    if (mode === '400-limit') {
      return route.fulfill({ status: 400, json: { error: '1회 주문 한도를 초과했습니다.', code: 'demo-order-invalid' } });
    }
    if (mode === '409-conflict') {
      state.orders[0].price = 71_500;
      state.orders[0].revisedAt = '2026-11-30T01:06:00.000Z';
      state.revision++;
      return route.fulfill({ status: 409, json: { error: '주문이 이미 변경되었습니다. 최신 상태를 확인한 뒤 다시 정정하세요.', code: 'demo-order-revision-conflict' } });
    }
    if (mode === '409-not-pending') {
      state.orders[0].status = 'filled';
      state.orders[0].filledPrice = 71_500;
      state.revision++;
      return route.fulfill({ status: 409, json: { error: '미체결 지정가 주문만 정정할 수 있습니다.', code: 'demo-order-not-pending' } });
    }
    if (mode === '404') {
      return route.fulfill({ status: 404, json: { error: '정정할 데모 주문을 찾지 못했습니다.', code: 'demo-order-not-found' } });
    }
    state.orders[0].price = body.price;
    state.orders[0].qty = body.qty;
    state.orders[0].revisedAt = '2026-11-30T01:07:00.000Z';
    state.revision++;
    return route.fulfill({ json: { order: state.orders[0], message: '미체결 데모 주문을 정정했습니다.' } });
  });

  await page.goto('/trade?mode=demo&code=005930');
  const pendingSection = page.getByRole('region', { name: '선택 종목 DEMO 미체결 빠른 관리' });

  // 인라인 정정 폼 열기 + 320~1440px 오버플로 0px 확인
  await pendingSection.getByRole('button', { name: '정정', exact: true }).click();
  const reviseForm = pendingSection.getByRole('form', { name: '미체결 주문 인라인 정정' });
  await expect(reviseForm).toBeVisible();
  for (const width of [320, 390, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `demo-revise-${width}`).toBe(true);
  }
  await page.setViewportSize({ width: 1440, height: 900 });

  // 1) 400 무변이 -> 인라인 폼 유지 + 원인/해결 안내 + expectedRevisedAt 전달 검증
  await reviseForm.getByRole('button', { name: '정정 확인', exact: true }).click();
  const reviseGuide = pendingSection.getByLabel('주문 정정 오류 원인 및 해결 안내');
  await expect(reviseGuide).toContainText('변경 사항이 없습니다');
  await expect(reviseForm).toBeVisible();
  expect(sentTokens[0]).toBe('2026-11-30T01:05:00.000Z');

  // 2) 400 1회 한도 초과 -> 원인/해결 + 위험관리 링크
  mode = '400-limit';
  await reviseForm.getByLabel('정정 수량 (주)').fill('50');
  await reviseForm.getByRole('button', { name: '정정 확인', exact: true }).click();
  await expect(reviseGuide).toContainText('1회 주문 한도');
  await expect(reviseGuide.getByRole('link', { name: '한도 설정 확인 ↗' })).toHaveAttribute('href', '/risk');

  // 3) 409 동시 정정 충돌 -> 폼 닫힘 + 최신 가격(71,500원) 자동 반영 + 충돌 안내
  mode = '409-conflict';
  await reviseForm.getByLabel('정정 수량 (주)').fill('3');
  await reviseForm.getByRole('button', { name: '정정 확인', exact: true }).click();
  await expect(reviseGuide).toContainText('동시 정정 충돌');
  await expect(reviseForm).toHaveCount(0);
  await expect(pendingSection).toContainText('2주 × 71,500원');

  // 4) 200 정상 정정 (최신 revisedAt 토큰 전달 확인)
  mode = 'ok';
  await pendingSection.getByRole('button', { name: '정정', exact: true }).click();
  await reviseForm.getByLabel('정정 가격 (원)').fill('72000');
  await reviseForm.getByLabel('정정 수량 (주)').fill('3');
  await reviseForm.getByRole('button', { name: '정정 확인', exact: true }).click();
  expect(sentTokens[3]).toBe('2026-11-30T01:06:00.000Z');
  await expect(pendingSection).toContainText('3주 × 72,000원');
  await expect(reviseForm).toHaveCount(0);

  // 5) 404 주문 미발견 안내
  mode = '404';
  await pendingSection.getByRole('button', { name: '정정', exact: true }).click();
  await reviseForm.getByLabel('정정 가격 (원)').fill('72100');
  await reviseForm.getByRole('button', { name: '정정 확인', exact: true }).click();
  await expect(reviseGuide).toContainText('찾을 수 없습니다');

  // 6) 409 이미 체결/취소됨 -> 폼 닫힘 + 최신 체결 상태 반영
  mode = '409-not-pending';
  await pendingSection.getByRole('button', { name: '정정', exact: true }).click();
  await reviseForm.getByLabel('정정 가격 (원)').fill('72200');
  await reviseForm.getByRole('button', { name: '정정 확인', exact: true }).click();
  await expect(reviseGuide).toContainText('이미 체결되었거나 취소');
  await expect(pendingSection).toContainText('대기 중인 DEMO 미체결 주문이 없습니다');
});

test('P2 audit M1: inline revise captures expectedRevisedAt at edit start, warns on background update, triggers 409 on stale submit, and reloads latest values', async ({ page }) => {
  await page.clock.install();
  const state = snapshot();
  state.orders = [
    {
      id: 'rev-stale-1',
      requestId: 'req-rev-stale-1',
      code: '005930',
      side: 'buy',
      qty: 2,
      price: 71_000,
      status: 'pending',
      createdAt: '2026-11-30T01:00:00.000Z',
      revisedAt: '2026-11-30T01:05:00.000Z',
      source: 'manual',
      fee: 0,
    },
  ];
  const sentPayloads: { id: string; price: number; qty: number; expectedRevisedAt?: string }[] = [];
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.route('**/api/orders/revise', route => {
    const body = route.request().postDataJSON() as { id: string; price: number; qty: number; expectedRevisedAt?: string };
    sentPayloads.push(body);
    const current = state.orders[0];
    const currentToken = current.revisedAt ?? current.createdAt;
    if (body.expectedRevisedAt !== undefined && body.expectedRevisedAt !== currentToken) {
      return route.fulfill({
        status: 409,
        json: { error: '주문이 이미 변경되었습니다. 최신 상태를 확인한 뒤 다시 정정하세요.', code: 'demo-order-revision-conflict' },
      });
    }
    current.price = body.price;
    current.qty = body.qty;
    current.revisedAt = '2026-11-30T01:10:00.000Z';
    state.revision++;
    return route.fulfill({ json: { order: current, message: '미체결 데모 주문을 정정했습니다.' } });
  });

  await page.goto('/trade?mode=demo&code=005930');
  const pendingSection = page.getByRole('region', { name: '선택 종목 DEMO 미체결 빠른 관리' });

  // 1) 정정 폼을 연 시점에 revisedAt='01:05:00' 고정 캡처
  await pendingSection.getByRole('button', { name: '정정', exact: true }).click();
  const reviseForm = pendingSection.getByRole('form', { name: '미체결 주문 인라인 정정' });
  await expect(reviseForm.getByLabel('정정 가격 (원)')).toHaveValue('71000');
  await expect(reviseForm.getByLabel('정정 수량 (주)')).toHaveValue('2');

  // 2) 백그라운드 3초 폴링으로 다른 경로에서 주문이 변경됨 (revisedAt='01:08:00', 5주 × 71,800원)
  state.orders[0].price = 71_800;
  state.orders[0].qty = 5;
  state.orders[0].revisedAt = '2026-11-30T01:08:00.000Z';
  state.revision++;
  let polled = page.waitForResponse('**/api/state');
  await page.clock.fastForward(3500);
  await polled;

  // 경고 및 '최신값으로 다시 불러오기' 버튼 노출 확인
  await expect(reviseForm).toContainText('다른 경로에서 주문이 변경되었습니다. 최신 조건으로 다시 열거나 제출 시 충돌(409)이 확인됩니다.');
  await expect(reviseForm.getByRole('button', { name: '최신값으로 다시 불러오기', exact: true })).toBeVisible();

  // 3) 다시 불러오지 않고 그대로 제출 시, 최신 토큰('01:08:00')이 아닌 편집 시작 시점의 기존 토큰('01:05:00')을 전송해 409 충돌 트리거
  await reviseForm.getByLabel('정정 가격 (원)').fill('71200');
  await reviseForm.getByRole('button', { name: '정정 확인', exact: true }).click();
  await expect.poll(() => sentPayloads.length).toBe(1);
  expect(sentPayloads[0].expectedRevisedAt).toBe('2026-11-30T01:05:00.000Z');
  await expect(pendingSection.getByLabel('주문 정정 오류 원인 및 해결 안내')).toContainText('동시 정정 충돌');
  await expect(reviseForm).toHaveCount(0);

  // 4) 다시 열어 외부 변경 후 '최신값으로 다시 불러오기' 클릭 -> 경고 해소 + 최신 입력값/토큰 재캡처 -> 200 성공
  await pendingSection.getByRole('button', { name: '정정', exact: true }).click();
  state.orders[0].price = 72_200;
  state.orders[0].qty = 4;
  state.orders[0].revisedAt = '2026-11-30T01:09:00.000Z';
  state.revision++;
  polled = page.waitForResponse('**/api/state');
  await page.clock.fastForward(3500);
  await polled;
  await expect(reviseForm).toContainText('다른 경로에서 주문이 변경되었습니다.');
  await reviseForm.getByRole('button', { name: '최신값으로 다시 불러오기', exact: true }).click();
  await expect(reviseForm).not.toContainText('다른 경로에서 주문이 변경되었습니다.');
  await expect(reviseForm.getByLabel('정정 가격 (원)')).toHaveValue('72200');
  await expect(reviseForm.getByLabel('정정 수량 (주)')).toHaveValue('4');

  await reviseForm.getByLabel('정정 가격 (원)').fill('72400');
  await reviseForm.getByRole('button', { name: '정정 확인', exact: true }).click();
  await expect.poll(() => sentPayloads.length).toBe(2);
  expect(sentPayloads[1].expectedRevisedAt).toBe('2026-11-30T01:09:00.000Z');
  await expect(pendingSection).toContainText('4주 × 72,400원');
});

test('P2 audit: DEMO MARKET order validates insufficient cash client-side and explains server-side cash shortage', async ({ page }) => {
  const state = snapshot();
  state.startingEquity -= state.cash - 72_800;
  state.cash = 72_800; // 1주 × 72,800 + 수수료 11원 = 72,811원 > 72,800원
  let rejectServerCash = false;
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.route('**/api/orders', route => {
    if (rejectServerCash) {
      return route.fulfill({ status: 400, json: { error: '체결 후 현금이 부족합니다.' } });
    }
    return route.fulfill({ json: { order: { ...route.request().postDataJSON(), id: 'ok', status: 'filled', filledPrice: 72_800, fee: 11 } } });
  });

  await page.goto('/trade?mode=demo&code=005930');
  await page.getByRole('group', { name: 'DEMO 주문 유형' }).getByRole('button', { name: '시장가', exact: true }).click();

  // 1) 클라이언트 사전 검증: 수수료 포함 현금 부족으로 차단
  await expect(page.getByRole('status').filter({ hasText: '수수료를 포함한 주문 금액이 예약 제외 현금을 초과합니다.' })).toBeVisible();
  await expect(page.getByRole('button', { name: '매수 주문 확인' })).toBeDisabled();

  // 2) 현금 확보 후 서버에서 시장가 '체결 후 현금이 부족합니다.' 거부 시 시장가 전용 원인·해결 안내 표시
  state.startingEquity += 20_000;
  state.cash = 92_800;
  state.revision++;
  rejectServerCash = true;
  await page.reload();
  await page.getByRole('group', { name: 'DEMO 주문 유형' }).getByRole('button', { name: '시장가', exact: true }).click();
  await page.getByRole('button', { name: '매수 주문 확인' }).click();
  await page.getByRole('button', { name: '데모 시장가 즉시 체결', exact: true }).click();
  const errorGuide = page.getByLabel('주문 오류 원인 및 해결 안내');
  await expect(errorGuide).toContainText('시장가 즉시 체결 금액과 수수료');
  await expect(errorGuide).toContainText('최대 가능 버튼');
});
