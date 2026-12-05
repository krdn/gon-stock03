import { readFile } from 'node:fs/promises';
import { test, expect, type Page } from '@playwright/test';
import { snapshot } from '../snapshot';
import { listenFixtureServer, resolveOptionalFixturePort } from './e2e-port';

/**
 * 초기 `/api/state` 스냅샷 로드 및 `<Routes key={instanceId}>` 리마운트 안정화 완료를 대기한다.
 * `max-width: 1000px` 이하 뷰포트에서는 `.connection-link`가 `display: none`이므로 `toBeAttached()`를 사용한다.
 */
async function waitForServerStateHydrated(page: Page) {
  await expect(page.getByText('로컬 서버 연결', { exact: true })).toBeAttached();
}

test('mobile once workflow keeps edits across pages and reload, reviews before fixing and sends no trade', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  let draft: import('../../shared/trading-plan').PlanRecord | null = null;
  const writes: string[] = [];
  await page.route('**/api/**', async (r) => {
    const path = new URL(r.request().url()).pathname;
    if (r.request().method() === 'POST') writes.push(path);
    if (path === '/api/state') return r.fulfill({ json: snapshot() });
    if (path === '/api/trading-settings')
      return r.fulfill({ json: { active: null, plans: { once: draft }, canFix: true } });
    if (path.endsWith('/draft')) {
      const { terms } = r.request().postDataJSON();
      draft = { draft: { terms, id: 'target', fixed: false, limits: { ...snapshot().risk, manualQty: 5 } } };
      return r.fulfill({ json: { plan: draft } });
    }
    if (path.endsWith('/fix')) {
      if (!draft) throw Error('missing test draft');
      draft.draft.fixed = true;
      draft.draft.runId = 'run';
      return r.fulfill({ json: { plan: draft } });
    }
    return r.abort();
  });
  await page.goto('/settings/trading');
  await page.getByRole('link', { name: /다음 한정 실행/ }).click();
  await page.getByLabel('실행일 (KST)').fill('2099-01-05');
  await page.getByRole('button', { name: '한도·조건으로' }).click();
  await page.getByLabel('승인 최대 수량 (주)').fill('7');
  await page.reload();
  await expect(page.getByLabel('승인 최대 수량 (주)')).toHaveValue('7');
  await page.getByRole('button', { name: '이전 단계' }).click();
  await expect(page.getByLabel('실행일 (KST)')).toHaveValue('2099-01-05');
  await page.getByRole('button', { name: '한도·조건으로' }).click();
  await page.getByRole('button', { name: '초안 저장 및 검토' }).click();
  await expect(page.getByRole('row', { name: /수량 상한/ })).toContainText('7주');
  expect(writes).toEqual(['/api/trading-settings/draft']);
  await page.getByRole('button', { name: '다음 실행 고정' }).click();
  await expect(page.getByText('고정 완료 · 실행 대기')).toBeVisible();
  expect(writes).toEqual(['/api/trading-settings/draft', '/api/trading-settings/fix']);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('strategy editor uses the saved revision and the running contract is read only', async ({ page }) => {
  const state = snapshot();
  state.strategies.push({
    id: 'test-kis',
    name: '모의 전략',
    environment: 'kis-paper',
    code: '005930',
    fast: 2,
    slow: 3,
    qty: 2,
    revision: 3,
    active: false,
    lastSignal: 'hold',
    lastTick: -1,
  });
  const active = {
    kind: 'strategy',
    strategyId: 'test-kis',
    revision: 3,
    startsAt: '2099-01-05T00:00:00Z',
    endsAt: '2099-01-05T01:00:00Z',
    maxOrderAmount: 90000,
    maxAttempts: 2,
    maxTotalAmount: 180000,
    sellPolicy: 'deny',
  };
  let running = false;
  await page.route('**/api/state', (r) => r.fulfill({ json: state }));
  await page.route('**/api/trading-settings', (r) =>
    r.fulfill({ json: { plans: {}, active: running ? active : null, canFix: !running } }),
  );
  await page.goto('/strategies?environment=kis-paper');
  await page.getByRole('link', { name: '다음 계약 준비' }).click();
  await expect(page.getByLabel('저장 KIS 전략')).toHaveValue('test-kis');
  await expect(page.getByText('005930 · revision 3 · 2/3 교차 · 2주')).toBeVisible();
  running = true;
  await page.reload();
  await expect(page.getByText('전용 실행 원장 · 읽기 전용')).toBeVisible();
  await expect(page.getByRole('button', { name: '다음 실행 고정' })).toHaveCount(0);
  await page.getByRole('button', { name: '다음 실행용 설정 보기' }).click();
  await expect(page.getByRole('textbox')).toHaveValue(JSON.stringify(active));
});

test('실제 매매설정 화면이 하한가 2주와 지연 전략을 각각 새 원장에 고정한다', async ({ page }, testInfo) => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { Store } = await import('../../server/store.ts');
  const { KisClient } = await import('../../server/kis.ts');
  const { makeServer } = await import('../../server/http.ts');
  const { readPreparedRun, activeTerms } = await import('../../server/trading-plans.ts');
  const dir = mkdtempSync(join(tmpdir(), 'trading-policy-browser-')),
    store = new Store(join(dir, 'general.sqlite'));
  let brokerCalls = 0;
  const client = new KisClient({ key: 'fixture', secret: 'fixture', account: '00000000', product: '01' }, async () => {
    brokerCalls++;
    throw Error('unexpected broker call');
  });
  const requestedPort = resolveOptionalFixturePort('TRADING_SETTINGS_FIXTURE_PORT'),
    server = makeServer(store, client, [requestedPort]);
  const port = await listenFixtureServer(server, requestedPort);
  try {
    const base = 'http://127.0.0.1:' + port + '/settings/trading';
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(base + '/once');
    // sessionBounds가 2026~2027 공식 KRX 거래일만 허용하므로 확정 운영 거래일(2027-12-30)을 사용한다. (2028 KRX 달력 갱신 시 함께 상향 필요)
    await page.getByLabel('실행일 (KST)').fill('2027-12-30');
    await page.getByRole('button', { name: '한도·조건으로' }).click();
    await page.getByRole('button', { name: '11월 19일 하한가 2주 예시 불러오기' }).click();
    await page.getByText('지정가·시간·응답 정책', { exact: true }).click();
    await expect(page.getByLabel('계약 고정 단가 (원)')).toHaveValue('136300');
    await expect(page.getByLabel('승인 최대 수량 (주)')).toHaveValue('2');
    await page.getByLabel('주문 후 조회·잔량 대응 시간 (초)').fill('600');
    await page.getByRole('button', { name: '초안 저장 및 검토' }).click();
    await expect(page.getByRole('row', { name: /고정 단가/ }).last()).toContainText('136,300');
    await page.getByText(/나머지 실행 조건/).click();
    await expect(page.getByRole('row', { name: /조회·잔량 대응/ })).toContainText('600초');
    await page.getByRole('button', { name: '다음 실행 고정' }).click();
    await expect(page.getByText('고정 완료 · 실행 대기')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    const pinned = store.tradingPlan('once')!.draft;
    const prepared = readPreparedRun(
      join(dir, 'trading-runs', 'approval-' + pinned.id, 'approval-' + pinned.runId + '.json'),
      'once',
    );
    expect('requestId' in prepared.config && activeTerms(prepared.config)).toEqual(pinned.terms);
    await page.screenshot({ path: testInfo.outputPath('mobile-once.png'), fullPage: true });
    await page.setViewportSize({ width: 1440, height: 960 });
    await page.goto(base + '/strategy');
    await page.getByRole('button', { name: '종목·수량·교차 주기로 새 전략 만들기' }).click();
    await page.getByLabel('전략 이름').fill('격리 교차 신호');
    await page.getByRole('button', { name: '정지 상태로 저장하고 선택' }).click();
    await expect(page.getByLabel('저장 KIS 전략').locator('option:checked')).toHaveText('격리 교차 신호 · 005930');
    // 2028 KRX 달력 갱신 시 함께 상향 필요
    await page.getByLabel('시작 (KST)').fill('2027-12-30T09:00');
    await page.getByLabel('종료 (KST)').fill('2027-12-30T11:00');
    await page.getByRole('button', { name: '한도·조건으로' }).click();
    await page.getByRole('button', { name: '지연 재현용 시세·신호 15초 적용' }).click();
    await page.getByLabel('매도 범위').selectOption('contract');
    await page.getByRole('button', { name: '초안 저장 및 검토' }).click();
    await expect(page.getByRole('row', { name: /원 신호 유효시간/ })).toContainText('15초');
    await page.getByRole('button', { name: '다음 실행 고정' }).click();
    await expect(page.getByText('고정 완료 · 실행 대기')).toBeVisible();
    const strat = store.tradingPlan('strategy')!.draft;
    expect(strat.fixed).toBe(true);
    expect(store.read().strategies.at(-1)?.active).toBe(false);
    const run = readPreparedRun(
      join(dir, 'trading-runs', 'strategy-' + strat.id, 'strategy-' + strat.runId + '.json'),
      'strategy',
    );
    expect('contractId' in run.config && activeTerms(undefined, run.config)).toEqual(strat.terms);
    expect(brokerCalls).toBe(0);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
    rmSync(dir, { recursive: true });
  }
});

test('하한가에서 시장가로 전환하거나 실행일을 바꿔도 이전 날짜·숨은 가격 조건이 남지 않는다', async ({ page }) => {
  await page.route('**/api/state', (r) => r.fulfill({ json: snapshot() }));
  await page.route('**/api/trading-settings', (r) => r.fulfill({ json: { active: null, plans: {}, canFix: false } }));
  await page.goto('/settings/trading/once/1');
  await page.getByLabel('실행일 (KST)').fill('2099-01-05');
  await page.getByRole('button', { name: '한도·조건으로' }).click();
  await page.getByRole('button', { name: '11월 19일 하한가 2주 예시 불러오기' }).click();
  await page.getByText('지정가·시간·응답 정책', { exact: true }).click();
  await page.getByText('특별 개장일 공지 입력', { exact: true }).click();
  await page.getByLabel('해당 날짜의 공식 정규장 공지를 직접 확인해 고정').check();
  await page.getByLabel('KRX·한국투자증권 공식 공지 URL').fill('https://kind.krx.co.kr/example');
  await page.getByRole('button', { name: '이전 단계' }).click();
  await page.getByLabel('실행일 (KST)').fill('2026-11-19');
  await page.getByRole('combobox', { name: '주문 방식', exact: true }).selectOption('market');
  await page.getByRole('button', { name: '한도·조건으로' }).click();
  await expect(page.getByLabel('계약 고정 단가 (원)')).toHaveCount(0);
  await expect(page.getByLabel('실행 개시 시각 (KST)')).toHaveValue('10:00');
  await expect(page.getByLabel('실행 마감 시각 (KST)')).toHaveValue('16:30');
  await expect(page.getByLabel('해당 날짜의 공식 정규장 공지를 직접 확인해 고정')).not.toBeChecked();
  let saved: Extract<import('../../shared/trading-plan').TradingTerms, { kind: 'once' }> | undefined;
  await page.route('**/api/trading-settings/draft', (r) => {
    saved = r.request().postDataJSON().terms;
    return r.fulfill({
      json: {
        plan: { draft: { id: 'draft', fixed: false, terms: saved, limits: { ...snapshot().risk, manualQty: 5 } } },
      },
    });
  });
  await page.getByRole('button', { name: '초안 저장 및 검토' }).click();
  await expect.poll(() => saved?.policy?.priceMode).toBe('current');
  expect(saved?.policy?.limitPrice).toBeUndefined();
  expect(saved?.policy?.exchangeNotice).toBeUndefined();
});

test('주문에서 수량 한도를 저장하면 모바일 첫 화면에서 원래 입력으로 복귀한다', async ({ page }) => {
  const state = snapshot();
  const writes: string[] = [];
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (route.request().method() === 'POST') writes.push(path);
    if (path === '/api/state') return route.fulfill({ json: { ...snapshot(), paperManualMaxQty: state.paperManualMaxQty } });
    if (path === '/api/kis/ledger') return route.fulfill({ json: { orders: [] } });
    if (path === '/api/trading-settings') return route.fulfill({ json: { active: null, plans: {}, canFix: false } });
    if (path === '/api/kis/quantity-setting') {
      state.paperManualMaxQty = route.request().postDataJSON().maxQty;
      return route.fulfill({ json: { message: '예시 한도 저장' } });
    }
    return route.abort();
  });
  await page.goto('/paper?code=069500');
  await expect(page.getByRole('group', { name: '로컬 상태' })).toContainText('정상');
  await page.getByRole('button', { name: '매도', exact: true }).click();
  await page.getByLabel('지정가 (원)').fill('72500');
  await page.getByLabel('수량 (주)', { exact: true }).fill('4');
  await page.getByRole('link', { name: '수량 한도 변경' }).click();
  await page.getByLabel('주문당 수량 상한 (주)').fill('8');
  await page.getByRole('button', { name: '수량 한도 저장' }).click();
  await expect(page.getByText('저장된 수동 주문 한도 8주')).toBeVisible();
  await page.reload();
  const back = page.getByRole('link', { name: '주문 입력으로 돌아가기' });
  await expect(back).toBeInViewport({ ratio: 1 });
  await back.focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/paper\?code=069500$/);
  await expect(page.getByRole('button', { name: '매도', exact: true })).toHaveClass(/active/);
  await expect(page.getByLabel('지정가 (원)')).toHaveValue('72500');
  await expect(page.getByLabel('수량 (주)', { exact: true })).toHaveValue('4');
  expect(writes).toEqual(['/api/kis/quantity-setting']);
});

test('설정 조회 실패·미확인 상태와 빈 전략을 구분하고 검토 직링크의 문맥을 보존한다', async ({ page }) => {
  let failing = false;
  let partial = false;
  const writes: string[] = [];
  await page.route('**/api/**', route => {
    if (route.request().method() === 'POST') {
      writes.push(route.request().url());
      return route.abort();
    }
    if (route.request().url().endsWith('/api/state')) {
      const state = snapshot();
      if (partial) Object.assign(state.status, { phase: 'partial', complete: false, error: '예시 일부 응답' });
      return route.fulfill({ json: state });
    }
    return route.fulfill(failing ? { status: 503, json: {} } : { json: { active: null, plans: {}, canFix: false } });
  });
  await page.goto('/settings');
  await expect(page.getByRole('group', { name: '로컬 상태' })).toContainText('정상');
  failing = true;
  await page.locator('.page-title').getByRole('link', { name: '매매 설정' }).click();
  await expect(page.getByRole('alert')).toContainText('조회 실패');
  failing = false;
  await page.getByRole('button', { name: '다시 조회' }).click();
  await expect(page.getByRole('link', { name: /다음 전략 계약/ })).toBeVisible();
  await page.goto('/settings/trading/strategy/3?strategy=missing');
  await expect(page).toHaveURL(/strategy\/1\?strategy=missing$/);
  await expect(page.getByText('저장된 KIS 전략이 없습니다.', { exact: false })).toBeVisible();
  await expect(page.getByRole('button', { name: '한도·조건으로' })).toBeDisabled();
  partial = true;
  await page.goto('/settings/trading');
  await expect(page.getByRole('group', { name: '로컬 상태' })).toContainText('부분실패');
  await expect(page.getByRole('link', { name: /일반 주문·위험/ })).toContainText('현재 한도 미확인');
  await page.getByRole('link', { name: /다음 한정 실행/ }).click();
  await expect(page.getByLabel('실행일 (KST)')).toBeDisabled();
  await expect(page.getByText(/로컬 상태 미확인 · 최신 한도/)).toBeVisible();
  await page.goto('/settings/trading/once/2');
  await expect(page.getByText('현재 공통 한도 미확인', { exact: false })).toBeVisible();
  await page.goto('/settings/trading/strategy/1');
  await expect(page.getByText(/로컬 상태 미확인 · 최신 한도/)).toBeVisible();
  await expect(page.getByText(/저장된 KIS 전략이 없습니다/)).toHaveCount(0);
  expect(writes).toEqual([]);
});

test('전략의 검토 URL과 뒤·앞·새로고침은 선택한 revision을 유지하고 변경된 revision의 고정을 막는다', async ({ page }) => {
  const state = snapshot();
  const strategy = { id: 'sample-cross', name: '예시 교차', code: '069500', revision: 3, environment: 'kis-paper' as const,
    qty: 2, fast: 2, slow: 5, active: false, lastSignal: 'hold' as const, lastTick: -1 };
  state.strategies.push(strategy);
  let draft: import('../../shared/trading-plan').PlanRecord | undefined;
  const writes: string[] = [];
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (route.request().method() === 'POST') writes.push(path);
    if (path === '/api/state') return route.fulfill({ json: { ...snapshot(), strategies: state.strategies } });
    if (path === '/api/trading-settings') return route.fulfill({ json: { plans: { strategy: draft }, active: null, canFix: true } });
    if (path.endsWith('/draft')) {
      draft = { draft: { id: 'example-strategy', fixed: false, terms: route.request().postDataJSON().terms,
        limits: { ...state.risk, manualQty: 5 } } };
      return route.fulfill({ json: { plan: draft } });
    }
    return route.abort();
  });
  await page.goto('/settings/trading/strategy/1?strategy=sample-cross');
  await page.getByLabel('시작 (KST)').fill('');
  await page.getByRole('button', { name: '한도·조건으로' }).click();
  await expect(page.getByLabel('시작 (KST)')).toBeFocused();
  await page.getByLabel('시작 (KST)').fill('2099-01-05T09:00');
  await page.getByLabel('종료 (KST)').fill('2099-01-05T08:59');
  await page.getByRole('button', { name: '한도·조건으로' }).click();
  await expect(page.getByRole('alert')).toContainText('종료 시각');
  await page.getByLabel('종료 (KST)').fill('2099-01-05T11:00');
  await page.getByRole('button', { name: '한도·조건으로' }).click();
  await page.getByLabel('총 전송 시도 횟수').fill('3');
  await page.goBack();
  await expect(page.getByLabel('시작 (KST)')).toHaveValue('2099-01-05T09:00');
  await page.goForward();
  await page.reload();
  await expect(page.getByLabel('총 전송 시도 횟수')).toHaveValue('3');
  await page.getByRole('button', { name: '초안 저장 및 검토' }).click();
  await expect(page.getByRole('heading', { name: '검토·고정' })).toBeFocused();
  await expect(page.getByText('초안 저장됨 · 고정 전')).toBeVisible();
  await expect(page.getByRole('row', { name: /저장 전략/ })).toContainText('revision 3');
  strategy.revision = 4;
  await page.reload();
  await expect(page.getByRole('button', { name: '다음 실행 고정' })).toBeDisabled();
  await expect(page.getByRole('alert')).toContainText('revision이 변경');
  await page.getByRole('button', { name: '대상·기간 수정' }).click();
  await expect(page.getByText(/초안 revision 3 · 현재 revision 4/)).toBeVisible();
  await page.getByRole('button', { name: '현재 revision 사용' }).click();
  await expect(page.getByRole('button', { name: '한도·조건으로' })).toBeEnabled();
  expect(writes).toEqual(['/api/trading-settings/draft']);
});

test('고정 응답을 잃으면 재조회 동안 고정을 차단하고 확인한 고정본만 실행 대기로 표시한다', async ({ page }) => {
  const { defaultOncePolicy } = await import('../../shared/trading-policy');
  const { planLimits } = await import('../../shared/trading-plan');
  const terms = { kind: 'once' as const, date: '2099-01-05', code: '069500', orderType: 'limit' as const,
    maxQty: 2, maxAmount: 150000, allowExistingHolding: false, cancelProbe: false, policy: defaultOncePolicy('2099-01-05') };
  const plan = { draft: { id: 'example', fixed: false, terms, limits: planLimits(snapshot()), runId: 'sample' } };
  const writes: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (route.request().method() === 'POST') writes.push(path);
    if (path === '/api/state') return route.fulfill({ json: snapshot() });
    if (path === '/api/trading-settings') {
      if (plan.draft.fixed) await gate;
      return route.fulfill({ json: { active: null, plans: { once: plan }, canFix: true } });
    }
    if (path.endsWith('/fix')) {
      plan.draft.fixed = true;
      return route.abort('failed');
    }
    return route.abort();
  });
  await page.goto('/settings/trading/once/3');
  const fix = page.getByRole('button', { name: '다음 실행 고정' });
  await fix.click();
  await expect(page.getByText('저장 결과 확인 중')).toBeVisible();
  await expect(fix).toBeDisabled();
  release();
  await expect(page.getByText('고정 완료 · 실행 대기')).toBeFocused();
  await expect(fix).toHaveCount(0);
  await page.getByText('다음 실행에 사용할 고정 파일').focus();
  await page.keyboard.press('Space');
  await expect(page.getByText('trading-runs/approval-example/approval-sample.json')).toBeVisible();
  expect(writes).toEqual(['/api/trading-settings/fix']);
});

test('검토에서 바뀐 정책·해제한 고정 단가를 바로 비교하고 그대로인 응답 대기는 펼쳐 확인한다', async ({ page }) => {
  const { defaultOncePolicy } = await import('../../shared/trading-policy');
  const { planLimits } = await import('../../shared/trading-plan');
  const date = '2099-01-05', limits = planLimits(snapshot());
  const terms = { kind: 'once' as const, date, code: '069500', orderType: 'market' as const, maxQty: 2,
    maxAmount: 150000, allowExistingHolding: false, cancelProbe: false, policy: defaultOncePolicy(date) };
  const previous = { ...terms, orderType: 'limit' as const, policy: { ...terms.policy, priceMode: 'fixed' as const,
    limitPrice: 72000, reconnects: 1 } };
  const plan = {
    draft: { terms, limits, id: 'new-draft', fixed: false },
    previous: { terms: previous, limits, id: 'older', fixed: true },
  };
  await page.route('**/api/state', route => route.fulfill({ json: snapshot() }));
  await page.route('**/api/trading-settings', route => route.fulfill({ json: { active: null, plans: { once: plan }, canFix: false } }));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/settings/trading/once/3');
  await expect(page.getByRole('row', { name: /고정 단가/ })).toContainText('해제');
  await expect(page.getByRole('row', { name: /시세 재연결/ })).toContainText('1회');
  await expect(page.getByRole('row', { name: /KIS 응답 대기/ })).toHaveCount(0);
  await page.getByText(/나머지 실행 조건/).focus();
  await page.keyboard.press('Space');
  await expect(page.getByRole('row', { name: /KIS 응답 대기/ })).toBeVisible();
  await expect(page.getByRole('button', { name: '다음 실행 고정' })).toBeDisabled();
  await expect(page.getByText(/일반 디스크 원장/)).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('끝 슬래시를 붙여 연 한정 설정은 대상 단계로 열리며 Enter로 한도에 들어가도 저장하지 않는다', async ({ page }) => {
  const writes: string[] = [];
  await page.route('**/api/**', route => {
    if (route.request().method() === 'POST') writes.push(route.request().url());
    return route.fulfill({ json: route.request().url().endsWith('/state')
      ? snapshot() : { plans: {}, active: null, canFix: false } });
  });
  await page.goto('/settings/trading/once/?from=paper&code=069500');
  await expect(page.getByRole('heading', { name: '대상·기간' })).toBeVisible();
  await page.getByRole('button', { name: '한도·조건으로' }).focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/once\/2\?from=paper&code=069500$/);
  expect(writes).toEqual([]);
});

test('실제 매매설정 화면이 확정 일봉 다중 전략(MACD+샹들리에)을 1-3단계로 저장·고정하고 전용 원장 안내를 표시한다', async ({ page }) => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { Store } = await import('../../server/store.ts');
  const { KisClient } = await import('../../server/kis.ts');
  const { makeServer } = await import('../../server/http.ts');
  const { readPreparedRun } = await import('../../server/trading-plans.ts');
  const dir = mkdtempSync(join(tmpdir(), 'trading-confirmed-daily-'));
  const store = new Store(join(dir, 'general.sqlite'));
  const rule = {
    kind: 'macd_momentum' as const,
    fastPeriod: 12,
    slowPeriod: 26,
    signalPeriod: 9,
    requireZeroLineAbove: false,
  };
  const overlay = { chandelier: { atrPeriod: 14, atrMultiplier: 3 } };
  store.update(s => {
    s.strategies.push({
      id: 'kis-macd-chandelier',
      name: '실제 격리 MACD 샹들리에',
      environment: 'kis-paper',
      code: '005930',
      fast: 5,
      slow: 20,
      qty: 2,
      revision: 1,
      active: false,
      lastSignal: 'hold',
      lastTick: -1,
      rule,
      overlay,
    });
  });
  let brokerCalls = 0;
  const client = new KisClient({ key: 'fixture', secret: 'fixture', account: '00000000', product: '01' }, async () => {
    brokerCalls++;
    throw Error('unexpected broker call');
  });
  const requestedPort = resolveOptionalFixturePort('TRADING_SETTINGS_CONFIRMED_DAILY_PORT');
  const server = makeServer(store, client, [requestedPort]);
  const port = await listenFixtureServer(server, requestedPort);
  try {
    const notice =
      '고정 시점의 검증 완료 일봉을 전용 원장에 복사하여 세션 직전 개장일 봉과 일치할 때 당일 1회 집행하며, 고정 이후 추가 수집한 일봉은 기존 전용 원장에 자동 반영되지 않습니다.';
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`http://127.0.0.1:${port}/settings/trading/strategy/1?strategy=kis-macd-chandelier`);
    await expect(page.getByRole('main')).toContainText('MACD 히스토그램 (12/26/9) · 샹들리에 ATR(14)×3');
    await expect(page.getByRole('main')).toContainText(notice);
    await expect(page.getByRole('main')).not.toContainText('5/20 교차');
    // sessionBounds가 2026~2027 공식 KRX 거래일만 허용하므로 확정 운영 거래일(2027-12-30)을 사용한다. (2028 KRX 달력 갱신 시 함께 상향 필요)
    await page.getByLabel('시작 (KST)').fill('2027-12-30T09:00');
    await page.getByLabel('종료 (KST)').fill('2027-12-30T11:00');
    await page.getByRole('button', { name: '한도·조건으로', exact: true }).click();
    await expect(page.getByRole('main')).toContainText('MACD 히스토그램 (12/26/9) · 샹들리에 ATR(14)×3');
    await page.getByRole('button', { name: '초안 저장 및 검토', exact: true }).click();
    await expect(page.getByRole('main')).toContainText(
      '저장 대상 005930 · MACD 히스토그램 (12/26/9) · 샹들리에 ATR(14)×3 · 2주',
    );
    await expect(page.getByRole('row', { name: /신호 규칙/ })).toContainText(
      'MACD 히스토그램 (12/26/9) · 샹들리에 ATR(14)×3',
    );
    await expect(page.getByRole('main')).toContainText(notice);
    await expect(page.getByRole('main')).not.toContainText('5/20');
    await page.getByRole('button', { name: '다음 실행 고정', exact: true }).click();
    await expect(page.getByText('고정 완료 · 실행 대기')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= 390)).toBe(true);
    const strat = store.tradingPlan('strategy')!.draft;
    expect(strat.fixed).toBe(true);
    const prepared = readPreparedRun(
      join(dir, 'trading-runs', 'strategy-' + strat.id, 'strategy-' + strat.runId + '.json'),
      'strategy',
    );
    expect('contractId' in prepared.config && prepared.config.rule).toEqual(rule);
    expect('contractId' in prepared.config && prepared.config.overlay).toEqual(overlay);
    expect(brokerCalls).toBe(0);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});


test('매매 설정 4탭 WAI-ARIA 도움말의 키보드 로빙·Escape 포커스 복귀·쓰기 0건을 검증한다', async ({ page }) => {
  const writes: string[] = [];
  await page.route('**/api/**', route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (['POST', 'PUT', 'DELETE'].includes(req.method())) writes.push(`${req.method()} ${path}`);
    if (path === '/api/state') return route.fulfill({ json: snapshot() });
    if (path === '/api/trading-settings') return route.fulfill({ json: { active: null, plans: {}, canFix: true } });
    return route.abort();
  });

  for (const route of ['/settings/trading', '/settings/trading/general', '/settings/trading/once/1', '/settings/trading/strategy/1']) {
    await page.goto(route);
    await waitForServerStateHydrated(page);
    const toggle = page.getByRole('button', { name: '매매 설정 사용방법', exact: true });
    await expect(toggle).toBeVisible();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(toggle).not.toHaveAttribute('aria-controls');
    await expect(page.getByRole('region', { name: '매매 설정 사용방법 도움말' })).toHaveCount(0);

    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const panelId = await toggle.getAttribute('aria-controls');
    expect(panelId).toBeTruthy();

    const region = page.getByRole('region', { name: '매매 설정 사용방법 도움말' });
    await expect(region).toBeVisible();
    await expect(region).toHaveAttribute('id', panelId!);

    const tabs = region.getByRole('tab');
    await expect(tabs).toHaveCount(4);
    await expect(region.locator('[role="tabpanel"]')).toHaveCount(4);
    await expect(tabs.nth(0)).toHaveAttribute('aria-selected', 'true');
    await expect(tabs.nth(0)).toHaveAttribute('tabindex', '0');
    await expect(tabs.nth(1)).toHaveAttribute('tabindex', '-1');

    // ArrowRight / End / ArrowRight 순환 / ArrowLeft / Home 로빙 탭인덱스
    await tabs.nth(0).focus();
    await page.keyboard.press('ArrowRight');
    await expect(tabs.nth(1)).toBeFocused();
    await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true');
    await expect(region.locator('[role="tabpanel"]').nth(0)).toBeHidden();
    await expect(region.locator('[role="tabpanel"]').nth(1)).toBeVisible();

    await page.keyboard.press('ArrowRight');
    await expect(tabs.nth(2)).toBeFocused();
    await expect(region).toContainText('내장 공휴일 스냅샷은 2026~2027년 기준');

    await page.keyboard.press('End');
    await expect(tabs.nth(3)).toBeFocused();
    await expect(tabs.nth(3)).toHaveAttribute('aria-selected', 'true');
    await expect(region).toContainText('비밀값·토큰·계좌번호·주문번호 0바이트');

    await page.keyboard.press('ArrowRight');
    await expect(tabs.nth(0)).toBeFocused();
    await page.keyboard.press('ArrowLeft');
    await expect(tabs.nth(3)).toBeFocused();
    await page.keyboard.press('Home');
    await expect(tabs.nth(0)).toBeFocused();

    // Escape 닫기 및 토글 버튼 포커스 복귀
    await page.keyboard.press('Escape');
    await expect(region).toHaveCount(0);
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(toggle).toBeFocused();
  }
  expect(writes).toEqual([]);
});

test('목차 허브 4카드 HUD(온라인·오프라인 미확인 분리)와 모든 뷰의 빠른 이동 링크 실존을 검증한다', async ({ page }) => {
  const { defaultOncePolicy } = await import('../../shared/trading-policy');
  const { planLimits } = await import('../../shared/trading-plan');
  const state = snapshot();
  state.risk = { maxOrder: 1_000_000, maxPosition: 4_000_000, dailyLoss: 300_000, halted: true };
  state.paperManualMaxQty = 6;
  state.strategies = [
    {
      id: 'kis-sma',
      name: '실시간 기본 SMA',
      environment: 'kis-paper',
      code: '005930',
      fast: 5,
      slow: 20,
      qty: 1,
      revision: 1,
      active: false,
      lastSignal: 'hold',
      lastTick: -1,
      rule: { kind: 'ma_crossover', maType: 'sma', fast: 5, slow: 20 },
    },
    {
      id: 'kis-daily',
      name: '확정 일봉 MACD',
      environment: 'kis-paper',
      code: '005930',
      fast: 5,
      slow: 20,
      qty: 1,
      revision: 1,
      active: false,
      lastSignal: 'hold',
      lastTick: -1,
      rule: { kind: 'macd_momentum', fastPeriod: 12, slowPeriod: 26, signalPeriod: 9, requireZeroLineAbove: false },
    },
    {
      id: 'kis-blocked',
      name: '다종목 차단',
      environment: 'kis-paper',
      code: '069500',
      fast: 5,
      slow: 20,
      qty: 1,
      revision: 1,
      active: false,
      lastSignal: 'hold',
      lastTick: -1,
      rule: { kind: 'dual_momentum', assets: ['069500', '005930'], safeAsset: null, lookbackDays: 60, rebalanceDays: 20 },
    },
  ];
  const driftedLimits = { ...planLimits(state), maxOrder: 500_000 };
  const oncePlan = {
    draft: {
      id: 'once-drift-1',
      fixed: false,
      limits: driftedLimits,
      terms: {
        kind: 'once' as const,
        date: '2099-01-05',
        code: '005930',
        orderType: 'limit' as const,
        maxQty: 2,
        maxAmount: 200_000,
        allowExistingHolding: false,
        cancelProbe: false,
        policy: defaultOncePolicy('2099-01-05'),
      },
    },
  };
  let offline = false;
  await page.route('**/api/state', route => (offline ? route.fulfill({ status: 503, json: {} }) : route.fulfill({ json: state })));
  await page.route('**/api/trading-settings', route =>
    route.fulfill({ json: { active: null, plans: { once: oncePlan }, canFix: true } }),
  );

  // 1) 온라인 상태 4카드 HUD 검증
  await page.goto('/settings/trading');
  const hud = page.getByRole('region', { name: '매매 설정 실행 준비 건전성 요약' });
  await expect(hud.getByLabel('공통 한도·긴급정지 게이트 카드')).toContainText('긴급정지 켜짐');
  await expect(hud.getByLabel('공통 한도·긴급정지 게이트 카드')).toContainText('수동 6주');
  await expect(hud.getByLabel('원장 모드·고정 가능 여부 카드')).toContainText('일반 디스크 원장 · 고정 가능');
  await expect(hud.getByLabel('저장 KIS 전략 호환 분포 카드')).toContainText('총 3개 (지원 2 · 차단 1)');
  await expect(hud.getByLabel('저장 KIS 전략 호환 분포 카드')).toContainText('실시간 SMA 1 · 확정 일봉 1 · KIS 차단 1');
  await expect(hud.getByLabel('초안·고정본·한도 드리프트 현황 카드')).toContainText('한도 변경 · 재저장 필요');

  // 2) 모든 뷰의 실제 로드 완료 후 빠른 이동 #id 링크 양성 건수·DOM 실존·포커스 이동 검증 (M2 · L4b)
  const routeChecks: { path: string; ready: () => ReturnType<typeof page.locator>; focusLinkName?: string; expectedFocusId?: string }[] = [
    {
      path: '/settings/trading',
      ready: () => page.getByRole('region', { name: '매매 설정 실행 준비 건전성 요약' }),
      focusLinkName: '설정 메뉴',
      expectedFocusId: 'ts-workflows',
    },
    {
      path: '/settings/trading/general',
      ready: () => page.getByLabel('주문당 수량 상한 (주)'),
      focusLinkName: '금액 한도',
      expectedFocusId: 'ts-general-risk',
    },
    {
      path: '/settings/trading/once/1',
      ready: () => page.getByRole('navigation', { name: '매매 설정 3단계 진행' }),
      focusLinkName: '사전 점검',
      expectedFocusId: 'ts-preflight',
    },
    {
      path: '/settings/trading/once/3',
      ready: () => page.locator('#ts-comparison'),
      focusLinkName: '변경 비교',
      expectedFocusId: 'ts-comparison',
    },
  ];
  for (const rc of routeChecks) {
    await page.goto(rc.path);
    await waitForServerStateHydrated(page);
    await expect(rc.ready()).toBeVisible();
    const anchorAudit = await page.evaluate(() => {
      const links = [...document.querySelectorAll('.ts-quick-nav a[href^="#"]')];
      const dead = links
        .map(a => a.getAttribute('href')?.replace(/^#/, '') ?? '')
        .filter(id => !id || !document.getElementById(id));
      return { total: links.length, dead };
    });
    expect(anchorAudit.total, `expected >0 hash links on ${rc.path}`).toBeGreaterThan(0);
    expect(anchorAudit.dead, `dead hash links on ${rc.path}`).toEqual([]);
    if (rc.focusLinkName && rc.expectedFocusId) {
      await page.getByRole('navigation', { name: '매매 설정 빠른 이동' }).getByRole('link', { name: rc.focusLinkName, exact: true }).click();
      await expect(page.locator(`#${rc.expectedFocusId}`)).toBeFocused();
    }
  }

  // 3) 오프라인(!available) 시 HUD와 목차 카드가 미확인으로 정직하게 분리됨
  offline = true;
  await page.goto('/settings/trading');
  await expect(hud.getByLabel('공통 한도·긴급정지 게이트 카드')).toContainText('미확인');
  await expect(hud.getByLabel('공통 한도·긴급정지 게이트 카드')).not.toContainText('긴급정지 꺼짐');
  await expect(hud.getByLabel('저장 KIS 전략 호환 분포 카드')).toContainText('미확인');
  await expect(hud.getByLabel('저장 KIS 전략 호환 분포 카드')).not.toContainText('0개');
  await expect(page.getByRole('link', { name: /일반 주문·위험/ })).toContainText('현재 한도 미확인');
});

test('실시간 Pre-flight(once·strategy)·달력 스냅샷 미확인 비차단·serverNow 무효 폴백·외부 데이터 집계 제외·추가 API 0건을 검증한다', async ({ page }) => {
  const epoch = Date.UTC(2026, 10, 29, 2, 0, 0); // 2026-11-29 11:00 KST
  const iso = new Date(epoch).toISOString();
  const state = snapshot();
  state.status.observedAt = iso;
  state.status.lastSuccessAt = iso;
  state.risk = { maxOrder: 150_000, maxPosition: 500_000, dailyLoss: 100_000, halted: false };
  state.paperManualMaxQty = 3;
  state.strategies = [
    {
      id: 'kis-sma-ok',
      name: '정상 SMA',
      environment: 'kis-paper',
      code: '005930',
      fast: 5,
      slow: 20,
      qty: 1,
      revision: 2,
      active: false,
      lastSignal: 'hold',
      lastTick: -1,
      rule: { kind: 'ma_crossover', maType: 'sma', fast: 5, slow: 20 },
    },
    {
      id: 'kis-vb-block',
      name: '차단 돌파',
      environment: 'kis-paper',
      code: '005930',
      fast: 5,
      slow: 20,
      qty: 1,
      revision: 1,
      active: false,
      lastSignal: 'hold',
      lastTick: -1,
      rule: { kind: 'volatility_breakout', k: 0.5, useAdaptiveNoise: false, noiseLookback: 20, trendMaPeriod: 20, holdDays: 1 },
    },
    {
      id: 'kis-sma-110',
      name: '장기 110 SMA',
      environment: 'kis-paper',
      code: '005930',
      fast: 5,
      slow: 110,
      qty: 1,
      revision: 1,
      active: false,
      lastSignal: 'hold',
      lastTick: -1,
      rule: { kind: 'ma_crossover', maType: 'sma', fast: 5, slow: 110 },
    },
  ];

  const unexpectedApis: string[] = [];
  const writes: string[] = [];
  let nullClock = false;
  await page.route('**/api/**', route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (['POST', 'PUT', 'DELETE'].includes(req.method())) writes.push(path);
    if (path === '/api/state') {
      const payload = structuredClone(state);
      if (nullClock) payload.status.observedAt = null;
      return route.fulfill({ json: payload });
    }
    if (path === '/api/trading-settings') return route.fulfill({ json: { active: null, plans: {}, canFix: true } });
    unexpectedApis.push(path);
    return route.abort();
  });

  // 1) once: 주말 / 2026·2027 공휴일 / 특별 개장일 / 정규 거래일 / 2028·2099 달력 스냅샷 미확인 비차단
  await page.goto('/settings/trading/once/1');
  const preflight = page.getByRole('region', { name: '실시간 사전 점검' });

  // 외부 데이터 미확인 항목: /data 딥링크 + 준비 완료 집계 제외 확인
  await expect(preflight).toContainText('외부 미확인 1건');
  await expect(preflight).toContainText('집계 제외');
  await expect(preflight.getByRole('link', { name: /데이터 상태\(\/data\)/ })).toHaveAttribute('href', '/data');

  // 주말(2026-11-28 토)
  await page.getByLabel('실행일 (KST)').fill('2026-11-28');
  await expect(preflight).toContainText('KST 주말입니다');
  await expect(preflight).toContainText('실효 교집합 시간창 없음');

  // 2026 공휴일(2026-12-25 성탄절) 및 2027 공휴일(2027-03-01 삼일절)
  await page.getByLabel('실행일 (KST)').fill('2026-12-25');
  await expect(preflight).toContainText('2026년 KRX 휴장일(공휴일)');
  await page.getByLabel('실행일 (KST)').fill('2027-03-01');
  await expect(preflight).toContainText('2027년 KRX 휴장일(공휴일)');

  // 과거일 + 확정 특별 개장일(2026-11-19 10:00~16:30) 및 2027 미발행 공지 특수일(2027-01-04 · 2027-11-18) 공지 확인 유도
  await page.getByLabel('실행일 (KST)').fill('2026-11-19');
  await expect(preflight).toContainText('특별 개장일(2026-11-19)');
  await expect(preflight).toContainText('10:00~16:30 KST');
  await expect(preflight).toContainText('과거 실행일 경고');

  await page.getByLabel('실행일 (KST)').fill('2027-01-04');
  await expect(preflight).toContainText('특별 개장일(2027-01-04) — 공식 정규장 공지를 확인해 입력하세요.');
  await expect(preflight).toContainText('특별 개장일(2027-01-04) 공식 정규장 공지 미입력');

  await page.getByLabel('실행일 (KST)').fill('2027-11-18');
  await expect(preflight).toContainText('특별 개장일(2027-11-18) — 공식 정규장 공지를 확인해 입력하세요.');
  await expect(preflight).toContainText('특별 개장일(2027-11-18) 공식 정규장 공지 미입력(Fail-Closed)');
  // [R3 Astra Minor 1] 공지 없는 2027-11-18에서 15:45~16:15 입력 시에도 09:00~15:30 공식 정규장 단정 없이 공지 미입력(Fail-Closed) 선행 유지
  await page.getByRole('button', { name: '한도·조건으로' }).click();
  await expect(page).toHaveURL(/\/settings\/trading\/once\/2$/);
  await page.getByText('지정가·시간·응답 정책', { exact: true }).click();
  await page.getByLabel('실행 개시 시각 (KST)').fill('15:45');
  await page.getByLabel('실행 마감 시각 (KST)').fill('16:15');
  await expect(preflight).toContainText('특별 개장일(2027-11-18) 공식 정규장 공지 미입력(Fail-Closed)');
  await expect(preflight).not.toContainText('09:00~15:30 KST');
  await page.getByRole('button', { name: '정책 기본값 복원' }).click();
  await page.goto('/settings/trading/once/1');

  // 2027년 정규 거래일(2027-05-10 월)
  await page.getByLabel('실행일 (KST)').fill('2027-05-10');
  await expect(preflight).toContainText('2027년 KRX 정규 거래일 (2027-05-10');

  // 2028-01-03 및 2099-01-05: 달력 스냅샷 미확인(2026~2027년 외) Fail-Closed 차단 패리티 표기 + 2단계 편집 이동 가능
  await page.getByLabel('실행일 (KST)').fill('2028-01-03');
  await expect(preflight).toContainText('달력 스냅샷 미확인(2026~2027년 외 — 휴장일 직접 확인 필요');
  await expect(preflight).toContainText('고정 차단(Fail-Closed)');
  await page.getByLabel('실행일 (KST)').fill('2099-01-05');
  await expect(preflight).toContainText('달력 스냅샷 미확인(2026~2027년 외 — 휴장일 직접 확인 필요');
  await expect(preflight).toContainText('고정 차단(Fail-Closed)');
  await page.getByRole('button', { name: '한도·조건으로' }).click();
  await expect(page).toHaveURL(/\/settings\/trading\/once\/2$/);
  await page.getByText('지정가·시간·응답 정책', { exact: true }).click();
  await expect(page.locator('p.muted', { hasText: '2026~2027년 KRX 스냅샷' })).toBeVisible();
  await expect(
    page.locator('p.muted', {
      hasText: '2027년 연초 개장일(2027-01-04)과 수능일(2027-11-18)은 KRX 공식 시간 공지를 확인해',
    }),
  ).toBeVisible();
  await page.getByText('지정가·시간·응답 정책', { exact: true }).click();

  // 2단계: 공통 한도 Math.min 실효 상한 + validOncePolicy 세부 위반(limitPrice > maxAmount) + 안전 프리셋 & 기본값 복원
  await page.getByLabel('승인 최대 수량 (주)').fill('5');
  await page.getByLabel('승인 주문대금 (원)').fill('250000');
  const caps = preflight.getByLabel('공통 한도 대비 실효 적용 상한');
  await expect(caps).toContainText('3주');
  await expect(caps).toContainText('150,000원');
  await expect(preflight).toContainText('승인 주문대금 20만원 이내 필요');

  await page.getByRole('button', { name: '상한 지정 현재가 (1주·10만원)' }).click();
  await expect(page.getByLabel('승인 최대 수량 (주)')).toHaveValue('1');
  await expect(page.getByLabel('승인 주문대금 (원)')).toHaveValue('100000');
  await page.getByLabel('승인 주문대금 (원)').fill('50000');
  await expect(preflight).toContainText('고정/상한 단가(100,000원)가 승인 주문대금(50,000원)을 초과합니다');

  await page.getByRole('button', { name: '정책 기본값 복원' }).click();
  await expect(preflight).toContainText('정책 조합 유효');

  // 2) strategy: 호환 분류(백테스트 전용 vs 주기 초과 구분 · L5b) + 기간 교집합 + maxOrderAmount > maxTotalAmount + 외부 데이터 2건 미확인
  await page.goto('/settings/trading/strategy/1?strategy=kis-vb-block');
  await expect(preflight).toContainText('KIS 계약 차단 · 백테스트 전용');
  await expect(preflight).toContainText('외부 미확인 2건');
  await expect(preflight.getByRole('link', { name: /일봉 현황\(\/data\)/ })).toHaveAttribute('href', '/data');

  await page.getByLabel('저장 KIS 전략').selectOption('kis-sma-110');
  await expect(preflight).toContainText('KIS 계약 차단 · 주기 초과');
  await expect(preflight).not.toContainText('KIS 계약 차단 · 백테스트 전용');

  await page.getByLabel('저장 KIS 전략').selectOption('kis-sma-ok');
  await expect(preflight).toContainText('실시간 기본 SMA');
  // 주말(2026-12-05 토 ~ 2026-12-06 일) 기간 -> 향후 평일 KRX 교집합 세션 없음
  await page.getByLabel('시작 (KST)').fill('2026-12-05T09:00');
  await page.getByLabel('종료 (KST)').fill('2026-12-06T15:00');
  await expect(preflight).toContainText('향후 평일 KRX 교집합 세션이 없습니다');

  // 2028년 범위 밖 기간 -> 달력 스냅샷 미확인(2026~2027년 외) Fail-Closed 차단 표시
  await page.getByLabel('시작 (KST)').fill('2028-01-03T09:00');
  await page.getByLabel('종료 (KST)').fill('2028-01-03T15:00');
  await expect(preflight).toContainText('달력 스냅샷 미확인(2026~2027년 외 — 휴장일 직접 확인 필요)');
  await expect(preflight).toContainText('고정이 차단됩니다(Fail-Closed)');

  await page.getByLabel('시작 (KST)').fill('2026-12-07T09:00');
  await page.getByLabel('종료 (KST)').fill('2026-12-07T15:00');
  await expect(preflight).toContainText('향후 평일 KRX 교집합 확인');
  await page.getByRole('button', { name: '한도·조건으로' }).click();
  await expect(page.getByRole('group', { name: '안전 프리셋 및 정책 복원' })).toBeVisible();
  await page.getByLabel('주문당 최대 금액 (원)').fill('300000');
  await page.getByLabel('매수·매도 합산 한도 (원)').fill('200000');
  await expect(preflight).toContainText('주문당 최대 금액(300,000원)이 매수·매도 합산 한도(200,000원)보다 큽니다');
  await page.getByRole('button', { name: '보수적 1회·10만원 매수 전용' }).click();
  await expect(page.getByLabel('주문당 최대 금액 (원)')).toHaveValue('100000');

  // 3) serverNow 무효(observedAt: null) -> 기준 시각 미확인 정직 표기 & NaN/Invalid Date 0건
  nullClock = true;
  await page.goto('/settings/trading/once/1');
  await expect(preflight).toContainText('기준 시각 미확인');
  await expect(page.locator('body')).not.toContainText('NaN');
  await expect(page.locator('body')).not.toContainText('Invalid Date');

  // 추가 API 요청 0건(/api/data/master, /api/data/daily 등 호출 없음) 및 쓰기 요청 0건 단언
  expect(unexpectedApis).toEqual([]);
  expect(writes).toEqual([]);
});

test('일반 한도(/general) 역전 경고, 미고정 초안 연쇄 영향 예고, 390x844 복귀 링크 ratio:1을 검증한다', async ({ page }) => {
  const { defaultOncePolicy } = await import('../../shared/trading-policy');
  const { planLimits } = await import('../../shared/trading-plan');
  const state = snapshot();
  const onceDraft = {
    draft: {
      id: 'unfixed-once',
      fixed: false,
      limits: planLimits(state),
      terms: {
        kind: 'once' as const,
        date: '2099-01-05',
        code: '005930',
        orderType: 'limit' as const,
        maxQty: 1,
        maxAmount: 100_000,
        allowExistingHolding: false,
        cancelProbe: false,
        policy: defaultOncePolicy('2099-01-05'),
      },
    },
  };
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.route('**/api/trading-settings', route =>
    route.fulfill({ json: { active: null, plans: { once: onceDraft }, canFix: true } }),
  );

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/settings/trading/general?from=paper&code=069500');

  // 모바일 390x844 로드 직후 복귀 링크 ratio: 1
  const backLink = page.getByRole('link', { name: '주문 입력으로 돌아가기' });
  await expect(backLink).toBeInViewport({ ratio: 1 });

  // 미고정 초안 연쇄 영향 예고는 복귀 링크 및 RiskLimitSettings 아래에 배치되어 표시
  const cascade = page.getByLabel('미고정 초안 연쇄 영향 안내');
  await expect(cascade).toContainText('다음 한정 실행');
  await expect(cascade).toContainText('limitsChanged');

  // maxOrder > maxPosition 및 dailyLoss > maxPosition 논리 역전 경고
  await page.getByLabel('종목별 최대 투자금 (원)', { exact: true }).fill('200000');
  await page.getByLabel('1회 주문 한도 (원)', { exact: true }).fill('500000');
  await page.getByLabel('공통 손실 한도 (원)', { exact: true }).fill('300000');
  const warn = page.getByLabel('한도 논리 역전 주의');
  await expect(warn).toContainText(
    '1회 주문 한도가 종목별 최대 투자금보다 큽니다. 매수 시 종목별 최대 투자금이 더 낮은 상한으로 작동해 1회 주문 한도 전액을 쓸 수 없습니다.',
  );
  await expect(warn).toContainText('공통 손실 한도가 종목별 최대 투자금보다 큽니다');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('3단계 Diff 변경 건수·하이라이트·기본 행 초기 접힘과 고정 파일 경로·기동 명령 복사(시크릿 0바이트)를 검증한다', async ({ page }) => {
  const { defaultOncePolicy } = await import('../../shared/trading-policy');
  const { planLimits } = await import('../../shared/trading-plan');
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          (window as unknown as { __copiedTexts?: string[] }).__copiedTexts ??= [];
          (window as unknown as { __copiedTexts: string[] }).__copiedTexts.push(text);
        },
      },
    });
  });

  const date = '2099-01-05';
  const limits = planLimits(snapshot());
  const nextTerms = {
    kind: 'once' as const,
    date,
    code: '069500',
    orderType: 'market' as const,
    maxQty: 2,
    maxAmount: 150_000,
    allowExistingHolding: false,
    cancelProbe: false,
    policy: defaultOncePolicy(date),
  };
  const prevTerms = {
    ...nextTerms,
    orderType: 'limit' as const,
    policy: { ...nextTerms.policy, priceMode: 'fixed' as const, limitPrice: 72_000, reconnects: 1 },
  };
  const plan = {
    draft: { terms: nextTerms, limits, id: 'fixed-demo-id', runId: 'fixed-run-id', fixed: true },
    previous: { terms: prevTerms, limits, id: 'older-id', fixed: true },
  };
  const writes: string[] = [];
  await page.route('**/api/**', route => {
    if (route.request().method() === 'POST') writes.push(route.request().url());
    if (route.request().url().endsWith('/api/state')) return route.fulfill({ json: snapshot() });
    if (route.request().url().endsWith('/api/trading-settings'))
      return route.fulfill({ json: { active: null, plans: { once: plan }, canFix: true } });
    return route.abort();
  });

  await page.goto('/settings/trading/once/3');
  const diffSummary = page.getByRole('group', { name: '변경 항목 요약' });
  await expect(diffSummary).toContainText('이전 고정본 대비 변경');
  await expect(page.locator('tr.ts-diff-row')).not.toHaveCount(0);
  await expect(page.getByRole('row', { name: /고정 단가/ })).toContainText('해제');
  await expect(page.getByRole('row', { name: /KIS 응답 대기/ })).toHaveCount(0);

  // 고정 파일 경로 및 기동 명령 복사 (npm start 통일 · 시크릿 0바이트 · M1)
  await page.getByText('다음 실행에 사용할 고정 파일').click();
  await expect(page.locator('.ts-cmd-note')).toContainText('.local/workspace.sqlite');
  await expect(page.locator('.ts-cmd-note')).toContainText('STOCK_PORT');
  await expect(page.locator('.ts-cmd-note')).toContainText('npm start');
  await expect(page.locator('.ts-cmd-note')).toContainText('KIS_WS_APPROVAL_KEY');
  await page.getByRole('button', { name: '고정 파일 경로 복사' }).click();
  await page.getByRole('button', { name: '기동 명령 예시 복사' }).click();
  const copiedList = await page.evaluate(
    () => (window as unknown as { __copiedTexts?: string[] }).__copiedTexts ?? [],
  );
  expect(copiedList[0]).toBe('trading-runs/approval-fixed-demo-id/approval-fixed-run-id.json');
  expect(copiedList[1]).toBe(
    'KIS_PAPER_APPROVAL_FILE=".local/trading-runs/approval-fixed-demo-id/approval-fixed-run-id.json" infisical secrets-manager run --env dev --path /kis -- npm start',
  );
  expect(copiedList[1]).not.toContain('npm run dev');
  expect(copiedList[1]).not.toContain('KIS_APP_SECRET');
  expect(writes).toEqual([]);
});

test('로컬 진단 백업(카나리 양성 대조·비밀값 0바이트·클립보드 실패 polite·undated·초기 실패 null/unknown)을 검증한다', async ({ page }) => {
  const CANARY = 'CANARY_TS_SECRET_7741';
  const epoch = Date.UTC(2026, 10, 28, 5, 30, 0);
  const iso = new Date(epoch).toISOString();
  const state = snapshot();
  state.status.observedAt = iso;
  state.status.lastSuccessAt = iso;
  state.journal = [{ id: 'j1', date: iso, code: '005930', text: `비공개 메모 ${CANARY}` }];
  state.orders = [
    {
      id: 'o1',
      requestId: `req-${CANARY}`,
      code: '005930',
      side: 'buy',
      qty: 1,
      price: 70_000,
      status: 'pending',
      createdAt: iso,
      source: 'manual',
      fee: 0,
    },
  ];
  state.events = [
    {
      id: 'e1',
      time: iso,
      level: 'info',
      title: '점검 이벤트',
      detail: `내부 상세 ${CANARY}`,
      read: false,
      environment: 'kis-paper',
    },
  ];
  state.connection.failure = { kind: 'network', message: `실패 상세 ${CANARY}` };

  await page.addInitScript(() => {
    let failClip = false;
    (window as unknown as { __clip?: string; __setClipFail?: (v: boolean) => void }).__setClipFail = v => {
      failClip = v;
    };
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          if (failClip) throw new Error('denied');
          (window as unknown as { __clip?: string }).__clip = text;
        },
      },
    });
  });

  let stateMode: 'live' | 'null-clock' | 'fail-500' = 'live';
  let settingsFail = false;
  const writes: string[] = [];
  await page.route('**/api/**', route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (['POST', 'PUT', 'DELETE'].includes(req.method())) writes.push(path);
    if (path === '/api/state') {
      if (stateMode === 'fail-500') return route.fulfill({ status: 500, json: { error: `오류 ${CANARY}` } });
      const payload = structuredClone(state);
      if (stateMode === 'null-clock') payload.status.observedAt = null;
      return route.fulfill({ json: payload });
    }
    if (path === '/api/trading-settings') {
      if (settingsFail) return route.fulfill({ status: 503, json: { error: `설정 오류 ${CANARY}` } });
      return route.fulfill({ json: { active: null, plans: {}, canFix: true } });
    }
    return route.abort();
  });

  // 1) 양성 대조: /api/state 응답 본문에 실제로 카나리가 포함되어 브라우저에 전달됨을 확인
  const stateRespPromise = page.waitForResponse(r => new URL(r.url()).pathname === '/api/state');
  await page.goto('/settings/trading');
  const stateRespText = await (await stateRespPromise).text();
  expect(stateRespText).toContain(CANARY);

  // 진단 JSON 다운로드: KST 타임스탬프 파일명 + 비밀값/카나리 0바이트
  const jsonDownloadPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: '진단 JSON 다운로드', exact: true }).click();
  const jsonDownload = await jsonDownloadPromise;
  expect(jsonDownload.suggestedFilename()).toMatch(/^gon-stock03-trading-settings-diagnostic-20261128-1430\d{2}\.json$/);
  const jsonText = await readFile((await jsonDownload.path())!, 'utf8');
  const parsed = JSON.parse(jsonText);
  expect(parsed.securityBoundary.secretBytesExported).toBe(0);
  expect(parsed.securityBoundary.additionalApiCalls).toBe(0);
  expect(parsed.clockValid).toBe(true);
  expect(jsonText).not.toContain(CANARY);

  // Markdown 요약 복사 성공 & 실패 시 aria-live="polite" (role="alert" 금지)
  await page.getByRole('button', { name: 'Markdown 요약 복사', exact: true }).click();
  const md = await page.evaluate(() => (window as unknown as { __clip?: string }).__clip ?? '');
  expect(md).toContain('GON Stock 매매 설정 진단 요약');
  expect(md).toContain('비밀값 0바이트 포함');
  expect(md).not.toContain(CANARY);
  await expect(page.locator('.ts-backup-panel .ts-live-note')).toHaveAttribute('aria-live', 'polite');

  await page.evaluate(() => (window as unknown as { __setClipFail?: (v: boolean) => void }).__setClipFail?.(true));
  await page.getByRole('button', { name: 'Markdown 요약 복사', exact: true }).click();
  await expect(page.locator('.ts-backup-panel .ts-live-note')).toContainText('클립보드 복사에 실패했습니다');
  await expect(page.locator('.ts-backup-panel [role="alert"]')).toHaveCount(0);
  await page.evaluate(() => (window as unknown as { __setClipFail?: (v: boolean) => void }).__setClipFail?.(false));

  // 2) serverNow 무효(observedAt: null) -> undated 파일명
  stateMode = 'null-clock';
  await page.goto('/settings/trading');
  const undatedPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: '진단 JSON 다운로드', exact: true }).click();
  const undatedDownload = await undatedPromise;
  expect(undatedDownload.suggestedFilename()).toBe('gon-stock03-trading-settings-diagnostic-undated.json');
  const undatedJson = JSON.parse(await readFile((await undatedDownload.path())!, 'utf8'));
  expect(undatedJson.clockValid).toBe(false);
  expect(undatedJson.exportedAtKst).toBe('기준 시각 미확인');

  // 3) 최초 /api/state 500 실패 -> JSON null/unknown, Markdown 미확인 (0/false/정상 단정 금지)
  stateMode = 'fail-500';
  await page.goto('/settings/trading');
  const offlineJsonPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: '진단 JSON 다운로드', exact: true }).click();
  const offlineJson = JSON.parse(await readFile((await (await offlineJsonPromise).path())!, 'utf8'));
  expect(offlineJson.snapshotState).toBe('unobserved');
  expect(offlineJson.available).toBe(false);
  expect(offlineJson.commonLimits.halted).toBeNull();
  expect(offlineJson.commonLimits.maxOrder).toBeNull();
  expect(offlineJson.kisStrategies.total).toBeNull();

  await page.getByRole('button', { name: 'Markdown 요약 복사', exact: true }).click();
  const offlineMd = await page.evaluate(() => (window as unknown as { __clip?: string }).__clip ?? '');
  expect(offlineMd).toContain('공통 한도·긴급정지: 미확인');
  expect(offlineMd).toContain('저장 KIS 전략 호환 분포: 미확인');
  expect(offlineMd).not.toContain(CANARY);

  // 4) /api/trading-settings 503 조회 실패 뷰에서도 로컬 진단 백업(dataState: 'failed') 동작 및 카나리 0바이트 검증 (L5a)
  stateMode = 'live';
  settingsFail = true;
  await page.goto('/settings/trading');
  await expect(page.getByRole('alert')).toContainText('매매 설정 조회 실패');
  const failedJsonPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: '진단 JSON 다운로드', exact: true }).click();
  const failedJsonText = await readFile((await (await failedJsonPromise).path())!, 'utf8');
  const failedJson = JSON.parse(failedJsonText);
  expect(failedJson.dataState).toBe('failed');
  expect(failedJson.ledger).toEqual({ mode: 'unknown', canFix: null });
  expect(failedJson.plans).toEqual({ once: null, strategy: null });
  expect(failedJson.securityBoundary.secretBytesExported).toBe(0);
  expect(failedJsonText).not.toContain(CANARY);

  await page.getByRole('button', { name: 'Markdown 요약 복사', exact: true }).click();
  const failedMd = await page.evaluate(() => (window as unknown as { __clip?: string }).__clip ?? '');
  expect(failedMd).toContain('매매 설정 조회 실패');
  expect(failedMd).not.toContain(CANARY);
  expect(writes).toEqual([]);
});

test('data.active 전용 읽기 전용 화면의 사용량 프로그레스 바·JSON 복사·단일 textbox 불변식을 검증한다', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          (window as unknown as { __activeCopied?: string }).__activeCopied = text;
        },
      },
    });
  });

  const active = {
    kind: 'strategy' as const,
    strategyId: 'test-kis',
    revision: 3,
    startsAt: '2099-01-05T00:00:00Z',
    endsAt: '2099-01-05T01:00:00Z',
    maxOrderAmount: 90_000,
    maxAttempts: 4,
    maxTotalAmount: 200_000,
    sellPolicy: 'deny' as const,
  };
  await page.route('**/api/state', route => route.fulfill({ json: snapshot() }));
  await page.route('**/api/trading-settings', route =>
    route.fulfill({ json: { active, plans: {}, canFix: false, usage: { attempts: 2, amount: 100_000 } } }),
  );

  await page.goto('/settings/trading');
  await expect(page.getByText('전용 실행 원장 · 읽기 전용')).toBeVisible();
  await expect(page.getByRole('group', { name: '전용 원장 누적 사용량' })).toBeVisible();
  await expect(page.getByRole('progressbar', { name: '전송 시도 사용률' })).toHaveAttribute('aria-valuenow', '50');
  await expect(page.getByRole('progressbar', { name: '누적 금액 사용률' })).toHaveAttribute('aria-valuenow', '50');

  // 원클릭 JSON 복사
  await page.getByRole('button', { name: '설정 JSON 복사' }).click();
  expect(await page.evaluate(() => (window as unknown as { __activeCopied?: string }).__activeCopied)).toBe(
    JSON.stringify(active),
  );

  // 진단 JSON 다운로드 시 전용 모드에서 plans를 0/none이 아닌 null로 정직 표기
  const dlPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: '진단 JSON 다운로드', exact: true }).click();
  const diagJson = JSON.parse(await readFile((await (await dlPromise).path())!, 'utf8'));
  expect(diagJson.ledger.mode).toBe('active-readonly');
  expect(diagJson.plans).toEqual({ once: null, strategy: null });

  // 다음 실행용 설정 보기 클릭 시 visible textbox는 정확히 1개
  await expect(page.getByRole('textbox')).toHaveCount(0);
  await page.getByRole('button', { name: '다음 실행용 설정 보기' }).click();
  await expect(page.getByRole('textbox')).toHaveCount(1);
  await expect(page.getByRole('textbox')).toHaveValue(JSON.stringify(active));
});

test('매매 설정 전 하위 뷰가 4뷰포트(320·390·768·1440px)에서 가로 오버플로 0px를 유지한다', async ({ page }) => {
  const { defaultOncePolicy } = await import('../../shared/trading-policy');
  const { planLimits } = await import('../../shared/trading-plan');
  const state = snapshot();
  const oncePlan = {
    draft: {
      id: 'vp-once',
      runId: 'vp-run',
      fixed: true,
      limits: planLimits(state),
      terms: {
        kind: 'once' as const,
        date: '2099-01-05',
        code: '005930',
        orderType: 'limit' as const,
        maxQty: 2,
        maxAmount: 200_000,
        allowExistingHolding: false,
        cancelProbe: false,
        policy: defaultOncePolicy('2099-01-05'),
      },
    },
  };
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.route('**/api/trading-settings', route =>
    route.fulfill({ json: { active: null, plans: { once: oncePlan }, canFix: true } }),
  );

  const viewports = [
    { width: 320, height: 740 },
    { width: 390, height: 844 },
    { width: 768, height: 1024 },
    { width: 1440, height: 960 },
  ];
  const routes: { path: string; ready: () => ReturnType<typeof page.locator> }[] = [
    { path: '/settings/trading', ready: () => page.getByRole('region', { name: '매매 설정 실행 준비 건전성 요약' }) },
    { path: '/settings/trading/general', ready: () => page.getByLabel('주문당 수량 상한 (주)') },
    { path: '/settings/trading/once/1', ready: () => page.getByRole('navigation', { name: '매매 설정 3단계 진행' }) },
    { path: '/settings/trading/once/3', ready: () => page.locator('#ts-comparison') },
  ];

  for (const vp of viewports) {
    await page.setViewportSize(vp);
    for (const route of routes) {
      await page.goto(route.path);
      await waitForServerStateHydrated(page);
      await expect(route.ready()).toBeVisible();
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect(overflow, `${route.path} @ ${vp.width}x${vp.height}`).toBeLessThanOrEqual(0);
    }
    // 도움말 열림 상태에서도 실제 로드 완료 후 오버플로 0px 검증 (M2)
    await page.goto('/settings/trading');
    await waitForServerStateHydrated(page);
    await expect(page.getByRole('region', { name: '매매 설정 실행 준비 건전성 요약' })).toBeVisible();
    await page.getByRole('button', { name: '매매 설정 사용방법', exact: true }).click();
    await expect(page.getByRole('region', { name: '매매 설정 사용방법 도움말' })).toBeVisible();
    const overflowWithHelp = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflowWithHelp, `help open @ ${vp.width}x${vp.height}`).toBeLessThanOrEqual(0);
  }
});

test('불가능 날짜(2026-02-30) RangeError 방어·serverNow 상한 가드·연휴 시작 전략 기간 교집합 탐색을 검증한다', async ({
  page,
}) => {
  const {
    MAX_VALID_SERVER_NOW_MS,
    buildFixedLaunchCommand,
    evaluateOncePreflight,
    formatServerFileStamp,
    formatServerNowKst,
    getValidServerNow,
    isValidCalendarDate,
  } = await import('../../src/pages/trading-settings-helpers');
  const { defaultOncePolicy } = await import('../../shared/trading-policy');

  // L1 & L2 순수 경계 검증
  expect(isValidCalendarDate('2026-02-30')).toBe(false);
  expect(isValidCalendarDate('2026-02-28')).toBe(true);
  expect(isValidCalendarDate('2024-02-29')).toBe(true);
  expect(isValidCalendarDate('2026-02-29')).toBe(false);

  for (const invalid of [0, -1, -1000, NaN, Infinity, -Infinity, 8.64e15, MAX_VALID_SERVER_NOW_MS + 1, null, undefined]) {
    expect(getValidServerNow(invalid)).toBeNull();
  }
  expect(getValidServerNow(MAX_VALID_SERVER_NOW_MS)).toBe(MAX_VALID_SERVER_NOW_MS);
  expect(() => formatServerFileStamp(MAX_VALID_SERVER_NOW_MS)).not.toThrow();
  expect(formatServerFileStamp(getValidServerNow(8.64e15))).toBe('undated');
  expect(formatServerNowKst(getValidServerNow(8.64e15))).toBe('기준 시각 미확인');

  // M1 전략 고정 명령 npm start 검증
  expect(buildFixedLaunchCommand('strategy', 'd1', 'r1')).toBe(
    'KIS_STRATEGY_CONTRACT_FILE=".local/trading-runs/strategy-d1/strategy-r1.json" infisical secrets-manager run --env dev --path /kis -- npm start',
  );

  // L1 불가능 날짜 sessionStorage 주입 -> 브라우저 RangeError 크래시 0건 + 차단 표시
  const chuseokEpoch = Date.UTC(2026, 8, 24, 0, 0, 0); // 2026-09-24 09:00 KST (추석 연휴 목요일)
  const chuseokIso = new Date(chuseokEpoch).toISOString();
  const state = snapshot();
  state.status.observedAt = chuseokIso;
  state.status.lastSuccessAt = chuseokIso;
  state.strategies = [
    {
      id: 'kis-chuseok-sma',
      name: '추석 교집합 SMA',
      environment: 'kis-paper',
      code: '005930',
      fast: 5,
      slow: 20,
      qty: 1,
      revision: 1,
      active: false,
      lastSignal: 'hold',
      lastTick: -1,
      rule: { kind: 'ma_crossover', maType: 'sma', fast: 5, slow: 20 },
    },
  ];
  const preflightBadDate = evaluateOncePreflight(
    {
      kind: 'once',
      date: '2026-02-30',
      code: '005930',
      orderType: 'limit',
      maxQty: 1,
      maxAmount: 100_000,
      allowExistingHolding: false,
      cancelProbe: false,
      policy: defaultOncePolicy('2026-02-30'),
    },
    state,
    true,
    chuseokEpoch,
  );
  expect(preflightBadDate.blockCount).toBeGreaterThan(0);

  const pageErrors: string[] = [];
  page.on('pageerror', err => pageErrors.push(err.message));

  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.route('**/api/trading-settings', route => route.fulfill({ json: { active: null, plans: {}, canFix: true } }));

  const badDraft = {
    base: null,
    terms: {
      kind: 'once' as const,
      date: '2026-02-30',
      code: '005930',
      orderType: 'limit' as const,
      maxQty: 1,
      maxAmount: 100_000,
      allowExistingHolding: false,
      cancelProbe: false,
      policy: defaultOncePolicy('2026-02-30'),
    },
  };
  await page.addInitScript(serialized => {
    sessionStorage.setItem('trading-draft-fixture-server-once', serialized);
  }, JSON.stringify(badDraft));

  await page.goto('/settings/trading/once/1');
  const preflight = page.getByRole('region', { name: '실시간 사전 점검' });
  await expect(preflight).toBeVisible();
  await expect(preflight).toContainText('유효하지 않은 날짜(2026-02-30)');
  await expect(preflight).toContainText('차단');

  await page.goto('/settings/trading/once/2');
  await expect(preflight).toContainText('유효하지 않은 날짜(2026-02-30)');

  // L3 추석 연휴 시작(2026-09-24~25 공휴일) + 후속 거래일(2026-09-28 월) 포함 -> warn 하향 없이 ok 교집합 확인
  await page.goto('/settings/trading/strategy/1?strategy=kis-chuseok-sma');
  await expect(page.getByRole('navigation', { name: '매매 설정 3단계 진행' })).toBeVisible();
  await page.getByLabel('시작 (KST)').fill('2026-09-24T09:00');
  await page.getByLabel('종료 (KST)').fill('2026-09-28T15:00');
  await expect(preflight).toContainText('향후 평일 KRX 교집합 확인 (2026-09-28 09:00~15:00 KST');
  await expect(preflight).not.toContainText('모두 2026년 KRX 공휴일입니다');

  // 연휴 공휴일(2026-09-24~25)에만 걸치는 기간 -> 백엔드 패리티에 맞춰 Fail-Closed 차단 표시
  await page.getByLabel('종료 (KST)').fill('2026-09-25T15:00');
  await expect(preflight).toContainText('모두 2026년 KRX 공휴일입니다');
  await expect(preflight).toContainText('고정이 차단됩니다(Fail-Closed)');

  // 2026→2027 연도 경계 연휴(2026-12-31 + 2027-01-01), 미공지 특수일(2027-01-04) 차단 및 확정 거래일(2027-01-05) 교집합
  await page.getByLabel('시작 (KST)').fill('2026-12-31T09:00');
  await page.getByLabel('종료 (KST)').fill('2027-01-01T15:00');
  await expect(preflight).toContainText('모두 2026~2027년 KRX 공휴일입니다');
  await expect(preflight).toContainText('고정이 차단됩니다(Fail-Closed)');

  await page.getByLabel('종료 (KST)').fill('2027-01-04T15:00');
  await expect(preflight).toContainText('특별 개장일(2027-01-04) 공식 정규장 공지 미입력');
  await expect(preflight).toContainText('고정이 차단됩니다(Fail-Closed)');

  await page.getByLabel('종료 (KST)').fill('2027-01-05T15:00');
  await expect(preflight).toContainText('향후 평일 KRX 교집합 확인 (2027-01-05 09:00~15:00 KST · 연휴·공휴일 이후 거래일 포함)');

  expect(pageErrors).toEqual([]);
});
