import { test, expect, type Page } from '@playwright/test';
import {
  DEFAULT_PAPER_AUTOPILOT_POLICY,
  paperAutopilotSnapshotSchema,
  type PaperAutopilotSnapshot,
} from '../../shared/paper-autopilot';
import { snapshot } from '../snapshot';

const FIXED_DAY = '2026-12-10';
const FIXED_ISO = '2026-12-10T01:15:00.000Z';

function buildBars(baseClose: number, count = 65) {
  const bars: Array<{
    date: string;
    open: number;
    high: number;
    low: number;
    close: number;
    volume: number;
  }> = [];
  const start = new Date('2026-09-01T00:00:00Z');
  let cursor = start;
  while (bars.length < count) {
    const day = cursor.getUTCDay();
    if (day !== 0 && day !== 6) {
      const idx = bars.length;
      const close = Math.round(baseClose + idx * 80 + Math.sin(idx * 0.3) * 400);
      bars.push({
        date: cursor.toISOString().slice(0, 10).replaceAll('-', ''),
        open: close - 200,
        high: close + 350,
        low: close - 350,
        close,
        volume: 950_000 + (idx % 7) * 180_000,
      });
    }
    cursor = new Date(cursor.getTime() + 86_400_000);
  }
  return bars;
}

function buildAutopilotSnapshot(): PaperAutopilotSnapshot {
  return paperAutopilotSnapshotSchema.parse({
    revision: 4,
    armed: true,
    armedAt: FIXED_ISO,
    phase: 'live_ws',
    wsMode: 'live_ws',
    haltReason: null,
    day: FIXED_DAY,
    calendarFresh: true,
    calendarWarning: null,
    policy: { ...DEFAULT_PAPER_AUTOPILOT_POLICY },
    effectiveLimits: {
      maxOrderAmount: 1_000_000,
      maxPositionAmount: 2_500_000,
      dailyLossLimit: 300_000,
      minCashReservePct: 15,
      maxPositions: 5,
      ledgerOrderCount: 6,
      ledgerBuyAllowed: true,
      ledgerProtectiveExitSlotsRemaining: 994,
    },
    lossLatch: {
      day: FIXED_DAY,
      baselineEquity: 10_000_000,
      currentEquity: 10_120_000,
      drawdown: -120_000,
      dailyLossLimit: 300_000,
      locked: false,
    },
    session: {
      hasKisCredentials: true,
      hasHtsId: true,
      wsOwned: true,
      socketOwner: 'autopilot',
      subscribedCodes: ['005930', '000660', '069500'],
      reconciledAt: FIXED_ISO,
      lastDefensePollAt: null,
    },
    signalBook: {
      day: FIXED_DAY,
      inputsHash: 'a'.repeat(64),
      generatedAt: FIXED_ISO,
      midSession: true,
      cautiousMacro: false,
      studioCandidatesUsed: 1,
      subscribedCodes: ['005930', '000660', '069500'],
      warnings: [],
      candidates: [
        {
          code: '005930',
          name: '삼성전자',
          kind: 'stock',
          sector: '전기전자',
          heldQty: 10,
          asOfDate: '20261201',
          lastClose: 75_000,
          entryTriggerPrice: 75_500,
          breakoutOnly: true,
          stopPrice: 71_000,
          takeProfitPrice: 82_000,
          chandelierStop: 73_200,
          atrValue: 1_200,
          relativeVolume: 1.85,
          votes: { trend: 1, squeeze: 1, meanReversion: 0, breakout: 1, studio: 1, totalScore: 4 },
          studioEvidence: null,
          vetoed: false,
          vetoReasons: [],
          allocatedBudget: 950_000,
          exposureRoom: 1_750_000,
          subscribed: true,
          sources: ['holding', 'morning'],
          reasons: [
            '[돌파:donchian_breakout] 직전 채널 상단 돌파와 거래량 증가',
            '[추세:macd_momentum] MACD 히스토그램 상향 돌파',
          ],
        },
        {
          code: '000660',
          name: 'SK하이닉스',
          kind: 'stock',
          sector: '전기전자',
          heldQty: 0,
          asOfDate: '20261201',
          lastClose: 185_000,
          entryTriggerPrice: 187_000,
          breakoutOnly: false,
          stopPrice: 178_000,
          takeProfitPrice: 204_000,
          chandelierStop: null,
          atrValue: 3_500,
          relativeVolume: 1.35,
          votes: { trend: 1, squeeze: 1, meanReversion: 0, breakout: 0, studio: 0, totalScore: 2 },
          studioEvidence: null,
          vetoed: false,
          vetoReasons: [],
          allocatedBudget: 1_000_000,
          exposureRoom: 2_000_000,
          subscribed: true,
          sources: ['watchlist'],
          reasons: ['[수축:bollinger_squeeze] 볼린저 스퀴즈 수축 후 상단 돌파'],
        },
      ],
    },
    positions: [
      {
        code: '005930',
        name: '삼성전자',
        kind: 'stock',
        qty: 10,
        sellableQty: 10,
        averagePrice: 73_000,
        currentPrice: 76_000,
        highestPrice: 77_200,
        atrValue: 1_200,
        stopLossPrice: 71_000,
        chandelierStopPrice: 73_200,
        effectiveStopPrice: 73_200,
        takeProfitPrice: 82_000,
        distanceToStopPct: ((76_000 - 73_200) / 73_200) * 100,
        entryDay: '2026-11-26',
        carriedOver: true,
        managedByAutopilot: true,
        updatedAt: FIXED_ISO,
      },
      {
        code: '069500',
        name: 'KODEX 200',
        kind: 'etf',
        qty: 15,
        sellableQty: 15,
        averagePrice: 36_000,
        currentPrice: 36_500,
        highestPrice: 36_800,
        atrValue: 400,
        stopLossPrice: 34_700,
        chandelierStopPrice: 34_200,
        effectiveStopPrice: 34_700,
        takeProfitPrice: 39_000,
        distanceToStopPct: ((36_500 - 34_700) / 34_700) * 100,
        entryDay: '2026-12-01',
        carriedOver: true,
        managedByAutopilot: true,
        updatedAt: FIXED_ISO,
      },
    ],
    dailyClose: null,
    events: [],
    message: '실시간 WebSocket 시세 기반 자율 모의매매 감시 중입니다.',
  });
}

async function attachTelemetryGuards(page: Page) {
  const externalUrls: string[] = [];
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const cspViolations: string[] = [];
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
    if (parsed.pathname.startsWith('/api/kis/') && parsed.pathname !== '/api/kis/ledger') {
      kisCalls.push(parsed.pathname);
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
    async checkClean(options?: { allowSingle429?: boolean }) {
      const currentCsp = await page.evaluate(
        () => (window as unknown as { __cspViolations?: string[] }).__cspViolations ?? [],
      );
      expect(externalUrls, '외부 도메인·CDN·폰트 네트워크 요청은 0건이어야 함').toEqual([]);
      const unexpectedConsoleErrors = options?.allowSingle429
        ? consoleErrors.filter(
            msg => !msg.includes('status of 429 (Too Many Requests)'),
          )
        : consoleErrors;
      expect(unexpectedConsoleErrors, '콘솔 에러 0건').toEqual([]);
      expect(pageErrors, '페이지 미처리 예외 0건').toEqual([]);

      // 기존 index-*.js의 Zod v4 초기 1회 allowsEval() 프로브 외에는 어떤 CSP 위반도 없어야 하며,
      // 특히 AnalystChartWorkbench(lightweight-charts) 청크의 CSP 위반은 반드시 0건이어야 함.
      const chartChunkViolations = currentCsp.filter(v =>
        v.includes('AnalystChartWorkbench'),
      );
      expect(chartChunkViolations, '차트 동적 청크 CSP 위반 0건').toEqual([]);
      const nonZodBootstrapViolations = currentCsp.filter(
        v => !(v.startsWith('script-src:eval:') && v.includes('/assets/index-')),
      );
      expect(nonZodBootstrapViolations, '비-Zod 부트스트랩 CSP 위반 0건').toEqual([]);
      expect(currentCsp.length, '초기 1회 Zod 프로브 외 추가 CSP 위반 0건').toBeLessThanOrEqual(1);
    },
  };
}

test('데스크톱(/paper): 상시 애널리스트 차트·행 전환·양방향 말풍선/브리핑·모달·온디맨드 분봉 격리를 검증한다', async ({
  page,
}) => {
  const guards = await attachTelemetryGuards(page);
  const autopilot = buildAutopilotSnapshot();
  const barsByCode: Record<string, ReturnType<typeof buildBars>> = {
    '005930': buildBars(72_000, 70),
    '000660': buildBars(180_000, 70),
    '069500': buildBars(35_000, 70),
  };

  let intradayMode: 'ok' | 'rate_limit' | 'delayed' = 'ok';
  let releaseDelayedIntraday: (() => void) | null = null;
  let intradayRequests = 0;

  await page.route('**/api/state', route =>
    route.fulfill({ json: { ...snapshot(), autopilot } }),
  );
  await page.route('**/api/kis/ledger', route => route.fulfill({ json: { orders: [] } }));
  await page.route('**/api/chart/symbol**', route => {
    const u = new URL(route.request().url());
    const code = u.searchParams.get('code') ?? '005930';
    const bars = barsByCode[code] ?? [];
    const nameMap: Record<string, string> = {
      '005930': '삼성전자',
      '000660': 'SK하이닉스',
      '069500': 'KODEX 200',
    };
    return route.fulfill({
      json: {
        code,
        name: nameMap[code] ?? code,
        source: 'daily_run',
        adjustment: 'raw',
        asOfDate: bars.at(-1)?.date ?? null,
        barScope: 'prior_confirmed',
        includesSessionDate: false,
        signalBookAligned: true,
        barCount: bars.length,
        truncated: false,
        unadjustedSplitWarning: false,
        bars,
        fills:
          code === '005930'
            ? [
                {
                  tradeDate: bars.at(-8)!.date,
                  side: 'buy',
                  price: 73_000,
                  qty: 10,
                  strategyId: 'donchian_breakout',
                  signalSource: 'autopilot',
                  observedAt: '2026-11-26T09:10:00.000+09:00',
                },
              ]
            : [],
      },
    });
  });

  await page.route('**/api/kis/intraday', async route => {
    intradayRequests += 1;
    const body = route.request().postDataJSON() as { code: string };
    if (intradayMode === 'rate_limit') {
      return route.fulfill({
        status: 429,
        json: { error: 'KIS 호출 한도 초과(429) — 잠시 후 다시 확인하세요.', code: 'kis-rate-limit' },
      });
    }
    if (intradayMode === 'delayed') {
      await new Promise<void>(resolve => {
        releaseDelayedIntraday = resolve;
      });
    }
    return route.fulfill({
      json: {
        code: body.code,
        sessionDate: '20261210',
        clampedHour: '110000',
        observedAt: '2026-12-10T02:00:00.000Z',
        bars: [
          { date: '20261210', time: '090500', open: 36_200, high: 36_400, low: 36_100, close: 36_350, volume: 120_000 },
          { date: '20261210', time: '091000', open: 36_350, high: 36_600, low: 36_300, close: 36_500, volume: 150_000 },
        ],
      },
    });
  });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/paper');

  // 1) 상시 차트 렌더링 + positions[0] 기본 선택 + KIS API 호출 0건
  const chartSection = page.getByTestId('paper-analyst-chart-section');
  await expect(chartSection).toBeVisible();
  await expect(chartSection.getByTestId('analyst-chart-symbol-title')).toContainText('삼성전자');
  await expect(chartSection.getByTestId('analyst-chart-symbol-title')).toContainText('005930');
  await expect(chartSection.getByTestId('analyst-chart-canvas').locator('canvas').first()).toBeVisible();
  await expect(chartSection.getByTestId('analyst-position-diagnosis')).toContainText('손익비');
  await expect(chartSection.getByTestId('analyst-chart-notice')).toContainText('Apache License, Version 2.0');
  expect(guards.kisCalls).toEqual([]);

  // 2) 말풍선(①②③) ↔ 브리핑 카드 양방향 하이라이트 연동
  const card2 = chartSection.getByTestId('analyst-briefing-step-2');
  await card2.click();
  await expect(card2).toHaveAttribute('aria-pressed', 'true');
  await expect(chartSection.locator('[data-testid="analyst-callouts-mirror"] [data-callout-step="2"]')).toHaveClass(/is-active/);

  const callout1 = chartSection.getByTestId('analyst-callout-step-1');
  if ((await callout1.count()) > 0 && (await callout1.isVisible())) {
    await callout1.click();
    await expect(chartSection.getByTestId('analyst-briefing-step-1')).toHaveAttribute('aria-pressed', 'true');
  }

  // 3) 기회 큐 행 클릭 전환 (스크롤 점프 없음, KIS 호출 0건 유지)
  const cockpit = page.locator('#paper-autopilot');
  const activePanel = cockpit.locator('[role="tabpanel"]:not([hidden])');
  const hynixRow = activePanel.locator('tbody tr[data-symbol-code="000660"]');
  await hynixRow.click();
  await expect(chartSection.getByTestId('analyst-chart-symbol-title')).toContainText('SK하이닉스');
  await expect(hynixRow).toHaveAttribute('data-selected-symbol', 'true');
  expect(guards.kisCalls).toEqual([]);

  // 4) 자율 방어 포지션 탭에서 키보드 Enter로 KODEX 200 선택 전환
  await cockpit.getByRole('tab', { name: /자율 방어 포지션/ }).click();
  const kodexRow = activePanel.locator('tbody tr[data-symbol-code="069500"]');
  await kodexRow.focus();
  await page.keyboard.press('Enter');
  await expect(chartSection.getByTestId('analyst-chart-symbol-title')).toContainText('KODEX 200');
  expect(guards.kisCalls).toEqual([]);

  // 5) 전체화면 확대 모달 열기 + Nit-3 Tab/Shift+Tab 포커스 트랩 + Esc 닫기 + 포커스 복귀
  const fullscreenBtn = chartSection.getByTestId('analyst-fullscreen-btn');
  await fullscreenBtn.click();
  const modal = page.getByTestId('analyst-chart-fullscreen-modal');
  await expect(modal).toBeVisible();
  const modalCloseBtn = modal.getByRole('button', { name: '전체화면 차트 닫기' });
  await expect(modalCloseBtn).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  const stayedInsideModal = await modal.evaluate(el => el.contains(document.activeElement));
  expect(stayedInsideModal).toBe(true);
  await page.keyboard.press('Tab');
  await expect(modalCloseBtn).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(modal).toHaveCount(0);
  await expect(fullscreenBtn).toBeFocused();

  // 6) 장중 분봉 온디맨드 전환(1회 호출) → 429 오류 격리 → 지연 응답 종목 전환 폐기
  expect(intradayRequests).toBe(0);
  await chartSection.getByTestId('analyst-tab-intraday').click();
  await expect.poll(() => intradayRequests).toBe(1);
  await expect(chartSection.getByTestId('analyst-chart-meta')).toContainText('장중 체결 분봉');

  // 의도적 429 테스트 전까지 콘솔 오류 0건 선검증
  await guards.checkClean();

  // 삼성전자로 전환하면 즉시 일봉 복귀 + 분봉 429 오류 패널 내부 격리
  await activePanel.locator('tbody tr[data-symbol-code="005930"]').click();
  await expect(chartSection.getByTestId('analyst-tab-daily')).toHaveAttribute('aria-selected', 'true');
  intradayMode = 'rate_limit';
  const reqCountBefore429 = intradayRequests;
  await chartSection.getByTestId('analyst-tab-intraday').click();
  await expect(chartSection.getByTestId('analyst-intraday-error')).toContainText('429');
  expect(intradayRequests).toBe(reqCountBefore429 + 1);

  // Minor-2: 429 실패 직후 일봉→장중 분봉 빠른 탭 왕복 시 3초 쿨다운이 우회되지 않아 추가 호출 0건
  await chartSection.getByTestId('analyst-tab-daily').click();
  await expect(chartSection.getByTestId('analyst-tab-daily')).toHaveAttribute('aria-selected', 'true');
  await chartSection.getByTestId('analyst-tab-intraday').click();
  expect(intradayRequests).toBe(reqCountBefore429 + 1);

  // 상위 관제판의 즉시 해제 버튼은 여전히 정상 활성화 유지
  await expect(cockpit.getByRole('button', { name: '자율 모의매매 즉시 해제', exact: true })).toBeEnabled();

  // 지연된 분봉 응답 중 종목 전환 → 늦은 응답 폐기 & 일봉 유지
  intradayMode = 'delayed';
  await cockpit.getByRole('tab', { name: /포착된 기회 큐/ }).click();
  await activePanel.locator('tbody tr[data-symbol-code="000660"]').click();
  await expect(chartSection.getByTestId('analyst-chart-symbol-title')).toContainText('SK하이닉스');
  await chartSection.getByTestId('analyst-tab-intraday').click();
  await expect.poll(() => releaseDelayedIntraday !== null).toBe(true);
  await cockpit.getByRole('tab', { name: /자율 방어 포지션/ }).click();
  await activePanel.locator('tbody tr[data-symbol-code="069500"]').click();
  releaseDelayedIntraday!();
  await expect(chartSection.getByTestId('analyst-chart-symbol-title')).toContainText('KODEX 200');
  await expect(chartSection.getByTestId('analyst-tab-daily')).toHaveAttribute('aria-selected', 'true');
  await expect(chartSection.getByTestId('analyst-intraday-error')).toHaveCount(0);

  await guards.checkClean({ allowSingle429: true });
});

test('미수집(not_collected) 및 충돌(conflict) 상태가 합성 데이터 없이 격리 배너로 표시되고, 모바일(390×844) 세로 스택·가로 오버플로 0px·44px 타깃을 보장한다', async ({
  page,
}) => {
  const guards = await attachTelemetryGuards(page);
  const autopilot = buildAutopilotSnapshot();
  let mode: 'not_collected' | 'conflict' | 'bars' = 'not_collected';

  await page.route('**/api/state', route =>
    route.fulfill({ json: { ...snapshot(), autopilot } }),
  );
  await page.route('**/api/kis/ledger', route => route.fulfill({ json: { orders: [] } }));
  await page.route('**/api/chart/symbol**', route => {
    const code = new URL(route.request().url()).searchParams.get('code') ?? '005930';
    if (mode === 'not_collected' || mode === 'conflict') {
      return route.fulfill({
        json: {
          code,
          name: code === '005930' ? '삼성전자' : code,
          source: 'none',
          adjustment: 'raw',
          asOfDate: null,
          barScope: 'none',
          includesSessionDate: false,
          signalBookAligned: false,
          barCount: 0,
          truncated: false,
          unadjustedSplitWarning: false,
          reason: mode,
          bars: [],
          fills: [],
        },
      });
    }
    const bars = buildBars(72_000, 65);
    return route.fulfill({
      json: {
        code,
        name: '삼성전자',
        source: 'daily_run',
        adjustment: 'raw',
        asOfDate: bars.at(-1)!.date,
        barScope: 'prior_confirmed',
        includesSessionDate: false,
        signalBookAligned: true,
        barCount: bars.length,
        truncated: false,
        unadjustedSplitWarning: false,
        bars,
        fills: [],
      },
    });
  });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/paper');

  const chartSection = page.getByTestId('paper-analyst-chart-section');
  await expect(chartSection.getByTestId('analyst-daily-not-collected')).toBeVisible();
  await expect(chartSection.getByTestId('analyst-chart-canvas')).toHaveCount(0);

  mode = 'conflict';
  await chartSection.getByTestId('analyst-refresh-btn').click();
  await expect(chartSection.getByTestId('analyst-daily-conflict')).toBeVisible();

  mode = 'bars';
  await chartSection.getByTestId('analyst-refresh-btn').click();
  await expect(chartSection.getByTestId('analyst-chart-canvas').locator('canvas').first()).toBeVisible();

  // 모바일 390px: 가로 오버플로 0px + 브리핑 패널이 차트 아래로 세로 스택 + 전 버튼 >= 44x44
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);

  const chartBox = await chartSection.locator('.ac-chart-col').boundingBox();
  const briefingBox = await chartSection.locator('.ac-briefing-col').boundingBox();
  expect(chartBox).not.toBeNull();
  expect(briefingBox).not.toBeNull();
  expect(briefingBox!.y).toBeGreaterThanOrEqual(chartBox!.y + chartBox!.height - 4);

  const touchViolations = await chartSection.evaluate(root => {
    const nodes = [...root.querySelectorAll<HTMLElement>('button, a')];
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
});
