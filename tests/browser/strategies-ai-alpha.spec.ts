/**
 * `/strategies` AI Alpha Lab 읽기 전용 탭 Playwright E2E 검증 (`Phase 2 PR-2C-ui`).
 *
 * - `playwright.config.ts`의 동적 포트(`E2E_BASE_URL` / `scripts/e2e-server.ts`)를 그대로 사용한다.
 * - `page.route`로 `/api/research/ai-alpha/{artifacts,head-to-head,latest-scores}` 응답을 격리 모킹한다.
 */
import { expect, test } from '@playwright/test';

const FULL_STOCK_ARTIFACT_ID = 'a1b2c3d4e5f60123456789abcdef0123456789abcdef0123456789abcdef0123';
const FULL_ETF_ARTIFACT_ID = 'f9e8d7c6b5a49876543210fedcba9876543210fedcba9876543210fedcba9876';

const MOCK_ARTIFACTS_OK = {
  schemaVersion: 'ai-alpha-artifacts-view/1',
  available: true,
  count: 2,
  truncated: false,
  artifacts: [
    {
      fileName: 'ai-alpha-v1-krx_stock_s-h5.artifact.json',
      verified: true,
      verificationError: null,
      schemaVersion: 'ai-alpha-v1',
      artifactId: FULL_STOCK_ARTIFACT_ID,
      track: 'krx_stock_s',
      horizonDays: 5,
      trainedThroughDate: '2025-10-01',
      datasetDigest: 'digest-stock-01',
      featureSpecVersion: 'v1',
      featureCount: 64,
      gbdtBundles: [{ name: 'lgb', kind: 'lightgbm', treeCount: 300 }],
      ensembleComponents: [{ name: 'lgb', weight: 1.0 }],
      portfolioPolicy: null,
      gate1Passed: true,
      oosAuditSummary: {
        holdoutSealed: true,
        oosRankIc: 0.0432,
        oosIcir: 0.415,
        oosSharpe: 1.52,
        dsrObserved: 0.961,
        cpcvPositivePathRatio: 0.85,
        stress2xNetExcessReturnPct: 6.45,
        symbolicAlphasSelected: 9,
        killCriteria: { overallGate1: 'PASS' },
      },
      wfoFolds: [
        {
          foldId: 1,
          testStart: '2023-02-01',
          testEnd: '2023-08-31',
          meanIc: 0.0512,
          icirDaily: 0.48,
          totalReturn: 0.1425,
          sharpe: 1.68,
        },
        {
          foldId: 2,
          testStart: '2023-09-01',
          testEnd: '2024-03-29',
          meanIc: 0.031,
          icirDaily: 0.31,
          totalReturn: -0.021,
          sharpe: -0.24,
        },
      ],
      weekdayDispersion: null,
      cpcvPathSharpes: [1.1, 1.4],
      dsrDetail: null,
    },
    {
      fileName: 'ai-alpha-v1-krx_etf_e-h10.artifact.json',
      verified: true,
      verificationError: null,
      schemaVersion: 'ai-alpha-v1',
      artifactId: FULL_ETF_ARTIFACT_ID,
      track: 'krx_etf_e',
      horizonDays: 10,
      trainedThroughDate: '2025-10-01',
      datasetDigest: 'digest-etf-01',
      featureSpecVersion: 'v1',
      featureCount: 48,
      gbdtBundles: [{ name: 'cb', kind: 'catboost', treeCount: 250 }],
      ensembleComponents: [{ name: 'cb', weight: 1.0 }],
      portfolioPolicy: null,
      gate1Passed: false,
      oosAuditSummary: {
        holdoutSealed: true,
        oosRankIc: 0.011,
        oosIcir: 0.12,
        oosSharpe: 0.41,
        // dsrObserved·symbolicAlphasSelected는 의도적으로 누락("미제공" 정직 표시 검증)
        cpcvPositivePathRatio: 0.42,
        stress2xNetExcessReturnPct: -1.85,
        killCriteria: { overallGate1: 'FAIL' },
      },
      wfoFolds: [],
      weekdayDispersion: null,
      cpcvPathSharpes: [],
      dsrDetail: null,
    },
  ],
};

const MOCK_HEAD_TO_HEAD_OK = {
  schemaVersion: 'ai-alpha-head-to-head-view/1',
  available: true,
  snapshot: {
    schemaVersion: 'ai-alpha-arena-snapshot/1',
    generatedAt: '2026-12-17T09:30:00.000Z',
    evalFrom: '2023-02-03',
    evalTo: '2025-10-01',
    holdoutSealed: true,
    holdoutStartDate: '2025-10-13',
    initialCapitalWon: 10_000_000,
    headToHead: [
      {
        strategyId: 'bm_069500',
        label: 'KODEX 200 (069500)',
        category: 'benchmark',
        track: 'all',
        taxMode: 'pretax',
        costMultiplier: 1,
        totalReturnPct: 18.2,
        excessTotalReturnVs069500Pct: 0.0,
        cagrPct: 6.4,
        sharpe: 0.52,
        calmar: 0.35,
        maxDrawdownPct: -18.3,
        annualTurnoverRatio: 0.02,
        exceeds1PctExAnte20dAdvCount: 0,
      },
      {
        strategyId: 'ai_stock_1x',
        label: 'AI Alpha (krx_stock_s, 5d)',
        category: 'ai',
        track: 'krx_stock_s',
        taxMode: 'pretax',
        costMultiplier: 1,
        totalReturnPct: 34.5,
        excessTotalReturnVs069500Pct: 16.3,
        cagrPct: 11.8,
        sharpe: 1.41,
        calmar: 1.12,
        maxDrawdownPct: -10.5,
        annualTurnoverRatio: 3.25,
        exceeds1PctExAnte20dAdvCount: 0,
      },
      {
        strategyId: 'bm_069500',
        label: 'KODEX 200 (069500)',
        category: 'benchmark',
        track: 'all',
        taxMode: 'pretax',
        costMultiplier: 2,
        totalReturnPct: 18.05,
        excessTotalReturnVs069500Pct: 0.0,
        cagrPct: 6.35,
        sharpe: 0.51,
        calmar: 0.34,
        maxDrawdownPct: -18.35,
        annualTurnoverRatio: 0.02,
        exceeds1PctExAnte20dAdvCount: 0,
      },
      {
        strategyId: 'ai_stock_2x',
        label: 'AI Alpha (krx_stock_s, 5d)',
        category: 'ai',
        track: 'krx_stock_s',
        taxMode: 'pretax',
        costMultiplier: 2,
        totalReturnPct: 24.1,
        excessTotalReturnVs069500Pct: 6.05,
        cagrPct: 8.4,
        sharpe: 0.98,
        calmar: 0.72,
        maxDrawdownPct: -11.6,
        annualTurnoverRatio: 3.25,
        exceeds1PctExAnte20dAdvCount: 1,
      },
    ],
    phaseDispersion: [
      {
        strategyId: 'ai_alpha_krx_stock_s',
        label: 'AI Alpha (krx_stock_s, 5d tranche)',
        totalReturnsByOffsetPct: [33.1, 34.5, 35.0, 32.8, 34.2],
        medianTotalReturnPct: 34.2,
        stdTotalReturnPct: 0.89,
        rangeTotalReturnPct: 2.2,
      },
    ],
    bufferSensitivity: [
      {
        track: 'krx_stock_s',
        bufferBps: 25,
        totalReturn1xPct: 34.5,
        sharpe1x: 1.41,
        mdd1xPct: -10.5,
        annualTurnover1xRatio: 3.25,
        totalReturn2xPct: 24.1,
        excess2xVs069500Pct: 6.05,
      },
      {
        track: 'krx_stock_s',
        bufferBps: 50,
        totalReturn1xPct: 31.8,
        sharpe1x: 1.35,
        mdd1xPct: -9.8,
        annualTurnover1xRatio: 2.4,
        totalReturn2xPct: 25.6,
        excess2xVs069500Pct: 7.55,
      },
    ],
  },
};

const MOCK_LATEST_SCORES_OK = {
  schemaVersion: 'ai-alpha-latest-scores-view/1',
  available: true,
  snapshot: {
    asOfDate: '2026-12-17',
    track: 'krx_stock_s',
    artifactId: FULL_STOCK_ARTIFACT_ID,
    regimeProbs: [0.55, 0.3, 0.15],
    regimeLabels: ['저변동 상승', '중립 횡보', '고변동 방어'],
    scores: [
      { rank: 1, code: '005930', name: '삼성전자', alphaScore: 0.8421, metaWinProb: 0.68, targetWeight: 0.125 },
      { rank: 2, code: '000660', name: 'SK하이닉스', alphaScore: 0.7134, metaWinProb: 0.62, targetWeight: 0.1 },
    ],
  },
};

test('AI Alpha Lab 탭 정상 응답: 3중 게이트·1×/2× 스코어카드·Buffer 민감도·아티팩트·최신 스코어를 렌더링한다', async ({
  page,
}) => {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const aiAlphaRequests: string[] = [];

  page.on('console', msg => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', err => pageErrors.push(err.message));

  await page.route('**/api/research/ai-alpha/artifacts', async route => {
    aiAlphaRequests.push('artifacts');
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(MOCK_ARTIFACTS_OK) });
  });
  await page.route('**/api/research/ai-alpha/head-to-head', async route => {
    aiAlphaRequests.push('head-to-head');
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(MOCK_HEAD_TO_HEAD_OK),
    });
  });
  await page.route('**/api/research/ai-alpha/latest-scores', async route => {
    aiAlphaRequests.push('latest-scores');
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(MOCK_LATEST_SCORES_OK),
    });
  });

  await page.goto('/strategies');
  await expect(page.getByRole('tablist', { name: '전략 스튜디오 영역' })).toBeVisible();
  // 초기 개요 탭에서는 AI Alpha API를 호출하지 않아야 한다.
  expect(aiAlphaRequests).toEqual([]);

  const aiTab = page.getByRole('tab', { name: 'AI Alpha Lab', exact: true });
  await aiTab.click();
  await expect(aiTab).toHaveAttribute('aria-selected', 'true');
  await expect(page).toHaveURL(/tab=ai-alpha/);

  // 상단 배너 및 Holdout 봉인 배지
  await expect(page.getByTestId('ai-alpha-holdout-badge')).toContainText(
    'Holdout 292거래일(2025-10-13~2026-12-17) 봉인',
  );
  await expect(page.getByTestId('ai-alpha-lab-tab')).toContainText('연구·진단 전용 (Shadow)');

  // 3중 진실 게이트
  await expect(page.getByTestId('ai-alpha-gate-1')).toContainText('FAIL (1/2)');
  await expect(page.getByTestId('ai-alpha-gate-1')).toContainText('krx_stock_s (H=5d)');
  await expect(page.getByTestId('ai-alpha-gate-1')).toContainText('PASS');
  await expect(page.getByTestId('ai-alpha-gate-2')).toContainText('봉인 대기');
  await expect(page.getByTestId('ai-alpha-gate-3')).toContainText('미활성 (Phase 3 예정)');

  // 정면 스코어카드 1× -> 2× 전환
  const h2hTable = page.getByTestId('ai-alpha-h2h-table');
  await expect(h2hTable).toContainText('+34.50%');
  await expect(h2hTable).toContainText('+16.30%');
  await expect(h2hTable).not.toContainText('+24.10%');

  const btn2x = page.getByTestId('ai-alpha-cost-toggle').getByRole('button', { name: '2× 스트레스' });
  await btn2x.click();
  await expect(btn2x).toHaveAttribute('aria-pressed', 'true');
  await expect(h2hTable).toContainText('+24.10%');
  await expect(h2hTable).toContainText('1건');
  await expect(h2hTable).not.toContainText('+34.50%');

  // 5요일/위상 오프셋 분산 요약 & No-Trade Buffer 민감도 표
  await expect(page.getByTestId('ai-alpha-phase-table')).toContainText('+34.20%');
  await expect(page.getByTestId('ai-alpha-buffer-table')).toContainText('25 bp');
  await expect(page.getByTestId('ai-alpha-buffer-table')).toContainText('50 bp');
  await expect(page.getByTestId('ai-alpha-lab-tab')).toContainText('WFO OOS 진단 전용');

  // 아티팩트 카드 (앞 12자 + title 전체, 누락 필드 "미제공", WFO 폴드 펼침)
  const cards = page.getByTestId('ai-alpha-artifact-card');
  await expect(cards).toHaveCount(2);
  const firstIdCode = cards.nth(0).locator(`code[title="${FULL_STOCK_ARTIFACT_ID}"]`);
  await expect(firstIdCode).toHaveText(`${FULL_STOCK_ARTIFACT_ID.slice(0, 12)}…`);
  await expect(cards.nth(0)).toContainText('9개');
  await expect(cards.nth(0)).toContainText('0.0432');
  await expect(cards.nth(1)).toContainText('심볼릭 알파: 미제공');

  const wfoDetails = cards.nth(0).getByTestId('ai-alpha-wfo-details');
  await wfoDetails.locator('summary').click();
  await expect(wfoDetails).toContainText('2023-02-01');
  await expect(wfoDetails).toContainText('+14.25%');

  // 최신 스코어 & 레짐 확률
  await expect(page.getByTestId('ai-alpha-scores-content')).toContainText('2026-12-17');
  await expect(page.getByTestId('ai-alpha-regime-box')).toContainText('저변동 상승');
  await expect(page.getByTestId('ai-alpha-regime-box')).toContainText('55.0%');
  await expect(page.getByTestId('ai-alpha-scores-table')).toContainText('삼성전자 (005930)');
  await expect(page.getByTestId('ai-alpha-scores-table')).toContainText('12.50%');

  // 수동 새로고침 동작 확인
  const beforeCount = aiAlphaRequests.length;
  await page.getByTestId('ai-alpha-refresh-btn').click();
  await expect.poll(() => aiAlphaRequests.length).toBe(beforeCount + 3);

  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});

test('AI Alpha Lab 탭 available: false 응답: 크래시 없이 빈 상태 안내를 표시한다', async ({ page }) => {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', msg => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', err => pageErrors.push(err.message));

  await page.route('**/api/research/ai-alpha/artifacts', async route => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        schemaVersion: 'ai-alpha-artifacts-view/1',
        available: false,
        count: 0,
        artifacts: [],
      }),
    });
  });
  await page.route('**/api/research/ai-alpha/head-to-head', async route => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        schemaVersion: 'ai-alpha-head-to-head-view/1',
        available: false,
        reason: 'head-to-head-latest.json이 아직 생성되지 않았습니다.',
      }),
    });
  });
  await page.route('**/api/research/ai-alpha/latest-scores', async route => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        schemaVersion: 'ai-alpha-latest-scores-view/1',
        available: false,
        reason: 'latest-scores.json이 아직 생성되지 않았습니다.',
      }),
    });
  });

  await page.goto('/strategies?tab=ai-alpha');
  await expect(page.getByTestId('ai-alpha-holdout-badge')).toContainText('미확인');
  await expect(page.getByTestId('ai-alpha-gate-2')).toContainText('미확인');
  await expect(page.getByTestId('ai-alpha-h2h-empty')).toContainText(
    'head-to-head-latest.json이 아직 생성되지 않았습니다.',
  );
  await expect(page.getByTestId('ai-alpha-artifacts-empty')).toContainText('등록된 AI 알파 아티팩트 없음');
  await expect(page.getByTestId('ai-alpha-scores-empty')).toContainText(
    'latest-scores.json이 아직 생성되지 않았습니다.',
  );

  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});

test('AI Alpha Lab 탭 API 500 오류: 에러 상태 배너 표시 및 다른 탭 복귀가 정상 동작한다', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', err => pageErrors.push(err.message));

  await page.route('**/api/research/ai-alpha/*', async route => {
    await route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ code: 'INTERNAL_ERROR', error: '테스트용 서버 내부 오류' }),
    });
  });

  await page.goto('/strategies?tab=ai-alpha');
  const errorBanner = page.getByTestId('ai-alpha-error-banner');
  await expect(errorBanner).toBeVisible();
  await expect(errorBanner).toHaveAttribute('role', 'alert');
  await expect(errorBanner).toContainText('테스트용 서버 내부 오류');

  // 다른 탭(개요)으로 복귀
  const overviewTab = page.getByRole('tab', { name: '개요', exact: true });
  await overviewTab.click();
  await expect(overviewTab).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('#sv2-panel-overview')).toBeVisible();
  await expect(page.locator('#sv2-panel-ai-alpha')).toBeHidden();

  expect(pageErrors).toEqual([]);
});
