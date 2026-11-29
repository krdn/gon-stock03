import { test, expect, type Page } from '@playwright/test';
import { snapshot } from '../snapshot';

const order = { requestId: '11111111-1111-4111-8111-111111111111', code: '005930', side: 'buy', qty: 2, price: 70000, createdAt: '2026-11-16T01:00:00Z', tradeDate: '20261116', status: 'unknown', filled: 0, remaining: 2, message: '응답 불명' };
async function setup(page: Page) {
  await page.route('**/api/state', route => route.fulfill({ json: snapshot() }));
  await page.route('**/api/kis/ledger', route => route.fulfill({ json: { orders: [] } }));
  await page.route('**/api/kis/market', route => route.fulfill({ json: { quote: { code: '005930', price: 75000, change: 0, upper: 90000, lower: 50000, tickSize: 100, stopped: false, receivedAt: new Date().toISOString() }, bars: [] } }));
}
test('paper market refresh preserves edited limit price and quantity', async ({ page }) => {
  await setup(page); await page.goto('/paper?code=005930');
  await page.getByRole('button', { name: '시세·일봉 조회' }).click();
  await expect(page.getByLabel('지정가 (원)')).toHaveValue('75000');
  await page.getByLabel('지정가 (원)').fill('70000'); await page.getByLabel('수량 (주)').fill('2');
  await page.getByRole('button', { name: '시세·일봉 조회' }).click();
  await expect(page.getByRole('button', { name: 'KIS 모의 주문 확인', exact: true })).toBeEnabled();
  await expect(page.getByLabel('지정가 (원)')).toHaveValue('70000'); await expect(page.getByLabel('수량 (주)')).toHaveValue('2');
  await page.screenshot({ path: test.info().outputPath('desktop-input.png'), fullPage: true });
});
test('paper ambiguous transport preserves request and payload across close and reload', async ({ page }) => {
  await setup(page); const sent: unknown[] = [];
  await page.route('**/api/kis/order', async route => { sent.push(route.request().postDataJSON()); await route.abort(); });
  await page.goto('/paper'); await page.getByRole('button', { name: '시세·일봉 조회' }).click();
  await page.getByRole('button', { name: 'KIS 모의 주문 확인', exact: true }).click();
  await page.getByRole('button', { name: 'KIS 모의 주문 전송', exact: true }).click();
  await expect(page.getByText('전송 결과 미확인', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '돌아가기', exact: true }).click(); await page.reload();
  await expect(page.getByText('전송 결과 미확인', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'KIS 모의 주문 확인', exact: true })).toBeDisabled();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: '동일 요청 확인', exact: true }).click();
  await page.screenshot({ path: test.info().outputPath('mobile-confirmation.png'), fullPage: true });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.getByRole('button', { name: 'KIS 모의 주문 전송', exact: true }).click();
  await expect.poll(() => sent.length).toBe(2); expect(sent[1]).toEqual(sent[0]);
});
test('paper ledger identifies statuses and explicit recovery at mobile width', async ({ page }) => {
  await setup(page); await page.setViewportSize({ width: 390, height: 844 });
  const statuses = ['unknown', 'accepted', 'partial', 'filled', 'cancelled', 'rejected'] as const;
  await page.route('**/api/kis/ledger', route => route.fulfill({ json: { orders: statuses.map((status, i) => ({ ...order, requestId: i ? `stored-${i}` : order.requestId, status, filled: status === 'filled' ? 2 : status === 'partial' ? 1 : 0, remaining: status === 'filled' || status === 'cancelled' ? 0 : status === 'partial' ? 1 : 2, message: '' })) } }));
  const candidate = { brokerId: '1234', organization: '999', date: order.tradeDate, code: order.code, name: '삼성전자', side: 'buy', qty: 2, price: 70000, filled: 1, remaining: 1, cancelled: false };
  let inspections = 0, confirmations = 0;
  await page.route('**/api/kis/recovery/inspect', route => { inspections++; return route.fulfill({ json: { order, evidenceId: 'evidence-1', evidence: { observedAt: new Date().toISOString(), tradeDate: order.tradeDate }, candidates: [candidate] } }); });
  await page.route('**/api/kis/recovery/confirm', route => { confirmations++; expect(route.request().postDataJSON()).toEqual({ id: order.requestId, evidenceId: 'evidence-1', brokerId: '1234', organization: '999', confirmed: true }); return route.fulfill({ json: { order: { ...order, status: 'partial', brokerId: '1234', filled: 1, remaining: 1 } } }); });
  await page.goto('/paper?code=005930');
  const row = page.getByRole('row').filter({ hasText: order.requestId });
  const identifiers = row.locator('summary');
  await identifiers.focus();
  await page.keyboard.press('Space');
  await expect(page.getByText(order.requestId, { exact: true })).toBeVisible();
  const jump = page.getByRole('button', { name: '불명 주문 보기' });
  await jump.focus();
  await page.keyboard.press('Enter');
  const lookup = row.getByRole('button', { name: '불명 복구 조회' });
  await expect(lookup).toBeFocused();
  await expect(lookup).toBeInViewport({ ratio: 1 });
  await expect(page).toHaveURL(/paper\?code=005930$/);
  expect(inspections).toBe(0); expect(confirmations).toBe(0);
  await page.getByRole('button', { name: '불명 복구 조회', exact: true }).click();
  await expect(page.getByRole('heading', { name: '불명 주문 연결 확인' })).toBeFocused();
  await expect(page.getByText('1234', { exact: false }).last()).toBeVisible();
  await expect(page.getByRole('button', { name: '선택 주문 연결', exact: true })).toBeDisabled();
  await page.locator('.table-scroll').evaluateAll(elements => elements.forEach(element => { element.scrollLeft = 0; }));
  await page.screenshot({ path: test.info().outputPath('mobile-recovery.png'), fullPage: true });
  await page.getByLabel('KIS 앱의 주문번호·거래일·종목·방향·수량·가격을 확인했습니다').check();
  await page.getByRole('button', { name: '선택 주문 연결', exact: true }).click();
  await expect.poll(() => confirmations).toBe(1);
  await expect(page.getByRole('heading', { name: '이 앱에서 전송한 KIS 모의 주문' })).toBeFocused();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
test('paper late market response cannot overwrite another symbol or edited input', async ({ page }) => {
  await setup(page); let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/kis/market', async route => { await gate; await route.fulfill({ json: { quote: { code: '005930', price: 75000, change: 0, stopped: false, receivedAt: new Date().toISOString() }, bars: [] } }); });
  await page.goto('/paper'); const response = page.waitForResponse('**/api/kis/market');
  await page.getByRole('button', { name: '시세·일봉 조회' }).click();
  await page.getByLabel('KIS 종목코드').fill('000660'); await page.getByLabel('지정가 (원)').fill('123000'); release(); await response;
  await expect(page.getByRole('button', { name: '시세·일봉 조회' })).toBeEnabled();
  await expect(page.getByLabel('지정가 (원)')).toHaveValue('123000');
  await expect(page.getByLabel('대상 종목')).toHaveValue('먼저 종목 조회');
});
test('paper malformed ledger fails closed and recovery without unique evidence cannot confirm', async ({ page }) => {
  await setup(page); await page.route('**/api/kis/ledger', route => route.fulfill({ json: { orders: 'invalid' } }));
  await page.goto('/paper'); await expect(page.getByText('주문 원장 조회 실패', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'KIS 모의 주문 확인', exact: true })).toBeDisabled();
  await page.route('**/api/kis/ledger', route => route.fulfill({ json: { orders: [order] } }));
  await page.route('**/api/kis/recovery/inspect', route => route.fulfill({ json: { order, evidenceId: 'evidence-1', evidence: { observedAt: new Date().toISOString(), tradeDate: order.tradeDate }, candidates: [] } }));
  await page.reload(); await page.getByRole('button', { name: '불명 복구 조회', exact: true }).click();
  await expect(page.getByText('유일한 후보 없음 · 불명 유지', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '선택 주문 연결', exact: true })).toBeDisabled();
});
test('paper stored receipt resolves transport ambiguity without another order POST', async ({ page }) => {
  await setup(page); let posts = 0;
  await page.addInitScript(input => sessionStorage.setItem('kis-paper-pending', JSON.stringify(input)), { requestId: order.requestId, code: order.code, side: order.side, price: order.price, qty: order.qty });
  await page.route('**/api/kis/order', route => { posts++; return route.abort(); });
  await page.route('**/api/kis/ledger', route => route.fulfill({ json: { orders: [{ ...order, status: 'accepted', brokerId: '1234' }] } }));
  await page.goto('/paper'); await page.getByText('주문 식별 정보', { exact: true }).click();
  await expect(page.getByText(order.requestId, { exact: true })).toBeVisible();
  await expect(page.getByText('전송 결과 미확인', { exact: true })).toHaveCount(0); expect(posts).toBe(0);
  expect(await page.evaluate(() => sessionStorage.getItem('kis-paper-pending'))).toBeNull();
});
test('paper broker refresh failure preserves previous rows and input with stale warning', async ({ page }) => {
  await setup(page); let calls = 0;
  await page.route('**/api/kis/orders', route => ++calls === 1 ? route.fulfill({ json: { orders: [order], brokerOrders: [{ brokerId: '1234', date: order.tradeDate, code: order.code, name: '삼성전자', side: 'buy', qty: 2, price: 70000, filled: 1, remaining: 1, cancelled: false, organization: '999' }] } }) : route.fulfill({ status: 500, json: { error: '실패' } }));
  await page.goto('/paper'); await page.getByLabel('지정가 (원)').fill('71000');
  await page.getByRole('button', { name: '계좌·주문 조회' }).click(); await expect(page.getByText('삼성전자', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '계좌·주문 조회' }).click(); await expect(page.getByRole('alert').filter({ hasText: '계좌·주문 조회 실패' })).toContainText('이전 조회값은 최신이 아닙니다');
  await expect(page.getByText('삼성전자', { exact: true })).toBeVisible(); await expect(page.getByLabel('지정가 (원)')).toHaveValue('71000');
});
test('paper definitive preflight rejection permits correction but ambiguous retry stays pinned', async ({ page }) => {
  await setup(page); const requests: { requestId: string; price: number }[] = [];
  await page.route('**/api/kis/order', route => { requests.push(route.request().postDataJSON()); return route.fulfill({ status: 400, json: { error: '1회 주문 한도를 초과했습니다.' } }); });
  await page.goto('/paper'); await page.getByRole('button', { name: '시세·일봉 조회' }).click();
  await page.getByRole('button', { name: 'KIS 모의 주문 확인', exact: true }).click(); await page.getByRole('button', { name: 'KIS 모의 주문 전송', exact: true }).click();
  await expect(page.getByRole('button', { name: 'KIS 모의 주문 전송', exact: true })).toBeEnabled();
  await expect(page.getByText('전송 결과 미확인', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '돌아가기', exact: true }).click(); await page.getByLabel('지정가 (원)').fill('70000');
  await page.route('**/api/kis/order', route => { requests.push(route.request().postDataJSON()); return route.abort(); });
  await page.getByRole('button', { name: 'KIS 모의 주문 확인', exact: true }).click(); await page.getByRole('button', { name: 'KIS 모의 주문 전송', exact: true }).click();
  await expect(page.getByRole('button', { name: 'KIS 모의 주문 전송', exact: true })).toBeEnabled();
  await page.route('**/api/kis/order', route => route.fulfill({ status: 400, json: { error: '조회 검증 실패' } }));
  await page.getByRole('button', { name: 'KIS 모의 주문 전송', exact: true }).click();
  await expect(page.getByRole('button', { name: 'KIS 모의 주문 전송', exact: true })).toBeEnabled();
  await expect(page.getByText('전송 결과 미확인', { exact: true })).toBeVisible();
  expect(requests[0].requestId).not.toBe(requests[1].requestId); expect(requests[1].price).toBe(70000);
});

for (const path of ['/paper', '/orders']) test(`market order ledger shows market pricing on ${path}`, async ({ page }) => {
  await setup(page);
  const marketOrder = { ...order, orderType: 'market', price: 0, qty: 1, remaining: 1, status: 'accepted', brokerId: '1234' };
  await page.route('**/api/kis/ledger', route => route.fulfill({ json: { orders: [marketOrder] } }));
  await page.goto(path);
  if (path === '/orders') await page.getByRole('button', { name: 'KIS 모의 원장', exact: true }).click();
  const row = page.getByRole('row').filter({ hasText: order.requestId });
  await expect(row).toContainText('시장가');
  await expect(row).not.toContainText('0원');
});

test('manual share limit is editable above five, survives reload and respects a tighter fixed approval', async ({page}) => {
  const state = snapshot(); let maxQty = 5, saves = 0;
  await setup(page);
  await page.route('**/api/state', r => r.fulfill({json:{...state,paperManualMaxQty:maxQty}}));
  await page.route('**/api/kis/quantity-setting', r => {
    maxQty=r.request().postDataJSON().maxQty; saves++;
    return r.fulfill({json:{maxQty,message:'저장했습니다.'}});
  });
  await page.goto('/paper');
  await page.setViewportSize({width:390,height:844});
  await page.getByLabel('지정가 (원)').fill('136300');
  await page.getByLabel('수량 (주)',{exact:true}).fill('4');
  await page.getByRole('link',{name:'수량 한도 변경'}).click();
  const setting=page.getByLabel('주문당 수량 상한 (주)');
  await expect(setting).toHaveValue('5');
  await setting.fill('8'); await page.getByRole('button',{name:'수량 한도 저장'}).click();
  await expect(page.getByText('저장된 수동 주문 한도 8주')).toBeVisible();
  await page.reload(); await expect(setting).toHaveValue('8');
  await page.getByRole('link',{name:'주문 입력으로 돌아가기'}).click();
  await expect(page.getByLabel('지정가 (원)')).toHaveValue('136300');
  await expect(page.getByLabel('수량 (주)',{exact:true})).toHaveValue('4');
  await expect(page.getByLabel('수량 (주)',{exact:true})).toHaveAttribute('max','8');
  await page.route('**/api/kis/ledger', r => r.fulfill({json:{orders:[],minimumRun:{active:true,requestId:order.requestId,maxQty:3}}}));
  await page.reload();
  await expect(page.getByText(/이번 1회 승인 상한 3주 · 적용 한도 3주/)).toBeVisible();
  await expect(page.getByLabel('수량 (주)',{exact:true})).toHaveAttribute('max','3');
  expect(saves).toBe(1);
});

test('고정한 시장가 매도 계약은 종목·방향·단가를 묶고 확인 후 2주만 제출한다', async ({ page }) => {
  await setup(page);
  await page.route('**/api/kis/ledger', (r) =>
    r.fulfill({
      json: {
        orders: [],
        minimumRun: {
          active: true,
          code: '069500',
          requestId: order.requestId,
          orderType: 'market',
          maxQty: 2,
          policy: { side: 'sell' },
        },
      },
    }),
  );
  await page.route('**/api/kis/market', (r) =>
    r.fulfill({
      json: {
        quote: {
          code: '069500',
          price: 50000,
          upper: 65000,
          lower: 35000,
          tickSize: 5,
          stopped: false,
          change: 0,
          receivedAt: new Date().toISOString(),
        },
        bars: [],
      },
    }),
  );
  const posts: unknown[] = [];
  await page.route('**/api/kis/order', (r) => {
    posts.push(r.request().postDataJSON());
    return r.abort();
  });
  await page.goto('/paper');
  await expect(page.getByLabel('KIS 종목코드')).toHaveValue('069500');
  await expect(page.getByRole('button', { name: '매수', exact: true })).toBeDisabled();
  await page.getByRole('button', { name: '시세·일봉 조회' }).click();
  await page.getByLabel('수량 (주)', { exact: true }).fill('2');
  await expect(page.getByLabel('시장가 주문단가 (원)')).toHaveValue('0');
  await page.getByRole('button', { name: 'KIS 모의 주문 확인', exact: true }).click();
  await expect(page.getByRole('dialog')).toContainText('2주 × 시장가');
  expect(posts).toEqual([]);
  await page.getByRole('button', { name: 'KIS 모의 주문 전송', exact: true }).click();
  await expect
    .poll(() => posts)
    .toEqual([{ code: '069500', side: 'sell', orderType: 'market', price: 0, qty: 2, requestId: order.requestId }]);
});

test('상한 지정 현재가 주문은 확인창에 최대 단가를 표시하고 다른 접수 단가의 동일 요청을 복구한다', async ({
  page,
}) => {
  await setup(page);
  const input = {
    requestId: order.requestId,
    code: '005930',
    side: 'buy',
    qty: 2,
    price: 80000,
    priceMode: 'cappedCurrent',
  };
  let received: unknown;
  let published = false;
  await page.route('**/api/kis/ledger', (r) =>
    r.fulfill({
      json: {
        minimumRun: {
          active: true,
          requestId: input.requestId,
          code: input.code,
          maxQty: 2,
          policy: { side: 'buy', priceMode: 'cappedCurrent', limitPrice: 80000 },
        },
        orders: published ? [{ ...order, price: 79830, priceCeiling: 80000, status: 'accepted' }] : [],
      },
    }),
  );
  await page.route('**/api/kis/order', (r) => {
    received = r.request().postDataJSON();
    return r.abort();
  });
  await page.goto('/paper');
  await page.getByRole('button', { name: '시세·일봉 조회' }).click();
  await expect(page.getByLabel('매수 단가 상한 (원)')).toHaveValue('80000');
  await page.getByLabel('수량 (주)', { exact: true }).fill('2');
  await page.getByRole('button', { name: 'KIS 모의 주문 확인', exact: true }).click();
  await expect(page.getByRole('dialog')).toContainText('재조회 현재가 (최대 80,000원)');
  await page.getByRole('button', { name: 'KIS 모의 주문 전송', exact: true }).click();
  await expect.poll(() => received).toEqual(input);
  published = true;
  await page.reload();
  await expect(page.getByText('전송 결과 미확인', { exact: true })).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('kis-paper-pending'))).toBeNull();
  await expect(page.getByRole('row').filter({ hasText: input.requestId })).toContainText('79,830');
});

test('시세 조회 실패 후 재조회는 빈 일봉과 수신한 현재가를 구분한다', async ({ page }) => {
  await setup(page);
  let attempts = 0;
  let release!: () => void;
  const delayed = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/kis/market', async route => {
    if (++attempts === 1) {
      await delayed;
      return route.fulfill({ status: 503, json: { error: '예시 시세 지연' } });
    }
    return route.fallback();
  });
  await page.goto('/paper');
  const market = page.getByRole('button', { name: '시세·일봉 조회' });
  await market.click();
  await expect(page.getByText('현재가와 수정 일봉을 조회하고 있습니다.')).toBeVisible();
  release();
  await expect(page.getByText(/시세 조회 실패 · 종목과 연결/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'KIS 모의 주문 확인' })).toBeDisabled();
  await market.click();
  await expect(page.getByText('조회된 일봉 없음')).toBeVisible();
  await expect(page.getByLabel('지정가 (원)')).toHaveValue('75000');
  await expect(page.getByRole('img', { name: /수정 일봉 종가/ })).toHaveCount(0);
});

test('대조가 필요한 주문은 전송 없이 대조 버튼으로 이동하고 주문 관리는 KIS 환경을 연다', async ({ page }) => {
  await setup(page);
  const posts: string[] = [];
  page.on('request', request => { if (request.method() === 'POST') posts.push(request.url()); });
  await page.route('**/api/kis/ledger', route => route.fulfill({ json: { orders: [{ ...order, brokerId: '166' }] } }));
  await page.goto('/paper?code=005930');
  await page.getByRole('button', { name: '당일 주문 대조로 이동' }).press('Enter');
  await expect(page.getByRole('button', { name: '계좌·주문 조회' })).toBeFocused();
  await page.getByRole('link', { name: '주문 관리에서 KIS 모의 원장 보기' }).click();
  await expect(page).toHaveURL(/orders\?view=kis$/);
  await expect(page.getByRole('button', { name: 'KIS 모의 원장', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await page.goBack();
  await expect(page.getByLabel('KIS 종목코드')).toHaveValue('005930');
  expect(posts).toEqual([]);
});

test('전송 미확인 재시도는 현재 입력과 다른 원래 종목의 실시간 상태를 확인한다', async ({ page }) => {
  await setup(page);
  const state = snapshot();
  const originalCode = '005930', editedCode = '000660';
  state.realtime = { phase: 'ready', required: true, ordersAllowed: true, code: editedCode, fresh: true,
    lastQuoteAt: new Date().toISOString(), lastNoticeAt: null, reconciledAt: null, price: 75000, message: '합성 실시간 상태' };
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  const pending = { code: originalCode, qty: 2, price: 70000, side: 'buy', requestId: order.requestId };
  await page.addInitScript(input => sessionStorage.setItem('kis-paper-pending', JSON.stringify(input)), pending);
  const sent: unknown[] = [];
  await page.route('**/api/kis/order', route => { sent.push(route.request().postDataJSON()); return route.abort(); });
  await page.goto('/paper?code=' + editedCode);
  const retry = page.getByRole('button', { name: '동일 요청 확인' });
  await expect(page.getByText(/주문 대상 005930 · 실시간 수신 종목 000660/)).toBeVisible();
  await retry.click();
  const send = page.getByRole('button', { name: 'KIS 모의 주문 전송', exact: true });
  await expect(send).toBeDisabled();
  await expect(page.getByRole('dialog')).toContainText('요청 종목 005930의 실시간');
  expect(sent).toEqual([]);
  await page.keyboard.press('Escape');
  state.realtime.phase = 'stopped';
  state.realtime.ordersAllowed = false;
  state.realtime.fresh = false;
  await page.reload();
  await page.route('**/api/kis/realtime/start', route => {
    expect(route.request().postDataJSON()).toEqual({ code: originalCode });
    state.realtime = { ...state.realtime!, phase: 'ready', code: originalCode, fresh: true, ordersAllowed: true };
    return route.fulfill({ json: { message: '합성 수신' } });
  });
  await page.getByRole('button', { name: '실시간 수신 시작' }).click();
  await retry.click();
  await expect(send).toBeEnabled();
  await send.click();
  await expect.poll(() => sent).toEqual([pending]);
});

test('원장 로딩 중에는 기다리며 복구 후보 조회 실패 시 불명과 입력을 보존한다', async ({ page }) => {
  await setup(page);
  let release!: () => void;
  const delayed = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/kis/ledger', async route => {
    await delayed;
    return route.fulfill({ json: { orders: [order] } });
  });
  await page.route('**/api/kis/recovery/inspect', route => route.fulfill({ status: 503, json: { error: '예시 지연' } }));
  await page.goto('/paper');
  await expect(page.getByText('저장된 주문 원장 조회 중')).toBeVisible();
  await expect(page.getByText('원장 확인 후 주문 가능 여부를 표시합니다.')).toBeVisible();
  release();
  await page.getByLabel('지정가 (원)').fill('71000');
  await page.getByRole('button', { name: '불명 복구 조회' }).click();
  await expect(page.getByText('복구 후보 조회 실패 · 불명 상태를 유지합니다. 다시 조회하세요.')).toBeVisible();
  await expect(page.getByRole('button', { name: '불명 주문 보기' })).toBeEnabled();
  await expect(page.getByRole('button', { name: '선택 주문 연결' })).toHaveCount(0);
  await expect(page.getByLabel('지정가 (원)')).toHaveValue('71000');
});

test('4탭 WAI-ARIA 도움말은 기본 접힘·키보드 이동·Escape 포커스 복귀·추가 API 0건을 보장한다', async ({ page }) => {
  await setup(page);
  let apiCalls = 0;
  let writeCalls = 0;
  page.on('request', req => {
    const pathname = new URL(req.url()).pathname;
    if (pathname.startsWith('/api/')) apiCalls++;
    if (req.method() === 'POST') writeCalls++;
  });

  await page.goto('/paper');
  await expect(page.getByText('앱의 KIS 주문 기록 없음', { exact: true })).toBeVisible();

  const toggle = page.getByRole('button', { name: 'KIS 모의 매매 사용방법', exact: true });
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByRole('region', { name: 'KIS 모의 매매 사용방법 도움말' })).toHaveCount(0);

  const callsBeforeHelp = apiCalls;
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  const helpRegion = page.getByRole('region', { name: 'KIS 모의 매매 사용방법 도움말' });
  await expect(helpRegion).toBeVisible();

  const tabs = helpRegion.getByRole('tab');
  await expect(tabs).toHaveCount(4);
  await tabs.nth(0).focus();
  await expect(tabs.nth(0)).toHaveAttribute('aria-selected', 'true');

  await page.keyboard.press('ArrowRight');
  await expect(tabs.nth(1)).toBeFocused();
  await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true');
  await expect(helpRegion).toContainText('kis-paper-pending');

  await page.keyboard.press('End');
  await expect(tabs.nth(3)).toBeFocused();
  await expect(tabs.nth(3)).toHaveAttribute('aria-selected', 'true');
  await expect(helpRegion).toContainText('buyingPower');

  await page.keyboard.press('ArrowLeft');
  await expect(tabs.nth(2)).toBeFocused();
  await expect(tabs.nth(2)).toHaveAttribute('aria-selected', 'true');
  await expect(helpRegion).toContainText('cancelProbe');

  await page.keyboard.press('Home');
  await expect(tabs.nth(0)).toBeFocused();
  await expect(tabs.nth(0)).toHaveAttribute('aria-selected', 'true');

  await page.keyboard.press('Escape');
  await expect(helpRegion).toHaveCount(0);
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(toggle).toBeFocused();

  expect(apiCalls).toBe(callsBeforeHelp);
  expect(writeCalls).toBe(0);
});

test('4카드 HUD(온라인·오프라인)·빠른 이동 바 데드 #id 0건·종목 칩·일봉 추세·스텝퍼·비차단 Pre-Flight를 검증한다', async ({ page }) => {
  await setup(page);
  const state = snapshot();
  state.watchlist = ['005930', '000660'];
  state.connection = {
    ...state.connection,
    configured: true,
    connected: true,
    balance: {
      cash: 250_000,
      totalEquity: 1_800_000,
      positions: [{ code: '005930', name: '삼성전자', qty: 20, sellable: 10, average: 70_000, price: 75_000 }],
    },
    status: {
      ...state.connection.status,
      phase: 'ready',
      complete: true,
      observedAt: state.status.observedAt,
      lastSuccessAt: state.status.lastSuccessAt,
    },
  };
  state.paperRisk = { day: '20261129', baselineEquity: 2_100_000, unresolvedCount: 0, orders: null };
  state.risk = { maxOrder: 100_000, maxPosition: 1_500_000, dailyLoss: 200_000, halted: false };

  const bars = Array.from({ length: 65 }, (_, i) => ({
    date: `2026${String(Math.floor(i / 28) + 9).padStart(2, '0')}${String((i % 28) + 1).padStart(2, '0')}`,
    close: 70_000 + i * 100,
  }));
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.route('**/api/kis/market', route => {
    const reqCode = route.request().postDataJSON().code;
    return route.fulfill({
      json: {
        quote: {
          code: reqCode,
          price: 75_000,
          change: 1.25,
          upper: 90_000,
          lower: 50_000,
          tickSize: 100,
          stopped: false,
          liquidation: true,
          volume: 987_654,
          sector: '전기전자',
          receivedAt: state.status.observedAt!,
        },
        bars,
      },
    });
  });

  await page.goto('/paper');
  await expect(page.getByText('앱의 KIS 주문 기록 없음', { exact: true })).toBeVisible();

  // 빠른 이동 바 데드 #id 0건 양성 단언 + 포커스 이동 확인
  const quickAudit = await page.evaluate(() => {
    const links = [...document.querySelectorAll('.paper-quick-nav a')];
    const ids = links.map(a => a.getAttribute('href')?.replace(/^#/, '') ?? '');
    const dead = ids.filter(id => !id || !document.getElementById(id));
    return { total: links.length, ids, dead };
  });
  expect(quickAudit.total).toBeGreaterThan(0);
  expect(quickAudit.dead).toEqual([]);

  await page.locator('.paper-quick-nav a[href="#paper-ledger"]').click();
  await expect(page.locator('#paper-ledger')).toBeFocused();
  await page.locator('.paper-quick-nav a[href="#paper-backup"]').click();
  await expect(page.locator('#paper-backup')).toBeFocused();

  // 종목 빠른 선택 칩 (단독 '삼성전자' 노드 없음 + 코드 전환)
  const chipGroup = page.getByRole('group', { name: '보유·관심 종목 빠른 선택' });
  await expect(chipGroup.getByRole('button', { name: '삼성전자 · 005930' })).toBeVisible();
  await chipGroup.getByRole('button', { name: 'SK하이닉스 · 000660' }).click();
  await expect(page.getByLabel('KIS 종목코드')).toHaveValue('000660');
  await chipGroup.getByRole('button', { name: '삼성전자 · 005930' }).click();
  await expect(page.getByLabel('KIS 종목코드')).toHaveValue('005930');

  // 시세·일봉 조회 + 호가/가격제한폭 + 20/60/100일봉 추세
  await page.getByRole('button', { name: '시세·일봉 조회' }).click();
  await expect(page.getByLabel('호가 및 가격제한폭 요약')).toContainText('90,000원');
  await expect(page.getByLabel('호가 및 가격제한폭 요약')).toContainText('정리매매 주의');
  await page.locator('.paper-bars summary').click();
  await expect(page.getByLabel('수정 일봉 구간 추세 요약')).toContainText('SMA 20');
  await expect(page.getByLabel('수정 일봉 구간 추세 요약')).toContainText('SMA 60');
  await page.getByRole('group', { name: '일봉 구간 선택' }).getByRole('button', { name: '20일' }).click();
  await expect(page.locator('.paper-bars')).toContainText('표시 20거래일');

  // 호가/수량 스텝퍼 + 비차단 Pre-Flight (role="note", 제출 버튼 활성 유지)
  const priceSteppers = page.getByRole('group', { name: '호가 빠른 조정' });
  await priceSteppers.getByRole('button', { name: '+1호가' }).click();
  await expect(page.getByLabel('지정가 (원)')).toHaveValue('75100');
  await priceSteppers.getByRole('button', { name: '현재가' }).click();
  await expect(page.getByLabel('지정가 (원)')).toHaveValue('75000');

  const qtySteppers = page.getByRole('group', { name: '수량 빠른 조정' });
  await qtySteppers.getByRole('button', { name: '+1주' }).click();
  await expect(page.getByLabel('수량 (주)', { exact: true })).toHaveValue('2');
  await qtySteppers.getByRole('button', { name: /최대/ }).click();
  await expect(page.getByLabel('수량 (주)', { exact: true })).toHaveValue('5');

  // 호가단위 불일치 + 가격제한폭 초과 입력해도 Pre-Flight는 비차단 role="note"이며 주문 확인 버튼 활성 유지
  await page.getByLabel('지정가 (원)').fill('95050');
  const preflight = page.getByRole('note', { name: '클라이언트 추정 주문 사전 점검' });
  await expect(preflight).toContainText('클라이언트 추정');
  await expect(preflight).toContainText('가격제한폭');
  await expect(preflight).toContainText('배수가 아닙니다');
  await expect(preflight).toContainText('1회 주문 한도');
  await expect(page.getByRole('button', { name: 'KIS 모의 주문 확인', exact: true })).toBeEnabled();

  // 오프라인 초기 상태에서는 HUD 카드가 0건/허용 대신 미확인으로 표시
  await page.route('**/api/state', route => route.fulfill({ status: 503, body: 'offline' }));
  await page.reload();
  const hud = page.getByRole('region', { name: 'KIS 모의 실행 건전성 요약' });
  await expect(hud.getByLabel('주문 실행 게이트 카드')).toContainText('미확인');
  await expect(hud.getByLabel('KIS 모의 계좌 요약 카드')).toContainText('미확인');
});

test('원장·브로커 필터/매칭 배지와 불명 주문 보기 필터 자동 초기화 포커스 복원을 검증한다', async ({ page }) => {
  await setup(page);
  const unknownOrder = { ...order, requestId: '11111111-1111-4111-8111-111111111111', status: 'unknown', brokerId: undefined };
  const matchedOrder = { ...order, requestId: '22222222-2222-4222-8222-222222222222', status: 'filled', brokerId: '00001234', organization: '00999', filled: 2, remaining: 0, message: '체결 완료' };

  await page.route('**/api/kis/ledger', route => route.fulfill({ json: { orders: [unknownOrder, matchedOrder] } }));
  await page.route('**/api/kis/orders', route =>
    route.fulfill({
      json: {
        orders: [unknownOrder, matchedOrder],
        brokerOrders: [
          { brokerId: '1234', organization: '999', date: order.tradeDate, code: '005930', name: '삼성전자', side: 'buy', qty: 2, price: 70000, filled: 2, remaining: 0, cancelled: false },
          { brokerId: '5678', organization: '999', date: order.tradeDate, code: '000660', name: 'SK하이닉스', side: 'sell', qty: 1, price: 180000, filled: 0, remaining: 1, cancelled: false },
        ],
      },
    }),
  );

  await page.goto('/paper');
  await page.getByRole('button', { name: '계좌·주문 조회' }).click();

  // 선행 0 정규화 매칭 배지 확인
  const brokerTable = page.locator('#paper-broker table');
  await expect(brokerTable.getByRole('row').filter({ hasText: '1234' })).toContainText('앱 원장 일치');
  await expect(brokerTable.getByRole('row').filter({ hasText: '5678' })).toContainText('외부 매체·미연결');

  // 브로커 방향/검색 필터 확인 (단독 '매수'/'매도' 버튼 없이 select 사용)
  await page.getByLabel('당일 주문 방향 필터').selectOption('sell');
  await expect(brokerTable.locator('tbody tr')).toHaveCount(1);
  await expect(brokerTable).toContainText('SK하이닉스');
  await page.locator('#paper-broker').getByRole('button', { name: '필터 초기화' }).click();
  await expect(brokerTable.locator('tbody tr')).toHaveCount(2);

  // 원장 필터로 unknown 행을 숨긴 뒤 '불명 주문 보기' 클릭 시 필터 자동 초기화 + 포커스 복원
  await page.getByRole('group', { name: '앱 주문 원장 상태 필터' }).getByRole('button', { name: '완료(체결·취소)' }).click();
  await expect(page.locator('.paper-orders tbody tr')).toHaveCount(1);
  await page.getByRole('button', { name: '불명 주문 보기' }).click();
  await expect(page.locator('.paper-orders tbody tr')).toHaveCount(2);
  await expect(page.getByRole('button', { name: '불명 복구 조회', exact: true })).toBeFocused();
});

test('온디맨드 감사 타임라인은 초기·새로고침 0건, 클릭 단건 조회, 빈배열·500 격리, 갱신 무효화, 20건 상한을 준수한다', async ({ page }) => {
  await setup(page);
  const reqNormal = '11111111-1111-4111-8111-111111111111';
  const reqEmpty = '22222222-2222-4222-8222-222222222222';
  const reqError = '33333333-3333-4333-8333-333333333333';
  const reqMany = '44444444-4444-4444-8444-444444444444';

  const ledgerOrders = [
    { ...order, requestId: reqNormal, status: 'accepted', brokerId: '1234', message: '정상 주문' },
    { ...order, requestId: reqEmpty, status: 'filled', brokerId: '2345', filled: 2, remaining: 0, message: '빈 감사' },
    { ...order, requestId: reqError, status: 'rejected', brokerId: undefined, message: '오류 격리' },
    { ...order, requestId: reqMany, status: 'partial', brokerId: '3456', filled: 1, remaining: 1, message: '다수 이력' },
  ];

  const auditCalls: string[] = [];
  await page.route('**/api/kis/ledger', route => route.fulfill({ json: { orders: ledgerOrders } }));
  await page.route('**/api/kis/orders', route => route.fulfill({ json: { orders: ledgerOrders, brokerOrders: [] } }));
  await page.route('**/api/kis/audit*', route => {
    const id = new URL(route.request().url()).searchParams.get('requestId') ?? '';
    auditCalls.push(id);
    if (id === reqEmpty) return route.fulfill({ json: { audit: [] } });
    if (id === reqError) return route.fulfill({ status: 500, json: { error: 'INTERNAL_AUDIT_SECRET_500' } });
    if (id === reqMany) {
      const rows = Array.from({ length: 25 }, (_, i) => ({
        id: `many-${i + 1}`,
        requestId: reqMany,
        at: `2026-11-29T01:${String(i).padStart(2, '0')}:00.000Z`,
        actor: 'system',
        action: 'reconcile',
        before: 'accepted',
        after: 'partial',
      }));
      return route.fulfill({ json: { audit: rows } });
    }
    return route.fulfill({
      json: {
        audit: [
          {
            id: 'aud-1',
            requestId: reqNormal,
            at: '2026-11-29T01:00:00.000Z',
            actor: 'local-user',
            action: 'recovery-confirm',
            before: 'unknown',
            after: 'accepted',
            recovery: { evidenceId: 'ev-1', brokerId: 'AUDIT_BROKER_SECRET_99', organization: 'AUDIT_ORG_SECRET_88' },
            evidence: {
              observedAt: '2026-11-29T01:00:00.000Z',
              tradeDate: '20261129',
              orders: [{ brokerId: 'RAW_EVIDENCE_JSON_CANARY' }],
              balance: { cash: 1000, totalEquity: 1000, positions: [{ code: '005930', qty: 1 }] },
            },
          },
        ],
      },
    });
  });

  await page.goto('/paper');
  await expect(page.locator('.paper-orders tbody tr')).toHaveCount(4);
  expect(auditCalls).toEqual([]);

  await page.reload();
  await expect(page.locator('.paper-orders tbody tr')).toHaveCount(4);
  expect(auditCalls).toEqual([]);

  // 1) 정상 단건 조회 + 원문 JSON/brokerId/organization 비노출
  const normalRow = page.getByRole('row').filter({ hasText: reqNormal });
  await normalRow.getByRole('button', { name: '감사 이력 보기' }).click();
  expect(auditCalls).toEqual([reqNormal]);
  const auditRegion = normalRow.getByRole('region', { name: `감사 이력 타임라인 (${reqNormal})` });
  await expect(auditRegion).toContainText('불명 복구 연결 확정');
  await expect(auditRegion).toContainText('응답 불명 → 접수');
  await expect(auditRegion).toContainText('당일주문 1건 · 보유 1종목');
  await expect(auditRegion).not.toContainText('AUDIT_BROKER_SECRET_99');
  await expect(auditRegion).not.toContainText('AUDIT_ORG_SECRET_88');
  await expect(auditRegion).not.toContainText('RAW_EVIDENCE_JSON_CANARY');

  // 2) 원장 갱신(계좌·주문 조회) 시 열려 있는 감사 뷰 즉시 무효화
  await page.getByRole('button', { name: '계좌·주문 조회' }).click();
  await expect(auditRegion).toContainText('무효화되었습니다');
  await expect(auditRegion.getByRole('button', { name: '감사 이력 다시 조회' })).toBeVisible();

  // 3) 빈 배열 상태 구분
  const emptyRow = page.getByRole('row').filter({ hasText: reqEmpty });
  await emptyRow.getByRole('button', { name: '감사 이력 보기' }).click();
  await expect(emptyRow).toContainText('기록된 감사 이력이 없습니다.');

  // 4) 500 오류 인라인 격리 (내부 오류 텍스트 미노출, 주문 폼 정상 유지)
  const errRow = page.getByRole('row').filter({ hasText: reqError });
  await errRow.getByRole('button', { name: '감사 이력 보기' }).click();
  await expect(errRow).toContainText('감사 이력을 불러오지 못했습니다.');
  await expect(page.locator('body')).not.toContainText('INTERNAL_AUDIT_SECRET_500');
  await expect(page.getByLabel('KIS 종목코드')).toBeVisible();

  // 5) 20건 초과 상한 + /orders?view=kis 딥링크 안내
  const manyRow = page.getByRole('row').filter({ hasText: reqMany });
  await manyRow.getByRole('button', { name: '감사 이력 보기' }).click();
  await expect(manyRow.locator('.paper-audit-item')).toHaveCount(20);
  await expect(manyRow).toContainText('전체 25건 중 최신 20건만 표시합니다.');
  await expect(manyRow.getByRole('link', { name: /주문 관리에서 전체 보기/ })).toHaveAttribute('href', '/orders?view=kis');
});

test('로컬 진단 백업(JSON·CSV·Markdown)은 카나리 0건·CSV 수식 방어·시계 무효 undated를 보장한다', async ({ page }) => {
  const SECRET = 'CANARY_SECRET_TOKEN_9911';
  const BROKER_ID = '9876543210';
  const ORG_ID = '54321';
  const EVIDENCE_RAW = 'CANARY_EVIDENCE_RAW_7788';

  const state = snapshot();
  state.connection.message = `${SECRET} ${EVIDENCE_RAW}`;
  state.realtime = {
    phase: 'ready',
    required: false,
    ordersAllowed: true,
    message: SECRET,
    code: '005930',
    lastQuoteAt: state.status.observedAt,
    lastNoticeAt: null,
    reconciledAt: state.status.observedAt,
    price: 75_000,
    fresh: true,
  };
  const canaryOrder = {
    ...order,
    requestId: '=SUM(A1:A2)',
    status: 'accepted',
    brokerId: BROKER_ID,
    organization: ORG_ID,
    message: `${SECRET} ${BROKER_ID} ${ORG_ID} ${EVIDENCE_RAW}`,
  };

  await page.addInitScript(() => {
    const store = { copied: '' };
    (window as Window & { __paperCopied?: { copied: string } }).__paperCopied = store;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          store.copied = text;
        },
      },
    });
  });

  await setup(page);
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.route('**/api/kis/ledger', route => route.fulfill({ json: { orders: [canaryOrder] } }));

  await page.goto('/paper');
  // 양성 대조: 카나리 주문이 실제로 원장에 로드되었음을 확인
  await page.getByText('주문 식별 정보', { exact: true }).click();
  await expect(page.getByText(`증권사 주문번호 ${BROKER_ID}`)).toBeVisible();

  await page.locator('.paper-backup-details summary').click();

  // 1) JSON 내보내기
  const [jsonDownload] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'JSON 내보내기' }).click(),
  ]);
  expect(jsonDownload.suggestedFilename()).toMatch(/^gon-stock03-paper-diagnostic-\d{8}-\d{6}\.json$/);
  const { readFile } = await import('node:fs/promises');
  const jsonText = await readFile((await jsonDownload.path())!, 'utf8');

  // 2) CSV 내보내기 (UTF-8 BOM + 수식 방어)
  const [csvDownload] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'CSV 내보내기' }).click(),
  ]);
  const csvText = await readFile((await csvDownload.path())!, 'utf8');
  expect(csvText.startsWith('\uFEFF')).toBe(true);
  expect(csvText).toContain(`"'=SUM(A1:A2)"`);

  // 3) 진단 요약 복사
  await page.getByRole('button', { name: '진단 요약 복사' }).click();
  const mdText = await page.evaluate(
    () => (window as Window & { __paperCopied?: { copied: string } }).__paperCopied?.copied ?? '',
  );
  expect(mdText).toContain('# GON Stock KIS 모의 매매 진단 요약');

  for (const out of [jsonText, csvText, mdText]) {
    expect(out).not.toContain(SECRET);
    expect(out).not.toContain(BROKER_ID);
    expect(out).not.toContain(ORG_ID);
    expect(out).not.toContain(EVIDENCE_RAW);
  }

  // 4) serverNow 무효(초기 오프라인) 시 파일명 undated
  await page.route('**/api/state', route => route.fulfill({ status: 503, body: 'offline' }));
  await page.reload();
  await expect(page.getByText('로컬 서버 연결 대기', { exact: true })).toBeVisible();
  await page.locator('.paper-backup-details summary').click();
  const [undatedDownload] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'JSON 내보내기' }).click(),
  ]);
  expect(undatedDownload.suggestedFilename()).toBe('gon-stock03-paper-diagnostic-undated.json');
});

test('4뷰포트(1440·1280·768·390)에서 로드 완료 후 가로 오버플로 0px 및 콘솔 오류 0건을 유지한다', async ({ page }) => {
  await setup(page);
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));

  const viewports = [
    { width: 1440, height: 900 },
    { width: 1280, height: 800 },
    { width: 768, height: 1024 },
    { width: 390, height: 844 },
  ];

  for (const vp of viewports) {
    await page.setViewportSize(vp);
    await page.goto('/paper');
    await expect(page.getByText('앱의 KIS 주문 기록 없음', { exact: true })).toBeVisible();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow, `${vp.width}x${vp.height}`).toBeLessThanOrEqual(0);
  }
  expect(errors).toEqual([]);
});

test('타 행 감사 이력 로딩 중 다른 행 불명 복구 확정이 완료돼도 타 행 감사가 로딩 고착 없이 완료된다', async ({ page }) => {
  await setup(page);
  const reqAuditTarget = '11111111-1111-4111-8111-111111111111';
  const reqRecoverTarget = '22222222-2222-4222-8222-222222222222';
  const orderA = { ...order, requestId: reqAuditTarget, status: 'accepted', brokerId: '1234', message: '정상 접수' };
  const orderB = { ...order, requestId: reqRecoverTarget, status: 'unknown', brokerId: undefined, message: '응답 불명' };
  const candidateB = {
    brokerId: '5678',
    organization: '999',
    date: orderB.tradeDate,
    code: orderB.code,
    name: '삼성전자',
    side: 'buy',
    qty: orderB.qty,
    price: orderB.price,
    filled: 1,
    remaining: 1,
    cancelled: false,
  };

  let releaseAudit!: () => void;
  const auditGate = new Promise<void>(resolve => { releaseAudit = resolve; });

  const auditRequestedIds: (string | null)[] = [];
  await page.route('**/api/kis/ledger', route => route.fulfill({ json: { orders: [orderA, orderB] } }));
  await page.route('**/api/kis/audit*', async route => {
    auditRequestedIds.push(new URL(route.request().url()).searchParams.get('requestId'));
    await auditGate;
    return route.fulfill({
      json: {
        audit: [
          {
            id: 'aud-row-a',
            requestId: reqAuditTarget,
            at: '2026-11-29T01:05:00.000Z',
            actor: 'system',
            action: 'response',
            before: 'sending',
            after: 'accepted',
          },
        ],
      },
    });
  });
  await page.route('**/api/kis/recovery/inspect', route =>
    route.fulfill({
      json: {
        order: orderB,
        evidenceId: 'ev-row-b',
        evidence: { observedAt: '2026-11-29T01:06:00.000Z', tradeDate: orderB.tradeDate },
        candidates: [candidateB],
      },
    }),
  );
  await page.route('**/api/kis/recovery/confirm', route =>
    route.fulfill({
      json: {
        order: { ...orderB, status: 'partial', brokerId: '5678', organization: '999', filled: 1, remaining: 1 },
      },
    }),
  );

  await page.goto('/paper');
  const rowA = page.getByRole('row').filter({ hasText: reqAuditTarget });
  const rowB = page.getByRole('row').filter({ hasText: reqRecoverTarget });

  // 1) 행 A 감사 이력 조회 시작 -> loading 상태 진입
  await rowA.getByRole('button', { name: '감사 이력 보기' }).click();
  const auditRegionA = rowA.getByRole('region', { name: `감사 이력 타임라인 (${reqAuditTarget})` });
  await expect(auditRegionA).toContainText('감사 이력을 조회하고 있습니다…');

  // 2) 행 A가 로딩 중인 상태에서 행 B의 불명 복구 조회 및 연결 확정 수행
  await rowB.getByRole('button', { name: '불명 복구 조회', exact: true }).click();
  await page.getByLabel('KIS 앱의 주문번호·거래일·종목·방향·수량·가격을 확인했습니다').check();
  await page.getByRole('button', { name: '선택 주문 연결', exact: true }).click();
  await expect(rowB).toContainText('부분체결');

  // 3) 행 A 감사 응답 해제 -> 로딩 고착·무효화 없이 정상 타임라인 렌더링 확인
  releaseAudit();
  await expect(auditRegionA).toContainText('주문 응답 기록');
  await expect(auditRegionA).toContainText('전송 중 → 접수');
  await expect(auditRegionA).not.toContainText('조회하고 있습니다');
  await expect(auditRegionA).not.toContainText('무효화되었습니다');
  expect(auditRequestedIds).toEqual([reqAuditTarget]);
});

test('serverNow 무효 시 KIS 현재가 상태는 정상이 아닌 오래됨(fail-closed)으로 표시된다', async ({ page }) => {
  const fixedNow = new Date('2026-11-29T01:00:00.000Z');
  await page.clock.install({ time: fixedNow });
  const state = snapshot();
  state.status.observedAt = fixedNow.toISOString();
  state.status.lastSuccessAt = fixedNow.toISOString();

  let failState = false;
  await page.route('**/api/state', route =>
    failState ? route.fulfill({ status: 503, body: 'clock unavailable' }) : route.fulfill({ json: state }),
  );
  await page.route('**/api/kis/ledger', route => route.fulfill({ json: { orders: [] } }));
  await page.route('**/api/kis/market', route =>
    route.fulfill({
      json: {
        quote: {
          code: '005930',
          price: 75000,
          change: 0,
          upper: 90000,
          lower: 50000,
          tickSize: 100,
          stopped: false,
          // 3.5초 폴링 실패 직후에도 QUOTE_REFRESH_MS(3초) 미경과 상태를 유지해 validServerNow===null 자체의 fail-closed를 검증
          receivedAt: new Date(fixedNow.getTime() + 10_000).toISOString(),
        },
        bars: [],
      },
    }),
  );

  await page.goto('/paper');
  await page.getByRole('button', { name: '시세·일봉 조회' }).click();

  const quoteStatus = page.getByRole('group', { name: 'KIS 현재가 상태', exact: true });
  await expect(quoteStatus).toContainText('정상');

  // /api/state 폴링 실패로 serverNow가 NaN(무효)이 되면 현재가 상태가 오래됨(fail-closed)으로 전환
  failState = true;
  const failedPoll = page.waitForResponse('**/api/state');
  await page.clock.fastForward(3500);
  await failedPoll;

  await expect(quoteStatus).toContainText('오래됨');
  await expect(quoteStatus).not.toContainText('정상');
});


