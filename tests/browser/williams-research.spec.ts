import { expect, test, type Page } from '@playwright/test';
import { snapshot } from '../snapshot';
import { addDays, type DailyRun, type StoredBar } from '../../shared/market-data';

const RUN_ID = 'b3d5c8a1-4f72-4c1a-9e52-81d3f4a6b701';
const COLLECTED_RUN_ID = 'c4e6d9b2-5a83-4d2b-8f63-92e4a5b7c812';
const FAILED_RUN_ID = 'd5f7e0c3-6b94-4e3c-9a74-03f5b6c8d923';
const SHORT_RUN_ID = 'e6a8f1d4-7c05-4f4d-ab85-14a6c7d9e034';
const SAMSUNG_RUN_ID = 'f7b9a2e5-8d16-4a5e-bc96-25b7d8eaf145';
const FLAT_RUN_ID = 'a1c2d3e4-9f01-4b2c-8d3e-4f5a6b7c8d90';

/** 테스트용 결정론적 일봉 데이터셋 생성기 (기본 `2025-05-15` ~ `2026-12-03`, SMA 120 완전 워밍업 포괄). */
function buildKodexFixture(
  runId = RUN_ID,
  opts: {
    code?: string;
    from?: string;
    to?: string;
    flat?: boolean;
    qualityState?: DailyRun['quality']['state'];
    missingDates?: string[];
  } = {},
): { run: DailyRun; bars: StoredBar[] } {
  const code = opts.code ?? '069500';
  const from = opts.from ?? '20250515';
  const to = opts.to ?? '20261203';
  const bars: StoredBar[] = [];
  let cursor = from;
  let price = 34_500;
  let idx = 0;

  while (cursor <= to) {
    const [y, m, d] = [
      Number(cursor.slice(0, 4)),
      Number(cursor.slice(4, 6)),
      Number(cursor.slice(6, 8)),
    ];
    const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
    if (dow !== 0 && dow !== 6) {
      if (opts.flat) {
        bars.push({
          date: cursor,
          code,
          adjustment: 'adjusted',
          source: 'kis-rest',
          collectedAt: '2026-12-05T07:00:00.000Z',
          open: 35_000,
          high: 35_000,
          low: 35_000,
          close: 35_000,
          volume: 1_000_000,
        });
      } else {
        const drift = Math.sin(idx * 0.27) * 380 + (idx % 4 === 0 ? 290 : -70) + 35;
        const open = Math.round(price / 5) * 5;
        const close = Math.max(10_000, Math.round((open + drift) / 5) * 5);
        const high = Math.max(open, close) + 195 + (idx % 3) * 85;
        const low = Math.min(open, close) - (115 + (idx % 2) * 55);
        bars.push({
          date: cursor,
          code,
          adjustment: 'adjusted',
          source: 'kis-rest',
          collectedAt: '2026-12-05T07:00:00.000Z',
          open,
          high,
          low,
          close,
          volume: 4_200_000 + (idx % 6) * 350_000,
        });
        price = close + 20;
      }
      idx += 1;
    }
    cursor = addDays(cursor, 1);
  }

  const qualityState = opts.qualityState ?? 'unverified';
  const run: DailyRun = {
    id: runId,
    code,
    from,
    to,
    adjustment: 'adjusted',
    triggerSource: 'manual',
    source: 'kis-rest',
    exchange: 'KRX',
    endpoint: '/uapi/domestic-stock/v1/quotations/inquire-daily-itemchartprice',
    startedAt: '2026-12-05T06:59:00.000Z',
    captureDate: '20261205',
    nextDate: null,
    coverageComplete: true,
    status: {
      environment: 'kis-paper',
      source: 'kis-rest',
      phase: qualityState === 'passed' ? 'ready' : 'partial',
      complete: qualityState === 'passed',
      observedAt: '2026-12-05T07:00:00.000Z',
      lastSuccessAt: '2026-12-05T07:00:00.000Z',
      staleAfterMs: 86_400_000,
      pages: 7,
      error: null,
    },
    quality: {
      state: qualityState,
      missingDates: opts.missingDates ?? [],
      unexpectedDates: [],
      candidateMissingDates: [],
      duplicates: 0,
      emptyWindows: [],
    },
  };

  return { run, bars };
}

async function setupCommonRoutes(
  page: Page,
  options: {
    getRuns: () => DailyRun[];
    getDetail: (id: string) => { run: DailyRun; bars: StoredBar[] } | null;
  },
) {
  const state = snapshot();
  state.status.observedAt = '2026-12-05T08:00:00.000Z';
  state.status.lastSuccessAt = '2026-12-05T08:00:00.000Z';

  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.route('**/api/backtest/experiments', route =>
    route.fulfill({ json: { experiments: [] } }),
  );
  await page.route('**/api/data/master', route =>
    route.fulfill({
      json: {
        instruments: [
          {
            code: '069500',
            isin: 'KR7069500007',
            name: 'KODEX 200',
            exchange: 'KOSPI',
            kind: 'etf',
            group: 'EF',
          },
          {
            code: '005930',
            isin: 'KR7005930003',
            name: '삼성전자',
            exchange: 'KOSPI',
            kind: 'stock',
            group: 'ST',
          },
        ],
        removed: [],
        sources: [],
      },
    }),
  );
  await page.route('**/api/data/daily', route => {
    if (route.request().method() === 'GET') {
      return route.fulfill({ json: { runs: options.getRuns() } });
    }
    return route.fallback();
  });
  await page.route('**/api/data/daily/*', route => {
    const id = new URL(route.request().url()).pathname.split('/').pop() ?? '';
    const detail = options.getDetail(id);
    if (!detail) {
      return route.fulfill({ status: 404, json: { error: '수집 ID를 찾지 못했습니다.' } });
    }
    return route.fulfill({ json: detail });
  });
}

test('사이드바·백테스트 헤더 네비게이션과 저장 일봉 자동 로드, 7대 섹션, 즉시 재계산, 데스크톱·모바일 오버플로 0px 검증', async ({
  page,
}) => {
  const fixture = buildKodexFixture(RUN_ID, { qualityState: 'passed' });
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', msg => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', err => pageErrors.push(err.message));

  let postCount = 0;
  let detailGetCount = 0;
  page.on('request', req => {
    const pathname = new URL(req.url()).pathname;
    if (req.method() === 'POST') postCount += 1;
    if (req.method() === 'GET' && pathname.startsWith('/api/data/daily/')) detailGetCount += 1;
  });

  await setupCommonRoutes(page, {
    getRuns: () => [fixture.run],
    getDetail: id => (id === fixture.run.id ? fixture : null),
  });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/backtest');
  const nav = page.getByRole('navigation', { name: '주 메뉴' });
  const navBacktest = nav.getByRole('link', { name: '백테스트', exact: true });
  const navWilliams = nav.getByRole('link', { name: '윌리엄스 돌파 리서치', exact: true });
  await expect(navBacktest).toHaveClass(/\bactive\b/);
  await expect(navWilliams).not.toHaveClass(/\bactive\b/);

  await page
    .locator('.title-actions')
    .getByRole('link', { name: '윌리엄스 돌파 리서치', exact: true })
    .click();
  await expect(page).toHaveURL(/\/backtest\/williams$/);
  await expect(navWilliams).toHaveClass(/\bactive\b/);
  await expect(navBacktest).not.toHaveClass(/\bactive\b/);
  await expect(page.getByRole('heading', { level: 1, name: '윌리엄스 돌파 리서치.' })).toBeVisible();
  await expect(page.locator('.title-actions a.design-shortcut')).toHaveAttribute(
    'href',
    '/design?screen=backtest',
  );

  await expect(page.getByLabel('저장된 수집 데이터 선택')).toHaveValue(fixture.run.id);
  const verdict = page.getByRole('status', { name: '수익성 종합 판정' });
  await expect(verdict).toBeVisible();
  await expect(verdict).toContainText('평가 거래일');
  await expect(verdict).toContainText('30조합 120봉 기준 충분');
  await expect(verdict).toContainText('달력 검증 통과 (passed)');

  await expect(page.getByRole('article', { name: /① KODEX 200 단순 보유/ })).toBeVisible();
  await expect(page.getByRole('article', { name: /순수 윌리엄스 원형/ })).toBeVisible();
  await expect(page.getByRole('article', { name: /노이즈·추세 개량형/ })).toBeVisible();
  await expect(page.getByRole('article', { name: /변동성 패리티 풀스택/ })).toBeVisible();

  await expect(
    page.getByRole('img', { name: /4자 전략 누적 자산곡선 및 낙폭 비교 차트/ }),
  ).toBeVisible();
  await expect(page.getByRole('table', { name: '월별 4자 전략 수익률 분해 표' })).toContainText(
    '2026-01',
  );
  await expect(page.getByRole('table', { name: '월별 4자 전략 수익률 분해 표' })).toContainText(
    '2026-11',
  );

  const heatmap = page.getByRole('table', { name: 'K 곱하기 추세 이평 30개 조합 민감도 히트맵' });
  await expect(heatmap.locator('tbody td.wr-heat-cell')).toHaveCount(30);
  await expect(heatmap.locator('.wr-col-warn')).toHaveCount(0);

  const tablist = page.getByRole('tablist', { name: '체결 로그 전략 선택' });
  const tabs = tablist.getByRole('tab');
  await expect(tabs).toHaveCount(3);
  await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true');
  await tabs.nth(1).focus();
  await page.keyboard.press('ArrowRight');
  await expect(tabs.nth(2)).toBeFocused();
  await expect(tabs.nth(2)).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('ArrowLeft');
  await expect(tabs.nth(1)).toBeFocused();

  const initialDetailGets = detailGetCount;
  const rawCard = page.getByRole('article', { name: /순수 윌리엄스 원형/ });
  const beforeReturnText = await rawCard.locator('.wr-strat-return').innerText();

  await page.getByRole('button', { name: '악천후 스트레스 (수수료 2 + 슬리피지 15 bps)' }).click();
  await expect(page.getByLabel('편도 슬리피지 (bps)')).toHaveValue('15');
  const afterReturnText = await rawCard.locator('.wr-strat-return').innerText();
  expect(afterReturnText).not.toBe(beforeReturnText);

  await page.getByLabel('보유 거래일 (일)').fill('2');
  expect(detailGetCount).toBe(initialDetailGets);
  expect(postCount).toBe(0);

  expect(
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
  ).toBe(true);

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(verdict).toBeVisible();
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
  ).toBe(true);

  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});

test('저장 일봉이 없을 때 원클릭 KIS 수정주가 수집이 완료되면 상세 GET을 중복 없이 정확히 1회만 호출한다', async ({
  page,
}) => {
  const collected = buildKodexFixture(COLLECTED_RUN_ID);
  let storedRuns: DailyRun[] = [];
  let stepCalls = 0;
  let detailGetCalls = 0;
  let shouldFailStart = true;

  page.on('request', req => {
    if (
      req.method() === 'GET' &&
      new URL(req.url()).pathname === `/api/data/daily/${COLLECTED_RUN_ID}`
    ) {
      detailGetCalls += 1;
    }
  });

  await setupCommonRoutes(page, {
    getRuns: () => storedRuns,
    getDetail: id => (id === collected.run.id ? collected : null),
  });

  await page.route('**/api/data/daily', async route => {
    if (route.request().method() === 'GET') {
      return route.fulfill({ json: { runs: storedRuns } });
    }
    const body = route.request().postDataJSON() as {
      id: string;
      code: string;
      from: string;
      to: string;
      adjustment: 'adjusted' | 'raw';
    };
    expect(route.request().headers()['x-workbench']).toBe('local');
    expect(body.code).toBe('069500');
    expect(body.adjustment).toBe('adjusted');
    // SMA 120 완전 충족용 210일 선행 워밍업 시작일(20250605) 요청 확인
    expect(body.from).toBe('20250605');

    if (shouldFailStart) {
      return route.fulfill({
        status: 400,
        json: { error: 'KIS 모의 토큰 인증을 확인할 수 없습니다.' },
      });
    }

    const initialRun: DailyRun = {
      ...collected.run,
      id: collected.run.id,
      from: body.from,
      to: body.to,
      nextDate: body.from,
      coverageComplete: false,
    };
    return route.fulfill({ json: { run: initialRun } });
  });

  await page.route('**/api/data/daily/step', async route => {
    stepCalls += 1;
    const done = stepCalls >= 2;
    const nextRun: DailyRun = {
      ...collected.run,
      nextDate: done ? null : '20260601',
      coverageComplete: done,
    };
    if (done) {
      storedRuns = [nextRun];
    }
    return route.fulfill({ json: { run: nextRun } });
  });

  await page.goto('/backtest/williams');
  await expect(page.getByRole('heading', { name: /069500 \(KODEX 200\) 분석 대기 중/ })).toBeVisible();

  const collectBtn = page.getByRole('button', {
    name: 'KIS 수정주가 일봉 원클릭 수집 및 리서치 실행',
  });
  await collectBtn.click();
  const alertBox = page.locator('.wr-alert-box');
  await expect(alertBox).toContainText('KIS 모의 토큰 인증을 확인할 수 없습니다.');
  await expect(alertBox.locator('code')).toHaveText('npm run dev');
  await expect(
    alertBox.getByRole('link', { name: /연결·설정 화면에서 KIS 상태 확인/ }),
  ).toHaveAttribute('href', '/settings');

  shouldFailStart = false;
  await collectBtn.click();
  await expect(page.getByRole('status', { name: '수익성 종합 판정' })).toBeVisible();
  expect(stepCalls).toBe(2);
  await expect(page.getByLabel('저장된 수집 데이터 선택')).toHaveValue(collected.run.id);
  // 잠시 대기해도 useEffect 중복 호출 없이 상세 GET이 정확히 1회여야 함
  await page.waitForTimeout(100);
  expect(detailGetCalls).toBe(1);
});

test('기기 시계 왜곡(2030년)에서도 서버 관측 시각으로 수집 종료일을 클램프하며 수집 중단 버튼과 모바일 메뉴 이동이 정상 동작한다', async ({
  page,
}) => {
  const skewedEpoch = Date.UTC(2030, 5, 15, 3, 0, 0);
  await page.clock.install({ time: skewedEpoch });

  const collected = buildKodexFixture(COLLECTED_RUN_ID);
  const state = snapshot();
  state.status.observedAt = '2026-12-02T01:00:00.000Z';
  state.status.lastSuccessAt = '2026-12-02T01:00:00.000Z';

  let postedWindow: { from: string; to: string } | null = null;
  let releaseStep!: () => void;
  const stepGate = new Promise<void>(resolve => {
    releaseStep = resolve;
  });

  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.route('**/api/backtest/experiments', route =>
    route.fulfill({ json: { experiments: [] } }),
  );
  await page.route('**/api/data/master', route =>
    route.fulfill({ json: { instruments: [], removed: [], sources: [] } }),
  );
  await page.route('**/api/data/daily', async route => {
    if (route.request().method() === 'GET') {
      return route.fulfill({ json: { runs: [] } });
    }
    const body = route.request().postDataJSON() as { from: string; to: string };
    postedWindow = { from: body.from, to: body.to };
    return route.fulfill({
      json: {
        run: {
          ...collected.run,
          from: body.from,
          to: body.to,
          nextDate: body.from,
          coverageComplete: false,
        },
      },
    });
  });
  await page.route('**/api/data/daily/step', async route => {
    await stepGate;
    await route.fulfill({ json: { run: collected.run } }).catch(() => {});
  });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/backtest');
  await page.getByRole('button', { name: '메뉴 열기' }).click();
  await page
    .getByRole('navigation', { name: '주 메뉴' })
    .getByRole('link', { name: '윌리엄스 돌파 리서치', exact: true })
    .click();
  await expect(page).toHaveURL(/\/backtest\/williams$/);

  await expect(page.getByLabel('종목코드 (6자리)')).toHaveValue('069500');
  await expect(page.getByLabel('평가 시작일')).toHaveValue('2026-01-01');
  await expect(page.getByLabel('평가 종료일')).toHaveValue('2026-11-30');

  await page
    .getByRole('button', { name: 'KIS 수정주가 일봉 원클릭 수집 및 리서치 실행' })
    .click();

  const stopBtn = page.getByRole('button', { name: '수집 중단' });
  await expect(stopBtn).toBeVisible();
  expect(postedWindow).toEqual({ from: '20250605', to: '20261201' });

  await stopBtn.click();
  releaseStep();
  await expect(page.locator('.wr-progress-box')).toContainText('중단했습니다');

  await page.locator('.title-actions').getByRole('link', { name: '일반 백테스트' }).click();
  await expect(page).toHaveURL(/\/backtest$/);
});

test('failed 런 자동선택 제외, 단기 런 SMA 120 워밍업 경고, 빈 선택 보존, 종목 전환 404 시 이전 리포트 비노출, 0거래 중립 표시를 검증한다', async ({
  page,
}) => {
  // 069500용: failed 런(자동선택 제외 대상), 단기 런(워밍업 86봉 < 120), 0거래 보합 런
  const failedWide = buildKodexFixture(FAILED_RUN_ID, {
    from: '20250401',
    to: '20261203',
    qualityState: 'failed',
    missingDates: ['20260305', '20260306'],
  });
  const shortWarmup = buildKodexFixture(SHORT_RUN_ID, {
    from: '20250901',
    to: '20261203',
    qualityState: 'unverified',
  });
  const flatZeroTrades = buildKodexFixture(FLAT_RUN_ID, {
    from: '20250515',
    to: '20261203',
    flat: true,
    qualityState: 'passed',
  });
  // 005930(삼성전자)용: 목록에는 있으나 상세 조회가 404 실패하는 런
  const samsungBrokenRun = buildKodexFixture(SAMSUNG_RUN_ID, {
    code: '005930',
    from: '20250515',
    to: '20261203',
    qualityState: 'passed',
  }).run;

  const detailMap = new Map([
    [failedWide.run.id, failedWide],
    [shortWarmup.run.id, shortWarmup],
    [flatZeroTrades.run.id, flatZeroTrades],
  ]);

  let currentRuns: DailyRun[] = [failedWide.run, shortWarmup.run, samsungBrokenRun];

  await setupCommonRoutes(page, {
    getRuns: () => currentRuns,
    getDetail: id => detailMap.get(id) ?? null,
  });

  // 1) failed 런과 워밍업 미달 런만 있을 때 자동 선택하지 않고 대기 상태 표시
  await page.goto('/backtest/williams');
  const select = page.getByLabel('저장된 수집 데이터 선택');
  await expect(select).toHaveValue('');
  await expect(page.getByRole('status', { name: '수익성 종합 판정' })).toHaveCount(0);

  // 2) 단기 워밍업 런 수동 선택 -> 상단 배너 워밍업 미달 경고 + 히트맵 SMA 120 열 초반 대기 배지 표시
  await select.selectOption(SHORT_RUN_ID);
  const verdict = page.getByRole('status', { name: '수익성 종합 판정' });
  await expect(verdict).toContainText('히트맵 120봉 기준 미달');
  const heatmap = page.getByRole('table', { name: 'K 곱하기 추세 이평 30개 조합 민감도 히트맵' });
  await expect(heatmap.locator('.wr-col-warn')).toContainText('거래일 워밍업 대기');

  // 3) failed 런 수동 선택 -> 달력 검증 실패 경고 칩 노출
  await select.selectOption(FAILED_RUN_ID);
  await expect(verdict).toContainText('경고: 달력 검증 실패 (failed · 누락 2일 주의)');

  // 4) 드롭다운 빈 옵션("") 명시 선택 시 자동 재선택 없이 해제 유지 및 리포트 즉시 숨김
  currentRuns = [flatZeroTrades.run, failedWide.run, shortWarmup.run, samsungBrokenRun];
  await page.getByRole('button', { name: '저장 목록 새로고침' }).click();
  await select.selectOption(FLAT_RUN_ID);
  await expect(verdict).toContainText('체결 없음 · 보합 (0.00%)');
  await expect(heatmap.locator('td.wr-heat-cell.cell-neutral')).toHaveCount(30);
  await expect(heatmap.locator('td.wr-heat-cell.cell-negative')).toHaveCount(0);

  await select.selectOption('');
  await expect(select).toHaveValue('');
  await expect(page.getByRole('status', { name: '수익성 종합 판정' })).toHaveCount(0);
  await expect(page.getByText('수집 데이터 선택이 해제되었습니다')).toBeVisible();

  // 다시 069500 런 로드 후 미완성 코드('00593') 및 상세 404 종목('005930')으로 변경 시 이전 리포트/타 종목명 오표시 0건 검증
  await select.selectOption(SHORT_RUN_ID);
  await expect(page.getByRole('article', { name: /① KODEX 200 단순 보유/ })).toBeVisible();

  const codeInput = page.getByLabel('종목코드 (6자리)');
  await codeInput.fill('00593');
  await expect(page.getByRole('status', { name: '수익성 종합 판정' })).toHaveCount(0);
  await expect(page.getByRole('article', { name: /단순 보유/ })).toHaveCount(0);

  await codeInput.fill('005930');
  await expect(page.locator('.wr-alert-box')).toContainText('선택한 수집 기록의 일봉 데이터를 불러오지 못했습니다.');
  await expect(page.getByRole('status', { name: '수익성 종합 판정' })).toHaveCount(0);
  await expect(page.getByRole('article', { name: /삼성전자 단순 보유/ })).toHaveCount(0);
  await expect(page.getByRole('article', { name: /KODEX 200 단순 보유/ })).toHaveCount(0);
});
