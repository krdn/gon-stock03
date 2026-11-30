import { expect, test } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { snapshot } from '../snapshot';

const expectedIssues = [
  ['dashboard', 150], ['market', 161], ['watchlist', 169], ['trade', 158], ['orders', 151],
  ['portfolio', 174], ['strategies', 175], ['backtest', 180], ['risk', 168], ['journal', 182],
  ['alerts', 179], ['data', 173], ['settings', 162], ['design', 185], ['paper', 166],
] as const;
const repository = 'https://github.com/krdn/gon-stock03';

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  test(`design first viewport and history keep the feedback target at ${viewport.width}px`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.route('**/api/state', route => route.fulfill({ json: snapshot() }));
    const mutations: string[] = [];
    page.on('request', req => { if (req.method() !== 'GET') mutations.push(req.method()); });
    await page.goto('/design');
    await expect(page.getByRole('group', { name: '로컬 상태', exact: true })).toContainText('정상');
    const topics = page.getByRole('group', { name: '설계 주제' }).getByRole('button');
    for (const topic of await topics.all()) await expect(topic).toBeInViewport({ ratio: 1 });
    const orders = page.locator('.screen-map').getByRole('button', { name: '주문·체결' });
    await expect(orders).toBeInViewport({ ratio: 1 });
    await orders.focus();
    await page.keyboard.press('Enter');
    const result = page.getByRole('region', { name: '주문·체결 설계 상세' });
    await expect(result).toBeFocused();
    const opinion = result.getByRole('link', { name: /주문·체결 의견 남기기/ });
    await expect(opinion).toHaveAttribute('href', repository + '/issues/151#issuecomment-new');
    await expect(opinion).toBeInViewport({ ratio: 1 });
    await result.getByRole('link', { name: '화면 열기' }).click();
    await expect(page).toHaveURL(/\/orders$/);
    await page.goBack();
    await page.reload();
    await expect(result.getByRole('heading', { name: '주문·체결', exact: true })).toBeInViewport({ ratio: 1 });
    await expect(opinion).toBeInViewport({ ratio: 1 });
    await page.getByRole('group', { name: '설계 주제' }).getByRole('button', { name: '화면별 상세' }).click();
    await page.goBack();
    await expect(page.getByRole('heading', { name: '화면 지도' })).toBeVisible();
    expect(mutations).toEqual([]);
  });
}

test('design screen issues match their topic including the linked trading settings', async ({ page }) => {
  await page.route('**/api/state', route => route.fulfill({ json: snapshot() }));
  for (const [id, issue] of expectedIssues) {
    await page.goto('/design?screen=' + id);
    const feedback = page.locator('.design-feedback');
    await expect(feedback).toHaveAttribute('href', repository + '/issues/' + issue + '#issuecomment-new');
    const name = await page.locator('.design-screen-detail h2').innerText();
    await expect(feedback).toHaveAccessibleName(name + ' 의견 남기기 새 탭');
  }
  await page.goto('/design?screen=settings');
  await expect(page.getByRole('link', { name: /매매 설정 의견 남기기/ })).toHaveAttribute('href', repository + '/issues/152#issuecomment-new');
  await page.getByRole('link', { name: '매매 설정 열기' }).click();
  await expect(page).toHaveURL(/\/settings\/trading(?:\/general)?$/);
  await page.goBack();
  await expect(page.locator('.design-screen-detail h2')).toHaveText('연결·설정');
});

test('design missing addresses, partial account and offline local data retain the right evidence', async ({ page }) => {
  const state = snapshot();
  state.connection.status = { ...state.connection.status, phase: 'partial', pages: 1, error: '예시 두 번째 페이지 누락' };
  let offline = false;
  await page.route('**/api/state', route => offline ? route.fulfill({ status: 503 }) : route.fulfill({ json: state }));
  for (const invalid of ['', 'unknown']) {
    await page.goto('/design?screen=' + invalid);
    await expect(page.getByRole('heading', { name: '화면을 찾을 수 없습니다' })).toBeVisible();
    await expect(page.locator('.design-feedback')).toHaveCount(0);
    await expect(page.getByRole('link', { name: '화면 열기', exact: true })).toHaveCount(0);
  }
  const topics = page.getByRole('group', { name: '설계 주제' });
  await topics.getByRole('button', { name: '화면별 상세' }).click();
  await expect(page.locator('.design-screen-detail h2')).toHaveText('대시보드');
  await expect(page.getByRole('group', { name: 'KIS 계좌 상태' })).toContainText('부분실패');
  await page.getByRole('group', { name: '설계 화면 선택' }).getByRole('button', { name: /설계실/ }).click();
  await expect(page).toHaveURL(/screen=design/);
  await expect(page.locator('.design-feedback')).toHaveAttribute('href', repository + '/issues/185#issuecomment-new');
  offline = true;
  await page.reload();
  await expect(page.getByRole('button', { name: '다시 확인' })).toBeVisible();
  await expect(page.getByRole('group', { name: 'KIS 계좌 상태' })).toContainText('미연결');
  await expect(page.locator('.design-screen-detail h2')).toHaveText('설계실');
  offline = false;
  await page.getByRole('button', { name: '다시 확인' }).click();
  await expect(page.getByRole('group', { name: '로컬 상태', exact: true })).toContainText('정상');
  await page.goto('/design?tab=flow&step=bad');
  await expect(page.getByRole('status').filter({ hasText: '주소의 주문 단계' })).toBeVisible();
  await page.getByRole('button', { name: /체결·취소/ }).press('Enter');
  await page.reload();
  await expect(page.locator('.step-detail')).toContainText('장중 미관측');
  await expect(page.locator('.step-detail')).toContainText('2026-11-20 #25 종결 시 예외 1건 기록');
});

test('mobile design separates the local guide from its GitHub file in keyboard order', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route('**/api/state', route => route.fulfill({ json: snapshot() }));
  await page.goto('/design');
  const guide = page.getByRole('link', { name: '이 PC에서 검토 지도 열기 (새 탭)', exact: true });
  const file = page.getByRole('link', { name: 'GitHub에서 검토 지도 파일 열기 (새 탭)', exact: true });
  await expect(guide).toHaveAttribute('href', 'http://127.0.0.1:4328/guide.html');
  await expect(guide).toHaveAttribute('target', '_blank');
  await expect(file).toHaveAttribute('href', /^https:\/\/github\.com\/krdn\/gon-stock03\/blob\/[a-f0-9]{40}\/docs\/architecture\/figures\/v1-guide\.html$/);
  await expect(file).toHaveAttribute('target', '_blank');
  await expect(page.getByText(/GitHub 파일 페이지에서 Download raw file/)).toBeVisible();
  await guide.focus();
  await expect(guide).toBeInViewport({ ratio: 1 });
  await page.keyboard.press('Tab');
  await expect(file).toBeFocused();
  await expect(file).toBeInViewport({ ratio: 1 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
});

test('design v2 4-tab WAI-ARIA help panel supports keyboard navigation, Escape focus return and zero mutations', async ({ page }) => {
  await page.route('**/api/state', route => route.fulfill({ json: snapshot() }));
  const mutations: string[] = [];
  page.on('request', req => { if (req.method() !== 'GET') mutations.push(req.method()); });
  await page.goto('/design');

  const toggle = page.getByRole('button', { name: '사용방법 도움말', exact: true });
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByRole('region', { name: '설계실 사용방법 도움말' })).toHaveCount(0);

  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  const helpRegion = page.getByRole('region', { name: '설계실 사용방법 도움말' });
  await expect(helpRegion).toBeVisible();

  const tablist = helpRegion.getByRole('tablist', { name: '설계실 도움말 분류' });
  const tabs = tablist.getByRole('tab');
  await expect(tabs).toHaveCount(4);
  await expect(tabs.nth(0)).toHaveAttribute('aria-selected', 'true');
  await expect(tabs.nth(0)).toHaveAttribute('tabindex', '0');
  await expect(tabs.nth(1)).toHaveAttribute('tabindex', '-1');

  await tabs.nth(0).focus();
  await page.keyboard.press('ArrowRight');
  await expect(tabs.nth(1)).toBeFocused();
  await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true');
  await expect(helpRegion).toContainText('Infisical 서버 전용 비밀 주입 경계');

  await page.keyboard.press('End');
  await expect(tabs.nth(3)).toBeFocused();
  await expect(helpRegion).toContainText('비-GET 요청 0건');

  await page.keyboard.press('ArrowLeft');
  await expect(tabs.nth(2)).toBeFocused();
  await expect(helpRegion).toContainText('#25 종결 예외 · #197 장중 운용 수용 경계 분리');
  await expect(helpRegion).toContainText('2026-11-20 종결');
  await expect(helpRegion).toContainText('장전 포트폴리오 운용 계획·승인 기반 KIS 모의 운용');

  await page.keyboard.press('Home');
  await expect(tabs.nth(0)).toBeFocused();

  await page.keyboard.press('Escape');
  await expect(page.getByRole('region', { name: '설계실 사용방법 도움말' })).toHaveCount(0);
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(toggle).toBeFocused();
  expect(mutations).toEqual([]);
});

test('design v2 HUD, Quick Nav, 16-screen explorer, extended tabs and zero-secret local backup', async ({ page }) => {
  const state = snapshot();
  state.connection.balance = {
    cash: 10_000_000,
    totalEquity: 12_000_000,
    positions: [{ code: '005930', name: '삼성전자', qty: 10, average: 70_000, price: 75_000 }],
  };
  state.connection.status = {
    ...state.connection.status,
    phase: 'partial',
    complete: false,
    pages: 1,
    lastSuccessAt: state.updatedAt,
    error: 'CANARY_RAW_ERROR_SECRET_TOKEN',
  };
  state.journal.push({
    id: 'j-e2e',
    date: '2026-11-30',
    code: '005930',
    text: 'CANARY_JOURNAL_BODY_TEXT',
  });
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  const mutations: string[] = [];
  page.on('request', req => { if (req.method() !== 'GET') mutations.push(req.method()); });

  await page.goto('/design');

  // Quick Nav 데드 #id 0건 검증
  const quickNavLinks = page.getByRole('navigation', { name: '설계실 빠른 이동' }).getByRole('link');
  await expect(quickNavLinks).toHaveCount(4);
  for (const link of await quickNavLinks.all()) {
    const href = await link.getAttribute('href');
    expect(href).toMatch(/^#design-/);
    await expect(page.locator(href!)).toHaveCount(1);
  }

  // 4카드 HUD + KIS 부분실패(이전 전체 성공값 · 최신 아님) + 읽기 전용 2화면·명시적 쓰기 14화면 + #25 종결/#197 대기 정합 확인
  const hud = page.locator('#design-hud');
  await expect(hud).toContainText('16/16 화면 v2');
  await expect(hud).toContainText('이전 전체 성공값 · 최신 아님');
  await expect(hud).toContainText('10건 조사');
  await expect(hud).toContainText('읽기 전용 2화면 · 명시적 쓰기 14화면');
  await expect(hud).toContainText('7단계');
  await expect(hud).toContainText('#25 종결(2026-11-20 · 부분체결 직후 잔량 취소 미관측 1건 예외)');
  await expect(hud).toContainText('#197(장전 포트폴리오 운용 계획·승인 기반 KIS 모의 운용) 장중 운용 수용 대기');

  // 16화면 통합 검색·필터 동작 및 .design-search-wrap 키보드 포커스 링 확인
  const explorer = page.locator('#design-explorer');
  await expect(explorer).toContainText('16 / 16화면');
  const screenSearchInput = explorer.getByLabel('16화면 통합 검색');
  await screenSearchInput.focus();
  const screenSearchOutline = await explorer.locator('.design-search-wrap').evaluate(el => {
    const s = getComputedStyle(el);
    return { style: s.outlineStyle, width: parseFloat(s.outlineWidth) };
  });
  expect(screenSearchOutline.style).not.toBe('none');
  expect(screenSearchOutline.width).toBeGreaterThanOrEqual(2);

  await explorer.getByLabel('안전 경계 필터').selectOption('read-only');
  await expect(explorer).toContainText('2 / 16화면');
  await expect(explorer).toContainText('데이터 상태');
  await expect(explorer).toContainText('설계실');
  await explorer.getByRole('button', { name: '필터 초기화' }).click();
  await screenSearchInput.fill('/settings/trading');
  await expect(explorer).toContainText('1 / 16화면');
  await expect(explorer).toContainText('매매 설정');

  // 로컬 백업 summary 키보드 포커스 내부 포커스 링(클리핑 방지) 및 JSON/Markdown 다운로드 카나리 0바이트 검증
  const backup = page.locator('#design-backup');
  const backupSummary = backup.locator('> summary');
  await explorer.locator('a, button').last().focus();
  await page.keyboard.press('Tab');
  await expect(backupSummary).toBeFocused();
  const backupFocusStyle = await backupSummary.evaluate(el => {
    const s = getComputedStyle(el);
    return {
      matchesFocusVisible: el.matches(':focus-visible'),
      outlineStyle: s.outlineStyle,
      outlineWidth: parseFloat(s.outlineWidth),
      outlineOffset: parseFloat(s.outlineOffset),
      boxShadow: s.boxShadow,
    };
  });
  expect(backupFocusStyle.matchesFocusVisible).toBe(true);
  expect(backupFocusStyle.outlineStyle).not.toBe('none');
  expect(backupFocusStyle.outlineWidth).toBeGreaterThanOrEqual(2);
  expect(backupFocusStyle.outlineOffset).toBeLessThanOrEqual(-2);
  expect(backupFocusStyle.boxShadow).toContain('inset');

  await backupSummary.click();
  await expect(backup).toContainText('이전 전체 성공값 · 최신 아님');

  const [jsonDownload] = await Promise.all([
    page.waitForEvent('download'),
    backup.getByRole('button', { name: '진단 JSON 저장' }).click(),
  ]);
  expect(jsonDownload.suggestedFilename()).toMatch(/^gon-stock03-design-diagnostic-.*\.json$/);
  const jsonPath = await jsonDownload.path();
  const jsonText = await readFile(jsonPath!, 'utf-8');
  const parsed = JSON.parse(jsonText);
  expect(parsed.schema).toBe('gon-stock03.design-diagnostic.v1');
  expect(parsed.securityBoundary.whitelistOnly).toBe(true);
  expect(parsed.coverage.totalScreens).toBe(16);
  expect(parsed.coverage.readOnlyScreens).toBe(2);
  expect(parsed.coverage.explicitWriteScreens).toBe(14);
  expect(jsonText).not.toContain('CANARY_RAW_ERROR_SECRET_TOKEN');
  expect(jsonText).not.toContain('CANARY_JOURNAL_BODY_TEXT');
  expect(jsonText).not.toContain('/settings/trading');

  const [mdDownload] = await Promise.all([
    page.waitForEvent('download'),
    backup.getByRole('button', { name: '진단 Markdown 저장' }).click(),
  ]);
  expect(mdDownload.suggestedFilename()).toMatch(/^gon-stock03-design-diagnostic-.*\.md$/);
  const mdText = await readFile((await mdDownload.path())!, 'utf-8');
  expect(mdText).toContain('이전 전체 성공값 · 최신 아님');
  expect(mdText).toContain('읽기 전용 2화면 · 명시적 쓰기 14화면');
  expect(mdText).toContain('#25 종결(2026-11-20 · 부분체결 직후 잔량 취소 미관측 1건 예외)');
  expect(mdText).toContain('#197(장전 포트폴리오 운용 계획·승인 기반 KIS 모의 운용) 장중 운용 수용 대기');
  expect(mdText).not.toContain('CANARY_RAW_ERROR_SECRET_TOKEN');
  expect(mdText).not.toContain('CANARY_JOURNAL_BODY_TEXT');

  // screens 탭 v2 업그레이드·안전 경계·실시간 맥락 카드 검증 (설계실 #300 PR 링크 포함)
  await page.getByRole('group', { name: '설계 주제' }).getByRole('button', { name: '화면별 상세' }).click();
  await expect(page.getByRole('heading', { name: 'v2 업그레이드 이력 · 운영 안전 경계 · 실시간 맥락' })).toBeVisible();
  await expect(page.locator('.design-v2-card')).toContainText('#284');
  await expect(page.locator('.design-v2-card')).toContainText('DashboardHelpPanel.tsx');
  await page.getByRole('group', { name: '설계 화면 선택' }).getByRole('button', { name: /설계실/ }).click();
  await expect(page.locator('.design-v2-card').getByRole('link', { name: '#300' })).toHaveAttribute('href', repository + '/pull/300');

  // architecture 탭 실시간 계층 + 5대 보안 불변식
  await page.getByRole('group', { name: '설계 주제' }).getByRole('button', { name: '시스템 구조' }).click();
  await expect(page.getByRole('heading', { name: '실시간 계층 연결 상태 (읽기 전용)' })).toBeVisible();
  await expect(page.getByRole('heading', { name: '5대 보안·격리 불변식 매트릭스' })).toBeVisible();
  await expect(page.locator('.design-invariant-card')).toHaveCount(5);

  // flow 탭 DEMO vs KIS 대조 + 현재 로컬 한도
  await page.getByRole('group', { name: '설계 주제' }).getByRole('button', { name: '주문 흐름' }).click();
  await expect(page.getByRole('heading', { name: /DEMO 합성 vs KIS 모의 대조/ })).toBeVisible();
  await expect(page.getByRole('heading', { name: '현재 로컬 긴급정지 · 공통 위험 한도' })).toBeVisible();

  // roadmap 탭 최근 완료 마일스톤
  await page.getByRole('group', { name: '설계 주제' }).getByRole('button', { name: '개발 단계' }).click();
  await expect(page.getByRole('heading', { name: '최근 완료 마일스톤' })).toBeVisible();
  await expect(page.locator('.design-milestone-card')).toHaveCount(4);

  // sources 탭 API 계약 지도 검색·필터 및 .design-search-wrap 포커스 링 검증
  await page.getByRole('group', { name: '설계 주제' }).getByRole('button', { name: '리서치·API' }).click();
  const apiSearchInput = page.getByLabel('API 계약 검색');
  await apiSearchInput.focus();
  const apiSearchOutline = await page.locator('.design-api-filter-bar .design-search-wrap').evaluate(el => {
    const s = getComputedStyle(el);
    return { style: s.outlineStyle, width: parseFloat(s.outlineWidth) };
  });
  expect(apiSearchOutline.style).not.toBe('none');
  expect(apiSearchOutline.width).toBeGreaterThanOrEqual(2);
  await apiSearchInput.fill('inquire-balance');
  await expect(page.locator('table tbody tr')).toHaveCount(3);
  await page.getByLabel('API 그룹 필터').selectOption('매매');
  await expect(page.locator('table tbody tr')).toHaveCount(1);

  expect(mutations).toEqual([]);
});

test('design v2 separates offline states honestly and keeps zero horizontal overflow across viewports', async ({ page }) => {
  await page.route('**/api/state', route => route.fulfill({ status: 503 }));
  await page.goto('/design');
  await expect(page.locator('#design-hud')).toContainText('미확인');

  await page.getByRole('group', { name: '설계 주제' }).getByRole('button', { name: '시스템 구조' }).click();
  await expect(page.locator('.design-layer-grid')).toContainText('미확인');

  await page.getByRole('group', { name: '설계 주제' }).getByRole('button', { name: '주문 흐름' }).click();
  await expect(page.locator('.design-risk-grid')).toContainText('미확인');

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/design');
  await page.getByRole('button', { name: '사용방법 도움말', exact: true }).click();
  await page.locator('#design-backup summary').click();
  for (const tabName of ['전체 설계', '화면별 상세', '시스템 구조', '주문 흐름', '개발 단계', '리서치·API']) {
    await page.getByRole('group', { name: '설계 주제' }).getByRole('button', { name: tabName, exact: true }).click();
    const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(scrollWidth, `overflow on mobile tab ${tabName}`).toBeLessThanOrEqual(390);
  }
});
