import { expect, test, type Page } from '@playwright/test';
import { snapshot } from '../snapshot';
import { addDays, type DailyRun, type StoredBar } from '../../shared/market-data';

const RUN_ID = 'b3d5c8a1-4f72-4c1a-9e52-81d3f4a6b701';
const COLLECTED_RUN_ID = 'c4e6d9b2-5a83-4d2b-8f63-92e4a5b7c812';

/** 테스트용 결정론적 KODEX 200 (069500) 일봉 데이터셋 (`2025-08-29` ~ `2026-12-03`). */
function buildKodexFixture(runId = RUN_ID): { run: DailyRun; bars: StoredBar[] } {
  const bars: StoredBar[] = [];
  let cursor = '20250829';
  let price = 34_500;
  let idx = 0;

  while (cursor <= '20261203') {
    const [y, m, d] = [
      Number(cursor.slice(0, 4)),
      Number(cursor.slice(4, 6)),
      Number(cursor.slice(6, 8)),
    ];
    const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
    if (dow !== 0 && dow !== 6) {
      const drift = Math.sin(idx * 0.27) * 380 + (idx % 4 === 0 ? 290 : -70) + 35;
      const open = Math.round(price / 5) * 5;
      const close = Math.max(10_000, Math.round((open + drift) / 5) * 5);
      const high = Math.max(open, close) + 195 + (idx % 3) * 85;
      const low = Math.min(open, close) - (115 + (idx % 2) * 55);
      bars.push({
        date: cursor,
        code: '069500',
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
      idx += 1;
    }
    cursor = addDays(cursor, 1);
  }

  const run: DailyRun = {
    id: runId,
    code: '069500',
    from: '20250829',
    to: '20261203',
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
      phase: 'ready',
      complete: true,
      observedAt: '2026-12-05T07:00:00.000Z',
      lastSuccessAt: '2026-12-05T07:00:00.000Z',
      staleAfterMs: 86_400_000,
      pages: 6,
      error: null,
    },
    quality: {
      state: 'unverified',
      missingDates: [],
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
  const fixture = buildKodexFixture();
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

  // 1) /backtest 상단 헤더 바로가기 및 좌측 사이드바 서브 메뉴 확인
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

  // 2) 저장된 069500 수정주가 일봉 자동 로드 및 7개 섹션 렌더링 확인 (POST 0건)
  await expect(page.getByLabel('저장된 수집 데이터 선택')).toHaveValue(fixture.run.id);
  const verdict = page.getByRole('status', { name: '수익성 종합 판정' });
  await expect(verdict).toBeVisible();
  await expect(verdict).toContainText('평가 거래일');
  await expect(verdict).toContainText('사전 워밍업');

  await expect(page.getByRole('article', { name: /단순 보유/ })).toBeVisible();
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

  // 3) 섹션 7 체결 로그 탭 키보드(ArrowRight / ArrowLeft) 접근성 확인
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

  // 4) 비용 프리셋 및 세부 입력 변경 시 서버 재호출 없이 즉시 재계산 검증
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

  // 5) 데스크톱(1440×900) 및 모바일(390×844) 가로 오버플로 0px 검증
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

test('저장 일봉이 없을 때 원클릭 KIS 수정주가 수집(start -> step 반복 -> 로드) 및 오류 안내 배너가 정상 동작한다', async ({
  page,
}) => {
  const collected = buildKodexFixture(COLLECTED_RUN_ID);
  let storedRuns: DailyRun[] = [];
  let stepCalls = 0;
  let shouldFailStart = true;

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

  // 1) KIS 오류 시 친절한 안내 배너 및 복구 링크 노출 확인
  const collectBtn = page.getByRole('button', {
    name: 'KIS 수정주가 일봉 원클릭 수집 및 리서치 실행',
  });
  await collectBtn.click();
  const alertBox = page.locator('.wr-alert-box');
  await expect(alertBox).toContainText('KIS 모의 토큰 인증을 확인할 수 없습니다.');
  await expect(
    alertBox.getByRole('link', { name: /연결·설정 화면에서 KIS 상태 확인/ }),
  ).toHaveAttribute('href', '/settings');

  // 2) 복구 후 원클릭 수집 재실행 -> 2회 step 후 자동 리서치 화면 전환 확인
  shouldFailStart = false;
  await collectBtn.click();
  await expect(page.getByRole('status', { name: '수익성 종합 판정' })).toBeVisible();
  expect(stepCalls).toBe(2);
  await expect(page.getByLabel('저장된 수집 데이터 선택')).toHaveValue(collected.run.id);
});

test('기기 시계 왜곡(2030년)에서도 서버 관측 시각으로 수집 종료일을 클램프하며 수집 중단 버튼과 모바일 메뉴 이동이 정상 동작한다', async ({
  page,
}) => {
  // 브라우저 벽시계를 2030년으로 왜곡해도 기본 입력 상수(2026-01-01~2026-11-30)와 서버 시각 기준 클램프가 유지되어야 함
  const skewedEpoch = Date.UTC(2030, 5, 15, 3, 0, 0);
  await page.clock.install({ time: skewedEpoch });

  const collected = buildKodexFixture(COLLECTED_RUN_ID);
  const state = snapshot();
  // 서버 시각: 2026-12-02 10:00 KST (장중 -> 마감 전이므로 최대 수집 허용일은 전일 20261201로 클램프되어야 함!)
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

  // 모바일 390×844에서 햄버거 메뉴로 /backtest/williams 진입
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
  expect(postedWindow).toEqual({ from: '20250829', to: '20261201' });

  await stopBtn.click();
  releaseStep();
  await expect(page.locator('.wr-progress-box')).toContainText('중단했습니다');

  // 헤더 '일반 백테스트' 버튼으로 복귀
  await page.locator('.title-actions').getByRole('link', { name: '일반 백테스트' }).click();
  await expect(page).toHaveURL(/\/backtest$/);
});
