import { expect, test, type Page } from '@playwright/test';
import { snapshot } from '../snapshot';

async function setPageVisibility(page: Page, state: 'visible' | 'hidden') {
  await page.evaluate(nextState => {
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: nextState,
    });
    document.dispatchEvent(new Event('visibilitychange'));
  }, state);
}

test('production dist renders core screens without console.error, pageerror, or 404 assets', async ({ page }) => {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const notFoundResponses: string[] = [];

  page.on('console', msg => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', err => {
    pageErrors.push(err.message);
  });
  page.on('response', res => {
    if (res.status() === 404) {
      notFoundResponses.push(`${res.status()} ${res.url()}`);
    }
  });

  const routes = [
    { path: '/dashboard', heading: '대시보드.' },
    { path: '/risk?env=kis', heading: '위험관리.' },
    { path: '/portfolio', heading: '포트폴리오.' },
    { path: '/strategies?tab=evolution', heading: '전략 스튜디오.' },
    { path: '/orders', heading: '주문·체결.' },
  ];

  for (const route of routes) {
    await page.goto(route.path);
    await expect(page.getByRole('heading', { name: route.heading, exact: true })).toBeVisible();
    await expect(page.locator('.connection-link')).toHaveText('로컬 서버 연결');
  }

  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
  expect(notFoundResponses).toEqual([]);
});

test('/risk keeps /api/morning at 1 request across repeated 3s status.observedAt polls and refreshes on real revision change', async ({ page }) => {
  await page.clock.install();
  const state = snapshot();
  const baseObserved = Date.parse(state.status.observedAt!);
  const seoulDay = new Date(baseObserved + 9 * 3_600_000).toISOString().slice(0, 10);
  const seoulCompact = seoulDay.replaceAll('-', '');

  state.connection.connected = true;
  state.connection.configured = true;
  state.connection.status = {
    ...state.connection.status,
    phase: 'ready',
    complete: true,
    observedAt: new Date(baseObserved).toISOString(),
    lastSuccessAt: new Date(baseObserved).toISOString(),
    pages: 1,
  };
  state.connection.balance = { cash: 900_000, totalEquity: 900_000, positions: [] };
  state.paperRisk = {
    day: seoulCompact,
    baselineEquity: 1_000_000,
    unresolvedCount: 0,
    orders: { observedAt: new Date(baseObserved).toISOString(), rows: [] },
  };

  let stateCount = 0;
  let morningCount = 0;
  await page.route('**/api/state', route => {
    stateCount += 1;
    const nextIso = new Date(baseObserved + stateCount * 3_000).toISOString();
    state.status.observedAt = nextIso;
    state.status.lastSuccessAt = nextIso;
    return route.fulfill({ json: state });
  });
  await page.route('**/api/morning', route => {
    morningCount += 1;
    return route.fulfill({
      json: {
        report: { id: 'rep-perf', day: seoulDay, dailyLoss: 200_000, equity: 1_000_000, approvedAt: new Date(baseObserved).toISOString() },
        run: { armed: true, buyId: 'rep-perf' },
        signals: [],
      },
    });
  });

  await page.goto('/risk?env=kis');
  await expect.poll(() => morningCount).toBe(1);
  await expect(page.getByRole('heading', { name: '위험관리.', exact: true })).toBeVisible();

  // 4회 연속 3초 폴링(12초): status.observedAt만 계속 갱신되고 state.revision 불변 → /api/morning 1회 유지
  for (let i = 0; i < 4; i++) {
    const polled = page.waitForResponse('**/api/state');
    await page.clock.fastForward(3_000);
    await polled;
  }
  expect(stateCount).toBeGreaterThanOrEqual(5);
  expect(morningCount).toBe(1);

  // 실제 상태 변경(state.revision++) 발생 시 /api/morning 1회 재조회
  state.revision += 1;
  const morningRefreshed = page.waitForResponse('**/api/morning');
  await page.clock.fastForward(3_000);
  await morningRefreshed;
  expect(morningCount).toBe(2);
});

test('App and Dashboard pause /api/state and /api/morning while hidden and resync once on visible return', async ({ page }) => {
  await page.clock.install();
  const state = snapshot();
  const baseMs = Date.parse(state.status.observedAt!);
  let tickStep = 0;
  let stateCount = 0;
  let morningCount = 0;

  await page.route('**/api/state', route => {
    stateCount += 1;
    tickStep += 1;
    const iso = new Date(baseMs + tickStep * 3_000).toISOString();
    state.status.observedAt = iso;
    state.status.lastSuccessAt = iso;
    return route.fulfill({ json: state });
  });
  await page.route('**/api/morning', route => {
    morningCount += 1;
    return route.fulfill({ json: { report: null, signals: [] } });
  });

  await page.goto('/dashboard');
  await expect(page.locator('.connection-link')).toHaveText('로컬 서버 연결');
  await expect.poll(() => morningCount).toBe(1);

  // 숨김 탭 전환 후 25초 경과: /api/state 및 /api/morning 추가 요청 0건
  await setPageVisibility(page, 'hidden');
  const stateBeforeHidden = stateCount;
  const morningBeforeHidden = morningCount;

  await page.clock.fastForward(25_000);
  expect(stateCount).toBe(stateBeforeHidden);
  expect(morningCount).toBe(morningBeforeHidden);

  // 탭 복귀 시 /api/state 1회 + /api/morning 1회 즉시 재동기화
  const stateResume = page.waitForResponse('**/api/state');
  const morningResume = page.waitForResponse('**/api/morning');
  await setPageVisibility(page, 'visible');
  await Promise.all([stateResume, morningResume]);

  expect(stateCount).toBe(stateBeforeHidden + 1);
  expect(morningCount).toBe(morningBeforeHidden + 1);

  // 복귀 후 정상 폴링 재개 확인(3초 뒤 /api/state, 10초 뒤 /api/morning)
  const nextState = page.waitForResponse('**/api/state');
  await page.clock.fastForward(3_000);
  await nextState;
  expect(stateCount).toBe(stateBeforeHidden + 2);
});

test('MorningPortfolio pauses 10s /api/morning polling while hidden and resyncs once on visible return', async ({ page }) => {
  await page.clock.install();
  const state = snapshot();
  const baseMs = Date.parse(state.status.observedAt!);
  let tickStep = 0;
  let morningCount = 0;

  await page.route('**/api/state', route => {
    tickStep += 1;
    const iso = new Date(baseMs + tickStep * 3_000).toISOString();
    state.status.observedAt = iso;
    state.status.lastSuccessAt = iso;
    return route.fulfill({ json: state });
  });
  await page.route('**/api/morning*', route => {
    morningCount += 1;
    return route.fulfill({ json: { report: null, signals: [] } });
  });

  await page.goto('/portfolio?environment=kis-paper');
  await expect(page.getByRole('heading', { name: '포트폴리오.', exact: true })).toBeVisible();
  await expect.poll(() => morningCount).toBe(1);

  await setPageVisibility(page, 'hidden');
  const countAtHide = morningCount;

  await page.clock.fastForward(25_000);
  expect(morningCount).toBe(countAtHide);

  const resumed = page.waitForResponse('**/api/morning*');
  await setPageVisibility(page, 'visible');
  await resumed;
  expect(morningCount).toBe(countAtHide + 1);
});

test('EvolutionTab pauses 350ms active run polling while hidden and immediately fetches once on visible return', async ({ page }) => {
  await page.clock.install();
  const state = snapshot();
  const baseMs = Date.parse(state.status.observedAt!);
  let tickStep = 0;
  let detailCount = 0;
  let eventsCount = 0;

  const runningRun = {
    id: 'run-perf-active-1',
    revision: 1,
    datasetId: 'synthetic-regime-benchmark',
    mode: 'evolution',
    budgetPreset: 'quick',
    seed: '42',
    state: 'running',
    createdAt: new Date(baseMs).toISOString(),
    updatedAt: new Date(baseMs).toISOString(),
    startedAt: new Date(baseMs).toISOString(),
    finishedAt: null,
    progress: {
      completedTrials: 1,
      totalTrials: 10,
      generation: 1,
      championGenomeId: null,
      bestScore: null,
    },
    summary: null,
    error: null,
  };

  await page.route('**/api/state', route => {
    tickStep += 1;
    const iso = new Date(baseMs + tickStep * 3_000).toISOString();
    state.status.observedAt = iso;
    state.status.lastSuccessAt = iso;
    return route.fulfill({ json: state });
  });
  await page.route('**/api/research/overview', route =>
    route.fulfill({
      json: {
        ok: true,
        datasets: [],
        counts: { totalGenomes: 0, totalRuns: 1, activeRuns: 1, totalArenaSessions: 0, totalCandidates: 0 },
        nCumulative: 1,
        topChampions: [],
        latestRsi: null,
      },
    }),
  );
  await page.route('**/api/research/datasets', route => route.fulfill({ json: { ok: true, datasets: [] } }));
  await page.route('**/api/research/genomes*', route => route.fulfill({ json: { ok: true, genomes: [] } }));
  await page.route('**/api/research/rsi-runs', route => route.fulfill({ json: { ok: true, runs: [] } }));
  await page.route('**/api/research/runs', route => route.fulfill({ json: { ok: true, runs: [runningRun] } }));
  await page.route('**/api/research/runs/run-perf-active-1', route => {
    detailCount += 1;
    return route.fulfill({ json: { ok: true, run: runningRun, trials: [] } });
  });
  await page.route('**/api/research/runs/run-perf-active-1/events*', route => {
    eventsCount += 1;
    return route.fulfill({ json: { ok: true, events: [], lastSeq: 0 } });
  });

  await page.goto('/strategies?tab=evolution&run=run-perf-active-1');
  await expect(page.getByRole('tab', { name: '진화 랩' })).toHaveAttribute('aria-selected', 'true');
  await expect.poll(() => detailCount).toBeGreaterThanOrEqual(1);
  await expect.poll(() => eventsCount).toBeGreaterThanOrEqual(1);

  // 활성 상태에서 350ms 폴링 동작 확인
  const detailBeforePoll = detailCount;
  const polledDetail = page.waitForResponse('**/api/research/runs/run-perf-active-1');
  await page.clock.fastForward(400);
  await polledDetail;
  expect(detailCount).toBeGreaterThan(detailBeforePoll);

  // hidden 전환 후 3,000ms 동안 추가 폴링 0건
  await setPageVisibility(page, 'hidden');
  const detailAtHide = detailCount;
  const eventsAtHide = eventsCount;
  await page.clock.fastForward(3_000);
  expect(detailCount).toBe(detailAtHide);
  expect(eventsCount).toBe(eventsAtHide);

  // visible 복귀 시 즉시 1회 조회 재개
  const resumedDetail = page.waitForResponse('**/api/research/runs/run-perf-active-1');
  const resumedEvents = page.waitForResponse('**/api/research/runs/run-perf-active-1/events*');
  await setPageVisibility(page, 'visible');
  await Promise.all([resumedDetail, resumedEvents]);
  expect(detailCount).toBe(detailAtHide + 1);
  expect(eventsCount).toBe(eventsAtHide + 1);
});

test('/risk recovers from initial /api/morning 503 via manual retry button and refreshes when 1,000-cap events roll over', async ({ page }) => {
  await page.clock.install();
  const state = snapshot();
  const baseObserved = Date.parse(state.status.observedAt!);
  const seoulDay = new Date(baseObserved + 9 * 3_600_000).toISOString().slice(0, 10);
  const seoulCompact = seoulDay.replaceAll('-', '');

  state.connection.connected = true;
  state.connection.configured = true;
  state.connection.status = {
    ...state.connection.status,
    phase: 'ready',
    complete: true,
    observedAt: new Date(baseObserved).toISOString(),
    lastSuccessAt: new Date(baseObserved).toISOString(),
    pages: 1,
  };
  state.connection.balance = { cash: 900_000, totalEquity: 900_000, positions: [] };
  state.paperRisk = {
    day: seoulCompact,
    baselineEquity: 1_000_000,
    unresolvedCount: 0,
    orders: { observedAt: new Date(baseObserved).toISOString(), rows: [] },
  };
  // 1,000건 상한 포화 상태 구성(최신 우선 정렬)
  state.events = Array.from({ length: 1000 }, (_, idx) => ({
    id: `paper:evt-${1000 - idx}`,
    time: new Date(baseObserved - idx * 1000).toISOString(),
    level: 'info' as const,
    title: '일반 이벤트',
    detail: `detail-${1000 - idx}`,
    read: true,
    environment: 'kis-paper' as const,
  }));

  let stateCount = 0;
  let morningCount = 0;
  let morningStatusCode = 503;

  await page.route('**/api/state', route => {
    stateCount += 1;
    const nextIso = new Date(baseObserved + stateCount * 3_000).toISOString();
    state.status.observedAt = nextIso;
    state.status.lastSuccessAt = nextIso;
    return route.fulfill({ json: state });
  });
  await page.route('**/api/morning', route => {
    morningCount += 1;
    if (morningStatusCode !== 200) {
      return route.fulfill({ status: morningStatusCode, json: { error: 'transient morning failure' } });
    }
    return route.fulfill({
      json: {
        report: { id: 'rep-recover', day: seoulDay, dailyLoss: 200_000, equity: 1_000_000, approvedAt: new Date(baseObserved).toISOString() },
        run: { armed: true, buyId: 'rep-recover' },
        signals: [],
      },
    });
  });

  // 1) 초기 /api/morning 503 실패 시 Fail-Closed 문구 + 수동 재시도 버튼 표시
  await page.goto('/risk?env=kis');
  await expect.poll(() => morningCount).toBe(1);
  const retryButton = page.getByRole('button', { name: '장전 상태 다시 확인', exact: true });
  await expect(retryButton).toBeVisible();

  // 자동 무한 재시도 금지: 3초 폴링 2회 동안 state.revision·events 불변이면 /api/morning 1회 유지
  for (let i = 0; i < 2; i++) {
    const polled = page.waitForResponse('**/api/state');
    await page.clock.fastForward(3_000);
    await polled;
  }
  expect(morningCount).toBe(1);

  // 2) 사용자 수동 재시도 클릭 → state.revision 불변이어도 reloadToken 증가로 재조회 및 복구
  morningStatusCode = 200;
  const recovered = page.waitForResponse('**/api/morning');
  await retryButton.click();
  await recovered;
  expect(morningCount).toBe(2);
  await expect(retryButton).toHaveCount(0);
  await expect(page.getByRole('region', { name: '위험관리 및 주문 게이트 종합 진단 허브' })).toContainText('장전 운용 계획 병행');

  // 3) 1,000건 상한 포화 상태에서 가장 오래된 1건 탈락 + 신규 1건 유입(events.length === 1000, state.revision 불변)
  state.events = [
    {
      id: 'paper:evt-1001',
      time: new Date(baseObserved + 30_000).toISOString(),
      level: 'info',
      title: '신규 감사 이벤트',
      detail: 'rolling-cap-new-event',
      read: false,
      environment: 'kis-paper',
    },
    ...state.events.slice(0, 999),
  ];
  expect(state.events.length).toBe(1000);
  const refreshedAfterRollover = page.waitForResponse('**/api/morning');
  await page.clock.fastForward(3_000);
  await refreshedAfterRollover;
  expect(morningCount).toBe(3);

  // 4) 롤오버 후 다시 status.observedAt만 변하는 3초 폴링에서는 추가 호출 0건
  const steadyPoll = page.waitForResponse('**/api/state');
  await page.clock.fastForward(3_000);
  await steadyPoll;
  expect(morningCount).toBe(3);
});

test('App fast visible -> hidden -> visible transition cancels stale resume and applies only newer response', async ({ page }) => {
  const initialState = snapshot();
  const baseMs = Date.parse(initialState.status.observedAt!);
  let requestSeq = 0;
  let releaseFirstResume!: () => void;
  const firstResumeGate = new Promise<void>(resolve => {
    releaseFirstResume = resolve;
  });
  let secondResumeRequested!: () => void;
  const secondResumeSeen = new Promise<void>(resolve => {
    secondResumeRequested = resolve;
  });

  await page.route('**/api/morning', route => route.fulfill({ json: { report: null, signals: [] } }));
  await page.route('**/api/state', async route => {
    requestSeq += 1;
    const seq = requestSeq;
    const iso = new Date(baseMs + seq * 3_000).toISOString();
    if (seq === 1) {
      const s1 = structuredClone(initialState);
      s1.revision = 10;
      s1.status.observedAt = iso;
      s1.status.lastSuccessAt = iso;
      await route.fulfill({ json: s1 });
      return;
    }
    if (seq === 2) {
      // 첫 번째 복귀 요청: 느린 네트워크 시뮬레이션(구 상태 halted=true)
      await firstResumeGate;
      const stale = structuredClone(initialState);
      stale.revision = 11;
      stale.risk.halted = true;
      stale.status.observedAt = iso;
      stale.status.lastSuccessAt = iso;
      await route.fulfill({ json: stale }).catch(() => {});
      return;
    }
    // 두 번째 복귀 요청: 최신 상태(halted=false, 높은 revision)
    secondResumeRequested();
    const fresh = structuredClone(initialState);
    fresh.revision = 12;
    fresh.risk.halted = false;
    fresh.status.observedAt = iso;
    fresh.status.lastSuccessAt = iso;
    await route.fulfill({ json: fresh });
  });

  await page.goto('/dashboard');
  await expect(page.locator('.connection-link')).toHaveText('로컬 서버 연결');
  expect(requestSeq).toBe(1);

  // 숨김 → 1차 복귀(요청 #2 in-flight 시작)
  await setPageVisibility(page, 'hidden');
  const firstReq = page.waitForRequest('**/api/state');
  await setPageVisibility(page, 'visible');
  await firstReq;
  expect(requestSeq).toBe(2);

  // 요청 #2가 아직 미결인 상태에서 즉시 hidden → visible 재전환: 요청 #3이 건너뛰어지지 않고 발행되어야 함
  await setPageVisibility(page, 'hidden');
  await setPageVisibility(page, 'visible');
  await secondResumeSeen;
  expect(requestSeq).toBeGreaterThanOrEqual(3);

  // 최신 요청 #3 반영 확인 후 뒤늦게 요청 #2 해소: 구 상태(halted=true)로 절대 되돌아가면 안 됨
  await expect(page.getByRole('status', { name: '긴급정지 상태' })).toContainText('긴급정지 꺼짐');
  releaseFirstResume();
  await page.waitForTimeout(150);
  await expect(page.getByRole('status', { name: '긴급정지 상태' })).toContainText('긴급정지 꺼짐');
});
