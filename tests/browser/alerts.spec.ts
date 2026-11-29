import { readFile } from 'node:fs/promises';
import { test, expect } from '@playwright/test';
import { snapshot } from '../snapshot';

test('alerts separate environments and link causes without executing broker requests', async ({ page }) => {
  await page.clock.install(); const state = snapshot();
  state.events = [
    { id: 'paper:1', time: '2026-11-16T07:00:00Z', title: 'KIS 불명 복구 확인', detail: '응답 불명 → 접수 · 미체결', level: 'info', read: false, environment: 'kis-paper', target: 'paper', requestId: 'fdcd2e60-96f6-483b-ac3a-b0fefecf34a8' },
    { id: 'risk', time: '2026-11-16T06:00:00Z', title: '신규 주문 긴급정지', detail: '기접수 주문은 별도 취소', level: 'warning', read: false, environment: 'shared', target: 'risk' },
    { id: 'connection', time: '2026-11-16T05:00:00Z', title: 'KIS 연결 확인 실패', detail: '인증 만료', level: 'error', read: true, environment: 'kis-paper', target: 'settings' },
  ];
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  const posts: string[] = []; page.on('request', r => { if (r.method() === 'POST') posts.push(r.url()); });
  await page.goto('/alerts');
  await expect(page.locator('.topbar')).toContainText('DEMO / KIS 모의 · 운영 이벤트');
  await expect(page.locator('.event')).toHaveCount(3);
  await expect(page.locator('.event').first()).toContainText('KIS 모의');
  const request = page.locator('.event').first().getByText('요청 ID', { exact: true });
  await expect(page.getByText(state.events[0].requestId!, { exact: true })).toBeHidden();
  await request.focus(); await page.keyboard.press('Space');
  await expect(page.getByText(state.events[0].requestId!, { exact: true })).toBeVisible();
  await expect(page.locator('.event').first().getByRole('link', { name: '원인 화면' })).toHaveAttribute('href', '/paper');
  await expect(page.locator('.event').nth(1)).toContainText('공통 위험');
  await page.getByLabel('중요도', { exact: true }).selectOption('error');
  await expect(page.locator('.event')).toHaveCount(1);
  await expect(page.locator('.event').getByRole('link', { name: '원인 화면' })).toHaveAttribute('href', '/settings');
  const polled = page.waitForResponse('**/api/state'); await page.clock.fastForward(3500); await polled;
  await expect(page.locator('.event')).toHaveCount(1);
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.getByRole('link', { name: '원인 화면' }).click(); await expect(page).toHaveURL(/\/settings/); expect(posts).toEqual([]);
});

test('failed read save retains unread events and successful save survives reload', async ({ page }) => {
  await page.goto('/alerts'); await expect(page.locator('.unread-dot').first()).toBeVisible();
  await page.route('**/api/events/read', route => route.fulfill({ status: 500, json: { error: '요청과 이벤트 저장에 실패했습니다. 저장소 상태를 확인하세요.' } }));
  await page.getByRole('button', { name: /이 목록 .*읽음 처리/ }).click();
  await expect(page.getByRole('alert')).toContainText('저장소 상태');
  await expect(page.locator('.alerts-feedback')).toContainText('읽음 저장 결과를 확인하지 못했습니다');
  await expect(page.locator('.unread-dot').first()).toBeVisible();
  await page.unroute('**/api/events/read'); await page.getByRole('button', { name: /이 목록 .*읽음 처리/ }).click();
  await expect(page.locator('.unread-dot')).toHaveCount(0); await page.reload(); await expect(page.locator('.unread-dot')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '이 목록 0건 읽음 처리' })).toBeDisabled();
});

test('same revision receives new audits and read acknowledgement excludes events not yet shown', async ({ page }) => {
  const state = snapshot();
  state.events = [{ id: 'paper:first', time: '2026-11-16T07:00:00Z', title: 'KIS 주문 응답', detail: '접수 · 미체결', level: 'info', read: false, target: 'paper', environment: 'kis-paper' }];
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.route('**/api/events/read', route => {
    expect(route.request().postDataJSON()).toEqual({ ids: ['paper:first'] });
    state.events[0].read = true;
    state.events.unshift({ id: 'paper:new', time: '2026-11-16T07:01:00Z', title: 'KIS 주문 대조', detail: '응답 불명 · 대조 필요', level: 'warning', read: false, target: 'paper', environment: 'kis-paper' });
    return route.fulfill({ json: {} });
  });
  await page.goto('/alerts'); await expect(page.locator('.event')).toHaveCount(1);
  await page.getByRole('button', { name: /이 목록 .*읽음 처리/ }).click();
  await expect(page.locator('.event')).toHaveCount(2);
  await expect(page.locator('.event').first()).toContainText('미읽음');
  await expect(page.locator('.unread-dot')).toHaveCount(1);
});

test('filter intersection persists on history navigation and read saves only its visible IDs', async ({ page }) => {
  const state = snapshot();
  const first = { id: 'kis', time: '2026-11-18T03:12:00Z', title: 'KIS 전략 정지', detail: '개별 확인 필요', level: 'warning', environment: 'kis-paper', target: 'strategies', read: false } as const;
  state.events = [first, { ...first, id: 'risk', environment: 'shared', target: 'risk' },
    { ...first, id: 'info', level: 'info' }, { ...first, id: 'read', read: true }];
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  const posts: string[] = [];
  page.on('request', req => { if (req.method() === 'POST') posts.push(new URL(req.url()).pathname); });
  await page.route('**/api/events/read', route => {
    expect(route.request().postDataJSON()).toEqual({ ids: ['kis'] });
    state.events[0].read = true;
    return route.fulfill({ json: {} });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/alerts?level=invalid');
  await expect(page.getByLabel('중요도')).toHaveValue('all');
  await page.getByLabel('중요도').selectOption('warning');
  const env = page.getByLabel('환경', { exact: true });
  await env.focus(); await page.keyboard.press('k'); await expect(env).toHaveValue('kis-paper');
  await page.keyboard.press('Tab'); await expect(page.getByLabel('읽음 상태')).toBeFocused();
  await page.getByLabel('읽음 상태').selectOption('unread');
  const url = page.url();
  await expect(page.locator('.alerts-scope')).toContainText('수신 4건 중 표시 1건 · 이 목록 미읽음 1건');
  const link = page.getByRole('link', { name: 'KIS 모의 전략 원인 화면' });
  await link.focus(); await page.keyboard.press('Enter');
  await expect(page.getByLabel('전략 환경')).toHaveValue('kis-paper');
  await page.goBack(); await expect(page).toHaveURL(url);
  await page.reload(); await expect(page.locator('.event')).toHaveCount(1);
  await expect(page.getByLabel('읽음 상태')).toHaveValue('unread');
  expect(posts).toEqual([]);
  await page.getByRole('button', { name: '이 목록 1건 읽음 처리' }).click();
  await expect(page.getByRole('heading', { name: '조건에 맞는 이벤트가 없습니다' })).toBeVisible();
  await page.getByRole('button', { name: '필터 초기화' }).click();
  await expect(page.locator('.event')).toHaveCount(4);
  await expect(page.locator('.unread-dot')).toHaveCount(2);
  expect(posts).toEqual(['/api/events/read']);
});

test('unverified initial state, confirmed empty and partial events have distinct actions', async ({ page }) => {
  await page.clock.install();
  const state = snapshot();
  state.events = [];
  let mode: 'failure' | 'empty' | 'partial' = 'failure';
  let release!: () => void;
  const initial = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/state', async route => {
    await initial;
    if (mode === 'failure') return route.fulfill({ status: 503, body: '' });
    return route.fulfill({ json: state });
  });
  await page.goto('/alerts', { waitUntil: 'domcontentloaded' });
  await expect(page.getByText('이벤트를 불러오는 중입니다.')).toBeVisible();
  await expect(page.locator('.event')).toHaveCount(0);
  release();
  await expect(page.getByText(/이벤트 수신 여부 미확인/)).toBeVisible();
  await expect(page.getByRole('button', { name: '이 목록 읽음 처리' })).toBeDisabled();
  await expect(page.getByText('아직 이벤트가 없습니다')).toHaveCount(0);
  mode = 'empty';
  await page.getByRole('button', { name: '다시 확인', exact: true }).click();
  await expect(page.getByRole('heading', { name: '아직 이벤트가 없습니다' })).toBeVisible();
  mode = 'partial';
  state.status = { ...state.status, phase: 'partial', complete: false };
  state.events = [{ id: 'partial', title: '일부 수신 예시', time: state.startedAt, level: 'info', read: false, target: 'strategies', detail: '수신 환경을 확인할 수 없습니다.' }];
  state.realtime = { phase: 'reconciling', required: true, ordersAllowed: false, message: '예시 대조 필요', code: null,
    lastQuoteAt: null, lastNoticeAt: null, reconciledAt: null, price: null, fresh: false };
  await page.clock.fastForward(3500);
  await expect(page.locator('.event')).toContainText('환경 미확인');
  await expect(page.getByText(/이벤트 일부 수신/)).toBeVisible();
  await expect(page.getByRole('alert')).toContainText('KIS 실시간 대조 필요');
  await expect(page.getByRole('button', { name: '이 목록 읽음 처리' })).toBeDisabled();
  await expect(page.getByRole('link', { name: '전략 원인 화면', exact: true })).toHaveAttribute('href', '/strategies');
  await page.getByLabel('중요도').selectOption('error');
  await expect(page.getByRole('heading', { name: '조건에 맞는 이벤트가 없습니다' })).toBeVisible();
  await page.getByRole('button', { name: '필터 초기화' }).click();
  state.realtime.phase = 'connecting'; await page.clock.fastForward(3500);
  await expect(page.getByRole('alert')).toContainText('마지막 수신 기준 · KIS 실시간 연결 중 · 실시간 기준 신규 주문 차단');
  await expect(page.locator('.alerts-realtime summary')).toContainText('마지막 수신 기준 · KIS 실시간 연결 중');
  state.status.phase = 'loading'; await page.clock.fastForward(3500);
  await expect(page.locator('p.alerts-warning').filter({ hasText: '최신 이벤트 미확인' })).toBeVisible();
  mode = 'failure'; await page.clock.fastForward(3500);
  await expect(page.getByText(/최신 이벤트 미확인/)).toBeVisible();
  await expect(page.locator('.event')).toContainText('일부 수신 예시');
});

test('saving stopped DEMO and KIS strategies records their actual environment and opens it', async ({ page }) => {
  const posts: string[] = [];
  page.on('request', req => { if (req.method() === 'POST') posts.push(new URL(req.url()).pathname); });
  for (const [environment, label] of [['demo', 'DEMO'], ['kis-paper', 'KIS 모의']] as const) {
    const name = `알림 확인용 ${label} 전략`;
    await page.goto('/strategies?environment=' + environment);
    await expect(page.getByLabel('전략 환경')).toBeEnabled();
    await expect(page.getByLabel('전략 환경')).toHaveValue(environment);
    await page.getByLabel('전략 이름').fill(name);
    const saved = page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/strategies');
    await page.getByRole('button', { name: '전략 저장' }).click();
    expect((await saved).ok()).toBe(true);
    await page.getByRole('link', { name: '알림 열기' }).click();
    const row = page.locator('article.event').filter({ hasText: name }).first();
    await expect(row.locator('.alerts-meta')).toContainText(label);
    const state = await (await page.request.get('/api/state')).json();
    expect(state.events.find((e: { detail: string }) => e.detail === name)).toMatchObject({ environment, target: 'strategies' });
    expect(state.strategies.find((s: { name: string }) => s.name === name)).toMatchObject({ environment, active: false });
    await row.getByRole('link', { name: label + ' 전략 원인 화면' }).click();
    await expect(page.getByLabel('전략 환경')).toHaveValue(environment);
  }
  expect(posts).toEqual(['/api/strategies', '/api/strategies']);
});

test('alerts 4-tab WAI-ARIA help panel supports keyboard circular navigation and focus return with zero POST', async ({ page }) => {
  const state = snapshot();
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  const posts: string[] = [];
  page.on('request', req => { if (req.method() === 'POST') posts.push(req.url()); });

  await page.goto('/alerts');
  const toggle = page.getByRole('button', { name: '사용방법 도움말', exact: true });
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByRole('region', { name: '알림·이벤트 사용방법 도움말' })).toHaveCount(0);

  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  const helpRegion = page.getByRole('region', { name: '알림·이벤트 사용방법 도움말' });
  await expect(helpRegion).toBeVisible();

  // 토글 직후 Tab 1회로 도움말 패널 진입
  await page.keyboard.press('Tab');
  const closeBtn = helpRegion.getByRole('button', { name: '닫기', exact: true });
  await expect(closeBtn).toBeFocused();

  // 4탭 WAI-ARIA 순환 탐색 (ArrowRight / ArrowLeft / Home / End)
  const tablist = helpRegion.getByRole('tablist', { name: '알림·이벤트 도움말 분류' });
  const tabs = tablist.getByRole('tab');
  await expect(tabs).toHaveCount(4);
  await tabs.first().focus();
  await expect(tabs.nth(0)).toHaveAttribute('aria-selected', 'true');
  await expect(helpRegion).toContainText('운영 경보 HUD에서 긴급 상황부터 점검');

  await page.keyboard.press('ArrowRight');
  await expect(tabs.nth(1)).toBeFocused();
  await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true');
  await expect(helpRegion).toContainText('KIS 감사 투영 (paper:*)');

  await page.keyboard.press('End');
  await expect(tabs.nth(3)).toBeFocused();
  await expect(tabs.nth(3)).toHaveAttribute('aria-selected', 'true');
  await expect(helpRegion).toContainText('alerts-undated.json');

  await page.keyboard.press('ArrowRight');
  await expect(tabs.nth(0)).toBeFocused();
  await expect(tabs.nth(0)).toHaveAttribute('aria-selected', 'true');

  await page.keyboard.press('ArrowLeft');
  await expect(tabs.nth(3)).toBeFocused();

  await page.keyboard.press('Home');
  await expect(tabs.nth(0)).toBeFocused();

  // 닫기 시 토글 버튼으로 포커스 복귀
  await closeBtn.click();
  await expect(helpRegion).toHaveCount(0);
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(toggle).toBeFocused();
  expect(posts).toEqual([]);
});

test('alerts 4-card HUD enforces status honesty across unreceived, partial, missing paperRisk, and normal states', async ({ page }) => {
  await page.clock.install();
  const state = snapshot();
  state.events = [
    { id: 'paper:err1', time: '2026-11-20T01:00:00Z', title: 'KIS 주문 대조 실패', detail: '응답 오류', level: 'error', read: false, environment: 'kis-paper', target: 'paper' },
    { id: 'warn1', time: '2026-11-20T00:50:00Z', title: '신규 주문 긴급정지', detail: '긴급정지 켜짐', level: 'warning', read: false, environment: 'shared', target: 'risk' },
    { id: 'info1', time: '2026-11-20T00:40:00Z', title: 'DEMO 체결 완료', detail: '정상 체결', level: 'info', read: false, environment: 'demo', target: 'orders' },
    { id: 'err-read', time: '2026-11-20T00:30:00Z', title: '이전 오류', detail: '확인 완료', level: 'error', read: true, environment: 'kis-paper', target: 'settings' },
  ];

  let mode: 'unreceived' | 'partial' | 'no-paper-risk' | 'normal' = 'unreceived';
  const baseObserved = Date.parse(state.status.observedAt!);
  let stepOffset = 0;
  await page.route('**/api/state', route => {
    if (mode === 'unreceived') return route.fulfill({ status: 503, body: '' });
    const nowIso = new Date(baseObserved + stepOffset).toISOString();
    if (mode === 'partial') {
      return route.fulfill({
        json: {
          ...state,
          status: { ...state.status, phase: 'partial', complete: false, observedAt: nowIso, lastSuccessAt: nowIso },
          paperRisk: undefined,
        },
      });
    }
    if (mode === 'no-paper-risk') {
      return route.fulfill({
        json: {
          ...state,
          status: { ...state.status, phase: 'ready', complete: true, observedAt: nowIso, lastSuccessAt: nowIso },
          risk: { ...state.risk, halted: false },
          paperRisk: undefined,
          realtime: undefined,
        },
      });
    }
    return route.fulfill({
      json: {
        ...state,
        status: { ...state.status, phase: 'ready', complete: true, observedAt: nowIso, lastSuccessAt: nowIso },
        risk: { ...state.risk, halted: true },
        paperRisk: { day: '20261120', baselineEquity: 10000000, unresolvedCount: 2, orders: null },
        realtime: {
          phase: 'ready', required: true, ordersAllowed: true, message: 'REST 대조 완료',
          code: '005930', lastQuoteAt: nowIso, lastNoticeAt: null,
          reconciledAt: nowIso, price: 70000, fresh: true,
        },
      },
    });
  });

  const posts: string[] = [];
  page.on('request', req => { if (req.method() === 'POST') posts.push(req.url()); });

  await page.goto('/alerts');
  const hud = page.getByRole('region', { name: '운영 경보 관제 요약' });
  const cards = hud.locator('.alerts-hud-card');
  await expect(cards).toHaveCount(4);

  // !received: 모든 HUD 카드 '미확인', 0건/여유/정상 단정 금지
  for (let i = 0; i < 4; i++) {
    await expect(cards.nth(i)).toContainText('미확인');
    await expect(cards.nth(i)).not.toContainText('0건');
    await expect(cards.nth(i)).not.toContainText('여유');
    await expect(cards.nth(i)).not.toContainText('정상');
  }

  // received && !current (partial): 수신 기준 / 마지막 수신 기준 표기
  mode = 'partial';
  await page.getByRole('button', { name: '다시 확인', exact: true }).click();
  await expect(cards.nth(0)).toContainText('2건');
  await expect(cards.nth(0)).toContainText('수신 기준');
  await expect(cards.nth(1)).toContainText('수신 4 / 1,000건 (0%)');
  await expect(cards.nth(1)).toContainText('마지막 수신 기준');
  await expect(cards.nth(2)).toContainText('긴급정지 미확인');
  await expect(cards.nth(2)).toContainText('불명·전송중 미확인');

  // available && paperRisk/realtime undefined: 미확인 정직 표기
  mode = 'no-paper-risk';
  stepOffset += 3500;
  const polled1 = page.waitForResponse('**/api/state');
  await page.clock.fastForward(3500);
  await polled1;
  await expect(cards.nth(2)).toContainText('긴급정지 꺼짐 (정상)');
  await expect(cards.nth(2)).toContainText('불명·전송중 미확인');
  await expect(cards.nth(3)).toContainText('실시간 상태 미확인');
  await expect(cards.nth(3)).toContainText('허용 여부 미확인');

  // 정상 상태 + HUD 카드 1 원클릭 미읽음 주의·오류 필터
  mode = 'normal';
  stepOffset += 3500;
  const polled2 = page.waitForResponse('**/api/state');
  await page.clock.fastForward(3500);
  await polled2;
  await expect(cards.nth(0)).toContainText('오류 1 · 주의 1');
  await expect(cards.nth(2)).toContainText('긴급정지 켜짐 (신규 주문 차단)');
  await expect(cards.nth(2)).toContainText('불명·전송중 2건');
  await expect(cards.nth(3)).toContainText('대조 완료');
  await expect(cards.nth(3)).toContainText('실시간 주문 허용');

  await cards.nth(0).getByRole('button', { name: /미읽음 주의·오류/ }).click();
  await expect(page.locator('.event')).toHaveCount(2);
  await expect(page.locator('.event').nth(0)).toContainText('KIS 주문 대조 실패');
  await expect(page.locator('.event').nth(1)).toContainText('신규 주문 긴급정지');
  expect(posts).toEqual([]);
});

test('alerts HUD card 4 switches to blocked when realtime quoteSeconds expires and shows honest KIS REST status', async ({ page }) => {
  const baseEpoch = Date.parse('2026-11-20T05:00:00Z');
  await page.clock.install({ time: new Date(baseEpoch) });
  const state = snapshot();
  let elapsed = 0;
  let connMode: 'unqueried' | 'ready' | 'connected-expired-phase' | 'connected-expired-valid-until' | 'expired' | 'stale' | 'error' = 'unqueried';

  await page.route('**/api/state', route => {
    const nowIso = new Date(baseEpoch + elapsed).toISOString();
    const quoteIso = new Date(baseEpoch).toISOString();
    const baseConnection = connMode === 'unqueried'
      ? state.connection
      : {
        ...state.connection,
        configured: true,
        connected: connMode === 'ready' || connMode === 'connected-expired-phase' || connMode === 'connected-expired-valid-until',
        checkedAt: nowIso,
        status: {
          ...state.connection.status,
          phase: connMode === 'stale' ? 'stale' as const : connMode === 'error' ? 'error' as const : 'ready' as const,
          complete: connMode === 'ready' || connMode === 'connected-expired-phase' || connMode === 'connected-expired-valid-until',
          observedAt: nowIso,
          lastSuccessAt: nowIso,
        },
        authentication: {
          ...state.connection.authentication,
          phase: connMode === 'expired' || connMode === 'connected-expired-phase'
            ? 'expired' as const
            : connMode === 'error'
              ? 'error' as const
              : 'ready' as const,
          lastSuccessAt: nowIso,
          validUntil: connMode === 'expired' || connMode === 'connected-expired-phase' || connMode === 'connected-expired-valid-until'
            ? new Date(baseEpoch - 1000).toISOString()
            : new Date(baseEpoch + 3600_000).toISOString(),
        },
      };
    return route.fulfill({
      json: {
        ...state,
        startedAt: new Date(baseEpoch - 60_000).toISOString(),
        status: { ...state.status, phase: 'ready', complete: true, observedAt: nowIso, lastSuccessAt: nowIso },
        connection: baseConnection,
        realtime: {
          phase: 'ready',
          required: true,
          ordersAllowed: true,
          quoteSeconds: 5,
          message: 'REST 대조 완료',
          code: '005930',
          lastQuoteAt: quoteIso,
          lastNoticeAt: null,
          reconciledAt: quoteIso,
          price: 70000,
          fresh: true,
        },
      },
    });
  });

  await page.goto('/alerts');
  const card4 = page.getByRole('region', { name: '운영 경보 관제 요약' }).locator('.alerts-hud-card').nth(3);

  // 최초 계좌 조회 전 초기 상태는 '미연결'이 아닌 '미조회'로 구분 표기
  await expect(card4).toContainText('미조회 · 대조 완료');
  await expect(card4).not.toContainText('미연결 · 대조 완료');
  await expect(card4).toContainText('실시간 주문 허용');

  // 정상 연결 + 인증 유효
  connMode = 'ready';
  elapsed = 1000;
  const readyPoll = page.waitForResponse('**/api/state');
  await page.clock.fastForward(3500);
  await readyPoll;
  await expect(card4).toContainText('연결됨 · 대조 완료');
  await expect(card4).toContainText('실시간 주문 허용');

  // 실제 서버 조합(connected: true, status.phase: 'ready', authentication.phase: 'expired')은 '연결됨' 금지
  connMode = 'connected-expired-phase';
  elapsed += 1000;
  const connExpPhasePoll = page.waitForResponse('**/api/state');
  await page.clock.fastForward(3500);
  await connExpPhasePoll;
  await expect(card4).toContainText('잔고 캐시 유지 · 인증 만료');
  await expect(card4).not.toContainText('연결됨');

  // 실제 서버 조합(connected: true, status.phase: 'ready', authentication.phase: 'ready' + validUntil 경과)도 '연결됨' 금지
  connMode = 'connected-expired-valid-until';
  elapsed += 1000;
  const connExpUntilPoll = page.waitForResponse('**/api/state');
  await page.clock.fastForward(3500);
  await connExpUntilPoll;
  await expect(card4).toContainText('잔고 캐시 유지 · 인증 만료');
  await expect(card4).not.toContainText('연결됨');

  // 동일 realtime 스냅샷에서 serverNow만 quoteSeconds(5초) 만료 경계를 넘기면 즉시 차단 표기로 전환
  connMode = 'ready';
  elapsed = 6000;
  const expiredPoll = page.waitForResponse('**/api/state');
  await page.clock.fastForward(3500);
  await expiredPoll;
  await expect(card4).toContainText('실시간 주문 차단 (시세 유효기간 만료)');
  await expect(card4).not.toContainText('실시간 주문 허용');

  // KIS REST 연결 상태 정직 분류 (인증 만료 / 오래됨 / 오류)
  connMode = 'expired';
  elapsed += 3500;
  const pExp = page.waitForResponse('**/api/state');
  await page.clock.fastForward(3500);
  await pExp;
  await expect(card4).toContainText('인증 만료 · 대조 완료');

  connMode = 'stale';
  elapsed += 3500;
  const pStale = page.waitForResponse('**/api/state');
  await page.clock.fastForward(3500);
  await pStale;
  await expect(card4).toContainText('오래됨 · 대조 완료');

  connMode = 'error';
  elapsed += 3500;
  const pErr = page.waitForResponse('**/api/state');
  await page.clock.fastForward(3500);
  await pErr;
  await expect(card4).toContainText('오류 · 대조 완료');
});

test('alerts multidimensional triage uses serverNow KST clock, private history search, and severity sort with zero POST', async ({ page }) => {
  // 브라우저 시계는 2026-12-25, 서버 기준 시각(serverNow)은 2026-11-20 05:00Z (14:00 KST)
  const serverEpoch = Date.parse('2026-11-20T05:00:00Z');
  await page.clock.install({ time: new Date('2026-12-25T05:00:00Z') });

  const state = snapshot();
  state.startedAt = new Date(serverEpoch - 60_000).toISOString();
  state.status.observedAt = state.status.lastSuccessAt = new Date(serverEpoch).toISOString();
  state.events = [
    { id: 'today-info', time: '2026-11-20T04:30:00Z', title: '오늘 일반 안내', detail: '삼성전자 신호 확인', level: 'info', read: false, environment: 'demo', target: 'orders' },
    { id: 'today-error', time: '2026-11-20T02:00:00Z', title: '오늘 연결 오류', detail: 'KIS 토큰 확인 필요', level: 'error', read: false, environment: 'kis-paper', target: 'settings' },
    { id: 'within-7d-warn', time: '2026-11-17T03:00:00Z', title: '3일 전 주의', detail: '주문 한도 차단', level: 'warning', read: false, environment: 'shared', target: 'risk' },
    { id: 'old-device-today', time: '2026-12-25T01:00:00Z', title: '기기 날짜 일치 미래항목', detail: '브라우저 시계 테스트', level: 'info', read: true, environment: 'demo', target: 'paper' },
  ];

  let failPoll = false;
  let pollElapsed = 0;
  await page.route('**/api/state', route => {
    if (failPoll) return route.fulfill({ status: 503, body: '' });
    const nowIso = new Date(serverEpoch + pollElapsed).toISOString();
    return route.fulfill({
      json: {
        ...state,
        status: { ...state.status, phase: 'ready', complete: true, observedAt: nowIso, lastSuccessAt: nowIso },
      },
    });
  });
  const posts: string[] = [];
  page.on('request', req => { if (req.method() === 'POST') posts.push(req.url()); });

  await page.goto('/alerts');
  await expect(page.locator('.event')).toHaveCount(4);

  // 원인 영역 URL target 동기화
  const targetSelect = page.getByLabel('원인 영역', { exact: true });
  await targetSelect.selectOption('settings');
  await expect(page).toHaveURL(/target=settings/);
  await expect(page.locator('.event')).toHaveCount(1);
  await targetSelect.selectOption('all');
  await expect(page).not.toHaveURL(/target=/);

  // 심각도 우선 정렬 (error -> warning -> info)
  await page.getByLabel('정렬 기준', { exact: true }).selectOption('severity');
  await expect(page.locator('.event').nth(0)).toContainText('오늘 연결 오류');
  await expect(page.locator('.event').nth(1)).toContainText('3일 전 주의');

  // 프라이빗 검색 (history.state 저장, URL 미노출)
  const searchInput = page.getByLabel('이벤트 검색', { exact: true });
  await searchInput.fill('토큰');
  await expect(page.locator('.event')).toHaveCount(1);
  await expect(page).not.toHaveURL(/토큰|search|query/);
  expect(await page.evaluate(() => history.state?.alertsSearch)).toBe('토큰');
  await page.getByRole('button', { name: '검색 지우기', exact: true }).click();
  await expect(searchInput).toHaveValue('');
  await expect(searchInput).toBeFocused();

  // serverNow 기준 '오늘(KST)' 기간 필터 (2026-11-20 KST 2건만 포함, 기기 날짜 12-25 제외)
  const periodSelect = page.getByLabel('기간 필터', { exact: true });
  await periodSelect.selectOption('today');
  await expect(page.locator('.event')).toHaveCount(2);
  await expect(page.locator('.event')).not.toContainText(['기기 날짜 일치 미래항목']);

  // 재조회 실패(503) -> serverNow 무효화 -> 기간 옵션만 disabled + 목록 보류 + 확정 0건 문구 제거 + 백업 비활성화
  failPoll = true;
  const failedPoll = page.waitForResponse('**/api/state');
  await page.clock.fastForward(3500);
  await failedPoll;

  await expect(periodSelect).toBeEnabled();
  await expect(periodSelect.locator('option[value="today"]')).toBeDisabled();
  await expect(periodSelect.locator('option[value="24h"]')).toBeDisabled();
  await expect(periodSelect.locator('option[value="7d"]')).toBeDisabled();
  await expect(periodSelect.locator('option[value="all"]')).toBeEnabled();
  await expect(page.locator('.event')).toHaveCount(0);
  await expect(page.locator('.alerts-scope [role="status"]')).toHaveText('수신 4건 · 기준 시각 미확인으로 기간 필터 결과·미읽음 집계 보류');
  await expect(page.locator('.alerts-scope [role="status"]')).not.toContainText('0건');
  const bulkReadBtn = page.getByRole('button', { name: '이 목록 읽음 처리', exact: true });
  await expect(bulkReadBtn).toBeDisabled();
  await expect(page.getByText(/서버 기준 시각을 확인하거나 '전체 기간'으로 전환하세요/)).toBeVisible();
  const hub = page.getByRole('region', { name: '알림·이벤트 진단 및 감사 허브' });
  await expect(hub.getByRole('button', { name: 'JSON 내보내기' })).toBeDisabled();
  await expect(hub.getByRole('button', { name: 'CSV 내보내기' })).toBeDisabled();

  // serverNow 복구 시 정상 집계('수신 4건 중 표시 2건 · 이 목록 미읽음 2건' 및 '이 목록 2건 읽음 처리')로 복귀
  failPoll = false;
  pollElapsed += 7000;
  const recoveredPoll = page.waitForResponse('**/api/state');
  await page.clock.fastForward(3500);
  await recoveredPoll;
  await expect(page.locator('.alerts-scope')).toContainText('수신 4건 중 표시 2건 · 이 목록 미읽음 2건');
  await expect(page.getByRole('button', { name: '이 목록 2건 읽음 처리', exact: true })).toBeEnabled();
  await expect(page.locator('.event')).toHaveCount(2);

  // 다시 503 무효화 후 '전체 기간으로 전환' 클릭 -> 전체 4건 복원
  failPoll = true;
  const failedAgain = page.waitForResponse('**/api/state');
  await page.clock.fastForward(3500);
  await failedAgain;
  await page.getByRole('button', { name: '전체 기간으로 전환', exact: true }).click();
  await expect(periodSelect).toHaveValue('all');
  await expect(page.locator('.event')).toHaveCount(4);

  // 조건 지우기 통합 초기화
  await page.getByRole('button', { name: '조건 지우기', exact: true }).click();
  await expect(page.getByLabel('정렬 기준', { exact: true })).toHaveValue('newest');
  expect(posts).toEqual([]);
});

test('alerts preserves private search across URL filter changes, navigation, goBack, and scoped bulk read', async ({ page }) => {
  const state = snapshot();
  state.events = [
    { id: 'match-kis', time: '2026-11-20T04:55:00Z', title: 'KIS 토큰 만료 경고', detail: '핵심키워드 포함 KIS', level: 'warning', read: false, environment: 'kis-paper', target: 'settings' },
    { id: 'other-kis', time: '2026-11-20T04:54:00Z', title: 'KIS 일반 잔고 조회', detail: '일반 상세', level: 'warning', read: false, environment: 'kis-paper', target: 'settings' },
    { id: 'match-demo', time: '2026-11-20T04:53:00Z', title: 'DEMO 알림', detail: '핵심키워드 포함 DEMO', level: 'warning', read: false, environment: 'demo', target: 'orders' },
  ];
  const readPayloads: { ids: string[] }[] = [];
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.route('**/api/events/read', route => {
    const body = route.request().postDataJSON();
    readPayloads.push(body);
    for (const ev of state.events) {
      if (body.ids.includes(ev.id)) ev.read = true;
    }
    return route.fulfill({ json: {} });
  });

  await page.goto('/alerts');
  const searchInput = page.getByLabel('이벤트 검색', { exact: true });
  await searchInput.fill('핵심키워드');
  await expect(page.locator('article.event')).toHaveCount(2);

  // 검색 입력 후 URL 필터(환경 -> 중요도 -> 원인 영역) 연속 변경 시 검색어 절대 유실 금지
  await page.getByLabel('환경', { exact: true }).selectOption('kis-paper');
  await expect(searchInput).toHaveValue('핵심키워드');
  await page.getByLabel('중요도', { exact: true }).selectOption('warning');
  await expect(searchInput).toHaveValue('핵심키워드');
  await page.getByLabel('원인 영역', { exact: true }).selectOption('settings');
  await expect(searchInput).toHaveValue('핵심키워드');
  await expect(page).not.toHaveURL(/핵심키워드/);
  await expect(page.locator('article.event')).toHaveCount(1);
  await expect(page.locator('article.event').first()).toContainText('KIS 토큰 만료 경고');

  // 다른 화면 이동 후 뒤로 가기 시 검색어 + URL 필터 교집합 보존
  await page.locator('article.event').first().getByRole('link', { name: '연결·설정 원인 화면', exact: true }).click();
  await expect(page).toHaveURL(/\/settings/);
  await page.goBack();
  await expect(page).toHaveURL(/\/alerts\?.*env=kis-paper/);
  await expect(searchInput).toHaveValue('핵심키워드');
  await expect(page.locator('article.event')).toHaveCount(1);
  await expect(page.locator('.alerts-scope')).toContainText('수신 3건 중 표시 1건 · 이 목록 미읽음 1건');

  // 일괄 읽음 처리 시 검색+필터 교집합 1건('match-kis')만 전송
  await page.getByRole('button', { name: '이 목록 1건 읽음 처리', exact: true }).click();
  expect(readPayloads).toEqual([{ ids: ['match-kis'] }]);
});

test('alerts preserves latest search and cleared trackedRequestId across instanceId remount without stale location.state resurrection', async ({ page }) => {
  const baseEpoch = Date.parse('2026-11-20T05:00:00Z');
  await page.clock.install({ time: new Date(baseEpoch) });
  const state = snapshot();
  const reqId = '12345678-1234-4234-8234-1234567890ab';
  state.events = [
    { id: 'kis-tracked', time: '2026-11-20T04:58:00Z', title: 'KIS 주문 응답', detail: '추적 대상 이벤트', level: 'warning', read: false, environment: 'kis-paper', target: 'paper', requestId: reqId },
    { id: 'kis-search-hit', time: '2026-11-20T04:57:00Z', title: 'KIS 잔고 경보', detail: '리마운트검색대상 포함', level: 'warning', read: false, environment: 'kis-paper', target: 'settings' },
    { id: 'kis-search-miss', time: '2026-11-20T04:56:00Z', title: 'KIS 일반 경고', detail: '다른 상세', level: 'warning', read: false, environment: 'kis-paper', target: 'settings' },
  ];

  let instanceId = 'server-v1';
  let elapsed = 0;
  const readPayloads: { ids: string[] }[] = [];
  await page.route('**/api/state', route => {
    const nowIso = new Date(baseEpoch + elapsed).toISOString();
    return route.fulfill({
      json: {
        ...state,
        instanceId,
        startedAt: new Date(baseEpoch + elapsed - 60_000).toISOString(),
        status: { ...state.status, phase: 'ready', complete: true, observedAt: nowIso, lastSuccessAt: nowIso },
      },
    });
  });
  await page.route('**/api/events/read', route => {
    const body = route.request().postDataJSON();
    readPayloads.push(body);
    for (const ev of state.events) {
      if (body.ids.includes(ev.id)) ev.read = true;
    }
    return route.fulfill({ json: {} });
  });

  await page.goto('/alerts');

  // 1) 요청 ID 추적 설정 (location.state에 trackedRequestId 저장됨)
  const firstCard = page.locator('article.event').first();
  await firstCard.getByText('요청 ID', { exact: true }).click();
  await firstCard.getByRole('button', { name: '동일 요청 ID 추적', exact: true }).click();
  await expect(page.locator('.alerts-tracked-banner')).toContainText(`추적 요청 ID: ${reqId}`);
  await expect(page.locator('article.event')).toHaveCount(1);

  // 2) URL 필터 선택 -> 추적 해제(null 기록) -> 검색어 입력('리마운트검색대상')
  await page.getByLabel('환경', { exact: true }).selectOption('kis-paper');
  await page.getByRole('button', { name: '추적 해제', exact: true }).click();
  await expect(page.locator('.alerts-tracked-banner')).toHaveCount(0);
  const searchInput = page.getByLabel('이벤트 검색', { exact: true });
  await searchInput.fill('리마운트검색대상');
  await expect(page.locator('article.event')).toHaveCount(1);
  await expect(page.locator('article.event').first()).toContainText('KIS 잔고 경보');

  // 3) 서버 재시작(instanceId 변경 -> App.tsx <Routes key={instanceId}> 리마운트)
  instanceId = 'server-v2';
  elapsed += 3500;
  const remountPoll = page.waitForResponse('**/api/state');
  await page.clock.fastForward(3500);
  await remountPoll;

  // 리마운트 후에도 검색어 유지 + 해제된 trackedRequestId 미부활 확인
  await expect(page.getByLabel('이벤트 검색', { exact: true })).toHaveValue('리마운트검색대상');
  await expect(page.locator('.alerts-tracked-banner')).toHaveCount(0);
  await expect(page.locator('article.event')).toHaveCount(1);
  await expect(page.locator('article.event').first()).toContainText('KIS 잔고 경보');

  // 4) 일괄 읽음 처리 시 현재 검색+필터 교집합('kis-search-hit') 1건만 전송
  await page.getByRole('button', { name: '이 목록 1건 읽음 처리', exact: true }).click();
  expect(readPayloads).toEqual([{ ids: ['kis-search-hit'] }]);
});

test('alerts preserves urgent-unread and other presets across cause navigation goBack and instanceId remount', async ({ page }) => {
  const baseEpoch = Date.parse('2026-11-20T05:00:00Z');
  await page.clock.install({ time: new Date(baseEpoch) });
  const state = snapshot();
  const reqId = '87654321-4321-4321-8321-210987654321';
  state.events = [
    { id: 'warn-unread', time: '2026-11-20T04:58:00Z', title: '신규 주문 긴급정지', detail: '주의 미읽음', level: 'warning', read: false, environment: 'shared', target: 'risk' },
    { id: 'info-unread', time: '2026-11-20T04:57:00Z', title: '일반 안내 이벤트', detail: '안내 미읽음', level: 'info', read: false, environment: 'demo', target: 'orders', requestId: reqId },
  ];

  let instanceId = 'preset-v1';
  let elapsed = 0;
  const readPayloads: { ids: string[] }[] = [];
  await page.route('**/api/state', route => {
    const nowIso = new Date(baseEpoch + elapsed).toISOString();
    return route.fulfill({
      json: {
        ...state,
        instanceId,
        startedAt: new Date(baseEpoch + elapsed - 60_000).toISOString(),
        status: { ...state.status, phase: 'ready', complete: true, observedAt: nowIso, lastSuccessAt: nowIso },
      },
    });
  });
  await page.route('**/api/events/read', route => {
    const body = route.request().postDataJSON();
    readPayloads.push(body);
    for (const ev of state.events) {
      if (body.ids.includes(ev.id)) ev.read = true;
    }
    return route.fulfill({ json: {} });
  });

  await page.goto('/alerts');
  const presets = page.getByRole('group', { name: '빠른 트리아지 프리셋' });
  const urgentBtn = presets.getByRole('button', { name: '미읽음 주의·오류', exact: true });

  // 1) '미읽음 주의·오류' 프리셋 선택 -> 주의 1건만 표시 (URL에는 read=unread만 기록, 프리셋 쿼리 미노출)
  await urgentBtn.click();
  await expect(urgentBtn).toHaveAttribute('aria-pressed', 'true');
  await expect(page).toHaveURL(/\/alerts\?read=unread$/);
  await expect(page.locator('article.event')).toHaveCount(1);
  await expect(page.locator('article.event').first()).toContainText('신규 주문 긴급정지');

  // 2) 원인 화면 이동 -> goBack() 복귀 시 프리셋 유지 확인
  await page.locator('article.event').first().getByRole('link', { name: '위험관리 원인 화면', exact: true }).click();
  await expect(page).toHaveURL(/\/risk/);
  await page.goBack();
  await expect(page).toHaveURL(/\/alerts\?read=unread$/);
  await expect(urgentBtn).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('article.event')).toHaveCount(1);
  await expect(page.locator('article.event').first()).toContainText('신규 주문 긴급정지');

  // 3) instanceId 변경 리마운트 시에도 프리셋 유지 확인
  instanceId = 'preset-v2';
  elapsed += 3500;
  const remountPoll = page.waitForResponse('**/api/state');
  await page.clock.fastForward(3500);
  await remountPoll;
  await expect(presets.getByRole('button', { name: '미읽음 주의·오류', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('article.event')).toHaveCount(1);

  // 4) 일괄 읽음 클릭 시 주의 1건 ID만 전송 (안내 미읽음 제외!)
  await page.getByRole('button', { name: '이 목록 1건 읽음 처리', exact: true }).click();
  expect(readPayloads).toEqual([{ ids: ['warn-unread'] }]);

  // 5) 다른 프리셋('요청 ID 추적')도 리마운트 유지 + '조건 지우기' 후 리마운트 시 미부활 확인
  await presets.getByRole('button', { name: '요청 ID 추적', exact: true }).click();
  await expect(page.locator('article.event')).toHaveCount(1);
  await expect(page.locator('article.event').first()).toContainText('일반 안내 이벤트');
  instanceId = 'preset-v3';
  elapsed += 3500;
  const remountPoll2 = page.waitForResponse('**/api/state');
  await page.clock.fastForward(3500);
  await remountPoll2;
  await expect(presets.getByRole('button', { name: '요청 ID 추적', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('article.event')).toHaveCount(1);

  await page.getByRole('button', { name: '조건 지우기', exact: true }).click();
  await expect(page.locator('article.event')).toHaveCount(2);
  instanceId = 'preset-v4';
  elapsed += 3500;
  const remountPoll3 = page.waitForResponse('**/api/state');
  await page.clock.fastForward(3500);
  await remountPoll3;
  await expect(presets.getByRole('button', { name: '요청 ID 추적', exact: true })).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('article.event')).toHaveCount(2);
});

test('alerts clears all hidden preset flags on manual dropdown changes and keeps them cleared across goBack and remount', async ({ page }) => {
  const baseEpoch = Date.parse('2026-11-20T05:00:00Z');
  await page.clock.install({ time: new Date(baseEpoch) });
  const state = snapshot();
  const reqId = '99999999-4444-4444-8444-111111111111';
  state.events = [
    { id: 'kis-warn', time: '2026-11-20T04:58:00Z', title: 'KIS 주문 요청 차단', detail: '주의 항목', level: 'warning', read: false, environment: 'kis-paper', target: 'paper', requestId: reqId },
    { id: 'kis-info', time: '2026-11-20T04:57:00Z', title: 'KIS 연결·잔고 확인', detail: '정상 안내 항목', level: 'info', read: false, environment: 'kis-paper', target: 'settings' },
    { id: 'demo-info', time: '2026-11-20T04:56:00Z', title: 'DEMO 체결 완료', detail: '데모 정상 안내', level: 'info', read: false, environment: 'demo', target: 'orders' },
  ];

  let instanceId = 'manual-drop-v1';
  let elapsed = 0;
  const readPayloads: { ids: string[] }[] = [];
  await page.route('**/api/state', route => {
    const nowIso = new Date(baseEpoch + elapsed).toISOString();
    return route.fulfill({
      json: {
        ...state,
        instanceId,
        startedAt: new Date(baseEpoch + elapsed - 60_000).toISOString(),
        status: { ...state.status, phase: 'ready', complete: true, observedAt: nowIso, lastSuccessAt: nowIso },
      },
    });
  });
  await page.route('**/api/events/read', route => {
    const body = route.request().postDataJSON();
    readPayloads.push(body);
    for (const ev of state.events) {
      if (body.ids.includes(ev.id)) ev.read = true;
    }
    return route.fulfill({ json: {} });
  });

  await page.goto('/alerts');
  const presets = page.getByRole('group', { name: '빠른 트리아지 프리셋' });
  const urgentChip = presets.getByRole('button', { name: '미읽음 주의·오류', exact: true });
  const riskChip = presets.getByRole('button', { name: '차단·실패·위험', exact: true });
  const reqChip = presets.getByRole('button', { name: '요청 ID 추적', exact: true });

  // 1) 차단·실패·위험 프리셋 -> 원인 영역(target) 수동 변경 시 숨은 riskFailureOnly 해제되어 일반 info 포함
  await riskChip.click();
  await expect(riskChip).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('article.event')).toHaveCount(1);
  await page.getByLabel('원인 영역', { exact: true }).selectOption('settings');
  await expect(riskChip).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('article.event')).toHaveCount(1);
  await expect(page.locator('article.event').first()).toContainText('KIS 연결·잔고 확인');

  // 2) 요청 ID 추적 프리셋 -> 중요도(level) 수동 변경 시 숨은 requestIdOnly 해제되어 requestId 없는 info 포함
  await reqChip.click();
  await expect(reqChip).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('article.event')).toHaveCount(1);
  await page.getByLabel('중요도', { exact: true }).selectOption('info');
  await expect(reqChip).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('article.event')).toHaveCount(2);

  // 3) 미읽음 주의·오류 프리셋 -> 환경(env='kis-paper') 수동 변경 시 숨은 urgentOnly 해제되어 KIS info 포함
  await urgentChip.click();
  await expect(urgentChip).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('article.event')).toHaveCount(1);
  await page.getByLabel('환경', { exact: true }).selectOption('kis-paper');
  await expect(urgentChip).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('article.event')).toHaveCount(2);
  await expect(page.locator('article.event')).toContainText(['KIS 주문 요청 차단', 'KIS 연결·잔고 확인']);

  // 4) 원인 화면 이동 -> goBack() + instanceId 리마운트 후에도 숨은 프리셋 미부활 + info 포함 일괄 읽음 2건 정확 전송
  await page.locator('article.event').nth(1).getByRole('link', { name: '연결·설정 원인 화면', exact: true }).click();
  await expect(page).toHaveURL(/\/settings/);
  await page.goBack();
  await expect(urgentChip).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('article.event')).toHaveCount(2);

  instanceId = 'manual-drop-v2';
  elapsed += 3500;
  const remountPoll = page.waitForResponse('**/api/state');
  await page.clock.fastForward(3500);
  await remountPoll;
  await expect(urgentChip).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('article.event')).toHaveCount(2);

  await page.getByRole('button', { name: '이 목록 2건 읽음 처리', exact: true }).click();
  expect(readPayloads).toHaveLength(1);
  expect([...readPayloads[0].ids].sort()).toEqual(['kis-info', 'kis-warn']);
});

test('alerts info grouping preserves error/warning/requestId and pagination marks all filtered unread items', async ({ page }) => {
  const state = snapshot();
  const baseMs = Date.parse('2026-11-20T05:00:00Z');
  const generated: typeof state.events = [
    // 연속 동일 info 무요청ID 3건 -> 묶음 대상
    { id: 'grp-1', time: new Date(baseMs - 1_000).toISOString(), title: '전략 평가 완료', detail: '신호 없음 #1', level: 'info', read: false, environment: 'demo', target: 'strategies' },
    { id: 'grp-2', time: new Date(baseMs - 2_000).toISOString(), title: '전략 평가 완료', detail: '신호 없음 #2', level: 'info', read: false, environment: 'demo', target: 'strategies' },
    { id: 'grp-3', time: new Date(baseMs - 3_000).toISOString(), title: '전략 평가 완료', detail: '신호 없음 #3', level: 'info', read: false, environment: 'demo', target: 'strategies' },
    // 동일 title이어도 requestId가 있으면 절대 묶지 않음
    { id: 'req-1', time: new Date(baseMs - 4_000).toISOString(), title: '전략 평가 완료', detail: '요청 ID 보유', level: 'info', read: false, environment: 'demo', target: 'strategies', requestId: '11111111-2222-4333-8444-555555555555' },
    // 동일 warning 2건 -> 절대 묶지 않음
    { id: 'warn-a', time: new Date(baseMs - 5_000).toISOString(), title: '주문 한도 주의', detail: '주의 A', level: 'warning', read: false, environment: 'shared', target: 'risk' },
    { id: 'warn-b', time: new Date(baseMs - 6_000).toISOString(), title: '주문 한도 주의', detail: '주의 B', level: 'warning', read: false, environment: 'shared', target: 'risk' },
  ];
  // 총 30건이 되도록 24건 추가
  for (let i = 0; i < 24; i++) {
    generated.push({
      id: `item-${i + 1}`,
      time: new Date(baseMs - (10 + i) * 1_000).toISOString(),
      title: `일반 이벤트 ${i + 1}`,
      detail: `상세 ${i + 1}`,
      level: 'info',
      read: false,
      environment: 'demo',
      target: 'orders',
    });
  }
  state.events = generated;

  let readPayload: { ids: string[] } | null = null;
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.route('**/api/events/read', route => {
    readPayload = route.request().postDataJSON();
    for (const ev of state.events) {
      if (readPayload?.ids.includes(ev.id)) ev.read = true;
    }
    return route.fulfill({ json: {} });
  });

  await page.goto('/alerts');
  const groupToggle = page.getByRole('button', { name: '반복 안내 묶어보기', exact: true });
  await expect(groupToggle).toHaveAttribute('aria-pressed', 'false');

  // 기본 OFF: 30건 중 1페이지 25건 노출
  const pagination = page.getByRole('navigation', { name: '이벤트 페이지 이동' });
  await expect(pagination).toContainText('1–25 / 총 30건');
  await expect(page.locator('.event')).toHaveCount(25);
  await pagination.getByRole('button', { name: '다음 페이지', exact: true }).click();
  await expect(pagination).toContainText('26–30 / 총 30건');
  await expect(page.locator('.event')).toHaveCount(5);
  await pagination.getByRole('button', { name: '이전 페이지', exact: true }).click();
  await expect(pagination).toContainText('1–25 / 총 30건');

  // 묶어보기 ON: 3건 info 묶음 1개(.event-group), warning/requestId는 개별 .event 유지
  await groupToggle.click();
  await expect(groupToggle).toHaveAttribute('aria-pressed', 'true');
  const groupCard = page.locator('article.event-group');
  await expect(groupCard).toHaveCount(1);
  await expect(groupCard).toContainText('반복 안내 3건 묶음');
  await expect(page.locator('article.event').filter({ hasText: '요청 ID 보유' })).toHaveCount(1);
  await expect(page.locator('article.event').filter({ hasText: '주문 한도 주의' })).toHaveCount(2);

  // 펼치기 / 접기 동작
  await groupCard.getByRole('button', { name: '3건 펼치기', exact: true }).click();
  await expect(groupCard.locator('article.event')).toHaveCount(3);
  await groupCard.getByRole('button', { name: '묶음 접기', exact: true }).click();
  await expect(groupCard.locator('article.event')).toHaveCount(0);

  // 헤더 일괄 읽음은 현재 1페이지가 아닌 필터 일치 전체 30건 미읽음 ID를 전송
  await page.getByRole('button', { name: '이 목록 30건 읽음 처리', exact: true }).click();
  expect(readPayload).not.toBeNull();
  expect(readPayload!.ids).toHaveLength(30);
});

test('alerts info grouping caps expanded DOM cards to 25 per page while paginating and bulk-reading all matches', async ({ page }) => {
  const state = snapshot();
  const baseMs = Date.parse('2026-11-20T05:00:00Z');
  state.events = Array.from({ length: 28 }, (_, i) => ({
    id: `repeat-info-${i + 1}`,
    time: new Date(baseMs - i * 1000).toISOString(),
    title: '동일 반복 안내',
    detail: `반복 상세 ${i + 1}`,
    level: 'info' as const,
    read: false,
    environment: 'demo' as const,
    target: 'strategies' as const,
  }));

  let readPayload: { ids: string[] } | null = null;
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.route('**/api/events/read', route => {
    readPayload = route.request().postDataJSON();
    for (const ev of state.events) {
      if (readPayload?.ids.includes(ev.id)) ev.read = true;
    }
    return route.fulfill({ json: {} });
  });

  await page.goto('/alerts');
  await page.getByRole('button', { name: '반복 안내 묶어보기', exact: true }).click();

  // 1페이지(25건) 내 25건만 묶이고 펼침 시에도 페이지당 DOM .event <= 25 보장
  const pagination = page.getByRole('navigation', { name: '이벤트 페이지 이동' });
  await expect(pagination).toContainText('1–25 / 총 28건');
  const groupCard1 = page.locator('article.event-group');
  await expect(groupCard1).toHaveCount(1);
  await expect(groupCard1).toContainText('반복 안내 25건 묶음');
  await groupCard1.getByRole('button', { name: '25건 펼치기', exact: true }).click();
  expect(await page.locator('article.event').count()).toBeLessThanOrEqual(25);
  await expect(page.locator('article.event')).toHaveCount(25);

  // 다음 페이지 이동 시 나머지 3건 묶음 정상 표시
  await pagination.getByRole('button', { name: '다음 페이지', exact: true }).click();
  await expect(pagination).toContainText('26–28 / 총 28건');
  await expect(page.locator('article.event-group')).toContainText('반복 안내 3건 묶음');

  // 헤더 일괄 읽음은 2페이지와 무관하게 전체 28건 미읽음 ID를 전송
  await page.getByRole('button', { name: '이 목록 28건 읽음 처리', exact: true }).click();
  expect(readPayload).not.toBeNull();
  expect(readPayload!.ids).toHaveLength(28);
});

test('alerts single read, exact requestId tracing, ASCII control CSV defense, and responsive 0px overflow', async ({ page }) => {
  const serverEpoch = Date.parse('2026-11-20T05:00:00Z');
  await page.clock.install({ time: new Date(serverEpoch) });
  const state = snapshot();
  state.startedAt = new Date(serverEpoch - 60_000).toISOString();
  state.status.observedAt = state.status.lastSuccessAt = new Date(serverEpoch).toISOString();
  const sharedReqId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  state.events = [
    { id: 'paper:101', time: '2026-11-20T04:55:00Z', title: '\u0000=SUM(A1)', detail: '\n=SUM(A1:A2)', level: 'info', read: false, environment: 'kis-paper', target: 'paper', requestId: sharedReqId },
    { id: 'paper:102', time: '2026-11-20T04:56:00Z', title: '\n일반문자 제목', detail: '\t+1+1 수식 테스트', level: 'warning', read: false, environment: 'kis-paper', target: 'paper', requestId: sharedReqId },
    { id: 'detail-mention', time: '2026-11-20T04:54:00Z', title: '\u0007+1 언급 이벤트', detail: `본문 언급만 포함: ${sharedReqId}`, level: 'info', read: false, environment: 'demo', target: 'orders' },
    { id: 'ctrl-1', time: '2026-11-20T04:52:00Z', title: '\u001B@cmd 제어문자', detail: '\u007F-1 델 제어문자', level: 'info', read: false, environment: 'demo', target: 'orders' },
  ];

  let failSingleRead = true;
  let failStatePoll = false;
  const readCalls: { ids: string[] }[] = [];
  await page.route('**/api/state', route => (
    failStatePoll ? route.fulfill({ status: 503, body: '' }) : route.fulfill({ json: state })
  ));
  await page.route('**/api/events/read', route => {
    const body = route.request().postDataJSON();
    readCalls.push(body);
    if (failSingleRead) {
      return route.fulfill({ status: 500, json: { error: '저장소 오류' } });
    }
    for (const ev of state.events) {
      if (body.ids.includes(ev.id)) ev.read = true;
    }
    return route.fulfill({ json: {} });
  });

  await page.goto('/alerts');

  // KIS 감사 투영 배지 확인
  const firstCard = page.locator('article.event').first();
  await expect(firstCard).toContainText('KIS 감사 투영');

  // 개별 1건 읽음 확인: 실패 시 미읽음 보존 -> 재시도 성공 시 해당 1건만 읽음
  await firstCard.getByRole('button', { name: '읽음 확인', exact: true }).click();
  await expect(page.locator('.alerts-feedback')).toContainText('읽음 저장 결과를 확인하지 못했습니다');
  await expect(firstCard.locator('.unread-dot')).toHaveCount(1);

  failSingleRead = false;
  await firstCard.getByRole('button', { name: '읽음 확인', exact: true }).click();
  expect(readCalls).toEqual([{ ids: ['paper:102'] }, { ids: ['paper:102'] }]);
  await expect(firstCard.locator('.unread-dot')).toHaveCount(0);

  // 동일 요청 ID 추적: detail에만 UUID가 언급된 다른 이벤트('detail-mention')를 목록·일괄 읽음·백업에서 모두 제외
  await page.getByLabel('환경', { exact: true }).selectOption('kis-paper');
  const reqSummary = firstCard.getByText('요청 ID', { exact: true });
  await reqSummary.click();
  await firstCard.getByRole('button', { name: '동일 요청 ID 추적', exact: true }).click();
  await expect(page.locator('.alerts-tracked-banner')).toContainText(`추적 요청 ID: ${sharedReqId}`);
  await expect(page.getByLabel('이벤트 검색', { exact: true })).toHaveValue('');
  await expect(page).not.toHaveURL(new RegExp(sharedReqId));
  await expect(page.locator('article.event')).toHaveCount(2);
  await expect(page.locator('article.event')).not.toContainText(['언급 이벤트']);

  // 추적 중 JSON/CSV 백업은 정확 일치 2건만 포함 + POST 추가 없음
  const readCountBeforeExport = readCalls.length;
  const hub = page.getByRole('region', { name: '알림·이벤트 진단 및 감사 허브' });
  const [jsonDownload] = await Promise.all([
    page.waitForEvent('download'),
    hub.getByRole('button', { name: 'JSON 내보내기' }).click(),
  ]);
  expect(jsonDownload.suggestedFilename()).toBe('gon-stock-alerts-2026-11-20.json');
  const jsonBody = JSON.parse(await readFile((await jsonDownload.path())!, 'utf8'));
  expect(jsonBody.exportedCount).toBe(2);
  expect(jsonBody.events.map((e: { id: string }) => e.id).sort()).toEqual(['paper:101', 'paper:102']);

  const [csvDownload] = await Promise.all([
    page.waitForEvent('download'),
    hub.getByRole('button', { name: 'CSV 내보내기' }).click(),
  ]);
  expect(csvDownload.suggestedFilename()).toBe('gon-stock-alerts-2026-11-20.csv');
  const csvText = await readFile((await csvDownload.path())!, 'utf8');
  expect(csvText.startsWith('\uFEFF')).toBe(true);
  expect(csvText).toContain('"\'\u0000=SUM(A1)"');
  expect(csvText).toContain('"\'\n=SUM(A1:A2)"');
  expect(csvText).toContain('"\'\n일반문자 제목"');
  expect(csvText).toContain('"\'\t+1+1 수식 테스트"');
  expect(csvText).not.toContain('본문 언급만 포함');
  expect(readCalls).toHaveLength(readCountBeforeExport);

  // 추적 중 일괄 읽음은 정확 일치 미읽음 1건('paper:101')만 전송 ('detail-mention' 제외!)
  await page.getByRole('button', { name: '이 목록 1건 읽음 처리', exact: true }).click();
  expect(readCalls[readCalls.length - 1]).toEqual({ ids: ['paper:101'] });

  // 추적 해제 -> 전체 4건 복원 -> 비공백 ASCII 제어문자(\u0007+1, \u001B@cmd, \u007F-1) CSV 수식 방어 검증
  await page.getByRole('button', { name: '추적 해제', exact: true }).click();
  await expect(page.locator('.alerts-tracked-banner')).toHaveCount(0);
  await expect(page.locator('article.event')).toHaveCount(4);

  const [allCsvDownload] = await Promise.all([
    page.waitForEvent('download'),
    hub.getByRole('button', { name: 'CSV 내보내기' }).click(),
  ]);
  const allCsvText = await readFile((await allCsvDownload.path())!, 'utf8');
  expect(allCsvText).toContain('"\'\u0007+1 언급 이벤트"');
  expect(allCsvText).toContain('"\'\u001B@cmd 제어문자"');
  expect(allCsvText).toContain('"\'\u007F-1 델 제어문자"');

  // serverNow 무효화 시 전체 기간 백업 파일명 alerts-undated.{json,csv}
  failStatePoll = true;
  const failed = page.waitForResponse('**/api/state');
  await page.clock.fastForward(3500);
  await failed;
  const [undatedJson] = await Promise.all([
    page.waitForEvent('download'),
    hub.getByRole('button', { name: 'JSON 내보내기' }).click(),
  ]);
  expect(undatedJson.suggestedFilename()).toBe('alerts-undated.json');
  const [undatedCsv] = await Promise.all([
    page.waitForEvent('download'),
    hub.getByRole('button', { name: 'CSV 내보내기' }).click(),
  ]);
  expect(undatedCsv.suggestedFilename()).toBe('alerts-undated.csv');

  // 반응형 1440x900 / 390x844 / 320x740 가로 넘침 0px 검증
  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 390, height: 844 },
    { width: 320, height: 740 },
  ]) {
    await page.setViewportSize(viewport);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    expect(overflow, `${viewport.width}x${viewport.height}`).toBeLessThanOrEqual(0);
  }
});
