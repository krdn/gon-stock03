import { expect, test, type Page } from '@playwright/test';
import type { DailyRun, StoredBar } from '../../shared/market-data';
import { listenFixtureServer } from './e2e-port';

function buildRawDailyBars(code: string, baseClose: number, count = 130, slope = 90): StoredBar[] {
  const bars: StoredBar[] = [];
  const start = new Date('2026-06-01T00:00:00Z');
  let cursor = start;
  while (bars.length < count) {
    const day = cursor.getUTCDay();
    if (day !== 0 && day !== 6) {
      const idx = bars.length;
      const wave = Math.sin(idx * 0.25) * (baseClose * 0.018);
      const close = Math.max(1_000, Math.round(baseClose + idx * slope + wave));
      bars.push({
        code,
        date: cursor.toISOString().slice(0, 10).replaceAll('-', ''),
        open: Math.max(1_000, close - Math.round(baseClose * 0.004)),
        high: close + Math.round(baseClose * 0.01),
        low: Math.max(500, close - Math.round(baseClose * 0.01)),
        close,
        volume: 1_100_000 + (idx % 6) * 240_000,
        adjustment: 'raw',
        source: 'kis-rest',
        collectedAt: '2026-12-09T07:00:00.000Z',
      });
    }
    cursor = new Date(cursor.getTime() + 86_400_000);
  }
  return bars;
}

function makePassedRun(id: string, code: string, bars: StoredBar[]): DailyRun {
  return {
    id,
    code,
    from: bars[0]!.date,
    to: bars.at(-1)!.date,
    adjustment: 'raw',
    source: 'kis-rest',
    exchange: 'KRX',
    endpoint: '/inquire-daily-itemchartprice',
    startedAt: '2026-12-09T07:00:00.000Z',
    captureDate: bars.at(-1)!.date,
    nextDate: null,
    coverageComplete: true,
    status: {
      environment: 'kis-paper',
      source: 'kis-rest',
      phase: 'ready',
      observedAt: '2026-12-09T07:00:00.000Z',
      lastSuccessAt: '2026-12-09T07:00:00.000Z',
      staleAfterMs: 60_000,
      complete: true,
      error: null,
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
  const chartCalls: string[] = [];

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
    if (parsed.pathname.startsWith('/api/chart/')) {
      chartCalls.push(`${req.method()} ${parsed.pathname}${parsed.search}`);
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
    chartCalls,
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
          v.includes('StrategyAnalystVisualizer') ||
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

async function mountIsolatedStrategiesFixture() {
  const { Store } = await import('../../server/store.ts');
  const { makeServer } = await import('../../server/http.ts');
  const { KisClient } = await import('../../server/kis.ts');

  const store = new Store(':memory:');
  const bars005930 = buildRawDailyBars('005930', 70_000, 140, 85);
  const bars069500 = buildRawDailyBars('069500', 34_000, 140, 55);
  const bars148070 = buildRawDailyBars('148070', 100_000, 140, 15);
  store.saveDaily(makePassedRun('11111111-1111-4111-8111-111111111111', '005930', bars005930), bars005930);
  store.saveDaily(makePassedRun('22222222-2222-4222-8222-222222222222', '069500', bars069500), bars069500);
  store.saveDaily(makePassedRun('33333333-3333-4333-8333-333333333333', '148070', bars148070), bars148070);

  // 저장 전략 1건 추가 (StrategyCard '그래프 해설 보기' 테스트용)
  store.update(state => {
    state.strategies.push({
      id: 'saved-bb-squeeze',
      name: '저장 볼린저 스퀴즈 테스트',
      code: '005930',
      fast: 5,
      slow: 20,
      qty: 1,
      active: false,
      lastSignal: 'hold',
      lastTick: -1,
      environment: 'demo',
      revision: 1,
      rule: {
        kind: 'bollinger_squeeze',
        period: 20,
        stdDevMultiplier: 2,
        squeezeLookback: 60,
        squeezePercentile: 25,
      },
    });
  });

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

test('데스크톱(/strategies): 운영 전략(단일·다종목·저장 카드), 실제 KRX 미리보기, 게놈 빌더 시각화를 검증한다', async ({
  page,
}) => {
  const fixture = await mountIsolatedStrategiesFixture();
  try {
    const guards = await attachTelemetryGuards(page);
    await page.setViewportSize({ width: 1440, height: 960 });

    // 1) /strategies?tab=operations 단일 전략 원리 도해 + 파라미터 변경 + 양방향 하이라이트 + 모달 트랩
    await page.goto(`${fixture.baseUrl}/strategies?tab=operations`);
    const editorVis = page.getByTestId('rule-editor-analyst-visualizer');
    await expect(editorVis).toBeVisible();
    await expect(editorVis.getByTestId('analyst-chart-canvas').locator('canvas').first()).toBeVisible();
    await expect(editorVis.getByTestId('analyst-chart-symbol-title')).toContainText('이동평균 교차');
    await expect(editorVis.getByTestId('analyst-chart-notice')).toContainText('Apache License, Version 2.0');
    // 교과서 모드에서는 /api/chart/* 네트워크 호출 0건
    expect(guards.chartCalls).toEqual([]);

    // 파라미터 변경(볼린저 스퀴즈로 전환) → 차트 타이틀/브리핑/요약 실시간 갱신
    await page.getByLabel('전략 규칙').selectOption('bollinger_squeeze');
    await expect(editorVis.getByTestId('analyst-chart-symbol-title')).toContainText('볼린저 스퀴즈');
    await expect(editorVis.getByTestId('visualizer-analyst-summary')).toContainText('수축');

    // 말풍선 ↔ 브리핑 카드 양방향 하이라이트 연동
    const step2Card = editorVis.getByTestId('analyst-briefing-step-2');
    await step2Card.click();
    await expect(step2Card).toHaveAttribute('aria-pressed', 'true');
    const callout1 = editorVis.getByTestId('analyst-callout-step-1');
    if ((await callout1.count()) > 0 && (await callout1.isVisible())) {
      await callout1.click();
      await expect(editorVis.getByTestId('analyst-briefing-step-1')).toHaveAttribute('aria-pressed', 'true');
    }

    // 전체화면 모달 열기 + Tab 포커스 트랩 + Esc 닫기 + 포커스 복귀
    const fsBtn = editorVis.getByTestId('analyst-fullscreen-btn');
    await fsBtn.click();
    const modal = page.getByTestId('analyst-chart-fullscreen-modal');
    await expect(modal).toBeVisible();
    const modalClose = modal.getByRole('button', { name: '전체화면 차트 닫기' });
    await expect(modalClose).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    expect(await modal.evaluate(el => el.contains(document.activeElement))).toBe(true);
    await page.keyboard.press('Escape');
    await expect(modal).toHaveCount(0);
    await expect(fsBtn).toBeFocused();

    // 2) 저장된 전략 카드(StrategyCard): 기본 접힘 유지 → '그래프 해설 보기' 토글
    const cardToggle = page.getByTestId('strategy-card-chart-toggle-saved-bb-squeeze');
    await expect(cardToggle).toHaveAttribute('aria-expanded', 'false');
    await expect(page.getByTestId('strategy-card-visualizer-saved-bb-squeeze')).toHaveCount(0);
    await cardToggle.click();
    await expect(cardToggle).toHaveAttribute('aria-expanded', 'true');
    const cardVis = page.getByTestId('strategy-card-visualizer-saved-bb-squeeze');
    await expect(cardVis.getByTestId('analyst-chart-canvas').locator('canvas').first()).toBeVisible();
    await cardToggle.click();
    await expect(cardToggle).toHaveAttribute('aria-expanded', 'false');

    // 3) 다종목 전략(dual_momentum) 전환 → PortfolioAnalystChart(정규화 수익률 + 비중 막대 + 양방향 연동)
    await page.getByLabel('전략 규칙').selectOption('dual_momentum');
    const pfChart = editorVis.getByTestId('portfolio-analyst-chart');
    await expect(pfChart).toBeVisible();
    await expect(pfChart.getByTestId('analyst-chart-canvas').locator('canvas').first()).toBeVisible();
    const weightChart = pfChart.getByTestId('portfolio-weight-chart');
    await expect(weightChart).toBeVisible();
    const secondWeightBtn = pfChart.getByTestId('portfolio-weight-step-1');
    await secondWeightBtn.click();
    await expect(secondWeightBtn).toHaveAttribute('aria-pressed', 'true');
    await expect(pfChart.getByTestId('portfolio-weight-detail')).toBeVisible();

    // 4) 실제 KRX 종목 미리보기 전환 (단일 전략 + 다종목 바스켓 모두 KIS API 0건)
    await page.getByLabel('전략 규칙').selectOption('ma_crossover');
    await editorVis.getByTestId('visualizer-mode-preview').click();
    const previewSelect = editorVis.getByTestId('visualizer-preview-symbol-select');
    await expect(previewSelect).toBeVisible();
    await expect.poll(() => guards.chartCalls.length).toBeGreaterThanOrEqual(2);
    await expect(editorVis.getByTestId('analyst-chart-symbol-title')).toContainText('KODEX 200');
    await expect(editorVis.getByTestId('analyst-chart-canvas').locator('canvas').first()).toBeVisible();
    await previewSelect.selectOption('005930');
    await expect(editorVis.getByTestId('analyst-chart-symbol-title')).toContainText('삼성전자');

    // 다종목 실제 KRX 바스켓 미리보기 전환 검증
    await page.getByLabel('전략 규칙').selectOption('dual_momentum');
    await expect(editorVis.getByTestId('portfolio-analyst-chart')).toBeVisible();
    await expect(editorVis.getByTestId('portfolio-analyst-chart')).toContainText('실제 KRX 바스켓');
    expect(guards.kisCalls).toEqual([]);

    // 5) /strategies?tab=genomes: 연구 게놈 빌더에서 ts_momentum·ensemble·portfolio_allocation 도해 렌더 확인
    await page.getByRole('tab', { name: '게놈 빌더' }).click();
    await expect(page).toHaveURL(/tab=genomes/);
    const builderVis = page.getByTestId('genome-builder-visualizer');
    await expect(builderVis).toBeVisible();

    await page.getByLabel('게놈 패밀리').selectOption('p1_alpha');
    await page.getByLabel('게놈 신호 유형').selectOption('ts_momentum');
    await expect(builderVis.getByTestId('analyst-chart-symbol-title')).toContainText('시계열 모멘텀');
    await expect(builderVis.getByTestId('analyst-chart-canvas').locator('canvas').first()).toBeVisible();

    await page.getByLabel('게놈 패밀리').selectOption('ensemble');
    await expect(builderVis.getByTestId('analyst-chart-symbol-title')).toContainText('앙상블');
    await expect(builderVis.getByTestId('analyst-chart-canvas').locator('canvas').first()).toBeVisible();

    await page.getByLabel('게놈 패밀리').selectOption('portfolio_allocation');
    await expect(builderVis.getByTestId('portfolio-analyst-chart')).toBeVisible();

    // 6) /backtest 화면에서는 전략 규칙 에디터 내부 시각화기(Phase 2)가 중복 표시되지 않음 확인
    await page.goto(`${fixture.baseUrl}/backtest`);
    await expect(page.getByLabel('전략 규칙')).toBeVisible();
    await expect(page.getByTestId('rule-editor-analyst-visualizer')).toHaveCount(0);

    await guards.checkClean();
  } finally {
    await fixture.dispose();
  }
});

test('모바일(390×844): 전략 원리 도해·다종목 비중 차트의 가로 오버플로 0px 및 터치 타깃 >= 44px을 보장한다', async ({
  page,
}) => {
  const fixture = await mountIsolatedStrategiesFixture();
  try {
    const guards = await attachTelemetryGuards(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${fixture.baseUrl}/strategies?tab=operations`);

    const editorVis = page.getByTestId('rule-editor-analyst-visualizer');
    await expect(editorVis.getByTestId('analyst-chart-canvas').locator('canvas').first()).toBeVisible();

    // 다종목 전략 전환 후 모바일 세로 스택 & 가로 오버플로 0px 확인
    await page.getByLabel('전략 규칙').selectOption('dual_momentum');
    await expect(editorVis.getByTestId('portfolio-weight-chart')).toBeVisible();

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);

    const touchViolations = await editorVis.evaluate(root => {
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
    expect(touchViolations).toEqual([]);

    await guards.checkClean();
  } finally {
    await fixture.dispose();
  }
});
