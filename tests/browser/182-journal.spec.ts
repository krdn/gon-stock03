import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import { snapshot } from '../snapshot';

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  test(`journal saves by keyboard and restores the private search on this visit at ${viewport.width}px`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const state = snapshot();
    const posts: string[] = [];
    page.on('request', req => { if (req.method() === 'POST') posts.push(new URL(req.url()).pathname); });
    await page.route('**/api/state', route => route.fulfill({ json: state }));
    await page.route('**/api/journal', route => {
      const { code, text } = route.request().postDataJSON();
      state.journal.unshift({ id: 'journal-example', date: '2026-11-20T01:30:00Z', code, text });
      return route.fulfill({ json: {} });
    });

    await page.goto('/journal');
    const stock = page.getByRole('combobox', { name: '종목' });
    const memo = page.getByRole('textbox', { name: '매매 메모' });
    const save = page.getByRole('button', { name: '일지 저장' });
    const search = page.getByRole('textbox', { name: '일지 검색' });
    await expect(page.getByText('기록이 쌓이면 원칙이 보입니다')).toBeVisible();
    await expect(save).toBeInViewport({ ratio: 1 });
    await stock.focus(); await page.keyboard.press('ArrowDown'); await expect(stock).toHaveValue('000660');
    await page.keyboard.press('Tab'); await expect(memo).toBeFocused();
    await memo.fill('예시 메모 · 분할 진입');
    await page.keyboard.press('Tab'); await expect(save).toBeFocused(); await page.keyboard.press('Enter');
    const row = page.locator('.journal-entry');
    await expect(row).toHaveText(/SK하이닉스.*000660.*분할 진입/);
    for (const term of ['분할', '000660', 'sk하이닉스', '일치하지 않는 내용']) {
      await search.fill(term);
      await expect(row).toHaveCount(term === '일치하지 않는 내용' ? 0 : 1);
    }
    await expect(page.getByText('검색 결과가 없습니다', { exact: true })).toBeVisible();
    await expect(page.locator('.journal-source')).toContainText('검색 0건 / 전체 1건');
    await page.reload(); await expect(search).toHaveValue('일치하지 않는 내용');
    await page.getByRole('link', { name: '화면 설계', exact: true }).click();
    await expect(page).toHaveURL(/\/design\?screen=journal$/);
    await page.goBack(); await expect(page).toHaveURL(/\/journal$/);
    await expect(search).toHaveValue('일치하지 않는 내용');
    const clear = page.getByRole('button', { name: '검색 지우기' });
    await clear.focus(); await page.keyboard.press('Enter');
    await expect(search).toBeFocused(); await expect(row).toHaveCount(1);
    if (viewport.width === 390) {
      await page.getByRole('button', { name: '메모 작성' }).focus();
      await page.keyboard.press('Enter'); await expect(stock).toBeFocused();
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(posts).toEqual(['/api/journal']);
  });
}

test('journal distinguishes loading, unavailable and incomplete records from a confirmed empty list', async ({ page }) => {
  const now = Date.now();
  await page.clock.install({ time: now });
  const state = snapshot();
  const previous = new Date(now - state.status.staleAfterMs - 1).toISOString();
  state.status.observedAt = state.status.lastSuccessAt = previous;
  const posts: string[] = [];
  page.on('request', req => { if (req.method() === 'POST') posts.push(new URL(req.url()).pathname); });
  let release!: () => void;
  const loading = new Promise<void>(resolve => { release = resolve; });
  let failed = true;
  await page.route('**/api/state', async route => {
    await loading;
    return failed ? route.fulfill({ status: 503 }) : route.fulfill({ json: state });
  });
  await page.goto('/journal');
  const save = page.getByRole('button', { name: '일지 저장' });
  await expect(page.getByText('저장한 기록을 불러오는 중입니다.')).toBeVisible();
  await expect(page.getByText('기록이 쌓이면 원칙이 보입니다')).toHaveCount(0);
  release();
  await expect(page.getByText('저장한 기록을 확인하지 못했습니다.')).toBeVisible();
  await expect(save).toBeDisabled();
  failed = false; state.status.phase = 'partial'; state.status.complete = false;
  await page.getByRole('button', { name: '다시 확인' }).click();
  await expect(page.getByText('전체 기록을 확인하지 못했습니다. 받은 기록만 표시합니다.')).toBeVisible();
  await expect(page.locator('.journal-source')).not.toContainText('0건');
  await expect(save).toBeDisabled();
  // Replaying the same observation cannot turn an expired success into a new one.
  state.status.phase = 'ready'; state.status.complete = true;
  await page.getByRole('button', { name: '다시 확인' }).click();
  await expect(page.getByRole('group', { name: '로컬 상태', exact: true })).toContainText('오래됨');
  await expect(save).toBeDisabled();
  const memo = page.getByRole('textbox', { name: '매매 메모' });
  await memo.fill('연결이 일시 중단된 동안의 초안');
  await save.evaluate((button: HTMLButtonElement) => button.form!.requestSubmit());
  await expect(page.getByRole('alert')).toContainText('최신 로컬 상태');
  await expect(memo).toHaveValue('연결이 일시 중단된 동안의 초안'); expect(posts).toEqual([]);

  state.status.observedAt = state.status.lastSuccessAt = new Date(now).toISOString();
  await page.getByRole('button', { name: '로컬 상태 확인' }).click();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(page.getByText('기록이 쌓이면 원칙이 보입니다')).toBeVisible();
  await expect(save).toBeEnabled();
  await expect(memo).toHaveValue('연결이 일시 중단된 동안의 초안');
  failed = true;
  const response = page.waitForResponse('**/api/state'); await page.clock.fastForward(3500); await response;
  await expect(page.getByText('마지막으로 받은 기록입니다. 최신 목록을 확인해야 합니다.')).toBeVisible();
  await expect(save).toBeDisabled(); await expect(memo).toHaveValue('연결이 일시 중단된 동안의 초안');
  await expect(page.getByText('기록이 쌓이면 원칙이 보입니다')).toHaveCount(0);
});

test('journal retains an edited draft on a lost reply and checks the full list without a second write', async ({ page }) => {
  const state = snapshot();
  state.journal = [{ id: 'previous', code: '005930', date: '2026-11-20T00:00:00Z', text: '이전 예시' }];
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const writes: string[] = [];
  await page.route('**/api/journal', async route => {
    const { code, text } = route.request().postDataJSON();
    writes.push(text);
    await gate;
    state.journal.unshift({ id: 'ack-lost', code, text, date: '2026-11-20T01:30:00Z' });
    return route.abort();
  });
  await page.goto('/journal');
  const memo = page.getByRole('textbox', { name: '매매 메모' });
  await page.getByLabel('일지 검색').fill('검색 밖');
  await memo.fill('첫 번째 메모');
  await page.getByRole('button', { name: '일지 저장' }).click();
  try {
    await expect.poll(() => writes.length).toBe(1);
    await memo.fill('응답 전에 수정한 메모');
  } finally { release(); }
  await expect(page.locator('.journal-feedback')).toContainText('저장 결과를 확인하지 못했습니다');
  await page.getByRole('button', { name: '전체 기록 확인' }).click();
  await expect(page.getByRole('heading', { name: '나의 기록' })).toBeFocused();
  await expect(page.locator('.journal-entry').first()).toContainText('첫 번째 메모');
  await expect(memo).toHaveValue('응답 전에 수정한 메모');
  expect(writes).toEqual(['첫 번째 메모']);
});

test('journal scopes incomplete searches and blocks a stock that disappears during editing', async ({ page }) => {
  const now = Date.now();
  await page.clock.install({ time: now });
  const state = snapshot();
  state.status.observedAt = state.status.lastSuccessAt = new Date(now - 1_000).toISOString();
  await page.setViewportSize({ width: 390, height: 844 });
  const receivedInstruments = state.instruments.filter(s => s.code === '000660');
  state.instruments = [];
  state.journal = [{ id: 'subset', code: '005930', text: '수신한 예시', date: '2026-11-20T01:30:00Z' }];
  state.status.phase = 'partial'; state.status.complete = false;
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.goto('/journal');
  await page.getByLabel('일지 검색').fill('다른 기록');
  await expect(page.getByText('받은 기록에서 검색 결과가 없습니다')).toBeVisible();
  await expect(page.locator('.journal-source')).toContainText('검색 0건 / 수신 1건');
  const stock = page.getByRole('combobox', { name: '종목' });
  await expect(stock).toContainText('종목 목록 미확인');
  await page.getByRole('button', { name: '메모 작성' }).click();
  await expect(page.getByLabel('매매 메모')).toBeFocused();
  await page.getByLabel('매매 메모').fill('종목을 확인하기 전의 초안');
  await page.locator('.journal-compose form').evaluate((form: HTMLFormElement) => form.requestSubmit());
  await expect(page.getByRole('alert')).toHaveCount(0);
  state.instruments = receivedInstruments;
  state.status.observedAt = state.status.lastSuccessAt = new Date(now).toISOString();
  state.status.phase = 'ready'; state.status.complete = true;
  await page.getByRole('button', { name: '다시 확인' }).click();
  const save = page.getByRole('button', { name: '일지 저장' });
  await expect(save).toBeEnabled(); await expect(stock).toHaveValue('000660');
  await page.getByLabel('매매 메모').fill('다음 확인 전까지 남길 초안');
  state.instruments = [];
  const response = page.waitForResponse('**/api/state'); await page.clock.fastForward(3500); await response;
  await expect(stock).toHaveValue(''); await expect(stock).toBeDisabled(); await expect(save).toBeDisabled();
  await expect(page.getByLabel('매매 메모')).toHaveValue('다음 확인 전까지 남길 초안');
});

test('journal restores the matching search on same-page history changes', async ({ page }) => {
  const state = snapshot();
  state.journal = [{ id: 'example', code: '000660', text: '분할 진입', date: '2026-11-20T01:30:00Z' }];
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.goto('/journal?view=notes');
  const search = page.getByLabel('일지 검색');
  await search.fill('분할');
  await page.getByRole('navigation', { name: '주 메뉴' }).getByRole('link', { name: '매매일지' }).click();
  await expect(page).toHaveURL(/\/journal$/); await expect(search).toHaveValue('');
  await search.fill('000660');
  await page.goBack(); await expect(page).toHaveURL(/\/journal\?view=notes$/);
  await expect(search).toHaveValue('분할');
  await page.goForward(); await expect(search).toHaveValue('000660');
});

test('journal 4-tab WAI-ARIA help panel opens, supports keyboard navigation, and restores focus without POST', async ({ page }) => {
  const state = snapshot();
  const posts: string[] = [];
  page.on('request', req => { if (req.method() === 'POST') posts.push(new URL(req.url()).pathname); });
  await page.route('**/api/state', route => route.fulfill({ json: state }));

  await page.goto('/journal');
  const toggle = page.getByRole('button', { name: '사용방법 도움말' });
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByRole('region', { name: '매매일지 사용방법 도움말' })).toHaveCount(0);

  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  const helpRegion = page.getByRole('region', { name: '매매일지 사용방법 도움말' });
  await expect(helpRegion).toBeVisible();

  // 토글 직후 Tab 키로 도움말 내부에 자연스럽게 진입한다.
  await page.keyboard.press('Tab');
  const closeButton = helpRegion.getByRole('button', { name: '닫기' });
  await expect(closeButton).toBeFocused();
  await page.keyboard.press('Tab');

  const tab1 = helpRegion.getByRole('tab', { name: '처음부터 따라하기' });
  const tab2 = helpRegion.getByRole('tab', { name: '복기 프레임워크·태그·템플릿 사전' });
  const tab4 = helpRegion.getByRole('tab', { name: '검색·필터·내보내기·FAQ' });
  await expect(tab1).toBeFocused();
  await expect(tab1).toHaveAttribute('aria-selected', 'true');
  await expect(helpRegion.getByRole('tabpanel')).toContainText('Ctrl+Enter');

  await page.keyboard.press('ArrowRight');
  await expect(tab2).toBeFocused();
  await expect(tab2).toHaveAttribute('aria-selected', 'true');
  await expect(helpRegion.getByRole('tabpanel')).toContainText('[진입]');

  await page.keyboard.press('End');
  await expect(tab4).toBeFocused();
  await expect(tab4).toHaveAttribute('aria-selected', 'true');
  await expect(helpRegion.getByRole('tabpanel')).toContainText('history.state');

  // End 이후 ArrowRight 순환 및 ArrowLeft 역순환, Home 복귀 검증
  await page.keyboard.press('ArrowRight');
  await expect(tab1).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect(tab4).toBeFocused();
  await page.keyboard.press('Home');
  await expect(tab1).toBeFocused();

  await closeButton.click();
  await expect(helpRegion).toHaveCount(0);
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(toggle).toBeFocused();
  expect(posts).toEqual([]);
});

test('journal templates protect draftRevision, Ctrl+Enter saves, and stock context reflects live DEMO/KIS state', async ({ page }) => {
  const state = snapshot();
  state.positions = [{ code: '005930', qty: 3, average: 71234.5678 }];
  state.orders = [{
    id: 'ord-1',
    requestId: 'req-1',
    code: '005930',
    side: 'buy',
    qty: 3,
    price: 71200,
    filledPrice: 71234.5678,
    status: 'filled',
    createdAt: '2026-11-20T01:00:00Z',
    filledAt: '2026-11-20T01:01:00Z',
    source: 'manual',
    fee: 0,
  }];
  let gate: Promise<void> | null = null;
  let release!: () => void;
  const saved: { code: string; text: string }[] = [];

  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.route('**/api/journal', async route => {
    const body = route.request().postDataJSON();
    saved.push(body);
    if (gate) await gate;
    state.journal.unshift({ id: `j-${saved.length}`, date: '2026-11-20T02:00:00Z', code: body.code, text: body.text });
    state.revision += 1;
    await route.fulfill({ json: {} });
  });

  await page.goto('/journal');
  const memo = page.getByRole('textbox', { name: '매매 메모' });
  const contextCard = page.getByRole('region', { name: '선택 종목 복기 맥락' });

  // KIS 미조회 시 미확인, DEMO 소수점 4자리 평단 및 체결 건수 확인
  await expect(contextCard).toContainText('삼성전자');
  await expect(contextCard).toContainText('보유 3주 · 평단 71,234.5678원');
  await expect(contextCard).toContainText('DEMO 체결 1건');
  await expect(contextCard).toContainText('KIS 잔고 미확인');

  // 4종 원클릭 복기 템플릿 삽입·덧붙이기 및 글자수 진행 바 확인
  await page.getByRole('button', { name: '진입 근거', exact: true }).click();
  await expect(memo).toBeFocused();
  await expect(memo).toHaveValue(/\[진입\]/);
  await page.getByRole('button', { name: '청산 복기', exact: true }).click();
  await expect(memo).toHaveValue(/\[진입\][\s\S]*\[청산\]/);
  await page.getByRole('button', { name: '실수·교훈', exact: true }).click();
  await expect(memo).toHaveValue(/\[실수\]/);

  // 1,800자 이상 주의 및 2,000자 상한 클램프 표시
  await memo.fill('가'.repeat(1850));
  await expect(page.locator('.journal-char-status')).toContainText('주의');
  await memo.fill('나'.repeat(1990));
  await page.getByRole('button', { name: '원칙 점검', exact: true }).click();
  expect((await memo.inputValue()).length).toBe(2000);
  await expect(page.locator('.journal-char-status')).toContainText('2,000자 한도 도달');

  // Ctrl+Enter 단축키로 저장
  await memo.fill('[진입] 단축키로 저장하는 분할 진입 메모');
  await memo.press('Control+Enter');
  await expect.poll(() => saved.length).toBe(1);
  await expect(memo).toHaveValue('');
  await expect(page.locator('.journal-entry').first()).toContainText('단축키로 저장하는 분할 진입 메모');

  // 저장 응답 대기 중 템플릿 클릭 시 draftRevision 증가로 초안 보존 검증
  gate = new Promise<void>(resolve => { release = resolve; });
  await memo.fill('응답 대기 중 제출 메모');
  await page.getByRole('button', { name: '일지 저장' }).click();
  try {
    await expect.poll(() => saved.length).toBe(2);
    await page.getByRole('button', { name: '원칙 점검', exact: true }).click();
    await expect(memo).toHaveValue(/\[원칙\]/);
  } finally {
    gate = null;
    release();
  }
  await expect(page.getByRole('button', { name: '일지 저장' })).toBeEnabled();
  await expect(memo).toHaveValue(/\[원칙\]/);

  // KIS 전체 잔고 확인 후 선택 종목 맥락 카드가 KIS 보유를 정확히 반영하는지 검증
  const nowIso = new Date().toISOString();
  state.status.observedAt = state.status.lastSuccessAt = nowIso;
  state.revision += 1;
  state.connection = {
    ...state.connection,
    configured: true,
    connected: true,
    checkedAt: nowIso,
    status: { ...state.connection.status, phase: 'ready', complete: true, observedAt: nowIso, lastSuccessAt: nowIso, pages: 1 },
    balance: {
      cash: 500000,
      totalEquity: 640000,
      positions: [{ code: '005930', name: '삼성전자', qty: 2, average: 70500.25, price: 70000 }],
    },
  };
  await Promise.all([
    page.waitForResponse('**/api/state'),
    page.getByRole('button', { name: '전체 기록 확인' }).click(),
  ]);
  await expect(contextCard).toContainText('보유 2주 · 평단 70,500.25원');
});

test('journal supports multi-dimensional filters, sorting, card actions, pagination clamp, and full reset', async ({ page }) => {
  // KST 2026-11-20 12:00:00 고정
  const epoch = Date.UTC(2026, 10, 20, 3, 0, 0);
  await page.clock.install({ time: epoch });
  const state = snapshot();
  state.startedAt = new Date(epoch - 60_000).toISOString();
  state.status.observedAt = state.status.lastSuccessAt = new Date(epoch).toISOString();

  await page.addInitScript(() => {
    const copied: string[] = [];
    (window as Window & { __copied?: string[] }).__copied = copied;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (value: string) => {
          copied.push(value);
        },
      },
    });
  });

  // 25건 생성: 21건은 일반 오래된 기록(45일 전), 4건은 최신·태그·종목별 테스트 기록
  const entries = [
    { id: 'rec-today-entry', code: '005930', date: '2026-11-20T01:30:00Z', text: '[진입] 오늘 삼성전자 분할 매수 근거 확인' },
    { id: 'rec-3d-exit', code: '000660', date: '2026-11-17T02:00:00Z', text: '[청산] SK하이닉스 목표가 익절 ' + '상세복기'.repeat(20) },
    { id: 'rec-15d-rule', code: '035420', date: '2026-11-05T02:00:00Z', text: '[원칙] NAVER 비중 상한 규칙 준수' },
    { id: 'rec-45d-mistake', code: '005930', date: '2026-10-05T02:00:00Z', text: '[실수] 추격 매수 금지 교훈 기록' },
  ];
  for (let i = 1; i <= 21; i++) {
    entries.push({
      id: `rec-old-${i}`,
      code: i % 2 === 0 ? '005930' : '000660',
      date: new Date(epoch - (46 + i) * 86_400_000).toISOString(),
      text: `과거 일반 기록 #${i}`,
    });
  }
  state.journal = entries;

  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.route('**/api/journal', async route => {
    const { code, text } = route.request().postDataJSON();
    state.journal.unshift({ id: 'rec-new', code, text, date: new Date(epoch + 1000).toISOString() });
    state.revision += 1;
    await route.fulfill({ json: {} });
  });

  await page.goto('/journal');

  // 25건 페이지네이션(1-20 → 21-25 → 1-20) 검증
  await expect(page.locator('.journal-entry')).toHaveCount(20);
  await expect(page.locator('.journal-page-range')).toContainText('1–20 / 총 25건');
  await page.getByRole('button', { name: '다음 페이지' }).click();
  await expect(page.locator('.journal-entry')).toHaveCount(5);
  await expect(page.locator('.journal-page-range')).toContainText('21–25 / 총 25건');

  // 2페이지 상태에서 필터 적용 시 1페이지로 안전 클램프
  const targetSelect = page.getByRole('combobox', { name: '대상 필터' });
  await targetSelect.selectOption('035420');
  await expect(page.locator('.journal-entry')).toHaveCount(1);
  await expect(page.locator('.journal-entry').first()).toContainText('NAVER');
  await expect(page.locator('.journal-source')).toContainText('검색 1건 / 전체 25건');

  // 조건 지우기 → 1페이지 20건 복원
  await page.getByRole('button', { name: '조건 지우기' }).click();
  await expect(page.locator('.journal-entry')).toHaveCount(20);
  await expect(page.locator('.journal-page-range')).toContainText('1–20 / 총 25건');

  // 복기 유형 필터 칩 검증
  const tagGroup = page.getByRole('group', { name: '복기 유형 필터' });
  await tagGroup.getByRole('button', { name: '청산', exact: true }).click();
  await expect(page.locator('.journal-entry')).toHaveCount(1);
  await expect(page.locator('.journal-entry').first()).toContainText('목표가 익절');
  await tagGroup.getByRole('button', { name: '전체', exact: true }).click();

  // KST 기간 필터 검증 (오늘 1건, 최근 7일 2건, 최근 30일 3건)
  const periodSelect = page.getByRole('combobox', { name: '기간 필터' });
  await periodSelect.selectOption('today');
  await expect(page.locator('.journal-entry')).toHaveCount(1);
  await periodSelect.selectOption('7d');
  await expect(page.locator('.journal-entry')).toHaveCount(2);
  await periodSelect.selectOption('30d');
  await expect(page.locator('.journal-entry')).toHaveCount(3);
  await periodSelect.selectOption('all');

  // 4종 정렬 검증
  const sortSelect = page.getByRole('combobox', { name: '정렬 기준' });
  await sortSelect.selectOption('longest');
  await expect(page.locator('.journal-entry').first()).toContainText('목표가 익절');
  await sortSelect.selectOption('oldest');
  await expect(page.locator('.journal-entry').first()).toContainText('과거 일반 기록 #21');
  await sortSelect.selectOption('stock');
  await expect(page.locator('.journal-entry').first()).toContainText('삼성전자');
  await page.getByRole('button', { name: '다음 페이지' }).click();
  await expect(page.locator('.journal-entry').last()).toContainText('SK하이닉스');
  await sortSelect.selectOption('newest');
  await expect(page.locator('.journal-entry').first()).toContainText('오늘 삼성전자 분할 매수 근거 확인');

  // 카드 빠른 액션: 복사(role="alert" 금지), 초안 복제, 이 종목만 보기
  const firstCard = page.locator('.journal-entry').first();
  await firstCard.getByRole('button', { name: '복사', exact: true }).click();
  await expect(firstCard.getByRole('button', { name: '복사됨', exact: true })).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
  expect(await page.evaluate(() => (window as Window & { __copied?: string[] }).__copied)).toEqual([
    '[진입] 오늘 삼성전자 분할 매수 근거 확인',
  ]);

  await firstCard.getByRole('button', { name: '초안 복제', exact: true }).click();
  await expect(page.getByRole('textbox', { name: '매매 메모' })).toBeFocused();
  await expect(page.getByRole('textbox', { name: '매매 메모' })).toHaveValue('[진입] 오늘 삼성전자 분할 매수 근거 확인');

  await firstCard.getByRole('button', { name: '이 종목만 보기', exact: true }).click();
  await expect(targetSelect).toHaveValue('005930');

  // 필터 활성 상태에서 저장 후 '전체 기록 확인' 클릭 시 모든 필터 초기화
  await page.getByRole('combobox', { name: '종목' }).selectOption('035420');
  await page.getByRole('textbox', { name: '매매 메모' }).fill('필터 초기화 검증 신규 메모');
  await page.getByRole('button', { name: '일지 저장' }).click();
  await page.getByRole('button', { name: '전체 기록 확인' }).click();
  await expect(targetSelect).toHaveValue('all');
  await expect(page.locator('.journal-entry').first()).toContainText('필터 초기화 검증 신규 메모');
});

test('journal hub shows analytics, unlogged trades, safe Markdown/CSV export, zero POSTs, and zero overflow', async ({ page }) => {
  const epoch = Date.UTC(2026, 10, 20, 3, 0, 0);
  await page.clock.install({ time: epoch });
  const state = snapshot();
  state.startedAt = new Date(epoch - 60_000).toISOString();
  state.status.observedAt = state.status.lastSuccessAt = new Date(epoch).toISOString();

  // 오늘·어제·그제 3일 연속 KST 기록 + CSV 수식 인젝션 페이로드(선행 LF·제어문자·다중행 포함)
  state.journal = [
    { id: 'h-1', code: '005930', date: '2026-11-20T01:00:00Z', text: '=SUM(A1:A2) [진입] 오늘 삼성전자 기록' },
    { id: 'h-2', code: '005930', date: '2026-11-19T01:00:00Z', text: '  +cmd|[원칙] 어제 삼성전자 기록' },
    { id: 'h-3', code: '000660', date: '2026-11-18T01:00:00Z', text: '-100 [실수] 그제 하이닉스 교훈' },
    { id: 'h-4', code: '005930', date: '2026-10-01T01:00:00Z', text: '@formula 오래된 일반 메모' },
    { id: 'h-5', code: '005930', date: '2026-10-01T00:50:00Z', text: '\n=SUM(A1) 선행 개행 수식' },
    { id: 'h-6', code: '005930', date: '2026-10-01T00:40:00Z', text: '\t선행 탭 제어문자' },
    { id: 'h-7', code: '005930', date: '2026-10-01T00:30:00Z', text: '\r선행 CR 제어문자' },
    { id: 'h-8', code: '005930', date: '2026-10-01T00:20:00Z', text: '일반 "인용" 메모\n둘째 줄 확인' },
    { id: 'h-9', code: '005930', date: '2026-10-01T00:10:00Z', text: '\n일반문자 선행 개행 일반 텍스트' },
  ];
  // 미기록 보유·체결 종목(035420 NAVER) 설정
  state.positions = [{ code: '035420', qty: 1, average: 210000 }];
  state.orders = [{
    id: 'o-unlogged',
    requestId: 'r-unlogged',
    code: '035420',
    side: 'buy',
    qty: 1,
    price: 210000,
    filledPrice: 210000,
    status: 'filled',
    createdAt: '2026-11-20T00:30:00Z',
    filledAt: '2026-11-20T00:31:00Z',
    source: 'manual',
    fee: 0,
  }];

  const posts: string[] = [];
  page.on('request', req => { if (req.method() === 'POST') posts.push(new URL(req.url()).pathname); });
  await page.route('**/api/state', route => route.fulfill({ json: state }));

  await page.goto('/journal');
  const hub = page.getByRole('region', { name: '매매일지 복기 분석 및 기록 진단 허브' });
  await expect(hub).toBeVisible();

  // 카드 1: 보관 한도, 최근 7일·30일, KST 3일 연속, 구조화 태그 비율
  await expect(hub).toContainText('9 / 2,000건 (0%)');
  await expect(hub).toContainText('3건 · 3건');
  await expect(hub).toContainText('3일');
  await expect(hub).toContainText('3건 / 9건 (33%)');

  // 카드 2: TOP 5 클릭 → 대상 필터 적용, 조건 지우기 → 복원
  await hub.locator('.journal-top-item').filter({ hasText: 'SK하이닉스' }).click();
  await expect(page.getByRole('combobox', { name: '대상 필터' })).toHaveValue('000660');
  await expect(page.locator('.journal-entry')).toHaveCount(1);
  await page.getByRole('button', { name: '조건 지우기' }).click();
  await expect(page.locator('.journal-entry')).toHaveCount(9);

  // 카드 2: 복기 미작성 종목 칩 클릭 → 작성창 종목 선택 및 메모 포커스
  const unloggedChip = hub.locator('.journal-unlogged-chip').filter({ hasText: 'NAVER' });
  await expect(unloggedChip).toContainText('DEMO 보유/DEMO 체결');
  await unloggedChip.click();
  await expect(page.getByRole('combobox', { name: '종목' })).toHaveValue('035420');
  await expect(page.getByRole('textbox', { name: '매매 메모' })).toBeFocused();

  // 카드 3: Markdown 및 CSV 로컬 다운로드 + CSV 수식 인젝션 ' 접두 방어 검증
  const [mdDownload] = await Promise.all([
    page.waitForEvent('download'),
    hub.getByRole('button', { name: 'Markdown (.md) 내보내기' }).click(),
  ]);
  expect(mdDownload.suggestedFilename()).toMatch(/^gon-stock-journal-2026-11-20\.md$/);
  const mdPath = await mdDownload.path();
  const mdText = await readFile(mdPath!, 'utf8');
  expect(mdText).toContain('# 매매일지 로컬 백업');
  expect(mdText).toContain('삼성전자 (005930)');
  expect(mdText).toContain('=SUM(A1:A2) [진입] 오늘 삼성전자 기록');

  const [csvDownload] = await Promise.all([
    page.waitForEvent('download'),
    hub.getByRole('button', { name: 'CSV (.csv) 내보내기' }).click(),
  ]);
  expect(csvDownload.suggestedFilename()).toMatch(/^gon-stock-journal-2026-11-20\.csv$/);
  const csvPath = await csvDownload.path();
  const csvText = await readFile(csvPath!, 'utf8');
  expect(csvText.startsWith('\uFEFF')).toBe(true);
  expect(csvText).toContain('"\'=SUM(A1:A2) [진입] 오늘 삼성전자 기록"');
  expect(csvText).toContain('"\'  +cmd|[원칙] 어제 삼성전자 기록"');
  expect(csvText).toContain('"\'-100 [실수] 그제 하이닉스 교훈"');
  expect(csvText).toContain('"\'@formula 오래된 일반 메모"');
  expect(csvText).toContain('"\'\n=SUM(A1) 선행 개행 수식"');
  expect(csvText).toContain('"\'\t선행 탭 제어문자"');
  expect(csvText).toContain('"\'\r선행 CR 제어문자"');
  expect(csvText).toContain('"일반 ""인용"" 메모\n둘째 줄 확인"');
  expect(csvText).toContain('"\'\n일반문자 선행 개행 일반 텍스트"');

  // 읽기 전용 조작 중 POST 0건 및 role="alert" 0건 확인
  expect(posts).toEqual([]);
  await expect(page.getByRole('alert')).toHaveCount(0);

  // 전 뷰포트(1440×900, 390×844, 320×740) 가로 넘침 0px 검증 (도움말 열림 포함)
  await page.getByRole('button', { name: '사용방법 도움말' }).click();
  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 390, height: 844 },
    { width: 320, height: 740 },
  ]) {
    await page.setViewportSize(viewport);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow).toBeLessThanOrEqual(0);
  }
});

test('journal disables clone for unregistered stocks and blocks IME composing Ctrl+Enter submit', async ({ page }) => {
  const state = snapshot();
  state.journal = [
    { id: 'unreg-1', code: '999999', date: '2026-11-20T02:00:00Z', text: '미등록 종목 과거 기록' },
    { id: 'reg-1', code: '000660', date: '2026-11-20T01:00:00Z', text: 'SK하이닉스 등록 종목 기록' },
  ];
  const posts: string[] = [];
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.route('**/api/journal', async route => {
    const { code, text } = route.request().postDataJSON();
    posts.push(`${code}:${text}`);
    state.journal.unshift({ id: `ime-${posts.length}`, code, text, date: '2026-11-20T03:00:00Z' });
    state.revision += 1;
    await route.fulfill({ json: {} });
  });

  await page.goto('/journal');
  const stock = page.getByRole('combobox', { name: '종목' });
  const memo = page.getByRole('textbox', { name: '매매 메모' });
  await expect(stock).toHaveValue('005930');
  await memo.fill('기존 삼성전자 작성 초안');

  // 미등록 종목(999999)의 초안 복제 버튼 비활성화 및 사유 안내 확인 (오귀속 차단)
  const unregCard = page.locator('.journal-entry').filter({ hasText: '999999' });
  const unregCloneBtn = unregCard.getByRole('button', { name: '초안 복제', exact: true });
  await expect(unregCloneBtn).toBeDisabled();
  await expect(unregCloneBtn).toHaveAttribute('title', '미등록 종목은 초안 복제 불가');
  await expect(stock).toHaveValue('005930');
  await expect(memo).toHaveValue('기존 삼성전자 작성 초안');

  // 등록 종목(000660)은 정상 복제 가능
  const regCard = page.locator('.journal-entry').filter({ hasText: '000660' });
  const regCloneBtn = regCard.getByRole('button', { name: '초안 복제', exact: true });
  await expect(regCloneBtn).toBeEnabled();
  await regCloneBtn.click();
  await expect(stock).toHaveValue('000660');
  await expect(memo).toHaveValue('SK하이닉스 등록 종목 기록');

  // 한글 IME 조합 중(isComposing: true / keyCode: 229) Ctrl+Enter 입력 시 조기 제출 차단
  await memo.fill('한글 조합 중 메모');
  await memo.evaluate((el: HTMLTextAreaElement) => {
    const ev1 = new KeyboardEvent('keydown', {
      key: 'Enter',
      ctrlKey: true,
      isComposing: true,
      bubbles: true,
      cancelable: true,
    });
    el.dispatchEvent(ev1);
    const ev2 = new KeyboardEvent('keydown', {
      key: 'Enter',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(ev2, 'keyCode', { value: 229 });
    el.dispatchEvent(ev2);
  });
  await page.waitForTimeout(150);
  expect(posts).toEqual([]);
  await expect(memo).toHaveValue('한글 조합 중 메모');

  // 조합 확정 후 일반 Ctrl+Enter는 정상 제출
  await memo.press('Control+Enter');
  await expect.poll(() => posts.length).toBe(1);
  expect(posts).toEqual(['000660:한글 조합 중 메모']);
});

test('journal never falls back to device clock when serverNow is invalid and uses undated export names', async ({ page }) => {
  // 브라우저 기기 시계를 서버 기준일(2026-11-20)과 완전히 다른 날짜(2026-12-25)로 고정
  const serverEpoch = Date.UTC(2026, 10, 20, 3, 0, 0);
  const skewedDeviceEpoch = Date.UTC(2026, 11, 25, 3, 0, 0);
  await page.clock.install({ time: skewedDeviceEpoch });

  const state = snapshot();
  state.startedAt = new Date(serverEpoch - 60_000).toISOString();
  state.status.observedAt = state.status.lastSuccessAt = new Date(serverEpoch).toISOString();
  state.journal = [
    { id: 'srv-today', code: '005930', date: '2026-11-20T01:00:00Z', text: '서버 기준 오늘 기록' },
    { id: 'dev-today', code: '000660', date: '2026-12-25T01:00:00Z', text: '기기 날짜 일치 기록' },
  ];

  let failPoll = false;
  await page.route('**/api/state', route => (
    failPoll ? route.fulfill({ status: 503 }) : route.fulfill({ json: state })
  ));

  await page.goto('/journal');
  const periodSelect = page.getByRole('combobox', { name: '기간 필터' });
  const hub = page.getByRole('region', { name: '매매일지 복기 분석 및 기록 진단 허브' });

  // 초기 정상 상태: serverNow(2026-11-20) 기준으로 오늘 필터 1건
  await expect(periodSelect).toBeEnabled();
  await periodSelect.selectOption('today');
  await expect(page.locator('.journal-entry')).toHaveCount(1);
  await expect(page.locator('.journal-entry').first()).toContainText('서버 기준 오늘 기록');

  // 재조회 실패(503)로 serverNow가 NaN(무효) 전환 → 기간 필터 암묵 확장 및 기간 밖 백업 혼입 차단
  failPoll = true;
  const failedPoll = page.waitForResponse('**/api/state');
  await page.clock.fastForward(3500);
  await failedPoll;

  // select 자체는 '전체 기간' 전환 가능하도록 활성 유지, 기간 옵션(today/7d/30d)만 disabled
  await expect(periodSelect).toBeEnabled();
  await expect(periodSelect).toHaveValue('today');
  await expect(periodSelect.locator('option[value="today"]')).toBeDisabled();
  await expect(periodSelect.locator('option[value="7d"]')).toBeDisabled();
  await expect(periodSelect.locator('option[value="30d"]')).toBeDisabled();
  await expect(periodSelect.locator('option[value="all"]')).toBeEnabled();

  // 기간 필터('오늘') 활성 + 기준 시각 미확인 → 기간 밖 기록 미노출 + 전환 안내 + 백업 버튼 비활성화
  await expect(page.locator('.journal-entry')).toHaveCount(0);
  await expect(page.getByText("서버 기준 시각을 확인하거나 '전체 기간'으로 전환하세요.")).toBeVisible();
  const mdBtn = hub.getByRole('button', { name: 'Markdown (.md) 내보내기' });
  const csvBtn = hub.getByRole('button', { name: 'CSV (.csv) 내보내기' });
  await expect(mdBtn).toBeDisabled();
  await expect(csvBtn).toBeDisabled();

  // 허브 카드 1의 최근 7일·30일 및 KST 연속 일수도 기준 시각 미확인 표기
  const card1 = hub.locator('.journal-hub-card').first();
  await expect(card1).toContainText('기준 시각 미확인');
  await expect(card1).not.toContainText('1일');

  // '전체 기간으로 전환' 선택 시에만 undated 백업 활성화 및 전체 2건 일치 확인
  await page.getByRole('button', { name: '전체 기간으로 전환' }).click();
  await expect(periodSelect).toHaveValue('all');
  await expect(page.locator('.journal-entry')).toHaveCount(2);
  await expect(mdBtn).toBeEnabled();
  await expect(csvBtn).toBeEnabled();

  const [mdDownload] = await Promise.all([
    page.waitForEvent('download'),
    mdBtn.click(),
  ]);
  expect(mdDownload.suggestedFilename()).toBe('journal-undated.md');
  const mdText = await readFile((await mdDownload.path())!, 'utf8');
  expect(mdText).toContain('- 생성 시각: 기준 시각 미확인');
  expect(mdText).toContain('- 내보낸 기록: 2건');
  expect(mdText).toContain('서버 기준 오늘 기록');
  expect(mdText).toContain('기기 날짜 일치 기록');

  const [csvDownload] = await Promise.all([
    page.waitForEvent('download'),
    csvBtn.click(),
  ]);
  expect(csvDownload.suggestedFilename()).toBe('journal-undated.csv');
  const csvText = await readFile((await csvDownload.path())!, 'utf8');
  expect(csvText.startsWith('\uFEFF')).toBe(true);
  const csvLines = csvText.slice(1).split('\r\n');
  expect(csvLines).toHaveLength(3);
  expect(csvText).toContain('서버 기준 오늘 기록');
  expect(csvText).toContain('기기 날짜 일치 기록');
});

test('journal hub distinguishes DEMO-only zero unlogged from confirmed KIS balance completion', async ({ page }) => {
  const state = snapshot();
  state.positions = [{ code: '005930', qty: 2, average: 70000 }];
  state.orders = [];
  state.journal = [
    { id: 'logged-1', code: '005930', date: '2026-11-20T01:00:00Z', text: '[진입] 삼성전자 복기 작성 완료' },
  ];
  await page.route('**/api/state', route => route.fulfill({ json: state }));

  await page.goto('/journal');
  const hub = page.getByRole('region', { name: '매매일지 복기 분석 및 기록 진단 허브' });
  const card2 = hub.locator('.journal-hub-card').nth(1);

  // current === true + DEMO 미기록 0건 + KIS 잔고 미확인(!kisBalanceKnown) → 전체 복기 완료 단정 금지
  await expect(card2).toContainText('일지 작성 가능 종목 기준 DEMO 보유·체결 미기록 없음 · KIS 저장 잔고 미확인');
  await expect(card2).not.toContainText('모두 복기 완료');

  // KIS 전체 잔고 확인 후 미등록 보유 종목도 0건이고 미기록 후보가 0건일 때만 전체 복기 완료 표시
  const nowIso = new Date().toISOString();
  state.status.observedAt = state.status.lastSuccessAt = nowIso;
  state.revision += 1;
  state.connection = {
    ...state.connection,
    configured: true,
    connected: true,
    checkedAt: nowIso,
    status: { ...state.connection.status, phase: 'ready', complete: true, observedAt: nowIso, lastSuccessAt: nowIso, pages: 1 },
    balance: {
      cash: 500000,
      totalEquity: 640000,
      positions: [{ code: '005930', name: '삼성전자', qty: 2, average: 70000, price: 70000 }],
    },
  };
  await Promise.all([
    page.waitForResponse('**/api/state'),
    page.reload(),
  ]);
  await expect(card2).toContainText('일지 작성 가능 종목 기준 DEMO 보유·체결 및 KIS 저장 잔고 보유 종목 모두 복기 완료 (미기록 없음)');

  // KIS 저장 잔고에 작성 목록(instruments) 외 미등록 보유 종목(999001)이 있고 후보가 0건이면 완료 단정 금지
  const nowIso2 = new Date().toISOString();
  state.status.observedAt = state.status.lastSuccessAt = nowIso2;
  state.revision += 1;
  state.connection.status.observedAt = state.connection.status.lastSuccessAt = nowIso2;
  state.connection.balance = {
    cash: 500000,
    totalEquity: 840000,
    positions: [
      { code: '005930', name: '삼성전자', qty: 2, average: 70000, price: 70000 },
      { code: '999001', name: '미등록테스트종목', qty: 2, average: 100000, price: 100000 },
    ],
  };
  await Promise.all([
    page.waitForResponse('**/api/state'),
    page.reload(),
  ]);
  await expect(card2).toContainText('일지 작성 가능 종목 기준 미기록 없음 · 작성 목록 외 보유 1종목 점검 제외');
  await expect(card2).not.toContainText('모두 복기 완료');

  // 후보(000660 SK하이닉스)가 1건 이상이면서 미등록 보유 종목(999001)도 함께 있을 때 후보 칩 + 제외 안내 병기
  const nowIso3 = new Date().toISOString();
  state.status.observedAt = state.status.lastSuccessAt = nowIso3;
  state.revision += 1;
  state.connection.status.observedAt = state.connection.status.lastSuccessAt = nowIso3;
  state.connection.balance = {
    cash: 300000,
    totalEquity: 940000,
    positions: [
      { code: '005930', name: '삼성전자', qty: 2, average: 70000, price: 70000 },
      { code: '000660', name: 'SK하이닉스', qty: 1, average: 180000, price: 185000 },
      { code: '999001', name: '미등록테스트종목', qty: 2, average: 100000, price: 100000 },
    ],
  };
  await Promise.all([
    page.waitForResponse('**/api/state'),
    page.reload(),
  ]);
  await expect(card2.locator('.journal-unlogged-chip').filter({ hasText: 'SK하이닉스' })).toContainText('KIS 보유');
  await expect(card2).toContainText('작성 목록 외 보유 1종목 점검 제외');
});
