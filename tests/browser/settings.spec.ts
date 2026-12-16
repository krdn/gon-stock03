import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { snapshot } from '../snapshot';
import type { ConnectionFailure } from '../../shared/model';

test('settings shows missing injection separately from unverified authentication and balance', async ({ page }) => {
  await page.goto('/settings');
  await expect(page.getByRole('heading', { name: '모의 계좌 설정이 필요합니다' })).toBeVisible();
  await expect(page.getByLabel('서버 필수 설정 상태', { exact: true })).toContainText('미주입');
  await expect(page.getByLabel('KIS 인증 상태', { exact: true })).toContainText('미확인');
  await expect(page.getByLabel('모의 잔고 조회 상태', { exact: true })).toContainText('미조회');
  await page.getByRole('button', { name: '연결 설정 방법', exact: true }).click();
  await expect(page.getByText('KIS_APP_KEY', { exact: false }).first()).toBeVisible();
  await expect(page.locator('input[type=password], input[name*=key]')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '모의 잔고 조회' })).toBeDisabled();
  await expect(page.getByLabel('연결 복구 안내')).toContainText('Infisical');
  await expect(page.getByRole('heading', { name: '모의 잔고를 확인했습니다' })).toHaveCount(0);
});

test('settings keeps token and complete balance responses separate, suppresses old success while checking, and recovers', async ({ page }) => {
  await page.clock.install(); const state = snapshot();
  state.connection.configured = true; state.connection.injection = { phase: 'present', missing: [] };
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.route('**/api/kis/check', async route => {
    await gate;
    const now = new Date().toISOString();
    state.connection.checkStartedAt = now;
    state.connection.status = { ...state.connection.status, phase: 'ready', complete: true, observedAt: now, lastSuccessAt: now, pages: 2 };
    state.connection.connected = true; state.connection.balance = { cash: 123456, totalEquity: 123456, positions: [] };
    await route.fulfill({ json: { connection: state.connection, message: '전체 조회 확인' } });
  });
  await page.goto('/settings');
  await expect(page.getByRole('heading', { name: '모의 잔고를 조회하세요' })).toBeVisible();
  await expect(page.getByLabel('서버 필수 설정 상태', { exact: true })).toContainText('필수 값 있음');
  await expect(page.getByLabel('KIS 인증 상태', { exact: true })).toContainText('미확인');
  await page.getByRole('button', { name: '모의 잔고 조회' }).click();
  await expect(page.getByRole('button', { name: '모의 잔고 조회' })).toBeDisabled();
  await expect(page.getByLabel('모의 잔고 조회 상태', { exact: true })).toContainText('조회 중');
  state.connection.authentication = { phase: 'ready', lastSuccessAt: new Date().toISOString(), validUntil: new Date(Date.now() + 86_340_000).toISOString(), retryAt: null, failure: null };
  state.connection.status = { ...state.connection.status, phase: 'loading', pages: 1 };
  const polled = page.waitForResponse('**/api/state'); await page.clock.fastForward(3500); await polled;
  await expect(page.getByLabel('KIS 인증 상태', { exact: true })).toContainText('토큰 발급됨');
  await expect(page.getByLabel('모의 잔고 조회 상태', { exact: true })).toContainText('조회 중');
  await expect(page.getByRole('heading', { name: '모의 잔고를 확인했습니다' })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: '모의 계좌 잔고' })).toHaveCount(0);
  release();
  await expect(page.getByRole('heading', { name: '모의 잔고를 확인했습니다' })).toBeVisible();
  await expect(page.getByLabel('모의 잔고 조회 상태', { exact: true })).toContainText('전체 조회 확인');
  await expect(page.getByText('123,456원', { exact: true }).first()).toBeVisible();
  await expect(page.getByText('보유 종목 없음', { exact: true })).toBeVisible();

  let releaseAgain!: () => void; const again = new Promise<void>(resolve => { releaseAgain = resolve; });
  await page.route('**/api/kis/check', async route => { await again; state.connection.status = { ...state.connection.status, phase: 'error', complete: false, error: '네트워크 실패' }; state.connection.failure = { kind: 'network', message: '네트워크 실패' }; await route.fulfill({ status: 400, json: { error: '네트워크 실패' } }); });
  await page.getByRole('button', { name: '모의 잔고 조회' }).click();
  await expect(page.locator('.settings-progress')).toHaveText('서버의 조회 진행 상태를 기다리고 있습니다.');
  const oldSnapshot = page.waitForResponse('**/api/state'); await page.clock.fastForward(3500); await oldSnapshot;
  await expect(page.getByRole('heading', { name: '모의 잔고를 확인했습니다' })).toHaveCount(0);
  await expect(page.getByText('이전 조회 잔고', { exact: true })).toBeVisible();
  releaseAgain();
  await expect(page.getByLabel('연결 복구 안내')).toContainText('네트워크');
  await expect(page.getByText('123,456원', { exact: true }).first()).toBeVisible();
});

const failures: [ConnectionFailure['kind'], string, string][] = [
  ['missing', '미주입', 'Infisical'], ['invalid', '설정 형식 오류', '8자리'],
  ['expired', '만료·갱신 필요', '다시 조회'], ['permission', '인증·권한 거부', '서비스 신청'],
  ['rate-limit', '호출 제한', '기다린 뒤'], ['network', '네트워크 오류', '네트워크'],
  ['upstream', 'KIS 서비스 오류', '서비스 상태'], ['contract', '응답 확인 불가', '전체 잔고'],
  ['rejected', '요청 거부', '모의 계좌'],
];
for (const [kind, label, guidance] of failures) test(`settings explains ${kind} recovery without inventing a zero balance`, async ({ page }) => {
  const state = snapshot(); state.connection.failure = { kind, message: '안전한 오류 메시지' };
  state.connection.status.phase = 'error'; state.connection.status.error = state.connection.failure.message;
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.goto('/settings');
  await expect(page.getByLabel('연결 복구 안내')).toContainText(label);
  await expect(page.getByLabel('연결 복구 안내')).toContainText(guidance);
  await expect(page.getByText('보유 종목 없음', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: '모의 잔고를 확인했습니다' })).toHaveCount(0);
  await expect(page.locator('body')).not.toContainText('fixture-secret');
});

test('settings expires token evidence locally and hides positive stages when the local server is unavailable', async ({ page }) => {
  await page.clock.install(); const state = snapshot(); let offline = false;
  state.connection.configured = true; state.connection.injection = { phase: 'present', missing: [] };
  state.connection.authentication = { phase: 'ready', lastSuccessAt: new Date().toISOString(), validUntil: new Date(Date.now() + 1000).toISOString(), retryAt: null, failure: null };
  await page.route('**/api/state', route => offline ? route.abort() : route.fulfill({ json: state }));
  await page.goto('/settings'); await expect(page.getByLabel('KIS 인증 상태', { exact: true })).toContainText('토큰 발급됨');
  await page.clock.fastForward(2000);
  await expect(page.getByLabel('KIS 인증 상태', { exact: true })).toContainText('만료·갱신 필요');
  offline = true; await page.clock.fastForward(3500);
  await expect(page.getByLabel('KIS 인증 상태', { exact: true })).toContainText('서버 상태 확인 필요');
  await expect(page.getByLabel('서버 필수 설정 상태', { exact: true })).toContainText('서버 상태 확인 필요');
  await expect(page.getByRole('button', { name: '모의 잔고 조회' })).toBeDisabled();
});

test('settings keeps GET recovery open during a hung check and bounds browser waiting without resending', async ({ page }) => {
  await page.clock.install();
  const state = snapshot(); let posts = 0, offline = false;
  let serverTime = Date.now() + 180_000;
  await page.route('**/api/state', route => {
    const now = new Date(++serverTime).toISOString();
    state.status.observedAt = now; state.status.lastSuccessAt = now;
    return offline ? route.abort() : route.fulfill({ json: state });
  });
  await page.route('**/api/kis/check', () => { posts++; });
  await page.goto('/settings');
  await expect(page.getByRole('button', { name: '모의 잔고 조회' })).toBeEnabled();
  await page.getByRole('button', { name: '모의 잔고 조회' }).click();
  await expect(page.getByRole('button', { name: '서버 상태 새로고침' })).toBeEnabled();
  await page.getByRole('button', { name: '서버 상태 새로고침' }).click();
  await expect(page.getByText('외부 KIS 호출 없음', { exact: false })).toBeVisible();
  serverTime += 125_001;
  await page.clock.fastForward(125_001);
  await expect(page.getByRole('alert')).toContainText('응답 확인 지연');
  await expect(page.getByRole('button', { name: '모의 잔고 조회' })).toBeEnabled();
  expect(posts).toBe(1);
  offline = true; await page.getByRole('button', { name: '서버 상태 새로고침' }).click();
  await expect(page.getByRole('button', { name: '모의 잔고 조회' })).toBeDisabled();
  offline = false; await page.getByRole('button', { name: '서버 상태 새로고침' }).click();
  await expect(page.getByRole('button', { name: '모의 잔고 조회' })).toBeEnabled();
});

test('settings uses server time for cooldown and shows server identity', async ({ page }) => {
  const start = Date.now(); await page.clock.install({ time: start });
  const state = snapshot();
  state.connection.authentication.retryAt = new Date(start + 3600_000 + 60_000).toISOString();
  state.status.observedAt = new Date(start + 3600_000).toISOString();
  state.status.lastSuccessAt = state.status.observedAt;
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.goto('/settings');
  await page.getByText('서버·인증 상세 정보', { exact: true }).click();
  await expect(page.getByLabel('실행 서버 식별')).toContainText('fixture-');
  await expect(page.getByRole('heading', { name: '인증 갱신을 기다리고 있습니다' })).toBeVisible();
  await expect(page.locator('#settings-retry')).toContainText('60초');
  await expect(page.getByRole('button', { name: '모의 잔고 조회' })).toBeDisabled();
  state.status.observedAt = new Date(start + 3600_000 + 60_001).toISOString();
  state.status.lastSuccessAt = state.status.observedAt;
  await page.clock.fastForward(60_001);
  await expect(page.getByRole('button', { name: '모의 잔고 조회' })).toBeEnabled();
});

test('authentication failure keeps its recovery action visible throughout the retry cooldown', async ({ page }) => {
  const start = Date.now();
  await page.clock.install({ time: start });
  const state = snapshot();
  let observed = start;
  state.connection.configured = true;
  state.connection.injection = { phase: 'present', missing: [] };
  state.connection.authentication = {
    phase: 'error', lastSuccessAt: null, validUntil: null, retryAt: new Date(start + 60_000).toISOString(),
    failure: { kind: 'permission', message: '모의 인증 권한이 없습니다.' },
  };
  const posts: string[] = [];
  page.on('request', req => { if (req.method() === 'POST') posts.push(req.url()); });
  await page.route('**/api/state', route => {
    state.status.observedAt = state.status.lastSuccessAt = new Date(observed).toISOString();
    return route.fulfill({ json: state });
  });
  await page.goto('/settings');
  const recovery = page.getByLabel('연결 복구 안내');
  const check = page.getByRole('button', { name: '모의 잔고 조회' });
  await expect(recovery.getByRole('heading', { name: '인증·권한 거부' })).toBeVisible();
  await expect(recovery).toContainText('서비스 신청');
  await expect(page.locator('#settings-retry')).toContainText('60초');
  await expect(check).toBeDisabled();
  await page.getByRole('button', { name: '서버 상태 새로고침' }).click();
  await expect(page.getByLabel('새로고침 결과')).toContainText('외부 KIS 호출 없음');
  await page.clock.fastForward(5001);
  await expect(page.getByLabel('새로고침 결과')).toBeEmpty();
  await expect(recovery).toContainText('서비스 신청');
  observed += 60_001;
  await page.clock.fastForward(60_001);
  await expect(check).toBeEnabled();
  await expect(recovery).toContainText('서비스 신청');
  expect(posts).toEqual([]);
});

test('settings identifies a restarted server, shows progress and expires complete money after 60 seconds', async ({ page }) => {
  const start = Date.now(); await page.clock.install({ time: start });
  const state = snapshot(); let serverTime = start;
  state.connection.status.phase = 'loading'; state.connection.status.pages = 2;
  state.connection.checkStartedAt = new Date(start - 15_000).toISOString();
  await page.route('**/api/state', route => {
    state.status.observedAt = new Date(serverTime).toISOString(); state.status.lastSuccessAt = state.status.observedAt;
    return route.fulfill({ json: state });
  });
  await page.goto('/settings');
  await expect(page.locator('.settings-progress')).toContainText('경과 15초');
  await expect(page.locator('.settings-progress')).toContainText('확인한 페이지: 2');
  await expect(page.getByRole('button', { name: '서버 상태 새로고침' })).toBeEnabled();
  state.instanceId = 'restarted-server'; state.startedAt = new Date(start + 1000).toISOString();
  state.connection.status = { ...state.connection.status, phase: 'ready', complete: true, lastSuccessAt: new Date(start).toISOString(), observedAt: new Date(start).toISOString() };
  state.connection.connected = true; state.connection.balance = { cash: 9876, totalEquity: 9876, positions: [] };
  await page.getByRole('button', { name: '서버 상태 새로고침' }).click();
  await page.getByText('서버·인증 상세 정보', { exact: true }).click();
  await expect(page.getByLabel('실행 서버 식별')).toContainText('restarte');
  await expect(page.getByRole('alert')).toContainText('서버가 다시 시작');
  await expect(page.getByText('조회 완료', { exact: true })).toBeVisible();
  serverTime += 60_001; await page.clock.fastForward(60_001);
  await expect(page.getByText('이전 조회 잔고', { exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: '잔고를 다시 조회하세요' })).toBeVisible();
  await expect(page.getByText('9,876원', { exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: '모의 잔고를 확인했습니다' })).toHaveCount(0);
});


test('settings puts the recovery action in the mobile viewport and supports keyboard disclosure', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 740 });
  const state = snapshot();
  state.connection.injection = { phase: 'invalid', missing: [] };
  const posts: string[] = [];
  page.on('request', request => { if (request.method() === 'POST') posts.push(request.url()); });
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.goto('/settings');
  const guide = page.getByRole('button', { name: '연결 설정 방법' });
  const check = page.getByRole('button', { name: '모의 잔고 조회' });
  await expect(page.locator('.top-actions')).toContainText('KIS 모의 계좌');
  await expect(page.getByLabel('연결 복구 안내')).toContainText('8자리');
  await expect(check).toBeDisabled();
  await expect(guide).toBeInViewport({ ratio: 1 });
  await guide.focus();
  await page.keyboard.press('Enter');
  await expect(guide).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByRole('heading', { name: '모의 계좌 연결 방법' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
  await page.keyboard.press('Space');
  await expect(guide).toBeFocused();
  await expect(page.getByRole('heading', { name: '모의 계좌 연결 방법' })).toBeHidden();

  state.connection.injection = { phase: 'present', missing: [] };
  state.connection.configured = true;
  await page.getByRole('button', { name: '서버 상태 새로고침' }).click();
  await expect(page.getByLabel('새로고침 결과')).toContainText('외부 KIS 호출 없음');
  await expect(check).toBeEnabled();
  expect(posts).toEqual([]);
});

test('a stale balance keeps authentication and dated holdings legible on a narrow screen', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 740 });
  const state = snapshot();
  const lastSuccessAt = new Date(Date.now() - 120_000).toISOString();
  state.connection.injection = { phase: 'present', missing: [] };
  state.connection.authentication = { phase: 'ready', lastSuccessAt, validUntil: new Date(Date.now() + 3600_000).toISOString(), retryAt: null, failure: null };
  state.connection.status = { ...state.connection.status, phase: 'stale', complete: true, lastSuccessAt };
  state.connection.balance = { cash: 22000, totalEquity: 22000, positions: [{ code: '000001', name: '테스트 종목', qty: 2, average: 1800, price: null }] };
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.goto('/settings');
  await expect(page.getByRole('heading', { name: '잔고를 다시 조회하세요' })).toBeVisible();
  await expect(page.getByRole('button', { name: '모의 잔고 조회' })).toBeInViewport({ ratio: 1 });
  await expect(page.getByLabel('KIS 인증 상태', { exact: true })).toContainText('토큰 발급됨');
  const account = page.locator('.settings-balance');
  await expect(account.locator('time')).toHaveAttribute('datetime', lastSuccessAt);
  await expect(account).toContainText('이전 조회 잔고');
  await expect(account).toContainText('2주');
  await expect(account).toContainText('평가 불가');
  const detail = page.getByText('서버·인증 상세 정보', { exact: true });
  await expect(page.getByLabel('실행 서버 식별')).toBeHidden();
  await detail.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByLabel('실행 서버 식별')).toBeVisible();
  await expect(page.locator('.settings-technical')).toContainText('주입 출처 미확인');
  await page.keyboard.press('Space');
  await expect(page.getByLabel('실행 서버 식별')).toBeHidden();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
});

test('settings keeps the guide and local refresh together when returning from trading settings', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const state = snapshot();
  state.connection.injection = { phase: 'missing', missing: ['KIS_CANO'] };
  const writes: string[] = [];
  page.on('request', req => { if (req.method() !== 'GET') writes.push(req.url()); });
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.goto('/settings');
  const guide = page.getByRole('button', { name: '연결 설정 방법' });
  const refresh = page.getByRole('button', { name: '로컬 서버 상태 새로고침' });
  await expect(page.getByLabel('연결 복구 안내')).toContainText('필수 값 1개');
  const historyLength = await page.evaluate(() => history.length);
  await guide.focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/settings\?guide=setup$/);
  await expect(page.locator('#connection-guide h3')).toBeInViewport({ ratio: 1 });
  await expect(page.locator('#connection-guide')).toContainText('KIS_CANO');
  await expect(page.locator('#connection-guide')).not.toContainText('KIS_APP_SECRET');
  await expect(refresh).toBeInViewport({ ratio: 1 });
  await expect(page.getByLabel('모의 잔고 조회 상태', { exact: true })).toBeInViewport({ ratio: 1 });
  await refresh.focus();
  await page.keyboard.press('Space');
  await expect(page.getByLabel('새로고침 결과')).toContainText('외부 KIS 호출 없음');
  await page.reload();
  await expect(guide).toHaveAttribute('aria-expanded', 'true');
  await page.locator('main').getByRole('link', { name: '매매 설정', exact: true }).click();
  await expect(page).toHaveURL(/\/settings\/trading$/);
  await page.goBack();
  await expect(guide).toHaveAttribute('aria-expanded', 'true');
  await guide.focus();
  await page.keyboard.press('Space');
  await expect(page).toHaveURL(/\/settings$/);
  await expect(guide).toBeFocused();
  expect(await page.evaluate(() => history.length)).toBe(historyLength + 1);
  expect(writes).toEqual([]);
});

test('partial balance explains the recovery action and identifies the previous full balance', async ({ page }) => {
  const state = snapshot();
  state.connection.injection = { phase: 'present', missing: [] };
  state.connection.status = { ...state.connection.status, phase: 'partial', pages: 1 };
  state.connection.failure = { kind: 'network', message: '예시 네트워크 오류' };
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.goto('/settings');
  const recovery = page.getByLabel('연결 복구 안내');
  await expect(recovery).toContainText('잔고 일부 수신 · 네트워크 오류');
  await expect(recovery).toContainText('다시 조회하세요');
  await expect(recovery).toContainText('아직 전체 조회 잔고가 없습니다');
  await expect(page.locator('.settings-balance')).toHaveCount(0);

  const previousTime = new Date(Date.now() - 120_000).toISOString();
  state.connection.status.lastSuccessAt = previousTime;
  state.connection.balance = { cash: 22000, totalEquity: 22000, positions: [] };
  await page.getByRole('button', { name: '로컬 서버 상태 새로고침' }).click();
  await expect(recovery).toContainText('표시 금액은 이전 전체 조회 기준');
  await expect(page.locator('.settings-balance')).toContainText('22,000원');
  await expect(page.locator('.settings-balance time')).toHaveAttribute('datetime', previousTime);
  await expect(page.getByRole('button', { name: 'KIS 모의 잔고 조회' })).toBeEnabled();
});

test('local refresh feedback stays accurate when the next poll loses the server', async ({ page }) => {
  await page.clock.install();
  const state = snapshot();
  let offline = false;
  await page.route('**/api/state', route => offline ? route.abort() : route.fulfill({ json: state }));
  await page.goto('/settings');
  const refresh = page.getByRole('button', { name: '로컬 서버 상태 새로고침' });
  await expect(page.getByRole('heading', { name: '모의 잔고를 조회하세요' })).toBeVisible();
  await refresh.click();
  const feedback = page.getByLabel('새로고침 결과');
  await expect(feedback).toContainText('로컬 서버 상태를 확인했습니다.');
  offline = true;
  await page.clock.fastForward(3001);
  await expect(page.getByRole('heading', { name: '로컬 서버 연결을 확인하세요' })).toBeVisible();
  await expect(feedback).toBeEmpty();
  await refresh.click();
  await expect(feedback).toContainText('로컬 서버 상태를 확인하지 못했습니다.');
  await expect(page.getByRole('button', { name: 'KIS 모의 잔고 조회' })).toBeDisabled();
});

test('emergency halt remains usable while a balance check is pending without unlocking busy early', async ({ page }) => {
  const state = snapshot();
  state.connection.configured = true;
  state.connection.injection = { phase: 'present', missing: [] };
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.route('**/api/kis/check', async route => {
    await gate;
    const now = new Date().toISOString();
    state.connection.status = { ...state.connection.status, phase: 'ready', complete: true, observedAt: now, lastSuccessAt: now, pages: 1 };
    state.connection.connected = true;
    await route.fulfill({ json: { connection: state.connection, message: '전체 조회 확인' } });
  });
  await page.route('**/api/risk/halt', route => {
    state.risk.halted = true;
    state.revision++;
    return route.fulfill({ json: {} });
  });
  await page.goto('/settings');
  await page.getByRole('button', { name: 'KIS 모의 잔고 조회' }).click();
  await expect(page.getByRole('button', { name: 'KIS 모의 잔고 조회' })).toBeDisabled();
  await page.getByRole('navigation').getByRole('link', { name: '위험관리', exact: true }).click();
  const haltButton = page.getByRole('button', { name: '신규 주문 긴급정지', exact: true });
  await expect(haltButton).toBeEnabled();
  await haltButton.click();
  await expect(page.getByRole('button', { name: '신규 주문 허용', exact: true })).toBeVisible();
  await page.getByRole('navigation').getByRole('link', { name: '연결·설정', exact: true }).click();
  await expect(page.getByRole('button', { name: 'KIS 모의 잔고 조회' })).toBeDisabled();
  release();
  await expect(page.getByRole('button', { name: 'KIS 모의 잔고 조회' })).toBeEnabled();
});

test('valid balance with naturally expired token avoids stale-balance contradiction and cooldown wording', async ({ page }) => {
  const state = snapshot();
  const now = new Date().toISOString();
  state.connection.configured = true;
  state.connection.injection = { phase: 'present', missing: [] };
  state.connection.connected = true;
  state.connection.status = { ...state.connection.status, phase: 'ready', complete: true, observedAt: now, lastSuccessAt: now, pages: 1 };
  state.connection.balance = { cash: 50000, totalEquity: 50000, positions: [] };
  state.connection.authentication = { phase: 'expired', lastSuccessAt: now, validUntil: now, retryAt: null, failure: { kind: 'expired', message: '만료' } };
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.goto('/settings');
  const recovery = page.getByLabel('연결 복구 안내');
  await expect(recovery).toContainText('아래 잔고는 최근 전체 조회 기준입니다.');
  await expect(recovery).toContainText('다시 조회');
  await expect(recovery).not.toContainText('이전 전체 조회 기준');
  await expect(recovery).not.toContainText('대기 시각');
  await expect(page.getByText('조회 완료', { exact: true })).toBeVisible();
});

test('starting kis check clears prior page count and preserves server restart alert', async ({ page }) => {
  const state = snapshot();
  const now = new Date().toISOString();
  state.connection.configured = true;
  state.connection.injection = { phase: 'present', missing: [] };
  state.connection.connected = true;
  state.connection.checkStartedAt = now;
  state.connection.status = { ...state.connection.status, phase: 'ready', complete: true, observedAt: now, lastSuccessAt: now, pages: 3 };
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.route('**/api/kis/check', async route => {
    await gate;
    state.instanceId = 'restarted-after-check';
    state.revision = 1;
    await route.fulfill({ json: { connection: state.connection, message: 'KIS 모의 잔고 조회를 확인했습니다.' } });
  });
  await page.goto('/settings');
  const accountStrip = page.getByRole('group', { name: 'KIS 계좌 상태', exact: true });
  await expect(accountStrip).toContainText('3페이지');
  await page.getByRole('button', { name: 'KIS 모의 잔고 조회' }).click();
  await expect(accountStrip).toContainText('0페이지');
  release();
  await expect(page.getByRole('alert')).toContainText('서버가 다시 시작');
});

test('settings preserves decimal average prices, renders balance evaluation summary, per-holding metrics, and links', async ({ page }) => {
  const state = snapshot();
  const now = new Date().toISOString();
  state.connection.configured = true;
  state.connection.injection = { phase: 'present', missing: [] };
  state.connection.connected = true;
  state.connection.authentication = { phase: 'ready', lastSuccessAt: now, validUntil: new Date(Date.now() + 3_600_000).toISOString(), retryAt: null, failure: null };
  state.connection.status = { ...state.connection.status, phase: 'ready', complete: true, observedAt: now, lastSuccessAt: now, pages: 1 };
  state.connection.balance = {
    cash: 1_000_000,
    totalEquity: 2_390_000,
    positions: [
      { code: '069500', name: 'KODEX 200', qty: 10, sellable: 8, average: 77732.5, price: 80_000 },
      { code: '005930', name: '삼성전자', qty: 3, sellable: 0, average: 193_530, price: 190_000 },
      { code: '000660', name: 'SK하이닉스', qty: 1, average: 100_000.2, price: 100_000 },
    ],
  };
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.goto('/settings');

  const summary = page.getByLabel('모의 계좌 평가 요약', { exact: true });
  await expect(summary).toContainText('총 평가자산');
  await expect(summary).toContainText('2,470,000원');
  await expect(summary).toContainText('주식·ETF 평가액');
  await expect(summary).toContainText('1,470,000원');
  await expect(summary).toContainText('보유 평가손익');
  await expect(summary.locator('dd.up')).toHaveText('+12,085원');
  await expect(summary).toContainText('KIS 총평가액 (참고)');
  await expect(summary).toContainText('2,390,000원');

  const holdings = page.locator('.settings-holdings li');
  await expect(holdings).toHaveCount(3);

  const kodex = holdings.nth(0);
  await expect(kodex).toContainText('77,732.5원');
  await expect(kodex).not.toContainText('77,733원');
  await expect(kodex).toContainText('800,000원');
  await expect(kodex.locator('dd.up')).toHaveText('+22,675원');
  await expect(kodex).toContainText('주문가능 수량');
  await expect(kodex.locator('dl > div', { hasText: '주문가능 수량' }).locator('dd')).toHaveText('8주');
  await expect(kodex.getByRole('link', { name: '모의 매매 ↗' })).toHaveAttribute('href', '/paper?code=069500');

  const samsung = holdings.nth(1);
  await expect(samsung).toContainText('193,530원');
  await expect(samsung).toContainText('570,000원');
  await expect(samsung.locator('dd.down')).toHaveText('-10,590원');
  await expect(samsung).toContainText('주문가능 수량');
  await expect(samsung.locator('dl > div', { hasText: '주문가능 수량' }).locator('dd')).toHaveText('0주');
  await expect(samsung.getByRole('link', { name: '모의 매매 ↗' })).toHaveAttribute('href', '/paper?code=005930');

  const hynix = holdings.nth(2);
  const hynixPnl = hynix.locator('dl > div', { hasText: '평가손익' }).locator('dd');
  await expect(hynixPnl).toHaveText('0원');
  await expect(hynixPnl).not.toHaveClass(/up|down/);
  await expect(hynix.locator('dl > div', { hasText: '주문가능 수량' })).toHaveCount(0);

  const balanceLinks = page.locator('.settings-balance-links');
  await expect(balanceLinks.getByRole('link', { name: '포트폴리오 상세 ↗' })).toHaveAttribute('href', '/portfolio');
  await expect(balanceLinks.getByRole('link', { name: 'KIS 주문 대조 ↗' })).toHaveAttribute('href', '/paper');

  // Unpriced holding renders '평가 불가' across summary and holding evaluation fields.
  state.connection.balance = {
    cash: 500_000,
    totalEquity: 500_000,
    positions: [{ code: '069500', name: 'KODEX 200', qty: 2, average: 77732.5, price: null }],
  };
  await page.getByRole('button', { name: '로컬 서버 상태 새로고침' }).click();
  await expect(summary.locator('div', { hasText: '총 평가자산' }).locator('dd')).toHaveText('평가 불가');
  await expect(summary.locator('div', { hasText: '주식·ETF 평가액' }).locator('dd')).toHaveText('평가 불가');
  await expect(summary.locator('div', { hasText: '보유 평가손익' }).locator('dd')).toHaveText('평가 불가');
  await expect(summary.locator('div', { hasText: 'KIS 총평가액 (참고)' }).locator('dd')).toContainText('500,000원');
  const unpricedRow = page.locator('.settings-holdings li').first();
  await expect(unpricedRow).toContainText('77,732.5원');
  await expect(unpricedRow.locator('dl > div', { hasText: '평가액' }).locator('dd')).toHaveText('평가 불가');
  await expect(unpricedRow.locator('dl > div', { hasText: '평가손익' }).locator('dd')).toHaveText('평가 불가');
});

test('settings renders workspace diagnostic hub cards, navigation links, and offline fallback', async ({ page }) => {
  const state = snapshot();
  const now = new Date().toISOString();
  let offline = false;
  state.connection.configured = true;
  state.connection.injection = { phase: 'present', missing: [] };
  state.connection.authentication = { phase: 'ready', lastSuccessAt: now, validUntil: new Date(Date.now() + 3_600_000).toISOString(), retryAt: null, failure: null };
  state.realtime = {
    phase: 'ready',
    required: true,
    ordersAllowed: true,
    message: '실시간 대조 완료',
    code: '005930',
    lastQuoteAt: now,
    lastNoticeAt: null,
    reconciledAt: now,
    price: 75_000,
    fresh: true,
  };
  state.risk = { maxOrder: 2_000_000, maxPosition: 5_000_000, dailyLoss: 300_000, halted: true };
  state.paperManualMaxQty = 7;
  state.paperRisk = { day: '20261128', baselineEquity: 10_000_000, unresolvedCount: 2, orders: { observedAt: now, rows: [] } };
  state.strategies = [
    { id: 'kis-1', name: 'KIS 활성', code: '005930', fast: 5, slow: 20, qty: 1, active: true, lastSignal: 'hold', lastTick: 1, environment: 'kis-paper' },
    { id: 'kis-2', name: 'KIS 대기', code: '069500', fast: 5, slow: 20, qty: 1, active: false, lastSignal: 'hold', lastTick: 1, environment: 'kis-paper' },
    { id: 'demo-1', name: 'DEMO 활성1', code: '005930', fast: 5, slow: 20, qty: 1, active: true, lastSignal: 'hold', lastTick: 1, environment: 'demo' },
    { id: 'demo-2', name: 'DEMO 활성2', code: '000660', fast: 5, slow: 20, qty: 1, active: true, lastSignal: 'hold', lastTick: 1 },
    { id: 'demo-3', name: 'DEMO 대기', code: '035420', fast: 5, slow: 20, qty: 1, active: false, lastSignal: 'hold', lastTick: 1, environment: 'demo' },
  ];
  await page.route('**/api/state', route => offline ? route.abort() : route.fulfill({ json: state }));
  await page.goto('/settings');

  await expect(page.getByRole('heading', { name: '워크스페이스 연결·운영 설정 현황' })).toBeVisible();

  const realtimeCard = page.getByLabel('KIS 실시간 및 토큰 상태', { exact: true });
  await expect(realtimeCard).toContainText('토큰 발급됨');
  await expect(realtimeCard).toContainText('REST 대조 완료');
  await expect(realtimeCard).toContainText('005930 · 실시간 주문 허용');
  await expect(realtimeCard.getByRole('link', { name: 'KIS 모의 매매 · 실시간 대조 ↗' })).toHaveAttribute('href', '/paper');

  const riskCard = page.getByLabel('공통 주문 및 위험 한도 현황', { exact: true });
  await expect(riskCard).toContainText('긴급정지 켜짐 (신규 주문 정지)');
  await expect(riskCard).toContainText('2,000,000원 / 5,000,000원');
  await expect(riskCard).toContainText('300,000원');
  await expect(riskCard).toContainText('1회 7주 · 불명·전송 중 2건');
  await expect(riskCard.getByRole('link', { name: '일반 한도·수량 설정 ↗' })).toHaveAttribute('href', '/settings/trading/general');
  await expect(riskCard.getByRole('link', { name: '위험관리·긴급정지 ↗' })).toHaveAttribute('href', '/risk');

  const strategyCard = page.getByLabel('전략 계약 및 데이터 운영 현황', { exact: true });
  await expect(strategyCard).toContainText('저장 2개 · 실행 중 1개');
  await expect(strategyCard).toContainText('저장 3개 · 실행 중 2개');
  await expect(strategyCard.locator('div', { hasText: '당일 KIS 주문 대조' }).locator('dd')).not.toHaveText('미대조');
  await expect(strategyCard.getByRole('link', { name: '매매 설정 · 전용 계약 ↗' })).toHaveAttribute('href', '/settings/trading');
  await expect(strategyCard.getByRole('link', { name: 'KIS 전략 스튜디오 ↗' })).toHaveAttribute('href', '/strategies?environment=kis-paper');
  await expect(strategyCard.getByRole('link', { name: '데이터 상태 · 동기화 ↗' })).toHaveAttribute('href', '/data');

  state.paperRisk = { ...state.paperRisk!, unresolvedCount: 0 };
  await page.getByRole('button', { name: '로컬 서버 상태 새로고침' }).click();
  await expect(riskCard).toContainText('1회 7주 · 불명·전송 중 0건');

  state.paperRisk = undefined;
  await page.getByRole('button', { name: '로컬 서버 상태 새로고침' }).click();
  await expect(riskCard).toContainText('1회 7주 · 불명·전송 중 미확인');
  await expect(riskCard).not.toContainText('불명·전송 중 0건');

  offline = true;
  await page.getByRole('button', { name: '로컬 서버 상태 새로고침' }).click();
  await expect(realtimeCard).toContainText('서버 상태 확인 필요');
  await expect(realtimeCard).toContainText('상태 미확인');
  await expect(riskCard).toContainText('상태 미확인');
  await expect(riskCard).toContainText('미확인');
  await expect(strategyCard).toContainText('미확인');
  await expect(strategyCard).toContainText('미대조');
});

test('settings shows extended technical diagnostics with zero POSTs, zero secret inputs, and zero mobile overflow', async ({ page }) => {
  const state = snapshot();
  const authAt = '2026-11-28T04:11:12.000Z';
  const balanceSuccessAt = '2026-11-28T05:13:20.000Z';
  const observedAt = '2026-11-28T05:15:30.000Z';
  state.connection.configured = true;
  state.connection.injection = { phase: 'present', missing: [] };
  state.connection.connected = true;
  state.connection.balanceSeconds = 90;
  state.connection.authentication = { phase: 'ready', lastSuccessAt: authAt, validUntil: new Date(Date.now() + 3_600_000).toISOString(), retryAt: null, failure: null };
  state.connection.status = { ...state.connection.status, phase: 'ready', complete: true, observedAt, lastSuccessAt: balanceSuccessAt, pages: 2 };
  state.connection.balance = {
    cash: 1_234_567,
    totalEquity: 2_011_892,
    positions: [{ code: '069500', name: 'KODEX 200', qty: 10, sellable: 10, average: 77732.5, price: 78_500 }],
  };
  state.realtime = {
    phase: 'reconciling',
    required: true,
    ordersAllowed: false,
    message: 'REST 대조 필요',
    code: null,
    lastQuoteAt: null,
    lastNoticeAt: null,
    reconciledAt: null,
    price: null,
    fresh: false,
  };
  const posts: string[] = [];
  page.on('request', req => { if (req.method() === 'POST') posts.push(req.url()); });
  await page.route('**/api/state', route => route.fulfill({ json: state }));

  const expectedAuth = new Date(authAt).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' });
  const expectedBalanceSuccess = new Date(balanceSuccessAt).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' });
  const expectedObserved = new Date(observedAt).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' });
  expect(expectedObserved).not.toBe(expectedBalanceSuccess);
  expect(expectedObserved).not.toBe(expectedAuth);

  for (const viewport of [{ width: 320, height: 740 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(viewport);
    await page.goto('/settings');
    await expect(page.locator('input[type=password], input[name*=key]')).toHaveCount(0);
    await expect(page.getByLabel('KIS 실시간 및 토큰 상태', { exact: true })).toContainText('REST 대조 필요');
    await expect(page.getByLabel('KIS 실시간 및 토큰 상태', { exact: true })).toContainText('구독 없음 · 실시간 주문 차단');

    await page.getByText('서버·인증 상세 정보', { exact: true }).click();
    const technical = page.locator('.settings-technical');
    await expect(technical).toContainText('자동 주입·공시 경로');
    await expect(technical).toContainText('Universal Auth (.secrets/infisical-dev.json) · 공시 dev /stock');
    await expect(technical).toContainText('최근 잔고 관측');
    await expect(technical).toContainText('잔고 신선도·제한시간');
    await expect(technical).toContainText('60초 유효 · 조회 제한 90초');
    await expect(technical.locator('dt', { hasText: /^토큰 발급$/ }).locator('+ dd')).toHaveText(expectedAuth);
    await expect(technical.locator('dt', { hasText: /^잔고 전체 조회$/ }).locator('+ dd')).toHaveText(expectedBalanceSuccess);
    await expect(technical.locator('dt', { hasText: /^최근 잔고 관측$/ }).locator('+ dd')).toHaveText(expectedObserved);

    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow).toBeLessThanOrEqual(0);
  }
  expect(posts).toEqual([]);
});

test('settings 4-tab WAI-ARIA help panel supports keyboard navigation, Escape focus return, and quick section links', async ({ page }) => {
  const state = snapshot();
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.goto('/settings');

  const toggle = page.getByRole('button', { name: '연결·설정 사용방법', exact: true });
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByRole('region', { name: '연결·설정 사용방법 도움말' })).toHaveCount(0);

  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  const helpRegion = page.getByRole('region', { name: '연결·설정 사용방법 도움말' });
  await expect(helpRegion).toBeVisible();

  const tabs = helpRegion.getByRole('tab');
  await expect(tabs).toHaveCount(4);
  await expect(tabs.nth(0)).toHaveAttribute('aria-selected', 'true');
  await expect(tabs.nth(0)).toHaveAttribute('tabindex', '0');
  await expect(tabs.nth(1)).toHaveAttribute('tabindex', '-1');

  await tabs.nth(0).focus();
  await page.keyboard.press('ArrowRight');
  await expect(tabs.nth(1)).toBeFocused();
  await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true');
  await expect(helpRegion).toContainText('Infisical 자동 주입 우선순위');
  await expect(helpRegion).toContainText('런처(npm run dev)가 메모리에서만 소비');
  await expect(helpRegion).toContainText('INFISICAL_* 변수를 모두 제거');

  await page.keyboard.press('End');
  await expect(tabs.nth(3)).toBeFocused();
  await expect(tabs.nth(3)).toHaveAttribute('aria-selected', 'true');
  await expect(helpRegion).toContainText('비밀값 0바이트');

  await page.keyboard.press('ArrowRight');
  await expect(tabs.nth(0)).toBeFocused();
  await expect(tabs.nth(0)).toHaveAttribute('aria-selected', 'true');

  await page.keyboard.press('ArrowLeft');
  await expect(tabs.nth(3)).toBeFocused();

  await page.keyboard.press('Home');
  await expect(tabs.nth(0)).toBeFocused();

  await page.keyboard.press('Escape');
  await expect(helpRegion).toHaveCount(0);
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(toggle).toBeFocused();

  // Quick navigation links omit dead #settings-balance when balance is null, and every rendered #id target exists in DOM
  const historyBefore = await page.evaluate(() => history.length);
  const quickNav = page.getByRole('navigation', { name: '연결·설정 빠른 이동' });
  await expect(quickNav.getByRole('link')).toHaveCount(4);
  await expect(quickNav.getByRole('link', { name: '계좌 잔고' })).toHaveCount(0);
  const missingTargetsWithoutBalance = await page.evaluate(() => {
    const links = [...document.querySelectorAll('.settings-quick-nav a')];
    return links
      .map(a => new URL((a as HTMLAnchorElement).href).hash.replace(/^#/, ''))
      .filter(id => !document.getElementById(id));
  });
  expect(missingTargetsWithoutBalance).toEqual([]);

  await quickNav.getByRole('link', { name: '서버 상세' }).click();
  await expect(page.locator('#settings-technical')).toHaveAttribute('open', '');
  expect(await page.evaluate(() => history.length)).toBe(historyBefore);

  // When balance exists, #settings-balance link appears and resolves to a real DOM node
  state.connection.balance = { cash: 100_000, totalEquity: 100_000, positions: [] };
  await page.getByRole('button', { name: '로컬 서버 상태 새로고침' }).click();
  await expect(quickNav.getByRole('link')).toHaveCount(5);
  await expect(quickNav.getByRole('link', { name: '계좌 잔고' })).toBeVisible();
  await expect(page.locator('#settings-balance')).toBeVisible();
});

test('settings 4-card HUD honestly reports clock outage, clock skew reversal, stale realtime quote, and unknown paperRisk without NaN or false allow', async ({ page }) => {
  const epoch = Date.UTC(2026, 10, 28, 5, 0, 0);
  const iso = (offsetMs = 0) => new Date(epoch + offsetMs).toISOString();
  await page.clock.install({ time: epoch });
  await page.clock.pauseAt(epoch);
  const state = snapshot();
  state.startedAt = iso(-3_720_000); // 1h 2m ago
  state.status.observedAt = iso(0);
  state.status.lastSuccessAt = iso(0);
  state.connection.configured = true;
  state.connection.injection = { phase: 'present', missing: [] };
  state.connection.connected = true;
  state.connection.authentication = {
    phase: 'ready',
    lastSuccessAt: iso(-600_000),
    validUntil: iso(7_200_000),
    retryAt: null,
    failure: null,
  };
  state.connection.status = {
    ...state.connection.status,
    phase: 'ready',
    complete: true,
    observedAt: iso(0),
    lastSuccessAt: iso(-10_000),
    pages: 2,
  };
  // Stale realtime quote (> 5s old) even though server flags fresh/ordersAllowed true
  state.realtime = {
    phase: 'ready',
    required: true,
    ordersAllowed: true,
    message: '실시간 대조 완료',
    code: '005930',
    lastQuoteAt: iso(-12_000),
    lastNoticeAt: null,
    reconciledAt: iso(0),
    price: 75_000,
    fresh: true,
    quoteSeconds: 5,
  };
  state.paperRisk = undefined;

  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.goto('/settings');

  const tokenCard = page.getByLabel('KIS 키·토큰 수명 카드', { exact: true });
  const balanceCard = page.getByLabel('잔고 신선도·조회 상태 카드', { exact: true });
  const realtimeCard = page.getByLabel('실시간 WebSocket·주문 게이트 카드', { exact: true });
  const riskCard = page.getByLabel('공통 위험·긴급정지·불명 건수 카드', { exact: true });

  await expect(tokenCard).toContainText('2시간 남음');
  await expect(balanceCard).toContainText('신선 · 50초 남음');
  await expect(realtimeCard).toContainText('실시간 주문 차단');
  await expect(realtimeCard).not.toContainText('실시간 주문 허용');
  await expect(page.getByLabel('KIS 실시간 및 토큰 상태', { exact: true })).toContainText('005930 · 실시간 주문 차단');
  await expect(riskCard).toContainText('불명·전송 중 미확인');
  await expect(riskCard).toContainText('당일 주문 대조 미확인');
  await expect(riskCard).not.toContainText('0건');

  // Reverted realtime quote timestamp + paperRisk.orders === null
  state.realtime = { ...state.realtime!, lastQuoteAt: iso(15_000) };
  state.paperRisk = { day: '20261128', baselineEquity: 10_000_000, unresolvedCount: 1, orders: null };
  state.startedAt = iso(60_000); // future startedAt reversal
  state.status.observedAt = state.status.lastSuccessAt = iso(1000);
  await page.getByRole('button', { name: '로컬 서버 상태 새로고침' }).click();

  await expect(realtimeCard).toContainText('신선도 미확인');
  await expect(realtimeCard).not.toContainText('실시간 주문 허용');
  await expect(riskCard).toContainText('불명·전송 중 1건');
  await expect(riskCard).toContainText('당일 주문 미대조');
  await expect(riskCard).not.toContainText('당일 주문 0건');

  await page.getByText('서버·인증 상세 정보', { exact: true }).click();
  await expect(page.locator('#settings-technical')).toContainText('경과 미확인');
  await expect(page.locator('body')).not.toContainText('NaN');
  await expect(page.locator('body')).not.toContainText('Invalid Date');

  // Invalid serverNow (observedAt null) triggers honest fallback and undated export
  state.status.observedAt = null;
  await page.getByRole('button', { name: '로컬 서버 상태 새로고침' }).click();
  await expect(tokenCard).toContainText('미확인');
  await expect(balanceCard).toContainText('미확인');
  await expect(realtimeCard).toContainText('미확인');
  await expect(realtimeCard).not.toContainText('실시간 주문 허용');
  await expect(page.locator('body')).not.toContainText('NaN');
  await expect(page.locator('body')).not.toContainText('Invalid Date');
});

test('settings renders asset allocation bar, equity diff, holding metrics, multi-dimensional explorer, and private history.state invariant', async ({ page }) => {
  const state = snapshot();
  const now = new Date().toISOString();
  state.connection.configured = true;
  state.connection.injection = { phase: 'present', missing: [] };
  state.connection.connected = true;
  state.connection.authentication = { phase: 'ready', lastSuccessAt: now, validUntil: new Date(Date.now() + 3_600_000).toISOString(), retryAt: null, failure: null };
  state.connection.status = { ...state.connection.status, phase: 'ready', complete: true, observedAt: now, lastSuccessAt: now, pages: 1 };
  state.connection.balance = {
    cash: 1_000_000,
    totalEquity: 2_390_000,
    positions: [
      { code: '069500', name: 'KODEX 200', qty: 10, sellable: 8, average: 77732.5, price: 80_000 },
      { code: '005930', name: '삼성전자', qty: 3, sellable: 3, average: 193_530, price: 190_000 },
      { code: '000660', name: 'SK하이닉스', qty: 1, average: 100_000.001, price: 100_000 },
    ],
  };
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.goto('/settings');

  // Asset allocation bar & equity difference
  const allocation = page.getByLabel('자산 배분 및 총평가액 비교', { exact: true });
  await expect(allocation).toContainText('예수금 40.5%');
  await expect(allocation).toContainText('주식·ETF 59.5%');
  await expect(allocation).toContainText('차이 +80,000원');

  // Holding extended metrics: cost basis, return rate (-0.00% prevented), weight, locked badge
  const holdings = page.locator('.settings-holdings li');
  await expect(holdings.nth(0)).toContainText('주문잠금 2주');
  await expect(holdings.nth(0)).toContainText('777,325원');
  await expect(holdings.nth(0)).toContainText('+2.92%');
  await expect(holdings.nth(0)).toContainText('32.4%');
  await expect(holdings.nth(2).locator('dl > div', { hasText: '수익률' }).locator('dd')).toHaveText('0.00%');
  await expect(holdings.nth(2)).not.toContainText('-0.00%');

  // Multi-dimensional filter & sort without URL query exposure or mutating original order
  const searchInput = page.getByLabel('보유 종목 검색', { exact: true });
  await expect(searchInput).toHaveAttribute('name', 'holding-search');
  await expect(page.locator('input[type=password], input[name*=key]')).toHaveCount(0);

  const historyStart = await page.evaluate(() => history.length);
  await searchInput.fill('삼성');
  await expect(holdings).toHaveCount(1);
  await expect(holdings.first()).toContainText('삼성전자');
  expect(page.url()).not.toContain('삼성');
  expect(page.url()).not.toContain('search');

  await searchInput.fill('없는종목XYZ');
  await expect(holdings).toHaveCount(0);
  await expect(page.locator('.settings-filter-empty')).toContainText('보유 종목 3개 중 0개 일치');
  await expect(page.locator('.settings-no-holdings')).toHaveCount(0);

  await page.locator('.settings-filter-empty').getByRole('button', { name: '필터 초기화' }).click();
  await expect(holdings).toHaveCount(3);

  // Filter: gain / loss / restricted
  await page.getByRole('group', { name: '보유 종목 상태 필터' }).getByRole('button', { name: '수익', exact: true }).click();
  await expect(holdings).toHaveCount(1);
  await expect(holdings.first()).toContainText('KODEX 200');

  await page.getByRole('group', { name: '보유 종목 상태 필터' }).getByRole('button', { name: '손실', exact: true }).click();
  await expect(holdings).toHaveCount(1);
  await expect(holdings.first()).toContainText('삼성전자');

  await page.getByRole('group', { name: '보유 종목 상태 필터' }).getByRole('button', { name: '주문제한·평가불가', exact: true }).click();
  await expect(holdings).toHaveCount(1);
  await expect(holdings.first()).toContainText('KODEX 200');

  await page.getByRole('group', { name: '보유 종목 상태 필터' }).getByRole('button', { name: '전체', exact: true }).click();
  await expect(holdings).toHaveCount(3);

  // Sort by return descending -> default restores exact original order
  const sortSelect = page.getByLabel('보유 종목 정렬', { exact: true });
  await sortSelect.selectOption('return-desc');
  await expect(holdings.nth(0)).toContainText('KODEX 200');
  await expect(holdings.nth(1)).toContainText('SK하이닉스');
  await expect(holdings.nth(2)).toContainText('삼성전자');

  // Navigating away and back preserves private state and ?guide=setup history.length + 1 invariant
  await page.getByRole('button', { name: '연결 설정 방법' }).click();
  await expect(page).toHaveURL(/\/settings\?guide=setup$/);
  await page.locator('main').getByRole('link', { name: '매매 설정', exact: true }).click();
  await expect(page).toHaveURL(/\/settings\/trading$/);
  await page.goBack();
  await expect(page).toHaveURL(/\/settings\?guide=setup$/);
  await expect(sortSelect).toHaveValue('return-desc');
  await expect(searchInput).toHaveValue('');
  expect(await page.evaluate(() => history.length)).toBe(historyStart + 1);

  await sortSelect.selectOption('default');
  await expect(holdings.nth(0)).toContainText('KODEX 200');
  await expect(holdings.nth(1)).toContainText('삼성전자');
  await expect(holdings.nth(2)).toContainText('SK하이닉스');

  // Unpriced holding puts null metric last on descending sorts (including weight-desc) and shows allocation unavailable
  state.connection.balance = {
    cash: 500_000,
    totalEquity: 700_000,
    positions: [
      { code: '000001', name: '미평가종목', qty: 5, average: 10_000, price: null },
      { code: '005930', name: '삼성전자', qty: 1, average: 70_000, price: 75_000 },
      { code: '069500', name: 'KODEX 200', qty: 2, average: 75_000, price: 80_000 },
    ],
  };
  await page.getByRole('button', { name: '로컬 서버 상태 새로고침' }).click();
  await expect(allocation).toContainText('일부 종목 현재가 미확인으로 비중 산출 불가');
  await sortSelect.selectOption('value-desc');
  await expect(holdings.nth(0)).toContainText('KODEX 200');
  await expect(holdings.nth(1)).toContainText('삼성전자');
  await expect(holdings.nth(2)).toContainText('미평가종목');

  // When weight is unavailable due to an unpriced holding, weight-desc keeps priced holdings in original order and moves unpriced last
  await sortSelect.selectOption('weight-desc');
  await expect(holdings.nth(0)).toContainText('삼성전자');
  await expect(holdings.nth(1)).toContainText('KODEX 200');
  await expect(holdings.nth(2)).toContainText('미평가종목');
});

test('settings KIS event timeline filters accurately, links to /alerts?env=kis-paper, and handles offline fallback', async ({ page }) => {
  const state = snapshot();
  const now = new Date().toISOString();
  let offline = false;
  state.events = [
    { id: 'ev-1', time: now, level: 'error', title: 'KIS 토큰 갱신 실패', detail: '호출 제한으로 갱신 대기', read: false, environment: 'kis-paper', target: 'settings' },
    { id: 'ev-2', time: now, level: 'info', title: 'KIS 모의 주문 접수', detail: '005930 1주 접수', read: false, environment: 'kis-paper', target: 'paper' },
    { id: 'ev-3', time: now, level: 'warning', title: 'DEMO 한도 주의', detail: '데모 전용 이벤트는 제외', read: false, environment: 'demo', target: 'risk' },
  ];
  await page.route('**/api/state', route => offline ? route.abort() : route.fulfill({ json: state }));
  await page.goto('/settings');

  const eventsSection = page.locator('#settings-events');
  await expect(eventsSection.getByRole('link', { name: '알림·이벤트 전체 추적 ↗' })).toHaveAttribute('href', '/alerts?env=kis-paper');

  const items = eventsSection.locator('.settings-event-item');
  await expect(items).toHaveCount(2);
  await expect(eventsSection).not.toContainText('DEMO 한도 주의');

  const filterGroup = eventsSection.getByRole('group', { name: '연결 이력 필터' });
  await filterGroup.getByRole('button', { name: '연결·설정만', exact: true }).click();
  await expect(items).toHaveCount(1);
  await expect(items.first()).toContainText('KIS 토큰 갱신 실패');

  await filterGroup.getByRole('button', { name: '주의·오류만', exact: true }).click();
  await expect(items).toHaveCount(1);
  await expect(items.first()).toContainText('KIS 토큰 갱신 실패');

  await filterGroup.getByRole('button', { name: '전체(KIS·연결)', exact: true }).click();
  await expect(items).toHaveCount(2);

  offline = true;
  await page.getByRole('button', { name: '로컬 서버 상태 새로고침' }).click();
  await expect(eventsSection).toContainText('로컬 서버에 연결되지 않아 최근 KIS 연결·인증 이력을 확인할 수 없습니다.');
});

test('settings local diagnostic JSON/CSV export and Markdown copy exclude injected canary secrets (with positive control), guard CSV formulas, preserve decimals, use undated on missing clock, and emit zero write requests', async ({ page }) => {
  const CANARY = 'CANARY_SECRET_TOKEN_9911';
  const epoch = Date.UTC(2026, 10, 28, 5, 30, 0);
  const iso = new Date(epoch).toISOString();
  const state = snapshot();
  state.status.observedAt = iso;
  state.status.lastSuccessAt = iso;
  state.connection.configured = true;
  state.connection.injection = { phase: 'present', missing: [] };
  state.connection.connected = true;
  state.connection.authentication = { phase: 'ready', lastSuccessAt: iso, validUntil: new Date(epoch + 3_600_000).toISOString(), retryAt: null, failure: null };
  state.connection.status = { ...state.connection.status, phase: 'ready', complete: true, observedAt: iso, lastSuccessAt: iso, pages: 1 };
  state.connection.balance = {
    cash: 1_000_000,
    totalEquity: 1_800_000,
    positions: [
      { code: '069500', name: '=CMD("danger")', qty: 10, sellable: 8, average: 77732.5, price: 80_000 },
      { code: '005930', name: '\t+FORMULA', qty: 1, average: 100_000.2, price: null },
    ],
  };
  // Inject canary into real non-whitelisted app state fields (journal, orders, event detail)
  state.journal = [{ id: 'j-canary', date: iso, code: '005930', text: `비공개 일지 ${CANARY}` }];
  state.orders = [{
    id: 'ord-canary',
    code: '005930',
    side: 'buy',
    qty: 1,
    price: 70_000,
    status: 'pending',
    createdAt: iso,
    source: 'manual',
    fee: 10,
    requestId: `req-${CANARY}`,
  }];
  state.events = [{
    id: 'ev-canary',
    time: iso,
    level: 'info',
    title: '연결 점검 이벤트',
    detail: `비공개 상세 ${CANARY}`,
    read: false,
    environment: 'kis-paper',
    target: 'settings',
  }];

  const writes: string[] = [];
  page.on('request', req => {
    if (['POST', 'PUT', 'DELETE'].includes(req.method())) writes.push(`${req.method()} ${req.url()}`);
  });
  await page.route('**/api/state', route => route.fulfill({ json: state }));

  await page.addInitScript(() => {
    let shouldFail = false;
    (window as unknown as { __copied?: string; __setClipFail?: (v: boolean) => void }).__setClipFail = v => { shouldFail = v; };
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          if (shouldFail) throw new Error('denied');
          (window as unknown as { __copied?: string }).__copied = text;
        },
      },
    });
  });

  await page.goto('/settings');
  await expect(page.locator('input[type=password], input[name*=key]')).toHaveCount(0);

  // Positive control: canary actually arrived in /api/state and rendered in non-whitelisted event timeline
  await expect(page.locator('#settings-events')).toContainText(CANARY);

  // 1) JSON diagnostic download
  const jsonDownloadPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: '진단 JSON 다운로드', exact: true }).click();
  const jsonDownload = await jsonDownloadPromise;
  expect(jsonDownload.suggestedFilename()).toMatch(/^gon-stock03-settings-diagnostic-20261128-1430\d{2}\.json$/);
  const jsonContent = await readFile((await jsonDownload.path())!, 'utf8');
  const parsed = JSON.parse(jsonContent);
  expect(parsed.securityBoundary.secretBytesExported).toBe(0);
  expect(parsed.clockValid).toBe(true);
  expect(jsonContent).not.toContain(CANARY);
  expect(jsonContent).not.toContain('KIS_APP_SECRET');
  expect(jsonContent).not.toContain('fixture-secret');

  // 2) Holdings CSV download (BOM + formula neutralization + decimal preservation + zero canary)
  const csvDownloadPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: '보유종목 CSV 다운로드', exact: true }).click();
  const csvDownload = await csvDownloadPromise;
  expect(csvDownload.suggestedFilename()).toMatch(/^gon-stock03-settings-holdings-20261128-1430\d{2}\.csv$/);
  const csvContent = await readFile((await csvDownload.path())!, 'utf8');
  expect(csvContent.charCodeAt(0)).toBe(0xfeff);
  expect(csvContent).toContain(`"'=CMD(""danger"")"`);
  expect(csvContent).toContain(`"'\t+FORMULA"`);
  expect(csvContent).toContain('"77732.5"');
  expect(csvContent).toContain('"100000.2"');
  expect(csvContent).not.toContain(CANARY);

  // 3) Markdown summary copy success & failure feedback via aria-live="polite" (no role="alert") + zero canary
  await page.getByRole('button', { name: 'Markdown 요약 복사', exact: true }).click();
  const copied = await page.evaluate(() => (window as unknown as { __copied?: string }).__copied ?? '');
  expect(copied).toContain('GON Stock 연결·설정 진단 요약');
  expect(copied).toContain('비밀값 0바이트 포함');
  expect(copied).not.toContain(CANARY);
  expect(copied).not.toContain('KIS_APP_SECRET');
  await expect(page.locator('.settings-live-note')).toHaveAttribute('aria-live', 'polite');

  await page.evaluate(() => (window as unknown as { __setClipFail?: (v: boolean) => void }).__setClipFail?.(true));
  await page.getByRole('button', { name: 'Markdown 요약 복사', exact: true }).click();
  await expect(page.locator('.settings-live-note')).toContainText('클립보드 복사에 실패했습니다');
  await expect(page.locator('#settings-events [role="alert"]')).toHaveCount(0);

  // 4) Undated filenames when serverNow is invalid (observedAt null)
  state.status.observedAt = null;
  await page.getByRole('button', { name: '로컬 서버 상태 새로고침' }).click();

  const undatedJsonPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: '진단 JSON 다운로드', exact: true }).click();
  const undatedJson = await undatedJsonPromise;
  expect(undatedJson.suggestedFilename()).toBe('gon-stock03-settings-diagnostic-undated.json');

  const undatedCsvPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: '보유종목 CSV 다운로드', exact: true }).click();
  const undatedCsv = await undatedCsvPromise;
  expect(undatedCsv.suggestedFilename()).toBe('gon-stock03-settings-holdings-undated.csv');

  expect(writes).toEqual([]);
});

test('settings maintains zero horizontal overflow across 320, 390, 768, and 1440 viewports with first-viewport CTA visibility', async ({ page }) => {
  const state = snapshot();
  const now = new Date().toISOString();
  state.connection.configured = true;
  state.connection.injection = { phase: 'present', missing: [] };
  state.connection.connected = true;
  state.connection.authentication = { phase: 'ready', lastSuccessAt: now, validUntil: new Date(Date.now() + 3_600_000).toISOString(), retryAt: null, failure: null };
  state.connection.status = { ...state.connection.status, phase: 'ready', complete: true, observedAt: now, lastSuccessAt: now, pages: 1 };
  state.connection.balance = {
    cash: 1_000_000,
    totalEquity: 1_800_000,
    positions: [{ code: '069500', name: 'KODEX 200', qty: 10, sellable: 8, average: 77732.5, price: 80_000 }],
  };
  await page.route('**/api/state', route => route.fulfill({ json: state }));

  const viewports = [
    { width: 320, height: 740 },
    { width: 390, height: 844 },
    { width: 768, height: 1024 },
    { width: 1440, height: 900 },
  ];
  for (const viewport of viewports) {
    await page.setViewportSize(viewport);
    await page.goto('/settings');
    await expect(page.getByRole('button', { name: 'KIS 모의 잔고 조회' })).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole('button', { name: '연결 설정 방법' })).toBeInViewport({ ratio: 1 });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow, `${viewport.width}x${viewport.height}`).toBeLessThanOrEqual(0);
  }
});

test('settings distinguishes initial /api/state failure from valid empty response and stale offline snapshot across diagnostics and technical details', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          (window as unknown as { __copied?: string }).__copied = text;
        },
      },
    });
  });

  // Case 1: Initial /api/state HTTP 500 failure (never observed a server snapshot)
  let mode: 'fail-initial' | 'empty-live' | 'fail-after-live' = 'fail-initial';
  const liveEmptyState = snapshot();
  liveEmptyState.events = [];
  liveEmptyState.connection.status = { ...liveEmptyState.connection.status, phase: 'disconnected', complete: false, pages: 0 };
  liveEmptyState.connection.balance = undefined;

  await page.route('**/api/state', route => {
    if (mode === 'fail-initial' || mode === 'fail-after-live') {
      return route.fulfill({ status: 500, json: { error: 'initial state unavailable' } });
    }
    return route.fulfill({ json: liveEmptyState });
  });

  await page.goto('/settings');
  await expect(page.getByRole('heading', { name: '로컬 서버 연결을 확인하세요' })).toBeVisible();

  await page.getByText('서버·인증 상세 정보', { exact: true }).click();
  const technical = page.locator('#settings-technical');
  await expect(technical.locator('dt', { hasText: /^확인한 페이지$/ }).locator('+ dd')).toHaveText('미확인');

  const initJsonPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: '진단 JSON 다운로드', exact: true }).click();
  const initJson = JSON.parse(await readFile((await (await initJsonPromise).path())!, 'utf8'));
  expect(initJson.snapshotState).toBe('unobserved');
  expect(initJson.available).toBe(false);
  expect(initJson.server.stateRevision).toBeNull();
  expect(initJson.server.startedAtKst).toBeNull();
  expect(initJson.stages.balancePhase).toBe('unknown');
  expect(initJson.stages.balanceComplete).toBeNull();
  expect(initJson.stages.balancePages).toBeNull();
  expect(initJson.realtime.phase).toBe('unknown');
  expect(initJson.realtime.ordersAllowed).toBeNull();
  expect(initJson.risk.halted).toBeNull();
  expect(initJson.strategies).toEqual({ kis: null, demo: null });
  expect(initJson.recentKisEventsCount).toBeNull();

  await page.getByRole('button', { name: 'Markdown 요약 복사', exact: true }).click();
  const initMd = await page.evaluate(() => (window as unknown as { __copied?: string }).__copied ?? '');
  expect(initMd).toContain('최초 서버 응답 미수신');
  expect(initMd).toContain('확인 페이지 미확인');
  expect(initMd).toContain('주문 허용 미확인');
  expect(initMd).toContain('모의 잔고: 미확인');
  expect(initMd).toContain('최근 KIS 연결 이력: 미확인');
  expect(initMd).not.toContain('0페이지');
  expect(initMd).not.toContain('0건');

  // Case 2: Valid live empty response (available: true, 0 pages, 0 events)
  mode = 'empty-live';
  await page.getByRole('button', { name: '로컬 서버 상태 새로고침' }).click();
  await expect(technical.locator('dt', { hasText: /^확인한 페이지$/ }).locator('+ dd')).toHaveText('0');

  const liveJsonPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: '진단 JSON 다운로드', exact: true }).click();
  const liveJson = JSON.parse(await readFile((await (await liveJsonPromise).path())!, 'utf8'));
  expect(liveJson.snapshotState).toBe('live');
  expect(liveJson.available).toBe(true);
  expect(liveJson.stages.balancePhase).toBe('disconnected');
  expect(liveJson.stages.balanceComplete).toBe(false);
  expect(liveJson.stages.balancePages).toBe(0);
  expect(liveJson.recentKisEventsCount).toBe(0);

  await page.getByRole('button', { name: 'Markdown 요약 복사', exact: true }).click();
  const liveMd = await page.evaluate(() => (window as unknown as { __copied?: string }).__copied ?? '');
  expect(liveMd).toContain('0페이지');
  expect(liveMd).toContain('최근 KIS 연결 이력: 0건');

  // Case 3: Subsequent refresh failure after prior snapshot -> marks stale-offline honestly
  mode = 'fail-after-live';
  await page.getByRole('button', { name: '로컬 서버 상태 새로고침' }).click();
  await expect(technical.locator('dt', { hasText: /^확인한 페이지$/ }).locator('+ dd')).toContainText('이전 관측값 · 최신 미확인');

  const staleJsonPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: '진단 JSON 다운로드', exact: true }).click();
  const staleJson = JSON.parse(await readFile((await (await staleJsonPromise).path())!, 'utf8'));
  expect(staleJson.snapshotState).toBe('stale-offline');
  expect(staleJson.stages.balancePages).toBeNull();
  expect(staleJson.recentKisEventsCount).toBeNull();

  await page.getByRole('button', { name: 'Markdown 요약 복사', exact: true }).click();
  const staleMd = await page.evaluate(() => (window as unknown as { __copied?: string }).__copied ?? '');
  expect(staleMd).toContain('이전 관측값(최신 미확인)');
});

test('settings blocks false 100% token gauge on missing or future-reverted token issuedAt', async ({ page }) => {
  const epoch = Date.UTC(2026, 10, 28, 5, 0, 0);
  const iso = (offsetMs = 0) => new Date(epoch + offsetMs).toISOString();
  await page.clock.install({ time: epoch });
  await page.clock.pauseAt(epoch);

  const state = snapshot();
  state.status.observedAt = iso(0);
  state.status.lastSuccessAt = iso(0);
  state.connection.configured = true;
  state.connection.injection = { phase: 'present', missing: [] };
  state.connection.connected = true;
  // Reverted issuedAt > serverNow
  state.connection.authentication = {
    phase: 'ready',
    lastSuccessAt: iso(600_000),
    validUntil: iso(7_200_000),
    retryAt: null,
    failure: null,
  };

  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.goto('/settings');

  const tokenCard = page.getByLabel('KIS 키·토큰 수명 카드', { exact: true });
  await expect(tokenCard).toContainText('미확인');
  await expect(tokenCard).not.toContainText('100%');
  await expect(tokenCard.locator('.settings-meter-track')).toHaveCount(0);

  const revertedJsonPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: '진단 JSON 다운로드', exact: true }).click();
  const revertedJson = JSON.parse(await readFile((await (await revertedJsonPromise).path())!, 'utf8'));
  expect(revertedJson.stages.tokenRemainingPct).toBeNull();

  // Missing issuedAt (null)
  state.connection.authentication = {
    phase: 'ready',
    lastSuccessAt: null,
    validUntil: iso(7_200_000),
    retryAt: null,
    failure: null,
  };
  state.status.observedAt = state.status.lastSuccessAt = iso(1000);
  await page.getByRole('button', { name: '로컬 서버 상태 새로고침' }).click();

  await expect(tokenCard).toContainText('미확인');
  await expect(tokenCard).not.toContainText('100%');
  await expect(tokenCard.locator('.settings-meter-track')).toHaveCount(0);

  const missingJsonPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: '진단 JSON 다운로드', exact: true }).click();
  const missingJson = JSON.parse(await readFile((await (await missingJsonPromise).path())!, 'utf8'));
  expect(missingJson.stages.tokenRemainingPct).toBeNull();

  // Expired (validUntil <= serverNow) AND inconsistent issuedAt >= validUntil
  state.connection.authentication = {
    phase: 'ready',
    lastSuccessAt: iso(-5000),
    validUntil: iso(-10_000),
    retryAt: null,
    failure: null,
  };
  state.status.observedAt = state.status.lastSuccessAt = iso(2000);
  await page.getByRole('button', { name: '로컬 서버 상태 새로고침' }).click();

  await expect(tokenCard).toContainText('만료·갱신 필요');
  await expect(tokenCard).toContainText('수명 미확인');
  await expect(tokenCard.locator('.settings-meter-track')).toHaveCount(0);

  const expiredInconsistentJsonPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: '진단 JSON 다운로드', exact: true }).click();
  const expiredInconsistentJson = JSON.parse(await readFile((await (await expiredInconsistentJsonPromise).path())!, 'utf8'));
  expect(expiredInconsistentJson.stages.tokenRemainingPct).toBeNull();

  // Expired (validUntil <= serverNow) AND missing issuedAt (null)
  state.connection.authentication = {
    phase: 'ready',
    lastSuccessAt: null,
    validUntil: iso(-10_000),
    retryAt: null,
    failure: null,
  };
  state.status.observedAt = state.status.lastSuccessAt = iso(3000);
  await page.getByRole('button', { name: '로컬 서버 상태 새로고침' }).click();

  await expect(tokenCard).toContainText('만료·갱신 필요');
  await expect(tokenCard).toContainText('수명 미확인');
  await expect(tokenCard.locator('.settings-meter-track')).toHaveCount(0);

  const expiredMissingJsonPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: '진단 JSON 다운로드', exact: true }).click();
  const expiredMissingJson = JSON.parse(await readFile((await (await expiredMissingJsonPromise).path())!, 'utf8'));
  expect(expiredMissingJson.stages.tokenRemainingPct).toBeNull();
});

test('settings separates missing paperRisk snapshot, explicit paperRisk.orders === null, and offline transition after reconciliation across hub, JSON, and Markdown', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          (window as unknown as { __copied?: string }).__copied = text;
        },
      },
    });
  });

  const state = snapshot();
  const now = new Date().toISOString();
  let offline = false;
  state.status.observedAt = now;
  state.status.lastSuccessAt = now;
  state.paperRisk = undefined;

  await page.route('**/api/state', route => (offline ? route.abort() : route.fulfill({ json: state })));
  await page.goto('/settings');

  const strategyCard = page.getByLabel('전략 계약 및 데이터 운영 현황', { exact: true });
  const orderReconcileDd = strategyCard.locator('div', { hasText: '당일 KIS 주문 대조' }).locator('dd');

  // 1) Online + paperRisk === undefined -> unknown (never confirmed as 미대조)
  await expect(orderReconcileDd).toHaveText('주문 대조 미확인');
  await expect(orderReconcileDd).not.toContainText('미대조');

  const unknownJsonPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: '진단 JSON 다운로드', exact: true }).click();
  const unknownJson = JSON.parse(await readFile((await (await unknownJsonPromise).path())!, 'utf8'));
  expect(unknownJson.risk.ordersReconciliation).toEqual({
    status: 'unknown',
    reconciled: null,
    observedAtKst: null,
  });
  expect(unknownJson.risk.ordersReconciledAtKst).toBeNull();

  await page.getByRole('button', { name: 'Markdown 요약 복사', exact: true }).click();
  const unknownMd = await page.evaluate(() => (window as unknown as { __copied?: string }).__copied ?? '');
  expect(unknownMd).toContain('주문 대조 미확인');
  expect(unknownMd).not.toContain('주문 대조 미대조');

  // 2) Online + paperRisk.orders === null -> explicit unreconciled (미대조)
  state.paperRisk = { day: '20261128', baselineEquity: 10_000_000, unresolvedCount: 0, orders: null };
  await page.getByRole('button', { name: '로컬 서버 상태 새로고침' }).click();

  await expect(orderReconcileDd).toHaveText('미대조');

  const unreconciledJsonPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: '진단 JSON 다운로드', exact: true }).click();
  const unreconciledJson = JSON.parse(await readFile((await (await unreconciledJsonPromise).path())!, 'utf8'));
  expect(unreconciledJson.risk.ordersReconciliation).toEqual({
    status: 'unreconciled',
    reconciled: false,
    observedAtKst: null,
  });
  expect(unreconciledJson.risk.ordersReconciledAtKst).toBe('미대조');

  await page.getByRole('button', { name: 'Markdown 요약 복사', exact: true }).click();
  const unreconciledMd = await page.evaluate(() => (window as unknown as { __copied?: string }).__copied ?? '');
  expect(unreconciledMd).toContain('주문 대조 미대조');

  // 3) Online reconciled -> subsequent GET failure (offline) must not assert 미대조 as confirmed
  state.paperRisk = { day: '20261128', baselineEquity: 10_000_000, unresolvedCount: 0, orders: { observedAt: now, rows: [] } };
  await page.getByRole('button', { name: '로컬 서버 상태 새로고침' }).click();
  await expect(orderReconcileDd).not.toContainText('미대조');
  await expect(orderReconcileDd).not.toHaveText('주문 대조 미확인');

  offline = true;
  await page.getByRole('button', { name: '로컬 서버 상태 새로고침' }).click();
  await expect(orderReconcileDd).toHaveText('미대조 여부 미확인 (서버 상태 미확인)');

  const offlineJsonPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: '진단 JSON 다운로드', exact: true }).click();
  const offlineJson = JSON.parse(await readFile((await (await offlineJsonPromise).path())!, 'utf8'));
  expect(offlineJson.risk.ordersReconciliation).toEqual({
    status: 'unknown',
    reconciled: null,
    observedAtKst: null,
  });
  expect(offlineJson.risk.ordersReconciledAtKst).toBeNull();

  await page.getByRole('button', { name: 'Markdown 요약 복사', exact: true }).click();
  const offlineMd = await page.evaluate(() => (window as unknown as { __copied?: string }).__copied ?? '');
  expect(offlineMd).toContain('주문 대조 미확인');
  expect(offlineMd).not.toContain('주문 대조 미대조');
});

test('settings flags inverted sellable > qty as unknown on screen and CSV instead of confirming inverted quantity or 0 locked', async ({ page }) => {
  const state = snapshot();
  const now = new Date().toISOString();
  state.connection.configured = true;
  state.connection.injection = { phase: 'present', missing: [] };
  state.connection.connected = true;
  state.connection.authentication = { phase: 'ready', lastSuccessAt: now, validUntil: new Date(Date.now() + 3_600_000).toISOString(), retryAt: null, failure: null };
  state.connection.status = { ...state.connection.status, phase: 'ready', complete: true, observedAt: now, lastSuccessAt: now, pages: 1 };
  state.connection.balance = {
    cash: 1_000_000,
    totalEquity: 1_400_000,
    positions: [
      { code: '069500', name: '역전종목', qty: 5, sellable: 9, average: 80_000, price: 80_000 },
      { code: '005930', name: '정상종목', qty: 10, sellable: 10, average: 70_000, price: 70_000 },
    ],
  };

  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.goto('/settings');

  const invertedRow = page.locator('.settings-holdings li').nth(0);
  await expect(invertedRow).toContainText('역전종목');
  await expect(invertedRow).toContainText('주문가능 미확인');
  await expect(invertedRow.locator('dl > div', { hasText: '주문가능 수량' }).locator('dd')).toHaveText('미확인');
  await expect(invertedRow.locator('dl > div', { hasText: '주문가능 수량' }).locator('dd')).not.toHaveText('9주');

  // Restricted filter includes the inverted-sellable holding
  await page.getByRole('group', { name: '보유 종목 상태 필터' }).getByRole('button', { name: '주문제한·평가불가', exact: true }).click();
  await expect(page.locator('.settings-holdings li')).toHaveCount(1);
  await expect(page.locator('.settings-holdings li').first()).toContainText('역전종목');

  // CSV exports both sellable and locked quantity as "미확인" for inverted row (not "9" or "0")
  const csvPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: '보유종목 CSV 다운로드', exact: true }).click();
  const csvContent = await readFile((await (await csvPromise).path())!, 'utf8');
  const lines = csvContent.trim().split(/\r?\n/);
  const invertedCsvRow = lines.find(line => line.includes('"069500"'))!;
  expect(invertedCsvRow).toContain('"069500","역전종목","5","미확인","미확인"');
  expect(invertedCsvRow).not.toContain('"9"');
  const normalCsvRow = lines.find(line => line.includes('"005930"'))!;
  expect(normalCsvRow).toContain('"005930","정상종목","10","10","0"');
});

test('settings decomposes D+2 settlementCash and guards negative settlement deficit across UI, CSV, JSON, and Markdown (#467)', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          (window as unknown as { __copied?: string }).__copied = text;
        },
      },
    });
  });

  const state = snapshot();
  const now = new Date().toISOString();
  state.status.observedAt = now;
  state.status.lastSuccessAt = now;
  state.connection.configured = true;
  state.connection.injection = { phase: 'present', missing: [] };
  state.connection.connected = true;
  state.connection.authentication = { phase: 'ready', lastSuccessAt: now, validUntil: new Date(Date.now() + 3_600_000).toISOString(), retryAt: null, failure: null };
  state.connection.status = { ...state.connection.status, phase: 'ready', complete: true, observedAt: now, lastSuccessAt: now, pages: 1 };
  const samplePositions = [{ code: '069500', name: 'KODEX 200', qty: 15, sellable: 15, average: 78_000, price: 80_000 }];

  // 1) 양수 D+2 정산예정금 분해 표시: D+0(1,200,000원), D+1(950,000원), D+2(800,000원)
  state.connection.balance = { cash: 1_200_000, nextDayCash: 950_000, settlementCash: 800_000, totalEquity: 2_000_000, positions: samplePositions };
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.goto('/settings');

  const balancePanel = page.locator('#settings-balance');
  const cashDl = balancePanel.locator('dl.settings-cash');
  const summaryDl = page.getByLabel('모의 계좌 평가 요약', { exact: true });
  const allocation = page.getByLabel('자산 배분 및 총평가액 비교', { exact: true });
  const holdingWeightDd = page.locator('.settings-holdings li').first().locator('dl > div', { hasText: '자산 비중' }).locator('dd');

  await expect(balancePanel.locator('.notice.warning')).toHaveCount(0);
  await expect(cashDl.locator('dt')).toHaveText('D+2 정산예정금');
  await expect(cashDl.locator('dd')).not.toHaveClass(/\bdown\b/);
  await expect(cashDl.locator('dd')).toContainText('800,000원');
  await expect(cashDl.locator('dd')).toContainText('예수금(D+0) 1,200,000원 · D+1 950,000원 · 주문가용 800,000원');
  await expect(summaryDl.locator('div', { hasText: '총 평가자산' }).locator('dd')).toContainText('2,000,000원');
  await expect(summaryDl.locator('div', { hasText: '총 평가자산' }).locator('dd')).toContainText('D+2 정산+평가');
  await expect(allocation.getByRole('img')).toHaveAttribute('aria-label', 'D+2 정산금 40.0%, 주식·ETF 60.0%');
  await expect(holdingWeightDd).toHaveText('60.0%');

  const posJsonDl = page.waitForEvent('download');
  await page.getByRole('button', { name: '진단 JSON 다운로드', exact: true }).click();
  const posJson = JSON.parse(await readFile((await (await posJsonDl).path())!, 'utf8'));
  expect(posJson.balanceSummary).toMatchObject({ cash: 1_200_000, cashSource: 'settlement', settlementCash: 800_000, tradableCash: 800_000, computedTotalEquity: 2_000_000 });
  await page.getByRole('button', { name: 'Markdown 요약 복사', exact: true }).click();
  expect(await page.evaluate(() => (window as unknown as { __copied?: string }).__copied ?? '')).toContain(
    'D+2 정산예정금 800,000원 (예수금 D+0 1,200,000원 · 주문가용 800,000원)',
  );

  // 2) 음수 D+2 정산예정금(미수·정산 부족: -250,000원): 경고 배너, 주문가용 0원 클램프, 총자산 양수(950,000원)여도 비중 산출 보류
  state.connection.balance = { cash: 300_000, nextDayCash: -100_000, settlementCash: -250_000, totalEquity: 950_000, positions: samplePositions };
  await page.getByRole('button', { name: '로컬 서버 상태 새로고침' }).click();

  await expect(balancePanel.locator('.notice.warning')).toContainText(
    'D+2 정산예정금 음수(-250,000원 · 미수·정산 부족) · 주문 가용 현금은 0원으로 제한되며 비중 산출을 보류합니다.',
  );
  await expect(cashDl.locator('dd')).toHaveClass(/\bdown\b/);
  await expect(cashDl.locator('dd')).toContainText('-250,000원');
  await expect(cashDl.locator('dd')).toContainText('예수금(D+0) 300,000원 · D+1 -100,000원 · 주문가용 0원');
  await expect(summaryDl.locator('div', { hasText: '총 평가자산' }).locator('dd')).toContainText('950,000원');
  await expect(allocation.getByRole('img')).toHaveCount(0);
  await expect(allocation.locator('.settings-allocation-unavailable')).toHaveText('D+2 정산 부족(음수 현금)으로 비중 산출 불가');
  await expect(holdingWeightDd).toHaveText('산출 불가');

  const deficitCsvDl = page.waitForEvent('download');
  await page.getByRole('button', { name: '보유종목 CSV 다운로드', exact: true }).click();
  const deficitCsv = await readFile((await (await deficitCsvDl).path())!, 'utf8');
  expect(deficitCsv.trim().split(/\r?\n/).find(line => line.includes('"069500"'))!).toMatch(/,"산출 불가"$/);

  const deficitJsonDl = page.waitForEvent('download');
  await page.getByRole('button', { name: '진단 JSON 다운로드', exact: true }).click();
  const deficitJson = JSON.parse(await readFile((await (await deficitJsonDl).path())!, 'utf8'));
  expect(deficitJson.balanceSummary).toMatchObject({ cash: 300_000, cashSource: 'settlement', settlementCash: -250_000, tradableCash: 0, computedTotalEquity: 950_000 });
  await page.getByRole('button', { name: 'Markdown 요약 복사', exact: true }).click();
  expect(await page.evaluate(() => (window as unknown as { __copied?: string }).__copied ?? '')).toContain(
    'D+2 정산예정금 -250,000원 (예수금 D+0 300,000원 · 주문가용 0원)',
  );

  // 3) D+2 0원 경계(폴백 오판 없이 D+2 0원 유지) 및 D+2 미제공(dnca_fallback) 전환 복구
  state.connection.balance = { cash: 400_000, settlementCash: 0, totalEquity: 1_200_000, positions: samplePositions };
  await page.getByRole('button', { name: '로컬 서버 상태 새로고침' }).click();
  await expect(balancePanel.locator('.notice.warning')).toHaveCount(0);
  await expect(cashDl.locator('dt')).toHaveText('D+2 정산예정금');
  await expect(cashDl.locator('dd')).toContainText('예수금(D+0) 400,000원 · 주문가용 0원');
  await expect(allocation.getByRole('img')).toHaveAttribute('aria-label', 'D+2 정산금 0.0%, 주식·ETF 100.0%');

  state.connection.balance = { cash: 500_000, totalEquity: 1_700_000, positions: samplePositions };
  await page.getByRole('button', { name: '로컬 서버 상태 새로고침' }).click();
  await expect(cashDl.locator('dt')).toHaveText('예수금');
  await expect(cashDl.locator('dd')).toHaveText('500,000원');
  await expect(summaryDl.locator('div', { hasText: '총 평가자산' }).locator('dd')).toContainText('예수금+평가');
});
