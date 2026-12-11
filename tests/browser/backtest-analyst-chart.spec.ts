import { expect, test, type Page } from '@playwright/test';
import type { DailyRun, StoredBar } from '../../shared/market-data';
import { emptyStatus } from '../../shared/status';
import { listenFixtureServer } from './e2e-port';

function buildWaveDailyBars(
  code: string,
  baseClose: number,
  count: number,
  slope: number,
  waveAmpPct: number,
  phaseShift = 0,
): StoredBar[] {
  const bars: StoredBar[] = [];
  let cursor = new Date('2026-06-01T00:00:00Z');
  let prevClose = baseClose;

  while (bars.length < count) {
    const day = cursor.getUTCDay();
    if (day !== 0 && day !== 6) {
      const idx = bars.length;
      const wave = Math.sin(idx * 0.24 + phaseShift) * (baseClose * waveAmpPct);
      const close = Math.max(1_000, Math.round(baseClose + idx * slope + wave));
      const open = Math.max(1_000, Math.round((prevClose + close) / 2));
      const spread = Math.max(80, Math.round(close * 0.004));
      const high = Math.max(open, close) + spread;
      const low = Math.max(500, Math.min(open, close) - spread);
      const volume =
        close >= prevClose
          ? 2_300_000 + (idx % 5) * 200_000
          : 900_000 + (idx % 4) * 120_000;
      bars.push({
        code,
        date: cursor.toISOString().slice(0, 10).replaceAll('-', ''),
        open,
        high,
        low,
        close,
        volume,
        adjustment: 'raw',
        source: 'kis-rest',
        collectedAt: '2026-12-20T07:00:00.000Z',
      });
      prevClose = close;
    }
    cursor = new Date(cursor.getTime() + 86_400_000);
  }
  return bars;
}

function makePassedRun(id: string, code: string, bars: StoredBar[]): DailyRun {
  const dates = bars.map(b => b.date);
  return {
    id,
    code,
    from: dates[0]!,
    to: dates.at(-1)!,
    adjustment: 'raw',
    source: 'kis-rest',
    exchange: 'KRX',
    endpoint: '/uapi/domestic-stock/v1/quotations/inquire-daily-itemchartprice',
    startedAt: '2026-12-20T07:00:00.000Z',
    captureDate: '20261225',
    coverageComplete: true,
    nextDate: null,
    calendar: { source: 'https://example.test/krx', dates },
    status: {
      ...emptyStatus('kis-paper'),
      phase: 'ready',
      observedAt: '2026-12-20T07:00:00.000Z',
      lastSuccessAt: '2026-12-20T07:00:00.000Z',
      complete: true,
      pages: 1,
    },
    quality: {
      state: 'passed',
      missingDates: [],
      unexpectedDates: [],
      candidateMissingDates: [],
      duplicates: 0,
      emptyWindows: [],
    },
  };
}

async function attachTelemetryGuards(page: Page) {
  const externalUrls: string[] = [];
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const kisCalls: string[] = [];

  await page.addInitScript(() => {
    window.addEventListener('securitypolicyviolation', ev => {
      (window as unknown as { __cspViolations?: string[] }).__cspViolations ??= [];
      (window as unknown as { __cspViolations: string[] }).__cspViolations.push(
        `${ev.violatedDirective}:${ev.blockedURI}:${ev.sourceFile}`,
      );
    });
  });

  page.on('request', req => {
    const rawUrl = req.url();
    if (rawUrl.startsWith('data:') || rawUrl.startsWith('blob:')) return;
    const parsed = new URL(rawUrl);
    if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
      externalUrls.push(rawUrl);
    }
    if (parsed.pathname.startsWith('/api/kis/')) {
      kisCalls.push(`${req.method()} ${parsed.pathname}`);
    }
  });

  page.on('console', msg => {
    if (msg.type() === 'error') {
      consoleErrors.push(msg.text());
    }
  });
  page.on('pageerror', err => {
    pageErrors.push(err.message);
  });

  return {
    externalUrls,
    consoleErrors,
    pageErrors,
    kisCalls,
    async checkClean() {
      const currentCsp = await page.evaluate(
        () => (window as unknown as { __cspViolations?: string[] }).__cspViolations ?? [],
      );
      expect(externalUrls, '외부 도메인·CDN·폰트 네트워크 요청 0건').toEqual([]);
      expect(kisCalls, 'KIS API 호출 0건').toEqual([]);
      expect(consoleErrors, '콘솔 오류 0건').toEqual([]);
      expect(pageErrors, '페이지 예외 0건').toEqual([]);

      const chartViolations = currentCsp.filter(
        v =>
          v.includes('AnalystChartWorkbench') ||
          v.includes('BacktestAnalystChart') ||
          v.includes('PortfolioAnalystChart'),
      );
      expect(chartViolations, '차트 동적 청크 CSP 위반 0건').toEqual([]);
      const nonZodBootstrapViolations = currentCsp.filter(
        v => !(v.startsWith('script-src:eval:') && v.includes('/assets/index-')),
      );
      expect(nonZodBootstrapViolations, '비-Zod 부트스트랩 CSP 위반 0건').toEqual([]);
      expect(currentCsp.length, '초기 1회 Zod 프로브 외 추가 CSP 위반 0건').toBeLessThanOrEqual(1);
    },
  };
}

async function mountIsolatedBacktestFixture() {
  const { Store } = await import('../../server/store.ts');
  const { makeServer } = await import('../../server/http.ts');
  const { KisClient } = await import('../../server/kis.ts');

  const store = new Store(':memory:');
  const bars005930 = buildWaveDailyBars('005930', 70_000, 120, 45, 0.08, 0);
  const bars069500 = buildWaveDailyBars('069500', 35_000, 120, 20, 0.09, 1.8);
  const bars148070 = buildWaveDailyBars('148070', 100_000, 120, 12, 0.005, 0.4);

  store.saveDaily(makePassedRun('11111111-1111-4111-8111-111111111111', '005930', bars005930), bars005930);
  store.saveDaily(makePassedRun('22222222-2222-4222-8222-222222222222', '069500', bars069500), bars069500);
  store.saveDaily(makePassedRun('33333333-3333-4333-8333-333333333333', '148070', bars148070), bars148070);

  const server = makeServer(
    store,
    new KisClient({ key: '', secret: '', account: '', product: '' }),
    [0],
  );
  const port = await listenFixtureServer(server);
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    async dispose() {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      store.close();
    },
  };
}

test('데스크톱(/backtest): 저장 일봉 단일(v2)·다종목(v3)·DEMO 합성 차트 통합, 표↔차트 양방향 복기, 모달·CSP 무결성을 검증한다', async ({
  page,
}) => {
  const fixture = await mountIsolatedBacktestFixture();
  try {
    const guards = await attachTelemetryGuards(page);
    await page.setViewportSize({ width: 1440, height: 960 });

    // 1) 저장 일봉 단일(v2) 백테스트 실행 → 애널리스트 캔들·보유 음영·브리핑·거래 행 양방향 연동
    await page.goto(`${fixture.baseUrl}/backtest`);
    await page.getByRole('combobox', { name: '전략 규칙', exact: true }).selectOption('ma_crossover');
    await page.getByRole('button', { name: '공격적', exact: true }).click();
    await page.getByRole('button', { name: '저장 일봉 실험 실행', exact: true }).click();

    const resultRegion = page.getByRole('region', { name: '저장 일봉 실험 결과' });
    await expect(resultRegion).toBeVisible();

    const chartSection = resultRegion.getByTestId('backtest-analyst-chart-section');
    await expect(chartSection).toBeVisible();
    await expect(chartSection.getByTestId('analyst-chart-workbench')).toBeVisible();
    await expect(chartSection.getByTestId('analyst-chart-canvas').locator('canvas').first()).toBeVisible();
    await expect(chartSection.getByTestId('analyst-chart-notice')).toContainText('Apache License, Version 2.0');
    await expect(chartSection.locator('[data-testid^="analyst-zone-bt-zone-"]').first()).toBeVisible();
    await expect(chartSection.getByTestId('analyst-briefing-panel')).toBeVisible();

    // 거래 행 클릭 + 키보드 Enter/Space 선택 + 접근성 trigger aria-pressed 연동 확인
    const tradeRow0 = resultRegion.getByTestId('backtest-trade-row-0');
    const tradeRow1 = resultRegion.getByTestId('backtest-trade-row-1');
    const tradeTrigger0 = resultRegion.getByTestId('backtest-trade-trigger-0');
    const tradeTrigger1 = resultRegion.getByTestId('backtest-trade-trigger-1');
    await expect(tradeRow0).toBeVisible();
    await expect(tradeRow1).toBeVisible();

    await tradeRow1.click();
    await expect(tradeRow1).toHaveAttribute('data-selected', 'true');
    await expect(tradeRow1).toHaveAttribute('aria-current', 'true');
    await expect(tradeTrigger1).toHaveAttribute('aria-pressed', 'true');

    await tradeTrigger0.focus();
    await page.keyboard.press('Enter');
    await expect(tradeRow0).toHaveAttribute('data-selected', 'true');
    await expect(tradeTrigger0).toHaveAttribute('aria-pressed', 'true');

    await tradeTrigger1.focus();
    await page.keyboard.press('Space');
    await expect(tradeRow1).toHaveAttribute('data-selected', 'true');
    await expect(tradeTrigger1).toHaveAttribute('aria-pressed', 'true');

    // 브리핑 카드 클릭 시 거래 행 역방향 동기화
    await chartSection.getByTestId('analyst-briefing-step-1').click();
    await expect(chartSection.getByTestId('analyst-briefing-step-1')).toHaveAttribute('aria-pressed', 'true');
    await expect(tradeRow0).toHaveAttribute('data-selected', 'true');

    // Major-1 + Minor-2 회귀 가드: 2단계 이후에 매핑된 거래 행 클릭 → analyst-briefing-step-N(N>=2) aria-pressed="true" 전환
    const tradeRowCount = await resultRegion.locator('[data-testid^="backtest-trade-row-"]').count();
    let mappedRowIdx = -1;
    let activeStepTestId = '';
    for (let idx = 2; idx < tradeRowCount; idx++) {
      await resultRegion.getByTestId(`backtest-trade-row-${idx}`).click();
      const pressedBtn = chartSection.locator('[data-testid^="analyst-briefing-step-"][aria-pressed="true"]').first();
      const testId = await pressedBtn.getAttribute('data-testid');
      if (testId && testId !== 'analyst-briefing-step-1') {
        mappedRowIdx = idx;
        activeStepTestId = testId;
        break;
      }
    }
    expect(mappedRowIdx, '2단계 이후 브리핑에 매핑된 거래 행이 존재해야 함').toBeGreaterThanOrEqual(2);
    expect(activeStepTestId).toMatch(/^analyst-briefing-step-([2-9]|\d{2,})$/);

    const mappedTradeRow = resultRegion.getByTestId(`backtest-trade-row-${mappedRowIdx}`);
    const mappedTradeTrigger = resultRegion.getByTestId(`backtest-trade-trigger-${mappedRowIdx}`);
    const activeStepBtn = chartSection.getByTestId(activeStepTestId);
    await expect(activeStepBtn).toHaveAttribute('aria-pressed', 'true');
    await expect(mappedTradeRow).toHaveAttribute('data-selected', 'true');
    await expect(mappedTradeTrigger).toHaveAttribute('aria-pressed', 'true');

    // 동일 캔버스 DOM 인스턴스 표식 부착 후 /api/state 3초 폴링 2회 완료 대기
    const singleCanvas = chartSection.getByTestId('analyst-chart-canvas').locator('canvas').first();
    await singleCanvas.evaluate(el => {
      el.dataset.stabilityToken = 'keep-across-polls';
    });
    const waitStatePoll = () =>
      page.waitForResponse(
        res => res.url().includes('/api/state') && res.request().method() === 'GET' && res.status() === 200,
        { timeout: 6_000 },
      );
    await waitStatePoll();
    await waitStatePoll();

    // 폴링 경과 후에도 브리핑 단계 선택, 표 선택, 캔버스 DOM 인스턴스가 파괴·리셋되지 않음
    await expect(activeStepBtn).toHaveAttribute('aria-pressed', 'true');
    await expect(mappedTradeRow).toHaveAttribute('data-selected', 'true');
    await expect(mappedTradeTrigger).toHaveAttribute('aria-pressed', 'true');
    await expect(singleCanvas).toHaveAttribute('data-stability-token', 'keep-across-polls');

    // 전체화면 확대 모달 + Escape 닫기 + 포커스 복귀
    const fsBtn = chartSection.getByTestId('analyst-fullscreen-btn');
    await fsBtn.click();
    const modal = page.getByTestId('analyst-chart-fullscreen-modal');
    await expect(modal).toBeVisible();
    await expect(modal.getByTestId('analyst-chart-canvas').locator('canvas').first()).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(modal).toHaveCount(0);
    await expect(fsBtn).toBeFocused();

    // 2) 저장 일봉 다종목(v3) 백테스트 실행 → PortfolioAnalystChart + <Rebalances> 양방향 연동
    await page.getByRole('combobox', { name: '전략 규칙', exact: true }).selectOption('dual_momentum');
    await page.getByLabel('안전자산 종목코드 (선택 · 비우면 현금 보유)').fill('148070');
    await page.getByRole('button', { name: '공격적', exact: true }).click();
    await page.getByRole('button', { name: '저장 일봉 실험 실행', exact: true }).click();

    await expect(chartSection.getByTestId('portfolio-analyst-chart')).toBeVisible();
    await expect(chartSection.getByTestId('analyst-chart-canvas').locator('canvas').first()).toBeVisible();
    await expect(chartSection.getByTestId('portfolio-weight-chart')).toBeVisible();

    const rebRow0 = resultRegion.getByTestId('backtest-rebalance-row-0');
    const rebRow1 = resultRegion.getByTestId('backtest-rebalance-row-1');
    const rebTrigger1 = resultRegion.getByTestId('backtest-rebalance-trigger-1');
    await expect(rebRow0).toBeVisible();
    await expect(rebRow1).toBeVisible();

    // <Rebalances> 행 클릭 → 상단 비중 막대 하이라이트 연동 + /api/state 폴링 유지 검증
    await rebRow1.click();
    await expect(rebRow1).toHaveAttribute('data-selected', 'true');
    await expect(rebTrigger1).toHaveAttribute('aria-pressed', 'true');
    await expect(chartSection.getByTestId('portfolio-weight-step-1')).toHaveAttribute('aria-pressed', 'true');

    const portfolioCanvas = chartSection.getByTestId('analyst-chart-canvas').locator('canvas').first();
    await portfolioCanvas.evaluate(el => {
      el.dataset.stabilityToken = 'keep-portfolio-across-polls';
    });
    await waitStatePoll();
    await expect(chartSection.getByTestId('portfolio-weight-step-1')).toHaveAttribute('aria-pressed', 'true');
    await expect(rebRow1).toHaveAttribute('data-selected', 'true');
    await expect(portfolioCanvas).toHaveAttribute('data-stability-token', 'keep-portfolio-across-polls');

    // 비중 막대 클릭 → <Rebalances> 행 역방향 연동
    await chartSection.getByTestId('portfolio-weight-step-0').click();
    await expect(chartSection.getByTestId('portfolio-weight-step-0')).toHaveAttribute('aria-pressed', 'true');
    await expect(rebRow0).toHaveAttribute('data-selected', 'true');

    // 3) DEMO 합성 백테스트 전환 및 차트 렌더 + 분리 안내 확인
    await page.getByRole('combobox', { name: '데이터 출처', exact: true }).selectOption('demo');
    await expect(page.getByText('현재 저장된 합성 봉으로 계산하는 기능 검증입니다.', { exact: false })).toBeVisible();
    await page.getByRole('combobox', { name: '전략 규칙', exact: true }).selectOption('ma_crossover');
    await page.getByRole('button', { name: '공격적', exact: true }).click();
    await page.getByRole('button', { name: '백테스트 실행', exact: true }).click();

    const demoRegion = page.getByRole('region', { name: '합성 실험 결과' });
    await expect(demoRegion).toBeVisible();
    const demoChartSection = demoRegion.getByTestId('backtest-analyst-chart-section');
    await expect(demoChartSection.getByTestId('analyst-chart-workbench')).toBeVisible();
    await expect(demoChartSection.getByTestId('analyst-chart-meta')).toContainText('합성 종가 시뮬레이션');
    await expect(demoChartSection.getByTestId('analyst-chart-canvas').locator('canvas').first()).toBeVisible();

    const demoTradeRow0 = demoRegion.getByTestId('backtest-trade-row-0');
    await expect(demoTradeRow0).toBeVisible();
    await demoTradeRow0.click();
    await expect(demoTradeRow0).toHaveAttribute('data-selected', 'true');

    await guards.checkClean();
  } finally {
    await fixture.dispose();
  }
});

test('모바일(390×844): /backtest 저장(단일·다종목) 및 DEMO 애널리스트 차트의 가로 오버플로 0px 및 터치 타깃 >= 44px을 보장한다', async ({
  page,
}) => {
  const fixture = await mountIsolatedBacktestFixture();
  try {
    const guards = await attachTelemetryGuards(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${fixture.baseUrl}/backtest`);

    // 1) 저장 일봉 단일 전략
    await page.getByRole('combobox', { name: '전략 규칙', exact: true }).selectOption('ma_crossover');
    await page.getByRole('button', { name: '공격적', exact: true }).click();
    await page.getByRole('button', { name: '저장 일봉 실험 실행', exact: true }).click();

    const resultRegion = page.getByRole('region', { name: '저장 일봉 실험 결과' });
    const chartSection = resultRegion.getByTestId('backtest-analyst-chart-section');
    await expect(chartSection.getByTestId('analyst-chart-canvas').locator('canvas').first()).toBeVisible();

    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
      '모바일 저장 일봉 단일 차트 가로 오버플로 0px',
    ).toBeLessThanOrEqual(0);

    const singleTouchViolations = await chartSection.evaluate(root => {
      const nodes = [...root.querySelectorAll<HTMLElement>('button, select')];
      const failed: string[] = [];
      for (const el of nodes) {
        const r = el.getBoundingClientRect();
        if (r.width === 0 && r.height === 0) continue;
        if (r.width < 44 || r.height < 44) {
          failed.push(`${el.tagName}:${(el.textContent ?? '').trim()}=${Math.round(r.width)}x${Math.round(r.height)}`);
        }
      }
      return failed;
    });
    expect(singleTouchViolations).toEqual([]);

    // 2) 저장 일봉 다종목 전략
    await page.getByRole('combobox', { name: '전략 규칙', exact: true }).selectOption('dual_momentum');
    await page.getByLabel('안전자산 종목코드 (선택 · 비우면 현금 보유)').fill('148070');
    await page.getByRole('button', { name: '공격적', exact: true }).click();
    await page.getByRole('button', { name: '저장 일봉 실험 실행', exact: true }).click();

    await expect(chartSection.getByTestId('portfolio-weight-chart')).toBeVisible();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
      '모바일 다종목 차트 가로 오버플로 0px',
    ).toBeLessThanOrEqual(0);

    // 3) DEMO 합성 백테스트
    await page.getByRole('combobox', { name: '데이터 출처', exact: true }).selectOption('demo');
    await page.getByRole('combobox', { name: '전략 규칙', exact: true }).selectOption('ma_crossover');
    await page.getByRole('button', { name: '공격적', exact: true }).click();
    await page.getByRole('button', { name: '백테스트 실행', exact: true }).click();

    const demoChartSection = page
      .getByRole('region', { name: '합성 실험 결과' })
      .getByTestId('backtest-analyst-chart-section');
    await expect(demoChartSection.getByTestId('analyst-chart-canvas').locator('canvas').first()).toBeVisible();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
      '모바일 DEMO 차트 가로 오버플로 0px',
    ).toBeLessThanOrEqual(0);

    await guards.checkClean();
  } finally {
    await fixture.dispose();
  }
});
