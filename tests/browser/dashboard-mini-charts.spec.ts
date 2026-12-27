import fs from 'node:fs/promises';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { snapshot } from '../snapshot';

const CAPTURE_DIR = process.env.DASHBOARD_MINI_CAPTURE_DIR?.trim() || '';

async function maybeCapture(
  page: Page,
  filename: string,
  options?: { fullPage?: boolean; selector?: string },
) {
  if (!CAPTURE_DIR) return;
  await fs.mkdir(CAPTURE_DIR, { recursive: true });
  await page.evaluate(
    () =>
      new Promise<void>(resolve =>
        window.requestAnimationFrame(() => window.requestAnimationFrame(() => resolve())),
      ),
  );
  const outPath = path.join(CAPTURE_DIR, filename);
  if (options?.selector) {
    const target = page.locator(options.selector);
    await target.scrollIntoViewIfNeeded();
    await target.screenshot({ path: outPath });
    return;
  }
  await page.screenshot({ path: outPath, fullPage: options?.fullPage ?? true });
}

function buildRichStage2State() {
  const state = snapshot();
  const at = state.status.lastSuccessAt!;
  state.watchlist = ['005930', '000660', '069500', '035420', '036930', '009150', '102110'];
  state.orders = [
    {
      id: 'demo-buy-reserve-1',
      code: '035420',
      side: 'buy',
      qty: 5,
      price: 185000,
      status: 'pending',
      createdAt: at,
      source: 'manual',
      fee: 139,
      requestId: 'req-demo-reserve-1',
    },
  ];
  state.connection = {
    ...state.connection,
    configured: true,
    connected: true,
    balance: {
      cash: 6_450_000,
      settlementCash: 6_450_000,
      nextDayCash: 6_450_000,
      totalEquity: 10_320_000,
      positions: [
        { code: '005930', name: '삼성전자', qty: 30, average: 70200, price: 72800 },
        { code: '000660', name: 'SK하이닉스', qty: 5, average: 184000, price: 192500 },
        { code: '069500', name: 'KODEX 200', qty: 20, average: 35100, price: 36200 },
      ],
    },
    status: {
      ...state.connection.status,
      phase: 'ready',
      complete: true,
      observedAt: at,
      lastSuccessAt: at,
      pages: 1,
    },
  };
  state.paperRisk = {
    day: '20261227',
    baselineEquity: 10_180_000,
    baselineSource: 'verified_opening',
    unresolvedCount: 0,
    orders: {
      observedAt: at,
      rows: [],
    },
  };
  state.performanceSummary = {
    baselineEquity: 10_000_000,
    baselineDay: '2026-12-18',
    currentEquity: 10_320_000,
    totalPnlWon: 320_000,
    totalReturnPct: 3.2,
    twrReturnPct: 3.18,
    dailyPnlWon: 140_000,
    dailyReturnPct: 1.38,
    observedDays: 6,
    isCashFlowAdjusted: false,
  };
  return state;
}

const SAMPLE_KIS_PERFORMANCE = {
  mode: 'kis',
  range: 'all',
  observedAt: '2026-12-27T05:00:00.000Z',
  summary: {
    baselineEquity: 10_000_000,
    baselineDay: '2026-12-18',
    baselineOrigin: 'autopilot_daily_close',
    currentEquity: 10_320_000,
    totalPnlWon: 320_000,
    totalReturnPct: 3.2,
    twrReturnPct: 3.18,
    dailyPnlWon: 140_000,
    dailyReturnPct: 1.38,
    maxDrawdownPct: -1.85,
    maxDrawdownDay: '2026-12-23',
    observedDays: 6,
    positiveDays: 4,
    negativeDays: 1,
    flatDays: 1,
    partialDays: 0,
    matchedRealizedGrossPnlWon: 95_000,
    matchedRealizedNetPnlWon: 88_000,
    estimatedTotalCostWon: 7_000,
    unrealizedPnlWon: 142_500,
    unrealizedReturnPct: 3.82,
    combinedPnlWon: 230_500,
    closedTradesCount: 2,
    winCount: 2,
    lossCount: 0,
    flatCount: 0,
    winRatePct: 100,
    profitFactor: null,
    avgWinWon: 44_000,
    avgLossWon: null,
    unmatchedSellCount: 0,
    unmatchedSellQty: 0,
    unmatchedSellAmountWon: 0,
    isCashFlowAdjusted: false,
    notices: [],
  },
  series: [
    {
      day: '2026-12-18',
      completeness: 'complete',
      baselineEquity: 10_000_000,
      closingEquity: 10_000_000,
      dailyPnlWon: 0,
      dailyReturnPct: 0,
      cumulativePnlWon: 0,
      cumulativeReturnPct: 0,
      twrReturnPct: 0,
      drawdownPct: 0,
      ordersCount: 1,
      filledBuyCount: 1,
      filledSellCount: 0,
    },
    {
      day: '2026-12-21',
      completeness: 'complete',
      baselineEquity: 10_000_000,
      closingEquity: 10_140_000,
      dailyPnlWon: 140_000,
      dailyReturnPct: 1.4,
      cumulativePnlWon: 140_000,
      cumulativeReturnPct: 1.4,
      twrReturnPct: 1.4,
      drawdownPct: 0,
      ordersCount: 2,
      filledBuyCount: 2,
      filledSellCount: 0,
    },
    {
      day: '2026-12-22',
      completeness: 'complete',
      baselineEquity: 10_000_000,
      closingEquity: 10_210_000,
      dailyPnlWon: 70_000,
      dailyReturnPct: 0.69,
      cumulativePnlWon: 210_000,
      cumulativeReturnPct: 2.1,
      twrReturnPct: 2.1,
      drawdownPct: 0,
      ordersCount: 1,
      filledBuyCount: 1,
      filledSellCount: 0,
    },
    {
      day: '2026-12-23',
      completeness: 'complete',
      baselineEquity: 10_000_000,
      closingEquity: 10_021_000,
      dailyPnlWon: -189_000,
      dailyReturnPct: -1.85,
      cumulativePnlWon: 21_000,
      cumulativeReturnPct: 0.21,
      twrReturnPct: 0.21,
      drawdownPct: -1.85,
      ordersCount: 1,
      filledBuyCount: 0,
      filledSellCount: 1,
    },
    {
      day: '2026-12-24',
      completeness: 'complete',
      baselineEquity: 10_000_000,
      closingEquity: 10_180_000,
      dailyPnlWon: 159_000,
      dailyReturnPct: 1.59,
      cumulativePnlWon: 180_000,
      cumulativeReturnPct: 1.8,
      twrReturnPct: 1.8,
      drawdownPct: -0.29,
      ordersCount: 1,
      filledBuyCount: 1,
      filledSellCount: 0,
    },
    {
      day: '2026-12-27',
      completeness: 'intraday',
      baselineEquity: 10_000_000,
      closingEquity: 10_320_000,
      dailyPnlWon: 140_000,
      dailyReturnPct: 1.38,
      cumulativePnlWon: 320_000,
      cumulativeReturnPct: 3.2,
      twrReturnPct: 3.18,
      drawdownPct: 0,
      ordersCount: 0,
      filledBuyCount: 0,
      filledSellCount: 0,
    },
  ],
  roundTrips: [],
};

const SAMPLE_MASTER_DATA = {
  instruments: [
    {
      code: '036930',
      isin: 'KR7036930006',
      name: '주성엔지니어링',
      exchange: 'KOSDAQ',
      kind: 'stock',
      group: 'ST',
      sector: '기계·장비',
    },
    {
      code: '009150',
      isin: 'KR7009150004',
      name: '삼성전기',
      exchange: 'KOSPI',
      kind: 'stock',
      group: 'ST',
      sector: '전기·전자',
    },
    {
      code: '102110',
      isin: 'KR7102110004',
      name: 'TIGER 200',
      exchange: 'KOSPI',
      kind: 'etf',
      group: 'EF',
    },
  ],
  removed: [],
  sources: [
    {
      exchange: 'KOSPI',
      source: 'https://new.real.download.dws.co.kr/common/master/kospi_code.mst.zip',
      phase: 'ready',
      observedAt: '2026-12-27T05:00:00.000Z',
      lastSuccessAt: '2026-12-27T05:00:00.000Z',
      error: null,
      sha256: 'a'.repeat(64),
      count: 2,
    },
    {
      exchange: 'KOSDAQ',
      source: 'https://new.real.download.dws.co.kr/common/master/kosdaq_code.mst.zip',
      phase: 'ready',
      observedAt: '2026-12-27T05:00:00.000Z',
      lastSuccessAt: '2026-12-27T05:00:00.000Z',
      error: null,
      sha256: 'b'.repeat(64),
      count: 1,
    },
  ],
};

test('2단계 1440px: 자산 비중 바·KIS 누적 수익/MDD 곡선·관심종목 스파크라인/평단선·마스터 종목명 복원이 POST 0건으로 동작한다', async ({ page }) => {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const mutatingRequests: string[] = [];

  page.on('console', msg => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', err => pageErrors.push(err.message));
  page.on('request', req => {
    if (req.method() !== 'GET') mutatingRequests.push(`${req.method()} ${req.url()}`);
  });

  const state = buildRichStage2State();
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.route('**/api/morning', route => route.fulfill({ json: { report: null, signals: [] } }));
  await page.route('**/api/performance*', route => route.fulfill({ json: SAMPLE_KIS_PERFORMANCE }));
  await page.route('**/api/data/master', route => route.fulfill({ json: SAMPLE_MASTER_DATA }));

  await page.goto('/dashboard');

  // 1단계 시각 관제 지도 바로가기 무회귀 검증
  await expect(page.getByTestId('dashboard-visual-control-link')).toHaveAttribute('href', '/ontology?lens=dashboard');

  // ① KIS 자산 구성 비중 미니 바 & 누적 수익/MDD 미니 SVG 곡선
  const kisAlloc = page.getByTestId('kis-allocation-mini-bar');
  await expect(kisAlloc).toBeVisible();
  await expect(kisAlloc).toContainText('D+2 정산금');
  await expect(kisAlloc).toContainText('보유 종목');
  await expect(kisAlloc.locator('.dash-alloc-seg')).toHaveCount(2);

  const kisCurve = page.getByTestId('kis-performance-mini-curve');
  await expect(kisCurve).toBeVisible();
  await expect(kisCurve).toContainText('MDD -1.85%');
  await expect(kisCurve.locator('svg')).toHaveAttribute('aria-hidden', 'true');
  const curvePolylines = await kisCurve.locator('polyline').evaluateAll(els =>
    els.map(el => el.getAttribute('points') ?? ''),
  );
  expect(curvePolylines.length).toBe(2);
  for (const pts of curvePolylines) {
    expect(pts.length).toBeGreaterThan(5);
    expect(pts).not.toContain('NaN');
  }

  // ② 관심종목 인라인 SVG 스파크라인 + DEMO 보유 평균단가 기준선
  const samsungSpark = page.getByTestId('watchlist-sparkline-005930');
  await expect(samsungSpark).toBeVisible();
  await expect(samsungSpark.locator('svg')).toHaveAttribute('aria-hidden', 'true');
  await expect(page.getByTestId('watchlist-sparkline-avg-line-005930')).toHaveCount(1);
  await expect(samsungSpark).toContainText('DEMO 평단 70,200원');

  // 미보유 종목(035420 NAVER)은 스파크라인은 표시하되 평균단가 기준선 0건
  const naverSpark = page.getByTestId('watchlist-sparkline-035420');
  await expect(naverSpark).toBeVisible();
  await expect(naverSpark.locator('polyline')).toHaveCount(1);
  await expect(page.getByTestId('watchlist-sparkline-avg-line-035420')).toHaveCount(0);

  // ③ 마스터 관심종목 한글 종목명 + 코드 + 시장 구분 배지 복원
  const item036930 = page.getByTestId('missing-watch-item-036930');
  await expect(item036930).toContainText('주성엔지니어링');
  await expect(item036930.locator('code')).toHaveText('036930');
  await expect(item036930).toContainText('KOSDAQ');
  await expect(item036930.getByRole('link', { name: '관심목록' })).toHaveAttribute('href', '/watchlist');
  await expect(item036930.getByRole('link', { name: '시세·트레이딩' })).toHaveAttribute('href', '/trade?code=036930');
  await expect(item036930.getByRole('link', { name: 'KIS 모의' })).toHaveAttribute('href', '/paper?code=036930');

  const item009150 = page.getByTestId('missing-watch-item-009150');
  await expect(item009150).toContainText('삼성전기');
  await expect(item009150.locator('code')).toHaveText('009150');
  await expect(item009150).toContainText('KOSPI');

  const item102110 = page.getByTestId('missing-watch-item-102110');
  await expect(item102110).toContainText('TIGER 200');
  await expect(item102110.locator('code')).toHaveText('102110');
  await expect(item102110).toContainText('ETF');

  // 실화면 캡처 ① (1440px 전체 뷰) 및 ② (관심종목 스파크라인 & 마스터 종목명 복원 영역)
  await maybeCapture(page, '01-dashboard-1440-full.png', { fullPage: true });
  await maybeCapture(page, '02-dashboard-watchlist-sparkline-master.png', { selector: '#dash-watchlist' });

  // DEMO 전환 후 DEMO 자산 비중 바(주문가능현금·미체결 예약·보유 포지션 3분할) + 기준자산 대비 손익 요약 검증
  await page.getByRole('button', { name: 'DEMO로 전환', exact: true }).click();
  const demoAlloc = page.getByTestId('demo-allocation-mini-bar');
  await expect(demoAlloc).toBeVisible();
  await expect(demoAlloc).toContainText('주문가능현금');
  await expect(demoAlloc).toContainText('미체결 예약');
  await expect(demoAlloc).toContainText('보유 포지션');
  await expect(demoAlloc.locator('.dash-alloc-seg')).toHaveCount(3);

  const demoBaseline = page.getByTestId('demo-baseline-summary');
  await expect(demoBaseline).toBeVisible();
  await expect(demoBaseline).toContainText('기준자산 대비');
  await expect(demoBaseline).toContainText('누적 손익');
  await expect(demoBaseline.getByRole('link', { name: /성과·추이/ })).toHaveAttribute(
    'href',
    '/portfolio?environment=demo&tab=performance',
  );

  // KIS 스트립 금액 미노출 불변식 유지
  const kisStrip = page.getByRole('region', { name: 'KIS 계좌 요약' });
  await expect(kisStrip).not.toContainText(/\d[\d,]*원/);

  // 가로 넘침 0px & 오류 0건 & 변이 요청 0건
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
  expect(mutatingRequests).toEqual([]);
});

test('2단계 Fail-Closed: KIS 미조회 시 DEMO 폴백 0건, 마스터 실패 시 코드 안전 폴백, 평탄/단일 스파크라인 NaN 0건', async ({ page }) => {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  let perfRequests = 0;

  page.on('console', msg => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', err => pageErrors.push(err.message));
  page.on('request', req => {
    if (new URL(req.url()).pathname === '/api/performance') perfRequests += 1;
  });

  const state = snapshot();
  state.watchlist = ['005930', '000660', '036930', '999999'];
  // 평탄 시계열 & 단일 포인트 경계 주입
  state.instruments[0].history = [72800, 72800, 72800, 72800];
  state.instruments[1].history = [192500];

  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.route('**/api/morning', route => route.fulfill({ json: { report: null, signals: [] } }));
  // 마스터 빈 스냅샷 폴백 검증
  await page.route('**/api/data/master', route =>
    route.fulfill({ json: { instruments: [], removed: [], sources: [] } }),
  );

  await page.goto('/dashboard');

  // KIS 미연결·미조회: DEMO 수치 폴백 없이 대기 안내만 표시, /api/performance 호출 0건
  const kis = page.getByRole('region', { name: 'KIS 계좌 요약' });
  const kisAlloc = page.getByTestId('kis-allocation-mini-bar');
  await expect(kisAlloc).toContainText('전체 잔고 확인 후 자산 비중 바를 표시합니다');
  await expect(kisAlloc.locator('.dash-alloc-seg')).toHaveCount(0);
  await expect(kis).not.toContainText('0원');
  await expect(page.getByTestId('kis-performance-mini-curve')).toHaveCount(0);
  await expect(page.getByTestId('kis-performance-curve-status')).toContainText('시계열 관측 전');
  expect(perfRequests).toBe(0);

  // 평탄 시계열 스파크라인은 NaN 없이 정상 렌더링, 단일 원소는 빈 대시 표시
  const flatPolyline = await page
    .getByTestId('watchlist-sparkline-005930')
    .locator('polyline')
    .getAttribute('points');
  expect(flatPolyline).toBeTruthy();
  expect(flatPolyline).not.toContain('NaN');
  await expect(page.getByTestId('watchlist-sparkline-000660').locator('svg')).toHaveCount(0);

  // 마스터 미매핑 시 종목코드 + 3개 액션 링크 100% 보존
  for (const code of ['036930', '999999']) {
    const item = page.getByTestId(`missing-watch-item-${code}`);
    await expect(item.locator('code')).toHaveText(code);
    await expect(item.getByRole('link', { name: '관심목록' })).toHaveAttribute('href', '/watchlist');
    await expect(item.getByRole('link', { name: '시세·트레이딩' })).toHaveAttribute('href', `/trade?code=${code}`);
    await expect(item.getByRole('link', { name: 'KIS 모의' })).toHaveAttribute('href', `/paper?code=${code}`);
  }

  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});

test('2단계 분리·오류 경계: KIS 전용 보유 종목은 DEMO 평단선 미표시, KIS 이전 성공값 비중 바 보류, /api/performance 실패 시 시계열 미확인 표기', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', err => pageErrors.push(err.message));

  const state = buildRichStage2State();
  // 035420(NAVER)은 KIS에만 보유하고 DEMO에는 미보유 -> 합성 시세 스파크라인에 평단선 미표시 보장
  state.connection.balance!.positions.push({
    code: '035420',
    name: 'NAVER',
    qty: 3,
    average: 180000,
    price: 187200,
  });
  // KIS 부분 실패(이전 전체 성공값 · 최신 아님) 상태
  state.connection.status.phase = 'partial';
  state.connection.status.complete = false;

  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.route('**/api/morning', route => route.fulfill({ json: { report: null, signals: [] } }));
  await page.route('**/api/performance*', route => route.fulfill({ status: 500, json: { error: 'perf-fail' } }));
  await page.route('**/api/data/master', route => route.fulfill({ json: SAMPLE_MASTER_DATA }));

  await page.goto('/dashboard');

  // KIS 이전 성공값 상태에서는 비중 바 보류 안내만 노출
  const kisAlloc = page.getByTestId('kis-allocation-mini-bar');
  await expect(kisAlloc).toContainText('최신 전체 잔고 확인 후 자산 비중 바를 표시합니다');
  await expect(kisAlloc.locator('.dash-alloc-seg')).toHaveCount(0);

  // /api/performance 500 실패 시 '시계열 확인 대기'가 아니라 '시계열 미확인'으로 정직하게 전환
  await expect(page.getByTestId('kis-performance-mini-curve')).toHaveCount(0);
  await expect(page.getByTestId('kis-performance-curve-status')).toContainText('시계열 미확인');

  // KIS에만 보유한 035420은 합성 스파크라인에 평단 기준선을 그리지 않음
  await expect(page.getByTestId('watchlist-sparkline-035420')).toBeVisible();
  await expect(page.getByTestId('watchlist-sparkline-avg-line-035420')).toHaveCount(0);
  expect(pageErrors).toEqual([]);
});

test('2단계 R2 보완: 예약액 미확정 보류·D+0 예수금 라벨·마스터 loading/error→ready 자동 복원·성과 queryKey 지연 응답 정합성', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', err => pageErrors.push(err.message));

  // 1) Major 1: 혼합 미체결(지정가 + 시장가 단가 0) → 비중 바 Fail-Closed 보류, D+2 미제공 시 D+0 예수금 라벨 확인
  let state = buildRichStage2State();
  state.connection.balance!.settlementCash = undefined;
  state.connection.balance!.nextDayCash = undefined;
  state.paperRisk = {
    day: '20261227',
    baselineEquity: 10_180_000,
    baselineSource: 'verified_opening',
    unresolvedCount: 0,
    orders: {
      observedAt: state.status.lastSuccessAt!,
      rows: [
        { code: '005930', side: 'buy', price: 70000, remaining: 2, cancelled: false },
        { code: '000660', side: 'buy', price: 0, remaining: 1, cancelled: false },
      ],
    },
  };

  let masterCalls = 0;
  let perfCalls = 0;
  let releaseSecondPerf: (() => void) | null = null;
  const secondPerfGate = new Promise<void>(resolve => {
    releaseSecondPerf = resolve;
  });

  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.route('**/api/morning', route => route.fulfill({ json: { report: null, signals: [] } }));
  await page.route('**/api/data/master', route => {
    masterCalls += 1;
    if (masterCalls === 1) {
      // 1회차: 수집 중(loading) 응답 → 조기 래치 금지
      return route.fulfill({
        json: {
          instruments: [],
          removed: [],
          sources: [
            {
              exchange: 'KOSPI',
              source: 'https://new.real.download.dws.co.kr/common/master/kospi_code.mst.zip',
              phase: 'loading',
              observedAt: '2026-12-27T05:00:00.000Z',
              lastSuccessAt: null,
              error: null,
              sha256: null,
              count: 0,
            },
          ],
        },
      });
    }
    if (masterCalls === 2) {
      // 2회차: 일시적 HTTP 503 오류 → 재조회 계속
      return route.fulfill({ status: 503, json: { error: 'master-temp-unavailable' } });
    }
    // 3회차: ready 완료 응답 → 종목명·시장 배지 자동 복원 및 완료 래치
    return route.fulfill({ json: SAMPLE_MASTER_DATA });
  });
  await page.route('**/api/performance*', async route => {
    perfCalls += 1;
    if (perfCalls === 1) {
      return route.fulfill({ json: SAMPLE_KIS_PERFORMANCE });
    }
    await secondPerfGate;
    return route.fulfill({
      json: {
        ...SAMPLE_KIS_PERFORMANCE,
        summary: {
          ...SAMPLE_KIS_PERFORMANCE.summary,
          currentEquity: 10_500_000,
          totalPnlWon: 500_000,
          totalReturnPct: 5.0,
          maxDrawdownPct: -0.9,
        },
        series: [
          ...SAMPLE_KIS_PERFORMANCE.series.slice(0, 3),
          {
            ...SAMPLE_KIS_PERFORMANCE.series[5],
            closingEquity: 10_500_000,
            cumulativePnlWon: 500_000,
            cumulativeReturnPct: 5.0,
            drawdownPct: -0.9,
          },
        ],
      },
    });
  });

  await page.goto('/dashboard');

  // Major 1 검증: 시장가 미체결 혼입 시 '주문가능현금 100.0%' 대신 예약액 미확정 보류 문구 표시
  const kisAlloc = page.getByTestId('kis-allocation-mini-bar');
  await expect(kisAlloc).toContainText('미체결·불명 주문 예약액 확정 후 자산 비중을 표시합니다');
  await expect(kisAlloc.locator('.dash-alloc-seg')).toHaveCount(0);

  // 초기 성과 곡선(MDD -1.85%) 확인
  await expect(page.getByTestId('kis-performance-mini-curve')).toContainText('MDD -1.85%');

  // Minor 1 검증: 초기 loading(1회차) → error 503(2회차) → ready(3회차) 자동 복원 확인
  await expect(page.getByTestId('missing-watch-item-036930').locator('code')).toHaveText('036930');
  await expect(page.getByTestId('missing-watch-item-036930')).toContainText('주성엔지니어링', { timeout: 10_000 });
  await expect(page.getByTestId('missing-watch-item-036930')).toContainText('KOSDAQ');
  await expect(page.getByTestId('missing-watch-item-009150')).toContainText('삼성전기');
  expect(masterCalls).toBe(3);

  // Major 1 (D+0 라벨) & Minor 2 (queryKey 불일치 시 과거 MDD 즉시 숨김) 검증:
  // 시장가 미체결을 제거하고 currentEquity를 10,500,000으로 갱신(다음 3초 /api/state 폴링에서 반영)
  state = {
    ...state,
    revision: state.revision + 1,
    paperRisk: {
      ...state.paperRisk!,
      orders: {
        observedAt: new Date().toISOString(),
        rows: [
          { code: '005930', side: 'buy', price: 70000, remaining: 2, cancelled: false },
        ],
      },
    },
    performanceSummary: {
      ...state.performanceSummary!,
      currentEquity: 10_500_000,
      totalPnlWon: 500_000,
      totalReturnPct: 5.0,
    },
  };

  // D+2 미제공 상태에서 확정 지정가 미체결만 남으면 '예수금 (D+0 · 정산 전)' 라벨과 '미체결 예약' 3분할 표시
  await expect(kisAlloc).toContainText('예수금 (D+0 · 정산 전)', { timeout: 8_000 });
  await expect(kisAlloc).toContainText('미체결 예약');
  await expect(kisAlloc).not.toContainText('주문가능현금');

  // 새 성과 응답 대기 중에는 과거 MDD -1.85% 곡선을 숨기고 '성과 추이 갱신 중' 표시
  await expect(page.getByTestId('kis-performance-mini-curve')).toHaveCount(0);
  await expect(page.getByTestId('kis-performance-curve-status')).toContainText('성과 추이 갱신 중');

  // 2차 성과 응답 해제 시 새 곡선(MDD -0.90%)으로 정확히 갱신
  releaseSecondPerf!();
  await expect(page.getByTestId('kis-performance-mini-curve')).toContainText('MDD -0.90%', { timeout: 5_000 });
  expect(pageErrors).toEqual([]);
});

for (const viewport of [
  { width: 1440, height: 900, label: '1440px' },
  { width: 768, height: 900, label: '768px' },
  { width: 390, height: 844, label: '390px' },
  { width: 320, height: 680, label: '320px' },
]) {
  test(`2단계 반응형 ${viewport.label}: 가로 넘침 0px · SVG NaN 0건 · 콘솔/페이지 오류 0건`, async ({ page }) => {
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    const mutatingRequests: string[] = [];

    page.on('console', msg => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('pageerror', err => pageErrors.push(err.message));
    page.on('request', req => {
      if (req.method() !== 'GET') mutatingRequests.push(`${req.method()} ${req.url()}`);
    });

    const state = buildRichStage2State();
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await page.route('**/api/state', route => route.fulfill({ json: state }));
    await page.route('**/api/morning', route => route.fulfill({ json: { report: null, signals: [] } }));
    await page.route('**/api/performance*', route => route.fulfill({ json: SAMPLE_KIS_PERFORMANCE }));
    await page.route('**/api/data/master', route => route.fulfill({ json: SAMPLE_MASTER_DATA }));

    await page.goto('/dashboard');
    await expect(page.getByTestId('kis-allocation-mini-bar')).toBeVisible();
    await expect(page.getByTestId('kis-performance-mini-curve')).toBeVisible();
    await expect(page.getByTestId('missing-watch-item-036930')).toContainText('주성엔지니어링');

    // 모든 SVG 좌표에 NaN 0건 확인
    const badSvgAttrs = await page.evaluate(() => {
      const invalid: string[] = [];
      for (const el of document.querySelectorAll('.dash-home svg polyline, .dash-home svg path, .dash-home svg circle, .dash-home svg line')) {
        for (const attr of ['points', 'd', 'cx', 'cy', 'x1', 'x2', 'y1', 'y2']) {
          const val = el.getAttribute(attr);
          if (val && (val.includes('NaN') || val.includes('Infinity'))) {
            invalid.push(`${el.tagName}.${attr}=${val}`);
          }
        }
      }
      return invalid;
    });
    expect(badSvgAttrs).toEqual([]);

    // KIS 뷰 가로 넘침 0px
    const overflowKis = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflowKis).toBeLessThanOrEqual(0);

    // 실화면 캡처 ③ (390px 모바일 뷰)
    if (viewport.width === 390) {
      await maybeCapture(page, '03-dashboard-390-mobile.png', { fullPage: true });
    }

    // DEMO 전환 뷰도 가로 넘침 0px 확인
    await page.getByRole('button', { name: 'DEMO로 전환', exact: true }).click();
    await expect(page.getByTestId('demo-allocation-mini-bar')).toBeVisible();
    await expect(page.getByTestId('demo-baseline-summary')).toBeVisible();
    const overflowDemo = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflowDemo).toBeLessThanOrEqual(0);

    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
    expect(mutatingRequests).toEqual([]);
  });
}
