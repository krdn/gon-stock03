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
  await expect(page.locator('.title-actions a.design-shortcut')).toHaveCount(0);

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

test('장전 사전정보 조건부 알파 실험실 모드 전환, 3종 일봉+FRED 원클릭 묶음 수집, 6단계 Ablation, 베이스라인·레버리지 스위칭 및 모바일 390px 무오버플로를 검증한다', async ({
  page,
}) => {
  const LEV_RUN_ID = '12263000-1111-4222-8333-444455556666';
  const FX_RUN_ID = '26124000-1111-4222-8333-444455557777';

  const baseFixture = buildKodexFixture(RUN_ID, { code: '069500', qualityState: 'passed' });
  const levFixture = buildKodexFixture(LEV_RUN_ID, { code: '122630', qualityState: 'passed' });
  const fxFixture = buildKodexFixture(FX_RUN_ID, { code: '261240', qualityState: 'passed' });

  // 적극 공격(>= +1.5)과 위험 차단(<= -1.5)이 모두 발생하도록 결정론적 매크로 시계열 구성
  const spxObs = baseFixture.bars.map((b, idx) => ({
    date: b.date,
    value: Number((5800 + idx * 4.2 + Math.sin(idx * 0.25) * 65).toFixed(2)),
  }));
  const ndxObs = baseFixture.bars.map((b, idx) => ({
    date: b.date,
    value: Number((18900 + idx * 14 + Math.sin(idx * 0.25) * 230).toFixed(2)),
  }));
  const vixObs = baseFixture.bars.map((b, idx) => ({
    date: b.date,
    value: idx % 13 === 0 ? 27.4 : 15.6,
  }));
  const dgsObs = baseFixture.bars.map((b, idx) => ({
    date: b.date,
    value: Number((4.15 + (idx % 17 === 0 ? 0.11 : 0)).toFixed(2)),
  }));

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', msg => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', err => pageErrors.push(err.message));

  let storedRuns: DailyRun[] = [];
  const startedCodes: string[] = [];
  let macroGetCalls = 0;

  const detailById = new Map([
    [baseFixture.run.id, baseFixture],
    [levFixture.run.id, levFixture],
    [fxFixture.run.id, fxFixture],
  ]);
  const fixtureByCode = new Map([
    ['069500', baseFixture],
    ['122630', levFixture],
    ['261240', fxFixture],
  ]);
  const pendingByRunId = new Map<string, DailyRun>();

  await setupCommonRoutes(page, {
    getRuns: () => storedRuns,
    getDetail: id => detailById.get(id) ?? null,
  });

  await page.route('**/api/data/daily', async route => {
    if (route.request().method() === 'GET') {
      return route.fulfill({ json: { runs: storedRuns } });
    }
    const body = route.request().postDataJSON() as {
      code: string;
      from: string;
      to: string;
      adjustment: 'adjusted' | 'raw';
    };
    startedCodes.push(body.code);
    const matched = fixtureByCode.get(body.code)!;
    const initialRun: DailyRun = {
      ...matched.run,
      from: body.from,
      to: body.to,
      nextDate: body.from,
      coverageComplete: false,
    };
    pendingByRunId.set(initialRun.id, matched.run);
    return route.fulfill({ json: { run: initialRun } });
  });

  await page.route('**/api/data/daily/step', async route => {
    const { id } = route.request().postDataJSON() as { id: string };
    const completed = pendingByRunId.get(id)!;
    storedRuns = [...storedRuns.filter(r => r.id !== completed.id), completed];
    return route.fulfill({ json: { run: completed } });
  });

  await page.route('**/api/data/macro-series*', async route => {
    macroGetCalls += 1;
    const url = new URL(route.request().url());
    const from = url.searchParams.get('from') ?? '20250515';
    const to = url.searchParams.get('to') ?? '20261205';
    return route.fulfill({
      json: {
        from,
        to,
        requestedAt: '2026-12-05T08:00:00.000Z',
        series: {
          SP500: {
            id: 'SP500',
            name: '미국 S&P 500 지수',
            ok: true,
            observations: spxObs,
            fetchedAt: '2026-12-05T08:00:00.000Z',
          },
          NASDAQCOM: {
            id: 'NASDAQCOM',
            name: '미국 나스닥 종합지수',
            ok: true,
            observations: ndxObs,
            fetchedAt: '2026-12-05T08:00:00.000Z',
          },
          VIXCLS: {
            id: 'VIXCLS',
            name: 'CBOE VIX 변동성 지수',
            ok: true,
            observations: vixObs,
            fetchedAt: '2026-12-05T08:00:00.000Z',
          },
          DGS10: {
            id: 'DGS10',
            name: '미국 10년 국채 금리 (연준 H.15)',
            ok: true,
            observations: dgsObs,
            fetchedAt: '2026-12-05T08:00:00.000Z',
          },
        },
      },
    });
  });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/backtest/williams');

  // 1) 상단 리서치 실험 모드 탭 키보드 전환 및 양쪽 탭 aria-controls / tabpanel DOM 정합성 검증
  const modeTablist = page.getByRole('tablist', { name: '리서치 실험 모드 선택' });
  const basicTab = modeTablist.getByRole('tab', { name: /① 기본 무조건 돌파 분석/ });
  const exAnteTab = modeTablist.getByRole('tab', { name: /② 장전 사전정보 조건부 알파 실험실/ });
  const assertAllModeTabAriaControlsValid = async (
    expectedActiveId: 'basic' | 'exante' | 'forward-paper',
  ) => {
    // setSearchParams(React Router v7)는 비동기 transition으로 커밋되므로
    // DOM 스냅샷(evaluate) 직전에 대상 탭의 aria-selected 반영을 먼저 대기한다.
    await expect(modeTablist.locator(`#wr-mode-tab-${expectedActiveId}`)).toHaveAttribute(
      'aria-selected',
      'true',
    );
    const controlsCheck = await modeTablist.evaluate(tablistEl => {
      const tabEls = Array.from(tablistEl.querySelectorAll<HTMLElement>('[role="tab"]'));
      return tabEls.map(tabEl => {
        const controlsId = tabEl.getAttribute('aria-controls');
        const target = controlsId ? document.getElementById(controlsId) : null;
        return {
          tabId: tabEl.id,
          selected: tabEl.getAttribute('aria-selected'),
          controlsId,
          targetExists: target !== null,
          targetRole: target?.getAttribute('role') ?? null,
          targetLabelledBy: target?.getAttribute('aria-labelledby') ?? null,
          targetHidden: target?.hidden ?? null,
          targetDisplay: target ? window.getComputedStyle(target).display : null,
        };
      });
    });

    expect(controlsCheck).toHaveLength(3);
    for (const item of controlsCheck) {
      expect(item.controlsId).toBeTruthy();
      expect(item.targetExists).toBe(true);
      expect(item.targetRole).toBe('tabpanel');
      expect(item.targetLabelledBy).toBe(item.tabId);
      const isExpectedActive = item.tabId === `wr-mode-tab-${expectedActiveId}`;
      expect(item.selected).toBe(isExpectedActive ? 'true' : 'false');
      expect(item.targetHidden).toBe(!isExpectedActive);
      if (isExpectedActive) {
        expect(item.targetDisplay).not.toBe('none');
      } else {
        expect(item.targetDisplay).toBe('none');
      }
    }
  };

  await expect(basicTab).toHaveAttribute('aria-selected', 'true');
  await expect(basicTab).toHaveAttribute('aria-controls', 'wr-mode-tabpanel-basic');
  await expect(exAnteTab).toHaveAttribute('aria-controls', 'wr-mode-tabpanel-exante');
  await expect(page.locator('#wr-mode-tabpanel-basic')).toHaveAttribute('role', 'tabpanel');
  await expect(page.locator('#wr-mode-tabpanel-exante')).toHaveAttribute('role', 'tabpanel');
  await expect(page.locator('#wr-mode-tabpanel-exante')).toBeHidden();
  await assertAllModeTabAriaControlsValid('basic');

  await basicTab.focus();
  await page.keyboard.press('ArrowRight');
  await expect(exAnteTab).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('#wr-mode-tabpanel-exante')).toHaveAttribute('role', 'tabpanel');
  await expect(page.locator('#wr-mode-tabpanel-exante')).toHaveAttribute(
    'aria-labelledby',
    'wr-mode-tab-exante',
  );
  await expect(page.locator('#wr-mode-tabpanel-basic')).toBeHidden();
  await assertAllModeTabAriaControlsValid('exante');

  // 2) 원클릭 묶음 수집 실행 -> 069500, 122630, 261240 순차 수집 + FRED 매크로 브리지 조회
  const bundleBtn = page.getByRole('button', {
    name: '장전 조건부 3종 일봉 + FRED 매크로 원클릭 묶음 수집',
  });
  await bundleBtn.click();

  const exVerdict = page.getByRole('status', { name: '장전 조건부 알파 종합 판정' });
  await expect(exVerdict).toBeVisible();
  await expect(exVerdict).toContainText('Point-in-Time 시차 무결 (usDate < T · DGS10 H.15 T-2 보정)');
  expect(startedCodes).toEqual(['069500', '122630', '261240']);
  expect(macroGetCalls).toBeGreaterThanOrEqual(1);

  const statusStrip = page.getByLabel('조건부 실험실 데이터 연결 현황');
  await expect(statusStrip).toContainText('4 / 4 정상');
  await expect(statusStrip).toContainText('122630');
  await expect(statusStrip).toContainText('261240');

  // 3) 6단계 Ablation 테이블·차트·버킷 단조성·하위 기간 안정성·신선도 감사 표 확인
  const ablationTable = page.getByRole('table', {
    name: '6단계 장전 조건부 Ablation 상세 비교표',
  });
  await expect(ablationTable.locator('tbody tr')).toHaveCount(6);
  await expect(
    page.getByRole('img', {
      name: /6단계 장전 조건부 Ablation 누적 자산곡선 및 낙폭 비교 차트/,
    }),
  ).toBeVisible();
  await expect(
    page.getByRole('table', { name: '4단계 장전 레짐 버킷 사후 단조성 검증표' }).locator('tbody tr'),
  ).toHaveCount(4);
  await expect(
    page.getByRole('table', { name: '전반기와 후반기 하위 기간 안정성 비교표' }).locator('tbody tr'),
  ).toHaveCount(6);
  await expect(
    page.getByRole('table', { name: '외부 사전정보 시차 및 신선도 감사 표' }).locator('tbody tr'),
  ).toHaveCount(5);

  // 4) 무통신 즉시 재계산 검증: Baseline A -> Baseline B 전환 및 레버리지 스위칭 토글
  let postAfterReady = 0;
  page.on('request', req => {
    if (req.method() === 'POST') postAfterReady += 1;
  });

  const baselineSelect = page.getByLabel('기준 베이스라인 전략 (전환 즉시 6단계 재계산)');
  const step0Card = page.getByRole('article', { name: '0. 무조건 Baseline' });
  const beforeBaseRet = await step0Card.locator('.wr-strat-return').innerText();

  // Baseline A -> Baseline B 전환 시 기준선 설명 즉시 반영 확인
  await baselineSelect.selectOption('baseline_b_raw');
  await expect(exVerdict).toContainText('Baseline B (K=0.5 · 순수 원형)');

  // Baseline B -> Baseline C (적응형 Noise 20 · SMA 20) 전환 시 무통신 수익률 즉시 재계산 확인
  await baselineSelect.selectOption('baseline_c_adaptive_sma20');
  await expect(exVerdict).toContainText('Baseline C (Noise 20 · SMA 20)');
  const afterBaseRet = await step0Card.locator('.wr-strat-return').innerText();
  expect(afterBaseRet).not.toBe(beforeBaseRet);

  // 다시 Baseline B로 복원 후 레버리지 스위칭 검증
  await baselineSelect.selectOption('baseline_b_raw');

  // Step 5 체결 로그에서 122630 레버리지 스위칭 확인 및 토글 해제 시 0회 전환 확인
  const stepLogTabs = page.getByRole('tablist', { name: '조건부 실험 단계별 체결 로그 선택' });
  await stepLogTabs.getByRole('tab', { name: /5\. 통합 \+ 레버리지 스위칭/ }).click();

  const levCheckbox = page.getByRole('checkbox', {
    name: 'Step 5 강세일 122630 레버리지 스위칭',
  });
  await expect(levCheckbox).toBeChecked();
  const step5Card = page.getByRole('article', { name: '5. 통합 + 레버리지 스위칭' });
  await levCheckbox.uncheck();
  await expect(step5Card).toContainText('0회 · 결측스킵 0회');
  await levCheckbox.check();
  expect(postAfterReady).toBe(0);

  // 5) 데스크톱 1440×900 및 모바일 390×844 가로 오버플로 0px + 기본 탭 복귀 무회귀 검증
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
  ).toBe(true);

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(exVerdict).toBeVisible();
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
  ).toBe(true);

  await basicTab.click();
  await expect(basicTab).toHaveAttribute('aria-selected', 'true');
  await assertAllModeTabAriaControlsValid('basic');
  await expect(page.getByRole('status', { name: '수익성 종합 판정' })).toBeVisible();
  await expect(
    page.getByRole('table', { name: 'K 곱하기 추세 이평 30개 조합 민감도 히트맵' }),
  ).toBeVisible();
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
  ).toBe(true);

  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});

test('R2 정합성: 매크로 지연 중 기본 탭 복귀 시 aria-busy 고착이 없고, 평가 기간 변경·보조 일봉 404 시 이전 창/런 데이터를 재사용하지 않는다', async ({
  page,
}) => {
  const LEV_RUN_1 = '12263011-1111-4222-8333-444455551111';
  const LEV_RUN_2_BROKEN = '12263022-1111-4222-8333-444455552222';

  const baseFixture = buildKodexFixture(RUN_ID, {
    code: '069500',
    from: '20250401',
    to: '20261203',
    qualityState: 'passed',
  });
  const levFixture1 = buildKodexFixture(LEV_RUN_1, {
    code: '122630',
    from: '20250515',
    to: '20261203',
    qualityState: 'passed',
  });
  const levBrokenRun = buildKodexFixture(LEV_RUN_2_BROKEN, {
    code: '122630',
    from: '20250401',
    to: '20261203',
    qualityState: 'passed',
  }).run;

  let currentRuns: DailyRun[] = [baseFixture.run, levFixture1.run];
  let holdMacro = false;
  let releaseMacro!: () => void;
  const macroGate = new Promise<void>(resolve => {
    releaseMacro = resolve;
  });

  await setupCommonRoutes(page, {
    getRuns: () => currentRuns,
    getDetail: id => {
      if (id === baseFixture.run.id) return baseFixture;
      if (id === levFixture1.run.id) return levFixture1;
      return null; // LEV_RUN_2_BROKEN은 404
    },
  });

  await page.route('**/api/data/macro-series*', async route => {
    if (holdMacro) {
      await macroGate;
    }
    const url = new URL(route.request().url());
    const from = url.searchParams.get('from') ?? '20250515';
    const to = url.searchParams.get('to') ?? '20261205';
    const obs = baseFixture.bars.map(b => ({ date: b.date, value: 6000 }));
    await route
      .fulfill({
        json: {
          from,
          to,
          requestedAt: '2026-12-05T08:00:00.000Z',
          series: {
            SP500: { id: 'SP500', name: 'S&P 500', ok: true, observations: obs, fetchedAt: '2026-12-05T08:00:00.000Z' },
            NASDAQCOM: { id: 'NASDAQCOM', name: 'NASDAQ', ok: true, observations: obs, fetchedAt: '2026-12-05T08:00:00.000Z' },
            VIXCLS: { id: 'VIXCLS', name: 'VIX', ok: true, observations: obs, fetchedAt: '2026-12-05T08:00:00.000Z' },
            DGS10: { id: 'DGS10', name: 'DGS10', ok: true, observations: obs, fetchedAt: '2026-12-05T08:00:00.000Z' },
          },
        },
      })
      .catch(() => {});
  });

  await page.goto('/backtest/williams');
  const modeTablist = page.getByRole('tablist', { name: '리서치 실험 모드 선택' });
  const basicTab = modeTablist.getByRole('tab', { name: /① 기본 무조건 돌파 분석/ });
  const exAnteTab = modeTablist.getByRole('tab', { name: /② 장전 사전정보 조건부 알파 실험실/ });

  // 1) 실험실 진입 시 매크로 4/4 및 122630 연결 확인
  await exAnteTab.click();
  const statusStrip = page.getByLabel('조건부 실험실 데이터 연결 현황');
  await expect(statusStrip).toContainText('4 / 4 정상');
  await expect(statusStrip).toContainText(`${levFixture1.bars.length}봉 연결`);

  // 2) 평가 시작일 변경 시 새 매크로 요청을 보류시키면 이전 창의 4/4가 즉시 비활성(0/4 · 조회 중...)되고,
  //    더 넓은 122630 런(LEV_RUN_2_BROKEN)이 404 실패할 때 이전 122630 상세가 미연결로 즉시 초기화됨
  holdMacro = true;
  currentRuns = [baseFixture.run, levBrokenRun];
  await page.getByRole('button', { name: '저장 목록 새로고침' }).click();
  await page.getByLabel('평가 시작일').fill('2025-12-01');

  await expect(statusStrip).toContainText('조회 중...');
  await expect(statusStrip).toContainText('미연결');
  await expect(page.locator('.wr-page')).toHaveAttribute('aria-busy', 'true');

  // 3) 매크로 응답이 지연 중인 상태에서 기본 탭으로 복귀하면 aria-busy가 즉시 false로 해제되어야 함
  await basicTab.click();
  await expect(page.locator('.wr-page')).toHaveAttribute('aria-busy', 'false');
  releaseMacro();
});
