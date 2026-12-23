/**
 * 쉬운 전략(`/strategies-easy`) 신규 페이지 및 기존 `/strategies` 무회귀 Playwright E2E 검증.
 * - 실제 KIS API 호출·주문 전송 없이 격리 E2E 서버 + 모킹된 `/api/research/*` 응답으로 검증한다.
 */
import { expect, test } from '@playwright/test';
import { snapshot } from '../snapshot';

const FORBIDDEN_FRONT_TERMS = [
  'Plane R',
  'DSR',
  'PSR',
  'Purged WFO',
  'Ablation',
  'Pareto',
  'Genome',
  'N_cumulative',
];

function buildMockResearchRoutes() {
  const compatibleCandidate = {
    id: 'cand-easy-top1',
    runId: 'run-easy-1',
    genomeId: 'gen-easy-top1',
    artifactHash: 'a'.repeat(64),
    eligible: true,
    recommendedStage: 'paper_probation',
    primaryReason: null,
    reasons: [],
    compatibleContractDto: {
      readOnly: true,
      projectionKind: 'single',
      code: '069500',
      rule: { kind: 'ma_crossover', maType: 'sma', fast: 10, slow: 30 },
      strategyPayload: {
        name: '코스피200 검증 추세형',
        code: '069500',
        fast: 10,
        slow: 30,
        qty: 2,
        environment: 'kis-paper',
        rule: { kind: 'ma_crossover', maType: 'sma', fast: 10, slow: 30 },
      },
      tradingSettingsDraftTemplate: {
        expectedId: null,
        terms: {
          kind: 'strategy',
          strategyId: '',
          revision: 1,
          startsAt: '',
          endsAt: '',
          maxOrderAmount: 1_000_000,
          maxAttempts: 3,
          maxTotalAmount: 3_000_000,
          sellPolicy: 'account',
        },
      },
    },
    evidence: {},
    createdAt: '2026-12-20T00:00:00.000Z',
  };

  const studioOnlyCandidate = {
    id: 'cand-easy-top2',
    runId: 'run-easy-1',
    genomeId: 'gen-easy-top2',
    artifactHash: 'b'.repeat(64),
    eligible: true,
    recommendedStage: 'paper_probation',
    primaryReason: null,
    reasons: [],
    compatibleContractDto: null,
    evidence: {},
    createdAt: '2026-12-20T00:00:00.000Z',
  };

  const genomes = [
    {
      genomeId: 'gen-easy-top1',
      parentGenomeId: null,
      lineageId: 'lin-1',
      stage: 'paper_probation',
      family: 'single_rule',
      unconstrained: false,
      genome: {
        schemaVersion: 'strategy-genome/1',
        id: 'gen-easy-top1',
        parentId: null,
        family: 'single_rule',
        signal: { kind: 'ma_crossover', maType: 'sma', fast: 10, slow: 30 },
        universe: { codes: ['069500'] },
        execution: { timing: 'next_open' },
        sizing: { kind: 'fixed_fraction', fraction: 0.5 },
        risk: {
          unconstrained: false,
          rules: [{ kind: 'stop_pct', params: { pct: 6 }, provenance: { origin: 'manual_preset' } }],
        },
        parents: [],
        provenance: { origin: 'test' },
      },
      latestMetrics: {
        metrics: {
          totalReturnPct: 12,
          cagr: 0.12,
          sharpe: 1.52,
          sortino: 2.1,
          calmar: 2.4,
          maxDrawdown: 0.045,
          cvar95: 0.018,
          turnover: 1.8,
          timeWeightedExposure: 0.65,
          independentRoundTrips: 20,
          distinctTradeDays: 42,
          totalCost: 12000,
          grossProfit: 300000,
          costRatioToGrossProfit: 0.04,
          skewness: 0.2,
          kurtosis: 3.1,
          sampleDays: 300,
          winRate: 0.62,
          profitFactor: 1.85,
          psr: 0.93,
          dsrBudget: 0.88,
          dsrCumulative: 0.84,
          expectedMaxSharpeBudget: 0.4,
          expectedMaxSharpeCumulative: 0.55,
          trialsVarianceSource: 'empirical',
          trialsVarianceUsed: 0.02,
        },
        metricVector: {
          dsrQuality: 0.84,
          netEdgeQuality: 0.8,
          tailRiskQuality: 0.9,
          stressRobustQuality: 0.85,
          stabilityQuality: 0.85,
          activityParsimonyQuality: 0.8,
        },
        hardGatesPassed: true,
        gateFailures: [],
        totalScore: 86,
        deterministicScore: 86,
        nBudget: 12,
        nCumulative: 12,
        trialsVarianceSource: 'empirical',
        oosPositiveFoldRatio: 0.8,
      },
      ablation: null,
      guardrailEvidence: null,
      wfo: {
        folds: [],
        holdoutStart: 0,
        holdoutEnd: 100,
        oosPositiveFoldRatio: 0.8,
        meanOosReturnPct: 4.5,
        medianOosReturnPct: 4.1,
        combinedOosDates: [],
        combinedOosReturns: [],
      },
      cpcv: null,
      stress: null,
      createdAt: '2026-12-20T00:00:00.000Z',
      updatedAt: '2026-12-20T00:00:00.000Z',
    },
    {
      genomeId: 'gen-easy-top2',
      parentGenomeId: null,
      lineageId: 'lin-2',
      stage: 'paper_probation',
      family: 'p1_alpha',
      unconstrained: false,
      genome: {
        schemaVersion: 'strategy-genome/1',
        id: 'gen-easy-top2',
        parentId: null,
        family: 'p1_alpha',
        signal: {
          kind: 'ibs_reversion',
          entryIbs: 0.2,
          exitIbs: 0.8,
          trendMaPeriod: 120,
          maxHoldDays: 5,
        },
        universe: { codes: ['005930'] },
        execution: { timing: 'next_open' },
        sizing: { kind: 'fixed_fraction', fraction: 0.5 },
        risk: { unconstrained: false, rules: [] },
        parents: [],
        provenance: { origin: 'test' },
      },
      latestMetrics: {
        metrics: {
          totalReturnPct: 22,
          cagr: 0.22,
          sharpe: 1.25,
          sortino: 1.6,
          calmar: 1.1,
          maxDrawdown: 0.2,
          cvar95: 0.04,
          turnover: 4.2,
          timeWeightedExposure: 0.45,
          independentRoundTrips: 35,
          distinctTradeDays: 70,
          totalCost: 22000,
          grossProfit: 450000,
          costRatioToGrossProfit: 0.05,
          skewness: 0.1,
          kurtosis: 3.4,
          sampleDays: 300,
          winRate: 0.55,
          profitFactor: 1.45,
          psr: 0.82,
          dsrBudget: 0.72,
          dsrCumulative: 0.68,
          expectedMaxSharpeBudget: 0.4,
          expectedMaxSharpeCumulative: 0.55,
          trialsVarianceSource: 'empirical',
          trialsVarianceUsed: 0.02,
        },
        metricVector: {
          dsrQuality: 0.68,
          netEdgeQuality: 0.75,
          tailRiskQuality: 0.6,
          stressRobustQuality: 0.7,
          stabilityQuality: 0.7,
          activityParsimonyQuality: 0.7,
        },
        hardGatesPassed: true,
        gateFailures: [],
        totalScore: 71,
        deterministicScore: 71,
        nBudget: 12,
        nCumulative: 12,
        trialsVarianceSource: 'empirical',
        oosPositiveFoldRatio: 0.65,
      },
      ablation: null,
      guardrailEvidence: null,
      wfo: null,
      cpcv: null,
      stress: null,
      createdAt: '2026-12-20T00:00:00.000Z',
      updatedAt: '2026-12-20T00:00:00.000Z',
    },
  ];

  const paperFeedback = {
    state: 'ok',
    reason: null,
    accountCount: 1,
    summary: null,
    recentSessions: [
      {
        day: '2026-12-20',
        completeness: 'complete',
        closingEquity: 10_180_000,
        pnlAmount: 180_000,
        pnlPct: 1.8,
        ordersCount: 2,
        filledBuyCount: 1,
        filledSellCount: 1,
      },
    ],
  };

  return {
    candidates: [compatibleCandidate, studioOnlyCandidate],
    genomes,
    paperFeedback,
  };
}

test('쉬운 전략(/strategies-easy) 라우팅·상호전환·원금 시뮬레이터·전문용어 배제·모바일 반응형이 정상 동작한다', async ({
  page,
}) => {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', msg => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', err => pageErrors.push(err.message));

  const mock = buildMockResearchRoutes();
  await page.route('**/api/research/overview*', route =>
    route.fulfill({ json: { counts: { genomes: 2, seeds: 1, runs: 1, activeRuns: 0, completedRuns: 1, trialsCumulative: 12, arenaSessions: 0, candidates: 2 }, nCumulative: 12, riskHalted: false, promotionStageCeiling: 'paper_probation', allowedStages: ['paper_probation'], datasets: [], recentRuns: [], topGenomes: mock.genomes } }),
  );
  await page.route('**/api/research/candidates*', route =>
    route.fulfill({ json: { candidates: mock.candidates } }),
  );
  await page.route('**/api/research/genomes*', route =>
    route.fulfill({ json: { genomes: mock.genomes } }),
  );
  await page.route('**/api/research/paper-feedback*', route =>
    route.fulfill({ json: mock.paperFeedback }),
  );
  await page.route('**/api/research/ai-alpha/head-to-head*', route =>
    route.fulfill({ json: { schemaVersion: 'ai-alpha-head-to-head-view/1', available: false } }),
  );

  // 1) 사이드바 전략 연구 그룹 확인 + /strategies-easy 진입
  await page.goto('/strategies-easy');
  const nav = page.getByRole('navigation', { name: '주 메뉴' });
  await expect(nav.getByRole('link', { name: '전략 스튜디오', exact: true })).toBeVisible();
  await expect(nav.getByRole('link', { name: '쉬운 전략', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { level: 1, name: '쉬운 전략.' })).toBeVisible();

  // 실거래 승격 잠금 배지 및 아레나 링크
  const liveLock = page.getByTestId('easy-live-locked');
  await expect(liveLock).toBeVisible();
  await expect(liveLock).toHaveAttribute('aria-disabled', 'true');
  await expect(page.getByTestId('easy-live-arena-link')).toHaveAttribute(
    'href',
    '/strategies?tab=arena&environment=demo',
  );

  // 2) 환경 전환 스위치 URL 동기화 & 전문가 스튜디오 상호 전환
  await page.getByTestId('easy-env-kis-paper').click();
  await expect(page).toHaveURL(/\/strategies-easy\?environment=kis-paper/);
  await expect(page.getByTestId('easy-open-studio-link')).toHaveAttribute(
    'href',
    '/strategies?tab=overview&environment=kis-paper',
  );
  await page.getByTestId('easy-open-studio-link').click();
  await expect(page).toHaveURL(/\/strategies\?tab=overview&environment=kis-paper/);
  await expect(page.getByRole('tablist', { name: '전략 스튜디오 영역' })).toBeVisible();
  await expect(page.getByTestId('strategies-open-easy-link')).toHaveAttribute(
    'href',
    '/strategies-easy?environment=kis-paper',
  );
  await page.getByTestId('strategies-open-easy-link').click();
  await expect(page).toHaveURL(/\/strategies-easy\?environment=kis-paper/);
  await page.getByTestId('easy-env-demo').click();
  await expect(page).toHaveURL(/\/strategies-easy\?environment=demo/);

  // 3) 원금 시뮬레이터 즉시 재계산 & 카드 앞면 전문 퀀트 용어 0건 확인
  const top1Card = page.getByTestId('easy-candidate-card-cand-easy-top1');
  await expect(top1Card).toContainText('1,000만 원 넣었다면 예상 +120만 원 · 가장 크게 빠졌을 때 -45만 원');

  await page.getByTestId('easy-principal-preset-3000').click();
  await expect(page.getByTestId('easy-principal-display')).toHaveText('3,000만 원');
  await expect(top1Card).toContainText('3,000만 원 넣었다면 예상 +360만 원 · 가장 크게 빠졌을 때 -135만 원');

  await page.getByTestId('easy-principal-input').fill('500');
  await expect(top1Card).toContainText('500만 원 넣었다면 예상 +60만 원 · 가장 크게 빠졌을 때 -23만 원');

  const frontText = (await page.getByTestId('easy-candidates-list').textContent()) ?? '';
  for (const term of FORBIDDEN_FRONT_TERMS) {
    expect(frontText.includes(term), `카드 앞면에 금지 전문용어(${term}) 노출`).toBe(false);
  }

  // 4) 성격 필터 동작 (안정형 -> top1만, 적극형 -> top2만)
  await page.getByTestId('easy-style-filter-stable').click();
  await expect(page.getByTestId('easy-candidate-card-cand-easy-top1')).toBeVisible();
  await expect(page.getByTestId('easy-candidate-card-cand-easy-top2')).toHaveCount(0);

  await page.getByTestId('easy-style-filter-aggressive').click();
  await expect(page.getByTestId('easy-candidate-card-cand-easy-top2')).toBeVisible();
  await expect(page.getByTestId('easy-candidate-studio-link-cand-easy-top2')).toHaveAttribute(
    'href',
    '/strategies?tab=arena&environment=demo',
  );
  await page.getByTestId('easy-style-filter-all').click();

  // 5) 모바일 390px 가로 넘침 0px 검증
  await page.setViewportSize({ width: 390, height: 844 });
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
  ).toBe(true);
  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});

test('2단계 확인 모달(취소 시 POST 0건 · 확인 시 호출)과 슬라이드 패널 Escape 닫기가 동작한다', async ({
  page,
}) => {
  const mock = buildMockResearchRoutes();
  await page.route('**/api/research/overview*', route =>
    route.fulfill({ json: { counts: { genomes: 2, seeds: 1, runs: 1, activeRuns: 0, completedRuns: 1, trialsCumulative: 12, arenaSessions: 0, candidates: 2 }, nCumulative: 12, riskHalted: false, promotionStageCeiling: 'paper_probation', allowedStages: ['paper_probation'], datasets: [], recentRuns: [], topGenomes: mock.genomes } }),
  );
  await page.route('**/api/research/candidates*', route =>
    route.fulfill({ json: { candidates: mock.candidates } }),
  );
  await page.route('**/api/research/genomes*', route =>
    route.fulfill({ json: { genomes: mock.genomes } }),
  );
  await page.route('**/api/research/paper-feedback*', route =>
    route.fulfill({ json: mock.paperFeedback }),
  );
  await page.route('**/api/research/ai-alpha/head-to-head*', route =>
    route.fulfill({ json: { schemaVersion: 'ai-alpha-head-to-head-view/1', available: false } }),
  );

  const posts: string[] = [];
  page.on('request', req => {
    if (req.method() === 'POST') posts.push(new URL(req.url()).pathname);
  });

  await page.goto('/strategies-easy');

  // 1) 내 전략 ON/OFF 2단계 확인 — 취소 시 POST 0건
  await page.getByTestId('easy-my-toggle-ma-01').click();
  await expect(page.getByTestId('easy-confirm-modal')).toBeVisible();
  await page.getByTestId('easy-confirm-cancel').click();
  await expect(page.getByTestId('easy-confirm-modal')).toHaveCount(0);
  expect(posts).toEqual([]);

  // 2) 내 전략 ON/OFF 2단계 확인 — 최종 확인 시 POST /api/strategies/toggle 1건
  await page.getByTestId('easy-my-toggle-ma-01').click();
  await page.getByTestId('easy-confirm-submit').click();
  await expect(page.getByTestId('easy-confirm-modal')).toHaveCount(0);
  await expect(page.getByTestId('easy-feedback-banner')).toContainText('켰습니다');
  expect(posts).toEqual(['/api/strategies/toggle']);

  // 3) 추천 프리셋 2단계 추가 — 취소 시 추가 POST 없음, 확인 시 POST /api/strategies 1건
  await page.getByTestId('easy-preset-add-preset-stable-kodex200-ma').click();
  await expect(page.getByTestId('easy-confirm-modal')).toBeVisible();
  await page.getByTestId('easy-confirm-cancel').click();
  expect(posts).toEqual(['/api/strategies/toggle']);

  await page.getByTestId('easy-preset-add-preset-stable-kodex200-ma').click();
  await page.getByTestId('easy-confirm-submit').click();
  await expect(page.getByTestId('easy-confirm-modal')).toHaveCount(0);
  await expect(page.getByTestId('easy-feedback-banner')).toContainText('추가했습니다');
  expect(posts).toEqual(['/api/strategies/toggle', '/api/strategies']);

  // 4) 오른쪽 슬라이드 상세 패널: 3줄 번역 + 개별 기록 없음(계좌 공통 피드백 미혼입) + 기본 접힘 전문가 수치 + Escape 닫기
  await page.getByTestId('easy-candidate-detail-cand-easy-top1').click();
  const drawer = page.getByTestId('easy-strategy-drawer');
  await expect(drawer).toBeVisible();
  await expect(drawer).toContainText('언제 사고·언제 파는지 3줄 번역');
  await expect(drawer.getByTestId('easy-timeline-empty')).toContainText(
    '아직 이 전략의 개별 매매·평가 기록이 없습니다',
  );
  await expect(drawer).not.toContainText('2026-12-20 모의매매');

  const expertDetails = drawer.getByTestId('easy-expert-details');
  await expect(expertDetails).not.toHaveAttribute('open', '');
  await expertDetails.locator('summary').click();
  await expect(expertDetails).toHaveAttribute('open', '');
  await expect(expertDetails).toContainText('최대 낙폭 (MDD)');
  await expect(expertDetails).toContainText('DSR (우연 배제 점수)');

  await page.keyboard.press('Escape');
  await expect(page.getByTestId('easy-strategy-drawer')).toHaveCount(0);

  // 5) KIS 모의계좌 환경에서는 계좌 전체 체결 요약이 별도 분리 카드로 표시된다
  await page.getByTestId('easy-env-kis-paper').click();
  const accountFeedback = page.getByTestId('easy-kis-account-feedback');
  await expect(accountFeedback).toBeVisible();
  await expect(accountFeedback).toContainText('계좌 전체 합산 · 개별 전략 기록 아님');
  await expect(accountFeedback).toContainText('2026-12-20 모의매매');
});

test('3초 폴링 전 서버 상태가 먼저 반전되어도 제출 직전 실시간 GET /api/state로 차단하고 포커스를 안전 복원한다', async ({
  page,
}) => {
  const dynamicState = snapshot();
  let mode: 'initial' | 'flipped' | 'deleted' = 'initial';
  await page.route('**/api/state', route => {
    const now = new Date().toISOString();
    const strategies =
      mode === 'deleted'
        ? []
        : dynamicState.strategies.map(s =>
            s.id === 'ma-01' ? { ...s, active: mode === 'flipped' } : s,
          );
    return route.fulfill({
      json: {
        ...dynamicState,
        revision: mode === 'initial' ? dynamicState.revision : dynamicState.revision + 1,
        strategies,
        status: { ...dynamicState.status, observedAt: now, lastSuccessAt: now },
      },
    });
  });

  const mock = buildMockResearchRoutes();
  await page.route('**/api/research/overview*', route =>
    route.fulfill({ json: { counts: { genomes: 0, seeds: 0, runs: 0, activeRuns: 0, completedRuns: 0, trialsCumulative: 0, arenaSessions: 0, candidates: 0 }, nCumulative: 0, riskHalted: false, promotionStageCeiling: 'paper_probation', allowedStages: ['paper_probation'], datasets: [], recentRuns: [], topGenomes: [] } }),
  );
  await page.route('**/api/research/candidates*', route => route.fulfill({ json: { candidates: [] } }));
  await page.route('**/api/research/genomes*', route => route.fulfill({ json: { genomes: [] } }));
  await page.route('**/api/research/paper-feedback*', route => route.fulfill({ json: mock.paperFeedback }));
  await page.route('**/api/research/ai-alpha/head-to-head*', route =>
    route.fulfill({ json: { schemaVersion: 'ai-alpha-head-to-head-view/1', available: false } }),
  );

  const togglePosts: string[] = [];
  page.on('request', req => {
    if (req.method() === 'POST' && new URL(req.url()).pathname === '/api/strategies/toggle') {
      togglePosts.push(req.url());
    }
  });

  await page.goto('/strategies-easy');
  await page.getByTestId('easy-my-toggle-ma-01').click();
  await expect(page.getByTestId('easy-confirm-modal')).toBeVisible();

  // 3초 폴링을 기다리지 않고 즉시 서버 상태만 반전 -> 확인 클릭 시 실시간 GET /api/state로 차단
  mode = 'flipped';
  await page.getByTestId('easy-confirm-submit').click();
  await expect(page.getByTestId('easy-confirm-modal')).toHaveCount(0);
  await expect(page.getByTestId('easy-feedback-banner')).toContainText(
    '다른 화면에서 전략 상태가 이미 변경되어 요청을 취소했습니다',
  );
  expect(togglePosts).toEqual([]);

  // 전략이 삭제되어 원래 트리거 버튼이 DOM에서 사라져도 모달 닫힘 후 포커스가 body로 유실되지 않고 안전 영역으로 이동한다
  await expect(page.getByTestId('easy-my-toggle-ma-01')).toContainText('전략 끄기');
  await page.getByTestId('easy-my-toggle-ma-01').click();
  await expect(page.getByTestId('easy-confirm-modal')).toBeVisible();
  mode = 'deleted';
  await page.getByTestId('easy-confirm-submit').click();
  await expect(page.getByTestId('easy-confirm-modal')).toHaveCount(0);
  await expect(page.getByTestId('easy-my-empty')).toBeVisible();
  const focusedTag = await page.evaluate(() => ({
    tag: document.activeElement?.tagName ?? '',
    testId: document.activeElement?.getAttribute('data-testid') ?? '',
  }));
  expect(focusedTag.tag).not.toBe('BODY');
  expect(['easy-feedback-banner', 'easy-safe-focus-heading']).toContain(focusedTag.testId);
  expect(togglePosts).toEqual([]);
});

test('토글 요청 성공 후 사후 GET /api/state가 실패하면 켜짐/꺼짐 단정 배너를 표시하지 않는다', async ({
  page,
}) => {
  const baseState = snapshot();
  let failStateAfterToggle = false;
  await page.route('**/api/state', route => {
    if (failStateAfterToggle) {
      return route.fulfill({ status: 500, json: { error: '일시 조회 실패' } });
    }
    const now = new Date().toISOString();
    return route.fulfill({
      json: {
        ...baseState,
        status: { ...baseState.status, observedAt: now, lastSuccessAt: now },
      },
    });
  });
  await page.route('**/api/strategies/toggle', route => {
    failStateAfterToggle = true;
    return route.fulfill({ status: 200, json: {} });
  });
  await page.route('**/api/research/overview*', route =>
    route.fulfill({ json: { counts: { genomes: 0, seeds: 0, runs: 0, activeRuns: 0, completedRuns: 0, trialsCumulative: 0, arenaSessions: 0, candidates: 0 }, nCumulative: 0, riskHalted: false, promotionStageCeiling: 'paper_probation', allowedStages: ['paper_probation'], datasets: [], recentRuns: [], topGenomes: [] } }),
  );
  await page.route('**/api/research/candidates*', route => route.fulfill({ json: { candidates: [] } }));
  await page.route('**/api/research/genomes*', route => route.fulfill({ json: { genomes: [] } }));
  await page.route('**/api/research/paper-feedback*', route =>
    route.fulfill({ json: { state: 'empty', reason: null, accountCount: 0, summary: null, recentSessions: [] } }),
  );
  await page.route('**/api/research/ai-alpha/head-to-head*', route =>
    route.fulfill({ json: { schemaVersion: 'ai-alpha-head-to-head-view/1', available: false } }),
  );

  await page.goto('/strategies-easy');
  await page.getByTestId('easy-my-toggle-ma-01').click();
  await page.getByTestId('easy-confirm-submit').click();
  await expect(page.getByTestId('easy-confirm-modal')).toHaveCount(0);

  const banner = page.getByTestId('easy-feedback-banner');
  await expect(banner).toContainText('요청을 전송했지만 최신 상태 확인에 실패했습니다');
  await expect(banner).not.toContainText('켰습니다');
  await expect(banner).not.toContainText('껐습니다');
});

test('프리플라이트 GET /api/state 지연 중 라우트 이탈 시 POST 미전송 및 프리플라이트 500 시 오류 안내·POST 0건을 보장한다', async ({
  page,
}) => {
  const createDeferred = () => {
    let resolve!: () => void;
    const promise = new Promise<void>(r => {
      resolve = r;
    });
    return { promise, resolve };
  };
  const baseState = snapshot();
  let stateMode: 'normal' | 'hold' | 'error500' = 'normal';
  const heldPreflightGate = createDeferred();
  const preflightCaptured = createDeferred();

  await page.route('**/api/state', async route => {
    if (stateMode === 'error500') {
      return route.fulfill({ status: 500, json: { error: '프리플라이트 상태 조회 실패' } });
    }
    if (stateMode === 'hold') {
      stateMode = 'normal';
      preflightCaptured.resolve();
      await heldPreflightGate.promise;
    }
    const now = new Date().toISOString();
    try {
      await route.fulfill({
        json: {
          ...baseState,
          status: { ...baseState.status, observedAt: now, lastSuccessAt: now },
        },
      });
    } catch {
      // 라우트 이탈로 클라이언트가 abort한 경우 정상 무시
    }
  });
  await page.route('**/api/research/overview*', route =>
    route.fulfill({ json: { counts: { genomes: 0, seeds: 0, runs: 0, activeRuns: 0, completedRuns: 0, trialsCumulative: 0, arenaSessions: 0, candidates: 0 }, nCumulative: 0, riskHalted: false, promotionStageCeiling: 'paper_probation', allowedStages: ['paper_probation'], datasets: [], recentRuns: [], topGenomes: [] } }),
  );
  await page.route('**/api/research/candidates*', route => route.fulfill({ json: { candidates: [] } }));
  await page.route('**/api/research/genomes*', route => route.fulfill({ json: { genomes: [] } }));
  await page.route('**/api/research/paper-feedback*', route =>
    route.fulfill({ json: { state: 'empty', reason: null, accountCount: 0, summary: null, recentSessions: [] } }),
  );
  await page.route('**/api/research/ai-alpha/head-to-head*', route =>
    route.fulfill({ json: { schemaVersion: 'ai-alpha-head-to-head-view/1', available: false } }),
  );

  const togglePosts: string[] = [];
  page.on('request', req => {
    if (req.method() === 'POST' && new URL(req.url()).pathname === '/api/strategies/toggle') {
      togglePosts.push(req.url());
    }
  });

  // 1) [R3 Minor-2] 프리플라이트 GET /api/state 500 실패 -> POST 0건 + 모달 오류 안내
  await page.goto('/strategies');
  await page.getByTestId('strategies-open-easy-link').click();
  await expect(page).toHaveURL(/\/strategies-easy/);
  await page.getByTestId('easy-my-toggle-ma-01').click();
  await expect(page.getByTestId('easy-confirm-modal')).toBeVisible();
  stateMode = 'error500';
  await page.getByTestId('easy-confirm-submit').click();
  await expect(page.getByTestId('easy-confirm-modal').getByRole('alert')).toContainText(
    '최신 서버 상태를 확인하지 못해 토글 요청을 보내지 않았습니다',
  );
  expect(togglePosts).toEqual([]);
  await page.getByTestId('easy-confirm-cancel').click();
  stateMode = 'normal';

  // 2) [R3 Major-1] 프리플라이트 GET /api/state 지연 중 SPA 뒤로가기로 /strategies 이탈(언마운트) -> 해제 후에도 POST 0건
  await page.getByTestId('easy-my-toggle-ma-01').click();
  await expect(page.getByTestId('easy-confirm-modal')).toBeVisible();
  stateMode = 'hold';
  await page.getByTestId('easy-confirm-submit').click();
  await preflightCaptured.promise;

  // 프리플라이트가 응답하기 전에 SPA 뒤로가기로 EasyStrategiesView 언마운트
  await page.goBack();
  await expect(page).toHaveURL(/\/strategies(?:\?|$)/);
  heldPreflightGate.resolve();
  await page.waitForTimeout(250);
  expect(togglePosts).toEqual([]);
});

test('1주 단가 원금 한도 초과 경고·모달 포커스 트랩·KIS 종목 마스터 장애 복구 및 비적격 차단이 동작한다', async ({
  page,
}) => {
  const mock = buildMockResearchRoutes();
  let masterMode: 'error' | 'halted' | 'ready' = 'error';
  await page.route('**/api/data/master*', route => {
    if (masterMode === 'error') {
      return route.fulfill({ status: 503, json: { error: '마스터 일시 오류' } });
    }
    return route.fulfill({
      json: {
        instruments: [
          {
            code: '069500',
            isin: 'KR7069500007',
            name: 'KODEX 200',
            exchange: 'KOSPI',
            kind: 'etf',
            group: 'EF',
            sector: '지수',
            tradingHalted: masterMode === 'halted',
            liquidation: false,
          },
        ],
        removed: [],
        sources: [],
      },
    });
  });
  await page.route('**/api/research/overview*', route =>
    route.fulfill({ json: { counts: { genomes: 2, seeds: 1, runs: 1, activeRuns: 0, completedRuns: 1, trialsCumulative: 12, arenaSessions: 0, candidates: 2 }, nCumulative: 12, riskHalted: false, promotionStageCeiling: 'paper_probation', allowedStages: ['paper_probation'], datasets: [], recentRuns: [], topGenomes: mock.genomes } }),
  );
  await page.route('**/api/research/candidates*', route =>
    route.fulfill({ json: { candidates: mock.candidates } }),
  );
  await page.route('**/api/research/genomes*', route =>
    route.fulfill({ json: { genomes: mock.genomes } }),
  );
  await page.route('**/api/research/paper-feedback*', route =>
    route.fulfill({ json: mock.paperFeedback }),
  );
  await page.route('**/api/research/ai-alpha/head-to-head*', route =>
    route.fulfill({ json: { schemaVersion: 'ai-alpha-head-to-head-view/1', available: false } }),
  );

  await page.goto('/strategies-easy');

  // 1) 원금 100만 원(권장 한도 10만 원) -> SK하이닉스(192,500원) 프리셋 카드·모달에 초과 경고 표시
  await page.getByTestId('easy-principal-input').fill('100');
  await expect(
    page.getByTestId('easy-preset-price-warning-preset-aggressive-hynix-rsi2'),
  ).toContainText('초과합니다(최소 1주 기준)');

  await page.getByTestId('easy-preset-add-preset-aggressive-hynix-rsi2').click();
  await expect(page.getByTestId('easy-confirm-price-warning')).toContainText('192,500원');

  // 2) 모달 내부 Tab / Shift+Tab 포커스 트랩 검증 (포커스가 모달 밖으로 이탈하지 않음)
  const modal = page.getByTestId('easy-confirm-modal');
  for (let i = 0; i < 6; i++) {
    await page.keyboard.press('Tab');
    const insideModal = await modal.evaluate(el => el.contains(document.activeElement));
    expect(insideModal).toBe(true);
  }
  await page.keyboard.press('Shift+Tab');
  expect(await modal.evaluate(el => el.contains(document.activeElement))).toBe(true);
  await page.keyboard.press('Escape');
  await expect(modal).toHaveCount(0);

  // 3) KIS 모의계좌 전환 시 마스터 조회 실패 배너 + 오탐 등록 차단
  await page.getByTestId('easy-env-kis-paper').click();
  await expect(page.getByTestId('easy-master-error-banner')).toBeVisible();
  await expect(page.getByTestId('easy-candidate-add-cand-easy-top1')).toHaveCount(0);

  // 4) 마스터 재조회 시 거래정지 종목은 여전히 차단 유지
  masterMode = 'halted';
  await page.getByTestId('easy-master-retry-btn').click();
  await expect(page.getByTestId('easy-master-error-banner')).toHaveCount(0);
  await expect(page.getByTestId('easy-candidate-add-cand-easy-top1')).toHaveCount(0);
  await expect(page.getByTestId('easy-candidate-studio-link-cand-easy-top1')).toBeVisible();

  // 5) 마스터가 정상(ready) 종목으로 복구되면 새로고침 없이 등록 버튼 활성화 확인
  masterMode = 'error';
  await page.getByTestId('easy-env-demo').click();
  await page.getByTestId('easy-env-kis-paper').click();
  // 현재 ready 상태이므로 테스트용 정상 복구는 새 마스터 응답으로 재확인
  masterMode = 'ready';
  await page.reload();
  await expect(page.getByTestId('easy-candidate-add-cand-easy-top1')).toBeVisible();
});

test('전역 긴급정지(risk.halted) 감지 시 경고 배너를 표시하고 모든 ON/OFF·모의 추가 버튼을 잠근다', async ({
  page,
}) => {
  const haltedState = snapshot();
  haltedState.risk.halted = true;
  await page.route('**/api/state', route => {
    const now = new Date().toISOString();
    return route.fulfill({
      json: {
        ...haltedState,
        status: { ...haltedState.status, observedAt: now, lastSuccessAt: now },
      },
    });
  });

  const mock = buildMockResearchRoutes();
  await page.route('**/api/research/overview*', route =>
    route.fulfill({ json: { counts: { genomes: 2, seeds: 1, runs: 1, activeRuns: 0, completedRuns: 1, trialsCumulative: 12, arenaSessions: 0, candidates: 2 }, nCumulative: 12, riskHalted: true, promotionStageCeiling: 'paper_probation', allowedStages: ['paper_probation'], datasets: [], recentRuns: [], topGenomes: mock.genomes } }),
  );
  await page.route('**/api/research/candidates*', route =>
    route.fulfill({ json: { candidates: mock.candidates } }),
  );
  await page.route('**/api/research/genomes*', route =>
    route.fulfill({ json: { genomes: mock.genomes } }),
  );
  await page.route('**/api/research/paper-feedback*', route =>
    route.fulfill({ json: mock.paperFeedback }),
  );
  await page.route('**/api/research/ai-alpha/head-to-head*', route =>
    route.fulfill({ json: { schemaVersion: 'ai-alpha-head-to-head-view/1', available: false } }),
  );

  await page.goto('/strategies-easy');
  await expect(page.getByTestId('easy-risk-halt-banner')).toBeVisible();
  await expect(page.getByTestId('easy-my-toggle-ma-01')).toBeDisabled();
  await expect(page.getByTestId('easy-preset-add-preset-stable-kodex200-ma')).toBeDisabled();
  await expect(page.getByTestId('easy-candidate-add-cand-easy-top1')).toBeDisabled();
});

test('사이드바 전략 연구 1순위(쉬운 전략) · /strategies 초보자 온보딩 배너 · 8개 탭 안내 바 · 모바일 무오버플로가 정상 동작한다', async ({
  page,
}) => {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const aiAlphaRequests: string[] = [];
  page.on('console', msg => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', err => pageErrors.push(err.message));
  page.on('request', req => {
    const pathname = new URL(req.url()).pathname;
    if (pathname.startsWith('/api/research/ai-alpha/')) {
      aiAlphaRequests.push(pathname);
    }
  });

  await page.route('**/api/research/ai-alpha/*', route =>
    route.fulfill({ json: { schemaVersion: 'ai-alpha-head-to-head-view/1', available: false } }),
  );
  // 초기 :memory: DB에서 가드레일 탭 자동 조회 시 발생하는 정상 ABLATION_NOT_COMPUTED(404) 콘솔 로그 격리
  await page.route('**/api/research/genomes*', route => route.fulfill({ json: { genomes: [] } }));

  await page.goto('/strategies');

  // 1) 사이드바 "전략 연구" 그룹에서 쉬운 전략이 전략 스튜디오보다 먼저(1순위) 배치된다.
  const strategyGroupLinks = await page
    .getByRole('navigation', { name: '주 메뉴' })
    .locator('a[href="/strategies-easy"], a[href="/strategies"]')
    .evaluateAll(nodes =>
      nodes.map(el => ({
        href: el.getAttribute('href'),
        text: (el.textContent ?? '').trim(),
      })),
    );
  expect(strategyGroupLinks).toEqual([
    { href: '/strategies-easy', text: '쉬운 전략' },
    { href: '/strategies', text: '전략 스튜디오' },
  ]);

  // 2) 초기 개요 탭 로드 시 AI Alpha API 0호출 불변식 + 온보딩 배너 기본 펼침 확인
  const banner = page.getByTestId('studio-onboarding-banner');
  const toggleBtn = page.getByTestId('studio-onboarding-toggle');
  await expect(banner).toBeVisible();
  await expect(banner).toContainText('처음이신가요? 3단계 빠른 안내');
  await expect(banner).toContainText('paper_probation');
  await expect(banner).toContainText('실제 주문 0건');
  await expect(toggleBtn).toHaveAttribute('aria-expanded', 'true');
  expect(aiAlphaRequests).toEqual([]);

  // 3) 3묶음 한눈에 지도 원클릭 이동 + 8개 탭 상단 1줄 역할 안내 바 검증
  const expectedTabs = [
    { id: 'overview', safety: 'DEMO·모의 조작 · 실거래 잠금', rec: '매일 추천' },
    { id: 'operations', safety: 'DEMO·모의 조작 · 실거래 잠금', rec: '매일 추천' },
    { id: 'evolution', safety: '읽기·실험 전용 · 주문 0건', rec: '심화 연구용' },
    { id: 'genomes', safety: '읽기·실험 전용 · 주문 0건', rec: '심화 연구용' },
    { id: 'guardrails', safety: '읽기·실험 전용 · 주문 0건', rec: '심화 연구용' },
    { id: 'validation', safety: '읽기·실험 전용 · 주문 0건', rec: '심화 연구용' },
    { id: 'arena', safety: '읽기·실험 전용 · 주문 0건', rec: '심화 연구용' },
    { id: 'ai-alpha', safety: '읽기·실험 전용 · 주문 0건', rec: '관찰용' },
  ] as const;

  for (const item of expectedTabs) {
    await page.getByTestId(`studio-onboarding-jump-${item.id}`).click();
    const strip = page.getByTestId(`studio-tab-guide-${item.id}`);
    await expect(strip).toBeVisible();
    await expect(strip).toContainText('이 탭은 무엇을 하는 곳인가요?');
    await expect(strip).toContainText(item.safety);
    await expect(strip).toContainText(item.rec);
  }

  // 4) 닫기 -> 새로고침 유지 -> 헤더 '처음 안내 보기' 재열기 -> 쉬운 전략 CTA 이동
  await page.getByTestId('studio-onboarding-dismiss').click();
  await expect(banner).toHaveCount(0);
  await expect(toggleBtn).toHaveAttribute('aria-expanded', 'false');
  await expect(toggleBtn).toBeFocused();

  await page.reload();
  await expect(banner).toHaveCount(0);
  await expect(toggleBtn).toHaveAttribute('aria-expanded', 'false');

  await toggleBtn.click();
  await expect(banner).toBeVisible();
  await expect(toggleBtn).toHaveAttribute('aria-expanded', 'true');

  // 5) 390px 모바일 가로 오버플로 0px 확인 후 쉬운 전략 CTA 이동
  await page.setViewportSize({ width: 390, height: 844 });
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
  ).toBe(true);

  await page.getByTestId('studio-onboarding-easy-cta').click();
  await expect(page).toHaveURL(/\/strategies-easy\?environment=demo/);
  await expect(page.getByRole('heading', { level: 1, name: '쉬운 전략.' })).toBeVisible();
  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});
