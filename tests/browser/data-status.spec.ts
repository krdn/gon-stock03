import { test, expect, type Page } from '@playwright/test';
import { scopeNotice, type DailyRun, type StoredBar, type SyncRun } from '../../shared/market-data';
import type { SyncInventory } from '../../shared/data-inventory';
import { emptyStatus } from '../../shared/status';
import { snapshot } from '../snapshot';

const successAt = '2026-11-12T02:00:00.000Z';
const attemptAt = '2026-11-13T03:00:00.000Z';
const run = (changes: Partial<DailyRun> = {}): DailyRun => ({
  id: '86b3f123-f72e-4d77-9091-72a057ce26e4', code: '005930', from: '20260101', to: '20260415', adjustment: 'adjusted',
  source: 'kis-rest', exchange: 'KRX', endpoint: '/uapi/domestic-stock/v1/quotations/inquire-daily-itemchartprice',
  startedAt: successAt, captureDate: '20261113', nextDate: '20260401', coverageComplete: false,
  status: { ...emptyStatus('kis-paper'), phase: 'partial', pages: 1, observedAt: attemptAt, error: 'KIS 호출 제한' },
  quality: { state: 'pending', missingDates: [], unexpectedDates: [], candidateMissingDates: [], duplicates: 2, emptyWindows: [] }, ...changes,
});
type SyncRunMock = SyncRun & { source?: string };
const syncRun = (changes: Partial<SyncRunMock> = {}): SyncRunMock => ({
  runId: '11111111-1111-4111-8111-111111111111',
  trigger: 'post_close',
  targetDate: '20261113',
  sourceLabel: '장후 동기화',
  status: 'succeeded',
  reasonCode: null,
  calendarSource: 'https://open.krx.co.kr/calendar',
  calendarVerified: true,
  scopeLimit: 30,
  totalSymbols: 30,
  succeededSymbols: 30,
  failedSymbols: 0,
  masterRefreshed: true,
  startedAt: '2026-11-13T06:40:00.000Z',
  finishedAt: '2026-11-13T06:45:00.000Z',
  summary: { scopeNotice, tier1: 12, tier2: 18, tier1Truncated: false, omitted: [], halted: [], mismatch: [], failures: [] },
  ...changes,
});
const syncInventory = (changes: Partial<SyncInventory> = {}): SyncInventory => ({
  active: null,
  latest: null,
  runs: [],
  scopeNotice,
  serverNow: '2026-11-13T06:55:00.000Z',
  ...changes,
});
const bars: StoredBar[] = ['20260102', '20260105'].map(date => ({ date, code: '005930', adjustment: 'adjusted', source: 'kis-rest', collectedAt: successAt, open: 100, high: 100, low: 100, close: 100, volume: 1 }));
const master = { instruments: [], removed: [], sources: [{ exchange: 'KOSPI', source: 'https://example.test/master', phase: 'error', observedAt: attemptAt, lastSuccessAt: successAt, error: '전체 교체 보류', sha256: 'fixture', count: 123 }] };
async function setup(page: Page, runs = [run()], sync: SyncInventory = syncInventory()) {
  await page.route('**/api/state', route => route.fulfill({ json: snapshot() }));
  await page.route('**/api/data/master', route => route.fulfill({ json: master }));
  await page.route('**/api/data/sync*', route => route.fulfill({ json: sync }));
  await page.route('**/api/data/daily', route => route.fulfill({ json: { runs } }));
  await page.route('**/api/data/daily/*', route => {
    const selected = runs.find(row => route.request().url().endsWith(row.id))!;
    return route.fulfill({ json: { run: selected, bars: bars.map(bar => ({ ...bar, code: selected.code, adjustment: selected.adjustment })) } });
  });
}

/**
 * 초기 /api/state 응답에 따른 Routes key 전환(리마운트)과 DataStatus 초기 조회 완료를 기다린다.
 */
async function waitForDataPageSettled(page: Page) {
  await expect(page.getByRole('status', { name: '긴급정지 상태' })).toContainText('긴급정지 꺼짐');
  await expect(page.getByRole('region', { name: 'DEMO 합성 데이터' })).toContainText('추가 재생 0회');
  await expect(page.getByRole('button', { name: '저장 상태 새로고침', exact: true })).toBeEnabled();
}

test('data inventory separates sources and shows partial ranges, stored trading days and preserved success', async ({ page }, testInfo) => {
  const previous = run({ id: '96b3f123-f72e-4d77-9091-72a057ce26e4', nextDate: null, coverageComplete: true,
    status: { ...emptyStatus('kis-paper'), phase: 'ready', complete: true, pages: 2, lastSuccessAt: successAt, observedAt: successAt },
    quality: { ...run().quality, state: 'passed' }, calendar: { source: 'https://example.test/calendar', dates: bars.map(bar => bar.date) } });
  await setup(page, [run(), previous]); const writes: string[] = [];
  page.on('request', request => { if (request.method() === 'POST') writes.push(request.url()); });
  await page.goto('/data');
  const detail = page.getByRole('region', { name: '일봉 수집 상세' });
  await expect(detail).toContainText('일부 수집'); await expect(detail).toContainText('2026-04-01 ~ 2026-04-15');
  await expect(detail).toContainText('저장 2봉'); await expect(detail).toContainText('수정주가');
  await expect(detail).toContainText('누락 일수 미확인');
  await expect(detail).not.toContainText('누락 0일');
  await detail.getByText('품질 상세 펼치기', { exact: true }).click();
  await expect(detail.getByText(/중복 제거 2건/)).toBeVisible(); await expect(detail).toContainText('KIS 호출 제한');
  await detail.getByText('수집 시각·출처·기록 ID', { exact: true }).click();
  await expect(detail.getByTestId('daily-last-success').locator('time')).toHaveAttribute('datetime', successAt);
  await expect(detail.getByTestId('daily-last-success')).toContainText('2026-11-12 11:00:00 KST');
  await page.getByRole('combobox', { name: '일봉 수집 기록' }).selectOption(previous.id);
  await expect(detail).toContainText('수집 후 오래됨');
  await page.getByRole('combobox', { name: '일봉 수집 기록' }).selectOption(run().id);
  await detail.getByText('저장 거래일 펼치기').click(); await expect(detail).toContainText('2026-01-02');
  const masterRegion = page.getByRole('region', { name: '공개 마스터 상태' });
  await expect(masterRegion).toContainText('수집 실패'); await expect(masterRegion.locator('time').first()).toHaveAttribute('datetime', successAt);
  await expect(masterRegion).toContainText('기준 거래일 미확인');
  const demo = page.getByRole('region', { name: 'DEMO 합성 데이터' });
  await expect(demo).toContainText('실제 과거 아님'); await expect(demo).toContainText('120');
  await page.evaluate(() => { (document.activeElement as HTMLElement)?.blur(); window.scrollTo(0, 0); });
  await page.screenshot({ path: testInfo.outputPath('data-desktop.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator('.sidebar')).not.toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('data-mobile.png'), fullPage: true });
  expect(writes).toEqual([]);
});

test('data quality distinguishes missing candidates, calendar mismatch and empty windows from verified history', async ({ page }) => {
  const unverified = run({ nextDate: null, coverageComplete: true, status: { ...run().status, error: null },
    quality: { ...run().quality, state: 'unverified', candidateMissingDates: ['20260101', '20260106'], emptyWindows: [{ from: '20260401', to: '20260415' }] } });
  await setup(page, [unverified]); await page.goto('/data'); const detail = page.getByRole('region', { name: '일봉 수집 상세' });
  await expect(detail).toContainText('구간 수집 종료'); await expect(detail).toContainText('달력 미검증');
  await expect(detail).toContainText('평일 누락 후보 2일'); await expect(detail).toContainText('휴장·상장 전·정지를 판정하지 않습니다');
  await detail.getByText('품질 상세 펼치기').click(); await expect(detail).toContainText('2026-01-06'); await expect(detail).toContainText('2026-04-01 ~ 2026-04-15');
  const mismatch = { ...unverified, calendar: { source: 'https://example.test/calendar', dates: ['20260102', '20260106'] }, quality: { ...unverified.quality, state: 'failed', missingDates: ['20260106'], unexpectedDates: ['20260105'], candidateMissingDates: [] } };
  await setup(page, [mismatch as DailyRun]); await page.reload();
  await expect(detail).toContainText('입력 달력 불일치'); await expect(detail).toContainText('누락 1일'); await expect(detail).toContainText('예상 밖 거래일 1일');
  await expect(detail).toContainText('출처 진위·공식 달력 인증 아님');
});

test('data refresh failures preserve previous data and do not become empty or fresh', async ({ page }) => {
  await setup(page); await page.goto('/data'); await waitForDataPageSettled(page);
  const detail = page.getByRole('region', { name: '일봉 수집 상세' }); await expect(detail).toContainText('저장 2봉');
  await page.route('**/api/data/**', route => route.fulfill({ status: 503, body: 'unavailable' }));
  await page.getByRole('button', { name: '저장 상태 새로고침', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: '일봉 목록 조회 실패' })).toContainText('이전 표시');
  await expect(detail).toContainText('상세 조회 실패'); await expect(detail).toContainText('저장 2봉');
  await expect(page.getByText('저장된 KIS 일봉이 없습니다', { exact: true })).toHaveCount(0);
  await page.reload();
  const firstError = page.getByRole('alert').filter({ hasText: '일봉 목록 조회 실패' });
  await expect(firstError).toBeVisible();
  await expect(firstError).not.toContainText('이전 표시');
  await expect(page.getByText('저장된 KIS 일봉이 없습니다', { exact: true })).toHaveCount(0);
});

test('data empty store and malformed responses are explicit and do not crash the page', async ({ page }) => {
  await setup(page, []); await page.goto('/data'); await waitForDataPageSettled(page);
  await expect(page.getByText('저장된 KIS 일봉이 없습니다', { exact: true })).toBeVisible();
  await page.route('**/api/data/daily', route => route.fulfill({ json: { runs: [{ id: 'bad' }] } }));
  await page.getByRole('button', { name: '저장 상태 새로고침', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: '일봉 목록 조회 실패' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'DEMO 합성 데이터' })).toBeVisible();
  await setup(page);
  await page.route('**/api/data/daily/*', route => route.fulfill({ json: { run: run({ id: '96b3f123-f72e-4d77-9091-72a057ce26e4' }), bars } }));
  await page.reload();
  await expect(page.getByRole('region', { name: '일봉 수집 상세' })).toContainText('상세 조회 실패');
  await expect(page.getByRole('region', { name: '일봉 수집 상세' })).not.toContainText('저장 2봉');
});

test('data run selection ignores delayed detail from the previous selection', async ({ page }) => {
  const second = run({ id: '96b3f123-f72e-4d77-9091-72a057ce26e4', code: '00088K', adjustment: 'raw' });
  await setup(page, [run(), second]); let release!: () => void, started = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/data/daily/' + run().id, async route => { started = true; await gate; await route.fulfill({ json: { run: run(), bars } }).catch(() => {}); });
  await page.goto('/data'); await expect.poll(() => started).toBe(true);
  await page.getByRole('combobox', { name: '일봉 수집 기록' }).selectOption(second.id);
  const detail = page.getByRole('region', { name: '일봉 수집 상세' }); await expect(detail).toContainText('00088K');
  release(); await expect(detail).toContainText('원주가'); await expect(detail).not.toContainText('005930');
});

test('a successful detail refresh advances last success even when the run list refresh fails', async ({ page }) => {
  await setup(page); await page.goto('/data'); await waitForDataPageSettled(page);
  const detail = page.getByRole('region', { name: '일봉 수집 상세' });
  await expect(detail).toContainText('저장 2봉');
  const completed = run({ nextDate: null, coverageComplete: true, status: { ...run().status, phase: 'ready', complete: true, error: null, lastSuccessAt: successAt }, quality: { ...run().quality, state: 'passed' } });
  await page.route('**/api/data/daily', route => route.fulfill({ status: 503, body: 'unavailable' }));
  await page.route('**/api/data/daily/*', route => route.fulfill({ json: { run: completed, bars } }));
  await page.getByRole('button', { name: '저장 상태 새로고침', exact: true }).click();
  await expect(detail).toContainText('구간 수집 종료');
  await detail.getByText('수집 시각·출처·기록 ID', { exact: true }).click();
  await expect(detail.getByTestId('daily-last-success').locator('time')).toHaveAttribute('datetime', successAt);
  await expect(detail.getByTestId('daily-last-success')).toContainText('2026-11-12 11:00:00 KST');
  await expect(page.getByRole('alert').filter({ hasText: '일봉 목록 조회 실패' })).toBeVisible();
});

test('a newly created collection has no stored bars and is marked as not collected yet', async ({ page }) => {
  const pending = run({ nextDate: '20260101', status: { ...emptyStatus('kis-paper'), phase: 'partial' } });
  await setup(page, [pending]);
  await page.route('**/api/data/daily/*', route => route.fulfill({ json: { run: pending, bars: [] } }));
  await page.goto('/data'); const detail = page.getByRole('region', { name: '일봉 수집 상세' });
  await expect(detail).toContainText('저장 0봉');
  await expect(detail.locator('.badge')).toContainText(['수집 전', '대조 대기', '저장 없음']);
});

test('keyboard selection survives reload, source navigation and history on mobile', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const second = run({ id: '96b3f123-f72e-4d77-9091-72a057ce26e4', code: '00088K', adjustment: 'raw' });
  await setup(page, [run(), second]);
  await page.goto('/data');
  const picker = page.getByRole('combobox', { name: '일봉 수집 기록' });
  await expect(picker).toHaveValue(run().id);
  const jump = page.getByRole('link', { name: 'KIS 일봉', exact: true });
  await jump.focus();
  await jump.press('Enter');
  await expect(page.getByRole('region', { name: 'KIS 저장 일봉', exact: true })).toBeFocused();
  await expect(picker).toBeInViewport();
  await picker.focus();
  await picker.press('End');
  await expect(picker).toBeFocused();
  await expect(page).toHaveURL(new RegExp('run=' + second.id));
  await page.reload();
  await expect(picker).toHaveValue(second.id);
  const detail = page.getByRole('region', { name: '일봉 수집 상세' });
  await expect(detail).toContainText('00088K · 원주가');
  const quality = detail.getByText('품질 상세 펼치기', { exact: true });
  await quality.focus();
  await quality.press('Space');
  await expect(detail.getByText(/중복 제거 2건/)).toBeVisible();
  await quality.press('Enter');
  await expect(quality).toBeFocused();
  const next = detail.getByRole('link', { name: /백테스트/ });
  await next.press('Enter');
  await expect(page).toHaveURL(new RegExp('/backtest.*run=' + second.id));
  await page.goBack();
  await expect(picker).toHaveValue(second.id);
  await page.goBack();
  await expect(picker).toHaveValue(run().id);
  await page.goForward();
  await expect(picker).toHaveValue(second.id);
});

test('unavailable record link never loads a different record and recovers explicitly', async ({ page }) => {
  await setup(page);
  const details: string[] = [];
  page.on('request', request => { if (request.url().includes('/api/data/daily/')) details.push(request.url()); });
  await page.goto('/data?run=missing');
  await expect(page.getByText(/요청한 수집 기록을 찾을 수 없습니다/)).toBeVisible();
  await expect(page.getByRole('region', { name: '일봉 수집 상세' })).toHaveCount(0);
  expect(details).toHaveLength(0);
  await page.getByRole('button', { name: '최근 기록 보기' }).press('Enter');
  await expect(page.getByRole('combobox', { name: '일봉 수집 기록' })).toBeFocused();
  await expect(page).toHaveURL(new RegExp('run=' + run().id));
  await expect(page.getByRole('region', { name: '일봉 수집 상세' })).toContainText('저장 2봉');
});

test('missing master exchange, empty snapshots and unconfirmed DEMO stay distinct', async ({ page }) => {
  await setup(page, []);
  await page.route('**/api/state', route => route.fulfill({ status: 503 }));
  await page.goto('/data');
  const masterPanel = page.getByRole('region', { name: '공개 마스터 상태' });
  await expect(masterPanel.getByText('KOSDAQ · 저장 상태 미확인')).toBeVisible();
  const demo = page.getByRole('region', { name: 'DEMO 합성 데이터' });
  await expect(demo.getByText('로컬 합성 자료 미확인')).toBeVisible();
  await expect(demo).not.toContainText('120봉');
  await page.route('**/api/data/master', route => route.fulfill({ json: { sources: [], instruments: [] } }));
  await page.getByRole('button', { name: '저장 상태 새로고침' }).click();
  await expect(masterPanel.getByText('저장된 마스터가 없습니다')).toBeVisible();
  await expect(page.getByText('저장된 KIS 일봉이 없습니다')).toBeVisible();
});

test('DEMO source links lead to the backtest source picker and official market', async ({ page }) => {
  await setup(page);
  const masterOnly = { code: '00123K', name: '마스터 전용 예시', isin: 'fixture', exchange: 'KOSPI', kind: 'stock', group: 'ST', removedAt: successAt };
  const sources = ['KOSPI', 'KOSDAQ'].map(exchange => ({
    ...master.sources[0], exchange, phase: 'ready', observedAt: successAt, count: 0, error: null,
  }));
  await page.route('**/api/data/master', route => route.fulfill({ json: { sources, instruments: [], removed: [masterOnly] } }));
  const writes: string[] = [];
  page.on('request', req => { if (req.method() !== 'GET') writes.push(req.url()); });
  await page.goto('/data#inventory-demo');
  const demo = page.getByRole('region', { name: 'DEMO 합성 데이터' });
  await expect(demo).toContainText('추가 재생 0회');
  await expect(demo.getByRole('heading')).toBeInViewport();
  await page.reload();
  await expect(demo.getByRole('heading')).toBeInViewport();
  const backtest = demo.getByRole('link', { name: /백테스트/ });
  await backtest.press('Enter');
  await expect(page).toHaveURL(/\/backtest\?source=demo$/);
  await page.getByRole('combobox', { name: '데이터 출처' }).selectOption('demo');
  await expect(page.getByText(/현재 저장된 합성 봉/)).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(/\/data#inventory-demo$/);
  await expect(demo.getByRole('heading')).toBeInViewport();
  await demo.getByRole('link', { name: /시장 탐색/ }).press('Enter');
  await expect(page).toHaveURL(/\/market$/);
  const search = page.getByRole('textbox', { name: '종목명 또는 코드 검색' });
  const row = page.getByRole('row').filter({ hasText: masterOnly.name });
  await expect(row).toContainText(masterOnly.code);
  await search.fill('005930');
  await expect(page.getByText(/현재 마스터에 없는 코드입니다/)).toBeVisible();
  await expect(row).toHaveCount(0);
  await expect(page.getByRole('row').filter({ hasText: '005930' })).toHaveCount(0);
  await search.fill(masterOnly.code);
  await expect(row).toBeVisible();
  await expect(row).toContainText('마스터 제외');
  expect(writes).toEqual([]);
});

test('mobile DEMO shortcut keeps its results in view after a delayed daily detail', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await setup(page);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/data/daily/*', async route => {
    await gate;
    await route.fulfill({ json: { run: run(), bars } }).catch(() => {});
  });
  await page.goto('/data');
  const detail = page.getByRole('region', { name: '일봉 수집 상세' });
  await expect(detail.getByRole('status')).toHaveText('상세 조회 중');
  const demo = page.getByRole('region', { name: 'DEMO 합성 데이터' });
  const backtest = demo.getByRole('link', { name: /백테스트/ });
  await page.getByRole('link', { name: 'DEMO 합성', exact: true }).press('Enter');
  await expect(demo).toBeFocused();
  await expect(backtest).toBeInViewport();
  release();
  await expect(detail).toContainText('저장 2봉');
  await expect(backtest).toBeInViewport();
  await expect(demo).toBeFocused();
});

test('market data sync succeeded summary renders source badge, symbol counts, scope notice and stays read-only', async ({ page }) => {
  const succeeded = syncRun({
    sourceLabel: '장후 동기화',
    totalSymbols: 30,
    succeededSymbols: 30,
    failedSymbols: 0,
    finishedAt: '2026-11-13T06:45:00.000Z',
  });
  await setup(page, [run()], syncInventory({ latest: succeeded, runs: [succeeded], serverNow: '2026-11-13T06:55:00.000Z' }));
  const posts: string[] = [];
  page.on('request', req => { if (req.method() === 'POST') posts.push(req.url()); });
  await page.goto('/data');
  await waitForDataPageSettled(page);
  const summary = page.getByTestId('sync-summary');
  await expect(summary.getByTestId('sync-source-badge')).toHaveText('장후 동기화');
  await expect(summary.getByTestId('sync-symbol-counts')).toContainText('30종목 중 30종목 통과');
  await expect(summary.getByTestId('sync-scope-notice')).toHaveText('우선 범위 수집 기준(범위 밖 미검증)');
  await expect(summary).toContainText('서버 기준 10분 전');
  await expect(summary.getByTestId('sync-warning-badge')).toHaveCount(0);
  const detail = page.getByRole('region', { name: '일봉 수집 상세' });
  await detail.getByText('수집 시각·출처·기록 ID', { exact: true }).click();
  await expect(detail.getByTestId('daily-source-badge')).toHaveText('수동 실행');
  await expect(detail.getByTestId('daily-scope-notice')).toHaveText('우선 범위 수집 기준(범위 밖 미검증)');
  await expect(detail.locator('.badge')).toHaveCount(3);
  expect(posts).toEqual([]);
});

test('sync warning badge covers skipped/partial/interrupted/failed and maps all three source badges', async ({ page }) => {
  const skipped = syncRun({
    runId: '22222222-2222-4222-8222-222222222222',
    trigger: 'post_close',
    sourceLabel: '장후 동기화',
    status: 'skipped',
    reasonCode: 'KIS_UNCONFIGURED',
    totalSymbols: 0,
    succeededSymbols: 0,
    masterRefreshed: false,
    startedAt: '2026-11-13T06:42:00.000Z',
    finishedAt: '2026-11-13T06:42:00.000Z',
  });
  const partial = syncRun({
    runId: '33333333-3333-4333-8333-333333333333',
    trigger: 'post_close',
    source: 'morning_scan',
    sourceLabel: '',
    status: 'partial',
    reasonCode: 'CALENDAR_UNVERIFIED',
    totalSymbols: 30,
    succeededSymbols: 24,
    failedSymbols: 6,
    finishedAt: '2026-11-13T06:30:00.000Z',
  });
  const interrupted = syncRun({
    runId: '44444444-4444-4444-8444-444444444444',
    trigger: 'manual',
    sourceLabel: '수동 실행',
    status: 'interrupted',
    reasonCode: 'SERVER_RESTART',
    totalSymbols: 10,
    succeededSymbols: 0,
    finishedAt: '2026-11-13T06:20:00.000Z',
    summary: { ...syncRun().summary, message: '동기화 중 서버가 재시작됐습니다. 완료 종목만 보존했습니다.' },
  });
  const failed = syncRun({
    runId: '55555555-5555-4555-8555-555555555555',
    trigger: 'post_close',
    sourceLabel: '',
    status: 'failed',
    reasonCode: 'REFERENCE_UNAVAILABLE',
    totalSymbols: 10,
    succeededSymbols: 0,
    failedSymbols: 10,
    finishedAt: '2026-11-13T06:10:00.000Z',
  });
  const running = syncRun({
    runId: '66666666-6666-4666-8666-666666666666',
    trigger: 'manual',
    sourceLabel: '수동 실행',
    status: 'running',
    reasonCode: null,
    totalSymbols: 30,
    succeededSymbols: 5,
    finishedAt: null,
  });

  await setup(page, [run()], syncInventory({ latest: skipped, runs: [skipped, partial, interrupted, failed] }));
  await page.goto('/data');
  await waitForDataPageSettled(page);
  const summary = page.getByTestId('sync-summary');
  await expect(summary.getByTestId('sync-scope-notice')).toHaveText(scopeNotice);
  await expect(summary.getByTestId('sync-source-badge')).toHaveText('장후 동기화');
  const warning = summary.getByTestId('sync-warning-badge');
  await expect(warning).toContainText('스킵');
  await expect(warning).toContainText('KIS_UNCONFIGURED');
  await expect(warning.getByTestId('sync-warning-time')).toHaveAttribute('datetime', '2026-11-13T06:42:00.000Z');
  await expect(warning.getByTestId('sync-warning-time')).toHaveText('2026-11-13 15:42:00 KST');

  await summary.getByText('최근 동기화 이력 (4건)', { exact: true }).click();
  await expect(summary.getByTestId('sync-run-source-badge')).toHaveText(['장후 동기화', '장전 스캔', '수동 실행', '장후 동기화']);

  await page.route('**/api/data/sync*', route => route.fulfill({ json: syncInventory({ latest: partial, runs: [partial] }) }));
  await page.getByRole('button', { name: '저장 상태 새로고침', exact: true }).click();
  await expect(summary.getByTestId('sync-source-badge')).toHaveText('장전 스캔');
  await expect(warning).toContainText('부분 완료');
  await expect(warning).toContainText('CALENDAR_UNVERIFIED');
  await expect(summary.getByTestId('sync-symbol-counts')).toContainText('30종목 중 24종목 통과');

  await page.route('**/api/data/sync*', route => route.fulfill({ json: syncInventory({ latest: interrupted, runs: [interrupted] }) }));
  await page.getByRole('button', { name: '저장 상태 새로고침', exact: true }).click();
  await expect(summary.getByTestId('sync-source-badge')).toHaveText('수동 실행');
  await expect(warning).toContainText('중단');
  await expect(warning).toContainText('SERVER_RESTART');
  await expect(warning).toContainText('동기화 중 서버가 재시작됐습니다.');

  await page.route('**/api/data/sync*', route => route.fulfill({ json: syncInventory({ latest: failed, runs: [failed] }) }));
  await page.getByRole('button', { name: '저장 상태 새로고침', exact: true }).click();
  await expect(summary.getByTestId('sync-source-badge')).toHaveText('장후 동기화');
  await expect(warning).toContainText('실패');
  await expect(warning).toContainText('REFERENCE_UNAVAILABLE');

  await page.route('**/api/data/sync*', route => route.fulfill({ json: syncInventory({ active: running, latest: failed, runs: [running, failed] }) }));
  await page.getByRole('button', { name: '저장 상태 새로고침', exact: true }).click();
  await expect(summary.getByTestId('sync-source-badge')).toHaveText('수동 실행');
  await expect(summary.getByTestId('sync-warning-badge')).toHaveCount(0);
});

test('sync handles 503 fallback, malformed JSON, empty history, mobile 390px layout and keyboard focus', async ({ page }) => {
  const succeeded = syncRun({ totalSymbols: 30, succeededSymbols: 30 });
  await setup(page, [run()], syncInventory({ latest: succeeded, runs: [succeeded] }));
  await page.goto('/data');
  await waitForDataPageSettled(page);
  const summary = page.getByTestId('sync-summary');
  await expect(summary.getByTestId('sync-symbol-counts')).toContainText('30종목 중 30종목 통과');

  await page.route('**/api/data/sync*', route => route.fulfill({ status: 503, body: 'unavailable' }));
  await page.getByRole('button', { name: '저장 상태 새로고침', exact: true }).click();
  const alert = summary.getByRole('alert');
  await expect(alert).toContainText('시세 동기화 조회 실패');
  await expect(alert).toContainText('이전 표시는 최신 확인값이 아닙니다.');
  await expect(summary.getByTestId('sync-symbol-counts')).toContainText('30종목 중 30종목 통과');
  await expect(summary.getByTestId('sync-scope-notice')).toHaveText(scopeNotice);

  await page.route('**/api/data/sync*', route => route.fulfill({ json: { active: { bad: true }, runs: 'not-array' } }));
  await page.reload();
  await expect(summary.getByRole('alert')).toContainText('시세 동기화 조회 실패');
  await expect(summary.getByTestId('sync-scope-notice')).toHaveText(scopeNotice);
  await expect(page.getByRole('region', { name: 'DEMO 합성 데이터' })).toBeVisible();

  await page.route('**/api/data/sync*', route => route.fulfill({ json: syncInventory({ active: null, latest: null, runs: [] }) }));
  await page.reload();
  await expect(summary.getByText('기록된 시세 동기화가 없습니다', { exact: true })).toBeVisible();
  await expect(summary.getByTestId('sync-scope-notice')).toHaveText(scopeNotice);

  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  const jump = page.getByRole('link', { name: '시세 동기화', exact: true });
  await jump.focus();
  await jump.press('Enter');
  await expect(page.getByRole('region', { name: '최근 시세 동기화', exact: true })).toBeFocused();
});

test('DailyDetail renders triggerSource badges for post_close_sync, manual_sync, manual and omitted', async ({ page }) => {
  const postCloseRun = run({
    id: '10000000-0000-4000-8000-000000000001',
    code: '005930',
    triggerSource: 'post_close_sync',
    syncRunId: '11111111-1111-4111-8111-111111111111',
  });
  const manualSyncRun = run({
    id: '10000000-0000-4000-8000-000000000002',
    code: '000660',
    triggerSource: 'manual_sync',
    syncRunId: '22222222-2222-4222-8222-222222222222',
  });
  const manualRun = run({
    id: '10000000-0000-4000-8000-000000000003',
    code: '035420',
    triggerSource: 'manual',
  });
  const legacyRun = run({
    id: '10000000-0000-4000-8000-000000000004',
    code: '069500',
  });

  await setup(page, [postCloseRun, manualSyncRun, manualRun, legacyRun]);
  await page.goto('/data');
  await waitForDataPageSettled(page);
  const detail = page.getByRole('region', { name: '일봉 수집 상세' });
  const picker = page.getByRole('combobox', { name: '일봉 수집 기록' });

  const cases = [
    { id: postCloseRun.id, label: '장후 동기화', cls: /sync-source-chip--post-close/ },
    { id: manualSyncRun.id, label: '수동 실행', cls: /sync-source-chip--manual/ },
    { id: manualRun.id, label: '수동 실행', cls: /sync-source-chip--manual/ },
    { id: legacyRun.id, label: '수동 실행', cls: /sync-source-chip--manual/ },
  ];

  for (const item of cases) {
    await picker.selectOption(item.id);
    await expect(detail.locator('.toolbar .badge')).toHaveCount(3);
    await detail.getByText('수집 시각·출처·기록 ID', { exact: true }).click();
    const badge = detail.getByTestId('daily-source-badge');
    await expect(badge).toHaveText(item.label);
    await expect(badge).toHaveClass(item.cls);
    await expect(detail.getByTestId('daily-scope-notice')).toHaveText(scopeNotice);
  }
});

test('morningScan summary renders with badge, targetDate, counts, KST time and stays visible when displayRun is absent', async ({ page }) => {
  const succeeded = syncRun({ totalSymbols: 30, succeededSymbols: 30 });
  const scanWithIncomplete = {
    source: 'morning_scan' as const,
    targetDate: '20261112',
    checkedAt: '2026-11-12T23:35:00.000Z',
    targetCount: 30,
    passedCount: 27,
    incompleteCount: 3,
  };
  await setup(page, [run()], syncInventory({ morningScan: scanWithIncomplete, latest: succeeded, runs: [succeeded] }));
  await page.goto('/data');
  await waitForDataPageSettled(page);

  const summary = page.getByTestId('sync-summary');
  const scanBox = summary.getByTestId('morning-scan-summary');
  await expect(scanBox).toBeVisible();
  const scanBadge = scanBox.getByTestId('morning-scan-source-badge');
  await expect(scanBadge).toHaveText('장전 스캔');
  await expect(scanBadge).toHaveClass(/sync-source-chip--morning-scan/);
  await expect(scanBox).toContainText('기준일 2026-11-12');
  await expect(scanBox).toContainText('30종목 중 27종목 통과');
  await expect(scanBox).toContainText('미완료 3종목');
  await expect(scanBox.locator('time')).toHaveAttribute('datetime', '2026-11-12T23:35:00.000Z');
  await expect(scanBox.locator('time')).toHaveText('2026-11-13 08:35:00 KST');

  const scanAllPassed = {
    source: 'morning_scan' as const,
    targetDate: '20261113',
    checkedAt: '2026-11-13T00:05:00.000Z',
    targetCount: 20,
    passedCount: 20,
    incompleteCount: 0,
  };
  await page.route('**/api/data/sync*', route => route.fulfill({
    json: syncInventory({ morningScan: scanAllPassed, active: null, latest: null, runs: [] }),
  }));
  await page.getByRole('button', { name: '저장 상태 새로고침', exact: true }).click();
  await expect(scanBox).toBeVisible();
  await expect(scanBadge).toHaveText('장전 스캔');
  await expect(scanBox).toContainText('기준일 2026-11-13');
  await expect(scanBox).toContainText('20종목 중 20종목 통과');
  await expect(scanBox).not.toContainText('미완료');
  await expect(scanBox.locator('time')).toHaveText('2026-11-13 09:05:00 KST');
  await expect(summary).toContainText('기록된 시세 동기화가 없습니다');
});

test('running active sync coexists with previous warning block without false active failure and stays overflow-free on 390px mobile', async ({ page }, testInfo) => {
  const running = syncRun({
    runId: '66666666-6666-4666-8666-666666666666',
    trigger: 'manual',
    sourceLabel: '수동 실행',
    status: 'running',
    reasonCode: null,
    totalSymbols: 30,
    succeededSymbols: 5,
    finishedAt: null,
  });
  const failedLatest = syncRun({
    runId: '55555555-5555-4555-8555-555555555555',
    trigger: 'post_close',
    sourceLabel: '장후 동기화',
    status: 'failed',
    reasonCode: 'REFERENCE_UNAVAILABLE_LONG_REASON_CODE',
    totalSymbols: 30,
    succeededSymbols: 0,
    failedSymbols: 30,
    startedAt: '2026-11-13T06:05:00.000Z',
    finishedAt: '2026-11-13T06:10:00.000Z',
    summary: { ...syncRun().summary, message: '기준 종목 069500 일봉 조회에 실패했습니다.' },
  });
  const morningScan = {
    source: 'morning_scan' as const,
    targetDate: '20261113',
    checkedAt: '2026-11-12T23:35:00.000Z',
    targetCount: 30,
    passedCount: 28,
    incompleteCount: 2,
  };
  await setup(page, [run({ triggerSource: 'post_close_sync' })], syncInventory({
    morningScan,
    active: running,
    latest: failedLatest,
    runs: [running, failedLatest],
  }));
  await page.goto('/data');
  await waitForDataPageSettled(page);

  const summary = page.getByTestId('sync-summary');
  await expect(summary.getByTestId('sync-source-badge')).toHaveText('수동 실행');
  await expect(summary).toContainText('동기화 중');
  await expect(summary.getByTestId('sync-warning-badge')).toHaveCount(0);

  const prevWarning = summary.getByTestId('sync-previous-warning');
  await expect(prevWarning).toBeVisible();
  await expect(prevWarning).toContainText('직전 실행');
  await expect(prevWarning).toContainText('실패');
  await expect(prevWarning).toContainText('REFERENCE_UNAVAILABLE_LONG_REASON_CODE');
  await expect(prevWarning.locator('time')).toHaveAttribute('datetime', '2026-11-13T06:10:00.000Z');
  await expect(prevWarning.locator('time')).toHaveText('2026-11-13 15:10:00 KST');
  await expect(prevWarning).toContainText('기준 종목 069500 일봉 조회에 실패했습니다.');

  const detail = page.getByRole('region', { name: '일봉 수집 상세' });
  await detail.getByText('수집 시각·출처·기록 ID', { exact: true }).click();
  await expect(detail.getByTestId('daily-source-badge')).toHaveText('장후 동기화');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('sync-issue-221-desktop.png'), fullPage: true });

  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
  const jump = page.getByRole('link', { name: '시세 동기화', exact: true });
  await jump.focus();
  await jump.press('Enter');
  await expect(page.getByRole('region', { name: '최근 시세 동기화', exact: true })).toBeFocused();
  await page.screenshot({ path: testInfo.outputPath('sync-issue-221-mobile.png'), fullPage: true });

  const succeededLatest = syncRun({
    runId: '77777777-7777-4777-8777-777777777777',
    status: 'succeeded',
    reasonCode: null,
  });
  await page.route('**/api/data/sync*', route => route.fulfill({
    json: syncInventory({ active: running, latest: succeededLatest, runs: [running, succeededLatest] }),
  }));
  await page.getByRole('button', { name: '저장 상태 새로고침', exact: true }).click();
  await expect(summary.getByTestId('sync-previous-warning')).toHaveCount(0);
  await expect(summary.getByTestId('sync-warning-badge')).toHaveCount(0);
});

test('4-tab WAI-ARIA help panel toggles, enters on single Tab, navigates with arrow/Home/End and restores focus on Escape', async ({ page }) => {
  await setup(page);
  const writes: string[] = [];
  page.on('request', req => { if (req.method() !== 'GET') writes.push(`${req.method()} ${req.url()}`); });
  await page.goto('/data');
  await waitForDataPageSettled(page);

  const toggle = page.getByRole('button', { name: '사용방법 도움말', exact: true });
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByRole('region', { name: '데이터 상태 사용방법 도움말' })).toHaveCount(0);

  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  const helpRegion = page.getByRole('region', { name: '데이터 상태 사용방법 도움말' });
  await expect(helpRegion).toBeVisible();

  // 토글 클릭 직후 Tab 1회로 도움말 패널 내부(닫기 버튼)로 진입
  await page.keyboard.press('Tab');
  await expect(helpRegion.getByRole('button', { name: '닫기', exact: true })).toBeFocused();

  const tabWorkflow = helpRegion.getByRole('tab', { name: '처음부터 따라하기' });
  const tabSources = helpRegion.getByRole('tab', { name: '데이터 출처·주가 정책·동기화 티어 사전' });
  const tabQuality = helpRegion.getByRole('tab', { name: '품질 판정·사유 코드·검증 한계 사전' });
  const tabFaq = helpRegion.getByRole('tab', { name: '교차 추적·백업·안전 경계·FAQ' });

  await tabWorkflow.focus();
  await expect(tabWorkflow).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('ArrowRight');
  await expect(tabSources).toBeFocused();
  await expect(tabSources).toHaveAttribute('aria-selected', 'true');
  await expect(helpRegion).toContainText('KIS 공개 종목 마스터');

  await page.keyboard.press('ArrowRight');
  await expect(tabQuality).toBeFocused();
  await expect(helpRegion).toContainText('BEFORE_CLOSE_BUFFER');

  await page.keyboard.press('End');
  await expect(tabFaq).toBeFocused();
  await expect(tabFaq).toHaveAttribute('aria-selected', 'true');
  await expect(helpRegion).toContainText('undated');

  await page.keyboard.press('Home');
  await expect(tabWorkflow).toBeFocused();
  await expect(tabWorkflow).toHaveAttribute('aria-selected', 'true');

  // Escape 키로 닫기 및 토글 버튼 포커스 복귀
  await page.keyboard.press('Escape');
  await expect(helpRegion).toHaveCount(0);
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(toggle).toBeFocused();
  expect(writes).toEqual([]);
});

test('4-card health HUD handles normal, partial failure, realtime quoteSeconds expiry and problem quick filter', async ({ page }) => {
  const now = new Date('2026-11-16T01:00:00.000Z');
  await page.clock.install({ time: now });
  let elapsed = 0;
  const state = snapshot();
  state.realtime = {
    phase: 'ready',
    required: true,
    ordersAllowed: true,
    message: 'REST 대조 완료',
    code: '005930',
    lastQuoteAt: now.toISOString(),
    lastNoticeAt: null,
    reconciledAt: now.toISOString(),
    price: 70000,
    fresh: true,
    quoteSeconds: 5,
  };
  await page.route('**/api/state', route => {
    const current = new Date(now.getTime() + elapsed).toISOString();
    return route.fulfill({
      json: { ...state, status: { ...state.status, observedAt: current, lastSuccessAt: current } },
    });
  });

  const passedRun = run({
    id: '20000000-0000-4000-8000-000000000001',
    code: '005930',
    coverageComplete: true,
    nextDate: null,
    status: { ...emptyStatus('kis-paper'), phase: 'ready', complete: true, pages: 1, observedAt: attemptAt, lastSuccessAt: attemptAt },
    quality: { ...run().quality, state: 'passed' },
  });
  const failedRun = run({
    id: '20000000-0000-4000-8000-000000000002',
    code: '000660',
    coverageComplete: true,
    nextDate: null,
    status: { ...emptyStatus('kis-paper'), phase: 'ready', complete: true, pages: 1, observedAt: attemptAt, lastSuccessAt: attemptAt },
    quality: { ...run().quality, state: 'failed', missingDates: ['20260106'] },
  });
  const latestSync = syncRun({ totalSymbols: 30, succeededSymbols: 29, failedSymbols: 1, status: 'partial', reasonCode: 'CALENDAR_UNVERIFIED' });
  await page.route('**/api/data/master', route => route.fulfill({ json: master }));
  await page.route('**/api/data/sync*', route => route.fulfill({ json: syncInventory({ latest: latestSync, runs: [latestSync] }) }));
  await page.route('**/api/data/daily', route => route.fulfill({ json: { runs: [passedRun, failedRun] } }));
  await page.route('**/api/data/daily/*', route => {
    const target = [passedRun, failedRun].find(r => route.request().url().endsWith(r.id)) ?? passedRun;
    return route.fulfill({ json: { run: target, bars: bars.map(b => ({ ...b, code: target.code })) } });
  });

  await page.goto('/data');
  await waitForDataPageSettled(page);

  const hud = page.getByTestId('data-hud');
  await expect(hud.getByTestId('hud-card-sync')).toContainText('부분 완료 · 29/30종목 (96%)');
  await expect(hud.getByTestId('hud-card-master')).toContainText('123종목');
  await expect(hud.getByTestId('hud-card-daily')).toContainText('2건 · 2종목');
  await expect(hud.getByTestId('hud-card-daily')).toContainText('통과 1 · 불일치 1');
  await expect(hud.getByTestId('hud-card-realtime')).toContainText('시세 신선');
  await expect(hud.getByTestId('hud-card-realtime')).toContainText('실시간 주문 허용');

  // quoteSeconds(5초) 만료 시 실시간 주문 차단 전환
  const polled = page.waitForResponse('**/api/state');
  elapsed += 6000;
  await page.clock.fastForward(6000);
  await polled;
  await expect(hud.getByTestId('hud-card-realtime')).toContainText('시세 유효기간 만료');
  await expect(hud.getByTestId('hud-card-realtime')).toContainText('실시간 주문 차단');

  // "문제 기록만 보기" 퀵 필터 동작
  await hud.getByRole('button', { name: /문제 기록만 보기/ }).click();
  await expect(page.getByRole('combobox', { name: '일봉 품질 필터' })).toHaveValue('problem');
  await expect(page.getByRole('combobox', { name: '일봉 수집 기록' })).toHaveValue(failedRun.id);

  // masterError / runsError 시 0종목·완료 단정 금지 및 미확인 분리 표기
  await page.route('**/api/data/master', route => route.fulfill({ status: 503, body: 'err' }));
  await page.route('**/api/data/daily', route => route.fulfill({ status: 503, body: 'err' }));
  await page.getByRole('button', { name: '저장 상태 새로고침', exact: true }).click();
  await expect(hud.getByTestId('hud-card-master')).toContainText('마스터 미확인');
  await expect(hud.getByTestId('hud-card-daily')).toContainText('일봉 목록 미확인');
});

test('master section verifies official source label, copies SHA-256 fingerprint and previews halted/liquidation/removed items', async ({ page }) => {
  const validSha = 'a'.repeat(64);
  const fullMaster = {
    instruments: [
      { code: '005930', isin: 'KR7005930003', name: '삼성전자', exchange: 'KOSPI', kind: 'stock', group: 'ST' },
      { code: '069500', isin: 'KR7069500007', name: 'KODEX 200', exchange: 'KOSPI', kind: 'etf', group: 'EF' },
      { code: '111111', isin: 'KR7111111001', name: '거래정지주', exchange: 'KOSPI', kind: 'stock', group: 'ST', tradingHalted: true },
      { code: '222222', isin: 'KR7222222002', name: '정리매매주', exchange: 'KOSDAQ', kind: 'stock', group: 'ST', liquidation: true },
    ],
    removed: [
      { code: '333333', isin: 'KR7333333003', name: '상폐제외주', exchange: 'KOSDAQ', kind: 'stock', group: 'ST', removedAt: successAt },
    ],
    sources: [
      {
        exchange: 'KOSPI',
        source: 'https://new.real.download.dws.co.kr/common/master/kospi_code.mst.zip',
        phase: 'ready',
        observedAt: attemptAt,
        lastSuccessAt: successAt,
        error: null,
        sha256: validSha,
        count: 3,
      },
      {
        exchange: 'KOSDAQ',
        source: 'https://example.test/master',
        phase: 'ready',
        observedAt: attemptAt,
        lastSuccessAt: successAt,
        error: null,
        sha256: 'fixture-hash',
        count: 1,
      },
    ],
  };

  await setup(page);
  await page.route('**/api/data/master', route => route.fulfill({ json: fullMaster }));
  await page.addInitScript(() => {
    (window as unknown as { __copied?: string }).__copied = '';
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          (window as unknown as { __copied?: string }).__copied = text;
        },
      },
    });
  });

  const writes: string[] = [];
  page.on('request', req => { if (req.method() !== 'GET') writes.push(req.url()); });
  await page.goto('/data');
  await waitForDataPageSettled(page);

  const masterRegion = page.getByRole('region', { name: '공개 마스터 상태' });
  await expect(masterRegion).toContainText('KIS 공개 종목 마스터');
  await expect(masterRegion).toContainText('합성 예시 목록');
  await expect(masterRegion).toContainText(`SHA-256 ${validSha.slice(0, 12)}`);
  await expect(masterRegion.getByTestId('master-summary-bar')).toContainText('주식 3');
  await expect(masterRegion.getByTestId('master-summary-bar')).toContainText('ETF 1');
  await expect(masterRegion.getByTestId('master-summary-bar')).toContainText('거래정지 1');
  await expect(masterRegion.getByTestId('master-summary-bar')).toContainText('정리매매 1');
  await expect(masterRegion.getByTestId('master-summary-bar')).toContainText('마스터 제외 1');

  await masterRegion.getByRole('button', { name: 'KOSPI SHA-256 지문 복사' }).click();
  expect(await page.evaluate(() => (window as unknown as { __copied?: string }).__copied)).toBe(validSha);
  await expect(page.getByText('KOSPI SHA-256 지문을 클립보드에 복사했습니다.')).toBeVisible();

  const preview = masterRegion.getByTestId('master-preview-details');
  await preview.locator('summary').click();
  await expect(preview).toContainText('거래정지주');
  await expect(preview).toContainText('정리매매주');
  await expect(preview).toContainText('상폐제외주');
  expect(writes).toEqual([]);
});

test('daily explorer supports search/filters/sort, syncRunId cross-trace, private history survival and filter-hidden run guard', async ({ page }) => {
  const syncId1 = '11111111-1111-4111-8111-111111111111';
  const syncId2 = '22222222-2222-4222-8222-222222222222';
  const r1 = run({
    id: '30000000-0000-4000-8000-000000000001',
    code: '005930',
    adjustment: 'adjusted',
    triggerSource: 'post_close_sync',
    syncRunId: syncId1,
    coverageComplete: true,
    nextDate: null,
    status: { ...emptyStatus('kis-paper'), phase: 'ready', complete: true, pages: 1, observedAt: '2026-11-13T07:00:00.000Z', lastSuccessAt: '2026-11-13T07:00:00.000Z' },
    quality: { ...run().quality, state: 'passed' },
  });
  const r2 = run({
    id: '30000000-0000-4000-8000-000000000002',
    code: '000660',
    adjustment: 'raw',
    triggerSource: 'manual',
    syncRunId: syncId2,
    coverageComplete: true,
    nextDate: null,
    status: { ...emptyStatus('kis-paper'), phase: 'ready', complete: true, pages: 1, observedAt: '2026-11-12T07:00:00.000Z', lastSuccessAt: '2026-11-12T07:00:00.000Z' },
    quality: { ...run().quality, state: 'failed', missingDates: ['20260105'] },
  });
  const syncItem1 = syncRun({
    runId: syncId1,
    status: 'partial',
    summary: { ...syncRun().summary, failures: [{ code: '000660', reason: '호출 제한' }], omitted: ['035420'], halted: [], mismatch: [] },
  });
  const syncItem2 = syncRun({ runId: syncId2, status: 'succeeded' });

  const state = snapshot();
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.route('**/api/data/master', route => route.fulfill({
    json: {
      ...master,
      instruments: [
        { code: '005930', isin: 'KR7005930003', name: '삼성전자', exchange: 'KOSPI', kind: 'stock', group: 'ST' },
        { code: '000660', isin: 'KR7000660001', name: 'SK하이닉스', exchange: 'KOSPI', kind: 'stock', group: 'ST' },
      ],
    },
  }));
  await page.route('**/api/data/sync*', route => route.fulfill({
    json: syncInventory({ latest: syncItem1, runs: [syncItem1, syncItem2] }),
  }));
  await page.route('**/api/data/daily', route => route.fulfill({ json: { runs: [r1, r2] } }));
  await page.route('**/api/data/daily/*', route => {
    const target = [r1, r2].find(r => route.request().url().endsWith(r.id)) ?? r1;
    return route.fulfill({ json: { run: target, bars: bars.map(b => ({ ...b, code: target.code, adjustment: target.adjustment })) } });
  });

  await page.goto(`/data?run=${r1.id}`);
  await waitForDataPageSettled(page);

  // 동기화 이상 상세 펼침 및 마스터 종목명 병기 확인
  const issues = page.getByTestId('sync-issues-details');
  await issues.locator('summary').click();
  await expect(issues).toContainText('SK하이닉스');
  await expect(issues).toContainText('035420');

  // syncRunId 교차 추적 버튼("수집 일봉 1건 보기") 클릭 -> r1은 필터로 숨겨지지만 오경고 없이 유지됨
  await page.getByText('최근 동기화 이력 (2건)').click();
  await page.getByTestId('sync-runs-list').locator('li').nth(1).getByRole('button', { name: '수집 일봉 1건 보기' }).click();
  await expect(page.getByTestId('sync-trace-banner')).toContainText(syncId2);
  await expect(page.getByText(/요청한 수집 기록을 찾을 수 없습니다/)).toHaveCount(0);
  await expect(page.getByTestId('daily-hidden-notice')).toBeVisible();
  await expect(page.getByRole('region', { name: '일봉 수집 상세' })).toContainText('005930');

  // 필터 초기화 후 검색·정렬·goBack 보존·클리어 후 instanceId 리마운트 비부활 검증
  await page.getByTestId('daily-hidden-notice').getByRole('button', { name: '필터 초기화' }).click();
  await expect(page.getByTestId('daily-hidden-notice')).toHaveCount(0);

  const searchInput = page.getByRole('searchbox', { name: '일봉 수집 기록 검색' });
  await searchInput.fill('SK하이닉스');
  expect(page.url()).not.toContain('SK');
  await expect(page.getByTestId('daily-explorer')).toContainText('전체 2건 중 표시 1건');

  await page.getByRole('link', { name: '시장 탐색에서 마스터 확인 →' }).click();
  await expect(page).toHaveURL(/\/market$/);
  await page.goBack();
  await expect(searchInput).toHaveValue('SK하이닉스');

  await page.getByRole('button', { name: '검색 지우기' }).click();
  await expect(searchInput).toHaveValue('');

  // instanceId 변경으로 실제 리마운트(<Routes key={instanceId}>)되어도 지운 검색어가 부활하지 않음
  state.instanceId = 'restarted-data-instance';
  await page.waitForResponse('**/api/state');
  await expect(page.getByRole('alert').filter({ hasText: '서버가 다시 시작되었습니다' })).toBeVisible();
  await expect(searchInput).toHaveValue('');

  // 주가 정책·출처·정렬 다차원 필터 검증
  await page.getByRole('combobox', { name: '주가 정책 필터' }).selectOption('raw');
  await expect(page.getByTestId('daily-explorer')).toContainText('전체 2건 중 표시 1건');
  await page.getByRole('combobox', { name: '주가 정책 필터' }).selectOption('all');
  await page.getByRole('combobox', { name: '수집 출처 필터' }).selectOption('post_close_sync');
  await expect(page.getByTestId('daily-explorer')).toContainText('전체 2건 중 표시 1건');
  await page.getByRole('combobox', { name: '수집 출처 필터' }).selectOption('all');

  // 정렬 검증: 종목코드순(000660 -> 005930)
  await page.getByRole('combobox', { name: '일봉 정렬 기준' }).selectOption('code');
  const optionTexts = await page.getByRole('combobox', { name: '일봉 수집 기록' }).locator('option').allTextContents();
  expect(optionTexts[0]).toContain('000660');
  expect(optionTexts[1]).toContain('005930');
});

test('DailyDetail avoids Date.now fallback when serverNow is invalid, keeps 3 badges, renders OHLCV pagination and formula-safe CSV', async ({ page }) => {
  const oneBarRun = run({
    id: '40000000-0000-4000-8000-000000000001',
    code: '005930',
    coverageComplete: true,
    nextDate: null,
    status: { ...emptyStatus('kis-paper'), phase: 'ready', complete: true, pages: 1, observedAt: successAt, lastSuccessAt: successAt },
    quality: { ...run().quality, state: 'passed' },
  });
  const manyBarsRun = run({
    id: '40000000-0000-4000-8000-000000000002',
    code: '000660',
    coverageComplete: true,
    nextDate: null,
    status: { ...emptyStatus('kis-paper'), phase: 'ready', complete: true, pages: 1, observedAt: successAt, lastSuccessAt: successAt },
    quality: { ...run().quality, state: 'passed' },
  });

  const manyBars: StoredBar[] = Array.from({ length: 30 }, (_, idx) => {
    const day = String(idx + 1).padStart(2, '0');
    return {
      date: `202603${day}`,
      code: '000660',
      adjustment: 'adjusted',
      source: 'kis-rest',
      collectedAt: successAt,
      open: 100000 + idx * 100,
      high: 102000 + idx * 100,
      low: 99000 + idx * 100,
      close: 101000 + idx * 100,
      volume: 1000 + idx * 10,
    };
  });

  // serverNow 무효 상태: /api/state 503으로 서버 기준 시각 미확인 유도
  await page.route('**/api/state', route => route.fulfill({ status: 503 }));
  await page.route('**/api/data/master', route => route.fulfill({
    json: {
      ...master,
      instruments: [
        { code: '005930', isin: 'KR7005930003', name: '\u0000=SUM(A1)', exchange: 'KOSPI', kind: 'stock', group: 'ST', tradingHalted: true },
        { code: '000660', isin: 'KR7000660001', name: 'SK하이닉스', exchange: 'KOSPI', kind: 'stock', group: 'ST' },
      ],
    },
  }));
  await page.route('**/api/data/sync*', route => route.fulfill({ json: syncInventory() }));
  await page.route('**/api/data/daily', route => route.fulfill({ json: { runs: [oneBarRun, manyBarsRun] } }));
  await page.route('**/api/data/daily/*', route => {
    if (route.request().url().endsWith(oneBarRun.id)) {
      return route.fulfill({ json: { run: oneBarRun, bars: [bars[0]] } });
    }
    return route.fulfill({ json: { run: manyBarsRun, bars: manyBars } });
  });

  await page.goto('/data');
  const detail = page.getByRole('region', { name: '일봉 수집 상세' });
  await expect(detail.locator('.badge')).toHaveCount(3);
  await expect(detail.locator('.badge').nth(2)).toHaveText('신선도 미확인');
  await expect(detail.getByTestId('daily-master-pills')).toContainText('거래정지');
  await expect(detail.getByTestId('ohlcv-summary-strip')).toContainText('단일 거래일');

  // OHLCV CSV 다운로드: undated 파일명 + \u0000=SUM(A1) 수식 인젝션 방어 확인
  await detail.getByText('저장 거래일 펼치기').click();
  const [download1] = await Promise.all([
    page.waitForEvent('download'),
    detail.getByRole('button', { name: 'OHLCV CSV 내보내기' }).click(),
  ]);
  expect(download1.suggestedFilename()).toBe('data-daily-ohlcv-005930-adjusted-undated.csv');
  const ohlcvCsv = await (await download1.createReadStream()).toArray().then(chunks => Buffer.concat(chunks).toString('utf-8'));
  expect(ohlcvCsv).toContain('"\'\u0000=SUM(A1)"');

  // 30봉 기록 전환 -> 25건 초과 페이지네이션 동작
  await page.getByRole('combobox', { name: '일봉 수집 기록' }).selectOption(manyBarsRun.id);
  await expect(detail.locator('.badge')).toHaveCount(3);
  await expect(detail.getByTestId('ohlcv-summary-strip')).toContainText('103,900원');
  await detail.getByText('저장 거래일 펼치기').click();
  const nav = detail.getByRole('navigation', { name: '저장 거래일 페이지 이동' });
  await expect(nav).toContainText('1 / 2');
  await nav.getByRole('button', { name: '다음 페이지' }).click();
  await expect(nav).toContainText('2 / 2');
  await expect(detail).toContainText('2026-03-30');
});

test('diagnostic hub separates KIS balance known vs unknown, handles runsError, exports safe JSON/CSV and stays overflow-free across 1440/390/320px', async ({ page }) => {
  const injectionPayloads = [
    { code: '100001', name: '=SUM(A1)' },
    { code: '100002', name: '+1+1' },
    { code: '100003', name: '-1-1' },
    { code: '100004', name: '@cmd' },
    { code: '100005', name: '\tTAB' },
    { code: '100006', name: '\rCR' },
    { code: '100007', name: '\n일반문자' },
    { code: '100008', name: '\u0000=SUM(A1)' },
  ];
  const injRuns = injectionPayloads.map((p, idx) => run({
    id: `50000000-0000-4000-8000-00000000000${idx + 1}`,
    code: p.code,
    coverageComplete: true,
    nextDate: null,
    status: { ...emptyStatus('kis-paper'), phase: 'ready', complete: true, pages: 1, observedAt: successAt, lastSuccessAt: successAt },
    quality: { ...run().quality, state: 'passed' },
  }));
  const state = snapshot();
  state.watchlist = ['100001', '999999'];

  const writes: string[] = [];
  page.on('request', req => { if (req.method() !== 'GET') writes.push(`${req.method()} ${req.url()}`); });

  let stateOffline = false;
  await page.route('**/api/state', route => stateOffline ? route.fulfill({ status: 503 }) : route.fulfill({ json: state }));
  await page.route('**/api/data/master', route => route.fulfill({
    json: {
      ...master,
      instruments: injectionPayloads.map(p => ({
        code: p.code,
        isin: `KR7${p.code}001`,
        name: p.name,
        exchange: 'KOSPI',
        kind: 'stock',
        group: 'ST',
      })),
    },
  }));
  await page.route('**/api/data/sync*', route => route.fulfill({ json: syncInventory() }));
  await page.route('**/api/data/daily', route => route.fulfill({ json: { runs: injRuns } }));
  await page.route('**/api/data/daily/*', route => {
    const target = injRuns.find(r => route.request().url().endsWith(r.id)) ?? injRuns[0];
    return route.fulfill({ json: { run: target, bars: bars.map(b => ({ ...b, code: target.code })) } });
  });

  await page.goto('/data');
  await waitForDataPageSettled(page);

  const hub = page.getByTestId('data-diagnostic-hub');
  await expect(hub.getByTestId('coverage-basis-note')).toHaveText('KIS 저장 잔고 미확인 — 관심종목·전략·DEMO 기준');
  await expect(hub.getByTestId('hub-card-coverage')).toContainText('100001');
  await expect(hub.getByTestId('hub-card-coverage')).toContainText('999999');

  // 확보 종목 칩 클릭 시 해당 일봉 기록 선택 및 이동
  await hub.getByTestId('hub-card-coverage').getByRole('button', { name: /100001/ }).click();
  await expect(page).toHaveURL(new RegExp('run=' + injRuns[0].id));
  await expect(page.getByRole('combobox', { name: '일봉 수집 기록' })).toHaveValue(injRuns[0].id);

  // 일봉 목록 CSV 다운로드: 8종 수식 인젝션 방어 전수 검증
  const [csvDownload] = await Promise.all([
    page.waitForEvent('download'),
    hub.getByRole('button', { name: '일봉 목록 CSV' }).click(),
  ]);
  expect(csvDownload.suggestedFilename()).toMatch(/^data-daily-runs-\d{4}-\d{2}-\d{2}\.csv$/);
  const runsCsv = await (await csvDownload.createReadStream()).toArray().then(chunks => Buffer.concat(chunks).toString('utf-8'));
  for (const payload of injectionPayloads) {
    expect(runsCsv).toContain(`"'${payload.name}"`);
  }

  // KIS 저장 잔고 확인 상태로 전환 -> 기준 라벨 갱신
  const nowIso = new Date().toISOString();
  state.connection.connected = true;
  state.connection.status = { ...state.connection.status, phase: 'ready', complete: true, observedAt: nowIso, lastSuccessAt: nowIso };
  state.connection.balance = { cash: 1000000, totalEquity: 1500000, positions: [{ code: '888888', name: 'KIS보유주', qty: 2, average: 50000, price: 50000 }] };
  await page.reload();
  await expect(hub.getByTestId('coverage-basis-note')).toHaveText('KIS 저장 잔고 포함 — 보유·관심종목·전략·DEMO 기준');
  await expect(hub.getByTestId('hub-card-coverage')).toContainText('888888');

  // runsError 시 커버리지 단정 금지
  await page.route('**/api/data/daily', route => route.fulfill({ status: 503 }));
  await page.getByRole('button', { name: '저장 상태 새로고침', exact: true }).click();
  await expect(hub.getByTestId('coverage-runs-unknown')).toHaveText('일봉 목록 미확인 — 확인 후 커버리지 진단 가능');

  // serverNow 무효 시 JSON 백업 파일명 undated
  stateOffline = true;
  await page.reload();
  const [jsonDownload] = await Promise.all([
    page.waitForEvent('download'),
    hub.getByRole('button', { name: '진단 요약 JSON' }).click(),
  ]);
  expect(jsonDownload.suggestedFilename()).toBe('data-inventory-undated.json');

  // 1440 / 390 / 320px 가로 넘침 0px 검증
  stateOffline = false;
  await page.route('**/api/data/daily', route => route.fulfill({ json: { runs: injRuns } }));
  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 390, height: 844 },
    { width: 320, height: 740 },
  ]) {
    await page.setViewportSize(viewport);
    await page.reload();
    await waitForDataPageSettled(page);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow).toBeLessThanOrEqual(0);
  }
  expect(writes).toEqual([]);
});

test('audit fix 1: unverified workbench state (initial 503 and post-success 503) never exports cached or 0/0 coverage', async ({ page }) => {
  await page.addInitScript(() => {
    (window as unknown as { __copiedSummary?: string }).__copiedSummary = '';
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          (window as unknown as { __copiedSummary?: string }).__copiedSummary = text;
        },
      },
    });
  });

  const passedRun = run({
    id: '60000000-0000-4000-8000-000000000001',
    code: '005930',
    coverageComplete: true,
    nextDate: null,
    status: { ...emptyStatus('kis-paper'), phase: 'ready', complete: true, pages: 1, observedAt: successAt, lastSuccessAt: successAt },
    quality: { ...run().quality, state: 'passed' },
  });
  const state = snapshot();
  state.watchlist = ['005930'];
  let stateFail = true;

  await page.route('**/api/state', route => stateFail ? route.fulfill({ status: 503 }) : route.fulfill({ json: state }));
  await page.route('**/api/data/master', route => route.fulfill({ json: master }));
  await page.route('**/api/data/sync*', route => route.fulfill({ json: syncInventory() }));
  await page.route('**/api/data/daily', route => route.fulfill({ json: { runs: [passedRun] } }));
  await page.route('**/api/data/daily/*', route => route.fulfill({ json: { run: passedRun, bars } }));

  // 1) 최초 /api/state 503 실패 + /api/data/daily 성공
  await page.goto('/data');
  const hub = page.getByTestId('data-diagnostic-hub');
  await expect(hub.getByTestId('coverage-workbench-unknown')).toContainText('운용 종목 미확인');
  await expect(hub.getByTestId('hub-card-coverage')).not.toContainText('0/0');

  const [dlInitial] = await Promise.all([
    page.waitForEvent('download'),
    hub.getByRole('button', { name: '진단 요약 JSON' }).click(),
  ]);
  const initialJson = JSON.parse(await (await dlInitial.createReadStream()).toArray().then(c => Buffer.concat(c).toString('utf-8')));
  expect(initialJson.coverage.status).toBe('unverified');
  expect(initialJson.coverage.workbenchKnown).toBe(false);
  expect(initialJson.coverage.targetCount).toBeNull();
  expect(initialJson.coverage.storedCount).toBeNull();
  expect(initialJson.coverage.passedCount).toBeNull();

  await hub.getByRole('button', { name: '요약 텍스트 복사' }).click();
  const initialCopied = await page.evaluate(() => (window as unknown as { __copiedSummary?: string }).__copiedSummary ?? '');
  expect(initialCopied).toContain('운용 종목 미확인');
  expect(initialCopied).not.toContain('0/0');

  // 2) 최초 성공 후 재조회 /api/state 503 실패 (캐시 모수 확정 금지)
  stateFail = false;
  await page.reload();
  await waitForDataPageSettled(page);
  await expect(hub.getByTestId('hub-card-coverage')).toContainText('005930');

  stateFail = true;
  await page.waitForResponse('**/api/state');
  await expect(hub.getByTestId('coverage-workbench-unknown')).toContainText('운용 종목 미확인');
  await expect(hub.getByTestId('hub-card-coverage')).not.toContainText('1/1');

  const [dlAfterFail] = await Promise.all([
    page.waitForEvent('download'),
    hub.getByRole('button', { name: '진단 요약 JSON' }).click(),
  ]);
  const afterFailJson = JSON.parse(await (await dlAfterFail.createReadStream()).toArray().then(c => Buffer.concat(c).toString('utf-8')));
  expect(afterFailJson.coverage.status).toBe('unverified');
  expect(afterFailJson.coverage.targetCount).toBeNull();
  expect(afterFailJson.coverage.storedCount).toBeNull();
  expect(afterFailJson.coverage.passedCount).toBeNull();

  await hub.getByRole('button', { name: '요약 텍스트 복사' }).click();
  const afterFailCopied = await page.evaluate(() => (window as unknown as { __copiedSummary?: string }).__copiedSummary ?? '');
  expect(afterFailCopied).toContain('운용 종목 미확인');
});

test('audit fix 2: independent stored vs passed across 4 cases (0-bar, positive unverified, positive failed, positive passed) in coverage, DEMO, JSON and copy summary', async ({ page }) => {
  await page.addInitScript(() => {
    (window as unknown as { __copiedFour?: string }).__copiedFour = '';
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          (window as unknown as { __copiedFour?: string }).__copiedFour = text;
        },
      },
    });
  });

  // 1) 0봉 (pending pages=0) -> stored=false, passed=false
  const zeroBarRun = run({
    id: '61000000-0000-4000-8000-000000000001',
    code: '005930',
    nextDate: '20260101',
    coverageComplete: false,
    status: { ...emptyStatus('kis-paper'), phase: 'partial', pages: 0 },
    quality: { state: 'pending', missingDates: [], unexpectedDates: [], candidateMissingDates: [], duplicates: 0, emptyWindows: [] },
  });
  // 2) 양수 봉 · 달력 미검증 (pages=1, emptyWindows=0, unverified) -> stored=true, passed=false
  const unverifiedBarsRun = run({
    id: '61000000-0000-4000-8000-000000000002',
    code: '000660',
    nextDate: null,
    coverageComplete: true,
    status: { ...emptyStatus('kis-paper'), phase: 'ready', complete: true, pages: 1, observedAt: successAt, lastSuccessAt: successAt },
    quality: { state: 'unverified', missingDates: [], unexpectedDates: [], candidateMissingDates: ['20260106'], duplicates: 0, emptyWindows: [] },
  });
  // 3) 양수 봉 · 달력 불일치 (pages=1, emptyWindows=0, failed) -> stored=true, passed=false
  const failedBarsRun = run({
    id: '61000000-0000-4000-8000-000000000003',
    code: '035420',
    nextDate: null,
    coverageComplete: true,
    status: { ...emptyStatus('kis-paper'), phase: 'ready', complete: true, pages: 1, observedAt: successAt, lastSuccessAt: successAt },
    quality: { state: 'failed', missingDates: ['20260106'], unexpectedDates: [], candidateMissingDates: [], duplicates: 0, emptyWindows: [] },
  });
  // 4) 양수 봉 · 달력 통과 (pages=1, emptyWindows=0, passed) -> stored=true, passed=true
  const passedBarsRun = run({
    id: '61000000-0000-4000-8000-000000000004',
    code: '069500',
    nextDate: null,
    coverageComplete: true,
    status: { ...emptyStatus('kis-paper'), phase: 'ready', complete: true, pages: 1, observedAt: successAt, lastSuccessAt: successAt },
    quality: { state: 'passed', missingDates: [], unexpectedDates: [], candidateMissingDates: [], duplicates: 0, emptyWindows: [] },
  });

  const allRuns = [zeroBarRun, unverifiedBarsRun, failedBarsRun, passedBarsRun];
  const state = snapshot();
  state.watchlist = ['005930', '000660', '035420', '069500'];
  state.strategies = [];
  state.positions = [];

  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.route('**/api/data/master', route => route.fulfill({ json: master }));
  await page.route('**/api/data/sync*', route => route.fulfill({ json: syncInventory() }));
  await page.route('**/api/data/daily', route => route.fulfill({ json: { runs: allRuns } }));
  await page.route('**/api/data/daily/*', route => {
    const target = allRuns.find(r => route.request().url().endsWith(r.id)) ?? zeroBarRun;
    return route.fulfill({
      json: {
        run: target,
        bars: target.id === zeroBarRun.id ? [] : bars.map(b => ({ ...b, code: target.code })),
      },
    });
  });

  await page.goto('/data');
  await waitForDataPageSettled(page);

  const hub = page.getByTestId('data-diagnostic-hub');
  const cov = hub.getByTestId('hub-card-coverage');
  // storedCount = 3/4 (75%), passedCount = 1/4 (25%)
  await expect(cov).toContainText('3/4 (75%)');
  await expect(cov).toContainText('1/4 (25%)');
  await expect(cov.locator('.data-cov-chip', { hasText: '005930' })).toContainText('저장 없음/수집 대기');
  await expect(cov.locator('.data-cov-chip', { hasText: '000660' })).toContainText('확보 · 달력 미검증');
  await expect(cov.locator('.data-cov-chip', { hasText: '035420' })).toContainText('확보 · 달력 불일치');
  await expect(cov.locator('.data-cov-chip', { hasText: '069500' })).toContainText('확보 · 통과');

  const demo = page.getByRole('region', { name: 'DEMO 합성 데이터' });
  await demo.getByText('종목별 합성 봉 보기').click();
  await expect(demo.locator('tr', { hasText: '005930' })).toContainText('저장 없음/수집 대기');
  await expect(demo.locator('tr', { hasText: '000660' })).toContainText('확보 · 달력 미검증');
  await expect(demo.locator('tr', { hasText: '035420' })).toContainText('확보 · 달력 불일치');
  await expect(demo.locator('tr', { hasText: '069500' })).toContainText('확보 · 통과');

  const [dl] = await Promise.all([
    page.waitForEvent('download'),
    hub.getByRole('button', { name: '진단 요약 JSON' }).click(),
  ]);
  const parsed = JSON.parse(await (await dl.createReadStream()).toArray().then(c => Buffer.concat(c).toString('utf-8')));
  expect(parsed.coverage.targetCount).toBe(4);
  expect(parsed.coverage.storedCount).toBe(3);
  expect(parsed.coverage.passedCount).toBe(1);

  await hub.getByRole('button', { name: '요약 텍스트 복사' }).click();
  const copied = await page.evaluate(() => (window as unknown as { __copiedFour?: string }).__copiedFour ?? '');
  expect(copied).toContain('확보 3/4종목 · 달력 대조 통과 1/4종목');
});

test('audit2 fix 2: stale 0-bar detail cache is invalidated on list refresh without re-selecting the symbol', async ({ page }) => {
  await page.addInitScript(() => {
    (window as unknown as { __copiedStale?: string }).__copiedStale = '';
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          (window as unknown as { __copiedStale?: string }).__copiedStale = text;
        },
      },
    });
  });

  const runAInitial = run({
    id: '65000000-0000-4000-8000-000000000001',
    code: '005930',
    nextDate: '20260101',
    coverageComplete: false,
    status: { ...emptyStatus('kis-paper'), phase: 'partial', pages: 0 },
    quality: { state: 'pending', missingDates: [], unexpectedDates: [], candidateMissingDates: [], duplicates: 0, emptyWindows: [] },
  });
  const runACompleted = run({
    id: '65000000-0000-4000-8000-000000000001',
    code: '005930',
    nextDate: null,
    coverageComplete: true,
    status: { ...emptyStatus('kis-paper'), phase: 'ready', complete: true, pages: 2, observedAt: attemptAt, lastSuccessAt: attemptAt },
    quality: { state: 'passed', missingDates: [], unexpectedDates: [], candidateMissingDates: [], duplicates: 0, emptyWindows: [] },
  });
  const runB = run({
    id: '65000000-0000-4000-8000-000000000002',
    code: '000660',
    nextDate: null,
    coverageComplete: true,
    status: { ...emptyStatus('kis-paper'), phase: 'ready', complete: true, pages: 1, observedAt: successAt, lastSuccessAt: successAt },
    quality: { state: 'passed', missingDates: [], unexpectedDates: [], candidateMissingDates: [], duplicates: 0, emptyWindows: [] },
  });

  let aCompleted = false;
  const state = snapshot();
  state.watchlist = ['005930', '000660'];
  state.strategies = [];
  state.positions = [];

  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.route('**/api/data/master', route => route.fulfill({ json: master }));
  await page.route('**/api/data/sync*', route => route.fulfill({ json: syncInventory() }));
  await page.route('**/api/data/daily', route => route.fulfill({ json: { runs: [aCompleted ? runACompleted : runAInitial, runB] } }));
  await page.route('**/api/data/daily/*', route => {
    if (route.request().url().endsWith(runAInitial.id)) {
      return route.fulfill({ json: { run: aCompleted ? runACompleted : runAInitial, bars: aCompleted ? bars : [] } });
    }
    return route.fulfill({ json: { run: runB, bars: bars.map(b => ({ ...b, code: '000660' })) } });
  });

  await page.goto('/data');
  await waitForDataPageSettled(page);

  // 1) 종목 A(005930)의 0봉 pending 상세를 관측 -> 캐시에 0봉 기록됨
  await expect(page.getByRole('region', { name: '일봉 수집 상세' })).toContainText('저장 0봉');
  const cov = page.getByTestId('hub-card-coverage');
  await expect(cov.locator('.data-cov-chip', { hasText: '005930' })).toContainText('저장 없음/수집 대기');

  // 2) 종목 B(000660)로 전환
  await page.getByRole('combobox', { name: '일봉 수집 기록' }).selectOption(runB.id);
  await expect(page.getByRole('region', { name: '일봉 수집 상세' })).toContainText('000660');

  // 3) 서버에서 종목 A가 양수 봉·passed로 완료된 상태에서 종목 A를 재선택하지 않고 목록만 새로고침
  aCompleted = true;
  await page.getByRole('button', { name: '저장 상태 새로고침', exact: true }).click();
  await expect(cov).toContainText('2/2 (100%)');
  await expect(cov.locator('.data-cov-chip', { hasText: '005930' })).toContainText('확보 · 통과');

  const demo = page.getByRole('region', { name: 'DEMO 합성 데이터' });
  await demo.getByText('종목별 합성 봉 보기').click();
  await expect(demo.locator('tr', { hasText: '005930' })).toContainText('확보 · 통과');

  const [dl] = await Promise.all([
    page.waitForEvent('download'),
    page.getByTestId('hub-card-backup').getByRole('button', { name: '진단 요약 JSON' }).click(),
  ]);
  const parsed = JSON.parse(await (await dl.createReadStream()).toArray().then(c => Buffer.concat(c).toString('utf-8')));
  expect(parsed.coverage.storedCount).toBe(2);
  expect(parsed.coverage.passedCount).toBe(2);

  await page.getByTestId('hub-card-backup').getByRole('button', { name: '요약 텍스트 복사' }).click();
  const copied = await page.evaluate(() => (window as unknown as { __copiedStale?: string }).__copiedStale ?? '');
  expect(copied).toContain('확보 2/2종목 · 달력 대조 통과 2/2종목');
});

test('audit fix 3: in-flight retry after 503 never flips HUD, health, coverage or CSV button back to known/enabled until resolved', async ({ page }) => {
  const passedRun = run({
    id: '62000000-0000-4000-8000-000000000001',
    code: '005930',
    coverageComplete: true,
    nextDate: null,
    status: { ...emptyStatus('kis-paper'), phase: 'ready', complete: true, pages: 1, observedAt: successAt, lastSuccessAt: successAt },
    quality: { ...run().quality, state: 'passed' },
  });
  const okSync = syncInventory({ latest: syncRun(), runs: [syncRun()] });
  await setup(page, [passedRun], okSync);

  await page.goto('/data');
  await waitForDataPageSettled(page);
  const hud = page.getByTestId('data-hud');
  const hub = page.getByTestId('data-diagnostic-hub');
  const csvBtn = hub.getByRole('button', { name: '일봉 목록 CSV' });
  await expect(csvBtn).toBeEnabled();

  // 503 실패로 전환
  await page.route('**/api/data/master', route => route.fulfill({ status: 503 }));
  await page.route('**/api/data/daily', route => route.fulfill({ status: 503 }));
  await page.route('**/api/data/sync*', route => route.fulfill({ status: 503 }));
  await page.getByRole('button', { name: '저장 상태 새로고침', exact: true }).click();
  await expect(hud.getByTestId('hud-card-daily')).toContainText('일봉 목록 미확인');
  await expect(hud.getByTestId('hud-card-master')).toContainText('마스터 미확인');
  await expect(hud.getByTestId('hud-card-sync')).toContainText('동기화 상태 미확인');
  await expect(csvBtn).toBeDisabled();

  // 지연된 성공 응답(in-flight 재시도) 대기 중에도 미확인·비활성 유지
  let releaseRetry!: () => void;
  const retryGate = new Promise<void>(resolve => { releaseRetry = resolve; });
  await page.route('**/api/data/master', async route => { await retryGate; await route.fulfill({ json: master }); });
  await page.route('**/api/data/daily', async route => { await retryGate; await route.fulfill({ json: { runs: [passedRun] } }); });
  await page.route('**/api/data/sync*', async route => { await retryGate; await route.fulfill({ json: okSync }); });

  await page.getByRole('button', { name: '저장 상태 새로고침', exact: true }).click();
  await expect(hud.getByTestId('hud-card-daily')).toContainText('일봉 목록 미확인');
  await expect(hud.getByTestId('hud-card-master')).toContainText('마스터 미확인');
  await expect(hud.getByTestId('hud-card-sync')).toContainText('동기화 상태 미확인');
  await expect(hub.getByTestId('coverage-runs-unknown')).toBeVisible();
  await expect(hub.getByTestId('hub-card-health')).toContainText('일봉 목록 미확인');
  await expect(csvBtn).toBeDisabled();

  // 응답 resolve 후 정상 복구
  releaseRetry();
  await expect(hud.getByTestId('hud-card-daily')).toContainText('1건 · 1종목');
  await expect(hud.getByTestId('hud-card-master')).toContainText('123종목');
  await expect(csvBtn).toBeEnabled();
});

test('audit fix 4: sync elapsed time advances with serverNow, handles missing sync.serverNow, lost serverNow and reversed future timestamps', async ({ page }) => {
  const baseNow = new Date('2026-11-13T06:55:00.000Z');
  await page.clock.install({ time: baseNow });
  let elapsed = 0;
  let stateOffline = false;
  const state = snapshot();
  await page.route('**/api/state', route => {
    if (stateOffline) return route.fulfill({ status: 503 });
    const current = new Date(baseNow.getTime() + elapsed).toISOString();
    return route.fulfill({
      json: { ...state, status: { ...state.status, observedAt: current, lastSuccessAt: current } },
    });
  });

  const finishedRun = syncRun({ finishedAt: '2026-11-13T06:45:00.000Z' });
  await page.route('**/api/data/master', route => route.fulfill({ json: master }));
  await page.route('**/api/data/daily', route => route.fulfill({ json: { runs: [] } }));
  await page.route('**/api/data/sync*', route => route.fulfill({
    json: syncInventory({ latest: finishedRun, runs: [finishedRun], serverNow: '2026-11-13T06:55:00.000Z' }),
  }));

  await page.goto('/data');
  await waitForDataPageSettled(page);
  const summary = page.getByTestId('sync-summary');
  await expect(summary).toContainText('서버 기준 10분 전');

  // 2분 경과 시 12분 전으로 갱신
  const polled = page.waitForResponse('**/api/state');
  elapsed += 120_000;
  await page.clock.fastForward(120_000);
  await polled;
  await expect(summary).toContainText('서버 기준 12분 전');

  // /api/state 상실(serverNow 무효) 시 '기준 시각 미확인'
  stateOffline = true;
  const failedPoll = page.waitForResponse('**/api/state');
  await page.clock.fastForward(3500);
  await failedPoll;
  await expect(summary).toContainText('기준 시각 미확인');

  // 복구 후 역전/미래 시각(finishedAt > serverNow) -> '방금 전' 위장 금지, '기준 시각 미확인'
  stateOffline = false;
  elapsed += 3500;
  const futureRun = syncRun({ finishedAt: '2026-11-13T07:30:00.000Z' });
  await page.route('**/api/data/sync*', route => route.fulfill({
    json: syncInventory({ latest: futureRun, runs: [futureRun], serverNow: '2026-11-13T06:55:00.000Z' }),
  }));
  const recoveredPoll = page.waitForResponse('**/api/state');
  await page.clock.fastForward(3500);
  await recoveredPoll;
  await page.getByRole('button', { name: '저장 상태 새로고침', exact: true }).click();
  await expect(summary).toContainText('기준 시각 미확인');
  await expect(summary).not.toContainText('방금 전');

  // sync.serverNow 결측 시에도 정상 동기화 이력 파싱 및 워크벤치 serverNow 기반 계산
  const withoutServerNow = {
    active: null,
    latest: finishedRun,
    runs: [finishedRun],
    scopeNotice,
  };
  await page.route('**/api/data/sync*', route => route.fulfill({ json: withoutServerNow }));
  await page.getByRole('button', { name: '저장 상태 새로고침', exact: true }).click();
  await expect(summary.getByRole('alert')).toHaveCount(0);
  await expect(summary.getByTestId('sync-symbol-counts')).toContainText('30종목 중 30종목 통과');
  await expect(summary).toContainText('서버 기준 12분 전');
});

test('audit fixes 5 & 6: unverified daily run and master rows missing tradingHalted/liquidation flags stay warning instead of healthy/zero', async ({ page }) => {
  const unverifiedOnly = run({
    id: '63000000-0000-4000-8000-000000000001',
    code: '005930',
    nextDate: null,
    coverageComplete: true,
    status: { ...emptyStatus('kis-paper'), phase: 'ready', complete: true, pages: 1, observedAt: successAt, lastSuccessAt: successAt },
    quality: { state: 'unverified', missingDates: [], unexpectedDates: [], candidateMissingDates: [], duplicates: 0, emptyWindows: [] },
  });
  const validSha = 'b'.repeat(64);
  const masterMissingFlags = {
    instruments: [
      { code: '005930', isin: 'KR7005930003', name: '삼성전자', exchange: 'KOSPI', kind: 'stock', group: 'ST' },
      { code: '000660', isin: 'KR7000660001', name: 'SK하이닉스', exchange: 'KOSDAQ', kind: 'stock', group: 'ST', tradingHalted: false, liquidation: false },
    ],
    removed: [],
    sources: [
      { exchange: 'KOSPI', source: 'https://new.real.download.dws.co.kr/common/master/kospi_code.mst.zip', phase: 'ready', observedAt: attemptAt, lastSuccessAt: successAt, error: null, sha256: validSha, count: 1 },
      { exchange: 'KOSDAQ', source: 'https://new.real.download.dws.co.kr/common/master/kosdaq_code.mst.zip', phase: 'ready', observedAt: attemptAt, lastSuccessAt: successAt, error: null, sha256: validSha, count: 1 },
    ],
  };

  await setup(page, [unverifiedOnly]);
  await page.route('**/api/data/master', route => route.fulfill({ json: masterMissingFlags }));
  await page.goto('/data');
  await waitForDataPageSettled(page);

  const hud = page.getByTestId('data-hud');
  await expect(hud.getByTestId('hud-card-master')).toContainText('미확인 1종목');
  await expect(page.getByTestId('master-summary-bar')).toContainText('거래정지 0 (미확인 1종목)');
  await expect(page.getByTestId('master-summary-bar')).toContainText('정리매매 0 (미확인 1종목)');

  const health = page.getByTestId('hub-card-health');
  await expect(health.locator('li', { hasText: '공개 마스터' })).toContainText('주의');
  await expect(health.locator('li', { hasText: '공개 마스터' })).not.toContainText('정상');
  await expect(health.locator('li', { hasText: 'KIS 저장 일봉' })).toContainText('주의');
  await expect(health.locator('li', { hasText: 'KIS 저장 일봉' })).toContainText('통과 0 · 미검증 1');
  await expect(health.locator('li', { hasText: 'KIS 저장 일봉' })).not.toContainText('정상');
  await expect(health).toContainText('위험 플래그 미확인 1종목');

  const [dl] = await Promise.all([
    page.waitForEvent('download'),
    page.getByTestId('hub-card-backup').getByRole('button', { name: '진단 요약 JSON' }).click(),
  ]);
  const parsed = JSON.parse(await (await dl.createReadStream()).toArray().then(c => Buffer.concat(c).toString('utf-8')));
  expect(parsed.master.status).toBe('warning');
  expect(parsed.master.riskFlagUnknownCount).toBe(1);
  expect(parsed.master.haltedUnknownCount).toBe(1);
  expect(parsed.master.liquidationUnknownCount).toBe(1);
  expect(parsed.daily.status).toBe('warning');
});

test('audit2 fix 3: sync received during /api/state clock outage computes true 20-minute elapsed time upon recovery (with and without sync.serverNow)', async ({ page }) => {
  const t1000 = new Date('2026-11-13T01:00:00.000Z');
  const t1020 = new Date('2026-11-13T01:20:00.000Z');
  await page.clock.install({ time: t1000 });

  for (const includeSyncServerNow of [true, false]) {
    // 1) 초기 /api/state 시계 무효(observedAt=null, 동일 instanceId 유지) 중 10:00 완료 sync 수신 -> 20분 뒤 10:20 복구
    let clockMode: 'invalid' | 'ok' | 'offline' = 'invalid';
    let currentTime = t1000;
    const state = snapshot();
    await page.route('**/api/state', route => {
      if (clockMode === 'offline') return route.fulfill({ status: 503 });
      if (clockMode === 'invalid') {
        return route.fulfill({
          json: {
            ...state,
            status: { ...state.status, phase: 'partial', complete: false, observedAt: null, lastSuccessAt: null },
          },
        });
      }
      const iso = currentTime.toISOString();
      return route.fulfill({
        json: { ...state, status: { ...state.status, phase: 'ready', complete: true, observedAt: iso, lastSuccessAt: iso } },
      });
    });
    const completedAt1000 = syncRun({
      startedAt: '2026-11-13T00:55:00.000Z',
      finishedAt: t1000.toISOString(),
    });
    const syncPayload = includeSyncServerNow
      ? syncInventory({ latest: completedAt1000, runs: [completedAt1000], serverNow: t1000.toISOString() })
      : { active: null, latest: completedAt1000, runs: [completedAt1000], scopeNotice };
    await page.route('**/api/data/master', route => route.fulfill({ json: master }));
    await page.route('**/api/data/daily', route => route.fulfill({ json: { runs: [] } }));
    await page.route('**/api/data/sync*', route => route.fulfill({ json: syncPayload }));

    await page.goto('/data');
    const summary = page.getByTestId('sync-summary');
    await expect(summary).toContainText('기준 시각 미확인');

    // 20분 뒤 10:20에 /api/state 복구(sync 재조회 없음) -> 장애 구간 20분이 소실되지 않고 '서버 기준 20분 전' 즉시 표시
    clockMode = 'ok';
    currentTime = t1020;
    const recovered = page.waitForResponse('**/api/state');
    await page.clock.fastForward(1_200_000);
    await recovered;
    await expect(summary).toContainText('서버 기준 20분 전');
    await expect(summary).not.toContainText('방금 전');

    // 2) 시계 재상실(503) 중 sync 수신 -> 추가 5분 뒤 10:25 복구 시 '서버 기준 25분 전'
    clockMode = 'offline';
    const lostPoll = page.waitForResponse('**/api/state');
    await page.clock.fastForward(3500);
    await lostPoll;
    await expect(summary).toContainText('기준 시각 미확인');

    await page.getByRole('button', { name: '저장 상태 새로고침', exact: true }).click();
    await expect(summary).toContainText('기준 시각 미확인');

    clockMode = 'ok';
    currentTime = new Date(t1020.getTime() + 300_000);
    const recovered2 = page.waitForResponse('**/api/state');
    await page.clock.fastForward(300_000);
    await recovered2;
    await expect(summary).toContainText('서버 기준 25분 전');
  }
});

test('audit2 fixes 4 & 5: incomplete/empty master never marks unregistered, and distinct missing risk flags count unique union rows', async ({ page }) => {
  await page.addInitScript(() => {
    (window as unknown as { __copiedUnion?: string }).__copiedUnion = '';
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          (window as unknown as { __copiedUnion?: string }).__copiedUnion = text;
        },
      },
    });
  });

  const validSha = 'd'.repeat(64);
  const state = snapshot();
  state.watchlist = ['005930', '999999'];
  state.strategies = [];
  state.positions = [];

  let masterMode: 'empty' | 'partial' | 'complete' = 'empty';
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.route('**/api/data/sync*', route => route.fulfill({ json: syncInventory() }));
  await page.route('**/api/data/daily', route => route.fulfill({ json: { runs: [] } }));
  await page.route('**/api/data/master', route => {
    if (masterMode === 'empty') {
      return route.fulfill({ json: { instruments: [], removed: [], sources: [] } });
    }
    if (masterMode === 'partial') {
      return route.fulfill({
        json: {
          instruments: [
            { code: '005930', isin: 'KR7005930003', name: '삼성전자', exchange: 'KOSPI', kind: 'stock', group: 'ST', tradingHalted: false, liquidation: false },
          ],
          removed: [],
          sources: [
            { exchange: 'KOSPI', source: 'https://new.real.download.dws.co.kr/common/master/kospi_code.mst.zip', phase: 'ready', observedAt: attemptAt, lastSuccessAt: successAt, error: null, sha256: validSha, count: 1 },
          ],
        },
      });
    }
    return route.fulfill({
      json: {
        instruments: [
          // 종목 A: tradingHalted만 결측, 종목 B: liquidation만 결측 -> 고유 합집합 2종목!
          { code: '005930', isin: 'KR7005930003', name: '삼성전자', exchange: 'KOSPI', kind: 'stock', group: 'ST', liquidation: false },
          { code: '000660', isin: 'KR7000660001', name: 'SK하이닉스', exchange: 'KOSDAQ', kind: 'stock', group: 'ST', tradingHalted: false },
        ],
        removed: [],
        sources: [
          { exchange: 'KOSPI', source: 'https://new.real.download.dws.co.kr/common/master/kospi_code.mst.zip', phase: 'ready', observedAt: attemptAt, lastSuccessAt: successAt, error: null, sha256: validSha, count: 1 },
          { exchange: 'KOSDAQ', source: 'https://new.real.download.dws.co.kr/common/master/kosdaq_code.mst.zip', phase: 'ready', observedAt: attemptAt, lastSuccessAt: successAt, error: null, sha256: validSha, count: 1 },
        ],
      },
    });
  });

  await page.goto('/data');
  await waitForDataPageSettled(page);
  const cov = page.getByTestId('hub-card-coverage');

  // 1) 빈 마스터: '마스터 미확인' (절대 '마스터 미등록' 금지)
  await expect(cov.locator('.data-cov-chip', { hasText: '999999' })).toContainText('마스터 미확인');
  await expect(cov.locator('.data-cov-chip', { hasText: '999999' })).not.toContainText('마스터 미등록');

  // 2) KOSDAQ 누락 부분 마스터: 등록 종목 005930은 정상, 없는 999999는 여전히 '마스터 미확인'
  masterMode = 'partial';
  await page.getByRole('button', { name: '저장 상태 새로고침', exact: true }).click();
  await expect(cov.locator('.data-cov-chip', { hasText: '005930' })).not.toContainText('마스터 미확인');
  await expect(cov.locator('.data-cov-chip', { hasText: '005930' })).not.toContainText('마스터 미등록');
  await expect(cov.locator('.data-cov-chip', { hasText: '999999' })).toContainText('마스터 미확인');
  await expect(cov.locator('.data-cov-chip', { hasText: '999999' })).not.toContainText('마스터 미등록');

  // 3) 양 거래소 정상 완전 마스터: 999999는 '마스터 미등록' 확정 + 서로 다른 결측 2행은 고유 합집합 2종목 집계
  masterMode = 'complete';
  await page.getByRole('button', { name: '저장 상태 새로고침', exact: true }).click();
  await expect(cov.locator('.data-cov-chip', { hasText: '999999' })).toContainText('마스터 미등록');

  const health = page.getByTestId('hub-card-health');
  await expect(health.locator('li', { hasText: '공개 마스터' })).toContainText('정지/정리 미확인 2종목');
  await expect(health).toContainText('위험 플래그 미확인 2종목');

  const [dl] = await Promise.all([
    page.waitForEvent('download'),
    page.getByTestId('hub-card-backup').getByRole('button', { name: '진단 요약 JSON' }).click(),
  ]);
  const parsed = JSON.parse(await (await dl.createReadStream()).toArray().then(c => Buffer.concat(c).toString('utf-8')));
  expect(parsed.master.riskFlagUnknownCount).toBe(2);
  expect(parsed.master.haltedUnknownCount).toBe(1);
  expect(parsed.master.liquidationUnknownCount).toBe(1);

  await page.getByTestId('hub-card-backup').getByRole('button', { name: '요약 텍스트 복사' }).click();
  const copied = await page.evaluate(() => (window as unknown as { __copiedUnion?: string }).__copiedUnion ?? '');
  expect(copied).toContain('정지/정리 미확인 2종목');
});

test('audit3 fix 1: initial master collection failure (HTTP 200, phase error, count 0, lastSuccessAt null) never outputs 0종목/0건 in HUD, health, coverage, JSON or copy summary', async ({ page }) => {
  await page.addInitScript(() => {
    (window as unknown as { __copiedInitFail?: string }).__copiedInitFail = '';
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          (window as unknown as { __copiedInitFail?: string }).__copiedInitFail = text;
        },
      },
    });
  });

  const initialFailureMaster = {
    instruments: [],
    removed: [],
    sources: [
      {
        exchange: 'KOSPI',
        source: 'https://new.real.download.dws.co.kr/common/master/kospi_code.mst.zip',
        phase: 'error',
        observedAt: attemptAt,
        lastSuccessAt: null,
        error: '두 시장의 마스터 수집·검증·저장에 실패해 전체 교체를 보류했습니다.',
        sha256: null,
        count: 0,
      },
      {
        exchange: 'KOSDAQ',
        source: 'https://new.real.download.dws.co.kr/common/master/kosdaq_code.mst.zip',
        phase: 'error',
        observedAt: attemptAt,
        lastSuccessAt: null,
        error: '두 시장의 마스터 수집·검증·저장에 실패해 전체 교체를 보류했습니다.',
        sha256: null,
        count: 0,
      },
    ],
  };

  const state = snapshot();
  state.watchlist = ['005930'];
  state.strategies = [];
  state.positions = [];

  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.route('**/api/data/master', route => route.fulfill({ json: initialFailureMaster }));
  await page.route('**/api/data/sync*', route => route.fulfill({ json: syncInventory() }));
  await page.route('**/api/data/daily', route => route.fulfill({ json: { runs: [] } }));

  await page.goto('/data');
  await waitForDataPageSettled(page);

  const hudMaster = page.getByTestId('hud-card-master');
  await expect(hudMaster).toContainText('최초 수집 실패 · 저장 없음');
  await expect(hudMaster).not.toContainText('0종목');
  await expect(hudMaster).toContainText('미확인');

  const masterRegion = page.getByRole('region', { name: '공개 마스터 상태' });
  await expect(masterRegion).toContainText('KOSPI · 종목 수 미확인');
  await expect(masterRegion).toContainText('KOSDAQ · 종목 수 미확인');
  await expect(masterRegion).not.toContainText('KOSPI · 0종목');
  await expect(masterRegion).not.toContainText('KOSDAQ · 0종목');

  const health = page.getByTestId('hub-card-health');
  await expect(health.locator('li', { hasText: '공개 마스터' })).toContainText('주의');
  await expect(health.locator('li', { hasText: '공개 마스터' })).toContainText('최초 마스터 수집 실패 · 저장 없음');
  await expect(health).not.toContainText('거래정지 0');

  const cov = page.getByTestId('hub-card-coverage');
  await expect(cov.locator('.data-cov-chip', { hasText: '005930' })).toContainText('마스터 미확인');
  await expect(cov.locator('.data-cov-chip', { hasText: '005930' })).not.toContainText('마스터 미등록');

  const [dl] = await Promise.all([
    page.waitForEvent('download'),
    page.getByTestId('hub-card-backup').getByRole('button', { name: '진단 요약 JSON' }).click(),
  ]);
  const parsed = JSON.parse(await (await dl.createReadStream()).toArray().then(c => Buffer.concat(c).toString('utf-8')));
  expect(parsed.master.status).toBe('failed');
  expect(parsed.master.totalCount).toBeNull();
  expect(parsed.master.stockCount).toBeNull();
  expect(parsed.master.etfCount).toBeNull();
  expect(parsed.master.haltedCount).toBeNull();
  expect(parsed.master.liquidationCount).toBeNull();
  expect(parsed.master.removedCount).toBeNull();
  expect(parsed.master.sources).toHaveLength(2);
  expect(parsed.master.sources.every((s: { count: number | null }) => s.count === null)).toBe(true);

  await page.getByTestId('hub-card-backup').getByRole('button', { name: '요약 텍스트 복사' }).click();
  const copied = await page.evaluate(() => (window as unknown as { __copiedInitFail?: string }).__copiedInitFail ?? '');
  expect(copied).toContain('최초 마스터 수집 실패');
  expect(copied).toContain('마스터 미확인');
  expect(copied).not.toContain('0종목');
});

test('audit3 fix 2: masterComplete 5-fold gate blocks unregistered on count mismatch or synthetic source and allows only on verified complete match', async ({ page }) => {
  const validSha = 'e'.repeat(64);
  const state = snapshot();
  state.watchlist = ['005930', '999999'];
  state.strategies = [];
  state.positions = [];

  let mode: 'count_mismatch' | 'synthetic_source' | 'complete_official' = 'count_mismatch';
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.route('**/api/data/sync*', route => route.fulfill({ json: syncInventory() }));
  await page.route('**/api/data/daily', route => route.fulfill({ json: { runs: [] } }));
  await page.route('**/api/data/master', route => {
    if (mode === 'count_mismatch') {
      // 양 시장 ready·공식 출처이지만 KOSDAQ count:1 대비 instruments에는 KOSPI 행만 존재
      return route.fulfill({
        json: {
          instruments: [
            { code: '005930', isin: 'KR7005930003', name: '삼성전자', exchange: 'KOSPI', kind: 'stock', group: 'ST', tradingHalted: false, liquidation: false },
          ],
          removed: [],
          sources: [
            { exchange: 'KOSPI', source: 'https://new.real.download.dws.co.kr/common/master/kospi_code.mst.zip', phase: 'ready', observedAt: attemptAt, lastSuccessAt: successAt, error: null, sha256: validSha, count: 1 },
            { exchange: 'KOSDAQ', source: 'https://new.real.download.dws.co.kr/common/master/kosdaq_code.mst.zip', phase: 'ready', observedAt: attemptAt, lastSuccessAt: successAt, error: null, sha256: validSha, count: 1 },
          ],
        },
      });
    }
    if (mode === 'synthetic_source') {
      // 양 시장 ready·행 수 일치하지만 비공식/합성 출처
      return route.fulfill({
        json: {
          instruments: [
            { code: '005930', isin: 'KR7005930003', name: '삼성전자', exchange: 'KOSPI', kind: 'stock', group: 'ST', tradingHalted: false, liquidation: false },
            { code: '000660', isin: 'KR7000660001', name: 'SK하이닉스', exchange: 'KOSDAQ', kind: 'stock', group: 'ST', tradingHalted: false, liquidation: false },
          ],
          removed: [],
          sources: [
            { exchange: 'KOSPI', source: 'https://example.test/master', phase: 'ready', observedAt: attemptAt, lastSuccessAt: successAt, error: null, sha256: validSha, count: 1 },
            { exchange: 'KOSDAQ', source: 'https://new.real.download.dws.co.kr/common/master/kosdaq_code.mst.zip', phase: 'ready', observedAt: attemptAt, lastSuccessAt: successAt, error: null, sha256: 'short-sha', count: 1 },
          ],
        },
      });
    }
    // 양 시장 공식 출처 + 64자 hex sha256 + 행 수 완결 일치
    return route.fulfill({
      json: {
        instruments: [
          { code: '005930', isin: 'KR7005930003', name: '삼성전자', exchange: 'KOSPI', kind: 'stock', group: 'ST', tradingHalted: false, liquidation: false },
          { code: '000660', isin: 'KR7000660001', name: 'SK하이닉스', exchange: 'KOSDAQ', kind: 'stock', group: 'ST', tradingHalted: false, liquidation: false },
        ],
        removed: [],
        sources: [
          { exchange: 'KOSPI', source: 'https://new.real.download.dws.co.kr/common/master/kospi_code.mst.zip', phase: 'ready', observedAt: attemptAt, lastSuccessAt: successAt, error: null, sha256: validSha, count: 1 },
          { exchange: 'KOSDAQ', source: 'https://new.real.download.dws.co.kr/common/master/kosdaq_code.mst.zip', phase: 'ready', observedAt: attemptAt, lastSuccessAt: successAt, error: null, sha256: validSha, count: 1 },
        ],
      },
    });
  });

  await page.goto('/data');
  await waitForDataPageSettled(page);
  const cov = page.getByTestId('hub-card-coverage');

  // 1) 행 수 불일치 부분 응답 -> 미관측 999999는 '마스터 미확인'
  await expect(cov.locator('.data-cov-chip', { hasText: '999999' })).toContainText('마스터 미확인');
  await expect(cov.locator('.data-cov-chip', { hasText: '999999' })).not.toContainText('마스터 미등록');

  // 2) 비공식/합성 출처 -> 고유 마커('합성 예시 목록') 반영 확인 후 미관측 999999 '마스터 미확인' 단언
  mode = 'synthetic_source';
  await page.getByRole('button', { name: '저장 상태 새로고침', exact: true }).click();
  await expect(page.getByRole('region', { name: '공개 마스터 상태' }).getByText('합성 예시 목록')).toBeVisible();
  await expect(cov.locator('.data-cov-chip', { hasText: '999999' })).toContainText('마스터 미확인');
  await expect(cov.locator('.data-cov-chip', { hasText: '999999' })).not.toContainText('마스터 미등록');
  await expect(cov.locator('.data-cov-chip', { hasText: '005930' })).not.toContainText('마스터 미확인');

  // 3) 공식 출처 + 행 수 완결 일치 -> 미관측 999999만 '마스터 미등록' 확정
  mode = 'complete_official';
  await page.getByRole('button', { name: '저장 상태 새로고침', exact: true }).click();
  await expect(cov.locator('.data-cov-chip', { hasText: '999999' })).toContainText('마스터 미등록');
  await expect(cov.locator('.data-cov-chip', { hasText: '005930' })).not.toContainText('마스터 미등록');
});

test('audit3 fix 3: uninspected detail runs (all-empty pages === emptyWindows and partial pages > emptyWindows) classify accurately without detail API calls', async ({ page }) => {
  await page.addInitScript(() => {
    (window as unknown as { __copiedUninspected?: string }).__copiedUninspected = '';
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          (window as unknown as { __copiedUninspected?: string }).__copiedUninspected = text;
        },
      },
    });
  });

  // 005930은 목록 첫 항목으로 기본 상세 조회 대상; 000660·035420은 상세 미조회 상태 유지
  const anchorRun = run({
    id: '66000000-0000-4000-8000-000000000001',
    code: '005930',
    nextDate: null,
    coverageComplete: true,
    status: { ...emptyStatus('kis-paper'), phase: 'ready', complete: true, pages: 1, observedAt: successAt, lastSuccessAt: successAt },
    quality: { state: 'passed', missingDates: [], unexpectedDates: [], candidateMissingDates: [], duplicates: 0, emptyWindows: [] },
  });
  const allEmptyRun = run({
    id: '66000000-0000-4000-8000-000000000002',
    code: '000660',
    nextDate: null,
    coverageComplete: true,
    status: { ...emptyStatus('kis-paper'), phase: 'ready', complete: true, pages: 1, observedAt: successAt, lastSuccessAt: successAt },
    quality: { state: 'unverified', missingDates: [], unexpectedDates: [], candidateMissingDates: ['20260102'], duplicates: 0, emptyWindows: [{ from: '20260101', to: '20260115' }] },
  });
  const partialPositiveRun = run({
    id: '66000000-0000-4000-8000-000000000003',
    code: '035420',
    nextDate: '20260201',
    coverageComplete: false,
    status: { ...emptyStatus('kis-paper'), phase: 'partial', complete: false, pages: 2, observedAt: attemptAt, lastSuccessAt: null },
    quality: { state: 'pending', missingDates: [], unexpectedDates: [], candidateMissingDates: [], duplicates: 0, emptyWindows: [{ from: '20260101', to: '20260115' }] },
  });

  const detailRequests: string[] = [];
  const state = snapshot();
  state.watchlist = ['000660', '035420'];
  state.strategies = [];
  state.positions = [];

  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.route('**/api/data/master', route => route.fulfill({ json: master }));
  await page.route('**/api/data/sync*', route => route.fulfill({ json: syncInventory() }));
  await page.route('**/api/data/daily', route => route.fulfill({ json: { runs: [anchorRun, allEmptyRun, partialPositiveRun] } }));
  await page.route('**/api/data/daily/*', route => {
    detailRequests.push(route.request().url());
    return route.fulfill({ json: { run: anchorRun, bars } });
  });

  await page.goto('/data');
  await waitForDataPageSettled(page);

  // 두 대상 run 모두 상세 API(/api/data/daily/:id)가 한 번도 호출되지 않았음을 단언
  expect(detailRequests.some(u => u.includes(allEmptyRun.id))).toBe(false);
  expect(detailRequests.some(u => u.includes(partialPositiveRun.id))).toBe(false);

  const cov = page.getByTestId('hub-card-coverage');
  await expect(cov).toContainText('1/2 (50%)');
  await expect(cov).toContainText('0/2 (0%)');
  await expect(cov.locator('.data-cov-chip', { hasText: '000660' })).toContainText('저장 없음/수집 대기');
  await expect(cov.locator('.data-cov-chip', { hasText: '035420' })).toContainText('일부 확보 · 대조 대기');

  const demo = page.getByRole('region', { name: 'DEMO 합성 데이터' });
  await demo.getByText('종목별 합성 봉 보기').click();
  await expect(demo.locator('tr', { hasText: '000660' })).toContainText('저장 없음/수집 대기');
  await expect(demo.locator('tr', { hasText: '035420' })).toContainText('일부 확보 · 대조 대기');

  const [dl] = await Promise.all([
    page.waitForEvent('download'),
    page.getByTestId('hub-card-backup').getByRole('button', { name: '진단 요약 JSON' }).click(),
  ]);
  const parsed = JSON.parse(await (await dl.createReadStream()).toArray().then(c => Buffer.concat(c).toString('utf-8')));
  expect(parsed.coverage.targetCount).toBe(2);
  expect(parsed.coverage.storedCount).toBe(1);
  expect(parsed.coverage.passedCount).toBe(0);

  await page.getByTestId('hub-card-backup').getByRole('button', { name: '요약 텍스트 복사' }).click();
  const copied = await page.evaluate(() => (window as unknown as { __copiedUninspected?: string }).__copiedUninspected ?? '');
  expect(copied).toContain('확보 1/2종목 · 달력 대조 통과 0/2종목');
});

test('audit fixes 7, 8 & 9: shortcut hash nav preserves private state across reload/goBack, help Tier 1/2 matches server, HUD shows realtime code, coverage distinguishes master states and OHLCV pagination resets on refresh', async ({ page }) => {
  const syncId = '77777777-7777-4777-8777-777777777777';
  const r1 = run({
    id: '64000000-0000-4000-8000-000000000001',
    code: '005930',
    adjustment: 'raw',
    syncRunId: syncId,
    coverageComplete: true,
    nextDate: null,
    status: { ...emptyStatus('kis-paper'), phase: 'ready', complete: true, pages: 1, observedAt: successAt, lastSuccessAt: successAt },
    quality: { ...run().quality, state: 'passed' },
  });
  const thirtyBars: StoredBar[] = Array.from({ length: 30 }, (_, idx) => ({
    date: `202603${String(idx + 1).padStart(2, '0')}`,
    code: '005930',
    adjustment: 'raw',
    source: 'kis-rest',
    collectedAt: successAt,
    open: 70000 + idx * 100,
    high: 71000 + idx * 100,
    low: 69000 + idx * 100,
    close: 70500 + idx * 100,
    volume: 1000 + idx,
  }));
  const state = snapshot();
  state.watchlist = ['005930', '111111', '222222', '999999'];
  state.strategies = [];
  state.positions = [];
  state.realtime = {
    phase: 'ready',
    required: true,
    ordersAllowed: true,
    message: 'REST 대조 완료',
    code: '005930',
    lastQuoteAt: new Date().toISOString(),
    lastNoticeAt: null,
    reconciledAt: new Date().toISOString(),
    price: 70500,
    fresh: true,
    quoteSeconds: 60,
  };
  const validSha = 'c'.repeat(64);
  const fullMaster = {
    instruments: [
      { code: '005930', isin: 'KR7005930003', name: '삼성전자', exchange: 'KOSPI', kind: 'stock', group: 'ST', tradingHalted: false, liquidation: false },
      { code: '111111', isin: 'KR7111111001', name: '정지종목', exchange: 'KOSPI', kind: 'stock', group: 'ST', tradingHalted: true, liquidation: false },
      { code: '222222', isin: 'KR7222222002', name: '정리종목', exchange: 'KOSDAQ', kind: 'stock', group: 'ST', tradingHalted: false, liquidation: true },
    ],
    removed: [],
    sources: [
      { exchange: 'KOSPI', source: 'https://new.real.download.dws.co.kr/common/master/kospi_code.mst.zip', phase: 'ready', observedAt: attemptAt, lastSuccessAt: successAt, error: null, sha256: validSha, count: 2 },
      { exchange: 'KOSDAQ', source: 'https://new.real.download.dws.co.kr/common/master/kosdaq_code.mst.zip', phase: 'ready', observedAt: attemptAt, lastSuccessAt: successAt, error: null, sha256: validSha, count: 1 },
    ],
  };

  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.route('**/api/data/master', route => route.fulfill({ json: fullMaster }));
  await page.route('**/api/data/sync*', route => route.fulfill({ json: syncInventory({ latest: syncRun({ runId: syncId }), runs: [syncRun({ runId: syncId })] }) }));
  await page.route('**/api/data/daily', route => route.fulfill({ json: { runs: [r1] } }));
  await page.route('**/api/data/daily/*', route => route.fulfill({ json: { run: r1, bars: thirtyBars } }));

  await page.goto('/data');
  await waitForDataPageSettled(page);

  // Fix 8: 도움말 Tier 1 / Tier 2 설명이 server/market-sync.ts 실제 코드와 일치
  await page.getByRole('button', { name: '사용방법 도움말', exact: true }).click();
  const help = page.getByRole('region', { name: '데이터 상태 사용방법 도움말' });
  await help.getByRole('tab', { name: '데이터 출처·주가 정책·동기화 티어 사전' }).click();
  await expect(help).toContainText('069500');
  await expect(help).toContainText('229200');
  await expect(help).toContainText('이월 종목');
  await expect(help).toContainText('최근 장전 후보');
  await expect(help).toContainText('tier1Truncated');
  await expect(help).toContainText('기본 시드');
  await help.getByRole('button', { name: '닫기', exact: true }).click();

  // Fix 9-1: HUD 카드 4 구독 종목 코드 표기
  await expect(page.getByTestId('hud-realtime-code')).toHaveText('구독 종목: 005930');

  // Fix 9-2: 커버리지 칩 마스터 미등록 / 거래정지 / 정리매매 구분 표기
  const cov = page.getByTestId('hub-card-coverage');
  await expect(cov.locator('.data-cov-chip', { hasText: '111111' })).toContainText('거래정지');
  await expect(cov.locator('.data-cov-chip', { hasText: '222222' })).toContainText('정리매매');
  await expect(cov.locator('.data-cov-chip', { hasText: '999999' })).toContainText('마스터 미등록');

  // Fix 9-3: OHLCV 2페이지 이동 후 새로고침(revision 증가) 시 1페이지로 초기화
  const detail = page.getByRole('region', { name: '일봉 수집 상세' });
  await detail.getByText('저장 거래일 펼치기').click();
  const nav = detail.getByRole('navigation', { name: '저장 거래일 페이지 이동' });
  await nav.getByRole('button', { name: '다음 페이지' }).click();
  await expect(nav).toContainText('2 / 2');
  await page.getByRole('button', { name: '저장 상태 새로고침', exact: true }).click();
  await expect(nav).toContainText('1 / 2');

  // Fix 7: 프라이빗 syncRunId 추적 + 검색 + 필터 설정 후 상단 바로가기 해시 이동 -> reload / goBack 모두 보존
  await page.getByText('최근 동기화 이력 (1건)').click();
  await page.getByTestId('sync-runs-list').getByRole('button', { name: '수집 일봉 1건 보기' }).click();
  await expect(page.getByTestId('sync-trace-banner')).toContainText(syncId);
  const searchInput = page.getByRole('searchbox', { name: '일봉 수집 기록 검색' });
  await searchInput.fill('삼성');
  await page.getByRole('combobox', { name: '주가 정책 필터' }).selectOption('raw');

  await page.getByRole('link', { name: '진단 허브', exact: true }).click();
  await expect(page).toHaveURL(/#inventory-hub$/);
  await expect(page.getByTestId('data-diagnostic-hub')).toBeFocused();
  await expect(searchInput).toHaveValue('삼성');
  await expect(page.getByRole('combobox', { name: '주가 정책 필터' })).toHaveValue('raw');
  await expect(page.getByTestId('sync-trace-banner')).toContainText(syncId);

  await page.reload();
  await expect(searchInput).toHaveValue('삼성');
  await expect(page.getByRole('combobox', { name: '주가 정책 필터' })).toHaveValue('raw');
  await expect(page.getByTestId('sync-trace-banner')).toContainText(syncId);

  await page.goBack();
  await expect(searchInput).toHaveValue('삼성');
  await expect(page.getByTestId('sync-trace-banner')).toContainText(syncId);
});
